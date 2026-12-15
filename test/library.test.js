import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ScriptLibrary, cleanName } from '../server/library.js';
import { startServers } from '../server/index.js';

const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), 'tp-lib-'));

test('create, list, get, update, remove', async () => {
  const lib = new ScriptLibrary(tmp());
  assert.deepEqual(lib.list(), []);
  const a = lib.create({ name: 'Sunday talk', text: 'one two three' });
  await new Promise((r) => setTimeout(r, 5));
  const b = lib.create({ name: 'Intro', text: 'hello world' });
  assert.deepEqual(lib.list().map((x) => x.name), ['Intro', 'Sunday talk'], 'newest first');
  assert.equal(lib.list()[1].words, 3);
  assert.equal(lib.get(a.id).text, 'one two three');
  await new Promise((r) => setTimeout(r, 5));
  const u = lib.update(a.id, { name: 'Sunday talk v2', text: 'one two three four' });
  assert.equal(u.created, a.created);
  assert.ok(u.updated > a.updated);
  assert.equal(lib.list()[0].name, 'Sunday talk v2', 'updated moves to the top');
  assert.equal(lib.remove(b.id), true);
  assert.equal(lib.remove(b.id), false);
  assert.equal(lib.get(b.id), null);
});

test('ids are validated: no path traversal, unknown ids are not found', () => {
  const dir = tmp();
  const lib = new ScriptLibrary(dir);
  fs.writeFileSync(path.join(dir, 'secret.json'), '{"text":"nope"}');
  assert.equal(lib.get('../secret'), null);
  assert.equal(lib.get('..%2fsecret'), null);
  assert.equal(lib.remove('../secret'), false);
  assert.equal(lib.update('../secret', { name: 'x', text: 'y' }), null);
  assert.ok(fs.existsSync(path.join(dir, 'secret.json')));
});

test('corrupt files are skipped; no temp files left behind; names are cleaned', () => {
  const dir = tmp();
  const lib = new ScriptLibrary(dir);
  const a = lib.create({ name: 'ok', text: 'fine' });
  fs.writeFileSync(path.join(lib.dir, '00000000-0000-4000-8000-000000000000.json'), '{broken');
  assert.deepEqual(lib.list().map((x) => x.id), [a.id]);
  assert.deepEqual(fs.readdirSync(lib.dir).filter((f) => f.endsWith('.tmp')), []);
  assert.equal(cleanName('  Big   talk \n'), 'Big talk');
  assert.equal(cleanName('   '), null);
  assert.equal(cleanName('x'.repeat(101)), null);
  assert.equal(cleanName(5), null);
});

test('HTTP API: guarded, CRUD works, bad input rejected', async (t) => {
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: tmp() });
  t.after(() => s.close());
  const base = `http://127.0.0.1:${s.port}`;
  const H = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  const call = (method, url, body, headers = H) => fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });

  assert.equal((await call('GET', '/api/scripts', null, {})).status, 403, 'needs the custom header');
  assert.equal((await call('GET', '/api/scripts', null, { ...H, Origin: 'http://evil.example' })).status, 403, 'same origin only');

  const created = await call('POST', '/api/scripts', { name: 'Demo', text: 'a b c' });
  assert.equal(created.status, 201);
  const rec = await created.json();
  assert.equal((await (await call('GET', '/api/scripts')).json()).length, 1);
  assert.equal((await (await call('GET', `/api/scripts/${rec.id}`)).json()).text, 'a b c');

  const upd = await call('PUT', `/api/scripts/${rec.id}`, { name: 'Demo 2', text: 'a b c d' });
  assert.equal((await upd.json()).name, 'Demo 2');

  assert.equal((await call('POST', '/api/scripts', { name: '', text: 'x' })).status, 400);
  assert.equal((await call('POST', '/api/scripts', { name: 'n', text: 5 })).status, 400);
  assert.equal((await call('GET', '/api/scripts/not-a-real-id')).status, 404);
  assert.equal((await call('POST', '/api/scripts', { name: 'big', text: 'x'.repeat(800_000) })).status, 413);

  assert.equal((await call('DELETE', `/api/scripts/${rec.id}`)).status, 200);
  assert.equal((await call('DELETE', `/api/scripts/${rec.id}`)).status, 404);
  assert.equal((await (await call('GET', '/api/scripts')).json()).length, 0);
});

test('app window endpoints: guarded, count works, bounds are validated, saved and returned', async (t) => {
  const dir = tmp();
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: dir });
  t.after(() => s.close());
  const base = `http://127.0.0.1:${s.port}`;
  const H = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  assert.equal((await fetch(base + '/api/app-windows')).status, 403, 'needs the header');
  assert.equal((await (await fetch(base + '/api/app-windows', { headers: H })).json()).count, 0);
  assert.equal((await (await fetch(base + '/api/app-window', { headers: H })).json()).bounds, null);
  const post = (b) => fetch(base + '/api/app-window', { method: 'POST', headers: H, body: JSON.stringify(b) });
  assert.equal((await post({ x: 0, y: 39, w: 1710, h: 988 })).status, 200);
  assert.deepEqual((await (await fetch(base + '/api/app-window', { headers: H })).json()).bounds, { x: 0, y: 39, w: 1710, h: 988 });
  assert.equal((await post({ x: 0, y: 0, w: 10, h: 10 })).status, 400, 'too small');
  assert.equal((await post({ x: 'a', y: 0, w: 800, h: 600 })).status, 400, 'not a number');
  assert.equal((await fetch(base + '/api/app-window', { method: 'POST', body: '{}' })).status, 403);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'window.json'), 'utf8')), { x: 0, y: 39, w: 1710, h: 988 });
});

import { migrateLegacyData } from '../server/library.js';

test('migrateLegacyData copies scripts, window and certs once, never overwrites, never touches the old folder', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mig-'));
  const oldDir = path.join(base, 'Teleprompter');
  const newDir = path.join(base, 'ScreenCue Prompter');
  fs.mkdirSync(path.join(oldDir, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(oldDir, 'scripts', 'a.json'), '{"x":1}');
  fs.writeFileSync(path.join(oldDir, 'window.json'), '{"w":1}');
  fs.writeFileSync(path.join(oldDir, 'other-app.db'), 'not ours');
  fs.mkdirSync(newDir); // e.g. the welcome marker already created it
  fs.writeFileSync(path.join(newDir, 'window.json'), '{"w":2}');
  const copied = migrateLegacyData(newDir, oldDir);
  assert.deepEqual(copied, ['scripts']);
  assert.equal(fs.readFileSync(path.join(newDir, 'scripts', 'a.json'), 'utf8'), '{"x":1}');
  assert.equal(fs.readFileSync(path.join(newDir, 'window.json'), 'utf8'), '{"w":2}'); // kept
  assert.equal(fs.existsSync(path.join(newDir, 'other-app.db')), false);
  assert.equal(fs.existsSync(path.join(oldDir, 'scripts', 'a.json')), true);
  assert.deepEqual(migrateLegacyData(newDir, oldDir), []); // second run does nothing
  assert.deepEqual(migrateLegacyData(newDir, path.join(base, 'missing')), []);
});
