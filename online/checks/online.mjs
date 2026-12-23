// Runs the real Worker locally (wrangler dev) and talks to it the way the pages do.
import { after, before, test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { WebSocket } from 'ws';

const PORT = 8798;
const HOST = `127.0.0.1:${PORT}`;
const KEY = 'a'.repeat(32);
let dev;

before(async () => {
  dev = spawn('npx', ['wrangler', 'dev', '--port', String(PORT), '--ip', '127.0.0.1', '--host', HOST], { cwd: new URL('..', import.meta.url), stdio: 'ignore', detached: true });
  for (let i = 0; i < 120; i++) {
    try { if ((await fetch(`http://${HOST}/teleprompter/`)).ok) return; } catch { /* not up yet */ }
    await new Promise((r) => setTimeout(r, 500));
  }
  throw new Error('wrangler dev did not start');
}, { timeout: 70_000 });
after(() => { try { process.kill(-dev.pid); } catch { /* already stopped */ } });

let n = 0;
const code = () => 'TESTRM' + 'ABCDEFGHJKMNPQRSTUVWXYZ'[Math.floor(Date.now() / 1000) % 23] + 'ABCDEFGHJKMNPQRSTUVWXYZ'[n++ % 23];

/** A connected client that remembers every message; next(type) waits for one. */
async function client(room, join, { origin = `http://${HOST}` } = {}) {
  const ws = new WebSocket(`ws://${HOST}/teleprompter/ws?room=${room}`, { headers: origin ? { Origin: origin } : {} });
  const got = [];
  const waiting = [];
  ws.on('message', (d) => {
    const s = d.toString();
    const m = s === 'pong' ? { type: 'rawpong' } : JSON.parse(s);
    const i = waiting.findIndex((w) => w.type === m.type);
    if (i >= 0) waiting.splice(i, 1)[0].ok(m); else got.push(m);
  });
  await new Promise((ok, no) => { ws.on('open', ok); ws.on('error', no); });
  const c = {
    ws,
    send: (m) => ws.send(JSON.stringify(m)),
    next: (type) => {
      const i = got.findIndex((m) => m.type === type);
      if (i >= 0) return Promise.resolve(got.splice(i, 1)[0]);
      return new Promise((ok, no) => { waiting.push({ type, ok }); setTimeout(() => no(new Error(`no "${type}" message`)), 4000); });
    },
    has: (type) => got.some((m) => m.type === type),
    close: () => new Promise((ok) => { ws.on('close', ok); ws.close(); }),
  };
  if (join) c.send({ type: 'join', ...join });
  return c;
}

test('pages and addresses', async () => {
  const get = (p) => fetch(`http://${HOST}${p}`, { redirect: 'manual' });
  assert.match(await (await get('/teleprompter/')).text(), /Get the Mac app/);
  assert.match(await (await get('/teleprompter/display?room=ABCDEFGH')).text(), /Tap to start/);
  assert.equal(new URL((await get('/teleprompter')).headers.get('location')).pathname, '/teleprompter/');
  assert.equal((await get('/teleprompter/mac')).headers.get('location'), 'https://github.com/dleblanc33/teleprompter/releases/latest');
  assert.equal((await (await get('/teleprompter/manifest.webmanifest?room=ABCDEFGH')).json()).start_url, '/teleprompter/display?room=ABCDEFGH');
  assert.equal((await (await get('/teleprompter/manifest.webmanifest?room=<script>')).json()).start_url, '/teleprompter/display');
  assert.equal((await get('/teleprompter/nothing')).status, 404);
  assert.equal((await get('/other')).status, 404);
  // everything the pages load is there
  for (const page of ['/teleprompter/', '/teleprompter/display']) {
    const html = await (await get(page)).text();
    for (const [, url] of html.matchAll(/(?:src|href)="(\/teleprompter\/[^"]+\.(?:js|css|png|webmanifest))"/g)) assert.equal((await get(url)).status, 200, url);
  }
});

test('a display follows its controller, and one that joins late catches up', async () => {
  const room = code();
  const a = await client(room, { role: 'controller', key: KEY });
  assert.equal((await a.next('joined')).room, room);
  const d = await client(room, { role: 'display', w: 1194, h: 834 });
  await d.next('joined');
  a.send({ type: 'state', script: 'Hello there everyone', settings: { fontSize: 80 } });
  const s = await d.next('state');
  assert.equal(s.script, 'Hello there everyone');
  assert.equal(s.settings.fontSize, 80);
  a.send({ type: 'playback', playing: true, wpm: 150, pos: 2 });
  assert.equal((await d.next('playback')).pos, 2);
  const late = await client(room, { role: 'display', w: 800, h: 600 });
  const snap = (await late.next('joined')).snapshot;
  assert.equal(snap.script, 'Hello there everyone');
  assert.equal(snap.playback.wpm, 150);
  await Promise.all([a, d, late].map((c) => c.close()));
});

test('only the controller that started a room can control it', async () => {
  const room = code();
  const a = await client(room, { role: 'controller', key: KEY });
  await a.next('joined');
  const thief = await client(room, { role: 'controller', key: 'b'.repeat(32) });
  assert.equal((await thief.next('error')).error, 'not-owner');
  const noKey = await client(room, { role: 'controller' });
  assert.equal((await noKey.next('error')).error, 'not-owner');
  const d = await client(room, { role: 'display' });
  await d.next('joined');
  thief.send({ type: 'state', script: 'taken over' });
  d.send({ type: 'state', script: 'taken over' });
  a.send({ type: 'state', script: 'mine' });
  assert.equal((await d.next('state')).script, 'mine');
  assert.equal(a.has('state'), false);
  // the owner can come back after leaving
  await a.close();
  const again = await client(room, { role: 'controller', key: KEY });
  assert.equal((await again.next('joined')).snapshot.script, 'mine');
  await Promise.all([thief, noKey, d, again].map((c) => c.close()));
});

test('rooms are separate, and bad connections are refused', async () => {
  const [r1, r2] = [code(), code()];
  const a = await client(r1, { role: 'controller', key: KEY });
  const other = await client(r2, { role: 'display' });
  await Promise.all([a.next('joined'), other.next('joined')]);
  a.send({ type: 'state', script: 'secret' });
  other.ws.send('ping');
  await other.next('rawpong');
  assert.equal(other.has('state'), false);
  await assert.rejects(client('SHORT', null));
  await assert.rejects(client(r1, null, { origin: 'https://example.com' }));
  await assert.rejects(client(r1, null, { origin: null }));
  await Promise.all([a, other].map((c) => c.close()));
});

test('displays leaving is noticed, and a room fills up', async () => {
  const room = code();
  const a = await client(room, { role: 'controller', key: KEY });
  await a.next('joined');
  await a.next('presence');
  const many = [];
  for (let i = 0; i < 11; i++) { const d = await client(room, { role: 'display', w: 100, h: 100 }); await d.next('joined'); many.push(d); }
  await assert.rejects(client(room, null));
  await Promise.all(many.map((c) => c.close()));
  let p;
  for (let i = 0; i < 30; i++) { p = await a.next('presence'); if (p.displays.length === 0 && i > 11) break; }
  assert.equal(p.displays.length, 0);
  await a.close();
});
