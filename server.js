'use strict';

/**
 * room-sync —— 口令登录 + 房间实时同步 + 文件互传
 *
 * 零第三方依赖，只用 Node 内置模块，Node >= 18。
 * 启动：node server.js
 * 配置：见 README.md 里的环境变量表。
 */

const http = require('http');
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const crypto = require('crypto');
const { Transform } = require('stream');
const { pipeline } = require('stream/promises');

// ───────────────────────── 配置 ─────────────────────────

const ROOT = __dirname;
const PUBLIC_DIR = path.join(ROOT, 'public');
const FILES_DIR = path.join(ROOT, 'files');
const DATA_DIR = path.join(ROOT, 'data');
const STATE_FILE = path.join(DATA_DIR, 'state.json');
const SECRET_FILE = path.join(DATA_DIR, 'secret.key');

const PORT = Number(process.env.PORT || 8787);
const HOST = process.env.HOST || '0.0.0.0';
const APP_PASSWORD = (process.env.APP_PASSWORD || '').trim();
if (!APP_PASSWORD) {
  console.error('[配置错误] 缺少 APP_PASSWORD 环境变量：口令不再内置默认值，必须显式提供。');
  console.error("           示例：APP_PASSWORD='你的口令' node server.js");
  process.exit(1);
}
if (APP_PASSWORD.length < 8) {
  console.warn('[配置提示] APP_PASSWORD 长度不足 8 位，放到公网前建议换更长的口令。');
}
const COOKIE_SECURE = process.env.COOKIE_SECURE === '1';
const SESSION_TTL_MS = Number(process.env.SESSION_DAYS || 7) * 24 * 3600 * 1000;

const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_MB || 2048) * 1024 * 1024;
const MAX_TEXT_BYTES = 256 * 1024;          // 单个房间文本上限 256KB
const HISTORY_LIMIT = 60;                    // 每个房间最多保留多少条历史
const HISTORY_BYTES_LIMIT = 2 * 1024 * 1024; // 单个房间历史文本总字节上限
const SNAPSHOT_IDLE_MS = 1200;               // 停止输入多久后落一条历史
const MAX_ROOMS = 200;                       // 房间数上限，超出按最旧淘汰

const LOGIN_WINDOW_MS = 10 * 60 * 1000;
const LOGIN_MAX_FAILS = 8;

// ───────────────────────── 基础工具 ─────────────────────────

const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
};

const SECURITY_HEADERS = {
  'X-Content-Type-Options': 'nosniff',
  'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY',
  'Content-Security-Policy':
    "default-src 'self'; img-src 'self' data:; style-src 'self'; script-src 'self'; " +
    "connect-src 'self'; base-uri 'none'; form-action 'self'; frame-ancestors 'none'",
};

function sendJson(res, code, obj) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(code, {
    ...SECURITY_HEADERS,
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function sendText(res, code, text) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(code, {
    ...SECURITY_HEADERS,
    'Content-Type': 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function redirect(res, location, extraHeaders) {
  res.writeHead(302, { ...SECURITY_HEADERS, Location: location, 'Cache-Control': 'no-store', ...extraHeaders });
  res.end();
}

async function sendStatic(res, fileName) {
  const full = path.join(PUBLIC_DIR, fileName);
  try {
    const buf = await fsp.readFile(full);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': MIME[path.extname(full)] || 'application/octet-stream',
      'Content-Length': buf.length,
      'Cache-Control': 'no-cache',
    });
    res.end(buf);
  } catch {
    sendText(res, 404, '文件不存在');
  }
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        const err = new Error('请求体过大');
        err.status = 413;
        reject(err);
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

async function readJson(req, limit = 8 * 1024) {
  const buf = await readBody(req, limit);
  if (!buf.length) return {};
  try {
    return JSON.parse(buf.toString('utf8'));
  } catch {
    const err = new Error('请求体不是合法 JSON');
    err.status = 400;
    throw err;
  }
}

function clientIp(req) {
  const fwd = req.headers['x-forwarded-for'];
  if (typeof fwd === 'string' && fwd.length) return fwd.split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// ───────────────────────── 登录态 ─────────────────────────

let SECRET = '';

function hmac(value) {
  return crypto.createHmac('sha256', SECRET).update(value).digest('base64url');
}

function issueSession() {
  const exp = String(Date.now() + SESSION_TTL_MS);
  return `${exp}.${hmac(exp)}`;
}

function verifySession(value) {
  if (typeof value !== 'string' || !value) return false;
  const dot = value.lastIndexOf('.');
  if (dot <= 0) return false;
  const payload = value.slice(0, dot);
  const sig = value.slice(dot + 1);
  const expect = hmac(payload);
  if (sig.length !== expect.length) return false;
  const a = Buffer.from(sig);
  const b = Buffer.from(expect);
  if (!crypto.timingSafeEqual(a, b)) return false;
  const exp = Number(payload);
  return Number.isFinite(exp) && exp > Date.now();
}

function parseCookies(req) {
  const out = {};
  const raw = req.headers.cookie;
  if (!raw) return out;
  for (const part of raw.split(';')) {
    const i = part.indexOf('=');
    if (i < 0) continue;
    out[part.slice(0, i).trim()] = decodeURIComponent(part.slice(i + 1).trim());
  }
  return out;
}

function isAuthed(req) {
  return verifySession(parseCookies(req).sid);
}

function sessionCookie(value, maxAgeSec) {
  const parts = [`sid=${value}`, 'Path=/', 'HttpOnly', 'SameSite=Lax', `Max-Age=${maxAgeSec}`];
  if (COOKIE_SECURE) parts.push('Secure');
  return parts.join('; ');
}

const loginFails = new Map(); // ip -> { count, resetAt }

function loginBlocked(ip) {
  const rec = loginFails.get(ip);
  if (!rec) return false;
  if (rec.resetAt < Date.now()) {
    loginFails.delete(ip);
    return false;
  }
  return rec.count >= LOGIN_MAX_FAILS;
}

function recordLoginFail(ip) {
  const now = Date.now();
  const rec = loginFails.get(ip);
  if (!rec || rec.resetAt < now) {
    loginFails.set(ip, { count: 1, resetAt: now + LOGIN_WINDOW_MS });
  } else {
    rec.count += 1;
  }
  if (loginFails.size > 5000) {
    for (const [k, v] of loginFails) if (v.resetAt < now) loginFails.delete(k);
  }
}

function passwordOk(input) {
  const a = crypto.createHash('sha256').update(String(input ?? '')).digest();
  const b = crypto.createHash('sha256').update(APP_PASSWORD).digest();
  return crypto.timingSafeEqual(a, b);
}

// ───────────────────────── 房间与历史 ─────────────────────────

/** @type {{rooms: Record<string, any>}} */
const state = { rooms: Object.create(null) };

function normalizeRoom(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.trim();
  if (!name) return null;
  if (name.length > 64) return null;
  if (/[\u0000-\u001f\u007f]/.test(name)) return null;
  return name;
}

function getRoom(name) {
  let room = state.rooms[name];
  if (room) return room;
  const keys = Object.keys(state.rooms);
  if (keys.length >= MAX_ROOMS) {
    // 淘汰最久未改动、且没有在线客户端的房间
    const victim = keys
      .map((k) => state.rooms[k])
      .filter((r) => r.clients.size === 0)
      .sort((x, y) => x.touchedAt - y.touchedAt)[0];
    if (victim) {
      if (victim.snapTimer) clearTimeout(victim.snapTimer);
      delete state.rooms[victim.name];
    }
  }
  room = {
    name,
    text: '',
    version: 0,
    history: [],
    clients: new Set(),
    snapTimer: null,
    lastSnap: '',
    touchedAt: Date.now(),
  };
  state.rooms[name] = room;
  return room;
}

let saveTimer = null;

function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveNow().catch((e) => console.error('[state] 保存失败', e));
  }, 200);
  if (saveTimer.unref) saveTimer.unref();
}

async function saveNow() {
  const out = { rooms: {} };
  for (const [k, r] of Object.entries(state.rooms)) {
    out.rooms[k] = { text: r.text, version: r.version, history: r.history, touchedAt: r.touchedAt };
  }
  const tmp = `${STATE_FILE}.tmp`;
  await fsp.writeFile(tmp, JSON.stringify(out), 'utf8');
  await fsp.rename(tmp, STATE_FILE);
}

async function loadState() {
  try {
    const raw = await fsp.readFile(STATE_FILE, 'utf8');
    const parsed = JSON.parse(raw);
    for (const [k, r] of Object.entries(parsed.rooms || {})) {
      if (typeof k !== 'string' || !k) continue;
      state.rooms[k] = {
        name: k,
        text: typeof r.text === 'string' ? r.text : '',
        version: Number(r.version) || 0,
        history: Array.isArray(r.history) ? r.history.slice(0, HISTORY_LIMIT) : [],
        clients: new Set(),
        snapTimer: null,
        lastSnap: typeof r.text === 'string' ? r.text : '',
        touchedAt: Number(r.touchedAt) || Date.now(),
      };
    }
    console.log(`[state] 已载入 ${Object.keys(state.rooms).length} 个房间`);
  } catch (e) {
    if (e.code !== 'ENOENT') console.error('[state] 载入失败', e);
  }
}

function historyBytes(history) {
  return history.reduce((n, h) => n + Buffer.byteLength(h.text || '', 'utf8'), 0);
}

function pushSnapshot(room) {
  const text = room.text;
  if (!text) return;
  if (text === room.lastSnap) return;
  if (room.history[0] && room.history[0].text === text) return;
  room.lastSnap = text;
  room.history.unshift({
    id: crypto.randomBytes(6).toString('hex'),
    ts: Date.now(),
    chars: text.length,
    text,
  });
  while (room.history.length > 1 && room.history.length > HISTORY_LIMIT) room.history.pop();
  while (room.history.length > 1 && historyBytes(room.history) > HISTORY_BYTES_LIMIT) room.history.pop();
  scheduleSave();
  broadcast(room, { type: 'history' });
}

function scheduleSnapshot(room) {
  if (room.snapTimer) clearTimeout(room.snapTimer);
  room.snapTimer = setTimeout(() => {
    room.snapTimer = null;
    pushSnapshot(room);
  }, SNAPSHOT_IDLE_MS);
  if (room.snapTimer.unref) room.snapTimer.unref();
}

function broadcast(room, msg) {
  if (!room.clients.size) return;
  const payload = `data: ${JSON.stringify(msg)}\n\n`;
  for (const res of room.clients) {
    try {
      res.write(payload);
    } catch {
      room.clients.delete(res);
    }
  }
}

function setRoomText(room, text, from) {
  const value = typeof text === 'string' ? text : '';
  if (value === room.text) return room.version;
  const previous = room.text;
  room.text = value;
  room.version += 1;
  room.touchedAt = Date.now();
  // 清空时，如果上一段内容还没进历史，先补一条，避免清空后历史里查不到
  if (!value && previous && !room.history.some((h) => h.text === previous)) {
    room.history.unshift({ id: crypto.randomBytes(6).toString('hex'), ts: Date.now(), chars: previous.length, text: previous });
    while (room.history.length > 1 && room.history.length > HISTORY_LIMIT) room.history.pop();
    while (room.history.length > 1 && historyBytes(room.history) > HISTORY_BYTES_LIMIT) room.history.pop();
    broadcast(room, { type: 'history' });
  }
  broadcast(room, { type: 'update', text: room.text, version: room.version, from: from || null });
  scheduleSnapshot(room);
  scheduleSave();
  return room.version;
}

// ───────────────────────── 文件 ─────────────────────────

function safeFileName(raw) {
  if (typeof raw !== 'string') return null;
  const name = raw.normalize('NFC');
  if (!name || name.length > 180) return null;
  if (name.startsWith('.')) return null;
  if (/[\/\\\u0000-\u001f\u007f<>:"|?*]/.test(name)) return null;
  if (/[ .]$/.test(name)) return null;
  const full = path.join(FILES_DIR, name);
  if (path.dirname(full) !== FILES_DIR) return null;
  return name;
}

async function listFiles() {
  const entries = await fsp.readdir(FILES_DIR, { withFileTypes: true });
  const files = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    if (entry.name.endsWith('.part')) continue;
    try {
      const st = await fsp.stat(path.join(FILES_DIR, entry.name));
      files.push({ name: entry.name, size: st.size, mtime: st.mtimeMs });
    } catch {
      /* 文件刚好被删掉，忽略 */
    }
  }
  files.sort((a, b) => b.mtime - a.mtime);
  return files;
}

class SizeLimiter extends Transform {
  constructor(limit) {
    super();
    this.limit = limit;
    this.size = 0;
  }

  _transform(chunk, _enc, cb) {
    this.size += chunk.length;
    if (this.size > this.limit) {
      const err = new Error('文件超过大小上限');
      err.status = 413;
      cb(err);
      return;
    }
    cb(null, chunk);
  }
}

// ───────────────────────── 路由 ─────────────────────────

async function handle(req, res) {
  const url = new URL(req.url, 'http://localhost');
  const pathname = url.pathname;
  const method = req.method || 'GET';

  // ---- 公开页面与静态资源 ----
  if (pathname === '/login' || pathname === '/login.html') {
    if (isAuthed(req)) return redirect(res, '/');
    return sendStatic(res, 'login.html');
  }
  if (pathname === '/login.js') return sendStatic(res, 'login.js');
  if (pathname === '/style.css') return sendStatic(res, 'style.css');
  if (pathname === '/favicon.ico') {
    res.writeHead(204, SECURITY_HEADERS);
    return res.end();
  }

  // ---- 登录接口 ----
  if (pathname === '/api/login' && method === 'POST') {
    const ip = clientIp(req);
    if (loginBlocked(ip)) return sendJson(res, 429, { error: '尝试次数过多，请 10 分钟后再试' });
    let body;
    try {
      body = await readJson(req, 4 * 1024);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    if (!passwordOk(body.password)) {
      recordLoginFail(ip);
      return sendJson(res, 401, { error: '口令不正确' });
    }
    loginFails.delete(ip);
    const maxAgeSec = Math.floor(SESSION_TTL_MS / 1000);
    const body2 = Buffer.from(JSON.stringify({ ok: true }), 'utf8');
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Content-Length': body2.length,
      'Cache-Control': 'no-store',
      'Set-Cookie': sessionCookie(issueSession(), maxAgeSec),
    });
    return res.end(body2);
  }

  if (pathname === '/api/logout' && method === 'POST') {
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/json; charset=utf-8',
      'Cache-Control': 'no-store',
      'Set-Cookie': sessionCookie('', 0),
    });
    return res.end('{"ok":true}');
  }

  // ---- 以下都需要登录 ----
  const authed = isAuthed(req);
  if (!authed) {
    if (pathname === '/' || pathname === '/app.html' || pathname === '/app.js') return redirect(res, '/login');
    return sendJson(res, 401, { error: '未登录' });
  }

  if (pathname === '/' || pathname === '/app.html') return sendStatic(res, 'app.html');
  if (pathname === '/app.js') return sendStatic(res, 'app.js');

  // ---- 文件 ----
  if (pathname === '/api/files') {
    if (method === 'GET') {
      return sendJson(res, 200, { files: await listFiles() });
    }

    if (method === 'PUT') {
      const name = safeFileName(url.searchParams.get('name'));
      if (!name) return sendJson(res, 400, { error: '文件名不合法' });
      const declared = Number(req.headers['content-length'] || 0);
      if (declared && declared > MAX_UPLOAD_BYTES) {
        req.resume();
        return sendJson(res, 413, { error: '文件超过大小上限' });
      }
      const dest = path.join(FILES_DIR, name);
      const tmp = `${dest}.part`;
      const limiter = new SizeLimiter(MAX_UPLOAD_BYTES);
      try {
        await pipeline(req, limiter, fs.createWriteStream(tmp));
        await fsp.rename(tmp, dest);
      } catch (e) {
        await fsp.unlink(tmp).catch(() => {});
        req.resume();
        return sendJson(res, e.status || 500, { error: e.status === 413 ? '文件超过大小上限' : '写入失败' });
      }
      return sendJson(res, 201, { ok: true, name, size: limiter.size });
    }

    if (method === 'DELETE') {
      const name = safeFileName(url.searchParams.get('name'));
      if (!name) return sendJson(res, 400, { error: '文件名不合法' });
      try {
        await fsp.unlink(path.join(FILES_DIR, name));
      } catch (e) {
        if (e.code === 'ENOENT') return sendJson(res, 404, { error: '文件不存在' });
        return sendJson(res, 500, { error: '删除失败' });
      }
      return sendJson(res, 200, { ok: true });
    }

    return sendJson(res, 405, { error: '方法不支持' });
  }

  if (pathname === '/api/files/download' && method === 'GET') {
    const name = safeFileName(url.searchParams.get('name'));
    if (!name) return sendJson(res, 400, { error: '文件名不合法' });
    const full = path.join(FILES_DIR, name);
    let st;
    try {
      st = await fsp.stat(full);
    } catch {
      return sendJson(res, 404, { error: '文件不存在' });
    }
    const ascii = name.replace(/[^\x20-\x7e]/g, '_').replace(/"/g, "'");
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'application/octet-stream',
      'Content-Length': st.size,
      'Cache-Control': 'no-store',
      'Content-Disposition': `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`,
    });
    try {
      await pipeline(fs.createReadStream(full), res);
    } catch {
      res.destroy();
    }
    return;
  }

  // ---- 同步 ----
  if (pathname === '/api/sync' && method === 'GET') {
    const name = normalizeRoom(url.searchParams.get('room'));
    if (!name) return sendJson(res, 400, { error: '房间号不合法' });
    const room = getRoom(name);
    return sendJson(res, 200, {
      room: room.name,
      text: room.text,
      version: room.version,
      clients: room.clients.size,
      historyCount: room.history.length,
    });
  }

  if (pathname === '/api/sync' && method === 'POST') {
    let body;
    try {
      body = await readJson(req, MAX_TEXT_BYTES + 4096);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    const name = normalizeRoom(body.room);
    if (!name) return sendJson(res, 400, { error: '房间号不合法' });
    if (typeof body.text !== 'string') return sendJson(res, 400, { error: 'text 必须是字符串' });
    if (Buffer.byteLength(body.text, 'utf8') > MAX_TEXT_BYTES) {
      return sendJson(res, 413, { error: '内容过长，单房间上限 256KB' });
    }
    const room = getRoom(name);
    const version = setRoomText(room, body.text, body.clientId);
    return sendJson(res, 200, { ok: true, version, clients: room.clients.size });
  }

  if (pathname === '/api/sync/clear' && method === 'POST') {
    let body;
    try {
      body = await readJson(req, 4 * 1024);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    const name = normalizeRoom(body.room);
    if (!name) return sendJson(res, 400, { error: '房间号不合法' });
    const room = getRoom(name);
    const version = setRoomText(room, '', body.clientId);
    return sendJson(res, 200, { ok: true, version });
  }

  if (pathname === '/api/stream' && method === 'GET') {
    const name = normalizeRoom(url.searchParams.get('room'));
    if (!name) return sendText(res, 400, '房间号不合法');
    const room = getRoom(name);
    res.writeHead(200, {
      ...SECURITY_HEADERS,
      'Content-Type': 'text/event-stream; charset=utf-8',
      'Cache-Control': 'no-store',
      Connection: 'keep-alive',
      'X-Accel-Buffering': 'no',
    });
    res.write('retry: 3000\n\n');
    res.write(`data: ${JSON.stringify({ type: 'snapshot', text: room.text, version: room.version })}\n\n`);
    room.clients.add(res);
    broadcast(room, { type: 'presence', clients: room.clients.size });
    const heartbeat = setInterval(() => {
      try {
        res.write(': ping\n\n');
      } catch {
        /* ignore */
      }
    }, 25000);
    if (heartbeat.unref) heartbeat.unref();
    req.on('close', () => {
      clearInterval(heartbeat);
      room.clients.delete(res);
      broadcast(room, { type: 'presence', clients: room.clients.size });
    });
    return;
  }

  // ---- 历史 ----
  if (pathname === '/api/history') {
    if (method === 'GET') {
      const name = normalizeRoom(url.searchParams.get('room'));
      if (!name) return sendJson(res, 400, { error: '房间号不合法' });
      const room = getRoom(name);
      return sendJson(res, 200, {
        history: room.history.map((h) => ({ id: h.id, ts: h.ts, chars: h.chars, preview: h.text.slice(0, 80), text: h.text })),
      });
    }
    if (method === 'DELETE') {
      const name = normalizeRoom(url.searchParams.get('room'));
      if (!name) return sendJson(res, 400, { error: '房间号不合法' });
      const room = getRoom(name);
      room.history = [];
      room.lastSnap = room.text;
      scheduleSave();
      broadcast(room, { type: 'history' });
      return sendJson(res, 200, { ok: true });
    }
    return sendJson(res, 405, { error: '方法不支持' });
  }

  if (pathname === '/api/history/restore' && method === 'POST') {
    let body;
    try {
      body = await readJson(req, 4 * 1024);
    } catch (e) {
      return sendJson(res, e.status || 400, { error: e.message });
    }
    const name = normalizeRoom(body.room);
    if (!name) return sendJson(res, 400, { error: '房间号不合法' });
    const room = getRoom(name);
    const entry = room.history.find((h) => h.id === body.id);
    if (!entry) return sendJson(res, 404, { error: '历史记录不存在' });
    const version = setRoomText(room, entry.text, body.clientId || null);
    return sendJson(res, 200, { ok: true, version, text: entry.text });
  }

  return sendText(res, 404, '接口不存在');
}

// ───────────────────────── 启动 ─────────────────────────

async function main() {
  await fsp.mkdir(FILES_DIR, { recursive: true });
  await fsp.mkdir(DATA_DIR, { recursive: true });

  try {
    SECRET = (await fsp.readFile(SECRET_FILE, 'utf8')).trim();
  } catch {
    SECRET = crypto.randomBytes(32).toString('hex');
    await fsp.writeFile(SECRET_FILE, SECRET, { mode: 0o600 });
    console.log('[auth] 已生成新的会话密钥 data/secret.key');
  }

  await loadState();

  const server = http.createServer((req, res) => {
    handle(req, res).catch((err) => {
      console.error('[error]', err);
      if (!res.headersSent) sendJson(res, err.status || 500, { error: err.message || '服务器内部错误' });
      else res.destroy();
    });
  });

  server.requestTimeout = 0; // 上传大文件不设总超时
  server.headersTimeout = 60 * 1000;
  server.listen(PORT, HOST, () => {
    console.log(`room-sync 已启动: http://${HOST}:${PORT}`);
    console.log(`口令: 已从 APP_PASSWORD 读取（${APP_PASSWORD.length} 位）`);
  });

  const shutdown = async () => {
    console.log('\n正在退出，保存状态…');
    try {
      if (saveTimer) clearTimeout(saveTimer);
      await saveNow();
    } catch (e) {
      console.error(e);
    }
    process.exit(0);
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

main().catch((e) => {
  console.error('启动失败:', e);
  process.exit(1);
});
