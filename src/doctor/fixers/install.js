// Doctor fixers: toolchain install and Node.js upgrade fixers.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import { applyNodeUpgradeFix } from '../../doctor-fix-node.js';
import {
  buildToolchainGuidance,
  resolveAvailableToolchainInstall,
} from '../../doctor-fix-toolchain.js';
import {
  buildOptionalToolchainSkipPlan,
  isOptionalUnrequiredToolchainItem,
} from '../toolchains.js';
import {
  FIX_TIERS,
  NET_MOD_URL,
  REGISTRY_MOD_URL,
  UPDATER_MOD_URL,
  UTILITIES_MOD_URL,
  loadLazyMod,
} from './shared.js';

// ═════════════════════════════════════════════════════════════════════════════
// Tier 2 Fixer 4: lsp-broken & toolchain (catalog install command preview + exec)
// ═════════════════════════════════════════════════════════════════════════════

function matchLspCatalogEntryExact(entries, lsp, discoverQuery) {
  const exactIds = [lsp.id, lsp.command, discoverQuery]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase());
  const exactNames = [lsp.name]
    .filter((x) => typeof x === 'string' && x.trim())
    .map((x) => x.trim().toLowerCase());

  // Pass 1: exact match on id, checkCmd, or npmPkg across the whole catalog
  const pass1 = entries.filter((e) => {
    const keys = [e.id, e.checkCmd, e.npmPkg].filter((x) => typeof x === 'string').map((x) => x.trim().toLowerCase());
    return exactIds.some((n) => keys.includes(n));
  });
  if (pass1.length === 1) return pass1[0];
  if (pass1.length > 1) return null; // Ambiguous

  // Pass 2: exact match on command base name (e.g. `pyright-langserver` -> `pyright` when `checkCmd` starts with `pyright-langserver` or equals it)
  const strippedCmds = exactIds.map((c) => c.replace(/-langserver$|-language-server$|-lsp$/, ''));
  const pass2 = entries.filter((e) => {
    const keys = [e.id?.replace(/^lsp-/, ''), e.checkCmd, e.npmPkg]
      .filter((x) => typeof x === 'string')
      .map((x) => x.trim().toLowerCase());
    return strippedCmds.some((s) => s && keys.includes(s));
  });
  if (pass2.length === 1) return pass2[0];
  if (pass2.length > 1) return null;

  // Pass 3: exact normalized name match
  const pass3 = entries.filter((e) => typeof e.name === 'string' && exactNames.includes(e.name.trim().toLowerCase()));
  return pass3.length === 1 ? pass3[0] : null;
}

export async function resolveCatalogInstallForItem(item, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const regMod = await loadLazyMod('registry', REGISTRY_MOD_URL);
  const registry = opts.registry || regMod.getActiveRegistry({ readOnly: true });
  const { resolveStandaloneUtilityInstallAction, resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);

  if (item?.kind === 'lsp-broken') {
    const lsp = item.lsp || {};
    const entries = Array.isArray(registry?.lsps) ? registry.lsps : [];
    const matched = matchLspCatalogEntryExact(entries, lsp, item.discoverQuery);
    if (matched) {
      const act = resolveStandaloneUtilityInstallAction(matched, { platform });
      return {
        entry: matched,
        installAction: act,
        discoverFilter: 'lsp',
        discoverQuery: matched.checkCmd || matched.name || item.discoverQuery || '',
      };
    }
    return {
      entry: null,
      installAction: null,
      discoverFilter: 'lsp',
      discoverQuery: item.discoverQuery || lsp.command || lsp.name || '',
    };
  }

  if (item?.kind === 'toolchain') {
    const toolName = String(item?.toolchain?.name || '').trim().toLowerCase();
    return resolveAvailableToolchainInstall(toolName, {
      ...opts,
      platform,
      registry,
      validateAction: regMod.validateInstallAction,
      verifyOutsideCheckout: resolveStandaloneInstallerCommand,
    });
  }

  return { entry: null, installAction: null, discoverFilter: 'all', discoverQuery: '' };
}

export async function planInstallFix(item, opts = {}) {
  if (isOptionalUnrequiredToolchainItem(item)) return buildOptionalToolchainSkipPlan(item);
  const resolved = await resolveCatalogInstallForItem(item, opts);
  const isToolchain = item?.kind === 'toolchain';
  const base = {
    kind: item?.kind || 'toolchain',
    key: item?.key || `${item?.kind}:${resolved.discoverQuery}`,
    title: item?.title || 'Install missing component',
    fixTier: FIX_TIERS.CONFIRM_WITH_DIFF,
    targetPath: null,
    discoverFilter: resolved.discoverFilter,
    discoverQuery: resolved.discoverQuery,
    installAction: resolved.installAction,
    item,
  };

  if (!resolved.installAction?.cmd) {
    return {
      ...base,
      ...(isToolchain ? { fixTier: FIX_TIERS.MANUAL_GUIDED, remediationSteps: buildToolchainGuidance(item) } : {}),
      ok: true,
      status: 'skipped',
      reason: `No available automated installer found for ${resolved.discoverQuery || item?.title} on this host (open Discover or install manually)`,
    };
  }

  const label = resolved.installAction.label || [resolved.installAction.cmd, ...(resolved.installAction.args || [])].join(' ');
  return {
    ...base,
    ok: true,
    status: 'planned',
    summary: `Install via \`${label}\``,
    previewLines: [
      `Target:  ${item?.title || resolved.discoverQuery}`,
      `Command: ${label}`,
      'Note:    Executes directly with shell: false after confirmation',
    ],
  };
}

/**
 * Run one installer step (`{ cmd, args, label }`) with shell: false: through `opts.runCommand` when
 * injected, else resolved outside the current checkout and streamed.
 * @returns {Promise<{ ok: boolean, cancelled?: boolean, error?: string }>}
 */
export async function runInstallerStep(act, opts = {}) {
  const cancelled = { ok: false, error: 'Installer approval expired.' };
  if (opts.cancelIfChanged?.()) return cancelled;
  const args = Array.isArray(act.args) ? act.args : [];
  const enforceWslGuard = process.env.HM_WSL_BRIDGED === '1' || Boolean(opts.enforceWslPackageGuard);
  if (typeof opts.runCommand === 'function') {
    if (enforceWslGuard) {
      const { enforceBridgedWslInstallGuard } = await import('../../cli/wsl-bridge.js');
      const guardRes = await enforceBridgedWslInstallGuard(
        { cmd: act.cmd, args, label: act.label, cwd: act.cwd },
        opts.onLine || (() => {}),
        { env: opts.env, cwd: opts.cwd || act.cwd, signal: opts.signal, execCapture: opts.execCapture }
      );
      if (guardRes) return guardRes.cancelled ? { ok: false, cancelled: true } : { ok: false, error: guardRes.error || 'Blocked Windows-backed WSL package destination' };
      if (opts.cancelIfChanged?.()) return cancelled;
    }
    const res = await opts.runCommand(act.cmd, args, { signal: opts.signal, onLine: opts.onLine });
    return res?.ok ? { ok: true } : { ok: false, error: res?.error || `Installer exited with code ${res?.code ?? 1}` };
  }
  const { resolveStandaloneInstallerCommand } = await loadLazyMod('utilities', UTILITIES_MOD_URL);
  const { runStreamingCommand } = await loadLazyMod('updater', UPDATER_MOD_URL);
  const resolvedCmd = resolveStandaloneInstallerCommand(act.cmd, {
    platform: opts.platform,
    env: opts.env,
    homeDir: opts.homeDir,
    cwd: opts.cwd,
    processCwd: process.cwd(),
  });
  if (!resolvedCmd.ok || !resolvedCmd.path) {
    return { ok: false, error: resolvedCmd.error || `Installer "${act.cmd}" not found on PATH` };
  }
  if (enforceWslGuard) {
    const { enforceBridgedWslInstallGuard } = await import('../../cli/wsl-bridge.js');
    const guardRes = await enforceBridgedWslInstallGuard(
      { cmd: resolvedCmd.path, args, label: act.label, cwd: resolvedCmd.cwd || act.cwd },
      opts.onLine || (() => {}),
      { env: resolvedCmd.env || opts.env, cwd: resolvedCmd.cwd || opts.cwd || act.cwd, signal: opts.signal, execCapture: opts.execCapture }
    );
    if (guardRes) return guardRes.cancelled ? { ok: false, cancelled: true } : { ok: false, error: guardRes.error || 'Blocked Windows-backed WSL package destination' };
  }
  if (opts.cancelIfChanged?.()) return cancelled;
  const res = await runStreamingCommand(resolvedCmd.path, args, {
    onLine: opts.onLine || (() => {}),
    signal: opts.signal,
    cwd: resolvedCmd.cwd || undefined,
    env: resolvedCmd.env || undefined,
  });
  return res?.ok ? { ok: true } : { ok: false, error: res?.error || `Installer exited with code ${res?.code ?? 1}` };
}

/**
 * @feature subprocess
 * @boundary Runs the planned install or repair commands through the injected command runner.
 */
export async function applyInstallFix(plan, opts = {}) {
  const act = plan.installAction;
  if (!act?.cmd) {
    return { ...plan, ok: true, status: 'skipped', message: plan.reason || 'No automated installer available' };
  }
  const { isOfflineMode } = await loadLazyMod('net', NET_MOD_URL);
  if (isOfflineMode({ env: opts.env || process.env, offline: opts.offline })) {
    return {
      ...plan,
      ok: false,
      offline: true,
      status: 'failed',
      error: 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); package-manager install fixes are disabled.',
    };
  }
  const res = await runInstallerStep(act, opts);
  if (!res.ok) return { ...plan, ok: false, status: 'failed', error: res.error };
  return { ...plan, ok: true, status: 'applied', message: `Installed via \`${act.label || act.cmd}\`` };
}

/** Tier 2 Fixer 4c: manager-aware Node.js upgrade (#595, logic in doctor-fix-node.js). */
export async function applyNodeUpgradeDoctorFix(plan, opts = {}) {
  const { detectWindowsNodeSelfLock } = await import('../../node-win-handoff.js');
  const selfLock = detectWindowsNodeSelfLock(
    {
      managerId: plan?.managerId,
      activePath: plan?.item?.nodeRuntime?.execPath,
      upgradeSteps: plan?.upgradeSteps,
      wingetPackageId: plan?.item?.nodeRuntime?.manager?.packageName,
    },
    { platform: opts.platform, execPath: opts.execPath, realpathSync: opts.realpathSync, env: opts.env }
  );
  if (selfLock.selfLocked) {
    return {
      ...plan,
      ok: false,
      status: 'failed',
      selfLocked: true,
      handoffRequired: selfLock.canHandoff,
      error:
        'Cannot run Windows in-place Node.js MSI/WinGet upgrade inline while hm runs from the same install directory. ' +
        'Run `hm update-node` for a detached PowerShell handoff, or switch to fnm, Volta, or mise.',
    };
  }
  const { isOfflineMode } = await loadLazyMod('net', NET_MOD_URL);
  return applyNodeUpgradeFix(plan, {
    offline: isOfflineMode({ env: opts.env || process.env, offline: opts.offline }),
    runStep: (step) => runInstallerStep(step, opts),
  });
}
