/** Wire types shared by server and web. This file is the contract: change it deliberately. */
export const BUCKETS = ['0-5', '6-10', '11+'] as const;
export type Bucket = (typeof BUCKETS)[number];
export type Role = 'fan' | 'admin';
export interface User { id: string; email: string; name: string; role: Role }

export type ExtraType = 'wide' | 'noball' | 'bye' | 'legbye';
export type WicketKind = 'bowled' | 'caught' | 'lbw' | 'run out' | 'stumped';

/** Totals AFTER a delivery. `overs` is cricket notation from legal balls only, e.g. "4.3". */
export interface Score { runs: number; wickets: number; legalBalls: number; overs: string; runRate: number }

export interface Ball {
  type: 'ball';
  matchId: string;
  /** Per match, starts at 1, +1 per delivery, never resets (even when the demo loops). */
  seq: number;
  /** Which run of the match this is. The demo loops: game 1, 2, 3... */
  game: number;
  innings: 1 | 2;
  /** 1-BASED over number. Same numbering as predictions. */
  over: number;
  /** 1..6: which legal ball of the over this is (or, for a wide/no-ball, is attempting to be). */
  ball: number;
  /** false for wides and no-balls. */
  legal: boolean;
  battingTeam: string; bowlingTeam: string;
  batter: string; nonStriker: string; bowler: string;
  /** Runs credited to the batter. */
  runsBat: number;
  /** On a no-ball `runs` here is the 1 penalty; runs off the bat go in runsBat. Wides include any run. */
  extras: { type: ExtraType; runs: number } | null;
  /** runsBat + extras.runs. */
  runs: number;
  wicket: { kind: WicketKind; playerOut: string; fielder: string | null } | null;
  /** Next batter in, when a wicket falls and the innings goes on. */
  newBatter: string | null;
  score: Score;
  target: number | null;
  overComplete: boolean;
  /** Total runs in this over so far, all extras included. */
  overRuns: number;
  inningsComplete: boolean;
  matchComplete: boolean;
  /** e.g. "Mumbai Meteors won by 4 wickets"; only when matchComplete. */
  result: string | null;
  commentary: string | null;
  commentarySource: 'ai' | 'template' | null;
  /** ISO time the ball was bowled. */
  ts: string;
}

export interface BatterLine { name: string; runs: number; balls: number; fours: number; sixes: number; strikeRate: number; out: boolean; howOut: string | null; batted: boolean }
export interface BowlerLine { name: string; legalBalls: number; overs: string; runs: number; wickets: number; wides: number; noballs: number; maidens: number; economy: number }
export interface FallOfWicket { wicket: number; runs: number; overs: string; player: string }
export interface InningsCard {
  innings: 1 | 2; battingTeam: string; bowlingTeam: string; score: Score; target: number | null;
  extras: { wides: number; noballs: number; byes: number; legbyes: number; total: number };
  batters: BatterLine[]; bowlers: BowlerLine[]; fallOfWickets: FallOfWicket[];
  /** Runs per over so far; index 0 is over 1. */
  overRuns: number[]; complete: boolean;
}
export interface Team { name: string; short: string; /** Batting order, exactly 11. */ players: string[]; /** Names of players who bowl (at least 5). */ bowlers: string[] }
export type MatchStatus = 'scheduled' | 'live' | 'paused' | 'complete';

/** Full state of the current game. Reduced from balls by shared/scoring.ts on BOTH server and client. */
export interface MatchState {
  matchId: string; game: number; lastSeq: number; teams: [Team, Team]; oversPerInnings: number;
  innings: InningsCard[];
  striker: string | null; nonStriker: string | null; bowler: string | null;
  /** The next delivery's position; after matchComplete this is innings 1, over 1 (of the NEXT game). */
  next: { innings: 1 | 2; over: number; ball: number };
  /** Balls of the over in progress (or just completed). */
  currentOver: Ball[];
  complete: boolean; result: string | null;
}
export interface MatchSummary { id: string; title: string; status: MatchStatus; loop: boolean; teams: [Team, Team]; oversPerInnings: number; game: number; lastSeq: number; score: Score | null; battingTeam: string | null; innings: number; target: number | null; result: string | null }

export interface ChatMessage { id: number; matchId: string; userId: string; name: string; text: string; ts: string }
export interface LeaderboardEntry { rank: number; userId: string; name: string; points: number; exact: number; predictions: number }
export type PredictionStatus = 'pending' | 'scored' | 'void';
export interface Prediction { id: number; matchId: string; game: number; innings: 1 | 2; over: number; bucket: Bucket; status: PredictionStatus; points: number | null; actualRuns: number | null; createdAt: string }
/** The over a fan can predict now, as shown in the UI. */
export interface PredictionWindow { game: number; innings: 1 | 2; over: number }
export interface InningsSummary { matchId: string; game: number; innings: 1 | 2; text: string; highlights: [string, string, string]; source: 'ai' | 'template'; ts: string }

/** Every WebSocket message from the server. */
export type ServerMessage =
  | Ball
  | { type: 'replay_complete'; lastSeq: number; replayed: number }
  | { type: 'commentary'; matchId: string; seq: number; text: string; source: 'ai' | 'template' }
  | { type: 'chat'; message: ChatMessage }
  | { type: 'over_result'; matchId: string; game: number; innings: 1 | 2; over: number; runs: number; bucket: Bucket }
  | { type: 'leaderboard'; matchId: string; entries: LeaderboardEntry[] }
  | { type: 'summary'; summary: InningsSummary }
  | { type: 'presence'; matchId: string; online: number };

export interface ApiError { error: string; code: string }
export function bucketFor(runs: number): Bucket { return runs <= 5 ? '0-5' : runs <= 10 ? '6-10' : '11+'; }
/** 10 for the right bucket, 3 for a neighbouring one, else 0. */
export function pointsFor(guess: Bucket, actualRuns: number): number {
  const d = Math.abs(BUCKETS.indexOf(guess) - BUCKETS.indexOf(bucketFor(actualRuns)));
  return d === 0 ? 10 : d === 1 ? 3 : 0;
}
export function oversText(legalBalls: number): string { return `${Math.floor(legalBalls / 6)}.${legalBalls % 6}`; }
