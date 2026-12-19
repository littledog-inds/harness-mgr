// Verified pre-mutation backup and lock-guarded atomic commit for MCP sync.

import { resolveOpenCodeMcpConfig } from '../../ecosystem/mcp-paths.js';
import {
  createSyncPreMutationBackup,
  getBaselineEntry,
  updateSyncBaselines,
  verifyExpectedFileState,
  withSyncCommitLock,
  writeManagedFileAtomic,
} from '../drift-store.js';
import { summarizeMcpOperations } from './plan.js';

/**
 * Create a mandatory verified pre-mutation backup whenever any file will be written.
 * The canonical source is snapshotted ONLY when sync modifies it (pull) so an unchanged source
 * holding refused plaintext credentials is never copied into the backup store.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {{ canonicalWillChange: boolean, pulledFrom: string | null, writeQueue: any[] }} state
 */
export async function runPreMutationBackup(ctx, plan, conflicts, state) {
  const { projectRoot, safeSource, signal, opts, safeServers, refusedServers, warnings, store, abortedResult } = ctx;
  const { canonicalWillChange, pulledFrom, writeQueue } = state;

  if (!canonicalWillChange && writeQueue.length === 0) {
    return { earlyResult: null, backupResult: null };
  }

  /** @type {string[]} */
  const pathsToBackup = [];
  /** @type {string[]} */
  const requiredBackupPaths = [];
  if (canonicalWillChange) {
    pathsToBackup.push(safeSource.absPath);
    requiredBackupPaths.push(safeSource.absPath);
  }
  for (const w of writeQueue) {
    if (w.item.absPath) {
      pathsToBackup.push(w.item.absPath);
      if (w.item.expectedHash !== null) {
        requiredBackupPaths.push(w.item.absPath);
      }
    }
  }

  const backupResult = await createSyncPreMutationBackup('mcp-sync', pathsToBackup, {
    projectRoot,
    requiredPaths: requiredBackupPaths,
    configDir: opts.configDir,
    backupDir: opts.backupDir,
    signal,
    note: pulledFrom
      ? `Pre-mutation backup before MCP sync (pull from ${pulledFrom})`
      : `Pre-mutation backup before MCP sync (${safeSource.relPath})`,
  });
  if (signal?.aborted || backupResult.code === 'ABORT_ERR') {
    return {
      earlyResult: abortedResult({
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        pulledFrom,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      }),
      backupResult,
    };
  }
  if (!backupResult.ok) {
    return {
      earlyResult: {
        ok: false,
        exitCode: 1,
        code: backupResult.code || 'BACKUP_FAILED',
        error: `Aborted MCP sync because pre-mutation backup failed: ${backupResult.error}`,
        projectRoot,
        sourcePath: safeSource.absPath,
        sourceRelPath: safeSource.relPath,
        dryRun: false,
        pulledFrom,
        syncedServers: safeServers.map((s) => s.name),
        refusedServers,
        warnings,
        operations: summarizeMcpOperations(plan),
        conflicts: summarizeMcpOperations(conflicts),
        backup: backupResult,
        baselinesPath: store.filePath,
      },
      backupResult,
    };
  }
  return { earlyResult: null, backupResult };
}

/**
 * Re-verify expected file hashes for the canonical source, all queued targets, pull inputs,
 * and baseline-only targets while the commit lock is held.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {any} commitState
 */
function verifyPreCommitState(ctx, plan, conflicts, commitState) {
  const { projectRoot, safeSource, initialSourceHash, safeServers, refusedServers, warnings, store } = ctx;
  const { pulledFrom, canonicalWillChange, pullItems, writeQueue, baselineOnlyItems, backupResult } = commitState;

  const makeCommitFail = (code, error, exitCode = 1) => ({
    ok: false,
    exitCode,
    code,
    error,
    projectRoot,
    sourcePath: safeSource.absPath,
    sourceRelPath: safeSource.relPath,
    dryRun: false,
    pulledFrom,
    syncedServers: safeServers.map((s) => s.name),
    refusedServers,
    warnings,
    operations: summarizeMcpOperations(plan),
    conflicts: summarizeMcpOperations(conflicts),
    backup: backupResult,
    baselinesPath: store.filePath,
  });

  if (ctx.layer?.changed() || (canonicalWillChange && ctx.sourceLayer?.changed())) {
    return ctx.failResult('CONCURRENT_MODIFICATION', 'OpenCode sibling changed. Run sync again.');
  }
  const srcCheck = verifyExpectedFileState(safeSource.absPath, initialSourceHash);
  if (!srcCheck.ok) {
    return makeCommitFail(
      srcCheck.code || 'CONCURRENT_MODIFICATION',
      srcCheck.error || `Canonical source changed before write: ${safeSource.relPath}`
    );
  }

  const preWriteChecks = writeQueue.map((w) => w.item);
  for (const p of [...(canonicalWillChange ? pullItems : []), ...baselineOnlyItems]) {
    if (!preWriteChecks.includes(p)) preWriteChecks.push(p);
  }
  for (const checkItem of preWriteChecks) {
    if (checkItem.targetId === 'opencode' && resolveOpenCodeMcpConfig(projectRoot).file !== checkItem.absPath) {
      return ctx.failResult('CONCURRENT_MODIFICATION', 'Active OpenCode config changed. Run sync again.');
    }
    const targetCheck = verifyExpectedFileState(checkItem.absPath, checkItem.expectedHash);
    if (!targetCheck.ok) {
      return makeCommitFail(
        targetCheck.code || 'CONCURRENT_MODIFICATION',
        targetCheck.error || `Target changed before write: ${checkItem.relPath}`
      );
    }
  }
  return null;
}

/**
 * Atomically write canonical source (if pulled), all queued target files, and updated baselines.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {any} commitState
 */
function writeQueuedFilesAndBaselines(ctx, plan, conflicts, commitState) {
  const { projectRoot, safeSource, initialSourceHash, signal, opts, safeServers, refusedServers, warnings, store } = ctx;
  const { pulledFrom, canonicalWillChange, canonicalNewContent, writeQueue, baselineUpdates, appliedAfterSourceWrite, backupResult } = commitState;

  const makeCommitFail = (code, error, exitCode = 1) => ({
    ok: false,
    exitCode,
    code,
    error,
    projectRoot,
    sourcePath: safeSource.absPath,
    sourceRelPath: safeSource.relPath,
    dryRun: false,
    pulledFrom,
    syncedServers: safeServers.map((s) => s.name),
    refusedServers,
    warnings,
    operations: summarizeMcpOperations(plan),
    conflicts: summarizeMcpOperations(conflicts),
    backup: backupResult,
    baselinesPath: store.filePath,
  });

  if (canonicalWillChange && canonicalNewContent !== null) {
    const srcWrite = writeManagedFileAtomic(projectRoot, safeSource.absPath, canonicalNewContent, {
      defaultMode: 0o600,
      preserveMode: ctx.sourceSchema.dialect !== 'opencode-json',
      expectedHash: initialSourceHash,
      tmpPrefix: '.hm-mcp-src',
      signal,
    });
    if (!srcWrite.ok) {
      return makeCommitFail(
        srcWrite.code || 'WRITE_FAILED',
        `Failed to update canonical MCP source ${safeSource.relPath}: ${srcWrite.error}`,
        srcWrite.code === 'ABORT_ERR' ? 130 : 1
      );
    }
  }
  for (const deferred of appliedAfterSourceWrite) {
    deferred.item.appliedAction = deferred.action;
  }

  for (const entry of writeQueue) {
    const res = writeManagedFileAtomic(projectRoot, entry.item.absPath, entry.desired, {
      defaultMode: 0o600,
      preserveMode: entry.item.targetId !== 'opencode',
      expectedHash: entry.item.expectedHash,
      tmpPrefix: `.hm-mcp-${entry.item.targetId}`,
      signal,
    });
    if (!res.ok) {
      return makeCommitFail(
        res.code || 'WRITE_FAILED',
        `Failed to write ${entry.item.relPath}: ${res.error}`,
        res.code === 'ABORT_ERR' ? 130 : 1
      );
    }
    entry.item.appliedAction = entry.action;
    entry.item.currentHash = entry.desiredHash;
    if (!entry.skipBaseline) {
      baselineUpdates.push({
        path: entry.item.absPath,
        kind: 'mcp',
        targetId: entry.item.targetId,
        sourcePath: safeSource.absPath,
        sha256: entry.desiredHash,
        ...entry.baselineMeta,
      });
    }
  }

  // Retire a renamed file only when its replacement baseline is committed.
  const removePaths = baselineUpdates.map((u) => getBaselineEntry(store, u.path)?.recoveredFrom).filter(Boolean);
  const saveRes = updateSyncBaselines(baselineUpdates, {
    removePaths,
    lockHeld: true,
    configDir: opts.configDir,
    baselinesPath: opts.baselinesPath,
  });
  if (!saveRes.ok) {
    return makeCommitFail(
      'BASELINE_SAVE_FAILED',
      `MCP configs synced, but failed to persist baselines: ${saveRes.error}`
    );
  }
  return null;
}

/**
 * Execute hash recheck -> atomic writes -> baseline persistence under the sync commit lock.
 *
 * @param {any} ctx
 * @param {any[]} plan
 * @param {any[]} conflicts
 * @param {any} commitState
 */
export function commitSyncPlan(ctx, plan, conflicts, commitState) {
  const { projectRoot, safeSource, opts, safeServers, refusedServers, warnings, store } = ctx;
  const { canonicalWillChange, writeQueue, baselineUpdates, pulledFrom, backupResult } = commitState;
  if (!canonicalWillChange && writeQueue.length === 0 && baselineUpdates.length === 0) {
    return null;
  }
  const commit = withSyncCommitLock({ configDir: opts.configDir, baselinesPath: opts.baselinesPath }, () => {
    const preErr = verifyPreCommitState(ctx, plan, conflicts, commitState);
    if (preErr) return preErr;
    return writeQueuedFilesAndBaselines(ctx, plan, conflicts, commitState);
  });
  if (!commit.ok) {
    return {
      ok: false,
      exitCode: 1,
      code: 'SYNC_LOCK_FAILED',
      error: `Sync aborted before writing: ${commit.error}`,
      projectRoot,
      sourcePath: safeSource.absPath,
      sourceRelPath: safeSource.relPath,
      dryRun: false,
      pulledFrom,
      syncedServers: safeServers.map((s) => s.name),
      refusedServers,
      warnings,
      operations: summarizeMcpOperations(plan),
      conflicts: summarizeMcpOperations(conflicts),
      backup: backupResult,
      baselinesPath: store.filePath,
    };
  }
  return commit.value || null;
}
