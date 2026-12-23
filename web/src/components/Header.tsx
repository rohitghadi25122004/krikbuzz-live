import { useAuth } from '../lib/auth.tsx';

export function Header({ onMatches }: { onMatches: () => void }) {
  const { user, promptLogin, logout } = useAuth();
  return (
    <header className="top">
      <a className="brand" href="/" aria-label="Krikbuzz Live, home">
        <svg width="28" height="28" viewBox="0 0 28 28" aria-hidden="true">
          <circle cx="14" cy="14" r="13" className="brand-ball" />
          <g className="brand-seam" transform="rotate(35 14 14)"><path d="M12 1.5c2 8 2 17 0 25M16.5 1.5c2 8 2 17 0 25" /></g>
        </svg>
        <span>Krikbuzz <b>Live</b></span>
      </a>
      <button type="button" className="text-button" onClick={onMatches}>Matches</button>
      {user && <span className="top-name">{user.name}</span>}
      {user
        ? <button type="button" className="text-button" onClick={logout}>Sign out</button>
        : <button type="button" className="text-button" onClick={promptLogin}>Sign in</button>}
    </header>
  );
}
