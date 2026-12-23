import { once } from 'node:events';
import { Router } from 'express';
import type { Response } from 'express';
import type { Ball } from '../../../shared/protocol.ts';
import { HttpError } from '../errors.ts';
import { clientKey } from '../services/client-ip.ts';
import type { MatchRow, RouteFactory } from '../types.ts';

/** Balls read, and held in memory, at a time. */
const PAGE = 500;
const MINUTE = 60_000;
const READS_PER_MINUTE = 300;
/** Reads of a page or more are the expensive ones. 150 still lets 50 clients behind one address each read three times. */
const LONG_READS_PER_MINUTE = 150;
/** A download may wait this long in total for a slow client, plus PAGE_MS for every page it has taken. */
const STALL_MS = 30_000;
const PAGE_MS = 2000;

const notFound = (): HttpError => new HttpError(404, 'match_not_found', 'No such match.');

function parseSince(raw: unknown): number {
  if (raw === undefined) return 0;
  // The upper bound is what the INTEGER column can hold.
  if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw) || Number(raw) > 2_147_483_647) {
    throw new HttpError(400, 'invalid_since', '`since` must be a whole number, 0 or more.');
  }
  return Number(raw);
}

/** Waits until the client has taken what was written. Returns the wait left over; 0 = it is gone or too slow. */
async function drained(res: Response, patience: number): Promise<number> {
  const started = performance.now();
  const gaveUp = AbortSignal.timeout(Math.ceil(patience));
  const closed = new AbortController();
  const onClose = () => closed.abort();
  res.once('close', onClose);
  try {
    if (!res.destroyed) await once(res, 'drain', { signal: AbortSignal.any([gaveUp, closed.signal]) });
    return res.destroyed ? 0 : Math.max(0, patience - (performance.now() - started));
  } catch {
    return 0;
  } finally {
    res.off('close', onClose);
  }
}

/** Sends {"balls":[...]} without ever holding more than one page. */
async function streamBalls(res: Response, first: Ball[], readAfter: (seq: number) => Promise<Ball[]>): Promise<void> {
  const text = (balls: Ball[]) => balls.map((b) => JSON.stringify(b)).join(',');
  let patience = STALL_MS;
  let page = first;
  res.type('json');
  let flowing = res.write(`{"balls":[${text(page)}`);
  while (page.length === PAGE) {
    if (!flowing) patience = await drained(res, patience);
    if (patience === 0 || res.destroyed) { res.destroy(); return; }
    patience += PAGE_MS;
    page = await readAfter(page.at(-1)!.seq);
    if (page.length > 0) flowing = res.write(`,${text(page)}`);
  }
  res.end(']}');
}

export const matchesRoutes: RouteFactory = ({ repo, limiter }) => {
  const router = Router();
  const known = async (id: string): Promise<MatchRow> => {
    const match = await repo.getMatch(id);
    if (!match) throw notFound();
    return match;
  };

  const limit = async (key: string, perMinute: number): Promise<void> => {
    const { ok, retryAfterMs } = await limiter.hit(key, perMinute, MINUTE);
    if (ok) return;
    const seconds = Math.ceil(retryAfterMs / 1000);
    throw new HttpError(429, 'rate_limited', `Too many requests. Try again in ${seconds}s.`, { 'Retry-After': String(seconds) });
  };

  router.get('/matches', async (_req, res) => { res.json({ matches: await repo.listMatches() }); });

  router.get('/matches/:id', async (req, res) => {
    const [matches, state] = await Promise.all([repo.listMatches(), repo.getState(req.params.id)]);
    const match = matches.find((m) => m.id === req.params.id);
    if (!match || !state) throw notFound();
    res.json({ match, state });
  });

  router.get('/matches/:id/balls', async (req, res) => {
    const { id } = req.params;
    const since = parseSince(req.query.since);
    await limit(`balls:${clientKey(req)}`, READS_PER_MINUTE);
    await known(id);
    const readAfter = (seq: number) => repo.ballsSince(id, seq, PAGE);
    const first = await readAfter(since);
    if (first.length < PAGE) { res.json({ balls: first }); return; }
    await limit(`balls-long:${clientKey(req)}`, LONG_READS_PER_MINUTE);
    try {
      await streamBalls(res, first, readAfter);
    } catch (err) {
      console.error(`[http] sending the balls of ${id} failed:`, err);
      // The status is already out, so cutting the connection is the only way to say the list is not complete.
      res.destroy();
    }
  });

  router.get('/matches/:id/summaries', async (req, res) => {
    await known(req.params.id);
    res.json({ summaries: await repo.getSummaries(req.params.id) });
  });
  return router;
};
