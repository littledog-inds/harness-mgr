import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { sliceVisible, stripAnsi, visibleLength, wrapText } from '../../src/ansi.js';
import { buildDoctorMasterPanel, buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { buildEcosystemMasterPanel } from '../../src/tui/ecosystem.js';
import { getListForTab } from '../../src/tui/lists.js';
import { buildInspectorPanel, buildMasterPanel } from '../../src/tui/render-panels.js';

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
