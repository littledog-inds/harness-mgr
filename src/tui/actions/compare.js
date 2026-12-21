// TUI action controller for Cross-Machine Compare modal (#669).
// Backend remote/compare/backup modules are loaded lazily so TUI startup stays fast (#269).

import path from 'node:path';
import { getCacheDir, IS_WIN } from '../../platform.js';
import { createCompareModalState, getVisibleCompareItems } from '../compare-modal.js';

async function discoverCompareTargets(state, services) {
  const { listLocalSessions } = await import('../../remote/protocol.js');
  const targets = [];
  const sessions = listLocalSessions().filter((s) => s.pid !== process.pid);
  for (const s of sessions) {
    targets.push({
      kind: 'remote',
      pid: s.pid,
      sessionFile: s.sessionFile,
      label: `PID ${s.pid} (${s.osFamily || s.platform || 'local'})`,
      detail: s.lanUrls?.[0] || s.httpUrl || s.mode || 'ipc',
    });
  }
  if (IS_WIN && Array.isArray(state.wslInfo?.distros)) {
    for (const d of state.wslInfo.distros) {
      const stopped = d.state && d.state !== 'Running';
      targets.push({
        kind: 'wsl',
        distro: d.name,
        label: `WSL: ${d.name}`,
        detail: stopped ? 'Stopped (start distro first)' : d.state || 'Running',
      });
    }
  }
  if (typeof services.getExtraCompareTargets === 'function') {
    targets.push(...services.getExtraCompareTargets());
  }
  return targets;
}

async function fetchRemoteCompareSnapshot(targetSpec, services, signal) {
  if (targetSpec.kind === 'wsl') {
    const wslCollector =
      services.collectWslInventorySnapshot || (await import('../../remote/compare-wsl.js')).collectWslInventorySnapshot;
    return wslCollector(targetSpec.distro, {
      allowStart: Boolean(targetSpec.allowStart),
      includeContent: true,
      signal,
    });
  }
  if (targetSpec.snapshot) return targetSpec.snapshot;
  const clientMod = await import('../../remote/client.js');
  const resolved = targetSpec.resolvedTarget
    ? targetSpec.resolvedTarget
    : clientMod.resolveRemoteTarget(
        targetSpec.sessionFile
          ? { sessionFile: targetSpec.sessionFile }
          : targetSpec.url
            ? {
                url: targetSpec.url,
                tokenFile: targetSpec.tokenFile || null,
                caFile: targetSpec.caFile || null,
                allowInsecureHttp: Boolean(targetSpec.allowInsecureHttp),
              }
            : { pid: targetSpec.pid || null }
      );
  const callFn = services.callRemote || clientMod.callRemote;
  return callFn(resolved, 'inventory', { includeContent: true, includeDesktop: true }, { timeoutMs: 15_000, signal });
}

function buildApplyConfirmLines(items, targetLabel, hasConfig) {
  const targetList = items.slice(0, 6).map((it) => `  • ${it.displayPath || it.name} (${it.categoryLabel})`);
  if (items.length > 6) targetList.push(`  … and ${items.length - 6} more`);
  return [
    `Apply ${items.length} item(s) from ${targetLabel || 'remote'} to this machine:`,
    ...targetList,
    ...(hasConfig ? ['WARNING: Config files can define hooks or MCP commands that execute when harnesses start.'] : []),
    'A #259 pre-mutation backup (snapshotBeforeMutation) will be created before any local file is written.',
    'Auth files and redacted/placeholder files are never overwritten automatically.',
  ];
}

/**
 * Create TUI actions for opening, refreshing, exporting, and applying cross-machine comparisons.
 *
 * @param {{ state: any, runtime: any, services: any, core: any, actions: any }} ctx
 */
export function createCompareActions({ state, runtime, services, core }) {
  let compareReqId = 0;
  let compareAbortCtrl = null;

  async function loadCompareTarget(targetSpec) {
    if (!targetSpec) return;
    const reqId = ++compareReqId;
    compareAbortCtrl?.abort();
    compareAbortCtrl = new AbortController();
    const { signal } = compareAbortCtrl;
    const cm = state.compareModal || createCompareModalState();
    state.compareModal = cm;
    cm.view = 'list';
    cm.loading = true;
    cm.error = null;
    cm.statusMessage = null;
    cm.statusTone = 'ok';
    cm.activeTarget = targetSpec;
    cm.targetLabel = targetSpec.label || targetSpec.distro || 'Remote';
    cm.isWsl = targetSpec.kind === 'wsl';
    cm.wslDistro = targetSpec.distro || null;
    cm.checkedIds = new Set();
    cm.statusFilter = 'all';
    cm.categoryFilter = 'all';
    core.render();

    try {
      const remoteSnapshot = await fetchRemoteCompareSnapshot(targetSpec, services, signal);
      const localCollector =
        services.collectLocalInventorySnapshot || (await import('../../remote/data-rpc.js')).collectLocalInventorySnapshot;
      const localSnapshot = await localCollector({ bridgeState: state, includeContent: true, includeDesktop: true, signal });
      if (runtime.exited || reqId !== compareReqId || state.compareModal !== cm) return;

      const { compareInventories } = await import('../../remote/compare.js');
      cm.report = compareInventories(localSnapshot, remoteSnapshot, {
        includeDiffs: true,
        targetLabel: cm.targetLabel,
      });
      cm.loading = false;
      cm.selectedIdx = 0;
      cm.scrollOffset = 0;
      cm.diffScroll = 0;
      core.render();
    } catch (err) {
      if (runtime.exited || reqId !== compareReqId || state.compareModal !== cm) return;
      cm.loading = false;
      cm.error = err?.message || 'Failed to compare remote instance.';
      core.render();
    }
  }

  function openCompareModal(opts = {}) {
    if (opts?.report) {
      state.compareModal = createCompareModalState(opts);
      core.render();
      return;
    }
    const cm = createCompareModalState({ targets: [], view: 'picker', loading: true });
    state.compareModal = cm;
    core.render();
    void discoverCompareTargets(state, services)
      .then((targets) => {
        if (runtime.exited || state.compareModal !== cm) return;
        cm.targets = targets;
        cm.loading = false;
        core.render();
        if (targets.length === 1 && opts?.autoSelectSingle !== false) {
          void loadCompareTarget(targets[0]);
        }
      })
      .catch((err) => {
        if (runtime.exited || state.compareModal !== cm) return;
        cm.loading = false;
        cm.error = err?.message || 'Failed to discover compare targets.';
        core.render();
      });
  }

  async function refreshCompareModal() {
    const cm = state.compareModal;
    if (!cm) return;
    if (cm.activeTarget) {
      await loadCompareTarget(cm.activeTarget);
      return;
    }
    openCompareModal({ autoSelectSingle: false });
  }

  async function exportCompareModalManifest() {
    const cm = state.compareModal;
    if (!cm?.report || cm.loading || cm.error) return;
    if (services.authorizeMutation?.('export a Gold Setup compare manifest') === false) return;
    const keys = cm.checkedIds?.size > 0 ? [...cm.checkedIds] : null;
    const stamp = new Date().toISOString().replace(/[:.]/g, '-');
    const outPath = path.join(getCacheDir(), `gold-setup-compare-${stamp}.json`);
    try {
      const exportFn =
        services.exportGoldSetupManifest || (await import('../../remote/compare-bridge.js')).exportGoldSetupManifest;
      const res = await exportFn(outPath, cm.report, { keys });
      if (!res?.ok) {
        cm.statusMessage = null;
        core.setNotice('err', res?.error || 'Gold Setup export was blocked.');
        core.render();
        return;
      }
      cm.statusMessage = `Exported Gold Setup manifest (${res.itemCount} item(s)) to ${res.path}`;
      core.setNotice('ok', cm.statusMessage);
      core.render();
    } catch (err) {
      cm.statusMessage = null;
      core.setNotice('err', `Gold Setup export failed: ${err?.message || err}`);
      core.render();
    }
  }

  function confirmApplyCompareSelection() {
    const cm = state.compareModal;
    if (!cm?.report || cm.loading || cm.error) return;
    if (services.authorizeMutation?.('apply compared setup items') === false) return;
    const visible = getVisibleCompareItems(cm);
    const sel = visible[Math.max(0, Math.min(cm.selectedIdx || 0, visible.length - 1))];
    const checked = cm.checkedIds?.size > 0;
    const keys = checked ? [...cm.checkedIds] : sel ? [sel.id] : [];
    if (keys.length === 0) {
      core.setNotice('warn', 'No items selected to apply.');
      core.render();
      return;
    }
    const keySet = new Set(keys);
    const items = (cm.report.items || []).filter((it) => keySet.has(it.id));
    const hasConfig = items.some((it) => it.category === 'configs');
    if (hasConfig && !checked) {
      core.setNotice('warn', 'Select config files explicitly with [Space] before applying (configs may define hooks/MCP commands).');
      core.render();
      return;
    }

    state.confirm = {
      title: 'Apply Compared Setup Items?',
      lines: buildApplyConfirmLines(items, cm.targetLabel, hasConfig),
      destructive: true,
      selected: 1,
      onConfirm: async () => {
        if (services.authorizeMutation?.('apply compared setup items') === false) return;
        try {
          const applyFn =
            services.applyCompareSelection || (await import('../../remote/compare-bridge.js')).applyCompareSelection;
          const applyOpts = {
            keys,
            dryRun: false,
            ...(typeof services.preMutationBackup === 'function' ? { preMutationBackup: services.preMutationBackup } : {}),
          };
          const res = await applyFn(cm.report, applyOpts);
          if (!res?.ok) {
            const msg = `${res?.error || 'Compare apply failed.'}${res?.backupId ? ` (backup ${res.backupId})` : ''}`;
            cm.statusMessage = msg;
            cm.statusTone = 'err';
            core.setNotice('err', msg);
          } else if (res.applied.length === 0 && res.skipped?.length > 0) {
            const firstSkip = res.skipped[0];
            const msg = `Skipped ${firstSkip.name}: ${firstSkip.reason}`;
            cm.statusMessage = msg;
            cm.statusTone = 'warn';
            core.setNotice('warn', msg);
          } else {
            const msg = `Applied ${res.applied.length} file(s)${res.backupId ? ` (backup ${res.backupId})` : ''}${res.manualPlans.length ? ` · ${res.manualPlans.length} manual step(s)` : ''}`;
            cm.statusMessage = msg;
            cm.statusTone = 'ok';
            core.setNotice('ok', msg);
            if (res.applied.length > 0 && cm.activeTarget) {
              void loadCompareTarget(cm.activeTarget);
              return;
            }
          }
        } catch (err) {
          const msg = `Compare apply error: ${err?.message || err}`;
          cm.statusMessage = msg;
          cm.statusTone = 'err';
          core.setNotice('err', msg);
        }
        core.render();
      },
    };
    core.render();
  }

  return {
    openCompareModal,
    loadCompareTarget,
    refreshCompareModal,
    exportCompareModalManifest,
    confirmApplyCompareSelection,
  };
}
