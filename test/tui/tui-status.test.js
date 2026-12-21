import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  getIconMode, isColorEnabled, setColorEnabled, setIconMode, statusBadge, stripAnsi, visibleLength,
} from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { STATUS_VOCAB, resolveStatusBadgeKey } from '../../src/status-vocab.js';
import { BREAKPOINTS, doctorColumns, installedColumns } from '../../src/tui/layout.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { buildFooter, buildMasterPanel } from '../../src/tui/render-panels.js';
import { ScreenController } from '../../src/tui/screen-controller.js';
import { handleViewKeypress } from '../../src/tui/keypress/global.js';
import { renderFrame } from '../../src/tui/render.js';
import { PR_VIEWPORTS, PR_VARIANTS } from '../../scripts/ux-check.mjs';
import { evaluateFrameInvariants } from '../../scripts/lib/ux-invariants.mjs';

const color = isColorEnabled();
const icon = getIconMode();
after(() => { setIconMode(icon); setColorEnabled(color); });

const uv = {
  id: 'uv', name: 'uv', installed: true, version: '0.12.0', inPath: true, source: 'PATH',
  latestVersion: '0.13.17', updateStatus: 'outdated', updateAction: null,
};
const tool = (n) => ({ id: 'tool-' + n, name: 'Catalog tool ' + n, discoverKind: 'cli', via: 'npm' });
const finding = { key: 'setup', title: 'Check the configuration file', severity: 'warn', kind: 'config-syntax', fixTier: 'manual-guided' };
function fixture(tab, changes = {}) {
  return createInitialTuiState({
    config: { ...DEFAULT_CONFIG, viewMode: 'full' },
    tab, utilities: [uv], discoverCatalog: [tool(1)],
    doctorDiagnostics: {
      items: [finding], summary: { warnings: 1, errors: 0, toolchainsTotal: 8, toolchainsReady: 8 },
      nodeRuntime: { version: '22.0.0', manager: { label: 'unknown' } },
    },
    ecosystem: { skills: [{ name: 'skill-abcdefghijkl', path: '/opt/skills/SKILL.md' }] },
    ...changes,
  });
}

test('#1214 status vocabulary distinguishes app bundles, tools, skills and unknown inputs', () => {
  for (const [key, entry] of Object.entries(STATUS_VOCAB)) {
    assert.ok(entry.explanation && entry.compact && entry.full, key);
    assert.ok(stripAnsi(statusBadge(key)).endsWith(entry.full), key);
    assert.ok(stripAnsi(statusBadge(key, entry.compact.length)).endsWith(entry.compact), key);
  }
  assert.match(stripAnsi(statusBadge('__proto__')), /unknown$/);
  const bundle = { updateStatus: 'managed', packageManager: 'app-bundle' };
  for (const itemKind of ['skill', 'lsp', 'app', 'mcp', 'utility', 'tui']) {
    assert.equal(resolveStatusBadgeKey({ ...bundle, itemKind }), 'installed');
  }
  assert.equal(resolveStatusBadgeKey({ ...bundle, itemKind: 'cli' }), 'app-managed');
  assert.equal(resolveStatusBadgeKey({ itemKind: 'cli', updateStatus: 'managed' }), 'installed');
  assert.equal(resolveStatusBadgeKey({ ...uv, itemKind: 'utility' }), 'outdated-manual');
  assert.equal(resolveStatusBadgeKey({ ...uv, itemKind: 'utility', updateAction: { cmd: 'brew' } }), 'outdated');
});

test('#1214 column budgets preserve names, issues, gutters and batch prefixes', () => {
  assert.deepEqual(Object.values(BREAKPOINTS), [60, 80, 104, 128]);
  for (let w = 58; w <= 160; w++) {
    for (const cb of [0, 4]) {
      const c = installedColumns(w, cb);
      assert.equal(c.typeW + c.nameW + c.verW + c.latW + c.stW + c.srcW + cb + 3, w);
      assert.ok(c.nameW - 1 >= 18 && c.stW - 1 >= 9);
    }
    for (const prefix of [2, 4, 6]) {
      const cols = doctorColumns(w, prefix).filter(Boolean);
      assert.ok(cols[1] >= 28);
      assert.equal(cols.reduce((sum, n) => sum + n, prefix) + cols.length - 1, w);
    }
  }
  assert.equal(doctorColumns(58, 2)[3], 0);
  assert.ok(doctorColumns(80, 2)[3] > 0);
  assert.ok(installedColumns(90, 0).nameW > installedColumns(80, 0).nameW);
  assert.ok(installedColumns(90, 0).nameW > 20);
});

test('#1214 ux:check covers the four tabs in color and NO_COLOR ASCII at every viewport', () => {
  assert.deepEqual(PR_VIEWPORTS, ['60x18', '110x32', '140x40']);
  assert.deepEqual(PR_VARIANTS.map(v => [v.icons, v.noColor]), [['unicode', false], ['ascii', true]]);
  for (const { icons, noColor } of PR_VARIANTS) {
    setColorEnabled(!noColor);
    setIconMode(icons);
    for (const [tab, id] of ['installed', 'discover', 'doctor', 'ecosystem'].entries()) {
      const state = fixture(tab);
      for (const viewport of [...PR_VIEWPORTS, '127x32', '128x32', '60x18']) {
        const [cols, rows] = viewport.split('x').map(Number);
        const hits = {};
        const raw = renderFrame(state, cols, rows, hits);
        const text = stripAnsi(raw);
        const lines = text.split('\n');
        assert.equal(lines.length, rows);
        for (const line of lines) assert.equal(visibleLength(line), cols, line);
        if (noColor) {
          assert.doesNotMatch(raw, /\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7]|38;|48;)/);
          assert.doesNotMatch(text, /[─│╭▲·▸]/);
        }
        const result = evaluateFrameInvariants(text, { surface: { kind: 'tab', id }, viewport: { cols, rows }, noColor });
        assert.deepEqual(result.violations, [], id + ' ' + viewport + ' ' + JSON.stringify(result.violations));
        if (cols >= 104) assert.ok(hits.inspectorBounds.endCol - hits.inspectorBounds.startCol + 1 >= 36);
        if (tab === 1 || tab === 3) {
          assert.equal(/Categories|Sections/.test(lines[2]), cols >= 128, lines[2]);
          if (tab === 1 && cols >= 128) assert.match(text, /hide installed/);
          if (tab === 3) assert.match(lines[hits.rows[0].row - 1], /skill-abcdefghijkl/);
        }
        const footer = lines.at(-1);
        assert.match(footer, [/uv: /, /Cata.*: /, /Check?.*: /, /skil.*: /][tab]);
        if (tab === 0) {
          assert.match(lines[hits.rows[0].row - 1], cols === 60 ? /by hand/ : /manual update/);
          if (cols >= 110) assert.match(footer, /uv: 0\.13\.17 available - update manually via PATH/);
        }
        if (tab === 2) {
          assert.doesNotMatch(lines[4], /8\/8 tools|node v|unknown|0 err/);
          assert.equal(text.match(/ask agent/g)?.length, 1);
          if (cols === 60) assert.doesNotMatch(text, /INFO \/ SIZE/);
        }
        if (tab === 3) assert.equal(text.match(/\bv\]? +(view|preview)\b/g)?.length, 1);
      }
    }
  }
});

test('#1214 Discover NEW is useful at 25%, hidden above it, and follows the filtered list', () => {
  for (const count of [1, 2, 4]) {
    const discoverCatalog = Array.from({ length: 4 }, (_, i) => ({ ...tool(i), isNew: i < count }));
    const state = fixture(1, { discoverCatalog });
    const panel = stripAnsi(buildMasterPanel(state, 90, 16).join('\n'));
    assert.equal(panel.match(/\bNEW\b/g)?.length || 0, count === 1 ? 1 : 0);
    assert.match(panel, /available/);
    assert.doesNotMatch(panel, /Apps? 0|MCP 0|Skills? 0/);
    assert.doesNotMatch(stripAnsi(buildMasterPanel({ ...state, filter: 'tool 0' }, 90, 16).join('\n')), /\bNEW\b/);
  }
});

test('#1214 Discover keeps the tool name and feed reason visible at the three-pane boundary', () => {
  const name = 'abcdefghijklmnopqr';
  const discoverCatalog = [{ ...tool(0), name, discoverTier: 'essential', isNew: true }];
  for (const [filter, reason] of [['essential', '[essential]'], ['for-you', '[gap: essential tool]']]) {
    const state = fixture(1, { discoverCatalog, tabFilter: { discover: filter } });
    const hits = {};
    const lines = stripAnsi(renderFrame(state, 128, 32, hits)).split('\n');
    const row = lines[hits.rows[0].row - 1].slice(0, hits.inspectorBounds.startCol - 1);
    assert.ok(row.includes(name) && row.includes(reason), row);
    assert.doesNotMatch(row, /\bNEW\b/);
  }
});

test('#1214 selection follows sort, filters and clamping and yields to notices and progress', () => {
  const state = fixture(0, { utilities: [uv, { ...uv, name: 'fd', id: 'fd', updateStatus: 'up-to-date' }],
    tabSort: { installed: 'name' }, selected: [0, 0, 0, 0] });
  const footer = changes => stripAnsi(buildFooter({ ...state, ...changes }, 140));
  assert.match(footer({}), /fd: latest version installed/);
  assert.match(footer({ selected: [99] }), /uv: 0\.13\.17 available/);
  assert.match(footer({ filter: 'uv' }), /uv: /);
  assert.doesNotMatch(footer({ filter: 'absent' }), /uv: |fd: /);
  assert.doesNotMatch(footer({ filtering: true }), /fd: /);
  assert.match(footer({ statusMessage: 'Checking versions' }), /Checking versions/);
  assert.doesNotMatch(footer({ statusMessage: 'Checking versions' }), /fd: /);
  const notice = footer({ notice: { level: 'error', text: 'Scan failed' } });
  assert.match(notice, /Scan failed/);
  assert.doesNotMatch(notice, /fd: |Enter/);
});

test('#1214 WSL and host scans keep separate update status', () => {
  const harness = { id: 'tool', name: 'Tool', installed: true, installedVersion: '1.0.0' };
  const state = fixture(0, {
    renderWin: true, harnesses: [{ ...harness, latestVersion: '2.0.0' }],
    wslInfo: { available: true, distros: [{ name: 'Linux', state: 'Running', version: '2' }] },
    wslScans: new Map([['Linux', { scanned: true, harnesses: [harness] }]]),
    tabFilter: { installed: 'wsl' }, selected: [1],
  });
  assert.match(stripAnsi(buildFooter(state, 140)), /Tool: update available in WSL/);
  assert.match(stripAnsi(buildFooter({ ...state, harnesses: [] }, 140)), /Tool: version status unknown in WSL/);
});

test('#1214 wide Skill Drift overlay hides missing duplicate metadata in both UX variants', async () => {
  const { buildUxFixtureState } = await import('../../scripts/lib/ux-fixtures.mjs');
  for (const { icons, noColor } of PR_VARIANTS) {
    setColorEnabled(!noColor);
    setIconMode(icons);
    const state = buildUxFixtureState('bloated-skill', { seedModal: 'skillDrift' });
    const text = stripAnsi(renderFrame(state, 140, 40));
    const result = evaluateFrameInvariants(text, {
      surface: { id: 'skill-drift', modalId: 'skillDrift', kind: 'modal' },
      viewport: { cols: 140, rows: 40 }, noColor,
    });
    assert.deepEqual(result.violations, [], icons);
  }
});

test('#1214 the footer shows the manual update source without paths, control codes or extra lines', () => {
  for (const source of ['winget', 'brew', 'apt', 'PATH']) {
    const state = fixture(0, { utilities: [{ ...uv, source }] });
    assert.ok(stripAnsi(buildFooter(state, 140)).includes('update manually via ' + source));
  }
  const state = fixture(0, { utilities: [{ ...uv, name: 'tool\n\x1b[31mtest', source: '/opt/private/bin' }] });
  const footer = stripAnsi(buildFooter(state, 140));
  assert.match(footer, /tool test: /);
  assert.doesNotMatch(footer, /\n|private/);
  const warning = { level: 'warn', text: 'Scan interrupted' };
  assert.match(stripAnsi(buildFooter({ ...state, filtering: true, notice: warning }, 60)), /Scan interrupted/);
});

test('#1214 app bundles respect update overrides and exclude IDE extensions', () => {
  const cli = { itemKind: 'cli', updateStatus: 'outdated', managedByApp: 'Editor extension' };
  assert.equal(resolveStatusBadgeKey({ ...cli, packageManager: 'ide-extension' }), 'outdated-manual');
  assert.equal(resolveStatusBadgeKey({ ...cli, packageManager: 'app-bundle', updateAction: { cmd: 'brew' } }), 'outdated');
  assert.equal(resolveStatusBadgeKey({ ...cli, source: 'app bundle' }), 'app-managed');
});

test('#1214 the next selection clears sort and filter feedback but preserves progress', async () => {
  const state = fixture(1, { discoverCatalog: [tool(1), tool(2)] });
  const screen = new ScreenController({
    state, stdout: {}, opts: { oscTitleEnabled: false, oscProgressEnabled: false }, cfg: {}, services: {},
  });
  const ctx = { state, core: { resetTabSelection: screen.resetTabSelection, render() {} }, actions: {} };
  await handleViewKeypress(ctx, 's', {});
  assert.match(stripAnsi(buildFooter(state, 120)), /Sort: /);
  screen.setSelection(1, 1);
  assert.match(stripAnsi(buildFooter(state, 120)), /Catalog tool [12]: available/);
  await handleViewKeypress(ctx, 'g', {});
  assert.match(state.statusMessage, /^Filter: /);
  screen.setSelection(1, 0);
  assert.equal(state.statusMessage, '');
  await handleViewKeypress(ctx, 's', {});
  state.statusMessage = 'Checking versions';
  screen.setSelection(1, 1);
  assert.match(stripAnsi(buildFooter(state, 120)), /Checking versions/);
});

test('#1214 compact Doctor footer preserves the PATH restart instruction', () => {
  const item = { ...finding, kind: 'path-pending-restart', severity: 'info' };
  const state = fixture(2, { doctorDiagnostics: { items: [item], summary: {} } });
  const footer = stripAnsi(renderFrame(state, 60, 18)).split('\n').at(-1);
  assert.match(footer, /restart/);
  assert.doesNotMatch(footer, /manual fix/);
});

test('#1214 Discover subcategory counts apply the same cap as the list', () => {
  const discoverCatalog = Array.from({ length: 14 }, (_, i) => ({
    ...tool(i), discoverKind: 'skill', skillCategory: 'workflow', subCategory: 'workflow',
  }));
  const state = fixture(1, { discoverCatalog, discoverLimit: 5, discoverCategoryBreakdown: true,
    tabFilter: { discover: 'skill' } });
  const bar = stripAnsi(renderFrame(state, 120, 32)).split('\n')[4];
  assert.match(bar, /All 5.*Workflow 5/);
});

test('#1214 Ecosystem scrolls to the active section and exposes clickable arrows', () => {
  const ecosystem = {
    skills: [{ name: 'skill' }], rules: [{ name: 'rule' }], hooks: [{ name: 'hook', broken: true }],
    lsps: [{ name: 'lsp' }], configs: [{ name: 'config' }], statuslines: [{ key: 'line' }],
    mcpServers: [{ name: 'server' }],
  };
  for (const cols of [60, 110, 127]) {
    const state = fixture(3, { ecosystem, tabFilter: { ecosystem: 'rule' } });
    const hits = {};
    const line = stripAnsi(renderFrame(state, cols, 32, hits)).split('\n')[3];
    const rule = hits.filterPills.find(p => p.filterId === 'rule');
    assert.ok(rule, line);
    assert.match(line.slice(rule.startCol - 1, rule.endCol), /Rules 1/);
    const left = hits.filterPillArrows.find(a => a.dir === 'left');
    assert.ok(left, line);
    const scroll = { ecosystem: { anchorFilter: left.anchorFilter, offset: left.targetOffset } };
    renderFrame({ ...state, tabFilterScroll: scroll }, cols, 32, hits);
    assert.ok(hits.filterPillArrows.some(a => a.dir === 'right'));
    assert.ok(hits.filterPills.every(p => p.endCol < hits.sortPill.startCol));
  }
});

test('#1445 Discover Apps warns when desktop detection is OFF, including narrow and empty views', () => {
  const app = { ...tool(1), discoverKind: 'app' };
  const state = fixture(1, { detectDesktopApps: false, discoverCatalog: [app], tabFilter: { discover: 'app' } });
  const title = (changes = {}, width = 90) =>
    stripAnsi(buildMasterPanel({ ...state, ...changes }, width, 16)[0]);
  assert.match(title(), /Desktop app detection is OFF - hm config desktop on/);
  assert.match(title({ discoverCatalog: [] }), /detection is OFF/);
  assert.match(title({ tabFilter: { discover: 'all' } }), /detection is OFF/);
  assert.match(title({}, 34), /Desktop scan OFF/);
  assert.match(title({ tab: 0, tabFilter: { installed: 'app' } }), /detection is OFF/);
  assert.doesNotMatch(title({ detectDesktopApps: true }), /OFF/);
  assert.doesNotMatch(title({ tabFilter: { discover: 'cli' } }), /OFF/);
});
