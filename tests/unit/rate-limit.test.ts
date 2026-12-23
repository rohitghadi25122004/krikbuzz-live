import { afterEach, describe, expect, it } from 'vitest';
import { createMemoryLimiter, createRateLimiter } from '../../server/src/realtime/rate-limit.ts';
import type { RateLimiter } from '../../server/src/types.ts';
import { startMiniRedis } from '../helpers/mini-redis.ts';
import type { MiniRedis } from '../helpers/mini-redis.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); });

async function redisLimiter(redis: MiniRedis): Promise<RateLimiter> {
  const limiter = createRateLimiter({ redisUrl: redis.url });
  cleanup.push(() => limiter.close());
  const seen = redis.commands.length;
  // INFO is the client's ready check, so the client is usable right after it.
  await expect.poll(() => redis.commands.slice(seen).includes('INFO')).toBe(true);
  await sleep(30);
  return limiter;
}

for (const kind of ['memory', 'redis'] as const) {
  describe(`${kind} limiter`, () => {
    async function make(): Promise<RateLimiter> {
      if (kind === 'redis') {
        const redis = await startMiniRedis();
        cleanup.push(() => redis.stop());
        return redisLimiter(redis);
      }
      const limiter = createRateLimiter({ redisUrl: null });
      cleanup.push(() => limiter.close());
      return limiter;
    }

    it('allows the limit, then says when to retry, per key', async () => {
      const limiter = await make();
      const hits = await Promise.all(Array.from({ length: 7 }, () => limiter.hit('chat:a', 5, 10_000)));
      expect(hits.map((h) => h.ok)).toEqual([true, true, true, true, true, false, false]);
      expect(hits[6]!.retryAfterMs).toBeGreaterThan(9000);
      expect(hits[6]!.retryAfterMs).toBeLessThanOrEqual(10_000);
      expect((await limiter.hit('chat:b', 5, 10_000)).ok).toBe(true);
    });

    it('slides, and refused attempts do not extend the wait', async () => {
      const limiter = await make();
      expect((await limiter.hit('k', 2, 400)).ok).toBe(true);
      await sleep(200);
      expect((await limiter.hit('k', 2, 400)).ok).toBe(true);
      const refused = await limiter.hit('k', 2, 400);
      expect(refused.ok).toBe(false);
      await sleep(refused.retryAfterMs + 20);
      expect((await limiter.hit('k', 2, 400)).ok).toBe(true);
      // The second hit is still inside the window.
      expect((await limiter.hit('k', 2, 400)).ok).toBe(false);
    });
  });
}

it('memory stays bounded', async () => {
  const limiter = createMemoryLimiter(100);
  for (let i = 0; i < 1000; i++) await limiter.hit(`k${i}`, 5, 10_000);
  expect(limiter.size).toBe(100);
  await limiter.close();
});

it('shares the count between two instances, and keeps limiting when Redis dies', async () => {
  const redis = await startMiniRedis();
  const [a, b] = [await redisLimiter(redis), await redisLimiter(redis)];
  const hits = await Promise.all(Array.from({ length: 10 }, (_, i) => (i % 2 ? a : b).hit('k', 5, 10_000)));
  expect(hits.filter((h) => h.ok)).toHaveLength(5);
  await redis.stop();
  const after = [];
  for (let i = 0; i < 6; i++) after.push((await a.hit('k', 5, 10_000)).ok);
  expect(after).toEqual([true, true, true, true, true, false]);
});
