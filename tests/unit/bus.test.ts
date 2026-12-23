import { afterEach, expect, it, vi } from 'vitest';
import type { ServerMessage } from '../../shared/protocol.ts';
import { createBus } from '../../server/src/realtime/bus.ts';
import { startMiniRedis } from '../helpers/mini-redis.ts';

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks(); });

const msg = (online: number): ServerMessage => ({ type: 'presence', matchId: 'demo', online });
async function connect(redisUrl: string | null) {
  const bus = await createBus({ redisUrl });
  cleanup.push(() => bus.close());
  const got: number[] = [];
  bus.subscribe((_id, m) => { if (m.type === 'presence') got.push(m.online); });
  return { bus, got };
}

it('in-process: every listener gets it, even when one throws', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const { bus, got } = await connect(null);
  bus.subscribe(() => { throw new Error('boom'); });
  const later: string[] = [];
  bus.subscribe((id) => { later.push(id); });
  await bus.publish('demo', msg(1));
  expect(got).toEqual([1]);
  expect(later).toEqual(['demo']);
});

it('redis: exactly once everywhere, in order, own instance included', async () => {
  const redis = await startMiniRedis();
  cleanup.push(() => redis.stop());
  const a = await connect(redis.url);
  const b = await connect(redis.url);
  for (let i = 1; i <= 50; i++) await a.bus.publish('demo', msg(i));
  await b.bus.publish('demo', msg(99));
  const sent = Array.from({ length: 50 }, (_, i) => i + 1);
  await expect.poll(() => a.got.length).toBe(51);
  await expect.poll(() => b.got.length).toBe(51);
  await new Promise((r) => setTimeout(r, 50));
  expect(a.got.filter((n) => n !== 99)).toEqual(sent);
  expect(b.got.filter((n) => n !== 99)).toEqual(sent);
  expect(a.got).toHaveLength(51);
});

it('redis dies: publish neither throws nor stalls, delivers locally, and recovers', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  vi.spyOn(console, 'log').mockImplementation(() => {});
  let redis = await startMiniRedis();
  const a = await connect(redis.url);
  const b = await connect(redis.url);
  await redis.stop();
  const started = performance.now();
  for (let i = 1; i <= 20; i++) await a.bus.publish('demo', msg(i));
  expect(performance.now() - started).toBeLessThan(100);
  expect(a.got).toHaveLength(20);

  redis = await startMiniRedis(redis.port);
  cleanup.unshift(() => redis.stop());
  await expect.poll(() => redis.subscribers(), { timeout: 5000 }).toBe(2);
  await expect.poll(async () => { await a.bus.publish('demo', msg(1000)); return b.got.includes(1000); }, { timeout: 5000 }).toBe(true);
});

it('starts even when redis is unreachable', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const redis = await startMiniRedis();
  await redis.stop();
  const { bus, got } = await connect(redis.url);
  await bus.publish('demo', msg(7));
  expect(got).toEqual([7]);
}, 10_000);
