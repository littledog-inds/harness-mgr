import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getEventListeners } from 'node:events';
import * as nodeModule from 'node:module';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  GLOBAL_FLAGS,
  KNOWN_SHORT_FLAGS,
  FLAG_DESCRIPTIONS,
  findCommandSpec,
  parseCliArgs,
  createCliContext,
  validateFlagsForSpec,
  isInteractiveTerminal,
  canPromptInteractively,
  setNoInputMode,
  isNoInputMode,
  isDryRun,
  promptConfirm,
  writePagedOutput,
  CliError,
} from '../src/cli/shared.js';
import { cmdWsl } from '../src/cli/status.js';
import { cmdClean, cmdDedupe } from '../src/cli/doctor.js';
import {
  generatePwshCompletion,
  generateBashCompletion,
  generateZshCompletion,
} from '../src/cli/completion.js';
import { runGenerateManCli } from '../scripts/generate-man.mjs';
import { planBackupCleanup, formatBytes } from '../src/updater.js';
import { rmTemp } from './helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';

function createSandbox(prefix = 'hm-230-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root =
    typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'cfg', 'harness-mgr');
  const backupDir = path.join(root, 'backups');
  const xdgConfig = path.join(root, 'xdg-config');
  const xdgCache = path.join(root, 'xdg-cache');
  const localAppData = path.join(root, 'local-appdata');
  const appData = path.join(root, 'appdata');
  for (const d of [home, configDir, backupDir, xdgConfig, xdgCache, localAppData, appData]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_BACKUP_DIR: backupDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    NO_COLOR: '1',
    CI: '',
  };
  delete env.CI;
  return {
    root,
    home,
    configDir,
    backupDir,
    env,
    cleanup() {
      rmTemp(root);
    },
  };
}

function runHm(args, env, extraOpts = {}) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: REPO_ROOT,
    env,
    encoding: 'utf8',
    timeout: 20_000,
    windowsHide: true,
    ...extraOpts,
  });
}

async function captureConsole(fn) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  const prevExitCode = process.exitCode;
  process.exitCode = undefined;
  console.log = (...args) => logs.push(args.join(' '));
  console.error = (...args) => errs.push(args.join(' '));
  try {
    await fn();
    return { stdout: logs.join('\n'), stderr: errs.join('\n'), exitCode: process.exitCode ?? 0 };
  } finally {
    console.log = origLog;
    console.error = origErr;
    process.exitCode = prevExitCode;
  }
}

test('#230: --no-input global flag forces isInteractiveTerminal() === false even on TTY and disables paging', async () => {
  assert.ok(GLOBAL_FLAGS.includes('--no-input'), 'GLOBAL_FLAGS must include --no-input');
  assert.ok(FLAG_DESCRIPTIONS['--no-input'], 'FLAG_DESCRIPTIONS must document --no-input');

  const parsed = parseCliArgs(['--no-input', 'status']);
  assert.equal(parsed.cliArgError, null);
  assert.equal(parsed.flags.has('--no-input'), true);
  const ctx = createCliContext(parsed);
  assert.equal(ctx.noInput, true);

  const ttyPair = { stdin: { isTTY: true }, stdout: { isTTY: true }, env: {} };
  assert.equal(isInteractiveTerminal(ttyPair), true);
  assert.equal(isInteractiveTerminal({ ...ttyPair, noInput: true }), false);
  assert.equal(isInteractiveTerminal({ ...ttyPair, flags: new Set(['--no-input']) }), false);
  assert.equal(isInteractiveTerminal({ ...ttyPair, flags: ['--no-input'] }), false);
  assert.equal(isInteractiveTerminal({ ...ttyPair, env: { CI: '1' } }), false);
  assert.equal(isInteractiveTerminal({ stdin: { isTTY: false }, stdout: { isTTY: true }, env: {} }), false);

  // Prompt visibility gate: redirected stderr (e.g. `2>errors.log`) must NOT block blindly
  assert.equal(
    canPromptInteractively({ stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true }, env: {} }),
    true
  );
  assert.equal(
    canPromptInteractively({ stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: false }, env: {} }),
    false
  );
  assert.equal(
    canPromptInteractively({ stdin: { isTTY: true }, stdout: { isTTY: true }, stderr: { isTTY: true }, noInput: true, env: {} }),
    false
  );

  // Module-level noInputMode (used by bin/hm.js) forces zero-arg isInteractiveTerminal() to false
  const prevInTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const prevOutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  const prevCi = process.env.CI;
  try {
    delete process.env.CI;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    setNoInputMode(false);
    assert.equal(isNoInputMode(), false);
    assert.equal(isInteractiveTerminal(), true);

    setNoInputMode(true);
    assert.equal(isNoInputMode(), true);
    assert.equal(isInteractiveTerminal(), false, 'global --no-input mode must force zero-arg isInteractiveTerminal() to false');
  } finally {
    setNoInputMode(false);
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
    if (prevInTty) Object.defineProperty(process.stdin, 'isTTY', prevInTty);
    else delete process.stdin.isTTY;
    if (prevOutTty) Object.defineProperty(process.stdout, 'isTTY', prevOutTty);
    else delete process.stdout.isTTY;
  }

  // writePagedOutput must skip interactive paging when --no-input is active
  let spawnCalled = false;
  const chunks = [];
  const longText = `${Array.from({ length: 80 }, (_, i) => `line ${i}`).join('\n')}\n`;
  const pageRes = await writePagedOutput(longText, ctx, {
    stdout: { isTTY: true, rows: 24, columns: 80, write: (s) => chunks.push(String(s)) },
    env: { PAGER: 'less' },
    spawnFn: () => {
      spawnCalled = true;
      throw new Error('pager must not be spawned under --no-input');
    },
  });
  assert.equal(spawnCalled, false);
  assert.equal(pageRes.paged, false);
  assert.equal(chunks.join(''), longText);
});

test('#230: promptConfirm reads y/yes/n/empty/EOF cleanly on stderr and respects AbortSignal', async () => {
  const runCase = async (inputText) => {
    const input = new PassThrough();
    const output = new PassThrough();
    const outChunks = [];
    output.on('data', (d) => outChunks.push(d.toString('utf8')));
    const p = promptConfirm('Confirm? [y/N] ', { input, output });
    if (inputText !== null) input.write(inputText);
    input.end();
    const result = await p;
    return { result, promptOut: outChunks.join('') };
  };

  const rYes = await runCase('y\n');
  assert.equal(rYes.result, true);
  assert.match(rYes.promptOut, /Confirm\? \[y\/N\] /);

  assert.equal((await runCase('YES\n')).result, true);
  assert.equal((await runCase('n\n')).result, false);
  assert.equal((await runCase('\n')).result, false);
  assert.equal((await runCase(null)).result, false, 'EOF must default safely to No');

  const aborted = new AbortController();
  aborted.abort();
  await assert.rejects(
    () => promptConfirm('Confirm? [y/N] ', { input: new PassThrough(), output: new PassThrough(), signal: aborted.signal }),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR'
  );

  // EOF with a shared AbortSignal must release all abort listeners cleanly (no leak)
  const sharedCtrl = new AbortController();
  const eofIn = new PassThrough();
  const eofOut = new PassThrough();
  const eofPromise = promptConfirm('Confirm? [y/N] ', {
    input: eofIn,
    output: eofOut,
    signal: sharedCtrl.signal,
  });
  eofIn.end();
  assert.equal(await eofPromise, false);
  assert.equal(
    getEventListeners(sharedCtrl.signal, 'abort').length,
    0,
    'promptConfirm must remove its abort listener after EOF'
  );

  // Ctrl+C (0x03 in TTY mode) must reject with AbortError (exitCode 130), NOT return false
  const ttyIn = new PassThrough();
  const ttyOut = new PassThrough();
  Object.defineProperty(ttyOut, 'isTTY', { value: true, configurable: true });
  const sigintPromise = promptConfirm('Confirm? [y/N] ', { input: ttyIn, output: ttyOut });
  ttyIn.write('\x03');
  await assert.rejects(
    () => sigintPromise,
    (err) => (err?.name === 'AbortError' || err?.code === 'ABORT_ERR') && err?.exitCode === 130
  );
});

test('#230: -n short alias maps to dryRun on supported commands and exits 2 on unsupported commands', () => {
  assert.equal(KNOWN_SHORT_FLAGS.has('n'), true);
  assert.match(FLAG_DESCRIPTIONS['-n'] || '', /--dry-run/i);

  for (const cmdName of ['clean', 'dedupe', 'wsl', 'backup', 'doctor']) {
    const spec = findCommandSpec(cmdName);
    assert.ok(spec, `Expected spec for ${cmdName}`);
    assert.ok(spec.allowedFlags.includes('--dry-run'), `${cmdName} must allow --dry-run`);
    assert.ok(spec.allowedFlags.includes('-n'), `${cmdName} must allow -n`);
    assert.equal(validateFlagsForSpec(spec, new Set(['-n'])), true);
  }

  const bundled = parseCliArgs(['clean', '-ny']);
  assert.equal(bundled.flags.has('-n'), true);
  assert.equal(bundled.flags.has('-y'), true);
  const bundledCtx = createCliContext(bundled);
  assert.equal(bundledCtx.dryRun, true);
  assert.equal(isDryRun(bundledCtx), true);
  assert.equal(isDryRun(new Set(['-n'])), true);
  assert.equal(isDryRun(new Set(['--dry-run'])), true);
  assert.equal(isDryRun(new Set(['--yes'])), false);

  for (const unsupported of ['status', 'config', 'refresh']) {
    const spec = findCommandSpec(unsupported);
    assert.throws(
      () => validateFlagsForSpec(spec, new Set(['-n'])),
      (err) => err instanceof CliError && err.exitCode === 2 && /"-n"/.test(err.message)
    );
  }

  const sb = createSandbox('hm-230-short-n-');
  try {
    const res = runHm(['status', '-n'], sb.env);
    assert.equal(res.status, 2, `Expected exit 2 for hm status -n, got ${res.status}: ${res.stderr}`);
    assert.match(res.stderr, /-n/);
  } finally {
    sb.cleanup();
  }
});

test('#230: cmdWsl --shutdown & --stop guards (--dry-run/-n, --no-input/non-TTY exit 2, mock TTY y/n, --yes/-y)', async () => {
  const sampleDistros = {
    available: true,
    error: null,
    distros: [
      { name: 'Ubuntu', state: 'Running', version: '2', isDefault: true },
      { name: 'Debian', state: 'Stopped', version: '2', isDefault: false },
    ],
  };

  const makeDeps = (overrides = {}) => {
    let shutdownCalls = 0;
    let scanCalls = 0;
    const terminateCalls = [];
    return {
      isWin: true,
      isInteractive: () => false,
      listRunningWslDistros: async () => ({ ok: true, error: null, names: ['Ubuntu'] }),
      wsl: {
        listWslDistros: async () => sampleDistros,
        scanWslDistro: async () => {
          scanCalls += 1;
          return { scanned: true, harnesses: [], lsps: [] };
        },
        loadWslCache: () => ({}),
        formatRelativeAge: () => '1m ago',
        terminateWslDistro: async (name) => {
          terminateCalls.push(name);
          return { ok: true };
        },
        shutdownWsl: async () => {
          shutdownCalls += 1;
          return { ok: true };
        },
      },
      getShutdownCalls: () => shutdownCalls,
      getScanCalls: () => scanCalls,
      getTerminateCalls: () => terminateCalls,
      ...overrides,
    };
  };

  // 0. --scan -n / --dry-run (without --shutdown/--stop) MUST fail fast with exit 2 and NEVER wake/scan distros
  for (const argv of [
    ['wsl', '--scan', '-n'],
    ['wsl', '--scan', '--dry-run'],
    ['wsl', '-n'],
  ]) {
    const deps = makeDeps();
    await assert.rejects(
      () => cmdWsl(createCliContext(parseCliArgs(argv)), deps),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION'
    );
    assert.equal(deps.getScanCalls(), 0, 'dry-run outside --shutdown/--stop must never scan/wake distros');
  }

  // 1. --shutdown --dry-run (human) & -n (--json): inspects running distros locale-independently, never shuts down
  for (const flag of ['--dry-run', '-n']) {
    const deps = makeDeps();
    const out = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', flag])), deps);
    });
    assert.equal(deps.getShutdownCalls(), 0);
    assert.match(out.stdout, /Dry-run preview/i);
    assert.match(out.stdout, /Ubuntu/);

    const depsJson = makeDeps();
    const outJson = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', flag, '--json'])), depsJson);
    });
    assert.equal(depsJson.getShutdownCalls(), 0);
    const payload = JSON.parse(outJson.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.dryRun, true);
    assert.equal(payload.action, 'shutdown');
    assert.equal(payload.wouldTerminateCount, 1);
    assert.deepEqual(payload.runningDistros.map((d) => d.name), ['Ubuntu']);
  }

  // 1b. Non-English localized state in listWslDistros still reports running distros accurately via --list --running --quiet
  {
    const localizedDeps = makeDeps({
      wsl: {
        ...makeDeps().wsl,
        listWslDistros: async () => ({
          available: true,
          error: null,
          distros: [
            { name: 'Ubuntu', state: 'Wird ausgeführt', version: '2', isDefault: true },
            { name: 'Debian', state: 'Angehalten', version: '2', isDefault: false },
          ],
        }),
      },
      listRunningWslDistros: undefined,
      resolveWslExe: () => 'C:\\Windows\\System32\\wsl.exe',
      execCapture: async (cmd, args) => {
        assert.equal(cmd, 'C:\\Windows\\System32\\wsl.exe', 'preview probe must use trusted System32 wsl.exe path');
        assert.deepEqual(args, ['--list', '--running', '--quiet']);
        return { code: 0, stdout: 'Ubuntu\r\n', stderr: '' };
      },
    });
    const out = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', '-n', '--json'])), localizedDeps);
    });
    assert.equal(out.exitCode, 0);
    const payload = JSON.parse(out.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.wouldTerminateCount, 1);
    assert.equal(payload.runningDistros[0].name, 'Ubuntu');
  }

  // 1c. Failed WSL enumeration must report ok: false, wouldTerminateCount: null, exitCode 1 (not falsely 0)
  {
    const failDeps = makeDeps({
      wsl: {
        ...makeDeps().wsl,
        listWslDistros: async () => ({ available: false, error: 'wsl.exe timed out', distros: [] }),
      },
      listRunningWslDistros: async () => ({ ok: false, error: 'wsl.exe timed out', names: null }),
    });
    const out = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', '-n', '--json'])), failDeps);
    });
    assert.equal(out.exitCode, 1);
    const payload = JSON.parse(out.stdout);
    assert.equal(payload.ok, false);
    assert.equal(payload.dryRun, true);
    assert.equal(payload.runningDistros, null);
    assert.equal(payload.wouldTerminateCount, null);
  }

  // 2. --shutdown without --yes under non-TTY, --no-input, or --json: throws CliError exitCode 2 with flag hint
  for (const [argv, expectedCode] of [
    [['wsl', '--shutdown'], 'CONFIRMATION_REQUIRED'],
    [['wsl', '--shutdown', '--no-input'], 'INTERACTION_DISABLED'],
    [['wsl', '--shutdown', '--json'], 'CONFIRMATION_REQUIRED'],
    [['wsl', '--stop'], 'CONFIRMATION_REQUIRED'],
    [['wsl', '--stop', '--no-input'], 'INTERACTION_DISABLED'],
  ]) {
    const deps = makeDeps({
      // Even if TTY were true, --no-input or --json must refuse!
      isInteractive: (ctx) => !ctx.noInput && argv.includes('--json'),
    });
    await assert.rejects(
      () => cmdWsl(createCliContext(parseCliArgs(argv)), deps),
      (err) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.code, expectedCode);
        assert.match(err.hint || '', /--yes \(-y\)/);
        assert.match(err.hint || '', /--dry-run \(-n\)/);
        return true;
      }
    );
    assert.equal(deps.getShutdownCalls(), 0);
  }

  // 3. --shutdown with mock TTY confirm: 'n' cancels cleanly (exit 0), 'y' executes shutdownWsl
  {
    const deps = makeDeps({ isInteractive: () => true });
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const errChunks = [];
    stderr.on('data', (d) => errChunks.push(d.toString('utf8')));
    const ctx = Object.assign(createCliContext(parseCliArgs(['wsl', '--shutdown'])), { stdin, stderr });
    stdin.end('n\n');
    const out = await captureConsole(async () => {
      await cmdWsl(ctx, deps);
    });
    assert.equal(deps.getShutdownCalls(), 0);
    assert.match(errChunks.join(''), /Shut down WSL2 \(terminates all running Linux distros\)\? \[y\/N\] /);
    assert.match(out.stdout, /Cancelled/i);
    assert.equal(out.exitCode, 0);
  }
  {
    const deps = makeDeps({ isInteractive: () => true });
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const ctx = Object.assign(createCliContext(parseCliArgs(['wsl', '--shutdown'])), { stdin, stderr });
    stdin.end('y\n');
    const out = await captureConsole(async () => {
      await cmdWsl(ctx, deps);
    });
    assert.equal(deps.getShutdownCalls(), 1);
    assert.match(out.stdout, /WSL2 shut down/i);
    assert.equal(out.exitCode, 0);
  }

  // 4. --shutdown --yes and -y (even with --no-input): proceeds without prompting
  for (const yesFlag of ['--yes', '-y']) {
    const deps = makeDeps({ isInteractive: () => false });
    const out = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', '--no-input', yesFlag, '--json'])), deps);
    });
    assert.equal(deps.getShutdownCalls(), 1);
    assert.equal(JSON.parse(out.stdout).ok, true);
  }

  // 5. --stop ubuntu -n resolves case-insensitively and previews without terminating; missing distro fails with DISTRO_NOT_FOUND
  {
    const deps = makeDeps();
    const out = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--stop', 'ubuntu', '-n', '--json'])), deps);
    });
    assert.deepEqual(deps.getTerminateCalls(), []);
    const payload = JSON.parse(out.stdout);
    assert.equal(payload.ok, true);
    assert.equal(payload.dryRun, true);
    assert.equal(payload.distro, 'Ubuntu');
    assert.equal(payload.running, true);

    await assert.rejects(
      () => cmdWsl(createCliContext(parseCliArgs(['wsl', '--stop', 'Ubunut', '-n', '--json'])), deps),
      (err) => err instanceof CliError && err.exitCode === 1 && err.code === 'DISTRO_NOT_FOUND'
    );
  }

  // 6. Explicitly empty or whitespace-only target to --stop MUST fail fast (exit 2) and NEVER widen to shutdownWsl
  for (const emptyArg of ['', '   ']) {
    const deps = makeDeps();
    await assert.rejects(
      () => cmdWsl(createCliContext(parseCliArgs(['wsl', '--stop', emptyArg, '--yes'])), deps),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_ARG'
    );
    assert.equal(deps.getShutdownCalls(), 0, 'empty --stop target must never invoke shutdownWsl');
    assert.deepEqual(deps.getTerminateCalls(), []);
  }

  // 7. Non-Windows dry-run previews for --shutdown and --stop report failed previews (ok: false, exitCode 1)
  {
    const nonWinDeps = makeDeps({ isWin: false });
    const shutOut = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--shutdown', '-n', '--json'])), nonWinDeps);
    });
    assert.equal(shutOut.exitCode, 1);
    const shutPayload = JSON.parse(shutOut.stdout);
    assert.equal(shutPayload.ok, false);
    assert.equal(shutPayload.dryRun, true);
    assert.equal(shutPayload.action, 'shutdown');
    assert.equal(shutPayload.available, false);
    assert.equal(shutPayload.wouldTerminateCount, null);

    const stopOut = await captureConsole(async () => {
      await cmdWsl(createCliContext(parseCliArgs(['wsl', '--stop', 'Ubuntu', '-n', '--json'])), nonWinDeps);
    });
    assert.equal(stopOut.exitCode, 1);
    const stopPayload = JSON.parse(stopOut.stdout);
    assert.equal(stopPayload.ok, false);
    assert.equal(stopPayload.dryRun, true);
    assert.equal(stopPayload.action, 'stop');
    assert.equal(stopPayload.distro, 'Ubuntu');
    assert.equal(stopPayload.available, false);
  }
});

test('#230: cmdClean --purge & --all guards (--dry-run/-n, --no-input/non-TTY exit 2, mock TTY y/n, --yes/-y)', async () => {
  const sampleArtifacts = [
    { path: '/tmp/claude.old.1', sizeBytes: 100, mtimeMs: 1000, isDirectory: false, harnessId: 'claude', type: '.old' },
    { path: '/tmp/claude.old.2', sizeBytes: 200, mtimeMs: 2000, isDirectory: false, harnessId: 'claude', type: '.old' },
  ];

  const makeCleanDeps = (overrides = {}) => {
    let cleanCalls = 0;
    return {
      keepLatestOldBackup: true,
      isInteractive: () => false,
      scanner: { scanLeftoverArtifacts: () => sampleArtifacts },
      updater: {
        planBackupCleanup,
        formatBytes,
        cleanLeftoverArtifacts: (arts, opts) => {
          cleanCalls += 1;
          const plan = planBackupCleanup(arts, opts);
          return {
            removedCount: plan.toRemove.length,
            keptCount: plan.kept.length,
            freedBytes: plan.bytesToFree,
            errors: [],
          };
        },
      },
      getCleanCalls: () => cleanCalls,
      ...overrides,
    };
  };

  // 1. --purge --dry-run and -n preview without deleting
  for (const flag of ['--dry-run', '-n']) {
    const deps = makeCleanDeps();
    const out = await captureConsole(async () => {
      await cmdClean(createCliContext(parseCliArgs(['clean', '--purge', flag])), deps);
    });
    assert.equal(deps.getCleanCalls(), 0);
    assert.match(out.stdout, /Dry-run preview/i);
    assert.match(out.stdout, /Would remove 2 artifact/);
  }

  // 2. --purge and --all without --yes under non-TTY or --no-input throw CliError exitCode 2
  for (const [argv, expectedCode] of [
    [['clean', '--purge'], 'CONFIRMATION_REQUIRED'],
    [['clean', '--purge', '--no-input'], 'INTERACTION_DISABLED'],
    [['clean', '--all', '--no-input'], 'INTERACTION_DISABLED'],
  ]) {
    const deps = makeCleanDeps();
    await assert.rejects(
      () => cmdClean(createCliContext(parseCliArgs(argv)), deps),
      (err) => {
        assert.ok(err instanceof CliError);
        assert.equal(err.exitCode, 2);
        assert.equal(err.code, expectedCode);
        assert.equal(err.hint, 'Pass --yes (-y) to confirm purge, or --dry-run (-n) to preview.');
        return true;
      }
    );
    assert.equal(deps.getCleanCalls(), 0);
  }

  // 3. --purge with mock TTY confirm: 'n' cancels cleanly (exit 0), 'y' deletes
  {
    const deps = makeCleanDeps({ isInteractive: () => true });
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const errChunks = [];
    stderr.on('data', (d) => errChunks.push(d.toString('utf8')));
    const ctx = Object.assign(createCliContext(parseCliArgs(['clean', '--purge'])), { stdin, stderr });
    stdin.end('n\n');
    const out = await captureConsole(async () => {
      await cmdClean(ctx, deps);
    });
    assert.equal(deps.getCleanCalls(), 0);
    assert.match(errChunks.join(''), /Purge 2 backup\/artifact item\(s\) permanently\? \[y\/N\] /);
    assert.match(out.stdout, /Cancelled/i);
    assert.equal(out.exitCode, 0);
  }
  {
    const deps = makeCleanDeps({ isInteractive: () => true });
    const stdin = new PassThrough();
    const stderr = new PassThrough();
    const ctx = Object.assign(createCliContext(parseCliArgs(['clean', '--purge'])), { stdin, stderr });
    stdin.end('y\n');
    const out = await captureConsole(async () => {
      await cmdClean(ctx, deps);
    });
    assert.equal(deps.getCleanCalls(), 1);
    assert.match(out.stdout, /Removed 2 artifact/);
  }

  // 4. --purge --yes and -y proceed without prompting even under --no-input
  for (const yesFlag of ['--yes', '-y']) {
    const deps = makeCleanDeps();
    const out = await captureConsole(async () => {
      await cmdClean(createCliContext(parseCliArgs(['clean', '--purge', '--no-input', yesFlag])), deps);
    });
    assert.equal(deps.getCleanCalls(), 1);
    assert.match(out.stdout, /Removed 2 artifact/);
  }

  // 5. --purge with zero leftover artifacts returns cleanly without prompting or error
  {
    const deps = makeCleanDeps({ scanner: { scanLeftoverArtifacts: () => [] } });
    const out = await captureConsole(async () => {
      await cmdClean(createCliContext(parseCliArgs(['clean', '--purge', '--no-input'])), deps);
    });
    assert.equal(deps.getCleanCalls(), 0);
    assert.match(out.stdout, /No leftover backup artifacts/);
  }

  // 6. TOCTOU revalidation: if a planned target is replaced while prompt is open, skip deleting the replacement
  {
    const sb = createSandbox('hm-230-toctou-');
    try {
      const brokenDir = path.join(sb.root, 'claude.broken-20260101');
      fs.mkdirSync(brokenDir, { recursive: true });
      fs.writeFileSync(path.join(brokenDir, 'old.txt'), 'original', 'utf8');
      const liveArt = [{ path: brokenDir, sizeBytes: 8, mtimeMs: Date.now(), isDirectory: true, harnessId: 'claude', type: '.broken-*' }];
      const deletedPaths = [];
      const toctouDeps = {
        keepLatestOldBackup: true,
        isInteractive: () => true,
        promptConfirm: async () => {
          // Simulate concurrent replacement of target path while user is reading prompt
          fs.rmSync(brokenDir, { recursive: true, force: true });
          fs.writeFileSync(brokenDir, 'replacement-file', 'utf8');
          return true;
        },
        scanner: { scanLeftoverArtifacts: () => liveArt },
        updater: {
          planBackupCleanup,
          formatBytes,
          cleanLeftoverArtifacts: (arts) => {
            for (const a of arts) deletedPaths.push(a.path);
            return { removedCount: arts.length, keptCount: 0, freedBytes: 0, errors: [] };
          },
        },
      };
      const out = await captureConsole(async () => {
        await cmdClean(createCliContext(parseCliArgs(['clean', '--all'])), toctouDeps);
      });
      assert.deepEqual(deletedPaths, [], 'changed target must NOT be passed to cleanLeftoverArtifacts');
      assert.equal(fs.existsSync(brokenDir), true, 'replacement file must remain untouched');
      assert.equal(out.exitCode, 1);
      assert.match(out.stderr, /target changed while awaiting confirmation/i);
    } finally {
      sb.cleanup();
    }
  }
});

test('#230: cmdDedupe honors --no-input (exit 2) and -n dry-run alias', async () => {
  const mockHarness = {
    id: 'claude',
    name: 'Claude Code',
    commands: ['claude'],
    installed: true,
    source: 'native',
    installedVersion: '1.0.0',
    activePath: '/bin/claude',
    sizeBytes: 1024,
    duplicates: [
      {
        path: '/alt/claude',
        source: 'npm',
        version: '0.9.0',
        sizeBytes: 1024,
        removeAction: { label: 'rm /alt/claude' },
      },
    ],
  };
  let removeCalls = 0;
  const deps = {
    scanner: { scanHostHarnesses: async () => ({ harnesses: [mockHarness], artifacts: [] }) },
    updater: {
      formatBytes,
      removeInstallAction: async () => {
        removeCalls += 1;
        return { ok: true };
      },
    },
  };

  // -n behaves identically to --dry-run
  const dryOut = await captureConsole(async () => {
    await cmdDedupe(createCliContext(parseCliArgs(['dedupe', 'claude', '-n'])), deps);
  });
  assert.match(dryOut.stdout, /Dry-run preview/i);
  assert.equal(removeCalls, 0);

  // --no-input fails fast with exitCode 2 and flag hint even if TTY were true
  await assert.rejects(
    () =>
      cmdDedupe(
        createCliContext(parseCliArgs(['dedupe', 'claude', '--no-input'])),
        { ...deps, isInteractive: (ctx) => isInteractiveTerminal({ ...ctx, stdin: { isTTY: true }, stdout: { isTTY: true }, env: {} }) }
      ),
    (err) => {
      assert.ok(err instanceof CliError);
      assert.equal(err.exitCode, 2);
      assert.equal(err.code, 'INTERACTION_DISABLED');
      assert.match(err.hint || '', /--yes \(-y\)/);
      assert.match(err.hint || '', /--dry-run \(-n\)/);
      return true;
    }
  );
  assert.equal(removeCalls, 0);
});

test('#230 subprocess: clean --purge, config reset/purge, backup restore/delete, wsl --shutdown, and bare hm --no-input', () => {
  const sb = createSandbox('hm-230-subproc-');
  try {
    // 1. Seed leftover .old files in isolated HOME/.local/bin
    const localBin = path.join(sb.home, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const old1 = path.join(localBin, 'claude.exe.old.1');
    const old2 = path.join(localBin, 'claude.exe.old.2');
    fs.writeFileSync(old1, 'backup-1', 'utf8');
    fs.writeFileSync(old2, 'backup-2', 'utf8');
    const older = new Date(Date.now() - 120_000);
    fs.utimesSync(old1, older, older);

    // Non-TTY / --no-input clean --purge refuses with exit 2 and leaves files intact
    const purgeRefused = runHm(['clean', '--purge', '--no-input'], sb.env);
    assert.equal(purgeRefused.status, 2, `Expected exit 2, got ${purgeRefused.status}: ${purgeRefused.stderr}`);
    assert.match(purgeRefused.stderr, /--yes \(-y\)/);
    assert.match(purgeRefused.stderr, /--dry-run \(-n\)/);
    assert.equal(fs.existsSync(old1), true);
    assert.equal(fs.existsSync(old2), true);

    // clean --purge -n previews without deleting
    const purgeDry = runHm(['clean', '--purge', '-n'], sb.env);
    assert.equal(purgeDry.status, 0, purgeDry.stderr);
    assert.match(purgeDry.stdout, /Dry-run preview/i);
    assert.equal(fs.existsSync(old1), true);
    assert.equal(fs.existsSync(old2), true);

    // clean --purge -y deletes both
    const purgeYes = runHm(['clean', '--purge', '-y', '--no-input'], sb.env);
    assert.equal(purgeYes.status, 0, purgeYes.stderr);
    assert.equal(fs.existsSync(old1), false);
    assert.equal(fs.existsSync(old2), false);

    // 2. config reset & purge with --no-input fail fast with exit 2 and flag hint
    fs.writeFileSync(path.join(sb.configDir, 'config.json'), JSON.stringify({ theme: 'nord' }), 'utf8');
    const resetRefused = runHm(['config', 'reset', '--no-input'], sb.env);
    assert.equal(resetRefused.status, 2, `Expected exit 2, got ${resetRefused.status}: ${resetRefused.stderr}`);
    assert.match(resetRefused.stderr, /--yes/);

    const resetJsonRefused = runHm(['config', 'reset', '--no-input', '--json'], sb.env);
    assert.equal(resetJsonRefused.status, 2);
    const resetJsonPayload = JSON.parse(resetJsonRefused.stdout);
    assert.equal(resetJsonPayload.ok, false);
    assert.equal(resetJsonPayload.code, 'INTERACTION_DISABLED');

    const purgeCfgRefused = runHm(['config', 'purge', '--no-input'], sb.env);
    assert.equal(purgeCfgRefused.status, 2);
    assert.match(purgeCfgRefused.stderr, /--yes/);

    // config reset --no-input --yes succeeds
    const resetYes = runHm(['config', 'reset', '--no-input', '--yes', '--json'], sb.env);
    assert.equal(resetYes.status, 0, resetYes.stderr);
    assert.equal(JSON.parse(resetYes.stdout).ok, true);

    // 3. backup restore -n & --no-input guards
    const created = runHm(['backup', 'create', '--json'], sb.env);
    assert.equal(created.status, 0, `${created.stderr}\n${created.stdout}`);
    const snapId = JSON.parse(created.stdout).snapshot.id;

    const restoreRefused = runHm(['backup', 'restore', snapId, '--no-input', '--json'], sb.env);
    assert.equal(restoreRefused.status, 2);
    assert.equal(JSON.parse(restoreRefused.stdout).code, 'INTERACTION_DISABLED');

    const restoreDryShort = runHm(['backup', 'restore', snapId, '-n', '--json'], sb.env);
    assert.equal(restoreDryShort.status, 0, restoreDryShort.stderr);
    assert.equal(JSON.parse(restoreDryShort.stdout).dryRun, true);

    const pruneDryShort = runHm(['backup', 'prune', '-n'], sb.env);
    assert.equal(pruneDryShort.status, 2);

    const deleteRefused = runHm(['backup', 'delete', snapId, '--no-input', '--json'], sb.env);
    assert.equal(deleteRefused.status, 2);
    assert.equal(JSON.parse(deleteRefused.stdout).code, 'INTERACTION_DISABLED');

    // 4. wsl --shutdown subprocess checks on Windows (preload clears SystemRoot/WINDIR after Node startup so
    // Node 22 runtime init stays healthy while real System32\wsl.exe is never resolved or invoked)
    if (IS_WIN) {
      const noSysRoot = path.join(sb.root, 'no-sysroot');
      const hideWslHook = path.join(sb.root, 'hide-wsl-hook.mjs');
      fs.writeFileSync(
        hideWslHook,
        `process.env.SystemRoot = ${JSON.stringify(noSysRoot)};\nprocess.env.WINDIR = ${JSON.stringify(noSysRoot)};\n`,
        'utf8'
      );
      const runHmNoWsl = (args) =>
        spawnSync(process.execPath, ['--import', pathToFileURL(hideWslHook).href, BIN_PATH, ...args], {
          cwd: REPO_ROOT,
          env: { ...sb.env, PATH: path.dirname(process.execPath) },
          encoding: 'utf8',
          timeout: 20_000,
          windowsHide: true,
        });

      const wslRefused = runHmNoWsl(['wsl', '--shutdown', '--no-input']);
      assert.equal(wslRefused.status, 2, `Expected exit 2, got ${wslRefused.status}: ${wslRefused.stderr}`);
      assert.match(wslRefused.stderr, /--yes \(-y\)/);
      assert.match(wslRefused.stderr, /--dry-run \(-n\)/);

      const wslJsonRefused = runHmNoWsl(['wsl', '--shutdown', '--json']);
      assert.equal(wslJsonRefused.status, 2);
      const wslJsonErr = JSON.parse(wslJsonRefused.stdout);
      assert.equal(wslJsonErr.ok, false);
      assert.equal(wslJsonErr.code, 'CONFIRMATION_REQUIRED');

      const wslDryJson = runHmNoWsl(['wsl', '--shutdown', '-n', '--json']);
      assert.equal(wslDryJson.status, 1, `${wslDryJson.stderr}\n${wslDryJson.stdout}`);
      const wslDryPayload = JSON.parse(wslDryJson.stdout);
      assert.equal(wslDryPayload.ok, false);
      assert.equal(wslDryPayload.dryRun, true);
      assert.equal(wslDryPayload.action, 'shutdown');
      assert.equal(wslDryPayload.wouldTerminateCount, null);
    }

    // 5. bare `hm --no-input --json` with TTY streams + TERM=xterm-256color bypasses TUI and routes to cmdStatus,
    // and propagates GIT_TERMINAL_PROMPT=0 + GCM_INTERACTIVE=never into child process env.
    if (typeof nodeModule.register === 'function') {
      const ttyHookPath = path.join(sb.root, 'tty-guard-hook.mjs');
      const tuiGuardLoaderPath = path.join(sb.root, 'tui-fail-loader.mjs');
      fs.writeFileSync(
        tuiGuardLoaderPath,
        [
          'export async function load(url, context, nextLoad) {',
          '  if (url.endsWith("/src/tui.js")) {',
          '    throw new Error("TUI MUST NOT LOAD UNDER --no-input");',
          '  }',
          '  if (url.endsWith("/src/cli/status.js")) {',
          '    return {',
          '      format: "module",',
          '      shortCircuit: true,',
          '      source: "export async function cmdStatus(ctx) { console.log(JSON.stringify({ stubbedStatus: true, noInput: Boolean(ctx.noInput), gitPrompt: process.env.GIT_TERMINAL_PROMPT, gcmInteractive: process.env.GCM_INTERACTIVE })); }",',
          '    };',
          '  }',
          '  return nextLoad(url, context);',
          '}',
        ].join('\n'),
        'utf8'
      );
      fs.writeFileSync(
        ttyHookPath,
        [
          'import { register } from "node:module";',
          `register(${JSON.stringify(pathToFileURL(tuiGuardLoaderPath).href)});`,
          'Object.defineProperty(process.stdin, "isTTY", { value: true, configurable: true });',
          'Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });',
          'Object.defineProperty(process.stderr, "isTTY", { value: true, configurable: true });',
        ].join('\n'),
        'utf8'
      );
      const bareRes = spawnSync(
        process.execPath,
        ['--import', pathToFileURL(ttyHookPath).href, BIN_PATH, '--no-input', '--json'],
        {
          cwd: REPO_ROOT,
          env: { ...sb.env, TERM: 'xterm-256color', PATH: path.dirname(process.execPath) },
          encoding: 'utf8',
          timeout: 20_000,
          windowsHide: true,
        }
      );
      assert.equal(bareRes.status, 0, bareRes.stderr);
      const barePayload = JSON.parse(bareRes.stdout);
      assert.deepEqual(barePayload, {
        stubbedStatus: true,
        noInput: true,
        gitPrompt: '0',
        gcmInteractive: 'never',
      });
    }
  } finally {
    sb.cleanup();
  }
});

test('#230: help output, shell completions (pwsh/bash/zsh), and man/hm.1 stay in sync', () => {
  const sb = createSandbox('hm-230-help-');
  try {
    const mainHelp = runHm(['--help'], sb.env);
    assert.equal(mainHelp.status, 0);
    assert.match(mainHelp.stdout, /--no-input/);

    const wslHelp = runHm(['wsl', '--help'], sb.env);
    assert.equal(wslHelp.status, 0);
    assert.match(wslHelp.stdout, /--no-input/);
    assert.match(wslHelp.stdout, /--dry-run/);
    assert.match(wslHelp.stdout, /-n\b/);
    assert.match(wslHelp.stdout, /--yes/);
    assert.match(wslHelp.stdout, /-y\b/);

    const cleanHelp = runHm(['clean', '--help'], sb.env);
    assert.equal(cleanHelp.status, 0);
    assert.match(cleanHelp.stdout, /--no-input/);
    assert.match(cleanHelp.stdout, /--dry-run/);
    assert.match(cleanHelp.stdout, /-n\b/);
    assert.match(cleanHelp.stdout, /--yes/);
    assert.match(cleanHelp.stdout, /-y\b/);
  } finally {
    sb.cleanup();
  }

  const pwsh = generatePwshCompletion();
  const bash = generateBashCompletion();
  const zsh = generateZshCompletion();
  for (const [name, script] of [
    ['pwsh', pwsh],
    ['bash', bash],
    ['zsh', zsh],
  ]) {
    assert.ok(script.includes('--no-input'), `${name} completion must include --no-input`);
    assert.ok(script.includes('-n'), `${name} completion must include -n`);
    assert.ok(script.includes('--yes'), `${name} completion must include --yes`);
    assert.ok(script.includes('-y'), `${name} completion must include -y`);
    assert.ok(script.includes('--dry-run'), `${name} completion must include --dry-run`);
  }
  assert.match(pwsh, /'wsl'\s*=\s*@([^)]*'--yes'[^)]*'-n'|[^)]*'-n'[^)]*'--yes')/);
  assert.match(pwsh, /'clean'\s*=\s*@([^)]*'--yes'[^)]*'-n'|[^)]*'-n'[^)]*'--yes')/);
  assert.match(bash, /wsl\).*--dry-run.*-n.*--yes.*-y/);
  assert.match(bash, /clean\).*--dry-run.*-n.*--yes.*-y/);
  assert.match(zsh, /wsl\)[\s\S]*?'-n\[[\s\S]*?'--yes\[/);
  assert.match(zsh, /clean\)[\s\S]*?'-n\[[\s\S]*?'--yes\[/);

  const manCheck = runGenerateManCli(['--check']);
  assert.equal(manCheck.exitCode, 0, manCheck.stderr);
});
