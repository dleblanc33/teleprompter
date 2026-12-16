// Defaults tuned for an iPad (landscape) lying face-up on a tablet-tray beam-splitter
// teleprompter: horizontally mirrored, large type, narrow side margins, and the
// reading line in the middle of the screen.
export const DEFAULT_SETTINGS = Object.freeze({
  fontSize: 66, // px at the display's own viewport size
  lineHeight: 1.35,
  margin: 2, // % of width on each side
  readLine: 0.5, // reading position as a fraction of viewport height
  mirror: true,
  flip: false,
  marker: false,
  focusDim: false, // dim the script above and below the reading line, to draw the eyes to it
  dimOpacity: 0.5, // how dark that dimming is (0.1 to 0.9)
  touch: true, // the display lets you drag the text with a finger
  touchSpeed: 1, // how far the text moves per unit of finger movement (and how far a flick carries)
});
export const DEFAULT_WPM = 130; // a comfortable presenting pace

const LIMITS = {
  fontSize: [16, 240],
  lineHeight: [1, 3],
  margin: [0, 40],
  readLine: [0.1, 0.9],
  touchSpeed: [0.5, 4],
  dimOpacity: [0.1, 0.9],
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
  for (const k of ['mirror', 'flip', 'marker', 'focusDim', 'touch']) if (k in s) out[k] = !!s[k];
  return out;
}
