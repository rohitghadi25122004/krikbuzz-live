import { BUCKETS, bucketFor, pointsFor } from '../../../shared/protocol.ts';
import type { Ball, Bucket, LeaderboardEntry, Prediction, PredictionWindow, ServerMessage } from '../../../shared/protocol.ts';
import { HttpError } from '../errors.ts';
import type { Bus, Db, MatchRow, Predictions, Queryable, Repo } from '../types.ts';

const LEADERBOARD_SIZE = 20;
const MAX_LEADERBOARD = 100;
const MAX_MINE = 200;

/** Where the match has got to, taken from its latest ball. */
interface Position { game: number; innings: number; over: number; inningsComplete: boolean; matchComplete: boolean }
interface OverKey { game: number; innings: number; over: number }
interface PredictionRow {
  id: number; match_id: string; game: number; innings: 1 | 2; over_no: number; bucket: Bucket;
  status: Prediction['status']; points: number | null; actual_runs: number | null; created_at: Date | string;
}

const COLUMNS = 'id, match_id, game, innings, over_no, bucket, status, points, actual_runs, created_at';

function toPrediction(r: PredictionRow): Prediction {
  return {
    id: r.id, matchId: r.match_id, game: r.game, innings: r.innings, over: r.over_no, bucket: r.bucket,
    status: r.status, points: r.points, actualRuns: r.actual_runs, createdAt: new Date(r.created_at).toISOString(),
  };
}

async function latestPosition(q: Queryable, matchId: string): Promise<Position | null> {
  const [row] = await q.query<Position>(
    `SELECT game, innings, over_no AS "over", innings_complete AS "inningsComplete",
            COALESCE((payload->>'matchComplete')::boolean, false) AS "matchComplete"
       FROM balls WHERE match_id = $1 ORDER BY seq DESC LIMIT 1`, [matchId]);
  return row ?? null;
}

/** The game a new prediction belongs to, or null when no more cricket will be played. */
function targetGame(match: Pick<MatchRow, 'loop' | 'current_game'>, last: Position | null): number | null {
  if (!last) return match.current_game;
  if (!last.matchComplete) return last.game;
  return match.loop ? last.game + 1 : null;
}

function validate(body: unknown, overs: number): { innings: number; over: number; bucket: Bucket } {
  const { innings, over, bucket } = (body ?? {}) as Record<string, unknown>;
  if (innings !== 1 && innings !== 2) throw new HttpError(400, 'bad_request', 'innings must be 1 or 2');
  if (typeof over !== 'number' || !Number.isInteger(over) || over < 1 || over > overs) {
    throw new HttpError(400, 'bad_request', `over must be a whole number from 1 to ${overs}`);
  }
  if (!BUCKETS.includes(bucket as Bucket)) throw new HttpError(400, 'bad_request', `bucket must be one of ${BUCKETS.join(', ')}`);
  return { innings, over, bucket: bucket as Bucket };
}

/** Scores every pending prediction for one over. Returns how many changed. */
async function scoreOver(q: Queryable, matchId: string, o: OverKey, runs: number): Promise<number> {
  const rows = await q.query(
    `UPDATE predictions SET status = 'scored', actual_runs = $5::int,
            points = CASE bucket WHEN '0-5' THEN $6::int WHEN '6-10' THEN $7::int ELSE $8::int END
      WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4 AND status = 'pending' RETURNING id`,
    [matchId, o.game, o.innings, o.over, runs, ...BUCKETS.map((b) => pointsFor(b, runs))]);
  return rows.length;
}

function alreadyPast(o: OverKey, last: Position): boolean {
  if (o.game !== last.game) return o.game < last.game;
  if (last.matchComplete || o.innings < last.innings) return true;
  return o.innings === last.innings && last.inningsComplete;
}

/** Settles everything still pending from stored balls: overs that finished score, overs that never happened are void. */
async function settleFromStored(q: Queryable, matchId: string, last: Position): Promise<number> {
  const open = await q.query<OverKey>(
    `SELECT DISTINCT game, innings, over_no AS "over" FROM predictions
      WHERE match_id = $1 AND status = 'pending' AND game <= $2`, [matchId, last.game]);
  let changed = 0;
  for (const o of open) {
    const key = [matchId, o.game, o.innings, o.over];
    const [end] = await q.query<{ runs: number }>(
      `SELECT (payload->>'overRuns')::int AS runs FROM balls
        WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4 AND (over_complete OR innings_complete)
        ORDER BY seq DESC LIMIT 1`, key);
    if (end) changed += await scoreOver(q, matchId, o, end.runs);
    else if (alreadyPast(o, last)) {
      changed += (await q.query(
        `UPDATE predictions SET status = 'void'
          WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no = $4 AND status = 'pending' RETURNING id`, key)).length;
    }
  }
  return changed;
}

export function createPredictions({ db, repo, bus }: { db: Db; repo: Repo; bus: Bus }): Predictions {
  async function requireMatch(matchId: string): Promise<MatchRow> {
    const match = await repo.getMatch(matchId);
    if (!match) throw new HttpError(404, 'not_found', 'Match not found');
    return match;
  }

  // Points are already saved by the time we publish, so a broken bus must not look like a failed settlement.
  async function publish(matchId: string, msg: ServerMessage): Promise<void> {
    try { await bus.publish(matchId, msg); } catch (err) { console.error('predictions: publish failed', err); }
  }

  async function topEntries(matchId: string, limit: number): Promise<LeaderboardEntry[]> {
    // Ties go to whoever reached the total first: the position of their last over that earned points.
    const rows = await db.query<Omit<LeaderboardEntry, 'rank'>>(
      `SELECT u.id AS "userId", u.name, COALESCE(SUM(p.points), 0)::int AS points,
              COUNT(*) FILTER (WHERE p.points = 10)::int AS exact, COUNT(*)::int AS predictions
         FROM predictions p JOIN users u ON u.id = p.user_id
        WHERE p.match_id = $1 AND p.status <> 'void'
        GROUP BY u.id, u.name
        ORDER BY points DESC, exact DESC,
                 MAX(p.game * 1000 + p.innings * 100 + p.over_no) FILTER (WHERE p.points > 0) ASC NULLS LAST, MIN(p.id)
        LIMIT $2`, [matchId, limit]);
    return rows.map((r, i) => ({ rank: i + 1, ...r }));
  }

  async function publishLeaderboard(matchId: string): Promise<void> {
    await publish(matchId, { type: 'leaderboard', matchId, entries: await topEntries(matchId, LEADERBOARD_SIZE) });
  }

  return {
    async create(matchId, userId, body) {
      const row = await db.tx(async (q) => {
        // Storing a ball locks this same row, so no ball can start the over between our check and our insert.
        const [match] = await q.query<Pick<MatchRow, 'overs' | 'loop' | 'current_game'>>(
          'SELECT overs, loop, current_game FROM matches WHERE id = $1 FOR SHARE', [matchId]);
        if (!match) throw new HttpError(404, 'not_found', 'Match not found');
        const { innings, over, bucket } = validate(body, match.overs);
        const game = targetGame(match, await latestPosition(q, matchId));
        if (game === null) throw new HttpError(409, 'over_locked', 'This match is over');
        const [started] = await q.query(
          `SELECT 1 AS x FROM balls WHERE match_id = $1 AND game = $2
              AND (innings > $3 OR (innings = $3 AND (over_no >= $4 OR innings_complete))) LIMIT 1`,
          [matchId, game, innings, over]);
        if (started) throw new HttpError(409, 'over_locked', 'That over has already started');
        const [created] = await q.query<PredictionRow>(
          `INSERT INTO predictions (match_id, user_id, game, innings, over_no, bucket) VALUES ($1, $2, $3, $4, $5, $6)
           ON CONFLICT (match_id, user_id, game, innings, over_no) DO NOTHING RETURNING ${COLUMNS}`,
          [matchId, userId, game, innings, over, bucket]);
        if (!created) throw new HttpError(409, 'already_predicted', 'You have already predicted this over');
        return created;
      });
      return toPrediction(row);
    },

    async mine(matchId, userId) {
      await requireMatch(matchId);
      const rows = await db.query<PredictionRow>(
        `SELECT ${COLUMNS} FROM predictions WHERE match_id = $1 AND user_id = $2 ORDER BY id DESC LIMIT ${MAX_MINE}`, [matchId, userId]);
      return rows.map(toPrediction);
    },

    async leaderboard(matchId, limit = LEADERBOARD_SIZE) {
      await requireMatch(matchId);
      return topEntries(matchId, Math.min(Math.max(Math.trunc(limit) || LEADERBOARD_SIZE, 1), MAX_LEADERBOARD));
    },

    async window(matchId): Promise<PredictionWindow | null> {
      const match = await requireMatch(matchId);
      const last = await latestPosition(db, matchId);
      const game = targetGame(match, last);
      if (game === null) return null;
      if (!last || last.matchComplete) return { game, innings: 1, over: 1 };
      if (!last.inningsComplete && last.over < match.overs) return { game, innings: last.innings as 1 | 2, over: last.over + 1 };
      return last.innings === 1 ? { game, innings: 2, over: 1 } : null;
    },

    async onBall(ball: Ball) {
      if (!ball.overComplete && !ball.inningsComplete) return;
      const { matchId, game, innings, over, overRuns } = ball;
      const changed = await db.tx(async (q) => {
        let n = await scoreOver(q, matchId, ball, overRuns);
        if (ball.inningsComplete) {
          n += (await q.query(
            `UPDATE predictions SET status = 'void'
              WHERE match_id = $1 AND game = $2 AND innings = $3 AND over_no > $4 AND status = 'pending' RETURNING id`,
            [matchId, game, innings, over])).length;
        }
        // Goes through stored balls so an over whose settlement was missed still scores instead of being voided.
        if (ball.matchComplete) n += await settleFromStored(q, matchId, ball);
        return n;
      });
      await publish(matchId, { type: 'over_result', matchId, game, innings, over, runs: overRuns, bucket: bucketFor(overRuns) });
      if (changed > 0) await publishLeaderboard(matchId);
    },

    async recover(matchId) {
      const changed = await db.tx(async (q) => {
        const last = await latestPosition(q, matchId);
        return last ? settleFromStored(q, matchId, last) : 0;
      });
      if (changed > 0) await publishLeaderboard(matchId);
    },
  };
}
