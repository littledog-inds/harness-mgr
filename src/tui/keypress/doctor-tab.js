// TUI keypress controller: doctor-tab

import path from 'node:path';
import { c, theme, getIconMode } from '../../ansi.js';
import { formatBytes, runDedupeRemovalPlan } from '../../updater.js';
import { runArtifactCleanupModal } from '../artifact-cleanup-modal.js';
import {
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  isFixableWinTomlBackslashItem,
  isItemAutoFixable,
} from '../../doctor-fixers.js';
import { countDoctorBatchSelected } from '../doctor-batch.js';

// A saved PATH entry that waits for a shell restart must not be added again.
export function doctorItemAllowsAddPath(item) {
  return Boolean(item) && item.kind !== 'path-pending-restart' && item.autoAddPath !== false;
}

function handleDoctorBatchKeys(ctx, str, key, item) {
  const { state, actions } = ctx;
  const {
    askAgentForDoctorItem,
    toggleDoctorBatchSelectCurrent,
    toggleDoctorBatchSelectAllFixable,
    openDoctorBatchGroupPicker,
    confirmApplySelectedDoctorBatch,
    openDoctorExportBundleMenu,
    openDoctorFixAuditModal,
  } = actions;
  if (str === ' ' || key?.name === 'space') { toggleDoctorBatchSelectCurrent?.(); return true; }
  if (str === 'g') { openDoctorBatchGroupPicker?.(); return true; }
  if (str === 'E') { openDoctorExportBundleMenu?.(); return true; }
  if (str === 'A') return Promise.resolve(openDoctorFixAuditModal?.()).then(() => true);
  if (!key?.meta && ((key?.ctrl && key.name === 'a') || (!key?.ctrl && str === 'S'))) {
    toggleDoctorBatchSelectAllFixable?.();
    return true;
  }
  if (str === 'a' && !key?.ctrl && !key?.meta) {
    if (item) askAgentForDoctorItem?.(item);
    return true;
  }
  if (str === 'f' && countDoctorBatchSelected(state) > 0 && typeof confirmApplySelectedDoctorBatch === 'function') {
    return Promise.resolve(confirmApplySelectedDoctorBatch()).then(() => true);
  }
  return false;
}

// Tab: Doctor & Cleanup
/**
 * Doctor tab keys.
 * @param {Record<string, any>} ctx Keypress context ({ state, runtime, services, core, actions, actionMenu }).
 * @param {string} str
 * @param {any} _key
 * @returns {Promise<boolean>} true when the key was consumed.
 */
export async function handleDoctorTabKeypress(ctx, str, _key) {
  const { state, services, core, actions } = ctx;
  const {
    loadConfig,
    openExternalTarget,
    repairHostHarness,
    runNativeDoctor,
    removeInstallAction,
    cleanLeftoverArtifacts,
  } = services;
  const { setNotice, getActiveItem, render, runInModal } = core;
  const {
    openDedupePicker,
    confirmFixArch,
    confirmAddDirToPath,
    confirmAddToPath,
    jumpToDiscoverForInstall,
    confirmRemoveStaleLock,
    confirmApplyDoctorItemFix,
    confirmFixAllSafeAutoDoctorItems,
    runBatchNativeDoctors,
    copyRedactedDoctorReport,
  } = actions;
  const item = getActiveItem('doctor');
  const batch = handleDoctorBatchKeys(ctx, str, _key, item);
  if (batch) return batch;
  if (str === 'B') { await runBatchNativeDoctors(); return true; }
  // `c` copies everywhere else too; `R` is the global full refresh (#266) and never reaches this handler.
  if (str === 'c') { copyRedactedDoctorReport(); return true; }
  if (str === 'K' && item?.kind === 'cache-bloat' && item.harness && item.pruneTarget?.canPrune) {
    await confirmApplyDoctorItemFix(item);
    return true;
  }
  if (str === 'f' && (item?.kind === 'arch' || item?.kind === 'arch-mismatch') && item.harness?.fixArchAction?.isCheckOnly) {
    confirmFixArch(item.harness);
    return true;
  }
  if (str === 'f' && item?.kind === 'stale-lock') {
    confirmRemoveStaleLock(item);
    return true;
  }
  if (str === 'f' && item?.kind === 'repair' && item.harness && !item.harness.repairAction?.localNpmRepair) {
    const h = item.harness;
    state.confirm = {
      title: `Repair ${h.name}`,
      lines: [
        `Harness:  ${c.bold(theme.text(h.name))}`,
        `Command:  ${theme.accent2(h.repairAction?.label || 'manual')}`,
        h.doctorAction ? `Verify:   Runs ${theme.accent2(h.doctorAction.label)} afterward` : '',
        h.healthDetail ? `Log hint: ${theme.warn(h.healthDetail)}` : '',
      ].filter(Boolean),
      onConfirm: async () => {
        await runInModal(
          `Repairing ${h.name}`,
          (onLine, signal) => repairHostHarness(h, onLine, { runDoctorAfter: true, signal }),
          {
            actionLabel: `Repairing ${h.name}`,
            commandLabel: h.repairAction?.label || null,
            beforeVersion: h.installedVersion || null,
            versionTarget: { kind: 'harness', id: h.id, name: h.name },
          }
        );
      },
    };
    render();
    return true;
  }
  if (str === 'f' && openSkillActions(item, ctx)) return true;
  if (str === 'f' && item?.kind === 'hm-shadowed') {
    await confirmApplyDoctorItemFix(item);
    return true;
  }
  if (str === 'f' && item && (isItemAutoFixable(item) || isFixableWinTomlBackslashItem(item))) {
    if ((item.kind === 'path' || item.kind === 'not-in-path') && item.harness?.addToPathAction) {
      confirmAddToPath(item.harness);
      return true;
    }
    if (item.kind === 'lsp-off-path' && item.addPathDir) {
      confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title);
      return true;
    }
    if (item.kind === 'artifact') {
      await confirmApplyDoctorItemFix(item, { allArtifacts: state.artifacts || [], keepLatestOld: loadConfig().keepLatestOldBackup !== false });
      return true;
    }
    await confirmApplyDoctorItemFix(item);
    return true;
  }
  if (str === 'F') {
    await confirmFixAllSafeAutoDoctorItems();
    return true;
  }
  if (str === 'o') {
    const prefersConfigOpen =
      Boolean(item?.path) &&
      (TIER3_FILE_BACKED_PREVIEW_KINDS.has(item?.kind) ||
        item?.kind === 'lsp-broken' ||
        item?.kind === 'cache-bloat' || item?.kind === 'data-footprint' ||
        item?.kind === 'npm-allow-scripts' ||
        item?.kind === 'mcp-windows' ||
        item?.kind === 'hook-crlf' ||
        (Array.isArray(item?.actions) && item.actions.includes('open-config')));
    if (prefersConfigOpen) {
      openExternalTarget(item.path, true);
      setNotice('info', `Opened ${path.basename(item.path)}`);
      render();
    } else if (item?.harness?.doctorAction) {
      const h = item.harness;
      await runInModal(
        `Running ${h.doctorAction.label}`,
        (onLine, signal) => runNativeDoctor(h, onLine, { signal }),
        { invalidates: false }
      );
    } else if (item?.path) {
      openExternalTarget(item.path, true);
      setNotice('info', `Opened ${path.basename(item.path)}`);
      render();
    } else {
      state.statusMessage = 'Selected item has no file or native doctor command';
      render();
    }
    return true;
  }
  if (str === 'i' && item) {
    if (item.kind === 'mcp-broken') {
      jumpToDiscoverForInstall('mcp', item.discoverQuery || item.mcp?.name || '');
    } else if (['lsp-broken', 'lsp-off-path', 'lsp-unwired'].includes(item.kind)) {
      jumpToDiscoverForInstall('lsp', item.discoverQuery || item.lsp?.command || item.lsp?.name || '');
    } else if (item.kind === 'toolchain') {
      jumpToDiscoverForInstall('utility', item.discoverQuery || item.toolchain?.name || '');
    } else return false;
    return true;
  }
  if (str === 'x' && item?.kind === 'hm-shadowed') {
    await confirmApplyDoctorItemFix(item);
    return true;
  }
  if (str === 'x' && item?.harness?.duplicates?.length) {
    openDedupePicker(item.harness);
    return true;
  }
  if (str === 'p' && doctorItemAllowsAddPath(item)) {
    if (item.kind === 'path-not-persisted') {
      await confirmApplyDoctorItemFix(item);
    } else if (item.kind === 'lsp-off-path' && item.addPathDir) {
      confirmAddDirToPath(item.addPathDir, item.lsp?.name || item.title);
    } else if (item.harness && !item.harness.inPath) {
      confirmAddToPath(item.harness);
    } else if (item.addPathDir) {
      confirmAddDirToPath(item.addPathDir, item.title);
    } else {
      return false;
    }
    return true;
  }
  if (str === 'd' && item?.kind === 'duplicate' && item.duplicate?.removeAction) {
    const dup = item.duplicate;
    state.confirm = {
      title: `Remove duplicate ${item.harness.name}`,
      destructive: true,
      selected: 1,
      lines: [
        `Kept:    ${theme.ok(item.harness.source)} (${item.harness.activePath})`,
        `Remove:  ${theme.warn(dup.source)} (${dup.sizeBytes ? formatBytes(dup.sizeBytes) : dup.path})`,
        `Action:  ${theme.accent2(dup.removeAction.label)}`,
      ],
      onConfirm: async () => {
        await runInModal(`Removing duplicate ${item.harness.name}`, (onLine, signal) =>
          runDedupeRemovalPlan([dup], {
            onLine,
            signal,
            showHeaders: false,
            removeAction: (a, log, o) => removeInstallAction(a, log, { ...o, harnessId: item.harness.id, keptPath: item.harness.activePath }),
          })
        );
      },
    };
    render();
    return true;
  }
  if (str === 'D' && item?.harness) {
    const target = item.harness;
    const removable = (target.duplicates || []).filter((d) => d.removeAction);
    if (removable.length > 0) {
      state.confirm = {
        title: `Deduplicate ${target.name} (${removable.length} copies)`,
        destructive: true,
        selected: 1,
        lines: [
          `Kept: ${theme.ok(target.source)} (${target.activePath})`,
          '',
          ...removable.map((d) => `• ${theme.warn(d.source)} → ${theme.accent2(d.removeAction.label)}`),
        ],
        onConfirm: async () => {
          await runInModal(`Deduplicating ${target.name}`, (onLine, signal) =>
            runDedupeRemovalPlan(removable, {
              onLine,
              signal,
              // One pre-change snapshot for every copy removed here.
              mutationBatch: { harnessIds: [target.id], result: null },
              removeAction: (a, log, o) => removeInstallAction(a, log, { ...o, harnessId: target.id, keptPath: target.activePath }),
            })
          );
        },
      };
      render();
    }
    return true;
  }
  if (str === 'O' || str === 'C') {
    const includeDirs = str === 'C';
    const keepLatestOld = !includeDirs && Boolean(loadConfig().keepLatestOldBackup);
    const candidates = state.artifacts.filter((a) => includeDirs || !a.isDirectory);
    if (candidates.length === 0) {
      state.statusMessage = 'No matching artifacts to clean';
      render();
      return true;
    }
    const totalSize = candidates.reduce((n, a) => n + (a.sizeBytes || 0), 0);
    const shownCandidates = candidates.slice(0, 6);
    const extraCandidates = candidates.length - shownCandidates.length;
    const ellipsis = getIconMode() === 'ascii' ? '...' : '…';
    state.confirm = {
      title: includeDirs
        ? `Purge all ${candidates.length} artifact(s) (${formatBytes(totalSize)})`
        : `Clean .old backups (${keepLatestOld ? 'keeps 1 newest per binary' : 'all'})`,
      destructive: true,
      selected: 1,
      lines: [
        ...shownCandidates.map((a) => `• ${theme.accent2(a.name)} (${formatBytes(a.sizeBytes)})`),
        ...(extraCandidates > 0 ? [theme.muted(`${ellipsis} and ${extraCandidates} more`)] : []),
        keepLatestOld ? theme.muted('Smart retention ON: keeps newest .old per binary for rollback (use [C] to purge all).') : '',
      ].filter(Boolean),
      onConfirm: async () => {
        // A progress modal: input is blocked while it runs and Esc cancels (#544).
        await runArtifactCleanupModal(
          runInModal,
          cleanLeftoverArtifacts,
          includeDirs ? 'Purging artifacts' : 'Cleaning .old backups',
          state.artifacts,
          { includeDirs, keepLatestOld }
        );
      },
    };
    render();
    return true;
  }
  return false;
}

function openSkillActions(item, ctx) {
  if (item?.largeSkill) {
    ctx.actionMenu.openActionMenu();
    return true;
  }
  if (item?.kind === 'skill-override' && item.skill && isItemAutoFixable(item)) {
    ctx.actions.openSkillDriftModal(item);
    return true;
  }
  return false;
}
