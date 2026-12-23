import { Router } from 'express';
import { HttpError } from '../errors.ts';
import { requireAuth, requireRole } from '../services/middleware.ts';
import type { RouteFactory, SimulateOptions } from '../types.ts';

const ACTIONS = ['start', 'pause', 'resume'] as const;
const NEXT = ['wicket', 'four', 'six'] as const;
const MIN_INTERVAL_MS = 100;
const MAX_INTERVAL_MS = 3000;

const bad = (message: string) => new HttpError(400, 'bad_request', message);

function oneOf<T extends string>(name: string, value: unknown, allowed: readonly T[]): T {
  if (!allowed.includes(value as T)) throw bad(`${name} must be one of ${allowed.join(', ')}`);
  return value as T;
}

export function parseSimulateOptions(body: unknown): SimulateOptions {
  if (body === undefined) return {};
  if (typeof body !== 'object' || body === null || Array.isArray(body)) throw bad('The body must be a JSON object');
  const { action, intervalMs, next } = body as Record<string, unknown>;
  const opts: SimulateOptions = {};
  if (action !== undefined) opts.action = oneOf('action', action, ACTIONS);
  if (next !== undefined) opts.next = oneOf('next', next, NEXT);
  if (intervalMs !== undefined) {
    if (!Number.isInteger(intervalMs) || (intervalMs as number) < MIN_INTERVAL_MS || (intervalMs as number) > MAX_INTERVAL_MS) {
      throw bad(`intervalMs must be a whole number from ${MIN_INTERVAL_MS} to ${MAX_INTERVAL_MS}`);
    }
    opts.intervalMs = intervalMs as number;
  }
  return opts;
}

export const simulateRoutes: RouteFactory = (ctx) => {
  const router = Router();
  router.post('/matches/:id/simulate', requireAuth(ctx.auth), requireRole('admin'), async (req, res) => {
    res.json(await ctx.runner.simulate(String(req.params.id), parseSimulateOptions(req.body)));
  });
  return router;
};
