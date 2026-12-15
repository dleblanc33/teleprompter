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

/**
 * Parse script text.
 *  words:      every whitespace-separated word (rendered as one span each)
 *  tokens:     speakable match tokens [{norm, word}] (word = index into words)
 *              [bracketed stage directions] are displayed but not matched
 *  lines:      source lines {start,end,blank}
 *  paragraphs: blocks of non-blank lines {start,end} (word index range)
 */
export function parseScript(text) {
  const src = String(text ?? '').replace(/\r\n?/g, '\n');
  const words = [];
  const tokens = [];
  const lines = [];
  const paragraphs = [];
  let inBracket = false;
  let inPara = false;

  for (const raw of src.split('\n')) {
    const parts = raw.split(/\s+/).filter(Boolean);
    if (!parts.length) {
      lines.push({ blank: true, start: words.length, end: words.length });
      inPara = false;
      inBracket = false;
      continue;
    }
    if (!inPara) {
      paragraphs.push({ start: words.length, end: words.length });
      inPara = true;
    }
    const start = words.length;
    for (const p of parts) {
      const opens = p.includes('[');
      const closes = p.includes(']');
      const skip = inBracket || opens;
      if (opens && !closes) inBracket = true;
      if (closes) inBracket = false;
      const idx = words.length;
      words.push({ text: p, para: paragraphs.length - 1, spoken: !skip });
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
