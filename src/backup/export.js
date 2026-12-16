// Snapshot export (sync/async, optionally redacted) and verified snapshot import.

import { isPathOrSubtreeWindowsMountInWsl, isProjectPathWindowsMountInWsl } from '../checked-removal.js';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isWriteLockPath } from '../atomic-stage.js';
import {
  EXPORT_FORMAT_VERSION,
  exportBackupSnapshotUnlockedAsync,
  isSafeExportRelPath,
  mapEntryToExportRelPath,
  redactExportBuffer,
  tildeHomePath,
  validateAncestorsNoSymlinkEscape,
} from '../backup-export-helpers.js';
import { captureDestSnapshot, prepareExportDestination, publishAuditedExportStaging } from '../backup-export-stage.js';
import { enrichSnapshotManifestV2, isSupportedBackupSchema, validateLogicalPathToken } from '../backup-manifest-v2.js';
import { resolveRefInStore, resolveRefInStoreAsync } from '../backup-ops.js';
import { scanAllBackupSidecarSizes } from '../backup-sidecars.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { getAppVersion } from '../app-version.js';
import {
  readAndVerifyBlob,
  readAndVerifyBlobAsync,
  readFileSingleFdForBackup,
  writeBlobAtomic,
  writeFileAtomicSecure,
  writeFileAtomicSecureAsync,
} from './blobs.js';
import {
  BACKUP_SCHEMA_VERSION,
  MAX_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  exactFsKey,
  generateSnapshotId,
  isValidSnapshotId,
  yieldAsyncTick,
} from './constants.js';
import {
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  readSnapshotManifestFile,
  readSnapshotManifestFileAsync,
  scanBlobSizes,
  validateManifestEntry,
} from './manifests.js';
import {
  classifyPathExclusion,
  computeBackupScope,
  getAllowedBackupRoots,
  getBackupStoreDir,
  isBinaryBuffer,
  isPathInsideOrEqual,
  isProtectedBackupAuthPath,
  localCodexHome,
  resolveBackupConfigDir,
  resolveBackupPolicy,
} from './policy.js';
import { hasExplicitBackupStoreOverride, withBackupStoreLock, withBackupStoreLockAsync } from './store.js';

function validateExportDestinationSync(destDir, opts) {
  if (typeof destDir !== 'string' || !destDir.trim()) {
    return { ok: false, error: { ok: false, code: 'EINVAL', error: 'Export destination directory is required' } };
  }
  if (isRemoteOrWslUncPath(destDir)) {
    return { ok: false, error: { ok: false, code: 'EACCES', error: 'Refused to export to remote/UNC path' } };
  }

  const absDest = path.resolve(destDir.trim());
  const mountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText };
  if (isPathOrSubtreeWindowsMountInWsl(absDest, { ...mountOpts, checkSubtree: false })) return { ok: false, error: { ok: false, code: 'EACCES', error: 'Refused to export to Windows-backed WSL mount' } };
  if (isWriteLockPath(absDest)) {
    return { ok: false, error: { ok: false, code: 'EINVAL', error: 'Export destination is reserved for the atomic write lock.' } };
  }
  const rootParsed = path.parse(absDest).root;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const configDir = resolveBackupConfigDir(opts);

  if (exactFsKey(absDest) === exactFsKey(rootParsed) || exactFsKey(absDest) === exactFsKey(homeDir)) {
    return { ok: false, error: { ok: false, code: 'EACCES', error: 'Refused to export directly into filesystem root or home directory' } };
  }

  const initialDest = captureDestSnapshot(absDest);
  if (initialDest.ok === false) return { ok: false, error: initialDest };

  return { ok: true, absDest, homeDir, configDir, mountOpts, initialDestSnapshot: initialDest.snapshot };
}

function planExportSnapshotItems(dirs, snapshot, absDest, homeDir, configDir, mountOpts) {
  const plan = [];
  const skipped = [];
  const seenExportPaths = new Set();

  for (const entry of snapshot.entries || []) {
    if (entry.kind !== 'file') {
      skipped.push({ path: entry.path, reason: 'symlink-not-exported' });
      continue;
    }
    const verified = readAndVerifyBlob(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
    if (!verified.ok) {
      return { ok: false, error: { ok: false, code: 'ECORRUPT', error: `Export aborted: ${verified.error}`, corruptedPath: entry.path } };
    }
    const relPath = mapEntryToExportRelPath(entry.path, {
      homeDir,
      configDir,
      platform: snapshot.platform || process.platform,
      isPathInsideOrEqual,
    });
    const outPath = path.resolve(absDest, relPath);
    if (isWriteLockPath(outPath)) {
      return { ok: false, error: { ok: false, code: 'EINVAL', error: 'Export target is reserved for the atomic write lock.', path: outPath } };
    }
    if (!isPathInsideOrEqual(outPath, absDest) || exactFsKey(outPath) === exactFsKey(absDest)) {
      return { ok: false, error: { ok: false, code: 'EACCES', error: `Export path traversal blocked for "${entry.path}"` } };
    }
    if (isProjectPathWindowsMountInWsl(absDest, outPath, mountOpts)) return { ok: false, error: { ok: false, code: 'EACCES', error: `Refused to export onto Windows-backed WSL mount: ${outPath}` } };
    const exportKey = exactFsKey(outPath);
    if (seenExportPaths.has(exportKey)) {
      return {
        ok: false,
        error: {
          ok: false,
          code: 'ECOLLISION',
          error: `Export filename collision at "${relPath}" for "${entry.path}"`,
        },
      };
    }
    seenExportPaths.add(exportKey);

    plan.push({
      originalPath: entry.path,
      relPath,
      sha256: entry.sha256,
      mode: (Number(entry.mode) & 0o777) || 0o600,
      category: entry.shellProfile ? 'shell-profile' : entry.category || null,
    });
  }

  return { ok: true, plan, skipped };
}

function writeExportedSnapshotFiles(dirs, snapId, snapshot, plan, skipped, prep, homeDir, redact, mountOpts) {
  const { writeRoot, stage } = prep;
  let realDest = prep.finalDest;
  const exported = [];
  /** @type {Array<{ path: string, relPath: string, sha256: string }>} */
  const exportFiles = [];
  for (const item of plan) {
    const outPath = path.resolve(writeRoot, item.relPath);
    if (isProjectPathWindowsMountInWsl(writeRoot, outPath, mountOpts)) return { ok: false, code: 'EACCES', error: `Refused to export onto Windows-backed WSL mount: ${outPath}` };
    const outParent = path.dirname(outPath);
    const ancCheck = validateAncestorsNoSymlinkEscape(outParent, writeRoot);
    if (!ancCheck.ok) {
      return { ok: false, code: 'EACCES', error: ancCheck.error };
    }
    fs.mkdirSync(outParent, { recursive: true });
    const realParent = fs.realpathSync(outParent);
    if (!isPathInsideOrEqual(realParent, writeRoot)) {
      return { ok: false, code: 'EACCES', error: `Refused symlinked export subdirectory: ${outParent}` };
    }
    try {
      const lst = fs.lstatSync(outPath);
      if (lst.isSymbolicLink() || lst.isDirectory()) {
        return { ok: false, code: 'EACCES', error: `Refused to overwrite symlink/directory at ${outPath}` };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') throw err;
    }

    const blob = readAndVerifyBlob(dirs.storeDir, item.sha256, MAX_FILE_BYTES, { keepBuffer: true });
    if (!blob.ok) {
      return { ok: false, code: 'ECORRUPT', error: `Export aborted during write: ${blob.error}`, corruptedPath: item.originalPath };
    }
    let outBuf = blob.buffer;
    let wasRedacted = false;
    if (redact) {
      const red = redactExportBuffer(blob.buffer, item.originalPath, homeDir, isBinaryBuffer, item.category);
      if (red.ok === false) {
        skipped.push({ path: item.originalPath, reason: red.reason });
        continue;
      }
      outBuf = red.buffer;
      wasRedacted = red.redacted;
    }
    // Owner-only permissions: an unredacted export holds the same secrets as the live configs.
    writeFileAtomicSecure(outPath, outBuf, item.mode & 0o700 || 0o600);
    exported.push({
      originalPath: item.originalPath,
      exportedPath: path.resolve(realDest, item.relPath),
      sizeBytes: outBuf.length,
      ...(redact ? { redacted: wasRedacted } : {}),
    });
    exportFiles.push({
      path: redact ? tildeHomePath(item.originalPath, homeDir) : item.originalPath,
      relPath: item.relPath.split(path.sep).join('/'),
      sha256: crypto.createHash('sha256').update(outBuf).digest('hex'),
    });
  }

  const manifestOut = path.join(writeRoot, 'manifest.json');
  if (isProjectPathWindowsMountInWsl(writeRoot, manifestOut, mountOpts)) return { ok: false, code: 'EACCES', error: `Refused to export onto Windows-backed WSL mount: ${manifestOut}` };
  try {
    const lst = fs.lstatSync(manifestOut);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: `Refused to overwrite symlink/directory at ${manifestOut}` };
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') throw err;
  }
  const exportInfo = { formatVersion: EXPORT_FORMAT_VERSION, redacted: redact, files: exportFiles };
  const manifestPayload = redact
    ? {
        // A redacted export is for sharing: no home paths, notes or original hashes.
        schema: snapshot.schema,
        id: snapshot.id,
        createdAt: snapshot.createdAt,
        trigger: snapshot.trigger,
        platform: snapshot.platform,
        hmVersion: snapshot.hmVersion,
        entries: (snapshot.entries || []).map((e) => ({ path: tildeHomePath(e.path, homeDir), kind: e.kind })),
        export: exportInfo,
      }
    : { ...snapshot, export: exportInfo };
  writeFileAtomicSecure(manifestOut, JSON.stringify(manifestPayload, null, 2) + '\n', 0o600);
  if (stage) {
    const pub = publishAuditedExportStaging(stage);
    if (!pub.ok) return pub;
    realDest = pub.destDir;
  }

  return {
    ok: true,
    snapshotId: snapId,
    destDir: realDest,
    manifestPath: path.join(realDest, 'manifest.json'),
    redacted: redact,
    ...(redact
      ? {}
      : {
          warning:
            'Exported files are unredacted plaintext and can contain API keys, tokens and other secrets. Use --redact for a copy you can share.',
        }),
    exported,
    skipped,
  };
}

/**
 * @feature backup-store
 * @boundary Exports snapshot contents to a validated local directory while rejecting UNC/root/home/symlink-escape destinations.
 */
export function exportBackupSnapshot(id, destDir, opts = {}) {
  const redact = Boolean(opts.redact);
  const destInfo = validateExportDestinationSync(destDir, opts);
  if (!destInfo.ok) return destInfo.error;
  const { absDest, homeDir, configDir, mountOpts, initialDestSnapshot } = destInfo;

  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(
    storeDir,
    (dirs) => {
      const resolved = resolveRefInStore(dirs, id, loadAllSnapshotsDetailed, opts);
      if (!resolved.ok) return resolved;
      const snapId = resolved.id;
      const got = readSnapshotManifestFile(dirs.snapshotsDir, snapId);
      if (!got.ok) return got;
      if (opts.expectedManifestDigest && crypto.createHash('sha256').update(JSON.stringify(got.snapshot)).digest('hex') !== opts.expectedManifestDigest) {
        return { ok: false, code: 'ESTALE', error: 'Snapshot changed while leak audit or confirmation was pending; re-run export' };
      }

      const { snapshot } = got;
      const planned = planExportSnapshotItems(dirs, snapshot, absDest, homeDir, configDir, mountOpts);
      if (!planned.ok) return planned.error;

      if (isProjectPathWindowsMountInWsl(absDest, path.join(absDest, 'manifest.json'), mountOpts)) return { ok: false, code: 'EACCES', error: 'Refused to export onto Windows-backed WSL mount' };
      const prep = prepareExportDestination(absDest, {
        requireEmptyDest: Boolean(opts.requireEmptyDest),
        redact,
        initialDestSnapshot,
        expectedDestPin: opts.expectedDestPin || null,
        plan: planned.plan,
      });
      if (!prep.ok) return prep;
      using _resources = prep.resources;
      return writeExportedSnapshotFiles(dirs, snapId, snapshot, planned.plan, planned.skipped, prep, homeDir, redact, mountOpts);
    },
    {
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      lockless: opts.lockless === true,
    }
  );
}

/** Non-blocking async variant of `exportBackupSnapshot` for TUI callers (#645). */
export async function exportBackupSnapshotAsync(id, destDir, opts = {}) {
  if (opts?.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup export cancelled' };
  if (typeof destDir !== 'string' || !destDir.trim()) return { ok: false, code: 'EINVAL', error: 'Export destination directory is required' };
  if (isRemoteOrWslUncPath(destDir)) return { ok: false, code: 'EACCES', error: 'Refused to export to remote/UNC path' };
  const absDest = path.resolve(destDir.trim());
  if (isWriteLockPath(absDest)) return { ok: false, code: 'EINVAL', error: 'Export destination is reserved for the atomic write lock.' };
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const configDir = resolveBackupConfigDir(opts);
  if (exactFsKey(absDest) === exactFsKey(path.parse(absDest).root) || exactFsKey(absDest) === exactFsKey(homeDir)) {
    return { ok: false, code: 'EACCES', error: 'Refused to export directly into filesystem root or home directory' };
  }
  try {
    const lst = await fs.promises.lstat(absDest);
    if (lst.isSymbolicLink() || !lst.isDirectory()) return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
  } catch (err) {
    if (err?.code !== 'ENOENT') return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    (dirs) => exportBackupSnapshotUnlockedAsync(dirs, id, destDir, { ...opts, absDest, homeDir, configDir }, {
      resolveRefInStoreAsync, loadAllSnapshotsDetailedAsync, readSnapshotManifestFileAsync, readAndVerifyBlobAsync,
      yieldAsyncTick, isPathInsideOrEqual, exactFsKey, isBinaryBuffer, writeFileAtomicSecureAsync, maxFileBytes: MAX_FILE_BYTES,
    }),
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs, signal: opts.signal }
  );
}

/** @returns {Record<string, any>} */
function planImportSnapshotEntries(srcDir, opts) {
  if (typeof srcDir !== 'string' || !srcDir.trim()) {
    return { ok: false, error: { ok: false, code: 'EINVAL', error: 'Import source directory is required' } };
  }
  if (isRemoteOrWslUncPath(srcDir)) {
    return { ok: false, error: { ok: false, code: 'EACCES', error: 'Refused to import from remote/UNC path' } };
  }
  const absSrc = path.resolve(srcDir.trim());
  const mountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText };
  if (isPathOrSubtreeWindowsMountInWsl(absSrc, { ...mountOpts, checkSubtree: false })) return { ok: false, error: { ok: false, code: 'EACCES', error: 'Refused to import from Windows-backed WSL mount' } };
  let realSrc;
  try {
    const lst = fs.lstatSync(absSrc);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, error: { ok: false, code: 'EACCES', error: 'Import source must be a non-symlink directory' } };
    }
    realSrc = fs.realpathSync(absSrc);
  } catch (err) {
    if (err?.code === 'ENOENT') return { ok: false, error: { ok: false, code: 'ENOENT', error: `Import source directory not found: ${absSrc}` } };
    return { ok: false, error: { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) } };
  }

  const manifestPath = path.join(realSrc, 'manifest.json');
  if (isProjectPathWindowsMountInWsl(realSrc, manifestPath, mountOpts)) return { ok: false, error: { ok: false, code: 'EACCES', error: 'Refused to import manifest from Windows-backed WSL mount' } };
  const read = readFileSingleFdForBackup(manifestPath, MAX_MANIFEST_BYTES);
  if (read.status !== 'file') {
    return {
      ok: false,
      error: {
        ok: false,
        code: read.reason === 'not-found' ? 'ENOENT' : 'EINVAL',
        error: `Import source has no readable manifest.json (${read.status === 'symlink' ? 'symlink' : read.reason})`,
      },
    };
  }
  let manifest;
  try {
    manifest = JSON.parse(read.buffer.toString('utf8'));
  } catch {
    return { ok: false, error: { ok: false, code: 'ECORRUPT', error: 'Import manifest.json is not valid JSON' } };
  }
  if (!manifest || typeof manifest !== 'object' || !isSupportedBackupSchema(manifest.schema) || !Array.isArray(manifest.entries)) {
    return { ok: false, error: { ok: false, code: 'ECORRUPT', error: 'Import manifest.json is not a supported backup export manifest' } };
  }
  if (manifest.export?.redacted === true) {
    return {
      ok: false,
      error: {
        ok: false,
        code: 'EREDACTED',
        error: 'Refused to import a redacted export: restoring it would replace live secrets with [REDACTED] placeholders.',
      },
    };
  }
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const configDir = resolveBackupConfigDir(opts);
  /** @type {Map<string, string>} */
  const relByPath = new Map();
  if (Array.isArray(manifest.export?.files)) {
    for (const f of manifest.export.files) {
      if (!f || typeof f.path !== 'string') continue;
      if (!isSafeExportRelPath(f.relPath)) {
        return { ok: false, error: { ok: false, code: 'EACCES', error: `Import path traversal blocked for "${f.path}"` } };
      }
      relByPath.set(f.path, f.relPath);
    }
  }

  const plan = [];
  const skipped = [];
  const allowedRoots = getAllowedBackupRoots(opts);
  const importStoreDir = getBackupStoreDir(opts);
  for (let i = 0; i < manifest.entries.length; i++) {
    const entry = manifest.entries[i];
    if (!validateManifestEntry(entry)) {
      return { ok: false, error: { ok: false, code: 'ECORRUPT', error: `Import manifest has a malformed entry at index ${i}` } };
    }
    if (entry.kind !== 'file') {
      skipped.push({ path: entry.path, reason: 'symlink-not-imported' });
      continue;
    }
    if (isProtectedBackupAuthPath(entry.path)) {
      skipped.push({ path: entry.path, reason: 'protected-auth' });
      continue;
    }
    // The same root and exclusion rules as capture and restore: a crafted manifest cannot name any path.
    const excl = classifyPathExclusion(entry.path, { allowedRoots, storeDir: importStoreDir, configDir });
    if (excl) {
      skipped.push({ path: entry.path, reason: excl });
      continue;
    }
    const relPath =
      relByPath.get(entry.path) ??
      mapEntryToExportRelPath(entry.path, { homeDir, configDir, platform: manifest.platform || process.platform, isPathInsideOrEqual });
    if (!isSafeExportRelPath(relPath)) {
      return { ok: false, error: { ok: false, code: 'EACCES', error: `Import path traversal blocked for "${entry.path}"` } };
    }
    const filePath = path.resolve(realSrc, ...relPath.split(/[\\/]+/));
    if (!isPathInsideOrEqual(filePath, realSrc) || exactFsKey(filePath) === exactFsKey(realSrc)) {
      return { ok: false, error: { ok: false, code: 'EACCES', error: `Import path traversal blocked for "${entry.path}"` } };
    }
    const anc = validateAncestorsNoSymlinkEscape(path.dirname(filePath), realSrc);
    if (!anc.ok) return { ok: false, error: { ok: false, code: 'EACCES', error: anc.error } };
    if (isProjectPathWindowsMountInWsl(realSrc, filePath, mountOpts)) return { ok: false, error: { ok: false, code: 'EACCES', error: `Refused to import from Windows-backed WSL mount: ${filePath}` } };
    plan.push({ entry, filePath });
  }
  if (plan.length === 0) {
    return {
      ok: false,
      error: {
        ok: false,
        code: 'ENOTHING',
        error: 'Nothing to import: every entry is a symlink, a protected auth file, or outside the backup roots of this machine.',
        skipped,
      },
    };
  }
  return { ok: true, realSrc, manifest, plan, skipped, configDir, importStoreDir };
}

function importBackupSnapshotUnlocked(dirs, { realSrc, manifest, plan, skipped, configDir }, opts) {
  const maxStoreBytes = resolveBackupPolicy(opts).maxStoreBytes;
  const sidecars = scanAllBackupSidecarSizes(dirs.storeDir);
  const blobScan = scanBlobSizes(dirs.blobsDir);
  const unknownErr = blobScan.errors?.[0] || (sidecars.errors || []).find((e) => e?.sizeUnknown);
  if (unknownErr) return { ok: false, code: 'EIO', error: `Import aborted: cannot verify backup store size against cap (${unknownErr.code || unknownErr.error || 'EIO'})` };
  let sidecarBytes = sidecars.unownedBytes || 0;
  for (const sz of sidecars.bySnapshotId.values()) sidecarBytes += sz || 0;
  let usedBytes = blobScan.totalBytes + sidecarBytes;
  /** @type {string[]} */
  const createdBlobs = [];
  const abort = (result) => {
    for (const blobPath of createdBlobs) {
      try {
        fs.unlinkSync(blobPath);
      } catch {
        // Best effort: an orphan blob is collected by the next prune.
      }
    }
    return result;
  };
  const entries = [];
  const imported = [];
  for (const { entry, filePath } of plan) {
    const file = readFileSingleFdForBackup(filePath, MAX_FILE_BYTES);
    if (file.status !== 'file') {
      return abort({
        ok: false,
        code: file.status === 'symlink' ? 'EACCES' : 'ENOENT',
        error: `Import aborted: exported file for "${entry.path}" is ${file.status === 'symlink' ? 'a symlink' : `unreadable (${file.reason})`}`,
      });
    }
    const sha256 = crypto.createHash('sha256').update(file.buffer).digest('hex');
    if (sha256 !== entry.sha256) {
      return abort({
        ok: false,
        code: 'ECORRUPT',
        error: `Import aborted: exported file for "${entry.path}" does not match its manifest hash`,
      });
    }
    const prevBlobBytes = blobScan.sizes.get(sha256) || 0;
    const blob = writeBlobAtomic(dirs.storeDir, dirs.blobsDir, file.buffer, {
      remainingBudgetBytes: Math.max(0, maxStoreBytes - usedBytes) + prevBlobBytes,
    });
    if (!blob.ok) {
      return abort({ ok: false, code: 'ESTORECAP', error: 'Import aborted: the backup store size cap would be exceeded' });
    }
    if (blob.createdNew) createdBlobs.push(blob.blobPath);
    const nextBlobBytes = Number(blob.compressedBytes) || prevBlobBytes;
    blobScan.sizes.set(sha256, nextBlobBytes);
    usedBytes += nextBlobBytes - prevBlobBytes;
    entries.push({ path: entry.path, kind: 'file', sha256, sizeBytes: file.buffer.length, mode: (Number(entry.mode) & 0o777) || 0o600, mtimeMs: Number.isFinite(Number(entry.mtimeMs)) ? Math.trunc(Number(entry.mtimeMs)) : 0, ...(typeof entry.category === 'string' && entry.category ? { category: entry.category } : {}), ...(entry.shellProfile === true ? { shellProfile: true } : {}), ...(validateLogicalPathToken(entry.logicalPath) ? { logicalPath: entry.logicalPath } : {}) });
    imported.push({ path: entry.path, sizeBytes: file.buffer.length });
  }

  const sourceId = isValidSnapshotId(manifest.id) ? manifest.id : null;
  const id = generateSnapshotId();
  const importScope = typeof opts.scope === 'string' ? opts.scope : opts.scope === null ? '' : computeBackupScope(opts);
  const snapshot = enrichSnapshotManifestV2({
    schema: BACKUP_SCHEMA_VERSION,
    exactPaths: true,
    id,
    createdAt: new Date().toISOString(),
    trigger: 'manual',
    ...(importScope ? { scope: importScope } : {}),
    note: sourceId ? `Imported from snapshot ${sourceId}` : 'Imported from backup export',
    platform: typeof manifest.platform === 'string' && /^[a-z0-9]{2,16}$/.test(manifest.platform) ? manifest.platform : process.platform,
    hmVersion: getAppVersion(),
    ...(sourceId ? { importedFrom: sourceId } : {}),
    entries,
    skipped: skipped.map((sk) => ({ path: sk.path, reason: sk.reason })),
  }, {
    ...opts,
    installedHarnesses: Array.isArray(manifest.installedHarnesses) ? manifest.installedHarnesses : [],
    ...(typeof manifest.projectRoot === 'string' && manifest.projectRoot.trim() ? { projectRoot: manifest.projectRoot } : {}),
  }, { storeDir: dirs.storeDir, configDir, codexHome: localCodexHome(opts) });
  const payload = JSON.stringify(snapshot, null, 2) + '\n';
  if (Buffer.byteLength(payload, 'utf8') > MAX_MANIFEST_BYTES) {
    return abort({ ok: false, code: 'EMANIFESTSIZE', error: 'Imported snapshot manifest exceeds the maximum size' });
  }
  writeFileAtomicSecure(path.join(dirs.snapshotsDir, `${id}.json`), payload, 0o600);
  return { ok: true, snapshotId: id, importedFrom: sourceId, sourceDir: realSrc, imported, skipped };
}

/**
 * Ingest a directory written by `hm backup export` as a new manual snapshot in the local store.
 * Nothing on the live system is written: restore it later with `hm backup restore <id>`.
 * Refuses redacted exports (a restore would replace live secrets with `[REDACTED]`), files whose
 * bytes do not match the manifest hash, symlinked or escaping paths, and protected auth paths.
 *
 * @param {string} srcDir
 * @param {Record<string, any>} [opts]
 * @feature backup-store
 * @boundary Reads a local export directory without following symlinks, verifies every file hash, and writes blobs and one manifest into the backup store under its lock.
 */
export function importBackupSnapshot(srcDir, opts = {}) {
  const planned = planImportSnapshotEntries(srcDir, opts);
  if (!planned.ok) return planned.error;
  return withBackupStoreLock(
    planned.importStoreDir,
    (dirs) => importBackupSnapshotUnlocked(dirs, /** @type {any} */ (planned), opts),
    {
      create: true,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}
