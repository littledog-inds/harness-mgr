import test, { describe, before, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';

const __envIso = isolateProcessEnv(after, { prefix: "hm-tui-layout-", extraEnv: {"COLORTERM": "truecolor"}, deleteKeys: ["NO_COLOR", "HM_NO_COLOR", "HM_OFFLINE"] });

const {
  stripAnsi,
  visibleLength,
  getIconMode,
  setIconMode,
  isColorEnabled,
  setColorEnabled,
  compositeCenteredOverlay,
  sliceVisible,
  wrapText,
  getTheme,
  setTheme,
  isAsciiMode,
  getSpinnerFrame,
  SPINNER_FRAMES,
  SPINNER_FRAMES_ASCII,
  SPINNER_CYCLE,
  listThemes,
  buildAsciiFrame,
  renderBox,
} = await import('../../src/ansi.js');
const {
  buildModalFooter,
  computeScrollWindow,
  doctorRow,
  ecosystemRow,
  isEscapeKey,
  isSpaceKey,
  kvRow,
  ruleLine,
} = await import('../../src/tui/primitives.js');
const { kvRow: panelRow, buildInspectorPanel, buildMasterPanel, buildFooter } = await import('../../src/tui/render-panels.js');
const { buildHelpOverlay, renderFrame, buildTabStrip, resolveInspectorPopup } = await import('../../src/tui/render.js');
const { createInitialTuiState, getTopActiveModal, TABS } = await import('../../src/tui/state.js');
const { analyzeScreenGeometry } = await import('../../src/remote/geometry.js');
const { buildAboutInfo } = await import('../../src/tui/about.js');
const { createSettingsModalState, SETTINGS_CATEGORIES, buildSettingsModal, settingsCategoryWidth } = await import('../../src/tui/settings.js');
const { aboutProbeSkipReason, closeHelpAndAbout, findAsciiModeViolation } = await import('../../scripts/smoke-remote.mjs');
const { stripAnsi: stripAnsi__2, visibleLength: visibleLength__2 } = await import('../../src/text.js');
const { fitActionHints, packSegments, truncatePathMiddle } = await import('../../src/tui/hints.js');
const { buildEcosystemInspectorPanel, buildEcosystemMasterPanel } = await import('../../src/tui/ecosystem.js');
const { DEFAULT_CONFIG, resolveEffectiveUi } = await import('../../src/config.js');
const { createInitialTuiState: createInitialTuiState__2, renderFrame: renderFrame__2, runTui } = await import('../../src/tui.js');
const { buildBugReportDraft } = await import('../../src/bug-report.js');
const { buildDiagnosticBundleFromState, formatDiagnosticBundleMarkdown } = await import('../../src/diagnostics.js');
const { buildDoctorMasterPanel, buildDoctorInspectorPanel } = await import('../../src/tui/doctor.js');
const { getListForTab } = await import('../../src/tui/lists.js');
const { compositeToastPill } = await import('../../src/tui/modals.js');
const { auditAsciiScreens } = await import('../../scripts/lib/ascii-tui-audit.mjs');
const { resolveRemoteTarget } = await import('../../src/remote/client.js');
const { reloadThemes } = await import('../../src/themes.js');

describe('tui-primitives-486', () => {
test('#486 inspector rows preserve each tab’s label width and ANSI-aware cell budget', () => {
  assert.equal(panelRow, kvRow);
  const value = '\x1b[32mOK\x1b[0m';
  const label = '1234567890界';
  assert.equal(stripAnsi(kvRow(label, value, 24)), ' ' + label + ' OK');
  assert.equal(visibleLength(doctorRow(label, value, 24)), 13);
  assert.equal(stripAnsi(ecosystemRow('Name', value, 20)), ' Name  OK');
  assert.equal(stripAnsi(ecosystemRow('Name', value, 80)), ' Name      OK');
});

test('#486 scroll windows clamp stale selections and keep visible rows still', () => {
  for (const [args, expected] of [
    [[5, 0, 3, 2], [0, 0, 0]],
    [[5, 12, 0, 2], [0, 0, 0]],
    [[-3, 2, 10, 80], [0, 0, 2]],
    [[6, 12, 3, 4], [6, 4, 3]],
    [[7, 12, 3, 4], [7, 5, 3]],
    [[2, 12, 3, 4], [2, 2, 3]],
    [[20, 12, 3, 4], [11, 9, 3]],
  ]) {
    const { selected, scrollStart, visibleCount } = computeScrollWindow(...args);
    assert.deepEqual([selected, scrollStart, visibleCount], expected);
  }
});

test('#486 modal footers fit visible cells and keys accept raw or decoded input', () => {
  const detailed = '\x1b[1mEsc\x1b[0m Close';
  assert.equal(buildModalFooter([detailed, 'Esc'], 9), detailed);
  assert.equal(buildModalFooter([detailed, 'Esc'], 8), 'Esc');
  assert.equal(visibleLength(buildModalFooter([detailed, 'Esc'], 2)), 2);
  assert.equal(buildModalFooter([], 0), '');
  assert.equal(visibleLength(ruleLine(1)), 2);
  assert.equal(visibleLength(ruleLine(24)), 23);
  for (const [check, name, raw] of [[isEscapeKey, 'escape', '\x1b'], [isSpaceKey, 'space', ' ']]) {
    assert.equal(check({ name }, ''), true);
    assert.equal(check(undefined, raw), true);
    assert.equal(check({ name: 'enter' }, '\r'), false);
  }
});
});

describe('tui-help-overlay-alignment-591', () => {
const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const DESC_PREFIXES = [
  'Switch visible tabs',
  'Toggle Simple / Full View',
  'Inspect selected item',
  'Open Preferences',
  'Command Palette',
  'Move selection',
  'Category filter',
  'Actions menu',
  'Theme / Notices',
  'Self-update / Bug+Diag',
  'Refresh selected item',
  'Update / Update ALL',
  'Launch / Toggle apps',
  'WSL scan / Stop VM',
  'Install / Web / Batch',
  'Fix / All / Cache prune',
  'Group MCP / Hide uncfg',
  'Doctor - Ask Agent',
  'Doctor - Select or clear',
  'Shell profiles',
];

const VIEWPORTS = [
  [60, 18],
  [80, 24],
  [110, 32],
  [140, 40],
];

for (const color of [true, false]) {
  for (const iconMode of ['unicode', 'ascii']) {
    for (const [cols, rows] of VIEWPORTS) {
      test(`#591: help overlay descriptions share one column at ${cols}x${rows} (color=${color}, icon=${iconMode})`, () => {
        setColorEnabled(color);
        setIconMode(iconMode);

        const seenCols = new Set();
        const found = new Set();
        const meta = {};
        buildHelpOverlay(cols, {}, rows - 3, meta);
        for (let scroll = 0; scroll <= meta.maxScroll + 2; scroll += 3) {
          const state = createInitialTuiState({});
          state.viewMode = 'full';
          state.showHelp = true;
          state.helpScroll = scroll;

          const text = stripAnsi(renderFrame(state, cols, rows));
          const geo = analyzeScreenGeometry(text, { cols, rows });
          assert.equal(geo.lineCount, rows);
          assert.deepEqual(geo.overflowLines, []);

          for (const line of text.split('\n')) {
            for (const prefix of DESC_PREFIXES) {
              const idx = line.indexOf(prefix);
              if (idx !== -1) {
                const startCol = visibleLength(line.slice(0, idx));
                seenCols.add(startCol);
                found.add(prefix);
              }
            }
          }
        }

        assert.equal(found.size, DESC_PREFIXES.length, 'every shortcut description must be rendered');
        assert.equal(
          seenCols.size,
          1,
          `expected all descriptions to share 1 column at ${cols}x${rows}, got [${[...seenCols].join(', ')}]`
        );
      });
    }
  }
}

test('#591: long key groups wrap consistently at 60x18 with descriptions on the shared column', () => {
  setColorEnabled(false);
  setIconMode('unicode');

  const box = buildHelpOverlay(60, { viewMode: 'full', helpScroll: 12 }, 15);
  const bodyLines = box.slice(1, -3).map((l) => stripAnsi(l));

  const descCols = new Set();
  for (const line of bodyLines) {
    for (const prefix of DESC_PREFIXES) {
      const idx = line.indexOf(prefix);
      if (idx !== -1) {
        descCols.add(visibleLength(line.slice(0, idx)));
      }
    }
  }
  assert.equal(descCols.size, 1, `expected 1 description column inside 60x18 box, got [${[...descCols].join(', ')}]`);
  const [sharedCol] = [...descCols];

  const ctrlUIdx = bodyLines.findIndex((l) => l.includes('[Ctrl+U]') && l.includes('[Ctrl+B]') && l.includes('[!]'));
  assert.notEqual(ctrlUIdx, -1, 'long key group row must be present');
  assert.ok(bodyLines[ctrlUIdx].includes('[!]/[Ctrl+B] [?] [q]'), 'keep aliases and Help / Quit together');
  const descLines = bodyLines.slice(ctrlUIdx + 1, ctrlUIdx + 3);
  assert.ok(descLines[0].includes('Self-update / Bug+Diag / Help'));
  assert.ok(descLines[1].includes('/ Quit'));
  for (const [i, prefix] of ['Self-update', '/ Quit'].entries()) {
    assert.equal(visibleLength(descLines[i].slice(0, descLines[i].indexOf(prefix))), sharedCol, 'wrapped description must align with the shared description column');
  }
});

test('#591: wide viewports (110x32 and 140x40) fit all shortcuts on single lines without truncating descriptions', () => {
  setColorEnabled(true);
  setIconMode('unicode');

  for (const [cols, rows] of [[110, 32], [140, 40]]) {
    const meta = { maxScroll: 0 };
    const box = buildHelpOverlay(cols, { viewMode: 'full' }, rows - 3, meta);
    const plain = box.map((l) => stripAnsi(l));
    assert.equal(meta.maxScroll, 0, `${cols}x${rows} should fit without scrolling`);
    assert.ok(
      plain.some((l) => l.includes('Fix / All / Cache prune / Clean .old / Doctors / Copy report')),
      `${cols}x${rows} should not truncate the longest description`
    );
    assert.ok(
      plain.some((l) => l.includes('Self-update / Bug+Diag / Help / Quit')),
      `${cols}x${rows} should show the grouped Bug+Diag description`
    );
    assert.ok(
      plain.some((l) => l.includes('Refresh selected item / Refresh everything (bypass caches)')),
      `${cols}x${rows} should not truncate the refresh description`
    );
  }
});
});

describe('tui-modal-viewport-506', () => {
const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const MODALS = {
  help: (s) => (s.showHelp = true),
  about: (s) => (s.aboutModal = { info: buildAboutInfo(), scroll: 0, checking: false }),
  theme: (s) => (s.themeModal = { selected: 0, originalThemeId: 'default' }),
  settings: (s) => (s.settingsModal = createSettingsModalState()),
  palette: (s) => (s.paletteModal = { query: '', selected: 0 }),
  bugReport: (s) => (s.bugReportModal = { title: 'Bug', description: '', scroll: 0 }),
  actionMenu: (s) => (s.actionMenu = { title: 'Actions', actions: [{ label: 'Update' }, { label: 'Remove' }], selected: 0 }),
  detailPopup: (s) => (s.detailPopup = { scroll: 0 }),
  backup: (s) => (s.backupModal = { snapshots: [], selected: 0, view: 'snapshots' }),
  confirm: (s) => (s.confirm = { title: 'Confirm', message: 'Proceed?', onConfirm() {} }),
};

const SLIVER = /╭╭|╮╮|╰╰|╯╯|┃┃|││|│┃|┃│/;

function frame(id, cols, rows) {
  const state = createInitialTuiState({});
  MODALS[id](state);
  assert.equal(getTopActiveModal(state), id);
  return stripAnsi(renderFrame(state, cols, rows));
}

for (const [cols, rows] of [[60, 18], [110, 32], [140, 40]]) {
  for (const id of Object.keys(MODALS)) {
    test(`#506: ${id} modal fills exactly ${cols}x${rows}`, () => {
      setColorEnabled(true);
      setIconMode('unicode');
      const text = frame(id, cols, rows);
      const geo = analyzeScreenGeometry(text, { cols, rows });
      assert.equal(geo.lineCount, rows);
      assert.equal(visibleLength(text.split('\n').at(-1)), cols);
      assert.deepEqual(geo.overflowLines, []);
    });
  }
}

for (const color of [true, false]) {
  for (const id of Object.keys(MODALS)) {
    test(`#506: ${id} modal has no double-border sliver at 60x18 (color=${color})`, () => {
      setColorEnabled(color);
      setIconMode('unicode');
      const bad = frame(id, 60, 18).split('\n').filter((l) => SLIVER.test(l));
      assert.deepEqual(bad, []);
    });
  }
}

test('#506: compositor blanks only the column next to the modal in tight margins', () => {
  setColorEnabled(true);
  setIconMode('unicode');
  const bg = Array(5).fill('#'.repeat(20));
  const rowFor = (modalW) => stripAnsi(compositeCenteredOverlay(bg, Array(3).fill('M'.repeat(modalW)), 20, 5)[2]);
  assert.equal(rowFor(18), ` ${'M'.repeat(18)} `);
  assert.equal(rowFor(17), ` ${'M'.repeat(17)} #`);
  assert.equal(rowFor(19), `${'M'.repeat(19)} `);
  assert.equal(rowFor(16), `##${'M'.repeat(16)}##`);
});

for (const color of [true, false]) {
  test(`#506: 61x32 keeps the backdrop's outer right border (color=${color})`, () => {
    setColorEnabled(color);
    setIconMode('unicode');
    const lines = frame('about', 61, 32).split('\n');
    const modalRows = lines.filter((l) => l.startsWith(' │'));
    assert.ok(modalRows.length > 0);
    for (const l of modalRows) assert.match(l, /[│┃] [│┃╮╯ ]$/);
    assert.ok(modalRows.some((l) => /[│┃] [│┃]$/.test(l)), 'outer backdrop border must survive');
  });
}

test('#506: smoke skips the About probe on shared --url sessions and when system info is opted out', () => {
  assert.equal(aboutProbeSkipReason({ mode: 'sandbox', systemInfoOptedOut: false }), null);
  assert.equal(aboutProbeSkipReason({ mode: 'live', systemInfoOptedOut: false }), null);
  assert.match(aboutProbeSkipReason({ mode: 'url', systemInfoOptedOut: false }), /shared/);
  assert.match(aboutProbeSkipReason({ mode: 'sandbox', systemInfoOptedOut: true }), /opted out/);
});

test('#506: closeHelpAndAbout dismisses a stuck modal and only reports success once it is gone', async () => {
  const run = async (states, aboutProbed = true) => {
    let escapes = 0;
    const ok = await closeHelpAndAbout({
      aboutProbed,
      readState: async () => states.shift(),
      sendEscape: async () => void escapes++,
    });
    return { ok, escapes };
  };
  const st = (activeModal) => ({ ok: true, data: { activeModal } });
  assert.deepEqual(await run([st(null)]), { ok: true, escapes: 0 });
  assert.deepEqual(await run([st('about'), st(null)]), { ok: true, escapes: 1 });
  assert.deepEqual(await run([st('help'), st(null)]), { ok: true, escapes: 1 });
  assert.deepEqual(await run([st('about'), st('about')]), { ok: false, escapes: 1 });
  assert.deepEqual(await run([{ ok: false, data: null }]), { ok: false, escapes: 0 });
  assert.deepEqual(await run([{ ok: true, data: {} }]), { ok: false, escapes: 0 });
  // An About the suite never opened belongs to the shared user: leave it and stop.
  assert.deepEqual(await run([st('about')], false), { ok: false, escapes: 0 });
  assert.deepEqual(await run([st('help'), st(null)], false), { ok: true, escapes: 1 });
});
});

describe('tui-rail-eco-cta-508', () => {
const stripAnsi = stripAnsi__2;
const visibleLength = visibleLength__2;

const plain = (lines) => lines.map(stripAnsi);
// Inspector width as computed by render.js for a given terminal width.
const ecoInspectorW = (W) => Math.min(42, Math.max(32, Math.floor(W * 0.33)));
const listInspectorW = (W) => Math.min(40, Math.max(28, Math.floor(W * 0.32)));

test('Preferences categories render without ellipsis at 140x40, including modified dots (#508)', () => {
  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  // Change one value in each long-named category so the modified dot is drawn.
  sm.configSnapshot.detectDesktopApps = !sm.configSnapshot.detectDesktopApps;
  sm.configSnapshot.discoverLimitPerCategory = 20;
  const lines = plain(buildSettingsModal(sm, 140, 36).lines);
  const rail = lines.map((l) => l.split(/[│|]/)).filter((p) => p.length >= 4).map((p) => p[1]);
  for (const label of ['Updates & Harnesses •', 'Catalog & Advanced •']) {
    assert.ok(rail.some((cell) => cell.includes(label)), `missing ${label}\n${lines.join('\n')}`);
  }
  for (const cat of SETTINGS_CATEGORIES) {
    assert.ok(rail.some((cell) => cell.includes(cat.label)), `missing full label ${cat.label}\n${lines.join('\n')}`);
  }
  assert.ok(rail.every((cell) => !cell.includes('…')), lines.join('\n'));
});

test('category rail widens only when innerW >= 80 (#508)', () => {
  assert.equal(settingsCategoryWidth(79), 21);
  assert.equal(settingsCategoryWidth(80), 28);
  assert.equal(settingsCategoryWidth(138), 28);
});

const ecoItems = [
  { kind: 'mcp', name: 'srv', mcp: { name: 'srv', target: 'node x.js' } },
  { kind: 'mcp-group', name: 'srv', entries: [], missingHarnesses: [] },
  { kind: 'config', name: 'cfg', config: {} },
  { kind: 'lsp', name: 'ts', lsp: { name: 'ts', inPath: true } },
  { kind: 'lsp', name: 'ts', lsp: { name: 'ts', inPath: false } },
  { kind: 'lsp', name: 'ts', lsp: { name: 'ts', broken: true } },
  { kind: 'skill', name: 'sk', skill: { name: 'sk', path: '/tmp/sk/SKILL.md' } },
  { kind: 'rule', name: 'r', rule: { fileName: 'AGENTS.md', path: '/tmp/AGENTS.md' } },
  { kind: 'hook', name: 'h', hook: { name: 'h' } },
];

test('Ecosystem Inspector keeps the primary CTA whole at 110x32 (#508)', () => {
  for (const item of ecoItems) {
    const text = plain(buildEcosystemInspectorPanel({}, item, ecoInspectorW(110), 60)).join('\n');
    const footer = text.split('\n').find((l) => l.includes('Enter'));
    assert.ok(footer, `${item.kind}: no Enter hint\n${text}`);
    assert.match(footer, /Enter\W+actions/, `${item.kind}: ${footer}`);
    assert.ok(!footer.includes('…'), `${item.kind}: ${footer}`);
  }
});

const discoverItem = {
  id: 'x', name: 'x', vendor: 'v', discoverKind: 'cli', description: 'd',
  homepage: 'https://example.com', defaultInstall: { cmd: 'npm', label: 'npm i -g x' }, alreadyInstalled: true,
};

test('Discover Inspector footer keeps Enter label whole at 110 columns (#508)', () => {
  const dText = plain(buildInspectorPanel({ harnesses: [], tab: 1 }, listInspectorW(110), 40, { itemOverride: discoverItem })).join('\n');
  const footer = dText.split('\n').find((l) => l.includes('Enter'));
  assert.match(footer || '', /Enter\W+more/, dText);
  assert.ok(!footer.includes('…'), footer);
});

test('Installed Inspector Path keeps the executable basename and freshness is not clipped (#508)', () => {
  const item = {
    id: 'claude', name: 'Claude Code', vendor: 'Anthropic', itemKind: 'cli', inPath: true,
    activePath: '/home/user/.local/share/some/very/deeply/nested/bin/claude.exe',
  };
  const now = Date.now();
  const state = { harnesses: [], tab: 0, freshness: { local: now - 15_000, versions: now - 14_000, wsl: now - 7_200_000 } };
  const lines = plain(buildInspectorPanel(state, listInspectorW(110), 40, { itemOverride: item }));
  const text = lines.join('\n');
  assert.match(lines.find((l) => /\bPath\s/.test(l) && l.includes('claude')) || '', /…\/.*bin\/claude\.exe/, text);
  for (const re of [/Local: \d+s ago/, /Versions: \d+s ago/, /WSL: 2h ago/]) assert.match(text, re);
});

test('truncatePathMiddle handles both separators, fits the width, and respects ASCII icons (#508)', () => {
  assert.equal(truncatePathMiddle('/a/b', 20), '/a/b');
  assert.equal(truncatePathMiddle('~\\.local\\share\\tools\\bin\\claude.exe', 20), '~\\…\\bin\\claude.exe');
  assert.equal(truncatePathMiddle('/usr/local/lib/node/bin/claude', 14), '/…/bin/claude');
  assert.equal(truncatePathMiddle('\\\\server\\share\\a\\long\\dir\\tool.exe', 24), '\\\\server\\…\\dir\\tool.exe');
  for (let w = 1; w < 40; w++) {
    assert.ok(visibleLength(truncatePathMiddle('/usr/local/lib/node/bin/claude', w)) <= w, `width ${w}`);
  }
  const prev = getIconMode();
  setIconMode('ascii');
  try {
    assert.equal(truncatePathMiddle('/usr/local/lib/node/bin/claude', 16), '/.../bin/claude');
  } finally {
    setIconMode(prev);
  }
});

test('fitActionHints tightens, shortens, then drops secondaries but keeps the primary (#508)', () => {
  const hints = [
    { key: 'v', label: 'preview', short: 'view' },
    { key: 'o', label: 'open' },
    { key: 'Enter', label: 'actions' },
  ];
  for (let w = 16; w <= 60; w++) {
    const line = stripAnsi(fitActionHints(hints, w));
    assert.ok(visibleLength(line) <= w, `width ${w}: ${line}`);
    assert.match(line, /Enter\W+actions$/, `width ${w}: ${line}`);
  }
  assert.match(stripAnsi(fitActionHints(hints, 60)), /preview.*open.*actions/);
  // Dropping a hint frees room, so full labels come back.
  const long = [hints[0], { key: 'o', label: 'open in external editor' }, hints[2]];
  assert.match(stripAnsi(fitActionHints(long, 36)), /preview.*Enter\W+actions$/);
});

test('packSegments never splits a segment (#508)', () => {
  assert.deepEqual(packSegments('aaa · bbb · ccc', ' · ', 9), ['aaa · bbb', 'ccc']);
  assert.deepEqual(packSegments('aaa · bbb', ' · ', 40), ['aaa · bbb']);
});
});

describe('tui-toast-bugreport-507', () => {
const createInitialTuiState = createInitialTuiState__2;
const renderFrame = renderFrame__2;

// #507: the toast never collides with pane borders, and the bug report states host identity once.

const GUID = '0f8fad5b-d9cb-469f-a165-70867728950e';
const TOAST = { level: 'ok', text: 'Switched to Full View (all tabs, chips, and split Inspector are now visible everywhere)' };

function frame(tab, toast, cols, rows) {
  const state = createInitialTuiState({
    config: { ...DEFAULT_CONFIG, viewMode: 'full', ui: { ...DEFAULT_CONFIG.ui, inspectorMode: 'split' } },
  });
  Object.assign(state, { loading: false, tab: TABS.findIndex((t) => t.id === tab), toast });
  assert.equal(state.effectiveUi.inspectorMode, 'split');
  return stripAnsi(renderFrame(state, cols, rows)).split('\n');
}

test('#507: toast changes only the bottom border row and draws no colliding borders on split layouts', () => {
  const prev = { icon: getIconMode(), color: isColorEnabled() };
  try {
    for (const [icon, color] of [['unicode', true], ['ascii', false]]) {
      setIconMode(icon);
      setColorEnabled(color);
      for (const [cols, rows] of [[110, 32], [140, 40]]) {
        for (const tab of ['installed', 'doctor', 'ecosystem']) {
          const label = `${icon} ${tab} ${cols}x${rows}`;
          const base = frame(tab, null, cols, rows);
          const toasted = frame(tab, TOAST, cols, rows);
          const junction = icon === 'ascii' ? /\+ ?\+/ : /╯ ?╰/;
          assert.match(base[rows - 2], junction, `${label}: base must be a two-pane split`);
          const diff = base.map((l, i) => (l === toasted[i] ? -1 : i)).filter((i) => i >= 0);
          assert.deepEqual(diff, [rows - 2], `${label}: only the bottom border row may change`);
          const row = toasted[rows - 2];
          assert.ok(row.includes('Switched to Full View'), `${label}: ${row}`);
          assert.equal(visibleLength(row), cols, label);
          assert.doesNotMatch(row, /╯╯|╰────╰/, `${label}: doubled corner`);
          const torn = analyzeScreenGeometry(toasted.join('\n'), { cols, rows }).boxes.filter((b) => !b.closed);
          assert.deepEqual(torn, [], `${label}: every pane stays closed: ${row}`);
          assert.equal(row.slice(-2), base[rows - 2].slice(-2), `${label}: right corner preserved`);
        }
      }
    }
  } finally {
    setIconMode(prev.icon);
    setColorEnabled(prev.color);
  }
});

const count = (text, re) => (text.match(re) || []).length;
const state = { appVersion: '2.12.0', config: { ...DEFAULT_CONFIG, environmentId: GUID } };

function assertOnce(body, label) {
  assert.match(body, /Diagnostic Snapshot/, label);
  assert.equal(count(body, /\*\*Environment GUID:\*\*/g), 1, `${label}: GUID line\n${body}`);
  assert.equal(count(body, /\*\*(OS \/ Platform|System \/ OS):\*\*/g), 1, `${label}: OS line\n${body}`);
  assert.equal(count(body, /\*\*Node(\.js)?:\*\*|\bNode v\d/g), 1, `${label}: Node version\n${body}`);
}

test('#507: bug report preview states Environment GUID and OS once in every context', () => {
  for (const contextKind of ['general', 'log', 'item', 'doctor', 'notice', 'preview']) {
    for (const diagnosticScope of ['full', 'focused']) {
      const { body } = buildBugReportDraft({ contextKind, state, includeDiagnostics: true, diagnosticScope, item: { id: 'x', name: 'X' } });
      assertOnce(body, `${contextKind}/${diagnosticScope}`);
      assert.ok(body.includes(GUID), contextKind);
    }
  }
});

test('#507: opted-out and remote bundles are also stated once, from the bundle host', () => {
  const optedOut = buildBugReportDraft({
    state: { ...state, config: { ...state.config, shareEnvironmentId: false, shareSystemInfo: false } },
    includeDiagnostics: true,
  }).body;
  assert.equal(count(optedOut, /\*\*Environment GUID:\*\*/g), 1, optedOut);
  assert.equal(count(optedOut, /opted out/g), 2, optedOut);

  const bundle = buildDiagnosticBundleFromState({ state, platform: 'linux', arch: 'arm64', osVersion: '#1 SMP Fixture' });
  const { body } = buildBugReportDraft({ state: {}, includeDiagnostics: true, diagnosticsBundle: bundle });
  assertOnce(body, 'remote');
  assert.match(body, /\*\*OS \/ Platform:\*\* linux \(arm64\).*#1 SMP Fixture/);
});

test('#507: bundle OS build string is redacted against the supplied home directory', () => {
  const homeDir = '/srv/fixture-homes/someone';
  const bundle = buildDiagnosticBundleFromState({ state });
  bundle.environment.osVersion = `build at ${homeDir}/kernel`;
  for (const key of ['nodeVersion', 'v8Version', 'wslSummary', 'arch']) bundle.environment[key] = `${homeDir}/x`;
  const draft = buildBugReportDraft({ state, includeDiagnostics: true, diagnosticsBundle: bundle, homeDir });
  assert.match(draft.body, /build at /);
  assert.equal(draft.body.includes(homeDir), false, draft.body);
  assert.equal(decodeURIComponent(draft.githubUrl.replaceAll('+', ' ')).includes(homeDir), false);
});

test('#507: an explicit environment ID survives with diagnostics on, and honors the opt-out', () => {
  for (const includeDiagnostics of [true, false]) {
    const base = { environmentId: GUID, includeDiagnostics };
    assert.ok(buildBugReportDraft({ ...base, config: { ...DEFAULT_CONFIG } }).body.includes(GUID), `${includeDiagnostics}`);
    const off = buildBugReportDraft({ ...base, config: { ...DEFAULT_CONFIG, shareEnvironmentId: false } });
    assert.equal(off.body.includes(GUID), false, `${includeDiagnostics}`);
  }
});

test('#507: the standalone diagnostics markdown keeps its identity lines', () => {
  const md = formatDiagnosticBundleMarkdown(buildDiagnosticBundleFromState({ state }));
  assert.match(md, /\*\*Environment GUID:\*\*/);
  assert.match(md, /\*\*System \/ OS:\*\*/);
});
});

describe('tui-ux-p1-368-370', () => {
function checkPanel(lines, width, height) {
  assert.equal(lines.length, height);
  for (const line of lines) assert.equal(visibleLength(line), width, stripAnsi(line));
  return lines.map(stripAnsi);
}

test('#368 Doctor keeps the fix badge separate from a full title and the info column', () => {
  const items = ['ascii', 'wide'].map((key, i) => ({
    key, kind: 'config-syntax', severity: 'warn',
    title: (i ? '界面' : 'word').repeat(30), subtitle: 'manual review',
  }));
  for (const width of [44, 59, 60, 70, 110]) {
    const panel = checkPanel(buildDoctorMasterPanel({ doctorDiagnostics: { items } }, width, 10), width, 10);
    const header = panel[3];
    for (const row of panel.slice(5, 7)) {
      assert.equal(header.includes('INFO / SIZE'), width >= 70);
      assert.match(row, width >= 70 ? /… +\[manual\] +manual/u : width >= 59 ? /… +\[manual\] *│$/u : /…│$/u);
      if (width >= 60) assert.equal(visibleLength(row.split('[manual]')[0]), header.indexOf('FIX'));
    }
  }
});

test('#368 Ecosystem separates headers, exact-width names, and truncated source cells', () => {
  const items = ['OpenAI Codex', '界面'.repeat(20)].map(name => ({
    kind: 'config', name, source: 'Codex source'.repeat(4), config: { hasAuth: true, hasConfig: true },
  }));
  for (const width of [37, 46, 49, 60, 64, 78, 100]) {
    const panel = checkPanel(buildEcosystemMasterPanel({}, width, 9, null, { items }), width, 9);
    const header = panel[2];
    assert.match(header, / STATUS/u);
    if (width >= 64) assert.match(header, /HARNESS \/ SOURCE +STATUS/u);
    const source = header.indexOf('HAR');
    const status = header.indexOf('STATUS');
    for (const row of panel.slice(4, 6)) {
      assert.equal(sliceVisible(row, source - 1, source + 5), ' Codex');
      assert.equal(sliceVisible(row, status - 1, status), ' ');
      assert.match(sliceVisible(row, status, width), width >= 60 ? /configured/u : /conf/u);
    }
  }
});

test('#368 Ecosystem section headers and values use the same column boundaries', () => {
  const long = '界面'.repeat(30);
  const item = {
    name: long, source: long, harnessId: 'codex',
    hook: { kind: long }, skill: { scopes: [long], description: long },
    rule: { harness: long }, lsp: { language: long, path: long },
    mcp: { source: long, transport: long }, config: { files: ['example.toml'] },
  };
  for (const [section, grouped, headers] of [
    ['mcp', true, ['TRANSPORT', 'HARNESSES', 'STATUS']],
    ['mcp', false, ['TRANSPORT', 'HARNESS', 'TARGET / STATUS']],
    ['skill', false, ['SCOPES', 'DESCRIPTION']],
    ['lsp', false, ['VERSION', 'LANGUAGE', 'PATH / CONFIG', 'STATUS']],
    ['config', false, ['AUTH', 'CONFIG', 'FILES']],
    ['rule', false, ['HARNESS / SCOPE', 'SIZE', 'MODIFIED']],
    ['hook', false, ['KIND / EVENT', 'HARNESS / SCOPE', 'STATUS']],
  ]) {
    const state = { tabFilter: { ecosystem: section }, ecosystemGroupedMcp: grouped };
    const items = [{ ...item, kind: grouped ? 'mcp-group' : section }];
    const rows = checkPanel(buildEcosystemMasterPanel(state, 106, 8, null, { items }), 106, 8);
    for (const label of headers) {
      const start = rows[2].indexOf(label);
      assert.ok(start > 0, label);
      assert.equal(rows[2][start - 1], ' ', label);
      assert.equal(sliceVisible(rows[4], start - 1, start), ' ', section + ' ' + label);
    }
  }
});

const registryPath = fileURLToPath(new URL('../../catalog/registry.json', import.meta.url));

test('#369 /gh puts the bundled GitHub CLI first in the Discover list and panel', () => {
  const gh = JSON.parse(readFileSync(registryPath, 'utf8')).utilities.find(entry => entry.id === 'util-gh');
  const state = {
    tab: 1, filter: ' GH ', filtering: true, discoverLimit: 1,
    discoverCatalog: [
      { name: 'Amp', id: 'amp', discoverKind: 'cli', description: 'Uses gh' },
      { name: 'Alpha', id: 'alpha', discoverKind: 'utility', description: 'Uses gh', popularRank: 0 },
      // hmCore utilities are exempt from the per-category cap (#361); clear it so the cap still proves rank-before-limit
      { ...gh, hmCore: false, discoverKind: 'utility' },
    ],
  };
  assert.deepEqual(getListForTab(state, 'discover').map(it => it.id), ['util-gh', 'amp']);
  const rows = buildMasterPanel(state, 100, 14).map(stripAnsi).filter(row => /GitHub CLI|Amp/u.test(row));
  assert.match(rows[0], /GitHub CLI \(gh\)/u);
  assert.match(rows[1], /Amp/u);
});

test('#369 relevance tiers preserve the selected sort within each tier and handle literal punctuation', () => {
  const q = 'a+';
  const entries = [
    { id: 'general', description: 'data+value' },
    { id: 'desc', description: 'data+ and (A+tools)' },
    { id: 'boundary', name: 'Use/A+ now' },
    { id: 'a+prefix' },
    { id: 'prefix-name', name: 'A+ Plus' },
    { id: 'exact-name', name: 'A+' },
    { id: 'prefix-cmd', commands: ['a+tool'] },
    { id: 'alias', commands: ['tool', 'A+'] },
    { id: 'cmd', cmd: 'A+' },
    { id: 'other-alias', aliases: ['A+'] },
    { id: 'a+' },
    { id: 'metadata', vendor: 'A+' },
    { id: 'unrelated' },
  ].map((entry, i) => ({ name: entry.id, discoverKind: 'utility', stars: i, ...entry }));
  const state = { discoverCatalog: entries, discoverLimit: 0, tabSort: { discover: 'stars' } };
  const ids = filter => getListForTab({ ...state, filter }, 'discover').map(it => it.id);
  assert.deepEqual(ids(q), [
    'a+', 'other-alias', 'cmd', 'alias', 'prefix-cmd', 'exact-name', 'prefix-name', 'a+prefix',
    'boundary', 'desc', 'metadata', 'general',
  ]);
  assert.deepEqual(ids('  '), entries.map(it => it.id).reverse());
});

const prose = Array.from({ length: 16 }, (_, n) => 'Read section ' + (n + 1) + '.').join(' ');
const install = 'install ' + Array.from({ length: 15 }, (_, n) => 'package-' + n).join(' ');

for (const [kind, tab, fields, action] of [
  ['app', 0, { description: prose }, 'toggle apps'],
  ['utility', 0, { description: prose }, 'actions'],
  ['cli', 0, { healthDetail: prose, health: 'needs-repair' }, 'repair'],
  ['discover', 1, { description: prose, defaultInstall: { cmd: 'install', label: install } }, 'install'],
]) {
  test('#370 ' + kind + ' Inspector fits text to height and keeps actions visible', () => {
    const item = { itemKind: kind, name: 'Example', vendor: 'Vendor', ...fields };
    const render = (height, scroll = 0, isPopup = false) => {
      const meta = {};
      const lines = buildInspectorPanel({ tab, inspectorScroll: scroll }, 36, height, { itemOverride: item, isPopup, meta });
      return { rows: checkPanel(lines, 36, height), maxScroll: meta.maxScroll };
    };
    const tall = render(48);
    assert.equal(tall.maxScroll, 0);
    const expected = wrapText((kind === 'cli' ? 'Log: ' : '') + prose, 32);
    for (const line of expected) assert.ok(tall.rows.some(row => row.includes(line)), line);
    if (kind === 'discover') assert.ok(tall.rows.some(row => row.includes('package-14')));
    for (const height of [7, 14]) {
      const short = render(height);
      assert.ok(short.maxScroll > 0);
      assert.ok(short.rows.at(-2).includes(action));
      const bottom = render(height, short.maxScroll);
      assert.ok(bottom.rows.some(row => row.includes(kind === 'discover' ? 'package-14' : '16.')));
    }
    const popup = render(14, 999, true);
    assert.match(popup.rows.at(-2), /scroll/i);
    assert.ok(popup.rows.some(row => row.includes(kind === 'discover' ? 'package-14' : '16.')));
  });
}

test('#370 Doctor wraps the full remediation and reserves both action rows when scrolled', () => {
  const item = { kind: 'auth-perms', platform: 'linux', title: 'File access', detail: prose };
  for (const [height, scroll] of [[32, 0], [12, 999], [6, 999]]) {
    const meta = {};
    const rows = checkPanel(buildDoctorInspectorPanel({ inspectorScroll: scroll }, item, 36, height, meta), 36, height);
    assert.equal(meta.inspectorMaxScroll > 0, height < 32);
    if (height === 32) {
      for (const line of wrapText(prose, 32)) assert.ok(rows.some(row => row.includes(line)), line);
    }
    assert.ok(rows.some(row => row.includes('16.')));
    assert.ok(rows.some(row => row.includes('chmod 600')));
    assert.ok(rows.some(row => row.includes('batch doctors')));
  }
});
});

describe('tui-ux-narrow-chips-371-372', () => {
const createInitialTuiState = createInitialTuiState__2;
const renderFrame = renderFrame__2;

// #371: narrow (60x18) viewports keep the active tab visible, keep the list full-height, and never let a
//       toast cover list rows or stacked Inspector content.
// #372: Simple View Doctor chip brackets its quick-jump key, and the Installed footer explains why its
//       `update all` count differs from the header update badge.

const __dirname = path.dirname(fileURLToPath(import.meta.url));

let ISOLATED_ROOT;
let SAVED_ENV;

before(() => {
  ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ux-371-372-'));
  const isolatedHome = path.join(ISOLATED_ROOT, 'home');
  const isolatedLocal = path.join(ISOLATED_ROOT, 'local');
  fs.mkdirSync(isolatedHome, { recursive: true });
  fs.mkdirSync(isolatedLocal, { recursive: true });

  SAVED_ENV = {};
  const isolatedEnv = {
    HOME: isolatedHome,
    USERPROFILE: isolatedHome,
    LOCALAPPDATA: isolatedLocal,
    XDG_CONFIG_HOME: isolatedLocal,
    XDG_CACHE_HOME: isolatedLocal,
    HM_CONFIG_DIR: path.join(isolatedLocal, 'harness-mgr'),
  };
  for (const [k, v] of Object.entries(isolatedEnv)) {
    SAVED_ENV[k] = process.env[k];
    process.env[k] = v;
  }
});

after(() => {
  if (SAVED_ENV) {
    for (const [k, v] of Object.entries(SAVED_ENV)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  if (ISOLATED_ROOT) rmTemp(ISOLATED_ROOT);
});


const ANSI_COLOR_RE = /\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7]|38;|48;)/;
const TAB_INDEX = { installed: 0, discover: 1, doctor: 2, ecosystem: 3 };
const MODES = [
  { label: 'unicode', icon: 'unicode', color: true },
  { label: 'nerd', icon: 'nerd', color: true },
  { label: 'ascii', icon: 'ascii', color: true },
  { label: 'unicode NO_COLOR', icon: 'unicode', color: false },
  { label: 'ascii NO_COLOR', icon: 'ascii', color: false },
];

/** Run `fn` with deterministic theme/icon/color globals and restore them afterwards. */
function withRenderMode(fn) {
  const prev = { theme: getTheme(), icon: getIconMode(), color: isColorEnabled() };
  try {
    setIconMode('unicode');
    setColorEnabled(true);
    return fn();
  } finally {
    setTheme(prev.theme);
    setIconMode(prev.icon);
    setColorEnabled(prev.color);
  }
}

function makeHarness(id, name, overrides = {}) {
  return {
    id,
    name,
    vendor: 'TestVendor',
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: '1.0.0',
    latestVersion: '1.0.0',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'npm',
    activePath: `/usr/local/bin/${id}`,
    duplicates: [],
    updateAction: { cmd: 'npm', args: ['install', '-g', `${id}@latest`], label: `npm i -g ${id}@latest` },
    ...overrides,
  };
}

function makeDoctorDiagnostics(count, severity = 'warn') {
  const items = Array.from({ length: count }, (_, i) => ({
    id: `fixture-${severity}-${i + 1}`,
    kind: 'arch',
    severity,
    title: `Finding ${String(i + 1).padStart(2, '0')}`,
    detail: 'Deterministic test fixture',
  }));
  return {
    items,
    summary: {
      errors: severity === 'error' ? count : 0,
      warnings: severity === 'warn' ? count : 0,
      info: 0,
      total: count,
    },
  };
}

function makeEcosystem(skillCount) {
  return {
    mcpServers: [],
    mcpGroups: [],
    skills: Array.from({ length: skillCount }, (_, i) => {
      const name = `skill-${String(i + 1).padStart(2, '0')}`;
      return {
        id: name,
        name,
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'user',
        path: `/home/user/.agents/skills/${name}/SKILL.md`,
        paths: [`/home/user/.agents/skills/${name}/SKILL.md`],
        duplicateStatus: 'unique',
      };
    }),
    lsps: [],
    configs: [],
    hooks: [],
  };
}

function makeState({ viewMode = 'full', tab = 'installed', ui = {}, ...overrides } = {}) {
  const cfg = { ...DEFAULT_CONFIG, viewMode, reducedMotion: true, ui: { ...DEFAULT_CONFIG.ui, ...ui } };
  return createInitialTuiState({
    config: cfg,
    effectiveUi: resolveEffectiveUi(cfg, {}),
    loading: false,
    statusMessage: '',
    appVersion: '2.9.1',
    harnesses: [
      makeHarness('claude', 'Claude Code', { latestVersion: '2.0.0', updateStatus: 'outdated' }),
      makeHarness('codex', 'Codex CLI'),
    ],
    doctorDiagnostics: makeDoctorDiagnostics(15),
    ecosystem: makeEcosystem(13),
    wslInfo: { available: false, distros: [] },
    tab: TAB_INDEX[tab],
    ...overrides,
  });
}

/** Render a frame and assert the invariants every frame must hold. */
function renderChecked(state, cols, rows, label) {
  const hitMap = {};
  const raw = renderFrame(state, cols, rows, hitMap);
  const rawLines = raw.split('\n');
  assert.equal(rawLines.length, rows, `${label}: exact row count`);
  for (const [i, l] of rawLines.entries()) {
    assert.ok(visibleLength(l) <= cols, `${label}: row ${i + 1} overflows ${cols} cols: ${stripAnsi(l)}`);
  }
  if (!isColorEnabled()) {
    assert.doesNotMatch(raw, ANSI_COLOR_RE, `${label}: NO_COLOR must emit zero ANSI color codes`);
  }
  return { raw, rawLines, lines: rawLines.map((l) => stripAnsi(l)), hitMap };
}

function countRows(lines, re) {
  return lines.filter((l) => re.test(l)).length;
}

// ─────────────────────────────────────────────────────────────────────────────
// #371 — tab strip
// ─────────────────────────────────────────────────────────────────────────────

test('#371: buildTabStrip compacts progressively and always keeps the active tab within budget', () => {
  withRenderMode(() => {
    const tabs = TABS.map((t, i) => ({ ...t, num: String(i + 1) }));
    const counts = [19, 59, 15, 13];

    // Roomy budget: full labels with counts.
    const full = buildTabStrip(tabs, counts, 3, 120, { showIcons: false, isAscii: false });
    const fullPlain = stripAnsi(full.text);
    for (const want of ['1 Installed 19', '2 Discover 59', '3 Doctor 15', '4 Ecosystem']) {
      assert.ok(fullPlain.includes(want), `full strip must contain "${want}": ${fullPlain}`);
    }
    assert.doesNotMatch(fullPlain, /Ecosystem 13/);
    assert.equal(full.hits.length, 4);

    // Counts drop before labels are shortened; short labels are the last non-scrolling form.
    const noCounts = stripAnsi(buildTabStrip(tabs, counts, 3, 59, { isAscii: false }).text);
    assert.ok(noCounts.includes('4 Ecosystem') && !noCounts.includes('Ecosystem 13'), noCounts);
    const short = stripAnsi(buildTabStrip(tabs, counts, 3, 50, { isAscii: false }).text);
    for (const want of ['1 Inst', '2 Disc', '3 Doc', '4 Eco']) {
      assert.ok(short.includes(want), `short strip must contain "${want}": ${short}`);
    }
    assert.ok(!short.includes('…'), `short strip must not be ellipsized: ${short}`);

    // Every budget x active tab: never wider than the budget, active tab rendered, hits match the text.
    for (const isAscii of [false, true]) {
      for (let budget = 10; budget <= 90; budget++) {
        for (let active = 0; active < tabs.length; active++) {
          const strip = buildTabStrip(tabs, counts, active, budget, { isAscii });
          const plain = stripAnsi(strip.text);
          const where = `budget=${budget} active=${active} ascii=${isAscii}: "${plain}"`;
          assert.ok(visibleLength(strip.text) <= budget, `strip overflows ${where}`);
          const activeHit = strip.hits.find((h) => h.tabIdx === active);
          assert.ok(activeHit, `active tab must be rendered ${where}`);
          for (const h of strip.hits) {
            assert.ok(h.startCol >= 1 && h.endCol <= budget && h.startCol <= h.endCol, `hit out of range ${where}`);
            const cell = sliceVisible(plain, h.startCol - 1, h.endCol);
            assert.ok(cell.trim().startsWith(tabs[h.tabIdx].num), `hit "${cell}" must cover tab ${h.tabIdx + 1} ${where}`);
          }
          if (isAscii) assert.ok(!/[^\x20-\x7e]/.test(plain.replaceAll('│', '')), `ascii markers only ${where}`);
        }
      }
    }

    // Scrolling window: hidden neighbours are signalled with overflow markers on the correct side.
    const first = stripAnsi(buildTabStrip(tabs, counts, 0, 20, { isAscii: false }).text);
    assert.ok(first.includes('1 Inst') && first.trimEnd().endsWith('›') && !first.includes('‹'), first);
    const last = stripAnsi(buildTabStrip(tabs, counts, 3, 20, { isAscii: false }).text);
    assert.ok(last.includes('4 Eco') && last.trimStart().startsWith('‹') && !last.includes('›'), last);
    const mid = stripAnsi(buildTabStrip(tabs, counts, 2, 12, { isAscii: true }).text);
    assert.ok(mid.includes('3 Doc') && mid.includes('<') && mid.includes('>'), mid);

    // Temp tabs keep their marker, unknown ids fall back to a 4-char label, and empty input is safe.
    const temp = [...tabs.slice(0, 2), { id: 'sessions', label: 'Sessions', num: '3', temp: true }];
    const tempStrip = stripAnsi(buildTabStrip(temp, [1, 2, 3], 2, 30, { isAscii: false }).text);
    assert.ok(tempStrip.includes('3 Sess·'), tempStrip);
    const empty = buildTabStrip([], [], 0, 40);
    assert.equal(empty.text.trim(), '');
    assert.deepEqual(empty.hits, []);
  });
});

test('#371: 60x18 and 110x32 Full View keep every tab, including the active one, readable', () => {
  withRenderMode(() => {
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const [cols, rows] of [[60, 18], [110, 32]]) {
        for (const tab of ['installed', 'discover', 'doctor', 'ecosystem']) {
          const label = `${mode.label} ${cols}x${rows} ${tab}`;
          const { lines, rawLines, hitMap } = renderChecked(makeState({ tab }), cols, rows, label);
          const row2 = lines[1];
          assert.ok(!row2.includes('…'), `${label}: tab strip must not be clipped: ${row2}`);
          const names = cols === 60 ? ['Inst', 'Disc', 'Doc', 'Eco'] : ['Installed', 'Discover', 'Doctor', 'Ecosystem'];
          names.forEach((name, i) => {
            assert.match(row2, new RegExp(`${i + 1} \\S* ?${name}`), `${label}: tab ${i + 1} ${name} missing: ${row2}`);
          });
          assert.ok(row2.trimEnd().endsWith('help'), `${label}: help hint must stay right-aligned: ${row2}`);

          assert.deepEqual(hitMap.tabs.map((t) => t.tabId), ['installed', 'discover', 'doctor', 'ecosystem'], label);
          for (const t of hitMap.tabs) {
            assert.equal(t.row, 2);
            const cell = sliceVisible(row2, t.startCol - 1, t.endCol);
            assert.ok(cell.trim().startsWith(String(t.tabIdx + 1)), `${label}: tab hitbox "${cell}" misaligned`);
          }
          // The active tab carries the active style (bold) in the raw row.
          const activeHit = hitMap.tabs[TAB_INDEX[tab]];
          const before = sliceVisible(rawLines[1], 0, activeHit.endCol);
          assert.ok(before.lastIndexOf('\x1b[1m') >= 0, `${label}: active tab must be emphasized`);
        }
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #371 — list row budget / Inspector layout
// ─────────────────────────────────────────────────────────────────────────────

test('#371: Inspector Layout Auto falls back to the popup only for a stacked layout on short terminals', () => {
  const split = { inspectorMode: 'split' };
  const popup = { inspectorMode: 'popup' };
  const auto = (ui = {}) => ({ config: { ui } });

  // Auto (null / missing / garbage preference) on a short + narrow body -> popup.
  assert.equal(resolveInspectorPopup(auto({ inspectorMode: null }), split, 60, 15), true);
  assert.equal(resolveInspectorPopup(auto(), split, 103, 18), true);
  assert.equal(resolveInspectorPopup({}, split, 60, 15), true);
  assert.equal(resolveInspectorPopup(null, split, 60, 15), true);
  // 22+ rows (bodyH >= 19) keeps the stacked split; wide terminals keep the side-by-side split.
  assert.equal(resolveInspectorPopup(auto(), split, 60, 19), false);
  assert.equal(resolveInspectorPopup(auto(), split, 104, 15), false);
  // An explicit preference always wins.
  assert.equal(resolveInspectorPopup(auto({ inspectorMode: 'split' }), split, 60, 15), false);
  assert.equal(resolveInspectorPopup(auto({ inspectorMode: 'popup' }), popup, 140, 40), true);
  // Simple View resolves to popup everywhere.
  assert.equal(resolveInspectorPopup(auto(), popup, 140, 40), true);
});

test('#371: 60x18 Full View Doctor and Ecosystem keep a full-height list instead of 2-3 rows', () => {
  withRenderMode(() => {
    const cases = [
      { tab: 'doctor', rowRe: /Finding \d\d/ },
      { tab: 'ecosystem', rowRe: /skill-\d\d/ },
    ];
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const { tab, rowRe } of cases) {
        const label = `${mode.label} 60x18 ${tab}`;

        // Auto: no stacked Inspector, the list owns the whole body.
        const autoFrame = renderChecked(makeState({ tab }), 60, 18, `${label} auto`);
        const autoRows = countRows(autoFrame.lines, rowRe);
        assert.ok(!autoFrame.lines.some((l) => l.includes('Inspector')), `${label}: Auto must not stack an Inspector`);
        assert.ok(autoRows >= 8, `${label}: expected >= 8 list rows, got ${autoRows}\n${autoFrame.lines.join('\n')}`);
        assert.equal(autoFrame.hitMap.inspectorBounds, null, `${label}: no Inspector hitbox in popup fallback`);

        // [Space] still reaches the Inspector content through the detail popup.
        const popupState = makeState({ tab });
        popupState.detailPopup = { scroll: 0 };
        const popupFrame = renderChecked(popupState, 60, 18, `${label} popup`);
        assert.ok(popupFrame.hitMap.detailPopupBounds, `${label}: detail popup must render`);
        assert.notDeepEqual(popupFrame.lines, autoFrame.lines);

        // Explicit split is honoured: the user asked for the stacked Inspector, so it stays.
        const splitFrame = renderChecked(makeState({ tab, ui: { inspectorMode: 'split' } }), 60, 18, `${label} split`);
        const splitRows = countRows(splitFrame.lines, rowRe);
        assert.ok(splitFrame.lines.some((l) => l.includes('Inspector')), `${label}: explicit split keeps the Inspector`);
        assert.ok(splitFrame.hitMap.inspectorBounds, `${label}: explicit split keeps the Inspector hitbox`);
        assert.equal(splitFrame.hitMap.inspectorBounds.endRow, 17, `${label}: Inspector ends above the footer`);
        assert.ok(autoRows > splitRows, `${label}: popup fallback must show more rows than the stacked split`);

        // Taller / wider terminals are unchanged: stacked at 60x24, side-by-side at 110x18.
        for (const [cols, rows] of [[60, 24], [110, 18], [110, 32]]) {
          const f = renderChecked(makeState({ tab }), cols, rows, `${label} auto ${cols}x${rows}`);
          assert.ok(f.lines.some((l) => l.includes('Inspector')), `${label}: Auto keeps the Inspector at ${cols}x${rows}`);
          assert.ok(f.hitMap.inspectorBounds, `${label}: Inspector hitbox at ${cols}x${rows}`);
        }
      }

      // Installed follows the same rule.
      const installed = renderChecked(makeState({ tab: 'installed' }), 60, 18, `${mode.label} installed`);
      assert.ok(!installed.lines.some((l) => l.includes('Inspector')));
      assert.ok(installed.lines.some((l) => l.includes('Claude Code')));
    }

    // Simple View (popup by default) is unaffected by the fallback at any size.
    for (const [cols, rows] of [[60, 18], [110, 32]]) {
      const simple = renderChecked(makeState({ viewMode: 'simple' }), cols, rows, `simple ${cols}x${rows}`);
      assert.ok(!simple.lines.some((l) => l.includes('Inspector')));
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #371 — toast
// ─────────────────────────────────────────────────────────────────────────────

test('#371: compact toast is a one-row banner that preserves every other row and the frame width', () => {
  withRenderMode(() => {
    const W = 60;
    const H = 15;
    const body = Array.from({ length: H }, (_, i) => `row-${String(i).padStart(2, '0')}`.padEnd(W, i === H - 1 ? '-' : '.'));
    const longText = 'Switched to Full View (all tabs, chips, and split Inspector are now visible everywhere)';

    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const level of ['info', 'ok', 'warn', 'error']) {
        for (const text of ['Copied', longText]) {
          const label = `${mode.label} ${level} "${text.slice(0, 12)}"`;
          const out = compositeToastPill(body, { level, text }, W, H);
          assert.equal(out.length, H, label);
          for (const [i, row] of out.entries()) {
            assert.equal(visibleLength(row), W, `${label}: row ${i} width`);
            if (!mode.color) assert.doesNotMatch(row, /\x1b\[/, `${label}: row ${i} must be plain under NO_COLOR`);
            if (i < H - 1) assert.equal(stripAnsi(row), body[i], `${label}: row ${i} must be untouched`);
          }
          const banner = stripAnsi(out[H - 1]);
          assert.ok(banner.includes(text.slice(0, 6)), `${label}: banner text missing: ${banner}`);
          assert.ok(banner.startsWith('row-'), `${label}: banner is right-aligned, left edge kept: ${banner}`);
          assert.ok(banner.endsWith('--'), `${label}: right corner cells kept: ${banner}`);
          if (mode.icon === 'ascii') assert.ok(!/[^\x20-\x7e]/.test(banner), `${label}: pure ASCII banner: ${banner}`);
        }
      }
    }

    // Newlines collapse, empty text is a no-op, and the size guard still applies.
    setIconMode('unicode');
    setColorEnabled(true);
    const multi = stripAnsi(compositeToastPill(body, { text: 'line one\nline two' }, W, H)[H - 1]);
    assert.ok(multi.includes('line one line two'), multi);
    assert.equal(compositeToastPill(body, { text: '   ' }, W, H), body);
    assert.equal(compositeToastPill(body, { text: 'Hi' }, 50, H), body);
    assert.equal(compositeToastPill(body, { text: 'Hi' }, W, 6), body);

  });
});

test('#371: an active toast never covers list rows or Inspector lines on narrow or short viewports', () => {
  withRenderMode(() => {
    const toast = { level: 'ok', text: 'Switched to Full View (all tabs, chips, and split Inspector)' };
    const viewports = [
      { cols: 60, rows: 18, why: 'narrow + short' },
      { cols: 79, rows: 32, why: 'narrow' },
      { cols: 110, rows: 21, why: 'short' },
    ];
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const tab of ['doctor', 'ecosystem', 'installed']) {
        for (const ui of [{}, { inspectorMode: 'split' }]) {
          for (const { cols, rows, why } of viewports) {
            const label = `${mode.label} ${cols}x${rows} (${why}) ${tab} ${ui.inspectorMode || 'auto'}`;
            const base = renderChecked(makeState({ tab, ui }), cols, rows, `${label} base`);
            const toasted = renderChecked(makeState({ tab, ui, toast }), cols, rows, `${label} toast`);

            const diff = base.lines.map((l, i) => (l === toasted.lines[i] ? -1 : i)).filter((i) => i >= 0);
            assert.deepEqual(diff, [rows - 2], `${label}: only the bottom border row may change`);
            const bannerRow = toasted.lines[rows - 2];
            assert.ok(bannerRow.includes('Switched to Full View'), `${label}: toast text missing: ${bannerRow}`);
            assert.equal(visibleLength(bannerRow), cols, `${label}: banner row keeps the frame width`);
            // The row it replaces is pure box border, so no content is lost.
            const replaced = base.lines[rows - 2];
            assert.match(replaced, /^[\s╰╯─━┗┛┃│+\-`'|]+$/, `${label}: toast row must be a border row: ${replaced}`);
            assert.equal(toasted.lines[rows - 1], base.lines[rows - 1], `${label}: footer hints untouched`);
          }
        }
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #372 — Simple View Doctor chip
// ─────────────────────────────────────────────────────────────────────────────

test('#372: Simple View Doctor chip labels the quick-jump key so it never reads as a repeated count', () => {
  withRenderMode(() => {
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const [cols, rows] of [[60, 18], [110, 32], [140, 40]]) {
        for (const [severity, count] of [['warn', 3], ['error', 1], ['warn', 12]]) {
          const label = `${mode.label} ${cols}x${rows} ${count} ${severity}`;
          const state = makeState({ viewMode: 'simple', doctorDiagnostics: makeDoctorDiagnostics(count, severity) });
          const { lines, hitMap } = renderChecked(state, cols, rows, label);
          const row1 = lines[0];
          const expected = cols < 80 ? `${count} to fix [3]` : `${count} to fix ${mode.icon === 'ascii' ? '|' : '·'} 3 Doctor`;
          assert.ok(row1.includes(expected), `${label}: expected "${expected}": ${row1}`);
          assert.doesNotMatch(row1, /doctor\s*[·|]\s*\d/, `${label}: bare key suffix must be gone: ${row1}`);
          if (mode.icon === 'ascii') assert.ok(!/[^\x20-\x7e]/.test(row1), `${label}: row 1 must be pure ASCII: ${row1}`);

          const chip = hitMap.topChips.find((ch) => ch.id === 'doctor');
          assert.ok(chip && chip.resetFilter === true, `${label}: doctor chip hitbox`);
          const cell = sliceVisible(row1, chip.startCol - 1, chip.endCol);
          assert.ok(cell.includes(expected), `${label}: hitbox "${cell}" must cover count and key`);
        }
      }
    }

    setIconMode('unicode');
    setColorEnabled(true);
    // No key hint when the Doctor tab cannot be quick-jumped (tab opted out).
    const noJump = makeState({ viewMode: 'simple', ui: { tabs: { ...DEFAULT_CONFIG.ui.tabs, doctor: false } }, doctorDiagnostics: makeDoctorDiagnostics(3) });
    const noJumpRow = renderChecked(noJump, 110, 32, 'no quick-jump').lines[0];
    assert.ok(noJumpRow.includes('3 to fix in Doctor') && !/\[\d\]/.test(noJumpRow), noJumpRow);
    // Clean Simple View shows no Doctor chip at all.
    const clean = makeState({ viewMode: 'simple', doctorDiagnostics: makeDoctorDiagnostics(0) });
    assert.ok(!renderChecked(clean, 110, 32, 'clean').lines[0].includes('doctor'));
    // Full View has a real Doctor tab, so its chip carries no key hint.
    const fullRow = renderChecked(makeState({ doctorDiagnostics: makeDoctorDiagnostics(3) }), 120, 34, 'full').lines[0];
    assert.ok(fullRow.includes('3 doctor') && !/doctor\s*\[\d\]/.test(fullRow) && !/doctor\s*[·|]\s*\d/.test(fullRow), fullRow);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #372 — header update badge vs footer `update all`
// ─────────────────────────────────────────────────────────────────────────────

function makeInventory(auto, manual, extra = []) {
  return [
    ...Array.from({ length: auto }, (_, i) =>
      makeHarness(`auto-${i + 1}`, `Auto Tool ${i + 1}`, { latestVersion: '2.0.0', updateStatus: 'outdated' })
    ),
    ...Array.from({ length: manual }, (_, i) =>
      makeHarness(`manual-${i + 1}`, `Manual Tool ${i + 1}`, { latestVersion: '2.0.0', updateStatus: 'outdated', updateAction: null })
    ),
    makeHarness('current', 'Current Tool'),
    ...extra,
  ];
}

test('#372: Installed footer shows update all (auto/total) only when some outdated items need a manual update', () => {
  withRenderMode(() => {
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const viewMode of ['full', 'simple']) {
        const label = `${mode.label} ${viewMode}`;

        // Unequal: 7 auto-updatable of 11 outdated — footer ratio matches the header badge total.
        const mixed = makeState({ viewMode, harnesses: makeInventory(7, 4) });
        for (const width of [80, 120]) {
          const footer = stripAnsi(buildFooter(mixed, width));
          assert.ok(visibleLength(footer) <= width, `${label}: footer overflows ${width}`);
          assert.ok(footer.includes('update all (7/11)'), `${label} ${width}: expected update all (7/11): ${footer}`);
        }
        const frame = renderChecked(mixed, 120, 34, `${label} mixed`);
        assert.ok(frame.lines[0].includes('11 updates'), `${label}: header badge total: ${frame.lines[0]}`);
        assert.ok(frame.lines[33].includes('update all (7/11)'), `${label}: frame footer: ${frame.lines[33]}`);

        // Equal: concise form, no ratio.
        const equal = makeState({ viewMode, harnesses: makeInventory(7, 0) });
        const equalFooter = stripAnsi(buildFooter(equal, 120));
        assert.ok(equalFooter.includes('update all (7)') && !equalFooter.includes('7/'), `${label}: ${equalFooter}`);
        assert.ok(renderChecked(equal, 120, 34, `${label} equal`).lines[0].includes('7 updates'));

        // Single auto target among several outdated.
        const one = stripAnsi(buildFooter(makeState({ viewMode, harnesses: makeInventory(1, 2) }), 120));
        assert.ok(one.includes('update all (1/3)'), `${label}: ${one}`);

        // Nothing auto-updatable: no `update all` action at all (never "0/N").
        const none = stripAnsi(buildFooter(makeState({ viewMode, harnesses: makeInventory(0, 4) }), 120));
        assert.ok(!none.includes('update all'), `${label}: ${none}`);
        // Nothing outdated.
        const current = stripAnsi(buildFooter(makeState({ viewMode, harnesses: makeInventory(0, 0) }), 120));
        assert.ok(!current.includes('update all'), `${label}: ${current}`);
      }
    }

    setIconMode('unicode');
    setColorEnabled(true);
    // Pinned items are skipped by `U` but still counted by the header, so they widen the ratio;
    // ignored items are excluded from both.
    const pinnedIgnored = makeState({
      harnesses: makeInventory(2, 0, [
        makeHarness('pinned', 'Pinned Tool', { latestVersion: '2.0.0', updateStatus: 'outdated', pinnedVersion: '1.0.0' }),
        makeHarness('ignored', 'Ignored Tool', { latestVersion: '2.0.0', updateStatus: 'outdated', ignored: true }),
      ]),
    });
    assert.ok(stripAnsi(buildFooter(pinnedIgnored, 120)).includes('update all (2/3)'));
    assert.ok(renderChecked(pinnedIgnored, 120, 34, 'pinned+ignored').lines[0].includes('3 updates'));

    // A search filter scopes both sides of the ratio to the visible rows.
    const filtered = makeState({ harnesses: makeInventory(7, 4) });
    filtered.filter = 'Tool 1';
    const filteredFooter = stripAnsi(buildFooter(filtered, 120));
    assert.ok(filteredFooter.includes('update all (1/2)'), filteredFooter);
  });
});
});

describe('tui-ascii-leaks-510', () => {
// `--ascii` TUI frames must be pure 7-bit ASCII on every screen and modal (#510).

const root = __envIso.root;
const COLS = 140;
const ROWS = 40;

function createTty() {
  const stdin = new PassThrough();
  Object.assign(stdin, { isTTY: true, setRawMode: () => stdin });
  const stdout = new PassThrough();
  Object.assign(stdout, { isTTY: true, columns: COLS, rows: ROWS });
  const chunks = [];
  stdout.on('data', (chunk) => chunks.push(String(chunk)));
  return { stdin, stdout, chunks };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 40));

async function press(stdin, keys) {
  stdin.write(keys);
  await settle();
}

function harness() {
  return {
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    category: 'CLI',
    installed: true,
    installedVersion: '2.1.341',
    latestVersion: '2.1.341',
    status: 'up-to-date',
    health: 'ok',
    activePath: '/usr/local/bin/claude',
    installations: [],
    duplicates: [],
  };
}

function assertAsciiFrame(ctl, label) {
  for (const [cols, rows] of [[COLS, ROWS], [60, 18]]) {
    const lines = stripAnsi(renderFrame(ctl.state, cols, rows)).split('\n');
    for (const [i, line] of lines.entries()) {
      const bad = line.match(/[^\x20-\x7e]/u);
      assert.equal(
        bad,
        null,
        `${label} ${cols}x${rows} row ${i + 1}: U+${bad?.[0].codePointAt(0).toString(16).toUpperCase()} in "${line.trim()}"`
      );
      assert.ok(visibleLength(line) <= cols, `${label} ${cols}x${rows} row ${i + 1} overflows`);
    }
  }
}

test('#510: every --ascii --no-color screen and modal renders zero non-ASCII characters', async () => {
  const tty = createTty();
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new PassThrough(),
    exitFn: () => {},
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1', TERM: 'xterm-256color' },
    flags: new Set(['--ascii', '--no-color']),
    iconOverride: 'ascii',
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    inventoryCache: false,
  });
  setColorEnabled(false);
  try {
    const { state } = ctl;
    state.harnesses = [harness()];
    // A lone ESC is only delivered after readline's escape-sequence timeout.
    const esc = async () => {
      await press(tty.stdin, '\x1b');
      await new Promise((resolve) => setTimeout(resolve, 550));
    };

    state.loading = true;
    for (let spinIdx = 0; spinIdx < 10; spinIdx++) {
      state.spinIdx = spinIdx;
      assertAsciiFrame(ctl, `spinner ${spinIdx}`);
    }
    state.loading = false;

    assertAsciiFrame(ctl, 'installed (simple)');
    await press(tty.stdin, 'V');
    assertAsciiFrame(ctl, 'installed (full)');

    for (const [key, name] of [['2', 'discover'], ['3', 'doctor'], ['4', 'ecosystem']]) {
      await press(tty.stdin, key);
      assertAsciiFrame(ctl, name);
      for (let i = 0; i < 4; i++) {
        await press(tty.stdin, '\x1b[B');
        assertAsciiFrame(ctl, `${name} row ${i + 1}`);
      }
      if (name === 'discover') {
        await press(tty.stdin, ']');
        assertAsciiFrame(ctl, 'discover accordion');
      }
    }
    await press(tty.stdin, '1');

    for (const [key, field] of [
      [' ', 'detailPopup'],
      ['P', 'settingsModal'],
      ['t', 'themeModal'],
      [':', 'paletteModal'],
      ['!', 'bugReportModal'],
      ['\r', 'actionMenu'],
      ['?', null],
    ]) {
      await press(tty.stdin, key);
      if (field) assert.ok(state[field], `${field} did not open`);
      assertAsciiFrame(ctl, field || 'help');
      await esc();
    }

    for (const [query, field] of [
      ['About harness-mgr', 'aboutModal'],
      ['Welcome', 'welcomeModal'],
      ['Backups', 'backupModal'],
      ['Notices', 'noticesModal'],
      ['Processes', 'psModal'],
    ]) {
      await press(tty.stdin, ':');
      for (const ch of query) tty.stdin.write(ch);
      await settle();
      await press(tty.stdin, '\r');
      assert.ok(state[field], `${field} did not open (palette: ${query})`);
      assertAsciiFrame(ctl, field);
      await esc();
      if (state[field]) await esc();
    }

    // Everything written to the terminal, including the OSC tab title.
    const leaked = tty.chunks.join('').match(/.{0,30}[^\x00-\x7f].{0,30}/u);
    assert.equal(leaked, null, `terminal output leaked: ${JSON.stringify(leaked?.[0])}`);
    assert.equal(isAsciiMode(), false, 'rendering must not leave process-wide ASCII text mode on');
  } finally {
    ctl.exitAltScreen?.();
    setIconMode('unicode');
  }
});

test('#510: Discover STARS placeholder is a single ASCII dash', () => {
  setIconMode('ascii');
  try {
    const state = createInitialTuiState();
    state.tab = 1;
    state.discoverCatalog = [{ id: 'x', name: 'Nostars', discoverKind: 'cli', vendor: 'V', category: 'CLI' }];
    const frame = stripAnsi(renderFrame(state, COLS, ROWS));
    assert.match(frame, /STARS/);
    assert.match(frame, /Nostars\s+-\s/);
    assert.doesNotMatch(frame, /Nostars\s+--/);
  } finally {
    setIconMode('unicode');
  }
});

test('#510: the spinner cycles | / - \\ under ASCII icons and stays braille otherwise', () => {
  assert.deepEqual([0, 1, 2, 3, 4].map((i) => getSpinnerFrame(i, true)), ['|', '/', '-', '\\', '|']);
  assert.equal(getSpinnerFrame(0, false), SPINNER_FRAMES[0]);
  assert.equal(SPINNER_CYCLE % SPINNER_FRAMES.length, 0);
  assert.equal(SPINNER_CYCLE % SPINNER_FRAMES_ASCII.length, 0);
});

const installedSelection = {
  activeTab: 'installed', activeModal: null, busy: false, loading: false,
  filtering: false, selectedItem: { name: 'gh' }, listLength: 1,
};

test('#510: the ASCII audit waits for an installed item before pressing Space once', async () => {
  let reads = 0;
  let presses = 0;
  let activeModal = null;
  const call = async (method, params) => {
    if (method === 'state' && ++reads === 1) return { ...installedSelection, listLength: 0, selectedItem: null };
    if (method === 'key' && params.key === 'Space') {
      assert.ok(reads >= 2);
      presses++;
      activeModal = 'detailPopup';
    }
    if (method === 'key' && params.key === 'Escape') activeModal = null;
    return { ...installedSelection, activeModal, text: 'plain' };
  };
  const { failures } = await auditAsciiScreens({ call, findViolation: findAsciiModeViolation });
  assert.equal(presses, 1);
  assert.ok(!failures.some(f => f.label === 'detail-popup'));
});

test('#510: an empty installed list stops input and preserves earlier ASCII failures', async () => {
  let screens = 0;
  const call = async (method, params) => {
    if (method === 'key') assert.notEqual(params.key, 'Space');
    const text = method === 'screen' && ++screens === 1 ? 'Installed · items' : 'plain';
    return { ...installedSelection, listLength: 0, selectedItem: null, text };
  };
  const audit = await auditAsciiScreens({ call, findViolation: findAsciiModeViolation });
  assert.equal(audit.screens, 6);
  assert.deepEqual(audit.failures.map(f => [f.label, f.detail]), [
    ['installed-simple', 'non-ASCII U+B7'],
    ['detail-popup', 'timed out waiting for an installed item'],
  ]);
});

test('#510: the smoke audit reports a leaked glyph and a modal that did not open', async () => {
  let modal = null;
  const call = async (method, params) => {
    if (method === 'state') return { ...installedSelection, activeModal: modal };
    if (method === 'key' && params.key === '?') modal = 'help';
    if (method === 'key' && params.key === 'Escape') modal = null;
    if (method === 'screen') return { text: modal === 'help' ? 'Help · keys' : 'plain', activeModal: modal };
    return { activeModal: modal };
  };
  const { failures } = await auditAsciiScreens({ call, findViolation: findAsciiModeViolation });
  assert.ok(failures.some((f) => f.label === 'help' && f.detail === 'non-ASCII U+B7'));
  assert.ok(failures.some((f) => f.label === 'about' && f.detail.startsWith('expected modal about')));
});

test('#510: a delayed modal frame must still be checked for non-ASCII text without replaying keys', async () => {
  let helpKeys = 0;
  let frames = 0;
  let activeModal = null;
  const call = async (method, params) => {
    if (method === 'state') return { ...installedSelection, activeModal };
    if (method === 'key' && params.key === '?') {
      helpKeys++;
      activeModal = 'help';
    }
    if (method === 'key' && params.key === 'Escape') activeModal = null;
    if (method === 'screen' && activeModal && ++frames === 1) return { text: 'old', activeModal: null };
    return { activeModal, text: activeModal ? 'Help · keys' : 'plain' };
  };
  const { failures } = await auditAsciiScreens({ call, findViolation: findAsciiModeViolation });
  assert.equal(helpKeys, 1);
  assert.equal(frames, 2);
  assert.ok(failures.some(f => f.label === 'help' && f.detail === 'non-ASCII U+B7'));
});

test('#638: ASCII audit waits for selection and checks the painted detail frame without replaying Space', async () => {
  let selectionReads = 0;
  let modal = null;
  let spaces = 0;
  let frames = 0;
  const call = async (method, params) => {
    if (method === 'state') {
      const selectedItem = ++selectionReads > 1 ? { id: 'fixture' } : null;
      return { ...installedSelection, selectedItem, activeModal: modal };
    }
    if (method === 'key' && params.key === 'Space') {
      spaces++;
      assert.ok(selectionReads >= 2);
      modal = 'detailPopup';
    }
    if (method === 'key' && params.key === 'Escape') modal = null;
    if (method === 'screen') {
      if (modal && ++frames > 4) return { text: 'Detail · item', activeModal: modal };
      return { text: 'plain', activeModal: null };
    }
  };
  const { failures } = await auditAsciiScreens({ call, findViolation: findAsciiModeViolation });
  assert.equal(spaces, 1);
  assert.equal(frames, 5);
  assert.equal(failures.find(f => f.label === 'detail-popup')?.detail, 'non-ASCII U+B7');
});

test('#510: an applied filter renders as typed on every tab, and the bundled theme name folds', () => {
  setIconMode('ascii');
  try {
    for (const tab of [0, 1, 2, 3]) {
      const state = createInitialTuiState({ config: { ui: { viewMode: 'full' } } });
      state.tab = tab;
      state.filter = 'a\u2014b';
      assert.ok(stripAnsi(renderFrame(state, COLS, ROWS)).includes('/a\u2014b'), `tab ${tab}`);
    }
  } finally {
    setIconMode('unicode');
  }
  const rose = listThemes().find((t) => t.id.startsWith('rose'));
  assert.equal(rose.name, 'Ros\u00e9 Pine');
  assert.equal(buildAsciiFrame(() => rose.name), 'Rose Pine');
});

test('#510: on Windows a sandbox session file resolves only with its own session directory', () => {
  const sessionDir = fs.mkdtempSync(path.join(root, 'sandbox-sessions-'));
  const sessionFile = path.join(sessionDir, 'session-1.json');
  fs.writeFileSync(sessionFile, JSON.stringify({ pid: 1, token: 'sandbox', httpUrl: 'http://127.0.0.1:9' }), { mode: 0o600 });
  const env = {};
  assert.equal(resolveRemoteTarget({ sessionFile, sessionDir, env, isWin: true }).token, 'sandbox');
  assert.throws(() => resolveRemoteTarget({ sessionFile, env, isWin: true }), /session/i);
});
});

describe('light-theme-modal-shadow-592', () => {
const DARK_SHADOW_SGR = '\x1b[48;2;14;16;22m\x1b[38;2;58;62;74m';
const LATTE_SHADOW_SGR = '\x1b[48;2;204;208;218m\x1b[38;2;140;143;161m';
const GRUVBOX_LIGHT_SHADOW_SGR = '\x1b[48;2;235;219;178m\x1b[38;2;146;131;116m';

function buildFixture(width = 60, height = 18) {
  const bgLines = Array.from({ length: height }, (_, i) => {
    if (i === height - 1) return `╰${'─'.repeat(width - 2)}╯`;
    return `│ Row ${String(i).padStart(2, '0')} ${'·'.repeat(Math.max(0, width - 11))} │`;
  });
  const modalLines = renderBox({
    title: 'Backups',
    width: 44,
    height: 10,
    content: [' Snapshot 1', ' Snapshot 2', '', ' Press Esc to close'],
    focused: true,
  });
  return { bgLines, modalLines };
}

test('#592: light themes render subtle palette-matched modal drop shadows instead of near-black bars', () => {
  const prevTheme = getTheme().id;
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');

    // Repro: catppuccin-latte, truecolor, 60x18
    setTheme('catppuccin-latte');
    const { bgLines, modalLines } = buildFixture(60, 18);
    const latteComp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
    assert.equal(latteComp.lines.length, 18);
    for (const row of latteComp.lines) {
      assert.equal(visibleLength(row), 60);
      assert.equal(row.includes(DARK_SHADOW_SGR), false, 'catppuccin-latte must not emit dark shadow RGB');
    }
    const bottomShadowRow = latteComp.lines[latteComp.topPad + latteComp.modalH];
    const rightShadowRow = latteComp.lines[latteComp.topPad + 1];
    assert.ok(bottomShadowRow.includes(LATTE_SHADOW_SGR), 'bottom shadow strip must use catppuccin-latte light shadow');
    assert.ok(rightShadowRow.includes(LATTE_SHADOW_SGR), 'right shadow edge must use catppuccin-latte light shadow');

    // Gruvbox Light uses its own warm parchment shadow
    setTheme('gruvbox-light');
    const gruvComp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
    for (const row of gruvComp.lines) {
      assert.equal(visibleLength(row), 60);
      assert.equal(row.includes(DARK_SHADOW_SGR), false, 'gruvbox-light must not emit dark shadow RGB');
    }
    assert.ok(
      gruvComp.lines[gruvComp.topPad + gruvComp.modalH].includes(GRUVBOX_LIGHT_SHADOW_SGR),
      'gruvbox-light shadow must use warm parchment palette colors'
    );
  } finally {
    setTheme(prevTheme);
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});

test('#592: custom light theme without light selBg falls back to light-neutral shadow', () => {
  const prevTheme = getTheme().id;
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-light-shadow-592-'));
  try {
    fs.writeFileSync(
      path.join(tmpDir, 'minimal-light.json'),
      JSON.stringify({
        id: 'minimal-light',
        name: 'Minimal Light',
        mode: 'light',
        palette: {
          text: '#222222',
        },
      }),
      { mode: 0o600 }
    );
    reloadThemes({ themesDir: tmpDir });
    setColorEnabled(true);
    setIconMode('unicode');
    setTheme('minimal-light');

    const { bgLines, modalLines } = buildFixture(60, 18);
    const comp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
    const bottomShadowRow = comp.lines[comp.topPad + comp.modalH];
    assert.equal(bottomShadowRow.includes(DARK_SHADOW_SGR), false);
    assert.ok(
      bottomShadowRow.includes('\x1b[48;2;204;208;218m'),
      'custom light theme with dark fallback selBg must use light-neutral shadow background'
    );
  } finally {
    reloadThemes({ themesDir: path.join(tmpDir, 'nonexistent') });
    setTheme(prevTheme);
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#592: dark themes and NO_COLOR output remain unchanged', () => {
  const prevTheme = getTheme().id;
  const prevColor = isColorEnabled();
  const prevIcons = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');
    const { bgLines, modalLines } = buildFixture(60, 18);

    for (const darkId of ['copper-slate', 'catppuccin-mocha']) {
      setTheme(darkId);
      const comp = compositeCenteredOverlay(bgLines, modalLines, 60, 18, { withMeta: true });
      const bottomShadowRow = comp.lines[comp.topPad + comp.modalH];
      const rightShadowRow = comp.lines[comp.topPad + 1];
      assert.ok(bottomShadowRow.includes(DARK_SHADOW_SGR), `${darkId} bottom shadow must remain unchanged`);
      assert.ok(rightShadowRow.includes(DARK_SHADOW_SGR), `${darkId} right shadow must remain unchanged`);
    }

    // NO_COLOR produces identical zero-ANSI output on light and dark themes
    setColorEnabled(false);
    setTheme('catppuccin-latte');
    const noColorModal = renderBox({ title: 'Backups', width: 44, height: 10, content: [' Snapshot 1'], focused: true });
    const latteNoColor = compositeCenteredOverlay(bgLines, noColorModal, 60, 18);
    setTheme('copper-slate');
    const darkNoColor = compositeCenteredOverlay(bgLines, noColorModal, 60, 18);
    assert.deepEqual(latteNoColor, darkNoColor, 'NO_COLOR output must be identical across light and dark themes');
    for (const row of latteNoColor) {
      assert.equal(row.includes('\x1b'), false, 'NO_COLOR must emit zero ANSI escapes');
      assert.equal(visibleLength(row), 60);
    }
  } finally {
    setTheme(prevTheme);
    setColorEnabled(prevColor);
    setIconMode(prevIcons);
  }
});
});
