# Krikbuzz Live: audit report

- **Date:** 24 December 2026
- **Code:** commit `188c091` on `main`. No application source was changed.
- **Where it ran:** a local 4-core Linux container with Node 22, PostgreSQL 16 and Redis 7. Nothing was run against production, because the app is not deployed.
- **Scope:** Phases 1 to 11 of the audit specification. The copy supplied stops partway through Phase 12, so any scoring format it asks for is not covered.

## 1. Verdict

**Strong demo or assessment project. Not ready for a public production launch.**

- All six core features (M1 to M6) work. One wording in the spec, "one commentary request per ball", is deliberately not followed.
- No critical vulnerability was found, and no secret is in the code or Git history.
- The gaps are mostly in running it as a real service: monitoring, backups, account recovery, chat moderation tools and privacy.

| Phase | Result | Main reason |
|---|---|---|
| 1 Discovery | Done | Architecture in section 2 |
| 2 M1 Authentication | Mostly met | No server logout, password reset or token refresh |
| 2 M2 Scorecard | Met | |
| 2 M3 WebSocket | Mostly met | No Origin check or connection login; the feed is public and read-only |
| 2 M4 Predictions | Met | |
| 2 M5 Chat | Mostly met | Limits work; the backup word filter is easy to get around |
| 2 M6 AI | Mostly met | Calls are batched; a two-server fault turns AI commentary off (M-1) |
| 2 Redis, summaries | Met, with M-1 | |
| 3 Security | Mostly met | No critical issue; several medium ones |
| 4 Performance | Mostly met | Some public reads are neither limited nor cached |
| 5 Scalability | Partly met | Measured to 5,000 viewers; nothing above that |
| 6 Code quality | Met | No linter |
| 7 Testing | Mostly met | Almost no tests of the web pages |
| 8 Dependencies | Met | |
| 9 DevOps, monitoring | **Not met** | No metrics, alerts, error tracking or versioned migrations |
| 10 Privacy, recovery | **Partly met** | Ball data is safe; no backups, account deletion or AI notice |
| 11 UX, accessibility | Met where tested | Not tested with a screen reader or a real phone |

## 2. Architecture

One Node process serves the React app, the Express API and the WebSocket feed. PostgreSQL (or the embedded PGlite) is the source of truth.

- **Ball flow:** a database lease picks one server to bowl. Each ball is saved in a transaction, then published to viewers. AI commentary follows separately.
- **Several servers:** Redis Pub/Sub carries messages. Viewers also check the database every 2 s, so a lost Redis message is repaired.
- **External services:** AI providers (Groq, Gemini, OpenRouter) and browser push services.
- **Sensitive data:** emails, password hashes, chat, push endpoints, and the JWT secret (in the environment, or in the `settings` table).
- **Single point of failure:** the PostgreSQL database.

## 3. Findings

### High: fix before a public launch

| ID | Problem | Evidence | Fix |
|---|---|---|---|
| H-1 | **Nobody would know if it broke.** There are only console logs and `/api/health`. No metrics, structured logs, error tracking or alerts. | `server/src/routes/health.ts` | Add an uptime alert and error tracking first, then the metrics in section 8. |
| H-2 | **No backups, restore steps or versioned migrations.** Tables are created with `CREATE TABLE IF NOT EXISTS`, so a changed column never reaches an existing database. | `server/src/db/schema.sql`; `docs/DEPLOY.md:38` says the free database expires after 30 days with no backups | Use a paid database with backups, test one restore, and add numbered migrations. |
| H-3 | **Chat has no human controls.** No report, delete-message, mute or ban function exists, even for the admin. | `server/src/routes/chat.ts:8-12` has only send and list | Add admin delete and ban, and a report button. |
| H-4 | **The word filter is weak when AI is off or down.** It passed 14 of 28 abusive samples I wrote. It blocked 0 of 10 clean cricket phrases. | Passed: look-alike letters ("fսck", "ꜰᴜᴄᴋ"), misspellings ("phuq", "fxck"), Hindi insults, religious hate, "end your life" | Convert look-alike letters, add these cases to the tests, and depend on H-3 for the rest. The samples were deliberately hard and were not run through the AI. |
| H-5 | **Users are not told in the app that chat and questions go to an outside AI provider.** The docs say free Gemini usage may be used to improve Google's products. | `docs/WALKTHROUGH.md:47`; no notice found in `web/src` | Add a short notice and privacy page. Use a paid tier for real users. |
| H-6 | **No password reset or account deletion.** A forgotten password means a lost account. | `/api/auth/*` has only signup, login and me | Add email verification, reset and delete. |

### Medium

| ID | Problem | Evidence | Fix |
|---|---|---|---|
| M-1 | **Bug: with two servers, AI commentary and summaries can switch off.** The bowling server counts only its own viewers, so if everyone is connected to the other one it thinks nobody is watching. | `server/src/app.ts:125`. Viewer on the other server: 13 balls, **0 AI calls**. Viewer on the bowling server: 13 balls, 2 AI calls. Fans still get template lines. | Share viewer counts between servers. |
| M-2 | **Weak secrets are accepted.** The app started with a 1-character `JWT_SECRET` and a 2-character admin password. I then forged a working admin token. | `server/src/config.ts:38-40` | Refuse to start if the secret is under 32 characters or the password is short. The defaults are safe: a random secret is generated when none is set. |
| M-3 | **Sign out does not end the session on the server.** A copied token works for up to 7 days unless the password changes. It is kept in `localStorage`, where any script injection could read it. | `server/src/services/auth.ts:6`; `web/src/lib/auth.tsx:19`; no logout route | Add a session version per user, or short tokens with a refresh cookie. |
| M-4 | **Several public reads have no limit or cache**: match list, match, leaderboard, summaries, chat history. | 1,000 of 1,000 requests from one address succeeded. `/balls` correctly refused 100 of 400. | Add a limit per address and a 1-second cache. |
| M-5 | **The leaderboard is recalculated from every prediction.** | 142 ms with 400,000 predictions and 20,000 users, reading the whole table | Fine for now. Keep a running total per user before large use. |
| M-6 | **Login lock is per address and email, in each server's memory.** Many addresses can still guess at one account. | `server/src/routes/auth.ts:16` | Add a slower limit per email, shared through Redis. |
| M-7 | **Web pages are barely tested.** No browser tests exist in the project. | Unit coverage: components 23% of lines, `App.tsx` 0% | Add 3 or 4 browser tests for the main journeys. |
| M-8 | **Chat, users and old predictions are never deleted.** | Only old balls and summaries are pruned | Decide how long to keep them. |

### Low

| ID | Problem | Evidence |
|---|---|---|
| L-1 | A null character in an email or match ID gives a 500 instead of a 400. The app keeps running. | `GET /api/matches/%00`, signup, login |
| L-2 | An email containing a broken Unicode character is accepted at signup. | Returned 201 |
| L-3 | Any signed-in user can remove another user's push subscription if they know its secret address. | `server/src/services/push.ts:97-98`; confirmed |
| L-4 | Signup reveals whether an email is registered. Login does not. | `server/src/services/auth.ts:162` |
| L-5 | WebSocket accepts any website's Origin, and has no message rate limit or total connection limit. 20,000 small messages did not interrupt the feed. | `server/src/realtime/hub.ts:296` |
| L-6 | Two users can have the same display name, so chat impersonation is possible. | Confirmed |
| L-7 | The styles rule in the content security policy allows inline styles. | `server/src/app.ts:42` |
| L-8 | No linter, formatter or security scan in CI. Actions and the Docker image are pinned by tag only. | `.github/workflows/ci.yml` |
| L-9 | Admin match controls leave no audit trail. | `server/src/routes/simulate.ts:36` |
| L-10 | `push_subscriptions` has no index on user or match. | `server/src/db/schema.sql:33` |
| L-11 | `/.env` returns the web page with a 200. **No file is exposed**, but scanners will flag it. | Confirmed |

### Credentials

No real credential was found in the source, build output or Git history.

## 4. What is solid

- **Scorecard:** every ball is saved before it is shown, and sequence numbers are enforced by the primary key. The scorecard is rebuilt from saved balls.
- **Reconnecting:** missed balls are replayed in order before live ones, with no gaps or repeats across server failover.
- **Predictions:** one per fan per over, enforced by the database. Locking and scoring are safe when requests arrive together.
- **Roles:** a `role` sent at signup is ignored. A fan calling the match controls gets 403, and no token gets 401. Forged, edited and `alg=none` tokens are rejected when the secret is strong.
- **Passwords:** salted scrypt, and the same login answer for unknown emails.
- **Injection:** all SQL uses parameters. React escapes chat text. Path traversal and internal push addresses were refused.
- **AI:** it never supplies statistics. For questions it can only choose the question type, and code calculates the answer.

**One commentary request per ball** is not followed literally. Balls are grouped and there is a daily limit (500 calls by default for Gemini), so most lines come from templates. Every ball still gets a line. This is a sensible way to control cost, but a strict marker may count it as a miss.

## 5. Scalability

One server, viewers on the same machine, one ball per second (2.5 times faster than the default). Each step lasted 9 seconds. Chat traffic, internet delay and TLS were not included.

| Viewers | Typical | Slowest 1% from | Slowest | CPU (one core) | Memory | Balls missed |
|---|---|---|---|---|---|---|
| 50 | 3 ms | 4 ms | 4 ms | 1% | 102 MB | 0 |
| 500 | 5 ms | 8 ms | 8 ms | 1% | 110 MB | 0 |
| 2,000 | 12 ms | 30 ms | 33 ms | 5% | 124 MB | 0 |
| 5,000 | 27 ms | 81 ms | 95 ms | 10% | 152 MB | 0 |
| 50,000 | **Not tested** | | | | | |
| 100,000 | **Not tested** | | | | | |

**Likely first bottleneck** (a judgement, not a measurement):

| Viewers | First limit | Before growing |
|---|---|---|
| 50 to 500 | None expected | Nothing |
| 5,000 | Busy chat, since every message goes to everyone; and everyone reconnecting at once | Load-test chat and reconnects |
| 50,000 | Chat volume, open-connection limits and the 10-connection database pool | Several servers, Redis, a load balancer, sampled chat |
| 100,000 | Chat. The project's own docs say the same. | Split chat into rooms |

**The ten failure scenarios**

| # | Scenario | Result |
|---|---|---|
| 1 | Database down | **Tested.** Requests gave 500, the process stayed up, and the match resumed by itself. Health still said 200 after 4 s; it is designed to change after 30 to 60 s. |
| 2 | Redis down | **Tested.** The match carried on and recovered. |
| 3 | AI unavailable | Covered by the unit tests. Templates and the word filter take over (see H-4). |
| 4 | A server crashes | **Tested.** 20 viewers, no gaps or repeats, but the match paused for 9.3 s. |
| 5 | Connection drops | **Tested** by the contract tests. |
| 6 | Simulator restarts | **Tested** with `kill -9`: 10 balls, no gaps. Normal stop took about 0.4 s. |
| 7 | Database pool exhausted | **Not tested.** The code waits up to 10 s, then fails the request. |
| 8 | Two servers start the same match | **Tested.** The lease allowed one bowler. |
| 9 | Mass reconnect | **Not tested.** The code shares identical reads. |
| 10 | Malformed or oversized messages | **Tested.** Large bodies gave 413, large frames were closed, bad JSON gave 400. Exception: L-1. |

## 6. Commands and results

| Check | Result |
|---|---|
| `npm ci` | OK |
| `npm run typecheck` | No errors |
| `npm run build` | OK. JavaScript 88.5 KB and CSS 6.2 KB compressed |
| `npm run test:unit` | 676 passed |
| `npm run test:contract` | 85 passed, 1 skipped |
| Coverage, unit tests only, in a separate copy | 75% of lines. AI 98%, services 99%, realtime 98%, scoring 100% |
| `tests/load/two-instances.ts` | Exit 0, passed |
| GitHub CI on `188c091` | All 5 jobs passed |
| `npm audit` | Exit 0, 0 known vulnerabilities |
| `npm outdated` | Vite has a patch update. Vitest 5 is a major update and should not be rushed |
| Circular imports (`madge`) | None in 68 files |
| Secret pattern scan of all Git history | No matches |
| axe accessibility scan, 5 tabs and the sign-in box, at 360, 768 and 1280 px | 0 WCAG A or AA violations, no sideways scrolling |

**Not executed**

| Item | Why |
|---|---|
| Docker image build | Docker is not running in this container, and CI does not build it either |
| Lint and format | The project has neither |
| Static security scanner | None is set up; the code was reviewed by hand |
| Live AI provider quality and cost | No key was used |
| Push delivery, voice, phone install, screen reader | Need real devices |
| Long-session stability | Needs hours |
| Proxy address setting (`TRUST_PROXY`) on Render | Needs a deployment |

## 7. Code and dependencies

- Strict TypeScript, no `any`, no unsafe HTML, no circular imports, and one shared scoring module for server and web.
- 213 packages, all with integrity hashes. Only `fsevents` runs an install script. Licences are permissive, apart from 13 packages under MPL-2.0, which is fine for normal use.

## 8. Recommended order

1. **Now:** fix M-1, M-2, L-1 and L-3, which are small changes.
2. **Before the public can use it:** H-1 to H-6, then M-3, M-4 and M-6. Build the Docker image and check `TRUST_PROXY` on the host.
3. **Before large crowds:** load-test chat and mass reconnects, then M-5 and M-8.
4. **Alongside:** browser tests, a linter and a secret scan in CI.

**Metrics worth adding first:** time since the last ball, viewer count, delivery delay, request errors and speed, database pool use, Redis status, and AI calls, failures and tokens. Alert if no ball arrives for 15 seconds.
