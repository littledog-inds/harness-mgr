import { SHORTCUTS, changeShortcut, keySpec } from '../keybindings.js';
import { theme } from '../ansi.js';
import { buildModalFooter, isEscapeKey } from './primitives.js';
import { isEnterKey } from './input.js';
import { clipText, padCell } from './settings-glyphs.js';

/** @param {Record<string, string>} bindings */
export function shortcutRows(bindings) {
  return SHORTCUTS.map(({ scope, label, id, key }) => {
    const section = scope[0].toUpperCase() + scope.slice(1);
    const value = bindings[id] ?? key;
    return {
      categoryId: 'shortcuts', kind: 'shortcut', key: id, section, label, value,
      defaultValue: key, displayValue: value, modified: value !== key,
      keywords: [section, value, key, 'shortcuts'],
      hint: `${section} / ${label}   Active [${value}]   Default [${key}]`,
    };
  });
}

export function filterShortcuts(rows, query) {
  const words = query.split(/\s+/);
  return rows.filter((r) => r.categoryId === 'shortcuts' && words.every((word) => {
    if (query.length === 1) return r.value === word || r.defaultValue === word;
    return [r.label, r.section, r.key, r.displayValue, r.defaultValue].some((v) =>
      typeof v === 'string' && v.toLowerCase().includes(word.toLowerCase()));
  }));
}

export function shortcutCells(row, width) {
  const label = row.section + ' / ' + row.label;
  const caps = padCell(theme.keyCap(row.value), 10) + theme.muted('Default ') + theme.keyCap(row.defaultValue);
  return padCell(label, width - 27) + caps;
}

export function shortcutFooter(sm, width, row) {
  const prompt = sm.mode === 'shortcut' && sm.shortcutPrompt;
  const cap = (key) => theme.keyCap(key);
  if (!prompt && row.kind === 'shortcut-reset') {
    return buildModalFooter([` ${cap('Enter')} Reset all shortcuts  ${cap('Esc')} Close`], width, clipText);
  }
  if (!prompt) return buildModalFooter([
    ` ${cap('Enter')} Rebind  ${cap('r/Bksp')} Reset  ${cap('/')} Find  ${cap('Esc')} Close`,
    ` ${cap('Enter')} Edit  ${cap('r')} Reset  ${cap('Esc')} Close`,
  ], width, clipText);
  const text = prompt?.error || (prompt?.reset
    ? 'Reset all shortcuts? [y] Yes  [n/Esc] Cancel'
    : 'Press a new key, or Esc to cancel');
  return buildModalFooter([' ' + theme.warn(text)], width, clipText);
}

function save(sm, callbacks, bindings) {
  const previous = sm.configSnapshot.keybindings;
  sm.shortcutPrompt = null;
  sm.mode = 'main';
  sm.configSnapshot.keybindings = bindings;
  // The normal Preferences callback snapshots config.json and reloads it on failure.
  callbacks.onSavePatch?.({ keybindings: bindings }, { keybindings: previous });
  callbacks.onNotice?.('ok', 'Shortcuts saved');
}

export function editShortcut(sm, row, str, key, callbacks, backspace) {
  const reset = row.key === 'keybindings';
  if (!reset && (backspace || str === 'r')) {
    if (!row.modified) return true;
    const result = changeShortcut(sm.configSnapshot.keybindings, row.key, 'default');
    if (result.error) callbacks.onNotice?.('warn', result.error);
    else save(sm, callbacks, result.bindings);
  } else if (isEnterKey(key, str)) {
    sm.mode = 'shortcut';
    sm.shortcutPrompt = { id: row.key, reset };
  }
  return true;
}

export function captureShortcut(sm, str, key, callbacks) {
  const prompt = sm.shortcutPrompt;
  if (isEscapeKey(key, str) || (prompt.reset && str === 'n')) {
    sm.shortcutPrompt = null;
    sm.mode = 'main';
  } else if (prompt.reset) {
    if (str === 'y' && !key?.ctrl && !key?.meta) save(sm, callbacks, {});
  } else {
    const result = changeShortcut(sm.configSnapshot.keybindings, prompt.id, keySpec(str, key));
    if (result.error) prompt.error = result.error + '  [Esc] Cancel';
    else save(sm, callbacks, result.bindings);
  }
  return true;
}
