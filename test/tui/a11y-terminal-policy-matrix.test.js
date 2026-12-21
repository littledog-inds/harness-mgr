import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  formatOscProgress,
  isColorEnabled,
  getIconMode,
  getTheme,
  setColorEnabled,
  setIconMode,
  setTheme,
  stripAnsi,
  visibleLength,
} from '../../src/ansi.js';
import { DEFAULT_CONFIG, resolveEffectiveUi } from '../../src/config.js';
import { killSurvivingProcessGroup, terminateChildProcess } from '../../src/subprocess.js';
import { COMMAND_SPECS } from '../../src/cli/command-specs.js';
import { renderFrame, runTui } from '../../src/tui.js';
import { ALL_TABS, MODAL_PRECEDENCE, createInitialTuiState, getTopActiveModal } from '../../src/tui/state.js';
import { buildAboutInfo } from '../../src/tui/about.js';
import { createAdvisorModalState } from '../../src/tui/advisor.js';
import { createBackupModalState } from '../../src/tui/backup.js';
import { createCompareModalState } from '../../src/tui/compare-modal.js';
import { createCommandPaletteState } from '../../src/tui/palette.js';
import { createSettingsModalState } from '../../src/tui/settings.js';
import { createWelcomeModalState } from '../../src/tui/welcome.js';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

const ANSI_ANY_RE = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\)|[@-Z\\-_])/;
const ANSI_SGR_RE = /\x1b\[([0-9;]*)m/g;
const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/;
const BRAILLE_SPINNER_RE = /[\u2800-\u28FF]/;
const NON_ASCII_RE = /[^\x09\x0a\x0d\x20-\x7e]/;
const OSC_PROGRESS_INDETERMINATE_RE = /\x1b\]9;4;3\x07/;
const C0_BAD_RE = /[\x00-\x08\x0b\x0c\x0e-\x1a\x1c-\x1f\x7f]/;

/** True when any SGR sequence sets a foreground or background color (30-39, 40-49, 90-97, 100-107). */
function findAnsiColorSgr(text) {
  ANSI_SGR_RE.lastIndex = 0;
  let match;
  while ((match = ANSI_SGR_RE.exec(text)) !== null) {
    const params = match[1].split(';').filter(Boolean).map(Number);
    for (let i = 0; i < params.length; i++) {
      const p = params[i];
      if ((p >= 30 && p <= 39) || (p >= 40 && p <= 49) || (p >= 90 && p <= 97) || (p >= 100 && p <= 107)) {
        return match[0];
      }
    }
  }
  return null;
}

const FIXED_TS = Date.UTC(2026, 0, 1, 12, 0, 0);

function buildBaseTuiState({ reducedMotion = false, spinIdx = 0 } = {}) {
  const config = { ...DEFAULT_CONFIG, viewMode: 'full', reducedMotion };
  const effectiveUi = resolveEffectiveUi(config, {});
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
      duplicates: [],
      updateAction: { cmd: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code'], label: 'npm install -g @anthropic-ai/claude-code' },
    },
    {
      id: 'codex',
      name: 'OpenAI Codex CLI',
      vendor: 'OpenAI',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '0.100.0',
      latestVersion: '0.100.0',
      updateStatus: 'up-to-date',
      source: 'npm',
      activePath: '/usr/local/bin/codex',
      duplicates: [],
    },
  ];
  const discoverCatalog = [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      discoverKind: 'cli',
      subCategory: 'cli-agents',
      installed: true,
      description: 'AI coding CLI agent.',
    },
    {
      id: 'gemini-cli',
      name: 'Gemini CLI',
      vendor: 'Google',
      discoverKind: 'cli',
      subCategory: 'cli-agents',
      installed: false,
      description: 'Gemini terminal coding agent.',
      defaultInstall: { cmd: 'npm', args: ['install', '-g', '@google/gemini-cli'], label: 'npm install -g @google/gemini-cli' },
    },
  ];
  const doctorReport = {
    summary: { errors: 1, warnings: 1, info: 1, total: 3, fixable: 1 },
    items: [
      {
        key: 'doc-1',
        kind: 'path-hygiene',
        severity: 'warn',
        title: 'Duplicate PATH entry',
        message: 'A PATH entry appears twice.',
        fixable: true,
        fixTier: 'safe-auto',
      },
      {
        key: 'doc-2',
        kind: 'skill-override',
        severity: 'warn',
        title: 'Skill copy drifted',
        message: 'Skill copy differs from canonical copy.',
        fixable: true,
        fixTier: 'confirm-with-diff',
      },
    ],
  };
  const ecosystem = {
    configs: [{ id: 'claude', harness: 'Claude Code', path: '~/.claude.json', exists: true, hasAuth: true }],
    mcpServers: [{ id: 'mcp-1', name: 'github', harness: 'Claude Code', transport: 'stdio', command: 'npx', status: 'configured' }],
    mcpGroups: [],
    skills: [{ id: 'skill-1', name: 'audit-skill', description: 'Audits configs.', scopes: ['Universal (~/.agents)'], paths: ['~/.agents/skills/audit-skill/SKILL.md'] }],
    lsps: [{ id: 'ts-lsp', name: 'typescript-language-server', installed: true, inPath: true }],
    rules: [{ id: 'rule-1', fileName: 'CLAUDE.md', path: '~/CLAUDE.md', harness: 'Claude Code', scope: 'workspace', exists: true, bytes: 120 }],
    hooks: [],
    statuslines: [],
  };

  return createInitialTuiState({
    config,
    effectiveUi,
    harnesses,
    discoverCatalog,
    doctorReport,
    ecosystem,
    loading: true,
    refreshing: true,
    spinIdx,
    appVersion: '2.15.0',
    noticeHistory: [{ ts: FIXED_TS, level: 'info', text: 'Refreshed local inventory' }],
    runningProcesses: {
      scannedAt: FIXED_TS,
      totalRamBytes: 128 * 1024 * 1024,
      groups: [{ harnessId: 'claude', name: 'Claude Code', count: 1, totalRamBytes: 128 * 1024 * 1024, pids: [1234] }],
    },
  });
}

/**
 * Build a valid state patch for EVERY modal in `MODAL_PRECEDENCE`.
 * Asserts 1-to-1 coverage with `MODAL_PRECEDENCE` so new modals cannot silently escape the matrix.
 */
function buildModalPatches(baseState) {
  const patches = {
    help: { showHelp: true },
    about: {
      aboutModal: {
        scroll: 0,
        animTick: 2,
        focusedLink: null,
        checking: false,
        info: buildAboutInfo({ appVersion: '2.15.0' }),
      },
    },
    theme: {
      themeModal: {
        selected: 0,
        originalThemeId: getTheme()?.id || 'default',
      },
    },
    settings: {
      settingsModal: createSettingsModalState(baseState.config, baseState.harnesses),
    },
    advisor: {
      advisorModal: createAdvisorModalState({
        recommendations: [
          {
            id: 'reduced-motion',
            title: 'Enable reduced motion',
            summary: 'Use static progress indicators.',
            configKey: 'reducedMotion',
            recommendedValue: true,
            currentValue: false,
            category: 'accessibility',
          },
        ],
      }),
    },
    welcome: {
      welcomeModal: createWelcomeModalState({
        mode: 'welcome',
        config: baseState.config,
      }),
    },
    palette: {
      paletteModal: createCommandPaletteState(),
    },
    processes: {
      psModal: true,
    },
    notices: {
      noticesModal: { selectedIndex: 0, scroll: 0, persisted: [] },
    },
    actionMenu: {
      actionMenu: {
        title: 'Claude Code Actions',
        subtitle: 'v2.1.0',
        selected: 0,
        items: [
          { id: 'update', label: 'Update', hint: 'npm install -g @anthropic-ai/claude-code' },
          { id: 'inspect', label: 'Inspect details', hint: 'Show paths & versions' },
        ],
      },
    },
    diff: {
      diffModal: {
        title: 'Diff Preview',
        subtitle: 'CLAUDE.md',
        scroll: 0,
        lines: ['--- a/CLAUDE.md', '+++ b/CLAUDE.md', '@@ -1 +1 @@', '-old line', '+new line'],
      },
    },
    bugReport: {
      bugReportModal: {
        view: 'draft',
        contextKind: 'general',
        title: 'Sample bug report',
        description: 'Diagnostic summary for accessibility matrix.',
        diagnosticsEnabled: true,
        scope: 'focused',
        scroll: 0,
        previewLines: ['## Environment', '- OS: test', '- Node: v20'],
      },
    },
    text: {
      textModal: {
        title: 'Release Notes',
        subtitle: 'v2.15.0',
        scroll: 0,
        lines: ['Added accessibility matrix coverage.', 'Improved terminal policy checks.'],
      },
    },
    picker: {
      picker: {
        title: 'Choose Installation to Keep',
        itemName: 'Claude Code',
        selected: 0,
        copies: [
          { path: '/usr/local/bin/claude', version: '2.1.0', source: 'npm', active: true },
          { path: '/opt/claude/bin/claude', version: '2.0.0', source: 'binary', active: false },
        ],
      },
    },
    confirm: {
      confirm: {
        title: 'Confirm Action',
        lines: ['Apply safe cleanup to local config?'],
        scroll: 0,
      },
    },
    backup: {
      backupModal: createBackupModalState({
        snapshots: [
          {
            id: '20260101T000000Z-a1b2c3d4',
            createdAt: '2026-01-01T00:00:00.000Z',
            trigger: 'manual',
            note: 'Baseline snapshot',
            entryCount: 3,
            totalSizeBytes: 1024,
          },
        ],
      }),
    },
    compare: {
      compareModal: createCompareModalState({
        view: 'list',
        targetLabel: 'remote-dev (linux/x64)',
        report: {
          items: [
            { id: 'claude-code', label: 'Claude Code', category: 'harnesses', status: 'drifted', localSummary: '2.1.0', remoteSummary: '2.0.5' },
            { id: 'mcp-github', label: 'GitHub MCP', category: 'mcps', status: 'in-sync', localSummary: 'present', remoteSummary: 'present' },
          ],
          summary: { drifted: 1, remoteOnly: 0, localOnly: 0, inSync: 1 },
        },
      }),
    },
    modal: {
      modal: {
        title: 'Running Update',
        command: 'npm install -g @anthropic-ai/claude-code',
        running: true,
        done: false,
        exitCode: null,
        scroll: 0,
        follow: true,
        lines: ['Checking registry...', 'Downloading package...'],
      },
    },
    skillDrift: {
      skillDriftModal: {
        selected: 0,
        scroll: 0,
        item: {
          title: 'audit-skill',
          skill: {
            name: 'audit-skill',
            copyHashes: [
              { path: '~/.agents/skills/audit-skill/SKILL.md', scope: 'Universal', version: '2.0.0' },
              { path: '~/.claude/skills/audit-skill/SKILL.md', scope: 'Claude', version: '1.0.0' },
            ],
          },
        },
        plan: {
          status: 'planned',
          canonical: { path: '~/.agents/skills/audit-skill', version: '2.0.0' },
          targets: [{ path: '~/.claude/skills/audit-skill', version: '1.0.0', olderVersion: true }],
        },
      },
    },
    pathShadow: {
      pathShadowModal: {
        selected: 0,
        scroll: 0,
        found: {
          active: { execPath: '/usr/local/bin/hm', version: '2.14.0', installType: 'npm', stale: true },
          shadowed: [{ execPath: '~/.local/bin/hm', version: '2.15.0', installType: 'release', stale: false }],
        },
      },
    },
    detailPopup: {
      detailPopup: { scroll: 0 },
    },
  };

  const canonicalIds = MODAL_PRECEDENCE.map(([, id]) => id);
  assert.deepEqual(
    Object.keys(patches).sort(),
    [...canonicalIds].sort(),
    'Accessibility matrix must cover every modal in MODAL_PRECEDENCE'
  );
  return patches;
}

function assertFrameInvariants(frame, { cols, rows, noColor, ascii, reducedMotion, label }) {
  assert.equal(typeof frame, 'string', `${label}: frame must be a string`);
  assert.ok(frame.length > 0, `${label}: frame must be non-empty`);
  const plain = stripAnsi(frame);
  assert.equal(C0_BAD_RE.test(plain), false, `${label}: frame contains stray C0 control characters`);

  const lines = frame.split('\n');
  assert.ok(lines.length <= rows, `${label}: row count ${lines.length} exceeds viewport height ${rows}`);

  if (noColor) {
    const colorSeq = findAnsiColorSgr(frame);
    assert.equal(
      colorSeq,
      null,
      `${label}: NO_COLOR TUI frame leaked ANSI color SGR sequence: ${JSON.stringify(colorSeq)}`
    );
    assert.equal(
      ANSI_OSC_RE.test(frame),
      false,
      `${label}: NO_COLOR TUI frame leaked OSC escape sequence`
    );
  }
  if (ascii) {
    const plain = stripAnsi(frame);
    const bad = plain.match(NON_ASCII_RE);
    assert.equal(
      bad,
      null,
      `${label}: icons=ascii frame leaked non-ASCII glyph ${JSON.stringify(bad?.[0])} (U+${bad?.[0]?.codePointAt(0)?.toString(16)})`
    );
  }
  if (reducedMotion) {
    assert.equal(
      BRAILLE_SPINNER_RE.test(stripAnsi(frame)),
      false,
      `${label}: reducedMotion frame must not contain braille spinner glyphs`
    );
  }

  for (let i = 0; i < lines.length; i++) {
    const w = visibleLength(lines[i]);
    assert.ok(
      w <= cols,
      `${label}: line ${i + 1} visible width ${w} exceeds viewport width ${cols}`
    );
  }
}

test('#656: TUI accessibility & viewport matrix covers every tab and every modal under NO_COLOR, icons=ascii, reducedMotion, and 40x12 / 60x18 / 240x60 viewports', (t) => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  const prevTheme = getTheme()?.id || 'default';
  t.after(() => {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
    setTheme(prevTheme);
  });

  // Full tab/modal layout matrix runs at the smallest supported full-render viewport (60x18) AND
  // ultra-wide (240x60), plus the 40x12 small-terminal fallback screen is checked across all policies.
  const viewports = [
    { cols: 60, rows: 18 },
    { cols: 240, rows: 60 },
  ];
  const policies = [
    { name: 'NO_COLOR', noColor: true, ascii: false, reducedMotion: false },
    { name: 'icons=ascii', noColor: false, ascii: true, reducedMotion: false },
    { name: 'reducedMotion', noColor: false, ascii: false, reducedMotion: true },
    { name: 'NO_COLOR+ascii+reducedMotion', noColor: true, ascii: true, reducedMotion: true },
  ];

  // 0) Sub-minimum 40x12 viewport fallback across all accessibility policies
  for (const policy of policies) {
    setColorEnabled(!policy.noColor);
    setIconMode(policy.ascii ? 'ascii' : 'unicode');
    const tinyState = buildBaseTuiState({ reducedMotion: policy.reducedMotion, spinIdx: 0 });
    const tinyFrame = renderFrame(tinyState, 40, 12);
    assertFrameInvariants(tinyFrame, {
      cols: 40,
      rows: 12,
      ...policy,
      label: `small-fallback [${policy.name} 40x12]`,
    });
    assert.match(stripAnsi(tinyFrame), /too small|60/i, `40x12 must render the small-terminal fallback`);
  }

  // 1) Every canonical TUI tab across all policies and extreme full-render viewports (60x18 & 240x60)
  assert.equal(ALL_TABS.length, 5);
  for (const policy of policies) {
    setColorEnabled(!policy.noColor);
    setIconMode(policy.ascii ? 'ascii' : 'unicode');

    for (const vp of viewports) {
      for (let tabIdx = 0; tabIdx < ALL_TABS.length; tabIdx++) {
        const tabId = ALL_TABS[tabIdx].id;
        const state0 = buildBaseTuiState({ reducedMotion: policy.reducedMotion, spinIdx: 0 });
        if (tabId === 'fleet') state0.tempRevealedTab = tabId;
        state0.tab = tabIdx;
        const frame0 = renderFrame(state0, vp.cols, vp.rows);
        assert.doesNotMatch(stripAnsi(frame0), /Terminal too small/i, `tab:${tabId} at ${vp.cols}x${vp.rows} must render full tab, not fallback`);
        assertFrameInvariants(frame0, {
          ...vp,
          ...policy,
          label: `tab:${tabId} [${policy.name} ${vp.cols}x${vp.rows}]`,
        });

        // Under reducedMotion, advancing spinIdx must produce a completely static frame (zero spinner drift).
        if (policy.reducedMotion) {
          const state3 = buildBaseTuiState({ reducedMotion: true, spinIdx: 3 });
          if (tabId === 'fleet') state3.tempRevealedTab = tabId;
          state3.tab = tabIdx;
          const frame3 = renderFrame(state3, vp.cols, vp.rows);
          assert.equal(frame3, frame0, `tab:${tabId} [${policy.name} ${vp.cols}x${vp.rows}] must stay static across spin ticks`);
        }
      }
    }
  }

  // 2) Every canonical TUI modal in MODAL_PRECEDENCE across all policies and extreme viewports (60x18 & 240x60)
  const sampleBase = buildBaseTuiState({ reducedMotion: false, spinIdx: 0 });
  const modalNames = Object.keys(buildModalPatches(sampleBase));
  for (const policy of policies) {
    setColorEnabled(!policy.noColor);
    setIconMode(policy.ascii ? 'ascii' : 'unicode');

    for (const vp of viewports) {
      for (const modalId of modalNames) {
        const state = buildBaseTuiState({ reducedMotion: policy.reducedMotion, spinIdx: 1 });
        const patch = buildModalPatches(state)[modalId];
        Object.assign(state, patch);
        assert.equal(
          getTopActiveModal(state),
          modalId,
          `fixture for modal "${modalId}" must resolve as topmost modal`
        );
        const frame = renderFrame(state, vp.cols, vp.rows);
        assert.doesNotMatch(stripAnsi(frame), /Terminal too small/i, `modal:${modalId} at ${vp.cols}x${vp.rows} must render modal, not fallback`);
        assertFrameInvariants(frame, {
          ...vp,
          ...policy,
          label: `modal:${modalId} [${policy.name} ${vp.cols}x${vp.rows}]`,
        });

        if (policy.reducedMotion) {
          const stateNext = buildBaseTuiState({ reducedMotion: true, spinIdx: 4 });
          Object.assign(stateNext, buildModalPatches(stateNext)[modalId]);
          if (stateNext.aboutModal) stateNext.aboutModal.animTick = 7;
          const frameNext = renderFrame(stateNext, vp.cols, vp.rows);
          assert.equal(
            frameNext,
            frame,
            `modal:${modalId} [${policy.name} ${vp.cols}x${vp.rows}] must remain animation-free under reducedMotion`
          );
        }
      }
    }
  }

  // 3) OSC 9;4 indeterminate progress is suppressed under reducedMotion
  assert.equal(formatOscProgress('indeterminate', 0, { reducedMotion: true }), '');
});

test('#656: TERM=dumb disables TUI entry with zero ANSI on stdout and stderr', async () => {
  let stdoutBuf = '';
  let stderrBuf = '';
  const fakeOut = {
    isTTY: true,
    columns: 80,
    rows: 24,
    write(chunk) {
      stdoutBuf += String(chunk);
      return true;
    },
  };
  const fakeErr = {
    isTTY: true,
    write(chunk) {
      stderrBuf += String(chunk);
      return true;
    },
  };
  const rawCalls = [];
  const fakeIn = {
    isTTY: true,
    setRawMode(v) {
      rawCalls.push(v);
    },
  };
  const res = await runTui({
    env: { ...process.env, TERM: 'dumb', FORCE_COLOR: '1' },
    stdout: fakeOut,
    stderr: fakeErr,
    stdin: fakeIn,
  });
  assert.equal(res, null);
  assert.equal(stdoutBuf, '');
  assert.deepEqual(rawCalls, []);
  assert.match(stderrBuf, /TERM=dumb/i);
  assert.equal(ANSI_ANY_RE.test(stderrBuf), false);
});

function spawnHm(args, env, cwd = REPO_ROOT) {
  return new Promise((resolve) => {
    const proc = spawn(process.execPath, [HM_BIN, ...args], {
      cwd,
      env,
      detached: process.platform !== 'win32',
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const childPgid = process.platform !== 'win32' && Number.isInteger(proc.pid) && proc.pid > 0 ? proc.pid : null;
    if (childPgid !== null) {
      proc.once('exit', () => {
        killSurvivingProcessGroup(childPgid);
      });
    }
    let stdout = '';
    let stderr = '';
    proc.stdout.setEncoding('utf8');
    proc.stderr.setEncoding('utf8');
    proc.stdout.on('data', (c) => { stdout += c; });
    proc.stderr.on('data', (c) => { stderr += c; });
    let timedOut = false;
    const timer = setTimeout(() => {
      if (proc.exitCode !== null || proc.signalCode !== null) return;
      timedOut = true;
      terminateChildProcess(proc, { graceMs: 200 });
    }, 15_000);
    proc.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, timedOut });
    });
  });
}

async function runPool(items, concurrency, worker) {
  const results = Array.from({ length: items.length });
  let next = 0;
  async function loop() {
    while (next < items.length) {
      const idx = next++;
      results[idx] = await worker(items[idx]);
    }
  }
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, loop));
  return results;
}

test('#656: CLI accessibility & terminal-policy matrix covers every CLI subcommand under NO_COLOR, TERM=dumb, icons=ascii, reducedMotion, and extreme viewports', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-a11y-cli-656-')));
  t.after(() => rmTemp(root));

  const homeDir = path.join(root, 'home');
  const configDir = path.join(homeDir, '.config', 'harness-mgr');
  const backupDir = path.join(root, 'backups');
  const workspace = path.join(root, 'workspace');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  fs.mkdirSync(workspace, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ reducedMotion: true, icons: 'ascii', detectDesktopApps: false }, null, 2),
    'utf8'
  );

  // Offline mode still probes installed tools. Keep the live CLI on the bundled
  // catalog so concurrent profiles don't scan the runner's PATH or desktop apps.
  const baseEnv = {
    PATH: path.dirname(process.execPath),
    HM_DISABLE_HOST_DISCOVERY: '1',
    ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
    ...(process.env.WINDIR ? { WINDIR: process.env.WINDIR } : {}),
    ...(process.env.COMSPEC ? { COMSPEC: process.env.COMSPEC } : {}),
    HOME: homeDir,
    USERPROFILE: homeDir,
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    HM_CONFIG_DIR: configDir,
    HM_BACKUP_DIR: backupDir,
    HM_NO_UPDATE_CHECK: '1',
    HM_OFFLINE: '1',
    CI: '1',
  };

  // Every subcommand in COMMAND_SPECS gets tested across the accessibility policy matrix.
  // Read-only fast subcommands ALSO run live invocations under the policies!
  const subcommandNames = COMMAND_SPECS.map((s) => s.name);
  assert.ok(subcommandNames.length >= 25, 'COMMAND_SPECS must enumerate all CLI subcommands');

  const cases = [];

  // 1) Every single CLI subcommand `--help` under combined NO_COLOR + TERM=dumb + icons=ascii + reducedMotion + extreme widths
  for (const cmd of subcommandNames) {
    cases.push({
      label: `hm ${cmd} --help [NO_COLOR+ascii 40x12]`,
      args: [cmd, '--help', '--ascii', '--no-input'],
      env: { ...baseEnv, NO_COLOR: '1', FORCE_COLOR: '1', HM_ICONS: 'ascii', COLUMNS: '40', LINES: '12' },
      expectNoAnsi: true,
      expectAscii: true,
    });
    cases.push({
      label: `hm ${cmd} --help [TERM=dumb+reducedMotion 240x60]`,
      args: [cmd, '--help', '--ascii', '--no-input'],
      env: { ...baseEnv, TERM: 'dumb', FORCE_COLOR: '1', HM_ICONS: 'ascii', COLUMNS: '240', LINES: '60' },
      expectNoAnsi: true,
      expectAscii: true,
    });
  }

  // 2) Safe read-only live invocations across core CLI subcommands under NO_COLOR, TERM=dumb, icons=ascii, reducedMotion, 40x12 & 240x60
  const liveCommands = [
    ['version'],
    ['help'],
    ['status', '--offline', '--no-input'],
    ['doctor', '--project', '--cwd', workspace, '--no-input'],
    ['discover', '--offline', '--no-input'],
    ['config', '--no-input'],
    ['backup', 'list', '--no-input'],
    ['skills', '--no-input'],
    ['mcp', '--no-input'],
    ['rules', '--no-input'],
    ['hooks', '--no-input'],
    ['lsps', '--no-input'],
    ['ecosystem', '--no-input'],
    ['log', '--no-input'],
    ['errors', '--no-input'],
    ['registry', 'status', '--no-input'],
    ['completion', 'bash'],
  ];

  const liveProfiles = [
    {
      tag: 'NO_COLOR 40x12',
      cols: 40,
      extraArgs: ['--ascii'],
      env: { ...baseEnv, NO_COLOR: '1', FORCE_COLOR: '1', HM_ICONS: 'ascii', COLUMNS: '40', LINES: '12' },
      expectNoAnsi: true,
      expectAscii: true,
    },
    {
      tag: 'TERM=dumb 240x60',
      cols: 240,
      extraArgs: ['--ascii'],
      env: { ...baseEnv, TERM: 'dumb', FORCE_COLOR: '1', HM_ICONS: 'ascii', COLUMNS: '240', LINES: '60' },
      expectNoAnsi: true,
      expectAscii: true,
    },
  ];

  // Width-aware commands whose layout adapts to COLUMNS (excluding verbatim output like completion scripts).
  const widthAwareCmds = new Set(['status', 'doctor']);

  for (const cmdArgs of liveCommands) {
    for (const prof of liveProfiles) {
      cases.push({
        label: `hm ${cmdArgs.join(' ')} [${prof.tag}]`,
        args: [...cmdArgs, ...prof.extraArgs],
        env: prof.env,
        expectNoAnsi: prof.expectNoAnsi,
        expectAscii: prof.expectAscii,
        maxCols: widthAwareCmds.has(cmdArgs[0]) ? prof.cols : null,
      });
    }
  }

  // Also test bare `hm` under TERM=dumb (falls back to plain status with zero ANSI and respects COLUMNS=40).
  cases.push({
    label: 'hm (bare) [TERM=dumb 40x12]',
    args: ['--offline', '--ascii', '--no-input'],
    env: { ...baseEnv, TERM: 'dumb', FORCE_COLOR: '1', HM_ICONS: 'ascii', COLUMNS: '40', LINES: '12' },
    expectNoAnsi: true,
    expectAscii: true,
    maxCols: 40,
  });

  const results = await runPool(cases, 6, async (c) => ({ c, res: await spawnHm(c.args, c.env, workspace) }));

  for (const { c, res } of results) {
    assert.equal(res.timedOut, false, `${c.label}: timed out after 15 seconds`);
    assert.equal(res.signal, null, `${c.label}: killed by signal ${res.signal}`);
    assert.equal(
      res.code,
      0,
      `${c.label}: expected exit 0, got ${res.code}\nstderr: ${res.stderr.slice(0, 400)}`
    );
    if (c.args[0] === 'discover' && !c.args.includes('--help')) {
      assert.match(res.stdout, /^\s*(?:CLI|TUI)\s+\S+/m, `${c.label}: missing catalog rows`);
    }
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.equal(OSC_PROGRESS_INDETERMINATE_RE.test(combined), false, `${c.label}: emitted OSC 9;4;3 under reducedMotion`);
    assert.equal(BRAILLE_SPINNER_RE.test(combined), false, `${c.label}: emitted braille spinner under reducedMotion`);
    if (c.expectNoAnsi) {
      assert.equal(
        ANSI_ANY_RE.test(res.stdout),
        false,
        `${c.label}: stdout leaked ANSI escape: ${JSON.stringify(res.stdout.match(ANSI_ANY_RE)?.[0])}`
      );
      assert.equal(
        ANSI_ANY_RE.test(res.stderr),
        false,
        `${c.label}: stderr leaked ANSI escape: ${JSON.stringify(res.stderr.match(ANSI_ANY_RE)?.[0])}`
      );
    }
    if (c.expectAscii) {
      // Exclude verbatim host path literals (e.g. non-ASCII tmpdir/workspace paths) before checking UI glyphs.
      const pathLiterals = [...new Set([workspace, homeDir, configDir, backupDir, root, os.tmpdir(), REPO_ROOT])]
        .flatMap((p) => (p ? [p, p.replace(/\\/g, '/')] : []))
        .sort((a, b) => b.length - a.length);
      const scrubHostPaths = (text) => {
        let cleaned = stripAnsi(text);
        for (const lit of pathLiterals) cleaned = cleaned.replaceAll(lit, '<PATH>');
        return cleaned;
      };
      const badOut = scrubHostPaths(res.stdout).match(NON_ASCII_RE);
      assert.equal(
        badOut,
        null,
        `${c.label}: stdout leaked non-ASCII glyph ${JSON.stringify(badOut?.[0])} (U+${badOut?.[0]?.codePointAt(0)?.toString(16)})`
      );
      const badErr = scrubHostPaths(res.stderr).match(NON_ASCII_RE);
      assert.equal(
        badErr,
        null,
        `${c.label}: stderr leaked non-ASCII glyph ${JSON.stringify(badErr?.[0])} (U+${badErr?.[0]?.codePointAt(0)?.toString(16)})`
      );
    }
    if (c.maxCols) {
      const outLines = stripAnsi(res.stdout).split(/\r?\n/);
      for (let idx = 0; idx < outLines.length; idx++) {
        const w = visibleLength(outLines[idx]);
        assert.ok(
          w <= c.maxCols,
          `${c.label}: line ${idx + 1} visible width ${w} exceeds COLUMNS=${c.maxCols}: ${JSON.stringify(outLines[idx])}`
        );
      }
    }
  }
});
