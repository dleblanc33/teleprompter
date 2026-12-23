// Just enough of Node for server/library.js to run in a browser. Its "disk" is a Map that browser-library.js fills from,
// and writes back to, the browser's database. Only the names library.js uses are here.
export const disk = new Map(); // path -> text
export const changed = new Set(); // paths written or removed since the last save

const missing = (p) => Object.assign(new Error(`No such file: ${p}`), { code: 'ENOENT' });
const fs = {
  existsSync: (p) => disk.has(p),
  mkdirSync() {},
  readFileSync(p) { if (!disk.has(p)) throw missing(p); return disk.get(p); },
  writeFileSync(p, text) { disk.set(p, String(text)); changed.add(p); },
  renameSync(a, b) {
    if (!disk.has(a)) throw missing(a);
    disk.set(b, disk.get(a));
    disk.delete(a);
    changed.delete(a); // a temporary file: never reaches the database
    changed.add(b);
  },
  unlinkSync(p) { if (!disk.delete(p)) throw missing(p); changed.add(p); },
  readdirSync(dir) { return [...disk.keys()].filter((p) => p.startsWith(`${dir}/`)).map((p) => p.slice(dir.length + 1)); },
};
const path = { join: (...a) => a.join('/'), resolve: (p) => p, dirname: (p) => p.slice(0, p.lastIndexOf('/')) };
const crypto = { randomUUID: () => globalThis.crypto.randomUUID() };
const os = { homedir: () => '' };
export const fileURLToPath = (u) => String(u);
globalThis.process ??= { pid: 0, env: {}, platform: 'browser' };
export { fs, path, crypto, os };
