# Walkthrough

## How does a reconnecting fan get the balls they missed?

Every ball has a `seq` that goes up by exactly one and never resets. The browser remembers the last one it has. When the connection drops, it waits a short random time and opens `/ws?matchId=demo&since=412`.

The danger is a ball bowled while the server is still reading the missed ones: send it now and it arrives out of order, ignore it and it is lost. So the hub works in this order:

1. Register the fan first, in waiting mode. From now on, live messages for this fan go into a queue.
2. Read every ball after 412 from the database.
3. Send them in order, then `replay_complete`.
4. Send the queue, skipping any ball the replay already contained, and switch to live.

A ball is stored before it is published, so it is always in the database read, in the queue, or in both. It is never in neither. If it is in both, `seq` shows that it was already sent.

The same check protects fans who never disconnected. If ball 420 arrives after 418, the hub reads 419 from the database before sending 420.

Code: `server/src/realtime/hub.ts`. Test: `tests/contract/live.test.ts` has twelve fans drop out twelve times each while balls keep coming, and requires an unbroken run of `seq` for each of them. Another test joins 150 times while a ball lands every few milliseconds, to hit the moment between replay and live.

## How is the AI stopped from inventing stats?

The model never gets to be the source of a number.

**Questions.** The model does not write the answer. Rules, or the model when the rules do not understand, choose one item from a fixed list such as `top_scorer` or `over_summary`. Code then calculates the answer from the stored balls. If the model names a player or an over that is not in the match or the question, its choice is thrown away. If nothing on the list fits, the reply is a refusal without numbers and `grounded` is `false`.

**Commentary.** The model gets the facts of one ball and writes one line. Before anyone sees it, code checks every number, including numbers written as words, against that ball. It also checks names, the kind of dismissal, who got out, and claims such as "four" or "won". One mismatch and the line is replaced by a built-in one.

**Innings summary.** Same idea: a number may appear only next to the player or team it belongs to.

**Nothing waits for the model.** The ball goes out first and the commentary follows. If no valid line exists within 10 seconds, the built-in one is used. Every text is labelled `ai` or `template`.

What remains: a checked line can still be dull or oddly worded, and a question can be matched to the wrong item. The number is then true, but answers something else.

**Most commentary is not AI.** Each server has a budget for AI calls: by default 500 a day with Gemini, a cautious guess at the free limit. Commentary gets 55% of it, 275 calls. One call covers about 3 balls, so that is roughly 34 minutes of AI lines a day while someone is watching. A full day needs about 11,500 calls. Every other ball gets built-in text.

What 40 live calls showed (`gemini-3.5-flash-lite`, before the budget was added):

| | Result |
|---|---|
| Commentary | 37 of 54 balls got an AI line; most misses were 503 "high demand" replies |
| Moderation | 10 of 10 correct, median 856 ms |
| Questions | No number that was missing from the match data, median 0.8 to 0.9 s |
| Summary | 1 tried, 1 accepted |

That is a small sample, not proof.

**Privacy.** Chat messages and questions are sent to the AI provider. Google's pricing page says that free-tier usage is used to improve its products. Use a paid tier, or no key, if that is not acceptable.

Code: `server/src/ai/`. Tests: `tests/unit/ask.test.ts` and `tests/contract/ask.test.ts`.

## What breaks first at 100,000 fans?

One process serving everyone, and with chat on, chat breaks before the balls do.

The figures below start from two measurements on a developer laptop: a ball message averages 572 bytes, and one process took 37 ms to get a ball to 1,000 viewers, with the viewers on the same machine. That is about 27,000 messages per second. Real servers and networks will differ, so treat the rest as estimates.

**1. Chat, at roughly 13,000 fans.** Each message goes to everyone. If fans send at a steady rate, messages grow with n and deliveries with n². Suppose 1% of fans send one message a minute:

| Fans | Messages per second | Deliveries per second |
|---|---|---|
| 1,000 | 0.17 | 170 |
| 12,700 | 2.1 | 27,000, all one process can do |
| 100,000 | 17 | 1.7 million, about 420 MB/s at 250 bytes each |

Nobody can read 17 messages a second anyway.

**2. Ball fan-out from one process, at roughly 27,000 fans.** Beyond that, the last fan gets the ball more than a second after the first. At 100,000 it takes 3.7 s, longer than the 2.5 s between balls, so the process never catches up. Memory is a limit too: at an assumed 30 KB per connection, 100,000 connections need 3 GB.

Bandwidth: a ball and its commentary are about 770 bytes, so 77 MB per ball for 100,000 fans. That is 31 MB/s, or 250 Mbit/s on average, and about 110 GB an hour. At $0.15 per GB it costs around $17 an hour.

**3. The reconnect storm.** Suppose everyone loses the connection for 30 seconds. Each fan then needs 12 balls, about 7 KB, so 700 MB in total. Three things soften this already: browsers wait a random, growing time; fans who arrive together share one database read; and a slow connection is dropped instead of filling memory. Three weak points remain:

- Fans share a read only when they ask for the same `since`. One client sending `since=0` still reads all kept history, up to 10 games of about 250 balls, or 1.4 MB, though never more than one page of 500 balls is held in memory for it.
- `GET /balls?since=` over HTTP is not shared: one query per request, on 10 database connections.
- `GET /api/matches/:id` rebuilds the scorecard from up to 250 stored balls on every request. If 100,000 people reload and each read takes 10 ms, 10 connections need 100 seconds.

**4. The end of an over.** All predictions for it are scored in one statement, and the leaderboard is added up again over all predictions. This is slow with millions of rows, but it runs after the ball is out and does not delay it.

Storing balls is not a problem: one small transaction every 2.5 seconds, however many fans watch.

### Fixes, in order

1. **Cap chat.** Split it into rooms of about 500 fans, send messages in one batch per second, and cap the rate per room. Deliveries then grow with n.
2. **Run more instances.** With Redis, each ball is sent once per instance. At 10,000 fans each, ten instances reach everyone in about 0.4 s; run twelve so that two can fail. This is built, and `tests/load/two-instances.ts` checks it for two.
3. **Keep the current game in memory on every instance.** Serve `since` and the scorecard from there, use the database only for older balls, and refuse to replay more than the current game. During deploys, close connections in small groups.
4. **Cache the public reads.** One second of CDN caching on the match and leaderboard endpoints turns 100,000 reloads into about one request a second.
5. **Keep a running points total per fan** instead of adding up all predictions.
6. **Beyond a few hundred thousand,** hand the last step to an edge service that holds the connections. The `seq` rules stay the same.
