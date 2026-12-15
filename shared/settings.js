export const DEFAULT_SETTINGS = Object.freeze({
  fontSize: 64, // px at the display's own viewport size
  lineHeight: 1.4,
  margin: 8, // % of width on each side
  readLine: 0.38, // reading position as a fraction of viewport height
  mirror: false,
  flip: false,
  marker: false,
});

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
  for (const k of ['mirror', 'flip', 'marker']) if (k in s) out[k] = !!s[k];
  return out;
}
