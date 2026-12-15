// Update-from-git support. Only works when the app runs from a git checkout
// (the zipped package has no .git and reports "unsupported").
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import fs from 'node:fs';
import path from 'node:path';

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
export async function checkRelease(current, { fetchImpl = fetch, url = RELEASES_URL } = {}) {
  let rel;
  try {
    const res = await fetchImpl(url, { headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'teleprompter-update-check' }, signal: AbortSignal.timeout(15_000) });
    if (res.status === 404) return { supported: true, source: 'release', current, latest: current, newer: false };
    if (!res.ok) return { supported: true, source: 'release', current, error: `Could not reach GitHub (HTTP ${res.status}).` };
    rel = await res.json();
  } catch (e) {
    return { supported: true, source: 'release', current, error: `Could not reach GitHub: ${e.message || e}` };
  }
  const latest = String(rel.tag_name || '').replace(/^v/i, '');
  if (!latest) return { supported: true, source: 'release', current, error: 'GitHub did not report a version.' };
  const dmg = (rel.assets || []).find((a) => /\.dmg$/i.test(a.name || ''));
  const link = (u) => (typeof u === 'string' && u.startsWith('https://github.com/') ? u : null);
  return {
    supported: true,
    source: 'release',
    current,
    latest,
    newer: isNewerVersion(latest, current),
    url: link(dmg?.browser_download_url) || link(rel.html_url),
    notes: String(rel.name || '').slice(0, 200),
  };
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
  return files.some((f) => ['scripts/Teleprompter.applescript', 'scripts/build-app.sh', 'public/icons/app-icon-1024.png'].includes(f));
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
      await run('bash', ['scripts/build-app.sh'], { cwd: root, timeout: 90_000 });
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
