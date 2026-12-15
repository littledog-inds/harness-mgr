// Shared sync/async backup store helpers: ref resolution, accurate dry-run classification,
// undo candidate discovery, and pin/delete operations (#645).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import {
  filterUndoEntriesDetailed,
  isPreOpTrigger,
  matchesUndoActionFilter,
  normalizeUndoHarnessId,
  parseSnapshotRef,
  resolveSnapshotRefFromList,
} from './backup-refs.js';

/** @returns {{ ok: false, code: 'ECORRUPT', error: string, scanErrors?: any[] }} */
function incompleteScanError(rawRef, scanErrors) {
  const count = Array.isArray(scanErrors) ? scanErrors.length : 1;
  return {
    ok: false,
    code: 'ECORRUPT',
    error: `Cannot resolve "${String(rawRef ?? '')}" while ${count} snapshot manifest(s) are unreadable; run \`hm backup verify --repair\` or pass an exact snapshot ID.`,
    ...(Array.isArray(scanErrors) ? { scanErrors } : {}),
  };
}

function resolvePrefixFromList(prefix, snapshots) {
  const needle = prefix.toLowerCase();
  const matches = (Array.isArray(snapshots) ? snapshots : []).filter(
    (s) => typeof s?.id === 'string' && s.id.toLowerCase().startsWith(needle)
  );
  if (matches.length === 1) return { ok: true, id: matches[0].id, resolvedFrom: prefix };
  if (matches.length > 1) {
    const preview = matches.slice(0, 6).map((m) => m.id).join(', ') + (matches.length > 6 ? ', ...' : '');
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Ambiguous snapshot prefix "${prefix}" matches ${matches.length} snapshots: ${preview}. Specify a longer prefix.`,
      matches: matches.map((m) => m.id),
    };
  }
  return { ok: false, code: 'ENOENT', error: `Snapshot "${prefix}" not found` };
}

/**
 * Resolve a snapshot reference (exact ID, `latest`, `-N`, `before:<local-time>`, `last-pre-restore`,
 * or unique ID prefix) inside a validated backup store.
 * Exact IDs whose manifest exists skip scanning `snapshotsDir` to preserve O(1) lookup and fault isolation.
 *
 * @param {{ exists?: boolean, snapshotsDir?: string }} dirs
 * @param {unknown} rawRef
 * @param {(snapshotsDir: string) => { ok: boolean, records: Array<{ snapshot: any }>, scanErrors?: any[] }} loadAllSnapshots
 * @param {{ nowMs?: number }} [opts]
 */
export function resolveRefInStore(dirs, rawRef, loadAllSnapshots, opts = {}) {
  const parsed = parseSnapshotRef(rawRef, opts);
  if (!parsed.ok) return parsed;
  if (!dirs.exists) {
    return { ok: false, code: 'ENOENT', error: `Snapshot "${String(rawRef)}" not found` };
  }
  if (parsed.kind === 'exact') {
    const exactPath = path.join(dirs.snapshotsDir, `${parsed.id}.json`);
    if (fs.lstatSync(exactPath, { throwIfNoEntry: false })) {
      return { ok: true, id: parsed.id, resolvedFrom: parsed.id };
    }
    // Fall back to prefix match for 6-7 char hex prefixes of 8+ char snapshot IDs when scan is complete.
    const loaded = loadAllSnapshots(dirs.snapshotsDir);
    if (!loaded.ok) return { ok: false, code: 'ENOENT', error: `Snapshot "${parsed.id}" not found` };
    return resolvePrefixFromList(parsed.id, loaded.records.map((r) => r.snapshot));
  }
  const loaded = loadAllSnapshots(dirs.snapshotsDir);
  if (!loaded.ok) return incompleteScanError(rawRef, loaded.scanErrors);
  const snapshots = loaded.records.map((r) => r.snapshot);
  return resolveSnapshotRefFromList(rawRef, snapshots, opts);
}

/**
 * Async variant of `resolveRefInStore`.
 *
 * @param {{ exists?: boolean, snapshotsDir?: string }} dirs
 * @param {unknown} rawRef
 * @param {(snapshotsDir: string, opts?: any) => Promise<{ ok: boolean, records: Array<{ snapshot: any }>, scanErrors?: any[] }>} loadAllSnapshotsAsync
 * @param {{ nowMs?: number, signal?: AbortSignal | null }} [opts]
 */
export async function resolveRefInStoreAsync(dirs, rawRef, loadAllSnapshotsAsync, opts = {}) {
  const parsed = parseSnapshotRef(rawRef, opts);
  if (!parsed.ok) return parsed;
  if (!dirs.exists) {
    return { ok: false, code: 'ENOENT', error: `Snapshot "${String(rawRef)}" not found` };
  }
  if (parsed.kind === 'exact') {
    const exactPath = path.join(dirs.snapshotsDir, `${parsed.id}.json`);
    let exactExists = false;
    try {
      await fs.promises.lstat(exactPath);
      exactExists = true;
    } catch {
      exactExists = false;
    }
    if (exactExists) return { ok: true, id: parsed.id, resolvedFrom: parsed.id };
    const loaded = await loadAllSnapshotsAsync(dirs.snapshotsDir, { signal: opts.signal || null });
    if (opts.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
    if (!loaded.ok) return { ok: false, code: 'ENOENT', error: `Snapshot "${parsed.id}" not found` };
    return resolvePrefixFromList(parsed.id, loaded.records.map((r) => r.snapshot));
  }
  const loaded = await loadAllSnapshotsAsync(dirs.snapshotsDir, { signal: opts.signal || null });
  if (opts.signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Backup operation cancelled' };
  }
  if (!loaded.ok) return incompleteScanError(rawRef, loaded.scanErrors);
  const snapshots = loaded.records.map((r) => r.snapshot);
  return resolveSnapshotRefFromList(rawRef, snapshots, opts);
}

function normalizeLiveMode(mode) {
  if (!Number.isFinite(Number(mode))) return null;
  // On Windows, preserve read-only attribute differences via the owner-write bit (0o200).
  const mask = IS_WIN ? 0o200 : 0o777;
  return Number(mode) & mask;
}

function restoreModeMatches(liveMode, snapMode) {
  const a = normalizeLiveMode(liveMode);
  const b = normalizeLiveMode(snapMode);
  if (a === null || b === null) return true;
  return a === b;
}

/**
 * Classify a dry-run restore plan item accurately: `'unchanged'` when the live file already has
 * identical bytes to the snapshot, otherwise `'overwrite'`, `'create'`, or `'remove'`.
 *
 * @param {Record<string, any>} item
 * @param {(filePath: string, maxBytes: number) => any} readFileSingleFd
 * @param {number} maxFileBytes
 * @returns {'unchanged' | 'overwrite' | 'create' | 'remove'}
 */
export function classifyDryRunRestoreAction(item, readFileSingleFd, maxFileBytes) {
  if (item.kind === 'absent') return 'remove';
  if (item.alreadyMatchesRecovery) return 'unchanged';
  if (item.recovery) return item.link || item.replaceManagedCopy ? 'overwrite' : 'create';
  if (item.link) return item.action;
  if (!item.liveExists) return 'create';
  if (typeof item.sha256 === 'string' && item.sha256.length === 64) {
    const liveRead = readFileSingleFd(item.path, maxFileBytes);
    if (liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)) {
      const liveSha = crypto.createHash('sha256').update(liveRead.buffer).digest('hex');
      if (liveSha === item.sha256 && restoreModeMatches(liveRead.mode, item.mode)) return 'unchanged';
    }
  }
  return item.action || 'overwrite';
}

/**
 * Async variant of `classifyDryRunRestoreAction` so large snapshots never block the event loop.
 *
 * @param {Record<string, any>} item
 * @param {(filePath: string, maxBytes: number) => Promise<any>} readFileSingleFdAsync
 * @param {number} maxFileBytes
 * @returns {Promise<'unchanged' | 'overwrite' | 'create' | 'remove'>}
 */
export async function classifyDryRunRestoreActionAsync(item, readFileSingleFdAsync, maxFileBytes) {
  if (item.kind === 'absent') return 'remove';
  if (item.alreadyMatchesRecovery) return 'unchanged';
  if (item.recovery) return item.link || item.replaceManagedCopy ? 'overwrite' : 'create';
  if (item.link) return item.action;
  if (!item.liveExists) return 'create';
  if (typeof item.sha256 === 'string' && item.sha256.length === 64) {
    const liveRead = await readFileSingleFdAsync(item.path, maxFileBytes);
    if (liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)) {
      const liveSha = crypto.createHash('sha256').update(liveRead.buffer).digest('hex');
      if (liveSha === item.sha256 && restoreModeMatches(liveRead.mode, item.mode)) return 'unchanged';
    }
  }
  return item.action || 'overwrite';
}

/**
 * Build one dry-run restore preview item including the observed live file/link identity so
 * a subsequent confirmed apply can verify nothing changed while the prompt was open.
 *
 * @param {Record<string, any>} p
 * @param {(filePath: string, maxBytes: number) => any} readFileSingleFd
 * @param {number} maxFileBytes
 */
export function buildDryRunRestoreItem(p, readFileSingleFd, maxFileBytes) {
  let action = p.action || 'overwrite';
  let liveSha256 = null;
  let liveMode = null;
  let liveReadError = null;
  if (p.kind === 'absent') action = 'remove';
  else if (p.alreadyMatchesRecovery) action = 'unchanged';
  else if (p.recovery) {
    action = p.link || p.replaceManagedCopy ? 'overwrite' : 'create';
    if (p.replaceManagedCopy && p.liveExists) {
      const liveRead = readFileSingleFd(p.path, maxFileBytes);
      if (liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)) {
        liveSha256 = crypto.createHash('sha256').update(liveRead.buffer).digest('hex');
        liveMode = normalizeLiveMode(liveRead.mode);
      } else {
        liveReadError = liveRead?.reason || 'unreadable-live-file';
      }
    }
  }
  else if (p.link) action = p.action;
  else if (!p.liveExists) action = 'create';
  else if (typeof p.sha256 === 'string' && p.sha256.length === 64) {
    const liveRead = readFileSingleFd(p.path, maxFileBytes);
    if (liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)) {
      liveSha256 = crypto.createHash('sha256').update(liveRead.buffer).digest('hex');
      liveMode = normalizeLiveMode(liveRead.mode);
      if (liveSha256 === p.sha256 && restoreModeMatches(liveRead.mode, p.mode)) action = 'unchanged';
    } else {
      liveReadError = liveRead?.reason || 'unreadable-live-file';
    }
  }
  const previewState = {
    action,
    liveExists: Boolean(p.liveExists),
    ...(liveSha256 ? { liveSha256 } : {}),
    ...(liveMode !== null ? { liveMode } : {}),
    ...(liveReadError ? { liveReadError } : {}),
    ...(p.link ? { linkIdentity: { path: p.link.path, dev: p.link.dev, ino: p.link.ino, ctimeNs: p.link.ctimeNs } } : {}),
  };
  return {
    path: p.path,
    sizeBytes: p.sizeBytes,
    sha256: p.sha256,
    action,
    ...(p.link ? { detachLink: p.link.path } : {}),
    previewState,
  };
}

/**
 * Build async dry-run restore preview items with cooperative yielding and abort checks.
 *
 * @param {Array<Record<string, any>>} verifiedPlan
 * @param {(filePath: string, maxBytes: number) => Promise<any>} readFileSingleFdAsync
 * @param {number} maxFileBytes
 * @param {{ signal?: AbortSignal | null, yieldTick?: (signal?: AbortSignal | null) => Promise<void> }} [opts]
 * @returns {Promise<{ ok: true, restored: Array<Record<string, any>> } | { ok: false, code: 'EABORTED', error: string }>}
 */
export async function buildAsyncDryRunRestoreItems(verifiedPlan, readFileSingleFdAsync, maxFileBytes, opts = {}) {
  const signal = opts.signal || null;
  const restored = [];
  for (const p of verifiedPlan) {
    if (opts.yieldTick) await opts.yieldTick(signal);
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
    let action = p.action || 'overwrite';
    let liveSha256 = null;
    let liveMode = null;
    let liveReadError = null;
    if (p.kind === 'absent') action = 'remove';
    else if (p.alreadyMatchesRecovery) action = 'unchanged';
    else if (p.recovery) {
      action = p.link || p.replaceManagedCopy ? 'overwrite' : 'create';
      if (p.replaceManagedCopy && p.liveExists) {
        const liveRead = await readFileSingleFdAsync(p.path, maxFileBytes);
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
        if (liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)) {
          liveSha256 = crypto.createHash('sha256').update(liveRead.buffer).digest('hex');
          liveMode = normalizeLiveMode(liveRead.mode);
        } else {
          liveReadError = liveRead?.reason || 'unreadable-live-file';
        }
      }
    }
    else if (p.link) action = p.action;
    else if (!p.liveExists) action = 'create';
    else if (typeof p.sha256 === 'string' && p.sha256.length === 64) {
      const liveRead = await readFileSingleFdAsync(p.path, maxFileBytes);
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
      if (liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)) {
        liveSha256 = crypto.createHash('sha256').update(liveRead.buffer).digest('hex');
        liveMode = normalizeLiveMode(liveRead.mode);
        if (liveSha256 === p.sha256 && restoreModeMatches(liveRead.mode, p.mode)) action = 'unchanged';
      } else {
        liveReadError = liveRead?.reason || 'unreadable-live-file';
      }
    }
    restored.push({
      path: p.path,
      sizeBytes: p.sizeBytes,
      sha256: p.sha256,
      action,
      ...(p.link ? { detachLink: p.link.path } : {}),
      previewState: {
        action,
        liveExists: Boolean(p.liveExists),
        ...(liveSha256 ? { liveSha256 } : {}),
        ...(liveMode !== null ? { liveMode } : {}),
        ...(liveReadError ? { liveReadError } : {}),
        ...(p.link ? { linkIdentity: { path: p.link.path, dev: p.link.dev, ino: p.link.ino, ctimeNs: p.link.ctimeNs } } : {}),
      },
    });
  }
  return { ok: true, restored };
}

function sameLinkIdentity(actualLink, expectedIdentity, exactFsKey) {
  if (!actualLink && !expectedIdentity) return true;
  if (!actualLink || !expectedIdentity) return false;
  return (
    exactFsKey(actualLink.path) === exactFsKey(expectedIdentity.path) &&
    String(actualLink.dev) === String(expectedIdentity.dev) &&
    String(actualLink.ino) === String(expectedIdentity.ino) &&
    String(actualLink.ctimeNs) === String(expectedIdentity.ctimeNs)
  );
}

/**
 * Verify every planned write and symlink detachment still matches the previewed file/link state.
 * Prevents TOCTOU races (missing file created, file modified, or symlink swapped while prompting).
 *
 * @param {Array<Record<string, any>>} verifiedPlan
 * @param {{ allowedDetachLinks?: string[], expectedPreviewState?: Array<{ path: string, previewState?: any }> }} opts
 * @param {(filePath: string, maxBytes: number) => any} readFileSingleFd
 * @param {number} maxFileBytes
 * @param {(p: string) => string} exactFsKey
 * @returns {{ ok: true } | { ok: false, code: 'ECONFLICT', error: string, detachLink?: string }}
 */
export function checkApprovedRestorePlan(verifiedPlan, opts, readFileSingleFd, maxFileBytes, exactFsKey) {
  if (Array.isArray(opts.allowedDetachLinks)) {
    const allowed = new Set(opts.allowedDetachLinks.map((p) => exactFsKey(p)));
    for (const item of verifiedPlan) {
      if (item?.link?.path && !allowed.has(exactFsKey(item.link.path))) {
        return {
          ok: false,
          code: 'ECONFLICT',
          error: `Restore aborted: unapproved symlink "${item.link.path}" appeared since preview; re-run preview before restoring.`,
          detachLink: item.link.path,
        };
      }
    }
  }
  if (!Array.isArray(opts.expectedPreviewState)) return { ok: true };
  const expectedByPath = new Map(opts.expectedPreviewState.map((e) => [exactFsKey(e.path), e.previewState || e]));
  for (const item of verifiedPlan) {
    const exp = expectedByPath.get(exactFsKey(item.path));
    if (!exp) {
      return { ok: false, code: 'ECONFLICT', error: `Restore aborted: "${item.path}" was not part of the approved preview.` };
    }
    if (Boolean(item.liveExists) !== Boolean(exp.liveExists)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Restore aborted: "${item.path}" changed existence since preview (re-run preview before restoring).`,
      };
    }
    if (!sameLinkIdentity(item.link, exp.linkIdentity || null, exactFsKey)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Restore aborted: symlink state for "${item.path}" changed since preview (re-run preview before restoring).`,
      };
    }
    const needsLiveHash = Boolean(item.liveExists && !item.link && (!item.recovery || item.replaceManagedCopy) && item.kind !== 'absent');
    if (needsLiveHash && (exp.liveReadError || !exp.liveSha256)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Restore aborted: preview could not read "${item.path}" (${exp.liveReadError || 'missing hash'}); inspect the file or run \`hm backup restore\` explicitly.`,
      };
    }
    const expectMode = exp.liveMode !== undefined && exp.liveMode !== null && Number.isFinite(Number(exp.liveMode));
    if (item.liveExists && (exp.liveSha256 || expectMode)) {
      const liveRead = readFileSingleFd(item.path, maxFileBytes);
      if (exp.liveSha256) {
        const curSha = liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)
          ? crypto.createHash('sha256').update(liveRead.buffer).digest('hex')
          : null;
        if (curSha !== exp.liveSha256) {
          return {
            ok: false,
            code: 'ECONFLICT',
            error: `Restore aborted: "${item.path}" was modified since preview (re-run preview before restoring).`,
          };
        }
      }
      if (expectMode) {
        const curMode = liveRead?.status === 'file' ? normalizeLiveMode(liveRead.mode) : null;
        if (curMode === null || !restoreModeMatches(curMode, exp.liveMode)) {
          return {
            ok: false,
            code: 'ECONFLICT',
            error: `Restore aborted: "${item.path}" permissions changed since preview (re-run preview before restoring).`,
          };
        }
      }
    }
  }
  return { ok: true };
}

/** Async variant of `checkApprovedRestorePlan`. */
export async function checkApprovedRestorePlanAsync(verifiedPlan, opts, readFileSingleFdAsync, maxFileBytes, exactFsKey, signal = null) {
  const baseCheck = checkApprovedRestorePlan(
    verifiedPlan,
    { allowedDetachLinks: opts.allowedDetachLinks },
    () => null,
    maxFileBytes,
    exactFsKey
  );
  if (!baseCheck.ok) return baseCheck;
  if (!Array.isArray(opts.expectedPreviewState)) return { ok: true };
  const expectedByPath = new Map(opts.expectedPreviewState.map((e) => [exactFsKey(e.path), e.previewState || e]));
  for (const item of verifiedPlan) {
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
    const exp = expectedByPath.get(exactFsKey(item.path));
    if (!exp || Boolean(item.liveExists) !== Boolean(exp.liveExists) || !sameLinkIdentity(item.link, exp.linkIdentity || null, exactFsKey)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Restore aborted: "${item.path}" changed since preview (re-run preview before restoring).`,
      };
    }
    const needsLiveHash = Boolean(item.liveExists && !item.link && (!item.recovery || item.replaceManagedCopy) && item.kind !== 'absent');
    if (needsLiveHash && (exp.liveReadError || !exp.liveSha256)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Restore aborted: preview could not read "${item.path}" (${exp.liveReadError || 'missing hash'}); inspect the file or run \`hm backup restore\` explicitly.`,
      };
    }
    const expectMode = exp.liveMode !== undefined && exp.liveMode !== null && Number.isFinite(Number(exp.liveMode));
    if (item.liveExists && (exp.liveSha256 || expectMode)) {
      const liveRead = await readFileSingleFdAsync(item.path, maxFileBytes);
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup restore cancelled' };
      if (exp.liveSha256) {
        const curSha = liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)
          ? crypto.createHash('sha256').update(liveRead.buffer).digest('hex')
          : null;
        if (curSha !== exp.liveSha256) {
          return {
            ok: false,
            code: 'ECONFLICT',
            error: `Restore aborted: "${item.path}" was modified since preview (re-run preview before restoring).`,
          };
        }
      }
      if (expectMode) {
        const curMode = liveRead?.status === 'file' ? normalizeLiveMode(liveRead.mode) : null;
        if (curMode === null || !restoreModeMatches(curMode, exp.liveMode)) {
          return {
            ok: false,
            code: 'ECONFLICT',
            error: `Restore aborted: "${item.path}" permissions changed since preview (re-run preview before restoring).`,
          };
        }
      }
    }
  }
  return { ok: true };
}

/**
 * Verify that the pre-restore safety snapshot captured the exact file hashes and permission bits
 * approved in `opts.expectedPreviewState`, and build the approved hash/mode maps for final write checks.
 * Prevents a TOCTOU edit between `checkApprovedRestorePlan` and Pass 2 pre-restore capture from being
 * silently accepted into the final write check.
 *
 * @param {Array<Record<string, any>>} verifiedPlan
 * @param {Array<Record<string, any>>} preSnapshotEntries
 * @param {{ expectedPreviewState?: Array<{ path: string, previewState?: any }> }} opts
 * @param {(p: string) => string} exactFsKey
 * @param {string | null} preRestoreSnapshotId
 * @returns {
 *   | { ok: true, expectedHashes: Map<string, string>, expectedModes: Map<string, number> }
 *   | { ok: false, code: 'ECONFLICT', error: string, failedPath: string, restored: any[], preRestoreSnapshotId: string | null, preRestoreBackupId: string | null }
 * }
 */
export function verifyPreRestoreAgainstPreview(verifiedPlan, preSnapshotEntries, opts, exactFsKey, preRestoreSnapshotId) {
  const capturedByPath = new Map();
  const expectedHashes = new Map();
  const expectedModes = new Map();
  for (const e of preSnapshotEntries || []) {
    if (e?.kind === 'file' && typeof e.sha256 === 'string') {
      const k = exactFsKey(e.path);
      capturedByPath.set(k, e);
      expectedHashes.set(k, e.sha256);
    }
  }
  for (const item of verifiedPlan) {
    if (item?.replaceManagedCopy && item.managedCopyExpectedSha256) {
      const key = exactFsKey(item.path);
      const captured = capturedByPath.get(key);
      if (!captured || captured.sha256 !== item.managedCopyExpectedSha256) {
        return {
          ok: false,
          code: 'ECONFLICT',
          error: `Restore aborted: managed copy "${item.path}" changed before pre-restore capture.`,
          failedPath: item.path,
          restored: [],
          preRestoreSnapshotId,
          preRestoreBackupId: preRestoreSnapshotId,
        };
      }
    }
  }
  if (!Array.isArray(opts?.expectedPreviewState)) {
    return { ok: true, expectedHashes, expectedModes };
  }
  const expectedByPath = new Map(opts.expectedPreviewState.map((e) => [exactFsKey(e.path), e.previewState || e]));
  for (const item of verifiedPlan) {
    if (!item?.liveExists) continue;
    const key = exactFsKey(item.path);
    const exp = expectedByPath.get(key);
    const captured = capturedByPath.get(key);
    if (exp?.liveSha256) {
      if (!captured || captured.sha256 !== exp.liveSha256) {
        return {
          ok: false,
          code: 'ECONFLICT',
          error: `Restore aborted: "${item.path}" was modified before pre-restore capture (re-run preview before restoring).`,
          failedPath: item.path,
          restored: [],
          preRestoreSnapshotId,
          preRestoreBackupId: preRestoreSnapshotId,
        };
      }
      expectedHashes.set(key, exp.liveSha256);
    }
    if (exp?.liveMode !== undefined && exp?.liveMode !== null && Number.isFinite(Number(exp.liveMode))) {
      const capMode = captured ? normalizeLiveMode(captured.mode) : null;
      const expModeNorm = normalizeLiveMode(exp.liveMode);
      if (capMode === null || expModeNorm === null || !restoreModeMatches(capMode, expModeNorm)) {
        return {
          ok: false,
          code: 'ECONFLICT',
          error: `Restore aborted: "${item.path}" permissions changed before pre-restore capture (re-run preview before restoring).`,
          failedPath: item.path,
          restored: [],
          preRestoreSnapshotId,
          preRestoreBackupId: preRestoreSnapshotId,
        };
      }
      expectedModes.set(key, expModeNorm);
    }
  }
  return { ok: true, expectedHashes, expectedModes };
}

/**
 * @param {any} snap
 * @param {{ action?: string | null, harness?: string | null, targetPath?: string | null, homeDir?: string, cwd?: string | null }} opts
 * @returns {{ ok: true, snapshot: any, matchedPaths: string[] | null } | { ok: false, code: string, error: string, matches?: string[] }}
 */
function applyUndoFiltersToSnapshot(snap, { action, harness, targetPath, homeDir, cwd }) {
  if (action && !matchesUndoActionFilter(snap.trigger, action)) {
    return {
      ok: false,
      code: 'ENOENT',
      error: `Snapshot "${snap.id}" (trigger "${snap.trigger || 'unknown'}") does not match --action "${action}".`,
    };
  }
  if (!harness && !targetPath) {
    return { ok: true, snapshot: snap, matchedPaths: null };
  }
  const filtered = filterUndoEntriesDetailed(snap.entries || [], { harness, targetPath, homeDir, cwd });
  if (filtered.ok !== true) return filtered;
  if (filtered.entries.length === 0) {
    return {
      ok: false,
      code: 'ENOENT',
      error: `Snapshot "${snap.id}" has no entries matching the requested filter.`,
    };
  }
  return {
    ok: true,
    snapshot: snap,
    matchedPaths: filtered.entries.map((e) => e.path),
  };
}

/**
 * Locate the target snapshot for `hm undo` / `hm backup rollback`.
 * Defaults to the latest pre-op snapshot (`auto:*` excluding `auto:periodic`), narrowed by
 * optional `--action`, `--harness`, and `--path` filters (or an explicit `ref`).
 *
 * @param {{ exists?: boolean, snapshotsDir?: string }} dirs
 * @param {(snapshotsDir: string) => { ok: boolean, records: Array<{ snapshot: any }>, scanErrors?: any[] }} loadAllSnapshots
 * @param {{ ref?: string | null, action?: string | null, harness?: string | null, targetPath?: string | null, homeDir?: string, cwd?: string | null, nowMs?: number, readSnapshotManifestFile?: (snapshotsDir: string, id: string) => any }} [opts]
 * @returns {{ ok: true, snapshot: any, matchedPaths: string[] | null } | { ok: false, code: string, error: string, matches?: string[], scanErrors?: any[] }}
 */
export function selectUndoSnapshotInStore(dirs, loadAllSnapshots, opts = {}) {
  // Reject explicitly supplied blank selectors instead of silently widening the restore scope.
  if (opts.ref !== undefined && opts.ref !== null && (typeof opts.ref !== 'string' || !opts.ref.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Snapshot reference cannot be empty or whitespace.' };
  }
  if (opts.action !== undefined && opts.action !== null && (typeof opts.action !== 'string' || !opts.action.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Option `--action` cannot be empty or whitespace.' };
  }
  if (opts.harness !== undefined && opts.harness !== null && (typeof opts.harness !== 'string' || !opts.harness.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Option `--harness` cannot be empty or whitespace.' };
  }
  if (opts.targetPath !== undefined && opts.targetPath !== null && (typeof opts.targetPath !== 'string' || !opts.targetPath.trim())) {
    return { ok: false, code: 'EINVAL', error: 'Option `--path` cannot be empty or whitespace.' };
  }

  const ref = typeof opts.ref === 'string' ? opts.ref : null;
  const action = typeof opts.action === 'string' ? opts.action.trim() : null;
  const harness = typeof opts.harness === 'string' ? opts.harness.trim() : null;
  // Preserve significant leading/trailing spaces in non-blank POSIX paths.
  const targetPath = typeof opts.targetPath === 'string' ? opts.targetPath : null;

  if (harness && !normalizeUndoHarnessId(harness)) {
    return {
      ok: false,
      code: 'EINVAL',
      error: `Unknown --harness "${harness}". Expected a known harness ID (e.g. claude, codex, opencode, gemini, cursor, antigravity, hermes, hm).`,
    };
  }

  if (!dirs.exists) {
    return { ok: false, code: 'ENOENT', error: 'No backup snapshots found to undo.' };
  }

  // Direct O(1) read for existing exact snapshot IDs so unrelated corrupt manifests never block `hm undo <exact-id>`.
  if (ref) {
    const parsed = parseSnapshotRef(ref, { nowMs: opts.nowMs });
    if (!parsed.ok) return parsed;
    if (parsed.kind === 'exact' && typeof opts.readSnapshotManifestFile === 'function') {
      const exactPath = path.join(dirs.snapshotsDir, `${parsed.id}.json`);
      if (fs.lstatSync(exactPath, { throwIfNoEntry: false })) {
        const got = opts.readSnapshotManifestFile(dirs.snapshotsDir, parsed.id);
        if (!got.ok) return got;
        return applyUndoFiltersToSnapshot(got.snapshot, { action, harness, targetPath, homeDir: opts.homeDir, cwd: opts.cwd });
      }
    }
  }

  const loaded = loadAllSnapshots(dirs.snapshotsDir);
  if (!loaded.ok) {
    return incompleteScanError(ref || 'undo', loaded.scanErrors);
  }
  const snapshots = loaded.records.map((r) => r.snapshot);
  if (snapshots.length === 0) {
    return { ok: false, code: 'ENOENT', error: 'No backup snapshots found to undo.' };
  }

  if (ref) {
    const resolved = resolveRefInStore(dirs, ref, () => loaded, { nowMs: opts.nowMs });
    if (resolved.ok !== true) {
      const errRes = /** @type {{ ok: false, code: string, error: string, matches?: string[] }} */ (resolved);
      return { ok: false, code: errRes.code, error: errRes.error, ...(errRes.matches ? { matches: errRes.matches } : {}) };
    }
    const snap = snapshots.find((s) => s.id === resolved.id);
    if (!snap) return { ok: false, code: 'ENOENT', error: `Snapshot "${resolved.id}" not found.` };
    return applyUndoFiltersToSnapshot(snap, { action, harness, targetPath, homeDir: opts.homeDir, cwd: opts.cwd });
  }

  const eligible = snapshots.filter((snap) => isPreOpTrigger(snap.trigger) && (!action || matchesUndoActionFilter(snap.trigger, action)));

  // When `--path` is set, search ALL eligible snapshots for a resolved path match first so a newer
  // suffix match in another project never shadows an older exact match in the requested workspace.
  if (targetPath) {
    for (const snap of eligible) {
      const entries = Array.isArray(snap.entries) ? snap.entries : [];
      const res = filterUndoEntriesDetailed(entries, { harness, targetPath, homeDir: opts.homeDir, cwd: opts.cwd, resolvedOnly: true });
      if (res.ok && res.entries.length > 0) {
        return { ok: true, snapshot: snap, matchedPaths: res.entries.map((e) => e.path) };
      }
    }
    const normKey = (p) => (IS_WIN ? p.replace(/\\/g, '/').toLowerCase() : p);
    const suffixCandidates = [];
    const distinctDestKeys = new Map();
    for (const snap of eligible) {
      const entries = Array.isArray(snap.entries) ? snap.entries : [];
      const res = filterUndoEntriesDetailed(entries, { harness, targetPath, homeDir: opts.homeDir, cwd: opts.cwd });
      if (res.ok !== true) return res;
      if (res.entries.length > 0) {
        suffixCandidates.push({ snap, matchedPaths: res.entries.map((e) => e.path) });
        for (const e of res.entries) distinctDestKeys.set(normKey(e.path), e.path);
      }
    }
    if (distinctDestKeys.size > 1) {
      const paths = [...distinctDestKeys.values()];
      const preview = paths.slice(0, 6).join(', ') + (paths.length > 6 ? ', ...' : '');
      return {
        ok: false,
        code: 'EAMBIGUOUS',
        error: `Ambiguous --path "${targetPath}" matches ${paths.length} distinct paths across snapshots: ${preview}. Specify a fuller path.`,
        matches: paths,
      };
    }
    if (suffixCandidates.length > 0) {
      return { ok: true, snapshot: suffixCandidates[0].snap, matchedPaths: suffixCandidates[0].matchedPaths };
    }
  } else {
    for (const snap of eligible) {
      const entries = Array.isArray(snap.entries) ? snap.entries : [];
      if (harness) {
        const filtered = filterUndoEntriesDetailed(entries, { harness, homeDir: opts.homeDir, cwd: opts.cwd });
        if (filtered.ok !== true) return filtered;
        if (filtered.entries.length === 0) continue;
        return { ok: true, snapshot: snap, matchedPaths: filtered.entries.map((e) => e.path) };
      }
      return { ok: true, snapshot: snap, matchedPaths: null };
    }
  }

  const filters = [];
  if (action) filters.push(`--action ${action}`);
  if (harness) filters.push(`--harness ${harness}`);
  if (targetPath) filters.push(`--path ${targetPath}`);
  const filterDesc = filters.length > 0 ? ` matching ${filters.join(' ')}` : '';
  return {
    ok: false,
    code: 'ENOENT',
    error: `No pre-op backup snapshot found${filterDesc}.`,
  };
}

/**
 * Shared unlocked implementation of snapshot pinning (sync).
 * @feature backup-store
 * @boundary Resolves snapshot refs under the store lock, checks manifest byte caps, and updates pinned metadata atomically with 0600 permissions.
 */
export function pinSnapshotUnlocked(dirs, rawRef, pinned, opts, helpers) {
  const resolved = resolveRefInStore(dirs, rawRef, helpers.loadAllSnapshotsDetailed, opts);
  if (!resolved.ok) return resolved;
  const id = resolved.id;
  const got = helpers.readSnapshotManifestFile(dirs.snapshotsDir, id);
  if (!got.ok) return got;
  try {
    const next = { ...got.snapshot, pinned: Boolean(pinned) };
    const payload = JSON.stringify(next, null, 2) + '\n';
    const limit = Number(opts.maxManifestBytes) > 0 ? Number(opts.maxManifestBytes) : helpers.maxManifestBytes;
    if (Buffer.byteLength(payload, 'utf8') > limit) {
      return { ok: false, code: 'EMANIFESTSIZE', error: `Snapshot "${id}" manifest is too large to pin` };
    }
    helpers.writeFileAtomicSecure(got.filePath, payload, 0o600);
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  return { ok: true, id, pinned: Boolean(pinned) };
}

/**
 * Shared unlocked implementation of snapshot pinning (async).
 * @feature backup-store
 * @boundary Resolves snapshot refs asynchronously under the store lock, checks manifest byte caps, and updates pinned metadata atomically with 0600 permissions.
 */
export async function pinSnapshotUnlockedAsync(dirs, rawRef, pinned, opts, helpers) {
  if (opts.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup pin cancelled' };
  const resolved = await resolveRefInStoreAsync(dirs, rawRef, helpers.loadAllSnapshotsDetailedAsync, opts);
  if (!resolved.ok) return resolved;
  const id = resolved.id;
  const got = await helpers.readSnapshotManifestFileAsync(dirs.snapshotsDir, id);
  if (opts.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup pin cancelled' };
  if (!got.ok) return got;
  try {
    const next = { ...got.snapshot, pinned: Boolean(pinned) };
    const payload = JSON.stringify(next, null, 2) + '\n';
    const limit = Number(opts.maxManifestBytes) > 0 ? Number(opts.maxManifestBytes) : helpers.maxManifestBytes;
    if (Buffer.byteLength(payload, 'utf8') > limit) {
      return { ok: false, code: 'EMANIFESTSIZE', error: `Snapshot "${id}" manifest is too large to pin` };
    }
    await helpers.writeFileAtomicSecureAsync(got.filePath, payload, 0o600);
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  return { ok: true, id, pinned: Boolean(pinned) };
}

/**
 * Shared unlocked implementation of snapshot deletion (sync).
 * @feature backup-store
 * @boundary Resolves snapshot refs, refuses symlinks and non-regular files via lstat before unlink, and garbage-collects unreferenced blobs when manifests are healthy.
 */
export function deleteSnapshotUnlocked(dirs, rawRef, opts, helpers) {
  const resolved = resolveRefInStore(dirs, rawRef, helpers.loadAllSnapshotsDetailed, opts);
  if (!resolved.ok) return resolved;
  const id = resolved.id;
  const snapPath = path.join(dirs.snapshotsDir, `${id}.json`);
  try {
    const lst = fs.lstatSync(snapPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, code: 'EACCES', error: `Refused to delete non-file or symlink snapshot "${id}"` };
    }
    fs.unlinkSync(snapPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, code: 'ENOENT', error: `Snapshot "${id}" not found` };
    }
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }

  const loaded = helpers.loadAllSnapshotsDetailed(dirs.snapshotsDir);
  if (!loaded.ok) {
    const { totalBytes } = helpers.scanBlobSizes(dirs.blobsDir);
    return {
      ok: true,
      id,
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: loaded.records.length,
      totalBlobBytes: totalBytes,
      gcSkipped: true,
      scanErrors: loaded.scanErrors,
    };
  }
  const gc = helpers.gcUnreferencedBlobs(dirs.blobsDir, loaded.records);
  const sidecarGc = typeof helpers.gcOrphanedSkillSyncManifests === 'function'
    ? helpers.gcOrphanedSkillSyncManifests(dirs.storeDir, loaded.records)
    : { removedSidecars: 0, freedBytes: 0, remainingBytes: 0, errors: [] };
  const allGcErrors = [...gc.errors, ...(sidecarGc.errors || [])];
  const warning = helpers.joinGcWarning('', allGcErrors);
  return {
    ok: true,
    id,
    ...(warning ? { warning } : {}),
    gcErrors: allGcErrors,
    removedBlobs: gc.removedBlobs,
    freedBytes: gc.freedBytes + (sidecarGc.freedBytes || 0),
    remainingSnapshots: loaded.records.length,
    totalBlobBytes: gc.remainingBytes,
    ...(sidecarGc.remainingBytes > 0 ? { sidecarBytes: sidecarGc.remainingBytes, totalStoreBytes: gc.remainingBytes + sidecarGc.remainingBytes } : {}),
    gcSkipped: false,
    scanErrors: [],
  };
}

/**
 * Shared unlocked implementation of snapshot deletion (async).
 * @feature backup-store
 * @boundary Resolves snapshot refs asynchronously, refuses symlinks and non-regular files via lstat before unlink, and garbage-collects unreferenced blobs when manifests are healthy.
 */
export async function deleteSnapshotUnlockedAsync(dirs, rawRef, opts, helpers) {
  if (opts.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Backup delete cancelled' };
  const resolved = await resolveRefInStoreAsync(dirs, rawRef, helpers.loadAllSnapshotsDetailedAsync, opts);
  if (!resolved.ok) return resolved;
  const id = resolved.id;
  const snapPath = path.join(dirs.snapshotsDir, `${id}.json`);
  try {
    const lst = await fs.promises.lstat(snapPath);
    if (lst.isSymbolicLink() || !lst.isFile()) {
      return { ok: false, code: 'EACCES', error: `Refused to delete non-file or symlink snapshot "${id}"` };
    }
    if (opts.signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Backup delete cancelled' };
    }
    const unlinkFile = typeof helpers.unlinkFile === 'function' ? helpers.unlinkFile : fs.promises.unlink;
    await unlinkFile(snapPath);
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, code: 'ENOENT', error: `Snapshot "${id}" not found` };
    }
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }

  // After unlinking the manifest, never run GC from a partial/cancelled manifest scan:
  // either skip GC when already aborted, or complete the full scan uncancellably before GC.
  if (opts.signal?.aborted) {
    return {
      ok: true,
      id,
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: null,
      totalBlobBytes: 0,
      gcSkipped: true,
      warning: 'Blob garbage collection skipped because operation was cancelled after manifest deletion',
      scanErrors: [],
    };
  }
  const loaded = await helpers.loadAllSnapshotsDetailedAsync(dirs.snapshotsDir, { signal: null });
  if (!loaded.ok) {
    const { totalBytes } = await helpers.scanBlobSizesAsync(dirs.blobsDir, { signal: null });
    return {
      ok: true,
      id,
      removedBlobs: 0,
      freedBytes: 0,
      remainingSnapshots: loaded.records.length,
      totalBlobBytes: totalBytes,
      gcSkipped: true,
      scanErrors: loaded.scanErrors,
    };
  }
  const gc = await helpers.gcUnreferencedBlobsAsync(dirs.blobsDir, loaded.records);
  const sidecarGc = typeof helpers.gcOrphanedSkillSyncManifestsAsync === 'function'
    ? await helpers.gcOrphanedSkillSyncManifestsAsync(dirs.storeDir, loaded.records)
    : { removedSidecars: 0, freedBytes: 0, remainingBytes: 0, errors: [] };
  const allGcErrors = [...gc.errors, ...(sidecarGc.errors || [])];
  const warning = helpers.joinGcWarning('', allGcErrors);
  return {
    ok: true,
    id,
    ...(warning ? { warning } : {}),
    gcErrors: allGcErrors,
    removedBlobs: gc.removedBlobs,
    freedBytes: gc.freedBytes + (sidecarGc.freedBytes || 0),
    remainingSnapshots: loaded.records.length,
    totalBlobBytes: gc.remainingBytes,
    ...(sidecarGc.remainingBytes > 0 ? { sidecarBytes: sidecarGc.remainingBytes, totalStoreBytes: gc.remainingBytes + sidecarGc.remainingBytes } : {}),
    gcSkipped: false,
    scanErrors: [],
  };
}
