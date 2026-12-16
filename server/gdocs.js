// Read a Google Doc that is shared as "Anyone with the link can view", and turn it into script text.
// Only the document's id is sent to Google (a plain GET of its export address); nothing about the user is.
// The doc's text colours become the script's {colour} codes, so a doc coloured by speaker stays coloured.
import https from 'node:https';
import { runsToMarkup, COLORS } from '../shared/script.js';

const MAX_BYTES = 6 * 1024 * 1024;
const GOOGLE_HOST = /(^|\.)(google\.com|googleusercontent\.com)$/i;

export class DocError extends Error {
  constructor(code, message) {
    super(message);
    this.code = code; // 'bad-link' | 'not-shared' | 'not-found' | 'network' | 'empty'
  }
}

/** The document id from a Google Docs link (or a bare id). Anything else is null. */
export function parseDocId(input) {
  const s = String(input || '').trim();
  if (/^[A-Za-z0-9_-]{25,}$/.test(s)) return s;
  let u;
  try {
    u = new URL(s);
  } catch {
    return null;
  }
  if (u.protocol !== 'https:' || u.hostname !== 'docs.google.com') return null;
  const m = /^\/document\/(?:u\/\d+\/)?d\/([A-Za-z0-9_-]{25,})(?:\/|$)/.exec(u.pathname);
  return m ? m[1] : null;
}

export const docUrl = (id) => `https://docs.google.com/document/d/${id}/edit`;

/** GET a Google address (following redirects within Google), returning { status, url, body }. */
export function googleGet(url, { redirects = 5, timeoutMs = 15_000 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try {
      u = new URL(url);
    } catch {
      return reject(new DocError('bad-link', 'That is not a valid address.'));
    }
    if (u.protocol !== 'https:' || !GOOGLE_HOST.test(u.hostname)) return reject(new DocError('network', 'Refusing to follow a link that is not on Google.'));
    const req = https.get(u, { headers: { 'User-Agent': 'Mozilla/5.0 (compatible; ScreenCuePrompter)', Accept: 'text/html,text/plain,*/*' }, timeout: timeoutMs }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new DocError('network', 'Too many redirects.'));
        return resolve(googleGet(new URL(res.headers.location, u).href, { redirects: redirects - 1, timeoutMs }));
      }
      const chunks = [];
      let size = 0;
      res.on('data', (c) => {
        size += c.length;
        if (size > MAX_BYTES) { req.destroy(new DocError('network', 'The document is too large.')); return; }
        chunks.push(c);
      });
      res.on('end', () => resolve({ status: res.statusCode, url: u.href, body: Buffer.concat(chunks).toString('utf8'), headers: res.headers }));
      res.on('error', reject);
    });
    req.on('timeout', () => req.destroy(new DocError('network', 'Google took too long to answer.')));
    req.on('error', (e) => reject(e instanceof DocError ? e : new DocError('network', `Could not reach Google: ${e.message || e}`)));
  });
}

// ---- colours -----------------------------------------------------------------------------------------
const hex = (h) => {
  let s = h.replace('#', '').toLowerCase();
  if (s.length === 3) s = s.split('').map((c) => c + c).join('');
  return [0, 2, 4].map((i) => parseInt(s.slice(i, i + 2), 16));
};
const toHex = ([r, g, b]) => '#' + [r, g, b].map((v) => Math.round(Math.max(0, Math.min(255, v))).toString(16).padStart(2, '0')).join('');

function rgbToHsl([r, g, b]) {
  r /= 255; g /= 255; b /= 255;
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const l = (max + min) / 2;
  if (max === min) return [0, 0, l];
  const d = max - min;
  const s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
  const h = max === r ? (g - b) / d + (g < b ? 6 : 0) : max === g ? (b - r) / d + 2 : (r - g) / d + 4;
  return [h * 60, s, l];
}
function hslToRgb([h, s, l]) {
  if (s === 0) return [l * 255, l * 255, l * 255];
  const q = l < 0.5 ? l * (1 + s) : l + s - l * s;
  const p = 2 * l - q;
  const f = (t) => {
    t = (t + 360) % 360;
    const k = t < 60 ? p + (q - p) * (t / 60) : t < 180 ? q : t < 240 ? p + (q - p) * ((240 - t) / 60) : p;
    return k * 255;
  };
  return [f(h + 120), f(h), f(h - 120)];
}

/**
 * A doc colour as a script colour tag name: null for the default (black, white, greys), a palette name when
 * it is close to one, otherwise a "#rrggbb" code. Dark colours are lightened, since the prompter is black.
 */
export function scriptColor(css) {
  const m = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i.exec(String(css || '').trim());
  if (!m) return null;
  const rgb = hex(m[0]);
  let [h, s, l] = rgbToHsl(rgb);
  if (s < 0.12) return null; // black, white and greys: the normal text colour
  if (l < 0.62) l = 0.62; // readable on a black screen
  // Name it when its hue is close to a palette colour's (a saturated colour keeps its meaning: red stays red).
  let best = null;
  let bestD = Infinity;
  for (const [name, value] of Object.entries(COLORS)) {
    if (name === 'white') continue;
    const ph = rgbToHsl(hex(value))[0];
    const d = Math.min(Math.abs(ph - h), 360 - Math.abs(ph - h));
    if (d < bestD) { bestD = d; best = name; }
  }
  return s > 0.35 && bestD <= 28 ? best : toHex(hslToRgb([h, s, l]));
}

// ---- HTML to script text -------------------------------------------------------------------------------
const ENTITIES = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ', ndash: '–', mdash: '—', hellip: '…', lsquo: '‘', rsquo: '’', ldquo: '“', rdquo: '”' };
const decode = (s) =>
  s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e) => {
    if (e[0] === '#') {
      const n = e[1].toLowerCase() === 'x' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) && n > 0 && n < 0x110000 ? String.fromCodePoint(n) : '';
    }
    return ENTITIES[e.toLowerCase()] ?? m;
  });

/** { title, text } from the HTML that Google Docs exports. Colours become {colour} codes. */
export function htmlToScript(html) {
  const src = String(html || '');
  const title = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(src) || [])[1] || '').trim();
  // class -> colour, from the <style> block
  const classColor = new Map();
  for (const st of src.matchAll(/<style[^>]*>([\s\S]*?)<\/style>/gi)) {
    for (const rule of st[1].matchAll(/\.([A-Za-z0-9_-]+)\s*\{([^}]*)\}/g)) {
      const c = /(?:^|;)\s*color\s*:\s*(#[0-9a-f]{3,6})\b/i.exec(rule[2]);
      if (c) classColor.set(rule[1], scriptColor(c[1]));
    }
  }
  const body = (/<body[^>]*>([\s\S]*)<\/body>/i.exec(src) || [null, src])[1]
    .replace(/<(script|style|head)[\s\S]*?<\/\1>/gi, '')
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<sup[^>]*>\s*<a[^>]*href="#(?:cmnt|ftnt)\d+"[^>]*>[\s\S]*?<\/a>\s*<\/sup>/gi, ''); // the [a] marks beside commented text
  const paragraphs = [];
  let runs = [];
  let skip = false; // comment and footnote text at the bottom of the export
  const stack = [null];
  const colorOf = (cls) => {
    let c;
    for (const k of String(cls || '').split(/\s+/)) if (classColor.has(k)) c = classColor.get(k);
    return c;
  };
  const endParagraph = () => {
    const text = runs.map((r) => r.text).join('');
    if (!skip && text.trim()) paragraphs.push(runs);
    runs = [];
    skip = false;
  };
  for (const m of body.matchAll(/<(\/?)([a-zA-Z][a-zA-Z0-9]*)([^>]*)>|([^<]+)/g)) {
    if (m[4] !== undefined) {
      const t = decode(m[4]).replace(/\r?\n/g, ' ');
      if (t) runs.push({ text: t, color: stack[stack.length - 1] });
      continue;
    }
    const closing = m[1] === '/';
    const tag = m[2].toLowerCase();
    const attrs = m[3] || '';
    if (tag === 'span' || tag === 'a' || tag === 'b' || tag === 'i' || tag === 'u' || tag === 'em' || tag === 'strong') {
      if (!closing) {
        if (tag === 'a' && /href="#(cmnt|ftnt)_ref/i.test(attrs)) skip = true; // the comment list at the bottom
        const c = colorOf((/class="([^"]*)"/i.exec(attrs) || [])[1]);
        stack.push(c === undefined ? stack[stack.length - 1] : c);
      } else if (stack.length > 1) stack.pop();
    } else if (tag === 'br' && !closing) {
      runs.push({ text: '\n', color: null });
    } else if (closing && /^(p|h[1-6]|li|tr|div)$/.test(tag)) {
      endParagraph();
    } else if (closing && tag === 'td') {
      runs.push({ text: ' ', color: null });
    }
  }
  endParagraph();
  const joined = [];
  paragraphs.forEach((p, i) => {
    if (i) joined.push({ text: '\n\n', color: null });
    // trim stray spaces at a paragraph's ends
    const copy = p.map((r) => ({ ...r }));
    copy[0].text = copy[0].text.replace(/^\s+/, '');
    copy[copy.length - 1].text = copy[copy.length - 1].text.replace(/[ \t]+$/, '');
    joined.push(...copy);
  });
  return { title, text: runsToMarkup(joined) };
}

/** Plain-text export to script text (no colours), used when the HTML gives nothing. */
export function plainToScript(txt) {
  return String(txt || '')
    .replace(/^﻿/, '')
    .replace(/\r\n?/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

/** The document's name from a Content-Disposition header (Google names its downloads after the doc), or ''. */
export function titleFromDisposition(header) {
  const h = String(header || '');
  let name = '';
  const star = /filename\*\s*=\s*(?:UTF-8|utf-8)''([^;]+)/.exec(h);
  if (star) {
    try { name = decodeURIComponent(star[1].trim()); } catch { /* fall through */ }
  }
  if (!name) {
    const plain = /filename\s*=\s*"([^"]+)"/.exec(h) || /filename\s*=\s*([^;]+)/.exec(h);
    if (plain) name = plain[1].trim();
  }
  return name.replace(/\.(html?|txt|zip|docx?)$/i, '').trim();
}

/** The document's name from the title of its normal page ("Name - Google Docs"), or ''. */
export function titleFromPage(html) {
  const t = decode((/<title[^>]*>([\s\S]*?)<\/title>/i.exec(String(html || '')) || [])[1] || '').trim();
  const name = t.replace(/\s*[-–]\s*Google Docs\s*$/i, '').trim();
  return /^(Google Docs|Google Drive|Sign in|Google Accounts)$/i.test(name) ? '' : name; // a generic page, not this doc's name
}

/** Fetch a doc and convert it. `get` is injectable for tests. Throws DocError with a friendly message. */
export async function fetchDocScript(docId, { get = googleGet } = {}) {
  const ask = async (format) => {
    const r = await get(`https://docs.google.com/document/d/${docId}/export?format=${format}`);
    const host = new URL(r.url).hostname;
    if (host === 'accounts.google.com' || r.status === 401 || r.status === 403) {
      throw new DocError('not-shared', "Google would not show that document without signing in. In Google Docs, choose Share, then under General access pick “Anyone with the link” (Viewer).");
    }
    if (r.status === 404) throw new DocError('not-found', 'Google could not find that document. Check the link.');
    if (r.status !== 200) throw new DocError('network', `Google answered with an error (HTTP ${r.status}).`);
    if (/<title>\s*(Sign in|Google Accounts)/i.test(r.body)) throw new DocError('not-shared', "That document isn't shared with “Anyone with the link”.");
    return r;
  };
  let title = '';
  let text = '';
  try {
    const r = await ask('html');
    const out = htmlToScript(r.body);
    text = out.text;
    title = out.title || titleFromDisposition(r.headers && r.headers['content-disposition']);
  } catch (e) {
    if (e instanceof DocError && (e.code === 'not-shared' || e.code === 'not-found')) throw e;
    /* fall through to the plain-text export */
  }
  if (!text.trim()) {
    const r = await ask('txt');
    text = plainToScript(r.body);
    title = title || titleFromDisposition(r.headers && r.headers['content-disposition']);
  }
  if (!text.trim()) throw new DocError('empty', 'That document is empty.');
  if (!title) {
    // last resort: the doc's own page carries its name in its title
    try {
      const page = await get(`https://docs.google.com/document/d/${docId}/edit`);
      if (page.status === 200) title = titleFromPage(page.body);
    } catch { /* keep the default name */ }
  }
  return { title: title || 'Google Doc', text };
}
