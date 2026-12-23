/** Seams between the app shell (shell agent) and the fan features (features agent). */
import type { ChatMessage, InningsSummary, LeaderboardEntry, MatchState, Ball, User } from '../../shared/protocol.ts';
export type Connection = 'connecting' | 'live' | 'reconnecting' | 'offline';
/** Returned by useLiveMatch(matchId) in web/src/lib/live.ts */
export interface LiveMatch {
  state: MatchState | null; balls: Ball[]; connection: Connection; online: number;
  chat: ChatMessage[]; leaderboard: LeaderboardEntry[]; summaries: InningsSummary[];
  /** Changes each time an over is settled; refetch own predictions on change. */
  settledKey: string; loading: boolean; error: string | null; retry(): void;
  /** Add a message we just sent (deduped by id against the socket echo). */
  addChat(m: ChatMessage): void;
}
/** Returned by useAuth() in web/src/lib/auth.tsx */
export interface AuthState { user: User | null; token: string | null; login(email: string, password: string): Promise<void>; signup(name: string, email: string, password: string): Promise<void>; logout(): void; /** Opens the sign-in sheet. */ promptLogin(): void }
/** web/src/lib/api.ts: api<T>(path, {method?, body?}): Promise<T>; adds the bearer token, throws ApiFailure */
export class ApiFailure extends Error {
  readonly status: number; readonly code: string;
  constructor(status: number, code: string, message: string) { super(message); this.status = status; this.code = code; }
}
/** Props of every feature panel. Files: components/{PredictPanel,Leaderboard,ChatPanel,AskPanel,PushToggle}.tsx, each a named export. */
export interface PanelProps { matchId: string; live: LiveMatch }
