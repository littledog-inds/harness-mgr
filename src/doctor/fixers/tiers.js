// Doctor fixers: fixability tiers and kind metadata.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import { isDuplicateParagraphAutoFixable, isDuplicateParagraphItem } from '../../doctor-fix-dup-paragraph.js';
import { NODE_DOCTOR_KINDS, isNodeUpgradeAutoFixable } from '../../doctor-fix-node.js';
import { isToolchainAutoFixable } from '../../doctor-fix-toolchain.js';
import { isManualArtifactItem } from '../artifacts.js';
import { getCacheBloatFixTier } from '../fix-cache-bloat.js';
import { configFixTier } from '../fix-config-findings.js';
import { instructionFixTier } from '../fix-instruction-findings.js';
import { installFindingTier } from '../fix-install-findings.js';
import { isLspUnwiredManualOnly } from '../lsp-unwired.js';
import { skillDisclosureFixTier } from '../fix-skill-disclosure.js';
import { isOptionalUnrequiredToolchainItem } from '../toolchains.js';
import { extractRawHmShadowedInstalls } from './hm-shadowed-paths.js';
import { FIX_TIERS, PRUNABLE_STATE_BLOAT_IDS, isBuiltinSafeAutoRepairAction } from './shared.js';

/** @typedef {import('./shared.js').FixTier} FixTier */

/**
 * Canonical fixability tier map covering EVERY Doctor diagnostic kind in `KIND_RANK`
 * plus TUI kind aliases (`not-in-path`, `arch-mismatch`).
 * @type {Readonly<Record<string, FixTier>>}
 */
export const FIX_TIER_BY_KIND = Object.freeze({
  // Tier 1: deterministic safe auto-fixes
  'auth-perms': 'safe-auto',
  'mcp-hm-launcher-stale': 'safe-auto',
  'hook-crlf': 'safe-auto',
  // Tier 1 on Windows (HKCU\Environment\Path); manual-guided on POSIX (getItemFixTier).
  'path-hygiene': 'safe-auto',
  'stale-lock': 'safe-auto',
  artifact: 'safe-auto',
  path: 'safe-auto',
  'not-in-path': 'safe-auto',
  'lsp-off-path': 'safe-auto',
  'cache-bloat': 'safe-auto',
  repair: 'safe-auto',

  // Tier 2: config / skill / state / install mutations requiring preview + confirmation
  'path-not-persisted': 'confirm-with-diff',
  'mcp-windows': 'confirm-with-diff',
  'skill-duplicate': 'confirm-with-diff',
  'skill-override': 'confirm-with-diff',
  'state-bloat': 'confirm-with-diff',
  'lsp-broken': 'confirm-with-diff',
  'lsp-unwired': 'confirm-with-diff',
  // Tier 2 when an available installer binary exists on the host, else manual-guided (getItemFixTier).
  toolchain: 'confirm-with-diff',
  duplicate: 'confirm-with-diff',
  'hm-shadowed': 'confirm-with-diff',
  'npm-allow-scripts': 'confirm-with-diff',
  // Tier 2 when the owning manager can upgrade non-interactively, else manual-guided (getItemFixTier).
  'node-eol': 'confirm-with-diff',
  'node-outdated': 'confirm-with-diff',

  // Tier 3: manual-guided diagnostics (never blindly mutated)
  'data-footprint': 'manual-guided',
  'config-syntax': 'manual-guided',
  'config-secret': 'manual-guided',
  'mcp-broken': 'manual-guided',
  'mcp-live-error': 'manual-guided',
  'mcp-live-timeout': 'manual-guided',
  'mcp-context-cost': 'manual-guided',
  'mcp-live-skipped': 'manual-guided',
  'hook-broken': 'manual-guided',
  'statusline-broken': 'manual-guided',
  'hook-hygiene': 'manual-guided',
  'hook-duplicate': 'manual-guided',
  'instruction-hygiene': 'manual-guided',
  'instruction-shadowing': 'manual-guided',
  'instruction-size': 'manual-guided',
  'skill-budget': 'manual-guided',
  'skill-overlap': 'manual-guided',
  'skill-size': 'manual-guided',
  'skill-eager-load': 'manual-guided',
  'skill-broken-reference': 'manual-guided',
  'project-manifest-invalid': 'manual-guided',
  'project-harness-missing': 'manual-guided',
  'project-harness-version': 'manual-guided',
  'project-mcp-missing': 'manual-guided',
  'project-instruction-missing': 'manual-guided',
  'host-check-skipped': 'manual-guided',
  'gitignore-leak': 'manual-guided',
  'workspace-approval': 'manual-guided',
  'live-auth-expired': 'manual-guided',
  'live-auth-conflict': 'manual-guided',
  'live-auth-status': 'manual-guided',
  arch: 'manual-guided',
  'desktop-cli': 'manual-guided',
  'arch-mismatch': 'manual-guided',
  'hm-cloud-git': 'manual-guided',
  'hm-wsl-interop': 'manual-guided',
  'auth-conflict': 'manual-guided',
  'auth-override': 'manual-guided',
  auth: 'manual-guided',
  shim: 'manual-guided',
  'path-pending-restart': 'manual-guided',
});

export const KNOWN_DOCTOR_KINDS = Object.freeze(new Set(Object.keys(FIX_TIER_BY_KIND)));

export const FIXABLE_DOCTOR_KINDS = Object.freeze(
  [...new Set([
    ...Object.entries(FIX_TIER_BY_KIND).filter(([, tier]) => tier !== 'manual-guided').map(([kind]) => kind),
    'arch', 'arch-mismatch', 'config-syntax', 'gitignore-leak', 'hook-duplicate', 'hook-hygiene',
    'instruction-hygiene', 'instruction-shadowing', 'project-harness-missing', 'project-instruction-missing',
    'project-mcp-missing', 'skill-budget', 'skill-eager-load',
  ])]
);

/**
 * Resolve the canonical fixability tier for a Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {FixTier}
 */
export function getFixTierForKind(kind) {
  if (typeof kind === 'string' && Object.prototype.hasOwnProperty.call(FIX_TIER_BY_KIND, kind)) {
    return FIX_TIER_BY_KIND[kind];
  }
  return 'manual-guided';
}

/**
 * Returns true if a diagnostic item is a Codex TOML unescaped-Windows-backslash config finding.
 * @param {any} item
 * @returns {boolean}
 */
export function isFixableWinTomlBackslashItem(item) {
  if (!item || typeof item !== 'object') return false;
  if (item.winTomlBackslash === true) return true;
  if (item.kind !== 'config-syntax') return false;
  const cfg = item.configResult;
  if (!cfg || cfg.format !== 'toml') return false;
  const msg = String(cfg.errorMessage || cfg.warnings?.[0]?.message || item.detail || '');
  return /unescaped windows backslash/i.test(msg);
}

/**
 * Item-aware fixability tier resolver used uniformly by diagnostics, summaries, planning, CLI, and TUI.
 * @param {any} item
 * @param {{ platform?: string, [key: string]: any }} [opts]
 * @returns {FixTier}
 */
export function getItemFixTier(item, opts) {
  if (!item || typeof item !== 'object') return FIX_TIERS.MANUAL_GUIDED;
  if (isFixableWinTomlBackslashItem(item)) return FIX_TIERS.CONFIRM_WITH_DIFF;
  if (isDuplicateParagraphItem(item)) return isDuplicateParagraphAutoFixable(item) ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.MANUAL_GUIDED;
  const tier = promotedTier(item);
  if (tier === FIX_TIERS.SAFE_AUTO || tier === FIX_TIERS.CONFIRM_WITH_DIFF) return tier;
  if (NODE_DOCTOR_KINDS.has(item.kind)) {
    return isNodeUpgradeAutoFixable(item) ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'mcp-hm-launcher-stale' && item.fixTier === 'manual-guided') return FIX_TIERS.MANUAL_GUIDED;
  if (item.kind === 'artifact' && isManualArtifactItem(item)) {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'toolchain') {
    if (isOptionalUnrequiredToolchainItem(item)) return FIX_TIERS.MANUAL_GUIDED;
    return isToolchainAutoFixable(item, opts) ? FIX_TIERS.CONFIRM_WITH_DIFF : FIX_TIERS.MANUAL_GUIDED;
  }
  const effectivePlatform =
    typeof opts?.platform === 'string'
      ? opts.platform
      : typeof item.platform === 'string'
        ? item.platform
        : process.platform;
  if (item.kind === 'auth-perms' && effectivePlatform === 'win32') {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'path-hygiene') {
    if (effectivePlatform !== 'win32' || item.hygieneKind === 'skipped-wsl') {
      return FIX_TIERS.MANUAL_GUIDED;
    }
  }
  if (item.kind === 'repair' && item.harness && typeof item.harness === 'object') {
    const repairAction = item.harness.repairAction;
    if (!repairAction?.cmd) return FIX_TIERS.MANUAL_GUIDED;
    if (!isBuiltinSafeAutoRepairAction(repairAction)) return FIX_TIERS.CONFIRM_WITH_DIFF;
  }
  if (item.kind === 'lsp-unwired' && isLspUnwiredManualOnly(item)) {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if ((item.kind === 'path' || item.kind === 'path-not-persisted') && item.autoAddPath === false) {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'cache-bloat') {
    return getCacheBloatFixTier(item, FIX_TIERS);
  }
  if (
    (item.kind === 'skill-duplicate' || item.kind === 'skill-override') &&
    (item.fixTier === FIX_TIERS.MANUAL_GUIDED || item.readOnlyPluginCache === true)
  ) {
    return FIX_TIERS.MANUAL_GUIDED;
  }
  if (item.kind === 'state-bloat') {
    const sb = item.stateBloat || {};
    if (!PRUNABLE_STATE_BLOAT_IDS.has(String(sb.id || ''))) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
    if (sb.id === 'turn-diffs' && sb.looseRefCount === 0) {
      return FIX_TIERS.MANUAL_GUIDED;
    }
  }
  return getFixTierForKind(item.kind);
}

/**
 * ASCII-safe concise tier badge for TUI & CLI rendering.
 * @param {string | null | undefined} tier
 * @returns {'[auto]' | '[diff]' | '[manual]'}
 */
export function getFixTierBadge(tier) {
  if (tier === 'safe-auto') return '[auto]';
  if (tier === 'confirm-with-diff') return '[diff]';
  return '[manual]';
}

/**
 * Human-readable label for a fixability tier.
 * @param {string | null | undefined} tier
 * @returns {string}
 */
export function getFixTierLabel(tier) {
  if (tier === 'safe-auto') return 'Safe auto-fix';
  if (tier === 'confirm-with-diff') return 'Confirm with diff';
  return 'Manual guided';
}

/**
 * Returns true if `kind` is a known Doctor diagnostic kind.
 * @param {string | null | undefined} kind
 * @returns {boolean}
 */
export function isValidDoctorKind(kind) {
  return typeof kind === 'string' && KNOWN_DOCTOR_KINDS.has(kind);
}

/**
 * Count Doctor items by fixability tier.
 * @param {Array<any>} items
 * @returns {{ 'safe-auto': number, 'confirm-with-diff': number, 'manual-guided': number }}
 */
export function summarizeFixTiers(items) {
  const byTier = {
    'safe-auto': 0,
    'confirm-with-diff': 0,
    'manual-guided': 0,
  };
  for (const it of items || []) {
    if (!it || typeof it !== 'object') continue;
    const tier =
      it.fixTier === 'safe-auto' || it.fixTier === 'confirm-with-diff' || it.fixTier === 'manual-guided'
        ? it.fixTier
        : getItemFixTier(it);
    byTier[tier]++;
  }
  return byTier;
}

/**
 * Returns true if a specific Doctor item has an automated Tier 1 or Tier 2 fixer available.
 * @param {any} item
 * @param {{ platform?: string, [key: string]: any }} [opts]
 * @returns {boolean}
 */
export function isItemAutoFixable(item, opts) {
  if (!item || typeof item !== 'object') return false;
  if (isFixableWinTomlBackslashItem(item) || promotedTier(item)) return true;
  if (getItemFixTier(item, opts) === FIX_TIERS.MANUAL_GUIDED) return false;
  switch (item.kind) {
    case 'auth-perms':
      return Boolean(item.path);
    case 'mcp-hm-launcher-stale':
    case 'hook-crlf':
      return Boolean(item.path);
    case 'path-hygiene':
      return item.hygieneKind === 'dead' || item.hygieneKind === 'duplicates';
    case 'stale-lock':
      return Boolean(item.removeLockTarget?.path || item.path);
    case 'artifact':
      return Boolean(item.artifact || item.path);
    case 'path':
    case 'not-in-path':
    case 'path-not-persisted':
      return Boolean(item.addPathDir || item.harness?.addToPathAction?.dir || item.harness?.activeDir);
    case 'lsp-off-path':
      return Boolean(item.addPathDir);
    case 'cache-bloat':
      return Boolean(item.pruneTarget?.canPrune && (item.cacheDirs?.length || item.pruneTarget?.cacheDirs?.length));
    case 'repair':
      return Boolean(item.harness?.repairAction?.cmd);
    case 'mcp-windows':
      return Boolean(item.path);
    case 'instruction-hygiene':
      return isDuplicateParagraphAutoFixable(item);
    case 'skill-duplicate':
      return Boolean(item.skill?.paths?.length >= 2);
    case 'skill-override':
      return Boolean(item.skill?.paths?.length >= 2 || item.skill?.copyHashes?.length >= 2);
    case 'state-bloat':
      return PRUNABLE_STATE_BLOAT_IDS.has(String(item.stateBloat?.id || ''));
    case 'lsp-broken':
      return true;
    case 'toolchain':
      return !isOptionalUnrequiredToolchainItem(item) && isToolchainAutoFixable(item, opts);
    case 'lsp-unwired':
      return Boolean(item.lsp?.id && Array.isArray(item.missingHarnesses) && item.missingHarnesses.length > 0);
    case 'node-eol':
    case 'node-outdated':
      return isNodeUpgradeAutoFixable(item);
    case 'duplicate':
      return Boolean(item.duplicate?.removeAction);
    case 'hm-shadowed': {
      const installs = extractRawHmShadowedInstalls(item);
      if (installs.length < 2) return false;
      return installs.some((inst) => {
        const t = String(inst?.installType || '');
        return t === 'release' || t === 'npm' || t === 'homebrew';
      });
    }
    case 'npm-allow-scripts':
      return Boolean(
        item.npmAllowScripts?.prefixDir &&
          item.npmAllowScripts?.pkgName &&
          item.npmAllowScripts?.canAutoFix !== false
      );
    default:
      return false;
  }
}

export function promotedTier(item) {
  return configFixTier(item) || instructionFixTier(item) || installFindingTier(item) || skillDisclosureFixTier(item);
}
