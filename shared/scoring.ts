/** Pure scorecard reducer, run by both the server and the browser. */
import { oversText } from './protocol.ts';
import type { Ball, BatterLine, BowlerLine, InningsCard, MatchState, Score, Team, WicketKind } from './protocol.ts';

/** runs per `per` balls, to 2 decimals. Multiplies before dividing so halves round exactly. */
function rate(runs: number, balls: number, per: 6 | 100): number {
  return balls === 0 ? 0 : Math.round((runs * per * 100) / balls) / 100;
}

function scoreOf(runs: number, wickets: number, legalBalls: number): Score {
  return { runs, wickets, legalBalls, overs: oversText(legalBalls), runRate: rate(runs, legalBalls, 6) };
}

/** teams[0] bats first in odd games, teams[1] in even ones. */
export function sidesFor(teams: [Team, Team], game: number, innings: 1 | 2): { batting: Team; bowling: Team } {
  const [a, b] = teams;
  return (game % 2 === 1) === (innings === 1) ? { batting: a, bowling: b } : { batting: b, bowling: a };
}

function newCard(teams: [Team, Team], game: number, innings: 1 | 2, target: number | null): InningsCard {
  const { batting, bowling } = sidesFor(teams, game, innings);
  return {
    innings, battingTeam: batting.name, bowlingTeam: bowling.name, score: scoreOf(0, 0, 0), target,
    extras: { wides: 0, noballs: 0, byes: 0, legbyes: 0, total: 0 },
    batters: batting.players.map((name): BatterLine => ({ name, runs: 0, balls: 0, fours: 0, sixes: 0, strikeRate: 0, out: false, howOut: null, batted: false })),
    bowlers: [], fallOfWickets: [], overRuns: [], complete: false,
  };
}

/** By hand because structuredClone is many times slower and this runs for every ball of a replay. */
function copyCard(card: InningsCard): InningsCard {
  return {
    ...card, extras: { ...card.extras },
    batters: card.batters.map((b) => ({ ...b })), bowlers: card.bowlers.map((b) => ({ ...b })),
    fallOfWickets: [...card.fallOfWickets], overRuns: [...card.overRuns],
  };
}

/** Before the first ball: the openers are named, but nobody has `batted` yet. */
export function initialState(matchId: string, game: number, teams: [Team, Team], oversPerInnings: number, lastSeq = 0): MatchState {
  const { batting } = sidesFor(teams, game, 1);
  return {
    matchId, game, lastSeq, teams, oversPerInnings, innings: [newCard(teams, game, 1, null)],
    striker: batting.players[0] ?? null, nonStriker: batting.players[1] ?? null, bowler: null,
    next: { innings: 1, over: 1, ball: 1 }, currentOver: [], complete: false, result: null,
  };
}

function howOut(kind: WicketKind, bowler: string, fielder: string | null): string {
  switch (kind) {
    case 'bowled': return `b ${bowler}`;
    case 'lbw': return `lbw b ${bowler}`;
    case 'stumped': return `st ${fielder ?? 'keeper'} b ${bowler}`;
    case 'run out': return fielder ? `run out (${fielder})` : 'run out';
    case 'caught':
      if (fielder === bowler) return `c & b ${bowler}`;
      return `c ${fielder ?? 'sub'} b ${bowler}`;
  }
}

/** Runs the batters physically ran: the penalty run of a wide or no-ball does not change ends. */
function runsRun(ball: Ball): number {
  return ball.legal ? ball.runs : ball.runs - 1;
}

function resultOf(first: InningsCard, second: InningsCard): string {
  const a = first.score.runs, b = second.score.runs;
  if (a === b) return 'Match tied';
  const n = b > a ? 10 - second.score.wickets : a - b;
  const unit = b > a ? 'wicket' : 'run';
  return `${b > a ? second.battingTeam : first.battingTeam} won by ${n} ${unit}${n === 1 ? '' : 's'}`;
}

function batterLine(card: InningsCard, name: string): BatterLine | undefined {
  return card.batters.find((b) => b.name === name);
}

function bowlerLine(card: InningsCard, name: string): BowlerLine {
  let line = card.bowlers.find((b) => b.name === name);
  if (!line) {
    line = { name, legalBalls: 0, overs: '0.0', runs: 0, wickets: 0, wides: 0, noballs: 0, maidens: 0, economy: 0 };
    card.bowlers.push(line);
  }
  return line;
}

/** What the bowler is charged for: byes and leg-byes are not theirs. */
function conceded(ball: Ball): number {
  const type = ball.extras?.type;
  return type === 'bye' || type === 'legbye' ? ball.runsBat : ball.runs;
}

/**
 * Next state after a delivery; the input is never changed. Already seen balls return the same state.
 * Between innings the first card stays last in `innings` and striker/nonStriker/bowler are null;
 * the second card appears with its first ball.
 */
export function applyBall(state: MatchState, ball: Ball): MatchState {
  if (ball.seq <= state.lastSeq) return state;
  const base = ball.game > state.game
    ? initialState(state.matchId, ball.game, state.teams, state.oversPerInnings, state.lastSeq)
    : state;

  const innings = [...base.innings];
  const index = ball.innings - 1;
  const first = innings[0]!;
  const existing = innings[index];
  const card = existing ? copyCard(existing)
    : newCard(base.teams, base.game, ball.innings, first.score.runs + 1);
  innings[index] = card;

  // Score and extras
  const legalBalls = card.score.legalBalls + (ball.legal ? 1 : 0);
  card.score = scoreOf(card.score.runs + ball.runs, card.score.wickets + (ball.wicket ? 1 : 0), legalBalls);
  while (card.overRuns.length < ball.over) card.overRuns.push(0);
  card.overRuns[ball.over - 1]! += ball.runs;
  if (ball.extras) {
    const key = ({ wide: 'wides', noball: 'noballs', bye: 'byes', legbye: 'legbyes' } as const)[ball.extras.type];
    card.extras[key] += ball.extras.runs;
    card.extras.total += ball.extras.runs;
  }

  // Batters
  const facing = batterLine(card, ball.batter);
  if (facing) {
    facing.batted = true;
    facing.runs += ball.runsBat;
    if (ball.extras?.type !== 'wide') facing.balls += 1;
    if (ball.runsBat === 4) facing.fours += 1;
    if (ball.runsBat === 6) facing.sixes += 1;
    facing.strikeRate = rate(facing.runs, facing.balls, 100);
  }
  const partner = batterLine(card, ball.nonStriker);
  if (partner) partner.batted = true;

  // Bowler
  const previous = base.currentOver[0];
  const sameOver = previous !== undefined && previous.innings === ball.innings && previous.over === ball.over;
  const currentOver = sameOver ? [...base.currentOver, ball] : [ball];
  const overComplete = ball.legal && legalBalls % 6 === 0;
  const bowler = bowlerLine(card, ball.bowler);
  bowler.legalBalls += ball.legal ? 1 : 0;
  bowler.overs = oversText(bowler.legalBalls);
  bowler.runs += conceded(ball);
  if (ball.extras?.type === 'wide') bowler.wides += ball.extras.runs;
  if (ball.extras?.type === 'noball') bowler.noballs += 1;
  if (ball.wicket && ball.wicket.kind !== 'run out') bowler.wickets += 1;
  if (overComplete && currentOver.every((b) => conceded(b) === 0)) bowler.maidens += 1;
  bowler.economy = rate(bowler.runs, bowler.legalBalls, 6);

  // Strike. A ball does not say where a run out happened, so only COMPLETED runs change ends
  // and the new batter takes the place of the one who is out.
  let striker: string | null = ball.batter;
  let nonStriker: string | null = ball.nonStriker;
  if (runsRun(ball) % 2 === 1) [striker, nonStriker] = [nonStriker, striker];
  if (ball.wicket) {
    const { kind, playerOut, fielder } = ball.wicket;
    const out = batterLine(card, playerOut);
    if (out) { out.out = true; out.howOut = howOut(kind, ball.bowler, fielder); }
    card.fallOfWickets.push({ wicket: card.score.wickets, runs: card.score.runs, overs: card.score.overs, player: playerOut });
    const incoming = ball.newBatter ? batterLine(card, ball.newBatter) : undefined;
    if (incoming) incoming.batted = true;
    if (striker === playerOut) striker = ball.newBatter;
    else nonStriker = ball.newBatter;
  }
  if (overComplete) [striker, nonStriker] = [nonStriker, striker];

  // End of innings and match
  card.complete = card.score.wickets >= 10
    || legalBalls >= base.oversPerInnings * 6
    || (card.target !== null && card.score.runs >= card.target);
  const complete = card.complete && ball.innings === 2;
  return {
    ...base, lastSeq: ball.seq, innings, currentOver, complete,
    striker: card.complete ? null : striker,
    nonStriker: card.complete ? null : nonStriker,
    bowler: card.complete ? null : ball.bowler,
    next: card.complete
      ? { innings: complete ? 1 : 2, over: 1, ball: 1 }
      : { innings: ball.innings, over: Math.floor(legalBalls / 6) + 1, ball: (legalBalls % 6) + 1 },
    result: complete ? resultOf(first, card) : null,
  };
}

/** State of the latest game in an ascending list of balls; null when there are none. */
export function reduceBalls(matchId: string, teams: [Team, Team], oversPerInnings: number, balls: Ball[]): MatchState | null {
  const last = balls.at(-1);
  if (!last) return null;
  return balls
    .filter((b) => b.game === last.game)
    .reduce(applyBall, initialState(matchId, last.game, teams, oversPerInnings));
}
