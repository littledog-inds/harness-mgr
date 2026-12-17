import path from 'node:path';
import { redactSecretsText } from './redaction.js';

/**
 * Resolve OpenCode's local data directory on every platform, including Windows.
 * Keep isolated homes independent of the host environment.
 * @param {string} homeDir
 * @param {unknown} override
 */
export function openCodeDataDir(homeDir, override) {
  const dir = typeof override === 'string' ? override.trim() : '';
  const local = path.isAbsolute(dir) && !/^[\\/]{2}|[\x00-\x1f\x7f]/.test(dir) &&
    !dir.split(/[\\/]/).includes('..') && (process.platform !== 'win32' || /^[a-z]:[\\/]/i.test(dir));
  return local ? path.join(dir, 'opencode') : path.join(homeDir, '.local', 'share', 'opencode');
}

/** @param {string} name */
export function footprintLabel(name) {
  return typeof name === 'string' && /^[a-zA-Z0-9_.-]{1,40}$/.test(name) &&
    name !== '.' && name !== '..' && redactSecretsText(name) === name ? name : '[redacted]';
}

/**
 * Keep distinct directories separate across data roots. Only sanitized leaf names
 * leave the scanner. Direct files and standalone caches have no data subdirectory.
 * @param {Map<string, number>} totals
 */
export function topDataSubdirs(totals) {
  return Array.from(totals, ([dir, sizeBytes]) => ({ name: path.basename(dir), sizeBytes }))
    .sort((a, b) => b.sizeBytes - a.sizeBytes || a.name.localeCompare(b.name, 'en'))
    .slice(0, 3)
    .map(({ name, sizeBytes }) => ({ name: footprintLabel(name), sizeBytes }));
}

/**
 * Check each parent below the selected home. An external XDG directory
 * has no trusted home prefix, so start at the filesystem root instead.
 * @param {string} dir
 * @param {string} homeDir
 */
export function dataParents(dir, homeDir) {
  if (!homeDir) return [];
  const relative = path.relative(homeDir, dir);
  const external = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
  const base = external ? path.parse(dir).root : homeDir;
  const parents = [];
  let current = base;
  for (const segment of path.relative(base, dir).split(path.sep).slice(0, -1)) {
    current = path.join(current, segment);
    // macOS uses these OS-owned aliases for temporary directories.
    if (process.platform === 'darwin' && (current === '/var' || current === '/tmp')) continue;
    parents.push(current);
  }
  return parents;
}

/** @param {string[]} parents @param {typeof import('node:fs')} fsOps */
export function safeDataParents(parents, fsOps) {
  try {
    return parents.every((dir) => fsOps.lstatSync(dir).isDirectory());
  } catch {
    return false;
  }
}

/** @param {string[]} parents @param {typeof import('node:fs').promises} fsp */
export async function safeDataParentsAsync(parents, fsp) {
  try {
    for (const dir of parents) {
      if (!(await fsp.lstat(dir)).isDirectory()) return false;
    }
    return true;
  } catch {
    return false;
  }
}
