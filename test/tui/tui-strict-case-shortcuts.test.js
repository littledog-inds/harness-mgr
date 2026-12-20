// #1022: Enforce strict case-sensitive TUI shortcuts matching displayed keyCaps across all tabs & modals.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { getIconMode, isColorEnabled, setColorEnabled, setIconMode, stripAnsi } from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { handleLifecycleKeypress, handleGlobalShortcutKeypress } from '../../src/tui/keypress/global.js';
import { handleRunModalKeypress, handleDetailPopupKeypress } from '../../src/tui/keypress/run-modal.js';
import { handleBugReportModalKeypress } from '../../src/tui/keypress/bug-report-modal.js';
import { handleErrorInboxKeypress } from '../../src/tui/keypress/error-inbox.js';
import { handleSkillDriftModalKeypress } from '../../src/tui/keypress/skill-drift-modal.js';
import { handleBackupModalKeypress } from '../../src/tui/keypress/backup-modal.js';
import { handleDiscoverTabKeypress } from '../../src/tui/keypress/discover-tab.js';
import { handleInstalledTabKeypress } from '../../src/tui/keypress/installed-tab.js';
import { handleDoctorTabKeypress } from '../../src/tui/keypress/doctor-tab.js';
import { handleEcosystemTabKeypress } from '../../src/tui/keypress/ecosystem-tab.js';
import { handleDiffModalKeypress, handleTextModalKeypress } from '../../src/tui/keypress/viewer-modals.js';
import { handleNoticesModalKeypress, handleConfirmModalKeypress } from '../../src/tui/keypress/list-modals.js';
import { handleHelpModalKeypress } from '../../src/tui/keypress/simple-modals.js';
import { handleSettingsModalKey, createSettingsModalState } from '../../src/tui/settings.js';
import { createAdvisorModalState, handleAdvisorModalKey } from '../../src/tui/advisor.js';
import { createWelcomeModalState, buildWelcomeModal, handleWelcomeModalKey } from '../../src/tui/welcome.js';
import { SKILL_DRIFT_OPTIONS, buildSkillDriftModal } from '../../src/tui/skill-drift.js';
import { renderBugReportModal } from '../../src/tui/modals.js';
import { buildHelpOverlay } from '../../src/tui/render.js';
import { createInitialTuiState, getActiveDiscoverSubCategory } from '../../src/tui/state.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function makeKey(str) {
  const lower = str.toLowerCase();
  return { name: lower, shift: str !== lower };
}

function makeCtx(overrides = {}) {
  const calls = {
    bugReports: [],
    copied: [],
    notices: [],
    renders: 0,
    refreshes: 0,
    exits: [],
    toggles: 0,
    restarts: 0,
    driftOpts: [],
    backupNew: 0,
    backupPin: 0,
    backupRestore: [],
    errorRefresh: 0,
    errorDismiss: 0,
    errorUpload: 0,
    batchToggle: 0,
    uninstalls: 0,
    confirmYes: 0,
    detailCopies: 0,
  };
  const state = createInitialTuiState({ loading: false, ...overrides.state });
  const runtime = {
    lastCols: 110,
    lastRows: 30,
    lastHitMap: {},
    exited: false,
    tuiSuspended: false,
    pendingReleaseNotesReqId: 0,
    ...overrides.runtime,
  };
  const core = {
    stdout: { rows: 30, columns: 110 },
    isSmallTerminal: () => false,
    triggerExit: (code) => calls.exits.push(code),
    exitAltScreen: () => {},
    render: () => {
      calls.renders++;
    },
    setNotice: (lvl, msg) => calls.notices.push({ lvl, msg }),
    copyTextToClipboard: (text, opts) => {
      calls.copied.push(text);
      opts?.onResult?.(true);
    },
    copyDetailPopupContent: () => {
      calls.detailCopies++;
    },
    refreshAll: async () => {
      calls.refreshes++;
    },
    resetTabSelection: () => {},
    getActiveItem: () => overrides.activeItem ?? null,
    persistConfig: (patch) => ({ ok: true, config: { ...state.config, ...patch } }),
    applyConfigState: () => {},
    clearToastTimer: () => {},
    releaseNotesTracker: { invalidate: () => {} },
    ...overrides.core,
  };
  const services = {
    loadConfig: () => state.config,
    authorizeMutation: () => {
      calls.restarts++;
      return false; // Prevent spawning child process in restart test while recording trigger
    },
    openExternalTarget: () => true,
    approveAndRebuildNpmScripts: async () => ({ ok: true }),
    ...overrides.services,
  };
  const actions = {
    openBugReportModal: (opts) => calls.bugReports.push(opts),
    openBugReportForActiveContext: (opts) => calls.bugReports.push(opts),
    toggleDesktopDetection: async () => {
      calls.toggles++;
    },
    toggleBatchSelectCurrent: () => {
      calls.batchToggle++;
    },
    confirmUninstallItem: async () => {
      calls.uninstalls++;
    },
    runSkillDriftOption: async (id) => {
      calls.driftOpts.push(id);
    },
    createManualBackupAction: () => {
      calls.backupNew++;
    },
    toggleBackupPinAction: async () => {
      calls.backupPin++;
    },
    confirmRestoreBackup: (_bm, target) => {
      calls.backupRestore.push(target);
    },
    refreshRecordedErrors: async () => {
      calls.errorRefresh++;
    },
    dismissRecordedError: () => {
      calls.errorDismiss++;
    },
    uploadRecordedErrors: async () => {
      calls.errorUpload++;
    },
    closeBugReportModal: () => {
      state.bugReportModal = null;
    },
    toggleBugReportDiagnostics: () => {
      state.bugReportModal._diagToggled = (state.bugReportModal._diagToggled || 0) + 1;
    },
    toggleBugReportGuid: () => {
      state.bugReportModal._guidToggled = (state.bugReportModal._guidToggled || 0) + 1;
    },
    submitBugReportBrowser: async () => {
      state.bugReportModal._browserSubmitted = (state.bugReportModal._browserSubmitted || 0) + 1;
    },
    submitBugReportGh: async () => {
      state.bugReportModal._ghSubmitted = (state.bugReportModal._ghSubmitted || 0) + 1;
    },
    installGhFromBugReport: async () => {
      state.bugReportModal._ghInstalled = (state.bugReportModal._ghInstalled || 0) + 1;
    },
    ...overrides.actions,
  };
  const actionMenu = { openActionMenu: () => {}, ...overrides.actionMenu };
  return { ctx: { state, runtime, services, core, actions, actionMenu }, state, calls };
}

test('#1022: lowercase b NEVER triggers Bug Report anywhere; only uppercase B (or Ctrl+B / !) does', async () => {
  // 1. Run Modal (finished)
  {
    const { ctx, calls } = makeCtx({
      state: { modal: { title: 'Done', running: false, done: true, ok: false, lines: ['err'], follow: true, scrollOffset: 0 } },
    });
    await handleRunModalKeypress(ctx, 'b', makeKey('b'));
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report in Run Modal');
    await handleRunModalKeypress(ctx, 'B', makeKey('B'));
    assert.equal(calls.bugReports.length, 1, 'uppercase B must open Bug Report in Run Modal');
    assert.equal(calls.bugReports[0].contextKind, 'log');
  }

  // 2. Detail Popup
  {
    const { ctx, calls } = makeCtx({
      state: { detailPopup: { scroll: 0 } },
      activeItem: { id: 'claude', name: 'Claude Code' },
    });
    await handleDetailPopupKeypress(ctx, 'b', makeKey('b'));
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report in Detail Popup');
    await handleDetailPopupKeypress(ctx, 'B', makeKey('B'));
    assert.equal(calls.bugReports.length, 1, 'uppercase B must open Bug Report in Detail Popup');
    assert.equal(calls.bugReports[0].contextKind, 'item');
  }

  // 3. Notices Modal
  {
    const { ctx, calls } = makeCtx({
      state: {
        noticesModal: { scrollOffset: 0, selectedIndex: 0 },
        noticeHistory: [{ ts: Date.now(), level: 'error', text: 'boom' }],
      },
    });
    await handleNoticesModalKeypress(ctx, 'b', makeKey('b'));
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report in Notices Modal');
    await handleNoticesModalKeypress(ctx, 'B', makeKey('B'));
    assert.equal(calls.bugReports.length, 1, 'uppercase B must open Bug Report in Notices Modal');
  }

  // 4. Diff Modal
  {
    const { ctx, calls } = makeCtx({
      state: { diffModal: { title: 'Diff', diffResult: { ok: true, ops: [], hunks: [], stats: {} }, scrollOffset: 0 } },
    });
    await handleDiffModalKeypress(ctx, 'b', makeKey('b'));
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report in Diff Modal');
    await handleDiffModalKeypress(ctx, 'B', makeKey('B'));
    assert.equal(calls.bugReports.length, 1, 'uppercase B must open Bug Report in Diff Modal');
  }

  // 5. Text Modal
  {
    const { ctx, calls } = makeCtx({
      state: { textModal: { title: 'Notes', lines: ['hello'], scrollOffset: 0 } },
    });
    await handleTextModalKeypress(ctx, 'b', makeKey('b'));
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report in Text Modal');
    await handleTextModalKeypress(ctx, 'B', makeKey('B'));
    assert.equal(calls.bugReports.length, 1, 'uppercase B must open Bug Report in Text Modal');
  }

  // 6. Help Modal
  {
    const { ctx, calls } = makeCtx({ state: { showHelp: true } });
    await handleHelpModalKeypress(ctx, 'b', makeKey('b'));
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report in Help Modal');
    await handleHelpModalKeypress(ctx, 'B', makeKey('B'));
    assert.equal(calls.bugReports.length, 1, 'uppercase B must open Bug Report in Help Modal');
  }

  // 7. Global shortcuts & all 4 tabs
  {
    const { ctx, calls } = makeCtx();
    assert.equal(await handleGlobalShortcutKeypress(ctx, 'b', makeKey('b')), false);
    assert.equal(calls.bugReports.length, 0, 'lowercase b must NOT open Bug Report globally');
    assert.equal(await handleGlobalShortcutKeypress(ctx, '!', { name: '!' }), true);
    assert.equal(calls.bugReports.length, 1, '! must open Bug Report globally');
    assert.equal(await handleGlobalShortcutKeypress(ctx, '\x02', { name: 'b', ctrl: true }), true);
    assert.equal(calls.bugReports.length, 2, 'Ctrl+B must open Bug Report globally');

    for (const handler of [
      handleInstalledTabKeypress,
      handleDiscoverTabKeypress,
      handleDoctorTabKeypress,
      handleEcosystemTabKeypress,
    ]) {
      const before = calls.bugReports.length;
      await handler(ctx, 'b', makeKey('b'));
      assert.equal(calls.bugReports.length, before, `lowercase b must NOT open Bug Report in ${handler.name}`);
    }
  }
});

test('#1022: Run Modal, Detail Popup, and small-terminal lock enforce exact case for copy, cancel, restart, close', async () => {
  // Run Modal copy [c], restart [R], close [q]
  const baseModal = {
    title: 'Self-Update',
    running: false,
    done: true,
    ok: true,
    allowRestart: true,
    lines: ['updated to v2.16.0'],
    follow: true,
    scrollOffset: 0,
  };
  {
    const { ctx, state, calls } = makeCtx({ state: { modal: { ...baseModal } } });
    await handleRunModalKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.copied.length, 0, 'uppercase C must NOT copy in Run Modal');
    await handleRunModalKeypress(ctx, 'c', makeKey('c'));
    assert.equal(calls.copied.length, 1, 'lowercase c must copy in Run Modal');

    await handleRunModalKeypress(ctx, 'r', makeKey('r'));
    assert.equal(calls.restarts, 0, 'lowercase r must NOT trigger [R] Restart');
    await handleRunModalKeypress(ctx, 'R', makeKey('R'));
    assert.equal(calls.restarts, 1, 'uppercase R must trigger [R] Restart');

    await handleRunModalKeypress(ctx, 'Q', makeKey('Q'));
    assert.ok(state.modal, 'uppercase Q must NOT close Run Modal');
    await handleRunModalKeypress(ctx, 'q', makeKey('q'));
    assert.equal(state.modal, null, 'lowercase q must close finished Run Modal');
  }

  // Run Modal running cancel [x] & small-terminal lock [x]
  {
    const ctrl = new AbortController();
    const { ctx } = makeCtx({
      state: { modal: { title: 'Running', running: true, done: false, controller: ctrl, lines: [] } },
    });
    await handleRunModalKeypress(ctx, 'X', makeKey('X'));
    assert.equal(ctrl.signal.aborted, false, 'uppercase X must NOT abort [x] cancel in Run Modal');
    await handleRunModalKeypress(ctx, 'x', makeKey('x'));
    assert.equal(ctrl.signal.aborted, true, 'lowercase x must abort running modal');
  }
  {
    const ctrl = new AbortController();
    const { ctx } = makeCtx({
      state: { modal: { title: 'Running', running: true, done: false, controller: ctrl, lines: [] } },
      core: { isSmallTerminal: () => true },
    });
    await handleLifecycleKeypress(ctx, 'X', makeKey('X'));
    assert.equal(ctrl.signal.aborted, false, 'uppercase X must NOT abort in small-terminal lock');
    await handleLifecycleKeypress(ctx, 'x', makeKey('x'));
    assert.equal(ctrl.signal.aborted, true, 'lowercase x must abort in small-terminal lock');
  }

  // Detail Popup copy [c]
  {
    const { ctx, calls } = makeCtx({ state: { detailPopup: { scroll: 0 } } });
    await handleDetailPopupKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.detailCopies, 0, 'uppercase C must NOT copy in Detail Popup');
    await handleDetailPopupKeypress(ctx, 'c', makeKey('c'));
    assert.equal(calls.detailCopies, 1, 'lowercase c must copy in Detail Popup');
  }
});

test('#1022: Discover [H] hide-installed, [c]/[C] bidirectional sub-category, and Installed [a] desktop toggle enforce exact case', async () => {
  // Discover [H] rejects lowercase h; [c] vs [C] move in opposite directions
  {
    const { ctx, state } = makeCtx({
      state: { tabFilter: { discover: 'skill' }, discoverHideInstalled: false },
    });
    await handleDiscoverTabKeypress(ctx, 'h', makeKey('h'));
    assert.equal(state.discoverHideInstalled, false, 'lowercase h must NOT toggle [H] hide installed');
    await handleDiscoverTabKeypress(ctx, 'H', makeKey('H'));
    assert.equal(state.discoverHideInstalled, true, 'uppercase H must toggle [H] hide installed');

    // c moves forward from 'all' to first sub-category; C moves back to 'all'
    await handleDiscoverTabKeypress(ctx, 'c', makeKey('c'));
    const forwardSub = getActiveDiscoverSubCategory(state, 'skill');
    assert.ok(forwardSub && forwardSub !== 'all', 'lowercase c must advance sub-category forward');
    await handleDiscoverTabKeypress(ctx, 'C', makeKey('C'));
    assert.equal(getActiveDiscoverSubCategory(state, 'skill'), 'all', 'uppercase C must step sub-category backward');
  }

  // Installed [a] rejects uppercase A
  {
    const { ctx, calls } = makeCtx();
    await handleInstalledTabKeypress(ctx, 'A', makeKey('A'));
    assert.equal(calls.toggles, 0, 'uppercase A must NOT trigger [a] desktop toggle');
    await handleInstalledTabKeypress(ctx, 'a', makeKey('a'));
    assert.equal(calls.toggles, 1, 'lowercase a must trigger [a] desktop toggle');
  }
});

test('#1022: Skill Drift modal displays lowercase keycaps [l]/[c]/[d]/[k] and rejects uppercase', async () => {
  assert.deepEqual(
    SKILL_DRIFT_OPTIONS.map((o) => o.key),
    ['l', 'c', 'd', 'k', 'Esc'],
    'SKILL_DRIFT_OPTIONS must use lowercase unshifted keys'
  );
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('ascii');
    const rendered = stripAnsi(buildSkillDriftModal({ item: { skill: { name: 'demo', copyHashes: [] } }, selected: 0, scroll: 0 }, 78, 18).lines.join('\n'));
    for (const cap of ['[l]', '[c]', '[d]', '[k]', '[Esc]']) {
      assert.ok(rendered.includes(cap), `Skill Drift modal must display ${cap}`);
    }
    for (const upper of ['[L]', '[C]', '[D]', '[K]']) {
      assert.equal(rendered.includes(upper), false, `Skill Drift modal must NOT display uppercase ${upper}`);
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }

  for (const [upper, lower, expectedId] of [
    ['L', 'l', 'link'],
    ['C', 'c', 'copy'],
    ['D', 'd', 'diff'],
    ['K', 'k', 'keep'],
  ]) {
    const { ctx, calls } = makeCtx({ state: { skillDriftModal: { item: {}, selected: 0, scroll: 0 } } });
    await handleSkillDriftModalKeypress(ctx, upper, makeKey(upper));
    assert.deepEqual(calls.driftOpts, [], `uppercase ${upper} must NOT trigger Skill Drift option ${expectedId}`);
    await handleSkillDriftModalKeypress(ctx, lower, makeKey(lower));
    assert.deepEqual(calls.driftOpts, [expectedId], `lowercase ${lower} must trigger Skill Drift option ${expectedId}`);
  }
});

test('#1022: Bug Report modal displays lowercase keycaps [o]/[g]/[i]/[c]/[d]/[u]/[e] and rejects uppercase', async () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('ascii');
    const readyScreen = stripAnsi(
      renderBugReportModal(
        { title: 'Bug', body: 'details', bugReportEnabled: true, ghStatus: 'ready', includeDiagnostics: true, includeEnvironmentId: true },
        110,
        24
      ).join('\n')
    );
    for (const cap of ['[o]', '[g]', '[e]', '[d]', '[u]', '[c]']) {
      assert.ok(readyScreen.includes(cap), `Bug Report modal (ready) must render ${cap}\n${readyScreen}`);
    }
    const installScreen = stripAnsi(
      renderBugReportModal(
        {
          title: 'Bug',
          body: 'details',
          bugReportEnabled: true,
          ghStatus: 'unavailable',
          ghInstallAction: { cmd: 'brew', args: ['install', 'gh'] },
        },
        110,
        24
      ).join('\n')
    );
    assert.ok(installScreen.includes('[i]'), `Bug Report modal (installable gh) must render [i]\n${installScreen}`);
    assert.equal(installScreen.includes('[I]'), false, 'Bug Report modal must NOT render uppercase [I]');
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }

  // Test every single-letter action rejects uppercase and accepts lowercase
  const makeBm = () => ({
    title: 'Bug',
    body: 'report body',
    description: 'desc',
    submitting: false,
    editingDescription: false,
    scrollOffset: 0,
    view: 'report',
  });

  for (const [upper, lower, field] of [
    ['D', 'd', '_diagToggled'],
    ['U', 'u', '_guidToggled'],
    ['O', 'o', '_browserSubmitted'],
    ['G', 'g', '_ghSubmitted'],
    ['I', 'i', '_ghInstalled'],
  ]) {
    const { ctx, state } = makeCtx({ state: { bugReportModal: makeBm() } });
    await handleBugReportModalKeypress(ctx, upper, makeKey(upper));
    assert.equal(state.bugReportModal[field], undefined, `uppercase ${upper} must NOT trigger Bug Report ${lower}`);
    await handleBugReportModalKeypress(ctx, lower, makeKey(lower));
    assert.equal(state.bugReportModal[field], 1, `lowercase ${lower} must trigger Bug Report action`);
  }

  // [e] Edit description
  {
    const { ctx, state } = makeCtx({ state: { bugReportModal: makeBm() } });
    await handleBugReportModalKeypress(ctx, 'E', makeKey('E'));
    assert.equal(state.bugReportModal.editingDescription, false, 'uppercase E must NOT enter edit mode');
    await handleBugReportModalKeypress(ctx, 'e', makeKey('e'));
    assert.equal(state.bugReportModal.editingDescription, true, 'lowercase e must enter edit mode');
  }

  // [c] Copy
  {
    const { ctx, calls } = makeCtx({ state: { bugReportModal: makeBm() } });
    await handleBugReportModalKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.copied.length, 0, 'uppercase C must NOT copy Bug Report');
    await handleBugReportModalKeypress(ctx, 'c', makeKey('c'));
    assert.equal(calls.copied.length, 1, 'lowercase c must copy Bug Report');
  }
});

test('#1022: Error Inbox, Backup, Viewer, Notices, Confirm, Settings, Advisor, and Welcome modals enforce exact case', async () => {
  // Error Inbox: U (upload), r (refresh), x (dismiss)
  {
    const { ctx, state, calls } = makeCtx({
      state: {
        bugReportModal: {
          view: 'errors',
          errorInbox: { entries: [{ id: 'e1', state: 'new' }], selected: 0, busy: null, confirmUpload: false },
        },
      },
    });
    await handleErrorInboxKeypress(ctx, 'u', makeKey('u'));
    assert.equal(state.bugReportModal.errorInbox.confirmUpload, false, 'lowercase u must NOT arm [U] upload');
    await handleErrorInboxKeypress(ctx, 'R', makeKey('R'));
    assert.equal(calls.errorRefresh, 0, 'uppercase R must NOT trigger [r] refresh');
    await handleErrorInboxKeypress(ctx, 'r', makeKey('r'));
    assert.equal(calls.errorRefresh, 1);
    await handleErrorInboxKeypress(ctx, 'X', makeKey('X'));
    assert.equal(calls.errorDismiss, 0, 'uppercase X must NOT trigger [x] dismiss');
    await handleErrorInboxKeypress(ctx, 'x', makeKey('x'));
    assert.equal(calls.errorDismiss, 1);
    await handleErrorInboxKeypress(ctx, 'U', makeKey('U'));
    assert.equal(state.bugReportModal.errorInbox.confirmUpload, true, 'uppercase U must arm upload');
  }

  // Backup modal: snapshots [n]/[p], diff [c], files [r]/[R]
  {
    const { ctx, calls } = makeCtx({ state: { backupModal: { view: 'snapshots', snapshots: [{ id: 's1' }], selectedSnap: 0 } } });
    await handleBackupModalKeypress(ctx, 'N', makeKey('N'));
    await handleBackupModalKeypress(ctx, 'P', makeKey('P'));
    assert.equal(calls.backupNew, 0, 'uppercase N must NOT create backup checkpoint');
    assert.equal(calls.backupPin, 0, 'uppercase P must NOT toggle backup pin');
    await handleBackupModalKeypress(ctx, 'n', makeKey('n'));
    await handleBackupModalKeypress(ctx, 'p', makeKey('p'));
    assert.equal(calls.backupNew, 1);
    assert.equal(calls.backupPin, 1);
  }
  {
    const { ctx, calls } = makeCtx({
      state: { backupModal: { view: 'diff', diffLines: ['+hello'], diffTargetPath: '/tmp/a', diffScroll: 0 } },
    });
    await handleBackupModalKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.copied.length, 0, 'uppercase C must NOT copy backup diff');
    await handleBackupModalKeypress(ctx, 'c', makeKey('c'));
    assert.equal(calls.copied.length, 1);
  }

  // Diff Modal & Text Modal copy [c]
  {
    const { ctx, calls } = makeCtx({
      state: {
        diffModal: {
          title: 'Diff',
          leftLabel: 'a',
          rightLabel: 'b',
          diffResult: { ok: true, ops: [{ type: 'add', text: 'x' }], hunks: [], stats: { added: 1, removed: 0, modified: 0, unchanged: 0 } },
          scrollOffset: 0,
        },
      },
    });
    await handleDiffModalKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.copied.length, 0, 'uppercase C must NOT copy in Diff Modal');
    await handleDiffModalKeypress(ctx, 'c', makeKey('c'));
    assert.equal(calls.copied.length, 1);
  }
  {
    const { ctx, calls } = makeCtx({ state: { textModal: { title: 'Preview', lines: ['line1'], scrollOffset: 0 } } });
    await handleTextModalKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.copied.length, 0, 'uppercase C must NOT copy in Text Modal');
    await handleTextModalKeypress(ctx, 'c', makeKey('c'));
    assert.equal(calls.copied.length, 1);
  }

  // Notices Modal: c copies selected entry, C copies ALL entries, X clears (not x)
  {
    const { ctx, state, calls } = makeCtx({
      state: {
        noticesModal: { scrollOffset: 0, selectedIndex: 0 },
        noticeHistory: [
          { ts: Date.now(), level: 'info', text: 'first' },
          { ts: Date.now(), level: 'warn', text: 'second' },
        ],
      },
    });
    await handleNoticesModalKeypress(ctx, 'c', makeKey('c'));
    await handleNoticesModalKeypress(ctx, 'C', makeKey('C'));
    assert.equal(calls.copied.length, 2);
    assert.ok(calls.copied[0].includes('first') && !calls.copied[0].includes('second'), 'c copies only selected notice');
    assert.ok(calls.copied[1].includes('first') && calls.copied[1].includes('second'), 'C copies all notices');
    await handleNoticesModalKeypress(ctx, 'x', makeKey('x'));
    assert.equal(state.noticeHistory.length, 2, 'lowercase x must NOT clear notices');
    await handleNoticesModalKeypress(ctx, 'X', makeKey('X'));
    assert.equal(state.noticeHistory.length, 0, 'uppercase X must clear notices');
  }

  // Confirm Modal: a (toggle all), y (confirm), n/q (cancel) reject uppercase
  {
    const { ctx, state, calls } = makeCtx({
      state: {
        confirm: {
          title: 'Test',
          selected: 1,
          toggles: [{ label: 'Claude', checked: false }],
          lines: ['Confirm?'],
          onConfirm: () => {
            calls.confirmYes++;
          },
        },
      },
    });
    await handleConfirmModalKeypress(ctx, 'A', makeKey('A'));
    assert.equal(state.confirm.toggles[0].checked, false, 'uppercase A must NOT toggle checkboxes');
    await handleConfirmModalKeypress(ctx, 'a', makeKey('a'));
    assert.equal(state.confirm.toggles[0].checked, true, 'lowercase a must toggle checkboxes');
    await handleConfirmModalKeypress(ctx, 'Y', makeKey('Y'));
    assert.equal(calls.confirmYes, 0, 'uppercase Y must NOT confirm');
    await handleConfirmModalKeypress(ctx, 'N', makeKey('N'));
    await handleConfirmModalKeypress(ctx, 'Q', makeKey('Q'));
    assert.ok(state.confirm, 'uppercase N/Q must NOT cancel confirm dialog');
    await handleConfirmModalKeypress(ctx, 'y', makeKey('y'));
    assert.equal(calls.confirmYes, 1, 'lowercase y must confirm');
  }

  // Settings confirm-reset & confirm-clear-data reject uppercase Y/N
  for (const mode of ['confirm-reset', 'confirm-clear-data']) {
    const sm = createSettingsModalState(DEFAULT_CONFIG, []);
    sm.mode = mode;
    let triggered = 0;
    const cbs = {
      onResetAll: () => triggered++,
      onClearLocalData: () => triggered++,
      onNotice: () => {},
    };
    handleSettingsModalKey(sm, 'Y', makeKey('Y'), cbs);
    assert.equal(triggered, 0, `uppercase Y must NOT confirm settings ${mode}`);
    assert.equal(sm.mode, mode);
    handleSettingsModalKey(sm, 'N', makeKey('N'), cbs);
    assert.equal(sm.mode, mode, `uppercase N must NOT cancel settings ${mode}`);
    handleSettingsModalKey(sm, 'n', makeKey('n'), cbs);
    assert.equal(sm.mode, 'main', `lowercase n must cancel settings ${mode}`);
  }

  // Advisor modal: lowercase a/k/s/d/b/q/r only
  {
    const am = {
      ...createAdvisorModalState({ config: { ...DEFAULT_CONFIG, mouse: false, noColor: true } }),
      phase: 'review',
      index: 0,
      items: [
        { id: 'r1', category: 'ui', title: 'One', configKey: 'mouse', recommendedValue: true, currentValue: false, introducedIn: '2.15.0', why: 'why' },
        { id: 'r2', category: 'ui', title: 'Two', configKey: 'noColor', recommendedValue: false, currentValue: true, introducedIn: '2.15.0', why: 'why' },
      ],
      decisions: {},
    };
    let cancelled = 0;
    for (const upper of ['A', 'K', 'S', 'D', 'B', 'Q']) {
      handleAdvisorModalKey(am, upper, makeKey(upper), { onCancel: () => cancelled++ });
    }
    assert.equal(am.index, 0, 'uppercase keys must NOT advance Advisor modal');
    assert.equal(Object.keys(am.decisions).length, 0);
    assert.equal(cancelled, 0);
    handleAdvisorModalKey(am, 'a', makeKey('a'), {});
    assert.equal(am.decisions.r1, 'accepted');
    assert.equal(am.index, 1);
  }

  // Welcome modal: [W] Advisor (not w), [q] close (not Q), [o] GitHub (not O)
  {
    const wm = createWelcomeModalState({ mode: 'whats-new', config: DEFAULT_CONFIG });
    let advisor = 0;
    let skipped = 0;
    let opened = 0;
    const cbs = {
      onOpenAdvisor: () => advisor++,
      onSkip: () => skipped++,
      onOpenChangelog: () => opened++,
    };
    handleWelcomeModalKey(wm, 'w', makeKey('w'), cbs);
    handleWelcomeModalKey(wm, 'Q', makeKey('Q'), cbs);
    handleWelcomeModalKey(wm, 'O', makeKey('O'), cbs);
    assert.deepEqual([advisor, skipped, opened], [0, 0, 0], 'wrong-case keys must NOT fire in Welcome modal');
    handleWelcomeModalKey(wm, 'W', makeKey('W'), cbs);
    handleWelcomeModalKey(wm, 'o', makeKey('o'), cbs);
    handleWelcomeModalKey(wm, 'q', makeKey('q'), cbs);
    assert.deepEqual([advisor, skipped, opened], [1, 1, 1], 'exact-case W/o/q must fire in Welcome modal');

    const prevColor = isColorEnabled();
    const prevIcon = getIconMode();
    try {
      setColorEnabled(false);
      setIconMode('ascii');
      const rendered = stripAnsi(buildWelcomeModal(wm, 100, 26).join('\n'));
      assert.ok(rendered.includes('[o]'), 'Welcome modal must render lowercase [o] for GitHub link');
      assert.ok(rendered.includes('[W]'), 'Welcome modal must render uppercase [W] for Advisor');
      assert.ok(rendered.includes('[P]'), 'Welcome modal must render uppercase [P] for Preferences');
    } finally {
      setColorEnabled(prevColor);
      setIconMode(prevIcon);
    }
  }
});

test('#1022: Help overlay displays exact-case keycaps including [c/C], [H], [B], [a]', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('ascii');
    const plain = stripAnsi(buildHelpOverlay(120, { viewMode: 'full' }, 34).join('\n'));
    assert.ok(plain.includes('[c/C]'), 'Help overlay must document bidirectional Discover [c/C]');
    assert.ok(plain.includes('[H]'), 'Help overlay must document uppercase [H]');
    assert.ok(plain.includes('[B] bug report'), 'Help overlay footer must document uppercase [B] bug report');
    assert.ok(plain.includes('[a] About'), 'Help overlay footer must document lowercase [a] About');
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }
});

test('#1022: static audit — zero unintended case-folded single-letter shortcuts in src/tui/', () => {
  // Only intentional distinct lower/upper pairs may test both cases in one `if`:
  // - src/tui/keypress/discover-tab.js: `c` (next sub-category) vs `C` (prev sub-category)
  // - src/tui/keypress/list-modals.js: `c` (copy selected notice) vs `C` (copy all notices)
  const ALLOWED_DUAL_CASE = new Set([
    'src/tui/keypress/discover-tab.js:c/C',
    'src/tui/keypress/list-modals.js:c/C',
  ]);
  const tuiDir = path.join(REPO_ROOT, 'src', 'tui');
  const walk = (dir) => {
    const files = [];
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) files.push(...walk(full));
      else if (entry.name.endsWith('.js')) files.push(full);
    }
    return files.sort();
  };

  const findDualCaseViolations = (rel, txt) => {
    const found = [];
    // Match overlapping pairs in any `||` chain (e.g. `str === 'o' || str === 'g' || str === 'G'`).
    const re = /str\s*===\s*['"]([a-zA-Z])['"](?:\s*\|\|\s*str\s*===\s*['"]([a-zA-Z])['"])+/g;
    let m;
    while ((m = re.exec(txt))) {
      const letters = [...m[0].matchAll(/str\s*===\s*['"]([a-zA-Z])['"]/g)].map((x) => x[1]);
      const seen = new Map();
      for (const ch of letters) {
        const lower = ch.toLowerCase();
        const prev = seen.get(lower);
        if (prev && prev !== ch) {
          const pair = `${lower}/${lower.toUpperCase()}`;
          const sig = `${rel}:${pair}`;
          if (!ALLOWED_DUAL_CASE.has(sig)) {
            const line = txt.slice(0, m.index).split('\n').length;
            found.push(`${rel}:${line} (${m[0]})`);
          }
        } else {
          seen.set(lower, ch);
        }
      }
    }
    return found;
  };

  // Sanity-check that overlapping 3-key chains like `str === 'o' || str === 'g' || str === 'G'` are caught.
  assert.equal(
    findDualCaseViolations('synthetic.js', "if (str === 'o' || str === 'g' || str === 'G') {}").length,
    1,
    'audit must detect dual-case pairs inside 3+ key || chains'
  );

  const violations = [];
  for (const file of walk(tuiDir)) {
    const rel = path.relative(REPO_ROOT, file).replace(/\\/g, '/');
    const txt = fs.readFileSync(file, 'utf8');
    violations.push(...findDualCaseViolations(rel, txt));
    // Also guard against `.toLowerCase()` case folding on `str` in keypress controllers
    if (rel.startsWith('src/tui/keypress/') && /\bstr\.toLowerCase\(\)/.test(txt)) {
      violations.push(`${rel} uses str.toLowerCase()`);
    }
  }

  assert.deepEqual(violations, [], `Found unintended case-folded shortcuts:\n${violations.join('\n')}`);
});
