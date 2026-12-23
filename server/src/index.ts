import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';

const envFile = fileURLToPath(new URL('../../.env', import.meta.url));
// Variables already set in the shell win over the file.
if (existsSync(envFile)) process.loadEnvFile(envFile);

const config = loadConfig();
const app = await createApp(config);
const port = await app.listen(config.port);
console.log(`Krikbuzz Live is running at http://localhost:${port}`);

let closing = false;
async function shutdown(signal: string): Promise<void> {
  if (closing) return;
  closing = true;
  console.log(`${signal} received, shutting down`);
  // A stuck connection must not keep the process alive for ever.
  setTimeout(() => process.exit(1), 10_000).unref();
  try {
    await app.close();
    process.exit(0);
  } catch (err) {
    console.error('Shutdown failed:', err);
    process.exit(1);
  }
}
process.on('SIGINT', () => void shutdown('SIGINT'));
process.on('SIGTERM', () => void shutdown('SIGTERM'));
