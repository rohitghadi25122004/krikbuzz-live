import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { ServerMessage } from '../../../shared/protocol.ts';
import type { Bus, Config } from '../types.ts';

type Listener = (matchId: string, msg: ServerMessage) => void;

/** `remote` is true when other instances share this bus, so messages can be lost on the way. */
export interface SharedBus extends Bus { readonly remote: boolean }

const CHANNEL = 'krikbuzz:live';
/** Longer than a few announcements, so one lost message changes nothing; short enough that a dead instance is soon forgotten. */
const WATCHED_MS = 7000;

function createLocal() {
  const listeners: Listener[] = [];
  return {
    subscribe(fn: Listener) { listeners.push(fn); },
    deliver(matchId: string, msg: ServerMessage) {
      for (const fn of listeners) {
        try { fn(matchId, msg); } catch (err) { console.error('[bus] listener failed', err); }
      }
    },
  };
}

export async function createBus(config: Pick<Config, 'redisUrl'>): Promise<SharedBus> {
  const local = createLocal();
  if (!config.redisUrl) {
    return {
      remote: false,
      subscribe: local.subscribe,
      async publish(matchId, msg) { local.deliver(matchId, msg); },
      async close() {},
    };
  }

  // Own clients are served directly, never through Redis: that is faster, works while Redis is
  // down, and the sender id stops the echo from delivering the message a second time.
  const self = randomUUID();
  const options = {
    protocol: 2, maintNotifications: 'disabled', connectTimeout: 3000, socketTimeout: 5000,
    autoResubscribe: false, autoResendUnfulfilledCommands: false,
    retryStrategy: (times: number) => Math.min(100 * times, 2000),
  } as const;
  const pub = new Redis(config.redisUrl, { ...options, enableOfflineQueue: false });
  const sub = new Redis(config.redisUrl, { ...options });

  /** Instance -> the matches it has viewers for. */
  const elsewhere = new Map<string, { matchIds: Set<string>; until: number }>();

  let down = false;
  for (const client of [pub, sub]) {
    client.on('error', (err: Error) => {
      if (!down) console.error('[bus] redis unavailable, delivering locally:', err.message);
      down = true;
    });
  }
  pub.on('ready', () => { if (down) console.log('[bus] redis connected'); down = false; });
  sub.on('message', (_channel: string, raw: string) => {
    let envelope: { from: string; matchId: string; msg: ServerMessage } | { from: string; watched: string[] };
    try { envelope = JSON.parse(raw); } catch { return; }
    if (envelope.from === self) return;
    if ('watched' in envelope) elsewhere.set(envelope.from, { matchIds: new Set(envelope.watched), until: Date.now() + WATCHED_MS });
    else local.deliver(envelope.matchId, envelope.msg);
  });
  const subscribed = new Promise<void>((resolve) => {
    sub.on('ready', () => {
      sub.subscribe(CHANNEL).then(() => resolve(), (err: Error) => console.error('[bus] subscribe failed:', err.message));
    });
  });
  // The ping makes socketTimeout notice a connection that died silently.
  const ping = setInterval(() => {
    for (const client of [pub, sub]) if (client.status === 'ready') client.ping().catch(() => {});
    for (const [from, { until }] of elsewhere) if (until <= Date.now()) elsewhere.delete(from);
  }, 10_000);
  ping.unref();

  // Boot goes on without Redis; both clients keep reconnecting in the background.
  let bootTimer: NodeJS.Timeout | undefined;
  await Promise.race([subscribed, new Promise<void>((resolve) => { bootTimer = setTimeout(resolve, 3000); })]);
  clearTimeout(bootTimer);

  return {
    remote: true,
    subscribe: local.subscribe,
    async publish(matchId, msg) {
      local.deliver(matchId, msg);
      if (pub.status !== 'ready') return;
      // Not awaited: a slow Redis must not hold up the ball loop.
      pub.publish(CHANNEL, JSON.stringify({ from: self, matchId, msg })).catch(() => {});
    },
    announceWatched(matchIds) {
      if (pub.status === 'ready') pub.publish(CHANNEL, JSON.stringify({ from: self, watched: matchIds })).catch(() => {});
    },
    watchedElsewhere: (matchId) => [...elsewhere.values()].some((e) => e.until > Date.now() && e.matchIds.has(matchId)),
    async close() {
      clearInterval(ping);
      pub.disconnect();
      sub.disconnect();
    },
  };
}
