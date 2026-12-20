import { knowledgeHttpsUrl, MAX_KNOWLEDGE_URL_LENGTH } from '../../knowledge-url.js';
import { DEFAULT_CONFIG } from '../../config.js';
import { segmentGraphemes } from '../../ansi.js';
import { isEnterKey, isUpKey, isDownKey, isLeftKey, isRightKey } from '../input.js';
import { isEscapeKey, isSpaceKey } from '../primitives.js';
import {
  MAX_SEARCH_QUERY_LEN,
  MAX_URL_INPUT_LEN,
  cloneConfigSnapshot,
  normalizeIgnoredList,
} from './schema.js';
import {
  redactRegistryUrl,
  sanitizeEditableText,
  sanitizeSearchPaste,
  validateRegistryUrl,
} from './validators.js';
import { getIgnorePickerItems, getPinPickerItems, getVisibleSettingsRows } from './rows.js';
import { syncMainScroll, syncSubScroll } from './layout.js';

export function cycleEnumValue(options, currentValue, delta) {
  const idx = options.indexOf(currentValue);
  if (idx >= 0) {
    return options[(idx + delta + options.length) % options.length];
  }
  // If a numeric config has a custom value outside the preset steps, snap smoothly
  if (typeof currentValue === 'number' && options.every((v) => v === null || typeof v === 'number')) {
    const positive = options.filter((v) => typeof v === 'number' && v > 0).sort((a, b) => a - b);
    // "Off the end" is the list's own sentinel (null or 0); lists without one wrap around.
    const sentinel = options.includes(null) ? null : options.includes(0) ? 0 : undefined;
    if (delta > 0) {
      const next = positive.find((v) => v > currentValue);
      return next !== undefined ? next : sentinel !== undefined ? sentinel : positive[0];
    }
    const prev = [...positive].reverse().find((v) => v < currentValue);
    return prev !== undefined ? prev : sentinel !== undefined ? sentinel : positive[positive.length - 1];
  }
  return options[0];
}

function appendUrlInput(sm, text) {
  const cleaned = sanitizeEditableText(text);
  if (!cleaned) return;
  const current = String(sm.inputBuffer || '');
  if (sm.urlKey === 'knowledgeUrl') {
    if (current.length + cleaned.length > MAX_KNOWLEDGE_URL_LENGTH) {
      sm.inputError = `Knowledge URL exceeds ${MAX_KNOWLEDGE_URL_LENGTH} characters. Press Ctrl+U to clear it.`;
      return;
    }
    sm.inputBuffer = current + cleaned;
  } else {
    sm.inputBuffer = current + cleaned.slice(0, Math.max(0, MAX_URL_INPUT_LEN - current.length));
  }
  sm.inputError = null;
}

/**
 * Handle bracketed paste events while the Preferences modal is active.
 * Edits `inputBuffer` in `edit-url` mode or `searchQuery` when `searchMode` is active;
 * safely ignored in all other modes so pasted text or newlines never trigger shortcuts.
 */
export function handleSettingsModalPaste(sm, text) {
  if (!sm || typeof text !== 'string') return false;
  if (sm.mode === 'edit-url') {
    appendUrlInput(sm, text);
    return true;
  }
  if ((!sm.mode || sm.mode === 'main') && sm.searchMode) {
    const cleaned = sanitizeSearchPaste(text);
    if (!cleaned) return true;
    const current = String(sm.searchQuery || '');
    const remaining = Math.max(0, MAX_SEARCH_QUERY_LEN - current.length);
    if (remaining > 0) {
      sm.searchQuery = current + cleaned.slice(0, remaining);
    }
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }
  return false;
}

export { isEscapeKey, isSpaceKey };

export function isBackspaceKey(key, str) {
  return key?.name === 'backspace' || str === '\x7f' || str === '\b';
}

export function isPrintableInput(str, key) {
  if (typeof str !== 'string' || str.length === 0) return false;
  if (key?.ctrl || key?.meta) return false;
  if (str.startsWith('\x1b')) return false;
  const code = str.charCodeAt(0);
  if (code < 0x20 || code === 0x7f) return false;
  return true;
}

export function handleEditUrlKey(sm, str, key, callbacks) {
  const knowledge = sm.urlKey === 'knowledgeUrl';
  const field = knowledge ? 'knowledgeUrl' : 'registryUrl';
  if (isEscapeKey(key, str)) {
    sm.mode = 'main';
    sm.inputBuffer = '';
    sm.inputError = null;
    return true;
  }

  if (isEnterKey(key, str)) {
    if (knowledge && sm.inputError) return true;
    const trimmed = String(sm.inputBuffer ?? '').trim();
    if (!trimmed) {
      sm.inputBuffer = '';
      sm.inputError = null;
      sm.mode = 'main';
      callbacks?.onNotice?.('info', knowledge ? 'Knowledge URL unchanged' : 'Registry URL unchanged');
      return true;
    }
    const res = /** @type {any} */ (validateRegistryUrl(trimmed));
    if (!res.ok) {
      sm.inputError = res.error;
      return true;
    }
    if (knowledge && !knowledgeHttpsUrl(trimmed)) {
      sm.inputError = `Use HTTPS without credentials and at most ${MAX_KNOWLEDGE_URL_LENGTH} characters after URL encoding.`;
      return true;
    }
    sm.configSnapshot[field] = res.value;
    sm.inputBuffer = '';
    sm.inputError = null;
    sm.mode = 'main';
    const safeUrl = res.value ? redactRegistryUrl(res.value) : null;
    callbacks?.onSavePatch?.({ [field]: res.value });
    callbacks?.onNotice?.(
      'ok',
      knowledge ? 'Saved custom knowledge URL' : safeUrl ? `Saved custom registry URL (${safeUrl})` : 'Reset registry URL to default'
    );
    return true;
  }

  if (key?.ctrl && key?.name === 'u') {
    sm.inputBuffer = '';
    sm.inputError = null;
    return true;
  }

  if (key?.ctrl && key?.name === 'w') {
    const cur = String(sm.inputBuffer || '');
    sm.inputBuffer = cur.replace(/[^\s/]+[/\s]*$/, '');
    sm.inputError = null;
    return true;
  }

  if (isBackspaceKey(key, str)) {
    const chars = Array.from(String(sm.inputBuffer || ''));
    chars.pop();
    sm.inputBuffer = chars.join('');
    sm.inputError = null;
    return true;
  }

  // Strictly route ALL printable characters (including q, j, k, /, r, R, o) into inputBuffer
  if (isPrintableInput(str, key)) {
    appendUrlInput(sm, str);
    return true;
  }

  return true;
}

export function handlePinPickerKey(sm, str, key, callbacks, opts = {}) {
  const items = getPinPickerItems(sm);

  if (isEscapeKey(key, str) || isLeftKey(key) || str === 'q') {
    sm.mode = 'main';
    return true;
  }

  if (items.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'home') {
    sm.subSelected = 0;
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'end') {
    sm.subSelected = items.length - 1;
    syncSubScroll(sm, items.length, opts);
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.subSelected || 0, items.length - 1));
  const item = items[selIdx];

  if (isEnterKey(key, str) || isSpaceKey(key, str)) {
    const previousPins = sm.configSnapshot.pinnedVersions;
    const nextPinned = { ...previousPins };
    if (nextPinned[item.id]) {
      delete nextPinned[item.id];
      sm.configSnapshot.pinnedVersions = nextPinned;
      callbacks?.onSavePatch?.({ pinnedVersions: nextPinned }, { pinnedVersions: previousPins });
      callbacks?.onNotice?.('ok', `Unpinned ${item.name}`);
    } else if (item.installedVersion && item.installedVersion !== 'unknown' && item.installedVersion !== '—') {
      nextPinned[item.id] = item.installedVersion;
      sm.configSnapshot.pinnedVersions = nextPinned;
      callbacks?.onSavePatch?.({ pinnedVersions: nextPinned }, { pinnedVersions: previousPins });
      callbacks?.onNotice?.('ok', `Pinned ${item.name} at v${item.installedVersion}`);
    } else {
      callbacks?.onNotice?.('warn', `${item.name} has no detected installed version to pin`);
    }
    return true;
  }

  return true;
}

export function handleIgnorePickerKey(sm, str, key, callbacks, opts = {}) {
  const items = getIgnorePickerItems(sm);

  if (isEscapeKey(key, str) || isLeftKey(key) || str === 'q') {
    sm.mode = 'main';
    return true;
  }

  if (items.length === 0) return true;

  if (isUpKey(key) || str === 'k') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (isDownKey(key) || str === 'j') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 1);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pageup') {
    sm.subSelected = Math.max(0, (sm.subSelected || 0) - 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'pagedown') {
    sm.subSelected = Math.min(items.length - 1, (sm.subSelected || 0) + 6);
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'home') {
    sm.subSelected = 0;
    syncSubScroll(sm, items.length, opts);
    return true;
  }
  if (key?.name === 'end') {
    sm.subSelected = items.length - 1;
    syncSubScroll(sm, items.length, opts);
    return true;
  }

  const selIdx = Math.max(0, Math.min(sm.subSelected || 0, items.length - 1));
  const item = items[selIdx];

  if (isEnterKey(key, str) || isSpaceKey(key, str)) {
    const previousIgnored = sm.configSnapshot.ignoredHarnesses;
    const normalizedCurrent = normalizeIgnoredList(previousIgnored);
    const targetNorm = String(item.id || '').trim().toLowerCase();
    const exists = normalizedCurrent.includes(targetNorm);
    const nextIgnored = exists
      ? normalizedCurrent.filter((id) => id !== targetNorm)
      : targetNorm
        ? [...normalizedCurrent, targetNorm]
        : normalizedCurrent;
    sm.configSnapshot.ignoredHarnesses = nextIgnored;
    callbacks?.onSavePatch?.({ ignoredHarnesses: nextIgnored }, { ignoredHarnesses: previousIgnored });
    callbacks?.onNotice?.('ok', exists ? `Unignored ${item.name}` : `Ignored ${item.name}`);
    return true;
  }

  return true;
}

export function handleConfirmResetKey(sm, str, key, callbacks) {
  if (typeof sm.confirmSelected !== 'number') sm.confirmSelected = 1;

  if (isLeftKey(key) || isUpKey(key) || str === 'h' || str === 'k') {
    sm.confirmSelected = 0;
    return true;
  }
  if (isRightKey(key) || isDownKey(key) || str === 'l' || str === 'j') {
    sm.confirmSelected = 1;
    return true;
  }
  if (key?.name === 'tab' || str === '\t') {
    sm.confirmSelected = sm.confirmSelected === 0 ? 1 : 0;
    return true;
  }

  const confirmed =
    str === 'y' || ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 0);
  if (confirmed) {
    const fresh = cloneConfigSnapshot(DEFAULT_CONFIG);
    sm.configSnapshot = fresh;
    if (sm.sessionOverrides && typeof sm.sessionOverrides === 'object') {
      const nextOverrides = { ...sm.sessionOverrides };
      if (nextOverrides.viewMode) {
        nextOverrides.viewMode = null;
        nextOverrides.viewModeSource = null;
      }
      if (nextOverrides.icons || nextOverrides.iconOverride) {
        nextOverrides.icons = null;
        nextOverrides.iconOverride = null;
        nextOverrides.iconsSource = null;
        nextOverrides.iconsCleared = true;
      }
      if (typeof nextOverrides.mouse === 'boolean') {
        nextOverrides.mouse = null;
        nextOverrides.mouseSource = null;
      }
      if (nextOverrides.theme) {
        nextOverrides.theme = null;
        nextOverrides.themeSource = null;
      }
      sm.sessionOverrides = nextOverrides;
    }
    sm.mode = 'main';
    sm.confirmSelected = 1;
    sm.searchQuery = '';
    sm.searchMode = false;
    sm.selected = 0;
    sm.scrollStart = 0;
    if (typeof callbacks?.onResetAll === 'function') {
      callbacks.onResetAll();
    } else {
      callbacks?.onSavePatch?.(cloneConfigSnapshot(DEFAULT_CONFIG));
    }
    callbacks?.onNotice?.('ok', 'Reset all settings to defaults');
    return true;
  }

  const cancelled =
    str === 'n' ||
    str === 'q' ||
    isEscapeKey(key, str) ||
    ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 1);
  if (cancelled) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    return true;
  }

  return true;
}

export function handleConfirmClearDataKey(sm, str, key, callbacks) {
  if (typeof sm.confirmSelected !== 'number') sm.confirmSelected = 1;

  if (isLeftKey(key) || isUpKey(key) || str === 'h' || str === 'k') {
    sm.confirmSelected = 0;
    return true;
  }
  if (isRightKey(key) || isDownKey(key) || str === 'l' || str === 'j') {
    sm.confirmSelected = 1;
    return true;
  }
  if (key?.name === 'tab' || str === '\t') {
    sm.confirmSelected = sm.confirmSelected === 0 ? 1 : 0;
    return true;
  }

  const confirmed =
    str === 'y' || ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 0);
  if (confirmed) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    if (typeof callbacks?.onClearLocalData === 'function') {
      callbacks.onClearLocalData();
    } else {
      callbacks?.onNotice?.('ok', 'Cleared local caches and activity log');
    }
    return true;
  }

  const cancelled =
    str === 'n' ||
    str === 'q' ||
    isEscapeKey(key, str) ||
    ((isEnterKey(key, str) || isSpaceKey(key, str)) && sm.confirmSelected === 1);
  if (cancelled) {
    sm.mode = 'main';
    sm.confirmSelected = 1;
    return true;
  }

  return true;
}

export function handleSearchModeKey(sm, str, key, opts = {}) {
  const rows = getVisibleSettingsRows(sm);

  // First Esc exits search mode and clears query without closing Preferences
  if (isEscapeKey(key, str)) {
    sm.searchQuery = '';
    sm.searchMode = false;
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  // Enter exits search input typing mode and moves focus to filtered items
  if (isEnterKey(key, str)) {
    sm.searchMode = false;
    sm.focusPane = 'items';
    if (rows.length > 0) {
      sm.selected = Math.max(0, Math.min(sm.selected || 0, rows.length - 1));
      syncMainScroll(sm, rows.length, opts);
    } else {
      sm.selected = 0;
      sm.scrollStart = 0;
    }
    return true;
  }

  if (isUpKey(key) || (key?.ctrl && key?.name === 'p')) {
    if (rows.length > 0) {
      sm.selected = Math.max(0, (sm.selected || 0) - 1);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }
  if (isDownKey(key) || (key?.ctrl && key?.name === 'n')) {
    if (rows.length > 0) {
      sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 1);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }
  if (key?.name === 'pageup') {
    if (rows.length > 0) {
      sm.selected = Math.max(0, (sm.selected || 0) - 5);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }
  if (key?.name === 'pagedown') {
    if (rows.length > 0) {
      sm.selected = Math.min(rows.length - 1, (sm.selected || 0) + 5);
      syncMainScroll(sm, rows.length, opts);
    }
    return true;
  }

  if (key?.ctrl && key?.name === 'u') {
    sm.searchQuery = '';
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (key?.ctrl && key?.name === 'w') {
    const cur = String(sm.searchQuery || '');
    sm.searchQuery = cur.replace(/\S+\s*$/, '');
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  if (isBackspaceKey(key, str)) {
    const chars = Array.from(segmentGraphemes(String(sm.searchQuery || '')));
    chars.pop();
    sm.searchQuery = chars.join('');
    sm.selected = 0;
    sm.scrollStart = 0;
    return true;
  }

  // Strictly consume ALL printable input (including q, V, Space, /, ,, R, o, t, j, k, [, ])
  if (isPrintableInput(str, key)) {
    const cleaned = sanitizeSearchPaste(str);
    if (cleaned) {
      const current = String(sm.searchQuery || '');
      const remaining = Math.max(0, MAX_SEARCH_QUERY_LEN - current.length);
      if (remaining > 0) {
        sm.searchQuery = current + cleaned.slice(0, remaining);
      }
      sm.selected = 0;
      sm.scrollStart = 0;
    }
    return true;
  }

  return true;
}
