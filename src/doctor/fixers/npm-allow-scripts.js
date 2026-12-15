// Doctor fixers: npm allowScripts policy fixer.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import {
  AUTO_BACKUP_MOD_URL,
  FIX_TIERS,
  UPDATER_MOD_URL,
  collectBatchKeepSnapshotIds,
  isRemoteOrWslUncPathLocal,
  isWslUncPathLocal,
  loadLazyMod,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 7: npm-allow-scripts (confirm-gated policy approval #363)
// ═════════════════════════════════════════════════════════════════════════════

export async function planNpmAllowScriptsFix(item, opts = {}) {
  const info = item?.npmAllowScripts || {};
  const prefixDir = typeof info.prefixDir === 'string' ? info.prefixDir.trim() : '';
  const pkgName = typeof info.pkgName === 'string' ? info.pkgName.trim() : '';
  const installedVersion = typeof info.installedVersion === 'string' ? info.installedVersion.trim() : '';
  const reviewedSpec =
    typeof info.spec === 'string' && info.spec.trim()
      ? info.spec.trim()
      : installedVersion && pkgName
        ? `${pkgName}@${installedVersion}`
        : pkgName;
  const base = {
    kind: 'npm-allow-scripts',
    key: item?.key || `npm-allow-scripts:${prefixDir}:${reviewedSpec || pkgName}`,
    title: item?.title || `Approve npm allowScripts policy for ${reviewedSpec || 'package'}`,
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: info.packageJsonPath || (prefixDir ? path.join(prefixDir, 'package.json') : item?.path || null),
    prefixDir,
    pkgNames: pkgName ? [pkgName] : [],
    specs: reviewedSpec ? [reviewedSpec] : [],
    spec: reviewedSpec,
    stalePins: Array.isArray(info.stalePins) ? [...info.stalePins] : [],
    scriptsSummary: typeof info.scriptsSummary === 'string' ? info.scriptsSummary : '',
    requiresExplicitConsent: true,
    item,
  };

  if (info.canAutoFix === false) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason:
        info.withheldReason ||
        'Automatic allowScripts approval is withheld for this entry; review and approve manually with `npm install-scripts`.',
    };
  }

  if (!prefixDir || !pkgName) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason: 'Missing local prefix directory or package name for npm allowScripts fix',
    };
  }
  if (isRemoteOrWslUncPathLocal(prefixDir) || isWslUncPathLocal(prefixDir)) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      error: 'Refusing to run npm install-scripts on a remote/UNC/WSL path',
    };
  }

  const { isSafeNpmPackageName, isSafeNpmPackageSpec, buildNpmAllowScriptsRemediation } = await loadLazyMod('updater', UPDATER_MOD_URL);
  if (!isSafeNpmPackageName(pkgName) || !isSafeNpmPackageSpec(reviewedSpec)) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      error: `Refused unsafe npm package spec: ${reviewedSpec || pkgName}`,
    };
  }
  const remediation = buildNpmAllowScriptsRemediation(
    [{ pkgName, version: installedVersion || undefined, spec: reviewedSpec }],
    prefixDir,
    typeof opts?.platform === 'string' && opts.platform ? { platform: opts.platform } : {}
  );
  if (!remediation?.canRunInPrefix) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      reason:
        remediation?.withheldReason ||
        'Cannot construct safe local-prefix npm allowScripts remediation commands',
    };
  }

  const approveCmdLine =
    Array.isArray(remediation.approveArgs) && remediation.approveArgs.length > 0
      ? `npm ${remediation.approveArgs.join(' ')}`
      : `npm install-scripts approve --allow-scripts-pin=true ${reviewedSpec}`;
  const previewLines = [
    `Prefix:  ${prefixDir}`,
    `Package: ${reviewedSpec}`,
    ...(base.stalePins.length > 0
      ? [
          `Stale:   ${base.stalePins.join(', ')}`,
          `Policy:  replace ${base.stalePins.join(', ')} -> ${reviewedSpec} in package.json#allowScripts`,
        ]
      : []),
    ...(base.scriptsSummary ? [`Scripts: ${base.scriptsSummary}`] : []),
    `Command: ${approveCmdLine}`,
    'Note:    Records version-pinned allowScripts policy only (shell: false); run `npm rebuild` separately if a native/postinstall artifact needs rebuilding',
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    commands: remediation.commands,
    summary: `Approve allowScripts policy for ${reviewedSpec} in ${prefixDir}`,
    previewLines,
  };
}

/**
 * @feature subprocess
 * @boundary Runs the planned npm configuration command to allow install scripts.
 */
export async function applyNpmAllowScriptsFix(plan, opts = {}) {
  const updaterMod = await loadLazyMod('updater', UPDATER_MOD_URL);
  const { createGuardedMutators } = await loadLazyMod('autoBackup', AUTO_BACKUP_MOD_URL);
  // Snapshots the prefix's package.json policy before the approval rewrites it.
  const { approveAndRebuildNpmScripts } = createGuardedMutators(updaterMod, null);
  const specs = Array.isArray(plan.specs) && plan.specs.length > 0
    ? plan.specs
    : plan.spec
      ? [plan.spec]
      : [];
  const keepSnapshotIds = collectBatchKeepSnapshotIds(opts);
  const res = await approveAndRebuildNpmScripts({
    pkgNames: Array.isArray(plan.pkgNames) ? plan.pkgNames : [],
    specs,
    prefixDir: plan.prefixDir,
    rebuild: Boolean(opts.rebuild),
    onLine: opts.onLine || (() => {}),
    signal: opts.signal || null,
    ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}),
    ...(typeof opts.spawnFn === 'function' ? { spawnFn: opts.spawnFn } : {}),
    ...(typeof opts.runCommand === 'function' ? { runCommand: opts.runCommand } : {}),
  });
  if (!res?.ok) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      error: res?.error || `npm allowScripts fix failed at step "${res?.step || 'unknown'}"`,
    };
  }
  const label = (specs.length > 0 ? specs : plan.pkgNames || []).join(', ');
  return {
    ...plan,
    ok: true,
    status: 'applied',
    message: opts.rebuild
      ? `Approved install scripts and rebuilt ${label} in ${plan.prefixDir}`
      : `Approved allowScripts policy for ${label} in ${plan.prefixDir}`,
  };
}
