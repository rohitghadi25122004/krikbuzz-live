import { useId } from 'react';
import type { PanelProps } from '../contracts.ts';
import { useAuth } from '../lib/auth.tsx';
import '../styles/panels.css';

export function Leaderboard({ live }: PanelProps) {
  const { user } = useAuth();
  const id = useId();
  const rows = live.leaderboard;
  let body;
  if (rows.length > 0) {
    body = (
      <>
        <table className="lb-table">
          <thead>
            <tr><th scope="col">Rank</th><th scope="col" className="lb-name">Name</th><th scope="col">Exact hits</th><th scope="col">Points</th></tr>
          </thead>
          <tbody>
            {rows.map((r) => {
              const own = r.userId === user?.id;
              return (
                <tr key={r.userId} className={own ? 'lb-own' : undefined}>
                  <td className="lb-rank">{r.rank}</td>
                  <th scope="row" className="lb-name">{r.name}{own && <span className="lb-you">You</span>}</th>
                  <td>{r.exact}</td>
                  <td className="lb-points">{r.points}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {user && !rows.some((r) => r.userId === user.id) && <p className="lb-note">You are not in this list yet. Points are added when an over you predicted is finished.</p>}
      </>
    );
  } else if (live.loading) body = <div className="lb-skeleton" role="status"><span className="pp-hidden">Loading leaderboard</span></div>;
  else if (live.error) {
    body = <div className="pp-problem" role="alert"><p>We could not load the leaderboard.</p><button type="button" className="pp-button-quiet" onClick={live.retry}>Try again</button></div>;
  } else body = <p className="lb-note">No points yet. Predict the next over and you could be first on the board.</p>;

  return (
    <section className="lb-panel" aria-labelledby={id}>
      <h2 className="pp-title" id={id}>Leaderboard</h2>
      {body}
    </section>
  );
}
