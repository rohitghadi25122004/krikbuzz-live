import type { IncomingMessage, Server } from 'node:http';
import type { Duplex } from 'node:stream';
import { WebSocketServer } from 'ws';
import type { WebSocket } from 'ws';
import type { ServerMessage } from '../../../shared/protocol.ts';
import { clientKeyFrom } from '../services/client-ip.ts';
import type { Bus, Config, Hub, Repo } from '../types.ts';

export interface HubOptions {
  repo: Pick<Repo, 'getMatch' | 'ballsSince'>;
  bus: Bus;
  /** Needed to tell client addresses apart behind a proxy. Without it sockets per address are not limited. */
  config?: Pick<Config, 'trustedHops'>;
  maxSocketsPerAddress?: number;
  /** How often to look in the DB for balls the bus did not deliver. 0 = never. Default: 2000 on a Redis bus, else 0. */
  dbPollMs?: number;
  pingMs?: number;
  presenceMs?: number;
  /** How often to tell other instances which matches are watched here. */
  announceMs?: number;
  /** A live client with more unsent bytes than this is dropped; it reconnects with `since`. */
  maxBufferedBytes?: number;
  /** Balls read, and held in memory, at a time while a client catches up. */
  pageSize?: number;
  /** A replay may wait this long in total for a slow client, plus `replayPageMs` for every page it has taken. */
  replayStallMs?: number;
  replayPageMs?: number;
}

/** One serialised message; seq is set for balls only. */
interface Line { seq: number | null; data: Buffer }
interface Client {
  ws: WebSocket; room: Room; since: number | null; lastSent: number; alive: boolean;
  /** Not null while catching up from the DB: live messages wait here so order is kept. */
  waiting: Line[] | null;
  /** How much longer (ms) the current catch-up may wait for this client to read. */
  patience: number;
}
interface Room { matchId: string; clients: Set<Client>; presenceDirty: boolean; presenceTimer: NodeJS.Timeout | null }

const REPLAY_CHUNK = 100;
const MAX_WAITING = 5000;

const encode = (msg: ServerMessage): Line => ({ seq: msg.type === 'ball' ? msg.seq : null, data: Buffer.from(JSON.stringify(msg)) });

/**
 * Lets clients that catch up from the same seq at the same time share one DB read. Callers may only join a
 * read that has NOT started: a running one may have missed a ball that was published before the caller
 * registered. Different seqs never share: a page read from further back can end before the caller's own
 * position, which would look as if nothing was missed.
 */
function shareReads<R>(run: (matchId: string, since: number) => Promise<R>) {
  const running = new Map<string, Promise<unknown>>();
  const queued = new Map<string, Promise<R>>();
  return (matchId: string, since: number): Promise<R> => {
    const key = `${since}:${matchId}`;
    const open = queued.get(key);
    if (open) return open;
    const before = running.get(key) ?? Promise.resolve();
    const result: Promise<R> = before.catch(() => {}).then(async () => {
      queued.delete(key);
      running.set(key, result);
      try { return await run(matchId, since); }
      finally { if (running.get(key) === result) running.delete(key); }
    });
    queued.set(key, result);
    return result;
  };
}

export function createHub(options: HubOptions): Hub {
  const { repo, bus } = options;
  const dbPollMs = options.dbPollMs ?? ((bus as { remote?: boolean }).remote ? 2000 : 0);
  const pingMs = options.pingMs ?? 25_000;
  const presenceMs = options.presenceMs ?? 2000;
  const announceMs = options.announceMs ?? 2000;
  const maxBufferedBytes = options.maxBufferedBytes ?? 1024 * 1024;
  const pageSize = options.pageSize ?? 500;
  const replayStallMs = options.replayStallMs ?? 30_000;
  const replayPageMs = options.replayPageMs ?? 2000;
  const maxSocketsPerAddress = options.maxSocketsPerAddress ?? 200;

  const wss = new WebSocketServer({ noServer: true, clientTracking: true, perMessageDeflate: false, maxPayload: 1024 });
  const rooms = new Map<string, Room>();
  const socketsPerAddress = new Map<string, number>();
  const attached: { server: Server; onUpgrade: (req: IncomingMessage, socket: Duplex, head: Buffer) => void }[] = [];
  let closed = false;

  const readMatch = shareReads((matchId) => repo.getMatch(matchId));
  const readBalls = shareReads(async (matchId, since) => (await repo.ballsSince(matchId, since, pageSize)).map(encode));

  const isOpen = (c: Client) => c.room.clients.has(c) && c.ws.readyState === c.ws.OPEN;

  function remove(c: Client) {
    if (!c.room.clients.delete(c)) return;
    c.waiting = null;
    if (c.room.clients.size === 0) {
      if (c.room.presenceTimer) clearTimeout(c.room.presenceTimer);
      rooms.delete(c.room.matchId);
    } else presenceChanged(c.room);
  }
  function drop(c: Client) { remove(c); c.ws.terminate(); }
  function refuse(ws: WebSocket, code: number, reason: string) {
    ws.close(code, reason);
    // A client that never answers the close must not keep its socket.
    const timer = setTimeout(() => ws.terminate(), 2000);
    ws.once('close', () => clearTimeout(timer));
  }
  function reject(c: Client, code: number, reason: string) { remove(c); refuse(c.ws, code, reason); }

  function write(c: Client, line: Line, done?: () => void) {
    if (line.seq !== null) c.lastSent = line.seq;
    c.ws.send(line.data, { binary: false }, done);
  }

  /** Resolves once the socket has taken this message, so a big replay never piles up in memory. */
  function writeAndDrain(c: Client, line: Line): Promise<void> {
    return new Promise((resolve) => {
      const started = performance.now();
      const timer = setTimeout(() => { drop(c); resolve(); }, c.patience);
      const done = () => {
        clearTimeout(timer);
        c.ws.off('close', done);
        // Only time spent on the client counts, so a slow DB never costs anyone the connection.
        c.patience = Math.max(0, c.patience - (performance.now() - started));
        resolve();
      };
      c.ws.once('close', done);
      write(c, line, done);
    });
  }

  /** Sends every stored ball after the client's position, a page at a time, and returns how many there were. */
  async function sendMissed(c: Client): Promise<number> {
    for (let sent = 0; ; c.patience += replayPageMs) {
      const lines = await readBalls(c.room.matchId, c.lastSent);
      if (lines.length === 0) return sent;
      for (const line of lines) {
        if (!isOpen(c)) return sent;
        if (++sent % REPLAY_CHUNK === 0) await writeAndDrain(c, line); else write(c, line);
      }
      // After a drop, reading on would only load the DB.
      if (!isOpen(c)) return sent;
    }
  }

  /** Sends what waited, in order, and goes live. Returns false if a ball is missing before one of them. */
  function goLive(c: Client, trustDb: boolean): boolean {
    const waiting = c.waiting!;
    for (let i = 0; i < waiting.length; i++) {
      const line = waiting[i]!;
      if (line.seq !== null) {
        if (line.seq <= c.lastSent) continue;
        if (line.seq > c.lastSent + 1 && !trustDb) { waiting.splice(0, i); return false; }
      }
      write(c, line);
      // Only the first jump was checked against the DB.
      if (line.seq !== null) trustDb = false;
    }
    c.waiting = null;
    return true;
  }

  async function catchUp(c: Client, joining: boolean) {
    c.patience = replayStallMs;
    try {
      if (joining) {
        const match = await readMatch(c.room.matchId, 0);
        if (!match) return reject(c, 4404, 'Unknown match');
        if (!isOpen(c)) return;
        presenceChanged(c.room);
        // A `since` ahead of the match (e.g. after a data reset) would silence the client; replay_complete tells it the real seq.
        c.lastSent = Math.min(c.since ?? match.last_seq, match.last_seq);
        if (c.since !== null) {
          const replayed = await sendMissed(c);
          if (!isOpen(c)) return;
          write(c, encode({ type: 'replay_complete', lastSeq: c.lastSent, replayed }));
        }
      }
      // A ball after a gap was committed before it was published, so a read made now contains the gap too.
      // If that read finds nothing, those balls no longer exist.
      let trustDb = joining ? false : (await sendMissed(c)) === 0;
      while (isOpen(c) && !goLive(c, trustDb)) trustDb = (await sendMissed(c)) === 0;
    } catch (err) {
      console.error(`[hub] catch-up failed for ${c.room.matchId}`, err);
      reject(c, 1011, 'Try again');
    }
  }

  function startCatchUp(c: Client, waiting: Line[]) {
    c.waiting = waiting;
    void catchUp(c, false);
  }

  function deliver(c: Client, line: Line) {
    if (!isOpen(c)) return;
    if (c.waiting) {
      c.waiting.push(line);
      if (c.waiting.length > MAX_WAITING) drop(c);
      return;
    }
    if (line.seq !== null) {
      if (line.seq <= c.lastSent) return;
      if (line.seq > c.lastSent + 1) return startCatchUp(c, [line]);
    }
    if (c.ws.bufferedAmount > maxBufferedBytes) return drop(c);
    write(c, line);
  }

  function broadcast(room: Room, msg: ServerMessage) {
    const line = encode(msg);
    for (const c of room.clients) {
      try { deliver(c, line); } catch (err) { console.error('[hub] send failed', err); drop(c); }
    }
  }

  /** Counts this instance's sockets only; with several instances each reports its own viewers. */
  function presenceChanged(room: Room) {
    room.presenceDirty = true;
    if (room.presenceTimer || closed) return;
    sendPresence(room);
  }
  function sendPresence(room: Room) {
    room.presenceDirty = false;
    room.presenceTimer = setTimeout(() => {
      room.presenceTimer = null;
      if (room.presenceDirty) sendPresence(room);
    }, presenceMs);
    broadcast(room, { type: 'presence', matchId: room.matchId, online: room.clients.size });
  }

  /** Counts the socket until it closes. */
  function overLimit(ws: WebSocket, req: IncomingMessage): boolean {
    if (!options.config) return false;
    const address = clientKeyFrom(req.socket.remoteAddress, req.headers['x-forwarded-for']?.toString(), options.config.trustedHops);
    const open = (socketsPerAddress.get(address) ?? 0) + 1;
    socketsPerAddress.set(address, open);
    ws.once('close', () => {
      const left = socketsPerAddress.get(address)! - 1;
      if (left > 0) socketsPerAddress.set(address, left); else socketsPerAddress.delete(address);
    });
    return open > maxSocketsPerAddress;
  }

  function onConnection(ws: WebSocket, req: IncomingMessage) {
    ws.on('error', () => {}); // 'close' always follows; without a listener the process would crash
    const params = new URL(req.url ?? '/', 'http://localhost').searchParams;
    const matchId = params.get('matchId');
    const since = params.get('since');
    if (overLimit(ws, req)) return refuse(ws, 4429, 'Too many connections from this address');
    if (!matchId) return refuse(ws, 4400, 'matchId is required');
    // PostgreSQL text cannot hold a null character, so asking for one would be an error instead of "no such match".
    if (matchId.includes('\0')) return refuse(ws, 4404, 'Unknown match');
    if (since !== null && !/^\d{1,9}$/.test(since)) return refuse(ws, 4400, 'since must be a whole number, 0 or more');

    let room = rooms.get(matchId);
    if (!room) rooms.set(matchId, room = { matchId, clients: new Set(), presenceDirty: false, presenceTimer: null });
    // Registered as waiting BEFORE any DB read, so no ball can fall between the read and going live.
    const client: Client = { ws, room, since: since === null ? null : Number(since), lastSent: 0, alive: true, waiting: [], patience: 0 };
    room.clients.add(client);
    ws.on('close', () => remove(client));
    ws.on('pong', () => { client.alive = true; });
    void catchUp(client, true);
  }

  const pingTimer = setInterval(() => {
    for (const room of rooms.values()) for (const c of room.clients) {
      if (!c.alive) { drop(c); continue; }
      c.alive = false;
      if (c.ws.readyState === c.ws.OPEN) c.ws.ping();
    }
  }, pingMs);
  pingTimer.unref();

  // The instance that bowls also asks for the AI text, and its own viewers may all be on another instance.
  const announceTimer = setInterval(() => { if (rooms.size > 0) bus.announceWatched?.([...rooms.keys()]); }, announceMs);
  announceTimer.unref();

  /** Redis may lose messages; the DB never does. */
  async function repairFromDb() {
    for (const room of [...rooms.values()]) {
      try {
        const match = await readMatch(room.matchId, 0);
        if (!match) continue;
        for (const c of room.clients) if (!c.waiting && c.lastSent < match.last_seq) startCatchUp(c, []);
      } catch (err) { console.error('[hub] db poll failed', err); }
    }
  }
  let pollTimer: NodeJS.Timeout | undefined;
  function schedulePoll() {
    if (closed || dbPollMs <= 0) return;
    pollTimer = setTimeout(() => { void pollOnce(); }, dbPollMs);
    pollTimer.unref();
  }
  async function pollOnce() { await repairFromDb(); schedulePoll(); }
  schedulePoll();

  bus.subscribe((matchId, msg) => {
    const room = rooms.get(matchId);
    if (room && !closed) broadcast(room, msg);
  });

  return {
    attach(server) {
      const onUpgrade = (req: IncomingMessage, socket: Duplex, head: Buffer) => {
        const path = (req.url ?? '').split('?')[0];
        if (closed || path !== '/ws') {
          socket.on('error', () => {});
          socket.end(`HTTP/1.1 ${closed ? '503 Service Unavailable' : '404 Not Found'}\r\nConnection: close\r\n\r\n`);
          return;
        }
        wss.handleUpgrade(req, socket, head, (ws) => onConnection(ws, req));
      };
      server.on('upgrade', onUpgrade);
      attached.push({ server, onUpgrade });
    },
    online: (matchId) => rooms.get(matchId)?.clients.size ?? 0,
    isWatched: (matchId) => rooms.has(matchId) || (bus.watchedElsewhere?.(matchId) ?? false),
    async close() {
      if (closed) return;
      closed = true;
      clearInterval(pingTimer);
      clearInterval(announceTimer);
      clearTimeout(pollTimer);
      for (const room of rooms.values()) if (room.presenceTimer) clearTimeout(room.presenceTimer);
      const sockets = [...wss.clients];
      const allClosed = Promise.all(sockets.map((ws) => new Promise<void>((resolve) => { ws.once('close', () => resolve()); })));
      for (const ws of sockets) ws.close(1001, 'Server restarting');
      const force = setTimeout(() => { for (const ws of wss.clients) ws.terminate(); }, 1000);
      await allClosed;
      clearTimeout(force);
      for (const { server, onUpgrade } of attached) server.off('upgrade', onUpgrade);
      wss.close();
    },
  };
}
