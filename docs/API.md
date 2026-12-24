# API

Base URL: the server's own origin (`http://localhost:3000` locally). Bodies and replies are JSON. The exact types are in [`shared/protocol.ts`](../shared/protocol.ts).

Match ids: `demo` (always live, loops) and `final` (starts when an admin starts it).

Protected endpoints need `Authorization: Bearer <token>` from signup or login.

## Accounts

| Method and path | Auth | Body | Success |
|---|---|---|---|
| `GET /api/health` | | | 200 `{status: "ok"}`, or 503 `{status: "degraded"}` |
| `POST /api/auth/signup` | | `{email, password, name}` | 201 `{token, user}` |
| `POST /api/auth/login` | | `{email, password}` | 200 `{token, user}` |
| `GET /api/auth/me` | yes | | 200 `{user}` |

`degraded` means the demo has had no new ball for 30 s. After a start it can take 60 to 90 s to show.

Every signup is a `fan`; a `role` in the body is ignored. Signup refuses reserved names (400) and abusive ones (422), and can answer 503 `busy` when too many arrive at once. The only admin is the one set by `ADMIN_EMAIL` and `ADMIN_PASSWORD`; changing that password ends the admin's old sessions.

## Matches

| Method and path | Auth | Success |
|---|---|---|
| `GET /api/matches` | | 200 `{matches: MatchSummary[]}` |
| `GET /api/matches/:id` | | 200 `{match, state}`: `state` is the full scorecard of the current game |
| `GET /api/matches/:id/balls?since=<seq>` | | 200 `{balls}`: every ball with a higher `seq`, ascending |
| `GET /api/matches/:id/summaries` | | 200 `{summaries}`: innings summaries |
| `POST /api/matches/:id/simulate` | admin | 200 `{status, matchId, intervalMs, lastSeq}` |

`simulate` takes any of:

- `action`: `start` (default), `pause` or `resume`. The demo cannot be paused.
- `next`: `wicket`, `four` or `six` forces the next delivery.
- `intervalMs`: 100 to 3000, time between balls.

## Predictions

| Method and path | Auth | Body | Success |
|---|---|---|---|
| `POST /api/matches/:id/predictions` | yes | `{innings, over, bucket}` | 201 `{prediction}` |
| `GET /api/matches/:id/predictions/me` | yes | | 200 `{predictions, window}` |
| `GET /api/matches/:id/leaderboard?limit=` | | | 200 `{leaderboard}`, at most 100 |

- `over` is 1-based. `bucket` is `0-5`, `6-10` or `11+` runs in the over, extras included.
- An over can be predicted until its first ball. `window` is the next open over, or `null`.
- Points: 10 for the right bucket, 3 for a neighbouring one, otherwise 0. The leaderboard adds up every game of the match.

## Chat, questions, push

| Method and path | Auth | Body | Success |
|---|---|---|---|
| `GET /api/matches/:id/chat` | | | 200 `{messages}`, oldest first |
| `POST /api/matches/:id/chat` | yes | `{text}`, 1 to 300 characters | 201 `{message}` |
| `POST /api/matches/:id/ask` | | `{question}` | 200 `{answer, grounded, intent}` |
| `GET /api/push/key` | | | 200 `{publicKey}` |
| `POST /api/matches/:id/push` | yes | `{subscription}` from `PushManager.subscribe()` | 201 |
| `DELETE /api/matches/:id/push` | yes | `{endpoint}` | 200 |

Limits: chat 5 messages per 10 s per fan (blocked ones count), questions 10 per minute per fan or IP address.
`grounded: false` means the stored match data could not answer the question.

## Errors

Always `{error, code}`, except the health check: `error` is for people, `code` for programs.

| Status | Codes |
|---|---|
| 400 | `bad_request`, `invalid_input`, `invalid_since`, `invalid_json` |
| 401 | `unauthorized` (missing, expired or altered token), `bad_credentials` |
| 403 | `forbidden` |
| 404 | `not_found`, `match_not_found` |
| 409 | `email_taken`, `over_locked`, `endpoint_taken`, `already_predicted`, `always_live`, `not_live`, `match_complete` |
| 413 | `body_too_large` (over 16 KB) |
| 422 | `blocked` (abusive chat message or name) |
| 429 | `rate_limited`, with a `Retry-After` header in seconds |
| 500 | `internal` |
| 503 | `busy`, with a `Retry-After` header in seconds |

## WebSocket

`GET /ws?matchId=<id>&since=<seq>`. The server only sends; it expects nothing from the client. No login is needed.

- With `since`: every stored ball after that `seq`, in order, then `replay_complete`, then live messages.
- Without `since`: live messages only.

| `type` | Contents | When |
|---|---|---|
| `ball` | A `Ball`, fields at the top level | Every delivery |
| `replay_complete` | `lastSeq`, `replayed` | Once, after the replay |
| `commentary` | `matchId`, `seq`, `text`, `source` | After the ball; replayed balls already carry it |
| `chat` | `message` | Each accepted message |
| `over_result` | `matchId`, `game`, `innings`, `over`, `runs`, `bucket` | An over is scored |
| `leaderboard` | `matchId`, `entries` | After `over_result` |
| `summary` | `summary` | An innings ends |
| `presence` | `matchId`, `online` | The number of viewers changes, at most every 2 s |

`source` is `ai` or `template`. `seq` starts at 1, grows by one per ball and never resets, even when the demo starts a new game.

Close codes: `4400` bad `matchId` or `since`, `4404` unknown match, `4429` more than 200 connections from one address, `1001` server restarting, `1011` temporary failure. After `1001` or `1011`, reconnect with the last `seq` you have.
