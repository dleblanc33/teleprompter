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

test('migrateLegacyData copies our files once, never overwrites, never touches the old folder', () => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-mig-'));
  const first = path.join(base, 'Teleprompter');
  const second = path.join(base, 'ScreenCue Prompter');
  const newDir = path.join(base, 'lxblanc Teleprompter');
  const legacy = [[second, ['scripts', 'folders.json', 'window.json']], [first, ['scripts', 'window.json']]];
  for (const d of [first, second]) fs.mkdirSync(path.join(d, 'scripts'), { recursive: true });
  fs.writeFileSync(path.join(first, 'scripts', 'stale.json'), '{"old":1}');
  fs.writeFileSync(path.join(second, 'scripts', 'a.json'), '{"x":1}');
  fs.writeFileSync(path.join(second, 'folders.json'), '["Sermons"]');
  fs.writeFileSync(path.join(second, 'window.json'), '{"w":1}');
  fs.writeFileSync(path.join(second, 'other-app.db'), 'not ours');
  fs.mkdirSync(newDir); // e.g. the welcome marker already created it
  fs.writeFileSync(path.join(newDir, 'window.json'), '{"w":2}');
  assert.deepEqual(migrateLegacyData(newDir, legacy), ['scripts', 'folders.json']);
  assert.deepEqual(fs.readdirSync(path.join(newDir, 'scripts')), ['a.json']); // the newest folder only
  assert.equal(fs.readFileSync(path.join(newDir, 'window.json'), 'utf8'), '{"w":2}'); // kept
  assert.equal(fs.existsSync(path.join(newDir, 'other-app.db')), false);
  assert.equal(fs.existsSync(path.join(second, 'scripts', 'a.json')), true);
  fs.rmSync(path.join(newDir, 'scripts'), { recursive: true });
  assert.deepEqual(migrateLegacyData(newDir, legacy), []); // done once: nothing deleted comes back
  assert.deepEqual(migrateLegacyData(path.join(base, 'fresh'), [[path.join(base, 'missing'), ['scripts']]]), []);
  assert.deepEqual(migrateLegacyData(path.join(base, 'fresh'), [legacy[1]]), ['scripts']); // straight from the first version
});

import { cleanFolder } from '../server/library.js';

test('cleanFolder: normalizes paths, refuses tricks', () => {
  assert.equal(cleanFolder(''), '');
  assert.equal(cleanFolder(undefined), '');
  assert.equal(cleanFolder('  Sermons /  2026 '), 'Sermons/2026');
  assert.equal(cleanFolder('/a//b/'), 'a/b');
  assert.equal(cleanFolder('a/../b'), null);
  assert.equal(cleanFolder('..'), null);
  assert.equal(cleanFolder('a\\b'), null);
  assert.equal(cleanFolder('x'.repeat(61)), null);
  assert.equal(cleanFolder('1/2/3/4/5/6/7'), null);
  assert.equal(cleanFolder(5), null);
});

test('folders: scripts live in folders, empty folders persist, rename moves everything, delete needs empty', () => {
  const lib = new ScriptLibrary(tmp());
  assert.equal(lib.createFolder('Sermons/2026'), 'Sermons/2026');
  assert.deepEqual(lib.folders(), ['Sermons', 'Sermons/2026'], 'parents exist too');
  assert.throws(() => lib.createFolder('Sermons/2026'), /already exists/);
  const a = lib.create({ name: 'Easter', text: 'he is risen', folder: 'Sermons/2026' });
  const b = lib.create({ name: 'Loose', text: 'top level' });
  assert.equal(lib.list().find((x) => x.id === a.id).folder, 'Sermons/2026');
  assert.equal(lib.list().find((x) => x.id === b.id).folder, '');
  assert.throws(() => lib.removeFolder('Sermons'), /isn't empty/);
  assert.throws(() => lib.removeFolder('Sermons/2026'), /isn't empty/);
  // move a script
  lib.patch(a.id, { folder: 'Archive' });
  assert.equal(lib.get(a.id).folder, 'Archive');
  assert.equal(lib.get(a.id).text, 'he is risen', 'patch keeps the text');
  assert.ok(lib.folders().includes('Archive'));
  // rename a folder that has scripts in subfolders
  const c = lib.create({ name: 'Deep', text: 'x', folder: 'Archive/Old' });
  assert.equal(lib.renameFolder('Archive', 'Done'), 'Done');
  assert.equal(lib.get(a.id).folder, 'Done');
  assert.equal(lib.get(c.id).folder, 'Done/Old');
  assert.ok(!lib.folders().includes('Archive'));
  assert.throws(() => lib.renameFolder('Done', 'Done/Inside'), /into itself/);
  assert.throws(() => lib.renameFolder('Done', 'Sermons'), /already exists/);
  // an emptied folder can be deleted
  lib.remove(a.id); lib.remove(c.id);
  assert.ok(!lib.folders().includes('Done/Old'), 'a folder that only existed because of a script goes when it is empty');
  lib.removeFolder('Done');
  assert.ok(!lib.folders().includes('Done'));
  assert.throws(() => lib.removeFolder('Nope'), /not found/);
});

test('deleting a folder with things in it needs contents:true, and takes only what is inside', () => {
  const lib = new ScriptLibrary(tmp());
  const keep = lib.create({ name: 'Keep', text: 'stay', folder: 'Other' });
  const top = lib.create({ name: 'Top', text: 'stay too' });
  const a = lib.create({ name: 'A', text: 'one', folder: 'Sermons' });
  const b = lib.create({ name: 'B', text: 'two', folder: 'Sermons/2026/Advent' });
  lib.createFolder('Sermons/Empty');
  lib.createFolder('Sermons2'); // a sibling whose name starts the same must not be touched
  const sib = lib.create({ name: 'Sib', text: 'x', folder: 'Sermons2' });
  assert.throws(() => lib.removeFolder('Sermons'), /isn't empty/);
  assert.equal(lib.list().length, 5, 'nothing was deleted by the refused call');
  const r = lib.removeFolder('Sermons', { contents: true });
  assert.equal(r.scripts, 2);
  assert.ok(r.folders >= 3);
  assert.deepEqual(r.ids.sort(), [a.id, b.id].sort());
  assert.equal(lib.get(a.id), null);
  assert.equal(lib.get(b.id), null);
  assert.ok(lib.get(keep.id) && lib.get(top.id) && lib.get(sib.id), 'everything outside the folder is untouched');
  assert.deepEqual(lib.folders().sort(), ['Other', 'Sermons2']);
  // an empty folder still deletes with no flag, and reports nothing removed
  lib.createFolder('Blank');
  assert.deepEqual(lib.removeFolder('Blank'), { scripts: 0, folders: 0, ids: [] });
});

test('update keeps the folder unless one is given', () => {
  const lib = new ScriptLibrary(tmp());
  const a = lib.create({ name: 'A', text: 'one', folder: 'F' });
  assert.equal(lib.update(a.id, { name: 'A2', text: 'two' }).folder, 'F');
  assert.equal(lib.update(a.id, { name: 'A2', text: 'two', folder: '' }).folder, '');
});

test('HTTP: library, folders and script moves work and are validated', async (t) => {
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: tmp() });
  t.after(() => s.close());
  const base = `http://127.0.0.1:${s.port}`;
  const H = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  const call = (method, url, body) => fetch(base + url, { method, headers: H, body: body ? JSON.stringify(body) : undefined });
  assert.equal((await call('POST', '/api/folders', { path: 'Sermons' })).status, 201);
  assert.equal((await call('POST', '/api/folders', { path: 'Sermons' })).status, 409);
  assert.equal((await call('POST', '/api/folders', { path: '../x' })).status, 400);
  const created = await (await call('POST', '/api/scripts', { name: 'Easter', text: 'a b c', folder: 'Sermons' })).json();
  assert.equal(created.folder, 'Sermons');
  assert.equal((await call('POST', '/api/scripts', { name: 'Bad', text: 'x', folder: 'a/../b' })).status, 400);
  const lib = await (await call('GET', '/api/library')).json();
  assert.deepEqual(lib.folders, ['Sermons']);
  assert.equal(lib.scripts[0].folder, 'Sermons');
  // rename + move without text
  const patched = await (await call('PATCH', `/api/scripts/${created.id}`, { name: 'Easter 2', folder: '' })).json();
  assert.deepEqual([patched.name, patched.folder], ['Easter 2', '']);
  assert.equal((await call('PATCH', `/api/scripts/${created.id}`, { folder: 'a/../b' })).status, 400);
  assert.equal((await call('PATCH', '/api/scripts/00000000-0000-4000-8000-000000000001', { name: 'x' })).status, 404);
  assert.equal((await call('PUT', '/api/folders', { from: 'Sermons', to: 'Talks' })).status, 200);
  assert.equal((await call('DELETE', '/api/folders?path=Talks')).status, 200);
  assert.equal((await call('DELETE', '/api/folders?path=Talks')).status, 404);
  // a folder with a script in it: refused unless contents=DELETE is given (a stray flag value is not enough)
  await call('POST', '/api/scripts', { name: 'Inside', text: 'q', folder: 'Full' });
  assert.equal((await call('DELETE', '/api/folders?path=Full')).status, 409);
  assert.equal((await call('DELETE', '/api/folders?path=Full&contents=1')).status, 409);
  const gone = await call('DELETE', '/api/folders?path=Full&contents=DELETE');
  assert.equal(gone.status, 200);
  assert.equal((await gone.json()).scripts, 1);
  assert.deepEqual((await (await call('GET', '/api/library')).json()).scripts.map((x) => x.name), ['Easter 2'], 'only the script in the folder was deleted');
  // not from another site / without the header
  const bad = await fetch(base + '/api/folders', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{"path":"x"}' });
  assert.equal(bad.status, 403);
});

test('history: each save that changes the text keeps the previous version (newest first, capped)', async () => {
  const lib = new ScriptLibrary(tmp());
  const a = lib.create({ name: 'Talk', text: 'v1 text' });
  assert.deepEqual(lib.history(a.id), []);
  lib.update(a.id, { name: 'Talk', text: 'v1 text' }); // nothing changed
  assert.deepEqual(lib.history(a.id), []);
  await new Promise((r) => setTimeout(r, 3));
  lib.update(a.id, { name: 'Talk', text: 'v2 text here' });
  lib.update(a.id, { name: 'Talk renamed', text: 'v3' });
  const h = lib.history(a.id);
  assert.deepEqual(h.map((x) => x.preview), ['v2 text here', 'v1 text']);
  assert.equal(h[0].words, 3);
  assert.equal(lib.historyVersion(a.id, 1).text, 'v1 text');
  assert.equal(lib.historyVersion(a.id, 5), null);
  assert.equal(lib.history('00000000-0000-4000-8000-000000000009'), null);
  for (let i = 0; i < 30; i++) lib.update(a.id, { name: 'Talk', text: `version ${i}` });
  assert.equal(lib.history(a.id).length, 20, 'capped at 20');
  // rename / move (patch) is not a new version
  lib.patch(a.id, { name: 'Other' });
  assert.equal(lib.history(a.id).length, 20);
  assert.equal(lib.list()[0].words >= 0, true, 'history is not in the list');
  assert.equal('history' in lib.list()[0], false);
});

test('search: names and text, case-insensitive, with a snippet; short queries find nothing', () => {
  const lib = new ScriptLibrary(tmp());
  lib.createFolder('Sermons');
  lib.create({ name: 'Easter message', text: 'He is risen indeed. The tomb was empty on that bright morning.', folder: 'Sermons' });
  lib.create({ name: 'Welcome', text: 'Good morning everyone and welcome.' });
  lib.create({ name: 'Notes', text: 'nothing relevant' });
  assert.deepEqual(lib.search('x'), []);
  assert.deepEqual(lib.search(''), []);
  const r = lib.search('MORNING');
  assert.deepEqual(r.map((x) => x.name).sort(), ['Easter message', 'Welcome']);
  assert.match(r.find((x) => x.name === 'Welcome').snippet, /Good morning everyone/);
  assert.equal(r.find((x) => x.name === 'Easter message').folder, 'Sermons');
  const byName = lib.search('easter');
  assert.equal(byName.length, 1);
  assert.equal(byName[0].nameHit, true);
  assert.deepEqual(lib.search('zzzz'), []);
});

test('export and import: round trip, nothing is overwritten, bad files and bad entries are refused', () => {
  const a = new ScriptLibrary(tmp());
  a.createFolder('Sermons/2026');
  const s1 = a.create({ name: 'One', text: 'first text', folder: 'Sermons/2026' });
  a.update(s1.id, { name: 'One', text: 'first text edited' });
  const s2 = a.create({ name: 'Two', text: 'second' });
  const bundle = JSON.parse(JSON.stringify(a.exportAll()));
  assert.equal(bundle.format, 'teleprompter-scripts');
  assert.equal(bundle.scripts.length, 2);
  assert.deepEqual(bundle.folders, ['Sermons', 'Sermons/2026']);

  const b = new ScriptLibrary(tmp());
  assert.deepEqual(b.importBundle(bundle), { added: 2, skipped: 0, copies: 0, invalid: 0, folders: 0 }); // the folders already exist because scripts are in them
  assert.equal(b.get(s1.id).text, 'first text edited');
  assert.equal(b.get(s1.id).folder, 'Sermons/2026');
  assert.equal(b.history(s1.id)[0].preview, 'first text', 'history comes along');
  assert.ok(b.folders().includes('Sermons/2026'));
  // importing the same file again changes nothing
  assert.deepEqual(b.importBundle(bundle), { added: 0, skipped: 2, copies: 0, invalid: 0, folders: 0 });
  // backups made before the app was renamed still open
  assert.deepEqual(b.importBundle({ ...bundle, format: 'screencue-prompter-scripts' }), { added: 0, skipped: 2, copies: 0, invalid: 0, folders: 0 });
  assert.equal(b.list().length, 2);
  // a script that was edited here since: the backup version comes in as a separate copy
  b.update(s2.id, { name: 'Two', text: 'second, changed here' });
  const c = b.importBundle(bundle);
  assert.equal(c.copies, 1);
  assert.equal(b.get(s2.id).text, 'second, changed here', 'the local one is untouched');
  assert.ok(b.list().some((x) => x.name === 'Two (imported)'));
  // refusals
  assert.throws(() => b.importBundle({ format: 'other', scripts: [] }), /not a Teleprompter backup/);
  assert.throws(() => b.importBundle(null), /not a Teleprompter backup/);
  const messy = { format: 'teleprompter-scripts', scripts: [{ name: '', text: 'x' }, { name: 'ok', text: 5 }, { name: 'bad folder', text: 'x', folder: 'a/../b' }, { id: 'not-a-uuid', name: 'Fresh', text: 'fine', folder: 'New' }], folders: ['../etc', 'Good'] };
  assert.deepEqual(b.importBundle(messy), { added: 1, skipped: 0, copies: 0, invalid: 3, folders: 1 });
  assert.ok(b.list().some((x) => x.name === 'Fresh' && x.folder === 'New'));
  assert.deepEqual(fs.readdirSync(b.dir).filter((f) => f.endsWith('.tmp')), []);
});

test('HTTP: export downloads a file, import merges it, search and history work, all guarded', async (t) => {
  const s = await startServers({ port: 0, httpsPort: 0, certs: null, dataDir: tmp() });
  t.after(() => s.close());
  const base = `http://127.0.0.1:${s.port}`;
  const H = { 'X-Requested-With': 'teleprompter', 'Content-Type': 'application/json' };
  const call = (method, url, body, headers = H) => fetch(base + url, { method, headers, body: body ? JSON.stringify(body) : undefined });
  const made = await (await call('POST', '/api/scripts', { name: 'Doc', text: 'alpha beta' })).json();
  await call('PUT', `/api/scripts/${made.id}`, { name: 'Doc', text: 'alpha beta gamma' });
  const exp = await call('GET', '/api/export');
  assert.equal(exp.status, 200);
  assert.match(exp.headers.get('content-disposition'), /attachment; filename="Teleprompter-scripts-\d{4}-\d{2}-\d{2}\.json"/);
  const bundle = await exp.json();
  assert.equal(bundle.scripts[0].history.length, 1);
  assert.equal((await fetch(base + '/api/export')).status, 403, 'needs the header');
  const imp = await (await call('POST', '/api/import', bundle)).json();
  assert.deepEqual(imp, { added: 0, skipped: 1, copies: 0, invalid: 0, folders: 0 });
  assert.equal((await call('POST', '/api/import', { format: 'nope' })).status, 400);
  const found = await (await call('GET', '/api/search?q=gamma')).json();
  assert.equal(found.length, 1);
  assert.match(found[0].snippet, /gamma/);
  const hist = await (await call('GET', `/api/scripts/${made.id}/history`)).json();
  assert.equal(hist.length, 1);
  const ver = await (await call('GET', `/api/scripts/${made.id}/history/0`)).json();
  assert.equal(ver.text, 'alpha beta');
  assert.equal((await call('GET', `/api/scripts/${made.id}/history/9`)).status, 404);
  assert.equal((await call('GET', `/api/scripts/${made.id}/nonsense`)).status, 404);
});

test('seedWelcome: adds the starter script once, to an empty library only', async () => {
  const { seedWelcome } = await import('../server/library.js');
  const { parseScript } = await import('../shared/script.js');
  // a fresh computer gets it
  const fresh = tmp();
  const made = seedWelcome(fresh);
  assert.equal(made.name, 'Welcome');
  const lib = new ScriptLibrary(fresh);
  assert.deepEqual(lib.list().map((x) => x.name), ['Welcome']);
  const p = parseScript(lib.get(made.id).text);
  assert.ok(p.words.length > 300, 'a real script');
  assert.ok(p.words.some((w) => w.color === '#ffd84d') && p.words.some((w) => w.color === '#ff8800'), 'shows colors');
  assert.ok(p.words.some((w) => !w.spoken), 'has a bracketed direction');
  // deleted: it does not come back
  lib.remove(made.id);
  assert.equal(seedWelcome(fresh), null);
  assert.deepEqual(lib.list(), []);
  // a library that already has scripts (or only folders) is left alone, now and later
  for (const setup of [(l) => l.create({ name: 'Mine', text: 'hello' }), (l) => l.createFolder('Sermons')]) {
    const dir = tmp();
    const mine = new ScriptLibrary(dir);
    setup(mine);
    assert.equal(seedWelcome(dir), null);
    for (const s of mine.list()) mine.remove(s.id);
    assert.equal(seedWelcome(dir), null);
    assert.ok(!mine.list().some((x) => x.name === 'Welcome'));
  }
  // a missing starter file never breaks start-up
  assert.equal(seedWelcome(tmp(), '/nonexistent/welcome.txt'), null);
});
