import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ball, Bucket, LeaderboardEntry, Prediction, PredictionWindow } from '../../shared/protocol.ts';
import { DEMO, eventually, external, ms, startTarget, type Session, type Target } from '../helpers/app.ts';

let t: Target;
// Three overs an innings keeps a whole match, and the step into the next one, short.
beforeAll(async () => { t = await startTarget({ autoStart: false, oversPerInnings: 3 }); await t.nextBall(); });
afterAll(() => t?.close());

const LONG = ms(30_000, 240_000);
// Written out here rather than imported: the scoring rule is part of what is being tested.
const ORDER: Bucket[] = ['0-5', '6-10', '11+'];
const bucketOf = (runs: number): Bucket => (runs < 6 ? '0-5' : runs < 11 ? '6-10' : '11+');
const expected = (guess: Bucket, runs: number) => [10, 3, 0][Math.abs(ORDER.indexOf(guess) - ORDER.indexOf(bucketOf(runs)))]!;

const predict = (s: Session, body: unknown) => t.http<any>('POST', `/api/matches/${DEMO}/predictions`, body, s.token);
const mine = async (s: Session) => (await t.http<{ predictions: Prediction[]; window: PredictionWindow | null }>('GET', `/api/matches/${DEMO}/predictions/me`, undefined, s.token)).body;
const fans = (n: number) => Promise.all(Array.from({ length: n }, (_, i) => t.signup(`Fan ${i}`)));
const expectError = (r: { status: number; body: any }, status: number, code?: string) => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(r.body).toEqual({ error: expect.any(String), code: code ?? expect.any(String) });
};

/** Moves to the start of an over that is not the match's last, and returns the window it opens. */
async function freshWindow(viewer: Session): Promise<PredictionWindow> {
  let ball = await t.nextBall();
  while (!ball.overComplete || ball.matchComplete) ball = await t.nextBall();
  const { window } = await mine(viewer);
  expect(window, 'an open window right after an over').toBeTruthy();
  return window!;
}

describe('predictions', () => {
  it('accepts one for an over that has not started and lists it as mine', async () => {
    const [fan] = await fans(1);
    const w = await freshWindow(fan!);
    const r = await predict(fan!, { innings: w.innings, over: w.over, bucket: '6-10' });
    expect(r.status, JSON.stringify(r.body)).toBe(201);
    expect(r.body.prediction).toMatchObject({ matchId: DEMO, game: w.game, innings: w.innings, over: w.over, bucket: '6-10', status: 'pending', points: null });
    expect((await mine(fan!)).predictions.map((p) => p.id)).toEqual([r.body.prediction.id]);
  }, LONG);

  it('refuses a second one for the same over, whatever the bucket', async () => {
    const [fan] = await fans(1);
    const w = await freshWindow(fan!);
    expect((await predict(fan!, { innings: w.innings, over: w.over, bucket: '0-5' })).status).toBe(201);
    expectError(await predict(fan!, { innings: w.innings, over: w.over, bucket: '11+' }), 409, 'already_predicted');
  }, LONG);

  it('lets exactly one of ten simultaneous duplicates through', async () => {
    const [fan] = await fans(1);
    const w = await freshWindow(fan!);
    const replies = await Promise.all(Array.from({ length: 10 }, (_, i) => predict(fan!, { innings: w.innings, over: w.over, bucket: ORDER[i % 3] })));
    expect(replies.filter((r) => r.status === 201)).toHaveLength(1);
    const refused = replies.filter((r) => r.status !== 201);
    expect(refused).toHaveLength(9);
    for (const r of refused) expectError(r, 409, 'already_predicted');
    expect((await mine(fan!)).predictions).toHaveLength(1);
  }, LONG);

  it('locks an over once its first ball is bowled, and stays locked after it', async () => {
    const [fan] = await fans(1);
    await freshWindow(fan!);
    const ball = await t.nextBall();
    expectError(await predict(fan!, { innings: ball.innings, over: ball.over, bucket: '0-5' }), 409, 'over_locked');
    if (ball.over > 1) expectError(await predict(fan!, { innings: ball.innings, over: 1, bucket: '0-5' }), 409, 'over_locked');
    expect((await mine(fan!)).predictions).toEqual([]);
  }, LONG);

  it('rejects bad input with 400', async () => {
    const [fan] = await fans(1);
    const { oversPerInnings } = (await t.match()).match;
    const bad = [
      { innings: 1, over: 1, bucket: '7-9' }, { innings: 1, over: 1, bucket: 10 }, { innings: 1, over: 1 }, {},
      { innings: 1, over: 0, bucket: '0-5' }, { innings: 1, over: oversPerInnings + 1, bucket: '0-5' }, { innings: 1, over: 1.5, bucket: '0-5' },
      { innings: 3, over: 1, bucket: '0-5' }, { innings: 0, over: 1, bucket: '0-5' }, { innings: '1; DROP TABLE users', over: 1, bucket: '0-5' },
    ];
    for (const body of bad) {
      const r = await predict(fan!, body);
      expect(r.status, JSON.stringify(body)).toBe(400);
      expectError(r, 400);
    }
  }, LONG);

  it('scores 10 / 3 / 0 when the over ends and puts it on the leaderboard', async () => {
    const trio = await fans(3);
    const w = await freshWindow(trio[0]!);
    const feed = t.feed();
    await feed.opened;
    const made = await Promise.all(trio.map((s, i) => predict(s, { innings: w.innings, over: w.over, bucket: ORDER[i] })));
    expect(made.map((r) => r.status)).toEqual([201, 201, 201]);

    const inOver = (b: Ball) => b.game === w.game && b.innings === w.innings && b.over === w.over;
    let ball = await t.nextBall();
    while (!(inOver(ball) && (ball.overComplete || ball.inningsComplete))) ball = await t.nextBall();
    const over = (await t.balls(ball.seq - 40 > 0 ? ball.seq - 40 : 0)).filter(inOver);
    const runs = over.reduce((total, b) => total + b.runs, 0);

    const result = await feed.message('over_result', ms(5_000, 10_000), (m) => m.game === w.game && m.innings === w.innings && m.over === w.over);
    expect(result).toMatchObject({ matchId: DEMO, runs, bucket: bucketOf(runs) });

    for (const [i, fan] of trio.entries()) {
      const settled = await eventually(async () => (await mine(fan)).predictions.find((p) => p.status === 'scored'), ms(5_000, 10_000), 'the score');
      expect(settled, `guessed ${ORDER[i]}, went for ${runs}`).toMatchObject({ points: expected(ORDER[i]!, runs), actualRuns: runs });
    }

    const best = trio[ORDER.indexOf(bucketOf(runs))]!;
    await feed.message('leaderboard', ms(5_000, 10_000), (m) => external || m.entries.some((e) => e.userId === best.user.id && e.points === 10));
    const board = (await t.http<{ leaderboard: LeaderboardEntry[] }>('GET', `/api/matches/${DEMO}/leaderboard?limit=100`)).body.leaderboard;
    for (let i = 1; i < board.length; i++) expect(board[i - 1]!.points).toBeGreaterThanOrEqual(board[i]!.points);
    expect(board[0]!.rank).toBe(1);
    // On a busy live site a 10-point fan may rank below the hundred shown.
    const entry = board.find((e) => e.userId === best.user.id);
    if (!external || entry) expect(entry).toMatchObject({ points: 10, exact: 1, predictions: 1 });
    if (external) return;
    trio.forEach((fan, i) => expect(board.find((e) => e.userId === fan.user.id)?.points ?? 0).toBe(expected(ORDER[i]!, runs)));
  }, LONG);

  it.skipIf(external)('counts for the next game once a match is over, and points add up across games', async () => {
    const [fan] = await fans(1);
    let total = 0;
    for (let round = 0; round < 2; round++) {
      let ball = await t.nextBall();
      while (!ball.matchComplete) ball = await t.nextBall();
      const r = await predict(fan!, { innings: 1, over: 1, bucket: '6-10' });
      expect(r.status, JSON.stringify(r.body)).toBe(201);
      expect(r.body.prediction.game).toBe(ball.game + 1);
      do ball = await t.nextBall(); while (!ball.overComplete && !ball.inningsComplete);
      total += expected('6-10', ball.overRuns);
    }
    await eventually(async () => {
      const { body } = await t.http<{ leaderboard: LeaderboardEntry[] }>('GET', `/api/matches/${DEMO}/leaderboard?limit=100`);
      const entry = body.leaderboard.find((e) => e.userId === fan!.user.id);
      return entry?.predictions === 2 && entry.points === total;
    }, 5_000, `${total} points from two games`);
  }, LONG);
});
