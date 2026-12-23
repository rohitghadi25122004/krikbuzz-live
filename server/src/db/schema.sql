-- Idempotent; runs at boot on Postgres and PGlite. Never use BIGINT (pg returns it as a string).
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT NOT NULL UNIQUE, name TEXT NOT NULL, password_hash TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'fan' CHECK (role IN ('fan','admin')), created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS matches (
  id TEXT PRIMARY KEY, title TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'scheduled',
  loop BOOLEAN NOT NULL DEFAULT false, overs INTEGER NOT NULL, teams JSONB NOT NULL,
  current_game INTEGER NOT NULL DEFAULT 1, last_seq INTEGER NOT NULL DEFAULT 0,
  interval_ms INTEGER NOT NULL DEFAULT 2500, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS balls (
  match_id TEXT NOT NULL REFERENCES matches(id), seq INTEGER NOT NULL, game INTEGER NOT NULL,
  innings INTEGER NOT NULL, over_no INTEGER NOT NULL, ball_no INTEGER NOT NULL, legal BOOLEAN NOT NULL,
  runs INTEGER NOT NULL, over_complete BOOLEAN NOT NULL, innings_complete BOOLEAN NOT NULL,
  payload JSONB NOT NULL, commentary TEXT, commentary_source TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(), PRIMARY KEY (match_id, seq));
CREATE INDEX IF NOT EXISTS balls_over ON balls (match_id, game, innings, over_no);
CREATE TABLE IF NOT EXISTS predictions (
  id SERIAL PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id), user_id TEXT NOT NULL REFERENCES users(id),
  game INTEGER NOT NULL, innings INTEGER NOT NULL, over_no INTEGER NOT NULL,
  bucket TEXT NOT NULL CHECK (bucket IN ('0-5','6-10','11+')),
  status TEXT NOT NULL DEFAULT 'pending', points INTEGER, actual_runs INTEGER,
  created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
  UNIQUE (match_id, user_id, game, innings, over_no));
CREATE INDEX IF NOT EXISTS predictions_pending ON predictions (match_id, game, innings, over_no) WHERE status = 'pending';
CREATE TABLE IF NOT EXISTS chat_messages (
  id SERIAL PRIMARY KEY, match_id TEXT NOT NULL REFERENCES matches(id), user_id TEXT NOT NULL REFERENCES users(id),
  name TEXT NOT NULL, text TEXT NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE INDEX IF NOT EXISTS chat_recent ON chat_messages (match_id, id DESC);
CREATE TABLE IF NOT EXISTS innings_summaries (
  match_id TEXT NOT NULL REFERENCES matches(id), game INTEGER NOT NULL, innings INTEGER NOT NULL,
  payload JSONB NOT NULL, PRIMARY KEY (match_id, game, innings));
CREATE TABLE IF NOT EXISTS push_subscriptions (
  endpoint TEXT PRIMARY KEY, user_id TEXT REFERENCES users(id), match_id TEXT NOT NULL REFERENCES matches(id),
  payload JSONB NOT NULL, created_at TIMESTAMPTZ NOT NULL DEFAULT now());
CREATE TABLE IF NOT EXISTS leases (name TEXT PRIMARY KEY, holder TEXT NOT NULL, expires_at TIMESTAMPTZ NOT NULL);
