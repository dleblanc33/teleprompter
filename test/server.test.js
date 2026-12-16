import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { WebSocket } from 'ws';
import { startServers } from '../server/index.js';

const open = (port, origin) =>
  new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${port}/ws`, origin ? { origin } : {});
    ws.msgs = [];
    ws.on('message', (d) => ws.msgs.push(JSON.parse(d)));
    ws.on('open', () => resolve(ws));
    ws.on('error', reject);
  });
const until = async (fn, ms = 1500) => {
  const end = Date.now() + ms;
  while (Date.now() < end) { const v = fn(); if (v) return v; await new Promise((r) => setTimeout(r, 10)); }
  throw new Error('timeout');
};

test('end to end over real WebSockets + static serving', async (t) => {
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-')) });
  t.after(() => s.close());

  const ctl = await open(s.port);
  ctl.send(JSON.stringify({ type: 'join', role: 'controller' }));
  const { room } = await until(() => ctl.msgs.find((m) => m.type === 'joined'));

  const disp = await open(s.port);
  disp.send(JSON.stringify({ type: 'join', role: 'display', room, w: 1000, h: 700 }));
  await until(() => disp.msgs.find((m) => m.type === 'joined'));
  await until(() => ctl.msgs.filter((m) => m.type === 'presence').some((p) => p.displays.length === 1));

  ctl.send(JSON.stringify({ type: 'state', script: 'one two three' }));
  ctl.send(JSON.stringify({ type: 'playback', playing: true, wpm: 120, pos: 0 }));
  const pb = await until(() => disp.msgs.find((m) => m.type === 'playback'));
  assert.equal(pb.playing, true);
  assert.ok(Math.abs(pb.t - Date.now()) < 2000);
  assert.equal((await until(() => disp.msgs.find((m) => m.type === 'state'))).script, 'one two three');

  disp.close();
  await until(() => ctl.msgs.filter((m) => m.type === 'presence').at(-1).displays.length === 0);
  ctl.close();

  const base = `http://127.0.0.1:${s.port}`;
  assert.equal((await fetch(base + '/health')).status, 200);
  assert.equal((await fetch(base + '/display')).status, 200);
  assert.equal((await fetch(base + '/shared/timing.js')).status, 200);
  assert.equal((await fetch(base + '/shared/../package.json')).status, 404);
  assert.equal((await fetch(base + '/..%2f..%2fpackage.json')).status, 404);
  const man = await (await fetch(base + '/manifest.webmanifest?room=abcde')).json();
  assert.equal(man.start_url, '/display?room=ABCDE');
});

test('cross-site WebSocket origins are refused', async (t) => {
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-')) });
  t.after(() => s.close());
  await assert.rejects(open(s.port, 'http://evil.example'));
  const ok = await open(s.port, `http://127.0.0.1:${s.port}`);
  ok.close();
});

test('readCerts finds a certificate in the data folder', async () => {
  const { readCerts } = await import('../server/index.js');
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-'));
  fs.mkdirSync(path.join(dataDir, 'certs'));
  fs.writeFileSync(path.join(dataDir, 'certs', 'cert.pem'), 'c');
  fs.writeFileSync(path.join(dataDir, 'certs', 'key.pem'), 'k');
  const c = readCerts(dataDir);
  assert.equal(c.dir, path.join(dataDir, 'certs'));
  assert.equal(c.cert.toString(), 'c');
});

test('open-mic-settings: local only, needs the header, never launches anything under TP_NO_OPEN', async (t) => {
  process.env.TP_NO_OPEN = '1';
  t.after(() => { delete process.env.TP_NO_OPEN; });
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-')) });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.port}/api/open-mic-settings`;
  assert.equal((await fetch(url, { method: 'POST' })).status, 403, 'no header');
  assert.equal((await fetch(url, { method: 'GET', headers: { 'X-Requested-With': 'teleprompter' } })).status, 403, 'wrong method');
  const ok = await fetch(url, { method: 'POST', headers: { 'X-Requested-With': 'teleprompter' } });
  if (process.platform === 'darwin') {
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { ok: true, skipped: true });
  } else {
    assert.equal(ok.status, 501);
  }
});

test('mac-helper: local only; opens the native window on the room page, closes it, and says when it is missing', async (t) => {
  const calls = [];
  const helper = { has: true, available() { return this.has; }, open(url) { calls.push(['open', url]); return true; }, close() { calls.push(['close']); return true; } };
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: fs.mkdtempSync(path.join(os.tmpdir(), 'tp-data-')), macHelper: helper });
  t.after(() => s.close());
  const url = `http://127.0.0.1:${s.port}/api/mac-helper`;
  const h = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  const post = (body, headers = h) => fetch(url, { method: 'POST', headers, body: JSON.stringify(body) });
  assert.equal((await fetch(url)).status, 403, 'no header');
  assert.equal((await post({ action: 'open', room: 'ABCDE' }, { 'Content-Type': 'application/json' })).status, 403);
  assert.equal((await post({ action: 'open', room: 'ABCDE' }, { ...h, Origin: 'http://evil.example' })).status, 403, 'another site');
  assert.deepEqual(await (await fetch(url, { headers: h })).json(), { available: true });
  assert.equal(calls.length, 0);

  // a window from before is asked to close when a new one opens
  const old = await open(s.port);
  old.send(JSON.stringify({ type: 'join', role: 'mac', room: 'OLDER' }));
  await until(() => old.msgs.find((m) => m.type === 'joined'));
  assert.equal((await post({ action: 'open', room: 'ab-cde' })).status, 200);
  assert.deepEqual(calls, [['open', `http://127.0.0.1:${s.port}/macprompter?room=ABCDE`]]);
  await until(() => old.msgs.find((m) => m.type === 'quit'));
  assert.equal((await post({ action: 'open', room: '' })).status, 400);
  assert.equal((await post({ action: 'open', room: 'http://evil.example/x' })).status, 200, 'the room is reduced to a code');
  assert.equal(calls.at(-1)[1], `http://127.0.0.1:${s.port}/macprompter?room=HTTPEVIL`);
  assert.equal((await post({ action: 'dance', room: 'ABCDE' })).status, 400);

  assert.equal((await post({ action: 'close', room: 'ABCDE' })).status, 200);
  assert.deepEqual(calls.at(-1), ['close']);

  helper.has = false;
  assert.deepEqual(await (await fetch(url, { headers: h })).json(), { available: false });
  assert.equal((await post({ action: 'open', room: 'ABCDE' })).status, 501);
  old.close();

  // the page itself is served
  const page = await fetch(`http://127.0.0.1:${s.port}/macprompter?room=ABCDE`);
  assert.equal(page.status, 200);
  assert.match(await page.text(), /macprompter\/main\.js/);
});

test('MacHelper: only on a Mac with the helper built; one window at a time', async () => {
  const { MacHelper, helperExecutable } = await import('../server/machelper.js');
  const spawned = [];
  const fake = (exe, args) => {
    const handlers = {};
    const child = { exe, args, killed: false, once(ev, fn) { handlers[ev] = fn; }, kill() { this.killed = true; handlers.exit?.(); } };
    spawned.push(child);
    return child;
  };
  assert.match(helperExecutable('/x'), /^\/x\/helper\/ScreenCue Mac Prompter\.app\/Contents\/MacOS\/ScreenCue Mac Prompter$/);
  assert.equal(new MacHelper('/x', { platform: 'linux', exists: () => true, spawnImpl: fake }).open('http://127.0.0.1:1/'), false);
  assert.equal(new MacHelper('/x', { platform: 'darwin', exists: () => false, spawnImpl: fake }).available(), false);
  const mh = new MacHelper('/x', { platform: 'darwin', exists: () => true, spawnImpl: fake });
  assert.equal(mh.open('http://127.0.0.1:3000/macprompter?room=ABCDE'), true);
  assert.deepEqual(spawned[0].args, ['--url', 'http://127.0.0.1:3000/macprompter?room=ABCDE']);
  assert.equal(mh.open('http://127.0.0.1:3000/macprompter?room=FGHJK'), true);
  assert.equal(spawned[0].killed, true, 'the first window is closed');
  assert.equal(mh.running, true);
  assert.equal(mh.close(), true);
  assert.equal(spawned[1].killed, true);
  assert.equal(mh.running, false);
  assert.equal(mh.close(), false);
  const bad = new MacHelper('/x', { platform: 'darwin', exists: () => true, spawnImpl: () => { throw new Error('no'); } });
  assert.equal(bad.open('http://127.0.0.1:1/'), false);
});
