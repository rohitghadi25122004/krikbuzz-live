# Krikbuzz Live

A real-time cricket match centre. A simulated T20 match runs without a break, one ball every 2.5 seconds. Fans follow it live, predict overs, chat, and ask questions about the match. Teams and players are fictional.

Live link: not deployed yet

## Run it

Needs Node 22.18 or newer. No database, account or key is required.

```sh
npm install
npm run build
npm start
```

Open <http://localhost:3000>. Data is kept in `data/`.

To work on the web app, run `npm run dev` and `npm run dev:web` in two terminals and open the address the second one prints.

## Settings

All optional. Copy `.env.example` to `.env`, or set them in the environment.

| Variable | Default | Meaning |
|---|---|---|
| `PORT` | `3000` | |
| `DATABASE_URL` | embedded database | Postgres address |
| `DATA_DIR` | `./data/pg` | Where the embedded database lives |
| `REDIS_URL` | none | Needed only for more than one instance |
| `JWT_SECRET` | generated, kept in the database | Signs login tokens; at least 32 characters, or the server will not start |
| `ADMIN_EMAIL`, `ADMIN_PASSWORD` | none | Creates the admin account at start; the password must be 8 to 128 characters |
| `BALL_INTERVAL_MS` | `2500` | Time between balls, 100 to 3000 |
| `OVERS` | `20` | Overs per innings |
| `KEEP_GAMES` | `10` | Old demo games to keep |
| `AUTO_START` | `1` | `0` starts the server without bowling |
| `GROQ_API_KEY`, `GEMINI_API_KEY`, `OPENROUTER_API_KEY` | none | AI providers, tried in this order; each has an optional `*_MODEL`. Gemini also has `GEMINI_BACKUP_MODEL`, used when the first model is overloaded |
| `LLM_BASE_URL`, `LLM_MODEL`, `LLM_API_KEY` | none | Any other OpenAI-compatible server |
| `VAPID_SUBJECT` | `mailto:admin@example.com` | Contact address given to push services |
| `LLM_MAX_PER_MINUTE`, `LLM_MAX_PER_DAY` | per provider; Gemini 15 and 500 | Most AI calls each server makes. Gemini's 500 is a cautious guess: use your real limit from AI Studio |
| `TRUST_PROXY` | `0` | How many reverse proxies are in front (`true` = 1). See [DEPLOY.md](docs/DEPLOY.md) |

`BALL_INTERVAL_MS` and `OVERS` apply until a match has its first ball. With no AI key, commentary, answers and summaries come from built-in rules and are labelled as such. With one, there is a daily budget, and most commentary is still built-in text: see [Walkthrough](docs/WALKTHROUGH.md).

## Tests

```sh
npm run typecheck
npm run test:unit
npm run test:contract     # boots the app and checks it over HTTP and WebSocket
```

The contract tests were written from the specification, not the code. They can check a deployed site too: `BASE_URL=https://... npm run test:contract`.

Load test against a running server: every viewer must get every ball once, in order, within a second, while a fifth of them drop out and reconnect.

```sh
node tests/load/fanout.ts --url http://localhost:3000 --clients 50 --seconds 40
```

The server accepts 200 sockets per address, so keep `--clients` below that.

Failover: starts two servers, kills the one that is bowling, and checks that the match goes on without a gap. Use a throwaway database.

```sh
docker compose up -d db redis
DATABASE_URL=postgres://krikbuzz:krikbuzz@localhost:5432/krikbuzz REDIS_URL=redis://localhost:6379 node tests/load/two-instances.ts
```

## Features

| | What | Where | Checked by |
|---|---|---|---|
| M1 | Sign up and log in; fan and admin roles enforced on the server | [auth.ts](server/src/services/auth.ts), [middleware.ts](server/src/services/middleware.ts) | [auth](tests/contract/auth.test.ts), [simulate](tests/contract/simulate.test.ts) |
| M2 | Every ball stored with a sequence number; runs, wickets, overs and run rate correct to the ball | [scoring.ts](shared/scoring.ts), [repo.ts](server/src/services/repo.ts) | [scorecard](tests/contract/scorecard.test.ts): recounts a full match from the raw balls |
| M3 | Every fan gets every ball within a second; a returning fan gets the missed ones first, in order | [hub.ts](server/src/realtime/hub.ts) | [live](tests/contract/live.test.ts), [fanout](tests/load/fanout.ts) |
| M4 | Predict the runs in the next over: locked at its first ball, one per fan, 10 / 3 / 0 points, live leaderboard | [predictions.ts](server/src/services/predictions.ts) | [predictions](tests/contract/predictions.test.ts) |
| M5 | Live chat, 5 messages per 10 s, abuse blocked by rules and AI | [chat.ts](server/src/services/chat.ts), [moderation.ts](server/src/ai/moderation.ts) | [chat](tests/contract/chat.test.ts): rules only |
| M6a | A line of commentary for every ball, from the ball data only, never delaying the feed | [commentary.ts](server/src/ai/commentary.ts) | [live](tests/contract/live.test.ts): built-in text only |
| M6b | "Ask the match" answers from stored data and refuses the rest | [ask.ts](server/src/ai/ask.ts) | [ask](tests/contract/ask.test.ts): rules only |
| M7 | Mobile layout, loading, empty and error states, keyboard and screen reader basics | [web/src](web/src) | Layout checked in a browser at 360, 375 and 1280 px. Not yet tried with a screen reader |
| G1 | Two instances with Redis; one takes over when the other dies | [bus.ts](server/src/realtime/bus.ts), [runner.ts](server/src/sim/runner.ts) | [two-instances](tests/load/two-instances.ts): passed on real Postgres with a small stand-in for Redis, not yet on a real Redis |
| G2 | Innings summary with 3 highlights | [summary.ts](server/src/ai/summary.ts) | [scorecard](tests/contract/scorecard.test.ts): built-in text only |
| Bonus | Push notification when a wicket falls | [push.ts](server/src/services/push.ts), [sw.js](web/public/sw.js) | [matches](tests/contract/matches.test.ts) covers subscribing. Delivery to a browser: built, not verified |
| Bonus | Installable app that shows the last scorecard offline | [offline.ts](web/src/lib/offline.ts), [sw.js](web/public/sw.js) | Checked in a browser: with the server stopped, the app opens and shows the scorecard. Installing on a phone: not verified |
| Bonus | Ask by voice | [voice.ts](web/src/lib/voice.ts) | Built, not verified |

The always-live `demo` match is checked by [loop](tests/contract/loop.test.ts): it starts the next game by itself, and `seq` keeps counting.

## More

- [Architecture](docs/ARCHITECTURE.md)
- [API](docs/API.md)
- [Deploying](docs/DEPLOY.md)
- [Walkthrough](docs/WALKTHROUGH.md): reconnects, keeping AI honest, and what breaks at 100,000 fans
