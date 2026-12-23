import type { Request, RequestHandler } from 'express';
import type { Role } from '../../../shared/protocol.ts';
import { HttpError } from '../errors.ts';
import type { Auth } from '../types.ts';

const bearer = (req: Request): string | null => /^Bearer +(\S+)$/i.exec(req.headers.authorization ?? '')?.[1] ?? null;

export function requireAuth(auth: Pick<Auth, 'verify'>): RequestHandler {
  return async (req, _res, next) => {
    const token = bearer(req);
    const user = token ? await auth.verify(token) : null;
    if (!user) throw new HttpError(401, 'unauthorized', 'Sign in to continue.', { 'WWW-Authenticate': 'Bearer' });
    req.user = user;
    next();
  };
}

/** Sets req.user when the token is good; a missing or stale token just means "guest". */
export function optionalAuth(auth: Pick<Auth, 'verify'>): RequestHandler {
  return async (req, _res, next) => {
    const token = bearer(req);
    const user = token ? await auth.verify(token) : null;
    if (user) req.user = user;
    next();
  };
}

/** Use after requireAuth. */
export function requireRole(role: Role): RequestHandler {
  return (req, _res, next) => {
    if (!req.user) throw new HttpError(401, 'unauthorized', 'Sign in to continue.', { 'WWW-Authenticate': 'Bearer' });
    if (req.user.role !== role) throw new HttpError(403, 'forbidden', 'You are not allowed to do that.');
    next();
  };
}
