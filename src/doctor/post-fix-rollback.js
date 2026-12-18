// Consolidated batch verification formatting & overlap-safe rollback helpers (#1027).

import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { isPathInsideDir } from '../fs-safe.js';

const exactPathKey = (p) => {
  const abs = path.resolve(p);
  return IS_WIN ? abs.toLowerCase() : abs;
};

const pathsOverlap = (a, b) => {
  const pa = path.resolve(a);
  const pb = path.resolve(b);
  return exactPathKey(pa) === exactPathKey(pb) || isPathInsideDir(pa, pb) || isPathInsideDir(pb, pa);
};

export const POST_FIX_VERIFICATION_STATUS = Object.freeze({
  VERIFIED_LIVE: /** @type {'verified-live'} */ ('verified-live'),
  VERIFIED_STATIC: /** @type {'verified-static'} */ ('verified-static'),
  VERIFICATION_FAILED: /** @type {'verification-failed'} */ ('verification-failed'),
});

const INSTALLER_NON_ROLLBACK_KINDS = new Set([
  'arch',
  'arch-mismatch',
  'project-harness-missing',
  'project-harness-outdated',
  'toolchain',
  'node-eol',
  'node-outdated',
  'duplicate',
  'hm-shadowed',
  'install',
  'repair',
]);

const MANUAL_ROLLBACK_ONLY_KINDS = new Set(['path-hygiene']);

/**
 * Return true when an applied Doctor fix modified non-file external state (e.g., Windows
 * `HKCU\\Environment\\Path` registry) whose backup snapshot stores only a JSON receipt
 * and cannot be automatically rolled back by restoring files.
 *
 * @param {any} item
 * @returns {boolean}
 */
export function isManualRollbackOnlyItem(item) {
  return Boolean(
    item?.manualRollbackOnly ||
      item?.result?.manualRollbackOnly ||
      MANUAL_ROLLBACK_ONLY_KINDS.has(String(item?.kind || ''))
  );
}

/**
 * Return true when an applied Doctor fix modified a package-manager / binary installation
 * whose backup snapshot only preserves harness settings (not the binary itself).
 *
 * @param {any} item
 * @returns {boolean}
 */
export function isInstallerNonRollbackItem(item) {
  return Boolean(
    item?.settingsBackupOnly ||
      item?.result?.settingsBackupOnly ||
      INSTALLER_NON_ROLLBACK_KINDS.has(String(item?.kind || ''))
  );
}

/**
 * Determine whether any failed item modifies a file also modified by a passing item in the batch.
 * Even separate backup snapshots cannot selectively revert one edit on a shared file without
 * discarding the passing edit.
 *
 * @param {Array<Record<string, any>>} items
 * @returns {{ selectiveRollbackSafe: boolean, overlappingPaths: string[], unknownFailedPaths: boolean }}
 */
export function analyzeBatchRollbackOverlap(items) {
  const list = Array.isArray(items) ? items : [];
  const passingPaths = new Map();
  let passingCount = 0;
  for (const it of list) {
    const st = it?.verification?.verificationStatus;
    if (st === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED) continue;
    passingCount++;
    const paths = Array.isArray(it?.targetPaths) && it.targetPaths.length > 0
      ? it.targetPaths
      : it?.targetPath ? [it.targetPath] : [];
    for (const p of paths) {
      if (typeof p !== 'string' || !p.trim()) continue;
      passingPaths.set(exactPathKey(p), p);
    }
  }

  const overlapping = [];
  const seen = new Set();
  let unknownFailedPaths = false;
  for (const it of list) {
    if (it?.verification?.verificationStatus !== POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED) continue;
    const paths = (Array.isArray(it?.targetPaths) && it.targetPaths.length > 0
      ? it.targetPaths
      : it?.targetPath ? [it.targetPath] : []
    ).filter((p) => typeof p === 'string' && p.trim());
    if (passingCount > 0 && it?.backupId && paths.length === 0) {
      unknownFailedPaths = true;
    }
    for (const p of paths) {
      const key = exactPathKey(p);
      let overlaps = passingPaths.has(key);
      if (!overlaps) {
        for (const passKey of passingPaths.keys()) {
          if (isPathInsideDir(key, passKey) || isPathInsideDir(passKey, key)) {
            overlaps = true;
            break;
          }
        }
      }
      if (overlaps && !seen.has(key)) {
        seen.add(key);
        overlapping.push(p);
      }
    }
  }
  return {
    selectiveRollbackSafe: overlapping.length === 0 && !unknownFailedPaths,
    overlappingPaths: overlapping,
    unknownFailedPaths,
  };
}

/**
 * Format a consolidated human-readable batch verification summary banner and per-item lines.
 *
 * @param {any} batch
 * @param {{ ascii?: boolean }} [opts]
 * @returns {string[]}
 */
export function formatBatchVerificationSummary(batch, opts = {}) {
  const s = batch?.summary;
  if (!s || s.total === 0) return [];
  const sep = opts.ascii ? ' | ' : ' · ';
  const uncheckedPart = Number(s.unchecked) > 0 ? `${sep}${s.unchecked} unchecked` : '';
  const lines = [
    `Verification: ${s.verifiedLive} verified-live${sep}${s.verifiedStatic} verified-static${sep}${s.verificationFailed} verification-failed${uncheckedPart}`,
  ];
  for (const it of batch.items || []) {
    const st = it.verification?.verificationStatus || null;
    const tag =
      st === POST_FIX_VERIFICATION_STATUS.VERIFIED_LIVE
        ? '[verified-live]'
        : st === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED
          ? '[verification-failed]'
          : st === POST_FIX_VERIFICATION_STATUS.VERIFIED_STATIC
            ? '[verified-static]'
            : '[unchecked]';
    const detail = it.verification?.verificationDetail ? ` — ${it.verification.verificationDetail}` : '';
    lines.push(`  ${tag} [${it.kind}] ${it.title}${detail}`);
    if (st === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED && it.verification?.restoreCommand) {
      const label =
        it.verification.restoreScope === 'receipt-only'
          ? 'Manual recovery (receipt only)'
          : it.verification.restoreScope === 'settings-only'
            ? 'Manual settings recovery (settings only)'
            : it.verification.restoreScope === 'full-snapshot'
              ? 'Full-snapshot rollback'
              : 'Rollback';
      lines.push(`    ${label}: ${it.verification.restoreCommand}`);
    }
  }
  for (const ne of Array.isArray(s.unattributedNewErrors) ? s.unattributedNewErrors : []) {
    lines.push(`  [batch-error] [${ne.kind}] ${ne.title}`);
  }
  return lines;
}

function buildRollbackSteps(targetItems, mode, opts) {
  /** @type {Array<{ backupId: string, kind: string, targetPath: string | null, extraAllowedRoots: string[], expectedCurrentHashes: Record<string, string>, expectedCurrentModes: Record<string, number> }>} */
  const steps = [];
  /** @type {Array<{ kind: string, key: string | null, title: string, path?: string, reason: string }>} */
  const unrestorable = [];
  const stepByKey = new Map();
  const baseExtraRoots = Array.isArray(opts.extraAllowedRoots)
    ? opts.extraAllowedRoots.filter((r) => typeof r === 'string' && r.trim()).map((r) => path.resolve(r))
    : [];
  const addStep = (backupId, kind, targetPath, itemRoots, itemHashes, itemModes) => {
    const key = `${backupId}\0${targetPath ? exactPathKey(targetPath) : '*'}`;
    if (!stepByKey.has(key)) {
      const expectedCurrentHashes = {};
      const expectedCurrentModes = {};
      if (targetPath) {
        const absP = path.resolve(targetPath);
        if (itemHashes[absP]) expectedCurrentHashes[absP] = itemHashes[absP];
        if (Number.isInteger(itemModes[absP])) expectedCurrentModes[absP] = itemModes[absP];
      } else {
        Object.assign(expectedCurrentHashes, itemHashes);
        Object.assign(expectedCurrentModes, itemModes);
      }
      const step = { backupId, kind, targetPath, extraAllowedRoots: [...new Set([...baseExtraRoots, ...itemRoots])], expectedCurrentHashes, expectedCurrentModes };
      stepByKey.set(key, step);
      steps.push(step);
    } else {
      const existing = stepByKey.get(key);
      for (const r of itemRoots) {
        if (!existing.extraAllowedRoots.includes(r)) existing.extraAllowedRoots.push(r);
      }
      if (targetPath) {
        const absP = path.resolve(targetPath);
        if (itemHashes[absP] && !existing.expectedCurrentHashes[absP]) existing.expectedCurrentHashes[absP] = itemHashes[absP];
        if (Number.isInteger(itemModes[absP]) && existing.expectedCurrentModes[absP] === undefined) existing.expectedCurrentModes[absP] = itemModes[absP];
      } else {
        for (const [p, h] of Object.entries(itemHashes)) {
          if (!existing.expectedCurrentHashes[p]) existing.expectedCurrentHashes[p] = h;
        }
        for (const [p, m] of Object.entries(itemModes)) {
          if (existing.expectedCurrentModes[p] === undefined) existing.expectedCurrentModes[p] = m;
        }
      }
    }
  };
  for (let i = targetItems.length - 1; i >= 0; i--) {
    const it = targetItems[i];
    if (!it?.backupId) {
      unrestorable.push({
        kind: String(it?.kind || 'doctor'),
        key: it?.key ?? null,
        title: String(it?.title || it?.kind || 'Fix'),
        reason: 'No pre-fix backup snapshot recorded for this fix',
      });
      continue;
    }
    if (isManualRollbackOnlyItem(it)) {
      unrestorable.push({
        kind: String(it?.kind || 'doctor'),
        key: it?.key ?? null,
        title: String(it?.title || it?.kind || 'Fix'),
        reason: `Registry/external PATH change cannot be rolled back automatically; backup ${it.backupId} contains only a JSON receipt for manual recovery (hm backup restore ${it.backupId})`,
      });
      continue;
    }
    if (isInstallerNonRollbackItem(it)) {
      unrestorable.push({
        kind: String(it?.kind || 'doctor'),
        key: it?.key ?? null,
        title: String(it?.title || it?.kind || 'Fix'),
        reason: `Installer/package-manager change cannot be rolled back automatically; settings snapshot ${it.backupId} is available for manual settings recovery (hm backup restore ${it.backupId})`,
      });
      continue;
    }
    const itemRoots = [
      ...(Array.isArray(it.extraAllowedRoots) ? it.extraAllowedRoots : []),
      ...(typeof it.plan?.workspaceAnchor === 'string' ? [it.plan.workspaceAnchor] : []),
      ...(typeof it.result?.workspaceAnchor === 'string' ? [it.result.workspaceAnchor] : []),
      ...(typeof it.plan?.projectRoot === 'string' ? [it.plan.projectRoot] : []),
    ]
      .filter((r) => typeof r === 'string' && r.trim())
      .map((r) => path.resolve(r));
    /** @type {Record<string, string>} */
    const itemHashes = {};
    if (it.afterSha256ByPath && typeof it.afterSha256ByPath === 'object') {
      for (const [p, h] of Object.entries(it.afterSha256ByPath)) {
        if (typeof p === 'string' && p.trim() && typeof h === 'string') {
          const trimmed = h.trim();
          if (trimmed === '__ABSENT__') itemHashes[path.resolve(p)] = '__ABSENT__';
          else if (/^[0-9a-f]{64}$/i.test(trimmed)) itemHashes[path.resolve(p)] = trimmed.toLowerCase();
        }
      }
    }
    /** @type {Record<string, number>} */
    const itemModes = {};
    const rawModes = it.afterModeByPath || it.result?.afterModeByPath;
    if (rawModes && typeof rawModes === 'object') {
      for (const [p, m] of Object.entries(rawModes)) {
        if (typeof p === 'string' && p.trim() && Number.isInteger(m) && m >= 0 && m <= 0o777) {
          itemModes[path.resolve(p)] = m;
        }
      }
    }
    const itemPaths = (
      Array.isArray(it.targetPaths) && it.targetPaths.length > 0
        ? it.targetPaths
        : typeof it.targetPath === 'string' && it.targetPath.trim()
          ? [it.targetPath]
          : []
    ).filter((p) => typeof p === 'string' && p.trim());
    if (itemPaths.length > 0) {
      for (const p of itemPaths) {
        const absP = path.resolve(p);
        if (!itemHashes[absP] && opts.allowMissingPostFixHash !== true) {
          unrestorable.push({
            kind: String(it?.kind || 'doctor'),
            key: it?.key ?? null,
            title: String(it?.title || it?.kind || 'Fix'),
            path: p,
            reason: 'Missing recorded post-fix file hash or deleted-path precondition; refusing automatic rollback to avoid overwriting concurrent edits',
          });
          continue;
        }
        addStep(it.backupId, String(it?.kind || 'doctor'), p, itemRoots, itemHashes, itemModes);
      }
    } else if (mode === 'all' && opts.allowWholeSnapshotRestore === true) {
      addStep(it.backupId, String(it?.kind || 'doctor'), null, itemRoots, itemHashes, itemModes);
    } else {
      unrestorable.push({
        kind: String(it?.kind || 'doctor'),
        key: it?.key ?? null,
        title: String(it?.title || it?.kind || 'Fix'),
        reason: 'Target file paths are unknown; whole-snapshot restore requires explicit confirmation',
      });
    }
  }
  return { steps, unrestorable };
}

function finalizeRollbackCoverageAndPath(targetItems, backupCoverage, unrestorable, opts) {
  const seenUncovered = new Set();
  for (const it of targetItems) {
    if (!it?.backupId) continue;
    const cov = backupCoverage.get(it.backupId);
    if (!cov || !cov.reported || cov.failed) continue;
    const expectedPaths =
      Array.isArray(it.targetPaths) && it.targetPaths.length > 0
        ? it.targetPaths
        : typeof it.targetPath === 'string' && it.targetPath.trim()
          ? [it.targetPath]
          : [];
    for (const p of expectedPaths) {
      if (typeof p !== 'string' || !p.trim()) continue;
      const norm = exactPathKey(p);
      const isCovered = cov.paths.has(norm) || [...cov.paths].some((rp) => isPathInsideDir(rp, norm));
      if (!isCovered && !seenUncovered.has(norm)) {
        seenUncovered.add(norm);
        unrestorable.push({
          kind: String(it.kind || 'doctor'),
          key: it.key ?? null,
          title: String(it.title || it.kind || 'Fix'),
          path: p,
          reason: 'Path was not present in the pre-fix backup snapshot (e.g., newly created file); remove or revert manually',
        });
      }
      for (const sk of cov.captureSkipped) {
        const skNorm = exactPathKey(sk.path);
        if ((skNorm === norm || isPathInsideDir(skNorm, norm)) && !seenUncovered.has(skNorm)) {
          seenUncovered.add(skNorm);
          unrestorable.push({
            kind: String(it.kind || 'doctor'),
            key: it.key ?? null,
            title: path.basename(sk.path) || String(it.title || it.kind || 'Fix'),
            path: sk.path,
            reason: `Descendant was skipped when the pre-fix backup snapshot was captured (${sk.reason}); restore manually if needed`,
          });
        }
      }
    }
    if (Number(it?.result?.backupCoverage?.manifestOnlyCount) > 0 && !seenUncovered.has(`manifest-only:${it.backupId}`)) {
      seenUncovered.add(`manifest-only:${it.backupId}`);
      unrestorable.push({
        kind: String(it.kind || 'doctor'),
        key: it.key ?? null,
        title: String(it.title || it.kind || 'Fix'),
        reason: `${it.result.backupCoverage.manifestOnlyCount} pruned entry(ies) were manifest-only and excluded from the pre-fix backup snapshot`,
      });
    }
  }

  const revertedProcessPathDirs = [];
  if (!IS_WIN && opts.syncProcessPath !== false) {
    for (const it of targetItems) {
      const addedDir = it?.addedProcessPathDir || it?.result?.addedProcessPathDir || null;
      if (typeof addedDir !== 'string' || !addedDir || !it?.backupId) continue;
      const cov = backupCoverage.get(it.backupId);
      if (!cov || cov.failed) continue;
      const profilePath = it.targetPath || (Array.isArray(it.targetPaths) ? it.targetPaths[0] : null);
      if (!profilePath) continue;
      const normProf = exactPathKey(profilePath);
      if (!cov.reported || cov.paths.has(normProf)) {
        if (!revertedProcessPathDirs.includes(addedDir)) revertedProcessPathDirs.push(addedDir);
      }
    }
    if (revertedProcessPathDirs.length > 0 && typeof process.env.PATH === 'string') {
      const drop = new Set(revertedProcessPathDirs);
      process.env.PATH = process.env.PATH.split(':').filter((seg) => !drop.has(seg)).join(':');
    }
  }
  return revertedProcessPathDirs;
}

/**
 * Roll back either failed items only (`mode: 'failed'`) or the full applied batch (`mode: 'all'`)
 * using the recorded pre-fix backup snapshots. Refuses selective rollback when failed and passing
 * fixes touched the same file path so passing changes are never silently clobbered.
 *
 * @param {any} batch
 * @param {{
 *   mode?: 'failed' | 'all',
 *   restoreBackupSnapshot: (backupId: string, opts?: Record<string, any>) => Promise<any> | any,
 *   storeDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 *   allowWholeSnapshotRestore?: boolean,
 *   syncProcessPath?: boolean,
 *   signal?: AbortSignal | null,
 * }} opts
 */
export async function rollbackDoctorFixBatch(batch, opts) {
  const mode = opts?.mode === 'all' ? 'all' : 'failed';
  const restoreFn = opts?.restoreBackupSnapshot;
  if (typeof restoreFn !== 'function') {
    return {
      ok: false,
      mode,
      code: 'NO_RESTORE_HANDLER',
      restored: [],
      failed: [{ backupId: null, error: 'Backup restore handler unavailable' }],
      unrestorable: [],
      backupIds: [],
    };
  }

  const allItems = Array.isArray(batch?.items) ? batch.items : [];
  if (mode === 'failed') {
    const { selectiveRollbackSafe, overlappingPaths, unknownFailedPaths } = analyzeBatchRollbackOverlap(allItems);
    if (!selectiveRollbackSafe) {
      const code = overlappingPaths.length > 0 ? 'OVERLAPPING_ROLLBACK_PATHS' : 'UNKNOWN_SELECTIVE_ROLLBACK_PATHS';
      const error =
        overlappingPaths.length > 0
          ? 'Selective rollback refused because failed and passing fixes modified the same file; use full-batch rollback instead.'
          : 'Selective rollback refused because a failed fix has unknown target paths; use full-batch rollback instead.';
      return {
        ok: false,
        mode,
        code,
        overlappingPaths,
        ...(unknownFailedPaths ? { unknownFailedPaths: true } : {}),
        restored: [],
        failed: [{ backupId: null, error }],
        unrestorable: [],
        backupIds: [],
      };
    }
  }

  const targetItems =
    mode === 'all'
      ? allItems
      : allItems.filter((it) => it?.verification?.verificationStatus === POST_FIX_VERIFICATION_STATUS.VERIFICATION_FAILED);

  const { steps, unrestorable } = buildRollbackSteps(targetItems, mode, opts);

  const restored = [];
  const failed = [];
  const touchedBackupIds = [];
  let cancelled = false;
  /** @type {Map<string, { reported: boolean, paths: Set<string>, captureSkipped: Array<{ path: string, reason: string }>, failed: boolean }>} */
  const backupCoverage = new Map();
  const ensureCov = (id) => {
    if (!backupCoverage.has(id)) backupCoverage.set(id, { reported: false, paths: new Set(), captureSkipped: [], failed: false });
    return backupCoverage.get(id);
  };

  const allStepBackupIds = [...new Set(steps.map((s) => s.backupId))];
  const failedTargetPaths = [];
  let hadWholeSnapshotFailure = false;
  const markPathFailed = (p) => {
    if (typeof p === 'string' && p.trim()) failedTargetPaths.push(path.resolve(p));
    else hadWholeSnapshotFailure = true;
  };
  for (let stepIdx = 0; stepIdx < steps.length; stepIdx++) {
    const step = steps[stepIdx];
    if (opts.signal?.aborted) {
      cancelled = true;
      break;
    }
    if (!touchedBackupIds.includes(step.backupId)) touchedBackupIds.push(step.backupId);
    const cov = ensureCov(step.backupId);
    const blockedByPriorFailure =
      hadWholeSnapshotFailure ||
      (!step.targetPath && failedTargetPaths.length > 0) ||
      (Boolean(step.targetPath) && failedTargetPaths.some((fp) => pathsOverlap(step.targetPath, fp)));
    if (blockedByPriorFailure) {
      cov.failed = true;
      failed.push({
        backupId: step.backupId,
        targetPath: step.targetPath,
        error: 'Skipped older rollback step after a newer rollback step failed on an overlapping path',
      });
      continue;
    }
    try {
      const res = await restoreFn(step.backupId, {
        ...(step.targetPath ? { targetPath: step.targetPath } : {}),
        ...(opts.storeDir ? { backupDir: opts.storeDir, storeDir: opts.storeDir } : {}),
        ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
        ...(step.extraAllowedRoots.length > 0 ? { extraAllowedRoots: step.extraAllowedRoots } : {}),
        ...(Object.keys(step.expectedCurrentHashes).length > 0 ? { expectedCurrentHashes: step.expectedCurrentHashes } : {}),
        ...(Object.keys(step.expectedCurrentModes).length > 0 ? { expectedCurrentModes: step.expectedCurrentModes } : {}),
        ...(allStepBackupIds.length > 1 ? { skipPrune: stepIdx < steps.length - 1, keepSnapshotIds: allStepBackupIds } : {}),
        ...(opts.signal ? { signal: opts.signal } : {}),
      });
      let recordedWrites = false;
      if (Array.isArray(res?.restored)) {
        cov.reported = true;
        for (const entry of res.restored) {
          const p = typeof entry === 'string' ? entry : entry?.path;
          if (typeof p === 'string' && p.trim()) cov.paths.add(exactPathKey(p));
        }
        if (res.restored.length > 0) {
          restored.push({ backupId: step.backupId, targetPath: step.targetPath, restored: res.restored });
          recordedWrites = true;
        }
      }
      if (res?.cancelled || opts.signal?.aborted) {
        cancelled = true;
        cov.failed = true;
        markPathFailed(step.targetPath);
        failed.push({ backupId: step.backupId, targetPath: step.targetPath, error: res?.error || 'Restore cancelled' });
        break;
      }
      if (res?.ok) {
        if (Array.isArray(res.snapshotSkipped)) {
          for (const entry of res.snapshotSkipped) {
            if (entry && typeof entry === 'object' && typeof entry.path === 'string' && entry.path.trim()) {
              cov.captureSkipped.push({ path: entry.path, reason: String(entry.reason || 'skipped-at-capture') });
            }
          }
        }
        if (Array.isArray(res.skipped)) {
          for (const entry of res.skipped) {
            if (!entry || typeof entry !== 'object') continue;
            const entryPath = typeof entry.path === 'string' && entry.path.trim() ? entry.path : null;
            if (entry.reason === 'already-absent') {
              if (entryPath) cov.paths.add(exactPathKey(entryPath));
            } else {
              markPathFailed(entryPath || step.targetPath);
              unrestorable.push({
                kind: step.kind,
                key: null,
                title: entryPath ? path.basename(entryPath) : step.backupId,
                ...(entryPath ? { path: entryPath } : {}),
                reason: `Snapshot entry skipped during restore (${entry.reason || 'skipped'})`,
              });
            }
          }
        }
        if (!recordedWrites) {
          restored.push({ backupId: step.backupId, targetPath: step.targetPath, restored: res.restored || [] });
        }
      } else {
        cov.failed = true;
        markPathFailed(step.targetPath);
        failed.push({ backupId: step.backupId, targetPath: step.targetPath, error: res?.error || 'Restore failed' });
      }
    } catch (err) {
      cov.failed = true;
      markPathFailed(step.targetPath);
      failed.push({ backupId: step.backupId, targetPath: step.targetPath, error: err?.message || String(err) });
    }
  }

  const revertedProcessPathDirs = finalizeRollbackCoverageAndPath(targetItems, backupCoverage, unrestorable, opts);

  const partial = restored.length > 0 && (failed.length > 0 || unrestorable.length > 0 || cancelled);
  return {
    ok: !cancelled && failed.length === 0 && unrestorable.length === 0 && restored.length > 0,
    partial,
    ...(cancelled ? { cancelled: true } : {}),
    mode,
    restored,
    failed,
    unrestorable,
    backupIds: touchedBackupIds,
    ...(revertedProcessPathDirs.length > 0 ? { revertedProcessPathDirs } : {}),
  };
}

/**
 * Summarize live-verification skip reasons into a concise user-facing explanation.
 *
 * @param {string[]} reasons
 * @returns {string}
 */
export function summarizeSkipReason(reasons) {
  const unique = [...new Set(reasons.filter(Boolean))];
  if (unique.length === 0) return 'static checks passed';
  if (unique.includes('offline-mode')) return 'live probe skipped (--offline active)';
  if (unique.includes('sandbox-mode')) return 'live probe skipped (sandbox mode active)';
  if (unique.includes('sandbox-confined')) return 'live probe skipped (outside sandbox root)';
  if (unique.includes('private-cwd-unavailable')) return 'live probe skipped (private temp directory unavailable)';
  if (unique.includes('workspace-opt-in-required')) return 'live probe skipped (workspace trust gate)';
  if (unique.includes('workspace-relative-arg-unresolved')) return 'live probe skipped (unresolved relative script argument)';
  if (unique.includes('unsupported-windows-shim')) return 'live probe skipped (Windows script shim requires shell; static checks passed)';
  if (unique.includes('mcp-endpoint-reachable-only')) return 'MCP endpoint reachable; initialize handshake did not complete';
  if (unique.includes('output-truncated')) return 'live probe skipped (harness output exceeded size bound)';
  if (unique.includes('disabled')) return 'live probe skipped (server disabled in config)';
  if (unique.includes('unsupported-harness')) return 'live probe skipped (harness has no safe non-mutating check)';
  if (unique.includes('no-safe-readonly-check') || unique.includes('unsupported-harness-subcommand')) {
    return 'live probe skipped (harness has no safe read-only check)';
  }
  if (unique.includes('unrecognized-harness-output')) {
    return 'live probe skipped (harness output did not confirm wired plugin)';
  }
  if (unique.includes('opencode-config-override-active')) {
    return 'live probe skipped (OPENCODE_CONFIG override points to a different file)';
  }
  if (unique.includes('remote-config-path')) {
    return 'live probe skipped (remote/UNC config path)';
  }
  if (unique.includes('harness-cli-unavailable')) return 'live probe skipped (harness CLI unavailable)';
  if (unique.includes('foreign-platform')) return 'live probe skipped (simulated platform)';
  return `live probe skipped (${unique[0]})`;
}
