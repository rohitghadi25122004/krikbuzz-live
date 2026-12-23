import { mkdirSync, readFileSync } from 'node:fs';
import type { Config, Db, Queryable } from '../types.ts';

/*
 * JSON parameters: always pass JSON.stringify(value) and write `$n::jsonb` in the SQL. That works on both
 * drivers; a raw JS array does not (pg would send it as a Postgres array).
 * Counts: write `count(*)::int`, because pg returns BIGINT as a string.
 */
const schema = readFileSync(new URL('./schema.sql', import.meta.url), 'utf8');
/** Any constant works; every instance must use the same one. */
const SCHEMA_LOCK = 724_511_903;

export function createDb(config: Pick<Config, 'databaseUrl' | 'dataDir'>): Promise<Db> {
  return config.databaseUrl ? openPostgres(config.databaseUrl) : openPglite(config.dataDir);
}

async function openPostgres(connectionString: string): Promise<Db> {
  const { default: pg } = await import('pg');
  // sslmode in the URL is honoured by the driver itself.
  const pool = new pg.Pool({ connectionString, max: 10, connectionTimeoutMillis: 10_000 });
  // Without a listener, a dropped idle connection would crash the process.
  pool.on('error', (err) => console.error('[db] idle connection lost:', err.message));

  const db: Db = {
    async query<T>(sql: string, params: unknown[] = []) {
      return (await pool.query(sql, params)).rows as T[];
    },
    async tx(fn) {
      const client = await pool.connect();
      let broken: Error | undefined;
      try {
        await client.query('BEGIN');
        const q: Queryable = {
          async query<T>(sql: string, params: unknown[] = []) {
            return (await client.query(sql, params)).rows as T[];
          },
        };
        const result = await fn(q);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        await client.query('ROLLBACK').catch((e: Error) => { broken = e; });
        throw err;
      } finally {
        client.release(broken);
      }
    },
    close: () => pool.end(),
  };

  try {
    // CREATE TABLE IF NOT EXISTS can still collide when two instances boot together, so take turns.
    await db.tx(async (q) => {
      await q.query('SELECT pg_advisory_xact_lock($1)', [SCHEMA_LOCK]);
      await q.query(schema);
    });
  } catch (err) {
    await pool.end();
    throw err;
  }
  return db;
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
