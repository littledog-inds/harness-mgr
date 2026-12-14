// TUI keypress controller: installed-tab

import { buildScopedUpdateAllConfirm } from '../state.js';
import { getSelectedBatchItems, getScopedUpdateTargets, toggleBatchSelectVisibleOutdated } from '../lists.js';
import { resolveInstalledOwnedUpdate, runOwnedTargetUpdate } from '../owned-update.js';
import { formatAlreadyUpToDateNotice, isItemAlreadyUpToDate } from '../update-gating.js';

/**
 * Status-bar text for `u` on an Installed item that has no runnable update command (#441).
 * @param {Record<string, any>} item
 * @returns {string}
 */
export function describeUpdateUnavailable(item) {
  const pick = (v) => (typeof v === 'string' && v.trim() ? v.trim() : '');
  const withheld = pick(item?.updateWithheldReason);
  const guidance = pick(item?.updateGuidance);
  const bundled = pick(item?.bundledByHarnessName) || pick(item?.bundledByHarnessId);
  // Harnesses carry manual guidance in `updateAction.label` / `.note` with `cmd: null`.
  const manual = [pick(item?.updateAction?.label), pick(item?.updateAction?.note)]
    .filter(Boolean)
    .map((s) => (/[.!?]$/.test(s) ? s : `${s}.`))
    .join(' ');
  const reason =
    withheld ||
    (guidance
      ? `Update with \`${guidance}\`.`
      : bundled
        ? `Bundled with ${bundled} — update ${bundled} or install a standalone copy.`
        : manual || `No automatic update command (${pick(item?.source) || 'managed externally'}).`);
  return `${item?.name || 'This item'}: ${reason} Press [Enter] for actions.`;
}

async function handleInstalledUpdateKey(ctx, item) {
  const { state, services, core, actions } = ctx;
  const { updateHostHarness, repairHostHarness } = services;
  const { setNotice, render, runInModal } = core;
  const batchTargets = getSelectedBatchItems(state, 'installed');
  if (batchTargets.length > 0) {
    actions.confirmBatchUpdateInstalled(batchTargets);
    return true;
  }
  if (!item) return true;
  if (item.itemKind === 'app' || item.itemKind === 'lsp') {
    if (isItemAlreadyUpToDate(item, state)) {
      const msg = formatAlreadyUpToDateNotice(item);
      if (typeof setNotice === 'function') setNotice('info', msg);
      state.statusMessage = msg;
      render();
      return true;
    }
    const owned = resolveInstalledOwnedUpdate(item, services);
    if (owned) {
      await runInModal(
        `Updating ${item.name}`,
        (onLine, signal) => runOwnedTargetUpdate(services, owned.target, onLine, signal),
        owned.modalOpts
      );
      return true;
    }
    state.statusMessage =
      item.itemKind === 'app'
        ? `${item.name} updates via its desktop app or Store — press [l] to launch`
        : `${item.name} (LSP) is managed via Ecosystem or Discover — press [Enter] for actions`;
    render();
    return true;
  }
  if (item.itemKind === 'mcp' || item.itemKind === 'skill') {
    state.statusMessage = `${item.name} (${item.itemKind.toUpperCase()}) is managed via Ecosystem or Discover — press [Enter] for actions`;
    render();
    return true;
  }
  if (item.health === 'needs-repair') {
    await runInModal(
      `Repairing ${item.name}`,
      (onLine, signal) => repairHostHarness(item, onLine, { runDoctorAfter: true, signal }),
      {
        actionLabel: `Repairing ${item.name}`,
        commandLabel: item.repairAction?.label || null,
        beforeVersion: item.installedVersion || item.version || null,
        versionTarget: { kind: item.itemKind === 'utility' ? 'utility' : 'harness', id: item.id, name: item.name },
      }
    );
    return true;
  }
  if (isItemAlreadyUpToDate(item, state)) {
    const msg = formatAlreadyUpToDateNotice(item);
    if (typeof setNotice === 'function') setNotice('info', msg);
    state.statusMessage = msg;
    render();
    return true;
  }
  if (!item.updateAction?.cmd) {
    // #441: bundled, OS-package-manager, and manual installs have no runnable update command.
    // Show the guidance instead of opening a modal that can only fail.
    state.statusMessage = describeUpdateUnavailable(item);
    render();
    return true;
  }
  await runInModal(
    `Updating ${item.name}`,
    (onLine, signal) => updateHostHarness(item, onLine, { signal }),
    {
      actionLabel: `Updating ${item.name}`,
      commandLabel: item.updateAction?.label || null,
      beforeVersion: item.installedVersion || item.version || null,
      allowScriptsPrefix: item.updateAction?.cwd || item.packageDir || null,
      versionTarget: { kind: item.itemKind === 'utility' ? 'utility' : 'harness', id: item.id, name: item.name },
    }
  );
  return true;
}

// Tab: Installed (unified CLI · TUI · Desktop Apps · WSL pill on Windows)
/**
 * Installed tab keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} _key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleInstalledTabKeypress(ctx, str, _key) {
  const { state, services, core, actions } = ctx;
  const {
    openExternalTarget,
    updateHostHarness,
    updateWslHarness,
    runNativeDoctor,
    launchDesktopApp,
  } = services;
  const { setNotice, getActiveItem, render, runInModal } = core;
  const {
    openDedupePicker,
    openSkillInDoctor,
    confirmAddToPath,
    toggleDesktopDetection,
    scanTargetWslDistro,
    confirmStopWsl,
    confirmSelfUpdate,
    launchHarnessItem,
    toggleBatchSelectCurrent,
  } = actions;
  const item = getActiveItem('installed');
  if (state.tabFilter?.installed === 'wsl') {
    if (str === 'w') {
      const targetDistro = item?.distro?.name || state.wslInfo.distros?.[0]?.name;
      if (targetDistro) await scanTargetWslDistro(targetDistro);
      return true;
    }
    if (str === 'S') {
      confirmStopWsl(item?.distro || null);
      return true;
    }
    if (str === 'u' && item?.kind === 'wsl-harness') {
      if (isItemAlreadyUpToDate(item, state)) {
        const msg = formatAlreadyUpToDateNotice(item);
        setNotice('info', msg);
        state.statusMessage = msg;
        render();
        return true;
      }
      if (!item.harness.updateLabel) {
        const note = item.harness.updateNote || 'No update command is known for this install.';
        setNotice('info', note);
        render();
        return true;
      }
      await runInModal(
        `Updating ${item.harness.name} in WSL (${item.distro.name})`,
        (onLine, signal) => updateWslHarness(item.harness, onLine, { signal }),
        {
          actionLabel: `Updating ${item.harness.name} in WSL (${item.distro.name})`,
          commandLabel: item.harness.updateLabel || null,
          beforeVersion: item.harness.installedVersion || item.harness.version || null,
          versionTarget: { kind: 'wsl', distro: item.distro.name, id: item.harness.id, name: item.harness.name },
        }
      );
      return true;
    }
    return true;
  }

  if (str === 'b' || str === '*') {
    toggleBatchSelectCurrent();
    return true;
  }
  if (str === 'B') {
    const { candidates, allSelected, totalCount } = toggleBatchSelectVisibleOutdated(state);
    if (candidates.length === 0) {
      setNotice('info', 'No outdated or needs-repair host harnesses to select');
      render();
      return true;
    }
    setNotice(
      'info',
      allSelected
        ? 'Cleared outdated/repair selection'
        : `Selected ${candidates.length} outdated/repair harness(es) (${totalCount} total)`
    );
    render();
    return true;
  }
  if (str === 'a' || str === 'A') {
    await toggleDesktopDetection();
    return true;
  }
  if (str === 'o' && item?.homepage) {
    if (openExternalTarget(item.homepage) !== false) {
      setNotice('info', `Opened ${item.homepage}`);
    }
    render();
    return true;
  }
  if (str === 'l' && item) {
    if (typeof launchHarnessItem === 'function') {
      await launchHarnessItem(item);
    } else {
      const appTarget = item.itemKind === 'app' ? item : state.detectDesktopApps ? item.desktopApp : null;
      if (appTarget?.launchAction) {
        const res = launchDesktopApp(appTarget);
        if (res.ok) setNotice('ok', `Launched ${appTarget.name}`);
        else setNotice('error', `Launch failed (${appTarget.name}): ${res.error}`);
      } else {
        state.statusMessage = `${item.name} has no launchable desktop app`;
      }
      render();
    }
    return true;
  }
  if (str === 'u') return handleInstalledUpdateKey(ctx, item);
  if (str === 'X' && item && typeof actions.confirmUninstallItem === 'function') {
    await actions.confirmUninstallItem(item);
    return true;
  }
  if (str === 'x' && item) {
    if (item.itemKind === 'app') {
      state.statusMessage = `${item.name} is a desktop app (no CLI duplicates)`;
      render();
      return true;
    }
    openDedupePicker(item);
    return true;
  }
  if (str === 'p' && item) {
    if (item.itemKind === 'app') {
      state.statusMessage = `${item.name} is a desktop app (not managed via PATH)`;
      render();
      return true;
    }
    confirmAddToPath(item);
    return true;
  }
  if (str === 'd' && item) {
    if (item.itemKind === 'app') {
      state.statusMessage = `${item.name} is a desktop app (no native CLI doctor)`;
      render();
      return true;
    }
    if (item.itemKind === 'skill') {
      openSkillInDoctor(item);
      return true;
    }
    if (item.doctorAction) {
      await runInModal(
        `Running ${item.doctorAction.label}`,
        (onLine, signal) => runNativeDoctor(item, onLine, { signal }),
        { commandLabel: item.doctorAction.label, invalidates: false }
      );
    } else {
      state.statusMessage = `${item.name} has no native doctor command`;
      render();
    }
    return true;
  }
  if (str === 'U') {
    const targets = getScopedUpdateTargets(state);
    if (targets.length === 0) {
      const hasScope = (state.tabFilter?.installed || 'all') !== 'all' || Boolean(String(state.filter || '').trim());
      if (!hasScope && state.selfUpdate?.updateAvailable) {
        confirmSelfUpdate();
        return true;
      }
      state.statusMessage = hasScope
        ? 'No visible outdated harnesses match current filter/search'
        : 'All updatable harnesses are up to date';
      render();
      return true;
    }
    const cf = buildScopedUpdateAllConfirm(state, targets);
    const cmdSummary = targets.map((t) => t.updateAction?.label).filter(Boolean).join(' && ');
    state.confirm = {
      title: cf.title,
      scrollOffset: 0,
      lines: cf.lines,
      onConfirm: async () => {
        await runInModal(
          cf.title,
          async (onLine, signal) => {
            let allOk = true;
            const blockedInstallScripts = [];
            const allowScriptsGroups = [];
            // One pre-change snapshot for the whole batch, not one per harness.
            const mutationBatch = { harnessIds: targets.map((t) => t.id), result: null };
            for (const h of targets) {
              if (signal.aborted) return { ok: false, cancelled: true };
              onLine(`\n=== ${h.name} (${h.installedVersion || '—'} → ${h.latestVersion || '—'}) ===`, false);
              const r = await updateHostHarness(h, onLine, { signal, mutationBatch });
              if (!r.ok) allOk = false;
              if (Array.isArray(r?.blockedInstallScripts) && r.blockedInstallScripts.length > 0) {
                blockedInstallScripts.push(...r.blockedInstallScripts);
                if (r.allowScriptsRemediation?.canRunInPrefix && r.allowScriptsRemediation.pkgNames?.length) {
                  allowScriptsGroups.push({
                    prefixDir: r.allowScriptsRemediation.prefixDir,
                    pkgNames: r.allowScriptsRemediation.pkgNames,
                    entries: r.blockedInstallScripts,
                    commands: r.allowScriptsRemediation.commands || [],
                  });
                }
              }
              if (r.cancelled) return { ok: false, cancelled: true };
            }
            return {
              ok: allOk,
              blockedInstallScripts,
              hasBlockedInstallScripts: blockedInstallScripts.length > 0,
              allowScriptsGroups,
            };
          },
          { commandLabel: cmdSummary || null }
        );
      },
    };
    render();
    return true;
  }
  return false;
}
