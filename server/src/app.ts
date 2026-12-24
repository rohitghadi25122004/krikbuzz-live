import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { extname } from 'node:path';
import express from 'express';
import type { ErrorRequestHandler, RequestHandler } from 'express';
import type { ApiError, Ball } from '../../shared/protocol.ts';
import { createAsker } from './ai/ask.ts';
import { createCommentator } from './ai/commentary.ts';
import { createLlm } from './ai/llm.ts';
import { createModerator } from './ai/moderation.ts';
import { createSummarizer } from './ai/summary.ts';
import { createDb } from './db/index.ts';
import { HttpError } from './errors.ts';
import { createBus } from './realtime/bus.ts';
import { createHub } from './realtime/hub.ts';
import { createRateLimiter } from './realtime/rate-limit.ts';
import { askRoutes } from './routes/ask.ts';
import { authRoutes } from './routes/auth.ts';
import { chatRoutes } from './routes/chat.ts';
import { healthRoutes } from './routes/health.ts';
import { matchesRoutes } from './routes/matches.ts';
import { predictionsRoutes } from './routes/predictions.ts';
import { pushRoutes } from './routes/push.ts';
import { simulateRoutes } from './routes/simulate.ts';
import { createAuth } from './services/auth.ts';
import { createChat } from './services/chat.ts';
import { createPredictions } from './services/predictions.ts';
import { createPush } from './services/push.ts';
import { createRepo } from './services/repo.ts';
import { seedMatches } from './services/seed.ts';
import { createRunner } from './sim/runner.ts';
import type { AppContext, Config, RunningApp } from './types.ts';

const ROUTES = [healthRoutes, authRoutes, matchesRoutes, simulateRoutes, predictionsRoutes, chatRoutes, askRoutes, pushRoutes];

const securityHeaders: RequestHandler = (req, res, next) => {
  // Older Safari does not treat 'self' as covering WebSockets, so name this host's ws origins too.
  const host = req.headers.host ?? '';
  const sockets = /^[\w.\-:[\]]+$/.test(host) ? ` ws://${host} wss://${host}` : '';
  res.set({
    'Content-Security-Policy': [
      "default-src 'self'", `connect-src 'self'${sockets}`, "img-src 'self' data:", "font-src 'self' data:", "style-src 'self' 'unsafe-inline'",
      "object-src 'none'", "base-uri 'self'", "form-action 'self'", "frame-ancestors 'none'",
    ].join('; '),
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'strict-origin-when-cross-origin',
    'Permissions-Policy': 'camera=(), microphone=(self), geolocation=()',
    'Cross-Origin-Opener-Policy': 'same-origin',
  });
  if (req.secure) res.set('Strict-Transport-Security', 'max-age=31536000');
  next();
};

/** Postgres refusing text it cannot hold, such as a null character: the request is at fault, not the server. */
const BAD_TEXT = new Set(['22021', '22P05']);

const errorHandler: ErrorRequestHandler = (err, req, res, next) => {
  if (res.headersSent) { next(err); return; }
  const send = (status: number, body: ApiError): void => { res.status(status).json(body); };
  if (err instanceof HttpError) {
    res.set(err.headers);
    send(err.status, { error: err.message, code: err.code });
    return;
  }
  const { type, status, code } = (err ?? {}) as { type?: string; status?: number; code?: string };
  if (type === 'entity.parse.failed') send(400, { error: 'The request body is not valid JSON.', code: 'invalid_json' });
  else if (type === 'entity.too.large') send(413, { error: 'The request body is too large.', code: 'body_too_large' });
  else if (code !== undefined && BAD_TEXT.has(code)) send(400, { error: 'The request contains characters that are not allowed.', code: 'bad_request' });
  else if (status !== undefined && status >= 400 && status < 500) send(status, { error: 'Bad request.', code: 'bad_request' });
  else {
    console.error(`[http] ${req.method} ${req.path} failed:`, err);
    send(500, { error: 'Something went wrong. Please try again.', code: 'internal' });
  }
};

function buildHttp(ctx: AppContext): express.Express {
  const app = express();
  app.disable('x-powered-by');
  // Counted from our side, so the client address is one a proxy added, not whatever the client claims.
  if (ctx.config.trustedHops) app.set('trust proxy', ctx.config.trustedHops);
  app.use(securityHeaders);

  const noStore: RequestHandler = (_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); };
  app.use('/api', noStore, express.json({ limit: '16kb' }));
  for (const routes of ROUTES) app.use('/api', routes(ctx));
  app.use('/api', (req) => {
    throw new HttpError(404, 'not_found', `No API route for ${req.method} ${req.baseUrl}${req.path}`);
  });

  const root = ctx.config.webDist;
  app.use(express.static(root, {
    index: false,
    setHeaders(res, file) {
      // Vite puts a content hash in every name under assets/, so those files never change.
      const hashed = /[\\/]assets[\\/]/.test(file.slice(root.length));
      res.setHeader('Cache-Control', hashed ? 'public, max-age=31536000, immutable' : 'no-cache');
    },
  }));
  app.use((req, res, next) => {
    // Page URLs get the app; a missing file must stay a 404, not turn into HTML.
    if ((req.method !== 'GET' && req.method !== 'HEAD') || extname(req.path)) {
      throw new HttpError(404, 'not_found', 'Not found.');
    }
    res.sendFile('index.html', { root, cacheControl: false, headers: { 'Cache-Control': 'no-cache' } }, (err) => {
      if (!err) return;
      const missing = (err as NodeJS.ErrnoException).code === 'ENOENT';
      next(missing ? new HttpError(404, 'web_not_built', 'The web app is not built. Run "npm run build".') : err);
    });
  });
  app.use(errorHandler);
  return app;
}

export async function createApp(
  config: Config, overrides: Partial<Pick<AppContext, 'db' | 'bus' | 'limiter' | 'llm'>> = {},
): Promise<RunningApp> {
  const db = overrides.db ?? await createDb(config);
  const repo = createRepo(db);
  const bus = overrides.bus ?? await createBus(config);
  const limiter = overrides.limiter ?? createRateLimiter(config);
  const llm = overrides.llm ?? createLlm(config.llmProviders);
  await seedMatches(db, config);

  const auth = await createAuth({ db, config });
  const hub = createHub({ repo, bus, config });
  const runner = createRunner({ db, repo, bus, config });
  // AI calls are only worth spending while someone is connected.
  const commentator = createCommentator({ llm, repo, bus, isWatched: hub.isWatched });
  const summarizer = createSummarizer({ llm, repo, bus, isWatched: hub.isWatched });
  const moderator = createModerator({ llm });
  const asker = createAsker({ llm, repo });
  const predictions = createPredictions({ db, repo, bus });
  const chat = createChat({ db, repo, bus, moderator, limiter });
  const push = await createPush({ db, config });
  const ctx: AppContext = {
    config, db, repo, bus, limiter, hub, runner, llm, commentator, moderator, asker, summarizer, predictions, chat, push, auth,
  };

  // The runner does not wait for listeners, so remember them: close() must not pull the database from under one.
  const pending = new Set<Promise<void>>();
  const listen = (fn: (ball: Ball) => void | Promise<void>): void => {
    runner.onBall((ball) => {
      const work = Promise.resolve(fn(ball)).finally(() => pending.delete(work));
      pending.add(work);
      return work;
    });
  };
  listen((ball) => predictions.onBall(ball));
  listen((ball) => commentator.onBall(ball));
  listen((ball) => summarizer.onBall(ball));
  listen((ball) => push.onBall(ball));

  const server = createServer(buildHttp(ctx));
  hub.attach(server);

  const settleMissed = async (): Promise<void> => {
    for (const { id } of await repo.listMatches()) await predictions.recover(id);
  };
  await settleMissed();
  if (config.autoStart) await runner.start();
  // A leader that dies between saving an over's last ball and scoring it leaves that over for whoever is still up.
  const settleTimer = setInterval(() => {
    settleMissed().catch((err: unknown) => console.error('Settling missed overs failed:', err));
  }, 30_000);
  settleTimer.unref();

  let closed: Promise<void> | null = null;
  const shutdown = async (): Promise<void> => {
    // Stop the sources first, then the work they started, then what that work depends on.
    clearInterval(settleTimer);
    const httpClosed = server.listening ? new Promise<void>((done) => { server.close(() => done()); }) : Promise.resolve();
    await runner.stop();
    await Promise.race([Promise.allSettled(pending), new Promise((done) => { setTimeout(done, 3000).unref(); })]);
    await commentator.close();
    await hub.close();
    server.closeIdleConnections();
    const force = setTimeout(() => server.closeAllConnections(), 2000);
    await httpClosed;
    clearTimeout(force);
    // Injected parts may be shared with another app, so whoever made them closes them.
    if (!overrides.limiter) await limiter.close();
    if (!overrides.bus) await bus.close();
    if (!overrides.db) await db.close();
  };

  return {
    ctx, server,
    listen: (port = config.port) => new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(port, () => {
        server.off('error', reject);
        resolve((server.address() as AddressInfo).port);
      });
    }),
    close: () => (closed ??= shutdown()),
  };
}
