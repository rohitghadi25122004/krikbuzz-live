/**
 * Test target for the contract suite. Boots the real app in-process, or points at a deployed one
 * when TARGET_URL is set. Everything else in tests/contract goes over HTTP and WebSocket only.
 */
import { createHmac, randomUUID } from 'node:crypto';
import WebSocket from 'ws';
import type { Ball, MatchState, MatchSummary, ServerMessage, User } from '../../shared/protocol.ts';
import type { Config, RunningApp } from '../../server/src/types.ts';

export const DEMO = 'demo';
export const FINAL = 'final';
/** Not BASE_URL: Vitest overwrites that with "/" before any test can read it. */
const liveUrl = process.env.TARGET_URL?.trim().replace(/\/+$/, '') || null;
export const external = liveUrl !== null;
/** Pick a duration: the in-process app bowls fast, a deployed one bowls every 2.5 s. */
export const ms = (local: number, remote: number): number => (external ? remote : local);
export const JWT_SECRET = 'contract-suite-secret-not-used-anywhere-else';
const LOCAL_ADMIN = { email: 'admin@example.com', password: 'contract-admin-password' };

export interface Reply<T = any> { status: number; body: T; headers: Headers }
export interface Session { token: string; user: User; email: string; password: string }
export interface Target {
  base: string;
  /** null when targeting a live URL without ADMIN_EMAIL / ADMIN_PASSWORD. */
  admin: { email: string; password: string } | null;
  http<T = any>(method: string, path: string, body?: unknown, token?: string): Promise<Reply<T>>;
  feed(since?: number | string, matchId?: string): Feed;
  signup(name?: string): Promise<Session>;
  match(id?: string): Promise<{ match: MatchSummary; state: MatchState }>;
  balls(since: number, id?: string): Promise<Ball[]>;
  /** The next demo delivery: bowled on demand when booted with autoStart false, else awaited. */
  nextBall(): Promise<Ball>;
  close(): Promise<void>;
}

/** One WebSocket connection that records everything it is sent, in order. */
export class Feed {
  readonly messages: ServerMessage[] = [];
  readonly balls: Ball[] = [];
  readonly opened: Promise<void>;
  readonly closed: Promise<number>;
  private readonly socket: WebSocket;
  private readonly watchers = new Set<() => void>();
  private live = true;

  constructor(url: string) {
    this.socket = new WebSocket(url);
    this.opened = new Promise((resolve, reject) => { this.socket.once('open', () => resolve()); this.socket.once('error', reject); });
    this.opened.catch(() => {});
    this.socket.on('error', () => {});
    this.closed = new Promise((resolve) => this.socket.once('close', (code) => resolve(code)));
    this.socket.on('message', (raw) => {
      if (!this.live) return;
      const message = JSON.parse(String(raw)) as ServerMessage;
      this.messages.push(message);
      if (message.type === 'ball') this.balls.push(message);
      for (const check of [...this.watchers]) check();
    });
  }

  get lastSeq(): number { return this.balls.at(-1)?.seq ?? 0; }

  /** Resolves with the first truthy result of `probe`, re-run on every message. */
  until<T>(probe: () => T | undefined | false | null, timeoutMs: number, what: string): Promise<T> {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.watchers.delete(check); reject(new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`)); }, timeoutMs);
      const check = (): void => {
        const found = probe();
        if (!found) return;
        clearTimeout(timer); this.watchers.delete(check); resolve(found);
      };
      this.watchers.add(check); check();
    });
  }

  message<K extends ServerMessage['type']>(type: K, timeoutMs: number, match: (m: Extract<ServerMessage, { type: K }>) => boolean = () => true): Promise<Extract<ServerMessage, { type: K }>> {
    type Wanted = Extract<ServerMessage, { type: K }>;
    return this.until(() => this.messages.find((m): m is Wanted => m.type === type && match(m as Wanted)), timeoutMs, `a "${type}" message`);
  }

  ballCount(n: number, timeoutMs: number): Promise<true> {
    return this.until(() => (this.balls.length >= n ? true as const : null), timeoutMs, `${n} balls (got ${this.balls.length} at the start)`);
  }

  /** Cut the connection the way a lost network does: no close handshake, and nothing more is recorded. */
  drop(): void { this.live = false; this.socket.terminate(); }
}

export const sleep = (duration: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, duration));

export async function eventually<T>(probe: () => Promise<T | undefined | false | null>, timeoutMs: number, what: string): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const found = await probe();
    if (found) return found;
    if (Date.now() > deadline) throw new Error(`Timed out after ${timeoutMs} ms waiting for ${what}`);
    await sleep(ms(25, 500));
  }
}

const b64 = (value: unknown): string => Buffer.from(JSON.stringify(value)).toString('base64url');
export function decodeJwt(token: string): { header: any; payload: any; signature: string } {
  const [header, payload, signature] = token.split('.');
  if (!header || !payload || !signature) throw new Error('Token is not a three-part JWT');
  return { header: JSON.parse(Buffer.from(header, 'base64url').toString()), payload: JSON.parse(Buffer.from(payload, 'base64url').toString()), signature };
}
export function signJwt(header: unknown, payload: unknown, secret: string | null): string {
  const body = `${b64(header)}.${b64(payload)}`;
  return `${body}.${secret === null ? '' : createHmac('sha256', secret).update(body).digest('base64url')}`;
}

/** Every seq from first to last exactly once, in order. */
export function assertContiguous(balls: Ball[], label: string): void {
  for (let i = 1; i < balls.length; i++) {
    const before = balls[i - 1]!.seq, now = balls[i]!.seq;
    if (now === before + 1) continue;
    const kind = now === before ? 'duplicate' : now < before ? 'reorder' : 'gap';
    throw new Error(`${label}: ${kind} at position ${i}: seq ${before} was followed by ${now}`);
  }
}

export async function startTarget(overrides: Partial<Config> = {}): Promise<Target> {
  let app: RunningApp | null = null;
  let base: string;
  if (liveUrl) {
    base = liveUrl;
  } else {
    const { createApp } = await import('../../server/src/app.ts');
    app = await createApp({
      port: 0, databaseUrl: null, dataDir: 'memory://', redisUrl: null, jwtSecret: JWT_SECRET,
      adminEmail: LOCAL_ADMIN.email, adminPassword: LOCAL_ADMIN.password, ballIntervalMs: 100, oversPerInnings: 20, keepGames: 3,
      llmProviders: [], vapidSubject: 'mailto:test@example.com', instanceId: `test-${randomUUID()}`, trustedHops: 0, webDist: 'web/dist',
      autoStart: true, ...overrides,
    });
    base = `http://127.0.0.1:${await app.listen(0)}`;
  }

  const feeds = new Set<Feed>();
  const env = process.env;
  const remoteAdmin = env.ADMIN_EMAIL && env.ADMIN_PASSWORD ? { email: env.ADMIN_EMAIL, password: env.ADMIN_PASSWORD } : null;
  const manual = app !== null && overrides.autoStart === false;
  let follower: Feed | null = null;
  let followed = 0;

  const target: Target = {
    base,
    admin: external ? remoteAdmin : LOCAL_ADMIN,
    async http(method, path, body, token) {
      const headers: Record<string, string> = {};
      if (body !== undefined) headers['content-type'] = 'application/json';
      if (token) headers.authorization = `Bearer ${token}`;
      const res = await fetch(base + path, { method, headers, body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body) });
      const text = await res.text();
      let parsed: any = text;
      try { parsed = JSON.parse(text); } catch { /* kept as text so the assertion shows what came back */ }
      return { status: res.status, body: parsed, headers: res.headers };
    },
    feed(since, matchId = DEMO) {
      const query = new URLSearchParams({ matchId });
      if (since !== undefined) query.set('since', String(since));
      const feed = new Feed(`${base.replace(/^http/, 'ws')}/ws?${query}`);
      feeds.add(feed);
      return feed;
    },
    async signup(name = 'Test Fan') {
      const email = `fan-${randomUUID()}@example.com`, password = randomUUID();
      const { status, body } = await target.http('POST', '/api/auth/signup', { email, password, name });
      if (status !== 201) throw new Error(`Signup failed: ${status} ${JSON.stringify(body)}`);
      return { ...body, email, password };
    },
    async match(id = DEMO) {
      const { status, body } = await target.http('GET', `/api/matches/${id}`);
      if (status !== 200) throw new Error(`GET match ${id} failed: ${status} ${JSON.stringify(body)}`);
      return body;
    },
    async balls(since, id = DEMO) {
      const { status, body } = await target.http('GET', `/api/matches/${id}/balls?since=${since}`);
      if (status !== 200) throw new Error(`GET balls failed: ${status} ${JSON.stringify(body)}`);
      return body.balls;
    },
    async nextBall() {
      if (manual) return app!.ctx.runner.bowlOnce(DEMO);
      if (!follower) { follower = target.feed(); await follower.opened; }
      const feed = follower;
      const ball = await feed.until(() => feed.balls[followed], ms(5_000, 10_000), 'the next ball');
      // Skip to the newest so callers act on the present, not on a backlog.
      followed = feed.balls.length;
      return feed.balls[followed - 1] ?? ball;
    },
    async close() {
      for (const feed of feeds) feed.drop();
      await app?.close();
    },
  };
  return target;
}
