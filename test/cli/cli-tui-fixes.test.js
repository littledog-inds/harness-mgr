import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import moduleMod from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache BEFORE importing app modules so tests never touch real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fixes-261-cli-tui-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
const ISOLATED_ROAMING = path.join(ISOLATED_HOME, 'AppData', 'Roaming');
fs.mkdirSync(ISOLATED_HOME, { recursive: true, mode: 0o700 });
if (process.platform !== 'win32') {
  try {
    fs.chmodSync(ISOLATED_HOME, 0o700);
  } catch {}
}
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });
fs.mkdirSync(ISOLATED_ROAMING, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  APPDATA: process.env.APPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.APPDATA = ISOLATED_ROAMING;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const [
  {
    runTui,
    createInitialTuiState,
    renderFrame,
    buildTerminalTabTitle,
    buildRedactedModalText,
    buildDetailPopupPlainText,
    getInstalledUnifiedList,
    summarizeManualRefreshNotice,
  },
  { DEFAULT_CONFIG },
  { stripAnsi, c },
  { scanEcosystem },
  { getEffectiveCatalog },
  { writeVersionCache },
] = await Promise.all([
  import('../../src/tui.js'),
  import('../../src/config.js'),
  import('../../src/ansi.js'),
  import('../../src/ecosystem.js'),
  import('../../src/catalog.js'),
  import('../../src/versions.js'),
]);

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code) => {
    exitCodes.push(code);
  };

  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 12) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await flush(waitMs);
}

function makeBaseServices(copiedTexts) {
  return {
    loadConfig: () => ({ ...DEFAULT_CONFIG, welcomeLastSeenVersion: '9.9.9', uiMode: 'full', viewMode: 'full' }),
    saveConfigSafe: (patch) => ({ ok: true, config: { ...DEFAULT_CONFIG, ...patch } }),
    copyToClipboardAsync: async (text) => {
      copiedTexts.push(text);
      return true;
    },
    addDirToUserPath: async () => ({ ok: true, code: 0 }),
    scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
    scanDesktopApps: async () => ({ installed: [], available: [] }),
    scanRunningProcesses: async () => ({ byHarness: {}, totalAiRamBytes: 0 }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], hooks: [] }),
    checkLatestVersions: async () => [],
    checkUtilityLatestVersions: async () => [],
    checkSelfUpdate: async () => ({ updateAvailable: false }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
  };
}

// ── #173a: Copy key copies full redacted text; troubleshooting template stays for Ask Agent ──

test('#173: buildRedactedModalText preserves >150 lines, strips ANSI, redacts secrets & standalone JWTs, and omits troubleshooting template', () => {
  const syntheticApiKey = ['sk', 'ant', 'testsecretvalue1234567890'].join('-');
  const syntheticJwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IlRlc3QifQ',
    'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
  ].join('.');
  const longPayloadJwt = [
    'eyJhbGciOiJSUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJ' + 'A'.repeat(620),
    'sig_' + 'B'.repeat(40),
  ].join('.');
  const shortPayloadJwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'e30',
    'sig_' + 'C'.repeat(32),
  ].join('.');
  const lines = Array.from({ length: 220 }, (_, i) => {
    const num = i + 1;
    if (num === 1) return c.cyan(`line-001 secret=${syntheticApiKey}`);
    if (num === 2) return `line-002 ${syntheticJwt}`;
    if (num === 3) return `line-003 ${longPayloadJwt}`;
    if (num === 4) return `line-004 ${shortPayloadJwt}`;
    if (num === 5) return `line-005 ${syntheticJwt}.json`;
    if (num === 6) return `line-006 session-${syntheticJwt}.json`;
    if (num === 120) return `line-120 path=${ISOLATED_HOME}/project/file.txt`;
    return `line-${String(num).padStart(3, '0')} ok`;
  });

  const text = buildRedactedModalText({ lines });
  const outLines = text.split('\n');
  assert.equal(outLines.length, 220, 'Must retain all 220 lines without 150-line truncation');
  assert.ok(outLines[0].includes('line-001'), 'First line must be preserved');
  assert.ok(outLines[219].includes('line-220'), 'Last line must be preserved');
  assert.ok(!text.includes(syntheticApiKey), 'Secrets must be redacted');
  assert.ok(!text.includes(syntheticJwt), 'Standalone JWTs must be redacted');
  assert.ok(!text.includes(longPayloadJwt), 'Long-payload (>512-char) standalone JWTs must be redacted');
  assert.ok(!text.includes(shortPayloadJwt), 'Short-payload (`e30`) standalone JWTs must be redacted');
  assert.equal(outLines[4], 'line-005 [REDACTED].json', 'JWT inside longer dotted string (`<JWT>.json`) must be redacted');
  assert.equal(outLines[5], 'line-006 session-[REDACTED].json', 'Hyphen-prefixed JWT (`session-<JWT>.json`) must be redacted');
  assert.ok(text.includes('[REDACTED]'), 'Redaction marker must be present');
  assert.ok(!text.includes('\x1b['), 'ANSI escape sequences must be stripped');
  assert.ok(!text.includes('Help troubleshoot this Harness Manager'), 'Must not include troubleshooting template');
  assert.equal(buildRedactedModalText({ lines: [] }), '');
});

test('#173: pressing c in textModal and live log modal copies full redacted text while a keeps 150-line Ask Agent template', async () => {
  const tty = createMockTty();
  const copiedTexts = [];
  const syntheticGhToken = ['ghp', '1234567890abcdef1234567890'].join('_');
  const syntheticBearer = ['supersecret', 'bearertoken12345'].join('');
  const longTextLines = Array.from({ length: 210 }, (_, i) =>
    i === 0
      ? c.yellow(`text-line-001 token=${syntheticGhToken}`)
      : `text-line-${String(i + 1).padStart(3, '0')}`
  );
  const longLogLines = Array.from({ length: 205 }, (_, i) =>
    i === 0
      ? c.red(`log-line-001 Authorization: Bearer ${syntheticBearer}`)
      : `log-line-${String(i + 1).padStart(3, '0')}`
  );

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { HM_NO_WELCOME: '1' },
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    services: makeBaseServices(copiedTexts),
    initialState: {
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          vendor: 'Anthropic',
          installed: true,
          inPath: true,
          installedVersion: '2.0.0',
          latestVersion: '2.0.0',
          updateStatus: 'up-to-date',
          health: 'ok',
          activePath: path.join(ISOLATED_HOME, 'bin', 'claude'),
        },
      ],
      textModal: {
        title: 'Release Notes',
        subtitle: 'v2.6.1',
        url: null,
        scrollOffset: 0,
        lines: longTextLines,
      },
    },
  });

  try {
    // 1. textModal: press `c` -> copies all 210 redacted lines, no troubleshooting template
    await sendKey(tty.stdin, 'c');
    assert.ok(await waitFor(() => copiedTexts.length === 1), 'c in textModal must copy to clipboard');
    const textCopied = copiedTexts[0];
    assert.equal(textCopied.split('\n').length, 210, 'textModal c must copy all 210 lines');
    assert.ok(textCopied.includes('text-line-001'), 'textModal c must include first line');
    assert.ok(textCopied.includes('text-line-210'), 'textModal c must include last line');
    assert.ok(!textCopied.includes(syntheticGhToken), 'textModal c must redact secrets');
    assert.ok(!textCopied.includes('Help troubleshoot this Harness Manager'), 'textModal c must not use Ask Agent template');

    // 2. textModal: press `a` -> Ask Agent handoff copies 150-line troubleshooting template
    await sendKey(tty.stdin, 'a');
    assert.ok(await waitFor(() => copiedTexts.length === 2), 'a in textModal must copy troubleshooting bundle');
    const textAgentBundle = copiedTexts[1];
    assert.ok(textAgentBundle.includes('Help troubleshoot this Harness Manager'), 'a in textModal must use troubleshooting template');
    assert.ok(textAgentBundle.includes('last 150 of 210 lines'), 'a in textModal must keep 150-line template cap');
    assert.ok(
      await waitFor(() => Boolean(ctl.state.actionMenu || ctl.state.toast?.text?.includes('paste into your AI agent'))),
      'a in textModal should complete troubleshooting handoff'
    );
    ctl.state.actionMenu = null;
    ctl.state.textModal = null;

    // 3. live/done log modal: press `c` -> copies all 205 redacted lines, no troubleshooting template
    ctl.state.modal = {
      title: 'Updating Claude Code',
      commandLabel: 'npm i -g @anthropic-ai/claude-code@latest',
      lines: longLogLines,
      running: false,
      done: true,
      ok: false,
      cancelled: false,
      exitCode: 1,
      follow: true,
      scrollOffset: 0,
    };
    ctl.render();

    await sendKey(tty.stdin, 'c');
    assert.ok(await waitFor(() => copiedTexts.length === 3), 'c in log modal must copy to clipboard');
    const logCopied = copiedTexts[2];
    assert.equal(logCopied.split('\n').length, 205, 'log modal c must copy all 205 lines');
    assert.ok(logCopied.includes('log-line-001'), 'log modal c must include first line');
    assert.ok(logCopied.includes('log-line-205'), 'log modal c must include last line');
    assert.ok(!logCopied.includes(syntheticBearer), 'log modal c must redact bearer tokens');
    assert.ok(!logCopied.includes('Help troubleshoot this Harness Manager'), 'log modal c must not use Ask Agent template');

    // 4. log modal: press `a` -> Ask Agent handoff keeps 150-line troubleshooting template
    await sendKey(tty.stdin, 'a');
    assert.ok(await waitFor(() => copiedTexts.length === 4), 'a in log modal must copy troubleshooting bundle');
    const logAgentBundle = copiedTexts[3];
    assert.ok(logAgentBundle.includes('Help troubleshoot this Harness Manager'), 'a in log modal must use troubleshooting template');
    assert.ok(logAgentBundle.includes('last 150 of 205 lines'), 'a in log modal must keep 150-line template cap');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#173: pressing c in Item Details popup copies full unclipped redacted details (including below-the-fold lines)', async () => {
  const tty = createMockTty({ cols: 100, rows: 18 });
  const copiedTexts = [];
  const syntheticToken = ['sk', 'ant', 'detailpopupsecret987654321'].join('-');
  const binPath = path.join(ISOLATED_HOME, '.opencode', 'bin', 'opencode');

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { HM_NO_WELCOME: '1' },
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    services: makeBaseServices(copiedTexts),
    initialState: {
      tab: 0,
      harnesses: [
        {
          id: 'opencode',
          name: 'OpenCode',
          vendor: 'SST',
          category: 'CLI Agent',
          installed: true,
          inPath: true,
          installedVersion: '2.4.3',
          latestVersion: '2.5.0',
          updateStatus: 'outdated',
          health: 'ok',
          source: 'curl script',
          activePath: binPath,
          arch: 'x64',
          hostArch: 'x64',
          archLabel: 'x64',
          archStatus: 'native',
          archMismatch: false,
          sizeBytes: 42 * 1024 * 1024,
          dataBytes: 8 * 1024 * 1024,
          updateAction: { label: 'opencode upgrade', cmd: 'opencode', args: ['upgrade'] },
          healthNote: `Token check failed with key=${syntheticToken}`,
          healthDetail: 'Below-the-fold diagnostic log entry',
          duplicates: [
            { source: 'npm global', reason: 'shadowed binary', sizeBytes: 12 * 1024 * 1024 },
          ],
        },
      ],
      utilities: [],
      ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], hooks: [] },
    },
  });

  try {
    // Open Detail Popup on small 18-row terminal so bottom lines scroll below the fold
    await sendKey(tty.stdin, ' ');
    assert.ok(ctl.state.detailPopup, 'Space must open detail popup');
    const hitMap = ctl.getLastHitMap();
    assert.ok((hitMap.detailPopupMaxScroll || 0) > 0, 'Small terminal must require scrolling in detail popup');

    // Press `c` inside Detail Popup -> must copy full details (not just activePath)
    await sendKey(tty.stdin, 'c');
    assert.ok(await waitFor(() => copiedTexts.length === 1), 'c in detailPopup must copy to clipboard');
    const copied = copiedTexts[0];
    assert.notEqual(copied.trim(), binPath, 'Must copy full item details, not just the primary path');
    assert.ok(copied.includes('OpenCode'), 'Copied details must include item title');
    assert.ok(copied.includes('2.4.3'), 'Copied details must include version line');
    assert.ok(copied.includes('opencode upgrade'), 'Copied details must include Update line');
    assert.ok(copied.includes('Below-the-fold diagnostic log entry'), 'Copied details must include scrolled/below-the-fold lines');
    assert.ok(copied.includes('duplicate install(s)'), 'Copied details must include duplicates section at bottom');
    assert.ok(!copied.includes(syntheticToken), 'Copied details must redact secrets');
    assert.ok(copied.includes('[REDACTED]'), 'Copied details must include redaction marker');
    assert.ok(!copied.includes('\x1b['), 'Copied details must strip ANSI codes');
    assert.ok(!copied.includes('Esc/Space close'), 'Copied details must exclude popup shortcut footer');
    assert.ok(!copied.includes('╭') && !copied.includes('╰'), 'Copied details must exclude box borders');
    assert.ok(
      await waitFor(() => Boolean(ctl.state.toast?.text?.includes('Copied item details'))),
      `Toast should confirm copied item details: ${ctl.state.toast?.text}`
    );

    // Verify Doctor and Ecosystem detail popup branches also produce full plain text
    const fullCfg = { ...DEFAULT_CONFIG, uiMode: 'full', viewMode: 'full' };
    const doctorText = buildDetailPopupPlainText(
      createInitialTuiState({
        tab: 2,
        config: fullCfg,
        doctorDiagnostics: {
          summary: { errors: 1, warnings: 0, infos: 0, total: 1 },
          items: [
            {
              id: 'doc-1',
              kind: 'path',
              severity: 'warn',
              title: 'Tool off PATH',
              subtitle: 'Not found in PATH',
              detail: 'Install directory /opt/custom/bin is missing from PATH',
              path: '/opt/custom/bin/tool',
            },
          ],
        },
      })
    );
    assert.ok(doctorText.includes('Tool off PATH'), 'Doctor detail popup copy must include title');
    assert.ok(doctorText.includes('/opt/custom/bin'), 'Doctor detail popup copy must include detail text');
    assert.ok(!doctorText.includes('Esc Close'), 'Doctor detail popup copy must exclude popup footer');

    const ecoText = buildDetailPopupPlainText(
      createInitialTuiState({
        tab: 3,
        config: fullCfg,
        tabFilter: { installed: 'all', discover: 'all', doctor: 'all', ecosystem: 'lsp' },
        ecosystem: {
          configs: [],
          mcpServers: [],
          mcpGroups: [],
          skills: [],
          hooks: [],
          lsps: [
            {
              id: 'rust-analyzer',
              name: 'rust-analyzer',
              language: 'Rust',
              inPath: false,
              broken: false,
              workspaceRelative: false,
              path: '/opt/rust/bin/rust-analyzer',
            },
          ],
        },
      })
    );
    assert.ok(ecoText.includes('rust-analyzer'), 'Ecosystem detail popup copy must include LSP name');
    assert.ok(ecoText.includes('/opt/rust/bin/rust-analyzer'), 'Ecosystem detail popup copy must include LSP path');
    assert.ok(!ecoText.includes('Esc Close'), 'Ecosystem detail popup copy must exclude popup footer');

    // Verify pre-wrap secret redaction (flag+value across column 238), extended-length >4200-char paths,
    // and shared nested object references (skill copyHashes) are never clipped or left unsanitized
    const extendedPath =
      '/opt/tools/' + 'segment-'.repeat(550) + 'final-executable-name';
    assert.ok(extendedPath.length > 4200, 'Test path must exceed 4096 columns');
    const wrapSecretVal = ['s3cr3t', 'WrapBoundaryValue99'].join('');
    const detailJwt = [
      'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
      'eyJzdWIiOiIxMjM0NTY3ODkwIiwibmFtZSI6IkRldGFpbCJ9',
      'SflKxwRJSMeKKF2QT4fwpMeJf36POk6yJV_adQssw5c',
    ].join('.');
    const wrappedDesc = `${'x'.repeat(230)} --password ${wrapSecretVal} ${detailJwt} trailing`;
    const unclippedText = buildDetailPopupPlainText(
      createInitialTuiState({
        tab: 0,
        config: fullCfg,
        harnesses: [
          {
            id: 'long-cli',
            name: 'LongPathCLI',
            vendor: 'Test',
            category: 'CLI Agent',
            installed: true,
            inPath: true,
            installedVersion: '1.0.0',
            latestVersion: '1.0.0',
            updateStatus: 'up-to-date',
            health: 'ok',
            source: 'custom',
            activePath: extendedPath,
            healthNote: wrappedDesc,
          },
        ],
      })
    );
    assert.ok(
      unclippedText.includes('final-executable-name'),
      'Extended-length >4200-char activePath must not be clipped in detail popup copy'
    );
    assert.ok(
      !unclippedText.includes(wrapSecretVal),
      'Flag+value secret across wrap boundary must be redacted before wrapping'
    );
    assert.ok(
      !unclippedText.includes(detailJwt),
      'Standalone JWT in item details must be redacted'
    );
    assert.ok(unclippedText.includes('[REDACTED]'), 'Redacted marker must replace wrapped flag secret');

    // Shared copyHashes array between installed skill row and row.skill must keep home-redacted full paths
    const sharedCopy1 = path.join(ISOLATED_HOME, '.agents', 'skills', 'deep-skill', 'SKILL.md');
    const sharedCopy2 = path.join(ISOLATED_HOME, '.claude', 'skills', 'deep-skill', 'SKILL.md');
    const sharedSkillText = buildDetailPopupPlainText(
      createInitialTuiState({
        tab: 0,
        config: fullCfg,
        tabFilter: { installed: 'skill', discover: 'all', doctor: 'all', ecosystem: 'all' },
        ecosystem: {
          configs: [],
          mcpServers: [],
          mcpGroups: [],
          lsps: [],
          hooks: [],
          skills: [
            {
              id: 'deep-skill',
              name: 'deep-skill',
              path: sharedCopy1,
              paths: [sharedCopy1, sharedCopy2],
              scopes: ['Universal', 'Claude'],
              copyHashes: [
                { path: sharedCopy1, scope: 'Universal', hash: 'aaa', version: '1.0.0' },
                { path: sharedCopy2, scope: 'Claude', hash: 'bbb', version: '1.1.0' },
              ],
            },
          ],
        },
      })
    );
    assert.ok(sharedSkillText.includes('SKILL.md'), 'Shared skill copyHashes must retain SKILL.md suffix');
    assert.ok(!sharedSkillText.includes(ISOLATED_HOME), 'Shared skill copyHashes must redact home directory');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#173: summarizeManualRefreshNotice includes failing harness names with +N more truncation', () => {
  const twoFailed = summarizeManualRefreshNotice({
    regRes: { ok: true, cached: true },
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        latestSource: { type: 'npm', pkg: '@anthropic-ai/claude-code' },
        latestCheckStatus: 'failed',
        latestCheckFailed: true,
      },
      {
        id: 'codex',
        name: 'Codex CLI',
        latestSource: { type: 'npm', pkg: '@openai/codex' },
        latestCheckStatus: 'cached',
        latestCheckFailed: true,
      },
    ],
  });
  assert.equal(twoFailed.level, 'warn');
  assert.ok(twoFailed.text.includes('Claude Code, Codex CLI'), `Must name failing harnesses: ${twoFailed.text}`);
  assert.ok(twoFailed.text.includes('(1 failed, 1 cached fallback)'), `Must preserve count details: ${twoFailed.text}`);

  const fiveFailed = summarizeManualRefreshNotice({
    regRes: { ok: true, cached: true },
    harnesses: ['Alpha', 'Beta', 'Gamma', 'Delta', 'Epsilon'].map((name) => ({
      id: name.toLowerCase(),
      name,
      latestSource: { type: 'npm', pkg: name.toLowerCase() },
      latestCheckStatus: 'failed',
      latestCheckFailed: true,
    })),
  });
  assert.ok(
    fiveFailed.text.includes('Alpha, Beta, Gamma +2 more (5 failed)'),
    `Must cap shown names at 3 with +N more: ${fiveFailed.text}`
  );
});

// ── #173b: Header update badge aligns with Updates filter (harnesses + utilities) ──

test('#173: header update badge and tab title count outdated utilities identically to Updates filter', () => {
  // Case 1: All harnesses up to date, 1 non-ignored utility outdated
  const utilOutdatedState = createInitialTuiState({
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        installed: true,
        inPath: true,
        ignored: false,
        installedVersion: '2.0.0',
        latestVersion: '2.0.0',
        updateStatus: 'up-to-date',
        health: 'ok',
      },
    ],
    utilities: [
      {
        id: 'ripgrep',
        name: 'ripgrep',
        installed: true,
        inPath: true,
        ignored: false,
        version: '14.0.0',
        latestVersion: '14.1.1',
        updateStatus: 'outdated',
      },
    ],
  });

  const frame1 = stripAnsi(renderFrame(utilOutdatedState, 120, 28, {}));
  const topLine1 = frame1.split('\n')[0];
  assert.ok(topLine1.includes('1 update'), `Header must show '1 update' when a utility is outdated: ${topLine1}`);
  assert.ok(!topLine1.includes('up to date'), `Header must not claim 'up to date' when a utility is outdated: ${topLine1}`);
  assert.ok(!topLine1.includes('healthy'), `Header must not claim 'healthy' when a utility is outdated: ${topLine1}`);
  assert.equal(buildTerminalTabTitle(utilOutdatedState), 'hm · 1 update');

  // Case 2: 1 outdated harness + 1 outdated utility + 1 ignored outdated harness + 1 ignored outdated utility => 2 updates
  const mixedState = createInitialTuiState({
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        installed: true,
        inPath: true,
        ignored: false,
        installedVersion: '1.0.0',
        latestVersion: '2.0.0',
        updateStatus: 'outdated',
        health: 'ok',
      },
      {
        id: 'codex',
        name: 'Codex',
        vendor: 'OpenAI',
        installed: true,
        inPath: true,
        ignored: true,
        installedVersion: '1.0.0',
        latestVersion: '2.0.0',
        updateStatus: 'outdated',
        health: 'ok',
      },
    ],
    utilities: [
      {
        id: 'ripgrep',
        name: 'ripgrep',
        installed: true,
        inPath: true,
        ignored: false,
        version: '14.0.0',
        latestVersion: '14.1.1',
        updateStatus: 'outdated',
      },
      {
        id: 'fd',
        name: 'fd',
        installed: true,
        inPath: true,
        ignored: true,
        version: '9.0.0',
        latestVersion: '10.0.0',
        updateStatus: 'outdated',
      },
    ],
  });

  const frame2 = stripAnsi(renderFrame(mixedState, 120, 28, {}));
  const topLine2 = frame2.split('\n')[0];
  assert.ok(topLine2.includes('2 updates'), `Header must count non-ignored outdated harnesses + utilities (2 updates): ${topLine2}`);
  assert.equal(buildTerminalTabTitle(mixedState), 'hm · 2 updates');

  // Case 3: Only ignored outdated utility => up to date
  const ignoredUtilOnly = createInitialTuiState({
    harnesses: [
      {
        id: 'claude',
        name: 'Claude Code',
        vendor: 'Anthropic',
        installed: true,
        inPath: true,
        ignored: false,
        installedVersion: '2.0.0',
        latestVersion: '2.0.0',
        updateStatus: 'up-to-date',
        health: 'ok',
      },
    ],
    utilities: [
      {
        id: 'fd',
        name: 'fd',
        installed: true,
        inPath: true,
        ignored: true,
        version: '9.0.0',
        latestVersion: '10.0.0',
        updateStatus: 'outdated',
      },
    ],
  });

  const topLine3 = stripAnsi(renderFrame(ignoredUtilOnly, 120, 28, {})).split('\n')[0];
  // #754: Simple View replaces the passive 'up to date' chip with one subtle healthy mark.
  assert.ok(topLine3.includes('healthy'), `Header must show 'healthy' when only outdated utility is ignored: ${topLine3}`);
  assert.ok(!topLine3.includes('update'), `Header must show no update chip when only outdated utility is ignored: ${topLine3}`);
});

// ── #173c: LSP off-PATH `p` key offers adding folder or gives accurate message ──

test('#173: getInstalledUnifiedList attaches addToPathAction for resolvable off-PATH LSPs and rejects non-resolvable/UNC paths', () => {
  const offPathBin = path.join(ISOLATED_HOME, 'tools', 'rust-analyzer', 'rust-analyzer');
  const unified = getInstalledUnifiedList({
    harnesses: [],
    utilities: [],
    ecosystem: {
      lsps: [
        {
          id: 'rust-analyzer',
          name: 'rust-analyzer',
          language: 'Rust',
          inPath: false,
          broken: false,
          workspaceRelative: false,
          path: offPathBin,
        },
        {
          id: 'unc-lsp',
          name: 'unc-lsp',
          language: 'Go',
          inPath: false,
          broken: false,
          workspaceRelative: false,
          path: '\\\\evil-host\\share\\bin\\gopls.exe',
        },
        {
          id: 'root-lsp',
          name: 'root-lsp',
          language: 'C',
          inPath: false,
          broken: false,
          workspaceRelative: false,
          path: process.platform === 'win32' ? 'D:\\server.exe' : '/server',
        },
        {
          id: 'dotdot-root-lsp',
          name: 'dotdot-root-lsp',
          language: 'C',
          inPath: false,
          broken: false,
          workspaceRelative: false,
          path: process.platform === 'win32' ? 'C:/bin/../server.exe' : '/usr/../server',
        },
        {
          id: 'dot-root-lsp',
          name: 'dot-root-lsp',
          language: 'C',
          inPath: false,
          broken: false,
          workspaceRelative: false,
          path: process.platform === 'win32' ? 'D:/./server.exe' : '/./server',
        },
        ...(process.platform !== 'win32'
          ? [
              {
                id: 'shared-tmp-lsp',
                name: 'shared-tmp-lsp',
                language: 'C',
                inPath: false,
                broken: false,
                workspaceRelative: false,
                path: '/tmp/server',
              },
            ]
          : []),
        {
          id: 'ws-lsp',
          name: 'ws-lsp',
          language: 'TS',
          inPath: false,
          broken: false,
          workspaceRelative: true,
          path: './node_modules/.bin/tsserver',
        },
      ],
    },
  });

  const ra = unified.find((x) => x.id === 'rust-analyzer');
  assert.equal(ra.inPath, false);
  assert.equal(ra.updateStatus, 'not-in-path');
  assert.equal(ra.addToPathAction?.dir, path.dirname(offPathBin));

  const unc = unified.find((x) => x.id === 'unc-lsp');
  assert.equal(unc.inPath, false);
  assert.equal(unc.addToPathAction, null, 'UNC paths must not offer addToPathAction');

  const rootLsp = unified.find((x) => x.id === 'root-lsp');
  assert.equal(rootLsp.inPath, false);
  assert.equal(rootLsp.addToPathAction, null, 'Drive/filesystem root paths must not offer addToPathAction');

  const dotdotRootLsp = unified.find((x) => x.id === 'dotdot-root-lsp');
  assert.equal(dotdotRootLsp.inPath, false);
  assert.equal(dotdotRootLsp.addToPathAction, null, 'Paths resolving via .. to a filesystem root must not offer addToPathAction');

  const dotRootLsp = unified.find((x) => x.id === 'dot-root-lsp');
  assert.equal(dotRootLsp.inPath, false);
  assert.equal(dotRootLsp.addToPathAction, null, 'Paths normalizing via . to a filesystem root must not offer addToPathAction');

  if (process.platform !== 'win32') {
    const tmpLsp = unified.find((x) => x.id === 'shared-tmp-lsp');
    assert.equal(tmpLsp.addToPathAction, null, 'Shared /tmp root must not offer addToPathAction');
  }

  const ws = unified.find((x) => x.id === 'ws-lsp');
  assert.equal(ws.inPath, true);
  assert.equal(ws.addToPathAction, null);
});

test('#173: pressing p on off-PATH LSP in Installed and Ecosystem tabs offers add-to-PATH or shows accurate message', async () => {
  const tty = createMockTty();
  const copiedTexts = [];
  const binDir = path.join(ISOLATED_HOME, 'custom-lsp-bin');
  fs.mkdirSync(binDir, { recursive: true, mode: 0o700 });
  const offPathBin = path.join(binDir, 'pyright-langserver');

  const lsps = [
    {
      id: 'pyright',
      name: 'Pyright',
      language: 'Python',
      inPath: false,
      broken: false,
      workspaceRelative: false,
      path: offPathBin,
    },
    {
      id: 'no-dir-lsp',
      name: 'MysteryLSP',
      language: 'Zig',
      inPath: false,
      broken: false,
      workspaceRelative: false,
      path: null,
    },
    {
      id: 'ws-lsp',
      name: 'WorkspaceLSP',
      language: 'TypeScript',
      inPath: false,
      broken: false,
      workspaceRelative: true,
      path: './node_modules/.bin/typescript-language-server',
    },
    {
      id: 'broken-lsp',
      name: 'BrokenLSP',
      language: 'C++',
      inPath: false,
      broken: true,
      workspaceRelative: false,
      path: null,
    },
    {
      id: 'on-path-lsp',
      name: 'Gopls',
      language: 'Go',
      inPath: true,
      broken: false,
      workspaceRelative: false,
      path: path.join(binDir, 'gopls'),
    },
  ];

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { HM_NO_WELCOME: '1' },
    escapeCodeTimeout: 10,
    skipInitialRefresh: true,
    services: makeBaseServices(copiedTexts),
    initialState: {
      tab: 0,
      tabFilter: { installed: 'lsp', discover: 'all', doctor: 'all', ecosystem: 'lsp' },
      harnesses: [],
      utilities: [],
      ecosystem: { configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps, hooks: [] },
    },
  });

  try {
    // 1. Installed tab -> off-PATH LSP with resolvable bin dir -> opens Add to User PATH confirm modal
    await sendKey(tty.stdin, 'p');
    assert.ok(ctl.state.confirm, 'p on off-PATH LSP with resolvable dir must open confirm dialog');
    assert.ok(ctl.state.confirm.title.includes('Pyright'), `Confirm title should mention Pyright: ${ctl.state.confirm.title}`);
    assert.ok(
      ctl.state.confirm.lines.some((l) => stripAnsi(l).includes(binDir)),
      'Confirm dialog must show the LSP binary directory'
    );
    await sendKey(tty.stdin, 'n');
    assert.equal(ctl.state.confirm, null);

    // 2. Installed tab -> off-PATH LSP without resolvable path -> accurate off-PATH message (NOT "already on PATH")
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'p');
    assert.equal(ctl.state.confirm, null);
    assert.ok(!ctl.state.statusMessage.includes('already on PATH'), `Must not say already on PATH: ${ctl.state.statusMessage}`);
    assert.ok(/off PATH/i.test(ctl.state.statusMessage), `Should explain it is off PATH: ${ctl.state.statusMessage}`);

    // 3. Installed tab -> workspace-relative LSP -> accurate message
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'p');
    assert.equal(ctl.state.confirm, null);
    assert.ok(/workspace-relative/i.test(ctl.state.statusMessage), `Should mention workspace-relative: ${ctl.state.statusMessage}`);

    // 4. Installed tab -> broken LSP -> accurate message
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'p');
    assert.equal(ctl.state.confirm, null);
    assert.ok(!ctl.state.statusMessage.includes('already on PATH'), `Broken LSP must not say already on PATH: ${ctl.state.statusMessage}`);
    assert.ok(/missing|broken/i.test(ctl.state.statusMessage), `Should mention missing/broken: ${ctl.state.statusMessage}`);

    // 5. Installed tab -> on-PATH LSP -> says already on PATH
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'p');
    assert.equal(ctl.state.confirm, null);
    assert.ok(ctl.state.statusMessage.includes('already on PATH'), `On-PATH LSP should say already on PATH: ${ctl.state.statusMessage}`);

    // 6. Ecosystem tab -> navigate to MysteryLSP (off-PATH without resolvable path) and press p
    await sendKey(tty.stdin, '4');
    // Ecosystem LSP rows are sorted alphabetically: BrokenLSP (0), Gopls (1), MysteryLSP (2), Pyright (3), WorkspaceLSP (4)
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'j');
    ctl.state.statusMessage = '';
    ctl.render();
    await sendKey(tty.stdin, 'p');
    assert.equal(ctl.state.confirm, null);
    assert.ok(/off PATH/i.test(ctl.state.statusMessage), `Ecosystem tab p on unresolvable off-PATH LSP should explain off PATH: ${ctl.state.statusMessage}`);

    // 7. Ecosystem tab -> navigate to Pyright (off-PATH with resolvable bin dir) and press p
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'p');
    assert.ok(ctl.state.confirm, 'Ecosystem tab p on off-PATH LSP with resolvable dir must open confirm dialog');
    assert.ok(ctl.state.confirm.title.includes('Pyright'));
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

// ── #177: cmdStatus offloads ecosystem scan via scanEcosystemAsync concurrently with version checks ──

test('#177: CLI cmdStatus uses scanEcosystemAsync concurrently and preserves the extensionless CLI entry point', () => {
  const statusCliSource = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'status.js'), 'utf8');
  const startIdx = statusCliSource.indexOf('export async function cmdStatus(');
  assert.ok(startIdx !== -1, 'cmdStatus must exist in src/cli/status.js');
  const endIdx = statusCliSource.indexOf('\nexport async function ', startIdx + 1);
  const body = endIdx !== -1 ? statusCliSource.slice(startIdx, endIdx) : statusCliSource.slice(startIdx, startIdx + 5000);

  assert.ok(body.includes('scanEcosystemAsync('), 'cmdStatus must call scanEcosystemAsync()');
  assert.ok(!/\bscanEcosystem\s*\(/.test(body), 'cmdStatus must not call synchronous scanEcosystem()');
  assert.ok(
    /scanDesktopApps\(\s*\{\s*signal:\s*scanController\.signal\s*\}\s*\)/.test(body),
    'cmdStatus must pass scanController.signal to scanDesktopApps for abort cleanup'
  );
  assert.ok(
    /await\s+Promise\.all\(\s*\[[\s\S]*hostBranch[\s\S]*ecosystemBranch/m.test(body),
    'cmdStatus must await hostBranch and ecosystemBranch concurrently in Promise.all'
  );

  // Verify the extensionless CLI entry point still prints version. `node .` follows package.json "main",
  // which is the programmatic API since #436.
  for (const entryArg of [path.join('bin', 'hm')]) {
    const out = execFileSync(process.execPath, [entryArg, '--version'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      timeout: 10000,
      env: { ...process.env, NO_COLOR: '1' },
    }).trim();
    assert.match(out, /\d+\.\d+\.\d+/, `node ${entryArg} --version must output version: ${out}`);
  }
});

test('#177: real bin/hm.js cmdStatus overlaps scanEcosystemAsync with checkLatestVersions and aborts scans on failure', (t) => {
  if (typeof moduleMod.register !== 'function') {
    t.skip('node:module register() requires Node >= 20.6');
    return;
  }
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-status-hook-'));
  try {
    const loaderSource = `
      export async function resolve(specifier, context, nextResolve) {
        if (specifier === '../src/scanner.js' || specifier === '../scanner.js') return { url: 'hm-mock:scanner', shortCircuit: true };
        if (specifier === '../src/desktop.js' || specifier === '../desktop.js') return { url: 'hm-mock:desktop', shortCircuit: true };
        if (specifier === '../src/utilities.js' || specifier === '../utilities.js') return { url: 'hm-mock:utilities', shortCircuit: true };
        if (specifier === '../src/ecosystem.js' || specifier === '../ecosystem.js') return { url: 'hm-mock:ecosystem', shortCircuit: true };
        if (specifier === '../src/versions.js' || specifier === '../versions.js') return { url: 'hm-mock:versions', shortCircuit: true };
        return nextResolve(specifier, context);
      }
      export async function load(url, context, nextLoad) {
        if (url === 'hm-mock:scanner') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanHostHarnesses() {
                if (process.env.HM_TEST_FAIL_HOST === '1') throw new Error('simulated host failure');
                return { harnesses: [{ id: 'claude', name: 'Claude', installed: true, updateStatus: 'up-to-date' }], artifacts: [] };
              }
            \`,
          };
        }
        if (url === 'hm-mock:desktop') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanDesktopApps({ signal } = {}) {
                globalThis.__hmSignals = globalThis.__hmSignals || {};
                globalThis.__hmSignals.desktop = signal;
                if (process.env.HM_TEST_FAIL_HOST === '1') {
                  return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => resolve({ installed: [] }), { once: true });
                  });
                }
                return { installed: [{ id: 'claude-app', name: 'Claude', harnessId: 'claude' }] };
              }
              export function attachDesktopApps(harnesses, info) {
                if (harnesses[0] && info?.installed?.[0]) harnesses[0].desktopApp = info.installed[0];
              }
            \`,
          };
        }
        if (url === 'hm-mock:utilities') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function getInstalledUtilitiesAsync({ signal } = {}) {
                globalThis.__hmSignals = globalThis.__hmSignals || {};
                globalThis.__hmSignals.utilities = signal;
                if (process.env.HM_TEST_FAIL_HOST === '1') {
                  return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => resolve([]), { once: true });
                  });
                }
                return [{ id: 'rg', name: 'ripgrep', installed: true, version: '14.1.0' }];
              }
              export async function checkUtilityLatestVersions() { return []; }
            \`,
          };
        }
        if (url === 'hm-mock:ecosystem') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export function scanEcosystemAsync({ signal } = {}) {
                globalThis.__hmSignals = globalThis.__hmSignals || {};
                globalThis.__hmSignals.ecosystem = signal;
                globalThis.__hmEcoResolved = false;
                if (process.env.HM_TEST_FAIL_HOST === '1') {
                  return new Promise((resolve) => {
                    signal?.addEventListener('abort', () => resolve({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], hooks: [] }), { once: true });
                  });
                }
                return new Promise((resolve) => {
                  globalThis.__hmReleaseEco = (val) => {
                    globalThis.__hmEcoResolved = true;
                    resolve(val);
                  };
                });
              }
            \`,
          };
        }
        if (url === 'hm-mock:versions') {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function checkLatestVersions(harnesses) {
                const startedWhileEcoPending = globalThis.__hmEcoResolved === false;
                await new Promise((r) => setTimeout(r, 15));
                const finishedWhileEcoPending = globalThis.__hmEcoResolved === false;
                if (harnesses[0]) {
                  harnesses[0].__startedWhileEcoPending = startedWhileEcoPending;
                  harnesses[0].__finishedWhileEcoPending = finishedWhileEcoPending;
                }
                globalThis.__hmReleaseEco?.({
                  configs: [],
                  mcpServers: [],
                  mcpGroups: [{ canonicalName: 'demo' }],
                  skills: [{ id: 's1' }, { id: 's2' }],
                  lsps: [{ id: 'l1' }],
                  hooks: [],
                });
              }
              export function compareSemver() { return 0; }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const loaderPath = path.join(hookDir, 'loader.mjs');
    const registerPath = path.join(hookDir, 'register.mjs');
    fs.writeFileSync(loaderPath, loaderSource);
    fs.writeFileSync(
      registerPath,
      `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(loaderPath).href)});\n` +
        `process.on('beforeExit', () => {\n` +
        `  if (process.env.HM_TEST_FAIL_HOST === '1' && globalThis.__hmSignals) {\n` +
        `    const s = globalThis.__hmSignals;\n` +
        `    process.stderr.write('ABORT_STATES=' + JSON.stringify({ eco: Boolean(s.ecosystem?.aborted), desktop: Boolean(s.desktop?.aborted), util: Boolean(s.utilities?.aborted) }) + '\\n');\n` +
        `  }\n` +
        `});\n`
    );

    const registerUrl = pathToFileURL(registerPath).href;
    // 1. Overlap verification on real `bin/hm.js status --json --desktop`
    const jsonOut = execFileSync(
      process.execPath,
      ['--import', registerUrl, BIN_PATH, 'status', '--json', '--desktop'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
        env: { ...process.env, NO_COLOR: '1' },
      }
    );
    const parsed = JSON.parse(jsonOut);
    assert.equal(parsed.harnesses[0].__startedWhileEcoPending, true, 'checkLatestVersions must start while scanEcosystemAsync is pending');
    assert.equal(parsed.harnesses[0].__finishedWhileEcoPending, true, 'checkLatestVersions must finish without waiting for scanEcosystemAsync');
    assert.equal(parsed.desktopApps.length, 1);
    assert.equal(parsed.utilities.length, 1);
    assert.deepEqual(parsed.ecosystemSummary, { mcps: 1, skills: 2, lsps: 1, hooks: 0 });

    // 2. Abort propagation on failure
    let stderrOut = '';
    try {
      execFileSync(process.execPath, ['--import', registerUrl, BIN_PATH, 'status', '--json', '--desktop'], {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15000,
        env: { ...process.env, NO_COLOR: '1', HM_TEST_FAIL_HOST: '1' },
      });
      assert.fail('Expected hm status to fail when host scan throws');
    } catch (err) {
      stderrOut = String(err.stderr || '');
    }
    const m = stderrOut.match(/ABORT_STATES=(\{[^\n]+\})/);
    assert.ok(m, `Expected ABORT_STATES in stderr: ${stderrOut}`);
    assert.deepEqual(JSON.parse(m[1]), { eco: true, desktop: true, util: true }, 'All concurrent scans must be aborted on failure');
  } finally {
    rmTemp(hookDir);
  }
});

test('#177: hm status --json preserves all JSON fields and ecosystemSummary parity with scanEcosystem (offline)', () => {
  const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-status-261-'));
  const fakeHome = path.join(sandbox, 'home');
  const fakeLocal = path.join(fakeHome, 'AppData', 'Local');
  const fakeCfgDir = path.join(fakeLocal, 'harness-mgr');
  const fakeSkillDir = path.join(fakeHome, '.agents', 'skills', 'demo-skill');
  const fakeClaudeDir = path.join(fakeHome, '.claude');
  fs.mkdirSync(fakeCfgDir, { recursive: true });
  fs.mkdirSync(fakeSkillDir, { recursive: true });
  fs.mkdirSync(fakeClaudeDir, { recursive: true });
  fs.writeFileSync(path.join(fakeSkillDir, 'SKILL.md'), '---\nname: demo-skill\ndescription: Demo\n---\n# Demo\n');
  fs.writeFileSync(
    path.join(fakeClaudeDir, 'settings.json'),
    JSON.stringify({
      mcpServers: {
        demoMcp: { command: 'node', args: ['-v'] },
      },
    })
  );

  // Seed fresh per-source version cache entries for all catalog sources + npmPackages aliases so hm status runs 100% offline
  const now = Math.trunc(Date.now());
  const seededCache = { schemaVersion: 2, installedById: {}, binaryVersions: {} };
  for (const item of getEffectiveCatalog()) {
    const src = item?.latestSource;
    if (src && src.type !== 'none') {
      if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
        seededCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
        seededCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
        seededCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
      }
    }
    if (Array.isArray(item?.npmPackages)) {
      for (const pkg of item.npmPackages) {
        if (typeof pkg === 'string' && pkg.trim()) {
          seededCache[`npm:${pkg.trim()}`] = { version: '1.0.0', ts: now };
        }
      }
    }
  }
  writeVersionCache(seededCache, { cacheDir: fakeCfgDir });

  const minimalPath =
    process.platform === 'win32'
      ? [path.dirname(process.execPath), path.join(process.env.SystemRoot || 'C:\\Windows', 'System32')].join(path.delimiter)
      : [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter);

  try {
    const env = {
      ...process.env,
      PATH: minimalPath,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      LOCALAPPDATA: fakeLocal,
      APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
      XDG_CONFIG_HOME: fakeLocal,
      XDG_CACHE_HOME: fakeLocal,
      HM_CONFIG_DIR: fakeCfgDir,
      NO_COLOR: '1',
    };
    const stdout = execFileSync(process.execPath, [BIN_PATH, 'status', '--json', '--no-desktop'], {
      cwd: sandbox,
      env,
      encoding: 'utf8',
      timeout: 30000,
    });
    const parsed = JSON.parse(stdout);
    assert.ok(Array.isArray(parsed.harnesses), 'status --json must include harnesses array');
    assert.ok(Array.isArray(parsed.artifacts), 'status --json must include artifacts array');
    assert.ok(Array.isArray(parsed.desktopApps), 'status --json must include desktopApps array');
    assert.ok(Array.isArray(parsed.utilities), 'status --json must include utilities array');
    assert.equal(typeof parsed.ecosystemSummary, 'object', 'status --json must include ecosystemSummary');
    for (const key of ['mcps', 'skills', 'lsps', 'hooks']) {
      assert.equal(typeof parsed.ecosystemSummary[key], 'number', `ecosystemSummary.${key} must be a number`);
    }

    const syncEco = scanEcosystem({ homeDir: fakeHome, cwd: sandbox, env, pathEnv: minimalPath });
    assert.equal(parsed.ecosystemSummary.skills, syncEco.skills?.length || 0, 'skills count must match scanEcosystem');
    assert.equal(
      parsed.ecosystemSummary.mcps,
      syncEco.mcpGroups?.length || syncEco.mcpServers?.length || 0,
      'mcps count must match scanEcosystem'
    );
    assert.equal(parsed.ecosystemSummary.lsps, syncEco.lsps?.length || 0, 'lsps count must match scanEcosystem');
    assert.equal(parsed.ecosystemSummary.hooks, syncEco.hooks?.length || 0, 'hooks count must match scanEcosystem');
    assert.ok(parsed.ecosystemSummary.skills >= 1, 'Seeded demo-skill must be counted in ecosystemSummary.skills');
  } finally {
    rmTemp(sandbox);
  }
});
