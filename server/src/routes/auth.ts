import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { normalizeEmail, validateSignup } from '../services/auth.ts';
import { clientKey } from '../services/client-ip.ts';
import { requireAuth } from '../services/middleware.ts';
import type { RouteFactory } from '../types.ts';

const MINUTE = 60_000;

const tooMany = (retryAfterMs: number): HttpError => new HttpError(429, 'rate_limited',
  'Too many attempts. Please wait and try again.', { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });

export const authRoutes: RouteFactory = ({ auth, limiter, moderator }) => {
  const router = Router();
  /** ip+email -> when it may try again, after too many wrong passwords. */
  const lockedUntil = new Map<string, number>();

  const limit = async (key: string, max: number, windowMs: number): Promise<void> => {
    const { ok, retryAfterMs } = await limiter.hit(key, max, windowMs);
    if (!ok) throw tooMany(retryAfterMs);
  };
  const who = (ip: string, body: unknown): string => {
    const email = (body as { email?: unknown } | undefined)?.email;
    return `${ip}:${typeof email === 'string' ? normalizeEmail(email).slice(0, 254) : ''}`;
  };

  router.post('/auth/signup', async (req, res) => {
    const ip = clientKey(req);
    await limit(`signup-ip:${ip}`, 100, MINUTE);
    await limit(`signup:${who(ip, req.body)}`, 10, MINUTE);
    const fields = validateSignup(req.body ?? {});
    // Names are often run together ("BadWord99"), which hides the words from the rules, so also check them apart.
    const apart = fields.name.replace(/(\p{Ll})(\p{Lu})/gu, '$1 $2').replace(/[\d_]+/g, ' ').trim();
    for (const text of new Set([fields.name, apart || fields.name])) {
      const { allowed } = await moderator.check(text);
      if (!allowed) throw new HttpError(422, 'blocked', 'Please choose a different name.');
    }
    res.status(201).json(await auth.signup(fields));
  });

  router.post('/auth/login', async (req, res) => {
    const ip = clientKey(req);
    const key = who(ip, req.body);
    const wait = (lockedUntil.get(key) ?? 0) - Date.now();
    if (wait > 0) throw tooMany(wait);
    lockedUntil.delete(key);
    // Bounds a parallel burst, which would otherwise all be checked before the first failure is counted.
    await limit(`login-ip:${ip}`, 100, MINUTE);
    await limit(`login:${key}`, 30, MINUTE);
    try {
      res.json(await auth.login(req.body ?? {}));
    } catch (err) {
      if (err instanceof HttpError && err.code === 'bad_credentials') {
        // The 10th failure within 5 minutes locks the pair; good logins never count.
        const fail = await limiter.hit(`login-fail:${key}`, 9, 5 * MINUTE);
        if (!fail.ok) {
          if (lockedUntil.size >= 10_000) lockedUntil.clear();
          lockedUntil.set(key, Date.now() + Math.max(1000, fail.retryAfterMs));
        }
      }
      throw err;
    }
  });

  router.get('/auth/me', requireAuth(auth), (req, res) => { res.json({ user: req.user }); });
  return router;
};
