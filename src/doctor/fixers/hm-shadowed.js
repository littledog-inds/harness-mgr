// Doctor fixers: shadowed hm install fixer (plan and keep selection).
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import {
  buildManualGuidanceForHmInstalls,
  classifyHmInstallRemovability,
  doesHmRemovalOverlapKeep,
  formatHmInstallLabel,
  isHmEntryMatchingCurrentProcess,
  isKeptInstallBrokenOnDisk,
  projectHmInstallSummary,
} from './hm-shadowed-classify.js';
import {
  compareHmKeepPreference,
  extractRawHmShadowedInstalls,
  normalizeHmComparePath,
  normalizeHmLinkPath,
} from './hm-shadowed-paths.js';
import { DOCTOR_MOD_URL, FIX_TIERS, loadLazyMod } from './shared.js';

/**
 * Project each raw hm install into a plan entry with its removability classification.
 *
 * @param {any} item
 * @param {any[]} rawInstalls
 * @param {{ platform: string, isWin: boolean, currentEntryPath: any, safetyCtx: any, doctorMod: any, deriveBrewFn: any }} ctx
 * @returns {any[]}
 */
function buildHmInstallEntries(item, rawInstalls, { platform, isWin, currentEntryPath, safetyCtx, doctorMod, deriveBrewFn }) {
  return rawInstalls.map((raw, i) => {
    const isActive = item?.activeInstall ? raw === item.activeInstall : i === 0;
    const entry = {
      index: i + 1,
      execPath: raw.execPath || null,
      binDir: raw.binDir || (raw.execPath ? path.dirname(raw.execPath) : null),
      entryPath: raw.entryPath || null,
      installDir: raw.installDir || null,
      installType: raw.installType || 'manual',
      shimKind: raw.shimKind || null,
      version: raw.version || null,
      stale: Boolean(raw.stale),
      isSymlink: Boolean(raw.isSymlink),
      hasVerifiedReleaseMarker: Boolean(raw.hasVerifiedReleaseMarker),
      hasUnownedLauncher: Boolean(raw.hasUnownedLauncher),
      pkgInfo: raw.pkgInfo || null,
      commands: Array.isArray(raw.commands) ? [...raw.commands] : [],
      shims: Array.isArray(raw.shims) ? [...raw.shims] : raw.execPath ? [raw.execPath] : [],
      ownedShimFiles: Array.isArray(raw.ownedShimFiles) ? [...raw.ownedShimFiles] : [],
      isActive,
      isCurrentProcess: isHmEntryMatchingCurrentProcess(raw, currentEntryPath, platform),
      _raw: raw,
    };
    const rem = classifyHmInstallRemovability(entry, rawInstalls, { isWin, safetyCtx, doctorMod, deriveBrewFn });
    return {
      ...entry,
      removable: rem.removable,
      unremovableReason: rem.unremovableReason,
      actions: rem.actions,
      manualCommands: rem.manualCommands,
    };
  });
}

/**
 * Resolve an explicit keep selection (`keepIndex`, `keepPath`, or `keepType`). Returns `{}` when
 * none is given, `{ keep }` on a match, or `{ error }` when the selection matches nothing.
 *
 * @param {any[]} installs
 * @param {any[]} ranked
 * @param {any} opts
 * @param {boolean} isWin
 * @returns {{ keep?: any, error?: string }}
 */
function resolveHmKeepSelection(installs, ranked, opts, isWin) {
  if (opts.keepIndex !== undefined && opts.keepIndex !== null) {
    const idx = Number(opts.keepIndex);
    if (!Number.isInteger(idx) || idx < 1 || idx > installs.length) {
      return { error: `Invalid keepIndex ${opts.keepIndex}; expected 1-${installs.length}` };
    }
    return { keep: installs[idx - 1] };
  } else if (typeof opts.keepPath === 'string' && opts.keepPath.trim()) {
    const targetNorm = normalizeHmComparePath(opts.keepPath, isWin);
    const targetLinkNorm = normalizeHmLinkPath(opts.keepPath, isWin);
    const matched = installs.find(
      (inst) =>
        (inst.execPath &&
          (normalizeHmComparePath(inst.execPath, isWin) === targetNorm ||
            normalizeHmLinkPath(inst.execPath, isWin) === targetLinkNorm)) ||
        (inst.installDir && normalizeHmComparePath(inst.installDir, isWin) === targetNorm)
    );
    if (!matched) {
      return { error: `No detected hm installation matches keepPath "${opts.keepPath}"` };
    }
    return { keep: matched };
  } else if (typeof opts.keepType === 'string' && opts.keepType.trim()) {
    const wantType = opts.keepType.trim().toLowerCase();
    const matched = ranked.find((inst) => String(inst.installType || '').toLowerCase() === wantType);
    if (!matched) {
      return { error: `No detected hm installation matches keepType "${opts.keepType}"` };
    }
    return { keep: matched };
  }
  return {};
}

/**
 * Partition the non-kept installs into removable and skipped targets; removal never overlaps the kept install.
 *
 * @param {any[]} installs
 * @param {any} keep
 * @param {boolean} isWin
 */
function partitionHmRemovalCandidates(installs, keep, isWin) {
  const candidates = installs.filter((inst) => inst.index !== keep.index);
  const removableTargets = [];
  const skippedTargets = [];
  const warnings = [];

  for (const cand of candidates) {
    if (!cand.removable) {
      skippedTargets.push(cand);
      continue;
    }
    const overlapReason = doesHmRemovalOverlapKeep(cand, keep, isWin);
    if (overlapReason) {
      skippedTargets.push({
        ...cand,
        removable: false,
        unremovableReason: overlapReason,
        manualCommands: [
          {
            command: null,
            note: `${overlapReason}. Adjust PATH order instead of uninstalling the shared package.`,
          },
        ],
      });
      continue;
    }
    if (cand.isCurrentProcess && isWin) {
      warnings.push(
        `[${cand.index}] ${cand.installType} (${cand.execPath}) is the currently running hm process; if Windows locks files (EBUSY/EPERM), re-run cleanup from the kept binary (${keep.execPath}).`
      );
    }
    removableTargets.push(cand);
  }

  if (removableTargets.some((rt) => rt.isActive)) {
    warnings.push(
      `Removing the active hm copy: ${isWin ? 'open a new terminal' : 'restart your shell (or run `hash -r`)'} so \`hm\` resolves to ${keep.execPath}.`
    );
  }
  return { candidates, removableTargets, skippedTargets, warnings };
}

/**
 * Explain why an unattended `--yes` removal is unsafe, or return null when it is safe: the kept install
 * must be unambiguous and non-stale, keep the `hm` command (and a cmd.exe launcher on Windows), and every
 * other install must be safely removable.
 *
 * @param {{ keep: any, removableTargets: any[], skippedTargets: any[], isWin: boolean, hasExplicitKeep: boolean, isAmbiguousRecommendation: boolean }} ctx
 * @returns {string|null}
 */
function computeHmAutoYesUnsafeReason({ keep, removableTargets, skippedTargets, isWin, hasExplicitKeep, isAmbiguousRecommendation }) {
  const providesPrimaryHm = (inst) => {
    if (Array.isArray(inst?.commands) && inst.commands.length > 0) {
      return inst.commands.some((c) => String(c || '').toLowerCase() === 'hm');
    }
    const base = inst?.execPath ? path.basename(inst.execPath).toLowerCase().replace(/\.(?:cmd|ps1|exe|bat)$/, '') : '';
    return !base || base === 'hm';
  };
  const removedProvidesHm = removableTargets.some((rt) => providesPrimaryHm(rt));
  const keptProvidesHm = providesPrimaryHm(keep);
  // cmd.exe starts `hm` only through a PATHEXT launcher (.com/.exe/.bat/.cmd); `hm.ps1` alone is not enough.
  const providesCmdExeHm = (inst) =>
    [inst?.execPath, ...(Array.isArray(inst?.shims) ? inst.shims : []), ...(Array.isArray(inst?.ownedShimFiles) ? inst.ownedShimFiles : [])].some(
      (f) => typeof f === 'string' && /^hm\.(?:com|exe|bat|cmd)$/i.test(path.win32.basename(f))
    );
  const removesLastCmdExeHm = isWin && removableTargets.some((rt) => providesCmdExeHm(rt)) && !providesCmdExeHm(keep);

  if (keep.stale) {
    return `Recommended kept installation (${keep.execPath}) is stale; choose a healthy installation interactively.`;
  }
  if (removedProvidesHm && !keptProvidesHm) {
    return `Refusing unattended removal because kept installation (${keep.execPath}) does not provide the primary 'hm' command.`;
  }
  if (removesLastCmdExeHm) {
    return `Refusing unattended removal because kept installation (${keep.execPath}) has no cmd.exe-compatible 'hm' launcher (.cmd/.exe/.bat); cmd.exe could no longer run hm.`;
  }
  if (!hasExplicitKeep && isAmbiguousRecommendation) {
    return 'Multiple hm installations have equal version and install type; re-run interactively to choose which installation to keep.';
  }
  if (skippedTargets.length > 0) {
    const types = [...new Set(skippedTargets.map((s) => s.installType))].join(', ');
    return `Refusing unattended removal because ${skippedTargets.length} shadowed installation(s) (${types}) cannot be automatically removed safely.`;
  }
  if (removableTargets.length === 0) {
    return 'No shadowed hm installations can be automatically removed safely.';
  }
  return null;
}

/**
 * Plan a safe, deterministic, confirm-gated fix for `hm-shadowed` diagnostics (#362).
 * Never mutates disk. Strictly preserves `config.json`, backups, and user data.
 *
 * @param {any} item
 * @param {any} [opts]
 * @returns {Promise<any>}
 */
export async function planHmShadowedFix(item, opts = {}) {
  const base = {
    kind: 'hm-shadowed',
    key: item?.key || 'hm-shadowed:path',
    title: item?.title || 'Resolve multiple hm installations on PATH',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: item?.path || item?.activeInstall?.execPath || null,
    configPreserved: true,
    dryRun: Boolean(opts.dryRun),
    item,
  };

  const rawInstalls = extractRawHmShadowedInstalls(item);
  if (rawInstalls.length < 2) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      installs: [],
      kept: null,
      removed: [],
      skipped: [],
      unambiguousAutoSafe: false,
      autoYesUnsafeReason: 'Fewer than 2 hm installations detected; refusing to remove the sole installation.',
      reason: 'Fewer than 2 hm installations detected; refusing to remove the sole installation.',
    };
  }

  const doctorMod = await loadLazyMod('doctor', DOCTOR_MOD_URL);
  const platform = opts.platform || item?.platform || item?.hmSafetyContext?.platform || process.platform;
  const isWin = platform === 'win32';
  const currentEntryPath = opts.currentEntryPath !== undefined ? opts.currentEntryPath : process.argv[1];
  const envForSafety = opts.env || {
    ...(item?.hmSafetyContext?.hmConfigDir ? { HM_CONFIG_DIR: item.hmSafetyContext.hmConfigDir } : {}),
    ...(process.env.HM_CONFIG_DIR ? { HM_CONFIG_DIR: process.env.HM_CONFIG_DIR } : {}),
    ...(process.env.LOCALAPPDATA ? { LOCALAPPDATA: process.env.LOCALAPPDATA } : {}),
    ...(process.env.XDG_CONFIG_HOME ? { XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME } : {}),
  };
  const safetyCtx = {
    env: envForSafety,
    platform,
    homeDir: opts.homeDir ?? item?.hmSafetyContext?.homeDir,
    localAppDataDir: opts.localAppDataDir ?? item?.hmSafetyContext?.localAppDataDir,
    xdgConfigHome: opts.xdgConfigHome ?? item?.hmSafetyContext?.xdgConfigHome,
  };
  const deriveBrewFn =
    typeof opts.deriveVerifiedBrewBinary === 'function' ? opts.deriveVerifiedBrewBinary : undefined;

  const installs = buildHmInstallEntries(item, rawInstalls, { platform, isWin, currentEntryPath, safetyCtx, doctorMod, deriveBrewFn });

  // Compute smart recommended keep target:
  // non-stale > highest valid semver > npm/homebrew over legacy release > currently active > PATH order
  const ranked = [...installs].sort((a, b) => {
    const cmp = compareHmKeepPreference(a, b, { includeActiveTiebreak: true });
    return cmp !== 0 ? cmp : a.index - b.index;
  });
  const recommended = ranked[0];
  const runnerUp = ranked[1] || null;
  const isAmbiguousRecommendation =
    Boolean(runnerUp) &&
    compareHmKeepPreference(recommended, runnerUp, { includeActiveTiebreak: false }) === 0;

  // Resolve explicit keep selection if provided
  const hasExplicitKeep =
    opts.keepIndex !== undefined ||
    (typeof opts.keepPath === 'string' && opts.keepPath.trim().length > 0) ||
    (typeof opts.keepType === 'string' && opts.keepType.trim().length > 0);

  const keepSel = resolveHmKeepSelection(installs, ranked, opts, isWin);
  if (keepSel.error) {
    return {
      ...base,
      ok: false,
      status: 'failed',
      installs: installs.map(projectHmInstallSummary),
      recommendedKeepIndex: recommended.index,
      error: keepSel.error,
    };
  }
  const keep = keepSel.keep || recommended;

  // Never allow selecting a stale/broken installation as the kept target (default or explicit).
  if (isKeptInstallBrokenOnDisk(keep)) {
    const staleMsg = `Refusing to keep stale/broken hm installation (${keep.execPath || keep.installDir || 'unknown'}): target entry point does not exist on disk.`;
    return {
      ...base,
      ok: false,
      status: 'failed',
      installs: installs.map(projectHmInstallSummary),
      recommendedKeepIndex: recommended.index,
      kept: projectHmInstallSummary(keep),
      removed: [],
      skipped: [],
      unambiguousAutoSafe: false,
      autoYesUnsafeReason: staleMsg,
      error: staleMsg,
    };
  }

  // Partition other installs into removable vs unremovable (never allowing removal to overlap kept install)
  const { candidates, removableTargets, skippedTargets, warnings } = partitionHmRemovalCandidates(installs, keep, isWin);

  const allManualTargets = skippedTargets.length > 0 ? skippedTargets : candidates;
  const manualGuidance = buildManualGuidanceForHmInstalls(allManualTargets);
  const deletePaths = [];
  let hasStreamingCommands = false;
  for (const rt of removableTargets) {
    for (const act of rt.actions) {
      if (act.kind === 'unlink-files') deletePaths.push(...act.files);
      else if (act.kind === 'rmdir-release-app') deletePaths.push(act.dir);
      else if (act.kind === 'npm-uninstall' || act.kind === 'brew-uninstall') hasStreamingCommands = true;
    }
  }

  // Non-interactive `--yes` safety gate:
  // Only allow unattended removal when the kept install is unambiguous & non-stale, preserves `hm` if any target provides it, and every other install is safely removable.
  const autoYesUnsafeReason = computeHmAutoYesUnsafeReason({ keep, removableTargets, skippedTargets, isWin, hasExplicitKeep, isAmbiguousRecommendation });
  const unambiguousAutoSafe = autoYesUnsafeReason === null;

  const keptSummary = projectHmInstallSummary(keep);
  const removedSummaries = removableTargets.map((rt) => ({
    ...projectHmInstallSummary(rt),
    actions: rt.actions.map((a) => ({
      kind: a.kind,
      label: a.label,
      ...(a.files ? { files: [...a.files] } : {}),
      ...(a.dir ? { dir: a.dir } : {}),
      ...(a.cmd ? { cmd: a.cmd, args: [...(a.args || [])] } : {}),
    })),
  }));
  const skippedSummaries = skippedTargets.map((st) => ({
    ...projectHmInstallSummary(st),
    manualCommands: (st.manualCommands || []).map((c) => ({
      command: c.command ?? null,
      note: c.note ?? null,
    })),
  }));

  if (removableTargets.length === 0) {
    return {
      ...base,
      ok: true,
      status: 'skipped',
      installs: installs.map(projectHmInstallSummary),
      recommendedKeepIndex: recommended.index,
      kept: keptSummary,
      removed: [],
      skipped: skippedSummaries,
      unambiguousAutoSafe: false,
      autoYesUnsafeReason,
      warnings,
      manualGuidance,
      reason: 'No other hm installations can be automatically removed safely; see manual cleanup instructions.',
    };
  }

  const previewLines = [
    `KEEP:      ${formatHmInstallLabel(keep)}${keep.index === recommended.index ? ' (recommended)' : ''}`,
    ...removableTargets.flatMap((rt) => [
      `REMOVE:    ${formatHmInstallLabel(rt)}`,
      ...rt.actions.map((a) => `  - ${a.label}`),
    ]),
    ...skippedTargets.map(
      (st) => `SKIP:      ${formatHmInstallLabel(st)} — ${st.unremovableReason || 'manual cleanup required'}`
    ),
    'Preserved: config.json, backups, and user data will NOT be modified.',
    ...warnings.map((w) => `Warning:   ${w}`),
  ];

  return {
    ...base,
    ok: true,
    status: 'planned',
    deletesFiles: deletePaths.length > 0,
    deletePaths,
    hasStreamingCommands,
    installs: installs.map(projectHmInstallSummary),
    recommendedKeepIndex: recommended.index,
    kept: keptSummary,
    removed: removedSummaries,
    skipped: skippedSummaries,
    removableTargets,
    skippedTargets,
    safetyCtx,
    platform,
    unambiguousAutoSafe,
    autoYesUnsafeReason,
    warnings,
    manualGuidance,
    summary: `Keep ${keep.installType}${keep.version ? ` v${keep.version}` : ''} (${keep.execPath}); remove ${removableTargets.length} shadowed hm install(s) (config.json preserved)`,
    previewLines,
  };
}
