import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Ball, MatchState, MatchSummary, ServerMessage, Team } from '../../shared/protocol.ts';
import { applyBall, initialState } from '../../shared/scoring.ts';
import { ApiFailure } from '../../web/src/contracts.ts';
import { backoffMs, IDLE_CHECK_MS, LiveEngine, mergeBalls, SILENCE_MS } from '../../web/src/lib/live.ts';
import type { LiveDeps, SocketLike } from '../../web/src/lib/live.ts';
import type { SavedMatch } from '../../web/src/lib/offline.ts';

const team = (name: string, short: string): Team => {
  const players = Array.from({ length: 11 }, (_, i) => `${short} Player ${i + 1}`);
  return { name, short, players, bowlers: players.slice(5) };
};
const TEAMS: [Team, Team] = [team('Harbour Hawks', 'HAW'), team('Valley Vipers', 'VIP')];

/** Every ball is a single off a legal delivery; enough to check order and totals. */
function ballAt(seq: number, extra: Partial<Ball> = {}): Ball {
  const over = Math.floor((seq - 1) / 6) + 1;
  return {
    type: 'ball', matchId: 'demo', seq, game: 1, innings: 1, over, ball: ((seq - 1) % 6) + 1, legal: true,
    battingTeam: 'Harbour Hawks', bowlingTeam: 'Valley Vipers', batter: 'HAW Player 1', nonStriker: 'HAW Player 2', bowler: 'VIP Player 6',
    runsBat: 1, extras: null, runs: 1, wicket: null, newBatter: null,
    score: { runs: seq, wickets: 0, legalBalls: seq, overs: '0.0', runRate: 6 }, target: null,
    overComplete: seq % 6 === 0, overRuns: ((seq - 1) % 6) + 1, inningsComplete: false, matchComplete: false, result: null,
    commentary: `Ball ${seq}`, commentarySource: 'template', ts: new Date(1_700_000_000_000 + seq * 2500).toISOString(), ...extra,
  };
}
const balls = (from: number, to: number): Ball[] => Array.from({ length: to - from + 1 }, (_, i) => ballAt(from + i));
const stateAt = (seq: number): MatchState => balls(1, seq).reduce(applyBall, initialState('demo', 1, TEAMS, 20));

class FakeSocket implements SocketLike {
  onmessage: ((event: { data: unknown }) => void) | null = null;
  onclose: (() => void) | null = null;
  closed = false;
  readonly path: string;
  constructor(path: string) { this.path = path; }
  close(): void { this.closed = true; }
  send(...messages: ServerMessage[]): void { for (const m of messages) this.onmessage?.({ data: JSON.stringify(m) }); }
  replay(from: number, to: number): void { this.send(...balls(from, to), { type: 'replay_complete', lastSeq: to, replayed: to - from + 1 }); }
}

function setup({ seq = 10, status = 'live' as MatchSummary['status'], saved = null as SavedMatch | null } = {}) {
  const sockets: FakeSocket[] = [];
  const server = { seq, status, down: false, cached: false, missing: false, requests: [] as string[], online: true, patch: [] as Ball[] };
  const match = (): MatchSummary => ({
    id: 'demo', title: 'Demo', status: server.status, loop: true, teams: TEAMS, oversPerInnings: 20, game: 1,
    lastSeq: server.seq, score: null, battingTeam: null, innings: 1, target: null, result: null,
  });
  const saves: SavedMatch[] = [];
  const deps: LiveDeps = {
    async get<T>(path: string) {
      server.requests.push(path);
      if (server.missing) throw new ApiFailure(404, 'match_not_found', 'No such match.');
      if (server.down) throw new ApiFailure(0, 'network', 'Could not reach the server.');
      const since = Number(/since=(\d+)/.exec(path)?.[1] ?? 0);
      const data = path.includes('patch=1') ? { balls: server.patch }
        : path.includes('/balls') ? { balls: balls(since + 1, server.seq) }
        : path.endsWith('/chat') ? { messages: [] }
        : path.endsWith('/leaderboard') ? { leaderboard: [] }
        : path.endsWith('/summaries') ? { summaries: [] }
        : { match: match(), state: stateAt(server.seq) };
      return { data: data as T, cached: server.cached };
    },
    openSocket(path) { const s = new FakeSocket(path); sockets.push(s); return s; },
    read: () => saved,
    save: (_id, value) => { saves.push(value); },
    isOnline: () => server.online,
    random: () => 1,
  };
  const engine = new LiveEngine('demo', deps);
  const socket = (): FakeSocket => sockets.at(-1)!;
  const flush = () => vi.advanceTimersByTimeAsync(0);
  const goLive = async () => {
    engine.start();
    await flush();
    socket().send({ type: 'replay_complete', lastSeq: server.seq, replayed: 0 });
    await flush();
  };
  return { engine, sockets, socket, server, saves, flush, goLive, snap: () => engine.getSnapshot() };
}

beforeEach(() => { vi.useFakeTimers(); });
afterEach(() => { vi.useRealTimers(); });

describe('loading', () => {
  it('loads the state and the ball list, then follows the socket from lastSeq', async () => {
    const t = setup();
    t.engine.start();
    expect(t.snap().loading).toBe(true);
    await t.flush();
    expect(t.socket().path).toBe('/ws?matchId=demo&since=10');
    expect(t.snap().connection).toBe('connecting');
    expect(t.snap().balls.map((b) => b.seq)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9, 10]);

    t.socket().replay(11, 12);
    expect(t.snap().connection).toBe('live');
    expect(t.snap().state).toEqual(stateAt(12));
  });

  it('shows an error with nothing saved, retries by itself without flashing the skeleton, and recovers', async () => {
    const t = setup();
    t.server.down = true;
    t.engine.start();
    await t.flush();
    expect(t.snap().error).toMatch(/reach the server/);
    const loading: boolean[] = [];
    t.engine.subscribe(() => loading.push(t.snap().loading));
    t.server.down = false;
    await vi.advanceTimersByTimeAsync(600);
    expect(t.snap().error).toBeNull();
    expect(t.snap().state?.lastSeq).toBe(10);
    expect(loading).not.toContain(true);
  });

  it('gives up on an unknown match', async () => {
    const t = setup();
    t.server.missing = true;
    t.engine.start();
    await vi.advanceTimersByTimeAsync(60_000);
    expect(t.snap().error).toBe('No such match.');
    expect(t.server.requests).toHaveLength(1);
  });

  it('opens the saved score when offline and asks only for what came after it', async () => {
    const t = setup({ saved: { match: null, state: stateAt(8), balls: balls(1, 8) }, seq: 20 });
    t.server.down = true;
    t.server.online = false;
    t.engine.start();
    await t.flush();
    expect(t.snap()).toMatchObject({ loading: false, error: null, connection: 'offline' });
    expect(t.snap().state?.lastSeq).toBe(8);
    expect(t.socket().path).toContain('since=8');

    t.server.down = false;
    t.server.online = true;
    t.socket().replay(9, 20);
    expect(t.snap().connection).toBe('live');
    expect(t.snap().state).toEqual(stateAt(20));
  });

  it('prefers the newer of the service worker copy and the saved score', async () => {
    const t = setup({ saved: { match: null, state: stateAt(15), balls: balls(1, 15) }, seq: 10 });
    t.server.cached = true;
    t.engine.start();
    await t.flush();
    expect(t.snap().state?.lastSeq).toBe(15);
  });
});

describe('order', () => {
  it('ignores balls it has already applied', async () => {
    const t = setup();
    await t.goLive();
    t.socket().send(ballAt(11), ballAt(11), ballAt(9));
    expect(t.snap().state).toEqual(stateAt(11));
    expect(t.snap().balls.filter((b) => b.seq === 11)).toHaveLength(1);
    expect(t.sockets).toHaveLength(1);
  });

  it('never applies a ball after a gap: it reconnects at once from the last good one', async () => {
    const t = setup();
    await t.goLive();
    t.socket().send(ballAt(13));
    expect(t.snap().state?.lastSeq).toBe(10);
    expect(t.sockets).toHaveLength(2);
    expect(t.sockets[0]!.closed).toBe(true);
    expect(t.socket().path).toContain('since=10');
    t.socket().replay(11, 13);
    expect(t.snap().state).toEqual(stateAt(13));
  });

  it('starts again from the current score when the replay itself has a hole', async () => {
    const t = setup();
    await t.goLive();
    t.socket().onclose!();
    t.server.seq = 40;
    await vi.advanceTimersByTimeAsync(600);
    t.socket().send(ballAt(30));
    await vi.advanceTimersByTimeAsync(1100);
    expect(t.snap().state?.lastSeq).toBe(40);
    expect(t.socket().path).toContain('since=40');
  });

  it('starts again when the server was reset and is behind us', async () => {
    const t = setup({ seq: 30 });
    await t.goLive();
    t.socket().onclose!();
    t.server.seq = 3;
    await vi.advanceTimersByTimeAsync(600);
    t.socket().send({ type: 'replay_complete', lastSeq: 3, replayed: 0 });
    await vi.advanceTimersByTimeAsync(1100);
    expect(t.snap().state?.lastSeq).toBe(3);
    expect(t.snap().balls.map((b) => b.seq)).toEqual([1, 2, 3]);
  });

  it('ignores a late message from a socket it has left', async () => {
    const t = setup();
    await t.goLive();
    const handler = t.sockets[0]!.onmessage!;
    t.socket().send(ballAt(13));
    handler({ data: JSON.stringify(ballAt(11)) });
    expect(t.snap().state?.lastSeq).toBe(10);
  });

  it('keeps only the balls of the new game when the demo starts again', async () => {
    const t = setup();
    await t.goLive();
    t.socket().send(ballAt(11, { game: 2, over: 1, ball: 1, battingTeam: 'Valley Vipers', batter: 'VIP Player 1', nonStriker: 'VIP Player 2', bowler: 'HAW Player 6' }));
    expect(t.snap().balls.map((b) => b.seq)).toEqual([11]);
    expect(t.snap().state).toMatchObject({ game: 2, lastSeq: 11 });
    expect(t.snap().state?.innings).toHaveLength(1);
  });
});

describe('connection', () => {
  it('backs off with jitter up to a ceiling', () => {
    expect(backoffMs(0, 0)).toBe(250);
    expect(backoffMs(0, 1)).toBe(500);
    expect(backoffMs(3, 1)).toBe(4000);
    expect(backoffMs(50, 1)).toBe(15_000);
  });

  it('waits longer after each failure and resets once live', async () => {
    const t = setup();
    await t.goLive();
    t.socket().onclose!();
    expect(t.snap().connection).toBe('reconnecting');
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sockets).toHaveLength(2);
    t.socket().onclose!();
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sockets).toHaveLength(2);
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sockets).toHaveLength(3);
    t.socket().replay(11, 11);
    t.socket().onclose!();
    await vi.advanceTimersByTimeAsync(500);
    expect(t.sockets).toHaveLength(4);
  });

  it('replaces a socket that has gone silent, but not one that is talking', async () => {
    const t = setup();
    await t.goLive();
    for (let seq = 11; seq <= 20; seq++) {
      await vi.advanceTimersByTimeAsync(2500);
      t.socket().send(ballAt(seq));
    }
    expect(t.sockets).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(SILENCE_MS);
    expect(t.sockets).toHaveLength(2);
    expect(t.snap().connection).toBe('reconnecting');
    expect(t.socket().path).toContain('since=20');
  });

  it('does not treat a match that has not started as a broken connection', async () => {
    const t = setup({ seq: 0, status: 'scheduled' });
    await t.goLive();
    await vi.advanceTimersByTimeAsync(IDLE_CHECK_MS * 2 + 1000);
    expect(t.sockets).toHaveLength(1);
    expect(t.snap().connection).toBe('live');
    t.server.seq = 4;
    await vi.advanceTimersByTimeAsync(IDLE_CHECK_MS);
    expect(t.sockets).toHaveLength(2);
  });

  it('reconnects at once on wake, and leaves a healthy socket alone', async () => {
    const t = setup();
    await t.goLive();
    t.engine.wake();
    expect(t.sockets).toHaveLength(1);
    t.server.online = false;
    t.engine.wentOffline();
    expect(t.snap().connection).toBe('offline');
    t.server.online = true;
    t.engine.wake();
    expect(t.sockets).toHaveLength(2);
    expect(t.snap().connection).toBe('reconnecting');
  });

  it('stops everything on stop, and can start again', async () => {
    const t = setup();
    await t.goLive();
    t.engine.stop();
    await vi.advanceTimersByTimeAsync(120_000);
    expect(t.sockets).toHaveLength(1);
    expect(t.sockets[0]!.closed).toBe(true);
    t.engine.start();
    await t.flush();
    expect(t.sockets).toHaveLength(2);
  });
});

describe('everything else on the socket', () => {
  it('adds commentary to its ball, also when it arrives first', async () => {
    const t = setup();
    await t.goLive();
    t.socket().send(ballAt(11, { commentary: null, commentarySource: null }), { type: 'commentary', matchId: 'demo', seq: 11, text: 'Pushed to cover.', source: 'ai' });
    expect(t.snap().balls.at(-1)).toMatchObject({ seq: 11, commentary: 'Pushed to cover.', commentarySource: 'ai' });
    t.socket().send({ type: 'commentary', matchId: 'demo', seq: 12, text: 'Early.', source: 'ai' }, ballAt(12, { commentary: null }));
    expect(t.snap().balls.at(-1)?.commentary).toBe('Early.');
  });

  it('fetches commentary, chat and points missed during a break', async () => {
    const t = setup();
    await t.goLive();
    t.socket().send(ballAt(11, { commentary: null }));
    const settled = t.snap().settledKey;
    t.socket().onclose!();
    await vi.advanceTimersByTimeAsync(500);
    t.server.requests.length = 0;
    t.server.patch = [ballAt(11)];
    t.socket().replay(12, 12);
    await t.flush();
    expect(t.server.requests).toEqual(expect.arrayContaining([
      '/api/matches/demo/chat', '/api/matches/demo/leaderboard', '/api/matches/demo/summaries', '/api/matches/demo/balls?since=10&patch=1',
    ]));
    expect(t.snap().balls.find((b) => b.seq === 11)?.commentary).toBe('Ball 11');
    expect(t.snap().settledKey).not.toBe(settled);
  });

  it('dedupes chat by id and changes settledKey per over', async () => {
    const t = setup();
    await t.goLive();
    const message = { id: 5, matchId: 'demo', userId: 'u1', name: 'Asha', text: 'Great over', ts: '2026-01-01T00:00:00Z' };
    t.engine.addChat(message);
    t.socket().send({ type: 'chat', message }, { type: 'chat', message: { ...message, id: 4 } });
    expect(t.snap().chat.map((m) => m.id)).toEqual([4, 5]);
    t.socket().send({ type: 'over_result', matchId: 'demo', game: 1, innings: 1, over: 2, runs: 6, bucket: '6-10' });
    expect(t.snap().settledKey).toBe('1-1-2');
    t.socket().send({ type: 'presence', matchId: 'demo', online: 7 });
    expect(t.snap().online).toBe(7);
  });

  it('ignores a message it cannot read', async () => {
    const t = setup();
    await t.goLive();
    t.socket().onmessage!({ data: 'not json' });
    t.socket().send(ballAt(11));
    expect(t.snap().state?.lastSeq).toBe(11);
  });

  it('draws a long replay a few times, not once per ball, and saves the result', async () => {
    const t = setup();
    t.engine.start();
    await t.flush();
    let renders = 0;
    t.engine.subscribe(() => { renders++; });
    t.socket().replay(11, 100);
    expect(renders).toBeLessThan(5);
    expect(t.snap().state).toEqual(stateAt(100));
    expect(t.saves.at(-1)?.state.lastSeq).toBe(100);
  });
});

it('mergeBalls caps the list and never drops commentary it has', () => {
  const merged = mergeBalls(balls(1, 200), balls(150, 400).map((b) => ({ ...b, commentary: null })), { game: 1, lastSeq: 390 });
  expect(merged).toHaveLength(300);
  expect(merged.at(-1)?.seq).toBe(390);
  expect(merged.find((b) => b.seq === 160)?.commentary).toBe('Ball 160');
});
