import { describe, expect, it } from 'vitest';
import type { Ball, MatchState, Team } from '../../shared/protocol.ts';
import { applyBall, initialState, reduceBalls } from '../../shared/scoring.ts';
import { nextBall } from '../../server/src/engine/simulate.ts';
import { DEMO_TEAMS, FINAL_TEAMS } from '../../server/src/engine/teams.ts';

/** mulberry32: small seeded generator, so a failure can be replayed. */
function seeded(seed: number): () => number {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function playMatch(state: MatchState, rng: () => number): { balls: Ball[]; state: MatchState } {
  const balls: Ball[] = [];
  do {
    const ball = nextBall(state, { rng });
    if (state.striker && !state.complete && (ball.batter !== state.striker || ball.nonStriker !== state.nonStriker)) throw new Error(`strike differs at seq ${ball.seq}`);
    state = applyBall(state, ball);
    balls.push(ball);
    if (balls.length > 2000) throw new Error('match never ends');
  } while (!state.complete);
  return { balls, state };
}

const sum = (ns: number[]): number => ns.reduce((a, b) => a + b, 0);
const notWide = (b: Ball): boolean => b.extras?.type !== 'wide';
const charged = (b: Ball): number => b.runsBat + (b.extras && ['wide', 'noball'].includes(b.extras.type) ? b.extras.runs : 0);

/** Rebuilds everything from raw deliveries, sharing no code with the reducer. */
function checkInnings(balls: Ball[], state: MatchState, innings: 1 | 2, overs: number, target: number | null): number {
  const card = state.innings[innings - 1]!;
  const teams = state.teams;
  const total = sum(balls.map((b) => b.runs));
  const legal = balls.filter((b) => b.legal).length;
  const wickets = balls.filter((b) => b.wicket).length;

  // One comparison per innings: an expect() per ball and field takes far longer than the matches.
  let runs = 0, legalSoFar = 0, down = 0, overRuns = 0, freeHit = false;
  const problems: string[] = [];
  const expected = balls.map((b, i) => {
    const last = i === balls.length - 1;
    const position = { over: Math.floor(legalSoFar / 6) + 1, ball: (legalSoFar % 6) + 1 };
    if (b.over !== balls[i - 1]?.over) overRuns = 0;
    runs += b.runs; overRuns += b.runs;
    if (b.legal) legalSoFar++;
    if (b.wicket) down++;
    const ended = down === 10 || legalSoFar === overs * 6 || (target !== null && runs >= target);
    if (ended !== last) problems.push(`${b.seq}: innings should ${ended ? 'have ended' : 'go on'}`);
    if ((b.newBatter !== null) !== (b.wicket !== null && !last)) problems.push(`${b.seq}: newBatter`);
    if (b.batter === b.nonStriker) problems.push(`${b.seq}: same batter at both ends`);
    if (b.wicket && b.wicket.playerOut !== b.batter && !(b.wicket.kind === 'run out' && b.wicket.playerOut === b.nonStriker)) problems.push(`${b.seq}: wrong player out`);
    if (freeHit && b.wicket && b.wicket.kind !== 'run out') problems.push(`${b.seq}: out off a free hit`);
    if (notWide(b)) freeHit = b.extras?.type === 'noball';
    // Within half a hundredth: toFixed would round exact halves such as 8.475 down.
    const { runRate } = b.score;
    if (Math.abs(runRate - (legalSoFar ? (runs * 6) / legalSoFar : 0)) > 0.005 + 1e-9 || !/^\d+(\.\d{1,2})?$/.test(String(runRate))) problems.push(`${b.seq}: run rate ${runRate}`);
    return {
      ...b, ...position, runs: b.runsBat + (b.extras?.runs ?? 0), legal: !['wide', 'noball'].includes(b.extras?.type ?? ''),
      score: { runs, wickets: down, legalBalls: legalSoFar, overs: `${Math.floor(legalSoFar / 6)}.${legalSoFar % 6}`, runRate },
      overComplete: b.legal && legalSoFar % 6 === 0, overRuns, target, inningsComplete: last, matchComplete: last && innings === 2,
    };
  });
  expect(problems).toEqual([]);
  expect(balls).toEqual(expected);

  expect(legal).toBeLessThanOrEqual(overs * 6);
  expect(card.score).toEqual(balls.at(-1)!.score);
  expect(card).toMatchObject({ complete: true, target });
  expect(sum(card.overRuns)).toBe(total);
  expect(card.extras.total).toBe(sum(balls.map((b) => b.extras?.runs ?? 0)));
  expect(sum(card.batters.map((b) => b.runs)) + card.extras.total).toBe(total);
  expect(card.fallOfWickets).toHaveLength(wickets);
  expect(card.batters.filter((b) => b.out)).toHaveLength(wickets);
  expect(card.batters).toHaveLength(11);

  for (const line of card.batters) {
    const faced = balls.filter((b) => b.batter === line.name && notWide(b));
    expect(line.balls).toBe(faced.length);
    expect(line.runs).toBe(sum(faced.map((b) => b.runsBat)));
    expect(line.fours).toBe(faced.filter((b) => b.runsBat === 4).length);
    expect(line.sixes).toBe(faced.filter((b) => b.runsBat === 6).length);
    expect(line.batted).toBe(balls.some((b) => [b.batter, b.nonStriker, b.newBatter].includes(line.name)));
  }

  const bowlingSide = teams.find((t) => t.name === balls[0]!.bowlingTeam)!;
  const byOver = Array.from({ length: balls.at(-1)!.over }, (_, i) => balls.filter((b) => b.over === i + 1));
  byOver.forEach((over, i) => {
    expect(new Set(over.map((b) => b.bowler)).size).toBe(1);
    if (i > 0) expect(over[0]!.bowler).not.toBe(byOver[i - 1]![0]!.bowler);
  });
  for (const line of card.bowlers) {
    const mine = balls.filter((b) => b.bowler === line.name);
    expect(bowlingSide.bowlers).toContain(line.name);
    expect(byOver.filter((o) => o[0]!.bowler === line.name).length).toBeLessThanOrEqual(Math.ceil(overs / 5));
    expect(line.legalBalls).toBe(mine.filter((b) => b.legal).length);
    expect(line.runs).toBe(sum(mine.map(charged)));
    expect(line.wickets).toBe(mine.filter((b) => b.wicket && b.wicket.kind !== 'run out').length);
    expect(line.maidens).toBe(byOver.filter((o) => o[0]!.bowler === line.name && o.filter((b) => b.legal).length === 6 && sum(o.map(charged)) === 0).length);
  }
  expect(sum(card.bowlers.map((b) => b.wickets))).toBe(balls.filter((b) => b.wicket && b.wicket.kind !== 'run out').length);
  return total;
}

describe('nextBall over whole matches', () => {
  const seen = { results: new Set<string>(), kinds: new Set<string>(), extras: new Set<string>(), t20Runs: 0, t20Balls: 0 };

  it('200 seeded matches keep every scoring invariant', () => {
    for (let seed = 1; seed <= 200; seed++) {
      const overs = seed % 10 === 0 ? 20 : (seed % 7) + 1;
      const teams: [Team, Team] = seed % 2 ? DEMO_TEAMS : FINAL_TEAMS;
      const lastSeq = seed * 3;
      const begin = initialState('m', (seed % 2) + 1, teams, overs, lastSeq);
      const { balls, state } = playMatch(begin, seeded(seed));

      expect(balls.map((b) => b.seq)).toEqual(balls.map((_, i) => lastSeq + 1 + i));
      const [one, two] = [balls.filter((b) => b.innings === 1), balls.filter((b) => b.innings === 2)];
      const firstUp = teams[seed % 2]!.name; // game = seed%2+1: game 1 -> teams[0], game 2 -> teams[1]
      expect(one[0]!.battingTeam).toBe(firstUp);
      expect(two[0]!.battingTeam).toBe(one[0]!.bowlingTeam);
      const a = checkInnings(one, state, 1, overs, null);
      const b = checkInnings(two, state, 2, overs, a + 1);

      const result = balls.at(-1)!.result!;
      expect(state.result).toBe(result);
      expect(balls.slice(0, -1).every((x) => x.result === null)).toBe(true);
      const wicketsLeft = 10 - two.filter((x) => x.wicket).length;
      if (b > a) {
        expect(result).toBe(`${two[0]!.battingTeam} won by ${wicketsLeft} wicket${wicketsLeft === 1 ? '' : 's'}`);
        expect(b - two.at(-1)!.runs).toBeLessThanOrEqual(a);
      } else if (a > b) expect(result).toBe(`${firstUp} won by ${a - b} run${a - b === 1 ? '' : 's'}`);
      else expect(result).toBe('Match tied');

      expect(reduceBalls('m', teams, overs, balls)).toEqual(state);

      seen.results.add(a === b ? 'tie' : b > a ? 'chased' : 'defended');
      for (const x of balls) { if (x.wicket) seen.kinds.add(x.wicket.kind); if (x.extras) seen.extras.add(x.extras.type); }
      if (overs === 20) { seen.t20Runs += a + b; seen.t20Balls += balls.filter((x) => x.legal).length; }
    }
  });

  it('covers every kind of ending, dismissal and extra at a T20 scoring rate', () => {
    expect([...seen.results].sort()).toEqual(['chased', 'defended', 'tie']);
    expect([...seen.kinds].sort()).toEqual(['bowled', 'caught', 'lbw', 'run out', 'stumped']);
    expect([...seen.extras].sort()).toEqual(['bye', 'legbye', 'noball', 'wide']);
    const perOver = (seen.t20Runs * 6) / seen.t20Balls;
    expect(perOver).toBeGreaterThan(7);
    expect(perOver).toBeLessThan(9);
  });
});

describe('nextBall details', () => {
  const start = initialState('m', 1, DEMO_TEAMS, 2);

  it('starts the next game after a finished one, seq running on', () => {
    const { state } = playMatch(start, seeded(5));
    const b = nextBall(state, { rng: seeded(6) });
    expect(b).toMatchObject({ game: 2, innings: 1, over: 1, ball: 1, seq: state.lastSeq + 1, battingTeam: DEMO_TEAMS[1].name, target: null });
    expect([b.batter, b.nonStriker]).toEqual(DEMO_TEAMS[1].players.slice(0, 2));
  });

  it('forces a wicket, four or six, and uses the given time', () => {
    const now = new Date('2026-02-03T04:05:06.000Z');
    for (let seed = 0; seed < 50; seed++) {
      const rng = seeded(seed);
      expect(nextBall(start, { rng, force: 'four', now })).toMatchObject({ runsBat: 4, runs: 4, extras: null, wicket: null, ts: now.toISOString(), commentary: null, commentarySource: null });
      expect(nextBall(start, { rng, force: 'six' })).toMatchObject({ runsBat: 6, runs: 6, extras: null, wicket: null });
      expect(nextBall(start, { rng, force: 'wicket' })).toMatchObject({ score: { wickets: 1 }, newBatter: DEMO_TEAMS[0].players[2] });
    }
  });

  it('forced wickets bowl a side out for 10', () => {
    let s = initialState('m', 1, DEMO_TEAMS, 20);
    const rng = seeded(1);
    while (s.innings[0]!.score.wickets < 10) s = applyBall(s, nextBall(s, { rng, force: 'wicket' }));
    expect(s.lastSeq).toBe(10);
    expect(s.next).toEqual({ innings: 2, over: 1, ball: 1 });
  });

  it('works for extreme random numbers and does not change its input', () => {
    const copy = structuredClone(start);
    for (const v of [0, 0.5, 0.999999999]) expect(nextBall(start, { rng: () => v }).seq).toBe(1);
    expect(start).toEqual(copy);
  });

  it('has four different teams of 11 unique players with at least 5 bowlers', () => {
    const teams = [...DEMO_TEAMS, ...FINAL_TEAMS];
    expect(new Set(teams.map((t) => t.name)).size).toBe(4);
    expect(new Set(teams.map((t) => t.short)).size).toBe(4);
    expect(new Set(teams.flatMap((t) => t.players)).size).toBe(44);
    for (const t of teams) {
      expect(t.players).toHaveLength(11);
      expect(t.bowlers.length).toBeGreaterThanOrEqual(5);
      expect(t.bowlers.every((b) => t.players.includes(b))).toBe(true);
    }
  });
});
