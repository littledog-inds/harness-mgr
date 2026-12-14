import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runWithActiveWindowsCoordParent, windowsCoordParent } from './windows-coord-parent.js';
import { isTrustedPathChain } from './posix-path-trust.js';

export const CACHE_COORD_DIR_NAME = `.hm-coord-${process.getuid?.() ?? 'user'}`;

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
  const home = posixParent(os.homedir(), false);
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
  return runWithActiveWindowsCoordParent(profile, path.dirname(coordDir), fn);
}
