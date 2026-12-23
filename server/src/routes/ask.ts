import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { clientKey } from '../services/client-ip.ts';
import { optionalAuth } from '../services/middleware.ts';
import type { RouteFactory } from '../types.ts';

const LIMIT = 10;
const WINDOW_MS = 60_000;

export const askRoutes: RouteFactory = ({ auth, asker, limiter, repo }) => {
  const router = Router();

  router.post('/matches/:id/ask', optionalAuth(auth), async (req, res) => {
    const matchId = String(req.params.id);
    if (!(await repo.getMatch(matchId))) throw new HttpError(404, 'not_found', 'Match not found');
    const question: unknown = req.body?.question;
    if (typeof question !== 'string' || !question.trim() || [...question.trim()].length > 300) {
      throw new HttpError(400, 'bad_request', 'question must be text of 1 to 300 characters');
    }
    const rate = await limiter.hit(`ask:${req.user ? `user:${req.user.id}` : clientKey(req)}`, LIMIT, WINDOW_MS);
    if (!rate.ok) {
      const seconds = Math.max(1, Math.ceil(rate.retryAfterMs / 1000));
      // The web panel reads its countdown from "try again in Ns".
      throw new HttpError(429, 'rate_limited', `Too many questions, try again in ${seconds}s`, { 'Retry-After': String(seconds) });
    }
    res.json(await asker.ask(matchId, question));
  });

  return router;
};
