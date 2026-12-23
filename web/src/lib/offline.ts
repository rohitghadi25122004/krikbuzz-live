/** The last score seen, kept on the device so a reopened app has something to show without a network. */
import type { Ball, MatchState, MatchSummary } from '../../../shared/protocol.ts';

export interface SavedMatch { match: MatchSummary | null; state: MatchState; balls: Ball[] }

const KEEP_BALLS = 60;
const key = (matchId: string): string => `kb-match-1:${matchId}`;

export function saveMatch(matchId: string, saved: SavedMatch): void {
  try {
    localStorage.setItem(key(matchId), JSON.stringify({ ...saved, balls: saved.balls.slice(-KEEP_BALLS) }));
  } catch { /* storage full or blocked: live scores still work */ }
}

export function readMatch(matchId: string): SavedMatch | null {
  try {
    const saved = JSON.parse(localStorage.getItem(key(matchId)) ?? 'null') as SavedMatch | null;
    return saved?.state?.matchId === matchId && Array.isArray(saved.balls) ? saved : null;
  } catch { return null; }
}

export function registerServiceWorker(): void {
  if (!import.meta.env.PROD || !('serviceWorker' in navigator)) return;
  window.addEventListener('load', () => {
    navigator.serviceWorker.register('/sw.js').catch((err: unknown) => console.warn('Offline mode is not available:', err));
  });
}
