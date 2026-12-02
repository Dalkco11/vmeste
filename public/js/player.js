export const isIOS = /iP(hone|ad|od)/.test(navigator.userAgent) ||
  (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);

class Emitter {
  #h = {};
  on(ev, fn) { (this.#h[ev] ||= []).push(fn); return this; }
  emit(ev, ...a) { for (const fn of this.#h[ev] || []) fn(...a); }
}

function gestureError() {
  const e = new Error('Нужно касание');
  e.name = 'NotAllowedError';
  return e;
}

let hlsPromise;
function loadHls() {
  hlsPromise ||= new Promise((resolve, reject) => {
    const s = document.createElement('script');
    s.src = '/vendor/hls.min.js'; // hls.js 1.5.13
    s.onload = () => resolve(window.Hls);
    s.onerror = () => { hlsPromise = null; reject(new Error('Не удалось загрузить HLS-плеер')); };
    document.head.appendChild(s);
  });
  return hlsPromise;
}

export class HtmlPlayer extends Emitter {
  // Safari на iOS подвисает на каждом изменении playbackRate — там выравниваем только перемоткой
  canRate = !isIOS;

  constructor(video) {
    super();
    this.v = video;
    this.hls = null;
    this.pendingSeek = null;
    this.waiting = false;
    const v = video;
    v.addEventListener('loadedmetadata', () => {
      if (this.pendingSeek != null) { v.currentTime = this.pendingSeek; this.pendingSeek = null; }
      this.emit('meta');
    });
    v.addEventListener('waiting', () => { this.waiting = true; this.emit('buffering', true); });
    v.addEventListener('playing', () => { this.waiting = false; this.emit('buffering', false); this.emit('state'); });
    v.addEventListener('canplay', () => { this.waiting = false; this.emit('buffering', false); });
    // 'external' — play/pause не от приложения (окно мини-плеера, гарнитура); шлём до 'state',
    // иначе синхронизатор успеет откатить действие человека
    v.addEventListener('pause', () => {
      if (!this.recentProgrammatic && !v.ended) this.emit('external', 'pause');
      this.emit('state');
    });
    v.addEventListener('play', () => {
      if (!this.recentProgrammatic) this.emit('external', 'play');
      this.emit('state');
    });
    v.addEventListener('ended', () => this.emit('state'));
    v.addEventListener('timeupdate', () => this.emit('time'));
    v.addEventListener('durationchange', () => this.emit('meta'));
    v.addEventListener('error', () => {
      const code = v.error?.code;
      if (!v.getAttribute('src') && !this.hls) return;
      this.emit('error', code === 4
        ? 'Этот формат видео не поддерживается браузером'
        : 'Не удалось загрузить видео');
    });
  }

  async load(url) {
    this.unload();
    const isHls = /\.m3u8(\?|#|$)/i.test(url);
    if (isHls && !this.v.canPlayType('application/vnd.apple.mpegurl')) {
      const Hls = await loadHls();
      if (!Hls.isSupported()) throw new Error('HLS не поддерживается этим браузером');
      this.hls = new Hls({ maxBufferLength: 30 });
      this.hls.on(Hls.Events.ERROR, (_, d) => {
        if (d.fatal) this.emit('error', 'Поток не загружается (возможно, ссылка закрыта для встраивания)');
      });
      this.hls.loadSource(url);
      this.hls.attachMedia(this.v);
    } else {
      this.v.src = url;
      this.v.load();
    }
  }

  unload() {
    this.pendingSeek = null;
    this.waiting = false;
    if (this.hls) { this.hls.destroy(); this.hls = null; }
    if (this.v.getAttribute('src')) {
      this.v.pause();
      this.v.removeAttribute('src');
      this.v.load();
    }
    this.v.playbackRate = 1;
  }

  play() { this.progAt = performance.now(); return this.v.play(); }
  pause() { this.progAt = performance.now(); this.v.pause(); }
  /** play/pause недавно вызывало само приложение — событие не от человека */
  get recentProgrammatic() { return performance.now() - (this.progAt || 0) < 1500; }
  seek(t) {
    if (this.v.readyState < 1) { this.pendingSeek = t; return; }
    this.v.currentTime = t;
  }
  setRate(r) { if (Math.abs(this.v.playbackRate - r) > 0.001) this.v.playbackRate = r; }
  get time() { return this.pendingSeek ?? this.v.currentTime; }
  get duration() { const d = this.v.duration; return Number.isFinite(d) ? d : 0; }
  get paused() { return this.v.paused; }
  get ended() { return this.v.ended; }
  get buffering() { return this.waiting || this.v.seeking || this.v.readyState < 3; }
  get muted() { return this.v.muted; }
  set muted(m) { this.v.muted = m; }
}

let ytPromise;
function loadYouTubeApi() {
  if (window.YT?.Player) return Promise.resolve(window.YT);
  ytPromise ||= new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      ytPromise = null;
      reject(new Error('YouTube не загружается — похоже, он заблокирован. Нажми «Через сервер», и видео скачается на наш сервер.'));
    }, 12000);
    const prev = window.onYouTubeIframeAPIReady;
    window.onYouTubeIframeAPIReady = () => { clearTimeout(timer); prev?.(); resolve(window.YT); };
    const s = document.createElement('script');
    s.src = 'https://www.youtube.com/iframe_api';
    s.onerror = () => { clearTimeout(timer); ytPromise = null; reject(new Error('YouTube недоступен. Нажми «Через сервер», и видео скачается на наш сервер.')); };
    document.head.appendChild(s);
  });
  return ytPromise;
}

const YT_ERRORS = {
  2: 'Неверная ссылка на YouTube',
  5: 'YouTube не смог воспроизвести видео',
  100: 'Видео удалено или скрыто',
  101: 'Автор запретил смотреть это видео на других сайтах. Попробуй «Через сервер».',
  150: 'Автор запретил смотреть это видео на других сайтах. Попробуй «Через сервер».',
  153: 'YouTube отклонил запрос плеера. Попробуй «Через сервер».',
};

export class YouTubePlayer extends Emitter {
  canRate = false;

  constructor(host) {
    super();
    this.host = host;
    this.p = null;
    this.ready = false;
    this.st = -1;
    this.everPlayed = false;
    this.videoId = null;
    this.timeTimer = null;
  }

  async load(videoId) {
    const YT = await loadYouTubeApi();
    this.videoId = videoId;
    this.st = -1;
    if (this.p && this.ready) {
      this.p.cueVideoById(videoId);
      return;
    }
    this.host.innerHTML = '';
    const el = document.createElement('div');
    this.host.appendChild(el);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('YouTube-плеер не отвечает. Попробуй «Через сервер».')), 15000);
      this.p = new YT.Player(el, {
        videoId,
        width: '100%',
        height: '100%',
        playerVars: {
          playsinline: 1, controls: 0, disablekb: 1, rel: 0, modestbranding: 1,
          iv_load_policy: 3, fs: 0, origin: location.origin,
        },
        events: {
          onReady: () => { clearTimeout(timer); this.ready = true; this.emit('meta'); resolve(); },
          onStateChange: (e) => this.#onState(e.data),
          onError: (e) => this.emit('error', YT_ERRORS[e.data] || `Ошибка YouTube (${e.data})`),
        },
      });
    });
    clearInterval(this.timeTimer);
    this.timeTimer = setInterval(() => { if (this.st === 1) this.emit('time'); }, 500);
  }

  #onState(s) {
    this.st = s;
    if (s === 1) this.everPlayed = true;
    if (s === 1 || s === 2 || s === 0) this.emit('state');
    this.emit('buffering', s === 3);
    if (s === 1 || s === 5) this.emit('meta');
  }

  unload() {
    clearInterval(this.timeTimer);
    try { this.p?.destroy(); } catch {}
    this.p = null;
    this.ready = false;
    this.st = -1;
    this.host.innerHTML = '';
  }

  play() {
    if (!this.p || !this.ready) return Promise.reject(new Error('not ready'));
    this.p.playVideo();
    return new Promise((resolve, reject) => {
      const started = Date.now();
      const check = () => {
        if (this.st === 1) return resolve();
        if (Date.now() - started > 2500) {
          return reject(this.st === 3 ? new Error('buffering') : gestureError());
        }
        setTimeout(check, 150);
      };
      check();
    });
  }

  pause() { if (this.ready) this.p.pauseVideo(); }
  seek(t) { if (this.ready) this.p.seekTo(t, true); }
  setRate() {}
  get title() { try { return this.p?.getVideoData?.().title || ''; } catch { return ''; } }
  get time() { return this.ready ? this.p.getCurrentTime() || 0 : 0; }
  get duration() { return this.ready ? this.p.getDuration() || 0 : 0; }
  get paused() { return this.st !== 1 && this.st !== 3; }
  get ended() { return this.st === 0; }
  get buffering() { return this.st === 3 || this.st === -1; }
  get muted() { return this.ready ? this.p.isMuted() : false; }
  set muted(m) { if (this.ready) (m ? this.p.mute() : this.p.unMute()); }
}

export function sourceKey(src) {
  if (!src) return '';
  return src.kind === 'youtube' ? `yt:${src.videoId}` : `${src.kind}:${src.url}`;
}

/** Держит активный адаптер под текущий источник комнаты. */
export class PlayerHost extends Emitter {
  constructor({ video, ytHost }) {
    super();
    this.video = video;
    this.ytHost = ytHost;
    this.html = new HtmlPlayer(video);
    this.yt = new YouTubePlayer(ytHost);
    this.active = null;
    this.key = '';
    this.ready = false;
    this.loadToken = 0;
    for (const p of [this.html, this.yt]) {
      for (const ev of ['state', 'time', 'meta', 'buffering', 'error', 'external']) {
        p.on(ev, (...a) => { if (this.active === p) this.emit(ev, ...a); });
      }
    }
  }

  get kind() { return this.active === this.yt ? 'youtube' : this.active ? 'html' : null; }

  async setSource(src) {
    const key = sourceKey(src);
    if (key === this.key) return;
    this.key = key;
    const token = ++this.loadToken;
    this.ready = false;
    this.emit('loading', true);
    const next = !src ? null : src.kind === 'youtube' ? this.yt : this.html;
    if (this.active && this.active !== next) this.active.unload();
    this.active = next;
    this.video.hidden = next !== this.html;
    this.ytHost.hidden = next !== this.yt;
    if (!next) { this.emit('loading', false); this.emit('ready'); return; }
    try {
      await next.load(src.kind === 'youtube' ? src.videoId : src.url);
      if (token !== this.loadToken) return;
      this.ready = true;
      this.emit('ready');
    } catch (e) {
      if (token !== this.loadToken) return;
      this.emit('error', e.message || String(e));
    } finally {
      if (token === this.loadToken) this.emit('loading', false);
    }
  }

  play() { return this.active ? this.active.play() : Promise.resolve(); }
  pause() { this.active?.pause(); }
  seek(t) { this.active?.seek(t); }
  setRate(r) { this.active?.setRate(r); }
  get canRate() { return !!this.active?.canRate; }
  get time() { return this.active?.time ?? 0; }
  get duration() { return this.active?.duration ?? 0; }
  get paused() { return this.active ? this.active.paused : true; }
  get ended() { return !!this.active?.ended; }
  get buffering() { return !!this.active?.buffering; }
  get muted() { return !!this.active?.muted; }
  set muted(m) { if (this.active) this.active.muted = m; }
  get title() { return this.active === this.yt ? this.yt.title : ''; }
}
