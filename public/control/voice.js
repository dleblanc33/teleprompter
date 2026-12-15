// Voice tracking: Web Speech API (Chrome) -> fuzzy Tracker -> position callbacks.
import { Tracker } from '/shared/matcher.js';
import { tokenizeSpeech } from '/shared/script.js';

const SR = window.SpeechRecognition || window.webkitSpeechRecognition;

export class VoiceFollower {
  /**
   * @param {object} cb
   *   onMove({tokenPos, confidence, status})   tracker moved: ease the display there
   *   onStatus({status, confidence, tokenPos, heard, restarts, error})   UI updates
   *   onLevel(0..1), onMic(label)
   */
  constructor(cb) {
    this.cb = cb;
    this.tracker = new Tracker([]);
    this.on = false;
    this.rec = null;
    this.restarts = 0;
    this.errorCount = 0;
    this.heardText = '';
    this.resultCount = 0; // diagnostics
    this.lastResultAt = 0;
    this.level = 0;
    this.peak = 0; // loudest mic level in the last few seconds
    this._peakAt = 0;
    this._timer = null;
    this._restartTimer = null;
  }

  static get supported() {
    return !!SR;
  }

  setScript(norms) {
    this.tracker.setScript(norms);
  }

  /** Re-anchor after a manual position change. */
  setPos(tokenPos) {
    this.tracker.setPos(tokenPos, Date.now());
  }

  /**
   * Start over from tokenPos: a brand-new tracker (no confidence, no history) and a fresh recognizer
   * session, so words spoken before the reset can never pull the position back to where it was.
   */
  reset(tokenPos) {
    this.tracker = new Tracker(this.tracker.norms, this.tracker.opts);
    this.tracker.setPos(tokenPos, Date.now());
    this.heardText = '';
    this.lastResultAt = 0;
    if (this.on && this.rec) {
      this._resetting = true; // onend should restart quietly, not count as a recognizer restart
      try { this.rec.abort(); } catch { this._resetting = false; }
    }
    this._emitStatus(this.tracker.tick(Date.now()));
  }

  start(tokenPos, lang) {
    if (!SR || this.on) return;
    this.on = true;
    this.lang = lang || navigator.language || 'en-US';
    this.restarts = 0;
    this.resultCount = 0;
    this.lastResultAt = 0;
    this.errorCount = 0;
    this.error = null;
    this.tracker.setPos(tokenPos, Date.now());
    this._spawn();
    this._startMeter();
    this._timer = setInterval(() => this._tick(), 250);
    this._emitStatus(this.tracker.tick(Date.now()));
  }

  stop() {
    this.on = false;
    clearInterval(this._timer);
    clearTimeout(this._restartTimer);
    if (this.rec) {
      this.rec.onend = null;
      try { this.rec.abort(); } catch { /* ignore */ }
      this.rec = null;
    }
    this._stopMeter();
    this.heardText = '';
  }

  _spawn() {
    if (!this.on) return;
    const rec = new SR();
    rec.continuous = true;
    rec.interimResults = true;
    rec.lang = this.lang;
    rec.maxAlternatives = 1;
    rec.onresult = (e) => this._onResult(e);
    rec.onerror = (e) => this._onError(e);
    // Chrome ends sessions on its own (silence, ~60s limits, network blips): restart.
    rec.onend = () => {
      if (!this.on) return;
      if (this._resetting) this._resetting = false;
      else this.restarts++;
      const delay = Math.min(2000, 150 + this.errorCount * 250);
      this._restartTimer = setTimeout(() => this._spawn(), delay);
    };
    this.rec = rec;
    try {
      rec.start();
    } catch {
      /* InvalidStateError if already started; onend will retry */
    }
  }

  _onError(e) {
    if (e.error === 'not-allowed' || e.error === 'service-not-allowed') {
      this.error = 'Microphone permission denied. Allow it in the browser address bar, then toggle voice again.';
      this.on = false; // permanent: don't spin restarting
      clearInterval(this._timer);
      this._stopMeter();
      this._emitStatus(this.tracker.tick(Date.now()));
      return;
    }
    if (e.error === 'no-speech' || e.error === 'aborted') return; // normal; onend restarts
    this.errorCount++; // network, audio-capture, ...
    this.error = `Recognizer: ${e.error} (retrying)`;
  }

  _onResult(e) {
    this.resultCount++;
    this.lastResultAt = Date.now();
    this.errorCount = 0;
    this.error = null;
    // Newest ~24 words across the latest results (finals + the live interim).
    let words = [];
    let shown = [];
    for (let i = e.results.length - 1; i >= 0 && words.length < 24; i--) {
      const t = e.results[i][0].transcript;
      words = tokenizeSpeech(t).concat(words);
      shown = t.trim().split(/\s+/).concat(shown);
    }
    this.heardText = shown.slice(-14).join(' ');
    const r = this.tracker.update(words, Date.now());
    if (r.moved) this.cb.onMove?.({ tokenPos: r.pos, confidence: r.confidence, status: r.status });
    this._emitStatus(r);
  }

  _tick() {
    this._emitStatus(this.tracker.tick(Date.now()));
  }

  _emitStatus(r) {
    this.cb.onStatus?.({
      status: this.error && !this.on ? 'error' : r.status,
      confidence: r.confidence,
      tokenPos: r.pos,
      heard: this.heardText,
      restarts: this.restarts,
      error: this.error,
      results: this.resultCount,
      lastResultAt: this.lastResultAt,
      peak: this.peak,
    });
  }

  // Level meter on the system default input (the one Chrome's recognizer uses).
  async _startMeter() {
    try {
      this._stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      const track = this._stream.getAudioTracks()[0];
      this.cb.onMic?.(track?.label || 'default microphone');
      const ctx = new (window.AudioContext || window.webkitAudioContext)();
      this._ctx = ctx;
      const an = ctx.createAnalyser();
      an.fftSize = 512;
      ctx.createMediaStreamSource(this._stream).connect(an);
      const buf = new Uint8Array(an.fftSize);
      this._meter = setInterval(() => {
        an.getByteTimeDomainData(buf);
        let s = 0;
        for (const v of buf) s += (v - 128) * (v - 128);
        const lvl = Math.min(1, Math.sqrt(s / buf.length) / 40);
        this.level = lvl;
        const now = Date.now();
        if (lvl >= this.peak || now - this._peakAt > 3000) { this.peak = lvl; this._peakAt = now; }
        this.cb.onLevel?.(lvl);
      }, 80);
      if (!this.on) this._stopMeter();
    } catch {
      this.cb.onMic?.('unavailable');
    }
  }

  _stopMeter() {
    clearInterval(this._meter);
    this._stream?.getTracks().forEach((t) => t.stop());
    this._stream = null;
    this._ctx?.close().catch(() => {});
    this._ctx = null;
    this.cb.onLevel?.(0);
  }
}
