import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  setColorEnabled,
  isColorEnabled,
  setIconMode,
  getIconMode,
  getTheme,
  stripAnsi,
  visibleLength,
  truncateVisible,
  renderThemeSwatches,
  compositeCenteredOverlay,
  renderBox,
  theme,
} from '../src/ansi.js';
import { computeLineDiff, renderSideBySideDiff } from '../src/diff.js';
import { DEFAULT_CONFIG } from '../src/config.js';
import * as modalsMod from '../src/tui/modals.js';
import { buildSkillDriftModal } from '../src/tui/skill-drift.js';
import {
  buildActionMenuModal,
  buildDedupePickerModal,
  buildConfirmModal,
  buildThemeModal,
  buildProcessesModal,
  buildNoticesModal,
  renderTextModal,
  renderDiffModal,
  renderLogModal,
  renderBugReportModal,
  buildDetailPopupFooter,
} from '../src/tui/modals.js';
import { buildHelpOverlay, renderFrame } from '../src/tui/render.js';
import { buildFooter } from '../src/tui/render-panels.js';
import { buildCommandPaletteItems, buildCommandPaletteModal } from '../src/tui/palette.js';
import { renderBackupModal, createBackupModalState } from '../src/tui/backup.js';
import {
  SETTINGS_CATEGORIES,
  createSettingsModalState,
  getSettingsRows,
  buildSettingsModal,
  handleSettingsModalKey,
} from '../src/tui/settings.js';
import { buildWelcomeModal, createWelcomeModalState } from '../src/tui/welcome.js';
import { createInitialTuiState, runTui } from '../src/tui.js';
import { rmTemp } from './helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const HM_BIN = path.join(__dirname, '..', 'bin', 'hm.js');

// In-process TUI actions (Reset All Settings) take safety backups: keep them out of the real config.
const sandboxConfigDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-262-config-'));
process.env.HM_CONFIG_DIR = sandboxConfigDir;
delete process.env.HM_BACKUP_DIR;
test.after(() => fs.rmSync(sandboxConfigDir, { recursive: true, force: true }));

function createMockTty({ cols = 100, rows = 28 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  stdout.write = (chunk) => {
    stdout.chunks.push(String(chunk));
    return true;
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));
  stdout.clearOutput = () => {
    stdout.chunks.length = 0;
  };
  return { stdin, stdout };
}

function flush(ms = 20) {
  return new Promise((r) => setTimeout(r, ms));
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

async function sendKey(stdin, data, waitMs = 20) {
  stdin.write(data);
  await flush(waitMs);
}

async function sendKeyAndWait(stdin, data, predicate, timeoutMs = 1500) {
  stdin.write(data);
  await waitFor(predicate, timeoutMs);
}

async function sendSgrMouse(stdin, btn, col, row, waitMs = 20) {
  stdin.write(`\x1b[<${btn};${col};${row}M`);
  await flush(waitMs);
}

async function sendSgrMouseAndWait(stdin, btn, col, row, predicate, timeoutMs = 1500) {
  stdin.write(`\x1b[<${btn};${col};${row}M`);
  await waitFor(predicate, timeoutMs);
}

function makeRichState(overrides = {}) {
  return createInitialTuiState({
    loading: false,
    appVersion: '2.9.1',
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        category: 'CLI Agent',
        installed: true,
        inPath: true,
        installedVersion: '2.1.0',
        latestVersion: '2.2.0',
        updateStatus: 'outdated',
        source: 'npm',
        activePath: '/usr/local/bin/claude',
        description: 'Agentic CLI harness with long description text for popup scrolling checks.',
        updateAction: { label: 'npm i -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code@latest'] },
      },
    ],
    ecosystem: {
      mcpServers: [],
      mcpGroups: [],
      skills: [],
      lsps: [],
      configs: [
        { id: 'claude', name: 'Claude Code', configured: true, hasConfig: true, hasAuth: true, files: ['~/.claude.json'] },
      ],
      rules: [],
      hooks: [],
    },
    doctorDiagnostics: {
      items: [
        {
          id: 'doc-1',
          kind: 'arch',
          severity: 'warn',
          title: 'Arch warning',
          detail: 'Sample diagnostic detail',
        },
      ],
      summary: { errors: 0, warnings: 1, info: 0, total: 1 },
    },
    ...overrides,
  });
}

test('#262 single modal footers: suppresses outer footer across modals, unifies detailPopup footers, removes buildHelpModal, adds help divider+footer & subtitle scroll pos', () => {
  const prevIcon = getIconMode();
  const prevColor = isColorEnabled();
  try {
    setIconMode('unicode');
    setColorEnabled(true);

    // Dead duplicate buildHelpModal must be removed
    assert.equal('buildHelpModal' in modalsMod, false, 'Dead duplicate buildHelpModal must be removed from src/tui/modals.js');

    // buildHelpOverlay includes bottom divider + internal footer
    const helpLines = buildHelpOverlay(80, makeRichState(), 20);
    const helpPlainLines = helpLines.map((l) => stripAnsi(l));
    assert.ok(helpPlainLines[helpPlainLines.length - 3].includes('─'), 'buildHelpOverlay must have a bottom divider above footer');
    assert.ok(helpPlainLines[helpPlainLines.length - 2].includes('close'), 'buildHelpOverlay must render an internal footer');

    const diffRes = computeLineDiff('a\nb\n', 'a\nc\n');
    const modalStates = [
      ['help', { showHelp: true }],
      ['theme', { themeModal: { themes: [{ id: 'copper', name: 'Copper', mode: 'dark', description: 'Warm' }], selected: 0, originalThemeId: 'copper' } }],
      ['settings', { settingsModal: createSettingsModalState(DEFAULT_CONFIG, []) }],
      ['welcome', { welcomeModal: createWelcomeModalState({ mode: 'first-run', config: DEFAULT_CONFIG, whatsNew: { version: '2.9.1', items: [{ category: 'Added', text: 'Item' }] } }) }],
      ['palette', { paletteModal: { query: '', selected: 0, scrollStart: 0 } }],
      ['processes', { psModal: true }],
      ['notices', { noticesModal: { scrollOffset: 0 }, noticeHistory: [{ ts: Date.now(), level: 'info', text: 'Hello' }] }],
      ['actionMenu', { actionMenu: { title: 'Claude', actions: [{ label: 'Update', run: () => {} }], selected: 0 } }],
      ['diff', { diffModal: { title: 'SKILL.md', subtitle: 'user vs project', diffResult: diffRes, scrollOffset: 0 } }],
      ['bugReport', { bugReportModal: { title: 'Bug', body: 'Line 1', bugReportEnabled: true } }],
      ['text', { textModal: { title: 'Release Notes', subtitle: 'v2.9.1', lines: ['Line 1', 'Line 2'], scrollOffset: 0 } }],
      ['picker', { picker: { harness: { name: 'Claude' }, copies: [{ role: 'ACTIVE', source: 'npm', version: '1.0', path: '/a' }], selected: 0 } }],
      ['confirm', { confirm: { title: 'Confirm', lines: ['Proceed?'], destructive: false } }],
      ['backup', { backupModal: createBackupModalState() }],
      ['modal', { modal: { title: 'Running', running: false, done: true, ok: true, lines: ['ok'] } }],
      ['detailPopup', { detailPopup: { scroll: 0 } }],
    ];

    for (const [name, patch] of modalStates) {
      const st = makeRichState(patch);
      assert.equal(stripAnsi(buildFooter(st, 100)), '', `buildFooter must be empty while ${name} modal is open without notice`);
      for (const [W, H] of [[100, 28], [60, 18]]) {
        const frame = renderFrame(st, W, H, {});
        const rows = frame.split('\n');
        assert.equal(rows.length, H, `${name} at ${W}x${H} exact row count`);
        assert.equal(stripAnsi(rows[rows.length - 1]).trim(), '', `Outer footer row must be blank while ${name} is open at ${W}x${H}`);
        for (const r of rows) {
          assert.ok(visibleLength(r) <= W, `${name} at ${W}x${H} must not overflow width ${W}`);
        }
      }
      // Persistent notice must still surface on outer footer row
      const withNotice = makeRichState({ ...patch, notice: { level: 'ok', text: 'Copied redacted text' } });
      assert.ok(stripAnsi(buildFooter(withNotice, 100)).includes('Copied redacted text'), `${name} with notice must render notice`);
    }

    // Unified detailPopup footer across Installed, Doctor, and Ecosystem
    const expectedPopupFooter = stripAnsi(buildDetailPopupFooter(78));
    for (const tabPatch of [
      { tab: 0, config: { ...DEFAULT_CONFIG, viewMode: 'full' } },
      { tab: 2, config: { ...DEFAULT_CONFIG, viewMode: 'full' } },
      { tab: 3, config: { ...DEFAULT_CONFIG, viewMode: 'full' } },
    ]) {
      const st = makeRichState({ ...tabPatch, detailPopup: { scroll: 0 } });
      const plain = stripAnsi(renderFrame(st, 100, 26, {}));
      assert.ok(plain.includes(expectedPopupFooter.trim()), `detailPopup tab=${tabPatch.tab} must use unified footer`);
    }

    // renderTextModal & renderDiffModal show scroll position alongside subtitle in rightTitle
    const txtTop = stripAnsi(renderTextModal({ title: 'Notes', subtitle: 'v2.9.1', lines: Array.from({ length: 30 }, (_, i) => `Row ${i}`), scrollOffset: 4 }, 70, 12)[0]);
    assert.ok(txtTop.includes('v2.9.1') && txtTop.includes('5/30'), `renderTextModal rightTitle must include subtitle and scroll pos, got: ${txtTop}`);

    const diffTop = stripAnsi(renderDiffModal({ title: 'Diff', subtitle: 'copy A vs B', diffResult: diffRes, scrollOffset: 0 }, 80, 14)[0]);
    assert.ok(diffTop.includes('copy A vs B') && /1\/\d+/.test(diffTop), `renderDiffModal rightTitle must include subtitle and scroll pos, got: ${diffTop}`);
  } finally {
    setIconMode(prevIcon);
    setColorEnabled(prevColor);
  }
});

test('#262 --ascii mode: zero non-ASCII leaks across all modals, swatches, and truncateVisible', () => {
  const prevIcon = getIconMode();
  const prevColor = isColorEnabled();
  try {
    setIconMode('ascii');
    setColorEnabled(true);

    // truncateVisible uses '.' fallback in ASCII mode
    const trunc = stripAnsi(truncateVisible('abcdefghijklmno', 8));
    assert.equal(trunc, 'abcdefg.');
    assert.equal(/[^\x00-\x7f]/.test(trunc), false);

    // renderThemeSwatches uses '#' in ASCII mode
    const sw = stripAnsi(renderThemeSwatches(getTheme()));
    assert.equal(sw, '#####');
    assert.equal(/[^\x00-\x7f]/.test(sw), false);

    const diffRes = computeLineDiff('old1\nsame\n', 'new1\nsame\n');
    const st = makeRichState({
      selfUpdate: { updateAvailable: true, latestVersion: '2.9.2' },
      processInfo: {
        totalAiRamBytes: 512 * 1024 * 1024,
        wslVm: { running: false, ramBytes: 0 },
        activeProcesses: [
          { name: 'claude', pidCount: 2, ramBytes: 512 * 1024 * 1024 },
          { name: 'idle-agent', pidCount: 1, ramBytes: 0 },
        ],
      },
    });
    const paletteItems = buildCommandPaletteItems(st);

    const modalOutputs = [
      ['buildHelpOverlay', buildHelpOverlay(80, st, 22)],
      ['buildActionMenuModal', buildActionMenuModal({ title: 'Claude · CLI', subtitle: 'v1.0 · npm', actions: [{ label: 'Update', hint: 'latest', run: () => {} }], selected: 0 }, 80, 18)],
      ['buildDedupePickerModal', buildDedupePickerModal({ harness: { name: 'Claude' }, copies: [{ role: 'ACTIVE', source: 'npm', version: '', path: '/a' }], selected: 0 }, 80, 18)],
      ['buildConfirmModal', buildConfirmModal({ title: 'Remove', lines: ['Line 1'], overflowCount: 2, destructive: true }, 80, 18)],
      ['buildThemeModal', buildThemeModal({ themes: [{ id: 'copper', name: 'Copper', mode: 'dark', description: 'Warm — slate' }], selected: 0, originalThemeId: 'copper' }, 80, 18).lines],
      ['buildProcessesModal', buildProcessesModal(st, 80, 18)],
      ['buildNoticesModal', buildNoticesModal({ scrollOffset: 0 }, [{ ts: Date.now(), level: 'error', text: 'Something failed' }], 80, 16)],
      ['renderTextModal', renderTextModal({ title: 'Notes · v2', subtitle: 'v2.9.1', url: 'https://example.com', lines: ['Hello world'], scrollOffset: 0 }, 76, 14)],
      ['renderDiffModal(uni)', renderDiffModal({ title: 'Diff · SKILL', subtitle: 'A vs B', diffResult: diffRes, mode: 'unified', scrollOffset: 0 }, 80, 16)],
      ['renderDiffModal(sbs)', renderDiffModal({ title: 'Diff · SKILL', subtitle: 'A vs B', diffResult: diffRes, mode: 'side-by-side', scrollOffset: 0 }, 112, 16)],
      ['renderLogModal', renderLogModal({ title: 'Update', running: false, done: true, ok: true, allowRestart: true, lines: ['done'] }, 80, 16, 0)],
      ['renderBugReportModal', renderBugReportModal({ title: 'Bug', body: 'Details', bugReportEnabled: true, ghStatus: 'ready' }, 80, 18)],
      ['buildCommandPaletteModal', buildCommandPaletteModal({ query: '', selected: 0, scrollStart: 0 }, paletteItems, 80, 18).lines],
      ['renderBackupModal(snaps)', renderBackupModal(createBackupModalState({ snapshots: [{ id: 'snap-1', trigger: 'manual', createdAt: '', entryCount: 1, totalSizeBytes: 100, note: 'test' }] }), 80, 18).lines],
      ['renderBackupModal(files)', renderBackupModal({ ...createBackupModalState(), view: 'files', activeSnapshot: { id: 'snap-1', trigger: 'manual', createdAt: '', note: 'note', skipped: ['x'], entries: [{ path: '/a', sizeBytes: 10 }] } }, 80, 18).lines],
      ['renderBackupModal(diff)', renderBackupModal({ ...createBackupModalState(), view: 'diff', diffTitle: 'cfg', diffTargetPath: '/a', diffLines: ['-a', '+b'] }, 80, 18).lines],
      ['buildWelcomeModal', buildWelcomeModal(createWelcomeModalState({ mode: 'first-run', config: DEFAULT_CONFIG, whatsNew: { version: '2.9.1', items: [{ category: 'Added', text: 'Feature' }] } }), 80, 20)],
      ['buildSettingsModal', buildSettingsModal(createSettingsModalState(DEFAULT_CONFIG, []), 80, 20, 'Copper').lines],
      ['buildDetailPopupFooter', [buildDetailPopupFooter(76), buildDetailPopupFooter(54)]],
      [
        'buildSkillDriftModal',
        buildSkillDriftModal(
          {
            item: {
              kind: 'skill-override',
              pinnedOverride: { pinnedVersion: '1.0.0', canonicalVersion: '2.0.0' },
              // User names print verbatim under --ascii (#690, covered in tui-audit-690); this checks the chrome.
              skill: {
                name: 'demo',
                copyHashes: [
                  { path: '/home/user/.agents/skills/demo/SKILL.md', scope: 'Universal (~/.agents)', hash: 'a', version: '2.0.0', lockSource: 'org/demo' },
                  { path: '/home/user/.claude/skills/demo/SKILL.md', scope: 'Claude (~/.claude)', hash: 'b', isSymlink: true },
                ],
              },
            },
            selected: 0,
            scroll: 0,
          },
          80,
          18
        ).lines,
      ],
    ];

    for (const [label, lines] of modalOutputs) {
      const plain = stripAnsi(lines.join('\n'));
      const nonAscii = plain.match(/[^\x00-\x7f]/g);
      assert.equal(nonAscii, null, `${label} leaked non-ASCII chars in --ascii mode: ${JSON.stringify(nonAscii)}`);
    }
  } finally {
    setIconMode(prevIcon);
    setColorEnabled(prevColor);
  }
});

test('#262 NO_COLOR & visual contrast: 1-cell halo, dimmed 0 B in processes, preserved error/warn continuation style, and (-)/(+) side-by-side diff headers', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  try {
    setIconMode('unicode');

    // 1. NO_COLOR side-by-side diff adds (-) / (+) headers; color mode omits them
    const diff = computeLineDiff('alpha\nbeta\n', 'alpha\ngamma\n');
    setColorEnabled(false);
    const sbsNoColor = renderSideBySideDiff(diff, { width: 108, leftLabel: 'Local', rightLabel: 'Remote' });
    assert.ok(sbsNoColor[0].includes('(-) Local') && sbsNoColor[0].includes('(+) Remote'), `Expected (-)/(+) headers under NO_COLOR, got: ${sbsNoColor[0]}`);
    assert.equal(sbsNoColor.join('\n').includes('\x1b'), false, 'NO_COLOR side-by-side diff must emit zero ANSI escapes');

    // 2. NO_COLOR compositeCenteredOverlay carves clean 1-cell whitespace halo with zero ANSI escapes
    const W = 40;
    const H = 12;
    const bgLines = Array.from({ length: H }, (_, i) => `BG${String(i).padStart(2, '0')}` + 'X'.repeat(W - 4));
    const modalBox = renderBox({ title: 'Modal', width: 20, height: 6, content: [' Hi ', '', '', ''], focused: true });
    const comp = compositeCenteredOverlay(bgLines, modalBox, W, H, { withMeta: true });
    assert.equal(comp.topPad, 3);
    assert.equal(comp.leftPad, 10);
    for (const row of comp.lines) {
      assert.equal(row.includes('\x1b'), false, 'NO_COLOR compositeCenteredOverlay must emit zero ANSI escapes');
      assert.equal(visibleLength(row), W);
    }
    // 1-cell blank halo above modal (row topPad - 1 = 2), left (col leftPad - 1 = 9), right (col rightStart = 30), below (row topPad + modalH = 9)
    assert.equal(comp.lines[2].slice(9, 31), ' '.repeat(22), 'Top 1-cell halo must be cleared under NO_COLOR');
    assert.equal(comp.lines[9].slice(9, 31), ' '.repeat(22), 'Bottom 1-cell halo must be cleared under NO_COLOR');
    assert.equal(comp.lines[4][9], ' ', 'Left 1-cell halo must be space under NO_COLOR');
    assert.equal(comp.lines[4][30], ' ', 'Right 1-cell halo must be space under NO_COLOR');

    // 3. Color mode: side-by-side diff omits (-)/(+), buildProcessesModal dims 0 B, buildNoticesModal preserves error/warn style on wrapped lines, welcome preserves text style
    setColorEnabled(true);
    const sbsColor = stripAnsi(renderSideBySideDiff(diff, { width: 108, leftLabel: 'Local', rightLabel: 'Remote' })[0]);
    assert.ok(!sbsColor.includes('(-) ') && !sbsColor.includes('(+) '), 'Color side-by-side diff should not duplicate (-)/(+) prefixes');

    const zeroPs = buildProcessesModal({
      processInfo: {
        totalAiRamBytes: 0,
        wslVm: { running: false, ramBytes: 0 },
        activeProcesses: [{ name: 'idle-cli', pidCount: 1, ramBytes: 0 }],
      },
    }, 80, 18);
    const joinedZeroPs = zeroPs.join('\n');
    const mutedZero = theme.muted('0 B');
    assert.ok(joinedZeroPs.includes(mutedZero), 'buildProcessesModal must render 0 B with theme.muted');
    assert.ok(!joinedZeroPs.includes(theme.ok('0 B')), 'buildProcessesModal must not highlight 0 B with theme.ok');

    const longErr = 'Critical error message that is deliberately long enough to wrap onto a second continuation line inside the modal';
    const noticesLines = buildNoticesModal(
      { scrollOffset: 0 },
      [{ ts: Date.now(), level: 'error', text: longErr }],
      60,
      16
    );
    const contLine = noticesLines.find((l) => stripAnsi(l).includes('continuation') || stripAnsi(l).includes('second'));
    assert.ok(contLine, 'Expected wrapped error continuation line in notices modal');
    const sampleErrToken = theme.err('x');
    const errPrefixCode = sampleErrToken.slice(0, sampleErrToken.indexOf('x'));
    assert.ok(contLine.includes(errPrefixCode), 'Wrapped error continuation line must preserve error msgStyle');

    const wm = createWelcomeModalState({
      mode: 'whats-new',
      config: DEFAULT_CONFIG,
      whatsNew: {
        version: '2.9.1',
        items: [{ category: 'Added', text: 'A long release highlight line that wraps across multiple lines inside the welcome modal body' }],
      },
    });
    wm.tab = 1; // This Release wraps long items; Overview keeps one line each
    const welcomeLines = buildWelcomeModal(wm, 60, 18);
    const wCont = welcomeLines.find((l) => stripAnsi(l).includes('welcome modal') || stripAnsi(l).includes('multiple'));
    assert.ok(wCont, 'Expected wrapped welcome highlight continuation line');
    const sampleTextToken = theme.text('x');
    const textPrefixCode = sampleTextToken.slice(0, sampleTextToken.indexOf('x'));
    if (textPrefixCode) {
      assert.ok(wCont.includes(textPrefixCode), 'Welcome highlight continuation line must preserve theme.text');
    }
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }
});

test('#262 Preferences CLI parity: (CLI flag) badges, resolved active icon mode, PgUp/PgDn in search, and hm config bug-report CLI', () => {
  // 1. (CLI flag) badges when source omitted, plus resolved active icon mode when icons='auto'
  const smCli = createSettingsModalState(
    { ...DEFAULT_CONFIG, icons: 'auto', mouse: true },
    [],
    { sessionOverrides: { icons: 'ascii', mouse: false } }
  );
  const cliByKey = new Map(getSettingsRows(smCli, 'Copper').map((r) => [r.key, r]));
  assert.equal(cliByKey.get('icons').displayValue, 'ascii (CLI flag)');
  assert.equal(cliByKey.get('icons').isCliOverride, true);
  assert.equal(cliByKey.get('mouse').displayValue, 'OFF (CLI flag)');
  assert.equal(cliByKey.get('mouse').isCliOverride, true);

  const smAuto = createSettingsModalState(
    { ...DEFAULT_CONFIG, icons: 'auto' },
    [],
    { activeIconMode: 'unicode' }
  );
  const autoIconsRow = getSettingsRows(smAuto, 'Copper').find((r) => r.key === 'icons');
  assert.equal(autoIconsRow.displayValue, 'auto (unicode)');

  // 2. PgUp/PgDn inside settingsModal searchMode
  const smSearch = createSettingsModalState(DEFAULT_CONFIG, []);
  smSearch.searchMode = true;
  smSearch.searchQuery = 'e';
  handleSettingsModalKey(smSearch, '', { name: 'pagedown' }, {}, { totalW: 90, totalH: 20 });
  assert.ok(smSearch.selected > 0, 'PgDn in Preferences searchMode must advance selection');
  handleSettingsModalKey(smSearch, '', { name: 'pageup' }, {}, { totalW: 90, totalH: 20 });
  assert.equal(smSearch.selected, 0, 'PgUp in Preferences searchMode must page selection back to top');

  // 3. CLI `hm config bug-report <on|off>` and `hm config show`
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cfg-262-'));
  try {
    const env = { ...process.env, HM_CONFIG_DIR: tmpDir, NO_COLOR: '1' };
    const offRes = spawnSync(process.execPath, [HM_BIN, 'config', 'bug-report', 'off', '--json'], { encoding: 'utf8', env });
    assert.equal(offRes.status, 0, offRes.stderr);
    const offJson = JSON.parse(offRes.stdout);
    assert.equal(offJson.key, 'bugReportEnabled');
    assert.equal(offJson.value, false);

    const showOff = spawnSync(process.execPath, [HM_BIN, 'config', 'show'], { encoding: 'utf8', env });
    assert.equal(showOff.status, 0, showOff.stderr);
    assert.match(showOff.stdout, /bugReportEnabled:\s+off/);

    const onRes = spawnSync(process.execPath, [HM_BIN, 'config', 'bug-report', 'on', '--json'], { encoding: 'utf8', env });
    assert.equal(onRes.status, 0, onRes.stderr);
    assert.equal(JSON.parse(onRes.stdout).value, true);
  } finally {
    rmTemp(tmpDir);
  }
});

test('#262 interactive keybinding & mouse parity: PgUp/PgDn, strict lowercase c copy, backupModal diff copy & back keys, click-outside help/ps, settings narrow pills, confirm-reset clicks & left-pane wheel', async () => {
  const tty = createMockTty({ cols: 100, rows: 28 });
  const copied = [];
  let resetAllCalled = 0;

  const harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      latestVersion: '2.2.0',
      updateStatus: 'outdated',
      source: 'npm',
      activePath: '/usr/local/bin/claude',
    },
  ];
  const fakeSecret = ['sk', 'ant', 'api03', 'secretBackupDiffValue0123456789'].join('-');

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 10,
    env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color' },
    config: { ...DEFAULT_CONFIG, viewMode: 'full', mouse: true, reducedMotion: true },
    services: {
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', mouse: true, reducedMotion: true }),
      saveConfigSafe: (patch) => ({ ok: true, config: { ...DEFAULT_CONFIG, viewMode: 'full', mouse: true, reducedMotion: true, ...patch } }),
      replaceConfigSafe: (cfg) => {
        resetAllCalled++;
        return { ok: true, config: cfg };
      },
      scanHostHarnesses: async () => ({ harnesses, artifacts: [], cached: false }),
      scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
      scanRunningProcesses: async () => ({ totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 }, activeProcesses: [] }),
      scanDesktopApps: async () => ({ available: false, apps: [], installed: [] }),
      scanWslDistros: async () => ({ available: false, distros: [] }),
      scanEcosystem: async () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], rules: [], hooks: [] }),
      scanUtilities: async () => [],
      checkLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false }),
      copyToClipboardAsync: async (txt) => {
        copied.push(txt);
        return true;
      },
    },
  });

  try {
    await ctl.waitForBackgroundHydration?.();
    await flush(40);

    // 1. actionMenu PgUp / PgDn
    ctl.state.actionMenu = {
      title: 'Test Menu',
      actions: Array.from({ length: 12 }, (_, i) => ({ label: `Item ${i + 1}`, run: () => {} })),
      selected: 0,
    };
    ctl.render();
    await sendKeyAndWait(tty.stdin, '\x1b[6~', () => ctl.state.actionMenu?.selected === 6); // PgDn
    assert.equal(ctl.state.actionMenu.selected, 6);
    await sendKeyAndWait(tty.stdin, '\x1b[5~', () => ctl.state.actionMenu?.selected === 0); // PgUp
    assert.equal(ctl.state.actionMenu.selected, 0);
    ctl.state.actionMenu = null;

    // 2. backupModal: PgUp/PgDn in snapshots & files, c/C copy in diff (redacted), \x7f / \b / <- back navigation
    const snaps = Array.from({ length: 12 }, (_, i) => ({
      id: `snap-${i + 1}`,
      trigger: 'manual',
      createdAt: '2026-12-09T10:00:00Z',
      entryCount: 10,
      totalSizeBytes: 512,
    }));
    const entries = Array.from({ length: 12 }, (_, i) => ({ path: `/tmp/f${i + 1}.json`, sizeBytes: 100 }));
    ctl.state.backupModal = createBackupModalState({ snapshots: snaps });
    ctl.render();
    await sendKeyAndWait(tty.stdin, '\x1b[6~', () => ctl.state.backupModal?.selectedSnap === 6); // PgDn in snapshots
    assert.equal(ctl.state.backupModal.selectedSnap, 6);
    await sendKeyAndWait(tty.stdin, '\x1b[5~', () => ctl.state.backupModal?.selectedSnap === 0); // PgUp in snapshots
    assert.equal(ctl.state.backupModal.selectedSnap, 0);

    // Switch to files view, test PgDn/PgUp + Left arrow back
    ctl.state.backupModal.view = 'files';
    ctl.state.backupModal.activeSnapshot = { ...snaps[0], entries };
    ctl.render();
    await sendKeyAndWait(tty.stdin, '\x1b[6~', () => ctl.state.backupModal?.selectedFile === 6); // PgDn in files
    assert.equal(ctl.state.backupModal.selectedFile, 6);
    await sendKeyAndWait(tty.stdin, '\x1b[5~', () => ctl.state.backupModal?.selectedFile === 0); // PgUp in files
    assert.equal(ctl.state.backupModal.selectedFile, 0);

    // Switch to diff view, test strict lowercase c copy (redacts secrets, uppercase C ignored), then \x7f -> files, then \x1b[D (left arrow) -> snapshots
    ctl.state.backupModal.view = 'diff';
    ctl.state.backupModal.diffTitle = 'settings.json';
    ctl.state.backupModal.diffTargetPath = '/tmp/f1.json';
    ctl.state.backupModal.diffLines = [`-token=${fakeSecret}`, '+token=clean'];
    ctl.render();
    copied.length = 0;
    await sendKey(tty.stdin, 'C', 40);
    assert.equal(copied.length, 0, 'Uppercase C in backupModal diff must not trigger lowercase [c] copy');
    await sendKeyAndWait(tty.stdin, 'c', () => copied.length === 1);
    assert.equal(copied.length, 1, 'Lowercase c in backupModal diff must copy diff');
    assert.ok(!copied[0].includes(fakeSecret), 'Copied backup diff must redact secrets');
    await sendKeyAndWait(tty.stdin, '\x7f', () => ctl.state.backupModal?.view === 'files'); // DEL -> back to files
    assert.equal(ctl.state.backupModal.view, 'files');
    ctl.state.backupModal.view = 'diff';
    await sendKeyAndWait(tty.stdin, '\b', () => ctl.state.backupModal?.view === 'files'); // BS -> back to files
    assert.equal(ctl.state.backupModal.view, 'files');
    await sendKeyAndWait(tty.stdin, '\x1b[D', () => ctl.state.backupModal?.view === 'snapshots'); // Left arrow -> back to snapshots
    assert.equal(ctl.state.backupModal.view, 'snapshots');
    ctl.state.backupModal = null;

    // 3. Uniform strict lowercase c copy in textModal, diffModal, detailPopup, and logModal (#1022)
    ctl.state.textModal = { title: 'Notes', lines: ['Hello text modal'], scrollOffset: 0 };
    ctl.render();
    copied.length = 0;
    await sendKey(tty.stdin, 'C', 40);
    assert.equal(copied.length, 0, 'Uppercase C must not copy in textModal');
    await sendKeyAndWait(tty.stdin, 'c', () => copied.length === 1);
    assert.equal(copied.length, 1, 'Lowercase c must copy in textModal');
    ctl.state.textModal = null;

    ctl.state.diffModal = { title: 'Diff', leftLabel: 'L', rightLabel: 'R', diffResult: { ok: true, ...computeLineDiff('a\n', 'b\n') }, scrollOffset: 0 };
    ctl.render();
    copied.length = 0;
    await sendKey(tty.stdin, 'C', 40);
    assert.equal(copied.length, 0, 'Uppercase C must not copy in diffModal');
    await sendKeyAndWait(tty.stdin, 'c', () => copied.length === 1);
    assert.equal(copied.length, 1, 'Lowercase c must copy in diffModal');
    ctl.state.diffModal = null;

    ctl.state.modal = { title: 'Log', running: false, done: true, ok: true, lines: ['log output line'] };
    ctl.render();
    copied.length = 0;
    await sendKey(tty.stdin, 'C', 40);
    assert.equal(copied.length, 0, 'Uppercase C must not copy in logModal');
    await sendKeyAndWait(tty.stdin, 'c', () => copied.length === 1);
    assert.equal(copied.length, 1, 'Lowercase c must copy in logModal');
    ctl.state.modal = null;

    ctl.state.detailPopup = { scroll: 0 };
    ctl.render();
    copied.length = 0;
    await sendKey(tty.stdin, 'C', 40);
    assert.equal(copied.length, 0, 'Uppercase C must not copy in detailPopup');
    await sendKeyAndWait(tty.stdin, 'c', () => copied.length === 1);
    assert.equal(copied.length, 1, 'Lowercase c must copy in detailPopup');
    ctl.state.detailPopup = null;

    // 4. Click-outside bounds on showHelp & psModal
    ctl.state.showHelp = true;
    ctl.render();
    const hb = ctl.getLastHitMap().helpBounds;
    assert.ok(hb, 'helpBounds must be populated when showHelp is active');
    await sendSgrMouse(tty.stdin, 0, Math.floor((hb.startCol + hb.endCol) / 2), Math.floor((hb.startRow + hb.endRow) / 2), 40);
    assert.equal(ctl.state.showHelp, true, 'Clicking INSIDE help overlay must NOT close it');
    await sendSgrMouseAndWait(tty.stdin, 0, 1, 1, () => ctl.state.showHelp === false);
    assert.equal(ctl.state.showHelp, false, 'Clicking OUTSIDE help overlay must close it');

    ctl.state.psModal = true;
    ctl.render();
    const pb = ctl.getLastHitMap().psBounds;
    assert.ok(pb, 'psBounds must be populated when psModal is active');
    await sendSgrMouse(tty.stdin, 0, Math.floor((pb.startCol + pb.endCol) / 2), Math.floor((pb.startRow + pb.endRow) / 2), 40);
    assert.equal(ctl.state.psModal, true, 'Clicking INSIDE psModal must NOT close it');
    await sendSgrMouseAndWait(tty.stdin, 0, 1, 1, () => ctl.state.psModal === false);
    assert.equal(ctl.state.psModal, false, 'Clicking OUTSIDE psModal must close it');

    // 5. settingsModal: left-pane wheel scrolling in two-pane mode, confirm-reset button clicks, and narrow category pill clicks
    ctl.state.settingsModal = createSettingsModalState(DEFAULT_CONFIG, harnesses);
    ctl.state.settingsModal.focusPane = 'items';
    ctl.state.settingsModal.categoryIdx = 0;
    ctl.render();
    const lp = ctl.getLastHitMap().settingsLeftPaneBounds;
    assert.ok(lp, 'settingsLeftPaneBounds must be populated in two-pane mode');
    await sendSgrMouseAndWait(tty.stdin, 65, lp.startCol + 1, lp.startRow + 1, () => ctl.state.settingsModal?.categoryIdx === 1); // wheel down over left category pane
    assert.equal(ctl.state.settingsModal.categoryIdx, 1, 'Wheel down over left pane must advance category even when items pane is focused');
    await sendSgrMouseAndWait(tty.stdin, 64, lp.startCol + 1, lp.startRow + 1, () => ctl.state.settingsModal?.categoryIdx === 0); // wheel up over left category pane
    assert.equal(ctl.state.settingsModal.categoryIdx, 0, 'Wheel up over left pane must move category back');

    // confirm-reset clicks: Cancel button first, then Yes button
    ctl.state.settingsModal.mode = 'confirm-reset';
    ctl.render();
    const cb1 = ctl.getLastHitMap().settingsConfirmBtns;
    assert.ok(cb1, 'settingsConfirmBtns must be populated in confirm-reset mode');
    await sendSgrMouseAndWait(tty.stdin, 0, cb1.noStart + 1, cb1.row, () => ctl.state.settingsModal?.mode === 'main');
    assert.equal(ctl.state.settingsModal.mode, 'main', 'Clicking Cancel in confirm-reset must return to main');
    assert.equal(resetAllCalled, 0);

    ctl.state.settingsModal.mode = 'confirm-reset';
    ctl.render();
    const cb2 = ctl.getLastHitMap().settingsConfirmBtns;
    await sendSgrMouseAndWait(
      tty.stdin,
      0,
      cb2.yesStart + 1,
      cb2.row,
      () => ctl.state.settingsModal?.mode === 'main' && resetAllCalled === 1
    );
    assert.equal(ctl.state.settingsModal.mode, 'main', 'Clicking Reset in confirm-reset must return to main');
    assert.equal(resetAllCalled, 1, 'Clicking Reset button must invoke replaceConfigSafe');

    // Narrow-viewport (<76 cols) category pill clicks
    tty.stdout.columns = 64;
    tty.stdout.rows = 22;
    tty.stdout.emit('resize');
    const narrowReady = await waitFor(() => {
      ctl.render();
      const hm = ctl.getLastHitMap();
      return !hm.settingsLeftPaneBounds && (hm.settingsCategories || []).length === SETTINGS_CATEGORIES.length;
    });
    assert.equal(narrowReady, true, 'Narrow viewport resize must switch Preferences to pill layout');
    ctl.state.settingsModal.categoryIdx = 0;
    ctl.render();
    const narrowCats = ctl.getLastHitMap().settingsCategories;
    assert.equal(narrowCats.length, SETTINGS_CATEGORIES.length, 'Narrow Preferences must populate hitMap.settingsCategories for all pills');
    const lookPill = narrowCats[2];
    await sendSgrMouseAndWait(tty.stdin, 0, lookPill.startCol + 1, lookPill.rowStart, () => ctl.state.settingsModal?.categoryIdx === 2);
    assert.equal(ctl.state.settingsModal.categoryIdx, 2, 'Clicking narrow category pill must switch active category');
  } finally {
    await sendKey(tty.stdin, '\x03', 10);
    ctl?.cleanup?.();
  }
});
