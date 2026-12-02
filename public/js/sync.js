/** Оценка смещения часов сервера по ping/pong (берём замеры с наименьшим RTT). */
export class Clock {
  samples = [];
  offset = 0;
  rtt = 0;

  add(c, s) {
    const now = Date.now();
    const rtt = now - c;
    if (rtt < 0 || rtt > 10000) return;
    this.samples.push({ rtt, off: s + rtt / 2 - now });
    if (this.samples.length > 12) this.samples.shift();
    const best = [...this.samples].sort((a, b) => a.rtt - b.rtt).slice(0, 4);
    const offs = best.map((x) => x.off).sort((a, b) => a - b);
    this.offset = offs[Math.floor(offs.length / 2)];
    this.rtt = best[0].rtt;
  }

  now() { return Date.now() + this.offset; }
}

export function expectedPosition(state, serverNow) {
  if (!state) return 0;
  const p = state.position + (state.playing ? ((serverNow - state.updatedAt) / 1000) * (state.rate || 1) : 0);
  return Math.max(0, p);
}


/**
 * Держит локальный плеер в позиции, которую диктует состояние комнаты.
 * hooks.onNeedGesture(bool, kind) — браузер не даёт запустить видео без касания.
 */
export class Syncer {
  constructor(host, clock, hooks = {}) {
    this.host = host;
    this.clock = clock;
    this.hooks = hooks;
    this.state = null;
    this.needGesture = false;
    this.playPending = false;
    this.lastHardSeek = 0;
    this.recentSeeks = [];
    this.lastDiff = 0;

    host.on('state', () => {
      if (this.needGesture && !host.paused) this.#setNeedGesture(false);
      this.tick();
    });
    host.on('ready', () => {
      if (this.state?.source) {
        const exp = this.expected();
        if (exp > 0.5) host.seek(exp);
      }
      this.tick();
    });
    document.addEventListener('visibilitychange', () => {
      if (!document.hidden) setTimeout(() => this.tick(), 300);
    });
    this.timer = setInterval(() => this.tick(), 1000);
  }

  setState(state) {
    this.state = state;
    this.host.setSource(state?.source || null);
    this.tick();
  }

  expected() {
    let exp = expectedPosition(this.state, this.clock.now());
    const dur = this.host.duration;
    if (dur > 0) exp = Math.min(exp, dur);
    return exp;
  }

  #setNeedGesture(v) {
    if (this.needGesture === v) return;
    this.needGesture = v;
    this.hooks.onNeedGesture?.(v, this.host.kind);
  }

  #threshold() {
    const now = performance.now();
    this.recentSeeks = this.recentSeeks.filter((t) => now - t < 30000);
    // Частые жёсткие перемотки → медленная сеть, терпим больший разрыв.
    return this.recentSeeks.length >= 3 ? 5 : 2;
  }

  #tryPlay() {
    if (this.playPending) return;
    this.playPending = true;
    this.host.play()
      .then(() => this.#setNeedGesture(false))
      .catch((e) => { if (e?.name === 'NotAllowedError') this.#setNeedGesture(true); })
      .finally(() => { this.playPending = false; });
  }

  /** Вызывать только из обработчика касания. */
  unlock() {
    const h = this.host;
    if (!this.state?.playing) { this.#setNeedGesture(false); return; }
    const exp = this.expected();
    if (Math.abs(h.time - exp) > 0.5) h.seek(exp);
    h.play()
      .then(() => this.#setNeedGesture(false))
      .catch((e) => { if (e?.name === 'NotAllowedError') this.#setNeedGesture(true); });
  }

  tick() {
    const s = this.state;
    const h = this.host;
    // свёрнуто без мини-плеера — не воюем с ОС; в мини-плеере синхронизируем дальше
    if (!s?.source || !h.ready || (document.hidden && !this.hooks.inPip?.())) return;
    const exp = this.expected();
    const now = performance.now();

    if (!s.playing) {
      h.setRate(1);
      if (!h.paused) h.pause();
      if (Math.abs(h.time - exp) > 0.4) h.seek(exp);
      if (this.needGesture) this.#setNeedGesture(false);
      return;
    }

    const dur = h.duration;
    if (h.ended || (dur > 0 && exp >= dur - 0.3)) return;
    if (this.needGesture) return;

    if (h.paused) {
      if (Math.abs(h.time - exp) > 0.5) h.seek(exp);
      this.#tryPlay();
      return;
    }

    if (h.buffering || now - this.lastHardSeek < 3000) { h.setRate(1); return; }

    const diff = h.time - exp;
    this.lastDiff = diff;
    if (Math.abs(diff) > this.#threshold()) {
      this.lastHardSeek = now;
      this.recentSeeks.push(now);
      h.setRate(1);
      h.seek(exp + (h.kind === 'youtube' ? 0.6 : 0.2));
      return;
    }
    // ступенчато и с гистерезисом: частые мелкие смены скорости дают заметные рывки
    if (h.canRate) {
      if (Math.abs(diff) > 0.4) h.setRate(diff > 0 ? 0.95 : 1.05);
      else if (Math.abs(diff) < 0.1) h.setRate(1);
    }
  }
}
