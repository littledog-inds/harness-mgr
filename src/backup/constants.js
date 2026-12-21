// Shared constants, limits, regexes, and low-level async/path helpers for the backup store.

import crypto from 'node:crypto';
import path from 'node:path';
import zlib from 'node:zlib';
import { promisify } from 'node:util';
import { DEFAULT_BACKUP_RETENTION, DEFAULT_MAX_STORE_BYTES } from '../backup-policy.js';
import { IS_WIN } from '../platform.js';

export const BACKUP_SCHEMA_VERSION = 2;
export const MAX_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_SKILL_DIR_BYTES = 25 * 1024 * 1024; // 25 MiB
export const MAX_STORE_BYTES = DEFAULT_MAX_STORE_BYTES; // 50 MiB default (configurable via config.backup.maxStoreBytes)
export const MAX_SNAPSHOTS = DEFAULT_BACKUP_RETENTION.manual;
export const MAX_MANIFEST_BYTES = 4 * 1024 * 1024; // 4 MiB
export const MAX_DIR_WALK_DEPTH = 10;
export const MAX_DIR_WALK_ENTRIES = 5000;
export const MAX_AUTO_SNAPSHOT_ENTRIES = 2000;
export const MAX_NOTE_LENGTH = 240;
export const DEFAULT_LOCK_TIMEOUT_MS = 10_000;
export const DEFAULT_STALE_LOCK_MS = 30_000;

export const SNAPSHOT_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12}$/;
export const SHA256_HEX_RE = /^[0-9a-f]{64}$/;
export const BACKUP_TMP_FILE_RE = /^\.hm-tmp(?:-\d+-\d+-[0-9a-f]{8}|\.\d+\.\d+\.[0-9a-f]{12}\.tmp)$/;

export const gzipAsync = promisify(zlib.gzip);
export const gunzipAsync = promisify(zlib.gunzip);

/**
 * Capture skip reasons that mark a periodic snapshot as partial so it never displaces
 * that day's newest complete snapshot in tiered retention (#259, #647).
 */
export const PARTIAL_CAPTURE_REASONS = new Set([
  'read-error',
  'not-found',
  'store-cap',
  'entry-cap',
  'walk-limit',
  'max-depth',
  'exceeds-dir-cap',
  'exceeds-size-cap',
  'outside-root', // e.g. a Codex profile that moved outside the allowed roots
]);

export function yieldAsyncTick(signal = null) {
  return new Promise((/** @type {(value?: void) => void} */ resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let handle = null;
    const onAbort = () => {
      if (handle !== null) {
        clearImmediate(handle);
        handle = null;
      }
      resolve();
    };
    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    handle = setImmediate(() => {
      handle = null;
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {
          // best-effort: detach the abort listener; the wait already finished
        }
      }
      resolve();
    });
  });
}

export function sleepAsyncMs(ms, signal = null) {
  const dur = Math.max(1, Math.min(200, Math.floor(Number(ms) || 25)));
  return new Promise((/** @type {(value?: void) => void} */ resolve) => {
    if (signal?.aborted) {
      resolve();
      return;
    }
    let timer = null;
    const onAbort = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      resolve();
    };
    if (signal) {
      signal.addEventListener?.('abort', onAbort, { once: true });
    }
    timer = setTimeout(() => {
      timer = null;
      if (signal) {
        try {
          signal.removeEventListener?.('abort', onAbort);
        } catch {
          // best-effort: detach the abort listener; the wait already finished
        }
      }
      resolve();
    }, dur);
  });
}

/**
 * Exact filesystem path key preserving leading/trailing spaces and quotes on POSIX (Finding #10).
 */
export function exactFsKey(p) {
  if (typeof p !== 'string' || !p) return '';
  const resolved = path.resolve(p);
  const root = path.parse(resolved).root;
  const stripped =
    resolved.length > root.length
      ? resolved.replace(IS_WIN ? /[\\/]+$/ : /\/+$/, '')
      : resolved;
  return IS_WIN ? stripped.toLowerCase() : stripped;
}

/**
 * Validate a snapshot ID strictly to prevent path traversal or invalid filenames.
 */
export function isValidSnapshotId(id) {
  return typeof id === 'string' && SNAPSHOT_ID_RE.test(id);
}

export function isBackupTempFileName(name) {
  return typeof name === 'string' && BACKUP_TMP_FILE_RE.test(name);
}

export function generateSnapshotId(nowMs = Date.now()) {
  const dt = new Date(nowMs);
  const pad2 = (n) => String(n).padStart(2, '0');
  const isoCompact =
    `${dt.getUTCFullYear()}${pad2(dt.getUTCMonth() + 1)}${pad2(dt.getUTCDate())}` +
    `T${pad2(dt.getUTCHours())}${pad2(dt.getUTCMinutes())}${pad2(dt.getUTCSeconds())}Z`;
  const shortId = crypto.randomBytes(4).toString('hex');
  return `${isoCompact}-${shortId}`;
}

export function isAbsolutePathAnyPlatform(p) {
  if (typeof p !== 'string' || !p) return false;
  return path.isAbsolute(p) || /^[A-Za-z]:[\\/]/.test(p) || p.startsWith('/') || p.startsWith('\\\\');
}

export const positiveInt = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Math.floor(Number(v)) : fallback);

/** @param {{ closeSync: () => void }} dir */
export function closeBackupDir(dir) {
  try { dir.closeSync(); } catch { /* best-effort close after a scan */ }
}
