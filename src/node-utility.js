import { detectNodeRuntimeSync, hostProbesAllowed, resolveNodeRuntime } from './node-runtime.js';
import { applyNodeUpgradeFix, validateNodeUpgradeSteps } from './doctor-fix-node.js';
import { checkedTarballLocation, NodeTarballError, tarballGuidance } from './node-tarball-layout.js';
import { isOfflineMode } from './net.js';
import { compareSemver } from './versions.js';

function runtimeOptions(row, opts) {
  return {
    ...opts, execPath: row.activePath, nodeVersion: row.version || '',
    homedir: opts.homeDir || opts.env?.HOME || opts.env?.USERPROFILE,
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
  return nodeUtilityAction(detectNodeRuntimeSync(runtimeOptions({ ...row, activePath: opts.activePath }, opts)), opts);
}

function attachReport(row, rt, opts) {
  row.nodeRuntime = {
    managerId: rt.manager.id, managerLabel: rt.manager.label, status: rt.status, eolDate: rt.eol.date,
    activeLts: rt.lts.activeVersion, upgradeCommands: rt.upgrade.commands,
  };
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
  if (row?.version) attachCachedNodeUtility(row, { ...opts, osPkgResolver: knownOwner(row) });
}

function knownOwner(row) {
  return row.osPackageManager ? { resolve: () => ({ manager: row.osPackageManager, packageName: row.osPackageName }) } : null;
}

export function attachCachedNodeUtility(row, opts) {
  attachReport(row, detectNodeRuntimeSync(runtimeOptions(row, opts)), opts);
}

export async function refreshNodeUtility(row, opts) {
  const rt = await resolveNodeRuntime({
    ...runtimeOptions(row, opts),
    offline: opts.cacheOnly || isOfflineMode(opts) ? true : opts.offline,
    osPkgResolver: knownOwner(row),
  });
  attachReport(row, rt, opts);
}

export async function runNodeUtilityUpdate(row, onLine, opts) {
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
      await updateNodeTarball(row.activePath, rt.activeLts, opts);
      onLine(`Installed Node.js v${rt.activeLts}. The previous release remains available.`, false);
      return { ok: true, code: 0 };
    } catch (err) {
      // Native fs errors may contain home paths. Only expose our own diagnostic text.
      return fail(err instanceof NodeTarballError ? err.message : 'Could not update standalone Node.js. Check network access, directory permissions and existing links.');
    }
  }
  const { runInstallerStep } = await import('./doctor-fixers.js');
  const result = await applyNodeUpgradeFix({ managerId: rt?.managerId, upgradeSteps: row.updateAction.upgradeSteps }, {
    runStep: (step) => runInstallerStep(step, { ...opts, onLine }),
  });
  if (!result.ok) return fail(result.error);
  onLine(result.message, false);
  return { ok: true, code: 0 };
}
