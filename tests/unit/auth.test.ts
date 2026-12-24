import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { ErrorRequestHandler, Request } from 'express';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import type { ServerMessage, User } from '../../shared/protocol.ts';
import { createModerator } from '../../server/src/ai/moderation.ts';
import { loadConfig } from '../../server/src/config.ts';
import { createDb } from '../../server/src/db/index.ts';
import type { HttpError } from '../../server/src/errors.ts';
import { authRoutes } from '../../server/src/routes/auth.ts';
import { healthRoutes } from '../../server/src/routes/health.ts';
import { createAuth, createGate, hashPassword, readToken, signToken, verifyPassword } from '../../server/src/services/auth.ts';
import { clientKey, clientKeyFrom } from '../../server/src/services/client-ip.ts';
import { optionalAuth, requireAuth, requireRole } from '../../server/src/services/middleware.ts';
import type { AppContext, Auth, Db, Llm, RateLimiter } from '../../server/src/types.ts';

const none = { jwtSecret: null, adminEmail: null, adminPassword: null };
let db: Db;
let auth: Auth;
beforeAll(async () => {
  db = await createDb({ databaseUrl: null, dataDir: 'memory://' });
  auth = await createAuth({ db, config: none });
});
afterAll(() => db.close());

const signup = (email: string, extra: object = {}) => auth.signup({ email, password: 'password-1', name: 'Asha', ...extra });

describe('passwords and tokens', () => {
  it('salts every hash and checks it', async () => {
    const [a, b] = await Promise.all([hashPassword('secret-pw'), hashPassword('secret-pw')]);
    expect(a).not.toBe(b);
    expect(await verifyPassword('secret-pw', a)).toBe(true);
    expect(await verifyPassword('secret-pX', a)).toBe(false);
  });

  it('accepts its own token and rejects forged, expired and alg=none ones', () => {
    const token = signToken('u1', 'hash', 's3cret');
    expect(readToken(token, 's3cret')).toMatchObject({ sub: 'u1' });
    expect(readToken(token, 'other')).toBeNull();
    expect(readToken(token, 's3cret', Date.now() + 8 * 86_400_000)).toBeNull();
    expect(readToken(token, 's3cret', Date.now() + 6 * 86_400_000)).toMatchObject({ sub: 'u1' });
    const enc = (v: unknown) => Buffer.from(JSON.stringify(v)).toString('base64url');
    const [, body] = token.split('.');
    expect(readToken(`${enc({ alg: 'none' })}.${body}.`, 's3cret')).toBeNull();
    // Correctly signed, but the header names another algorithm.
    const data = `${enc({ alg: 'HS512' })}.${body}`;
    expect(readToken(`${data}.${createHmac('sha256', 's3cret').update(data).digest('base64url')}`, 's3cret')).toBeNull();
    for (const junk of ['', 'a.b', 'a.b.c', '..']) expect(readToken(junk, 's3cret')).toBeNull();
  });
});

describe('auth service', () => {
  it('signs up with a normalised email, ignores a role in the body, then logs in', async () => {
    const made = await signup('  Asha@Example.COM ', { role: 'admin', name: '  Asha \n Rao ' });
    expect(made.user).toMatchObject({ email: 'asha@example.com', name: 'Asha Rao', role: 'fan' });
    expect(made.user).not.toHaveProperty('password_hash');
    const back = await auth.login({ email: 'ASHA@example.com', password: 'password-1' });
    expect(back.user).toEqual(made.user);
    expect(await auth.verify(back.token)).toEqual(made.user);
  });

  it('rejects duplicates and bad input', async () => {
    await signup('dup@example.com');
    await expect(signup('DUP@example.com')).rejects.toMatchObject({ status: 409, code: 'email_taken' });
    for (const bad of [{ email: 'nope' }, { email: 'a\0b@example.com' }, { email: 'a\ud800@example.com' }, { password: 'short' }, { password: 'x'.repeat(129) }, { name: '  ' }, { name: 5 }, { email: undefined }]) {
      await expect(signup('ok@example.com', bad)).rejects.toMatchObject({ status: 400 });
    }
  });

  it('gives the same answer for an unknown email and a wrong password', async () => {
    await signup('known@example.com');
    const fail = (email: string) => auth.login({ email, password: 'wrong-password' }).catch((e: HttpError) => ({ status: e.status, code: e.code, message: e.message }));
    const wrong = await fail('known@example.com');
    expect(wrong).toMatchObject({ status: 401, code: 'bad_credentials' });
    expect(await fail('unknown@example.com')).toEqual(wrong);
  });

  it('shares one stored secret between instances that boot together', async () => {
    const fresh = await createDb({ databaseUrl: null, dataDir: 'memory://' });
    const [a, b] = await Promise.all([createAuth({ db: fresh, config: none }), createAuth({ db: fresh, config: none })]);
    const { token, user } = await a.signup({ email: 'a@b.co', password: 'password-1', name: 'A' });
    expect(await b.verify(token)).toEqual(user);
    await fresh.close();
  });

  it('seeds the admin, and follows a changed password', async () => {
    const boot = (adminPassword: string) => createAuth({ db, config: { jwtSecret: null, adminEmail: 'Boss@example.com', adminPassword } });
    const login = (a: Auth, password: string) => a.login({ email: 'boss@example.com', password });
    expect((await login(await boot('first-pass'), 'first-pass')).user.role).toBe('admin');
    const second = await boot('second-pass');
    await expect(login(second, 'first-pass')).rejects.toMatchObject({ status: 401 });
    expect((await login(second, 'second-pass')).user.role).toBe('admin');
    const rows = await db.query('SELECT 1 FROM users WHERE email = $1', ['boss@example.com']);
    expect(rows).toHaveLength(1);
  });

  it('gives no admin rights to someone who registered the admin email first', async () => {
    const early = await signup('early@example.com', { name: 'Stranger' });
    const seeded = await createAuth({ db, config: { jwtSecret: null, adminEmail: 'early@example.com', adminPassword: 'password-1' } });
    expect(await seeded.verify(early.token)).toBeNull();
    const { token } = await seeded.login({ email: 'early@example.com', password: 'password-1' });
    expect(await seeded.verify(token)).toMatchObject({ role: 'admin', name: 'Admin' });
  });

  it('ends old sessions when the admin password changes, and demotes the admin when the email does', async () => {
    const boot = (adminEmail: string, adminPassword: string) => createAuth({ db, config: { jwtSecret: null, adminEmail, adminPassword } });
    const first = await (await boot('one@example.com', 'first-pass')).login({ email: 'one@example.com', password: 'first-pass' });
    const same = await boot('one@example.com', 'first-pass');
    expect(await same.verify(first.token)).toMatchObject({ role: 'admin' });
    const changed = await boot('one@example.com', 'second-pass');
    expect(await changed.verify(first.token)).toBeNull();
    const second = await changed.login({ email: 'one@example.com', password: 'second-pass' });
    const moved = await boot('two@example.com', 'second-pass');
    expect(await moved.verify(second.token)).toMatchObject({ role: 'fan' });
    expect(await db.query("SELECT email FROM users WHERE role = 'admin'")).toEqual([{ email: 'two@example.com' }]);
  });

  it('reserves names that pass for staff, but not names that only contain one', async () => {
    for (const name of ['Admin', 'the ADMIN', 'a d m i n', 'Adm1n', '\u00c1dmin', 'Moderator 2', 'Mod', 'KrikBuzz Team', '\u0430dmin']) {
      await expect(signup('name@example.com', { name }), name).rejects.toMatchObject({ status: 400 });
    }
    await expect(signup('padmini@example.com', { name: 'Padmini Modak' })).resolves.toBeTruthy();
  });
});

describe('hash gate', () => {
  it('runs two at a time in order, queues a few, and refuses the rest until there is room', async () => {
    const gate = createGate(2, 3);
    const order: number[] = [];
    let now = 0;
    let most = 0;
    const job = (n: number) => gate(async () => {
      order.push(n);
      most = Math.max(most, ++now);
      await new Promise((done) => { setTimeout(done, 5); });
      now--;
      if (n === 1) throw new Error('job failed');
      return n;
    });
    const results = await Promise.allSettled([0, 1, 2, 3, 4, 5].map(job));
    expect(results.map((r) => r.status)).toEqual(['fulfilled', 'rejected', 'fulfilled', 'fulfilled', 'fulfilled', 'rejected']);
    expect((results[5] as PromiseRejectedResult).reason).toMatchObject({ status: 503, code: 'busy', headers: { 'Retry-After': expect.any(String) } });
    expect(order).toEqual([0, 1, 2, 3, 4]);
    expect(most).toBe(2);
    expect(await job(6)).toBe(6);
  });

  it('gets 60 real signups at once through', async () => {
    const all = await Promise.all(Array.from({ length: 60 }, (_, i) => signup(`real${i}@example.com`)));
    expect(new Set(all.map((s) => s.user.id)).size).toBe(60);
  });
});

describe('auth over HTTP', () => {
  let server: Server;
  let base: string;
  beforeAll(async () => {
    const hits = new Map<string, number>();
    const limiter: RateLimiter = {
      async hit(key, limit) {
        const n = (hits.get(key) ?? 0) + 1;
        hits.set(key, n);
        return { ok: n <= limit, retryAfterMs: n <= limit ? 0 : 60_000 };
      },
      async close() {},
    };
    const app = express();
    app.use(express.json());
    // Hashing 60 passwords is slow by design, and the limits do not depend on it.
    const quick: Auth = { ...auth, signup: (b) => (b.email.startsWith('crowd') ? Promise.resolve({ token: 't', user: {} as User }) : auth.signup(b)) };
    const moderator = createModerator({ llm: { enabled: false } as Llm });
    app.use(authRoutes({ auth: quick, limiter, moderator } as unknown as AppContext));
    app.get('/admin', requireAuth(auth), requireRole('admin'), (_req, res) => { res.json({}); });
    app.get('/guest', optionalAuth(auth), (req, res) => { res.json({ user: req.user ?? null }); });
    const onError: ErrorRequestHandler = (err: HttpError, _req, res, _next) => { res.status(err.status ?? 500).set(err.headers).json({ code: err.code }); };
    app.use(onError);
    server = createServer(app);
    await new Promise<void>((done) => { server.listen(0, done); });
    base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  });
  afterAll(() => { server.close(); });

  const post = (path: string, body: unknown) => fetch(base + path, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const get = (path: string, token?: string) => fetch(base + path, token ? { headers: { Authorization: `Bearer ${token}` } } : {});

  it('answers 201, 200, and guards by token and role', async () => {
    const made = await post('/auth/signup', { email: 'web@example.com', password: 'password-1', name: 'Web' });
    expect(made.status).toBe(201);
    const { token, user } = await made.json() as { token: string; user: User };
    expect((await post('/auth/login', { email: 'web@example.com', password: 'password-1' })).status).toBe(200);
    expect(await (await get('/auth/me', token)).json()).toEqual({ user });
    expect((await get('/auth/me')).status).toBe(401);
    expect((await get('/auth/me', `${token}x`)).status).toBe(401);
    expect((await get('/admin', token)).status).toBe(403);
    expect((await get('/admin')).status).toBe(401);
    expect(await (await get('/guest', 'junk')).json()).toEqual({ user: null });
    expect(await (await get('/guest', token)).json()).toEqual({ user });
    expect((await post('/auth/login', undefined)).status).toBe(400);
  });

  it('locks after 10 wrong passwords, even for the right one, but only that account', async () => {
    await signup('target@example.com');
    const attempt = (password: string) => post('/auth/login', { email: 'target@example.com', password });
    for (let i = 0; i < 10; i++) expect((await attempt('wrong-pass')).status).toBe(401);
    const locked = await attempt('password-1');
    expect(locked.status).toBe(429);
    expect(Number(locked.headers.get('retry-after'))).toBeGreaterThan(0);
    expect((await post('/auth/login', { email: 'web@example.com', password: 'password-1' })).status).toBe(200);
  });

  it('refuses an abusive name, also when it is run together', async () => {
    for (const name of ['fuck you', 'FuckYou99']) {
      const r = await post('/auth/signup', { email: 'rude@example.com', password: 'password-1', name });
      expect([r.status, await r.json()]).toEqual([422, { code: 'blocked' }]);
    }
    expect(await db.query("SELECT 1 FROM users WHERE email = 'rude@example.com'")).toEqual([]);
  });

  it('lets 60 people behind one address sign up at once', async () => {
    const all = await Promise.all(Array.from({ length: 60 }, (_, i) => post('/auth/signup', { email: `crowd${i}@example.com`, password: 'password-1', name: `Fan ${i}` })));
    expect(all.every((r) => r.status === 201)).toBe(true);
  });
});

describe('client address', () => {
  it('counts trusted hops from our side, so a made-up entry is ignored', () => {
    const forwarded = '6.6.6.6, 2.2.2.2, 3.3.3.3';
    expect([0, 1, 2].map((hops) => clientKeyFrom('10.0.0.1', forwarded, hops))).toEqual(['10.0.0.1', '3.3.3.3', '2.2.2.2']);
    expect(clientKeyFrom('10.0.0.1', undefined, 1)).toBe('10.0.0.1');
    expect(clientKeyFrom(undefined, undefined, 0)).toBe('unknown');
  });

  it('groups IPv6 by /64 and reads mapped IPv4 as IPv4', () => {
    const key = (ip: string) => clientKeyFrom(ip, undefined, 0);
    expect(key('2001:db8:1:2::1')).toBe('2001:db8:1:2::/64');
    expect(key('2001:0DB8:1:2:ffff:ffff:ffff:ffff')).toBe(key('2001:db8:1:2::1'));
    expect(key('2001:db8:1:3::1')).not.toBe(key('2001:db8:1:2::1'));
    expect(key('::1')).toBe('0:0:0:0::/64');
    expect(key('fe80::1%eth0')).toBe('fe80:0:0:0::/64');
    for (const ip of ['::ffff:1.2.3.4', '::ffff:102:304', '1.2.3.4', '1.2.3.4:5678']) expect(key(ip)).toBe('1.2.3.4');
  });

  it('agrees with Express behind a proxy', async () => {
    for (const hops of [0, 1, 2, 5]) {
      const app = express();
      if (hops) app.set('trust proxy', hops);
      app.get('/', (req: Request, res) => {
        res.json([clientKey(req), clientKeyFrom(req.socket.remoteAddress, req.headers['x-forwarded-for'] as string, hops)]);
      });
      const server = app.listen(0, '127.0.0.1');
      await new Promise((done) => { server.once('listening', done); });
      const r = await fetch(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, { headers: { 'X-Forwarded-For': '6.6.6.6, 2001:db8::5' } });
      const [viaExpress, raw] = await r.json() as string[];
      expect(viaExpress).toBe(raw);
      server.close();
    }
  });
});

describe('config', () => {
  it('reads TRUST_PROXY as a count or a yes/no, and keeps 10 games', () => {
    const hops = (TRUST_PROXY?: string) => loadConfig({ TRUST_PROXY }).trustedHops;
    expect([undefined, '', '0', 'false', '1', 'true', '2'].map(hops)).toEqual([0, 0, 0, 0, 1, 1, 2]);
    expect(() => hops('loopback')).toThrow('TRUST_PROXY');
    expect(loadConfig({}).keepGames).toBe(10);
  });

  it('refuses a secret or an admin password that is easy to guess', () => {
    expect(() => loadConfig({ JWT_SECRET: 'x'.repeat(31) })).toThrow('JWT_SECRET');
    expect(loadConfig({ JWT_SECRET: 'x'.repeat(32) }).jwtSecret).toHaveLength(32);
    expect(loadConfig({ JWT_SECRET: '' }).jwtSecret).toBeNull();
    const admin = (ADMIN_PASSWORD: string) => loadConfig({ ADMIN_EMAIL: 'boss@example.com', ADMIN_PASSWORD }).adminPassword;
    expect(() => admin('short-1')).toThrow('ADMIN_PASSWORD');
    expect(() => admin('x'.repeat(129))).toThrow('ADMIN_PASSWORD');
    expect(admin('long-enough')).toBe('long-enough');
  });
});

describe('health', () => {
  afterEach(() => { vi.useRealTimers(); });

  async function health(autoStart: boolean) {
    let emit: (matchId: string, msg: ServerMessage) => void = () => {};
    const demo = { last_seq: 0 };
    const getMatch = vi.fn(async () => demo);
    const app = express();
    app.use(healthRoutes({ bus: { subscribe: (fn: typeof emit) => { emit = fn; } }, config: { autoStart }, repo: { getMatch } } as unknown as AppContext));
    const server = app.listen(0, '127.0.0.1');
    await new Promise((done) => { server.once('listening', done); });
    const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/health`;
    return {
      demo, getMatch, close: () => server.close(),
      ball: (seq: number, matchId = 'demo') => emit(matchId, { type: 'ball', seq } as ServerMessage),
      async check() { const r = await fetch(url); return [r.status, await r.json()]; },
    };
  }
  const OK = [200, { status: 'ok' }];
  const BAD = [503, { status: 'degraded' }];
  const later = (s: number) => vi.setSystemTime(Date.now() + s * 1000);

  it('turns degraded when the demo stops, and recovers', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await health(true);
    later(50);
    expect(await h.check()).toEqual(OK);
    h.ball(1);
    later(29);
    expect(await h.check()).toEqual(OK);
    expect(h.getMatch).not.toHaveBeenCalled();
    h.demo.last_seq = 1;
    h.ball(9, 'final');
    later(2);
    expect(await h.check()).toEqual(BAD);
    expect(await h.check()).toEqual(BAD);
    expect(h.getMatch).toHaveBeenCalledTimes(1);
    h.ball(2);
    expect(await h.check()).toEqual(OK);
    // Balls that another instance stored count too, even when the bus did not carry them.
    h.demo.last_seq = 40;
    later(31);
    expect(await h.check()).toEqual(OK);
    h.close();
  });

  it('is always ok when the match is not started automatically', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    const h = await health(false);
    later(3600);
    expect(await h.check()).toEqual(OK);
    h.close();
  });
});
