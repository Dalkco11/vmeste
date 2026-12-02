import { PlayerHost, isIOS } from './player.js';
import { Clock, Syncer, expectedPosition } from './sync.js';

const $ = (id) => document.getElementById(id);
const COLORS = ['#ff6b8b', '#b46bff', '#4dabf7', '#38d9a9', '#ffa94d', '#f06595', '#ffd43b', '#94d82d'];
const QUICK_REACTS = ['❤️', '😂', '😮', '😢', '🔥', '👍', '🥰'];
const EMOJIS = ('😀 😂 🤣 😊 😍 🥰 😘 😚 😋 😜 🤪 😎 🤩 🥳 😏 😌 😴 🤤 😮 😱 😳 🥺 😢 😭 😤 😡 🤯 😬 🙄 🤔 🤫 🤭 🫣 😇 🤗 🫶 ❤️ 🧡 💛 💚 💙 💜 🖤 🤍 💔 💕 💞 💖 💘 💋 🔥 ✨ 🌙 ⭐ 🌸 🌹 🍿 🍕 🍫 🍷 ☕ 🎬 🎮 🎵 👍 👎 👏 🙌 🙏 💪 👀 🤝 👋 ✌️ 🤞 🫠 💀 👻 🙈 🐱 🐶 🐻 🦊 🐰 🐼').split(' ');
const ROOM_RE = /^[a-hj-km-np-z2-9]{6}$/;

/* ---------------- утилиты ---------------- */
function store(key, val) {
  try {
    if (val === undefined) return JSON.parse(localStorage.getItem(key) || 'null');
    localStorage.setItem(key, JSON.stringify(val));
  } catch { return null; }
}

// имена файлов вида «Фильм_2_серия» показываем с пробелами
const prettyTitle = (t) => String(t || '').replace(/_+/g, ' ').replace(/\s+/g, ' ').trim();

function el(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text != null) e.textContent = text;
  return e;
}

function fmt(t) {
  if (!Number.isFinite(t) || t < 0) t = 0;
  t = Math.floor(t);
  const h = Math.floor(t / 3600), m = Math.floor((t % 3600) / 60), s = t % 60;
  return h ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}

function toast(text, ms = 2600) {
  const t = el('div', 'toast', text);
  $('toasts').appendChild(t);
  setTimeout(() => t.remove(), ms);
}

function rand(n) {
  const a = new Uint8Array(n);
  crypto.getRandomValues(a);
  return [...a].map((b) => b.toString(16).padStart(2, '0')).join('');
}

async function api(method, url, body) {
  const r = await fetch(url, {
    method,
    headers: body ? { 'Content-Type': 'application/json' } : {},
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = {};
  try { data = await r.json(); } catch {}
  if (!r.ok) {
    const e = new Error(data.error || data.message || `Ошибка ${r.status}`);
    e.status = r.status;
    e.data = data;
    throw e;
  }
  return data;
}

function parseYouTube(u) {
  try {
    const url = new URL(u);
    const host = url.hostname.replace(/^(www|m|music)\./, '');
    let id = null;
    if (host === 'youtu.be') id = url.pathname.slice(1).split('/')[0];
    else if (host === 'youtube.com' || host === 'youtube-nocookie.com') {
      if (url.pathname === '/watch') id = url.searchParams.get('v');
      else id = url.pathname.match(/^\/(?:shorts|embed|live|v)\/([\w-]{11})/)?.[1];
    }
    return id && /^[\w-]{11}$/.test(id) ? id : null;
  } catch { return null; }
}

const isDirectVideo = (u) => /\.(mp4|webm|m4v|mov|m3u8)(\?|#|$)/i.test(u);

const seg = typeof Intl !== 'undefined' && Intl.Segmenter ? new Intl.Segmenter('ru', { granularity: 'grapheme' }) : null;
function isJumboEmoji(text) {
  if (text.length > 24 || !/^[\p{Extended_Pictographic}\p{Emoji_Component}‍️\s]+$/u.test(text)) return false;
  if (!/\p{Extended_Pictographic}/u.test(text)) return false;
  const n = seg ? [...seg.segment(text.replace(/\s/g, ''))].length : 1;
  return n <= 3;
}

/* ---------------- профиль ---------------- */
let clientId = store('vmeste.clientId');
let deviceKey = store('vmeste.deviceKey');
// clientId публичен, deviceKey — секрет устройства для push/Telegram (сервер хранит только хэш)
if (!clientId || !deviceKey || !/^[0-9a-f]{64}$/.test(deviceKey)) {
  if (!clientId) clientId = rand(12);
  deviceKey = rand(32);
  store('vmeste.clientId', clientId);
  store('vmeste.deviceKey', deviceKey);
}
function resetIdentity() {
  clientId = rand(12);
  deviceKey = rand(32);
  store('vmeste.clientId', clientId);
  store('vmeste.deviceKey', deviceKey);
}
const ident = () => ({ clientId, deviceKey });
let profile = store('vmeste.profile');

const native = !!window.Capacitor?.isNativePlatform?.();
const platform = window.Capacitor?.getPlatform?.() || 'web';
// Ярлык «Вместе» для Linux открывает окно с ?app=desktop — это уже приложение, «установить» не предлагаем
if (new URLSearchParams(location.search).get('app') === 'desktop') {
  try { localStorage.setItem('vmeste.desktopApp', '1'); } catch {}
  history.replaceState(null, '', location.pathname);
}
const desktopApp = (() => { try { return localStorage.getItem('vmeste.desktopApp') === '1'; } catch { return false; } })();
const CapApp = window.Capacitor?.Plugins?.App;

function askProfile() {
  return new Promise((resolve) => {
    const modal = $('profile');
    const input = $('profile-name');
    const box = $('colors');
    let color = profile?.color || COLORS[Math.floor(Math.random() * COLORS.length)];
    input.value = profile?.name || '';
    box.innerHTML = '';
    for (const c of COLORS) {
      const b = el('button');
      b.type = 'button';
      b.style.background = c;
      b.className = c === color ? 'sel' : '';
      b.onclick = () => { color = c; [...box.children].forEach((x) => x.classList.toggle('sel', x === b)); };
      box.appendChild(b);
    }
    modal.hidden = false;
    setTimeout(() => input.focus(), 50);
    $('profile-form').onsubmit = (e) => {
      e.preventDefault();
      const name = input.value.trim().slice(0, 24);
      if (!name) return;
      profile = { name, color };
      store('vmeste.profile', profile);
      modal.hidden = true;
      resolve(profile);
    };
  });
}

/* ---------------- высота экрана (клавиатура iOS) ---------------- */
// «Клавиатура открыта» = экран заметно ниже обычного, а не просто фокус в поле:
// на Android «назад» прячет клавиатуру, оставляя фокус, и поле уезжало под системные кнопки.
let fullViewportH = 0;
function updateKbClass() {
  const h = window.visualViewport?.height || window.innerHeight;
  fullViewportH = Math.max(fullViewportH, h);
  const kbOpen = fullViewportH - h > 150 && document.activeElement?.id === 'msg-input';
  document.body.classList.toggle('kb', kbOpen);
}
screen.orientation?.addEventListener?.('change', () => { fullViewportH = 0; });

function fitViewport() {
  updateKbClass();
  const h = window.visualViewport?.height || window.innerHeight;
  document.documentElement.style.setProperty('--app-h', `${Math.round(h)}px`);
  if (window.scrollY) window.scrollTo(0, 0);
  updateImmersive();
}
window.visualViewport?.addEventListener('resize', fitViewport);
window.visualViewport?.addEventListener('scroll', () => { if (window.scrollY) window.scrollTo(0, 0); });
window.addEventListener('resize', fitViewport);
screen.orientation?.addEventListener?.('change', fitViewport);

/* ---------------- главный экран ---------------- */
function recents() { return store('vmeste.recent') || []; }
function addRecent(code, title) {
  const list = recents().filter((r) => r.code !== code);
  list.unshift({ code, title: title || '', at: Date.now() });
  store('vmeste.recent', list.slice(0, 6));
}

function showHome() {
  leaveRoom();
  $('room').hidden = true;
  $('home').hidden = false;
  document.title = 'Вместе';
  const list = recents();
  $('recent').hidden = !list.length;
  const ul = $('recent-list');
  ul.innerHTML = '';
  for (const r of list) {
    const li = el('li');
    const b = el('button');
    const left = el('div');
    left.appendChild(el('div', 'code', r.code));
    if (r.title) left.appendChild(el('div', 'muted small recent-title', prettyTitle(r.title)));
    b.appendChild(left);
    b.appendChild(el('span', 'muted', '→'));
    b.onclick = () => go(`/r/${r.code}`);
    li.appendChild(b);
    ul.appendChild(li);
  }
  const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone;
  const hint = $('install-hint');
  renderAutoUpdateCard();
  if (native || desktopApp) {
    hint.hidden = true;
  } else if (isIOS && !standalone) {
    hint.hidden = false;
    hint.textContent = 'Совет: открой в Safari → «Поделиться» → «На экран Домой». Так «Вместе» будет как обычное приложение, во весь экран.';
  } else if (deferredInstall) {
    hint.hidden = false;
    hint.textContent = '';
    const b = el('button', 'btn primary', 'Установить приложение');
    b.onclick = async () => { deferredInstall.prompt(); deferredInstall = null; hint.hidden = true; };
    hint.appendChild(b);
  } else hint.hidden = true;
}

let deferredInstall = null;
window.addEventListener('beforeinstallprompt', (e) => {
  e.preventDefault();
  deferredInstall = e;
  if (!$('home').hidden) showHome();
});

$('btn-create').onclick = async () => {
  try {
    const { code } = await api('POST', '/api/rooms');
    go(`/r/${code}`);
  } catch (e) { toast(e.message); }
};

$('join-form').onsubmit = (e) => {
  e.preventDefault();
  const v = $('join-code').value.trim().toLowerCase();
  const code = v.match(/([a-hj-km-np-z2-9]{6})\/?$/)?.[1];
  if (!code) return toast('Введите код из 6 символов или ссылку');
  go(`/r/${code}`);
};

$('btn-profile').onclick = () => askProfile();

/* ---------------- роутинг ---------------- */
function go(path, replace) {
  if (location.pathname !== path) history[replace ? 'replaceState' : 'pushState'](null, '', path);
  route();
}
window.addEventListener('popstate', route);

async function route() {
  const m = location.pathname.match(/^\/r\/([a-z0-9]+)\/?$/i);
  if (m && ROOM_RE.test(m[1].toLowerCase())) {
    if (!profile) await askProfile();
    enterRoom(m[1].toLowerCase());
  } else {
    if (location.pathname !== '/') history.replaceState(null, '', '/');
    showHome();
  }
}

/* ---------------- комната: состояние ---------------- */
const clock = new Clock();
const host = new PlayerHost({ video: $('video'), ytHost: $('yt-host') });
const videoEl = $('video');
let nativePip = false; // Android: всё приложение в окне «картинка в картинке»
const inPip = () => nativePip || !!document.pictureInPictureElement || videoEl.webkitPresentationMode === 'picture-in-picture';
const syncer = new Syncer(host, clock, { onNeedGesture: renderGesture, inPip });

let ws = null;
let room = null; // { code, state, members, messages: Map, order: [], uploads: Map, you }
let reconnectTimer = null;
let reconnectDelay = 1000;
let pingTimer = null;
let replyTo = null;
const localUploads = new Map(); // mediaId → { file, received, size, title, state }

function enterRoom(code) {
  if (room?.code === code && ws) return;
  leaveRoom();
  room = { code, state: null, members: [], messages: new Map(), order: [], uploads: new Map(), queue: [], you: null };
  $('home').hidden = true;
  $('room').hidden = false;
  $('room-code').textContent = code;
  $('messages').innerHTML = '';
  renderTitle();
  renderEmpty();
  connect();
}

function leaveRoom() {
  clearTimeout(reconnectTimer);
  clearInterval(pingTimer);
  if (ws) { ws.onclose = null; ws.close(); ws = null; }
  room = null;
  syncer.setState(null);
  setReply(null);
  document.body.classList.remove('immersive', 'chat-open');
  fsManual = false;
}

function send(obj) {
  if (ws?.readyState === 1) { ws.send(JSON.stringify(obj)); return true; }
  return false;
}

function connect() {
  if (!room) return;
  setConn('wait');
  const proto = location.protocol === 'https:' ? 'wss' : 'ws';
  const sock = new WebSocket(`${proto}://${location.host}/ws`);
  ws = sock;
  sock.onopen = () => {
    reconnectDelay = 1000;
    sock.send(JSON.stringify({ t: 'join', room: room.code, clientId, deviceKey, name: profile.name, color: profile.color }));
    let n = 0;
    const burst = () => { send({ t: 'ping', c: Date.now() }); if (++n < 6) setTimeout(burst, 250); };
    burst();
    clearInterval(pingTimer);
    pingTimer = setInterval(() => send({ t: 'ping', c: Date.now() }), 10000);
    send({ t: 'presence', visible: !document.hidden });
  };
  sock.onmessage = (e) => {
    let m;
    try { m = JSON.parse(e.data); } catch { return; }
    onMessage(m);
  };
  sock.onclose = (e) => {
    if (ws !== sock) return;
    ws = null;
    clearInterval(pingTimer);
    setConn('off');
    if (e.code === 4000) return; // открыто в другой вкладке
    if (!room) return;
    clearTimeout(reconnectTimer);
    reconnectTimer = setTimeout(connect, reconnectDelay);
    reconnectDelay = Math.min(reconnectDelay * 2, 8000);
  };
}

document.addEventListener('visibilitychange', () => {
  send({ t: 'presence', visible: !document.hidden });
  if (!document.hidden) {
    navigator.clearAppBadge?.().catch(() => {});
    if (room && !ws) { clearTimeout(reconnectTimer); connect(); }
  } else if (room?.state?.playing && host.kind === 'html' && !inPip()) {
    // свернули во время просмотра — пробуем мини-плеер (где браузер разрешает без касания)
    enterPip().catch(() => {});
  }
});
window.addEventListener('online', () => { if (room && !ws) { clearTimeout(reconnectTimer); connect(); } });

function setConn(s) {
  const d = $('conn-dot');
  d.className = 'conn-dot' + (s === 'on' ? ' on' : s === 'off' ? ' off' : '');
}

function onMessage(m) {
  if (!room) return;
  switch (m.t) {
    case 'welcome': {
      setConn('on');
      if (m.build) {
        if (!loadedBuild) loadedBuild = m.build;
        else if (m.build !== loadedBuild) { reloadPending = true; }
      }
      room.you = m.you;
      clock.add(Date.now(), m.serverTime);
      room.members = m.room.members;
      room.messages.clear();
      room.order = [];
      for (const msg of m.room.messages) { room.messages.set(msg.id, msg); room.order.push(msg.id); }
      room.uploads = new Map((m.room.uploads || []).map((u) => [u.mediaId, u]));
      room.queue = Array.isArray(m.room.queue) ? m.room.queue : [];
      applyState(m.room.state, null, null);
      renderQueue();
      renderMembers();
      renderAllMessages();
      renderUploads();
      addRecent(room.code, m.room.state?.source?.title);
      identityResetDone = false;
      // ключ устройства привязывается при join — подписки обновляем только после welcome
      syncPushSubscription();
      if (pendingShare) setTimeout(flushShared, 300); // ссылка из «Поделиться» ждала входа в комнату
      break;
    }
    case 'pong': clock.add(m.c, m.s); break;
    case 'state': applyState(m.state, m.action, m.by); break;
    case 'members': room.members = m.members; renderMembers(); break;
    case 'queue': room.queue = Array.isArray(m.queue) ? m.queue : []; renderQueue(); break;
    case 'chat': {
      room.messages.set(m.msg.id, m.msg);
      room.order.push(m.msg.id);
      if (room.order.length > 300) room.messages.delete(room.order.shift());
      appendMessage(m.msg, true);
      break;
    }
    case 'msgReact': {
      const msg = room.messages.get(m.msgId);
      if (!msg) break;
      msg.reactions = m.reactions;
      renderReacts(msg);
      break;
    }
    case 'reaction': floatReaction(m.emoji, m.from?.id !== room.you ? m.from?.name : ''); break;
    case 'ring': {
      playChime();
      const mine = m.from?.id === room.you;
      toast(mine ? '🔔 Ты позвал(а) всех' : `🔔 ${m.from?.name || 'Кто-то'} зовёт!`, 3000);
      if (!mine) navigator.vibrate?.([120, 80, 120]);
      floatReaction('🔔', mine ? '' : m.from?.name);
      break;
    }
    case 'upload': {
      const prev = room.uploads.get(m.mediaId);
      room.uploads.set(m.mediaId, m);
      renderUploads();
      if (m.status === 'error' && prev?.status !== 'error') toast(`${m.title}: ${m.error || 'ошибка'}`, 5000);
      if (m.status === 'ready' && prev?.status !== 'ready' && stripShown.has(m.mediaId)) toast(`Видео «${m.title || 'видео'}» готово`, 3500);
      if (m.status === 'ready' || m.status === 'error') stripShown.delete(m.mediaId);
      break;
    }
    case 'error':
      if (m.code === 'room_not_found') { toast('Комната не найдена'); go('/', true); }
      else if (m.code === 'bad_device' && !identityResetDone) {
        // ключ устройства не совпал с сервером (например, очистили хранилище) — заводим новую личность
        identityResetDone = true;
        resetIdentity();
        reconnectNow();
      } else toast(m.message || 'Ошибка');
      break;
  }
}

let identityResetDone = false;
function reconnectNow() {
  clearTimeout(reconnectTimer);
  if (ws) { const old = ws; ws = null; old.onclose = null; old.close(); }
  connect();
}

// Сервер обновился → перезагружаем интерфейс, но не посреди просмотра, загрузки или набора текста.
let loadedBuild = null;
let reloadPending = false;
function maybeReload() {
  if (!reloadPending) return;
  const busy = room?.state?.playing || inPip()
    || [...localUploads.values()].some((u) => u.state === 'active')
    || $('msg-input').value.trim()
    || document.activeElement?.matches?.('input, textarea');
  if (busy) return;
  reloadPending = false;
  location.reload();
}
setInterval(maybeReload, 5000);

function applyState(state, action, by) {
  const prevKey = room.state?.source ? JSON.stringify(room.state.source) : '';
  room.state = state;
  syncer.setState(state);
  renderTitle();
  renderEmpty();
  renderControls();
  renderQueueControls();
  const mine = by?.id === room.you;
  if (!by || mine || action === 'reject') return;
  const who = by.name;
  if (action === 'play') toast(`${who}: ▶ продолжаем`);
  else if (action === 'pause') toast(`${who}: ⏸ пауза`);
  else if (action === 'seek') toast(`${who} перемотал(а) на ${fmt(state.position)}`);
  else if (action === 'source' && JSON.stringify(state.source) !== prevKey && state.source) toast(`${who} включил(а): ${state.source.title || 'видео'}`);
  else if (action === 'source' && !state.source && prevKey) toast(`${who} убрал(а) видео`);
}

/* ---------------- шапка и участники ---------------- */
function renderTitle() {
  const src = room?.state?.source;
  const title = src ? (prettyTitle(src.title) || host.title || (src.kind === 'youtube' ? 'YouTube' : 'Видео')) : 'Ничего не выбрано';
  $('now-title').textContent = title;
  // название поверх видео — видно вместе с кнопками (касание по видео), как в YouTube
  const st = $('stage-title');
  const was = st.textContent;
  st.textContent = src ? title : '';
  st.hidden = !src;
  if (src && was !== title && typeof poke === 'function') poke(); // сменилось видео — на пару секунд показать
  document.title = src ? `${title} — Вместе` : 'Вместе';
  if ('mediaSession' in navigator && src) {
    try { navigator.mediaSession.metadata = new MediaMetadata({ title, artist: 'Вместе' }); } catch {}
  }
}

function renderMembers() {
  const box = $('members');
  box.innerHTML = '';
  const seen = new Set();
  for (const m of room.members) {
    if (seen.has(m.clientId)) continue;
    seen.add(m.clientId);
    const a = el('div', 'avatar', (m.name || '?').slice(0, 1).toUpperCase());
    a.style.background = m.color || '#666';
    a.title = m.name;
    box.appendChild(a);
  }
}

/* ---------------- плеер: интерфейс ---------------- */
const stage = $('stage');
let seeking = false;
let idleTimer = null;
let playerError = '';

function renderEmpty() {
  const has = !!room?.state?.source;
  const empty = $('empty');
  empty.hidden = has && !playerError;
  $('btn-clear').hidden = !has;
  if (playerError) {
    empty.querySelector('div:nth-child(2)').textContent = playerError;
    empty.querySelector('.empty-icon').textContent = '⚠️';
  } else {
    empty.querySelector('div:nth-child(2)').textContent = 'Выберите, что смотреть';
    empty.querySelector('.empty-icon').textContent = '🎬';
  }
  $('controls').hidden = !has;
}

host.on('error', (msg) => { playerError = msg; renderEmpty(); });
host.on('loading', (v) => { if (v) playerError = ''; renderEmpty(); renderSpinner(); });
host.on('buffering', renderSpinner);
host.on('state', () => { renderControls(); renderSpinner(); checkEnded(); syncAutoPip(); });

// Android-приложение: при сворачивании во время просмотра само уходит в мини-плеер
let autoPipOn = false;
function syncAutoPip() {
  const Pip = platform === 'android' ? window.Capacitor?.Plugins?.Pip : null;
  if (!Pip?.setAutoEnter || autoPipSuppressed) return;
  const on = host.kind === 'html' && !host.paused && !!room?.state?.playing;
  if (on === autoPipOn) return;
  autoPipOn = on;
  const v = $('video');
  const aspectRatio = v.videoWidth && v.videoHeight ? v.videoWidth / v.videoHeight : 16 / 9;
  Pip.setAutoEnter({ enabled: on, aspectRatio }).catch(() => {});
}

// Видео доиграло — через 5 с освобождаем комнату под следующее (если за это время ничего не поменяли)
let endTimer = null;
function checkEnded() {
  const s = room?.state;
  if (!s?.source || !s.playing || !host.ended || endTimer) return;
  const seq = s.seq;
  const next = room.queue?.[0];
  toast(next ? `Видео закончилось — дальше: ${queueTitle(next.source)}` : 'Видео закончилось 🎬', 3000);
  endTimer = setTimeout(() => {
    endTimer = null;
    if (room?.state?.seq === seq && room.state.source && host.ended) send({ t: 'clear', reason: 'ended', seq });
  }, 5000);
}

$('btn-clear').onclick = () => {
  if (!room?.state?.source) return;
  if (!confirm('Убрать видео у обоих?')) return;
  send({ t: 'clear' });
};
host.on('time', renderControls);
host.on('meta', () => { renderControls(); renderTitle(); updateStageAspect(); });
host.on('loading', (v) => { if (v) document.documentElement.style.removeProperty('--stage-ar'); });

// Окно плеера по форме видео: 4:3 (мультфильмы, старые сериалы) — выше, без чёрных полос по бокам
function updateStageAspect() {
  const w = videoEl.videoWidth, h = videoEl.videoHeight;
  if (host.kind !== 'html' || !w || !h) return;
  const ar = Math.min(Math.max(w / h, 1), 2.4);
  document.documentElement.style.setProperty('--stage-ar', String(ar));
}

function renderSpinner() {
  const show = !!room?.state?.source && !playerError &&
    (!host.ready || (room.state.playing && host.buffering && !syncer.needGesture));
  $('spinner').hidden = !show;
}

function currentShownTime() {
  if (!room?.state) return 0;
  return host.ready ? host.time : expectedPosition(room.state, clock.now());
}

function renderControls() {
  if (!room?.state) return;
  const playing = room.state.playing;
  // у SVG нет свойства .hidden — только атрибут
  $('ico-play').toggleAttribute('hidden', playing);
  $('ico-pause').toggleAttribute('hidden', !playing);
  const dur = host.duration || room.state.source?.duration || 0;
  $('t-dur').textContent = fmt(dur);
  if (!seeking) {
    const t = currentShownTime();
    $('t-cur').textContent = fmt(t);
    $('seek').value = dur ? Math.round((t / dur) * 1000) : 0;
  }
  $('ico-vol').toggleAttribute('hidden', host.muted);
  $('ico-muted').toggleAttribute('hidden', !host.muted);
  if ('mediaSession' in navigator) navigator.mediaSession.playbackState = playing ? 'playing' : 'paused';
}
setInterval(renderControls, 1000);

function userControl(action, position, playing) {
  const s = room?.state;
  if (!s?.source) return;
  send({ t: 'control', action, position, playing, seq: s.seq });
  // оптимистично: сервер ответит тем же состоянием с seq+1
  room.state = { ...s, position, playing, updatedAt: clock.now(), seq: s.seq + 1 };
  syncer.setState(room.state);
  renderControls();
}

function togglePlay() {
  if (!room?.state?.source) return openSheet();
  const playing = !room.state.playing;
  const pos = host.ready ? host.time : expectedPosition(room.state, clock.now());
  if (playing) host.play().catch(() => {}); else host.pause();
  userControl(playing ? 'play' : 'pause', pos, playing);
  poke();
}

$('btn-play').onclick = togglePlay;
$('seek').addEventListener('input', () => {
  seeking = true;
  const dur = host.duration || room?.state?.source?.duration || 0;
  $('t-cur').textContent = fmt((+$('seek').value / 1000) * dur);
  poke();
});
$('seek').addEventListener('change', () => {
  const dur = host.duration || room?.state?.source?.duration || 0;
  seeking = false;
  if (!dur || !room?.state) return;
  const pos = (+$('seek').value / 1000) * dur;
  host.seek(pos);
  userControl('seek', pos, room.state.playing);
});
$('btn-mute').onclick = () => { host.muted = !host.muted; renderControls(); poke(); };

function poke() {
  stage.classList.remove('idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => { if (room?.state?.playing && !seeking) stage.classList.add('idle'); }, 3000);
}
$('cover').addEventListener('click', () => {
  if (stage.classList.contains('idle')) poke();
  else if (room?.state?.playing) stage.classList.add('idle');
  else poke();
});
$('controls').addEventListener('pointerdown', poke);
$('stage-top').addEventListener('pointerdown', poke);

// Двойное касание по краям видео — ±10 секунд
let lastCoverTap = 0;
$('cover').addEventListener('pointerup', (e) => {
  const now = Date.now();
  if (now - lastCoverTap < 300 && room?.state?.source && host.ready) {
    const r = stage.getBoundingClientRect();
    const x = (e.clientX - r.left) / r.width;
    if (x < 0.33 || x > 0.67) {
      const pos = Math.max(0, host.time + (x < 0.33 ? -10 : 10));
      host.seek(pos);
      userControl('seek', pos, room.state.playing);
      toast(x < 0.33 ? '⏪ −10 с' : '⏩ +10 с', 900);
    }
    lastCoverTap = 0;
  } else lastCoverTap = now;
});

function renderGesture(need, kind) {
  const g = $('gesture');
  g.hidden = !need;
  g.classList.toggle('yt', kind === 'youtube');
  $('cover').classList.toggle('passthrough', need && kind === 'youtube');
  $('gesture-hint').textContent = kind === 'youtube'
    ? 'Нажми ▶ на самом видео один раз — дальше всё синхронно'
    : 'Браузер просит одно касание, чтобы включить звук';
  renderSpinner();
}
$('btn-gesture').onclick = () => syncer.unlock();

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('play', () => { if (room?.state && !room.state.playing) togglePlay(); });
    navigator.mediaSession.setActionHandler('pause', () => { if (room?.state?.playing) togglePlay(); });
  } catch {}
}

/* ---------------- мини-плеер (картинка в картинке) ---------------- */
const NativePip = platform === 'android' ? window.Capacitor?.Plugins?.Pip : null;
const pipSupported = !!NativePip || document.pictureInPictureEnabled || typeof videoEl.webkitSetPresentationMode === 'function';
const videoAspect = () => (videoEl.videoWidth && videoEl.videoHeight ? videoEl.videoWidth / videoEl.videoHeight : 16 / 9);

function enterPip() {
  if (NativePip?.enter) return NativePip.enter({ aspectRatio: videoAspect() });
  if (videoEl.requestPictureInPicture && document.pictureInPictureEnabled) return videoEl.requestPictureInPicture();
  if (videoEl.webkitSetPresentationMode) { videoEl.webkitSetPresentationMode('picture-in-picture'); return Promise.resolve(); }
  return Promise.reject(new Error('PiP не поддерживается'));
}
function exitPip() {
  if (document.pictureInPictureElement) return document.exitPictureInPicture();
  if (videoEl.webkitPresentationMode === 'picture-in-picture') videoEl.webkitSetPresentationMode('inline');
  return Promise.resolve();
}

function renderPipButton() {
  $('btn-pip').hidden = !(pipSupported && host.kind === 'html' && host.ready);
}
host.on('ready', renderPipButton);
host.on('loading', renderPipButton);

$('btn-pip').onclick = () => {
  (inPip() ? exitPip() : enterPip()).catch((e) => toast(e.message || 'Мини-плеер недоступен'));
};

if (NativePip?.addListener) {
  NativePip.addListener('pipChange', ({ active, stopped }) => {
    nativePip = !!active;
    document.body.classList.toggle('native-pip', nativePip);
    // окошко закрыли — глушим видео только у себя; вернётся в приложение — синхронизатор догонит комнату
    if (stopped && !host.paused) host.pause();
    fitViewport();
  });
}

// Выбор файла / внешняя ссылка уводят из приложения — в этот момент мини-плеер не нужен
let autoPipSuppressed = false;
function suppressAutoPip() {
  if (!NativePip?.setAutoEnter) return;
  autoPipSuppressed = true;
  autoPipOn = false;
  NativePip.setAutoEnter({ enabled: false }).catch(() => {});
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && autoPipSuppressed) { autoPipSuppressed = false; syncAutoPip(); }
});

// Пауза/плей из окошка мини-плеера — это действие человека, его надо разослать.
host.on('external', (ev) => {
  if (!inPip() || !room?.state?.source) return;
  const wantPlaying = ev === 'play';
  if (room.state.playing === wantPlaying) return;
  userControl(ev, videoEl.currentTime, wantPlaying);
});

if ('mediaSession' in navigator) {
  try {
    navigator.mediaSession.setActionHandler('enterpictureinpicture', () => { if (host.kind === 'html') enterPip().catch(() => {}); });
  } catch {}
}

/* ---------------- уведомления ---------------- */
const pushSupported = 'serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window;

function urlB64ToUint8Array(s) {
  const pad = '='.repeat((4 - (s.length % 4)) % 4);
  const raw = atob((s + pad).replace(/-/g, '+').replace(/_/g, '/'));
  return Uint8Array.from(raw, (c) => c.charCodeAt(0));
}

async function currentSubscription() {
  if (!pushSupported) return null;
  const reg = await navigator.serviceWorker.ready;
  return reg.pushManager.getSubscription();
}

// В приложении (WKWebView) и в браузерах без web push колокольчик не показываем.
const useWebPush = !native && pushSupported;
$('btn-bell').hidden = !useWebPush;

async function renderBell() {
  if (!useWebPush) return;
  let on = false;
  try { on = Notification.permission === 'granted' && !!(await currentSubscription()); } catch {}
  $('ico-bell').toggleAttribute('hidden', !on);
  $('ico-bell-off').toggleAttribute('hidden', on);
  $('btn-bell').classList.toggle('dim', !on);
}

async function syncPushSubscription() {
  if (!useWebPush) return;
  try {
    if (Notification.permission === 'granted') {
      const sub = await currentSubscription();
      if (sub) await api('POST', '/api/push/subscribe', { ...ident(), subscription: sub.toJSON() });
    }
  } catch {}
  renderBell();
}

// Адреса вне нашего сервера: в приложении Capacitor сам откроет их во внешнем приложении.
function openExternal(url) {
  suppressAutoPip();
  if (native) location.href = url;
  else if (!window.open(url, '_blank')) location.href = url;
}

$('btn-bell').onclick = async () => {
  if (!useWebPush) return;
  try {
    const existing = await currentSubscription();
    if (existing && Notification.permission === 'granted') {
      await api('POST', '/api/push/unsubscribe', { ...ident(), endpoint: existing.endpoint }).catch(() => {});
      await existing.unsubscribe();
      toast('Уведомления выключены');
      return renderBell();
    }
    const perm = await Notification.requestPermission();
    if (perm !== 'granted') {
      toast('Уведомления запрещены. Разреши их в настройках браузера для этого сайта.', 5000);
      return renderBell();
    }
    const { publicKey } = await api('GET', '/api/push/key');
    const reg = await navigator.serviceWorker.ready;
    const sub = await reg.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: urlB64ToUint8Array(publicKey) });
    await api('POST', '/api/push/subscribe', { ...ident(), subscription: sub.toJSON() });
    toast('Готово! Сообщения будут приходить, даже когда приложение свёрнуто 🔔', 4000);
  } catch (e) {
    toast(`Не удалось включить уведомления: ${e.message}`, 5000);
  }
  renderBell();
};

/* ---------------- полноэкранный режим ---------------- */
let fsManual = false;
// Поворот определяем по экрану, а не по окну: открытая клавиатура делает окно «широким»,
// и раньше это включало полноэкранный режим, прятало поле ввода и закрывало клавиатуру.
function isLandscapePhone() {
  const type = screen.orientation?.type;
  const landscape = type ? type.startsWith('landscape') : Math.abs(window.orientation || 0) === 90;
  return landscape && Math.min(screen.width, screen.height) < 500;
}

function updateImmersive() {
  const typing = document.activeElement?.matches?.('input, textarea');
  if (typing && !fsManual && !document.body.classList.contains('immersive')) return;
  const on = !!room && (fsManual || isLandscapePhone());
  document.body.classList.toggle('immersive', on);
  if (!on) document.body.classList.remove('chat-open');
}
$('btn-fs').onclick = async () => {
  fsManual = !fsManual;
  const root = document.documentElement;
  try {
    if (fsManual && root.requestFullscreen && !isIOS) {
      await root.requestFullscreen({ navigationUI: 'hide' });
      await screen.orientation?.lock?.('landscape').catch(() => {});
    } else if (!fsManual && document.fullscreenElement) {
      await document.exitFullscreen();
    }
  } catch {}
  updateImmersive();
  poke();
};
document.addEventListener('fullscreenchange', () => {
  if (!document.fullscreenElement && fsManual) { fsManual = false; updateImmersive(); }
});
$('btn-chat-toggle').onclick = () => {
  const open = document.body.classList.toggle('chat-open');
  if (open) { $('msg-input').focus(); scrollChat(true); } else { $('msg-input').blur(); $('emoji-panel').hidden = true; }
};
// в оверлейном чате показываем только свежие сообщения
setInterval(() => {
  const now = Date.now();
  for (const li of $('messages').children) {
    const ts = +li.dataset.ts || 0;
    li.classList.toggle('old', now - ts > 20000);
  }
}, 3000);

/* ---------------- всплывающие реакции ---------------- */
// 🔔 «позвать»: приятный звонок у всех в комнате, включая нажавшего
$('btn-ring').onclick = () => {
  unlockAudio();
  if (!send({ t: 'ring' })) toast('Нет связи, пробую переподключиться…');
};
function floatReaction(emoji, name) {
  const f = el('div', 'floater', emoji);
  if (name) f.appendChild(el('small', null, name));
  f.style.left = `${8 + Math.random() * 80}%`;
  $('reactions-layer').appendChild(f);
  setTimeout(() => f.remove(), 2700);
}

/* ---------------- чат ---------------- */
const list = $('messages');
const chatBox = $('chat');

function nearBottom() { return chatBox.scrollHeight - chatBox.scrollTop - chatBox.clientHeight < 80; }
function scrollChat(force) {
  if (force || nearBottom()) {
    requestAnimationFrame(() => { chatBox.scrollTop = chatBox.scrollHeight; });
    $('btn-new-msgs').hidden = true;
  }
}
chatBox.addEventListener('scroll', () => {
  stickBottom = nearBottom();
  if (stickBottom) $('btn-new-msgs').hidden = true;
});
// Чат, прижатый к низу, остаётся прижатым, когда его сжимает клавиатура (Android сжимает окно,
// и без этого последние сообщения уезжали под клавиатуру — приходилось закрывать её и листать).
let stickBottom = true;
if ('ResizeObserver' in window) {
  new ResizeObserver(() => { if (stickBottom) chatBox.scrollTop = chatBox.scrollHeight; }).observe(chatBox);
}
$('btn-new-msgs').onclick = () => scrollChat(true);

function renderAllMessages() {
  list.innerHTML = '';
  let prev = null;
  for (const id of room.order) {
    const msg = room.messages.get(id);
    list.appendChild(buildMessage(msg, prev));
    prev = msg;
  }
  scrollChat(true);
}

function appendMessage(msg, live) {
  const prevId = room.order[room.order.length - 2];
  const wasBottom = nearBottom();
  list.appendChild(buildMessage(msg, room.messages.get(prevId)));
  while (list.children.length > 300) list.firstChild.remove();
  const mine = msg.clientId === clientId;
  if (mine || wasBottom) scrollChat(true);
  else if (live) $('btn-new-msgs').hidden = false;
}

function buildMessage(msg, prev) {
  const li = el('li', 'msg');
  li.dataset.id = msg.id;
  li.dataset.ts = msg.ts;
  if (Date.now() - msg.ts > 20000) li.classList.add('old');
  if (msg.kind === 'system') {
    li.classList.add('system');
    li.textContent = msg.text;
    return li;
  }
  const mine = msg.clientId === clientId;
  if (mine) li.classList.add('mine');
  if (prev && prev.kind !== 'system' && prev.clientId === msg.clientId && msg.ts - prev.ts < 120000) li.classList.add('cont');

  li.appendChild(el('span', 'reply-arrow', '↩︎'));
  const who = el('div', 'who', msg.name);
  who.style.color = msg.color || 'var(--accent)';
  li.appendChild(who);

  const jumbo = !msg.replyTo && isJumboEmoji(msg.text);
  const bubble = el('div', 'bubble' + (jumbo ? ' jumbo' : ''));
  if (msg.replyTo) {
    const q = el('span', 'quote');
    q.dataset.jump = msg.replyTo.id;
    q.appendChild(el('b', null, msg.replyTo.name));
    q.appendChild(el('span', null, msg.replyTo.text));
    bubble.appendChild(q);
  }
  bubble.appendChild(document.createTextNode(msg.text));
  const d = new Date(msg.ts);
  bubble.appendChild(el('span', 'ts', `${d.getHours()}:${String(d.getMinutes()).padStart(2, '0')}`));
  li.appendChild(bubble);

  const reacts = el('div', 'reacts');
  li.appendChild(reacts);
  fillReacts(reacts, msg);
  return li;
}

function fillReacts(box, msg) {
  box.innerHTML = '';
  for (const [emoji, who] of Object.entries(msg.reactions || {})) {
    if (!who.length) continue;
    const chip = el('button', 'react-chip' + (who.includes(clientId) ? ' me' : ''));
    chip.type = 'button';
    chip.dataset.emoji = emoji;
    chip.appendChild(document.createTextNode(emoji));
    if (who.length > 1) chip.appendChild(el('i', null, String(who.length)));
    box.appendChild(chip);
  }
}

function renderReacts(msg) {
  const li = list.querySelector(`.msg[data-id="${CSS.escape(msg.id)}"]`);
  const box = li?.querySelector('.reacts');
  if (!box) return;
  const wasBottom = nearBottom();
  fillReacts(box, msg);
  if (wasBottom) scrollChat(true);
}

function toggleReact(msgId, emoji) {
  const msg = room?.messages.get(msgId);
  if (!msg) return;
  // оптимистично, сервер пришлёт msgReact
  const r = { ...(msg.reactions || {}) };
  const who = [...(r[emoji] || [])];
  const i = who.indexOf(clientId);
  if (i >= 0) who.splice(i, 1); else who.push(clientId);
  if (who.length) r[emoji] = who; else delete r[emoji];
  msg.reactions = r;
  renderReacts(msg);
  send({ t: 'react', msgId, emoji });
}

function heartBurst(li) {
  const b = el('div', 'heart-burst', '❤️');
  li.querySelector('.bubble')?.appendChild(b);
  setTimeout(() => b.remove(), 850);
  navigator.vibrate?.(15);
}

// Жесты по сообщениям: двойное касание — ❤️, долгое — меню, свайп вправо — ответить.
let gest = null;
let lastTap = { id: null, t: 0 };

list.addEventListener('click', (e) => {
  const chip = e.target.closest('.react-chip');
  if (chip) { toggleReact(chip.closest('.msg').dataset.id, chip.dataset.emoji); return; }
  const q = e.target.closest('.quote');
  if (q) jumpTo(q.dataset.jump);
});

list.addEventListener('pointerdown', (e) => {
  const li = e.target.closest('.msg[data-id]');
  if (!li || li.classList.contains('system') || e.target.closest('.react-chip, .quote')) return;
  if (e.button > 0) return;
  gest = { li, id: li.dataset.id, x0: e.clientX, y0: e.clientY, dx: 0, moved: false, swiping: false, menu: false };
  gest.timer = setTimeout(() => {
    if (!gest || gest.moved) return;
    gest.menu = true;
    navigator.vibrate?.(10);
    openMsgMenu(gest.id);
  }, 450);
});

list.addEventListener('pointermove', (e) => {
  if (!gest) return;
  const dx = e.clientX - gest.x0, dy = e.clientY - gest.y0;
  if (Math.abs(dx) > 8 || Math.abs(dy) > 8) { gest.moved = true; clearTimeout(gest.timer); }
  // свайп в любую сторону — ответить (как в Telegram)
  if (!gest.swiping && Math.abs(dx) > 14 && Math.abs(dx) > Math.abs(dy) * 1.5) {
    gest.swiping = true;
    gest.li.classList.add('swiping');
    try { gest.li.setPointerCapture(e.pointerId); } catch {}
  }
  if (gest.swiping) {
    gest.dx = Math.max(-90, Math.min(dx, 90));
    gest.li.classList.toggle('swipe-left', gest.dx < 0);
    gest.li.style.transform = `translateX(${gest.dx}px)`;
    const arrow = gest.li.querySelector('.reply-arrow');
    arrow.style.opacity = Math.min(1, Math.abs(gest.dx) / 60);
    arrow.style.transform = Math.abs(gest.dx) > 60 ? 'scale(1.3)' : '';
    if (Math.abs(gest.dx) > 60 && !gest.buzzed) { gest.buzzed = true; navigator.vibrate?.(10); }
    if (Math.abs(gest.dx) <= 60) gest.buzzed = false;
  }
});

function endGesture(cancel) {
  if (!gest) return;
  const g = gest;
  gest = null;
  clearTimeout(g.timer);
  if (g.swiping) {
    g.li.classList.remove('swiping', 'swipe-left');
    g.li.style.transform = '';
    const arrow = g.li.querySelector('.reply-arrow');
    arrow.style.opacity = 0;
    arrow.style.transform = '';
    if (!cancel && Math.abs(g.dx) > 60) setReply(g.id);
    return;
  }
  if (cancel || g.moved || g.menu) return;
  const now = Date.now();
  if (lastTap.id === g.id && now - lastTap.t < 320) {
    lastTap = { id: null, t: 0 };
    const msg = room?.messages.get(g.id);
    const already = msg?.reactions?.['❤️']?.includes(clientId);
    if (!already) heartBurst(g.li);
    toggleReact(g.id, '❤️');
  } else lastTap = { id: g.id, t: now };
}
list.addEventListener('pointerup', () => endGesture(false));
list.addEventListener('pointercancel', () => endGesture(true));
list.addEventListener('contextmenu', (e) => {
  const li = e.target.closest('.msg[data-id]');
  if (!li || li.classList.contains('system')) return;
  e.preventDefault();
  if (gest) { clearTimeout(gest.timer); gest = null; }
  openMsgMenu(li.dataset.id);
});

function jumpTo(id) {
  const li = list.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
  if (!li) return toast('Сообщение уже не в истории');
  li.scrollIntoView({ behavior: 'smooth', block: 'center' });
  li.classList.remove('flash');
  void li.offsetWidth;
  li.classList.add('flash');
}

/* меню сообщения */
let menuMsgId = null;
function openMsgMenu(id) {
  const msg = room?.messages.get(id);
  const li = list.querySelector(`.msg[data-id="${CSS.escape(id)}"]`);
  if (!msg || !li) return;
  menuMsgId = id;
  const box = $('msg-menu-reacts');
  box.innerHTML = '';
  for (const emoji of QUICK_REACTS) {
    const b = el('button', msg.reactions?.[emoji]?.includes(clientId) ? 'me' : '', emoji);
    b.type = 'button';
    b.onclick = () => { toggleReact(id, emoji); closeMsgMenu(); };
    box.appendChild(b);
  }
  const menu = $('msg-menu');
  const body = $('msg-menu-body');
  menu.hidden = false;
  const r = li.querySelector('.bubble').getBoundingClientRect();
  const h = body.offsetHeight;
  const vh = window.visualViewport?.height || innerHeight;
  let top = r.bottom + 8;
  if (top + h > vh - 10) top = Math.max(10, r.top - h - 8);
  body.style.top = `${top}px`;
}
function closeMsgMenu() { $('msg-menu').hidden = true; menuMsgId = null; }
$('msg-menu').addEventListener('click', (e) => { if (e.target.dataset.close != null) closeMsgMenu(); });
$('mm-reply').onclick = () => { const id = menuMsgId; closeMsgMenu(); setReply(id); };
$('mm-copy').onclick = async () => {
  const msg = room?.messages.get(menuMsgId);
  closeMsgMenu();
  if (!msg) return;
  try { await navigator.clipboard.writeText(msg.text); toast('Скопировано', 1200); } catch { toast('Не удалось скопировать'); }
};

/* ответ */
function setReply(id) {
  const msg = id ? room?.messages.get(id) : null;
  replyTo = msg ? msg.id : null;
  $('reply-bar').hidden = !msg;
  if (!msg) return;
  $('reply-name').textContent = `Ответ ${msg.clientId === clientId ? 'себе' : msg.name}`;
  $('reply-text').textContent = msg.text;
  $('msg-input').focus();
}
$('btn-reply-cancel').onclick = () => setReply(null);

/* отправка */
$('composer').onsubmit = (e) => {
  e.preventDefault();
  const input = $('msg-input');
  const text = input.value.trim();
  if (!text) return;
  if (!send({ t: 'chat', text, replyTo: replyTo || undefined })) return toast('Нет связи, пробую переподключиться…');
  input.value = '';
  setReply(null);
  if (keepTyping) input.focus(); // клавиатура остаётся открытой, можно писать дальше
  keepTyping = false;
};

// Нажатие «отправить» не должно забирать фокус у поля — иначе Android/iOS закрывают клавиатуру
let keepTyping = false;
const sendBtn = $('composer').querySelector('.send');
for (const ev of ['pointerdown', 'mousedown']) {
  sendBtn.addEventListener(ev, (e) => {
    if (document.activeElement === $('msg-input')) { keepTyping = true; e.preventDefault(); }
  });
}

/* звонок «позвать» (Web Audio, без файлов) */
let audioCtx = null;
function unlockAudio() {
  try {
    audioCtx ||= new (window.AudioContext || window.webkitAudioContext)();
    if (audioCtx.state === 'suspended') audioCtx.resume();
  } catch {}
}
// браузеры разрешают звук только после касания — «разблокируем» при первом же касании
for (const ev of ['pointerdown', 'keydown']) document.addEventListener(ev, unlockAudio, { once: true, capture: true });
function playChime() {
  unlockAudio();
  const ctx = audioCtx;
  if (!ctx) return;
  const t0 = ctx.currentTime + 0.02;
  const master = ctx.createGain();
  master.gain.value = 0.35;
  master.connect(ctx.destination);
  // мягкий двухтональный колокольчик: основной тон + тихий обертон, плавное затухание
  [[987.8, 0], [1318.5, 0.16]].forEach(([f, dt]) => {
    for (const [mult, vol] of [[1, 1], [2.01, 0.25], [3.0, 0.08]]) {
      const o = ctx.createOscillator();
      const g = ctx.createGain();
      o.type = 'sine';
      o.frequency.value = f * mult;
      g.gain.setValueAtTime(0.0001, t0 + dt);
      g.gain.exponentialRampToValueAtTime(vol, t0 + dt + 0.012);
      g.gain.exponentialRampToValueAtTime(0.0001, t0 + dt + 1.6);
      o.connect(g).connect(master);
      o.start(t0 + dt);
      o.stop(t0 + dt + 1.7);
    }
  });
}

/* смайлы */
const panel = $('emoji-panel');
const VIDEO_REACTS = ['❤️', '😂', '😮', '😭', '🔥', '🥰'];
const DEFAULT_FREQ = ['❤️', '😂', '🥰', '😭', '🔥', '👍', '😍', '😘'];
function emojiUse() { return store('vmeste.emojiUse') || {}; }
function frequentEmojis() {
  const use = emojiUse();
  const top = Object.entries(use).sort((a, b) => b[1] - a[1]).map(([e]) => e).slice(0, 8);
  for (const e of DEFAULT_FREQ) if (top.length < 8 && !top.includes(e)) top.push(e);
  return top;
}
function renderEmojiPanel() {
  panel.innerHTML = '';
  const label = (t) => panel.appendChild(el('div', 'ep-label', t));
  const btn = (em, react) => {
    const b = el('button', react ? 'ep-react' : null, em);
    b.type = 'button';
    if (react) b.dataset.react = em;
    panel.appendChild(b);
  };
  label('Часто');
  frequentEmojis().forEach((e) => btn(e));
  label('Реакция на видео — всплывёт у всех');
  VIDEO_REACTS.forEach((e) => btn(e, true));
  label('Все смайлы');
  EMOJIS.forEach((e) => btn(e));
}
renderEmojiPanel();
panel.addEventListener('pointerdown', (e) => e.preventDefault()); // не забирать фокус
panel.addEventListener('click', (e) => {
  const b = e.target.closest('button');
  if (!b) return;
  if (b.dataset.react) { send({ t: 'reaction', emoji: b.dataset.react }); return; }
  const use = emojiUse();
  use[b.textContent] = (use[b.textContent] || 0) + 1;
  store('vmeste.emojiUse', use);
  const input = $('msg-input');
  const s = input.selectionStart ?? input.value.length;
  const en = input.selectionEnd ?? input.value.length;
  input.value = input.value.slice(0, s) + b.textContent + input.value.slice(en);
  const p = s + b.textContent.length;
  try { input.setSelectionRange(p, p); } catch {}
});
$('btn-emoji').onclick = () => {
  panel.hidden = !panel.hidden;
  if (!panel.hidden) { renderEmojiPanel(); $('msg-input').blur(); scrollChat(); }
};
// открыли клавиатуру — как в Rave, сразу показываем последние сообщения
$('msg-input').addEventListener('focus', () => {
  panel.hidden = true;
  stickBottom = true;
  for (const ms of [60, 300, 600]) setTimeout(() => { if (stickBottom) scrollChat(true); }, ms);
});
// Клавиатура открыта — нижний отступ под полоску «домой» не нужен (она под клавиатурой)
$('msg-input').addEventListener('focus', () => setTimeout(updateKbClass, 350));
$('msg-input').addEventListener('blur', updateKbClass);

/* ---------------- выбор видео ---------------- */
function openSheet() {
  $('url-form').hidden = !$('url-input').value; // поле ссылки — только по кнопке «Ссылка»
  $('sheet').hidden = false;
  renderUploads(); renderQueue(); renderQueueControls();
}
function closeSheet() { $('sheet').hidden = true; }
$('btn-pick').onclick = openSheet;
$('btn-pick-empty').onclick = openSheet;
$('sheet').addEventListener('click', (e) => { if (e.target.dataset.close != null) closeSheet(); });

/* ---------------- очередь ---------------- */
const YT_ID = /^[\w-]{11}$/;
const ytThumb = (id) => `https://i.ytimg.com/vi/${id}/mqdefault.jpg`;

function queueTitle(src) {
  return prettyTitle(src?.title) || (src?.kind === 'youtube' ? 'Видео YouTube' : 'Видео');
}

function queueAdd(source) {
  if (!send({ t: 'queue', op: 'add', source })) return toast('Нет связи, пробую переподключиться…');
  // сервер сразу включает, если сейчас ничего не играет
  if (room?.state?.source) toast(`Добавлено в очередь (№${(room.queue?.length || 0) + 1})`);
  else toast(`Включаю: ${queueTitle(source)}`);
}

function playNow(source) {
  if (!send({ t: 'source', source })) return toast('Нет связи, пробую переподключиться…');
}

// Кнопки поверх видео и в поле ссылки зависят от того, играет ли что-то и есть ли очередь
function renderQueueControls() {
  const playing = !!room?.state?.source;
  const n = room?.queue?.length || 0;
  $('btn-next').hidden = !(playing && n);
  const badge = $('pick-badge');
  badge.hidden = !n;
  badge.textContent = n > 99 ? '99+' : String(n);
  $('btn-pick').classList.toggle('has-badge', !!n);
  $('btn-url-queue').hidden = !playing;
  const watch = $('btn-url-watch');
  watch.textContent = playing ? 'Включить сейчас' : 'Смотреть';
  watch.classList.toggle('primary', !playing);
}

function renderQueue() {
  if (!room) return;
  renderQueueControls();
  const q = room.queue || [];
  const box = $('queue-box');
  box.hidden = !q.length;
  $('queue-title').textContent = `Очередь (${q.length})`;
  if ($('sheet').hidden) return;
  const ul = $('queue-list');
  ul.innerHTML = '';
  q.forEach((item, i) => {
    const src = item.source || {};
    const li = el('li', 'q-row');
    const th = el('div', 'q-thumb');
    if (src.kind === 'youtube' && YT_ID.test(src.videoId || '')) {
      const img = el('img');
      img.loading = 'lazy';
      img.referrerPolicy = 'no-referrer';
      img.alt = '';
      img.src = ytThumb(src.videoId);
      th.appendChild(img);
    } else th.textContent = '🎬';
    li.appendChild(th);
    const info = el('div', 'q-info');
    info.appendChild(el('div', 'q-title', queueTitle(src)));
    if (item.by?.name) info.appendChild(el('div', 'q-by', `добавил(а) ${item.by.name}`));
    li.appendChild(info);
    const acts = el('div', 'q-acts');
    const btn = (label, aria, fn, disabled) => {
      const b = el('button', 'q-btn', label);
      b.type = 'button';
      b.setAttribute('aria-label', aria);
      b.disabled = !!disabled;
      b.onclick = fn;
      acts.appendChild(b);
    };
    btn('▶', 'Включить сейчас', () => send({ t: 'queue', op: 'play', id: item.id }));
    btn('↑', 'Выше', () => send({ t: 'queue', op: 'move', id: item.id, to: i - 1 }), i === 0);
    btn('↓', 'Ниже', () => send({ t: 'queue', op: 'move', id: item.id, to: i + 1 }), i === q.length - 1);
    btn('✕', 'Убрать из очереди', () => send({ t: 'queue', op: 'remove', id: item.id }));
    li.appendChild(acts);
    ul.appendChild(li);
  });
}

$('btn-queue-clear').onclick = () => {
  if (!room?.queue?.length) return;
  if (confirm(`Очистить очередь (${room.queue.length})?`)) send({ t: 'queue', op: 'clearAll' });
};
$('btn-next').onclick = () => {
  if (!room?.queue?.length) return;
  send({ t: 'next' });
  poke();
};

$('url-form').onsubmit = async (e) => {
  e.preventDefault();
  const mode = e.submitter?.value || (room?.state?.source ? 'queue' : 'watch');
  const url = $('url-input').value.trim();
  if (!url) return toast('Вставь ссылку');
  if (!/^https?:\/\//i.test(url)) return toast('Ссылка должна начинаться с http(s)://');
  const yt = parseYouTube(url);
  if ((mode === 'watch' || mode === 'queue') && (yt || isDirectVideo(url))) {
    const source = yt ? { kind: 'youtube', videoId: yt } : { kind: 'url', url, title: decodeURIComponent(url.split('/').pop().split('?')[0]).slice(0, 120) };
    if (mode === 'queue') queueAdd(source); else playNow(source);
    $('url-input').value = '';
    if (mode === 'watch') closeSheet();
    return;
  }
  try {
    await api('POST', '/api/fetch', { room: room.code, clientId, url });
    toast('Сервер скачивает видео…');
    $('url-input').value = '';
  } catch (err) {
    toast(err.status === 429 ? 'Сервер уже скачивает другое видео, подожди немного' : err.message, 4000);
  }
};

// Видео через Telegram-бота: Telegram сам догружает большие файлы в фоне.
let tgInfo = null;
api('GET', '/api/tg/info')
  .then((r) => { tgInfo = r; $('tg-send').hidden = !r?.enabled; })
  .catch(() => {});

$('btn-tg-send').onclick = async () => {
  if (!room || !tgInfo?.enabled) return;
  try {
    const { url } = await api('POST', '/api/tg/room-link', { ...ident(), room: room.code });
    if (!/^https:\/\/t\.me\//.test(url || '')) throw new Error('неожиданный ответ сервера');
    toast('Отправь боту видео — оно появится здесь у обоих', 5000);
    openExternal(url);
  } catch (e) {
    toast(e.status === 503 ? 'Telegram-бот сейчас недоступен' : `Не удалось: ${e.message}`, 4000);
  }
};

$('file-input').addEventListener('click', suppressAutoPip);
// Несколько файлов — по очереди, в «человеческом» порядке имён: «Серия 2» раньше «Серия 10»
const byName = new Intl.Collator('ru', { numeric: true, sensitivity: 'base' }).compare;
let uploadChain = Promise.resolve();
$('file-input').onchange = (e) => {
  const files = [...e.target.files].sort((a, b) => byName(a.name, b.name));
  e.target.value = '';
  if (!files.length) return;
  if (files.length > 1) toast(`Загружаю ${files.length} файла(ов) по очереди`, 3500);
  for (const f of files) uploadChain = uploadChain.then(() => uploadFile(f)).catch(() => {});
};

/* ---------------- поиск по YouTube ---------------- */
const ytPanel = $('yt-panel');
const ytInput = $('yt-q');
let ytToken = 0;
let ytTimer = null;
let ytListItems = [];

function openYt() {
  ytPanel.hidden = false;
  // «назад» на Android/iOS закрывает панель, а не уходит из комнаты
  history.pushState({ ytPanel: true }, '', location.pathname);
  let last = '';
  try { last = sessionStorage.getItem('vmeste.ytq') || ''; } catch {}
  if (!ytInput.value && last) { ytInput.value = last; runYt(last); }
  setTimeout(() => ytInput.focus(), 50);
}
function hideYt() { ytPanel.hidden = true; ytInput.blur(); }

// В приложении: настоящий YouTube со своим аккаунтом, оттуда «Поделиться» → «Вместе»
if (native) {
  $('yt-app').hidden = false;
  $('yt-app-hint').textContent = platform === 'android'
    ? 'Выбери видео в YouTube → «Поделиться» → «Вместе». Оно встанет сюда (или в очередь).'
    : 'Выбери видео в YouTube → «Поделиться» → команда «Вместе». Оно встанет сюда (или в очередь).';
}
$('btn-open-yt-app').onclick = () => {
  const url = platform === 'ios' ? 'youtube://' : 'https://www.youtube.com/';
  suppressAutoPip();
  const launcher = window.Capacitor?.Plugins?.AppLauncher;
  if (launcher?.openUrl) launcher.openUrl({ url }).catch(() => { location.href = 'https://www.youtube.com/'; });
  else location.href = url;
};
function closeYt() {
  if (ytPanel.hidden) return;
  if (history.state?.ytPanel) history.back(); else hideYt();
}
window.addEventListener('popstate', () => { if (!ytPanel.hidden) hideYt(); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape' && !ytPanel.hidden) closeYt(); });
$('btn-yt').onclick = openYt;
// «Ссылка» раскрывает поле ввода прямо в листе
$('btn-link').onclick = () => {
  const f = $('url-form');
  f.hidden = !f.hidden;
  if (!f.hidden) setTimeout(() => $('url-input').focus(), 50);
};
$('yt-close').onclick = closeYt;

ytInput.addEventListener('input', () => {
  clearTimeout(ytTimer);
  ytTimer = setTimeout(() => runYt(ytInput.value), 500);
});
$('yt-form').onsubmit = (e) => {
  e.preventDefault();
  clearTimeout(ytTimer);
  ytInput.blur();
  runYt(ytInput.value);
};

function ytListUrl(raw) {
  try {
    const u = new URL(raw);
    const host = u.hostname.replace(/^(www|m|music)\./, '');
    if (host !== 'youtube.com' && host !== 'youtu.be') return false;
    return u.searchParams.has('list') || /^\/(playlist|@|channel\/|c\/|user\/)/.test(u.pathname);
  } catch { return false; }
}

function ytStatus(text) { $('yt-status').textContent = text || ''; }

function ytSkeletons() {
  const box = $('yt-results');
  box.innerHTML = '';
  for (let i = 0; i < 6; i++) {
    const c = el('div', 'yt-card skel');
    c.appendChild(el('div', 'yt-thumb'));
    const info = el('div', 'yt-info');
    info.appendChild(el('div', 'skel-line'));
    info.appendChild(el('div', 'skel-line short'));
    c.appendChild(info);
    box.appendChild(c);
  }
}

function ytDuration(d) {
  if (typeof d === 'number' && d > 0) return fmt(d);
  if (typeof d === 'string' && d.trim()) return d.trim().slice(0, 10);
  return '';
}

function ytSource(it) { return { kind: 'youtube', videoId: it.videoId, title: String(it.title || '').slice(0, 200) }; }

function ytCard(it) {
  const c = el('div', 'yt-card');
  const th = el('div', 'yt-thumb');
  const img = el('img');
  img.loading = 'lazy';
  img.referrerPolicy = 'no-referrer';
  img.alt = '';
  img.src = /^https:\/\/i\d?\.ytimg\.com\//.test(it.thumb || '') ? it.thumb : ytThumb(it.videoId);
  th.appendChild(img);
  if (it.live) th.appendChild(el('span', 'yt-badge live', 'LIVE'));
  else if (ytDuration(it.duration)) th.appendChild(el('span', 'yt-badge', ytDuration(it.duration)));
  c.appendChild(th);
  const info = el('div', 'yt-info');
  info.appendChild(el('div', 'yt-title', it.title || 'Видео YouTube'));
  if (it.channel) info.appendChild(el('div', 'yt-ch', it.channel));
  const acts = el('div', 'yt-acts');
  const watch = el('button', 'btn primary small', 'Смотреть');
  watch.type = 'button';
  watch.onclick = () => {
    playNow(ytSource(it));
    closeYt();
    closeSheet();
  };
  const add = el('button', 'btn small', '+ В очередь');
  add.type = 'button';
  add.onclick = () => queueAdd(ytSource(it));
  acts.append(watch, add);
  info.appendChild(acts);
  c.appendChild(info);
  return c;
}

function ytRender(items) {
  const box = $('yt-results');
  box.innerHTML = '';
  const ok = (items || []).filter((it) => YT_ID.test(it?.videoId || ''));
  for (const it of ok) box.appendChild(ytCard(it));
  ytStatus(ok.length ? '' : 'Ничего не нашлось');
  return ok;
}

function ytError(e) {
  if (e.status === 429) return 'Слишком много запросов — подожди немного';
  if (e.status === 502) return e.data?.error || 'YouTube не ответил, попробуй ещё раз';
  return e.data?.error || e.message || 'Не получилось';
}

async function runYt(raw) {
  const q = String(raw || '').trim();
  const token = ++ytToken;
  $('yt-list-head').hidden = true;
  ytListItems = [];
  try { sessionStorage.setItem('vmeste.ytq', q); } catch {}
  if (!q) { $('yt-results').innerHTML = ''; ytStatus(''); return; }

  if (/^https?:\/\//i.test(q)) {
    if (ytListUrl(q)) {
      ytSkeletons();
      ytStatus('');
      try {
        const r = await api('GET', `/api/yt/list?url=${encodeURIComponent(q)}`);
        if (token !== ytToken) return;
        ytListItems = ytRender(r.items);
        if (ytListItems.length) {
          $('yt-list-title').textContent = r.title || 'Плейлист';
          $('yt-add-all').textContent = `Всё в очередь (${ytListItems.length})`;
          $('yt-list-head').hidden = false;
        }
      } catch (e) {
        if (token !== ytToken) return;
        $('yt-results').innerHTML = '';
        ytStatus(ytError(e));
      }
      return;
    }
    const id = parseYouTube(q);
    if (id) { ytRender([{ videoId: id, title: 'Видео по ссылке' }]); return; }
    $('yt-results').innerHTML = '';
    ytStatus('Это не ссылка YouTube — вставь её в поле ссылки в списке «Что смотрим?»');
    return;
  }

  ytSkeletons();
  ytStatus('');
  try {
    const r = await api('GET', `/api/yt/search?q=${encodeURIComponent(q)}`);
    if (token !== ytToken) return;
    ytRender(r.items);
  } catch (e) {
    if (token !== ytToken) return;
    $('yt-results').innerHTML = '';
    ytStatus(ytError(e));
  }
}

$('yt-add-all').onclick = () => {
  if (!ytListItems.length) return;
  const sources = ytListItems.map(ytSource);
  if (!send({ t: 'queue', op: 'addMany', sources })) return toast('Нет связи, пробую переподключиться…');
  toast(`В очередь добавлено: ${sources.length}`);
  closeYt();
};

let wakeLock = null;
async function holdWake(on) {
  try {
    if (on && !wakeLock && navigator.wakeLock) {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => { wakeLock = null; });
    } else if (!on && wakeLock) { await wakeLock.release(); wakeLock = null; }
  } catch {}
}
document.addEventListener('visibilitychange', () => {
  if (!document.hidden && [...localUploads.values()].some((u) => u.state === 'active')) holdWake(true);
});

function putChunk(url, blob, onProgress) {
  return new Promise((resolve, reject) => {
    const x = new XMLHttpRequest();
    x.open('PUT', url);
    x.timeout = 120000;
    x.upload.onprogress = (e) => onProgress(e.loaded);
    x.onload = () => {
      let data = {};
      try { data = JSON.parse(x.responseText); } catch {}
      if (x.status === 200 || x.status === 409) resolve({ status: x.status, ...data });
      else reject(Object.assign(new Error(data.error || `Ошибка ${x.status}`), { status: x.status }));
    };
    x.onerror = () => reject(Object.assign(new Error('network'), { network: true }));
    x.ontimeout = () => reject(Object.assign(new Error('timeout'), { network: true }));
    x.send(blob);
  });
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const visible = () => document.hidden
  ? new Promise((r) => document.addEventListener('visibilitychange', function f() {
    if (!document.hidden) { document.removeEventListener('visibilitychange', f); r(); }
  }))
  : Promise.resolve();

async function uploadFile(file) {
  if (!room) return;
  const code = room.code;
  let init;
  try {
    init = await api('POST', '/api/upload/init', { room: code, clientId, name: file.name, size: file.size });
  } catch (e) { return toast(e.message, 5000); }
  const u = { file, size: file.size, received: init.received || 0, sent: 0, title: file.name.replace(/\.[^.]+$/, ''), state: 'active' };
  localUploads.set(init.mediaId, u);
  renderUploads();
  holdWake(true);
  let chunk = init.chunk || 8 * 1024 * 1024;
  let fails = 0;
  while (u.received < u.size && u.state === 'active') {
    await visible();
    const end = Math.min(u.size, u.received + chunk);
    try {
      const r = await putChunk(`/api/upload/${init.mediaId}?offset=${u.received}`, file.slice(u.received, end), (n) => { u.sent = n; renderUploads(); });
      u.received = r.received;
      u.sent = 0;
      fails = 0;
    } catch (e) {
      u.sent = 0;
      if (!e.network) {
        u.state = 'error';
        u.error = e.message;
        break;
      }
      fails++;
      // медленная сеть: сервер рвёт кусок через 120 с — уменьшаем кусок
      if (fails >= 2) chunk = Math.max(1024 * 1024, chunk >> 1);
      renderUploads();
      await sleep(Math.min(15000, 1000 * fails));
      try {
        const st = await api('GET', `/api/upload/${init.mediaId}`);
        u.received = st.received;
      } catch (e2) {
        if (e2.status === 404) { u.state = 'error'; u.error = 'Загрузка сброшена сервером — начни заново'; break; }
      }
    }
    renderUploads();
  }
  if (u.state === 'active') u.state = 'done';
  if (u.state === 'error') toast(u.error, 5000);
  renderUploads();
  if (![...localUploads.values()].some((x) => x.state === 'active')) holdWake(false);
}

const STATUS = {
  uploading: 'загружается',
  downloading: 'сервер скачивает',
  processing: 'обрабатывается',
  ready: 'готово',
  error: 'ошибка',
};

const ACTIVE = new Set(['uploading', 'downloading', 'processing']);
const stripShown = new Set(); // mediaId, которые были видны в полосе прогресса

function stripLabel(s) {
  if (s.status === 'uploading') return 'загружается';
  if (s.status === 'downloading') return s.via === 'telegram' ? 'скачивается из Telegram' : 'сервер скачивает';
  return 'обрабатывается';
}

function renderProgressStrip(items) {
  const box = $('progress-strip');
  const active = items.filter((s) => ACTIVE.has(s.status));
  box.innerHTML = '';
  box.hidden = !active.length;
  for (const s of active.slice(0, 2)) {
    stripShown.add(s.mediaId);
    const row = el('div', 'ps-row');
    const pct = Math.floor((s.progress || 0) * 100);
    const who = s.by?.name ? `${s.by.name}: ` : '';
    row.appendChild(el('div', 'ps-text', `${who}«${s.title || 'видео'}» — ${stripLabel(s)}${pct ? ` ${pct}%` : ''}`));
    const bar = el('div', 'bar');
    const i = el('i');
    i.style.width = `${pct}%`;
    bar.appendChild(i);
    row.appendChild(bar);
    box.appendChild(row);
  }
  if (active.length > 2) box.appendChild(el('div', 'ps-more', `+${active.length - 2}`));
}

function renderUploads() {
  if (!room) return;
  const items = new Map();
  for (const [id, s] of room.uploads) items.set(id, { ...s });
  for (const [id, l] of localUploads) {
    const s = items.get(id) || { mediaId: id, title: l.title, status: 'uploading', progress: 0, by: { name: profile?.name } };
    if (l.state === 'active') {
      s.status = 'uploading';
      s.progress = (l.received + l.sent) / l.size;
      s.local = true;
    } else if (l.state === 'error' && s.status !== 'ready') {
      s.status = 'error';
      s.error = l.error;
    }
    items.set(id, s);
  }
  renderProgressStrip([...items.values()]);
  const ul = $('uploads');
  if (!ul || $('sheet').hidden) return;
  ul.innerHTML = '';
  const arr = [...items.values()].reverse().slice(0, 8);
  for (const s of arr) {
    const li = el('li');
    const top = el('div', 'u-top');
    top.appendChild(el('span', 'u-title', prettyTitle(s.title) || 'Видео'));
    let label = STATUS[s.status] || s.status;
    if (s.status === 'error' && s.error) label = s.error;
    else if (s.status !== 'ready' && s.progress) label += ` ${Math.floor(s.progress * 100)}%`;
    top.appendChild(el('span', 'u-status' + (s.status === 'error' ? ' err' : ''), label));
    li.appendChild(top);
    if (s.status !== 'ready' && s.status !== 'error') {
      const bar = el('div', 'bar');
      const i = el('i');
      i.style.width = `${Math.round((s.progress || 0) * 100)}%`;
      bar.appendChild(i);
      li.appendChild(bar);
    }
    if (s.status === 'ready') {
      const playingThis = room.state?.source?.mediaId === s.mediaId;
      if (!playingThis) {
        const b = el('button', 'btn small', 'Включить снова');
        b.onclick = () => {
          send({ t: 'source', source: { kind: 'url', url: `${location.origin}/media/${s.mediaId}.mp4`, title: s.title } });
          closeSheet();
        };
        li.appendChild(b);
      }
    }
    ul.appendChild(li);
  }
}

/* ---------------- приглашение ---------------- */
$('btn-share').onclick = async () => {
  if (!room) return;
  const url = `${location.origin}/r/${room.code}`;
  try {
    if (navigator.share) { await navigator.share({ title: 'Вместе', text: 'Смотрим вместе 🍿', url }); return; }
  } catch (e) { if (e.name === 'AbortError') return; }
  try { await navigator.clipboard.writeText(url); toast('Ссылка скопирована'); } catch { toast(url, 6000); }
};
$('btn-back').onclick = () => go('/');

/* ---------------- нативное приложение: ссылки и обновления ---------------- */
const SOURCE_URL = 'https://vmeste.20tps.bond/sidestore.json';

function openDeepLink(raw) {
  if (!raw) return;
  let u;
  try { u = new URL(raw); } catch { return; }
  if (u.protocol !== 'vmeste:') return;
  if (u.host === 'share') {
    const link = u.searchParams.get('url') || '';
    if (/^https?:\/\//i.test(link) && link.length <= 2048) receiveShared(link);
    return;
  }
  if (u.host !== 'r') return;
  const code = u.pathname.replace(/^\/+|\/+$/g, '').toLowerCase();
  if (ROOM_RE.test(code)) go(`/r/${code}`);
}

// «Поделиться» из YouTube и др. → в текущую комнату (или в последнюю недавнюю): играет что-то — в очередь
let pendingShare = null;
function receiveShared(link) {
  pendingShare = link;
  if (room?.you) return flushShared();
  const last = recents()[0]?.code;
  if (!room && last) go(`/r/${last}`);
  else if (!room) toast('Открой комнату — и видео встанет туда', 5000);
}
function flushShared() {
  const link = pendingShare;
  pendingShare = null;
  if (!link || !room) return;
  const yt = parseYouTube(link);
  if (yt) return queueAdd({ kind: 'youtube', videoId: yt });
  if (isDirectVideo(link)) return queueAdd({ kind: 'url', url: link, title: decodeURIComponent(link.split('/').pop().split('?')[0]).slice(0, 120) });
  api('POST', '/api/fetch', { room: room.code, clientId, url: link })
    .then(() => toast('Сервер скачивает видео — оно появится в комнате'))
    .catch((e) => toast(e.status === 429 ? 'Сервер уже скачивает другое видео, пришли позже' : e.message, 4000));
}

let latestApp = null;

async function checkAppUpdate() {
  if (!native || !CapApp?.getInfo || (platform !== 'ios' && platform !== 'android')) return;
  try {
    const [info, latest] = await Promise.all([CapApp.getInfo(), api('GET', `/api/app/${platform}`)]);
    const banner = $('app-banner');
    const newer = latest?.build && Number(latest.build) > Number(info.build);
    if (!newer || store('vmeste.updateDismissed') === `${platform}:${latest.build}`) { banner.hidden = true; return; }
    latestApp = latest;
    $('app-banner-text').textContent = `Вышло обновление ${latest.version}`;
    $('app-banner-update').textContent = platform === 'android' ? 'Установить' : 'Обновить';
    banner.dataset.build = `${platform}:${latest.build}`;
    banner.hidden = false;
  } catch {}
}
$('app-banner-update').onclick = () => {
  if (platform === 'android') {
    // APK скачивает и ставит системный браузер/установщик, не WebView
    suppressAutoPip();
    const url = latestApp?.url || 'https://vmeste.20tps.bond/dl/android/latest.apk';
    const launcher = window.Capacitor?.Plugins?.AppLauncher;
    if (launcher?.openUrl) launcher.openUrl({ url }).catch(() => { location.href = url; });
    else location.href = url;
    toast('Скачивается обновление — потом нажми «Установить»', 5000);
  } else {
    location.href = 'sidestore://';
  }
};
$('app-banner-close').onclick = () => {
  store('vmeste.updateDismissed', $('app-banner').dataset.build || '');
  $('app-banner').hidden = true;
};

function renderAutoUpdateCard() {
  $('autoupdate-card').hidden = platform !== 'ios' || !!store('vmeste.sourceAdded');
}
$('btn-add-source').onclick = () => {
  store('vmeste.sourceAdded', 1);
  renderAutoUpdateCard();
  location.href = `sidestore://source?url=${encodeURIComponent(SOURCE_URL)}`;
};
$('btn-source-later').onclick = () => {
  store('vmeste.sourceAdded', 1);
  renderAutoUpdateCard();
};

// iOS-приложение: убираем панель «⌃ ⌄ ✓» над клавиатурой — она только съедает место
if (platform === 'ios') window.Capacitor?.Plugins?.Keyboard?.setAccessoryBarVisible?.({ isVisible: false })?.catch?.(() => {});

if (native && CapApp) {
  try {
    CapApp.addListener('appUrlOpen', ({ url }) => openDeepLink(url));
    CapApp.addListener('resume', () => checkAppUpdate());
    CapApp.getLaunchUrl?.().then((r) => openDeepLink(r?.url)).catch(() => {});
  } catch {}
  checkAppUpdate();
}

/* ---------------- старт ---------------- */
if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {});
fitViewport();
route();
