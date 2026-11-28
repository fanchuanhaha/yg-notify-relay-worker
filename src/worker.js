// Cloudflare Worker 入口：HTTP 路由 + 上传规范化 + 鉴权。
// 数据存 D1，静态控制台由 Workers Assets 直出。

import {
  HttpError, MAX_EVENTS_PER_BATCH, SESSION_COOKIE, TEXT_LIMIT,
  TITLE_LIMIT, VERSION, clip, constantTimeEqual, errorResponse, jsonResponse,
  nowMs, parseCookies, randomHex, readJson, sha256Hex, toBool, toInt,
} from './util.js';
import {
  buildSessionCookie, clearSessionCookie, getClientIp, hashPassword,
  issueSession, verifyPassword, verifySession,
} from './auth.js';
import * as store from './db.js';

// 模块顶层拿到的 Date.now() 在本地 workerd 里可能是 0，惰性取第一次请求的时间。
let startedAt = 0;

function uptimeSeconds() {
  if (!startedAt) startedAt = Date.now();
  return Math.max(0, Math.floor((Date.now() - startedAt) / 1000));
}

export default {
  async fetch(request, env) {
    try {
      await store.ensureSchema(env.DB);
      const response = await route(request, env);
      if (request.method === 'HEAD') {
        return new Response(null, { status: response.status, headers: response.headers });
      }
      return response;
    } catch (err) {
      if (err instanceof HttpError) {
        return errorResponse(err.status, err.message, err.headers);
      }
      console.error('未处理异常', err && err.stack ? err.stack : err);
      return errorResponse(500, '服务器内部错误');
    }
  },
};

function timezoneOffset(env) {
  const value = Number.parseInt(env?.YG_TZ_OFFSET_MINUTES || '480', 10);
  if (Number.isNaN(value)) return 480;
  return Math.min(Math.max(value, -720), 840);
}

async function requireSession(db, request) {
  const config = await store.loadAuthConfig(db);
  if (!config.password || !config.session_secret) return null;
  const cookies = parseCookies(request.headers.get('Cookie'));
  const authenticated = await verifySession(config.session_secret, cookies[SESSION_COOKIE]);
  return authenticated ? config : null;
}

function throttleResponse(seconds) {
  return jsonResponse(
    { error: '尝试次数过多，请稍后再试', retry_after: seconds },
    429,
    { 'Retry-After': String(seconds) },
  );
}

async function route(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method === 'HEAD' ? 'GET' : request.method;

  if (method === 'GET' && path === '/healthz') {
    const events = await store.countEvents(env.DB);
    return jsonResponse({
      ok: true,
      version: VERSION,
      uptime: uptimeSeconds(),
      events,
    });
  }

  if (method === 'GET' && path === '/api/session') {
    const config = await store.loadAuthConfig(env.DB);
    const configured = Boolean(config.password && config.session_secret);
    let authenticated = false;
    if (configured) {
      const cookies = parseCookies(request.headers.get('Cookie'));
      authenticated = await verifySession(config.session_secret, cookies[SESSION_COOKIE]);
    }
    return jsonResponse({ authenticated, setup_required: !configured });
  }

  if (method === 'POST' && path === '/api/setup') {
    return handleSetup(request, env);
  }

  if (method === 'POST' && path === '/api/login') {
    return handleLogin(request, env);
  }

  if (method === 'POST' && path === '/api/logout') {
    return jsonResponse({ ok: true }, 200, { 'Set-Cookie': clearSessionCookie() });
  }

  if (method === 'POST' && path === '/api/v1/ingest') {
    return handleIngest(request, env);
  }

  if (method === 'GET' && path === '/api/events') {
    return handleEvents(request, env, url);
  }

  if (method === 'GET' && path === '/api/stats') {
    if (!(await requireSession(env.DB, request))) return errorResponse(401, '未登录');
    return jsonResponse(await store.stats(env.DB, timezoneOffset(env)));
  }

  if (method === 'GET' && path === '/api/devices') {
    if (!(await requireSession(env.DB, request))) return errorResponse(401, '未登录');
    return jsonResponse({ devices: await store.listDevices(env.DB) });
  }

  if (method === 'GET' && path === '/api/export') {
    return handleExport(request, env, url);
  }

  if (method === 'POST' && path === '/api/clear') {
    return handleClear(request, env);
  }

  if (method === 'POST' && path === '/api/rotate-token') {
    return handleRotateToken(request, env);
  }

  if (method === 'GET' && path === '/api/token') {
    return handleToken(request, env);
  }

  return errorResponse(404, 'Not Found');
}

// ---------------------------------------------------------------------------
// 初始化 / 登录
// ---------------------------------------------------------------------------

async function handleSetup(request, env) {
  const existing = await store.loadAuthConfig(env.DB);
  if (existing.password) throw new HttpError(409, '已完成初始化，请直接登录');

  const body = await readJson(request);
  const password = body.password;
  if (typeof password !== 'string' || password.length < 8) {
    throw new HttpError(400, '密码至少 8 位');
  }
  if (password.length > 256) throw new HttpError(400, '密码过长');

  const record = await hashPassword(password, env);
  const sessionSecret = randomHex(32);
  const ingestToken = `yg_${randomHex(20)}`;
  const created = await store.createInitialSettings(env.DB, record, sessionSecret, ingestToken);
  if (!created) throw new HttpError(409, '已完成初始化，请直接登录');

  const session = await issueSession(sessionSecret);
  return jsonResponse(
    { ok: true, ingest_token: ingestToken },
    200,
    { 'Set-Cookie': buildSessionCookie(request, session) },
  );
}

async function handleLogin(request, env) {
  const ip = getClientIp(request);
  const blocked = await store.loginBlockedFor(env.DB, ip);
  if (blocked) return throttleResponse(blocked);

  const body = await readJson(request);
  const password = body.password;
  if (typeof password !== 'string' || !password) throw new HttpError(400, '请输入密码');

  const config = await store.loadAuthConfig(env.DB);
  if (!config.password) throw new HttpError(409, '尚未初始化，请刷新页面完成初始化');

  const ok = await verifyPassword(config.password, password);
  if (!ok) {
    const wait = await store.recordLoginFailure(env.DB, ip);
    if (wait) return throttleResponse(wait);
    return errorResponse(401, '密码错误');
  }

  await store.resetLoginFailures(env.DB, ip);
  const session = await issueSession(config.session_secret);
  return jsonResponse({ ok: true }, 200, { 'Set-Cookie': buildSessionCookie(request, session) });
}

// ---------------------------------------------------------------------------
// 手机上传
// ---------------------------------------------------------------------------

async function normalizeEvents(payload) {
  const deviceRaw = payload.device;
  if (!deviceRaw || typeof deviceRaw !== 'object' || Array.isArray(deviceRaw)) {
    throw new HttpError(400, '缺少 device 对象');
  }
  const deviceId = clip(deviceRaw.id, 64);
  if (!deviceId) throw new HttpError(400, 'device.id 为空');

  const device = {
    id: deviceId,
    alias: clip(deviceRaw.alias, 64),
    manufacturer: clip(deviceRaw.manufacturer, 64),
    model: clip(deviceRaw.model, 64),
    android: clip(deviceRaw.android, 32),
    app_version: clip(deviceRaw.app_version, 32),
    battery: toInt(deviceRaw.battery),
    charging: toBool(deviceRaw.charging),
    network: clip(deviceRaw.network, 16),
  };

  const rawEvents = payload.events;
  if (!Array.isArray(rawEvents)) throw new HttpError(400, 'events 必须是数组');
  if (rawEvents.length > MAX_EVENTS_PER_BATCH) {
    throw new HttpError(400, `单批事件超过 ${MAX_EVENTS_PER_BATCH} 条`);
  }

  const receivedAt = nowMs();
  const batchId = clip(payload.batch_id, 64) || '';
  const events = [];

  for (let index = 0; index < rawEvents.length; index += 1) {
    const item = rawEvents[index];
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const appRaw = item.app && typeof item.app === 'object' && !Array.isArray(item.app) ? item.app : {};
    const appPackage = clip(appRaw.package || item.package, 128) || 'unknown';
    const appLabel = clip(appRaw.label || item.label, 128) || appPackage;

    let eventType = clip(item.type, 16) || 'notification';
    if (eventType !== 'notification' && eventType !== 'sms') eventType = 'notification';

    const title = clip(item.title, TITLE_LIMIT);
    const text = clip(item.text, TEXT_LIMIT);
    const bigText = clip(item.big_text, TEXT_LIMIT);
    const subText = clip(item.sub_text, 512);
    const postedAt = toInt(item.posted_at, receivedAt) || receivedAt;

    let eventId = clip(item.id, 64);
    if (!eventId) {
      // 手机没给 id 时由服务端算一个稳定值：同一条通知重复上报仍然合并。
      const material = [
        deviceId, appPackage, String(postedAt), title || '', text || '', String(index),
      ].join('|');
      eventId = (await sha256Hex(material)).slice(0, 24);
    }

    events.push({
      id: eventId,
      type: eventType,
      app_package: appPackage,
      app_label: appLabel,
      title,
      text,
      big_text: bigText,
      sub_text: subText,
      category: clip(item.category, 64),
      channel: clip(item.channel, 64),
      priority: toInt(item.priority),
      posted_at: postedAt,
      received_at: receivedAt,
      batch_id: batchId,
      raw_json: JSON.stringify(item).slice(0, 20000),
    });
  }
  return { device, events };
}

async function handleIngest(request, env) {
  const config = await store.loadAuthConfig(env.DB);
  const header = request.headers.get('Authorization') || '';
  if (!header.toLowerCase().startsWith('bearer ')) {
    throw new HttpError(401, '缺少 Bearer 令牌');
  }
  const token = header.slice(7).trim();
  if (!config.ingest_token || !constantTimeEqual(token, config.ingest_token)) {
    throw new HttpError(401, '令牌无效');
  }

  const payload = await readJson(request);
  const { device, events } = await normalizeEvents(payload);
  const result = await store.ingestEvents(env.DB, device, events);
  console.log(`ingest device=${device.id.slice(0, 8)} accepted=${result.accepted} duplicates=${result.duplicates}`);
  return jsonResponse({ accepted: result.accepted, duplicates: result.duplicates, rejected: 0 });
}

// ---------------------------------------------------------------------------
// 网页控制台 API
// ---------------------------------------------------------------------------

async function handleEvents(request, env, url) {
  if (!(await requireSession(env.DB, request))) return errorResponse(401, '未登录');

  let limit = toInt(url.searchParams.get('limit'), 30);
  if (limit === null) limit = 30;
  limit = Math.min(Math.max(limit, 1), 200);

  const data = await store.listEvents(env.DB, {
    limit,
    cursor: url.searchParams.get('cursor'),
    query: url.searchParams.get('q'),
    app: url.searchParams.get('app'),
    device: url.searchParams.get('device'),
  });
  return jsonResponse(data);
}

function pad2(value) {
  return String(value).padStart(2, '0');
}

function exportStamp(offsetMinutes) {
  const local = new Date(Date.now() + offsetMinutes * 60 * 1000);
  return `${local.getUTCFullYear()}${pad2(local.getUTCMonth() + 1)}${pad2(local.getUTCDate())}`
    + `-${pad2(local.getUTCHours())}${pad2(local.getUTCMinutes())}${pad2(local.getUTCSeconds())}`;
}

async function handleExport(request, env, url) {
  if (!(await requireSession(env.DB, request))) return errorResponse(401, '未登录');

  const format = (url.searchParams.get('format') || 'jsonl').toLowerCase();
  const events = await store.iterEvents(env.DB);
  const stamp = exportStamp(timezoneOffset(env));

  let body;
  let contentType;
  let filename;
  if (format === 'json') {
    body = JSON.stringify({
      schema: 'yg.relay.export.v1',
      exported_at: nowMs(),
      events,
    });
    contentType = 'application/json; charset=utf-8';
    filename = `yg-relay-${stamp}.json`;
  } else {
    const lines = events.map((event) => JSON.stringify(event));
    body = lines.length ? `${lines.join('\n')}\n` : '';
    contentType = 'application/x-ndjson; charset=utf-8';
    filename = `yg-relay-${stamp}.jsonl`;
  }

  return new Response(body, {
    status: 200,
    headers: {
      'Content-Type': contentType,
      'Content-Disposition': `attachment; filename="${filename}"`,
      'Cache-Control': 'no-store',
      'X-Content-Type-Options': 'nosniff',
      'Referrer-Policy': 'no-referrer',
    },
  });
}

async function handleClear(request, env) {
  if (!(await requireSession(env.DB, request))) return errorResponse(401, '未登录');
  const body = await readJson(request);
  const scope = body.scope || 'all';
  if (scope !== 'all' && scope !== 'before') {
    throw new HttpError(400, 'scope 只能是 all 或 before');
  }
  const deleted = await store.clearEvents(env.DB, scope, toInt(body.before));
  return jsonResponse({ deleted });
}

async function handleRotateToken(request, env) {
  if (!(await requireSession(env.DB, request))) return errorResponse(401, '未登录');
  const token = `yg_${randomHex(20)}`;
  await store.putSetting(env.DB, 'ingest_token', token);
  return jsonResponse({ ingest_token: token });
}

async function handleToken(request, env) {
  const config = await requireSession(env.DB, request);
  if (!config) return errorResponse(401, '未登录');
  let token = config.ingest_token;
  if (!token) {
    token = `yg_${randomHex(20)}`;
    await store.putSetting(env.DB, 'ingest_token', token);
  }
  return jsonResponse({ ingest_token: token });
}
