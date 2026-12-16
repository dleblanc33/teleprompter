import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFile, execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { RoomManager, normalizeRoom } from './rooms.js';
import { ScriptLibrary, cleanName, cleanFolder, defaultDataDir, migrateLegacyData, seedWelcome, MAX_TEXT } from './library.js';
import { parseDocId, fetchDocScript, DocError } from './gdocs.js';
import { MacHelper } from './machelper.js';
import { checkUpdates, checkRelease, applyRelease, installContext, isCheckout, applyUpdate, isLoopback, isLocalControlRequest } from './update.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const PUBLIC = path.join(ROOT, 'public');
const SHARED = path.join(ROOT, 'shared');

/** Version info: package.json version + build.json (written by the packaging script) or git. */
export function versionInfo() {
  const read = (f) => {
    try { return JSON.parse(fs.readFileSync(path.join(ROOT, f), 'utf8')); } catch { return {}; }
  };
  const git = (...args) => execFileSync('git', args, { cwd: ROOT, stdio: ['ignore', 'pipe', 'ignore'] }).toString().trim();
  const build = read('build.json');
  const out = { version: read('package.json').version || '0.0.0', commit: undefined };
  try {
    // Only trust git when this folder is itself the repository root (not a parent repo).
    if (fs.realpathSync(git('rev-parse', '--show-toplevel')) === fs.realpathSync(ROOT)) out.commit = git('describe', '--always', '--dirty');
  } catch { /* not a git checkout */ }
  if (!out.commit) Object.assign(out, { commit: build.commit, built: build.built }); // zip package: stamped at build time
  return out;
}

const TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.png': 'image/png',
  '.svg': 'image/svg+xml',
  '.ico': 'image/x-icon',
};

export function lanAddresses() {
  const out = [];
  for (const list of Object.values(os.networkInterfaces())) {
    for (const i of list || []) if (i.family === 'IPv4' && !i.internal) out.push(i.address);
  }
  return out;
}

function resolveStatic(urlPath) {
  let p;
  try {
    p = decodeURIComponent(urlPath);
  } catch {
    return null;
  }
  if (p === '/' || p === '') return null;
  if (p === '/control' || p === '/control/') p = '/control/index.html';
  if (p === '/display' || p === '/display/') p = '/display/index.html';
  if (p === '/macprompter' || p === '/macprompter/') p = '/macprompter/index.html';
  let base = PUBLIC;
  if (p.startsWith('/shared/')) {
    base = SHARED;
    p = p.slice('/shared'.length);
  }
  const full = path.resolve(base, '.' + p);
  if (full !== base && !full.startsWith(base + path.sep)) return null;
  return full;
}

const BUILD = versionInfo();
const SUPERVISED = process.env.TP_SUPERVISED === '1'; // set by Teleprompter.command, which restarts on exit code 75
let updating = false;

// Git checkouts pull from GitHub. Installed apps (DMG / zip) look at the published releases and,
// when they live in a place they can write to, can install the new version themselves.
async function checkForUpdate() {
  const r = await checkUpdates(ROOT);
  if (r.supported) return r;
  const rel = await checkRelease(BUILD.version);
  const ctx = installContext(ROOT);
  return { ...rel, canInstall: ctx.eligible, installReason: ctx.reason };
}
async function applyAnyUpdate() {
  return (await isCheckout(ROOT)) ? applyUpdate(ROOT) : applyRelease(ROOT, BUILD.version);
}

function readJson(req, limit = 700_000) {
  return new Promise((resolve, reject) => {
    let size = 0;
    let tooBig = false;
    const chunks = [];
    req.on('data', (c) => {
      size += c.length;
      if (size > limit) {
        tooBig = true; // keep draining so the client can finish sending and read our answer
        chunks.length = 0;
      } else if (!tooBig) chunks.push(c);
    });
    req.on('end', () => {
      if (tooBig) return reject(Object.assign(new Error('Script is too large.'), { status: 413 }));
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString() || '{}'));
      } catch {
        reject(Object.assign(new Error('Invalid JSON.'), { status: 400 }));
      }
    });
    req.on('error', reject);
  });
}

export function createApp({ publicUrls = () => ({}), library = null, dataDir = null, gdocFetch = fetchDocScript, macHelper = null } = {}) {
  const gdocLast = new Map(); // script id -> when its Google Doc was last fetched (to stay polite)
  const rooms = new RoomManager();
  const sockets = new WebSocketServer({ noServer: true, maxPayload: 2 * 1024 * 1024 });

  sockets.on('connection', (ws) => {
    ws.isAlive = true;
    ws.on('pong', () => (ws.isAlive = true));
    const client = {
      send(obj) {
        if (ws.readyState === 1) ws.send(JSON.stringify(obj));
      },
    };
    ws.on('message', (data) => {
      let msg;
      try {
        msg = JSON.parse(data.toString());
      } catch {
        return;
      }
      rooms.handle(client, msg);
    });
    ws.on('close', () => rooms.leave(client));
    ws.on('error', () => {});
  });

  const heartbeat = setInterval(() => {
    for (const ws of sockets.clients) {
      if (!ws.isAlive) {
        ws.terminate(); // dead peer (e.g. iPad slept): free the slot so display counts stay honest
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
    rooms.sweep();
  }, 15000);
  heartbeat.unref();

  function onRequest(req, res) {
    const u = new URL(req.url, 'http://x');
    const send = (code, body, type = 'text/plain; charset=utf-8', extra = {}) => {
      res.writeHead(code, { 'Content-Type': type, 'Cache-Control': 'no-cache', ...extra });
      res.end(body);
    };

    if (u.pathname === '/') {
      res.writeHead(302, { Location: '/control' });
      return res.end();
    }
    if (u.pathname === '/health') return send(200, 'teleprompter ok');
    if (u.pathname === '/api/info') {
      Promise.resolve().then(() => {
        const canUpdate = isLoopback(req.socket.remoteAddress); // zip copies get an explanation from the check itself
        send(200, JSON.stringify({ lan: lanAddresses(), build: BUILD, canUpdate, supervised: SUPERVISED, ...publicUrls() }), TYPES['.json']);
      });
      return;
    }
    if (u.pathname === '/api/scripts' || u.pathname.startsWith('/api/scripts/')) {
      const json = (code, obj) => send(code, JSON.stringify(obj), TYPES['.json']);
      if (!isLocalControlRequest(req, ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'])) return json(403, { error: 'Saved scripts are only available on the computer running the server.' });
      if (!library) return json(503, { error: 'Script library unavailable.' });
      const rest = u.pathname.startsWith('/api/scripts/') ? u.pathname.slice('/api/scripts/'.length).split('/') : [''];
      const id = rest[0];
      const isItem = !!id && rest.length === 1;
      (async () => {
        if (id && rest[1] === 'history' && req.method === 'GET') {
          if (rest.length === 2) {
            const h = library.history(id);
            return h ? json(200, h) : json(404, { error: 'Script not found.' });
          }
          const v = library.historyVersion(id, Number(rest[2]));
          return v ? json(200, v) : json(404, { error: 'That version was not found.' });
        }
        if (id && rest.length > 1) return json(404, { error: 'Not found.' });
        if (!isItem && req.method === 'GET') return json(200, library.list());
        if (!isItem && req.method === 'POST') {
          const b = await readJson(req);
          const name = cleanName(b.name);
          if (!name || typeof b.text !== 'string' || b.text.length > MAX_TEXT) return json(400, { error: 'A name (up to 100 characters) and the script text are required.' });
          const folder = cleanFolder(b.folder ?? '');
          if (folder === null) return json(400, { error: 'That folder name is not valid.' });
          return json(201, library.create({ name, text: b.text, folder }));
        }
        if (isItem && req.method === 'GET') {
          const r = library.get(id);
          return r ? json(200, r) : json(404, { error: 'Script not found.' });
        }
        if (isItem && req.method === 'PUT') {
          const b = await readJson(req);
          const name = cleanName(b.name);
          if (!name || typeof b.text !== 'string' || b.text.length > MAX_TEXT) return json(400, { error: 'A name (up to 100 characters) and the script text are required.' });
          const folder = b.folder === undefined ? undefined : cleanFolder(b.folder);
          if (folder === null) return json(400, { error: 'That folder name is not valid.' });
          const r = library.update(id, { name, text: b.text, folder });
          return r ? json(200, r) : json(404, { error: 'Script not found.' });
        }
        if (isItem && req.method === 'PATCH') {
          const b = await readJson(req);
          const name = b.name === undefined ? undefined : cleanName(b.name);
          const folder = b.folder === undefined ? undefined : cleanFolder(b.folder);
          if (name === null || folder === null) return json(400, { error: 'That name or folder is not valid.' });
          const r = library.patch(id, { name, folder });
          return r ? json(200, { id: r.id, name: r.name, folder: r.folder || '' }) : json(404, { error: 'Script not found.' });
        }
        if (isItem && req.method === 'DELETE') return library.remove(id) ? json(200, { ok: true }) : json(404, { error: 'Script not found.' });
        return json(405, { error: 'Method not allowed.' });
      })().catch((e) => json(e.status || 500, { error: e.message || 'Server error.' }));
      return;
    }
    if (u.pathname === '/api/export' || u.pathname === '/api/import' || u.pathname === '/api/search') {
      const json = (code, obj, extra = {}) => send(code, JSON.stringify(obj), TYPES['.json'], extra);
      if (!isLocalControlRequest(req, ['GET', 'POST'])) return json(403, { error: 'Saved scripts are only available on the computer running the server.' });
      if (!library) return json(503, { error: 'Script library unavailable.' });
      (async () => {
        if (u.pathname === '/api/search' && req.method === 'GET') return json(200, library.search(u.searchParams.get('q')));
        if (u.pathname === '/api/export' && req.method === 'GET') {
          const day = new Date().toISOString().slice(0, 10);
          return json(200, library.exportAll(), { 'Content-Disposition': `attachment; filename="ScreenCue-Prompter-scripts-${day}.json"` });
        }
        if (u.pathname === '/api/import' && req.method === 'POST') return json(200, library.importBundle(await readJson(req, 40_000_000)));
        return json(405, { error: 'Method not allowed.' });
      })().catch((e) => json(e.status || 500, { error: e.message || 'Server error.' }));
      return;
    }
    if (u.pathname.startsWith('/api/gdoc/')) {
      // Scripts linked to a Google Doc shared as "Anyone with the link can view". Only the doc's id goes to Google.
      const json = (code, obj) => send(code, JSON.stringify(obj), TYPES['.json']);
      if (!isLocalControlRequest(req, ['POST'])) return json(403, { error: 'Only the controller on this computer can do that.' });
      if (!library) return json(503, { error: 'Script library unavailable.' });
      const action = u.pathname.slice('/api/gdoc/'.length);
      (async () => {
        const b = await readJson(req, 20_000);
        const doc = async (url) => {
          const docId = parseDocId(url);
          if (!docId) throw new DocError('bad-link', 'That is not a Google Docs link. Open the document in Google Docs and copy the address from the browser.');
          return { docId, ...(await gdocFetch(docId)) };
        };
        if (action === 'new') {
          const folder = cleanFolder(b.folder ?? '');
          if (folder === null) return json(400, { error: 'That folder name is not valid.' });
          const d = await doc(b.url);
          const made = library.create({ name: cleanName(d.title) || 'Google Doc', text: '', folder });
          return json(201, { ...library.applyDocText(made.id, d.text, { docId: d.docId, url: b.url, force: true }) });
        }
        if (action === 'link') {
          if (!library.get(b.id)) return json(404, { error: 'Script not found.' });
          const d = await doc(b.url);
          return json(200, library.applyDocText(b.id, d.text, { docId: d.docId, url: b.url, force: true }));
        }
        if (action === 'unlink') return library.unlinkDoc(b.id) ? json(200, { ok: true }) : json(404, { error: 'Script not found.' });
        if (action === 'sync') {
          const rec = library.get(b.id);
          if (!rec) return json(404, { error: 'Script not found.' });
          if (!rec.source || rec.source.type !== 'gdoc') return json(400, { error: 'This script is not linked to a Google Doc.' });
          const last = gdocLast.get(b.id);
          if (last && Date.now() - last < 8000) return json(200, { changed: false, throttled: true, source: rec.source });
          gdocLast.set(b.id, Date.now());
          const d = await gdocFetch(rec.source.docId);
          const r = library.applyDocText(b.id, d.text, { docId: rec.source.docId, url: rec.source.url });
          return json(200, r.changed ? r : { changed: false, source: r.record.source });
        }
        return json(404, { error: 'Not found.' });
      })().catch((e) => {
        const status = e instanceof DocError ? (e.code === 'bad-link' ? 400 : e.code === 'network' ? 502 : 422) : e.status || 500;
        json(status, { error: e.message || 'Server error.', code: e.code });
      });
      return;
    }
    if (u.pathname === '/api/open-mic-settings') {
      // Chrome does not let a web page link to chrome:// pages, so the server (on this Mac) opens it for you.
      const json = (code, obj) => send(code, JSON.stringify(obj), TYPES['.json']);
      if (!isLocalControlRequest(req, ['POST'])) return json(403, { error: 'Only the controller on this computer can do that.' });
      if (process.platform !== 'darwin') return json(501, { error: 'Opening Chrome settings from here is only supported on a Mac.' });
      if (process.env.TP_NO_OPEN === '1') return json(200, { ok: true, skipped: true }); // tests
      execFile('open', ['-a', 'Google Chrome', 'chrome://settings/content/microphone'], (err) => json(err ? 500 : 200, err ? { error: 'Could not open Chrome.' } : { ok: true }));
      return;
    }
    if (u.pathname === '/api/library' || u.pathname === '/api/folders') {
      const json = (code, obj) => send(code, JSON.stringify(obj), TYPES['.json']);
      if (!isLocalControlRequest(req, ['GET', 'POST', 'PUT', 'DELETE'])) return json(403, { error: 'Saved scripts are only available on the computer running the server.' });
      if (!library) return json(503, { error: 'Script library unavailable.' });
      (async () => {
        if (u.pathname === '/api/library') return req.method === 'GET' ? json(200, library.library()) : json(405, { error: 'Method not allowed.' });
        if (req.method === 'POST') return json(201, { path: library.createFolder((await readJson(req, 5000)).path) });
        if (req.method === 'PUT') {
          const b = await readJson(req, 5000);
          return json(200, { path: library.renameFolder(b.from, b.to) });
        }
        if (req.method === 'DELETE') {
          // contents=DELETE: also delete the scripts inside (the app asks the person to type the word first)
          const withContents = u.searchParams.get('contents') === 'DELETE';
          return json(200, { ok: true, ...library.removeFolder(u.searchParams.get('path'), { contents: withContents }) });
        }
        return json(405, { error: 'Method not allowed.' });
      })().catch((e) => json(e.status || 500, { error: e.message || 'Server error.' }));
      return;
    }
    if (u.pathname === '/api/mac-helper') {
      // Solo Mode's native window (top and center, always on top). GET says whether this copy has it;
      // POST {action:'open'|'close', room} opens it on that room's script, or closes it.
      const json = (code, obj) => send(code, JSON.stringify(obj), TYPES['.json']);
      if (!isLocalControlRequest(req, ['GET', 'POST'])) return json(403, { error: 'Only the controller on this computer can do that.' });
      const available = !!macHelper?.available();
      if (req.method === 'GET') return json(200, { available });
      readJson(req, 2000)
        .then((b) => {
          const room = normalizeRoom(b.room);
          if (b.action === 'close') {
            rooms.quitMacs(room || null); // a window left from before a restart closes itself when asked
            macHelper?.close();
            return json(200, { ok: true });
          }
          if (b.action !== 'open') return json(400, { error: 'Unknown action.' });
          if (!available) return json(501, { error: 'The Solo Mode window is not part of this copy of the app.' });
          if (room.length < 4) return json(400, { error: 'Missing room code.' });
          rooms.quitMacs(); // only ever one window
          const port = publicUrls().http ?? req.socket.localPort;
          const ok = macHelper.open(`http://127.0.0.1:${port}/macprompter?room=${room}`);
          return json(ok ? 200 : 500, ok ? { ok: true } : { error: 'Could not open the Solo Mode window.' });
        })
        .catch((e) => json(e.status || 400, { error: e.message }));
      return;
    }
    if (u.pathname === '/api/app-windows') {
      if (!isLocalControlRequest(req, ['GET'])) return send(403, JSON.stringify({ error: 'Local only.' }), TYPES['.json']);
      return send(200, JSON.stringify({ count: rooms.appWindowCount() }), TYPES['.json']);
    }
    if (u.pathname === '/api/app-window') {
      // The Dock app's window reports its size and position so the next launch can restore them.
      if (!isLocalControlRequest(req, ['GET', 'POST']) || !dataDir) return send(403, JSON.stringify({ error: 'Local only.' }), TYPES['.json']);
      if (req.method === 'GET') {
        let bounds = null;
        try { bounds = JSON.parse(fs.readFileSync(path.join(dataDir, 'window.json'), 'utf8')); } catch { /* none saved yet */ }
        return send(200, JSON.stringify({ bounds }), TYPES['.json']);
      }
      readJson(req, 2000)
        .then((b) => {
          const n = (v, lo, hi) => (Number.isFinite(Number(v)) && Number(v) >= lo && Number(v) <= hi ? Math.round(Number(v)) : null);
          const rec = { x: n(b.x, -20000, 20000), y: n(b.y, -20000, 20000), w: n(b.w, 300, 20000), h: n(b.h, 300, 20000) };
          if (Object.values(rec).some((v) => v === null)) return send(400, JSON.stringify({ error: 'Invalid window bounds.' }), TYPES['.json']);
          const file = path.join(dataDir, 'window.json');
          const tmp = `${file}.${process.pid}.tmp`;
          fs.mkdirSync(dataDir, { recursive: true });
          fs.writeFileSync(tmp, JSON.stringify(rec));
          fs.renameSync(tmp, file);
          send(200, JSON.stringify({ ok: true }), TYPES['.json']);
        })
        .catch((e) => send(e.status || 400, JSON.stringify({ error: e.message }), TYPES['.json']));
      return;
    }
    if (u.pathname === '/api/update/check' || u.pathname === '/api/update/apply') {
      if (!isLocalControlRequest(req)) return send(403, JSON.stringify({ error: 'Updates can only be run from the controller on this computer.' }), TYPES['.json']);
      if (updating) return send(409, JSON.stringify({ error: 'An update is already running.' }), TYPES['.json']);
      updating = true;
      // Git checkouts pull from GitHub; DMG and zip copies just look for a newer published release.
      const job = u.pathname.endsWith('check') ? checkForUpdate() : applyAnyUpdate();
      job
        .then((r) => {
          send(200, JSON.stringify(r), TYPES['.json']);
          // Launcher restarts us on exit code 75; under plain `npm start` the user restarts manually.
          if (r.restartNeeded && SUPERVISED) setTimeout(() => process.exit(75), 400);
        })
        .catch((e) => send(500, JSON.stringify({ error: String(e.message || e) }), TYPES['.json']))
        .finally(() => { updating = false; });
      return;
    }
    if (u.pathname === '/manifest.webmanifest') {
      const room = normalizeRoom(u.searchParams.get('room'));
      const start = room ? `/display?room=${room}` : '/display';
      const manifest = {
        name: 'ScreenCue Prompter Display',
        short_name: 'Prompter',
        start_url: start,
        scope: '/',
        display: 'fullscreen',
        background_color: '#000000',
        theme_color: '#000000',
        icons: [
          { src: '/icons/icon-192.png', sizes: '192x192', type: 'image/png' },
          { src: '/icons/icon-512.png', sizes: '512x512', type: 'image/png' },
        ],
      };
      return send(200, JSON.stringify(manifest), TYPES['.webmanifest']);
    }

    const file = resolveStatic(u.pathname);
    if (!file) return send(404, 'Not found');
    fs.stat(file, (err, st) => {
      if (err || !st.isFile()) return send(404, 'Not found');
      const etag = `"${st.size.toString(16)}-${Math.floor(st.mtimeMs).toString(16)}"`;
      if (req.headers['if-none-match'] === etag) {
        res.writeHead(304, { ETag: etag });
        return res.end();
      }
      res.writeHead(200, {
        'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream',
        'Cache-Control': 'no-cache',
        ETag: etag,
      });
      fs.createReadStream(file).pipe(res);
    });
  }

  function onUpgrade(req, socket, head) {
    const u = new URL(req.url, 'http://x');
    if (u.pathname !== '/ws') return socket.destroy();
    // Block cross-site WebSocket hijacking: a browser Origin must match this host.
    const origin = req.headers.origin;
    if (origin) {
      try {
        if (new URL(origin).host !== req.headers.host) return socket.destroy();
      } catch {
        return socket.destroy();
      }
    }
    sockets.handleUpgrade(req, socket, head, (ws) => sockets.emit('connection', ws, req));
  }

  return { rooms, sockets, onRequest, onUpgrade, close: () => clearInterval(heartbeat) };
}

/** Folders searched for cert.pem + key.pem, in order. The data folder is shared by every copy of the app. */
export function certDirs(dataDir = defaultDataDir()) {
  return [process.env.CERT_DIR, path.join(dataDir, 'certs'), path.join(ROOT, 'certs')].filter(Boolean);
}

export function readCerts(dataDir = defaultDataDir()) {
  for (const dir of certDirs(dataDir)) {
    const cert = path.join(dir, 'cert.pem');
    const key = path.join(dir, 'key.pem');
    if (fs.existsSync(cert) && fs.existsSync(key)) {
      return { cert: fs.readFileSync(cert), key: fs.readFileSync(key), dir };
    }
  }
  return null;
}

/** Start HTTP (and HTTPS when certs exist). Resolves with listening info. */
export async function startServers({ port = 3000, httpsPort = 3443, host = '0.0.0.0', dataDir = defaultDataDir(), certs = readCerts(dataDir), gdocFetch, macHelper = null } = {}) {
  const urls = {};
  const app = createApp({ publicUrls: () => urls, library: new ScriptLibrary(dataDir), dataDir, macHelper, ...(gdocFetch ? { gdocFetch } : {}) });
  const servers = [];
  const listen = (srv, p) =>
    new Promise((resolve, reject) => {
      srv.once('error', reject);
      srv.listen(p, host, () => resolve(srv.address().port));
    });

  const httpSrv = http.createServer(app.onRequest);
  httpSrv.on('upgrade', app.onUpgrade);
  servers.push(httpSrv);
  const actualPort = await listen(httpSrv, port);
  urls.http = actualPort;

  let actualHttps = null;
  let certDir = null;
  if (certs) {
    const httpsSrv = https.createServer({ cert: certs.cert, key: certs.key }, app.onRequest);
    httpsSrv.on('upgrade', app.onUpgrade);
    servers.push(httpsSrv);
    actualHttps = await listen(httpsSrv, httpsPort);
    urls.https = actualHttps;
    certDir = certs.dir ?? null;
  }
  return {
    app,
    port: actualPort,
    httpsPort: actualHttps,
    certDir,
    close: async () => {
      app.close();
      macHelper?.close();
      for (const ws of app.sockets.clients) ws.terminate();
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const httpsPort = Number(process.env.HTTPS_PORT) || 3443;
  const host = process.env.HOST || '0.0.0.0';
  migrateLegacyData();
  seedWelcome(); // first run on this computer: a starter script to try everything with
  let s;
  try {
    const macHelper = new MacHelper(ROOT);
    s = await startServers({ port, httpsPort, host, macHelper });
    // Stopping the server (Ctrl+C, quitting the Dock app, closing the terminal) closes the Solo Mode window with it.
    // A restart for an update (exit code 75) leaves the window open: it joins the new server by itself.
    for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) process.once(sig, () => { macHelper.close(); process.exit(0); });
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${err.port ?? port} is already in use by another program.`);
      console.error(`Start on a different port, e.g.:  PORT=3100 npm start\n`);
      process.exit(1);
    }
    throw err;
  }
  const ips = lanAddresses();
  console.log(`\nScreenCue Prompter server running (v${BUILD.version}${BUILD.commit ? ' ' + BUILD.commit : ''})\n`);
  console.log(`  Controller (this computer):  http://localhost:${s.port}/control`);
  for (const ip of ips) {
    if (s.httpsPort) console.log(`  iPad display:                https://${ip}:${s.httpsPort}/display`);
    else console.log(`  iPad display:                http://${ip}:${s.port}/display`);
  }
  if (s.certDir) console.log(`  HTTPS certificate: ${s.certDir}`);
  if (!s.httpsPort) {
    console.log('\n  HTTPS is off (no certificate found). The iPad display works over plain HTTP, but Safari');
    console.log('  only allows the Screen Wake Lock API on HTTPS. Run `npm run cert` to enable it.');
    console.log(`  Looked in: ${certDirs().join('  |  ')}`);
  }
  console.log('');
}
