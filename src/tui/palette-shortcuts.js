import { activeKey, shortcutsForTab } from '../keybindings.js';
// Command Palette entries for the direct hotkeys that the decluttered main footer no longer lists (#754).
// Each entry shows its key as the hint and runs that key through the normal keypress dispatcher, so the
// palette and the hotkey always do the same thing.
// It must not import state.js: state.js -> settings.js -> palette.js would form an import cycle.

import { getEcosystemItems } from './ecosystem/rows.js';

/**
 * @typedef {{ id: string, category: string, label: string, hint: string, keywords: string[], run: () => any }} ShortcutPaletteItem
 */

/** Per-tab hotkeys: [key, label, keywords]. */
const TAB_SHORTCUTS = Object.freeze({
  installed: [
    ['u', 'Update / Repair Selected Item', ['update', 'upgrade', 'repair', 'selected']],
    ['U', 'Update All Outdated', ['update', 'all', 'outdated', 'upgrade', 'bulk']],
    ['X', 'Uninstall Selected Item', ['uninstall', 'remove', 'delete', 'selected']],
  ],
  discover: [
    ['i', 'Install Selected Item', ['install', 'add', 'selected']],
    ['f', 'Cycle Discovery Feed Filter', ['feed', 'feeds', 'filter', 'source', 'cycle']],
    ['F', 'Manage Discovery Feed Subscriptions', ['feed', 'feeds', 'subscribe', 'toggle']],
    ['c', 'Cycle Sub-Category', ['category', 'subcategory', 'sub-category', 'skills', 'mcp', 'cycle']],
    ['X', 'Uninstall Selected Item', ['uninstall', 'remove', 'delete', 'selected']],
  ],
  doctor: [
    ['f', 'Fix Selected Finding', ['fix', 'repair', 'resolve', 'finding', 'doctor']],
    ['a', 'Ask Agent About Selected Finding', ['doctor', 'troubleshoot', 'handoff']],
    ['S', 'Select or Clear All Visible Fixable Findings', ['doctor', 'select all', 'batch', 'Ctrl+A']],
  ],
  ecosystem: [
    ['X', 'Uninstall Selected Item', ['uninstall', 'remove', 'delete', 'selected']],
    ['H', 'Toggle Hide Unconfigured', ['ecosystem', 'configs', 'show']],
    ['h', 'Open Shell Profile History', ['shell', 'profile', 'backup', 'time machine']],
    ['d', 'Diff Shell Profile Against Backup', ['shell', 'profile', 'diff', 'backup']],
    ['u', 'Restore Shell Profile From Backup', ['shell', 'profile', 'restore', 'backup']],
  ],
});

/**
 * Build the hotkey entries for the Command Palette.
 * @param {Record<string, any>} s TUI state.
 * @param {Record<string, any>} act Palette actions (`pressKey`, `runAllDoctors`, `copyDoctorReport`).
 * @param {string[]} visibleTabIds Tab ids in strip order (`effectiveUi.visibleTabIds`).
 * @returns {ShortcutPaletteItem[]}
 */
export function buildShortcutPaletteItems(s, act, visibleTabIds) {
  const tabId = resolvePaletteTabId(s, visibleTabIds);
  // Selection uses the canonical slot even when Ecosystem is temporarily revealed.
  const profile = tabId === 'ecosystem' ? getEcosystemItems(s)[s.selected?.[3] ?? 0]?.shell : null;
  /** @param {string} key */
  const cap = (key) => activeKey(s, tabId, key);
  const press = (key) => () => act.pressKey?.(cap(key));
  const doctor = (key) => (tabId === 'doctor' ? '' : 'Doctor ') + activeKey(s, 'doctor', key);
  /** @type {ShortcutPaletteItem[]} */
  const items = [
    {
      id: 'key:filter',
      category: 'Actions',
      label: 'Filter List (Live Search)',
      hint: cap('/'),
      keywords: ['filter', 'search', 'find', 'live', 'slash'],
      run: press('/'),
    },
    {
      id: 'key:category',
      category: 'Actions',
      label: tabId === 'doctor' ? 'Pick Doctor Fix Group' : 'Cycle Category Filter',
      hint: cap('g'),
      keywords: ['category', 'filter', 'group', 'section', 'cycle'],
      run: press('g'),
    },
    {
      id: 'key:sort',
      category: 'Actions',
      label: 'Cycle Sort Order',
      hint: cap('s'),
      keywords: ['sort', 'order', 'cycle'],
      run: press('s'),
    },
    {
      id: 'action:run-all-doctors',
      category: 'Actions',
      label: 'Run All Native Doctors',
      hint: doctor('B'),
      keywords: ['doctor', 'doctors', 'native', 'run', 'all', 'diagnostics', 'health', 'check', 'audit'],
      run: () => act.runAllDoctors?.(),
    },
    {
      id: 'action:copy-doctor-report',
      category: 'Actions',
      label: 'Copy Redacted Doctor Report',
      hint: doctor('c'),
      keywords: ['copy', 'clipboard', 'redacted', 'doctor', 'report', 'diagnostics', 'share', 'bug', 'issue'],
      run: () => act.copyDoctorReport?.(),
    },
    {
      id: 'action:audit-doctor-fixes',
      category: 'Actions',
      label: 'Audit Past Doctor Fixes',
      hint: doctor('A'),
      keywords: ['audit', 'past', 'fixes', 'superseded', 'drifted', 'rollback', 'doctor', 'activity'],
      run: () => act.auditDoctorFixes?.(),
    },
  ];
  for (const [key, label, keywords] of TAB_SHORTCUTS[tabId] || []) {
    if (tabId === 'ecosystem' && (key === 'd' || key === 'h') && !profile) continue;
    if (tabId === 'ecosystem' && key === 'u' && !profile?.drift?.snapshotId) continue;
    const hint = tabId === 'doctor' && key === 'S' ? cap('S') + ' / ' + cap('Ctrl+A') : cap(key);
    items.push({ id: `key:${tabId}:${key}`, category: 'Actions', label, hint, keywords, run: press(key) });
  }
  return items;
}

/** Show custom bindings even for commands outside the curated palette list. */
export function addCustomShortcuts(items, state, tab, actions) {
  const bindings = state.config?.keybindings;
  if (!bindings || !Object.keys(bindings).length) return items;
  const shown = new Set(items.flatMap((item) => (item.hint || '').split(' / ')));
  for (const { id, label, scope, key } of shortcutsForTab(tab)) {
    const hint = bindings[id];
    if (!hint || shown.has(hint) || id === 'installed.desktop') continue;
    // The curated shell actions above already check the selected profile and backup.
    if (scope === 'ecosystem' && ['d', 'h', 'u'].includes(key)) continue;
    if (scope === 'installed' && (state.tabFilter?.installed === 'wsl') !== ['w', 'S'].includes(key) && key !== 'u') continue;
    items.push({
      id: 'shortcut:' + id, label, category: 'Actions', hint, keywords: [scope, 'shortcut'],
      run: () => actions.pressKey?.(hint),
    });
  }
  return items;
}

/**
 * Active tab id, resolved the same way as `getTabId()` in state.js (including a temporarily revealed tab).
 * @param {Record<string, any>} s
 * @param {string[]} visibleTabIds
 * @returns {string}
 */
export function resolvePaletteTabId(s, visibleTabIds) {
  if (typeof s?.tab === 'string') return s.tab;
  const ids = Array.isArray(visibleTabIds) && visibleTabIds.length > 0 ? [...visibleTabIds] : ['installed', 'discover'];
  const temp = s?.tempRevealedTab;
  if (typeof temp === 'string' && !ids.includes(temp)) ids.push(temp);
  const idx = Number.isFinite(s?.tab) ? Math.max(0, Math.min(Math.floor(s.tab), ids.length - 1)) : 0;
  return ids[idx];
}
