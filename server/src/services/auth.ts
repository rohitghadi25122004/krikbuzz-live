import { createHmac, randomBytes, randomUUID, scrypt, timingSafeEqual } from 'node:crypto';
import type { User } from '../../../shared/protocol.ts';
import { HttpError } from '../errors.ts';
import type { Auth, Config, Db } from '../types.ts';

const TOKEN_TTL_S = 7 * 24 * 3600;
const USER_CACHE_MS = 30_000;
const USER_CACHE_MAX = 10_000;
const SCRYPT = { N: 16384, r: 8, p: 5 };
/** Each hash is ~0.2 s of CPU. Two at once leave room for the match itself on a small server. */
const HASHES_AT_ONCE = 2;
/** Room for a crowd signing up together (100 a minute from one address), about 10 s of work. */
const HASHES_WAITING = 120;

interface UserRow extends User { password_hash: string }

export const normalizeEmail = (email: string): string => email.trim().toLowerCase();

/** Runs at most `max` jobs at once, keeps up to `maxWaiting` more in order, and refuses the rest with a 503. */
export function createGate(max: number, maxWaiting: number): <T>(job: () => Promise<T>) => Promise<T> {
  let running = 0;
  const waiting: (() => void)[] = [];
  return async (job) => {
    if (running < max) running++;
    else if (waiting.length < maxWaiting) await new Promise<void>((start) => { waiting.push(start); });
    else throw new HttpError(503, 'busy', 'The server is busy. Please try again in a moment.', { 'Retry-After': '10' });
    try {
      return await job();
    } finally {
      // The slot goes straight to the next in line, so `running` stays the same.
      const next = waiting.shift();
      if (next) next(); else running--;
    }
  };
}
const hashGate = createGate(HASHES_AT_ONCE, HASHES_WAITING);

function derive(password: string, salt: Buffer, params: { N: number; r: number; p: number }): Promise<Buffer> {
  return hashGate(() => new Promise((resolve, reject) => {
    scrypt(password.normalize('NFKC'), salt, 32, params, (err, key) => (err ? reject(err) : resolve(key)));
  }));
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

/** Changes with the password, so a new password ends every session opened with the old one. */
const passwordStamp = (passwordHash: string, secret: string): string =>
  signature(`password:${passwordHash}`, secret).subarray(0, 12).toString('base64url');

export function signToken(userId: string, passwordHash: string, secret: string, nowMs = Date.now()): string {
  const iat = Math.floor(nowMs / 1000);
  const data = `${encode({ alg: 'HS256', typ: 'JWT' })}.${encode({ sub: userId, pwd: passwordStamp(passwordHash, secret), iat, exp: iat + TOKEN_TTL_S })}`;
  return `${data}.${signature(data, secret).toString('base64url')}`;
}

/** The claims, or null when the token is malformed, forged or expired. verify() still has to compare `pwd`. */
export function readToken(token: string, secret: string, nowMs = Date.now()): { sub: string; pwd: string } | null {
  const parts = token.split('.');
  if (parts.length !== 3) return null;
  const [head, body, sig] = parts as [string, string, string];
  const expected = signature(`${head}.${body}`, secret);
  const given = Buffer.from(sig, 'base64url');
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return null;
  try {
    const header = JSON.parse(Buffer.from(head, 'base64url').toString()) as { alg?: unknown };
    const claims = JSON.parse(Buffer.from(body, 'base64url').toString()) as { sub?: unknown; pwd?: unknown; exp?: unknown };
    const { sub, pwd, exp } = claims;
    if (header.alg !== 'HS256' || typeof sub !== 'string' || typeof pwd !== 'string' || typeof exp !== 'number') return null;
    return exp * 1000 > nowMs ? { sub, pwd } : null;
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
  // The config names the only admin, so whoever it named before goes back to being a fan.
  await db.query("UPDATE users SET role = 'fan' WHERE role = 'admin' AND email <> $1", [email]);
  const [existing] = await db.query<UserRow>('SELECT * FROM users WHERE email = $1', [email]);
  if (existing?.role === 'admin' && await verifyPassword(password, existing.password_hash)) return;
  // A stranger may have registered this email first: the new hash ends their session, and their name goes too.
  await db.query(
    `INSERT INTO users (id, email, name, password_hash, role) VALUES ($1, $2, 'Admin', $3, 'admin')
     ON CONFLICT (email) DO UPDATE SET password_hash = EXCLUDED.password_hash, name = EXCLUDED.name, role = 'admin'`,
    [randomUUID(), email, await hashPassword(password)]);
}

export const isPasswordLength = (password: string): boolean => password.length >= 8 && password.length <= 128;

const invalid = (message: string): HttpError => new HttpError(400, 'invalid_input', message);

const LEET: Record<string, string> = { 0: 'o', 1: 'i', 3: 'e', 4: 'a', 5: 's', '@': 'a', $: 's', '!': 'i' };
/** Names that would pass for the people running the site. */
function isReserved(name: string): boolean {
  const plain = name.normalize('NFKD').replace(/\p{M}/gu, '').toLowerCase().replace(/[01345@$!]/g, (c) => LEET[c]!);
  const joined = plain.replace(/[^\p{L}]/gu, '');
  // Word starts, not any position: "Padmini" is a real name.
  return plain.split(/[^\p{L}]+/u).some((word) => /^(?:admin|moderator)/.test(word))
    || /^admin|moderator|krikbuzz|^(?:mods?|support|system|official|staff)$/.test(joined);
}

/** The cleaned signup fields, or a 400. */
export function validateSignup(body: { email?: unknown; password?: unknown; name?: unknown }): { email: string; password: string; name: string } {
  const { email: emailRaw, password, name: nameRaw } = body;
  if (typeof emailRaw !== 'string' || typeof password !== 'string' || typeof nameRaw !== 'string') {
    throw invalid('Name, email and password are required.');
  }
  const email = normalizeEmail(emailRaw);
  const name = nameRaw.replace(/[\p{Cc}\p{Cf}]/gu, '').replace(/\s+/g, ' ').trim();
  if (email.length > 254 || /[\p{Cc}\p{Cf}\p{Cs}]/u.test(email) || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) throw invalid('Enter a valid email address.');
  if (!isPasswordLength(password)) throw invalid('Password must be 8 to 128 characters.');
  if (name.length < 1 || name.length > 40) throw invalid('Name must be 1 to 40 characters.');
  // Cyrillic and Greek have letters that look Latin, so a mix can imitate any name.
  if (/\p{Script=Latin}/u.test(name) && /[\p{Script=Cyrillic}\p{Script=Greek}]/u.test(name)) {
    throw invalid('Please write your name in one alphabet.');
  }
  if (isReserved(name)) throw invalid('That name is reserved. Please pick another.');
  return { email, password, name };
}

const toUser = (r: User): User => ({ id: r.id, email: r.email, name: r.name, role: r.role });

export async function createAuth({ db, config }: {
  db: Db; config: Pick<Config, 'jwtSecret' | 'adminEmail' | 'adminPassword'>;
}): Promise<Auth> {
  const secret = config.jwtSecret ?? await loadSecret(db);
  if (config.adminEmail && config.adminPassword) await seedAdmin(db, config.adminEmail, config.adminPassword);
  // Checked when the email is unknown, so that answer takes as long as a wrong password.
  const decoyHash = await hashPassword(randomUUID());
  const cache = new Map<string, { user: User; pwd: string; until: number }>();

  return {
    async signup(body) {
      const { email, password, name } = validateSignup(body);
      const passwordHash = await hashPassword(password);
      const user: User = { id: randomUUID(), email, name, role: 'fan' };
      const created = await db.query(
        `INSERT INTO users (id, email, name, password_hash) VALUES ($1, $2, $3, $4)
         ON CONFLICT (email) DO NOTHING RETURNING id`,
        [user.id, email, name, passwordHash]);
      if (created.length === 0) throw new HttpError(409, 'email_taken', 'That email is already registered.');
      return { token: signToken(user.id, passwordHash, secret), user };
    },

    async login(body) {
      const { email, password } = body;
      if (typeof email !== 'string' || typeof password !== 'string' || !email || !password) {
        throw invalid('Email and password are required.');
      }
      const [row] = await db.query<UserRow>('SELECT * FROM users WHERE email = $1', [normalizeEmail(email)]);
      const matches = await verifyPassword(password, row?.password_hash ?? decoyHash);
      if (!row || !matches) throw new HttpError(401, 'bad_credentials', 'Wrong email or password.');
      return { token: signToken(row.id, row.password_hash, secret), user: toUser(row) };
    },

    async verify(token) {
      const claims = readToken(token, secret);
      if (!claims) return null;
      let known = cache.get(claims.sub);
      if (!known || known.until <= Date.now()) {
        cache.delete(claims.sub);
        const [row] = await db.query<UserRow>('SELECT * FROM users WHERE id = $1', [claims.sub]);
        if (!row) return null;
        if (cache.size >= USER_CACHE_MAX) cache.clear();
        known = { user: toUser(row), pwd: passwordStamp(row.password_hash, secret), until: Date.now() + USER_CACHE_MS };
        cache.set(claims.sub, known);
      }
      // Both sides are covered by our signature, so there is nothing to learn from the timing.
      return known.pwd === claims.pwd ? known.user : null;
    },
  };
}
