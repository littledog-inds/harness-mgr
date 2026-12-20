// Redacted snapshot-vs-live diffing (sync and async).

import fs from 'node:fs';
import { decodeBackupTextBuffer, isBinaryBufferForBackup, redactBackupDiffText } from '../backup-catalog-helpers.js';
import { creationDiff } from '../backup-created-file.js';
import {
  buildAddedDiffEntriesFromTargets,
  buildAddedDiffEntriesFromTargetsAsync,
  buildLiveDiscoveryErrorEntries,
  discoverCaptureRootsAsync,
  discoverCaptureRootsSync,
  filterLiveDiscoveryForTargetPath,
  isExactSingleSnapshotFileMatch,
  reconcileDiffDiscoveryScope,
  resolveAddedFilesScopeMeta,
} from '../backup-diff-added.js';
import { resolveRefInStore, resolveRefInStoreAsync } from '../backup-ops.js';
import { redactBackupPath } from '../backup-restore-path.js';
import { computeLineDiff, renderUnifiedDiff } from '../diff.js';
import { resolveClosestPhysicalPath } from '../physical-dir.js';
import { sanitizeText } from '../text.js';
import {
  readAndVerifyBlob,
  readAndVerifyBlobAsync,
  readFileSingleFdForBackup,
  readFileSingleFdForBackupAsync,
} from './blobs.js';
import { MAX_FILE_BYTES, exactFsKey, isAbsolutePathAnyPlatform, yieldAsyncTick } from './constants.js';
import {
  discoverBackupTargetsDetailed,
  discoverBackupTargetsDetailedAsync,
  walkDirectoryBounded,
  walkDirectoryBoundedAsync,
} from './discovery.js';
import {
  loadAllSnapshotsDetailed,
  loadAllSnapshotsDetailedAsync,
  readSnapshotManifestFile,
  readSnapshotManifestFileAsync,
} from './manifests.js';
import {
  classifyPathExclusion,
  getAllowedBackupRoots,
  getBackupStoreDir,
  isBinaryBuffer,
  isCapturableLink,
  isPathWithinAllowedRoots,
  matchSnapshotEntries,
  remapLegacyConfigEntryPath,
  resolveBackupConfigDir,
} from './policy.js';
import { hasExplicitBackupStoreOverride, withBackupStoreLock, withBackupStoreLockAsync } from './store.js';

/**
 * Mask env, headers and secret keys in JSON/JSONC, TOML and YAML before the regex scrub for CLI, TUI and MCP diffs.
 * @param {string} text
 * @param {string} entryPath
 * @returns {string}
 */
function redactForBackupDiff(text, entryPath, category = null) {
  return redactBackupDiffText(String(text ?? ''), entryPath, category);
}

function diffErrorEntry(filePath, kind, error) {
  return { path: filePath, kind, status: 'error', identical: false, error, unifiedLines: [], stats: { added: 0, removed: 0, modified: 0, unchanged: 0 } };
}

/** The exclusion check, re-run right before each live disk access: an excluded target becomes an error. */
function refusedDiffEntry(filePath, kind, dctx) {
  const excl = classifyPathExclusion(filePath, dctx.excl);
  return excl === null ? null : diffErrorEntry(filePath, kind, `Refused live diff for excluded target (${excl})`);
}

const sanitizeDiffPath = (raw) => sanitizeText(redactBackupPath(raw, { preserveHomePaths: false, singleLine: true }).path).replace(/[\r\n]+/g, ' ');

/** Compare one symlink entry with the live path. Shared by the sync and async diff so they cannot drift. */
function diffSymlinkEntry(entry, effectivePath, safeEntryPath, dctx) {
  const refused = refusedDiffEntry(effectivePath, 'symlink', dctx);
  if (refused) return refused;
  const expectedTarget = String(entry.symlinkTarget || '');
  let status = 'modified';
  let liveLine;
  try {
    const lst = fs.lstatSync(effectivePath);
    if (lst.isSymbolicLink()) {
      const liveTarget = fs.readlinkSync(effectivePath);
      if (liveTarget === expectedTarget) status = 'identical';
      liveLine = `${status === 'identical' ? ' ' : '+'}symlink -> ${sanitizeDiffPath(liveTarget)}`;
    } else {
      liveLine = `+live path is ${lst.isDirectory() ? 'directory' : 'regular file'} (not symlink)`;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') return diffErrorEntry(effectivePath, 'symlink', err?.code || err?.message || 'lstat error');
    status = 'missing';
    liveLine = '+live path is missing';
  }
  const same = status === 'identical';
  const header = [`--- backup:${dctx.id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`];
  return {
    path: effectivePath,
    kind: 'symlink',
    status,
    identical: same,
    unifiedLines: same ? [...header, liveLine] : [...header, `-symlink -> ${sanitizeDiffPath(expectedTarget)}`, liveLine],
    stats: { added: same ? 0 : 1, removed: same ? 0 : 1, modified: 0, unchanged: same ? 1 : 0 },
  };
}

/** Compare one file entry's verified blob with the live file. Shared by the sync and async diff. */
function diffFileEntry(blob, effectivePath, safeEntryPath, { id, opts, excl }, category = null) {
  if (!blob.ok) return diffErrorEntry(effectivePath, 'file', blob.error);
  // Re-check after the blob read, immediately before opening the live file, and again after the read:
  // a parent swapped for a symlink in between must not leak an excluded file into the diff.
  const refused = refusedDiffEntry(effectivePath, 'file', { excl });
  if (refused) return refused;
  const liveRead = readFileSingleFdForBackup(effectivePath, MAX_FILE_BYTES);
  const postRead = refusedDiffEntry(effectivePath, 'file', { excl });
  if (postRead) return postRead;
  const liveMissing = liveRead.status !== 'file' && liveRead.reason === 'not-found';
  /** @type {any} */
  const liveBuf = liveRead.status === 'file' ? liveRead.buffer : null;
  const liveError = liveBuf ? (isBinaryBufferForBackup(liveBuf, isBinaryBuffer, effectivePath, category) ? 'live-file-is-binary' : null) : liveMissing ? null : liveRead.reason || 'read-error';
  if (liveError) return diffErrorEntry(effectivePath, 'file', liveError);
  if (liveBuf && Buffer.compare(blob.buffer, liveBuf) === 0) {
    return {
      path: effectivePath,
      kind: 'file',
      status: 'identical',
      identical: true,
      differsOnlyInRedacted: false,
      diff: null,
      unifiedLines: [`--- backup:${id} (${safeEntryPath})`, `+++ live (${safeEntryPath})`, '(no differences)'],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    };
  }
  const backupText = redactForBackupDiff(decodeBackupTextBuffer(blob.buffer, effectivePath, category).text, effectivePath, category);
  const liveText = liveBuf ? redactForBackupDiff(decodeBackupTextBuffer(liveBuf, effectivePath, category).text, effectivePath, category) : '';
  const diff = computeLineDiff(backupText, liveText, { contextLines: opts.contextLines ?? 3 });
  const differsOnlyInRedacted = !liveMissing && Boolean(diff.identical);
  const unifiedLines = renderUnifiedDiff(diff, {
    leftLabel: `backup:${id} (${safeEntryPath})`,
    rightLabel: liveMissing ? `live (missing: ${safeEntryPath})` : `live (${safeEntryPath})`,
    changesOnly: opts.changesOnly ?? true,
    width: opts.width,
  });
  if (differsOnlyInRedacted) {
    unifiedLines.push(' [modified: differences exist only in redacted secret values or beyond diff display limit]');
  }
  return {
    path: effectivePath,
    kind: 'file',
    status: liveMissing ? 'missing' : 'modified',
    identical: false,
    differsOnlyInRedacted,
    diff,
    unifiedLines,
    stats: diff.stats,
  };
}

export function diffBackupSnapshot(id, targetPath = undefined, opts = {}) {
  if (targetPath !== undefined && targetPath !== null && (typeof targetPath !== 'string' || !targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Diff target path cannot be empty or whitespace' };
  }
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(
    storeDir,
    (dirs) => {
      const resolved = resolveRefInStore(dirs, id, loadAllSnapshotsDetailed, opts);
      if (!resolved.ok) return resolved;
      const snapId = resolved.id;
      const got = readSnapshotManifestFile(dirs.snapshotsDir, snapId);
      if (!got.ok) return got;

      const { snapshot } = got;
      const allowLegacyRemap = snapshot.exactPaths !== true;
      const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
      const matchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, snapId, opts, snapshotEntryKeys, allowLegacyRemap);
      if (!matchRes.ok && matchRes.code !== 'ENOENT' && matchRes.code !== 'EAMBIGUOUS') return matchRes;

      const scopeMeta = resolveAddedFilesScopeMeta(snapshot, exactFsKey);
      const wantAdded =
        !Array.isArray(opts.targetPaths) &&
        opts.includeAdded !== false &&
        scopeMeta.canDiscover &&
        !isExactSingleSnapshotFileMatch(matchRes, targetPath, isAbsolutePathAnyPlatform, exactFsKey);

      const dctx = { id: snapId, opts, excl: { allowedRoots: getAllowedBackupRoots(opts), storeDir: dirs.storeDir, configDir: opts.configDir === null ? '' : resolveBackupConfigDir(opts) } };
      let matchedSnapEntries = matchRes.ok ? matchRes.entries : [];
      let liveTargets = [];
      let liveSkipped = [];
      if (wantAdded) {
        let discovered;
        if (snapshot.discovered === true) {
          const rec = reconcileDiffDiscoveryScope(snapshot, opts, (r) => isPathWithinAllowedRoots(r, dctx.excl.allowedRoots));
          const rawDisc = rec.allRootsRefused ? { targets: [], skipped: [] } : discoverBackupTargetsDetailed(rec.discoverOpts);
          discovered = { targets: rawDisc.targets, skipped: [...rec.refusedRoots, ...rawDisc.skipped] };
        } else {
          discovered = discoverCaptureRootsSync(snapshot.captureRoots, walkDirectoryBounded, (root) => classifyPathExclusion(root, dctx.excl));
        }
        const filteredLive = filterLiveDiscoveryForTargetPath(
          snapshot.entries || [], discovered, snapshotEntryKeys, scopeMeta.skippedPrefixes,
          targetPath, snapId, opts, allowLegacyRemap, matchSnapshotEntries, exactFsKey
        );
        if (!filteredLive.ok) return filteredLive;
        matchedSnapEntries = filteredLive.matchedSnapshotEntries;
        liveTargets = filteredLive.targets;
        liveSkipped = filteredLive.skipped;
      } else if (!matchRes.ok) {
        return matchRes;
      }

      const files = [];
      for (const entry of matchedSnapEntries) {
        const effectivePath = allowLegacyRemap
          ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
          : entry.path;
        const safeEntryPath = sanitizeDiffPath(effectivePath);
        const refused = refusedDiffEntry(effectivePath, entry.kind, dctx);
        if (refused) files.push(refused);
        else if (entry.kind === 'absent') files.push(creationDiff(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath));
        else if (entry.kind === 'symlink') files.push(diffSymlinkEntry(entry, effectivePath, safeEntryPath, dctx));
        else files.push(diffFileEntry(readAndVerifyBlob(dirs.storeDir, entry.sha256), effectivePath, safeEntryPath, dctx, entry.shellProfile ? 'shell-profile' : entry.category || null));
      }

      if (wantAdded) {
        const skippedKeys = scopeMeta.skippedPrefixes;
        const knownKeys = new Set([...snapshotEntryKeys, ...skippedKeys, ...files.map((f) => exactFsKey(f.path))]);
        files.push(
          ...buildAddedDiffEntriesFromTargets(liveTargets, knownKeys, exactFsKey, {
            id: snapId, opts, refusedDiffEntry: (p, k) => refusedDiffEntry(p, k, dctx), readFileSingleFd: readFileSingleFdForBackup, maxFileBytes: MAX_FILE_BYTES,
            isBinaryBuffer, redactForBackupDiff, isCapturableLink: (p, t) => isCapturableLink(p, t, opts), skippedPrefixes: skippedKeys,
          })
        );
        files.push(...buildLiveDiscoveryErrorEntries(liveSkipped, knownKeys, skippedKeys, exactFsKey));
      }

      if (!matchRes.ok && files.length === 0) return matchRes;
      return { ok: true, snapshotId: snapId, files, addedFilesScope: scopeMeta.addedFilesScope, ...(scopeMeta.scopeWarning ? { scopeWarning: scopeMeta.scopeWarning } : {}) };
    },
    { create: false, lockless: true }
  );
}

/** Non-blocking async variant of `diffBackupSnapshot`. */
export async function diffBackupSnapshotAsync(id, targetPath = undefined, opts = {}) {
  if (targetPath !== undefined && targetPath !== null && (typeof targetPath !== 'string' || !targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Diff target path cannot be empty or whitespace' };
  }
  const signal = opts?.signal || null;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    async (dirs) => {
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
      const resolved = await resolveRefInStoreAsync(dirs, id, loadAllSnapshotsDetailedAsync, { ...opts, signal });
      if (!resolved.ok) return resolved;
      const snapId = resolved.id;
      const got = await readSnapshotManifestFileAsync(dirs.snapshotsDir, snapId);
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
      if (!got.ok) return got;

      const { snapshot } = got;
      const allowLegacyRemap = snapshot.exactPaths !== true;
      const snapshotEntryKeys = new Set((snapshot.entries || []).map((e) => exactFsKey(e.path)));
      const matchRes = matchSnapshotEntries(snapshot.entries || [], targetPath, snapId, opts, snapshotEntryKeys, allowLegacyRemap);
      if (!matchRes.ok && matchRes.code !== 'ENOENT' && matchRes.code !== 'EAMBIGUOUS') return matchRes;

      const scopeMeta = resolveAddedFilesScopeMeta(snapshot, exactFsKey);
      const wantAdded =
        !Array.isArray(opts.targetPaths) &&
        opts.includeAdded !== false &&
        scopeMeta.canDiscover &&
        !isExactSingleSnapshotFileMatch(matchRes, targetPath, isAbsolutePathAnyPlatform, exactFsKey);

      const dctx = { id: snapId, opts, excl: { allowedRoots: getAllowedBackupRoots(opts), storeDir: dirs.storeDir, configDir: opts.configDir === null ? '' : resolveBackupConfigDir(opts) } };
      let matchedSnapEntries = matchRes.ok ? matchRes.entries : [];
      let liveTargets = [];
      let liveSkipped = [];
      if (wantAdded) {
        let discovered;
        if (snapshot.discovered === true) {
          const rec = reconcileDiffDiscoveryScope(snapshot, opts, (r) => isPathWithinAllowedRoots(r, dctx.excl.allowedRoots));
          const rawDisc = rec.allRootsRefused
            ? { targets: [], skipped: [] }
            : await discoverBackupTargetsDetailedAsync({ ...rec.discoverOpts, signal });
          discovered = { targets: rawDisc.targets, skipped: [...rec.refusedRoots, ...rawDisc.skipped] };
        } else {
          discovered = await discoverCaptureRootsAsync(snapshot.captureRoots, walkDirectoryBoundedAsync, signal, (root) => classifyPathExclusion(root, dctx.excl));
        }
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
        const filteredLive = filterLiveDiscoveryForTargetPath(
          snapshot.entries || [], discovered, snapshotEntryKeys, scopeMeta.skippedPrefixes,
          targetPath, snapId, opts, allowLegacyRemap, matchSnapshotEntries, exactFsKey
        );
        if (!filteredLive.ok) return filteredLive;
        matchedSnapEntries = filteredLive.matchedSnapshotEntries;
        liveTargets = filteredLive.targets;
        liveSkipped = filteredLive.skipped;
      } else if (!matchRes.ok) {
        return matchRes;
      }

      const files = [];
      for (const entry of matchedSnapEntries) {
        await yieldAsyncTick(signal);
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
        const effectivePath = allowLegacyRemap
          ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
          : entry.path;
        const safeEntryPath = sanitizeDiffPath(effectivePath);
        const refused = refusedDiffEntry(effectivePath, entry.kind, dctx);
        if (refused) files.push(refused);
        else if (entry.kind === 'absent') files.push(creationDiff(entry, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath));
        else if (entry.kind === 'symlink') files.push(diffSymlinkEntry(entry, effectivePath, safeEntryPath, dctx));
        else {
          const blob = await readAndVerifyBlobAsync(dirs.storeDir, entry.sha256);
          if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
          files.push(diffFileEntry(blob, effectivePath, safeEntryPath, dctx, entry.shellProfile ? 'shell-profile' : entry.category || null));
        }
      }

      if (wantAdded) {
        const skippedKeys = scopeMeta.skippedPrefixes;
        const knownKeys = new Set([...snapshotEntryKeys, ...skippedKeys, ...files.map((f) => exactFsKey(f.path))]);
        const addedRes = await buildAddedDiffEntriesFromTargetsAsync(liveTargets, knownKeys, exactFsKey, {
          id: snapId, opts, refusedDiffEntry: (p, k) => refusedDiffEntry(p, k, dctx), readFileSingleFdAsync: readFileSingleFdForBackupAsync, maxFileBytes: MAX_FILE_BYTES,
          isBinaryBuffer, redactForBackupDiff, isCapturableLink: (p, t) => isCapturableLink(p, t, opts), skippedPrefixes: skippedKeys, signal, yieldTick: yieldAsyncTick,
        });
        if (addedRes.aborted) return { ok: false, code: 'EABORTED', error: 'Backup diff cancelled' };
        files.push(...addedRes.entries);
        files.push(...buildLiveDiscoveryErrorEntries(liveSkipped, knownKeys, skippedKeys, exactFsKey));
      }

      if (!matchRes.ok && files.length === 0) return matchRes;
      return { ok: true, snapshotId: snapId, files, addedFilesScope: scopeMeta.addedFilesScope, ...(scopeMeta.scopeWarning ? { scopeWarning: scopeMeta.scopeWarning } : {}) };
    },
    { create: false, hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts), lockTimeoutMs: opts.lockTimeoutMs, staleLockMs: opts.staleLockMs, lockless: opts.lockless === true, signal }
  );
}
