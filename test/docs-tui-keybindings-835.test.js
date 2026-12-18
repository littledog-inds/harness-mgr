// #835: contract test ensuring TUI keybindings (keypress controllers, exported option maps,
// and the `?` Help overlay) stay in sync with docs/tui-guide.md.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getIconMode, getTheme, isColorEnabled, setColorEnabled, setIconMode, setTheme, stripAnsi } from '../src/ansi.js';
import { buildHelpOverlay } from '../src/tui/render.js';
import { SKILL_DRIFT_OPTIONS } from '../src/tui/skill-drift.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

/**
 * Normalize a key token from code, Help overlay, or docs/tui-guide.md into a canonical id.
 *
 * @param {string} raw
 * @returns {string[]}
 */
export function normalizeKeyTokens(raw) {
  const s = String(raw || '').trim();
  if (!s) return [];
  const mapped = new Map([
    ['←', ['Left']],
    ['→', ['Right']],
    ['↑', ['Up']],
    ['↓', ['Down']],
    ['<>', ['Left', 'Right']],
    ['^v', ['Up', 'Down']],
    ['left', ['Left']],
    ['right', ['Right']],
    ['up', ['Up']],
    ['down', ['Down']],
    ['tab', ['Tab']],
    ['enter', ['Enter']],
    ['return', ['Enter']],
    ['space', ['Space']],
    [' ', ['Space']],
    ['esc', ['Esc']],
    ['escape', ['Esc']],
    ['pgup', ['PgUp']],
    ['pageup', ['PgUp']],
    ['pgdn', ['PgDn']],
    ['pagedown', ['PgDn']],
    ['pgup/dn', ['PgUp', 'PgDn']],
    ['home', ['Home']],
    ['end', ['End']],
    ['1-4', ['1..4']],
    ['1..4', ['1..4']],
    ['mouse', ['Mouse']],
  ]);
  const exact = mapped.get(s.toLowerCase());
  if (exact) return exact;
  if (/^f[0-9]+$/i.test(s)) return [s.toUpperCase()];
  if (/^ctrl\+[a-z]$/i.test(s)) return [`Ctrl+${s.slice(5).toUpperCase()}`];
  if (/^[a-zA-Z]\/[a-zA-Z]$/.test(s)) return [s[0], s[2]];
  if (s === '[ ]') return ['[', ']'];
  if (s === 'j k') return ['j', 'k'];
  if (s.length === 1) return [s];
  return [s];
}

/**
 * Strip JS comments while keeping single/double-quoted string literals intact.
 *
 * @param {string} src
 */
function stripJsComments(src) {
  let out = '';
  let i = 0;
  while (i < src.length) {
    const ch = src[i];
    const next = src[i + 1];
    if (ch === '\'' || ch === '"' || ch === '`') {
      const q = ch;
      out += ch;
      i++;
      while (i < src.length) {
        const c = src[i];
        out += c;
        if (c === '\\' && i + 1 < src.length) {
          out += src[i + 1];
          i += 2;
          continue;
        }
        i++;
        if (c === q) break;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < src.length && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      i += 2;
      while (i + 1 < src.length && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') out += '\n';
        i++;
      }
      i = Math.min(src.length, i + 2);
      continue;
    }
    out += ch;
    i++;
  }
  return out;
}

/**
 * Extract handled key tokens from a TUI keypress handler JS source snippet.
 *
 * @param {string} source
 * @returns {Set<string>}
 */
export function extractHandlerKeys(source) {
  const cleaned = stripJsComments(source);
  const keys = new Set();

  for (const m of cleaned.matchAll(/\bstr\s*===\s*(?:'((?:\\.|[^'\\])+)'|"((?:\\.|[^"\\])+)")/g)) {
    const raw = m[1] ?? m[2] ?? '';
    const val = raw.replace(/\\(.)/g, '$1');
    for (const tok of normalizeKeyTokens(val)) keys.add(tok);
  }
  for (const m of cleaned.matchAll(/\bkey\??\.ctrl\s*&&\s*\(?[^;\n)]*\bkey\.name\s*===\s*['"]([a-z])['"]/g)) {
    keys.add(`Ctrl+${m[1].toUpperCase()}`);
  }
  for (const m of cleaned.matchAll(/\bkey\??\.ctrl\s*&&\s*\(([^)]+)\)/g)) {
    for (const nm of m[1].matchAll(/\bkey\.name\s*===\s*['"]([a-z])['"]/g)) {
      keys.add(`Ctrl+${nm[1].toUpperCase()}`);
    }
  }
  for (const m of cleaned.matchAll(/\bkey\??\.name\s*===\s*['"]([a-z]+|f[0-9]+)['"]/g)) {
    const name = m[1];
    // Single-letter key.name checks are paired with key.ctrl above; ignore bare letters here.
    if (name.length > 1) {
      for (const tok of normalizeKeyTokens(name)) keys.add(tok);
    }
  }
  if (/\bisEnterKey\s*\(/.test(cleaned)) keys.add('Enter');
  if (/\bisUpKey\s*\(/.test(cleaned)) keys.add('Up');
  if (/\bisDownKey\s*\(/.test(cleaned)) keys.add('Down');
  if (/\bisLeftKey\s*\(/.test(cleaned)) keys.add('Left');
  if (/\bisRightKey\s*\(/.test(cleaned)) keys.add('Right');
  if (/\/\^\[1-9\]\$\/\.test\(\s*str\s*\)/.test(cleaned)) keys.add('1..4');

  return keys;
}

/**
 * Extract one exported function body by name from a JS module so multi-handler files
 * (such as `list-modals.js`) can be inspected per modal.
 *
 * @param {string} source
 * @param {string} fnName
 */
function extractExportedFunction(source, fnName) {
  const re = new RegExp(`export\\s+(?:async\\s+)?function\\s+${fnName}\\s*\\([^)]*\\)\\s*\\{`);
  const match = re.exec(source);
  assert.ok(match, `failed to locate exported function ${fnName}`);
  let idx = match.index + match[0].length;
  let depth = 1;
  while (idx < source.length && depth > 0) {
    const ch = source[idx];
    if (ch === '{') depth++;
    else if (ch === '}') depth--;
    idx++;
  }
  return source.slice(match.index, idx);
}

/**
 * Parse key cap tokens rendered by `buildHelpOverlay()` in ASCII mode (`[key]`).
 *
 * @param {string[]} lines
 * @returns {{ globalKeys: Set<string>, tabKeys: Set<string>, footerKeys: Set<string> }}
 */
export function extractHelpOverlayKeys(lines) {
  const globalKeys = new Set();
  const tabKeys = new Set();
  const footerKeys = new Set();
  let section = 'header';

  const scanCaps = (text, target) => {
    // Handle `[[ ]]` specially before scanning generic `[...]` keycaps.
    let rest = text.replace(/\[\[\s+\]\]/g, () => {
      target.add('[');
      target.add(']');
      return ' ';
    });
    for (const m of rest.matchAll(/\[([^\]]+)\]/g)) {
      for (const tok of normalizeKeyTokens(m[1])) target.add(tok);
    }
  };

  for (const rawLine of lines) {
    const plain = stripAnsi(rawLine);
    if (/^\|\s*Navigation & Views\b/.test(plain)) {
      section = 'global';
      continue;
    }
    if (/^\|\s*Installed\s*\|/.test(plain)) {
      section = 'tabs';
      continue;
    }
    if (/^\|\s*-{4,}/.test(plain)) {
      section = 'footer';
      continue;
    }
    if (!plain.startsWith('|')) continue;
    const inner = plain.slice(1, -1);
    if (section === 'global') scanCaps(inner, globalKeys);
    else if (section === 'tabs') scanCaps(inner, tabKeys);
    else if (section === 'footer') scanCaps(inner, footerKeys);
  }

  return { globalKeys, tabKeys, footerKeys };
}

/**
 * Parse documented key tables under `## Keyboard and mouse shortcuts` in `docs/tui-guide.md`.
 *
 * @param {string} markdown
 */
export function parseTuiGuideShortcuts(markdown) {
  const lines = String(markdown || '').replace(/\r\n/g, '\n').split('\n');
  const global = new Set();
  const scopes = {
    installed: new Set(),
    installedWsl: new Set(),
    discover: new Set(),
    doctor: new Set(),
    ecosystem: new Set(),
    skillDrift: new Set(),
    outputModal: new Set(),
    processesModal: new Set(),
  };

  const extractBacktickKeys = (cell, target) => {
    const cleaned = cell.replace(/`1`\.\.`4`/g, '`1..4`');
    for (const m of cleaned.matchAll(/`([^`]+)`/g)) {
      for (const tok of normalizeKeyTokens(m[1])) target.add(tok);
    }
  };

  let section = '';
  for (const line of lines) {
    if (/^###\s+Global navigation\b/i.test(line)) {
      section = 'global';
      continue;
    }
    if (/^###\s+Tab-specific shortcuts\b/i.test(line)) {
      section = 'tabs';
      continue;
    }
    if (/^##\s+/.test(line) && !/^##\s+Keyboard and mouse shortcuts\b/i.test(line)) {
      section = '';
      continue;
    }
    if (!line.trim().startsWith('|') || /^\|\s*-+/.test(line.trim())) continue;

    const cells = line.split('|').slice(1, -1).map((c) => c.trim());
    if (section === 'global' && cells.length >= 2 && cells[0] !== 'Input') {
      extractBacktickKeys(cells[0], global);
    } else if (section === 'tabs' && cells.length >= 3 && cells[0] !== 'Tab') {
      const tabCell = cells[0];
      const keyCell = cells[1];
      if (/\bWSL\b/.test(tabCell)) {
        extractBacktickKeys(keyCell, scopes.installedWsl);
      } else {
        if (/`Installed`/.test(tabCell)) extractBacktickKeys(keyCell, scopes.installed);
        if (/`Discover`/.test(tabCell)) extractBacktickKeys(keyCell, scopes.discover);
        if (/`Doctor`/.test(tabCell)) extractBacktickKeys(keyCell, scopes.doctor);
        if (/`Ecosystem`/.test(tabCell)) extractBacktickKeys(keyCell, scopes.ecosystem);
        if (/Resolve Skill Drift/i.test(tabCell)) extractBacktickKeys(keyCell, scopes.skillDrift);
        if (/Output modal/i.test(tabCell)) extractBacktickKeys(keyCell, scopes.outputModal);
        if (/Processes modal/i.test(tabCell)) extractBacktickKeys(keyCell, scopes.processesModal);
      }
    }
  }

  return { global, scopes };
}

test('#835: ? Help overlay entries stay in sync with docs/tui-guide.md and registered keypress handlers', () => {
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  const prevTheme = getTheme()?.id || 'copper-slate';
  let helpLines;
  try {
    setColorEnabled(false);
    setIconMode('ascii');
    setTheme('copper-slate');
    helpLines = buildHelpOverlay(120, null, 36);
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
    setTheme(prevTheme);
  }

  const help = extractHelpOverlayKeys(helpLines);
  const guide = parseTuiGuideShortcuts(read('docs', 'tui-guide.md'));
  const allGuideTabKeys = new Set([
    ...guide.scopes.installed,
    ...guide.scopes.installedWsl,
    ...guide.scopes.discover,
    ...guide.scopes.doctor,
    ...guide.scopes.ecosystem,
  ]);

  assert.ok(help.globalKeys.size >= 25, `expected >= 25 global help keys, got ${help.globalKeys.size}`);
  assert.ok(help.tabKeys.size >= 20, `expected >= 20 tab help keys, got ${help.tabKeys.size}`);

  // Every global key advertised in `?` Help overlay must appear in docs/tui-guide.md Global navigation
  const missingGlobalFromGuide = [...help.globalKeys].filter((k) => !guide.global.has(k)).sort();
  assert.deepEqual(
    missingGlobalFromGuide,
    [],
    `keys shown in ? Help overlay (Navigation & Views) missing from docs/tui-guide.md Global navigation: ${missingGlobalFromGuide.join(', ')}`
  );

  // Every tab key advertised in `?` Help overlay must appear in docs/tui-guide.md Tab-specific shortcuts (or Global for b/B)
  const missingTabFromGuide = [...help.tabKeys]
    .filter((k) => !allGuideTabKeys.has(k) && !guide.global.has(k))
    .sort();
  assert.deepEqual(
    missingTabFromGuide,
    [],
    `keys shown in ? Help overlay (tabs) missing from docs/tui-guide.md: ${missingTabFromGuide.join(', ')}`
  );

  // Every footer key in `?` Help overlay (`a`, `B`, `Esc`, `?`) is handled by handleHelpModalKeypress
  const simpleModalsSrc = read('src', 'tui', 'keypress', 'simple-modals.js');
  const helpHandlerKeys = extractHandlerKeys(extractExportedFunction(simpleModalsSrc, 'handleHelpModalKeypress'));
  for (const fk of help.footerKeys) {
    assert.ok(
      helpHandlerKeys.has(fk),
      `Help overlay footer key "${fk}" is not handled with exact case by handleHelpModalKeypress`
    );
  }
});

test('#835: registered TUI keypress handlers and SKILL_DRIFT_OPTIONS stay in sync with docs/tui-guide.md', () => {
  const guide = parseTuiGuideShortcuts(read('docs', 'tui-guide.md'));

  const globalSrc = read('src', 'tui', 'keypress', 'global.js');
  const installedSrc = read('src', 'tui', 'keypress', 'installed-tab.js');
  const discoverSrc = read('src', 'tui', 'keypress', 'discover-tab.js');
  const doctorSrc = read('src', 'tui', 'keypress', 'doctor-tab.js');
  const ecosystemSrc = read('src', 'tui', 'keypress', 'ecosystem-tab.js');
  const runModalSrc = read('src', 'tui', 'keypress', 'run-modal.js');
  const listModalsSrc = read('src', 'tui', 'keypress', 'list-modals.js');

  const globalKeys = extractHandlerKeys(
    [
      read('src', 'tui', 'input-controller.js'),
      extractExportedFunction(globalSrc, 'handleGlobalShortcutKeypress'),
      extractExportedFunction(globalSrc, 'handleNavigationKeypress'),
      extractExportedFunction(globalSrc, 'handleViewKeypress'),
    ].join('\n')
  );
  const installedKeys = extractHandlerKeys(installedSrc);
  const discoverKeys = extractHandlerKeys(discoverSrc);
  const doctorKeys = extractHandlerKeys(doctorSrc);
  const ecosystemKeys = extractHandlerKeys(ecosystemSrc);
  const outputModalKeys = extractHandlerKeys(extractExportedFunction(runModalSrc, 'handleRunModalKeypress'));
  const processesModalKeys = extractHandlerKeys(extractExportedFunction(listModalsSrc, 'handleProcessesModalKeypress'));
  const skillDriftKeys = new Set(SKILL_DRIFT_OPTIONS.flatMap((o) => normalizeKeyTokens(o.key)));

  // 1. Global: code -> docs (only `e` ecosystem-only filter alias is intentionally undocumented in global table)
  const GLOBAL_CODE_ALIASES = new Set(['e']);
  const missingGlobalDocs = [...globalKeys]
    .filter((k) => !GLOBAL_CODE_ALIASES.has(k) && !guide.global.has(k))
    .sort();
  assert.deepEqual(
    missingGlobalDocs,
    [],
    `global TUI keys in src/tui/keypress/global.js missing from docs/tui-guide.md: ${missingGlobalDocs.join(', ')}`
  );

  // Global: docs -> code (allow batch keys handled on Installed+Discover, plus terminal Ctrl+Z & Mouse)
  const GLOBAL_RUNTIME_OR_SHARED = new Set(['b', '*', 'B', 'Ctrl+Z', 'Mouse']);
  const staleGlobalDocs = [...guide.global]
    .filter((k) => !globalKeys.has(k) && !GLOBAL_RUNTIME_OR_SHARED.has(k))
    .sort();
  assert.deepEqual(
    staleGlobalDocs,
    [],
    `global keys in docs/tui-guide.md not handled by src/tui/keypress/global.js: ${staleGlobalDocs.join(', ')}`
  );

  // 2. Installed tab (including WSL pill): code <-> docs
  const INSTALLED_CODE_ALIASES = new Set(['b', '*', 'B']); // batch keys documented in Global
  const installedDocAll = new Set([...guide.scopes.installed, ...guide.scopes.installedWsl]);
  const missingInstalledDocs = [...installedKeys]
    .filter((k) => !INSTALLED_CODE_ALIASES.has(k) && !installedDocAll.has(k))
    .sort();
  assert.deepEqual(
    missingInstalledDocs,
    [],
    `Installed tab keys missing from docs/tui-guide.md: ${missingInstalledDocs.join(', ')}`
  );
  const staleInstalledDocs = [...installedDocAll].filter((k) => !installedKeys.has(k)).sort();
  assert.deepEqual(staleInstalledDocs, [], `stale Installed tab keys in docs/tui-guide.md: ${staleInstalledDocs.join(', ')}`);

  // 3. Discover tab: code <-> docs
  const DISCOVER_CODE_ALIASES = new Set(['b', '*', 'B']); // batch keys documented in Global
  const missingDiscoverDocs = [...discoverKeys]
    .filter((k) => !DISCOVER_CODE_ALIASES.has(k) && !guide.scopes.discover.has(k))
    .sort();
  assert.deepEqual(
    missingDiscoverDocs,
    [],
    `Discover tab keys missing from docs/tui-guide.md: ${missingDiscoverDocs.join(', ')}`
  );
  const staleDiscoverDocs = [...guide.scopes.discover].filter((k) => !discoverKeys.has(k)).sort();
  assert.deepEqual(staleDiscoverDocs, [], `stale Discover tab keys in docs/tui-guide.md: ${staleDiscoverDocs.join(', ')}`);

  // 4. Doctor tab: code <-> docs (`v` is handled in global.js for Doctor preview and also listed in Doctor row)
  const missingDoctorDocs = [...doctorKeys].filter((k) => !guide.scopes.doctor.has(k)).sort();
  assert.deepEqual(
    missingDoctorDocs,
    [],
    `Doctor tab keys missing from docs/tui-guide.md: ${missingDoctorDocs.join(', ')}`
  );
  const staleDoctorDocs = [...guide.scopes.doctor]
    .filter((k) => !doctorKeys.has(k) && k !== 'v')
    .sort();
  assert.deepEqual(staleDoctorDocs, [], `stale Doctor tab keys in docs/tui-guide.md: ${staleDoctorDocs.join(', ')}`);

  // 5. Ecosystem tab: code <-> docs (`r` is handled in global.js for Shell Profile restore and also listed in Ecosystem row)
  const missingEcosystemDocs = [...ecosystemKeys].filter((k) => !guide.scopes.ecosystem.has(k)).sort();
  assert.deepEqual(
    missingEcosystemDocs,
    [],
    `Ecosystem tab keys missing from docs/tui-guide.md: ${missingEcosystemDocs.join(', ')}`
  );
  const staleEcosystemDocs = [...guide.scopes.ecosystem]
    .filter((k) => !ecosystemKeys.has(k) && !(k === 'r' && globalKeys.has('r')))
    .sort();
  assert.deepEqual(staleEcosystemDocs, [], `stale Ecosystem tab keys in docs/tui-guide.md: ${staleEcosystemDocs.join(', ')}`);

  // 6. Exported SKILL_DRIFT_OPTIONS <-> Resolve Skill Drift row in docs/tui-guide.md
  assert.deepEqual(
    [...skillDriftKeys].sort(),
    [...guide.scopes.skillDrift].sort(),
    'SKILL_DRIFT_OPTIONS keys must match Resolve Skill Drift row in docs/tui-guide.md'
  );

  // 7. Output modal documented keys exist in handleRunModalKeypress (or global Ctrl+C lifecycle cancel)
  const staleOutputModalDocs = [...guide.scopes.outputModal]
    .filter((k) => !outputModalKeys.has(k) && k !== 'Ctrl+C')
    .sort();
  assert.deepEqual(
    staleOutputModalDocs,
    [],
    `stale Output modal keys in docs/tui-guide.md: ${staleOutputModalDocs.join(', ')}`
  );

  // 8. Processes modal documented keys exist in handleProcessesModalKeypress
  const staleProcessesDocs = [...guide.scopes.processesModal]
    .filter((k) => !processesModalKeys.has(k))
    .sort();
  assert.deepEqual(
    staleProcessesDocs,
    [],
    `stale Processes modal keys in docs/tui-guide.md: ${staleProcessesDocs.join(', ')}`
  );
});

test('#835: TUI keybinding extractors parse synthetic handlers, help overlays, and guide tables', () => {
  const keys = extractHandlerKeys(`
    // if (str === 'Z') return true;
    if (str === 'x' || (key?.ctrl && key.name === 'p')) return true;
    if (key?.name === 'f6' || key?.name === 'pageup' || isEnterKey(key, str)) return true;
  `);
  assert.deepEqual([...keys].sort(), ['Ctrl+P', 'Enter', 'F6', 'PgUp', 'x']);

  const overlay = extractHelpOverlayKeys([
    '| Navigation & Views |',
    '|   [<>] [1-4] [[ ]] [Ctrl+U] |',
    '| Installed | Discover |',
    '|   [u] [X] |',
    '| ---------------------------- |',
    '| [a] About [Esc]/[?] close |',
  ]);
  assert.deepEqual([...overlay.globalKeys].sort(), ['1..4', 'Ctrl+U', 'Left', 'Right', '[', ']']);
  assert.deepEqual([...overlay.tabKeys].sort(), ['X', 'u']);
  assert.deepEqual([...overlay.footerKeys].sort(), ['?', 'Esc', 'a']);

  const parsed = parseTuiGuideShortcuts([
    '## Keyboard and mouse shortcuts',
    '### Global navigation',
    '| Input | Action |',
    '|---|---|',
    '| `←` / `→`, `1`..`4` | Switch |',
    '### Tab-specific shortcuts',
    '| Tab | Key | Action |',
    '|---|---|---|',
    '| `Installed` / `Discover` | `X` | Uninstall |',
    '| `Installed` (`WSL` pill) | `w` / `S` | WSL |',
  ].join('\n'));
  assert.deepEqual([...parsed.global].sort(), ['1..4', 'Left', 'Right']);
  assert.deepEqual([...parsed.scopes.installed], ['X']);
  assert.deepEqual([...parsed.scopes.discover], ['X']);
  assert.deepEqual([...parsed.scopes.installedWsl].sort(), ['S', 'w']);
});
