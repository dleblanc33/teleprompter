// Playback model + smoothing, shared by display, controller preview and tests.
//
// A playback model is what the controller broadcasts:
//   { playing, wpm, pos, t, ease }
// pos = word position at server time t. While playing, position advances at
// wpm/60 words per second. `ease` is the time constant (ms) the display uses to
// glide toward the model; 0 means snap.

export const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

export const DEFAULT_EASE_MS = 300;

/** Ideal position of the model at server time `now` (ms). */
export function posAt(m, now, total = Infinity) {
  if (!m) return 0;
  let p = m.pos;
  if (m.playing) p += ((m.wpm / 60) * (now - m.t)) / 1000;
  return clamp(p, 0, total);
}

/**
 * Advance the displayed position one frame toward the model.
 * Velocity feed-forward + exponential error decay: no steady-state lag while
 * playing, and corrections (syncs, jumps, voice targets) glide instead of snapping.
 */
export function follow(cur, m, now, dtSec, total = Infinity) {
  const target = posAt(m, now, total);
  const ease = m.ease ?? DEFAULT_EASE_MS;
  if (cur == null || ease <= 0) return target;
  const dt = clamp(dtSec, 0, 0.1);
  const vel = m.playing ? m.wpm / 60 : 0;
  const pred = cur + vel * dt;
  const err = target - pred;
  const k = 1 - Math.exp(-(dt * 1000) / ease);
  return clamp(pred + err * k, 0, total);
}

/**
 * Estimates server-clock offset from ping/pong samples. Uses the lowest-RTT
 * recent sample (least queueing noise). serverNow = clientNow + offset.
 */
export class ClockSync {
  constructor(keep = 8) {
    this.keep = keep;
    this.samples = [];
    this.offset = 0;
    this.rtt = null;
  }
  /** clientSent / clientRecv: client clock ms; serverTime: server clock ms. */
  addSample(clientSent, serverTime, clientRecv) {
    const rtt = clientRecv - clientSent;
    if (!(rtt >= 0)) return;
    this.samples.push({ rtt, offset: serverTime + rtt / 2 - clientRecv });
    if (this.samples.length > this.keep) this.samples.shift();
    const best = this.samples.reduce((a, b) => (b.rtt < a.rtt ? b : a));
    this.offset = best.offset;
    this.rtt = best.rtt;
  }
  get ready() {
    return this.samples.length > 0;
  }
  now(clientNow = Date.now()) {
    return clientNow + this.offset;
  }
}
