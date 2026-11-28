// 两套凭据：手机 Bearer 令牌、浏览器 HMAC 会话 Cookie。
// 密码只存 PBKDF2 哈希，会话用 HMAC-SHA256 签名。

import {
  DEFAULT_PBKDF2_ITERATIONS, SESSION_COOKIE, SESSION_TTL,
  b64urlDecode, b64urlEncode, b64urlEncodeString, b64urlDecodeString,
  constantTimeEqual, hmacSha256, pbkdf2, randomBytes,
} from './util.js';

function bytesEqual(a, b) {
  const length = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < length; i += 1) {
    diff |= (a[i] || 0) ^ (b[i] || 0);
  }
  return diff === 0;
}

function iterationCount(env) {
  const value = Number.parseInt(env?.YG_PBKDF2_ITERATIONS || '', 10);
  if (Number.isNaN(value)) return DEFAULT_PBKDF2_ITERATIONS;
  return Math.min(Math.max(value, 10000), 1000000);
}

export async function hashPassword(password, env) {
  const iterations = iterationCount(env);
  const salt = randomBytes(16);
  const digest = await pbkdf2(password, salt, iterations);
  return {
    algo: 'pbkdf2_sha256',
    iterations,
    salt: b64urlEncode(salt),
    hash: b64urlEncode(digest),
  };
}

export async function verifyPassword(record, password) {
  if (!record || !record.salt || !record.hash) return false;
  try {
    const salt = b64urlDecode(record.salt);
    const expected = b64urlDecode(record.hash);
    const iterations = Number(record.iterations) || DEFAULT_PBKDF2_ITERATIONS;
    const digest = await pbkdf2(password, salt, iterations);
    return bytesEqual(digest, expected);
  } catch (err) {
    return false;
  }
}

export async function issueSession(secret) {
  const payload = b64urlEncodeString(
    JSON.stringify({ exp: Math.floor(Date.now() / 1000) + SESSION_TTL }),
  );
  const signature = await hmacSha256(new TextEncoder().encode(secret), payload);
  return `${payload}.${b64urlEncode(signature)}`;
}

export async function verifySession(secret, cookieValue) {
  if (!secret || !cookieValue) return false;
  const index = cookieValue.lastIndexOf('.');
  if (index <= 0) return false;
  const payload = cookieValue.slice(0, index);
  const signature = cookieValue.slice(index + 1);
  const expected = b64urlEncode(await hmacSha256(new TextEncoder().encode(secret), payload));
  if (!constantTimeEqual(signature, expected)) return false;
  try {
    const data = JSON.parse(b64urlDecodeString(payload));
    return Number(data.exp || 0) > Math.floor(Date.now() / 1000);
  } catch (err) {
    return false;
  }
}

export function isSecureRequest(request) {
  return new URL(request.url).protocol === 'https:';
}

export function buildSessionCookie(request, value, maxAge = SESSION_TTL) {
  const secure = isSecureRequest(request) ? '; Secure' : '';
  return `${SESSION_COOKIE}=${value}; Path=/; Max-Age=${maxAge}; HttpOnly; SameSite=Strict${secure}`;
}

export function clearSessionCookie() {
  return `${SESSION_COOKIE}=; Path=/; Max-Age=0; HttpOnly; SameSite=Strict`;
}

export function getClientIp(request) {
  const direct = request.headers.get('CF-Connecting-IP');
  if (direct) return direct;
  const forwarded = request.headers.get('X-Forwarded-For');
  if (forwarded) return forwarded.split(',')[0].trim();
  return 'unknown';
}
