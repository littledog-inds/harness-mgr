import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  writeFileAtomic,
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
  isPidAlive,
  readRegularFileNoFollowSafe,
  parseLockOwner,
  acquireFileLock,
} from '../fs-safe.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { isProtectedBackupAuthPath } from '../backup-policy.js';
import {
  DOTFILES_LOCK_STALE_MS,
  DOTFILES_LOCK_TIMEOUT_MS,
  DOTFILES_RECLAIM_GUARD_STALE_MS,
  DOTFILES_STATE_VERSION,
} from './constants.js';
import {
  getBackupStoreDir,
  localCodexHome,
  resolveBackupConfigDir,
} from './deps.js';
import {
  classifyDotfilePathExclusion,
  resolvePhysicalPath,
  sha256Hex,
} from './paths.js';

/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */

export function runWithDotfilesLock(opts, fn) {
  return withDotfilesLock(resolveDotfilesEnv(opts), opts || {}, fn);
}

/**
 * Hold `<configDir>/dotfiles.lock` (exclusive create) across a whole read -> plan -> mutate -> save
 * lifecycle. A lock whose owner pid is dead is reclaimed; a lock without a readable owner record is
 * reclaimed once it is older than the stale bound. A live owner's lock is never reclaimed by age.
 *
 * @template T
 * @param {DotfileEnv} env
 * @param {Record<string, any>} opts
 * @param {() => T} fn
 * @returns {T | { lockError: string }}
 * @feature config-writes
 * @boundary Creates and removes the exclusive <configDir>/dotfiles.lock file that serializes dotfiles mutations.
 */
export function withDotfilesLock(env, opts, fn) {
  const lockPath = path.join(env.configDir, 'dotfiles.lock');
  const timeoutMs =
    Number.isFinite(Number(opts.lockTimeoutMs)) && Number(opts.lockTimeoutMs) >= 0
      ? Number(opts.lockTimeoutMs)
      : DOTFILES_LOCK_TIMEOUT_MS;
  try {
    fs.mkdirSync(env.configDir, { recursive: true });
  } catch (err) {
    // `recursive` already accepts an existing directory, so every error here is real (#557).
    return { lockError: `Failed to create the dotfiles config directory (${env.configDir}): ${err?.code || err?.message || String(err)}` };
  }

  /** @returns {{ raw: string, ino: number, stale: boolean } | null} */
  const readLock = () => {
    try {
      // The record is opened once and its type, inode and bytes all come from that descriptor.
      const read = readRegularFileNoFollowSafe(lockPath, { maxBytes: 1024 * 1024 });
      // A record too large to read in full may name a live owner, so it is never reclaimed.
      if (read.status === 'missing' || (read.status === 'ok' && read.truncated)) return null;
      let st = read.st;
      if (!st) {
        // A symlink or directory record has no readable owner and is recovered by age; an unreadable file is not.
        st = fs.lstatSync(lockPath);
        if (st.isFile()) return null;
      }
      const raw = read.raw ?? '';
      // An identified owner keeps its lock for as long as its process lives, whatever the lock's age.
      // Age-based recovery is reserved for incomplete or unreadable lock records.
      const owner = parseLockOwner(raw);
      const stale = owner ? !isPidAlive(owner.pid) : Date.now() - st.mtimeMs > DOTFILES_LOCK_STALE_MS;
      return { raw, ino: Number(st.ino), stale };
    } catch {
      return null;
    }
  };

  const guardPath = `${lockPath}.reclaim`;
  /**
   * Remove a stale lock while holding an exclusive reclaim guard, re-checking that it is still the
   * same stale record, so two contenders never unlink each other's fresh lock. Returns `false` on
   * any failure; the caller then checks its deadline, so a failed recovery never spins.
   *
   * @param {{ raw: string, ino: number }} seen
   * @returns {boolean}
   */
  const reclaimStaleLock = (seen) => {
    let guardFd = null;
    try {
      guardFd = fs.openSync(guardPath, 'wx', 0o600);
    } catch {
      // A guard left by a crashed reclaimer is dropped once it is old; the caller retries until its deadline.
      try {
        if (Date.now() - fs.lstatSync(guardPath).mtimeMs > DOTFILES_RECLAIM_GUARD_STALE_MS) fs.unlinkSync(guardPath);
      } catch {
        // Contention, not a fault: the guard vanished (ENOENT) or another reclaimer holds it open
        // (EPERM/EBUSY on Windows). The caller retries and reports a timeout at its deadline.
      }
      return false;
    }
    try {
      const again = readLock();
      if (!again || !again.stale || again.raw !== seen.raw || again.ino !== seen.ino) return false;
      fs.unlinkSync(lockPath);
      return true;
    } catch {
      return false;
    } finally {
      try {
        fs.closeSync(guardFd);
      } catch {
        // best-effort close; the reclaim outcome is already decided
      }
      try {
        fs.unlinkSync(guardPath);
      } catch {
        // A guard left behind is aged out by the stale-guard check above; it never blocks for good.
      }
    }
  };

  const lock = acquireFileLock(lockPath, {
    timeoutMs,
    retryMs: 40,
    reclaim: () => {
      const seen = readLock();
      return Boolean(seen?.stale) && reclaimStaleLock(seen);
    },
  });
  if (lock.ok !== true) {
    return {
      lockError:
        lock.reason === 'timeout'
          ? `Another hm dotfiles link/unlink is in progress (${lockPath}); try again shortly.`
          : `Failed to acquire dotfiles lock (${lockPath}): ${lock.error?.message || String(lock.error)}`,
    };
  }

  try {
    return fn();
  } finally {
    lock.release();
  }
}

/**
 * Resolve normalized environment directories and injectable filesystem/platform adapters.
 *
 * @param {Record<string, any>} [opts]
 * @returns {DotfileEnv}
 */
export function resolveDotfilesEnv(opts = {}) {
  const platform = typeof opts.platform === 'string' && opts.platform ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const fsOps = opts.fsOps || fs;

  const hasExplicitHome = typeof opts.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());

  const hasExplicitConfigDir = typeof opts.configDir === 'string' && opts.configDir.trim().length > 0;
  const configDir = hasExplicitConfigDir
    ? path.resolve(opts.configDir.trim())
    : hasExplicitHome && !(process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim())
      ? path.join(homeDir, '.config', 'harness-mgr')
      : resolveBackupConfigDir(opts);

  // `getBackupStoreDir` ignores `HM_BACKUP_DIR` when it receives a `configDir`, so only forward
  // one the caller chose (directly or through an explicit home), never the computed default.
  const backupDir =
    typeof opts.backupDir === 'string' && opts.backupDir.trim()
      ? path.resolve(opts.backupDir.trim())
      : getBackupStoreDir(hasExplicitConfigDir || hasExplicitHome ? { ...opts, configDir } : opts);

  const xdgConfigHome =
    typeof opts.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()
      ? path.resolve(opts.xdgConfigHome.trim())
      : !hasExplicitHome && !isWin && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
        ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
        : path.join(homeDir, '.config');

  const appData =
    typeof opts.appData === 'string' && opts.appData.trim()
      ? path.resolve(opts.appData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Roaming')
        : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');

  const localAppData =
    typeof opts.localAppData === 'string' && opts.localAppData.trim()
      ? path.resolve(opts.localAppData.trim())
      : hasExplicitHome
        ? path.join(homeDir, 'AppData', 'Local')
        : process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');

  const codexHome = localCodexHome(opts);
  const oneDriveDir =
    typeof opts.oneDriveDir === 'string' && opts.oneDriveDir.trim()
      ? path.resolve(opts.oneDriveDir.trim())
      : !hasExplicitHome && isWin && typeof process.env.OneDrive === 'string' && process.env.OneDrive.trim()
        ? path.resolve(process.env.OneDrive.trim())
        : '';
  const documentsDir = typeof opts.documentsDir === 'string' && opts.documentsDir.trim() ? path.resolve(opts.documentsDir.trim()) : '';

  return {
    homeDir,
    configDir,
    backupDir,
    xdgConfigHome,
    appData,
    localAppData,
    codexHome,
    ...(oneDriveDir ? { oneDriveDir } : {}),
    ...(documentsDir ? { documentsDir } : {}),
    platform,
    isWin,
    fsOps,
  };
}

/**
 * Load managed dotfiles tracking state. Only a missing file (`ENOENT`) is an empty state: an
 * existing state file that cannot be read, is not a regular file, is not a JSON object, has an
 * unsupported `schemaVersion`, or has an `entries` value that is not an object of objects returns
 * the empty state WITH `error` set; `status`, `link` and `unlink` report `ESTATE` until it is fixed.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ schemaVersion: number, sourceDir: string | null, updatedAt: string | null, entries: Record<string, any>, error: string | null }}
 */
export function loadDotfilesState(opts = {}) {
  return readDotfilesState(opts).state;
}

export function readDotfilesState(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const statePath = path.join(env.configDir, 'dotfiles-state.json');
  const empty = {
    schemaVersion: DOTFILES_STATE_VERSION,
    sourceDir: null,
    updatedAt: null,
    entries: {},
    /** @type {string | null} */
    error: null,
  };
  /** @param {string} detail */
  const fail = (detail) => ({
    state: { ...empty, error: `Dotfiles state file is unusable (${statePath}): ${detail}. Repair or remove it, then retry.` },
    expectedHash: null,
  });
  let parsed;
  let expectedHash;
  let fd = null;
  try {
    // Opened once without following a symlink; the type check and the bytes come from that descriptor.
    const consts = env.fsOps.constants || fs.constants;
    const noFollow = consts.O_NOFOLLOW || 0;
    fd = env.fsOps.openSync(statePath, consts.O_RDONLY | noFollow | (consts.O_NONBLOCK || 0));
    const opened = env.fsOps.fstatSync(fd);
    if (!opened.isFile()) return fail('not a regular file');
    // Without `O_NOFOLLOW` (Windows) the open follows a symlink, so the leaf is checked after it.
    if (noFollow === 0) {
      const leaf = env.fsOps.lstatSync(statePath);
      if (!leaf.isFile() || leaf.dev !== opened.dev || leaf.ino !== opened.ino) return fail('not a regular file');
    }
    const bytes = env.fsOps.readFileSync(fd);
    parsed = JSON.parse(bytes.toString('utf8'));
    expectedHash = sha256Hex(bytes);
  } catch (err) {
    const code = err?.code || '';
    if (code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR') return fail('not a regular file');
    if (code === 'ENOENT') {
      return lstatSafe(statePath, env.fsOps)?.isSymbolicLink() ? fail('not a regular file') : { state: empty, expectedHash: null };
    }
    return fail(err instanceof SyntaxError ? 'invalid JSON' : code || err?.message || 'read error');
  } finally {
    if (fd !== null) {
      try {
        env.fsOps.closeSync(fd);
      } catch {
        // best-effort close; the state read result is already decided
      }
    }
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return fail('not a JSON object');
  if (parsed.schemaVersion !== undefined && parsed.schemaVersion !== DOTFILES_STATE_VERSION) {
    return fail(`unsupported schemaVersion ${JSON.stringify(parsed.schemaVersion)}`);
  }
  const isPlainObject = (/** @type {unknown} */ v) => Boolean(v) && typeof v === 'object' && !Array.isArray(v);
  if (parsed.entries !== undefined && !isPlainObject(parsed.entries)) return fail('`entries` is not an object');
  const entries = parsed.entries || {};
  if (Object.values(entries).some((rec) => !isPlainObject(rec))) return fail('`entries` holds a non-object record');
  return {
    expectedHash,
    state: {
      schemaVersion: DOTFILES_STATE_VERSION,
      sourceDir: typeof parsed.sourceDir === 'string' && parsed.sourceDir.trim() ? parsed.sourceDir : null,
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : null,
      entries,
      error: null,
    },
  };
}

/**
 * Atomically persist dotfiles tracking state to `<configDir>/dotfiles-state.json` (mode `0600`).
 *
 * @param {{ schemaVersion?: number, sourceDir?: string | null, updatedAt?: string | null, entries: Record<string, any> }} state
 * @param {string | null} expectedHash
 * @param {Record<string, any>} [opts]
 * @feature config-writes
 * @boundary Atomically writes <configDir>/dotfiles-state.json with mode 0600.
 */
export function saveDotfilesState(state, expectedHash, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const statePath = path.join(env.configDir, 'dotfiles-state.json');
  const payload = {
    schemaVersion: DOTFILES_STATE_VERSION,
    sourceDir: state.sourceDir || null,
    updatedAt: new Date().toISOString(),
    entries: state.entries || {},
  };
  try {
    writeFileAtomic(statePath, JSON.stringify(payload, null, 2) + '\n', {
      mode: 0o600,
      tmpPrefix: '.dotfiles-state',
      expectedHash,
      fsOps: env.fsOps,
      platform: env.platform,
    });
    return null;
  } catch (err) {
    if (err?.code !== 'ECONFLICT') throw err;
    return err.message;
  }
}

/**
 * Physical roots a host dotfile's symlink referent may live in: the host roots plus the tracked
 * dotfiles source repository (managed links legitimately point there).
 *
 * @param {DotfileEnv} env
 * @param {Record<string, any>} [opts]
 * @returns {string[]}
 */
export function getApprovedReferentRoots(env, opts = {}) {
  const lexical = [env.homeDir, env.configDir, env.xdgConfigHome, env.appData, env.localAppData, env.codexHome];
  const tracked = loadDotfilesState(opts).sourceDir;
  if (tracked && !isRemoteOrWslUncPath(tracked)) lexical.push(tracked);
  const roots = [];
  for (const root of lexical) {
    if (!root || isProtectedBackupAuthPath(root)) continue;
    const phys = resolvePhysicalPath(root, env.fsOps);
    if (!phys || isProtectedBackupAuthPath(phys)) continue;
    if (!roots.includes(phys)) roots.push(phys);
  }
  return roots.sort((a, b) => b.length - a.length);
}

/**
 * Resolve every symlink of an existing host path and verify the PHYSICAL referent: it must stay
 * inside an approved root and pass the same path exclusion checks as the lexical path.
 *
 * @param {string} hostPath
 * @param {DotfileEnv} env
 * @param {string[]} approvedRoots
 * @returns {{ ok: true, realPath: string } | { ok: false, reason: string }}
 */
export function resolveApprovedReferent(hostPath, env, approvedRoots) {
  if (isProtectedBackupAuthPath(hostPath)) return { ok: false, reason: 'protected-auth' };
  const real = realpathSafe(hostPath, env.fsOps);
  if (!real) return { ok: false, reason: lstatSafe(hostPath, env.fsOps) ? 'broken-symlink' : 'not-found' };
  if (isRemoteOrWslUncPath(real)) return { ok: false, reason: 'remote-unc' };
  if (isProtectedBackupAuthPath(real)) return { ok: false, reason: 'protected-auth' };
  const root = approvedRoots.find((r) => isPathInsideDir(real, r, env.platform));
  if (!root) return { ok: false, reason: 'symlink-escape' };
  const tail = path.relative(root, real);
  if (tail) {
    const excl = classifyDotfilePathExclusion(path.join(path.sep, tail));
    if (excl) return { ok: false, reason: excl };
  }
  return { ok: true, realPath: real };
}
