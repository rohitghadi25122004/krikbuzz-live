import { createServer } from 'node:http';
import { connect as tcpConnect } from 'node:net';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { WebSocket } from 'ws';
import type { Ball, ServerMessage } from '../../shared/protocol.ts';
import { createBus } from '../../server/src/realtime/bus.ts';
import { createHub } from '../../server/src/realtime/hub.ts';
import type { HubOptions } from '../../server/src/realtime/hub.ts';
import type { Bus, MatchRow } from '../../server/src/types.ts';
import { startMiniRedis } from '../helpers/mini-redis.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const cleanup: (() => unknown)[] = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) await fn(); vi.restoreAllMocks(); });

const ball = (seq: number, pad = '') => ({ type: 'ball', matchId: 'demo', seq, commentary: pad || null }) as Ball;
const range = (from: number, to: number) => Array.from({ length: to - from + 1 }, (_, i) => from + i);

/** A match "database": reads take a snapshot at the start or the end of a random delay, as a real one may. */
function fakeRepo(delay: () => number = () => 0) {
  const balls: Ball[] = [];
  const reads = { match: 0, balls: 0 };
  async function read<T>(take: () => T): Promise<T> {
    const early = Math.random() < 0.5 ? { value: take() } : null;
    await sleep(delay());
    return early ? early.value : take();
  }
  return {
    balls, reads,
    getMatch: (id: string) => { reads.match++; return read(() => id === 'demo' ? { id, last_seq: balls.at(-1)?.seq ?? 0 } as MatchRow : null); },
    ballsSince: (_id: string, since: number, limit?: number) => { reads.balls++; return read(() => balls.filter((b) => b.seq > since).slice(0, limit)); },
  };
}

async function serve(options: Omit<HubOptions, 'bus'> & { bus?: Bus }) {
  const bus = options.bus ?? await createBus({ redisUrl: null });
  const hub = createHub({ ...options, bus });
  const server = createServer();
  hub.attach(server);
  await new Promise<void>((r) => { server.listen(0, '127.0.0.1', r); });
  cleanup.push(async () => { await hub.close(); server.closeAllConnections(); await new Promise((r) => server.close(r)); });
  return { hub, bus, port: (server.address() as AddressInfo).port };
}

function client(port: number, query = 'matchId=demo', headers: Record<string, string> = {}) {
  const ws = new WebSocket(`ws://127.0.0.1:${port}/ws?${query}`, { headers });
  const messages: ServerMessage[] = [];
  ws.on('message', (d) => messages.push(JSON.parse(String(d))));
  ws.on('error', () => {});
  const closed = new Promise<{ code: number; reason: string }>((r) => { ws.on('close', (code, reason) => r({ code, reason: String(reason) })); });
  cleanup.push(() => ws.terminate());
  return {
    ws, messages, closed,
    seqs: () => messages.flatMap((m) => m.type === 'ball' ? [m.seq] : []),
    replayed: () => messages.find((m) => m.type === 'replay_complete'),
    // The first message can be the viewer count, which goes out at most every 2 s.
    ready: () => expect.poll(() => messages.length, { interval: 5, timeout: 5000 }).toBeGreaterThan(0),
  };
}

describe('joining', () => {
  it('closes with a reason for an unknown match or a bad since', async () => {
    const { port, hub } = await serve({ repo: fakeRepo() });
    expect(await client(port, 'matchId=nope').closed).toEqual({ code: 4404, reason: 'Unknown match' });
    for (const since of ['-1', 'abc', '1.5', '']) expect((await client(port, `matchId=demo&since=${since}`).closed).code).toBe(4400);
    expect((await client(port, '').closed).code).toBe(4400);
    expect(hub.online('nope')).toBe(0);
  });

  it('replays in order, then replay_complete, then live; without since only live balls', async () => {
    const repo = fakeRepo();
    repo.balls.push(...range(1, 10).map((n) => ball(n)));
    const { port, bus } = await serve({ repo });
    const back = client(port, 'matchId=demo&since=4');
    const fresh = client(port);
    await expect.poll(() => back.replayed()).toEqual({ type: 'replay_complete', lastSeq: 10, replayed: 6 });
    await fresh.ready();
    repo.balls.push(ball(11));
    await bus.publish('demo', ball(11));
    await expect.poll(() => fresh.seqs()).toEqual([11]);
    await expect.poll(() => back.seqs()).toEqual(range(5, 11));
    const order = back.messages.map((m) => m.type).filter((t) => t !== 'presence');
    expect(order).toEqual([...Array(6).fill('ball'), 'replay_complete', 'ball']);
  });

  it('a since ahead of the match still gets new balls', async () => {
    const repo = fakeRepo();
    repo.balls.push(ball(1));
    const { port, bus } = await serve({ repo });
    const c = client(port, 'matchId=demo&since=500');
    await expect.poll(() => c.replayed()).toEqual({ type: 'replay_complete', lastSeq: 1, replayed: 0 });
    repo.balls.push(ball(2));
    await bus.publish('demo', ball(2));
    await expect.poll(() => c.seqs()).toEqual([2]);
  });

  it('asks the client to come back when the DB fails, without hurting others', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const repo = fakeRepo();
    const { port, bus } = await serve({ repo });
    const good = client(port);
    await good.ready();
    const ballsSince = repo.ballsSince;
    repo.ballsSince = async () => { throw new Error('db down'); };
    expect((await client(port, 'matchId=demo&since=0').closed).code).toBe(1011);
    repo.ballsSince = ballsSince;
    repo.balls.push(ball(1));
    await bus.publish('demo', ball(1));
    await expect.poll(() => good.seqs()).toEqual([1]);
  });
});

it('no gap, duplicate or reorder in any interleaving of replay, live, lost and late balls', async () => {
  const ROUNDS = 40;
  const TOTAL = 60;
  await Promise.all(range(1, ROUNDS).map(async () => {
    const repo = fakeRepo(() => Math.random() * 12);
    repo.balls.push(...range(1, 20).map((n) => ball(n)));
    // Tiny pages, so that balls keep arriving, getting lost and coming twice right at page boundaries.
    const { port, bus } = await serve({ repo, pageSize: 2 + (Math.random() < 0.5 ? 1 : 0) });
    let stop = false;
    const bowl = (async () => {
      for (let seq = 21; seq <= TOTAL; seq++) {
        repo.balls.push(ball(seq));
        // Some publishes get lost or come twice, as they may over Redis. The last one always arrives.
        const luck = Math.random();
        if (luck > 0.15 || seq === TOTAL) await bus.publish('demo', ball(seq));
        if (luck > 0.9) await bus.publish('demo', ball(seq));
        if (Math.random() < 0.7) await sleep(Math.random() * 6);
      }
      stop = true;
    })();
    const clients: { since: number; c: ReturnType<typeof client> }[] = [];
    while (!stop && clients.length < 6) {
      const since = Math.floor(Math.random() * 21);
      clients.push({ since, c: client(port, `matchId=demo&since=${since}`) });
      await sleep(Math.random() * 25);
    }
    await bowl;
    for (const { since, c } of clients) {
      await expect.poll(() => c.seqs().at(-1), { timeout: 10_000 }).toBe(TOTAL);
      await expect.poll(() => c.replayed()).toBeTruthy(); // follows one empty read after the last ball
      expect(c.seqs()).toEqual(range(since + 1, TOTAL));
      const at = c.messages.findIndex((m) => m.type === 'replay_complete');
      const done = c.messages[at] as Extract<ServerMessage, { type: 'replay_complete' }>;
      expect(c.messages.slice(0, at).filter((m) => m.type === 'ball')).toHaveLength(done.replayed);
      expect(done.lastSeq).toBe(since + done.replayed);
    }
  }));
});

it('clients at different positions never share a page', async () => {
  const repo = fakeRepo();
  repo.balls.push(...range(1, 20).map((n) => ball(n)));
  const getMatch = repo.getMatch;
  let open = () => {};
  const gate = new Promise<void>((r) => { open = r; });
  repo.getMatch = async (id) => { await gate; return getMatch(id); };
  const { port, bus, hub } = await serve({ repo, pageSize: 3 });
  // The first one keeps the match read busy, so the next two get its answer, and ask for balls, in the same tick.
  const online = (n: number) => expect.poll(() => hub.online('demo'), { interval: 2 }).toBe(n);
  client(port);
  await online(1);
  const far = client(port, 'matchId=demo&since=0');
  await online(2);
  const near = client(port, 'matchId=demo&since=18');
  await online(3);
  repo.balls.push(ball(21), ball(22));
  await bus.publish('demo', ball(22)); // 21 got lost
  open();
  await expect.poll(() => far.replayed()).toEqual({ type: 'replay_complete', lastSeq: 22, replayed: 22 });
  await expect.poll(() => near.replayed()).toEqual({ type: 'replay_complete', lastSeq: 22, replayed: 4 });
  expect(near.seqs()).toEqual(range(19, 22));
  expect(far.seqs()).toEqual(range(1, 22));
});

it('keeps commentary that arrives during a replay, after its ball', async () => {
  const repo = fakeRepo(() => 40);
  repo.balls.push(ball(1));
  const { port, bus, hub } = await serve({ repo });
  const c = client(port, 'matchId=demo&since=0');
  await expect.poll(() => hub.online('demo'), { interval: 2 }).toBe(1);
  await bus.publish('demo', { type: 'commentary', matchId: 'demo', seq: 1, text: 'Four!', source: 'template' });
  await expect.poll(() => c.messages.filter((m) => m.type !== 'presence').map((m) => m.type)).toEqual(['ball', 'replay_complete', 'commentary']);
});

it('100 clients get every ball within a second, serialised once, and share replay reads', async () => {
  // Slow enough that clients joining together overlap on any machine.
  const repo = fakeRepo(() => 50);
  repo.balls.push(...range(1, 240).map((n) => ball(n, 'x'.repeat(500))));
  const { port, bus, hub } = await serve({ repo });
  // As after a dropped network: everyone comes back from the same ball.
  const clients = range(1, 100).map(() => client(port, 'matchId=demo&since=100'));
  await expect.poll(() => clients.every((c) => c.replayed()), { timeout: 10_000 }).toBe(true);
  expect(hub.online('demo')).toBe(100);
  expect(repo.reads.balls).toBeLessThan(50);
  const stringify = vi.spyOn(JSON, 'stringify');
  const times: number[] = [];
  for (const seq of range(241, 250)) {
    repo.balls.push(ball(seq));
    const t = performance.now();
    await bus.publish('demo', ball(seq));
    await expect.poll(() => clients.every((c) => c.seqs().at(-1) === seq), { interval: 5 }).toBe(true);
    times.push(performance.now() - t);
  }
  expect(stringify.mock.calls.filter(([m]) => (m as Ball)?.type === 'ball')).toHaveLength(10);
  expect(Math.max(...times)).toBeLessThan(1000);
  for (const c of clients) expect(c.seqs()).toEqual(range(101, 250));
});

/** Speaks just enough HTTP to join, then never reads a byte. */
async function stalledClient(port: number, query: string) {
  const socket = tcpConnect(port, '127.0.0.1');
  cleanup.push(() => socket.destroy());
  socket.on('error', () => {});
  socket.pause();
  socket.write(`GET /ws?${query} HTTP/1.1\r\nHost: x\r\nUpgrade: websocket\r\nConnection: Upgrade\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: ${Buffer.from('0123456789abcdef').toString('base64')}\r\n\r\n`);
  return socket;
}

it('drops a client that stops reading; the others do not notice', async () => {
  const repo = fakeRepo();
  const { port, bus, hub } = await serve({ repo, maxBufferedBytes: 200_000 });
  const good = client(port);
  await good.ready();
  await stalledClient(port, 'matchId=demo');
  await expect.poll(() => hub.online('demo')).toBe(2);
  let seq = 0;
  while (hub.online('demo') === 2 && seq < 2000) {
    const b = ball(++seq, 'x'.repeat(50_000));
    repo.balls.push(b);
    await bus.publish('demo', b);
    await sleep(1);
  }
  expect(hub.online('demo')).toBe(1);
  await expect.poll(() => good.seqs().at(-1)).toBe(seq);
  expect(good.seqs()).toEqual(range(1, seq));
});

it('a stalled replay is cut off instead of filling memory', async () => {
  const repo = fakeRepo();
  repo.balls.push(...range(1, 1000).map((n) => ball(n, 'x'.repeat(20_000))));
  const { port, hub } = await serve({ repo, replayStallMs: 300 });
  await stalledClient(port, 'matchId=demo&since=0');
  await expect.poll(() => hub.online('demo')).toBe(1);
  await expect.poll(() => hub.online('demo'), { timeout: 5000 }).toBe(0);
});

it('a client that only sips its replay is cut off too; a slow DB is not held against a client', async () => {
  const repo = fakeRepo();
  repo.balls.push(...range(1, 1000).map((n) => ball(n, 'x'.repeat(20_000))));
  const limits = { pageSize: 100, replayStallMs: 300, replayPageMs: 10 };
  const { port, hub } = await serve({ repo, ...limits });
  const sipper = await stalledClient(port, 'matchId=demo&since=0');
  let taken = 0;
  sipper.on('data', (d) => { taken += d.length; sipper.pause(); });
  const sip = setInterval(() => sipper.resume(), 20);
  cleanup.push(() => clearInterval(sip));
  await expect.poll(() => hub.online('demo')).toBe(1);
  await expect.poll(() => hub.online('demo'), { timeout: 5000 }).toBe(0);
  expect(taken).toBeGreaterThan(200_000);

  const slowDb = fakeRepo(() => 80);
  slowDb.balls.push(...range(1, 1000).map((n) => ball(n)));
  const other = await serve({ repo: slowDb, ...limits });
  const good = client(other.port, 'matchId=demo&since=0');
  await expect.poll(() => good.replayed(), { timeout: 5000 }).toEqual({ type: 'replay_complete', lastSeq: 1000, replayed: 1000 });
});

it('limits open sockets per address, and frees the place when one closes', async () => {
  const { port, hub } = await serve({ repo: fakeRepo(), config: { trustedHops: 1 }, maxSocketsPerAddress: 3, presenceMs: 20 });
  const from = (ip: string) => client(port, 'matchId=demo', { 'x-forwarded-for': ip });
  const first = range(1, 3).map(() => from('203.0.113.1'));
  await Promise.all(first.map((c) => c.ready()));
  expect((await from('203.0.113.1').closed).code).toBe(4429);
  await from('203.0.113.2').ready();
  first[0]!.ws.close();
  await first[0]!.closed;
  await from('203.0.113.1').ready();
  expect(hub.online('demo')).toBe(4);
});

it('drops sockets that stop answering pings, keeps the rest', async () => {
  const { port, hub } = await serve({ repo: fakeRepo(), pingMs: 60 });
  const good = client(port);
  await good.ready();
  await stalledClient(port, 'matchId=demo');
  await expect.poll(() => hub.online('demo')).toBe(2);
  await expect.poll(() => hub.online('demo')).toBe(1);
  await sleep(200);
  expect(hub.online('demo')).toBe(1);
  expect(good.ws.readyState).toBe(good.ws.OPEN);
});

it('ignores client messages, and an oversized one closes only its sender', async () => {
  const { port, bus } = await serve({ repo: fakeRepo() });
  const [a, b] = [client(port), client(port)];
  await a.ready();
  await b.ready();
  a.ws.send('{"type":"ball","seq":99}');
  b.ws.send('x'.repeat(5000));
  expect((await b.closed).code).toBe(1009);
  await bus.publish('demo', ball(1));
  await expect.poll(() => a.seqs()).toEqual([1]);
});

it('presence: at most one per interval, ending on the right number', async () => {
  const { port } = await serve({ repo: fakeRepo(), presenceMs: 300 });
  const first = client(port);
  await first.ready();
  const others = range(1, 9).map(() => client(port));
  await Promise.all(others.map((c) => c.ready()));
  const online = () => first.messages.flatMap((m) => m.type === 'presence' ? [m.online] : []);
  await expect.poll(() => online().at(-1)).toBe(10);
  expect(online().length).toBeLessThanOrEqual(4);
  for (const c of others) c.ws.close();
  await expect.poll(() => online().at(-1)).toBe(1);
  const settled = online().length;
  await sleep(700);
  expect(online()).toHaveLength(settled);
});

it('refuses other paths and closes clients on shutdown', async () => {
  const { port, hub } = await serve({ repo: fakeRepo() });
  const wrong = new WebSocket(`ws://127.0.0.1:${port}/other`);
  const status = await new Promise((r) => { wrong.on('unexpected-response', (_q, res) => r(res.statusCode)); wrong.on('error', () => {}); });
  expect(status).toBe(404);
  const c = client(port);
  await c.ready();
  await hub.close();
  expect((await c.closed).code).toBe(1001);
});

it('two instances over Redis: every client once; when Redis dies the DB fills in', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const redis = await startMiniRedis();
  const repo = fakeRepo(() => 2);
  const buses = [await createBus({ redisUrl: redis.url }), await createBus({ redisUrl: redis.url })];
  for (const bus of buses) cleanup.push(() => bus.close());
  const a = await serve({ repo, bus: buses[0]!, dbPollMs: 200 });
  const b = await serve({ repo, bus: buses[1]!, dbPollMs: 200 });
  const clients = [...range(1, 5).map(() => client(a.port)), ...range(1, 5).map(() => client(b.port))];
  await Promise.all(clients.map((c) => c.ready()));
  const bowl = async (seq: number) => { repo.balls.push(ball(seq)); await a.bus.publish('demo', ball(seq)); await sleep(5); };
  for (const seq of range(1, 20)) await bowl(seq);
  await expect.poll(() => clients.every((c) => c.seqs().length === 20)).toBe(true);
  await redis.stop();
  for (const seq of range(21, 40)) await bowl(seq);
  await expect.poll(() => clients.every((c) => c.seqs().at(-1) === 40), { timeout: 3000 }).toBe(true);
  for (const c of clients) expect(c.seqs()).toEqual(range(1, 40));
});

it('knows a match is watched when its only viewers are on another instance', async () => {
  vi.spyOn(console, 'error').mockImplementation(() => {});
  const redis = await startMiniRedis();
  cleanup.push(() => redis.stop());
  const buses = [await createBus({ redisUrl: redis.url }), await createBus({ redisUrl: redis.url })];
  for (const bus of buses) cleanup.push(() => bus.close());
  const a = await serve({ repo: fakeRepo(), bus: buses[0]!, announceMs: 20 });
  const b = await serve({ repo: fakeRepo(), bus: buses[1]!, announceMs: 20 });
  expect(a.hub.isWatched('demo')).toBe(false);
  const fan = client(b.port);
  await expect.poll(() => a.hub.isWatched('demo')).toBe(true);
  expect([a.hub.online('demo'), a.hub.isWatched('final')]).toEqual([0, false]);
  fan.ws.close();
  await expect.poll(() => b.hub.isWatched('demo')).toBe(false);
  // An instance that leaves, or dies, is forgotten after a few seconds.
  await sleep(50);
  vi.spyOn(Date, 'now').mockReturnValue(Date.now() + 10_000);
  expect(a.hub.isWatched('demo')).toBe(false);
});
