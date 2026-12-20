import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const __envIso = isolateProcessEnv(after, { prefix: "hm-cli-audits-", extraEnv: {}, deleteKeys: ["HM_OFFLINE", "NO_COLOR", "FORCE_COLOR"] });

const { ACTIVITY_ACTIONS, sanitizeActivityEntry, readActivityLog } = await import('../../src/activity-log.js');
const {
  findCommandSpec,
  parseCliArgs,
  VALUE_FLAG_MAP,
  GLOBAL_FLAGS,
  ROOT_ALLOWED_FLAGS,
  VALUE_FLAGS,
  createCliContext,
  isDebugEnabled,
  validateFlagsForSpec,
  CliError,
} = await import('../../src/cli/shared.js');
const shared = await import('../../src/cli/shared.js');
const { reportPostSkillUpdate } = await import('../../src/cli/skill-update-hints.js');
const journal = await import('../../src/error-journal.js');
const { isOfflineError } = await import('../../src/error-upload.js');
const { cmdErrors } = await import('../../src/cli/errors.js');
const { cmdShell } = await import('../../src/cli/shell.js');
const { handleBlockedInstallScriptsCli, cmdInstall, cmdUpdate } = await import('../../src/cli/packages.js');
const { getAppVersion } = await import('../../src/app-version.js');
const { analyzeStartup, parseStartupArgs } = await import('../../src/cli/dispatch.js');
const { cmdUninstall } = await import('../../src/cli/uninstall.js');
const { setStreamColorEnabled, isColorEnabled, isStderrColorEnabled, stripAnsi } = await import('../../src/ansi.js');
const {
  COMPLETION_VALUE_FLAGS,
  generateBashCompletion,
  generateFishCompletion,
  generatePwshCompletion,
  generateZshCompletion,
} = await import('../../src/cli/completion.js');
const { cmdDedupe, cmdClean, cmdRepair } = await import('../../src/cli/doctor.js');
const { cmdRemote } = await import('../../src/cli/remote.js');
const { detectMissingInstallPrerequisite } = await import('../../src/discover.js');
const {
  buildAllUpdatePreview,
  buildSelfUpdatePreview,
  buildSingleUpdatePreview,
  describeSelfUpdateCommand,
  formatUpdateCommand,
} = await import('../../src/cli/update-plan.js');

describe('cli-audit-688', () => {
// #688: v2.13.0 pre-release CLI audit fixes.

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-688-')));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  const cwd = path.join(root, 'ws');
  for (const d of [home, cwd]) fs.mkdirSync(d, { recursive: true });
  const writeSkill = (dir, version, body) => {
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: alpha\ndescription: test skill\nversion: ${version}\n---\n${body}\n`);
  };
  writeSkill(path.join(home, '.agents', 'skills', 'alpha'), '2.0.0', 'new');
  writeSkill(path.join(home, '.claude', 'skills', 'alpha'), '1.0.0', 'old');
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    HM_CONFIG_DIR: path.join(root, 'cfg'),
    HM_NO_AUTO_BACKUP: '1',
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  delete env.CI;
  const run = (args) => {
    const r = spawnSync(process.execPath, [BIN, ...args], { cwd, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], shell: false, timeout: 60_000 });
    return { code: r.status, stdout: r.stdout || '', stderr: r.stderr || '' };
  };
  return { root, run };
}

test('#688 skills-sync is a valid activity action and --action value', () => {
  assert.ok(ACTIVITY_ACTIONS.includes('skills-sync'));
  assert.ok(sanitizeActivityEntry({ action: 'skills-sync', outcome: 'ok' }));
  assert.ok(VALUE_FLAG_MAP.get('--action').values.includes('skills-sync'));
});

test('#688 hm skills sync writes an activity entry; -q silences stdout; hm log --action skills-sync works', (t) => {
  const sb = sandbox(t);
  const quiet = sb.run(['skills', 'sync', 'alpha', '-q', '--yes']);
  assert.equal(quiet.code, 0, quiet.stderr);
  assert.equal(quiet.stdout, '');
  const log = sb.run(['log', '--action', 'skills-sync', '--json']);
  assert.equal(log.code, 0, log.stderr);
  assert.match(log.stdout, /skills-sync/);
});

test('#688 hm skills sync without -q still prints a report', (t) => {
  const sb = sandbox(t);
  const res = sb.run(['skills', 'sync', 'alpha', '--dry-run']);
  assert.equal(res.code, 0, res.stderr);
  assert.notEqual(res.stdout.trim(), '');
});

test('#688 shouldInterceptSignals covers skills sync and statusline sync', () => {
  assert.equal(analyzeStartup(parseStartupArgs(['skills', 'sync'])).shouldInterceptSignals, true);
  assert.equal(analyzeStartup(parseStartupArgs(['statusline', 'sync'])).shouldInterceptSignals, true);
  assert.equal(analyzeStartup(parseStartupArgs(['skills', 'remove'])).shouldInterceptSignals, true);
  assert.equal(analyzeStartup(parseStartupArgs(['skills'])).shouldInterceptSignals, false);
});

test('#688 hm install rejects extra positionals', () => {
  assert.equal(findCommandSpec('install').maxPositionals, 1);
  const res = spawnSync(process.execPath, [BIN, 'install', 'gemini', 'claude', '--dry-run'], { encoding: 'utf8', shell: false, timeout: 60_000 });
  assert.equal(res.status, 2, res.stderr);
});

test('#688 root help shows uninstall and untruncated skills signatures', (t) => {
  const sb = sandbox(t);
  const res = sb.run(['--help']);
  assert.equal(res.code, 0, res.stderr);
  assert.match(res.stdout, /hm uninstall <id> \[-n\] \[-y\]/);
  assert.match(res.stdout, /hm skills \[sync\] \[--diff <name>\] \[--json\]/);
  assert.doesNotMatch(res.stdout, /hm skills \[sync <name>\|--all\]/);
});

test('#688 reportPostSkillUpdate: failures go to stderr, quiet hides Auto-synced', async (t) => {
  const before = new Map([['pdf', { version: '1.0.0', hash: 'a1' }]]);
  const mk = (name) => ({ name, version: '1.2.0', hash: 'b2', discoverKind: 'skill' });
  const log = t.mock.method(console, 'log', () => {});
  const err = t.mock.method(console, 'error', () => {});
  const lines = (m) => m.mock.calls.map((c) => String(c.arguments[0]).replace(/\x1b\[[0-9;]*m/g, ''));
  const deps = {
    scanSkills: () => [mk('pdf')],
    loadConfig: () => ({ autoSyncSkills: true }),
  };
  const r = await reportPostSkillUpdate(before, { ...deps, quiet: true });
  assert.ok(r === null || Array.isArray(r.hints));
  assert.ok(!lines(log).some((l) => l.includes('Auto-sync')));
  assert.ok(!lines(err).some((l) => l.includes('Auto-synced')));
});

test('#688 uninstall note uses stdout color helper (no ANSI on stdout when stdout color is off)', async (t) => {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-688-uninst-')));
  t.after(() => rmTemp(root));
  const skillDir = path.join(root, '.agents', 'skills', 'demo-uninstall');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), '---\nname: demo-uninstall\ndescription: test\n---\nbody\n', 'utf8');

  const prevOut = isColorEnabled();
  const prevErr = isStderrColorEnabled();
  const prevExit = process.exitCode;
  const out = [];
  const err = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => out.push(a.join(' '));
  console.error = (...a) => err.push(a.join(' '));
  setStreamColorEnabled('stdout', false);
  setStreamColorEnabled('stderr', true);
  try {
    await cmdUninstall(
      { positional: ['demo-uninstall'], flags: new Set(['-y']), signal: null, jsonMode: false },
      { homeDir: root, snapshot: () => null }
    );
    const stdoutText = out.join('\n');
    assert.match(stdoutText, /Uninstalled demo-uninstall\./);
    assert.equal(/\x1b\[/.test(stdoutText), false, `stdout must not emit ANSI when stdout color is off: ${JSON.stringify(stdoutText)}`);
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExit;
    setStreamColorEnabled('stdout', prevOut);
    setStreamColorEnabled('stderr', prevErr);
  }
});
});

describe('cli-audit-810', () => {
// Regression tests for v2.14.0 pre-release CLI & Node.js audit findings (#810).

const ROOT = __envIso.root;
const ISOLATED_HOME = __envIso.homeDir;
const PROCESS_CONFIG = __envIso.configDir;
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');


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
  for (const sub of ['create', 'list', 'show', 'diff', 'restore', 'rollback', 'pin', 'unpin', 'delete', 'prune', 'export', 'import']) {
    assert.ok(findCommandSpec('backup').subactions.includes(sub), `backup missing subaction ${sub}`);
  }
  assert.match(findCommandSpec('dotfiles').usage, /^hm dotfiles <status\|link\|unlink\|export\|protect>/);
  for (const sub of ['list', 'upload', 'dismiss', 'clear']) {
    assert.ok(findCommandSpec('errors').subactions.includes(sub), `errors missing subaction ${sub}`);
  }

  const refDoc = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.match(refDoc, /hm shell \[--show <name\\?\|path>\] \[--diff \[name\\?\|path\]\]/);
  assert.match(refDoc, /`shells`/);
});
});

describe('cli-flag-unification-523', () => {
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-523-'));
  t.after(() => rmTemp(dir));
  const cfg = path.join(dir, 'config');
  const cache = path.join(dir, 'cache');
  fs.mkdirSync(cfg, { recursive: true });
  fs.mkdirSync(cache, { recursive: true });
  return {
    root: dir,
    env: {
      ...process.env,
      HOME: dir,
      USERPROFILE: dir,
      HM_CONFIG_DIR: cfg,
      HM_CACHE_DIR: cache,
      HM_NO_DEPRECATION: '1',
      NO_COLOR: '1',
    },
  };
}

function runHm(args, env) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 30_000,
  });
}

test('#523: --ci is in GLOBAL_FLAGS and hm status --ci succeeds', (t) => {
  assert.ok(GLOBAL_FLAGS.includes('--ci'));
  assert.ok(ROOT_ALLOWED_FLAGS.has('--ci'));
  const sb = makeSandbox(t);
  const res = runHm(['status', '--ci', '--json'], sb.env);
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stderr, /UNKNOWN_OPTION/);
  const data = JSON.parse(res.stdout);
  assert.ok(Array.isArray(data.harnesses));
});

test('#523: hm usage --plain and hm sessions --usage --plain emit clean TSV without exit 2', (t) => {
  const sb = makeSandbox(t);
  // Seed one Claude Code JSONL log so TSV emits at least one non-empty tab-separated row
  const claudeDir = path.join(sb.root, '.claude', 'projects', 'demo');
  fs.mkdirSync(claudeDir, { recursive: true });
  const todayIso = new Date().toISOString();
  fs.writeFileSync(
    path.join(claudeDir, 'session-1.jsonl'),
    JSON.stringify({
      type: 'assistant',
      timestamp: todayIso,
      message: {
        model: 'claude-sonnet-4-5',
        usage: { input_tokens: 1200, output_tokens: 300, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 },
      },
    }) + '\n'
  );

  for (const args of [['usage', '--plain'], ['sessions', '--usage', '--plain']]) {
    const res = runHm(args, sb.env);
    assert.equal(res.status, 0, `${args.join(' ')}: ${res.stderr}`);
    assert.doesNotMatch(res.stdout, /\x1b\[/);
    const lines = res.stdout.trim().split(/\r?\n/).filter(Boolean);
    assert.ok(lines.length >= 1, `expected TSV lines for ${args.join(' ')}`);
    const cols = lines[0].split('\t');
    assert.equal(cols.length, 8, `expected 8 tab-separated columns, got: ${lines[0]}`);
    assert.match(cols[0], /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(cols[1], 'claude');
    assert.equal(cols[2], '1200');
    assert.equal(cols[3], '300');
    assert.equal(cols[6], '1500');
  }
});

test('#523: VALUE_FLAGS drives COMPLETION_VALUE_FLAGS and all 4 shell completions cover ROOT_ALLOWED_FLAGS + Zsh value specs', () => {
  assert.deepEqual([...COMPLETION_VALUE_FLAGS], VALUE_FLAGS.map((v) => v.flag));
  assert.ok(VALUE_FLAG_MAP.has('--token-file'));
  assert.ok(VALUE_FLAG_MAP.has('--output'));
  assert.ok(VALUE_FLAG_MAP.has('-o'));
  assert.ok(VALUE_FLAG_MAP.has('--session-file'));

  const bash = generateBashCompletion();
  const zsh = generateZshCompletion();
  const fish = generateFishCompletion();
  const pwsh = generatePwshCompletion();

  // All root-only flags from ROOT_ALLOWED_FLAGS appear in root completions of all 4 shells
  const rootOnly = [...ROOT_ALLOWED_FLAGS].filter((f) => !GLOBAL_FLAGS.includes(f));
  assert.ok(rootOnly.length >= 13);
  for (const rf of rootOnly) {
    assert.ok(bash.includes(rf), `bash missing root flag ${rf}`);
    assert.ok(zsh.includes(`'${rf}[`), `zsh missing root flag ${rf}`);
    const fishOpt = rf.startsWith('--') ? `-l ${rf.slice(2)}` : `-s ${rf.slice(1)}`;
    assert.ok(fish.includes(`complete -c hm -n __hm_no_command ${fishOpt}`), `fish missing root flag ${rf}`);
    assert.ok(pwsh.includes(`'${rf}'`), `pwsh missing root flag ${rf}`);
  }

  // Zsh emits value specs for file/dir/string value flags, including --token-file, --ca, --session-file, --output, -o
  assert.match(zsh, /'--token-file\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--ca\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--session-file\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--output\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'-o\[[^\]]+\]:file:_files'/);
  assert.match(zsh, /'--repo\[[^\]]+\]:directory:_directories'/);
  assert.match(zsh, /'--url\[[^\]]+\]:url: '/);
  // --session stays valueless on launch and file-taking on remote
  const launchZshBlock = zsh.split('      launch)')[1]?.split(';;')[0] || '';
  assert.match(launchZshBlock, /'--session\[[^\]]+\]'/);
  assert.doesNotMatch(launchZshBlock, /'--session\[[^\]]+\]:file:_files'/);
  const remoteZshBlock = zsh.split('      remote|ctl)')[1]?.split(';;')[0] || '';
  assert.match(remoteZshBlock, /'--session\[[^\]]+\]:file:_files'/);
});

test('#812 dotfiles protect loads config only for a real run', () => {
  for (const [args, skip] of [
    [['protect'], false], [['protect', '--dry-run'], true], [['protect', '-n'], true],
    [['protect', '--help'], true], [['status'], true],
  ]) {
    assert.equal(analyzeStartup(parseCliArgs(['dotfiles', ...args])).shouldSkipConfigLoad, skip, args.join(' '));
  }
});

test('#523: --session works before launch, and --new-session / --session-file aliases work cleanly', () => {
  const beforeLaunch = parseCliArgs(['--session', 'launch', 'claude', '--dry-run']);
  assert.equal(beforeLaunch.cliArgError, null);
  assert.equal(beforeLaunch.cmd, 'launch');
  assert.deepEqual(beforeLaunch.positional, ['claude']);
  assert.equal(beforeLaunch.flags.has('--session'), true);
  assert.equal(beforeLaunch.cliSessionFile, null);

  const beforeLaunchWithFlag = parseCliArgs(['--session', '--dry-run', 'launch', 'claude']);
  assert.equal(beforeLaunchWithFlag.cliArgError, null);
  assert.equal(beforeLaunchWithFlag.cmd, 'launch');
  assert.deepEqual(beforeLaunchWithFlag.positional, ['claude']);
  assert.equal(beforeLaunchWithFlag.flags.has('--session'), true);

  const newSess = parseCliArgs(['launch', 'claude', '--new-session', '--dry-run']);
  assert.equal(newSess.cliArgError, null);
  assert.equal(newSess.flags.has('--new-session'), true);
  assert.equal(validateFlagsForSpec(findCommandSpec('launch'), newSess.flags, newSess.positional), true);

  const sessFile = parseCliArgs(['remote', '--session-file', '/tmp/hm-session.json', 'info']);
  assert.equal(sessFile.cliArgError, null);
  assert.equal(sessFile.cliSessionFile, '/tmp/hm-session.json');
  assert.equal(validateFlagsForSpec(findCommandSpec('remote'), sessFile.flags, sessFile.positional), true);

  // Leading --session <file> before `remote` still consumes the file path
  const leadingRemoteSess = parseCliArgs(['--session', '/tmp/hm-session.json', 'remote', 'info']);
  assert.equal(leadingRemoteSess.cliArgError, null);
  assert.equal(leadingRemoteSess.cmd, 'remote');
  assert.equal(leadingRemoteSess.cliSessionFile, '/tmp/hm-session.json');
});

test('#523: -d/--debug, scoped -f/--force, -o/--output (and - stdout), signed numbers, and literal --text whitespace', (t) => {
  const sb = makeSandbox(t);

  // -d global alias enables debug logging
  assert.equal(isDebugEnabled(new Set(['-d']), {}), true);
  const dbg = runHm(['-d', 'version'], sb.env);
  assert.equal(dbg.status, 0, dbg.stderr);
  assert.match(dbg.stderr, /\[hm:debug /);

  // -f is scoped to config and self-update (rejected on status)
  assert.equal(validateFlagsForSpec(findCommandSpec('config'), new Set(['-f'])), true);
  assert.equal(validateFlagsForSpec(findCommandSpec('self-update'), new Set(['-f'])), true);
  assert.throws(() => validateFlagsForSpec(findCommandSpec('status'), new Set(['-f'])), /Unknown or unsupported option "-f"/);

  // -o / --output parses into both cliOutPath and cliSavePath, including literal `-`
  const dashOut = parseCliArgs(['bug-report', '--no-diagnostics', '-o', '-']);
  assert.equal(dashOut.cliArgError, null);
  assert.equal(dashOut.cliSavePath, '-');
  assert.equal(dashOut.cliOutPath, '-');

  // `hm bug-report --no-diagnostics -o -` writes markdown to stdout without creating a `-` file
  const bugStdout = runHm(['bug-report', '--no-diagnostics', '-o', '-'], sb.env);
  assert.equal(bugStdout.status, 0, bugStdout.stderr);
  assert.match(bugStdout.stdout, /^# /);
  assert.equal(fs.existsSync(path.join(REPO_ROOT, '-')), false);

  // Signed numeric tokens reach range validation instead of "requires a number/value"
  const negDays = parseCliArgs(['usage', '--days', '-1']);
  assert.equal(negDays.cliArgError, null);
  assert.equal(negDays.cliDays, '-1');
  const negDaysCli = runHm(['usage', '--days', '-1'], sb.env);
  assert.equal(negDaysCli.status, 2);
  assert.match(negDaysCli.stderr, /Invalid `--days` value "-1"/);

  const negLimit = parseCliArgs(['log', '--limit', '-1']);
  assert.equal(negLimit.cliArgError, null);
  assert.equal(negLimit.cliLimitOverride, '-1');

  // --text=<val> preserves leading/trailing literal whitespace
  const textWs = parseCliArgs(['remote', 'wait', '--text=  padded text  ']);
  assert.equal(textWs.cliArgError, null);
  assert.equal(textWs.cliWaitText, '  padded text  ');
});

test('#523: maxPositionals: 1 guards, dotfiles group, remote ping subaction, log --clear -yq quiet suppression, and remote CONFLICTING_OPTIONS', async (t) => {
  const sb = makeSandbox(t);

  for (const name of ['completion', 'help', 'registry', 'changelog']) {
    const spec = findCommandSpec(name);
    assert.equal(spec.maxPositionals, 1, `${name} must declare maxPositionals: 1`);
  }
  const extraComp = runHm(['completion', 'bash', 'extra'], sb.env);
  assert.equal(extraComp.status, 2);
  assert.match(extraComp.stderr, /Code: UNEXPECTED_ARG/);

  const extraHelp = runHm(['help', 'doctor', 'extra'], sb.env);
  assert.equal(extraHelp.status, 2);
  assert.match(extraHelp.stderr, /Code: UNEXPECTED_ARG/);

  const doctorBadOut = runHm(['doctor', '--report', '-o', path.join(sb.root, 'out.md')], sb.env);
  assert.equal(doctorBadOut.status, 2);
  assert.match(doctorBadOut.stderr, /require `--bug-report`/);

  const bugStdoutConflict = runHm(['bug-report', '--no-diagnostics', '--open', '-o', '-'], sb.env);
  assert.equal(bugStdoutConflict.status, 2);
  assert.match(bugStdoutConflict.stderr, /Code: CONFLICTING_OPTIONS/);

  // Bare `hm --ci` never launches the interactive TUI even when stdio is a TTY
  assert.equal(analyzeStartup(parseCliArgs(['--ci'])).willLaunchTui, false);

  assert.equal(findCommandSpec('dotfiles').group, 'Config & Tools');
  assert.ok(findCommandSpec('remote').subactions.includes('ping'));

  // hm log --clear -yq suppresses stdout
  const quietClear = runHm(['log', '--clear', '-yq'], sb.env);
  assert.equal(quietClear.status, 0, quietClear.stderr);
  assert.equal(quietClear.stdout, '');

  // Conflicting remote target selectors exit 2 with CONFLICTING_OPTIONS before lookup
  const conflictCtx = createCliContext(parseCliArgs(['remote', '--url', 'http://127.0.0.1:1234', '--pid', '99999', 'info']));
  await assert.rejects(
    () => cmdRemote(conflictCtx),
    (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'CONFLICTING_OPTIONS'
  );
  const conflictCli = runHm(['remote', '--url', 'http://127.0.0.1:1234', '--pid', '99999', 'info'], sb.env);
  assert.equal(conflictCli.status, 2);
  assert.match(conflictCli.stderr, /Code: CONFLICTING_OPTIONS/);
});

test('#523: dedupe --json, clean --json, and install --dry-run emit structured output without mutating', async () => {
  const origLog = console.log;
  const capture = async (fn) => {
    const out = [];
    console.log = (...a) => out.push(a.join(' '));
    try {
      await fn();
    } finally {
      console.log = origLog;
    }
    return out.join('\n');
  };

  // dedupe --dry-run --json
  const dedupeOut = await capture(() =>
    cmdDedupe(createCliContext(parseCliArgs(['dedupe', '--dry-run', '--json'])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      updater: { removeInstallAction: async () => ({ ok: true }), formatBytes: (n) => `${n}B` },
    })
  );
  const dedupeJson = JSON.parse(dedupeOut);
  assert.equal(dedupeJson.ok, true);
  assert.equal(dedupeJson.dryRun, true);
  assert.equal(dedupeJson.duplicatesFound, false);

  // clean --dry-run --json
  const cleanOut = await capture(() =>
    cmdClean(createCliContext(parseCliArgs(['clean', '--dry-run', '--json'])), {
      scanner: { scanLeftoverArtifacts: () => [{ path: '/tmp/foo.old', sizeBytes: 128, isDirectory: false }] },
      updater: {
        cleanLeftoverArtifacts: () => {
          throw new Error('must not mutate in dry-run');
        },
        planBackupCleanup: (items) => ({ toRemove: items, kept: [], skippedDirs: [], bytesToFree: 128 }),
        formatBytes: (n) => `${n}B`,
      },
      keepLatestOldBackup: false,
    })
  );
  const cleanJson = JSON.parse(cleanOut);
  assert.equal(cleanJson.ok, true);
  assert.equal(cleanJson.dryRun, true);
  assert.equal(cleanJson.wouldRemoveCount, 1);
  assert.equal(cleanJson.bytesToFree, 128);

  // dedupe --yes --json separates removed vs failed entries accurately
  const prevExitCode = process.exitCode;
  let dedupeFailOut;
  try {
    dedupeFailOut = await capture(() =>
      cmdDedupe(createCliContext(parseCliArgs(['dedupe', 'claude', '--yes', '--json'])), {
        scanner: {
          scanHostHarnesses: async () => ({
            harnesses: [
              {
                id: 'claude',
                name: 'Claude Code',
                installed: true,
                commands: ['claude'],
                source: 'native',
                installedVersion: '2.0.0',
                activePath: process.execPath,
                sizeBytes: 100,
                removeAction: { label: 'rm /usr/local/bin/claude' },
                duplicates: [
                  { source: 'npm', version: '1.9.0', path: '/opt/npm/claude', sizeBytes: 90, removeAction: { label: 'npm rm -g claude' } },
                  { source: 'brew', version: '1.8.0', path: '/opt/brew/claude', sizeBytes: 80, removeAction: { label: 'brew uninstall claude' } },
                ],
              },
            ],
          }),
        },
        updater: {
          removeInstallAction: async (action, onLine) => {
            if (action?.label?.includes('brew')) {
              onLine('EPERM: permission denied', true);
              return { ok: false, code: 1 };
            }
            return { ok: true, code: 0 };
          },
          formatBytes: (n) => `${n}B`,
        },
      })
    );
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
  const dedupeFailJson = JSON.parse(dedupeFailOut);
  assert.equal(dedupeFailJson.ok, false);
  assert.equal(dedupeFailJson.removed.length, 1);
  assert.equal(dedupeFailJson.removed[0].source, 'npm');
  assert.equal(dedupeFailJson.failed.length, 1);
  assert.equal(dedupeFailJson.failed[0].source, 'brew');
  assert.match(dedupeFailJson.failed[0].error, /EPERM/);

  // install --dry-run --json uses real detectMissingInstallPrerequisite on target.defaultInstall
  let installed = false;
  const installOut = await capture(() =>
    cmdInstall(createCliContext(parseCliArgs(['install', 'util-cargo-demo', '--dry-run', '--json'])), {
      scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
      desktop: { scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }) },
      ecosystem: { scanEcosystemAsync: async () => ({}) },
      registry: { getActiveRegistry: () => null, refreshRemoteRegistry: async () => null },
      prereqOpts: { isCommandAvailable: () => false },
      discover: {
        buildDiscoverCatalog: () => [
          {
            id: 'util-cargo-demo',
            name: 'Cargo Demo',
            discoverKind: 'utility',
            alreadyInstalled: false,
            defaultInstall: { cmd: 'cargo', args: ['install', 'demo'], label: 'cargo install demo' },
          },
        ],
        isEntrySupportedInEnvironment: () => true,
        detectMissingInstallPrerequisite,
        resolveInstalledPrerequisiteTarget: () => ({ resolved: true }),
      },
      updater: {
        installDiscoverHarness: async () => {
          installed = true;
          return { ok: true };
        },
      },
    })
  );
  assert.equal(installed, false);
  const installJson = JSON.parse(installOut);
  assert.equal(installJson.ok, true);
  assert.equal(installJson.dryRun, true);
  assert.equal(installJson.id, 'util-cargo-demo');
  assert.equal(installJson.command, 'cargo install demo');
  assert.ok(installJson.missingPrerequisite, 'dry-run must report missing cargo prerequisite');
  assert.equal(installJson.missingPrerequisite.tool, 'cargo');
});
});

describe('cli-safety-522', () => {
const ROOT = __envIso.root;

const BIN = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hm.js');
let seq = 0;

/** Isolated HOME with default (non-overridden) config dirs, so legacy migration is observable. */
function sandbox({ legacy = false } = {}) {
  const dir = path.join(ROOT, `sb-${++seq}`);
  const home = path.join(dir, 'home');
  const cfgBase = path.join(dir, 'config');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(cfgBase, { recursive: true });
  const env = withNoAutoBackup({
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: cfgBase,
    XDG_CACHE_HOME: path.join(dir, 'cache'),
    LOCALAPPDATA: cfgBase,
    APPDATA: cfgBase,
    HM_DISABLE_HOST_DISCOVERY: '1',
    NO_COLOR: '1',
  });
  for (const k of ['HM_NO_DEPRECATION', 'HM_CONFIG_DIR', 'HM_BACKUP_DIR', 'HM_THEME', 'HM_TIMEOUT', 'FORCE_COLOR']) delete env[k];
  const legacyDir = path.join(cfgBase, 'harness-manager');
  const currentDir = path.join(cfgBase, 'harness-mgr');
  if (legacy) {
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(path.join(legacyDir, 'config.json'), '{"density":"compact"}\n', { mode: 0o600 });
  }
  return { env, home, legacyDir, currentDir };
}

function hmSubprocess(args, sb = sandbox()) {
  return spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: sb.env, timeout: 60_000 });
}

function hm(args, sb = sandbox()) {
  return runCliInProcess(args, { env: sb.env });
}

async function assertUsage(args, code) {
  const res = await hm([...args, '--json']);
  assert.equal(res.status, 2, `hm ${args.join(' ')}: ${res.stdout}${res.stderr}`);
  assert.equal(JSON.parse(res.stdout).code, code, `hm ${args.join(' ')}`);
}

// ── 1. version flags are root-only ──────────────────────────────────────────
test('#522 version flags on a subcommand exit 2 with ROOT_ONLY_OPTION', async () => {
  for (const args of [
    ['install', 'nonexistent', '-v'],
    ['update', '--all', '-v'],
    ['status', '-V'],
    ['clean', '--version'],
    ['help', '-v'],
    ['--update', '--version'],
  ]) {
    await assertUsage(args, 'ROOT_ONLY_OPTION');
  }
});

const versionSpellings = ['version', '--version', '-v', '-V'];

test('#1348 all version spellings reject --json in either order with the same usage error', async () => {
  let expected;
  for (const spelling of versionSpellings) {
    for (const args of [[spelling, '--json'], ['--json', spelling]]) {
      const label = `hm ${args.join(' ')}`;
      const res = await hm(args);
      assert.equal(res.status, 2, label);
      assert.equal(res.stderr, '', label);
      const payload = JSON.parse(res.stdout);
      assert.equal(payload.ok, false, label);
      assert.equal(payload.code, 'UNKNOWN_OPTION', label);
      assert.match(payload.error, /--json/, label);
      expected ??= payload;
      assert.deepEqual(payload, expected, label);
    }
  }
});

test('#522 #1348 text version queries keep the fast path and reject unknown flags', async () => {
  for (const args of [...versionSpellings.map((s) => [s]), ['version', '-v'], ['--version', '--plain']]) {
    const startup = analyzeStartup(parseCliArgs(args));
    assert.equal(startup.isPureVersionFastPath, true, args.join(' '));
    assert.equal(startup.shouldSkipConfigLoad, true, args.join(' '));
    const res = await hm(args);
    assert.equal(res.status, 0, res.stderr);
    assert.equal(res.stdout, `hm v${getAppVersion()}\n`);
  }
  await assertUsage(['--version', '--bogus'], 'UNKNOWN_OPTION');
});

test('#522 help describes the version flags as root-only and omits them from subcommand help', async () => {
  const rootHelp = await hm(['--help']);
  assert.equal(rootHelp.status, 0, rootHelp.stderr);
  assert.match(rootHelp.stdout, /--version\s+Show installed hm version \(bare `hm` only\)/);
  const subHelp = await hm(['status', '--help']);
  assert.equal(subHelp.status, 0, subHelp.stderr);
  assert.doesNotMatch(subHelp.stdout, /^\s+(?:-v|-V|--version)\b/m);
});

// ── 2. bare repair is guarded ───────────────────────────────────────────────
test('#522 bare repair/fix off-TTY, --no-input, and --ci fail with MISSING_ARG', async () => {
  for (const args of [['repair'], ['fix'], ['repair', '--no-input'], ['repair', '--ci'], ['repair', '-y']]) {
    await assertUsage(args, 'MISSING_ARG');
  }
});

test('#522 fix alias warns on stderr; repair does not', async () => {
  const fix = await hm(['fix', '--all']);
  assert.equal(fix.status, 0, fix.stderr);
  assert.match(fix.stderr, /`hm fix` is deprecated.*`hm repair`/);
  assert.doesNotMatch(fix.stdout, /deprecated/);
  assert.doesNotMatch((await hm(['repair', '--all'])).stderr, /deprecated/);
  for (const flag of ['-q', '--json']) {
    assert.doesNotMatch((await hm(['fix', '--all', flag])).stderr, /deprecated/, flag);
  }
  const sb = sandbox();
  sb.env.HM_NO_DEPRECATION = '1';
  assert.doesNotMatch((await hm(['fix', '--all'], sb)).stderr, /deprecated/);
});

test('#522 repair -n/--dry-run is accepted off-TTY', async () => {
  for (const args of [['repair', '-n'], ['repair', '--all', '--dry-run'], ['fix', '-n']]) {
    const res = await hm(args);
    assert.equal(res.status, 0, res.stderr);
  }
});

const broken = (id) => ({
  id,
  name: id.toUpperCase(),
  installed: true,
  commands: [id],
  health: 'needs-repair',
  repairAction: { cmd: id, args: ['repair'], label: `${id} repair` },
});

async function repair(argv, { answer = false, interactive = true } = {}) {
  const ctx = createCliContext(parseCliArgs(argv));
  const ran = [];
  const asked = [];
  const out = [];
  const { log } = console;
  const write = process.stderr.write;
  const savedExit = process.exitCode;
  console.log = (line = '') => out.push(String(line));
  process.stderr.write = (chunk) => (out.push(String(chunk)), true);
  try {
    await cmdRepair(ctx, [broken('alpha'), broken('beta')], false, {
      isInteractive: () => interactive,
      promptConfirm: async (q) => (asked.push(q), answer),
      repairHostHarness: async (h) => (ran.push(h.id), { ok: true, code: 0 }),
    });
  } finally {
    console.log = log;
    process.stderr.write = write;
    process.exitCode = savedExit;
  }
  return { ran, asked, out: out.join('\n') };
}

test('#522 bare repair on a TTY prompts and does nothing when declined', async () => {
  const res = await repair(['repair'], { answer: false });
  assert.equal(res.asked.length, 1);
  assert.match(res.asked[0], /2 /);
  assert.deepEqual(res.ran, []);
});

test('#522 bare repair on a TTY repairs after confirmation', async () => {
  const res = await repair(['repair'], { answer: true });
  assert.deepEqual(res.ran, ['alpha', 'beta']);
});

test('#522 -y skips the prompt; explicit <id> and --all never prompt', async () => {
  for (const [argv, expected] of [
    [['repair', '-y'], ['alpha', 'beta']],
    [['repair', '--yes'], ['alpha', 'beta']],
    [['repair', '--all'], ['alpha', 'beta']],
    [['repair', 'beta'], ['beta']],
  ]) {
    const res = await repair(argv);
    assert.deepEqual(res.asked, [], argv.join(' '));
    assert.deepEqual(res.ran, expected, argv.join(' '));
  }
});

test('#522 repair --dry-run lists commands, runs nothing, and logs no activity', async () => {
  const before = readActivityLog().entries.length;
  const res = await repair(['repair', '-n']);
  assert.deepEqual([res.ran, res.asked], [[], []]);
  assert.match(res.out, /alpha repair/);
  assert.match(res.out, /beta repair/);
  const json = await repair(['repair', '--all', '--dry-run', '--json']);
  const payload = JSON.parse(json.out);
  assert.equal(payload.dryRun, true);
  assert.deepEqual(payload.planned.map((p) => p.id), ['alpha', 'beta']);
  assert.equal(readActivityLog().entries.length, before);
});

// ── 3. conflicting operands ─────────────────────────────────────────────────
test('#522 conflicting operands exit 2 before scanning', async () => {
  await assertUsage(['update', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  await assertUsage(['upgrade', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  await assertUsage(['update', 'claude', 'other'], 'UNEXPECTED_ARG');
  await assertUsage(['repair', 'claude', '--all'], 'CONFLICTING_OPTIONS');
  await assertUsage(['repair', 'claude', 'other'], 'UNEXPECTED_ARG');
  await assertUsage(['wsl', '--stop', 'Ubuntu', '--shutdown', '-y'], 'CONFLICTING_OPTIONS');
  await assertUsage(['wsl', '--shutdown', 'Ubuntu', '-y'], 'UNEXPECTED_ARG');
  await assertUsage(['wsl', '--stop', 'Ubuntu', 'Debian', '-y'], 'UNEXPECTED_ARG');
});

// ── 4. help always wins ─────────────────────────────────────────────────────
test('#522 -h/--help wins over malformed and conflicting flags', async () => {
  for (const args of [
    ['--plain', '--json', '--help'],
    ['discover', '--limit', '--help'],
    ['discover', '--limit', 'abc', '-h'],
    ['status', '--theme', '-h'],
    ['status', '--theme', 'no-such-theme', '--help'],
    ['status', '--timeout', 'soon', '--help'],
    ['status', '--bogus', '--help'],
    ['status', '-v', '--help'],
    ['--version', '--bogus', '--help'],
    ['update', 'claude', '--all', '--help'],
    ['wsl', '--stop', '--shutdown', '-h'],
    ['remote', 'wait', '--text', '--help'],
    ['rules', 'sync', '--on-drift', 'nope', '--help'],
    ['help', '--bogus', '--help'],
    ['--mouse', '--no-mouse', '-h'],
  ]) {
    const res = await hm(args);
    assert.equal(res.status, 0, `hm ${args.join(' ')}: ${res.stderr}${res.stdout}`);
    assert.match(res.stdout, /Usage:/i, `hm ${args.join(' ')}`);
  }
});

// ── 5. previews and usage errors are read-only ──────────────────────────────
test('#522 positive control: a normal command migrates the legacy config dir (subprocess E2E)', () => {
  const sb = sandbox({ legacy: true });
  assert.equal(hmSubprocess(['config', 'show'], sb).status, 0);
  assert.equal(fs.existsSync(path.join(sb.currentDir, 'config.json')), true);
});

test('#522 dry-run previews and usage errors never migrate or write activity', async () => {
  for (const args of [
    ['clean', '--dry-run'],
    ['clean', '-n'],
    ['dedupe', '-n'],
    ['repair', '-n'],
    ['doctor', '--fix', '-n'],
    ['backup', 'restore', 'no-such-snapshot', '-n'],
    ['wsl', '--shutdown', '-n'],
    ['update', 'claude', '--all'],
    ['update', 'claude', 'other'],
    ['config', 'no-color', 'on', 'off'],
    ['discover', 'feeds', 'disable', 'hackernews', 'github-breakouts'],
    ['repair'],
    ['status', '--bogus'],
    ['no-such-command'],
    ['clean', '-v'],
  ]) {
    const sb = sandbox({ legacy: true });
    await hm(args, sb);
    assert.equal(fs.existsSync(path.join(sb.legacyDir, 'config.json')), true, `hm ${args.join(' ')} moved legacy config`);
    assert.equal(fs.existsSync(sb.currentDir), false, `hm ${args.join(' ')} created the config dir`);
  }
});

for (const json of [false, true]) {
  test(`#1347 ${json ? 'JSON' : 'human'}: reject surplus settings and feed targets before any write`, async () => {
    const sb = sandbox();
    sb.env.HM_CONFIG_DIR = sb.currentDir;
    sb.env.HM_CACHE_DIR = sb.env.XDG_CACHE_HOME;
    sb.env.HM_NO_AUTO_BACKUP = '1';
    const run = (args) => hm(json ? [...args, '--json'] : args, sb);
    for (const args of [
      ['config', 'no-color', 'off'],
      ['config', 'timeout', '15s'],
      ['config', 'pin', 'claude', '1.2.3'],
      ['config', 'keybindings', 'doctor.askAgent', 'z'],
      ['discover', 'feeds', 'enable', 'hackernews'],
      ['discover', 'feeds', 'enable', 'github-breakouts'],
    ]) {
      const res = await run(args);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      if (json) assert.equal(JSON.parse(res.stdout).ok, true);
    }
    const file = path.join(sb.currentDir, 'config.json');
    const before = fs.readFileSync(file, 'utf8');
    const saved = JSON.parse(before);
    assert.equal(saved.noColor, false);
    assert.equal(saved.networkTimeout, 15000);
    assert.equal(saved.pinnedVersions.claude, '1.2.3');
    assert.equal(saved.keybindings['doctor.askAgent'], 'z');
    assert.equal(saved.discover.feeds.hackernews, true);
    assert.equal(saved.discover.feeds['github-breakouts'], true);

    for (const args of [
      ['config', 'no-color', 'on', 'off'],
      ['config', 'timeout', '5s', '30s'],
      ['config', 'pin', 'claude', 'off', 'extra'],
      ['config', 'keybindings', 'doctor.askAgent', 'default', 'extra'],
      ['config', 'keybindings', 'reset', 'extra'],
      ['discover', 'feeds', 'disable', 'hackernews', 'github-breakouts'],
      ['config', 'discover', 'disable', 'hackernews', 'github-breakouts'],
    ]) {
      const res = await run(args);
      assert.equal(res.status, 2, args.join(' '));
      if (json) {
        const error = JSON.parse(res.stdout);
        assert.equal(error.ok, false);
        assert.equal(error.code, 'UNEXPECTED_ARG');
        assert.match(error.hint, /^hm /);
      } else {
        assert.match(res.stderr, /Code: UNEXPECTED_ARG/);
        assert.match(res.stderr, /Usage:/);
      }
      assert.equal(fs.readFileSync(file, 'utf8'), before, args.join(' '));
    }
  });
}

test('#1347 check each settings argument limit without echoing surplus input', async () => {
  const { validateInvocation } = await import('../../src/cli/safety.js');
  const { findCommandSpec } = await import('../../src/cli/shared.js');
  for (const args of [
    ['config', 'show'], ['config', 'reset'], ['config', 'purge'],
    ['config', 'NoColor', 'on'], ['config', 'network-timeout', '5s'], ['config', 'ui.tabs.doctor', 'on'],
    ['config', 'ignore', 'copilot', 'off'], ['config', 'ignored', 'copilot', 'on'],
    ['config', 'keybindings', 'doctor.askAgent', 'default'], ['config', 'keybindings', 'RESET'],
    ['config', 'skill-pins', 'clear'], ['config', 'pinned-skill-overrides', 'remove', 'pdf'],
    ['config', 'backup', 'retention', 'daily', '10'], ['config', 'backup.retention', 'daily', '10'],
    ['config', 'backup-retention', 'daily', '10'], ['config', 'backup', 'cap', '100mb'],
    ['config', 'discover-feeds', ' enable ', 'hackernews'], ['config', 'discover', 'reset'],
    ['config', 'discover.feeds.hackernews', 'off'],
    ['discover', 'feeds', 'list'], ['discover', 'feeds', 'ENABLE', 'hackernews'],
    ['discover', 'feeds', 'refresh', 'hackernews'], ['discover', 'feeds', 'remove', 'team'],
    ['discover', 'feeds', 'add', 'https://example.com/feed.json', 'team'],
  ]) {
    const { cmd, flags, positional } = parseCliArgs(args);
    const validate = (values) => validateInvocation(findCommandSpec(cmd), flags, values);
    assert.doesNotThrow(() => validate(positional), args.join(' '));
    assert.throws(() => validate([...positional, 'private-value']), (err) => {
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'UNEXPECTED_ARG');
      assert.doesNotMatch([err.message, err.hint, err.usage].join(' '), /private-value/);
      return true;
    }, args.join(' '));
  }
});

test('#715 doctor fix previews probe a trusted LSP without creating config or cache directories', () => {
  // LSP discovery also checks system bin dirs. Limit this CLI installation to the fixture LSP.
  const install = path.join(ROOT, 'install');
  const repo = path.dirname(path.dirname(BIN));
  for (const name of ['package.json', 'bin', 'src', 'catalog']) {
    fs.cpSync(path.join(repo, name), path.join(install, name), { recursive: true });
  }
  const catalogPath = path.join(install, 'catalog', 'registry.json');
  const catalog = JSON.parse(fs.readFileSync(catalogPath, 'utf8'));
  catalog.lsps = catalog.lsps.filter((entry) => entry.checkCmd === 'gopls');
  fs.writeFileSync(catalogPath, JSON.stringify(catalog));

  for (const [flag, legacy] of [['-n', true], ['--dry-run', false]]) {
    const sb = sandbox({ legacy });
    const bin = path.join(sb.home, 'bin');
    fs.mkdirSync(bin);
    const windows = process.platform === 'win32';
    const probe = windows
      ? '@echo off\r\nif not "%~1"=="version" exit /b 1\r\necho probed>"%USERPROFILE%\\probe.log"\r\necho gopls v1.2.3\r\n'
      : '#!/bin/sh\n[ "$1" = version ] || exit 1\necho probed > "$HOME/probe.log"\necho gopls v1.2.3\n';
    fs.writeFileSync(path.join(bin, windows ? 'gopls.cmd' : 'gopls'), probe, { mode: 0o700 });
    // Use only the fixture on PATH, including on Windows where PATH keys ignore case.
    for (const k of Object.keys(sb.env)) {
      if (k.toLowerCase() === 'path') delete sb.env[k];
    }
    sb.env.PATH = bin;
    sb.env.HM_OFFLINE = '0';
    delete sb.env.HM_CACHE_DIR;
    delete sb.env.HM_SANDBOX_ROOT;
    const res = spawnSync(process.execPath, [path.join(install, 'bin', 'hm.js'), 'doctor', '--fix', flag, '--json'], {
      cwd: install, env: sb.env, encoding: 'utf8', timeout: 60_000,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(JSON.parse(res.stdout).dryRun, true);
    assert.equal(fs.readFileSync(path.join(sb.home, 'probe.log'), 'utf8').trim(), 'probed');
    assert.equal(fs.existsSync(sb.currentDir), false);
    assert.equal(fs.existsSync(path.join(sb.env.XDG_CACHE_HOME, 'harness-mgr')), false);
    if (legacy) {
      assert.deepEqual(fs.readdirSync(sb.legacyDir), ['config.json']);
      assert.equal(fs.readFileSync(path.join(sb.legacyDir, 'config.json'), 'utf8'), '{"density":"compact"}\n');
    } else {
      assert.equal(fs.existsSync(sb.legacyDir), false);
    }
  }
});

test('#715 registry fallback leaves legacy config in place during LSP scans and fix planning', () => {
  for (const script of [
    "const { scanLsps } = await import('./src/ecosystem/lsps.js'); scanLsps({ skipCacheWrite: true, pathEnv: '' });",
    "const { planDoctorFix } = await import('./src/doctor-fixers.js'); await planDoctorFix({ kind: 'toolchain', toolchain: { name: 'go' } });",
  ]) {
    const sb = sandbox({ legacy: true });
    const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: path.dirname(path.dirname(BIN)), env: sb.env, encoding: 'utf8', timeout: 30_000,
    });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(fs.existsSync(path.join(sb.legacyDir, 'config.json')), true);
    assert.equal(fs.existsSync(sb.currentDir), false);
  }
});

test('#522 clean -n with leftovers appends nothing to activity.jsonl', async () => {
  const sb = sandbox();
  sb.env.HM_CONFIG_DIR = sb.currentDir;
  const created = await hm(['backup', 'create', '--json'], sb);
  assert.equal(created.status, 0, created.stderr);
  const logPath = path.join(sb.currentDir, 'activity.jsonl');
  const before = fs.readFileSync(logPath, 'utf8');
  const id = JSON.parse(created.stdout).snapshot.id;
  for (const args of [['backup', 'restore', id, '-n'], ['clean', '-n']]) {
    const res = await hm(args, sb);
    assert.equal(res.status, 0, res.stderr);
  }
  assert.equal(fs.readFileSync(logPath, 'utf8'), before);
});

test('#522 backup restore -n previews a snapshot still in the legacy store without migrating it', async () => {
  const sb = sandbox({ legacy: true });
  const store = path.join(sb.legacyDir, 'backups');
  const target = path.join(sb.home, '.claude', 'settings.json');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, '{}\n');
  const created = await hm(['backup', 'create', '--json'], { ...sb, env: { ...sb.env, HM_CONFIG_DIR: sb.legacyDir } });
  assert.equal(created.status, 0, created.stderr);
  const id = JSON.parse(created.stdout).snapshot.id;
  assert.equal(fs.existsSync(store), true);
  const res = await hm(['backup', 'restore', id, '-n'], sb);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(fs.existsSync(store), true);
  assert.equal(fs.existsSync(sb.currentDir), false);
});

test('#522 on a TTY, bare repair that cannot prompt is still a read-only usage error', async () => {
  const { isUsageErrorInvocation } = await import('../../src/cli/safety.js');
  const streams = [process.stdin, process.stdout, process.stderr];
  const saved = streams.map((s) => Object.getOwnPropertyDescriptor(s, 'isTTY'));
  const savedCi = process.env.CI;
  delete process.env.CI;
  try {
    for (const s of streams) Object.defineProperty(s, 'isTTY', { value: true, configurable: true });
    const probe = (...argv) => isUsageErrorInvocation(parseCliArgs(argv));
    for (const flag of ['--no-input', '--ci', '--json']) {
      assert.equal(probe('repair', flag), true, flag);
    }
    assert.equal(probe('repair'), false);
    assert.equal(probe('repair', '--json', '-y'), false);
  } finally {
    streams.forEach((s, i) => {
      if (saved[i]) Object.defineProperty(s, 'isTTY', saved[i]);
      else delete s.isTTY;
    });
    if (savedCi !== undefined) process.env.CI = savedCi;
  }
});

test('#522 previews read settings still in the legacy config.json', () => {
  const sb = sandbox({ legacy: true });
  const script = `const { loadConfigReadOnly } = await import(${JSON.stringify(new URL('../../src/config.js', import.meta.url).href)});
console.log(loadConfigReadOnly().density);`;
  const res = spawnSync(process.execPath, ['--input-type=module', '-e', script], { encoding: 'utf8', env: sb.env });
  assert.equal(res.stdout.trim(), 'compact', res.stderr);
  assert.equal(fs.existsSync(sb.currentDir), false);
});
});

describe('cli-update-dry-run-check-935', () => {
// #935: `hm update --dry-run` (and `-n`), `hm update --all --check`, and `hm update <id> --check`
// preview exact planned update commands, targets, versions, and skipped/up-to-date items without
// executing any updater, and align CLI help, man/hm.1, docs, and completions.

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN = path.join(ROOT, 'bin', 'hm.js');

function buildStubs({
  selfCheck = {
    currentVersion: '2.14.1',
    latestVersion: '2.15.0',
    updateAvailable: true,
    installMode: 'npm',
    canSelfUpdate: true,
    releaseUrl: 'https://www.npmjs.com/package/harness-mgr',
  },
  harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      installed: true,
      commands: ['claude'],
      installedVersion: '1.0.0',
      latestVersion: '1.2.0',
      updateStatus: 'outdated',
      updateAction: {
        label: 'npm install -g @anthropic-ai/claude-code@latest',
        cmd: 'npm',
        args: ['install', '-g', '@anthropic-ai/claude-code@latest'],
      },
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      installed: true,
      commands: ['codex'],
      installedVersion: '0.5.0',
      latestVersion: '0.5.0',
      updateStatus: 'up-to-date',
      updateAction: { label: 'npm install -g @openai/codex@latest', cmd: 'npm', args: ['install', '-g', '@openai/codex@latest'] },
    },
    {
      id: 'gemini',
      name: 'Gemini CLI',
      installed: true,
      commands: ['gemini'],
      installedVersion: '0.1.0',
      latestVersion: '0.2.0',
      updateStatus: 'outdated',
      pinnedVersion: '0.1.0',
      updateAction: { label: 'npm install -g @google/gemini-cli@latest', cmd: 'npm', args: ['install', '-g', '@google/gemini-cli@latest'] },
    },
    {
      id: 'aider',
      name: 'Aider',
      installed: true,
      commands: ['aider'],
      installedVersion: '0.80.0',
      latestVersion: '0.82.0',
      updateStatus: 'outdated',
      ignored: true,
      updateAction: { label: 'uv tool upgrade aider-chat', cmd: 'uv', args: ['tool', 'upgrade', 'aider-chat'] },
    },
    {
      id: 'cursor',
      name: 'Cursor CLI',
      installed: true,
      commands: ['cursor'],
      installedVersion: '0.45.0',
      latestVersion: '0.46.0',
      updateStatus: 'outdated',
      updateAction: { label: 'Auto-updates via Cursor app', cmd: null, args: [] },
    },
  ],
  extraScan = {
    targets: [
      {
        kind: 'lsp',
        id: 'lsp-pyright',
        name: 'Pyright LSP',
        installed: true,
        installedVersion: '1.1.390',
        latestVersion: '1.1.400',
        updateStatus: 'outdated',
        updateAction: { label: 'npm install -g pyright@latest', cmd: 'npm', args: ['install', '-g', 'pyright@latest'] },
      },
      {
        kind: 'utility',
        id: 'util-rg',
        name: 'ripgrep',
        installed: true,
        installedVersion: '14.1.0',
        latestVersion: '14.1.0',
        updateStatus: 'up-to-date',
        updateAction: { label: 'brew upgrade ripgrep', cmd: 'brew', args: ['upgrade', 'ripgrep'] },
      },
      {
        kind: 'app',
        id: 'zed-editor',
        name: 'Zed',
        installed: true,
        installedVersion: '0.170.0',
        latestVersion: '0.171.0',
        updateStatus: 'outdated',
        updateAction: { label: 'Updates itself (in-app updater)', cmd: null, args: [] },
      },
    ],
    failedKinds: [],
    uncheckedKinds: [],
  },
} = {}) {
  return {
    'self-update.js': `
      export async function checkSelfUpdate() {
        return ${JSON.stringify(selfCheck)};
      }
      export async function runSelfUpdate(onLine) {
        onLine('STUB-SELF-UPDATE-EXECUTED', false);
        return { ok: true, updated: true };
      }`,
    'update-target-scan.js': `
      export async function scanExtraUpdateTargets() {
        return ${JSON.stringify(extraScan)};
      }
      export const normalizeExtraScan = (r) => r;
      export const matchExtraUpdateTargets = (targets, parsed) =>
        (targets || []).filter((t) => (!parsed.kind || t.kind === parsed.kind) && (t.id === parsed.id || t.id === parsed.kind + '-' + parsed.id || t.id.replace(/^(?:util|lsp|app)-/, '') === parsed.id));
      export const isAutoUpdatable = (t) => Boolean(t && !t.ignored && !t.pinnedVersion && t.updateStatus === 'outdated' && t.updateAction?.cmd);
      export const uniqueBatchUpdates = (targets) => targets;
      export const isManualUpdate = (t) => Boolean(t && !t.ignored && !t.pinnedVersion && t.updateStatus === 'outdated' && !t.updateAction?.cmd);`,
    'scanner.js': `
      export async function scanHostHarnesses() {
        return { harnesses: ${JSON.stringify(harnesses)} };
      }`,
    'versions.js': `export async function checkLatestVersions() {}`,
    'updater.js': `
      export async function updateHostHarness(h, onLine) {
        onLine('STUB-HARNESS-EXECUTED ' + h.id, false);
        return { ok: true, code: 0 };
      }`,
  };
}

function sandbox(t, stubOpts = {}) {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-update-935-')));
  t.after(() => rmTemp(dir));
  const stubs = buildStubs(stubOpts);
  const hooks = path.join(dir, 'hooks.mjs');
  fs.writeFileSync(
    hooks,
    `const STUBS = ${JSON.stringify(stubs)};
export async function resolve(specifier, context, next) {
  const name = specifier.replace(/^\\.\\.\\//, '');
  if (context.parentURL?.endsWith('/src/cli/packages.js') && STUBS[name]) {
    return { url: 'data:text/javascript,' + encodeURIComponent(STUBS[name]), shortCircuit: true };
  }
  return next(specifier, context);
}`
  );
  fs.writeFileSync(
    path.join(dir, 'register.mjs'),
    `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(hooks).href)});\n`
  );
  return dir;
}

function buildTestEnv(dir, env = {}) {
  return withNoAutoBackup({
    ...process.env,
    HOME: dir,
    USERPROFILE: dir,
    APPDATA: dir,
    LOCALAPPDATA: dir,
    XDG_CONFIG_HOME: dir,
    XDG_CACHE_HOME: dir,
    XDG_DATA_HOME: dir,
    HM_CONFIG_DIR: dir,
    HM_CACHE_DIR: dir,
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_NO_DEPRECATION: '1',
    HM_NO_PATH_CHECK: '1',
    ...env,
  });
}

function hmAsync(dir, args, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(
      process.execPath,
      ['--import', pathToFileURL(path.join(dir, 'register.mjs')).href, BIN, ...args],
      { cwd: dir, env: buildTestEnv(dir, env), stdio: ['ignore', 'pipe', 'pipe'], shell: false, windowsHide: true }
    );
    let stdout = '';
    let stderr = '';
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      try { child.kill('SIGKILL'); } catch { /* already exited */ }
      reject(new Error(`hm timed out for ${args.join(' ')}`));
    }, 30_000);
    child.stdout.setEncoding('utf8').on('data', (c) => { stdout += c; });
    child.stderr.setEncoding('utf8').on('data', (c) => { stderr += c; });
    child.on('error', (err) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });
}

async function runBatch(items, concurrency, fn) {
  const results = Array.from({ length: items.length });
  let next = 0;
  const worker = async () => {
    for (let i = next++; i < items.length; i = next++) {
      results[i] = await fn(items[i], i);
    }
  };
  await Promise.all(Array.from({ length: Math.min(concurrency, items.length) }, worker));
  return results;
}

test('#935 hm update --dry-run --json previews self-update command and versions without executing updater', async (t) => {
  const dir = sandbox(t);
  const cases = [
    ['update', '--dry-run', '--json'],
    ['update', '-n', '--json'],
    ['update', 'self', '--dry-run', '--json'],
    ['update', 'hm', '--dry-run', '--json'],
    ['--update', '--dry-run', '--json'],
    ['self-update', '--dry-run', '--json'],
  ];
  await runBatch(cases, 4, async (args) => {
    const res = await hmAsync(dir, args);
    assert.equal(res.status, 0, `${args.join(' ')}: stderr=${res.stderr}`);
    assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-EXECUTED/);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.dryRun, true);
    assert.equal(json.scope, 'self');
    assert.equal(json.currentVersion, '2.14.1');
    assert.equal(json.latestVersion, '2.15.0');
    assert.equal(json.updateAvailable, true);
    assert.equal(json.planned.length, 1);
    assert.equal(json.planned[0].id, 'hm');
    assert.equal(json.planned[0].command, 'npm install -g harness-mgr@2.15.0');
    assert.deepEqual(json.manualTargets, []);
    assert.deepEqual(json.skipped, []);
  });
  assert.equal(fs.existsSync(path.join(dir, 'activity.jsonl')), false, 'dry-run must not record activity');
});

test('#935 hm update --dry-run human output prints planned self-update command and versions without mutating', async (t) => {
  const dir = sandbox(t);
  const [res, quietRes] = await Promise.all([
    hmAsync(dir, ['update', '--dry-run']),
    hmAsync(dir, ['update', '--dry-run', '-q']),
  ]);
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /Dry-run preview \(no updates will be run\):/);
  assert.match(res.stdout, /harness-mgr \(hm\)/);
  assert.match(res.stdout, /2\.14\.1 -> 2\.15\.0/);
  assert.match(res.stdout, /npm install -g harness-mgr@2\.15\.0/);
  assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-EXECUTED/);

  assert.equal(quietRes.status, 0, quietRes.stderr);
  assert.equal(quietRes.stdout, '');
});

test('#935 hm update --all --dry-run --json and --all --check --json return full plan without running updaters', async (t) => {
  const dir = sandbox(t);
  const cases = [
    [['update', '--all', '--dry-run', '--json'], false],
    [['update', '--all', '-n', '--json'], false],
    [['update', '--all', '--check', '--json'], true],
    [['update', '--all', '--dry-run', '--check', '--json'], false],
  ];
  await runBatch(cases, 4, async ([args, expectCheckOnly]) => {
    const res = await hmAsync(dir, args);
    assert.equal(res.status, 0, `${args.join(' ')}: stderr=${res.stderr}`);
    assert.doesNotMatch(res.stdout, /STUB-HARNESS-EXECUTED/);
    assert.doesNotMatch(res.stdout, /STUB-SELF-UPDATE-EXECUTED/);
    const json = JSON.parse(res.stdout);
    assert.equal(json.ok, true);
    assert.equal(json.dryRun, true);
    assert.equal(json.checkOnly, expectCheckOnly);
    assert.equal(json.scope, 'all');
    assert.deepEqual(json.results, []);

    assert.deepEqual(
      json.planned.map((p) => [p.kind, p.id, p.currentVersion, p.latestVersion, p.command]),
      [
        ['harness', 'claude', '1.0.0', '1.2.0', 'npm install -g @anthropic-ai/claude-code@latest'],
        ['lsp', 'lsp-pyright', '1.1.390', '1.1.400', 'npm install -g pyright@latest'],
      ]
    );
    assert.deepEqual(
      json.manualTargets.map((m) => [m.kind, m.id, m.currentVersion, m.latestVersion, m.label]),
      [
        ['harness', 'cursor', '0.45.0', '0.46.0', 'Auto-updates via Cursor app'],
        ['app', 'zed-editor', '0.170.0', '0.171.0', 'Updates itself (in-app updater)'],
      ]
    );
    assert.deepEqual(
      json.skipped.map((s) => [s.kind, s.id, s.reason]),
      [
        ['harness', 'codex', 'up-to-date'],
        ['harness', 'gemini', 'pinned'],
        ['harness', 'aider', 'ignored'],
        ['utility', 'util-rg', 'up-to-date'],
      ]
    );
    assert.equal(json.skipped.find((s) => s.id === 'gemini').pinnedVersion, '0.1.0');
  });
  assert.equal(fs.existsSync(path.join(dir, 'activity.jsonl')), false, 'previews must not record activity');
});

test('#935 hm update --all --dry-run and --all --check human output list commands, versions, manual, and skipped items', async (t) => {
  const dir = sandbox(t);
  const [dry, chk] = await Promise.all([
    hmAsync(dir, ['update', '--all', '--dry-run']),
    hmAsync(dir, ['update', '--all', '--check']),
  ]);
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry-run preview \(no updates will be run\):/);
  assert.match(dry.stdout, /Planned updates \(2\):/);
  assert.match(dry.stdout, /Claude Code.*1\.0\.0 -> 1\.2\.0.*npm install -g @anthropic-ai\/claude-code@latest/);
  assert.match(dry.stdout, /Pyright LSP.*1\.1\.390 -> 1\.1\.400.*npm install -g pyright@latest/);
  assert.match(dry.stdout, /Manual update \/ migration required \(2\):/);
  assert.match(dry.stdout, /Cursor CLI.*0\.45\.0 -> 0\.46\.0.*Auto-updates via Cursor app/);
  assert.match(dry.stdout, /Skipped \/ up-to-date \(4\):/);
  assert.match(dry.stdout, /Codex CLI.*up to date/);
  assert.match(dry.stdout, /Gemini CLI.*pinned to 0\.1\.0/);
  assert.match(dry.stdout, /Aider.*ignored/);
  assert.doesNotMatch(dry.stdout, /STUB-HARNESS-EXECUTED/);

  assert.equal(chk.status, 0, chk.stderr);
  assert.match(chk.stdout, /Update check \(no updates will be run\):/);
  assert.match(chk.stdout, /npm install -g @anthropic-ai\/claude-code@latest/);
  assert.doesNotMatch(chk.stdout, /STUB-HARNESS-EXECUTED/);
});

test('#935 hm update <id> --dry-run and --check preview single targets (outdated, up-to-date, manual, kind-qualified)', async (t) => {
  const dir = sandbox(t);

  const [outdated, upToDate, upToDateText, manual, lsp] = await runBatch(
    [
      ['update', 'claude', '--dry-run', '--json'],
      ['update', 'codex', '--check', '--json'],
      ['update', 'codex', '--dry-run'],
      ['update', 'cursor', '--dry-run', '--json'],
      ['update', 'lsp:pyright', '--check', '--json'],
    ],
    4,
    (args) => hmAsync(dir, args)
  );

  assert.equal(outdated.status, 0, outdated.stderr);
  const outJson = JSON.parse(outdated.stdout);
  assert.equal(outJson.ok, true);
  assert.equal(outJson.dryRun, true);
  assert.equal(outJson.scope, 'target');
  assert.equal(outJson.id, 'claude');
  assert.equal(outJson.command, 'npm install -g @anthropic-ai/claude-code@latest');
  assert.equal(outJson.planned.length, 1);
  assert.equal(outJson.skipped.length, 0);

  assert.equal(upToDate.status, 0, upToDate.stderr);
  const upJson = JSON.parse(upToDate.stdout);
  assert.equal(upJson.ok, true);
  assert.equal(upJson.dryRun, true);
  assert.equal(upJson.checkOnly, true);
  assert.equal(upJson.id, 'codex');
  assert.equal(upJson.alreadyUpToDate, true);
  assert.equal(upJson.planned.length, 1);
  assert.equal(upJson.planned[0].alreadyUpToDate, true);
  assert.equal(upJson.planned[0].command, 'npm install -g @openai/codex@latest');
  assert.equal(upJson.skipped.length, 0);

  assert.equal(upToDateText.status, 0, upToDateText.stderr);
  assert.match(upToDateText.stdout, /already up to date/);
  assert.match(upToDateText.stdout, /npm install -g @openai\/codex@latest/);

  assert.equal(manual.status, 0, manual.stderr);
  const manJson = JSON.parse(manual.stdout);
  assert.equal(manJson.ok, true);
  assert.equal(manJson.planned.length, 0);
  assert.equal(manJson.manualTargets.length, 1);
  assert.equal(manJson.manualTargets[0].label, 'Auto-updates via Cursor app');

  assert.equal(lsp.status, 0, lsp.stderr);
  const lspJson = JSON.parse(lsp.stdout);
  assert.equal(lspJson.kind, 'lsp');
  assert.equal(lspJson.id, 'lsp-pyright');
  assert.equal(lspJson.currentVersion, '1.1.390');
  assert.equal(lspJson.latestVersion, '1.1.400');
  assert.equal(lspJson.planned[0].command, 'npm install -g pyright@latest');
});

test('#935 single extra target preview requests checkLatest=true while real update keeps checkLatest=false', async () => {
  const seen = [];
  const deps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [] }) },
    versions: { checkLatestVersions: async () => {} },
    updater: { updateHostHarness: async () => ({ ok: true, code: 0 }) },
    preMutation: async () => { throw new Error('preMutation must not run on dry-run'); },
    resolveOutsideCheckout: (item) => ({ ok: true, item }),
    extraTargets: async (opts) => {
      seen.push(opts.checkLatest);
      return [
        {
          kind: 'lsp',
          id: 'lsp-pyright',
          name: 'Pyright',
          installedVersion: '1.0.0',
          latestVersion: '1.1.0',
          updateStatus: 'outdated',
          updateAction: { label: 'npm install -g pyright@latest', cmd: 'npm', args: ['install', '-g', 'pyright@latest'] },
        },
      ];
    },
  };
  const savedLog = console.log;
  console.log = () => {};
  try {
    await cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:pyright', '--dry-run', '--json'])), deps);
    await cmdUpdate(createCliContext(parseCliArgs(['update', 'lsp:pyright', '--check', '--json'])), deps);
  } finally {
    console.log = savedLog;
  }
  assert.deepEqual(seen, [true, true]);
});

test('#935 conflicting and unsupported update option combinations fail with exit 2', async (t) => {
  const dir = sandbox(t);
  const env = buildTestEnv(dir);
  for (const args of [
    ['update', '--dry-run', '--apply'],
    ['update', '-n', '--apply'],
    ['update', '--check', '--apply'],
    ['self-update', '--dry-run', '--apply'],
    ['self-update', '--check', '--apply'],
    ['update', 'claude', '--all', '--dry-run'],
    ['update', 'claude', '--all', '--check'],
  ]) {
    const res = await runCliInProcess(args, { cwd: dir, env });
    assert.equal(res.status, 2, `${args.join(' ')}: stdout=${res.stdout} stderr=${res.stderr}`);
    assert.match(res.stderr, /Conflicting options|Cannot combine/);
  }
  for (const args of [
    ['update', '--all', '--apply'],
    ['update', '--all', '--force'],
    ['update', 'claude', '--yes'],
  ]) {
    const res = await runCliInProcess(args, { cwd: dir, env });
    assert.equal(res.status, 2, `${args.join(' ')}`);
    assert.match(res.stderr, /Unknown or unsupported option/);
  }
});

test('#935 incomplete scans, self-update check errors, and offline mode exit 1 cleanly in preview mode', async (t) => {
  const dirErr = sandbox(t, {
    selfCheck: { currentVersion: '2.14.1', latestVersion: null, updateAvailable: false, installMode: 'npm', error: 'network timeout' },
    extraScan: { targets: [], failedKinds: ['lsp'], uncheckedKinds: ['app'] },
  });

  const [selfJson, selfText, allInc, offline] = await runBatch(
    [
      ['update', '--dry-run', '--json'],
      ['update', '--dry-run'],
      ['update', '--all', '--check', '--json'],
      ['update', '--all', '--dry-run', '--offline'],
    ],
    4,
    (args) => hmAsync(dirErr, args)
  );

  assert.equal(selfJson.status, 1);
  const sj = JSON.parse(selfJson.stdout);
  assert.equal(sj.ok, false);
  assert.equal(sj.dryRun, true);
  assert.equal(sj.error, 'network timeout');

  assert.equal(selfText.status, 1);
  assert.match(selfText.stderr, /network timeout/);

  assert.equal(allInc.status, 1);
  const aj = JSON.parse(allInc.stdout);
  assert.equal(aj.ok, false);
  assert.equal(aj.incomplete, true);
  assert.deepEqual(aj.failedKinds, ['lsp', 'app']);

  assert.equal(offline.status, 1);
  assert.match(offline.stderr, /offline mode/i);
});

test('#935 unit tests for update-plan cross-platform formatting and self-update install modes', () => {
  assert.equal(formatUpdateCommand(null), null);
  assert.equal(formatUpdateCommand({ cmd: null, label: 'Manual' }), null);
  assert.equal(formatUpdateCommand({ cmd: 'npm', args: ['install', '-g', 'pkg'], label: 'npm install -g pkg' }), 'npm install -g pkg');
  assert.equal(
    formatUpdateCommand({ cmd: 'C:\\Program Files\\nodejs\\npm.cmd', args: ['install', '-g', 'my pkg@latest'] }),
    "C:\\Program Files\\nodejs\\npm.cmd install -g 'my pkg@latest'"
  );

  assert.equal(describeSelfUpdateCommand({ installMode: 'git' }).command, 'git pull --ff-only');
  assert.equal(
    describeSelfUpdateCommand({ installMode: 'npm', latestVersion: '2.15.0' }).command,
    'npm install -g harness-mgr@2.15.0'
  );
  assert.equal(
    describeSelfUpdateCommand({ installMode: 'npm', npmSource: 'github-tarball' }).command,
    'npm install -g github:littledog-inds/harness-mgr'
  );
  assert.match(describeSelfUpdateCommand({ installMode: 'release', latestVersion: '2.15.0' }).command, /v2\.15\.0 release archive/);
  assert.equal(describeSelfUpdateCommand({ installMode: 'homebrew' }).command, null);
  assert.equal(describeSelfUpdateCommand({ installMode: 'homebrew' }).label, 'brew upgrade harness-mgr');

  const upToDate = buildSelfUpdatePreview({ currentVersion: '2.15.0', latestVersion: '2.15.0', updateAvailable: false, installMode: 'git' });
  assert.equal(upToDate.planned.length, 0);
  assert.equal(upToDate.skipped.length, 1);
  assert.equal(upToDate.skipped[0].reason, 'up-to-date');

  const forced = buildSelfUpdatePreview({ currentVersion: '2.15.0', latestVersion: '2.15.0', updateAvailable: false, installMode: 'git' }, { force: true });
  assert.equal(forced.planned.length, 1);
  assert.equal(forced.skipped.length, 0);

  const hb = buildSelfUpdatePreview({ currentVersion: '2.14.0', latestVersion: '2.15.0', updateAvailable: true, installMode: 'homebrew', canSelfUpdate: false });
  assert.equal(hb.planned.length, 0);
  assert.equal(hb.manualTargets.length, 1);
  assert.equal(hb.manualTargets[0].label, 'brew upgrade harness-mgr');

  // Deduplicated item in --all preview
  const kept = { id: 'a', kind: 'harness', name: 'A', installedVersion: '1', latestVersion: '2', updateStatus: 'outdated', updateAction: { cmd: 'brew', args: ['upgrade', 'x'], label: 'brew upgrade x' } };
  const dup = { id: 'b', kind: 'utility', name: 'B', installedVersion: '1', latestVersion: '2', updateStatus: 'outdated', updateAction: { cmd: 'brew', args: ['upgrade', 'x'], label: 'brew upgrade x' } };
  const allPrev = buildAllUpdatePreview({ installed: [kept], extras: [dup], plannedTargets: [kept], manualTargets: [], failedKinds: [] });
  assert.equal(allPrev.planned.length, 1);
  assert.equal(allPrev.skipped.length, 1);
  assert.equal(allPrev.skipped[0].reason, 'deduplicated');

  const single = buildSingleUpdatePreview(kept, { checkOnly: true });
  assert.equal(single.checkOnly, true);
  assert.equal(single.planned.length, 1);
});

test('#935 help, man/hm.1, docs/cli-reference.md, and all 4 shell completions document --dry-run, -n, and --check on hm update', async (t) => {
  const dir = sandbox(t);
  const spec = findCommandSpec('update');
  for (const flag of ['--dry-run', '-n', '--check', '--all', '--json']) {
    assert.ok(spec.allowedFlags.includes(flag), `update spec missing ${flag}`);
  }
  assert.match(spec.usage, /hm update \[self\|hm\].*--dry-run.*\| hm update <id>\|<kind>:<id>\|--all \[--dry-run\|-n\|--check\] \[--json\]/);

  const helpRes = await runCliInProcess(['update', '--help'], { cwd: dir, env: buildTestEnv(dir) });
  assert.equal(helpRes.status, 0, helpRes.stderr);
  assert.match(helpRes.stdout, /--dry-run/);
  assert.match(helpRes.stdout, /--check/);
  assert.match(helpRes.stdout, /hm update --all --dry-run/);
  assert.match(helpRes.stdout, /hm update --all --check --json/);

  const man = fs.readFileSync(path.join(ROOT, 'man', 'hm.1'), 'utf8');
  assert.ok(man.includes('hm update \\-\\-all \\-\\-dry\\-run'));
  assert.ok(man.includes('hm update \\-\\-all \\-\\-check \\-\\-json'));

  const cliRef = fs.readFileSync(path.join(ROOT, 'docs', 'cli-reference.md'), 'utf8');
  assert.match(cliRef, /hm update <id\\\|--all> \[--dry-run\\\|-n\\\|--check\] \[--json\]/);

  const pwsh = generatePwshCompletion();
  const bash = generateBashCompletion();
  const zsh = generateZshCompletion();
  const fish = generateFishCompletion();
  assert.match(pwsh, /'update'\s*=\s*@\([^)]*'--dry-run'[^)]*'-n'[^)]*'--check'/);
  assert.match(bash, /update\|upgrade\) opts="[^"]*--dry-run[^"]*-n[^"]*--check/);
  assert.match(zsh, /update\|upgrade\)[\s\S]*?'--dry-run\[[\s\S]*?'-n\[[\s\S]*?'--check\[/);
  assert.match(fish, /complete -c hm -n '__hm_using_command update upgrade' -l dry-run/);
  assert.match(fish, /complete -c hm -n '__hm_using_command update upgrade' -s n\b/);
  assert.match(fish, /complete -c hm -n '__hm_using_command update upgrade' -l check/);
});
});
