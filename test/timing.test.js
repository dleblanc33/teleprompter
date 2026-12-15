import test from 'node:test';
import assert from 'node:assert/strict';
import { posAt, follow, ClockSync } from '../shared/timing.js';

test('posAt advances at wpm while playing, holds when paused, clamps', () => {
  const m = { playing: true, wpm: 120, pos: 10, t: 1000 };
  assert.equal(posAt(m, 1000), 10);
  assert.equal(posAt(m, 3000), 14); // 2 words/s * 2 s
  assert.equal(posAt({ ...m, playing: false }, 9000), 10);
  assert.equal(posAt(m, 1e9, 50), 50);
  assert.equal(posAt({ ...m, pos: 0, playing: true }, 0, 50), 0); // never negative
});

test('follow: no steady-state lag while playing, even with a clean model', () => {
  const m = { playing: true, wpm: 180, pos: 0, t: 0, ease: 300 };
  let cur = 0;
  for (let f = 1; f <= 600; f++) cur = follow(cur, m, f * 16, 0.016);
  assert.ok(Math.abs(cur - posAt(m, 600 * 16)) < 1e-6);
});

test('follow: converges smoothly to a jumped target without overshoot', () => {
  const m = { playing: false, wpm: 150, pos: 100, t: 0, ease: 400 };
  let cur = 0;
  let prev = 0;
  for (let f = 1; f <= 300; f++) {
    cur = follow(cur, m, f * 16, 0.016);
    assert.ok(cur >= prev - 1e-9 && cur <= 100 + 1e-9, 'monotonic, no overshoot');
    prev = cur;
  }
  assert.ok(Math.abs(cur - 100) < 0.5);
});

test('follow: ease 0 or no current position snaps', () => {
  const m = { playing: false, wpm: 150, pos: 42, t: 0, ease: 0 };
  assert.equal(follow(3, m, 0, 0.016), 42);
  assert.equal(follow(null, { ...m, ease: 300 }, 0, 0.016), 42);
});

test('follow: a corrected drift is absorbed gradually (no visible jump)', () => {
  // display is 2 words behind a new sync
  const m = { playing: true, wpm: 150, pos: 52, t: 0, ease: 300 };
  const next = follow(50, m, 0, 0.016);
  assert.ok(next - 50 < 0.5, 'moves a fraction of the error, not all of it');
  assert.ok(next > 50);
});

test('follow: huge dt (tab resumed) is capped', () => {
  const m = { playing: true, wpm: 6000, pos: 0, t: 0, ease: 300 };
  const next = follow(0, m, 0, 5);
  assert.ok(next < 15);
});

test('ClockSync picks the lowest-RTT sample and recovers the offset', () => {
  const c = new ClockSync();
  const trueOffset = 5000; // server ahead of client by 5s
  // symmetric 10ms one-way => rtt 20
  c.addSample(1000, 1000 + 10 + trueOffset, 1020);
  assert.ok(Math.abs(c.offset - trueOffset) < 1e-9);
  // noisy sample with big, asymmetric delay must not displace the good one
  c.addSample(2000, 2000 + 5 + trueOffset, 2200);
  assert.ok(Math.abs(c.offset - trueOffset) < 1e-9);
  assert.equal(c.rtt, 20);
  assert.equal(c.now(100), 5100);
});
