/**
 * Recomputes the scorecard from raw balls with its own arithmetic. It must not import
 * shared/scoring.ts: agreeing with the code under test by sharing it would prove nothing.
 */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { Ball, InningsCard, MatchState } from '../../shared/protocol.ts';
import { assertContiguous, external, startTarget, type Target } from '../helpers/app.ts';

let t: Target;
beforeAll(async () => { t = await startTarget({ autoStart: false }); });
afterAll(() => t?.close());

const sum = (balls: Ball[], pick: (b: Ball) => number) => balls.reduce((total, b) => total + pick(b), 0);
const extra = (b: Ball, ...types: string[]) => (b.extras && types.includes(b.extras.type) ? b.extras.runs : 0);
const overs = (legal: number) => `${Math.floor(legal / 6)}.${legal % 6}`;

function checkInnings(card: InningsCard, balls: Ball[]): void {
  const legal = balls.filter((b) => b.legal).length;
  const runs = sum(balls, (b) => b.runsBat + (b.extras?.runs ?? 0));
  const wickets = balls.filter((b) => b.wicket);
  expect(card.score).toMatchObject({ runs, wickets: wickets.length, legalBalls: legal, overs: overs(legal) });
  if (legal) expect(card.score.runRate).toBeCloseTo((runs * 6) / legal, 1);
  expect(card).toMatchObject({ battingTeam: balls[0]!.battingTeam, bowlingTeam: balls[0]!.bowlingTeam, complete: balls.at(-1)!.inningsComplete });

  const wides = sum(balls, (b) => extra(b, 'wide')), noballs = sum(balls, (b) => extra(b, 'noball'));
  const byes = sum(balls, (b) => extra(b, 'bye')), legbyes = sum(balls, (b) => extra(b, 'legbye'));
  expect(card.extras).toEqual({ wides, noballs, byes, legbyes, total: wides + noballs + byes + legbyes });

  for (const line of card.batters.filter((b) => b.batted)) {
    // A no-ball counts as a ball faced; a wide does not.
    const faced = balls.filter((b) => b.batter === line.name && b.extras?.type !== 'wide');
    const scored = sum(faced, (b) => b.runsBat);
    expect(line, line.name).toMatchObject({
      runs: scored, balls: faced.length,
      fours: faced.filter((b) => b.runsBat === 4).length, sixes: faced.filter((b) => b.runsBat === 6).length,
      out: wickets.some((b) => b.wicket!.playerOut === line.name),
    });
    if (faced.length) expect(line.strikeRate, `${line.name} strike rate`).toBeCloseTo((scored * 100) / faced.length, 0);
  }
  expect(sum(balls, (b) => b.runsBat) + card.extras.total).toBe(card.score.runs);
  const atCrease = new Set(balls.flatMap((b) => [b.batter, b.nonStriker]));
  for (const name of atCrease) expect(card.batters.find((b) => b.name === name)?.batted, `${name} batted`).toBe(true);

  const bowlerNames = [...new Set(balls.map((b) => b.bowler))];
  for (const name of bowlerNames) {
    const bowled = balls.filter((b) => b.bowler === name);
    // Byes and leg-byes are not charged to the bowler; run-outs are not credited.
    const charged = (list: Ball[]) => sum(list, (b) => b.runsBat + extra(b, 'wide', 'noball'));
    const legalBowled = bowled.filter((b) => b.legal).length;
    const maidens = [...new Set(bowled.map((b) => b.over))].filter((over) => {
      const list = bowled.filter((b) => b.over === over);
      return list.filter((b) => b.legal).length === 6 && charged(list) === 0;
    }).length;
    const line = card.bowlers.find((b) => b.name === name);
    expect(line, name).toMatchObject({
      legalBalls: legalBowled, overs: overs(legalBowled), runs: charged(bowled), maidens,
      wickets: bowled.filter((b) => b.wicket && b.wicket.kind !== 'run out').length,
      wides: expect.any(Number), noballs: bowled.filter((b) => b.extras?.type === 'noball').length,
    });
    if (legalBowled) expect(line!.economy, `${name} economy`).toBeCloseTo((charged(bowled) * 6) / legalBowled, 1);
  }

  expect(card.fallOfWickets.map((f) => [f.wicket, f.runs, f.player])).toEqual(wickets.map((b, i) => [i + 1, b.score.runs, b.wicket!.playerOut]));
  const overCount = Math.max(...balls.map((b) => b.over));
  expect(card.overRuns).toEqual(Array.from({ length: overCount }, (_, i) => sum(balls.filter((b) => b.over === i + 1), (b) => b.runs)));
}

function checkState(state: MatchState, balls: Ball[]): void {
  expect(balls.at(-1)!.seq).toBe(state.lastSeq);
  const played = [1, 2].map((n) => balls.filter((b) => b.innings === n)).filter((list) => list.length);
  played.forEach((list, i) => checkInnings(state.innings[i]!, list));
  expect(state.complete).toBe(balls.at(-1)!.matchComplete);
  expect(state.result).toBe(balls.at(-1)!.result);
}

/** The match state and the raw balls that produced it, read at the same seq. */
async function snapshot(): Promise<{ state: MatchState; balls: Ball[] }> {
  const { state } = await t.match();
  // A game is at most a few hundred deliveries.
  const all = await t.balls(Math.max(0, state.lastSeq - 600));
  return { state, balls: all.filter((b) => b.game === state.game && b.seq <= state.lastSeq) };
}

/** The laws, checked ball by ball. */
function checkLaws(balls: Ball[], oversPerInnings: number): void {
  let runs = 0, wickets = 0, legal = 0, overRuns = 0, inOver = 0;
  const firstInnings = sum(balls.filter((b) => b.innings === 1), (b) => b.runs);
  balls.forEach((b, i) => {
    const prev = balls[i - 1], where = `seq ${b.seq}`;
    if (!prev || prev.innings !== b.innings) { runs = wickets = legal = overRuns = inOver = 0; }
    else if (prev.overComplete) { overRuns = inOver = 0; expect(b.bowler, `${where}: same bowler two overs running`).not.toBe(prev.bowler); }
    expect(b.legal, where).toBe(!['wide', 'noball'].includes(b.extras?.type ?? ''));
    expect(b.runs, where).toBe(b.runsBat + (b.extras?.runs ?? 0));
    expect([b.over, b.ball], `${where} position`).toEqual([Math.floor(legal / 6) + 1, inOver + 1]);
    runs += b.runs; overRuns += b.runs;
    if (b.wicket) wickets++;
    if (b.legal) { legal++; inOver++; }
    expect(b.score, where).toMatchObject({ runs, wickets, legalBalls: legal, overs: overs(legal) });
    expect(b.overRuns, where).toBe(overRuns);
    expect(b.overComplete, where).toBe(inOver === 6);
    expect(b.target, where).toBe(b.innings === 2 ? firstInnings + 1 : null);
    const chased = b.innings === 2 && runs > firstInnings;
    const ended = wickets === 10 || legal === oversPerInnings * 6 || chased;
    expect(b.inningsComplete, `${where} innings end`).toBe(ended);
    expect(b.matchComplete, `${where} match end`).toBe(ended && b.innings === 2);
    expect(b.batter).not.toBe(b.nonStriker);
    if (b.wicket) {
      expect([b.batter, b.nonStriker], `${where}: out player at the crease`).toContain(b.wicket.playerOut);
      if (!ended) expect(b.newBatter, where).toBeTruthy();
    }
    // Strike: batters cross on odd runs actually run, and ends change after an over.
    if (prev && prev.innings === b.innings && !prev.wicket) {
      const ran = prev.runsBat + (prev.extras?.type === 'wide' ? prev.extras.runs - 1 : extra(prev, 'bye', 'legbye'));
      const swapped = (ran % 2 === 1) !== prev.overComplete;
      expect([b.batter, b.nonStriker], `${where} strike`).toEqual(swapped ? [prev.nonStriker, prev.batter] : [prev.batter, prev.nonStriker]);
    }
  });
  for (const n of [1, 2]) for (const name of new Set(balls.map((b) => b.bowler))) {
    const bowled = balls.filter((b) => b.innings === n && b.bowler === name && b.legal).length;
    expect(bowled, `${name} quota`).toBeLessThanOrEqual(Math.ceil(oversPerInnings / 5) * 6);
  }
}

describe('scorecard', () => {
  it.runIf(external)('matches an independent recount of the raw balls', async () => {
    const { state, balls } = await snapshot();
    assertContiguous(balls, 'current game');
    checkState(state, balls);
  });

  it.skipIf(external)('matches an independent recount through a full match and into the next', async () => {
    const bowled: Ball[] = [];
    let checks = 0;
    do {
      bowled.push(await t.nextBall());
      const last = bowled.at(-1)!;
      if (bowled.length % 23 === 0 || last.inningsComplete) {
        const { state, balls } = await snapshot();
        checkState(state, balls);
        checks++;
      }
    } while (!bowled.at(-1)!.matchComplete);
    expect(checks).toBeGreaterThan(4);
    assertContiguous(bowled, 'whole match');
    checkLaws(bowled, 20);

    const end = bowled.at(-1)!;
    const [first, second] = [1, 2].map((n) => sum(bowled.filter((b) => b.innings === n), (b) => b.runs)) as [number, number];
    if (first === second) expect(end.result).toMatch(/tie/i);
    else {
      expect(end.result).toContain(second > first ? end.battingTeam : end.bowlingTeam);
      expect(end.result).toMatch(second > first ? new RegExp(`by ${10 - end.score.wickets} wicket`) : new RegExp(`by ${first - second} run`));
    }

    const opener = await t.nextBall();
    expect(opener).toMatchObject({ seq: end.seq + 1, game: end.game + 1, innings: 1, over: 1, ball: 1 });
    const { state, balls } = await snapshot();
    expect(state.game).toBe(end.game + 1);
    checkState(state, balls);
  }, 90_000);

  it.skipIf(external)('summarises an innings once it ends', async () => {
    const feed = t.feed();
    await feed.opened;
    let ball = await t.nextBall();
    while (!ball.inningsComplete) ball = await t.nextBall();
    const { summary } = await feed.message('summary', 5_000, (m) => m.summary.innings === ball.innings && m.summary.game === ball.game);
    expect(summary.highlights).toHaveLength(3);
    // No provider is configured here, so it must not be passed off as anything else.
    expect(summary.source).toBe('template');
    expect(summary.text).toContain(String(ball.score.runs));
    const stored = await t.http('GET', '/api/matches/demo/summaries');
    expect(stored.status).toBe(200);
    expect(stored.body.summaries).toContainEqual(summary);
  }, 90_000);
});
