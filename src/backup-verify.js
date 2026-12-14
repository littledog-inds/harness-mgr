// `hm backup verify [--repair]` (#644): a consistency check (fsck) for the local backup store.
// One unreadable manifest makes prune and blob GC refuse to run, so the store could stay wedged
// forever. Verify finds such manifests and, with `repair`, moves them aside into `quarantine/`.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  MAX_FILE_BYTES,
  getBackupStoreDir,
  hasExplicitBackupStoreOverride,
  isBackupTempFileName,
  isValidSnapshotId,
  readAndVerifyBlob,
  readSnapshotManifestFile,
  withBackupStoreLock,
} from './backup.js';

export const QUARANTINE_DIR_NAME = 'quarantine';

const SHA256_HEX_RE = /^[a-f0-9]{64}$/;
const MAX_QUARANTINE_NAME_CHARS = 120;

/**
 * @typedef {{ file: string, path: string, error: string, transient?: boolean, unsupported?: boolean, oversized?: boolean, quarantinedTo?: string, repairError?: string }} CorruptManifest
 * @typedef {{ sha256: string, snapshots: string[], error: string, transient?: boolean }} BadBlob
 * @typedef {{
 *   ok: true, healthy: boolean, repaired: boolean, storeDir: string, checkedSnapshots: number, checkedBlobs: number,
 *   corruptManifests: CorruptManifest[], missingBlobs: BadBlob[], corruptBlobs: BadBlob[], quarantined: Array<{ from: string, to: string }>,
 * }} VerifyReport
 */

/**
 * Check every snapshot manifest and every blob a manifest references. With `repair: true`, move
 * each malformed manifest into `<store>/quarantine/`, so prune and GC run again. A manifest that
 * fails only with a read error, or that a newer hm wrote, stays in place and keeps the store unhealthy. Blobs are never moved
 * or deleted: a snapshot that needs a bad blob is reported for `hm backup delete`.
 *
 * @param {{ repair?: boolean, backupDir?: string, configDir?: string, homeDir?: string, lockTimeoutMs?: number, staleLockMs?: number }} [opts]
 * @returns {VerifyReport | { ok: false, code?: string, error: string }}
 * @feature backup-store
 * @boundary Reads the backup store under its lock. Repair only renames unreadable snapshot manifests into a 0700 quarantine directory inside the store; it never follows links and never deletes data.
 */
export function verifyBackupStore(opts = {}) {
  const repair = opts.repair === true;
  return withBackupStoreLock(getBackupStoreDir(opts), (dirs) => verifyUnlocked(dirs, repair), {
    create: false,
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
    lockTimeoutMs: opts.lockTimeoutMs,
    staleLockMs: opts.staleLockMs,
  });
}

/** @returns {VerifyReport | { ok: false, code?: string, error: string }} */
function verifyUnlocked(dirs, repair) {
  /** @type {VerifyReport} */
  const report = {
    ok: true,
    healthy: true,
    repaired: repair,
    storeDir: dirs.storeDir,
    checkedSnapshots: 0,
    checkedBlobs: 0,
    corruptManifests: [],
    missingBlobs: [],
    corruptBlobs: [],
    quarantined: [],
  };
  if (!dirs.exists) return report;
  const listed = listManifestFiles(dirs.snapshotsDir);
  if (listed.failure) return { ok: false, ...listed.failure };

  /** @type {Map<string, Set<string>>} */
  const referenced = new Map();
  for (const name of listed.names) {
    const file = path.join(dirs.snapshotsDir, name);
    const fileId = name.slice(0, -'.json'.length);
    // The same acceptance rules as the prune/GC loader, so a manifest that passes here passes there.
    const res = isValidSnapshotId(fileId)
      ? readSnapshotManifestFile(dirs.snapshotsDir, fileId)
      : { ok: false, error: `Invalid snapshot manifest filename "${name}"` };
    if (!res.ok && res.code === 'ENOENT') continue; // removed since the listing: nothing to check
    if (!res.ok) {
      // Only proven damage is quarantined. A read error (EACCES, EIO) may pass, a newer hm's manifest
      // is valid there, and one over the size cap was never parsed: all three stay active, or GC
      // could drop blobs only they need (#644).
      const reason = /** @type {any} */ (res).reason;
      const unsupported = reason === 'unsupported-schema';
      const oversized = reason === 'exceeds-size-cap';
      const transient = unsupported || oversized || reason === 'read-error';
      report.corruptManifests.push({ file: name, path: file, error: String(res.error || 'unreadable manifest'), ...(transient ? { transient } : {}), ...(unsupported ? { unsupported } : {}), ...(oversized ? { oversized } : {}) });
      continue;
    }
    report.checkedSnapshots += 1;
    for (const entry of res.snapshot.entries) {
      if (entry?.kind !== 'file' || typeof entry.sha256 !== 'string') continue;
      const ids = referenced.get(entry.sha256) ?? new Set();
      ids.add(String(res.snapshot.id));
      referenced.set(entry.sha256, ids);
    }
  }

  for (const [sha256, ids] of referenced) {
    report.checkedBlobs += 1;
    const snapshots = [...ids].sort();
    const blobPath = path.join(dirs.blobsDir, `${sha256}.gz`);
    if (SHA256_HEX_RE.test(sha256) && isMissing(blobPath)) {
      report.missingBlobs.push({ sha256, snapshots, error: 'blob file is missing' });
      continue;
    }
    // A fixed bound, never the manifest's own `sizeBytes`: a corrupt manifest must not set the read size.
    // It is the capture limit, so a blob that fails it could not be restored either.
    const blob = readAndVerifyBlob(dirs.storeDir, sha256, MAX_FILE_BYTES, { keepBuffer: false });
    // The bounded no-follow read classifies its own failure; reopening the path could block on a FIFO.
    if (!blob.ok) report.corruptBlobs.push({ sha256, snapshots, error: String(blob.error || 'unreadable blob'), ...(/** @type {any} */ (blob).reason === 'read-error' ? { transient: true } : {}) });
  }

  if (repair && report.corruptManifests.length > 0) quarantineManifests(dirs.storeDir, report);
  const unresolved = report.corruptManifests.filter((m) => !m.quarantinedTo).length;
  report.healthy = unresolved + report.missingBlobs.length + report.corruptBlobs.length === 0;
  return report;
}

/** True only when the path is definitely absent; any other lstat error leaves the read to report it. */
function isMissing(p) {
  try {
    return fs.lstatSync(p, { throwIfNoEntry: false }) === undefined;
  } catch {
    return false;
  }
}

/**
 * Every `*.json` name in the snapshots directory except in-flight temp files, in stable order.
 * @returns {{ names: string[], failure: { code: string, error: string } | null }}
 */
function listManifestFiles(snapshotsDir) {
  try {
    const names = fs.readdirSync(snapshotsDir).filter((n) => n.endsWith('.json') && !isBackupTempFileName(n));
    return { names: names.sort(), failure: null };
  } catch (err) {
    if (err?.code === 'ENOENT') return { names: [], failure: null };
    return { names: [], failure: { code: err?.code || 'EIO', error: `Cannot list snapshot manifests: ${err?.message || String(err)}` } };
  }
}

/** A quarantine file name that keeps the original name readable but can never leave the directory. */
function quarantineName(file) {
  const safe = file.replace(/[^A-Za-z0-9._-]+/g, '_').slice(0, MAX_QUARANTINE_NAME_CHARS) || 'manifest';
  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
  return `${stamp}-${crypto.randomBytes(4).toString('hex')}-${safe}`;
}

/** @param {string} storeDir @param {VerifyReport} report */
function quarantineManifests(storeDir, report) {
  const dir = path.join(storeDir, QUARANTINE_DIR_NAME);
  const ready = ensureQuarantineDir(dir);
  for (const m of report.corruptManifests) {
    if (m.transient) continue;
    if (!ready.ok) {
      m.repairError = ready.error;
      continue;
    }
    const to = path.join(dir, quarantineName(m.file));
    try {
      // rename moves a link or a directory itself; it never follows it. The store lock is held.
      fs.renameSync(m.path, to);
      m.quarantinedTo = to;
      report.quarantined.push({ from: m.path, to });
    } catch (err) {
      m.repairError = err?.code || err?.message || String(err);
    }
  }
}

/** Create `<store>/quarantine` (0700) or accept it only when it is a real directory, not a link. */
function ensureQuarantineDir(dir) {
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (err) {
    if (err?.code !== 'EEXIST') return { ok: false, error: `Cannot create ${dir}: ${err?.code || err?.message}` };
  }
  let st;
  try {
    st = fs.lstatSync(dir);
  } catch (err) {
    return { ok: false, error: `Cannot inspect ${dir}: ${err?.code || err?.message}` };
  }
  if (st.isSymbolicLink() || !st.isDirectory()) return { ok: false, error: `Refused quarantine path that is not a directory: ${dir}` };
  return { ok: true };
}
