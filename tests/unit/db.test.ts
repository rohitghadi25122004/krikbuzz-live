import { createServer } from 'node:net';
import type { AddressInfo, Server, Socket } from 'node:net';
import { afterEach, beforeEach, expect, it } from 'vitest';
import { createDb } from '../../server/src/db/index.ts';
import type { Db } from '../../server/src/types.ts';

/** Just enough of the Postgres protocol to misbehave on demand: "HANG" is never answered, the lock is slow. */
const QUERY_MS = 300;
const LOCK_MS = 2000;
let server: Server;
let sockets: Socket[];
let seen: string[];
let db: Db | null;
let url: string;

const message = (type: string, body: Buffer): Buffer => {
  const head = Buffer.alloc(5);
  head.write(type);
  head.writeInt32BE(body.length + 4, 1);
  return Buffer.concat([head, body]);
};
const READY = message('Z', Buffer.from('I'));

beforeEach(async () => {
  sockets = [];
  seen = [];
  db = null;
  server = createServer((socket) => {
    sockets.push(socket);
    socket.on('error', () => {});
    let buffer: Buffer = Buffer.alloc(0);
    let started = false;
    let sql = '';
    const answer = () => {
      seen.push(sql);
      if (sql.includes('HANG')) return;
      const reply = Buffer.concat([message('C', Buffer.from('SELECT 0\0')), READY]);
      setTimeout(() => socket.write(reply), sql.includes('pg_advisory') ? LOCK_MS : 0);
    };
    socket.on('data', (data: Buffer) => {
      buffer = Buffer.concat([buffer, data]);
      for (;;) {
        const at = started ? 1 : 0;
        if (buffer.length < at + 4) return;
        const end = at + buffer.readInt32BE(at);
        if (buffer.length < end) return;
        const type = started ? String.fromCharCode(buffer[0]!) : 'start';
        const body = buffer.subarray(at + 4, end);
        buffer = buffer.subarray(end);
        started = true;
        if (type === 'start') socket.write(Buffer.concat([message('R', Buffer.alloc(4)), READY]));
        else if (type === 'Q') { sql = body.toString(); answer(); }
        // Parse carries the text (after an empty statement name); Sync asks for the answer.
        else if (type === 'P') sql = body.toString();
        else if (type === 'S') answer();
        else if (type === 'X') socket.end();
      }
    });
  });
  await new Promise<void>((done) => { server.listen(0, '127.0.0.1', done); });
  url = `postgres://u:p@127.0.0.1:${(server.address() as AddressInfo).port}/x`;
});
afterEach(async () => {
  await db?.close();
  for (const s of sockets) s.destroy();
  server.close();
});

it('waits for the boot lock longer than an ordinary query may take', async () => {
  db = await createDb({ databaseUrl: url, dataDir: '' }, QUERY_MS);
  // The ordinary limit in this test is 300 + 1000 ms, and the lock took 2000.
  expect(seen.some((q) => q.includes('pg_advisory_xact_lock'))).toBe(true);
  expect(seen.some((q) => q.includes('CREATE TABLE'))).toBe(true);
});

it('survives a connection dropped in the middle of a transaction', async () => {
  db = await createDb({ databaseUrl: url, dataDir: '' }, QUERY_MS);
  const unheard: unknown[] = [];
  const note = (err: unknown) => { unheard.push(err); };
  process.on('uncaughtException', note);
  await expect(db.tx(async (q) => {
    await q.query('SELECT 1');
    for (const s of sockets) s.destroy();
    // Idle inside the transaction: no query is there to receive the error.
    await new Promise((done) => { setTimeout(done, 100); });
    await q.query('SELECT 2');
  })).rejects.toThrow();
  process.off('uncaughtException', note);
  expect(unheard).toEqual([]);
  const before = sockets.length;
  await db.tx((q) => q.query('SELECT 3'));
  expect(sockets.length).toBe(before + 1);
});

it('gives up on a silent server and does not reuse that connection', async () => {
  db = await createDb({ databaseUrl: url, dataDir: '' }, QUERY_MS);
  const database = db;
  await database.query('SELECT 1');
  expect(seen.some((q) => q.includes(`SET statement_timeout = ${QUERY_MS}`))).toBe(true);
  const started = Date.now();
  await expect(database.query('HANG')).rejects.toThrow('timeout');
  await expect(database.tx((q) => q.query('HANG'))).rejects.toThrow('timeout');
  // Two waits of 1.3 s; a rollback on the stuck connection would add a third.
  expect(Date.now() - started).toBeLessThan(3600);
  expect(seen.filter((q) => q.includes('ROLLBACK'))).toEqual([]);
  expect(await database.query('SELECT 1')).toEqual([]);
});
