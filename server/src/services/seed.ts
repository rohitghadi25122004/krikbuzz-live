import type { Team } from '../../../shared/protocol.ts';
import { DEMO_TEAMS, FINAL_TEAMS } from '../engine/teams.ts';
import type { Config, Db } from '../types.ts';

export async function seedMatches(db: Db, config: Pick<Config, 'oversPerInnings' | 'ballIntervalMs'>): Promise<void> {
  const seeds: { id: string; title: string; status: string; loop: boolean; teams: [Team, Team] }[] = [
    { id: 'demo', title: `${DEMO_TEAMS[0].name} vs ${DEMO_TEAMS[1].name}`, status: 'live', loop: true, teams: DEMO_TEAMS },
    { id: 'final', title: `Final: ${FINAL_TEAMS[0].name} vs ${FINAL_TEAMS[1].name}`, status: 'scheduled', loop: false, teams: FINAL_TEAMS },
  ];
  for (const m of seeds) {
    // Settings may change until the first ball; after that the stored match is the truth.
    await db.query(
      `INSERT INTO matches (id, title, status, loop, overs, teams, interval_ms) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7)
       ON CONFLICT (id) DO UPDATE SET title = EXCLUDED.title, overs = EXCLUDED.overs, teams = EXCLUDED.teams,
         interval_ms = EXCLUDED.interval_ms WHERE matches.last_seq = 0`,
      [m.id, m.title, m.status, m.loop, config.oversPerInnings, JSON.stringify(m.teams), config.ballIntervalMs]);
  }
}
