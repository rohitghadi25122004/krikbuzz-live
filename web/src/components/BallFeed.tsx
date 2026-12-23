import { Fragment, useEffect, useRef, useState } from 'react';
import type { Ball } from '../../../shared/protocol.ts';
import { describe, shortName } from '../lib/ball.ts';
import { useScrolledPast } from '../lib/view.ts';
import type { LiveMatch } from '../contracts.ts';
import { BallMark } from './OverStrip.tsx';
import { EmptyState, Icon } from './States.tsx';

const PAGE = 40;
/** Commentary takes a second or two to be written; after this many newer balls it is not coming. */
const STILL_WAITING = 3;

export function BallFeed({ live }: { live: LiveMatch }) {
  const { balls, state } = live;
  const top = useRef<HTMLDivElement>(null);
  const heading = useRef<HTMLHeadingElement>(null);
  const reading = useScrolledPast(top);
  const latest = useRef(balls);
  const [held, setHeld] = useState<Ball[] | null>(null);
  const [count, setCount] = useState(PAGE);

  useEffect(() => { latest.current = balls; }, [balls]);
  // Someone reading further down keeps the list they are reading; new balls wait behind the button.
  useEffect(() => { setHeld(reading ? latest.current : null); }, [reading]);

  if (!state) return null;
  const bySeq = new Map(balls.map((b) => [b.seq, b]));
  const shown = held ? held.map((b) => bySeq.get(b.seq) ?? b) : balls;
  const lastShown = shown.at(-1)?.seq ?? 0;
  const waiting = held ? state.lastSeq - lastShown : 0;
  const list = shown.slice(-count).reverse();

  function showNew() {
    setHeld(null);
    top.current?.scrollIntoView({ block: 'start' });
    heading.current?.focus({ preventScroll: true });
  }

  return (
    <section className="feed" aria-labelledby="feed-title">
      <div ref={top} className="feed-top" />
      <h2 id="feed-title" ref={heading} tabIndex={-1}>Ball by ball</h2>
      {waiting > 0 && (
        <div className="feed-new">
          <button type="button" className="button" onClick={showNew}><Icon name="up" size={18} />{waiting} new ball{waiting === 1 ? '' : 's'}</button>
        </div>
      )}
      {list.length === 0 && <EmptyState title="No balls yet"><p>Commentary starts with the first ball.</p></EmptyState>}
      <ol className="feed-list">
        {list.map((b) => (
          <Fragment key={b.seq}>
            {b.overComplete || b.inningsComplete ? (
              <li className="feed-over">
                <span><b>{b.inningsComplete ? 'End of the innings' : `End of over ${b.over}`}</b></span>
                <span>{b.overRuns} run{b.overRuns === 1 ? '' : 's'}</span>
                <span>{shortName(state, b.battingTeam)} {b.score.runs}/{b.score.wickets}</span>
              </li>
            ) : null}
            <Entry ball={b} waiting={b.commentary === null && state.lastSeq - b.seq < STILL_WAITING} />
          </Fragment>
        ))}
      </ol>
      {shown.length > list.length && <button type="button" className="button button-quiet" onClick={() => setCount((n) => n + PAGE)}>Show earlier balls</button>}
      {shown.length > 0 && shown.length === list.length && !(shown[0]!.innings === 1 && shown[0]!.over === 1) && (
        <p className="feed-end">Earlier overs are in the scorecard.</p>
      )}
    </section>
  );
}

function Entry({ ball, waiting }: { ball: Ball; waiting: boolean }) {
  return (
    <li className="entry" data-wicket={ball.wicket ? true : undefined}>
      <span className="entry-over">{ball.over - 1}.{ball.ball}</span>
      <BallMark ball={ball} />
      <div className="entry-words">
        <p className="entry-who">{ball.bowler} to {ball.batter}</p>
        {ball.wicket && <p className="entry-out">{describe(ball)}</p>}
        {waiting ? <p className="entry-wait">Commentary to follow</p>
          : (ball.commentary ?? (ball.wicket ? null : describe(ball))) && <p>{ball.commentary ?? describe(ball)}</p>}
      </div>
    </li>
  );
}
