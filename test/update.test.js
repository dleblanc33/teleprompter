import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkUpdates, applyUpdate, isCheckout, isLocalControlRequest, dependenciesChanged, findNpm, needsAppRebuild } from '../server/update.js';
import { startServers } from '../server/index.js';

const g = (cwd, ...args) =>
  execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', '-c', 'commit.gpgsign=false', ...args], { cwd, stdio: 'pipe' }).toString();

function setup() {
  const base = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-upd-')));
  const origin = path.join(base, 'origin.git');
  const work = path.join(base, 'work');
  const clone = path.join(base, 'clone');
  g(base, 'init', '-q', '--bare', '-b', 'main', origin);
  g(base, 'clone', '-q', origin, work);
  fs.mkdirSync(path.join(work, 'public'));
  fs.writeFileSync(path.join(work, 'public', 'a.txt'), '1');
  fs.writeFileSync(path.join(work, 'server.txt'), '1');
  g(work, 'add', '.'); g(work, 'commit', '-q', '-m', 'one'); g(work, 'push', '-q', '-u', 'origin', 'HEAD:main');
  g(base, 'clone', '-q', origin, clone);
  return { base, work, clone };
}

test('not a git checkout -> unsupported', async () => {
  const d = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-nogit-')));
  assert.equal(await isCheckout(d), false);
  assert.deepEqual(await checkUpdates(d), { supported: false });
  assert.equal((await applyUpdate(d)).ok, false);
});

test('check reports up to date, then behind with commit subjects', async () => {
  const { work, clone } = setup();
  let r = await checkUpdates(clone);
  assert.equal(r.behind, 0);
  fs.writeFileSync(path.join(work, 'public', 'a.txt'), '2');
  g(work, 'commit', '-qam', 'change a'); g(work, 'push', '-q');
  r = await checkUpdates(clone);
  assert.equal(r.behind, 1);
  assert.deepEqual(r.summary, ['change a']);
  assert.equal(r.dirty, false);
});

test('apply: public-only change needs no restart; server change does', async () => {
  const { work, clone } = setup();
  fs.writeFileSync(path.join(work, 'public', 'a.txt'), '2');
  g(work, 'commit', '-qam', 'ui'); g(work, 'push', '-q');
  let r = await applyUpdate(clone);
  assert.deepEqual([r.ok, r.changed, r.restartNeeded], [true, true, false]);
  assert.equal(fs.readFileSync(path.join(clone, 'public', 'a.txt'), 'utf8'), '2');

  fs.writeFileSync(path.join(work, 'server.txt'), '2');
  g(work, 'commit', '-qam', 'srv'); g(work, 'push', '-q');
  r = await applyUpdate(clone);
  assert.equal(r.restartNeeded, true);
  r = await applyUpdate(clone);
  assert.deepEqual([r.ok, r.changed], [true, false]);
});

test('uncommitted conflicting edits: update fails with a message, files untouched', async () => {
  const { work, clone } = setup();
  fs.writeFileSync(path.join(work, 'server.txt'), 'remote');
  g(work, 'commit', '-qam', 'srv'); g(work, 'push', '-q');
  fs.writeFileSync(path.join(clone, 'server.txt'), 'local edit');
  const c = await checkUpdates(clone);
  assert.equal(c.dirty, true);
  const r = await applyUpdate(clone);
  assert.equal(r.ok, false);
  assert.match(r.error, /Update failed/);
  assert.equal(fs.readFileSync(path.join(clone, 'server.txt'), 'utf8'), 'local edit');
});

test('request guard: POST, loopback, custom header, same origin only', () => {
  const ok = { method: 'POST', socket: { remoteAddress: '127.0.0.1' }, headers: { 'x-requested-with': 'teleprompter', host: 'localhost:3000', origin: 'http://localhost:3000' } };
  assert.equal(isLocalControlRequest(ok), true);
  assert.equal(isLocalControlRequest({ ...ok, method: 'GET' }), false);
  assert.equal(isLocalControlRequest({ ...ok, socket: { remoteAddress: '192.168.1.50' } }), false);
  assert.equal(isLocalControlRequest({ ...ok, headers: { ...ok.headers, 'x-requested-with': undefined } }), false);
  assert.equal(isLocalControlRequest({ ...ok, headers: { ...ok.headers, origin: 'http://evil.example' } }), false);
});

test('HTTP endpoints refuse requests without the custom header', async (t) => {
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-')) });
  t.after(() => s.close());
  const base = `http://127.0.0.1:${s.port}`;
  assert.equal((await fetch(base + '/api/update/apply', { method: 'POST' })).status, 403);
  assert.equal((await fetch(base + '/api/update/check')).status, 403);
  const info = await (await fetch(base + '/api/info')).json();
  assert.equal(typeof info.canUpdate, 'boolean');
});

test('dependenciesChanged ignores version bumps and lock churn, notices real dependency changes', async () => {
  const { work, clone } = setup();
  const pkg = (o) => fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify(o));
  const commit = (m) => { g(work, 'add', '-A'); g(work, 'commit', '-qm', m); g(work, 'push', '-q'); };
  pkg({ name: 'x', version: '1.0.0', dependencies: { ws: '^8' } }); commit('base');
  const a = g(work, 'rev-parse', 'HEAD').trim();
  pkg({ name: 'x', version: '1.1.0', dependencies: { ws: '^8' }, scripts: { t: 'x' } }); commit('bump');
  const b = g(work, 'rev-parse', 'HEAD').trim();
  pkg({ name: 'x', version: '1.1.0', dependencies: { ws: '^8', other: '^1' } }); commit('dep');
  const c = g(work, 'rev-parse', 'HEAD').trim();
  g(clone, 'pull', '-q');
  assert.equal(await dependenciesChanged(clone, a, b), false, 'version bump only');
  assert.equal(await dependenciesChanged(clone, b, c), true, 'new dependency');
  assert.equal(await dependenciesChanged(clone, a, c), true);
  assert.equal(await dependenciesChanged(clone, a, 'nonexistent'), true, 'unreadable => assume changed');
});

test('a version bump update does not try to run npm at all', async () => {
  const { work, clone } = setup();
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.0', dependencies: { ws: '^8' } }));
  g(work, 'add', '-A'); g(work, 'commit', '-qm', 'pkg'); g(work, 'push', '-q'); g(clone, 'pull', '-q');
  fs.writeFileSync(path.join(work, 'package.json'), JSON.stringify({ name: 'x', version: '1.0.1', dependencies: { ws: '^8' } }));
  g(work, 'commit', '-qam', 'bump'); g(work, 'push', '-q');
  const saved = process.env.PATH;
  process.env.PATH = '/usr/bin:/bin'; // no npm on this PATH: it must not matter
  try {
    const r = await applyUpdate(clone);
    assert.equal(r.ok, true, JSON.stringify(r));
    assert.equal(r.depsChanged, false);
  } finally { process.env.PATH = saved; }
  assert.equal(typeof findNpm(), 'string');
});

test('needsAppRebuild: only the files the compiled Dock app is built from', () => {
  assert.equal(needsAppRebuild(['public/control/control.js', 'server/index.js']), false);
  assert.equal(needsAppRebuild(['scripts/Teleprompter.applescript']), true);
  assert.equal(needsAppRebuild(['README.md', 'scripts/build-app.sh']), true);
  assert.equal(needsAppRebuild(['public/icons/app-icon-1024.png']), true);
  assert.equal(needsAppRebuild(['scripts/app-start.sh']), false, 'read at run time, not compiled in');
});

test('update rebuilds the Dock app when its sources changed and the app exists (macOS)', { skip: process.platform !== 'darwin' }, async () => {
  const { work, clone } = setup();
  const put = (root, rel, text) => { fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true }); fs.writeFileSync(path.join(root, rel), text); };
  put(work, 'scripts/build-app.sh', '#!/bin/bash\necho v1 > built.txt\n');
  put(work, 'scripts/Teleprompter.applescript', '-- v1');
  g(work, 'add', '-A'); g(work, 'commit', '-qm', 'app v1'); g(work, 'push', '-q'); g(clone, 'pull', '-q');
  fs.mkdirSync(path.join(clone, 'Teleprompter.app'));           // the user has built the app
  put(work, 'scripts/build-app.sh', '#!/bin/bash\necho v2 > built.txt\n');
  put(work, 'scripts/Teleprompter.applescript', '-- v2');
  g(work, 'commit', '-qam', 'app v2'); g(work, 'push', '-q');
  let r = await applyUpdate(clone);
  assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(r.appRebuilt, true);
  assert.equal(fs.readFileSync(path.join(clone, 'built.txt'), 'utf8').trim(), 'v2');

  // an update that does not touch the app's sources leaves it alone
  fs.rmSync(path.join(clone, 'built.txt'));
  put(work, 'server.txt', 'changed'); g(work, 'add', '-A'); g(work, 'commit', '-qm', 'server'); g(work, 'push', '-q');
  r = await applyUpdate(clone);
  assert.equal(r.appRebuilt, false);
  assert.equal(fs.existsSync(path.join(clone, 'built.txt')), false);
});

test('no Dock app in the folder: nothing is rebuilt', async () => {
  const { work, clone } = setup();
  fs.mkdirSync(path.join(work, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(work, 'scripts', 'build-app.sh'), '#!/bin/bash\necho x > built.txt\n');
  g(work, 'add', '-A'); g(work, 'commit', '-qm', 'x'); g(work, 'push', '-q');
  const r = await applyUpdate(clone);
  assert.equal(r.appRebuilt, false);
  assert.equal(fs.existsSync(path.join(clone, 'built.txt')), false);
});

import { checkRelease, isNewerVersion, installContext, applyRelease, downloadVerified, releaseConfig, httpGet } from '../server/update.js';
import crypto from 'node:crypto';

test('isNewerVersion compares x.y.z numerically', () => {
  assert.equal(isNewerVersion('1.10.0', '1.9.2'), true);
  assert.equal(isNewerVersion('v1.9.2', '1.9.2'), false);
  assert.equal(isNewerVersion('1.9.1', '1.9.2'), false);
  assert.equal(isNewerVersion('2.0.0', '1.99.99'), true);
});

test('checkRelease: newer release gives the DMG link; same or no release says up to date; errors are reported', async () => {
  const rel = { tag_name: 'v1.10.0', name: 'Big one', html_url: 'https://github.com/o/r/releases/tag/v1.10.0', assets: [{ name: 'Teleprompter-1.10.0-mac-arm64.dmg', browser_download_url: 'https://github.com/dleblanc33/teleprompter/releases/download/v1.10.0/x.dmg' }] };
  const ok = (body, status = 200) => async () => ({ ok: status < 400, status, json: async () => body });
  let r = await checkRelease('1.9.2', { fetchImpl: ok(rel) });
  assert.equal(r.newer, true);
  assert.equal(r.latest, '1.10.0');
  assert.match(r.url, /\.dmg$/);
  r = await checkRelease('1.10.0', { fetchImpl: ok(rel) });
  assert.equal(r.newer, false);
  r = await checkRelease('1.9.2', { fetchImpl: ok({}, 404) });
  assert.equal(r.newer, false);
  r = await checkRelease('1.9.2', { fetchImpl: ok({}, 500) });
  assert.match(r.error, /HTTP 500/);
  r = await checkRelease('1.9.2', { fetchImpl: async () => { throw new Error('offline'); } });
  assert.match(r.error, /offline/);
  // a link that is not on github.com is never offered
  r = await checkRelease('1.9.2', { fetchImpl: ok({ tag_name: 'v2.0.0', html_url: 'https://evil.example/x', assets: [{ name: 'a.dmg', browser_download_url: 'https://evil.example/a.dmg' }] }) });
  assert.equal(r.url, null);
  assert.equal(r.assetUrl, null);
});

import { Readable } from 'node:stream';
const body = (bytes) => async () => ({ status: 200, stream: Readable.from([bytes]) });
const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');

test('releaseConfig: GitHub by default; TP_RELEASES_URL moves both the API and the allowed download origin', () => {
  assert.match(releaseConfig({}).api, /api\.github\.com/);
  assert.equal(releaseConfig({}).assetPrefix.startsWith('https://github.com/'), true);
  const c = releaseConfig({ TP_RELEASES_URL: 'http://127.0.0.1:9/rel.json' });
  assert.equal(c.assetPrefix, 'http://127.0.0.1:9/');
});

test('checkRelease reports the sha256 digest and only accepts downloads from the allowed origin', async () => {
  const good = 'https://github.com/dleblanc33/teleprompter/releases/download/v2.0.0/x.dmg';
  const rel = { tag_name: 'v2.0.0', html_url: 'https://github.com/o/r/releases/tag/v2.0.0', assets: [{ name: 'x.dmg', browser_download_url: good, digest: 'sha256:' + 'a'.repeat(64) }] };
  const f = async () => ({ ok: true, status: 200, json: async () => rel });
  let r = await checkRelease('1.0.0', { fetchImpl: f });
  assert.equal(r.assetUrl, good);
  assert.equal(r.digest, 'a'.repeat(64));
  rel.assets[0].digest = 'md5:abc';
  r = await checkRelease('1.0.0', { fetchImpl: f });
  assert.equal(r.digest, null);
  rel.assets[0].browser_download_url = 'https://github.com/someone-else/repo/releases/download/v2/x.dmg';
  r = await checkRelease('1.0.0', { fetchImpl: f });
  assert.equal(r.assetUrl, null);
});

test('installContext: only an installed, writable .app on macOS', () => {
  assert.equal(installContext('/Users/a/Projects/Teleprompter', 'darwin').eligible, false);
  assert.equal(installContext('/Applications/X.app/Contents/Resources/teleprompter', 'linux').eligible, false);
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-ctx-'));
  const root = path.join(dir, 'ScreenCue Prompter.app', 'Contents', 'Resources', 'teleprompter');
  const c = installContext(root, 'darwin');
  assert.equal(c.eligible, true);
  assert.equal(c.appPath, path.join(dir, 'ScreenCue Prompter.app'));
  fs.chmodSync(dir, 0o555);
  try {
    if (process.getuid?.() !== 0) assert.equal(installContext(root, 'darwin').eligible, false);
  } finally { fs.chmodSync(dir, 0o755); }
});

test('downloadVerified keeps a matching file and throws away a mismatching one', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-dl-'));
  const data = Buffer.from('pretend this is a disk image');
  const ok = path.join(dir, 'ok.dmg');
  await downloadVerified('https://x/y', ok, sha(data), body(data));
  assert.equal(fs.readFileSync(ok).toString(), data.toString());
  const bad = path.join(dir, 'bad.dmg');
  await assert.rejects(downloadVerified('https://x/y', bad, sha(Buffer.from('other')), body(data)), /checksum/);
  assert.equal(fs.existsSync(bad), false);
  await assert.rejects(downloadVerified('https://x/y', path.join(dir, 'n.dmg'), 'a', async () => ({ status: 500 })), /HTTP 500/);
});

test('applyRelease refuses when it cannot install, is up to date, or has no checksum; never spawns the helper', async () => {
  let spawned = 0;
  const spawnImpl = () => { spawned++; return { unref() {} }; };
  const rel = (extra = {}) => async () => ({ ok: true, status: 200, json: async () => ({ tag_name: 'v2.0.0', html_url: 'https://github.com/o/r', assets: [{ name: 'x.dmg', browser_download_url: 'https://github.com/dleblanc33/teleprompter/releases/download/v2.0.0/x.dmg', ...extra }] }) });
  const ctx = { eligible: true, appPath: path.join(os.tmpdir(), 'nope.app') };
  let r = await applyRelease('/x', '1.0.0', { fetchImpl: rel(), spawnImpl, ctx: { eligible: false, reason: 'no' } });
  assert.deepEqual([r.ok, r.error], [false, 'no']);
  r = await applyRelease('/x', '2.0.0', { fetchImpl: rel(), spawnImpl, ctx });
  assert.deepEqual([r.ok, r.changed], [true, false]);
  r = await applyRelease('/x', '1.0.0', { fetchImpl: rel(), spawnImpl, ctx });
  assert.equal(r.ok, false);
  assert.match(r.error, /checksum/);
  assert.equal(spawned, 0);
});

import http from 'node:http';
test('httpGet follows redirects, refuses plain http unless allowed, and a download through it verifies', async () => {
  const data = Buffer.alloc(300_000, 7);
  const srv = http.createServer((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { Location: '/real' }); return res.end(); }
    res.writeHead(200, { 'Content-Length': data.length });
    res.end(data);
  });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${srv.address().port}`;
  try {
    await assert.rejects(httpGet(origin + '/start'), /not over https/);
    const dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'tp-get-')), 'f.bin');
    await downloadVerified(origin + '/start', dest, sha(data), (u) => httpGet(u, { allowHttpOrigin: origin }));
    assert.equal(fs.statSync(dest).size, data.length);
  } finally { srv.close(); }
});

test('checkRelease: a rate-limited 403 says so and when to retry', async () => {
  const reset = Math.floor(Date.now() / 1000) + 600;
  const headers = new Map([['x-ratelimit-remaining', '0'], ['x-ratelimit-reset', String(reset)]]);
  let r = await checkRelease('1.0.0', { fetchImpl: async () => ({ ok: false, status: 403, headers }) });
  assert.match(r.error, /limiting update checks/);
  assert.match(r.error, /Try again after/);
  // a 403 that is not a rate limit keeps the plain message
  r = await checkRelease('1.0.0', { fetchImpl: async () => ({ ok: false, status: 403, headers: new Map([['x-ratelimit-remaining', '12']]) }) });
  assert.match(r.error, /HTTP 403/);
});

test('checkRelease prefers the versioned installer over the fixed-name copy', async () => {
  const base = 'https://github.com/dleblanc33/teleprompter/releases/download/v2.0.0/';
  const rel = { tag_name: 'v2.0.0', html_url: 'https://github.com/o/r', assets: [
    { name: 'ScreenCue-Prompter.dmg', browser_download_url: base + 'ScreenCue-Prompter.dmg', digest: 'sha256:' + 'b'.repeat(64) },
    { name: 'ScreenCue-Prompter-2.0.0-mac-arm64.dmg', browser_download_url: base + 'ScreenCue-Prompter-2.0.0-mac-arm64.dmg', digest: 'sha256:' + 'a'.repeat(64) },
  ] };
  const r = await checkRelease('1.0.0', { fetchImpl: async () => ({ ok: true, status: 200, json: async () => rel }) });
  assert.match(r.assetUrl, /2\.0\.0-mac-arm64\.dmg$/);
  assert.equal(r.digest, 'a'.repeat(64));
});
