// MCP servers need not implement --version. Read the installed distribution without
// starting a server, importing Python code or trusting a stale version cache.
import fs from 'node:fs';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { lstatSafe, readRegularFileNoFollowSafe, realpathSafe } from './fs-safe.js';
import { parseTomlInlineStringTable } from './parsers/toml.js';
import { IS_WIN } from './platform.js';
import { sanitizePythonPkgName } from './python-tool-owner.js';

const projectName = (name) => name.toLowerCase().replace(/[-_.]+/g, '-');

/** @param {any} install */
export function uvMcpPackage(install) {
  const args = install?.args;
  if (install?.cmd !== 'uv' || !Array.isArray(args) || args.length !== 3 ||
      args[0] !== 'tool' || args[1] !== 'install') return null;
  const name = sanitizePythonPkgName(args[2]);
  return name ? projectName(name) : null;
}

/** @param {string} metadata @param {string} pkg */
export function distributionVersion(metadata, pkg) {
  const headers = metadata.split(/\r?\n\r?\n/, 1)[0].split(/\r?\n/);
  const names = headers.filter((line) => /^Name:/i.test(line));
  const versions = headers.filter((line) => /^Version:/i.test(line));
  if (names.length !== 1 || versions.length !== 1 || projectName(names[0].slice(5).trim()) !== pkg) return null;
  const version = versions[0].slice(8).trim();
  return /^\d{1,15}\.\d{1,15}\.\d{1,15}$/.test(version) ? version : null;
}

function readText(file) {
  const result = readRegularFileNoFollowSafe(file, { maxBytes: 512 * 1024, skipTruncated: true });
  return result.status === 'ok' && !result.truncated ? result.raw : '';
}

// Only the simple, unconstrained receipt written by "uv tool install <project>".
// Never follow paths supplied by the receipt.
function ownsEntry(receipt, pkg, command, launcher, windows) {
  const lines = receipt.trim().split(/\r?\n/).map((line) => line.trim());
  if (lines[0] !== '[tool]' || lines[1] !== `requirements = [{ name = "${pkg}" }]`) return false;
  const entries = lines.slice(2).join('');
  const prefix = 'entrypoints = [';
  if (!entries.startsWith(prefix) || !entries.endsWith(']')) return false;
  const { ok, map } = parseTomlInlineStringTable(entries.slice(prefix.length, -1).replace(/,$/, ''));
  const installed = map['install-path'];
  if (!ok || !installed || (map.from && map.from !== pkg)) return false;
  if (map.name !== command && !(windows && map.name === command + '.exe')) return false;
  return windows ? path.win32.normalize(installed).toLowerCase() === path.win32.normalize(launcher).toLowerCase()
    : installed === launcher;
}

function sameCopy(launcher, target) {
  const opts = { maxBytes: 2 * 1024 * 1024, skipTruncated: true };
  const copy = readRegularFileNoFollowSafe(launcher, opts);
  const original = readRegularFileNoFollowSafe(target, opts);
  return copy.status === 'ok' && original.status === 'ok' && !copy.truncated && !original.truncated &&
    copy.bytes.length > 0 && isDeepStrictEqual(copy.bytes, original.bytes);
}

function installedVersion(venv, pkg, windows) {
  const lib = path.join(venv, windows ? 'Lib' : 'lib');
  if (realpathSafe(lib) !== lib) return null;
  const dirs = windows ? [lib] : fs.readdirSync(lib).filter((name) => /^python3\.\d{1,3}t?$/.test(name))
    .map((name) => path.join(lib, name));
  const prefix = pkg.replaceAll('-', '_') + '-';
  const matches = [];
  for (const dir of dirs) {
    const site = path.join(dir, 'site-packages');
    if (realpathSafe(site) !== site) return null;
    for (const name of fs.readdirSync(site)) {
      if (!name.startsWith(prefix) || !name.endsWith('.dist-info')) continue;
      const dist = path.join(site, name);
      if (realpathSafe(dist) !== dist) return null;
      const version = distributionVersion(readText(path.join(dist, 'METADATA')), pkg);
      if (!version || name !== prefix + version + '.dist-info') return null;
      matches.push(version);
    }
  }
  return matches.length === 1 ? matches[0] : null;
}

/** @param {string} root @param {string} pkg @param {string} command @param {string} launcher */
export function readMcpUvVersion(root, pkg, command, launcher, windows = IS_WIN) {
  if (!sanitizePythonPkgName(pkg) || !/^[a-z0-9][a-z0-9._-]{0,127}$/i.test(command)) return null;
  const venv = path.join(root, pkg);
  const target = path.join(venv, windows ? 'Scripts' : 'bin', command + (windows ? '.exe' : ''));
  if (realpathSafe(venv) !== venv || realpathSafe(target) !== target || !lstatSafe(target)?.isFile()) return null;
  if (!ownsEntry(readText(path.join(venv, 'uv-receipt.toml')), pkg, command, launcher, windows)) return null;
  if (windows ? !sameCopy(launcher, target) : realpathSafe(launcher) !== target) return null;
  try {
    return installedVersion(venv, pkg, windows);
  } catch (err) {
    // An unreadable or incomplete venv cannot prove ownership. Keep other MCPs scannable.
    if (['ENOENT', 'ENOTDIR', 'EACCES', 'EPERM'].includes(err?.code)) return null;
    throw err;
  }
}
