import { createHmac } from 'node:crypto';
import { createServer } from 'node:http';
import type { Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import express from 'express';
import type { ErrorRequestHandler } from 'express';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { User } from '../../shared/protocol.ts';
import { createDb } from '../../server/src/db/index.ts';
import type { HttpError } from '../../server/src/errors.ts';
import { authRoutes } from '../../server/src/routes/auth.ts';
import { createAuth, hashPassword, readToken, signToken, verifyPassword } from '../../server/src/services/auth.ts';
import { optionalAuth, requireAuth, requireRole } from '../../server/src/services/middleware.ts';
import type { AppContext, Auth, Db, RateLimiter } from '../../server/src/types.ts';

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
    const token = signToken('u1', 's3cret');
    expect(readToken(token, 's3cret')).toBe('u1');
    expect(readToken(token, 'other')).toBeNull();
    expect(readToken(token, 's3cret', Date.now() + 8 * 86_400_000)).toBeNull();
    expect(readToken(token, 's3cret', Date.now() + 6 * 86_400_000)).toBe('u1');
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
    for (const bad of [{ email: 'nope' }, { password: 'short' }, { password: 'x'.repeat(129) }, { name: '  ' }, { name: 5 }, { email: undefined }]) {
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
    app.use(authRoutes({ auth: quick, limiter } as unknown as AppContext));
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

  it('lets 60 people behind one address sign up at once', async () => {
    const all = await Promise.all(Array.from({ length: 60 }, (_, i) => post('/auth/signup', { email: `crowd${i}@example.com`, password: 'password-1', name: `Fan ${i}` })));
    expect(all.every((r) => r.status === 201)).toBe(true);
  });
});
