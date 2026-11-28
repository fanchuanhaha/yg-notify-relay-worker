-- YG 消息转发中继 · D1 表结构
-- 与 Python 版 SQLite 结构保持一致，可重复执行。

CREATE TABLE IF NOT EXISTS settings (
  key   TEXT PRIMARY KEY,
  value TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id            TEXT NOT NULL,
  device_id     TEXT NOT NULL,
  device_alias  TEXT,
  type          TEXT NOT NULL DEFAULT 'notification',
  app_package   TEXT,
  app_label     TEXT,
  title         TEXT,
  text          TEXT,
  big_text      TEXT,
  sub_text      TEXT,
  category      TEXT,
  channel       TEXT,
  priority      INTEGER,
  posted_at     INTEGER,
  received_at   INTEGER NOT NULL,
  batch_id      TEXT,
  raw_json      TEXT,
  PRIMARY KEY (device_id, id)
);

CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_app      ON events(app_package, received_at DESC);
CREATE INDEX IF NOT EXISTS idx_events_device   ON events(device_id, received_at DESC);

CREATE TABLE IF NOT EXISTS devices (
  id           TEXT PRIMARY KEY,
  alias        TEXT,
  manufacturer TEXT,
  model        TEXT,
  android      TEXT,
  app_version  TEXT,
  battery      INTEGER,
  charging     INTEGER,
  network      TEXT,
  first_seen   INTEGER NOT NULL,
  last_seen    INTEGER NOT NULL,
  event_count  INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS login_throttle (
  ip         TEXT PRIMARY KEY,
  fails      INTEGER NOT NULL DEFAULT 0,
  first_at   INTEGER NOT NULL,
  lock_until INTEGER NOT NULL DEFAULT 0
);
