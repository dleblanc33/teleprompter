// Defaults tuned for an iPad (landscape) lying face-up on a tablet-tray beam-splitter
// teleprompter: horizontally mirrored, large type, a narrower text column, and the
// reading line in the upper third so the eyes stay close to the camera lens.
export const DEFAULT_SETTINGS = Object.freeze({
  fontSize: 72, // px at the display's own viewport size
  lineHeight: 1.35,
  margin: 10, // % of width on each side
  readLine: 0.3, // reading position as a fraction of viewport height
  mirror: true,
  flip: false,
  marker: false,
  touch: true, // the display lets you drag the text with a finger
});
export const DEFAULT_WPM = 130; // a comfortable presenting pace

const LIMITS = {
  fontSize: [16, 240],
  lineHeight: [1, 3],
  margin: [0, 40],
  readLine: [0.1, 0.9],
};

const num = (v, [lo, hi], fallback) => {
  const n = Number(v);
  return Number.isFinite(n) ? Math.min(hi, Math.max(lo, n)) : fallback;
};

/** Validate/clamp a (possibly partial) settings object; unknown keys dropped. */
export function sanitizeSettings(input, base = DEFAULT_SETTINGS) {
  const s = input && typeof input === 'object' ? input : {};
  const out = { ...base };
  for (const k of Object.keys(LIMITS)) if (k in s) out[k] = num(s[k], LIMITS[k], base[k]);
  for (const k of ['mirror', 'flip', 'marker', 'touch']) if (k in s) out[k] = !!s[k];
  return out;
}
