// Each alias has its own stable id so moving one never silently removes another.
// Default keys double as command identifiers for the existing keypress controllers.
const definitions = {
  global: [
    ['preferences', 'P', 'Preferences'],
    ['preferencesAlt', ',', 'Preferences (alternate)'],
    ['advisor', 'W', 'Settings Advisor'],
    ['palette', ':', 'Command Palette'],
    ['paletteAlt', 'Ctrl+P', 'Command Palette (alternate)'],
    ['paletteCtrlK', 'Ctrl+K', 'Command Palette (alternate)'],
    ['help', '?', 'Help'],
    ['quit', 'q', 'Quit'],
    ['notices', 'N', 'Activity and notices'],
    ['view', 'V', 'Toggle Simple / Full View'],
    ['inspect', 'I', 'Inspect details'],
    ['inspectAlt', 'Space', 'Inspect (except Doctor)'],
    ['selfUpdate', 'Ctrl+U', 'Self-update'],
    ['bugReport', '!', 'Report a bug'],
    ['bugReportAlt', 'Ctrl+B', 'Report a bug (alternate)'],
    ['filter', '/', 'Filter list'],
    ['previous', 'k', 'Previous row'],
    ['next', 'j', 'Next row'],
    ['scrollUp', '[', 'Scroll inspector up'],
    ['scrollDown', ']', 'Scroll inspector down'],
    ['preview', 'v', 'Preview'],
    ['theme', 't', 'Choose theme'],
    ['processes', 'M', 'Running processes'],
    ['category', 'g', 'Category (except Doctor)'],
    ['sort', 's', 'Cycle sort order'],
    ['refresh', 'r', 'Refresh selected'],
    ['refreshAll', 'R', 'Refresh everything'],
    ['icons', 'n', 'Cycle icons'],
    ['mouse', 'm', 'Toggle mouse'],
  ],
  installed: [
    ['scanWsl', 'w', 'Scan WSL distro'],
    ['stopWsl', 'S', 'Stop WSL distro'],
    ['select', 'b', 'Select item'],
    ['selectAlt', '*', 'Select item (alternate)'],
    ['selectAll', 'B', 'Select outdated items'],
    ['desktop', 'a', 'Toggle desktop apps'],
    ['homepage', 'o', 'Open homepage'],
    ['launch', 'l', 'Launch'],
    ['update', 'u', 'Update or repair'],
    ['updateAll', 'U', 'Update all'],
    ['uninstall', 'X', 'Uninstall'],
    ['dedupe', 'x', 'Choose duplicate to keep'],
    ['addPath', 'p', 'Add to PATH'],
    ['doctor', 'd', 'Run Doctor'],
  ],
  discover: [
    ['select', 'b', 'Select item'],
    ['selectAlt', '*', 'Select item (alternate)'],
    ['selectAll', 'B', 'Select installable items'],
    ['subcategory', 'c', 'Next subcategory'],
    ['previousSubcategory', 'C', 'Previous subcategory'],
    ['feed', 'f', 'Cycle feed filter'],
    ['feeds', 'F', 'Manage feeds'],
    ['hideInstalled', 'H', 'Hide installed'],
    ['limit', 'L', 'Cycle category limit'],
    ['uninstall', 'X', 'Uninstall'],
    ['homepage', 'o', 'Open homepage'],
    ['install', 'i', 'Install'],
  ],
  doctor: [
    ['askAgent', 'a', 'Ask Agent'],
    ['select', 'Space', 'Select finding'],
    ['selectAllFixable', 'S', 'Select all fixable'],
    ['selectAllFixableAlt', 'Ctrl+A', 'Select all fixable (alternate)'],
    ['group', 'g', 'Pick fix group'],
    ['export', 'E', 'Export bundle'],
    ['audit', 'A', 'Audit past fixes'],
    ['fix', 'f', 'Fix selected'],
    ['fixAll', 'F', 'Fix all safe findings'],
    ['runAll', 'B', 'Run all native doctors'],
    ['copyReport', 'c', 'Copy redacted report'],
    ['prune', 'K', 'Prune cache'],
    ['open', 'o', 'Open file or native doctor'],
    ['discover', 'i', 'Find in Discover'],
    ['dedupe', 'x', 'Choose duplicate to keep'],
    ['addPath', 'p', 'Add to PATH'],
    ['remove', 'd', 'Remove duplicate'],
    ['dedupeAll', 'D', 'Remove all duplicates'],
    ['cleanOld', 'O', 'Clean old files'],
    ['cleanAll', 'C', 'Clean files and folders'],
  ],
  ecosystem: [
    ['shellProfileDiff', 'd', 'Diff shell profile'],
    ['shellProfileRestore', 'u', 'Restore shell profile'],
    ['shellProfileHistory', 'h', 'Shell profile history'],
    ['groupMcp', 'G', 'Group MCP servers'],
    ['hideUnconfigured', 'H', 'Hide unconfigured'],
    ['harness', 'b', 'Cycle harness filter'],
    ['uninstall', 'X', 'Uninstall'],
    ['open', 'o', 'Open target'],
    ['addPath', 'p', 'Add to PATH'],
    ['discover', 'i', 'Find in Discover'],
    ['skillDrift', 'f', 'Review skill drift'],
    ['category', 'e', 'Cycle category (alternate)'],
  ],
  fleet: [], // Fleet uses the global navigation, category (gold) and refresh keys.
};

export const SHORTCUTS = Object.entries(definitions).flatMap(([scope, rows]) =>
  rows.map(([action, key, label]) => ({ scope, id: scope + '.' + action, key, label }))
);
const byId = new Map(SHORTCUTS.map((row) => [row.id, row]));
export const SHORTCUT_TABS = Object.keys(definitions).filter((id) => id !== 'global');

/** Global Space and g have dedicated Doctor commands instead (#1279). */
export function shortcutsForTab(tab) {
  return SHORTCUTS.filter(({ scope, id }) => scope === tab || (scope === 'global' &&
    !(tab === 'doctor' && (id === 'global.inspectAlt' || id === 'global.category'))));
}

const tables = new Map(SHORTCUT_TABS.map((tab) => [tab, shortcutsForTab(tab)]));
const defaults = new Map([...tables].map(([tab, rows]) => [tab, new Map(rows.map((r) => [r.key, r.id]))]));

defaults.set('global', new Map(shortcutsForTab('global').map((r) => [r.key, r.id])));

/** Resolve a hint by its original command, even when two keys trade places. */
export function activeKey(state, tab, key) {
  const id = defaults.get(tab)?.get(key);
  return (id && state?.config?.keybindings?.[id]) || key;
}

// Ctrl+H/I/J/M overlap Backspace, Tab and Enter in terminal byte streams.
function validKey(key) {
  return typeof key === 'string' && (key === 'Space' || /^[!-~]$/.test(key) && !/^[1-9]$/.test(key) ||
    /^Ctrl\+[A-Z]$/.test(key) && !'CHIJMZ'.includes(key.at(-1)));
}

// Key repeat spans terminal reads. Opening a modal must not also trigger a
// write, submit, or approve action in it. Space and x retain their original defaults.
function reservedForModal(id, key) {
  if (key === 'y' || key === 'Space' || key === 'x') return true;
  if (id === 'global.bugReport' || id === 'global.bugReportAlt') {
    return ['g', 'o', 'U', 'x', 'i', 'c', 'r'].includes(key);
  }
  if (id === 'global.inspect' || id === 'global.inspectAlt') return ['a', 'c', 'B'].includes(key);
  if (id === 'ecosystem.skillDrift' || id === 'doctor.fix') return ['k', 'l', 'c'].includes(key);
  if (id === 'global.advisor') return key === 'a';
  if (id === 'global.notices') return ['X', 'c', 'C'].includes(key);
  if (id === 'global.preferences' || id === 'global.preferencesAlt') return ['r', 'l'].includes(key);
  return false;
}

/** Reject bad entries without echoing untrusted input. Recheck defaults freed by rejected overrides. */
export function checkKeybindings(raw, editedId = '') {
  /** @type {Record<string, string>} */
  const bindings = {};
  let error = '';
  if (!raw || typeof raw !== 'object' || Array.isArray(raw) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(raw))) {
    return { bindings, error: 'Expected a shortcut map.' };
  }
  for (const [id, key] of Object.entries(raw)) {
    const row = byId.get(id);
    if (!row) error ||= 'Unknown shortcut.';
    else if (key === row.key) continue;
    else if (!validKey(key)) error ||= 'Reserved or invalid key.';
    else if (reservedForModal(id, key)) error ||= 'Reserved key for modal actions.';
    else bindings[id] = key;
  }
  if (!Object.keys(bindings).length) return { bindings, error };
  for (;;) {
    const rejected = new Set();
    for (const rows of tables.values()) {
      const owners = new Map();
      for (const row of rows) {
        const key = bindings[row.id] ?? row.key;
        const prior = owners.get(key);
        if (prior) {
          const other = row.id === editedId ? prior : row;
          error ||= key + ' conflicts with ' + other.scope + ' / ' + other.label;
          for (const id of [prior.id, row.id]) if (Object.hasOwn(bindings, id)) rejected.add(id);
        }
        owners.set(key, row);
      }
    }
    if (!rejected.size) return { bindings, error };
    for (const id of rejected) delete bindings[id];
  }
}

/** Validate a single edit against the final table, including resets to an occupied default. */
export function changeShortcut(current, id, key) {
  const candidate = { ...current, [id]: key === 'default' ? byId.get(id)?.key : key };
  return checkKeybindings(candidate, id);
}

/** Convert a Node readline event to the same portable spelling used in config.json. */
export function keySpec(str, key) {
  if (key?.meta) return '';
  if (key?.ctrl) return /^[a-z]$/i.test(key.name) ? 'Ctrl+' + key.name.toUpperCase() : '';
  if (str === ' ' || key?.name === 'space') return 'Space';
  return typeof str === 'string' && str.length === 1 ? str : '';
}

/** @returns {[string, Record<string, any>]} */
export function shortcutEvent(spec, source = undefined) {
  const ctrl = spec.startsWith('Ctrl+');
  const str = ctrl ? String.fromCharCode(spec.charCodeAt(5) - 64) : spec === 'Space' ? ' ' : spec;
  const name = ctrl ? spec.slice(5).toLowerCase() : spec.toLowerCase();
  return [str, { name, ctrl, shift: !ctrl && /^[A-Z]$/.test(str), sequence: str, source }];
}

/** Translate once, after modal/filter dispatch. A vacated key must never fall through. */
export function resolveShortcut(state, tab, str, key) {
  const bindings = state.config?.keybindings;
  const spec = keySpec(str, key);
  if (!bindings || !validKey(spec)) return [str, key];
  const row = tables.get(tab)?.find((r) => (bindings[r.id] ?? r.key) === spec);
  if (!row) return null;
  return row.key === spec ? [str, key] : shortcutEvent(row.key, key?.source);
}
