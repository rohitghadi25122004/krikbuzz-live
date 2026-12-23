import { Router } from 'express';
import { requireAuth } from '../services/middleware.ts';
import type { RouteFactory } from '../types.ts';

export const predictionsRoutes: RouteFactory = ({ auth, predictions }) => {
  const router = Router();

  router.post('/matches/:id/predictions', requireAuth(auth), async (req, res) => {
    res.status(201).json({ prediction: await predictions.create(String(req.params.id), req.user!.id, req.body) });
  });

  router.get('/matches/:id/predictions/me', requireAuth(auth), async (req, res) => {
    const id = String(req.params.id);
    const [mine, window] = await Promise.all([predictions.mine(id, req.user!.id), predictions.window(id)]);
    res.json({ predictions: mine, window });
  });

  router.get('/matches/:id/leaderboard', async (req, res) => {
    const limit = req.query.limit === undefined ? undefined : Number(req.query.limit);
    res.json({ leaderboard: await predictions.leaderboard(String(req.params.id), limit) });
  });

  return router;
};
