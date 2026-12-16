import test from 'node:test';
import assert from 'node:assert/strict';
import { parseScript, paragraphJump, paragraphIndexAt, tokenIndexForWord, tokenizeSpeech, normalizeWord, hashText, stripColorTags, COLORS, lastColorTag } from '../shared/script.js';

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

test('colour tags: removed from text, recorded per word, persist until changed', () => {
  const p = parseScript('Plain start.\n\n{yellow}Alice says hello.\n\n{cyan}Bob replies {/}and then plain.');
  const w = p.words.map((x) => [x.text, x.color]);
  assert.deepEqual(w[0], ['Plain', null]);
  assert.deepEqual(w[2], ['Alice', COLORS.yellow]);
  assert.deepEqual(w.slice(2, 5).map((x) => x[1]), [COLORS.yellow, COLORS.yellow, COLORS.yellow]);
  assert.deepEqual(w[5], ['Bob', COLORS.cyan]); // yellow ended by {cyan}
  assert.deepEqual(w[7], ['and', null]); // {/} resets
  assert.ok(!p.words.some((x) => x.text.includes('{')));
  assert.equal(p.paragraphs.length, 3);
});

test('colour tags touching words, hex colours, and tag-only lines', () => {
  const p = parseScript('{#ff8800}Hot{/}cold\n{red}\nlast');
  assert.deepEqual(p.words.map((x) => [x.text, x.color]), [['Hotcold', '#ff8800'], ['last', COLORS.red]]);
  // tag-only lines take no space and do not split paragraphs
  assert.equal(p.paragraphs.length, 1);
  assert.equal(p.lines.filter((l) => l.blank).length, 0);
});

test('unknown tags stay literal; colours do not change matching tokens or word counts', () => {
  const plain = parseScript('hello brave new world');
  const coloured = parseScript('{green}hello brave{/} {blue}new world{/}');
  assert.equal(coloured.words.length, plain.words.length);
  assert.deepEqual(coloured.tokens.map((t) => t.norm), plain.tokens.map((t) => t.norm));
  assert.equal(parseScript('{notacolor} x').words[0].text, '{notacolor}');
});

test('stripColorTags', () => {
  assert.equal(stripColorTags('{yellow}Hi {/}there{#fff}'), 'Hi there');
});

test('lastColorTag finds the colour in effect', () => {
  assert.equal(lastColorTag('a {yellow}b {/}c {Cyan}d'), '{Cyan}');
  assert.equal(lastColorTag('no tags {nope}'), null);
});

import { colorRuns, runsToMarkup, cssColor, colorTag } from '../shared/script.js';

test('colorRuns / runsToMarkup: colours round-trip and keep the same words and colours', () => {
  const cases = [
    'plain text only',
    '{yellow}Hello{/} there',
    'a {red}b c{/} d {#ff8800}e{/}',
    '{blue}line one\n\nline two{/}\nafter',
    '{yellow}x{red}y{/}z',
    '{white}w{cyan}c{#abc}d',
    'braces { stay } {notacolour} literal',
    '',
  ];
  for (const t of cases) {
    const again = runsToMarkup(colorRuns(t));
    const a = parseScript(t), b = parseScript(again);
    assert.deepEqual(b.words, a.words, `words for ${JSON.stringify(t)}`);
    assert.equal(stripColorTags(again), stripColorTags(t).replace(/\{\/\}/g, ''), 'same visible text');
  }
  assert.deepEqual(colorRuns('a{red}b{/}c'), [{ text: 'a', color: null }, { text: 'b', color: 'red' }, { text: 'c', color: null }]);
  assert.deepEqual(colorRuns('{white}x'), [{ text: 'x', color: null }], 'white is the default colour');
  assert.deepEqual(colorRuns('{YELLOW}x'), [{ text: 'x', color: 'yellow' }], 'names are lower-cased');
  assert.equal(runsToMarkup([{ text: 'a', color: 'red' }, { text: 'b', color: 'red' }, { text: 'c', color: null }]), '{red}ab{/}c');
  assert.equal(cssColor('yellow'), '#ffd84d');
  assert.equal(cssColor('#f80'), '#f80');
  assert.equal(cssColor(null), null);
  assert.equal(colorTag(null), '{/}');
});

import { plainOffset, markupOffset } from '../shared/script.js';
test('plainOffset / markupOffset: count visible characters, ignoring colour tags', () => {
  const t = '{yellow}Hello{/} world {red}!{/}';
  assert.equal(plainOffset(t, 0), 0);
  assert.equal(plainOffset(t, 8), 0); // right after {yellow}
  assert.equal(plainOffset(t, 13), 5); // after "Hello"
  assert.equal(plainOffset(t, t.length), 'Hello world !'.length);
  assert.equal(markupOffset(t, 0), 0);
  assert.equal(markupOffset(t, 5), 13); // end of "Hello", before {/}
  assert.equal(markupOffset(t, 6), 17); // after the space following {/}
  assert.equal(markupOffset(t, 13), t.length - 3, 'before the closing {/}');
  assert.equal(markupOffset(t, 99), t.length);
  assert.equal(markupOffset('plain', 3), 3);
  for (let p = 0; p <= 13; p++) assert.equal(plainOffset(t, markupOffset(t, p)), p, `round trip ${p}`);
});

import { diffPlain } from '../shared/script.js';
test('diffPlain: finds the recoloured words, or where the text changed', () => {
  assert.equal(diffPlain('a b c', 'a b c'), null);
  // color only: the words whose color changed (positions are visible characters)
  assert.deepEqual(diffPlain('Alpha bravo charlie', 'Alpha bravo {red}charlie{/}'), { start: 12, end: 19 });
  assert.deepEqual(diffPlain('{red}Alpha bravo{/} x', '{red}Alpha{/} bravo x'), { start: 5, end: 11 });
  assert.deepEqual(diffPlain('Alpha {blue}bravo{/}', 'Alpha bravo'), { start: 6, end: 11 });
  // text added: the inserted stretch; text removed: an empty range at that spot
  assert.deepEqual(diffPlain('Alpha delta', 'Alpha bravo delta'), { start: 6, end: 12 });
  assert.deepEqual(diffPlain('Alpha bravo delta', 'Alpha delta'), { start: 6, end: 6 });
  assert.deepEqual(diffPlain('', 'new'), { start: 0, end: 3 });
  assert.deepEqual(diffPlain('x', ''), { start: 0, end: 0 });
});
