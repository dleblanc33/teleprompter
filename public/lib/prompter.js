// Renders the script and scrolls it with a CSS transform driven by rAF.
// Used by the iPad display and by the controller's live preview (same code => same wrapping).
import { follow } from '/shared/timing.js';
import { parseScript, hashText } from '/shared/script.js';
import { DEFAULT_SETTINGS, sanitizeSettings } from '/shared/settings.js';

export class Prompter {
  /**
   * @param {HTMLElement} root  element to render into (gets class tp-root)
   * @param {{serverNow:()=>number}} clock
   * @param {{ignoreFlip?:boolean, win?:Window, dim?:{band:number,ramp:number}}} opts ignoreFlip: never mirror/flip
   *   (controller preview stays readable); win: the window the root lives in, when it is not this one (a floating
   *   window has its own animation frames and observers); dim: the clear band and the fade ramp around the reading
   *   line, in line heights (the default keeps about one line clear each way)
   */
  constructor(root, clock, { ignoreFlip = false, win = window, dim = { band: 0.9, ramp: 2.2 } } = {}) {
    this.ignoreFlip = ignoreFlip;
    this.win = win;
    this.dimShape = dim;
    this.root = root;
    this.clock = clock;
    root.classList.add('tp-root');
    root.innerHTML =
      '<div class="tp-wrap"><div class="tp-inner"><div class="tp-text"></div></div>' +
      '<div class="tp-dim"></div><div class="tp-marker"><i></i></div><div class="tp-count"></div></div>';
    this.wrap = root.querySelector('.tp-wrap');
    this.inner = root.querySelector('.tp-inner');
    this.text = root.querySelector('.tp-text');
    this.dim = root.querySelector('.tp-dim');
    this.marker = root.querySelector('.tp-marker');
    this.countEl = root.querySelector('.tp-count');

    this.parsed = parseScript('');
    this.settings = { ...DEFAULT_SETTINGS };
    this.model = { playing: false, wpm: 140, pos: 0, t: 0, ease: 0 };
    this.cur = null; // displayed position (words)
    this.xs = []; // knot word positions (line centers)
    this.ys = []; // knot y (px, line center)
    this.spans = [];
    this._lastY = NaN;
    this._lastFrame = 0;
    this._running = false;
    this.forced = null; // Set of word indices that start a line (copied from the real display)
    this.lineStarts = []; // measured: first word index of each visual line
    this.onLayout = null; // (starts, sig) => void; called when the measured line breaks change
    this._sentLayout = '';

    this._applySettings();
    if (typeof win.ResizeObserver !== 'undefined') {
      new win.ResizeObserver(() => this.resize()).observe(root);
    }
    win.addEventListener('orientationchange', () => setTimeout(() => this.resize(), 250));
    win.document.fonts?.ready?.then(() => this._measure());
  }

  get total() {
    return this.parsed.words.length;
  }

  setContent(textOrParsed) {
    this.parsed = typeof textOrParsed === 'string' ? parseScript(textOrParsed) : textOrParsed;
    this.forced = null; // forced breaks belong to the old text
    this._render();
  }

  setSettings(s) {
    const old = this.settings;
    this.settings = sanitizeSettings(s, this.settings);
    const rewrap = old.fontSize !== this.settings.fontSize || old.lineHeight !== this.settings.lineHeight || old.margin !== this.settings.margin;
    this._applySettings();
    if (rewrap && this.forced) {
      this.forced = null; // breaks measured at the old size no longer apply
      this._render();
      return;
    }
    this._measure();
  }

  /** Identifies text + the settings that affect wrapping + box size; layouts only apply on a match. */
  layoutSig() {
    const s = this.settings;
    return [hashText(this.parsed.text), s.fontSize, s.lineHeight, s.margin, this.root.clientWidth, this.root.clientHeight].join('|');
  }

  /** Force the line breaks measured on another device (null = natural wrapping). */
  setForcedBreaks(starts) {
    const next = starts ? new Set(starts) : null;
    const same = (!next && !this.forced) || (next && this.forced && next.size === this.forced.size && [...next].every((x) => this.forced.has(x)));
    if (same) return;
    this.forced = next;
    this._render();
  }

  emitLayout(force = false) {
    if (!this.onLayout || this.forced || !this.lineStarts.length) return;
    const sig = this.layoutSig();
    const key = sig + '#' + this.lineStarts.join(',');
    if (!force && key === this._sentLayout) return;
    this._sentLayout = key;
    this.onLayout(this.lineStarts, sig);
  }

  setModel(m) {
    this.model = { ...m };
  }

  setCountdown(n) {
    if (n == null || n <= 0) {
      this.countEl.classList.remove('on');
      return;
    }
    this.countEl.textContent = String(Math.ceil(n));
    this.countEl.classList.add('on');
  }

  resize() {
    this._applySettings();
    this._measure();
  }

  start() {
    if (this._running) return;
    this._running = true;
    this._lastFrame = 0;
    const frame = (ts) => {
      if (!this._running) return;
      const dt = this._lastFrame ? (ts - this._lastFrame) / 1000 : 0;
      this._lastFrame = ts;
      this.cur = follow(this.cur, this.model, this.clock.serverNow(), dt, this.total);
      this._paint();
      this.win.requestAnimationFrame(frame);
    };
    this.win.requestAnimationFrame(frame);
  }

  stop() {
    this._running = false;
  }

  _applySettings() {
    const s = this.settings;
    const w = this.root.clientWidth || 1;
    const h = this.root.clientHeight || 1;
    const st = this.root.style;
    st.setProperty('--tp-fs', s.fontSize + 'px');
    st.setProperty('--tp-lh', String(s.lineHeight));
    st.setProperty('--tp-margin', s.margin + '%');
    st.setProperty('--tp-vmin', Math.min(w, h) / 100 + 'px');
    const mx = !this.ignoreFlip && s.mirror ? -1 : 1;
    const fy = !this.ignoreFlip && s.flip ? -1 : 1;
    this.wrap.style.transform = `scale(${mx}, ${fy})`;
    this.marker.style.top = s.readLine * h + 'px';
    this.marker.classList.toggle('on', !!s.marker);
    // Focus dim: the script above and below the reading line is darkened, with a clear band (about one line each
    // way) and a soft ramp, so the eyes are drawn to the line being read. Inside .tp-wrap, so it follows mirror/flip.
    const lineH = s.fontSize * s.lineHeight;
    const readY = s.readLine * h;
    const band = lineH * this.dimShape.band;
    const ramp = lineH * this.dimShape.ramp;
    const a = s.dimOpacity;
    const px = (v) => Math.max(0, Math.round(v * 10) / 10) + 'px';
    this.dim.style.display = a > 0 ? 'block' : 'none';
    this.dim.style.background = `linear-gradient(to bottom, rgba(0,0,0,${a}) 0, rgba(0,0,0,${a}) ${px(readY - band - ramp)}, rgba(0,0,0,0) ${px(readY - band)}, rgba(0,0,0,0) ${px(readY + band)}, rgba(0,0,0,${a}) ${px(readY + band + ramp)}, rgba(0,0,0,${a}) 100%)`;
    this._lastY = NaN;
  }

  _render() {
    const { words, lines } = this.parsed;
    const frag = document.createDocumentFragment();
    this.spans = new Array(words.length);
    for (const line of lines) {
      if (line.blank) {
        const g = document.createElement('div');
        g.className = 'gap';
        frag.appendChild(g);
        continue;
      }
      const p = document.createElement('p');
      let seg = p;
      for (let i = line.start; i < line.end; i++) {
        if (this.forced && (i === line.start || this.forced.has(i))) {
          seg = document.createElement('span');
          seg.className = 'ln';
          p.appendChild(seg);
        }
        const sp = document.createElement('span');
        sp.textContent = words[i].text;
        if (!words[i].spoken) sp.className = 'aside';
        else if (words[i].color) sp.style.color = words[i].color;
        this.spans[i] = sp;
        seg.appendChild(sp);
        if (i < line.end - 1 && !(this.forced && this.forced.has(i + 1))) seg.appendChild(document.createTextNode(' '));
      }
      frag.appendChild(p);
    }
    this.text.replaceChildren(frag);
    this._measure();
  }

  /** Build the position -> y map: one knot per visual line, at the line's center. */
  _measure() {
    // The preview squeezes overflowing lines with a CSS transform (see _fitForcedLines). A transformed line becomes the
    // offset parent of the words inside it, so offsetTop would be measured from that line and every knot would
    // collapse to the same y. Always measure with the transforms removed, and re-apply them afterwards.
    if (this.forced) for (const el of this.text.querySelectorAll('.ln')) el.style.transform = '';
    const xs = [];
    const ys = [];
    const starts = [];
    const spans = this.spans;
    let i = 0;
    while (i < spans.length) {
      const a = i;
      const top = spans[a].offsetTop;
      let j = a;
      while (j + 1 < spans.length && Math.abs(spans[j + 1].offsetTop - top) < 3) {
        // do not merge across source lines: a new <p> starts at a new offsetTop anyway
        if (spans[j + 1].parentNode !== spans[a].parentNode) break;
        j++;
      }
      starts.push(a);
      xs.push((a + j + 1) / 2);
      ys.push(top + spans[a].offsetHeight / 2);
      i = j + 1;
    }
    this.xs = xs;
    this.ys = ys;
    this.lineStarts = starts;
    this._fitForcedLines();
    this._lastY = NaN;
    if (this.cur != null) this._paint();
    this.emitLayout();
  }

  /**
   * The preview copies the iPad's line breaks and may not rewrap, but a different font engine can make a line
   * a little wider than it was on the iPad. Squeeze just those lines to fit, so nothing is cut off at the right.
   */
  _fitForcedLines() {
    if (!this.forced) return;
    const lines = [...this.text.querySelectorAll('.ln')];
    const cs = getComputedStyle(this.text);
    const avail = this.text.clientWidth - parseFloat(cs.paddingLeft) - parseFloat(cs.paddingRight);
    if (!(avail > 0)) return;
    for (const el of lines) el.style.transform = ''; // measure natural widths first
    const widths = lines.map((el) => el.scrollWidth); // all reads, then all writes
    lines.forEach((el, i) => {
      if (widths[i] > avail + 0.5) {
        el.style.transformOrigin = '0 50%';
        el.style.transform = `scaleX(${avail / widths[i]})`;
      }
    });
  }

  /** Scroll position that centers the visual line containing word `w` at the reading line. */
  lineMidAt(w) {
    const st = this.lineStarts;
    if (!st.length || w >= this.total) return w;
    let lo = 0;
    let hi = st.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (st[mid] <= w) lo = mid;
      else hi = mid - 1;
    }
    return this.xs[lo];
  }

  /** Inverse of yAt: the word position whose line center sits at content-y `y`. */
  posAtY(y) {
    const { xs, ys } = this;
    const n = xs.length;
    if (!n) return 0;
    if (y <= ys[0]) return xs[0];
    if (y >= ys[n - 1]) return xs[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (ys[mid] <= y) lo = mid;
      else hi = mid;
    }
    const f = (y - ys[lo]) / (ys[hi] - ys[lo]);
    return xs[lo] + f * (xs[hi] - xs[lo]);
  }

  /** Jump (no easing) to a position and hold there, e.g. while a finger drags the text. */
  holdAt(pos) {
    const p = Math.min(this.total, Math.max(0, pos));
    this.model = { playing: false, wpm: this.model.wpm, pos: p, t: this.clock.serverNow(), ease: 0 };
    this.cur = p;
    this._paint();
  }

  yAt(pos) {
    const { xs, ys } = this;
    const n = xs.length;
    if (!n) return 0;
    if (pos <= xs[0]) return ys[0];
    if (pos >= xs[n - 1]) return ys[n - 1];
    let lo = 0;
    let hi = n - 1;
    while (hi - lo > 1) {
      const mid = (lo + hi) >> 1;
      if (xs[mid] <= pos) lo = mid;
      else hi = mid;
    }
    const f = (pos - xs[lo]) / (xs[hi] - xs[lo]);
    return ys[lo] + f * (ys[hi] - ys[lo]);
  }

  _paint() {
    if (this.cur == null) return;
    const dpr = this.win.devicePixelRatio || 1;
    const readY = this.settings.readLine * (this.root.clientHeight || 1);
    const y = Math.round((readY - this.yAt(this.cur)) * dpr) / dpr;
    if (y === this._lastY) return;
    this._lastY = y;
    this.inner.style.transform = `translate3d(0, ${y}px, 0)`;
  }
}
