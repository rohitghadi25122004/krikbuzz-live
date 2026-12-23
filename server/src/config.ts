import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { resolve } from 'node:path';
import type { Config } from './types.ts';
import { providersFromEnv } from './ai/llm.ts';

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
  const dataDir = text('DATA_DIR') ?? './data/pg';

  return {
    port: int('PORT', 3000, 0, 65535),
    databaseUrl: text('DATABASE_URL'),
    dataDir: dataDir.startsWith('memory://') ? dataDir : resolve(ROOT, dataDir),
    redisUrl: text('REDIS_URL'),
    jwtSecret: text('JWT_SECRET'),
    adminEmail: text('ADMIN_EMAIL'),
    adminPassword: text('ADMIN_PASSWORD'),
    ballIntervalMs: int('BALL_INTERVAL_MS', 2500, 100, 3000),
    oversPerInnings: int('OVERS', 20, 1, 50),
    keepGames: int('KEEP_GAMES', 50, 1, 100_000),
    llmProviders: providersFromEnv(env),
    vapidSubject: text('VAPID_SUBJECT') ?? 'mailto:admin@example.com',
    instanceId: randomUUID(),
    trustProxy: flag('TRUST_PROXY', false),
    webDist: resolve(ROOT, 'dist/web'),
    autoStart: flag('AUTO_START', true),
  };
}
