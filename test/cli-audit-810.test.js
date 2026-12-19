// Regression tests for v2.14.0 pre-release CLI & Node.js audit findings (#810).
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-810-cli-'));
const ISOLATED_HOME = path.join(ROOT, 'home');
const PROCESS_CONFIG = path.join(ROOT, 'process-config');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });
fs.mkdirSync(PROCESS_CONFIG, { recursive: true });

const ENV_KEYS = ['HOME', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_CACHE_HOME', 'HM_CONFIG_DIR', 'HM_CACHE_DIR', 'HM_OFFLINE', 'NO_COLOR', 'FORCE_COLOR'];
const SAVED_ENV = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
Object.assign(process.env, {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  APPDATA: ROOT,
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: path.join(ROOT, 'cache'),
  HM_CONFIG_DIR: PROCESS_CONFIG,
  HM_CACHE_DIR: path.join(ROOT, 'cache'),
});
delete process.env.HM_OFFLINE;
delete process.env.NO_COLOR;
delete process.env.FORCE_COLOR;

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ROOT);
});

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

const journal = await import('../src/error-journal.js');
const { isOfflineError } = await import('../src/error-upload.js');
const { cmdErrors } = await import('../src/cli/errors.js');
const { cmdShell } = await import('../src/cli/shell.js');
const { handleBlockedInstallScriptsCli } = await import('../src/cli/packages.js');
const shared = await import('../src/cli/shared.js');
const { analyzeStartup } = await import('../src/cli/dispatch.js');
const { setStreamColorEnabled, isColorEnabled, isStderrColorEnabled, stripAnsi } = await import('../src/ansi.js');

let seq = 0;
function freshDir() {
  const dir = path.join(ROOT, `cfg-${++seq}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

function seed(dir, specs) {
  for (const s of specs) {
    const err = Object.assign(new Error(s.message), s.code ? { code: s.code } : {});
    journal.recordError(err, { configDir: dir, subcommand: s.subcommand || 'status' });
  }
  return journal.readErrorJournal({ configDir: dir }).entries;
}

function ctxFor(positional, flags = [], extra = {}) {
  return {
    positional,
    flags: new Set(flags),
    signal: null,
    noInput: false,
    stdin: { isTTY: false },
    stderr: { isTTY: false },
    ...extra,
  };
}

function ghDeps(dir, extra = {}) {
  const submitted = [];
  let n = 8100;
  return {
    submitted,
    deps: {
      configDir: dir,
      env: {},
      config: { bugReportEnabled: true },
      checkGh: async () => ({ available: true, authenticated: true, ghCmd: 'gh' }),
      runGh: async (args) => (args[1] === 'list' ? { ok: true, stdout: '[]' } : { ok: false, stdout: '' }),
      submit: async (draft) => {
        submitted.push(draft);
        return { ok: true, issueUrl: `https://github.com/littledog-inds/harness-mgr/issues/${++n}` };
      },
      ...extra,
    },
  };
}

async function capture(fn) {
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  const origOutWrite = process.stdout.write;
  const origErrWrite = process.stderr.write;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  process.stdout.write = /** @type {any} */ ((chunk) => {
    out.push(String(chunk));
    return true;
  });
  process.stderr.write = /** @type {any} */ ((chunk) => {
    err.push(String(chunk));
    return true;
  });
  const prevExit = process.exitCode;
  process.exitCode = 0;
  let thrown = null;
  try {
    await fn();
  } catch (e) {
    thrown = e;
  } finally {
    process.exitCode = prevExit;
    console.log = origLog;
    console.error = origErr;
    process.stdout.write = origOutWrite;
    process.stderr.write = origErrWrite;
  }
  return { stdout: out.join('\n'), stderr: err.join('\n'), thrown };
}

// 1. hm errors upload --dismiss-offline defers mutation until after validation & confirmation, and checks patch ok
test('#810 (1): hm errors upload --dismiss-offline does not mutate journal when validation or confirmation fails', async () => {
  const dir = freshDir();
  seed(dir, [
    { message: 'getaddrinfo ENOTFOUND registry.npmjs.org', code: 'ENOTFOUND' },
    { message: 'real defect', code: 'EREAL' },
  ]);
  const stateOfOffline = () => journal.readErrorJournal({ configDir: dir }).entries.find((e) => e.code === 'ENOTFOUND').state;
  const { deps, submitted } = ghDeps(dir);

  const disabled = await capture(() => cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--yes']), { ...deps, config: { bugReportEnabled: false } }));
  assert.equal(disabled.thrown?.code, 'BUG_REPORT_DISABLED');
  assert.equal(stateOfOffline(), 'new');

  const offline = await capture(() => cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--yes']), { ...deps, env: { HM_OFFLINE: '1' } }));
  assert.equal(offline.thrown?.code, 'OFFLINE');
  assert.equal(stateOfOffline(), 'new');

  const noGh = await capture(() =>
    cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--yes']), { ...deps, checkGh: async () => ({ authenticated: false, reason: 'missing' }) })
  );
  assert.equal(noGh.thrown?.code, 'GH_UNAVAILABLE');
  assert.equal(stateOfOffline(), 'new');

  const selectNoTty = await capture(() => cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--select']), deps));
  assert.equal(selectNoTty.thrown?.code, 'INTERACTION_DISABLED');
  assert.equal(stateOfOffline(), 'new');

  const unconfirmed = await capture(() => cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--json']), deps));
  assert.equal(unconfirmed.thrown?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(stateOfOffline(), 'new');

  const selectDeclined = await capture(() =>
    cmdErrors(
      ctxFor(['upload'], ['--dismiss-offline', '--select'], { env: {}, stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true } }),
      { ...deps, env: {}, prompt: async () => false }
    )
  );
  assert.equal(selectDeclined.thrown, null);
  assert.equal(stateOfOffline(), 'new');
  assert.equal(submitted.length, 0);

  // Write failure during deferred dismiss throws ERROR_JOURNAL_WRITE_FAILED before uploading anything.
  const writeFail = await capture(() =>
    cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--yes', '--json']), {
      ...deps,
      patchErrorEntries: () => ({ ok: false, reason: 'write-failed' }),
    })
  );
  assert.equal(writeFail.thrown?.code, 'ERROR_JOURNAL_WRITE_FAILED');
  assert.equal(writeFail.thrown?.exitCode, 1);
  assert.equal(submitted.length, 0);

  // Offline-only journal: unconfirmed refuses, confirmed dismisses cleanly.
  const dir2 = freshDir();
  seed(dir2, [{ message: 'getaddrinfo ENOTFOUND example.com', code: 'ENOTFOUND' }]);
  const { deps: deps2 } = ghDeps(dir2);
  const onlyUnconfirmed = await capture(() => cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--json']), deps2));
  assert.equal(onlyUnconfirmed.thrown?.code, 'CONFIRMATION_REQUIRED');
  assert.equal(journal.readErrorJournal({ configDir: dir2 }).entries[0].state, 'new');
  const onlyConfirmed = await capture(() => cmdErrors(ctxFor(['upload'], ['--dismiss-offline', '--yes', '--json']), deps2));
  assert.equal(onlyConfirmed.thrown, null);
  assert.equal(JSON.parse(onlyConfirmed.stdout).dismissed.length, 1);
  assert.equal(journal.readErrorJournal({ configDir: dir2 }).entries[0].state, 'dismissed');
});

// 2. hm shells --diff and pre-subcommand flag ordering
test('#810 (2): bare --diff works with shells alias and pre-subcommand flag order, still errors for skills', () => {
  for (const argv of [
    ['shell', '--diff'],
    ['shell', '--diff', '--json'],
    ['shells', '--diff'],
    ['shells', '--diff', '--json'],
    ['--diff', '--json', 'shell'],
    ['--diff', '--json', 'shells'],
  ]) {
    const parsed = shared.parseCliArgs(argv);
    assert.equal(parsed.cliArgError, null, `expected no arg error for ${argv.join(' ')}`);
    assert.equal(parsed.flags.has('--diff'), true);
    assert.equal(parsed.cliDiffTarget, null);
  }

  for (const argv of [['skills', '--diff'], ['skills', '--diff', '--json'], ['--diff', '--json', 'skills']]) {
    const parsed = shared.parseCliArgs(argv);
    assert.match(String(parsed.cliArgError || ''), /--diff/);
  }

  const env = { ...process.env, HM_CONFIG_DIR: freshDir(), HM_OFFLINE: '1', NO_COLOR: '1' };
  delete env.NODE_TEST_CONTEXT;
  env.HM_NO_AUTO_BACKUP = '1';
  const okRes = spawnSync(process.execPath, [HM_BIN, 'shells', '--diff', '--json'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(okRes.status, 0, okRes.stderr);
  assert.ok(Array.isArray(JSON.parse(okRes.stdout).diffs));

  const badRes = spawnSync(process.execPath, [HM_BIN, 'skills', '--diff'], { env, encoding: 'utf8', timeout: 30000 });
  assert.equal(badRes.status, 2);
});

// 3. hm errors signal handling
test('#810 (3): analyzeStartup enables signal interception for hm errors and its alias', () => {
  assert.equal(analyzeStartup(shared.parseCliArgs(['errors'])).shouldInterceptSignals, true);
  assert.equal(analyzeStartup(shared.parseCliArgs(['errors', 'upload', '--yes'])).shouldInterceptSignals, true);
  assert.equal(analyzeStartup(shared.parseCliArgs(['error', 'list'])).shouldInterceptSignals, true);
});

// 4. Offline error classification
test('#810 (4): OFFLINE_MODE is never recorded as a defect and OFFLINE/OFFLINE_MODE classify as offline errors', () => {
  for (const f of ['errors.jsonl']) fs.rmSync(path.join(PROCESS_CONFIG, f), { force: true });
  const ctx = { appVersion: '2.14.0' };
  shared.recordCliFailure(Object.assign(new Error('offline mode active'), { code: 'OFFLINE_MODE' }), 'update', ctx);
  shared.recordCliFailure(Object.assign(new Error('cannot upload offline'), { code: 'OFFLINE' }), 'errors', ctx);
  assert.equal(journal.readErrorJournal().entries.length, 0);

  assert.equal(isOfflineError({ code: 'OFFLINE', message: 'blocked' }), true);
  assert.equal(isOfflineError({ code: 'OFFLINE_MODE', message: 'blocked' }), true);
});

// 5. Per-stream ANSI color gating
test('#810 (5): stderr outputs gate ANSI on stderr color policy (shell.js truncation & packages.js blocked scripts)', async () => {
  const prevOut = isColorEnabled();
  const prevErr = isStderrColorEnabled();
  const ANSI_RE = /\x1b\[/;
  try {
    // 5a. handleBlockedInstallScriptsCli: stderr-targeted log uses cErr, stdout-targeted log uses c, errorLog always uses cErr.
    const blockedRes = {
      ok: true,
      blockedInstallScripts: [{ spec: 'demo@1.0.0', pkgName: 'demo', version: '1.0.0', scripts: 'postinstall: node x.js' }],
      allowScriptsRemediation: {
        canRunInPrefix: true,
        pkgNames: ['demo'],
        specs: ['demo@1.0.0'],
        prefixDir: '/tmp/demo',
        commands: ['npm config set allow-scripts true'],
      },
    };

    // stdout color ON, stderr color OFF -> stderr-bound messages must have NO ANSI escapes
    setStreamColorEnabled('stdout', true);
    setStreamColorEnabled('stderr', false);
    const stderrLogsOff = [];
    const errLogsOff = [];
    await handleBlockedInstallScriptsCli(
      blockedRes,
      { flags: new Set(['-q']) },
      {
        targetName: 'Demo',
        canPrompt: () => true,
        promptConfirmFn: async () => true,
        approveAndRebuildFn: async () => ({ ok: false, error: 'boom' }),
        log: (m) => stderrLogsOff.push(m),
        errorLog: (m) => errLogsOff.push(m),
        useStderr: true,
      }
    );
    assert.ok(stderrLogsOff.length > 0);
    assert.equal(stderrLogsOff.some((l) => ANSI_RE.test(l)), false, 'quiet/stderr log must not emit ANSI when stderr color is off');
    assert.equal(errLogsOff.some((l) => ANSI_RE.test(l)), false, 'errorLog must not emit ANSI when stderr color is off');

    // stdout color OFF, stderr color ON -> stderr-bound messages DO emit ANSI; stdout-bound log does NOT
    setStreamColorEnabled('stdout', false);
    setStreamColorEnabled('stderr', true);
    const stderrLogsOn = [];
    const errLogsOn = [];
    await handleBlockedInstallScriptsCli(
      blockedRes,
      { flags: new Set(['-q']) },
      {
        targetName: 'Demo',
        canPrompt: () => true,
        promptConfirmFn: async () => true,
        approveAndRebuildFn: async () => ({ ok: false, error: 'boom' }),
        log: (m) => stderrLogsOn.push(m),
        errorLog: (m) => errLogsOn.push(m),
        useStderr: true,
      }
    );
    assert.equal(stderrLogsOn.some((l) => ANSI_RE.test(l)), true, 'quiet/stderr log should emit ANSI when stderr color is on');
    assert.equal(errLogsOn.some((l) => ANSI_RE.test(l)), true, 'errorLog should emit ANSI when stderr color is on');

    const stdoutLogsOff = [];
    await handleBlockedInstallScriptsCli(
      blockedRes,
      { flags: new Set() },
      {
        targetName: 'Demo',
        canPrompt: () => false,
        log: (m) => stdoutLogsOff.push(m),
      }
    );
    assert.equal(stdoutLogsOff.some((l) => ANSI_RE.test(l)), false, 'stdout log must respect stdout color off even when stderr color is on');

    // 5b. hm shell --show truncation warning writes to stderr using cErr
    const bigProfile =
      process.platform === 'win32'
        ? path.join(ISOLATED_HOME, 'Documents', 'PowerShell', 'Microsoft.PowerShell_profile.ps1')
        : path.join(ISOLATED_HOME, '.zshrc');
    const profileQuery = process.platform === 'win32' ? 'pwsh' : '.zshrc';
    fs.mkdirSync(path.dirname(bigProfile), { recursive: true });
    fs.writeFileSync(bigProfile, '#'.repeat(2 * 1024 * 1024 + 128) + '\n', 'utf8');
    setStreamColorEnabled('stdout', true);
    setStreamColorEnabled('stderr', false);
    const truncOff = await capture(() => cmdShell({ flags: new Set(['--show']), positional: [], cliShow: profileQuery }));
    assert.equal(truncOff.thrown, null);
    assert.match(truncOff.stderr, /Output truncated/);
    assert.equal(ANSI_RE.test(truncOff.stderr), false, 'stderr truncation warning must not emit ANSI when stderr color is off');

    setStreamColorEnabled('stdout', false);
    setStreamColorEnabled('stderr', true);
    const truncOn = await capture(() => cmdShell({ flags: new Set(['--show']), positional: [], cliShow: profileQuery }));
    assert.equal(truncOn.thrown, null);
    assert.match(stripAnsi(truncOn.stderr), /Output truncated/);
    assert.equal(ANSI_RE.test(truncOn.stderr), true, 'stderr truncation warning should emit ANSI when stderr color is on');
  } finally {
    setStreamColorEnabled('stdout', prevOut);
    setStreamColorEnabled('stderr', prevErr);
  }
});

// 6. CLI reference and root help parity
test('#810 (6): root help and docs/cli-reference.md document shell, errors, dotfiles protect, and backup import', async () => {
  const help = await capture(() => shared.printHelp());
  const plain = stripAnsi(help.stdout);
  assert.match(plain, /hm errors \[list\|upload\|dismiss\|clear\]/);
  assert.match(plain, /hm dotfiles <status\|link\|unlink\|export\|prot/);
  assert.match(plain, /hm backup <create\|list\|show\|diff\|restore\|ro/);
  assert.match(plain, /hm shell \[--show <name\|path>\] \[--diff \[name/);
  const sharedSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'shared.js'), 'utf8');
  assert.match(sharedSrc, /backup:\s*'hm backup <create\|list\|show\|diff\|restore\|rollback\|pin\|unpin\|delete\|prune\|export\|import>'/);
  assert.match(sharedSrc, /dotfiles:\s*'hm dotfiles <status\|link\|unlink\|export\|protect>'/);
  assert.match(sharedSrc, /errors:\s*'hm errors \[list\|upload\|dismiss\|clear\]'/);

  const refDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.match(refDoc, /hm shell \[--show <name\\?\|path>\] \[--diff \[name\\?\|path\]\]/);
  assert.match(refDoc, /`shells`/);
});
