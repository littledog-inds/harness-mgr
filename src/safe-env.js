// Sanitized child environments and checkout-safe executable resolution, shared by the CLI and TUI (#483).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scrubRemoteEnv } from './remote/policy.js';
import { IS_WSL } from './platform.js';
import { isWslInteropDir } from './inventory-cache.js';

function wslHost(opts) {
  return typeof opts?.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
}

// Reorder only: each entry must stay byte-identical to the string the caller checks.
function interopDirsLast(dirs, opts) {
  const interop = new Set(dirs.filter((d) => isWslInteropDir(d, { isWsl: wslHost(opts) })));
  return [...dirs.filter((d) => !interop.has(d)), ...dirs.filter((d) => interop.has(d))];
}
import {
  resolveWindowsCommand,
} from './updater/windows.js';

export const UNSAFE_PATH_CTRL_RE = /[\0\r\n]/;

function canonicalWinPath(targetPath, fsOps) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const resolved = path.win32.resolve(targetPath.trim());
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved).replace(/[\\/]+$/, '').toLowerCase();
    }
  } catch { /* fall back to normalized input path when realpath fails */ }
  return resolved.replace(/[\\/]+$/, '').toLowerCase();
}

export function resolveApprovedWinTarget(filePath, fsOps) {
  const resolved = path.win32.resolve(filePath);
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved);
    }
  } catch { /* fall back to resolved path when realpath fails */ }
  return resolved;
}

function isWinParentExcluded(parentNorm, excluded, homeNorm) {
  if (!parentNorm) return false;
  for (const cwdDir of excluded) {
    const isDriveRoot = /^[a-z]:$/i.test(cwdDir);
    const isHomeOrBroadRoot = isDriveRoot || (homeNorm && cwdDir === homeNorm);
    if (parentNorm === cwdDir) return true;
    if (!isHomeOrBroadRoot && parentNorm.startsWith(`${cwdDir}\\`)) return true;
  }
  return false;
}

function findWinCheckoutRoot(startDir, homeNorm, fsOps) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let cur = path.win32.resolve(startDir.trim()).replace(/[\\/]+$/, '');
  const visited = new Set();
  while (cur) {
    const low = cur.toLowerCase();
    if (visited.has(low) || /^[a-z]:$/i.test(low) || (homeNorm && low === homeNorm)) break;
    visited.add(low);
    try {
      const gitPath = `${cur}\\.git`;
      if (typeof fsOps?.statSync === 'function') {
        fsOps.statSync(gitPath);
        return cur;
      }
    } catch { /* .git absent or inaccessible at this level; walk up */ }
    const parent = path.win32.dirname(cur).replace(/[\\/]+$/, '');
    if (!parent || parent.toLowerCase() === low) break;
    cur = parent;
  }
  return null;
}

export function collectExcludedWinDirs(opts, fsOps) {
  const env = opts.env || process.env;
  const homeNorm = canonicalWinPath(env?.USERPROFILE || os.homedir(), fsOps);
  const excluded = new Set();
  for (const rawDir of [opts.processCwd ?? process.cwd(), opts.cwd]) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const lex = path.win32.resolve(rawDir.trim()).replace(/[\\/]+$/, '').toLowerCase();
    const real = canonicalWinPath(rawDir, fsOps);
    if (lex) excluded.add(lex);
    if (real) excluded.add(real);
    for (const startCandidate of real && real !== lex ? [rawDir, real] : [rawDir]) {
      const repoRoot = findWinCheckoutRoot(startCandidate, homeNorm, fsOps);
      if (repoRoot) {
        excluded.add(repoRoot.toLowerCase());
        const realRoot = canonicalWinPath(repoRoot, fsOps);
        if (realRoot) excluded.add(realRoot);
      }
    }
  }
  return { excluded, homeNorm };
}

export function isWindowsPathInsideExcludedCwd(filePath, opts, fsOps, excludedInfo = null) {
  const { excluded, homeNorm } = excludedInfo || collectExcludedWinDirs(opts, fsOps);
  if (excluded.size === 0) return false;

  // Check BOTH lexical path and canonical realpath so a project-local symlink cannot slip past CWD exclusion
  const lexParent = path.win32.dirname(path.win32.resolve(filePath)).replace(/[\\/]+$/, '').toLowerCase();
  const realTarget = canonicalWinPath(filePath, fsOps);
  const realParent = realTarget ? path.win32.dirname(realTarget).replace(/[\\/]+$/, '').toLowerCase() : null;
  return isWinParentExcluded(lexParent, excluded, homeNorm) || isWinParentExcluded(realParent, excluded, homeNorm);
}

function isWindowsDirExcluded(dirPath, opts, fsOps, excludedInfo = null) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return true;
  const { excluded, homeNorm } = excludedInfo || collectExcludedWinDirs(opts, fsOps);
  const lexDir = path.win32.resolve(dirPath.trim()).replace(/[\\/]+$/, '').toLowerCase();
  if (isWinParentExcluded(lexDir, excluded, homeNorm)) return true;
  // Verify the real path of the directory itself (fail closed if unverifiable or symlink/junction into checkout)
  try {
    const st = fsOps.statSync(dirPath.trim());
    if (!st || (typeof st.isDirectory === 'function' && !st.isDirectory())) return true;
    const realDir =
      typeof fsOps.realpathSync === 'function'
        ? fsOps.realpathSync(dirPath.trim()).replace(/[\\/]+$/, '').toLowerCase()
        : lexDir;
    if (isWinParentExcluded(realDir, excluded, homeNorm)) return true;
    return false;
  } catch {
    return true;
  }
}

function stripOuterWinQuotes(rawEntry) {
  const t = String(rawEntry || '').trim();
  if (t.length >= 2 && t.startsWith('"') && t.endsWith('"')) {
    return t.slice(1, -1).trim();
  }
  return t;
}

export function buildFilteredWinResolveOpts(resolveOpts, fsOps, excludedInfo = null) {
  const env = resolveOpts.env || process.env;
  const rawPath = String(env.PATH || env.Path || '');
  if (!rawPath) return resolveOpts;
  const winExcluded = excludedInfo || collectExcludedWinDirs(resolveOpts, fsOps);
  const filteredDirs = rawPath
    .split(';')
    .map(stripOuterWinQuotes)
    .filter((d) => d && !isWindowsDirExcluded(d, resolveOpts, fsOps, winExcluded));
  const nextEnv = { ...env, PATH: filteredDirs.join(';') };
  if (Object.hasOwn(nextEnv, 'Path')) nextEnv.Path = nextEnv.PATH;
  return { ...resolveOpts, env: nextEnv };
}

function canonicalPosixPath(targetPath, fsOps) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const resolved = path.posix.resolve(targetPath.trim());
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved).replace(/\/+$/, '') || '/';
    }
  } catch { /* fall back to normalized input path when realpath fails */ }
  return resolved.replace(/\/+$/, '') || '/';
}

export function resolveApprovedPosixTarget(filePath, fsOps) {
  const resolved = path.posix.resolve(filePath);
  try {
    if (typeof fsOps?.realpathSync === 'function') {
      return fsOps.realpathSync(resolved);
    }
  } catch { /* fall back to resolved path when realpath fails */ }
  return resolved;
}

function isPosixParentExcluded(parentNorm, excluded, homeNorm) {
  if (!parentNorm) return false;
  for (const cwdDir of excluded) {
    const isBroadRoot = cwdDir === '/' || (homeNorm && cwdDir === homeNorm);
    if (parentNorm === cwdDir) return true;
    if (!isBroadRoot && parentNorm.startsWith(`${cwdDir}/`)) return true;
  }
  return false;
}

function findPosixCheckoutRoot(startDir, homeNorm, fsOps) {
  if (typeof startDir !== 'string' || !startDir.trim()) return null;
  let cur = path.posix.resolve(startDir.trim()).replace(/\/+$/, '') || '/';
  const visited = new Set();
  while (cur && cur !== '/') {
    if (visited.has(cur) || (homeNorm && cur === homeNorm)) break;
    visited.add(cur);
    try {
      const gitPath = `${cur}/.git`;
      if (typeof fsOps?.statSync === 'function') {
        fsOps.statSync(gitPath);
        return cur;
      }
    } catch { /* .git absent or inaccessible at this level; walk up */ }
    const parent = path.posix.dirname(cur).replace(/\/+$/, '') || '/';
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return null;
}

function statPosixDirId(dirPath, fsOps) {
  if (typeof dirPath !== 'string' || !dirPath || typeof fsOps?.statSync !== 'function') return null;
  try {
    const st = fsOps.statSync(dirPath);
    if (!st) return null;
    const dev = st.dev;
    const ino = st.ino;
    const devOk =
      (typeof dev === 'bigint' && dev > 0n) || (typeof dev === 'number' && Number.isFinite(dev) && dev > 0);
    const inoOk =
      (typeof ino === 'bigint' && ino > 0n) || (typeof ino === 'number' && Number.isFinite(ino) && ino > 0);
    if (!devOk || !inoOk) return null;
    return `${String(dev)}:${String(ino)}`;
  } catch {
    return null;
  }
}

function hasExcludedPosixAncestorId(startDir, excludedIds, exactOnlyIds, fsOps) {
  if (
    typeof startDir !== 'string' ||
    !startDir ||
    (!excludedIds?.size && !exactOnlyIds?.size) ||
    typeof fsOps?.statSync !== 'function'
  ) {
    return false;
  }
  let cur = path.posix.resolve(startDir).replace(/\/+$/, '') || '/';
  const visited = new Set();
  let isStart = true;
  while (cur && !visited.has(cur)) {
    visited.add(cur);
    const id = statPosixDirId(cur, fsOps);
    if (id) {
      if (isStart && exactOnlyIds?.has(id)) return true;
      if (excludedIds?.has(id)) return true;
    }
    if (cur === '/') break;
    const parent = path.posix.dirname(cur).replace(/\/+$/, '') || '/';
    if (!parent || parent === cur) break;
    cur = parent;
    isStart = false;
  }
  return false;
}

export function collectExcludedPosixDirs(opts, fsOps) {
  const env = opts.env || process.env;
  const homeNorm = canonicalPosixPath(env?.HOME || os.homedir(), fsOps);
  const excluded = new Set();
  for (const rawDir of [opts.processCwd ?? process.cwd(), opts.cwd]) {
    if (typeof rawDir !== 'string' || !rawDir.trim()) continue;
    const lex = path.posix.resolve(rawDir.trim()).replace(/\/+$/, '') || '/';
    const real = canonicalPosixPath(rawDir, fsOps);
    if (lex) excluded.add(lex);
    if (real) excluded.add(real);
    for (const startCandidate of real && real !== lex ? [rawDir, real] : [rawDir]) {
      const repoRoot = findPosixCheckoutRoot(startCandidate, homeNorm, fsOps);
      if (repoRoot) {
        excluded.add(repoRoot);
        const realRoot = canonicalPosixPath(repoRoot, fsOps);
        if (realRoot) excluded.add(realRoot);
      }
    }
  }
  const homeId = homeNorm ? statPosixDirId(homeNorm, fsOps) : null;
  const rootId = statPosixDirId('/', fsOps);
  const excludedIds = new Set();
  const exactOnlyIds = new Set();
  for (const dir of excluded) {
    const id = statPosixDirId(dir, fsOps);
    if (!id) continue;
    const isBroadRoot =
      dir === '/' || (homeNorm && dir === homeNorm) || (homeId && id === homeId) || (rootId && id === rootId);
    if (isBroadRoot) exactOnlyIds.add(id);
    else excludedIds.add(id);
  }
  return { excluded, homeNorm, excludedIds, exactOnlyIds };
}

export function isPosixPathInsideExcludedCwd(filePath, opts, fsOps, excludedInfo = null) {
  const { excluded, homeNorm, excludedIds, exactOnlyIds } = excludedInfo || collectExcludedPosixDirs(opts, fsOps);
  if (excluded.size === 0) return false;

  // Check lexical path, canonical realpath, AND ancestor (dev, ino) identities so case-insensitive
  // macOS volume aliases or project-local symlinks cannot slip past CWD exclusion.
  const lexParent = path.posix.dirname(path.posix.resolve(filePath)).replace(/\/+$/, '') || '/';
  const realTarget = canonicalPosixPath(filePath, fsOps);
  const realParent = realTarget ? path.posix.dirname(realTarget).replace(/\/+$/, '') || '/' : null;
  return (
    isPosixParentExcluded(lexParent, excluded, homeNorm) ||
    isPosixParentExcluded(realParent, excluded, homeNorm) ||
    hasExcludedPosixAncestorId(lexParent, excludedIds, exactOnlyIds, fsOps) ||
    (realParent && realParent !== lexParent
      ? hasExcludedPosixAncestorId(realParent, excludedIds, exactOnlyIds, fsOps)
      : false)
  );
}

export function isExecutablePosixFile(filePath, fsOps) {
  try {
    const st = fsOps.statSync(filePath);
    if (!st || !st.isFile()) return false;
  } catch {
    return false;
  }
  if (typeof fsOps.accessSync === 'function') {
    try {
      fsOps.accessSync(filePath, fs.constants.X_OK);
    } catch {
      return false;
    }
  }
  return true;
}

export function resolvePosixCommandOutsideCwd(cmdName, opts, fsOps, excludedInfo = null) {
  if (typeof cmdName !== 'string' || !cmdName.trim() || cmdName.includes('/')) return null;
  const posixExcluded = excludedInfo || collectExcludedPosixDirs(opts, fsOps);
  const rawPathEnv = String(opts.env?.PATH || '');
  // WSL: native dirs first, Windows `/mnt/<drive>` interop dirs last (a Windows-only tool still resolves).
  const orderedDirs = interopDirsLast(rawPathEnv.split(':').map((d) => d.trim()), opts);
  for (const dir of orderedDirs) {
    if (!dir.startsWith('/')) continue;
    if (isPosixDirExcluded(dir, opts, fsOps, posixExcluded)) continue;
    const candidate = path.posix.join(dir, cmdName);
    if (UNSAFE_PATH_CTRL_RE.test(candidate)) continue;
    if (!isExecutablePosixFile(candidate, fsOps)) continue;
    if (isPosixPathInsideExcludedCwd(candidate, opts, fsOps, posixExcluded)) continue;
    return candidate;
  }
  return null;
}

function isPosixDirExcluded(dirPath, opts, fsOps, excludedInfo = null) {
  if (typeof dirPath !== 'string' || !dirPath.trim() || !dirPath.trim().startsWith('/')) return true;
  const { excluded, homeNorm, excludedIds, exactOnlyIds } = excludedInfo || collectExcludedPosixDirs(opts, fsOps);
  const lexDir = path.posix.resolve(dirPath.trim()).replace(/\/+$/, '') || '/';
  if (isPosixParentExcluded(lexDir, excluded, homeNorm)) return true;
  if (hasExcludedPosixAncestorId(lexDir, excludedIds, exactOnlyIds, fsOps)) return true;
  // Verify the real path of the directory itself (fail closed if unverifiable or symlink into checkout)
  try {
    const st = fsOps.statSync(dirPath.trim());
    if (!st || (typeof st.isDirectory === 'function' && !st.isDirectory())) return true;
    const realDir =
      typeof fsOps.realpathSync === 'function'
        ? fsOps.realpathSync(dirPath.trim()).replace(/\/+$/, '') || '/'
        : lexDir;
    if (isPosixParentExcluded(realDir, excluded, homeNorm)) return true;
    if (realDir !== lexDir && hasExcludedPosixAncestorId(realDir, excludedIds, exactOnlyIds, fsOps)) return true;
    return false;
  } catch {
    return true;
  }
}

/**
 * Build a sanitized child environment for interactive agent handoff that strips relative,
 * unverifiable, and project-local (including symlinked/junctioned) directories from PATH,
 * falls back to verified system directories instead of an empty PATH, and disables
 * Windows cmd.exe implicit CWD-before-PATH lookups.
 */
export function buildSafeHandoffEnv(baseEnv = process.env, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;
  const resolveOpts = { platform, fs: fsOps, env: baseEnv, processCwd: opts.processCwd, cwd: opts.cwd };
  const excludedInfo = isWin
    ? collectExcludedWinDirs(resolveOpts, fsOps)
    : collectExcludedPosixDirs(resolveOpts, fsOps);
  const nextEnv = scrubRemoteEnv(baseEnv);
  const rawPath = String(isWin ? baseEnv?.PATH || baseEnv?.Path || '' : baseEnv?.PATH || '');
  const sep = isWin ? ';' : ':';
  const filtered = rawPath
    ? rawPath
        .split(sep)
        .map((d) => (isWin ? stripOuterWinQuotes(d) : d.trim()))
        .filter((d) => {
          if (!d || d === '.') return false;
          if (isWin) {
            if (!/^[A-Za-z]:[\\/]/.test(d)) return false;
            return !isWindowsDirExcluded(d, resolveOpts, fsOps, excludedInfo);
          }
          if (!d.startsWith('/')) return false;
          return !isPosixDirExcluded(d, resolveOpts, fsOps, excludedInfo);
        })
    : [];
  // WSL: keep the Windows `/mnt/<drive>` dirs (children still need `code`, `explorer.exe`) but search them last.
  const ordered = isWin ? filtered : interopDirsLast(filtered, opts);

  if (ordered.length > 0) {
    nextEnv.PATH = ordered.join(sep);
  } else if (isWin) {
    const sysRoot = /^[A-Za-z]:[\\/]Windows$/i.test(String(baseEnv?.SystemRoot || '').trim())
      ? `${String(baseEnv.SystemRoot).trim()[0].toUpperCase()}:\\Windows`
      : 'C:\\Windows';
    nextEnv.PATH = `${sysRoot}\\System32`;
  } else {
    const sysFallbacks = ['/usr/local/bin', '/usr/bin', '/bin'].filter(
      (d) => !isPosixDirExcluded(d, resolveOpts, fsOps, excludedInfo)
    );
    nextEnv.PATH = sysFallbacks.length > 0 ? sysFallbacks.join(':') : '/usr/bin:/bin';
  }

  if (isWin) {
    if (Object.hasOwn(nextEnv, 'Path')) {
      nextEnv.Path = nextEnv.PATH;
    }
    // Prevent cmd.exe wrappers from searching CWD before PATH when invoking bare helper names
    nextEnv.NoDefaultCurrentDirectoryInExePath = '1';
  }
  return nextEnv;
}

/**
 * Safely resolve an external CLI binary (such as `gh`) from trusted PATH directories
 * outside the active working directory / git checkout (rejecting CWD shadows, relative
 * PATH entries, and symlinked project-local executables).
 *
 * @param {string} cmdName
 * @param {{ platform?: string, fs?: typeof fs, env?: Record<string, string | undefined>, processCwd?: string, cwd?: string }} [opts]
 * @returns {string | null}
 */
export function resolveSafeExternalCommand(cmdName, opts = {}) {
  if (typeof cmdName !== 'string' || !/^[A-Za-z0-9._-]+$/.test(cmdName.trim())) {
    return null;
  }
  const cleanName = cmdName.trim();
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const resolveOpts = { platform, fs: fsOps, env, processCwd: opts.processCwd, cwd: opts.cwd };

  if (isWin) {
    const excludedInfo = collectExcludedWinDirs(resolveOpts, fsOps);
    const filteredWinOpts = buildFilteredWinResolveOpts(resolveOpts, fsOps, excludedInfo);
    const resolved = resolveWindowsCommand(cleanName, filteredWinOpts);
    if (
      resolved.blockedCwdShadow ||
      !resolved.path ||
      resolved.isBatch ||
      UNSAFE_PATH_CTRL_RE.test(resolved.path) ||
      isWindowsPathInsideExcludedCwd(resolved.path, resolveOpts, fsOps, excludedInfo)
    ) {
      return null;
    }
    const approvedWinPath = resolveApprovedWinTarget(resolved.path, fsOps);
    if (
      UNSAFE_PATH_CTRL_RE.test(approvedWinPath) ||
      isWindowsPathInsideExcludedCwd(approvedWinPath, resolveOpts, fsOps, excludedInfo)
    ) {
      return null;
    }
    const lowerPath = approvedWinPath.toLowerCase();
    if (!lowerPath.endsWith('.exe') && !lowerPath.endsWith('.com')) {
      return null;
    }
    try {
      const st = fsOps.statSync(approvedWinPath);
      if (!st || !st.isFile()) return null;
    } catch {
      return null;
    }
    return path.win32.resolve(resolved.path);
  }

  const excludedInfo = collectExcludedPosixDirs(resolveOpts, fsOps);
  const candidatePosix = resolvePosixCommandOutsideCwd(cleanName, resolveOpts, fsOps, excludedInfo);
  if (!candidatePosix) return null;
  const canonicalTarget = resolveApprovedPosixTarget(candidatePosix, fsOps);
  if (
    !isExecutablePosixFile(canonicalTarget, fsOps) ||
    isPosixPathInsideExcludedCwd(candidatePosix, resolveOpts, fsOps, excludedInfo) ||
    isPosixPathInsideExcludedCwd(canonicalTarget, resolveOpts, fsOps, excludedInfo)
  ) {
    return null;
  }
  return candidatePosix;
}
