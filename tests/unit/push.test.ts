import { createECDH, randomBytes } from 'node:crypto';
import { readFileSync } from 'node:fs';
import type { AddressInfo } from 'node:net';
import { PGlite } from '@electric-sql/pglite';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { generateRequestDetails } from 'web-push';
import type { Ball, User } from '../../shared/protocol.ts';
import { pushRoutes } from '../../server/src/routes/push.ts';
import { createPush } from '../../server/src/services/push.ts';
import type { PushSender } from '../../server/src/services/push.ts';
import type { AppContext, Auth, Db, Push } from '../../server/src/types.ts';

const M = 'demo';
const config = { vapidSubject: 'mailto:admin@example.test' };
const keys = { p256dh: createECDH('prime256v1').generateKeys().toString('base64url'), auth: randomBytes(16).toString('base64url') };
const subFor = (endpoint: unknown) => ({ endpoint, expirationTime: null, keys });
const fcm = (id: string | number) => `https://fcm.googleapis.com/fcm/send/${id}`;
const wicketBall = {
  matchId: M, battingTeam: 'Mumbai Meteors', wicket: { kind: 'caught', playerOut: 'A Batter', fielder: 'B Fielder' },
  score: { runs: 54, wickets: 3, overs: '7.2' },
} as Ball;

let pg: PGlite;
let db: Db;
let push: Push;
const send = vi.fn<PushSender>();
const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
const error = vi.spyOn(console, 'error').mockImplementation(() => {});
/** The last path segment decides the answer: a number is a status code, "down" a network failure, "hang" no answer, else OK. */
const answerByPath: PushSender = async ({ endpoint }) => {
  const id = endpoint.split('/').at(-1)!.split('-')[0]!;
  if (id === 'hang') await new Promise(() => {});
  if (id === 'down') throw Object.assign(new Error('getaddrinfo ENOTFOUND'), { code: 'ENOTFOUND' });
  if (Number(id)) throw Object.assign(new Error('refused'), { statusCode: Number(id) });
};
const wickets = async (n: number) => { for (let i = 0; i < n; i++) await push.onBall(wicketBall); };
const endpoints = async () => (await db.query<{ endpoint: string }>('SELECT endpoint FROM push_subscriptions ORDER BY endpoint')).map((r) => r.endpoint);

beforeAll(async () => {
  pg = new PGlite('memory://');
  await pg.exec(readFileSync(new URL('../../server/src/db/schema.sql', import.meta.url), 'utf8'));
  const query: Db['query'] = async <T>(sql: string, params?: unknown[]) => (await pg.query<T>(sql, params)).rows;
  db = { query, tx: (fn) => fn({ query }), close: () => pg.close() };
  await db.query("INSERT INTO users (id, email, name, password_hash) VALUES ('u1', 'u1@secret.test', 'Fan One', 'x'), ('u2', 'u2@secret.test', 'Fan Two', 'x')");
  await db.query("INSERT INTO matches (id, title, overs, teams) VALUES ('demo', 'Demo', 20, '[]'), ('final', 'Final', 20, '[]')");
});
afterAll(() => pg.close());
beforeEach(async () => {
  await pg.exec('DELETE FROM push_subscriptions');
  send.mockReset().mockResolvedValue(undefined);
  warn.mockClear();
  error.mockClear();
  push = await createPush({ db, config, send });
});

describe('VAPID keys', () => {
  it('are created once, even when instances boot together, and reused', async () => {
    await pg.exec('DELETE FROM settings');
    const all = await Promise.all([1, 2, 3].map(() => createPush({ db, config, send })));
    all.push(await createPush({ db, config, send }));
    expect(new Set(all.map((p) => p.publicKey)).size).toBe(1);
    expect(await db.query('SELECT key FROM settings')).toHaveLength(1);
  });

  it('are accepted by the push library', async () => {
    const [row] = await db.query<{ value: string }>("SELECT value FROM settings WHERE key = 'vapid'");
    const details = generateRequestDetails(subFor(fcm('a')) as never, 'hi', { vapidDetails: { subject: config.vapidSubject, ...JSON.parse(row!.value) } });
    expect(details.headers.Authorization).toContain(push.publicKey);
  });
});

describe('subscribe', () => {
  it.each([
    fcm('abc'), 'https://updates.push.services.mozilla.com/wpush/v2/abc', 'https://wns2-by3p.notify.windows.com/w/?token=abc',
    'https://web.push.apple.com/abc', 'https://jmt17.google.com/fcm/send/abc', 'https://fcm.googleapis.com/wp/abc',
  ])('accepts %s', async (endpoint) => {
    await push.subscribe(M, 'u1', subFor(endpoint));
    expect(await endpoints()).toEqual([endpoint]);
  });

  it.each([
    'http://fcm.googleapis.com/x', 'https://localhost/x', 'https://127.0.0.1/x', 'https://169.254.169.254/latest', 'https://evil.test/fcm.googleapis.com',
    'https://fcm.googleapis.com.evil.test/x', 'https://evilgoogleapis.com/x', 'https://made-up.googleapis.com/x', 'https://storage.googleapis.com/x', 'https://x.fcm.googleapis.com/x', 'https://www.google.com/x', 'https://fcm.googleapis.com@evil.test/x', 'https://fcm.googleapis.com:8443/x',
    'https://u:p@fcm.googleapis.com/x', 'https://evil.test#.googleapis.com', 'https://evil.test\\.googleapis.com/', 'file:///etc/passwd', 'nope', '', 5, undefined,
    `https://fcm.googleapis.com/${'x'.repeat(3000)}`,
  ])('rejects endpoint %j', async (endpoint) => {
    await expect(push.subscribe(M, 'u1', subFor(endpoint))).rejects.toMatchObject({ status: 400 });
    expect(await endpoints()).toEqual([]);
  });

  it.each([
    [undefined], [null], ['text'], [{ endpoint: fcm('a') }], [{ endpoint: fcm('a'), keys: null }], [{ endpoint: fcm('a'), keys: { ...keys, auth: 'AA' } }],
    [{ endpoint: fcm('a'), keys: { ...keys, p256dh: Buffer.alloc(65, 4).toString('base64url') } }],
  ])('rejects malformed subscription %#', async (sub) => {
    await expect(push.subscribe(M, 'u1', sub)).rejects.toMatchObject({ status: 400 });
  });

  it('404s for an unknown match', async () => {
    await expect(push.subscribe('nope', 'u1', subFor(fcm('a')))).rejects.toMatchObject({ status: 404 });
  });

  it('replaces a repeated endpoint and keeps only the newest ten per user', async () => {
    for (let i = 10; i < 22; i++) await push.subscribe(M, 'u1', subFor(fcm(i)));
    await push.subscribe('final', 'u1', subFor(fcm(21)));
    expect(await endpoints()).toEqual(Array.from({ length: 10 }, (_, i) => fcm(i + 12)));
    await push.unsubscribe('u1', fcm(21));
    expect(await endpoints()).toHaveLength(9);
  });

  it('does not let someone who only knows the address remove it or take it over', async () => {
    const owner = async () => (await db.query<{ user_id: string }>('SELECT user_id FROM push_subscriptions'))[0]?.user_id;
    await push.subscribe(M, 'u1', subFor(fcm('a')));
    await push.unsubscribe('u2', fcm('a'));
    const otherKeys = { ...keys, auth: randomBytes(16).toString('base64url') };
    await expect(push.subscribe(M, 'u2', { endpoint: fcm('a'), keys: otherKeys })).rejects.toMatchObject({ status: 409 });
    expect(await owner()).toBe('u1');
    // The same browser with another account signed in holds the same keys.
    await push.subscribe(M, 'u2', subFor(fcm('a')));
    expect(await owner()).toBe('u2');
  });
});

describe('onBall', () => {
  it('sends only on wickets, and only to that match', async () => {
    await push.subscribe(M, 'u1', subFor(fcm('a')));
    await push.subscribe('final', 'u1', subFor(fcm('b')));
    await push.onBall({ ...wicketBall, wicket: null });
    expect(send).not.toHaveBeenCalled();
    await push.onBall(wicketBall);
    expect(send).toHaveBeenCalledTimes(1);
    const [sub, payload] = send.mock.calls[0]!;
    expect(sub).toEqual({ endpoint: fcm('a'), keys });
    expect(JSON.parse(payload)).toEqual({ title: 'Wicket! A Batter caught', body: 'Mumbai Meteors 54/3 (7.2 ov)', url: '/?match=demo', tag: 'wicket-demo' });
  });

  it('removes dead subscriptions at once and keeps ones that may recover', async () => {
    const all = ['400', '404', '410', '408', '413', '429', '500', '503', 'ok'];
    for (const id of all) await push.subscribe(M, 'u1', subFor(fcm(id)));
    send.mockImplementation(answerByPath);
    await wickets(4);
    expect(await endpoints()).toEqual(['408', '413', '429', '500', '503', 'ok'].map(fcm));
    expect(error).not.toHaveBeenCalled();
  });

  it('never removes anyone when the service refuses our keys, and says so once', async () => {
    for (const id of ['401', '403', '403-b']) await push.subscribe(M, 'u1', subFor(fcm(id)));
    await push.subscribe(M, 'u1', subFor('https://web.push.apple.com/ok'));
    send.mockImplementation(answerByPath);
    await wickets(5);
    expect(await endpoints()).toHaveLength(4);
    expect(error).toHaveBeenCalledTimes(1);
  });

  it('removes a refused subscription after three tries when the same service accepts our keys for others', async () => {
    for (const id of ['403', 'ok']) await push.subscribe(M, 'u1', subFor(fcm(id)));
    send.mockImplementation(answerByPath);
    await wickets(2);
    expect(await endpoints()).toHaveLength(2);
    await wickets(1);
    expect(await endpoints()).toEqual([fcm('ok')]);
    expect(error).not.toHaveBeenCalled();
  });

  it('removes a subscription after three network failures in a row', async () => {
    for (const id of ['down', 'ok']) await push.subscribe(M, 'u1', subFor(fcm(id)));
    send.mockImplementation(answerByPath);
    await wickets(2);
    send.mockImplementation(async () => {});
    await wickets(1);
    send.mockImplementation(answerByPath);
    await wickets(2);
    expect(await endpoints()).toHaveLength(2);
    await wickets(1);
    expect(await endpoints()).toEqual([fcm('ok')]);
  });

  it('keeps everyone when our own network is down', async () => {
    for (const id of ['down-a', 'down-b']) await push.subscribe(M, 'u1', subFor(fcm(id)));
    send.mockImplementation(answerByPath);
    await wickets(5);
    expect(await endpoints()).toHaveLength(2);
  });

  it('gives up on a pile of silent rows in time, and serves known good fans first', async () => {
    await push.subscribe(M, 'u1', subFor(fcm('ok')));
    send.mockImplementation(answerByPath);
    await wickets(1);
    await db.query("INSERT INTO push_subscriptions (endpoint, match_id, payload) SELECT e, 'demo', json_build_object('endpoint', e) FROM (SELECT 'https://fcm.googleapis.com/hang-' || g AS e FROM generate_series(1, 400) g) t");
    send.mockClear();
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    try {
      const start = Date.now();
      let done = false;
      const run = push.onBall(wicketBall).then(() => { done = true; });
      while (!done) { await vi.advanceTimersByTimeAsync(50); await new Promise((r) => setImmediate(r)); }
      await run;
      expect(Date.now() - start).toBeLessThan(16_000);
    } finally { vi.useRealTimers(); }
    expect(send.mock.calls[0]![0].endpoint).toBe(fcm('ok'));
    expect(send.mock.calls.length).toBeLessThan(300);
    expect(warn).toHaveBeenLastCalledWith(expect.stringMatching(/^push: 1\/401 delivered .* [1-9]\d* out of time$/));
  });

  it('reaches everyone with a bounded number of sends in flight', async () => {
    await db.query("INSERT INTO push_subscriptions (endpoint, match_id, payload) SELECT 'https://fcm.googleapis.com/' || g, 'demo', '{}' FROM generate_series(1, 100) g");
    let active = 0;
    let peak = 0;
    send.mockImplementation(async () => { peak = Math.max(peak, ++active); await new Promise((r) => setTimeout(r, 2)); active--; });
    await push.onBall(wicketBall);
    expect(send).toHaveBeenCalledTimes(100);
    expect(peak).toBe(50);
  });
});

it('serves the push API', async () => {
  const user: User = { id: 'u1', email: 'u1@secret.test', name: 'Fan One', role: 'fan' };
  const auth = { verify: async (t: string) => (t === 'good' ? user : null) } as Auth;
  const onError: ErrorRequestHandler = (err, _req, res, _next) => { res.status(err.status ?? 500).json({ error: err.message, code: err.code }); };
  const server = express().use(express.json()).use('/api', pushRoutes({ auth, push } as AppContext)).use(onError).listen(0);
  try {
    const base = `http://127.0.0.1:${(server.address() as AddressInfo).port}/api`;
    const call = (method: string, body: unknown, token = 'good') => fetch(`${base}/matches/${M}/push`, { method, headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' }, body: JSON.stringify(body) });
    expect(await (await fetch(`${base}/push/key`)).json()).toEqual({ publicKey: push.publicKey });
    expect((await call('POST', { subscription: subFor(fcm('a')) }, 'stale')).status).toBe(401);
    expect((await call('POST', { subscription: subFor('https://localhost/') })).status).toBe(400);
    expect((await call('POST', { subscription: subFor(fcm('a')) })).status).toBe(201);
    expect((await call('DELETE', { endpoint: fcm('a') }, 'stale')).status).toBe(401);
    expect((await call('DELETE', { endpoint: fcm('a') })).status).toBe(200);
    expect(await endpoints()).toEqual([]);
  } finally { server.close(); server.closeAllConnections(); }
});
