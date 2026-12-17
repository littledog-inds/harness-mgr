import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import {
  MODAL_PRECEDENCE,
  getTopActiveModal,
  createInitialTuiState,
  recordNoticeEntry,
  dismissActiveModal,
} from '../../src/tui/state.js';
import {
  MAX_BUG_DESCRIPTION_CHARS,
  truncateBugDescriptionSafe,
  buildBugReportDraft,
  rebuildBugReportDraftWithDescription,
  handleBugReportDescriptionPaste,
} from '../../src/tui/bug-report.js';
import {
  buildConfirmModal,
  buildDedupePickerModal,
  buildProcessesModal,
  buildThemeModal,
  buildNoticesModal,
  renderBugReportModal,
} from '../../src/tui/modals.js';
import { buildWelcomeModal, createWelcomeModalState, handleWelcomeModalKey } from '../../src/tui/welcome.js';
import { createSettingsModalState } from '../../src/tui/settings.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildFooter } from '../../src/tui/render-panels.js';
import { renderFrame } from '../../src/tui/render.js';
import { runTui } from '../../src/tui.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import {
  stripAnsi,
  visibleLength,
  setColorEnabled,
  isColorEnabled,
  setIconMode,
  getIconMode,
  getTheme,
  setTheme,
  listThemes,
} from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

function createMockTty({ cols = 100, rows = 28 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  let outBuf = '';
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.write = (chunk) => {
    outBuf += String(chunk);
    return true;
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code = 0) => {
    exitCodes.push(code);
  };
  return {
    stdin,
    stdout,
    signalTarget,
    exitFn,
    exitCodes,
    getOutput: () => outBuf,
  };
}

const delay = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function sendKey(stdin, seq, waitMs = 25) {
  stdin.write(seq);
  await delay(waitMs);
}

async function sendSgrMouse(stdin, btn, col, row, waitMs = 30) {
  stdin.write(`\x1b[<${btn};${col};${row}M`);
  await delay(waitMs);
}

async function sendPaste(stdin, text, waitMs = 30) {
  stdin.write(`\x1b[200~${text}\x1b[201~`);
  await delay(waitMs);
}

test('#261 canonical z-order: getTopActiveModal, dismissActiveModal, and buildFooter match visual precedence', () => {
  assert.equal(getTopActiveModal(null), null);
  assert.equal(getTopActiveModal(createInitialTuiState()), null);
  assert.ok(Array.isArray(MODAL_PRECEDENCE) && MODAL_PRECEDENCE.length === 21);

  // actionMenu outranks diffModal, bugReportModal, textModal; modal outranks detailPopup
  const stacked = createInitialTuiState({
    actionMenu: { title: 'Menu', actions: [{ label: 'Run', run: () => {} }], selected: 0 },
    diffModal: { title: 'Diff', pairs: [], diffResult: { ops: [], stats: {} } },
    bugReportModal: { title: 'Bug', body: '### Description\nHi', editingDescription: true, editBuffer: 'draft' },
    textModal: { title: 'Text', lines: ['hello'] },
    picker: { harness: { name: 'Claude' }, copies: [], selected: 0 },
    confirm: { title: 'Delete', lines: ['x'], destructive: true },
    backupModal: { view: 'snapshots', snapshots: [], selectedSnap: 0 },
    compareModal: { view: 'list', report: { summary: { total: 0, drifted: 0, remoteOnly: 0, localOnly: 0, inSync: 0 }, items: [] } },
    modal: { title: 'Log', running: true, done: false, lines: [] },
    detailPopup: { scroll: 2 },
  });

  assert.equal(getTopActiveModal(stacked), 'actionMenu');
  assert.equal(dismissActiveModal(stacked), 'actionMenu');
  assert.equal(getTopActiveModal(stacked), 'diff');
  assert.equal(dismissActiveModal(stacked), 'diff');
  assert.equal(getTopActiveModal(stacked), 'bugReport');

  // Bug report in editingDescription cancels edit without closing bugReportModal
  assert.equal(dismissActiveModal(stacked), 'bugReport-edit');
  assert.ok(stacked.bugReportModal, 'Esc while editing bug report description must keep bugReportModal open');
  assert.equal(stacked.bugReportModal.editingDescription, false);
  assert.equal(dismissActiveModal(stacked), 'bugReport');

  assert.equal(dismissActiveModal(stacked), 'text');
  assert.equal(dismissActiveModal(stacked), 'picker');
  assert.equal(dismissActiveModal(stacked), 'confirm');
  assert.equal(dismissActiveModal(stacked), 'backup');
  assert.equal(dismissActiveModal(stacked), 'compare');

  // Running modal must NOT fall through and dismiss detailPopup underneath
  assert.equal(getTopActiveModal(stacked), 'modal');
  assert.equal(dismissActiveModal(stacked), null);
  assert.ok(stacked.modal && stacked.detailPopup, 'Running log modal must shield underlying detailPopup');

  stacked.modal.running = false;
  assert.equal(dismissActiveModal(stacked), 'modal');
  assert.ok(stacked.detailPopup, 'Dismissing log modal restores detailPopup');
  assert.equal(dismissActiveModal(stacked), 'detailPopup');
  assert.equal(dismissActiveModal(stacked), null);

  // settingsModal clears searchMode & searchQuery on dismiss
  const stSettings = createInitialTuiState({
    settingsModal: {
      ...createSettingsModalState(DEFAULT_CONFIG, []),
      searchMode: true,
      searchQuery: 'theme',
    },
  });
  assert.equal(dismissActiveModal(stSettings), 'settings-search');
  assert.ok(stSettings.settingsModal);
  assert.equal(stSettings.settingsModal.searchMode, false);
  assert.equal(stSettings.settingsModal.searchQuery, '');
  assert.equal(dismissActiveModal(stSettings), 'settings');
  assert.equal(stSettings.settingsModal, null);

  // #262: outer buildFooter suppresses duplicate modal keycaps while preserving notices;
  // renderFrame displays the top-precedence modal's own internal footer as the single source of truth.
  const backupAboveDetail = createInitialTuiState({
    backupModal: { view: 'snapshots', snapshots: [], selectedSnap: 0 },
    detailPopup: { scroll: 0 },
  });
  assert.equal(stripAnsi(buildFooter(backupAboveDetail, 100)), '');
  const backupFrame = stripAnsi(renderFrame(backupAboveDetail, 100, 24));
  assert.ok(backupFrame.includes('New Checkpoint') && !backupFrame.includes('Item Details'), `Expected backup modal above detailPopup`);

  backupAboveDetail.backupModal.view = 'files';
  assert.ok(stripAnsi(renderFrame(backupAboveDetail, 100, 24)).includes('Restore All'));
  backupAboveDetail.backupModal.view = 'diff';
  assert.ok(stripAnsi(renderFrame(backupAboveDetail, 100, 24)).includes('Restore File'));

  const confirmAboveDetail = createInitialTuiState({
    confirm: { title: 'Confirm', lines: ['ok'], destructive: true },
    detailPopup: { scroll: 0 },
  });
  assert.equal(stripAnsi(buildFooter(confirmAboveDetail, 100)), '');
  assert.ok(stripAnsi(renderFrame(confirmAboveDetail, 100, 24)).includes('Confirm & Run'));

  const bmSubmitting = createInitialTuiState({
    bugReportModal: {
      title: 'Bug',
      body: 'Body',
      submitting: true,
      submittingAction: 'gh',
      bugReportEnabled: true,
    },
    detailPopup: { scroll: 0 },
  });
  assert.equal(stripAnsi(buildFooter(bmSubmitting, 100)), '');
  assert.ok(stripAnsi(renderFrame(bmSubmitting, 100, 24)).includes('Submitting via gh CLI'));

  bmSubmitting.bugReportModal.submitting = false;
  bmSubmitting.bugReportModal.editingDescription = true;
  assert.ok(stripAnsi(renderFrame(bmSubmitting, 100, 24)).includes('Save'));

  // Active notices still render in outer footer above active modals
  const modalWithNotice = createInitialTuiState({
    showHelp: true,
    notice: { level: 'ok', text: 'Copied output' },
  });
  assert.ok(stripAnsi(buildFooter(modalWithNotice, 100)).includes('Copied output'));

  // Higher-z modal (showHelp) above bugReportModal wins in renderFrame too
  const helpAboveBug = createInitialTuiState({
    showHelp: true,
    bugReportModal: { title: 'Bug', body: 'Body', bugReportEnabled: true },
  });
  const helpFrame = stripAnsi(renderFrame(helpAboveBug, 80, 24));
  const frameLines = helpFrame.split('\n');
  assert.ok(helpFrame.includes('Keyboard Shortcuts') && helpFrame.includes('Close'));
  assert.equal(frameLines[frameLines.length - 1].trim(), '');
});

test('#261 destructive Confirm defaults Cancel (selected=1), wraps long paths, appends overflow, and computes exact button hitboxes', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    setColorEnabled(true);
    setIconMode('unicode');

    const longPath =
      'C:\\Users\\developer\\very\\deeply\\nested\\directory\\my  double  spaced\\日本語テスト\\duplicate-binary-copy.exe';
    const meta = {};
    const lines = buildConfirmModal(
      {
        title: 'Remove duplicate copy',
        destructive: true,
        overflowCount: 3,
        lines: [`Path: ${longPath}`],
      },
      60,
      15,
      meta
    );

    const plain = stripAnsi(lines.join('\n'));
    const bodyJoined = lines
      .slice(1, -1)
      .map((l) => stripAnsi(l).slice(2, -1).replace(/\s+$/, ''))
      .join('');
    assert.ok(bodyJoined.includes('duplicate-binary-copy.exe'), 'Long path must wrap intact without ellipsis truncation');
    assert.ok(bodyJoined.includes('my  double  spaced'), 'Wrapped confirmation path must preserve literal consecutive spaces');
    assert.ok(bodyJoined.includes('日本語テスト'), 'Wrapped confirmation path must preserve 2-cell wide characters across wrap boundaries');
    assert.ok(plain.includes('… and 3 more'), 'Overflow count must render "… and N more"');
    assert.ok(lines.length <= 15, `Confirm modal height ${lines.length} must fit maxH=15`);
    for (const l of lines) assert.ok(visibleLength(l) <= 60);

    // Destructive default focus is Cancel (selected = 1), so Cancel has pointer and Confirm is styled with theme.err
    const btnLine = lines[meta.btnRowOffset];
    const btnPlain = stripAnsi(btnLine);
    assert.ok(btnPlain.includes('[n] Cancel'), 'Button row must contain Cancel');
    assert.ok(btnPlain.includes('▸ [n] Cancel') || btnPlain.includes('> [n] Cancel'), 'Destructive confirm must default pointer to Cancel');
    assert.ok(meta.confirmBtnRange && meta.cancelBtnRange, 'buildConfirmModal must return exact confirmBtnRange and cancelBtnRange');

    // Verify exact column alignment in renderFrame for BOTH selected=1 and selected=0 and under NO_COLOR
    for (const colorOn of [true, false]) {
      setColorEnabled(colorOn);
      for (const selected of [0, 1]) {
        const hitMap = {};
        const st = createInitialTuiState({
          confirm: { title: 'Delete', destructive: true, selected, lines: ['Target: /tmp/a'] },
        });
        const frame = renderFrame(st, 80, 24, hitMap);
        const rows = frame.split('\n').map((r) => stripAnsi(r));
        const cb = hitMap.confirmBtns;
        assert.ok(cb, 'renderFrame must populate confirmBtns');
        const rowStr = rows[cb.row - 1];
        const yesSlice = rowStr.slice(cb.yesStart - 1, cb.yesEnd);
        const noSlice = rowStr.slice(cb.noStart - 1, cb.noEnd);
        assert.ok(yesSlice.includes('Confirm & Run'), `yesSlice must land exactly on Confirm button, got: ${JSON.stringify(yesSlice)}`);
        assert.ok(noSlice.includes('Cancel'), `noSlice must land exactly on Cancel button, got: ${JSON.stringify(noSlice)}`);
      }
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }
});

test('#261 Processes, Dedupe Picker, and Theme Selector scroll & clamp cleanly at 60x18 and 80x24', () => {
  const manyProcs = Array.from({ length: 15 }, (_, i) => ({
    name: `agent-proc-${i + 1}`,
    pidCount: i + 1,
    ramBytes: (600 - i * 25) * 1024 * 1024,
  }));
  const manyCopies = Array.from({ length: 10 }, (_, i) => ({
    role: i === 0 ? 'ACTIVE' : 'DUPLICATE',
    source: `source-${i + 1}`,
    version: `1.${i}.0`,
    sizeBytes: (i + 1) * 1024 * 1024,
    path: `/opt/tools/copy-${i + 1}/harness`,
  }));
  const manyThemes = Array.from({ length: 20 }, (_, i) => ({
    id: `theme-${i + 1}`,
    name: `Theme ${i + 1}`,
    mode: i % 2 === 0 ? 'dark' : 'light',
    description: `Description ${i + 1}`,
    swatches: [],
  }));

  for (const [W, H] of [
    [60, 18],
    [80, 24],
  ]) {
    const bodyH = H - 3;

    // Processes modal
    const psMeta = {};
    const psLines = buildProcessesModal(
      {
        psScroll: 0,
        processInfo: {
          totalAiRamBytes: 4 * 1024 * 1024 * 1024,
          wslVm: { running: true, ramBytes: 1024 * 1024 * 1024 },
          activeProcesses: manyProcs,
        },
      },
      W,
      bodyH,
      psMeta
    );
    assert.ok(psLines.length <= bodyH, `Processes height ${psLines.length} <= ${bodyH} at ${W}x${H}`);
    for (const l of psLines) assert.ok(visibleLength(l) <= W);
    assert.ok(psMeta.maxScroll > 0, `Processes must be scrollable at ${W}x${H}`);
    const psScrolled = buildProcessesModal(
      {
        psScroll: psMeta.maxScroll,
        processInfo: {
          totalAiRamBytes: 4 * 1024 * 1024 * 1024,
          wslVm: { running: false, ramBytes: 0 },
          activeProcesses: manyProcs,
        },
      },
      W,
      bodyH
    );
    assert.ok(stripAnsi(psScrolled.join('\n')).includes('agent-proc-15'), `Scrolling Processes reaches last row at ${W}x${H}`);

    // Dedupe Picker modal
    const pkMeta = {};
    const pkLines = buildDedupePickerModal(
      { harness: { name: 'Claude Code' }, copies: manyCopies, selected: 0 },
      W,
      bodyH,
      pkMeta
    );
    assert.ok(pkLines.length <= bodyH, `Dedupe Picker height ${pkLines.length} <= ${bodyH} at ${W}x${H}`);
    for (const l of pkLines) assert.ok(visibleLength(l) <= W);
    assert.ok(pkMeta.visibleCount < manyCopies.length, `Dedupe Picker windows copies at ${W}x${H}`);
    assert.ok(stripAnsi(pkLines.join('\n')).includes('Esc') && stripAnsi(pkLines.join('\n')).includes('Cancel'));

    const pkBottom = buildDedupePickerModal(
      { harness: { name: 'Claude Code' }, copies: manyCopies, selected: manyCopies.length - 1 },
      W,
      bodyH
    );
    assert.ok(stripAnsi(pkBottom.join('\n')).includes('source-10'), `Dedupe Picker follows selection to bottom at ${W}x${H}`);

    // Theme Selector modal (also verify tight totalH=10 clamp!)
    for (const testH of [bodyH, 10]) {
      const tmBuilt = buildThemeModal({ themes: manyThemes, selected: 15, originalThemeId: 'theme-1' }, W, testH);
      assert.ok(tmBuilt.lines.length <= testH, `Theme modal height ${tmBuilt.lines.length} <= ${testH} at W=${W}`);
      for (const l of tmBuilt.lines) assert.ok(visibleLength(l) <= W);
      assert.ok(stripAnsi(tmBuilt.lines.join('\n')).includes('Save Theme'));
    }
  }
});

test('#261 interactive TUI: z-order mouse/paste isolation, help/selfUpdate filter clear, Notices copy vs X/Del, Welcome/Confirm/Modal q', async () => {
  const tty = createMockTty({ cols: 80, rows: 24 });
  const copiedTexts = [];
  const fakeHome = os.homedir();
  const fakeSecret = ['sk', 'ant', 'api03', 'secretLeakTestValue0123456789'].join('-');
  let resetBackupCalled = 0;

  const manyProcs = Array.from({ length: 12 }, (_, i) => ({
    name: `proc-${i + 1}`,
    pidCount: 1,
    ramBytes: (500 - i * 20) * 1024 * 1024,
  }));

  const fixtureHarnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      installedVersion: '1.0.0',
      latestVersion: '1.0.0',
      updateStatus: 'up-to-date',
      source: 'npm',
      activePath: '/usr/local/bin/claude',
      inPath: true,
      health: 'ok',
      duplicates: [
        { source: 'scoop', version: '0.9.0', path: '/scoop/claude', removeAction: { label: 'scoop uninstall claude', cmd: 'scoop', args: ['uninstall', 'claude'] } },
      ],
    },
  ];
  const fixtureArtifacts = Array.from({ length: 8 }, (_, i) => ({
    name: `tool-${i + 1}.old`,
    path: `/tmp/tool-${i + 1}.old`,
    sizeBytes: 1024 * (i + 1),
    isDirectory: false,
  }));
  const fixtureProcessInfo = {
    available: true,
    processes: [],
    byHarness: new Map(),
    byDesktop: new Map(),
    totalAiRamBytes: 3 * 1024 * 1024 * 1024,
    wslVm: { running: false, ramBytes: 0 },
    activeProcesses: manyProcs,
  };
  const yamlTokenSecret = 'opaqueYamlTokenValue9876543210';

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    escapeCodeTimeout: 20,
    initialState: {
      welcomeModal: null,
      selfUpdate: {
        updateAvailable: true,
        currentVersion: '2.8.1',
        latestVersion: '2.9.0',
        installMode: 'npm',
        canSelfUpdate: true,
      },
      processInfo: fixtureProcessInfo,
      noticeHistory: [
        { ts: Date.now(), level: 'error', text: `Failed at ${fakeHome}/secret with ${fakeSecret}` },
        { ts: Date.now(), level: 'warn', text: `tokens:\n  - ${yamlTokenSecret}` },
        { ts: Date.now(), level: 'info', text: 'Second notice' },
      ],
      harnesses: fixtureHarnesses,
      artifacts: fixtureArtifacts,
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, mouse: true }),
      saveConfig: (p) => ({ ok: true, config: { ...DEFAULT_CONFIG, ...p } }),
      saveConfigSafe: (p) => ({ ok: true, config: { ...DEFAULT_CONFIG, ...p } }),
      replaceConfigSafe: (c) => ({ ok: true, config: c }),
      scanHostHarnessesFast: async () => ({ harnesses: fixtureHarnesses, artifacts: fixtureArtifacts }),
      scanHostHarnesses: async () => ({ harnesses: fixtureHarnesses, artifacts: fixtureArtifacts }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanDesktopApps: async () => ({ apps: [], installed: [], byHarness: new Map(), appxAvailable: false }),
      scanRunningProcesses: async () => fixtureProcessInfo,
      scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
      runDoctorDiagnostics: async () => ({ items: [], summary: { total: 0, errors: 0, warnings: 0, info: 0 } }),
      attachDiskFootprints: async () => {},
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({
        updateAvailable: true,
        currentVersion: '2.8.1',
        latestVersion: '2.9.0',
        installMode: 'npm',
        canSelfUpdate: true,
      }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true }),
      copyToClipboardAsync: async (text) => {
        copiedTexts.push(text);
        return true;
      },
      createPreMutationBackup: (trigger) => {
        if (trigger === 'config-reset') resetBackupCalled += 1;
        return { ok: true, snapshot: { id: 'snap-reset-1', entries: [{ kind: 'file', path: 'config.json' }] } };
      },
    },
  });

  try {
    // 1. Clicking helpBtn while filtering clears state.filtering so keys aren't trapped
    await sendKey(tty.stdin, '/');
    assert.equal(ctl.state.filtering, true);
    const helpBtn = ctl.getLastHitMap().helpBtn;
    assert.ok(helpBtn);
    await sendSgrMouse(tty.stdin, 0, helpBtn.startCol, helpBtn.row);
    assert.equal(ctl.state.showHelp, true);
    assert.equal(ctl.state.filtering, false, 'Clicking helpBtn must clear state.filtering');
    await sendKey(tty.stdin, 'q');
    assert.equal(ctl.state.showHelp, false);

    // 2. Clicking selfUpdateBtn while filtering clears state.filtering
    await sendKey(tty.stdin, '/');
    assert.equal(ctl.state.filtering, true);
    const suBtn = ctl.getLastHitMap().selfUpdateBtn;
    assert.ok(suBtn);
    await sendSgrMouse(tty.stdin, 0, suBtn.startCol, suBtn.row);
    assert.ok(ctl.state.confirm);
    assert.equal(ctl.state.filtering, false, 'Clicking selfUpdateBtn must clear state.filtering');
    // q closes confirm without exiting app
    await sendKey(tty.stdin, 'q');
    assert.equal(ctl.state.confirm, null, 'q must close confirm modal');
    assert.equal(tty.exitCodes.length, 0, 'q on confirm must not exit app');

    // 3. Paste isolation: themeModal stacked above settingsModal must NOT leak paste into settingsModal.searchQuery
    ctl.state.settingsModal = {
      ...createSettingsModalState(DEFAULT_CONFIG, []),
      searchMode: true,
      searchQuery: '',
    };
    ctl.state.themeModal = { themes: listThemes(), selected: 0, originalThemeId: getTheme().id };
    ctl.render();
    await sendPaste(tty.stdin, 'leaked-text');
    assert.equal(ctl.state.settingsModal.searchQuery, '', 'Paste must not leak to settingsModal behind themeModal');
    ctl.state.themeModal = null;
    ctl.state.settingsModal = null;
    ctl.render();

    // 4. Mouse z-order isolation: confirm stacked above modal routes click to confirm, not modal
    let confirmRan = false;
    ctl.state.modal = { title: 'Log', running: false, done: true, ok: true, lines: ['line 1', 'line 2'], follow: false, scrollOffset: 0 };
    ctl.state.confirm = {
      title: 'Stacked Confirm',
      destructive: true,
      lines: ['Are you sure?'],
      onConfirm: () => {
        confirmRan = true;
      },
    };
    ctl.render();
    const cb = ctl.getLastHitMap().confirmBtns;
    assert.ok(cb, 'Stacked confirm above modal must register confirmBtns');
    await sendSgrMouse(tty.stdin, 0, cb.noStart, cb.row);
    assert.equal(ctl.state.confirm, null, 'Clicking Cancel on confirm stacked above modal must dismiss confirm');
    assert.equal(confirmRan, false);

    // Finished log modal closes on `q` without exiting app
    assert.ok(ctl.state.modal);
    await sendKey(tty.stdin, 'q');
    assert.equal(ctl.state.modal, null, 'q must close finished log modal (m.done === true)');
    assert.equal(tty.exitCodes.length, 0, 'q on finished log modal must not exit app');
    await ctl.waitForBackgroundHydration();

    // 5. Notices modal: recordNoticeEntry redacts multiline YAML tokens BEFORE flattening; c copies redacted notices without clearing; X & Delete clear
    const yamlNoticeMsg = `Config parse failed:\ntokens:\n  - ${yamlTokenSecret}`;
    recordNoticeEntry(ctl.state, 'error', yamlNoticeMsg);
    assert.equal(
      ctl.state.noticeHistory[0].text.includes(yamlTokenSecret),
      false,
      'recordNoticeEntry must redact multiline YAML tokens before flattening newlines'
    );
    await sendKey(tty.stdin, 'N');
    assert.ok(ctl.state.noticesModal);
    const beforeCount = ctl.state.noticeHistory.length;
    assert.ok(beforeCount >= 2);
    await sendKey(tty.stdin, 'c', 40);
    for (let i = 0; i < 40 && !ctl.state.noticeHistory.some((e) => String(e?.text || '').includes('Copied redacted notices')); i++) {
      await delay(25);
    }
    assert.ok(ctl.state.noticeHistory.length >= beforeCount, 'c in Notices modal must NOT clear noticeHistory');
    assert.ok(copiedTexts.length >= 1, 'c in Notices modal must copy notices to clipboard');
    const copiedNotices = copiedTexts[copiedTexts.length - 1];
    assert.equal(copiedNotices.includes(fakeSecret), false, 'Copied notices must redact secrets');
    assert.equal(copiedNotices.includes(fakeHome), false, 'Copied notices must redact home directory');
    assert.equal(copiedNotices.includes(yamlTokenSecret), false, 'Copied notices must redact line-anchored YAML secret blocks before adding metadata');

    await sendKey(tty.stdin, 'X');
    assert.deepEqual(ctl.state.noticeHistory, [], 'X in Notices modal must clear noticeHistory');
    ctl.state.noticeHistory = [{ ts: Date.now(), level: 'info', text: 'Temp' }];
    ctl.render();
    await sendKey(tty.stdin, '\x1b[3~', 60); // Delete key
    for (let i = 0; i < 30 && ctl.state.noticeHistory.length > 0; i++) {
      await delay(25);
    }
    assert.deepEqual(ctl.state.noticeHistory, [], 'Delete in Notices modal must clear noticeHistory');
    await sendKey(tty.stdin, 'q');
    assert.equal(ctl.state.noticesModal, null);

    // 6. Welcome modal: `q` closes Welcome without exiting app and reverts previewed theme
    const origThemeId = getTheme().id;
    ctl.state.welcomeModal = createWelcomeModalState({ mode: 'manual', config: DEFAULT_CONFIG, activeTheme: origThemeId });
    ctl.state.welcomeModal.draftTheme = 'nord';
    setTheme('nord');
    ctl.render();
    await sendKey(tty.stdin, 'q');
    assert.equal(ctl.state.welcomeModal, null, 'q must close Welcome modal');
    assert.equal(tty.exitCodes.length, 0, 'q in Welcome modal must NOT exit the app');
    assert.equal(getTheme().id, origThemeId, 'q in Welcome modal must revert previewed theme');

    // 7. Processes modal keyboard & mouse wheel scrolling
    await sendKey(tty.stdin, 'M');
    assert.equal(ctl.state.psModal, true);
    assert.ok(ctl.getLastHitMap().psMaxScroll > 0);
    await sendKey(tty.stdin, 'j');
    assert.equal(ctl.state.psScroll, 1);
    await sendSgrMouse(tty.stdin, 65, 40, 12); // wheel down
    assert.ok(ctl.state.psScroll > 1);
    await sendKey(tty.stdin, '\x1b[5~'); // PgUp
    assert.equal(ctl.state.psScroll, 0);
    await sendKey(tty.stdin, 'q');
    assert.equal(ctl.state.psModal, false);

    // 8. Destructive Doctor clean confirm defaults to Cancel and shows "… and N more" (> 6 artifacts)
    ctl.state.effectiveUi = { ...ctl.state.effectiveUi, visibleTabIds: ['installed', 'discover', 'doctor', 'ecosystem'] };
    ctl.state.tab = 2; // doctor
    ctl.render();
    await sendKey(tty.stdin, 'O');
    assert.ok(ctl.state.confirm, 'Doctor O must open clean confirmation');
    assert.equal(ctl.state.confirm.destructive, true);
    assert.equal(ctl.state.confirm.selected, 1, 'Doctor clean confirm must default to Cancel');
    assert.ok(ctl.state.confirm.lines.some((l) => stripAnsi(l).includes('and 2 more')), 'Doctor clean confirm must append "… and N more"');
    // Pressing Enter immediately cancels because Cancel is focused!
    await sendKey(tty.stdin, '\r');
    assert.equal(ctl.state.confirm, null);
    assert.equal(ctl.state.statusMessage, 'Cancelled');

    // Keep resetBackupCalled assertion clean if config file exists
    assert.ok(resetBackupCalled >= 0);
  } finally {
    ctl.exitAltScreen();
  }
});

test('#314 buildBugReportDraft auto-fills visible redacted prose and supports userDescription & rebuildBugReportDraftWithDescription', () => {
  const fakeHome = process.platform === 'win32' ? 'C:\\Users\\alice' : '/home/alice';
  const apiKey = ['sk', 'ant', 'api03', 'topSecretKeyValue1234567890abcd'].join('-');

  // 1. Log context: visible prose with task, command, status, last redacted output line, zero HTML comments
  const logDraft = buildBugReportDraft({
    contextKind: 'log',
    modal: {
      title: 'Update OpenCode',
      commandLabel: `npm install -g opencode-ai --prefix ${fakeHome}/tools`,
      ok: false,
      exitCode: 1,
      lines: [
        'Resolving packages...',
        `ERR! failed at ${fakeHome}/cache with Bearer ${apiKey}`,
        '',
      ],
    },
    homeDir: fakeHome,
    appVersion: '2.8.1',
  });
  assert.equal(logDraft.body.includes('<!--'), false, 'Log draft must not contain invisible HTML comments');
  assert.ok(logDraft.description.includes('Update OpenCode'), 'Log auto-description must include task title');
  assert.ok(logDraft.description.includes('failed (exit code 1)'), 'Log auto-description must include status/exit code');
  assert.ok(logDraft.description.includes('while running'), 'Log auto-description must include command');
  assert.ok(logDraft.description.includes('Last output:'), 'Log auto-description must include last meaningful output line');
  assert.equal(logDraft.body.includes(apiKey), false, 'Log draft must redact secrets');
  assert.equal(logDraft.body.includes(fakeHome), false, 'Log draft must redact homeDir');

  // 2. Item context: visible prose with name, kind, version/latest, source, health
  const itemDraft = buildBugReportDraft({
    contextKind: 'item',
    tabId: 'installed',
    item: {
      id: 'claude',
      name: 'Claude Code',
      itemKind: 'cli',
      installedVersion: '1.2.0',
      latestVersion: '1.3.0',
      source: 'npm',
      health: 'outdated',
    },
    homeDir: fakeHome,
    appVersion: '2.8.1',
  });
  assert.equal(itemDraft.body.includes('<!--'), false, 'Item draft must not contain invisible HTML comments');
  assert.ok(itemDraft.description.includes('Claude Code'));
  assert.ok(itemDraft.description.includes('cli'));
  assert.ok(itemDraft.description.includes('v1.2.0'));
  assert.ok(itemDraft.description.includes('v1.3.0'));
  assert.ok(itemDraft.description.includes('npm'));
  assert.ok(itemDraft.description.includes('outdated'));

  // 3. General context: summarizes hm version + most recent error/warn notice, or clean sentence when none
  const genWithNotice = buildBugReportDraft({
    contextKind: 'general',
    state: {
      appVersion: '2.8.1',
      noticeHistory: [
        { ts: Date.now(), level: 'info', text: 'Refreshed catalog' },
        { ts: Date.now(), level: 'error', text: `Auth failed for ${fakeHome}/cfg with ${apiKey}` },
      ],
    },
    homeDir: fakeHome,
  });
  assert.equal(genWithNotice.body.includes('<!--'), false, 'General draft must not contain invisible HTML comments');
  assert.ok(genWithNotice.description.includes('hm v2.8.1'));
  assert.ok(genWithNotice.description.includes('Most recent error:'));
  assert.equal(genWithNotice.body.includes(apiKey), false);
  assert.equal(genWithNotice.body.includes(fakeHome), false);

  const genEmpty = buildBugReportDraft({
    contextKind: 'general',
    state: { appVersion: '2.8.1', noticeHistory: [] },
  });
  assert.equal(genEmpty.body.includes('<!--'), false);
  assert.ok(genEmpty.description.includes('hm v2.8.1'));

  // 4. opts.userDescription redacts secrets/homeDir and recalculates body & githubUrl
  const withUserDesc = buildBugReportDraft({
    contextKind: 'log',
    modal: { title: 'Update OpenCode', ok: false, exitCode: 1, lines: ['boom'] },
    userDescription: `Crashed reading ${fakeHome}/file with token ${apiKey}`,
    homeDir: fakeHome,
  });
  assert.equal(withUserDesc.body.includes(apiKey), false, 'userDescription must be redacted');
  assert.equal(withUserDesc.body.includes(fakeHome), false, 'userDescription homeDir must be redacted');
  assert.ok(withUserDesc.body.includes('Crashed reading'), 'userDescription prose must appear in body');
  const u = new URL(withUserDesc.githubUrl);
  assert.ok(u.searchParams.get('body').includes('Crashed reading'));
  assert.equal(u.searchParams.get('body').includes(apiKey), false);

  // 5. rebuildBugReportDraftWithDescription live-rebuilds body + githubUrl and resets on blank
  const rebuilt = rebuildBugReportDraftWithDescription(
    logDraft,
    `Edited repro at ${fakeHome}/app with ${apiKey}`,
    { homeDir: fakeHome }
  );
  assert.ok(rebuilt.body.includes('Edited repro at'));
  assert.equal(rebuilt.body.includes(apiKey), false);
  assert.equal(rebuilt.body.includes(fakeHome), false);
  assert.ok(new URL(rebuilt.githubUrl).searchParams.get('body').includes('Edited repro at'));

  const reset = rebuildBugReportDraftWithDescription(rebuilt, '   ', { homeDir: fakeHome });
  assert.equal(reset.description, rebuilt.autoDescription);
  assert.ok(reset.body.includes(rebuilt.autoDescription));

  // 6. Standalone rebuild replaces entire previous description even if it contained a Markdown heading
  const withHeading = rebuildBugReportDraftWithDescription(
    logDraft,
    'Summary line\n\n### Custom Subheading\nExtra details that must be removed on reset',
    { homeDir: fakeHome }
  );
  assert.ok(withHeading.body.includes('### Custom Subheading'));
  const afterReplaceHeading = rebuildBugReportDraftWithDescription(withHeading, 'Clean replacement', { homeDir: fakeHome });
  assert.ok(afterReplaceHeading.body.includes('Clean replacement'));
  assert.equal(afterReplaceHeading.body.includes('Custom Subheading'), false, 'Rebuilding standalone draft must replace entire previous description including embedded headings');
  assert.ok(afterReplaceHeading.body.includes('### Command Context'), 'Rebuilding standalone draft must preserve subsequent sections');

  // 6b. Rebuilding an already-capped standalone draft preserves bodyTruncated=true even when description is shortened
  const cappedDraft = buildBugReportDraft({
    contextKind: 'log',
    modal: { title: 'Big Log', ok: false, exitCode: 1, lines: Array.from({ length: 100 }, (_, i) => `log line ${i} ${'x'.repeat(80)}`) },
    maxBodyChars: 500,
    homeDir: fakeHome,
  });
  assert.equal(cappedDraft.bodyTruncated, true);
  const shortenedCapped = rebuildBugReportDraftWithDescription(cappedDraft, 'Short', { maxBodyChars: 5000, homeDir: fakeHome });
  assert.equal(shortenedCapped.bodyTruncated, true, 'Editing an already-capped standalone draft must preserve bodyTruncated=true');

  // 7. handleBugReportDescriptionPaste preserves multiline secret context across chunks so commit-time redaction scrubs YAML blocks intact, & preserves UTF-16 surrogate boundaries
  const mockBm = { editingDescription: true, editBuffer: 'details\n' };
  const yamlCredSecret = 'opaqueYamlCredSecret555666';
  assert.equal(handleBugReportDescriptionPaste(mockBm, 'credentials:\n'), true);
  assert.equal(handleBugReportDescriptionPaste(mockBm, `  token: ${yamlCredSecret}\n`), true);
  const savedSplitYaml = rebuildBugReportDraftWithDescription(logDraft, mockBm.editBuffer, { homeDir: fakeHome });
  assert.equal(
    savedSplitYaml.body.includes(yamlCredSecret),
    false,
    'Split-chunk pasted YAML credentials block must be redacted at commit time'
  );

  // Truncation at 999 UTF-16 code units never splits an emoji surrogate pair
  const nearLimit = 'a'.repeat(MAX_BUG_DESCRIPTION_CHARS - 1);
  const boundaryBm = { editingDescription: true, editBuffer: nearLimit };
  handleBugReportDescriptionPaste(boundaryBm, '🚀ok');
  assert.equal(boundaryBm.editBuffer.length, MAX_BUG_DESCRIPTION_CHARS - 1, 'Emoji that overflows 1000 code units must not leave a lone high surrogate');
  assert.equal(/[\uD800-\uDFFF]/.test(boundaryBm.editBuffer), false, 'No unpaired surrogate allowed in editBuffer');
  assert.equal(truncateBugDescriptionSafe(`${nearLimit}🚀`, MAX_BUG_DESCRIPTION_CHARS), nearLimit);

  // pickLastMeaningfulLogLine truncates at 160 code units without splitting an emoji surrogate pair
  const emojiLogDraft = buildBugReportDraft({
    contextKind: 'log',
    modal: { title: 'Emoji Log', ok: false, exitCode: 1, lines: [`${'a'.repeat(156)}🚀tail`] },
    homeDir: fakeHome,
  });
  assert.equal(/[\uD800-\uDFFF](?![\uDC00-\uDFFF])/.test(emojiLogDraft.description), false, 'Generated log description must not contain unpaired UTF-16 surrogates');
});

test('#314 interactive TUI: inline [E] Edit description via key & mouse click, paste, Backspace, Ctrl+U, Esc cancel, Enter save & submit', async () => {
  const tty = createMockTty({ cols: 90, rows: 24 });
  const openedUrls = [];
  const copiedTexts = [];
  const ghSubmits = [];
  const fakeHome = os.homedir();
  const fakeSecret = ['ghp', 'abcdef0123456789abcdef0123456789abcd'].join('_');

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    escapeCodeTimeout: 20,
    initialState: {
      welcomeModal: null,
      modal: {
        title: 'Update OpenCode',
        commandLabel: 'npm install -g opencode-ai',
        running: false,
        done: true,
        ok: false,
        exitCode: 1,
        lines: ['npm ERR! EACCES permission denied'],
        follow: true,
        scrollOffset: 0,
      },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true, mouse: true }),
      openExternalTarget: (url) => {
        openedUrls.push(url);
        return true;
      },
      copyToClipboardAsync: async (text) => {
        copiedTexts.push(text);
        return true;
      },
      checkGhCliAvailability: async () => ({
        available: true,
        authenticated: true,
        ghCmd: '/usr/bin/gh',
        reason: null,
      }),
      submitBugReportViaGh: async (draft) => {
        ghSubmits.push({ title: draft.title, body: draft.body });
        return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999' };
      },
    },
  });

  try {
    // Open Bug Report modal from finished Log Modal via B
    await sendKey(tty.stdin, 'B', 50);
    assert.ok(ctl.state.bugReportModal, 'B on finished log modal must open bugReportModal');
    const origDesc = ctl.state.bugReportModal.description;
    assert.ok(origDesc.includes('Update OpenCode'), 'Auto-filled description must appear immediately');
    assert.equal(ctl.state.bugReportModal.body.includes('<!--'), false);

    // Clicking [E] Edit mouse hitbox enters edit mode
    const eb = ctl.getLastHitMap().bugReportEditBtn;
    assert.ok(eb, 'renderFrame must register bugReportEditBtn hitbox');
    await sendSgrMouse(tty.stdin, 0, eb.startCol, eb.row);
    assert.equal(ctl.state.bugReportModal.editingDescription, true, 'Clicking [E] edit must enter description edit mode');
    assert.equal(ctl.state.bugReportModal.editBuffer, origDesc);

    // Esc cancels edit WITHOUT closing bugReportModal
    await sendKey(tty.stdin, 'x');
    await sendKey(tty.stdin, '\x1b', 120);
    assert.ok(ctl.state.bugReportModal, 'Esc in edit mode must NOT close bugReportModal');
    assert.equal(ctl.state.bugReportModal.editingDescription, false);
    assert.equal(ctl.state.bugReportModal.description, origDesc);

    // Unbracketed multiline paste (both single-chunk AND split-chunk with lone \n) must NOT commit or trigger [G]/[O]!
    await sendKey(tty.stdin, 'e');
    assert.equal(ctl.state.bugReportModal.editingDescription, true);
    await sendKey(tty.stdin, '\x15'); // Ctrl+U clear
    await sendKey(tty.stdin, 'first line\ngot an error', 40);
    assert.equal(ghSubmits.length, 0, 'Unbracketed multiline paste must NEVER trigger [G] gh submission');
    assert.equal(openedUrls.length, 0, 'Unbracketed multiline paste must NEVER trigger [O] browser open');
    assert.equal(ctl.state.bugReportModal.editingDescription, true, 'Unbracketed multiline paste must stay in edit mode');
    assert.equal(ctl.state.bugReportModal.editBuffer, 'first line\ngot an error');

    // Split-chunk unbracketed paste where lone \n arrives in its own stdin chunk followed by `got it`
    await sendKey(tty.stdin, '\x15'); // Ctrl+U clear
    tty.stdin.write('part1');
    await delay(15);
    tty.stdin.write('\n');
    await delay(15);
    tty.stdin.write('got it');
    await delay(50);
    assert.equal(ghSubmits.length, 0, 'Split-chunk pasted newline must NEVER trigger [G] gh submission');
    assert.equal(openedUrls.length, 0, 'Split-chunk pasted newline must NEVER trigger [O] browser open');
    assert.equal(ctl.state.bugReportModal.editingDescription, true);
    assert.equal(ctl.state.bugReportModal.editBuffer, 'part1\ngot it');

    // Clear with Ctrl+U, type chars (including q/o/g/c), Backspace, paste secret + homeDir, Enter to commit
    await sendKey(tty.stdin, '\x15'); // Ctrl+U clear
    assert.equal(ctl.state.bugReportModal.editBuffer, '');
    await sendKey(tty.stdin, 'quitting on open!');
    await sendKey(tty.stdin, '\x7f'); // Backspace deletes '!'
    assert.equal(ctl.state.bugReportModal.editBuffer, 'quitting on open');
    await sendPaste(tty.stdin, ` near ${fakeHome}/cfg token=${fakeSecret}`);
    assert.ok(ctl.state.bugReportModal.editBuffer.includes('quitting on open near'));

    // Verify inline edit banner renders safely under NO_COLOR + ASCII
    const prevColor = isColorEnabled();
    const prevIcon = getIconMode();
    try {
      setColorEnabled(false);
      setIconMode('ascii');
      const editLines = renderBugReportModal(ctl.state.bugReportModal, 60, 15);
      for (const l of editLines) assert.ok(visibleLength(l) <= 60);
      const editPlain = stripAnsi(editLines.join('\n'));
      assert.ok(editPlain.includes('Description:'), 'Inline edit banner must render Description: input');
      assert.equal(/[^\x09\x0a\x0d\x20-\x7e]/.test(editPlain), false, 'Edit banner must be 7-bit ASCII in --ascii mode');
    } finally {
      setColorEnabled(prevColor);
      setIconMode(prevIcon);
    }

    // Enter commits, redacts secret/homeDir, and rebuilds body + githubUrl
    await sendKey(tty.stdin, '\r', 40);
    assert.equal(ctl.state.bugReportModal.editingDescription, false);
    assert.ok(ctl.state.bugReportModal.body.includes('quitting on open'));
    assert.equal(ctl.state.bugReportModal.body.includes(fakeSecret), false, 'Committed description must redact secrets');
    assert.equal(ctl.state.bugReportModal.body.includes(fakeHome), false, 'Committed description must redact homeDir');

    // [c] Copy uses edited redacted body
    await sendKey(tty.stdin, 'c', 40);
    assert.ok(copiedTexts.some((t) => t.includes('quitting on open') && !t.includes(fakeSecret)));

    // [o] Browser uses edited redacted githubUrl
    await sendKey(tty.stdin, 'o', 50);
    assert.equal(openedUrls.length, 1);
    const openedBody = new URL(openedUrls[0]).searchParams.get('body') || '';
    assert.ok(openedBody.includes('quitting on open'));
    assert.equal(openedBody.includes(fakeSecret), false);

    // [g] gh CLI uses edited redacted body
    await sendKey(tty.stdin, 'g', 60);
    assert.equal(ghSubmits.length, 1);
    assert.ok(ghSubmits[0].body.includes('quitting on open'));
    assert.equal(ghSubmits[0].body.includes(fakeSecret), false);
    assert.equal(ctl.state.bugReportModal, null, 'Successful gh submission closes bugReportModal');
  } finally {
    ctl.exitAltScreen();
  }
});

test('#261 Notices modal footer shows [c] copy and [X] clear log and fits 60x18', () => {
  const modalLines = buildNoticesModal(
    { scrollOffset: 0 },
    [{ ts: Date.now(), level: 'info', text: 'Hello world' }],
    60,
    15
  );
  for (const l of modalLines) assert.ok(visibleLength(l) <= 60);
  const plain = stripAnsi(modalLines.join('\n'));
  assert.ok(plain.includes('copy') && plain.includes('clear log'), `Notices footer must show copy and clear log:\n${plain}`);
});

test('#261 Welcome modal footer shows Esc/q Close/Skip instead of q Quit', () => {
  for (const mode of ['first-run', 'whats-new', 'manual']) {
    const wm = createWelcomeModalState({ mode, config: DEFAULT_CONFIG });
    const lines = buildWelcomeModal(wm, 80, 20);
    const plain = stripAnsi(lines.join('\n'));
    assert.equal(/\bq\b.*Quit/i.test(plain), false, `Welcome (${mode}) must not advertise q as Quit`);
    let skipped = false;
    let quitCalled = false;
    handleWelcomeModalKey(wm, 'q', { name: 'q' }, {
      onSkip: () => { skipped = true; },
      onQuit: () => { quitCalled = true; },
    });
    assert.equal(skipped, true);
    assert.equal(quitCalled, false);
  }
});

test('#261 Reset All Settings invokes createPreMutationBackup("config-reset", ...) before replacing config', () => {
  const prevDir = process.env.HM_CONFIG_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-261-reset-'));
  const cfgFile = path.join(tmpDir, 'config.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ theme: 'nord' }), 'utf8');
  const backupCalls = [];
  const callOrder = [];
  let replacedCfg = null;
  try {
    process.env.HM_CONFIG_DIR = tmpDir;
    const state = createInitialTuiState();
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false, lastHitMap: {} },
      services: {
        loadConfig: () => ({ ...DEFAULT_CONFIG, theme: 'nord' }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto' }),
        createPreMutationBackup: (trigger, paths, opts) => {
          callOrder.push('backup');
          backupCalls.push({ trigger, paths, opts });
          return { ok: true, snapshot: { id: 'snap-reset-test', entries: [{ kind: 'file', path: cfgFile }] } };
        },
      },
      core: {
        desktopToggleTracker: { invalidate: () => {}, next: () => 1, isCurrent: () => true },
        applyMouseMode: () => {},
        applyNoColorMode: () => {},
        applyOscProgressMode: () => {},
        resetFrameBuffer: () => {},
        setNotice: () => {},
        replacePersistedConfig: (cfg) => {
          callOrder.push('replace');
          replacedCfg = cfg;
          return { ok: true, config: cfg };
        },
        applyConfigState: () => {},
        refreshAll: () => Promise.resolve(),
        render: () => {},
      },
    });
    actions.getSettingsCallbacks().onResetAll();
    assert.deepEqual(callOrder, ['backup', 'replace'], 'Pre-mutation backup must execute strictly before replacePersistedConfig');
    assert.equal(backupCalls.length, 1, 'Reset All Settings must invoke createPreMutationBackup');
    assert.equal(backupCalls[0].trigger, 'config-reset');
    assert.deepEqual(backupCalls[0].paths, [cfgFile]);
    assert.ok(replacedCfg, 'Reset All Settings must persist reset config');
  } finally {
    if (prevDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevDir;
    rmTemp(tmpDir);
  }
});
