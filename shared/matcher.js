// Fuzzy script follower for voice tracking.
//
// Each time the recognizer produces text, we take the tail of what was heard and
// align it against a window of script tokens around the current position
// (semi-global DP: free start, free end, cheap gaps both ways). The alignment
// tolerates skipped script words, ad-libbed words, and misrecognized words.
// A candidate position is accepted only if the matched evidence is strong enough
// for how far it would move us: the further the jump, the more evidence needed.
//
// The alignment is a pure function of (heard tail, script, position), so the same
// tail arriving again (interim results repeat) never double-advances.

const STOP = new Set(
  ('the and that this with have from they will would there their what about which when your were been ' +
    'them then than into just like some more also very here only for but not you are was can all').split(' ')
);

/** Optimal-string-alignment distance (Levenshtein + adjacent transposition). */
export function editDistance(a, b) {
  const la = a.length;
  const lb = b.length;
  if (!la) return lb;
  if (!lb) return la;
  let prev2 = null;
  let prev = Array.from({ length: lb + 1 }, (_, j) => j);
  for (let i = 1; i <= la; i++) {
    const cur = [i];
    for (let j = 1; j <= lb; j++) {
      const cost = a[i - 1] === b[j - 1] ? 0 : 1;
      let v = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + cost);
      if (prev2 && i > 1 && j > 1 && a[i - 1] === b[j - 2] && a[i - 2] === b[j - 1]) {
        v = Math.min(v, prev2[j - 2] + 1);
      }
      cur[j] = v;
    }
    prev2 = prev;
    prev = cur;
  }
  return prev[lb];
}

/** 0..1 similarity of two normalized words; 0 = no usable match. */
export function similarity(a, b) {
  if (a === b) return 1;
  const la = a.length;
  const lb = b.length;
  if (la < 3 || lb < 3) return 0; // short words must match exactly
  const short = la <= lb ? a : b;
  const long = la <= lb ? b : a;
  if (short.length >= 4 && long.startsWith(short) && long.length - short.length <= 3) return 0.85; // walk/walking
  const r = 1 - editDistance(a, b) / Math.max(la, lb);
  return r >= 0.7 ? r : 0;
}

/** How informative a word is as evidence of position. */
export function wordWeight(w) {
  if (w.length <= 3 || STOP.has(w)) return 0.35;
  if (w.length >= 7) return 1.2;
  return 1;
}

/**
 * Evidence needed to move `jump` words (new position - current position).
 * Small forward steps are cheap; large jumps need several matched content words.
 */
export function requiredEvidence(jump) {
  if (jump >= 0) return 0.5 + 0.8 * Math.log2(1 + jump / 8);
  return 1.5 + 0.8 * Math.log2(1 + -jump / 8);
}

const GAP_HEARD = -0.15; // heard word not in script (ad-lib / recognizer junk)
const GAP_SCRIPT = -0.2; // script word the speaker skipped
const MISMATCH = -0.4;

/**
 * Align `heard` (normalized words) to script tokens `norms[lo,hi)`.
 * Returns candidate end positions: [{end, score, evidence, matches}] where `end`
 * is the script index just after the last matched word.
 */
export function align(heard, norms, lo, hi) {
  const m = heard.length;
  const n = hi - lo;
  if (m === 0 || n <= 0) return [];
  const W = n + 1;
  const D = new Float32Array((m + 1) * W);
  const E = new Float32Array((m + 1) * W);
  const L = new Int32Array((m + 1) * W).fill(-1);
  const M = new Int32Array((m + 1) * W);

  for (let i = 1; i <= m; i++) {
    const row = i * W;
    const up0 = row - W;
    D[row] = D[up0] + GAP_HEARD;
    for (let j = 1; j <= n; j++) {
      const sw = norms[lo + j - 1];
      const sim = similarity(heard[i - 1], sw);
      const credit = sim > 0 ? sim * wordWeight(sw) : 0;
      let best = D[up0 + j - 1] + (sim > 0 ? credit : MISMATCH);
      let from = 0;
      const up = D[up0 + j] + GAP_HEARD;
      if (up > best) {
        best = up;
        from = 1;
      }
      const left = D[row + j - 1] + GAP_SCRIPT;
      if (left > best) {
        best = left;
        from = 2;
      }
      const o = row + j;
      D[o] = best;
      if (from === 0) {
        const p = up0 + j - 1;
        E[o] = E[p] + credit;
        L[o] = sim > 0 ? lo + j - 1 : L[p];
        M[o] = M[p] + (sim > 0 ? 1 : 0);
      } else {
        const p = from === 1 ? up0 + j : row + j - 1;
        E[o] = E[p];
        L[o] = L[p];
        M[o] = M[p];
      }
    }
  }

  const byEnd = new Map();
  const last = m * W;
  for (let j = 1; j <= n; j++) {
    const l = L[last + j];
    if (l < 0) continue;
    const end = l + 1;
    const prev = byEnd.get(end);
    if (!prev || D[last + j] > prev.score) {
      byEnd.set(end, { end, score: D[last + j], evidence: E[last + j], matches: M[last + j] });
    }
  }
  return [...byEnd.values()];
}

export class Tracker {
  /**
   * @param {string[]} norms normalized script tokens
   * @param {object} opts see defaults below
   */
  constructor(norms = [], opts = {}) {
    this.opts = {
      ahead: 40, // normal look-ahead window (tokens)
      back: 10, // how far behind current position a match may end
      wideAhead: 400, // max look-ahead when the speaker has been lost
      widenPerSec: 40, // look-ahead growth per second without a good match
      widenAfterMs: 1500,
      maxTail: 12, // heard words considered per update
      offScriptMs: 2500,
      holdMs: 2000,
      ...opts,
    };
    this.norms = norms;
    this.pos = 0;
    this.confidence = 0;
    this.lastGood = null;
    this.lastHeard = null;
    this.status = 'idle'; // idle | tracking | holding | off-script
  }

  setScript(norms) {
    this.norms = norms;
    this.pos = Math.min(this.pos, norms.length);
  }

  /** Set position (token index) e.g. after a manual jump. */
  setPos(p, now = Date.now()) {
    this.pos = Math.max(0, Math.min(this.norms.length, p));
    this.lastGood = now;
    this.status = 'holding';
  }

  /**
   * Feed the latest heard words. Returns {moved, pos, confidence, status, jump, evidence}.
   */
  update(heardWords, now = Date.now()) {
    const o = this.opts;
    const tail = heardWords.slice(-o.maxTail);
    if (this.lastGood == null) this.lastGood = now;
    if (!tail.length) return this._result(false, 0, 0, now);
    this.lastHeard = now;

    const sinceGood = now - this.lastGood;
    const widen = Math.max(0, sinceGood - o.widenAfterMs) / 1000;
    const ahead = Math.min(o.wideAhead, Math.round(o.ahead + widen * o.widenPerSec));
    const lo = Math.max(0, this.pos - o.back - tail.length);
    const hi = Math.min(this.norms.length, this.pos + ahead + 1);
    const maxEvidence = tail.reduce((s, w) => s + wordWeight(w), 0);

    let best = null;
    let bestAdj = -Infinity;
    for (const c of align(tail, this.norms, lo, hi)) {
      const jump = c.end - this.pos;
      if (jump > ahead || jump < -o.back) continue;
      if (c.evidence < requiredEvidence(jump)) continue;
      const adj = c.score - 0.003 * Math.abs(jump);
      if (adj > bestAdj) {
        bestAdj = adj;
        best = c;
      }
    }

    if (!best) {
      this.confidence *= 0.85;
      return this._result(false, 0, 0, now);
    }

    const jump = best.end - this.pos;
    this.lastGood = now;
    const ratio = Math.min(1, best.evidence / Math.max(maxEvidence, 1e-6));
    this.confidence = 0.55 * this.confidence + 0.45 * ratio;
    // Ignore tiny backward wobble from interim hypothesis revisions.
    const moved = jump > 0 || jump < -2;
    if (moved) this.pos = best.end;
    return this._result(moved, jump, best.evidence, now);
  }

  /** Call periodically so status/confidence decay during silence or off-script talk. */
  tick(now = Date.now()) {
    return this._result(false, 0, 0, now, true);
  }

  _result(moved, jump, evidence, now, ticking = false) {
    const o = this.opts;
    const sinceGood = this.lastGood == null ? 0 : now - this.lastGood;
    const sinceHeard = this.lastHeard == null ? Infinity : now - this.lastHeard;
    let status;
    if (this.lastGood != null && sinceGood < o.holdMs && !(ticking && sinceHeard > o.holdMs)) status = 'tracking';
    else if (sinceHeard > o.holdMs) status = 'holding'; // silent: hold still
    else if (sinceGood > o.offScriptMs) status = 'off-script'; // talking, but not the script
    else status = 'holding';
    if (ticking && sinceHeard > o.holdMs) this.confidence *= 0.97;
    this.status = status;
    return { moved, pos: this.pos, confidence: this.confidence, status, jump, evidence };
  }
}
