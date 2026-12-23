import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball } from '../../shared/protocol.ts';
import { createDb } from '../../server/src/db/index.ts';
import { DEMO_TEAMS } from '../../server/src/engine/teams.ts';
import { createBus } from '../../server/src/realtime/bus.ts';
import { parseSimulateOptions } from '../../server/src/routes/simulate.ts';
import { createRepo } from '../../server/src/services/repo.ts';
import { createRunner } from '../../server/src/sim/runner.ts';
import type { RunnerDeps } from '../../server/src/sim/runner.ts';
import type { Bus, Db, Repo } from '../../server/src/types.ts';

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
let db: Db;
let repo: Repo;
let bus: Bus;
let n = 0;
const cleanup: (() => unknown)[] = [];
beforeAll(async () => { db = await createDb({ databaseUrl: null, dataDir: 'memory://' }); repo = createRepo(db); });
afterAll(() => db.close());
beforeEach(async () => { bus = await createBus({ redisUrl: null }); });
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
  vi.restoreAllMocks();
  await db.query("UPDATE matches SET status = 'scheduled'");
  await db.query('DELETE FROM leases');
  await db.query('DELETE FROM settings');
});

async function match(o: { status?: string; loop?: boolean; overs?: number; intervalMs?: number } = {}): Promise<string> {
  const id = `m${++n}`;
  await db.query('INSERT INTO matches (id, title, status, loop, overs, teams, interval_ms) VALUES ($1, $1, $2, $3, $4, $5::jsonb, $6)',
    [id, o.status ?? 'live', o.loop ?? true, o.overs ?? 1, JSON.stringify(DEMO_TEAMS), o.intervalMs ?? 40]);
  return id;
}
function runner(o: Partial<RunnerDeps> & { id?: string } = {}) {
  const r = createRunner({ db, repo, bus, config: { instanceId: o.id ?? 'a', keepGames: 5 }, superviseMs: 100, ...o });
  cleanup.push(() => r.stop());
  return r;
}
/** Every ball published for a match, with the time it came. */
function record(id: string) {
  const seen: { ball: Ball; at: number }[] = [];
  bus.subscribe((matchId, m) => { if (matchId === id && m.type === 'ball') seen.push({ ball: m, at: performance.now() }); });
  return seen;
}
const expectUnbroken = (seen: { ball: Ball }[]) => expect(seen.map((s) => s.ball.seq)).toEqual(seen.map((_, i) => i + 1));

describe('bowlOnce', () => {
  it('persists, publishes, then tells listeners; parallel calls queue up', async () => {
    const id = await match();
    const seen = record(id);
    const r = runner();
    vi.spyOn(console, 'error').mockImplementation(() => {});
    r.onBall(() => { throw new Error('bad listener'); });
    const heard: number[] = [];
    r.onBall(async (b) => { expect(seen.at(-1)!.ball.seq).toBe(b.seq); heard.push(b.seq); });
    const balls = await Promise.all(Array.from({ length: 10 }, () => r.bowlOnce(id)));
    expect(balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);
    expect(heard).toEqual(balls.map((b) => b.seq));
    expect((await repo.ballsSince(id, 0)).map((b) => b.seq)).toEqual(heard);
  });

  it('recovers when another instance bowled in between', async () => {
    const id = await match();
    const [a, b] = [runner(), runner({ id: 'b' })];
    await a.bowlOnce(id);
    await b.bowlOnce(id);
    await b.bowlOnce(id);
    expect((await a.bowlOnce(id)).seq).toBe(4);
    expectUnbroken((await repo.ballsSince(id, 0)).map((ball) => ({ ball })));
  });

  it('still publishes a ball whose commit answer was lost', async () => {
    const id = await match();
    const seen = record(id);
    let lose = true;
    const flaky: Repo = { ...repo, async appendBall(ball) { await repo.appendBall(ball); if (lose) { lose = false; throw new Error('connection reset'); } } };
    const r = runner({ repo: flaky });
    await r.bowlOnce(id);
    await r.bowlOnce(id);
    expect(seen.map((s) => s.ball.seq)).toEqual([1, 2]);
  });

  it('fails cleanly when the DB refuses, and an unknown match is a 404', async () => {
    const id = await match();
    const r = runner({ repo: { ...repo, appendBall: async () => { throw new Error('db down'); } } });
    await expect(r.bowlOnce(id)).rejects.toThrow('db down');
    await expect(r.bowlOnce('nope')).rejects.toMatchObject({ status: 404 });
  });
});

describe('the loop', () => {
  it('keeps its rhythm through innings breaks and into the next game', async () => {
    const id = await match({ intervalMs: 200 });
    const seen = record(id);
    const pruned = vi.fn(async () => { await sleep(400); });
    await runner({ repo: { ...repo, prune: pruned } }).start();
    await expect.poll(() => seen.at(-1)?.ball.game, { timeout: 15_000 }).toBe(2);
    expectUnbroken(seen);
    const gaps = seen.slice(1).map((s, i) => s.at - seen[i]!.at);
    // Pruning takes 400 ms here, so a loop that waited for it would show a gap of 600.
    expect(Math.max(...gaps)).toBeLessThan(550);
    const average = (seen.at(-1)!.at - seen[0]!.at) / (seen.length - 1);
    expect(average).toBeLessThan(230);
    expect(pruned).toHaveBeenCalledTimes(1);
  });

  it('does not bowl a burst after a stall', async () => {
    const id = await match({ intervalMs: 100 });
    const seen = record(id);
    let stall = 0;
    await runner({ repo: { ...repo, async appendBall(b) { if (b.seq === 5) { stall = performance.now(); await sleep(900); } await repo.appendBall(b); } } }).start();
    await expect.poll(() => seen.length, { timeout: 5000 }).toBeGreaterThan(9);
    expect(stall).toBeGreaterThan(0);
    const after = seen.slice(4, 9).map((s) => s.at);
    for (let i = 1; i < after.length; i++) expect(after[i]! - after[i - 1]!).toBeGreaterThan(60);
  });

  it('goes on after DB errors', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await match();
    const seen = record(id);
    let calls = 0;
    await runner({ repo: { ...repo, async appendBall(b) { if (++calls >= 3 && calls <= 5) throw new Error('db down'); await repo.appendBall(b); } } }).start();
    await expect.poll(() => seen.length, { timeout: 5000 }).toBeGreaterThan(6);
    expectUnbroken(seen);
  });

  it('a non-looping match ends as complete, and starting it again plays a new game', async () => {
    const id = await match({ loop: false, status: 'scheduled', intervalMs: 20 });
    const seen = record(id);
    const r = runner();
    await r.start();
    await sleep(150);
    expect(seen).toHaveLength(0);
    expect(await r.simulate(id, {})).toEqual({ status: 'live', matchId: id, intervalMs: 20, lastSeq: expect.any(Number) });
    const status = async () => (await repo.getMatch(id))!.status;
    await expect.poll(status, { timeout: 5000 }).toBe('complete');
    const total = seen.length;
    expect(seen.at(-1)!.ball.matchComplete).toBe(true);
    // A crash right before the status was written must not start another game.
    await repo.setMatch(id, { status: 'live' });
    await expect.poll(status).toBe('complete');
    await sleep(100);
    expect(seen).toHaveLength(total);
    await expect(r.simulate(id, { action: 'resume' })).rejects.toMatchObject({ status: 409 });
    await r.simulate(id, { action: 'start' });
    await expect.poll(() => seen.length, { timeout: 5000 }).toBeGreaterThan(total);
    expect(seen[total]!.ball).toMatchObject({ seq: total + 1, game: 2, innings: 1, over: 1 });
    await expect.poll(status, { timeout: 5000 }).toBe('complete');
  });
});

describe('two instances', () => {
  it('only the leaseholder bowls; a clean stop hands over fast', async () => {
    const id = await match();
    const seen = record(id);
    const by: string[] = [];
    const [a, b] = [runner(), runner({ id: 'b' })];
    a.onBall(() => { by.push('a'); });
    b.onBall(() => { by.push('b'); });
    await a.start();
    await b.start();
    await expect.poll(() => seen.length).toBeGreaterThan(8);
    expect(by).not.toContain('b');
    await a.stop();
    await expect.poll(() => by.includes('b'), { timeout: 1000 }).toBe(true);
    await expect.poll(() => seen.length, { timeout: 5000 }).toBeGreaterThan(14);
    expect(by.lastIndexOf('a')).toBeLessThan(by.indexOf('b'));
    expectUnbroken(seen);
  });

  it('takes over when the leader hangs, and the old leader does not bowl when it wakes up', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const id = await match();
    const seen = record(id);
    let hung = false;
    const wake: (() => void)[] = [];
    const freeze = async () => { if (hung) await new Promise<void>((r) => { wake.push(r); }); };
    const slowDb: Db = { ...db, async query(sql, params) { await freeze(); return db.query(sql, params); } };
    const by: string[] = [];
    const a = runner({ leaseMs: 500, db: slowDb, repo: { ...repo, async getMatch(m) { await freeze(); return repo.getMatch(m); } } });
    const b = runner({ id: 'b', leaseMs: 500 });
    a.onBall(() => { by.push('a'); });
    b.onBall(() => { by.push('b'); });
    await a.start();
    await b.start();
    await expect.poll(() => by.length).toBeGreaterThan(3);
    hung = true;
    await expect.poll(() => by.includes('b'), { timeout: 3000 }).toBe(true);
    hung = false;
    for (const go of wake.splice(0)) go();
    const from = by.length;
    await expect.poll(() => by.length, { timeout: 5000 }).toBeGreaterThan(from + 5);
    // One ball that was already past the lease check may still land; the seq check keeps it in line.
    expect(by.slice(from + 1)).not.toContain('a');
    const stored = await repo.ballsSince(id, 0);
    expectUnbroken(stored.map((ball) => ({ ball })));
  });

  it('simulate works on an instance that is not the leader', async () => {
    const id = await match({ loop: false, status: 'scheduled', intervalMs: 50, overs: 5 });
    const seen = record(id);
    await runner().start();
    const other = runner({ id: 'b' });
    await other.start();
    await other.simulate(id, { action: 'start', next: 'six' });
    await expect.poll(() => seen.length).toBeGreaterThan(1);
    expect(seen[0]!.ball.runsBat).toBe(6);
    await other.simulate(id, { action: 'pause' });
    await sleep(150);
    const paused = seen.length;
    await sleep(200);
    expect(seen).toHaveLength(paused);
    expect(await other.simulate(id, { action: 'resume', intervalMs: 100, next: 'wicket' })).toMatchObject({ status: 'live', intervalMs: 100 });
    await expect.poll(() => seen.length).toBeGreaterThan(paused);
    expect(seen[paused]!.ball.wicket).not.toBeNull();
  });
});

it('simulate refuses to pause the looping match, or a match that is not running', async () => {
  const demo = await match();
  const final = await match({ loop: false, status: 'scheduled' });
  const r = runner();
  await expect(r.simulate(demo, { action: 'pause' })).rejects.toMatchObject({ status: 409, code: 'always_live' });
  await expect(r.simulate(final, { action: 'pause' })).rejects.toMatchObject({ status: 409, code: 'not_live' });
  await expect(r.simulate('nope', {})).rejects.toMatchObject({ status: 404 });
});

it('validates the simulate body', () => {
  expect(parseSimulateOptions(undefined)).toEqual({});
  expect(parseSimulateOptions({ action: 'pause', intervalMs: 2000, next: 'four' })).toEqual({ action: 'pause', intervalMs: 2000, next: 'four' });
  for (const body of [[], 'x', null, { action: 'stop' }, { next: 'dot' }, { intervalMs: 10 }, { intervalMs: 9999 }, { intervalMs: '2000' }, { intervalMs: 200.5 }, { action: null }]) {
    expect(() => parseSimulateOptions(body), JSON.stringify(body)).toThrow(expect.objectContaining({ status: 400 }));
  }
});
