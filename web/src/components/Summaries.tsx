import type { InningsSummary } from '../../../shared/protocol.ts';

/** Innings reports. `source` says whether AI wrote the words or they were filled in from the scorecard. */
export function Summaries({ summaries, game }: { summaries: InningsSummary[]; game: number }) {
  if (summaries.length === 0) return null;
  const old = summaries[0]!.game !== game;
  return (
    <section className="summaries" aria-labelledby="summaries-title">
      <h2 id="summaries-title">{old ? 'Previous match report' : 'Innings report'}</h2>
      {summaries.map((s) => (
        <article key={`${s.game}-${s.innings}`}>
          <h3>{s.innings === 1 ? 'First innings' : 'Second innings'} <span className="source">{s.source === 'ai' ? 'Written by AI' : 'Template'}</span></h3>
          <p>{s.text}</p>
          <ul>{s.highlights.map((h, i) => <li key={i}>{h}</li>)}</ul>
        </article>
      ))}
    </section>
  );
}
