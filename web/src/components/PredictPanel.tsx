import { useCallback, useEffect, useId, useState } from 'react';
import type { FormEvent } from 'react';
import { BUCKETS } from '../../../shared/protocol.ts';
import type { Bucket, Prediction, PredictionWindow } from '../../../shared/protocol.ts';
import { ApiFailure } from '../contracts.ts';
import type { PanelProps } from '../contracts.ts';
import { api } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { bucketText, closedText, findPick, lockText, newestFirst, nextPrediction, overInPlay, plural, resultText, windowKey } from '../lib/predict.ts';
import '../styles/panels.css';

interface Mine { userId: string; predictions: Prediction[]; window: PredictionWindow | null }
const RECENT = 5;

export function PredictPanel({ matchId, live }: PanelProps) {
  const { user, promptLogin } = useAuth();
  const id = useId();
  const [loaded, setLoaded] = useState<Mine | null>(null);
  const [loadFailed, setLoadFailed] = useState(false);
  const [reloads, setReloads] = useState(0);
  const [draft, setDraft] = useState<{ key: string; bucket: Bucket } | null>(null);
  const [saving, setSaving] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const reload = useCallback(() => setReloads((n) => n + 1), []);

  const userId = user?.id ?? null;
  const online = live.connection === 'live';
  // `online` is a dependency because a result can arrive while the socket is down.
  useEffect(() => {
    if (!userId) return;
    let stale = false;
    api<{ predictions: Prediction[]; window: PredictionWindow | null }>(`/api/matches/${encodeURIComponent(matchId)}/predictions/me`)
      .then((r) => { if (!stale) { setLoaded({ userId, ...r }); setLoadFailed(false); } })
      .catch(() => { if (!stale) setLoadFailed(true); });
    return () => { stale = true; };
  }, [matchId, userId, live.settledKey, online, reloads]);

  const mine = loaded && loaded.userId === userId ? loaded : null;
  const picks = mine ? newestFirst(mine.predictions) : [];
  const status = nextPrediction(live.state, mine?.window ?? null);
  const key = status.open ? windowKey(status.window) : '';
  const pick = status.open ? findPick(picks, status.window) : null;
  // A choice belongs to one over; when the over moves on it must not carry across.
  const chosen = pick?.bucket ?? (draft?.key === key ? draft.bucket : null);

  const playing = overInPlay(live.state);
  const playingPick = playing ? findPick(picks, playing) : null;
  const settled = picks.filter((p) => p.status !== 'pending');
  const latest = settled[0];

  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!status.open || !chosen || pick || saving) return;
    if (!user) { promptLogin(); return; }
    const { innings, over } = status.window;
    setSaving(true); setNotice(null);
    try {
      const { prediction } = await api<{ prediction: Prediction }>(`/api/matches/${encodeURIComponent(matchId)}/predictions`, { method: 'POST', body: { innings, over, bucket: chosen } });
      setLoaded((m) => ({
        userId: user.id, window: m?.window ?? null,
        predictions: [prediction, ...(m && m.userId === user.id ? m.predictions : []).filter((p) => p.id !== prediction.id)],
      }));
    } catch (err) {
      const code = err instanceof ApiFailure ? err.code : '';
      if (code === 'over_locked') { setNotice(`Over ${over} had already started, so that pick was not counted.`); reload(); }
      else if (code === 'already_predicted') { setNotice(`You already have a pick for over ${over}. The first one stands.`); reload(); }
      else if (err instanceof ApiFailure && err.status === 401) { setNotice('Please sign in again to lock it in.'); promptLogin(); }
      else setNotice('Your pick was not saved. Check your connection and try again.');
    } finally { setSaving(false); }
  }

  let body;
  if (!live.state && live.loading) body = <div className="pp-skeleton" role="status"><span className="pp-hidden">Loading predictions</span></div>;
  else if (!live.state && live.error) {
    body = <div className="pp-problem" role="alert"><p>We could not load this match.</p><button type="button" className="pp-button-quiet" onClick={live.retry}>Try again</button></div>;
  } else if (!status.open) body = <p className="pp-closed">{closedText(status.reason)}</p>;
  else {
    const { innings, over } = status.window;
    const team = live.state?.complete ? 'Next match, first innings'
      : live.state?.innings.find((c) => c.innings === innings)?.battingTeam ?? (innings === 1 ? 'First innings' : 'Second innings');
    body = (
      <form onSubmit={submit}>
        <p className="pp-question" id={`${id}-q`}>Over {over}: how many runs?</p>
        <p className="pp-meta">{team} · <strong>{lockText(status.ballsLeft)}</strong></p>
        <div className="pp-choices" role="radiogroup" aria-labelledby={`${id}-q`} aria-describedby={`${id}-help`}>
          {BUCKETS.map((b) => (
            <label key={b} className="pp-choice" data-checked={chosen === b || undefined} data-locked={pick ? true : undefined}>
              <input type="radio" name={`${id}-bucket`} value={b} checked={chosen === b} disabled={pick !== null || saving}
                aria-label={`${bucketText(b)} runs`} onChange={() => { setDraft({ key, bucket: b }); setNotice(null); }} />
              <span className="pp-range">{b.replace('-', '–')}</span>
              <span className="pp-unit">{chosen === b ? <><Tick /> {pick ? 'Locked in' : 'Your pick'}</> : 'runs'}</span>
            </label>
          ))}
        </div>
        <p className="pp-help" id={`${id}-help`}>Right range: 10 points. Next range along: 3 points.</p>
        {pick
          ? <p className="pp-locked" role="status">You said {bucketText(pick.bucket)} for over {over}. The result shows here when it is bowled.</p>
          : <button type="submit" className="pp-button" disabled={!chosen || saving}>
              {saving ? 'Saving…' : !chosen ? 'Choose a range' : user ? `Lock in ${bucketText(chosen)}` : 'Sign in to lock it in'}
            </button>}
      </form>
    );
  }

  return (
    <section className="pp-panel" aria-labelledby={`${id}-title`}>
      <h2 className="pp-title" id={`${id}-title`}>Predict the next over</h2>
      {body}
      <p className="pp-notice" role="alert">{notice}</p>
      {playing && playingPick && (
        <p className="pp-playing">Over {playing.over} now: {plural(playing.runs, 'run')} so far. You said {bucketText(playingPick.bucket)}.</p>
      )}
      <div role="status">
        {latest && <p className="pp-result" data-points={latest.points ?? undefined}>{resultText(latest)}</p>}
      </div>
      {user && loadFailed && (
        <div className="pp-problem"><p>We could not load your earlier picks.</p><button type="button" className="pp-button-quiet" onClick={reload}>Try again</button></div>
      )}
      {settled.length > 1 && (
        <>
          <h3 className="pp-subtitle">Your recent picks</h3>
          <table className="pp-table">
            <thead><tr><th scope="col">Over</th><th scope="col">You said</th><th scope="col">Runs</th><th scope="col">Points</th></tr></thead>
            <tbody>
              {settled.slice(0, RECENT).map((p) => (
                <tr key={p.id}>
                  <th scope="row">{p.over}<span className="pp-innings"> {p.innings === 1 ? '1st' : '2nd'} inns</span></th>
                  <td>{p.bucket.replace('-', '–')}</td>
                  <td>{p.actualRuns ?? 'Not bowled'}</td>
                  <td><strong>{p.status === 'void' ? '–' : p.points}</strong></td>
                </tr>
              ))}
            </tbody>
          </table>
        </>
      )}
    </section>
  );
}

function Tick() {
  return <svg width="14" height="14" viewBox="0 0 16 16" fill="none" stroke="currentColor" strokeWidth="2.5" aria-hidden="true"><path d="M2.5 8.5l3.5 3.5 7.5-8" /></svg>;
}
