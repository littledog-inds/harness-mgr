import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bug-report-206-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
  NO_COLOR: process.env.NO_COLOR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-manager');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  fs.rmSync(ISOLATED_ROOT, { recursive: true, force: true });
});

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
  stdout.getOutput = () => stdout.chunks.join('');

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

async function sendEsc(stdin, checkClosed = null) {
  stdin.write('\x1b');
  if (typeof checkClosed === 'function') {
    await waitFor(checkClosed, 1500);
  } else {
    await flush(80);
  }
}

function createFakeChild({ code = 0, stdout = '', stderr = '', error = null, delayMs = 5 } = {}) {
  const child = new EventEmitter();
  child.stdout = new PassThrough();
  child.stderr = new PassThrough();
  child.stdinChunks = [];
  child.stdin = new PassThrough();
  child.stdin.on('data', (chunk) => child.stdinChunks.push(chunk.toString('utf8')));
  child.killed = false;
  child.kill = () => {
    child.killed = true;
  };
  setTimeout(() => {
    if (error) {
      child.emit('error', error);
      return;
    }
    if (stdout) child.stdout.write(stdout);
    child.stdout.end();
    if (stderr) child.stderr.write(stderr);
    child.stderr.end();
    child.emit('close', code, null);
  }, delayMs);
  return child;
}

const [
  configMod,
  settingsMod,
  paletteMod,
  stateMod,
  modalsMod,
  renderMod,
  ansiMod,
  tuiMod,
  bugReportMod,
] = await Promise.all([
  import('../src/config.js'),
  import('../src/tui/settings.js'),
  import('../src/tui/palette.js'),
  import('../src/tui/state.js'),
  import('../src/tui/modals.js'),
  import('../src/tui/render.js'),
  import('../src/ansi.js'),
  import('../src/tui.js'),
  import('../src/tui/bug-report.js'),
]);

const { DEFAULT_CONFIG, loadConfig, saveConfigSafe } = configMod;
const {
  SETTINGS_CATEGORIES,
  createSettingsModalState,
  getSettingsRows,
  getVisibleSettingsRows,
  handleSettingsModalKey,
} = settingsMod;
const { buildCommandPaletteItems, filterPaletteItems } = paletteMod;
const { createInitialTuiState, dismissActiveModal } = stateMod;
const { renderLogModal, renderBugReportModal } = modalsMod;
const { renderFrame } = renderMod;
const { stripAnsi, visibleLength, setColorEnabled, setIconMode, getIconMode } = ansiMod;
const { runTui } = tuiMod;
const {
  MAX_GITHUB_ISSUE_URL_CHARS,
  MAX_GITHUB_BODY_CHARS,
  isBugReportEnabled,
  buildBugReportDraft,
  buildGitHubIssueUrl,
  capBugReportBody,
  resolveSafeGhExecutable,
  resolveSafeBrowserLauncher,
  launchBrowserUrlAsync,
  checkGhCliAvailabilityAsync,
  submitBugReportViaGh,
  openBugReportInBrowser,
} = bugReportMod;

test('#206 config & settings: bugReportEnabled defaults true, persists, and toggles in Preferences', () => {
  const cfgDir = fs.mkdtempSync(path.join(ISOLATED_ROOT, 'cfg-'));
  assert.equal(DEFAULT_CONFIG.bugReportEnabled, true);
  assert.equal(loadConfig({ configDir: cfgDir }).bugReportEnabled, true);

  const savedFalse = saveConfigSafe({ bugReportEnabled: false }, { configDir: cfgDir });
  assert.equal(savedFalse.ok, true);
  assert.equal(savedFalse.config.bugReportEnabled, false);
  assert.equal(loadConfig({ configDir: cfgDir }).bugReportEnabled, false);

  // Non-boolean corrupt value falls back to default true
  const corrupt = saveConfigSafe({ bugReportEnabled: 'invalid' }, { configDir: cfgDir });
  assert.equal(corrupt.ok, true);
  assert.equal(corrupt.config.bugReportEnabled, true);

  // Preferences modal exposes bugReportEnabled under Catalog & Advanced and toggles cleanly
  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  const allRows = getSettingsRows(sm, 'Copper Slate');
  const row = allRows.find((r) => r.key === 'bugReportEnabled');
  assert.ok(row, 'Preferences must include bugReportEnabled row');
  assert.equal(row.categoryId, 'advanced');
  assert.equal(row.kind, 'boolean');
  assert.equal(row.displayValue, 'ON');

  const advIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'advanced');
  sm.categoryIdx = advIdx;
  const advRows = getVisibleSettingsRows(sm, 'Copper Slate');
  sm.selected = advRows.findIndex((r) => r.key === 'bugReportEnabled');
  const patches = [];
  handleSettingsModalKey(sm, '\r', { name: 'return' }, {
    onSavePatch: (patch) => patches.push(patch),
    onNotice: () => {},
  });
  assert.deepEqual(patches, [{ bugReportEnabled: false }]);
  assert.equal(sm.configSnapshot.bugReportEnabled, false);
  assert.equal(isBugReportEnabled({ config: { bugReportEnabled: false } }), false);
  assert.equal(isBugReportEnabled({ config: { bugReportEnabled: true } }), true);
});

test('#206 buildBugReportDraft: general, log, and item contexts strictly redact secrets, home paths, and auth paths', () => {
  const fakeHome = process.platform === 'win32' ? 'C:\\Users\\secretuser' : '/home/secretuser';
  const apiKey = ['sk', 'ant', 'api03', 'verySecretTokenValue9876543210'].join('-');
  const ghPat = ['ghp', '1234567890abcdef1234567890abcdef'].join('_');
  const jwt = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'dozjgNryP4J3jVmNHl0w5N_XgL0n3I9PlFUP0THsR8U',
  ].join('.');

  // 1. General context (Command Palette)
  const general = buildBugReportDraft({
    contextKind: 'general',
    state: {
      appVersion: '2.6.1',
      wslInfo: {
        available: true,
        distros: [
          { name: 'Ubuntu', state: 'Running', version: 2 },
          { name: 'Debian', state: 'Stopped', version: 2 },
        ],
      },
      noticeHistory: [
        { ts: Date.now(), level: 'error', text: `Failed reading ${fakeHome}/creds with Bearer ${apiKey}` },
        { ts: Date.now(), level: 'warn', text: `Token leaked: ${ghPat}` },
      ],
    },
    platform: 'win32',
    arch: 'x64',
    nodeVersion: 'v22.14.0',
    homeDir: fakeHome,
  });

  assert.equal(general.contextKind, 'general');
  assert.ok(general.body.includes('v2.6.1'));
  assert.ok(general.body.includes('win32 (x64)'));
  assert.ok(general.body.includes('v22.14.0'));
  assert.ok(/WSL.*2 distros.*1 running/i.test(general.body));
  assert.equal(general.body.includes(fakeHome), false, 'General draft must redact home dir');
  assert.equal(general.body.includes(apiKey), false, 'General draft must redact API keys');
  assert.equal(general.body.includes(ghPat), false, 'General draft must redact GitHub tokens');
  const genUrl = new URL(general.githubUrl);
  assert.equal(genUrl.protocol, 'https:');
  assert.equal(genUrl.hostname, 'github.com');
  assert.equal(genUrl.pathname, '/ookla-ariel-ride/harness-manager/issues/new');
  assert.equal(genUrl.searchParams.has('labels'), false, 'Browser issue URL must not include permission-gated labels param');

  // 2. Log modal context
  const logDraft = buildBugReportDraft({
    contextKind: 'log',
    state: { appVersion: '2.6.1', wslInfo: { available: false, distros: [] } },
    modal: {
      title: `Updating Claude from ${fakeHome}`,
      commandLabel: `npm install -g @anthropic-ai/claude-code --token=${apiKey}`,
      ok: false,
      cancelled: false,
      exitCode: 1,
      truncatedHead: false,
      lines: [
        `Authorization: Bearer ${apiKey}`,
        `JWT=${jwt}`,
        '```bash',
        `Reading ${fakeHome}/.claude/.credentials.json`,
        'ERR! EACCES permission denied',
      ],
    },
    platform: 'linux',
    arch: 'arm64',
    nodeVersion: 'v22.14.0',
    homeDir: fakeHome,
  });

  assert.equal(logDraft.contextKind, 'log');
  assert.equal(logDraft.title.includes(fakeHome), false);
  assert.equal(logDraft.title.includes(apiKey), false);
  assert.equal(logDraft.body.includes(apiKey), false);
  assert.equal(logDraft.body.includes(jwt), false);
  assert.equal(logDraft.body.includes(fakeHome), false);
  assert.ok(logDraft.body.includes('Exit Code:** 1') || logDraft.body.includes('exit code 1'));
  assert.ok(logDraft.body.includes('````text'), 'Must widen code fence when output contains triple backticks');

  // 3. Item details context (never leaks raw auth paths or secrets)
  const itemDraft = buildBugReportDraft({
    contextKind: 'item',
    tabId: 'ecosystem',
    state: { appVersion: '2.6.1', wslInfo: { available: false, distros: [] } },
    item: {
      id: 'claude-config',
      name: 'Claude Code',
      kind: 'config',
      source: `npm (${fakeHome}/bin)`,
      installedVersion: '1.2.3',
      latestVersion: '1.3.0',
      archLabel: 'arm64 (native)',
      health: 'needs-repair',
      activePath: `${fakeHome}/.claude/.credentials.json`,
      primaryPath: `${fakeHome}/.claude/.credentials.json`,
      primaryIsAuth: true,
      configFiles: [{ path: `${fakeHome}/.claude/.credentials.json`, isAuth: true }],
      env: { ANTHROPIC_API_KEY: apiKey },
    },
    platform: 'darwin',
    arch: 'arm64',
    nodeVersion: 'v22.14.0',
    homeDir: fakeHome,
  });

  assert.equal(itemDraft.contextKind, 'item');
  assert.ok(itemDraft.body.includes('claude-config'));
  assert.ok(itemDraft.body.includes('Claude Code'));
  assert.ok(itemDraft.body.includes('1.2.3'));
  assert.ok(itemDraft.body.includes('arm64 (native)'));
  assert.ok(itemDraft.body.includes('needs-repair'));
  assert.equal(itemDraft.body.includes('.credentials.json'), false, 'Item draft must never include raw auth paths');
  assert.equal(itemDraft.body.includes(fakeHome), false, 'Item draft must redact home dir');
  assert.equal(itemDraft.body.includes(apiKey), false, 'Item draft must never leak secrets');
});

test('#206 buildGitHubIssueUrl: enforces <= 6000 char cap, marks urlTruncated, and closes open fences', () => {
  const shortRes = buildGitHubIssueUrl('Bug: short', 'Short body text');
  assert.equal(shortRes.urlTruncated, false);
  assert.ok(shortRes.githubUrl.length <= MAX_GITHUB_ISSUE_URL_CHARS);
  const parsedShort = new URL(shortRes.githubUrl);
  assert.equal(parsedShort.protocol, 'https:');
  assert.equal(parsedShort.hostname, 'github.com');
  assert.equal(parsedShort.pathname, '/ookla-ariel-ride/harness-manager/issues/new');
  assert.equal(parsedShort.searchParams.has('labels'), false);
  assert.equal(parsedShort.searchParams.get('title'), 'Bug: short');
  assert.equal(parsedShort.searchParams.get('body'), 'Short body text');

  // Huge body with fenced code block must truncate cleanly within cap and close fence
  const longLines = Array.from({ length: 400 }, (_, i) => `line ${i}: failure output detail with special chars % & = ?`).join('\n');
  const hugeBody = `### Output\n\`\`\`text\n${longLines}\n\`\`\``;
  const truncManual = buildGitHubIssueUrl('Bug: oversized log', hugeBody);
  assert.equal(truncManual.urlTruncated, true);
  assert.ok(truncManual.githubUrl.length <= MAX_GITHUB_ISSUE_URL_CHARS, `Expected <= ${MAX_GITHUB_ISSUE_URL_CHARS}, got ${truncManual.githubUrl.length}`);
  const parsedManual = new URL(truncManual.githubUrl);
  assert.equal(parsedManual.hostname, 'github.com');
  const manualBodyParam = parsedManual.searchParams.get('body') || '';
  assert.match(manualBodyParam, /copy the full redacted report/i);
  assert.equal(/copied to clipboard/i.test(manualBodyParam), false, 'Default draft URL must not claim clipboard copy before copying');
  const fenceCount = (manualBodyParam.match(/^```/gm) || []).length;
  assert.equal(fenceCount % 2, 0, 'Truncated URL body must close open markdown code fences');

  const truncCopied = buildGitHubIssueUrl('Bug: oversized log', hugeBody, { clipboardCopied: true });
  assert.equal(truncCopied.urlTruncated, true);
  assert.ok(truncCopied.githubUrl.length <= MAX_GITHUB_ISSUE_URL_CHARS);
  const copiedBodyParam = new URL(truncCopied.githubUrl).searchParams.get('body') || '';
  assert.match(copiedBodyParam, /copied to clipboard/i);
});

test('#206 gh CLI helper & browser helper: safe shell:false execution, auth checks, stdin body, and bugReportEnabled guard', async () => {
  // 1. Authenticated gh check
  const spawnCalls = [];
  const authOk = await checkGhCliAvailabilityAsync({
    ghCmd: '/usr/bin/gh',
    spawn: (cmd, args, opts) => {
      spawnCalls.push({ cmd, args, opts });
      return createFakeChild({ code: 0, stdout: 'Logged in to github.com' });
    },
  });
  assert.equal(authOk.available, true);
  assert.equal(authOk.authenticated, true);
  assert.equal(spawnCalls[0].opts.shell, false);
  assert.deepEqual(spawnCalls[0].args, ['auth', 'status', '--hostname', 'github.com', '--active']);

  // 2. Unauthenticated gh check
  const authFail = await checkGhCliAvailabilityAsync({
    ghCmd: '/usr/bin/gh',
    spawn: () => createFakeChild({ code: 1, stderr: 'You are not logged into any GitHub hosts.' }),
  });
  assert.equal(authFail.available, true);
  assert.equal(authFail.authenticated, false);

  // 3. submitBugReportViaGh passes --body-file - over stdin with shell:false
  const draft = buildBugReportDraft({ contextKind: 'general', state: { appVersion: '2.6.1' } });
  let capturedSpawn = null;
  let capturedChild = null;
  const subOk = await submitBugReportViaGh(draft, {
    bugReportEnabled: true,
    ghCmd: '/usr/bin/gh',
    spawn: (cmd, args, opts) => {
      capturedSpawn = { cmd, args, opts };
      capturedChild = createFakeChild({
        code: 0,
        stdout: 'https://github.com/ookla-ariel-ride/harness-manager/issues/999\n',
      });
      return capturedChild;
    },
  });
  assert.equal(subOk.ok, true);
  const createdUrl = new URL(subOk.issueUrl);
  assert.equal(createdUrl.protocol, 'https:');
  assert.equal(createdUrl.hostname, 'github.com');
  assert.equal(createdUrl.pathname, '/ookla-ariel-ride/harness-manager/issues/999');
  assert.equal(capturedSpawn.opts.shell, false);
  assert.deepEqual(capturedSpawn.args, [
    'issue',
    'create',
    '--repo',
    'github.com/ookla-ariel-ride/harness-manager',
    '--title',
    draft.title,
    '--body-file',
    '-',
  ]);
  assert.equal(capturedChild.stdinChunks.join(''), draft.body);

  // 4. submitBugReportViaGh respects bugReportEnabled: false
  let calledDisabled = false;
  const subDisabled = await submitBugReportViaGh(draft, {
    bugReportEnabled: false,
    ghCmd: '/usr/bin/gh',
    spawn: () => {
      calledDisabled = true;
      return createFakeChild({ code: 0 });
    },
  });
  assert.equal(subDisabled.ok, false);
  assert.equal(subDisabled.disabled, true);
  assert.equal(calledDisabled, false);

  // 5. openBugReportInBrowser respects bugReportEnabled: false, copies on truncation, and falls back on browser failure
  let openedUrls = [];
  let copiedPayloads = [];
  const disabledBrowser = await openBugReportInBrowser(draft, {
    bugReportEnabled: false,
    openExternalTarget: (u) => {
      openedUrls.push(u);
      return true;
    },
    copyToClipboardAsync: async (t) => {
      copiedPayloads.push(t);
      return true;
    },
  });
  assert.equal(disabledBrowser.ok, false);
  assert.equal(disabledBrowser.disabled, true);
  assert.equal(openedUrls.length, 0);

  const truncDraft = { ...draft, urlTruncated: true };
  const truncBrowser = await openBugReportInBrowser(truncDraft, {
    bugReportEnabled: true,
    openExternalTarget: (u) => {
      openedUrls.push(u);
      return true;
    },
    copyToClipboardAsync: async (t) => {
      copiedPayloads.push(t);
      return true;
    },
  });
  assert.equal(truncBrowser.ok, true);
  assert.equal(truncBrowser.copiedFullBody, true);
  assert.equal(openedUrls.length, 1);
  assert.equal(copiedPayloads.length, 1);
  assert.equal(copiedPayloads[0], draft.body);

  // Headless browser failure falls back to copying report
  copiedPayloads = [];
  const headlessBrowser = await openBugReportInBrowser(draft, {
    bugReportEnabled: true,
    openExternalTarget: () => false,
    copyToClipboardAsync: async (t) => {
      copiedPayloads.push(t);
      return true;
    },
  });
  assert.equal(headlessBrowser.ok, false);
  assert.equal(headlessBrowser.copiedFallback, true);
  assert.equal(copiedPayloads.length, 1);

  // 6. resolveSafeGhExecutable rejects CWD-shadowed gh and resolves trusted external gh (POSIX + Windows)
  const fakePosixFs = {
    statSync: (p) => {
      if (p === '/repo/proj' || p === '/usr/bin') return { isDirectory: () => true, isFile: () => false };
      if (p === '/repo/proj/gh' || p === '/usr/bin/gh') return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync: (p) => p,
    accessSync: () => {},
  };
  const resolvedPosix = resolveSafeGhExecutable({
    platform: 'linux',
    fs: fakePosixFs,
    processCwd: '/repo/proj',
    env: { HOME: '/home/u', PATH: '/repo/proj:/usr/bin' },
  });
  assert.equal(resolvedPosix, '/usr/bin/gh', 'Must skip CWD-shadowed gh and resolve /usr/bin/gh');

  const fakeWinFs = {
    statSync: (p) => {
      const low = String(p).toLowerCase();
      if (low === 'c:\\repo\\proj' || low === 'c:\\program files\\github cli') {
        return { isDirectory: () => true, isFile: () => false };
      }
      if (low === 'c:\\repo\\proj\\gh.exe' || low === 'c:\\program files\\github cli\\gh.exe') {
        return { isDirectory: () => false, isFile: () => true };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync: (p) => p,
  };
  const resolvedWin = resolveSafeGhExecutable({
    platform: 'win32',
    fs: fakeWinFs,
    processCwd: 'C:\\repo\\proj',
    env: { USERPROFILE: 'C:\\Users\\u', PATH: 'C:\\repo\\proj;C:\\Program Files\\GitHub CLI', PATHEXT: '.EXE;.CMD' },
  });
  assert.equal(resolvedWin?.toLowerCase(), 'c:\\program files\\github cli\\gh.exe');

  // 7. Missing gh and failed gh submission return clean fallback metadata
  const missingCheck = await checkGhCliAvailabilityAsync({
    platform: 'linux',
    fs: { statSync: () => { throw new Error('ENOENT'); } },
    env: { HOME: '/home/u', PATH: '/nonexistent' },
  });
  assert.equal(missingCheck.available, false);
  assert.equal(missingCheck.authenticated, false);

  const failedSubmit = await submitBugReportViaGh(draft, {
    bugReportEnabled: true,
    ghCmd: '/usr/bin/gh',
    spawn: () => createFakeChild({ code: 1, stderr: 'HTTP 403 rate limit' }),
  });
  assert.equal(failedSubmit.ok, false);
  assert.equal(failedSubmit.fallbackSuggested, true);
  assert.match(failedSubmit.error, /403/);
});

test('#206 renderBugReportModal, renderLogModal [B], renderFrame NO_COLOR & --ascii invariants', () => {
  const draft = buildBugReportDraft({
    contextKind: 'log',
    state: { appVersion: '2.6.1' },
    modal: {
      title: 'Updating Claude',
      commandLabel: 'npm install -g @anthropic-ai/claude-code',
      ok: false,
      exitCode: 1,
      lines: Array.from({ length: 40 }, (_, i) => `Error line ${i + 1}: something broke`),
    },
  });

  const bm = {
    id: 1,
    ...draft,
    urlTruncated: true,
    bugReportEnabled: true,
    scrollOffset: 0,
    ghStatus: 'ready',
    ghCmd: '/usr/bin/gh',
    ghReason: null,
    submitting: false,
  };

  for (const [w, h] of [
    [60, 18],
    [80, 24],
    [120, 34],
  ]) {
    const meta = { maxScroll: 0 };
    const lines = renderBugReportModal(bm, w, h, { meta });
    assert.ok(lines.length <= h, `Modal height must be <= ${h}, got ${lines.length}`);
    for (const line of lines) {
      assert.equal(visibleLength(line), visibleLength(lines[0]), `Consistent modal width at ${w}x${h}`);
      assert.ok(visibleLength(line) <= w, `Modal width must be <= ${w}`);
    }
    assert.ok(meta.maxScroll > 0, `Long body must be scrollable at ${w}x${h}`);
    const plain = stripAnsi(lines.join('\n'));
    assert.ok(plain.includes('Bug Report Preview'));
    assert.ok(plain.includes('clipboard'));
  }

  // NO_COLOR + ASCII fallback check via renderFrame
  const prevIcon = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('ascii');
    const st = createInitialTuiState({ bugReportModal: bm });
    const hitMap = {};
    const frame = renderFrame(st, 80, 24, hitMap);
    assert.equal(
      /\x1b\[(?:38|48);|\x1b\[(?:3[0-7]|4[0-7]|9[0-7]|10[0-7])m/.test(frame),
      false,
      'NO_COLOR frame must not emit ANSI color SGR codes'
    );
    const plainAscii = stripAnsi(frame);
    assert.equal(
      /[^\x09\x0a\x0d\x20-\x7e]/.test(plainAscii),
      false,
      'ASCII mode frame text must be strictly 7-bit ASCII'
    );
    assert.ok(hitMap.bugReportMaxScroll > 0, 'renderFrame must populate hitMap.bugReportMaxScroll');
  } finally {
    setColorEnabled(true);
    setIconMode(prevIcon);
  }

  // renderLogModal shows [B] bug hint when finished across widths 60, 80, 110
  for (const w of [60, 80, 110]) {
    const logLines = renderLogModal(
      {
        title: 'Failed Update',
        running: false,
        done: true,
        ok: false,
        startedAt: Date.now() - 1000,
        finalElapsed: '1.0',
        lines: ['ERR! failed'],
      },
      w,
      14,
      0
    );
    for (const line of logLines) {
      assert.equal(visibleLength(line), w);
    }
    const plain = stripAnsi(logLines.join('\n'));
    assert.ok(/bug/i.test(plain), `Completed log modal at width ${w} must show bug report hint`);
  }

  // Command palette contains Report a Bug item
  const palItems = buildCommandPaletteItems(createInitialTuiState());
  const filtered = filterPaletteItems(palItems, 'report bug');
  assert.ok(filtered.some((i) => i.id === 'action:report-bug'));

  // dismissActiveModal prioritizes bugReportModal without wiping underlying detailPopup / modal
  const stackedState = createInitialTuiState({
    detailPopup: { scroll: 3 },
    bugReportModal: bm,
  });
  assert.equal(dismissActiveModal(stackedState), 'bugReport');
  assert.equal(stackedState.bugReportModal, null);
  assert.deepEqual(stackedState.detailPopup, { scroll: 3 });
});

test('#206 interactive TUI: all 3 entry points open Preview Modal, never auto-submit, support scroll/C/O/G/Esc focus restore', async () => {
  const tty = createMockTty({ cols: 110, rows: 30 });
  const openedUrls = [];
  const copiedTexts = [];
  const ghSubmits = [];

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
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          vendor: 'Anthropic',
          category: 'CLI',
          installed: true,
          installedVersion: '1.2.3',
          latestVersion: '1.3.0',
          updateStatus: 'outdated',
          source: 'npm',
          arch: 'x64',
          archLabel: 'x64 (native)',
          health: 'ok',
          activePath: path.join(ISOLATED_HOME, '.claude', '.credentials.json'),
        },
      ],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true }),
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
        ghSubmits.push(draft);
        return {
          ok: true,
          issueUrl: 'https://github.com/ookla-ariel-ride/harness-manager/issues/555',
        };
      },
    },
  });

  try {
    // 1. Entry point 1: Command Palette (Ctrl+K) -> Report a Bug -> Enter opens preview modal (never auto-submits)
    await sendKey(tty.stdin, '\x0b', 40); // Ctrl+K
    assert.ok(ctl.state.paletteModal, 'Ctrl+K must open Command Palette');
    await sendKey(tty.stdin, 'Report a Bug', 40);
    await sendKey(tty.stdin, '\r', 60);
    assert.equal(ctl.state.paletteModal, null);
    assert.ok(ctl.state.bugReportModal, 'Command Palette entry must open bugReportModal preview');
    assert.equal(ctl.state.bugReportModal.contextKind, 'general');
    assert.equal(openedUrls.length, 0, 'Preview modal must NEVER auto-submit to browser');
    assert.equal(ghSubmits.length, 0, 'Preview modal must NEVER auto-submit via gh');

    // General context disables direct [G] submission and instructs user to open in browser to add details
    assert.equal(ctl.state.bugReportModal.ghStatus, 'browser-only');
    await sendKey(tty.stdin, 'g', 40);
    assert.equal(ghSubmits.length, 0, 'General context must NOT allow direct [G] submission of blank boilerplate');
    assert.match(ctl.state.bugReportModal.statusMessage || '', /open in browser/i);

    // [C] copies full redacted Markdown report
    await sendKey(tty.stdin, 'c', 50);
    assert.equal(
      await waitFor(() => copiedTexts.length === 1),
      true,
      '[C] must copy full redacted bug report to clipboard'
    );
    assert.equal(copiedTexts[0], ctl.state.bugReportModal.body);

    // [O] opens pre-filled GitHub issue URL in browser
    await sendKey(tty.stdin, 'o', 50);
    assert.equal(openedUrls.length, 1, '[O] must open pre-filled GitHub issue URL');
    const openedParsed = new URL(openedUrls[0]);
    assert.equal(openedParsed.hostname, 'github.com');
    assert.equal(openedParsed.pathname, '/ookla-ariel-ride/harness-manager/issues/new');
    assert.equal(openedParsed.searchParams.has('labels'), false);
    await sendEsc(tty.stdin, () => ctl.state.bugReportModal === null);

    // 2. Entry point 2: Item Details Popup (Space) -> [B] opens item bug preview -> [G] submits -> Esc restores detailPopup
    await sendKey(tty.stdin, ' ', 40);
    assert.ok(ctl.state.detailPopup, 'Space must open detailPopup');
    ctl.state.detailPopup.scroll = 2;
    await sendKey(tty.stdin, 'B', 50);
    assert.ok(ctl.state.bugReportModal, '[B] in detailPopup must open bugReportModal');
    assert.equal(ctl.state.bugReportModal.contextKind, 'item');
    assert.equal(ctl.state.bugReportModal.body.includes('.credentials.json'), false);
    assert.equal(
      await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'ready'),
      true,
      'Async gh availability check should mark item modal ready'
    );
    // [G] submits item report via gh CLI and closes modal on success, restoring detailPopup underneath
    await sendKey(tty.stdin, 'g', 60);
    assert.equal(
      await waitFor(() => ghSubmits.length === 1 && ctl.state.bugReportModal === null),
      true,
      '[G] must submit item report via gh CLI and close modal on success'
    );
    assert.ok(ctl.state.detailPopup, 'Closing item bugReportModal must restore detailPopup underneath');
    assert.equal(ctl.state.detailPopup.scroll, 2, 'Restored detailPopup must keep its scroll offset');
    await sendEsc(tty.stdin, () => ctl.state.detailPopup === null);

    // 3. Entry point 3: Completed/failed Log Modal -> [B] opens log bug preview -> scroll -> Esc restores modal
    ctl.state.modal = {
      title: 'Updating Claude Code',
      commandLabel: 'npm install -g @anthropic-ai/claude-code',
      running: false,
      done: true,
      ok: false,
      cancelled: false,
      exitCode: 1,
      startedAt: Date.now() - 1000,
      lastOutputAt: Date.now(),
      finalElapsed: '1.0',
      follow: false,
      scrollOffset: 3,
      lines: Array.from({ length: 45 }, (_, i) => `log line ${i + 1}: failure detail`),
    };
    ctl.render();
    await sendKey(tty.stdin, 'B', 50);
    assert.ok(ctl.state.bugReportModal, '[B] in finished log modal must open bugReportModal');
    assert.equal(ctl.state.bugReportModal.contextKind, 'log');

    // Scroll down/up inside preview modal
    await sendKey(tty.stdin, '\x1b[B', 35); // Down arrow
    assert.ok(ctl.state.bugReportModal.scrollOffset >= 1, 'Down arrow must scroll bugReportModal');
    await sendKey(tty.stdin, '\x1b[6~', 35); // PageDown
    assert.ok(ctl.state.bugReportModal.scrollOffset > 1, 'PageDown must scroll bugReportModal further');
    await sendKey(tty.stdin, '\x1b[A', 35); // Up arrow
    const afterUp = ctl.state.bugReportModal.scrollOffset;
    await sendKey(tty.stdin, '\x1b[5~', 35); // PageUp
    assert.ok(ctl.state.bugReportModal.scrollOffset <= afterUp, 'PageUp must scroll up');

    // Esc closes bugReportModal and restores log modal underneath intact
    await sendEsc(tty.stdin, () => ctl.state.bugReportModal === null);
    assert.equal(ctl.state.bugReportModal, null);
    assert.ok(ctl.state.modal, 'Esc from log bugReportModal must restore log modal underneath');
    assert.equal(ctl.state.modal.scrollOffset, 3);
  } finally {
    ctl.exit(0);
  }
});

test('#206 interactive TUI: bugReportEnabled=false blocks outbound browser/gh while still allowing [C] copy', async () => {
  const tty = createMockTty({ cols: 100, rows: 28 });
  const openedUrls = [];
  const copiedTexts = [];
  let ghCalled = false;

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
      config: { ...DEFAULT_CONFIG, bugReportEnabled: false },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: false }),
      openExternalTarget: (url) => {
        openedUrls.push(url);
        return true;
      },
      copyToClipboardAsync: async (text) => {
        copiedTexts.push(text);
        return true;
      },
      checkGhCliAvailability: async () => {
        ghCalled = true;
        return { available: true, authenticated: true, ghCmd: '/usr/bin/gh', reason: null };
      },
      submitBugReportViaGh: async () => {
        ghCalled = true;
        return { ok: true, issueUrl: 'https://github.com/ookla-ariel-ride/harness-manager/issues/1' };
      },
    },
  });

  try {
    await sendKey(tty.stdin, '\x0b', 40);
    await sendKey(tty.stdin, 'Report a Bug', 40);
    await sendKey(tty.stdin, '\r', 50);
    assert.ok(ctl.state.bugReportModal);
    assert.equal(ctl.state.bugReportModal.bugReportEnabled, false);
    assert.equal(ghCalled, false, 'Disabled preference must skip outbound gh availability probe');

    await sendKey(tty.stdin, 'o', 40);
    await sendKey(tty.stdin, 'g', 40);
    assert.equal(openedUrls.length, 0, 'Disabled preference must block browser launch');
    assert.equal(ghCalled, false, 'Disabled preference must block gh submission');

    await sendKey(tty.stdin, 'c', 50);
    assert.equal(await waitFor(() => copiedTexts.length === 1), true, 'Copy must still work when outbound reporting is disabled');
    await sendEsc(tty.stdin, () => ctl.state.bugReportModal === null);
    assert.equal(ctl.state.bugReportModal, null);
  } finally {
    ctl.exit(0);
  }
});

test('#206 review fixes (#1-#5, #10-#11): checkout-safe browser launcher, async failure fallback, copy-outcome URL note, no key leak, 60k body cap, WSL detection', async () => {
  // #1: Checkout-safe browser launcher resolution across Linux, WSL, macOS, Windows
  const sampleUrl = 'https://github.com/ookla-ariel-ride/harness-manager/issues/new?title=test&body=ok';
  const linuxFs = {
    statSync: (p) => {
      if (p === '/repo/proj' || p === '/usr/bin') return { isDirectory: () => true, isFile: () => false };
      if (p === '/repo/proj/xdg-open' || p === '/usr/bin/xdg-open') return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync: (p) => p,
    accessSync: () => {},
  };
  const linuxLauncher = resolveSafeBrowserLauncher(sampleUrl, {
    platform: 'linux',
    isWsl: false,
    fs: linuxFs,
    processCwd: '/repo/proj',
    env: { HOME: '/home/u', PATH: '/repo/proj:/usr/bin' },
  });
  assert.equal(linuxLauncher?.cmd, '/usr/bin/xdg-open', 'Linux launcher must exclude CWD-shadowed xdg-open');

  const wslFs = {
    statSync: (p) => {
      if (p === '/repo/proj' || p === '/usr/bin') return { isDirectory: () => true, isFile: () => false };
      if (p === '/repo/proj/wslview' || p === '/usr/bin/wslview') return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    realpathSync: (p) => p,
    accessSync: () => {},
  };
  const wslLauncher = resolveSafeBrowserLauncher(sampleUrl, {
    platform: 'linux',
    isWsl: true,
    fs: wslFs,
    processCwd: '/repo/proj',
    env: { HOME: '/home/u', PATH: '/repo/proj:/usr/bin' },
  });
  assert.equal(wslLauncher?.cmd, '/usr/bin/wslview', 'WSL launcher must exclude CWD-shadowed wslview');

  const macFs = {
    statSync: (p) => {
      if (p === '/usr/bin/open') return { isDirectory: () => false, isFile: () => true };
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    accessSync: () => {},
  };
  const macLauncher = resolveSafeBrowserLauncher(sampleUrl, { platform: 'darwin', fs: macFs });
  assert.equal(macLauncher?.cmd, '/usr/bin/open');

  const winFs = {
    statSync: (p) => {
      if (String(p).toLowerCase() === 'c:\\windows\\system32\\rundll32.exe') {
        return { isDirectory: () => false, isFile: () => true };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
  const winLauncher = resolveSafeBrowserLauncher(sampleUrl, {
    platform: 'win32',
    fs: winFs,
    env: { SystemRoot: 'C:\\Windows' },
  });
  assert.equal(winLauncher?.cmd.toLowerCase(), 'c:\\windows\\system32\\rundll32.exe');
  assert.equal(winLauncher?.args[0], 'url.dll,FileProtocolHandler');

  // #2: When URL is truncated and clipboard copy fails, URL note must NOT claim body was copied to clipboard
  const hugeLines = Array.from({ length: 300 }, (_, i) => `Line ${i}: verbose diagnostic details % & = ?`).join('\n');
  const hugeDraft = buildBugReportDraft({
    contextKind: 'log',
    state: { appVersion: '2.6.1' },
    modal: { title: 'Big Failure', ok: false, exitCode: 1, lines: hugeLines },
  });
  assert.equal(hugeDraft.urlTruncated, true);
  let openedUrlOnCopyFail = null;
  const copyFailRes = await openBugReportInBrowser(hugeDraft, {
    bugReportEnabled: true,
    copyToClipboardAsync: async () => false,
    openExternalTarget: (u) => {
      openedUrlOnCopyFail = u;
      return true;
    },
  });
  assert.equal(copyFailRes.ok, true);
  assert.equal(copyFailRes.copiedFullBody, false);
  const failBodyParam = new URL(openedUrlOnCopyFail).searchParams.get('body') || '';
  assert.equal(/copied to clipboard/i.test(failBodyParam), false, 'Must never tell user to paste when clipboard copy failed');
  assert.match(failBodyParam, /copy the full redacted report/i);

  // #5: Async browser launcher failure (error event and fast non-zero exit) triggers clipboard fallback
  const fallbackCopies = [];
  const asyncErrRes = await openBugReportInBrowser(
    buildBugReportDraft({ contextKind: 'general', state: { appVersion: '2.6.1' } }),
    {
      bugReportEnabled: true,
      launcher: { cmd: '/usr/bin/xdg-open', args: [sampleUrl], windowsHide: true },
      launchGraceMs: 80,
      spawn: () => createFakeChild({ error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), delayMs: 5 }),
      copyToClipboardAsync: async (t) => {
        fallbackCopies.push(t);
        return true;
      },
    }
  );
  assert.equal(asyncErrRes.ok, false);
  assert.equal(asyncErrRes.copiedFallback, true);
  assert.equal(fallbackCopies.length, 1);

  const nonZeroExitRes = await launchBrowserUrlAsync(sampleUrl, {
    launcher: { cmd: '/usr/bin/xdg-open', args: [sampleUrl], windowsHide: true },
    launchGraceMs: 80,
    spawn: () => createFakeChild({ code: 4, delayMs: 5 }),
  });
  assert.equal(nonZeroExitRes.ok, false);
  assert.match(nonZeroExitRes.error || '', /exit code 4/);

  // #3: Exclude internal `it.key` (which may contain local project/config paths on ungrouped MCP rows)
  const mcpItemDraft = buildBugReportDraft({
    contextKind: 'item',
    tabId: 'ecosystem',
    state: { appVersion: '2.6.1' },
    item: {
      key: 'mcp:claude:/srv/private-org/client-repo/.mcp.json:github',
      name: 'github',
      kind: 'mcp',
      source: 'Claude Code',
    },
  });
  assert.equal(mcpItemDraft.body.includes('private-org'), false, 'Internal it.key must never leak into item bug report');
  assert.equal(mcpItemDraft.body.includes('- **ID:**'), false, 'Must omit ID field when item has no explicit public ID');

  // #10 & Round 3 #4: Cap oversized log output <= MAX_GITHUB_BODY_CHARS while preserving final error tail & closing fences
  const giantLine = 'X'.repeat(2000);
  const giantDraft = buildBugReportDraft({
    contextKind: 'log',
    state: { appVersion: '2.6.1' },
    modal: {
      title: 'Giant Output',
      ok: false,
      exitCode: 1,
      lines: [
        ...Array.from({ length: 50 }, (_, i) => `row-${i}: ${giantLine}`),
        'FATAL_TAIL_SENTINEL: EACCES final failure line must survive',
      ],
    },
  });
  assert.equal(giantDraft.bodyTruncated, true);
  assert.ok(giantDraft.body.length <= MAX_GITHUB_BODY_CHARS, `Body length ${giantDraft.body.length} must be <= ${MAX_GITHUB_BODY_CHARS}`);
  assert.ok(giantDraft.body.includes('... (earlier log lines omitted)'), 'Oversized log must prepend omitted-earlier-lines marker');
  assert.ok(
    giantDraft.body.includes('FATAL_TAIL_SENTINEL: EACCES final failure line must survive'),
    'Oversized log must preserve final failure line at the tail'
  );
  const giantFences = (giantDraft.body.match(/^`{3,}/gm) || []).length;
  assert.equal(giantFences % 2, 0, 'Capped body must close open markdown fences');
  const cappedDirect = capBugReportBody('```text\n' + 'Y'.repeat(1000) + '\n```', 400);
  assert.equal(cappedDirect.bodyTruncated, true);
  assert.match(cappedDirect.body, /65,536/);
  assert.equal(capBugReportBody('short', 500).bodyTruncated, false);

  // #11: Identify reports generated inside WSL instead of WSL: N/A
  const wslDraft = buildBugReportDraft({
    contextKind: 'general',
    state: { appVersion: '2.6.1' },
    platform: 'linux',
    isWsl: true,
    wslDistro: 'Ubuntu-24.04',
  });
  assert.ok(wslDraft.body.includes('Running inside WSL (Ubuntu-24.04)'), `Expected WSL distro label, got:\n${wslDraft.body}`);
  const wslGenericDraft = buildBugReportDraft({
    contextKind: 'general',
    state: { appVersion: '2.6.1' },
    platform: 'linux',
    isWsl: true,
    wslDistro: '../weird path',
  });
  assert.ok(wslGenericDraft.body.includes('- **WSL:** Running inside WSL'));
});

test('#206 review fixes (#6-#9): abort gh on teardown, guard browser open on dismiss/double-trigger, mouse isolation, visible status banner', async () => {
  const tty = createMockTty({ cols: 100, rows: 28 });
  let openedCount = 0;
  let resolveSlowCopy = null;
  let ghAbortObserved = false;
  let ghCallCount = 0;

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
        title: 'Failed Build',
        commandLabel: 'npm test',
        running: false,
        done: true,
        ok: false,
        cancelled: false,
        exitCode: 1,
        startedAt: Date.now() - 1000,
        lastOutputAt: Date.now(),
        finalElapsed: '1.0',
        follow: false,
        scrollOffset: 5,
        lines: Array.from({ length: 120 }, (_, i) => `err line ${i + 1}: ${'A'.repeat(90)}`),
      },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true }),
      openExternalTarget: () => {
        openedCount += 1;
        return true;
      },
      copyToClipboardAsync: async (_text, { signal } = {}) =>
        new Promise((resolve) => {
          if (signal?.aborted) {
            resolve(false);
            return;
          }
          resolveSlowCopy = () => resolve(true);
          signal?.addEventListener?.('abort', () => resolve(false), { once: true });
        }),
      checkGhCliAvailability: async () => ({
        available: true,
        authenticated: true,
        ghCmd: '/usr/bin/gh',
        reason: null,
      }),
      submitBugReportViaGh: async (_draft, { signal } = {}) => {
        ghCallCount += 1;
        if (ghCallCount === 1) {
          return { ok: false, error: 'HTTP 500 upstream error', fallbackSuggested: true };
        }
        return new Promise((resolve) => {
          signal?.addEventListener?.(
            'abort',
            () => {
              ghAbortObserved = true;
              resolve({ ok: false, aborted: true, error: 'Cancelled' });
            },
            { once: true }
          );
        });
      },
    },
  });

  try {
    // Open bugReportModal stacked above finished log modal
    await sendKey(tty.stdin, 'B', 50);
    assert.ok(ctl.state.bugReportModal);
    assert.equal(ctl.state.bugReportModal.urlTruncated, true);
    assert.equal(await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'ready'), true);

    // #8: Mouse wheel scrolls bugReportModal without scrolling underlying log modal; click does NOT dismiss
    const beforeModalScroll = ctl.state.modal.scrollOffset;
    tty.stdin.write('\x1b[<65;50;12M'); // wheel down
    await flush(35);
    assert.ok(ctl.state.bugReportModal.scrollOffset > 0, 'Wheel down must scroll bugReportModal');
    assert.equal(ctl.state.modal.scrollOffset, beforeModalScroll, 'Underlying log modal scroll must stay untouched');
    tty.stdin.write('\x1b[<0;2;2M'); // left click outside
    await flush(35);
    assert.ok(ctl.state.bugReportModal, 'Click outside must not dismiss bugReportModal or leak to underlying modal');

    // #9: Failed gh submission renders visible statusMessage inside open preview modal
    await sendKey(tty.stdin, 'g', 60);
    assert.equal(
      await waitFor(() => Boolean(ctl.state.bugReportModal?.statusMessage)),
      true,
      'Failed gh submit must record visible statusMessage on open modal'
    );
    assert.equal(ctl.state.bugReportModal.statusKind, 'error');
    const renderedWithErr = stripAnsi(renderFrame(ctl.state, 100, 28));
    assert.match(renderedWithErr, /gh issue create failed/i, 'Error status must render visibly inside preview modal');

    // #7: Pending browser open ignores duplicate O presses and does NOT open browser if dismissed via Esc mid-copy
    await sendKey(tty.stdin, 'o', 30);
    assert.equal(ctl.state.bugReportModal.submitting, true);
    await sendKey(tty.stdin, 'o', 25); // duplicate trigger must be ignored
    await sendEsc(tty.stdin, () => ctl.state.bugReportModal === null);
    resolveSlowCopy?.();
    await flush(40);
    assert.equal(openedCount, 0, 'Browser must NOT open if modal was dismissed before clipboard copy finished');

    // #6: Re-open modal, start in-flight gh submission (2nd call hangs until aborted), and exit TUI -> must abort gh
    await sendKey(tty.stdin, 'B', 50);
    assert.equal(await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'ready'), true);
    await sendKey(tty.stdin, 'g', 40);
    assert.equal(ctl.state.bugReportModal.submitting, true);
    ctl.exit(0);
    assert.equal(await waitFor(() => ghAbortObserved === true), true, 'TUI teardown must abort in-flight gh submission');
  } finally {
    ctl.exit(0);
  }
});

test('#206 round 2 review fixes: non-Latin --ascii preservation, gh auth/submit timeouts, serialized clipboard queue, and general [G] guard', async () => {
  // #3: --ascii preserves non-Latin report text faithfully (never mangles to '?') while keeping ASCII borders
  const prevIcon = getIconMode();
  try {
    setIconMode('ascii');
    const unicodeModal = {
      id: 1,
      contextKind: 'log',
      title: 'Bug: café エラー',
      body: 'エラー: 日本語ファイル名が見つかりません (café)',
      githubUrl: 'https://github.com/ookla-ariel-ride/harness-manager/issues/new?title=test&body=test',
      urlTruncated: false,
      bugReportEnabled: true,
      scrollOffset: 0,
      ghStatus: 'ready',
      submitting: false,
    };
    const lines = renderBugReportModal(unicodeModal, 80, 18);
    const plain = stripAnsi(lines.join('\n'));
    assert.ok(plain.includes('エラー'), 'Non-Latin body text must not be mangled into ? in --ascii mode');
    assert.ok(plain.includes('café'), 'Accented characters must be preserved in --ascii mode');
    assert.ok(stripAnsi(lines[0]).startsWith('+'), 'Modal border chrome must remain ASCII in --ascii mode');
    for (const l of lines) {
      assert.equal(visibleLength(l), visibleLength(lines[0]), 'Wide CJK rows must stay width-aligned');
    }
  } finally {
    setIconMode(prevIcon);
  }

  // #4: checkGhCliAvailabilityAsync distinguishes timeout from unauthenticated
  const hangingChild = () => {
    const child = new EventEmitter();
    child.stdout = new PassThrough();
    child.stderr = new PassThrough();
    child.stdin = new PassThrough();
    child.kill = () => {};
    return child;
  };
  const authTimeoutRes = await checkGhCliAvailabilityAsync({
    ghCmd: '/usr/bin/gh',
    timeoutMs: 25,
    spawn: hangingChild,
  });
  assert.equal(authTimeoutRes.available, false);
  assert.equal(authTimeoutRes.authenticated, false);
  assert.equal(authTimeoutRes.timedOut, true);
  assert.equal(authTimeoutRes.reason, 'timeout');
  assert.match(authTimeoutRes.message || '', /timed out.*retry/i);

  // #5: submitBugReportViaGh propagates timedOut with duplicate-avoidance guidance
  const submitTimeoutRes = await submitBugReportViaGh(
    buildBugReportDraft({ contextKind: 'log', modal: { title: 'Fail', ok: false, exitCode: 1, lines: ['err'] } }),
    {
      bugReportEnabled: true,
      ghCmd: '/usr/bin/gh',
      timeoutMs: 25,
      spawn: hangingChild,
    }
  );
  assert.equal(submitTimeoutRes.ok, false);
  assert.equal(submitTimeoutRes.timedOut, true);
  assert.equal(submitTimeoutRes.fallbackSuggested, false);
  assert.match(submitTimeoutRes.error || '', /check existing github issues.*duplicates/i);

  // #2 & #4 & #5 in interactive TUI: serialized clipboardRunner + timeout retry + submit timeout message
  const tty = createMockTty({ cols: 104, rows: 28 });
  const clipboardLog = [];
  let releaseFirstCopy = null;
  let copyCalls = 0;
  let ghCheckCalls = 0;
  const openedUrls = [];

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
        title: 'Log Timeout Test',
        commandLabel: 'npm run build',
        running: false,
        done: true,
        ok: false,
        cancelled: false,
        exitCode: 1,
        startedAt: Date.now() - 500,
        lastOutputAt: Date.now(),
        finalElapsed: '0.5',
        follow: false,
        scrollOffset: 0,
        lines: Array.from({ length: 120 }, (_, i) => `output line ${i + 1}: ${'Z'.repeat(80)}`),
      },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true }),
      openExternalTarget: (u) => {
        openedUrls.push(u);
        return true;
      },
      copyToClipboardAsync: async (text) => {
        copyCalls += 1;
        const callNo = copyCalls;
        if (callNo === 1) {
          await new Promise((resolve) => {
            releaseFirstCopy = resolve;
          });
        }
        clipboardLog.push({ callNo, text });
        return true;
      },
      checkGhCliAvailability: async () => {
        ghCheckCalls += 1;
        if (ghCheckCalls === 1) {
          return {
            available: false,
            authenticated: false,
            timedOut: true,
            ghCmd: '/usr/bin/gh',
            reason: 'timeout',
            message: 'GitHub CLI auth check timed out — press [G] to retry or [O] for browser.',
          };
        }
        return { available: true, authenticated: true, ghCmd: '/usr/bin/gh', reason: null };
      },
      submitBugReportViaGh: async () => ({
        ok: false,
        timedOut: true,
        error: 'Submission timed out — check existing GitHub issues before retrying to avoid duplicates',
        fallbackSuggested: false,
      }),
    },
  });

  try {
    // Start an earlier slow clipboard copy from the log modal via [c]
    await sendKey(tty.stdin, 'c', 30);
    assert.equal(copyCalls, 1, 'Log modal [c] must start first clipboard copy');

    // Open bugReportModal while first copy is still running
    await sendKey(tty.stdin, 'B', 50);
    assert.ok(ctl.state.bugReportModal);
    assert.equal(await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'timeout'), true);

    // Trigger [O] (truncated URL -> enqueues report copy on the SAME clipboardRunner queue)
    await sendKey(tty.stdin, 'o', 30);
    // Release the older slow copy; serialized queue must finish call 1 BEFORE call 2 writes the report!
    releaseFirstCopy?.();
    assert.equal(await waitFor(() => openedUrls.length === 1 && clipboardLog.length === 2), true);
    assert.equal(clipboardLog[0].callNo, 1);
    assert.equal(clipboardLog[1].callNo, 2);
    assert.equal(clipboardLog[1].text, ctl.state.bugReportModal.body, 'Bug report copy must be serialized AFTER older copy');

    // Pressing [G] while ghStatus === 'timeout' retries availability check and becomes ready
    await sendKey(tty.stdin, 'g', 50);
    assert.equal(await waitFor(() => ctl.state.bugReportModal?.ghStatus === 'ready'), true);
    assert.equal(ghCheckCalls, 2);

    // Pressing [G] once ready runs submitBugReportViaGh, which times out and displays duplicate-avoidance warning
    await sendKey(tty.stdin, 'g', 60);
    assert.equal(
      await waitFor(() => /check existing github issues/i.test(ctl.state.bugReportModal?.statusMessage || '')),
      true,
      'Timed-out gh submit must display duplicate-avoidance warning instead of opening browser'
    );
    assert.equal(ctl.state.bugReportModal.statusKind, 'warn');
  } finally {
    ctl.exit(0);
  }
});

test('#206 round 3 review fixes: macOS case-insensitive (dev, ino) CWD exclusion, Esc abort prevents queued clipboard write, gh --active fallback', async () => {
  // #1: Case-insensitive macOS volume alias sharing (dev, ino) with checkout must be excluded
  const dirInodes = new Map([
    ['/', { dev: 16777220, ino: 2, isDir: true }],
    ['/users', { dev: 16777220, ino: 10, isDir: true }],
    ['/users/dev', { dev: 16777220, ino: 20, isDir: true }],
    ['/users/dev/myrepo', { dev: 16777220, ino: 300, isDir: true }],
    ['/users/dev/myrepo/bin', { dev: 16777220, ino: 301, isDir: true }],
    ['/users/dev/myrepo/bin/gh', { dev: 16777220, ino: 302, isDir: false }],
    ['/usr', { dev: 16777220, ino: 40, isDir: true }],
    ['/usr/local', { dev: 16777220, ino: 41, isDir: true }],
    ['/usr/local/bin', { dev: 16777220, ino: 42, isDir: true }],
    ['/usr/local/bin/gh', { dev: 16777220, ino: 43, isDir: false }],
  ]);
  const caseInsensitiveMacFs = {
    statSync: (p) => {
      const entry = dirInodes.get(String(p).toLowerCase());
      if (!entry) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return {
        dev: entry.dev,
        ino: entry.ino,
        isDirectory: () => entry.isDir,
        isFile: () => !entry.isDir,
      };
    },
    // Simulate realpathSync returning the differently-cased alias unchanged (as happens on some volumes/mocks)
    realpathSync: (p) => p,
    accessSync: () => {},
  };
  const resolvedMacGh = resolveSafeGhExecutable({
    platform: 'darwin',
    fs: caseInsensitiveMacFs,
    processCwd: '/Users/dev/MyRepo',
    env: { HOME: '/Users/dev', PATH: '/Users/dev/MYREPO/bin:/usr/local/bin' },
  });
  assert.equal(
    resolvedMacGh,
    '/usr/local/bin/gh',
    'Case-insensitive PATH alias sharing checkout (dev, ino) must be rejected in favor of /usr/local/bin/gh'
  );

  // #3: checkGhCliAvailabilityAsync uses --active and falls back once when older gh rejects --active
  const activeFallbackCalls = [];
  const fallbackRes = await checkGhCliAvailabilityAsync({
    ghCmd: '/usr/bin/gh',
    spawn: (_cmd, args) => {
      activeFallbackCalls.push(args);
      if (args.includes('--active')) {
        return createFakeChild({ code: 1, stderr: 'unknown flag: --active\n' });
      }
      return createFakeChild({ code: 0, stdout: 'Logged in to github.com\n' });
    },
  });
  assert.equal(fallbackRes.available, true);
  assert.equal(fallbackRes.authenticated, true);
  assert.deepEqual(activeFallbackCalls, [
    ['auth', 'status', '--hostname', 'github.com', '--active'],
    ['auth', 'status', '--hostname', 'github.com'],
  ]);

  // #2: Dismissing via Esc while a bug-report clipboard copy is still queued behind an earlier copy
  // must prevent the aborted report job from executing and overwriting the clipboard
  const tty = createMockTty({ cols: 100, rows: 28 });
  const writtenClipboardPayloads = [];
  let releaseBlockerCopy = null;
  let openedCount = 0;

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
        title: 'Queued Copy Abort Test',
        commandLabel: 'npm test',
        running: false,
        done: true,
        ok: false,
        cancelled: false,
        exitCode: 1,
        startedAt: Date.now() - 500,
        lastOutputAt: Date.now(),
        finalElapsed: '0.5',
        follow: false,
        scrollOffset: 0,
        lines: Array.from({ length: 120 }, (_, i) => `queued line ${i + 1}: ${'Q'.repeat(80)}`),
      },
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, bugReportEnabled: true }),
      openExternalTarget: () => {
        openedCount += 1;
        return true;
      },
      copyToClipboardAsync: async (text) => {
        if (writtenClipboardPayloads.length === 0) {
          await new Promise((resolve) => {
            releaseBlockerCopy = resolve;
          });
        }
        writtenClipboardPayloads.push(text);
        return true;
      },
      checkGhCliAvailability: async () => ({
        available: true,
        authenticated: true,
        ghCmd: '/usr/bin/gh',
        reason: null,
      }),
    },
  });

  try {
    // 1. Trigger a slow clipboard copy from the log modal ([c]) to occupy clipboardRunner
    await sendKey(tty.stdin, 'c', 30);
    assert.ok(releaseBlockerCopy, 'First clipboard copy must be in flight');

    // 2. Open bugReportModal (truncated URL) and press [O] so report copy queues behind the in-flight copy
    await sendKey(tty.stdin, 'B', 40);
    assert.ok(ctl.state.bugReportModal?.urlTruncated);
    await sendKey(tty.stdin, 'o', 30);
    assert.equal(ctl.state.bugReportModal.submitting, true);

    // 3. Dismiss bugReportModal via Esc BEFORE the first copy finishes
    await sendEsc(tty.stdin, () => ctl.state.bugReportModal === null);
    assert.equal(ctl.state.bugReportModal, null);

    // 4. Release the first copy and verify the aborted queued report copy NEVER ran
    releaseBlockerCopy();
    await flush(60);
    assert.equal(writtenClipboardPayloads.length, 1, 'Aborted queued report copy must not overwrite clipboard');
    assert.equal(openedCount, 0, 'Dismissed modal must not launch browser');
  } finally {
    ctl.exit(0);
  }
});
