import path from 'node:path';
import crypto from 'node:crypto';
import {
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
  isMissingPathError,
} from '../fs-safe.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { DOTFILES_STATE_VERSION } from './constants.js';
import {
  collectDotfilesLinkBackupMeta,
  finalizeDotfilesLinkReceipts,
  partitionSafeDotfilesTargets,
  publishDotfilesCreations,
  recordDotfilesCreationOutcome,
} from './deps.js';
import {
  classifyTargetProtection,
  exactPathKey,
  isSamePhysicalFile,
  isWithinHostRoots,
  resolvePhysicalLeafPath,
  resolvePhysicalPath,
} from './paths.js';
import {
  readDotfilesState,
  resolveDotfilesEnv,
  saveDotfilesState,
  withDotfilesLock,
} from './state.js';
import {
  fingerprintTarget,
  inspectAndHashDirectory,
  inspectTargetLinkState,
  readSafeTextFile,
  wouldDropLiveSecrets,
} from './fs-inspect.js';
import { discoverSourceDotfiles } from './discovery.js';
import {
  applyCrossPlatformLink,
  collectExistingBackupTargets,
  removeExistingTarget,
  restoreAside,
  runMandatoryPreMutationBackup,
} from './link-ops.js';

/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */

/**
 * Partition discovered source entries into `planned`, `unchanged`, and `refreshedRecords`.
 *
 * @param {any[]} entries
 * @param {Record<string, any>} state
 * @param {DotfileEnv} env
 */
function planLinkEntries(entries, state, env) {
  const planned = [];
  const unchanged = [];
  /** @type {Record<string, any>} */
  const refreshedRecords = {};

  for (const entry of entries) {
    const tracked = state.entries[entry.repoKey] || null;
    const current = inspectTargetLinkState(entry, tracked, env);
    if (current.status === 'linked') {
      // Keep the ownership record on THIS source: after a switch of source repository an identical
      // managed copy (or an already correct link) must still be recognized by a later default `unlink`.
      if (
        !tracked ||
        tracked.method !== current.method ||
        tracked.sourceHash !== entry.sha256 ||
        exactPathKey(String(tracked.sourcePath || ''), env) !== exactPathKey(entry.sourcePath, env)
      ) {
        refreshedRecords[entry.repoKey] = {
          repoKey: entry.repoKey,
          sourcePath: entry.sourcePath,
          targetPath: entry.targetPath,
          kind: entry.kind,
          category: entry.category,
          method: current.method,
          sourceHash: entry.sha256,
          targetHash: entry.sha256,
          linkedAt: tracked?.linkedAt || new Date().toISOString(),
        };
      }
      unchanged.push({
        repoKey: entry.repoKey,
        sourcePath: entry.sourcePath,
        targetPath: entry.targetPath,
        kind: entry.kind,
        category: entry.category,
        method: current.method,
        status: 'linked',
      });
      continue;
    }
    const existing = Boolean(lstatSafe(entry.targetPath, env.fsOps));
    planned.push({
      ...entry,
      previousStatus: current.status,
      action: existing ? 'replace' : 'create',
      willOverwrite: existing,
    });
  }
  return { planned, unchanged, refreshedRecords };
}

/**
 * Reject equal physical paths and parent/child overlaps between source and target BEFORE any
 * replacement or removal is planned (e.g. `--source ~` in mirror layout maps a file onto itself).
 * Every target is checked against EVERY source, not only its own: replacing a target that
 * contains (or sits inside) another entry's source would destroy that source.
 *
 * @param {any[]} entries
 * @param {DotfileEnv} env
 */
function findSourceTargetOverlaps(entries, env) {
  const physSources = entries.map((p) => resolvePhysicalPath(p.sourcePath, env.fsOps));
  return entries.filter((p) => {
    const physTarget = resolvePhysicalLeafPath(p.targetPath, env.fsOps);
    if (!physTarget) return true;
    return physSources.some(
      (physSource) =>
        !physSource ||
        isPathInsideDir(physSource, physTarget, env.platform) ||
        isPathInsideDir(physTarget, physSource, env.platform)
    );
  });
}

/**
 * Execute `safePlanned` link mutations, collect creation receipts, and update `nextEntries`.
 *
 * @param {any[]} safePlanned
 * @param {DotfileEnv} env
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} nextEntries
 * @param {any[]} errors
 */
function executePlannedLinks(safePlanned, env, opts, nextEntries, errors) {
  const linked = [];
  const finalizedCreations = [];
  for (const item of safePlanned) {
    const res = applyCrossPlatformLink(item, env, {
      preferCopy: Boolean(opts.preferCopy),
      expected: item.expectedFingerprint,
    });
    if (!res.ok || !res.method) {
      errors.push({ repoKey: item.repoKey, targetPath: item.targetPath, error: res.error || 'Link failed' });
      continue;
    }
    const dirCopyUndoWarning = recordDotfilesCreationOutcome(
      item, res.method, opts.absentTargetKeys, exactPathKey, env, finalizedCreations,
      { createdFileId: res.createdFileId || null, createdLinkIdentity: res.createdLinkIdentity || null }
    );
    nextEntries[item.repoKey] = {
      repoKey: item.repoKey, sourcePath: item.sourcePath, targetPath: item.targetPath,
      kind: item.kind, category: item.category, method: res.method,
      sourceHash: item.sha256, targetHash: item.sha256, linkedAt: new Date().toISOString(),
    };
    const warningText = [res.warning, dirCopyUndoWarning].filter(Boolean).join(' ') || null;
    linked.push({
      repoKey: item.repoKey, sourcePath: item.sourcePath, targetPath: item.targetPath,
      kind: item.kind, category: item.category, action: item.action, method: res.method,
      fallbackReason: res.fallbackReason || null, ...(warningText ? { warning: warningText } : {}),
    });
  }
  return { linked, finalizedCreations };
}

/**
 * Link allowlisted, secret-safe dotfiles from `sourceDir` into local host locations using
 * the cross-platform link ladder (symlink -> NTFS directory junction -> hash-tracked managed copy).
 * Takes a mandatory `src/backup.js` pre-mutation snapshot before modifying any existing targets.
 *
 * @param {string} sourceDir
 * @param {{
 *   dryRun?: boolean,
 *   preferCopy?: boolean,
 *   backupFn?: Function,
 * } & Record<string, any>} [opts]
 */
export function linkDotfiles(sourceDir, opts = {}) {
  // Dry-run never mutates or saves state, so it does not take the lock.
  if (opts.dryRun) return linkDotfilesUnlocked(sourceDir, opts);
  const env = resolveDotfilesEnv(opts);
  const res = withDotfilesLock(env, opts, () => linkDotfilesUnlocked(sourceDir, opts));
  if ('lockError' in res) {
    return {
      ok: false,
      code: 'ELOCKED',
      error: res.lockError,
      sourceDir: typeof sourceDir === 'string' ? sourceDir : '',
      dryRun: false,
      linked: [],
      unchanged: [],
      excluded: [],
      errors: [],
      backupSnapshotId: null,
    };
  }
  return res;
}

/**
 * `linkDotfiles` body; the caller holds the dotfiles lock for the whole read -> plan -> mutate -> save lifecycle.
 *
 * @param {string} sourceDir
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
function linkDotfilesUnlocked(sourceDir, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);

  const discovered = discoverSourceDotfiles(sourceDir, opts);
  if (!discovered.ok) {
    return {
      ok: false,
      code: discovered.code || 'ENOENT',
      error: discovered.error || 'Failed to read dotfiles source directory.',
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded || [],
      errors: [],
      backupSnapshotId: null,
    };
  }

  const { state, expectedHash } = readDotfilesState(opts);
  if (state.error) {
    return {
      ok: false,
      code: 'ESTATE',
      error: state.error,
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded,
      errors: [],
      backupSnapshotId: null,
    };
  }

  const { planned, unchanged, refreshedRecords } = planLinkEntries(discovered.entries, state, env);
  const overlaps = findSourceTargetOverlaps(discovered.entries, env);
  if (overlaps.length > 0) {
    return {
      ok: false,
      code: 'EOVERLAP',
      error: `Refused to link: ${overlaps.length} host target(s) are the same as, or nested with, a dotfile source path (first: ${overlaps[0].targetPath}).`,
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded,
      errors: overlaps.map((p) => ({
        repoKey: p.repoKey,
        targetPath: p.targetPath,
        error: 'source-target-overlap',
      })),
      backupSnapshotId: null,
    };
  }

  // A redacted source copy (`"[REDACTED]"` where the live file has a credential) must never replace the
  // live config: the link would silently drop the secret the harness needs.
  const secretLoss = planned.filter((p) => wouldDropLiveSecrets(p, env));
  if (secretLoss.length > 0) {
    return {
      ok: false,
      code: 'ESECRETLOSS',
      error:
        `Refused to link: ${secretLoss.length} live config(s) hold secrets that the redacted source copy would drop ` +
        `(first: ${secretLoss[0].targetPath}). Move each secret to an environment variable reference such as \${API_KEY}, then link again.`,
      sourceDir: discovered.sourceDir,
      dryRun,
      linked: [],
      unchanged: [],
      excluded: discovered.excluded,
      errors: secretLoss.map((p) => ({ repoKey: p.repoKey, targetPath: p.targetPath, error: 'would-drop-live-secrets' })),
      backupSnapshotId: null,
    };
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sourceDir: discovered.sourceDir,
      linked: planned.map((p) => ({
        repoKey: p.repoKey,
        sourcePath: p.sourcePath,
        targetPath: p.targetPath,
        kind: p.kind,
        category: p.category,
        action: p.action,
        previousStatus: p.previousStatus,
        plannedMethod: opts.preferCopy ? 'copy' : 'symlink',
      })),
      unchanged,
      excluded: discovered.excluded,
      errors: [],
      backupSnapshotId: null,
    };
  }

  // Pre-check physical host-root containment and protected paths BEFORE backup so refused targets
  // report their direct protection error (never creating bogus snapshots or failing creation receipts),
  // and record each safe target's identity before backup for `applyCrossPlatformLink` TOCTOU checks.
  const { safePlanned, errors } = partitionSafeDotfilesTargets(planned, env, {
    isWithinHostRoots, classifyTargetProtection, fingerprintTarget,
  });

  // Mandatory pre-mutation backup of ALL safe existing targets + ownership-only transfers + creation receipts
  const { absentTargets, absentTargetKeys, previousSourceDirs, managedLinkTargets, unmanagedTargets, ownershipOnlyTargets } =
    collectDotfilesLinkBackupMeta(safePlanned, state, discovered.sourceDir, env, { lstatSafe, exactPathKey, isSamePhysicalFile, isPathInsideDir }, refreshedRecords);
  const existingTargets = collectExistingBackupTargets([...safePlanned, ...ownershipOnlyTargets], env);
  const backupRes = runMandatoryPreMutationBackup('dotfiles-link', existingTargets, env, {
    sourceDir: discovered.sourceDir, previousSourceDirs, backupFn: opts.backupFn, absentTargets, managedLinkTargets, unmanagedTargets,
  });
  if (!backupRes.ok) {
    return {
      ok: false,
      code: 'BACKUP_FAILED',
      error: `Aborted dotfiles link because pre-mutation backup failed: ${backupRes.error}`,
      sourceDir: discovered.sourceDir,
      dryRun: false,
      linked: [],
      unchanged,
      excluded: discovered.excluded,
      errors: [...errors, { path: discovered.sourceDir, error: backupRes.error }],
      backupSnapshotId: null,
    };
  }

  const nextEntries = { ...state.entries, ...refreshedRecords };
  const { linked, finalizedCreations } = executePlannedLinks(
    safePlanned,
    env,
    { ...opts, absentTargetKeys },
    nextEntries,
    errors
  );

  const receiptError = finalizeDotfilesLinkReceipts(
    backupRes.snapshotId, absentTargets, finalizedCreations, opts, env, discovered.sourceDir, errors, publishDotfilesCreations
  );

  const stateError = saveDotfilesState(
    {
      schemaVersion: DOTFILES_STATE_VERSION,
      sourceDir: discovered.sourceDir,
      entries: nextEntries,
    },
    expectedHash,
    opts
  );

  return {
    ok: !stateError && !receiptError && errors.length === 0,
    code: stateError ? 'ECONFLICT' : receiptError || errors.length > 0 ? 'PARTIAL_FAILURE' : null,
    error: stateError || receiptError || (errors.length > 0 ? `${errors.length} dotfile target(s) failed to link.` : null),
    dryRun: false,
    sourceDir: discovered.sourceDir,
    linked,
    unchanged,
    excluded: discovered.excluded,
    errors,
    backupSnapshotId: backupRes.snapshotId,
  };
}

/**
 * Cleanly unlink hm-managed dotfiles (symlinks, NTFS junctions, and unmodified hash-tracked copies).
 * Refuses to remove unmanaged or locally edited (drifted) copies so user edits are never lost.
 * Takes a mandatory `src/backup.js` pre-mutation snapshot before mutating any targets.
 *
 * @param {{
 *   sourceDir?: string | null,
 *   dryRun?: boolean,
 *   backupFn?: Function,
 * } & Record<string, any>} [opts]
 */
export function unlinkDotfiles(opts = {}) {
  // Dry-run never mutates or saves state, so it does not take the lock.
  if (opts.dryRun) return unlinkDotfilesUnlocked(opts);
  const env = resolveDotfilesEnv(opts);
  const res = withDotfilesLock(env, opts, () => unlinkDotfilesUnlocked(opts));
  if ('lockError' in res) {
    return {
      ok: false,
      code: 'ELOCKED',
      error: res.lockError,
      dryRun: false,
      sourceDir: typeof opts.sourceDir === 'string' ? opts.sourceDir : null,
      unlinked: [],
      skipped: [],
      errors: [],
      backupSnapshotId: null,
    };
  }
  return res;
}

/**
 * Collect tracked candidates and untracked symlinks pointing into `effectiveSource`.
 *
 * @param {Record<string, any>} state
 * @param {string | null} effectiveSource
 * @param {DotfileEnv} env
 * @param {Record<string, any>} opts
 */
function collectUnlinkCandidates(state, effectiveSource, env, opts) {
  const realSourceDir = effectiveSource ? realpathSafe(effectiveSource, env.fsOps) || effectiveSource : null;
  const candidates = new Map();

  for (const [repoKey, rec] of Object.entries(state.entries || {})) {
    if (!rec || typeof rec !== 'object' || typeof rec.targetPath !== 'string') continue;
    if (effectiveSource && rec.sourcePath) {
      const realRecSrc = realpathSafe(rec.sourcePath, env.fsOps) || path.resolve(rec.sourcePath);
      if (realSourceDir && !isPathInsideDir(realRecSrc, realSourceDir, env.platform)) {
        continue;
      }
    }
    candidates.set(repoKey, rec);
  }

  // A symlink into the source WITHOUT a state record is no evidence of hm ownership (it may be a
  // manual link): it is reported and left in place. `hm dotfiles link` records it; then it can be unlinked.
  /** @type {Array<{ repoKey: string, targetPath: string, reason: string }>} */
  const untracked = [];
  if (effectiveSource) {
    const disc = discoverSourceDotfiles(effectiveSource, opts);
    if (disc.ok) {
      for (const entry of disc.entries) {
        if (candidates.has(entry.repoKey)) continue;
        const lst = lstatSafe(entry.targetPath, env.fsOps);
        if (!lst || !lst.isSymbolicLink()) continue;
        const realTarget = realpathSafe(entry.targetPath, env.fsOps);
        const realEntrySrc = realpathSafe(entry.sourcePath, env.fsOps) || path.resolve(entry.sourcePath);
        if (realTarget && exactPathKey(realTarget, env) === exactPathKey(realEntrySrc, env)) {
          untracked.push({ repoKey: entry.repoKey, targetPath: entry.targetPath, reason: 'untracked-symlink' });
        }
      }
    }
  }
  return { candidates, untracked };
}

/**
 * Verify ownership and classify one candidate entry for removal or skip during `unlinkDotfiles`.
 *
 * @param {string} repoKey
 * @param {Record<string, any>} rec
 * @param {DotfileEnv} env
 * @param {boolean} dryRun
 * @returns {{ remove?: Record<string, any>, skip?: { repoKey: string, targetPath: string, reason: string } }}
 */
function classifyUnlinkCandidate(repoKey, rec, env, dryRun) {
  if (!isWithinHostRoots(rec.targetPath, env)) {
    return { skip: { repoKey, targetPath: rec.targetPath, reason: 'outside-root' } };
  }
  // Identity recorded BEFORE the ownership checks below (link referent, managed-copy hash), and
  // required unchanged right before removal: an edit made after the ownership check is never removed.
  const expectedFingerprint = dryRun ? null : fingerprintTarget(rec.targetPath, env);
  let lst;
  try {
    lst = env.fsOps.lstatSync(rec.targetPath);
  } catch (err) {
    // Only ENOENT proves the target is gone; any other error keeps the ownership record for a retry.
    return { skip: { repoKey, targetPath: rec.targetPath, reason: err?.code === 'ENOENT' ? 'not-found' : 'uninspectable' } };
  }
  if (lst.isSymbolicLink()) {
    const realTarget = realpathSafe(rec.targetPath, env.fsOps);
    const storedSource = typeof rec.sourcePath === 'string' && rec.sourcePath ? path.resolve(rec.sourcePath) : null;
    const realExpected = storedSource ? realpathSafe(storedSource, env.fsOps) || storedSource : null;
    let managed = false;
    if (realTarget) {
      managed = Boolean(realExpected) && exactPathKey(realTarget, env) === exactPathKey(realExpected, env);
    } else if (storedSource) {
      // Dangling link: nothing to resolve, so compare the raw link text against the stored source path.
      let linkText = null;
      try {
        linkText = String(env.fsOps.readlinkSync(rec.targetPath)).replace(/^\\\\\?\\/, '');
      } catch (err) {
        // ENOENT: the link vanished after the lstat, so ownership stays unproven (unmanaged below).
        // Any other error keeps the ownership record for a retry instead of calling it unmanaged.
        if (!isMissingPathError(err)) {
          return { skip: { repoKey, targetPath: rec.targetPath, reason: 'uninspectable' } };
        }
      }
      if (linkText) {
        const linkAbs = path.resolve(path.dirname(rec.targetPath), linkText);
        managed =
          exactPathKey(linkAbs, env) === exactPathKey(storedSource, env) ||
          (Boolean(realExpected) && exactPathKey(linkAbs, env) === exactPathKey(realExpected, env));
      }
    }
    if (!managed) {
      return { skip: { repoKey, targetPath: rec.targetPath, reason: 'unmanaged-symlink' } };
    }
    return { remove: { ...rec, actualMethod: rec.method === 'junction' ? 'junction' : 'symlink', expectedFingerprint } };
  }

  if (rec.method === 'copy') {
    let curHash = null;
    if (rec.kind === 'file' && lst.isFile()) {
      const read = readSafeTextFile(rec.targetPath, { fsOps: env.fsOps, allowSymlink: false });
      if (read.ok) curHash = read.sha256;
    } else if (rec.kind === 'dir' && lst.isDirectory()) {
      const inspected = inspectAndHashDirectory(rec.targetPath, {
        fsOps: env.fsOps,
        platform: env.platform,
        checkSecrets: false,
        requireComplete: true,
      });
      if (inspected.ok) curHash = inspected.sha256;
    }
    if (!curHash || !rec.targetHash || curHash !== rec.targetHash) {
      return { skip: { repoKey, targetPath: rec.targetPath, reason: 'drifted-local-edits' } };
    }
    return { remove: { ...rec, actualMethod: 'copy', expectedFingerprint } };
  }

  return { skip: { repoKey, targetPath: rec.targetPath, reason: 'unmanaged-file' } };
}

/**
 * `unlinkDotfiles` body; the caller holds the dotfiles lock for the whole read -> plan -> mutate -> save lifecycle.
 *
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 * @feature config-writes
 * @boundary Renames hm-managed link targets aside, removes them, and restores the originals.
 */
function unlinkDotfilesUnlocked(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const dryRun = Boolean(opts.dryRun);
  const { state, expectedHash } = readDotfilesState(opts);
  if (state.error) {
    return {
      ok: false,
      code: 'ESTATE',
      error: state.error,
      dryRun,
      sourceDir: null,
      unlinked: [],
      skipped: [],
      errors: [],
      backupSnapshotId: null,
    };
  }

  const effectiveSource =
    typeof opts.sourceDir === 'string' && opts.sourceDir.trim()
      ? path.resolve(opts.sourceDir.trim())
      : state.sourceDir
        ? path.resolve(state.sourceDir)
        : null;

  if (effectiveSource && isRemoteOrWslUncPath(effectiveSource)) {
    return {
      ok: false,
      code: 'EACCES',
      error: 'Refused remote SMB or WSL UNC path as dotfiles source directory.',
      dryRun,
      unlinked: [],
      skipped: [],
      errors: [],
      backupSnapshotId: null,
    };
  }

  const { candidates, untracked } = collectUnlinkCandidates(state, effectiveSource, env, opts);
  const toRemove = [];
  const skipped = [...untracked];

  for (const [repoKey, rec] of candidates.entries()) {
    const classified = classifyUnlinkCandidate(repoKey, rec, env, dryRun);
    if (classified.skip) skipped.push(classified.skip);
    else if (classified.remove) toRemove.push(classified.remove);
  }

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      sourceDir: effectiveSource,
      unlinked: toRemove.map((r) => ({
        repoKey: r.repoKey,
        targetPath: r.targetPath,
        kind: r.kind,
        method: r.actualMethod,
        action: 'unlink',
      })),
      skipped,
      errors: [],
      backupSnapshotId: null,
    };
  }

  const existingTargets = collectExistingBackupTargets(toRemove, env);
  const backupRes = runMandatoryPreMutationBackup('dotfiles-unlink', existingTargets, env, {
    sourceDir: effectiveSource || state.sourceDir,
    backupFn: opts.backupFn,
  });
  if (!backupRes.ok) {
    return {
      ok: false,
      code: 'BACKUP_FAILED',
      error: `Aborted dotfiles unlink because pre-mutation backup failed: ${backupRes.error}`,
      dryRun: false,
      sourceDir: effectiveSource,
      unlinked: [],
      skipped,
      errors: [{ path: effectiveSource || env.configDir, error: backupRes.error }],
      backupSnapshotId: null,
    };
  }

  const unlinked = [];
  const errors = [];
  const nextEntries = { ...state.entries };

  for (const item of toRemove) {
    try {
      if (!isWithinHostRoots(item.targetPath, env)) {
        throw new Error('Refused target whose physical location is outside the allowed host roots.');
      }
      const currentFingerprint = fingerprintTarget(item.targetPath, env);
      if (currentFingerprint === null || currentFingerprint !== item.expectedFingerprint) {
        throw new Error(
          'Refused to unlink a target that changed after the pre-mutation backup was collected; run the command again.'
        );
      }
      // Move the target aside first and check the DISPLACED item: a file another program put at the
      // path after the check above is then never the one that is deleted.
      const asidePath = path.join(
        path.dirname(item.targetPath),
        `.${path.basename(item.targetPath).slice(0, 100)}.hm-orig-${process.pid}-${crypto.randomBytes(6).toString('hex')}`
      );
      env.fsOps.renameSync(item.targetPath, asidePath);
      if (fingerprintTarget(asidePath, env) !== item.expectedFingerprint) {
        const restored = restoreAside(asidePath, item.targetPath, env);
        throw new Error(
          `Refused to unlink a target that changed after the pre-mutation backup was collected; ${
            restored ? 'it was put back' : `it is preserved at ${asidePath}`
          }. Run the command again.`
        );
      }
      removeExistingTarget(asidePath, env);
      delete nextEntries[item.repoKey];
      unlinked.push({
        repoKey: item.repoKey,
        targetPath: item.targetPath,
        kind: item.kind,
        method: item.actualMethod,
      });
    } catch (err) {
      errors.push({ repoKey: item.repoKey, targetPath: item.targetPath, error: err?.message || String(err) });
    }
  }

  // Clean up missing entries from state too
  for (const sk of skipped) {
    if (sk.reason === 'not-found') {
      delete nextEntries[sk.repoKey];
    }
  }

  const stateError = saveDotfilesState(
    {
      schemaVersion: DOTFILES_STATE_VERSION,
      sourceDir: Object.keys(nextEntries).length > 0 ? state.sourceDir : null,
      entries: nextEntries,
    },
    expectedHash,
    opts
  );

  return {
    ok: !stateError && errors.length === 0,
    code: stateError ? 'ECONFLICT' : errors.length > 0 ? 'PARTIAL_FAILURE' : null,
    error: stateError || (errors.length > 0 ? `${errors.length} dotfile target(s) failed to unlink.` : null),
    dryRun: false,
    sourceDir: effectiveSource,
    unlinked,
    skipped,
    errors,
    backupSnapshotId: backupRes.snapshotId,
  };
}
