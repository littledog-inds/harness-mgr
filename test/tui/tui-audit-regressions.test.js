// Regression tests for #811 (v2.14.0 pre-release TUI design & UX audit findings).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-811-'));
const CFG_DIR = path.join(ROOT, 'cfg');
fs.mkdirSync(CFG_DIR, { recursive: true });
after(() => rmTemp(ROOT));

const { stripAnsi, theme } = await import('../../src/ansi.js');
const journal = await import('../../src/error-journal.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { handleBugReportModalKeypress } = await import('../../src/tui/keypress/bug-report-modal.js');
const { handleErrorInboxKeypress } = await import('../../src/tui/keypress/error-inbox.js');
const { createErrorInboxActions } = await import('../../src/tui/actions/error-inbox.js');
const { buildDoctorInspectorPanel } = await import('../../src/tui/doctor.js');
const { createActionMenuController } = await import('../../src/tui/action-menu.js');
const { handleInstalledTabKeypress } = await import('../../src/tui/keypress/installed-tab.js');
const { buildInspectorPanel, buildFooter } = await import('../../src/tui/render-panels.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { renderShellInspector, buildShellProfileRows } = await import('../../src/tui/shell-profiles.js');
const { handleViewKeypress } = await import('../../src/tui/keypress/global.js');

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
    harness: { ...wslManual.harness, updateLabel: 'npm i -g @anthropic-ai/claude-code', updateNote: null },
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

