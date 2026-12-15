import { Connection } from '/lib/connection.js';
import { Prompter } from '/lib/prompter.js';

const $ = (id) => document.getElementById(id);
const params = new URLSearchParams(location.search);
const normRoom = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

let room = normRoom(params.get('room')) || normRoom(localStorage.getItem('tp.display.room'));
$('room').value = room;

const stage = $('stage');
let conn;
const prompter = new Prompter(stage, { serverNow: () => conn.serverNow() });
prompter.start();
// Tell the controller exactly how this device wrapped the text, so its preview can match.
prompter.onLayout = (starts, sig) => conn?.send({ type: 'layout', sig, starts });

function viewport() {
  return { w: Math.round(stage.clientWidth), h: Math.round(stage.clientHeight) };
}

function setManifest(code) {
  // Home Screen launches then reopen /display?room=CODE with no typing.
  if (code) $('manifest').href = `/manifest.webmanifest?room=${code}`;
}

conn = new Connection({ role: 'display', room, joinExtra: viewport });
conn
  .on('status', (s) => {
    const el = $('state');
    el.className = s === 'open' ? 'ok' : '';
    el.textContent = s === 'open' ? 'Connected. Waiting for the controller.' : s === 'connecting' ? 'Connecting…' : 'Reconnecting…';
  })
  .on('joined', (m) => {
    room = m.room;
    localStorage.setItem('tp.display.room', room);
    setManifest(room);
    const s = m.snapshot;
    prompter.setSettings(s.settings);
    prompter.setContent(s.script);
    if (s.playback) prompter.setModel({ ...s.playback, ease: 0 }); // snap on (re)join
    prompter.setCountdown(s.countdown);
    prompter.emitLayout(true);
  })
  .on('error', (m) => {
    if (m.error === 'bad-room') $('state').textContent = 'Enter the room code shown on the controller.';
  })
  .on('state', (m) => {
    if (m.settings) prompter.setSettings(m.settings);
    if (typeof m.script === 'string') prompter.setContent(m.script);
  })
  .on('playback', (m) => {
    if (drag || performance.now() < ignorePlaybackUntil) return; // our own finger is in charge
    prompter.setModel(m);
  })
  .on('countdown', (m) => prompter.setCountdown(m.n));

// Report our real viewport so the controller preview matches wrapping exactly.
let lastInfo = '';
function reportInfo() {
  const v = viewport();
  const k = v.w + 'x' + v.h;
  if (k !== lastInfo) {
    lastInfo = k;
    conn.send({ type: 'info', ...v });
  }
}
new ResizeObserver(reportInfo).observe(stage);

// Room typed by hand (only needed the first time, when no ?room= is given).
$('room').addEventListener('input', (e) => {
  const code = normRoom(e.target.value);
  e.target.value = code;
  if (code.length >= 4) conn.join(code);
});

// --- Fullscreen + wake lock -------------------------------------------------
let started = false;
let wakeLock = null;
let fallbackVideo = null;

async function enterFullscreen() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen || el.webkitRequestFullScreen;
  if (!req) return; // e.g. iPhone Safari; Home Screen mode covers this
  try {
    await req.call(el, { navigationUI: 'hide' });
  } catch {
    /* ignore: standalone or denied */
  }
}

async function requestWake() {
  if ('wakeLock' in navigator) {
    try {
      wakeLock = await navigator.wakeLock.request('screen');
      wakeLock.addEventListener('release', () => (wakeLock = null));
      return;
    } catch {
      /* fall through to fallback */
    }
  }
  startFallbackWake();
}

// Best-effort fallback where the Wake Lock API is unavailable (e.g. plain HTTP):
// a muted, looping video stream keeps iOS from sleeping. Also set Auto-Lock to Never.
function startFallbackWake() {
  if (fallbackVideo || !HTMLCanvasElement.prototype.captureStream) return;
  try {
    const c = document.createElement('canvas');
    c.width = c.height = 16;
    const g = c.getContext('2d');
    let n = 0;
    setInterval(() => {
      g.fillStyle = n++ % 2 ? '#000' : '#010101';
      g.fillRect(0, 0, 16, 16);
    }, 500);
    const v = document.createElement('video');
    v.muted = true;
    v.setAttribute('playsinline', '');
    v.style.cssText = 'position:fixed;width:1px;height:1px;opacity:0.01;pointer-events:none;left:0;top:0';
    v.srcObject = c.captureStream(2);
    document.body.appendChild(v);
    v.play().catch(() => {});
    fallbackVideo = v;
  } catch {
    /* nothing more we can do */
  }
}

document.addEventListener('visibilitychange', () => {
  if (!document.hidden && started) {
    requestWake(); // the lock is released whenever the page is hidden
    fallbackVideo?.play().catch(() => {});
  }
});

// A "Go full screen" button, only while the page is not full screen. A swipe from the top edge
// brings Safari's bars back and drops full screen; entering it again needs a tap (a user gesture).
const canFullscreen = () => !!(document.documentElement.requestFullscreen || document.documentElement.webkitRequestFullscreen || document.documentElement.webkitRequestFullScreen);
const isFullscreen = () => !!(document.fullscreenElement || document.webkitFullscreenElement) || navigator.standalone === true || matchMedia('(display-mode: standalone)').matches;
function updateFsButton() {
  $('fs').classList.toggle('show', started && canFullscreen() && !isFullscreen());
}
$('fs').addEventListener('click', async () => {
  await enterFullscreen();
  prompter.resize();
  updateFsButton();
});
for (const ev of ['fullscreenchange', 'webkitfullscreenchange', 'resize']) window.addEventListener(ev, () => setTimeout(updateFsButton, 100));

$('go').addEventListener('click', async () => {
  started = true;
  $('start').classList.add('hidden');
  await enterFullscreen();
  await requestWake();
  prompter.resize();
  reportInfo();
  updateFsButton();
});

// --- Touch scrolling: drag the text with a finger; the controller follows and takes over -----
let drag = null;
let ignorePlaybackUntil = 0;
let lastScrubSent = 0;
const sendScrub = (pos, end) => conn.send({ type: 'scrub', pos, end });
document.addEventListener('touchstart', (e) => {
  if (!started || !prompter.settings.touch || e.touches.length !== 1 || !prompter.lineStarts.length) return;
  drag = { y0: e.touches[0].clientY, yc0: prompter.yAt(prompter.cur ?? 0), moved: false };
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!drag || e.touches.length !== 1) return;
  // The text follows the finger. Mirror/flip change screen direction, so undo them.
  const dy = (e.touches[0].clientY - drag.y0) * (prompter.settings.flip ? -1 : 1);
  if (!drag.moved && Math.abs(dy) < 6) return; // a tap is not a scroll
  drag.moved = true;
  const pos = prompter.posAtY(drag.yc0 - dy);
  prompter.holdAt(pos);
  const now = performance.now();
  if (now - lastScrubSent > 40) {
    lastScrubSent = now;
    sendScrub(pos, false);
  }
}, { passive: true });
const endDrag = () => {
  if (!drag) return;
  const moved = drag.moved;
  drag = null;
  if (!moved) return;
  ignorePlaybackUntil = performance.now() + 500; // let the controller's echoes of the drag settle
  sendScrub(prompter.cur, true);
};
document.addEventListener('touchend', endDrag);
document.addEventListener('touchcancel', endDrag);

// --- Pinch: two fingers together leave full screen, apart enter it (the button still works too) -----
// The change happens when the last finger lifts: entering full screen needs a user gesture, and touchend counts as one.
let pinch = null;
const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
document.addEventListener('touchstart', (e) => {
  if (!started || e.touches.length !== 2) return;
  const d0 = touchDist(e.touches);
  pinch = d0 > 40 ? { d0, result: null } : null; // fingers almost touching: too small to judge
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!pinch || e.touches.length !== 2) return;
  const r = touchDist(e.touches) / pinch.d0;
  pinch.result = r < 0.6 ? 'in' : r > 1.6 ? 'out' : null; // a clear pinch, so a stray two-finger touch does nothing
}, { passive: true });
document.addEventListener('touchend', async (e) => {
  if (!pinch || e.touches.length > 0) return;
  const { result } = pinch;
  pinch = null;
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  if (result === 'in' && fsEl) {
    try { await (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch { /* ignore */ }
  } else if (result === 'out' && canFullscreen() && !isFullscreen()) {
    await enterFullscreen();
  } else return;
  prompter.resize();
  updateFsButton();
});
document.addEventListener('touchcancel', () => { pinch = null; });

// Never let the page scroll, zoom or bounce.
for (const ev of ['touchmove', 'gesturestart', 'gesturechange', 'wheel']) {
  document.addEventListener(ev, (e) => { if (started) e.preventDefault(); }, { passive: false });
}
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('fullscreenchange', () => prompter.resize());
document.addEventListener('webkitfullscreenchange', () => prompter.resize());
