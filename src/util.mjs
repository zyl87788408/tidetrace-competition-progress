import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class HttpError extends Error {
  constructor(status, code, message, details = undefined) {
    super(message);
    this.status = status;
    this.code = code;
    this.details = details;
  }
}

export function nowIso() {
  return new Date().toISOString();
}

export function uid(prefix = '') {
  return `${prefix}${crypto.randomUUID()}`;
}

export function sha256Buffer(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

export function sha256Text(value) {
  return sha256Buffer(Buffer.from(String(value), 'utf8'));
}

export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

export function safeEqualText(a, b) {
  const left = Buffer.from(String(a ?? ''));
  const right = Buffer.from(String(b ?? ''));
  if (left.length !== right.length) return false;
  return crypto.timingSafeEqual(left, right);
}

export function hashPassword(password) {
  if (typeof password !== 'string' || password.length < 10) {
    throw new HttpError(400, 'weak_password', 'Password must contain at least 10 characters');
  }
  const salt = crypto.randomBytes(16);
  const hash = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 64 * 1024 * 1024 });
  return `scrypt$16384$8$1$${salt.toString('base64url')}$${hash.toString('base64url')}`;
}

export function verifyPassword(password, encoded) {
  try {
    const [scheme, n, r, p, saltText, hashText] = String(encoded).split('$');
    if (scheme !== 'scrypt') return false;
    const salt = Buffer.from(saltText, 'base64url');
    const expected = Buffer.from(hashText, 'base64url');
    const actual = crypto.scryptSync(password, salt, expected.length, {
      N: Number(n),
      r: Number(r),
      p: Number(p),
      maxmem: 64 * 1024 * 1024
    });
    return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
  } catch {
    return false;
  }
}

export function parseCookies(header = '') {
  const result = {};
  for (const part of header.split(';')) {
    const index = part.indexOf('=');
    if (index < 1) continue;
    const key = part.slice(0, index).trim();
    const value = part.slice(index + 1).trim();
    try {
      result[key] = decodeURIComponent(value);
    } catch {
      result[key] = value;
    }
  }
  return result;
}

export function parseJson(value, fallback = null) {
  if (value == null || value === '') return fallback;
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}

export function base64UrlJson(value) {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function parseBase64UrlJson(value) {
  try {
    if (!value || value.length > 12000) return null;
    return JSON.parse(Buffer.from(value, 'base64url').toString('utf8'));
  } catch {
    return null;
  }
}

export function clamp(value, min, max) {
  return Math.min(max, Math.max(min, value));
}

export function asFiniteNumber(value, fallback = null) {
  if (value === '' || value == null) return fallback;
  const numeric = Number(value);
  return Number.isFinite(numeric) ? numeric : fallback;
}

export function normalizeText(value, maxLength = 200) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').slice(0, maxLength);
}

export function isIsoDate(value) {
  if (!value) return false;
  const time = Date.parse(value);
  return Number.isFinite(time);
}

export function isoOrNow(value) {
  if (!value) return nowIso();
  const time = Date.parse(value);
  if (!Number.isFinite(time)) throw new HttpError(400, 'invalid_date', 'Invalid date value');
  return new Date(time).toISOString();
}

export function jsonResponse(res, status, data, extraHeaders = {}) {
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(body),
    'cache-control': 'no-store',
    ...extraHeaders
  });
  res.end(body);
}

export function errorResponse(res, error) {
  const status = error instanceof HttpError ? error.status : 500;
  const payload = {
    error: {
      code: error instanceof HttpError ? error.code : 'internal_error',
      message: error instanceof HttpError ? error.message : 'Internal server error'
    }
  };
  if (error instanceof HttpError && error.details !== undefined) payload.error.details = error.details;
  if (status >= 500) console.error(error);
  jsonResponse(res, status, payload);
}

export async function readBody(req, limitBytes) {
  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limitBytes) {
      throw new HttpError(413, 'payload_too_large', `Request body exceeds ${limitBytes} bytes`);
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

export async function readJson(req, limitBytes = 256 * 1024) {
  const raw = await readBody(req, limitBytes);
  if (!raw.length) return {};
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('not an object');
    }
    return parsed;
  } catch {
    throw new HttpError(400, 'invalid_json', 'Request body must be a JSON object');
  }
}

export function safeJoin(root, candidate) {
  const base = path.resolve(root);
  const target = path.resolve(base, candidate);
  if (target !== base && !target.startsWith(`${base}${path.sep}`)) {
    throw new HttpError(400, 'invalid_path', 'Invalid path');
  }
  return target;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
}

export function atomicWrite(target, buffer, { replaceExisting = true } = {}) {
  ensureDir(path.dirname(target));
  const temp = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    fs.writeFileSync(temp, buffer, { mode: 0o640 });
    if (!replaceExisting) {
      // A hard link publishes content-addressed evidence atomically and fails
      // with EEXIST instead of replacing an existing target. This gives the
      // same no-overwrite guarantee on POSIX and Windows NTFS.
      try {
        fs.linkSync(temp, target);
        return;
      } catch (error) {
        if (error.code !== 'EEXIST') throw error;
        const existing = fs.readFileSync(target);
        if (existing.equals(buffer)) return;
        throw new Error(`Refusing to replace existing file with different content: ${target}`);
      }
    }

    if (process.platform === 'win32' && fs.existsSync(target)) {
      replaceExistingFile(temp, target);
      return;
    }
    try {
      fs.renameSync(temp, target);
    } catch (error) {
      if (process.platform !== 'win32' || !['EEXIST', 'EPERM'].includes(error.code) || !fs.existsSync(target)) {
        throw error;
      }
      if (fs.readFileSync(target).equals(buffer)) return;
      replaceExistingFile(temp, target);
    }
  } finally {
    if (fs.existsSync(temp)) fs.rmSync(temp, { force: true });
  }
}

function replaceExistingFile(temp, target) {
  if (process.platform !== 'win32') {
    fs.renameSync(temp, target);
    return;
  }
  const backup = `${target}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.bak`;
  fs.renameSync(target, backup);
  try {
    fs.renameSync(temp, target);
  } catch (error) {
    try {
      fs.renameSync(backup, target);
    } catch {
      // Keep the backup for manual recovery if restoring the original fails.
    }
    throw error;
  }
  fs.rmSync(backup, { force: true });
}

export function imageExtension(mime) {
  const map = {
    'image/jpeg': '.jpg',
    'image/png': '.png',
    'image/webp': '.webp',
    'image/heic': '.heic',
    'image/heif': '.heif',
    'image/avif': '.avif'
  };
  return map[mime] || '.bin';
}

export function detectImageMime(buffer) {
  if (buffer.length >= 3 && buffer[0] === 0xff && buffer[1] === 0xd8 && buffer[2] === 0xff) return 'image/jpeg';
  if (buffer.length >= 8 && buffer.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))) return 'image/png';
  if (buffer.length >= 12 && buffer.subarray(0, 4).toString('ascii') === 'RIFF' && buffer.subarray(8, 12).toString('ascii') === 'WEBP') return 'image/webp';
  if (buffer.length >= 12 && buffer.subarray(4, 8).toString('ascii') === 'ftyp') {
    const brand = buffer.subarray(8, 12).toString('ascii');
    if (['heic', 'heix', 'hevc', 'hevx', 'mif1', 'msf1'].includes(brand)) return 'image/heic';
    if (brand === 'avif' || brand === 'avis') return 'image/avif';
  }
  return null;
}

export function sendFile(res, filePath, headers = {}) {
  const stat = fs.statSync(filePath);
  res.writeHead(200, {
    'content-length': stat.size,
    'cache-control': 'private, max-age=300',
    ...headers
  });
  fs.createReadStream(filePath).pipe(res);
}

export function csvEscape(value) {
  const text = value == null ? '' : String(value);
  return /[",\r\n]/.test(text) ? `"${text.replaceAll('"', '""')}"` : text;
}

