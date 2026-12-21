// Artifact retention classification & remediation guidance shared by diagnostics, fixers, worker, and TUI.

import path from 'node:path';
import { formatBytes, planBackupCleanup } from '../updater.js';

export const ARTIFACT_RETENTION = Object.freeze({
  REMOVABLE: 'removable',
  RETAINED_LATEST_OLD: 'retained-latest-old',
  BROKEN_DIR: 'broken-dir',
});

/**
 * Normalize either a Doctor diagnostic item or a raw artifact record into the shape expected by `planBackupCleanup`.
 * @param {any} item
 * @returns {any | null}
 */
export function normalizeArtifactRecord(item) {
  const rawArt =
    item?.artifact ||
    (item?.path ? { path: item.path, name: item.title, sizeBytes: item.sizeBytes || 0, type: 'old-binary' } : null);
  if (!rawArt || !rawArt.path) return null;
  return {
    ...rawArt,
    isDirectory: rawArt.isDirectory === true || rawArt.type === 'broken-dir',
  };
}

/**
 * Resolve effective `keepLatestOld` policy for artifact classification and planning.
 * Explicit caller options win, followed by the policy captured on `diagnostics`, defaulting to `true`.
 * @param {any} [diagnostics]
 * @param {any} [opts]
 * @returns {boolean}
 */
export function resolveKeepLatestOldPolicy(diagnostics, opts = {}) {
  // A purge requests removal, but never changes which binary requires confirmation.
  if (typeof opts?.keepLatestOld === 'boolean') return opts.keepLatestOld;
  if (typeof opts?.keepLatestOldBackup === 'boolean') return opts.keepLatestOldBackup;
  if (typeof diagnostics?.keepLatestOldBackup === 'boolean') return diagnostics.keepLatestOldBackup;
  return true;
}

export const ROLLBACK_WARNING = 'After this purge, rollback to the previous binary will no longer be available.';

/** @param {any} item */
export function artifactFixTier(item) {
  if (item.artifactRetention === ARTIFACT_RETENTION.BROKEN_DIR ||
      item.artifact?.isDirectory || item.artifact?.type === 'broken-dir') return 'manual-guided';
  return item.artifactRetention === ARTIFACT_RETENTION.RETAINED_LATEST_OLD ? 'confirm-with-diff' : 'safe-auto';
}

/** Plan one rollback copy per confirmation. Never include it in a safe cleanup batch. */
export function planRollbackPurge(artifact, opts) {
  const base = {
    ok: true,
    kind: 'artifact',
    key: `art:${artifact.path}`,
    title: `Purge ${path.basename(artifact.path)}`,
    artifactRetention: ARTIFACT_RETENTION.RETAINED_LATEST_OLD,
    fixTier: 'confirm-with-diff',
    targetPath: artifact.path,
  };
  if (opts.safeOnly || (opts.assumeYes && opts.kindFilter !== 'artifact')) {
    return { ...base, status: 'skipped', reason: `Retained .old rollback binary. Confirm with hm doctor --fix artifact. ${ROLLBACK_WARNING}` };
  }
  const estimatedBytes = Number(artifact.sizeBytes || 0);
  return {
    ...base,
    status: 'planned',
    artifacts: [artifact],
    includeDirs: false,
    estimatedBytes,
    summary: `${base.title} (${formatBytes(estimatedBytes)}). ${ROLLBACK_WARNING}`,
    previewLines: [`REMOVE: ${artifact.path}`],
  };
}

/**
 * Build canonical Doctor diagnostic items for leftover backup artifacts, using the exact same
 * `planBackupCleanup` retention policy as `planDoctorFixes` so `fixTier` and `--fix --dry-run`
 * `planned`/`skipped` always agree.
 *
 * @param {any[]} [artifacts]
 * @param {{ keepLatestOld?: boolean, keepLatestOldBackup?: boolean, allowFsStat?: boolean }} [opts]
 * @returns {any[]}
 */
export function collectArtifactDoctorItems(artifacts, opts = {}) {
  const rawList = (Array.isArray(artifacts) ? artifacts : []).filter((a) => a && typeof a === 'object');
  if (rawList.length === 0) return [];
  const keepLatestOld = resolveKeepLatestOldPolicy(null, opts);
  const allowFsStat = opts.allowFsStat !== false;

  // Avoid synchronous fs.statSync on pure in-memory TUI render paths while preserving explicit mtimeMs.
  const normalized = rawList.map((a) => ({
    ...a,
    isDirectory: a.isDirectory === true || a.type === 'broken-dir',
    ...(!allowFsStat && !(Number.isFinite(a.mtimeMs) && a.mtimeMs > 0) ? { mtimeMs: 1 } : {}),
  }));

  const cleanPlan = planBackupCleanup(normalized, { includeDirs: false, keepLatestOld });
  const keptRefs = new Set(cleanPlan.kept);
  const skippedDirRefs = new Set(cleanPlan.skippedDirs);

  return rawList.map((a, idx) => {
    const norm = normalized[idx];
    /** @type {'removable' | 'retained-latest-old' | 'broken-dir'} */
    let retention = ARTIFACT_RETENTION.REMOVABLE;
    if (norm.isDirectory || skippedDirRefs.has(norm)) {
      retention = ARTIFACT_RETENTION.BROKEN_DIR;
    } else if (keptRefs.has(norm)) {
      retention = ARTIFACT_RETENTION.RETAINED_LATEST_OLD;
    }
    const sizeText = formatBytes(a.sizeBytes || 0);
    const subtitle =
      retention === ARTIFACT_RETENTION.RETAINED_LATEST_OLD
        ? `${sizeText} · retained rollback`
        : retention === ARTIFACT_RETENTION.BROKEN_DIR
          ? `${sizeText} · broken dir`
          : sizeText;
    const rawPath = a.path || '';
    const detail =
      retention === ARTIFACT_RETENTION.RETAINED_LATEST_OLD
        ? `${rawPath ? `${rawPath} — ` : ''}Retained newest .old rollback binary. ${ROLLBACK_WARNING}`
        : retention === ARTIFACT_RETENTION.BROKEN_DIR
          ? `${rawPath ? `${rawPath} — ` : ''}Broken directory artifact skipped under safe-auto (use \`hm clean --all\` to remove)`
          : rawPath;
    return {
      key: `art:${a.path}`,
      kind: 'artifact',
      fixTier: artifactFixTier({ artifact: a, artifactRetention: retention }),
      severity: a.type === 'broken-dir' || norm.isDirectory ? 'warn' : 'info',
      title: a.name || path.basename(a.path || 'artifact'),
      subtitle,
      detail,
      harness: null,
      artifact: a,
      artifactRetention: retention,
      path: a.path || null,
      sizeBytes: Number(a.sizeBytes || 0),
      actions: ['clean-artifact'],
    };
  });
}

/**
 * Concise Tier 3 manual-guided remediation steps for retained `.old` rollback binaries and `.broken-*` dirs.
 * @param {any} item
 * @param {string} [safePath]
 * @returns {string[]}
 */
export function buildArtifactRemediationSteps(item, safePath = '') {
  const isBrokenDir =
    item?.artifactRetention === ARTIFACT_RETENTION.BROKEN_DIR ||
    item?.artifact?.isDirectory === true ||
    item?.artifact?.type === 'broken-dir';
  if (isBrokenDir) {
    return [
      `Review the leftover broken directory${safePath ? ` (${safePath})` : ''} — Doctor never auto-purges directories under safe-auto.`,
      'Run `hm clean --all` (or `hm clean --all --dry-run` first) to remove leftover broken directories.',
      'Re-run `hm doctor` to confirm the directory artifact is cleared.',
    ];
  }
  return [
    `Kept ${safePath || 'the newest .old rollback binary'} because \`keepLatestOldBackup\` is enabled for quick rollback.`,
    'Run `hm clean --purge` (or `hm clean --purge --dry-run` first) to remove retained rollback binaries, or disable retention with `hm config keep-backup off`.',
    'Re-run `hm doctor` after purging to confirm no leftover backup binaries remain.',
  ];
}

/**
 * Plan batch artifact cleanup for `planDoctorFixes` using the exact same `planBackupCleanup`
 * policy as `collectArtifactDoctorItems`.
 *
 * @param {any[]} artifactItems
 * @param {any} diagnostics
 * @param {any} opts
 * @param {(item: any, opts?: any) => string[]} buildRemediation
 * @returns {{ tier1: any[], tier2: any[], skipped: any[] }}
 */
export function planArtifactBatch(artifactItems, diagnostics, opts, buildRemediation) {
  const tier1 = [];
  const tier2 = [];
  const skipped = [];
  if (!Array.isArray(artifactItems) || artifactItems.length === 0) {
    return { tier1, tier2, skipped };
  }
  const keepLatestOld = resolveKeepLatestOldPolicy(diagnostics, opts);
  const normalizedArts = artifactItems.map(normalizeArtifactRecord).filter(Boolean);
  const itemByPath = new Map(artifactItems.map((it) => [it.artifact?.path || it.path, it]));
  const batchClean = planBackupCleanup(normalizedArts, { includeDirs: false, keepLatestOld });
  // A narrower selection or a policy override must never demote a retained finding to Tier 1.
  batchClean.toRemove = batchClean.toRemove.filter((art) => {
    if (itemByPath.get(art.path)?.artifactRetention !== ARTIFACT_RETENTION.RETAINED_LATEST_OLD) return true;
    batchClean.kept.push(art);
    batchClean.bytesToFree -= art.sizeBytes || 0;
    return false;
  });

  if (batchClean.toRemove.length > 0) {
    tier1.push({
      ok: true,
      status: 'planned',
      kind: 'artifact',
      key: `artifact:batch:${batchClean.toRemove.length}`,
      title: keepLatestOld
        ? `Clean ${batchClean.toRemove.length} older .old artifact(s)`
        : `Clean ${batchClean.toRemove.length} .old artifact(s)`,
      fixTier: 'safe-auto',
      targetPath: batchClean.toRemove[0].path,
      artifacts: batchClean.toRemove,
      includeDirs: false,
      estimatedBytes: Number(batchClean.bytesToFree || 0),
      summary: `Delete ${batchClean.toRemove.length} ${keepLatestOld ? 'older ' : ''}.old artifact(s) (${formatBytes(batchClean.bytesToFree || 0)}${batchClean.kept.length > 0 ? `; keeping ${batchClean.kept.length} newest rollback copy(ies)` : ''})`,
      previewLines: batchClean.toRemove.slice(0, 6).map((a) => `Delete: ${a.path} (${formatBytes(a.sizeBytes || 0)})`),
    });
  }
  for (const art of batchClean.kept) {
    const plan = planRollbackPurge(art, opts);
    if (plan.status === 'planned') tier2.push(plan);
    else skipped.push(plan);
  }
  for (const d of batchClean.skippedDirs) {
    const src = itemByPath.get(d.path) || {
      kind: 'artifact',
      key: `art:${d.path}`,
      title: d.name || path.basename(d.path),
      path: d.path,
      artifact: d,
    };
    skipped.push({
      ok: true,
      status: 'skipped',
      kind: 'artifact',
      key: `art:${d.path}`,
      title: d.name || path.basename(d.path),
      fixTier: 'manual-guided',
      reason: 'Broken directory artifact skipped under safe-auto (use `hm clean --all`)',
      remediationSteps: buildRemediation({ ...src, artifactRetention: ARTIFACT_RETENTION.BROKEN_DIR }, opts),
    });
  }
  return { tier1, tier2, skipped };
}
