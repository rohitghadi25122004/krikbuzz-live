import { Router } from 'express';
import { requireAuth } from '../services/middleware.ts';
import type { RouteFactory } from '../types.ts';

export const chatRoutes: RouteFactory = ({ auth, chat }) => {
  const router = Router();

  router.post('/matches/:id/chat', requireAuth(auth), async (req, res) => {
    res.status(201).json({ message: await chat.send(String(req.params.id), req.user!, req.body?.text) });
  });

  router.get('/matches/:id/chat', async (req, res) => {
    res.json({ messages: await chat.recent(String(req.params.id)) });
  });

  return router;
};
