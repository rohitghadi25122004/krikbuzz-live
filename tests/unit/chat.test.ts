import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ServerMessage, User } from '../../shared/protocol.ts';
import { chatRoutes } from '../../server/src/routes/chat.ts';
import { cleanText, createChat } from '../../server/src/services/chat.ts';
import type { AppContext, Auth, Bus, Chat, Db, Moderator, RateLimiter, Repo } from '../../server/src/types.ts';

const M = 'demo';
const user: User = { id: 'u1', email: 'u1@secret.test', name: 'Fan One', role: 'fan' };
let pg: PGlite;
let db: Db;
let chat: Chat;
let published: ServerMessage[];
let hits: Map<string, number>;
const check = vi.fn<Moderator['check']>();

const bus: Bus = { publish: async (_id, msg) => { published.push(msg); }, subscribe: () => {}, close: async () => {} };
const repo = { getMatch: async (id: string) => (id === M ? { id } : null) } as Repo;
const limiter: RateLimiter = {
  hit: async (key, limit) => {
    const n = (hits.get(key) ?? 0) + 1;
    hits.set(key, n);
    return { ok: n <= limit, retryAfterMs: n <= limit ? 0 : 7200 };
  },
  close: async () => {},
};

beforeAll(async () => {
  pg = new PGlite('memory://');
  await pg.exec(readFileSync(new URL('../../server/src/db/schema.sql', import.meta.url), 'utf8'));
  const query: Db['query'] = async <T>(sql: string, params?: unknown[]) => (await pg.query<T>(sql, params)).rows;
  db = { query, tx: (fn) => fn({ query }), close: () => pg.close() };
  await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ('u1', 'u1@secret.test', 'Fan One', 'x')");
  await db.query("INSERT INTO matches (id, title, overs, teams) VALUES ('demo', 'Demo', 20, '[]')");
});
afterAll(() => pg.close());

beforeEach(async () => {
  await pg.exec('DELETE FROM chat_messages');
  published = [];
  hits = new Map();
  check.mockReset().mockImplementation(async (text) => ({ allowed: !text.includes('BAD'), reason: null, by: 'rules' }));
  chat = createChat({ db, repo, bus, moderator: { check }, limiter });
});

describe('cleanText', () => {
  it.each([
    ['  what \n\t a   shot  ', 'what a shot'],
    ['a\u0000b\u0007c\u001b[31m', 'abc[31m'],
    ['b\u200Ba\u2060d', 'bad'],
    ['a\uD800b', 'ab'],
    ['\u202Eevil\u202C', 'evil'],
    ['शाबाश 🏏 👨‍👩‍👧 🇮🇳', 'शाबाश 🏏 👨‍👩‍👧 🇮🇳'],
    ['<b>&amp;</b>', '<b>&amp;</b>'],
  ])('%j -> %j', (raw, clean) => { expect(cleanText(raw)).toBe(clean); });
});

describe('send', () => {
  it('stores, publishes and returns the cleaned message', async () => {
    const message = await chat.send(M, user, ' <i>six!</i>\n🏏 ');
    expect(message).toMatchObject({ matchId: M, userId: 'u1', name: 'Fan One', text: '<i>six!</i> 🏏', id: expect.any(Number), ts: expect.stringMatching(/Z$/) });
    expect(published).toEqual([{ type: 'chat', message }]);
    expect(await chat.recent(M)).toEqual([message]);
  });

  it.each([[undefined], [42], [''], [' \n '], ['\u0000\u200B'], ['\u200D'], ['x'.repeat(301)]])('rejects %j with 400 without using up the limit', async (text) => {
    await expect(chat.send(M, user, text as string)).rejects.toMatchObject({ status: 400 });
    expect(hits.size).toBe(0);
  });

  it('counts characters, not UTF-16 units', async () => {
    await expect(chat.send(M, user, '🏏'.repeat(300))).resolves.toBeTruthy();
  });

  it('404s for an unknown match before anything else', async () => {
    await expect(chat.send('nope', user, '')).rejects.toMatchObject({ status: 404 });
    await expect(chat.recent('nope')).rejects.toMatchObject({ status: 404 });
  });

  it('blocks abuse with 422 and neither stores nor publishes it', async () => {
    await expect(chat.send(M, user, 'BAD')).rejects.toMatchObject({ status: 422, code: 'blocked' });
    expect(published).toEqual([]);
    expect(await chat.recent(M)).toEqual([]);
  });

  it('counts blocked messages towards the limit and checks it before moderation', async () => {
    for (let i = 0; i < 5; i++) await expect(chat.send(M, user, 'BAD')).rejects.toMatchObject({ status: 422 });
    await expect(chat.send(M, user, 'hello')).rejects.toMatchObject({ status: 429, code: 'rate_limited', headers: { 'Retry-After': '8' } });
    expect(check).toHaveBeenCalledTimes(5);
  });

  it('keeps the message when the bus is down', async () => {
    const log = vi.spyOn(console, 'error').mockImplementation(() => {});
    chat = createChat({ db, repo, bus: { ...bus, publish: async () => { throw new Error('down'); } }, moderator: { check }, limiter });
    await chat.send(M, user, 'hello');
    expect(await chat.recent(M)).toHaveLength(1);
    log.mockRestore();
  });
});

it('returns the last 50 messages, oldest first', async () => {
  await db.query("INSERT INTO chat_messages (match_id, user_id, name, text) SELECT 'demo', 'u1', 'Fan One', 'm' || g FROM generate_series(1, 60) g ORDER BY g");
  const texts = (await chat.recent(M)).map((m) => m.text);
  expect(texts).toHaveLength(50);
  expect([texts[0], texts[49]]).toEqual(['m11', 'm60']);
});

it('serves the chat API', async () => {
  const auth = { verify: async (t: string) => (t === 'good' ? user : null) } as Auth;
  const onError: ErrorRequestHandler = (err, _req, res, _next) => { res.status(err.status ?? 500).set(err.headers ?? {}).json({ error: err.message, code: err.code }); };
  const server = express().use(express.json()).use('/api', chatRoutes({ auth, chat } as AppContext)).use(onError).listen(0);
  try {
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api/matches/${M}/chat`;
    const post = (token: string, text: unknown) => fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify({ text }) });
    expect((await post('stale', 'hi')).status).toBe(401);
    expect((await post('good', 7)).status).toBe(400);
    const ok = await post('good', 'hi');
    expect([ok.status, await ok.json()]).toMatchObject([201, { message: { text: 'hi' } }]);
    expect((await post('good', 'BAD')).status).toBe(422);
    for (let i = 0; i < 3; i++) await post('good', 'hi');
    const limited = await post('good', 'hi');
    expect([limited.status, limited.headers.get('retry-after')]).toEqual([429, '8']);
    const list = await (await fetch(url)).json() as { messages: unknown[] };
    expect(list.messages).toHaveLength(4);
  } finally { server.close(); server.closeAllConnections(); }
});
