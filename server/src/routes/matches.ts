import { Router } from 'express';
import { HttpError } from '../errors.ts';
import type { MatchRow, RouteFactory } from '../types.ts';

const notFound = (): HttpError => new HttpError(404, 'match_not_found', 'No such match.');

function parseSince(raw: unknown): number {
  if (raw === undefined) return 0;
  // The upper bound is what the INTEGER column can hold.
  if (typeof raw !== 'string' || !/^\d{1,10}$/.test(raw) || Number(raw) > 2_147_483_647) {
    throw new HttpError(400, 'invalid_since', '`since` must be a whole number, 0 or more.');
  }
  return Number(raw);
}

export const matchesRoutes: RouteFactory = ({ repo }) => {
  const router = Router();
  const known = async (id: string): Promise<MatchRow> => {
    const match = await repo.getMatch(id);
    if (!match) throw notFound();
    return match;
  };

  router.get('/matches', async (_req, res) => { res.json({ matches: await repo.listMatches() }); });

  router.get('/matches/:id', async (req, res) => {
    const [matches, state] = await Promise.all([repo.listMatches(), repo.getState(req.params.id)]);
    const match = matches.find((m) => m.id === req.params.id);
    if (!match || !state) throw notFound();
    res.json({ match, state });
  });

  router.get('/matches/:id/balls', async (req, res) => {
    const since = parseSince(req.query.since);
    await known(req.params.id);
    res.json({ balls: await repo.ballsSince(req.params.id, since) });
  });

  router.get('/matches/:id/summaries', async (req, res) => {
    await known(req.params.id);
    res.json({ summaries: await repo.getSummaries(req.params.id) });
  });
  return router;
};
