// Saved scripts: one JSON file per script, written atomically, kept outside the project folder
// so replacing or updating the app never touches them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_TEXT = 500_000;

const APP_DIR = 'lxblanc Teleprompter'; // not plain "Teleprompter": another program may use that folder, and so did our first versions
// Folders this app used under its earlier names, newest first, and what each one can hold
const LEGACY_APP_DIRS = [
  ['ScreenCue Prompter', ['scripts', 'folders.json', 'window.json', 'certs', 'welcome-added', 'welcome-done']],
  ['Teleprompter', ['scripts', 'window.json', 'certs']],
];

const appSupport = (name) => {
  const home = os.homedir();
  if (process.platform === 'darwin') return path.join(home, 'Library', 'Application Support', name);
  if (process.platform === 'win32') return path.join(process.env.APPDATA || path.join(home, 'AppData', 'Roaming'), name);
  return null;
};

export function defaultDataDir() {
  if (process.env.TP_DATA_DIR) return process.env.TP_DATA_DIR;
  return appSupport(APP_DIR) || path.join(os.homedir(), '.teleprompter');
}

/**
 * Copy (never move) our files from the folder an earlier version used, once each, and never overwrite anything.
 * Only the newest earlier folder counts: an older one may hold scripts that have since been changed or deleted.
 */
export function migrateLegacyData(dataDir = defaultDataDir(), legacy = process.env.TP_DATA_DIR ? [] : LEGACY_APP_DIRS.map(([name, items]) => [appSupport(name), items])) {
  const [legacyDir, items] = legacy.find(([dir]) => dir && path.resolve(dir) !== path.resolve(dataDir) && fs.existsSync(dir)) || [];
  // Done once, so a script deleted later can never come back from the old folder
  const marker = path.join(dataDir, 'moved-in');
  if (!legacyDir || fs.existsSync(marker)) return [];
  const copied = [];
  let failed = false;
  for (const item of items) {
    const from = path.join(legacyDir, item);
    const to = path.join(dataDir, item);
    try {
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      fs.mkdirSync(dataDir, { recursive: true });
      // Copied under another name first, so a copy that is cut short is never taken for a finished one
      const part = `${to}.part`;
      fs.rmSync(part, { recursive: true, force: true });
      fs.cpSync(from, part, { recursive: true });
      fs.renameSync(part, to);
      copied.push(item);
    } catch {
      failed = true; /* best effort: a failed copy must never stop the server from starting; it is tried again next time */
    }
  }
  if (!failed) try { fs.mkdirSync(dataDir, { recursive: true }); fs.writeFileSync(marker, ''); } catch { /* tried again next time */ }
  return copied;
}

export function cleanName(n) {
  if (typeof n !== 'string') return null;
  const s = n.replace(/\s+/g, ' ').trim();
  return s.length >= 1 && s.length <= 100 ? s : null;
}

const BACKUP_FORMATS = ['teleprompter-scripts', 'screencue-prompter-scripts']; // the second is what backups said before 1.24.0

const countWords = (t) => (t.match(/\S+/g) || []).length;

const MAX_FOLDER_DEPTH = 6;
const MAX_HISTORY = 20; // earlier versions kept per script
const MAX_HISTORY_CHARS = 2_000_000; // and no more than this much text of them
export const MAX_IMPORT_SCRIPTS = 5000;
/**
 * Normalize a folder path like "Sermons/2026". '' is the top level. Each part is a cleaned name; "." and ".."
 * are refused. Folders are only labels stored in the data folder (never directories), so a path can never
 * point anywhere on disk.
 */
export function cleanFolder(p) {
  if (p === undefined || p === null || p === '') return '';
  if (typeof p !== 'string' || p.length > 400) return null;
  const parts = p.split('/').map((x) => x.replace(/\s+/g, ' ').trim()).filter(Boolean);
  if (parts.length > MAX_FOLDER_DEPTH) return null;
  for (const part of parts) if (part.length > 60 || part === '.' || part === '..' || /[\\\u0000-\u001f]/.test(part)) return null;
  return parts.join('/');
}
const parentsOf = (p) => {
  const out = [];
  const parts = p.split('/');
  for (let i = 1; i <= parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out; // "a/b" -> ["a", "a/b"]
};
const isInside = (p, folder) => p === folder || p.startsWith(folder + '/');

/** Keep the newest MAX_HISTORY versions, and no more than MAX_HISTORY_CHARS of text in total. */
function pruneHistory(list) {
  const out = [];
  let chars = 0;
  for (const h of list.slice(0, MAX_HISTORY)) {
    chars += String(h.text || '').length;
    if (out.length && chars > MAX_HISTORY_CHARS) break;
    out.push(h);
  }
  return out;
}

export class ScriptLibrary {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'scripts');
    this.foldersFile = path.join(dataDir, 'folders.json'); // explicit (possibly empty) folders
    fs.mkdirSync(this.dir, { recursive: true });
  }

  _readFolders() {
    try {
      const a = JSON.parse(fs.readFileSync(this.foldersFile, 'utf8'));
      return Array.isArray(a) ? a.map(cleanFolder).filter((x) => x) : [];
    } catch {
      return [];
    }
  }

  _writeFolders(list) {
    const tmp = `${this.foldersFile}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify([...new Set(list)].sort()));
    fs.renameSync(tmp, this.foldersFile);
  }

  _records() {
    const out = [];
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (ID_RE.test(r.id)) out.push(r);
      } catch { /* skip unreadable files */ }
    }
    return out;
  }

  /** Every folder that exists: the explicit ones, and every parent of a folder that holds a script. */
  folders() {
    const set = new Set();
    for (const p of this._readFolders()) for (const q of parentsOf(p)) set.add(q);
    for (const r of this._records()) {
      const f = cleanFolder(r.folder);
      if (f) for (const q of parentsOf(f)) set.add(q);
    }
    return [...set].sort((a, b) => a.localeCompare(b));
  }

  /** Scripts (without their text) and folders, for the popup. */
  library() {
    return { scripts: this.list(), folders: this.folders() };
  }

  createFolder(p) {
    const f = cleanFolder(p);
    if (!f) throw Object.assign(new Error('Give the folder a name (up to 60 characters, up to 6 levels deep).'), { status: 400 });
    if (this.folders().includes(f)) throw Object.assign(new Error('That folder already exists.'), { status: 409 });
    this._writeFolders([...this._readFolders(), f]);
    return f;
  }

  /** Rename or move a folder (and everything in it). `to` must not exist and cannot be inside `from`. */
  renameFolder(from, to) {
    const a = cleanFolder(from);
    const b = cleanFolder(to);
    if (!a || !b) throw Object.assign(new Error('Both folder names are required.'), { status: 400 });
    if (!this.folders().includes(a)) throw Object.assign(new Error('Folder not found.'), { status: 404 });
    if (isInside(b, a)) throw Object.assign(new Error("A folder can't be moved into itself."), { status: 400 });
    if (this.folders().includes(b)) throw Object.assign(new Error('A folder with that name already exists.'), { status: 409 });
    const swap = (x) => (isInside(x, a) ? b + x.slice(a.length) : x);
    this._writeFolders(this._readFolders().map(swap).concat([b]));
    for (const r of this._records()) {
      const f = cleanFolder(r.folder);
      if (f && isInside(f, a)) this._write({ ...r, folder: swap(f) });
    }
    return b;
  }

  /**
   * Delete a folder. Normally only when nothing is in it. With `contents: true` it also permanently deletes every
   * script in it and in its sub-folders (no undo), and returns how many scripts and sub-folders went with it.
   */
  removeFolder(p, { contents = false } = {}) {
    const f = cleanFolder(p);
    if (!f || !this.folders().includes(f)) throw Object.assign(new Error('Folder not found.'), { status: 404 });
    const inside = this._records().filter((r) => { const x = cleanFolder(r.folder); return x && isInside(x, f); });
    const subs = this.folders().filter((x) => x !== f && x.startsWith(f + '/'));
    if ((inside.length || subs.length) && !contents) throw Object.assign(new Error("That folder isn't empty. Move or delete what's inside it first."), { status: 409 });
    const ids = [];
    for (const r of inside) if (this.remove(r.id)) ids.push(r.id);
    this._writeFolders(this._readFolders().filter((x) => !isInside(x, f)));
    return { scripts: ids.length, folders: subs.length, ids };
  }

  _file(id) {
    return ID_RE.test(id) ? path.join(this.dir, `${id}.json`) : null; // ids are validated, so no path tricks
  }

  _write(rec) {
    const file = this._file(rec.id);
    const tmp = `${file}.${process.pid}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(rec));
    fs.renameSync(tmp, file); // atomic: a crash never leaves a half-written script
  }

  list() {
    const out = [];
    for (const f of fs.readdirSync(this.dir)) {
      if (!f.endsWith('.json')) continue;
      try {
        const r = JSON.parse(fs.readFileSync(path.join(this.dir, f), 'utf8'));
        if (ID_RE.test(r.id)) out.push({ id: r.id, name: r.name, updated: r.updated, words: countWords(r.text || ''), folder: cleanFolder(r.folder) || '', linked: !!(r.source && r.source.type === 'gdoc'), syncedAt: r.source?.synced || null, docUrl: r.source && r.source.type === 'gdoc' ? r.source.url || '' : '' });
      } catch { /* skip unreadable files */ }
    }
    return out.sort((a, b) => b.updated - a.updated);
  }

  get(id) {
    const file = this._file(id);
    if (!file || !fs.existsSync(file)) return null;
    try {
      return JSON.parse(fs.readFileSync(file, 'utf8'));
    } catch {
      return null;
    }
  }

  create({ name, text, folder = '' }) {
    const rec = { id: crypto.randomUUID(), name, text, folder: cleanFolder(folder) || '', created: Date.now(), updated: Date.now() };
    this._write(rec);
    return rec;
  }

  update(id, { name, text, folder }) {
    const old = this.get(id);
    if (!old) return null;
    const rec = { ...old, name, text, folder: folder === undefined ? cleanFolder(old.folder) || '' : cleanFolder(folder) || '', updated: Date.now() };
    if (typeof old.text === 'string' && old.text && old.text !== text) rec.history = pruneHistory([{ at: old.updated, name: old.name, text: old.text }, ...(old.history || [])]);
    this._write(rec);
    return rec;
  }

  /** Earlier versions of a script, newest first, without their text (fetch one with historyVersion). */
  history(id) {
    const r = this.get(id);
    if (!r) return null;
    return (r.history || []).map((h, index) => ({ index, at: h.at, name: h.name, words: countWords(h.text || ''), preview: String(h.text || '').replace(/\s+/g, ' ').slice(0, 140) }));
  }

  historyVersion(id, index) {
    const r = this.get(id);
    const h = r && (r.history || [])[index];
    return h ? { index, at: h.at, name: h.name, text: h.text } : null;
  }

  /** Everything, for a backup file: folders, scripts and each script's history. */
  exportAll() {
    return {
      format: 'teleprompter-scripts',
      formatVersion: 1,
      exported: new Date().toISOString(),
      folders: this.folders(),
      scripts: this._records().map((r) => ({ id: r.id, name: r.name, text: r.text, folder: cleanFolder(r.folder) || '', created: r.created, updated: r.updated, history: (r.history || []).slice(0, MAX_HISTORY), ...(r.source ? { source: r.source } : {}) })),
    };
  }

  /**
   * Merge a backup file in. Nothing is ever overwritten: a script that is already here and identical is skipped,
   * one that differs comes in as a separate copy "(imported)". Returns counts.
   */
  importBundle(bundle) {
    if (!bundle || typeof bundle !== 'object' || !BACKUP_FORMATS.includes(bundle.format) || !Array.isArray(bundle.scripts)) {
      throw Object.assign(new Error('That is not a Teleprompter backup file.'), { status: 400 });
    }
    if (bundle.scripts.length > MAX_IMPORT_SCRIPTS) throw Object.assign(new Error(`The backup has more than ${MAX_IMPORT_SCRIPTS} scripts.`), { status: 400 });
    const existing = new Map(this._records().map((r) => [r.id, r]));
    const count = { added: 0, skipped: 0, copies: 0, invalid: 0, folders: 0 };
    const num = (v, fallback) => (Number.isFinite(v) && v > 0 && v < 4e12 ? Math.round(v) : fallback);
    for (const s of bundle.scripts) {
      const name = cleanName(s && s.name);
      if (!name || typeof s.text !== 'string' || s.text.length > MAX_TEXT) { count.invalid++; continue; }
      const folder = cleanFolder(s.folder ?? '');
      if (folder === null) { count.invalid++; continue; }
      const same = ID_RE.test(s.id) ? existing.get(s.id) : null;
      if (same && same.text === s.text && same.name === name && (cleanFolder(same.folder) || '') === folder) { count.skipped++; continue; }
      const history = (Array.isArray(s.history) ? s.history : [])
        .filter((h) => h && typeof h.text === 'string' && h.text.length <= MAX_TEXT)
        .slice(0, MAX_HISTORY)
        .map((h) => ({ at: num(h.at, Date.now()), name: cleanName(h.name) || name, text: h.text }));
      const src = s.source && s.source.type === 'gdoc' && /^[A-Za-z0-9_-]{25,}$/.test(String(s.source.docId || '')) ? { type: 'gdoc', docId: s.source.docId, url: String(s.source.url || '').slice(0, 500), synced: num(s.source.synced, Date.now()), changed: num(s.source.changed, Date.now()), ...(typeof s.source.docHash === 'string' && /^[0-9a-f]{40}$/.test(s.source.docHash) ? { docHash: s.source.docHash } : {}) } : null;
      const clash = same || (ID_RE.test(s.id) && existing.has(s.id));
      const id = ID_RE.test(s.id) && !clash ? s.id : crypto.randomUUID();
      const rec = { id, name: clash ? cleanName(`${name} (imported)`) || name : name, text: s.text, folder, created: num(s.created, Date.now()), updated: num(s.updated, Date.now()), ...(history.length ? { history: pruneHistory(history) } : {}), ...(src && !clash ? { source: src } : {}) };
      this._write(rec);
      existing.set(id, rec);
      clash ? count.copies++ : count.added++;
    }
    const known = new Set(this.folders());
    const add = [];
    for (const f of Array.isArray(bundle.folders) ? bundle.folders : []) {
      const c = cleanFolder(f);
      if (c && !known.has(c)) { add.push(c); count.folders++; }
    }
    if (add.length) this._writeFolders([...this._readFolders(), ...add]);
    return count;
  }

  /** Scripts whose name or text contains `q` (case-insensitive), with a snippet around the match in the text. */
  search(q) {
    const needle = String(q || '').trim().toLowerCase();
    if (needle.length < 2) return [];
    const out = [];
    for (const r of this._records()) {
      const text = String(r.text || '');
      const t = text.toLowerCase();
      const nameHit = String(r.name || '').toLowerCase().includes(needle);
      const i = t.indexOf(needle);
      if (!nameHit && i < 0) continue;
      let snippet = '';
      if (i >= 0) {
        const from = Math.max(0, i - 40);
        snippet = (from > 0 ? '…' : '') + text.slice(from, i + needle.length + 70).replace(/\s+/g, ' ') + (i + needle.length + 70 < text.length ? '…' : '');
      }
      out.push({ id: r.id, name: r.name, folder: cleanFolder(r.folder) || '', updated: r.updated, words: countWords(text), nameHit, snippet });
    }
    return out.sort((a, b) => Number(b.nameHit) - Number(a.nameHit) || b.updated - a.updated);
  }

  /**
   * Bring a script in line with its Google Doc. The doc counts as "changed" only when ITS text differs from the
   * doc text seen at the last sync (docHash), never when the script differs from the doc: edits made here and
   * saved are kept until the doc itself changes. `force` (linking, creating) always takes the doc's text.
   * A changed text goes through update(), so the text it replaces is kept in history.
   * Returns { record, changed }; `changed` means the script's text was replaced.
   */
  applyDocText(id, text, { docId, url, force = false }) {
    const old = this.get(id);
    if (!old) return null;
    if (typeof text !== 'string' || text.length > MAX_TEXT) throw Object.assign(new Error('That document is too large to use as a script.'), { status: 413 });
    const docHash = crypto.createHash('sha1').update(text).digest('hex');
    const prev = old.source && old.source.docId === docId ? old.source : null;
    const now = Date.now();
    const docChanged = !!(force || (prev && prev.docHash && prev.docHash !== docHash)); // no earlier hash (older link): learn it, do not overwrite
    const source = { type: 'gdoc', docId, url: String(url || prev?.url || '').slice(0, 500), docHash, synced: now, changed: docChanged ? now : prev?.changed || now };
    const replace = docChanged && old.text !== text;
    let rec = replace ? this.update(id, { name: old.name, text }) : old;
    rec = { ...rec, source };
    this._write(rec);
    return { record: rec, changed: replace };
  }

  unlinkDoc(id) {
    const old = this.get(id);
    if (!old) return false;
    if (!old.source) return true;
    const { source, ...rest } = old;
    this._write(rest);
    return true;
  }

  /** Rename and/or move a script without touching its text (or its "updated" time). */
  patch(id, { name, folder }) {
    const old = this.get(id);
    if (!old) return null;
    const rec = { ...old };
    if (name !== undefined) rec.name = name;
    if (folder !== undefined) rec.folder = cleanFolder(folder) || '';
    this._write(rec);
    return rec;
  }

  remove(id) {
    const file = this._file(id);
    if (!file || !fs.existsSync(file)) return false;
    fs.unlinkSync(file);
    return true;
  }
}

/**
 * The first time the app runs on a computer, put the starter script ("Welcome", server/welcome.txt) in an empty
 * library. It is an ordinary script: it can be edited or deleted, and it is never added again (a marker file in the
 * data folder remembers that this was done). A library that already has scripts or folders is left alone.
 */
export function seedWelcome(dataDir = defaultDataDir(), file = path.join(path.dirname(fileURLToPath(import.meta.url)), 'welcome.txt')) {
  const marker = path.join(dataDir, 'welcome-added');
  try {
    if (fs.existsSync(marker)) return null;
    const lib = new ScriptLibrary(dataDir);
    let made = null;
    if (!lib.list().length && !lib.folders().length) {
      const text = fs.readFileSync(file, 'utf8').trimEnd();
      if (text) made = lib.create({ name: 'Welcome', text });
    }
    fs.writeFileSync(marker, new Date().toISOString() + '\n');
    return made;
  } catch {
    return null; // never stop the server over the starter script
  }
}
