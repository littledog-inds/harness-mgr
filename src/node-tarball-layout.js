import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const EXTRACT = /^node-v(\d{1,4}\.\d{1,6}\.\d{1,6})-(linux|darwin)-(x64|arm64|armv7l|ppc64le|s390x|riscv64)$/;

export function nodeTarballLayout(executable) {
  if (!executable || !path.posix.isAbsolute(executable) || !executable.endsWith('/bin/node')) return null;
  const root = path.posix.dirname(path.posix.dirname(executable));
  const match = EXTRACT.exec(path.posix.basename(root));
  return match ? { root, version: match[1], platform: match[2], arch: match[3] } : null;
}

export function tarballGuidance(version, layout = null) {
  const release = version ? `https://nodejs.org/dist/v${version}/` : 'the Active LTS release directory at https://nodejs.org/dist/';
  if (layout && version) {
    const name = `node-v${version}-${layout.platform}-${layout.arch}`;
    return `Download ${name}.tar.gz and SHASUMS256.txt from ${release}. Check the archive SHA-256 against its entry. Extract to ~/.local/share/${name}. Back up the old links in ~/.local/bin. Switch node, npm, npx and any bundled corepack to the new bin directory. Keep the previous release for rollback.`;
  }
  return `Download the matching archive and SHASUMS256.txt from ${release}. Check its SHA-256 before extraction. Extract beside the old version. Back up the existing command links and switch them to the new bin directory. Keep the old version for rollback.`;
}

export class NodeTarballError extends Error {}

export function checkedTarballLocation(activePath, homeDir = os.homedir()) {
  const refuse = () => { throw new NodeTarballError('The active Node.js link or install directories are outside the writable user layout.'); };
  if (!['linux', 'darwin'].includes(process.platform) || !path.isAbsolute(homeDir)) refuse();
  const home = fs.realpathSync(homeDir);
  const bin = path.join(home, '.local', 'bin');
  const share = path.join(home, '.local', 'share');
  const node = path.join(bin, 'node');
  const physical = fs.realpathSync(activePath);
  const layout = nodeTarballLayout(physical);
  if (!layout || layout.platform !== process.platform || !layout.root.startsWith(home + path.sep)) refuse();
  if (activePath !== path.join(homeDir, '.local', 'bin', 'node') && activePath !== node) refuse();
  const dirs = new Set([home, path.dirname(bin), bin, share]);
  for (let dir = path.dirname(physical); dir !== home; dir = path.dirname(dir)) dirs.add(dir);
  for (const dir of dirs) {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || fs.realpathSync(dir) !== dir || st.uid !== process.geteuid() || (st.mode & 0o022)) refuse();
  }
  if (!fs.lstatSync(node).isSymbolicLink() || fs.realpathSync(node) !== physical) refuse();
  for (const dir of [bin, share]) fs.accessSync(dir, fs.constants.W_OK | fs.constants.X_OK);
  return { ...layout, bin, share };
}
