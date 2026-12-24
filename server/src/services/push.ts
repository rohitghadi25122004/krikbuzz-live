import { ECDH } from 'node:crypto';
import { generateVAPIDKeys, sendNotification } from 'web-push';
import type { PushSubscription, VapidKeys } from 'web-push';
import { HttpError } from '../errors.ts';
import type { Config, Db, Push } from '../types.ts';

const SETTINGS_KEY = 'vapid';
const CONCURRENCY = 50;
const TTL_SECONDS = 60;
const TIMEOUT_MS = 3000;
/** No send starts later than this after a wicket, so one fan-out lasts at most this plus TIMEOUT_MS. */
const FANOUT_MS = 10_000;
const MAX_STRIKES = 3;
/** 4xx answers that do not mean the subscription is dead: slow down, try later, or our own payload is too big. */
const RETRYABLE = new Set([408, 413, 425, 429]);
const MAX_PER_USER = 10;
const MAX_ENDPOINT = 2048;

/** Rejects with an error carrying `statusCode` when the push service refuses. */
export type PushSender = (subscription: PushSubscription, payload: string) => Promise<unknown>;

function bad(message: string): HttpError { return new HttpError(400, 'bad_request', message); }

/** Chrome stable uses the first; Beta, Dev and Canary the second (Chromium's push_messaging_constants.cc). */
const PUSH_HOSTS = ['fcm.googleapis.com', 'jmt17.google.com'];
const PUSH_DOMAINS = ['.push.services.mozilla.com', '.notify.windows.com', '.push.apple.com'];

/** The server later POSTs to this address, so only real browser push services are accepted. */
function parseEndpoint(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length > MAX_ENDPOINT || !URL.canParse(raw)) throw bad('Invalid push endpoint');
  const url = new URL(raw);
  const known = PUSH_HOSTS.includes(url.hostname) || PUSH_DOMAINS.some((d) => url.hostname.endsWith(d));
  if (url.protocol !== 'https:' || url.port || url.username || url.password || !known) throw bad('Unknown push service');
  return url.href;
}

function parseSubscription(raw: unknown): PushSubscription {
  const sub = (raw ?? {}) as { endpoint?: unknown; keys?: { p256dh?: unknown; auth?: unknown } | null };
  const endpoint = parseEndpoint(sub.endpoint);
  const { p256dh, auth } = sub.keys ?? {};
  if (typeof p256dh !== 'string' || typeof auth !== 'string') throw bad('Subscription keys are missing');
  const key = Buffer.from(p256dh, 'base64url');
  if (key.length !== 65 || Buffer.from(auth, 'base64url').length !== 16) throw bad('Subscription keys are invalid');
  try { ECDH.convertKey(key, 'prime256v1'); } catch { throw bad('Subscription keys are invalid'); }
  return { endpoint, keys: { p256dh, auth } };
}

/** Several instances may boot at once: the first insert wins and everyone reads that one back. */
async function loadKeys(db: Db): Promise<VapidKeys> {
  const read = () => db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [SETTINGS_KEY]);
  let [row] = await read();
  if (!row) {
    await db.query('INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO NOTHING',
      [SETTINGS_KEY, JSON.stringify(generateVAPIDKeys())]);
    [row] = await read();
  }
  return JSON.parse(row!.value) as VapidKeys;
}

/** The library's own timeout only covers a silent socket, not a server that trickles its answer. */
async function withTimeout(work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  try {
    await Promise.race([work, new Promise((_, reject) => { timer = setTimeout(() => reject(new Error('Push timed out')), TIMEOUT_MS); })]);
  } finally { clearTimeout(timer); }
}

export async function createPush({ db, config, send }: { db: Db; config: Pick<Config, 'vapidSubject'>; send?: PushSender }): Promise<Push> {
  const keys = await loadKeys(db);
  const deliver: PushSender = send ?? ((subscription, payload) => sendNotification(subscription, payload, {
    vapidDetails: { subject: config.vapidSubject, ...keys }, TTL: TTL_SECONDS, urgency: 'high', timeout: TIMEOUT_MS,
  }));

  /** Failures in a row per endpoint; 0 means the last send worked, missing means never tried since boot. */
  const strikes = new Map<string, number>();
  let warnedAboutKeys = false;

  return {
    publicKey: keys.publicKey,

    async subscribe(matchId, userId, raw) {
      const sub = parseSubscription(raw);
      const [match] = await db.query('SELECT 1 AS x FROM matches WHERE id = $1', [matchId]);
      if (!match) throw new HttpError(404, 'not_found', 'Match not found');
      // Two people may share a browser, so the address can change hands, but only with the keys that browser holds:
      // knowing the address alone must not be enough to take someone's alerts away.
      const saved = await db.query(
        `INSERT INTO push_subscriptions (endpoint, user_id, match_id, payload) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (endpoint) DO UPDATE SET user_id = excluded.user_id, match_id = excluded.match_id,
           payload = excluded.payload, created_at = now()
           WHERE push_subscriptions.user_id = excluded.user_id OR push_subscriptions.payload -> 'keys' = excluded.payload -> 'keys'
         RETURNING endpoint`, [sub.endpoint, userId, matchId, JSON.stringify(sub)]);
      if (saved.length === 0) throw new HttpError(409, 'endpoint_taken', 'These alerts belong to another account');
      // Keeps one account from making us send to thousands of made-up endpoints.
      if (userId) {
        await db.query(
          `DELETE FROM push_subscriptions WHERE user_id = $1 AND endpoint NOT IN
             (SELECT endpoint FROM push_subscriptions WHERE user_id = $1 ORDER BY created_at DESC LIMIT ${MAX_PER_USER})`, [userId]);
      }
    },

    async unsubscribe(userId, endpoint) {
      await db.query('DELETE FROM push_subscriptions WHERE endpoint = $1 AND user_id = $2', [parseEndpoint(endpoint), userId]);
    },

    async onBall(ball) {
      if (!ball.wicket) return;
      const queue = await db.query<{ endpoint: string; payload: PushSubscription }>(
        'SELECT endpoint, payload FROM push_subscriptions WHERE match_id = $1', [ball.matchId]);
      if (queue.length === 0) return;
      // Popped from the end: known good first, then untried, then failing ones, which may run out of time.
      const doubt = (endpoint: string) => strikes.get(endpoint) ?? 0.5;
      queue.sort((a, b) => doubt(b.endpoint) - doubt(a.endpoint));
      const { score, wicket } = ball;
      const payload = JSON.stringify({
        title: `Wicket! ${wicket.playerOut} ${wicket.kind}`,
        body: `${ball.battingTeam} ${score.runs}/${score.wickets} (${score.overs} ov)`,
        url: `/?match=${encodeURIComponent(ball.matchId)}`,
        tag: `wicket-${ball.matchId}`,
      });
      const total = queue.length;
      const deadline = Date.now() + FANOUT_MS;
      const gone: string[] = [];
      const unreachable: string[] = [];
      const refused: string[] = [];
      const acceptedBy = new Set<string>();
      let delivered = 0;
      let answered = false;
      const worker = async (): Promise<void> => {
        while (Date.now() < deadline) {
          const next = queue.pop();
          if (!next) return;
          const { endpoint } = next;
          try {
            await withTimeout(deliver(next.payload, payload));
            strikes.set(endpoint, 0);
            acceptedBy.add(new URL(endpoint).hostname);
            answered = true;
            delivered++;
          } catch (err) {
            const status = (err as { statusCode?: number }).statusCode;
            if (status === undefined) { unreachable.push(endpoint); continue; }
            answered = true;
            if (status === 401 || status === 403) refused.push(endpoint);
            else if (status >= 400 && status < 500 && !RETRYABLE.has(status)) gone.push(endpoint);
            else strikes.delete(endpoint);
          }
        }
      };
      await Promise.all(Array.from({ length: Math.min(CONCURRENCY, total) }, worker));

      const strike = (endpoint: string): void => {
        const count = (strikes.get(endpoint) ?? 0) + 1;
        strikes.set(endpoint, count);
        if (count >= MAX_STRIKES) gone.push(endpoint);
      };
      // If nobody answered, the fault is probably our own network: blaming the rows would wipe every real fan.
      if (answered) unreachable.forEach(strike);
      for (const endpoint of refused) {
        // The same service took our keys for someone else, so this subscription is the problem, not the keys.
        if (acceptedBy.has(new URL(endpoint).hostname)) strike(endpoint);
        else if (!warnedAboutKeys) {
          warnedAboutKeys = true;
          console.error(`push: ${new URL(endpoint).hostname} refused our VAPID keys or subject; subscriptions kept`);
        }
      }
      if (gone.length > 0) {
        await db.query('DELETE FROM push_subscriptions WHERE endpoint = ANY($1::text[])', [gone]);
        for (const endpoint of gone) strikes.delete(endpoint);
      }
      if (delivered < total) console.warn(`push: ${delivered}/${total} delivered for ${ball.matchId}, ${gone.length} removed, ${queue.length} out of time`);
    },
  };
}
