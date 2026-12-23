/** Words and marks for one delivery, shared by the over strip, the feed and the announcer. */
import type { Ball, MatchState } from '../../../shared/protocol.ts';

export type MarkKind = 'dot' | 'run' | 'four' | 'six' | 'wicket' | 'extra';
export interface Mark { kind: MarkKind; text: string; label: string }

const plural = (n: number, one: string): string => `${n} ${one}${n === 1 ? '' : 's'}`;

export function markOf(ball: Ball): Mark {
  if (ball.wicket) return { kind: 'wicket', text: 'W', label: 'Wicket' };
  if (ball.extras) {
    const n = ball.runs;
    const count = n === 1 ? '' : String(n);
    switch (ball.extras.type) {
      case 'wide': return { kind: 'extra', text: `${count}wd`, label: n === 1 ? 'Wide' : `Wide, ${n} runs` };
      case 'noball': return { kind: 'extra', text: `${count}nb`, label: n === 1 ? 'No-ball' : `No-ball, ${n} runs` };
      case 'bye': return { kind: 'extra', text: `${n}b`, label: plural(n, 'bye') };
      case 'legbye': return { kind: 'extra', text: `${n}lb`, label: plural(n, 'leg bye') };
    }
  }
  if (ball.runsBat === 6) return { kind: 'six', text: '6', label: 'Six' };
  if (ball.runsBat === 4) return { kind: 'four', text: '4', label: 'Four' };
  if (ball.runs === 0) return { kind: 'dot', text: '', label: 'Dot ball' };
  return { kind: 'run', text: String(ball.runs), label: plural(ball.runs, 'run') };
}

/** A plain account of the ball, for when there is no commentary. */
export function describe(ball: Ball): string {
  if (!ball.wicket) return `${markOf(ball).label}.`;
  const { kind, playerOut, fielder } = ball.wicket;
  switch (kind) {
    case 'bowled': return `${playerOut} is bowled by ${ball.bowler}.`;
    case 'lbw': return `${playerOut} is out lbw to ${ball.bowler}.`;
    case 'caught':
      if (fielder === ball.bowler) return `${playerOut} is caught and bowled by ${ball.bowler}.`;
      return `${playerOut} is caught${fielder ? ` by ${fielder}` : ''}, bowled ${ball.bowler}.`;
    case 'stumped': return `${playerOut} is stumped${fielder ? ` by ${fielder}` : ''}, bowled ${ball.bowler}.`;
    case 'run out': return `${playerOut} is run out${fielder ? ` by ${fielder}` : ''}.`;
  }
}

/** What a screen reader hears, or null for an ordinary ball. */
export function announcement(ball: Ball): string | null {
  const parts: string[] = [];
  if (ball.wicket) parts.push(`Wicket. ${describe(ball)}`);
  else if (ball.runsBat === 6) parts.push(`Six by ${ball.batter}.`);
  else if (ball.runsBat === 4) parts.push(`Four by ${ball.batter}.`);
  if (ball.overComplete) parts.push(`End of over ${ball.over}.`);
  if (parts.length === 0) return null;
  parts.push(`${ball.battingTeam} ${ball.score.runs} for ${ball.score.wickets}.`);
  if (ball.result) parts.push(`${ball.result}.`);
  else if (ball.inningsComplete) parts.push('End of the innings.');
  return parts.join(' ');
}

export function shortName(state: Pick<MatchState, 'teams'>, team: string): string {
  return state.teams.find((t) => t.name === team)?.short ?? team;
}

/** The chase in numbers, or null when nobody is chasing. */
export function chase(state: MatchState): { need: number; balls: number; rate: number } | null {
  const card = state.innings[1];
  if (!card || card.target === null || state.complete) return null;
  const need = Math.max(0, card.target - card.score.runs);
  const balls = state.oversPerInnings * 6 - card.score.legalBalls;
  return { need, balls, rate: balls > 0 ? (need * 6) / balls : 0 };
}
