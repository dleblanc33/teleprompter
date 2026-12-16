// Script parsing shared by display, controller preview, voice tracker and tests.
// Position unit everywhere: a fractional index into `words` (whitespace-separated
// tokens of the script). 0 = before the first word, words.length = after the last.

/** Lowercase, strip accents, apostrophes and punctuation. */
export function normalizeWord(w) {
  return String(w)
    .toLowerCase()
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .replace(/['’`]/g, '')
    .replace(/[^\p{L}\p{N}]+/gu, '');
}

/** Split recognized speech into normalized match words (hyphens/dashes split). */
export function tokenizeSpeech(text) {
  const out = [];
  for (const raw of String(text).split(/\s+/)) {
    for (const part of raw.split(/[-–—/]+/)) {
      const n = normalizeWord(part);
      if (n) out.push(n);
    }
  }
  return out;
}

/** Named colours usable as {yellow} ... {/} in a script (tuned to read well on black). */
export const COLORS = Object.freeze({
  white: '#ffffff',
  yellow: '#ffd84d',
  cyan: '#59d8ee',
  green: '#6df0a8',
  orange: '#ffac4d',
  pink: '#ff85b3',
  red: '#ff7878',
  blue: '#7aaeff',
  purple: '#c99bff',
});

// {name}, {#rgb}, {#rrggbb}, or {/} (back to the default colour). Anything else stays literal text.
const TAG = new RegExp(`\\{(\\/|${Object.keys(COLORS).join('|')}|#[0-9a-f]{6}|#[0-9a-f]{3})\\}`, 'gi');

const tagColor = (name) => {
  const n = name.toLowerCase();
  if (n === '/' || n === 'white') return null; // default colour
  return COLORS[n] ?? n;
};

/** Remove colour tags (used when re-colouring a selection). */
export function stripColorTags(text) {
  return String(text).replace(TAG, '');
}

/**
 * Split script text into runs of text with the colour in effect: [{ text, color }], where color is a tag name
 * ("yellow", "#ff8800") or null for the default colour. Tags are consumed; a tag applies until the next one.
 */
export function colorRuns(text) {
  const src = String(text ?? '');
  const runs = [];
  let cur = null;
  let last = 0;
  const push = (t) => {
    if (!t) return;
    const tail = runs[runs.length - 1];
    if (tail && tail.color === cur) tail.text += t;
    else runs.push({ text: t, color: cur });
  };
  for (const m of src.matchAll(TAG)) {
    push(src.slice(last, m.index));
    const n = m[1].toLowerCase();
    cur = n === '/' || n === 'white' ? null : n;
    last = m.index + m[0].length;
  }
  push(src.slice(last));
  return runs;
}

/** The tag that switches to `color` (null = back to the default). */
export const colorTag = (color) => (color ? `{${color}}` : '{/}');

/** Inverse of colorRuns: text with the fewest tags that give every run its colour. */
export function runsToMarkup(runs) {
  let cur = null;
  let out = '';
  for (const r of runs) {
    if (!r.text) continue;
    if (r.color !== cur) {
      out += colorTag(r.color);
      cur = r.color;
    }
    out += r.text;
  }
  return out;
}

/** How many visible characters (tags not counted) come before `offset` in the tagged text. */
export const plainOffset = (markup, offset) => stripColorTags(String(markup).slice(0, offset)).length;

/** The offset in the tagged text of the visible character number `plain` (a position at a tag sits before the tag). */
export function markupOffset(markup, plain) {
  const src = String(markup);
  let seen = 0;
  let last = 0;
  for (const m of src.matchAll(TAG)) {
    const len = m.index - last;
    if (plain <= seen + len) return last + (plain - seen);
    seen += len;
    last = m.index + m[0].length;
  }
  return Math.min(src.length, last + Math.max(0, plain - seen));
}

// The visible characters of a script, each with its color: [{ ch, color }...]
const charsOf = (markup) => colorRuns(markup).flatMap((r) => [...r.text].map((ch) => ({ ch, color: r.color })));

/**
 * Where two versions of the script differ, in visible-character positions of the NEW one: { start, end }, or null
 * when they are the same. Same words with different colors: the recolored stretch (to be selected). Different words:
 * the changed stretch, empty when text was only removed (the cursor goes there).
 */
export function diffPlain(oldMarkup, newMarkup) {
  const a = charsOf(oldMarkup);
  const b = charsOf(newMarkup);
  const sameText = a.length === b.length && a.every((c, i) => c.ch === b[i].ch);
  if (sameText) {
    let first = -1;
    let last = -1;
    for (let i = 0; i < a.length; i++) if (a[i].color !== b[i].color) { if (first < 0) first = i; last = i; }
    return first < 0 ? null : { start: first, end: last + 1 };
  }
  let p = 0;
  while (p < a.length && p < b.length && a[p].ch === b[p].ch) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s].ch === b[b.length - 1 - s].ch) s++;
  return { start: p, end: b.length - s };
}

/** The CSS colour for a tag name (null for the default). */
export const cssColor = (name) => (name ? COLORS[name] ?? name : null);

/** The last colour tag in `text` (e.g. "{yellow}" or "{/}"), or null if there is none. */
export function lastColorTag(text) {
  let last = null;
  for (const m of String(text).matchAll(TAG)) last = m[0];
  return last;
}

/**
 * Parse script text.
 *  words:      every whitespace-separated word (rendered as one span each); {color} tags are
 *              removed from the text and recorded as word.color (null = default)
 *  tokens:     speakable match tokens [{norm, word}] (word = index into words)
 *              [bracketed stage directions] are displayed but not matched
 *  lines:      source lines {start,end,blank}
 *  paragraphs: blocks of non-blank lines {start,end} (word index range)
 * A colour tag applies from that point until the next tag, across lines and paragraphs.
 */
export function parseScript(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const words = [];
  const tokens = [];
  const lines = [];
  const paragraphs = [];
  let inBracket = false;
  let inPara = false;
  let color = null;

  for (const raw of src.split('\n')) {
    if (!raw.trim()) {
      lines.push({ blank: true, start: words.length, end: words.length });
      inPara = false;
      inBracket = false;
      continue;
    }
    // Split into words, pulling colour tags out of each (a tag may touch a word: {red}Hello{/}).
    const parts = [];
    for (const tok of raw.split(/\s+/).filter(Boolean)) {
      let textPart = '';
      let startColor = color;
      let last = 0;
      for (const m of tok.matchAll(TAG)) {
        const seg = tok.slice(last, m.index);
        if (seg) {
          if (!textPart) startColor = color;
          textPart += seg;
        }
        color = tagColor(m[1]);
        last = m.index + m[0].length;
      }
      const tail = tok.slice(last);
      if (tail) {
        if (!textPart) startColor = color;
        textPart += tail;
      }
      if (textPart) parts.push({ text: textPart, color: startColor });
    }
    if (!parts.length) continue; // a line holding only colour tags takes no space

    if (!inPara) {
      paragraphs.push({ start: words.length, end: words.length });
      inPara = true;
    }
    const start = words.length;
    for (const { text: p, color: c } of parts) {
      const opens = p.includes('[');
      const closes = p.includes(']');
      const skip = inBracket || opens;
      if (opens && !closes) inBracket = true;
      if (closes) inBracket = false;
      const idx = words.length;
      words.push({ text: p, para: paragraphs.length - 1, spoken: !skip, color: c });
      if (!skip) {
        for (const part of p.split(/[-–—/]+/)) {
          const norm = normalizeWord(part);
          if (norm) tokens.push({ norm, word: idx });
        }
      }
    }
    lines.push({ blank: false, start, end: words.length });
    paragraphs[paragraphs.length - 1].end = words.length;
  }
  return { text: src, words, tokens, lines, paragraphs };
}

/** Index of the paragraph containing word position `pos`. */
export function paragraphIndexAt(parsed, pos) {
  const ps = parsed.paragraphs;
  if (!ps.length) return 0;
  let idx = 0;
  for (let i = 0; i < ps.length; i++) {
    if (ps[i].start <= pos) idx = i;
    else break;
  }
  return idx;
}

/**
 * Target position for a paragraph jump.
 * Back: start of the current paragraph, or the previous one if already at/near its start.
 * Forward: start of the next paragraph (or end of script).
 * `anchor` maps a paragraph's first word to the position to land on, so the caller can centre
 * the paragraph's first line at the reading line (default: the word itself).
 */
export function paragraphJump(parsed, pos, dir, anchor = (w) => w) {
  const ps = parsed.paragraphs;
  const total = parsed.words.length;
  if (!ps.length) return 0;
  const i = paragraphIndexAt(parsed, pos);
  if (dir < 0) {
    const here = anchor(ps[i].start);
    if (pos - here > 3 || i === 0) return here;
    return anchor(ps[i - 1].start);
  }
  return i + 1 < ps.length ? anchor(ps[i + 1].start) : total;
}

/** First token index whose word index is >= wordPos (tokens.length if none). */
export function tokenIndexForWord(parsed, wordPos) {
  const t = parsed.tokens;
  let lo = 0;
  let hi = t.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (t[mid].word < wordPos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Word position (start of word) for a token index. */
export function wordForToken(parsed, tokenIdx) {
  const t = parsed.tokens[tokenIdx];
  return t ? t.word : parsed.words.length;
}

/** Small stable string hash (djb2) used to tell whether two devices are laying out the same text. */
export function hashText(text) {
  let h = 5381;
  const t = String(text);
  for (let i = 0; i < t.length; i++) h = ((h << 5) + h + t.charCodeAt(i)) | 0;
  return (h >>> 0).toString(36);
}
