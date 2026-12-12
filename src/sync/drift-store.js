// Bidirectional hash-guarded drift protection store, locked baseline merging,
// symlink-safe project path validation, redacted diff previews, and verified pre-mutation backups (Issue #289).

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN, getConfigDir } from '../platform.js';
import {
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
  writeFileAtomic,
  isPidAlive,
  parseLockOwner,
  acquireFileLock,
} from '../fs-safe.js';
import { computeLineDiff, renderSideBySideDiff, renderUnifiedDiff } from '../diff.js';
import { redactSecretsText } from '../redaction.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';

export const SYNC_BASELINES_SCHEMA_VERSION = 1;
export const SYNC_BASELINES_FILENAME = 'sync-baselines.json';
export const MAX_SYNC_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const VALID_DRIFT_POLICIES = Object.freeze(['keep-local', 'pull', 'overwrite']);

const LOCK_TIMEOUT_MS = 5000;
const STALE_LOCK_MS = 30_000;

const BACKUP_MOD_URL = new URL('../backup.js', import.meta.url);
/** @type {any} */
let cachedBackupMod = null;

async function loadBackupMod() {
  if (!cachedBackupMod) {
    cachedBackupMod = await import(BACKUP_MOD_URL.href);
  }
  return cachedBackupMod;
}

const DRIFT_POLICY_ALIASES = Object.freeze({
  'keep-local': 'keep-local',
  keep: 'keep-local',
  local: 'keep-local',
  pull: 'pull',
  overwrite: 'overwrite',
  force: 'overwrite',
});

/**
 * Normalize an `--on-drift` value into one of `'keep-local' | 'pull' | 'overwrite'`, or `null` if invalid.
 *
 * @param {unknown} raw
 * @returns {'keep-local' | 'pull' | 'overwrite' | null}
 */
export function normalizeDriftPolicy(raw) {
  if (typeof raw !== 'string') return null;
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (key === 'keep-local' || key === 'pull' || key === 'overwrite') {
    return key;
  }
  return null;
}

/**
 * Parse an interactive drift prompt answer (`[K]eep local / [P]ull / [O]verwrite`).
 * Empty or null defaults safely to `'keep-local'`.
 *
 * @param {string | null | undefined} answer
 * @returns {'keep-local' | 'pull' | 'overwrite' | null}
 */
export function parseInteractiveDriftAnswer(answer) {
  if (answer === null || answer === undefined) return 'keep-local';
  const norm = String(answer).trim().toLowerCase();
  if (!norm || norm === 'k') return 'keep-local';
  if (norm === 'p') return 'pull';
  if (norm === 'o') return 'overwrite';
  if (Object.prototype.hasOwnProperty.call(DRIFT_POLICY_ALIASES, norm)) {
    return DRIFT_POLICY_ALIASES[/** @type {keyof typeof DRIFT_POLICY_ALIASES} */ (norm)];
  }
  return null;
}

/**
 * Compute lowercase hex SHA-256 hash of a UTF-8 string or Buffer.
 *
 * @param {string | Buffer | Uint8Array} data
 * @returns {string}
 */
export function sha256Hex(data) {
  const buf = Buffer.isBuffer(data)
    ? data
    : data instanceof Uint8Array
      ? Buffer.from(data.buffer, data.byteOffset, data.byteLength)
      : Buffer.from(String(data ?? ''), 'utf8');
  return crypto.createHash('sha256').update(buf).digest('hex');
}

/**
 * Normalize an absolute file path for use as a stable baseline map key.
 * Case-insensitive on Windows, exact on POSIX.
 *
 * @param {string} absPath
 * @returns {string}
 */
export function normalizeBaselineKey(absPath) {
  const resolved = path.resolve(String(absPath || ''));
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

/**
 * Decide whether two paths name the SAME file on disk, so a sync target that aliases the canonical
 * source (e.g. `claude.md` vs `CLAUDE.md` on case-insensitive macOS/Windows volumes, or a hardlink)
 * is never rendered over its own source. Compares filesystem identity (`dev`/`ino`) when both exist,
 * then falls back to realpath plus case-folding on platforms whose default volumes fold case.
 *
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
export function isSameFilePath(pathA, pathB) {
  const a = path.resolve(String(pathA || ''));
  const b = path.resolve(String(pathB || ''));
  if (a === b) return true;
  /** @param {string} p @returns {any} the stats, `'missing'` (ENOENT), or `null` when unreadable for another reason */
  const statOrMissing = (p) => {
    try {
      return fs.statSync(p, { bigint: true });
    } catch (err) {
      return /** @type {any} */ (err)?.code === 'ENOENT' ? 'missing' : null;
    }
  };
  const sa = statOrMissing(a);
  const sb = statOrMissing(b);
  // One path exists and the other does not: they cannot name the same file. On a volume that folds
  // case, both spellings of one file exist; so this is a case-sensitive volume (or a different file).
  if ((sa === 'missing') !== (sb === 'missing') && sa !== null && sb !== null) return false;
  if (sa && sb && sa !== 'missing' && sb !== 'missing' && sa.ino !== 0n && sb.ino !== 0n) {
    // Both exist with real inode numbers: identity is authoritative (also correct on case-sensitive volumes).
    return sa.dev === sb.dev && sa.ino === sb.ino;
  }
  const ra = realpathSafe(a) || a;
  const rb = realpathSafe(b) || b;
  if (ra === rb) return true;
  const foldsCase = IS_WIN || process.platform === 'darwin';
  return foldsCase && ra.toLowerCase() === rb.toLowerCase();
}

/**
 * Check rendered sync output against the {@link MAX_SYNC_FILE_BYTES} reader limit, so sync never
 * writes (or previews as successful) a file that the next sync run would refuse to read back.
 *
 * @param {string | null | undefined} content
 * @param {string} label
 * @returns {string | null} error message, or `null` when within the limit
 */
export function checkSyncOutputSize(content, label) {
  if (typeof content !== 'string') return null;
  const bytes = Buffer.byteLength(content, 'utf8');
  if (bytes <= MAX_SYNC_FILE_BYTES) return null;
  return `Rendered output for ${label} is ${bytes} bytes, exceeding the ${MAX_SYNC_FILE_BYTES}-byte sync safety limit; refusing to write it.`;
}

/**
 * Resolve the path to `sync-baselines.json` inside `hm`'s config/state directory.
 *
 * @param {{ baselinesPath?: string, configDir?: string }} [opts]
 * @returns {string}
 */
export function resolveSyncBaselinesPath(opts = {}) {
  if (typeof opts?.baselinesPath === 'string' && opts.baselinesPath.trim()) {
    return path.resolve(opts.baselinesPath.trim());
  }
  if (typeof opts?.configDir === 'string' && opts.configDir.trim()) {
    return path.join(path.resolve(opts.configDir.trim()), SYNC_BASELINES_FILENAME);
  }
  if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
    return path.join(path.resolve(process.env.HM_CONFIG_DIR.trim()), SYNC_BASELINES_FILENAME);
  }
  return path.join(path.resolve(getConfigDir()), SYNC_BASELINES_FILENAME);
}

/**
 * Single-FD safe UTF-8 file reader rejecting symlinks, non-regular files, and oversized files.
 *
 * @param {string} filePath
 * @param {{ maxBytes?: number, allowSymlink?: boolean }} [opts]
 * @returns {{
 *   ok: boolean,
 *   exists: boolean,
 *   content: string | null,
 *   sha256: string | null,
 *   sizeBytes: number,
 *   mode: number | null,
 *   code: string | null,
 *   error: string | null,
 * }}
 */
const strictUtf8Decoder = new TextDecoder('utf-8', { fatal: true });

/**
 * @param {Buffer} buf
 * @returns {string | null} why `buf` is not UTF-8 text, or `null` when it is
 */
function findUtf8TextProblem(buf) {
  if (buf.length >= 2 && ((buf[0] === 0xff && buf[1] === 0xfe) || (buf[0] === 0xfe && buf[1] === 0xff))) {
    return 'UTF-16 byte order mark; save the file as UTF-8';
  }
  if (buf.includes(0)) return 'embedded NUL byte';
  try {
    strictUtf8Decoder.decode(buf);
  } catch {
    return 'invalid UTF-8 byte sequence';
  }
  return null;
}

export function readFileUtf8Safe(filePath, opts = {}) {
  const maxBytes =
    Number.isFinite(opts?.maxBytes) && Number(opts.maxBytes) > 0
      ? Math.floor(Number(opts.maxBytes))
      : MAX_SYNC_FILE_BYTES;
  const allowSymlink = Boolean(opts?.allowSymlink);

  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { ok: false, exists: false, content: null, sha256: null, sizeBytes: 0, mode: null, code: 'EINVAL', error: 'Invalid file path' };
  }

  if (!allowSymlink) {
    const lst = lstatSafe(filePath);
    if (lst && lst.isSymbolicLink()) {
      return {
        ok: false,
        exists: true,
        content: null,
        sha256: null,
        sizeBytes: 0,
        mode: null,
        code: 'ELOOP',
        error: `Refused symlink target: ${filePath}`,
      };
    }
  }

  const openFlags =
    fs.constants.O_RDONLY |
    (!allowSymlink && typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0) |
    (typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0);

  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return {
        ok: false,
        exists: true,
        content: null,
        sha256: null,
        sizeBytes: 0,
        mode: null,
        code: 'EISDIR',
        error: `Path is not a regular file: ${filePath}`,
      };
    }
    if (st.size > maxBytes) {
      return {
        ok: false,
        exists: true,
        content: null,
        sha256: null,
        sizeBytes: st.size,
        mode: null,
        code: 'EFBIG',
        error: `File exceeds ${maxBytes}-byte safety limit: ${filePath}`,
      };
    }
    const buf = Buffer.allocUnsafe(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    const slice = offset === buf.length ? buf : buf.subarray(0, offset);
    // Text only: a UTF-16 file (BOM), an embedded NUL or any invalid UTF-8 sequence is refused. Decoded
    // leniently, it would be distributed to every target as U+FFFD garbage with a valid-looking hash.
    const encodingProblem = findUtf8TextProblem(slice);
    if (encodingProblem) {
      return {
        ok: false,
        exists: true,
        content: null,
        sha256: null,
        sizeBytes: slice.length,
        mode: null,
        code: 'INVALID_ENCODING',
        error: `File is not valid UTF-8 text (${encodingProblem}): ${filePath}`,
      };
    }
    const content = slice.toString('utf8');
    const mode = !IS_WIN && typeof st.mode === 'number' ? (st.mode & 0o777) : null;
    return {
      ok: true,
      exists: true,
      content,
      sha256: sha256Hex(slice),
      sizeBytes: slice.length,
      mode,
      code: null,
      error: null,
    };
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, exists: false, content: null, sha256: null, sizeBytes: 0, mode: null, code: null, error: null };
    }
    return {
      ok: false,
      exists: err?.code !== 'ENOENT',
      content: null,
      sha256: null,
      sizeBytes: 0,
      mode: null,
      code: err?.code || 'EIO',
      error: err?.message || String(err),
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Load persisted SHA-256 sync baselines from `sync-baselines.json`.
 * Never mutates disk; surfaces read/parse/size errors via `ok: false` so an unreadable or oversized
 * baseline store is never silently reset and overwritten.
 *
 * @param {{ baselinesPath?: string, configDir?: string }} [opts]
 * @returns {{
 *   ok: boolean,
 *   code: string | null,
 *   error: string | null,
 *   schemaVersion: number,
 *   filePath: string,
 *   entries: Record<string, {
 *     path: string,
 *     kind: string,
 *     targetId: string,
 *     sourcePath: string,
 *     sha256: string,
 *     updatedAt: string,
 *     servers?: string[],
 *     managedServers?: string[],
 *   }>,
 * }}
 */
export function loadSyncBaselines(opts = {}) {
  const filePath = resolveSyncBaselinesPath(opts);
  /** @type {Record<string, any>} */
  const entries = Object.create(null);
  const read = readFileUtf8Safe(filePath, { maxBytes: MAX_SYNC_FILE_BYTES, allowSymlink: false });
  if (!read.ok) {
    return {
      ok: false,
      code: read.code || 'BASELINE_READ_ERROR',
      error: `Failed to load sync baselines (${filePath}): ${read.error || 'unreadable file'}`,
      schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
      filePath,
      entries,
    };
  }
  if (!read.exists) {
    return {
      ok: true,
      code: null,
      error: null,
      schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
      filePath,
      entries,
    };
  }
  if (typeof read.content === 'string') {
    let parsed;
    try {
      parsed = JSON.parse(read.content);
    } catch (err) {
      return {
        ok: false,
        code: 'BASELINE_CORRUPT',
        error: `Sync baseline store is invalid JSON (${filePath}): ${err?.message || 'parse error'}`,
        schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
        filePath,
        entries,
      };
    }
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || !parsed.entries || typeof parsed.entries !== 'object' || Array.isArray(parsed.entries)) {
      return {
        ok: false,
        code: 'BASELINE_CORRUPT',
        error: `Sync baseline store has invalid schema (${filePath}).`,
        schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
        filePath,
        entries,
      };
    }
    for (const [key, val] of Object.entries(parsed.entries)) {
      if (key === '__proto__' || key === 'constructor' || key === 'prototype') continue;
      if (!val || typeof val !== 'object' || Array.isArray(val)) continue;
      if (typeof val.sha256 !== 'string' || !/^[0-9a-f]{64}$/i.test(val.sha256)) continue;
      const normKey = normalizeBaselineKey(typeof val.path === 'string' && val.path ? val.path : key);
      entries[normKey] = {
        path: typeof val.path === 'string' && val.path ? path.resolve(val.path) : path.resolve(key),
        kind: typeof val.kind === 'string' ? val.kind : 'unknown',
        targetId: typeof val.targetId === 'string' ? val.targetId : '',
        sourcePath: typeof val.sourcePath === 'string' ? val.sourcePath : '',
        sha256: val.sha256.toLowerCase(),
        updatedAt: typeof val.updatedAt === 'string' ? val.updatedAt : '',
        ...(Array.isArray(val.servers) ? { servers: val.servers.filter((n) => typeof n === 'string') } : {}),
        ...(Array.isArray(val.managedServers)
          ? { managedServers: val.managedServers.filter((n) => typeof n === 'string') }
          : {}),
        ...sanitizeServerHashes(val.serverHashes),
      };
    }
  }
  return {
    ok: true,
    code: null,
    error: null,
    schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
    filePath,
    entries,
  };
}

/**
 * Look up a baseline entry by target path.
 *
 * @param {{ entries?: Record<string, any> }} store
 * @param {string} targetPath
 */
export function getBaselineEntry(store, targetPath) {
  if (!store || !store.entries || typeof targetPath !== 'string' || !targetPath) return null;
  const key = normalizeBaselineKey(targetPath);
  return Object.prototype.hasOwnProperty.call(store.entries, key) ? store.entries[key] : null;
}

/**
 * Record/update a target's SHA-256 baseline entry in-memory.
 *
 * @param {{ entries: Record<string, any> }} store
 * @param {string} targetPath
 * @param {{ kind: string, targetId: string, sourcePath: string, sha256: string, updatedAt?: string, servers?: string[], managedServers?: string[], serverHashes?: Record<string, string> }} meta
 */
export function setBaselineEntry(store, targetPath, meta) {
  const absPath = path.resolve(targetPath);
  const key = normalizeBaselineKey(absPath);
  store.entries[key] = {
    path: absPath,
    kind: String(meta.kind || 'unknown'),
    targetId: String(meta.targetId || ''),
    sourcePath: meta.sourcePath ? path.resolve(meta.sourcePath) : '',
    sha256: String(meta.sha256 || '').toLowerCase(),
    updatedAt: meta.updatedAt || new Date().toISOString(),
    ...(Array.isArray(meta.servers) ? { servers: meta.servers.filter((n) => typeof n === 'string') } : {}),
    ...(Array.isArray(meta.managedServers)
      ? { managedServers: meta.managedServers.filter((n) => typeof n === 'string') }
      : {}),
    ...sanitizeServerHashes(meta.serverHashes),
  };
}

/**
 * Keep only well-formed `name -> sha256` pairs of a baseline's per-server hashes.
 *
 * @param {unknown} val
 * @returns {{ serverHashes?: Record<string, string> }}
 */
function sanitizeServerHashes(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return {};
  return {
    serverHashes: Object.fromEntries(
      Object.entries(val)
        .filter(([, h]) => typeof h === 'string' && /^[0-9a-f]{64}$/i.test(h))
        .map(([n, h]) => [n, String(h).toLowerCase()])
    ),
  };
}

/**
 * A baseline lock is stale when its recorded owner PID is dead, or when it is unparseable and old.
 *
 * @param {string} lockPath
 * @returns {boolean}
 */
function isBaselinesLockStale(lockPath) {
  try {
    const read = readFileUtf8Safe(lockPath, { maxBytes: 4096, allowSymlink: false });
    if (!read.ok || !read.exists || typeof read.content !== 'string') return false;
    const owner = parseLockOwner(read.content);
    if (owner) return !isPidAlive(owner.pid);
    const st = lstatSafe(lockPath);
    return Boolean(st) && Date.now() - st.mtimeMs >= STALE_LOCK_MS;
  } catch {
    return false;
  }
}

/**
 * Remove a stale baseline lock while holding an exclusive `<lock>.recover` marker, re-checking
 * staleness under that marker. Two processes that both saw the same stale lock therefore cannot
 * both unlink: the second one re-reads the first one's FRESH lock and leaves it alone.
 *
 * @param {string} lockPath
 * @param {number} createFlags
 * @returns {boolean} `true` when the stale lock was removed by this process
 * @feature config-writes
 * @boundary Removes a stale sync baseline lock while holding an exclusive recovery marker.
 */
function recoverStaleBaselinesLock(lockPath, createFlags) {
  const recoverPath = `${lockPath}.recover`;
  try {
    fs.closeSync(fs.openSync(recoverPath, createFlags, 0o600));
  } catch (err) {
    if (err?.code === 'EEXIST') {
      // A recoverer that crashed mid-recovery leaves the marker behind. Retire an OLD marker by
      // atomic rename to a unique tomb, so exactly one process removes it; put a fresh one back.
      const st = lstatSafe(recoverPath);
      if (st && Date.now() - st.mtimeMs >= STALE_LOCK_MS) {
        const tomb = `${recoverPath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
        try {
          fs.renameSync(recoverPath, tomb);
          const tombSt = lstatSafe(tomb);
          if (tombSt && Date.now() - tombSt.mtimeMs < STALE_LOCK_MS) {
            try { fs.linkSync(tomb, recoverPath); } catch {}
          }
          fs.unlinkSync(tomb);
        } catch {}
      }
    }
    return false;
  }
  try {
    if (!isBaselinesLockStale(lockPath)) return false;
    fs.unlinkSync(lockPath);
    return true;
  } catch {
    return false;
  } finally {
    try { fs.unlinkSync(recoverPath); } catch {}
  }
}

/**
 * Execute `fn` while holding an exclusive lockfile next to `sync-baselines.json`.
 *
 * @template T
 * @param {string} filePath
 * @param {() => T} fn
 * @returns {{ ok: boolean, value?: T, error?: string }}
 * @feature config-writes
 * @boundary Creates and removes the exclusive lockfile next to sync-baselines.json.
 */
function withBaselinesLock(filePath, fn) {
  const dir = path.dirname(filePath);
  const dirLst = lstatSafe(dir);
  if (dirLst) {
    if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) {
      return { ok: false, error: `Refused symlinked or non-directory config dir: ${dir}` };
    }
  } else {
    try {
      fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    } catch (err) {
      if (err?.code !== 'EEXIST') {
        return { ok: false, error: err?.message || String(err) };
      }
    }
  }

  const lockPath = path.join(dir, `.${path.basename(filePath)}.lock`);
  const createFlags =
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    fs.constants.O_WRONLY |
    (typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0);

  const lock = acquireFileLock(lockPath, {
    timeoutMs: LOCK_TIMEOUT_MS,
    retryMs: 20,
    // Stale dead-PID lock reclamation is serialized, so a fresh lock is never unlinked.
    reclaim: () => isBaselinesLockStale(lockPath) && recoverStaleBaselinesLock(lockPath, createFlags),
  });
  if (lock.ok !== true) {
    return {
      ok: false,
      error:
        lock.reason === 'timeout'
          ? `Timed out waiting for baseline store lock: ${lockPath}`
          : lock.error?.message || String(lock.error),
    };
  }

  try {
    return { ok: true, value: fn() };
  } finally {
    lock.release();
  }
}

/**
 * Run `fn` while holding the sync commit lock (the baseline-store lockfile). A sync holds it across
 * its WHOLE commit section: final hash recheck -> source/target writes -> baseline update. Two sync
 * processes therefore never interleave: the second one rechecks hashes only after the first one
 * finished, sees the changed files, and stops with `CONCURRENT_MODIFICATION` instead of discarding
 * the first one's writes. Inside `fn`, call `updateSyncBaselines(..., { lockHeld: true })`.
 *
 * @template T
 * @param {{ baselinesPath?: string, configDir?: string }} opts
 * @param {() => T} fn must be synchronous
 * @returns {{ ok: boolean, value?: T, error?: string }}
 */
export function withSyncCommitLock(opts, fn) {
  return withBaselinesLock(resolveSyncBaselinesPath(opts || {}), fn);
}

function serializeBaselinesBounded(entries, filePath) {
  const sortedEntries = {};
  for (const k of Object.keys(entries || {}).sort()) {
    sortedEntries[k] = entries[k];
  }
  const payload =
    JSON.stringify(
      {
        schemaVersion: SYNC_BASELINES_SCHEMA_VERSION,
        entries: sortedEntries,
      },
      null,
      2
    ) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > MAX_SYNC_FILE_BYTES) {
    return {
      ok: false,
      payload: null,
      error: `Refused to persist sync baselines exceeding ${MAX_SYNC_FILE_BYTES}-byte safety limit (${filePath}).`,
    };
  }
  return { ok: true, payload, error: null };
}

/**
 * Atomically merge ONLY the `updates` from the current run into `sync-baselines.json` under an
 * exclusive lockfile so concurrent syncs in different projects never overwrite each other's entries.
 *
 * @param {Array<{ path: string, kind: string, targetId: string, sourcePath: string, sha256: string, updatedAt?: string, servers?: string[], managedServers?: string[], serverHashes?: Record<string, string> }>} updates
 * @param {{ baselinesPath?: string, configDir?: string, lockHeld?: boolean, removePaths?: string[] }} [opts] `lockHeld`: the caller
 *   already holds the lock through `withSyncCommitLock` (the lock is not re-entrant); `removePaths`: target
 *   paths whose baseline entries are deleted in the same atomic write (pruned sync targets)
 * @returns {{ ok: boolean, filePath: string, error?: string }}
 * @feature config-writes
 * @boundary Atomically merges baseline updates into sync-baselines.json under the lock.
 */
export function updateSyncBaselines(updates, opts = {}) {
  const filePath = resolveSyncBaselinesPath(opts);
  const removePaths = Array.isArray(opts.removePaths)
    ? opts.removePaths.filter((p) => typeof p === 'string' && p)
    : [];
  if ((!Array.isArray(updates) || updates.length === 0) && removePaths.length === 0) {
    return { ok: true, filePath };
  }

  const merge = () => {
    const fileLst = lstatSafe(filePath);
    if (fileLst && fileLst.isSymbolicLink()) {
      return { ok: false, filePath, error: `Refused symlinked baseline state file: ${filePath}` };
    }
    const fresh = loadSyncBaselines({ baselinesPath: filePath });
    if (!fresh.ok) {
      return { ok: false, filePath, error: fresh.error || 'Refused to overwrite unreadable baseline store' };
    }
    for (const p of removePaths) {
      delete fresh.entries[normalizeBaselineKey(p)];
    }
    for (const u of updates || []) {
      if (!u || typeof u.path !== 'string' || !u.path) continue;
      setBaselineEntry(fresh, u.path, u);
    }
    const ser = serializeBaselinesBounded(fresh.entries, filePath);
    if (!ser.ok || ser.payload === null) {
      return { ok: false, filePath, error: ser.error || 'Baseline store exceeds size cap' };
    }
    writeFileAtomic(filePath, ser.payload, {
      mode: 0o600,
      mkdir: true,
      fsync: true,
      tmpPrefix: '.hm-sync-baselines',
    });
    return { ok: true, filePath };
  };

  if (opts.lockHeld) {
    try {
      return merge();
    } catch (err) {
      return { ok: false, filePath, error: err?.message || String(err) };
    }
  }
  const lockRes = withBaselinesLock(filePath, merge);
  if (!lockRes.ok) {
    return { ok: false, filePath, error: lockRes.error };
  }
  return lockRes.value || { ok: true, filePath };
}

/**
 * Persist a full sync baseline store atomically with `0600` permissions and size cap enforcement.
 *
 * @param {{ schemaVersion?: number, filePath?: string, entries: Record<string, any> }} store
 * @param {{ baselinesPath?: string, configDir?: string }} [opts]
 * @returns {{ ok: boolean, filePath: string, error?: string }}
 * @feature config-writes
 * @boundary Atomically writes sync-baselines.json with mode 0600 and a size cap.
 */
export function saveSyncBaselines(store, opts = {}) {
  const filePath = store?.filePath || resolveSyncBaselinesPath(opts);
  const lockRes = withBaselinesLock(filePath, () => {
    const fileLst = lstatSafe(filePath);
    if (fileLst && fileLst.isSymbolicLink()) {
      return { ok: false, filePath, error: `Refused symlinked baseline state file: ${filePath}` };
    }
    const ser = serializeBaselinesBounded(store.entries || {}, filePath);
    if (!ser.ok || ser.payload === null) {
      return { ok: false, filePath, error: ser.error || 'Baseline store exceeds size cap' };
    }
    writeFileAtomic(filePath, ser.payload, {
      mode: 0o600,
      mkdir: true,
      fsync: true,
      tmpPrefix: '.hm-sync-baselines',
    });
    return { ok: true, filePath };
  });
  if (!lockRes.ok) {
    return { ok: false, filePath, error: lockRes.error };
  }
  return lockRes.value || { ok: true, filePath };
}

/**
 * Resolve symlinks in every existing ancestor of `absPath` while leaving the leaf itself unresolved.
 * Missing trailing components are appended lexically to the deepest existing real directory.
 *
 * @param {string} absPath
 * @returns {string | null}
 */
function canonicalizeKeepLeaf(absPath) {
  const leaf = path.basename(absPath);
  let dir = path.dirname(absPath);
  if (!leaf || dir === absPath) return realpathSafe(absPath);
  const missing = [];
  for (;;) {
    const real = realpathSafe(dir);
    if (real) return path.join(real, ...missing, leaf);
    const parent = path.dirname(dir);
    if (parent === dir) return null;
    missing.unshift(path.basename(dir));
    dir = parent;
  }
}

/**
 * Validate that `candidatePath` stays strictly inside `projectRoot` and does NOT traverse
 * or point through symlinks that escape `projectRoot` (and for writes, refuses leaf symlinks).
 *
 * @param {string} projectRoot
 * @param {string} candidatePath
 * @param {{ allowLeafSymlinkInsideRoot?: boolean }} [opts]
 * @returns {{
 *   ok: boolean,
 *   absPath: string | null,
 *   relPath: string | null,
 *   realProjectRoot: string | null,
 *   reason: string | null,
 *   error: string | null,
 * }}
 */
export function assertSafeProjectPath(projectRoot, candidatePath, opts = {}) {
  const allowLeafSymlinkInsideRoot = Boolean(opts?.allowLeafSymlinkInsideRoot);
  if (typeof projectRoot !== 'string' || !projectRoot.trim() || typeof candidatePath !== 'string' || !candidatePath.trim()) {
    return { ok: false, absPath: null, relPath: null, realProjectRoot: null, reason: 'invalid-path', error: 'Invalid project or target path.' };
  }
  if (isRemoteOrWslUncPath(projectRoot) || isRemoteOrWslUncPath(candidatePath)) {
    return { ok: false, absPath: null, relPath: null, realProjectRoot: null, reason: 'remote-unc', error: 'Remote/UNC/WSL paths are disallowed.' };
  }

  const absRoot = path.resolve(projectRoot);
  const realRoot = realpathSafe(absRoot) || absRoot;
  let absTarget = path.isAbsolute(candidatePath)
    ? path.resolve(candidatePath)
    : path.resolve(absRoot, candidatePath);

  if (!isPathInsideDir(absTarget, absRoot)) {
    // #429: the root or the candidate may be spelled through a symlink (`/tmp` vs `/private/tmp`,
    // a symlinked checkout). Compare canonical forms, then re-anchor under `absRoot` so the walk
    // below still checks every component. The leaf stays unresolved so leaf symlinks are refused.
    const canonTarget = canonicalizeKeepLeaf(absTarget);
    if (canonTarget && isPathInsideDir(canonTarget, realRoot)) {
      absTarget = path.join(absRoot, path.relative(realRoot, canonTarget));
    } else if (isSameFilePath(realpathSafe(absTarget) || absTarget, realRoot)) {
      // The candidate is an alias of the root itself.
      absTarget = absRoot;
    }
  }

  if (!isPathInsideDir(absTarget, absRoot)) {
    return {
      ok: false,
      absPath: null,
      relPath: null,
      realProjectRoot: realRoot,
      reason: 'outside-root',
      error: `Refused path outside project root: ${candidatePath}`,
    };
  }

  const relNative = path.relative(absRoot, absTarget);
  const segments = relNative ? relNative.split(path.sep).filter(Boolean) : [];
  let cur = absRoot;

  for (let i = 0; i < segments.length; i++) {
    const seg = segments[i];
    const isLeaf = i === segments.length - 1;
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst) {
      break;
    }
    if (lst.isSymbolicLink()) {
      // Walk the link chain with readlink first: a hop to an SMB/WSL share is refused before
      // realpath can contact (or hang on) the remote host.
      if (resolveLocalPathSafe(cur, { rejectProtectedAuth: false }).reason === 'remote-unc') {
        return {
          ok: false,
          absPath: null,
          relPath: null,
          realProjectRoot: realRoot,
          reason: 'remote-unc',
          error: `Refused symlink to a remote/UNC/WSL path: ${relNative.split(path.sep).join('/')}`,
        };
      }
      const realCur = realpathSafe(cur);
      if (!realCur || !isPathInsideDir(realCur, realRoot)) {
        return {
          ok: false,
          absPath: null,
          relPath: null,
          realProjectRoot: realRoot,
          reason: 'symlink-escape',
          error: `Refused symlink escaping project root: ${relNative.split(path.sep).join('/')}`,
        };
      }
      if (isLeaf && !allowLeafSymlinkInsideRoot) {
        return {
          ok: false,
          absPath: null,
          relPath: null,
          realProjectRoot: realRoot,
          reason: 'symlink-target',
          error: `Refused symlink target file: ${relNative.split(path.sep).join('/')}`,
        };
      }
    } else if (!isLeaf && !lst.isDirectory()) {
      return {
        ok: false,
        absPath: null,
        relPath: null,
        realProjectRoot: realRoot,
        reason: 'not-directory',
        error: `Parent path component is not a directory: ${relNative.split(path.sep).join('/')}`,
      };
    }
  }

  return {
    ok: true,
    absPath: absTarget,
    relPath: relNative ? relNative.split(path.sep).join('/') : '.',
    realProjectRoot: realRoot,
    reason: null,
    error: null,
  };
}

/**
 * Re-verify right before committing writes that `filePath` still has its expected SHA-256 hash
 * (or is still absent when `expectedHash === null`). Prevents TOCTOU overwrites if a file changed
 * while prompting or backing up.
 *
 * @param {string} filePath
 * @param {string | null} expectedHash
 * @returns {{ ok: boolean, mode: number | null, code: string | null, error: string | null }}
 */
export function verifyExpectedFileState(filePath, expectedHash) {
  const cur = readFileUtf8Safe(filePath, { allowSymlink: false });
  if (!cur.ok) {
    return {
      ok: false,
      mode: null,
      code: 'CONCURRENT_MODIFICATION',
      error: `Target state changed or became unreadable before write (${filePath}): ${cur.error}`,
    };
  }
  if (expectedHash === null) {
    if (cur.exists) {
      return {
        ok: false,
        mode: cur.mode,
        code: 'CONCURRENT_MODIFICATION',
        error: `Refusing write: file appeared on disk after sync plan was computed (${filePath}).`,
      };
    }
    return { ok: true, mode: null, code: null, error: null };
  }
  if (!cur.exists || cur.sha256 !== expectedHash) {
    return {
      ok: false,
      mode: cur.mode,
      code: 'CONCURRENT_MODIFICATION',
      error: `Refusing write: file was modified on disk after sync plan was computed (${filePath}).`,
    };
  }
  return { ok: true, mode: cur.mode, code: null, error: null };
}

const LINK_UNSUPPORTED_CODES = new Set(['EPERM', 'ENOTSUP', 'EOPNOTSUPP', 'ENOSYS', 'EXDEV', 'EMLINK', 'EACCES', 'EINVAL', 'UNKNOWN']);

/**
 * Create `absTarget` with `content` and NEVER replace an existing file. The content is written to a
 * temp file in the same directory and published with `link()`, which fails with `EEXIST` when the
 * target exists (complete content, no replace). On a filesystem without hard links the target is
 * opened with `O_CREAT | O_EXCL` instead. `EEXIST` is reported as `CONCURRENT_MODIFICATION`.
 *
 * @param {string} absTarget
 * @param {string} content
 * @param {number} mode
 * @param {string} tmpPrefix
 * @returns {{ ok: boolean, code: string | null, error?: string }}
 * @feature config-writes
 * @boundary Creates a managed file without ever replacing an existing one.
 */
function createFileNoReplace(absTarget, content, mode, tmpPrefix) {
  const exclFlags = fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY;
  const safeMode = (mode & 0o777) || 0o600;
  const dir = path.dirname(absTarget);
  const prefix = String(tmpPrefix || '.hm-sync').replace(/[^A-Za-z0-9._-]/g, '') || '.hm-sync';
  const tmpPath = path.join(dir, `${prefix}.${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}.tmp`);
  const existsError = {
    ok: false,
    code: 'CONCURRENT_MODIFICATION',
    error: `Refusing write: file appeared on disk after sync plan was computed (${absTarget}).`,
  };
  /** @param {string} filePath */
  const writeExclusive = (filePath) => {
    const fd = fs.openSync(filePath, exclFlags, safeMode);
    try {
      fs.writeFileSync(fd, content, 'utf8');
      if (!IS_WIN) fs.fchmodSync(fd, safeMode);
      fs.fsyncSync(fd);
    } catch (err) {
      try { fs.closeSync(fd); } catch {}
      try { fs.unlinkSync(filePath); } catch {}
      throw err;
    }
    fs.closeSync(fd);
  };

  fs.mkdirSync(dir, { recursive: true });
  writeExclusive(tmpPath);
  try {
    try {
      fs.linkSync(tmpPath, absTarget);
      return { ok: true, code: null };
    } catch (err) {
      if (err?.code === 'EEXIST') return existsError;
      if (!LINK_UNSUPPORTED_CODES.has(err?.code)) throw err;
    }
    try {
      writeExclusive(absTarget);
      return { ok: true, code: null };
    } catch (err) {
      if (err?.code === 'EEXIST') return existsError;
      throw err;
    }
  } finally {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

/**
 * Safely create parent directories inside `projectRoot` (without following symlinks escaping root),
 * optionally re-verify expected file hash/absence, preserve existing POSIX file permissions,
 * and atomically write `content` to `targetPath`.
 *
 * @param {string} projectRoot
 * @param {string} targetPath
 * @param {string} content
 * @param {{
 *   mode?: number,
 *   defaultMode?: number,
 *   preserveMode?: boolean,
 *   expectedHash?: string | null,
 *   tmpPrefix?: string,
 *   signal?: AbortSignal | null,
 * }} [opts]
 * @returns {{ ok: boolean, absPath: string | null, sha256: string | null, code?: string | null, error?: string }}
 * @feature config-writes
 * @boundary Atomically writes a managed file inside the project root and rejects symlink escapes.
 */
export function writeManagedFileAtomic(projectRoot, targetPath, content, opts = {}) {
  if (opts.signal?.aborted) {
    return { ok: false, absPath: null, sha256: null, code: 'ABORT_ERR', error: 'Sync cancelled before writing file.' };
  }
  const safe = assertSafeProjectPath(projectRoot, targetPath, { allowLeafSymlinkInsideRoot: false });
  if (!safe.ok || !safe.absPath) {
    return { ok: false, absPath: null, sha256: null, code: 'UNSAFE_PATH', error: safe.error || 'Unsafe target path' };
  }
  const absTarget = safe.absPath;
  const parentDir = path.dirname(absTarget);
  const safeParent = assertSafeProjectPath(projectRoot, parentDir, { allowLeafSymlinkInsideRoot: false });
  if (!safeParent.ok) {
    return { ok: false, absPath: absTarget, sha256: null, code: 'UNSAFE_PATH', error: safeParent.error || 'Unsafe parent directory' };
  }

  const sizeError = checkSyncOutputSize(content, absTarget);
  if (sizeError) {
    return { ok: false, absPath: absTarget, sha256: null, code: 'EFBIG', error: sizeError };
  }

  /** @type {number | null} */
  let existingMode = null;
  if (opts.expectedHash !== undefined) {
    const check = verifyExpectedFileState(absTarget, opts.expectedHash);
    if (!check.ok) {
      return { ok: false, absPath: absTarget, sha256: null, code: check.code, error: check.error || 'Concurrent modification detected' };
    }
    existingMode = check.mode;
  } else if (opts.preserveMode !== false && !IS_WIN) {
    const lst = lstatSafe(absTarget);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      existingMode = lst.mode & 0o777;
    }
  }

  try {
    const fallbackMode = opts.mode ?? opts.defaultMode ?? 0o644;
    const effectiveMode =
      opts.preserveMode !== false && existingMode !== null && existingMode > 0
        ? existingMode
        : fallbackMode;
    if (opts.expectedHash === null) {
      // A planned CREATION never replaces: the absence check above and a rename are not one atomic
      // step, so a file that another process creates in between would be overwritten with no backup.
      const created = createFileNoReplace(absTarget, content, effectiveMode, opts.tmpPrefix || '.hm-sync');
      if (!created.ok) {
        return { ok: false, absPath: absTarget, sha256: null, code: created.code, error: created.error };
      }
      return { ok: true, absPath: absTarget, sha256: sha256Hex(content), code: null };
    }
    writeFileAtomic(absTarget, content, {
      mode: effectiveMode,
      mkdir: true,
      fsync: true,
      tmpPrefix: opts.tmpPrefix || '.hm-sync',
    });
    return { ok: true, absPath: absTarget, sha256: sha256Hex(content), code: null };
  } catch (err) {
    return { ok: false, absPath: absTarget, sha256: null, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

/**
 * Classify a target file's drift state against its recorded SHA-256 baseline and desired output.
 *
 * @param {{
 *   desiredContent: string,
 *   baselineEntry: { sha256?: string } | null,
 *   currentRead: { ok: boolean, exists: boolean, content: string | null, sha256: string | null, error?: string | null },
 * }} params
 * @returns {{
 *   status: 'create' | 'unchanged' | 'update' | 'conflict' | 'error',
 *   reason: string,
 *   hasDrift: boolean,
 *   currentHash: string | null,
 *   desiredHash: string,
 *   baselineHash: string | null,
 *   error: string | null,
 * }}
 */
export function classifyTargetDrift({ desiredContent, baselineEntry, currentRead }) {
  const desiredHash = sha256Hex(desiredContent);
  const baselineHash =
    baselineEntry && typeof baselineEntry.sha256 === 'string' && /^[0-9a-f]{64}$/i.test(baselineEntry.sha256)
      ? baselineEntry.sha256.toLowerCase()
      : null;

  if (!currentRead || !currentRead.ok) {
    return {
      status: 'error',
      reason: 'read-error',
      hasDrift: false,
      currentHash: null,
      desiredHash,
      baselineHash,
      error: currentRead?.error || 'Failed to read existing target file',
    };
  }

  if (!currentRead.exists) {
    return {
      status: 'create',
      reason: 'missing-target',
      hasDrift: false,
      currentHash: null,
      desiredHash,
      baselineHash,
      error: null,
    };
  }

  const currentHash = currentRead.sha256;
  if (currentHash === desiredHash) {
    return {
      status: 'unchanged',
      reason: 'matches-desired',
      hasDrift: false,
      currentHash,
      desiredHash,
      baselineHash,
      error: null,
    };
  }

  if (baselineHash && currentHash === baselineHash) {
    return {
      status: 'update',
      reason: 'matches-baseline',
      hasDrift: false,
      currentHash,
      desiredHash,
      baselineHash,
      error: null,
    };
  }

  return {
    status: 'conflict',
    reason: baselineHash ? 'local-edit' : 'unmanaged-existing',
    hasDrift: true,
    currentHash,
    desiredHash,
    baselineHash,
    error: null,
  };
}

/**
 * Build a strictly redacted unified/side-by-side diff preview for a planned sync mutation.
 *
 * @param {{
 *   targetLabel: string,
 *   currentContent: string | null,
 *   desiredContent: string,
 *   redact?: boolean,
 *   contextLines?: number,
 *   width?: number | null,
 *   sideBySide?: boolean,
 *   ascii?: boolean,
 * }} params
 * @returns {{
 *   identical: boolean,
 *   stats: { added: number, removed: number, modified: number, unchanged: number },
 *   unifiedLines: string[],
 *   plainUnified: string,
 *   renderedLines: string[],
 *   truncated: boolean,
 *   warning: string | null,
 * }}
 */
export function buildSyncDiffPreview({
  targetLabel,
  currentContent,
  desiredContent,
  redact = true,
  contextLines = 3,
  width = null,
  sideBySide = false,
  ascii = false,
}) {
  const leftRaw = currentContent === null || currentContent === undefined ? '' : String(currentContent);
  const rightRaw = String(desiredContent ?? '');
  const leftText = redact !== false ? redactSecretsText(leftRaw) : leftRaw;
  const rightText = redact !== false ? redactSecretsText(rightRaw) : rightRaw;

  const diffResult = computeLineDiff(leftText, rightText, { contextLines });
  const leftLabel = currentContent === null ? '/dev/null (new file)' : `${targetLabel} (current)`;
  const rightLabel = `${targetLabel} (planned)`;

  const truncated = Boolean(diffResult.truncated);
  const warning = truncated
    ? `Diff preview for ${targetLabel} is truncated: the input exceeded the diff size cap, so changes past the cap are not shown.`
    : null;

  const plainLines = [`--- ${leftLabel}`, `+++ ${rightLabel}`];
  if (diffResult.identical) {
    plainLines.push('(no differences)');
  } else {
    for (const hunk of diffResult.hunks) {
      plainLines.push(`@@ -${hunk.leftStart},${hunk.leftCount} +${hunk.rightStart},${hunk.rightCount} @@`);
      for (const op of hunk.ops) {
        if (op.type === 'delete') plainLines.push(`-${op.text}`);
        else if (op.type === 'insert') plainLines.push(`+${op.text}`);
        else plainLines.push(` ${op.text}`);
      }
    }
  }
  if (truncated) {
    plainLines.push('[diff truncated: input exceeded the diff size cap; later changes are not shown]');
  }

  const renderedLines = sideBySide && width && width >= 100
    ? renderSideBySideDiff(diffResult, { leftLabel, rightLabel, changesOnly: true, contextLines, width, ascii })
    : renderUnifiedDiff(diffResult, { leftLabel, rightLabel, changesOnly: true, contextLines, width: width || undefined });

  return {
    identical: diffResult.identical,
    stats: diffResult.stats,
    unifiedLines: plainLines,
    plainUnified: plainLines.join('\n'),
    renderedLines,
    truncated,
    warning,
  };
}

/**
 * Reduce a diff preview to the fields that JSON output and interactive prompts consume. Keeps
 * `truncated` and `warning`, so a preview cut off at the diff size cap never looks complete.
 *
 * @param {ReturnType<typeof buildSyncDiffPreview> | null | undefined} diff
 */
export function summarizeSyncDiff(diff) {
  if (!diff) return null;
  return {
    identical: diff.identical,
    stats: diff.stats,
    unifiedLines: diff.unifiedLines,
    plainUnified: diff.plainUnified,
    truncated: Boolean(diff.truncated),
    warning: diff.warning || null,
  };
}

/**
 * Create a mandatory pre-mutation backup snapshot of existing files before writing any sync changes,
 * verifying that EVERY existing file to be modified is actually captured in `snapshot.entries`.
 *
 * @param {string} actionName
 * @param {string[]} filePaths
 * @param {{
 *   projectRoot: string,
 *   requiredPaths?: string[],
 *   requiredHashes?: Array<{ path: string, sha256: string }>,
 *   configDir?: string,
 *   backupDir?: string,
 *   note?: string,
 *   signal?: AbortSignal | null,
 * }} opts
 * @returns {Promise<{
 *   ok: boolean,
 *   skipped: boolean,
 *   snapshotId: string | null,
 *   backedUpCount: number,
 *   storeDir: string | null,
 *   code?: string | null,
 *   error: string | null,
 * }>}
 */
export async function createSyncPreMutationBackup(actionName, filePaths, opts) {
  if (opts?.signal?.aborted) {
    return {
      ok: false,
      skipped: false,
      snapshotId: null,
      backedUpCount: 0,
      storeDir: null,
      code: 'ABORT_ERR',
      error: 'Backup cancelled before creation.',
    };
  }

  const uniqueExisting = [];
  const seen = new Set();
  for (const p of Array.isArray(filePaths) ? filePaths : []) {
    if (typeof p !== 'string' || !p.trim()) continue;
    const abs = path.resolve(p);
    const key = normalizeBaselineKey(abs);
    if (seen.has(key)) continue;
    seen.add(key);
    const lst = lstatSafe(abs);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      uniqueExisting.push(abs);
    }
  }

  const requiredSet = new Set();
  const rawRequired = Array.isArray(opts?.requiredPaths) ? opts.requiredPaths : uniqueExisting;
  for (const rp of rawRequired) {
    if (typeof rp !== 'string' || !rp.trim()) continue;
    const abs = path.resolve(rp);
    const lst = lstatSafe(abs);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      requiredSet.add(normalizeBaselineKey(abs));
      if (!seen.has(normalizeBaselineKey(abs))) {
        seen.add(normalizeBaselineKey(abs));
        uniqueExisting.push(abs);
      }
    }
  }

  // Files about to be deleted must be in the snapshot with these exact bytes, even when one is
  // briefly absent while the backup runs (an editor's save-by-rename).
  const requiredHashes = (Array.isArray(opts?.requiredHashes) ? opts.requiredHashes : []).filter(
    (r) => r && typeof r.path === 'string' && r.path && typeof r.sha256 === 'string' && r.sha256
  );
  for (const r of requiredHashes) {
    const abs = path.resolve(r.path);
    const key = normalizeBaselineKey(abs);
    seen.add(key);
    if (!uniqueExisting.some((p) => normalizeBaselineKey(p) === key)) uniqueExisting.push(abs);
  }

  if (uniqueExisting.length === 0) {
    return {
      ok: true,
      skipped: true,
      snapshotId: null,
      backedUpCount: 0,
      storeDir: null,
      code: null,
      error: null,
    };
  }

  const projectRoot = path.resolve(opts.projectRoot);
  const realRoot = realpathSafe(projectRoot);
  const extraAllowedRoots = realRoot && realRoot !== projectRoot ? [projectRoot, realRoot] : [projectRoot];

  const backupOpts = {
    extraAllowedRoots,
    note: opts.note || `Pre-mutation backup before ${actionName}`,
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
  };

  const backupMod = await loadBackupMod();
  const res = typeof backupMod.createPreMutationBackupAsync === 'function'
    ? await backupMod.createPreMutationBackupAsync(actionName, uniqueExisting, backupOpts)
    : backupMod.createPreMutationBackup(actionName, uniqueExisting, backupOpts);

  if (opts?.signal?.aborted) {
    return {
      ok: false,
      skipped: false,
      snapshotId: null,
      backedUpCount: 0,
      storeDir: null,
      code: 'ABORT_ERR',
      error: 'Sync cancelled during pre-mutation backup.',
    };
  }

  if (!res || !res.ok) {
    return {
      ok: false,
      skipped: false,
      snapshotId: null,
      backedUpCount: 0,
      storeDir: null,
      code: res?.code || 'BACKUP_FAILED',
      error: res?.error || 'Failed to create pre-mutation backup snapshot.',
    };
  }

  // Verify every required existing file was actually captured in snapshot.entries (never silently skipped!)
  const capturedKeys = new Set();
  const entries = Array.isArray(res.snapshot?.entries) ? res.snapshot.entries : [];
  for (const entry of entries) {
    if (typeof entry?.path === 'string' && entry.path) {
      capturedKeys.add(normalizeBaselineKey(entry.path));
      const realEntry = realpathSafe(entry.path);
      if (realEntry) capturedKeys.add(normalizeBaselineKey(realEntry));
    }
  }

  const missingRequired = [];
  for (const reqAbs of uniqueExisting) {
    const key = normalizeBaselineKey(reqAbs);
    if (!requiredSet.has(key)) continue;
    const realReq = realpathSafe(reqAbs);
    const covered = capturedKeys.has(key) || (realReq !== null && capturedKeys.has(normalizeBaselineKey(realReq)));
    if (!covered) {
      const skippedRec = Array.isArray(res.snapshot?.skipped)
        ? res.snapshot.skipped.find((s) => typeof s?.path === 'string' && normalizeBaselineKey(s.path) === key)
        : null;
      missingRequired.push(skippedRec ? `${path.basename(reqAbs)} (${skippedRec.reason})` : path.basename(reqAbs));
    }
  }

  for (const r of requiredHashes) {
    const keys = [normalizeBaselineKey(path.resolve(r.path))];
    const realReq = realpathSafe(r.path);
    if (realReq) keys.push(normalizeBaselineKey(realReq));
    const hit = entries.some((e) => {
      if (e?.kind !== 'file' || e.sha256 !== r.sha256 || typeof e.path !== 'string') return false;
      const realEntry = realpathSafe(e.path);
      return keys.includes(normalizeBaselineKey(e.path)) || (realEntry !== null && keys.includes(normalizeBaselineKey(realEntry)));
    });
    if (!hit && !missingRequired.includes(path.basename(r.path))) missingRequired.push(`${path.basename(r.path)} (content changed)`);
  }

  if (missingRequired.length > 0) {
    return {
      ok: false,
      skipped: false,
      snapshotId: res.snapshot?.id || null,
      backedUpCount: entries.length,
      storeDir: res.storeDir || null,
      code: 'BACKUP_INCOMPLETE',
      error: `Pre-mutation backup skipped required file(s): ${missingRequired.join(', ')}. Aborting before modifying files.`,
    };
  }

  return {
    ok: true,
    skipped: false,
    snapshotId: res.snapshot?.id || null,
    backedUpCount: entries.length,
    storeDir: res.storeDir || null,
    code: null,
    error: null,
  };
}
