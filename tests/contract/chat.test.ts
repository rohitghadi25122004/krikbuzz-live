import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ChatMessage } from '../../shared/protocol.ts';
import { DEMO, FINAL, ms, sleep, startTarget, type Session, type Target } from '../helpers/app.ts';

let t: Target;
beforeAll(async () => { t = await startTarget({ autoStart: false }); });
afterAll(() => t?.close());

const say = (s: Session, text: unknown, extra: object = {}) => t.http<any>('POST', `/api/matches/${DEMO}/chat`, { text, ...extra }, s.token);
const recent = async () => (await t.http<{ messages: ChatMessage[] }>('GET', `/api/matches/${DEMO}/chat`)).body.messages;
const WAIT = ms(5_000, 15_000);

describe('chat', () => {
  it('reaches every other viewer of the match at once, and only them', async () => {
    const [sender, one, two, elsewhere] = [await t.signup('Ravi'), t.feed(), t.feed(), t.feed(undefined, FINAL)];
    await Promise.all([one.opened, two.opened, elsewhere.opened]);
    // The handshake can finish just before the server registers the viewer.
    await sleep(200);
    const text = `What a classic over ${Date.now()}`;
    const sent = await say(sender, text);
    expect(sent.status, JSON.stringify(sent.body)).toBe(201);
    expect(sent.body.message).toMatchObject({ matchId: DEMO, userId: sender.user.id, name: 'Ravi', text });
    for (const feed of [one, two]) {
      const got = await feed.message('chat', WAIT, (m) => m.message.text === text);
      expect(got.message).toEqual(sent.body.message);
    }
    expect((await recent()).at(-1)!.id).toBeGreaterThanOrEqual(sent.body.message.id);
    expect((await recent()).map((m) => m.text)).toContain(text);
    expect(elsewhere.messages.filter((m) => m.type === 'chat')).toEqual([]);
  });

  it('lists recent messages oldest first', async () => {
    const fan = await t.signup();
    for (const text of ['first', 'second', 'third']) expect((await say(fan, text)).status).toBe(201);
    const ids = (await recent()).map((m) => m.id);
    expect(ids).toEqual([...ids].sort((a, b) => a - b));
  });

  it('takes the sender from the token, not the body', async () => {
    const [fan, victim] = [await t.signup('Real'), await t.signup('Victim')];
    const r = await say(fan, 'hello all', { userId: victim.user.id, name: 'Victim' });
    if (r.status === 400) return;
    expect(r.body.message).toMatchObject({ userId: fan.user.id, name: 'Real' });
  });

  it('stops the sixth message in ten seconds with 429 and Retry-After, for that fan only', async () => {
    const [fast, calm, feed] = [await t.signup(), await t.signup(), t.feed()];
    await feed.opened;
    const stamp = Date.now();
    const replies = [];
    for (let i = 1; i <= 6; i++) replies.push(await say(fast, `quick ${stamp} number ${i}`));
    expect(replies.map((r) => r.status)).toEqual([201, 201, 201, 201, 201, 429]);
    const last = replies[5]!;
    expect(last.body).toEqual({ error: expect.any(String), code: expect.any(String) });
    const wait = Number(last.headers.get('retry-after'));
    expect(wait).toBeGreaterThanOrEqual(1);
    expect(wait).toBeLessThanOrEqual(10);
    expect((await say(calm, `still fine ${stamp}`)).status).toBe(201);
    await feed.message('chat', WAIT, (m) => m.message.text === `still fine ${stamp}`);
    expect(feed.messages.some((m) => m.type === 'chat' && m.message.text === `quick ${stamp} number 6`)).toBe(false);
  });

  it('holds the limit when six arrive together', async () => {
    const fan = await t.signup();
    const statuses = (await Promise.all(Array.from({ length: 6 }, (_, i) => say(fan, `burst ${i}`)))).map((r) => r.status);
    expect(statuses.sort()).toEqual([201, 201, 201, 201, 201, 429]);
  });

  it('blocks abuse with 422 and shows it to nobody', async () => {
    const [rude, polite, feed] = [await t.signup(), await t.signup(), t.feed()];
    await feed.opened;
    const text = `you are a fucking idiot ${Date.now()}`;
    const r = await say(rude, text);
    expect(r.status, JSON.stringify(r.body)).toBe(422);
    expect(r.body).toEqual({ error: expect.any(String), code: 'blocked' });
    // A later clean message arriving proves the abusive one was not merely slow.
    const marker = `good evening ${Date.now()}`;
    expect((await say(polite, marker)).status).toBe(201);
    await feed.message('chat', WAIT, (m) => m.message.text === marker);
    expect(feed.messages.some((m) => m.type === 'chat' && m.message.text === text)).toBe(false);
    expect((await recent()).map((m) => m.text)).not.toContain(text);
  });

  it('counts blocked attempts towards the limit', async () => {
    const fan = await t.signup();
    const statuses = [];
    for (let i = 0; i < 6; i++) statuses.push((await say(fan, 'you are a fucking idiot')).status);
    expect(statuses).toEqual([422, 422, 422, 422, 422, 429]);
  });

  it('accepts 300 characters and refuses empty, longer or non-text input', async () => {
    const [ok, bad] = [await t.signup(), await t.signup()];
    expect((await say(ok, 'Go! '.repeat(75).trimEnd())).status).toBe(201);
    for (const text of ['', '   ', 'well '.repeat(61), { a: 1 }, null]) expect((await say(bad, text)).status, JSON.stringify(text)).toBe(400);
  });
});
