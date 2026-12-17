import test from 'node:test';
import assert from 'node:assert/strict';

import { getIconMode, setIconMode } from '../../src/ansi.js';
import { stripAnsi, visibleLength } from '../../src/text.js';
import { fitActionHints, packSegments, truncatePathMiddle } from '../../src/tui/hints.js';
import { SETTINGS_CATEGORIES, buildSettingsModal, createSettingsModalState, settingsCategoryWidth } from '../../src/tui/settings.js';
import { buildEcosystemInspectorPanel } from '../../src/tui/ecosystem.js';
import { buildInspectorPanel } from '../../src/tui/render-panels.js';
import { DEFAULT_CONFIG } from '../../src/config.js';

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
