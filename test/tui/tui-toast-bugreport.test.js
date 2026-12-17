// #507: the toast never collides with pane borders, and the bug report states host identity once.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-507-'));
const ENV = { HOME: ROOT, USERPROFILE: ROOT, LOCALAPPDATA: ROOT, XDG_CONFIG_HOME: ROOT, XDG_CACHE_HOME: ROOT, HM_CONFIG_DIR: path.join(ROOT, 'harness-mgr') };
const SAVED = {};
for (const [k, v] of Object.entries(ENV)) {
  SAVED[k] = process.env[k];
  process.env[k] = v;
}
after(() => {
  for (const [k, v] of Object.entries(SAVED)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ROOT);
});

const { createInitialTuiState, renderFrame } = await import('../../src/tui.js');
const { TABS } = await import('../../src/tui/state.js');
const { DEFAULT_CONFIG } = await import('../../src/config.js');
const { analyzeScreenGeometry } = await import('../../src/remote/geometry.js');
const { buildBugReportDraft } = await import('../../src/bug-report.js');
const { buildDiagnosticBundleFromState, formatDiagnosticBundleMarkdown } = await import('../../src/diagnostics.js');
const { getIconMode, setIconMode, isColorEnabled, setColorEnabled, stripAnsi, visibleLength } = await import('../../src/ansi.js');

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
