import { randomUUID } from 'node:crypto';
import { Redis } from 'ioredis';
import type { Config, RateLimiter } from '../types.ts';

type Hit = { ok: boolean; retryAfterMs: number };

const MAX_KEYS = 20_000;

export function createMemoryLimiter(maxKeys = MAX_KEYS): RateLimiter & { readonly size: number } {
  // Oldest-used key first, because every hit re-inserts its key.
  const windows = new Map<string, { hits: number[]; expires: number }>();
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const [key, w] of windows) if (w.expires <= now) windows.delete(key);
  }, 30_000);
  sweep.unref();

  return {
    get size() { return windows.size; },
    async hit(key, limit, windowMs) {
      const now = Date.now();
      const hits = (windows.get(key)?.hits ?? []).filter((t) => t > now - windowMs);
      const ok = hits.length < limit;
      if (ok) hits.push(now);
      windows.delete(key);
      if (hits.length > 0) windows.set(key, { hits, expires: hits[hits.length - 1]! + windowMs });
      if (windows.size > maxKeys) windows.delete(windows.keys().next().value!);
      return { ok, retryAfterMs: ok ? 0 : Math.max(1, (hits[0] ?? now) + windowMs - now) };
    },
    async close() { clearInterval(sweep); windows.clear(); },
  };
}

export function createRateLimiter(config: Pick<Config, 'redisUrl'>): RateLimiter {
  const memory = createMemoryLimiter();
  if (!config.redisUrl) return memory;

  const redis = new Redis(config.redisUrl, {
    protocol: 2, maintNotifications: 'disabled', connectTimeout: 3000, commandTimeout: 500, socketTimeout: 5000,
    enableOfflineQueue: false, autoResendUnfulfilledCommands: false,
    retryStrategy: (times: number) => Math.min(100 * times, 2000),
  });
  let down = false;
  redis.on('error', (err: Error) => {
    if (!down) console.error('[rate-limit] redis unavailable, limiting per instance:', err.message);
    down = true;
  });
  redis.on('ready', () => { down = false; });

  async function redisHit(key: string, limit: number, windowMs: number): Promise<Hit> {
    const name = `krikbuzz:rl:${key}`;
    const now = Date.now();
    const member = randomUUID();
    // MULTI is atomic, so two instances can never both take the last free slot.
    const replies = await redis.multi()
      .zremrangebyscore(name, '-inf', now - windowMs)
      .zadd(name, now, member)
      .zcard(name)
      .zrange(name, 0, 0, 'WITHSCORES')
      .pexpire(name, windowMs)
      .exec();
    if (!replies) throw new Error('transaction aborted');
    for (const [err] of replies) if (err) throw err;
    const count = Number(replies[2]![1]);
    if (count <= limit) return { ok: true, retryAfterMs: 0 };
    // Refused attempts do not count, otherwise someone who keeps trying is never let back in.
    await redis.zrem(name, member);
    const oldest = Number((replies[3]![1] as string[])[1]);
    return { ok: false, retryAfterMs: Math.max(1, oldest + windowMs - now) };
  }

  return {
    async hit(key, limit, windowMs) {
      if (redis.status === 'ready') {
        try { return await redisHit(key, limit, windowMs); } catch { /* fall back below */ }
      }
      return memory.hit(key, limit, windowMs);
    },
    async close() { redis.disconnect(); await memory.close(); },
  };
}
