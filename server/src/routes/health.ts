import { Router } from 'express';
import type { RouteFactory } from '../types.ts';

const STALE_MS = 30_000;
/** Extra time for the first ball after a start. */
const BOOT_MS = 30_000;
const RECHECK_MS = 5000;

/** 503 tells the host to restart this server, so it must mean that the demo match has really stopped. */
export const healthRoutes: RouteFactory = ({ bus, config, repo }) => {
  const router = Router();
  let lastSeq = 0;
  let freshUntil = Date.now() + BOOT_MS + STALE_MS;
  let checkedAt = 0;
  const seen = (seq: number): void => { lastSeq = seq; freshUntil = Date.now() + STALE_MS; };
  bus.subscribe((matchId, msg) => { if (matchId === 'demo' && msg.type === 'ball') seen(msg.seq); });

  router.get('/health', async (_req, res) => {
    if (config.autoStart && Date.now() > freshUntil && Date.now() - checkedAt > RECHECK_MS) {
      checkedAt = Date.now();
      // The bus can be down while another instance bowls on; restarting this one would not help then.
      const demo = await repo.getMatch('demo').catch(() => null);
      if (demo && demo.last_seq > lastSeq) seen(demo.last_seq);
    }
    const ok = !config.autoStart || Date.now() <= freshUntil;
    res.status(ok ? 200 : 503).json({ status: ok ? 'ok' : 'degraded' });
  });
  return router;
};
