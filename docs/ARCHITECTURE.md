# Architecture

One Node process serves the API, the WebSocket feed and the built web app. State lives in Postgres, or in an embedded Postgres (PGlite) when `DATABASE_URL` is not set.

```mermaid
flowchart LR
  R[Runner: bowls a ball] -->|1. one transaction| DB[(Postgres)]
  R -->|2. publish| B[Bus: in-process or Redis]
  B --> H[Hub: WebSocket fan-out]
  H --> F[Fans]
  R -->|3. after publish| L[Predictions, commentary, summary, push]
  L --> DB
  L --> B
  F -->|HTTP| A[API routes]
  A --> DB
  A -->|chat| B
```

## The path of a ball

1. **Compute.** `engine/simulate.ts` turns the current state into the next delivery.
2. **Store.** One transaction locks the match row, checks that `seq` is exactly the last one plus 1, inserts the ball and moves the counter. The primary key `(match_id, seq)` rules out duplicates.
3. **Publish.** Only a stored ball is published, so anything a fan has seen can be read again.
4. **Everything else.** Scoring predictions, commentary, summaries and push run after publishing. If one is slow or fails, the next ball still comes on time.

## Parts

| Part | Where | Job |
|---|---|---|
| Runner | `server/src/sim/runner.ts` | Bowls live matches; holds the lease |
| Engine | `server/src/engine/` | Rules of the simulated game and the teams |
| Scoring | `shared/scoring.ts` | Balls to scorecard; used by both server and browser |
| Repo | `server/src/services/repo.ts` | Match, ball and summary queries |
| Hub | `server/src/realtime/hub.ts` | Replay, ordering, fan-out, presence |
| Bus | `server/src/realtime/bus.ts` | Messages between instances |
| AI | `server/src/ai/` | Commentary, moderation, questions, summaries, and the checks on them |
| Web | `web/src/` | React app; also works offline with the last known score |

## Decisions

- **`seq` is the backbone.** One number per match that only grows by one. Reconnecting, ordering, duplicate removal and gap detection all use it.
- **The scorecard is calculated, not stored.** It is reduced from the balls of the current game, so it cannot disagree with them.
- **One bowler among many instances.** A row in `leases` names the instance that bowls. It lasts 8 s and is renewed every second. If the holder dies, another instance takes it and goes on from the last stored ball. The `seq` check in step 2 would refuse a second bowler even if both believed they held the lease.
- **Redis is optional and may lose messages.** With Redis, each instance also compares its viewers with the database every 2 s and sends what they lack.
- **Predictions lock in the database.** Storing a ball and accepting a prediction lock the same match row, so a prediction cannot slip in as the over starts. A unique key allows one per fan and over.
- **AI is replaceable.** Any OpenAI-compatible provider works and several can be tried in order. Without one, or when a reply is late or wrong, built-in text is used and labelled `template`.
- **AI calls have a budget.** Each instance has one, split between commentary (55%), moderation (25%), questions (14%) and summaries (6%), so commentary cannot use up what moderation needs. It is spent only while a fan is connected, to any instance: they tell each other over Redis which matches are watched.

## Data

`matches`, `balls`, `users`, `predictions`, `chat_messages`, `innings_summaries`, `push_subscriptions`, `leases` and `settings` (generated keys), defined in [`schema.sql`](../server/src/db/schema.sql), which runs at every start. Balls of old demo games are deleted after `KEEP_GAMES` games; scored predictions stay.
