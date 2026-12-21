import fs from 'node:fs';
import { classifyNodeManager, detectNodeRuntimeSync, hasCoexistingSecondaryNode, hostProbesAllowed, isProgramFilesNode, resolveNodeRuntime } from './node-runtime.js';
import { applyNodeUpgradeFix, validateNodeUpgradeSteps } from './doctor-fix-node.js';
import { buildWindowsNodeHandoffPlan, detectWindowsNodeSelfLock, spawnWindowsNodeHandoff } from './node-win-handoff.js';
import { checkedTarballLocation, NodeTarballError, tarballGuidance } from './node-tarball-layout.js';
import { resolveWingetOwnerId } from './winget-owner.js';
import { isOfflineMode } from './net.js';
import { compareSemver } from './versions.js';

const MANAGER_ID_TO_SOURCE = Object.freeze({
  winget: 'winget',
  scoop: 'scoop',
  choco: 'choco',
  brew: 'brew',
  port: 'port',
  snap: 'snap',
  nix: 'nix',
  apt: 'apt',
  dnf: 'dnf',
  yum: 'yum',
  zypper: 'zypper',
  rpm: 'rpm',
  pacman: 'pacman',
  apk: 'apk',
  system: 'system',
  tarball: 'standalone tarball',
  official: 'official installer',
  bundled: 'app bundled',
  hermes: 'bundled (Hermes)',
  volta: 'volta',
  fnm: 'fnm',
  nvm: 'nvm',
  'nvm-windows': 'nvm-windows',
  mise: 'mise',
  asdf: 'asdf',
});
const MANAGER_SOURCE_SET = new Set(Object.values(MANAGER_ID_TO_SOURCE));
const REFRESH_RESETTABLE_SOURCES = new Set([
  'winget', 'official installer', 'volta', 'fnm', 'nvm', 'nvm-windows', 'mise', 'asdf', 'scoop', 'choco', 'standalone tarball',
]);
const lastRuntimeState = new WeakMap();

function resolveTrackedTarget(execPath, opts = {}) {
  if (typeof execPath !== 'string' || !execPath.trim()) return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const realpathFn =
    opts.realpathSync === undefined
      ? platform === process.platform
        ? platform === 'win32' && fs.realpathSync?.native
          ? fs.realpathSync.native
          : fs.realpathSync
        : null
      : opts.realpathSync;
  if (typeof realpathFn !== 'function') return null;
  try {
    const resolved = realpathFn(execPath);
    return typeof resolved === 'string' && resolved ? resolved : '';
  } catch {
    return '';
  }
}
const ALLOWED_NODE_WINGET_IDS = new Set(['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
const NODE_VERSION_MANAGER_IDS = new Set(['nvm-windows', 'volta', 'fnm', 'nvm', 'mise', 'asdf']);

/**
 * Classify recognized Node.js version manager shims/installs (`mise`, `volta`, `fnm`, `nvm`,
 * `nvm-windows`, `asdf`) without triggering OS package or WinGet probes.
 */
export function classifyNodeVersionManagerSource(activePath, opts = {}) {
  const nodeMgr = classifyNodeManager(activePath, {
    ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
    env: opts.env,
    homedir: opts.homeDir,
    ...(typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim() ? { localAppDataDir: opts.localAppDataDir } : {}),
    ...(opts.realpathSync !== undefined ? { realpathSync: opts.realpathSync } : {}),
    existsSync: () => false,
    osPkgResolver: null,
  });
  return NODE_VERSION_MANAGER_IDS.has(nodeMgr.id) ? nodeManagerToUtilitySource(nodeMgr) : null;
}

/**
 * Resolve the exact WinGet package ID to uninstall for `util-node` (`OpenJS.NodeJS.LTS` or `OpenJS.NodeJS`),
 * or `null` when the installed channel cannot be confirmed (never uninstall the wrong channel).
 *
 * @param {any} item
 * @param {{ activePath?: string, wingetPackageId?: string | null, env?: Record<string, string | undefined>, homeDir?: string | null, realpathSync?: any }} [opts]
 * @returns {string | null}
 */
export function resolveNodeWingetUninstallId(item, opts = {}) {
  const rawExplicit = opts.wingetPackageId || item?.wingetPackageId || null;
  const explicit = typeof rawExplicit === 'string' && ALLOWED_NODE_WINGET_IDS.has(rawExplicit) ? rawExplicit : null;
  const activePath =
    (typeof opts.activePath === 'string' && opts.activePath.trim()) ||
    (typeof item?.activePath === 'string' && item.activePath.trim()) ||
    null;
  if (!activePath) return null;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const mgr = classifyNodeManager(activePath, {
    platform: 'win32',
    env,
    ...(typeof opts.homeDir === 'string' && opts.homeDir.trim() ? { homedir: opts.homeDir } : {}),
    ...(opts.realpathSync !== undefined ? { realpathSync: opts.realpathSync } : {}),
    existsSync: () => false,
  });
  if (mgr.id === 'winget') {
    const pathId = mgr.packageName && ALLOWED_NODE_WINGET_IDS.has(mgr.packageName) ? mgr.packageName : null;
    if (!pathId) return null;
    if (explicit && explicit !== pathId) return null;
    return pathId;
  }
  return null;
}

/**
 * Map a classified Node.js manager to a utility `source` string, or `null` when unknown.
 *
 * @param {string | { id?: string } | null | undefined} manager
 * @returns {string | null}
 */
export function nodeManagerToUtilitySource(manager) {
  const id = typeof manager === 'string' ? manager : manager?.id;
  return typeof id === 'string' && Object.hasOwn(MANAGER_ID_TO_SOURCE, id) ? MANAGER_ID_TO_SOURCE[id] : null;
}

/**
 * Classify a non-bundled `node` binary's owner source (`winget`, `official installer`, `nvm-windows`,
 * `volta`, `fnm`, `mise`, `asdf`, `nvm`, `scoop`, `choco`, etc.) before falling back to generic `PATH`.
 *
 * @param {string} activePath
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   localAppDataDir?: string | null,
 *   realpathSync?: ((p: string) => string) | null,
 *   existsSync?: (p: string) => boolean,
 *   readdirSync?: (p: string) => string[],
 *   osPkgResolver?: any,
 *   wingetOwnerResolver?: any,
 *   wingetIds?: string[],
 *   onWingetPackageId?: (id: string) => void,
 * }} [opts]
 * @returns {string | null}
 */
export function classifyNodeUtilitySource(activePath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : process.platform === 'win32';
  const nodeMgr = classifyNodeManager(activePath, {
    ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
    env: opts.env,
    homedir: opts.homeDir,
    ...(typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim() ? { localAppDataDir: opts.localAppDataDir } : {}),
    ...(opts.realpathSync !== undefined ? { realpathSync: opts.realpathSync } : {}),
    ...(typeof opts.existsSync === 'function' ? { existsSync: opts.existsSync } : {}),
    ...(typeof opts.readdirSync === 'function' ? { readdirSync: opts.readdirSync } : {}),
    osPkgResolver: opts.osPkgResolver,
  });
  if (nodeMgr.id !== 'unknown' && nodeMgr.id !== 'official') {
    if (nodeMgr.id === 'winget' && nodeMgr.packageName && typeof opts.onWingetPackageId === 'function') {
      opts.onWingetPackageId(nodeMgr.packageName);
    }
    return nodeManagerToUtilitySource(nodeMgr);
  }
  if (nodeMgr.id === 'official') {
    const existsFn = typeof opts.existsSync === 'function' ? opts.existsSync : isWin && process.platform === 'win32' ? undefined : () => false;
    const readdirFn = typeof opts.readdirSync === 'function' ? opts.readdirSync : isWin && process.platform === 'win32' ? undefined : () => [];
    const targetPath = resolveTrackedTarget(activePath, opts) || activePath;
    if (
      isWin &&
      Array.isArray(opts.wingetIds) &&
      opts.wingetIds.length > 0 &&
      isProgramFilesNode(targetPath, opts.env, { platform: isWin ? 'win32' : opts.platform, realpathSync: opts.realpathSync }) &&
      !hasCoexistingSecondaryNode(opts.env, existsFn, {
        homeDir: opts.homeDir,
        localAppDataDir: opts.localAppDataDir,
        readdirSync: readdirFn,
      })
    ) {
      const ownerId = resolveWingetOwnerId(opts.wingetOwnerResolver, opts.wingetIds, targetPath);
      if (ownerId) {
        if (typeof opts.onWingetPackageId === 'function') opts.onWingetPackageId(ownerId);
        return 'winget';
      }
    }
    return 'official installer';
  }
  return null;
}

function runtimeOptions(row, opts, { reuseWingetId = true } = {}) {
  const prev = lastRuntimeState.get(row) ?? null;
  const currentTarget = resolveTrackedTarget(row.activePath, opts);
  const effectiveTarget = currentTarget || row.activePath;
  const pfOpts = { ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}), ...(opts.realpathSync !== undefined ? { realpathSync: opts.realpathSync } : {}) };
  const targetUnchanged = currentTarget === null || !prev?.resolvedTarget || prev.resolvedTarget === currentTarget;
  const sameWingetInstall =
    reuseWingetId &&
    (!prev ||
      (prev.execPath === row.activePath &&
        targetUnchanged &&
        (prev.wingetPath === row.activePath || isProgramFilesNode(effectiveTarget, opts.env, pfOpts))));
  const wingetPackageId = opts.wingetPackageId ?? (sameWingetInstall ? row.wingetPackageId : null) ?? undefined;
  return {
    ...opts, execPath: row.activePath, nodeVersion: row.version || '',
    homedir: opts.homeDir || opts.env?.HOME || opts.env?.USERPROFILE,
    ...(wingetPackageId ? { wingetPackageId } : {}),
  };
}

export function nodeUtilityAction(rt, opts = {}) {
  const { manager, upgrade, lts } = rt;
  const compared = compareSemver(rt.version, lts.activeVersion);
  if (compared !== null && compared >= 0) return null;
  if (manager.id === 'tarball') {
    if (compared !== -1) return null;
    let location;
    try { location = checkedTarballLocation(rt.execPath, opts.homeDir); } catch { return null; }
    return {
      cmd: 'hm', args: ['update', 'util-node'], label: `Install verified Node.js v${lts.activeVersion} tarball`,
      note: tarballGuidance(lts.activeVersion, location),
    };
  }
  if (!upgrade.auto || !validateNodeUpgradeSteps(manager.id, upgrade.steps).ok) return null;
  return { ...upgrade.steps[0], label: upgrade.commands.join(' && '), upgradeSteps: upgrade.steps, managerId: manager.id };
}

export function buildNodeUtilityAction(row, opts) {
  if (!opts.activePath) return null;
  const samePath = Boolean(row.activePath && row.activePath === opts.activePath);
  const targetRow = samePath ? row : { ...row, activePath: opts.activePath };
  const rtOpts = runtimeOptions(targetRow, opts, { reuseWingetId: samePath });
  return nodeUtilityAction(detectNodeRuntimeSync(rtOpts), opts);
}

function attachReport(row, rt, opts, { isRefresh = false } = {}) {
  row.nodeRuntime = {
    managerId: rt.manager.id, managerLabel: rt.manager.label, status: rt.status, eolDate: rt.eol.date,
    activeLts: rt.lts.activeVersion, upgradeCommands: rt.upgrade.commands, upgradeNotes: rt.upgrade.notes,
  };
  if (rt.manager.id === 'winget' && rt.manager.packageName) {
    row.wingetPackageId = rt.manager.packageName;
  } else if (Object.hasOwn(row, 'wingetPackageId')) {
    delete row.wingetPackageId;
  }
  const prev = lastRuntimeState.get(row) ?? null;
  const currentTarget = resolveTrackedTarget(rt.execPath, opts);
  const effectiveTarget = currentTarget || rt.execPath;
  const pathChanged = Boolean(
    prev &&
      ((prev.execPath && rt.execPath && prev.execPath !== rt.execPath) ||
        (prev.resolvedTarget && currentTarget !== null && prev.resolvedTarget !== currentTarget))
  );
  const pfOpts = { ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}), ...(opts.realpathSync !== undefined ? { realpathSync: opts.realpathSync } : {}) };
  const wingetPath =
    rt.manager.id === 'winget' && rt.manager.packageName && isProgramFilesNode(effectiveTarget, opts.env, pfOpts)
      ? rt.execPath
      : null;
  const existingSource = typeof row.source === 'string' ? row.source : '';
  const preserveSource =
    !pathChanged && ((existingSource.startsWith('bundled (') && prev?.runtimeSource !== existingSource) || existingSource === 'npm');
  const derivedSource = nodeManagerToUtilitySource(rt.manager);
  let assignedFromRuntime = null;
  if (!preserveSource) {
    if (derivedSource) {
      row.source = derivedSource;
      assignedFromRuntime = derivedSource;
    } else if (
      (pathChanged && MANAGER_SOURCE_SET.has(existingSource)) ||
      (prev?.runtimeSource && existingSource === prev.runtimeSource) ||
      (isRefresh && !prev && REFRESH_RESETTABLE_SOURCES.has(existingSource))
    ) {
      row.source = row.inPath === false ? 'user-bin' : 'PATH';
    }
  }
  lastRuntimeState.set(row, {
    execPath: rt.execPath || null,
    resolvedTarget: currentTarget !== null ? currentTarget : pathChanged ? null : (prev?.resolvedTarget ?? null),
    wingetPath,
    runtimeSource: assignedFromRuntime,
  });
  row.latestVersion = rt.lts.activeVersion;
  row.outdated = compareSemver(row.version, row.latestVersion) === -1;
  row.updateAction = nodeUtilityAction(rt, opts);
  row.updateGuidance = row.updateAction ? null : rt.upgrade.commands.join('\n') || rt.upgrade.notes.join(' ');
  row.updateWithheldReason = row.updateAction ? null : [...rt.upgrade.commands, ...rt.upgrade.notes].join(' ');
  const compared = compareSemver(row.version, row.latestVersion);
  if (compared !== null && compared >= 0) {
    row.updateGuidance = null;
    row.updateWithheldReason = 'Node.js is already at or above the Active LTS version.';
  }
}

export function finishNodeUtilityProbe(rows, opts) {
  const row = rows.find((item) => item.nodeRuntime);
  if (row && (row.version || row.wingetPackageId)) {
    attachCachedNodeUtility(row, { ...opts, osPkgResolver: knownOwner(row) });
  }
}

function knownOwner(row) {
  return row.osPackageManager ? { resolve: () => ({ manager: row.osPackageManager, packageName: row.osPackageName }) } : null;
}

export function attachCachedNodeUtility(row, opts) {
  attachReport(row, detectNodeRuntimeSync(runtimeOptions(row, opts)), opts);
}

export async function refreshNodeUtility(row, opts) {
  const offline = opts.cacheOnly || isOfflineMode(opts) ? true : opts.offline;
  // Online refreshes always re-probe WinGet so channel swaps at the same MSI path are never missed.
  const reuseWingetId = Boolean(offline);
  const rt = await resolveNodeRuntime({
    ...runtimeOptions(row, opts, { reuseWingetId }),
    offline,
    osPkgResolver: knownOwner(row),
  });
  attachReport(row, rt, opts, { isRefresh: true });
}

export async function runNodeUtilityUpdate(row, onLine, opts) {
  const cancelled = { ok: false, cancelled: true, code: 130, error: 'Node.js update approval expired.' };
  if (opts.cancelIfChanged?.()) return cancelled;
  const fail = (error) => { onLine(error, true); return { ok: false, code: 1, error }; };
  if (!hostProbesAllowed() || !hostProbesAllowed(opts.env)) return fail('Host Node.js updates are disabled in this session.');
  if (!row.updateAction) {
    const compared = compareSemver(row.version, row.latestVersion);
    if (compared !== null && compared >= 0) {
      onLine('Node.js is already at or above the Active LTS version.', false);
      return { ok: true, code: 0 };
    }
    return fail(row.updateWithheldReason || 'No automated Node.js update is available.');
  }
  const rt = row.nodeRuntime;
  if (rt?.managerId === 'tarball') {
    try {
      const { updateNodeTarball } = await import('./node-tarball-update.js');
      if (opts.cancelIfChanged?.()) return cancelled;
      await updateNodeTarball(row.activePath, rt.activeLts, opts);
      onLine(`Installed Node.js v${rt.activeLts}. The previous release remains available.`, false);
      return { ok: true, code: 0 };
    } catch (err) {
      if (err?.code === 'APPROVAL_EXPIRED') return cancelled;
      // Native fs errors may contain home paths. Only expose our own diagnostic text.
      return fail(err instanceof NodeTarballError ? err.message : 'Could not update standalone Node.js. Check network access, directory permissions and existing links.');
    }
  }
  const selfLock = detectWindowsNodeSelfLock(row, {
    platform: opts.platform,
    execPath: opts.execPath,
    realpathSync: opts.realpathSync,
    env: opts.env,
  });
  if (selfLock.selfLocked) {
    if (opts.allowDetachedHandoff && selfLock.canHandoff) {
      const plan = buildWindowsNodeHandoffPlan(row, opts);
      if (opts.cancelIfChanged?.()) return cancelled;
      const handoffRes = await spawnWindowsNodeHandoff(plan, opts);
      if (!handoffRes.ok) return fail(handoffRes.error || 'Failed to launch detached Windows Node.js upgrade.');
      if (handoffRes.dryRun) {
        return { ok: true, code: 0, handedOff: false, dryRun: true, handoffPlan: plan };
      }
      onLine(
        `Handed off Node.js upgrade to detached PowerShell (${plan.upgradeStep.label}). Exiting hm so Windows can release node.exe...`,
        false
      );
      return { ok: true, code: 0, handedOff: true, pid: handoffRes.pid ?? null, handoffPlan: plan };
    }
    const msg =
      `Cannot upgrade Windows Node.js inline while hm runs from ${selfLock.targetInstallDirDisplay || 'the same install directory'} ` +
      '(Windows MSI locks running node.exe). Run `hm update-node` for a detached PowerShell handoff, or switch to fnm, Volta, or mise.';
    onLine(msg, true);
    return { ok: false, code: 1, selfLocked: true, handoffRequired: selfLock.canHandoff, error: msg };
  }
  const { runInstallerStep } = await import('./doctor-fixers.js');
  let expired = false;
  const cancelIfChanged = () => (expired ||= Boolean(opts.cancelIfChanged?.()));
  const result = await applyNodeUpgradeFix({ managerId: rt?.managerId, upgradeSteps: row.updateAction.upgradeSteps }, {
    runStep: (step) => runInstallerStep(step, { ...opts, onLine, cancelIfChanged }),
  });
  if (expired) return cancelled;
  if (!result.ok) return fail(result.error);
  onLine(result.message, false);
  return { ok: true, code: 0 };
}
