/**
 * Two server processes on one Postgres and one Redis. Kills the one that is bowling and checks that the
 * other takes the match over with no gap in seq, for viewers of both.
 *   DATABASE_URL=postgres://... REDIS_URL=redis://... node tests/load/two-instances.ts
 * Use a throwaway database: it creates tables, a user and a chat message.
 */
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { createServer, type AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import WebSocket from 'ws';
import type { ServerMessage } from '../../shared/protocol.ts';

const { DATABASE_URL, REDIS_URL } = process.env;
if (!DATABASE_URL || !REDIS_URL) { console.error('Set DATABASE_URL and REDIS_URL (docker compose up -d db redis gives you both; see README)'); process.exit(2); }

const root = fileURLToPath(new URL('../../', import.meta.url));
const secret = randomUUID();
/** The lease is about 8 s; the rest is polling and the first ball. */
const TAKEOVER_MS = 15_000;
const children: ChildProcess[] = [];
process.on('exit', () => { for (const child of children) child.kill('SIGKILL'); });

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
function assert(ok: unknown, message: string): asserts ok { if (!ok) throw new Error(message); }
async function until(probe: () => boolean | Promise<boolean>, ms: number, what: string): Promise<number> {
  const began = Date.now();
  while (!(await probe())) { assert(Date.now() - began < ms, `timed out after ${ms} ms waiting for ${what}`); await sleep(50); }
  return Date.now() - began;
}
const freePort = (): Promise<number> => new Promise((resolve) => {
  const probe = createServer().listen(0, () => { const { port } = probe.address() as AddressInfo; probe.close(() => resolve(port)); });
});

interface Instance { name: string; url: string; child: ChildProcess }
async function boot(name: string): Promise<Instance> {
  const port = await freePort();
  const child = spawn(process.execPath, ['server/src/index.ts'], {
    cwd: root, stdio: ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, PORT: String(port), JWT_SECRET: secret, BALL_INTERVAL_MS: '1000' },
  });
  children.push(child);
  for (const stream of [child.stdout, child.stderr]) stream!.on('data', (chunk) => process.stdout.write(`[${name}] ${chunk}`));
  const url = `http://127.0.0.1:${port}`;
  await until(async () => {
    assert(child.exitCode === null, `instance ${name} exited with ${child.exitCode}`);
    return fetch(`${url}/api/health`).then((r) => r.ok, () => false);
  }, 60_000, `instance ${name} to start`);
  return { name, url, child };
}

class Viewer {
  readonly seqs: number[] = [];
  readonly chats: string[] = [];
  readonly label: string;
  private url: string;
  private readonly fallback: string;
  private readonly start: number;
  constructor(label: string, url: string, fallback: string, start: number) { this.label = label; this.url = url; this.fallback = fallback; this.start = start; }
  get last(): number { return this.seqs.at(-1) ?? this.start; }
  connect(): void {
    const socket = new WebSocket(`${this.url.replace('http', 'ws')}/ws?matchId=demo&since=${this.last}`);
    socket.on('message', (raw) => {
      const message = JSON.parse(String(raw)) as ServerMessage;
      if (message.type === 'ball') this.seqs.push(message.seq);
      if (message.type === 'chat') this.chats.push(message.message.text);
    });
    socket.on('error', () => {});
    // What a load balancer does for a real fan: the retry lands on a healthy instance.
    socket.on('close', () => { this.url = this.fallback; setTimeout(() => this.connect(), 300); });
  }
}

async function main(): Promise<void> {
  const db = new pg.Client({ connectionString: DATABASE_URL });
  await db.connect();
  const holder = async (): Promise<string | undefined> => (await db.query('SELECT holder FROM leases WHERE expires_at > now() LIMIT 1')).rows[0]?.holder;
  const getSeq = async (url: string): Promise<number> => ((await (await fetch(`${url}/api/matches/demo`)).json()) as any).match.lastSeq;

  // A is alone at first, so it has to be the one that gets the lease.
  const a = await boot('A');
  const initial = await getSeq(a.url);
  await until(async () => (await getSeq(a.url)) >= initial + 2, 20_000, 'A to start bowling');
  const leader = await holder();
  assert(leader, 'nobody holds the lease although balls are being bowled');
  const b = await boot('B');
  await sleep(2_000);
  assert((await holder()) === leader, 'B took the lease while A was healthy');

  const start = await getSeq(a.url);
  const viewers = Array.from({ length: 20 }, (_, i) => (i % 2 ? new Viewer(`viewer ${i} on B`, b.url, b.url, start) : new Viewer(`viewer ${i} on A`, a.url, b.url, start)));
  for (const viewer of viewers) viewer.connect();
  await until(() => viewers.every((v) => v.seqs.length >= 4), 20_000, 'both sides to receive balls');
  console.log('viewers on both instances receive balls bowled by A');

  const post = async (url: string, body: unknown, token?: string): Promise<any> => {
    const res = await fetch(url, { method: 'POST', headers: { 'content-type': 'application/json', ...(token && { authorization: `Bearer ${token}` }) }, body: JSON.stringify(body) });
    assert(res.status === 201, `POST ${url} answered ${res.status}: ${await res.clone().text()}`);
    return res.json();
  };
  // Signing up on A and chatting on B needs the shared database, secret and bus all at once.
  const { token } = await post(`${a.url}/api/auth/signup`, { email: `two-${randomUUID()}@example.com`, password: randomUUID(), name: 'Two' });
  const text = `hello from B ${Date.now()}`;
  await post(`${b.url}/api/matches/demo/chat`, { text }, token);
  await until(() => viewers.every((v) => v.chats.includes(text)), 5_000, 'chat to cross instances');
  console.log('a chat message sent through B reached viewers on A');

  const before = Math.max(...viewers.map((v) => v.last));
  a.child.kill('SIGKILL');
  const pause = await until(() => viewers.every((v) => v.last > before + 1), TAKEOVER_MS, 'B to take over');
  console.log(`A killed at seq ${before}; every viewer had later balls again after ${pause} ms`);
  assert((await holder()) !== leader, 'the dead instance still holds the lease');
  await sleep(3_000);

  for (const viewer of viewers) {
    viewer.seqs.forEach((seq, i) => assert(seq === start + 1 + i, `${viewer.label}: expected seq ${start + 1 + i}, got ${seq}`));
    assert(viewer.chats.filter((c) => c === text).length === 1, `${viewer.label} saw the chat message more than once`);
  }
  const stored = await db.query("SELECT count(*)::int AS n, min(seq) AS first, max(seq) AS last FROM balls WHERE match_id = 'demo' AND seq > $1", [start]);
  const { n, first, last } = stored.rows[0];
  assert(n === last - first + 1, `stored balls have a hole: ${n} rows between ${first} and ${last}`);
  await db.end();
  console.log(`PASS: ${viewers.length} viewers, seq ${start + 1}..${last} with no gap or duplicate across the failover`);
}

main().then(() => process.exit(0), (error: Error) => { console.error(`FAIL: ${error.message}`); process.exit(1); });
