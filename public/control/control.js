import { Connection } from '/lib/connection.js';
import { Prompter } from '/lib/prompter.js';
import { hashText, parseScript, paragraphJump, paragraphIndexAt, tokenIndexForWord, wordForToken, COLORS, stripColorTags, lastColorTag } from '/shared/script.js';
import { posAt, clamp } from '/shared/timing.js';
import { DEFAULT_SETTINGS, DEFAULT_WPM, sanitizeSettings } from '/shared/settings.js';
import { VoiceFollower } from './voice.js';
import { VoiceMotion } from '/shared/voicemotion.js';
import qrcode from '/lib/vendor/qrcode.js';

const $ = (id) => document.getElementById(id);
const STORE = 'tp.v1';
const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';
const normRoom = (s) => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 8);

const SAMPLE = `Welcome to your teleprompter.

Paste your own script into this box. Blank lines separate paragraphs, and you can jump between them with the left and right arrow keys.

[Pause here] Text in square brackets is shown dimmed on the prompter and ignored by voice tracking, so it works well for stage directions.

Press the space bar to start scrolling. Use the up and down arrows to change the speed, or turn on voice tracking and simply read aloud at your own pace.`;

// ---- state -----------------------------------------------------------------
const saved = (() => { try { return JSON.parse(localStorage.getItem(STORE)) || {}; } catch { return {}; } })();
let script = typeof saved.script === 'string' ? saved.script : SAMPLE;
let curId = saved.curId || null; // saved-script library: which script is loaded, and a hash of it as saved
let curName = saved.curName || '';
let voiceLead = Number.isFinite(Number(saved.voiceLead)) && saved.voiceLead !== undefined ? clamp(Number(saved.voiceLead), 0, 10) : 3; // words the text runs ahead of the voice
let savedHash = saved.savedHash || null;
let settings = sanitizeSettings(saved.settings, DEFAULT_SETTINGS);
// 1.12.2 saved a touch speed of x2 for everyone who never touched the slider; 1 (the finger moves the text exactly) is the intended default.
try {
  if (!localStorage.getItem('tp.migrated.touchSpeed1')) {
    if (settings.touchSpeed === 2) settings = { ...settings, touchSpeed: 1 };
    localStorage.setItem('tp.migrated.touchSpeed1', '1');
  }
} catch { /* ignore */ }
let wpm = clamp(Number(saved.wpm) || DEFAULT_WPM, 40, 320);
let countdownSecs = [0, 3, 5, 10].includes(saved.countdown) ? saved.countdown : 0;
let room = normRoom(saved.room);
let parsed = parseScript(script);
let model = { playing: false, wpm, pos: Number(saved.pos) || 0, t: 0, ease: 0 };
let displays = [];
let voiceOn = false;

// ---- connection ------------------------------------------------------------
// The Dock app opens the controller as /control?app=1; those windows are counted (one window only) and
// report their size and position so the next launch can restore them.
const IS_APP = new URLSearchParams(location.search).has('app');
const conn = new Connection({ role: 'controller', room, joinExtra: () => (IS_APP ? { app: true } : {}) });
const clock = { serverNow: () => conn.serverNow() };
const total = () => parsed.words.length;
const currentPos = () => posAt(model, conn.serverNow(), total());

function sendAll() {
  conn.send({ type: 'state', script, settings });
  sendPlayback({ playing: model.playing, ease: 0 });
}

function sendPlayback({ playing = model.playing, pos = currentPos(), ease, pace } = {}) {
  const w = clamp(pace ?? wpm, 40, 320); // pace: voice tracking's measured speed, without touching the speed slider
  // optimistic local model so the UI/preview react instantly; the echo from the server replaces it
  model = { playing, wpm: w, pos: clamp(pos, 0, total()), t: conn.serverNow(), ease };
  prompter.setModel(model);
  conn.send({ type: 'playback', playing, wpm: w, pos: model.pos, ease });
  updateTransportUI();
  scheduleSave();
}

conn
  .on('status', (s) => {
    const el = $('conn');
    el.className = 'pill ' + (s === 'open' ? 'ok' : s === 'connecting' ? 'warn' : 'bad');
    el.textContent = s === 'open' ? 'Connected' : s === 'connecting' ? 'Connecting…' : 'Disconnected, retrying…';
  })
  .on('joined', (m) => {
    room = m.room;
    $('room').value = room;
    scheduleSave();
    renderUrls();
    sendAll(); // controller is authoritative: (re)publish everything on every (re)connect
  })
  .on('presence', (m) => {
    displays = m.displays;
    const n = displays.length;
    $('displays').textContent = `${n} display${n === 1 ? '' : 's'}`;
    $('displays').className = 'pill ' + (n ? 'ok' : '');
    updatePreviewSize();
  })
  .on('layout', (m) => { layoutMsg = m; applyLayout(); })
  .on('scrub', (m) => {
    // The iPad's finger moved the text: pause, leave voice tracking, and follow it.
    manual();
    if (cd) cancelCountdown();
    // The iPad reports its finger position ~25 times a second. Glide between reports (a short ease) instead of snapping
    // to each one, or the preview sits still and then jumps while the iPad itself moves smoothly.
    sendPlayback({ playing: false, pos: m.pos, ease: 90 });
  })
  .on('playback', (m) => {
    model = { playing: m.playing, wpm: m.wpm, pos: m.pos, t: m.t, ease: m.ease };
    prompter.setModel(model);
    updateTransportUI();
  });

// ---- preview ---------------------------------------------------------------
// The iPad reports exactly where it broke each line; the preview reuses those breaks so the
// two always wrap identically (fonts and engines differ slightly between devices).
let layoutMsg = null;
let mismatchSince = 0;
function applyLayout() {
  prompter.setForcedBreaks(layoutMsg && layoutMsg.sig === prompter.layoutSig() ? layoutMsg.starts : null);
}
// The preview is never mirrored/flipped, so it is always easy to read; the iPad gets the real settings.
const prompter = new Prompter($('preview'), clock, { ignoreFlip: true });
prompter.setSettings(settings);
prompter.setContent(parsed);
prompter.setModel(model);
prompter.start();

// The preview is always the iPad's own resolution (reported by the display, remembered between
// sessions) scaled to fit, so wrapping and proportions match what is on the glass.
const IPAD_DEFAULT = { w: 1194, h: 834 }; // 11-inch iPad, landscape (used until a display reports its size)
let displaySize = (() => {
  try {
    const v = JSON.parse(localStorage.getItem('tp.displaySize'));
    if (v && v.w > 0 && v.h > 0) return v;
  } catch { /* ignore */ }
  return IPAD_DEFAULT;
})();
let lastPreviewKey = '';
function updatePreviewSize() {
  const d = displays.find((x) => x.w && x.h);
  if (d && (d.w !== displaySize.w || d.h !== displaySize.h)) {
    displaySize = { w: d.w, h: d.h };
    try { localStorage.setItem('tp.displaySize', JSON.stringify(displaySize)); } catch { /* ignore */ }
  }
  const { w, h } = displaySize;
  const availW = Math.max(200, $('right').clientWidth - 6);
  // Give the preview whatever height is left after the header and all the controls below it,
  // so the whole controller fits without scrolling (it shrinks, keeping the iPad's ratio, if needed).
  const right = $('right');
  const content = right.lastElementChild.getBoundingClientRect().bottom - right.firstElementChild.getBoundingClientRect().top;
  const others = content - $('previewBox').offsetHeight;
  const maxH = Math.max(160, window.innerHeight - $('banner').offsetHeight - 32 - others - 4);
  const scale = Math.min(availW / w, maxH / h);
  const key = [w, h, Math.round(w * scale), Math.round(h * scale)].join('x');
  if (key === lastPreviewKey) return;
  lastPreviewKey = key;
  const p = $('preview');
  p.style.width = w + 'px';
  p.style.height = h + 'px';
  p.style.transform = `scale(${scale})`;
  const box = $('previewBox');
  box.style.width = Math.round(w * scale) + 'px';
  box.style.height = Math.round(h * scale) + 'px';
  applyLayout();
}
new ResizeObserver(updatePreviewSize).observe($('right'));
window.addEventListener('resize', updatePreviewSize);

// ---- persistence -----------------------------------------------------------
let saveTimer = null;
function scheduleSave() {
  clearTimeout(saveTimer);
  saveTimer = setTimeout(save, 300);
}
function save() {
  try {
    localStorage.setItem(STORE, JSON.stringify({ script, settings, wpm, room, countdown: countdownSecs, pos: currentPos(), curId, curName, savedHash, voiceLead }));
  } catch { /* quota or private mode */ }
}
window.addEventListener('beforeunload', save);

// ---- script ----------------------------------------------------------------
const scriptEl = $('script');
scriptEl.value = script;
let scriptTimer = null;
function onScriptChanged() {
  script = scriptEl.value;
  parsed = parseScript(script);
  prompter.setContent(parsed);
  voice.setScript(parsed.tokens.map((t) => t.norm));
  $('wordCount').textContent = `${total()} words`;
  conn.send({ type: 'state', script });
  if (model.pos > total()) sendPlayback({ pos: total() });
  updateTransportUI();
  updateScriptName();
  scheduleSave();
}
scriptEl.addEventListener('input', () => {
  clearTimeout(scriptTimer);
  scriptTimer = setTimeout(onScriptChanged, 250);
});
$('file').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  if (!f) return;
  scriptEl.value = await f.text();
  e.target.value = '';
  manual();
  onScriptChanged();
  sendPlayback({ playing: false, pos: 0, ease: 0 });
});
$('clear').addEventListener('click', async () => {
  if (scriptEl.value && !(await confirmDialog({
    title: 'Clear the script?',
    message: 'This removes all the text from the editor. Scripts you have saved are not affected.',
    okText: 'Clear',
    danger: true,
  }))) return;
  scriptEl.value = '';
  manual();
  onScriptChanged();
  sendPlayback({ playing: false, pos: 0, ease: 0 });
});

// ---- room / pairing --------------------------------------------------------
$('room').value = room;
$('room').addEventListener('change', (e) => {
  const code = normRoom(e.target.value);
  e.target.value = code;
  if (code.length >= 4) conn.join(code);
});
$('newRoom').addEventListener('click', () => {
  let c = '';
  for (let i = 0; i < 5; i++) c += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];
  conn.join(c);
});

let info = null;
fetch('/api/info').then((r) => r.json()).then((i) => { info = i; renderUrls(); renderVersion(); $('updateControls').hidden = !i.canUpdate; silentUpdateCheck(); }).catch(() => {});
function renderVersion() {
  const b = info?.build;
  if (!b) return;
  const parts = [`ScreenCue Prompter v${b.version}`];
  if (b.commit) parts.push(b.commit);
  if (b.built) parts.push(`built ${b.built}`);
  $('version').textContent = parts.join(' · ');
  $('menuBtn').textContent = `v${b.version} ▾`;
}
let qrIndex = 0; // which address the QR encodes (click an address to switch)
function renderUrls() {
  const box = $('urls');
  if (!info) return;
  box.replaceChildren();
  const add = (text, cls) => {
    const d = document.createElement('div');
    d.textContent = text;
    if (cls) d.className = cls;
    box.appendChild(d);
    return d;
  };
  const code = room ? `?room=${room}` : '';
  if (!info.lan.length) return void add('No network address found. Connect this computer to Wi-Fi.', 'muted');
  const urls = info.lan.map((ip) => (info.https ? `https://${ip}:${info.https}` : `http://${ip}:${info.http}`) + `/display${code}`);
  qrIndex = Math.min(qrIndex, urls.length - 1);

  // QR for the selected address; it changes whenever the room code changes.
  const qr = qrcode(0, 'M');
  qr.addData(urls[qrIndex]);
  qr.make();
  const img = document.createElement('img');
  img.className = 'qr';
  img.alt = 'QR code for the display address';
  img.src = qr.createDataURL(8, 4);
  box.appendChild(img);

  urls.forEach((u, i) => {
    const d = add(u, 'url' + (i === qrIndex ? ' sel' : ''));
    if (urls.length > 1) {
      d.title = 'Show the QR code for this address';
      d.onclick = () => { qrIndex = i; renderUrls(); };
    }
  });
  add('Scan with the iPad camera (or type the address into Safari), then tap Tap to start.' + (info.https ? '' : ' HTTPS is off, so Safari will not allow wake lock: set Auto-Lock to Never, or run "npm run cert".'), 'muted small');
}

// ---- transport -------------------------------------------------------------
let cd = null; // countdown timer
function cancelCountdown() {
  if (!cd) return;
  clearTimeout(cd);
  cd = null;
  $('countOverlay').textContent = '';
  prompter.setCountdown(null);
  conn.send({ type: 'countdown', n: null });
}
function startCountdown(n) {
  cancelCountdown();
  let left = n;
  const tick = () => {
    if (left > 0) {
      conn.send({ type: 'countdown', n: left });
      prompter.setCountdown(left);
      $('countOverlay').textContent = left;
      left--;
      cd = setTimeout(tick, 1000);
    } else {
      cd = null;
      $('countOverlay').textContent = '';
      prompter.setCountdown(null);
      conn.send({ type: 'countdown', n: null });
      sendPlayback({ playing: true });
    }
  };
  tick();
  updateTransportUI();
}

/** Any manual action takes over from voice tracking immediately. */
function manual() {
  if (voiceOn) setVoice(false, 'Voice tracking turned off by manual control. Press V or use the switch to resume from here.');
}

function togglePlay() {
  const wasVoicePlaying = voiceOn && model.playing;
  manual(); // leaving voice mode also stops the text where it is
  if (wasVoicePlaying) return; // that was the pause
  if (cd) return cancelCountdown();
  if (model.playing) return sendPlayback({ playing: false });
  const atEnd = currentPos() >= total() - 0.5;
  if (atEnd) sendPlayback({ playing: false, pos: 0, ease: 0 });
  if (countdownSecs > 0) startCountdown(countdownSecs);
  else sendPlayback({ playing: true });
}
function setWpm(v) {
  wpm = clamp(Math.round(v), 40, 320);
  $('wpm').value = wpm;
  $('wpmOut').textContent = wpm + ' wpm';
  manual();
  sendPlayback({});
}
function jumpTop() {
  cancelCountdown();
  if (voiceOn) {
    // Going back to the top keeps voice tracking on, but starts it over: a fresh tracker and recognizer
    // session at the beginning, holding there until the next words are recognized.
    voice.reset(tokenIndexForWord(parsed, 0));
    motion.reset();
    motion.baseWpm = wpm;
    sendPlayback({ playing: false, pos: 0, ease: 450 });
    return;
  }
  manual();
  sendPlayback({ playing: false, pos: 0, ease: 450 });
}
function jumpPara(dir) {
  manual();
  sendPlayback({ pos: paragraphJump(parsed, currentPos(), dir, (w) => prompter.lineMidAt(w)), ease: 450 });
}

$('play').addEventListener('click', togglePlay);
$('top').addEventListener('click', jumpTop);
$('prevPara').addEventListener('click', () => jumpPara(-1));
$('nextPara').addEventListener('click', () => jumpPara(1));
$('countdown').value = String(countdownSecs);
$('countdown').addEventListener('change', (e) => { countdownSecs = Number(e.target.value); scheduleSave(); });
$('wpm').value = wpm;
$('wpmOut').textContent = wpm + ' wpm';
$('wpm').addEventListener('input', (e) => setWpm(Number(e.target.value)));
$('progress').addEventListener('click', (e) => {
  const r = e.currentTarget.getBoundingClientRect();
  manual();
  sendPlayback({ pos: ((e.clientX - r.left) / r.width) * total(), ease: 450 });
});

function updateTransportUI() {
  const b = $('play');
  const running = model.playing || !!cd;
  b.textContent = cd ? '■ Cancel' : model.playing ? '❚❚ Pause' : '▶ Play';
  b.classList.toggle('playing', running);
}

// ---- settings --------------------------------------------------------------
const NUM = {
  fontSize: (v) => v + ' px',
  lineHeight: (v) => Number(v).toFixed(2),
  margin: (v) => v + '%',
  readLine: (v) => Math.round(v * 100) + '%',
  touchSpeed: (v) => '×' + Number(v).toFixed(1),
  dimOpacity: (v) => Math.round(v * 100) + '%',
};
let settingsTimer = null;
function pushSettings() {
  prompter.setSettings(settings);
  clearTimeout(settingsTimer);
  settingsTimer = setTimeout(() => conn.send({ type: 'state', settings }), 30);
  scheduleSave();
}
function syncSettingInputs() {
  for (const [k, fmt] of Object.entries(NUM)) {
    $(k).value = settings[k];
    $(k + 'Out').textContent = fmt(settings[k]);
  }
  for (const k of ['mirror', 'flip', 'marker', 'touch']) $(k).checked = settings[k];
}
for (const [k, fmt] of Object.entries(NUM)) {
  $(k).addEventListener('input', () => {
    settings = sanitizeSettings({ ...settings, [k]: Number($(k).value) }, settings);
    $(k + 'Out').textContent = fmt(settings[k]);
    pushSettings();
  });
}
for (const k of ['mirror', 'flip', 'marker', 'touch']) {
  $(k).addEventListener('change', () => {
    settings = { ...settings, [k]: $(k).checked };
    pushSettings();
  });
}
syncSettingInputs();
$('resetSettings').addEventListener('click', () => {
  settings = { ...DEFAULT_SETTINGS };
  syncSettingInputs();
  pushSettings();
});

// ---- voice -----------------------------------------------------------------
const motion = new VoiceMotion({ baseWpm: wpm, minLead: voiceLead });
$('voiceLead').value = voiceLead;
const showLead = () => { $('voiceLeadOut').textContent = `${voiceLead} word${voiceLead === 1 ? '' : 's'}`; };
showLead();
$('voiceLead').addEventListener('input', () => {
  voiceLead = Number($('voiceLead').value);
  motion.minLead = voiceLead; // takes effect on the next reported position
  showLead();
  scheduleSave();
});
const voice = new VoiceFollower({
  onMove: ({ tokenPos }) => {
    if (!voiceOn) return;
    // Aim ahead of the reported word and keep scrolling at the speaker's pace until the next report.
    const { pos, wpm: pace } = motion.onMove(wordForToken(parsed, tokenPos), Date.now());
    sendPlayback({ playing: true, pos, ease: 250, pace });
  },
  onStatus: (s) => renderVoice(s),
  onLevel: (l) => { $('meterFill').style.width = Math.round(l * 100) + '%'; },
  onMic: (label) => { $('micLabel').textContent = label; },
});
voice.setScript(parsed.tokens.map((t) => t.norm));

function setVoice(on, message = '') {
  if (on && !VoiceFollower.supported) {
    $('voiceMsg').textContent = 'Voice tracking needs Chrome (Web Speech API).';
    $('voiceOn').checked = false;
    return;
  }
  if (on === voiceOn) { $('voiceMsg').textContent = message; return; }
  voiceOn = on;
  $('voiceOn').checked = on;
  $('voice').classList.toggle('off', !on);
  $('voiceMsg').textContent = message;
  if (on) {
    cancelCountdown();
    const pos = currentPos();
    sendPlayback({ playing: false, pos, ease: 300 }); // hold; voice drives from here
    motion.reset();
    motion.baseWpm = wpm;
    voice.start(tokenIndexForWord(parsed, pos));
  } else {
    voice.stop();
    // Voice tracking keeps the text gliding between reports; when it is switched off, stop where we are.
    if (model.playing) sendPlayback({ playing: false, pos: currentPos(), ease: 300 });
    $('voiceStatus').textContent = 'off';
    $('voiceStatus').className = 'pill';
    $('confFill').style.width = '0';
    $('confNum').textContent = '0%';
    $('heard').textContent = '–';
    $('where').textContent = '–';
    $('micLabel').textContent = '–';
    $('voiceStats').textContent = '';
  }
}
$('voiceOn').addEventListener('change', (e) => setVoice(e.target.checked));
// Reports stopped (the speaker paused or went off script): stop scrolling and hold still.
setInterval(() => {
  if (voiceOn && model.playing && motion.isStale(Date.now())) sendPlayback({ playing: false, pos: currentPos(), ease: 300 });
}, 200);
window.__tp = { voice }; // debugging handle
$('voice').classList.add('off');

const STATUS = {
  tracking: ['tracking', 'ok'],
  holding: ['holding', ''],
  'off-script': ['off script, waiting', 'warn'],
  error: ['error', 'bad'],
};
function renderStats(s) {
  const el = $('voiceStats');
  if (!voiceOn) { el.textContent = ''; return; }
  const loud = Math.round((s.peak || 0) * 100);
  const ago = s.lastResultAt ? ((Date.now() - s.lastResultAt) / 1000).toFixed(1) + 's ago' : 'none yet';
  const vis = document.visibilityState === 'visible' ? (document.hasFocus() ? 'focused' : 'visible, not focused') : 'HIDDEN';
  el.textContent = `Mic peak ${loud}% · results ${s.results ?? 0} (last ${ago}) · restarts ${s.restarts ?? 0} · window ${vis}`;
}

function renderVoice(s) {
  renderStats(s);
  const [text, cls] = STATUS[s.status] || ['…', ''];
  const el = $('voiceStatus');
  el.textContent = text;
  el.className = 'pill ' + cls;
  const pct = Math.round(clamp(s.confidence, 0, 1) * 100);
  $('confFill').style.width = pct + '%';
  $('confNum').textContent = pct + '%';
  $('heard').textContent = s.heard || '…';
  if (s.error) $('voiceMsg').textContent = s.error;
  else if (voiceOn && !s.error && $('voiceMsg').textContent.startsWith('Recognizer')) $('voiceMsg').textContent = '';
  if (!voiceOn && s.error) setVoice(false, s.error);
  renderWhere(wordForToken(parsed, s.tokenPos));
}
function renderWhere(w) {
  const el = $('where');
  const words = parsed.words;
  el.replaceChildren();
  if (!words.length) return;
  const a = Math.max(0, w - 6);
  const b = Math.min(words.length, w + 5);
  el.append((a > 0 ? '… ' : '') + words.slice(a, w).map((x) => x.text).join(' ') + ' ');
  if (w < words.length) {
    const m = document.createElement('mark');
    m.textContent = words[w].text;
    el.append(m, ' ' + words.slice(w + 1, b).map((x) => x.text).join(' ') + (b < words.length ? ' …' : ''));
  }
}

// ---- progress / info (UI tick) ------------------------------------------------
function tick() {
  const pos = currentPos();
  const n = total();
  $('progressFill').style.width = (n ? (pos / n) * 100 : 0) + '%';
  const para = paragraphIndexAt(parsed, pos) + 1;
  const left = n ? Math.max(0, n - pos) / wpm * 60 : 0;
  const mm = Math.floor(left / 60);
  const ss = String(Math.floor(left % 60)).padStart(2, '0');
  $('posInfo').textContent = `word ${Math.min(n, Math.floor(pos) + 1)} / ${n} · paragraph ${n ? para : 0} / ${parsed.paragraphs.length} · ${mm}:${ss} left at ${wpm} wpm`;
  updatePreviewSize(); // controls below may have grown or shrunk (status lines)
  // Is the preview wrapping exactly like the iPad? Say so, or say why not.
  const note = $('syncNote');
  if (!displays.length) { note.textContent = ''; mismatchSince = 0; }
  else if (prompter.forced) { note.textContent = '✓ Preview line breaks match the iPad'; note.className = 'ok'; mismatchSince = 0; }
  else {
    if (!mismatchSince) mismatchSince = Date.now();
    if (Date.now() - mismatchSince > 2500) {
      note.className = 'warn';
      note.textContent = layoutMsg
        ? 'Waiting for the iPad to report its new layout…'
        : 'The iPad has not reported its layout, so the preview may wrap differently. Refresh the iPad page to load the latest version.';
    }
  }
  if (model.playing && pos >= n - 0.01) sendPlayback({ playing: false, pos: n }); // end of script
  if (voiceOn) renderWhere(wordForToken(parsed, voice.tracker.pos));
}
setInterval(tick, 150);
$('wordCount').textContent = `${total()} words`;

// ---- keyboard --------------------------------------------------------------
document.addEventListener('click', (e) => { if (e.target.closest('button')) e.target.closest('button').blur(); });
window.addEventListener('keydown', (e) => {
  const t = e.target;
  const typing =
    t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' ||
    (t.tagName === 'INPUT' && !['range', 'checkbox', 'button'].includes(t.type));
  if (typing || e.metaKey || e.ctrlKey || e.altKey) return;
  if ((e.code === 'Enter' || e.code === 'NumpadEnter') && t.closest('button, a, summary, [role=button], dialog')) return; // Enter activates what has focus
  const step = e.shiftKey ? 20 : 5;
  const act = {
    Space: togglePlay,
    ArrowUp: () => setWpm(wpm + step),
    ArrowDown: () => setWpm(wpm - step),
    ArrowLeft: () => jumpPara(-1),
    ArrowRight: () => jumpPara(1),
    PageDown: () => jumpPara(1), // presentation clickers send Page Up / Page Down
    PageUp: () => jumpPara(-1),
    Home: jumpTop,
    Enter: jumpTop,
    NumpadEnter: jumpTop,
    KeyV: () => setVoice(!voiceOn),
  }[e.code];
  if (!act) return;
  e.preventDefault();
  if (!e.repeat || e.code === 'ArrowUp' || e.code === 'ArrowDown') act();
});
window.addEventListener('keyup', (e) => {
  const t = e.target;
  if (e.code === 'Space' && !(t.tagName === 'TEXTAREA' || (t.tagName === 'INPUT' && t.type === 'text'))) e.preventDefault();
});

updateTransportUI();

// ---- update from GitHub (git checkouts, this computer only) -----------------
const postJson = (url) =>
  fetch(url, { method: 'POST', headers: { 'X-Requested-With': 'teleprompter' } }).then(async (r) => {
    const body = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(body.error || `HTTP ${r.status}`);
    return body;
  });
const updMsg = (t) => { $('updateMsg').textContent = t; };

$('checkUpdate').addEventListener('click', async () => {
  $('applyUpdate').hidden = true;
  $('releaseLink').hidden = true;
  updMsg('Checking…');
  try {
    const r = await postJson('/api/update/check');
    if (r.source === 'release') {
      if (r.error) return updMsg(r.error);
      if (!r.newer) return updMsg(`You have the latest version (v${r.current}).`);
      if (r.canInstall && r.digest) {
        updMsg(`Version ${r.latest} is available (you have ${r.current}). "Update now" downloads and checks it, then the app closes and reopens by itself.`);
        $('applyUpdate').hidden = false;
        return;
      }
      updMsg(`Version ${r.latest} is available (you have ${r.current}). ${r.canInstall ? '' : (r.installReason || '') + ' '}Download it, quit the app, and drag ScreenCue Prompter onto Applications.`);
      const a = $('releaseLink');
      a.href = r.url;
      a.hidden = false;
      return;
    }
    if (!r.supported) return updMsg('This copy cannot update itself.');
    if (r.error) return updMsg(r.error);
    if (r.behind > 0) {
      if (r.dirty) return updMsg(`${r.behind} update(s) available, but you have uncommitted changes in this folder. Commit or discard them first.`);
      if (r.ahead > 0) return updMsg(`${r.behind} update(s) available, but this copy also has ${r.ahead} local commit(s), so it cannot fast-forward.`);
      updMsg(`${r.behind} update(s) available: ${r.summary.join('; ')}`);
      $('applyUpdate').hidden = false;
    } else {
      updMsg(`Up to date on ${r.branch}.`);
    }
  } catch (e) {
    updMsg(e.message);
  }
});

$('applyUpdate').addEventListener('click', async () => {
  $('applyUpdate').hidden = true;
  updMsg('Updating… (an app download can take a minute)');
  try {
    const r = await postJson('/api/update/apply');
    if (!r.ok) return updMsg(r.error);
    if (!r.changed) return updMsg('Already up to date.');
    if (r.restarting) return updMsg(`Installing version ${r.version}. This window will close and the app will reopen in a few seconds. (macOS may ask again to let it control Chrome.)`);
    // Shown (in a dialog) once the page reloads, so it is not lost.
    if (r.appRebuilt) sessionStorage.setItem('tp.notice', 'The update is installed and the ScreenCue Prompter Dock app was rebuilt. Quit the app from its Dock icon and open it again to use the new version.');
    else if (r.appError) sessionStorage.setItem('tp.notice', `The update is installed, but rebuilding the Dock app failed (${r.appError}). Run "bash scripts/build-app.sh" in the Teleprompter folder.`);
    if (r.restartNeeded && !info.supervised) {
      return updMsg('Updated. Stop the server (Ctrl-C) and start it again, then reload this page and the iPad display.');
    }
    if (r.restartNeeded) {
      updMsg('Updated. Restarting the server…');
      // wait for it to go down and come back, then reload
      let up = false;
      for (let i = 0; i < 80; i++) {
        await new Promise((res) => setTimeout(res, 500));
        try {
          const ok = (await (await fetch('/health', { cache: 'no-store' })).text()) === 'teleprompter ok';
          if (up && ok) return location.reload();
          if (!ok) up = true;
        } catch { up = true; }
      }
      return updMsg('Updated. Reload this page and the iPad display.');
    }
    updMsg('Updated. Reloading…');
    setTimeout(() => location.reload(), 600);
  } catch (e) {
    updMsg(e.message);
  }
});

// A quiet check for a newer version: a yellow dot on the version button. At most once every 6 hours (GitHub allows
// only 60 anonymous checks an hour per network), and never an error message: only a "yes, there is one".
const UPDATE_CACHE = 'tp.updateCheck';
function markUpdate(available, latest) {
  $('menuBtn').classList.toggle('hasUpdate', !!available);
  $('menuBtn').title = available ? `Update available${latest ? ` (version ${latest})` : ''}. Open this menu and press Check for updates.` : 'Version and updates';
  if (available && !$('updateMsg').textContent) updMsg(`A new version${latest ? ` (${latest})` : ''} is available. Press Check for updates.`);
}
async function silentUpdateCheck() {
  if (!info?.canUpdate) return;
  let cached = null;
  try { cached = JSON.parse(localStorage.getItem(UPDATE_CACHE)); } catch { /* ignore */ }
  if (cached && cached.version === info.build.version && Date.now() - cached.at < 6 * 3600 * 1000) return markUpdate(cached.available, cached.latest);
  try {
    const r = await postJson('/api/update/check');
    if (r.error || r.supported === false) return;
    const available = r.source === 'release' ? !!r.newer : r.behind > 0;
    localStorage.setItem(UPDATE_CACHE, JSON.stringify({ at: Date.now(), version: info.build.version, available, latest: r.latest || null }));
    markUpdate(available, r.latest);
  } catch { /* offline or rate limited: stay quiet */ }
}

// ---- header menu (version + updates) -------------------------------------------
function setMenu(open) {
  $('menuPanel').hidden = !open;
  $('menuBtn').setAttribute('aria-expanded', String(open));
}
$('menuBtn').addEventListener('click', (e) => { e.stopPropagation(); setMenu($('menuPanel').hidden); });
document.addEventListener('click', (e) => { if (!e.target.closest('.menu')) setMenu(false); });
document.addEventListener('keydown', (e) => { if (e.key === 'Escape') setMenu(false); });

// ---- colouring parts of the script ----------------------------------------------
// Click a colour: it wraps the selected text (or, with nothing selected, the paragraph at the
// cursor) in {colour} ... {/} tags. Existing colour tags in that range are replaced.
(function buildSwatches() {
  const box = $('swatches');
  const lbl = document.createElement('span');
  lbl.className = 'lbl';
  lbl.textContent = 'Color:';
  box.appendChild(lbl);
  for (const [name, hex] of Object.entries(COLORS)) {
    if (name === 'white') continue;
    const b = document.createElement('button');
    b.type = 'button';
    b.className = 'sw';
    b.style.background = hex;
    b.title = `Make the selection (or current paragraph) ${name}`;
    b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the text selection
    b.addEventListener('click', () => applyColor(name));
    box.appendChild(b);
  }
  const plain = document.createElement('button');
  plain.type = 'button';
  plain.className = 'plain';
  plain.textContent = 'Plain';
  plain.title = 'Remove colors from the selection (or current paragraph)';
  plain.addEventListener('mousedown', (e) => e.preventDefault());
  plain.addEventListener('click', () => applyColor(null));
  box.appendChild(plain);
})();

function applyColor(name) {
  const ta = scriptEl;
  let a = ta.selectionStart;
  let b = ta.selectionEnd;
  if (a === b) {
    // no selection: the paragraph around the cursor
    const v = ta.value;
    const s = v.lastIndexOf('\n\n', a - 1);
    const e = v.indexOf('\n\n', a);
    a = s < 0 ? 0 : s + 2;
    b = e < 0 ? v.length : e;
  }
  const seg = ta.value.slice(a, b);
  if (!seg.trim()) return;
  const lead = seg.match(/^\s*/)[0];
  const trail = seg.match(/\s*$/)[0];
  const core = stripColorTags(seg.trim());
  // Text after the range must keep the colour it had before, so close with whatever was in effect at its end.
  const endTag = lastColorTag(ta.value.slice(0, b)) ?? '{/}';
  const resume = endTag === '{/}' ? '' : endTag;
  const next = lead + (name ? `{${name}}${core}${endTag}` : (resume ? `{/}${core}${resume}` : core)) + trail;
  ta.focus();
  ta.setSelectionRange(a, b);
  // execCommand keeps the browser's undo history; fall back to setRangeText if unavailable
  if (!document.execCommand || !document.execCommand('insertText', false, next)) {
    ta.setRangeText(next, a, b, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(a, a + next.length);
}

// ---- saved scripts (stored on the computer running the server) ---------------------
const libApi = async (method, url, body) => {
  const r = await fetch(url, {
    method,
    headers: { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  });
  const data = await r.json().catch(() => ({}));
  if (!r.ok) throw new Error(data.error || `HTTP ${r.status}`);
  return data;
};
const libMsg = (t, bad = false) => { $('libMsg').textContent = t; $('libMsg').style.color = bad ? 'var(--warn)' : ''; };

function isDirty() {
  if (curId) return hashText(script) !== savedHash;
  return script.trim() !== '' && script !== SAMPLE; // an untitled, edited script
}
function updateScriptName() {
  const el = $('scriptName');
  el.replaceChildren();
  el.append(curId ? curName : 'Untitled');
  if (isDirty()) {
    const d = document.createElement('span');
    d.className = 'dirty';
    d.textContent = ' •';
    d.title = 'Unsaved changes';
    el.append(d);
  }
}

function setLibMenu(open) {
  $('libPanel').hidden = !open;
  $('libBtn').setAttribute('aria-expanded', String(open));
  if (open) {
    $('libName').value = curName;
    libMsg('');
    refreshLibrary();
    setTimeout(() => $('libName').focus(), 0);
  }
}
$('libBtn').addEventListener('click', (e) => { e.stopPropagation(); setLibMenu($('libPanel').hidden); });
document.addEventListener('click', (e) => { if (!e.target.closest('#libMenu')) $('libPanel').hidden = true; });

async function refreshLibrary() {
  const box = $('libList');
  try {
    const items = await libApi('GET', '/api/scripts');
    box.replaceChildren();
    if (!items.length) {
      const d = document.createElement('div');
      d.className = 'libEmpty';
      d.textContent = 'No saved scripts yet. Name the current script above and press Save.';
      box.append(d);
      return;
    }
    for (const it of items) {
      const row = document.createElement('div');
      row.className = 'libItem' + (it.id === curId ? ' cur' : '');
      const info = document.createElement('div');
      info.className = 'info';
      const nm = document.createElement('div');
      nm.className = 'nm';
      nm.textContent = it.name;
      const meta = document.createElement('div');
      meta.className = 'meta';
      meta.textContent = `${it.words} words · ${new Date(it.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}`;
      info.append(nm, meta);
      // Clicking the name (or pressing Enter on it) opens the script, like the Open button.
      info.tabIndex = 0;
      info.setAttribute('role', 'button');
      info.title = `Open “${it.name}”`;
      info.addEventListener('click', () => openScript(it.id));
      info.addEventListener('keydown', (e) => { if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); openScript(it.id); } });
      const open = document.createElement('button');
      open.textContent = 'Open';
      open.addEventListener('click', () => openScript(it.id));
      const del = document.createElement('button');
      del.className = 'del';
      del.textContent = 'Delete';
      del.addEventListener('click', () => deleteScript(it));
      row.append(info, open, del);
      box.append(row);
    }
  } catch (e) {
    box.replaceChildren();
    libMsg(e.message, true);
  }
}

async function openScript(id) {
  if (isDirty() && !(await confirmDialog({
    title: id === curId ? 'Revert to the saved version?' : 'Open this script?',
    message: id === curId
      ? 'You have unsaved changes to this script. Reopening it will discard them.'
      : 'You have unsaved changes to the current script. Opening another script will discard them.',
    okText: id === curId ? 'Discard changes' : 'Discard changes and open',
    danger: true,
  }))) return;
  try {
    const r = await libApi('GET', `/api/scripts/${id}`);
    scriptEl.value = r.text;
    curId = r.id;
    curName = r.name;
    savedHash = hashText(r.text);
    manual();
    cancelCountdown();
    onScriptChanged();
    sendPlayback({ playing: false, pos: 0, ease: 0 });
    $('libPanel').hidden = true;
  } catch (e) {
    libMsg(e.message, true);
  }
}

async function saveScript(asNew) {
  const name = $('libName').value.trim() || curName;
  if (!name) { libMsg('Give the script a name first.', true); $('libName').focus(); return; }
  try {
    const body = { name, text: scriptEl.value };
    const r = curId && !asNew ? await libApi('PUT', `/api/scripts/${curId}`, body) : await libApi('POST', '/api/scripts', body);
    curId = r.id;
    curName = r.name;
    savedHash = hashText(r.text);
    updateScriptName();
    scheduleSave();
    libMsg(`Saved “${r.name}”.`);
    refreshLibrary();
  } catch (e) {
    libMsg(e.message, true);
  }
}

async function deleteScript(it) {
  if (!(await confirmDialog({
    title: `Delete “${it.name}”?`,
    message: 'This permanently deletes the saved script. It cannot be undone.',
    okText: 'Delete',
    danger: true,
  }))) return;
  try {
    await libApi('DELETE', `/api/scripts/${it.id}`);
    if (it.id === curId) { curId = null; curName = ''; savedHash = null; updateScriptName(); scheduleSave(); }
    libMsg(`Deleted “${it.name}”.`);
    refreshLibrary();
  } catch (e) {
    libMsg(e.message, true);
  }
}

$('libSave').addEventListener('click', () => saveScript(false));
$('libSaveNew').addEventListener('click', () => saveScript(true));
$('libName').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveScript(false); if (e.key === 'Escape') $('libPanel').hidden = true; });
// Cmd/Ctrl+S: save, or open the panel to name it
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.code === 'KeyS') {
    e.preventDefault();
    if (curId) { $('libName').value = $('libName').value || curName; saveScript(false); } else setLibMenu(true);
  }
});
updateScriptName();

// ---- in-app confirmation dialog --------------------------------------------------
// Escape or a click outside cancels; for destructive actions the safe button has focus.
function confirmDialog({ title, message, okText = 'OK', cancelText = 'Cancel', danger = false, hideCancel = false }) {
  return new Promise((resolve) => {
    const d = $('dlg');
    $('dlgCancel').hidden = hideCancel;
    $('dlgTitle').textContent = title;
    $('dlgMsg').textContent = message;
    $('dlgOk').textContent = okText;
    $('dlgOk').classList.toggle('danger', danger);
    $('dlgCancel').textContent = cancelText;
    d.returnValue = '';
    const onClose = () => {
      d.removeEventListener('close', onClose);
      d.removeEventListener('click', onBackdrop);
      resolve(d.returnValue === 'ok');
    };
    const onBackdrop = (e) => { if (e.target === d) d.close('cancel'); };
    d.addEventListener('close', onClose);
    d.addEventListener('click', onBackdrop);
    d.showModal();
    (danger ? $('dlgCancel') : $('dlgOk')).focus();
  });
}

// ---- Dock app: fill the screen the first time, then remember the window's size and position ----
if (IS_APP) {
  const H = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  let lastBounds = '';
  let tracking = false;
  const reportBounds = () => {
    if (!tracking) return;
    const b = { x: window.screenX, y: window.screenY, w: window.outerWidth, h: window.outerHeight };
    const k = JSON.stringify(b);
    if (k === lastBounds || b.w < 300 || b.h < 300) return;
    lastBounds = k;
    fetch('/api/app-window', { method: 'POST', headers: H, body: k }).catch(() => {});
  };
  (async () => {
    // usable area of this screen: below the menu bar, above the Dock (so: big, but not full screen)
    const area = { x: screen.availLeft ?? 0, y: screen.availTop ?? 0, w: screen.availWidth, h: screen.availHeight };
    let target = area;
    try {
      const saved = (await (await fetch('/api/app-window', { headers: H })).json()).bounds;
      const onScreen = saved && Math.min(saved.x + saved.w, area.x + area.w) - Math.max(saved.x, area.x) >= 300 && Math.min(saved.y + saved.h, area.y + area.h) - Math.max(saved.y, area.y) >= 200;
      if (onScreen && saved.w >= 500 && saved.h >= 400) target = saved;
    } catch { /* first run: fill the screen */ }
    try {
      window.resizeTo(target.w, target.h);
      window.moveTo(target.x, target.y);
    } catch { /* the window cannot be moved; leave it */ }
    setTimeout(() => { tracking = true; reportBounds(); }, 3000); // start remembering once it has settled
  })();
  let boundsTimer = null;
  window.addEventListener('resize', () => { clearTimeout(boundsTimer); boundsTimer = setTimeout(reportBounds, 700); });
  setInterval(reportBounds, 2500); // also catches moves, which fire no event
}

// A note saved just before the page reloaded (e.g. after an update that rebuilt the Dock app).
{
  const note = sessionStorage.getItem('tp.notice');
  if (note) {
    sessionStorage.removeItem('tp.notice');
    confirmDialog({ title: 'Update installed', message: note, okText: 'OK', hideCancel: true });
  }
}
