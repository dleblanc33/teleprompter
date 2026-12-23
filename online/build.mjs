// Builds the online version from the Mac app's own pages, so both always look and work the same.
//   ../public and ../shared  ->  dist/teleprompter, with addresses moved under /teleprompter
//   web/                     ->  the few parts that differ online (the connection, and where scripts are saved)
// Every change to the original files is listed in EDITS and must match exactly once, so a build stops with a clear message
// if the Mac app's code moves on and one of them needs another look.
import fs from 'node:fs';
import path from 'node:path';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { build } from 'esbuild';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.join(here, '..');
const dist = path.join(here, 'dist');
const out = path.join(dist, 'teleprompter');
const BASE = '/teleprompter';

const EDITS = {
  'control/index.html': [
    ['<link rel="stylesheet" href="/control/control.css">', '<link rel="stylesheet" href="/control/control.css">\n<link rel="stylesheet" href="/control/online.css">\n<meta name="description" content="A teleprompter that runs in your browser. Write on your computer, read from an iPad or phone.">'],
    ['<script type="module" src="/control/control.js"></script>', '<script type="module" src="/control/browser-library.js"></script>\n<script type="module" src="/control/control.js"></script>'],
    // the Solo Mode button is the last thing before the menu
    ['  <div class="menu">', `  <a id="macLink" class="btn" href="${BASE}/mac" target="_blank" rel="noopener" title="The Mac app works without internet, keeps your scripts on your Mac, and puts Solo Mode right under your camera.">Get the Mac app</a>\n  <div class="menu">`],
    ['title="Menu: version and updates"', 'title="Menu: version"'],
    ['    <button id="libDoc" title="Make a script from a Google Doc">From Google Doc</button>', '    <button id="libDoc" hidden>From Google Doc</button>'],
    ['  <div id="libMsg" class="muted small"></div>', '  <p class="onlineNote muted small">Scripts are saved in this browser, on this computer only. Clearing the browser’s data deletes them, so export a backup from the ⋯ menu.</p>\n  <div id="libMsg" class="muted small"></div>'],
    [', which is the Mac\'s default input unless you changed it in chrome://settings/content/microphone. To use a different one (an audio interface, say), change it there or in System Settings, Sound, Input.', '. To use a different one (an audio interface, say), change it in chrome://settings/content/microphone.'],
  ],
  'control/control.js': [
    ["import { Connection } from '/lib/connection.js';", "import { Connection, newCode } from '/lib/connection.js';"],
    ["  let c = '';\n  for (let i = 0; i < 5; i++) c += ALPHABET[Math.floor(Math.random() * ALPHABET.length)];\n  conn.join(c);", '  conn.join(newCode());'],
    ["const ALPHABET = 'ABCDEFGHJKMNPQRSTUVWXYZ23456789';\n", ''],
    ['  if (code.length >= 4) conn.join(code);\n});', "  conn.join(code);\n});\nconn.on('refused', (m) => {\n  $('room').value = m.room;\n  confirmDialog({ title: m.reason === 'taken' ? 'That room is in use' : 'Room codes have 8 characters', message: m.reason === 'taken' ? 'Someone else is controlling that room, so you are still in your own.' : 'Press New code to get a new one.', okText: 'OK', hideCancel: true });\n});"],
    ['  const urls = info.lan.map((ip) => (info.https ? `https://${ip}:${info.https}` : `http://${ip}:${info.http}`) + `/display${code}`);', `  const urls = [\`\${location.origin}${BASE}/display\${code}\`];`],
    ["      ...docMenu(it),\n", ''],
    [" or the Mac's Sound input.` : ", '.` : '],
  ],
  'display/index.html': [],
  'display/display.js': [
    ['`/manifest.webmanifest?room=${code}`', `\`${BASE}/manifest.webmanifest?room=\${code}\``],
    ["'Enter the room code shown on the controller.'", "'Enter the 8-character room code shown on the controller.'"],
    ["localStorage.getItem('tp.display.room')", "(() => { try { return localStorage.getItem('tp.display.room'); } catch { return ''; } })()"],
  ],
};

const FILES = ['control/index.html', 'control/control.css', 'control/control.js', 'control/macprompter.css', 'control/macprompter.js', 'control/richeditor.js', 'control/voice.js',
  'display/index.html', 'display/display.js', 'lib/prompter.css', 'lib/prompter.js', 'lib/vendor/qrcode.js',
  'icons/apple-touch-icon.png', 'icons/icon-192.png', 'icons/icon-512.png'];

/** "/lib/x" becomes "/teleprompter/lib/x" wherever a file asks for one of our own addresses. */
const move = (s) => s.replace(/(["'`])\/(control|display|lib|shared|icons|manifest\.webmanifest)(?=[/"'`])/g, `$1${BASE}/$2`);
const put = (rel, body) => {
  const to = path.join(out, rel);
  fs.mkdirSync(path.dirname(to), { recursive: true });
  fs.writeFileSync(to, body);
};

fs.rmSync(dist, { recursive: true, force: true });
for (const rel of FILES) {
  const from = path.join(root, 'public', rel);
  if (rel.endsWith('.png')) { put(rel, fs.readFileSync(from)); continue; }
  let s = fs.readFileSync(from, 'utf8');
  for (const [a, b] of EDITS[rel] || []) {
    const n = s.split(a).length - 1;
    if (n !== 1) throw new Error(`public/${rel} has changed: expected this once, found it ${n} times. Update EDITS in online/build.mjs.\n${a}`);
    s = s.replace(a, () => b);
  }
  put(rel, move(s));
}
for (const f of fs.readdirSync(path.join(root, 'shared'))) put(`shared/${f}`, move(fs.readFileSync(path.join(root, 'shared', f), 'utf8')));
put('lib/connection.js', move(fs.readFileSync(path.join(here, 'web/connection.js'), 'utf8')));
put('control/online.css', fs.readFileSync(path.join(here, 'web/online.css'), 'utf8'));

let commit = '';
try { commit = execSync('git rev-parse --short HEAD', { cwd: root, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim(); } catch { /* not a git checkout */ }
const info = { version: `${JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version} (online)`, commit, built: new Date().toISOString().slice(0, 10) };
const node = (f) => path.join(here, 'web', f);
await build({
  entryPoints: [node('browser-library.js')],
  outfile: path.join(out, 'control/browser-library.js'),
  bundle: true, format: 'esm', target: 'es2022', logLevel: 'warning',
  alias: { 'node:fs': node('node-fs.js'), 'node:path': node('node-path.js'), 'node:crypto': node('node-crypto.js'), 'node:os': node('node-os.js'), 'node:url': node('node-shim.js') },
  define: { __BUILD__: JSON.stringify(info) },
});
console.log(`Built online/dist (version ${info.version}).`);
