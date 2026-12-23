import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { User } from '../../../shared/protocol.ts';
import { HttpError } from '../errors.ts';
import type { Auth, Config, Db } from '../types.ts';

const TOKEN_TTL_S = 7 * 24 * 3600;
const USER_CACHE_MS = 30_000;
const USER_CACHE_MAX = 10_000;
const SCRYPT = { N: 16384, r: 8, p: 5 };

interface UserRow extends User { password_hash: string }

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

function derive(password: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, params, (err, key) => (err ? reject(err) : resolve(key)));
  });
}

export async function hashPassword(password: string): Promise<string> {
  const salt = randomBytes(16);
  const key = await derive(password, salt, SCRYPT);
  return ['scrypt', SCRYPT.N, SCRYPT.r, SCRYPT.p, salt.toString('base64url'), key.toString('base64url')].join('$');
}

export async function verifyPassword(password: string, stored: string): Promise<boolean> {
  const [, N, r, p, salt, hash] = stored.split('$');
  if (!salt || !hash) return false;
  const expected = Buffer.from(hash, 'base64url');
  const actual = await derive(password, Buffer.from(salt, 'base64url'), { N: Number(N), r: Number(r), p: Number(p) });
  return expected.length === actual.length && timingSafeEqual(expected, actual);
}

const encode = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
const signature = (data: string, secret: string): Buffer => createHmac('sha256', secret).update(data).digest();

export function signToken(userId: string, secret: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: userId, iat, exp: iat + TOKEN_TTL_S })}`;
  return `${data}.${signature(data, secret).toString('base64url')}`;
}

/** The user id, or null when the token is malformed, forged or expired. */
export function readToken(token: string, secret: string, nowMs = Date.now()): string | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts as [string, string, string];
  const expected = signature(`${head}.${body}`, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as { alg?: unknown };
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as { sub?: unknown; exp?: unknown };
    if (header.alg !== 'HS256' || typeof claims.sub !== 'string' || typeof claims.exp !== 'number') return null;
    return claims.exp * 1000 > nowMs ? claims.sub : null;
  } catch {
    return null;
  }
}

async function loadSecret(db: Db): Promise<string> {
  // Insert-or-ignore, then read back: two instances booting together end up with the same secret.
  await db.query("INSERT INTO settings (key, value) VALUES ('jwt_secret', $1) ON CONFLICT (key) DO NOTHING",
    [randomBytes(48).toString('base64url')]);
  const [row] = await db.query<{ value: string }>("SELECT value FROM settings WHERE key = 'jwt_secret'");
  return row!.value;
}

async function seedAdmin(db: Db, emailRaw: string, password: string): Promise<void> {
  const email = normalizeEmail(emailRaw);
  const [existing] = await db.query<UserRow>('SELECT * FROM users WHERE email = $1', [email]);
  if (existing && existing.role === 'admin' && await verifyPassword(password, existing.password_hash)) return;
  await db.query(
    `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, 'Admin', $3, 'admin')
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, role = 'admin'`,
    [randomUUID(), email, await hashPassword(password)]);
}

const invalid = (message: string): HttpError => new HttpError(400, 'invalid_input', message);
const toUser = (r: User): User => ({ id: r.id, email: r.email, name: r.name, role: r.role });

export async function createAuth({ db, config }: {
  db: Db; config: Pick<Config, 'jwtSecret' | 'adminEmail' | 'adminPassword'>;
}): Promise<Auth> {
  const secret = config.jwtSecret ?? await loadSecret(db);
  if (config.adminEmail && config.adminPassword) await seedAdmin(db, config.adminEmail, config.adminPassword);
  // Checked when the email is unknown, so that answer takes as long as a wrong password.
  const decoyHash = await hashPassword(randomUUID());
  const cache = new Map<string, { user: User; until: number }>();

  return {
    async signup(body) {
      const { email: emailRaw, password, name: nameRaw } = body;
      if (typeof emailRaw !== 'string' || typeof password !== 'string' || typeof nameRaw !== 'string') {
        throw invalid('Name, email and password are required.');
      }
      const email = normalizeEmail(emailRaw);
      const name = nameRaw.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
      if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('Enter a valid email address.');
      if (password.length < 8 || password.length > 128) throw invalid('Password must be 8 to 128 characters.');
      if (name.length < 1 || name.length > 40) throw invalid('Name must be 1 to 40 characters.');

      const user: User = { id: randomUUID(), email, name, role: 'fan' };
      const created = await db.query(
        `INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [user.id, email, name, await hashPassword(password)]);
      if (created.length === 0) throw new HttpError(409, 'email_taken', 'That email is already registered.');
      return { token: signToken(user.id, secret), user };
    },

    async login(body) {
      const { email, password } = body;
      if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        throw invalid('Email and password are required.');
      }
      const [row] = await db.query<UserRow>('SELECT * FROM users WHERE email = $1', [normalizeEmail(email)]);
      const matches = await verifyPassword(password, row?.password_hash ?? decoyHash);
      if (!row || !matches) throw new HttpError(401, 'bad_credentials', 'Wrong email or password.');
      return { token: signToken(row.id, secret), user: toUser(row) };
    },

    async verify(token) {
      const id = readToken(token, secret);
      if (!id) return null;
      const hit = cache.get(id);
      if (hit && hit.until > Date.now()) return hit.user;
      cache.delete(id);
      const [row] = await db.query<UserRow>('SELECT id, email, name, role FROM users WHERE id = $1', [id]);
      if (!row) return null;
      if (cache.size >= USER_CACHE_MAX) cache.clear();
      cache.set(id, { user: toUser(row), until: Date.now() + USER_CACHE_MS });
      return toUser(row);
    },
  };
}
