import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';

const __envIso = isolateProcessEnv(after, { prefix: "hm-tui-audits-", extraEnv: {"COLORTERM": "truecolor"}, deleteKeys: ["NO_COLOR", "HM_NO_COLOR", "HM_OFFLINE"] });

const {
  buildAsciiFrame,
  compositeCenteredOverlay,
  getIconMode,
  getTheme,
  isColorEnabled,
  renderBox,
  setColorEnabled,
  setIconMode,
  setTheme,
  stripAnsi,
  visibleLength,
  theme,
} = await import('../../src/ansi.js');
const ansi = await import('../../src/ansi.js');
const { cleanSkillNoticeText } = await import('../../src/skill-update-drift.js');
const { createSkillUpdateWatcher } = await import('../../src/tui/skill-update-drift.js');
const { buildConfirmModal, buildConfirmToggleLines } = await import('../../src/tui/modals.js');
const modals = await import('../../src/tui/modals.js');
const { buildSkillDriftModal } = await import('../../src/tui/skill-drift.js');
const { createPreviewActions } = await import('../../src/tui/actions/preview.js');
const { canOfferUninstall } = await import('../../src/tui/actions/uninstall.js');
const { createActionMenuController } = await import('../../src/tui/action-menu.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const stateMod = await import('../../src/tui/state.js');
const { buildHelpOverlay } = await import('../../src/tui/render.js');
const journal = await import('../../src/error-journal.js');
const { handleBugReportModalKeypress } = await import('../../src/tui/keypress/bug-report-modal.js');
const { handleErrorInboxKeypress } = await import('../../src/tui/keypress/error-inbox.js');
const inboxKeys = await import('../../src/tui/keypress/error-inbox.js');
const { createErrorInboxActions } = await import('../../src/tui/actions/error-inbox.js');
const { buildDoctorInspectorPanel } = await import('../../src/tui/doctor.js');
const { handleInstalledTabKeypress } = await import('../../src/tui/keypress/installed-tab.js');
const { buildInspectorPanel, buildFooter } = await import('../../src/tui/render-panels.js');
const panels = await import('../../src/tui/render-panels.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { renderShellInspector, buildShellProfileRows } = await import('../../src/tui/shell-profiles.js');
const shell = await import('../../src/tui/shell-profiles.js');
const { handleViewKeypress } = await import('../../src/tui/keypress/global.js');
const errorInbox = await import('../../src/tui/error-inbox.js');
const ecosystem = await import('../../src/tui/ecosystem.js');
const ecoTables = await import('../../src/tui/ecosystem-tables.js');
const installedHints = await import('../../src/tui/installed-hints.js');
const palette = await import('../../src/tui/palette.js');
const configMod = await import('../../src/config.js');
const tuiMod = await import('../../src/tui.js');

describe('tui-audit-690', () => {
// #690: v2.13.0 pre-release TUI audit fixes.

/** Run `fn` with color, icon mode and theme set, then restore them. */
function withUi({ color = true, icons = 'unicode', theme = null } = {}, fn) {
  const prev = [isColorEnabled(), getIconMode(), getTheme().id];
  try {
    setColorEnabled(color);
    setIconMode(icons);
    if (theme) setTheme(theme);
    return fn();
  } finally {
    setColorEnabled(prev[0]);
    setIconMode(prev[1]);
    setTheme(prev[2]);
  }
}

const hasLoneSurrogate = (s) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

// 1. Watcher render ------------------------------------------------------------------------------

function mkSkill(name, copies) {
  return {
    name,
    duplicateStatus: 'override',
    copyHashes: copies.map(({ dir, scope, version, hash }) => ({
      path: `/h/${dir}/skills/${name}/SKILL.md`,
      scope,
      version,
      hash,
      commit: null,
      updatedAt: null,
      isSymlink: false,
    })),
  };
}
const BEFORE = mkSkill('pdf', [
  { dir: '.agents', scope: 'Universal (~/.agents)', version: '1.0.0', hash: 'a1' },
  { dir: '.claude', scope: 'Claude (~/.claude)', version: '1.0.0', hash: 'a1' },
]);
const AFTER = mkSkill('pdf', [
  { dir: '.agents', scope: 'Universal (~/.agents)', version: '1.2.0', hash: 'b2' },
  { dir: '.claude', scope: 'Claude (~/.claude)', version: '1.0.0', hash: 'a1' },
]);

test('#690: the skill update watcher repaints after it raises a drift notice', async () => {
  const events = [];
  const w = createSkillUpdateWatcher({
    state: { config: { autoSyncSkills: false } },
    setNotice: (level) => events.push(`notice:${level}`),
    render: () => events.push('render'),
  });
  w.onEcosystemRefreshed({ skills: [BEFORE] });
  await w.onEcosystemRefreshed({ skills: [AFTER] });
  assert.deepEqual(events, ['notice:warn', 'render']);
});

test('#690: the watcher also repaints when the drift check fails', async () => {
  const events = [];
  const w = createSkillUpdateWatcher({
    state: { config: { autoSyncSkills: true } },
    deps: { plan: () => { throw new Error('boom'); } },
    setNotice: (level, text) => events.push(`notice:${level}:${text}`),
    render: () => events.push('render'),
  });
  w.onEcosystemRefreshed({ skills: [BEFORE] });
  await w.onEcosystemRefreshed({ skills: [AFTER] });
  assert.equal(events.at(-1), 'render');
  assert.ok(events.some((e) => e.startsWith('notice:')));
});

// 2. Notice sanitization -------------------------------------------------------------------------

test('#690: cleanSkillNoticeText never splits a surrogate pair or emoji cluster', () => {
  for (const text of ['😀'.repeat(50), `a${'😀'.repeat(50)}`, '👩‍💻'.repeat(40)]) {
    const out = cleanSkillNoticeText(text);
    assert.equal(hasLoneSurrogate(out), false, JSON.stringify(out));
    assert.ok(out.endsWith('…'));
    assert.ok(visibleLength(out) <= 64);
  }
  assert.equal(cleanSkillNoticeText('short'), 'short');
});

test('#690: cleanSkillNoticeText drops whole escape sequences, payload included', () => {
  const out = cleanSkillNoticeText('pdf\x1b]8;;https://evil.example/x\x07link\x1b]8;;\x07 \x1b[31mred\x1b[0m\u009b ', 160);
  assert.equal(out, 'pdflink red');
  assert.doesNotMatch(out, /evil|\[31m|\x1b/);
});

// 3/4. Confirm modal ----------------------------------------------------------------------------

test('#690: a long confirm title keeps the scroll position, corner, and a scroll cue at 60x18', () => {
  withUi({ color: false }, () => {
    const cf = { title: `Install ${'very-long-server-name-'.repeat(4)}`, lines: Array.from({ length: 30 }, (_, i) => `Line ${i}`) };
    const lines = buildConfirmModal(cf, 60, 11);
    const top = lines[0];
    assert.match(top, /1-\d+\/30 \(↑↓\) ─╮$/);
    assert.ok(lines.every((l) => visibleLength(l) === visibleLength(top)));
    const btnRow = lines.find((l) => l.includes('Confirm & Run'));
    assert.match(btnRow, /↑↓/, 'mid-width button row keeps the scroll cue');
  });
  withUi({ color: false, icons: 'ascii' }, () => {
    const lines = buildConfirmModal({ title: 'x'.repeat(80), lines: Array.from({ length: 30 }, () => 'y') }, 60, 11);
    assert.match(lines[0], /\(\^v\) -\+$/);
    assert.match(lines.find((l) => l.includes('Confirm & Run')), /\^v/);
  });
});

test('#690: a short confirm without scrolling keeps the old button row', () => {
  withUi({ color: false }, () => {
    const lines = buildConfirmModal({ title: 'Remove', lines: ['One line'] }, 60, 18);
    assert.doesNotMatch(lines.join('\n'), /↑↓/);
  });
});

test('#690: wrapped confirm toggle rows keep the styled prefix and hang under the label', () => {
  withUi({ color: true }, () => {
    const cf = {
      toggles: [
        { label: `Claude Code ${'harness-config-path-'.repeat(4)}`, note: 'already registered here', checked: true },
        { label: 'Codex', checked: false },
      ],
    };
    const lines = buildConfirmToggleLines(cf, 40);
    const plain = lines.map(stripAnsi);
    const first = plain.findIndex((l) => l.startsWith('[x]'));
    assert.ok(first > 0);
    assert.ok(lines[first].includes('\x1b['), 'first row keeps its ANSI styling');
    const labelCol = plain[first].indexOf('Claude Code');
    assert.ok(labelCol > 0);
    assert.equal(plain[first + 1].slice(0, labelCol).trim(), '', 'continuation hangs under the label');
    assert.notEqual(plain[first + 1][labelCol], ' ');
    for (const l of lines) assert.ok(visibleLength(l) <= 40, `${visibleLength(l)}: ${stripAnsi(l)}`);
    const noteLine = lines.find((l) => stripAnsi(l).includes('registered'));
    assert.ok(noteLine.includes('\x1b['), 'wrapped note stays muted');
    assert.ok(plain.at(-1).includes('Codex'));
    // The modal itself shows the styled prefix rather than flattening it.
    const modal = buildConfirmModal({ title: 'Pick', lines: ['Body'], ...cf }, 60, 30);
    const row = modal.find((l) => stripAnsi(l).includes('[x]'));
    assert.ok(row && /\x1b\[[0-9;]*m\[x\]/.test(row), 'checkbox keeps its color in the modal');
  });
  assert.deepEqual(buildConfirmToggleLines({}, 40), []);
});

// 5/6. Resolve Skill Drift ------------------------------------------------------------------------

function driftItem(name, n = 12) {
  const copyHashes = Array.from({ length: n }, (_, i) => ({
    path: `/opt/skills/s${i}/${name}/SKILL.md`,
    realPath: `/opt/skills/s${i}/${name}/SKILL.md`,
    scope: `Scope ${i}`,
    hash: i === 0 ? 'aaa' : `h${i}`,
    version: i === 0 ? '2.0.0' : '1.0.0',
    isSymlink: false,
    isDanglingSymlink: false,
  }));
  const skill = { name, scopes: copyHashes.map((c) => c.scope), paths: copyHashes.map((c) => c.path), copyHashes };
  return { kind: 'skill-override', title: name, skill, path: skill.paths[0] };
}

test('#690: Resolve Skill Drift keeps PgUp/PgDn and the border corner at 60x18', () => {
  for (const icons of ['unicode', 'ascii']) {
    withUi({ color: false, icons }, () => {
      const meta = { maxScroll: 0 };
      const { lines } = buildSkillDriftModal({ item: driftItem(`a-really-long-skill-name-${'x'.repeat(40)}`), selected: 0 }, 60, 14, meta);
      assert.ok(meta.maxScroll > 0);
      const corner = icons === 'ascii' ? '+' : '╮';
      const top = stripAnsi(lines[0]);
      assert.ok(top.endsWith(`PgUp/PgDn ${icons === 'ascii' ? '-' : '─'}${corner}`), top);
      assert.equal(visibleLength(lines[0]), 60);
    });
  }
});

test('#690: Resolve Skill Drift prints non-ASCII names and paths verbatim under --ascii', () => {
  withUi({ color: false, icons: 'ascii' }, () => {
    const name = 'démo★';
    const out = buildAsciiFrame(() => buildSkillDriftModal({ item: driftItem(name, 2), selected: 0 }, 100, 30).lines.join('\n'));
    assert.ok(out.includes(`Resolve Skill Drift | ${name}`), out);
    assert.ok(out.includes(`/opt/skills/s1/${name}`), out);
    assert.doesNotMatch(out, /d\?mo/);
    const chrome = out.split(name).join('');
    assert.equal(chrome.match(/[^\x00-\x7f]/g), null, 'chrome stays 7-bit');
  });
});

test('#690: jumping from the Diff Viewer to Doctor closes Resolve Skill Drift', () => {
  const skill = driftItem('demo', 2).skill;
  const state = createInitialTuiState({ loading: false });
  state.doctorDiagnostics = { items: [{ key: 'skill-override:demo', kind: 'skill-override', severity: 'info', title: 'Skill demo', skill, path: skill.paths[0], bucket: 'ecosystem' }] };
  state.skillDriftModal = { item: driftItem('demo', 2), selected: 0 };
  state.diffModal = { title: 'diff' };
  const actions = createPreviewActions({
    state,
    runtime: {},
    services: {},
    core: { setNotice: () => {}, render: () => {}, resetTabSelection: () => {}, getActiveSelectionIdx: () => 0 },
    actions: {},
  });
  actions.openSkillInDoctor({ kind: 'skill-override', skill, name: 'demo' });
  assert.equal(state.diffModal, null);
  assert.equal(state.skillDriftModal, null, 'the drift modal must not stay on top of Doctor');
});

// 8. System theme shadow --------------------------------------------------------------------------

test('#690: the System (ANSI-16) theme draws no 24-bit shadow or backdrop', () => {
  const bgLines = Array.from({ length: 18 }, (_, i) => `row ${i} ${'.'.repeat(50)}`);
  const box = () => renderBox({ title: 'Backups', width: 30, height: 8, content: [' a'], focused: true });
  withUi({ color: true, theme: 'system' }, () => {
    const modal = box();
    const comp = compositeCenteredOverlay(bgLines, modal, 60, 18, { withMeta: true });
    for (const row of comp.lines) assert.doesNotMatch(row, /\x1b\[(?:38|48);2;/, JSON.stringify(row));
    assert.ok(comp.lines[comp.topPad + comp.modalH].includes('\x1b[90m'), 'ANSI-16 shadow');
  });
  withUi({ color: true, theme: 'catppuccin-mocha' }, () => {
    const modal = box();
    const comp = compositeCenteredOverlay(bgLines, modal, 60, 18, { withMeta: true });
    assert.ok(comp.lines.some((row) => /\x1b\[48;2;/.test(row)), 'palette themes keep the truecolor shadow');
  });
});

// 9. Uninstall in action menus and help ------------------------------------------------------------

test('#690: canOfferUninstall matches the X key eligibility', () => {
  for (const kind of ['skill', 'mcp', 'utility', 'lsp']) {
    assert.equal(canOfferUninstall({ discoverKind: kind, alreadyInstalled: true }), true, kind);
    assert.equal(canOfferUninstall({ discoverKind: kind, partialMatch: true }), true, kind);
    assert.equal(canOfferUninstall({ discoverKind: kind }), false, `${kind} not installed`);
    assert.equal(canOfferUninstall({ itemKind: kind }), true, `installed ${kind}`);
  }
  for (const kind of ['skill', 'mcp', 'mcp-group', 'lsp']) assert.equal(canOfferUninstall({ kind }), true, `ecosystem ${kind}`);
  assert.equal(canOfferUninstall({ discoverKind: 'harness', alreadyInstalled: true }), false);
  // #637: desktop apps and harnesses (Installed `cli`/`tui` rows) get the entry too.
  assert.equal(canOfferUninstall({ itemKind: 'app' }), true);
  assert.equal(canOfferUninstall({ itemKind: 'cli' }), true);
  assert.equal(canOfferUninstall({ itemKind: 'wsl-harness' }), false);
  assert.equal(canOfferUninstall({ kind: 'distro' }), false);
  assert.equal(canOfferUninstall(null), false);
});

test('#690: the Installed Enter menu offers Uninstall and runs the X confirm', async () => {
  const util = { id: 'util-bat', name: 'bat', installed: true, inPath: true, version: '0.24.0', source: 'PATH', activePath: '/usr/local/bin/bat', activeDir: '/usr/local/bin' };
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  const asked = [];
  const controller = createActionMenuController({
    state,
    services: { loadConfig: () => state.config },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: { confirmUninstallItem: async (row) => asked.push(row) },
  });
  controller.openActionMenu();
  const entry = state.actionMenu.actions.find((a) => a.id === 'uninstall');
  assert.ok(entry, JSON.stringify(state.actionMenu.actions.map((a) => a.label)));
  assert.match(entry.hint, /\[X\]/);
  await entry.run();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].id, 'util-bat');
});

test('#690: the help overlay documents X uninstall and Ecosystem f', () => {
  withUi({ color: false }, () => {
    const meta = {};
    buildHelpOverlay(120, { viewMode: 'full' }, 40, meta);
    const text = [0, meta.maxScroll].map((helpScroll) => buildHelpOverlay(120, { viewMode: 'full', helpScroll }, 40).join('\n')).join('\n');
    assert.match(text, /\[B\] \[X\]\s+Update \/ Update ALL \/ Batch select \/ Outdated \/ Uninstall\b/);
    assert.match(text, /\[b\] \[f\]\s+Group MCP \/ Hide uncfg \/ Tool pivot \/ Skill drift \(Ecosystem\)/);
  });
});
});

describe('tui-audit-811', () => {
// Regression tests for #811 (v2.14.0 pre-release TUI design & UX audit findings).

const ROOT = __envIso.root;
let seq = 0;
function freshDir() {
  const dir = path.join(ROOT, `d-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

// ── 1. Recorded Errors busy race ──────────────────────────────────────────────

test('#811.1: Recorded Errors guards Tab while busy and preserves busy state across tab/modal reopen', async () => {
  // 1a. Tab is blocked in error-inbox keypress while busy, while Esc still closes.
  let closed = false;
  const bmBusy = {
    view: 'errors',
    submitting: false,
    editingDescription: false,
    errorInbox: { entries: [{ id: 'e1', state: 'new' }], selected: 0, busy: 'upload', confirmUpload: false },
  };
  const keyCtx = {
    state: { bugReportModal: bmBusy },
    runtime: { lastHitMap: {} },
    core: { render: () => {}, setNotice: () => {}, copyTextToClipboard: () => {} },
    actions: {
      openRecordedErrors: () => {
        throw new Error('must not reopen while busy');
      },
      uploadRecordedErrors: async () => {
        throw new Error('must not upload while busy');
      },
      refreshRecordedErrors: async () => {
        throw new Error('must not refresh while busy');
      },
      dismissRecordedError: () => {
        throw new Error('must not dismiss while busy');
      },
      closeBugReportModal: () => {
        closed = true;
        keyCtx.state.bugReportModal = null;
      },
    },
  };
  await handleErrorInboxKeypress(keyCtx, '\t', { name: 'tab' });
  assert.equal(bmBusy.view, 'errors', 'Tab must not leave Recorded Errors while busy');
  await handleErrorInboxKeypress(keyCtx, 'U', { name: 'u', shift: true });
  await handleErrorInboxKeypress(keyCtx, 'r', { name: 'r' });
  await handleErrorInboxKeypress(keyCtx, 'x', { name: 'x' });
  await handleErrorInboxKeypress(keyCtx, undefined, { name: 'escape' });
  assert.equal(closed, true, 'Esc still closes modal while busy');

  // 1b. If bm.errorInbox.busy is set and view is report, Tab re-enters errors without clobbering busy.
  const bmReport = {
    view: 'report',
    submitting: false,
    editingDescription: false,
    errorInbox: { entries: [{ id: 'e1', state: 'new' }], selected: 0, busy: 'upload' },
  };
  keyCtx.state.bugReportModal = bmReport;
  await handleBugReportModalKeypress(keyCtx, '\t', { name: 'tab' });
  assert.equal(bmReport.view, 'errors');
  assert.equal(bmReport.errorInbox.busy, 'upload');

  // 1c. Closing and reopening modal mid-upload reattaches activeOp and blocks duplicate uploads.
  const dir = freshDir();
  journal.recordError(Object.assign(new Error('audit race error'), { code: 'ERACE811' }), {
    configDir: dir,
    subcommand: 'status',
  });
  let resolveSubmit;
  const submitGate = new Promise((r) => {
    resolveSubmit = r;
  });
  let submitCalls = 0;
  let refreshCalls = 0;
  const state = { config: { bugReportEnabled: true }, bugReportModal: null, errorInboxUnfiled: 1 };
  const actions = createErrorInboxActions({
    state,
    render: () => {},
    setNotice: () => {},
    deps: {
      configDir: dir,
      env: {},
      checkGh: async () => ({ authenticated: true, ghCmd: 'gh' }),
      runGh: async (args) => {
        if (args[1] === 'list') return { ok: true, stdout: '[]' };
        refreshCalls++;
        return { ok: true, stdout: '{}' };
      },
      submit: async () => {
        submitCalls++;
        await submitGate;
        return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/777' };
      },
    },
  });

  const bm1 = { view: 'report' };
  state.bugReportModal = bm1;
  actions.openRecordedErrors(bm1);
  const uploadPromise = actions.uploadRecordedErrors(bm1);
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(submitCalls, 1);
  assert.equal(bm1.errorInbox.busy, 'upload');

  // Simulate Esc close -> `!` reopen -> Tab to Recorded Errors while upload is still in flight.
  state.bugReportModal = null;
  const bm2 = { view: 'report' };
  state.bugReportModal = bm2;
  actions.openRecordedErrors(bm2);
  assert.equal(bm2.errorInbox.busy, 'upload', 'reopened modal must reattach in-flight upload busy state');
  assert.match(bm2.errorInbox.statusMessage, /Filing/);

  // Attempt concurrent upload, refresh, and dismiss on reopened modal: all must be blocked.
  await actions.uploadRecordedErrors(bm2);
  await actions.refreshRecordedErrors(bm2);
  actions.dismissRecordedError(bm2);
  assert.equal(submitCalls, 1, 'duplicate concurrent upload must be blocked');
  assert.equal(refreshCalls, 0, 'concurrent refresh must be blocked');

  // Complete the in-flight upload; reopened modal receives result and clears busy.
  resolveSubmit();
  await uploadPromise;
  assert.equal(bm2.errorInbox.busy, null);
  assert.match(bm2.errorInbox.statusMessage, /#777/);
  assert.equal(state.errorInboxUnfiled, 0);
});

// ── 2. Doctor lsp-unwired parity ──────────────────────────────────────────────

test('#811.2: Doctor lsp-unwired renders inspector details/hints and Enter action menu entries', async () => {
  const item = {
    key: 'lsp-unwired:lsp-gopls',
    kind: 'lsp-unwired',
    severity: 'warn',
    title: 'LSP gopls not wired',
    subtitle: 'not wired',
    detail: 'gopls is installed, but OpenCode and Claude Code do not use it.',
    path: '/usr/local/bin/gopls',
    lsp: { id: 'lsp-gopls', name: 'gopls', language: 'Go', command: 'gopls', path: '/usr/local/bin/gopls' },
    missingHarnesses: ['opencode', 'claude'],
    discoverQuery: 'gopls',
  };
  const state = createInitialTuiState({ loading: false });
  state.doctorDiagnostics = { items: [item] };
  state.tab = 3; // doctor
  state.tempRevealedTab = 'doctor';

  const inspectorText = stripAnsi(buildDoctorInspectorPanel(state, item, 80, 26).join('\n'));
  assert.match(inspectorText, /unwired LSP/);
  assert.match(inspectorText, /OpenCode, Claude Code/);
  assert.match(inspectorText, /wire/);
  assert.match(inspectorText, /discover/);

  const calls = [];
  const controller = createActionMenuController({
    state,
    services: { loadConfig: () => state.config },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: {
      confirmApplyDoctorItemFix: (it) => calls.push(['fix', it.key]),
      jumpToDiscoverForInstall: (kind, q) => calls.push(['discover', kind, q]),
      askAgentForDoctorItem: () => {},
      copyRedactedDoctorReport: () => {},
    },
  });
  controller.openActionMenu();
  assert.ok(state.actionMenu, 'Enter opens action menu on lsp-unwired');
  const wireAction = state.actionMenu.actions.find((a) => /Wire LSP/i.test(a.label));
  const discoverAction = state.actionMenu.actions.find((a) => /Discover/i.test(a.label));
  assert.ok(wireAction, 'action menu includes wire action');
  assert.ok(discoverAction, 'action menu includes discover action');
  await wireAction.run();
  await discoverAction.run();
  assert.deepEqual(calls, [
    ['fix', 'lsp-unwired:lsp-gopls'],
    ['discover', 'lsp', 'gopls'],
  ]);
});

// ── 3. Installed tab `u` owning-manager parity ────────────────────────────────

test('#811.3: Installed tab gates WSL u/hints on updateLabel and routes updatable app/lsp through owning managers', async () => {
  // 3a. WSL harness without updateLabel: no modal, shows updateNote notice, hides inspector & footer u hint.
  const state = createInitialTuiState({ loading: false });
  state.tab = 0; // installed
  state.tabFilter.installed = 'wsl';
  const wslManual = {
    kind: 'wsl-harness',
    distro: { name: 'Ubuntu', version: 2, state: 'Running' },
    harness: {
      id: 'claude',
      name: 'Claude Code',
      installedVersion: '1.0.0',
      activePath: '/usr/local/bin/claude',
      updateLabel: null,
      updateNote: 'Installed via manual tarball — update inside WSL manually.',
    },
  };
  const wslUpdatable = {
    ...wslManual,
    harness: { ...wslManual.harness, id: 'claude-npm', updateLabel: 'npm i -g @anthropic-ai/claude-code', updateNote: null },
  };
  state.wslInfo = {
    available: true,
    distros: [{ name: 'Ubuntu', version: 2, state: 'Running', isDefault: true }],
  };
  state.wslScans = { Ubuntu: { scanned: true, harnesses: [wslManual.harness, wslUpdatable.harness], lsps: [], cached: false } };

  const manualInsp = stripAnsi(buildInspectorPanel(state, 70, 22, { itemOverride: wslManual }).join('\n'));
  assert.doesNotMatch(manualInsp, /update in WSL/);
  state.selected[0] = 1;
  const manualFooter = stripAnsi(buildFooter(state, 140));
  assert.doesNotMatch(manualFooter, /\bu\s+update\b/);

  const updatableInsp = stripAnsi(buildInspectorPanel(state, 70, 22, { itemOverride: wslUpdatable }).join('\n'));
  assert.match(updatableInsp, /update in WSL/);
  // Select the updatable wsl-harness row (index 2: 0=distro, 1=manual, 2=updatable).
  state.selected[0] = 2;
  const updatableFooter = stripAnsi(buildFooter(state, 140));
  assert.match(updatableFooter, /update/);

  const notices = [];
  const modalRuns = [];
  const makeCtx = (activeItem, serviceOverrides = {}) => ({
    state,
    services: {
      updateHostHarness: async (t) => ({ ok: true, target: t }),
      updateWslHarness: async (h) => ({ ok: true, harness: h }),
      resolveStandaloneInstallerCommand: (cmd) => ({ ok: true, path: cmd }),
      ...serviceOverrides,
    },
    core: {
      setNotice: (lvl, msg) => notices.push([lvl, msg]),
      getActiveItem: () => activeItem,
      render: () => {},
      runInModal: async (title, fn, opts) => {
        modalRuns.push({ title, opts });
        return fn(() => {}, new AbortController().signal);
      },
    },
    actions: {},
  });

  await handleInstalledTabKeypress(makeCtx(wslManual), 'u', {});
  assert.equal(modalRuns.length, 0, 'WSL manual harness must not open update modal');
  assert.deepEqual(notices, [['info', 'Installed via manual tarball — update inside WSL manually.']]);

  await handleInstalledTabKeypress(makeCtx(wslUpdatable), 'u', {});
  assert.equal(modalRuns.length, 1, 'WSL updatable harness opens update modal');
  assert.match(modalRuns[0].title, /Claude Code/);

  // 3b. Host Desktop App: updatable via owning manager vs manual fallback.
  state.tabFilter.installed = 'all';
  modalRuns.length = 0;
  const appItem = { id: 'app-claude', name: 'Claude Desktop', itemKind: 'app', version: '1.2.0', source: 'Homebrew Cask' };
  const updatedTargets = [];
  await handleInstalledTabKeypress(
    makeCtx(appItem, {
      buildAppUpdateTarget: () => ({
        id: 'app-claude',
        name: 'Claude Desktop',
        updateAction: { cmd: 'brew', args: ['upgrade', '--cask', 'claude'], label: 'brew upgrade --cask claude' },
      }),
      updateHostHarness: async (target) => {
        updatedTargets.push(target);
        return { ok: true };
      },
    }),
    'u',
    {}
  );
  assert.equal(modalRuns.length, 1);
  assert.equal(modalRuns[0].opts.commandLabel, 'brew upgrade --cask claude');
  assert.equal(updatedTargets.length, 1);

  modalRuns.length = 0;
  await handleInstalledTabKeypress(makeCtx(appItem, { buildAppUpdateTarget: () => null }), 'u', {});
  assert.equal(modalRuns.length, 0);
  assert.match(state.statusMessage, /desktop app or Store/);

  // 3c. Host LSP: updatable via owning manager vs manual fallback.
  modalRuns.length = 0;
  updatedTargets.length = 0;
  const lspItem = {
    id: 'lsp-gopls',
    name: 'gopls',
    itemKind: 'lsp',
    installedVersion: '0.16.0',
    lsp: {
      id: 'lsp-gopls', name: 'gopls', command: 'gopls', path: '/opt/homebrew/bin/gopls',
      updateTarget: {
        id: 'lsp-gopls',
        name: 'gopls',
        updateAction: { cmd: 'brew', args: ['upgrade', 'gopls'], label: 'brew upgrade gopls' },
      },
    },
  };
  await handleInstalledTabKeypress(
    makeCtx(lspItem, {
      updateHostHarness: async (target) => {
        updatedTargets.push(target);
        return { ok: true };
      },
    }),
    'u',
    {}
  );
  assert.equal(modalRuns.length, 1);
  assert.equal(modalRuns[0].opts.commandLabel, 'brew upgrade gopls');
  assert.equal(updatedTargets.length, 1);

  modalRuns.length = 0;
  await handleInstalledTabKeypress(makeCtx({ ...lspItem, lsp: { ...lspItem.lsp, updateTarget: null } }), 'u', {});
  assert.equal(modalRuns.length, 0);
  assert.match(state.statusMessage, /Ecosystem or Discover/);
});

// ── 4. Recorded Errors mouse wheel & hit-test isolation ───────────────────────

test('#811.4: Recorded Errors mouse wheel moves errorInbox.selected without mutating scrollOffset or hitting edit btn', async () => {
  const bm = {
    view: 'errors',
    scrollOffset: 5,
    submitting: false,
    editingDescription: false,
    description: 'old',
    errorInbox: { entries: [{ id: 'a' }, { id: 'b' }, { id: 'c' }], selected: 0 },
  };
  const state = createInitialTuiState({ loading: false });
  state.bugReportModal = bm;
  let renders = 0;
  const runtime = {
    exited: false,
    tuiSuspended: false,
    lastClick: { tab: -1, idx: -1, ts: 0 },
    lastHitMap: {
      bugReportMaxScroll: 20,
      bugReportEditBtn: { row: 10, startCol: 5, endCol: 15 },
    },
  };
  const handleMouse = createMouseHandler({
    state,
    runtime,
    services: {},
    core: {
      stdout: { rows: 30, columns: 100 },
      isSmallTerminal: () => false,
      getActiveSelectionIdx: () => 0,
      setSelection: () => {},
      resetTabSelection: () => {},
      selectVisibleTab: () => {},
      switchToTab: () => {},
      applyConfigState: () => {},
      persistConfig: () => {},
      render: () => {
        renders++;
      },
      clearToastTimer: () => {},
      scrollDetailPopup: () => {},
      getInputSource: () => 'local',
    },
    actions: {},
    actionMenu: {},
  });

  // Wheel down (btn 65): 0 -> 1 -> 2 -> clamped at 2.
  await handleMouse({ btn: 65, col: 10, row: 10, release: false });
  assert.equal(bm.errorInbox.selected, 1);
  assert.equal(bm.scrollOffset, 5);
  await handleMouse({ btn: 65, col: 10, row: 10, release: false });
  assert.equal(bm.errorInbox.selected, 2);
  await handleMouse({ btn: 65, col: 10, row: 10, release: false });
  assert.equal(bm.errorInbox.selected, 2, 'clamped at last entry');

  // Wheel up (btn 64): 2 -> 1 -> 0 -> clamped at 0.
  await handleMouse({ btn: 64, col: 10, row: 10, release: false });
  assert.equal(bm.errorInbox.selected, 1);
  await handleMouse({ btn: 64, col: 10, row: 10, release: false });
  assert.equal(bm.errorInbox.selected, 0);
  await handleMouse({ btn: 64, col: 10, row: 10, release: false });
  assert.equal(bm.errorInbox.selected, 0, 'clamped at 0');
  assert.equal(bm.scrollOffset, 5, 'scrollOffset never mutated in errors view');
  assert.ok(renders >= 6);

  // Left-clicking over bugReportEditBtn coordinates must be ignored in errors view.
  await handleMouse({ btn: 0, col: 10, row: 10, release: false });
  assert.equal(bm.editingDescription, false, 'bugReportEditBtn ignored in errors view');

  // Switching back to report view restores scrollOffset wheel and edit button click.
  bm.view = 'report';
  await handleMouse({ btn: 65, col: 10, row: 10, release: false });
  assert.equal(bm.scrollOffset, 8);
  await handleMouse({ btn: 0, col: 10, row: 10, release: false });
  assert.equal(bm.editingDescription, true);
});

// ── 5. Shell Profiles `r restore` consistency ─────────────────────────────────

test('#811.5: Shell Profiles only advertises u restore when snapshotId exists and r stays consistent', async () => {
  const baseProfile = {
    id: 'zshrc',
    name: '.zshrc',
    shell: 'zsh',
    path: '/home/u/.zshrc',
    displayPath: '~/.zshrc',
    exists: true,
    size: 42,
    modified: '2026-01-01T00:00:00.000Z',
    pathAdditions: [],
    aiEnvNames: [],
  };
  const withBackup = buildShellProfileRows([{ ...baseProfile, drift: { status: 'changed', snapshotId: 'snap-123' } }])[0];
  const noBackup = buildShellProfileRows([{ ...baseProfile, drift: { status: 'not-backed-up' } }])[0];
  const helpers = { sep: '---', kvRow: (k, v) => `${k}: ${v}` };

  const uKey = stripAnsi(theme.keyCap('u'));
  const rKey = stripAnsi(theme.keyCap('r'));
  const backedHints = stripAnsi(renderShellInspector(withBackup, 90, helpers).at(-1));
  assert.ok(backedHints.includes(`${uKey} restore`), backedHints);

  const unbackedHints = stripAnsi(renderShellInspector(noBackup, 90, helpers).at(-1));
  assert.ok(!unbackedHints.includes(`${uKey} restore`), unbackedHints);
  assert.ok(unbackedHints.includes(`${rKey} refresh`), unbackedHints);

  // Global `r` always refreshes, even with a restorable snapshot.
  const calls = [];
  const state = createInitialTuiState({ loading: false });
  state.tab = 2; // ecosystem
  state.tempRevealedTab = 'ecosystem';
  const runGlobalR = (activeItem) =>
    handleViewKeypress(
      {
        state,
        runtime: {},
        services: {},
        core: {
          render: () => {},
          refreshAll: async () => calls.push('refreshAll'),
          refreshSelected: async () => calls.push('refreshSelected'),
          getActiveItem: () => activeItem,
        },
        actions: {
          shellProfileRestore: (it) => calls.push(['restore', it.key]),
        },
      },
      'r',
      { name: 'r' }
    );

  await runGlobalR(withBackup);
  await runGlobalR(noBackup);
  assert.deepEqual(calls, ['refreshSelected', 'refreshSelected']);
});
});

describe('tui-audit-minor-813', () => {
// v2.14.0 TUI/UX audit minor polish (#813): narrow Recorded Errors, Shell Profiles columns, Statuslines,
// Installed uninstall/update hints, and the Command Palette `Recorded Errors` entry.

const ISOLATED_HOME = __envIso.homeDir;
const { stripAnsi, visibleLength, setIconMode, setColorEnabled, isColorEnabled, icons, theme } = ansi;
const { renderErrorInboxView, renderReportTabTitle } = errorInbox;
const { handleErrorInboxKeypress } = inboxKeys;
const { renderBugReportModal } = modals;
const { buildEcosystemMasterPanel, getEcosystemItems } = ecosystem;
const { buildStatuslineTable, buildShellTable } = ecoTables;
const { buildShellProfileRows, renderShellInspector, shellPathEnvText } = shell;
const { buildInspectorPanel, buildFooter } = panels;
const { installedAppHints, installedCliHints } = installedHints;
const { buildCommandPaletteItems, filterPaletteItems } = palette;

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

/** Run `fn` under a given color and icon mode, then restore both. */
function withModes({ color = true, icon = 'unicode' } = {}, fn) {
  const prevColor = isColorEnabled();
  setColorEnabled(color);
  setIconMode(icon);
  try {
    return fn();
  } finally {
    setColorEnabled(prevColor);
    setIconMode('unicode');
  }
}

function assertBounded(lines, W, H, label) {
  assert.ok(lines.length <= H, `${label}: ${lines.length} rows > ${H}`);
  for (const l of lines) assert.ok(visibleLength(l) <= W, `${label}: row wider than ${W}: ${stripAnsi(l)}`);
}

function entry(i, extra = {}) {
  return {
    id: `e${String(i).padStart(3, '0')}`,
    fingerprint: `fp${i}`,
    count: i + 1,
    state: 'new',
    code: 'EFAIL',
    message: `boom ${i}`,
    kind: 'command',
    subcommand: 'update',
    lastSeen: '2026-12-01T10:20:30.000Z',
    issueLabels: [],
    ...extra,
  };
}

// ── 1. Recorded Errors ────────────────────────────────────────────────────────

test('#813.1: Bug Report title keeps a compact `Tab: Errors (N)` hint at 60x18 and the full hint when wide', () => {
  for (const icon of ['unicode', 'ascii']) {
    withModes({ color: false, icon }, () => {
      const body = Array.from({ length: 42 }, (_, i) => `line ${i}`).join('\n');
      const narrow = renderBugReportModal({ title: 'Bug', body, bugReportEnabled: true, errorTabCount: 2 }, 60, 18);
      assertBounded(narrow, 60, 18, `60x18 ${icon}`);
      const top = stripAnsi(narrow[0]);
      assert.match(top, /Tab: Errors \(2\)/, top);
      assert.match(top, /\d+-\d+\/\d+/, 'the scroll position stays in the right-hand title');
      if (icon === 'ascii') assert.ok(!top.includes('·'), 'ASCII mode uses `|` as the separator');

      const wide = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'x', bugReportEnabled: true, errorTabCount: 2 }, 100, 28)[0]);
      assert.match(wide, /Bug Report Preview .{1} Tab: Recorded Errors \(2\)/);

      const none = stripAnsi(renderBugReportModal({ title: 'Bug', body: 'x', bugReportEnabled: true, errorTabCount: 0 }, 60, 18)[0]);
      assert.ok(!none.includes('Tab:'), 'no tab hint when the Recorded Errors tab is empty');
    });
  }
});

test('#813.1: renderReportTabTitle degrades in order and treats bad counts as zero', () => {
  withModes({ color: false }, () => {
    assert.equal(stripAnsi(renderReportTabTitle(3, 200, '·')), 'Bug Report Preview · Tab: Recorded Errors (3)');
    assert.equal(stripAnsi(renderReportTabTitle(3, 30, '·')), 'Bug Report · Tab: Errors (3)');
    assert.equal(stripAnsi(renderReportTabTitle(3, 5, '·')), 'Tab: Errors (3)');
    for (const bad of [undefined, null, 'x', -4, NaN]) {
      assert.equal(stripAnsi(renderReportTabTitle(bad, 200, '·')), 'Bug Report Preview');
    }
  });
});

test('#813.1: Recorded Errors empty state wraps at narrow widths instead of clipping', () => {
  for (const [W, H] of [[40, 10], [60, 18], [96, 28]]) {
    withModes({ color: false }, () => {
      const lines = renderErrorInboxView({ entries: [] }, W, H);
      assertBounded(lines, W, H, `${W}x${H}`);
      const flat = stripAnsi(lines.join(' ')).replace(/[│|]/g, ' ').replace(/\s+/g, ' ');
      assert.match(flat, /No errors recorded\. hm records redacted errors here when a command fails\./, `${W}x${H}: ${flat}`);
    });
  }
});

test('#813.1: the selected Recorded Errors row carries icons.pointer under NO_COLOR (unicode and ASCII)', () => {
  for (const icon of ['unicode', 'ascii']) {
    withModes({ color: false, icon }, () => {
      const inbox = { entries: [entry(0), entry(1), entry(2)], selected: 1 };
      const rows = renderErrorInboxView(inbox, 60, 18).map(stripAnsi);
      const sel = rows.find((r) => r.includes('e001'));
      const other = rows.find((r) => r.includes('e000'));
      assert.ok(sel.includes(`${icons.pointer} e001`), `selected row: ${sel}`);
      assert.ok(!other.includes(icons.pointer), `unselected row: ${other}`);
      assert.equal(icons.pointer, icon === 'ascii' ? '>' : '▸');
    });
  }
});

test('#813.1: a non-string lastSeen never crashes the Recorded Errors render', () => {
  for (const lastSeen of [undefined, null, 1733000000000, { at: 'x' }, '']) {
    withModes({ color: false }, () => {
      const lines = renderErrorInboxView({ entries: [entry(0, { lastSeen })], selected: 0 }, 60, 18);
      assertBounded(lines, 60, 18, `lastSeen=${JSON.stringify(lastSeen)}`);
      assert.match(stripAnsi(lines.join('\n')), /Last seen: — /);
    });
  }
});

test('#813.1: PageUp/PageDown move the Recorded Errors selection by one visible page and clamp', async () => {
  const inbox = { entries: Array.from({ length: 30 }, (_, i) => entry(i)), selected: 0 };
  const bm = { view: 'errors', errorInbox: inbox };
  const ctx = { state: { bugReportModal: bm }, core: { render: () => {} }, actions: {} };
  withModes({ color: false }, () => renderErrorInboxView(inbox, 60, 18));
  const page = inbox.pageSize;
  assert.ok(page >= 1 && page < 30, `renderer records the page size (${page})`);

  await handleErrorInboxKeypress(ctx, '', { name: 'pagedown' });
  assert.equal(inbox.selected, page);
  for (let i = 0; i < 10; i++) await handleErrorInboxKeypress(ctx, '', { name: 'pagedown' });
  assert.equal(inbox.selected, 29, 'PageDown clamps at the last entry');
  await handleErrorInboxKeypress(ctx, '', { name: 'pageup' });
  assert.equal(inbox.selected, 29 - page);
  for (let i = 0; i < 10; i++) await handleErrorInboxKeypress(ctx, '', { name: 'pageup' });
  assert.equal(inbox.selected, 0, 'PageUp clamps at the first entry');

  // Before the first render there is no measured page; fall back to 5 rows. An empty inbox stays at 0.
  const fresh = { entries: Array.from({ length: 12 }, (_, i) => entry(i)), selected: 0 };
  await handleErrorInboxKeypress({ ...ctx, state: { bugReportModal: { view: 'errors', errorInbox: fresh } } }, '', { name: 'pagedown' });
  assert.equal(fresh.selected, 5);
  const empty = { entries: [], selected: 0 };
  await handleErrorInboxKeypress({ ...ctx, state: { bugReportModal: { view: 'errors', errorInbox: empty } } }, '', { name: 'pagedown' });
  assert.equal(empty.selected, 0);
});

// ── 2. Shell Profiles ─────────────────────────────────────────────────────────

const PROFILE = {
  id: 'zshrc',
  name: '.zshrc',
  shell: 'zsh',
  path: path.join(ISOLATED_HOME, '.zshrc'),
  displayPath: '~/.zshrc',
  exists: true,
  size: 120,
  modified: '2026-12-01T00:00:00.000Z',
  pathAdditions: ['~/bin', '~/.local/bin', '/opt/tool/bin'],
  aiEnvNames: ['ANTHROPIC_MODEL', 'OPENAI_BASE_URL'],
  drift: { status: 'not-backed-up' },
};

test('#813.2: shellPathEnvText summarizes counts and omits the AI part when no AI variable is set', () => {
  assert.equal(shellPathEnvText(PROFILE), 'PATH+3 · AI env 2');
  assert.equal(shellPathEnvText({ pathAdditions: [], aiEnvNames: [] }), 'PATH+0');
  assert.equal(shellPathEnvText(null), 'PATH+0');
  assert.equal(shellPathEnvText({ pathAdditions: 'x', aiEnvNames: 7 }), 'PATH+0');
});

test('#813.2: Shell Profiles master table renders PROFILE | SHELL | PATH / AI ENV | BACKUP columns', () => {
  const state = { tab: 3, tabFilter: { ecosystem: 'shell' }, shellProfiles: [PROFILE], ecosystem: {}, selected: {} };
  for (const icon of ['unicode', 'ascii']) {
    for (const [W, H] of [[60, 18], [90, 24], [140, 40]]) {
      withModes({ color: false, icon }, () => {
        const lines = buildEcosystemMasterPanel(state, W, H);
        assertBounded(lines, W, H, `shell ${icon} ${W}x${H}`);
        const plain = lines.map(stripAnsi);
        const header = plain.find((l) => l.includes('PROFILE'));
        assert.ok(header, `header row at ${W}`);
        assert.match(header, /PROFILE\s+SHELL\s+PATH \/ AI\s/);
        assert.ok(!header.includes('TYPE'), 'the generic TYPE column is gone');
        const row = plain.find((l) => l.includes('~/.zshrc'));
        assert.match(row, /~\/\.zshrc\s+zsh\s+PATH\+3/);
        if (W >= 90) assert.match(row, /PATH\+3 . AI env 2\s+\S+ no backup/);
      });
    }
  }
});

test('#813.2: buildShellTable passes values through sanitizeText and never shows AI variable values', () => {
  withModes({ color: false }, () => {
    const [row] = buildShellProfileRows([{ ...PROFILE, displayPath: '~/.zshrc\u001b[31m', shell: 'zsh\u0007' }]);
    const table = buildShellTable(80, { statusBadge: () => 'B', harnessLabel: (id) => id });
    const line = table.renderDataRow(row, true);
    assert.ok(!line.includes('\u001b[31m') && !line.includes('\u0007'), JSON.stringify(line));
    assert.ok(!/ANTHROPIC_MODEL|OPENAI_BASE_URL/.test(line), 'only counts reach the row');
  });
});

test('#813.2: Shell inspector uses fitActionHints keycaps for v/d/h/u and stays within narrow widths', () => {
  const helpers = { sep: '---', kvRow: (k, v) => `${k}: ${v}` };
  const backed = buildShellProfileRows([{ ...PROFILE, drift: { status: 'changed', snapshotId: 'snap-1' } }])[0];
  const unbacked = buildShellProfileRows([PROFILE])[0];
  const deleted = buildShellProfileRows([{ ...PROFILE, exists: false, drift: { status: 'missing', snapshotId: 'snap-1' } }])[0];
  withModes({ color: false }, () => {
    const wide = stripAnsi(renderShellInspector(backed, 90, helpers).at(-1));
    for (const key of ['v', 'd', 'h', 'u', 'Enter']) assert.ok(wide.includes(`${key}]`) || wide.includes(` ${key} `), `${key} keycap: ${wide}`);
    assert.match(wide, /u\]? restore/);
    assert.match(stripAnsi(renderShellInspector(unbacked, 90, helpers).at(-1)), /r\]? refresh/);
    assert.ok(!/v\]? preview/.test(stripAnsi(renderShellInspector(deleted, 90, helpers).at(-1))), 'no preview for a deleted profile');
    for (const W of [24, 32, 40]) {
      const last = renderShellInspector(backed, W, helpers).at(-1);
      assert.ok(visibleLength(last) <= W, `hint row fits ${W}: ${stripAnsi(last)}`);
      assert.match(stripAnsi(last), /Enter/, 'the primary Enter hint survives narrow widths');
    }
    assert.ok(!renderShellInspector(backed, 90, { ...helpers, isPopup: true }).some((l) => /Enter/.test(stripAnsi(l))), 'popup omits hints');
  });
});

test('#813.2: docs/tui-guide.md documents the Shell Profiles d/h/u keys', () => {
  const guide = fs.readFileSync(path.join(ROOT, 'docs', 'tui-guide.md'), 'utf8');
  assert.match(guide, /\| `Ecosystem` \(Shell Profiles\) \| `d` \/ `h` \/ `u` \|/);
  assert.match(guide, /`PROFILE`, `SHELL`, `PATH \/ AI ENV`, and `BACKUP`/);
});

// ── 3. Statuslines ────────────────────────────────────────────────────────────

function statusline(extra = {}) {
  return {
    id: `statusline:claude:Global:statusLine:${extra.key || 'statusLine'}`,
    kind: 'statusline',
    harness: 'claude',
    scope: 'Global',
    path: path.join(ISOLATED_HOME, '.claude', 'settings.json'),
    key: 'statusLine',
    format: 'command',
    configured: true,
    command: 'npx -y ccstatusline@latest',
    segments: [],
    enabled: true,
    broken: false,
    issue: null,
    detail: 'npx -y ccstatusline@latest',
    ...extra,
  };
}

test('#813.3: Statuslines sort with an explicit rank after shell profiles and before unknown kinds', () => {
  const state = {
    tabFilter: { ecosystem: 'all' },
    tabSort: { ecosystem: 'type' },
    shellProfiles: [PROFILE],
    ecosystem: { statuslines: [statusline({ key: 'aaa-first-by-name' })] },
  };
  const kinds = getEcosystemItems(state).map((r) => r.kind);
  assert.ok(kinds.indexOf('shell') < kinds.indexOf('statusline'), kinds.join(','));
});

test('#813.3: Ecosystem search matches the statusline command', () => {
  const base = {
    tabFilter: { ecosystem: 'statusline' },
    ecosystem: { statuslines: [statusline({ detail: '' }), statusline({ key: 'other', command: 'starship prompt', detail: '' })] },
  };
  const hits = getEcosystemItems({ ...base, filter: 'ccstatusline' });
  assert.equal(hits.length, 1);
  assert.equal(hits[0].statusline.command, 'npx -y ccstatusline@latest');
  assert.equal(getEcosystemItems({ ...base, filter: 'starship' }).length, 1);
  assert.equal(getEcosystemItems({ ...base, filter: 'no-such-statusline' }).length, 0);
});

test('#813.3: a broken statusline renders its issue in theme.err; a healthy one stays muted', () => {
  withModes({ color: true }, () => {
    const errOpen = theme.err('\u0000').split('\u0000')[0];
    assert.ok(errOpen.length > 0, 'precondition: theme.err emits SGR when color is on');
    const table = buildStatuslineTable(100, { statusBadge: () => 'B', harnessLabel: (id) => id });
    const broken = { name: 'statusLine', source: 'Claude Code (Global)', statusline: statusline({ broken: true, issue: 'Statusline command not found on PATH: foo' }) };
    const healthy = { name: 'statusLine', source: 'Claude Code (Global)', statusline: statusline() };
    const brokenRow = table.renderDataRow(broken, false);
    assert.ok(brokenRow.includes(errOpen), 'broken issue uses the error color');
    assert.match(stripAnsi(brokenRow), /Statusline command not found/);
    assert.ok(!table.renderDataRow(healthy, false).includes(errOpen), 'healthy row has no error color');
    // A broken record without an issue string still says why.
    assert.match(stripAnsi(table.renderDataRow({ ...broken, statusline: statusline({ broken: true, issue: null, detail: '' }) }, false)), /broken statusline/);
  });
});

// ── 4. Installed inspector and footer hints ───────────────────────────────────

const keysOf = (hints) => hints.map((h) => h.key);

test('#813.4: app and CLI hint builders surface u update and X uninstall, with X dropped first', () => {
  assert.deepEqual(keysOf(installedAppHints({ itemKind: 'app', launchAction: { cmd: 'open' } })), ['l', 'u', 'X', 'a']);
  assert.deepEqual(keysOf(installedAppHints({ itemKind: 'app' })), ['u', 'X', 'a']);
  assert.deepEqual(keysOf(installedCliHints({ itemKind: 'cli', updateAction: { cmd: 'npm' }, inPath: true })), ['X', 'u']);
  assert.deepEqual(keysOf(installedCliHints({ itemKind: 'tui', health: 'needs-repair', inPath: true })), ['X', 'u']);
  assert.deepEqual(
    keysOf(installedCliHints({ itemKind: 'cli', inPath: false, addToPathAction: {}, duplicates: [1], doctorAction: {} })),
    ['x', 'p', 'd', 'X', 'Enter']
  );
});

test('#813.4: Installed inspector shows u update and X uninstall for apps and CLIs at every width', () => {
  const app = { itemKind: 'app', id: 'cursor', name: 'Cursor', vendor: 'Anysphere', version: '1.0.0', source: 'Homebrew', launchAction: { cmd: 'open' } };
  const cli = { itemKind: 'cli', id: 'claude', name: 'Claude Code', vendor: 'Anthropic', updateStatus: 'outdated', inPath: true, updateAction: { cmd: 'npm', label: 'npm i -g x' } };
  for (const icon of ['unicode', 'ascii']) {
    withModes({ color: false, icon }, () => {
      for (const [item, primary] of [[app, 'toggle apps'], [cli, 'update']]) {
        const wide = buildInspectorPanel({ tab: 0, inspectorScroll: 0 }, 70, 30, { itemOverride: item }).map(stripAnsi).join('\n');
        assert.match(wide, /uninstall/, `${item.itemKind} wide`);
        assert.match(wide, /update/, `${item.itemKind} wide`);
        for (const W of [30, 44]) {
          const lines = buildInspectorPanel({ tab: 0, inspectorScroll: 0 }, W, 30, { itemOverride: item });
          assertBounded(lines, W, 30, `${item.itemKind} ${icon} ${W}`);
          assert.ok(lines.map(stripAnsi).some((l) => l.includes(primary)), `${item.itemKind} keeps ${primary} at ${W}`);
        }
      }
    });
  }
});

test('#813.4: Installed footer keeps #754 five-item budget while palette exposes u update and X uninstall', () => {
  const base = {
    config: { ...configMod.DEFAULT_CONFIG, viewMode: 'simple', reducedMotion: true },
    appVersion: '2.5.0',
    harnesses: [{ id: 'claude', name: 'Claude Code', vendor: 'Anthropic', installed: true, inPath: true, installedVersion: '2.0.0', latestVersion: '2.1.0', updateStatus: 'outdated', health: 'ok', updateAction: { cmd: 'npm', label: 'npm i -g @anthropic-ai/claude-code' } }],
    detectDesktopApps: true,
    desktopInfo: {
      available: true,
      appxAvailable: false,
      apps: [],
      installed: [{ id: 'cursor-app', name: 'Cursor', installed: true, version: '0.45.0', source: 'installer', installPath: '/opt/cursor', runtime: { running: false, pidCount: 0, ramBytes: 0 } }],
    },
    doctorDiagnostics: { items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } },
  };
  const cliState = stateMod.createInitialTuiState({ ...base, selected: [0, 0, 0, 0] });
  const appState = stateMod.createInitialTuiState({ ...base, selected: [1, 0, 0, 0] });
  withModes({ color: false }, () => {
    const appWide = stripAnsi(buildFooter(appState, 200));
    const cliWide = stripAnsi(buildFooter(cliState, 200));
    assert.match(appWide, /\[l\] launch/, appWide);
    assert.match(cliWide, /\[u\] update|\[U\] update all/, cliWide);
    for (const W of [60, 80, 120]) {
      for (const st of [appState, cliState]) assert.ok(visibleLength(buildFooter(st, W)) <= W);
    }
    const paletteIds = buildCommandPaletteItems(appState, {}).map((i) => i.id);
    assert.ok(paletteIds.includes('key:installed:u') && paletteIds.includes('key:installed:X'), 'palette exposes u and X on Installed');
  });
});

// ── 5. Command Palette ────────────────────────────────────────────────────────

test('#813.5: Command Palette has a Recorded Errors entry that opens the errors tab directly', () => {
  const calls = [];
  const items = buildCommandPaletteItems({ errorInboxUnfiled: 3 }, { openBugReport: (o) => calls.push(o) });
  const entryItem = items.find((i) => i.id === 'action:recorded-errors');
  assert.ok(entryItem, 'entry exists');
  assert.equal(entryItem.label, 'Recorded Errors');
  assert.equal(entryItem.badge, '3 new');
  entryItem.run();
  assert.deepEqual(calls, [{ view: 'errors' }]);
  assert.equal(filterPaletteItems(items, 'recorded errors')[0]?.id, 'action:recorded-errors');
  const quiet = buildCommandPaletteItems({}, {}).find((i) => i.id === 'action:recorded-errors');
  assert.equal(quiet.badge, undefined, 'no badge when nothing waits for upload');
  assert.doesNotThrow(() => quiet.run(), 'a missing action is a no-op');
  // The existing bug-report entry still opens the report tab.
  const reportCalls = [];
  buildCommandPaletteItems({}, { openBugReport: (o) => reportCalls.push(o) }).find((i) => i.id === 'action:report-bug').run();
  assert.deepEqual(reportCalls, [undefined]);
});

function createMockTty({ cols = 110, rows = 30 } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = true;
  stdout.isTTY = true;
  stderr.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdin.setRawMode = () => stdin;
  stdout.resume();
  return { stdin, stdout, stderr, signalTarget: new EventEmitter(), exitFn: () => {} };
}

const tick = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

test('#813.5: live TUI: palette `Recorded Errors` opens the bug report straight on the errors view', async () => {
  const tty = createMockTty();
  let ctl;
  try {
    ctl = await tuiMod.runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      initialState: { config: { ...configMod.DEFAULT_CONFIG, viewMode: 'full' } },
      services: { configFileExists: () => true, loadConfig: () => ({ ...configMod.DEFAULT_CONFIG, viewMode: 'full' }) },
    });
    tty.stdin.write(':');
    await tick();
    assert.ok(ctl.state.paletteModal, 'palette opens');
    tty.stdin.write('Recorded Errors');
    await tick();
    tty.stdin.write('\r');
    for (let i = 0; i < 100 && !ctl.state.bugReportModal; i++) await tick(20);
    assert.ok(ctl.state.bugReportModal, 'bug report modal opened');
    assert.equal(ctl.state.bugReportModal.view, 'errors');
    assert.ok(ctl.state.bugReportModal.errorInbox, 'errors view has its inbox state');
  } finally {
    try {
      ctl?.exit?.(0);
    } catch {}
  }
});
});
