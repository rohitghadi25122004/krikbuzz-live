import type { Ball, ExtraType, MatchState, Team, WicketKind } from '../../shared/protocol.ts';
import { applyBall, initialState } from '../../shared/scoring.ts';
import type { Llm, MatchRow, Repo } from '../../server/src/types.ts';

const team = (name: string, short: string, players: string[]): Team => ({ name, short, players, bowlers: players.slice(6) });
export const HAWKS = team('Harbour Hawks', 'HAW', ['Arjun Rao', 'Dev Rao', 'Imran Dickson', 'Kabir Menon', 'Nikhil Shetty', 'Omar Farooqi', 'Pavan Iyer', 'Qadir Bashir', 'Rohan Tilak', 'Samir Ghosh', 'Tariq Lodhi']);
export const RHINOS = team('River Rhinos', 'RHI', ['Uday Bansal', 'Varun Kaul', 'Wasim Naqvi', 'Yusuf Merchant', 'Zubin Contractor', 'Ajay Phadke', 'Bilal Sait', 'Chetan Vora', 'Daniel Fonseca', 'Eshan Goel', 'Farid Mirza']);
export const TEAMS: [Team, Team] = [HAWKS, RHINOS];

/** Runs off the bat ("0".."6"), "wd", "nb", "b2", "lb1", or a wicket: "W" bowled, "Wc" caught, "Wr" run out (striker). */
export type Script = string;

/** Plays a script such as "1 4 W wd 6" ball by ball. Real scoring, known numbers. */
export function play(script: Script, overs = 2, state: MatchState = initialState('m1', 1, TEAMS, overs)): { state: MatchState; balls: Ball[] } {
  const balls: Ball[] = [];
  for (const code of script.trim().split(/\s+/).filter(Boolean)) {
    const { innings, over, ball } = state.next;
    const game = state.complete ? state.game + 1 : state.game;
    const [batting, bowling] = (game % 2 === 1) === (innings === 1) ? TEAMS : [RHINOS, HAWKS];
    const card = state.complete ? undefined : state.innings[innings - 1];
    const batter = (state.complete ? null : state.striker) ?? batting.players[0]!;
    const nonStriker = (state.complete ? null : state.nonStriker) ?? batting.players[1]!;
    const bowler = bowling.bowlers[(over - 1) % bowling.bowlers.length]!;
    const extra = /^(wd|nb|lb|b)(\d*)$/.exec(code);
    const types: Record<string, ExtraType> = { wd: 'wide', nb: 'noball', lb: 'legbye', b: 'bye' };
    const extras = extra ? { type: types[extra[1]!]!, runs: Number(extra[2] || 1) } : null;
    const kinds: Record<string, WicketKind> = { W: 'bowled', Wc: 'caught', Wr: 'run out' };
    const kind = kinds[code];
    const runsBat = /^\d$/.test(code) ? Number(code) : 0;
    const legal = extras?.type !== 'wide' && extras?.type !== 'noball';
    const next = batting.players.find((p) => p !== batter && p !== nonStriker && !card?.batters.find((b) => b.name === p)?.batted) ?? null;
    const draft: Ball = {
      type: 'ball', matchId: 'm1', seq: state.lastSeq + 1, game, innings, over, ball, legal, battingTeam: batting.name, bowlingTeam: bowling.name,
      batter, nonStriker, bowler, runsBat, extras, runs: runsBat + (extras?.runs ?? 0),
      wicket: kind ? { kind, playerOut: batter, fielder: kind === 'bowled' ? null : bowling.players[2]! } : null, newBatter: kind ? next : null,
      score: { runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: 0 }, target: innings === 2 ? state.innings[0]!.score.runs + 1 : null,
      overComplete: legal && ball === 6, overRuns: 0, inningsComplete: false, matchComplete: false, result: null, commentary: null, commentarySource: null,
      ts: new Date(0).toISOString(),
    };
    state = applyBall(state, draft);
    const done = state.innings[innings - 1]!;
    balls.push({ ...draft, score: done.score, overRuns: done.overRuns[over - 1]!, inningsComplete: done.complete, matchComplete: state.complete, result: state.result });
  }
  return { state, balls };
}

export function fakeRepo({ state, balls }: { state: MatchState; balls: Ball[] }): Pick<Repo, 'getMatch' | 'getState' | 'ballsOfGame'> {
  const row: MatchRow = { id: 'm1', title: 'Test', status: 'live', loop: false, overs: state.oversPerInnings, teams: TEAMS, current_game: state.game, last_seq: state.lastSeq, interval_ms: 2500 };
  return {
    getMatch: async (id) => (id === 'm1' ? row : null),
    getState: async (id) => (id === 'm1' ? state : null),
    ballsOfGame: async (_id, game) => balls.filter((b) => b.game === game),
  };
}

export const llmOff: Llm = { enabled: false, complete: async () => { throw new Error('off'); } };
export const llmSaying = (complete: Llm['complete'] | string): Llm => ({ enabled: true, complete: typeof complete === 'string' ? async () => complete : complete });
