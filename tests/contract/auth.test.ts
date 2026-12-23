import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { DEMO, JWT_SECRET, decodeJwt, external, signJwt, startTarget, type Session, type Target } from '../helpers/app.ts';

let t: Target;
let fan: Session;
beforeAll(async () => { t = await startTarget({ autoStart: false }); fan = await t.signup('Asha'); });
afterAll(() => t?.close());

const me = (token?: string) => t.http('GET', '/api/auth/me', undefined, token);
const userOf = (body: any) => body.user ?? body;
const expectError = (r: { status: number; body: any }, status: number) => {
  expect(r.status, JSON.stringify(r.body)).toBe(status);
  expect(r.body).toEqual({ error: expect.any(String), code: expect.any(String) });
};

describe('accounts', () => {
  it('reports health', async () => {
    const r = await t.http('GET', '/api/health');
    expect(r.status).toBe(200);
    expect(r.body).toMatchObject({ status: 'ok' });
  });

  it('signs up, logs in and identifies the user', async () => {
    expect(fan.user).toMatchObject({ email: fan.email, name: 'Asha', role: 'fan', id: expect.any(String) });
    const login = await t.http('POST', '/api/auth/login', { email: fan.email, password: fan.password });
    expect(login.status).toBe(200);
    expect(login.body.user.id).toBe(fan.user.id);
    const who = await me(login.body.token);
    expect(who.status).toBe(200);
    expect(userOf(who.body)).toMatchObject({ id: fan.user.id, email: fan.email, role: 'fan' });
  });

  it('never returns the password or its hash', async () => {
    const login = await t.http('POST', '/api/auth/login', { email: fan.email, password: fan.password });
    const text = JSON.stringify([fan.user, login.body, (await me(fan.token)).body]);
    expect(text).not.toMatch(/hash/i);
    expect(text).not.toContain(fan.password);
  });

  it('ignores a role sent at signup', async () => {
    const r = await t.http('POST', '/api/auth/signup', { email: `sneaky-${randomUUID()}@example.com`, password: randomUUID(), name: 'Sneaky', role: 'admin' });
    // Refusing the unknown field outright would be just as safe.
    if (r.status === 400) return;
    expect(r.status).toBe(201);
    expect(r.body.user.role).toBe('fan');
    expect(userOf((await me(r.body.token)).body).role).toBe('fan');
    expectError(await t.http('POST', `/api/matches/${DEMO}/simulate`, {}, r.body.token), 403);
  });

  it('refuses a second account on the same email', async () => {
    expectError(await t.http('POST', '/api/auth/signup', { email: fan.email, password: randomUUID(), name: 'Copy' }), 409);
  });

  it.each([
    ['no email', { password: 'long-enough-password', name: 'A' }],
    ['bad email', { email: 'not-an-email', password: 'long-enough-password', name: 'A' }],
    ['no password', { email: 'x@example.com', name: 'A' }],
    ['one-character password', { email: 'y@example.com', password: 'a', name: 'A' }],
    ['non-string fields', { email: { a: 1 }, password: ['x'], name: 7 }],
  ])('signup with %s is 400', async (_label, body) => {
    expectError(await t.http('POST', '/api/auth/signup', body), 400);
  });

  it('answers the same 401 for a wrong password and an unknown email', async () => {
    const wrong = await t.http('POST', '/api/auth/login', { email: fan.email, password: 'definitely-wrong' });
    const unknown = await t.http('POST', '/api/auth/login', { email: `nobody-${randomUUID()}@example.com`, password: 'definitely-wrong' });
    expectError(wrong, 401);
    expectError(unknown, 401);
    expect(wrong.body).toEqual(unknown.body);
  });
});

describe('tokens', () => {
  it('needs one', async () => {
    expectError(await me(), 401);
    expectError(await me('garbage'), 401);
  });

  it('rejects an edited payload with the original signature', async () => {
    const { header, payload, signature } = decodeJwt(fan.token);
    const forged = signJwt(header, { ...payload, role: 'admin', user: { ...fan.user, role: 'admin' } }, null) + signature;
    expectError(await me(forged), 401);
    expectError(await t.http('POST', `/api/matches/${DEMO}/simulate`, {}, forged), 401);
  });

  it('rejects a changed signature and a foreign key', async () => {
    const { header, payload, signature } = decodeJwt(fan.token);
    const flipped = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1);
    expectError(await me(signJwt(header, payload, null) + flipped), 401);
    expectError(await me(signJwt(header, payload, 'some-other-secret')), 401);
  });

  it('rejects alg=none', async () => {
    const { payload } = decodeJwt(fan.token);
    for (const alg of ['none', 'None', 'NONE']) expectError(await me(signJwt({ alg, typ: 'JWT' }, payload, null)), 401);
  });

  it.skipIf(external)('rejects an expired token', async () => {
    const { header, payload } = decodeJwt(fan.token);
    expect(payload.exp, 'tokens must carry an expiry').toEqual(expect.any(Number));
    // Control: a token we sign ourselves is accepted while it is current, so expiry is what fails next.
    expect((await me(signJwt(header, payload, JWT_SECRET))).status).toBe(200);
    const past = Math.floor(Date.now() / 1000) - 60;
    expectError(await me(signJwt(header, { ...payload, iat: past - 3600, exp: past }, JWT_SECRET)), 401);
  });
});
