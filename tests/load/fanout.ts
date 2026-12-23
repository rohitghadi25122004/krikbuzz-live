/**
 * Many viewers, one match: does everyone get every ball, once, in order, within a second?
 *   node tests/load/fanout.ts --url http://localhost:3000 --clients 50 --seconds 40
 * Every fifth client drops its connection twice mid-run and comes back with ?since=.
 * Exits 1 on any miss, duplicate, reorder or delivery slower than a second.
 */
import { parseArgs } from 'node:util';
import WebSocket from 'ws';
import type { Ball, ServerMessage } from '../../shared/protocol.ts';

const { values } = parseArgs({ options: {
  url: { type: 'string', default: 'http://localhost:3000' }, clients: { type: 'string', default: '50' },
  seconds: { type: 'string', default: '40' }, match: { type: 'string', default: 'demo' },
} });
const base = values.url.replace(/\/+$/, '');
const clientCount = Number(values.clients), seconds = Number(values.seconds);
if (!Number.isInteger(clientCount) || clientCount < 1 || !(seconds > 0)) { console.error('--clients and --seconds must be positive numbers'); process.exit(2); }
const local = ['localhost', '127.0.0.1', '[::1]'].includes(new URL(base).hostname);
const LIMIT_MS = 1_000;

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));
async function lastSeq(): Promise<number> {
  const res = await fetch(`${base}/api/matches/${values.match}`);
  if (!res.ok) throw new Error(`GET /api/matches/${values.match} answered ${res.status}`);
  return ((await res.json()) as { match: { lastSeq: number } }).match.lastSeq;
}

interface Receipt { seq: number; live: boolean; at: number; bowledAt: number; bytes: number }
class Viewer {
  readonly receipts: Receipt[] = [];
  reconnects = 0;
  private socket: WebSocket | null = null;
  private since: number;
  constructor(since: number) { this.since = since; }

  connect(): Promise<void> {
    const socket = new WebSocket(`${base.replace(/^http/, 'ws')}/ws?matchId=${values.match}&since=${this.since}`);
    this.socket = socket;
    let replaying = true;
    socket.on('message', (raw) => {
      if (this.socket !== socket) return;
      const at = Date.now(), message = JSON.parse(String(raw)) as ServerMessage;
      if (message.type === 'replay_complete') replaying = false;
      if (message.type !== 'ball') return;
      const ball: Ball = message;
      this.receipts.push({ seq: ball.seq, live: !replaying, at, bowledAt: Date.parse(ball.ts), bytes: (raw as Buffer).length });
      this.since = ball.seq;
    });
    return new Promise((resolve, reject) => {
      socket.once('open', () => resolve());
      socket.once('error', reject);
      socket.on('error', () => {});
      // A close we did not ask for: come back the way the web app does.
      socket.once('close', () => { if (this.socket === socket) { this.reconnects++; setTimeout(() => { if (this.socket === socket) this.connect().catch(() => {}); }, 500); } });
    });
  }
  drop(): void { const socket = this.socket; this.socket = null; socket?.terminate(); }
  async dropAndReturn(awayMs: number): Promise<void> { this.drop(); await sleep(awayMs); this.reconnects++; await this.connect(); }
}

const percentile = (sorted: number[], p: number): number => sorted[Math.max(0, Math.ceil((p / 100) * sorted.length) - 1)] ?? NaN;
function describe(label: string, samples: number[]): number[] {
  const sorted = [...samples].sort((a, b) => a - b);
  console.log(`${label.padEnd(34)} p50 ${percentile(sorted, 50)}  p95 ${percentile(sorted, 95)}  p99 ${percentile(sorted, 99)}  max ${sorted.at(-1) ?? NaN} ms  (${sorted.length} samples)`);
  return sorted;
}

const problems: string[] = [];
const start = await lastSeq().catch((error: Error) => { console.error(`Cannot reach ${base}: ${error.message}`); process.exit(2); });
const viewers = Array.from({ length: clientCount }, () => new Viewer(start));
await Promise.all(viewers.map((v) => v.connect()));
console.log(`${clientCount} viewers connected to ${base} at seq ${start}; watching for ${seconds} s`);

const droppers = viewers.filter((_, i) => i % 5 === 0);
const chaos = droppers.flatMap((viewer, i) => {
  // Two trips each, in separate halves of the run, spread so they hit different points of an over.
  const spread = (i / droppers.length) * seconds * 0.25;
  return [0.1, 0.5].map(async (from) => {
    await sleep((seconds * from + spread) * 1000);
    await viewer.dropAndReturn(500 + ((i * 977) % 5_000)).catch((error: Error) => { problems.push(`a viewer could not reconnect: ${error.message}`); });
  });
});
await Promise.all([sleep(seconds * 1000), ...chaos]);

const end = await lastSeq();
await sleep(LIMIT_MS);
for (const viewer of viewers) viewer.drop();

if (end - start < 2) problems.push(`only ${end - start} balls were bowled in ${seconds} s: is the match live?`);
let missed = 0, duplicated = 0, reordered = 0;
viewers.forEach((viewer, i) => {
  const seqs = viewer.receipts.map((r) => r.seq).filter((seq) => seq <= end);
  const unique = new Set(seqs);
  const lost: number[] = [];
  for (let seq = start + 1; seq <= end; seq++) if (!unique.has(seq)) lost.push(seq);
  missed += lost.length;
  duplicated += seqs.length - unique.size;
  reordered += seqs.filter((seq, at) => at > 0 && seq < seqs[at - 1]!).length;
  if (lost.length) problems.push(`viewer ${i} (${viewer.reconnects} reconnects) missed ${lost.slice(0, 10).join(', ')}${lost.length > 10 ? '...' : ''}`);
});
if (duplicated) problems.push(`${duplicated} duplicate deliveries`);
if (reordered) problems.push(`${reordered} deliveries out of order`);

const live = viewers.flatMap((v) => v.receipts.filter((r) => r.live && r.seq <= end));
const bySeq = new Map<number, Receipt[]>();
for (const receipt of live) { const list = bySeq.get(receipt.seq); if (list) list.push(receipt); else bySeq.set(receipt.seq, [receipt]); }
const spreads = [...bySeq.values()].filter((list) => list.length > 1).map((list) => Math.max(...list.map((r) => r.at)) - Math.min(...list.map((r) => r.at)));
const bowled = [...new Map(viewers.flatMap((v) => v.receipts).map((r) => [r.seq, r.bowledAt])).entries()].sort((a, b) => a[0] - b[0]);
const gaps = bowled.slice(1).map(([, at], i) => at - bowled[i]![1]);

console.log(`\nballs ${start + 1}..${end}: ${end - start} bowled, ${(end - start) * clientCount} deliveries expected`);
console.log(`missed ${missed}, duplicated ${duplicated}, reordered ${reordered}, reconnects ${viewers.reduce((n, v) => n + v.reconnects, 0)}`);
const latency = describe('ball.ts to receipt', live.map((r) => r.at - r.bowledAt));
const spread = describe('first to last viewer, per ball', spreads);
if (live.length) console.log(`average ball message ${Math.round(live.reduce((n, r) => n + r.bytes, 0) / live.length)} bytes; longest wait between balls ${Math.max(0, ...gaps)} ms`);
if (Math.max(0, ...gaps) > 3_000) console.log('WARNING: the match went quiet for more than 3 s');

let slowest = latency.at(-1) ?? Infinity;
if (!local) {
  const fastest = latency[0] ?? 0;
  console.log(`\nThe server's clock and this one may disagree, so absolute latency above can be wrong by that much (fastest: ${fastest} ms).`);
  console.log('The 1 s limit is therefore applied to delay beyond the fastest delivery. The per-viewer spread uses one clock and has no such error.');
  slowest -= fastest;
}
if (!(slowest <= LIMIT_MS)) problems.push(`slowest delivery took ${slowest} ms`);
if ((spread.at(-1) ?? 0) > LIMIT_MS) problems.push(`the last viewer got a ball ${spread.at(-1)} ms after the first`);

if (problems.length) { console.error(`\nFAIL\n- ${problems.slice(0, 20).join('\n- ')}`); process.exit(1); }
console.log('\nPASS: every viewer got every ball once, in order, within a second');
process.exit(0);
