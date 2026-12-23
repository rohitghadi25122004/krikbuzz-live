import type { Ball } from '../../../shared/protocol.ts';
import { markOf } from '../lib/ball.ts';

/** One ball as a shape: hollow for dots, square for 4, hexagon for 6, solid ball for W, dashed for extras. */
export function BallMark({ ball }: { ball: Ball }) {
  const { kind, text, label } = markOf(ball);
  return (
    <span className={`mark mark-${kind}`}>
      <span aria-hidden="true">{text}</span>
      <span className="hidden">{label}</span>
    </span>
  );
}

export function OverStrip({ balls }: { balls: Ball[] }) {
  const last = balls.at(-1);
  const toCome = last?.inningsComplete ? 0 : 6 - balls.filter((b) => b.legal).length;
  return (
    <section className="over" aria-labelledby="over-title">
      <h2 id="over-title" className="label">{last ? `Over ${last.over}` : 'This over'}</h2>
      <ol className="over-balls">
        {balls.map((b) => <li key={b.seq}><BallMark ball={b} /></li>)}
        {Array.from({ length: Math.max(0, toCome) }, (_, i) => <li key={`next-${i}`} aria-hidden="true"><span className="mark mark-next" /></li>)}
      </ol>
      <p className="over-total">{last?.overRuns ?? 0}<span className="label"> {last?.overRuns === 1 ? 'run' : 'runs'}</span></p>
    </section>
  );
}
