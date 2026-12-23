import { createServer } from 'node:net';
import type { AddressInfo, Socket } from 'node:net';

/** Just enough of a Redis server (RESP2) for the bus and the rate limiter, so tests need no Redis install. */
export interface MiniRedis { port: number; url: string; subscribers(channel?: string): number; commands: string[]; /** Drops every connection, like a crash. */ stop(): Promise<void> }

type Reply = string | number | null | Error | { simple: string } | Reply[];

function encode(r: Reply): string {
  if (r === null) return '$-1\r\n';
  if (typeof r === 'number') return `:${r}\r\n`;
  if (typeof r === 'string') return `$${Buffer.byteLength(r)}\r\n${r}\r\n`;
  if (r instanceof Error) return `-${r.message}\r\n`;
  if (Array.isArray(r)) return `*${r.length}\r\n${r.map(encode).join('')}`;
  return `+${r.simple}\r\n`;
}

/** Reads one array-of-bulk-strings command, or null when the buffer does not hold all of it yet. */
function parse(buf: Buffer): { args: string[]; rest: Buffer } | null {
  let pos = 0;
  const line = () => {
    const end = buf.indexOf('\r\n', pos);
    if (end < 0) return null;
    const text = buf.toString('utf8', pos + 1, end);
    pos = end + 2;
    return Number(text);
  };
  const count = line();
  if (count === null) return null;
  const args: string[] = [];
  for (let i = 0; i < count; i++) {
    const length = line();
    if (length === null || buf.length < pos + length + 2) return null;
    args.push(buf.toString('utf8', pos, pos + length));
    pos += length + 2;
  }
  return { args, rest: buf.subarray(pos) };
}

export async function startMiniRedis(port = 0): Promise<MiniRedis> {
  const OK = { simple: 'OK' };
  const sockets = new Set<Socket>();
  const channels = new Map<string, Set<Socket>>();
  const zsets = new Map<string, Map<string, number>>();
  const expiry = new Map<string, number>();
  const commands: string[] = [];
  const sorted = (key: string) => [...(zsets.get(key) ?? [])].sort((a, b) => a[1] - b[1] || (a[0] < b[0] ? -1 : 1));

  function run(socket: Socket, args: string[]): Reply {
    const name = args[0]!.toUpperCase();
    const key = args[1] ?? '';
    commands.push(name);
    if ((expiry.get(key) ?? Infinity) <= Date.now()) { zsets.delete(key); expiry.delete(key); }
    switch (name) {
      case 'PING': {
        const subscribed = [...channels.values()].some((s) => s.has(socket));
        return subscribed ? ['pong', ''] : { simple: 'PONG' };
      }
      case 'INFO': return 'redis_version:7.0.0\r\nloading:0\r\n';
      case 'CLIENT': case 'SELECT': case 'QUIT': return OK;
      case 'HELLO': return new Error('NOPROTO unsupported protocol version');
      case 'SUBSCRIBE': {
        if (!channels.has(key)) channels.set(key, new Set());
        channels.get(key)!.add(socket);
        return ['subscribe', key, 1];
      }
      case 'PUBLISH': {
        const targets = channels.get(key) ?? new Set();
        for (const s of targets) s.write(encode(['message', key, args[2]!]));
        return targets.size;
      }
      case 'ZREMRANGEBYSCORE': {
        const max = Number(args[3]);
        let removed = 0;
        for (const [member, score] of sorted(key)) if (score <= max) { zsets.get(key)!.delete(member); removed++; }
        return removed;
      }
      case 'ZADD': {
        if (!zsets.has(key)) zsets.set(key, new Map());
        zsets.get(key)!.set(args[3]!, Number(args[2]));
        return 1;
      }
      case 'ZCARD': return zsets.get(key)?.size ?? 0;
      case 'ZRANGE': return sorted(key).slice(Number(args[2]), Number(args[3]) + 1).flatMap(([m, s]) => [m, String(s)]);
      case 'ZREM': return zsets.get(key)?.delete(args[2]!) ? 1 : 0;
      case 'PEXPIRE': expiry.set(key, Date.now() + Number(args[2])); return 1;
      default: return new Error(`ERR unknown command '${name}'`);
    }
  }

  const server = createServer((socket) => {
    sockets.add(socket);
    let pending: Buffer = Buffer.alloc(0);
    let queued: string[][] | null = null;
    const drop = () => { sockets.delete(socket); for (const s of channels.values()) s.delete(socket); };
    socket.on('error', drop);
    socket.on('close', drop);
    socket.on('data', (chunk) => {
      pending = Buffer.concat([pending, Buffer.from(chunk)]);
      for (let cmd = parse(pending); cmd; cmd = parse(pending)) {
        pending = cmd.rest;
        const name = cmd.args[0]!.toUpperCase();
        if (name === 'MULTI') { queued = []; socket.write(encode(OK)); }
        else if (name === 'EXEC') { const batch = queued ?? []; queued = null; socket.write(encode(batch.map((a) => run(socket, a)))); }
        else if (queued) { queued.push(cmd.args); socket.write('+QUEUED\r\n'); }
        else socket.write(encode(run(socket, cmd.args)));
      }
    });
  });
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(port, '127.0.0.1', resolve); });
  const actual = (server.address() as AddressInfo).port;

  return {
    port: actual, url: `redis://127.0.0.1:${actual}`, commands,
    subscribers: (channel) => channel ? channels.get(channel)?.size ?? 0 : [...channels.values()].reduce((n, s) => n + s.size, 0),
    stop: () => new Promise((resolve) => { server.close(() => resolve()); for (const s of sockets) s.destroy(); }),
  };
}
