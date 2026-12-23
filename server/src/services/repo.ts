import type { Ball, InningsSummary, MatchSummary } from '../../../shared/protocol.ts';
import { initialState, reduceBalls } from '../../../shared/scoring.ts';
import type { Db, MatchRow, Repo } from '../types.ts';

const MATCH_COLUMNS = 'm.id, m.title, m.status, m.loop, m.overs, m.teams, m.current_game, m.last_seq, m.interval_ms';

interface BallRow { payload: Ball; commentary: string | null; commentary_source: 'ai' | 'template' | null }
/** Commentary arrives after the ball is stored, so its columns win over the payload. */
const toBall = (r: BallRow): Ball => ({ ...r.payload, commentary: r.commentary, commentarySource: r.commentary_source });

export function createRepo(db: Db): Repo {
  const repo: Repo = {
    async getMatch(id) {
      const rows = await db.query<MatchRow>(`SELECT ${MATCH_COLUMNS} FROM matches m WHERE m.id = $1`, [id]);
      return rows[0] ?? null;
    },

    async listMatches() {
      const rows = await db.query<MatchRow & { last: Ball | null }>(
        `SELECT ${MATCH_COLUMNS}, b.payload AS last FROM matches m
         LEFT JOIN balls b ON b.match_id = m.id AND b.seq = m.last_seq AND b.game = m.current_game
         ORDER BY m.created_at, m.id`);
      return rows.map((m): MatchSummary => ({
        id: m.id, title: m.title, status: m.status, loop: m.loop, teams: m.teams, oversPerInnings: m.overs,
        game: m.current_game, lastSeq: m.last_seq,
        score: m.last?.score ?? null, battingTeam: m.last?.battingTeam ?? null, innings: m.last?.innings ?? 1,
        target: m.last?.target ?? null, result: m.last?.result ?? null,
      }));
    },

    async ballsSince(matchId, since, limit) {
      // LIMIT NULL means no limit.
      const rows = await db.query<BallRow>(
        'SELECT payload, commentary, commentary_source FROM balls WHERE match_id = $1 AND seq > $2 ORDER BY seq LIMIT $3::int',
        [matchId, since, limit ?? null]);
      return rows.map(toBall);
    },

    async ballsOfGame(matchId, game) {
      const rows = await db.query<BallRow>(
        'SELECT payload, commentary, commentary_source FROM balls WHERE match_id = $1 AND game = $2 ORDER BY seq',
        [matchId, game]);
      return rows.map(toBall);
    },

    async getState(matchId) {
      const m = await repo.getMatch(matchId);
      if (!m) return null;
      const balls = await repo.ballsOfGame(matchId, m.current_game);
      return reduceBalls(matchId, m.teams, m.overs, balls)
        ?? initialState(matchId, m.current_game, m.teams, m.overs, m.last_seq);
    },

    async appendBall(ball) {
      await db.tx(async (q) => {
        const [m] = await q.query<{ last_seq: number }>('SELECT last_seq FROM matches WHERE id = $1 FOR UPDATE', [ball.matchId]);
        if (!m) throw new Error(`appendBall: unknown match ${ball.matchId}`);
        if (ball.seq !== m.last_seq + 1) {
          throw new Error(`appendBall: ${ball.matchId} expected seq ${m.last_seq + 1}, got ${ball.seq}`);
        }
        await q.query(
          `INSERT INTO balls (match_id, seq, game, innings, over_no, ball_no, legal, runs, over_complete,
             innings_complete, payload, commentary, commentary_source)
           VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11::jsonb, $12, $13)`,
          [ball.matchId, ball.seq, ball.game, ball.innings, ball.over, ball.ball, ball.legal, ball.runs, ball.overComplete,
            ball.inningsComplete, JSON.stringify(ball), ball.commentary, ball.commentarySource]);
        await q.query('UPDATE matches SET last_seq = $2, current_game = $3 WHERE id = $1', [ball.matchId, ball.seq, ball.game]);
      });
    },

    async setCommentary(matchId, seq, text, source) {
      await db.query('UPDATE balls SET commentary = $3, commentary_source = $4 WHERE match_id = $1 AND seq = $2',
        [matchId, seq, text, source]);
    },

    async setMatch(id, patch) {
      await db.query(
        'UPDATE matches SET status = COALESCE($2::text, status), interval_ms = COALESCE($3::int, interval_ms) WHERE id = $1',
        [id, patch.status ?? null, patch.interval_ms ?? null]);
    },

    async saveSummary(s) {
      await db.query(
        `INSERT INTO innings_summaries (match_id, game, innings, payload) VALUES ($1, $2, $3, $4::jsonb)
         ON CONFLICT (match_id, game, innings) DO UPDATE SET payload = EXCLUDED.payload`,
        [s.matchId, s.game, s.innings, JSON.stringify(s)]);
    },

    async getSummaries(matchId) {
      const rows = await db.query<{ payload: InningsSummary }>(
        `SELECT payload FROM innings_summaries WHERE match_id = $1 AND game = (
           SELECT max(s.game) FROM innings_summaries s JOIN matches m ON m.id = s.match_id
           WHERE s.match_id = $1 AND s.game >= m.current_game - 1)
         ORDER BY innings`, [matchId]);
      return rows.map((r) => r.payload);
    },

    async prune(matchId, keepGames) {
      await db.tx(async (q) => {
        const old = 'match_id = $1 AND game < (SELECT current_game FROM matches WHERE id = $1) - $2::int';
        await q.query(`DELETE FROM balls WHERE ${old}`, [matchId, keepGames]);
        await q.query(`DELETE FROM innings_summaries WHERE ${old}`, [matchId, keepGames]);
        await q.query(`DELETE FROM predictions WHERE status = 'pending' AND ${old}`, [matchId, keepGames]);
      });
    },
  };
  return repo;
}
