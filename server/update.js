// Update-from-git support. Only works when the app runs from a git checkout
// (the zipped package has no .git and reports "unsupported").
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawn } from 'node:child_process';
import http from 'node:http';
import https from 'node:https';
import { pipeline } from 'node:stream/promises';

const run = promisify(execFile);
const msg = (e) => String(e.stderr || e.stdout || e.message || e).trim().split('\n').slice(-3).join(' ');

const git = (root, args) =>
  run('git', args, {
    cwd: root,
    timeout: 60_000,
    maxBuffer: 1 << 20,
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, // fail instead of hanging on a credentials prompt
  });

export async function isCheckout(root) {
  try {
    const top = (await git(root, ['rev-parse', '--show-toplevel'])).stdout.trim();
    return fs.realpathSync(top) === fs.realpathSync(root);
  } catch {
    return false;
  }
}

/** Fetch and compare with the upstream branch. Never changes the working tree. */
export async function checkUpdates(root) {
  if (!(await isCheckout(root))) return { supported: false };
  const branch = (await git(root, ['rev-parse', '--abbrev-ref', 'HEAD'])).stdout.trim();
  try {
    await git(root, ['rev-parse', '--abbrev-ref', '@{u}']);
  } catch {
    return { supported: true, branch, error: `Branch "${branch}" has no upstream on GitHub to update from.` };
  }
  try {
    await git(root, ['fetch', '--quiet']);
  } catch (e) {
    return { supported: true, branch, error: `Could not reach GitHub: ${msg(e)}` };
  }
  const [ahead, behind] = (await git(root, ['rev-list', '--left-right', '--count', 'HEAD...@{u}'])).stdout
    .trim()
    .split(/\s+/)
    .map(Number);
  const dirty = (await git(root, ['status', '--porcelain', '--untracked-files=no'])).stdout.trim() !== '';
  const summary = behind
    ? (await git(root, ['log', '--format=%s', '-n', '5', 'HEAD..@{u}'])).stdout.trim().split('\n')
    : [];
  return { supported: true, branch, ahead, behind, dirty, summary };
}

export const RELEASES_URL = 'https://api.github.com/repos/dleblanc33/teleprompter/releases/latest';
const ASSET_PREFIX = 'https://github.com/dleblanc33/teleprompter/releases/download/';
const MAX_DOWNLOAD = 300 * 1024 * 1024;

/** Where releases come from. TP_RELEASES_URL (for testing against a local server) swaps both the API and the allowed download origin. */
export function releaseConfig(env = process.env) {
  if (env.TP_RELEASES_URL) return { api: env.TP_RELEASES_URL, assetPrefix: new URL(env.TP_RELEASES_URL).origin + '/' };
  return { api: RELEASES_URL, assetPrefix: ASSET_PREFIX };
}

/** Is version `a` newer than `b`? Plain x.y.z comparison (a leading "v" is ignored). */
export function isNewerVersion(a, b) {
  const p = (v) => String(v).replace(/^v/i, '').split('-')[0].split('.').map((n) => parseInt(n, 10) || 0);
  const [x, y] = [p(a), p(b)];
  for (let i = 0; i < 3; i++) {
    if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) > (y[i] || 0);
  }
  return false;
}

/**
 * For copies that are not git checkouts (the DMG and zip): look at the public GitHub releases page.
 * Nothing about this computer or the user is sent; it is an anonymous read of public data.
 */
export async function checkRelease(current, { fetchImpl = fetch, config = releaseConfig() } = {}) {
  let rel;
  try {
    const res = await fetchImpl(config.api, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'teleprompter-update-check' }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return { supported: true, source: 'release', current, latest: current, newer: false };
    if ((res.status === 403 || res.status === 429) && res.headers?.get?.('x-ratelimit-remaining') === '0') {
      // GitHub allows 60 anonymous checks an hour per network address (shared by everyone on that Wi-Fi).
      const at = Number(res.headers.get('x-ratelimit-reset')) * 1000;
      const when = at ? ` Try again after ${new Date(at).toLocaleTimeString([], { hour: 'numeric', minute: '2-digit' })}.` : ' Try again in a while.';
      return { supported: true, source: 'release', current, error: `GitHub is limiting update checks from this network for now.${when}` };
    }
    if (!res.ok) return { supported: true, source: 'release', current, error: `Could not reach GitHub (HTTP ${res.status}).` };
    rel = await res.json();
  } catch (e) {
    return { supported: true, source: 'release', current, error: `Could not reach GitHub: ${e.message || e}` };
  }
  const latest = String(rel.tag_name || '').replace(/^v/i, '');
  if (!latest) return { supported: true, source: 'release', current, error: 'GitHub did not report a version.' };
  // A release carries the versioned installer plus a fixed-name copy (for the always-latest link); use the versioned one.
  const dmgs = (rel.assets || []).filter((a) => /\.dmg$/i.test(a.name || '') && typeof a.browser_download_url === 'string' && a.browser_download_url.startsWith(config.assetPrefix));
  const dmg = dmgs.find((a) => /-\d+\.\d+\.\d+-/.test(a.name)) || dmgs[0];
  const page = typeof rel.html_url === 'string' && rel.html_url.startsWith('https://github.com/') ? rel.html_url : null;
  const digest = /^sha256:([0-9a-f]{64})$/i.exec(dmg?.digest || '')?.[1]?.toLowerCase() || null;
  return {
    supported: true,
    source: 'release',
    current,
    latest,
    newer: isNewerVersion(latest, current),
    url: dmg?.browser_download_url || page,
    assetUrl: dmg?.browser_download_url || null,
    digest,
    notes: String(rel.name || '').slice(0, 200),
  };
}

/** Can this running copy replace itself? Only an installed .app whose folder this user can write to. */
export function installContext(root, platform = process.platform) {
  if (platform !== 'darwin') return { eligible: false, reason: 'Automatic install is only available on macOS.' };
  const m = /^(.*\.app)\/Contents\/Resources\/teleprompter$/.exec(root);
  if (!m) return { eligible: false, reason: 'This copy is not an installed app.' };
  const appPath = m[1];
  try {
    fs.accessSync(path.dirname(appPath), fs.constants.W_OK);
  } catch {
    return { eligible: false, reason: `macOS does not let this app replace itself in ${path.dirname(appPath)}.` };
  }
  return { eligible: true, appPath };
}

/**
 * GET a URL with Node's own http(s) client (not fetch: its stream handling can crash the process when the
 * server closes a paused download). Follows redirects, which GitHub uses for release assets. Plain http is
 * only allowed for the origin named by TP_RELEASES_URL (testing).
 */
export function httpGet(url, { allowHttpOrigin = null, redirects = 5 } = {}) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const secure = u.protocol === 'https:';
    if (!secure && !(allowHttpOrigin && u.origin === allowHttpOrigin)) return reject(new Error('Refusing a download that is not over https.'));
    const req = (secure ? https : http).get(u, { headers: { 'User-Agent': 'teleprompter-update' }, timeout: 30_000 }, (res) => {
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        res.resume();
        if (redirects <= 0) return reject(new Error('Too many redirects.'));
        return resolve(httpGet(new URL(res.headers.location, u).href, { allowHttpOrigin, redirects: redirects - 1 }));
      }
      resolve({ status: res.statusCode, stream: res });
    });
    req.on('timeout', () => req.destroy(new Error('The download timed out.')));
    req.on('error', reject);
  });
}

/** Stream a URL to a file and keep it only if its SHA-256 matches. `get` returns { status, stream }. */
export async function downloadVerified(url, dest, digest, get = httpGet) {
  const res = await get(url);
  if (res.status !== 200) {
    res.stream?.resume?.();
    throw new Error(`The download failed (HTTP ${res.status}).`);
  }
  const hash = crypto.createHash('sha256');
  let bytes = 0;
  res.stream.on('data', (c) => {
    hash.update(c);
    bytes += c.length;
    if (bytes > MAX_DOWNLOAD) res.stream.destroy(new Error('The download is larger than expected, so it was stopped.'));
  });
  try {
    await pipeline(res.stream, fs.createWriteStream(dest));
  } catch (e) {
    fs.rmSync(dest, { force: true });
    throw e;
  }
  if (hash.digest('hex') !== digest) {
    fs.rmSync(dest, { force: true });
    throw new Error("The download does not match GitHub's checksum, so it was thrown away.");
  }
}

const HELPER = `#!/bin/bash
# Replaces the installed app with the staged update after the app has quit, then reopens it.
APP="$1"; NEW="$2"; WORK="$3"; STAGE="$4"
LOG="$HOME/Library/Logs/ScreenCue-Prompter-update.log"
exec >>"$LOG" 2>&1
echo "--- update $(date)"
sleep 1
osascript -e "tell application \\"$APP\\" to quit" || true
for i in $(seq 1 40); do pgrep -f "$APP/Contents/MacOS/applet" >/dev/null || break; sleep 0.5; done
pkill -f "$APP/Contents/MacOS/applet" 2>/dev/null && sleep 1
# the app stops its own server when it quits normally; make sure no old server is left holding the port
bash "$APP/Contents/Resources/teleprompter/scripts/app-stop.sh" 2>/dev/null
OLD="$APP.old-$$"
if mv "$APP" "$OLD" && mv "$NEW" "$APP"; then
  echo "swapped"; rm -rf "$OLD"
else
  echo "swap failed, restoring"; [ -e "$OLD" ] && [ ! -e "$APP" ] && mv "$OLD" "$APP"
fi
rm -rf "$WORK" "$STAGE"
open "$APP"
`;

/**
 * Download the newest release, check it, stage it next to the installed app, then hand over to a
 * small detached script that quits the app, swaps it in and reopens it. Never trusts a URL from the page.
 */
export async function applyRelease(root, current, { fetchImpl = fetch, config = releaseConfig(), spawnImpl = spawn, ctx = installContext(root), get } = {}) {
  if (!ctx.eligible) return { ok: false, error: ctx.reason };
  const info = await checkRelease(current, { fetchImpl, config });
  if (info.error) return { ok: false, error: info.error };
  if (!info.newer) return { ok: true, changed: false };
  if (!info.assetUrl) return { ok: false, error: 'The new version has no installer attached yet.' };
  if (!info.digest) return { ok: false, error: "GitHub did not provide a checksum for the installer, so it can't be verified. Download it from the release page instead." };

  const appPath = ctx.appPath;
  const work = fs.mkdtempSync(path.join(os.tmpdir(), 'tp-update-'));
  const stage = path.join(path.dirname(appPath), `.screencue-update-${process.pid}`);
  const mount = path.join(work, 'mnt');
  let mounted = false;
  try {
    const dmg = path.join(work, 'update.dmg');
    await downloadVerified(info.assetUrl, dmg, info.digest, get || ((u) => httpGet(u, { allowHttpOrigin: config.assetPrefix.startsWith('http:') ? config.assetPrefix.slice(0, -1) : null })));
    fs.mkdirSync(mount);
    await run('hdiutil', ['attach', dmg, '-nobrowse', '-readonly', '-noautoopen', '-mountpoint', mount], { timeout: 120_000 });
    mounted = true;
    const found = fs.readdirSync(mount).filter((n) => n.endsWith('.app'));
    if (found.length !== 1) throw new Error('The installer did not contain exactly one app.');
    fs.mkdirSync(stage);
    const staged = path.join(stage, 'new.app');
    await run('ditto', [path.join(mount, found[0]), staged], { timeout: 120_000 });
    await run('hdiutil', ['detach', mount, '-force'], { timeout: 60_000 }).catch(() => {});
    mounted = false;
    await run('codesign', ['--verify', '--deep', '--strict', staged], { timeout: 60_000 });
    const pkg = JSON.parse(fs.readFileSync(path.join(staged, 'Contents', 'Resources', 'teleprompter', 'package.json'), 'utf8'));
    if (pkg.version !== info.latest) throw new Error(`The installer holds version ${pkg.version}, not ${info.latest}.`);
    const script = path.join(work, 'apply.sh');
    fs.writeFileSync(script, HELPER, { mode: 0o755 });
    // detached: it must outlive this server, which stops when the app quits
    spawnImpl('bash', [script, appPath, staged, work, stage], { detached: true, stdio: 'ignore' }).unref();
    return { ok: true, changed: true, restarting: true, version: info.latest };
  } catch (e) {
    if (mounted) await run('hdiutil', ['detach', mount, '-force']).catch(() => {});
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(work, { recursive: true, force: true });
    return { ok: false, error: `The update could not be installed: ${msg(e)}` };
  }
}

/** Did the runtime `dependencies` in package.json change between two commits? (A version bump alone does not count.) */
export async function dependenciesChanged(root, before, after) {
  const deps = async (rev) => {
    try {
      const pkg = JSON.parse((await git(root, ['show', `${rev}:package.json`])).stdout);
      return JSON.stringify(Object.entries(pkg.dependencies || {}).sort());
    } catch {
      return null;
    }
  };
  const [a, b] = await Promise.all([deps(before), deps(after)]);
  return a !== b;
}

/** Files whose change means the compiled Dock app is out of date. */
export function needsAppRebuild(files) {
  return files.some((f) => ['scripts/Teleprompter.applescript', 'scripts/build-app.sh', 'scripts/build-helper.sh', 'native/MacPrompter.swift', 'public/icons/app-icon-1024.png'].includes(f));
}

/** npm lives next to node in a normal install, but a Dock app starts us with a minimal PATH. */
export function findNpm() {
  const bin = path.dirname(process.execPath);
  for (const c of [path.join(bin, 'npm'), '/opt/homebrew/bin/npm', '/usr/local/bin/npm']) {
    if (fs.existsSync(c)) return c;
  }
  return 'npm';
}

/** Fast-forward pull; reinstall dependencies only if they changed. */
export async function applyUpdate(root) {
  if (!(await isCheckout(root))) return { ok: false, error: 'Not a git checkout.' };
  const before = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  try {
    await git(root, ['pull', '--ff-only', '--quiet']);
  } catch (e) {
    return { ok: false, error: `Update failed: ${msg(e)}` };
  }
  const after = (await git(root, ['rev-parse', 'HEAD'])).stdout.trim();
  if (before === after) return { ok: true, changed: false, restartNeeded: false };
  const files = (await git(root, ['diff', '--name-only', before, after])).stdout.trim().split('\n');
  const depsChanged = await dependenciesChanged(root, before, after);
  if (depsChanged) {
    try {
      const bin = path.dirname(process.execPath);
      await run(findNpm(), ['install', '--omit=dev', '--no-audit', '--no-fund'], {
        cwd: root,
        timeout: 180_000,
        env: { ...process.env, PATH: `${bin}:/opt/homebrew/bin:/usr/local/bin:${process.env.PATH || '/usr/bin:/bin'}` },
      });
    } catch (e) {
      return {
        ok: false,
        error: `The new files are installed, but this update needs new libraries and npm could not install them (${msg(e)}). Open a terminal in the Teleprompter folder, run "npm install", then restart the app.`,
      };
    }
  }
  // Pages under public/ are served fresh; anything else the server has already loaded.
  const restartNeeded = files.some((f) => !f.startsWith('public/'));

  // The Dock app is compiled from scripts/, so updating the files does not update the app: rebuild it.
  let appRebuilt = false;
  let appError = null;
  if (process.platform === 'darwin' && ['ScreenCue Prompter.app', 'Teleprompter.app'].some((n) => fs.existsSync(path.join(root, n))) && needsAppRebuild(files)) {
    try {
      await run('bash', ['scripts/build-app.sh'], { cwd: root, timeout: 240_000 });
      appRebuilt = true;
    } catch (e) {
      appError = msg(e);
    }
  }
  return { ok: true, changed: true, restartNeeded, files: files.length, depsChanged, appRebuilt, appError };
}

export const isLoopback = (addr = '') => addr === '127.0.0.1' || addr === '::1' || addr === '::ffff:127.0.0.1';

/** Guard for private endpoints: this computer only, same origin, custom header (POST by default). */
export function isLocalControlRequest(req, methods = ['POST']) {
  if (!methods.includes(req.method)) return false;
  if (!isLoopback(req.socket.remoteAddress)) return false;
  if (req.headers['x-requested-with'] !== 'teleprompter') return false;
  const origin = req.headers.origin;
  if (origin) {
    try {
      if (new URL(origin).host !== req.headers.host) return false;
    } catch {
      return false;
    }
  }
  return true;
}
