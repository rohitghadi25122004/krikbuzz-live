import { useState } from 'react';
import type { InningsCard, MatchState, MatchSummary } from '../../../shared/protocol.ts';
import type { Connection } from '../contracts.ts';
import { chase, shortName } from '../lib/ball.ts';
import { Icon } from './States.tsx';

const CONNECTION: Record<Connection, string> = {
  connecting: 'Connecting',
  live: 'Live',
  reconnecting: 'Reconnecting, you will not miss a ball',
  offline: 'Offline, showing the last saved score',
};
const MOMENT = { four: 'Four', six: 'Six', wicket: 'Wicket' } as const;

const balls = (n: number): string => `${n} ball${n === 1 ? '' : 's'}`;
const runs = (n: number): string => `${n} run${n === 1 ? '' : 's'}`;

/** Between innings the state still ends with the first card, already complete. */
function situation(state: MatchState): string {
  const now = state.innings.at(-1)!;
  if (state.result) return state.result;
  if (now.innings === 1 && now.complete) return `Innings break. ${now.bowlingTeam} need ${runs(now.score.runs + 1)} to win`;
  const c = chase(state);
  if (c) return `Need ${runs(c.need)} from ${balls(c.balls)}`;
  return 'First innings';
}

export function ConnectionNote({ connection, match }: { connection: Connection; match: MatchSummary | null }) {
  const idle = connection === 'live' && match && match.status !== 'live';
  const text = idle ? { scheduled: 'Not started', paused: 'Play is paused', complete: 'Finished' }[match.status as 'scheduled'] : CONNECTION[connection];
  return <p className="connection" data-state={idle ? 'idle' : connection}><span className="connection-dot" aria-hidden="true" />{text}</p>;
}

interface Props { state: MatchState; match: MatchSummary | null; connection: Connection }

export function Scoreboard({ state, match, connection }: Props) {
  const now = state.innings.at(-1)!;
  const first = now.innings === 2 ? state.innings[0]! : null;
  const c = chase(state);
  return (
    <section className="board" aria-label="Score">
      <div className="board-top">
        <ConnectionNote connection={connection} match={match} />
        <Moment state={state} live={connection === 'live'} />
      </div>
      <h1 className="board-team">{now.battingTeam}</h1>
      <p className="board-score">
        <span className="board-runs">{now.score.runs}<span className="board-slash">/</span>{now.score.wickets}</span>
        <span className="board-side">
          <span><b>{now.score.overs}</b> <span className="board-unit">overs</span></span>
          <span><b>{now.score.runRate.toFixed(2)}</b> <span className="board-unit">run rate</span></span>
        </span>
      </p>
      <p className="board-target">
        <strong>{situation(state)}</strong>
        {c && c.balls > 0 && <span>Required rate {c.rate.toFixed(2)}</span>}
      </p>
      <p className="board-other">
        {first ? `${first.battingTeam} ${first.score.runs}/${first.score.wickets} (${first.score.overs}). Target ${now.target}` : `v ${now.bowlingTeam}, ${state.oversPerInnings} overs a side`}
      </p>
    </section>
  );
}

/** A short word on the board after a four, six or wicket. The announcer covers screen readers. */
function Moment({ state, live }: { state: MatchState; live: boolean }) {
  const [openedAt] = useState(state.lastSeq);
  const last = state.currentOver.at(-1);
  if (!live || !last || last.seq <= openedAt) return null;
  const kind = last.wicket ? 'wicket' : last.runsBat === 4 ? 'four' : last.runsBat === 6 ? 'six' : null;
  return kind && <span key={last.seq} className={`moment moment-${kind}`} aria-hidden="true">{MOMENT[kind]}</span>;
}

/** The one-line score that stays on screen once the board has scrolled away. */
export function MiniScore({ state, connection, pinned, shown }: { state: MatchState; connection: Connection; pinned: boolean; shown: boolean }) {
  const now = state.innings.at(-1)!;
  const c = chase(state);
  const note = connection === 'offline' ? 'Offline, last saved score'
    : connection === 'reconnecting' ? 'Reconnecting'
    : c ? `Need ${c.need} from ${c.balls}`
    : state.complete ? 'Match over' : now.complete ? 'Innings break' : `Run rate ${now.score.runRate.toFixed(2)}`;
  return (
    <section className="mini" aria-label="Score summary" data-pinned={pinned || undefined} data-shown={shown || undefined}>
      <p className="mini-score">
        <span className="mini-team">{shortName(state, now.battingTeam)}</span>
        <b>{now.score.runs}/{now.score.wickets}</b>
        <span className="mini-overs">({now.score.overs})</span>
      </p>
      <p className="mini-note">{note}</p>
    </section>
  );
}

export function Middle({ state }: { state: MatchState }) {
  const now: InningsCard = state.innings.at(-1)!;
  const batters = [state.striker, state.nonStriker].flatMap((name) => now.batters.find((b) => b.name === name) ?? []);
  // Batting order, not strike order: the rows must not swap places after every single.
  batters.sort((a, b) => now.batters.indexOf(a) - now.batters.indexOf(b));
  const bowler = now.bowlers.find((b) => b.name === state.bowler);
  if (batters.length === 0) return null;
  return (
    <div className="middle">
      <table>
        <caption className="hidden">Batters at the crease</caption>
        <thead><tr><th scope="col">Batter</th><th scope="col">Runs</th><th scope="col">Balls</th></tr></thead>
        <tbody>
          {batters.map((b) => (
            <tr key={b.name}>
              <th scope="row">{b.name}{b.name === state.striker && <span className="strike"><Icon name="bat" size={18} /><span className="hidden"> on strike</span></span>}</th>
              <td className="big">{b.runs}</td><td>{b.balls}</td>
            </tr>
          ))}
        </tbody>
      </table>
      <table>
        <caption className="hidden">Bowler</caption>
        <thead><tr><th scope="col">Bowler</th><th scope="col">Wickets</th><th scope="col">Runs</th><th scope="col">Overs</th></tr></thead>
        <tbody>
          <tr>
            <th scope="row">{state.bowler ?? 'New bowler to come'}</th>
            <td className="big">{bowler?.wickets ?? 0}</td><td>{bowler?.runs ?? 0}</td><td>{bowler?.overs ?? '0.0'}</td>
          </tr>
        </tbody>
      </table>
    </div>
  );
}
