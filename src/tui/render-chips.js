// Row 1 status chips for the main TUI screen (#754). Simple View keeps the strip quiet: it shows only
// actionable alerts (updates, doctor findings, REMOTE) and one subtle healthy mark. Full View, or any
// header chip turned on in Preferences, keeps the full telemetry strip.

import os from 'node:os';
import { BREAKPOINTS } from './layout.js';
import { IS_WIN, getPlatformLabel } from '../platform.js';
import { formatBytes } from '../updater.js';
import { theme, icons, getTheme } from '../ansi.js';
import {
  getActionableDoctorSummary,
  shouldShowSimpleDoctorAlert,
  canQuickJumpSimpleDoctor,
  getDesktopList,
} from './lists.js';

/** Chip ids in the order they are dropped when Row 1 is too narrow (least important first). */
export const TOP_CHIP_DROP_ORDER = Object.freeze([
  'theme',
  'ram',
  'platform',
  'wsl',
  'installed',
  'healthy',
  'doctor',
  'updates',
]);

/**
 * True when Row 1 shows only actionable alerts (Simple View with no header chip opted in).
 * @param {Record<string, any>} effectiveUi
 * @returns {boolean}
 */
export function isQuietTopChrome(effectiveUi) {
  if (effectiveUi?.viewMode !== 'simple') return false;
  return !(effectiveUi.showDoctorChip || effectiveUi.showWslChip || effectiveUi.showRamChip);
}

/**
 * @typedef {{ id: string, str: string, resetFilter?: boolean }} TopChipSpec
 */

/**
 * Build the Row 1 chip list (without width fitting).
 * @param {Record<string, any>} renderState
 * @param {{
 *   effectiveUi: Record<string, any>,
 *   width: number,
 *   isAscii: boolean,
 *   installedCount: number,
 *   outdatedCount: number,
 *   diagErrors: number,
 *   doctor: any[],
 *   visibleTabCount: number,
 * }} ctx
 * @returns {TopChipSpec[]}
 */
export function buildTopChipSpecs(renderState, ctx) {
  const { effectiveUi, width: W, isAscii, installedCount, outdatedCount, diagErrors, doctor, visibleTabCount } = ctx;
  const quiet = isQuietTopChrome(effectiveUi);
  /** @type {TopChipSpec[]} */
  const chips = [];
  if (!quiet) {
    const apps = renderState?.detectDesktopApps
      ? ` ${isAscii ? '|' : '·'} ${getDesktopList(renderState).length} app`
      : '';
    chips.push({ id: 'installed', str: theme.chip(`${installedCount} CLI${apps}`, theme.subtle) });
  }
  if (outdatedCount > 0) {
    chips.push({ id: 'updates', str: theme.chip(`${outdatedCount} update${outdatedCount > 1 ? 's' : ''}`, theme.warn) });
  } else if (!quiet) {
    chips.push({ id: 'updates', str: theme.chip('up to date', theme.ok) });
  }
  let doctorAlert = false;
  if (effectiveUi.showDoctorChip) {
    const canKeyJump = canQuickJumpSimpleDoctor(renderState);
    const keySuffix = canKeyJump ? ` [${visibleTabCount + 1}]` : '';
    const baseText =
      diagErrors > 0
        ? `${diagErrors} error${diagErrors > 1 ? 's' : ''}`
        : doctor.length > 0
          ? `${doctor.length} doctor`
          : 'clean';
    const chipColor = diagErrors > 0 ? theme.err : doctor.length > 0 ? theme.warn : theme.ok;
    chips.push({ id: 'doctor', resetFilter: canKeyJump, str: theme.chip(`${baseText}${keySuffix}`, chipColor) });
  } else if (effectiveUi.viewMode === 'simple' && renderState?.config?.ui?.showDoctorChip !== false) {
    const actionableDoc = getActionableDoctorSummary(renderState, doctor);
    if (shouldShowSimpleDoctorAlert(renderState, actionableDoc)) {
      doctorAlert = true;
      const hasErrors = actionableDoc.errors > 0;
      const glyph = hasErrors ? icons.error : icons.warn;
      const canKeyJump = canQuickJumpSimpleDoctor(renderState, actionableDoc);
      const key = visibleTabCount + 1;
      const label = canKeyJump && W >= BREAKPOINTS.standard
        ? `${actionableDoc.actionable} to fix ${isAscii ? '|' : '·'} ${key} Doctor`
        : `${actionableDoc.actionable} to fix${canKeyJump ? ` [${key}]` : ' in Doctor'}`;
      chips.push({
        id: 'doctor',
        resetFilter: true,
        str: theme.chip(`${glyph} ${label}`, hasErrors ? theme.err : theme.warn),
      });
    }
  }
  // A healthy mark only after a scan settles: never while loading or showing a failed scan's cache.
  if (quiet && outdatedCount === 0 && !doctorAlert && !renderState?.loading && !renderState?.inventoryStale) {
    chips.push({ id: 'healthy', str: theme.muted(`${icons.check} healthy`) });
  }
  if (W >= 92) {
    if ((renderState?.renderWin ?? IS_WIN) && effectiveUi.showWslChip && renderState?.wslInfo?.available) {
      const runningWsl = (renderState.wslInfo.distros || []).filter((d) => d?.state === 'Running').length;
      const wslRam = renderState?.processInfo?.wslVm?.running
        ? ` ${formatBytes(renderState.processInfo.wslVm.ramBytes)}`
        : '';
      chips.push({
        id: 'wsl',
        str: runningWsl > 0 ? theme.chip(`WSL ${runningWsl} on${wslRam}`, theme.ok) : theme.chip('WSL idle', theme.muted),
      });
    } else if (!(renderState?.renderWin ?? IS_WIN) && effectiveUi.viewMode === 'full') {
      chips.push({ id: 'platform', str: theme.chip(renderState?.platformLabel || getPlatformLabel(), theme.accent2) });
    }
  }
  if (W >= 106 && effectiveUi.showRamChip && renderState?.processInfo?.totalAiRamBytes > 0) {
    const totalHostGb = Math.max(1, Math.round((renderState?.processInfo?.totalHostBytes || os.totalmem()) / 1024 ** 3));
    const aiRamCompact = formatBytes(renderState.processInfo.totalAiRamBytes).replace(' GB', 'G').replace(' MB', 'M');
    chips.push({ id: 'ram', str: theme.chip(`AI ${aiRamCompact}/${totalHostGb}G`, theme.info) });
  }
  // The theme name pill moved here from Row 2 (#754); it stays opt-in (Full View default).
  if (W >= BREAKPOINTS.split && effectiveUi.showThemeHint) {
    chips.push({ id: 'theme', str: theme.chip((getTheme()?.name || 'theme').split(' ')[0], theme.muted) });
  }
  if (renderState?.remoteControl?.enabled) {
    const rc = renderState.remoteControl;
    const rcLabel = `REMOTE${rc.isLan ? ' LAN' : ''}${rc.readonly ? ' RO' : ''}`;
    chips.push({ id: 'remote', str: theme.chip(rcLabel, rc.isLan ? theme.warn : theme.accent2) });
  }
  return chips;
}
