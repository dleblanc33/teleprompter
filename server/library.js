// Saved scripts: one JSON file per script, written atomically, kept outside the project folder
// so replacing or updating the app never touches them.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_TEXT = 500_000;

const APP_DIR = 'ScreenCue Prompter';
const LEGACY_APP_DIR = 'Teleprompter'; // the folder this app used before it was renamed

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
 * The app used to keep its data in "Teleprompter". Copy (never move: another program may use that
 * folder) the files that are ours into the new folder, once each, and never overwrite anything.
 */
export function migrateLegacyData(dataDir = defaultDataDir(), legacyDir = process.env.TP_DATA_DIR ? null : appSupport(LEGACY_APP_DIR)) {
  if (!legacyDir || path.resolve(legacyDir) === path.resolve(dataDir) || !fs.existsSync(legacyDir)) return [];
  const copied = [];
  for (const item of ['scripts', 'window.json', 'certs']) {
    const from = path.join(legacyDir, item);
    const to = path.join(dataDir, item);
    try {
      if (!fs.existsSync(from) || fs.existsSync(to)) continue;
      fs.mkdirSync(dataDir, { recursive: true });
      fs.cpSync(from, to, { recursive: true, errorOnExist: true, force: false });
      copied.push(item);
    } catch {
      /* best effort: a failed copy must never stop the server from starting */
    }
  }
  return copied;
}

export function cleanName(n) {
  if (typeof n !== 'string') return null;
  const s = n.replace(/\s+/g, ' ').trim();
  return s.length >= 1 && s.length <= 100 ? s : null;
}

const countWords = (t) => (t.match(/\S+/g) || []).length;

const MAX_FOLDER_DEPTH = 6;
/**
 * Normalise a folder path like "Sermons/2026". '' is the top level. Each part is a cleaned name; "." and ".."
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

  /** Delete a folder only when nothing is in it. */
  removeFolder(p) {
    const f = cleanFolder(p);
    if (!f || !this.folders().includes(f)) throw Object.assign(new Error('Folder not found.'), { status: 404 });
    const used = this._records().some((r) => { const x = cleanFolder(r.folder); return x && isInside(x, f); });
    const sub = this.folders().some((x) => x !== f && x.startsWith(f + '/'));
    if (used || sub) throw Object.assign(new Error("That folder isn't empty. Move or delete what's inside it first."), { status: 409 });
    this._writeFolders(this._readFolders().filter((x) => x !== f));
    return true;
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
        if (ID_RE.test(r.id)) out.push({ id: r.id, name: r.name, updated: r.updated, words: countWords(r.text || ''), folder: cleanFolder(r.folder) || '' });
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
    this._write(rec);
    return rec;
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
