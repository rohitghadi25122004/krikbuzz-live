import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, Bucket, ServerMessage, User } from '../../shared/protocol.ts';
import { predictionsRoutes } from '../../server/src/routes/predictions.ts';
import { createPredictions } from '../../server/src/services/predictions.ts';
import type { AppContext, Auth, Bus, Db, MatchRow, Predictions, Queryable, Repo } from '../../server/src/types.ts';

const M = 'demo';
const OVERS = 5;
let pg: PGlite;
let db: Db;
let predictions: Predictions;
let published: ServerMessage[];
let seq: number;

const bus: Bus = { publish: async (_id, msg) => { published.push(msg); }, subscribe: () => {}, close: async () => {} };
const repo = { getMatch: async (id: string) => (await db.query<MatchRow>('SELECT * FROM matches WHERE id = $1', [id]))[0] ?? null } as Repo;
const wrap = (c: { query: PGlite['query'] }): Queryable => ({ query: async <T>(sql: string, params?: unknown[]) => (await c.query<T>(sql, params)).rows });

interface Spec { game?: number; innings?: 1 | 2; over: number; overRuns?: number; end?: 'over' | 'innings' | 'match' }

function makeBall({ game = 1, innings = 1, over, overRuns = 0, end }: Spec): Ball {
  seq++;
  return {
    type: 'ball', matchId: M, seq, game, innings, over, ball: 1, legal: true,
    battingTeam: 'A', bowlingTeam: 'B', batter: 'a1', nonStriker: 'a2', bowler: 'b1',
    runsBat: 0, extras: null, runs: 0, wicket: null, newBatter: null,
    score: { runs: 0, wickets: 0, legalBalls: 1, overs: '0.1', runRate: 0 }, target: null,
    overComplete: end === 'over', overRuns, inningsComplete: end === 'innings' || end === 'match', matchComplete: end === 'match',
    result: null, commentary: null, commentarySource: null, ts: new Date().toISOString(),
  };
}

async function store(b: Ball, q: Queryable = db): Promise<void> {
  await q.query(
    `INSERT INTO balls (match_id, seq, game, innings, over_no, ball_no, legal, runs, over_complete, innings_complete, payload)
     VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11::jsonb)`,
    [M, b.seq, b.game, b.innings, b.over, b.ball, b.legal, b.runs, b.overComplete, b.inningsComplete, JSON.stringify(b)]);
  await q.query('UPDATE matches SET last_seq = $2, current_game = $3 WHERE id = $1', [M, b.seq, b.game]);
}

/** Stores a ball and runs the listener, as the runner does. */
async function bowl(spec: Spec): Promise<void> {
  const b = makeBall(spec);
  await store(b);
  await predictions.onBall(b);
}

const predict = (user: string, innings: number, over: number, bucket: Bucket = '0-5') => predictions.create(M, user, { innings, over, bucket });
const statuses = async (user: string) => (await predictions.mine(M, user)).reverse().map((p) => p.status);

beforeAll(async () => {
  pg = new PGlite('memory://');
  await pg.exec(readFileSync(new URL('../../server/src/db/schema.sql', import.meta.url), 'utf8'));
  db = { ...wrap(pg), tx: (fn) => pg.transaction((t) => fn(wrap(t as unknown as PGlite))) as never, close: () => pg.close() };
  for (const u of ['u1', 'u2', 'u3', 'u4']) {
    await db.query('INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)', [u, `${u}@secret.test`, `Fan ${u}`, 'x']);
  }
});
afterAll(() => pg.close());

beforeEach(async () => {
  await pg.exec('DELETE FROM predictions; DELETE FROM balls; DELETE FROM matches;');
  await db.query('INSERT INTO matches (id, title, status, loop, overs, teams) VALUES ($1, $2, $3, true, $4, $5::jsonb)', [M, 'Demo', 'live', OVERS, '[]']);
  seq = 0;
  published = [];
  predictions = createPredictions({ db, repo, bus });
});

describe('create', () => {
  it('stores a pending prediction', async () => {
    expect(await predict('u1', 1, 1, '6-10')).toMatchObject({
      matchId: M, game: 1, innings: 1, over: 1, bucket: '6-10', status: 'pending', points: null, actualRuns: null,
      createdAt: expect.stringMatching(/^\d{4}-.*Z$/),
    });
  });

  it.each([
    [undefined], [null], [{}], [{ innings: 3, over: 1, bucket: '0-5' }], [{ innings: '1', over: 1, bucket: '0-5' }],
    [{ innings: 1, over: 0, bucket: '0-5' }], [{ innings: 1, over: 1.5, bucket: '0-5' }], [{ innings: 1, over: OVERS + 1, bucket: '0-5' }],
    [{ innings: 1, over: '2', bucket: '0-5' }], [{ innings: 1, over: 1, bucket: '5-9' }], [{ innings: 1, over: 1 }],
  ])('rejects %j with 400', async (body) => {
    await expect(predictions.create(M, 'u1', body as never)).rejects.toMatchObject({ status: 400 });
  });

  it('404s for an unknown match', async () => {
    await expect(predictions.create('nope', 'u1', { innings: 1, over: 1, bucket: '0-5' })).rejects.toMatchObject({ status: 404 });
  });

  it('locks overs that are finished or in progress, and leaves later ones open', async () => {
    await bowl({ over: 1, end: 'over' });
    await bowl({ over: 2 });
    for (const over of [1, 2]) await expect(predict('u1', 1, over)).rejects.toMatchObject({ status: 409, code: 'over_locked' });
    await expect(predict('u1', 1, 3)).resolves.toMatchObject({ over: 3 });
    await expect(predict('u1', 2, 1)).resolves.toMatchObject({ innings: 2 });
  });

  it('locks unbowled overs of an innings that ended early, before and after the next one starts', async () => {
    await bowl({ over: 2, end: 'innings' });
    await expect(predict('u1', 1, 4)).rejects.toMatchObject({ code: 'over_locked' });
    await bowl({ innings: 2, over: 1 });
    await expect(predict('u1', 1, 4)).rejects.toMatchObject({ code: 'over_locked' });
  });

  it('sees a ball that was committed while it waited for the match lock', async () => {
    const statements: string[] = [];
    const racing: Db = {
      ...db,
      tx: (fn) => db.tx((q) => fn({
        query: async <T>(sql: string, params?: unknown[]) => {
          statements.push(sql);
          if (sql.includes('FOR SHARE')) await store(makeBall({ over: 1 }), q);
          return q.query<T>(sql, params);
        },
      })),
    };
    const svc = createPredictions({ db: racing, repo, bus });
    await expect(svc.create(M, 'u1', { innings: 1, over: 1, bucket: '0-5' })).rejects.toMatchObject({ status: 409, code: 'over_locked' });
    expect(statements[0]).toMatch(/FROM matches WHERE id = \$1 FOR SHARE/);
    expect(statements.some((s) => s.includes('INSERT'))).toBe(false);
  });

  it('accepts only one of several simultaneous predictions for the same over', async () => {
    const results = await Promise.allSettled((['0-5', '6-10', '11+', '0-5'] as Bucket[]).map((b) => predict('u1', 1, 1, b)));
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    for (const r of results) if (r.status === 'rejected') expect(r.reason).toMatchObject({ status: 409, code: 'already_predicted' });
    await expect(predict('u2', 1, 1)).resolves.toBeTruthy();
  });

  it('targets the next game once a looping match has finished', async () => {
    await predict('u1', 1, 1);
    await bowl({ over: 1, end: 'over' });
    await bowl({ innings: 2, over: 1, end: 'match' });
    expect(await predict('u1', 1, 1)).toMatchObject({ game: 2 });
    await bowl({ game: 2, over: 1 });
    await expect(predict('u2', 1, 1)).rejects.toMatchObject({ code: 'over_locked' });
    expect(await predict('u2', 1, 2)).toMatchObject({ game: 2 });
  });

  it('is closed after a match that does not loop', async () => {
    await db.query('UPDATE matches SET loop = false');
    await bowl({ innings: 2, over: 1, end: 'match' });
    await expect(predict('u1', 1, 1)).rejects.toMatchObject({ code: 'over_locked' });
    expect(await predictions.window(M)).toBeNull();
  });
});

describe('window', () => {
  it.each<[string, Spec | null, unknown]>([
    ['no balls yet', null, { game: 1, innings: 1, over: 1 }],
    ['mid-over', { over: 2 }, { game: 1, innings: 1, over: 3 }],
    ['between overs', { over: 2, end: 'over' }, { game: 1, innings: 1, over: 3 }],
    ['last over of innings 1', { over: OVERS }, { game: 1, innings: 2, over: 1 }],
    ['innings 1 all out', { over: 2, end: 'innings' }, { game: 1, innings: 2, over: 1 }],
    ['last over of innings 2', { innings: 2, over: OVERS }, null],
    ['match over', { innings: 2, over: 3, end: 'match' }, { game: 2, innings: 1, over: 1 }],
  ])('%s', async (_name, spec, expected) => {
    if (spec) await store(makeBall(spec));
    const w = await predictions.window(M);
    expect(w).toEqual(expected);
    if (w) await expect(predict('u1', w.innings, w.over)).resolves.toMatchObject(w);
  });
});

describe('settling', () => {
  it.each<[Bucket, number, number]>([
    ['0-5', 0, 10], ['0-5', 5, 10], ['0-5', 6, 3], ['0-5', 10, 3], ['0-5', 11, 0],
    ['6-10', 5, 3], ['6-10', 6, 10], ['6-10', 10, 10], ['6-10', 11, 3],
    ['11+', 5, 0], ['11+', 6, 3], ['11+', 10, 3], ['11+', 11, 10], ['11+', 36, 10],
  ])('%s with %i runs scores %i', async (bucket, runs, points) => {
    await predict('u1', 1, 1, bucket);
    await bowl({ over: 1, overRuns: runs, end: 'over' });
    expect((await predictions.mine(M, 'u1'))[0]).toMatchObject({ status: 'scored', points, actualRuns: runs });
  });

  it('does nothing until the over ends, then publishes the result and the leaderboard', async () => {
    await predict('u1', 1, 1, '6-10');
    await bowl({ over: 1, overRuns: 4 });
    expect(published).toEqual([]);
    await bowl({ over: 1, overRuns: 8, end: 'over' });
    expect(published).toEqual([
      { type: 'over_result', matchId: M, game: 1, innings: 1, over: 1, runs: 8, bucket: '6-10' },
      { type: 'leaderboard', matchId: M, entries: [{ rank: 1, userId: 'u1', name: 'Fan u1', points: 10, exact: 1, predictions: 1 }] },
    ]);
  });

  it('publishes only the result when nobody predicted', async () => {
    await bowl({ over: 1, end: 'over' });
    expect(published.map((m) => m.type)).toEqual(['over_result']);
  });

  it('is idempotent', async () => {
    await predict('u1', 1, 1);
    const b = makeBall({ over: 1, overRuns: 3, end: 'over' });
    await store(b);
    await Promise.all([predictions.onBall(b), predictions.onBall(b)]);
    await predictions.onBall({ ...b, overRuns: 20 });
    expect(await predictions.leaderboard(M)).toMatchObject([{ points: 10, predictions: 1 }]);
  });

  it('scores the over an all-out innings stops in and voids the overs never bowled', async () => {
    for (const over of [2, 3, 5]) await predict('u1', 1, over);
    await predict('u1', 2, 1);
    await bowl({ over: 2, overRuns: 2, end: 'innings' });
    expect(await statuses('u1')).toEqual(['scored', 'void', 'void', 'pending']);
    expect((await predictions.mine(M, 'u1')).find((p) => p.status === 'void')).toMatchObject({ points: null, actualRuns: null });
  });

  it('voids what is left when the chase is won early', async () => {
    await bowl({ over: 5, end: 'innings' });
    for (const over of [2, 3, 5]) await predict('u1', 2, over);
    await bowl({ innings: 2, over: 2, overRuns: 12, end: 'match' });
    expect(await statuses('u1')).toEqual(['scored', 'void', 'void']);
  });

  it('scores, not voids, an over whose settlement was missed when the match ends', async () => {
    await predict('u1', 1, 1);
    await store(makeBall({ over: 1, overRuns: 1, end: 'over' }));
    await bowl({ innings: 2, over: 1, end: 'match' });
    expect((await predictions.mine(M, 'u1'))[0]).toMatchObject({ status: 'scored', points: 10 });
  });

  it('keeps games apart', async () => {
    await predict('u1', 1, 1);
    await bowl({ over: 1, overRuns: 1, end: 'over' });
    await bowl({ innings: 2, over: 1, end: 'match' });
    await predict('u1', 1, 1);
    await bowl({ game: 2, over: 1, overRuns: 20, end: 'over' });
    expect((await predictions.mine(M, 'u1')).map((p) => [p.game, p.points])).toEqual([[2, 0], [1, 10]]);
  });

  it('still settles when the bus is down', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    predictions = createPredictions({ db, repo, bus: { ...bus, publish: async () => { throw new Error('down'); } } });
    await predict('u1', 1, 1);
    await bowl({ over: 1, end: 'over' });
    expect(await statuses('u1')).toEqual(['scored']);
    log.mockRestore();
  });
});

describe('recover', () => {
  it('settles finished overs, voids unbowled ones and leaves the rest pending', async () => {
    for (const [i, o] of [[1, 1], [1, 2], [1, 4], [2, 1], [2, 2], [2, 3]] as const) await predict('u1', i, o);
    await store(makeBall({ over: 1, overRuns: 7, end: 'over' }));
    await store(makeBall({ over: 2, overRuns: 3, end: 'innings' }));
    await store(makeBall({ innings: 2, over: 1, overRuns: 14, end: 'over' }));
    await store(makeBall({ innings: 2, over: 2, overRuns: 1 }));
    await predictions.recover(M);
    expect((await predictions.mine(M, 'u1')).reverse().map((p) => [p.status, p.points])).toEqual([
      ['scored', 3], ['scored', 10], ['void', null], ['scored', 0], ['pending', null], ['pending', null],
    ]);
    published = [];
    await predictions.recover(M);
    expect(published).toEqual([]);
  });

  it('clears an earlier game and keeps the next one', async () => {
    await predict('u1', 2, 4);
    await store(makeBall({ innings: 2, over: 1, end: 'match' }));
    await predict('u1', 1, 1);
    await predictions.recover(M);
    expect(await statuses('u1')).toEqual(['void', 'pending']);
  });

  it('does nothing before the first ball', async () => {
    await predict('u1', 1, 1);
    await predictions.recover(M);
    expect(await statuses('u1')).toEqual(['pending']);
  });
});

describe('leaderboard', () => {
  it('orders by points, then exact hits, then who got there first', async () => {
    const guesses: [string, Bucket[]][] = [
      ['u1', ['11+', '11+', '0-5', '6-10']], // 0 + 0 + 10 + 3
      ['u2', ['0-5', '11+', '11+', '6-10']], // 10 + 0 + 0 + 3
      ['u3', ['0-5', '6-10', '11+', '11+']], // 10 + 3 + 0 + 0
    ];
    for (const [user, buckets] of guesses) for (const [i, b] of buckets.entries()) await predict(user, 1, i + 1, b);
    await predict('u4', 2, 1);
    for (const over of [1, 2, 3, 4]) await bowl({ over, overRuns: 2, end: 'over' });
    const board = await predictions.leaderboard(M);
    expect(board.map((e) => [e.rank, e.userId, e.points, e.exact])).toEqual([[1, 'u3', 13, 1], [2, 'u1', 13, 1], [3, 'u2', 13, 1], [4, 'u4', 0, 0]]);
    expect(JSON.stringify(board)).not.toContain('secret.test');
    expect(await predictions.leaderboard(M, 2)).toHaveLength(2);
  });

  it('adds up over games', async () => {
    await predict('u1', 1, 1);
    await bowl({ over: 1, end: 'over' });
    await bowl({ innings: 2, over: 1, end: 'match' });
    await predict('u1', 1, 1);
    await bowl({ game: 2, over: 1, end: 'over' });
    expect(await predictions.leaderboard(M)).toMatchObject([{ points: 20, exact: 2, predictions: 2 }]);
  });
});

describe('routes', () => {
  it('serves the predictions API', async () => {
    const user: User = { id: 'u1', email: 'u1@secret.test', name: 'Fan u1', role: 'fan' };
    const auth = { verify: async (t: string) => (t === 'good' ? user : null) } as Auth;
    const onError: ErrorRequestHandler = (err, _req, res, _next) => { res.status(err.status ?? 500).json({ error: err.message, code: err.code }); };
    const server = express().use(express.json()).use('/api', predictionsRoutes({ auth, predictions } as AppContext)).use(onError).listen(0);
    try {
      const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/matches/${M}`;
      const headers = { authorization: 'Bearer good', 'content-type': 'application/json' };
      const post = (h: Record<string, string>, body?: string) => fetch(`${base}/predictions`, { method: 'POST', headers: h, body });
      const body = JSON.stringify({ innings: 1, over: 1, bucket: '11+' });

      expect((await post({ 'content-type': 'application/json' }, body)).status).toBe(401);
      expect((await post({ authorization: 'Bearer good' })).status).toBe(400);
      const created = await post(headers, body);
      expect(created.status).toBe(201);
      expect((await created.json() as { prediction: unknown }).prediction).toMatchObject({ over: 1, bucket: '11+' });
      const again = await post(headers, body);
      expect([again.status, await again.json()]).toMatchObject([409, { code: 'already_predicted' }]);
      expect(await (await fetch(`${base}/predictions/me`, { headers })).json()).toMatchObject({ predictions: [{ over: 1 }], window: { game: 1, innings: 1, over: 1 } });
      for (const limit of ['5', '9999', 'abc', '-1']) {
        expect(await (await fetch(`${base}/leaderboard?limit=${limit}`)).json()).toMatchObject({ leaderboard: [{ userId: 'u1', points: 0 }] });
      }
      expect((await fetch(`${base}x/leaderboard`)).status).toBe(404);
    } finally { server.close(); server.closeAllConnections(); }
  });
});
