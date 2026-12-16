// The Mac prompter: the script in a small always-on-top window you park right under the Mac's camera, for recording
// talking-head videos on the MacBook itself. It follows the same playback as the iPad (and voice tracking, which
// drives it), and never changes what the iPad shows.
//
// MacView is what is drawn in the window. It is used in two places:
//  - the native window (native/MacPrompter.swift, page /macprompter): no title bar, top and center, always on top;
//  - MacPrompter below, for copies of the app without the native window: Chrome's Document Picture-in-Picture window
//    (always on top, but Chrome decides where it opens), or an ordinary small window where Chrome has none.
import { Prompter } from '/lib/prompter.js';
import { sanitizeSettings, DEFAULT_SETTINGS } from '/shared/settings.js';

const STORE = 'tp.macPrompter';
const W = 340;
const H = 96;
const FS_MIN = 16;
const FS_MAX = 40;

const ICON = {
  mic: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/></svg>',
  play: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M8 5v14l11-7z"/></svg>',
  pause: '<svg viewBox="0 0 24 24" fill="currentColor"><path d="M7 5h4v14H7zM13 5h4v14h-4z"/></svg>',
  top: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M5 4h14M12 20V9M7.5 13.5L12 9l4.5 4.5"/></svg>',
  home: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><path d="M4 8V6a2 2 0 0 1 2-2h2M4 16v2a2 2 0 0 0 2 2h2M16 4h2a2 2 0 0 1 2 2v2M16 20h2a2 2 0 0 0 2-2v-2"/><circle cx="12" cy="12" r="1.6" fill="currentColor"/></svg>',
  close: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>',
};

const NOTHING = 'Nothing to read yet. Type or paste a script in the controller.';

const loadSaved = () => {
  try {
    const v = JSON.parse(localStorage.getItem(STORE));
    if (v && typeof v === 'object') return v;
  } catch { /* ignore */ }
  return {};
};

/** The settings the little window reads with: one size of type, the reading line in the middle, the line read is clear. */
export function macSettings(fontSize) {
  return sanitizeSettings({ fontSize, lineHeight: 1.4, margin: 5, readLine: 0.5, mirror: false, flip: false, marker: false, dimOpacity: 0.6 }, DEFAULT_SETTINGS);
}

/** The script, the dimming and the fading controls, drawn into a window's document. */
export class MacView {
  /**
   * @param {{win:Window, clock:{serverNow:()=>number}, hooks:object, native?:boolean}} o
   * hooks: onTogglePlay(), onToggleVoice(), onSpeed(delta), onSeek(pos), onClose(), onHome() (native window only)
   */
  constructor({ win, clock, hooks, native = false }) {
    this.win = win;
    this.hooks = hooks;
    this.fs = Math.min(FS_MAX, Math.max(FS_MIN, Number(loadSaved().fontSize) || 18));
    this.voice = false;
    this.playing = false;
    this.wpm = 140;
    const doc = win.document;
    const root = doc.createElement('div');
    root.className = 'mp';
    root.innerHTML =
      '<div class="mp-stage"></div><div class="mp-hint"></div>' +
      `<div class="mp-mic" title="Voice tracking">${ICON.mic}</div>` +
      '<div class="mp-bar">' +
      `<button class="icon" data-a="voice" title="Voice tracking on / off (V)">${ICON.mic}</button>` +
      `<button class="icon" data-a="play" title="Play / pause (Space)" hidden>${ICON.play}</button>` +
      '<button data-a="slower" title="Slower (↓)" hidden>−</button><span class="wpm" hidden></span><button data-a="faster" title="Faster (↑)" hidden>+</button>' +
      `<button class="icon" data-a="top" title="Back to the beginning of the script (Home)">${ICON.top}</button>` +
      '<span class="sep"></span>' +
      '<button data-a="smaller" title="Smaller text">A−</button><button data-a="bigger" title="Bigger text">A+</button>' +
      '<span class="sep"></span>' +
      (native ? `<button class="icon" data-a="home" title="Move the window back to the center, under the camera">${ICON.home}</button>` : '') +
      `<button class="icon" data-a="close" title="Close (Esc)">${ICON.close}</button>` +
      '</div>';
    doc.body.append(root);
    this.root = root;
    this.micEl = root.querySelector('.mp-mic');
    this.hint = root.querySelector('.mp-hint');
    this.bar = root.querySelector('.mp-bar');
    this.hintText = NOTHING;
    const stage = root.querySelector('.mp-stage');
    this.prompter = new Prompter(stage, clock, { ignoreFlip: true, win, dim: { band: 0.55, ramp: 0.5 } });
    this.prompter.setSettings(macSettings(this.fs));
    this.prompter.start();
    this._syncUI();

    // controls: they appear while the pointer is over the window and fade out a couple of seconds after it stops
    let fade = null;
    const sleepIn = (ms) => {
      win.clearTimeout(fade);
      fade = win.setTimeout(() => root.classList.remove('active'), ms);
    };
    const wake = () => {
      root.classList.add('active');
      sleepIn(2200);
    };
    root.addEventListener('mousemove', wake);
    root.addEventListener('mouseenter', wake);
    root.addEventListener('mouseleave', () => sleepIn(600));
    // the native window calls these, because a page is not told about the pointer while another app is in front
    win.mpWake = wake;
    win.mpSleep = () => sleepIn(600);
    this.bar.addEventListener('click', (e) => {
      const a = e.target.closest('button')?.dataset.a;
      if (!a) return;
      e.stopPropagation();
      if (a === 'voice') hooks.onToggleVoice();
      else if (a === 'play') hooks.onTogglePlay();
      else if (a === 'slower') hooks.onSpeed(-5);
      else if (a === 'faster') hooks.onSpeed(5);
      else if (a === 'smaller') this.setFontSize(this.fs - 2);
      else if (a === 'bigger') this.setFontSize(this.fs + 2);
      else if (a === 'top') hooks.onSeek(0);
      else if (a === 'home') hooks.onHome?.();
      else if (a === 'close') hooks.onClose();
    });
    // a click on the text jumps to that line
    stage.addEventListener('click', (e) => {
      const p = this.prompter;
      if (!p.total || p.cur == null) return;
      const r = stage.getBoundingClientRect();
      const cy = e.clientY - r.top - p.settings.readLine * r.height + p.yAt(p.cur);
      hooks.onSeek(p.lineMidAt(Math.floor(p.posAtY(cy))));
    });
    win.addEventListener('keydown', (e) => {
      if (e.metaKey || e.ctrlKey || e.altKey) return;
      const act = {
        Space: () => hooks.onTogglePlay(),
        KeyV: () => hooks.onToggleVoice(),
        ArrowUp: () => hooks.onSpeed(e.shiftKey ? 20 : 5),
        ArrowDown: () => hooks.onSpeed(e.shiftKey ? -20 : -5),
        Home: () => hooks.onSeek(0),
        Escape: () => hooks.onClose(),
      }[e.code];
      if (!act) return;
      e.preventDefault();
      act();
    });
    wake();
  }

  destroy() {
    this.prompter.stop();
    this.root.remove();
  }

  setFontSize(px) {
    this.fs = Math.min(FS_MAX, Math.max(FS_MIN, Math.round(px)));
    try { localStorage.setItem(STORE, JSON.stringify({ fontSize: this.fs })); } catch { /* ignore */ }
    this.prompter.setSettings(macSettings(this.fs));
  }

  setContent(textOrParsed) {
    this.prompter.setContent(textOrParsed);
    this._syncUI();
  }

  setModel(m) {
    this.playing = !!m.playing;
    this.wpm = m.wpm;
    this.prompter.setModel(m);
    this._syncUI();
  }

  setVoice(on) {
    this.voice = !!on;
    this._syncUI();
  }

  setCountdown(n) {
    this.prompter.setCountdown(n);
  }

  /** Words shown when there is no script (or something is wrong). */
  setHint(text) {
    this.hintText = text || NOTHING;
    this._syncUI();
  }

  _syncUI() {
    this.micEl.classList.toggle('on', this.voice);
    const q = (a) => this.bar.querySelector(`[data-a="${a}"]`);
    q('voice').classList.toggle('on', this.voice);
    // with voice tracking off, the speed controls and play button are how the text moves
    for (const a of ['play', 'slower', 'faster']) q(a).hidden = this.voice;
    this.bar.querySelector('.wpm').hidden = this.voice;
    this.bar.querySelector('.wpm').textContent = `${Math.round(this.wpm)} wpm`;
    q('play').innerHTML = this.playing ? ICON.pause : ICON.play;
    this.hint.textContent = this.hintText;
    this.hint.classList.toggle('on', !this.prompter.total);
  }
}

/** Chrome's floating window, for copies of the app that do not have the native window. */
export class MacPrompter {
  /**
   * @param {{clock:{serverNow:()=>number}, getContent:()=>object, getModel:()=>object, hooks:object}} o
   * hooks: onTogglePlay(), onToggleVoice(), onSpeed(delta), onSeek(pos), onClosed()
   */
  constructor({ clock, getContent, getModel, hooks }) {
    this.clock = clock;
    this.getContent = getContent;
    this.getModel = getModel;
    this.hooks = hooks;
    this.win = null;
    this.view = null;
    this.voice = false;
  }

  get isOpen() {
    return !!this.win && !this.win.closed;
  }

  static get floating() {
    return typeof window !== 'undefined' && 'documentPictureInPicture' in window;
  }

  /**
   * Open (or bring forward) the window. Must be called from a click, which Chrome requires for a floating window.
   * It is Chrome's floating window (always on top, but Chrome decides where it opens, so it is dragged into place).
   * Where Chrome has no floating window, it is an ordinary small window placed top and center (other windows can
   * cover it).
   */
  async open() {
    if (this.isOpen) {
      this.win.focus?.();
      return true;
    }
    let win = null;
    let floating = false;
    if (MacPrompter.floating) {
      try {
        win = await window.documentPictureInPicture.requestWindow({ width: W, height: H });
        floating = !!win;
      } catch { win = null; }
    }
    if (!win) {
      const left = Math.round((screen.availLeft || 0) + ((screen.availWidth || W) - W) / 2);
      const top = Math.round(screen.availTop || 0);
      win = window.open('', 'screencue-mac-prompter', `popup=yes,width=${W},height=${H},left=${left},top=${top}`);
    }
    if (!win) return false;
    this.win = win;
    this._build();
    if (!floating) this._place(); // an ordinary window can be placed by the page; Chrome's floating window cannot
    return true;
  }

  /**
   * Park an ordinary small window top and center, right under the menu bar (and so under the camera).
   */
  _place() {
    const win = this.win;
    const go = () => {
      if (!this.isOpen || win !== this.win) return;
      try {
        const w = win.outerWidth || W;
        win.moveTo(Math.round((screen.availLeft || 0) + ((screen.availWidth || w) - w) / 2), Math.round(screen.availTop || 0));
      } catch { /* not allowed for this kind of window */ }
    };
    go();
    setTimeout(go, 120);
    setTimeout(go, 500);
  }

  close() {
    const w = this.win;
    if (!w) return;
    this._gone();
    try { w.close(); } catch { /* ignore */ }
  }

  _gone() {
    this.win = null;
    this.view?.prompter.stop();
    this.view = null;
    this.hooks.onClosed?.();
  }

  _build() {
    const win = this.win;
    const doc = win.document;
    doc.title = 'ScreenCue Prompter';
    doc.body.innerHTML = '';
    for (const href of ['/lib/prompter.css', '/control/macprompter.css']) {
      const l = doc.createElement('link');
      l.rel = 'stylesheet';
      l.href = new URL(href, location.href).href;
      doc.head.append(l);
    }
    const h = this.hooks;
    this.view = new MacView({
      win,
      clock: this.clock,
      hooks: { onTogglePlay: h.onTogglePlay, onToggleVoice: h.onToggleVoice, onSpeed: h.onSpeed, onSeek: h.onSeek, onClose: () => this.close() },
    });
    this.view.setContent(this.getContent());
    this.view.setModel(this.getModel());
    this.view.setVoice(this.voice);
    win.addEventListener('pagehide', () => { if (this.win === win) this._gone(); });
  }

  // -- the controller pushes its state in --------------------------------------------------------
  setContent(parsed) {
    if (this.isOpen) this.view.setContent(parsed);
  }

  setModel(m) {
    if (this.isOpen) this.view.setModel(m);
  }

  setVoice(on) {
    this.voice = !!on;
    if (this.isOpen) this.view.setVoice(on);
  }

  setCountdown(n) {
    if (this.isOpen) this.view.setCountdown(n);
  }
}
