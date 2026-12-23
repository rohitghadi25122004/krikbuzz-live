import { Router } from 'express';
import type { RouteFactory } from '../types.ts';

export const healthRoutes: RouteFactory = () => {
  const router = Router();
  router.get('/health', (_req, res) => { res.json({ status: 'ok' }); });
  return router;
};
