// Read-only Time Machine catalog layer over the SHA-256 backup CAS store (Issue #646).
// Zero breaking changes to v1 manifests; lockless reads; gunzips only blobs whose SHA-256 changed.

import fs from 'node:fs';
import crypto from 'node:crypto';
import { IS_WIN } from './platform.js';
import { sanitizeText } from './text.js';
import {
  MAX_FILE_BYTES,
  classifyLiveBackupPath,
  getBackupStoreDir,
  getBackupSnapshot,
  getBackupSnapshotAsync,
  isBinaryBuffer,
  listBackupSnapshots,
  listBackupSnapshotsAsync,
  readAndVerifyBlob,
  readAndVerifyBlobAsync,
  remapLegacyConfigEntryPath,
} from './backup.js';
import { computeLineDiff, renderUnifiedDiff } from './diff.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { readRegularFileNoFollowSafe } from './fs-safe.js';
import {
  classifyBackupEntryCategory,
  classifyTriggerFamily,
  decodeBackupTextBuffer,
  inferEntryHarness,
  isBinaryBufferForBackup,
  isShellMaskTarget,
  isShellProfilePath,
  matchesTriggerFilter,
  normalizeCatalogPathKey,
  redactBackupDiffText,
  resolvePathSelector,
  resolveSnapshotRef,
} from './backup-catalog-helpers.js';

export {
  classifyBackupEntryCategory,
  classifyTriggerFamily,
  inferEntryHarness,
  isShellMaskTarget,
  isShellProfilePath,
  matchesTriggerFilter,
  normalizeCatalogPathKey,
  redactBackupDiffText,
  resolvePathSelector,
  resolveSnapshotRef,
};

const SHA256_HEX_RE = /^[0-9a-f]{64}$/;

/**
 * Pure O(N) SHA-256 manifest join between two loaded snapshot manifests (zero blob I/O).
 *
 * @param {{ id?: string, entries?: any[] } | null | undefined} snapA Older/base snapshot (or null for empty)
 * @param {{ id?: string, entries?: any[] } | null | undefined} snapB Newer/target snapshot (or null for empty)
 * @param {{ isWin?: boolean }} [opts]
 */
export function diffSnapshotManifests(snapA, snapB, opts = {}) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const mapA = new Map();
  const mapB = new Map();
  for (const e of Array.isArray(snapA?.entries) ? snapA.entries : []) {
    if (typeof e?.path === 'string') mapA.set(normalizeCatalogPathKey(e.path, isWin), e);
  }
  for (const e of Array.isArray(snapB?.entries) ? snapB.entries : []) {
    if (typeof e?.path === 'string') mapB.set(normalizeCatalogPathKey(e.path, isWin), e);
  }

  const allKeys = [...new Set([...mapA.keys(), ...mapB.keys()])].sort((x, y) => x.localeCompare(y));
  const summary = { added: 0, removed: 0, modified: 0, symlinkChanged: 0, identical: 0, total: allKeys.length };
  const entries = [];

  for (const key of allKeys) {
    const before = mapA.get(key) || null;
    const after = mapB.get(key) || null;
    const rep = after || before;
    const category = classifyBackupEntryCategory(rep);
    const harness = inferEntryHarness(rep.path, category);
    /** @type {'added' | 'removed' | 'modified' | 'symlink-changed' | 'identical'} */
    let status;
    if (!before && after) {
      status = 'added';
      summary.added += 1;
    } else if (before && !after) {
      status = 'removed';
      summary.removed += 1;
    } else if (before.kind === 'symlink' || after.kind === 'symlink') {
      if (
        before.kind === 'symlink' &&
        after.kind === 'symlink' &&
        String(before.symlinkTarget || '') === String(after.symlinkTarget || '')
      ) {
        status = 'identical';
        summary.identical += 1;
      } else {
        status = 'symlink-changed';
        summary.symlinkChanged += 1;
      }
    } else if (before.kind === 'absent' && after.kind === 'absent') {
      status = before.createdSha256 === after.createdSha256 ? 'identical' : 'modified';
      if (status === 'identical') summary.identical += 1;
      else summary.modified += 1;
    } else if (
      before.kind === 'file' &&
      after.kind === 'file' &&
      typeof before.sha256 === 'string' &&
      before.sha256 === after.sha256 &&
      SHA256_HEX_RE.test(before.sha256)
    ) {
      status = 'identical';
      summary.identical += 1;
    } else {
      status = 'modified';
      summary.modified += 1;
    }

    entries.push({ key, path: rep.path, kind: after?.kind || before?.kind || 'file', status, category, harness, before, after });
  }
  return { entries, summary };
}

/**
 * Build unified diff output for one manifest-joined pair, given already-read blobs (only called when hash changed).
 *
 * @param {any} joined
 * @param {{ fromLabel: string, toLabel: string, blobA?: any, blobB?: any, opts?: Record<string, any> }} ctx
 */
function buildJoinedDiffFile(joined, { fromLabel, toLabel, blobA = null, blobB = null, opts = {} }) {
  const safePath = sanitizeText(String(joined.path || '')).replace(/[\r\n]+/g, ' ');
  const leftHeader = `${fromLabel} (${safePath})`;
  const rightHeader = `${toLabel} (${safePath})`;
  const base = {
    path: joined.path,
    kind: joined.kind,
    status: joined.status,
    category: joined.category,
    harness: joined.harness,
    beforeSha256: joined.before?.sha256 || null,
    afterSha256: joined.after?.sha256 || null,
    beforeSizeBytes: joined.before?.sizeBytes ?? null,
    afterSizeBytes: joined.after?.sizeBytes ?? null,
  };

  if (joined.status === 'identical') {
    return {
      ...base,
      identical: true,
      differsOnlyInRedacted: false,
      unifiedLines: [`--- ${leftHeader}`, `+++ ${rightHeader}`, '(no differences)'],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    };
  }
  if (joined.status === 'symlink-changed' || joined.kind === 'symlink') {
    const lines = [`--- ${leftHeader}`, `+++ ${rightHeader}`];
    if (joined.before) {
      lines.push(
        `-${joined.before.kind === 'symlink' ? `symlink -> ${sanitizeText(String(joined.before.symlinkTarget || '')).replace(/[\r\n]+/g, ' ')}` : `(${joined.before.kind})`}`
      );
    }
    if (joined.after) {
      lines.push(
        `+${joined.after.kind === 'symlink' ? `symlink -> ${sanitizeText(String(joined.after.symlinkTarget || '')).replace(/[\r\n]+/g, ' ')}` : `(${joined.after.kind})`}`
      );
    }
    return {
      ...base,
      identical: false,
      differsOnlyInRedacted: false,
      unifiedLines: lines,
      stats: { added: joined.after ? 1 : 0, removed: joined.before ? 1 : 0, modified: 0, unchanged: 0 },
    };
  }
  if (opts.includeDiff === false) {
    return { ...base, identical: false, differsOnlyInRedacted: false, unifiedLines: [], stats: { added: 0, removed: 0, modified: 0, unchanged: 0 } };
  }
  if (joined.before?.kind === 'file' && (!blobA || !blobA.ok)) {
    return { ...base, status: 'error', identical: false, error: String(blobA?.error || 'base blob unreadable'), unifiedLines: [], stats: { added: 0, removed: 0, modified: 0, unchanged: 0 } };
  }
  if (joined.after?.kind === 'file' && (!blobB || !blobB.ok)) {
    return { ...base, status: 'error', identical: false, error: String(blobB?.error || 'target blob unreadable'), unifiedLines: [], stats: { added: 0, removed: 0, modified: 0, unchanged: 0 } };
  }
  const bufA = blobA?.ok ? blobA.buffer : null;
  const bufB = blobB?.ok ? blobB.buffer : null;
  const pathA = joined.before?.path || joined.path;
  const pathB = joined.after?.path || joined.path;
  const maskCatA = joined.before ? (joined.before.shellProfile === true ? 'shell-profile' : classifyBackupEntryCategory(joined.before)) : joined.category;
  const maskCatB = joined.after ? (joined.after.shellProfile === true ? 'shell-profile' : classifyBackupEntryCategory(joined.after)) : joined.category;
  if (
    (bufA && isBinaryBufferForBackup(bufA, isBinaryBuffer, pathA, maskCatA)) ||
    (bufB && isBinaryBufferForBackup(bufB, isBinaryBuffer, pathB, maskCatB))
  ) {
    return {
      ...base,
      identical: false,
      isBinary: true,
      differsOnlyInRedacted: false,
      unifiedLines: [`--- ${leftHeader}`, `+++ ${rightHeader}`, `[binary file ${joined.status}: ${bufA ? bufA.length : 0} -> ${bufB ? bufB.length : 0} bytes]`],
      stats: { added: 0, removed: 0, modified: 1, unchanged: 0 },
    };
  }
  const leftText = bufA ? redactBackupDiffText(decodeBackupTextBuffer(bufA, pathA, maskCatA).text, pathA, maskCatA) : '';
  const rightText = bufB ? redactBackupDiffText(decodeBackupTextBuffer(bufB, pathB, maskCatB).text, pathB, maskCatB) : '';
  const diff = computeLineDiff(leftText, rightText, { contextLines: opts.contextLines ?? 3 });
  const differsOnlyInRedacted = joined.status === 'modified' && Boolean(diff.identical);
  const unifiedLines = renderUnifiedDiff(diff, {
    leftLabel: leftHeader,
    rightLabel: rightHeader,
    changesOnly: opts.changesOnly ?? true,
    width: opts.width,
  });
  if (differsOnlyInRedacted) {
    unifiedLines.push(' [modified: differences exist only in redacted secret values or beyond diff display limit]');
  }
  return { ...base, identical: false, differsOnlyInRedacted, diff, unifiedLines, stats: diff.stats };
}

function summarizeDiffFiles(files) {
  return {
    added: files.filter((f) => f.status === 'added').length,
    removed: files.filter((f) => f.status === 'removed').length,
    modified: files.filter((f) => f.status === 'modified').length,
    symlinkChanged: files.filter((f) => f.status === 'symlink-changed').length,
    identical: files.filter((f) => f.status === 'identical').length,
    errors: files.filter((f) => f.status === 'error').length,
    total: files.length,
  };
}

/** @returns {{ ok: boolean, snapshot?: any, isEmpty?: boolean, index?: number, code?: string, error?: string, matches?: string[] }} */
function loadSnapshotRefSync(refOrSnap, opts, listedSnapshots, relOpts = {}) {
  if (refOrSnap === null) return { ok: true, snapshot: { id: 'empty', entries: [] }, isEmpty: true, index: -1 };
  if (refOrSnap && typeof refOrSnap === 'object' && Array.isArray(refOrSnap.entries)) {
    return { ok: true, snapshot: refOrSnap, isEmpty: false, index: -1 };
  }
  const refStr = String(refOrSnap ?? '').trim();
  if (!refStr) return { ok: false, code: 'EINVAL', error: 'Snapshot reference cannot be empty' };
  const list = listedSnapshots || listBackupSnapshots(opts).snapshots || [];
  const resolved = resolveSnapshotRef(refStr, list, relOpts);
  if (!resolved.ok) return resolved;
  if (resolved.isEmpty) return { ok: true, snapshot: { id: 'empty', entries: [] }, isEmpty: true, index: -1 };
  const got = getBackupSnapshot(resolved.snapshot.id, opts);
  if (!got.ok) return got;
  return { ok: true, snapshot: got.snapshot, isEmpty: false, index: resolved.index };
}

/** @returns {Promise<{ ok: boolean, snapshot?: any, isEmpty?: boolean, index?: number, code?: string, error?: string, matches?: string[] }>} */
async function loadSnapshotRefAsync(refOrSnap, opts, listedSnapshots, relOpts = {}) {
  if (refOrSnap === null) return { ok: true, snapshot: { id: 'empty', entries: [] }, isEmpty: true, index: -1 };
  if (refOrSnap && typeof refOrSnap === 'object' && Array.isArray(refOrSnap.entries)) {
    return { ok: true, snapshot: refOrSnap, isEmpty: false, index: -1 };
  }
  const refStr = String(refOrSnap ?? '').trim();
  if (!refStr) return { ok: false, code: 'EINVAL', error: 'Snapshot reference cannot be empty' };
  const list = listedSnapshots || (await listBackupSnapshotsAsync(opts)).snapshots || [];
  const resolved = resolveSnapshotRef(refStr, list, relOpts);
  if (!resolved.ok) return resolved;
  if (resolved.isEmpty) return { ok: true, snapshot: { id: 'empty', entries: [] }, isEmpty: true, index: -1 };
  const got = await getBackupSnapshotAsync(resolved.snapshot.id, opts);
  if (!got.ok) return got;
  return { ok: true, snapshot: got.snapshot, isEmpty: false, index: resolved.index };
}

function finalizeSnapshotFileRead(snap, entry, blob) {
  if (!blob.ok) return { ok: false, code: 'ECORRUPT', error: String(blob.error || 'blob verification failed') };
  const category = classifyBackupEntryCategory(entry);
  const maskCat = entry?.shellProfile === true ? 'shell-profile' : category;
  const binary = isBinaryBufferForBackup(blob.buffer, isBinaryBuffer, entry.path, maskCat);
  const text = binary ? null : decodeBackupTextBuffer(blob.buffer, entry.path, maskCat).text;
  return {
    ok: true,
    snapshotId: snap.id,
    path: entry.path,
    sha256: entry.sha256,
    sizeBytes: blob.sizeBytes,
    mode: entry.mode,
    mtimeMs: entry.mtimeMs,
    category,
    harness: inferEntryHarness(entry.path, category),
    isBinary: binary,
    buffer: blob.buffer,
    text,
    redactedText: text === null ? null : redactBackupDiffText(text, entry.path, maskCat),
    entry,
  };
}

/** @returns {{ ok: boolean, entry?: any, code?: string, error?: string, matches?: string[] }} */
function selectSingleFileEntry(snap, entryPath, opts) {
  const matchRes = resolvePathSelector(entryPath, snap.entries || [], { homeDir: opts.homeDir, isWin: opts.isWin });
  if (!matchRes.ok) return matchRes;
  if (matchRes.entries.length > 1) {
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous target "${entryPath}" matches ${matchRes.entries.length} files in snapshot ${snap.id}`,
      matches: matchRes.entries.map((e) => e.path),
    };
  }
  const entry = matchRes.entries[0];
  if (!entry || entry.kind !== 'file') {
    return { ok: false, code: 'ENOTFILE', error: `Entry "${entry?.path || entryPath}" is ${entry?.kind || 'not a regular file'}`, entry };
  }
  return { ok: true, entry };
}

/**
 * Read a single regular-file entry from a snapshot with SHA-256 verification (lockless read-only).
 *
 * @param {string} id
 * @param {string} entryPath
 * @param {Record<string, any>} [opts]
 */
export function readSnapshotFile(id, entryPath, opts = {}) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) return { ok: false, code: 'EINVAL', error: 'Entry path cannot be empty' };
  const listed = listBackupSnapshots(opts);
  if (!listed.ok) return listed;
  const loaded = loadSnapshotRefSync(id, opts, listed.snapshots);
  if (!loaded.ok || loaded.isEmpty) {
    return loaded.ok ? { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` } : loaded;
  }
  const sel = selectSingleFileEntry(loaded.snapshot, entryPath, opts);
  if (!sel.ok) return sel;
  const blob = readAndVerifyBlob(getBackupStoreDir(opts), sel.entry.sha256, opts.maxFileBytes ?? MAX_FILE_BYTES);
  return finalizeSnapshotFileRead(loaded.snapshot, sel.entry, blob);
}

/**
 * Async variant of `readSnapshotFile`.
 *
 * @param {string} id
 * @param {string} entryPath
 * @param {Record<string, any>} [opts]
 */
export async function readSnapshotFileAsync(id, entryPath, opts = {}) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) return { ok: false, code: 'EINVAL', error: 'Entry path cannot be empty' };
  const listed = await listBackupSnapshotsAsync(opts);
  if (!listed.ok) return listed;
  const loaded = await loadSnapshotRefAsync(id, opts, listed.snapshots);
  if (!loaded.ok || loaded.isEmpty) {
    return loaded.ok ? { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` } : loaded;
  }
  const sel = selectSingleFileEntry(loaded.snapshot, entryPath, opts);
  if (!sel.ok) return sel;
  const blob = await readAndVerifyBlobAsync(getBackupStoreDir(opts), sel.entry.sha256, opts.maxFileBytes ?? MAX_FILE_BYTES);
  return finalizeSnapshotFileRead(loaded.snapshot, sel.entry, blob);
}

/**
 * O(N) SHA-256 snapshot-to-snapshot diff. Gunzips ONLY blobs whose SHA-256 actually changed.
 *
 * @param {string | Record<string, any> | null} a
 * @param {string | Record<string, any> | null} b
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: boolean, mode?: string, fromSnapshotId?: string | null, toSnapshotId?: string | null, snapshotId?: string | null, blobReads?: number, summary?: Record<string, number>, files?: any[], code?: string, error?: string, matches?: string[] }}
 */
export function diffSnapshots(a, b, opts = {}) {
  const listed = listBackupSnapshots(opts);
  if (!listed.ok) return listed;
  const loadedB = loadSnapshotRefSync(b, opts, listed.snapshots);
  if (!loadedB.ok) return loadedB;
  const loadedA = loadSnapshotRefSync(a, opts, listed.snapshots, { relativeToIndex: loadedB.index });
  if (!loadedA.ok) return loadedA;

  const joined = diffSnapshotManifests(loadedA.snapshot, loadedB.snapshot, { isWin: opts.isWin });
  let selected = joined.entries;
  if (opts.path !== undefined && opts.path !== null) {
    const matched = resolvePathSelector(opts.path, joined.entries, { homeDir: opts.homeDir, isWin: opts.isWin });
    if (!matched.ok) return matched;
    selected = matched.entries;
  }

  const storeDir = getBackupStoreDir(opts);
  const readBlob = typeof opts._readBlob === 'function' ? opts._readBlob : readAndVerifyBlob;
  const fromLabel = loadedA.isEmpty ? 'backup:empty' : `backup:${loadedA.snapshot.id}`;
  const toLabel = loadedB.isEmpty ? 'backup:empty' : `backup:${loadedB.snapshot.id}`;
  const includeDiff = opts.includeDiff !== false;
  const files = [];
  let blobReads = 0;

  for (const item of selected) {
    let blobA = null;
    let blobB = null;
    if (includeDiff && item.status !== 'identical' && item.status !== 'symlink-changed') {
      if (item.before?.kind === 'file') {
        blobReads += 1;
        blobA = readBlob(storeDir, item.before.sha256, opts.maxFileBytes ?? MAX_FILE_BYTES);
      }
      if (item.after?.kind === 'file') {
        blobReads += 1;
        blobB = readBlob(storeDir, item.after.sha256, opts.maxFileBytes ?? MAX_FILE_BYTES);
      }
    }
    files.push(buildJoinedDiffFile(item, { fromLabel, toLabel, blobA, blobB, opts }));
  }

  return {
    ok: true,
    mode: 'snapshot-to-snapshot',
    fromSnapshotId: loadedA.isEmpty ? null : loadedA.snapshot.id,
    toSnapshotId: loadedB.isEmpty ? null : loadedB.snapshot.id,
    snapshotId: loadedB.isEmpty ? (loadedA.isEmpty ? null : loadedA.snapshot.id) : loadedB.snapshot.id,
    blobReads,
    summary: summarizeDiffFiles(files),
    files,
  };
}

/**
 * Non-blocking async variant of `diffSnapshots`.
 *
 * @param {string | Record<string, any> | null} a
 * @param {string | Record<string, any> | null} b
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ ok: boolean, mode?: string, fromSnapshotId?: string | null, toSnapshotId?: string | null, snapshotId?: string | null, blobReads?: number, summary?: Record<string, number>, files?: any[], code?: string, error?: string, matches?: string[] }>}
 */
export async function diffSnapshotsAsync(a, b, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
  const listed = await listBackupSnapshotsAsync(opts);
  if (!listed.ok) return listed;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
  const loadedB = await loadSnapshotRefAsync(b, opts, listed.snapshots);
  if (!loadedB.ok) return loadedB;
  const loadedA = await loadSnapshotRefAsync(a, opts, listed.snapshots, { relativeToIndex: loadedB.index });
  if (!loadedA.ok) return loadedA;

  const joined = diffSnapshotManifests(loadedA.snapshot, loadedB.snapshot, { isWin: opts.isWin });
  let selected = joined.entries;
  if (opts.path !== undefined && opts.path !== null) {
    const matched = resolvePathSelector(opts.path, joined.entries, { homeDir: opts.homeDir, isWin: opts.isWin });
    if (!matched.ok) return matched;
    selected = matched.entries;
  }

  const storeDir = getBackupStoreDir(opts);
  const readBlobAsync = typeof opts._readBlobAsync === 'function' ? opts._readBlobAsync : readAndVerifyBlobAsync;
  const fromLabel = loadedA.isEmpty ? 'backup:empty' : `backup:${loadedA.snapshot.id}`;
  const toLabel = loadedB.isEmpty ? 'backup:empty' : `backup:${loadedB.snapshot.id}`;
  const includeDiff = opts.includeDiff !== false;
  const files = [];
  let blobReads = 0;

  for (const item of selected) {
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
    let blobA = null;
    let blobB = null;
    if (includeDiff && item.status !== 'identical' && item.status !== 'symlink-changed') {
      if (item.before?.kind === 'file') {
        blobReads += 1;
        blobA = await readBlobAsync(storeDir, item.before.sha256, opts.maxFileBytes ?? MAX_FILE_BYTES);
      }
      if (item.after?.kind === 'file') {
        blobReads += 1;
        blobB = await readBlobAsync(storeDir, item.after.sha256, opts.maxFileBytes ?? MAX_FILE_BYTES);
      }
    }
    files.push(buildJoinedDiffFile(item, { fromLabel, toLabel, blobA, blobB, opts }));
  }

  return {
    ok: true,
    mode: 'snapshot-to-snapshot',
    fromSnapshotId: loadedA.isEmpty ? null : loadedA.snapshot.id,
    toSnapshotId: loadedB.isEmpty ? null : loadedB.snapshot.id,
    snapshotId: loadedB.isEmpty ? (loadedA.isEmpty ? null : loadedA.snapshot.id) : loadedB.snapshot.id,
    blobReads,
    summary: summarizeDiffFiles(files),
    files,
  };
}

function isPartialTargetedSnapshot(snap) {
  if (!snap || typeof snap !== 'object') return false;
  const t = String(snap.trigger || '').trim().toLowerCase();
  if (t === 'pre-restore' || t === 'import') return true;
  return t.startsWith('auto:') && t !== 'auto:periodic';
}

function computePathHistoryFromSnapshots(targetPath, fullSnapshots, opts = {}) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const allByKey = new Map();
  for (const snap of fullSnapshots) {
    for (const e of Array.isArray(snap?.entries) ? snap.entries : []) {
      if (typeof e?.path !== 'string') continue;
      const k = normalizeCatalogPathKey(e.path, isWin);
      if (!allByKey.has(k)) allByKey.set(k, e);
    }
  }
  const matchRes = resolvePathSelector(targetPath, [...allByKey.values()], { homeDir: opts.homeDir, isWin });
  if (!matchRes.ok) return matchRes;

  const matchedKeys = new Set(matchRes.entries.map((e) => normalizeCatalogPathKey(e.path, isWin)));
  const chronological = [...fullSnapshots].reverse();
  const prevStateByKey = new Map();
  const revisions = [];

  for (const snap of chronological) {
    const snapMap = new Map();
    const snapEntries = Array.isArray(snap?.entries) ? snap.entries : [];
    const snapHasShell = snapEntries.some((e) => classifyBackupEntryCategory(e) === 'shell-profile');
    for (const e of snapEntries) {
      if (typeof e?.path !== 'string') continue;
      const k = normalizeCatalogPathKey(e.path, isWin);
      if (matchedKeys.has(k)) snapMap.set(k, e);
    }
    const skippedList = (Array.isArray(snap?.skipped) ? snap.skipped : [])
      .filter((sk) => typeof sk?.path === 'string')
      .map((sk) => normalizeCatalogPathKey(sk.path, isWin));
    const sep = isWin ? '\\' : '/';
    const isSkippedPathOrAncestor = (k) =>
      skippedList.some((sk) => sk === k || k.startsWith(sk.endsWith(sep) ? sk : sk + sep));
    for (const key of matchedKeys) {
      const prev = prevStateByKey.get(key) || null;
      const cur = snapMap.get(key) || null;
      if (!prev && !cur) continue;
      // Do not emit phantom removals for partial snapshots, skipped files/ancestors, non-shell default snapshots, or other backup scopes (#646).
      if (
        prev &&
        !cur &&
        (isPartialTargetedSnapshot(snap) ||
          isSkippedPathOrAncestor(key) ||
          (classifyBackupEntryCategory(prev.entry) === 'shell-profile' && !snapHasShell) ||
          (prev.scope && snap.scope && prev.scope !== snap.scope))
      ) {
        continue;
      }
      if (prev && cur) {
        const sameFile =
          prev.entry.kind === 'file' && cur.kind === 'file' && typeof prev.entry.sha256 === 'string' && prev.entry.sha256 === cur.sha256;
        const sameLink =
          prev.entry.kind === 'symlink' && cur.kind === 'symlink' && String(prev.entry.symlinkTarget || '') === String(cur.symlinkTarget || '');
        const sameAbsent =
          prev.entry.kind === 'absent' && cur.kind === 'absent' && prev.entry.createdSha256 === cur.createdSha256;
        if (sameFile || sameLink || sameAbsent) continue;
      }
      const rep = cur || prev.entry;
      const category = classifyBackupEntryCategory(rep);
      const harness = inferEntryHarness(rep.path, category);
      const status = cur?.kind === 'absent'
        ? 'absent-receipt'
        : !prev && cur
          ? 'added'
          : prev && !cur
            ? 'removed'
            : prev.entry.kind === 'symlink' || cur.kind === 'symlink'
              ? 'symlink-changed'
              : 'modified';
      const prevSize = prev?.entry?.sizeBytes ?? 0;
      const curSize = cur?.sizeBytes ?? 0;
      revisions.push({
        snapshotId: snap.id,
        createdAt: snap.createdAt || null,
        trigger: snap.trigger || 'auto',
        note: snap.note || '',
        pinned: Boolean(snap.pinned),
        path: rep.path,
        kind: cur?.kind || prev.entry.kind || 'file',
        status,
        sha256: cur?.sha256 || null,
        previousSha256: prev?.entry?.sha256 || null,
        symlinkTarget: cur?.symlinkTarget || null,
        sizeBytes: cur ? curSize : 0,
        sizeDelta: cur ? curSize - prevSize : -prevSize,
        category,
        harness,
        previousSnapshotId: prev?.snapshotId || null,
      });
      if (cur) prevStateByKey.set(key, { entry: cur, snapshotId: snap.id, scope: snap.scope || null });
      else prevStateByKey.delete(key);
    }
  }

  const ordered = opts.order === 'asc' ? revisions : revisions.reverse();
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : ordered.length;
  const sliced = ordered.slice(0, limit);
  const resolvedPaths = [...new Set(matchRes.entries.map((e) => e.path))];
  return {
    ok: true,
    query: targetPath,
    paths: resolvedPaths,
    path: resolvedPaths[0] || targetPath,
    totalRevisions: ordered.length,
    truncated: sliced.length < ordered.length,
    revisions: sliced,
  };
}

function collectScanErrors(listed) {
  return (Array.isArray(listed?.scanErrors) ? listed.scanErrors : []).map((e) => e?.path || e?.file || 'corrupt-manifest');
}

/**
 * Chronological distinct revisions of a file path across snapshots (skipping unchanged snapshots).
 *
 * @param {string} targetPath
 * @param {Record<string, any>} [opts]
 */
export function pathHistory(targetPath, opts = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, code: 'EINVAL', error: 'Path cannot be empty' };
  const listed = listBackupSnapshots(opts);
  if (!listed.ok) return listed;
  const fullSnapshots = [];
  const unreadableSnapshots = collectScanErrors(listed);
  for (const s of listed.snapshots) {
    const got = getBackupSnapshot(s.id, opts);
    if (got.ok && got.snapshot) fullSnapshots.push(got.snapshot);
    else unreadableSnapshots.push(s.id);
  }
  const res = computePathHistoryFromSnapshots(targetPath, fullSnapshots, opts);
  return res.ok && unreadableSnapshots.length > 0 ? { ...res, incomplete: true, unreadableSnapshots } : res;
}

/**
 * Async variant of `pathHistory`.
 *
 * @param {string} targetPath
 * @param {Record<string, any>} [opts]
 */
export async function pathHistoryAsync(targetPath, opts = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return { ok: false, code: 'EINVAL', error: 'Path cannot be empty' };
  const listed = await listBackupSnapshotsAsync(opts);
  if (!listed.ok) return listed;
  const fullSnapshots = [];
  const unreadableSnapshots = collectScanErrors(listed);
  for (const s of listed.snapshots) {
    if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup history cancelled' };
    const got = await getBackupSnapshotAsync(s.id, opts);
    if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup history cancelled' };
    if (got.ok && got.snapshot) fullSnapshots.push(got.snapshot);
    else unreadableSnapshots.push(s.id);
  }
  const res = computePathHistoryFromSnapshots(targetPath, fullSnapshots, opts);
  return res.ok && unreadableSnapshots.length > 0 ? { ...res, incomplete: true, unreadableSnapshots } : res;
}

function buildBackupLogFromSnapshots(fullSnapshots, opts = {}) {
  const harnessFilter = typeof opts.harness === 'string' && opts.harness.trim() ? opts.harness.trim().toLowerCase() : null;
  const triggerFilter = typeof opts.trigger === 'string' && opts.trigger.trim() ? opts.trigger.trim().toLowerCase() : null;
  const categoryFilter = typeof opts.category === 'string' && opts.category.trim() ? opts.category.trim().toLowerCase() : null;
  const entries = [];

  for (let i = 0; i < fullSnapshots.length; i++) {
    const snap = fullSnapshots[i];
    const prev = i + 1 < fullSnapshots.length ? fullSnapshots[i + 1] : null;
    if (triggerFilter && !matchesTriggerFilter(snap.trigger, triggerFilter)) continue;
    const joined = diffSnapshotManifests(prev, snap, { isWin: opts.isWin });
    let changed = joined.entries.filter((e) => e.status !== 'identical');
    const allCategories = [...new Set(joined.entries.map((e) => e.category))];
    const allHarnesses = [...new Set(joined.entries.map((e) => e.harness))];

    if (harnessFilter) {
      changed = changed.filter((e) => e.harness === harnessFilter || (harnessFilter === 'shell' && e.category === 'shell-profile'));
      if (changed.length === 0 && !(prev === null && allHarnesses.includes(harnessFilter))) continue;
    }
    if (categoryFilter) {
      changed = changed.filter((e) => e.category === categoryFilter);
      if (changed.length === 0) continue;
    }

    const delta = {
      added: changed.filter((e) => e.status === 'added').length,
      removed: changed.filter((e) => e.status === 'removed').length,
      modified: changed.filter((e) => e.status === 'modified').length,
      symlinkChanged: changed.filter((e) => e.status === 'symlink-changed').length,
      unchanged: joined.summary.identical,
    };
    const changedFiles = changed.map((e) => ({
      path: e.path,
      status: e.status,
      kind: e.kind,
      category: e.category,
      harness: e.harness,
      sizeDelta: (e.after?.sizeBytes ?? 0) - (e.before?.sizeBytes ?? 0),
    }));

    entries.push({
      id: snap.id,
      createdAt: snap.createdAt || null,
      trigger: snap.trigger || 'auto',
      note: snap.note || '',
      pinned: Boolean(snap.pinned),
      scope: snap.scope || null,
      entryCount: Array.isArray(snap.entries) ? snap.entries.length : 0,
      totalSizeBytes: (snap.entries || []).reduce((acc, e) => acc + (Number(e?.sizeBytes) || 0), 0),
      previousSnapshotId: prev?.id || null,
      delta,
      categories: allCategories,
      harnesses: allHarnesses,
      hasShellProfile: allCategories.includes('shell-profile'),
      hasShellProfileChanges: changedFiles.some((f) => f.category === 'shell-profile'),
      changedFiles,
    });
  }

  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : entries.length;
  const sliced = entries.slice(0, limit);
  return {
    ok: true,
    mode: 'timeline',
    totalSnapshots: entries.length,
    returnedSnapshots: sliced.length,
    truncated: sliced.length < entries.length,
    entries: sliced,
  };
}

function filterPathHistoryResult(hist, opts) {
  let revisions = hist.revisions;
  if (opts.trigger) revisions = revisions.filter((r) => matchesTriggerFilter(r.trigger, opts.trigger));
  if (opts.harness) {
    const h = String(opts.harness).trim().toLowerCase();
    revisions = revisions.filter((r) => r.harness === h || (h === 'shell' && r.category === 'shell-profile'));
  }
  const limit = Number.isInteger(opts.limit) && opts.limit > 0 ? opts.limit : revisions.length;
  const sliced = revisions.slice(0, limit);
  return { ...hist, mode: 'path', totalRevisions: revisions.length, truncated: sliced.length < revisions.length, revisions: sliced };
}

/**
 * Build backup timeline log (or per-path history when `opts.path` is set), synchronously.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: boolean, mode?: string, totalSnapshots?: number, returnedSnapshots?: number, totalRevisions?: number, truncated?: boolean, entries?: any[], revisions?: any[], path?: string, paths?: string[], query?: string, incomplete?: boolean, unreadableSnapshots?: string[], code?: string, error?: string, matches?: string[] }}
 */
export function buildBackupLog(opts = {}) {
  if (typeof opts.path === 'string' && opts.path.trim()) {
    const hist = pathHistory(opts.path, { ...opts, limit: undefined });
    if (!hist.ok) return hist;
    return filterPathHistoryResult(hist, opts);
  }
  const listed = listBackupSnapshots(opts);
  if (!listed.ok) return listed;
  const fullSnapshots = [];
  const unreadableSnapshots = collectScanErrors(listed);
  for (const s of listed.snapshots) {
    const got = getBackupSnapshot(s.id, opts);
    if (got.ok && got.snapshot) fullSnapshots.push(got.snapshot);
    else unreadableSnapshots.push(s.id);
  }
  const res = buildBackupLogFromSnapshots(fullSnapshots, opts);
  return unreadableSnapshots.length > 0 ? { ...res, incomplete: true, unreadableSnapshots } : res;
}

/**
 * Async variant of `buildBackupLog`.
 *
 * @param {Record<string, any>} [opts]
 * @returns {Promise<{ ok: boolean, mode?: string, totalSnapshots?: number, returnedSnapshots?: number, totalRevisions?: number, truncated?: boolean, entries?: any[], revisions?: any[], path?: string, paths?: string[], query?: string, incomplete?: boolean, unreadableSnapshots?: string[], code?: string, error?: string, matches?: string[] }>}
 */
export async function buildBackupLogAsync(opts = {}) {
  if (typeof opts.path === 'string' && opts.path.trim()) {
    const hist = await pathHistoryAsync(opts.path, { ...opts, limit: undefined });
    if (!hist.ok) return hist;
    return filterPathHistoryResult(hist, opts);
  }
  const listed = await listBackupSnapshotsAsync(opts);
  if (!listed.ok) return listed;
  const fullSnapshots = [];
  const unreadableSnapshots = collectScanErrors(listed);
  for (const s of listed.snapshots) {
    if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup log cancelled' };
    const got = await getBackupSnapshotAsync(s.id, opts);
    if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup log cancelled' };
    if (got.ok && got.snapshot) fullSnapshots.push(got.snapshot);
    else unreadableSnapshots.push(s.id);
  }
  const res = buildBackupLogFromSnapshots(fullSnapshots, opts);
  return unreadableSnapshots.length > 0 ? { ...res, incomplete: true, unreadableSnapshots } : res;
}

/**
 * Fast read-only live drift check for a single snapshot entry (used for Time Machine drift badges).
 *
 * @param {{ path: string, kind?: string, sha256?: string, symlinkTarget?: string, category?: string }} entry
 * @param {Record<string, any>} [opts]
 * @returns {'in-sync' | 'changed' | 'missing' | 'unknown'}
 */
export function computeEntryLiveDrift(entry, opts = {}) {
  if (!entry || typeof entry.path !== 'string' || !entry.path) return 'unknown';
  const effectivePath = opts.remapLegacy ? remapLegacyConfigEntryPath(entry.path, opts) : entry.path;
  // Enforce the exact same physical allowed-root, symlink-ancestry, remote/UNC, and protected-auth boundary as live diff (#646 R3).
  if (isRemoteOrWslUncPath(effectivePath)) return 'unknown';
  if (classifyLiveBackupPath(effectivePath, opts) !== null) return 'unknown';
  if (entry.kind === 'symlink') {
    try {
      const lst = fs.lstatSync(effectivePath);
      if (!lst.isSymbolicLink()) return 'changed';
      return fs.readlinkSync(effectivePath) === String(entry.symlinkTarget || '') ? 'in-sync' : 'changed';
    } catch (err) {
      return err && typeof err === 'object' && 'code' in err && err.code === 'ENOENT' ? 'missing' : 'unknown';
    }
  }
  if (entry.kind !== 'file' || typeof entry.sha256 !== 'string' || !SHA256_HEX_RE.test(entry.sha256)) return 'unknown';
  // Never follow symlinks on drift checks (including shell profiles): a symlinked replacement reports `unknown`.
  const read = readRegularFileNoFollowSafe(effectivePath, { maxBytes: MAX_FILE_BYTES });
  if (read.status !== 'ok' || read.truncated) return read.status === 'missing' ? 'missing' : 'unknown';
  return crypto.createHash('sha256').update(read.bytes).digest('hex') === entry.sha256 ? 'in-sync' : 'changed';
}
