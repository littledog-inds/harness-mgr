// Shared security helpers for trusted Windows executable resolution, private probe CWD,
// and non-loopback plain-HTTP credential checks. Zero runtime dependencies.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, resolveAuthoritativeWindowsSystemRoot } from './platform.js';

let ephemeralProbeDir = null;
const ownedEphemeralDirs = new Set();
let ephemeralExitHookRegistered = false;

function isSafeExistingProbeDir(dir, { maxWinLen = 240, requireStrictPrivatePosix = false } = {}) {
  if (typeof dir !== 'string' || !dir) return false;
  if (IS_WIN && dir.length >= maxWinLen) return false;
  try {
    const st = fs.lstatSync(dir);
    if (!st.isDirectory() || st.isSymbolicLink()) return false;
    if (!IS_WIN) {
      if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return false;
      const mask = requireStrictPrivatePosix ? 0o077 : 0o022;
      if ((st.mode & mask) !== 0) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function cleanupEphemeralProbeDir() {
  ephemeralProbeDir = null;
  for (const dir of ownedEphemeralDirs) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      // Best-effort cleanup of process-private probe CWD on exit.
    }
  }
  ownedEphemeralDirs.clear();
}

function getOrCreateEphemeralProbeDir() {
  if (ephemeralProbeDir && isSafeExistingProbeDir(ephemeralProbeDir, { maxWinLen: 240, requireStrictPrivatePosix: true })) {
    return ephemeralProbeDir;
  }
  const tmpBase = os.tmpdir();
  if (!IS_WIN || tmpBase.length < 220) {
    let createdDir = null;
    try {
      createdDir = fs.mkdtempSync(path.join(tmpBase, 'hm-probe-'));
      if (!IS_WIN) fs.chmodSync(createdDir, 0o700);
      if (isSafeExistingProbeDir(createdDir, { maxWinLen: 240, requireStrictPrivatePosix: true })) {
        ephemeralProbeDir = createdDir;
        ownedEphemeralDirs.add(createdDir);
        if (!ephemeralExitHookRegistered) {
          ephemeralExitHookRegistered = true;
          process.once('exit', cleanupEphemeralProbeDir);
        }
        return createdDir;
      }
      try {
        fs.rmSync(createdDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of rejected candidate dir.
      }
    } catch {
      if (createdDir) {
        try {
          fs.rmSync(createdDir, { recursive: true, force: true });
        } catch {
          // Best-effort cleanup when chmodSync/validation fails after mkdtempSync.
        }
      }
    }
  }
  const home = os.homedir();
  if (isSafeExistingProbeDir(home)) return home;
  if (IS_WIN && isSafeExistingProbeDir(tmpBase)) return tmpBase;
  return null;
}

/**
 * Return a private empty working directory for read-only subprocess version probes, avoiding
 * world-writable `os.tmpdir()` (`/tmp`) directly on POSIX, never writing into `hm` cache
 * directories during read-only probes, and staying under Windows `MAX_PATH` (`< 240` chars).
 * Returns `null` when no validated private directory is available.
 *
 * @feature subprocess
 * @boundary Enforces a non-world-writable working directory for read-only subprocess probes, using a per-process mode-`0700` empty directory (cleaned on exit) or validated explicit parent directory without touching `hm` cache dirs.
 * @param {string} [baseDir]
 * @returns {string | null}
 */
export function getPrivateProbeCwd(baseDir) {
  const explicitBase = typeof baseDir === 'string' && baseDir.trim().length > 0;
  if (explicitBase) {
    const probeDir = path.join(baseDir, 'probe-cwd');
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
        // Explicit parent absent or unsafe; fall through to validated per-process private dir.
      }
    }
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
