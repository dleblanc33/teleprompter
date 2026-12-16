// Starts and stops the Mac prompter's native window ("ScreenCue Mac Prompter.app", built by scripts/build-helper.sh
// from native/MacPrompter.swift). The window is borderless, sits top and center under the camera and stays on top of
// every app; it shows /macprompter?room=CODE from this server.
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';

export const HELPER_NAME = 'ScreenCue Mac Prompter';

/** Where the helper's program is (inside its .app, in the "helper" folder next to the server). */
export function helperExecutable(root) {
  return path.join(root, 'helper', `${HELPER_NAME}.app`, 'Contents', 'MacOS', HELPER_NAME);
}

export class MacHelper {
  constructor(root, { platform = process.platform, spawnImpl = spawn, exists = fs.existsSync } = {}) {
    this.exe = helperExecutable(root);
    this.platform = platform;
    this.spawnImpl = spawnImpl;
    this.exists = exists;
    this.child = null;
  }

  /** True on a Mac that has the helper built. Elsewhere the controller uses Chrome's floating window. */
  available() {
    return this.platform === 'darwin' && this.exists(this.exe);
  }

  get running() {
    return !!this.child;
  }

  /** Open the window on a page of this server (closing the one we opened before). */
  open(url) {
    if (!this.available()) return false;
    this.close();
    let child;
    try {
      child = this.spawnImpl(this.exe, ['--url', url], { stdio: 'ignore' });
    } catch {
      return false;
    }
    this.child = child;
    child.once('exit', () => { if (this.child === child) this.child = null; });
    child.once('error', () => { if (this.child === child) this.child = null; });
    return true;
  }

  /** Close the window we opened. */
  close() {
    const child = this.child;
    this.child = null;
    if (!child) return false;
    try { child.kill(); } catch { /* already gone */ }
    return true;
  }
}
