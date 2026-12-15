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
  .on('playback', (m) => prompter.setModel(m))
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

$('go').addEventListener('click', async () => {
  started = true;
  $('start').classList.add('hidden');
  await enterFullscreen();
  await requestWake();
  prompter.resize();
  reportInfo();
});

// Never let the page scroll, zoom or bounce.
for (const ev of ['touchmove', 'gesturestart', 'gesturechange', 'wheel']) {
  document.addEventListener(ev, (e) => { if (started) e.preventDefault(); }, { passive: false });
}
document.addEventListener('contextmenu', (e) => e.preventDefault());
document.addEventListener('fullscreenchange', () => prompter.resize());
document.addEventListener('webkitfullscreenchange', () => prompter.resize());
