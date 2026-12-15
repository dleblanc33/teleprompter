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

export class ScriptLibrary {
  constructor(dataDir) {
    this.dir = path.join(dataDir, 'scripts');
    fs.mkdirSync(this.dir, { recursive: true });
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
        if (ID_RE.test(r.id)) out.push({ id: r.id, name: r.name, updated: r.updated, words: countWords(r.text || '') });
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

  create({ name, text }) {
    const rec = { id: crypto.randomUUID(), name, text, created: Date.now(), updated: Date.now() };
    this._write(rec);
    return rec;
  }

  update(id, { name, text }) {
    const old = this.get(id);
    if (!old) return null;
    const rec = { ...old, name, text, updated: Date.now() };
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
