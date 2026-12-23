import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { applyBall } from '../../../shared/scoring.ts';
import type { Ball, ChatMessage, InningsSummary, LeaderboardEntry, MatchState, MatchSummary, ServerMessage } from '../../../shared/protocol.ts';
import { ApiFailure } from '../contracts.ts';
import type { Connection, LiveMatch } from '../contracts.ts';
import { apiWithSource } from './api.ts';
import { readMatch, saveMatch } from './offline.ts';
import type { SavedMatch } from './offline.ts';

export const SILENCE_MS = 10_000;
/** A scheduled, paused or finished match has nothing to say, so only check on it now and then. */
export const IDLE_CHECK_MS = 60_000;
const BACKOFF_BASE_MS = 500;
const BACKOFF_MAX_MS = 15_000;
const REPLAY_RENDER_MS = 100;
/** About one innings on first load. */
const FIRST_BALLS = 130;
const MAX_BALLS = 300;
const MAX_CHAT = 200;

export interface SocketLike {
  onmessage: ((event: { data: unknown }) => void) | null;
  onclose: (() => void) | null;
  close(): void;
}
export interface LiveDeps {
  get<T>(path: string): Promise<{ data: T; cached: boolean }>;
  openSocket(path: string): SocketLike;
  read(matchId: string): SavedMatch | null;
  save(matchId: string, saved: SavedMatch): void;
  isOnline(): boolean;
  random(): number;
}
export interface LiveSnapshot extends Omit<LiveMatch, 'retry' | 'addChat'> { match: MatchSummary | null }

export function backoffMs(attempt: number, random: number): number {
  const ceiling = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * 2 ** attempt);
  return ceiling / 2 + (ceiling / 2) * random;
}

/**
 * Keeps one match up to date. No DOM: the browser parts come in through `deps`.
 * The rule it protects: state only moves by applying the ball numbered lastSeq + 1.
 */
export class LiveEngine {
  private readonly matchId: string;
  private readonly deps: LiveDeps;
  private readonly listeners = new Set<() => void>();
  private snap: LiveSnapshot = {
    match: null, state: null, balls: [], connection: 'connecting', online: 0, chat: [], leaderboard: [], summaries: [],
    settledKey: '', loading: true, error: null,
  };
  private running = false;
  /** Bumped on every (re)load and stop, so answers to older requests are dropped. */
  private epoch = 0;
  private socket: SocketLike | null = null;
  private replaying = false;
  private wasLive = false;
  /** Something other than balls may have been missed (chat, commentary, points). */
  private stale = false;
  private mustReload = false;
  private attempt = 0;
  private refreshes = 0;
  private lastMessageAt = 0;
  private retryTimer: ReturnType<typeof setTimeout> | undefined;
  private silenceTimer: ReturnType<typeof setTimeout> | undefined;
  private renderTimer: ReturnType<typeof setTimeout> | undefined;
  /** Commentary that overtook its ball. */
  private readonly early = new Map<number, { text: string; source: 'ai' | 'template' }>();

  constructor(matchId: string, deps: LiveDeps) { this.matchId = matchId; this.deps = deps; }

  readonly subscribe = (fn: () => void): (() => void) => {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
  };
  readonly getSnapshot = (): LiveSnapshot => this.snap;

  start(): void {
    if (this.running) return;
    this.running = true;
    void this.load();
  }

  stop(): void {
    this.running = false;
    this.epoch++;
    this.dropSocket();
    clearTimeout(this.retryTimer);
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
  }

  readonly retry = (): void => {
    this.attempt = 0;
    void this.load();
  };

  readonly addChat = (message: ChatMessage): void => {
    this.patch({ chat: mergeChat(this.snap.chat, [message]) });
  };

  /** The device says it is back (online, or the page is visible again): do not sit out a backoff. */
  wake(): void {
    if (!this.running || (this.snap.loading && !this.snap.error)) return;
    const quietFor = Date.now() - this.lastMessageAt;
    if (this.socket && quietFor < SILENCE_MS) return;
    if (this.socket && !this.expectsBalls()) { void this.checkIdle(); return; }
    this.attempt = 0;
    this.connect();
  }

  wentOffline(): void {
    if (!this.running || !this.snap.state) return;
    this.lost();
  }

  private patch(change: Partial<LiveSnapshot>): void {
    this.snap = { ...this.snap, ...change };
    if (!this.replaying) { this.notify(); return; }
    // A long replay is hundreds of balls at once; draw it a few times, not hundreds.
    this.renderTimer ??= setTimeout(() => this.notify(), REPLAY_RENDER_MS);
  }

  private notify(): void {
    clearTimeout(this.renderTimer);
    this.renderTimer = undefined;
    for (const fn of this.listeners) fn();
  }

  private get base(): string { return `/api/matches/${encodeURIComponent(this.matchId)}`; }
  private get lastSeq(): number { return this.snap.state?.lastSeq ?? 0; }

  private expectsBalls(): boolean {
    const { match, state } = this.snap;
    return match?.status === 'live' && !(state?.complete && !match.loop);
  }

  // ---- loading over HTTP

  /** `quiet` retries leave an error message on screen instead of flashing the skeleton. */
  private async load(quiet = false): Promise<void> {
    if (!this.running) return;
    const epoch = ++this.epoch;
    clearTimeout(this.retryTimer);
    this.dropSocket();
    this.mustReload = false;
    if (!quiet) this.patch({ loading: this.snap.state === null, error: null });
    this.patch({ connection: this.downState() });

    const saved = this.deps.read(this.matchId);
    try {
      const { data, cached } = await this.deps.get<{ match: MatchSummary; state: MatchState }>(this.base);
      if (epoch !== this.epoch) return;
      if (cached) this.stale = true;
      // The network copy is always right, even when it is behind us. An offline copy may be older than our own.
      if (cached && saved && saved.state.lastSeq > data.state.lastSeq) this.adopt(saved);
      else this.adopt({ match: data.match, state: data.state, balls: data.state.currentOver });
    } catch (err) {
      if (epoch !== this.epoch) return;
      this.stale = true;
      const gone = err instanceof ApiFailure && err.status === 404;
      if (!gone && !this.snap.state && saved) this.adopt(saved);
      if (gone || !this.snap.state) {
        const message = err instanceof Error ? err.message : 'Could not load this match.';
        this.patch({ loading: false, error: message, ...(gone ? { state: null, balls: [] } : {}) });
        if (!gone) { this.mustReload = true; this.scheduleConnect(); }
        return;
      }
    }
    this.connect();
    void this.loadBalls(Math.max(0, this.lastSeq - FIRST_BALLS), '');
    void this.loadExtras();
  }

  private adopt({ match, state, balls }: SavedMatch): void {
    const sameGame = this.snap.state?.game === state.game && this.snap.state.lastSeq <= state.lastSeq;
    const known = sameGame ? this.snap.balls : [];
    this.patch({
      match, state, loading: false, error: null,
      balls: mergeBalls(known, balls, state),
    });
    this.save();
  }

  /** Fills in the ball list only. Balls newer than the state are left to the socket, which sends them in order. */
  private async loadBalls(since: number, extra: '' | '&patch=1'): Promise<void> {
    const epoch = this.epoch;
    try {
      const { data } = await this.deps.get<{ balls: Ball[] }>(`${this.base}/balls?since=${since}${extra}`);
      if (epoch !== this.epoch || !this.snap.state) return;
      this.patch({ balls: mergeBalls(this.snap.balls, data.balls, this.snap.state) });
    } catch { this.stale = true; }
  }

  private async loadExtras(): Promise<void> {
    const epoch = this.epoch;
    const get = async <T>(path: string, use: (data: T) => void): Promise<void> => {
      try {
        const { data } = await this.deps.get<T>(this.base + path);
        if (epoch === this.epoch) use(data);
      } catch { this.stale = true; }
    };
    await Promise.all([
      get<{ messages: ChatMessage[] }>('/chat', (d) => this.patch({ chat: mergeChat(this.snap.chat, d.messages) })),
      get<{ leaderboard: LeaderboardEntry[] }>('/leaderboard', (d) => this.patch({ leaderboard: d.leaderboard })),
      get<{ summaries: InningsSummary[] }>('/summaries', (d) => this.patch({ summaries: d.summaries.reduce(mergeSummary, this.snap.summaries) })),
    ]);
  }

  /** After a break: balls were replayed, but everything else has to be asked for again. */
  private refresh(): void {
    this.stale = false;
    this.patch({ settledKey: `refresh-${++this.refreshes}` });
    void this.loadExtras();
    void this.loadMatch();
    const bare = this.snap.balls.find((b) => b.commentary === null);
    if (bare) void this.loadBalls(bare.seq - 1, '&patch=1');
  }

  private async loadMatch(): Promise<MatchSummary | null> {
    const epoch = this.epoch;
    try {
      const { data, cached } = await this.deps.get<{ match: MatchSummary }>(this.base);
      if (epoch !== this.epoch || cached) return null;
      this.patch({ match: data.match });
      this.armSilence();
      return data.match;
    } catch { return null; }
  }

  // ---- socket

  private downState(): Connection {
    if (!this.deps.isOnline()) return 'offline';
    return this.wasLive || this.stale ? 'reconnecting' : 'connecting';
  }

  private connect(): void {
    if (!this.running) return;
    clearTimeout(this.retryTimer);
    if (this.mustReload || !this.snap.state) { void this.load(true); return; }
    this.dropSocket();
    this.patch({ connection: this.downState() });
    this.replaying = true;
    this.lastMessageAt = Date.now();
    const socket = this.deps.openSocket(`/ws?matchId=${encodeURIComponent(this.matchId)}&since=${this.lastSeq}`);
    this.socket = socket;
    socket.onmessage = (event) => {
      if (this.socket !== socket) return;
      let message: ServerMessage;
      try { message = JSON.parse(String(event.data)) as ServerMessage; } catch { return; }
      this.lastMessageAt = Date.now();
      this.handle(message);
      if (this.socket === socket) this.armSilence();
    };
    socket.onclose = () => { if (this.socket === socket) this.lost(); };
    this.armSilence();
  }

  private dropSocket(): void {
    clearTimeout(this.silenceTimer);
    const old = this.socket;
    this.socket = null;
    this.replaying = false;
    if (!old) return;
    old.onmessage = null;
    old.onclose = null;
    old.close();
  }

  private lost(): void {
    this.dropSocket();
    this.stale = true;
    this.patch({ connection: this.downState() });
    this.scheduleConnect();
  }

  private scheduleConnect(): void {
    clearTimeout(this.retryTimer);
    this.retryTimer = setTimeout(() => this.connect(), backoffMs(this.attempt++, this.deps.random()));
  }

  private armSilence(): void {
    clearTimeout(this.silenceTimer);
    if (!this.socket) return;
    // A phone can lose its network without the socket ever closing; silence is the only sign.
    if (this.replaying || this.expectsBalls()) {
      this.silenceTimer = setTimeout(() => {
        this.stale = true;
        // The first retry is immediate; if that is silent too, back off.
        if (this.replaying) this.lost(); else this.connect();
      }, SILENCE_MS);
    } else {
      this.silenceTimer = setTimeout(() => void this.checkIdle(), IDLE_CHECK_MS);
    }
  }

  private async checkIdle(): Promise<void> {
    const match = await this.loadMatch();
    if (!this.running || !this.socket) return;
    if (!match || match.lastSeq > this.lastSeq) { this.stale = true; this.connect(); }
  }

  // ---- messages

  private handle(message: ServerMessage): void {
    switch (message.type) {
      case 'ball': this.onBall(message); break;
      case 'replay_complete': this.onReplayed(message.lastSeq); break;
      case 'commentary': this.onCommentary(message.seq, message.text, message.source); break;
      case 'chat': this.addChat(message.message); break;
      case 'over_result': this.patch({ settledKey: `${message.game}-${message.innings}-${message.over}` }); break;
      case 'leaderboard': this.patch({ leaderboard: message.entries }); break;
      case 'summary': this.patch({ summaries: mergeSummary(this.snap.summaries, message.summary) }); break;
      case 'presence': this.patch({ online: message.online }); break;
    }
  }

  private onBall(ball: Ball): void {
    const { state, match } = this.snap;
    if (!state) return;
    if (ball.seq <= state.lastSeq) {
      const newest = this.snap.balls.at(-1);
      // A brand new ball with an old number: the server's data was reset, so ours is from another life.
      if (!this.replaying && newest && ball.ts > newest.ts) this.reloadSoon();
      return;
    }
    if (ball.seq > state.lastSeq + 1) {
      // A hole in the replay itself means those balls are no longer stored: start from the current score.
      if (this.replaying) this.reloadSoon();
      else { this.stale = true; this.connect(); }
      return;
    }
    const early = this.early.get(ball.seq);
    const full = early ? { ...ball, commentary: early.text, commentarySource: early.source } : ball;
    this.early.clear();
    const next = applyBall(state, full);
    this.patch({
      state: next,
      balls: mergeBalls(ball.game === state.game ? this.snap.balls : [], [full], next),
      match: match && { ...match, status: next.complete && !match.loop ? 'complete' : 'live', game: next.game, lastSeq: next.lastSeq, result: next.result },
    });
    if (!this.replaying) this.save();
  }

  private onReplayed(serverSeq: number): void {
    this.replaying = false;
    if (serverSeq < this.lastSeq) { this.reloadSoon(); return; }
    this.attempt = 0;
    const missed = this.stale;
    this.wasLive = true;
    this.patch({ connection: 'live' });
    this.save();
    if (missed) this.refresh();
  }

  private reloadSoon(): void {
    this.mustReload = true;
    this.lost();
  }

  private onCommentary(seq: number, text: string, source: 'ai' | 'template'): void {
    if (seq > this.lastSeq) { this.early.set(seq, { text, source }); return; }
    if (!this.snap.balls.some((b) => b.seq === seq)) return;
    this.patch({ balls: this.snap.balls.map((b) => (b.seq === seq ? { ...b, commentary: text, commentarySource: source } : b)) });
  }

  private save(): void {
    const { match, state, balls } = this.snap;
    if (state) this.deps.save(this.matchId, { match, state, balls });
  }
}

/** Balls of the state's game up to its lastSeq, in order, once each. A copy with commentary beats one without. */
export function mergeBalls(have: Ball[], more: Ball[], state: Pick<MatchState, 'game' | 'lastSeq'>): Ball[] {
  const bySeq = new Map(have.map((b) => [b.seq, b]));
  for (const ball of more) {
    if (ball.game !== state.game || ball.seq > state.lastSeq) continue;
    const old = bySeq.get(ball.seq);
    if (!old || (old.commentary === null && ball.commentary !== null)) bySeq.set(ball.seq, ball);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq).slice(-MAX_BALLS);
}

function mergeChat(have: ChatMessage[], more: ChatMessage[]): ChatMessage[] {
  const byId = new Map(have.map((m) => [m.id, m]));
  for (const m of more) byId.set(m.id, m);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-MAX_CHAT);
}

/** Keeps the summaries of the newest game that has any. */
function mergeSummary(have: InningsSummary[], one: InningsSummary): InningsSummary[] {
  const newest = Math.max(one.game, ...have.map((s) => s.game));
  return [...have.filter((s) => s.innings !== one.innings || s.game !== one.game), one]
    .filter((s) => s.game === newest)
    .sort((a, b) => a.innings - b.innings);
}

const browserDeps: LiveDeps = {
  get: (path) => apiWithSource(path),
  openSocket: (path) => new WebSocket(`${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`) as SocketLike,
  read: readMatch,
  save: saveMatch,
  isOnline: () => navigator.onLine,
  random: Math.random,
};

export function useLiveMatch(matchId: string): LiveMatch & { match: MatchSummary | null } {
  const engine = useMemo(() => new LiveEngine(matchId, browserDeps), [matchId]);
  useEffect(() => {
    const wake = (): void => { if (document.visibilityState === 'visible') engine.wake(); };
    const offline = (): void => engine.wentOffline();
    engine.start();
    window.addEventListener('online', wake);
    window.addEventListener('pageshow', wake);
    window.addEventListener('offline', offline);
    document.addEventListener('visibilitychange', wake);
    return () => {
      engine.stop();
      window.removeEventListener('online', wake);
      window.removeEventListener('pageshow', wake);
      window.removeEventListener('offline', offline);
      document.removeEventListener('visibilitychange', wake);
    };
  }, [engine]);
  const snap = useSyncExternalStore(engine.subscribe, engine.getSnapshot);
  return useMemo(() => ({ ...snap, retry: engine.retry, addChat: engine.addChat }), [snap, engine]);
}
