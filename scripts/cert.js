// Creates a locally-trusted HTTPS certificate for this computer's LAN addresses using mkcert.
// iPad Safari only allows the Screen Wake Lock API on HTTPS pages.
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dir = path.join(root, 'certs');

if (spawnSync('mkcert', ['-help'], { stdio: 'ignore' }).error) {
  console.log(`mkcert is not installed.

  macOS:    brew install mkcert
  Windows:  choco install mkcert   (or scoop install mkcert)
  Linux:    https://github.com/FiloSottile/mkcert#installation

Then run "npm run cert" again.`);
  process.exit(1);
}

const ips = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const names = ['localhost', '127.0.0.1', '::1', os.hostname(), `${os.hostname().replace(/\.local$/, '')}.local`, ...ips];
fs.mkdirSync(dir, { recursive: true });
execFileSync('mkcert', ['-install'], { stdio: 'inherit' });
execFileSync('mkcert', ['-cert-file', path.join(dir, 'cert.pem'), '-key-file', path.join(dir, 'key.pem'), ...new Set(names)], { stdio: 'inherit' });
const caroot = execFileSync('mkcert', ['-CAROOT']).toString().trim();

console.log(`
Certificate written to certs/ for: ${[...new Set(names)].join(', ')}

ONE-TIME iPad setup (so Safari trusts this certificate):
  1. Send this file to the iPad (AirDrop, email, or iCloud Drive):
       ${path.join(caroot, 'rootCA.pem')}
  2. On the iPad, open it and tap Allow, then Settings > General > VPN & Device Management > install the profile.
  3. Settings > General > About > Certificate Trust Settings > turn ON full trust for the mkcert root.

Your computer's IP can change with the network; re-run "npm run cert" if the iPad can't connect.
Restart the server ("npm start") to pick up the certificate. Keep certs/ private; never share rootCA-key.pem.
`);
