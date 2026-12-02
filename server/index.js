// Вместе — сервер: HTTP (статика, API, загрузка) + WebSocket (комнаты, синхронизация, чат).
// Контракт: docs/protocol.md. Единственная зависимость — ws.
import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import dns from 'node:dns/promises';
import net from 'node:net';
import { pipeline } from 'node:stream/promises';
import { Readable, Transform } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { WebSocketServer } from 'ws';
import * as webpush from 'web-push';

// ---------------------------------------------------------------- config
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const num = (v, d) => { const n = Number(v); return Number.isFinite(n) && n > 0 ? n : d; };
const PORT = num(process.env.PORT, 3077);
const HOST = process.env.HOST || '127.0.0.1';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(ROOT, 'data'));
const PUBLIC_DIR = path.resolve(process.env.PUBLIC_DIR || path.join(ROOT, 'public'));

// Отпечаток статики: клиент сравнивает его при переподключении и сам подтягивает новый интерфейс
// (iOS-приложение держит страницу в памяти неделями).
const BUILD_ID = (() => {
  const h = crypto.createHash('sha1');
  const walk = (dir) => {
    for (const e of fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      const p = path.join(dir, e.name);
      if (e.isDirectory()) { if (e.name !== 'dl') walk(p); }
      else if (/\.(html|js|css|webmanifest)$/.test(e.name)) h.update(e.name).update(fs.readFileSync(p));
    }
  };
  try { walk(PUBLIC_DIR); } catch {}
  return h.digest('hex').slice(0, 12);
})();
const YTDLP_BIN = process.env.YTDLP_BIN || 'yt-dlp';
const YTDLP_COOKIES = process.env.YTDLP_COOKIES || '';
const FFMPEG_WRAP = (process.env.FFMPEG_WRAP || '').split(' ').filter(Boolean);
const GB = 1024 ** 3;
const MAX_UPLOAD = num(process.env.MAX_UPLOAD_GB, 4) * GB;
const MEDIA_CAP = num(process.env.MEDIA_CAP_GB, 8) * GB;
const MIN_FREE_MARGIN = 3 * GB;
const MAX_CHUNK = 16 * 1024 * 1024;
const CHUNK = 8 * 1024 * 1024;

const MEDIA_DIR = path.join(DATA_DIR, 'media');
const TMP_DIR = path.join(DATA_DIR, 'tmp');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');
const PUSH_FILE = path.join(DATA_DIR, 'push.json');
const VAPID_FILE = path.join(DATA_DIR, 'vapid.json');
const PUSH_ALLOW_HTTP = process.env.PUSH_ALLOW_HTTP === '1';
const DEVICES_FILE = path.join(DATA_DIR, 'devices.json');
const TG_FILE = path.join(DATA_DIR, 'tg.json');
const SIDESTORE_CACHE_FILE = path.join(DATA_DIR, 'sidestore-cache.json');
const PUBLIC_URL = (process.env.PUBLIC_URL || 'https://vmeste.20tps.bond').replace(/\/+$/, '');
const TG_TOKEN = process.env.TELEGRAM_BOT_TOKEN || '';
const TGAPI_DIR = path.resolve(process.env.TGAPI_DIR || path.join(DATA_DIR, 'tgapi'));
const TGAPI_TMP_DIR = path.resolve(process.env.TGAPI_TMP_DIR || path.join(DATA_DIR, 'tgapi-tmp'));
const TG_API_BASE = (process.env.TELEGRAM_API_BASE || 'https://api.telegram.org').replace(/\/+$/, '');
const GITHUB_REPO = process.env.GITHUB_REPO || 'Dalkco11/vmeste';
const GITHUB_API_BASE = (process.env.GITHUB_API_BASE || 'https://api.github.com').replace(/\/+$/, '');

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const MAX_MESSAGES = 300;
const MAX_ROOMS = 10000;
const MAX_MEMBERS = 12;
const MAX_QUEUE = 50;
const ROOM_TTL = 30 * 24 * 3600 * 1000;
const REJOIN_GRACE = 15000;
const HEARTBEAT_MS = 25000;

const H = 3600 * 1000;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const warn = (...a) => console.warn(new Date().toISOString().slice(11, 19), ...a);

fs.mkdirSync(MEDIA_DIR, { recursive: true });
const APK_DIR = path.join(DATA_DIR, 'apk');
const IPA_DIR = path.join(DATA_DIR, 'ipa');
fs.mkdirSync(APK_DIR, { recursive: true });
fs.mkdirSync(IPA_DIR, { recursive: true });
fs.mkdirSync(TMP_DIR, { recursive: true });

// ---------------------------------------------------------------- rooms
/** @type {Map<string, any>} */
const rooms = new Map();
const rid = () => crypto.randomBytes(6).toString('hex');

function newRoomObj(code, extra = {}) {
  const now = Date.now();
  return {
    code,
    createdAt: now,
    lastActive: now,
    state: { source: null, playing: false, position: 0, updatedAt: now, rate: 1, seq: 0 },
    messages: [],
    queue: [], // [{id, source, by:{name}, at}] — очередь видео
    known: [], // [{clientId, name}] — кто когда-либо заходил (для push)
    uploads: new Map(), // mediaId -> {mediaId,title,status,progress,error,by}
    // runtime only
    clients: new Map(), // socketId -> ctx
    pendingLeave: new Map(), // clientId -> timer
    ...extra,
  };
}

function loadRooms() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(ROOMS_FILE, 'utf8')); } catch { return; }
  const now = Date.now();
  for (const r of raw?.rooms || []) {
    if (!r || typeof r.code !== 'string') continue;
    if (now - (r.lastActive || 0) > ROOM_TTL) continue;
    const room = newRoomObj(r.code, { createdAt: r.createdAt || now, lastActive: r.lastActive || now });
    if (r.state && typeof r.state === 'object') {
      room.state = { ...room.state, ...r.state, playing: false, rate: 1 };
    }
    if (Array.isArray(r.queue)) {
      for (const it of r.queue) {
        const src = it && (it.source?.kind === 'file' && /^[a-f0-9]{32}$/.test(it.source.mediaId || '') && fs.existsSync(path.join(MEDIA_DIR, `${it.source.mediaId}.mp4`))
          ? it.source : cleanSource(it?.source));
        if (!src || room.queue.length >= MAX_QUEUE) continue;
        room.queue.push({ id: typeof it.id === 'string' && /^[a-f0-9]{12}$/.test(it.id) ? it.id : rid(), source: src, by: { name: cleanStr(it.by?.name, 40, 'Гость') }, at: Number(it.at) || now });
      }
    }
    if (Array.isArray(r.known)) room.known = r.known.filter((k) => k && typeof k.clientId === 'string').slice(-20);
    if (Array.isArray(r.messages)) room.messages = r.messages.slice(-MAX_MESSAGES).map((x) => ({ replyTo: null, reactions: {}, ...x }));
    for (const u of r.uploads || []) {
      if (u?.status !== 'ready' || !/^[a-f0-9]+$/.test(u.mediaId || '')) continue;
      if (!fs.existsSync(path.join(MEDIA_DIR, `${u.mediaId}.mp4`))) continue;
      room.uploads.set(u.mediaId, u);
    }
    rooms.set(room.code, room);
  }
  log(`loaded ${rooms.size} room(s)`);
}

function serialize() {
  return JSON.stringify({
    version: 1,
    rooms: [...rooms.values()].map((r) => ({
      code: r.code,
      createdAt: r.createdAt,
      lastActive: r.lastActive,
      state: r.state,
      messages: r.messages.slice(-MAX_MESSAGES),
      known: r.known,
      queue: r.queue,
      uploads: [...r.uploads.values()],
    })),
  });
}

let saveTimer = null;
let saving = false;
let saveAgain = false;
function scheduleSave() {
  if (saveTimer) return;
  saveTimer = setTimeout(async () => {
    saveTimer = null;
    if (saving) { saveAgain = true; return; }
    saving = true;
    try {
      const tmp = ROOMS_FILE + '.tmp';
      await fsp.writeFile(tmp, serialize());
      await fsp.rename(tmp, ROOMS_FILE);
    } catch (e) { warn('save rooms failed:', e.message); }
    saving = false;
    if (saveAgain) { saveAgain = false; scheduleSave(); }
  }, 1000);
}
function flushSync() {
  if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
  try {
    const tmp = ROOMS_FILE + '.tmp';
    fs.writeFileSync(tmp, serialize());
    fs.renameSync(tmp, ROOMS_FILE);
  } catch (e) { warn('flush rooms failed:', e.message); }
}

function touch(room) { room.lastActive = Date.now(); scheduleSave(); }

function genCode() {
  for (let i = 0; i < 100; i++) {
    let c = '';
    for (let j = 0; j < 6; j++) c += CODE_ALPHABET[crypto.randomInt(CODE_ALPHABET.length)];
    if (!rooms.has(c)) return c;
  }
  throw new Error('no free code');
}

// ---------------------------------------------------------------- ws helpers
const send = (ws, obj) => { if (ws.readyState === 1) ws.send(JSON.stringify(obj)); };
function broadcast(room, obj, exceptId) {
  const s = JSON.stringify(obj);
  for (const c of room.clients.values()) {
    if (c.id !== exceptId && c.ws.readyState === 1) c.ws.send(s);
  }
}
const membersOf = (room) => [...room.clients.values()].map((c) => c.member);
const broadcastMembers = (room, exceptId) => broadcast(room, { t: 'members', members: membersOf(room) }, exceptId);

function pushMessage(room, msg) {
  msg.replyTo ??= null;
  msg.reactions ??= {};
  room.messages.push(msg);
  if (room.messages.length > MAX_MESSAGES) room.messages.splice(0, room.messages.length - MAX_MESSAGES);
  touch(room);
  broadcast(room, { t: 'chat', msg });
}
const systemMsg = (room, text) => pushMessage(room, { id: rid(), kind: 'system', text, ts: Date.now() });

const cleanStr = (v, max, def = '') => {
  if (typeof v !== 'string') return def;
  const s = v.replace(/[\u0000-\u001f\u007f]/g, ' ').trim().slice(0, max);
  return s || def;
};
const cleanColor = (v) => (typeof v === 'string' && /^[#a-zA-Z0-9(),.%\s-]{1,40}$/.test(v) ? v : '#8888aa');
const cleanClientId = (v) => (typeof v === 'string' ? v.replace(/[^\w-]/g, '_').slice(0, 64) : '');

// ---------------------------------------------------------------- web push
function loadVapid() {
  try {
    const k = JSON.parse(fs.readFileSync(VAPID_FILE, 'utf8'));
    if (k.publicKey && k.privateKey) return k;
  } catch {}
  const k = webpush.generateVAPIDKeys();
  fs.writeFileSync(VAPID_FILE, JSON.stringify(k), { mode: 0o600 });
  try { fs.chmodSync(VAPID_FILE, 0o600); } catch {}
  log('generated VAPID keys');
  return k;
}
const vapid = loadVapid();
webpush.setVapidDetails(process.env.VAPID_SUBJECT || 'mailto:noreply@vmeste.local', vapid.publicKey, vapid.privateKey);

/** clientId -> [{endpoint, keys:{p256dh, auth}}] */
let pushSubs = {};
try { pushSubs = JSON.parse(fs.readFileSync(PUSH_FILE, 'utf8')) || {}; } catch {}
let pushTimer = null;
function savePush() {
  if (pushTimer) return;
  pushTimer = setTimeout(async () => {
    pushTimer = null;
    try {
      await fsp.writeFile(PUSH_FILE + '.tmp', JSON.stringify(pushSubs));
      await fsp.rename(PUSH_FILE + '.tmp', PUSH_FILE);
    } catch (e) { warn('save push failed:', e.message); }
  }, 1000);
}
function flushPush() {
  if (pushTimer) { clearTimeout(pushTimer); pushTimer = null; }
  try { fs.writeFileSync(PUSH_FILE + '.tmp', JSON.stringify(pushSubs)); fs.renameSync(PUSH_FILE + '.tmp', PUSH_FILE); } catch {}
}
function removeSub(clientId, endpoint) {
  const list = pushSubs[clientId];
  if (!list) return;
  const next = list.filter((x) => x.endpoint !== endpoint);
  if (next.length) pushSubs[clientId] = next; else delete pushSubs[clientId];
  savePush();
}
function validSub(sub) {
  if (!sub || typeof sub.endpoint !== 'string' || sub.endpoint.length > 1024) return null;
  let u; try { u = new URL(sub.endpoint); } catch { return null; }
  if (!PUSH_ALLOW_HTTP) {
    const h = u.hostname.toLowerCase();
    const okHost = h === 'fcm.googleapis.com' || h === 'updates.push.services.mozilla.com' ||
      h.endsWith('.push.apple.com') || h.endsWith('.notify.windows.com') || h.endsWith('.push.services.mozilla.com');
    if (u.protocol !== 'https:' || !okHost || u.port) return null;
  } else if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  const k = sub.keys;
  if (!k || typeof k.p256dh !== 'string' || typeof k.auth !== 'string' || !k.p256dh || !k.auth || k.p256dh.length > 256 || k.auth.length > 256) return null;
  return { endpoint: sub.endpoint, keys: { p256dh: k.p256dh, auth: k.auth } };
}
const subTs = (list) => Math.max(0, ...list.map((x) => x.ts || 0));
const isAway = (room, clientId) => ![...room.clients.values()].some((c) => c.member.clientId === clientId && c.visible !== false);
const cut = (t, n) => { const a = [...String(t)]; return a.length > n ? a.slice(0, n).join('') + '…' : String(t); };
const pushWarned = new Set();
function notify(room, clientIds, payload) {
  const body = JSON.stringify({ ...payload, room: room.code, url: '/r/' + room.code });
  for (const cid of new Set(clientIds)) {
    if (!isAway(room, cid)) continue;
    for (const sub of [...(pushSubs[cid] || [])]) {
      try {
        webpush.sendNotification({ endpoint: sub.endpoint, keys: sub.keys }, body, { TTL: 3600, urgency: 'high' }).catch((e) => {
          if (e.statusCode === 404 || e.statusCode === 410) removeSub(cid, sub.endpoint);
          else if (!pushWarned.has(sub.endpoint)) { pushWarned.add(sub.endpoint); warn(`push failed (${e.statusCode || e.code || e.message})`); }
        });
      } catch (e) { warn('push error:', e.message); }
    }
  }
}

async function handlePush(req, res, p) {
  if (p === '/api/push/key') return sendJson(res, 200, { publicKey: vapid.publicKey });
  let b;
  try { b = await readJson(req, 4096); } catch (e) { return bail(res, e.code === 'TIMEOUT' ? 408 : 400, 'bad_request'); }
  const clientId = cleanClientId(b?.clientId);
  if (!clientId) return sendJson(res, 400, { error: 'bad_request' });
  if (!deviceOk(clientId, b.deviceKey)) return sendJson(res, 403, { error: 'bad_device' });
  if (p === '/api/push/subscribe') {
    const sub = validSub(b.subscription);
    if (!sub) return sendJson(res, 400, { error: 'bad_subscription' });
    // один браузер — одна подписка: снимаем этот endpoint со старых id, иначе придут дубли
    for (const other of Object.keys(pushSubs)) if (other !== clientId) removeSub(other, sub.endpoint);
    const list = (pushSubs[clientId] || []).filter((x) => x.endpoint !== sub.endpoint);
    list.push({ ...sub, ts: Date.now() });
    pushSubs[clientId] = list.slice(-5);
    const ids = Object.keys(pushSubs);
    if (ids.length > 500) {
      ids.sort((x, y) => subTs(pushSubs[x]) - subTs(pushSubs[y]));
      for (const id of ids.slice(0, ids.length - 500)) delete pushSubs[id];
    }
    savePush();
    return sendJson(res, 200, { ok: true });
  }
  if (typeof b.endpoint === 'string') removeSub(clientId, b.endpoint);
  sendJson(res, 200, { ok: true });
}

// ---------------------------------------------------------------- JSON files (debounced atomic)
function makeSaver(file, getData) {
  let timer = null;
  const write = async () => {
    try { await fsp.writeFile(file + '.tmp', JSON.stringify(getData())); await fsp.rename(file + '.tmp', file); }
    catch (e) { warn(`save ${path.basename(file)} failed:`, e.message); }
  };
  return {
    schedule() { if (!timer) timer = setTimeout(() => { timer = null; write(); }, 1000); },
    flush() {
      if (timer) { clearTimeout(timer); timer = null; }
      try { fs.writeFileSync(file + '.tmp', JSON.stringify(getData())); fs.renameSync(file + '.tmp', file); } catch {}
    },
  };
}
const readJsonFile = (file) => { try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return null; } };

// ---------------------------------------------------------------- device secrets
const MAX_DEVICES = 2000;
const KEY_RE = /^[0-9a-f]{64}$/i;
/** clientId -> {h: sha256(deviceKey) hex, ts} */
const devices = new Map();
for (const [id, d] of Object.entries(readJsonFile(DEVICES_FILE)?.devices || {})) {
  if (d && typeof d.h === 'string' && /^[0-9a-f]{64}$/.test(d.h)) devices.set(id, { h: d.h, ts: Number(d.ts) || 0 });
}
const devicesSaver = makeSaver(DEVICES_FILE, () => ({ version: 1, devices: Object.fromEntries(devices) }));
const hashKey = (k) => crypto.createHash('sha256').update(String(k).toLowerCase()).digest('hex');
const sameHash = (a, b) => crypto.timingSafeEqual(Buffer.from(a, 'hex'), Buffer.from(b, 'hex'));

// clientId публичен (виден в members/msg). Уже засвеченный id без привязки занять нельзя —
// иначе чужой участник мог бы привязать его первым; владелец получит bad_device и новый id.
function seenClientId(clientId) {
  if (pushSubs[clientId]) return true;
  for (const room of rooms.values()) {
    if (room.known.some((k) => k.clientId === clientId)) return true;
    if (room.messages.some((m) => m.clientId === clientId)) return true;
  }
  return false;
}

/** Вход по WS: true — можно (в т.ч. без ключа), false — ключ не совпал. Первый ключ привязывается. */
function bindDevice(clientId, key) {
  if (key === undefined || key === null || key === '') return true;
  if (typeof key !== 'string' || !KEY_RE.test(key)) return false;
  const h = hashKey(key);
  const d = devices.get(clientId);
  if (d) {
    if (!sameHash(d.h, h)) return false;
    d.ts = Date.now();
  } else {
    if (seenClientId(clientId)) return false;
    devices.set(clientId, { h, ts: Date.now() });
    if (devices.size > MAX_DEVICES) {
      const old = [...devices.entries()].sort((x, y) => x[1].ts - y[1].ts).slice(0, devices.size - MAX_DEVICES);
      for (const [id] of old) devices.delete(id);
    }
  }
  devicesSaver.schedule();
  return true;
}
/** HTTP: ключ обязан быть привязан и совпасть. */
function deviceOk(clientId, key) {
  if (typeof key !== 'string' || !KEY_RE.test(key)) return false;
  const d = devices.get(clientId);
  return !!d && sameHash(d.h, hashKey(key));
}

// ---------------------------------------------------------------- telegram (приём видео в комнату)
const TG_GAP_MS = 1100;
const TG_MAX_MB = 2000;
const TG_VIDEO_EXT = new Set(['mp4', 'mkv', 'mov', 'avi', 'webm', 'm4v', 'ts', '3gp']);
const tgSaved = readJsonFile(TG_FILE) || {};
let tgOffset = Number.isInteger(tgSaved.offset) ? tgSaved.offset : 0;
/** chatId -> {room, name}; старые `links` (уведомления) игнорируются */
const tgChats = new Map();
for (const [id, c] of Object.entries(tgSaved.chats || {})) {
  if (Number.isSafeInteger(Number(id)) && c && typeof c.room === 'string') tgChats.set(Number(id), { room: c.room, name: cleanStr(c.name, 40, 'Кто-то') });
}
const tgSaver = makeSaver(TG_FILE, () => ({ version: 2, offset: tgOffset, chats: Object.fromEntries(tgChats) }));
let tgBot = null; // username
const tgTokens = new Map(); // token -> {room, name, exp}
const tgAbort = new AbortController();
const sleep = (ms) => new Promise((r) => {
  const onAbort = () => { clearTimeout(t); r(); };
  const t = setTimeout(() => { tgAbort.signal.removeEventListener('abort', onAbort); r(); }, ms);
  tgAbort.signal.addEventListener('abort', onAbort, { once: true });
});

async function tgCall(method, body, timeoutMs = 20000) {
  const r = await fetch(`${TG_API_BASE}/bot${TG_TOKEN}/${method}`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.any([tgAbort.signal, AbortSignal.timeout(timeoutMs)]),
  });
  let j;
  try { j = await r.json(); } catch { throw new Error(`telegram ${method}: HTTP ${r.status}`); }
  return j;
}

function tgUnlinkChat(chatId) {
  if (tgChats.delete(chatId)) tgSaver.schedule();
}

// очередь на чат: сообщения не чаще раза в TG_GAP_MS. Возвращает Promise<message_id|null>
const tgQueues = new Map(); // chatId -> {q, running}
function tgSend(chatId, payload) {
  return new Promise((resolve) => {
    let st = tgQueues.get(chatId);
    if (!st) { st = { q: [], running: false }; tgQueues.set(chatId, st); }
    st.q.push({ payload: { chat_id: chatId, disable_web_page_preview: true, ...payload }, resolve });
    if (st.q.length > 20) st.q.shift().resolve(null);
    if (!st.running) tgDrain(chatId, st);
  });
}
async function tgDrain(chatId, st) {
  st.running = true;
  try {
    while (st.q.length && !tgAbort.signal.aborted) {
      const it = st.q.shift();
      it.resolve(await tgSendOne(chatId, it.payload));
      await sleep(TG_GAP_MS);
    }
  } finally {
    st.running = false;
    for (const it of st.q.splice(0)) it.resolve(null);
    tgQueues.delete(chatId);
  }
}
async function tgSendOne(chatId, payload) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await tgCall('sendMessage', payload);
      if (r.ok) return r.result?.message_id ?? null;
      if (r.error_code === 429 && attempt === 0) { await sleep(Math.min(Math.max(Number(r.parameters?.retry_after) || 1, 1), 60) * 1000); continue; }
      if (r.error_code === 403) { tgUnlinkChat(chatId); log('telegram: chat blocked, unlinked'); return null; }
      warn(`telegram sendMessage failed (${r.error_code || '?'})`);
      return null;
    } catch (e) { warn('telegram send error:', e.message); return null; }
  }
  return null;
}
async function tgEdit(chatId, messageId, text) {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      const r = await tgCall('editMessageText', { chat_id: chatId, message_id: messageId, text });
      if (r.ok || /not modified/i.test(r.description || '')) return;
      if (r.error_code === 429 && attempt === 0) { await sleep(Math.min(Math.max(Number(r.parameters?.retry_after) || 1, 1), 60) * 1000); continue; }
      warn(`telegram editMessageText failed (${r.error_code || '?'})`);
      return;
    } catch (e) { warn('telegram edit error:', e.message); return; }
  }
}
/** Статус-сообщение: обычные обновления не чаще раза в 3 с, финальные (force) — всегда, по порядку. */
function tgStatus(chatId, text) {
  let msgId = null, last = text, lastAt = Date.now(), chain = Promise.resolve();
  const idP = tgSend(chatId, { text }).then((id) => { msgId = id; });
  return {
    update(t, force = false) {
      if (t === last || (!force && Date.now() - lastAt < 3000)) return;
      last = t; lastAt = Date.now();
      chain = chain.then(async () => { await idP; if (msgId) await tgEdit(chatId, msgId, t); });
    },
  };
}
/** Следим за записью загрузки и отражаем её в статус-сообщении. */
function tgWatch(entry, status) {
  const t0 = Date.now();
  const iv = setInterval(() => {
    if (tgAbort.signal.aborted || Date.now() - t0 > 6 * H) return clearInterval(iv);
    const pct = Math.round((entry.progress || 0) * 100);
    if (entry.status === 'ready') { clearInterval(iv); status.update(entry.queuePos ? `✅ Готово! Добавил в очередь (№${entry.queuePos}).` : '✅ Готово! Включил у вас в комнате.', true); }
    else if (entry.status === 'error') { clearInterval(iv); status.update(`❌ ${entry.error || 'Не удалось загрузить видео'}`, true); }
    else if (entry.status === 'processing') status.update(`⚙️ Обрабатываю… ${pct}%`);
    else status.update(`⏬ Скачиваю «${entry.title}»… ${pct}%`);
  }, 1000);
  iv.unref?.();
}

async function dirBytes(dirs) {
  let total = 0;
  const walk = async (d) => {
    let ents;
    try { ents = await fsp.readdir(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) {
      const p = path.join(d, e.name);
      if (e.isDirectory()) await walk(p);
      else if (e.isFile()) { try { total += (await fsp.stat(p)).size; } catch {} }
    }
  };
  for (const d of dirs) await walk(d);
  return total;
}

// скачивание файлов из Telegram — по одному
const tgFileQ = [];
let tgFileBusy = false;
async function tgPump() {
  if (tgFileBusy) return;
  tgFileBusy = true;
  try {
    while (tgFileQ.length && !tgAbort.signal.aborted) {
      const job = tgFileQ.shift();
      await tgRunFile(job).catch((e) => { warn('telegram job crashed:', e.message); job.status.update('❌ Не удалось скачать видео', true); });
    }
  } finally { tgFileBusy = false; }
}

async function tgRunFile(job) {
  const { status } = job;
  const fail = (m) => status.update(`❌ ${m}`, true);
  const room = rooms.get(job.room);
  if (!room) return fail('Комната больше не существует');
  const size = job.size || 0;
  await cleanup(size + pendingBytes()).catch((e) => warn('cleanup failed:', e.message));
  const used = (await listDir(MEDIA_DIR)).reduce((s, f) => s + f.size, 0);
  if (used + pendingBytes() + size > MEDIA_CAP) return fail('На сервере закончилось место для видео, попробуйте позже');
  try {
    if (!(await checkSpace(size || GB, 2))) return fail('На сервере не хватает места');
  } catch (e) { warn('statfs failed:', e.message); }

  const entry = newEntry(room, null, job.title, 'downloading', { by: { name: job.by }, via: 'telegram' });
  const id = entry.mediaId;
  status.update(`⏬ Скачиваю «${entry.title}»… 0%`, true);
  tgWatch(entry, status);
  log(`telegram ${id}: "${entry.title}" ${(size / 1048576).toFixed(1)} MB room=${room.code}`);

  const dirs = [TGAPI_DIR, TGAPI_TMP_DIR];
  const baseline = await dirBytes(dirs);
  let polling = false;
  const poll = setInterval(async () => {
    if (polling || !size) return;
    polling = true;
    try {
      const cur = await dirBytes(dirs);
      setUpload(room, entry, { progress: Math.min(Math.max((cur - baseline) / size, 0), 0.99) });
    } finally { polling = false; }
  }, 1000);
  let filePath = '';
  try {
    let r;
    try { r = await tgCall('getFile', { file_id: job.fileId }, 2 * H); } finally { clearInterval(poll); }
    if (!r.ok) {
      log(`telegram ${id} getFile failed: ${r.error_code} ${r.description}`);
      return failUpload(room, entry, 'Telegram не отдал файл');
    }
    filePath = path.resolve(String(r.result?.file_path || '/'));
    // переносим/удаляем только файлы из папок Bot API, что бы он ни вернул
    const inside = dirs.some((d) => filePath.startsWith(path.resolve(d) + path.sep));
    if (!inside || !fs.existsSync(filePath)) {
      filePath = '';
      return failUpload(room, entry, 'Telegram не отдал файл');
    }
    const part = path.join(TMP_DIR, `${id}.part`);
    try { await moveFile(filePath, part); }
    catch (e) { log(`telegram ${id} move failed: ${e.message}`); return failUpload(room, entry, 'Не удалось сохранить файл'); }
    filePath = '';
    setUpload(room, entry, { status: 'processing', progress: 0 });
    enqueue(() => processUpload(room, entry, part, null));
  } catch (e) {
    log(`telegram ${id} failed: ${e.message}`);
    failUpload(room, entry, 'Не удалось скачать видео из Telegram');
  } finally {
    if (filePath) fsp.rm(filePath, { force: true }).catch(() => {});
  }
}

const TG_HELP = 'Открой комнату во «Вместе» → «Видео» → «Прислать видео в Telegram»';
function videoOf(msg) {
  if (msg.video) return { fileId: msg.video.file_id, size: msg.video.file_size, name: msg.video.file_name };
  const d = msg.document;
  if (d) {
    const ext = path.extname(String(d.file_name || '')).slice(1).toLowerCase();
    if (String(d.mime_type || '').startsWith('video/') || TG_VIDEO_EXT.has(ext)) return { fileId: d.file_id, size: d.file_size, name: d.file_name };
  }
  return null;
}
function tgOnMessage(msg) {
  const chatId = msg?.chat?.id;
  if (!Number.isSafeInteger(chatId) || msg.chat.type !== 'private') return;
  const text = typeof msg.text === 'string' ? msg.text.trim() : '';
  const cmd = /^\/(start|stop)(?:@\w+)?(?:\s+(\S+))?/.exec(text);
  if (cmd?.[1] === 'stop') {
    tgUnlinkChat(chatId);
    return void tgSend(chatId, { text: 'Отвязал. Чтобы подключить снова: ' + TG_HELP });
  }
  if (cmd) {
    const now = Date.now();
    for (const [t, v] of tgTokens) if (v.exp < now) tgTokens.delete(t);
    const rec = cmd[2] && /^[\w-]{32}$/.test(cmd[2]) ? tgTokens.get(cmd[2]) : null;
    if (!rec) return void tgSend(chatId, { text: TG_HELP });
    tgTokens.delete(cmd[2]); // одноразовый
    if (!rooms.has(rec.room)) return void tgSend(chatId, { text: 'Эта комната уже не существует. ' + TG_HELP });
    tgChats.set(chatId, { room: rec.room, name: rec.name });
    tgSaver.schedule();
    log('telegram: chat linked');
    return void tgSend(chatId, { text: `Готово! Привязал к комнате ${rec.room}. Присылай сюда видео — файлом или обычным видео — или ссылку на видео, и оно включится у вас в комнате. /stop — отвязать.` });
  }
  const link = tgChats.get(chatId);
  if (!link) return void tgSend(chatId, { text: TG_HELP });
  const room = rooms.get(link.room);
  if (!room) { tgUnlinkChat(chatId); return void tgSend(chatId, { text: 'Эта комната уже не существует. ' + TG_HELP }); }
  const by = cleanStr(msg.from?.first_name, 40, link.name || 'Кто-то');

  const v = videoOf(msg);
  if (v) {
    if (Number(v.size) > TG_MAX_MB * 1048576) return void tgSend(chatId, { text: `Файл слишком большой (максимум ${TG_MAX_MB} МБ)` });
    const cap = typeof msg.caption === 'string' ? cleanStr(msg.caption, 120) : '';
    const title = v.name ? cleanTitle(v.name) : (cap || 'Видео из Telegram');
    if (tgFileQ.length >= 5) return void tgSend(chatId, { text: 'Слишком много видео в очереди, пришли позже' });
    const status = tgStatus(chatId, tgFileBusy ? 'В очереди, начну после текущего' : `⏬ Скачиваю «${title}»… 0%`);
    tgFileQ.push({ room: room.code, fileId: v.fileId, size: Number(v.size) || 0, title, by, status });
    tgPump();
    return;
  }
  const um = /https?:\/\/[^\s<>]+/i.exec(text);
  if (um) return void tgFetchUrl(chatId, room, um[0], by);
  tgSend(chatId, { text: msg.document ? 'Это не видео. Пришли видеофайл или ссылку на видео.' : 'Пришли видео — файлом или обычным видео — или ссылку на видео.' });
}

async function tgFetchUrl(chatId, room, urlStr, by) {
  let u;
  try { u = new URL(urlStr); } catch { return void tgSend(chatId, { text: BAD_URL }); }
  if (urlStr.length > 2048) return void tgSend(chatId, { text: BAD_URL });
  const r = await startFetch(room, null, u, { by: { name: by }, via: 'telegram' });
  if (r.error) return void tgSend(chatId, { text: r.status === 429 ? 'Сервер уже скачивает другое видео, пришли позже' : `❌ ${r.error}` });
  const status = tgStatus(chatId, `⏬ Скачиваю «${r.entry.title}»… 0%`);
  tgWatch(r.entry, status);
}

let tgStarted = false;
async function tgLoop() {
  let backoff = 1000;
  while (!tgAbort.signal.aborted) {
    try {
      if (!tgBot) {
        const me = await tgCall('getMe');
        if (!me.ok) throw new Error(`getMe: ${me.error_code} ${me.description}`);
        tgBot = me.result.username;
        const dw = await tgCall('deleteWebhook');
        if (!dw.ok) warn('telegram deleteWebhook failed:', dw.description);
        log(`telegram bot @${tgBot} started`);
      }
      const r = await tgCall('getUpdates', { offset: tgOffset, timeout: 50, allowed_updates: ['message'] }, 65000);
      if (!r.ok) throw new Error(`getUpdates: ${r.error_code} ${r.description}`);
      backoff = 1000;
      for (const u of r.result || []) {
        if (Number.isInteger(u.update_id) && u.update_id >= tgOffset) tgOffset = u.update_id + 1;
        try { tgOnMessage(u.message); } catch (e) { warn('telegram update error:', e.message); }
      }
      if (r.result?.length) tgSaver.schedule();
    } catch (e) {
      if (tgAbort.signal.aborted) break;
      warn(`telegram: ${e.message} (retry in ${backoff / 1000}s)`);
      await sleep(backoff);
      backoff = Math.min(backoff * 2, 60000);
    }
  }
}
function tgStart() {
  if (!TG_TOKEN || tgStarted) return;
  tgStarted = true;
  tgLoop().catch((e) => warn('telegram loop crashed:', e.message));
}

async function handleTg(req, res, p) {
  if (p === '/api/tg/info') return sendJson(res, 200, { enabled: !!TG_TOKEN, bot: TG_TOKEN ? tgBot : null });
  // /api/tg/room-link
  let b;
  try { b = await readJson(req, 4096); } catch (e) { return bail(res, e.code === 'TIMEOUT' ? 408 : 400, 'bad_request'); }
  const clientId = cleanClientId(b?.clientId);
  if (!clientId) return sendJson(res, 400, { error: 'bad_request' });
  if (!deviceOk(clientId, b.deviceKey)) return sendJson(res, 403, { error: 'bad_device' });
  if (!TG_TOKEN || !tgBot) return sendJson(res, 503, { error: 'tg_disabled' });
  const room = rooms.get(String(b.room || '').trim().toLowerCase());
  if (!room) return sendJson(res, 404, { error: 'room_not_found' });
  const now = Date.now();
  for (const [t, v] of tgTokens) if (v.exp < now) tgTokens.delete(t);
  if (tgTokens.size >= 1000) return sendJson(res, 429, { error: 'too_many' });
  const token = crypto.randomBytes(24).toString('base64url');
  const name = room.known.find((k) => k.clientId === clientId)?.name || 'Кто-то';
  tgTokens.set(token, { room: room.code, name, exp: now + 15 * 60 * 1000 });
  sendJson(res, 200, { url: `https://t.me/${tgBot}?start=${token}`, bot: tgBot });
}

// ---------------------------------------------------------------- /open/r/<code> (мост Telegram → приложение)
function handleOpen(req, res, code) {
  const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark"><title>Вместе</title>
<style>
html,body{margin:0;background:#120b1f;color:#fff;font:16px/1.45 -apple-system,system-ui,sans-serif}
main{min-height:100vh;box-sizing:border-box;padding:24px 20px;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:16px}
h1{margin:0;font-size:28px}
.btn{display:block;width:100%;max-width:340px;box-sizing:border-box;padding:16px 20px;border-radius:14px;background:#ff6b8b;color:#fff;font-size:18px;font-weight:600;text-decoration:none}
.alt{color:#ffb3c4;font-size:16px}
.hint{max-width:340px;color:#b9aecf;font-size:14px;margin-top:8px}
</style></head><body><main>
<h1>Вместе</h1>
<a class="btn" href="vmeste://r/${code}">Открыть в приложении</a>
<a class="alt" href="/r/${code}">Открыть в браузере</a>
<p class="hint">Если из Telegram не открывается — нажми ⋯ → «Открыть в Safari» или включи в настройках Telegram открытие ссылок во внешнем браузере</p>
</main>
<script>try{location.href='vmeste://r/${code}'}catch(e){}</script>
</body></html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}

// ---------------------------------------------------------------- SideStore source (из GitHub Releases)
const IPA_RE = /^Vmeste-(\d+\.\d+\.\d+)-(\d+)\.ipa$/;
let ssVersions = [];
let ssApks = []; // из релизов GitHub, новые первыми
let ssEtag = null;
{
  const c = readJsonFile(SIDESTORE_CACHE_FILE);
  if (c && Array.isArray(c.versions)) { ssVersions = c.versions; ssEtag = typeof c.etag === 'string' ? c.etag : null; }
  if (c && Array.isArray(c.apks)) ssApks = c.apks; else ssEtag = null; // старый кэш без APK — перечитать релизы
}
const ssSaver = makeSaver(SIDESTORE_CACHE_FILE, () => ({ version: 2, etag: ssEtag, versions: ssVersions, apks: ssApks }));
const cmpVer = (a, b) => {
  const x = a.version.split('.').map(Number), y = b.version.split('.').map(Number);
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return y[i] - x[i];
  return Number(b.buildVersion) - Number(a.buildVersion);
};
function parseReleases(list) {
  const out = [], seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.draft || r.prerelease) continue;
    for (const a of r.assets || []) {
      const m = IPA_RE.exec(String(a?.name || ''));
      if (!m || typeof a.browser_download_url !== 'string') continue;
      const key = `${m[1]}-${m[2]}`;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push({
        version: m[1],
        buildVersion: m[2],
        date: r.published_at || null,
        downloadURL: a.browser_download_url,
        size: Number(a.size) || 0,
        minOSVersion: '15.0',
        localizedDescription: String(r.body || '').trim().slice(0, 500),
      });
      break;
    }
  }
  return out.sort(cmpVer);
}
const APK_RE = /^Vmeste-(\d+\.\d+\.\d+)-(\d+)\.apk$/;
function parseApks(list) {
  const out = [], seen = new Set();
  for (const r of Array.isArray(list) ? list : []) {
    if (!r || r.draft || r.prerelease) continue;
    for (const a of r.assets || []) {
      const m = APK_RE.exec(String(a?.name || ''));
      if (!m || typeof a.browser_download_url !== 'string' || !(Number(a.size) > 0)) continue;
      if (seen.has(a.name)) continue;
      seen.add(a.name);
      out.push({ name: a.name, version: m[1], buildVersion: m[2], date: r.published_at || null, size: Number(a.size), notes: String(r.body || '').trim().slice(0, 500), downloadURL: a.browser_download_url });
    }
  }
  return out.sort(cmpVer);
}

// ---- зеркала APK/IPA: DATA_DIR/apk, DATA_DIR/ipa; отдаём только полностью скачанные и проверенные по размеру
const MIRROR_MAX = 200 * 1024 * 1024;
function makeMirror(label, dir, re, wanted) {
  const latestFile = path.join(dir, 'latest.json');
  /** files: [{name, version, buildVersion, date, size, notes}], новые первыми */
  const mir = { files: [], busy: false, re, dir };
  const c = readJsonFile(latestFile);
  for (const x of Array.isArray(c?.files) ? c.files : []) {
    if (!x || !re.test(String(x.name))) continue;
    try { if (fs.statSync(path.join(dir, x.name)).size === x.size) mir.files.push(x); } catch {}
  }
  mir.files.sort(cmpVer);
  for (const n of fs.readdirSync(dir)) if (n.endsWith('.part')) fs.rmSync(path.join(dir, n), { force: true });
  mir.run = async () => {
    const want = wanted();
    if (mir.busy || !want || !(want.size > 0) || want.size > MIRROR_MAX || mir.files.some((x) => x.name === want.name)) return;
    if (mir.files[0] && cmpVer(mir.files[0], want) < 0) return; // зеркало уже новее
    mir.busy = true;
    const dest = path.join(dir, want.name), part = dest + '.part';
    try {
      log(`${label}: mirroring ${want.name}`);
      const r = await fetch(want.downloadURL, { redirect: 'follow', headers: { 'User-Agent': 'vmeste-server' }, signal: AbortSignal.timeout(10 * 60 * 1000) });
      if (!r.ok || !r.body) throw new Error(`HTTP ${r.status}`);
      let got = 0;
      const counter = new Transform({
        transform(chunk, _e, cb) { got += chunk.length; cb(got > want.size || got > MIRROR_MAX ? new Error('too big') : null, chunk); },
      });
      await pipeline(Readable.fromWeb(r.body), counter, fs.createWriteStream(part));
      if (got !== want.size) throw new Error(`size mismatch ${got} != ${want.size}`);
      await fsp.rename(part, dest);
      const { downloadURL, ...meta } = want;
      mir.files = [meta, ...mir.files.filter((x) => x.name !== want.name)].sort(cmpVer);
      const drop = mir.files.splice(2);
      await fsp.writeFile(latestFile + '.tmp', JSON.stringify({ version: 1, files: mir.files }));
      await fsp.rename(latestFile + '.tmp', latestFile);
      for (const x of drop) await fsp.rm(path.join(dir, x.name), { force: true });
      log(`${label}: mirrored ${want.name} (${(got / 1048576).toFixed(1)} MB)`);
    } catch (e) {
      fsp.rm(part, { force: true }).catch(() => {});
      warn(`${label} mirror failed:`, e.message);
    } finally { mir.busy = false; }
  };
  return mir;
}
const ipaName = (v) => `Vmeste-${v.version}-${v.buildVersion}.ipa`;
const apkMirror = makeMirror('apk', APK_DIR, APK_RE, () => ssApks[0]);
const ipaMirror = makeMirror('ipa', IPA_DIR, IPA_RE, () => {
  const v = ssVersions[0];
  return v && { name: ipaName(v), version: v.version, buildVersion: v.buildVersion, date: v.date, size: v.size, notes: v.localizedDescription, downloadURL: v.downloadURL };
});
// URL для SideStore/приложения: наше зеркало, если файл уже скачан, иначе GitHub
const iosUrl = (v) => (ipaMirror.files.some((x) => x.name === ipaName(v)) ? `${PUBLIC_URL}/dl/ios/${ipaName(v)}` : v.downloadURL);

let ssWarnedAt = 0;
async function refreshSidestore() {
  try {
    const headers = { Accept: 'application/vnd.github+json', 'User-Agent': 'vmeste-server' };
    if (ssEtag && (ssVersions.length || ssApks.length)) headers['If-None-Match'] = ssEtag;
    const r = await fetch(`${GITHUB_API_BASE}/repos/${GITHUB_REPO}/releases?per_page=30`, { headers, signal: AbortSignal.timeout(20000) });
    if (r.status !== 304) {
      if (!r.ok) throw new Error(`HTTP ${r.status}`);
      const list = await r.json();
      const versions = parseReleases(list);
      ssVersions = versions;
      ssApks = parseApks(list);
      ssEtag = r.headers.get('etag') || null;
      ssSaver.schedule();
      log(`sidestore: ${versions.length} ios, ${ssApks.length} apk version(s)`);
    }
  } catch (e) {
    if (Date.now() - ssWarnedAt > 3600 * 1000) { ssWarnedAt = Date.now(); warn('sidestore refresh failed:', e.message); }
    // разовый сбой сети не должен задерживать релиз на 10 минут
    setTimeout(() => refreshSidestore().catch(() => {}), 60 * 1000).unref?.();
  }
  await Promise.all([ipaMirror.run(), apkMirror.run()]);
}
const ssTimer = setInterval(refreshSidestore, 10 * 60 * 1000);
ssTimer.unref();

// ---- /api/app/android, /dl/android/*, /android
const fmtMb = (n) => (n / 1048576).toFixed(1).replace('.', ',') + ' МБ';
function androidInfo() {
  const v = apkMirror.files[0];
  return v ? { version: v.version, build: Number(v.buildVersion), size: v.size, date: v.date, notes: v.notes, url: `${PUBLIC_URL}/dl/android/${v.name}` } : { version: null };
}
async function handleDl(req, res, mir, urlDir, name, latestName) {
  if (name === latestName) {
    const v = mir.files[0];
    if (!v) { res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' }); return res.end('Not found'); }
    res.writeHead(302, { Location: `/dl/${urlDir}/${v.name}`, 'Cache-Control': 'no-cache' });
    return res.end();
  }
  if (mir.re.test(name) && mir.files.some((x) => x.name === name) &&
    await serveFile(req, res, path.join(mir.dir, name), { cache: 'public, max-age=86400', headers: { 'Content-Disposition': `attachment; filename="${name}"` } })) return;
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('Not found');
}
function handleAndroidPage(req, res) {
  const v = apkMirror.files[0];
  const main = v ? `<h1>Вместе для Android</h1>
<p class="ver">Версия ${v.version} · ${fmtMb(v.size)}</p>
<a class="btn" href="/dl/android/latest.apk">Скачать APK</a>
<ol><li>Скачай файл</li><li>Открой его</li><li>Разреши установку из этого источника</li><li>Нажми «Установить»</li></ol>
<p class="hint">Обновления потом приходят прямо в приложении</p>` : `<h1>Вместе для Android</h1><p class="ver">Скоро будет</p>`;
  const html = `<!doctype html>
<html lang="ru"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">
<meta name="color-scheme" content="dark"><title>Вместе для Android</title>
<style>
html,body{margin:0;background:#120b1f;color:#fff;font:16px/1.45 system-ui,sans-serif}
main{min-height:100vh;box-sizing:border-box;padding:24px 20px;display:flex;flex-direction:column;justify-content:center;align-items:center;text-align:center;gap:14px}
h1{margin:0;font-size:26px}
.ver{margin:0;color:#b9aecf}
.btn{display:block;width:100%;max-width:340px;box-sizing:border-box;padding:16px 20px;border-radius:14px;background:#ff6b8b;color:#fff;font-size:18px;font-weight:600;text-decoration:none}
ol{max-width:340px;text-align:left;margin:4px 0;padding-left:22px;color:#e6dff5}
.hint{max-width:340px;color:#b9aecf;font-size:14px;margin:0}
</style></head><body><main>
${main}
</main></body></html>`;
  res.writeHead(200, {
    'Content-Type': 'text/html; charset=utf-8',
    'Content-Length': Buffer.byteLength(html),
    'Cache-Control': 'no-store',
    'Content-Security-Policy': "default-src 'none'; style-src 'unsafe-inline'",
    'X-Content-Type-Options': 'nosniff',
  });
  res.end(req.method === 'HEAD' ? undefined : html);
}

function sidestoreSource() {
  const iconURL = `${PUBLIC_URL}/icons/icon-512.png`;
  return {
    name: 'Вместе',
    identifier: 'bond.tps20.vmeste.source',
    subtitle: 'Смотрим видео вместе',
    iconURL,
    website: PUBLIC_URL,
    tintColor: '#ff6b8b',
    apps: [{
      name: 'Вместе',
      bundleIdentifier: 'bond.tps20.vmeste',
      developerName: 'Вместе',
      subtitle: 'Совместный просмотр и чат',
      localizedDescription: 'Смотрите видео вместе с близкими: синхронный плеер, чат, реакции и уведомления в Telegram. Видео можно загрузить с телефона или скачать по ссылке.',
      iconURL,
      tintColor: '#ff6b8b',
      category: 'entertainment',
      appPermissions: {
        entitlements: [],
        privacy: {
          NSCameraUsageDescription: 'Чтобы снять видео и загрузить его для совместного просмотра',
          NSMicrophoneUsageDescription: 'Чтобы записать звук при съёмке видео для совместного просмотра',
          NSPhotoLibraryUsageDescription: 'Чтобы выбрать видео из галереи и загрузить его для совместного просмотра',
        },
      },
      versions: ssVersions.map((v) => ({ ...v, downloadURL: iosUrl(v) })),
    }],
    news: [],
  };
}
function sendPublicJson(req, res, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(200, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'public, max-age=300',
  });
  res.end(req.method === 'HEAD' ? undefined : body);
}

// ---------------------------------------------------------------- ws handlers
const wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024, perMessageDeflate: false });

wss.on('connection', (ws) => {
  ws.isAlive = true;
  ws.ctx = null;
  ws.bucket = { tokens: 10, last: Date.now() };
  ws.on('pong', () => { ws.isAlive = true; });
  ws.on('error', () => {});
  ws.on('message', (data, isBinary) => {
    ws.isAlive = true;
    if (isBinary) return;
    let m;
    try { m = JSON.parse(data.toString()); } catch { return; }
    if (!m || typeof m !== 'object' || typeof m.t !== 'string') return;
    try { onMessage(ws, m); } catch (e) { warn('ws handler error:', e.stack || e.message); }
  });
  ws.on('close', () => onClose(ws));
});

function allow(ws) {
  const b = ws.bucket, now = Date.now();
  b.tokens = Math.min(10, b.tokens + ((now - b.last) / 1000) * 10);
  b.last = now;
  if (b.tokens < 1) return false;
  b.tokens -= 1;
  return true;
}

function onMessage(ws, m) {
  if (m.t === 'ping') {
    send(ws, { t: 'pong', c: m.c, s: Date.now() });
    return;
  }
  if (m.t === 'join') return onJoin(ws, m);
  const ctx = ws.ctx;
  if (!ctx) return;
  const { room, member } = ctx;

  switch (m.t) {
    case 'chat': {
      if (!allow(ws)) return;
      const text = typeof m.text === 'string' ? m.text.replace(/\u0000/g, '').trim().slice(0, 2000) : '';
      if (!text) return;
      let replyTo = null;
      if (typeof m.replyTo === 'string') {
        const orig = room.messages.find((x) => x.id === m.replyTo);
        if (orig) replyTo = { id: orig.id, name: orig.name || '', text: String(orig.text).slice(0, 140) };
      }
      pushMessage(room, {
        id: rid(), kind: 'user', clientId: member.clientId, name: member.name, color: member.color, text, ts: Date.now(), replyTo, reactions: {},
      });
      notify(room, room.known.map((k) => k.clientId).filter((c) => c !== member.clientId), {
        title: member.name, body: (replyTo ? '↩︎ ' : '') + text.slice(0, 180), tag: 'chat-' + room.code,
      });
      return;
    }
    case 'presence': {
      ctx.visible = m.visible !== false;
      return;
    }
    case 'react': {
      if (!allow(ws)) return;
      if (typeof m.msgId !== 'string' || typeof m.emoji !== 'string') return;
      const emoji = m.emoji.trim();
      if (!emoji || [...emoji].length > 16 || emoji === '__proto__') return;
      const msg = room.messages.find((x) => x.id === m.msgId);
      if (!msg) return;
      const r = msg.reactions;
      const list = Object.hasOwn(r, emoji) ? r[emoji] : null;
      let added = false;
      if (list) {
        const i = list.indexOf(member.clientId);
        if (i >= 0) list.splice(i, 1); else { list.push(member.clientId); added = true; }
        if (!list.length) delete r[emoji];
      } else {
        if (Object.keys(r).length >= 12) return;
        r[emoji] = [member.clientId];
        added = true;
      }
      touch(room);
      broadcast(room, { t: 'msgReact', msgId: msg.id, reactions: r });
      if (added && msg.clientId && msg.clientId !== member.clientId) {
        notify(room, [msg.clientId], { title: member.name, body: `${emoji} на «${cut(msg.text, 60)}»`, tag: 'react-' + room.code });
      }
      return;
    }
    case 'clear': {
      // убрать видео; reason:'ended' — авто после конца, только если это всё ещё то же видео
      if (!room.state.source || !allow(ws)) return;
      if (m.reason === 'ended' && m.seq !== room.state.seq) return;
      if (m.reason === 'ended') {
        const next = room.queue.shift();
        if (next) { broadcastQueue(room); setSource(room, next.source, null); }
        else setSource(room, null, null);
      } else setSource(room, null, ctx);
      return;
    }
    case 'source': {
      const source = cleanSource(m.source);
      if (!source) return;
      setSource(room, source, ctx);
      return;
    }
    case 'queue': {
      if (!allow(ws)) return;
      return onQueueOp(room, ctx, m);
    }
    case 'next': {
      if (!allow(ws)) return;
      const next = room.queue.shift();
      if (next) { broadcastQueue(room); setSource(room, next.source, ctx); }
      else if (room.state.source) setSource(room, null, ctx);
      return;
    }
    case 'control': {
      if (!room.state.source) return;
      if (!allow(ws)) {
        send(ws, { t: 'state', state: room.state, action: 'reject', by: null });
        return;
      }
      const action = m.action;
      if (action !== 'play' && action !== 'pause' && action !== 'seek') {
        send(ws, { t: 'state', state: room.state, action: 'reject', by: null });
        return;
      }
      if (m.seq !== room.state.seq) {
        send(ws, { t: 'state', state: room.state, action: 'reject', by: null });
        return;
      }
      let position = Number(m.position);
      if (!Number.isFinite(position)) {
        send(ws, { t: 'state', state: room.state, action: 'reject', by: null });
        return;
      }
      position = Math.min(Math.max(position, 0), 1e7);
      const st = room.state;
      let playing = typeof m.playing === 'boolean' ? m.playing : (action === 'play' ? true : action === 'pause' ? false : st.playing);
      st.position = position;
      st.playing = playing;
      st.updatedAt = Date.now();
      st.seq++;
      touch(room);
      broadcast(room, { t: 'state', state: st, action, by: { id: ctx.id, name: member.name } });
      return;
    }
    case 'reaction': {
      if (!allow(ws)) return;
      const emoji = typeof m.emoji === 'string' ? [...m.emoji].slice(0, 8).join('').trim() : '';
      if (!emoji) return;
      broadcast(room, { t: 'reaction', from: { id: ctx.id, name: member.name, color: member.color }, emoji });
      return;
    }
    case 'ring': {
      // «позвать» — звонок у всех в комнате, включая нажавшего; не чаще раза в 3 с
      const now = Date.now();
      if (now - (ws.lastRing || 0) < 3000) return;
      ws.lastRing = now;
      broadcast(room, { t: 'ring', from: { id: ctx.id, name: member.name, color: member.color } });
      return;
    }
    case 'profile': {
      member.name = cleanStr(m.name, 40, member.name);
      member.color = cleanColor(m.color);
      broadcastMembers(room);
      return;
    }
  }
}

function cleanSource(s) {
  if (!s || typeof s !== 'object') return null;
  if (s.kind === 'youtube') {
    if (typeof s.videoId !== 'string' || !/^[\w-]{5,32}$/.test(s.videoId)) return null;
    return { kind: 'youtube', videoId: s.videoId, title: cleanStr(s.title, 200) };
  }
  if (s.kind === 'url') {
    if (typeof s.url !== 'string' || s.url.length > 2048) return null;
    let u; try { u = new URL(s.url); } catch { return null; }
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return { kind: 'url', url: s.url, title: cleanStr(s.title, 200) };
  }
  return null;
}

// ---- очередь видео
function broadcastQueue(room) {
  touch(room);
  broadcast(room, { t: 'queue', queue: room.queue });
}
/** кладёт в очередь (в конец или в начало); возвращает элемент или null, если очередь полна */
function enqueueSource(room, source, byName, front = false) {
  if (room.queue.length >= MAX_QUEUE) return null;
  const item = { id: crypto.randomBytes(6).toString('hex'), source, by: { name: byName }, at: Date.now() };
  if (front) room.queue.unshift(item); else room.queue.push(item);
  return item;
}
function onQueueOp(room, ctx, m) {
  const by = ctx.member.name;
  switch (m.op) {
    case 'add':
    case 'addMany': {
      const raw = m.op === 'add' ? [m.source] : (Array.isArray(m.sources) ? m.sources.slice(0, MAX_QUEUE) : []);
      let changed = false, playFirst = null;
      for (const r of raw) {
        const source = cleanSource(r);
        if (!source) continue;
        if (!room.state.source && !playFirst) { playFirst = source; continue; }
        if (enqueueSource(room, source, by, m.op === 'add' && m.front === true)) changed = true;
      }
      if (changed) broadcastQueue(room);
      if (playFirst) setSource(room, playFirst, ctx);
      return;
    }
    case 'remove': {
      const i = room.queue.findIndex((x) => x.id === m.id);
      if (i < 0) return;
      room.queue.splice(i, 1);
      return broadcastQueue(room);
    }
    case 'move': {
      const i = room.queue.findIndex((x) => x.id === m.id);
      const to = Number(m.to);
      if (i < 0 || !Number.isFinite(to)) return;
      const [it] = room.queue.splice(i, 1);
      room.queue.splice(Math.min(Math.max(Math.trunc(to), 0), room.queue.length), 0, it);
      return broadcastQueue(room);
    }
    case 'play': {
      const i = room.queue.findIndex((x) => x.id === m.id);
      if (i < 0) return;
      const [it] = room.queue.splice(i, 1);
      broadcastQueue(room);
      return setSource(room, it.source, ctx);
    }
    case 'clearAll': {
      if (!room.queue.length) return;
      room.queue = [];
      return broadcastQueue(room);
    }
  }
}

function setSource(room, source, ctx) {
  const st = room.state;
  st.source = source;
  st.playing = false;
  st.position = 0;
  st.updatedAt = Date.now();
  st.seq++;
  touch(room);
  if (ctx && source) {
    notify(room, room.known.map((k) => k.clientId).filter((c) => c !== ctx.member.clientId), {
      title: ctx.member.name, body: `включил(а) видео: ${source.title || 'видео'}`, tag: 'video-' + room.code,
    });
  }
  broadcast(room, { t: 'state', state: st, action: 'source', by: ctx ? { id: ctx.id, name: ctx.member.name } : null });
}

function onJoin(ws, m) {
  if (ws.ctx) return;
  const code = typeof m.room === 'string' ? m.room.trim().toLowerCase() : '';
  const room = rooms.get(code);
  if (!room) return send(ws, { t: 'error', code: 'room_not_found', message: 'Комната не найдена' });
  const clientId = cleanClientId(m.clientId);
  if (!clientId) return send(ws, { t: 'error', code: 'bad_request', message: 'Нет clientId' });
  if (!bindDevice(clientId, m.deviceKey)) return send(ws, { t: 'error', code: 'bad_device', message: 'Это устройство не совпадает с сохранённым для этого clientId' });

  let quiet = false;
  // тот же clientId уже подключён — закрываем старый сокет
  for (const old of [...room.clients.values()]) {
    if (old.member.clientId === clientId) {
      room.clients.delete(old.id);
      old.replaced = true;
      old.ws.ctx = null;
      try { old.ws.close(4000, 'replaced'); } catch {}
      quiet = true;
    }
  }
  if (room.clients.size >= MAX_MEMBERS) return send(ws, { t: 'error', code: 'room_full', message: 'В комнате нет мест' });

  const pend = room.pendingLeave.get(clientId);
  if (pend) { clearTimeout(pend); room.pendingLeave.delete(clientId); quiet = true; }

  const id = rid();
  const member = {
    id, clientId,
    name: cleanStr(m.name, 40, 'Гость'),
    color: cleanColor(m.color),
  };
  const ctx = { id, ws, room, member, replaced: false, visible: true };
  const kn = room.known.find((k) => k.clientId === clientId);
  if (kn) kn.name = member.name; else { room.known.push({ clientId, name: member.name }); if (room.known.length > 20) room.known.shift(); }
  ws.ctx = ctx;
  room.clients.set(id, ctx);
  touch(room);

  send(ws, {
    t: 'welcome',
    you: id,
    build: BUILD_ID,
    serverTime: Date.now(),
    room: {
      code: room.code,
      state: room.state,
      messages: room.messages,
      members: membersOf(room),
      uploads: [...room.uploads.values()],
      queue: room.queue,
    },
  });
  broadcastMembers(room, id);
  if (!quiet) systemMsg(room, `${member.name} зашёл(ла)`);
  log(`join ${room.code} ${member.name} (${room.clients.size} online)`);
}

function onClose(ws) {
  const ctx = ws.ctx;
  if (!ctx || ctx.replaced) return;
  ws.ctx = null;
  const { room, member } = ctx;
  if (room.clients.get(ctx.id) === ctx) room.clients.delete(ctx.id);
  broadcastMembers(room);
  log(`leave ${room.code} ${member.name} (${room.clients.size} online)`);
  // сообщение «вышел(а)» откладываем: быстрый реконнект не должен спамить чат
  const prev = room.pendingLeave.get(member.clientId);
  if (prev) clearTimeout(prev);
  const timer = setTimeout(() => {
    room.pendingLeave.delete(member.clientId);
    if (rooms.get(room.code) === room) systemMsg(room, `${member.name} вышел(а)`);
  }, REJOIN_GRACE);
  timer.unref?.();
  room.pendingLeave.set(member.clientId, timer);
}

const heartbeat = setInterval(() => {
  for (const ws of wss.clients) {
    if (!ws.isAlive) { ws.terminate(); continue; }
    ws.isAlive = false;
    try { ws.ping(); } catch {}
  }
}, HEARTBEAT_MS);

// ---------------------------------------------------------------- cleanup
function referencedMedia() {
  const set = new Set();
  for (const r of rooms.values()) {
    const s = r.state.source;
    if (s?.kind === 'file' && s.mediaId) set.add(s.mediaId);
    for (const q of r.queue) if (q.source?.kind === 'file' && q.source.mediaId) set.add(q.source.mediaId);
  }
  return set;
}

async function listDir(dir) {
  const out = [];
  let names = [];
  try { names = await fsp.readdir(dir); } catch { return out; }
  for (const name of names) {
    try {
      const p = path.join(dir, name);
      const st = await fsp.stat(p);
      if (st.isFile()) out.push({ name, path: p, size: st.size, mtime: st.mtimeMs });
    } catch {}
  }
  return out;
}

async function cleanup(extraNeeded = 0) {
  const now = Date.now();
  const ref = referencedMedia();
  let files = await listDir(MEDIA_DIR);
  const kept = [];
  for (const f of files) {
    const id = f.name.replace(/\.mp4$/, '');
    const age = now - f.mtime;
    if ((!ref.has(id) && age > 6 * H) || age > 72 * H) await removeMedia(f);
    else kept.push(f);
  }
  for (const f of await listDir(TMP_DIR)) {
    if (now - f.mtime > 12 * H) fsp.rm(f.path, { force: true }).catch(() => {});
  }
  for (const [id, s] of sessions) {
    if (now - s.last > (s.done ? 1 : 12) * H) {
      sessions.delete(id);
      if (!s.done) {
        fsp.rm(path.join(TMP_DIR, `${id}.part`), { force: true }).catch(() => {});
        const room = rooms.get(s.roomCode);
        if (room) failUpload(room, s.entry, 'Загрузка прервана');
      }
    }
  }
  let used = kept.reduce((s, f) => s + f.size, 0);
  // не хватает по лимиту — выселяем самые старые файлы, на которые никто не смотрит
  if (extraNeeded && used + extraNeeded > MEDIA_CAP) {
    const evict = kept.filter((f) => !ref.has(f.name.replace(/\.mp4$/, ''))).sort((a, b) => a.mtime - b.mtime);
    for (const f of evict) {
      if (used + extraNeeded <= MEDIA_CAP) break;
      await removeMedia(f);
      used -= f.size;
    }
  }
  return used;
}

async function removeMedia(f) {
  await fsp.rm(f.path, { force: true }).catch(() => {});
  const id = f.name.replace(/\.mp4$/, '');
  for (const r of rooms.values()) r.uploads.delete(id);
  log(`cleanup: removed ${f.name}`);
}

function expireRooms() {
  const now = Date.now();
  for (const [code, r] of rooms) {
    if (r.clients.size === 0 && now - r.lastActive > ROOM_TTL) {
      for (const t of r.pendingLeave.values()) clearTimeout(t);
      rooms.delete(code);
      log(`room ${code} expired`);
      scheduleSave();
    }
  }
}

const cleanupTimer = setInterval(() => {
  expireRooms();
  cleanup().catch((e) => warn('cleanup failed:', e.message));
}, H);

// ---------------------------------------------------------------- upload pipeline
function bcastUpload(room, entry) {
  const msg = { t: 'upload', mediaId: entry.mediaId, title: entry.title, status: entry.status, progress: entry.progress, by: entry.by };
  if (entry.error) msg.error = entry.error;
  if (entry.via) msg.via = entry.via;
  broadcast(room, msg);
}
function setUpload(room, entry, patch) {
  Object.assign(entry, patch);
  if (entry.status !== 'error') delete entry.error;
  bcastUpload(room, entry);
  if (entry.status === 'ready' || entry.status === 'error') scheduleSave();
}
function failUpload(room, entry, error) {
  setUpload(room, entry, { status: 'error', error });
  if (entry.status === 'error') {
    const t = setTimeout(() => { room.uploads.delete(entry.mediaId); }, 10 * 60 * 1000);
    t.unref?.();
  }
}

function sendJson(res, code, obj, extra = {}) {
  const body = JSON.stringify(obj);
  res.writeHead(code, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...extra,
  });
  res.end(body);
}

// мгновенный ответ с закрытием соединения (для ранних отказов)
const bail = (res, code, error) => sendJson(res, code, { error }, { Connection: 'close' });

function readJson(req, max = 8192) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    const timer = setTimeout(() => { const e = new Error('body timeout'); e.code = 'TIMEOUT'; reject(e); req.destroy(); }, 15000);
    const done = (fn) => (v) => { clearTimeout(timer); fn(v); };
    resolve = done(resolve); reject = done(reject);
    req.on('data', (c) => {
      size += c.length;
      if (size > max) { reject(new Error('too big')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => { try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { reject(e); } });
    req.on('error', reject);
  });
}

/** сессии загрузок и скачиваний: mediaId -> {mediaId, roomCode, clientId, size, received, busy, kind, entry, last, done} */
const sessions = new Map();
const pendingBytes = () => {
  let n = 0;
  for (const s of sessions.values()) if (!s.done && s.kind === 'upload') n += s.size;
  return n;
};

async function checkSpace(size, factor) {
  const st = await fsp.statfs(DATA_DIR);
  return st.bavail * st.bsize >= factor * size + MIN_FREE_MARGIN;
}

function cleanTitle(rawName) {
  const base = path.basename(cleanStr(rawName, 255, 'Видео').replace(/\\/g, '/'));
  return cleanStr(base.replace(/\.[^.]{1,8}$/, ''), 200, 'Видео');
}

function newEntry(room, clientId, title, status, extra = {}) {
  const member = [...room.clients.values()].find((c) => c.member.clientId === clientId)?.member;
  const entry = { mediaId: crypto.randomBytes(16).toString('hex'), title, status, progress: 0, by: { name: member?.name || 'Гость' }, ...extra };
  room.uploads.set(entry.mediaId, entry);
  touch(room);
  bcastUpload(room, entry);
  return entry;
}

// POST /api/upload/init
async function handleUploadInit(req, res) {
  let b;
  try { b = await readJson(req); } catch (e) { return bail(res, e.code === 'TIMEOUT' ? 408 : 400, 'bad_request'); }
  const room = rooms.get(String(b?.room || '').trim().toLowerCase());
  if (!room) return sendJson(res, 404, { error: 'Комната не найдена' });
  const clientId = cleanClientId(b.clientId);
  const size = Number(b.size);
  if (!clientId || !Number.isInteger(size) || size <= 0) return sendJson(res, 400, { error: 'Некорректный запрос' });
  if (size > MAX_UPLOAD) return sendJson(res, 413, { error: `Файл слишком большой (максимум ${Math.round(MAX_UPLOAD / GB)} ГБ)` });
  await cleanup(size + pendingBytes()).catch((e) => warn('cleanup failed:', e.message));
  const used = (await listDir(MEDIA_DIR)).reduce((s, f) => s + f.size, 0);
  if (used + pendingBytes() + size > MEDIA_CAP) return sendJson(res, 413, { error: 'На сервере закончилось место для видео, попробуйте позже' });
  try {
    if (!(await checkSpace(size, 2))) return sendJson(res, 413, { error: 'На сервере не хватает места' });
  } catch (e) { warn('statfs failed:', e.message); }

  const entry = newEntry(room, clientId, cleanTitle(typeof b.name === 'string' ? b.name : ''), 'uploading');
  const id = entry.mediaId;
  await fsp.writeFile(path.join(TMP_DIR, `${id}.part`), '');
  sessions.set(id, { mediaId: id, roomCode: room.code, clientId, size, received: 0, busy: false, kind: 'upload', entry, last: Date.now(), done: false, lastBcast: 0 });
  log(`upload ${id} init: "${entry.title}" ${(size / 1048576).toFixed(1)} MB room=${room.code}`);
  sendJson(res, 200, { mediaId: id, received: 0, chunk: CHUNK });
}

// PUT /api/upload/<id>?offset=N
async function handleUploadChunk(req, res, id, url) {
  const s = sessions.get(id);
  if (!s || s.kind !== 'upload' || s.done) return bail(res, 404, 'not_found');
  const room = rooms.get(s.roomCode);
  const offset = Number(url.searchParams.get('offset'));
  const lenH = req.headers['content-length'];
  const len = lenH === undefined ? NaN : Number(lenH);
  if (!Number.isInteger(len)) return bail(res, 411, 'length_required');
  if (len > MAX_CHUNK) return bail(res, 413, 'chunk_too_large');
  if (len <= 0 || !Number.isInteger(offset) || offset < 0 || offset + len > s.size) return bail(res, 400, 'bad_range');
  if (offset !== s.received || s.busy) return sendJson(res, 409, { received: s.received }, { Connection: 'close' });

  s.busy = true;
  s.last = Date.now();
  const part = path.join(TMP_DIR, `${id}.part`);
  let got = 0;
  const counter = new Transform({
    transform(chunk, _enc, cb) {
      got += chunk.length;
      if (got > len) return cb(new Error('body larger than Content-Length'));
      const now = Date.now();
      if (room && now - s.lastBcast >= 1000) {
        s.lastBcast = now;
        setUpload(room, s.entry, { progress: Math.min((offset + got) / s.size, 0.999) });
      }
      cb(null, chunk);
    },
  });
  req.socket.setTimeout(120000, () => req.destroy(new Error('chunk stalled')));
  const chunkTimer = setTimeout(() => req.destroy(new Error('chunk timeout')), 120000);
  try {
    await pipeline(req, counter, fs.createWriteStream(part, { flags: 'r+', start: offset }));
    if (got !== len) throw new Error('aborted');
  } catch (e) {
    clearTimeout(chunkTimer);
    s.busy = false;
    log(`upload ${id} chunk @${offset} failed: ${e.message}`);
    if (!res.destroyed && !res.headersSent) sendJson(res, e.code === 'ENOSPC' ? 413 : 400, { error: 'chunk_failed', received: s.received }, { Connection: 'close' });
    return;
  }
  clearTimeout(chunkTimer);
  req.socket.setTimeout(0);
  s.received = offset + len;
  s.busy = false;
  s.last = Date.now();
  if (s.received < s.size) {
    if (room) setUpload(room, s.entry, { progress: Math.min(s.received / s.size, 0.999) });
    return sendJson(res, 200, { received: s.received });
  }
  // всё получено — в очередь на обработку
  s.done = true;
  if (room) setUpload(room, s.entry, { status: 'processing', progress: 0 });
  log(`upload ${id} received, queued`);
  sendJson(res, 200, { received: s.received });
  if (room) enqueue(() => processUpload(room, s.entry, part, s));
}

// GET /api/upload/<id>
function handleUploadStatus(res, id) {
  const s = sessions.get(id);
  if (!s) return sendJson(res, 404, { error: 'not_found' });
  sendJson(res, 200, { received: s.received, size: s.size, status: s.entry.status });
}

// ---- yt-dlp
let ytBusy = false;
const BAD_URL = 'Эта ссылка не поддерживается';
const blocked = new net.BlockList();
for (const [a, p] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 4], ['240.0.0.0', 4]]) blocked.addSubnet(a, p, 'ipv4');
for (const [a, p] of [['::', 128], ['::1', 128], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]]) blocked.addSubnet(a, p, 'ipv6');
function isBlockedIp(addr) {
  let a = addr.toLowerCase();
  const m4 = /^(?:::ffff:|::)(\d+\.\d+\.\d+\.\d+)$/.exec(a);
  const mh = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(a);
  if (m4) a = m4[1];
  else if (mh) { const x = parseInt(mh[1], 16), y = parseInt(mh[2], 16); a = `${x >> 8}.${x & 255}.${y >> 8}.${y & 255}`; }
  const fam = net.isIP(a);
  if (!fam) return true;
  return blocked.check(a, fam === 4 ? 'ipv4' : 'ipv6');
}
async function urlIsPublic(u) {
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return false;
  if (u.port !== '' || u.username || u.password) return false;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (!host || net.isIP(host) || /^[\d.]+$/.test(host) || host.includes(':')) return false;
  try {
    const addrs = await dns.lookup(host, { all: true });
    return addrs.length > 0 && !addrs.some((x) => isBlockedIp(x.address));
  } catch { return false; }
}

// общий путь для POST /api/fetch и ссылок из Telegram; {error, status} или {entry}
async function startFetch(room, clientId, u, extra = {}) {
  if (ytBusy) return { status: 429, error: 'Уже идёт другое скачивание, подождите' };
  ytBusy = true; // синхронно, до любых await
  let handedOff = false;
  try {
    if (!(await urlIsPublic(u))) return { status: 400, error: BAD_URL };
    await cleanup(GB).catch(() => {});
    try {
      if (!(await checkSpace(2 * GB, 2))) return { status: 413, error: 'На сервере не хватает места' };
    } catch (e) { warn('statfs failed:', e.message); }

    const entry = newEntry(room, clientId, u.hostname, 'downloading', extra);
    const id = entry.mediaId;
    const s = { mediaId: id, roomCode: room.code, clientId, size: 0, received: 0, busy: false, kind: 'fetch', entry, last: Date.now(), done: false, lastBcast: 0 };
    sessions.set(id, s);
    log(`fetch ${id}: ${u.href}`);
    handedOff = true;
    downloadWithYtdlp(room, s, u.href).catch((e) => warn('fetch crashed:', e.message)).finally(() => { ytBusy = false; });
    return { entry };
  } finally {
    if (!handedOff) ytBusy = false;
  }
}

async function handleFetch(req, res) {
  let b;
  try { b = await readJson(req); } catch (e) { return bail(res, e.code === 'TIMEOUT' ? 408 : 400, 'bad_request'); }
  const room = rooms.get(String(b?.room || '').trim().toLowerCase());
  if (!room) return sendJson(res, 404, { error: 'Комната не найдена' });
  const clientId = cleanClientId(b.clientId);
  let u;
  try { u = new URL(String(b.url || '')); } catch { return sendJson(res, 400, { error: BAD_URL }); }
  if (String(b.url).length > 2048 || !clientId) return sendJson(res, 400, { error: BAD_URL });
  const r = await startFetch(room, clientId, u);
  if (r.error) return sendJson(res, r.status, { error: r.error });
  sendJson(res, 200, { mediaId: r.entry.mediaId });
}

async function downloadWithYtdlp(room, s, url) {
  const id = s.mediaId, entry = s.entry;
  const args = [
    '--no-config', '--no-playlist', '--max-filesize', '2G', '--no-warnings', '--newline', '--progress', '--no-simulate',
    '-f', 'bv*[height<=1080][vcodec^=avc1]+ba[ext=m4a]/b[height<=1080][ext=mp4]/bv*[height<=1080]+ba/b[height<=1080]/b',
    '--merge-output-format', 'mp4',
    '--print', 'before_dl:VMTITLE %(title)s',
    '--print', 'after_move:VMFILE %(filepath)s',
    '-o', path.join(TMP_DIR, `${id}.%(ext)s`),
  ];
  if (YTDLP_COOKIES) args.push('--cookies', YTDLP_COOKIES);
  // YouTube требует JS-движок (EJS); например node:/opt/node24/bin/node
  if (process.env.YTDLP_JS_RUNTIME) args.push('--js-runtimes', process.env.YTDLP_JS_RUNTIME);
  args.push('--', url);
  let file = '', last = 0;
  try {
    await run(YTDLP_BIN, args, {
      timeoutMs: 2 * H,
      onStdoutLine: (line) => {
        let m;
        if (line.startsWith('VMTITLE ')) {
          const t = cleanStr(line.slice(8), 200);
          if (t) setUpload(room, entry, { title: t });
        } else if (line.startsWith('VMFILE ')) file = line.slice(7).trim();
        else if ((m = /\[download\]\s+([\d.]+)%/.exec(line))) {
          const now = Date.now();
          if (now - last >= 1000) { last = now; setUpload(room, entry, { progress: Math.min(Number(m[1]) / 100, 0.99) }); }
        }
      },
    });
  } catch (e) {
    const raw = String(e.message);
    log(`fetch ${id} failed: ${raw.slice(-300)}`);
    const reason = /larger than|max-filesize/i.test(raw) ? 'слишком большое'
      : /sign in|log ?in|cookies|not a bot|age.restrict|members/i.test(raw) ? 'нужен вход'
      : /unavailable|private|not available|removed|deleted|does not exist|404/i.test(raw) ? 'видео недоступно' : '';
    for (const f of await listDir(TMP_DIR)) if (f.name.startsWith(`${id}.`)) fsp.rm(f.path, { force: true }).catch(() => {});
    s.done = true;
    return failUpload(room, entry, reason ? `Не удалось скачать: ${reason}` : 'Не удалось скачать видео');
  }
  if (!file || path.dirname(path.resolve(file)) !== TMP_DIR || !fs.existsSync(file)) {
    file = path.join(TMP_DIR, `${id}.mp4`);
    if (!fs.existsSync(file)) {
      s.done = true;
      return failUpload(room, entry, 'Не удалось скачать видео');
    }
  }
  s.done = true;
  setUpload(room, entry, { status: 'processing', progress: 0 });
  enqueue(() => processUpload(room, entry, file, s));
}

// ---- ffmpeg queue (один процесс за раз)
let queueTail = Promise.resolve();
function enqueue(fn) {
  queueTail = queueTail.then(fn).catch((e) => warn('job failed:', e.stack || e.message));
}

const children = new Set();
function run(cmd, args, { onStdoutLine, timeoutMs } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: ['ignore', 'pipe', 'pipe'] });
    children.add(child);
    let out = '', err = '', buf = '';
    child.stdout.on('data', (d) => {
      if (onStdoutLine) {
        buf += d;
        let i;
        while ((i = buf.indexOf('\n')) >= 0) { onStdoutLine(buf.slice(0, i)); buf = buf.slice(i + 1); }
      } else if (out.length < 4 * 1024 * 1024) out += d;
    });
    child.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    const timer = timeoutMs ? setTimeout(() => child.kill('SIGKILL'), timeoutMs) : null;
    child.on('error', (e) => { clearTimeout(timer); children.delete(child); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      children.delete(child);
      code === 0 ? resolve(out) : reject(new Error(`${cmd} exit ${code}: ${err.slice(-600)}`));
    });
  });
}

const WHITELIST = ['-protocol_whitelist', 'file,pipe', '-format_whitelist', 'mov,mp4,m4a,3gp,3g2,mj2,matroska,webm,avi,mpegts,flv,asf,ogg'];
async function probe(file) {
  const out = await run('ffprobe', ['-v', 'error', ...WHITELIST, '-print_format', 'json', '-show_streams', '-show_format', file], { timeoutMs: 60000 });
  return JSON.parse(out);
}

const isDolbyVision = (v) =>
  /^dv(h1|he|av|a1)/i.test(v.codec_tag_string || '') ||
  (v.side_data_list || []).some((d) => /dovi|dolby/i.test(d.side_data_type || ''));

function plan(info) {
  const streams = info.streams || [];
  const v = streams.find((s) => s.codec_type === 'video' && !s.disposition?.attached_pic);
  if (!v) return null;
  const a = streams.find((s) => s.codec_type === 'audio');
  const pix = String(v.pix_fmt || '');
  const hevc = v.codec_name === 'hevc';
  const videoOk = hevc
    ? pix === 'yuv420p' && !isDolbyVision(v)
    : v.codec_name === 'h264' && !pix.includes('10') && !/422|444/.test(pix);
  const audioOk = !a || a.codec_name === 'aac' || a.codec_name === 'mp3';
  const duration = Number(info.format?.duration) || Number(v.duration) || 0;
  let mode;
  if (videoOk) mode = 'remux';
  else mode = 'transcode';
  return { mode, v, a, hevc, audioOk, duration };
}

async function processUpload(room, entry, part, session) {
  const id = entry.mediaId;
  const final = path.join(MEDIA_DIR, `${id}.mp4`);
  const out = path.join(TMP_DIR, `${id}.out.mp4`);
  const fail = (msg) => {
    fsp.rm(part, { force: true }).catch(() => {});
    fsp.rm(out, { force: true }).catch(() => {});
    if (session) session.last = Date.now();
    failUpload(room, entry, msg);
  };
  let p;
  try {
    p = plan(await probe(part));
  } catch (e) {
    log(`upload ${id} probe failed: ${e.message}`);
    return fail('Не удалось прочитать видео');
  }
  if (!p) return fail('Не удалось прочитать видео');
  log(`upload ${id}: ${p.v.codec_name}/${p.a?.codec_name || '-'} ${p.mode} ${p.duration.toFixed(1)}s`);

  try {
    {
      const args = ['-hide_banner', '-nostdin', '-y', ...WHITELIST, '-i', part, '-map', `0:${p.v.index}`];
      if (p.a) args.push('-map', `0:${p.a.index}`);
      args.push('-sn', '-dn', '-map_chapters', '-1');
      if (p.mode === 'remux') {
        args.push('-c:v', 'copy');
        if (p.hevc) args.push('-tag:v', 'hvc1');
        if (p.a) args.push(...(p.audioOk ? ['-c:a', 'copy'] : ['-c:a', 'aac', '-b:a', '160k', '-ac', '2']));
      } else {
        args.push('-vf', "scale=-2:'trunc(min(720,ih)/2)*2'", '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '23', '-pix_fmt', 'yuv420p');
        if (p.a) args.push('-c:a', 'aac', '-b:a', '160k', '-ac', '2');
        args.push('-threads', '2');
      }
      args.push('-movflags', '+faststart', '-f', 'mp4', '-progress', 'pipe:1', '-nostats', out);
      let last = 0;
      const onLine = (line) => {
        const m = /^out_time_(?:us|ms)=(\d+)/.exec(line);
        if (!m || !p.duration) return;
        const now = Date.now();
        if (now - last < 1000) return;
        last = now;
        setUpload(room, entry, { progress: Math.min(Number(m[1]) / 1e6 / p.duration, 0.99) });
      };
      const wrap = FFMPEG_WRAP.length ? FFMPEG_WRAP : ['nice', '-n', '15'];
      await run(wrap[0], [...wrap.slice(1), 'ffmpeg', ...args], { onStdoutLine: onLine });
      await moveFile(out, final);
      fsp.rm(part, { force: true }).catch(() => {});
    }
  } catch (e) {
    log(`upload ${id} ffmpeg failed: ${e.message}`);
    return fail('Не удалось обработать видео');
  }

  const source = { kind: 'file', url: `/media/${id}.mp4`, mediaId: id, title: entry.title, duration: Math.round(p.duration * 100) / 100 };
  if (session) session.last = Date.now();
  const alive = rooms.get(room.code) === room;
  const playNow = alive && !room.state.source;
  if (alive && !playNow) {
    const item = enqueueSource(room, source, entry.by?.name || 'Гость');
    if (item) { entry.queuePos = room.queue.length; broadcastQueue(room); }
  }
  setUpload(room, entry, { status: 'ready', progress: 1 });
  if (playNow) setSource(room, source, null);
  log(`upload ${id} ready (${p.mode})`);
}

async function moveFile(from, to) {
  try { await fsp.rename(from, to); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.copyFile(from, to);
    await fsp.rm(from, { force: true });
  }
}

// ---------------------------------------------------------------- static
const MIME = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.mp4': 'video/mp4',
  '.apk': 'application/vnd.android.package-archive',
  '.ipa': 'application/octet-stream',
  '.webm': 'video/webm',
  '.m4a': 'audio/mp4',
  '.mp3': 'audio/mpeg',
  '.txt': 'text/plain; charset=utf-8',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.map': 'application/json',
};

function resolveSafe(root, rel) {
  if (rel.includes('\0')) return null;
  const parts = rel.split('/').filter(Boolean);
  if (parts.some((s) => s === '..' || s.startsWith('.') || s.includes('\\'))) return null;
  const full = path.join(root, ...parts);
  return full === root || full.startsWith(root + path.sep) ? full : null;
}

async function serveFile(req, res, file, { cache, headers: extra = {} }) {
  let st;
  try { st = await fsp.stat(file); } catch { return false; }
  if (!st.isFile()) return false;
  const ext = path.extname(file).toLowerCase();
  const size = st.size;
  const headers = {
    'Content-Type': MIME[ext] || 'application/octet-stream',
    'Accept-Ranges': 'bytes',
    'Last-Modified': st.mtime.toUTCString(),
    'X-Content-Type-Options': 'nosniff',
    'Cache-Control': cache,
    ...extra,
  };
  let status = 200, start = 0, end = size - 1;
  const range = req.headers.range;
  if (range) {
    const m = /^bytes=(\d*)-(\d*)$/.exec(range.split(',')[0].trim());
    if (!m || (m[1] === '' && m[2] === '')) {
      // нераспознанный Range — игнорируем, отдаём целиком
    } else {
      if (m[1] === '') { start = Math.max(size - Number(m[2]), 0); }
      else { start = Number(m[1]); if (m[2] !== '') end = Math.min(Number(m[2]), size - 1); }
      if (start >= size || start > end) {
        res.writeHead(416, { 'Content-Range': `bytes */${size}`, 'Content-Length': 0 });
        res.end();
        return true;
      }
      status = 206;
      headers['Content-Range'] = `bytes ${start}-${end}/${size}`;
    }
  }
  const length = size === 0 ? 0 : end - start + 1;
  headers['Content-Length'] = length;
  res.writeHead(status, headers);
  if (req.method === 'HEAD' || length === 0) { res.end(); return true; }
  const rs = fs.createReadStream(file, { start, end });
  rs.on('error', () => res.destroy());
  res.on('close', () => rs.destroy());
  rs.pipe(res);
  return true;
}

const NO_CACHE_EXT = new Set(['.html', '.js', '.mjs', '.css']);
async function handleStatic(req, res, pathname) {
  if (req.method !== 'GET' && req.method !== 'HEAD') {
    res.writeHead(405, { Allow: 'GET, HEAD' });
    return res.end();
  }
  let rel;
  try { rel = decodeURIComponent(pathname); } catch { res.writeHead(400); return res.end(); }

  if (rel.startsWith('/media/')) {
    const file = resolveSafe(MEDIA_DIR, rel.slice('/media/'.length));
    if (file && (await serveFile(req, res, file, { cache: 'public, max-age=3600' }))) return;
    res.writeHead(404); return res.end();
  }
  const hasExt = path.extname(rel) !== '';
  if (hasExt) {
    const file = resolveSafe(PUBLIC_DIR, rel);
    if (file) {
      const ext = path.extname(file).toLowerCase();
      const name = path.basename(file);
      const cache = NO_CACHE_EXT.has(ext) || name === 'sw.js' ? 'no-cache' : 'public, max-age=3600';
      if (await serveFile(req, res, file, { cache })) return;
    }
    res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
    return res.end('Not found');
  }
  // SPA fallback
  if (rel.startsWith('/api/')) return sendJson(res, 404, { error: 'not_found' });
  if (await serveFile(req, res, path.join(PUBLIC_DIR, 'index.html'), { cache: 'no-cache' })) return;
  res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
  res.end('index.html not found');
}

// ---------------------------------------------------------------- http server
// ---------------------------------------------------------------- YouTube: поиск и плейлисты (yt-dlp)
const ytCache = new Map(); // key -> {t, data}
const ytRate = new Map(); // ip -> {n, reset}
let ytActive = 0;
const ytWaiters = [];
function clientIp(req) {
  const ra = req.socket.remoteAddress || '';
  if (ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1') {
    const xr = req.headers['x-real-ip'] || String(req.headers['x-forwarded-for'] || '').split(',').pop().trim();
    if (xr) return String(xr);
  }
  return ra;
}
function ytRateOk(ip) {
  const now = Date.now();
  let r = ytRate.get(ip);
  if (!r || r.reset < now) {
    if (ytRate.size > 5000) for (const [k, v] of ytRate) if (v.reset < now) ytRate.delete(k);
    r = { n: 0, reset: now + 60000 };
    ytRate.set(ip, r);
  }
  return ++r.n <= 30; // поиск идёт по мере набора текста
}
async function ytRun(args) {
  if (ytActive >= 2) {
    if (ytWaiters.length >= 10) throw Object.assign(new Error('busy'), { code: 'BUSY' });
    await new Promise((r) => ytWaiters.push(r));
  } else ytActive++;
  try {
    const a = ['--no-config', '--flat-playlist', '-J', '--no-warnings'];
    if (process.env.YTDLP_JS_RUNTIME) a.push('--js-runtimes', process.env.YTDLP_JS_RUNTIME);
    a.push(...args);
    return JSON.parse(await run(YTDLP_BIN, a, { timeoutMs: 25000 }));
  } finally {
    const w = ytWaiters.shift();
    if (w) w(); else ytActive--;
  }
}
function ytItems(node, out = [], max = 200) {
  for (const e of node?.entries || []) {
    if (out.length >= max) break;
    if (!e) continue;
    if (Array.isArray(e.entries)) { ytItems(e, out, max); continue; }
    const id = String(e.id || '');
    if (!/^[\w-]{11}$/.test(id)) continue;
    out.push({
      videoId: id,
      title: cleanStr(e.title, 200, 'Видео'),
      channel: cleanStr(e.channel || e.uploader, 100),
      duration: Number.isFinite(Number(e.duration)) && e.duration !== null ? Math.round(Number(e.duration)) : null,
      thumb: `https://i.ytimg.com/vi/${id}/mqdefault.jpg`,
      live: e.live_status === 'is_live' || e.is_live === true,
    });
  }
  return out;
}
function ytListUrl(raw) {
  let u;
  try { u = new URL(String(raw)); } catch { return null; }
  if (raw.length > 512 || u.protocol !== 'https:' || u.username || u.password || u.port) return null;
  const h = u.hostname.toLowerCase();
  if (!['youtube.com', 'www.youtube.com', 'm.youtube.com', 'music.youtube.com', 'youtu.be'].includes(h)) return null;
  if (!(u.searchParams.has('list') || /^\/playlist\b/.test(u.pathname) || /^\/@[^/]+/.test(u.pathname) || /^\/channel\//.test(u.pathname))) return null;
  if (/^\/(@[^/]+|channel\/[^/]+)\/?$/.test(u.pathname)) u.pathname = u.pathname.replace(/\/$/, '') + '/videos';
  return u.href;
}
async function handleYt(req, res, p, url) {
  if (!ytRateOk(clientIp(req))) return sendJson(res, 429, { error: 'Слишком много запросов, подожди минуту' });
  const isList = p === '/api/yt/list';
  let key, args;
  if (isList) {
    const target = ytListUrl(url.searchParams.get('url') || '');
    if (!target) return sendJson(res, 400, { error: 'Нужна ссылка на плейлист или канал YouTube' });
    key = 'L:' + target;
    args = ['--playlist-end', '200', '--', target];
  } else {
    const q = (url.searchParams.get('q') || '').trim();
    if (!q || q.length > 120) return sendJson(res, 400, { error: 'Некорректный запрос' });
    key = 'S:' + q.toLowerCase();
    args = ['--', `ytsearch20:${q}`];
  }
  const hit = ytCache.get(key);
  if (hit && Date.now() - hit.t < 10 * 60 * 1000) return sendJson(res, 200, hit.data);
  try {
    const j = await ytRun(args);
    const data = { items: ytItems(j, [], isList ? 200 : 20) };
    if (isList) data.title = cleanStr(j.title, 200);
    if (ytCache.size > 200) ytCache.delete(ytCache.keys().next().value);
    ytCache.set(key, { t: Date.now(), data });
    sendJson(res, 200, data);
  } catch (e) {
    warn('yt search failed:', String(e.message).slice(-200));
    sendJson(res, 502, { error: 'Поиск YouTube не ответил, попробуй ещё раз' });
  }
}

const server = http.createServer(async (req, res) => {
  try {
    const url = new URL(req.url, 'http://localhost');
    const p = url.pathname;
    if (p === '/api/health' && req.method === 'GET') return sendJson(res, 200, { ok: true });
    if (p === '/api/rooms' && req.method === 'POST') {
      if (rooms.size >= MAX_ROOMS) return sendJson(res, 503, { error: 'too_many_rooms' });
      const room = newRoomObj(genCode());
      rooms.set(room.code, room);
      scheduleSave();
      log(`room ${room.code} created`);
      return sendJson(res, 200, { code: room.code });
    }
    let m;
    if ((m = /^\/api\/rooms\/([^/]+)$/.exec(p)) && req.method === 'GET') {
      const code = decodeURIComponent(m[1]).toLowerCase();
      return rooms.has(code) ? sendJson(res, 200, { code }) : sendJson(res, 404, { error: 'room_not_found' });
    }
    if (p === '/api/upload/init' && req.method === 'POST') return await handleUploadInit(req, res);
    if (req.method === 'GET' && p === '/api/push/key') return await handlePush(req, res, p);
    if (req.method === 'POST' && (p === '/api/push/subscribe' || p === '/api/push/unsubscribe')) return await handlePush(req, res, p);
    if (p === '/api/fetch' && req.method === 'POST') return await handleFetch(req, res);
    if ((m = /^\/api\/upload\/([a-f0-9]{32})$/.exec(p))) {
      if (req.method === 'PUT') return await handleUploadChunk(req, res, m[1], url);
      if (req.method === 'GET') return handleUploadStatus(res, m[1]);
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/open\/r\/([^/]+)$/.exec(p))) {
      if (/^[a-hjkmnp-z2-9]{6}$/.test(m[1])) return handleOpen(req, res, m[1]);
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      return res.end('Not found');
    }
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/sidestore.json') return sendPublicJson(req, res, sidestoreSource());
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/dl\/android\/([^/]+)$/.exec(p))) return await handleDl(req, res, apkMirror, 'android', m[1], 'latest.apk');
    if ((req.method === 'GET' || req.method === 'HEAD') && (m = /^\/dl\/ios\/([^/]+)$/.exec(p))) return await handleDl(req, res, ipaMirror, 'ios', m[1], 'latest.ipa');
    if ((req.method === 'GET' || req.method === 'HEAD') && p === '/android') return handleAndroidPage(req, res);
    if (req.method === 'GET' && (p === '/api/yt/search' || p === '/api/yt/list')) return await handleYt(req, res, p, url);
    if (req.method === 'GET' && p === '/api/app/android') return sendJson(res, 200, androidInfo());
    if (req.method === 'GET' && p === '/api/app/ios') {
      const v = ssVersions[0];
      return sendJson(res, 200, v ? { version: v.version, build: Number(v.buildVersion), date: v.date, notes: v.localizedDescription, downloadURL: iosUrl(v) } : { version: null });
    }
    if ((req.method === 'GET' && p === '/api/tg/info') || (req.method === 'POST' && p === '/api/tg/room-link')) return await handleTg(req, res, p);
    return await handleStatic(req, res, p);
  } catch (e) {
    warn('http error:', e.stack || e.message);
    if (!res.headersSent) { try { sendJson(res, 500, { error: 'internal' }); } catch {} }
    else res.destroy();
  }
});
server.requestTimeout = 0; // долгие загрузки
server.timeout = 0;
server.headersTimeout = 60000;
server.keepAliveTimeout = 65000;

server.on('upgrade', (req, socket, head) => {
  let pathname = '';
  try { pathname = new URL(req.url, 'http://localhost').pathname; } catch {}
  if (pathname !== '/ws') { socket.destroy(); return; }
  wss.handleUpgrade(req, socket, head, (ws) => wss.emit('connection', ws, req));
});

// ---------------------------------------------------------------- start / shutdown
loadRooms();
expireRooms();
cleanup().catch((e) => warn('cleanup failed:', e.message));
tgStart();
refreshSidestore();
server.listen(PORT, HOST, () => {
  log(`Вместе listening on http://${HOST}:${PORT} data=${DATA_DIR} public=${PUBLIC_DIR}`);
});

let shuttingDown = false;
function shutdown(sig) {
  if (shuttingDown) return;
  shuttingDown = true;
  log(`${sig}: shutting down`);
  clearInterval(heartbeat);
  clearInterval(cleanupTimer);
  flushSync();
  flushPush();
  tgAbort.abort();
  devicesSaver.flush();
  tgSaver.flush();
  ssSaver.flush();
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  for (const ws of wss.clients) { try { ws.close(1001, 'server shutdown'); } catch {} }
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  setTimeout(() => { flushSync(); process.exit(0); }, 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => warn('unhandledRejection:', e?.stack || e));
