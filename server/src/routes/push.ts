import { Router } from 'express';
import { requireAuth } from '../services/middleware.ts';
import type { RouteFactory } from '../types.ts';

export const pushRoutes: RouteFactory = ({ auth, push }) => {
  const router = Router();

  router.get('/push/key', (_req, res) => {
    res.json({ publicKey: push.publicKey });
  });

  router.post('/matches/:id/push', requireAuth(auth), async (req, res) => {
    await push.subscribe(String(req.params.id), req.user!.id, req.body?.subscription);
    res.status(201).json({ ok: true });
  });

  router.delete('/matches/:id/push', requireAuth(auth), async (req, res) => {
    await push.unsubscribe(req.user!.id, req.body?.endpoint);
    res.json({ ok: true });
  });

  return router;
};
