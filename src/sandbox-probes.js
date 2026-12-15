// Sandbox-confined real probes (#627). A sandbox session (`HM_SANDBOX_ROOT`, #443) normally skips
// host probes and takes "installed" from its fixtures. With `HM_SANDBOX_PROBES=1` as well, the
// binary, npm-global, language-server and doctor-fixer probes run for real, but only on paths whose
// real location is inside the sandbox root.

import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir, realpathSafe } from './fs-safe.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';

/**
 * Return `<CARGO_HOME>/bin` when `CARGO_HOME` is configured as an absolute path in `env`, else `null`.
 * @param {Record<string, string | undefined>} env
 * @param {boolean} isWin
 * @returns {string | null}
 */
export function getConfiguredCargoBinDir(env, isWin) {
  const raw = isWin ? getEnvCaseInsensitive(env, 'CARGO_HOME') : env?.CARGO_HOME;
  const dir = typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  if (!dir) return null;
  if (isWin ? !path.win32.isAbsolute(dir) : !path.isAbsolute(dir)) return null;
  return isWin ? path.win32.join(dir, 'bin') : path.join(dir, 'bin');
}

const TRUTHY_RE = /^(?:1|true|yes)$/i;

/** Marker embedded in Fuzz Monkey blocked-PM stubs so confined discovery treats them as absent. */
export const SANDBOX_BLOCKED_STUB_MARKER = 'not available in this package-manager profile (Fuzz Monkey downlevel)';

/**
 * True when `candidate` is a small Fuzz Monkey blocked-PM stub inside an active sandbox. Confined
 * discovery treats marked blocked stubs as absent so prerequisite plans still fire while the stub
 * shadows any host copy on PATH and exits 127 if executed.
 *
 * @param {string} candidate
 * @param {any} [fsOps]
 * @returns {boolean}
 */
export function isSandboxBlockedStub(candidate, fsOps = fs) {
  if (typeof candidate !== 'string' || !candidate) return false;
  if (typeof fsOps.openSync === 'function' && typeof fsOps.fstatSync === 'function' && typeof fsOps.readSync === 'function') {
    let fd;
    try {
      fd = fsOps.openSync(candidate, fs.constants.O_RDONLY);
    } catch {
      return false;
    }
    try {
      const st = fsOps.fstatSync(fd);
      if (!st.isFile() || st.size <= 0 || st.size > 4096) return false;
      const buf = Buffer.alloc(st.size);
      const n = fsOps.readSync(fd, buf, 0, buf.length, 0);
      return buf.subarray(0, n).toString('utf8').includes(SANDBOX_BLOCKED_STUB_MARKER);
    } catch {
      return false;
    } finally {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort close on read-only probe fd.
      }
    }
  }
  try {
    if (typeof fsOps.readFileSync !== 'function') return false;
    const text = String(fsOps.readFileSync(candidate, 'utf8'));
    return text.length > 0 && text.length <= 4096 && text.includes(SANDBOX_BLOCKED_STUB_MARKER);
  } catch {
    return false;
  }
}

const SANDBOX_OS_PKG_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9.+_@-]{0,127}$/;
const SANDBOX_OS_MANAGERS = new Set(['apt', 'dnf', 'yum', 'zypper', 'rpm', 'pacman', 'apk', 'snap', 'nix', 'port']);

/**
 * Load the optional sandbox-confined OS package-ownership map (`HM_SANDBOX_OS_PKG_OWNERS`) when
 * confined real probes are active. Returns `null` outside confined sandboxes or on invalid paths.
 *
 * @param {Record<string, string | undefined>} env
 * @param {{ contains: (target: unknown) => boolean } | null} guard
 * @param {(filePath: string) => any} readJson
 * @returns {Map<string, { manager: string, packageName: string | null }> | null}
 */
export function loadSandboxOsPkgOwners(env, guard, readJson) {
  if (!guard) return null;
  const ownersFile = String(env?.HM_SANDBOX_OS_PKG_OWNERS || '').trim();
  if (!ownersFile || !path.isAbsolute(ownersFile) || !guard.contains(ownersFile)) return null;
  const parsed = readJson(ownersFile);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  /** @type {Map<string, { manager: string, packageName: string | null }>} */
  const map = new Map();
  for (const [rawKey, entry] of Object.entries(parsed)) {
    if (typeof rawKey !== 'string' || !rawKey.startsWith('/') || rawKey.includes('\0')) continue;
    const normKey = path.posix.normalize(rawKey);
    if (!guard.contains(normKey)) continue;
    const mgr = typeof entry?.manager === 'string' ? entry.manager.trim() : '';
    const pkg = typeof entry?.packageName === 'string' && SANDBOX_OS_PKG_NAME_RE.test(entry.packageName) ? entry.packageName : null;
    if (SANDBOX_OS_MANAGERS.has(mgr)) map.set(normKey, { manager: mgr, packageName: pkg });
  }
  return map;
}

/**
 * Look up a sandbox binary in the confined ownership map (checking both lexical and resolved paths).
 *
 * @param {Map<string, { manager: string, packageName: string | null }> | null} ownersMap
 * @param {{ contains: (target: unknown) => boolean } | null} guard
 * @param {string} posixPath
 * @param {(p: string) => string} realpathSyncFn
 * @returns {{ manager: string, packageName: string | null } | null}
 */
export function resolveSandboxOsPkgOwner(ownersMap, guard, posixPath, realpathSyncFn) {
  if (!ownersMap || !guard || !guard.contains(posixPath)) return null;
  const direct = ownersMap.get(posixPath);
  if (direct) return direct;
  try {
    const rawReal = realpathSyncFn(posixPath);
    if (typeof rawReal === 'string' && rawReal.startsWith('/')) {
      const real = path.posix.normalize(rawReal);
      if (guard.contains(real)) return ownersMap.get(real) || null;
    }
  } catch {
    // Broken or missing symlink target simply has no sandbox package owner.
  }
  return null;
}

/**
 * The confinement guard for confined real probes, or `null` when they are off: no sandbox root,
 * `HM_SANDBOX_PROBES` unset, or a root that is relative, missing, or a filesystem root.
 *
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ root: string, realRoot: string, contains: (target: unknown) => boolean } | null}
 */
export function getSandboxProbeGuard(env = process.env) {
  const root = String(env?.HM_SANDBOX_ROOT || '').trim();
  if (!root || !TRUTHY_RE.test(String(env?.HM_SANDBOX_PROBES || '').trim())) return null;
  if (!path.isAbsolute(root) || root.includes('\0')) return null;
  const realRoot = realpathSafe(root);
  if (!realRoot || realRoot === path.parse(realRoot).root) return null;
  const lexicalRoot = path.resolve(root);
  return {
    root: lexicalRoot,
    realRoot,
    contains: (target) => isConfinedToSandbox(target, lexicalRoot, realRoot),
  };
}

/**
 * True when `target` is inside the root both as written and as resolved on disk. A path that does
 * not exist yet is judged by its nearest existing ancestor, so a link cannot send a later read or
 * write outside the root.
 *
 * @param {unknown} target
 * @param {string} lexicalRoot
 * @param {string} realRoot
 * @returns {boolean}
 */
export function isConfinedToSandbox(target, lexicalRoot, realRoot) {
  if (typeof target !== 'string' || !target || target.includes('\0') || !path.isAbsolute(target)) return false;
  const resolved = path.resolve(target);
  if (!isPathInsideDir(resolved, lexicalRoot) && !isPathInsideDir(resolved, realRoot)) return false;
  let probe = resolved;
  const rest = [];
  for (;;) {
    const real = realpathSafe(probe);
    if (real) return isPathInsideDir(path.join(real, ...rest), realRoot);
    const parent = path.dirname(probe);
    if (parent === probe) return false;
    rest.unshift(path.basename(probe));
    probe = parent;
  }
}
