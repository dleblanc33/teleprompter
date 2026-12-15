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
    if (drag || glide || performance.now() < ignorePlaybackUntil) return; // our own finger is in charge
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

// Add ?debug=1 to the display address to see a small log of touches and full-screen results on the iPad.
const DEBUG = params.get('debug') === '1';
const dbgLines = [];
function dbg(msg) {
  if (!DEBUG) return;
  let el = document.getElementById('dbg');
  if (!el) {
    el = document.createElement('pre');
    el.id = 'dbg';
    el.style.cssText = 'position:fixed;left:8px;bottom:8px;z-index:30;margin:0;padding:8px 10px;max-width:70vw;font:13px/1.35 ui-monospace,Menlo,monospace;color:#9f9;background:rgba(0,0,0,.8);border:1px solid #363;border-radius:8px;pointer-events:none;white-space:pre-wrap';
    document.body.appendChild(el);
  }
  conn?.send({ type: 'dbg', msg });
  dbgLines.push(msg);
  if (dbgLines.length > 7) dbgLines.shift();
  el.textContent = dbgLines.join('\n');
}

async function enterFullscreen() {
  const el = document.documentElement;
  const req = el.requestFullscreen || el.webkitRequestFullscreen || el.webkitRequestFullScreen;
  if (!req) return dbg('full screen: not supported here'); // e.g. iPhone Safari; Home Screen mode covers this
  try {
    await req.call(el, { navigationUI: 'hide' });
    dbg('full screen: asked ok');
  } catch (e) {
    dbg('full screen refused: ' + (e?.name || e)); // standalone or denied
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
  dbg('button tapped');
  await enterFullscreen();
  dbg(`after button: fullscreenElement=${!!(document.fullscreenElement || document.webkitFullscreenElement)} standalone=${navigator.standalone}`);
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

// --- Touch scrolling: drag or flick the text with a finger; the controller follows and takes over -----
// The text moves `touchSpeed` times as far as the finger, and a quick flick keeps gliding and slows down by
// itself, so a long way takes few swipes. (Safari leaves full screen when a swipe-down starts at the very
// top edge; fewer swipes means fewer chances to start one there.)
let drag = null;
let glide = null;
let ignorePlaybackUntil = 0;
let lastScrubSent = 0;
const sendScrub = (pos, end) => conn.send({ type: 'scrub', pos, end });
const edgeLine = document.getElementById('edge');
const showEdge = (on) => edgeLine?.classList.toggle('on', on);
const speed = () => prompter.settings.touchSpeed || 1;

function throttledScrub(pos) {
  const now = performance.now();
  if (now - lastScrubSent > 40) {
    lastScrubSent = now;
    sendScrub(pos, false);
  }
}
function stopGlide(send) {
  if (!glide) return;
  glide = null;
  ignorePlaybackUntil = performance.now() + 500; // let the controller's echoes settle
  if (send) sendScrub(prompter.cur, true);
}
function startGlide(v) {
  // v: content px per second (positive = later in the script)
  let last = performance.now();
  glide = { v: Math.max(-4500, Math.min(4500, v)) }; // capped, so a wild flick cannot fly through the whole script
  const g = glide;
  const step = (now) => {
    if (glide !== g) return;
    const dt = Math.min(0.05, (now - last) / 1000);
    last = now;
    const y = prompter.yAt(prompter.cur) + g.v * dt;
    const pos = prompter.posAtY(y);
    const atEnd = (g.v > 0 && pos >= prompter.total - 0.01) || (g.v < 0 && pos <= 0.01);
    prompter.holdAt(pos);
    throttledScrub(pos);
    g.v *= Math.exp(-dt / 0.35); // friction
    if (Math.abs(g.v) < 25 || atEnd) return stopGlide(true);
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

document.addEventListener('touchstart', (e) => {
  if (!started || !prompter.settings.touch || e.touches.length !== 1 || !prompter.lineStarts.length) return;
  if (glide) stopGlide(true); // a touch stops a glide, then drags from where it stopped
  drag = { y0: e.touches[0].clientY, yc0: prompter.yAt(prompter.cur ?? 0), moved: false, samples: [] };
  showEdge(true);
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (!drag || e.touches.length !== 1) return;
  // The text follows the finger. Mirror/flip change screen direction, so undo them.
  const dy = (e.touches[0].clientY - drag.y0) * (prompter.settings.flip ? -1 : 1) * speed();
  if (!drag.moved && Math.abs(dy) < 6) return; // a tap is not a scroll
  drag.moved = true;
  const yc = drag.yc0 - dy;
  const pos = prompter.posAtY(yc);
  prompter.holdAt(pos);
  throttledScrub(pos);
  const now = performance.now();
  drag.samples.push({ t: now, y: yc });
  while (drag.samples.length > 2 && now - drag.samples[0].t > 120) drag.samples.shift();
}, { passive: true });
const endDrag = (cancelled) => {
  if (!drag) return;
  const { moved, samples } = drag;
  drag = null;
  setTimeout(() => showEdge(!!drag), 350);
  if (!moved) return;
  sendScrub(prompter.cur, true);
  // a quick flick keeps going
  if (!cancelled && samples.length >= 2) {
    const a = samples[0];
    const b = samples[samples.length - 1];
    const dt = (b.t - a.t) / 1000;
    const stale = performance.now() - b.t > 80; // the finger paused before lifting: no flick
    const v = dt > 0 ? (b.y - a.y) / dt : 0;
    if (!stale && Math.abs(v) > 300) return startGlide(v);
  }
  ignorePlaybackUntil = performance.now() + 500; // let the controller's echoes of the drag settle
};
document.addEventListener('touchend', () => endDrag(false));
document.addEventListener('touchcancel', () => endDrag(true));

// --- Leave / re-enter full screen ----------------------------------------------------------------
// Pinching two fingers together leaves full screen. Going back in cannot be done by a pinch: Safari only
// allows it from a one-finger tap (it refuses it from a pinch, which an iPad test confirmed), so while the
// page is not full screen, a tap ANYWHERE on it goes full screen again. The button does the same.
let pinch = null;
let lastLeaveAt = 0;
const touchDist = (t) => Math.hypot(t[0].clientX - t[1].clientX, t[0].clientY - t[1].clientY);
async function leaveFullscreen(via) {
  const fsEl = document.fullscreenElement || document.webkitFullscreenElement;
  dbg(`pinch in (${via}), full screen: ${isFullscreen()}`);
  if (!fsEl || performance.now() - lastLeaveAt < 700) return; // both detectors can fire for one pinch
  lastLeaveAt = performance.now();
  try { await (document.exitFullscreen || document.webkitExitFullscreen).call(document); } catch (e) { dbg('leave refused: ' + (e?.name || e)); }
  prompter.resize();
  updateFsButton();
}
document.addEventListener('touchstart', (e) => {
  if (e.touches.length === 2) dbg(`touchstart: 2 fingers, started=${started}`);
  if (!started || e.touches.length !== 2) return;
  const d0 = touchDist(e.touches);
  pinch = d0 > 30 ? { d0, d: d0 } : null; // fingers almost touching: too small to judge
}, { passive: true });
document.addEventListener('touchmove', (e) => {
  if (pinch && e.touches.length === 2) pinch.d = touchDist(e.touches);
}, { passive: true });
document.addEventListener('touchend', (e) => {
  if (!pinch || e.touches.length > 0) return;
  const { d0, d } = pinch;
  pinch = null;
  dbg(`two fingers: ${Math.round(d0)}px to ${Math.round(d)}px`);
  if (d / d0 < 0.7 && d0 - d > 50) leaveFullscreen('touch'); // a clear pinch, so a stray two-finger touch does nothing
});
document.addEventListener('touchcancel', () => { pinch = null; });
document.addEventListener('gestureend', (e) => {
  if (!started) return;
  dbg(`gestureend scale ${Number(e.scale).toFixed(2)}`);
  if (e.scale < 0.8) leaveFullscreen('gesture');
});
// A tap anywhere (a real user gesture) brings full screen back whenever it has been left.
document.addEventListener('click', async (e) => {
  if (!started || e.target.closest('#fs') || !canFullscreen() || isFullscreen()) return;
  dbg('tap: going full screen');
  await enterFullscreen();
  prompter.resize();
  updateFsButton();
});

// Never let the page scroll, zoom or bounce.
for (const ev of ['touchmove', 'gesturestart', 'gesturechange', 'wheel']) {
  document.addEventListener(ev, (e) => { if (started) e.preventDefault(); }, { passive: false });
}
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('fullscreenchange', () => prompter.resize());
document.addEventListener('webkitfullscreenchange', () => prompter.resize());
