// Doctor fixers: unified plan and apply entry points.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import os from 'node:os';
import path from 'node:path';
import { configFixTier, planConfigFinding } from '../fix-config-findings.js';
import { applyDanglingFix, instructionFixTier, planInstructionFinding } from '../fix-instruction-findings.js';
import { applyInstallFinding, installFindingTier, planInstallFinding } from '../fix-install-findings.js';
import { applySkillSplitDoctorFix, planSkillDisclosureFinding, skillDisclosureFixTier } from '../fix-skill-disclosure.js';
import { planArtifactBatch } from '../artifacts.js';
import {
  applyDuplicateParagraphFix,
  isDuplicateParagraphItem,
  planDuplicateParagraphFix,
} from '../../doctor-fix-dup-paragraph.js';
import { planNodeUpgradeFix } from '../../doctor-fix-node.js';
import { buildTier3RemediationSteps } from '../../doctor-tier3.js';
import { getSandboxProbeGuard } from '../../sandbox-probes.js';
import { isProtectedBackupAuthPath } from '../../backup-path-rules.js';
import { IS_WIN, normalizeFsPath } from '../../platform.js';
import {
  computeFileSha256Safe,
  getDoctorRuleVersion,
  resolveDoctorFixAction,
  resolveDoctorFixRuleId,
} from '../fix-ledger.js';
import { applyText, combineTextPlans, isTextPlan } from '../fix-text.js';
import {
  POST_FIX_VERIFICATION_STATUS,
  finalizeDoctorFixBatch,
  rollbackDoctorFixBatch,
  verifyDoctorFixBatch,
} from '../post-fix-batch.js';
import { isOptionalUnrequiredToolchainItem } from '../toolchains.js';
import { applyAuthPermsFix, planAuthPermsFix } from './auth-perms.js';
import {
  applyArtifactFix,
  applyCacheBloatFix,
  applyRepairFix,
  applyStaleLockFix,
  planArtifactFix,
  planCacheBloatFix,
  planRepairFix,
  planStaleLockFix,
} from './cleanup.js';
import { DUP_PARAGRAPH_IO, FINDING_IO } from './dup-paragraph.js';
import { applyDuplicateHarnessFix, planDuplicateHarnessFix } from './duplicate-harness.js';
import { executeHmShadowedFix } from './hm-shadowed-execute.js';
import { planHmShadowedFix } from './hm-shadowed.js';
import { applyHmLauncherFix, planHmLauncherFix } from '../mcp-hm.js';
import { applyHookCrlfFix, planHookCrlfFix } from './hook-crlf.js';
import { applyInstallFix, applyNodeUpgradeDoctorFix, planInstallFix } from './install.js';
import { applyLspBrokenFix, applyLspUnwiredFix, planLspBrokenFix, planLspUnwiredFix } from './lsp.js';
import { applyMcpWindowsFix, planMcpWindowsFix } from './mcp-windows.js';
import { applyNpmAllowScriptsFix, planNpmAllowScriptsFix } from './npm-allow-scripts.js';
import {
  applyAddToPathFix,
  applyPathHygieneFix,
  planAddToPathFix,
  planPathHygieneFix,
} from './path-hygiene.js';
import { BACKUP_MOD_URL, FIX_TIERS, UPDATER_MOD_URL, loadLazyMod } from './shared.js';
import { applySkillDriftResolutions, planSkillDriftResolution } from './skill-drift.js';
import { applySkillDuplicateFix, planSkillDuplicateFix } from './skill-duplicate.js';
import { collectOverlapReplacementMap, findOverlapReplacementForBudgetItem } from '../skill-size-guidance.js';
import { applyStateBloatFix, planStateBloatFix } from './state-bloat.js';
import { getItemFixTier, isFixableWinTomlBackslashItem } from './tiers.js';

// ═════════════════════════════════════════════════════════════════════════════
// Unified Plan & Apply Entrypoints
// ═════════════════════════════════════════════════════════════════════════════

/**
 * Compute a safe dry-run plan (including redacted diff or byte-reclaim previews for Tier 2)
 * for a single Doctor diagnostic item without mutating disk.
 *
 * @param {any} item
 * @param {any} [opts]
 * @returns {Promise<any>}
 */
export async function planDoctorFix(item, opts = {}) {
  if (!item || typeof item !== 'object') {
    return { ok: false, status: 'failed', fixTier: FIX_TIERS.MANUAL_GUIDED, error: 'Invalid diagnostic item' };
  }
  if (isFixableWinTomlBackslashItem(item)) {
    return planMcpWindowsFix(item, opts);
  }
  if (configFixTier(item)) return planConfigFinding(item, opts, FINDING_IO);
  if (instructionFixTier(item)) return planInstructionFinding(item, opts, FINDING_IO);
  if (installFindingTier(item)) return planInstallFinding(item, opts, FINDING_IO);
  if (skillDisclosureFixTier(item)) return planSkillDisclosureFinding(item, opts, FINDING_IO);
  if (isDuplicateParagraphItem(item)) {
    return planDuplicateParagraphFix(opts.dupItems || item, opts, DUP_PARAGRAPH_IO);
  }
  switch (item.kind) {
    case 'auth-perms':
      return planAuthPermsFix(item, opts);
    case 'hook-crlf':
      return planHookCrlfFix(item, opts);
    case 'mcp-hm-launcher-stale':
      return planHmLauncherFix(item, opts);
    case 'path-hygiene':
      return planPathHygieneFix(item, opts);
    case 'stale-lock':
      return planStaleLockFix(item, opts);
    case 'artifact':
      return planArtifactFix(item, opts);
    case 'path':
    case 'not-in-path':
    case 'path-not-persisted':
    case 'lsp-off-path':
      return planAddToPathFix(item, opts);
    case 'cache-bloat': {
      const plan = planCacheBloatFix(item, opts);
      return plan.status === 'skipped' && plan.fixTier === FIX_TIERS.MANUAL_GUIDED
        ? { ...plan, remediationSteps: buildTier3RemediationSteps(item, opts) }
        : plan;
    }
    case 'repair':
      return planRepairFix(item);
    case 'mcp-windows':
      return planMcpWindowsFix(item, opts);
    case 'skill-duplicate':
      return planSkillDuplicateFix(item, opts);
    case 'skill-override':
      return planSkillDriftResolution(item, opts);
    case 'state-bloat':
      return planStateBloatFix(item, opts);
    case 'lsp-broken':
      return planLspBrokenFix(item, opts);
    case 'lsp-unwired':
      return planLspUnwiredFix(item, opts);
    case 'toolchain':
      return planInstallFix(item, opts);
    case 'duplicate':
      return planDuplicateHarnessFix(item);
    case 'hm-shadowed':
      return planHmShadowedFix(item, opts);
    case 'npm-allow-scripts':
      return planNpmAllowScriptsFix(item, opts);
    case 'node-eol':
    case 'node-outdated': {
      const plan = planNodeUpgradeFix(item);
      return plan.status === 'skipped' ? { ...plan, remediationSteps: buildTier3RemediationSteps(item, opts) } : plan;
    }
    default: {
      const overlap = item.overlapReplacement;
      const repLabel = overlap ? overlap.replacementId || overlap.replacementName || 'an installed leaner skill' : '';
      return {
        ok: true,
        status: 'skipped',
        kind: item.kind,
        key: item.key,
        title: item.title,
        fixTier: getItemFixTier(item, opts),
        reason: overlap
          ? `Deferred splitting in favor of replacing with installed leaner skill (${repLabel})`
          : 'Manual-guided diagnostic (no automated fixer)',
        remediationSteps: buildTier3RemediationSteps(item, opts),
      };
    }
  }
}

// Fixes that run an installer or edit the user PATH (the registry on Windows).
const HOST_REACHING_FIX_KINDS = new Set([
  'path', 'not-in-path', 'path-not-persisted', 'lsp-off-path', 'path-hygiene', 'toolchain', 'lsp-broken', 'repair', 'duplicate',
  'hm-shadowed', 'npm-allow-scripts', 'arch', 'arch-mismatch', 'project-harness-missing', 'node-eol', 'node-outdated',
]);

// With confined real probes (#627) these may run: on POSIX a PATH fix only appends to the shell
// profile in HOME, so it stays inside the sandbox when every path it touches does.
const SANDBOX_CONFINED_FIX_KINDS = new Set(['path', 'not-in-path', 'path-not-persisted', 'lsp-off-path']);

/**
 * Why a host-reaching fix may not run in this sandbox session, or `null` when it may.
 * @param {any} plan
 * @param {any} opts
 * @returns {Promise<string | null>}
 */
async function sandboxFixRefusal(plan, opts) {
  const disabled = 'Disabled in a sandbox session.';
  const guard = getSandboxProbeGuard();
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  // The write step checks the host, not `opts.platform`, so both must say POSIX.
  if (!guard || !SANDBOX_CONFINED_FIX_KINDS.has(plan.kind) || IS_WIN || platform === 'win32') return disabled;
  const { resolveUserPathProfile } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const { getBackupStoreDir, resolveBackupConfigDir } = await loadLazyMod('backup', BACKUP_MOD_URL);
  const profile = resolveUserPathProfile({ isWin: false });
  // The guarded mutator also writes its snapshot state under the config directory.
  const touched = [plan.addPathDir, os.homedir(), profile?.profilePath, getBackupStoreDir(), resolveBackupConfigDir()];
  if (profile?.legacyFishPath) touched.push(profile.legacyFishPath);
  return touched.every((p) => guard.contains(p)) ? null : `${disabled} A path it touches is outside the sandbox root.`;
}

/**
 * Shared pre-change snapshots for a fix-all run: every repair shares one snapshot, every
 * duplicate removal another, and every PATH edit a third, so a bulk run spends one retention
 * slot per kind.
 * Pass the result as `opts.batches` to each `applyDoctorFix` call.
 * @param {any[]} plans
 */
export function createDoctorFixBatches(plans = []) {
  const ids = (kind) => [...new Set(plans.filter((p) => p?.kind === kind).map((p) => p.item?.harness?.id).filter(Boolean))];
  return {
    repair: { harnessIds: ids('repair'), result: null },
    duplicate: { harnessIds: ids('duplicate'), result: null },
    // PATH fixes all append to one shell profile; the batch snapshots it once.
    path: { result: null },
    // Protect earlier batch snapshots from retention pruning until post-batch rollback completes.
    keepSnapshotIds: new Set(),
  };
}

async function dispatchDoctorFixApply(plan, opts) {
  if (isTextPlan(plan)) return applyText(plan, opts, FINDING_IO);
  if (plan.operation === 'unlink-dangling-instruction') return applyDanglingFix(plan, opts, FINDING_IO);
  if (plan.operation === 'skill-split') return applySkillSplitDoctorFix(plan, opts, FINDING_IO);
  if (plan.installFinding) return applyInstallFinding(plan, opts);
  switch (plan.kind) {
    case 'auth-perms':
      return applyAuthPermsFix(plan, opts);
    case 'hook-crlf':
      return applyHookCrlfFix(plan, opts);
    case 'mcp-hm-launcher-stale':
      return applyHmLauncherFix(plan, opts);
    case 'path-hygiene':
      return applyPathHygieneFix(plan, opts);
    case 'stale-lock':
      return applyStaleLockFix(plan, opts);
    case 'artifact':
      return applyArtifactFix(plan, opts);
    case 'path':
    case 'not-in-path':
    case 'path-not-persisted':
    case 'lsp-off-path':
      return applyAddToPathFix(plan, opts);
    case 'cache-bloat':
      return applyCacheBloatFix(plan, opts);
    case 'repair':
      return applyRepairFix(plan, opts);
    case 'mcp-windows':
      return applyMcpWindowsFix(plan, opts);
    case 'instruction-hygiene':
      return applyDuplicateParagraphFix(plan, opts, DUP_PARAGRAPH_IO);
    case 'skill-duplicate':
      return applySkillDuplicateFix(plan, opts);
    case 'skill-override': {
      const res = await applySkillDriftResolutions([plan], { ...opts, action: 'doctor-fix-skill-override' });
      return res.results[0] || { ...plan, ok: false, status: 'failed', error: 'Skill drift fix produced no result' };
    }
    case 'state-bloat':
      return applyStateBloatFix(plan, opts);
    case 'lsp-broken':
      return applyLspBrokenFix(plan, opts);
    case 'lsp-unwired':
      return applyLspUnwiredFix(plan, opts);
    case 'toolchain':
      return applyInstallFix(plan, opts);
    case 'duplicate':
      return applyDuplicateHarnessFix(plan, opts);
    case 'hm-shadowed':
      return executeHmShadowedFix(plan, opts);
    case 'npm-allow-scripts':
      return applyNpmAllowScriptsFix(plan, opts);
    case 'node-eol':
    case 'node-outdated':
      return applyNodeUpgradeDoctorFix(plan, opts);
    default:
      return { ...plan, ok: true, status: 'skipped', message: 'No automated fixer registered' };
  }
}

async function finalizeDoctorFixApply(plan, rawResult, preBeforeSha256, startedAt, opts) {
  if (!rawResult || typeof rawResult !== 'object' || rawResult.status !== 'applied' || opts.dryRun) {
    return rawResult;
  }
  const targetPath = rawResult.targetPath || plan.targetPath || plan.item?.path || null;
  const isProtectedAuth = plan.kind === 'auth-perms' || (typeof targetPath === 'string' && isProtectedBackupAuthPath(targetPath));
  const beforeSha256 = isProtectedAuth ? null : rawResult.beforeSha256 || plan.beforeSha256 || preBeforeSha256 || null;
  const rawAfterMap = !isProtectedAuth && rawResult.afterSha256ByPath && typeof rawResult.afterSha256ByPath === 'object' ? rawResult.afterSha256ByPath : null;
  const absTarget = typeof targetPath === 'string' && targetPath.trim() ? path.resolve(targetPath) : null;
  const recordedPrimary = absTarget && rawAfterMap && typeof rawAfterMap[absTarget] === 'string' ? rawAfterMap[absTarget] : null;
  const writeTimePrimary = isProtectedAuth ? null : rawResult.afterSha256 || (recordedPrimary && recordedPrimary !== '__ABSENT__' ? recordedPrimary : null);
  const afterSha256 = isProtectedAuth ? null : writeTimePrimary || computeFileSha256Safe(targetPath, { fsOps: opts.fsOps });
  // Only write-time hashes (or explicit `__ABSENT__` deletion records) may authorize automatic rollback;
  // post-hoc `computeFileSha256Safe` read-backs stay audit-log-only (`afterSha256`).
  const afterSha256ByPath = isProtectedAuth ? null : rawAfterMap ? { ...rawAfterMap } : null;
  const rawAfterModeMap = !isProtectedAuth && rawResult.afterModeByPath && typeof rawResult.afterModeByPath === 'object' ? rawResult.afterModeByPath : null;
  const afterModeByPath = rawAfterModeMap ? { ...rawAfterModeMap } : null;
  const ruleId = resolveDoctorFixRuleId(plan, rawResult);
  const ruleVersion = getDoctorRuleVersion(ruleId);
  const fixAction = resolveDoctorFixAction(plan, rawResult);

  const baseEnriched = {
    ...rawResult,
    ruleId,
    ruleVersion,
    fixAction,
    ...(beforeSha256 ? { beforeSha256 } : {}),
    ...(afterSha256 ? { afterSha256 } : {}),
    ...(afterSha256ByPath && Object.keys(afterSha256ByPath).length > 0 ? { afterSha256ByPath } : {}),
    ...(afterModeByPath && Object.keys(afterModeByPath).length > 0 ? { afterModeByPath } : {}),
  };
  if (opts.deferPostVerify === true) return baseEnriched;

  const { results } = await finalizeDoctorFixBatch([{ plan, result: baseEnriched, startedAt }], opts);
  return results[0] || baseEnriched;
}

/**
 * Execute a previously planned Doctor fix.
 *
 * @param {any} plan
 * @param {any} [opts]
 * @feature config-writes
 * @boundary Executes planned Doctor remediations (config rewrites, chmod 0600 auth fixes, CRLF stripping, PATH cleanup, and lock removal) with pre-mutation backups, immediate post-fix verification, and structured secret-redacted ledger logging.
 */
export async function applyDoctorFix(plan, opts = {}) {
  if (!plan || typeof plan !== 'object') {
    return { ok: false, status: 'failed', error: 'Invalid fix plan' };
  }
  if (plan.status !== 'planned') {
    return {
      ...plan,
      ok: plan.status === 'skipped' || plan.status === 'noop',
      message: plan.reason || plan.error || 'Nothing to apply',
    };
  }
  // A sandbox session (#443) has a temporary home, but these reach the real machine.
  if (process.env.HM_SANDBOX_ROOT && HOST_REACHING_FIX_KINDS.has(plan.kind)) {
    const refusal = await sandboxFixRefusal(plan, opts);
    if (refusal) return { ...plan, ok: false, status: 'failed', error: refusal };
  }
  if (opts.dryRun) {
    return { ...plan, ok: true, status: 'planned' };
  }
  const startedAt = Date.now();
  const initialTarget = plan.targetPath || plan.item?.path || null;
  const skipHash = plan.kind === 'auth-perms' || (typeof initialTarget === 'string' && isProtectedBackupAuthPath(initialTarget));
  const preBeforeSha256 =
    skipHash ? null : plan.beforeSha256 || computeFileSha256Safe(initialTarget, { fsOps: opts.fsOps });
  const rawResult = await dispatchDoctorFixApply(plan, opts);
  if (rawResult?.backupId && opts.batches?.keepSnapshotIds instanceof Set) {
    opts.batches.keepSnapshotIds.add(rawResult.backupId);
  }
  return finalizeDoctorFixApply(plan, rawResult, preBeforeSha256, startedAt, opts);
}

/**
 * Plan all fixable items from a `runDoctorDiagnostics()` payload.
 * - Consolidates `path-hygiene` (dead + duplicates clean HKCU User PATH once)
 * - Groups `mcp-windows` / Codex TOML backslash items per canonical file into ONE combined diff/backup
 * - Evaluates `artifact` items together with `keepLatestOld: true, includeDirs: false` (preserving rollback copy!)
 *
 * @param {{ items?: any[] } | null} diagnostics
 * @param {any} [opts]
 */
export async function planDoctorFixes(diagnostics, opts = {}) {
  const items = Array.isArray(diagnostics?.items) ? diagnostics.items : [];
  const kindFilter = typeof opts.kindFilter === 'string' && opts.kindFilter.trim() ? opts.kindFilter.trim().toLowerCase() : null;
  const safeOnly = Boolean(opts.safeOnly);

  const tier1 = [];
  const tier2 = [];
  const skipped = [];
  const failed = [];
  let plannedPathHygieneOnce = false;
  const inheritedDirs = new Set();
  const seenHookCrlfPaths = new Set();
  let plannedShadowImport = false;
  /** @type {Map<string, any>} */
  const plannedInstallByCmdKey = new Map();
  const artifactItems = [];
  /** @type {Map<string, any[]>} */
  const mcpByFile = new Map();
  const dupParagraphItems = [];
  const overlapReplacementMap = collectOverlapReplacementMap(items);

  for (const item of items) {
    if (!item || typeof item !== 'object') continue;
    const overlap = item.overlapReplacement || findOverlapReplacementForBudgetItem(item, overlapReplacementMap);
    const effectiveItem =
      overlap && !item.overlapReplacement
        ? { ...item, overlapReplacement: overlap, fixTier: FIX_TIERS.MANUAL_GUIDED }
        : item;
    const isWinToml = isFixableWinTomlBackslashItem(effectiveItem);
    const effectiveKind = isWinToml ? 'mcp-windows' : effectiveItem.kind;
    const effectiveTier = getItemFixTier(effectiveItem, opts);

    if (kindFilter) {
      const matchesKind =
        effectiveKind === kindFilter ||
        effectiveItem.kind === kindFilter ||
        (kindFilter === 'path' && ['not-in-path', 'path-not-persisted'].includes(effectiveItem.kind)) ||
        (['arch', 'arch-mismatch'].includes(kindFilter) && ['arch', 'arch-mismatch'].includes(effectiveItem.kind));
      if (!matchesKind) continue;
    }

    if (effectiveItem.kind === 'artifact') {
      artifactItems.push(effectiveItem);
      continue;
    }

    if (effectiveTier === FIX_TIERS.MANUAL_GUIDED) {
      const overlapLabel = overlap ? overlap.replacementId || overlap.replacementName || 'an installed leaner skill' : '';
      const manualReason = effectiveItem.kind === 'path-pending-restart' || effectiveItem.manualOnly
        ? effectiveItem.detail
        : overlap
          ? `Deferred splitting in favor of replacing with installed leaner skill (${overlapLabel})`
          : isOptionalUnrequiredToolchainItem(effectiveItem)
            ? `Optional toolchain (${effectiveItem.toolchain?.name || 'toolchain'}) is not required by any installed harness, MCP server, or LSP`
            : 'Manual-guided diagnostic';
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: effectiveItem.kind,
        key: effectiveItem.key,
        title: effectiveItem.title,
        fixTier: effectiveTier,
        reason: manualReason,
        ...(effectiveItem.kind === 'path-pending-restart' ? {} : { remediationSteps: effectiveItem.remediationSteps?.length ? effectiveItem.remediationSteps : buildTier3RemediationSteps(effectiveItem, opts) }),
      });
      continue;
    }

    if (safeOnly && effectiveTier !== FIX_TIERS.SAFE_AUTO) {
      skipped.push({
        ok: true,
        status: 'skipped',
        kind: effectiveKind,
        key: effectiveItem.key,
        title: effectiveItem.title,
        fixTier: effectiveTier,
        reason: 'Skipped Tier 2 fix because --safe-only is active',
      });
      continue;
    }

    if (isDuplicateParagraphItem(effectiveItem)) {
      dupParagraphItems.push(effectiveItem);
      continue;
    }

    if (effectiveKind === 'mcp-windows' && typeof effectiveItem.path === 'string' && effectiveItem.path.trim()) {
      const normFile = normalizeFsPath(path.resolve(effectiveItem.path.trim()));
      const bucket = mcpByFile.get(normFile) || [];
      bucket.push(effectiveItem);
      mcpByFile.set(normFile, bucket);
      continue;
    }

    if (effectiveItem.kind === 'hook-crlf' && typeof effectiveItem.path === 'string' && effectiveItem.path.trim()) {
      const normHookPath = normalizeFsPath(path.resolve(effectiveItem.path.trim()));
      if (seenHookCrlfPaths.has(normHookPath)) continue;
      seenHookCrlfPaths.add(normHookPath);
    }

    if (effectiveItem.kind === 'path-hygiene' && (effectiveItem.hygieneKind === 'dead' || effectiveItem.hygieneKind === 'duplicates')) {
      if (plannedPathHygieneOnce) continue;
      plannedPathHygieneOnce = true;
    }

    /** @type {any} */
    if (plannedShadowImport && effectiveItem.missingAgentsImport) continue;
    const plan = await planDoctorFix(effectiveItem, opts);
    if (plan.status === 'planned' && effectiveItem.missingAgentsImport) plannedShadowImport = true;
    if (plan.status === 'planned') {
      if (
        (plan.kind === 'toolchain' || plan.kind === 'lsp-broken') &&
        plan.installAction?.cmd
      ) {
        const installCmdKey = JSON.stringify([
          String(plan.installAction.cmd).toLowerCase(),
          ...(Array.isArray(plan.installAction.args) ? plan.installAction.args : []),
        ]);
        const existingInstall = plannedInstallByCmdKey.get(installCmdKey);
        if (existingInstall) {
          const extraTitle = effectiveItem.title || plan.discoverQuery || '';
          if (extraTitle && !existingInstall.title.includes(extraTitle)) {
            existingInstall.title = `${existingInstall.title}, ${extraTitle}`;
            existingInstall.previewLines = [
              ...(existingInstall.previewLines || []),
              `Also fixes: ${extraTitle}`,
            ];
          }
          continue;
        }
        plannedInstallByCmdKey.set(installCmdKey, plan);
      }
      // hm and several harnesses can share one npm bin directory.
      if (plan.kind === 'path-not-persisted') {
        const dir = (opts.platform || process.platform) === 'win32' ? plan.addPathDir.toLowerCase() : plan.addPathDir;
        if (inheritedDirs.has(dir)) continue;
        inheritedDirs.add(dir);
      }
      if (plan.fixTier === FIX_TIERS.SAFE_AUTO) tier1.push(plan);
      else tier2.push(plan);
    } else if (plan.status === 'skipped' || plan.status === 'noop') {
      skipped.push(plan);
    } else {
      failed.push(plan);
    }
  }

  // Batch artifact retention planning together (retains newest .old rollback copy when enabled, never purges .broken-* dirs!)
  if (artifactItems.length > 0) {
    const artBatch = planArtifactBatch(artifactItems, diagnostics, opts, buildTier3RemediationSteps);
    tier1.push(...artBatch.tier1);
    skipped.push(...artBatch.skipped);
  }

  // One combined plan: several duplicate paragraphs usually edit the same instruction file
  if (dupParagraphItems.length > 0) {
    const plan = planDuplicateParagraphFix(dupParagraphItems, opts, DUP_PARAGRAPH_IO);
    if (plan.status === 'planned') tier2.push(plan);
    else skipped.push(plan);
  }

  // Combined MCP/TOML plans per canonical config file
  for (const groupedItems of mcpByFile.values()) {
    const plan = await planMcpWindowsFix(groupedItems, opts);
    if (plan.status === 'planned') tier2.push(plan);
    else if (plan.status === 'skipped' || plan.status === 'noop') skipped.push(plan);
    else failed.push(plan);
  }

  const groupedTier2 = [];
  for (const plan of combineTextPlans(tier2, opts, FINDING_IO)) {
    if (plan.status === 'planned') groupedTier2.push(plan);
    else if (plan.ok) skipped.push(plan);
    else failed.push(plan);
  }
  return {
    tier1,
    tier2: groupedTier2,
    planned: [...tier1, ...groupedTier2],
    skipped,
    failed,
  };
}

// Public surface re-exported through the src/doctor-fixers.js facade (#485).
export {
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  TIER3_STANDARDIZED_KINDS,
  buildRedactedDoctorHandoffPrompt,
  buildRedactedDoctorPreview,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  redactDoctorHomePath,
  redactDoctorText,
} from '../../doctor-tier3.js';
export {
  applyDuplicateWithBackup,
} from './duplicate-harness.js';
export {
  executeHmShadowedFix,
} from './hm-shadowed-execute.js';
export {
  planHmShadowedFix,
} from './hm-shadowed.js';
export {
  doesHmRemovalOverlapKeep,
} from './hm-shadowed-classify.js';
export {
  detectBrewUninstallIdentityDrift,
  parseNpmShimEntry,
} from './hm-shadowed-paths.js';
export {
  stripCrlfBuffer,
} from './hook-crlf.js';
export {
  runInstallerStep,
} from './install.js';
export {
  rewriteBareWinMcpInJsonText,
} from './mcp-windows.js';
export {
  escapeUnescapedWindowsBackslashesInToml,
  rewriteBareWinMcpInTomlText,
} from './mcp-windows-toml.js';
export {
  WIN_WRITE_USER_PATH_PS,
  computeCleanedUserPath,
  readWindowsUserPath,
  windowsUserPathEntries,
} from './path-hygiene.js';
export {
  FIX_TIERS,
  buildRedactedUnifiedDiff,
  verifyNoSymlinkedAncestors,
} from './shared.js';
export {
  applySkillDriftResolutions,
  createSkillHarnessLink,
  planSkillDriftResolution,
} from './skill-drift.js';
export {
  removeEmptiedParentDirs,
} from './state-bloat.js';
export {
  POST_FIX_VERIFICATION_STATUS,
  finalizeDoctorFixBatch,
  rollbackDoctorFixBatch,
  verifyDoctorFixBatch,
};
export {
  FIXABLE_DOCTOR_KINDS,
  FIX_TIER_BY_KIND,
  KNOWN_DOCTOR_KINDS,
  getFixTierBadge,
  getFixTierForKind,
  getFixTierLabel,
  getItemFixTier,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
  isValidDoctorKind,
  promotedTier,
  summarizeFixTiers,
} from './tiers.js';
