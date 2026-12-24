import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { MatchSummary } from '../../shared/protocol.ts';
import { DEMO, FINAL, assertContiguous, external, startTarget, type Session, type Target } from '../helpers/app.ts';

let t: Target;
let fan: Session;
beforeAll(async () => {
  t = await startTarget({ autoStart: false });
  fan = await t.signup();
  if (!external) for (let i = 0; i < 40; i++) await t.nextBall();
});
afterAll(() => t?.close());

const expectError = (r: { status: number; body: any }, status: number) => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(r.body).toEqual({ error: expect.any(String), code: expect.any(String) });
};

describe('matches', () => {
  it('lists the demo match and the final', async () => {
    const r = await t.http<{ matches: MatchSummary[] }>('GET', '/api/matches');
    expect(r.status).toBe(200);
    const demo = r.body.matches.find((m) => m.id === DEMO)!;
    expect(demo).toMatchObject({ status: 'live', loop: true, title: expect.any(String) });
    expect(demo.lastSeq).toBeGreaterThan(0);
    for (const team of demo.teams) {
      expect(new Set(team.players).size).toBe(11);
      expect(team.bowlers.length).toBeGreaterThanOrEqual(5);
    }
    const final = r.body.matches.find((m) => m.id === FINAL)!;
    expect(final.loop).toBe(false);
    if (!external) expect(final).toMatchObject({ status: 'scheduled', lastSeq: 0 });
  });

  it('returns one match with its state', async () => {
    const { match, state } = await t.match();
    expect(match.id).toBe(DEMO);
    expect(state).toMatchObject({ matchId: DEMO, game: match.game, oversPerInnings: match.oversPerInnings });
    expect(state.innings.length).toBeGreaterThan(0);
  });

  it('returns a match that has not started', async () => {
    const r = await t.http('GET', `/api/matches/${FINAL}`);
    expect(r.status).toBe(200);
    expect(r.body.match.id).toBe(FINAL);
  });
});

describe('balls?since', () => {
  it('returns every later ball, ascending, and none earlier', async () => {
    const { lastSeq } = (await t.match()).match;
    for (const back of [1, 7, 30]) {
      const since = Math.max(0, lastSeq - back);
      const balls = await t.balls(since);
      expect(balls[0]!.seq).toBe(since + 1);
      expect(balls.at(-1)!.seq).toBeGreaterThanOrEqual(lastSeq);
      assertContiguous(balls, `since=${since}`);
      for (const ball of balls) expect(ball).toMatchObject({ type: 'ball', matchId: DEMO });
    }
  });

  it('since=0 reaches back to the first ball', async () => {
    const balls = await t.balls(0);
    // A long-running server prunes old games, so only a fresh one still has seq 1.
    if (!external) expect(balls[0]!.seq).toBe(1);
    assertContiguous(balls, 'since=0');
  });

  it('is empty when nothing newer exists', async () => {
    const { lastSeq } = (await t.match()).match;
    expect(await t.balls(lastSeq + 1000)).toEqual([]);
    if (!external) expect(await t.balls(lastSeq)).toEqual([]);
  });

  it.each(['abc', '-1', '1.5', '1e999'])('since=%s is 400', async (since) => {
    expectError(await t.http('GET', `/api/matches/${DEMO}/balls?since=${since}`), 400);
  });
});

describe('error shapes', () => {
  it.each([
    ['GET', ''], ['GET', '/balls?since=0'], ['GET', '/leaderboard'], ['GET', '/chat'], ['GET', '/summaries'], ['GET', '/predictions/me'],
    ['POST', '/ask', { question: 'What is the score?' }], ['POST', '/chat', { text: 'hello' }],
    ['POST', '/predictions', { innings: 1, over: 1, bucket: '0-5' }],
  ])('%s /api/matches/nope%s is a JSON 404', async (method, path, body?: unknown) => {
    expectError(await t.http(method, `/api/matches/nope${path}`, body, fan.token), 404);
  });

  it('an unknown API path is a JSON 404, not the web page', async () => {
    expectError(await t.http('GET', '/api/no-such-thing'), 404);
  });

  it.each([
    ['GET', '/api/matches/%00'], ['GET', '/api/matches/demo%00/balls'], ['GET', '/api/matches/%00/chat'],
    ['POST', '/api/auth/login', { email: 'a\0b@example.com', password: 'password-1' }],
    ['POST', '/api/auth/signup', { email: 'a\0b@example.com', password: 'password-1', name: 'Null' }],
  ])('a null character in %s %s is a JSON 400', async (method, path, body?: unknown) => {
    expectError(await t.http(method, path, body), 400);
  });

  it('malformed JSON is a JSON 400', async () => {
    expectError(await t.http('POST', '/api/auth/login', '{"email":'), 400);
  });

  it.each([['POST', '/predictions'], ['GET', '/predictions/me'], ['POST', '/chat'], ['POST', '/simulate']])('%s %s without a token is 401', async (method, path) => {
    expectError(await t.http(method, `/api/matches/${DEMO}${path}`, method === 'POST' ? {} : undefined), 401);
  });
});

describe('push', () => {
  it('publishes the key and takes a subscription on and off', async () => {
    const key = await t.http('GET', '/api/push/key');
    expect(key.status).toBe(200);
    // An uncompressed P-256 public key is 65 bytes.
    expect(Buffer.from(key.body.publicKey, 'base64url').length).toBe(65);
    const endpoint = `https://fcm.googleapis.com/fcm/send/contract-${Date.now()}`;
    const subscription = { endpoint, expirationTime: null, keys: { p256dh: key.body.publicKey, auth: Buffer.alloc(16, 7).toString('base64url') } };
    const on = await t.http('POST', `/api/matches/${DEMO}/push`, { subscription }, fan.token);
    expect(on.status, JSON.stringify(on.body)).toBeLessThan(300);
    const off = await t.http('DELETE', `/api/matches/${DEMO}/push`, { endpoint }, fan.token);
    expect(off.status, JSON.stringify(off.body)).toBeLessThan(300);
  });

  it('refuses a malformed subscription', async () => {
    expectError(await t.http('POST', `/api/matches/${DEMO}/push`, { subscription: { endpoint: 'nope' } }, fan.token), 400);
  });
});
