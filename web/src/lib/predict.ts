/** Pure rules behind the fan panels, kept out of React so they can be tested. */
import type { Bucket, MatchState, Prediction, PredictionWindow } from '../../../shared/protocol.ts';

export type PredictStatus =
  /** ballsLeft: legal balls still to come before the over starts; 0 means the very next ball locks it. */
  | { open: true; window: PredictionWindow; ballsLeft: number }
  | { open: false; reason: 'not_started' | 'last_over' | 'match_over' };

/** The next over a fan can still predict. The live state wins; the server's window only fills what it cannot tell us. */
export function nextPrediction(state: MatchState | null, server: PredictionWindow | null): PredictStatus {
  if (!state) return server ? { open: true, window: server, ballsLeft: 0 } : { open: false, reason: 'not_started' };
  if (state.complete) {
    // Only the server knows whether this match loops into another game.
    return server && server.game > state.game
      ? { open: true, window: server, ballsLeft: 0 }
      : { open: false, reason: 'match_over' };
  }
  const { innings, over, ball } = state.next;
  // A wide or no-ball first up leaves next.ball at 1 although the over has started.
  const started = ball > 1 || state.currentOver.some((b) => b.game === state.game && b.innings === innings && b.over === over);
  if (!started) return { open: true, window: { game: state.game, innings, over }, ballsLeft: 0 };
  const ballsLeft = 7 - ball;
  if (over < state.oversPerInnings) return { open: true, window: { game: state.game, innings, over: over + 1 }, ballsLeft };
  if (innings === 1) return { open: true, window: { game: state.game, innings: 2, over: 1 }, ballsLeft };
  return { open: false, reason: 'last_over' };
}

export function windowKey(w: PredictionWindow): string { return `${w.game}:${w.innings}:${w.over}`; }

export function findPick(list: Prediction[], w: PredictionWindow): Prediction | null {
  return list.find((p) => p.game === w.game && p.innings === w.innings && p.over === w.over) ?? null;
}

export function newestFirst(list: Prediction[]): Prediction[] {
  return [...list].sort((a, b) => b.id - a.id);
}

/** The over being bowled right now, if it has started and is not finished. */
export function overInPlay(state: MatchState | null): (PredictionWindow & { runs: number }) | null {
  const last = state?.currentOver.at(-1);
  if (!state || !last || state.complete || last.overComplete || last.inningsComplete) return null;
  return { game: last.game, innings: last.innings, over: last.over, runs: last.overRuns };
}

export function plural(n: number, word: string): string { return `${n} ${word}${n === 1 ? '' : 's'}`; }

export function lockText(ballsLeft: number): string {
  return ballsLeft === 0 ? 'Locks on the next ball' : `${plural(ballsLeft, 'ball')} left before it locks`;
}

export function closedText(reason: 'not_started' | 'last_over' | 'match_over'): string {
  if (reason === 'not_started') return 'Predictions open when the match is about to start.';
  if (reason === 'last_over') return 'This is the last over, so there is nothing left to predict. If another match follows, over 1 opens when this one ends.';
  return 'The match is over. Predictions open again with the next match.';
}

export function bucketText(b: Bucket): string { return b === '11+' ? '11 or more' : b.replace('-', ' to '); }

export function resultText(p: Prediction): string {
  if (p.status === 'void') return `Over ${p.over} was not bowled, so your pick does not count.`;
  if (p.status === 'pending' || p.points === null || p.actualRuns === null) return `Over ${p.over}: waiting for the result.`;
  const lead = p.points === 10 ? 'Spot on' : p.points > 0 ? 'Close' : 'Not this time';
  return `${lead}. Over ${p.over} went for ${plural(p.actualRuns, 'run')} and you said ${bucketText(p.bucket)}: ${plural(p.points, 'point')}.`;
}

/** Seconds to wait after a 429: an explicit field on the error, else a number in its message, else the fallback. */
export function retryAfterSeconds(err: unknown, fallback: number): number {
  const e = (err ?? {}) as { retryAfter?: unknown; retryAfterMs?: unknown; message?: unknown };
  if (typeof e.retryAfterMs === 'number' && e.retryAfterMs > 0) return Math.ceil(e.retryAfterMs / 1000);
  const secs = Number(e.retryAfter);
  if (Number.isFinite(secs) && secs > 0) return Math.ceil(secs);
  const found = /(\d+)\s*s(?:ec(?:ond)?s?)?\b/i.exec(String(e.message ?? ''));
  return found && Number(found[1]) > 0 ? Number(found[1]) : fallback;
}
