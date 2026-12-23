import { mkdirSync, readFileSync } from 'node:fs';
import type { Client } from 'pg';
import type { Config, Db, Queryable } from '../types.ts';

/*
 * JSON parameters: always pass JSON.stringify(value) and write `$n::jsonb` in the SQL. That works on both
 * drivers; a raw JS array does not (pg would send it as a Postgres array).
 * Counts: write `count(*)::int`, because pg returns BIGINT as a string.
 */
const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
/** Any constant works; every instance must use the same one. */
const SCHEMA_LOCK = 724_511_903;
/** Another instance may be creating the tables, so this wait is much longer than an ordinary query's. */
const SCHEMA_TIMEOUT_MS = 60_000;

/** queryTimeoutMs is only changed by tests. */
export function createDb(config: Pick<Config, 'databaseUrl' | 'dataDir'>, queryTimeoutMs = 5000): Promise<Db> {
  return config.databaseUrl ? openPostgres(config.databaseUrl, queryTimeoutMs) : openPglite(config.dataDir);
}

async function openPostgres(connectionString: string, queryTimeoutMs: number): Promise<Db> {
  const { default: pg } = await import('pg');
  // sslmode in the URL is honoured by the driver itself.
  const pool = new pg.Pool({
    connectionString, max: 10, connectionTimeoutMillis: 10_000, keepAlive: true,
    // The server's own limit comes first and leaves the connection usable; this one covers a server that went silent.
    query_timeout: queryTimeoutMs + 1000,
    // Sent as a query because poolers such as PgBouncer refuse statement_timeout as a connection option.
    onConnect: async (client) => { await client.query(`SET statement_timeout = ${queryTimeoutMs}`); },
  });
  // Without a listener, a dropped idle connection would crash the process.
  pool.on('error', (err) => console.error('[db] idle connection lost:', err.message));

  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async tx(fn) {
      const client = await pool.connect();
      let broken: Error | undefined;
      // The pool stops listening while a client is out, and an unheard 'error' would end the process.
      const onError = (err: Error): void => { broken ??= err; };
      client.on('error', onError);
      const run = async (sql: string, params?: unknown[]) => {
        try {
          return await client.query(sql, params);
        } catch (err) {
          // Not an answer from the server, so the connection is lost or stuck: never use it again.
          if (!(err instanceof pg.DatabaseError)) broken ??= err as Error;
          throw err;
        }
      };
      try {
        await run('BEGIN');
        const q: Queryable = {
          async query<T>(sql: string, params: unknown[] = []) {
            return (await run(sql, params)).rows as T[];
          },
        };
        const result = await fn(q);
        await run('COMMIT');
        return result;
      } catch (err) {
        // On a broken connection a rollback would only wait again; dropping the connection rolls back too.
        if (!broken) await run('ROLLBACK').catch(onError);
        throw err;
      } finally {
        client.off('error', onError);
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };

  try {
    // CREATE TABLE IF NOT EXISTS can still collide when two instances boot together, so take turns.
    await applySchema(new pg.Client({
      connectionString, connectionTimeoutMillis: 10_000, keepAlive: true, query_timeout: SCHEMA_TIMEOUT_MS,
    }));
  } catch (err) {
    await pool.end();
    throw err;
  }
  return db;
}

async function applySchema(client: Client): Promise<void> {
  // A dropped connection also rejects the query in progress, which is where it is handled.
  client.on('error', () => {});
  await client.connect();
  try {
    await client.query('BEGIN');
    await client.query(`SET LOCAL statement_timeout = ${SCHEMA_TIMEOUT_MS}`);
    await client.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK]);
    await client.query(schema);
    await client.query('COMMIT');
  } finally {
    // Closing the connection also rolls back whatever was not committed.
    await client.end();
  }
}

async function openPglite(dataDir: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  if (!dataDir.startsWith('memory://')) mkdirSync(dataDir, { recursive: true });
  const lite = await PGlite.create(dataDir);
  await lite.exec(schema);
  return {
    async query<T>(sql: string, params: unknown[] = []) {
      return (await lite.query<T>(sql, params)).rows;
    },
    async tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T> {
      return await lite.transaction((t) => fn({
        async query<R>(sql: string, params: unknown[] = []) {
          return (await t.query<R>(sql, params)).rows;
        },
      })) as T;
    },
    close: () => lite.close(),
  };
}
