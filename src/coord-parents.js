import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  hasFreshWindowsCoordParentCache,
  hasPotentialWindowsCoordEntry,
  isWindowsCoordParentSyncBlocked,
  runWithActiveWindowsCoordParent,
  runWithoutSyncWindowsCoordParent,
  warmWindowsCoordParentAsync,
  windowsCoordParent,
} from './windows-coord-parent.js';
import { isTrustedPathChain } from './posix-path-trust.js';

export const CACHE_COORD_DIR_NAME = `.hm-coord-${process.getuid?.() ?? 'user'}`;
export { runWithoutSyncWindowsCoordParent };

function validateCoordDirEntry(coordDir) {
  let st;
  try {
    st = fs.lstatSync(coordDir);
  } catch (err) {
    return { status: err?.code === 'ENOENT' ? 'missing' : 'error' };
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) {
    return { status: 'unsafe' };
  }
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    if (st.uid !== process.getuid() || (st.mode & 0o077) !== 0) {
      return { status: 'unsafe' };
    }
  }
  return { status: 'ok', path: coordDir };
}

export function tryPrepareCoordDirInParent(parentDir, create) {
  const coordDir = path.join(parentDir, CACHE_COORD_DIR_NAME);
  if (!create) {
    return validateCoordDirEntry(coordDir);
  }
  try {
    fs.mkdirSync(coordDir, { mode: 0o700 });
  } catch (err) {
    if (err?.code === 'EACCES' || err?.code === 'EPERM' || err?.code === 'EROFS') {
      return { status: 'unwritable' };
    }
    if (err?.code !== 'EEXIST') {
      return { status: 'error' };
    }
  }
  return validateCoordDirEntry(coordDir);
}

/**
 * @param {string} dir
 * @param {boolean} create
 */
function posixParent(dir, create) {
  if (!dir || !path.isAbsolute(dir)) return null;
  const uid = process.getuid();
  try {
    // Only create missing components below an existing, private namespace.
    // In particular, never create a predictable first component in a sticky temp root.
    let existing = dir;
    while (true) {
      try {
        fs.lstatSync(existing);
        break;
      } catch (err) {
        if (!create || err?.code !== 'ENOENT' || existing === '/') return null;
        existing = path.dirname(existing);
      }
    }
    if (!isTrustedPathChain(existing, uid)) return null;
    const st = fs.statSync(existing);
    if (!st.isDirectory() || st.uid !== uid || (st.mode & 0o022) !== 0) return null;
    if (existing !== dir) fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    return fs.realpathSync.native(dir);
  } catch {
    return null;
  }
}

/**
 * Select the same stable parents for lock writers and marker readers. On Windows use
 * the profile supplied by the OS, since POSIX mode bits cannot establish trust in an
 * arbitrary cache parent. Environment overrides must not redirect profile storage.
 *
 * @feature config-writes
 * @boundary Selects an ACL-checked OS account profile on Windows or a user-owned POSIX parent with protected ancestry. Never falls back to the process temp directory.
 * @param {string} rawParent
 * @param {boolean} create
 * @returns {Generator<string>}
 */
export function* coordParentCandidates(rawParent, create) {
  if (process.platform === 'win32') {
    const profile = windowsCoordParent(CACHE_COORD_DIR_NAME, create);
    if (profile) yield profile;
    return;
  }
  const primary = posixParent(rawParent, create);
  if (primary) yield primary;
  let homeDir = '';
  try {
    homeDir = os.homedir();
  } catch {
    /* A container UID with no passwd home entry still uses the validated primary parent. */
  }
  const home = homeDir ? posixParent(homeDir, false) : null;
  if (home && home !== primary) yield home;
}

/**
 * Run `fn` while caching the already-validated Windows coordination parent for the synchronous
 * lock critical section. On POSIX, runs `fn` directly.
 *
 * @template T
 * @param {string} coordDir
 * @param {() => T} fn
 * @returns {T}
 */
export function withLockedCoordParent(coordDir, fn) {
  if (process.platform !== 'win32') return fn();
  let profile = '';
  try {
    profile = os.userInfo().homedir;
  } catch {
    // Fall back to re-validating when OS account lookup fails.
    return fn();
  }
  return runWithActiveWindowsCoordParent(profile, path.dirname(coordDir), fn, coordDir);
}

/**
 * Asynchronously validate and cache the Windows coordination parent without blocking the event
 * loop. No-op on POSIX where coordination parent checks use synchronous `lstatSync`/`statSync`.
 *
 * @param {boolean} [create]
 * @param {{ signal?: AbortSignal | null, unref?: boolean }} [opts]
 * @returns {Promise<string | null>}
 */
export async function prepareCoordParentAsync(create = true, opts = {}) {
  if (process.platform !== 'win32') return null;
  return warmWindowsCoordParentAsync(CACHE_COORD_DIR_NAME, create, opts);
}

/**
 * Fast synchronous check for whether the coordination parent is ready without spawning PowerShell.
 * Always `true` on POSIX; on Windows checks the stat-verified TTL cache.
 *
 * @param {boolean} [create]
 * @returns {boolean}
 */
export function hasFreshCoordParentCache(create = true) {
  if (process.platform !== 'win32') return true;
  return hasFreshWindowsCoordParentCache(CACHE_COORD_DIR_NAME, create);
}

/**
 * Return `true` on Windows when a coordination directory may exist on disk even though no
 * verified parent was yielded (e.g. cold cache under `runWithoutSyncWindowsCoordParent`).
 */
export function isWindowsCoordMarkerPotentiallyUnreadable() {
  return process.platform === 'win32' && hasPotentialWindowsCoordEntry(CACHE_COORD_DIR_NAME);
}

/**
 * Execute `fn(deferred)` immediately when the coordination parent is ready (always on POSIX, or
 * on Windows when cached or outside a sync-blocked TUI context). When called on Windows inside a
 * sync-blocked TUI handler with a cold cache, warms asynchronously first and then invokes `fn(true)`
 * inside `runWithoutSyncWindowsCoordParent` so keypresses never run `spawnSync('powershell')`.
 *
 * @param {boolean} create
 * @param {(deferred: boolean) => void} fn
 * @param {{ onWarmupError?: () => void }} [opts]
 * @returns {Promise<void> | null} Pending Promise when deferred, or `null` when executed synchronously.
 */
export function runWithNonBlockingCoordParent(create, fn, opts = {}) {
  if (
    process.platform === 'win32' &&
    isWindowsCoordParentSyncBlocked() &&
    !hasFreshCoordParentCache(create)
  ) {
    return prepareCoordParentAsync(create, { unref: true }).then(
      (parent) => {
        if (!parent) {
          opts?.onWarmupError?.();
          return;
        }
        runWithoutSyncWindowsCoordParent(() => fn(true));
      },
      () => {
        opts?.onWarmupError?.();
      }
    );
  }
  fn(false);
  return null;
}
