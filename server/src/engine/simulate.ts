import type { Ball, InningsCard, MatchState, Team, WicketKind } from '../../../shared/protocol.ts';
import { applyBall, initialState, sidesFor } from '../../../shared/scoring.ts';

type Rng = () => number;
type Outcome = 'dot' | 'one' | 'two' | 'three' | 'four' | 'six' | 'wicket' | 'wide' | 'noball' | 'bye' | 'legbye';
type Weights<T extends string> = Record<T, number>;

/** Relative odds per delivery by phase; together they average about 8 an over. */
const POWERPLAY: Weights<Outcome> = { dot: 40, one: 28, two: 5, three: 0.6, four: 14, six: 4, wicket: 4, wide: 3, noball: 0.4, bye: 0.4, legbye: 1.2 };
const MIDDLE: Weights<Outcome> = { dot: 33, one: 38, two: 7, three: 0.5, four: 9, six: 4.5, wicket: 4.5, wide: 3, noball: 0.4, bye: 0.4, legbye: 1.2 };
const DEATH: Weights<Outcome> = { dot: 25, one: 33, two: 9, three: 0.5, four: 13, six: 10, wicket: 8, wide: 4, noball: 0.7, bye: 0.5, legbye: 1 };
const DISMISSALS: Weights<WicketKind> = { caught: 58, bowled: 20, lbw: 10, 'run out': 8, stumped: 4 };

function pick<T extends string>(rng: Rng, weights: Weights<T>): T {
  const entries = Object.entries(weights) as [T, number][];
  let roll = rng() * entries.reduce((sum, [, w]) => sum + w, 0);
  for (const [key, weight] of entries) {
    roll -= weight;
    if (roll < 0) return key;
  }
  return entries.at(-1)![0];
}

function oneOf<T>(rng: Rng, items: readonly T[]): T {
  return items[Math.min(items.length - 1, Math.floor(rng() * items.length))]!;
}

/** Can `overs` more overs be bowled within these quotas, nobody twice in a row, `last` not first? */
function solvable(quota: Map<string, number>, overs: number, last: string): boolean {
  let available = 0;
  for (const [name, left] of quota) available += Math.min(left, name === last ? Math.floor(overs / 2) : Math.ceil(overs / 2));
  return available >= overs;
}

function pickBowler(rng: Rng, side: Team, card: InningsCard | undefined, over: number, oversPerInnings: number, last: string | null): string {
  const max = Math.ceil(oversPerInnings / 5);
  const quota = new Map(side.bowlers.map((name) => {
    const bowled = card?.bowlers.find((b) => b.name === name)?.legalBalls ?? 0;
    return [name, max - Math.ceil(bowled / 6)] as const;
  }));
  const strikeBowlers = side.bowlers.slice(0, 2);
  const weights: Record<string, number> = {};
  for (const [name, left] of quota) {
    if (left <= 0 || name === last) continue;
    // Rule out a choice that would leave a later over with nobody allowed to bowl it.
    if (!solvable(new Map(quota).set(name, left - 1), oversPerInnings - over, name)) continue;
    const phase = (over - 1) / oversPerInnings;
    weights[name] = left * (strikeBowlers.includes(name) && (phase < 0.2 || phase >= 0.8) ? 3 : 1);
  }
  return pick(rng, weights);
}

/** The ball after a no-ball is a free hit, and stays one through any wides. */
function isFreeHit(over: Ball[]): boolean {
  return over.findLast((b) => b.extras?.type !== 'wide')?.extras?.type === 'noball';
}

type Delivery = Pick<Ball, 'legal' | 'runsBat' | 'extras' | 'wicket'>;

/** `need` is the runs left to win. Batters stop running once they have them; boundaries count in full. */
function deliver(rng: Rng, outcome: Outcome, need: number, freeHit: boolean, who: { batter: string; nonStriker: string; bowler: string; fielding: Team }): Delivery {
  const ran = (runs: number): number => Math.min(runs, need);
  const offBat = (runsBat: number): Delivery => ({ legal: true, runsBat, extras: null, wicket: null });
  switch (outcome) {
    case 'dot': return offBat(0);
    case 'one': return offBat(1);
    case 'two': return offBat(ran(2));
    case 'three': return offBat(ran(3));
    case 'four': return offBat(4);
    case 'six': return offBat(6);
    case 'wide': {
      const roll = rng();
      const runs = roll < 0.88 || need === 1 ? 1 : roll < 0.95 ? 2 : 5;
      return { legal: false, runsBat: 0, extras: { type: 'wide', runs }, wicket: null };
    }
    case 'noball': {
      // The penalty run alone can win it, and then nothing off the bat counts.
      const runsBat = need === 1 ? 0 : oneOf(rng, [0, 0, 1, 1, 1, 4, 6]);
      return { legal: false, runsBat, extras: { type: 'noball', runs: 1 }, wicket: null };
    }
    case 'bye':
    case 'legbye': {
      const runs = oneOf(rng, [1, 1, 1, 1, 1, ran(2), 4]);
      return { legal: true, runsBat: 0, extras: { type: outcome, runs }, wicket: null };
    }
    case 'wicket': {
      const kind = freeHit ? 'run out' : pick(rng, DISMISSALS);
      const { batter, nonStriker, fielding } = who;
      if (kind === 'run out') {
        // A completed winning run would have ended the match before the run out.
        const runsBat = need > 1 && rng() < 0.3 ? 1 : 0;
        const playerOut = rng() < 0.5 ? batter : nonStriker;
        return { ...offBat(runsBat), wicket: { kind, playerOut, fielder: oneOf(rng, fielding.players) } };
      }
      // Teams name no keeper, so the first player who does not bowl keeps wicket all match.
      const keeper = fielding.players.find((p) => !fielding.bowlers.includes(p)) ?? null;
      const fielder = kind === 'caught' ? oneOf(rng, fielding.players) : kind === 'stumped' ? keeper : null;
      return { ...offBat(0), wicket: { kind, playerOut: batter, fielder } };
    }
  }
}

/** Next delivery after `state`. A finished match rolls on to the next game. */
export function nextBall(state: MatchState, opts: { rng: Rng; force?: 'wicket' | 'four' | 'six'; now?: Date }): Ball {
  const { rng, force } = opts;
  const base = state.complete
    ? initialState(state.matchId, state.game + 1, state.teams, state.oversPerInnings, state.lastSeq)
    : state;
  const { innings, over, ball: ballNo } = base.next;
  const { batting, bowling } = sidesFor(base.teams, base.game, innings);
  const card = base.innings[innings - 1];
  const target = innings === 2 ? base.innings[0]!.score.runs + 1 : null;

  const batter = base.striker ?? batting.players[0]!;
  const nonStriker = base.nonStriker ?? batting.players[1]!;
  const lastBall = base.currentOver.at(-1);
  const midOver = lastBall !== undefined && lastBall.innings === innings && lastBall.over === over;
  const bowler = midOver ? lastBall.bowler
    : pickBowler(rng, bowling, card, over, base.oversPerInnings, lastBall?.innings === innings ? lastBall.bowler : null);

  const phase = (over - 1) / base.oversPerInnings;
  const outcome = force ?? pick(rng, phase < 0.3 ? POWERPLAY : phase < 0.8 ? MIDDLE : DEATH);
  const need = target === null ? Infinity : target - (card?.score.runs ?? 0);
  const delivery = deliver(rng, outcome, need, midOver && isFreeHit(base.currentOver), { batter, nonStriker, bowler, fielding: bowling });

  const nextIn = batting.players.find((p) => p !== batter && p !== nonStriker && !card?.batters.find((b) => b.name === p)?.batted);
  const draft: Ball = {
    type: 'ball', matchId: base.matchId, seq: base.lastSeq + 1, game: base.game, innings, over, ball: ballNo,
    battingTeam: batting.name, bowlingTeam: bowling.name, batter, nonStriker, bowler,
    ...delivery, runs: delivery.runsBat + (delivery.extras?.runs ?? 0),
    newBatter: delivery.wicket ? nextIn ?? null : null,
    score: { runs: 0, wickets: 0, legalBalls: 0, overs: '0.0', runRate: 0 },
    target, overComplete: false, overRuns: 0, inningsComplete: false, matchComplete: false, result: null,
    commentary: null, commentarySource: null, ts: (opts.now ?? new Date()).toISOString(),
  };
  // The reducer works out the totals, so a ball can never disagree with the scorecard.
  const after = applyBall(base, draft);
  const done = after.innings[innings - 1]!;
  return {
    ...draft, score: done.score, overRuns: done.overRuns[over - 1]!,
    overComplete: draft.legal && ballNo === 6, inningsComplete: done.complete,
    matchComplete: after.complete, result: after.result, newBatter: done.complete ? null : draft.newBatter,
  };
}
