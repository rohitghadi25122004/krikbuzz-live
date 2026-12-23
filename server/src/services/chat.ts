import type { ChatMessage } from '../../../shared/protocol.ts';
import { HttpError } from '../errors.ts';
import type { Bus, Chat, Db, Moderator, RateLimiter, Repo } from '../types.ts';

const MAX_CHARS = 300;
const HISTORY = 50;
const RATE_LIMIT = 5;
const RATE_WINDOW_MS = 10_000;

interface ChatRow { id: number; match_id: string; user_id: string; name: string; text: string; created_at: Date | string }

function toMessage(r: ChatRow): ChatMessage {
  return { id: r.id, matchId: r.match_id, userId: r.user_id, name: r.name, text: r.text, ts: new Date(r.created_at).toISOString() };
}

/**
 * Drops control characters, broken surrogates, text-direction overrides and invisible spaces (used to spoof or to hide words from
 * moderation). The zero-width joiner stays: emoji and Indic scripts need it.
 */
export function cleanText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .replace(/[\p{Cc}\p{Cs}\u200B\u200E\u200F\u202A-\u202E\u2060\u2066-\u2069]/gu, '')
    .replace(/ +/g, ' ')
    .trim();
}

function validate(raw: unknown): string {
  if (typeof raw !== 'string') throw new HttpError(400, 'bad_request', 'text is required');
  const text = cleanText(raw);
  if (!/[\p{L}\p{N}\p{P}\p{S}]/u.test(text)) throw new HttpError(400, 'bad_request', 'Message is empty');
  if ([...text].length > MAX_CHARS) throw new HttpError(400, 'bad_request', `Message is longer than ${MAX_CHARS} characters`);
  return text;
}

export function createChat({ db, repo, bus, moderator, limiter }: { db: Db; repo: Repo; bus: Bus; moderator: Moderator; limiter: RateLimiter }): Chat {
  async function requireMatch(matchId: string): Promise<void> {
    if (!(await repo.getMatch(matchId))) throw new HttpError(404, 'not_found', 'Match not found');
  }

  return {
    async send(matchId, user, raw) {
      await requireMatch(matchId);
      const text = validate(raw);
      const rate = await limiter.hit(`chat:${user.id}`, RATE_LIMIT, RATE_WINDOW_MS);
      if (!rate.ok) {
        const seconds = Math.max(1, Math.ceil(rate.retryAfterMs / 1000));
        throw new HttpError(429, 'rate_limited', `Too many messages, try again in ${seconds}s`, { 'Retry-After': String(seconds) });
      }
      const verdict = await moderator.check(text);
      if (!verdict.allowed) throw new HttpError(422, 'blocked', verdict.reason ?? 'Message blocked by moderation');
      const [row] = await db.query<ChatRow>(
        `INSERT INTO chat_messages (match_id, user_id, name, text) VALUES ($1, $2, $3, $4)
         RETURNING id, match_id, user_id, name, text, created_at`, [matchId, user.id, user.name, text]);
      const message = toMessage(row!);
      // The message is saved: failing the request now would only make the sender post it twice.
      try { await bus.publish(matchId, { type: 'chat', message }); } catch (err) { console.error('chat: publish failed', err); }
      return message;
    },

    async recent(matchId, limit = HISTORY) {
      await requireMatch(matchId);
      const rows = await db.query<ChatRow>(
        'SELECT id, match_id, user_id, name, text, created_at FROM chat_messages WHERE match_id = $1 ORDER BY id DESC LIMIT $2',
        [matchId, limit]);
      return rows.reverse().map(toMessage);
    },
  };
}
