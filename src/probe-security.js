// Shared security helpers for trusted Windows executable resolution, private probe CWD,
// and non-loopback plain-HTTP credential checks. Zero runtime dependencies.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, getCacheDir, resolveAuthoritativeWindowsSystemRoot } from './platform.js';

let ephemeralProbeDir = null;

function isSafeExistingProbeDir(dir, { maxWinLen = 240 } = {}) {
  if (typeof dir !== 'string' || !dir) return false;
  if (IS_WIN && dir.length >= maxWinLen) return false;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (!IS_WIN) {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
      if ((st.mode & 0o022) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function getOrCreateEphemeralProbeDir() {
  if (ephemeralProbeDir && isSafeExistingProbeDir(ephemeralProbeDir, { maxWinLen: 240 })) {
    return ephemeralProbeDir;
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-probe-'));
  if (!IS_WIN) fs.chmodSync(dir, 0o700);
  ephemeralProbeDir = dir;
  process.once('exit', () => {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of process-private probe CWD on exit.
    }
  });
  return dir;
}

/**
 * Return a private working directory for read-only subprocess version probes, avoiding
 * world-writable `os.tmpdir()` (`/tmp`) on POSIX, never creating an absent `hm` cache
 * directory during read-only probes, and staying under Windows `MAX_PATH` (`< 240` chars).
 *
 * @feature subprocess
 * @boundary Enforces a non-world-writable working directory for read-only subprocess probes, creating `probe-cwd` (mode `0700` on POSIX) only inside an existing cache directory and validating ownership/permissions before use.
 * @param {string} [cacheDir]
 * @returns {string}
 */
export function getPrivateProbeCwd(cacheDir) {
  const explicitCache = typeof cacheDir === 'string' && cacheDir.trim().length > 0;
  const resolvedCacheDir = explicitCache ? cacheDir : getCacheDir();
  const probeDir = path.join(resolvedCacheDir, 'probe-cwd');
  if (!IS_WIN || probeDir.length < 240) {
    try {
      try {
        fs.mkdirSync(probeDir, { mode: 0o700 });
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
      }
      const st = fs.lstatSync(probeDir);
      if (!st.isDirectory() || st.isSymbolicLink()) throw new Error('probe-cwd is not a real directory');
      if (!IS_WIN) {
        if (typeof process.getuid === 'function' && st.uid !== process.getuid()) throw new Error('probe-cwd not owned by current user');
        if ((st.mode & 0o077) !== 0) {
          fs.chmodSync(probeDir, 0o700);
          const tightened = fs.lstatSync(probeDir);
          if (!tightened.isDirectory() || tightened.isSymbolicLink() || (tightened.mode & 0o077) !== 0) {
            throw new Error('probe-cwd permissions could not be tightened');
          }
        }
      }
      return probeDir;
    } catch {
      // Cache parent absent or unsafe; fall through to validated user-private fallback.
    }
  }
  const home = os.homedir();
  if (isSafeExistingProbeDir(home)) return home;
  if (IS_WIN) {
    const winTmp = os.tmpdir();
    if (isSafeExistingProbeDir(winTmp)) return winTmp;
  }
  return getOrCreateEphemeralProbeDir();
}

/**
 * Resolve the authoritative Windows `wsl.exe` inside `%SystemRoot%\System32` (or `Sysnative`
 * for 32-bit Node processes), never falling back to a bare `wsl.exe` lookup in CWD/PATH.
 *
 * @param {Record<string, any>} [opts]
 * @returns {string | null}
 */
export function resolveWslExePath(opts = {}) {
  if (typeof opts?.wslExe === 'string' && opts.wslExe.trim()) return opts.wslExe.trim();
  const fsOps = opts.systemRootFs || fs;
  const root = resolveAuthoritativeWindowsSystemRoot(opts.systemRootFs ? { fs: opts.systemRootFs } : {});
  if (!root) return null;
  for (const dir of ['System32', 'Sysnative']) {
    const candidate = `${root}\\${dir}\\wsl.exe`;
    try {
      if (fsOps.statSync(candidate).isFile()) return candidate;
    } catch {
      // Absent or unreadable; try next candidate or fail closed.
    }
  }
  return null;
}

/**
 * True when `parsedUrl` is a non-loopback plain `http:` URL carrying configured credentials.
 *
 * @param {URL} parsedUrl
 * @param {boolean} hasConfiguredCredentials
 * @param {Record<string, any>} [opts]
 * @returns {boolean}
 */
export function shouldBlockInsecureHttpCredentials(parsedUrl, hasConfiguredCredentials, opts = {}) {
  if (parsedUrl.protocol !== 'http:' || opts?.allowInsecureHttpCredentials || !hasConfiguredCredentials) return false;
  const hostNorm = String(parsedUrl.hostname || '').replace(/^\[|\]$/g, '').toLowerCase();
  const isLoopback =
    hostNorm === 'localhost' ||
    hostNorm === '::1' ||
    hostNorm === '0:0:0:0:0:0:0:1' ||
    /^127(?:\.\d{1,3}){3}$/.test(hostNorm);
  return !isLoopback;
}

/**
 * Resolve Windows Terminal (`wt.exe`) safely outside CWD before detached session launch.
 *
 * @param {Function} resolveCmdFn
 * @param {string | null} validCwd
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} fallbackInfo
 * @returns {{ ok: boolean, bin?: string, result?: Record<string, any> }}
 */
export function resolveSafeWindowsTerminalBin(resolveCmdFn, validCwd, opts, fallbackInfo) {
  const resolved = resolveCmdFn('wt.exe', { ...opts, cwd: validCwd });
  const resolvedPath = typeof resolved?.path === 'string' ? resolved.path.trim() : '';
  const isAbsWinExe = /^[A-Za-z]:[\\/]/.test(resolvedPath);
  if (resolved?.blockedCwdShadow || (!isAbsWinExe && !opts?.allowBareWtForTest)) {
    return {
      ok: false,
      result: {
        ok: false,
        mode: 'manual',
        terminal: null,
        ...fallbackInfo,
        error: resolved?.blockedCwdShadow
          ? 'Refused to launch wt.exe from current working directory'
          : 'Windows Terminal (wt.exe) could not be resolved on PATH',
      },
    };
  }
  return { ok: true, bin: isAbsWinExe ? resolvedPath : 'wt.exe' };
}
