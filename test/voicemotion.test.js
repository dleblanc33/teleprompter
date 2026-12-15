import test from 'node:test';
import assert from 'node:assert/strict';
import { VoiceMotion } from '../shared/voicemotion.js';

test('aims ahead of the reported word, by more when the speaker is faster', () => {
  const slow = new VoiceMotion();
  const fast = new VoiceMotion();
  let s, f;
  for (let i = 0; i < 6; i++) {
    s = slow.onMove(i * 1.0, i * 1000); // 1 word/s
    f = fast.onMove(i * 3.0, i * 1000); // 3 words/s
  }
  assert.ok(s.pos - 5 >= 2, 'at least the minimum lead');
  assert.ok(f.pos - 15 > s.pos - 5, 'faster reading leads further');
  assert.ok(Math.abs(f.wpm - 180) < 12, `wpm ${f.wpm}`);
  assert.ok(Math.abs(s.wpm - 60) < 12 || s.wpm >= 48, `wpm ${s.wpm}`);
});

test('first report uses the base pace; pace is clamped to a sane range', () => {
  const m = new VoiceMotion({ baseWpm: 150 });
  assert.equal(m.onMove(10, 0).wpm, 150);
  const j = new VoiceMotion();
  j.onMove(0, 0);
  const r = j.onMove(15, 200); // absurdly fast burst
  assert.ok(r.wpm <= 300);
});

test('ignores backwards moves and long gaps when estimating pace', () => {
  const m = new VoiceMotion();
  m.onMove(10, 0);
  const a = m.onMove(12, 1000); // 2 w/s
  const b = m.onMove(5, 2000); // jumped back: no rate update
  assert.equal(b.wpm, a.wpm);
  const c = m.onMove(40, 10000); // 8 s later: too long to trust
  assert.equal(c.wpm, a.wpm);
});

test('goes stale when reports stop', () => {
  const m = new VoiceMotion({ holdMs: 1200 });
  assert.equal(m.isStale(0), false);
  m.onMove(3, 1000);
  assert.equal(m.isStale(1500), false);
  assert.equal(m.isStale(2300), true);
  m.reset();
  assert.equal(m.isStale(9999), false);
});
