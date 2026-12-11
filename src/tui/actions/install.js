// TUI action controller: install

import { c, theme, sanitizeText, icons } from '../../ansi.js';
import { isOfflineMode } from '../../net.js';
import { enforceBashPipefail } from '../../updater.js';
import { detectMissingInstallPrerequisite } from '../../discover.js';
import {
  buildInstallPlan,
  formatInstallPlan,
  formatPendingShellPathHints,
  getPlanDependent,
  runInstallPlanPrerequisites,
} from '../../install-plan.js';
import {
  TAB_FILTERS,
  getTabId,
  isBatchSelectableItem,
  toggleBatchSelectItem,
  clearBatchSelection,
  resetDiscoverSubCategory,
} from '../state.js';
import { getDiscoverWslInstallCmd, getSelectedBatchItems } from '../lists.js';
import { detectMcpInstallHarnesses, runMcpConfigure } from '../../mcp-install.js';
import { detectSkillInstallHarnesses, runSkillHarnessLink } from '../../skill-install.js';

/**
 * Discover installs, batch selection, and batch update/install confirms.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 */
export function createInstallActions(ctx) {
  const { state, services, core, actions } = ctx;
  const {
    openExternalTarget,
    updateHostHarness,
    installDiscoverHarness,
    repairHostHarness,
    runStreamingCommand,
  } = services;
  const { env = process.env, setNotice, getActiveItem, render, runInModal } = core;

  function jumpToDiscoverForInstall(kind = 'all', query = '') {
    const validFilter = TAB_FILTERS.discover.some((f) => f.id === kind) ? kind : 'all';
    state.filter = query ? String(query).trim() : '';
    state.filtering = false;
    // An explicit Discover target must not stay hidden behind a previously selected sub-category (#277)
    resetDiscoverSubCategory(state);
    state.statusMessage = state.filter
      ? `Discover (${validFilter}) filtered for "${state.filter}"`
      : `Switched to Discover (${validFilter})`;
    actions.switchToTab('discover', validFilter);
  }

  function confirmInstallDiscoverItem(item) {
    if (!item) return;
    if (!item.defaultInstall?.cmd) {
      if (item.homepage) {
        if (isOfflineMode({ env })) {
          setNotice(
            'warn',
            `Offline mode is active — download ${item.name} manually at ${item.homepage}`
          );
        } else {
          openExternalTarget(item.homepage);
          setNotice('info', `Opened download page for ${item.name} (${item.homepage})`);
        }
      } else {
        setNotice('warn', `${item.name} requires manual installation`);
      }
      render();
      return;
    }

    const discoverKind = item.discoverKind || item.itemKind || 'harness';
    const versionTarget =
      discoverKind === 'utility'
        ? { kind: 'utility', id: item.id, name: item.name }
        : discoverKind === 'harness' || discoverKind === 'cli' || discoverKind === 'tui'
          ? { kind: 'harness', id: item.id, name: item.name }
          : null;

    // #613: an MCP item with mcpConfig offers its detected harnesses as checkboxes (all checked).
    // #617: a skill item offers the detected skill-capable harnesses the same way.
    const isSkillItem = discoverKind === 'skill';
    const harnessToggles = discoverKind === 'mcp' && item.mcpConfig ? detectedMcpToggles() : isSkillItem ? detectedSkillToggles() : null;
    const harnessLines = harnessToggles
      ? [
          '',
          isSkillItem
            ? harnessToggles.length > 0
              ? theme.subtle('Links the installed skills into the checked harnesses (stale copies are backed up first).')
              : theme.warn('No skill-capable harness detected: installs the skills only.')
            : harnessToggles.length > 0
              ? theme.subtle(`Registers MCP server "${sanitizeText(item.mcpConfig.serverName)}" in the checked harnesses (backup first).`)
              : theme.warn('No MCP-capable harness detected: installs the package only.'),
        ]
      : [];
    const confirmExtras = harnessToggles?.length
      ? { toggles: harnessToggles, togglesTitle: 'Harnesses (1-9 toggle, a = all):' }
      : {};
    /** Run `install`, then register the MCP server (or link the skills) in the checked harnesses when it succeeded. */
    const withHarnessSetup = (install, toggles) => async (onLine, signal) => {
      const res = await install(onLine, signal);
      const ids = (toggles || []).filter((t) => t.checked).map((t) => t.id);
      if (!res?.ok || res?.cancelled || signal?.aborted || ids.length === 0) return res;
      if (isSkillItem) {
        const linked = await (services.runSkillHarnessLink || runSkillHarnessLink)(item, ids, {
          onLine,
          ...(services.homeDir ? { homeDir: services.homeDir } : {}),
        });
        return linked.ok ? res : { ...res, ok: false, code: res.code || 1, error: 'Skills installed, but a harness skill link was not created' };
      }
      const cfg = await (services.runMcpConfigure || runMcpConfigure)(item, ids, {
        onLine,
        signal,
        ...(services.homeDir ? { homeDir: services.homeDir } : {}),
      });
      return cfg.ok ? res : { ...res, ok: false, code: res.code || 1, error: 'Package installed, but a harness MCP config was not updated' };
    };

    // #681: resolve the full ordered chain of missing prerequisites and confirm it once.
    const plan = buildInstallPlan(item, {
      registry: state.registry || undefined,
      env,
      ...(typeof services.isCommandAvailable === 'function'
        ? { isCommandAvailable: services.isCommandAvailable }
        : {}),
      ...(typeof services.platform === 'string' ? { platform: services.platform } : {}),
      ...(services.hasBrew !== undefined ? { hasBrew: services.hasBrew } : {}),
      ...(typeof services.isWin === 'boolean' ? { isWin: services.isWin } : {}),
    });

    if (plan.prereqs.length > 0) {
      if (plan.blocked) {
        const blocked = plan.blocked;
        const homeHint = blocked.entry?.homepage ? ` or see ${blocked.entry.homepage}` : '';
        setNotice(
          'warn',
          `${getPlanDependent(plan, blocked)} requires ${blocked.tool} (${blocked.catalogId}). Install prerequisite first: hm install ${blocked.catalogId}${homeHint}`
        );
        render();
        return;
      }

      const [planHeader, ...planSteps] = formatInstallPlan(plan, { clean: sanitizeText });
      const total = plan.steps.length;
      state.confirm = {
        title: `Install plan · ${item.name}`,
        lines: [
          c.bold(theme.text(planHeader)),
          ...planSteps.map((l, i) => (i === planSteps.length - 1 ? theme.accent2(l) : theme.warn(l))),
          '',
          theme.subtle('Install all in order? Enter/y installs every step; a failed step stops the rest.'),
          ...harnessLines,
        ],
        ...confirmExtras,
        onConfirm: async ({ toggles = null } = {}) => {
          const installStep =
            typeof services.runStandaloneDiscoverInstall === 'function'
              ? services.runStandaloneDiscoverInstall
              : installDiscoverHarness;
          await runInModal(
            `Installing ${total} steps → ${item.name}`,
            withHarnessSetup(async (onLine, signal) => {
              const run = await runInstallPlanPrerequisites(plan, {
                env,
                // The TUI's own process keeps the new toolchain dirs, so a rescan sees them too.
                persistPath: env === process.env,
                signal,
                onLine,
                ...(typeof services.isWin === 'boolean' ? { isWin: services.isWin } : {}),
                ...(typeof services.resolveInstalledPrerequisiteTarget === 'function'
                  ? { resolveTarget: services.resolveInstalledPrerequisiteTarget }
                  : {}),
                resolveOpts: {
                  ...(services.fs ? { fs: services.fs } : {}),
                  ...(services.homeDir ? { homeDir: services.homeDir } : {}),
                  ...(Array.isArray(services.searchDirs) ? { searchDirs: services.searchDirs } : {}),
                  ...(Array.isArray(services.extraDirs) ? { extraDirs: services.extraDirs } : {}),
                  ...(typeof services.resolvePrerequisiteExecutable === 'function'
                    ? { resolveExecutable: services.resolvePrerequisiteExecutable }
                    : {}),
                  ...(typeof services.readWindowsRegistryPath === 'boolean'
                    ? { readWindowsRegistryPath: services.readWindowsRegistryPath }
                    : {}),
                },
                runStep: (stepItem, { env: stepEnv }) =>
                  installStep(stepItem, onLine, { signal, ...(stepEnv !== env ? { env: stepEnv } : {}) }),
              });
              if (run.cancelled) return run.result || { ok: false, cancelled: true };
              if (!run.ok) {
                onLine(`\n${run.message}`, true);
                setNotice('warn', run.message);
                return {
                  ...run.result,
                  ok: false,
                  code: run.result?.code || 1,
                  ...(run.restartRequired ? { restartRequired: true } : {}),
                  installedPrerequisite: run.failedStep?.id,
                  error: run.message,
                };
              }
              onLine(`\n=== Step ${total}/${total}: Installing ${item.name} ===`, false);
              // The target step resolves its installer and child environment outside the active checkout as well
              const res = await installStep(run.target || item, onLine, {
                signal,
                ...(run.env ? { env: run.env } : {}),
              });
              if (res?.ok) {
                for (const hint of formatPendingShellPathHints(run.pendingShellDirs, services.isWin)) onLine(hint, false);
              }
              return res;
            }, toggles),
            {
              actionLabel: `Installing ${plan.prereqs.map((p) => p.name).join(', ')} & ${item.name}`,
              commandLabel: plan.steps.map((st) => st.installAction?.label || '').filter(Boolean).join(' && '),
              beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
              versionTarget,
            }
          );
        },
      };
      render();
      return;
    }

    state.confirm = {
      title: `Install ${item.name}`,
      lines: [
        `Item:    ${c.bold(theme.text(sanitizeText(item.name)))} (${sanitizeText(item.vendor || item.category || 'Tool')}${item.category && item.vendor ? ` · ${sanitizeText(item.category)}` : ''})`,
        `Command: ${theme.accent2(sanitizeText(item.defaultInstall.label))}`,
        ...harnessLines,
      ],
      ...confirmExtras,
      onConfirm: async ({ toggles = null } = {}) => {
        await runInModal(
          `Installing ${item.name}`,
          // Resolve the installer outside the active checkout even when no prerequisite is missing
          withHarnessSetup(
            (onLine, signal) =>
              (typeof services.runStandaloneDiscoverInstall === 'function'
                ? services.runStandaloneDiscoverInstall
                : installDiscoverHarness)(item, onLine, { signal }),
            toggles
          ),
          {
            actionLabel: `Installing ${item.name}`,
            commandLabel: item.defaultInstall?.label || null,
            beforeVersion: versionTarget ? item.installedVersion || item.version || null : null,
            versionTarget,
          }
        );
      },
    };
    render();
  }

  function confirmInstallDiscoverInWsl(item, distroName) {
    if (isOfflineMode({ env })) {
      setNotice('warn', 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); WSL package installs are disabled.');
      render();
      return;
    }
    const wslCmd = getDiscoverWslInstallCmd(item);
    if (!wslCmd || !distroName) {
      setNotice('warn', `No WSL install command available for ${item?.name || 'item'}`);
      render();
      return;
    }
    const { cmd, args } = enforceBashPipefail('wsl.exe', ['-d', distroName, '--', 'bash', '-lc', wslCmd]);
    state.confirm = {
      title: `Install ${item.name} into WSL (${distroName})`,
      lines: [
        `Distro:  ${c.bold(theme.ok(distroName))}`,
        `Item:    ${c.bold(theme.text(item.name))} (${item.vendor || item.category || 'Tool'})`,
        `Command: ${theme.accent2(wslCmd)}`,
      ],
      onConfirm: async () => {
        if (isOfflineMode({ env })) {
          setNotice('warn', 'Offline mode is active (--offline / HM_OFFLINE=1 / offlineMode); WSL package installs are disabled.');
          render();
          return;
        }
        await runInModal(
          `Installing ${item.name} in WSL (${distroName})`,
          (onLine, signal) => runStreamingCommand(cmd, args, { onLine, signal }),
          {
            actionLabel: `Installing ${item.name} in WSL (${distroName})`,
            commandLabel: wslCmd,
            beforeVersion: null,
            versionTarget: { kind: 'wsl', distro: distroName, id: item.id, name: item.name },
          }
        );
      },
    };
    render();
  }

  function toggleBatchSelectCurrent() {
    const tid = getTabId(state.tab, state);
    if (tid !== 'installed' && tid !== 'discover') {
      setNotice('info', 'Multi-select is available on Installed and Discover tabs');
      render();
      return;
    }
    if (tid === 'installed' && state.tabFilter?.installed === 'wsl') {
      setNotice('info', 'Multi-select applies to host CLI/TUI harnesses (switch off WSL filter)');
      render();
      return;
    }
    const item = getActiveItem(tid);
    if (!item) {
      setNotice('info', 'No item focused to select');
      render();
      return;
    }
    if (!isBatchSelectableItem(tid, item)) {
      const reason =
        tid === 'installed'
          ? item.itemKind === 'app'
            ? `${item.name} is a desktop app (not batch-updatable)`
            : `${item.name} has no automated update or repair command`
          : `${item.name} has no automated install command`;
      setNotice('info', reason);
      render();
      return;
    }
    const selected = toggleBatchSelectItem(state, tid, item);
    const totalSelected = getSelectedBatchItems(state, tid).length;
    setNotice(
      'info',
      selected
        ? `Selected ${item.name} (${totalSelected} queued)`
        : `Deselected ${item.name} (${totalSelected} queued)`
    );
    render();
  }

  function confirmBatchUpdateInstalled(targets) {
    // Only queue items whose mode (repair or update) has a runnable command; the rest would fail in the modal (#441).
    const items = targets.filter((h) =>
      h?.health === 'needs-repair' && h.repairAction?.cmd ? true : Boolean(h?.updateAction?.cmd)
    );
    const skippedCount = targets.length - items.length;
    if (items.length === 0) {
      state.statusMessage = 'No selected item has an automatic update command — press [Enter] on an item for actions';
      render();
      return;
    }
    state.confirm = {
      title: `Update Selected (${items.length})`,
      scrollOffset: 0,
      lines: [
        `Queued ${items.length} host harness(es) for sequential update/repair:`,
        '',
        ...items.map((h, i) => {
          const isRepair = h.health === 'needs-repair' && h.repairAction?.cmd;
          const act = isRepair ? h.repairAction : h.updateAction;
          const modeTag = isRepair ? theme.err('repair') : theme.ok('update');
          return `${i + 1}. ${c.bold(theme.text(sanitizeText(h.name)))} [${modeTag}] → ${theme.accent2(sanitizeText(act?.label || 'auto'))}`;
        }),
        ...(skippedCount > 0
          ? ['', theme.muted(`Skipped ${skippedCount} item(s) with no automatic update command.`)]
          : []),
      ],
      onConfirm: async () => {
        clearBatchSelection(state);
        await runInModal(`Update Selected (${items.length})`, async (onLine, signal) => {
          const total = items.length;
          let succeeded = 0;
          let failed = 0;
          const results = [];
          const blockedInstallScripts = [];
          const allowScriptsGroups = [];
          if (state.modal) {
            state.modal.batch = {
              current: 1,
              total,
              completed: 0,
              succeeded: 0,
              failed: 0,
              currentLabel: items[0]?.name || '',
            };
            state.modal.progressPct = 0;
          }
          render();

          // One pre-change snapshot for the whole batch, not one per harness.
          const mutationBatch = { harnessIds: items.map((it) => it.id), result: null };
          for (let i = 0; i < total; i++) {
            if (signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled after ${succeeded + failed}/${total} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            const h = items[i];
            const isRepair = h.health === 'needs-repair' && h.repairAction?.cmd;
            const verb = isRepair ? 'Repairing' : 'Updating';
            if (state.modal) {
              state.modal.batch = {
                current: i + 1,
                total,
                completed: i,
                succeeded,
                failed,
                currentLabel: `${verb} ${h.name}`,
              };
              state.modal.progressPct = Math.round((i / total) * 100);
            }
            render();
            onLine(`\n=== [${i + 1}/${total}] ${verb} ${h.name} ===`, false);
            const r = isRepair
              ? await repairHostHarness(h, onLine, { runDoctorAfter: true, signal, mutationBatch })
              : await updateHostHarness(h, onLine, { signal, mutationBatch });
            if (r?.cancelled || signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled during ${h.name} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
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
            if (r?.ok) {
              succeeded += 1;
              results.push({ name: h.name, ok: true });
            } else {
              failed += 1;
              results.push({ name: h.name, ok: false });
            }
            const completed = succeeded + failed;
            if (state.modal) {
              state.modal.batch = {
                current: Math.min(total, i + 1),
                total,
                completed,
                succeeded,
                failed,
                currentLabel: h.name,
              };
              state.modal.progressPct = Math.round((completed / total) * 100);
            }
            render();
          }

          onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0);
          for (const entry of results) {
            onLine(`  ${entry.ok ? icons.check : icons.error} ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`, !entry.ok);
          }
          return {
            ok: failed === 0,
            blockedInstallScripts,
            hasBlockedInstallScripts: blockedInstallScripts.length > 0,
            allowScriptsGroups,
          };
        });
      },
    };
    render();
  }

  /** Detected MCP-capable harnesses as checked confirm-modal toggles (#613). */
  function detectedMcpToggles() {
    return detectMcpInstallHarnesses({
      installedHarnessIds: (state.harnesses || []).filter((h) => h?.installed).map((h) => h.id),
      ...(services.homeDir ? { homeDir: services.homeDir } : {}),
    })
      .filter((h) => h.detected)
      .map((h) => ({ id: h.id, label: h.label, note: h.path, checked: true }));
  }

  /** Detected skill-capable harnesses as checked confirm-modal toggles (#617). */
  function detectedSkillToggles() {
    return detectSkillInstallHarnesses({
      installedHarnessIds: (state.harnesses || []).filter((h) => h?.installed).map((h) => h.id),
      ...(services.homeDir ? { homeDir: services.homeDir } : {}),
    })
      .filter((h) => h.detected)
      .map((h) => ({ id: h.id, label: h.label, note: h.path, checked: true }));
  }

  function confirmBatchInstallDiscover(targets) {
    const items = targets.slice();
    const hasMcp = items.some((it) => it.discoverKind === 'mcp' && it.mcpConfig);
    const hasSkill = items.some((it) => it.discoverKind === 'skill');
    // One toggle per harness id; MCP items use the checked MCP ids, skill items the checked skill ids.
    const mcpToggleList = hasMcp ? detectedMcpToggles() : [];
    const skillToggleList = hasSkill ? detectedSkillToggles() : [];
    const mcpIdSet = new Set(mcpToggleList.map((t) => /** @type {string} */ (t.id)));
    const skillIdSet = new Set(skillToggleList.map((t) => /** @type {string} */ (t.id)));
    const batchToggles = [...mcpToggleList, ...skillToggleList.filter((t) => !mcpIdSet.has(t.id))];
    state.confirm = {
      title: `Install Selected (${items.length})`,
      scrollOffset: 0,
      lines: [
        `Queued ${items.length} Discover item(s) for sequential installation:`,
        '',
        ...items.map(
          (it, i) =>
            `${i + 1}. ${c.bold(theme.text(sanitizeText(it.name)))} → ${theme.accent2(sanitizeText(it.defaultInstall?.label || 'install'))}`
        ),
        ...(hasMcp
          ? [
              '',
              mcpToggleList.length > 0
                ? theme.subtle('MCP servers are registered in the checked harnesses (backup first).')
                : theme.warn('No MCP-capable harness detected: MCP items install the package only.'),
            ]
          : []),
        ...(hasSkill
          ? [
              '',
              skillToggleList.length > 0
                ? theme.subtle('Skills are linked into the checked harnesses (stale copies are backed up first).')
                : theme.warn('No skill-capable harness detected: skill items install the skills only.'),
            ]
          : []),
      ],
      ...(batchToggles.length > 0 ? { toggles: batchToggles, togglesTitle: 'Harnesses (1-9 toggle, a = all):' } : {}),
      onConfirm: async ({ toggles = null } = {}) => {
        const checkedIds = (toggles || []).filter((t) => t.checked).map((t) => t.id);
        const mcpIds = checkedIds.filter((id) => mcpIdSet.has(id));
        const skillIds = checkedIds.filter((id) => skillIdSet.has(id));
        clearBatchSelection(state);
        await runInModal(`Install Selected (${items.length})`, async (onLine, signal) => {
          const total = items.length;
          let succeeded = 0;
          let failed = 0;
          const results = [];
          const blockedInstallScripts = [];
          const allowScriptsGroups = [];
          if (state.modal) {
            state.modal.batch = {
              current: 1,
              total,
              completed: 0,
              succeeded: 0,
              failed: 0,
              currentLabel: items[0]?.name || '',
            };
            state.modal.progressPct = 0;
          }
          render();

          for (let i = 0; i < total; i++) {
            if (signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled after ${succeeded + failed}/${total} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
            const it = items[i];
            if (state.modal) {
              state.modal.batch = {
                current: i + 1,
                total,
                completed: i,
                succeeded,
                failed,
                currentLabel: `Installing ${it.name}`,
              };
              state.modal.progressPct = Math.round((i / total) * 100);
            }
            render();
            onLine(`\n=== [${i + 1}/${total}] Installing ${it.name} ===`, false);
            // Same protection as the single-item path: a missing prerequisite stops the item, and the
            // installer is resolved outside the active checkout before it starts.
            const batchPrereq = detectMissingInstallPrerequisite(it.defaultInstall, {
              registry: state.registry || undefined,
              targetId: it.id,
              env,
              ...(typeof services.isCommandAvailable === 'function'
                ? { isCommandAvailable: services.isCommandAvailable }
                : {}),
              ...(typeof services.platform === 'string' ? { platform: services.platform } : {}),
              ...(services.hasBrew !== undefined ? { hasBrew: services.hasBrew } : {}),
              ...(typeof services.isWin === 'boolean' ? { isWin: services.isWin } : {}),
            });
            let r;
            if (batchPrereq) {
              const prereqMsg = `${it.name} requires ${batchPrereq.tool} (${batchPrereq.catalogId}). Install prerequisite first: hm install ${batchPrereq.catalogId}`;
              onLine(prereqMsg, true);
              r = { ok: false, code: 1, error: prereqMsg };
            } else {
              r = await (typeof services.runStandaloneDiscoverInstall === 'function'
                ? services.runStandaloneDiscoverInstall
                : installDiscoverHarness)(it, onLine, { signal });
              if (r?.ok && !signal.aborted && it.discoverKind === 'mcp' && it.mcpConfig && mcpIds.length > 0) {
                const cfg = await (services.runMcpConfigure || runMcpConfigure)(it, mcpIds, {
                  onLine,
                  signal,
                  ...(services.homeDir ? { homeDir: services.homeDir } : {}),
                });
                if (!cfg.ok) r = { ...r, ok: false, code: r.code || 1, error: 'Package installed, but a harness MCP config was not updated' };
              }
              if (r?.ok && !signal.aborted && it.discoverKind === 'skill' && skillIds.length > 0) {
                const linked = await (services.runSkillHarnessLink || runSkillHarnessLink)(it, skillIds, {
                  onLine,
                  ...(services.homeDir ? { homeDir: services.homeDir } : {}),
                });
                if (!linked.ok) r = { ...r, ok: false, code: r.code || 1, error: 'Skills installed, but a harness skill link was not created' };
              }
            }
            if (r?.cancelled || signal.aborted) {
              if (state.modal?.batch) {
                state.modal.batch.completed = succeeded + failed;
                state.modal.batch.succeeded = succeeded;
                state.modal.batch.failed = failed;
              }
              onLine(`\n=== Cancelled during ${it.name} (${succeeded} ok, ${failed} failed) ===`, true);
              return { ok: false, cancelled: true };
            }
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
            if (r?.ok) {
              succeeded += 1;
              results.push({ name: it.name, ok: true });
            } else {
              failed += 1;
              results.push({ name: it.name, ok: false });
            }
            const completed = succeeded + failed;
            if (state.modal) {
              state.modal.batch = {
                current: Math.min(total, i + 1),
                total,
                completed,
                succeeded,
                failed,
                currentLabel: it.name,
              };
              state.modal.progressPct = Math.round((completed / total) * 100);
            }
            render();
          }

          onLine(`\n=== Summary: ${succeeded}/${total} succeeded, ${failed} failed ===`, failed > 0);
          for (const entry of results) {
            onLine(`  ${entry.ok ? icons.check : icons.error} ${entry.name}: ${entry.ok ? 'ok' : 'failed'}`, !entry.ok);
          }
          return {
            ok: failed === 0,
            blockedInstallScripts,
            hasBlockedInstallScripts: blockedInstallScripts.length > 0,
            allowScriptsGroups,
          };
        });
      },
    };
    render();
  }

  return {
    jumpToDiscoverForInstall,
    confirmInstallDiscoverItem,
    confirmInstallDiscoverInWsl,
    toggleBatchSelectCurrent,
    confirmBatchUpdateInstalled,
    confirmBatchInstallDiscover,
  };
}
