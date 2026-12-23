import { createContext, useCallback, useContext, useEffect, useMemo, useState } from 'react';
import type { ReactNode } from 'react';
import type { User } from '../../../shared/protocol.ts';
import type { AuthState } from '../contracts.ts';
import { AuthSheet } from '../components/AuthSheet.tsx';
import { api, setToken, setUnauthorizedHandler } from './api.ts';

interface Session { token: string; user: User }
const KEY = 'kb-session';

function readSession(): Session | null {
  try {
    const saved = JSON.parse(localStorage.getItem(KEY) ?? 'null') as Session | null;
    return saved?.token && saved.user?.id ? saved : null;
  } catch { return null; }
}
function writeSession(session: Session | null): void {
  try {
    if (session) localStorage.setItem(KEY, JSON.stringify(session)); else localStorage.removeItem(KEY);
  } catch { /* storage blocked: signed in until the page closes */ }
}

const Context = createContext<AuthState | null>(null);

export function AuthProvider({ children }: { children: ReactNode }) {
  const [session, setSession] = useState<Session | null>(() => {
    const saved = readSession();
    // Before any child effect runs, so their first requests are signed.
    setToken(saved?.token ?? null);
    return saved;
  });
  const [asking, setAsking] = useState(false);

  const change = useCallback((next: Session | null) => {
    setToken(next?.token ?? null);
    writeSession(next);
    setSession(next);
  }, []);

  useEffect(() => {
    setUnauthorizedHandler(() => change(null));
    // A saved session may have expired: a 401 here signs out. Being offline does not.
    if (readSession()) {
      api<{ user: User }>('/api/auth/me')
        .then(({ user }) => setSession((s) => {
          if (!s || s.user.id !== user.id) return s;
          const fresh = { ...s, user };
          writeSession(fresh);
          return fresh;
        }))
        .catch(() => {});
    }
    return () => setUnauthorizedHandler(() => {});
  }, [change]);

  const value = useMemo<AuthState>(() => ({
    user: session?.user ?? null,
    token: session?.token ?? null,
    async login(email, password) { change(await api<Session>('/api/auth/login', { method: 'POST', body: { email, password } })); },
    async signup(name, email, password) { change(await api<Session>('/api/auth/signup', { method: 'POST', body: { name, email, password } })); },
    logout() { change(null); },
    promptLogin() { setAsking(true); },
  }), [session, change]);

  return (
    <Context value={value}>
      {children}
      {asking && <AuthSheet login={value.login} signup={value.signup} onClose={() => setAsking(false)} />}
    </Context>
  );
}

export function useAuth(): AuthState {
  const value = useContext(Context);
  if (!value) throw new Error('useAuth needs an AuthProvider above it');
  return value;
}
