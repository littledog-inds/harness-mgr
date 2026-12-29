// Check the actual key predicates, including branches hidden by earlier returns (#1279).
// A Set of final keys alone would lose the second binding.
import { shortcutsForTab, SHORTCUT_TABS } from '../../src/keybindings.js';
import fs from 'node:fs';
import { PATH_SHADOW_OPTIONS } from '../../src/tui/path-shadow.js';
import { SKILL_DRIFT_OPTIONS } from '../../src/tui/skill-drift.js';

const tui = new URL('../../src/tui/', import.meta.url);
const read = (file) => fs.readFileSync(new URL(file, tui), 'utf8').replaceAll('\r\n', '\n');

// Controllers that delegate to helpers, and mutually exclusive input modes.
const delegates = {
  doctor: ['handleDoctorBatchKeys'],
  bugReport: ['handleDoctorFixReportNav'],
  settings: ['handleSettingsModalKey', 'handleMainKey'],
  advisor: ['handleAdvisorModalKey'],
  welcome: ['handleWelcomeModalKey'],
  palette: ['handleCommandPaletteKey'],
};
const modes = {
  filter: 'handleFilterInputKeypress',
  'bugReport/errors': 'handleErrorInboxKeypress',
  'backup/prompt': 'handleBackupPromptKeypress',
  'backup/history': 'handleHistoryPaneKey',
  'backup/files': 'handleFilesPaneKey',
  'backup/diff': 'handleDiffPaneKey',
  'settings/search': 'handleSearchModeKey',
  'settings/edit': 'handleEditUrlKey',
  'settings/pins': 'handlePinPickerKey',
  'settings/ignore': 'handleIgnorePickerKey',
  'settings/reset': 'handleConfirmResetKey',
  'settings/clear': 'handleConfirmClearDataKey',
};

// Multiple sites for ONE command (e.g. fix selected, with different implementations
// per finding). Match the exact number of predicates. A new branch must fail even
// on these keys. Counts are local to the handler, never shared with global keys.
const variants = {
  handleGlobalShortcutKeypress: { escape: 4 }, // dismiss the top pending UI state
  handleInstalledTabKeypress: { u: 2 }, // update WSL or local
  handleDoctorTabKeypress: { f: 6, x: 2 }, // fix, deduplicate
  handleAboutModalKeypress: { enter: 2 }, // focused link or default
  handleActionMenuModalKeypress: { escape: 2, left: 2, right: 2 }, // More submenu
  handleConfirmModalKeypress: { up: 2, down: 2, j: 2, k: 2, enter: 2, space: 2 }, // scrollable vs short, selected button
  handleBugReportModalKeypress: { escape: 2, enter: 2 }, // edit vs preview
  handleRunModalKeypress: { escape: 2 }, // running vs done
  handleCompareModalKeypress: { j: 3, k: 3, up: 3, down: 3, enter: 2, r: 3, backspace: 2, e: 2, a: 2, home: 2, pageup: 2, pagedown: 2 },
  handleConfirmResetKey: { enter: 2, space: 2 },
  handleConfirmClearDataKey: { enter: 2, space: 2 },
  handleRowValueKey: { enter: 5, space: 5, right: 5, left: 5 },
  handleRowTriggerKey: { enter: 8, space: 8, right: 4, r: 2 },
  handleAdvisorModalKey: { enter: 3, a: 2, b: 2, backspace: 2, left: 2, y: 2 },
  handleWelcomeModalKey: { up: 2, down: 2, j: 2, k: 2, left: 2, right: 2, h: 2, l: 2, '[': 2, ']': 2 },
};

// Each || starts a new alternative at the current nesting level. Record the
// alternative containing the key at every enclosing level, so a Ctrl guard can
// precede or follow a group without affecting its siblings.
function namedKeys(code) {
  const group = (opaque = false) => ({ opaque, alternatives: [{ ctrl: false, plain: false }] });
  const stack = [group()];
  const branch = (g) => g.alternatives.at(-1);
  const keys = [];
  const syntax = /(?:![ \t]*)?\(|\)|\|\||\b(?:_?key|k)\??\.ctrl\b(?:\s*([!=]==?)\s*(true|false))?|(?:\b(?:_?key|k)\??\.|(?<![.\w]))name\s*===?\s*['"](\w+)['"]|['"][^'"]*['"]/g;
  // Only invert a single boolean predicate. A compound negation can also
  // succeed because of a different condition, e.g. !(!key.ctrl && key.shift).
  const simpleNegation = /!\s*\(\s*(!\s*)?((?:_?key|k)\??\.ctrl\b(?:\s*[!=]==?\s*(?:true|false))?)\s*\)/g;
  const normalized = code.replace(simpleNegation, (_, negated, guard) => negated ? guard : '!' + guard);
  for (const match of normalized.matchAll(syntax)) {
    const [op, compare, value, key] = match;
    const current = stack.at(-1);
    if (key) keys.push({ key, guards: stack.filter((g) => !g.opaque).map(branch) });
    else if (op.endsWith('(')) {
      // Calls and negated expressions do not imply that their arguments are true.
      const prefix = normalized.slice(0, match.index).trimEnd();
      const grouping = !prefix || /(?:\bif|&&|\|\||\()$/.test(prefix);
      stack.push(group(current.opaque || op.startsWith('!') || !grouping));
    } else if (op === ')' && stack.length > 1) {
      stack.pop();
      if (current.opaque) continue;
      // Only a condition required by every alternative applies to the sibling keys.
      const parent = branch(stack.at(-1));
      if (current.alternatives.every((b) => b.ctrl)) parent.ctrl = true;
      if (current.alternatives.every((b) => b.plain)) parent.plain = true;
    } else if (op === '||') current.alternatives.push({ ctrl: false, plain: false });
    else if (op.endsWith('.ctrl') || compare) {
      let positive = compare ? (value === 'true') === compare.startsWith('=') : true;
      // Count unary operators on the guard only, excluding a possible !== comparison.
      for (let i = match.index - 1; i >= 0 && /[! \t]/.test(normalized[i]); i--) {
        if (normalized[i] === '!') positive = !positive;
      }
      branch(current)[positive ? 'ctrl' : 'plain'] = true;
    }
  }
  return keys.flatMap(({ key, guards }) => {
    if (key.length !== 1) return key === 'return' ? 'enter' : key;
    // readline lowercases key.name, even for shifted letters. Prefer str for
    // exact case. Without a proven guard, reserve both plain and Ctrl forms.
    const names = new Set();
    if (!guards.some((g) => g.ctrl)) {
      names.add(key);
      names.add(key.toUpperCase());
    }
    if (!guards.some((g) => g.plain)) names.add('Ctrl+' + key.toUpperCase());
    return [...names];
  });
}

function predicates(body) {
  const found = new Map();
  const add = (key) => found.set(key, (found.get(key) || 0) + 1);
  // Inline lookup tables, e.g. About's { c: 'copy', ... }[str].
  for (const [, table] of body.matchAll(/\{([^{}]*)\}\s*\[\s*str\s*\]/g)) {
    for (const [, key] of table.matchAll(/(?:^|,)\s*['"]?([A-Za-z0-9])['"]?\s*:/g)) add(key);
  }
  // Join continued comparisons (notably Ctrl chords) before extracting the keys.
  const lines = body
    .replace(/(?:&&|\|\||\()[ \t]*\n[ \t]*/g, (op) => op.trim() + ' ')
    .replace(/\n[ \t]*(?=&&|\|\||\))/g, ' ')
    .split('\n');
  for (const [index, line] of lines.entries()) {
    const code = line.trim();
    if (code.startsWith('//') || code.startsWith('*')) continue;
    // Re-reading the triggering key to choose a direction, label or option inside a branch.
    if (/^const (nextIdx|delta|includeDirs|targets?) = /.test(code) || (lines[index - 1]?.trim() === 'const okMsg =' && code.startsWith('str '))) continue;
    for (const [, key] of code.matchAll(/(?:\bstr\s*===?\s*|\bcase\s+)['"`]([^'"\\])['"`]/g)) {
      if (key === ' ' && code.includes("'space'")) continue;
      add(key === ' ' ? 'space' : key);
    }
    if (code.includes('name')) for (const key of namedKeys(code)) add(key);
    for (const [, key] of code.matchAll(/\bis(Up|Down|Left|Right|Enter|Backspace|Escape|Space)Key\(/g)) add(key.toLowerCase());
    if (code.includes('/^[1-9]$/.test(str)')) for (const digit of '123456789') add(digit);
    if (code.includes("str >= '1' && str <= '5'")) for (const digit of '12345') add(digit);
    if (code.includes("['1', '2', '3'].indexOf(str")) for (const digit of '123') add(digit);
  }
  return found;
}

export function checkShortcutUniqueness(readSource = read, onScope = undefined) {
  const handlers = new Map();
  const violations = [];
  const report = (message) => violations.push({ rule: 'shortcut-uniqueness', message: 'docs/tui-style-guide.md §7: ' + message });
  const files = fs.readdirSync(new URL('keypress/', tui), { withFileTypes: true })
    .filter((entry) => entry.isFile() && entry.name.endsWith('.js')).map((entry) => 'keypress/' + entry.name);
  for (const file of [...files, 'settings/keys.js', 'settings/keys-submodals.js', 'advisor.js', 'welcome.js', 'palette.js']) {
    const source = readSource(file);
    for (const [, name, body] of source.matchAll(/^(?:export )?(?:async )?function (handle\w+)\([^\n]*\{\n([\s\S]*?)^}/gm)) {
      handlers.set(name, body);
    }
  }
  const scopes = new Map();
  const covered = new Set(['handleLifecycleKeypress']);
  for (const [, id, handler] of readSource('keypress.js').matchAll(/\[['"](\w+)['"],\s*(handle\w+Keypress)\]/g)) {
    if (scopes.has(id)) report(`duplicate shortcut scope ${id}`);
    scopes.set(id, [handler, ...(delegates[id] || [])]);
  }
  for (const [id, handler] of Object.entries(modes)) scopes.set(id, [handler]);
  // The category rail returns before row navigation. Value and trigger rows
  // share navigation but consume activation keys for disjoint row kinds.
  const settings = scopes.get('settings');
  if (settings) {
    scopes.delete('settings');
    scopes.set('settings/categories', [...settings, 'handleCategoryRailKey']);
    scopes.set('settings/values', [...settings, 'handleMainRowNavKey', 'handleRowValueKey']);
    scopes.set('settings/triggers', [...settings, 'handleMainRowNavKey', 'handleRowTriggerKey']);
  }

  for (const [id, names] of scopes) {
    const owners = new Map();
    const bind = (key, command) => {
      const prior = owners.get(key);
      if (prior && prior !== command) report(`${id}: duplicate shortcut [${key}] in ${prior} and ${command}`);
      owners.set(key, command);
    };
    // Lifecycle, suspend and hover run before filter, modal and tab dispatch.
    for (const key of ['Ctrl+C', 'Ctrl+Z', 'f6']) bind(key, 'input');
    if (names[0].endsWith('TabKeypress')) {
      names.unshift('handleGlobalShortcutKeypress', 'handleNavigationKeypress', 'handleViewKeypress');
    }
    if (id.startsWith('backup') && id !== 'backup/prompt') {
      names.push('handleSharedTimeMachineKey');
      if (id !== 'backup') for (const key of ['escape', 'q']) bind(key, 'close backup');
    }
    const options = id === 'pathShadow' ? PATH_SHADOW_OPTIONS : id === 'skillDrift' ? SKILL_DRIFT_OPTIONS : [];
    for (const { key, id: action } of options) if (key !== 'Esc') bind(key, action);
    for (const name of names) {
      covered.add(name);
      const body = handlers.get(name);
      if (!body) { report(`${id}: missing shortcut handler ${name}`); continue; }
      const keys = predicates(body);
      for (const [key, expected] of Object.entries(variants[name] || {})) {
        if ((keys.get(key) || 0) < expected) report(`${id}: stale [${key}] shortcut variants in ${name}`);
      }
      for (const [key, count] of keys) {
        if (count > 1 && variants[name]?.[key] !== count) report(`${id}: duplicate shortcut [${key}] (${count} sites in ${name})`);
        if (name === 'handleGlobalShortcutKeypress' && key === 'space' && id === 'doctor' && body.includes("getTabId(state.tab, state) !== 'doctor'")) continue;
        if (name === 'handleViewKeypress') {
          if (key === 'g' && id === 'doctor' && body.includes("str === 'g' && getTabId(state.tab, state) !== 'doctor'")) continue;
          if (key === 'e' && id !== 'ecosystem' && body.includes("str === 'e' && getTabId(state.tab, state) === 'ecosystem'")) continue;
        }
        // Standalone Welcome and Advisor also route Ctrl+C to the same quit action.
        if (key === 'Ctrl+C' && ['handleWelcomeModalKey', 'handleAdvisorModalKey'].includes(name)) continue;
        // Both selected and batch fixes use f.
        if (name === 'handleDoctorBatchKeys' && key === 'f') bind(key, 'handleDoctorTabKeypress');
        else bind(key, name);
      }
    }
    onScope?.(id, [...owners.keys()]);
    if (SHORTCUT_TABS.includes(id)) {
      const registered = new Set();
      for (const { key } of shortcutsForTab(id)) {
        const token = key === 'Space' ? 'space' : key;
        if (registered.has(token)) report(`${id}: duplicate shortcut [${token}] in registry`);
        if (!owners.has(token)) report(`${id}: no handler for [${token}]`);
        registered.add(token);
      }
      for (const key of owners.keys()) {
        if (key === 'Ctrl+C' || key === 'Ctrl+Z' || /^[1-9]$/.test(key)) continue;
        if ((key.length === 1 || key.startsWith('Ctrl+') || key === 'space') && !registered.has(key)) {
          report(`${id}: unregistered shortcut [${key}]`);
        }
      }
    }
  }
  for (const [name, body] of handlers) {
    if (!covered.has(name) && predicates(body).size) report(`missing shortcut scope for ${name}`);
  }
  return violations;
}
