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
import { Transform } from 'node:stream';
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

const CODE_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';
const MAX_MESSAGES = 300;
const MAX_ROOMS = 10000;
const MAX_MEMBERS = 12;
const ROOM_TTL = 30 * 24 * 3600 * 1000;
const REJOIN_GRACE = 15000;
const HEARTBEAT_MS = 25000;

const H = 3600 * 1000;
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const warn = (...a) => console.warn(new Date().toISOString().slice(11, 19), ...a);

fs.mkdirSync(MEDIA_DIR, { recursive: true });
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
    if (!pushSubs[cid]?.length || !isAway(room, cid)) continue;
    for (const sub of [...pushSubs[cid]]) {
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
  if (p === '/api/push/subscribe') {
    const sub = validSub(b.subscription);
    if (!sub) return sendJson(res, 400, { error: 'bad_subscription' });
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
    case 'source': {
      const s = m.source;
      if (!s || typeof s !== 'object') return;
      let source = null;
      if (s.kind === 'youtube') {
        if (typeof s.videoId !== 'string' || !/^[\w-]{5,32}$/.test(s.videoId)) return;
        source = { kind: 'youtube', videoId: s.videoId, title: cleanStr(s.title, 200) };
      } else if (s.kind === 'url') {
        if (typeof s.url !== 'string' || s.url.length > 2048) return;
        let u; try { u = new URL(s.url); } catch { return; }
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return;
        source = { kind: 'url', url: s.url, title: cleanStr(s.title, 200) };
      } else return;
      setSource(room, source, ctx);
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
    case 'profile': {
      member.name = cleanStr(m.name, 40, member.name);
      member.color = cleanColor(m.color);
      broadcastMembers(room);
      return;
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
  if (ctx) {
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
    serverTime: Date.now(),
    room: {
      code: room.code,
      state: room.state,
      messages: room.messages,
      members: membersOf(room),
      uploads: [...room.uploads.values()],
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

function newEntry(room, clientId, title, status) {
  const member = [...room.clients.values()].find((c) => c.member.clientId === clientId)?.member;
  const entry = { mediaId: crypto.randomBytes(16).toString('hex'), title, status, progress: 0, by: { name: member?.name || 'Гость' } };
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

async function handleFetch(req, res) {
  let b;
  try { b = await readJson(req); } catch (e) { return bail(res, e.code === 'TIMEOUT' ? 408 : 400, 'bad_request'); }
  const room = rooms.get(String(b?.room || '').trim().toLowerCase());
  if (!room) return sendJson(res, 404, { error: 'Комната не найдена' });
  const clientId = cleanClientId(b.clientId);
  let u;
  try { u = new URL(String(b.url || '')); } catch { return sendJson(res, 400, { error: BAD_URL }); }
  if (String(b.url).length > 2048 || !clientId) return sendJson(res, 400, { error: BAD_URL });
  if (ytBusy) return sendJson(res, 429, { error: 'Уже идёт другое скачивание, подождите' });
  ytBusy = true; // синхронно, до любых await
  let handedOff = false;
  try {
    if (!(await urlIsPublic(u))) return sendJson(res, 400, { error: BAD_URL });
    await cleanup(GB).catch(() => {});
    try {
      if (!(await checkSpace(2 * GB, 2))) return sendJson(res, 413, { error: 'На сервере не хватает места' });
    } catch (e) { warn('statfs failed:', e.message); }

    const entry = newEntry(room, clientId, u.hostname, 'downloading');
    const id = entry.mediaId;
    const s = { mediaId: id, roomCode: room.code, clientId, size: 0, received: 0, busy: false, kind: 'fetch', entry, last: Date.now(), done: false, lastBcast: 0 };
    sessions.set(id, s);
    log(`fetch ${id}: ${u.href}`);
    handedOff = true;
    downloadWithYtdlp(room, s, u.href).catch((e) => warn('fetch crashed:', e.message)).finally(() => { ytBusy = false; });
    sendJson(res, 200, { mediaId: id });
  } finally {
    if (!handedOff) ytBusy = false;
  }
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
  setUpload(room, entry, { status: 'ready', progress: 1 });
  if (rooms.get(room.code) === room) setSource(room, source, null);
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

async function serveFile(req, res, file, { cache }) {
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
  for (const c of children) { try { c.kill('SIGKILL'); } catch {} }
  for (const ws of wss.clients) { try { ws.close(1001, 'server shutdown'); } catch {} }
  server.close(() => process.exit(0));
  server.closeIdleConnections?.();
  setTimeout(() => { flushSync(); process.exit(0); }, 3000).unref();
}
process.on('SIGTERM', () => shutdown('SIGTERM'));
process.on('SIGINT', () => shutdown('SIGINT'));
process.on('unhandledRejection', (e) => warn('unhandledRejection:', e?.stack || e));
