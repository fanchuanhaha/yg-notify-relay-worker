// D1 数据访问层：表结构、配置、事件、设备、登录限流。
// 所有 SQL 都在这里，路由层不直接拼 SQL。

import {
  LOGIN_LOCK_SECONDS, LOGIN_MAX_FAILS, LOGIN_WINDOW_SECONDS, nowMs,
} from './util.js';

const SCHEMA_STATEMENTS = [
  `CREATE TABLE IF NOT EXISTS settings (
     key   TEXT PRIMARY KEY,
     value TEXT NOT NULL
   )`,
  `CREATE TABLE IF NOT EXISTS events (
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
   )`,
  `CREATE INDEX IF NOT EXISTS idx_events_received ON events(received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_app      ON events(app_package, received_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_events_device   ON events(device_id, received_at DESC)`,
  `CREATE TABLE IF NOT EXISTS devices (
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
   )`,
  `CREATE TABLE IF NOT EXISTS login_throttle (
     ip         TEXT PRIMARY KEY,
     fails      INTEGER NOT NULL DEFAULT 0,
     first_at   INTEGER NOT NULL,
     lock_until INTEGER NOT NULL DEFAULT 0
   )`,
];

// 每个 isolate 只建一次表；工作流里也会跑 schema.sql，这里只是兜底。
let schemaPromise = null;

export async function ensureSchema(db) {
  if (!schemaPromise) {
    schemaPromise = db.batch(SCHEMA_STATEMENTS.map((sql) => db.prepare(sql))).catch((err) => {
      schemaPromise = null;
      throw err;
    });
  }
  return schemaPromise;
}

// ---------------------------------------------------------------------------
// 配置
// ---------------------------------------------------------------------------

export async function loadAuthConfig(db) {
  const result = await db
    .prepare("SELECT key, value FROM settings WHERE key IN ('password', 'session_secret', 'ingest_token')")
    .all();
  const config = { password: null, session_secret: null, ingest_token: null };
  for (const row of result.results || []) {
    if (row.key === 'password') {
      try {
        config.password = JSON.parse(row.value);
      } catch (err) {
        config.password = null;
      }
    } else {
      config[row.key] = row.value;
    }
  }
  return config;
}

/**
 * 首次初始化：三个配置项都用 DO NOTHING，谁先写进 password 谁算初始化成功。
 * 返回 password 那条语句是否真的写入。
 */
export async function createInitialSettings(db, passwordRecord, sessionSecret, ingestToken) {
  const insert = db.prepare(
    'INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO NOTHING',
  );
  const stamp = nowMs();
  const results = await db.batch([
    insert.bind('password', JSON.stringify(passwordRecord)),
    insert.bind('session_secret', sessionSecret),
    insert.bind('ingest_token', ingestToken),
    insert.bind('created_at', String(stamp)),
    insert.bind('version', '1'),
  ]);
  return (results[0]?.meta?.changes || 0) > 0;
}

export async function putSetting(db, key, value) {
  await db
    .prepare('INSERT INTO settings (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .bind(key, value)
    .run();
}

// ---------------------------------------------------------------------------
// 事件写入 / 查询
// ---------------------------------------------------------------------------

export async function ingestEvents(db, device, events) {
  const deviceId = device.id;
  const alias = device.alias || deviceId.slice(0, 8);
  const stamp = nowMs();
  const charging = device.charging === null ? null : (device.charging ? 1 : 0);

  const statements = [
    db.prepare(
      `INSERT INTO devices (id, alias, manufacturer, model, android, app_version,
                            battery, charging, network, first_seen, last_seen, event_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0)
       ON CONFLICT(id) DO UPDATE SET
         alias        = excluded.alias,
         manufacturer = excluded.manufacturer,
         model        = excluded.model,
         android      = excluded.android,
         app_version  = excluded.app_version,
         battery      = COALESCE(excluded.battery, devices.battery),
         charging     = COALESCE(excluded.charging, devices.charging),
         network      = COALESCE(excluded.network, devices.network),
         last_seen    = excluded.last_seen`,
    ).bind(
      deviceId, alias, device.manufacturer, device.model, device.android,
      device.app_version, device.battery, charging, device.network, stamp, stamp,
    ),
  ];

  const insertEvent = db.prepare(
    `INSERT OR IGNORE INTO events
       (id, device_id, device_alias, type, app_package, app_label, title, text,
        big_text, sub_text, category, channel, priority, posted_at, received_at,
        batch_id, raw_json)
     VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
  );
  for (const event of events) {
    statements.push(insertEvent.bind(
      event.id, deviceId, alias, event.type, event.app_package, event.app_label,
      event.title, event.text, event.big_text, event.sub_text, event.category,
      event.channel, event.priority, event.posted_at, event.received_at,
      event.batch_id, event.raw_json,
    ));
  }

  const results = await db.batch(statements);
  let accepted = 0;
  for (let i = 1; i < results.length; i += 1) {
    accepted += Number(results[i]?.meta?.changes || 0);
  }
  if (accepted > 0) {
    await db
      .prepare('UPDATE devices SET event_count = event_count + ? WHERE id = ?')
      .bind(accepted, deviceId)
      .run();
  }
  return { accepted, duplicates: events.length - accepted };
}

function escapeLike(value) {
  return value.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_');
}

function rowToEvent(row) {
  let raw = null;
  if (row.raw_json) {
    try {
      raw = JSON.parse(row.raw_json);
    } catch (err) {
      raw = null;
    }
  }
  return {
    id: row.id,
    device_id: row.device_id,
    device_alias: row.device_alias,
    type: row.type,
    app_package: row.app_package || '',
    app_label: row.app_label || row.app_package || '',
    title: row.title,
    text: row.text,
    big_text: row.big_text,
    sub_text: row.sub_text,
    category: row.category,
    channel: row.channel,
    priority: row.priority,
    posted_at: Number(row.posted_at || 0),
    received_at: Number(row.received_at || 0),
    batch_id: row.batch_id,
    raw_json: raw,
  };
}

function parseCursor(cursor) {
  if (!cursor) return null;
  const index = String(cursor).indexOf(':');
  if (index < 0) return null;
  const ts = Number.parseInt(cursor.slice(0, index), 10);
  const rowid = Number.parseInt(cursor.slice(index + 1), 10);
  if (Number.isNaN(ts) || Number.isNaN(rowid)) return null;
  return [ts, rowid];
}

export async function countEvents(db, where = [], args = []) {
  const sql = `SELECT COUNT(*) AS n FROM events${where.length ? ` WHERE ${where.join(' AND ')}` : ''}`;
  const row = await db.prepare(sql).bind(...args).first();
  return Number(row?.n || 0);
}

export async function listEvents(db, { limit, cursor, query, app, device }) {
  const where = [];
  const args = [];

  if (query) {
    const like = `%${escapeLike(query)}%`;
    where.push(
      "(title LIKE ? ESCAPE '\\' OR text LIKE ? ESCAPE '\\' "
      + "OR big_text LIKE ? ESCAPE '\\' OR app_label LIKE ? ESCAPE '\\')",
    );
    args.push(like, like, like, like);
  }
  if (app) {
    where.push('app_package = ?');
    args.push(app);
  }
  if (device) {
    where.push('device_id = ?');
    args.push(device);
  }

  // total 是「当前筛选下的总条数」，不含游标条件。
  const total = await countEvents(db, [...where], [...args]);

  const parsed = parseCursor(cursor);
  if (parsed) {
    where.push('(received_at < ? OR (received_at = ? AND rowid < ?))');
    args.push(parsed[0], parsed[0], parsed[1]);
  }

  let sql = 'SELECT rowid AS _rowid, * FROM events';
  if (where.length) sql += ` WHERE ${where.join(' AND ')}`;
  sql += ' ORDER BY received_at DESC, rowid DESC LIMIT ?';
  args.push(limit + 1);

  const result = await db.prepare(sql).bind(...args).all();
  let rows = result.results || [];
  const hasMore = rows.length > limit;
  rows = rows.slice(0, limit);

  const items = rows.map(rowToEvent);
  let nextCursor = null;
  if (hasMore && rows.length) {
    const last = rows[rows.length - 1];
    nextCursor = `${Number(last.received_at)}:${Number(last._rowid)}`;
  }
  return { events: items, next_cursor: nextCursor, total };
}

export async function stats(db, tzOffsetMinutes) {
  const total = await countEvents(db);
  const offsetMs = tzOffsetMinutes * 60 * 1000;
  const local = new Date(nowMs() + offsetMs);
  const midnight = Date.UTC(
    local.getUTCFullYear(), local.getUTCMonth(), local.getUTCDate(),
  ) - offsetMs;

  const todayRow = await db
    .prepare('SELECT COUNT(*) AS n FROM events WHERE received_at >= ?')
    .bind(midnight)
    .first();

  const appsResult = await db
    .prepare(
      'SELECT app_package, app_label, COUNT(*) AS n FROM events '
      + 'GROUP BY app_package ORDER BY n DESC LIMIT 60',
    )
    .all();
  const apps = (appsResult.results || []).map((row) => ({
    package: row.app_package || '',
    label: row.app_label || row.app_package || '',
    count: Number(row.n || 0),
  }));

  const devicesResult = await db
    .prepare('SELECT id, alias, event_count, last_seen FROM devices ORDER BY last_seen DESC')
    .all();
  const devices = (devicesResult.results || []).map((row) => ({
    id: row.id,
    alias: row.alias || String(row.id).slice(0, 8),
    count: Number(row.event_count || 0),
    last_seen: Number(row.last_seen || 0),
  }));

  return {
    today: Number(todayRow?.n || 0),
    total,
    apps,
    devices,
  };
}

export async function listDevices(db) {
  const result = await db.prepare('SELECT * FROM devices ORDER BY last_seen DESC').all();
  return (result.results || []).map((row) => ({
    id: row.id,
    alias: row.alias || String(row.id).slice(0, 8),
    manufacturer: row.manufacturer || '',
    model: row.model || '',
    android: row.android || '',
    app_version: row.app_version || '',
    battery: row.battery,
    charging: row.charging === null || row.charging === undefined ? null : Boolean(row.charging),
    network: row.network || '',
    first_seen: Number(row.first_seen || 0),
    last_seen: Number(row.last_seen || 0),
    event_count: Number(row.event_count || 0),
  }));
}

export async function clearEvents(db, scope, before) {
  let result;
  if (scope === 'before' && before) {
    result = await db.prepare('DELETE FROM events WHERE received_at < ?').bind(before).run();
  } else {
    result = await db.prepare('DELETE FROM events').run();
  }
  return Number(result.meta?.changes || 0);
}

/** 导出用：按 received_at / rowid 分页，避免一次把整库读进内存。 */
export async function iterEvents(db) {
  const pageSize = 500;
  const rows = [];
  let lastTs = 0;
  let lastRowid = 0;
  const stmt = db.prepare(
    `SELECT rowid AS _rowid, * FROM events
     WHERE (received_at > ? OR (received_at = ? AND rowid > ?))
     ORDER BY received_at ASC, rowid ASC LIMIT ?`,
  );
  for (;;) {
    const result = await stmt.bind(lastTs, lastTs, lastRowid, pageSize).all();
    const page = result.results || [];
    for (const row of page) rows.push(rowToEvent(row));
    if (page.length < pageSize) break;
    const last = page[page.length - 1];
    lastTs = Number(last.received_at);
    lastRowid = Number(last._rowid);
  }
  return rows;
}

// ---------------------------------------------------------------------------
// 登录限流（放 D1，多个 isolate 之间共享）
// ---------------------------------------------------------------------------

export async function loginBlockedFor(db, ip, now = nowMs()) {
  const row = await db.prepare('SELECT * FROM login_throttle WHERE ip = ?').bind(ip).first();
  if (!row) return 0;
  if (Number(row.lock_until) > now) {
    return Math.ceil((Number(row.lock_until) - now) / 1000);
  }
  if (now - Number(row.first_at) > LOGIN_WINDOW_SECONDS * 1000) {
    await db.prepare('DELETE FROM login_throttle WHERE ip = ?').bind(ip).run();
  }
  return 0;
}

export async function recordLoginFailure(db, ip, now = nowMs()) {
  const row = await db.prepare('SELECT * FROM login_throttle WHERE ip = ?').bind(ip).first();
  let fails = 1;
  let firstAt = now;
  let lockUntil = 0;
  if (row && now - Number(row.first_at) <= LOGIN_WINDOW_SECONDS * 1000) {
    fails = Number(row.fails || 0) + 1;
    firstAt = Number(row.first_at);
  }
  if (fails >= LOGIN_MAX_FAILS) {
    lockUntil = now + LOGIN_LOCK_SECONDS * 1000;
    fails = 0;
  }
  await db
    .prepare(
      `INSERT INTO login_throttle (ip, fails, first_at, lock_until) VALUES (?, ?, ?, ?)
       ON CONFLICT(ip) DO UPDATE SET
         fails = excluded.fails, first_at = excluded.first_at, lock_until = excluded.lock_until`,
    )
    .bind(ip, fails, firstAt, lockUntil)
    .run();
  return Math.ceil(Math.max(0, lockUntil - now) / 1000);
}

export async function resetLoginFailures(db, ip) {
  await db.prepare('DELETE FROM login_throttle WHERE ip = ?').bind(ip).run();
}
