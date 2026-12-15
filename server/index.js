import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import { WebSocketServer } from 'ws';
import { RoomManager, normalizeRoom } from './rooms.js';
import { checkUpdates, applyUpdate, isLoopback, isLocalControlRequest } from './update.js';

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

export function createApp({ publicUrls = () => ({}) } = {}) {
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
    if (u.pathname === '/api/update/check' || u.pathname === '/api/update/apply') {
      if (!isLocalControlRequest(req)) return send(403, JSON.stringify({ error: 'Updates can only be run from the controller on this computer.' }), TYPES['.json']);
      if (updating) return send(409, JSON.stringify({ error: 'An update is already running.' }), TYPES['.json']);
      updating = true;
      const job = u.pathname.endsWith('check') ? checkUpdates(ROOT) : applyUpdate(ROOT);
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
        name: 'Teleprompter Display',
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

function readCerts() {
  const dir = process.env.CERT_DIR || path.join(ROOT, 'certs');
  const cert = path.join(dir, 'cert.pem');
  const key = path.join(dir, 'key.pem');
  if (fs.existsSync(cert) && fs.existsSync(key)) {
    return { cert: fs.readFileSync(cert), key: fs.readFileSync(key) };
  }
  return null;
}

/** Start HTTP (and HTTPS when certs exist). Resolves with listening info. */
export async function startServers({ port = 3000, httpsPort = 3443, host = '0.0.0.0', certs = readCerts() } = {}) {
  const urls = {};
  const app = createApp({ publicUrls: () => urls });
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
  if (certs) {
    const httpsSrv = https.createServer(certs, app.onRequest);
    httpsSrv.on('upgrade', app.onUpgrade);
    servers.push(httpsSrv);
    actualHttps = await listen(httpsSrv, httpsPort);
    urls.https = actualHttps;
  }
  return {
    app,
    port: actualPort,
    httpsPort: actualHttps,
    close: async () => {
      app.close();
      for (const ws of app.sockets.clients) ws.terminate();
      await Promise.all(servers.map((s) => new Promise((r) => s.close(r))));
    },
  };
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const port = Number(process.env.PORT) || 3000;
  const httpsPort = Number(process.env.HTTPS_PORT) || 3443;
  const host = process.env.HOST || '0.0.0.0';
  let s;
  try {
    s = await startServers({ port, httpsPort, host });
  } catch (err) {
    if (err.code === 'EADDRINUSE') {
      console.error(`\nPort ${err.port ?? port} is already in use by another program.`);
      console.error(`Start on a different port, e.g.:  PORT=3100 npm start\n`);
      process.exit(1);
    }
    throw err;
  }
  const ips = lanAddresses();
  console.log(`\nTeleprompter server running (v${BUILD.version}${BUILD.commit ? ' ' + BUILD.commit : ''})\n`);
  console.log(`  Controller (this computer):  http://localhost:${s.port}/control`);
  for (const ip of ips) {
    if (s.httpsPort) console.log(`  iPad display:                https://${ip}:${s.httpsPort}/display`);
    else console.log(`  iPad display:                http://${ip}:${s.port}/display`);
  }
  if (!s.httpsPort) {
    console.log('\n  HTTPS is off (no certs/ folder). The iPad display works over plain HTTP, but Safari');
    console.log('  only allows the Screen Wake Lock API on HTTPS. Run `npm run cert` to enable it.');
  }
  console.log('');
}
