import { useCallback, useEffect, useState } from 'react';
import type { MatchSummary } from '../../../shared/protocol.ts';
import { api } from '../lib/api.ts';
import { useAuth } from '../lib/auth.tsx';
import { EmptyState, ErrorState, Sheet, Skeleton } from './States.tsx';

const STATUS: Record<MatchSummary['status'], string> = { scheduled: 'Not started', live: 'Live', paused: 'Paused', complete: 'Finished' };
const message = (err: unknown): string => (err instanceof Error ? err.message : 'Try again.');

function line(m: MatchSummary): string {
  if (m.result) return m.result;
  if (!m.score || !m.battingTeam) return `${m.teams[0].name} v ${m.teams[1].name}`;
  return `${m.battingTeam} ${m.score.runs}/${m.score.wickets} (${m.score.overs})`;
}

export function MatchList({ current, onSelect, onClose }: { current: string; onSelect: (id: string) => void; onClose: () => void }) {
  const { user } = useAuth();
  const [matches, setMatches] = useState<MatchSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [starting, setStarting] = useState<string | null>(null);
  const [startError, setStartError] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setMatches((await api<{ matches: MatchSummary[] }>('/api/matches')).matches);
      setError(null);
    } catch (err) { setError(message(err)); }
  }, []);
  useEffect(() => {
    void load();
    const timer = setInterval(() => void load(), 10_000);
    return () => clearInterval(timer);
  }, [load]);

  async function start(id: string, close: () => void) {
    if (starting) return;
    setStarting(id);
    setStartError(null);
    try {
      await api(`/api/matches/${encodeURIComponent(id)}/simulate`, { method: 'POST', body: { action: 'start' } });
      onSelect(id);
      close();
    } catch (err) { setStartError(message(err)); setStarting(null); }
  }

  return (
    <Sheet title="Matches" onClose={onClose}>
      {(close) => (
        <>
          {!matches && !error && <Skeleton rows={2} label="Loading matches" />}
          {!matches && error && <ErrorState title="The match list did not load" message={error} onRetry={() => { setError(null); void load(); }} />}
          {matches?.length === 0 && <EmptyState title="No matches yet" />}
          {matches && matches.length > 0 && (
            <ul className="matches">
              {matches.map((m) => (
                <li key={m.id}>
                  <button type="button" className="match" aria-current={m.id === current || undefined} onClick={() => { onSelect(m.id); close(); }}>
                    <span className="match-title">{m.title}</span>
                    <span className="match-status" data-status={m.status}>{STATUS[m.status]}</span>
                    <span className="match-line">{line(m)}</span>
                  </button>
                  {user?.role === 'admin' && m.status === 'scheduled' && (
                    <button type="button" className="button" aria-label={`Start match: ${m.title}`} aria-disabled={starting !== null} onClick={() => void start(m.id, close)}>
                      {starting === m.id ? 'Starting…' : 'Start match'}
                    </button>
                  )}
                </li>
              ))}
            </ul>
          )}
          <p className="form-error" role="alert">{startError}</p>
        </>
      )}
    </Sheet>
  );
}
