import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { normalizeEmail } from '../services/auth.ts';
import { requireAuth } from '../services/middleware.ts';
import type { RouteFactory } from '../types.ts';

const MINUTE = 60_000;

const tooMany = (retryAfterMs: number): HttpError => new HttpError(429, 'rate_limited',
  'Too many attempts. Please wait and try again.', { 'Retry-After': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) });

export const authRoutes: RouteFactory = ({ auth, limiter }) => {
  const router = Router();
  /** ip+email -> when it may try again, after too many wrong passwords. */
  const lockedUntil = new Map<string, number>();

  const limit = async (key: string, max: number, windowMs: number): Promise<void> => {
    const { ok, retryAfterMs } = await limiter.hit(key, max, windowMs);
    if (!ok) throw tooMany(retryAfterMs);
  };
  const who = (ip: string | undefined, body: unknown): string => {
    const email = (body as { email?: unknown } | undefined)?.email;
    return `${ip}:${typeof email === 'string' ? normalizeEmail(email).slice(0, 254) : ''}`;
  };

  router.post('/auth/signup', async (req, res) => {
    await limit(`signup-ip:${req.ip}`, 200, MINUTE);
    await limit(`signup:${who(req.ip, req.body)}`, 10, MINUTE);
    res.status(201).json(await auth.signup(req.body ?? {}));
  });

  router.post('/auth/login', async (req, res) => {
    const key = who(req.ip, req.body);
    const wait = (lockedUntil.get(key) ?? 0) - Date.now();
    if (wait > 0) throw tooMany(wait);
    lockedUntil.delete(key);
    // Bounds a parallel burst, which would otherwise all be checked before the first failure is counted.
    await limit(`login-ip:${req.ip}`, 300, MINUTE);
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
