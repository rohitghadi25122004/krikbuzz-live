import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Config } from './types.ts';
import { providersFromEnv } from './ai/llm.ts';
import { isPasswordLength } from './services/auth.ts';

const MIN_SECRET = 32;

const ROOT = fileURLToPath(new URL('../../', import.meta.url));

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  // An empty value (as in a copied .env.example) means "not set".
  const text = (key: string): string | null => env[key]?.trim() || null;
  const int = (key: string, fallback: number, min: number, max: number): number => {
    const raw = text(key);
    if (raw === null) return fallback;
    const n = Number(raw);
    if (!Number.isFinite(n)) throw new Error(`${key} must be a number, got "${raw}"`);
    return Math.min(max, Math.max(min, Math.round(n)));
  };
  const flag = (key: string, fallback: boolean): boolean => {
    const raw = text(key)?.toLowerCase();
    return raw === undefined ? fallback : ['1', 'true', 'yes', 'on'].includes(raw);
  };
  /** A number of proxies, or true/false for one or none. */
  const hops = (key: string): number => {
    const raw = text(key)?.toLowerCase() ?? '0';
    if (/^\d{1,2}$/.test(raw)) return Number(raw);
    if (['true', 'yes', 'on'].includes(raw)) return 1;
    if (['false', 'no', 'off'].includes(raw)) return 0;
    throw new Error(`${key} must be true, false or a number of proxies, got "${raw}"`);
  };
  const dataDir = text('DATA_DIR') ?? './data/pg';

  // Anyone who guesses the secret can sign in as the admin, so a weak one must not go unnoticed.
  const jwtSecret = text('JWT_SECRET');
  if (jwtSecret !== null && jwtSecret.length < MIN_SECRET) {
    throw new Error(`JWT_SECRET must be at least ${MIN_SECRET} characters. Leave it empty to have a strong one made and kept in the database.`);
  }
  const adminEmail = text('ADMIN_EMAIL'), adminPassword = text('ADMIN_PASSWORD');
  if (adminEmail && adminPassword && !isPasswordLength(adminPassword)) throw new Error('ADMIN_PASSWORD must be 8 to 128 characters.');

  return {
    port: int('PORT', 3000, 0, 65535),
    databaseUrl: text('DATABASE_URL'),
    dataDir: dataDir.startsWith('memory://') ? dataDir : resolve(ROOT, dataDir),
    redisUrl: text('REDIS_URL'),
    jwtSecret, adminEmail, adminPassword,
    ballIntervalMs: int('BALL_INTERVAL_MS', 2500, 100, 3000),
    oversPerInnings: int('OVERS', 20, 1, 50),
    keepGames: int('KEEP_GAMES', 10, 1, 100_000),
    llmProviders: providersFromEnv(env),
    vapidSubject: text('VAPID_SUBJECT') ?? 'mailto:admin@example.com',
    instanceId: randomUUID(),
    trustedHops: hops('TRUST_PROXY'),
    webDist: resolve(ROOT, 'dist/web'),
    autoStart: flag('AUTO_START', true),
  };
}
