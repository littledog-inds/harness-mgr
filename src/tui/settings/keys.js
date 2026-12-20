import { editShortcut, captureShortcut } from '../settings-shortcuts.js';
import { generateEnvironmentId } from '../../config.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import {
  SETTINGS_CATEGORIES,
  ensureUiSnapshot,
  formatDensity,
  formatDiscoverLimit,
  formatNetworkTimeout,
  formatTriBool,
  formatTriInspector,
  formatViewMode,
  getClampedCategoryIdx,
} from './schema.js';
import { getVisibleSettingsRows } from './rows.js';
import { syncMainScroll } from './layout.js';
import {
  cycleEnumValue,
  handleConfirmClearDataKey,
  handleConfirmResetKey,
  handleEditUrlKey,
  handleIgnorePickerKey,
  handlePinPickerKey,
  handleSearchModeKey,
  isBackspaceKey,
  isEscapeKey,
  isSpaceKey,
} from './keys-submodals.js';

function resetSingleSetting(sm, row, callbacks) {
  if (!row || !row.resetPatch) {
    if (row?.kind === 'locked') {
      callbacks?.onNotice?.('info', 'Installed tab is always visible');
    }
    return true;
  }
  const hasClearableOverride = Boolean((row.isCliOverride || row.isSessionOverride) && !row.overrideLocked);
  if (!row.modified && !hasClearableOverride) {
    callbacks?.onNotice?.('info', `${row.label} is already at default`);
    return true;
  }

  if (row.kind === 'tri-bool') {
    const ui = ensureUiSnapshot(sm);
    if (row.uiTab) {
      ui.tabs[row.uiTab] = null;
      callbacks?.onSavePatch?.({ ui: { tabs: { [row.uiTab]: null } } });
    } else if (row.uiField) {
      ui[row.uiField] = null;
      callbacks?.onSavePatch?.({ ui: { [row.uiField]: null } });
    }
    callbacks?.onNotice?.('ok', `Reset ${row.label} to Auto`);
    return true;
  }

  if (row.kind === 'tri-inspector') {
    const ui = ensureUiSnapshot(sm);
    ui.inspectorMode = null;
    callbacks?.onSavePatch?.({ ui: { inspectorMode: null } });
    callbacks?.onNotice?.('ok', `Reset ${row.label} to Auto`);
    return true;
  }

  if (row.kind === 'pin-picker') {
    sm.configSnapshot.pinnedVersions = {};
    callbacks?.onSavePatch?.({ pinnedVersions: {} });
    callbacks?.onNotice?.('ok', 'Cleared all pinned versions');
    return true;
  }

  if (row.kind === 'ignore-picker') {
    sm.configSnapshot.ignoredHarnesses = [];
    callbacks?.onSavePatch?.({ ignoredHarnesses: [] });
    callbacks?.onNotice?.('ok', 'Cleared all ignored harnesses');
    return true;
  }

  if (row.kind === 'url') {
    sm.configSnapshot[row.key] = null;
    callbacks?.onSavePatch?.({ [row.key]: null });
    callbacks?.onNotice?.('ok', row.key === 'knowledgeUrl' ? 'Knowledge URL reset to default' : 'Registry URL reset to default');
    return true;
  }

  sm.configSnapshot[row.key] = Object.hasOwn(row.resetPatch, row.key) ? row.resetPatch[row.key] : row.defaultValue;
  if (row.key === 'viewMode' && sm.sessionOverrides?.viewMode) {
    sm.sessionOverrides = { ...sm.sessionOverrides, viewMode: null, viewModeSource: null };
  }
  if (row.key === 'icons' && (sm.sessionOverrides?.icons || sm.sessionOverrides?.iconOverride)) {
    sm.sessionOverrides = { ...sm.sessionOverrides, icons: null, iconOverride: null, iconsSource: null, iconsCleared: true };
  }
  if (row.key === 'mouse' && typeof sm.sessionOverrides?.mouse === 'boolean') {
    sm.sessionOverrides = { ...sm.sessionOverrides, mouse: null, mouseSource: null };
  }
  if (row.key === 'theme' && sm.sessionOverrides?.theme) {
    sm.sessionOverrides = { ...sm.sessionOverrides, theme: null, themeSource: null };
  }
  callbacks?.onSavePatch?.({ ...row.resetPatch });
  callbacks?.onNotice?.('ok', `Reset ${row.label} to default`);
  return true;
}

function handleCategoryRailKey(sm, str, key) {
  const catCount = SETTINGS_CATEGORIES.length;
  const curCat = getClampedCategoryIdx(sm);
  if (isUpKey(key) || str === 'k') {
    sm.categoryIdx = Math.max(0, curCat - 1);
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.categoryIdx = Math.min(catCount - 1, curCat + 1);
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }
  if (key?.name === 'home') {
    sm.categoryIdx = 0;
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }
  if (key?.name === 'end') {
    sm.categoryIdx = catCount - 1;
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }
  if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key) || str === 'l') {
    sm.focusPane = 'items';
    return true;
  }
  return true;
}

function handleMainRowNavKey(sm, str, key, rowCount, opts) {
  if (isUpKey(key) || str === 'k') {
    sm.selected = Math.max(0, (sm.selected || 0) - 1);
    syncMainScroll(sm, rowCount, opts);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.selected = Math.min(rowCount - 1, (sm.selected || 0) + 1);
    syncMainScroll(sm, rowCount, opts);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.selected = Math.max(0, (sm.selected || 0) - 5);
    syncMainScroll(sm, rowCount, opts);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.selected = Math.min(rowCount - 1, (sm.selected || 0) + 5);
    syncMainScroll(sm, rowCount, opts);
    return true;
  }
  if (key?.name === 'home') {
    sm.selected = 0;
    syncMainScroll(sm, rowCount, opts);
    return true;
  }
  if (key?.name === 'end') {
    sm.selected = rowCount - 1;
    syncMainScroll(sm, rowCount, opts);
    return true;
  }
  return false;
}

function handleRowValueKey(sm, row, str, key, callbacks) {
  if (row.kind === 'locked') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isLeftKey(key) || isRightKey(key)) {
      callbacks?.onNotice?.('info', 'Installed tab is always visible');
    }
    return true;
  }

  if (row.kind === 'boolean') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isLeftKey(key) || isRightKey(key)) {
      const useEffective = Boolean(
        row.isSessionOverride && !row.overrideLocked && typeof row.effectiveValue === 'boolean'
      );
      const baseVal = useEffective ? row.effectiveValue : Boolean(sm.configSnapshot[row.key]);
      const nextVal = !baseVal;
      sm.configSnapshot[row.key] = nextVal;
      if (row.key === 'mouse' && typeof sm.sessionOverrides?.mouse === 'boolean') {
        sm.sessionOverrides = { ...sm.sessionOverrides, mouse: null, mouseSource: null };
      }
      callbacks?.onSavePatch?.({ [row.key]: nextVal });
      callbacks?.onNotice?.('ok', `${row.label}: ${nextVal ? 'ON' : 'OFF'}`);
    }
    return true;
  }

  if (row.kind === 'tri-bool') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const nextVal = cycleEnumValue(row.options, row.value, forward ? 1 : -1);
      const ui = ensureUiSnapshot(sm);
      if (row.uiTab) {
        ui.tabs[row.uiTab] = nextVal;
        callbacks?.onSavePatch?.({ ui: { tabs: { [row.uiTab]: nextVal } } });
      } else if (row.uiField) {
        ui[row.uiField] = nextVal;
        callbacks?.onSavePatch?.({ ui: { [row.uiField]: nextVal } });
      }
      callbacks?.onNotice?.('ok', `${row.label}: ${formatTriBool(nextVal, row.inheritedDefault)}`);
    }
    return true;
  }

  if (row.kind === 'tri-inspector') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const nextVal = cycleEnumValue(row.options, row.value, forward ? 1 : -1);
      const ui = ensureUiSnapshot(sm);
      ui.inspectorMode = nextVal;
      callbacks?.onSavePatch?.({ ui: { inspectorMode: nextVal } });
      callbacks?.onNotice?.('ok', `${row.label}: ${formatTriInspector(nextVal, row.inheritedDefault)}`);
    }
    return true;
  }

  if (row.kind === 'enum') {
    const forward = isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key);
    const backward = isLeftKey(key);
    if (forward || backward) {
      const useEffective = Boolean(
        (row.isCliOverride || row.isSessionOverride) && !row.overrideLocked && row.effectiveValue !== undefined
      );
      const currentVal = useEffective ? row.effectiveValue : row.value;
      const nextVal = cycleEnumValue(row.options, currentVal, forward ? 1 : -1);
      sm.configSnapshot[row.key] = row.key === 'askAgent' && nextVal === 'prompt' ? null : nextVal;
      if (row.key === 'viewMode' && sm.sessionOverrides?.viewMode) {
        sm.sessionOverrides = { ...sm.sessionOverrides, viewMode: null, viewModeSource: null };
      }
      if (row.key === 'icons' && (sm.sessionOverrides?.icons || sm.sessionOverrides?.iconOverride)) {
        sm.sessionOverrides = { ...sm.sessionOverrides, icons: null, iconOverride: null, iconsSource: null, iconsCleared: true };
      }
      callbacks?.onSavePatch?.({ [row.key]: sm.configSnapshot[row.key] });
      const labelVal =
        row.key === 'discoverLimitPerCategory'
          ? formatDiscoverLimit(nextVal)
          : row.key === 'networkTimeout'
            ? formatNetworkTimeout(nextVal)
            : row.key === 'viewMode'
              ? formatViewMode(nextVal)
              : row.key === 'density'
                ? formatDensity(nextVal)
                : String(nextVal);
      callbacks?.onNotice?.('ok', `${row.label}: ${labelVal}`);
    }
    return true;
  }

  return false;
}

function handleRowTriggerKey(sm, row, str, key, callbacks) {
  if (row.kind === 'theme') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      callbacks?.onOpenThemeSelector?.();
    }
    return true;
  }

  if (row.kind === 'url') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.urlKey = row.key;
      sm.mode = 'edit-url';
      // Never prefill with the raw saved URL so embedded userinfo/query credentials remain masked
      sm.inputBuffer = '';
      sm.inputError = null;
      return true;
    }
    if (str === 'r') {
      return resetSingleSetting(sm, row, callbacks);
    }
    return true;
  }

  if (row.kind === 'pin-picker') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      sm.mode = 'pick-pin';
      sm.subSelected = 0;
      sm.subScrollStart = 0;
    }
    return true;
  }

  if (row.kind === 'ignore-picker') {
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      sm.mode = 'pick-ignore';
      sm.subSelected = 0;
      sm.subScrollStart = 0;
    }
    return true;
  }

  if (row.kind === 'action') {
    if (row.key === 'environmentId' && str === 'r') {
      return resetSingleSetting(sm, row, callbacks);
    }
    if (isEnterKey(key, str) || isSpaceKey(key, str) || isRightKey(key)) {
      if (row.key === 'openAdvisor') {
        callbacks?.onOpenAdvisor?.();
      } else if (row.key === 'openWelcome') {
        callbacks?.onOpenWelcome?.();
      } else if (row.key === 'openAbout') {
        callbacks?.onOpenAbout?.();
      } else if (row.key === 'environmentId') {
        const nextId = generateEnvironmentId();
        sm.configSnapshot = { ...sm.configSnapshot, environmentId: nextId };
        callbacks?.onSavePatch?.({ environmentId: nextId });
        callbacks?.onNotice?.('ok', 'Regenerated Environment GUID');
      }
    }
    return true;
  }

  if (row.kind === 'clear-local-data') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'confirm-clear-data';
      sm.confirmSelected = 1;
    }
    return true;
  }

  if (row.kind === 'config-file') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      callbacks?.onOpenConfigFile?.();
    }
    return true;
  }

  if (row.kind === 'reset') {
    if (isEnterKey(key, str) || isSpaceKey(key, str)) {
      sm.mode = 'confirm-reset';
      sm.confirmSelected = 1;
    }
    return true;
  }

  return true;
}

function handleMainKey(sm, str, key, callbacks, opts = {}) {
  if (sm.searchMode) {
    return handleSearchModeKey(sm, str, key, opts);
  }

  const isTwoPane = opts?.isTwoPane !== undefined ? Boolean(opts.isTwoPane) : true;
  const hasSearchQuery = Boolean(typeof sm.searchQuery === 'string' && sm.searchQuery.trim());
  if (!isTwoPane || hasSearchQuery) {
    sm.focusPane = 'items';
  }

  if (isEscapeKey(key, str)) {
    if (hasSearchQuery) {
      sm.searchQuery = '';
      sm.selected = 0;
      sm.scrollStart = 0;
      return true;
    }
    callbacks?.onClose?.();
    return true;
  }

  if (str === 'q' || str === ',') {
    callbacks?.onClose?.();
    return true;
  }

  if (str === '/') {
    sm.searchMode = true;
    sm.focusPane = 'items';
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (key?.name === 'tab' || str === '\t') {
    if (!isTwoPane || hasSearchQuery) {
      sm.focusPane = 'items';
      return true;
    }
    sm.focusPane = sm.focusPane === 'categories' ? 'items' : 'categories';
    return true;
  }

  if (str === '[' || str === ']') {
    const delta = str === '[' ? -1 : 1;
    const len = SETTINGS_CATEGORIES.length;
    sm.categoryIdx = (getClampedCategoryIdx(sm) + delta + len) % len;
    sm.searchQuery = '';
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (str === 'o') {
    callbacks?.onOpenConfigFile?.();
    return true;
  }
  if (str === 'R') {
    sm.mode = 'confirm-reset';
    sm.confirmSelected = 1;
    return true;
  }
  if (str === 't') {
    callbacks?.onOpenThemeSelector?.();
    return true;
  }

  // Category rail navigation when left pane is focused (and two-pane layout is active without search results)
  if (isTwoPane && !hasSearchQuery && sm.focusPane === 'categories') {
    return handleCategoryRailKey(sm, str, key);
  }

  const rows = getVisibleSettingsRows(sm);
  if (rows.length === 0) return true;

  if (handleMainRowNavKey(sm, str, key, rows.length, opts)) {
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.selected || 0, rows.length - 1));
  const row = rows[selIdx];
  if (!row) return true;

  const backspace = isBackspaceKey(key, str);
  if (row.categoryId === 'shortcuts') return editShortcut(sm, row, str, key, callbacks, backspace);
  if (backspace) return resetSingleSetting(sm, row, callbacks);

  if (handleRowValueKey(sm, row, str, key, callbacks)) {
    return true;
  }

  return handleRowTriggerKey(sm, row, str, key, callbacks);
}

/**
 * Dispatch keyboard input for all Preferences modal modes.
 *
 * @param {ReturnType<typeof import('./state.js').createSettingsModalState>} sm
 * @param {string | undefined} str
 * @param {import('node:readline').Key | undefined} key
 * @param {{
 *   onSavePatch?: (patch: Record<string, unknown>, expectedFields?: Record<string, unknown>) => void,
 *   onOpenThemeSelector?: () => void,
 *   onOpenConfigFile?: () => void,
 *   onOpenWelcome?: () => void,
 *   onOpenAdvisor?: () => void,
 *   onClearLocalData?: () => void,
 *   onOpenAbout?: () => void,
 *   onResetAll?: () => void,
 *   onClose?: () => void,
 *   onNotice?: (level: string, text: string) => void,
 * }} [callbacks]
 * @param {Record<string, any>} [opts]
 */
export function handleSettingsModalKey(sm, str, key, callbacks = {}, opts = {}) {
  if (!sm) return false;
  const bindings = sm.configSnapshot?.keybindings;
  switch (sm.mode) {
    case 'edit-url':
      return handleEditUrlKey(sm, str, key, callbacks);
    case 'pick-pin':
      return handlePinPickerKey(sm, str, key, callbacks, opts);
    case 'pick-ignore':
      return handleIgnorePickerKey(sm, str, key, callbacks, opts);
    case 'confirm-reset':
      return handleConfirmResetKey(sm, str, key, callbacks);
    case 'confirm-clear-data':
      return handleConfirmClearDataKey(sm, str, key, callbacks);
    case 'shortcut':
      captureShortcut(sm, str, key, callbacks);
      break;
    default:
      handleMainKey(sm, str, key, callbacks, opts);
  }
  if (bindings !== sm.configSnapshot?.keybindings) syncMainScroll(sm, getVisibleSettingsRows(sm).length, opts);
  return true;
}
