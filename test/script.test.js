import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, paragraphJump, paragraphIndexAt, tokenIndexForWord, tokenizeSpeech, normalizeWord, hashText } from '../shared/script.js';

const SCRIPT = `Hello there, everyone. Welcome!

Second paragraph has well-known words [pause here] and more.

Third.`;

test('normalizeWord strips punctuation, accents, apostrophes', () => {
  assert.equal(normalizeWord('Don’t,'), 'dont');
  assert.equal(normalizeWord('Café!'), 'cafe');
  assert.equal(normalizeWord('—'), '');
});

test('parseScript splits words, paragraphs, and skips [directions]', () => {
  const p = parseScript(SCRIPT);
  assert.equal(p.paragraphs.length, 3);
  assert.deepEqual(p.paragraphs[0], { start: 0, end: 4 });
  assert.equal(p.words.length, 4 + 9 + 1);
  const dir = p.words.filter((w) => !w.spoken).map((w) => w.text);
  assert.deepEqual(dir, ['[pause', 'here]']);
  assert.ok(!p.tokens.some((t) => t.norm === 'pause'));
  // hyphenated word -> two tokens on the same word
  const wk = p.tokens.filter((t) => t.norm === 'well' || t.norm === 'known');
  assert.equal(wk.length, 2);
  assert.equal(wk[0].word, wk[1].word);
});

test('paragraph jumps', () => {
  const p = parseScript(SCRIPT);
  assert.equal(paragraphIndexAt(p, 0), 0);
  assert.equal(paragraphIndexAt(p, 6), 1);
  assert.equal(paragraphJump(p, 0, 1), 4);
  assert.equal(paragraphJump(p, 9, -1), 4); // mid paragraph -> its start
  assert.equal(paragraphJump(p, 6, -1), 0); // within 3 words of start -> previous
  assert.equal(paragraphJump(p, 4, -1), 0); // at start -> previous
  assert.equal(paragraphJump(p, 13, 1), p.words.length); // last -> end
  assert.equal(paragraphJump(p, 0, -1), 0);
});

test('tokenIndexForWord / tokenizeSpeech', () => {
  const p = parseScript('one two-three four');
  assert.equal(tokenIndexForWord(p, 1), 1);
  assert.equal(tokenIndexForWord(p, 99), p.tokens.length);
  assert.deepEqual(tokenizeSpeech('Well-known, THE end'), ['well', 'known', 'the', 'end']);
});

test('empty script is safe', () => {
  const p = parseScript('');
  assert.equal(p.words.length, 0);
  assert.equal(paragraphJump(p, 0, 1), 0);
});

test('hashText is stable and sensitive to changes', () => {
  assert.equal(hashText('hello world'), hashText('hello world'));
  assert.notEqual(hashText('hello world'), hashText('hello worle'));
  assert.notEqual(hashText(''), hashText(' '));
});

test('paragraph jumps can land on a custom anchor (centre of the first line)', () => {
  const p = parseScript(SCRIPT);
  const anchor = (w) => w + 2; // pretend the first line's centre is 2 words in
  assert.equal(paragraphJump(p, 0, 1, anchor), 6); // next paragraph starts at 4 -> 6
  // standing exactly on a paragraph's anchor, back goes to the PREVIOUS paragraph, not the same one
  assert.equal(paragraphJump(p, 6, -1, anchor), 2);
  // well into a paragraph, back returns to its anchor
  assert.equal(paragraphJump(p, 11, -1, anchor), 6);
  assert.equal(paragraphJump(p, 13, 1, anchor), p.words.length);
});
