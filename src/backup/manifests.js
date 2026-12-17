// Snapshot manifest validation, single-FD reading, directory loading, and blob size scanning.

import fs from 'node:fs';
import path from 'node:path';
import { isSupportedBackupSchema, validateLogicalPathToken } from '../backup-manifest-v2.js';
import { isMissingPathError } from '../fs-safe.js';
import { readFileSingleFdForBackup, readFileSingleFdForBackupAsync } from './blobs.js';
import {
  BACKUP_SCHEMA_VERSION,
  MAX_MANIFEST_BYTES,
  SHA256_HEX_RE,
  isAbsolutePathAnyPlatform,
  isBackupTempFileName,
  isValidSnapshotId,
  yieldAsyncTick,
} from './constants.js';

export function validateManifestEntry(entry) {
  if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
  if (typeof entry.path !== 'string' || !entry.path || !isAbsolutePathAnyPlatform(entry.path)) return false;
  if (entry.logicalPath !== undefined && !validateLogicalPathToken(entry.logicalPath)) return false;
  if (entry.kind === 'absent') {
    return isAbsolutePathAnyPlatform(entry.physicalParent) && typeof entry.createdSha256 === 'string' && SHA256_HEX_RE.test(entry.createdSha256);
  }
  if (entry.kind === 'file') {
    return typeof entry.sha256 === 'string' && SHA256_HEX_RE.test(entry.sha256);
  }
  if (entry.kind === 'symlink') {
    return typeof entry.symlinkTarget === 'string';
  }
  return false;
}

export function readSnapshotManifestFile(snapshotsDir, fileId) {
  if (!isValidSnapshotId(fileId)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(fileId ?? '')}"` };
  }
  const snapPath = path.join(snapshotsDir, `${fileId}.json`);
  const read = readFileSingleFdForBackup(snapPath, MAX_MANIFEST_BYTES);
  if (read.status !== 'file') {
    return {
      ok: false,
      code: read.reason === 'not-found' ? 'ENOENT' : 'EIO', reason: read.reason, // `read-error` may be transient (#644)
      error: read.reason === 'not-found' ? `Snapshot "${fileId}" not found` : `Failed to read snapshot "${fileId}" (${read.reason})`,
    };
  }
  try {
    const parsed = JSON.parse(read.buffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !isSupportedBackupSchema(parsed.schema) || !Array.isArray(parsed.entries)) {
      // A newer hm wrote it: unreadable here, but never damage to quarantine (#644).
      const reason = Number.isSafeInteger(parsed?.schema) && parsed.schema > BACKUP_SCHEMA_VERSION ? 'unsupported-schema' : 'corrupt';
      return { ok: false, code: 'ECORRUPT', reason, error: `Snapshot "${fileId}" has an unsupported or corrupt manifest` };
    }
    if (parsed.id !== fileId) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Snapshot manifest ID mismatch: filename "${fileId}" does not match manifest.id "${String(parsed.id ?? '')}"`,
      };
    }
    // Validate every manifest entry before allowing GC or restore to trust this manifest (Round 3 H3)
    for (let i = 0; i < parsed.entries.length; i++) {
      if (!validateManifestEntry(parsed.entries[i])) {
        return {
          ok: false,
          code: 'ECORRUPT',
          error: `Snapshot "${fileId}" has malformed manifest entry at index ${i}`,
        };
      }
    }
    return { ok: true, snapshot: parsed, fileId, filePath: snapPath };
  } catch {
    return { ok: false, code: 'ECORRUPT', error: `Snapshot "${fileId}" contains invalid JSON` };
  }
}

export async function readSnapshotManifestFileAsync(snapshotsDir, fileId) {
  if (!isValidSnapshotId(fileId)) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot ID "${String(fileId ?? '')}"` };
  }
  const snapPath = path.join(snapshotsDir, `${fileId}.json`);
  const read = await readFileSingleFdForBackupAsync(snapPath, MAX_MANIFEST_BYTES);
  if (read.status !== 'file') {
    return {
      ok: false,
      code: read.reason === 'not-found' ? 'ENOENT' : 'EIO', reason: read.reason,
      error: read.reason === 'not-found' ? `Snapshot "${fileId}" not found` : `Failed to read snapshot "${fileId}" (${read.reason})`,
    };
  }
  try {
    const parsed = JSON.parse(read.buffer.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || !isSupportedBackupSchema(parsed.schema) || !Array.isArray(parsed.entries)) {
      // A newer hm wrote it: unreadable here, but never damage to quarantine (#644).
      const reason = Number.isSafeInteger(parsed?.schema) && parsed.schema > BACKUP_SCHEMA_VERSION ? 'unsupported-schema' : 'corrupt';
      return { ok: false, code: 'ECORRUPT', reason, error: `Snapshot "${fileId}" has an unsupported or corrupt manifest` };
    }
    if (parsed.id !== fileId) {
      return {
        ok: false,
        code: 'ECORRUPT',
        error: `Snapshot manifest ID mismatch: filename "${fileId}" does not match manifest.id "${String(parsed.id ?? '')}"`,
      };
    }
    for (let i = 0; i < parsed.entries.length; i++) {
      if (!validateManifestEntry(parsed.entries[i])) {
        return {
          ok: false,
          code: 'ECORRUPT',
          error: `Snapshot "${fileId}" has malformed manifest entry at index ${i}`,
        };
      }
    }
    return { ok: true, snapshot: parsed, fileId, filePath: snapPath };
  } catch {
    return { ok: false, code: 'ECORRUPT', error: `Snapshot "${fileId}" contains invalid JSON` };
  }
}

// #557: a store scan or GC step that cannot read or delete a file reports it instead of hiding it.
export function noteGcError(errors, filePath, err) {
  if (isMissingPathError(err)) return;
  errors.push({ path: filePath, code: err?.code || 'EIO', error: err?.message || String(err) });
}

export function joinGcWarning(warning, gcErrors) {
  if (!gcErrors.length) return warning;
  const first = gcErrors[0];
  const note = `Could not read or delete ${gcErrors.length} backup store file(s) during cleanup (first: ${first.code} ${first.path})`;
  return warning ? `${warning}; ${note}` : note;
}

export function scanBlobSizes(blobsDir) {
  const errors = [];
  const sizes = new Map();
  let totalBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(blobsDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (!ent.name.endsWith('.gz')) continue;
      const sha = ent.name.slice(0, -3);
      if (!SHA256_HEX_RE.test(sha)) continue;
      try {
        const st = fs.lstatSync(path.join(blobsDir, ent.name));
        if (st.isFile() && !st.isSymbolicLink()) {
          sizes.set(sha, st.size);
          totalBytes += st.size;
        }
      } catch (err) {
        noteGcError(errors, path.join(blobsDir, ent.name), err);
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { sizes, totalBytes, errors };
}

export async function scanBlobSizesAsync(blobsDir, { signal = null } = {}) {
  const errors = [];
  const sizes = new Map();
  let totalBytes = 0;
  let d = null;
  let count = 0;
  try {
    d = await fs.promises.opendir(blobsDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      count += 1;
      if (count % 32 === 0) await yieldAsyncTick(signal);
      if (!ent.name.endsWith('.gz')) continue;
      const sha = ent.name.slice(0, -3);
      if (!SHA256_HEX_RE.test(sha)) continue;
      try {
        const st = await fs.promises.lstat(path.join(blobsDir, ent.name));
        if (st.isFile() && !st.isSymbolicLink()) {
          sizes.set(sha, st.size);
          totalBytes += st.size;
        }
      } catch (err) {
        noteGcError(errors, path.join(blobsDir, ent.name), err);
      }
    }
  } catch (err) {
    // A missing blobs dir has nothing to scan; any other error is reported.
    noteGcError(errors, blobsDir, err);
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }
  return { sizes, totalBytes, errors };
}

export function loadAllSnapshotsDetailed(snapshotsDir) {
  const records = [];
  const scanErrors = [];
  let d = null;
  try {
    d = fs.opendirSync(snapshotsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, records: [], scanErrors: [], dirMissing: true };
    }
    return {
      ok: false,
      records: [],
      scanErrors: [{ path: snapshotsDir, error: err?.message || String(err) }],
      dirMissing: false,
    };
  }

  try {
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (isBackupTempFileName(ent.name)) continue;
      if (!ent.name.endsWith('.json')) continue;
      const fileId = ent.name.slice(0, -5);
      const fullPath = path.join(snapshotsDir, ent.name);
      if (!isValidSnapshotId(fileId)) {
        scanErrors.push({ path: fullPath, error: `Invalid snapshot manifest filename "${ent.name}"` });
        continue;
      }
      const res = readSnapshotManifestFile(snapshotsDir, fileId);
      if (res.ok) {
        records.push({ snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath });
      } else {
        scanErrors.push({ path: fullPath, error: res.error || 'unreadable manifest' });
      }
    }
  } catch (err) {
    scanErrors.push({ path: snapshotsDir, error: err?.message || String(err) });
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }

  records.sort((a, b) => {
    const cmp = String(b.snapshot.createdAt || '').localeCompare(String(a.snapshot.createdAt || ''));
    return cmp !== 0 ? cmp : String(b.fileId).localeCompare(String(a.fileId));
  });
  return { ok: scanErrors.length === 0, records, scanErrors, dirMissing: false };
}

export async function loadAllSnapshotsDetailedAsync(snapshotsDir, { signal = null } = {}) {
  const records = [];
  const scanErrors = [];
  let d = null;
  try {
    d = await fs.promises.opendir(snapshotsDir);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: true, records: [], scanErrors: [], dirMissing: true };
    }
    return {
      ok: false,
      records: [],
      scanErrors: [{ path: snapshotsDir, error: err?.message || String(err) }],
      dirMissing: false,
    };
  }

  let count = 0;
  try {
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      count += 1;
      if (count % 8 === 0) await yieldAsyncTick(signal);
      if (isBackupTempFileName(ent.name)) continue;
      if (!ent.name.endsWith('.json')) continue;
      const fileId = ent.name.slice(0, -5);
      const fullPath = path.join(snapshotsDir, ent.name);
      if (!isValidSnapshotId(fileId)) {
        scanErrors.push({ path: fullPath, error: `Invalid snapshot manifest filename "${ent.name}"` });
        continue;
      }
      const res = await readSnapshotManifestFileAsync(snapshotsDir, fileId);
      if (res.ok) {
        records.push({ snapshot: res.snapshot, fileId: res.fileId, filePath: res.filePath });
      } else {
        scanErrors.push({ path: fullPath, error: res.error || 'unreadable manifest' });
      }
    }
  } catch (err) {
    scanErrors.push({ path: snapshotsDir, error: err?.message || String(err) });
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of a directory handle; the scan result is already decided
      }
    }
  }

  records.sort((a, b) => {
    const cmp = String(b.snapshot.createdAt || '').localeCompare(String(a.snapshot.createdAt || ''));
    return cmp !== 0 ? cmp : String(b.fileId).localeCompare(String(a.fileId));
  });
  return { ok: scanErrors.length === 0, records, scanErrors, dirMissing: false };
}
