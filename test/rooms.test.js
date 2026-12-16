import test from 'node:test';
import assert from 'node:assert/strict';
import { RoomManager, normalizeRoom } from '../server/rooms.js';

function client() {
  const c = { got: [], send(o) { this.got.push(o); } };
  c.last = (type) => [...c.got].reverse().find((m) => m.type === type);
  return c;
}

test('controller without a room gets a fresh 5-char code; display joins by code', () => {
  const rm = new RoomManager();
  const ctl = client();
  rm.handle(ctl, { type: 'join', role: 'controller' });
  const code = ctl.last('joined').room;
  assert.match(code, /^[A-HJKMNP-Z2-9]{5}$/);
  const d = client();
  rm.handle(d, { type: 'join', role: 'display', room: code.toLowerCase(), w: 1194, h: 834 });
  assert.equal(d.last('joined').room, code);
  assert.deepEqual(ctl.last('presence').displays.map((x) => [x.w, x.h]), [[1194, 834]]);
});

test('display with a bad room code is rejected', () => {
  const rm = new RoomManager();
  const d = client();
  rm.handle(d, { type: 'join', role: 'display', room: 'x' });
  assert.equal(d.last('error').error, 'bad-room');
});

test('playback is stamped by the server and echoed to everyone, incl. sender', () => {
  let t = 1000;
  const rm = new RoomManager({ now: () => t });
  const ctl = client(), d1 = client(), d2 = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'ABCDE' });
  rm.handle(d1, { type: 'join', role: 'display', room: 'ABCDE' });
  rm.handle(d2, { type: 'join', role: 'display', room: 'ABCDE' });
  t = 5000;
  rm.handle(ctl, { type: 'playback', playing: true, wpm: 150, pos: 12.5, t: 1, ease: 400 });
  for (const c of [ctl, d1, d2]) {
    const m = c.last('playback');
    assert.deepEqual(m, { type: 'playback', playing: true, wpm: 150, pos: 12.5, t: 5000, ease: 400 });
  }
});

test('state is relayed to others (not back to sender), merged and sanitized', () => {
  const rm = new RoomManager();
  const ctl = client(), d = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'ROOM1' });
  rm.handle(d, { type: 'join', role: 'display', room: 'ROOM1' });
  rm.handle(ctl, { type: 'state', script: 'hello world', settings: { fontSize: 99999, mirror: true, evil: 1 } });
  const m = d.last('state');
  assert.equal(m.script, 'hello world');
  assert.equal(m.settings.fontSize, 240);
  assert.equal(m.settings.mirror, true);
  assert.ok(!('evil' in m.settings));
  assert.equal(ctl.got.filter((x) => x.type === 'state').length, 0);
  // partial update keeps earlier settings
  rm.handle(ctl, { type: 'state', settings: { flip: true } });
  assert.equal(d.last('state').settings.mirror, true);
  assert.equal(d.last('state').settings.flip, true);
});

test('a display joining later gets the snapshot (script, settings, playback)', () => {
  const rm = new RoomManager({ now: () => 7 });
  const ctl = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'LATE1' });
  rm.handle(ctl, { type: 'state', script: 'abc def', settings: { marker: true } });
  rm.handle(ctl, { type: 'playback', playing: false, wpm: 100, pos: 1 });
  const d = client();
  rm.handle(d, { type: 'join', role: 'display', room: 'LATE1' });
  const s = d.last('joined').snapshot;
  assert.equal(s.script, 'abc def');
  assert.equal(s.settings.marker, true);
  assert.equal(s.playback.pos, 1);
});

test('displays cannot control; rooms are isolated', () => {
  const rm = new RoomManager();
  const ctl = client(), d = client(), other = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'AAAAA' });
  rm.handle(d, { type: 'join', role: 'display', room: 'AAAAA' });
  rm.handle(other, { type: 'join', role: 'display', room: 'BBBBB' });
  rm.handle(d, { type: 'playback', playing: true, wpm: 100, pos: 5 });
  rm.handle(ctl, { type: 'playback', playing: true, wpm: 100, pos: 5 });
  assert.equal(other.got.filter((x) => x.type === 'playback').length, 0);
  assert.equal(ctl.got.filter((x) => x.type === 'playback').length, 1);
});

test('input is clamped; countdown relayed; leave updates presence; sweep drops stale rooms', () => {
  let t = 0;
  const rm = new RoomManager({ now: () => t, ttlMs: 1000 });
  const ctl = client(), d = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'CLAMP' });
  rm.handle(d, { type: 'join', role: 'display', room: 'CLAMP' });
  rm.handle(ctl, { type: 'playback', playing: 1, wpm: 99999, pos: -5 });
  const pb = d.last('playback');
  assert.equal(pb.wpm, 600);
  assert.equal(pb.pos, 0);
  rm.handle(ctl, { type: 'countdown', n: 3 });
  assert.equal(d.last('countdown').n, 3);
  rm.leave(d);
  assert.equal(ctl.last('presence').displays.length, 0);
  rm.leave(ctl);
  t = 500; rm.sweep(); assert.ok(rm.rooms.has('CLAMP'));
  t = 5000; rm.sweep(); assert.ok(!rm.rooms.has('CLAMP'));
});

test('pings answered with server time; rejoin moves rooms', () => {
  const rm = new RoomManager({ now: () => 4242 });
  const c = client();
  rm.handle(c, { type: 'ping', c: 17 });
  assert.deepEqual(c.last('pong'), { type: 'pong', c: 17, s: 4242 });
  rm.handle(c, { type: 'join', role: 'controller', room: 'ONE11' });
  rm.handle(c, { type: 'join', role: 'controller', room: 'TWO22' });
  assert.equal(rm.rooms.get('ONE11').clients.size, 0);
  assert.equal(rm.rooms.get('TWO22').clients.size, 1);
  assert.equal(normalizeRoom(' ab-cd e!'), 'ABCDE');
});

test('display layout is relayed to controllers and replayed to a controller that joins later', () => {
  const rm = new RoomManager();
  const ctl = client(), d = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'LAYO1' });
  rm.handle(d, { type: 'join', role: 'display', room: 'LAYO1' });
  rm.handle(d, { type: 'layout', sig: 'abc|72|1.35|10|1194|834', starts: [0, 5, 11, 'x', -2, 1.5] });
  assert.deepEqual(ctl.last('layout'), { type: 'layout', sig: 'abc|72|1.35|10|1194|834', starts: [0, 5, 11] });
  assert.equal(d.got.filter((m) => m.type === 'layout').length, 0, 'not echoed to displays');
  const late = client();
  rm.handle(late, { type: 'join', role: 'controller', room: 'LAYO1' });
  assert.deepEqual(late.last('layout').starts, [0, 5, 11]);
  rm.handle(ctl, { type: 'layout', sig: 'x', starts: [1] }); // controllers cannot publish layouts
  assert.deepEqual(late.last('layout').starts, [0, 5, 11]);
});

test('counts Dock-app controller windows only', () => {
  const rm = new RoomManager();
  const app1 = client(), app2 = client(), tab = client(), disp = client();
  rm.handle(app1, { type: 'join', role: 'controller', room: 'APPW1', app: true });
  rm.handle(app2, { type: 'join', role: 'controller', room: 'APPW2', app: true });
  rm.handle(tab, { type: 'join', role: 'controller', room: 'APPW1' });
  rm.handle(disp, { type: 'join', role: 'display', room: 'APPW1', app: true }); // displays never count
  assert.equal(rm.appWindowCount(), 2);
  rm.leave(app1);
  assert.equal(rm.appWindowCount(), 1);
  rm.handle(app2, { type: 'join', role: 'controller', room: 'APPW3' }); // rejoin without the flag
  assert.equal(rm.appWindowCount(), 0);
});

test('a display scrub (finger drag) reaches controllers only, with a sane position', () => {
  const rm = new RoomManager();
  const ctl = client(), d = client(), d2 = client();
  rm.handle(ctl, { type: 'join', role: 'controller', room: 'SCRUB' });
  rm.handle(d, { type: 'join', role: 'display', room: 'SCRUB' });
  rm.handle(d2, { type: 'join', role: 'display', room: 'SCRUB' });
  rm.handle(d, { type: 'scrub', pos: 42.5, end: true });
  assert.deepEqual(ctl.last('scrub'), { type: 'scrub', pos: 42.5, end: true });
  assert.equal(d2.last('scrub'), undefined);
  rm.handle(d, { type: 'scrub', pos: -5 });
  assert.equal(ctl.last('scrub').pos, 0);
  // a controller cannot spoof one
  rm.handle(ctl, { type: 'scrub', pos: 9 });
  assert.equal(d.last('scrub'), undefined);
});

import { sanitizeSettings, DEFAULT_SETTINGS } from '../shared/settings.js';
test('touchSpeed is clamped and defaults to 1 (the text follows the finger)', () => {
  assert.equal(DEFAULT_SETTINGS.touchSpeed, 1);
  assert.equal(sanitizeSettings({ touchSpeed: 99 }).touchSpeed, 4);
  assert.equal(sanitizeSettings({ touchSpeed: 0 }).touchSpeed, 0.5);
  assert.equal(sanitizeSettings({ touchSpeed: 'x' }).touchSpeed, DEFAULT_SETTINGS.touchSpeed);
});

test('focus dim settings: off by default, opacity clamped, flag kept', () => {
  assert.equal(DEFAULT_SETTINGS.focusDim, false);
  assert.equal(sanitizeSettings({ focusDim: 1 }).focusDim, true);
  assert.equal(sanitizeSettings({ dimOpacity: 5 }).dimOpacity, 0.9);
  assert.equal(sanitizeSettings({ dimOpacity: -1 }).dimOpacity, 0.1);
  assert.equal(sanitizeSettings({ dimOpacity: 'x' }).dimOpacity, DEFAULT_SETTINGS.dimOpacity);
});
