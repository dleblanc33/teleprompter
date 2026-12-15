// Turns "the recognizer says the speaker is at word X" into display motion that keeps up.
//
// The recognizer reports a position some hundreds of milliseconds after the words were spoken,
// and only in bursts. So instead of easing toward the reported word (which always lags), we:
//   1. aim a few words AHEAD of the reported word (about half a line of reading-line offset
//      plus however far the speaker has moved during the recognizer's delay), and
//   2. keep scrolling at the speaker's measured pace between reports, then hold still if the
//      reports stop (the speaker paused).

const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export class VoiceMotion {
  constructor({ baseWpm = 140, minLead = 3, maxExtra = 4, latencySec = 0.7, holdMs = 1000 } = {}) {
    this.baseWpm = baseWpm;
    this.minLead = minLead;
    this.maxExtra = maxExtra;
    this.latencySec = latencySec;
    this.holdMs = holdMs;
    this.reset();
  }

  reset() {
    this.last = null; // {pos, t} of the last reported position
    this.rate = null; // words per second, smoothed
  }

  /** wordPos: reported speaker position (words). Returns what to send: {pos, wpm}. */
  onMove(wordPos, now) {
    if (this.last) {
      const dt = (now - this.last.t) / 1000;
      const d = wordPos - this.last.pos;
      if (dt >= 0.15 && dt <= 2.5 && d > 0 && d <= 15) {
        const inst = d / dt;
        this.rate = this.rate == null ? inst : 0.6 * this.rate + 0.4 * inst;
      }
    }
    this.last = { pos: wordPos, t: now };
    const rate = clamp(this.rate ?? this.baseWpm / 60, 0.8, 5);
    const lead = this.minLead + Math.min(this.maxExtra, rate * this.latencySec);
    return { pos: wordPos + lead, wpm: Math.round(rate * 60) };
  }

  /** True when reports have stopped, i.e. time to stop scrolling and hold. */
  isStale(now) {
    return this.last != null && now - this.last.t > this.holdMs;
  }
}
