import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { checkUpdates, applyUpdate, isCheckout, isLocalControlRequest, dependenciesChanged, findNpm } from '../server/update.js';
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
