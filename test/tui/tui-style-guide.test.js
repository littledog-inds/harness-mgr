import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getIconMode, isColorEnabled, setColorEnabled, setIconMode, statusBadge, stripAnsi, visibleLength } from '../../src/ansi.js';
import { STATUS_VOCAB } from '../../src/status-vocab.js';
import { setTruncateStyle, truncateVisible } from '../../src/text.js';
import { computeUpdateStatus } from '../../src/versions.js';
import { formatTableRow } from '../../src/cli/layout.js';
import { formatLatestDisplay, resolveStatusBadgeKey } from '../../src/tui/lists.js';
import { buildInspectorPanel, buildMasterPanel } from '../../src/tui/render-panels.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { truncatePathMiddle } from '../../src/tui/hints.js';
import { TUI_BREAKPOINTS } from '../../src/tui/primitives.js';
import { checkTuiStyle } from '../../scripts/lib/tui-style.mjs';
import {
  ASCII_CUT, ASCII_PATH_CUT, aggregateSurfaceMetrics, checkFooterParity, compareUxMetrics, evaluateFrameInvariants,
} from '../../scripts/lib/ux-invariants.mjs';
import { buildBaselinePayload, DEFAULT_BASELINE_PATH, PR_VARIANTS, PR_VIEWPORTS, runUxCheck } from '../../scripts/ux-check.mjs';
import { runGallery } from '../../scripts/ux-gallery.mjs';
import { UX_SURFACES } from '../../scripts/lib/ux-surfaces.mjs';

const guide = fs.readFileSync(new URL('../../docs/tui-style-guide.md', import.meta.url), 'utf8');
const section = (n) => `docs/tui-style-guide.md §${n} `;
const panel = 'src/tui/render-panels.js';

test('#1215: the guide covers every section, breakpoint, and registered inventory status', () => {
  assert.deepEqual([...guide.matchAll(/^## (\d+)\. /gm)].map((m) => +m[1]), Array.from({ length: 12 }, (_, i) => i + 1));
  assert.deepEqual(Object.values(TUI_BREAKPOINTS), [60, 80, 104, 128]);
  for (const [key, entry] of Object.entries(STATUS_VOCAB)) {
    assert.ok(guide.includes(`| \`${key}\` | ${entry.full} | ${entry.compact} |`), section(4) + key);
    assert.ok(entry.explanation.trim(), section(4) + key);
  }
});

test('#1215 §4: every inventory badge follows STATUS_VOCAB, including fallback and compact widths', (t) => {
  const mode = getIconMode();
  const color = isColorEnabled();
  t.after(() => { setColorEnabled(color); setIconMode(mode); });
  for (const icons of ['ascii', 'unicode']) {
    setIconMode(icons);
    setColorEnabled(icons !== 'ascii');
    for (const [key, { compact, full }] of Object.entries(STATUS_VOCAB)) {
      const short = stripAnsi(statusBadge(key, visibleLength(compact)));
      assert.ok(short === compact || short.endsWith(' ' + compact), section(4) + key);
      assert.ok(visibleLength(statusBadge(key, 9)) <= 9, section(4) + key);
      assert.ok(stripAnsi(statusBadge(key)).endsWith(' ' + full), section(4) + key);
      if (icons === 'ascii') assert.match(statusBadge(key), /^[ -~]+$/, section(4) + key);
    }
    for (const key of ['made-up', 'constructor', '__proto__']) {
      assert.equal(statusBadge(key), statusBadge('unknown'), section(4) + key);
    }
  }
  for (const itemKind of ['skill', 'utility', 'mcp', 'lsp']) {
    assert.equal(resolveStatusBadgeKey({ itemKind, updateStatus: 'managed' }), 'installed', section(4) + itemKind);
  }
  assert.deepEqual(checkTuiStyle(panel, 'statusBadge(`installed`); statusBadge(`${key}`); statusBadge(`needs-` + `repair`);'), []);
  assert.deepEqual(checkTuiStyle(panel, fs.readFileSync(new URL('../../' + panel, import.meta.url), 'utf8')), []);
  for (const source of [
    'statusBadge(`made-up`)', 'statusBadge(`bad\\x2dkey`)',
    "const stCol = theme.ok('looks fine');", "const stCol = padCol('custom', width);",
    "kvRow('Status', theme.muted('maybe'), width)", "statusBadge('whatever')",
  ]) {
    assert.ok(checkTuiStyle(panel, source).some((s) => s.includes(section(4))), source);
  }
});

test('#1215 §3: widget lint decodes literals on Windows, macOS, Linux and WSL paths', () => {
  for (const file of ['src/tui/card.js', 'src\\tui\\nested\\card.js', 'src/tui/widgets/render.js', 'src/tui/card.mjs']) {
    for (const source of [
      "const line = '╔';", "const line = '\\u2500';", "const red = '\\x1b[31m';", "const red = '\\u001B[38;2;1;2;3m';",
      "const red = '\\u{9b}91m';", 'const line = `${name}┘`;', 'const line = `\\x1b[${color}m`;', 'const line = `${name}\\u{2502}`;',
    ]) assert.ok(checkTuiStyle(file, '// header\r\n' + source).some((s) => s.includes(':2: ' + section(3))), file + source);
    assert.deepEqual(checkTuiStyle(file, "// ── title\nconst key = '\\x1b[A'; const paste = '\\x1b[200~'; const re = /[─│]/;"), []);
  }
  for (const file of ['render.js', 'ansi.js', 'lifecycle-controller.js', 'about-logo.js']) {
    assert.deepEqual(checkTuiStyle('src/tui/' + file, "const border = '─';"), []);
  }
});

function expectRule(text, ruleId, n, surface = { kind: 'tab' }) {
  const result = evaluateFrameInvariants(text, { surface });
  assert.equal(result.ok, false);
  assert.ok(result.violations.some((v) => v.ruleId === ruleId && v.message.includes(section(n))), JSON.stringify(result.violations));
}

test('#1215 §7: compare the same surface and viewport before aggregation, and reject empty modal footers', () => {
  const capture = (screen, viewport, noColor, text) => ({
    screen, viewport, noColor, icons: noColor ? 'ascii' : 'unicode', metrics: evaluateFrameInvariants(text).metrics,
  });
  const frames = [
    capture('list', '60x18', true, '[q] quit'),
    capture('list', '110x32', false, ' Enter  open   q  quit'),
    capture('list', '110x32', true, '[Enter] open  [q] quit'),
    capture('list', '60x18', false, ' q  quit'),
  ];
  assert.deepEqual(checkFooterParity(frames), []);
  frames[3] = capture('list', '60x18', false, ' Enter  open   q  quit');
  const errors = checkFooterParity(frames);
  assert.equal(errors.length, 1);
  assert.ok(errors[0].message.includes(section(7) + 'Footers & Keycaps: list@60x18'));
  for (const kind of ['modal', 'picker', 'action-menu', 'submenu']) {
    expectRule('Options\n----------\nNo hints', 'footer-item-budget', 7, { kind });
  }
  expectRule('[a] add  [b] back  [c] copy  [d] drop  [e] edit  [q] quit', 'footer-item-budget', 7);
});

test('#1215 §§4,5,9: reject cryptic labels, raw codes and unchanged versions in plain and styled frames', () => {
  for (const label of ['inst', 'unk', 'Skl', 'SKL', 'Upd', 'Iss']) {
    expectRule(`│ ${label} │\r\n[q] quit`, 'cryptic-label', 4);
  }
  for (const text of ['BAD_CONFIG: retry', 'ERROR: \x1b[31mDISK_IO_ERROR:\x1b[0m retry']) {
    expectRule(text, 'raw-error-code', 9);
  }
  for (const pair of ['A -> A', '1.2.3 → 1.2.3', 'v1.2.3-rc.1 -> 1.2.3-rc.1']) {
    expectRule('Version  ' + pair + '\n[q] quit', 'unchanged-version', 5);
  }
  const clean = 'Installed  unknown  Skill  1.2.3 → 1.2.4\r\n[Esc] close';
  assert.deepEqual(evaluateFrameInvariants(clean).violations, []);
  assert.ok(evaluateFrameInvariants('E-01 2x  JSON_PARSE: data\n[Esc] close', { surface: { id: 'error-inbox' } }).ok);
  expectRule('JSON_PARSE: retry\n[Esc] close', 'raw-error-code', 9, { id: 'error-inbox' });
});

test('#1215 §9: a toast must not repeat a footer notice, even with short or clipped copy', () => {
  expectRule('+---- ! Busy [N] ---+\r\nERROR: Busy  [Esc] dismiss', 'duplicate-toast-footer', 9);
  expectRule('╰──── ✗ Retry failed… ──╯\n✗ ERROR: Retry failed again  Esc dismiss', 'duplicate-toast-footer', 9);
  assert.ok(evaluateFrameInvariants('+---- ! Done ---+\nERROR: Busy  [Esc] dismiss').ok);
});

test('#1215 §5: ratchet geometry.truncations per surface and viewport, including a hidden narrow regression', () => {
  const metrics = (narrow, wide) => aggregateSurfaceMetrics([['60x18', narrow], ['110x32', wide]].map(([viewport, count]) => ({
    surfaceId: 'demo', viewport, metrics: evaluateFrameInvariants('…'.repeat(count) + '\n[q] quit').metrics,
  })));
  const baseline = buildBaselinePayload(metrics(1, 3));
  assert.equal(baseline.surfaces.demo.truncations, 3);
  assert.equal(baseline.surfaces.demo.byViewport['60x18'].truncations, 1);
  const result = compareUxMetrics(baseline, metrics(2, 3));
  assert.equal(result.ok, false);
  assert.equal(result.regressions.length, 1);
  assert.equal(result.regressions[0].viewport, '60x18');
  assert.ok(result.regressions[0].message.includes(section(5)));
  assert.equal(compareUxMetrics(baseline, metrics(0, 2)).ok, true);
  assert.ok(compareUxMetrics(baseline, metrics(1, 4)).regressions.some((r) => !r.viewport && r.metric === 'truncations'));
  const checked = JSON.parse(fs.readFileSync(DEFAULT_BASELINE_PATH, 'utf8'));
  for (const { id } of UX_SURFACES) {
    const entry = checked.surfaces[id];
    for (const bucket of [entry, ...PR_VIEWPORTS.map((v) => entry.byViewport[v])]) {
      assert.ok(Number.isInteger(bucket.asciiPathTruncations) && bucket.asciiPathTruncations >= 0, section(5) + id);
      assert.ok(Number.isInteger(bucket.asciiTruncations) && bucket.asciiTruncations >= 0, section(5) + id);
      assert.ok(Number.isInteger(bucket.truncations) && bucket.truncations >= 0, section(5) + id);
    }
  }
});

test('#1215 §5: About uses fixed paths so host directory lengths cannot expose clipped rows', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ux-about-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 }));
  const { frames, failures } = await runGallery({
    outDir: root, png: false, variants: PR_VARIANTS, viewports: ['140x40'],
    screens: UX_SURFACES.filter((s) => s.id === 'about'),
  });
  assert.deepEqual(failures, []);
  assert.equal(frames.length, PR_VARIANTS.length);
  for (const frame of frames) {
    const text = fs.readFileSync(path.join(root, frame.files.text), 'utf8');
    assert.match(text, /Install +~\/src\/harness-mgr/);
    assert.match(text, /Config +~\/Library\/Application Support\/harness-mgr/);
    assert.doesNotMatch(text, /hm-soak-/);
    assert.equal(frame.metrics.truncations, 0, frame.id);
  }
});

test('#1215: ux:check rejects asymmetric captures and protects the baseline from partial refreshes', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ux-style-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const baselinePath = path.join(root, 'baseline.json');
  let asciiFooter = '[q] quit';
  const opts = {
    baselinePath,
    screens: [UX_SURFACES.find((s) => s.id === 'installed')],
    startSession({ variant }) {
      let modal = null;
      let size;
      return {
        stop() {},
        call(method, args) {
          if (method === 'resize') size = args;
          if (method === 'screen') return { ...size, text: 'Inventory\nList\n' + (variant.noColor ? asciiFooter : ' q  quit') };
          if (method === 'keys') {
            const key = args.keys[0];
            if (key === 'enter') modal = 'actionMenu';
            if (key === 'm') modal = 'more';
            if (key === '?') modal = 'help';
            if (key === 'escape') modal = modal === 'more' ? 'actionMenu' : null;
          }
          return { activeModal: modal === 'more' ? 'actionMenu' : modal, tab: 'installed', selected: 0 };
        },
      };
    },
  };
  assert.ok((await runUxCheck({ ...opts, initBaseline: true })).ok);
  const before = fs.readFileSync(baselinePath, 'utf8');
  await assert.rejects(runUxCheck({ ...opts, viewports: ['60x18'], updateBaseline: true }), /§5 .*missing capture/);
  asciiFooter = '[q] quit  [r] refresh';
  const result = await runUxCheck(opts);
  assert.equal(result.ok, false);
  assert.equal(result.styleViolations.filter((v) => v.ruleId === 'footer-parity').length, PR_VIEWPORTS.length);
  await assert.rejects(runUxCheck({ ...opts, updateBaseline: true }), /§7 Footers/);
  asciiFooter = '[q] quit  |  BAD_CONFIG: retry';
  await assert.rejects(runUxCheck({ ...opts, initBaseline: true }), /§9 Notices/);
  assert.equal(fs.readFileSync(baselinePath, 'utf8'), before);
});

test('#1215 §4: absent feeds and unprobed workspace LSPs do not imply app ownership or a verified install', () => {
  const cli = { installed: true, itemKind: 'cli', latestSource: { type: 'none' }, updateAction: { label: 'Manual update required' } };
  const manual = { ...cli, updateStatus: computeUpdateStatus(cli) };
  assert.equal(manual.updateStatus, 'managed');
  assert.equal(resolveStatusBadgeKey(manual), 'installed');
  assert.equal(formatLatestDisplay(manual), '—');
  for (const source of [{ managedByApp: 'Editor' }, { packageManager: 'app-bundle' }, { packageManager: 'ide-extension' }]) {
    const bundled = { ...manual, ...source };
    assert.equal(resolveStatusBadgeKey(bundled), 'app-managed');
    assert.equal(formatLatestDisplay(bundled), 'via app');
  }
  for (const lsp of [{ workspaceRelative: true }, { status: 'workspace-relative' }]) {
    const item = { itemKind: 'lsp', lsp: { ...lsp, path: null }, updateStatus: 'managed' };
    assert.equal(resolveStatusBadgeKey(item), 'workspace');
    assert.equal(resolveStatusBadgeKey({ ...item, updateStatus: 'needs-repair' }), 'needs-repair');
  }
});

test('#1215 §5: narrow CLI cells drop the icon before cutting the status', () => {
  for (const key of ['up-to-date', 'app-managed', 'unknown']) {
    const cell = statusBadge(key, 8);
    assert.equal(stripAnsi(formatTableRow([cell], [8], 0)).trim(), STATUS_VOCAB[key].compact);
  }
});

test('#1215 §5: ASCII-only truncation regressions fail even below the Unicode ceiling', (t) => {
  t.after(() => setTruncateStyle({ isAsciiIcons: () => getIconMode() === 'ascii', isColorEnabled }));
  setTruncateStyle({ isAsciiIcons: () => true, isColorEnabled: () => false, asciiEllipsis: ASCII_CUT, asciiPathMarker: ASCII_PATH_CUT });
  const render = (width) => {
    const text = '1.2.3  file.js  ' + truncateVisible('long name', width) + '\n[q] quit';
    const inv = evaluateFrameInvariants(text, { ascii: true });
    return aggregateSurfaceMetrics([
      { surfaceId: 'demo', viewport: '60x18', metrics: inv.metrics },
      { surfaceId: 'demo', viewport: '60x18', metrics: { truncations: 4 } },
    ]);
  };
  const before = buildBaselinePayload(render(12));
  assert.equal(before.surfaces.demo.asciiTruncations, 0);
  const after = render(5);
  assert.equal(after.surfaces.demo.asciiTruncations, 1);
  const result = compareUxMetrics(before, after);
  assert.equal(result.ok, false);
  assert.ok(result.regressions.some((r) => r.metric === 'asciiTruncations' && r.viewport === '60x18' && r.message.includes(section(5))));
});

test('#1215 §4: a native WSL installation does not inherit the Windows app owner', () => {
  const harness = { id: 'cursor', name: 'Cursor', installedVersion: '1.0.0', updateOwner: 'native', activePath: '/opt/bin/cursor-agent' };
  const state = createInitialTuiState({
    tab: 0, selected: [1], tabFilter: { installed: 'wsl' }, renderWin: true,
    harnesses: [{ id: harness.id, name: harness.name, managedByApp: 'Cursor', updateStatus: 'managed', latestSource: { type: 'none' } }],
    wslInfo: { available: true, distros: [{ name: 'Linux', state: 'Running' }] },
    wslScans: { Linux: { scanned: true, harnesses: [harness] } },
  });
  for (const lines of [buildMasterPanel(state, 84, 20), buildInspectorPanel(state, 52, 20)]) {
    const text = stripAnsi(lines.join('\n'));
    assert.match(text, /\binstalled\b/);
    assert.doesNotMatch(text, /via app|app-managed/);
  }
});

test('#1215 §§5,9: count ASCII path cuts once and compare clipped notices as displayed', (t) => {
  const mode = getIconMode();
  t.after(() => {
    setIconMode(mode);
    setTruncateStyle({ isAsciiIcons: () => getIconMode() === 'ascii', isColorEnabled });
  });
  setIconMode('ascii');
  setTruncateStyle({ isAsciiIcons: () => true, isColorEnabled: () => false, asciiEllipsis: ASCII_CUT, asciiPathMarker: ASCII_PATH_CUT });
  const measure = (file, width) => {
    const text = truncatePathMiddle(file, width) + '\n[q] quit';
    const inv = evaluateFrameInvariants(text, { ascii: true });
    return aggregateSurfaceMetrics([{ surfaceId: 'paths', viewport: '60x18', metrics: inv.metrics }]);
  };
  for (const file of ['/opt/tools/versions/demo.js', 'C:\\tools\\versions\\demo.js', '/mnt/c/tools/versions/demo.js']) {
    const before = buildBaselinePayload(measure(file, 60));
    const after = measure(file, 16);
    assert.equal(after.surfaces.paths.asciiPathTruncations, 1);
    assert.equal(after.surfaces.paths.asciiTruncations, 0);
    assert.ok(compareUxMetrics(before, after).regressions.some((r) => r.metric === 'asciiPathTruncations'));
  }
  const literal = evaluateFrameInvariants(truncateVisible('v..name', 4), { ascii: true });
  assert.equal(literal.metrics.asciiPathTruncations, 0);
  assert.equal(literal.metrics.truncations, 1);
  const toast = truncateVisible('Retry failed again', 10);
  const inv = evaluateFrameInvariants(`+---- ! ${toast} ---+\nERROR: Retry failed again  [Esc] dismiss`, { ascii: true });
  assert.equal(inv.metrics.truncations, 1);
  assert.equal(inv.metrics.duplicateNotices, 1);
});
