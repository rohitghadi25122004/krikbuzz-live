import { useState } from 'react';
import type { InningsCard, MatchState } from '../../../shared/protocol.ts';
import { shortName } from '../lib/ball.ts';
import { EmptyState } from './States.tsx';
import { panelId, TabBar, tabId } from './TabBar.tsx';

type Pick = '1' | '2';

export function Scorecard({ state }: { state: MatchState }) {
  // Follows the innings in play until the reader picks one; a new game starts following again.
  const [picked, setPicked] = useState<{ game: number; innings: Pick } | null>(null);
  const current = String(state.innings.length) as Pick;
  const active = picked?.game === state.game ? picked.innings : current;
  const first = state.innings[0]!;
  const card = state.innings[Number(active) - 1];
  const sides: Record<Pick, string> = { 1: first.battingTeam, 2: first.bowlingTeam };
  const label = (n: Pick) => {
    const c = state.innings[Number(n) - 1];
    return <>{shortName(state, sides[n])} {c ? <b>{c.score.runs}/{c.score.wickets}</b> : 'to bat'}</>;
  };
  return (
    <div className="card">
      <TabBar<Pick> name="innings" label="Innings" className="tabs" active={active} onSelect={(innings) => setPicked({ game: state.game, innings })}
        tabs={[{ id: '1', label: label('1') }, { id: '2', label: label('2') }]} />
      {(['1', '2'] as const).map((n) => (
        <div key={n} role="tabpanel" id={panelId('innings', n)} aria-labelledby={tabId('innings', n)} tabIndex={0} hidden={n !== active}>
          {n === active && (card ? <Card card={card} state={state} />
            : <EmptyState title={`${sides[n]} have not batted yet`}><p>Their scorecard starts with the second innings.</p></EmptyState>)}
        </div>
      ))}
    </div>
  );
}

function Card({ card, state }: { card: InningsCard; state: MatchState }) {
  const batted = card.batters.filter((b) => b.batted);
  const toBat = card.batters.filter((b) => !b.batted);
  const { wides, noballs, byes, legbyes, total } = card.extras;
  return (
    <>
      <div className="card-title">
        <h2>{card.battingTeam}</h2>
        <p><b>{card.score.runs}/{card.score.wickets}</b> ({card.score.overs} overs), run rate {card.score.runRate.toFixed(2)}</p>
      </div>
      <table className="stats">
        <caption>Batting</caption>
        <thead>
          <tr><th scope="col">Batter</th>
            <Col short="R" long="Runs" /><Col short="B" long="Balls" /><Col short="4s" long="Fours" /><Col short="6s" long="Sixes" /><Col short="SR" long="Strike rate" /></tr>
        </thead>
        <tbody>
          {batted.map((b) => (
            <tr key={b.name}>
              <th scope="row">{b.name}<span className="how">{b.howOut ?? 'not out'}</span></th>
              <td className="big">{b.runs}</td><td>{b.balls}</td><td>{b.fours}</td><td>{b.sixes}</td><td>{b.strikeRate.toFixed(1)}</td>
            </tr>
          ))}
          <tr><th scope="row">Extras<span className="how">wides {wides}, no-balls {noballs}, byes {byes}, leg byes {legbyes}</span></th><td className="big">{total}</td><td colSpan={4} /></tr>
        </tbody>
      </table>
      {toBat.length > 0 && <p className="card-line"><b>{card.complete ? 'Did not bat' : 'Yet to bat'}</b> {toBat.map((b) => b.name).join(', ')}</p>}

      <table className="stats">
        <caption>Bowling, {card.bowlingTeam}</caption>
        <thead>
          <tr><th scope="col">Bowler</th>
            <Col short="O" long="Overs" /><Col short="M" long="Maidens" /><Col short="R" long="Runs" /><Col short="W" long="Wickets" /><Col short="Econ" long="Economy" /></tr>
        </thead>
        <tbody>
          {card.bowlers.map((b) => (
            <tr key={b.name}>
              <th scope="row">{b.name}{b.wides + b.noballs > 0 && <span className="how">wides {b.wides}, no-balls {b.noballs}</span>}</th>
              <td>{b.overs}</td><td>{b.maidens}</td><td>{b.runs}</td><td className="big">{b.wickets}</td><td>{b.economy.toFixed(1)}</td>
            </tr>
          ))}
          {card.bowlers.length === 0 && <tr><td colSpan={6} className="none">Nobody has bowled yet.</td></tr>}
        </tbody>
      </table>

      <h3>Fall of wickets</h3>
      {card.fallOfWickets.length === 0 ? <p className="card-line">No wickets yet.</p> : (
        <ol className="falls">
          {card.fallOfWickets.map((f) => (
            <li key={f.wicket}><b>{f.runs}/{f.wicket}</b> <span>{f.player}</span> <span className="how">{f.overs} overs</span></li>
          ))}
        </ol>
      )}
      <OverBars card={card} overs={state.oversPerInnings} />
    </>
  );
}

function Col({ short, long }: { short: string; long: string }) {
  return <th scope="col"><abbr title={long} aria-label={long}>{short}</abbr></th>;
}

/** Over (from 0) in which a wicket fell; "4.0" is the last ball of the fourth over. */
function overOf(overs: string): number {
  const [whole = 0, rest = 0] = overs.split('.').map(Number);
  return rest === 0 ? Math.max(0, whole - 1) : whole;
}

function OverBars({ card, overs }: { card: InningsCard; overs: number }) {
  const tallest = Math.max(12, ...card.overRuns);
  const wickets = card.fallOfWickets.map((f) => overOf(f.overs));
  return (
    <section aria-labelledby="bars-title">
      <h3 id="bars-title">Runs per over</h3>
      <ol className="bars">
        {Array.from({ length: Math.max(overs, card.overRuns.length) }, (_, i) => {
          const runs = card.overRuns[i];
          const out = wickets.filter((w) => w === i).length;
          if (runs === undefined) return <li key={i} aria-hidden="true"><span className="bar-over">{i + 1}</span></li>;
          return (
            <li key={i}>
              <span className="hidden">Over {i + 1}: {runs} runs{out ? `, ${out} wicket${out === 1 ? '' : 's'}` : ''}</span>
              <span className="bar-out" aria-hidden="true">{'W'.repeat(Math.min(out, 3))}</span>
              <span className="bar-runs" aria-hidden="true">{runs}</span>
              <span className="bar" aria-hidden="true" style={{ height: `${(runs / tallest) * 96}px` }} />
              <span className="bar-over" aria-hidden="true">{i + 1}</span>
            </li>
          );
        })}
      </ol>
      <p className="how">Over number below each bar, runs above it. W marks a wicket.</p>
    </section>
  );
}
