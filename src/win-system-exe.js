// Trusted resolution of Windows System32 executables such as taskkill.exe (#483). A leaf module,
// so both `updater.js` and `subprocess.js` can use it without importing each other.

import fs from 'node:fs';
import path from 'node:path';

const TRUSTED_DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';

const WINDOWS_SYSTEM_ROOT_RE = /^([A-Za-z]):[\\/]Windows$/i;

export function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return '';
}

function normalizeWinDirForCompare(dir) {
  if (!dir) return '';
  const raw = String(dir).trim();
  if (!raw) return '';
  return path.win32.resolve(raw).replace(/[\\/]+$/, '').toLowerCase();
}

function tryRealpathNative(targetPath, fsOps = fs) {
  try {
    const fn =
      typeof fsOps.realpathSync?.native === 'function'
        ? fsOps.realpathSync.native
        : typeof fsOps.realpathSync === 'function'
          ? fsOps.realpathSync
          : null;
    return fn ? fn(targetPath) : null;
  } catch {
    return null;
  }
}

export function collectNormalizedWinDirSet(dirs, fsOps = fs) {
  const set = new Set();
  for (const d of dirs) {
    if (!d) continue;
    const norm = normalizeWinDirForCompare(d);
    if (norm) set.add(norm);
    const real = tryRealpathNative(d, fsOps);
    if (real) {
      const normReal = normalizeWinDirForCompare(real);
      if (normReal) set.add(normReal);
    }
  }
  return set;
}

export function isDirInExcludedSet(dir, excludedSet, fsOps = fs) {
  if (!dir || excludedSet.size === 0) return false;
  const norm = normalizeWinDirForCompare(dir);
  if (norm && excludedSet.has(norm)) return true;
  const real = tryRealpathNative(dir, fsOps);
  if (real) {
    const normReal = normalizeWinDirForCompare(real);
    if (normReal && excludedSet.has(normReal)) return true;
  }
  return false;
}

/**
 * Resolve a trusted absolute path to Windows `cmd.exe`, never returning bare `'cmd.exe'`
 * and never reading untrusted `ComSpec`. Inspects the active Windows installation's
 * `SystemRoot` / `windir` FIRST (strictly validated `<Drive>:\Windows` reconstructed from
 * a fixed drive-letter allowlist), and ONLY falls back to static `C:\Windows\System32\cmd.exe`
 * when BOTH `SystemRoot` and `windir` are unset/empty. Verified as a regular file outside CWD.
 */
export function resolveTrustedWindowsSystemExecutable(relSubpath, opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const excludeCwd = opts.excludeCwd !== false;
  const excludedDirs = excludeCwd ? collectNormalizedWinDirSet([opts.processCwd ?? process.cwd(), opts.cwd], fsOps) : new Set();

  const isTrustedSystemFile = (candidate) => {
    try {
      if (excludeCwd) {
        const parentDir = path.win32.dirname(candidate);
        if (isDirInExcludedSet(parentDir, excludedDirs, fsOps)) return false;
      }
      return fsOps.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };

  const rawSystemRoot = String(getEnvCaseInsensitive(env, 'SystemRoot') || '').trim();
  const rawWinDir = String(getEnvCaseInsensitive(env, 'windir') || '').trim();

  if (rawSystemRoot || rawWinDir) {
    for (const rawRoot of [rawSystemRoot, rawWinDir]) {
      if (!rawRoot) continue;
      const trimmed = rawRoot.replace(/[\\/]+$/, '');
      const m = trimmed.match(WINDOWS_SYSTEM_ROOT_RE);
      if (!m) continue;
      const idx = TRUSTED_DRIVE_LETTERS.indexOf(m[1].toUpperCase());
      if (idx === -1) continue;
      const drive = TRUSTED_DRIVE_LETTERS[idx];
      const candidate = `${drive}:\\Windows\\${relSubpath}`;
      if (isTrustedSystemFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  const defaultCandidate = `C:\\Windows\\${relSubpath}`;
  if (isTrustedSystemFile(defaultCandidate)) {
    return defaultCandidate;
  }

  return null;
}

/**
 * Resolve a trusted absolute path to Windows `taskkill.exe` (`System32\taskkill.exe`),
 * using the same validated `<Drive>:\Windows` root and CWD exclusion checks as `resolveWindowsCmdExe`.
 */
export function resolveWindowsTaskkillExe(opts = {}) {
  return resolveTrustedWindowsSystemExecutable('System32\\taskkill.exe', { excludeCwd: false, ...opts });
}
