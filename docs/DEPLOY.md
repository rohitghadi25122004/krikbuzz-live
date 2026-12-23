# Deploying

Live link: not deployed yet

The app is one long-running process: it bowls a ball every 2.5 s and holds WebSockets open. That rules out serverless functions. It needs a host that keeps a container running.

## Render

[`render.yaml`](../render.yaml) describes a web service and a Postgres database.

1. Push the repository to GitHub.
2. In Render choose **New > Blueprint** and pick the repository.
3. Fill in the values it asks for: `ADMIN_EMAIL`, `ADMIN_PASSWORD`, `VAPID_SUBJECT` (such as `mailto:you@example.com`), and any AI keys you have. `JWT_SECRET` is generated.
4. Set `TRUST_PROXY` to the right number (next section).
5. When it is live, check it from your machine:

```sh
BASE_URL=https://your-app.onrender.com npm run test:contract
node tests/load/fanout.ts --url https://your-app.onrender.com
```

The contract suite creates test accounts and chat messages on the site it targets. The admin tests run only if `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set in your shell too.

### Count the proxies

`TRUST_PROXY` is the number of proxies between the visitor and the server. It decides which entry of `X-Forwarded-For` is taken as the visitor's address (`req.ip`), and so who shares a rate limit and the cap of 200 sockets per address.

- Too low: many visitors look like one address and lock each other out.
- Too high: visitors can invent an address and avoid the limits.

The file starts with 1, which has not been checked on Render. After the first deploy, make a request from a device whose public address you know, temporarily log `X-Forwarded-For` and `req.ip`, and set the number that makes `req.ip` that address.

### The free plan is not "always live"

The file uses free plans so that applying it costs nothing. As of December 2026 [Render's free tier](https://render.com/docs/free) has these limits:

- **It sleeps.** After 15 minutes with no HTTP request or WebSocket message coming in, the service stops. No balls are bowled while it sleeps, and the next visitor waits about a minute. The match then goes on from the last stored ball.
- **The database expires** 30 days after creation. It is deleted 14 days later unless upgraded, and it has no backups.
- 750 free hours a month cover one service running non-stop, not two.

For a match that never stops, set the web service to `plan: 0.5c-512mb` ($7 a month) and the database to `plan: 0.1c-256mb` ($6 a month), at the [prices](https://render.com/pricing) listed in December 2026. Outbound data over the plan's allowance is $0.15 per GB; see [WALKTHROUGH.md](WALKTHROUGH.md) for how much a fan uses.

### More than one instance

Add Redis (Render calls it Key Value) and set `REDIS_URL` on the web service before raising `numInstances`. Without it, only viewers on the instance that is bowling get live balls, and chat stays on the instance it was sent to. A Postgres lease makes sure only one instance bowls.

A deploy briefly runs the old and new instance side by side. The old one gives up the lease on `SIGTERM`, so the new one takes over within about a second; if it is killed instead, the lease runs out after 8 s. Browsers reconnect and catch up by themselves.

## Any other container host

```sh
docker build -t krikbuzz-live .
docker run --init -p 3000:3000 -v krikbuzz-data:/app/data krikbuzz-live
```

That uses the embedded database in the volume. Set `DATABASE_URL` for Postgres, and `TRUST_PROXY` to the number of proxies in front. The proxy must pass WebSocket upgrades.

The health check is `GET /api/health`. It answers 503 when the demo has had no new ball for 30 seconds, so the host can restart a stuck server. Right after a start it allows 60 seconds.

## Two instances on one machine

```sh
docker compose up --build
```

Opens on <http://localhost:8080>: Caddy in front of two app instances with Postgres and Redis. Stop one with `docker compose stop app1` or kill it with `docker compose kill app1`; the match goes on. Create an admin by setting `ADMIN_EMAIL` and `ADMIN_PASSWORD` in `.env` first.
