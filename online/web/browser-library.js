// Saved scripts, kept in this browser. The Mac app keeps them in files and answers /api/... addresses; here the same library
// code (server/library.js) runs in the page, and this file answers those addresses from the browser's own database.
import { ScriptLibrary, cleanName, cleanFolder, MAX_TEXT } from '../../server/library.js';
import { disk, changed } from './node-shim.js';

const DB = 'teleprompter';
const open = () => new Promise((ok, no) => {
  const r = indexedDB.open(DB, 1);
  r.onupgradeneeded = () => r.result.createObjectStore('files');
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
let db = null;

async function load() {
  db ??= await open();
  db.onclose = () => { db = null; };
  const t = db.transaction('files').objectStore('files');
  const all = (req) => new Promise((ok, no) => { req.onsuccess = () => ok(req.result); req.onerror = () => no(req.error); });
  const [keys, values] = await Promise.all([all(t.getAllKeys()), all(t.getAll())]);
  disk.clear();
  changed.clear();
  keys.forEach((k, i) => disk.set(k, values[i]));
}
async function store() {
  if (!changed.size) return;
  const t = db.transaction('files', 'readwrite');
  const files = t.objectStore('files');
  for (const p of changed) disk.has(p) ? files.put(disk.get(p), p) : files.delete(p);
  await new Promise((ok, no) => { t.oncomplete = ok; t.onerror = t.onabort = () => no(t.error); });
}

const fail = (status, message) => { throw Object.assign(new Error(message), { status }); };
const found = (r, message = 'Script not found.') => r || fail(404, message);
function checked(b, { partial = false } = {}) {
  const name = partial && b.name === undefined ? undefined : cleanName(b.name);
  const folder = b.folder === undefined ? undefined : cleanFolder(b.folder);
  if (partial ? name === null : !name || typeof b.text !== 'string' || b.text.length > MAX_TEXT) fail(400, 'A name (up to 100 characters) and the script text are required.');
  if (folder === null) fail(400, 'That folder name is not valid.');
  return { name, text: b.text, folder };
}

/** The same addresses, answers and errors as server/index.js. */
function answer(library, method, u, body) {
  const [, , what, id, sub, index] = u.pathname.split('/');
  switch (`${method} ${what}`) {
    case 'GET library': return library.library();
    case 'GET search': return library.search(u.searchParams.get('q'));
    case 'GET export': return library.exportAll();
    case 'POST import': return library.importBundle(body);
    case 'POST folders': return { path: library.createFolder(body.path) };
    case 'PUT folders': return { path: library.renameFolder(body.from, body.to) };
    case 'DELETE folders': return { ok: true, ...library.removeFolder(u.searchParams.get('path'), { contents: u.searchParams.get('contents') === 'DELETE' }) };
    case 'GET scripts':
      if (!id) return library.list();
      if (sub === 'history') return index === undefined ? found(library.history(id)) : found(library.historyVersion(id, Number(index)), 'That version was not found.');
      return found(library.get(id));
    case 'POST scripts': return library.create({ folder: '', ...checked(body) });
    case 'PUT scripts': return found(library.update(id, checked(body)));
    case 'PATCH scripts': { const r = found(library.patch(id, checked(body, { partial: true }))); return { id: r.id, name: r.name, folder: r.folder || '' }; }
    case 'DELETE scripts': return found(library.remove(id)) && { ok: true };
    default: return fail(404, 'That is only in the Mac app.');
  }
}

let asked = false;
async function handle(method, u, body) {
  // One at a time, across every tab of this browser, so two tabs can never overwrite each other's scripts.
  const run = async () => {
    try {
      await load();
    } catch {
      fail(503, 'This browser is not letting the page save scripts (a private window does this). You can still use the script box.');
    }
    const out = answer(new ScriptLibrary('data'), method, u, body);
    try {
      await store();
    } catch {
      fail(507, 'There is no room left in this browser to save that. Export a backup, then delete some scripts.');
    }
    return out;
  };
  const out = navigator.locks ? await navigator.locks.request('teleprompter-scripts', run) : await run();
  if (method !== 'GET' && !asked) {
    asked = true;
    navigator.storage?.persist?.().catch(() => {}); // ask the browser not to clear them when space runs low
  }
  return out;
}

const realFetch = window.fetch.bind(window);
window.fetch = async (input, init = {}) => {
  const address = typeof input === 'string' ? input : input.url;
  if (!address.startsWith('/api/')) return realFetch(input, init);
  const u = new URL(address, location.origin);
  const json = (status, data, headers = {}) => new Response(JSON.stringify(data), { status, headers: { 'Content-Type': 'application/json', ...headers } });
  if (u.pathname === '/api/info') return json(200, { lan: ['online'], online: true, https: 443, canUpdate: false, supervised: false, build: __BUILD__ });
  if (u.pathname === '/api/mac-helper' && (init.method || 'GET') === 'GET') return json(200, { available: false });
  try {
    const method = init.method || 'GET';
    const out = await handle(method, u, init.body ? JSON.parse(init.body) : {});
    const day = new Date().toISOString().slice(0, 10);
    return json(method === 'POST' && /scripts|folders/.test(u.pathname) ? 201 : 200, out, u.pathname === '/api/export' ? { 'Content-Disposition': `attachment; filename="ScreenCue-Prompter-scripts-${day}.json"` } : {});
  } catch (e) {
    return json(e.status || 500, { error: e.message || 'Something went wrong.' });
  }
};
