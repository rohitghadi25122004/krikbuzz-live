import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { DEMO, FINAL, external, ms, sleep, startTarget, type Target } from '../helpers/app.ts';

let t: Target;
let admin = '';
beforeAll(async () => {
  t = await startTarget({ ballIntervalMs: 200 });
  if (!t.admin) return;
  const login = await t.http('POST', '/api/auth/login', t.admin);
  expect(login.status, 'admin login').toBe(200);
  expect(login.body.user.role).toBe('admin');
  admin = login.body.token;
});
afterAll(() => t?.close());

const simulate = (body: unknown, token?: string, id = DEMO) => t.http<any>('POST', `/api/matches/${id}/simulate`, body, token);
const noAdmin = external && !(process.env.ADMIN_EMAIL && process.env.ADMIN_PASSWORD);
const LONG = ms(30_000, 60_000);

describe('simulate access', () => {
  it('is 401 without a token and 403 for a fan', async () => {
    const none = await simulate({ next: 'six' });
    const fan = await simulate({ next: 'six' }, (await t.signup()).token);
    expect([none.status, fan.status]).toEqual([401, 403]);
    for (const r of [none, fan]) expect(r.body).toEqual({ error: expect.any(String), code: expect.any(String) });
  });
});

describe.skipIf(noAdmin)('simulate as admin', () => {
  it.each(['wicket', 'four', 'six'] as const)('forces a %s on the next delivery', async (next) => {
    const feed = t.feed();
    await feed.opened;
    const r = await simulate({ next }, admin);
    expect(r.status, JSON.stringify(r.body)).toBe(200);
    expect(r.body).toMatchObject({ matchId: DEMO, status: 'live', lastSeq: expect.any(Number) });
    // One ball may already be on its way when the request lands.
    await feed.until(() => feed.lastSeq >= r.body.lastSeq + 2, ms(5_000, 15_000), 'two more balls');
    const hit = feed.balls.filter((b) => b.seq > r.body.lastSeq).slice(0, 2);
    expect(hit.some((b) => (next === 'wicket' ? b.wicket !== null : b.runsBat === (next === 'four' ? 4 : 6)))).toBe(true);
  }, LONG);

  it('will not pause the demo', async () => {
    const r = await simulate({ action: 'pause' }, admin);
    expect(r.status).toBe(409);
    expect(r.body).toEqual({ error: expect.any(String), code: 'always_live' });
  });

  it('refuses nonsense with 400 and an unknown match with 404', async () => {
    for (const body of [{ next: 'banana' }, { action: 'explode' }, { intervalMs: -5 }]) expect((await simulate(body, admin)).status, JSON.stringify(body)).toBe(400);
    expect((await simulate({ next: 'six' }, admin, 'nope')).status).toBe(404);
  });

  // Starting the real final is a one-time event on a live site, so it is left alone there.
  it.skipIf(external)('starts, pauses and resumes the final', async () => {
    const feed = t.feed(0, FINAL);
    await feed.opened;
    const started = await simulate({ action: 'start' }, admin, FINAL);
    expect(started.status, JSON.stringify(started.body)).toBe(200);
    expect(started.body.status).toBe('live');
    await feed.ballCount(3, 10_000);
    expect(feed.balls[0]!.seq).toBe(1);

    expect((await simulate({ action: 'pause' }, admin, FINAL)).body.status).toBe('paused');
    // A ball already being bowled may still land.
    await sleep(500);
    const held = feed.lastSeq;
    await sleep(1_500);
    expect(feed.lastSeq).toBe(held);

    expect((await simulate({ action: 'resume' }, admin, FINAL)).body.status).toBe('live');
    await feed.until(() => feed.lastSeq >= held + 2, 10_000, 'play to resume');
    expect(feed.balls.map((b) => b.seq)).toEqual(feed.balls.map((_, i) => i + 1));
  }, LONG);
});
