// Doctor fixers: stale lock, artifact, cache bloat, and repair fixers.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import { IS_WIN, normalizeFsPath } from '../../platform.js';
import { isPathInsideDir, isPidAlive, lstatSafe, realpathSafe } from '../../fs-safe.js';
import { isOldBinaryName } from '../../scanner/artifacts.js';
import { isRemoteOrWslUncPathLocal } from '../helpers.js';
import { buildTier3RemediationSteps } from '../../doctor-tier3.js';
import {
  ARTIFACT_RETENTION,
  normalizeArtifactRecord,
  planRollbackPurge,
  resolveKeepLatestOldPolicy,
} from '../artifacts.js';
import {
  planCacheBloatFix as planCacheBloatFixImpl,
  applyCacheBloatFix as applyCacheBloatFixImpl,
} from '../fix-cache-bloat.js';
import {
  AUTO_BACKUP_MOD_URL,
  BUILTIN_HARNESS_IDS,
  FIX_TIERS,
  LOCKFILE_NAME_RE,
  MAX_LOCK_BYTES,
  PROTECTED_AUTH_BASENAMES,
  SESSIONS_MOD_URL,
  UPDATER_MOD_URL,
  collectBatchKeepSnapshotIds,
  formatBytes,
  invokeBackupStrict,
  isBuiltinSafeAutoRepairAction,
  loadLazyMod,
  readFileSingleFd,
  verifyNoSymlinkedAncestors,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 1 Existing Fixers (stale-lock, artifact, path/lsp-off-path, cache-bloat, repair)
// ═════════════════════════════════════════════════════════════════════════════

function fallbackIsTrustedStaleLockPath(harness, lockPath, opts = {}) {
  if (!harness || typeof harness !== 'object' || harness.custom) return false;
  const harnessId = typeof harness.id === 'string' ? harness.id.trim() : '';
  if (!harnessId || !BUILTIN_HARNESS_IDS.has(harnessId)) return false;
  if (typeof lockPath !== 'string' || !lockPath.trim() || lockPath.includes('\0')) return false;
  const resolved = path.resolve(lockPath.trim());
  const baseName = path.basename(resolved);
  if (!LOCKFILE_NAME_RE.test(baseName)) return false;
  if (PROTECTED_AUTH_BASENAMES.has(baseName.toLowerCase())) return false;
  const home = path.resolve(opts.homeDir || os.homedir());
  const localAppData = IS_WIN
    ? path.resolve(opts.localAppDataDir || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'))
    : null;
  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;
  const realFile = realpathSafe(resolved);
  const realParent = realpathSafe(path.dirname(resolved));
  if (!realFile || !realParent) return false;
  if (normalizeFsPath(realFile) !== normalizeFsPath(path.join(realParent, baseName))) return false;
  const realHome = realpathSafe(home);
  const realLocal = localAppData ? realpathSafe(localAppData) : null;
  const underHome = Boolean(realHome && isPathInsideDir(realFile, realHome));
  const underLocal = Boolean(realLocal && isPathInsideDir(realFile, realLocal));
  return underHome || underLocal;
}

function extractPidFromLockBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0 || buf.length > 4096) return null;
  const text = buf.toString('utf8').trim();
  if (/^\d{1,7}$/.test(text)) {
    const pid = Number(text);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }
  const m = text.match(/"pid"\s*:\s*(\d{1,7})\b/i);
  if (m) {
    const pid = Number(m[1]);
    return Number.isInteger(pid) && pid > 1 ? pid : null;
  }
  return null;
}

function readLockIdentitySingleFd(targetPath) {
  const read = readFileSingleFd(targetPath, MAX_LOCK_BYTES);
  if (!read.ok) return null;
  return {
    dev: read.stat.dev,
    ino: read.stat.ino,
    size: read.buf.length,
    mtimeMs: read.stat.mtimeMs,
    sha256: read.sha256,
    pid: extractPidFromLockBuffer(read.buf),
  };
}

function isSameLockIdentity(a, b) {
  return Boolean(
    a &&
      b &&
      a.sha256 === b.sha256 &&
      a.size === b.size &&
      a.mtimeMs === b.mtimeMs &&
      (a.ino === 0 || (b.ino === a.ino && b.dev === a.dev))
  );
}

export function planStaleLockFix(item, opts = {}) {
  const lockPath = item?.removeLockTarget?.path || item?.path || '';
  const base = {
    kind: 'stale-lock',
    key: item?.key || `stale-lock:${lockPath}`,
    title: item?.title || 'Remove stale lockfile',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: lockPath ? path.resolve(lockPath) : '',
    item,
  };
  if (!lockPath || typeof lockPath !== 'string') {
    return { ...base, ok: false, status: 'failed', error: 'Missing lockfile path' };
  }
  const resolved = path.resolve(lockPath.trim());
  const trustedFn =
    typeof opts.isTrustedStaleLockPath === 'function' ? opts.isTrustedStaleLockPath : fallbackIsTrustedStaleLockPath;
  if (!trustedFn(item?.harness, resolved, opts)) {
    return { ...base, ok: false, status: 'failed', error: 'Refusing to remove untrusted lockfile path' };
  }
  const id = readLockIdentitySingleFd(resolved);
  if (!id) {
    return { ...base, ok: false, status: 'failed', error: 'Lockfile is missing, symlinked, or unreadable' };
  }
  if (!id.pid && opts.allowPidlessLock !== true) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Lockfile has no readable owner PID; verify the harness is not running before removing manually',
    };
  }
  if (id.pid && (typeof opts.isPidAlive === 'function' ? opts.isPidAlive(id.pid) : id.pid > 1 && isPidAlive(id.pid))) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: `Lockfile owner process (PID ${id.pid}) appears to still be running; refusing automatic removal`,
    };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    targetPath: resolved,
    lockIdentity: id,
    estimatedBytes: id.size,
    summary: `Remove verified stale lockfile ${resolved} (${formatBytes(id.size)})`,
    previewLines: [`Lockfile: ${resolved}`, `Size:     ${formatBytes(id.size)}`, 'Backup:   Pre-mutation snapshot before unlink'],
  };
}

/**
 * @feature config-writes
 * @boundary Deletes a lockfile after re-checking that it is stale.
 */
export async function applyStaleLockFix(plan, opts = {}) {
  const lockPath = plan.targetPath;
  const trustedFn =
    typeof opts.isTrustedStaleLockPath === 'function' ? opts.isTrustedStaleLockPath : fallbackIsTrustedStaleLockPath;
  if (!trustedFn(plan.item?.harness, lockPath, opts)) {
    return { ...plan, ok: false, status: 'failed', error: 'Refusing to remove untrusted lockfile path' };
  }
  const preId = readLockIdentitySingleFd(lockPath);
  if (!preId) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile is unreadable or disappeared' };
  }
  if (plan.lockIdentity && !isSameLockIdentity(plan.lockIdentity, preId)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile changed on disk since planning' };
  }
  if (preId.pid && (typeof opts.isPidAlive === 'function' ? opts.isPidAlive(preId.pid) : preId.pid > 1 && isPidAlive(preId.pid))) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: lockfile owner PID ${preId.pid} is active` };
  }

  const backup = await invokeBackupStrict('remove-stale-lock', [lockPath], {
    ...opts,
    note: `Before removing stale lockfile ${path.basename(lockPath)}`,
  });
  if (!backup.ok) {
    return { ...plan, ok: false, status: 'failed', error: `Aborted: ${backup.error}` };
  }

  if (!trustedFn(plan.item?.harness, lockPath, opts)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile became untrusted during backup' };
  }
  const curId = readLockIdentitySingleFd(lockPath);
  if (!isSameLockIdentity(plan.lockIdentity || preId, curId)) {
    return { ...plan, ok: false, status: 'failed', error: 'Aborted: lockfile was modified or replaced while backup ran' };
  }
  try {
    fs.unlinkSync(lockPath);
    return {
      ...plan,
      ok: true,
      status: 'applied',
      freedBytes: preId.size,
      backupId: backup.backupId,
      afterSha256ByPath: { [path.resolve(lockPath)]: '__ABSENT__' },
      message: `Removed stale lockfile ${path.basename(lockPath)} (backup: ${backup.backupId})`,
    };
  } catch (err) {
    return { ...plan, ok: false, status: 'failed', error: err?.message || String(err) };
  }
}

export async function planArtifactFix(item, opts = {}) {
  const art = normalizeArtifactRecord(item);
  const base = {
    kind: 'artifact',
    key: item?.key || `art:${art?.path || ''}`,
    title: item?.title || 'Clean leftover artifact',
    fixTier: FIX_TIERS.SAFE_AUTO,
    targetPath: art?.path || null,
    artifacts: art ? [art] : [],
    item,
  };
  if (!art) {
    return { ...base, ok: false, status: 'failed', error: 'Missing artifact path' };
  }
  if (art.isDirectory) {
    return {
      ...base,
      fixTier: FIX_TIERS.MANUAL_GUIDED,
      ok: true,
      status: 'skipped',
      reason: 'Broken directory artifacts require explicit `hm clean --all` (never auto-purged under safe-auto)',
      remediationSteps: buildTier3RemediationSteps({ ...item, artifactRetention: ARTIFACT_RETENTION.BROKEN_DIR }, opts),
    };
  }
  const { planBackupCleanup } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const allArts = Array.isArray(opts.allArtifacts) && opts.allArtifacts.length > 0
    ? opts.allArtifacts.map((a) => normalizeArtifactRecord({ artifact: a })).filter(Boolean)
    : [art];
  const cleanPlan = planBackupCleanup(allArts, {
    includeDirs: false,
    keepLatestOld: resolveKeepLatestOldPolicy(null, opts),
  });
  const targetNorm = normalizeFsPath(path.resolve(art.path));
  const targetRemovable = (cleanPlan.toRemove || []).filter(
    (r) => normalizeFsPath(path.resolve(r.path)) === targetNorm
  );
  if (item.artifactRetention === ARTIFACT_RETENTION.RETAINED_LATEST_OLD ||
      cleanPlan.kept.some((a) => normalizeFsPath(path.resolve(a.path)) === targetNorm)) {
    return planRollbackPurge(art, opts);
  }
  if (targetRemovable.length === 0) {
    return { ...base, ok: true, status: 'noop', reason: 'Artifact is no longer in the cleanup inventory' };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    artifacts: targetRemovable,
    includeDirs: false,
    estimatedBytes: Number(art.sizeBytes || 0),
    summary: `Delete leftover artifact ${art.path} (${formatBytes(art.sizeBytes || 0)})`,
    previewLines: [`Artifact: ${art.path}`, `Size:     ${formatBytes(art.sizeBytes || 0)}`],
  };
}

/** Reject stale previews, links and non-binary targets before the backup guard runs. */
function checkRollbackPurge(plan, opts) {
  if (plan.kind !== 'artifact' || plan.artifactRetention !== ARTIFACT_RETENTION.RETAINED_LATEST_OLD) return null;
  if (opts.safeOnly || plan.fixTier !== FIX_TIERS.CONFIRM_WITH_DIFF) {
    return { ...plan, ok: true, status: 'skipped', reason: 'Rollback purge requires Tier 2 confirmation' };
  }
  const art = plan.artifacts?.[0];
  const target = plan.targetPath;
  const refused = { ...plan, ok: false, status: 'failed', error: 'Unsafe or changed rollback binary. Run Doctor again.' };
  if (plan.includeDirs || plan.artifacts?.length !== 1 || art?.type !== 'old-binary' || art.isDirectory ||
      typeof target !== 'string' || target !== art.path || !path.isAbsolute(target) || isRemoteOrWslUncPathLocal(target) ||
      !isOldBinaryName(path.basename(target)) ||
      path.resolve(target) !== target || !verifyNoSymlinkedAncestors(path.parse(target).root, target, 'rollback binary').ok) {
    return refused;
  }
  const st = lstatSafe(target);
  if (!st?.isFile() || (art.mtimeMs && st.mtimeMs !== art.mtimeMs) ||
      (Number.isFinite(art.sizeBytes) && st.size !== art.sizeBytes)) return refused;
  return null;
}

export async function applyArtifactFix(plan, opts) {
  let clean = opts.cleanLeftoverArtifacts; // injected by tests; real runs use the guarded cleanup
  if (typeof clean !== 'function') {
    const updater = await loadLazyMod('updater', UPDATER_MOD_URL);
    const { createGuardedMutators } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
    clean = createGuardedMutators(updater, null).cleanLeftoverArtifacts;
  }
  const refusal = checkRollbackPurge(plan, opts);
  if (refusal) return refusal;
  const list = Array.isArray(plan.artifacts) ? plan.artifacts : plan.artifact ? [plan.artifact] : [];
  const keepSnapshotIds = collectBatchKeepSnapshotIds(opts);
  // A failed backup blocks the deletion unless `--force` (#644); MCP and the TUI fix list never force.
  const res = await clean(list, { includeDirs: Boolean(plan.includeDirs), keepLatestOld: false, signal: opts.signal, force: opts.force === true, ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}) });
  if (res.backupBlocked) return { ...plan, ok: false, status: 'failed', error: `${res.backupWarning} Pass --force to remove it without a backup.` };
  const errors = Array.isArray(res.errors) ? res.errors : [];
  // A failed backup or a skipped item is worth knowing even when other items were removed.
  const warnings = res.backupWarning ? [res.backupWarning] : [];
  const counts = { removedCount: Number(res.removedCount || 0), freedBytes: Number(res.freedBytes || 0) };
  if (!errors.length && counts.removedCount === 0 && res.backupWarning && !res.cancelled) {
    return { ...plan, ok: false, status: 'failed', error: res.backupWarning };
  }
  const errorText = errors.map((e) => {
        const locked = e.code === 'EPERM' || e.code === 'EBUSY';
        if ((opts.platform || process.platform) === 'win32' && locked && e.type === 'old-binary') {
          const cause = e.error && !String(e.error).includes(e.code) ? `${e.code}: ${e.error}` : e.error || e.code;
          return `${e.path}: ${cause}. A running process may hold the file open; close the running harness and re-run hm doctor --fix`;
        }
        return e.error || e.path;
      }).join('; ');
  if (res.cancelled) {
    // A cancel keeps what already happened: the partial counts and every failure so far.
    const done = `removed ${counts.removedCount} leftover artifact(s), freed ${formatBytes(counts.freedBytes)}`;
    return {
      ...plan,
      ...counts,
      ok: false,
      status: 'cancelled',
      cancelled: true,
      warnings,
      error: `Cancelled after it ${done}${errorText ? `; failed: ${errorText}` : ''}`,
    };
  }
  if (errors.length) {
    return { ...plan, ...counts, ok: false, status: 'failed', warnings, error: errorText };
  }
  const removedPaths = (
    Array.isArray(res.removedPaths)
      ? res.removedPaths
      : counts.removedCount === list.length && !res.backupWarning
        ? list.map((a) => a?.path)
        : []
  )
    .filter((p) => typeof p === 'string' && p.trim())
    .map((p) => path.resolve(p));
  return {
    ...plan,
    ...counts,
    ok: true,
    status: 'applied',
    ...(removedPaths.length > 0
      ? { targetPaths: removedPaths, afterSha256ByPath: Object.fromEntries(removedPaths.map((p) => [p, '__ABSENT__'])) }
      : {}),
    warnings, ...(res.backupId ? { backupId: res.backupId } : {}),
    message: `Removed ${counts.removedCount} leftover artifact(s), freed ${formatBytes(counts.freedBytes)}`,
  };
}

export function planCacheBloatFix(item, opts = {}) {
  return planCacheBloatFixImpl(item, { FIX_TIERS, verifyNoSymlinkedAncestors }, opts);
}

export async function applyCacheBloatFix(plan, opts = {}) {
  return applyCacheBloatFixImpl(
    plan,
    { verifyNoSymlinkedAncestors, loadSessionsMod: () => loadLazyMod('sessions', SESSIONS_MOD_URL) },
    opts
  );
}

export function planRepairFix(item) {
  const h = item?.harness;
  const repairAction = h?.repairAction;
  const fixTier = !repairAction?.cmd
    ? FIX_TIERS.MANUAL_GUIDED
    : isBuiltinSafeAutoRepairAction(repairAction)
      ? FIX_TIERS.SAFE_AUTO
      : FIX_TIERS.CONFIRM_WITH_DIFF;
  const base = {
    kind: 'repair',
    key: item?.key || `repair:${h?.id || 'unknown'}`,
    title: item?.title || 'Repair harness',
    fixTier,
    targetPath: h?.activePath || item?.path || null,
    item,
  };
  if (!repairAction?.cmd) {
    return { ...base, ok: true, status: 'skipped', reason: 'Harness has no automated repair command configured' };
  }
  return {
    ...base,
    ok: true,
    status: 'planned',
    ...(repairAction.localNpmRepair ? { localNpmRepair: repairAction.localNpmRepair } : {}),
    commandLabel: h.repairAction.label || h.repairAction.cmd,
    summary: `Run ${h.repairAction.label || h.repairAction.cmd} for ${h.name || h.id}`,
    previewLines: [
      `Harness: ${h.name || h.id}`,
      `Command: ${h.repairAction.label || h.repairAction.cmd}`,
      ...(repairAction.localNpmRepair ? ['Verify:  local binary --version'] : h.doctorAction ? [`Verify:  ${h.doctorAction.label}`] : []),
    ],
  };
}

export async function applyRepairFix(plan, opts = {}) {
  if (plan.localNpmRepair && (!opts.confirmLocalNpmRepair || opts.safeOnly)) {
    return { ...plan, status: 'skipped', reason: 'Confirm the npm postinstall repair individually.' };
  }
  let repairFn = opts.repairHostHarness;
  if (typeof repairFn !== 'function') {
    const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
    const { harnessBackupTargetsAsync, withPreMutationSnapshot } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
    repairFn = withPreMutationSnapshot('repair', (h) => harnessBackupTargetsAsync([h?.id]), updaterMod.repairHostHarness, {
      onWarn: (message) => opts.onLine?.(message, true),
    });
  }
  const keepSnapshotIds = collectBatchKeepSnapshotIds(opts);
  const res = await repairFn(plan.item.harness, opts.onLine || (() => {}), {
    runDoctorAfter: true,
    ...(plan.localNpmRepair ? { confirmedLocalNpmRepair: plan.localNpmRepair } : {}),
    signal: opts.signal,
    ...(opts.batches?.repair ? { mutationBatch: opts.batches.repair } : {}),
    ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}),
  });
  if (!res?.ok) {
    return { ...plan, ok: false, status: 'failed', error: res?.error || `Repair exited with code ${res?.code ?? 1}` };
  }
  const repairBackupId = res.backupId || opts.batches?.repair?.result?.backupId || null;
  return {
    ...plan,
    ok: true,
    status: 'applied',
    settingsBackupOnly: true,
    ...(repairBackupId ? { backupId: repairBackupId } : {}),
    message: `Repaired ${plan.item.harness.name || plan.item.harness.id}`,
  };
}
