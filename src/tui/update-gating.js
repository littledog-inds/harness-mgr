import { withMutationApproval } from '../mutation-approval.js';
import { brokenWarnings } from '../knowledge-consumers.js';
// Shared update-availability gating for Installed CLI, WSL, and Utility items (#931).

import { sanitizeText } from '../ansi.js';
import { compareSemver } from '../versions.js';
import { getWslHarnessStatus } from '../wsl.js';

/** Label used under `More options` for already-up-to-date tools (#931). */
export const FORCE_UPDATE_LABEL = 'Force update / check for updates';

const CURRENT_STATUSES = new Set(['up-to-date', 'ahead']);
const ACTIONABLE_STATUSES = new Set(['outdated', 'outdated-manual', 'needs-repair']);

/**
 * Resolve whether an Installed CLI/TUI harness, WSL harness, or Utility is verified up to date.
 * Returns false when the item needs repair, is outdated, or has an unknown/unverified latest version.
 *
 * @param {Record<string, any> | null | undefined} item
 * @param {Record<string, any> | null | undefined} [state]
 * @returns {boolean}
 */
export function isItemAlreadyUpToDate(item, state = null) {
  if (!item || typeof item !== 'object') return false;

  if (item.kind === 'wsl-harness') {
    const h = item.harness;
    if (!h || typeof h !== 'object') return false;
    if (h.health === 'needs-repair' || h.updateStatus === 'needs-repair') return false;
    const hostMatch = Array.isArray(state?.harnesses)
      ? state.harnesses.find((x) => x && x.id === h.id)
      : null;
    const wslSt = getWslHarnessStatus(h, hostMatch);
    if (wslSt === 'up-to-date' || wslSt === 'ahead') return true;
    if (wslSt === 'outdated' || wslSt === 'managed') return false;
    if (typeof h.updateStatus === 'string') {
      if (CURRENT_STATUSES.has(h.updateStatus) || h.updateStatus === 'ok') return true;
      if (ACTIONABLE_STATUSES.has(h.updateStatus)) return false;
    }
    if (h.installedVersion && h.latestVersion) {
      const cmp = compareSemver(h.installedVersion, h.latestVersion);
      return cmp !== null && cmp >= 0;
    }
    return false;
  }

  if (item.health === 'needs-repair' || item.updateStatus === 'needs-repair') return false;
  if (typeof item.updateStatus === 'string') {
    if (ACTIONABLE_STATUSES.has(item.updateStatus)) return false;
    if (CURRENT_STATUSES.has(item.updateStatus) || item.updateStatus === 'ok') return true;
  }
  const installedVer = item.installedVersion || item.version;
  const latestVer = item.latestVersion;
  if (installedVer && latestVer) {
    const cmp = compareSemver(installedVer, latestVer);
    if (cmp !== null) return cmp >= 0;
  }
  return false;
}

/**
 * True when an item should display a primary `u update` action hint / footer verb.
 * Requires a runnable update command, excludes host `needs-repair` (which shows `u repair`),
 * and excludes items already verified up to date.
 *
 * @param {Record<string, any> | null | undefined} item
 * @param {Record<string, any> | null | undefined} [state]
 * @returns {boolean}
 */
export function canOfferPrimaryUpdate(item, state = null) {
  if (!item || typeof item !== 'object') return false;
  if (item.kind === 'wsl-harness') {
    return Boolean(item.harness?.updateLabel) && !isItemAlreadyUpToDate(item, state);
  }
  if (item.itemKind === 'app' || item.itemKind === 'mcp' || item.itemKind === 'skill') return false;
  if (item.itemKind === 'lsp') {
    return Boolean(item.lsp?.updateTarget?.updateAction?.cmd) && !isItemAlreadyUpToDate(item, state);
  }
  return item.health !== 'needs-repair' && Boolean(item.updateAction?.cmd) && !isItemAlreadyUpToDate(item, state);
}

/**
 * Inspector action hint array (0 or 1 item) for a WSL harness row.
 * @param {Record<string, any> | null | undefined} item
 * @param {Record<string, any> | null | undefined} [state]
 * @returns {Array<{ key: string, label: string, short?: string }>}
 */
export function getWslUpdateHint(item, state = null) {
  if (canOfferPrimaryUpdate(item, state)) return [{ key: 'u', label: 'update in WSL', short: 'update' }];
  return [];
}

/**
 * Inspector action hint array (0 or 1 item) for a Utility row.
 * @param {Record<string, any> | null | undefined} item
 * @param {Record<string, any> | null | undefined} [state]
 * @returns {Array<{ key: string, label: string, short?: string, style?: (s: string) => string }>}
 */
export function getUtilityUpdateHint(item, state = null) {
  if (item?.itemKind !== 'utility') return [];
  if (item.health === 'needs-repair') return [{ key: 'u', label: 'repair' }];
  if (canOfferPrimaryUpdate(item, state)) return [{ key: 'u', label: 'update' }];
  return [];
}

/**
 * Footer primary verb for the Installed -> WSL view.
 * @param {Record<string, any> | null | undefined} cur
 * @param {Record<string, any> | null | undefined} [state]
 * @returns {[string, string]}
 */
export function getWslFooterVerb(cur, state = null) {
  if (cur?.kind === 'wsl-harness' && canOfferPrimaryUpdate(cur, state)) return ['u', 'update'];
  return ['w', 'scan'];
}

/**
 * Clear non-error notice shown when pressing `u` on an already-up-to-date tool (#931).
 * @param {Record<string, any> | null | undefined} item
 * @returns {string}
 */
export function formatAlreadyUpToDateNotice(item) {
  const target = item?.kind === 'wsl-harness' ? item.harness : item;
  const name = sanitizeText(String(target?.name || target?.id || 'This tool')).trim() || 'This tool';
  const rawVer = target?.installedVersion || target?.version || '';
  const ver = sanitizeText(String(rawVer)).trim();
  const verPart = ver && ver !== '—' && ver !== '?' && ver !== 'unknown' ? ` (${ver})` : '';
  return `${name} is already up to date${verPart}`;
}

/**
 * Build an Enter-menu update action: primary when outdated/unverified, repair when needs-repair,
 * or tucked under `More options` (non-promotable) as `Force update / check for updates` when current.
 *
 * @param {{
 *   item: Record<string, any>,
 *   state?: Record<string, any> | null,
 *   render?: () => void,
 *   primaryLabel: string,
 *   repairLabel?: string,
 *   hint?: string,
 *   run: (cancelIfChanged?: () => boolean) => any,
 * }} opts
 * @returns {{ label: string, hint?: string, tier?: 'primary' | 'more', noPromote?: boolean, run: () => any }}
 */
export function buildGatedUpdateMenuAction({ item, state = null, render = undefined, primaryLabel, repairLabel, hint, run }) {
  const target = item?.kind === 'wsl-harness' ? item.harness : item;
  run = withVersionWarning(item, state, run, render);
  if (target?.health === 'needs-repair') {
    return { label: repairLabel || 'Repair & verify', hint, run };
  }
  if (isItemAlreadyUpToDate(item, state)) {
    return { label: FORCE_UPDATE_LABEL, hint, tier: 'more', noPromote: true, run };
  }
  return { label: primaryLabel, hint, run };
}

/**
 * Build the Enter-menu update/repair action for a WSL harness row (or null when manual & already current).
 * @param {{
 *   item: Record<string, any>,
 *   state?: Record<string, any> | null,
 *   render?: () => void,
 *   runInModal: (...args: any[]) => any,
 *   updateWslHarness: (...args: any[]) => any,
 *   setNotice: (level: string, text: string) => any,
 * }} opts
 */
export function buildWslUpdateMenuAction({ item, state = null, render = undefined, runInModal, updateWslHarness, setNotice }) {
  if (!item?.harness?.updateLabel) {
    const note = item?.harness?.updateNote || 'No update command is known for this install.';
    if (isItemAlreadyUpToDate(item, state)) return null;
    return { label: 'Update manually', hint: note, run: () => setNotice('info', note) };
  }
  return buildGatedUpdateMenuAction({
    item,
    state, render,
    primaryLabel: 'Update harness in WSL',
    repairLabel: 'Update harness in WSL',
    hint: item.harness.updateLabel,
    run: cancelIfChanged =>
      runInModal(
        `Updating ${item.harness.name} in WSL (${item.distro.name})`,
        (onLine, signal) => withMutationApproval(updateWslHarness)(item.harness, onLine, { signal, cancelIfChanged }),
        {
          actionLabel: `Updating ${item.harness.name} in WSL (${item.distro.name})`,
          commandLabel: item.harness.updateLabel || null,
          beforeVersion: item.harness.installedVersion || item.harness.version || null,
          versionTarget: { kind: 'wsl', distro: item.distro.name, id: item.harness.id, name: item.harness.name },
        }
      ),
  });
}

/**
 * Build the Enter-menu update/repair action for an Installed CLI/TUI harness or Utility (or null if none).
 * @param {{
 *   item: Record<string, any>,
 *   state?: Record<string, any> | null,
 *   render?: () => void,
 *   runInModal: (...args: any[]) => any,
 *   updateHostHarness: (...args: any[]) => any,
 *   repairHostHarness: (...args: any[]) => any,
 *   confirmApplyDoctorItemFix?: (item: any) => any,
 *   onBeforeHostUpdate?: ((item: Record<string, any>) => Promise<boolean> | boolean) | null,
 * }} opts
 */
export function buildHostUpdateMenuAction({ item, state = null, render = undefined, runInModal, updateHostHarness, repairHostHarness, confirmApplyDoctorItemFix, onBeforeHostUpdate = null }) {
  if (!item) return null;
  const isUtility = item.itemKind === 'utility';
  const beforeVersion = isUtility ? item.version || item.installedVersion || null : item.installedVersion || null;
  const extraOpts = isUtility ? { invalidates: { bucket: 'utilities', ids: [item.id] } } : {};
  const versionTarget = { kind: isUtility ? 'utility' : 'harness', id: item.id, name: item.name };
  if (item.health === 'needs-repair') {
    return {
      label: 'Repair & verify',
      hint: item.repairAction?.label || 'repair',
      run: () => item.repairAction?.localNpmRepair ? confirmApplyDoctorItemFix?.(npmRepairFinding(item)) :
        runInModal(
          `Repairing ${item.name}`,
          (onLine, signal) => repairHostHarness(item, onLine, { runDoctorAfter: true, signal }),
          {
            actionLabel: `Repairing ${item.name}`,
            commandLabel: item.repairAction?.label || null,
            beforeVersion,
            versionTarget,
            ...extraOpts,
          }
        ),
    };
  }
  if (!item.updateAction?.cmd) return null;
  return buildGatedUpdateMenuAction({
    item,
    state, render,
    primaryLabel: isUtility ? 'Update utility' : 'Update harness',
    hint: item.updateAction.label,
    run: async cancelIfChanged => {
      if (typeof onBeforeHostUpdate === 'function' && (await onBeforeHostUpdate(item))) return;
      return runInModal(`Updating ${item.name}`, (onLine, signal) => withMutationApproval(updateHostHarness)(item, onLine, { signal, cancelIfChanged }), {
        actionLabel: `Updating ${item.name}`,
        commandLabel: item.updateAction.label,
        beforeVersion,
        allowScriptsPrefix: item.updateAction?.cwd || item.packageDir || null,
        versionTarget,
        ...extraOpts,
      });
    },
  });
}

// Capture the action by value. Refreshes can replace a row or change it in place.
function updateIdentity(row) {
  return JSON.stringify([row.id, row.distro, row.activePath, row.realPath, row.packageDir, row.npmPrefix,
    row.packageManager, row.packageName, row.npmPackage, row.updateAction, row.updateOwner, row.updateLabel,
    row.updateAction?.cmd ? null : row.defaultInstall, row.fixArchAction, row.health === 'needs-repair', row.repairAction, row.installed !== false, !!row.ignored, row.pinnedVersion]);
}

export function changedUpdateGuard(state, targets, render) {
  const checks = targets.map(item => {
    const guest = item.kind === 'wsl-harness';
    const row = guest ? item.harness : item;
    const distro = item.distro?.name || row.distro;
    const expected = updateIdentity(row);
    const id = row.id;
    return () => {
      if (!state) return false;
      const scans = state.wslScans;
      const scan = guest && (scans instanceof Map ? scans.get(distro) : scans?.[distro]);
      const rows = guest ? scan?.harnesses : item.itemKind === 'utility' ? state.utilities : state.harnesses;
      const live = rows?.find(h => h.id === id);
      if (rows || (guest && scans)) return !live || expected !== updateIdentity(live) || expected !== updateIdentity(row);
      return expected !== updateIdentity(row);
    };
  });
  return () => {
    if (!checks.some(check => check())) return false;
    state.confirm = null;
    state.statusMessage = 'The update command or target changed. Select the item again.';
    render?.();
    return true;
  };
}

export function approvedUpdateGuard(state, item, render) {
  const changed = changedUpdateGuard(state, [item], render);
  const warnings = () => JSON.stringify(brokenWarnings(item, undefined, state));
  const shown = warnings();
  return () => changed() || shown !== warnings();
}

/** Pause a single update until the user acknowledges all matching releases. */
export function withVersionWarning(item, state, run, render = null) {
  if (!state) return run;
  const changed = changedUpdateGuard(state, [item], render);
  return () => {
    if (changed()) return;
    const warnings = brokenWarnings(item, undefined, state);
    if (!warnings.length) return run(approvedUpdateGuard(state, item, render));
    state.confirm = {
      title: 'Known broken version', lines: warnings.map(w => sanitizeText(w)), scrollOffset: 0,
      onConfirm: guardUpdateConfirmation(state, [item], render, guards => run(guards[0])),
    };
    render?.();
  };
}

/** Menu and batch items are snapshots. Recheck against the live inventory at each acknowledgement. */
export function guardUpdateConfirmation(state, targets, render, run) {
  const read = () => targets.flatMap(item => brokenWarnings(item, undefined, state));
  const shown = JSON.stringify(read());
  const changed = changedUpdateGuard(state, targets, render);
  return () => {
    if (changed()) return;
    const current = read();
    if (shown === JSON.stringify(current)) return run(targets.map(item => approvedUpdateGuard(state, item, render)));
    state.confirm = {
      title: 'Update warnings changed',
      lines: [
        ...targets.map(t => sanitizeText(t.harness?.name || t.name || t.id)),
        ...(current.length ? current.map(w => sanitizeText(w)) : ['No known broken versions now match.']),
        'Continue with the update?',
      ],
      scrollOffset: 0,
      onConfirm: guardUpdateConfirmation(state, targets, render, run),
    };
    render?.();
  };
}

export function npmRepairFinding(harness) {
  return { key: 'repair:' + harness.id, kind: 'repair', title: harness.name + ' needs repair', harness };
}
