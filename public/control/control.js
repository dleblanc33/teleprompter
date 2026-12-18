import { Connection } from '/lib/connection.js';
import { Prompter } from '/lib/prompter.js';
import { plainOffset, markupOffset, hashText, parseScript, paragraphJump, paragraphIndexAt, tokenIndexForWord, wordForToken, COLORS, stripColorTags, lastColorTag } from '/shared/script.js';
import { posAt, clamp } from '/shared/timing.js';
import { DEFAULT_SETTINGS, DEFAULT_WPM, sanitizeSettings } from '/shared/settings.js';
import { VoiceFollower } from './voice.js';
import { RichEditor } from './richeditor.js';
import { MacPrompter } from './macprompter.js';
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
let curSource = saved.curSource || null; // { docId, url, synced } while the open script is linked to a Google Doc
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
  conn.send({ type: 'mac', voice: voiceOn });
  sendPlayback({ playing: model.playing, ease: 0 });
}

function sendPlayback({ playing = model.playing, pos = currentPos(), ease, pace } = {}) {
  const w = clamp(pace ?? wpm, 40, 320); // pace: voice tracking's measured speed, without touching the speed slider
  // optimistic local model so the UI/preview react instantly; the echo from the server replaces it
  model = { playing, wpm: w, pos: clamp(pos, 0, total()), t: conn.serverNow(), ease };
  prompter.setModel(model);
  mac.setModel(model);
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
    // a new room code while the Solo Mode window is open: move the window to the new room
    if (room && m.room !== room && macNative && macWindows > 0) macApi('POST', { action: 'open', room: m.room }).catch(() => {});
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
    macWindows = m.macs || 0;
    updateMacBtn();
  })
  .on('maccmd', (m) => {
    // a button or key in the Solo Mode's own window
    if (m.action === 'play') togglePlay();
    else if (m.action === 'voice') setVoice(!voiceOn);
    else if (m.action === 'speed') setWpm(wpm + m.value);
    else if (m.action === 'seek') seekTo(m.value);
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
    mac.setModel(model);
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

// Solo Mode: the same script and playback in a small window under the computer's camera (see macprompter.js).
const mac = new MacPrompter({
  clock,
  getContent: () => parsed,
  getModel: () => model,
  hooks: {
    onTogglePlay: () => togglePlay(),
    onToggleVoice: () => setVoice(!voiceOn),
    onSpeed: (d) => setWpm(wpm + d),
    onSeek: (pos) => seekTo(pos),
    onClosed: () => updateMacBtn(),
  },
});
// On a Mac the app has its own small window for this (no title bar, top and center, always on top). The server opens
// it and it joins this room; "macWindows" is how many are connected. Other copies use Chrome's floating window.
let macNative = false;
let macWindows = 0;
const macApi = (method, body) =>
  fetch('/api/mac-helper', {
    method,
    headers: { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  }).then(async (r) => {
    const data = await r.json().catch(() => ({}));
    if (!r.ok) throw new Error(data.error || 'Request failed.');
    return data;
  });
const macIsOpen = () => mac.isOpen || (macNative && macWindows > 0);
function updateMacBtn() {
  const open = macIsOpen();
  $('macBtn').classList.toggle('on', open);
  $('macBtn').setAttribute('aria-pressed', String(open));
  $('macBtn').setAttribute('aria-label', open ? 'Close Solo Mode' : 'Open Solo Mode');
  $('macBtn').title = open
    ? 'Close Solo Mode'
    : macNative
      ? 'Solo Mode: puts a teleprompter underneath your camera for recording videos on your computer. It stays on top of other apps and voice tracking follows you.'
      : 'Solo Mode: puts a teleprompter in a small window that stays on top of other apps, for recording videos on your computer. It opens in the lower right: drag it under your camera. Voice tracking follows you.';
}
macApi('GET').then((r) => { macNative = !!r.available; updateMacBtn(); }).catch(() => {});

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
    localStorage.setItem(STORE, JSON.stringify({ script, settings, wpm, room, countdown: countdownSecs, pos: currentPos(), curId, curName, curSource, savedHash, voiceLead }));
  } catch { /* quota or private mode */ }
}
window.addEventListener('beforeunload', save);

// ---- script ----------------------------------------------------------------
const scriptEl = $('script'); // the script as text with {color} codes: always the source of truth (hidden in the colored view)
scriptEl.value = script;
const richEl = $('scriptRich');
// The colored view: the words are painted in their colors; the {color} codes are hidden. It writes every change back to scriptEl.
const rich = new RichEditor(richEl, {
  onInput: (markup) => { scriptEl.value = markup; scriptEl.dispatchEvent(new Event('input')); },
  onPending: () => updateSwatches(),
});
let codeView = !rich.supported || (() => { try { return localStorage.getItem('tp.codeView') === '1'; } catch { return false; } })();
function applyView() {
  scriptEl.hidden = !codeView;
  richEl.hidden = codeView;
  $('codeView').checked = codeView;
  $('codeSwitch').hidden = !rich.supported;
}
function setEditorText(t) {
  scriptEl.value = t;
  if (!codeView) rich.setValue(t);
}
const focusEditor = () => (codeView ? scriptEl.focus() : rich.focus());
applyView();
if (!codeView) rich.setValue(script);
$('codeView').addEventListener('change', () => {
  const wantCode = $('codeView').checked;
  if (wantCode === codeView) return;
  try { localStorage.setItem('tp.codeView', wantCode ? '1' : '0'); } catch { /* ignore */ }
  // Switching must not move the view: keep how far down the box is scrolled, and the cursor where it was (carried
  // across by counting visible characters, so the codes never shift it). Nothing is focused or scrolled to the end.
  const from = codeView ? scriptEl : richEl;
  const ratio = from.scrollHeight > from.clientHeight ? from.scrollTop / (from.scrollHeight - from.clientHeight) : 0;
  const keepScroll = (to) => { to.scrollTop = ratio * Math.max(0, to.scrollHeight - to.clientHeight); };
  if (wantCode) {
    const sel = rich.getPlainSelection();
    codeView = true;
    applyView();
    if (sel) scriptEl.setSelectionRange(markupOffset(scriptEl.value, sel.start), markupOffset(scriptEl.value, sel.end));
    keepScroll(scriptEl);
  } else {
    const a = plainOffset(scriptEl.value, scriptEl.selectionStart);
    const b = plainOffset(scriptEl.value, scriptEl.selectionEnd);
    codeView = false;
    rich.setValue(scriptEl.value);
    applyView();
    rich.setPlainSelection(a, b);
    keepScroll(richEl);
  }
});
let scriptTimer = null;
function onScriptChanged() {
  script = scriptEl.value;
  parsed = parseScript(script);
  prompter.setContent(parsed);
  mac.setContent(parsed);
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
  closeLibrary();
  setEditorText(await f.text());
  e.target.value = '';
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
  // two short lines instead of one long one that wraps: the name and version, then the build details
  const title = document.createElement('div');
  title.className = 'verTitle';
  title.textContent = `ScreenCue Prompter ${b.version}`;
  const bits = [];
  if (b.commit) bits.push(`Build ${b.commit}`);
  if (b.built) {
    const d = new Date(`${b.built}T12:00:00`);
    bits.push(Number.isNaN(d.getTime()) ? b.built : d.toLocaleDateString([], { day: 'numeric', month: 'short', year: 'numeric' }));
  }
  const detail = document.createElement('div');
  detail.textContent = bits.join(' · ');
  $('version').replaceChildren(title, ...(bits.length ? [detail] : []));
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
  if (!info.https) add('HTTPS is off, so some devices (an iPad in Safari, for example) will not keep the screen awake: turn off its auto-lock, or run "npm run cert".', 'muted small');
}

// ---- transport -------------------------------------------------------------
let cd = null; // countdown timer
function cancelCountdown() {
  if (!cd) return;
  clearTimeout(cd);
  cd = null;
  $('countOverlay').textContent = '';
  prompter.setCountdown(null);
  mac.setCountdown(null);
  conn.send({ type: 'countdown', n: null });
}
function startCountdown(n) {
  cancelCountdown();
  let left = n;
  const tick = () => {
    if (left > 0) {
      conn.send({ type: 'countdown', n: left });
      prompter.setCountdown(left);
      mac.setCountdown(left);
      $('countOverlay').textContent = left;
      left--;
      cd = setTimeout(tick, 1000);
    } else {
      cd = null;
      $('countOverlay').textContent = '';
      prompter.setCountdown(null);
      mac.setCountdown(null);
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
/** Jump to a place in the script (a click on a line in the Solo Mode). Voice tracking carries on from there. */
function seekTo(pos) {
  cancelCountdown();
  if (voiceOn) {
    voice.reset(tokenIndexForWord(parsed, Math.floor(pos)));
    motion.reset();
    motion.baseWpm = wpm;
    sendPlayback({ playing: false, pos, ease: 450 });
    return;
  }
  manual();
  sendPlayback({ pos, ease: 450 });
}
function jumpPara(dir) {
  manual();
  sendPlayback({ pos: paragraphJump(parsed, currentPos(), dir, (w) => prompter.lineMidAt(w)), ease: 450 });
}

$('play').addEventListener('click', togglePlay);
// Solo Mode: opens a small window under the camera, with voice tracking on (that is how it is meant to be used)
$('macBtn').addEventListener('click', async () => {
  setMenu(false);
  if (macIsOpen()) {
    mac.close();
    if (macNative && macWindows > 0) macApi('POST', { action: 'close', room }).catch(() => {});
    return;
  }
  let opened = false;
  if (macNative) {
    try {
      await macApi('POST', { action: 'open', room });
      opened = true;
    } catch { /* fall back to Chrome's floating window below */ }
  }
  if (!opened) {
    // Chrome only opens its floating window straight from a click, so after a failed try it may refuse this one
    opened = await mac.open();
    if (!opened) { $('voiceMsg').textContent = macNative ? 'The Solo Mode window did not open. Press the Solo Mode button again.' : 'Chrome blocked the small window. Allow pop-ups for this page, then try Solo Mode again.'; return; }
  }
  updateMacBtn();
  mac.setVoice(voiceOn);
  if (!voiceOn) setVoice(true);
});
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
  onMic: (label) => { rememberMic(label); setMicLabel(label); },
});
voice.setScript(parsed.tokens.map((t) => t.norm));

// ---- which microphone Chrome will use (the system default input) ------------------------------
function setMicMessage(text) {
  const el = $('micLabel');
  el.textContent = text;
  el.classList.add('muted');
  el.title = text;
}
function setMicLabel(label, note = '') {
  const el = $('micLabel');
  const name = String(label || '').replace(/^Default\s*-\s*/i, '').trim();
  el.textContent = name || '–';
  el.classList.toggle('muted', !name || !!note);
  el.title = name ? `${label}${note ? ' (' + note + ')' : ''}. Chrome's speech recognizer uses its selected microphone: change it in Chrome's microphone setting or the Mac's Sound input.` : '';
}
// The name of the microphone Chrome really opened last time. Chrome's own microphone choice can differ from
// the Mac's default input, and only an open microphone reports it, so keep it for when voice tracking is off.
const MIC_STORE = 'tp.micLabel';
const micKey = (label) => String(label || '').replace(/^Default\s*-\s*/i, '').trim().toLowerCase();
function rememberMic(label) {
  if (!label || label === 'unavailable' || label === 'default microphone') return;
  try { localStorage.setItem(MIC_STORE, label); } catch { /* ignore */ }
}
function rememberedMic(inputs) {
  let last = '';
  try { last = localStorage.getItem(MIC_STORE) || ''; } catch { /* ignore */ }
  // "Default - …" means Chrome follows the Mac's default input, so the current default is the right answer.
  if (!last || /^Default\s*-/i.test(last)) return null;
  return inputs.find((d) => d.deviceId !== 'default' && micKey(d.label) === micKey(last)) || null; // still plugged in
}
// With microphone permission already granted, the device names are available without opening the mic.
async function refreshMicName() {
  try {
    const perm = await navigator.permissions.query({ name: 'microphone' });
    if (perm.state === 'denied') return setMicMessage('Blocked in Chrome. Allow the microphone for this page.');
    if (perm.state !== 'granted') return setMicMessage('Shown once voice tracking is first turned on');
    const inputs = (await navigator.mediaDevices.enumerateDevices()).filter((d) => d.kind === 'audioinput');
    const def = rememberedMic(inputs) || inputs.find((d) => d.deviceId === 'default') || inputs[0];
    if (def) setMicLabel(def.label);
    else setMicMessage('No microphone found');
  } catch {
    /* the Permissions API is not available: the name appears when voice tracking starts */
  }
}
$('micChange').addEventListener('click', async () => {
  // Chrome will not follow a link to a chrome:// page, so ask the server (this Mac) to open it.
  const msg = $('voiceMsg');
  try {
    await postJson('/api/open-mic-settings');
    msg.textContent = 'Opened Chrome\u2019s microphone setting in a new tab. Choose your microphone there, then come back.';
  } catch {
    try { await navigator.clipboard.writeText('chrome://settings/content/microphone'); } catch { /* ignore */ }
    msg.textContent = 'Paste chrome://settings/content/microphone into a new Chrome tab (it is copied) and choose your microphone there.';
  }
});
navigator.mediaDevices?.addEventListener?.('devicechange', refreshMicName); // plugging in or switching an interface updates it
refreshMicName();

function setVoice(on, message = '') {
  if (on && !VoiceFollower.supported) {
    $('voiceMsg').textContent = 'Voice tracking needs Chrome (Web Speech API).';
    $('voiceOn').checked = false;
    return;
  }
  if (on === voiceOn) { $('voiceMsg').textContent = message; return; }
  voiceOn = on;
  mac.setVoice(on);
  conn.send({ type: 'mac', voice: on });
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
    refreshMicName(); // keep showing which mic is selected, even with voice tracking off
    $('voiceStats').textContent = '';
  }
}
$('voiceOn').addEventListener('change', (e) => setVoice(e.target.checked));
// Reports stopped (the speaker paused or went off script): stop scrolling and hold still.
setInterval(() => {
  if (voiceOn && model.playing && motion.isStale(Date.now())) sendPlayback({ playing: false, pos: currentPos(), ease: 300 });
}, 200);
window.__tp = { voice, mac }; // debugging handle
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
  else if (prompter.forced) { note.textContent = '✓ Preview line breaks match the display'; note.className = 'ok'; mismatchSince = 0; }
  else {
    if (!mismatchSince) mismatchSince = Date.now();
    if (Date.now() - mismatchSince > 2500) {
      note.className = 'warn';
      note.textContent = layoutMsg
        ? 'Waiting for the display to report its new layout…'
        : 'The display has not reported its layout, so the preview may wrap differently. Refresh the display page to load the latest version.';
    }
  }
  docTick();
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
    t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable ||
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
      return updMsg('Updated. Stop the server (Ctrl-C) and start it again, then reload this page and the display.');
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
      return updMsg('Updated. Reload this page and the display.');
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
  $('menuBtn').title = available ? `Update available${latest ? ` (version ${latest})` : ''}. Open this menu and press Check for updates.` : 'Menu: Solo Mode, version and updates';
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

// ---- coloring parts of the script ----------------------------------------------
// Click a color: with text selected, the selection becomes that color ({color} ... {/} tags; color tags already in
// it are replaced). With nothing selected, the color is chosen for what you type next, at the cursor.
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
    b.dataset.color = name;
    b.title = `Make the selected text ${name}, or type in ${name}`;
    b.addEventListener('mousedown', (e) => e.preventDefault()); // keep the text selection
    b.addEventListener('click', () => applyColor(name));
    box.appendChild(b);
  }
  const plain = document.createElement('button');
  plain.type = 'button';
  plain.className = 'plain';
  // the standard "none" sign: a circle with a thin diagonal line, in the text color
  plain.innerHTML = '<svg viewBox="0 0 22 22" width="22" height="22" aria-hidden="true"><circle cx="11" cy="11" r="9" fill="none" stroke="currentColor" stroke-width="1.6"/><line x1="4.6" y1="17.4" x2="17.4" y2="4.6" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>';
  plain.setAttribute('aria-label', 'Plain (no color)');
  plain.title = 'No color: remove the color from the selected text, or type in plain text';
  plain.addEventListener('mousedown', (e) => e.preventDefault());
  plain.addEventListener('click', () => applyColor(null));
  box.appendChild(plain);
})();

// the swatch for the color the cursor is in (or the one just picked for typing) is outlined
function updateSwatches() {
  let cur = null;
  if (codeView) cur = (lastColorTag(scriptEl.value.slice(0, scriptEl.selectionStart || 0)) || '').replace(/[{}]/g, '') || null;
  else cur = rich.pending !== undefined ? rich.pending : rich.colorAtCaret();
  if (cur === '/') cur = null;
  for (const b of $('swatches').querySelectorAll('.sw')) b.classList.toggle('on', b.dataset.color === cur);
  $('swatches').querySelector('.plain').classList.toggle('on', !cur);
}
document.addEventListener('selectionchange', () => { if (document.activeElement === richEl || document.activeElement === scriptEl) updateSwatches(); });

function applyColor(name) {
  // In the colored view the editor's own text (with the fewest codes) is what its selection offsets refer to.
  const text = codeView ? scriptEl.value : rich.getValue();
  let a;
  let b;
  if (codeView) {
    a = scriptEl.selectionStart;
    b = scriptEl.selectionEnd;
  } else {
    const sel = rich.getSelection(); // offsets into the text with codes
    a = sel ? sel.start : 0;
    b = sel ? sel.end : 0;
  }
  if (a === b) {
    // nothing selected: the color is for what gets typed next, right here. Nothing is selected or recolored.
    if (!codeView) {
      if (!rich.getPlainSelection()) { rich.focus(); rich.setPlainSelection(rich.getValue() ? stripColorTags(rich.getValue()).length : 0); }
      rich.focus();
      rich.setPending(name || null);
      return;
    }
    const endTag = lastColorTag(text.slice(0, a)) ?? '{/}';
    const open = name ? `{${name}}` : '{/}';
    const close = name ? endTag : endTag === '{/}' ? '' : endTag;
    scriptEl.focus();
    scriptEl.setSelectionRange(a, a);
    if (!document.execCommand || !document.execCommand('insertText', false, open + close)) {
      scriptEl.setRangeText(open + close, a, a, 'end');
      scriptEl.dispatchEvent(new Event('input', { bubbles: true }));
    }
    scriptEl.setSelectionRange(a + open.length, a + open.length); // the cursor sits between the tags
    return;
  }
  const seg = text.slice(a, b);
  if (!seg.trim()) return;
  const lead = seg.match(/^\s*/)[0];
  const trail = seg.match(/\s*$/)[0];
  const core = stripColorTags(seg.trim());
  // Text after the range must keep the color it had before, so close with whatever was in effect at its end.
  const endTag = lastColorTag(text.slice(0, b)) ?? '{/}';
  const resume = endTag === '{/}' ? '' : endTag;
  const next = lead + (name ? `{${name}}${core}${endTag}` : (resume ? `{/}${core}${resume}` : core)) + trail;
  if (!codeView) {
    const nextText = text.slice(0, a) + next + text.slice(b);
    const from = plainOffset(nextText, a);
    const to = plainOffset(nextText, a + next.length);
    rich.setValue(nextText, false); // false: keep the undo history, so the color change can be undone
    scriptEl.value = rich.getValue();
    rich.focus();
    rich.setPlainSelection(from, to); // leave the recolored words selected
    rich.record();
    scriptEl.dispatchEvent(new Event('input'));
    updateSwatches();
    return;
  }
  const ta = scriptEl;
  ta.focus();
  ta.setSelectionRange(a, b);
  // execCommand keeps the browser's undo history; fall back to setRangeText if unavailable
  if (!document.execCommand || !document.execCommand('insertText', false, next)) {
    ta.setRangeText(next, a, b, 'end');
    ta.dispatchEvent(new Event('input', { bubbles: true }));
  }
  ta.setSelectionRange(a, a + next.length);
  updateSwatches();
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
  // The live text in the box, not the copy that updates 250 ms after typing stops, so a quick click never loses edits.
  const live = scriptEl.value;
  if (curId) return hashText(live) !== savedHash;
  return live.trim() !== '' && live !== SAMPLE; // an untitled, edited script
}
let renamingName = false;
function updateScriptName() {
  if (renamingName) return; // do not replace the box while it is being edited
  const el = $('scriptName');
  $('historyBtn').hidden = !curId; // earlier versions exist only for a saved script
  renderDocChip();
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

// ---- rename the open script: double-click its name next to the New button ------------------
$('scriptName').title = 'Double-click to rename';
$('scriptName').addEventListener('dblclick', () => {
  if (renamingName) return;
  renamingName = true;
  const el = $('scriptName');
  const named = !!curId;
  const input = document.createElement('input');
  input.className = 'nameEdit';
  input.maxLength = 100;
  input.value = named ? curName : '';
  input.placeholder = 'Script name';
  input.setAttribute('aria-label', 'Script name');
  el.replaceChildren(input);
  input.focus();
  input.select();
  let done = false;
  const finish = async (commit) => {
    if (done) return;
    done = true;
    const name = cleanName(input.value);
    renamingName = false;
    try {
      if (commit && name && (!named || name !== curName)) {
        if (named) {
          await libApi('PATCH', `/api/scripts/${curId}`, { name }); // the name only; the text is saved by Save
          curName = name;
          scheduleSave();
        } else {
          await persistScript(name, false); // an untitled script is saved under that name
        }
        if ($('libDlg').open) refreshLibrary();
      }
    } catch (e) {
      confirmDialog({ title: 'Could not rename', message: e.message, okText: 'OK', hideCancel: true });
    }
    updateScriptName();
  };
  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') { e.preventDefault(); finish(true); }
    else if (e.key === 'Escape') { e.preventDefault(); finish(false); }
    e.stopPropagation(); // shortcuts (space, arrows) must not run while typing a name
  });
  input.addEventListener('blur', () => finish(false));
});

// ---- the Scripts popup: folders, open, rename, move, delete, new ----------------------
const cleanName = (n) => {
  if (typeof n !== 'string') return null;
  const t = n.replace(/\s+/g, ' ').trim();
  return t.length >= 1 && t.length <= 100 ? t : null;
};
let libData = { scripts: [], folders: [] };
let libFolder = (() => { try { return localStorage.getItem('tp.libFolder') || ''; } catch { return ''; } })();
const parentOf = (p) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');
const baseOf = (p) => p.slice(p.lastIndexOf('/') + 1);
const joinPath = (a, b) => (a ? `${a}/${b}` : b);
const ICON = {
  folder: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>',
  file: '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round" aria-hidden="true"><path d="M7 3h7l5 5v11a2 2 0 0 1-2 2H7a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2z"/><path d="M14 3v5h5M9 13h6M9 17h6"/></svg>',
};

function openLibrary({ focusName = false } = {}) {
  const d = $('libDlg');
  if (!d.open) d.showModal();
  $('libName').value = curName;
  $('libSearch').value = '';
  libQuery = '';
  libResults = [];
  libMsg('');
  refreshLibrary();
  if (focusName) setTimeout(() => $('libName').focus(), 0);
}
function closeLibrary() { $('libDlg').close(); closeRowMenu(); }
$('libBtn').addEventListener('click', () => openLibrary());
$('libClose').addEventListener('click', closeLibrary);
$('libDlg').addEventListener('click', (e) => {
  if (e.target === $('libDlg')) return closeLibrary();
  if (!e.target.closest('.rowMenu, .more, .crumbMore')) closeRowMenu();
});

async function refreshLibrary() {
  try {
    libData = await libApi('GET', '/api/library');
    if (libFolder && !libData.folders.includes(libFolder)) {
      // the folder was deleted or renamed elsewhere: go up to the nearest one that exists
      while (libFolder && !libData.folders.includes(libFolder)) libFolder = parentOf(libFolder);
    }
    renderLibrary();
  } catch (e) {
    $('libList').replaceChildren();
    libMsg(e.message, true);
  }
}

function goFolder(path) {
  libFolder = path;
  try { localStorage.setItem('tp.libFolder', path); } catch { /* ignore */ }
  closeRowMenu();
  libMsg('');
  renderLibrary();
}

// ---- drag and drop: drop a script or folder onto a folder, or onto the trail at the top, to move it ----
let dragItem = null; // { kind: 'script', id, folder, name } or { kind: 'folder', path }
function canDrop(item, target) {
  if (!item) return false;
  if (item.kind === 'script') return target !== (item.folder || '');
  return target !== item.path && !target.startsWith(item.path + '/') && target !== parentOf(item.path); // not into itself, not where it already is
}
async function dropOn(target) {
  const item = dragItem;
  dragItem = null;
  if (!canDrop(item, target)) return;
  if (item.kind === 'script') {
    try {
      await libApi('PATCH', `/api/scripts/${item.id}`, { folder: target });
      libMsg(`Moved “${item.name}” to ${target ? '“' + baseOf(target) + '”' : 'the top level'}.`);
      refreshLibrary();
    } catch (e) { libMsg(e.message, true); }
  } else {
    await applyFolderMove(item.path, joinPath(target, baseOf(item.path)));
  }
}
function makeDropTarget(el, targetPath) {
  el.addEventListener('dragover', (e) => {
    if (!canDrop(dragItem, targetPath)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'move';
    el.classList.add('dropTarget');
  });
  el.addEventListener('dragleave', (e) => { if (!el.contains(e.relatedTarget)) el.classList.remove('dropTarget'); });
  el.addEventListener('drop', (e) => {
    e.preventDefault();
    el.classList.remove('dropTarget');
    dropOn(targetPath);
  });
}
function makeDraggable(el, item) {
  el.draggable = true;
  el.addEventListener('dragstart', (e) => {
    dragItem = item;
    e.dataTransfer.effectAllowed = 'move';
    e.dataTransfer.setData('text/plain', item.name || item.path);
    closeRowMenu();
    setTimeout(() => el.classList.add('dragging'), 0);
  });
  el.addEventListener('dragend', () => {
    dragItem = null;
    el.classList.remove('dragging');
    for (const x of document.querySelectorAll('#libDlg .dropTarget')) x.classList.remove('dropTarget');
  });
}

let libQuery = '';
let libResults = [];
let libSearchTimer = null;
function markInto(el, text, q) {
  // show `text` with every occurrence of `q` highlighted (built from text nodes, never HTML)
  const lower = text.toLowerCase();
  const needle = q.toLowerCase();
  let i = 0;
  for (;;) {
    const j = lower.indexOf(needle, i);
    if (j < 0 || !needle) break;
    el.append(text.slice(i, j));
    const m = document.createElement('mark');
    m.textContent = text.slice(j, j + needle.length);
    el.append(m);
    i = j + needle.length;
  }
  el.append(text.slice(i));
}
function renderSearch() {
  const crumbs = $('libCrumbs');
  crumbs.replaceChildren();
  const here = document.createElement('span');
  here.className = 'here';
  here.textContent = `Search results for “${libQuery}”`;
  crumbs.append(here);
  const box = $('libList');
  box.replaceChildren();
  for (const it of libResults) {
    const r = document.createElement('div');
    r.className = 'libItem script' + (it.id === curId ? ' cur' : '');
    r.tabIndex = 0;
    r.setAttribute('role', 'button');
    r.title = `Open “${it.name}”`;
    r.innerHTML = ICON.file;
    const info = document.createElement('div');
    info.className = 'info';
    const nm = document.createElement('div');
    nm.className = 'nm';
    markInto(nm, it.name, libQuery);
    const sub = document.createElement('div');
    sub.className = 'sub';
    sub.append(`${it.folder ? it.folder.split('/').join(' › ') : 'All scripts'}${it.snippet ? ' · ' : ''}`);
    if (it.snippet) markInto(sub, stripColorTags(it.snippet), libQuery);
    info.append(nm, sub);
    const more = document.createElement('button');
    more.className = 'more';
    more.textContent = '⋯';
    more.setAttribute('aria-label', `Options for ${it.name}`);
    more.addEventListener('click', (e) => { e.stopPropagation(); showRowMenu(more, [['Rename', () => renameScript(it)], ['History…', () => openHistory(it.id, it.name)], ...docMenu(it), ['Move to…', () => moveScript(it)], ['Delete', () => deleteScript(it), true]]); });
    r.append(info, more);
    r.addEventListener('click', () => openScript(it.id));
    r.addEventListener('keydown', (e) => { if (e.target === r && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); openScript(it.id); } });
    box.append(r);
  }
  if (!libResults.length) {
    const d = document.createElement('div');
    d.className = 'libEmpty';
    d.textContent = `Nothing found for “${libQuery}”.`;
    box.append(d);
  }
}
$('libSearch').addEventListener('input', () => {
  libQuery = $('libSearch').value.trim();
  clearTimeout(libSearchTimer);
  if (libQuery.length < 2) { libResults = []; renderLibrary(); return; }
  libSearchTimer = setTimeout(async () => {
    const q = libQuery;
    try {
      const found = await libApi('GET', `/api/search?q=${encodeURIComponent(q)}`);
      if (q === libQuery) { libResults = found; renderLibrary(); }
    } catch (e) { libMsg(e.message, true); }
  }, 180);
});
$('libSearch').addEventListener('keydown', (e) => {
  if (e.key === 'Escape' && $('libSearch').value) { e.preventDefault(); e.stopPropagation(); $('libSearch').value = ''; libQuery = ''; libResults = []; renderLibrary(); }
});

function renderLibrary() {
  if (libQuery.length >= 2) return renderSearch();
  // breadcrumb
  const crumbs = $('libCrumbs');
  crumbs.replaceChildren();
  const parts = libFolder ? libFolder.split('/') : [];
  const mk = (label, path, here) => {
    const el = document.createElement(here ? 'span' : 'button');
    el.textContent = label;
    if (here) el.className = 'here';
    else { el.addEventListener('click', () => goFolder(path)); makeDropTarget(el, path); }
    return el;
  };
  crumbs.append(mk('All scripts', '', parts.length === 0));
  // Deep folders do not all fit: keep the last two, and fold the ones in between into a "…" that lists them,
  // so the row (and the buttons beside it) never change size however deep you go.
  const KEEP = 2;
  const hidden = parts.length > KEEP ? parts.length - KEEP : 0;
  const addSep = () => {
    const sep = document.createElement('span');
    sep.className = 'sep';
    sep.textContent = '›';
    crumbs.append(sep);
  };
  if (hidden) {
    addSep();
    const more = document.createElement('button');
    more.className = 'crumbMore';
    more.textContent = '…';
    more.setAttribute('aria-label', 'Show the folders in between');
    more.title = parts.slice(0, hidden).join(' › ');
    more.addEventListener('click', (e) => {
      e.stopPropagation();
      showRowMenu(more, parts.slice(0, hidden).map((p, i) => [p, () => goFolder(parts.slice(0, i + 1).join('/'))]));
    });
    crumbs.append(more);
  }
  parts.forEach((part, i) => {
    if (i < hidden) return;
    addSep();
    crumbs.append(mk(part, parts.slice(0, i + 1).join('/'), i === parts.length - 1));
  });

  // rows: folders first, then scripts
  const box = $('libList');
  box.replaceChildren();
  const subfolders = libData.folders.filter((f) => parentOf(f) === libFolder).sort((a, b) => a.localeCompare(b));
  const scripts = libData.scripts.filter((s) => (s.folder || '') === libFolder).sort((a, b) => b.updated - a.updated);
  const countIn = (f) => libData.scripts.filter((s) => (s.folder || '') === f || (s.folder || '').startsWith(f + '/')).length;

  const row = (cls, icon, name, meta, onOpen, menuItems, title, drag, dropPath) => {
    const r = document.createElement('div');
    r.className = 'libItem ' + cls;
    r.tabIndex = 0;
    r.setAttribute('role', 'button');
    r.title = title;
    r.innerHTML = icon;
    const info = document.createElement('div');
    info.className = 'info';
    const nm = document.createElement('div');
    nm.className = 'nm';
    nm.textContent = name;
    const mt = document.createElement('div');
    mt.className = 'meta';
    mt.textContent = meta;
    info.append(nm, mt);
    const more = document.createElement('button');
    more.className = 'more';
    more.textContent = '⋯';
    more.title = 'Rename, move or delete';
    more.setAttribute('aria-label', `Options for ${name}`);
    more.addEventListener('click', (e) => { e.stopPropagation(); showRowMenu(more, menuItems); });
    r.append(info, more);
    r.addEventListener('click', onOpen);
    if (drag) makeDraggable(r, drag);
    if (dropPath !== undefined) makeDropTarget(r, dropPath);
    r.addEventListener('keydown', (e) => { if (e.target === r && (e.key === 'Enter' || e.key === ' ')) { e.preventDefault(); onOpen(); } });
    box.append(r);
    return r;
  };

  for (const f of subfolders) {
    const n = countIn(f);
    row('folder', ICON.folder, baseOf(f), `${n} script${n === 1 ? '' : 's'}`, () => goFolder(f), [
      ['Rename', () => renameFolder(f)],
      ['Move to…', () => moveFolder(f)],
      ['Delete', () => deleteFolder(f), true],
    ], `Open the folder “${baseOf(f)}”. Drop a script here to move it in.`, { kind: 'folder', path: f, name: baseOf(f) }, f);
  }
  for (const it of scripts) {
    row('script' + (it.id === curId ? ' cur' : ''), ICON.file, it.name, `${it.words} words · ${new Date(it.updated).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' })}${it.linked ? ' · Google Doc' : ''}`, () => openScript(it.id), [
      ['Rename', () => renameScript(it)],
      ['History…', () => openHistory(it.id, it.name)],
      ...docMenu(it),
      ['Move to…', () => moveScript(it)],
      ['Delete', () => deleteScript(it), true],
    ], `Open “${it.name}”. Drag it onto a folder to move it.`, { kind: 'script', id: it.id, folder: it.folder || '', name: it.name });
  }
  if (!subfolders.length && !scripts.length) {
    const d = document.createElement('div');
    d.className = 'libEmpty';
    d.textContent = libFolder ? 'This folder is empty.' : 'No saved scripts yet.';
    box.append(d);
  }
}

// small "⋯" menu for a row
let rowMenuEl = null;
function closeRowMenu() { rowMenuEl?.remove(); rowMenuEl = null; }
function showRowMenu(anchor, items) {
  const again = rowMenuEl && rowMenuEl.dataset.for === anchor.getAttribute('aria-label');
  closeRowMenu();
  if (again) return;
  const m = document.createElement('div');
  m.className = 'rowMenu';
  m.dataset.for = anchor.getAttribute('aria-label');
  for (const [label, fn, danger] of items) {
    const b = document.createElement('button');
    b.textContent = label;
    if (danger) b.className = 'del';
    b.addEventListener('click', (e) => { e.stopPropagation(); closeRowMenu(); fn(); });
    m.append(b);
  }
  const dlgBox = $('libDlg').getBoundingClientRect();
  const a = anchor.getBoundingClientRect();
  $('libDlg').append(m);
  m.style.top = `${a.bottom - dlgBox.top + 2}px`;
  m.style.left = `${Math.max(8, a.right - dlgBox.left - m.offsetWidth)}px`;
  rowMenuEl = m;
}

// ---- saving -------------------------------------------------------------------------
async function persistScript(name, asNew) {
  const body = { name, text: scriptEl.value };
  if (!curId || asNew) body.folder = libFolder; // a script saved for the first time lands in the folder you are looking at
  const r = curId && !asNew ? await libApi('PUT', `/api/scripts/${curId}`, body) : await libApi('POST', '/api/scripts', body);
  curId = r.id;
  curName = r.name;
  curSource = r.source || null;
  savedHash = hashText(r.text);
  updateScriptName();
  scheduleSave();
  return r;
}

async function saveScript(asNew) {
  const name = $('libName').value.trim() || curName;
  if (!name) { libMsg('Give the script a name first.', true); $('libName').focus(); return; }
  try {
    await persistScript(name, asNew);
    // Saved: close the popup (the dot after the script's name has gone, which is the confirmation). For Save as new,
    // the copy is now the open script, right there in the editor.
    closeLibrary();
  } catch (e) {
    libMsg(e.message, true);
  }
}

/**
 * Before leaving the current script (to open another, or start a blank one): if it has unsaved changes,
 * offer to save them. Resolves true to go ahead, false to stay.
 */
async function resolveUnsaved(okText) {
  if (!isDirty()) return true;
  let note = '';
  for (;;) {
    const named = !!curId;
    const r = await askDialog({
      title: named ? `Save “${curName}” first?` : 'Save this script first?',
      message: note || (named ? 'You have changes that are not saved.' : 'This script has no name yet. Name it to save it, or choose Don’t save.'),
      input: named ? null : { placeholder: 'Script name', value: '' },
      okText,
      midText: 'Don’t save',
    });
    if (r.button === 'cancel') return false;
    if (r.button === 'mid') return true;
    const name = named ? curName : cleanName(r.value);
    if (!name) { note = 'Enter a name for the script, or choose Don’t save.'; continue; }
    try {
      await persistScript(name, false);
      return true;
    } catch (e) {
      note = e.message;
    }
  }
}

// ---- opening, new, rename, move, delete ----------------------------------------------------
function loadIntoEditor(r) {
  setEditorText(r ? r.text : '');
  curId = r ? r.id : null;
  curName = r ? r.name : '';
  curSource = (r && r.source) || null;
  savedHash = r ? hashText(r.text) : null;
  manual();
  cancelCountdown();
  onScriptChanged();
  sendPlayback({ playing: false, pos: 0, ease: 0 });
  scheduleSave();
}

async function openScript(id) {
  if (id === curId) {
    if (isDirty() && !(await confirmDialog({
      title: 'Revert to the saved version?',
      message: 'You have unsaved changes to this script. Reopening it will discard them.',
      okText: 'Discard changes',
      danger: true,
    }))) return;
  } else if (!(await resolveUnsaved('Save and open'))) return;
  try {
    loadIntoEditor(await libApi('GET', `/api/scripts/${id}`));
    closeLibrary();
  } catch (e) {
    libMsg(e.message, true);
  }
}

async function newScript() {
  if (!(await resolveUnsaved('Save and start new'))) return;
  loadIntoEditor(null);
  closeLibrary();
  focusEditor();
}
$('newScriptBtn').addEventListener('click', newScript);
$('libNew').addEventListener('click', newScript);

async function renameScript(it) {
  const r = await askDialog({ title: 'Rename script', input: { value: it.name }, okText: 'Rename' });
  if (r.button !== 'ok') return;
  const name = cleanName(r.value);
  if (!name) return libMsg('Enter a name (up to 100 characters).', true);
  try {
    await libApi('PATCH', `/api/scripts/${it.id}`, { name });
    if (it.id === curId) { curName = name; updateScriptName(); scheduleSave(); }
    libMsg(`Renamed to “${name}”.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}

const folderChoices = (exclude) => [
  { value: '', label: 'All scripts (top level)' },
  ...libData.folders.filter((f) => !exclude || !(f === exclude || f.startsWith(exclude + '/'))).map((f) => ({ value: f, label: f.split('/').join(' › ') })),
];

async function moveScript(it) {
  const r = await askDialog({ title: `Move “${it.name}”`, select: { options: folderChoices(), value: it.folder || '' }, okText: 'Move' });
  if (r.button !== 'ok' || r.value === (it.folder || '')) return;
  try {
    await libApi('PATCH', `/api/scripts/${it.id}`, { folder: r.value });
    libMsg(`Moved “${it.name}”.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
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
  } catch (e) { libMsg(e.message, true); }
}

async function newFolder() {
  const r = await askDialog({ title: libFolder ? `New folder in “${baseOf(libFolder)}”` : 'New folder', input: { placeholder: 'Folder name' }, okText: 'Create' });
  if (r.button !== 'ok') return;
  const name = (r.value || '').trim();
  if (!name || name.includes('/')) return libMsg('Enter a folder name without slashes.', true);
  try {
    await libApi('POST', '/api/folders', { path: joinPath(libFolder, name) });
    libMsg(`Created “${name}”.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}
$('libNewFolder').addEventListener('click', newFolder);

async function renameFolder(f) {
  const r = await askDialog({ title: 'Rename folder', input: { value: baseOf(f) }, okText: 'Rename' });
  if (r.button !== 'ok') return;
  const name = (r.value || '').trim();
  if (!name || name.includes('/')) return libMsg('Enter a folder name without slashes.', true);
  await applyFolderMove(f, joinPath(parentOf(f), name));
}
async function moveFolder(f) {
  const r = await askDialog({ title: `Move the folder “${baseOf(f)}”`, select: { options: folderChoices(f), value: parentOf(f) }, okText: 'Move' });
  if (r.button !== 'ok' || r.value === parentOf(f)) return;
  await applyFolderMove(f, joinPath(r.value, baseOf(f)));
}
async function applyFolderMove(from, to) {
  if (from === to) return;
  try {
    await libApi('PUT', '/api/folders', { from, to });
    if (libFolder === from || libFolder.startsWith(from + '/')) libFolder = to + libFolder.slice(from.length);
    libMsg('Done.');
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}
async function deleteFolder(f) {
  const inFolder = (x) => x === f || x.startsWith(f + '/');
  const scripts = libData.scripts.filter((s) => s.folder && inFolder(s.folder)).length;
  const subs = libData.folders.filter((x) => x !== f && x.startsWith(f + '/')).length;
  const full = scripts > 0 || subs > 0;
  if (!full) {
    if (!(await confirmDialog({ title: `Delete the folder “${baseOf(f)}”?`, message: 'It is empty.', okText: 'Delete folder', danger: true }))) return;
  } else {
    const what = [scripts && `${scripts} script${scripts === 1 ? '' : 's'}`, subs && `${subs} folder${subs === 1 ? '' : 's'}`].filter(Boolean).join(' and ');
    const r = await askDialog({
      title: `Delete “${baseOf(f)}” and everything in it?`,
      message: `This permanently deletes ${what} inside it, with their earlier versions. It cannot be undone. Type DELETE to confirm.`,
      input: { placeholder: 'DELETE' }, okText: 'Delete everything', requireText: 'DELETE', danger: true,
    });
    if (r.button !== 'ok' || (r.value || '').trim() !== 'DELETE') return;
  }
  try {
    const r = await libApi('DELETE', `/api/folders?path=${encodeURIComponent(f)}${full ? '&contents=DELETE' : ''}`);
    if (libFolder === f || libFolder.startsWith(f + '/')) libFolder = parentOf(f);
    if (curId && (r.ids || []).includes(curId)) { curId = null; curSource = null; docPending = null; setDocNote(); savedHash = ''; updateScriptName(); scheduleSave(); } // the open text stays in the editor, as an unsaved script
    libMsg(full ? `Deleted “${baseOf(f)}” and ${r.scripts} script${r.scripts === 1 ? '' : 's'}.` : `Deleted “${baseOf(f)}”.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}

// ---- backup: export everything to a file, import it back ---------------------------------------
async function exportAll() {
  try {
    const r = await fetch('/api/export', { headers: { 'X-Requested-With': 'teleprompter' } });
    if (!r.ok) throw new Error((await r.json().catch(() => ({}))).error || `HTTP ${r.status}`);
    const blob = await r.blob();
    const name = (/filename="([^"]+)"/.exec(r.headers.get('content-disposition') || '') || [])[1] || 'ScreenCue-Prompter-scripts.json';
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    document.body.append(a);
    a.click();
    a.remove();
    setTimeout(() => URL.revokeObjectURL(url), 10000);
    libMsg(`Saved “${name}” to your Downloads folder. Keep it somewhere safe.`);
  } catch (e) { libMsg(e.message, true); }
}
$('libMore').addEventListener('click', (e) => {
  e.stopPropagation();
  showRowMenu($('libMore'), [['Import text file (.txt)…', () => $('file').click()], ['Import from backup…', () => $('libImportFile').click()], ['Export all scripts (backup)', exportAll]]);
});
$('libImportFile').addEventListener('change', async (e) => {
  const f = e.target.files[0];
  e.target.value = '';
  if (!f) return;
  let bundle;
  try { bundle = JSON.parse(await f.text()); } catch { return libMsg('That file is not a valid backup.', true); }
  try {
    const r = await libApi('POST', '/api/import', bundle);
    const bits = [`${r.added} new`];
    if (r.copies) bits.push(`${r.copies} added as copies because a different version was already here`);
    if (r.skipped) bits.push(`${r.skipped} already here`);
    if (r.invalid) bits.push(`${r.invalid} skipped as invalid`);
    libMsg(`Imported: ${bits.join(', ')}.`);
    refreshLibrary();
  } catch (err) { libMsg(err.message, true); }
});

// ---- Google Docs: a script linked to a doc shared as "Anyone with the link can view". It only checks the doc when asked (Sync now). ----
const docLink = (src) => src.url || `https://docs.google.com/document/d/${src.docId}/edit`;
const clockText = (t) => new Date(t).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' });
let docNote = ''; // a one-off status line ("checking…", an error) shown on the chip instead of the sync time
let docWarn = false;
let docPending = null; // newer doc text waiting for the script to be paused
let docAsked = ''; // the doc text we already asked about while there were unsaved edits
let docBusy = false;
function renderDocChip() {
  const chip = $('docChip');
  const btn = $('docSync');
  chip.hidden = !curSource;
  btn.hidden = !curSource;
  if (!curSource) return;
  chip.href = docLink(curSource);
  chip.textContent = docNote || `Google Doc · last synced ${clockText(curSource.synced)}`;
  chip.classList.toggle('warn', docWarn);
  chip.title = 'This script is linked to a Google Doc; click to open the doc. It only checks the doc when you press Sync now, and then the doc’s text replaces this script’s (the old text is kept in History).';
}
function setDocNote(text = '', warn = false) {
  docNote = text;
  docWarn = warn;
  renderDocChip();
}
/** Put a doc's text into the open script (it is the saved text, so nothing shows as unsaved). */
function applyDocRecord(rec) {
  docPending = null;
  docAsked = '';
  setEditorText(rec.text);
  savedHash = hashText(rec.text);
  curName = rec.name;
  curSource = rec.source || curSource;
  onScriptChanged();
  setDocNote();
  scheduleSave();
}
async function handleDocChange(rec) {
  if (rec.id !== curId) return;
  if (isDirty()) {
    if (docAsked === rec.text) return setDocNote('Doc changed; your edits here are kept', true);
    docAsked = rec.text;
    const use = await confirmDialog({
      title: 'The Google Doc changed',
      message: 'The doc has new text, but this script has edits that are not saved. Use the doc’s version (your edits stay in History only if you saved them), or keep your edits?',
      okText: 'Use the doc’s version',
      cancelText: 'Keep my edits',
      danger: true,
    });
    if (rec.id !== curId) return;
    if (use) return applyDocRecord(rec);
    return setDocNote('Doc changed; your edits here are kept', true);
  }
  if (model.playing || voiceOn || cd) {
    docPending = rec; // never change the words under a speaker who is reading
    return setDocNote('Doc updated · applies when you pause');
  }
  applyDocRecord(rec);
}
async function syncDoc({ manual = false } = {}) {
  if (!curId || !curSource || docBusy) return;
  const id = curId;
  docBusy = true;
  if (manual) setDocNote('Checking the Google Doc…');
  try {
    const r = await libApi('POST', '/api/gdoc/sync', { id });
    if (id !== curId) return;
    if (r.changed) await handleDocChange(r.record);
    else {
      if (r.source) curSource = r.source;
      if (manual) {
        // nothing new in the doc: say so (and that this script's own edits are untouched), then go back to the usual label
        setDocNote('Doc unchanged · your edits kept');
        setTimeout(() => { if (docNote.startsWith('Doc unchanged')) setDocNote(); }, 5000);
      } else if (!docPending && !docWarn) setDocNote();
    }
  } catch (e) {
    if (id === curId) setDocNote(manual ? e.message : 'Could not reach the Google Doc', true);
  } finally {
    docBusy = false;
  }
}
$('docSync').addEventListener('click', () => syncDoc({ manual: true }));
// called from the 150 ms tick: apply a waiting doc change once the script is paused
function docTick() {
  if (docPending && docPending.id === curId && !model.playing && !voiceOn && !cd && !isDirty()) applyDocRecord(docPending);
}

const DOC_HELP = 'Paste the document’s link. In Google Docs, choose Share and set General access to “Anyone with the link” (Viewer), so this app can read it.';
// docs already linked to a saved script, newest first, so they can be picked instead of pasted
async function recentDocs() {
  try {
    const items = (await libApi('GET', '/api/library')).scripts || [];
    const seen = new Set();
    const out = items.filter((s) => s.linked && s.docUrl).sort((a, b) => (b.syncedAt || 0) - (a.syncedAt || 0))
      .filter((s) => { const k = s.docUrl; if (seen.has(k)) return false; seen.add(k); return true; })
      .slice(0, 6).map((s) => ({ label: s.name, value: s.docUrl }));
    out.label = 'Or pick a doc you used before';
    return out;
  } catch { return []; }
}
async function askDocUrl(title, extra = '') {
  const recent = await recentDocs();
  const r = await askDialog({ title, message: `${DOC_HELP}${extra ? ' ' + extra : ''}`, input: { placeholder: 'https://docs.google.com/document/d/…' }, okText: 'Continue', recent });
  return r.button === 'ok' ? (r.value || '').trim() : null;
}
async function newFromDoc() {
  const url = await askDocUrl('New script from a Google Doc', 'It is saved in the folder you are viewing and stays linked to the doc; press Sync now later to bring in changes.');
  if (!url) return;
  if (!(await resolveUnsaved('Save and continue'))) return;
  libMsg('Reading the Google Doc…');
  try {
    const r = await libApi('POST', '/api/gdoc/new', { url, folder: libFolder });
    loadIntoEditor(r.record);
    closeLibrary();
  } catch (e) { libMsg(e.message, true); }
}
$('libDoc').addEventListener('click', newFromDoc);
async function linkToDoc(it) {
  const url = await askDocUrl(`Link “${it.name}” to a Google Doc`, 'Linking replaces this script’s text with the doc’s; the current text stays in History.');
  if (!url) return;
  if (it.id === curId && !(await resolveUnsaved('Save, then link'))) return;
  libMsg('Reading the Google Doc…');
  try {
    const r = await libApi('POST', '/api/gdoc/link', { id: it.id, url });
    if (it.id === curId) { curSource = r.record.source; applyDocRecord(r.record); }
    libMsg(`Linked. “${it.name}” is now linked to the Google Doc. Press Sync now to bring in later changes.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}
async function unlinkDoc(it) {
  try {
    await libApi('POST', '/api/gdoc/unlink', { id: it.id });
    if (it.id === curId) { curSource = null; docPending = null; setDocNote(); }
    libMsg(`“${it.name}” is no longer linked to its Google Doc. The text stays as it is.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}
async function syncRow(it) {
  libMsg('Checking the Google Doc…');
  try {
    const r = await libApi('POST', '/api/gdoc/sync', { id: it.id });
    if (r.changed && it.id === curId) await handleDocChange(r.record);
    libMsg(r.changed ? `Updated “${it.name}” from its Google Doc.` : `“${it.name}” is already up to date.`);
    refreshLibrary();
  } catch (e) { libMsg(e.message, true); }
}
const docMenu = (it) => (it.linked ? [['Sync now', () => syncRow(it)], ['Unlink from Google Doc', () => unlinkDoc(it)]] : [['Link to Google Doc…', () => linkToDoc(it)]]);

// ---- earlier versions of a script ---------------------------------------------------------------
const whenText = (t) => new Date(t).toLocaleString([], { dateStyle: 'medium', timeStyle: 'short' });
async function openHistory(id, name) {
  $('histTitle').textContent = `Earlier versions of “${name}”`;
  const list = $('histList');
  list.replaceChildren();
  const d = $('histDlg');
  if (!d.open) d.showModal();
  try {
    const items = await libApi('GET', `/api/scripts/${id}/history`);
    if (!items.length) {
      const e = document.createElement('div');
      e.className = 'histEmpty';
      e.textContent = 'No earlier versions yet. They appear after you save changes to this script.';
      list.append(e);
      return;
    }
    for (const h of items) {
      const row = document.createElement('div');
      row.className = 'histItem';
      const info = document.createElement('div');
      info.className = 'info';
      info.innerHTML = '<div class="when"></div><div class="meta"></div><div class="prev"></div>';
      info.querySelector('.when').textContent = whenText(h.at);
      info.querySelector('.meta').textContent = `${h.words} word${h.words === 1 ? '' : 's'}${h.name !== name ? ` · was named “${h.name}”` : ''}`;
      const prev = info.querySelector('.prev');
      const short = stripColorTags(h.preview) + (h.words > 24 ? '…' : '');
      prev.textContent = short;
      let full = false;
      prev.style.cursor = 'pointer';
      prev.title = 'Click to read the whole version';
      prev.addEventListener('click', async () => {
        if (full) { row.classList.remove('open'); prev.textContent = short; full = false; return; }
        try { prev.textContent = stripColorTags((await libApi('GET', `/api/scripts/${id}/history/${h.index}`)).text); row.classList.add('open'); full = true; } catch (e) { prev.textContent = e.message; }
      });
      const restore = document.createElement('button');
      restore.textContent = 'Restore';
      restore.title = 'Load this version into the editor (not saved until you press Save)';
      restore.addEventListener('click', () => restoreVersion(id, h.index, h.at));
      row.append(info, restore);
      list.append(row);
    }
  } catch (e) {
    const err = document.createElement('div');
    err.className = 'histEmpty';
    err.textContent = e.message;
    list.append(err);
  }
}
async function restoreVersion(id, index, at) {
  try {
    const v = await libApi('GET', `/api/scripts/${id}/history/${index}`);
    if (id !== curId) {
      if (!(await resolveUnsaved('Save and open'))) return;
      loadIntoEditor(await libApi('GET', `/api/scripts/${id}`));
    } else if (isDirty() && !(await confirmDialog({
      title: 'Replace your unsaved changes?',
      message: 'The editor has changes that are not saved. Restoring this version replaces them.',
      okText: 'Replace',
      danger: true,
    }))) return;
    setEditorText(v.text);
    onScriptChanged();
    $('histDlg').close();
    closeLibrary();
    await confirmDialog({
      title: 'Version loaded',
      message: `This is the version from ${whenText(at)}. It is not saved yet: press Save (or Cmd/Ctrl+S) to keep it, or reopen the script to go back.`,
      okText: 'OK',
      hideCancel: true,
    });
  } catch (e) {
    libMsg(e.message, true);
  }
}
$('historyBtn').addEventListener('click', () => { if (curId) openHistory(curId, curName); });
$('histClose').addEventListener('click', () => $('histDlg').close());
$('histDlg').addEventListener('click', (e) => { if (e.target === $('histDlg')) $('histDlg').close(); });

$('libSave').addEventListener('click', () => saveScript(false));
$('libSaveNew').addEventListener('click', () => saveScript(true));
$('libName').addEventListener('keydown', (e) => { if (e.key === 'Enter') saveScript(false); });
// Cmd/Ctrl+S: save the current script, or open the popup to name it
window.addEventListener('keydown', (e) => {
  if ((e.metaKey || e.ctrlKey) && e.code === 'KeyS') {
    e.preventDefault();
    if (curId) saveScript(false).then(() => $('libName') && ($('libName').value = curName));
    else openLibrary({ focusName: true });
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

/**
 * A general in-app question: optional text input, optional list to pick from, and up to three buttons.
 * Resolves { button: 'ok' | 'mid' | 'cancel', value } where value is the text or the chosen option.
 */
function askDialog({ title, message = '', input = null, select = null, okText = 'OK', midText = '', cancelText = 'Cancel', recent = null, requireText = '', danger = false }) {
  return new Promise((resolve) => {
    const d = $('dlg');
    $('dlgTitle').textContent = title;
    $('dlgMsg').textContent = message;
    $('dlgMsg').hidden = !message;
    $('dlgOk').textContent = okText;
    $('dlgOk').classList.toggle('danger', !!danger);
    $('dlgOk').disabled = !!requireText; // a dangerous step stays locked until the exact word is typed
    $('dlgCancel').hidden = false;
    $('dlgCancel').textContent = cancelText;
    $('dlgMid').hidden = !midText;
    $('dlgMid').textContent = midText;
    const inp = $('dlgInput');
    inp.hidden = !input;
    if (input) { inp.value = input.value || ''; inp.placeholder = input.placeholder || ''; }
    const sel = $('dlgSelect');
    sel.hidden = !select;
    if (select) {
      sel.replaceChildren(...select.options.map((o) => { const el = document.createElement('option'); el.value = o.value; el.textContent = o.label; return el; }));
      sel.value = select.value ?? '';
    }
    const rec = $('dlgRecent');
    rec.hidden = !(recent && recent.length);
    rec.replaceChildren();
    if (!rec.hidden) {
      const lbl = document.createElement('div'); lbl.className = 'lbl'; lbl.textContent = recent.label || 'Recent';
      rec.append(lbl);
      for (const it of recent) {
        const b = document.createElement('button');
        b.type = 'button'; b.textContent = it.label; b.title = it.value;
        b.addEventListener('click', () => { inp.value = it.value; $('dlgOk').click(); });
        rec.append(b);
      }
    }
    d.returnValue = '';
    const onKey = (e) => { if (e.key === 'Enter' && e.target === inp) { e.preventDefault(); if (!$('dlgOk').disabled) $('dlgOk').click(); } };
    const onType = () => { if (requireText) $('dlgOk').disabled = inp.value.trim() !== requireText; };
    if (requireText) inp.addEventListener('input', onType);
    const onClose = () => {
      d.removeEventListener('close', onClose);
      d.removeEventListener('click', onBackdrop);
      inp.removeEventListener('keydown', onKey);
      inp.removeEventListener('input', onType);
      $('dlgOk').disabled = false;
      $('dlgOk').classList.remove('danger');
      const button = d.returnValue === 'ok' || d.returnValue === 'mid' ? d.returnValue : 'cancel';
      $('dlgMid').hidden = true;
      $('dlgMsg').hidden = false;
      inp.hidden = true;
      sel.hidden = true;
      rec.hidden = true;
      resolve({ button, value: input ? inp.value : select ? sel.value : undefined });
    };
    const onBackdrop = (e) => { if (e.target === d) d.close('cancel'); };
    d.addEventListener('close', onClose);
    d.addEventListener('click', onBackdrop);
    inp.addEventListener('keydown', onKey);
    d.showModal();
    (input ? inp : select ? sel : $('dlgOk')).focus();
    if (input) inp.select();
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
