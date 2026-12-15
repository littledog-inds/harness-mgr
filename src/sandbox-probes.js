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

const SANDBOX_DIR_ENV_KEYS = Object.freeze([
  'HOME',
  'USERPROFILE',
  'TMPDIR',
  'TEMP',
  'TMP',
  'XDG_CACHE_HOME',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_STATE_HOME',
  'XDG_RUNTIME_DIR',
  'APPDATA',
  'LOCALAPPDATA',
  'npm_config_cache',
  'UV_CACHE_DIR',
  'PIP_CACHE_DIR',
]);
const SANDBOX_DIR_ENV_SET = new Set(SANDBOX_DIR_ENV_KEYS.map((k) => k.toUpperCase()));
const SANDBOX_LIST_ENV_SET = new Set(['XDG_CONFIG_DIRS', 'XDG_DATA_DIRS']);

function isUncLike(p) {
  return typeof p === 'string' && (/^[/\\]{2}/.test(p) || /^\\\\\?\\UNC\\/i.test(p));
}

function isConfinedEnvPath(val, sandboxGuard) {
  if (typeof val !== 'string') return false;
  if (!val || val !== val.trim() || val.includes('\0') || isUncLike(val)) return false;
  if (!path.isAbsolute(val)) return false;
  return sandboxGuard.contains(val);
}

/**
 * Confine a child process environment's home, config, cache, state, and temporary directory
 * variables inside `sandboxGuard` (redirecting any host/unset values to `confinedDir`).
 * Fails closed (`{ ok: false }`) if explicit server `targetEnv` overrides point outside the sandbox.
 *
 * @param {Record<string, string | undefined>} childEnv
 * @param {{ contains: (target: unknown) => boolean } | null | undefined} sandboxGuard
 * @param {string | null | undefined} confinedDir
 * @param {Record<string, unknown> | null | undefined} [targetEnv]
 * @returns {{ ok: boolean, blockedKey?: string }}
 */
export function confineSandboxChildEnv(childEnv, sandboxGuard, confinedDir, targetEnv = null) {
  if (!sandboxGuard) return { ok: true };
  if (!isConfinedEnvPath(confinedDir, sandboxGuard)) return { ok: false, blockedKey: 'confinedDir' };
  const safeDir = path.resolve(String(confinedDir));

  if (targetEnv && typeof targetEnv === 'object') {
    for (const [k, raw] of Object.entries(targetEnv)) {
      const upper = k.toUpperCase();
      const val = typeof raw === 'string' ? raw : String(raw ?? '');
      if (!val) continue;
      if (SANDBOX_DIR_ENV_SET.has(upper) && !isConfinedEnvPath(val, sandboxGuard)) {
        return { ok: false, blockedKey: k };
      }
      if (SANDBOX_LIST_ENV_SET.has(upper)) {
        const parts = val.split(path.delimiter).filter(Boolean);
        if (parts.some((p) => !isConfinedEnvPath(p, sandboxGuard))) {
          return { ok: false, blockedKey: k };
        }
      }
    }
  }

  if (!childEnv || typeof childEnv !== 'object') return { ok: true };
  const isWin = process.platform === 'win32';
  const seenKeys = new Set();
  for (const k of Object.keys(childEnv)) {
    const upper = k.toUpperCase();
    const seenKey = isWin ? upper : k;
    if (SANDBOX_DIR_ENV_SET.has(upper)) {
      seenKeys.add(seenKey);
      if (!isConfinedEnvPath(childEnv[k], sandboxGuard)) {
        childEnv[k] = safeDir;
      }
    } else if (SANDBOX_LIST_ENV_SET.has(upper)) {
      seenKeys.add(seenKey);
      const raw = typeof childEnv[k] === 'string' ? childEnv[k] : '';
      const kept = raw
        .split(path.delimiter)
        .filter((p) => isConfinedEnvPath(p, sandboxGuard));
      childEnv[k] = kept.length > 0 ? kept.join(path.delimiter) : safeDir;
    } else if (upper === 'HOMEDRIVE' || upper === 'HOMEPATH') {
      delete childEnv[k];
    }
  }
  for (const canonical of [...SANDBOX_DIR_ENV_KEYS, ...SANDBOX_LIST_ENV_SET]) {
    const checkKey = isWin ? canonical.toUpperCase() : canonical;
    if (!seenKeys.has(checkKey)) {
      childEnv[canonical] = safeDir;
    }
  }
  return { ok: true };
}

function removePinnedTreeNoFollow(curDir, stageDir, counter) {
  let entries;
  try {
    entries = fs.readdirSync(curDir);
  } catch (err) {
    if (err?.code === 'ENOENT') return;
    throw err;
  }
  for (const name of entries) {
    const entryPath = path.join(curDir, name);
    let st;
    try {
      st = fs.lstatSync(entryPath, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') continue;
      throw err;
    }
    if (st.isDirectory() && !st.isSymbolicLink()) {
      if (st.ino === 0n) {
        throw new Error('Child directory has no verifiable filesystem identity');
      }
      // Move child directory into our private 0700 stage dir and re-verify identity before recursing
      // so a lingering probe descendant cannot swap a checked directory for a symlink before readdirSync.
      const subClaimed = path.join(stageDir, `sub-${counter.next++}`);
      try {
        fs.renameSync(entryPath, subClaimed);
      } catch (err) {
        if (err?.code === 'ENOENT') continue;
        throw err;
      }
      const claimedSt = fs.lstatSync(subClaimed, { bigint: true });
      if (!claimedSt.isDirectory() || claimedSt.isSymbolicLink()) {
        try { fs.unlinkSync(subClaimed); } catch (err) { if (err?.code !== 'ENOENT') throw err; }
        continue;
      }
      if (claimedSt.dev !== st.dev || claimedSt.ino !== st.ino) {
        throw new Error('Child directory identity changed during cleanup claim');
      }
      removePinnedTreeNoFollow(subClaimed, stageDir, counter);
    } else {
      try {
        fs.unlinkSync(entryPath);
      } catch (err) {
        if (err?.code !== 'ENOENT') throw err;
      }
    }
  }
  try {
    fs.rmdirSync(curDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
}

/**
 * Remove a temporary probe directory safely without following symlinks and without ever
 * deleting a directory that was replaced at the same path by another process.
 *
 * @param {string} dir
 * @param {{ dev: bigint, ino: bigint }} origStat
 * @returns {{ ok: boolean, error?: string, preservedPath?: string }}
 * @feature config-writes
 * @boundary Removes only the identity-verified temporary probe directory created by `createPrivateProbeCwd` without following symlinks or deleting replaced directories.
 */
export function cleanupIdentityCheckedDir(dir, origStat) {
  if (!origStat || typeof origStat.ino !== 'bigint' || origStat.ino === 0n) {
    return { ok: false, error: 'probe directory has no verifiable filesystem identity' };
  }
  const matchesOrig = (st) =>
    Boolean(st) &&
    st.isDirectory() &&
    !st.isSymbolicLink() &&
    st.dev === origStat.dev &&
    st.ino === origStat.ino;
  let stage = null;
  let claimed = null;
  let claimedDir = false;
  try {
    const cur = fs.lstatSync(dir, { bigint: true });
    if (!matchesOrig(cur)) return { ok: false, error: 'probe directory identity changed' };
    // Always claim into a private 0700 staging directory BEFORE removing (even when empty)
    // so a concurrent replacement between lstat and rmdir can never be removed unchecked.
    stage = fs.mkdtempSync(path.join(path.dirname(dir), '.hm-probe-rm-'));
    if (process.platform !== 'win32') {
      try { fs.chmodSync(stage, 0o700); } catch { /* Best-effort POSIX tighten. */ }
    }
    claimed = path.join(stage, 'dir');
    fs.renameSync(dir, claimed);
    claimedDir = true;
    const claimedSt = fs.lstatSync(claimed, { bigint: true });
    if (!matchesOrig(claimedSt)) {
      if (!claimedSt.isDirectory()) {
        // Atomic no-replace restore via linkSync: fails with EEXIST if a newer entry now occupies `dir`.
        try {
          fs.linkSync(claimed, dir);
          try { fs.unlinkSync(claimed); } catch { /* Best-effort cleanup of linked staging copy. */ }
          try { fs.rmdirSync(stage); } catch { /* Best-effort empty stage cleanup. */ }
          return { ok: false, error: 'probe directory replaced during cleanup claim' };
        } catch {
          return { ok: false, preservedPath: claimed, error: `probe directory replaced during cleanup claim (staged entry preserved at ${claimed})` };
        }
      }
      // Node.js has no atomic RENAME_NOREPLACE for directories; preserve the staged directory intact rather than risking overwriting a newer entry at `dir`.
      return { ok: false, preservedPath: claimed, error: `probe directory replaced during cleanup claim (staged entry preserved at ${claimed})` };
    }
    try {
      fs.rmdirSync(claimed);
    } catch (err) {
      if (err?.code !== 'ENOTEMPTY' && err?.code !== 'EEXIST' && err?.code !== 'EPERM') {
        throw err;
      }
      removePinnedTreeNoFollow(claimed, stage, { next: 0 });
    }
    try {
      fs.lstatSync(claimed, { bigint: true });
      return { ok: false, preservedPath: claimed, error: `probe directory cleanup incomplete (remaining entry at ${claimed})` };
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }
    try { fs.rmdirSync(stage); } catch { /* Best-effort empty stage cleanup. */ }
    return { ok: true };
  } catch (err) {
    if (stage && !claimedDir) {
      try { fs.rmdirSync(stage); } catch { /* Best-effort empty stage cleanup. */ }
    }
    if (!claimedDir && err?.code === 'ENOENT') return { ok: true };
    return {
      ok: false,
      ...(claimedDir && claimed ? { preservedPath: claimed } : {}),
      error: err?.message || String(err),
    };
  }
}
