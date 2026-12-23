import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import type { Ball, InningsSummary } from '../../shared/protocol.ts';
import { reduceBalls } from '../../shared/scoring.ts';
import { createDb } from '../../server/src/db/index.ts';
import { nextBall } from '../../server/src/engine/simulate.ts';
import { DEMO_TEAMS } from '../../server/src/engine/teams.ts';
import { createRepo } from '../../server/src/services/repo.ts';
import { seedMatches } from '../../server/src/services/seed.ts';
import type { Db, Repo } from '../../server/src/types.ts';

let db: Db;
let repo: Repo;
beforeAll(async () => {
  db = await createDb({ databaseUrl: null, dataDir: 'memory://' });
  repo = createRepo(db);
});
afterAll(() => db.close());
beforeEach(async () => {
  await db.query('TRUNCATE settings, users, matches CASCADE');
  await seedMatches(db, { oversPerInnings: 1, ballIntervalMs: 200 });
});

let seed = 7;
const rng = () => { seed = (seed * 16807) % 2147483647; return seed / 2147483647; };

async function bowl(): Promise<Ball> {
  const ball = nextBall((await repo.getState('demo'))!, { rng });
  await repo.appendBall(ball);
  return ball;
}
async function bowlGame(): Promise<Ball[]> {
  const balls: Ball[] = [];
  do balls.push(await bowl()); while (!balls.at(-1)!.matchComplete);
  return balls;
}

describe('db', () => {
  it('returns Date for timestamps and parsed JSON, and rolls a failed tx back', async () => {
    const [row] = await db.query<{ created_at: unknown; teams: unknown }>("SELECT created_at, teams FROM matches WHERE id = 'demo'");
    expect(row!.created_at).toBeInstanceOf(Date);
    expect(row!.teams).toEqual(DEMO_TEAMS);
    await expect(db.tx(async (q) => {
      await q.query("INSERT INTO settings VALUES ('k', 'v')");
      throw new Error('stop');
    })).rejects.toThrow('stop');
    expect(await db.query('SELECT * FROM settings')).toEqual([]);
  });
});

describe('repo', () => {
  it('describes seeded matches before the first ball', async () => {
    const matches = await repo.listMatches();
    expect(matches.map((m) => [m.id, m.status, m.loop])).toEqual([['demo', 'live', true], ['final', 'scheduled', false]]);
    expect(matches[0]).toMatchObject({ game: 1, lastSeq: 0, score: null, oversPerInnings: 1 });
    expect(await repo.getState('demo')).toMatchObject({ game: 1, lastSeq: 0, complete: false, next: { innings: 1, over: 1, ball: 1 } });
    expect(await repo.getMatch('nope')).toBeNull();
    expect(await repo.getState('nope')).toBeNull();
  });

  it('re-seeding keeps the settings of a match that has begun', async () => {
    await seedMatches(db, { oversPerInnings: 2, ballIntervalMs: 300 });
    expect(await repo.getMatch('demo')).toMatchObject({ overs: 2, interval_ms: 300 });
    await bowl();
    await repo.setMatch('demo', { status: 'paused' });
    await seedMatches(db, { oversPerInnings: 5, ballIntervalMs: 500 });
    expect(await repo.getMatch('demo')).toMatchObject({ overs: 2, interval_ms: 300, status: 'paused', last_seq: 1 });
  });

  it('stores balls, replays from any seq and reduces to the same state', async () => {
    const balls = await bowlGame();
    expect(await repo.ballsSince('demo', 0)).toEqual(balls);
    expect((await repo.ballsSince('demo', 3)).map((b) => b.seq)).toEqual(balls.slice(3).map((b) => b.seq));
    expect(await repo.ballsSince('demo', balls.length)).toEqual([]);
    expect(await repo.getState('demo')).toEqual(reduceBalls('demo', DEMO_TEAMS, 1, balls));
    const last = balls.at(-1)!;
    expect((await repo.listMatches())[0]).toMatchObject({ lastSeq: last.seq, score: last.score, result: last.result, innings: 2, target: last.target });
  });

  it('refuses a gap, a repeat and an unknown match without changing anything', async () => {
    const first = await bowl();
    for (const seq of [1, 3]) await expect(repo.appendBall({ ...first, seq })).rejects.toThrow('expected seq 2');
    await expect(repo.appendBall({ ...first, seq: 2, matchId: 'nope' })).rejects.toThrow('unknown match');
    expect((await repo.getMatch('demo'))!.last_seq).toBe(1);
  });

  it('lets only one of two racing writers add the same seq', async () => {
    const ball = nextBall((await repo.getState('demo'))!, { rng });
    const results = await Promise.allSettled([repo.appendBall(ball), repo.appendBall(ball)]);
    expect(results.map((r) => r.status).sort()).toEqual(['fulfilled', 'rejected']);
  });

  it('merges late commentary into the stored ball', async () => {
    await bowl();
    await repo.setCommentary('demo', 1, 'Lovely shot', 'template');
    expect((await repo.ballsSince('demo', 0))[0]).toMatchObject({ commentary: 'Lovely shot', commentarySource: 'template' });
  });

  it('patches only the given match fields', async () => {
    await repo.setMatch('demo', { interval_ms: 900 });
    expect(await repo.getMatch('demo')).toMatchObject({ status: 'live', interval_ms: 900 });
  });

  it('moves to the next game, falls back to old summaries, and prunes', async () => {
    const summary = (game: number, innings: 1 | 2, text: string): InningsSummary => ({ matchId: 'demo', game, innings, text, highlights: ['a', 'b', 'c'], source: 'template', ts: new Date().toISOString() });
    const game1 = await bowlGame();
    await repo.saveSummary(summary(1, 2, 'second'));
    await repo.saveSummary(summary(1, 1, 'draft'));
    await repo.saveSummary(summary(1, 1, 'first'));
    const next = await bowl();
    expect(next).toMatchObject({ game: 2, seq: game1.length + 1 });
    expect((await repo.getMatch('demo'))!.current_game).toBe(2);
    expect((await repo.getState('demo'))!.game).toBe(2);
    expect((await repo.getSummaries('demo')).map((s) => s.text)).toEqual(['first', 'second']);
    await repo.saveSummary(summary(2, 1, 'new'));
    expect((await repo.getSummaries('demo')).map((s) => s.text)).toEqual(['new']);

    await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ('u', 'u@x.co', 'U', 'x')");
    await db.query("INSERT INTO predictions (match_id, user_id, game, innings, over_no, bucket, status) VALUES ('demo','u',1,1,1,'0-5','scored'), ('demo','u',1,2,1,'0-5','pending')");
    await repo.prune('demo', 1);
    expect(await repo.ballsOfGame('demo', 1)).toHaveLength(game1.length);
    await repo.prune('demo', 0);
    expect(await repo.ballsOfGame('demo', 1)).toEqual([]);
    expect(await repo.ballsSince('demo', 0)).toEqual([next]);
    expect(await db.query('SELECT status FROM predictions')).toEqual([{ status: 'scored' }]);
  });
});
