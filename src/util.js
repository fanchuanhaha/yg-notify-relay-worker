// 通用工具：JSON 输出、类型归一化、base64url、HMAC、PBKDF2。
// 只依赖 Workers 自带的 WebCrypto，不引任何第三方包。

export const VERSION = '1.0.0';
export const SCHEMA_BATCH = 'yg.relay.batch.v1';
export const SESSION_COOKIE = 'yg_session';
export const SESSION_TTL = 8 * 3600;

export const MAX_BODY = 2 * 1024 * 1024;
export const MAX_INFLATED = 8 * 1024 * 1024;
export const MAX_EVENTS_PER_BATCH = 500;

export const LOGIN_MAX_FAILS = 5;
export const LOGIN_LOCK_SECONDS = 300;
export const LOGIN_WINDOW_SECONDS = 900;

export const TITLE_LIMIT = 2000;
export const TEXT_LIMIT = 8000;

// 免费版 Workers 单请求 CPU 只有 10ms，PBKDF2 迭代次数取小一些才稳；
// 付费版可以用 YG_PBKDF2_ITERATIONS 环境变量调高，已有哈希记录里的次数不受影响。
export const DEFAULT_PBKDF2_ITERATIONS = 25000;

export class HttpError extends Error {
  constructor(status, message, headers = {}) {
    super(message);
    this.name = 'HttpError';
    this.status = status;
    this.headers = headers;
  }
}

const BASE_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
};

export function jsonResponse(payload, status = 200, extraHeaders = {}) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      ...BASE_HEADERS,
      ...extraHeaders,
    },
  });
}

export function errorResponse(status, message, extraHeaders = {}) {
  return jsonResponse({ error: message }, status, extraHeaders);
}

export function nowMs() {
  return Date.now();
}

/** 把 JSON 里五花八门的数字（int/float/str）压成 int；失败给 fallback。 */
export function toInt(value, fallback = null) {
  if (value === null || value === undefined || typeof value === 'boolean') return fallback;
  if (typeof value === 'number') return Number.isFinite(value) ? Math.trunc(value) : fallback;
  const parsed = Number.parseInt(String(value).trim(), 10);
  return Number.isNaN(parsed) ? fallback : parsed;
}

export function toBool(value) {
  if (value === null || value === undefined) return null;
  if (typeof value === 'boolean') return value;
  if (typeof value === 'number') return value !== 0;
  const text = String(value).trim().toLowerCase();
  if (['1', 'true', 'yes', 'on'].includes(text)) return true;
  if (['0', 'false', 'no', 'off'].includes(text)) return false;
  return null;
}

/** 截断文本字段。手机端不可信，服务端必须自己兜住长度。 */
export function clip(value, limit) {
  if (value === null || value === undefined) return null;
  const text = typeof value === 'string' ? value : String(value);
  return text.slice(0, limit);
}

export function parseCookies(header) {
  const result = {};
  if (!header) return result;
  for (const part of header.split(';')) {
    const trimmed = part.trim();
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    result[trimmed.slice(0, eq)] = trimmed.slice(eq + 1);
  }
  return result;
}

export function b64urlEncode(bytes) {
  let binary = '';
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function b64urlDecode(text) {
  const normalized = String(text).replace(/-/g, '+').replace(/_/g, '/');
  const padded = normalized + '='.repeat((4 - (normalized.length % 4)) % 4);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

export function b64urlEncodeString(text) {
  return b64urlEncode(new TextEncoder().encode(text));
}

export function b64urlDecodeString(text) {
  return new TextDecoder().decode(b64urlDecode(text));
}

export function randomBytes(length) {
  const bytes = new Uint8Array(length);
  crypto.getRandomValues(bytes);
  return bytes;
}

export function randomHex(length) {
  return Array.from(randomBytes(length), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function sha256Hex(text) {
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
  return Array.from(new Uint8Array(digest), (b) => b.toString(16).padStart(2, '0')).join('');
}

export async function hmacSha256(secretBytes, message) {
  const key = await crypto.subtle.importKey(
    'raw', secretBytes, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign'],
  );
  const signature = await crypto.subtle.sign('HMAC', key, new TextEncoder().encode(message));
  return new Uint8Array(signature);
}

export function constantTimeEqual(a, b) {
  const left = new TextEncoder().encode(String(a));
  const right = new TextEncoder().encode(String(b));
  const length = Math.max(left.length, right.length);
  let diff = left.length ^ right.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (left[i] || 0) ^ (right[i] || 0);
  }
  return diff === 0;
}

export async function pbkdf2(password, saltBytes, iterations) {
  const key = await crypto.subtle.importKey(
    'raw', new TextEncoder().encode(password), 'PBKDF2', false, ['deriveBits'],
  );
  const bits = await crypto.subtle.deriveBits(
    { name: 'PBKDF2', salt: saltBytes, iterations, hash: 'SHA-256' }, key, 256,
  );
  return new Uint8Array(bits);
}

/** 读取请求体并按需解压；返回 UTF-8 字符串。 */
export async function readBody(request) {
  const encoding = (request.headers.get('Content-Encoding') || '').trim().toLowerCase();
  const declared = Number(request.headers.get('Content-Length') || 0);
  if (declared > MAX_BODY) throw new HttpError(413, '请求体过大');
  if (!request.body) return '';

  let stream = request.body;
  if (encoding === 'gzip') {
    try {
      stream = stream.pipeThrough(new DecompressionStream('gzip'));
    } catch (err) {
      throw new HttpError(400, 'gzip 解压失败');
    }
  }
  const limit = encoding === 'gzip' ? MAX_INFLATED : MAX_BODY;
  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > limit) {
        await reader.cancel();
        throw new HttpError(413, encoding === 'gzip' ? '解压后内容过大' : '请求体过大');
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof HttpError) throw err;
    throw new HttpError(400, '读取请求体失败');
  }
  const buffer = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    buffer.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return new TextDecoder('utf-8', { fatal: false }).decode(buffer);
}

export async function readJson(request) {
  const raw = await readBody(request);
  if (!raw) return {};
  let data;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new HttpError(400, 'JSON 解析失败');
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) {
    throw new HttpError(400, '请求体必须是 JSON 对象');
  }
  return data;
}
