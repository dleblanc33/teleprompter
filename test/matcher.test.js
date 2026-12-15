import test from 'node:test';
import assert from 'node:assert/strict';
import { Tracker, similarity, requiredEvidence, editDistance } from '../shared/matcher.js';
import { parseScript, tokenizeSpeech } from '../shared/script.js';

const TEXT = `Good evening everyone and welcome to tonight's presentation about the future of renewable energy.
We have a lot to cover, so let's begin with the basics of solar power and how panels convert sunlight into electricity.

Next, we will look at wind turbines. Modern turbines are remarkably efficient, and the largest offshore models can power thousands of homes with a single rotation.

Finally, we turn to storage. Batteries remain the biggest challenge because the sun does not always shine and the wind does not always blow. Researchers around the world are developing new chemistries that promise cheaper, longer lasting storage for the grid.

Thank you for listening and please enjoy the rest of your evening.`;

const parsed = parseScript(TEXT);
const norms = parsed.tokens.map((t) => t.norm);
const idxOf = (phrase) => {
  const p = tokenizeSpeech(phrase);
  for (let i = 0; i < norms.length; i++) if (p.every((w, k) => norms[i + k] === w)) return i;
  throw new Error('phrase not found: ' + phrase);
};
const say = (tr, phrase, t) => tr.update(tokenizeSpeech(phrase), t);

test('similarity: exact, typo, stem, short words, unrelated', () => {
  assert.equal(similarity('solar', 'solar'), 1);
  assert.ok(similarity('turbines', 'turbine') >= 0.85);
  assert.ok(similarity('receive', 'recieve') >= 0.7, 'transposition tolerated');
  assert.ok(similarity('electricity', 'electricty') >= 0.9);
  assert.equal(similarity('cat', 'cut'), 0, 'short words must match exactly');
  assert.equal(similarity('solar', 'storage'), 0);
  assert.equal(editDistance('kitten', 'sitting'), 3);
});

test('requiredEvidence grows with jump distance', () => {
  assert.ok(requiredEvidence(0) < requiredEvidence(5));
  assert.ok(requiredEvidence(5) < requiredEvidence(40));
  assert.ok(requiredEvidence(40) < requiredEvidence(200));
  assert.ok(requiredEvidence(-10) > requiredEvidence(10));
});

test('follows normal reading word-by-word in growing chunks', () => {
  const tr = new Tracker(norms);
  let t = 0;
  const spoken = tokenizeSpeech(TEXT).slice(0, 60);
  let heard = [];
  for (let i = 0; i < spoken.length; i++) {
    heard.push(spoken[i]);
    const r = tr.update(heard, (t += 300));
    // never runs ahead of what has been said
    assert.ok(tr.pos <= i + 2, `pos ${tr.pos} ran ahead at word ${i}`);
  }
  assert.ok(tr.pos >= 55 && tr.pos <= 62, `final pos ${tr.pos}`);
});

test('idempotent: same heard tail repeated does not advance', () => {
  const tr = new Tracker(norms);
  const h = tokenizeSpeech('good evening everyone and welcome to tonights presentation');
  tr.update(h, 1000);
  const p = tr.pos;
  for (let i = 1; i <= 5; i++) tr.update(h, 1000 + i * 100);
  assert.equal(tr.pos, p);
});

test('tolerates skipped script words', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('we have a lot'), 0);
  // speaker skips "so let's begin with the basics of"
  say(tr, 'we have a lot to cover solar power and how panels convert', 500);
  assert.ok(tr.pos >= idxOf('how panels convert') + 3 - 1, `pos ${tr.pos}`);
});

test('tolerates small wording changes and recognizer errors', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('next we will look'), 0);
  say(tr, 'next we will look at wind turbine modern turbines are remarkably efficient', 800);
  const target = idxOf('are remarkably efficient') + 3;
  assert.ok(Math.abs(tr.pos - target) <= 2, `pos ${tr.pos} target ${target}`);
});

test('ignores short ad-libs mid-sentence', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('modern turbines'), 0);
  say(tr, 'modern turbines are you know honestly remarkably efficient and the largest offshore', 700);
  assert.ok(tr.pos >= idxOf('largest offshore') + 2 - 1, `pos ${tr.pos}`);
});

test('a weak single-word match far ahead does NOT jump', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('we have a lot'), 0);
  const before = tr.pos;
  // "storage" appears much later in the script; one word is not enough
  const r = say(tr, 'storage', 400);
  assert.equal(tr.pos, before);
  assert.equal(r.moved, false);
});

test('common short words alone never move the position', () => {
  const tr = new Tracker(norms);
  tr.setPos(10, 0);
  for (let i = 0; i < 5; i++) say(tr, 'and the of to so', 400 + i * 200);
  assert.equal(tr.pos, 10);
});

test('large jump needs strong evidence, and is accepted once evidence is strong', () => {
  const tr = new Tracker(norms);
  tr.setPos(0, 0);
  // weak: 2 content words from the final paragraph, 90+ tokens away
  say(tr, 'enjoy evening', 300);
  assert.ok(tr.pos < 20, 'weak evidence did not move far');
  // strong: a whole phrase from the ending, after some time off-script so the window has widened
  const r = say(tr, 'thank you for listening and please enjoy the rest of your evening', 8000);
  assert.ok(tr.pos >= norms.length - 3, `pos ${tr.pos} of ${norms.length}`);
  assert.equal(r.moved, true);
});

test('off-script talk holds position, then catches up when speaker returns', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('finally we turn to storage'), 0);
  const hold = tr.pos;
  let t = 0;
  const chatter = ['so anyway my cousin told me', 'about this great restaurant downtown', 'with amazing pasta and wine', 'you should really try it sometime'];
  let r;
  for (const c of chatter) r = say(tr, c, (t += 1200));
  assert.equal(tr.pos, hold, 'did not move while off script');
  assert.equal(r.status, 'off-script');
  // speaker returns, a bit further along than where they left off
  say(tr, 'batteries remain the biggest challenge because the sun does not always shine', (t += 1200));
  assert.ok(tr.pos >= idxOf('does not always shine') + 4 - 1, `pos ${tr.pos}`);
});

test('silence holds still (no updates) and status reflects it', () => {
  const tr = new Tracker(norms);
  say(tr, 'good evening everyone and welcome', 500);
  const p = tr.pos;
  const r = tr.tick(6000);
  assert.equal(tr.pos, p);
  assert.equal(r.status, 'holding');
  assert.ok(r.confidence < 1);
});

test('manual setPos re-anchors the tracker', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('thank you for listening'), 0);
  say(tr, 'thank you for listening and please enjoy', 400);
  assert.ok(tr.pos >= idxOf('please enjoy'), `pos ${tr.pos}`);
});

test('small backward wobble from interim revisions is ignored, real re-read is followed', () => {
  const tr = new Tracker(norms);
  tr.setPos(idxOf('we have a lot'), 0);
  say(tr, 'we have a lot to cover so lets begin with the basics', 500);
  const p = tr.pos;
  say(tr, 'to cover so lets begin with the basic', 650); // interim revision of same speech
  assert.ok(tr.pos >= p - 2);
  // speaker restarts the sentence
  say(tr, 'we have a lot to cover', 1500);
  assert.ok(tr.pos < p, 'followed a genuine re-read backwards');
});

test('confidence is high for clean reading, low for garbage', () => {
  const tr = new Tracker(norms);
  for (let i = 0; i < 4; i++) say(tr, 'good evening everyone and welcome to tonights presentation', 300 * (i + 1));
  const good = tr.confidence;
  const tr2 = new Tracker(norms);
  for (let i = 0; i < 4; i++) say(tr2, 'completely unrelated words about something else entirely', 300 * (i + 1));
  assert.ok(good > 0.6, `good ${good}`);
  assert.ok(tr2.confidence < 0.2, `garbage ${tr2.confidence}`);
});
