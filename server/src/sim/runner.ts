import type { Ball, MatchState } from '../../../shared/protocol.ts';
import { applyBall } from '../../../shared/scoring.ts';
import { nextBall } from '../engine/simulate.ts';
import { HttpError } from '../errors.ts';
import type { Bus, Config, Db, MatchRow, Repo, Runner, SimulateOptions } from '../types.ts';

type Force = NonNullable<SimulateOptions['next']>;
export interface RunnerDeps {
  db: Db; repo: Repo; bus: Bus; config: Pick<Config, 'instanceId' | 'keepGames'>;
  rng?: () => number;
  leaseMs?: number;
  /** How often to renew the lease and look for admin changes in the DB. */
  superviseMs?: number;
}

interface Match {
  id: string;
  /** null = must be read from the DB before the next ball. */
  state: MatchState | null;
  force: Force | null;
  /** Tail of the queue that keeps bowlOnce calls one at a time. */
  queue: Promise<unknown>;
}
interface Loop { match: Match; intervalMs: number; dueAt: number; timer: NodeJS.Timeout | undefined; stopped: boolean }

const LEASE = 'runner';
/** Leaves room for DB latency below the promised 3 s between balls. */
const MAX_WAIT_MS = 2900;
const forceKey = (id: string) => `sim:next:${id}`;
/** Highest game a non-looping match may play; only an admin start raises it. */
const gameKey = (id: string) => `sim:game:${id}`;

export function createRunner(deps: RunnerDeps): Runner {
  const { db, repo, bus, config } = deps;
  const rng = deps.rng ?? Math.random;
  const leaseMs = deps.leaseMs ?? 8000;
  const superviseMs = deps.superviseMs ?? 1000;

  const matches = new Map<string, Match>();
  const loops = new Map<string, Loop>();
  const listeners: ((ball: Ball) => void | Promise<void>)[] = [];
  let running = false;
  let leaseUntil = 0;
  let superviseTimer: NodeJS.Timeout | undefined;
  let supervising: Promise<void> | null = null;
  let superviseAgain = false;

  const isLeader = () => running && performance.now() < leaseUntil;
  const setSetting = (key: string, value: string) => db.query(
    'INSERT INTO settings (key, value) VALUES ($1, $2) ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value', [key, value]);

  function matchFor(id: string): Match {
    let match = matches.get(id);
    if (!match) matches.set(id, match = { id, state: null, force: null, queue: Promise.resolve() });
    return match;
  }

  async function loadState(match: Match): Promise<MatchState> {
    match.state ??= await repo.getState(match.id);
    if (!match.state) throw new HttpError(404, 'match_not_found', 'No such match.');
    return match.state;
  }

  async function bowl(match: Match): Promise<Ball> {
    for (let attempt = 1; ; attempt++) {
      const state = await loadState(match);
      const [row] = await db.query<{ value: Force }>('DELETE FROM settings WHERE key = $1 RETURNING value', [forceKey(match.id)]);
      if (row) match.force = row.value;
      const ball = nextBall(state, { rng, ...(match.force ? { force: match.force } : {}) });
      try {
        await repo.appendBall(ball);
      } catch (err) {
        match.state = null;
        const stored = await loadState(match);
        const last = stored.currentOver.at(-1);
        // The commit went through and only its answer was lost: this ball still has to be published.
        const saved = last?.seq === ball.seq && last.ts === ball.ts && last.bowler === ball.bowler && last.runs === ball.runs;
        if (!saved) {
          if (stored.lastSeq === state.lastSeq || attempt === 3) throw err;
          continue; // another instance bowled meanwhile; go on from its ball
        }
      }
      match.force = null;
      match.state = applyBall(state, ball);
      announce(ball);
      if (ball.game > state.game) {
        repo.prune(match.id, config.keepGames).catch((err) => console.error(`[runner] prune ${match.id} failed`, err));
      }
      return ball;
    }
  }

  function announce(ball: Ball) {
    const guard = (what: string, fn: () => void | Promise<void>) => {
      const failed = (err: unknown) => console.error(`[runner] ${what} failed for ${ball.matchId} #${ball.seq}`, err);
      try { Promise.resolve(fn()).catch(failed); } catch (err) { failed(err); }
    };
    guard('publish', () => bus.publish(ball.matchId, ball));
    for (const fn of listeners) guard('ball listener', () => fn(ball));
  }

  function enqueue<T>(match: Match, job: () => Promise<T>): Promise<T> {
    const result = match.queue.then(job);
    match.queue = result.catch(() => {});
    return result;
  }

  /** Marks a finished non-looping match complete. Returns true when no ball may be bowled. */
  async function finished(match: Match, row: Pick<MatchRow, 'loop'>): Promise<boolean> {
    const state = await loadState(match);
    if (row.loop || !state.complete) return false;
    const [allowed] = await db.query<{ value: string }>('SELECT value FROM settings WHERE key = $1', [gameKey(match.id)]);
    if (Number(allowed?.value ?? 1) > state.game) return false;
    await repo.setMatch(match.id, { status: 'complete' });
    return true;
  }

  function schedule(loop: Loop) {
    clearTimeout(loop.timer);
    loop.timer = setTimeout(() => { void tick(loop); }, Math.max(0, loop.dueAt - performance.now()));
  }

  async function tick(loop: Loop) {
    const { match } = loop;
    let done = false;
    try {
      await enqueue(match, async () => {
        // Checked right before bowling: after a stall another instance may own the match.
        if (loop.stopped || !isLeader()) return;
        const row = await repo.getMatch(match.id);
        if (!row || row.status !== 'live') { done = true; return; }
        loop.intervalMs = Math.min(row.interval_ms, MAX_WAIT_MS);
        done = await finished(match, row);
        if (done) return;
        await bowl(match);
        // So the page shows the result at once instead of one interval later.
        done = await finished(match, row);
      });
    } catch (err) {
      match.state = null;
      console.error(`[runner] ball failed for ${match.id}, retrying`, err);
      loop.dueAt = performance.now() + Math.min(500, loop.intervalMs);
      if (!loop.stopped) schedule(loop);
      return;
    }
    if (done) return stopLoop(match.id);
    if (loop.stopped) return;
    // Counting from the due time stops small delays adding up. The lower bound keeps balls that were
    // missed during a stall from coming out in a burst.
    loop.dueAt = Math.max(loop.dueAt + loop.intervalMs, performance.now() + loop.intervalMs * 0.8);
    schedule(loop);
  }

  function stopLoop(id: string) {
    const loop = loops.get(id);
    if (!loop) return;
    loop.stopped = true;
    clearTimeout(loop.timer);
    loops.delete(id);
  }
  function stopAllLoops() {
    for (const id of [...loops.keys()]) stopLoop(id);
    // Whoever leads next adds balls this copy does not know about.
    for (const match of matches.values()) match.state = null;
  }

  /** Taking a lease, or renewing our own, is one atomic statement on the DB clock. */
  async function renewLease(): Promise<boolean> {
    const asked = performance.now();
    const rows = await db.query(
      `INSERT INTO leases (name, holder, expires_at) VALUES ($1, $2, clock_timestamp() + $3::int * interval '1 millisecond')
       ON CONFLICT (name) DO UPDATE SET holder = EXCLUDED.holder, expires_at = EXCLUDED.expires_at
       WHERE leases.holder = EXCLUDED.holder OR leases.expires_at < clock_timestamp()
       RETURNING holder`, [LEASE, config.instanceId, leaseMs]);
    leaseUntil = rows.length > 0 ? asked + leaseMs : 0;
    return rows.length > 0;
  }

  async function supervise() {
    const led = isLeader();
    if (!(await renewLease()) || !running) return stopAllLoops();
    if (!led) stopAllLoops();
    const live = await db.query<{ id: string; interval_ms: number; since_last: number | null }>(
      `SELECT m.id, m.interval_ms, least(extract(epoch FROM clock_timestamp() - b.created_at) * 1000, 60000)::int AS since_last
       FROM matches m LEFT JOIN balls b ON b.match_id = m.id AND b.seq = m.last_seq WHERE m.status = 'live'`);
    if (!running) return;
    const ids = new Set(live.map((m) => m.id));
    for (const id of [...loops.keys()]) if (!ids.has(id)) stopLoop(id);
    for (const { id, interval_ms, since_last } of live) {
      const intervalMs = Math.min(interval_ms, MAX_WAIT_MS);
      const loop = loops.get(id);
      if (!loop) {
        // Keep the rhythm across a restart or takeover; bowl at once when a ball is overdue.
        const wait = since_last === null ? 0 : Math.max(0, intervalMs - Math.max(0, since_last));
        const fresh: Loop = { match: matchFor(id), intervalMs, dueAt: performance.now() + wait, timer: undefined, stopped: false };
        loops.set(id, fresh);
        schedule(fresh);
      } else if (loop.intervalMs !== intervalMs) {
        const sooner = loop.dueAt - loop.intervalMs + intervalMs;
        loop.intervalMs = intervalMs;
        if (sooner < loop.dueAt && loop.dueAt > performance.now()) { loop.dueAt = sooner; schedule(loop); }
      }
    }
  }

  /** Runs one supervision pass; a call during a pass makes sure another full pass follows. */
  function superviseNow(): Promise<void> {
    if (supervising) { superviseAgain = true; return supervising; }
    clearTimeout(superviseTimer);
    supervising = (async () => {
      do {
        superviseAgain = false;
        try { await supervise(); } catch (err) { console.error('[runner] supervision failed, retrying', err); }
      } while (superviseAgain && running);
    })().finally(() => {
      supervising = null;
      if (running) superviseTimer = setTimeout(() => { void superviseNow(); }, superviseMs);
    });
    return supervising;
  }

  return {
    async start() {
      if (running) return;
      running = true;
      await superviseNow();
    },

    async simulate(matchId, opts) {
      const row = await repo.getMatch(matchId);
      if (!row) throw new HttpError(404, 'match_not_found', 'No such match.');
      const action = opts.action ?? 'start';
      if (action === 'pause') {
        if (row.loop) throw new HttpError(409, 'always_live', 'This match is always live and cannot be paused.');
        if (row.status !== 'live' && row.status !== 'paused') throw new HttpError(409, 'not_live', `This match is ${row.status}.`);
      } else if (row.status === 'complete') {
        if (action === 'resume') throw new HttpError(409, 'match_complete', 'This match is over. Start it to play again.');
        await setSetting(gameKey(matchId), String(row.current_game + 1));
      }
      if (opts.next) await setSetting(forceKey(matchId), opts.next);
      // Written last: the leader, on whichever instance, acts on the status.
      await repo.setMatch(matchId, {
        status: action === 'pause' ? 'paused' : 'live',
        ...(opts.intervalMs === undefined ? {} : { interval_ms: opts.intervalMs }),
      });
      if (isLeader()) await superviseNow();
      const after = await repo.getMatch(matchId) ?? row;
      return { status: after.status, matchId, intervalMs: after.interval_ms, lastSeq: after.last_seq };
    },

    bowlOnce(matchId) {
      const match = matchFor(matchId);
      return enqueue(match, () => bowl(match));
    },

    onBall(fn) { listeners.push(fn); },

    async stop() {
      if (!running) { await Promise.all([...matches.values()].map((m) => m.queue)); return; }
      running = false;
      clearTimeout(superviseTimer);
      await supervising;
      stopAllLoops();
      await Promise.all([...matches.values()].map((m) => m.queue));
      leaseUntil = 0;
      // Handing the lease back lets another instance take over in about a second.
      await db.query('DELETE FROM leases WHERE name = $1 AND holder = $2', [LEASE, config.instanceId])
        .catch((err) => console.error('[runner] could not release the lease', err));
    },
  };
}
