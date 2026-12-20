// Only this package can supply the local launcher. Catalog data never enters this provider.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { MIN_NODE_MAJOR, MIN_NODE_VERSION, supportsNode } from './app-version.js';
import { readFileBoundedSingleFd } from './diff.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from './ecosystem/shared.js';

const bin = fileURLToPath(new URL('../bin/hm.js', import.meta.url));

export function ephemeralLauncher(file, temp = os.tmpdir()) {
  const normalized = file.replaceAll('\\', '/').toLowerCase();
  const root = temp.replaceAll('\\', '/').toLowerCase().replace(/\/$/, '');
  return Boolean(root && normalized.startsWith(root + '/')) ||
    /(?:^|\/)(?:fnm_multishells|tmp|temp|_npx)\//.test(normalized) ||
    /^\/(?:private\/)?var\/folders\/[^/]+\/[^/]+\/t\//.test(normalized);
}

export function resolveHmLauncher(allowWrite = false) {
  try {
    const command = fs.realpathSync.native(process.execPath);
    const script = fs.realpathSync.native(bin);
    const paths = [command, script];
    if (!nodeCommand(command) || !supportsNode(process.versions.node) || paths.some((p) =>
      ephemeralLauncher(p) || isRemoteOrWslUncPath(p) || !fs.statSync(p).isFile() || /[\r\n]|\$\{|\{env:/.test(p))) {
      return { error: `Install hm and Node ${MIN_NODE_VERSION}+ in permanent local directories outside temp and fnm_multishells.` };
    }
    const warning = paths.some((p) => /[\\/](?:\.?nvm|\.?volta|nvm-windows)[\\/]/i.test(p))
      ? 'This nvm or Volta path can change after a Node upgrade. Run hm mcp-server verify after upgrades.' : null;
    const args = [script, 'mcp-server', ...(allowWrite ? ['--allow-write'] : [])];
    return { server: { name: 'hm', transport: 'stdio', command, args, disabled: false, env: null, headers: null, cwd: null, url: null }, warning };
  } catch {
    return { error: 'Cannot resolve the installed Node and hm launchers.' };
  }
}

function nodeCommand(command) {
  return command === process.execPath || /^node(?:js|\d+)?(?:\.exe)?$/i.test(path.win32.basename(command || ''));
}

// A name alone is not proof that an entry belongs to hm. Never adopt custom arguments or environment.
export function hmLauncherMode(server) {
  if (server?.name !== 'hm' || server.transport !== 'stdio' || server.env || server.cwd || server.headers || server.url) return null;
  const exe = path.win32.basename(server.command || '').toLowerCase();
  const args = [...server.args];
  if (nodeCommand(server.command)) {
    if (path.win32.basename(args.shift() || '') !== 'hm.js') return null;
  } else if (!/^(?:hm|harness-mgr)(?:\.cmd|\.exe)?$/.test(exe)) return null;
  if (args.shift() !== 'mcp-server') return null;
  if (!args.length) return 'read-only';
  return args.length === 1 && args[0] === '--allow-write' ? 'write' : null;
}

// Doctor must not run a config-supplied executable, even for --version.
/** @param {string} exe */
export function nodeTooOld(exe) {
  if (exe === process.execPath) return !supportsNode(process.versions.node);
  const version = /(?:^|[\\/])(?:node-)?v?(\d{1,3}\.\d{1,9}\.\d{1,9})(?:[\\/]installation)?(?:[\\/]bin)?[\\/]node(?:\.exe)?$/i.exec(exe);
  if (version) return !supportsNode(version[1]);
  if (!path.isAbsolute(exe) || isRemoteOrWslUncPath(exe)) return false;
  const root = path.dirname(exe);
  const header = path.join(path.basename(root) === 'bin' ? path.dirname(root) : root, 'include', 'node', 'node_version.h');
  const local = resolveLocalPathSafe(header);
  if (!local.isFile || !local.path) return false;
  const read = readFileBoundedSingleFd(local.path, 32768, { expectedIdentity: local.identity });
  if (!read.ok) return false;
  const major = /^#define NODE_MAJOR_VERSION[ \t]+(\d{1,3})\b/m.exec(read.text)?.[1];
  const minor = /^#define NODE_MINOR_VERSION[ \t]+(\d{1,9})\b/m.exec(read.text)?.[1];
  // A partial header can only prove an older major.
  if (!major) return false;
  if (!minor) return Number(major) < MIN_NODE_MAJOR;
  return !supportsNode(`${major}.${minor}.0`);
}

export function staleHmLauncher(server, platform = process.platform) {
  if (!hmLauncherMode(server) || server.disabled) return null;
  const exe = server.command;
  if (platform === 'win32' && /\.cmd$/i.test(exe)) return 'Windows cannot start this .cmd shim directly';
  const node = nodeCommand(exe);
  const paths = node ? [exe, server.args[0]] : [exe];
  if (paths.some((p) => ephemeralLauncher(p))) return 'temporary launcher path';
  if (node && nodeTooOld(exe)) return `Node is older than ${MIN_NODE_VERSION}`;
  if (!path.isAbsolute(exe) && !node) return platform === 'win32' ? 'bare Windows launcher' : null;
  if (paths.some((p) => !path.isAbsolute(p) || isRemoteOrWslUncPath(p) || !resolveLocalPathSafe(p).isFile)) {
    return 'missing or unsafe launcher path';
  }
  return null;
}
