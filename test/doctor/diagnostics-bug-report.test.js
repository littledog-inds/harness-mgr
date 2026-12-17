import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const ISOLATED_ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-diag-274-336-')));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_CONFIG = path.join(ISOLATED_ROOT, 'config');
const ISOLATED_CACHE = path.join(ISOLATED_ROOT, 'cache');
for (const d of [ISOLATED_HOME, ISOLATED_CONFIG, ISOLATED_CACHE]) {
  fs.mkdirSync(d, { recursive: true });
}

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
  HM_CACHE_DIR: process.env.HM_CACHE_DIR,
};
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_ROOT;
process.env.XDG_CONFIG_HOME = ISOLATED_ROOT;
process.env.XDG_CACHE_HOME = ISOLATED_CACHE;
process.env.HM_CONFIG_DIR = ISOLATED_CONFIG;
process.env.HM_CACHE_DIR = ISOLATED_CACHE;

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  configMod,
  diagMod,
  bugReportMod,
  settingsMod,
  modalsMod,
  tuiStateMod,
  diffMod,
  tuiMod,
  ansiMod,
] = await Promise.all([
  import('../../src/config.js'),
  import('../../src/diagnostics.js'),
  import('../../src/tui/bug-report.js'),
  import('../../src/tui/settings.js'),
  import('../../src/tui/modals.js'),
  import('../../src/tui/state.js'),
  import('../../src/diff.js'),
  import('../../src/tui.js'),
  import('../../src/ansi.js'),
]);

const {
  DEFAULT_CONFIG,
  saveConfigSafe,
  normalizeConfig,
  generateEnvironmentId,
  isValidEnvironmentId,
  ensureEnvironmentId,
} = configMod;
const {
  DIAGNOSTIC_SCHEMA_VERSION,
  getOsFamilyLabel,
  buildTransparentEnvironmentMetadata,
  buildDiagnosticBundleFromState,
  formatDiagnosticBundleMarkdown,
} = diagMod;
const {
  buildBugReportDraft,
  rebuildBugReportDraftWithDiagnostics,
  canSubmitBugReportViaGh,
} = bugReportMod;
const { SETTINGS_CATEGORIES, createSettingsModalState, getVisibleSettingsRows, handleSettingsModalKey } = settingsMod;
const { renderBugReportModal } = modalsMod;
const { getTopActiveModal } = tuiStateMod;
const { computeLineDiff } = diffMod;
const { runTui } = tuiMod;
const { stripAnsi } = ansiMod;

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  const chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getOutput = () => chunks.join('');

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code = 0) => exitCodes.push(code);
  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

const flush = (ms = 25) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1500, stepMs = 15) {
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

function runHmCli(args, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: ISOLATED_HOME,
    USERPROFILE: ISOLATED_HOME,
    LOCALAPPDATA: ISOLATED_ROOT,
    XDG_CONFIG_HOME: ISOLATED_ROOT,
    XDG_CACHE_HOME: ISOLATED_CACHE,
    HM_CONFIG_DIR: ISOLATED_CONFIG,
    HM_CACHE_DIR: ISOLATED_CACHE,
    HM_NO_WELCOME: '1',
    NO_COLOR: '1',
    ...extraEnv,
  };
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: ISOLATED_ROOT,
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
  });
}

test('environmentId GUID & transparent system info: persistence, validation, opt-out, and Preferences', () => {
  const cfgDir = fs.mkdtempSync(path.join(ISOLATED_ROOT, 'env-id-'));
  assert.equal(DEFAULT_CONFIG.environmentId, null);
  assert.equal(DEFAULT_CONFIG.shareEnvironmentId, true);
  assert.equal(DEFAULT_CONFIG.shareSystemInfo, true);

  const uuid = generateEnvironmentId();
  assert.equal(isValidEnvironmentId(uuid), true);
  assert.equal(isValidEnvironmentId('not-a-uuid'), false);

  // ensureEnvironmentId generates and persists once when enabled
  const first = ensureEnvironmentId({ configDir: cfgDir });
  assert.equal(first.optedOut, false);
  assert.equal(first.persisted, true);
  assert.equal(isValidEnvironmentId(first.environmentId), true);

  // Second call returns the exact same persisted GUID without rewriting
  const second = ensureEnvironmentId({ configDir: cfgDir });
  assert.equal(second.environmentId, first.environmentId);
  assert.equal(second.persisted, false);

  // Opt-out via shareEnvironmentId: false suppresses environmentId
  saveConfigSafe({ shareEnvironmentId: false }, { configDir: cfgDir });
  const optedOut = ensureEnvironmentId({ configDir: cfgDir });
  assert.equal(optedOut.optedOut, true);
  assert.equal(optedOut.environmentId, null);

  // normalizeConfig rejects malformed UUID and non-boolean flags
  const norm = normalizeConfig({ environmentId: 'bad-id', shareEnvironmentId: 'nope', shareSystemInfo: 123 });
  assert.equal(norm.environmentId, null);
  assert.equal(norm.shareEnvironmentId, true);
  assert.equal(norm.shareSystemInfo, true);

  // Preferences exposes shareEnvironmentId, shareSystemInfo, and regeneratable environmentId
  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  const advIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'advanced');
  sm.categoryIdx = advIdx;
  const rows = getVisibleSettingsRows(sm, 'Copper Slate');
  const idRowIdx = rows.findIndex((r) => r.key === 'environmentId');
  const shareIdRowIdx = rows.findIndex((r) => r.key === 'shareEnvironmentId');
  const sysRowIdx = rows.findIndex((r) => r.key === 'shareSystemInfo');
  assert.ok(idRowIdx >= 0 && shareIdRowIdx >= 0 && sysRowIdx >= 0);

  sm.selected = idRowIdx;
  const patches = [];
  handleSettingsModalKey(sm, '\r', { name: 'return' }, {
    onSavePatch: (p) => patches.push(p),
    onNotice: () => {},
  });
  assert.equal(patches.length, 1);
  assert.equal(isValidEnvironmentId(patches[0].environmentId), true);
});

test('src/diagnostics.js: transparent OS/Node/GUID collection, opt-outs, and strict secret redaction', () => {
  const fakeHome = process.platform === 'win32' ? 'C:\\Users\\alice' : '/home/alice';
  const apiKey = ['sk', 'ant', 'api03', 'superSecretDiagnosticToken987654321'].join('-');
  const envGuid = generateEnvironmentId();

  assert.equal(getOsFamilyLabel('darwin'), 'macOS');
  assert.equal(getOsFamilyLabel('win32'), 'Windows');
  assert.equal(getOsFamilyLabel('linux'), 'Linux');

  const meta = buildTransparentEnvironmentMetadata({
    config: { ...DEFAULT_CONFIG, environmentId: envGuid, shareEnvironmentId: true, shareSystemInfo: true },
    platform: 'darwin',
    arch: 'arm64',
    nodeVersion: 'v22.15.0',
    osRelease: '24.3.0',
    osVersion: 'Darwin Kernel Version 24.3.0',
    cpuCount: 10,
    totalMemMB: 32768,
    locale: 'en-US',
    homeDir: fakeHome,
  });
  assert.equal(meta.environmentId, envGuid);
  assert.equal(meta.osFamily, 'macOS');
  assert.equal(meta.osRelease, '24.3.0');
  assert.equal(meta.nodeVersion, 'v22.15.0');
  assert.equal(meta.cpuCount, 10);
  assert.equal(meta.totalMemMB, 32768);

  // Opt-out removes GUID & extended OS/hardware details transparently
  const metaOptOut = buildTransparentEnvironmentMetadata({
    config: { ...DEFAULT_CONFIG, environmentId: envGuid, shareEnvironmentId: false, shareSystemInfo: false },
    platform: 'linux',
    arch: 'x64',
    nodeVersion: 'v22.15.0',
  });
  assert.equal(metaOptOut.environmentId, null);
  assert.equal(metaOptOut.environmentIdOptedOut, true);
  assert.equal(metaOptOut.systemInfoOptedOut, true);
  assert.equal(metaOptOut.nodeVersion, null);
  assert.equal(metaOptOut.terminal, null);

  const bundle = buildDiagnosticBundleFromState({
    config: { ...DEFAULT_CONFIG, environmentId: envGuid, registryUrl: `https://user:${apiKey}@example.com/reg.json` },
    homeDir: fakeHome,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', source: `npm (${fakeHome}/bin)`, health: 'ok' },
    ],
    doctorDiagnostics: {
      summary: { total: 1, errors: 1, warnings: 0, info: 0 },
      items: [{ kind: 'config-syntax', severity: 'error', fixTier: 'confirm', title: `Broken ${fakeHome}/cfg.json`, detail: `Bearer ${apiKey}` }],
    },
    noticeHistory: [{ level: 'error', text: `Failed at ${fakeHome} token=${apiKey}` }],
  });
  assert.equal(bundle.schemaVersion, DIAGNOSTIC_SCHEMA_VERSION);
  assert.equal(bundle.config.customRegistryConfigured, true);
  const md = formatDiagnosticBundleMarkdown(bundle, { homeDir: fakeHome });
  assert.ok(md.includes(envGuid));
  assert.ok(md.includes('Doctor Summary'));
  assert.equal(md.includes(apiKey), false, 'Markdown diagnostics must redact API keys');
  assert.equal(md.includes(fakeHome), false, 'Markdown diagnostics must redact home dir');
});

test('#336 buildBugReportDraft: doctor, notice, preview contexts, diagnostics toggle, and gh unlock', () => {
  const envGuid = generateEnvironmentId();
  const docDraft = buildBugReportDraft({
    contextKind: 'doctor',
    includeDiagnostics: true,
    config: { ...DEFAULT_CONFIG, environmentId: envGuid },
    item: { kind: 'auth-perms', severity: 'warn', fixTier: 'safe-auto', title: 'Loose permissions', detail: 'chmod 0600' },
    doctorDiagnostics: { summary: { total: 2, errors: 0, warnings: 2, info: 0 }, items: [] },
  });
  assert.equal(docDraft.contextKind, 'doctor');
  assert.equal(docDraft.includeDiagnostics, true);
  assert.ok(docDraft.title.includes('Bug (Doctor): Loose permissions'));
  assert.ok(docDraft.body.includes(envGuid));
  assert.ok(docDraft.body.includes('Diagnostic Snapshot'));
  assert.equal(canSubmitBugReportViaGh(docDraft), true);

  const noticeDraft = buildBugReportDraft({
    contextKind: 'notice',
    noticeHistory: [{ level: 'error', text: 'Failed to connect to registry' }],
  });
  assert.equal(noticeDraft.contextKind, 'notice');
  assert.ok(noticeDraft.body.includes('Failed to connect to registry'));
  assert.equal(canSubmitBugReportViaGh(noticeDraft), true);

  const previewDraft = buildBugReportDraft({
    contextKind: 'preview',
    preview: { kind: 'diff', title: 'Skill diff: demo', lines: ['--- a', '+++ b', '+hello'] },
  });
  assert.equal(previewDraft.contextKind, 'preview');
  assert.ok(previewDraft.body.includes('Redacted Preview Excerpt'));
  assert.equal(canSubmitBugReportViaGh(previewDraft), true);

  // General draft starts blocked for gh, unlocks when diagnostics are toggled ON
  const genDraft = buildBugReportDraft({ contextKind: 'general', includeDiagnostics: false });
  assert.equal(canSubmitBugReportViaGh(genDraft), false);
  const withDiag = rebuildBugReportDraftWithDiagnostics(genDraft, true);
  assert.equal(withDiag.includeDiagnostics, true);
  assert.ok(withDiag.body.includes('Diagnostic Snapshot'));
  assert.equal(canSubmitBugReportViaGh(withDiag), true);

  const rendered = stripAnsi(renderBugReportModal({ ...withDiag, ghStatus: 'ready', bugReportEnabled: true }, 96, 26).join('\n'));
  assert.ok(rendered.includes('Diagnostics: full (all harnesses & doctor)'));
});

test('#336 interactive TUI: Ctrl+B, !, Notices [B], Text/Diff [B], Action Menu, and [D] toggle unlock gh', async () => {
  const tty = createMockTty();
  const ghSubmits = [];
  const envGuid = generateEnvironmentId();

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    skipInitialRefresh: true,
    initialState: {
      config: { ...DEFAULT_CONFIG, viewMode: 'full', environmentId: envGuid },
      harnesses: [
        { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', source: 'npm', health: 'ok' },
      ],
      doctorDiagnostics: {
        summary: { total: 1, errors: 1, warnings: 0, info: 0 },
        items: [{ key: 'doc-1', kind: 'config-syntax', severity: 'error', title: 'Invalid settings.json', detail: 'Line 2' }],
      },
      noticeHistory: [{ ts: Date.now(), level: 'error', text: 'Sample error notice' }],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', environmentId: envGuid }),
      checkGhCliAvailability: async () => ({ available: true, authenticated: true, ghCmd: '/usr/bin/gh', reason: null }),
      submitBugReportViaGh: async (draft) => {
        ghSubmits.push(draft);
        return { ok: true, issueUrl: 'https://github.com/littledog-inds/harness-mgr/issues/999' };
      },
    },
  });

  try {
    // 1. Global `!` on Installed tab opens Bug Report with selected item + full diagnostics
    await sendKey(tty.stdin, '!', 40);
    assert.ok(ctl.state.bugReportModal, '`!` must open bugReportModal');
    assert.equal(ctl.state.bugReportModal.contextKind, 'item');
    assert.equal(ctl.state.bugReportModal.includeDiagnostics, true);
    assert.ok(ctl.state.bugReportModal.body.includes(envGuid));
    assert.equal(await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'ready'), true);

    // [D] cycles focused -> full -> off -> focused, rebuilding the preview each time (#460)
    assert.equal(ctl.state.bugReportModal.diagnosticScope, 'focused');
    assert.equal(ctl.state.bugReportModal.body.includes('#### Installed Harnesses'), false);
    await sendKey(tty.stdin, 'd', 40);
    assert.equal(ctl.state.bugReportModal.diagnosticScope, 'full');
    assert.ok(ctl.state.bugReportModal.body.includes('#### Installed Harnesses'));
    await sendKey(tty.stdin, 'd', 40);
    assert.equal(ctl.state.bugReportModal.includeDiagnostics, false);
    assert.equal(ctl.state.bugReportModal.body.includes('Diagnostic Snapshot'), false);
    await sendKey(tty.stdin, 'd', 40);
    assert.equal(ctl.state.bugReportModal.diagnosticScope, 'focused');
    assert.equal(ctl.state.bugReportModal.includeDiagnostics, true);
    assert.ok(ctl.state.bugReportModal.body.includes('Diagnostic Snapshot'));

    // Close modal
    await sendKey(tty.stdin, 'q', 30);
    assert.equal(ctl.state.bugReportModal, null);

    // 2. Notices modal (N) -> [B] opens `notice` Bug Report and brings it to foreground
    await sendKey(tty.stdin, 'N', 40);
    assert.ok(ctl.state.noticesModal, 'N must open noticesModal');
    await sendKey(tty.stdin, 'B', 40);
    assert.ok(ctl.state.bugReportModal, '[B] in notices modal must open bugReportModal');
    assert.equal(getTopActiveModal(ctl.state), 'bugReport', 'bugReportModal must be top active modal over noticesModal');
    assert.equal(ctl.state.noticesModal, null, 'noticesModal must close when transitioning to bugReportModal');
    assert.equal(ctl.state.bugReportModal.contextKind, 'notice');
    assert.ok(ctl.state.bugReportModal.body.includes('Sample error notice'));
    await sendKey(tty.stdin, 'q', 30);
    assert.equal(ctl.state.bugReportModal, null);

    // 2b. Diff modal -> [B] opens `preview` Bug Report and brings it to foreground
    ctl.state.diffModal = {
      title: 'Sample Diff',
      leftLabel: 'a.txt',
      rightLabel: 'b.txt',
      diffResult: { ok: true, ...computeLineDiff('old line\n', 'old line\nsample diff change\n') },
      changesOnly: false,
      scrollOffset: 0,
    };
    ctl.render();
    await sendKey(tty.stdin, 'B', 40);
    assert.ok(ctl.state.bugReportModal, '[B] in diff modal must open bugReportModal');
    assert.equal(getTopActiveModal(ctl.state), 'bugReport', 'bugReportModal must be top active modal over diffModal');
    assert.equal(ctl.state.diffModal, null, 'diffModal must close when transitioning to bugReportModal');
    assert.equal(ctl.state.bugReportModal.contextKind, 'preview');
    assert.ok(ctl.state.bugReportModal.body.includes('sample diff change'));
    await sendKey(tty.stdin, 'q', 30);

    // 3. Text preview modal -> [B] opens `preview` Bug Report
    ctl.state.textModal = { title: 'Sample Preview', lines: ['line one', 'line two'], scrollOffset: 0 };
    ctl.render();
    await sendKey(tty.stdin, 'B', 40);
    assert.ok(ctl.state.bugReportModal);
    assert.equal(ctl.state.bugReportModal.contextKind, 'preview');
    assert.ok(ctl.state.bugReportModal.body.includes('line two'));
    await sendKey(tty.stdin, 'q', 30);
    ctl.state.textModal = null;

    // 4. Switch to Doctor tab (3) -> Ctrl+B opens `doctor` Bug Report
    await sendKey(tty.stdin, '3', 40);
    await sendKey(tty.stdin, '\x02', 40); // Ctrl+B
    assert.ok(ctl.state.bugReportModal);
    assert.equal(ctl.state.bugReportModal.contextKind, 'doctor');
    assert.ok(ctl.state.bugReportModal.body.includes('Invalid settings.json'));
    await sendKey(tty.stdin, 'q', 30);

    // 5. Action menu on Installed tab includes "Report issue / Send diagnostics"
    await sendKey(tty.stdin, '1', 40);
    await sendKey(tty.stdin, '\r', 40);
    assert.ok(ctl.state.actionMenu);
    assert.ok(
      ctl.state.actionMenu.actions.some((a) => /report issue/i.test(a.label)),
      'Action menu must offer Report issue / Send diagnostics'
    );
    await sendKey(tty.stdin, 'q', 30);

    // 6. General report from Command Palette starts browser-only, then [d] unlocks [g] gh submit
    await sendKey(tty.stdin, '\x0b', 40);
    await sendKey(tty.stdin, 'Report a Bug', 40);
    await sendKey(tty.stdin, '\r', 50);
    assert.equal(ctl.state.bugReportModal.contextKind, 'general');
    assert.equal(ctl.state.bugReportModal.ghStatus, 'browser-only');
    await sendKey(tty.stdin, 'd', 50);
    assert.equal(await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'ready'), true);
    await sendKey(tty.stdin, 'g', 50);
    assert.equal(await waitFor(() => ghSubmits.length === 1), true);
  } finally {
    ctl.exit(0);
  }
});

test('#274 standalone hm bug-report CLI & config env-id / system-info commands', () => {
  // Set & inspect env-id, share-env-id, system-info
  const regen = runHmCli(['config', 'env-id', 'regenerate', '--json']);
  assert.equal(regen.status, 0, regen.stderr);
  const regenJson = JSON.parse(regen.stdout);
  assert.equal(regenJson.ok, true);
  assert.equal(isValidEnvironmentId(regenJson.value), true);
  const envGuid = regenJson.value;

  // Read-only JSON output
  const jsonRes = runHmCli(['bug-report', '--no-diagnostics', '--title', 'CLI Test Bug', '--json']);
  assert.equal(jsonRes.status, 0, jsonRes.stderr);
  const payload = JSON.parse(jsonRes.stdout);
  assert.equal(payload.schemaVersion, 1);
  assert.equal(payload.title, 'CLI Test Bug');
  assert.equal(payload.diagnostics.environment.environmentId, envGuid);
  assert.ok(payload.diagnostics.environment.osFamily);
  assert.ok(payload.diagnostics.environment.nodeVersion);
  assert.ok(Array.isArray(payload.diagnostics.transparency.optOutCommands));
  assert.equal(/\x1b\[/.test(jsonRes.stdout), false, '--json output must have zero ANSI escapes');

  // --save writes redacted file
  const outPath = path.join(ISOLATED_ROOT, 'saved-report.md');
  const saveRes = runHmCli([
    'bug-report',
    '--no-diagnostics',
    '--title',
    'Saved Report',
    '--description',
    'Token sk-ant-api03-secretValue1234567890123456',
    '--save',
    outPath,
  ]);
  assert.equal(saveRes.status, 0, saveRes.stderr);
  const savedText = fs.readFileSync(outPath, 'utf8');
  assert.ok(savedText.includes('# Saved Report'));
  assert.equal(savedText.includes('sk-ant-api03-secretValue1234567890123456'), false);

  // --gh with --no-input without --yes fails fast with exit 2
  const ghNoInput = runHmCli(['bug-report', '--no-diagnostics', '--gh', '--no-input']);
  assert.equal(ghNoInput.status, 2);

  // Opt-out via hm config share-env-id off & system-info off reflects transparently in JSON, body, and issueUrl
  assert.equal(runHmCli(['config', 'share-env-id', 'off']).status, 0);
  assert.equal(runHmCli(['config', 'system-info', 'off']).status, 0);
  const optOutJson = JSON.parse(runHmCli(['bug-report', '--no-diagnostics', '--json']).stdout);
  assert.equal(optOutJson.diagnostics.environment.environmentId, null);
  assert.equal(optOutJson.diagnostics.environment.environmentIdOptedOut, true);
  assert.equal(optOutJson.diagnostics.environment.systemInfoOptedOut, true);
  assert.ok(optOutJson.body.includes('(opted out)'), 'body must reflect opted-out system info/GUID');
  assert.equal(optOutJson.body.includes(process.version), false, 'body must omit Node version when system-info is off');
  assert.equal(optOutJson.body.includes(envGuid), false, 'body must omit Environment GUID when share-env-id is off');
  assert.equal(optOutJson.issueUrl.includes(envGuid), false, 'issueUrl must omit Environment GUID when share-env-id is off');
  assert.equal(runHmCli(['config', 'share-env-id', 'on']).status, 0);
  assert.equal(runHmCli(['config', 'system-info', 'on']).status, 0);

  // Fresh install read-only preview must NOT create config.json
  const freshCfgDir = fs.mkdtempSync(path.join(ISOLATED_ROOT, 'fresh-cfg-'));
  const freshPreview = runHmCli(['bug-report', '--no-diagnostics', '--json'], { HM_CONFIG_DIR: freshCfgDir });
  assert.equal(freshPreview.status, 0, freshPreview.stderr);
  assert.equal(
    fs.existsSync(path.join(freshCfgDir, 'config.json')),
    false,
    'read-only hm bug-report preview must not persist config.json on a fresh install'
  );

  // Remote diagnosticsBundle overrides local host OS/Node/GUID in buildBugReportDraft
  const remoteGuid = generateEnvironmentId();
  const remoteDraft = buildBugReportDraft({
    contextKind: 'general',
    includeDiagnostics: true,
    diagnosticsBundle: {
      schemaVersion: 1,
      environment: {
        appVersion: '2.9.1',
        environmentId: remoteGuid,
        environmentIdOptedOut: false,
        systemInfoOptedOut: false,
        osFamily: 'macOS',
        platform: 'darwin',
        arch: 'arm64',
        osRelease: '24.3.0',
        nodeVersion: 'v22.99.0',
      },
      config: {},
      doctor: { summary: { total: 0, errors: 0, warnings: 0, info: 0 }, items: [] },
      harnesses: { installedCount: 0, installed: [] },
      ecosystem: { mcpServers: 0, skills: 0, lsps: 0 },
      wsl: { available: false, distros: [] },
      recentNotices: [],
      transparency: { optOutCommands: [] },
    },
  });
  assert.ok(remoteDraft.body.includes(remoteGuid), 'remote bug report body must include target Environment GUID');
  assert.ok(remoteDraft.body.includes('macOS'), 'remote bug report body must include target OS');
  assert.ok(remoteDraft.body.includes('v22.99.0'), 'remote bug report body must include target Node version');

  // bugReportEnabled: false blocks --open cleanly
  assert.equal(runHmCli(['config', 'bug-report', 'off']).status, 0);
  const disabledOpen = runHmCli(['bug-report', '--no-diagnostics', '--open', '--json']);
  assert.equal(disabledOpen.status, 1);
  assert.equal(JSON.parse(disabledOpen.stdout).disabled, true);
  assert.equal(runHmCli(['config', 'bug-report', 'on']).status, 0);

  // hm doctor --open without --bug-report exits 2
  const badDoctor = runHmCli(['doctor', '--open']);
  assert.equal(badDoctor.status, 2);

  // hm bug-report --cwd rejects nonexistent and UNC paths (exit 2)
  const badCwdMissing = runHmCli(['bug-report', '--cwd', path.join(ISOLATED_ROOT, 'does-not-exist-xyz')]);
  assert.equal(badCwdMissing.status, 2);
  const badCwdUnc = runHmCli(['bug-report', '--cwd', '\\\\evil-host\\share\\repo']);
  assert.equal(badCwdUnc.status, 2);

  // Shell completions include bug-report
  for (const shell of ['pwsh', 'bash', 'zsh']) {
    const comp = runHmCli(['completion', shell]);
    assert.equal(comp.status, 0, comp.stderr);
    assert.ok(comp.stdout.includes('bug-report'), `${shell} completion must include bug-report`);
  }
});
