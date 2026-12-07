import { createHmac, randomBytes, scrypt as scryptCallback, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';

const scrypt = promisify(scryptCallback);

export const SESSION_COOKIE_NAME = 'binus_session';
const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export function getJwtSecret() {
  if (process.env.JWT_SECRET && process.env.JWT_SECRET.trim().length >= 16) {
    return process.env.JWT_SECRET.trim();
  }
  if (process.env.NODE_ENV === 'production') {
    throw new Error('JWT_SECRET wajib diset minimal 16 karakter di environment production.');
  }
  return 'binus-inventory-dev-jwt-secret-change-me';
}

export async function hashPassword(password) {
  const salt = randomBytes(16).toString('hex');
  const derived = await scrypt(password, salt, 64);
  return `${salt}:${Buffer.from(derived).toString('hex')}`;
}

export async function verifyPassword(password, storedHash) {
  if (typeof password !== 'string' || typeof storedHash !== 'string') return false;
  const parts = storedHash.split(':');
  if (parts.length !== 2) return false;
  const [salt, expectedHex] = parts;
  if (!salt || !expectedHex) return false;

  const expected = Buffer.from(expectedHex, 'hex');
  const actual = Buffer.from(await scrypt(password, salt, 64));
  if (expected.length !== actual.length) return false;
  return timingSafeEqual(expected, actual);
}

function encodeBase64Url(value) {
  const input = typeof value === 'string' ? Buffer.from(value, 'utf8') : Buffer.from(JSON.stringify(value), 'utf8');
  return input.toString('base64url');
}

function decodeBase64Url(segment) {
  return JSON.parse(Buffer.from(segment, 'base64url').toString('utf8'));
}

export function signToken(payload, { secret = getJwtSecret(), expiresInSeconds = 86400 } = {}) {
  const now = Math.floor(Date.now() / 1000);
  const header = encodeBase64Url({ alg: 'HS256', typ: 'JWT' });
  const body = encodeBase64Url({ ...payload, iat: now, exp: now + expiresInSeconds });
  const signingInput = `${header}.${body}`;
  const signature = createHmac('sha256', secret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

export function verifyToken(token, { secret = getJwtSecret() } = {}) {
  if (typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 3) return null;

  const [header, body, signature] = parts;
  if (!header || !body || !signature) return null;

  const signingInput = `${header}.${body}`;
  const expectedSig = createHmac('sha256', secret).update(signingInput).digest('base64url');
  const actualBuf = Buffer.from(signature, 'utf8');
  const expectedBuf = Buffer.from(expectedSig, 'utf8');
  if (actualBuf.length !== expectedBuf.length || !timingSafeEqual(actualBuf, expectedBuf)) {
    return null;
  }

  try {
    const parsedHeader = decodeBase64Url(header);
    if (parsedHeader.alg !== 'HS256' || parsedHeader.typ !== 'JWT') return null;
    const payload = decodeBase64Url(body);
    const now = Math.floor(Date.now() / 1000);
    if (typeof payload.exp !== 'number' || payload.exp <= now) return null;
    return payload;
  } catch {
    return null;
  }
}

export function parseCookies(cookieHeader) {
  if (typeof cookieHeader !== 'string' || !cookieHeader.trim()) return {};
  const cookies = {};
  for (const part of cookieHeader.split(';')) {
    const index = part.indexOf('=');
    if (index <= 0) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      cookies[key] = decodeURIComponent(value);
    } catch {
      cookies[key] = value;
    }
  }
  return cookies;
}

export function extractToken(req) {
  const authHeader = req.get('authorization') || '';
  if (authHeader.startsWith('Bearer ')) {
    const bearer = authHeader.slice(7).trim();
    if (bearer) return bearer;
  }
  const cookies = parseCookies(req.get('cookie'));
  return cookies[SESSION_COOKIE_NAME] || null;
}

function isSecureCookieEnabled() {
  return process.env.COOKIE_SECURE === 'true';
}

export function buildSessionCookie(token, maxAgeSeconds = 86400) {
  const parts = [
    `${SESSION_COOKIE_NAME}=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    `Max-Age=${maxAgeSeconds}`
  ];
  if (isSecureCookieEnabled()) parts.push('Secure');
  return parts.join('; ');
}

export function buildClearSessionCookie() {
  const parts = [
    `${SESSION_COOKIE_NAME}=`,
    'Path=/',
    'HttpOnly',
    'SameSite=Lax',
    'Max-Age=0'
  ];
  if (isSecureCookieEnabled()) parts.push('Secure');
  return parts.join('; ');
}

export function validateRegister(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { errors: { body: 'Data pendaftaran harus berupa objek JSON.' } };
  }
  const data = {
    name: typeof body.name === 'string' ? body.name.trim() : '',
    email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : '',
    department: typeof body.department === 'string' && body.department.trim()
      ? body.department.trim()
      : 'Campus Operations',
    password: typeof body.password === 'string' ? body.password : ''
  };
  const errors = {};
  if (data.name.length < 2 || data.name.length > 80) errors.name = 'Nama harus 2–80 karakter.';
  if (!EMAIL_PATTERN.test(data.email) || data.email.length > 120) errors.email = 'Format email tidak valid.';
  if (data.department.length < 2 || data.department.length > 80) errors.department = 'Unit / departemen harus 2–80 karakter.';
  if (data.password.length < 8 || data.password.length > 128) errors.password = 'Kata sandi minimal 8 karakter.';
  return { data, errors };
}

export function validateLogin(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return { errors: { body: 'Data login harus berupa objek JSON.' } };
  }
  const data = {
    email: typeof body.email === 'string' ? body.email.trim().toLowerCase() : '',
    password: typeof body.password === 'string' ? body.password : ''
  };
  const errors = {};
  if (!EMAIL_PATTERN.test(data.email)) errors.email = 'Format email tidak valid.';
  if (!data.password) errors.password = 'Kata sandi wajib diisi.';
  return { data, errors };
}

export function createRequireAuth({ secret = getJwtSecret() } = {}) {
  return function requireAuth(req, res, next) {
    const token = extractToken(req);
    const payload = verifyToken(token, { secret });
    const userId = Number(payload?.sub);
    if (!payload || !Number.isInteger(userId) || userId <= 0) {
      return res.status(401).json({ message: 'Sesi tidak valid atau telah berakhir. Silakan login kembali.' });
    }
    req.user = {
      id: userId,
      email: payload.email,
      name: payload.name,
      department: payload.department
    };
    next();
  };
}
