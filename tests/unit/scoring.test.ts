import { describe, expect, it } from 'vitest';
import type { Ball, ExtraType, MatchState, Team, WicketKind } from '../../shared/protocol.ts';
import { applyBall, initialState, reduceBalls } from '../../shared/scoring.ts';

const side = (p: string): Team => ({
  name: `Team ${p}`, short: p,
  players: Array.from({ length: 11 }, (_, i) => `${p}${i + 1}`),
  bowlers: Array.from({ length: 6 }, (_, i) => `${p}${11 - i}`),
});
const TEAMS: [Team, Team] = [side('A'), side('B')];

/** Raw facts of one delivery; derived fields are junk on purpose, because the reducer must not trust them. */
function ball(s: MatchState, p: Partial<Ball> = {}): Ball {
  const legal = p.legal ?? !(p.extras?.type === 'wide' || p.extras?.type === 'noball');
  const runsBat = p.runsBat ?? 0;
  const { innings, over, ball: no } = s.next;
  const [bat, bowl] = innings === 1 ? ['A', 'B'] : ['B', 'A'];
  return {
    type: 'ball', matchId: 'm', seq: s.lastSeq + 1, game: s.game, innings, over, ball: no,
    battingTeam: `Team ${bat}`, bowlingTeam: `Team ${bowl}`,
    batter: s.striker ?? `${bat}1`, nonStriker: s.nonStriker ?? `${bat}2`, bowler: `${bowl}${over % 2 ? 11 : 10}`,
    extras: null, wicket: null, newBatter: null,
    score: { runs: -1, wickets: -1, legalBalls: -1, overs: '?', runRate: -1 }, target: null,
    overComplete: false, overRuns: -1, inningsComplete: false, matchComplete: false, result: null,
    commentary: null, commentarySource: null, ts: '2026-01-01T00:00:00.000Z',
    ...p, legal, runsBat, runs: runsBat + (p.extras?.runs ?? 0),
  };
}
const bat = (runsBat: number): Partial<Ball> => ({ runsBat });
const extra = (type: ExtraType, runs = 1, runsBat = 0): Partial<Ball> => ({ extras: { type, runs }, runsBat });
const out = (kind: WicketKind, playerOut: string, newBatter: string | null, p: Partial<Ball> = {}): Partial<Ball> =>
  ({ wicket: { kind, playerOut, fielder: null }, newBatter, ...p });

const start = (overs = 20): MatchState => initialState('m', 1, TEAMS, overs);
const play = (s: MatchState, ...ps: Partial<Ball>[]): MatchState => ps.reduce((acc, p) => applyBall(acc, ball(acc, p)), s);
const batter = (s: MatchState, name: string, innings = 0) => s.innings[innings]!.batters.find((b) => b.name === name)!;
const bowler = (s: MatchState, name: string, innings = 0) => s.innings[innings]!.bowlers.find((b) => b.name === name)!;
const ends = (s: MatchState) => [s.striker, s.nonStriker];
const dots = (n: number): Partial<Ball>[] => Array.from({ length: n }, () => bat(0));

describe('initialState', () => {
  it('sends teams[0] in first in odd games and teams[1] in even games', () => {
    expect(initialState('m', 1, TEAMS, 20).innings[0]).toMatchObject({ battingTeam: 'Team A', bowlingTeam: 'Team B' });
    const even = initialState('m', 2, TEAMS, 20, 77);
    expect(even.innings[0]).toMatchObject({ battingTeam: 'Team B', bowlingTeam: 'Team A' });
    expect(even).toMatchObject({ lastSeq: 77, striker: 'B1', nonStriker: 'B2', next: { innings: 1, over: 1, ball: 1 }, complete: false });
  });
  it('lists all 11 batters, none batted', () => {
    const { batters } = start().innings[0]!;
    expect(batters).toHaveLength(11);
    expect(batters.some((b) => b.batted)).toBe(false);
  });
});

describe('a full hand-scored over', () => {
  // 1, wd, 4, nb+2, W(bowled), lb1, 0, 6  => 1+1+4+3+0+1+0+6 = 16 from 6 legal balls
  const s = play(start(), bat(1), extra('wide'), bat(4), extra('noball', 1, 2), out('bowled', 'A2', 'A3'), extra('legbye'), bat(0), bat(6));
  const card = s.innings[0]!;
  it('team score', () => {
    expect(card.score).toEqual({ runs: 16, wickets: 1, legalBalls: 6, overs: '1.0', runRate: 16 });
    expect(card.extras).toEqual({ wides: 1, noballs: 1, byes: 0, legbyes: 1, total: 3 });
    expect(card.overRuns).toEqual([16]);
    expect(s.currentOver).toHaveLength(8);
    expect(s.next).toEqual({ innings: 1, over: 2, ball: 1 });
  });
  it('batters', () => {
    // A1: single, then on strike after the leg-bye: 0 and 6.
    expect(batter(s, 'A1')).toMatchObject({ runs: 7, balls: 3, fours: 0, sixes: 1, strikeRate: 233.33, out: false, howOut: null, batted: true });
    // A2: wide not faced; 4, no-ball (faced) 2, bowled.
    expect(batter(s, 'A2')).toMatchObject({ runs: 6, balls: 3, fours: 1, sixes: 0, strikeRate: 200, out: true, howOut: 'b B11' });
    expect(batter(s, 'A3')).toMatchObject({ runs: 0, balls: 1, batted: true, out: false });
    expect(batter(s, 'A4').batted).toBe(false);
  });
  it('bowler', () => {
    expect(bowler(s, 'B11')).toEqual({ name: 'B11', legalBalls: 6, overs: '1.0', runs: 15, wickets: 1, wides: 1, noballs: 1, maidens: 0, economy: 15 });
  });
  it('fall of wickets and the strike after the over', () => {
    expect(card.fallOfWickets).toEqual([{ wicket: 1, runs: 9, overs: '0.3', player: 'A2' }]);
    expect(ends(s)).toEqual(['A3', 'A1']);
  });
});

describe('strike rotation', () => {
  it.each<[string, Partial<Ball>, boolean]>([
    ['dot', bat(0), false], ['1', bat(1), true], ['2', bat(2), false], ['3', bat(3), true], ['4', bat(4), false], ['6', bat(6), false],
    ['bye 1', extra('bye', 1), true], ['bye 2', extra('bye', 2), false], ['leg-bye 1', extra('legbye', 1), true], ['leg-bye 4', extra('legbye', 4), false],
    ['wide', extra('wide', 1), false], ['wide + 1 run', extra('wide', 2), true], ['wide + 4', extra('wide', 5), false],
    ['no-ball', extra('noball'), false], ['no-ball + 1', extra('noball', 1, 1), true], ['no-ball + 4', extra('noball', 1, 4), false],
  ])('%s', (_name, p, swaps) => {
    expect(ends(play(start(), p))).toEqual(swaps ? ['A2', 'A1'] : ['A1', 'A2']);
  });
  it('changes ends after an over, and a single off the last ball keeps the strike', () => {
    expect(ends(play(start(), ...dots(6)))).toEqual(['A2', 'A1']);
    expect(ends(play(start(), ...dots(5), bat(1)))).toEqual(['A1', 'A2']);
  });
  it('new batter takes strike, but not after the last ball of an over', () => {
    expect(ends(play(start(), out('caught', 'A1', 'A3')))).toEqual(['A3', 'A2']);
    expect(ends(play(start(), ...dots(5), out('caught', 'A1', 'A3')))).toEqual(['A2', 'A3']);
  });
  it('run out: completed runs change ends, then the new batter replaces whoever is out', () => {
    expect(ends(play(start(), out('run out', 'A1', 'A3')))).toEqual(['A3', 'A2']);
    expect(ends(play(start(), out('run out', 'A2', 'A3')))).toEqual(['A1', 'A3']);
    expect(ends(play(start(), out('run out', 'A1', 'A3', { runsBat: 1 })))).toEqual(['A2', 'A3']);
    expect(ends(play(start(), out('run out', 'A2', 'A3', { runsBat: 1 })))).toEqual(['A3', 'A1']);
  });
});

describe('extras', () => {
  it('wides and no-balls are not legal balls; only the no-ball is faced', () => {
    const s = play(start(), extra('wide'), extra('wide', 5), extra('noball', 1, 4));
    expect(s.innings[0]!.score).toEqual({ runs: 11, wickets: 0, legalBalls: 0, overs: '0.0', runRate: 0 });
    expect(batter(s, 'A1')).toMatchObject({ runs: 4, balls: 1, fours: 1 });
    expect(bowler(s, 'B11')).toMatchObject({ legalBalls: 0, runs: 11, wides: 6, noballs: 1, economy: 0 });
    expect(s.next).toEqual({ innings: 1, over: 1, ball: 1 });
  });
  it('byes and leg-byes are balls faced, not batter runs, not charged to the bowler', () => {
    const s = play(start(), extra('bye', 4), extra('legbye', 2));
    expect(batter(s, 'A1')).toMatchObject({ runs: 0, balls: 2, fours: 0 });
    expect(bowler(s, 'B11')).toMatchObject({ legalBalls: 2, runs: 0 });
    expect(s.innings[0]!.extras).toEqual({ wides: 0, noballs: 0, byes: 4, legbyes: 2, total: 6 });
  });
});

describe('bowling figures', () => {
  it('maiden: byes and leg-byes do not spoil it; a wide, no-ball or run does', () => {
    const maidens = (...ps: Partial<Ball>[]) => bowler(play(start(), ...ps), 'B11').maidens;
    expect(maidens(...dots(6))).toBe(1);
    expect(maidens(...dots(4), extra('bye', 4), extra('legbye'))).toBe(1);
    expect(maidens(...dots(5), out('bowled', 'A1', 'A3'))).toBe(1);
    expect(maidens(...dots(5))).toBe(0);
    expect(maidens(...dots(5), extra('wide'), bat(0))).toBe(0);
    expect(maidens(...dots(5), extra('noball'), bat(0))).toBe(0);
    expect(maidens(...dots(5), bat(1))).toBe(0);
  });
  it('run out is not credited to the bowler, the other four are', () => {
    const s = play(start(), out('run out', 'A1', 'A3'));
    expect(s.innings[0]!.score.wickets).toBe(1);
    expect(bowler(s, 'B11').wickets).toBe(0);
    for (const kind of ['bowled', 'caught', 'lbw', 'stumped'] as const) {
      expect(bowler(play(start(), out(kind, 'A1', 'A3')), 'B11').wickets).toBe(1);
    }
  });
  it('rates come from legal balls and are rounded to 2 decimals', () => {
    const s = play(start(), ...dots(6), bat(1), bat(4), extra('wide'), bat(0), bat(0));
    expect(s.innings[0]!.score).toMatchObject({ runs: 6, overs: '1.4', runRate: 3.6 });
    const t = play(start(), bat(4), bat(1), bat(0), bat(0), bat(0), bat(0), bat(3));
    expect(t.innings[0]!.score.runRate).toBe(6.86); // 8 off 7
    expect(bowler(t, 'B10')).toMatchObject({ overs: '0.1', economy: 18 });
  });
});

describe('dismissal text', () => {
  it.each<[WicketKind, string | null, string]>([
    ['bowled', null, 'b B11'], ['lbw', null, 'lbw b B11'], ['caught', 'B4', 'c B4 b B11'], ['caught', 'B11', 'c & b B11'],
    ['stumped', 'B1', 'st B1 b B11'], ['run out', 'B5', 'run out (B5)'],
  ])('%s %s', (kind, fielder, text) => {
    const s = play(start(), { wicket: { kind, playerOut: 'A1', fielder }, newBatter: 'A3' });
    expect(batter(s, 'A1').howOut).toBe(text);
  });
});

describe('innings and match end', () => {
  const allOut: Partial<Ball>[] = Array.from({ length: 10 }, (_, i) => ({ wicket: { kind: 'bowled' as const, playerOut: '', fielder: null }, newBatter: i < 9 ? `A${i + 3}` : null }));
  const bowlOut = (s: MatchState) => allOut.reduce((acc, p) => applyBall(acc, ball(acc, { ...p, wicket: { ...p.wicket!, playerOut: acc.striker! } })), s);

  it('all out at 10 wickets', () => {
    const s = bowlOut(start());
    expect(s.innings[0]).toMatchObject({ complete: true, score: { wickets: 10, overs: '1.4' } });
    expect(s).toMatchObject({ complete: false, striker: null, nonStriker: null, bowler: null, next: { innings: 2, over: 1, ball: 1 } });
    expect(s.innings).toHaveLength(1);
    expect(s.innings[0]!.batters.filter((b) => !b.out)).toHaveLength(1);
  });
  it('overs run out, then a chase stops on the ball that reaches the target', () => {
    let s = play(start(1), bat(6), ...dots(5));
    expect(s.innings[0]!.complete).toBe(true);
    s = play(s, bat(6));
    expect(s.innings[1]).toMatchObject({ battingTeam: 'Team B', target: 7, complete: false });
    expect(s.complete).toBe(false);
    s = play(s, out('bowled', 'B1', 'B3'), extra('wide'));
    expect(s).toMatchObject({ complete: true, result: 'Team B won by 9 wickets', next: { innings: 1, over: 1, ball: 1 }, striker: null });
  });
  it('defended total, singular run, and a tie', () => {
    const first = play(start(1), bat(6), ...dots(5));
    expect(play(first, ...dots(6)).result).toBe('Team A won by 6 runs');
    expect(play(first, bat(3), bat(2), ...dots(4)).result).toBe('Team A won by 1 run');
    expect(play(first, bat(6), ...dots(4)).result).toBeNull();
    expect(play(first, bat(6), ...dots(5))).toMatchObject({ complete: true, result: 'Match tied' });
  });
});

describe('stream handling', () => {
  it('ignores balls already applied and never changes its input', () => {
    const before = play(start(), bat(1), bat(4));
    const copy = structuredClone(before);
    const b = ball(before, bat(6));
    const after = applyBall(before, b);
    expect(before).toEqual(copy);
    expect(after.innings[0]!.score.runs).toBe(11);
    expect(applyBall(after, b)).toBe(after);
  });
  it('a ball of a later game starts a fresh card with the other side batting', () => {
    const s = play(start(), bat(4));
    const n = applyBall(s, ball(s, { game: 2, batter: 'B1', nonStriker: 'B2', bowler: 'A11', runsBat: 2 }));
    expect(n).toMatchObject({ game: 2, lastSeq: 2 });
    expect(n.innings).toHaveLength(1);
    expect(n.innings[0]).toMatchObject({ battingTeam: 'Team B', score: { runs: 2, legalBalls: 1 } });
    expect(n.currentOver).toHaveLength(1);
  });
  it('currentOver keeps the finished over until the next one starts', () => {
    const s = play(start(), ...dots(6));
    expect(s.currentOver).toHaveLength(6);
    expect(play(s, bat(1)).currentOver).toHaveLength(1);
  });
  it('reduceBalls: null when empty, otherwise the latest game only', () => {
    expect(reduceBalls('m', TEAMS, 20, [])).toBeNull();
    const s1 = start();
    const b1 = ball(s1, bat(4));
    const s2 = applyBall(s1, b1);
    const b2 = ball(s2, { game: 2, batter: 'B1', nonStriker: 'B2', bowler: 'A11', runsBat: 1 });
    expect(reduceBalls('m', TEAMS, 20, [b1, b2])).toEqual(applyBall(s2, b2));
  });
});
