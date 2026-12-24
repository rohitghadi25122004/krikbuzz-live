/** Internal module contracts. Each factory lives in the file named in its comment. */
import type { Router } from 'express';
import type { Server } from 'node:http';
import type { Ball, Bucket, ChatMessage, InningsSummary, LeaderboardEntry, MatchState, MatchSummary, Prediction, PredictionWindow, Role, ServerMessage, User } from '../../shared/protocol.ts';

/** config.ts: loadConfig(env = process.env): Config */
export interface LlmProviderConfig { name: string; baseUrl: string; apiKey: string; model: string }
export interface Config {
  port: number; databaseUrl: string | null; /** PGlite dir, or 'memory://' */ dataDir: string; redisUrl: string | null;
  jwtSecret: string | null; adminEmail: string | null; adminPassword: string | null;
  ballIntervalMs: number; oversPerInnings: number; /** Old demo games kept before pruning. */ keepGames: number;
  llmProviders: LlmProviderConfig[]; vapidSubject: string; instanceId: string; webDist: string;
  /** Reverse proxies in front of this server; 0 = X-Forwarded-For is ignored. */ trustedHops: number;
  /** false in tests that drive the runner by hand. */ autoStart: boolean;
}

/** db/index.ts: createDb(config): Promise<Db>. pg when databaseUrl is set, else PGlite. Applies schema.sql. */
export interface Queryable { query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]> }
export interface Db extends Queryable { tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>; close(): Promise<void> }

/** Throw anywhere in a route: becomes status + {error, code}. Class HttpError is in server/src/errors.ts. */

/** services/repo.ts: createRepo(db): Repo */
export interface MatchRow { id: string; title: string; status: 'scheduled' | 'live' | 'paused' | 'complete'; loop: boolean; overs: number; teams: MatchState['teams']; current_game: number; last_seq: number; interval_ms: number }
export interface Repo {
  getMatch(id: string): Promise<MatchRow | null>;
  listMatches(): Promise<MatchSummary[]>;
  /** Balls with seq > since, ascending, all of them; commentary columns merged into the payload. */
  ballsSince(matchId: string, since: number, /** Only the first `limit` of them. */ limit?: number): Promise<Ball[]>;
  /** Balls of one game, ascending. */
  ballsOfGame(matchId: string, game: number): Promise<Ball[]>;
  /** Current game reduced from stored balls. */
  getState(matchId: string): Promise<MatchState | null>;
  /** One tx: SELECT matches row FOR UPDATE, verify ball.seq === last_seq + 1 (else throw), insert, bump last_seq/current_game. */
  appendBall(ball: Ball): Promise<void>;
  setCommentary(matchId: string, seq: number, text: string, source: 'ai' | 'template'): Promise<void>;
  setMatch(id: string, patch: Partial<Pick<MatchRow, 'status' | 'interval_ms'>>): Promise<void>;
  saveSummary(s: InningsSummary): Promise<void>;
  /** Summaries of the current game, or the previous one if the current has none. */
  getSummaries(matchId: string): Promise<InningsSummary[]>;
  /** Delete balls/pending data of games older than current_game - keepGames. Scored predictions stay. */
  prune(matchId: string, keepGames: number): Promise<void>;
}

/** realtime/bus.ts: createBus(config): Promise<Bus>. In-process, or Redis pub/sub when redisUrl is set. */
export interface Bus { publish(matchId: string, msg: ServerMessage): Promise<void>; subscribe(fn: (matchId: string, msg: ServerMessage) => void): void; close(): Promise<void>;
  /** Tells the other instances which matches have viewers here; repeat it, it is forgotten after a few seconds. Missing when there are none to tell. */
  announceWatched?(matchIds: string[]): void;
  /** True if another instance said so recently. */ watchedElsewhere?(matchId: string): boolean }
/** realtime/rate-limit.ts: createRateLimiter(config): RateLimiter. Sliding window; memory, or Redis when set. */
export interface RateLimiter { /** true if allowed (and recorded). */ hit(key: string, limit: number, windowMs: number): Promise<{ ok: boolean; retryAfterMs: number }>; close(): Promise<void> }
/** realtime/hub.ts: createHub({repo, bus}): Hub. */
export interface Hub { attach(server: Server): void; /** Sockets on this instance. */ online(matchId: string): number; /** Is anyone watching, on any instance? */ isWatched(matchId: string): boolean; close(): Promise<void> }

/** sim/runner.ts: createRunner({db, repo, bus, config}): Runner */
export interface SimulateOptions { action?: 'start' | 'pause' | 'resume'; intervalMs?: number; /** Force the next delivery. */ next?: 'wicket' | 'four' | 'six' }
export interface Runner {
  /** Take/renew the lease and run every live match. Only the leaseholder bowls. */
  start(): Promise<void>;
  simulate(matchId: string, opts: SimulateOptions): Promise<{ status: string; matchId: string; intervalMs: number; lastSeq: number }>;
  /** Bowl exactly one ball now: persist -> publish -> listeners. Used by the loop and by tests. */
  bowlOnce(matchId: string): Promise<Ball>;
  /** Called AFTER publish, on the leader only, never awaited by the loop; errors are caught and logged. */
  onBall(fn: (ball: Ball) => void | Promise<void>): void;
  stop(): Promise<void>;
}

/** ai/llm.ts: createLlm(config.llmProviders): Llm. OpenAI-compatible chat completions; tries providers in order. */
/** Who a call is for: each purpose has its own share of the call budget. Default 'ask', the smallest one open to the public. */
export type LlmPurpose = 'commentary' | 'moderation' | 'ask' | 'summary';
export interface Llm { readonly enabled: boolean; /** Rejects on timeout / all providers failing / disabled. */ complete(o: { system: string; user: string; json?: boolean; maxTokens?: number; temperature?: number; timeoutMs?: number; purpose?: LlmPurpose }): Promise<string> }
/** ai/commentary.ts: createCommentator({llm, repo, bus}): Commentator */
export interface Commentator { onBall(ball: Ball): void; close(): Promise<void> }
/** ai/moderation.ts: createModerator({llm}): Moderator */
export interface Moderator { check(text: string): Promise<{ allowed: boolean; reason: string | null; by: 'rules' | 'ai' }> }
/** ai/ask.ts: createAsker({llm, repo}): Asker */
export interface Asker { ask(matchId: string, question: string): Promise<{ answer: string; grounded: boolean; intent: string }> }
/** ai/summary.ts: createSummarizer({llm, repo, bus}): Summarizer. Acts when ball.inningsComplete. */
export interface Summarizer { onBall(ball: Ball): Promise<void> }

/** services/predictions.ts: createPredictions({db, repo, bus}): Predictions */
export interface Predictions {
  create(matchId: string, userId: string, body: { innings: number; over: number; bucket: Bucket }): Promise<Prediction>;
  mine(matchId: string, userId: string): Promise<Prediction[]>;
  leaderboard(matchId: string, limit?: number): Promise<LeaderboardEntry[]>;
  window(matchId: string): Promise<PredictionWindow | null>;
  /** Settles on overComplete/inningsComplete, publishes over_result + leaderboard. Idempotent. */
  onBall(ball: Ball): Promise<void>;
  /** At boot: settle anything a crash left pending. */
  recover(matchId: string): Promise<void>;
}
/** services/chat.ts: createChat({db, repo, bus, moderator, limiter}): Chat */
export interface Chat { send(matchId: string, user: User, text: string): Promise<ChatMessage>; recent(matchId: string, limit?: number): Promise<ChatMessage[]> }
/** services/push.ts: createPush({db, config}): Promise<Push>. VAPID keys kept in settings. */
export interface Push { publicKey: string; subscribe(matchId: string, userId: string | null, sub: unknown): Promise<void>; unsubscribe(userId: string, endpoint: string): Promise<void>; onBall(ball: Ball): Promise<void> }
/** services/auth.ts: createAuth({db, config}): Promise<Auth>. Seeds the admin from config. */
export interface Auth { signup(b: { email: string; password: string; name: string }): Promise<{ token: string; user: User }>; login(b: { email: string; password: string }): Promise<{ token: string; user: User }>; verify(token: string): Promise<User | null> }

export interface AppContext {
  config: Config; db: Db; repo: Repo; bus: Bus; limiter: RateLimiter; hub: Hub; runner: Runner; llm: Llm;
  commentator: Commentator; moderator: Moderator; asker: Asker; summarizer: Summarizer;
  predictions: Predictions; chat: Chat; push: Push; auth: Auth;
}
/** services/middleware.ts: requireAuth(auth) sets req.user or 401; requireRole(role) → 403 */
declare global { namespace Express { interface Request { user?: User } } }
/** Route files: routes/<name>.ts export (ctx: AppContext) => Router, mounted at /api by app.ts. */
export type RouteFactory = (ctx: AppContext) => Router;
/** app.ts: createApp(config, overrides?: Partial<Pick<AppContext, 'db'|'bus'|'limiter'|'llm'>>): Promise<RunningApp>. index.ts only calls it and handles signals. */
export interface RunningApp { ctx: AppContext; server: Server; /** listen(0) in tests */ listen(port?: number): Promise<number>; close(): Promise<void> }
export type { Role };
