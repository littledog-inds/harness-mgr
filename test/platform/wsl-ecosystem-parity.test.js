import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { resolveExternalTool } from '../../scripts/external-tool.mjs';
import { parseCliArgs, createCliContext, findCommandSpec, CliError } from '../../src/cli/shared.js';
import { analyzeStartup, dispatchCommand } from '../../src/cli/dispatch.js';
import { resolveUpdateRoute, validateInvocation, isUsageErrorInvocation } from '../../src/cli/safety.js';
import {
  WSL_ISOLATION_ENV_VARS,
  WSL_ISOLATION_UNSET_ARGS,
  WSL_POLICY_PRESERVING_UNSET_ARGS,
  WSL_NATIVE_PATH_PRELUDE,
  WSL_PRE_MUTATION_BACKUP_SCRIPT,
  WSL_READ_CONFIG_SCRIPT,
  WSL_CONFIG_MAX_BYTES,
  WSL_CONFIG_MAX_STDOUT_BYTES,
  WSL_BRIDGE_UNAVAILABLE_SENTINEL,
  WSL_CFG_MISSING_SENTINEL,
  WSL_HOST_PATH_BLOCKED_SENTINEL,
  validateWslDistroName,
  isWindowsHostPath,
  resolveTrustedWslExe,
  assertWindowsHostForWsl,
  parseWslDistroListOutput,
  resolveTargetWslDistro,
  collectWslPathOperands,
  validateWslIsolatedArgs,
  buildIsolatedWslEnv,
  buildWslPackageInstallPrelude,
  buildWslBridgeSpawnArgs,
  getWslBridgeLauncherScript,
  collectForwardedTildeExpandSpec,
  readWslDistroConfig,
  recordWslGuestActivity,
  runWslBridgeCommand,
  runWslPreMutationBackup,
} from '../../src/cli/wsl-bridge.js';
import {
  inferWslInstallOwner,
  resolveWslCatalogTarget,
  resolveWslForceReinstallCommand,
  runWslInstallCommand,
  runWslUpdateCommand,
} from '../../src/cli/wsl-packages.js';
import { cmdInstall, cmdUpdate } from '../../src/cli/packages.js';
import { cmdDoctor, cmdClean } from '../../src/cli/doctor.js';
import { cmdBackup } from '../../src/cli/backup.js';
import { cmdMcp, cmdHooks, cmdRules, cmdSkills } from '../../src/cli/ecosystem.js';
import { scanWslDistro, parseWslProbeOutput, buildWslProbeScript } from '../../src/wsl.js';
import { writeVersionCache } from '../../src/versions.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '../..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
// These host-side Bash fixtures fork many utilities under parallel test load.
// Keep a finite test deadline independent of the live WSL RPC timeout.
const GUEST_FIXTURE_TIMEOUT_MS = 30_000;

// Keep temporary paths out of bash source, including when TMPDIR contains shell syntax.
function withTestMounts(script) {
  return script.replaceAll('"/proc/mounts"', '"$HM_TEST_MOUNTS"').replaceAll('/proc/mounts', '"$HM_TEST_MOUNTS"');
}

/**
 * Execute the static WSL bridge launcher script with positional args from `buildWslBridgeSpawnArgs`,
 * verifying the array carries the exact static launcher constant rather than reading the `-c` body
 * back out of the mixed `spawnArgs` argv array.
 */
function runBridgeLauncher(
  spawnArgs,
  { checkPackageManagers = false, omitSystemPaths = false, ...spawnOpts } = {}
) {
  const scriptIdx = spawnArgs.indexOf('-c') + 1;
  const expectedScript = getWslBridgeLauncherScript(checkPackageManagers);
  assert.equal(spawnArgs[scriptIdx], expectedScript);
  const launcher = omitSystemPaths
    ? expectedScript.replace(':/home/linuxbrew/.linuxbrew/bin:/usr/local/bin:/usr/bin:/bin', '')
    : expectedScript;
  const script = spawnOpts.env?.HM_TEST_MOUNTS ? withTestMounts(launcher) : launcher;
  const scriptTail = spawnArgs.slice(scriptIdx + 2);
  // Keep fixture paths out of the command. Read the whole block before exec so the
  // guest cannot inherit unconsumed launcher lines on stdin.
  // The guest fixture PATH can deliberately exclude every system executable.
  const bash = resolveExternalTool('bash', REPO_ROOT, { env: { PATH: `/bin:/usr/bin:${process.env.PATH || ''}` } }).path;
  assert.ok(bash, 'WSL launcher tests need Bash on the host');
  return spawnSync(bash, ['--noprofile', '--norc', '-s', '--', ...scriptTail], {
    ...spawnOpts,
    input: `{\n${script}\n}\n`,
  });
}

/**
 * Synchronous `execCapture`-shaped bash runner for tests so test mocks never route `'bash'`
 * through shared `captureSubprocess`.
 */
async function runCapturedBash(script, tailArgs = [], opts = {}) {
  const maxStdoutBytes =
    typeof opts.maxStdoutBytes === 'number' && opts.maxStdoutBytes > 0 ? opts.maxStdoutBytes : 1024 * 1024;
  const res = spawnSync('bash', ['--noprofile', '--norc', '-c', script, '_', ...tailArgs], {
    env: opts.env || process.env,
    encoding: 'utf8',
    timeout: opts.timeoutMs || 15000,
    maxBuffer: Math.max(maxStdoutBytes * 2, 1024 * 1024),
  });
  const rawStdout = String(res.stdout || '');
  const truncated = Buffer.byteLength(rawStdout, 'utf8') > maxStdoutBytes;
  return {
    code: Number.isInteger(res.status) ? res.status : -1,
    stdout: truncated ? rawStdout.slice(0, maxStdoutBytes) : rawStdout,
    stderr: String(res.stderr || ''),
    error: res.error ? res.error.message : null,
    aborted: false,
    truncated,
  };
}

function makeSandbox(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-638-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const configDir = path.join(root, 'config');
  const cacheDir = path.join(root, 'cache');
  const backupDir = path.join(root, 'backups');
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(backupDir, { recursive: true });
  return {
    root,
    configDir,
    cacheDir,
    backupDir,
    env: {
      ...process.env,
      HOME: root,
      USERPROFILE: root,
      HM_CONFIG_DIR: configDir,
      HM_CACHE_DIR: cacheDir,
      HM_BACKUP_DIR: backupDir,
      HM_NO_DEPRECATION: '1',
      HM_NO_PATH_CHECK: '1',
      NO_COLOR: '1',
    },
  };
}

function captureConsole(fn) {
  const logs = [];
  const errs = [];
  const origLog = console.log;
  const origErr = console.error;
  console.log = (...a) => logs.push(a.join(' '));
  console.error = (...a) => errs.push(a.join(' '));
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      console.log = origLog;
      console.error = origErr;
    })
    .then((result) => ({ result, logs, errs }));
}

function makeEmptyWslConfig() {
  return async () => ({ ok: true, missing: true, pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: false });
}

function makeFakeWslList(distros = [
  { name: 'Ubuntu', state: 'Running', version: '2', isDefault: true, running: true },
  { name: 'Debian', state: 'Stopped', version: '2', isDefault: false, running: false },
]) {
  return async () => ({
    available: true,
    error: null,
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    distros,
  });
}

// ---------------------------------------------------------------------------
// 1. CLI --wsl [distro] argument parsing & validation
// ---------------------------------------------------------------------------

test('#638 parseCliArgs: --wsl [distro] and --wsl=<distro> parse cleanly across all 9 parity commands', () => {
  // install variations
  let p = parseCliArgs(['install', 'claude', '--wsl']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['claude']);
  assert.equal(p.cliWslDistro, null);
  assert.deepEqual(p.cliWslForwardArgs, ['install', 'claude']);

  p = parseCliArgs(['install', 'claude', '--wsl', 'Ubuntu', '--dry-run']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['claude']);
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['install', 'claude', '--dry-run']);

  p = parseCliArgs(['install', '--wsl', 'Ubuntu', 'claude']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['claude']);
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['install', 'claude']);

  // Sole positional after --wsl on install stays the target <id>, never swallowed as distro
  p = parseCliArgs(['install', '--wsl', 'claude']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['claude']);
  assert.equal(p.cliWslDistro, null);
  assert.deepEqual(p.cliWslForwardArgs, ['install', 'claude']);

  p = parseCliArgs(['install', 'codex', '--wsl=Debian', '--json']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['codex']);
  assert.equal(p.cliWslDistro, 'Debian');
  assert.deepEqual(p.cliWslForwardArgs, ['install', 'codex', '--json']);

  // update variations
  p = parseCliArgs(['update', 'claude', '--wsl', 'Ubuntu']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['claude']);
  assert.equal(p.cliWslDistro, 'Ubuntu');

  p = parseCliArgs(['update', '--wsl', 'claude']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['claude']);
  assert.equal(p.cliWslDistro, null);

  p = parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--check']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, []);
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['update', '--all', '--check']);

  p = parseCliArgs(['update', '--wsl', 'Ubuntu', '--all']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, []);
  assert.equal(p.cliWslDistro, 'Ubuntu');

  // doctor, clean, hooks
  p = parseCliArgs(['doctor', '--wsl', 'Ubuntu', '--fix', 'auth-perms', '--dry-run']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, ['auth-perms']);
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['doctor', '--fix', 'auth-perms', '--dry-run']);

  p = parseCliArgs(['doctor', '--wsl', 'fix', 'auth-perms', '--dry-run']);
  assert.equal(p.cliArgError, null);
  assert.equal(p.cliWslDistro, null);
  assert.deepEqual(p.cliWslForwardArgs, ['doctor', 'fix', 'auth-perms', '--dry-run']);

  p = parseCliArgs(['--wsl', 'Ubuntu', 'doctor', '--json']);
  assert.equal(p.cliArgError, null);
  assert.equal(p.cmd, 'doctor');
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['doctor', '--json']);

  p = parseCliArgs(['clean', '--wsl', 'Ubuntu', '--dry-run']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, []);
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['clean', '--dry-run']);

  p = parseCliArgs(['hooks', '--wsl=Ubuntu', '--json']);
  assert.equal(p.cliArgError, null);
  assert.deepEqual(p.positional, []);
  assert.equal(p.cliWslDistro, 'Ubuntu');
  assert.deepEqual(p.cliWslForwardArgs, ['hooks', '--json']);

  // subaction-bearing commands preserve leading subactions when --wsl precedes them
  for (const [args, expectedPos, expectedDistro, expectedForward] of [
    [['backup', '--wsl', 'list', '--json'], ['list'], null, ['backup', 'list', '--json']],
    [['backup', 'list', '--wsl', 'Ubuntu', '--json'], ['list'], 'Ubuntu', ['backup', 'list', '--json']],
    [['backup', '--wsl', 'Ubuntu', 'create', '--note', 'pre-upgrade'], ['create'], 'Ubuntu', ['backup', 'create', '--note', 'pre-upgrade']],
    [['mcp', '--wsl', 'sync', '--dry-run'], ['sync'], null, ['mcp', 'sync', '--dry-run']],
    [['mcp', 'sync', '--wsl', 'Ubuntu', '--dry-run'], ['sync'], 'Ubuntu', ['mcp', 'sync', '--dry-run']],
    [['rules', '--wsl', 'sync', '--dry-run'], ['sync'], null, ['rules', 'sync', '--dry-run']],
    [['rules', '--budget', '--wsl', 'Ubuntu'], [], 'Ubuntu', ['rules', '--budget']],
    [['skills', '--wsl', 'lint', '--strict'], ['lint'], null, ['skills', 'lint', '--strict']],
    [['skills', 'sync', '--all', '--wsl=Ubuntu'], ['sync'], 'Ubuntu', ['skills', 'sync', '--all']],
  ]) {
    const res = parseCliArgs(args);
    assert.equal(res.cliArgError, null, args.join(' '));
    assert.deepEqual(res.positional, expectedPos, args.join(' '));
    assert.equal(res.cliWslDistro, expectedDistro, args.join(' '));
    assert.deepEqual(res.cliWslForwardArgs, expectedForward, args.join(' '));
  }
});

test('#638 parseCliArgs & safety: boolean --wsl preserved on dotfiles/refresh; update --wsl never hits host self-update', () => {
  const dot = parseCliArgs(['dotfiles', 'status', '--wsl', './my-dots']);
  assert.equal(dot.cliArgError, null);
  assert.deepEqual(dot.positional, ['status', './my-dots']);
  assert.equal(dot.cliWslDistro, null);

  const dotEq = parseCliArgs(['dotfiles', 'status', '--wsl=Ubuntu']);
  assert.match(dotEq.cliArgError || '', /does not take a distro value/);

  const refEq = parseCliArgs(['refresh', '--all', '--wsl=Ubuntu']);
  assert.match(refEq.cliArgError || '', /does not take a distro value/);

  const emptyEq = parseCliArgs(['doctor', '--wsl=']);
  assert.match(emptyEq.cliArgError || '', /non-empty WSL distro name/);

  const conflictDistros = parseCliArgs(['doctor', '--wsl=Ubuntu', '--wsl=Debian']);
  assert.match(conflictDistros.cliArgError || '', /different distro names/);

  // `hm update --wsl` without <id>/--all never routes to Windows host self-update
  const bareWslUpdate = parseCliArgs(['update', '--wsl']);
  assert.equal(resolveUpdateRoute(bareWslUpdate.flags, bareWslUpdate.positional).self, false);
  assert.equal(isUsageErrorInvocation(bareWslUpdate), true);

  const update = parseCliArgs(['update', 'claude', '--wsl', 'Ubuntu', '--format', 'json']);
  assert.equal(update.cliArgError, null);
  assert.equal(update.cliWslDistro, 'Ubuntu');
  assert.equal(update.cliFormat, 'json');
  assert.deepEqual(
    validateInvocation(findCommandSpec('update'), update.flags, update.positional, update.cliScope, update.cliFormat),
    { self: false, positional: ['claude'] }
  );

  // `hm update self --wsl` is rejected cleanly
  const selfWslUpdate = parseCliArgs(['update', 'self', '--wsl']);
  assert.throws(
    () => validateInvocation(findCommandSpec('update'), selfWslUpdate.flags, selfWslUpdate.positional),
    /Unknown or unsupported option "--wsl"/
  );
});

// ---------------------------------------------------------------------------
// 2. Cross-platform host guards, authoritative wsl.exe, and distro resolution
// ---------------------------------------------------------------------------

test('#638 wsl-bridge: validates distro names, platform guards, authoritative wsl.exe, and distro selection', async () => {
  for (const bad of ['', '  ', '-Ubuntu', 'Ubuntu; rm -rf /', 'Ubuntu$(whoami)', 'Ubuntu`id`', '../Ubuntu', 'Ubuntu 24']) {
    assert.throws(
      () => validateWslDistroName(bad),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION',
      `expected rejection for ${JSON.stringify(bad)}`
    );
  }
  assert.equal(validateWslDistroName('Ubuntu-24.04_dev'), 'Ubuntu-24.04_dev');

  // Platform guards: macOS, native Linux, inside WSL, and nested bridge recursion
  assert.throws(
    () => assertWindowsHostForWsl('doctor', { isWin: false, isWsl: false, platformLabel: 'macOS', env: {} }),
    (err) => err instanceof CliError && err.exitCode === 1 && err.code === 'WSL_UNAVAILABLE'
  );
  assert.throws(
    () => assertWindowsHostForWsl('doctor', { isWin: false, isWsl: true, env: { WSL_DISTRO_NAME: 'Ubuntu' } }),
    (err) => err instanceof CliError && err.exitCode === 1 && err.code === 'WSL_UNAVAILABLE' && /Already running inside WSL \(Ubuntu\)/.test(err.message)
  );
  assert.throws(
    () => assertWindowsHostForWsl('doctor', { isWin: true, isWsl: false, env: { HM_WSL_BRIDGED: '1' } }),
    (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'WSL_BRIDGE_NESTED'
  );

  // Authoritative wsl.exe lookup: System32 first, Sysnative fallback, fail-closed when missing
  const fakeFsSys32 = { statSync: (p) => ({ isFile: () => p === 'C:\\Windows\\System32\\wsl.exe' }) };
  assert.equal(
    resolveTrustedWslExe({ fs: /** @type {any} */ (fakeFsSys32), resolveSystemRoot: () => 'C:\\Windows' }),
    'C:\\Windows\\System32\\wsl.exe'
  );
  const fakeFsSysnative = {
    statSync: (p) => {
      if (p === 'C:\\Windows\\Sysnative\\wsl.exe') return { isFile: () => true };
      throw new Error('ENOENT');
    },
  };
  assert.equal(
    resolveTrustedWslExe({ fs: /** @type {any} */ (fakeFsSysnative), resolveSystemRoot: () => 'C:\\Windows' }),
    'C:\\Windows\\Sysnative\\wsl.exe'
  );
  assert.equal(
    resolveTrustedWslExe({ fs: /** @type {any} */ ({ statSync: () => { throw new Error('ENOENT'); } }), resolveSystemRoot: () => 'C:\\Windows' }),
    null
  );

  // Locale-independent running detection via `--list --running --quiet`
  const verboseLocalized = '\uFEFF  NAME            STATE           VERSION\r\n* Ubuntu-24.04    Wird ausgefuehrt  2\r\n  Debian          Angehalten        2\r\n';
  const parsedList = parseWslDistroListOutput(verboseLocalized, 'Ubuntu-24.04\r\n');
  assert.equal(parsedList.length, 2);
  assert.equal(parsedList[0].name, 'Ubuntu-24.04');
  assert.equal(parsedList[0].isDefault, true);
  assert.equal(parsedList[0].running, true);
  assert.equal(parsedList[1].running, false);

  // Default & case-insensitive named distro resolution
  const defRes = await resolveTargetWslDistro(null, { cmdName: 'doctor', isWin: true, env: {}, listDistros: makeFakeWslList() });
  assert.equal(defRes.distro.name, 'Ubuntu');

  const namedRes = await resolveTargetWslDistro('debian', { cmdName: 'doctor', isWin: true, env: {}, listDistros: makeFakeWslList() });
  assert.equal(namedRes.distro.name, 'Debian');

  await assert.rejects(
    () => resolveTargetWslDistro('Arch', { cmdName: 'doctor', isWin: true, env: {}, listDistros: makeFakeWslList() }),
    (err) => err instanceof CliError && err.exitCode === 1 && err.code === 'DISTRO_NOT_FOUND' && /Ubuntu, Debian/.test(err.hint || '')
  );

  await assert.rejects(
    () => resolveTargetWslDistro(null, { cmdName: 'doctor', isWin: true, env: {}, listDistros: makeFakeWslList([]) }),
    (err) => err instanceof CliError && err.exitCode === 1 && err.code === 'WSL_NO_DISTROS'
  );
});

// ---------------------------------------------------------------------------
// 3. WSL-side bridge routing for doctor, backup, clean, mcp, hooks, rules, skills
// ---------------------------------------------------------------------------

test('#638 bridge routing: doctor, backup, clean, mcp, hooks, rules, and skills route to WSL with isolated args and env', async () => {
  const cases = [
    { name: 'doctor', fn: cmdDoctor, argv: ['doctor', '--wsl', 'Ubuntu', '--fix', 'auth-perms', '--dry-run'], expectedFwd: ['doctor', '--fix', 'auth-perms', '--dry-run'] },
    { name: 'backup', fn: cmdBackup, argv: ['backup', 'create', '--note', 'before wsl edit', '--wsl', 'Ubuntu', '--json'], expectedFwd: ['backup', 'create', '--note', 'before wsl edit', '--json'] },
    { name: 'clean', fn: cmdClean, argv: ['clean', '--wsl', 'Debian', '--dry-run', '--json'], expectedFwd: ['clean', '--dry-run', '--json'] },
    { name: 'mcp', fn: cmdMcp, argv: ['mcp', 'sync', '--dry-run', '--wsl', 'Ubuntu'], expectedFwd: ['mcp', 'sync', '--dry-run'] },
    { name: 'hooks', fn: cmdHooks, argv: ['hooks', '--wsl', 'Ubuntu', '--json'], expectedFwd: ['hooks', '--json'] },
    { name: 'rules', fn: cmdRules, argv: ['rules', '--budget', '--wsl', 'Ubuntu', '--json'], expectedFwd: ['rules', '--budget', '--json'] },
    { name: 'skills', fn: cmdSkills, argv: ['skills', 'lint', '--strict', '--wsl', 'Ubuntu'], expectedFwd: ['skills', 'lint', '--strict'] },
  ];

  const prevExitCode = process.exitCode;
  try {
    for (const tc of cases) {
      let captured = null;
      const ctx = createCliContext(parseCliArgs(tc.argv));
      await tc.fn(ctx, {
        isWin: true,
        env: { WSLENV: 'HM_CONFIG_DIR/p:EDITOR:CODEX_HOME/p', PATH: process.env.PATH },
        listDistros: makeFakeWslList(),
        runBridge: async (req) => {
          captured = req;
          return { ok: true, code: 0 };
        },
      });
      assert.ok(captured, `${tc.name} must invoke WSL bridge`);
      assert.equal(captured.cmdName, tc.name);
      assert.equal(captured.wslExe, 'C:\\Windows\\System32\\wsl.exe');
      assert.deepEqual(captured.forwardedArgs, tc.expectedFwd);
      assert.equal(captured.env.WSLENV, 'EDITOR', `${tc.name} must scrub HM_*/CODEX_HOME from WSLENV`);
      assert.equal(captured.env.HM_CONFIG_DIR, undefined, `${tc.name} must strip Windows HM_CONFIG_DIR before WSL launch`);
      assert.equal(captured.env.CODEX_HOME, undefined, `${tc.name} must strip Windows CODEX_HOME before WSL launch`);
      for (let i = 1; i < WSL_POLICY_PRESERVING_UNSET_ARGS.length; i += 2) {
        const envVar = WSL_POLICY_PRESERVING_UNSET_ARGS[i];
        assert.ok(
          captured.spawnArgs.includes(envVar),
          `${tc.name} spawnArgs must unset ${envVar} inside WSL`
        );
      }
      assert.ok(captured.spawnArgs.includes('HM_WSL_BRIDGED=1'));
      assert.equal(process.exitCode, 0);
    }
  } finally {
    process.exitCode = prevExitCode;
  }
});

test('#638 bridge subprocess: real shell-free spawn forwards literal args, propagates exit codes, honors offline, and detects unavailable WSL runtime', async (t) => {
  const sb = makeSandbox(t);
  const fakeWslScript = path.join(sb.root, 'fake-wsl.mjs');
  fs.writeFileSync(
    fakeWslScript,
    [
      'const args = process.argv.slice(2);',
      'if (args.includes("__TRIGGER_UNAVAILABLE__")) {',
      `  process.stderr.write(${JSON.stringify(WSL_BRIDGE_UNAVAILABLE_SENTINEL)} + "\\n");`,
      '  process.exit(127);',
      '}',
      'if (args.includes("__EXIT_2__")) {',
      '  const m2 = args.find((a) => a.startsWith("__HM_WSL_STDOUT_"));',
      '  if (m2) process.stdout.write(m2 + "\\n");',
      '  process.stderr.write("usage problem\\n");',
      '  process.exit(2);',
      '}',
      'const m = args.find((a) => a.startsWith("__HM_WSL_STDOUT_"));',
      'if (m) process.stdout.write(m + "\\n");',
      'process.stdout.write(JSON.stringify({ args, envWslEnv: process.env.WSLENV || null, offline: process.env.HM_OFFLINE || null }) + "\\n");',
    ].join('\n'),
    'utf8'
  );

  // Wrapper spawns `node fake-wsl.mjs ...` via the real `spawn` path (shell: false)
  const spawnFakeWsl = (_exe, args, opts) => {
    return spawnSyncWrapper(process.execPath, [fakeWslScript, ...args], opts);
  };

  // Real async child_process.spawn with shell: false
  const { spawn } = await import('node:child_process');
  function spawnSyncWrapper(cmd, args, opts) {
    return spawn(cmd, args, opts);
  }

  let outText = '';
  let errText = '';
  const fakeOut = { write: (c) => { outText += String(c); return true; } };
  const fakeErr = { write: (c) => { errText += String(c); return true; } };

  const prevExitCode = process.exitCode;
  try {
    // 1. Literal shell metacharacters pass through argv without shell evaluation; offline switches to --noprofile --norc
    const dangerousNote = '$(echo PWNED) `id` "quoted"';
    const ctx = createCliContext(
      parseCliArgs(['backup', 'create', '--note', dangerousNote, '--wsl', 'Ubuntu', '--offline', '--json'])
    );
    const res = await runWslBridgeCommand('backup', ctx, {
      isWin: true,
      env: { PATH: process.env.PATH, WSLENV: 'HM_CONFIG_DIR/p:KEEP_ME' },
      listDistros: makeFakeWslList(),
      spawn: spawnFakeWsl,
      stdout: fakeOut,
      stderr: fakeErr,
    });
    assert.equal(res.ok, true);
    assert.equal(res.code, 0);
    const parsedOut = JSON.parse(outText);
    assert.equal(parsedOut.envWslEnv, 'KEEP_ME');
    assert.equal(parsedOut.offline, '1');
    assert.ok(parsedOut.args.includes('--noprofile'), 'offline mode must pass --noprofile');
    assert.ok(parsedOut.args.includes('--norc'), 'offline mode must pass --norc');
    assert.ok(parsedOut.args.includes('BASH_ENV'), 'offline mode must unset BASH_ENV');
    assert.ok(parsedOut.args.includes(dangerousNote), 'metacharacter arg must arrive literally as one argv token');

    // 2. Non-zero exit code propagation
    errText = '';
    const ctxExit2 = createCliContext(parseCliArgs(['doctor', '--wsl', 'Ubuntu', '__EXIT_2__']));
    const res2 = await runWslBridgeCommand('doctor', ctxExit2, {
      isWin: true,
      env: { PATH: process.env.PATH },
      listDistros: makeFakeWslList(),
      spawn: spawnFakeWsl,
      stdout: fakeOut,
      stderr: fakeErr,
    });
    assert.equal(res2.ok, false);
    assert.equal(res2.code, 2);
    assert.match(errText, /usage problem/);

    // 3. Missing native hm/node in WSL surfaces WSL_HM_UNAVAILABLE without leaking internal sentinel
    errText = '';
    const ctxMissing = createCliContext(parseCliArgs(['doctor', '--wsl', 'Ubuntu', '__TRIGGER_UNAVAILABLE__']));
    await assert.rejects(
      () =>
        runWslBridgeCommand('doctor', ctxMissing, {
          isWin: true,
          env: { PATH: process.env.PATH },
          listDistros: makeFakeWslList(),
          spawn: spawnFakeWsl,
          stdout: fakeOut,
          stderr: fakeErr,
        }),
      (err) => err instanceof CliError && err.exitCode === 1 && err.code === 'WSL_HM_UNAVAILABLE'
    );
    assert.equal(errText.includes(WSL_BRIDGE_UNAVAILABLE_SENTINEL), false);
  } finally {
    process.exitCode = prevExitCode;
  }
});

// ---------------------------------------------------------------------------
// 4. CLI `hm install --wsl [distro]` & `hm update --wsl [distro]` with owning-manager dispatch
// ---------------------------------------------------------------------------

test('#638 hm install --wsl [distro]: fresh install, dry-run, skip already-installed, --force owning-manager reinstall, and non-harness bridge', async () => {
  assert.equal(inferWslInstallOwner('npm install -g @openai/codex@latest'), 'npm');
  assert.equal(inferWslInstallOwner('uv tool install aider-chat'), 'uv');
  assert.equal(inferWslInstallOwner('curl -fsSL https://claude.ai/install.sh | bash'), 'native');
  assert.equal(resolveWslCatalogTarget('claude').kind, 'harness');
  assert.equal(resolveWslCatalogTarget('app-cursor').kind, 'unsupported');
  assert.equal(resolveWslCatalogTarget('mcp-context7').kind, 'bridge');
  assert.equal(resolveWslCatalogTarget('definitely-not-real-xyz').kind, 'unknown');

  const prevExitCode = process.exitCode;
  try {
    // 1. Fresh install into named distro + post-install verification (skipCacheWrite enforced)
    let scanCalls = 0;
    let executedAction = null;
    const { result: installRes } = await captureConsole(() =>
      cmdInstall(createCliContext(parseCliArgs(['install', 'codex', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: { PATH: process.env.PATH, WSLENV: 'HM_CONFIG_DIR/p' },
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async (distroName, opts) => {
          scanCalls++;
          assert.equal(distroName, 'Ubuntu');
          assert.equal(opts.skipCacheWrite, true, 'WSL install scan must never write host wsl-cache.json');
          if (scanCalls === 1) return { distro: 'Ubuntu', scanned: true, harnesses: [], lsps: [] };
          return {
            distro: 'Ubuntu',
            scanned: true,
            harnesses: [{ id: 'codex', name: 'Codex CLI', activePath: '/home/dev/.npm-global/bin/codex', installedVersion: '0.42.0', updateOwner: 'npm' }],
            lsps: [],
          };
        },
        updateWslHarness: async (target, _onLine, opts) => {
          executedAction = { target, opts };
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(installRes.ok, true);
    assert.equal(installRes.distro, 'Ubuntu');
    assert.equal(installRes.owner, 'npm');
    assert.equal(installRes.verified, true);
    assert.equal(executedAction.target.distro, 'Ubuntu');
    assert.equal(executedAction.target.updateLabel, 'npm install -g @openai/codex@latest');
    assert.equal(executedAction.opts.wslExe, 'C:\\Windows\\System32\\wsl.exe');
    assert.equal(executedAction.opts.isolateCwd, true);
    assert.deepEqual(executedAction.opts.envUnsetArgs, WSL_POLICY_PRESERVING_UNSET_ARGS);
    assert.equal(executedAction.opts.env.WSLENV, undefined);

    // 2. Already installed (without --force) skips and reports detected owning manager (pipx)
    const pipxProbe = parseWslProbeOutput(
      '__HM_SECTION:HARNESSES__\naider\t/home/dev/.local/bin/aider\taider 0.80.0\t/home/dev/.local/pipx/venvs/aider-chat/bin/aider\t0\n__HM_SECTION:END__\n',
      'Ubuntu'
    );
    let ranOnSkip = false;
    const { result: skipRes } = await captureConsole(() =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'aider', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: pipxProbe.harnesses, lsps: [] }),
        updateWslHarness: async () => {
          ranOnSkip = true;
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(ranOnSkip, false);
    assert.equal(skipRes.skipped, true);
    assert.equal(skipRes.alreadyInstalled, true);
    assert.equal(skipRes.owner, 'pipx');

    // 3. Reinstall with --force dispatches through detected owning manager (pipx, NOT catalog uv!)
    let forcedCmd = null;
    const { result: forceRes } = await captureConsole(() =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'aider', '--wsl', 'Ubuntu', '--force', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        verifyInstall: false,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: pipxProbe.harnesses, lsps: [] }),
        updateWslHarness: async (target) => {
          forcedCmd = target.updateLabel;
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(forceRes.ok, true);
    assert.equal(forceRes.owner, 'pipx');
    assert.equal(forcedCmd, 'pipx reinstall aider-chat');

    // 4. Dry-run preview does not run installer
    let ranOnDry = false;
    const { result: dryRes } = await captureConsole(() =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'claude', '--wsl', '--dry-run', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: [], lsps: [] }),
        updateWslHarness: async () => {
          ranOnDry = true;
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(ranOnDry, false);
    assert.equal(dryRes.dryRun, true);
    assert.equal(dryRes.distro, 'Ubuntu');
    assert.equal(dryRes.owner, 'native');

    // 5. Desktop apps are rejected inside WSL; non-harness MCP items route via WSL bridge
    await assert.rejects(
      () => runWslInstallCommand(createCliContext(parseCliArgs(['install', 'app-cursor', '--wsl', 'Ubuntu'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
      }),
      (err) => err instanceof CliError && err.code === 'UNSUPPORTED_PLATFORM'
    );

    let bridgedMcp = null;
    await runWslInstallCommand(createCliContext(parseCliArgs(['install', 'mcp-context7', '--wsl', 'Ubuntu', '--dry-run'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      runWslPreMutationBackup: null,
      runBridge: async (req) => {
        bridgedMcp = req;
        return { ok: true, code: 0 };
      },
    });
    assert.equal(bridgedMcp.cmdName, 'install');
    assert.deepEqual(bridgedMcp.forwardedArgs, ['install', 'mcp-context7', '--dry-run']);
  } finally {
    process.exitCode = prevExitCode;
  }
});

test('#638 hm update --wsl [distro]: owning-manager dispatch for single target, --all batch, manual owners, and dry-run/check', async () => {
  const probeRaw = [
    '__HM_SECTION:HARNESSES__',
    'claude\t/home/dev/.nvm/versions/node/v22.0.0/bin/claude\t1.0.0\t/home/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js\t1',
    'aider\t/home/dev/.local/bin/aider\t0.80.0\t/home/dev/.local/pipx/venvs/aider-chat/bin/aider\t0',
    'codex\t/usr/bin/codex\t0.10.0\t/usr/bin/codex\t0',
    '__HM_SECTION:END__',
  ].join('\n');
  const parsedProbe = parseWslProbeOutput(probeRaw, 'Ubuntu');

  const fakeCheckLatest = async (harnesses, opts) => {
    assert.equal(opts.skipCacheWrite, true, 'WSL update version check must never mutate host version-cache.json');
    for (const h of harnesses) {
      if (h.id === 'claude') h.latestVersion = '2.0.0';
      if (h.id === 'aider') h.latestVersion = '0.90.0';
      if (h.id === 'codex') h.latestVersion = '0.50.0';
    }
  };

  const prevExitCode = process.exitCode;
  try {
    // 1. Single target: npm-owned claude updates via pinned npm prefix, NEVER curl|bash
    const dispatched = [];
    const { result: singleRes } = await captureConsole(() =>
      cmdUpdate(createCliContext(parseCliArgs(['update', 'claude', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: fakeCheckLatest,
        updateWslHarness: async (target, _onLine, opts) => {
          dispatched.push({ target, opts });
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(singleRes.ok, true);
    assert.equal(singleRes.owner, 'npm');
    assert.match(singleRes.command, /npm.*install -g --prefix.*@anthropic-ai\/claude-code@latest/);
    assert.doesNotMatch(singleRes.command, /curl/);
    assert.equal(dispatched[0].opts.wslExe, 'C:\\Windows\\System32\\wsl.exe');
    assert.equal(dispatched[0].opts.isolateCwd, true);

    // 2. Single target with manual owner (distro /usr/bin/codex) refuses to run a guessed command
    let ranManual = false;
    const { result: manualRes } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'codex', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: fakeCheckLatest,
        updateWslHarness: async () => {
          ranManual = true;
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(ranManual, false);
    assert.equal(manualRes.ok, false);
    assert.equal(manualRes.manual, true);
    assert.equal(manualRes.owner, 'system');
    assert.equal(process.exitCode, 1);

    // 3. Batch `--all --wsl Ubuntu`: updates npm claude + pipx aider, reports system codex in manualTargets
    const batchDispatched = [];
    const { result: batchRes } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: fakeCheckLatest,
        updateWslHarness: async (target) => {
          batchDispatched.push({ id: target.id, owner: target.updateOwner, cmd: target.updateLabel });
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(batchRes.ok, true);
    assert.equal(batchDispatched.length, 2);
    assert.deepEqual(batchDispatched.map((d) => [d.id, d.owner]), [['claude', 'npm'], ['aider', 'pipx']]);
    assert.equal(batchDispatched[1].cmd, 'pipx upgrade aider-chat');
    assert.equal(batchRes.manualTargets.length, 1);
    assert.equal(batchRes.manualTargets[0].id, 'codex');
    assert.equal(batchRes.manualTargets[0].owner, 'system');

    // 4. `--all --check --wsl Ubuntu --json` previews without executing anything
    let ranOnCheck = false;
    const { result: checkRes } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--check', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: fakeCheckLatest,
        updateWslHarness: async () => {
          ranOnCheck = true;
          return { ok: true, code: 0 };
        },
      })
    );
    assert.equal(ranOnCheck, false);
    assert.equal(checkRes.checkOnly, true);
    assert.equal(checkRes.targets.length, 2);
    assert.equal(checkRes.manualTargets.length, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
});

// ---------------------------------------------------------------------------
// 5. Strict Windows host <-> WSL isolation guarantees (AC 3 & AC 4)
// ---------------------------------------------------------------------------

test('#638 isolation: Windows host path args rejected on --wsl, WSLENV scrubbed, skipCacheWrite leaves zero host files', async (t) => {
  const sb = makeSandbox(t);

  // Windows host paths are rejected across drive, UNC, and /mnt/<drive> forms
  for (const hostPath of ['C:\\Users\\example\\repo', 'D:/work', '\\\\wsl$\\Ubuntu\\home', '//server/share', '/mnt/c/Users/example', '/mnt/d']) {
    assert.equal(isWindowsHostPath(hostPath), true, `should classify ${hostPath} as Windows host path`);
    assert.throws(
      () => validateWslIsolatedArgs('doctor', { cliCwd: hostPath }),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION'
    );
  }
  assert.equal(isWindowsHostPath('/home/dev/project'), false);
  assert.equal(isWindowsHostPath('~/project'), false);
  assert.doesNotThrow(() => validateWslIsolatedArgs('doctor', { cliCwd: '/home/dev/project' }));
  assert.throws(
    () => validateWslIsolatedArgs('backup', { positional: ['export', 'snap1', 'C:\\temp\\export'] }),
    (err) => err instanceof CliError && err.exitCode === 2
  );
  assert.throws(
    () => validateWslIsolatedArgs('backup', { positional: ['import', '/mnt/c/Users/example/export'] }),
    (err) => err instanceof CliError && err.exitCode === 2
  );

  // buildIsolatedWslEnv scrubs all HM_*/XDG_*/CODEX_HOME/CLAUDE_CONFIG_DIR from WSLENV
  const isoEnv = buildIsolatedWslEnv(
    { WSLENV: 'HM_CONFIG_DIR/p:HM_CACHE_DIR/p:HM_BACKUP_DIR/p:XDG_CONFIG_HOME/u:USER_CUSTOM/u:HOST_PATH_LIST/l', PATH: '/usr/bin' },
    { offline: true, noInput: true }
  );
  assert.equal(isoEnv.WSLENV, 'USER_CUSTOM/u');
  assert.equal(isoEnv.HM_OFFLINE, '1');
  assert.equal(isoEnv.GIT_TERMINAL_PROMPT, '0');
  assert.equal(isoEnv.GCM_INTERACTIVE, 'never');

  // buildWslBridgeSpawnArgs embeds unset args + HM_WSL_BRIDGED=1 + literal forwarded args
  const spawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['doctor', '--json'], { offline: false, hostBinPath: 'C:\\hm\\bin\\hm.js' });
  assert.equal(spawnArgs[0], '-d');
  assert.equal(spawnArgs[1], 'Ubuntu');
  assert.ok(spawnArgs.includes('HM_WSL_BRIDGED=1'));
  assert.deepEqual(spawnArgs.slice(-2), ['doctor', '--json']);

  // scanWslDistro with skipCacheWrite: true writes zero files to host wsl-cache.json
  const wslCachePath = path.join(sb.cacheDir, 'wsl-cache.json');
  const scanRes = await scanWslDistro('Ubuntu', {
    cacheFile: wslCachePath,
    skipCacheWrite: true,
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async () => ({
      code: 0,
      stdout: '__HM_SECTION:HARNESSES__\n__HM_SECTION:LSPS__\n__HM_SECTION:OPENCODE_LSP__\n__HM_SECTION:END__\n',
      stderr: '',
      timedOut: false,
      aborted: false,
    }),
  });
  assert.equal(scanRes.scanned, true);
  assert.equal(fs.existsSync(wslCachePath), false, 'skipCacheWrite must not create wsl-cache.json');

  // writeVersionCache with skipCacheWrite: true writes zero files to host version-cache.json
  const verCachePath = path.join(sb.cacheDir, 'version-cache.json');
  assert.equal(writeVersionCache({ claude: { latest: '2.0.0', ts: Date.now() } }, { cachePath: verCachePath, skipCacheWrite: true }), false);
  assert.equal(fs.existsSync(verCachePath), false, 'skipCacheWrite must not create version-cache.json');
});

test('#638 isolation integration: live bin/hm.js --wsl invocations never mutate host config, cache, backup, activity, or error-journal dirs', (t) => {
  const sb = makeSandbox(t);
  // Use an explicit nonexistent distro name so even on a real Windows machine with WSL installed,
  // this test never starts or mutates the user's default WSL distro.
  const testDistro = 'hm-nonexistent-test-distro-638';
  const wslCommands = [
    ['doctor', '--wsl', testDistro, '--json'],
    ['backup', 'list', '--wsl', testDistro, '--json'],
    ['clean', '--wsl', testDistro, '--dry-run', '--json'],
    ['mcp', '--wsl', testDistro, '--json'],
    ['hooks', '--wsl', testDistro, '--json'],
    ['rules', '--wsl', testDistro, '--json'],
    ['skills', '--wsl', testDistro, '--json'],
    ['install', 'claude', '--wsl', testDistro, '--dry-run', '--json'],
    ['update', 'claude', '--wsl', testDistro, '--check', '--json'],
  ];

  // Verify analyzeStartup marks every WSL-targeted invocation read-only on the host
  for (const argv of wslCommands) {
    const startup = analyzeStartup(parseCliArgs(argv));
    assert.equal(startup.isWslTargetedInvocation, true, argv.join(' '));
    assert.equal(startup.shouldSkipConfigLoad, true, argv.join(' '));
  }

  // Run each command via real `bin/hm.js` child process and assert deterministic exit 1 + ZERO host files created.
  for (const argv of wslCommands) {
    const res = spawnSync(process.execPath, [BIN_PATH, ...argv], {
      cwd: REPO_ROOT,
      env: sb.env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(res.status, 1, `${argv.join(' ')} stderr=${res.stderr}`);
    const errPayload = JSON.parse(res.stdout);
    assert.equal(errPayload.ok, false);
    if (process.platform !== 'win32') {
      assert.equal(errPayload.code, 'WSL_UNAVAILABLE');
    } else {
      assert.ok(
        ['DISTRO_NOT_FOUND', 'WSL_UNAVAILABLE', 'WSL_NO_DISTROS'].includes(errPayload.code),
        `unexpected Windows error code: ${errPayload.code}`
      );
    }
    assert.deepEqual(fs.readdirSync(sb.configDir), [], `host configDir must stay untouched after: hm ${argv.join(' ')}`);
    assert.deepEqual(fs.readdirSync(sb.cacheDir), [], `host cacheDir must stay untouched after: hm ${argv.join(' ')}`);
    assert.deepEqual(fs.readdirSync(sb.backupDir), [], `host backupDir must stay untouched after: hm ${argv.join(' ')}`);
  }

  // Reverse isolation: host-side commands without --wsl operate strictly on host sandbox (no WSL errors/routing)
  for (const hostArgv of [
    ['hooks', '--json'],
    ['rules', '--json'],
    ['skills', '--json'],
    ['mcp', '--json'],
    ['backup', 'list', '--json'],
    ['clean', '--dry-run', '--json'],
  ]) {
    const res = spawnSync(process.execPath, [BIN_PATH, ...hostArgv], {
      cwd: REPO_ROOT,
      env: sb.env,
      encoding: 'utf8',
      timeout: 15_000,
    });
    assert.equal(res.status, 0, `host hm ${hostArgv.join(' ')} failed: ${res.stderr}`);
    assert.doesNotMatch(res.stderr, /WSL_UNAVAILABLE|wsl\.exe/i);
  }
});

test('#638 dispatchCommand routes --wsl bridged commands without touching host handlers', async () => {
  const parsed = parseCliArgs(['hooks', '--wsl', 'Ubuntu', '--json']);
  const ctx = createCliContext(parsed);
  // On non-Windows, dispatchCommand enters runWslBridgeCommand directly and fails with WSL_UNAVAILABLE
  // instead of running host cmdHooks (which would succeed with []).
  if (process.platform !== 'win32') {
    await assert.rejects(
      () => dispatchCommand(ctx, parsed.cmd, { dumbTerminal: false, willLaunchTui: false }),
      (err) => err instanceof CliError && err.code === 'WSL_UNAVAILABLE'
    );
  }
});

// ---------------------------------------------------------------------------
// 6. Round-1 adversarial review hardening regressions
// ---------------------------------------------------------------------------

test('#638 R1 P1#1: WSL_NATIVE_PATH_PRELUDE strips /mnt/<drive> interop PATH dirs so Windows npm cannot run inside WSL', async () => {
  const { updateWslHarness } = await import('../../src/updater.js');
  let capturedCmd = null;
  let capturedArgs = null;
  const res = await updateWslHarness(
    { name: 'Codex CLI', distro: 'Ubuntu', updateLabel: 'npm install -g @openai/codex@latest' },
    () => {},
    {
      offline: false,
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      wslPrelude: WSL_NATIVE_PATH_PRELUDE,
      envUnsetArgs: WSL_ISOLATION_UNSET_ARGS,
      runCommand: async (cmd, args) => {
        capturedCmd = cmd;
        capturedArgs = args;
        return { ok: true, code: 0 };
      },
    }
  );
  assert.equal(res.ok, true);
  assert.equal(capturedCmd, 'C:\\Windows\\System32\\wsl.exe');
  const bashScript = capturedArgs[capturedArgs.length - 1];
  assert.match(bashScript, /is_windows_backed_path/);
  assert.match(bashScript, /drvfs\|9p\|v9fs/);
  assert.match(bashScript, /export PATH=/);
});

test('#638 R1 P1#2: normalized /mnt/./c paths are blocked on host and WSL-side sentinel rejects symlinked /mnt/<drive> paths', async (t) => {
  for (const tricky of ['/mnt/./c/exports', '/tmp/../mnt/c/exports', '/mnt/C/Users/dev/out']) {
    assert.equal(isWindowsHostPath(tricky), true, `normalized host path check must reject ${tricky}`);
    assert.throws(
      () => validateWslIsolatedArgs('backup', { positional: ['export', 'snap1', tricky] }),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION'
    );
  }

  // Verify the actual bash launcher rejects a normalized /mnt/./c backup export target passed via checkPaths
  if (process.platform !== 'win32') {
    const sb = makeSandbox(t);
    const spawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['backup', 'EXPORT', 'snap1', '/mnt/./c/does-not-exist/sub'], {
      offline: true,
      hostBinPath: '',
      piped: true,
      checkPaths: ['/mnt/./c/does-not-exist/sub'],
      baseCwd: '',
    });
    const bashRes = runBridgeLauncher(spawnArgs, {
      env: { ...sb.env, HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
    });
    assert.equal(bashRes.status, 2);
    assert.match(bashRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }

  // Verify runWslBridgeCommand translates WSL_HOST_PATH_BLOCKED_SENTINEL + exit 2 into clean CliError without leaking sentinel
  const sb = makeSandbox(t);
  const fakeWsl = path.join(sb.root, 'fake-wsl-block.mjs');
  fs.writeFileSync(
    fakeWsl,
    `process.stderr.write(${JSON.stringify(WSL_HOST_PATH_BLOCKED_SENTINEL)} + "\\n"); process.exit(2);\n`,
    'utf8'
  );
  const { spawn } = await import('node:child_process');
  let errText = '';
  await assert.rejects(
    () =>
      runWslBridgeCommand('backup', createCliContext(parseCliArgs(['backup', 'export', 'snap1', '~/win-link/out', '--wsl', 'Ubuntu'])), {
        isWin: true,
        env: { PATH: process.env.PATH },
        listDistros: makeFakeWslList(),
        spawn: (_exe, args, opts) => spawn(process.execPath, [fakeWsl, ...args], opts),
        stdout: { write: () => true },
        stderr: { write: (c) => { errText += String(c); return true; } },
      }),
    (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION'
  );
  assert.equal(errText.includes(WSL_HOST_PATH_BLOCKED_SENTINEL), false);
});

test('#638 R1 P2#3: interactive TTY runs inherit stdin/stdout/stderr so WSL prompts work; non-interactive runs stay piped', async () => {
  let capturedInteractive = null;
  const ctxInteractive = createCliContext(parseCliArgs(['backup', 'delete', 'snap1', '--wsl', 'Ubuntu']));
  // Simulate full TTY on all 3 streams with no custom output streams
  const origIn = process.stdin.isTTY;
  const origOut = process.stdout.isTTY;
  const origErr = process.stderr.isTTY;
  try {
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    await runWslBridgeCommand('backup', ctxInteractive, {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      runBridge: async (req) => {
        capturedInteractive = req;
        return { ok: true, code: 0 };
      },
    });
    assert.equal(capturedInteractive.inheritInteractiveTty, true);
    assert.ok(capturedInteractive.spawnArgs.includes('HM_WSL_BRIDGE_PIPED=0'));

    // Non-interactive (--json or --no-input) stays piped
    let capturedPiped = null;
    await runWslBridgeCommand('backup', createCliContext(parseCliArgs(['backup', 'list', '--wsl', 'Ubuntu', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      runBridge: async (req) => {
        capturedPiped = req;
        return { ok: true, code: 0 };
      },
    });
    assert.equal(capturedPiped.inheritInteractiveTty, false);
    assert.ok(capturedPiped.spawnArgs.includes('HM_WSL_BRIDGE_PIPED=1'));
  } finally {
    Object.defineProperty(process.stdin, 'isTTY', { value: origIn, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: origOut, configurable: true });
    Object.defineProperty(process.stderr, 'isTTY', { value: origErr, configurable: true });
  }
});

test('#638 R1 P2#4: WSL bridge launcher puts discovered off-PATH native node directory on PATH before execing hm', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX bash launcher test');
  const sb = makeSandbox(t);
  const nvmBin = path.join(sb.root, '.nvm', 'versions', 'node', 'v26.0.0', 'bin');
  fs.mkdirSync(nvmBin, { recursive: true });
  // Fake native node + fake hm whose shebang relies on `/usr/bin/env node`
  fs.writeFileSync(path.join(nvmBin, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\necho "NODE_OK:$*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(nvmBin, 'hm'), '#!/usr/bin/env node\n', { mode: 0o755 });

  // Build a clean PATH dir containing ONLY ls/sort/tail (never node) so `_hm_extra_paths`
  // searches `~/.nvm/versions/node/v26.0.0/bin` BEFORE `/usr/bin`, even on Linux with `/usr/bin/node`.
  const sysBin = path.join(sb.root, 'sys-bin');
  fs.mkdirSync(sysBin, { recursive: true });
  for (const tool of ['ls', 'sort', 'tail']) {
    const src = ['/bin/' + tool, '/usr/bin/' + tool].find((p) => fs.existsSync(p));
    if (src) fs.symlinkSync(src, path.join(sysBin, tool));
  }
  const spawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], { offline: true, hostBinPath: '', piped: true });
  const res = runBridgeLauncher(spawnArgs, {
    env: { HOME: sb.root, PATH: sysBin, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 0, res.stderr || String(res.error || ''));
  assert.match(res.stdout, /NODE_OK:.*hm hooks --json/);

  // A guest fallback must carry the installer guard in its current or pre-move location.
  assert.ok(buildWslBridgeSpawnArgs('Ubuntu', ['hooks']).includes(BIN_PATH));
  const args = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], {
    offline: true, piped: true, hostBinPath: path.join(sb.root, 'missing-host.js'),
  });
  const runGuest = () => runBridgeLauncher(args, {
    env: { HOME: sb.root, PATH: sysBin, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
  });
  assert.equal(runGuest().status, 127);
  const guestSrc = path.resolve(nvmBin, '..', 'src');
  fs.mkdirSync(path.join(guestSrc, 'cli'), { recursive: true });
  const guard = path.join(guestSrc, 'cli', 'wsl-bridge.js');
  fs.writeFileSync(guard, 'enforceBridgedWslInstallGuard');
  assert.match(runGuest().stdout, /NODE_OK:.*hm hooks --json/);
  fs.renameSync(guard, path.join(guestSrc, 'wsl-bridge.js'));
  assert.match(runGuest().stdout, /NODE_OK:.*hm hooks --json/);
});

// ---------------------------------------------------------------------------
// 7. Round-2 adversarial review hardening regressions
// ---------------------------------------------------------------------------

test('#638 R2 P1#1 & P1#2: parsed operands cover backup EXPORT/IMPORT, skills split/lazy-load, and rules lazy-load', () => {
  // Case-insensitive backup EXPORT & IMPORT
  assert.deepEqual(
    collectWslPathOperands('backup', { positional: ['EXPORT', 'snap1', './out-dir'] }).map((p) => p.value),
    ['./out-dir']
  );
  assert.deepEqual(
    collectWslPathOperands('backup', { positional: ['IMPORT', './in-dir'] }).map((p) => p.value),
    ['./in-dir']
  );
  // Skills split / lazy-load & rules lazy-load file operands
  assert.throws(
    () => validateWslIsolatedArgs('skills', { positional: ['split', '/mnt/c/Users/dev/SKILL.md'] }),
    (err) => err instanceof CliError && err.exitCode === 2
  );
  assert.throws(
    () => validateWslIsolatedArgs('skills', { positional: ['LAZY-LOAD', '/mnt/c/Users/dev/SKILL.md'] }),
    (err) => err instanceof CliError && err.exitCode === 2
  );
  assert.throws(
    () => validateWslIsolatedArgs('rules', { positional: ['lazy-load', '/mnt/c/Users/dev/.cursor/rules/ts.mdc'] }),
    (err) => err instanceof CliError && err.exitCode === 2
  );
  assert.deepEqual(
    collectWslPathOperands('rules', { cliCwd: '/home/dev/repo', positional: ['lazy-load', 'sub/rule.mdc'] }).map((p) => p.value),
    ['/home/dev/repo', 'sub/rule.mdc']
  );
});

test('#638 R2 P1#3: custom non-/mnt Windows-backed mount (drvfs/9p) is blocked for both paths and PATH executables', (t) => {
  if (process.platform === 'win32') return t.skip('POSIX bash mount check test');
  const sb = makeSandbox(t);
  const customWinMount = path.join(sb.root, 'custom-c');
  fs.mkdirSync(customWinMount, { recursive: true });
  const fakeMounts = path.join(sb.root, 'fake mounts; $HOME $(false)');
  fs.writeFileSync(fakeMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(customWinMount)} drvfs rw,noatime 0 0\n`);

  // 1. Export destination under custom drvfs mount is rejected even though path does not start with /mnt/
  const exportTarget = path.join(customWinMount, 'new-subdir', 'out');
  const spawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['backup', 'EXPORT', 'snap1', exportTarget], {
    offline: true,
    hostBinPath: '',
    piped: true,
    checkPaths: [exportTarget],
    baseCwd: '',
  });
  const res = runBridgeLauncher(spawnArgs, {
    env: { HM_TEST_MOUNTS: fakeMounts, HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
  });
  assert.equal(res.status, 2);
  assert.match(res.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // 2. WSL_NATIVE_PATH_PRELUDE strips custom drvfs mount from PATH so a Windows binary there cannot run
  const pathCheck = spawnSync('bash', ['--noprofile', '--norc', '-c', `${withTestMounts(WSL_NATIVE_PATH_PRELUDE)}\nprintf '%s' "$PATH"`], {
    env: { HM_TEST_MOUNTS: fakeMounts, HOME: sb.root, PATH: `${customWinMount}:/usr/bin:/bin` },
    encoding: 'utf8',
  });
  assert.equal(pathCheck.status, 0, pathCheck.stderr);
  assert.equal(pathCheck.stdout.split(':').includes(customWinMount), false, 'custom drvfs mount must be stripped from WSL PATH');
});

test('#638 R2 P1#4: bridge preserves HM_OFFLINE=1 and configOffline=true even without explicit --offline flag', async () => {
  let capturedEnvOffline = null;
  await runWslBridgeCommand('doctor', createCliContext(parseCliArgs(['doctor', '--wsl', 'Ubuntu', '--json'])), {
    isWin: true,
    env: { HM_OFFLINE: '1' },
    listDistros: makeFakeWslList(),
    runBridge: async (req) => {
      capturedEnvOffline = req;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(capturedEnvOffline.offline, true);
  assert.ok(capturedEnvOffline.spawnArgs.includes('--noprofile'));
  assert.ok(capturedEnvOffline.spawnArgs.includes('HM_OFFLINE=1'));

  let capturedConfigOffline = null;
  await runWslBridgeCommand('doctor', createCliContext(parseCliArgs(['doctor', '--wsl', 'Ubuntu', '--json'])), {
    isWin: true,
    env: {},
    configOffline: true,
    listDistros: makeFakeWslList(),
    runBridge: async (req) => {
      capturedConfigOffline = req;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(capturedConfigOffline.offline, true);
  assert.ok(capturedConfigOffline.spawnArgs.includes('--noprofile'));
});

test('#638 R2 P2#5-#8: read-only registry passed to scan, latestCheckFailed/unknown single checks fail incomplete, and harness:<id> works', async () => {
  const probeRaw = [
    '__HM_SECTION:HARNESSES__',
    'claude\t/home/dev/.nvm/versions/node/v22.0.0/bin/claude\t1.0.0\t/home/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js\t1',
    '__HM_SECTION:END__',
  ].join('\n');
  const parsedProbe = parseWslProbeOutput(probeRaw, 'Ubuntu');

  const prevExitCode = process.exitCode;
  try {
    // P2#5 + P2#8: qualified `harness:claude` matches claude and passes registry to scanWslDistro
    let seenRegistry = null;
    const { result: qualRes } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'harness:claude', '--wsl', 'Ubuntu', '--check', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async (_d, opts) => {
          seenRegistry = opts.registry;
          return { distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] };
        },
        checkLatestVersions: async (harnesses) => {
          for (const h of harnesses) h.latestVersion = '2.0.0';
        },
      })
    );
    assert.ok(seenRegistry && Array.isArray(seenRegistry.lsps), 'scanWslDistro must receive read-only registry');
    assert.equal(qualRes.ok, true);
    assert.equal(qualRes.id, 'claude');

    // P2#8: unsupported kind like `lsp:pyright` fails clearly with UNSUPPORTED_WSL_UPDATE_KIND
    await assert.rejects(
      () =>
        runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'lsp:pyright', '--wsl', 'Ubuntu', '--check'])), {
          isWin: true,
          env: {},
          listDistros: makeFakeWslList(),
          recordWslActivity: null,
          loadWslDistroConfig: makeEmptyWslConfig(),
          runWslPreMutationBackup: null,
          scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
          checkLatestVersions: async () => {},
        }),
      (err) => err instanceof CliError && err.code === 'UNSUPPORTED_WSL_UPDATE_KIND'
    );

    // P2#6: latestCheckFailed=true with cached matching version is still treated as incomplete/unchecked in --all
    process.exitCode = 0;
    const { result: failedLookupAll } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--check', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: async (harnesses) => {
          for (const h of harnesses) {
            h.latestVersion = '1.0.0'; // stale cached version matches installed
            h.latestCheckFailed = true;
          }
        },
      })
    );
    assert.equal(failedLookupAll.ok, false);
    assert.equal(failedLookupAll.incomplete, true);
    assert.equal(failedLookupAll.uncheckedTargets.length, 1);
    assert.equal(process.exitCode, 1);

    // P2#7: single-target --check with unknown/failed version returns ok: false, incomplete: true, exitCode 1
    process.exitCode = 0;
    const { result: singleUnknown } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'claude', '--wsl', 'Ubuntu', '--check', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: async () => {},
      })
    );
    assert.equal(singleUnknown.ok, false);
    assert.equal(singleUnknown.incomplete, true);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
});

// ---------------------------------------------------------------------------
// 8. Round-3 adversarial review hardening regressions
// ---------------------------------------------------------------------------

test('#638 R3 P1#1 & P1#2: WSLENV scrubs HOME/USERPROFILE, Windows-backed HOME is rejected, and relative PATH entries never hang', (t) => {
  const scrubbed = buildIsolatedWslEnv({ WSLENV: 'HOME/p:USERPROFILE/p:APPDATA/p:LOCALAPPDATA/p:SAFE_VAR' });
  assert.equal(scrubbed.WSLENV, 'SAFE_VAR');

  if (process.platform === 'win32') return t.skip('POSIX bash prelude test');
  const sb = makeSandbox(t);

  // Relative missing PATH entries (`bin`, `relative/missing`) must terminate immediately and be dropped
  const relPathRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `${WSL_NATIVE_PATH_PRELUDE}\nprintf '%s' "$PATH"`],
    {
      env: { HOME: sb.root, PATH: 'bin:relative/missing:/usr/bin:/bin' },
      encoding: 'utf8',
      timeout: 15000,
    }
  );
  assert.equal(relPathRes.status, 0, relPathRes.stderr);
  const dirs = relPathRes.stdout.split(':');
  assert.equal(dirs.includes('bin'), false);
  assert.equal(dirs.includes('relative/missing'), false);

  // Windows-backed HOME (/mnt/c/Users/dev) fails closed when getent cannot supply a Linux home
  const noGetentPrelude = WSL_NATIVE_PATH_PRELUDE.replace('getent passwd "$(id -u)" 2>/dev/null | cut -d: -f6', 'false');
  const badHomeRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', noGetentPrelude],
    {
      env: { HOME: '/mnt/c/Users/example', PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
      timeout: 15000,
    }
  );
  assert.equal(badHomeRes.status, 2);
  assert.match(badHomeRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
});

test('#638 R3 P2#3: failed or aborted post-install verification scan reports failure/abort instead of false success', async () => {
  const prevExitCode = process.exitCode;
  try {
    // 1. Timed-out / failed post-install scan -> ok: false, verificationScanFailed: true, exitCode 1
    let callCount = 0;
    const { result: scanFailRes } = await captureConsole(() =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'codex', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => {
          callCount++;
          if (callCount === 1) return { distro: 'Ubuntu', scanned: true, harnesses: [], lsps: [] };
          return { distro: 'Ubuntu', scanned: false, error: 'WSL scan timed out for Ubuntu', harnesses: [], lsps: [] };
        },
        updateWslHarness: async () => ({ ok: true, code: 0 }),
      })
    );
    assert.equal(scanFailRes.ok, false);
    assert.equal(scanFailRes.verified, false);
    assert.equal(scanFailRes.verificationScanFailed, true);
    assert.match(scanFailRes.error, /timed out/i);
    assert.equal(process.exitCode, 1);

    // 2. Abort during post-install verification propagates abort error
    let abortCallCount = 0;
    const ac = new AbortController();
    const ctx = createCliContext(parseCliArgs(['install', 'codex', '--wsl', 'Ubuntu', '--json']), { signal: ac.signal });
    await assert.rejects(
      () =>
        runWslInstallCommand(ctx, {
          isWin: true,
          env: {},
          listDistros: makeFakeWslList(),
          recordWslActivity: null,
          loadWslDistroConfig: makeEmptyWslConfig(),
          runWslPreMutationBackup: null,
          scanWslDistro: async () => {
            abortCallCount++;
            if (abortCallCount === 1) return { distro: 'Ubuntu', scanned: true, harnesses: [], lsps: [] };
            ac.abort();
            return { distro: 'Ubuntu', scanned: false, aborted: true, error: 'aborted', harnesses: [], lsps: [] };
          },
          updateWslHarness: async () => ({ ok: true, code: 0 }),
        }),
      (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR' || /aborted/i.test(String(err?.message || ''))
    );
  } finally {
    process.exitCode = prevExitCode;
  }
});

// ---------------------------------------------------------------------------
// 9. Round-4 adversarial review hardening regressions
// ---------------------------------------------------------------------------

test('#638 R4 P1#1-#3 & P1#5: --exec direct execution, pkg-manager prefix & post-profile state guards, and handler-exact path bases', (t) => {
  // P1#1: `--exec` used before `env` (never `--` which allows default-shell parsing)
  const args = buildWslBridgeSpawnArgs('Ubuntu', ['backup', 'create', '--note', 'a;b$(c)'], { offline: false, hostBinPath: '' });
  assert.equal(args[0], '-d');
  assert.equal(args[1], 'Ubuntu');
  assert.equal(args[2], '--cd');
  assert.equal(args[3], '/');
  assert.equal(args[4], '--exec');
  assert.equal(args[5], 'env');

  // P1#2: package-manager prefix env vars scrubbed from WSLENV & unset inside WSL
  const envScrubbed = buildIsolatedWslEnv({
    WSLENV: 'NPM_CONFIG_PREFIX/p:UV_TOOL_DIR/p:PIPX_HOME/p:PNPM_HOME/p:KEEP_ME',
  });
  assert.equal(envScrubbed.WSLENV, 'KEEP_ME');
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('NPM_CONFIG_PREFIX'));
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('UV_TOOL_DIR'));
  assert.match(buildWslPackageInstallPrelude('npm install -g @openai/codex@latest'), /for _hm_npm_key in cache prefix/);

  // P1#5: `--save` uses `H:` ($HOME), while `rules lazy-load` target uses `C:` (--cwd)
  const docTagged = validateWslIsolatedArgs('doctor', { cliCwd: '/home/dev/repo', cliSavePath: 'out/report.md' });
  assert.ok(docTagged.includes('H:out/report.md'));
  assert.ok(docTagged.includes('H:/home/dev/repo'));
  const ruleTagged = validateWslIsolatedArgs('rules', { cliCwd: '/home/dev/repo', positional: ['lazy-load', 'sub/ts.mdc'] });
  assert.ok(ruleTagged.includes('C:sub/ts.mdc'));

  if (process.platform === 'win32') return t.skip('POSIX bash checks');
  const sb = makeSandbox(t);

  // P1#3: profile-set HM_BACKUP_DIR pointing onto /mnt/c is rejected AFTER shell startup
  const profileBackupRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export HM_BACKUP_DIR=/mnt/c/Users/dev/backups\n${WSL_NATIVE_PATH_PRELUDE}`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(profileBackupRes.status, 2);
  assert.match(profileBackupRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#2: npm prefix pointing to /mnt/c (e.g. via ~/.npmrc) is rejected before npm install runs
  const fakeNpmDir = path.join(sb.root, 'fake-npm');
  fs.mkdirSync(fakeNpmDir, { recursive: true });
  fs.writeFileSync(path.join(fakeNpmDir, 'npm'), '#!/bin/sh\necho "/mnt/c/Users/dev/npm-global"\n', { mode: 0o755 });
  const npmPrefixRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest')],
    { env: { HOME: sb.root, PATH: `${fakeNpmDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(npmPrefixRes.status, 2);
  assert.match(npmPrefixRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
});

test('#638 R4 P1#4 & P1#7: buildWslProbeScript checks mount before running binaries; launcher puts verified native node first on PATH', (t) => {
  const probeScript = buildWslProbeScript({ offline: true });
  assert.match(probeScript, /is_windows_backed_path/);

  if (process.platform === 'win32') return t.skip('POSIX bash checks');
  const sb = makeSandbox(t);

  // P1#7: earlier PATH dir has a node binary on a drvfs mount; later dir has native Linux node + hm (`#!/usr/bin/env node`)
  const winMountDir = path.join(sb.root, 'win-node');
  const linuxBinDir = path.join(sb.root, 'linux-bin');
  fs.mkdirSync(winMountDir, { recursive: true });
  fs.mkdirSync(linuxBinDir, { recursive: true });
  fs.writeFileSync(path.join(winMountDir, 'node'), '#!/bin/sh\necho "BAD_WINDOWS_NODE"\nexit 99\n', { mode: 0o755 });
  fs.writeFileSync(path.join(linuxBinDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\necho "GOOD_LINUX_NODE:$*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(linuxBinDir, 'hm'), '#!/usr/bin/env node\n', { mode: 0o755 });
  // Put a wrapper dir containing a symlink to winMountDir/node earlier on PATH (dir itself is ext4, target is drvfs)
  const earlyDir = path.join(sb.root, 'early-bin');
  fs.mkdirSync(earlyDir, { recursive: true });
  fs.symlinkSync(path.join(winMountDir, 'node'), path.join(earlyDir, 'node'));
  const fakeMounts = path.join(sb.root, 'fake-proc-mounts');
  fs.writeFileSync(fakeMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(winMountDir)} drvfs rw,noatime 0 0\n`);

  const spawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], { offline: true, hostBinPath: '', piped: true });
  const res = runBridgeLauncher(spawnArgs, {
    env: { HM_TEST_MOUNTS: fakeMounts, HOME: sb.root, PATH: `${earlyDir}:${linuxBinDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(res.status, 0, res.stderr);
  assert.match(res.stdout, /GOOD_LINUX_NODE:/);
  assert.doesNotMatch(res.stdout, /BAD_WINDOWS_NODE/);
});

test('#638 R4 P1#6: hm update --all --wsl respects target distro pinnedVersions and ignoredHarnesses', async () => {
  const probeRaw = [
    '__HM_SECTION:HARNESSES__',
    'claude\t/home/dev/.nvm/versions/node/v22.0.0/bin/claude\t1.0.0\t/home/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js\t1',
    'aider\t/home/dev/.local/bin/aider\t0.80.0\t/home/dev/.local/pipx/venvs/aider-chat/bin/aider\t0',
    'gemini\t/home/dev/.nvm/versions/node/v22.0.0/bin/gemini\t0.1.0\t/home/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@google/gemini-cli/dist/index.js\t1',
    '__HM_SECTION:END__',
  ].join('\n');
  const parsedProbe = parseWslProbeOutput(probeRaw, 'Ubuntu');

  // Verify readWslDistroConfig parses framed distro config.json with `--exec`
  let cfgArgs = null;
  let cfgOpts = null;
  const parsedCfg = await readWslDistroConfig('Ubuntu', {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, args, opts) => {
      cfgArgs = args;
      cfgOpts = opts;
      const nonce = args[args.length - 1];
      return {
        code: 0,
        stdout: `Welcome banner\n__HM_WSL_CFG_BEGIN_${nonce}__\n${JSON.stringify({ pinnedVersions: { claude: '1.0.0' }, ignoredHarnesses: ['gemini'] })}\n__HM_WSL_CFG_END_${nonce}__\n`,
        stderr: '',
        timedOut: false,
        aborted: false,
        truncated: false,
      };
    },
  });
  assert.equal(cfgArgs[2], '--cd');
  assert.equal(cfgArgs[3], '/');
  assert.equal(cfgArgs[4], '--exec');
  assert.ok(cfgOpts.maxStdoutBytes >= WSL_CONFIG_MAX_BYTES);
  assert.equal(parsedCfg.pinnedVersions.claude, '1.0.0');
  assert.equal(parsedCfg.ignoredHarnesses.has('gemini'), true);

  // Batch update skips pinned claude and ignored gemini, updating ONLY aider
  const updatedIds = [];
  const { result: batchRes } = await captureConsole(() =>
    runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      runWslPreMutationBackup: null,
      scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
      checkLatestVersions: async (harnesses) => {
        for (const h of harnesses) h.latestVersion = '9.9.9';
      },
      loadWslDistroConfig: async () => parsedCfg,
      updateWslHarness: async (target) => {
        updatedIds.push(target.id);
        return { ok: true, code: 0 };
      },
    })
  );
  assert.equal(batchRes.ok, true);
  assert.deepEqual(updatedIds, ['aider']);
  assert.equal(batchRes.skippedPinned.length, 1);
  assert.equal(batchRes.skippedPinned[0].id, 'claude');
  assert.equal(batchRes.skippedIgnored.length, 1);
  assert.equal(batchRes.skippedIgnored[0].id, 'gemini');
});

// ---------------------------------------------------------------------------
// 10. Round-5 adversarial review hardening regressions
// ---------------------------------------------------------------------------

test('#638 R5 P1#1-#5 & P2#6-#8: harness-mgr state dirs, fail-closed distro policy/offlineMode, npm cache, lexical path normalization, sync --source base, and rg alias bridge', async (t) => {
  // P1#1: state dirs use `harness-mgr` + legacy `harness-manager` (not `hm`)
  assert.match(WSL_NATIVE_PATH_PRELUDE, /\/harness-mgr/);
  assert.match(WSL_NATIVE_PATH_PRELUDE, /\/harness-manager/);

  // P1#4: npm cache checked alongside prefix, and NPM_CONFIG_CACHE scrubbed/unset
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('NPM_CONFIG_CACHE'));
  assert.match(buildWslPackageInstallPrelude('npm install -g @openai/codex@latest'), /for _hm_npm_key in cache prefix/);

  // P2#6: rules sync & mcp sync tag `--source` with `C:` (project base) without duplicate `H:` from cliSourceDir
  const rulesSyncPaths = validateWslIsolatedArgs('rules', createCliContext(parseCliArgs(['rules', 'sync', '--cwd', '/home/dev/repo', '--source', 'AGENTS.md', '--wsl'])));
  assert.ok(rulesSyncPaths.includes('C:AGENTS.md'));
  assert.equal(rulesSyncPaths.includes('H:AGENTS.md'), false);

  // P2#7: `rg` alias (util-ripgrep) resolves to WSL bridge instead of NOT_FOUND
  assert.equal(resolveWslCatalogTarget('rg').kind, 'bridge');
  let bridgedUnknown = null;
  await runWslInstallCommand(createCliContext(parseCliArgs(['install', 'rg', '--wsl', 'Ubuntu', '--dry-run'])), {
    isWin: true,
    env: {},
    listDistros: makeFakeWslList(),
    recordWslActivity: null,
    loadWslDistroConfig: makeEmptyWslConfig(),
    runWslPreMutationBackup: null,
    runBridge: async (req) => {
      bridgedUnknown = req;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(bridgedUnknown.cmdName, 'install');
  assert.deepEqual(bridgedUnknown.forwardedArgs, ['install', 'rg', '--dry-run']);

  // P2#8: buildWslProbeScript pre-filters PATH dirs once via filter_native_dirs
  assert.match(buildWslProbeScript({ offline: true }), /filter_native_dirs\(\)/);

  // P1#2: unreadable / malformed distro config.json fails closed instead of silently dropping pins
  const badCfg = await readWslDistroConfig('Ubuntu', {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async () => ({ code: 0, stdout: '{ truncated json', stderr: '', timedOut: false, aborted: false }),
  });
  assert.equal(badCfg.ok, false);
  await assert.rejects(
    () =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--check'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        runWslPreMutationBackup: null,
        loadWslDistroConfig: async () => badCfg,
        scanWslDistro: async () => { assert.fail('must not scan when distro config is unreadable'); },
      }),
    (err) => err instanceof CliError && err.code === 'WSL_CONFIG_UNREADABLE'
  );

  // P1#3: distro offlineMode=true refuses install & update BEFORE probing or network calls
  await assert.rejects(
    () =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'claude', '--wsl', 'Ubuntu'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        runWslPreMutationBackup: null,
        loadWslDistroConfig: async () => ({ ok: true, pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: true }),
        scanWslDistro: async () => { assert.fail('must not scan when distro is offline'); },
      }),
    (err) => err instanceof CliError && err.code === 'OFFLINE_MODE'
  );
  await assert.rejects(
    () =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--check'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        runWslPreMutationBackup: null,
        loadWslDistroConfig: async () => ({ ok: true, pinnedVersions: {}, ignoredHarnesses: new Set(), offlineMode: true }),
        scanWslDistro: async () => { assert.fail('must not scan when distro is offline'); },
      }),
    (err) => err instanceof CliError && err.code === 'OFFLINE_MODE'
  );

  // P1#5: lexical `..` normalization runs BEFORE symlink lookup (matching Node path.resolve)
  if (process.platform !== 'win32') {
    const sb = makeSandbox(t);
    // Physical `a/link/../win-link` would land on Linux `x/y/win-link`, whereas lexical `a/win-link` resolves to `/mnt/c/out`!
    const deepLinuxTarget = path.join(sb.root, 'x', 'y', 'z');
    fs.mkdirSync(deepLinuxTarget, { recursive: true });
    const deepDir = path.join(sb.root, 'a');
    fs.mkdirSync(deepDir, { recursive: true });
    fs.symlinkSync(deepLinuxTarget, path.join(deepDir, 'link'));
    fs.symlinkSync('/mnt/c/out', path.join(deepDir, 'win-link'));
    const spawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['backup', 'export', 'snap1', 'a/link/../win-link'], {
      offline: true,
      hostBinPath: '',
      piped: true,
      checkPaths: ['H:a/link/../win-link'],
      baseCwd: '',
    });
    const res = runBridgeLauncher(spawnArgs, {
      env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(res.status, 2);
    assert.match(res.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }
});

test('#638 R1 P2#5: hm update --all --wsl reports unknown/unchecked versions separately and never claims all up to date', async () => {
  const probeRaw = [
    '__HM_SECTION:HARNESSES__',
    'claude\t/home/dev/.local/bin/claude\t1.0.0\t/home/dev/.local/bin/claude\t0',
    '__HM_SECTION:END__',
  ].join('\n');
  const parsedProbe = parseWslProbeOutput(probeRaw, 'Ubuntu');

  const prevExitCode = process.exitCode;
  try {
    // Upstream check leaves latestVersion null -> getWslHarnessStatus returns 'unknown'
    const { result: execRes, logs, errs } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: async () => {},
        updateWslHarness: async () => {
          assert.fail('must not run update for unchecked harness');
        },
      })
    );
    assert.equal(execRes.ok, false);
    assert.equal(execRes.incomplete, true);
    assert.equal(execRes.uncheckedTargets.length, 1);
    assert.equal(execRes.uncheckedTargets[0].id, 'claude');
    assert.equal(process.exitCode, 1);
    assert.doesNotMatch(logs.join('\n'), /already up to date/i);
    assert.match(errs.join('\n'), /could not verify updates/i);

    // JSON preview also surfaces incomplete + uncheckedTargets
    process.exitCode = 0;
    const { result: previewRes } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--check', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] }),
        checkLatestVersions: async () => {},
      })
    );
    assert.equal(previewRes.ok, false);
    assert.equal(previewRes.incomplete, true);
    assert.equal(previewRes.uncheckedTargets.length, 1);
    assert.equal(process.exitCode, 1);
  } finally {
    process.exitCode = prevExitCode;
  }
});

// ---------------------------------------------------------------------------
// 11. Round-6 adversarial review hardening regressions
// ---------------------------------------------------------------------------

test('#638 R6 P1#1-#5: pinned owning npm prefix/cache fail-closed, implicit harness config symlinks, opencode probe mount guard, newline/NUL rejection, and inaccessible HOME fail-closed', (t) => {
  // P1#3: buildWslProbeScript checks ! is_windows_backed_path for opencode.json / opencode.jsonc
  const probeScript = buildWslProbeScript({ offline: true });
  assert.match(probeScript, /! is_windows_backed_path "\$oc_dir\/\$oc_name"/);

  // P1#4: embedded CR, LF, and NUL in path operands are rejected on host validation
  for (const bad of ['/home/dev/a\nb', '/home/dev/a\rb', '/home/dev/a\0b']) {
    assert.throws(
      () => validateWslIsolatedArgs('doctor', { cliCwd: bad }),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION'
    );
  }

  // P1#1: owning npm command with quoted prefix containing spaces triggers pinned npm prelude
  const quotedUpdate = `PATH='/home/dev/my node/bin':"$PATH" '/home/dev/my node/bin/node' '/home/dev/my node/bin/npm' install -g --prefix '/home/dev/my node' @openai/codex@latest`;
  const quotedPrelude = buildWslPackageInstallPrelude(quotedUpdate, { owner: 'npm' });
  assert.match(quotedPrelude, /_hm_npm_bin='\/home\/dev\/my node\/bin'/);
  assert.match(quotedPrelude, /"\$_hm_npm_bin\/node" "\$_hm_npm_bin\/npm" config get "\$_hm_npm_key"/);

  if (process.platform === 'win32') return t.skip('POSIX bash checks');
  const sb = makeSandbox(t);

  // P1#1a: pinned owning npm checks THAT npm's cache (even when another npm is on PATH) and rejects Windows cache
  const pinnedRoot = path.join(sb.root, 'my node');
  const pinnedBin = path.join(pinnedRoot, 'bin');
  fs.mkdirSync(pinnedBin, { recursive: true });
  fs.writeFileSync(path.join(pinnedBin, 'node'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(pinnedBin, 'npm'),
    '#!/bin/sh\nif [ "$3" = "cache" ]; then echo "/mnt/c/Users/dev/npm-cache"; else echo "/tmp/ok-prefix"; fi\n',
    { mode: 0o755 }
  );
  const pinnedCmd = `PATH='${pinnedBin}':"$PATH" '${pinnedBin}/node' '${pinnedBin}/npm' install -g --prefix '${pinnedRoot}' @openai/codex@latest`;
  const pinnedCacheRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude(pinnedCmd, { owner: 'npm' })],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(pinnedCacheRes.status, 2);
  assert.match(pinnedCacheRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#1b: unreadable npm config (non-zero exit) fails closed instead of silently proceeding
  const brokenNpmDir = path.join(sb.root, 'broken-npm');
  fs.mkdirSync(brokenNpmDir, { recursive: true });
  fs.writeFileSync(path.join(brokenNpmDir, 'npm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const brokenNpmRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest')],
    { env: { HOME: sb.root, PATH: `${brokenNpmDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(brokenNpmRes.status, 2);
  assert.match(brokenNpmRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#2: implicit default harness config symlink ($HOME/.codex -> /mnt/c/...) fails closed in WSL_NATIVE_PATH_PRELUDE
  const symHome = path.join(sb.root, 'sym-home');
  fs.mkdirSync(symHome, { recursive: true });
  fs.symlinkSync('/mnt/c/Users/example/.codex', path.join(symHome, '.codex'));
  const symRes = spawnSync('bash', ['--noprofile', '--norc', '-c', WSL_NATIVE_PATH_PRELUDE], {
    env: { HOME: symHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(symRes.status, 2);
  assert.match(symRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#4: resolve_wsl_path rejects embedded newline directly inside bash
  const nlRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `${WSL_NATIVE_PATH_PRELUDE}\nresolve_wsl_path $'/home/dev/a\\nb' "$HOME"`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.notEqual(nlRes.status, 0);

  // P1#5: inaccessible/missing HOME fails closed (never falls back to `cd /`)
  const missingHome = path.join(sb.root, 'does-not-exist-home');
  const noHomeRes = spawnSync('bash', ['--noprofile', '--norc', '-c', `${WSL_NATIVE_PATH_PRELUDE}\npwd`], {
    env: { HOME: missingHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(noHomeRes.status, 2);
  assert.match(noHomeRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  assert.equal(noHomeRes.stdout.trim(), '');
});

test('#638 R7 P1#1 & P2#4: uv cache dir mount guard and OPENCODE_CONFIG / UV_CACHE_DIR env isolation', (t) => {
  // Verify UV_CACHE_DIR, OPENCODE_CONFIG, and HERMES_HOME are scrubbed from WSLENV and unset via env -u
  const scrubbed = buildIsolatedWslEnv({
    WSLENV: 'OPENCODE_CONFIG/p:UV_CACHE_DIR/p:HERMES_HOME/p:CUSTOM_KEEP/u',
  });
  assert.equal(scrubbed.WSLENV, 'CUSTOM_KEEP/u');
  assert.ok(WSL_ISOLATION_ENV_VARS.includes('UV_CACHE_DIR'));
  assert.ok(WSL_ISOLATION_ENV_VARS.includes('OPENCODE_CONFIG'));
  assert.ok(WSL_ISOLATION_ENV_VARS.includes('HERMES_HOME'));
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('UV_CACHE_DIR'));
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('OPENCODE_CONFIG'));

  if (process.platform === 'win32') return;
  const sb = makeSandbox(t);
  // 1. uv cache dir pointing to /mnt/c/... is rejected before uv tool install runs
    const badUvDir = path.join(sb.root, 'uv-bad');
    fs.mkdirSync(badUvDir, { recursive: true });
    fs.writeFileSync(
      path.join(badUvDir, 'uv'),
      '#!/bin/sh\nif [ "$1" = "cache" ] && [ "$2" = "dir" ]; then echo "/mnt/c/Users/dev/uv-cache"; exit 0; fi\nexit 0\n',
      { mode: 0o755 }
    );
    const uvWinCacheRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('uv tool install aider-chat', { owner: 'uv' })],
      { env: { HOME: sb.root, PATH: `${badUvDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(uvWinCacheRes.status, 2);
    assert.match(uvWinCacheRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // 2. failing `uv cache dir` fails closed instead of allowing install
    const failUvDir = path.join(sb.root, 'uv-fail');
    fs.mkdirSync(failUvDir, { recursive: true });
    fs.writeFileSync(path.join(failUvDir, 'uv'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
    const uvFailRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('uv tool upgrade aider-chat', { owner: 'uv' })],
      { env: { HOME: sb.root, PATH: `${failUvDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(uvFailRes.status, 2);
    assert.match(uvFailRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // 3. Linux-native uv cache & tool dirs succeed
    const okUvDir = path.join(sb.root, 'uv-ok');
    fs.mkdirSync(okUvDir, { recursive: true });
    fs.writeFileSync(
      path.join(okUvDir, 'uv'),
      `#!/bin/sh\nif [ "$1" = "cache" ] && [ "$2" = "dir" ]; then echo "${sb.root}/.cache/uv"; exit 0; fi\nif [ "$1" = "tool" ] && [ "$2" = "dir" ]; then echo "${sb.root}/.local/share/uv/tools"; exit 0; fi\nexit 0\n`,
      { mode: 0o755 }
    );
    const uvOkRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `${buildWslPackageInstallPrelude('uv tool install aider-chat', { owner: 'uv' })}\necho OK`],
      { env: { HOME: sb.root, PATH: `${okUvDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(uvOkRes.status, 0);
    assert.equal(uvOkRes.stdout.trim(), 'OK');

    // 4. Post-profile OPENCODE_CONFIG pointing to Windows mount is rejected
    const ocRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `export OPENCODE_CONFIG=/mnt/c/Users/dev/opencode.json\n${WSL_NATIVE_PATH_PRELUDE}`],
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(ocRes.status, 2);
    assert.match(ocRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
});

test('#638 R7 P1#2, P2#5, P2#6: inaccessible config dir fails closed, 100 KiB config & login banner parse cleanly', async (t) => {
  // Truncation check: readWslDistroConfig sets maxStdoutBytes >= 262_144 and reports truncation explicitly
  let seenMaxStdout = null;
  const truncRes = await readWslDistroConfig('Ubuntu', {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, _args, opts) => {
      seenMaxStdout = opts.maxStdoutBytes;
      return { code: 0, stdout: '{"partial":', stderr: '', timedOut: false, aborted: false, truncated: true };
    },
  });
  assert.equal(seenMaxStdout, WSL_CONFIG_MAX_STDOUT_BYTES);
  assert.equal(truncRes.ok, false);
  assert.equal(truncRes.truncated, true);
  assert.match(String(truncRes.error), /truncated/i);

  if (process.platform === 'win32') return;
  const sb = makeSandbox(t);
  const lockedDirs = [];
  try {
    // Helper that executes the real WSL_READ_CONFIG_SCRIPT inside bash with an optional login-profile banner
    const runRealConfigRead = (fakeHome, bannerPrefix = '') =>
      readWslDistroConfig('Ubuntu', {
        wslExe: 'C:\\Windows\\System32\\wsl.exe',
        execCapture: (_exe, args, opts) => {
          const scriptIdx = args.indexOf('-c') + 1;
          assert.equal(args[scriptIdx], WSL_READ_CONFIG_SCRIPT);
          const nonce = args[args.length - 1];
          const script = `${bannerPrefix}${WSL_READ_CONFIG_SCRIPT}`;
          return runCapturedBash(script, [nonce], {
            ...opts,
            timeoutMs: GUEST_FIXTURE_TIMEOUT_MS,
            env: { HOME: fakeHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
          });
        },
      });

    // 1. Confirmed absent config directory WITH noisy login-profile banner -> ok: true, missing: true
    const cleanHome = path.join(sb.root, 'clean-home');
    fs.mkdirSync(path.join(cleanHome, '.config'), { recursive: true });
    const missingWithBanner = await runRealConfigRead(cleanHome, 'echo "Welcome to Ubuntu!"\necho "{not json}"\n');
    assert.equal(missingWithBanner.ok, true);
    assert.equal(missingWithBanner.missing, true);

    // 2. Large (~100 KiB) valid config.json WITH login-profile banner -> parses cleanly above 64 KiB
    const bigHome = path.join(sb.root, 'big-home');
    const bigCfgDir = path.join(bigHome, '.config', 'harness-mgr');
    fs.mkdirSync(bigCfgDir, { recursive: true });
    const bigConfig = {
      pinnedVersions: { claude: '2.1.0' },
      ignoredHarnesses: ['aider'],
      offlineMode: false,
      padding: 'x'.repeat(100_000),
    };
    fs.writeFileSync(path.join(bigCfgDir, 'config.json'), JSON.stringify(bigConfig), { mode: 0o600 });
    const bigRes = await runRealConfigRead(bigHome, 'echo "MOTD: hello from profile"\n');
    assert.equal(bigRes.ok, true);
    assert.equal(bigRes.missing, false);
    assert.equal(bigRes.pinnedVersions.claude, '2.1.0');
    assert.equal(bigRes.ignoredHarnesses.has('aider'), true);

    // 3. Unsearchable config directory (chmod 000) containing offlineMode: true -> fails closed (NEVER missing: true)
    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      const lockedHome = path.join(sb.root, 'locked-home');
      const lockedCfgDir = path.join(lockedHome, '.config', 'harness-mgr');
      fs.mkdirSync(lockedCfgDir, { recursive: true });
      fs.writeFileSync(path.join(lockedCfgDir, 'config.json'), JSON.stringify({ offlineMode: true }), { mode: 0o600 });
      fs.chmodSync(lockedCfgDir, 0o000);
      lockedDirs.push(lockedCfgDir);

      const lockedRes = await runRealConfigRead(lockedHome);
      assert.equal(lockedRes.ok, false);
      assert.notEqual(lockedRes.missing, true);
      assert.match(String(lockedRes.error), /permission denied|cannot access/i);

      // Unsearchable parent (~/.config mode 000) ALSO fails closed
      const lockedParentHome = path.join(sb.root, 'locked-parent-home');
      const lockedParentCfg = path.join(lockedParentHome, '.config');
      fs.mkdirSync(path.join(lockedParentCfg, 'harness-mgr'), { recursive: true });
      fs.writeFileSync(path.join(lockedParentCfg, 'harness-mgr', 'config.json'), JSON.stringify({ offlineMode: true }), { mode: 0o600 });
      fs.chmodSync(lockedParentCfg, 0o000);
      lockedDirs.push(lockedParentCfg);

      const lockedParentRes = await runRealConfigRead(lockedParentHome);
      assert.equal(lockedParentRes.ok, false);
      assert.notEqual(lockedParentRes.missing, true);
    }
  } finally {
    for (const d of lockedDirs) {
      try {
        fs.chmodSync(d, 0o700);
      } catch {
        // Best-effort cleanup of chmod 000 test directories.
      }
    }
  }
});

test('#638 R7 P1#3 & P2#7: WSL pre-mutation backups on reinstall/update and single distro resolution for bridged installs', async (t) => {
  // 1. hm install claude --force --wsl Ubuntu snapshots distro BEFORE reinstalling; fresh install does NOT snapshot
  const events = [];
  await captureConsole(() =>
    runWslInstallCommand(createCliContext(parseCliArgs(['install', 'claude', '--wsl', 'Ubuntu', '--force', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      scanWslDistro: async () => ({
        distro: 'Ubuntu',
        scanned: true,
        harnesses: [
          {
            id: 'claude',
            name: 'Claude Code',
            distro: 'Ubuntu',
            activePath: '/home/dev/.local/bin/claude',
            installedVersion: '1.0.0',
            updateOwner: 'native',
            updateLabel: '/home/dev/.local/bin/claude update',
          },
        ],
        lsps: [],
      }),
      preMutation: async (_ctx, action, ids, meta) => {
        events.push({ step: 'backup', action, ids, distro: meta.distro });
        return 'snap-reinstall-1';
      },
      updateWslHarness: async () => {
        events.push({ step: 'mutate' });
        return { ok: true, code: 0 };
      },
      verifyInstall: false,
    })
  );
  assert.deepEqual(events, [
    { step: 'backup', action: 'install', ids: ['claude'], distro: 'Ubuntu' },
    { step: 'mutate' },
  ]);

  // Fresh install (not already installed) skips pre-mutation backup
  let freshBackupCalled = false;
  await captureConsole(() =>
    runWslInstallCommand(createCliContext(parseCliArgs(['install', 'claude', '--wsl', 'Ubuntu', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: [], lsps: [] }),
      preMutation: async () => {
        freshBackupCalled = true;
      },
      updateWslHarness: async () => ({ ok: true, code: 0 }),
      verifyInstall: false,
    })
  );
  assert.equal(freshBackupCalled, false);

  // 2. hm update --all --wsl Ubuntu takes ONE batch recovery snapshot BEFORE the first mutation
  const batchEvents = [];
  await captureConsole(() =>
    runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      scanWslDistro: async () => ({
        distro: 'Ubuntu',
        scanned: true,
        harnesses: [
          { id: 'claude', name: 'Claude Code', distro: 'Ubuntu', installedVersion: '1.0.0', updateOwner: 'native', updateLabel: 'claude update' },
          { id: 'aider', name: 'Aider', distro: 'Ubuntu', installedVersion: '0.80.0', updateOwner: 'pipx', updateLabel: 'pipx upgrade aider-chat' },
        ],
        lsps: [],
      }),
      checkLatestVersions: async (hs) => {
        for (const h of hs) h.latestVersion = '9.9.9';
      },
      preMutation: async (_ctx, action, ids, meta) => {
        batchEvents.push({ step: 'backup', action, ids, distro: meta.distro });
        return 'snap-batch-1';
      },
      updateWslHarness: async (h) => {
        batchEvents.push({ step: 'mutate', id: h.id });
        return { ok: true, code: 0 };
      },
    })
  );
  assert.deepEqual(batchEvents, [
    { step: 'backup', action: 'update', ids: ['claude', 'aider'], distro: 'Ubuntu' },
    { step: 'mutate', id: 'claude' },
    { step: 'mutate', id: 'aider' },
  ]);

  // 3. hm update <id> --wsl Ubuntu snapshots BEFORE single update; --dry-run skips snapshot
  const singleEvents = [];
  await captureConsole(() =>
    runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'claude', '--wsl', 'Ubuntu', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      scanWslDistro: async () => ({
        distro: 'Ubuntu',
        scanned: true,
        harnesses: [
          { id: 'claude', name: 'Claude Code', distro: 'Ubuntu', installedVersion: '1.0.0', updateOwner: 'native', updateLabel: 'claude update' },
        ],
        lsps: [],
      }),
      checkLatestVersions: async (hs) => {
        for (const h of hs) h.latestVersion = '2.0.0';
      },
      preMutation: async (_ctx, action, ids) => {
        singleEvents.push({ step: 'backup', action, ids });
      },
      updateWslHarness: async () => {
        singleEvents.push({ step: 'mutate' });
        return { ok: true, code: 0 };
      },
    })
  );
  assert.deepEqual(singleEvents, [
    { step: 'backup', action: 'update', ids: ['claude'] },
    { step: 'mutate' },
  ]);

  // 4. P2#7: bridged package install (e.g. `rg` or `mcp-context7`) resolves the WSL distro ONLY ONCE
  let listCalls = 0;
  let bridgedDistro = null;
  let bridgedExe = null;
  const changingListDistros = async () => {
    listCalls += 1;
    const isFirst = listCalls === 1;
    return {
      available: true,
      error: null,
      wslExe: isFirst ? 'C:\\Windows\\System32\\wsl.exe' : 'C:\\Windows\\Sysnative\\wsl.exe',
      distros: [
        { name: 'Ubuntu', state: 'Running', version: '2', isDefault: isFirst, running: true },
        { name: 'Debian', state: 'Running', version: '2', isDefault: !isFirst, running: true },
      ],
    };
  };
  await runWslInstallCommand(createCliContext(parseCliArgs(['install', 'rg', '--wsl'])), {
    isWin: true,
    env: {},
    listDistros: changingListDistros,
    recordWslActivity: null,
    loadWslDistroConfig: makeEmptyWslConfig(),
    runWslPreMutationBackup: null,
    runBridge: async ({ distro, wslExe }) => {
      bridgedDistro = distro;
      bridgedExe = wslExe;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(listCalls, 1);
  assert.equal(bridgedDistro, 'Ubuntu');
  assert.equal(bridgedExe, 'C:\\Windows\\System32\\wsl.exe');

  // 5. Real runWslPreMutationBackup executes `backup create` inside an isolated WSL-like home (zero host mutations)
  if (process.platform !== 'win32') {
    const sb = makeSandbox(t);
    const wslHome = path.join(sb.root, 'wsl-home');
    const hostBackupDir = path.join(sb.root, 'win-host-backups');
    fs.mkdirSync(path.join(wslHome, '.claude'), { recursive: true });
    fs.writeFileSync(path.join(wslHome, '.claude', 'settings.json'), '{"theme":"dark"}\n', { mode: 0o600 });
    fs.mkdirSync(path.join(wslHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(wslHome, '.codex', 'config.toml'), 'model = "o3"\n', { mode: 0o600 });
    fs.mkdirSync(hostBackupDir, { recursive: true });

    const nodeDir = path.dirname(process.execPath);
    const hmBin = path.join(REPO_ROOT, 'bin', 'hm.js');
    const bakRes = await runWslPreMutationBackup({
      distroName: 'Ubuntu',
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      action: 'update',
      harnessIds: ['claude'],
      hostBinPath: hmBin,
      env: { HOME: wslHome, HM_BACKUP_DIR: hostBackupDir, PATH: `${nodeDir}:/usr/bin:/bin` },
      execCapture: (_exe, args, opts) => {
        const scriptIdx = args.indexOf('-c') + 1;
        assert.equal(args[scriptIdx], WSL_PRE_MUTATION_BACKUP_SCRIPT);
        const forwarded = args.slice(scriptIdx + 2);
        // Print a noisy login banner with `{` before the backup launcher runs
        const runner = `echo "Welcome {wsl-user}!"\n${WSL_PRE_MUTATION_BACKUP_SCRIPT}`;
        return runCapturedBash(runner, forwarded, {
          ...opts,
          env: { HOME: wslHome, PATH: `${nodeDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
        });
      },
    });
    assert.equal(bakRes.ok, true);
    assert.ok(bakRes.backupId, 'expected real snapshot id created inside WSL home');
    // WSL backup store received a scoped `pre-update` snapshot (NOT manual, NOT unrelated codex config); host untouched
    const wslSnapshotsDir = path.join(wslHome, '.config', 'harness-mgr', 'backups', 'snapshots');
    const snapFiles = fs.readdirSync(wslSnapshotsDir).filter((f) => f.endsWith('.json'));
    assert.ok(snapFiles.length >= 1);
    const manifest = JSON.parse(fs.readFileSync(path.join(wslSnapshotsDir, snapFiles[0]), 'utf8'));
    assert.equal(manifest.trigger, 'auto:update');
    const capturedPaths = (manifest.entries || []).map((e) => String(e.path || ''));
    assert.ok(capturedPaths.some((p) => p.includes('.claude') && p.endsWith('settings.json')));
    assert.ok(!capturedPaths.some((p) => p.includes('.codex')), 'unrelated codex config must not be captured in claude-scoped snapshot');
    assert.deepEqual(fs.readdirSync(hostBackupDir), []);

    // Windows-backed mount during pre-mutation backup fails closed with CliError (exit 2)
    await assert.rejects(
      () =>
        runWslPreMutationBackup({
          distroName: 'Ubuntu',
          wslExe: 'C:\\Windows\\System32\\wsl.exe',
          action: 'update',
          harnessIds: ['claude'],
          execCapture: async () => ({
            code: 2,
            stdout: '',
            stderr: `${WSL_HOST_PATH_BLOCKED_SENTINEL}\n`,
            timedOut: false,
            aborted: false,
          }),
        }),
      (err) => err instanceof CliError && err.exitCode === 2 && err.code === 'INVALID_OPTION'
    );
  }
});

test('#638 R8 P1#1-#4 & P2#5-#9 & P3#10: blank distro, physical --cwd, bridged install/pnpm guards, distro HM_OFFLINE, reinstalls, incomplete backups, JSON banner filter, and skipped summary', async (t) => {
  // P1#1: blank/whitespace distro values are rejected instead of falling back to default distro
  for (const argv of [
    ['clean', '--purge', '--yes', '--wsl', '   '],
    ['clean', '--wsl', ''],
    ['doctor', '--wsl=   '],
    ['--wsl', '   ', 'doctor'],
  ]) {
    const parsed = parseCliArgs(argv);
    assert.ok(parsed.cliArgError, `expected cliArgError for ${JSON.stringify(argv)}`);
    assert.equal(parsed.cliWslDistro, null);
  }

  // P2#6: resolveWslForceReinstallCommand uses true reinstall commands per owning manager
  assert.equal(
    resolveWslForceReinstallCommand({ id: 'aider', name: 'Aider' }, { updateOwner: 'pipx', updateLabel: 'pipx upgrade aider-chat' }, null).command,
    'pipx reinstall aider-chat'
  );
  assert.equal(
    resolveWslForceReinstallCommand({ id: 'aider', name: 'Aider' }, { updateOwner: 'uv', updateLabel: 'uv tool upgrade aider-chat' }, null).command,
    'uv tool install --force --reinstall aider-chat'
  );
  assert.equal(
    resolveWslForceReinstallCommand({ id: 'codex', name: 'Codex' }, { updateOwner: 'homebrew', updateLabel: 'brew upgrade codex' }, null).command,
    'brew reinstall codex'
  );
  assert.equal(
    resolveWslForceReinstallCommand({ id: 'codex', name: 'Codex' }, { updateOwner: 'npm', updateLabel: 'npm install -g --prefix /home/dev/.nvm @openai/codex@latest' }, null).command,
    'npm install -g --force --prefix /home/dev/.nvm @openai/codex@latest'
  );
  assert.equal(
    resolveWslForceReinstallCommand({ id: 'codex', name: 'Codex' }, { updateOwner: 'pnpm', updateLabel: 'pnpm add -g @openai/codex@latest' }, null).command,
    'pnpm add -g --force @openai/codex@latest'
  );
  assert.equal(
    resolveWslForceReinstallCommand({ id: 'claude', name: 'Claude' }, { updateOwner: 'native', updateLabel: '/home/dev/.local/bin/claude update' }, 'curl -fsSL https://claude.ai/install.sh | bash').command,
    'curl -fsSL https://claude.ai/install.sh | bash'
  );

  // P2#8: unparseable backup response or fallback backup with capture-failure skipped item returns ok: false
  const badJsonBak = await runWslPreMutationBackup({
    distroName: 'Ubuntu',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    action: 'update',
    harnessIds: ['claude'],
    execCapture: async () => ({ code: 0, stdout: 'not framed json at all\n', stderr: '', timedOut: false, aborted: false }),
  });
  assert.equal(badJsonBak.ok, false);
  assert.match(String(badJsonBak.error), /invalid|unparseable/i);

  const partialBak = await runWslPreMutationBackup({
    distroName: 'Ubuntu',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    action: 'update',
    harnessIds: ['claude'],
    execCapture: async (_exe, args) => {
      const scriptIdx = args.indexOf('-c') + 1;
      const nonce = args[scriptIdx + 3];
      return {
        code: 0,
        stdout: `__HM_WSL_BAK_BEGIN_${nonce}__\n${JSON.stringify({ ok: true, snapshot: { id: 'snap-1', skipped: [{ path: '/home/dev/.claude/settings.json', reason: 'read-error' }] } })}\n__HM_WSL_BAK_END_${nonce}__\n`,
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    },
  });
  assert.equal(partialBak.ok, false);
  assert.match(String(partialBak.error), /read-error/);

  // P3#10: when only outdated harnesses are pinned/ignored, text output reports skipped count (not "all up to date")
  for (const argv of [
    ['update', '--all', '--wsl', 'Ubuntu', '--dry-run'],
    ['update', '--all', '--wsl', 'Ubuntu'],
  ]) {
    const { logs } = await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(argv)), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        runWslPreMutationBackup: null,
        loadWslDistroConfig: async () => ({ ok: true, pinnedVersions: { claude: '1.0.0' }, ignoredHarnesses: new Set(['aider']), offlineMode: false }),
        scanWslDistro: async () => ({
          distro: 'Ubuntu',
          scanned: true,
          harnesses: [
            { id: 'claude', name: 'Claude Code', distro: 'Ubuntu', installedVersion: '1.0.0', updateOwner: 'native', updateLabel: 'claude update' },
            { id: 'aider', name: 'Aider', distro: 'Ubuntu', installedVersion: '0.80.0', updateOwner: 'pipx', updateLabel: 'pipx upgrade aider-chat' },
          ],
          lsps: [],
        }),
        checkLatestVersions: async (hs) => {
          for (const h of hs) h.latestVersion = '9.9.9';
        },
      })
    );
    const joined = logs.join('\n');
    assert.match(joined, /No eligible harnesses need an update/i);
    assert.match(joined, /2 skipped: 1 pinned, 1 ignored/);
    assert.doesNotMatch(joined, /All detected harnesses .* up to date/i);
  }

  if (process.platform === 'win32') return;
  const { captureSubprocess } = await import('../../src/subprocess.js');
  const { spawn } = await import('node:child_process');
  const sb = makeSandbox(t);

  // P1#2: symlink followed by `..` (`~/winlink/..` where `winlink -> /mnt/c/Users/dev/sub`) is rejected physically
  const physHome = path.join(sb.root, 'phys-home');
  fs.mkdirSync(physHome, { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/sub', path.join(physHome, 'winlink'));
  const physSpawnArgs = buildWslBridgeSpawnArgs('Ubuntu', ['rules', 'sync', '--cwd', '~/winlink/..'], {
    offline: true,
    hostBinPath: '',
    piped: true,
    baseCwd: '~/winlink/..',
    checkPaths: ['H:~/winlink/..'],
  });
  const physRes = runBridgeLauncher(physSpawnArgs, {
    env: { HOME: physHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(physRes.status, 2);
  assert.match(physRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#3: bridged `hm install` runs npm destination checks BEFORE executing `hm`
  const badNpmDir = path.join(sb.root, 'bridged-bad-npm');
  fs.mkdirSync(badNpmDir, { recursive: true });
  fs.writeFileSync(path.join(badNpmDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(badNpmDir, 'npm'), '#!/bin/sh\necho "/mnt/c/Users/dev/npm-global"\n', { mode: 0o755 });
  const installBridgeArgs = buildWslBridgeSpawnArgs('Ubuntu', ['install', 'util-ccusage'], {
    offline: true,
    hostBinPath: '',
    piped: true,
    checkPackageManagers: true,
  });
  const instGuardRes = runBridgeLauncher(installBridgeArgs, {
    checkPackageManagers: true,
    env: { HOME: sb.root, PATH: `${badNpmDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(instGuardRes.status, 2);
  assert.match(instGuardRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  const instGuardDiag = runBridgeLauncher(installBridgeArgs, {
    checkPackageManagers: true,
    env: { HOME: sb.root, PATH: `${badNpmDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '0' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(instGuardDiag.status, 2);
  assert.match(instGuardDiag.stderr, /\/mnt\/c\/Users\/dev\/npm-global/);

  // P1#4: pnpm effective store-dir check rejects Windows-backed store-dir and accepts Linux-native store-dir
  const badPnpmDir = path.join(sb.root, 'bad-pnpm');
  fs.mkdirSync(badPnpmDir, { recursive: true });
  fs.writeFileSync(
    path.join(badPnpmDir, 'pnpm'),
    `#!/bin/sh\nif [ "$1" = "store" ] && [ "$2" = "path" ]; then echo "/mnt/c/Users/dev/pnpm-store"; exit 0; fi\necho "${sb.root}/pnpm-ok"\n`,
    { mode: 0o755 }
  );
  const badPnpmRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('pnpm add -g @openai/codex@latest', { owner: 'pnpm' })],
    { env: { HOME: sb.root, PATH: `${badPnpmDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(badPnpmRes.status, 2);
  assert.match(badPnpmRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const okPnpmDir = path.join(sb.root, 'ok-pnpm');
  fs.mkdirSync(okPnpmDir, { recursive: true });
  fs.writeFileSync(
    path.join(okPnpmDir, 'pnpm'),
    `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ]; then echo "undefined"; exit 0; fi\necho "${sb.root}/pnpm-ok"\n`,
    { mode: 0o755 }
  );
  const okPnpmRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `${buildWslPackageInstallPrelude('pnpm add -g @openai/codex@latest', { owner: 'pnpm' })}\necho OK`],
    { env: { HOME: sb.root, PATH: `${okPnpmDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(okPnpmRes.status, 0);
  assert.equal(okPnpmRes.stdout.trim(), 'OK');

  // P2#5: guest-side HM_OFFLINE=1 is preserved by the actual readWslDistroConfig launcher args even when config.json is absent
  const envOfflineHome = path.join(sb.root, 'env-offline-home');
  fs.mkdirSync(path.join(envOfflineHome, '.config'), { recursive: true });
  const envOfflineRes = await readWslDistroConfig('Ubuntu', {
    wslExe: 'env',
    execCapture: (_exe, args, opts) => {
      const envIdx = args.indexOf('env');
      return captureSubprocess('env', args.slice(envIdx + 1), {
        ...opts,
        timeoutMs: GUEST_FIXTURE_TIMEOUT_MS,
        env: { HOME: envOfflineHome, PATH: '/usr/bin:/bin', HM_OFFLINE: '1' },
      });
    },
  });
  assert.equal(envOfflineRes.ok, true);
  assert.equal(envOfflineRes.missing, true);
  assert.equal(envOfflineRes.offlineMode, true);

  // P2#9: login-profile banners printed before bridged `--json` commands are stripped cleanly from stdout
  const bannerBinDir = path.join(sb.root, 'banner-bin');
  fs.mkdirSync(bannerBinDir, { recursive: true });
  fs.writeFileSync(path.join(bannerBinDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(bannerBinDir, 'hm'), '#!/bin/sh\nprintf \'{"ok":true,"hooks":[]}\\n\'\n', { mode: 0o755 });
  let capturedStdout = '';
  const bannerCtx = createCliContext(parseCliArgs(['hooks', '--wsl', 'Ubuntu', '--json']));
  const bannerRes = await runWslBridgeCommand('hooks', bannerCtx, {
    isWin: true,
    env: {},
    listDistros: makeFakeWslList(),
    hostBinPath: '',
    stdout: { write: (chunk) => { capturedStdout += String(chunk); } },
    stderr: { write: () => {} },
    spawn: (_exe, args) => {
      const scriptIdx = args.indexOf('-c') + 1;
      const expectedScript = getWslBridgeLauncherScript(false);
      assert.equal(args[scriptIdx], expectedScript);
      const tail = args.slice(scriptIdx + 2);
      const runner = `echo "Welcome to Ubuntu 24.04!"\necho "{banner}"\n${expectedScript}`;
      return spawn('bash', ['--noprofile', '--norc', '-c', runner, '_', ...tail], {
        env: { HOME: sb.root, PATH: `${bannerBinDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    },
  });
  assert.equal(bannerRes.ok, true);
  assert.deepEqual(JSON.parse(capturedStdout), { ok: true, hooks: [] });
});

test('#638 R9 P1#1-#2 & P2#3-#4: npm global dest symlinks, unknown default distro refusal, nested harness config symlinks, and backup rm alias', async (t) => {
  // P1#2: refuse implicit target when no distro is marked default (even if one is running)
  await assert.rejects(
    () =>
      resolveTargetWslDistro(null, {
        cmdName: 'clean',
        isWin: true,
        env: {},
        listDistros: async () => ({
          available: true,
          error: null,
          wslExe: 'C:\\Windows\\System32\\wsl.exe',
          distros: [
            { name: 'Ubuntu', state: 'Running', version: '2', isDefault: false, running: true },
            { name: 'Debian', state: 'Stopped', version: '2', isDefault: false, running: false },
          ],
        }),
      }),
    (err) => err instanceof CliError && err.code === 'WSL_NO_DEFAULT_DISTRO' && /--wsl=<distro>/.test(err.hint || '')
  );

  // P2#4: `hm backup --wsl rm <id>` preserves `rm` as the subaction and forwards cleanly to default distro
  const rmBare = parseCliArgs(['backup', '--wsl', 'rm', 'snap-1']);
  assert.equal(rmBare.cliArgError, null);
  assert.equal(rmBare.cliWslDistro, null);
  assert.deepEqual(rmBare.positional, ['rm', 'snap-1']);
  assert.deepEqual(rmBare.cliWslForwardArgs, ['backup', 'rm', 'snap-1']);

  const rmExplicit = parseCliArgs(['backup', 'rm', 'snap-1', '--wsl', 'Ubuntu']);
  assert.equal(rmExplicit.cliArgError, null);
  assert.equal(rmExplicit.cliWslDistro, 'Ubuntu');
  assert.deepEqual(rmExplicit.positional, ['rm', 'snap-1']);
  assert.deepEqual(rmExplicit.cliWslForwardArgs, ['backup', 'rm', 'snap-1']);

  if (process.platform === 'win32') return;
  const sb = makeSandbox(t);

  // P1#1: Linux-native npm prefix whose `lib/node_modules` symlinks onto `/mnt/c/...` is rejected (both fresh & pinned)
  const npmPrefix = path.join(sb.root, 'npm-pfx');
  fs.mkdirSync(path.join(npmPrefix, 'lib'), { recursive: true });
  fs.mkdirSync(path.join(npmPrefix, 'bin'), { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/node_modules', path.join(npmPrefix, 'lib', 'node_modules'));
  fs.writeFileSync(path.join(npmPrefix, 'bin', 'node'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(npmPrefix, 'bin', 'npm'),
    `#!/bin/sh\nif [ "$1" = "root" ]; then echo "${npmPrefix}/lib/node_modules"; exit 0; fi\nif [ "$3" = "prefix" ]; then echo "${npmPrefix}"; else echo "${sb.root}/npm-cache"; fi\n`,
    { mode: 0o755 }
  );
  const freshNpmSymRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' })],
    { env: { HOME: sb.root, PATH: `${path.join(npmPrefix, 'bin')}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: GUEST_FIXTURE_TIMEOUT_MS }
  );
  assert.equal(freshNpmSymRes.status, 2);
  assert.match(freshNpmSymRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const pinnedNpmCmd = `PATH='${path.join(npmPrefix, 'bin')}':"$PATH" '${path.join(npmPrefix, 'bin', 'node')}' '${path.join(npmPrefix, 'bin', 'npm')}' install -g --prefix '${npmPrefix}' @openai/codex@latest`;
  const pinnedNpmSymRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude(pinnedNpmCmd, { owner: 'npm' })],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(pinnedNpmSymRes.status, 2);
  assert.match(pinnedNpmSymRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P2#3: Linux-native `~/.codex` directory containing `config.toml -> /mnt/c/...` is rejected by WSL_NATIVE_PATH_PRELUDE
  const nestedSymHome = path.join(sb.root, 'nested-sym-home');
  fs.mkdirSync(path.join(nestedSymHome, '.codex'), { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/.codex/config.toml', path.join(nestedSymHome, '.codex', 'config.toml'));
  const nestedSymRes = spawnSync('bash', ['--noprofile', '--norc', '-c', WSL_NATIVE_PATH_PRELUDE], {
    env: { HOME: nestedSymHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(nestedSymRes.status, 2);
  assert.match(nestedSymRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
});

test('#638 R10 P1#1-#2 & P2#3-#6: cleanup root guard, env whitespace trimming, tilde expansion, Node >= 26 selection, dry-run skip, and backpressure', async (t) => {
  // P2#5: `hm install <id> --wsl --dry-run` (without `--force`) shows skipped install (command: null), while `--force --dry-run` shows reinstall command
  const installedScan = async () => ({
    distro: 'Ubuntu',
    scanned: true,
    harnesses: [
      {
        id: 'aider',
        name: 'Aider',
        distro: 'Ubuntu',
        activePath: '/home/dev/.local/bin/aider',
        installedVersion: '0.80.0',
        updateOwner: 'pipx',
        updateLabel: 'pipx upgrade aider-chat',
      },
    ],
    lsps: [],
  });
  const { result: drySkipRes } = await captureConsole(() =>
    runWslInstallCommand(createCliContext(parseCliArgs(['install', 'aider', '--wsl', 'Ubuntu', '--dry-run', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      runWslPreMutationBackup: null,
      scanWslDistro: installedScan,
    })
  );
  assert.equal(drySkipRes.dryRun, true);
  assert.equal(drySkipRes.alreadyInstalled, true);
  assert.equal(drySkipRes.skipped, true);
  assert.equal(drySkipRes.command, null);
  assert.equal(drySkipRes.manual, false);

  const { result: dryForceRes } = await captureConsole(() =>
    runWslInstallCommand(createCliContext(parseCliArgs(['install', 'aider', '--wsl', 'Ubuntu', '--dry-run', '--force', '--json'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      runWslPreMutationBackup: null,
      scanWslDistro: installedScan,
    })
  );
  assert.equal(dryForceRes.dryRun, true);
  assert.equal(dryForceRes.skipped, undefined);
  assert.equal(dryForceRes.command, 'pipx reinstall aider-chat');

  // P2#6: output backpressure pauses child readable stream when dest.write returns false and resumes on `drain`
  const { EventEmitter } = await import('node:events');
  let pauseCalls = 0;
  let resumeCalls = 0;
  const fakeChild = new EventEmitter();
  const fakeStdout = new EventEmitter();
  fakeStdout.pause = () => { pauseCalls += 1; };
  fakeStdout.resume = () => { resumeCalls += 1; };
  fakeChild.stdout = fakeStdout;
  fakeChild.stderr = new EventEmitter();
  const destOut = new EventEmitter();
  const writtenChunks = [];
  destOut.write = (chunk) => {
    writtenChunks.push(String(chunk));
    return false;
  };
  let pauseAfterData = -1;
  let resumeAfterData = -1;
  const bpPromise = runWslBridgeCommand('hooks', createCliContext(parseCliArgs(['hooks', '--wsl', 'Ubuntu', '--json'])), {
    isWin: true,
    env: {},
    listDistros: makeFakeWslList(),
    stdout: destOut,
    stderr: { write: () => true },
    spawn: (_exe, args) => {
      const scriptIdx = args.indexOf('-c') + 1;
      const marker = args[scriptIdx + 4];
      queueMicrotask(() => {
        try {
          fakeStdout.emit('data', Buffer.from(`${marker}\n{"ok":true}\n`, 'utf8'));
          pauseAfterData = pauseCalls;
          resumeAfterData = resumeCalls;
          destOut.emit('drain');
        } finally {
          fakeChild.emit('close', 0);
        }
      });
      return fakeChild;
    },
  });
  const bpRes = await bpPromise;
  assert.equal(bpRes.ok, true);
  assert.equal(pauseAfterData, 1);
  assert.equal(resumeAfterData, 0);
  assert.equal(resumeCalls, 1);
  assert.equal(writtenChunks.join(''), '{"ok":true}\n');

  // P1#1 (Node defense-in-depth): scanLeftoverArtifacts & cleanLeftoverArtifacts refuse Windows-backed WSL mounts
  const { scanLeftoverArtifacts } = await import('../../src/scanner.js');
  const { cleanLeftoverArtifacts } = await import('../../src/updater.js');
  const skippedWinScan = scanLeftoverArtifacts({ checkDirs: ['/mnt/c/Users/dev/.local/bin'], isWsl: true });
  assert.deepEqual(skippedWinScan, []);
  const refusedWinClean = cleanLeftoverArtifacts(
    [{ path: '/mnt/c/Users/dev/.local/bin/claude.old', name: 'claude.old', type: 'old-binary', isDirectory: false, sizeBytes: 10 }],
    { includeDirs: true, keepLatestOld: false, isWsl: true }
  );
  assert.equal(refusedWinClean.removedCount, 0);
  assert.equal(refusedWinClean.errors.length, 1);
  assert.match(refusedWinClean.errors[0].error, /Windows-backed/i);

  if (process.platform === 'win32') return;
  const sb = makeSandbox(t);

  // P1#1 (WSL prelude): `~/.local/bin -> /mnt/c/...` is rejected before `hm clean` runs
  const cleanHome = path.join(sb.root, 'clean-home');
  fs.mkdirSync(path.join(cleanHome, '.local'), { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/bin', path.join(cleanHome, '.local', 'bin'));
  const cleanRootRes = spawnSync('bash', ['--noprofile', '--norc', '-c', WSL_NATIVE_PATH_PRELUDE], {
    env: { HOME: cleanHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(cleanRootRes.status, 2);
  assert.match(cleanRootRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#2: leading/trailing whitespace on `HM_BACKUP_DIR` cannot evade Windows mount check
  const wsWinRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export HM_BACKUP_DIR="  /mnt/c/Users/dev/backups  "\n${WSL_NATIVE_PATH_PRELUDE}`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(wsWinRes.status, 2);
  assert.match(wsWinRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const wsLinuxRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export HM_BACKUP_DIR="  ${sb.root}/ok-bak  "\n${WSL_NATIVE_PATH_PRELUDE}\nprintf '[%s]' "$HM_BACKUP_DIR"`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(wsLinuxRes.status, 0);
  assert.equal(wsLinuxRes.stdout, `[${sb.root}/ok-bak]`);

  // P2#3: forwarded `~/project` under `--cwd` expands to `$HOME/project`, while `--note '~/keep'` stays literal
  const tildeBin = path.join(sb.root, 'tilde-bin');
  fs.mkdirSync(tildeBin, { recursive: true });
  fs.writeFileSync(path.join(tildeBin, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(tildeBin, 'hm'), '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', { mode: 0o755 });
  const tildeArgs = buildWslBridgeSpawnArgs('Ubuntu', ['doctor', '--cwd', '~/project', '--note', '~/literal'], {
    offline: true,
    hostBinPath: '',
    piped: true,
    baseCwd: '~/project',
    checkPaths: ['H:~/project'],
  });
  const tildeRes = runBridgeLauncher(tildeArgs, {
    env: { HOME: sb.root, PATH: `${tildeBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(tildeRes.status, 0);
  assert.deepEqual(tildeRes.stdout.trim().split('\n'), ['doctor', '--cwd', `${sb.root}/project`, '--note', '~/literal']);

  // P2#4: Skip Node 25 and Node 26 prereleases before stable Node 26 on PATH
  const oldNodeDir = path.join(sb.root, 'node25-bin');
  const rcNodeDir = path.join(sb.root, 'node26-rc-bin');
  const newNodeDir = path.join(sb.root, 'node26-bin');
  fs.mkdirSync(oldNodeDir, { recursive: true });
  fs.mkdirSync(rcNodeDir, { recursive: true });
  fs.mkdirSync(newNodeDir, { recursive: true });
  fs.writeFileSync(path.join(oldNodeDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v25.9.0"; exit 0; fi\necho "BAD_NODE25"\nexit 99\n', { mode: 0o755 });
  fs.writeFileSync(path.join(rcNodeDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0-rc.1"; exit 0; fi\nexit 98\n', { mode: 0o755 });
  fs.writeFileSync(path.join(newNodeDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\necho "GOOD_NODE26:$*"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(newNodeDir, 'hm'), '#!/usr/bin/env node\n', { mode: 0o755 });
  const verArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], { offline: true, hostBinPath: '', piped: true });
  const verRes = runBridgeLauncher(verArgs, {
    env: { HOME: sb.root, PATH: `${oldNodeDir}:${rcNodeDir}:${newNodeDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(verRes.status, 0);
  assert.match(verRes.stdout, /GOOD_NODE26:/);
  assert.doesNotMatch(verRes.stdout, /BAD_NODE25/);
});

test('#638 R11 P1#1-#5 & P2#6-#9: mounted subtrees, finalized-PATH npm guard, zero-write npmrc, bun cache, online BASH_ENV strip, marker requirement, -o/timeout tilde expand, backup ls, not-found backup', async (t) => {
  // P1#5: BASH_ENV and ENV are stripped from WSLENV, child env, online bridge, and online scanWslDistro
  const isoEnv = buildIsolatedWslEnv({
    WSLENV: 'BASH_ENV/p:ENV/p:BUN_INSTALL_CACHE_DIR/p:KEEP_VAR/u',
    BASH_ENV: 'C:\\ci\\init.sh',
    ENV: 'C:\\ci\\shinit',
  });
  assert.equal(isoEnv.WSLENV, 'KEEP_VAR/u');
  assert.equal(isoEnv.BASH_ENV, undefined);
  assert.equal(isoEnv.ENV, undefined);
  const onlineBridgeArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], { offline: false, hostBinPath: '' });
  assert.ok(onlineBridgeArgs.includes('BASH_ENV'));
  assert.ok(onlineBridgeArgs.includes('ENV'));
  let onlineScanArgs = null;
  await scanWslDistro('Ubuntu', {
    skipCacheWrite: true,
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, args) => {
      onlineScanArgs = args;
      return { code: 0, stdout: '__HM_SECTION:HARNESSES__\n__HM_SECTION:LSPS__\n__HM_SECTION:OPENCODE_LSP__\n__HM_SECTION:END__\n', stderr: '', timedOut: false, aborted: false };
    },
  });
  assert.ok(onlineScanArgs.includes('BASH_ENV'));
  assert.ok(onlineScanArgs.includes('ENV'));

  // P2#8: `hm backup --wsl ls` preserves `ls` alias for default distro
  const lsBare = parseCliArgs(['backup', '--wsl', 'ls']);
  assert.equal(lsBare.cliArgError, null);
  assert.equal(lsBare.cliWslDistro, null);
  assert.deepEqual(lsBare.positional, ['ls']);
  assert.deepEqual(lsBare.cliWslForwardArgs, ['backup', 'ls']);

  // P2#9: fallback backup with `not-found` in snapshot.skipped returns ok: false
  const notFoundBak = await runWslPreMutationBackup({
    distroName: 'Ubuntu',
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    action: 'update',
    harnessIds: ['claude'],
    execCapture: async (_exe, args) => {
      const scriptIdx = args.indexOf('-c') + 1;
      const nonce = args[scriptIdx + 3];
      return {
        code: 0,
        stdout: `__HM_WSL_BAK_BEGIN_${nonce}__\n${JSON.stringify({ ok: true, snapshot: { id: 'snap-nf', skipped: [{ path: '/home/dev/.claude/settings.json', reason: 'not-found' }] } })}\n__HM_WSL_BAK_END_${nonce}__\n`,
        stderr: '',
        timedOut: false,
        aborted: false,
      };
    },
  });
  assert.equal(notFoundBak.ok, false);
  assert.match(String(notFoundBak.error), /not-found/);

  // P2#7: collectForwardedTildeExpandSpec handles `-o`, `-o=`, and non-path value flags like `--timeout 10s`
  assert.equal(collectForwardedTildeExpandSpec('doctor', ['doctor', '--bug-report', '-o', '~/report.md']), '3');
  assert.equal(collectForwardedTildeExpandSpec('doctor', ['doctor', '--bug-report', '-o=~/report.md']), '=2');
  assert.equal(collectForwardedTildeExpandSpec('backup', ['backup', '--timeout', '10s', 'export', 'snap1', '~/out.tar.gz']), '5');

  // P1#1 & P2#6 (POSIX/WSL mount table & bash launcher tests; skipped on native win32 backslash paths)
  if (process.platform === 'win32') return;
  const { isPathOrSubtreeWindowsMountInWsl, removeListedTree } = await import('../../src/checked-removal.js');
  const { scanLeftoverArtifacts } = await import('../../src/scanner.js');
  const sb = makeSandbox(t);
  const brokenDir = path.join(sb.root, 'claude.broken-1');
  const bindSub = path.join(brokenDir, 'win-bind');
  fs.mkdirSync(bindSub, { recursive: true });
  const canaryFile = path.join(bindSub, 'important.txt');
  fs.writeFileSync(canaryFile, 'do-not-delete\n');
  const realBindSub = fs.realpathSync(bindSub);
  const fakeMounts = `C:\\\\ ${realBindSub} drvfs rw,noatime 0 0\n`;
  assert.equal(isPathOrSubtreeWindowsMountInWsl(brokenDir, { isWsl: true, mountsText: fakeMounts }), true);
  assert.deepEqual(scanLeftoverArtifacts({ checkDirs: [sb.root], isWsl: true, mountsText: fakeMounts }), []);
  assert.throws(
    () =>
      removeListedTree(
        [
          { path: brokenDir, isDirectory: true, id: 'd:100:1' },
          { path: bindSub, isDirectory: true, id: 'd:200:2' },
          { path: canaryFile, isDirectory: false, id: 'f:200:3:14:0' },
        ],
        { isWsl: false }
      ),
    (err) => err?.code === 'EXDEV'
  );
  assert.throws(
    () =>
      removeListedTree(
        [
          { path: brokenDir, isDirectory: true, id: 'd:100:1' },
          { path: canaryFile, isDirectory: false, id: 'f:100:3:14:0' },
        ],
        { isWsl: true, mountsText: fakeMounts }
      ),
    (err) => err?.code === 'EACCES'
  );
  assert.equal(fs.existsSync(canaryFile), true, 'canary file inside mounted subtree must never be deleted');

  // P2#6: exit 0 without emitting the launcher marker fails with WSL_BRIDGE_FAILED and discards pre-marker banner
  const { spawn } = await import('node:child_process');
  let leakedOut = '';
  await assert.rejects(
    () =>
      runWslBridgeCommand('hooks', createCliContext(parseCliArgs(['hooks', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        stdout: { write: (c) => { leakedOut += String(c); return true; } },
        stderr: { write: () => true },
        spawn: () =>
          spawn('bash', ['--noprofile', '--norc', '-c', 'echo "profile banner"; exit 0'], {
            stdio: ['ignore', 'pipe', 'pipe'],
          }),
      }),
    (err) => err instanceof CliError && err.code === 'WSL_BRIDGE_FAILED' && err.exitCode === 1
  );
  assert.equal(leakedOut, '', 'pre-marker profile banner must be discarded when launcher never ran');

  // P1#3: `.npmrc` with Windows cache is rejected WITHOUT ever spawning `npm` (zero writes to unchecked cache)
  const npmrcHome = path.join(sb.root, 'npmrc-home');
  const npmSpyBin = path.join(sb.root, 'npm-spy-bin');
  const npmRanFlag = path.join(sb.root, 'npm-was-invoked');
  fs.mkdirSync(npmrcHome, { recursive: true });
  fs.mkdirSync(npmSpyBin, { recursive: true });
  fs.writeFileSync(path.join(npmrcHome, '.npmrc'), 'cache = /mnt/c/Users/dev/npm-cache\n');
  fs.writeFileSync(path.join(npmSpyBin, 'npm'), `#!/bin/sh\ntouch "${npmRanFlag}"\necho "/tmp/ok"\n`, { mode: 0o755 });
  const npmrcRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' })],
    { env: { HOME: npmrcHome, PATH: `${npmSpyBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(npmrcRes.status, 2);
  assert.match(npmrcRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  assert.equal(fs.existsSync(npmRanFlag), false, 'npm must never be spawned when .npmrc points cache at Windows');

  // P1#2: bridged install checks the npm inside the FINALIZED Node 26 PATH (not earlier Node 25 PATH)
  const sys25Bin = path.join(sb.root, 'sys25-bin');
  const nvm26Bin = path.join(sb.root, 'nvm26-bin');
  fs.mkdirSync(sys25Bin, { recursive: true });
  fs.mkdirSync(nvm26Bin, { recursive: true });
  fs.writeFileSync(path.join(sys25Bin, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v25.9.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(sys25Bin, 'npm'), `#!/bin/sh\necho "${sb.root}/safe-npm"\n`, { mode: 0o755 });
  fs.writeFileSync(path.join(nvm26Bin, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(nvm26Bin, 'npm'), '#!/bin/sh\necho "/mnt/c/Users/dev/nvm26-win-npm"\n', { mode: 0o755 });
  const ordArgs = buildWslBridgeSpawnArgs('Ubuntu', ['install', 'util-ccusage'], {
    offline: true,
    hostBinPath: '',
    piped: true,
    checkPackageManagers: true,
  });
  const ordRes = runBridgeLauncher(ordArgs, {
    checkPackageManagers: true,
    env: { HOME: sb.root, PATH: `${sys25Bin}:${nvm26Bin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(ordRes.status, 2);
  assert.match(ordRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#4: Bun update rejects Windows BUN_INSTALL_CACHE_DIR and Windows bunfig.toml / `bun pm cache`
  const bunWinEnvRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export BUN_INSTALL_CACHE_DIR=/mnt/c/Users/dev/bun-cache\n${buildWslPackageInstallPrelude('bun add -g @openai/codex@latest', { owner: 'bun' })}`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(bunWinEnvRes.status, 2);
  assert.match(bunWinEnvRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const badBunDir = path.join(sb.root, 'bad-bun-bin');
  fs.mkdirSync(badBunDir, { recursive: true });
  fs.writeFileSync(path.join(badBunDir, 'bun'), '#!/bin/sh\necho "/mnt/c/Users/dev/bun-pm-cache"\n', { mode: 0o755 });
  const bunPmRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('bun add -g @openai/codex@latest', { owner: 'bun' })],
    { env: { HOME: sb.root, PATH: `${badBunDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(bunPmRes.status, 2);
  assert.match(bunPmRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P2#7 (bash integration): `-o ~/report.md` and `backup --timeout 10s export snap1 ~/out.tar.gz` expand `~`
  const expBin = path.join(sb.root, 'exp-bin');
  fs.mkdirSync(expBin, { recursive: true });
  fs.writeFileSync(path.join(expBin, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\nexit 0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(expBin, 'hm'), '#!/bin/sh\nprintf \'%s\\n\' "$@"\n', { mode: 0o755 });
  const expArgs = buildWslBridgeSpawnArgs('Ubuntu', ['doctor', '--bug-report', '-o', '~/report.md'], {
    offline: true,
    hostBinPath: '',
    piped: true,
    checkPaths: ['H:~/report.md'],
    cmdName: 'doctor',
  });
  const expRes = runBridgeLauncher(expArgs, {
    env: { HOME: sb.root, PATH: `${expBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(expRes.status, 0);
  assert.deepEqual(expRes.stdout.trim().split('\n'), ['doctor', '--bug-report', '-o', `${sb.root}/report.md`]);
});

test('#638 R12: sibling Windows mounts, case-insensitive runtime env isolation, bun non-existent subdir, and pipx/volta/exe guards', async (t) => {
  const sb = makeSandbox(t);

  // 1. Sibling Windows mount under parent dir does NOT falsely block removing an unrelated Linux .broken-* dir,
  //    while a Windows mount INSIDE the target dir itself is still blocked (POSIX/WSL mount table paths).
  if (process.platform !== 'win32') {
    const { isPathOrSubtreeWindowsMountInWsl, treeIdentity, removeListedTree } = await import('../../src/checked-removal.js');
    const homeDir = path.join(sb.root, 'home');
    const siblingWinMount = path.join(homeDir, 'win-share');
    const safeBroken = path.join(homeDir, 'claude.broken-123');
    const safeFile = path.join(safeBroken, 'stale.txt');
    fs.mkdirSync(siblingWinMount, { recursive: true });
    fs.mkdirSync(safeBroken, { recursive: true });
    fs.writeFileSync(safeFile, 'stale');
    const siblingMounts = `C:\\\\Share ${fs.realpathSync(siblingWinMount)} 9p rw,aname=drvfs 0 0\n`;
    assert.equal(isPathOrSubtreeWindowsMountInWsl(homeDir, { isWsl: true, mountsText: siblingMounts }), true);
    assert.equal(
      isPathOrSubtreeWindowsMountInWsl(homeDir, { isWsl: true, mountsText: siblingMounts, checkSubtree: false }),
      false
    );
    const listed = [];
    assert.ok(await treeIdentity(safeBroken, listed), 'treeIdentity should fingerprint the Linux .broken-* tree');
    removeListedTree(listed, { isWsl: true, mountsText: siblingMounts });
    assert.equal(fs.existsSync(safeBroken), false, 'unrelated Linux .broken-* dir should be removed despite sibling Windows mount');
    assert.equal(fs.existsSync(siblingWinMount), true, 'sibling Windows mount must remain untouched');
  }

  // 2. Case-insensitive WSLENV and runtime startup env var scrubbing
  const isolated = buildIsolatedWslEnv({
    wslenv: 'NODE_OPTIONS/p:PYTHONPATH/p:CUSTOM_KEEP/u:hm_config_dir/p',
    WslEnv: 'PYTHONSTARTUP/p:ANOTHER_KEEP/u',
    node_options: '--require /mnt/c/evil.js',
    Node_Path: '/mnt/c/node_modules',
    pythonstartup: '/mnt/c/startup.py',
    PYTHONPATH: '/mnt/c/py',
    bash_env: '/mnt/c/init.sh',
    Env: '/mnt/c/env.sh',
    KEEP_ME: 'ok',
  });
  assert.equal(isolated.WSLENV, 'CUSTOM_KEEP/u:ANOTHER_KEEP/u');
  assert.equal(isolated.wslenv, undefined);
  assert.equal(isolated.WslEnv, undefined);
  assert.equal(isolated.node_options, undefined);
  assert.equal(isolated.Node_Path, undefined);
  assert.equal(isolated.pythonstartup, undefined);
  assert.equal(isolated.PYTHONPATH, undefined);
  assert.equal(isolated.bash_env, undefined);
  assert.equal(isolated.Env, undefined);
  assert.equal(isolated.KEEP_ME, 'ok');
  for (const name of ['NODE_OPTIONS', 'NODE_PATH', 'PYTHONSTARTUP', 'PYTHONPATH']) {
    const idx = WSL_ISOLATION_UNSET_ARGS.indexOf(name);
    assert.ok(idx > 0 && WSL_ISOLATION_UNSET_ARGS[idx - 1] === '-u', `WSL_ISOLATION_UNSET_ARGS must unset ${name}`);
  }

  let capturedScanArgs = null;
  await scanWslDistro('Ubuntu', {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, args) => {
      capturedScanArgs = args;
      return { code: 0, stdout: '[]', stderr: '', aborted: false };
    },
  });
  assert.ok(Array.isArray(capturedScanArgs));
  assert.ok(
    capturedScanArgs.includes('NODE_OPTIONS') &&
      capturedScanArgs[capturedScanArgs.indexOf('NODE_OPTIONS') - 1] === '-u',
    'scanWslDistro must unset NODE_OPTIONS'
  );

  if (process.platform === 'win32') return;

  // 3. Leading executable, pipx, volta, and bun non-existent subdir ancestor guards
  const leadingRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude(`PATH="/usr/bin:$PATH" '/mnt/c/tools/custom-updater' upgrade`)],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(leadingRes.status, 2);
  assert.match(leadingRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const pipxRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export PIPX_HOME=/mnt/c/Users/dev/pipx\n${buildWslPackageInstallPrelude('pipx upgrade aider-chat', { owner: 'pipx' })}`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(pipxRes.status, 2);
  assert.match(pipxRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const voltaRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export VOLTA_HOME=/mnt/c/Users/dev/volta\n${buildWslPackageInstallPrelude('volta install @openai/codex@latest', { owner: 'volta' })}`],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(voltaRes.status, 2);
  assert.match(voltaRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // Bun non-existent subdir under symlinked .bun -> /mnt/c/... is still rejected
  const bunHome = path.join(sb.root, 'bun-home');
  fs.mkdirSync(bunHome, { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/bun-root', path.join(bunHome, '.bun'));
  const bunNonExistRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('bun add -g @openai/codex@latest', { owner: 'bun' })],
    { env: { HOME: bunHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(bunNonExistRes.status, 2);
  assert.match(bunNonExistRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
});

test('#638 R13: sync mount guard, cleanup mount boundary, HM_OFFLINE isolation, npm logs-dir, per-manager install guard, and interactive early-exit detection', async (t) => {
  const sb = makeSandbox(t);

  // P1#1 & P1#2: POSIX/WSL mount table checks for assertSafeProjectPath and cleanLeftoverArtifacts
  if (process.platform !== 'win32') {
    const { assertSafeProjectPath } = await import('../../src/sync/drift-store.js');
    const projRoot = path.join(sb.root, 'proj');
    const ghDir = path.join(projRoot, '.github');
    const cursorDir = path.join(projRoot, '.cursor');
    fs.mkdirSync(ghDir, { recursive: true });
    fs.mkdirSync(cursorDir, { recursive: true });
    const ghMounts = `C:\\\\WinGithub ${fs.realpathSync(ghDir)} 9p rw,aname=drvfs 0 0\n`;
    const blockedSync = assertSafeProjectPath(projRoot, '.github/copilot-instructions.md', {
      allowLeafSymlinkInsideRoot: false,
      isWsl: true,
      mountsText: ghMounts,
    });
    assert.equal(blockedSync.ok, false);
    assert.equal(blockedSync.reason, 'wsl-windows-mount');
    const allowedSiblingSync = assertSafeProjectPath(projRoot, '.cursor/rules.md', {
      allowLeafSymlinkInsideRoot: false,
      isWsl: true,
      mountsText: ghMounts,
    });
    assert.equal(allowedSiblingSync.ok, true);

    const { cleanLeftoverArtifacts } = await import('../../src/updater.js');
    const brokenDir = path.join(sb.root, 'codex.broken-999');
    const mountedSub = path.join(brokenDir, 'win-sub');
    const canary = path.join(mountedSub, 'keep.txt');
    fs.mkdirSync(mountedSub, { recursive: true });
    fs.writeFileSync(canary, 'do-not-delete');
    const cleanMounts = `C:\\\\WinSub ${fs.realpathSync(mountedSub)} drvfs rw 0 0\n`;
    const cleanRes = cleanLeftoverArtifacts(
      [{ path: brokenDir, name: 'codex.broken-999', type: 'broken-dir', isDirectory: true, sizeBytes: 13 }],
      { includeDirs: true, isWsl: true, mountsText: cleanMounts }
    );
    assert.equal(cleanRes.removedCount, 0);
    assert.equal(cleanRes.errors.length, 1);
    assert.equal(cleanRes.errors[0].code, 'EACCES');
    assert.equal(fs.existsSync(canary), true, 'canary inside Windows mount must never be deleted by cleanLeftoverArtifacts');
  }

  // P1#3: Windows HM_OFFLINE=0 via WSLENV never overrides distro offlineMode: true
  const envNoHostOffline = buildIsolatedWslEnv({ WSLENV: 'HM_OFFLINE/u:KEEP_VAR/u', HM_OFFLINE: '0' }, { offline: false });
  assert.equal(envNoHostOffline.WSLENV, 'KEEP_VAR/u');
  assert.equal(envNoHostOffline.HM_OFFLINE, undefined);
  const envExplicitOffline = buildIsolatedWslEnv({ WSLENV: 'HM_OFFLINE/u', HM_OFFLINE: '0' }, { offline: true });
  assert.equal(envExplicitOffline.WSLENV, undefined);
  assert.equal(envExplicitOffline.HM_OFFLINE, '1');
  const hmOffIdx = WSL_ISOLATION_UNSET_ARGS.indexOf('HM_OFFLINE');
  assert.ok(hmOffIdx > 0 && WSL_ISOLATION_UNSET_ARGS[hmOffIdx - 1] === '-u');

  if (process.platform === 'win32') return;

  // P1#3 live check: readWslDistroConfig strips Windows host HM_OFFLINE=0 BEFORE starting WSL so distro offlineMode: true holds
  const { captureSubprocess } = await import('../../src/subprocess.js');
  const offHome = path.join(sb.root, 'offline-home');
  fs.mkdirSync(path.join(offHome, '.config', 'harness-mgr'), { recursive: true });
  fs.writeFileSync(path.join(offHome, '.config', 'harness-mgr', 'config.json'), JSON.stringify({ offlineMode: true }));
  const offCfg = await readWslDistroConfig('Ubuntu', {
    wslExe: 'env',
    env: { HOME: offHome, PATH: '/usr/bin:/bin', HM_OFFLINE: '0', WSLENV: 'HM_OFFLINE/u' },
    execCapture: (_exe, args, opts) => {
      assert.equal(opts.env?.HM_OFFLINE, undefined, 'Windows HM_OFFLINE=0 must be stripped before starting WSL');
      assert.equal(opts.env?.WSLENV, undefined, 'Windows WSLENV HM_OFFLINE entry must be scrubbed before starting WSL');
      const envIdx = args.indexOf('env');
      return captureSubprocess('env', args.slice(envIdx + 1), {
        ...opts,
        timeoutMs: GUEST_FIXTURE_TIMEOUT_MS,
        env: { ...opts.env, HOME: offHome, PATH: '/usr/bin:/bin' },
      });
    },
  });
  assert.equal(offCfg.ok, true);
  assert.equal(offCfg.offlineMode, true, 'distro config offlineMode: true must not be disabled by Windows HM_OFFLINE=0');

  // P1#4: npm config get logs-dir catches env-expanded Windows logs-dir for both unpinned and pinned installs
  const logsBin = path.join(sb.root, 'logs-npm-bin');
  fs.mkdirSync(logsBin, { recursive: true });
  fs.writeFileSync(path.join(logsBin, 'node'), '#!/bin/sh\nexec "$@"\n', { mode: 0o755 });
  fs.writeFileSync(
    path.join(logsBin, 'npm'),
    `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "logs-dir" ]; then echo "/mnt/c/Users/dev/npm-logs"; exit 0; fi\nif [ "$1" = "root" ]; then echo "${sb.root}/lib/node_modules"; exit 0; fi\necho "${sb.root}/safe-npm"\n`,
    { mode: 0o755 }
  );
  const unpinnedLogsRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' })],
    { env: { HOME: sb.root, PATH: `${logsBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(unpinnedLogsRes.status, 2);
  assert.match(unpinnedLogsRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const pinnedLogsCmd = `PATH='${logsBin}':"$PATH" '${logsBin}/node' '${logsBin}/npm' install -g --prefix '${sb.root}' @openai/codex@latest`;
  const pinnedLogsRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude(pinnedLogsCmd, { owner: 'npm' })],
    { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(pinnedLogsRes.status, 2);
  assert.match(pinnedLogsRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P2#1: per-manager bridged install guard checks ONLY npm (a broken pnpm on PATH does not block an npm install)
  const { enforceBridgedWslInstallGuard } = await import('../../src/cli/wsl-bridge.js');
  const isolatedPkgBin = path.join(sb.root, 'isolated-pkg-bin');
  fs.mkdirSync(isolatedPkgBin, { recursive: true });
  fs.writeFileSync(
    path.join(isolatedPkgBin, 'npm'),
    `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "logs-dir" ]; then echo "null"; exit 0; fi\necho "${sb.root}/npm-ok"\n`,
    { mode: 0o755 }
  );
  fs.writeFileSync(path.join(isolatedPkgBin, 'node'), '#!/bin/sh\necho v26.0.0\n', { mode: 0o755 });
  fs.writeFileSync(path.join(isolatedPkgBin, 'pnpm'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const npmWithBrokenPnpm = await enforceBridgedWslInstallGuard(
    { cmd: 'npm', args: ['install', '-g', 'ccusage'] },
    () => {},
    { env: { HOME: sb.root, PATH: `${isolatedPkgBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' } }
  );
  assert.equal(npmWithBrokenPnpm, null, 'broken pnpm must not block a bridged npm install');
  const pnpmBlocked = await enforceBridgedWslInstallGuard(
    { cmd: 'pnpm', args: ['add', '-g', 'ccusage'] },
    () => {},
    { env: { HOME: sb.root, PATH: `${isolatedPkgBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' } }
  );
  assert.ok(pnpmBlocked && pnpmBlocked.ok === false, 'broken pnpm must still fail closed for a pnpm install');

  // P2#2: online interactive and piped bridge invocations NEVER run login profiles (--noprofile --norc -c)
  const interactiveArgs = buildWslBridgeSpawnArgs('Ubuntu', ['backup', 'create'], {
    offline: false,
    piped: false,
    hostBinPath: '',
    cmdName: 'backup',
  });
  assert.ok(interactiveArgs.includes('--noprofile'), 'online interactive bridge must skip login profiles');
  assert.ok(interactiveArgs.includes('--norc'), 'online interactive bridge must skip rc files');
  assert.equal(interactiveArgs.includes('-lc'), false, 'online interactive bridge must never use bash -lc');
  const fakeEarlyHome = path.join(sb.root, 'early-exit-home');
  const profileTouched = path.join(sb.root, 'profile-touched');
  fs.mkdirSync(fakeEarlyHome, { recursive: true });
  fs.writeFileSync(path.join(fakeEarlyHome, '.bash_profile'), `echo RAN > "${profileTouched}"\nexit 0\n`);
  const bashStartIdx = interactiveArgs.indexOf('bash');
  spawnSync(
    'bash',
    interactiveArgs.slice(bashStartIdx + 1),
    { env: { HOME: fakeEarlyHome, PATH: '/usr/bin:/bin' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(fs.existsSync(profileTouched), false, 'guest .bash_profile must never run before WSL isolation checks');
});

test('#638 R14: rule/skill mount guard, backup subdirs, current CLI precedence, Go env guard, LD_* stripping, unreadable /proc/mounts fail-closed, and concise command echo', async (t) => {
  const sb = makeSandbox(t);

  // P1#5: LD_PRELOAD / LD_LIBRARY_PATH / LD_AUDIT stripped from both WSLENV and Windows child env
  const isoLoader = buildIsolatedWslEnv({
    WSLENV: 'LD_PRELOAD/p:LD_LIBRARY_PATH/p:LD_AUDIT/p:SAFE_VAR/u',
    ld_preload: '/mnt/c/evil.so',
    LD_LIBRARY_PATH: '/mnt/c/libs',
    Ld_Audit: '/mnt/c/audit.so',
  });
  assert.equal(isoLoader.WSLENV, 'SAFE_VAR/u');
  assert.equal(isoLoader.ld_preload, undefined);
  assert.equal(isoLoader.LD_LIBRARY_PATH, undefined);
  assert.equal(isoLoader.Ld_Audit, undefined);
  for (const name of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT']) {
    const idx = WSL_ISOLATION_UNSET_ARGS.indexOf(name);
    assert.ok(idx > 0 && WSL_ISOLATION_UNSET_ARGS[idx - 1] === '-u', `WSL_ISOLATION_UNSET_ARGS must unset ${name}`);
  }

  // P1#6: unreadable /proc/mounts fails closed in WSL mode (refuses deletion)
  const { isPathOrSubtreeWindowsMountInWsl, removeArtifactCheckedSync } = await import('../../src/checked-removal.js');
  const missingMountsPath = path.join(sb.root, 'no-such-proc-mounts');
  const canaryFile = path.join(sb.root, 'safe-looking.old');
  fs.writeFileSync(canaryFile, 'keep');
  assert.equal(
    isPathOrSubtreeWindowsMountInWsl(canaryFile, { isWsl: true, mountsPath: missingMountsPath }),
    true,
    'unreadable /proc/mounts must fail closed in WSL mode'
  );
  assert.throws(
    () => removeArtifactCheckedSync(canaryFile, { isDirectory: false, isWsl: true, mountsPath: missingMountsPath }),
    (err) => err?.code === 'EACCES'
  );

  // P2#2: WSL install/update stream printer replaces the huge bash prelude echo with the short package command
  const { logs } = await captureConsole(async () => {
    await runWslInstallCommand(createCliContext(parseCliArgs(['install', 'codex', '--wsl', 'Ubuntu'])), {
      isWin: true,
      env: {},
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      runWslPreMutationBackup: null,
      scanWslDistro: async () => ({ scanned: true, harnesses: [] }),
      updateWslHarness: async (item, onLine) => {
        onLine('$ C:\\Windows\\System32\\wsl.exe -d Ubuntu --exec env ... bash -lc <200-line-prelude>', false, { isCommandEcho: true });
        onLine('added 1 package', false);
        return { ok: true, code: 0 };
      },
      verifyInstall: false,
    });
  });
  const combinedLogs = logs.join('\n');
  assert.match(combinedLogs, /\$ npm install -g @openai\/codex@latest/);
  assert.doesNotMatch(combinedLogs, /200-line-prelude/);
  assert.match(combinedLogs, /added 1 package/);

  if (process.platform === 'win32') return;

  // P1#1: applyFrontmatterToggle and applySkillSplit reject Windows-backed bind mounts BEFORE backup or write
  const { planCursorRuleLazyLoad, applyFrontmatterToggle } = await import('../../src/ecosystem/lazy-load-toggles.js');
  const { planSkillSplit, applySkillSplit } = await import('../../src/ecosystem/skill-split.js');
  const cursorRulesDir = path.join(sb.root, 'proj-rules', '.cursor', 'rules');
  fs.mkdirSync(cursorRulesDir, { recursive: true });
  const mdcPath = path.join(cursorRulesDir, 'ts-style.mdc');
  const mdcOrig = '---\ndescription: TS style\nalwaysApply: true\n---\nUse strict types.\n';
  fs.writeFileSync(mdcPath, mdcOrig);
  const mdcPlan = planCursorRuleLazyLoad(mdcPath, { glob: '**/*.ts' });
  assert.equal(mdcPlan.status, 'planned');
  let ruleBackupCalled = false;
  const mdcMounts = `C:\\\\Rules ${fs.realpathSync(cursorRulesDir)} 9p rw,aname=drvfs 0 0\n`;
  const mdcApply = await applyFrontmatterToggle(mdcPlan, {
    isWsl: true,
    mountsText: mdcMounts,
    invokeBackup: async () => {
      ruleBackupCalled = true;
      return { ok: true, backupId: 'b1' };
    },
  });
  assert.equal(mdcApply.ok, false);
  assert.equal(ruleBackupCalled, false, 'backup must not run when resolved rule file is on a Windows mount');
  assert.equal(fs.readFileSync(mdcPath, 'utf8'), mdcOrig);

  const skillDir = path.join(sb.root, 'proj-skill', 'big-skill');
  fs.mkdirSync(skillDir, { recursive: true });
  const skillPath = path.join(skillDir, 'SKILL.md');
  const bigBody = Array.from({ length: 45 }, (_, i) => `Line ${i + 1} of reference notes.`).join('\n');
  const skillOrig = `---\nname: big-skill\ndescription: Test skill\n---\n# Big Skill\n\n## Reference Examples\n\n${bigBody}\n`;
  fs.writeFileSync(skillPath, skillOrig);
  const splitPlan = planSkillSplit(skillPath, { maxBodyLines: 10 });
  assert.equal(splitPlan.status, 'planned');
  let splitBackupCalled = false;
  const skillMounts = `C:\\\\Skill ${fs.realpathSync(skillDir)} drvfs rw 0 0\n`;
  const splitApply = await applySkillSplit(splitPlan, {
    isWsl: true,
    mountsText: skillMounts,
    invokeBackup: async () => {
      splitBackupCalled = true;
      return { ok: true, backupId: 'b2' };
    },
  });
  assert.equal(splitApply.ok, false);
  assert.equal(splitBackupCalled, false, 'backup must not run when resolved SKILL.md is on a Windows mount');
  assert.equal(fs.readFileSync(skillPath, 'utf8'), skillOrig);

  // P1#2: WSL_NATIVE_PATH_PRELUDE rejects backups/blobs symlinked to Windows
  const bakHome = path.join(sb.root, 'bak-home');
  const bakDir = path.join(bakHome, '.config', 'harness-mgr', 'backups');
  fs.mkdirSync(bakDir, { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/win-blobs', path.join(bakDir, 'blobs'));
  const bakSubRes = spawnSync('bash', ['--noprofile', '--norc', '-c', WSL_NATIVE_PATH_PRELUDE], {
    env: { HOME: bakHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(bakSubRes.status, 2);
  assert.match(bakSubRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#3: launcher prefers current host bin/hm.js over an older guest hm on PATH, and refuses unverified old guest hm
  const prefDir = path.join(sb.root, 'pref-bin');
  const fakeHostBin = path.join(sb.root, 'current-hm.js');
  fs.mkdirSync(prefDir, { recursive: true });
  fs.writeFileSync(fakeHostBin, 'console.log("CURRENT_HOST_HM");\n');
  fs.writeFileSync(path.join(prefDir, 'node'), '#!/bin/sh\nif [ "$1" = "--version" ]; then echo "v26.0.0"; exit 0; fi\nprintf "NODE_EXEC:%s\\n" "$1"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(prefDir, 'hm'), '#!/bin/sh\necho "OLD_GUEST_HM"\n', { mode: 0o755 });
  fs.writeFileSync(path.join(prefDir, 'wslpath'), `#!/bin/sh\necho "${fakeHostBin}"\n`, { mode: 0o755 });
  const prefArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], {
    offline: true,
    hostBinPath: 'C:\\hm\\bin\\hm.js',
    piped: true,
    cmdName: 'hooks',
  });
  const prefRes = runBridgeLauncher(prefArgs, {
    env: { HOME: sb.root, PATH: `${prefDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(prefRes.status, 0);
  assert.match(prefRes.stdout, /NODE_EXEC:.*current-hm\.js/, 'must prefer current host bin/hm.js over older guest hm');

  // If host bin is unreachable, older guest hm lacking enforceBridgedWslInstallGuard is refused (exit 127)
  fs.writeFileSync(path.join(prefDir, 'wslpath'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const oldGuestRes = runBridgeLauncher(prefArgs, {
    env: { HOME: sb.root, PATH: `${prefDir}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
    encoding: 'utf8',
    timeout: 15000,
  });
  assert.equal(oldGuestRes.status, 127, 'must refuse outdated guest hm when host bin is unreachable');
  assert.match(oldGuestRes.stderr, new RegExp(WSL_BRIDGE_UNAVAILABLE_SENTINEL));

  // P1#4: Go install guard checks effective go env GOBIN, default GOPATH/bin, GOCACHE, and GOMODCACHE
  const badGoBin = path.join(sb.root, 'bad-go-bin');
  fs.mkdirSync(badGoBin, { recursive: true });
  fs.writeFileSync(
    path.join(badGoBin, 'go'),
    `#!/bin/sh\nif [ "$1" = "env" ] && [ "$2" = "GOBIN" ]; then echo "/mnt/c/Users/dev/go/bin"; exit 0; fi\necho "${sb.root}/go-ok"\n`,
    { mode: 0o755 }
  );
  const goGobinRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('go install golang.org/x/tools/gopls@latest', { owner: 'go' })],
    { env: { HOME: sb.root, PATH: `${badGoBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(goGobinRes.status, 2);
  assert.match(goGobinRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // Empty GOBIN falls back to <first GOPATH>/bin, which is also checked
  fs.writeFileSync(
    path.join(badGoBin, 'go'),
    `#!/bin/sh\nif [ "$1" = "env" ] && [ "$2" = "GOBIN" ]; then echo ""; exit 0; fi\nif [ "$1" = "env" ] && [ "$2" = "GOPATH" ]; then echo "/mnt/c/Users/dev/gopath:${sb.root}/go2"; exit 0; fi\necho "${sb.root}/go-ok"\n`,
    { mode: 0o755 }
  );
  const goDefaultBinRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('go install golang.org/x/tools/gopls@latest', { owner: 'go' })],
    { env: { HOME: sb.root, PATH: `${badGoBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(goDefaultBinRes.status, 2);
  assert.match(goDefaultBinRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
});

test('#638 R15: Cargo install root/config guard, pipx active home & environment guard, and missing backup ancestor check', async (t) => {
  const sb = makeSandbox(t);
  if (process.platform === 'win32') return;

  // P1#1: Cargo config.toml [install] root pointing to Windows mount is rejected
  const cargoHome = path.join(sb.root, 'cargo-home');
  fs.mkdirSync(path.join(cargoHome, '.cargo'), { recursive: true });
  fs.writeFileSync(path.join(cargoHome, '.cargo', 'config.toml'), '[install]\nroot = "/mnt/c/Users/dev/cargo-root"\n');
  const cargoCfgRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' })],
    { env: { HOME: cargoHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(cargoCfgRes.status, 2);
  assert.match(cargoCfgRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const { enforceBridgedWslInstallGuard } = await import('../../src/cli/wsl-bridge.js');
  const bridgedCargo = await enforceBridgedWslInstallGuard(
    { cmd: 'cargo', args: ['install', 'ripgrep'] },
    () => {},
    { env: { HOME: cargoHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' } }
  );
  assert.ok(bridgedCargo && bridgedCargo.ok === false, 'bridged cargo install must reject Windows [install].root');

  // P1#2: pipx checks modern ~/.local/share/pipx AND queries `pipx environment --value`
  const pipxShareHome = path.join(sb.root, 'pipx-share-home');
  fs.mkdirSync(path.join(pipxShareHome, '.local', 'share'), { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/win-pipx', path.join(pipxShareHome, '.local', 'share', 'pipx'));
  const pipxShareRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('pipx upgrade aider-chat', { owner: 'pipx' })],
    { env: { HOME: pipxShareHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(pipxShareRes.status, 2);
  assert.match(pipxShareRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const fakePipxBin = path.join(sb.root, 'fake-pipx-bin');
  fs.mkdirSync(fakePipxBin, { recursive: true });
  fs.writeFileSync(
    path.join(fakePipxBin, 'pipx'),
    `#!/bin/sh\nif [ "$1" = "environment" ] && [ "$2" = "--value" ] && [ "$3" = "PIPX_HOME" ]; then echo "/mnt/c/Users/dev/pipx-env"; exit 0; fi\necho "${sb.root}/pipx-ok"\n`,
    { mode: 0o755 }
  );
  const pipxEnvRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('pipx upgrade aider-chat', { owner: 'pipx' })],
    { env: { HOME: sb.root, PATH: `${fakePipxBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(pipxEnvRes.status, 2);
  assert.match(pipxEnvRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P2#1: missing backup parentDir under a symlinked/mounted Windows ancestor is refused BEFORE mkdirSync
  const { isPathOrSubtreeWindowsMountInWsl } = await import('../../src/checked-removal.js');
  const winMountBase = path.join(sb.root, 'win-mounted-parent');
  fs.mkdirSync(winMountBase, { recursive: true });
  const missingCfgParent = path.join(winMountBase, 'new-config-dir');
  const missingStore = path.join(missingCfgParent, 'backups');
  const mountTable = `C:\\\\WinBase ${fs.realpathSync(winMountBase)} 9p rw,aname=drvfs 0 0\n`;
  assert.equal(
    isPathOrSubtreeWindowsMountInWsl(missingCfgParent, { isWsl: true, mountsText: mountTable, checkSubtree: false }),
    true,
    'missing parentDir under a Windows mount must be detected through its nearest existing ancestor'
  );
  assert.equal(
    isPathOrSubtreeWindowsMountInWsl(missingStore, { isWsl: true, mountsText: mountTable, checkSubtree: false }),
    true,
    'missing backup store under a Windows mount must be detected through its nearest existing ancestor'
  );
  const symToWin = path.join(sb.root, 'sym-to-win');
  fs.symlinkSync('/mnt/c/Users/dev', symToWin);
  assert.equal(
    isPathOrSubtreeWindowsMountInWsl(path.join(symToWin, 'new-cfg', 'backups'), { isWsl: true, mountsText: '', checkSubtree: false }),
    true,
    'missing backup path under a symlink to /mnt/c must be rejected before creating directories'
  );
  assert.equal(fs.existsSync(missingCfgParent), false, 'parentDir must never be created on a Windows mount');
});

test('#638 R16: restore target mount guard, Cargo dotted/relative/inline TOML keys, Go GOTMPDIR/TMPDIR, and same-device Linux bind mounts', async (t) => {
  const sb = makeSandbox(t);
  if (process.platform === 'win32') return;

  // P1#1: inspectRestorePath refuses restoring onto a Windows-backed bind mount subdir (e.g. ~/.hermes/memories)
  const { inspectRestorePath } = await import('../../src/backup-restore-path.js');
  const hermesRoot = path.join(sb.root, 'hermes');
  const memDir = path.join(hermesRoot, 'memories');
  fs.mkdirSync(memDir, { recursive: true });
  const memFile = path.join(memDir, 'MEMORY.md');
  fs.writeFileSync(memFile, 'original');
  const memMounts = `C:\\\\WinMem ${fs.realpathSync(memDir)} drvfs rw 0 0\n`;
  assert.throws(
    () => inspectRestorePath(hermesRoot, memFile, false, fs.realpathSync(hermesRoot), new Map(), { isWsl: true, mountsText: memMounts }),
    (err) => err?.code === 'EACCES'
  );

  // P1#2: Cargo dotted TOML key (`install.root`), config-relative path, and inline table (`install = { root = ... }`)
  const dotCargoHome = path.join(sb.root, 'dot-cargo-home');
  fs.mkdirSync(path.join(dotCargoHome, '.cargo'), { recursive: true });
  fs.writeFileSync(path.join(dotCargoHome, '.cargo', 'config.toml'), 'install.root = "/mnt/c/Users/dev/cargo-dot"\n');
  const dotRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' })],
    { env: { HOME: dotCargoHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(dotRes.status, 2);
  assert.match(dotRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  const relCargoProj = path.join(sb.root, 'rel-cargo-proj');
  fs.mkdirSync(path.join(relCargoProj, '.cargo'), { recursive: true });
  fs.symlinkSync('/mnt/c/Users/dev/cargo-rel-target', path.join(sb.root, 'win-cargo-rel'));
  fs.writeFileSync(path.join(relCargoProj, '.cargo', 'config.toml'), 'install = { root = "../win-cargo-rel" }\n');
  const relRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' })],
    { env: { HOME: relCargoProj, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(relRes.status, 2);
  assert.match(relRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#3: Go GOTMPDIR and TMPDIR fallback pointing to Windows mounts are rejected
  const goTmpBin = path.join(sb.root, 'go-tmp-bin');
  fs.mkdirSync(goTmpBin, { recursive: true });
  fs.writeFileSync(
    path.join(goTmpBin, 'go'),
    `#!/bin/sh\nif [ "$1" = "env" ] && [ "$2" = "GOTMPDIR" ]; then echo "/mnt/c/Users/dev/go-tmp"; exit 0; fi\necho "${sb.root}/go-ok"\n`,
    { mode: 0o755 }
  );
  const goTmpRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('go install golang.org/x/tools/gopls@latest', { owner: 'go' })],
    { env: { HOME: sb.root, PATH: `${goTmpBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(goTmpRes.status, 2);
  assert.match(goTmpRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  fs.writeFileSync(
    path.join(goTmpBin, 'go'),
    `#!/bin/sh\nif [ "$1" = "env" ] && [ "$2" = "GOTMPDIR" ]; then echo ""; exit 0; fi\necho "${sb.root}/go-ok"\n`,
    { mode: 0o755 }
  );
  const goFallbackTmpRes = spawnSync(
    'bash',
    ['--noprofile', '--norc', '-c', `export TMPDIR=/mnt/c/Users/dev/win-tmp\n${buildWslPackageInstallPrelude('go install golang.org/x/tools/gopls@latest', { owner: 'go' })}`],
    { env: { HOME: sb.root, PATH: `${goTmpBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
  );
  assert.equal(goFallbackTmpRes.status, 2);
  assert.match(goFallbackTmpRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

  // P1#4: same-device native Linux ext4 bind mount inside a .broken-* dir is rejected BEFORE deleting any entry
  const { hasDescendantOrSelfLinuxMount, removeArtifactCheckedSync } = await import('../../src/checked-removal.js');
  const brokenNative = path.join(sb.root, 'claude.broken-42');
  const bindMountDir = path.join(brokenNative, 'native-bind');
  const bindCanary = path.join(bindMountDir, 'precious.txt');
  fs.mkdirSync(bindMountDir, { recursive: true });
  fs.writeFileSync(bindCanary, 'keep-me');
  const ext4BindMounts = `/dev/sdc ${fs.realpathSync(bindMountDir)} ext4 rw,relatime 0 0\n`;
  assert.equal(hasDescendantOrSelfLinuxMount(brokenNative, { isWsl: true, mountsText: ext4BindMounts }), true);
  assert.throws(
    () => removeArtifactCheckedSync(brokenNative, { isDirectory: true, isWsl: true, mountsText: ext4BindMounts }),
    (err) => err?.code === 'EXDEV'
  );
  assert.equal(fs.existsSync(bindCanary), true, 'file inside same-device native bind mount must never be deleted');
});

test('#638 R17: export descendant mount guard, auth-perms WSL mount guard, --cd / before login profiles, Homebrew destinations, Cargo root/bin, and NODE_V8_COVERAGE stripping', async (t) => {
  const sb = makeSandbox(t);

  // P1#1: exportBackupSnapshot rejects Windows-backed descendant bind mount (dest/home) BEFORE writing any file
  if (process.platform !== 'win32') {
    const { createBackupSnapshot, exportBackupSnapshot } = await import('../../src/backup.js');
    const bakHome = path.join(sb.root, 'bak-home');
    const bakStore = path.join(sb.root, 'bak-store');
    const codexDir = path.join(bakHome, '.codex');
    fs.mkdirSync(codexDir, { recursive: true });
    fs.writeFileSync(path.join(codexDir, 'config.toml'), 'model = "o3"\n');
    const snap = createBackupSnapshot({
      homeDir: bakHome,
      storeDir: bakStore,
      configDir: path.join(bakHome, '.config', 'harness-mgr'),
      trigger: 'manual',
      note: 'r17-export',
    });
    assert.equal(snap.ok, true);
    const expDest = path.join(sb.root, 'export-dest');
    const expHomeMount = path.join(expDest, 'home');
    fs.mkdirSync(expHomeMount, { recursive: true });
    const expMountsText = `drvfs ${fs.realpathSync(expHomeMount)} 9p rw,aname=drvfs 0 0\n`;
    const expRes = exportBackupSnapshot(snap.snapshot.id, expDest, {
      homeDir: bakHome,
      storeDir: bakStore,
      configDir: path.join(bakHome, '.config', 'harness-mgr'),
      isWsl: true,
      mountsText: expMountsText,
    });
    assert.equal(expRes.ok, false);
    assert.equal(expRes.code, 'EACCES');
    assert.equal(fs.existsSync(path.join(expDest, 'manifest.json')), false, 'must not write manifest when dest/home is a Windows mount');
    assert.equal(fs.existsSync(path.join(expHomeMount, '.codex', 'config.toml')), false, 'must not write snapshot files into Windows-backed dest/home');

    // P1#2: auth-perms fixer refuses to chmod a Windows-backed credential file mount at BOTH plan and apply time
    const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
    const authHome = path.join(sb.root, 'auth-home');
    const authCodexDir = path.join(authHome, '.codex');
    fs.mkdirSync(authCodexDir, { recursive: true });
    const authFile = path.join(authCodexDir, 'auth.json');
    fs.writeFileSync(authFile, '{"token":"test-only"}\n', { mode: 0o644 });
    const authMounts = `drvfs ${fs.realpathSync(authFile)} 9p rw,aname=drvfs 0 0\n`;
    const authItem = { kind: 'auth-perms', key: `auth-perms:codex:${authFile}`, path: authFile, title: 'Codex CLI auth permissions' };
    const authPlanBlocked = await planDoctorFix(authItem, { platform: 'linux', isWsl: true, mountsText: authMounts });
    assert.equal(authPlanBlocked.ok, false);
    assert.match(authPlanBlocked.error || '', /Windows-backed WSL mount/);
    // Exercise apply-time mount check with a genuinely planned fix where the mount appears only at apply time
    const authPlanOk = await planDoctorFix(authItem, { platform: 'linux', isWsl: true, mountsText: '/dev/sda / ext4 rw 0 0\n' });
    assert.equal(authPlanOk.ok, true);
    assert.equal(authPlanOk.status, 'planned');
    const authApply = await applyDoctorFix(authPlanOk, { platform: 'linux', isWsl: true, mountsText: authMounts });
    assert.equal(authApply.ok, false);
    assert.match(authApply.error || '', /Windows-backed WSL mount/);
    assert.equal(fs.statSync(authFile).mode & 0o777, 0o644, 'Windows-backed auth.json permissions must remain untouched');
  }
  if (process.platform !== 'win32') {
    const authSymHome = path.join(sb.root, 'auth-sym-home');
    fs.mkdirSync(path.join(authSymHome, '.codex'), { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/.codex/auth.json', path.join(authSymHome, '.codex', 'auth.json'));
    const authPreludeRes = spawnSync('bash', ['--noprofile', '--norc', '-c', WSL_NATIVE_PATH_PRELUDE], {
      env: { HOME: authSymHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(authPreludeRes.status, 2);
    assert.match(authPreludeRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }

  // P1#3: Every WSL entrypoint passes `--cd /` BEFORE `--exec` so login profiles never start in a Windows checkout
  const bridgeOnlineArgs = buildWslBridgeSpawnArgs('Ubuntu', ['doctor'], { offline: false, hostBinPath: '' });
  assert.deepEqual(bridgeOnlineArgs.slice(0, 6), ['-d', 'Ubuntu', '--cd', '/', '--exec', 'env']);
  const bridgeOfflineArgs = buildWslBridgeSpawnArgs('Ubuntu', ['doctor'], { offline: true, hostBinPath: '' });
  assert.deepEqual(bridgeOfflineArgs.slice(0, 6), ['-d', 'Ubuntu', '--cd', '/', '--exec', 'env']);
  let scanCapturedArgs = null;
  await scanWslDistro('Ubuntu', {
    offline: false,
    skipCacheWrite: true,
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, args) => {
      scanCapturedArgs = args;
      return { code: 1, stdout: '', stderr: 'stub', timedOut: false, aborted: false, truncated: false };
    },
  });
  assert.deepEqual(scanCapturedArgs.slice(0, 6), ['-d', 'Ubuntu', '--cd', '/', '--exec', 'env']);
  assert.ok(scanCapturedArgs.includes('NODE_V8_COVERAGE'), 'scanWslDistro must unset NODE_V8_COVERAGE');
  const { updateWslHarness } = await import('../../src/updater.js');
  let updateCapturedArgs = null;
  await updateWslHarness(
    { id: 'codex', name: 'Codex', distro: 'Ubuntu', updateLabel: 'npm install -g @openai/codex@latest' },
    () => {},
    {
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      envUnsetArgs: WSL_ISOLATION_UNSET_ARGS,
      runCommand: async (_cmd, args) => {
        updateCapturedArgs = args;
        return { ok: true, code: 0 };
      },
    }
  );
  assert.deepEqual(updateCapturedArgs.slice(0, 6), ['-d', 'Ubuntu', '--cd', '/', '--exec', 'env']);

  // P1#4 & P1#5 & P1#6 POSIX bash runtime checks
  const brewEnvScrubbed = buildIsolatedWslEnv({
    WSLENV: 'HOMEBREW_CACHE/p:HOMEBREW_PREFIX/p:HOMEBREW_CELLAR/p:KEEP_OK',
  });
  assert.equal(brewEnvScrubbed.WSLENV, 'KEEP_OK');
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('HOMEBREW_CACHE'));

  // P1#6: NODE_V8_COVERAGE, NODE_COMPILE_CACHE, NODE_REDIRECT_WARNINGS, PYTHONPYCACHEPREFIX stripped from WSLENV, child env, and unset in WSL
  const covEnv = buildIsolatedWslEnv({
    WSLENV: 'NODE_V8_COVERAGE/p:NODE_COMPILE_CACHE/p:NODE_REDIRECT_WARNINGS/p:PYTHONPYCACHEPREFIX/p:KEEP_FLAG',
    NODE_V8_COVERAGE: 'C:\\coverage',
    NODE_COMPILE_CACHE: 'C:\\compile-cache',
    NODE_REDIRECT_WARNINGS: 'C:\\warnings.log',
    PYTHONPYCACHEPREFIX: 'C:\\pycache',
  });
  assert.equal(covEnv.WSLENV, 'KEEP_FLAG');
  assert.equal(covEnv.NODE_V8_COVERAGE, undefined);
  assert.equal(covEnv.NODE_COMPILE_CACHE, undefined);
  assert.equal(covEnv.NODE_REDIRECT_WARNINGS, undefined);
  assert.equal(covEnv.PYTHONPYCACHEPREFIX, undefined);
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('NODE_V8_COVERAGE'));
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('NODE_COMPILE_CACHE'));
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('NODE_REDIRECT_WARNINGS'));

  if (process.platform !== 'win32') {
    const brewFakeBin = path.join(sb.root, 'brew-fake-bin');
    fs.mkdirSync(brewFakeBin, { recursive: true });
    const brewOkDir = path.join(sb.root, 'linuxbrew-ok');
    fs.mkdirSync(path.join(brewOkDir, 'bin'), { recursive: true });
    fs.writeFileSync(
      path.join(brewFakeBin, 'brew'),
      `#!/bin/sh\ncase "$1" in\n  --prefix) echo "${brewOkDir}" ;;\n  --cellar) echo "${brewOkDir}/Cellar" ;;\n  --repository) echo "${brewOkDir}/Homebrew" ;;\n  --cache) echo "${'${HOMEBREW_CACHE:-/mnt/c/Users/dev/brew-cache}'}" ;;\nesac\n`,
      { mode: 0o755 }
    );
    const brewCacheRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('brew upgrade codex', { owner: 'homebrew' })],
      { env: { HOME: sb.root, PATH: `${brewFakeBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(brewCacheRes.status, 2);
    assert.match(brewCacheRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
    const brewProfileCacheRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `export HOMEBREW_CACHE=/mnt/c/Users/dev/shared-brew\n${buildWslPackageInstallPrelude('brew reinstall codex', { owner: 'homebrew' })}`],
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(brewProfileCacheRes.status, 2);
    assert.match(brewProfileCacheRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#5: Cargo selected install root's `bin` subdirectory is checked for CARGO_INSTALL_ROOT, config.toml, and CLI --root
    const cargoNativeRoot = path.join(sb.root, 'cargo-native-root');
    fs.mkdirSync(cargoNativeRoot, { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/cargo-bin', path.join(cargoNativeRoot, 'bin'));
    const cargoEnvBinRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' })],
      { env: { HOME: sb.root, CARGO_INSTALL_ROOT: cargoNativeRoot, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: GUEST_FIXTURE_TIMEOUT_MS }
    );
    assert.equal(cargoEnvBinRes.status, 2);
    assert.match(cargoEnvBinRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    const cargoCfgBinHome = path.join(sb.root, 'cargo-cfg-bin-home');
    fs.mkdirSync(path.join(cargoCfgBinHome, '.cargo'), { recursive: true });
    fs.writeFileSync(path.join(cargoCfgBinHome, '.cargo', 'config.toml'), `install.root = "${cargoNativeRoot}"\n`);
    const cargoCfgBinRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' })],
      { env: { HOME: cargoCfgBinHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: GUEST_FIXTURE_TIMEOUT_MS }
    );
    assert.equal(cargoCfgBinRes.status, 2);
    assert.match(cargoCfgBinRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    const cargoCliRootRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude(`cargo install --root '${cargoNativeRoot}' ripgrep`, { owner: 'cargo' })],
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(cargoCliRootRes.status, 2);
    assert.match(cargoCliRootRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    const covPreludeRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `export NODE_V8_COVERAGE=/mnt/c/coverage\n${WSL_NATIVE_PATH_PRELUDE}`],
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(covPreludeRes.status, 2);
    assert.match(covPreludeRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }
});

test('#638 R18: skill-duplicate mount guard, npm _cacache/_logs guard, pip cache guard, current backup precedence, import mount guard, and online override', async (t) => {
  const sb = makeSandbox(t);

  // P1#1 & P2#1 POSIX mount-table fixtures (simulated Linux /proc/mounts paths)
  if (process.platform !== 'win32') {
    const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
    const skRootA = path.join(sb.root, 'skills-a');
    const skRootB = path.join(sb.root, 'skills-b');
    const canonSkill = path.join(skRootA, 'my-skill');
    const dupSkill = path.join(skRootB, 'my-skill');
    for (const d of [canonSkill, dupSkill]) {
      fs.mkdirSync(path.join(d, 'assets'), { recursive: true });
      fs.writeFileSync(path.join(d, 'SKILL.md'), '# My Skill\n');
      fs.writeFileSync(path.join(d, 'assets', 'bin.dat'), Buffer.from([0, 1, 2, 3]));
    }
    const skPlan = await planDoctorFix(
      { kind: 'skill-duplicate', skill: { name: 'my-skill', paths: [canonSkill, dupSkill] } },
      { platform: 'linux', mode: 'remove', allowedSkillRoots: [skRootA, skRootB], canonicalDir: canonSkill }
    );
    assert.equal(skPlan.ok, true);
    assert.equal(skPlan.status, 'planned');
    const dupAssetsMount = `drvfs ${fs.realpathSync(path.join(dupSkill, 'assets'))} 9p rw,aname=drvfs 0 0\n`;
    const skApply = await applyDoctorFix(skPlan, {
      platform: 'linux',
      allowedSkillRoots: [skRootA, skRootB],
      isWsl: true,
      mountsText: dupAssetsMount,
    });
    assert.equal(skApply.ok, false);
    assert.match(skApply.error || '', /mounted filesystem/);
    assert.equal(fs.existsSync(path.join(dupSkill, 'assets', 'bin.dat')), true, 'companion file inside Windows mount must not be deleted');

    const { createBackupSnapshot, exportBackupSnapshot, importBackupSnapshot } = await import('../../src/backup.js');
    const impHome = path.join(sb.root, 'imp-home');
    const impStore = path.join(sb.root, 'imp-store');
    const impStore2 = path.join(sb.root, 'imp-store-2');
    fs.mkdirSync(path.join(impHome, '.codex'), { recursive: true });
    fs.writeFileSync(path.join(impHome, '.codex', 'config.toml'), 'model = "o3"\n');
    const impSnap = createBackupSnapshot({ homeDir: impHome, storeDir: impStore, configDir: path.join(impHome, '.config', 'harness-mgr'), trigger: 'manual', note: 'r18' });
    assert.equal(impSnap.ok, true);
    const impExportDir = path.join(sb.root, 'imp-export');
    const impExpRes = exportBackupSnapshot(impSnap.snapshot.id, impExportDir, { homeDir: impHome, storeDir: impStore, configDir: path.join(impHome, '.config', 'harness-mgr') });
    assert.equal(impExpRes.ok, true);
    const exportedToml = path.join(impExportDir, 'home', '.codex', 'config.toml');
    const impMounts = `drvfs ${fs.realpathSync(exportedToml)} 9p rw,aname=drvfs 0 0\n`;
    const impRes = importBackupSnapshot(impExportDir, {
      homeDir: impHome,
      storeDir: impStore2,
      configDir: path.join(impHome, '.config', 'harness-mgr'),
      isWsl: true,
      mountsText: impMounts,
    });
    assert.equal(impRes.ok, false);
    assert.equal(impRes.code, 'EACCES');
  }

  // P2#2: HM_OFFLINE=0 overriding saved offlineMode passes offline: false to scanWslDistro and updateWslHarness
  let seenScanOffline = null;
  let seenUpdateOffline = null;
  const parsedProbe = parseWslProbeOutput(
    '__HM_SECTION:HARNESSES__\ncodex\t/usr/local/bin/codex\tcodex 1.0.0\t/usr/local/lib/node_modules/@openai/codex/bin/codex.js\t1\n__HM_SECTION:END__\n',
    'Ubuntu'
  );
  await captureConsole(() =>
    runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'codex', '--wsl', 'Ubuntu', '--json'])), {
      isWin: true,
      env: { HM_OFFLINE: '0' },
      listDistros: makeFakeWslList(),
      recordWslActivity: null,
      loadWslDistroConfig: makeEmptyWslConfig(),
      readWslDistroConfig: async () => ({ ok: true, config: { offlineMode: false, pinnedVersions: {}, ignoredHarnesses: new Set() } }),
      runWslPreMutationBackup: async () => ({ ok: true, backupId: 'bak-r18', error: null }),
      scanWslDistro: async (_d, opts) => {
        seenScanOffline = opts.offline;
        return { distro: 'Ubuntu', scanned: true, harnesses: parsedProbe.harnesses.map((h) => ({ ...h })), lsps: [] };
      },
      checkLatestVersions: async (items) => { for (const it of items) it.latestVersion = '2.0.0'; },
      updateWslHarness: async (_h, _onLine, opts) => {
        seenUpdateOffline = opts.offline;
        return { ok: true, code: 0 };
      },
    })
  );
  assert.equal(seenScanOffline, false);
  assert.equal(seenUpdateOffline, false);

  if (process.platform !== 'win32') {
    // P1#2: native npm cache with Windows-symlinked `_cacache` or `_logs` is rejected (both unpinned and pinned prefix)
    const npmHome = path.join(sb.root, 'npm-sub-home');
    const npmCache = path.join(npmHome, '.npm');
    const npmBin = path.join(npmHome, 'bin');
    fs.mkdirSync(npmCache, { recursive: true });
    fs.mkdirSync(npmBin, { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/npm-cacache', path.join(npmCache, '_cacache'));
    fs.writeFileSync(
      path.join(npmBin, 'npm'),
      `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "cache" ]; then echo "${npmCache}"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then echo "${npmHome}/pfx"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "logs-dir" ]; then echo "undefined"; exit 0; fi\necho "${npmHome}/pfx/lib/node_modules"\n`,
      { mode: 0o755 }
    );
    const npmSubRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' })],
      { env: { HOME: npmHome, PATH: `${npmBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(npmSubRes.status, 2);
    assert.match(npmSubRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#3: pipx updates reject Windows-backed PIP_CACHE_DIR and pip.conf cache-dir
    assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('PIP_CACHE_DIR'));
    const pipEnvRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `export PIP_CACHE_DIR=/mnt/c/Users/dev/pip-cache\n${buildWslPackageInstallPrelude('pipx upgrade aider-chat', { owner: 'pipx' })}`],
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(pipEnvRes.status, 2);
    assert.match(pipEnvRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    const pipCfgHome = path.join(sb.root, 'pip-cfg-home');
    fs.mkdirSync(path.join(pipCfgHome, '.config', 'pip'), { recursive: true });
    fs.writeFileSync(path.join(pipCfgHome, '.config', 'pip', 'pip.conf'), '[global]\ncache-dir = /mnt/c/Users/dev/pip-conf-cache\n');
    const pipCfgRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('pipx upgrade aider-chat', { owner: 'pipx' })],
      { env: { HOME: pipCfgHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: GUEST_FIXTURE_TIMEOUT_MS }
    );
    assert.equal(pipCfgRes.status, 2);
    assert.match(pipCfgRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#4 & P2#4: pre-mutation backup prefers current host auto-backup.js over an older guest hm binary and refuses unisolated guest fallback
    const oldGuestRoot = path.join(sb.root, 'old-guest-hm');
    const oldGuestRan = path.join(sb.root, 'old-guest-ran');
    fs.mkdirSync(path.join(oldGuestRoot, 'bin'), { recursive: true });
    fs.mkdirSync(path.join(oldGuestRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(oldGuestRoot, 'bin', 'hm'), `#!/bin/sh\necho OLD_GUEST_RAN > "${oldGuestRan}"\nexit 99\n`, { mode: 0o755 });
    fs.writeFileSync(path.join(oldGuestRoot, 'src', 'auto-backup.js'), 'export function snapshotBeforeMutation() { throw new Error("OLD_GUEST_MOD"); }\n');
    fs.writeFileSync(path.join(oldGuestRoot, 'src', 'backup.js'), '// legacy backup without WSL mount guard\n');
    const bakIsoHome = path.join(sb.root, 'bak-iso-home');
    fs.mkdirSync(bakIsoHome, { recursive: true });
    // Without hostBinPath, legacy guest hm (lacking isPathOrSubtreeWindowsMountInWsl) must be refused (not run manual `hm backup create`)
    const refusedGuestBak = await runWslPreMutationBackup({
      distroName: 'Ubuntu',
      wslExe: 'C:\\Windows\\System32\\wsl.exe',
      action: 'update',
      harnessIds: ['claude'],
      hostBinPath: '',
      execCapture: async (_exe, args) => {
        const scriptIdx = args.indexOf('-c') + 1;
        assert.equal(args[scriptIdx], WSL_PRE_MUTATION_BACKUP_SCRIPT);
        return runCapturedBash(WSL_PRE_MUTATION_BACKUP_SCRIPT, args.slice(scriptIdx + 2), {
          env: { HOME: bakIsoHome, PATH: `${path.join(oldGuestRoot, 'bin')}:${path.dirname(process.execPath)}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' },
          timeoutMs: 15000,
        });
      },
    });
    assert.equal(refusedGuestBak.ok, false);
    assert.equal(fs.existsSync(oldGuestRan), false, 'legacy unisolated guest hm must never execute');
    assert.match(String(refusedGuestBak.error || ''), /Node\.js|unavailable|bridge/i);
  }
});

test('#638 R19: cache-prune mount guard, shell profile mount guard, Doctor runInstallerStep guard, npm scope mount guard, multi-hop symlink resolution, and bridge P2s', async (t) => {
  const sb = makeSandbox(t);

  // P1#1: pruneHarnessCacheSafe refuses a Windows-backed bind-mounted cache root or mounted subdir and deletes zero files
  if (process.platform !== 'win32') {
    const { pruneHarnessCacheSafe } = await import('../../src/cache-prune.js');
    const cacheHome = path.join(sb.root, 'cache-home');
    const ocCache = path.join(cacheHome, '.cache', 'opencode');
    const cacheCanary = path.join(ocCache, 'old.cache');
    fs.mkdirSync(ocCache, { recursive: true });
    fs.writeFileSync(cacheCanary, 'keep-windows-cache');
    const cacheMounts = `drvfs ${fs.realpathSync(ocCache)} 9p rw,aname=drvfs 0 0\n`;
    const pruneRes = pruneHarnessCacheSafe(
      { cacheDirs: [ocCache] },
      { homeDir: cacheHome, isWsl: true, mountsText: cacheMounts }
    );
    assert.equal(pruneRes.ok, false);
    assert.equal(pruneRes.removedCount, 0);
    assert.equal(fs.existsSync(cacheCanary), true, 'Windows-backed cache files must not be deleted');
  }

  // P1#2: addDirToUserPath refuses to open/append a shell profile on a Windows-backed WSL mount
  const { addDirToUserPath } = await import('../../src/updater.js');
  if (process.platform !== 'win32') {
    const profHome = path.join(sb.root, 'prof-home');
    fs.mkdirSync(profHome, { recursive: true });
    const bashrc = path.join(profHome, '.bashrc');
    fs.writeFileSync(bashrc, '# original\n', { mode: 0o644 });
    const profMounts = `drvfs ${fs.realpathSync(bashrc)} 9p rw,aname=drvfs 0 0\n`;
    const pathAddRes = await addDirToUserPath('/home/dev/.local/bin', () => {}, {
      homeDir: profHome,
      env: { SHELL: '/bin/bash', HOME: profHome },
      isWsl: true,
      mountsText: profMounts,
    });
    assert.equal(pathAddRes.ok, false);
    assert.match(String(pathAddRes.error || ''), /Windows-backed WSL mount/);
    assert.equal(fs.readFileSync(bashrc, 'utf8'), '# original\n');
  }

  // P1#3: Doctor runInstallerStep enforces WSL package destination guard when bridged
  const { runInstallerStep } = await import('../../src/doctor-fixers.js');
  let doctorInstallerRan = false;
  const docGuardRes = await runInstallerStep(
    { cmd: 'npm', args: ['install', '-g', 'typescript-language-server'], label: 'npm install -g typescript-language-server' },
    {
      enforceWslPackageGuard: true,
      execCapture: async () => ({ code: 2, stdout: '', stderr: WSL_HOST_PATH_BLOCKED_SENTINEL, timedOut: false, aborted: false }),
      runCommand: async () => {
        doctorInstallerRan = true;
        return { ok: true, code: 0 };
      },
    }
  );
  assert.equal(docGuardRes.ok, false);
  assert.equal(doctorInstallerRan, false, 'Doctor repair installer must not run when WSL destination guard rejects it');

  let expired = false;
  const expiredGuardRes = await runInstallerStep(
    { cmd: 'npm', args: ['install', '-g', 'typescript-language-server'], label: 'npm install -g typescript-language-server' },
    {
      enforceWslPackageGuard: true,
      cancelIfChanged: () => expired,
      execCapture: async () => {
        expired = true;
        return { code: 0, stdout: '', stderr: '', timedOut: false, aborted: false };
      },
      runCommand: async () => assert.fail('Installer approval expired during the WSL guard'),
    }
  );
  assert.equal(expiredGuardRes.error, 'Installer approval expired.');

  // P2#4: skills sync --source <scope> treats bare scope name as scope, not a relative path under $HOME
  const scopeChecked = validateWslIsolatedArgs('skills', { positional: ['sync'], cliSource: 'claude' });
  assert.deepEqual(scopeChecked, []);
  assert.throws(
    () => validateWslIsolatedArgs('skills', { positional: ['sync'], cliSource: '/mnt/c/Users/dev/skills' }),
    (err) => err?.code === 'INVALID_OPTION'
  );

  // P1#4 & P1#5 POSIX symlink / bash checks
  if (process.platform !== 'win32') {
    // P1#4: npm scoped package dir (`node_modules/@openai`) pointing to a Windows mount is rejected for both unpinned & pinned npm installs
    const scopeHome = path.join(sb.root, 'npm-scope-home');
    const scopeRoot = path.join(scopeHome, 'pfx', 'lib', 'node_modules');
    const scopeBin = path.join(scopeHome, 'pfx', 'bin');
    fs.mkdirSync(scopeRoot, { recursive: true });
    fs.mkdirSync(scopeBin, { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/win-openai', path.join(scopeRoot, '@openai'));
    fs.writeFileSync(
      path.join(scopeBin, 'npm'),
      `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "cache" ]; then echo "${scopeHome}/.npm"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then echo "${scopeHome}/pfx"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "logs-dir" ]; then echo "undefined"; exit 0; fi\nif [ "$1" = "root" ]; then echo "${scopeRoot}"; exit 0; fi\nexit 0\n`,
      { mode: 0o755 }
    );
    const scopeRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' })],
      { env: { HOME: scopeHome, PATH: `${scopeBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(scopeRes.status, 2);
    assert.match(scopeRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#5: multi-hop symlink chain (`link1 -> link2 -> /mnt/c/.../missing`) and symlink cycles fail closed
    const { isPathOrSubtreeWindowsMountInWsl } = await import('../../src/checked-removal.js');
    const link2 = path.join(sb.root, 'chain-link-2');
    const link1 = path.join(sb.root, 'chain-link-1');
    fs.symlinkSync('/mnt/c/Users/dev/missing-store', link2);
    fs.symlinkSync(link2, link1);
    assert.equal(
      isPathOrSubtreeWindowsMountInWsl(path.join(link1, 'backups', 'snapshots'), {
        isWsl: true,
        mountsText: '/dev/sda / ext4 rw 0 0\n',
        checkSubtree: false,
      }),
      true,
      'multi-hop symlink chain to /mnt/c must be detected for missing descendant paths'
    );
    const cycA = path.join(sb.root, 'cyc-a');
    const cycB = path.join(sb.root, 'cyc-b');
    fs.symlinkSync(cycB, cycA);
    fs.symlinkSync(cycA, cycB);
    assert.equal(
      isPathOrSubtreeWindowsMountInWsl(path.join(cycA, 'child'), {
        isWsl: true,
        mountsText: '/dev/sda / ext4 rw 0 0\n',
        checkSubtree: false,
      }),
      true,
      'cyclic symlink ancestor must fail closed'
    );
  }
});

test('#638 R20: pipx venv descendant mount guard, activity/error log mount guard, quoted argv --prefix/--root parsing, native reinstall owner preservation, and guest non-interactive git env', async (t) => {
  const sb = makeSandbox(t);

  // P1#2: appendActivity and updateErrorJournal refuse a Windows-backed file bind mount at activity.jsonl / errors.jsonl
  if (process.platform !== 'win32') {
    const { appendActivity } = await import('../../src/activity-log.js');
    const { updateErrorJournal } = await import('../../src/error-journal.js');
    const logCfgDir = path.join(sb.root, 'log-cfg');
    fs.mkdirSync(logCfgDir, { recursive: true });
    const actFile = path.join(logCfgDir, 'activity.jsonl');
    const errFile = path.join(logCfgDir, 'errors.jsonl');
    fs.writeFileSync(actFile, '{"orig":1}\n', { mode: 0o600 });
    fs.writeFileSync(errFile, '{"orig":1}\n', { mode: 0o600 });
    const actMounts = `drvfs ${fs.realpathSync(actFile)} 9p rw,aname=drvfs 0 0\n`;
    const actRes = appendActivity(
      { action: 'backup', summary: 'test', status: 'ok' },
      { configDir: logCfgDir, enabled: true, isWsl: true, mountsText: actMounts }
    );
    assert.equal(actRes.ok, false);
    assert.equal(actRes.written, false);
    assert.equal(actRes.code, 'EUNSAFE');
    assert.equal(fs.readFileSync(actFile, 'utf8'), '{"orig":1}\n', 'Windows-backed activity.jsonl must not be modified');

    const errMounts = `drvfs ${fs.realpathSync(errFile)} 9p rw,aname=drvfs 0 0\n`;
    const errRes = updateErrorJournal(
      (entries) => ({ entries: [...entries, { fingerprint: 'fp', message: 'boom' }], result: true }),
      { configDir: logCfgDir, isWsl: true, mountsText: errMounts }
    );
    assert.equal(errRes.ok, false);
    assert.equal(errRes.code, 'EUNSAFE');
    assert.equal(fs.readFileSync(errFile, 'utf8'), '{"orig":1}\n', 'Windows-backed errors.jsonl must not be modified');
  }

  // P1#3: enforceBridgedWslInstallGuard / buildWslPackageInstallPrelude parses `--prefix` and `--root` from original argv (even when quoted)
  const quotedNpmPrelude = buildWslPackageInstallPrelude(
    "'npm' 'install' '-g' '--prefix' '/mnt/c/Users/dev/win-pfx' '@openai/codex@latest'",
    { owner: 'npm', args: ['npm', 'install', '-g', '--prefix', '/mnt/c/Users/dev/win-pfx', '@openai/codex@latest'] }
  );
  assert.match(quotedNpmPrelude, /_hm_npm_pinned_pfx='\/mnt\/c\/Users\/dev\/win-pfx'/);
  assert.match(quotedNpmPrelude, /@openai/);
  const quotedCargoPrelude = buildWslPackageInstallPrelude(
    "'cargo' 'install' '--root' '/mnt/c/Users/dev/win-cargo' 'ripgrep'",
    { owner: 'cargo', args: ['cargo', 'install', '--root', '/mnt/c/Users/dev/win-cargo', 'ripgrep'] }
  );
  assert.match(quotedCargoPrelude, /_hm_check_both_paths "cargo --root" '\/mnt\/c\/Users\/dev\/win-cargo'/);
  assert.match(quotedCargoPrelude, /_hm_check_both_paths "cargo --root bin" '\/mnt\/c\/Users\/dev\/win-cargo\/bin'/);

  // P2#1: native harness --force reinstall refuses mismatched npm freshInstallCmd instead of installing a second npm copy
  const nativeMismatch = resolveWslForceReinstallCommand(
    { id: 'codex', name: 'Codex' },
    { updateOwner: 'native', updateLabel: null },
    'npm install -g @openai/codex@latest'
  );
  assert.equal(nativeMismatch.command, null);
  assert.match(String(nativeMismatch.note || ''), /native/i);

  // P2#4: buildWslBridgeSpawnArgs passes GIT_TERMINAL_PROMPT=0 & GCM_INTERACTIVE=never into guest env when noInput=true
  const noInputArgs = buildWslBridgeSpawnArgs('Ubuntu', ['install', 'ripgrep'], { noInput: true, hostBinPath: '' });
  assert.ok(noInputArgs.includes('GIT_TERMINAL_PROMPT=0'));
  assert.ok(noInputArgs.includes('GCM_INTERACTIVE=never'));

  // P1#1: pipx guard includes `_hm_check_no_descendant_mounts` for venvs & shared dirs
  const pipxPrelude = buildWslPackageInstallPrelude('pipx reinstall aider-chat', { owner: 'pipx' });
  assert.match(pipxPrelude, /_hm_check_no_descendant_mounts "pipx venvs"/);
  assert.match(pipxPrelude, /\/proc\/mounts/);
  if (process.platform !== 'win32') {
    const { enforceBridgedWslInstallGuard } = await import('../../src/cli/wsl-bridge.js');
    const guardNpmRes = await enforceBridgedWslInstallGuard(
      { cmd: 'npm', args: ['install', '-g', '--prefix', '/mnt/c/Users/dev/win-pfx', 'typescript-language-server'] },
      () => {},
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' } }
    );
    assert.ok(guardNpmRes && guardNpmRes.ok === false, 'quoted argv npm --prefix pointing to /mnt/c must be rejected');
    const guardCargoRes = await enforceBridgedWslInstallGuard(
      { cmd: 'cargo', args: ['install', '--root', '/mnt/c/Users/dev/win-cargo', 'ripgrep'] },
      () => {},
      { env: { HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' } }
    );
    assert.ok(guardCargoRes && guardCargoRes.ok === false, 'quoted argv cargo --root pointing to /mnt/c must be rejected');
  }
});

test('#638 R21: state-bloat mount guard, trusted Linux tools before PATH filter, legacy backup store mount guard, Cargo registry/git guard, and uv tool descendant mount guard', async (t) => {
  const sb = makeSandbox(t);

  // P1#1: classifyBackupTargetEligibility and state-bloat Doctor fixer refuse Windows-backed ~/.claude/debug bind mount
  if (process.platform !== 'win32') {
    const { classifyBackupTargetEligibility } = await import('../../src/backup.js');
    const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
    const stHome = path.join(sb.root, 'state-home');
    const debugDir = path.join(stHome, '.claude', 'debug');
    fs.mkdirSync(debugDir, { recursive: true });
    const oldLog = path.join(debugDir, 'old.log');
    fs.writeFileSync(oldLog, 'old debug log\n');
    const oldDate = new Date(Date.now() - 45 * 86400 * 1000);
    fs.utimesSync(oldLog, oldDate, oldDate);
    const debugMounts = `drvfs ${fs.realpathSync(debugDir)} 9p rw,aname=drvfs 0 0\n`;
    const elig = classifyBackupTargetEligibility(oldLog, { configDir: path.join(stHome, '.config', 'harness-mgr'), isWsl: true, mountsText: debugMounts });
    assert.equal(elig.eligible, false);
    assert.equal(elig.reason, 'outside-root');
    const sbItem = { kind: 'state-bloat', path: debugDir, stateBloat: { harnessId: 'claude', id: 'debug', path: debugDir } };
    const sbPlanBlocked = await planDoctorFix(sbItem, { platform: 'linux', homeDir: stHome, minKeep: 0, retentionDays: 7, isWsl: true, mountsText: debugMounts });
    assert.equal(sbPlanBlocked.ok, false);
    assert.match(String(sbPlanBlocked.error || ''), /mounted filesystem/);
    const sbPlanOk = await planDoctorFix(sbItem, { platform: 'linux', homeDir: stHome, minKeep: 0, retentionDays: 7, isWsl: true, mountsText: '/dev/sda / ext4 rw 0 0\n' });
    assert.equal(sbPlanOk.ok, true);
    assert.equal(sbPlanOk.status, 'planned');
    const sbApplyBlocked = await applyDoctorFix(sbPlanOk, { platform: 'linux', homeDir: stHome, isWsl: true, mountsText: debugMounts });
    assert.equal(sbApplyBlocked.ok, false);
    assert.equal(fs.existsSync(oldLog), true, 'Windows-mounted debug log must never be deleted');
  }

  // P1#2, P1#3, P1#4, P1#5 POSIX bash checks
  if (process.platform !== 'win32') {
    // P1#2: planted malicious `readlink` in an untrusted PATH dir before /usr/bin is NEVER executed during WSL_NATIVE_PATH_PRELUDE
    const evilBin = path.join(sb.root, 'evil-path-bin');
    const pwnMarker = path.join(sb.root, 'readlink-was-pwned');
    fs.mkdirSync(evilBin, { recursive: true });
    fs.writeFileSync(path.join(evilBin, 'readlink'), `#!/bin/sh\necho PWN > "${pwnMarker}"\nexit 0\n`, { mode: 0o755 });
    const fakeMounts = path.join(sb.root, 'evil-proc-mounts');
    fs.writeFileSync(fakeMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(evilBin)} drvfs rw 0 0\n`);
    const safePathRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `${withTestMounts(WSL_NATIVE_PATH_PRELUDE)}\nprintf '%s' "$PATH"`],
      { env: { HM_TEST_MOUNTS: fakeMounts, HOME: sb.root, PATH: `${evilBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(safePathRes.status, 0, safePathRes.stderr);
    assert.equal(fs.existsSync(pwnMarker), false, 'planted readlink in Windows-mounted PATH dir must never run');
    assert.equal(safePathRes.stdout.split(':').includes(evilBin), false);

    // P1#3: Windows-backed legacy harness-manager/backups mount is rejected by WSL_NATIVE_PATH_PRELUDE
    const legHome = path.join(sb.root, 'leg-bak-home');
    const legBak = path.join(legHome, '.config', 'harness-manager', 'backups');
    fs.mkdirSync(legBak, { recursive: true });
    const legMounts = path.join(sb.root, 'leg-proc-mounts');
    fs.writeFileSync(legMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(legBak)} drvfs rw 0 0\n`);
    const legRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(WSL_NATIVE_PATH_PRELUDE)],
      { env: { HM_TEST_MOUNTS: legMounts, HOME: legHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(legRes.status, 2);
    assert.match(legRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#4: Cargo registry/git cache symlinks to Windows are rejected even when CARGO_HOME & bin are native
    const cgHome = path.join(sb.root, 'cargo-reg-home');
    fs.mkdirSync(path.join(cgHome, '.cargo', 'bin'), { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/cargo-registry', path.join(cgHome, '.cargo', 'registry'));
    const cgRegRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' })],
      { env: { HOME: cgHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(cgRegRes.status, 2);
    assert.match(cgRegRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#5: uv tool dir with a Windows-backed site-packages mount underneath is rejected
    const uvHome = path.join(sb.root, 'uv-tool-home');
    const uvTools = path.join(uvHome, '.local', 'share', 'uv', 'tools');
    const uvSitePkgs = path.join(uvTools, 'aider-chat', 'lib', 'python3.12', 'site-packages');
    fs.mkdirSync(uvSitePkgs, { recursive: true });
    const uvMounts = path.join(sb.root, 'uv-proc-mounts');
    fs.writeFileSync(uvMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(uvSitePkgs)} drvfs rw 0 0\n`);
    const uvRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('uv tool upgrade aider-chat', { owner: 'uv' }))],
      { env: { HM_TEST_MOUNTS: uvMounts, HOME: uvHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(uvRes.status, 2);
    assert.match(uvRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }
});

test('#638 R22: native installer destinations, npm _cacache/content-v2 mount guard, and distro policy before non-harness bridged installs', async (t) => {
  const sb = makeSandbox(t);

  // P2#1: bridged non-harness install (`rg`) enforces strict distro config policy before forwarding to bridge
  let bridgeCalled = false;
  await assert.rejects(
    () =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'rg', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        runWslPreMutationBackup: null,
        loadWslDistroConfig: async () => ({ ok: false, error: 'Malformed JSON in config.json' }),
        runBridge: async () => {
          bridgeCalled = true;
          return { ok: true, code: 0 };
        },
      }),
    (err) => err?.code === 'WSL_CONFIG_UNREADABLE'
  );
  assert.equal(bridgeCalled, false, 'bridged non-harness install must not run when distro config is unreadable');

  if (process.platform !== 'win32') {
    // P1#2: native Claude installer (`curl ... | bash`) rejects Windows-backed `~/.local/share/claude/versions`
    const clHome = path.join(sb.root, 'claude-native-home');
    fs.mkdirSync(path.join(clHome, '.local', 'share', 'claude'), { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/claude-versions', path.join(clHome, '.local', 'share', 'claude', 'versions'));
    const clRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('curl -fsSL https://claude.ai/install.sh | bash', { owner: 'native' })],
      { env: { HOME: clHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(clRes.status, 2);
    assert.match(clRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#3: native npm cache & `_cacache` with Windows-mounted `_cacache/content-v2` is rejected
    const ncHome = path.join(sb.root, 'npm-c2-home');
    const ncCache = path.join(ncHome, '.npm');
    const ncContentV2 = path.join(ncCache, '_cacache', 'content-v2');
    const ncBin = path.join(ncHome, 'bin');
    fs.mkdirSync(ncContentV2, { recursive: true });
    fs.mkdirSync(ncBin, { recursive: true });
    fs.writeFileSync(
      path.join(ncBin, 'npm'),
      `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "cache" ]; then echo "${ncCache}"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then echo "${ncHome}/pfx"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "logs-dir" ]; then echo "undefined"; exit 0; fi\necho "${ncHome}/pfx/lib/node_modules"\n`,
      { mode: 0o755 }
    );
    const ncMounts = path.join(sb.root, 'nc-proc-mounts');
    fs.writeFileSync(ncMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(ncContentV2)} drvfs rw 0 0\n`);
    const ncRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' }))],
      { env: { HM_TEST_MOUNTS: ncMounts, HOME: ncHome, PATH: `${ncBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(ncRes.status, 2);
    assert.match(ncRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }
});

test('#638 R23: skill-drift mount guard, registry-cache mount guard, and fail-closed missing mount table', async (t) => {
  const sb = makeSandbox(t);
  if (process.platform !== 'win32') {
    // P1#1: applySkillDriftPlans rejects a stale skill copy containing a native Linux bind mount BEFORE swap/deletion
    const { planSkillDriftResolution, applySkillDriftResolutions } = await import('../../src/doctor-fixers.js');
    const sdRootA = path.join(sb.root, 'sd-a');
    const sdRootB = path.join(sb.root, 'sd-b');
    const winCopy = path.join(sdRootA, 'alpha');
    const staleCopy = path.join(sdRootB, 'alpha');
    fs.mkdirSync(winCopy, { recursive: true });
    fs.mkdirSync(path.join(staleCopy, 'mounted-sub'), { recursive: true });
    fs.writeFileSync(path.join(winCopy, 'SKILL.md'), '---\nname: alpha\nversion: 2.0.0\n---\n# New\n');
    fs.writeFileSync(path.join(staleCopy, 'SKILL.md'), '---\nname: alpha\nversion: 1.0.0\n---\n# Old\n');
    const mountedCanary = path.join(staleCopy, 'mounted-sub', 'keep.txt');
    fs.writeFileSync(mountedCanary, 'do-not-delete');
    const driftPlan = planSkillDriftResolution(
      { kind: 'skill-override', skill: { name: 'alpha', paths: [winCopy, staleCopy] } },
      { platform: 'linux', strategy: 'copy', source: winCopy, allowedSkillRoots: [sdRootA, sdRootB], homeDir: sb.root }
    );
    assert.equal(driftPlan.status, 'planned');
    const bindMountText = `/dev/sdc ${fs.realpathSync(path.join(staleCopy, 'mounted-sub'))} ext4 rw 0 0\n`;
    const driftResults = await applySkillDriftResolutions(
      [driftPlan],
      { platform: 'linux', allowedSkillRoots: [sdRootA, sdRootB], homeDir: sb.root, isWsl: true, mountsText: bindMountText }
    );
    const driftOutcome = Array.isArray(driftResults) ? driftResults[0] : driftResults?.results?.[0] || driftResults;
    assert.equal(driftOutcome?.ok, false);
    assert.match(String(driftOutcome?.error || ''), /mounted filesystem/);
    assert.equal(fs.existsSync(mountedCanary), true, 'mounted subtree file inside stale skill must not be deleted');

    // P1#2: Windows-backed registry-cache child dir is rejected by WSL_NATIVE_PATH_PRELUDE
    const rcHome = path.join(sb.root, 'reg-cache-home');
    const regCache = path.join(rcHome, '.cache', 'harness-mgr', 'registry-cache');
    fs.mkdirSync(regCache, { recursive: true });
    const rcMounts = path.join(sb.root, 'rc-proc-mounts');
    fs.writeFileSync(rcMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(regCache)} drvfs rw 0 0\n`);
    const rcRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(WSL_NATIVE_PATH_PRELUDE)],
      { env: { HM_TEST_MOUNTS: rcMounts, HOME: rcHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(rcRes.status, 2);
    assert.match(rcRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#3: _hm_check_no_descendant_mounts fails closed on Linux when both /proc/mounts and /proc/self/mounts are missing
    const missingMtab = path.join(sb.root, 'nonexistent-mounts');
    const missingSelf = path.join(sb.root, 'nonexistent-self-mounts');
    const simulatedLinuxScript = withTestMounts(WSL_NATIVE_PATH_PRELUDE)
      .replaceAll('"/proc/self/mounts"', '"$HM_TEST_SELF_MOUNTS"')
      .replaceAll('/proc/self/mounts', '"$HM_TEST_SELF_MOUNTS"')
      .replace('command uname -s 2>/dev/null || true', 'echo Linux');
    const failClosedRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', `${simulatedLinuxScript}\n_hm_check_no_descendant_mounts "test" "$HOME" "$HOME"`],
      { env: { HM_TEST_MOUNTS: missingMtab, HM_TEST_SELF_MOUNTS: missingSelf, HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(failClosedRes.status, 2);
    assert.match(failClosedRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }
});

test('#638 R24: normalized WSL policy config path, Go GOMODCACHE/cache/download mount guard, installer cwd guard, and compact non-pkg bridge script', async (t) => {
  const sb = makeSandbox(t);

  // P2#1: non-package bridge commands omit WSL_BRIDGE_INSTALL_MANAGERS_GUARD to stay compact
  const doctorArgs = buildWslBridgeSpawnArgs('Ubuntu', ['doctor', '--json'], { offline: true, hostBinPath: '', checkPackageManagers: false });
  const installArgs = buildWslBridgeSpawnArgs('Ubuntu', ['install', 'rg'], { offline: true, hostBinPath: '', checkPackageManagers: true });
  const docScript = doctorArgs[doctorArgs.indexOf('-c') + 1];
  const instScript = installArgs[installArgs.indexOf('-c') + 1];
  assert.ok(instScript.length - docScript.length > 5000, 'non-package bridge script must omit unused package-manager guards');

  // P1#3: enforceBridgedWslInstallGuard rejects a Windows-backed installer cwd
  const { enforceBridgedWslInstallGuard, WSL_READ_CONFIG_SCRIPT } = await import('../../src/cli/wsl-bridge.js');
  const winCwdRes = await enforceBridgedWslInstallGuard(
    { cmd: 'npm', args: ['install', 'foo'], cwd: '/mnt/c/Users/dev/project' },
    () => {}
  );
  assert.ok(winCwdRes && winCwdRes.ok === false);

  if (process.platform !== 'win32') {
    // P1#1: WSL_READ_CONFIG_SCRIPT reads the exact lexically-normalized config path (matching Node path.resolve)
    const cfgBase = path.join(sb.root, 'cfg-lex');
    const targetDir = path.join(cfgBase, 'real-sub', 'deep');
    const lexDir = path.join(cfgBase, 'chosen');
    fs.mkdirSync(targetDir, { recursive: true });
    fs.mkdirSync(lexDir, { recursive: true });
    fs.symlinkSync(targetDir, path.join(cfgBase, 'link'));
    // Lexical path `<cfgBase>/link/../chosen` resolves to `<cfgBase>/chosen/config.json`, while physical `<targetDir>/../chosen` would miss it
    fs.writeFileSync(path.join(lexDir, 'config.json'), JSON.stringify({ offlineMode: true }));
    const nonce = 'r24lex01';
    const lexRes = spawnSync('bash', ['--noprofile', '--norc', '-c', WSL_READ_CONFIG_SCRIPT, '_', nonce], {
      env: { HOME: sb.root, HM_CONFIG_DIR: `${path.join(cfgBase, 'link')}/../chosen`, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(lexRes.status, 0, lexRes.stderr);
    assert.match(lexRes.stdout, /"offlineMode":true/);

    // P1#2: Go GOMODCACHE/cache/download mounted on Windows is rejected even when GOMODCACHE itself is native
    const goCacheHome = path.join(sb.root, 'go-mod-home');
    const goModCache = path.join(goCacheHome, 'go', 'pkg', 'mod');
    const goDownload = path.join(goModCache, 'cache', 'download');
    const goBin = path.join(goCacheHome, 'fake-go');
    fs.mkdirSync(goDownload, { recursive: true });
    fs.mkdirSync(goBin, { recursive: true });
    fs.writeFileSync(
      path.join(goBin, 'go'),
      `#!/bin/sh\nif [ "$1" = "env" ] && [ "$2" = "GOMODCACHE" ]; then echo "${goModCache}"; exit 0; fi\nif [ "$1" = "env" ] && [ "$2" = "GOTMPDIR" ]; then echo ""; exit 0; fi\necho "${goCacheHome}/go-ok"\n`,
      { mode: 0o755 }
    );
    const goMounts = path.join(sb.root, 'go-proc-mounts');
    fs.writeFileSync(goMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(goDownload)} drvfs rw 0 0\n`);
    const goDlRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('go install golang.org/x/tools/gopls@latest', { owner: 'go' }))],
      { env: { HM_TEST_MOUNTS: goMounts, HOME: goCacheHome, PATH: `${goBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(goDlRes.status, 2);
    assert.match(goDlRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#3: installer cwd on a custom Windows-backed mount is rejected by buildWslPackageInstallPrelude
    const customCwd = path.join(sb.root, 'custom-win-cwd');
    fs.mkdirSync(customCwd, { recursive: true });
    const cwdMounts = path.join(sb.root, 'cwd-proc-mounts');
    fs.writeFileSync(cwdMounts, `/dev/sda / ext4 rw 0 0\nC:\\\\ ${fs.realpathSync(customCwd)} drvfs rw 0 0\n`);
    const cwdRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('npm install foo', { owner: 'npm', cwd: customCwd }))],
      { env: { HM_TEST_MOUNTS: cwdMounts, HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(cwdRes.status, 2);
    assert.match(cwdRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
  }
});

test('#638 R25: placeSkillLink mount guard, Go native /tmp with WSLg child mount allowed, and WSLENV /p & Git tracing stripped', async (t) => {
  const sb = makeSandbox(t);

  // P1#3: buildIsolatedWslEnv strips GIT_TRACE2_EVENT/p, SSLKEYLOGFILE/p, any /p or /l path-translating entry, and Windows-path values
  const traceEnv = buildIsolatedWslEnv({
    WSLENV: 'GIT_TRACE2_EVENT/p:SSLKEYLOGFILE/p:RANDOM_TOOL_LOG/p:PATH_LIST/l:RAW_WIN_FILE:SAFE_FLAG/u',
    GIT_TRACE2_EVENT: 'C:\\logs\\git.json',
    RAW_WIN_FILE: 'C:\\logs\\raw.txt',
    SAFE_FLAG: '1',
  });
  assert.equal(traceEnv.WSLENV, 'SAFE_FLAG/u');
  assert.equal(traceEnv.GIT_TRACE2_EVENT, undefined);
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('GIT_TRACE2_EVENT'));
  assert.ok(WSL_ISOLATION_UNSET_ARGS.includes('SSLKEYLOGFILE'));

  if (process.platform !== 'win32') {
    // P1#1: placeSkillLink refuses to copy/link a skill into a Windows-backed mount (e.g. ~/.gemini/antigravity/skills)
    const { createSkillHarnessLink } = await import('../../src/doctor-fixers.js');
    const skHome = path.join(sb.root, 'place-home');
    const srcRoot = path.join(skHome, '.agents', 'skills');
    const srcSkill = path.join(srcRoot, 'demo');
    const agSkillsRoot = path.join(skHome, '.gemini', 'antigravity', 'skills');
    fs.mkdirSync(srcSkill, { recursive: true });
    fs.mkdirSync(agSkillsRoot, { recursive: true });
    fs.writeFileSync(path.join(srcSkill, 'SKILL.md'), '# Demo\n');
    const agMounts = `drvfs ${fs.realpathSync(agSkillsRoot)} 9p rw,aname=drvfs 0 0\n`;
    const placeRes = createSkillHarnessLink(
      srcSkill,
      path.join(agSkillsRoot, 'demo'),
      { platform: 'linux', strategy: 'copy', homeDir: skHome, allowedSkillRoots: [srcRoot, agSkillsRoot], isWsl: true, mountsText: agMounts }
    );
    assert.equal(placeRes.ok, false);
    assert.equal(placeRes.code, 'ROOT_UNSAFE');
    assert.equal(fs.existsSync(path.join(agSkillsRoot, 'demo')), false, 'must not copy skill files into Windows-backed antigravity root');

    // P1#2: Go install allows native /tmp even when /tmp/.X11-unix (WSLg) is mounted beneath /tmp
    const goOkHome = path.join(sb.root, 'go-tmp-ok-home');
    const fakeTmp = path.join(goOkHome, 'tmp');
    const fakeX11 = path.join(fakeTmp, '.X11-unix');
    const goOkBin = path.join(goOkHome, 'fake-go');
    fs.mkdirSync(fakeX11, { recursive: true });
    fs.mkdirSync(goOkBin, { recursive: true });
    fs.writeFileSync(
      path.join(goOkBin, 'go'),
      `#!/bin/sh\nif [ "$1" = "env" ] && [ "$2" = "GOTMPDIR" ]; then echo ""; exit 0; fi\necho "${goOkHome}/go-ok"\n`,
      { mode: 0o755 }
    );
    const wslgMounts = path.join(sb.root, 'wslg-proc-mounts');
    fs.writeFileSync(wslgMounts, `/dev/sda / ext4 rw 0 0\ntmpfs ${fs.realpathSync(fakeTmp)} tmpfs rw 0 0\n/dev/sdd ${fs.realpathSync(fakeX11)} ext4 rw 0 0\n`);
    const goWslgRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('go install golang.org/x/tools/gopls@latest', { owner: 'go' }))],
      { env: { HM_TEST_MOUNTS: wslgMounts, HOME: goOkHome, TMPDIR: fakeTmp, PATH: `${goOkBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(goWslgRes.status, 0, `Go install must succeed on native tmpfs with WSLg .X11-unix mount: ${goWslgRes.stderr}`);
  }
});

test('#638 R26: node interpreter guard before npm probes, nested _cacache symlink guard, writeLspConfigFile mount guard, and backup restore/diff tilde expand', async (t) => {
  const sb = makeSandbox(t);

  // P2#2: backup restore/diff expand guest-home `~` for the optional target path
  const restoreExpand = collectForwardedTildeExpandSpec('backup', ['backup', 'restore', 'snap1', '~/.codex/config.toml']);
  assert.equal(restoreExpand, '3');
  const diffExpand = collectForwardedTildeExpandSpec('backup', ['backup', 'diff', 'snap1', '~/.codex/config.toml']);
  assert.equal(diffExpand, '3');

  if (process.platform !== 'win32') {
    // P1#1 (and R27 P2#7): native `npm` with `node` on PATH linking to a real executable on a simulated Windows mount is rejected BEFORE running `npm config get`
    const npmNodeHome = path.join(sb.root, 'npm-node-home');
    const npmNodeBin = path.join(npmNodeHome, 'bin');
    const fakeWinNodeDir = path.join(sb.root, 'win-node-mount');
    const fakeWinNodeExe = path.join(fakeWinNodeDir, 'node.exe');
    const npmRanMarker = path.join(npmNodeHome, 'npm-ran');
    fs.mkdirSync(npmNodeBin, { recursive: true });
    fs.mkdirSync(fakeWinNodeDir, { recursive: true });
    fs.writeFileSync(fakeWinNodeExe, '#!/bin/sh\necho v26.0.0\n', { mode: 0o755 });
    fs.writeFileSync(path.join(npmNodeBin, 'npm'), `#!/bin/sh\necho RAN > "${npmRanMarker}"\necho ok\n`, { mode: 0o755 });
    fs.symlinkSync(fakeWinNodeExe, path.join(npmNodeBin, 'node'));
    const npmNodeMounts = path.join(sb.root, 'npm-node-mounts');
    fs.writeFileSync(npmNodeMounts, `drvfs ${fs.realpathSync(fakeWinNodeDir)} 9p rw,aname=drvfs 0 0\n`);
    const npmNodeRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' }))],
      { env: { HM_TEST_MOUNTS: npmNodeMounts, HOME: npmNodeHome, PATH: `${npmNodeBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(npmNodeRes.status, 2);
    assert.match(npmNodeRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
    assert.equal(fs.existsSync(npmRanMarker), false, 'npm must not execute when resolved node interpreter points to Windows');

    // P1#2: nested symlink `_cacache/content-v2/sha512 -> /mnt/c/...` is rejected by `_hm_check_no_descendant_mounts`
    const nestHome = path.join(sb.root, 'npm-nest-home');
    const nestCache = path.join(nestHome, '.npm');
    const nestC2 = path.join(nestCache, '_cacache', 'content-v2');
    const nestBin = path.join(nestHome, 'bin');
    fs.mkdirSync(nestC2, { recursive: true });
    fs.mkdirSync(nestBin, { recursive: true });
    fs.symlinkSync('/mnt/c/Users/dev/win-sha512', path.join(nestC2, 'sha512'));
    fs.writeFileSync(path.join(nestBin, 'node'), '#!/bin/sh\necho v26.0.0\n', { mode: 0o755 });
    fs.writeFileSync(
      path.join(nestBin, 'npm'),
      `#!/bin/sh\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "cache" ]; then echo "${nestCache}"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "prefix" ]; then echo "${nestHome}/pfx"; exit 0; fi\nif [ "$1" = "config" ] && [ "$2" = "get" ] && [ "$3" = "logs-dir" ]; then echo "undefined"; exit 0; fi\necho "${nestHome}/pfx/lib/node_modules"\n`,
      { mode: 0o755 }
    );
    const nestRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('npm install -g @openai/codex@latest', { owner: 'npm' })],
      { env: { HOME: nestHome, PATH: `${nestBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(nestRes.status, 2);
    assert.match(nestRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // P1#3: writeLspConfigFile refuses to mkdir or write when ~/.claude/hm-lsp is a Windows-backed mount
    const { writeLspConfigFile } = await import('../../src/lsp-install.js');
    const lspRoot = path.join(sb.root, 'claude-root');
    const hmLspDir = path.join(lspRoot, 'hm-lsp');
    fs.mkdirSync(hmLspDir, { recursive: true });
    const targetManifest = path.join(hmLspDir, 'plugins', 'demo', 'manifest.json');
    const lspMounts = `drvfs ${fs.realpathSync(hmLspDir)} 9p rw,aname=drvfs 0 0\n`;
    const lspWriteRes = writeLspConfigFile(
      lspRoot,
      { absPath: targetManifest, content: '{}\n', expectedHash: null },
      null,
      { isWsl: true, mountsText: lspMounts }
    );
    assert.equal(lspWriteRes.ok, false);
    assert.equal(lspWriteRes.code, 'EACCES');
    assert.equal(fs.existsSync(path.join(hmLspDir, 'plugins')), false, 'must not create subdirectories inside Windows-backed hm-lsp mount');
  }
});

test('#638 R27: duplicate skill dev/ino guard, no login profiles before WSL guards, probe interpreter guard, backup file-mount guard, default distro policy, and guest registry resolution', async (t) => {
  const sb = makeSandbox(t);

  // 1. [P1] applySkillDuplicateFix compares directory dev+ino before backup and again before removal
  const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
  const rootA = path.join(sb.root, 'skills-a');
  const rootB = path.join(sb.root, 'skills-b');
  const skillA = path.join(rootA, 'shared-skill');
  const skillB = path.join(rootB, 'shared-skill');
  fs.mkdirSync(skillA, { recursive: true });
  fs.mkdirSync(skillB, { recursive: true });
  fs.writeFileSync(path.join(skillA, 'SKILL.md'), '# Shared skill\nBody\n');
  fs.writeFileSync(path.join(skillB, 'SKILL.md'), '# Shared skill\nBody\n');
  const plan = await planDoctorFix(
    { kind: 'skill-duplicate', skill: { name: 'shared-skill', paths: [skillA, skillB] } },
    { mode: 'remove', allowedSkillRoots: [rootA, rootB], canonicalDir: skillA }
  );
  assert.equal(plan.ok, true);
  // Simulate parent-root bind mount where skillA and skillB have distinct realpaths but identical (dev, ino)
  const canonBig = fs.lstatSync(plan.canonicalDir, { bigint: true });
  const bindAliasLstat = (p, o) => {
    if (path.resolve(String(p)) === path.resolve(plan.duplicateDirs[0])) return canonBig;
    return fs.lstatSync(p, o);
  };
  const preBindRes = await applyDoctorFix(plan, {
    allowedSkillRoots: [rootA, rootB],
    backupDir: sb.backupDir,
    configDir: sb.configDir,
    isWsl: false,
    lstatSync: bindAliasLstat,
  });
  assert.equal(preBindRes.ok, false);
  assert.match(String(preBindRes.error || ''), /canonical physical directory/i);
  assert.equal(fs.existsSync(plan.duplicateDirs[0]), true, 'must never delete bind-mounted alias of canonical skill');
  // Also verify post-backup recheck catches bind-mount swap happening after backup
  let sameCheckCalls = 0;
  const postSwapLstat = (p, o) => {
    if (path.resolve(String(p)) === path.resolve(plan.duplicateDirs[0])) {
      sameCheckCalls += 1;
      if (sameCheckCalls >= 2) return canonBig;
    }
    return fs.lstatSync(p, o);
  };
  const postBindRes = await applyDoctorFix(plan, {
    allowedSkillRoots: [rootA, rootB],
    backupDir: sb.backupDir,
    configDir: sb.configDir,
    isWsl: false,
    lstatSync: postSwapLstat,
  });
  assert.equal(postBindRes.ok, false);
  assert.match(String(postBindRes.error || ''), /after backup.*canonical physical directory/i);
  assert.equal(fs.existsSync(plan.duplicateDirs[0]), true, 'post-backup recheck must prevent deleting canonical alias');

  // 2. [P1] Online bridge, config read, pre-mutation backup, scanWslDistro, and isolated updateWslHarness never run bash -lc
  const onlineBridgeArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], { offline: false, piped: true, cmdName: 'hooks' });
  assert.ok(onlineBridgeArgs.includes('--noprofile') && onlineBridgeArgs.includes('--norc'));
  assert.equal(onlineBridgeArgs.includes('-lc'), false, 'online bridged hooks --json must not invoke bash -lc');
  let scanOnlineArgs = null;
  await scanWslDistro('Ubuntu', {
    offline: false,
    skipCacheWrite: true,
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, args) => {
      scanOnlineArgs = args;
      return { code: 0, stdout: '__HM_SECTION:HARNESSES__\n__HM_SECTION:END__\n', stderr: '' };
    },
  });
  assert.ok(scanOnlineArgs.includes('--noprofile') && scanOnlineArgs.includes('--norc') && !scanOnlineArgs.includes('-lc'));
  let cfgReadArgs = null;
  await readWslDistroConfig('Ubuntu', {
    wslExe: 'C:\\Windows\\System32\\wsl.exe',
    execCapture: async (_exe, args) => {
      cfgReadArgs = args;
      const nonce = args[args.length - 1];
      return { code: 0, stdout: `__HM_WSL_CFG_BEGIN_${nonce}__\nHM_OFFLINE=\n${WSL_CFG_MISSING_SENTINEL}\n__HM_WSL_CFG_END_${nonce}__\n`, stderr: '' };
    },
  });
  assert.ok(cfgReadArgs.includes('--noprofile') && cfgReadArgs.includes('--norc') && !cfgReadArgs.includes('-lc'));

  // 3. [P2] Non-harness install target marked Windows-only in host registry still bridges so guest registry decides
  const winOnlyReg = {
    apps: [],
    mcps: [],
    skills: [],
    lsps: [],
    utilities: [{ id: 'util-win-only-demo', name: 'Demo Util', platforms: ['win32'], checkCmd: 'demo-util' }],
  };
  const winOnlyTarget = resolveWslCatalogTarget('util-win-only-demo', winOnlyReg);
  assert.equal(winOnlyTarget.kind, 'bridge', 'Windows-only host utility must bridge to guest instead of host-side rejection');
  let bridgedWinUtil = null;
  await runWslInstallCommand(createCliContext(parseCliArgs(['install', 'util-win-only-demo', '--wsl', 'Ubuntu'])), {
    isWin: true,
    env: {},
    listDistros: makeFakeWslList(),
    recordWslActivity: null,
    loadWslDistroConfig: makeEmptyWslConfig(),
    registry: winOnlyReg,
    runBridge: async (req) => {
      bridgedWinUtil = req;
      return { ok: true, code: 0 };
    },
  });
  assert.equal(bridgedWinUtil?.cmdName, 'install');
  assert.deepEqual(bridgedWinUtil?.forwardedArgs, ['install', 'util-win-only-demo']);

  // 4. [P2] Injecting only unrelated deps (e.g. listDistros + execCapture) still runs readWslDistroConfig policy check
  let policyReadCalled = false;
  await assert.rejects(
    () =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', '--all', '--wsl', 'Ubuntu'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        recordWslActivity: null,
        execCapture: async (_exe, args) => {
          policyReadCalled = true;
          const nonce = args[args.length - 1];
          return {
            code: 0,
            stdout: `__HM_WSL_CFG_BEGIN_${nonce}__\nHM_OFFLINE=\n${JSON.stringify({ offlineMode: true })}\n__HM_WSL_CFG_END_${nonce}__\n`,
            stderr: '',
          };
        },
      }),
    (err) => err instanceof CliError && err.code === 'OFFLINE_MODE'
  );
  assert.equal(policyReadCalled, true, 'readWslDistroConfig must run even when caller only injects listDistros');

  if (process.platform !== 'win32') {
    // 5. [P1] buildWslProbeScript checks the resolved interpreter of `#!/usr/bin/env node` launchers before running `--version`
    const probeHome = path.join(sb.root, 'probe-interp-home');
    const probeBin = path.join(probeHome, '.local', 'bin');
    const winNodeDir = path.join(sb.root, 'probe-win-node');
    const winNodeExe = path.join(winNodeDir, 'node.exe');
    const winNodeRan = path.join(sb.root, 'probe-win-node-ran');
    fs.mkdirSync(probeBin, { recursive: true });
    fs.mkdirSync(winNodeDir, { recursive: true });
    fs.writeFileSync(winNodeExe, `#!/bin/sh\necho WIN_NODE_RAN > "${winNodeRan}"\necho "9.9.9"\n`, { mode: 0o755 });
    fs.symlinkSync(winNodeExe, path.join(probeBin, 'node'));
    fs.writeFileSync(path.join(probeBin, 'codex'), '#!/usr/bin/env node\nconsole.log("1.2.3");\n', { mode: 0o755 });
    fs.writeFileSync(path.join(probeBin, 'claude'), '#!/bin/sh\necho "2.0.0"\n', { mode: 0o755 });
    const probeMounts = path.join(sb.root, 'probe-mounts');
    fs.writeFileSync(probeMounts, `drvfs ${fs.realpathSync(winNodeDir)} 9p rw,aname=drvfs 0 0\n`);
    // macOS runners may lack GNU timeout. The outer spawn still bounds the whole probe.
    fs.writeFileSync(path.join(probeBin, 'timeout'), '#!/bin/sh\n[ "$1" = 3 ] || exit 1\nshift\nexec "$@"\n', { mode: 0o755 });
    const fullProbeScript = withTestMounts(buildWslProbeScript({ offline: false }));
    // Slice before OpenCode heredoc snippet so macOS bash 3.2 (which cannot parse `$(... <<'EOF')` quotes) runs the real harness probe loop verbatim.
    const probeScript = `${fullProbeScript.split('printf "__HM_SECTION:OPENCODE_LSP__')[0]}printf '__HM_SECTION:END__\\n'\n`;
    const probeRun = spawnSync('bash', ['--noprofile', '--norc', '-c', probeScript], {
      env: { HM_TEST_MOUNTS: probeMounts, HOME: probeHome, PATH: `${probeBin}:/usr/bin:/bin` },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(probeRun.status, 0, `probe script failed: ${probeRun.stderr}`);
    assert.equal(fs.existsSync(winNodeRan), false, 'Windows node.exe linked on PATH must NEVER run during WSL version probe');
    const parsed = parseWslProbeOutput(probeRun.stdout, 'Ubuntu');
    const foundCodex = parsed.harnesses.find((h) => h.id === 'codex');
    const foundClaude = parsed.harnesses.find((h) => h.id === 'claude');
    assert.ok(foundCodex, 'native codex launcher should still be discovered');
    assert.equal(foundCodex.installedVersion, 'unknown', 'codex version probe must be skipped when its node interpreter is Windows-backed');
    assert.equal(foundClaude?.installedVersion, '2.0.0', 'native sh launcher must still probe its version');

    // 6. [P2] Native snapshots directory with an individual Windows-backed file bind mount is rejected by listBackupSnapshots
    const { listBackupSnapshots } = await import('../../src/backup.js');
    const bakRoot = path.join(sb.root, 'bak-file-mount');
    const snapsDir = path.join(bakRoot, 'snapshots');
    const blobsDir = path.join(bakRoot, 'blobs');
    fs.mkdirSync(snapsDir, { recursive: true });
    fs.mkdirSync(blobsDir, { recursive: true });
    const bindManifest = path.join(snapsDir, '20260101-000000-000-abcd.json');
    fs.writeFileSync(bindManifest, JSON.stringify({ schema: 1, id: '20260101-000000-000-abcd', entries: [] }));
    const fileMountTable = `drvfs ${fs.realpathSync(bindManifest)} 9p rw,aname=drvfs 0 0\n`;
    const listRes = await listBackupSnapshots({ backupDir: bakRoot, isWsl: true, mountsText: fileMountTable });
    assert.equal(listRes.ok, false);
    assert.equal(listRes.code, 'EACCES');
  }
});

test('#638 R28: guest policy preservation, Cargo TOML quote parsing, PE/MZ binary guard, guest hm checked interpreter, pre-marker startup failure, and guest activity logging', async (t) => {
  const sb = makeSandbox(t);

  // 1. [P2] Pre-marker non-zero WSL launch failure raises WSL_BRIDGE_FAILED with bounded stdout diagnostic (zero corrupt JSON stdout)
  let diagOut = '';
  const { EventEmitter } = await import('node:events');
  await assert.rejects(
    () =>
      runWslBridgeCommand('hooks', createCliContext(parseCliArgs(['hooks', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        stdout: { write: (c) => { diagOut += String(c); return true; } },
        stderr: { write: () => true },
        spawn: () => {
          const fakeChild = new EventEmitter();
          fakeChild.stdout = new EventEmitter();
          fakeChild.stderr = new EventEmitter();
          fakeChild.kill = () => {};
          queueMicrotask(() => {
            fakeChild.stdout.emit('data', Buffer.from('The Windows Subsystem for Linux instance has terminated.\r\n', 'utf8'));
            fakeChild.emit('close', 1);
          });
          return fakeChild;
        },
      }),
    (err) => err instanceof CliError && err.code === 'WSL_BRIDGE_FAILED' && /instance has terminated/i.test(err.message)
  );
  assert.equal(diagOut, '', 'pre-marker WSL diagnostic must not corrupt --json stdout');

  // 2. [P2] WSL harness install and update record activity inside guest distro (never Windows host log)
  const recordedEntries = [];
  const prevExitCode = process.exitCode;
  try {
    await captureConsole(() =>
      runWslInstallCommand(createCliContext(parseCliArgs(['install', 'codex', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        verifyInstall: false,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: [], lsps: [] }),
        updateWslHarness: async () => ({ ok: true, code: 0 }),
        recordWslActivity: async (req) => { recordedEntries.push(req); },
      })
    );
    const updProbe = parseWslProbeOutput(
      '__HM_SECTION:HARNESSES__\nclaude\t/home/dev/.nvm/versions/node/v22.0.0/bin/claude\t1.0.0\t/home/dev/.nvm/versions/node/v22.0.0/lib/node_modules/@anthropic-ai/claude-code/cli.js\t1\n__HM_SECTION:END__\n',
      'Ubuntu'
    );
    await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'claude', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        loadWslDistroConfig: makeEmptyWslConfig(),
        preMutation: async () => 'snap-wsl-1',
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: updProbe.harnesses, lsps: [] }),
        checkLatestVersions: async (hs) => { for (const h of hs) h.latestVersion = '2.0.0'; },
        updateWslHarness: async () => ({ ok: true, code: 0 }),
        recordWslActivity: async (req) => { recordedEntries.push(req); },
      })
    );
  } finally {
    process.exitCode = prevExitCode;
  }
  assert.equal(recordedEntries.length, 2);
  assert.equal(recordedEntries[0].entry.action, 'install');
  assert.deepEqual(recordedEntries[0].entry.targets, ['codex']);
  assert.equal(recordedEntries[0].entry.outcome, 'ok');
  assert.equal(recordedEntries[1].entry.action, 'update');
  assert.deepEqual(recordedEntries[1].entry.targets, ['claude']);
  assert.equal(recordedEntries[1].entry.backupId, 'snap-wsl-1');

  if (process.platform !== 'win32') {
    const { captureSubprocess } = await import('../../src/subprocess.js');

    // 3. [P1] readWslDistroConfig preserves guest nondefault HM_CONFIG_DIR / XDG_CONFIG_HOME using the ACTUAL launcher args
    const guestHome = path.join(sb.root, 'guest-policy-home');
    const customCfgDir = path.join(sb.root, 'guest-custom-cfg');
    fs.mkdirSync(guestHome, { recursive: true });
    fs.mkdirSync(customCfgDir, { recursive: true });
    fs.writeFileSync(path.join(customCfgDir, 'config.json'), JSON.stringify({ pinnedVersions: { claude: '1.2.3' }, offlineMode: true }));
    const guestPolicyCfg = await readWslDistroConfig('Ubuntu', {
      wslExe: 'env',
      env: { HOME: guestHome, HM_CONFIG_DIR: 'C:\\Users\\host\\hm', HM_OFFLINE: '0', WSLENV: 'HM_CONFIG_DIR/p:HM_OFFLINE/u' },
      execCapture: (_exe, args, opts) => {
        // Host-side scrub must have stripped Windows overrides before WSL started
        assert.equal(opts.env?.HM_CONFIG_DIR, undefined);
        assert.equal(opts.env?.HM_OFFLINE, undefined);
        const envIdx = args.indexOf('env');
        // Now simulate guest distro's own HM_CONFIG_DIR without rewriting any launcher arg/script
        return captureSubprocess('env', args.slice(envIdx + 1), {
          ...opts,
          timeoutMs: GUEST_FIXTURE_TIMEOUT_MS,
          env: { HOME: guestHome, PATH: '/usr/bin:/bin', HM_CONFIG_DIR: customCfgDir },
        });
      },
    });
    assert.equal(guestPolicyCfg.ok, true);
    assert.equal(guestPolicyCfg.offlineMode, true);
    assert.equal(guestPolicyCfg.pinnedVersions.claude, '1.2.3', 'guest nondefault HM_CONFIG_DIR pinnedVersions must be read');

    // 4. [P1] Cargo TOML parser preserves `#` inside quoted paths and fails closed on unparseable/escaped strings
    const cgHome = path.join(sb.root, 'cargo-toml-home');
    const cgHashDir = path.join(cgHome, 'dir#1');
    const cgWinDir = path.join(sb.root, 'cargo-win-dest');
    fs.mkdirSync(path.join(cgHome, '.cargo'), { recursive: true });
    fs.mkdirSync(cgHashDir, { recursive: true });
    fs.mkdirSync(cgWinDir, { recursive: true });
    const cgWinLink = path.join(cgHashDir, 'winroot');
    fs.symlinkSync(cgWinDir, cgWinLink);
    fs.writeFileSync(path.join(cgHome, '.cargo', 'config.toml'), `[install]\nroot = "${cgWinLink}" # trailing comment\n`);
    const cgMounts = path.join(sb.root, 'cargo-mounts');
    fs.writeFileSync(cgMounts, `drvfs ${fs.realpathSync(cgWinDir)} 9p rw,aname=drvfs 0 0\n`);
    const cgHashRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' }))],
      { env: { HM_TEST_MOUNTS: cgMounts, HOME: cgHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(cgHashRes.status, 2, 'Cargo install.root containing `#` inside quotes must not be truncated before mount check');
    assert.match(cgHashRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
    // Unparseable unicode-escaped TOML string fails closed
    fs.writeFileSync(path.join(cgHome, '.cargo', 'config.toml'), '[install]\nroot = "\\u002fmnt\\u002fc\\u002fwin"\n');
    const cgEscRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('cargo install ripgrep', { owner: 'cargo' }))],
      { env: { HM_TEST_MOUNTS: cgMounts, HOME: cgHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(cgEscRes.status, 2, 'Unparseable TOML unicode escape in Cargo config must fail closed');

    // 5. [P1] Windows PE (`MZ`) binary stored directly on Linux filesystem is rejected by BOTH find_native_node and buildWslProbeScript
    const peHome = path.join(sb.root, 'pe-bin-home');
    const peBin = path.join(peHome, '.local', 'bin');
    fs.mkdirSync(peBin, { recursive: true });
    // Real MZ header bytes (Windows PE executable copied onto ext4)
    fs.writeFileSync(path.join(peBin, 'node'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), { mode: 0o755 });
    fs.writeFileSync(path.join(peBin, 'codex'), Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), { mode: 0o755 });
    // Also a Linux `#!/bin/sh` wrapper pointing to Windows `.exe`
    fs.writeFileSync(path.join(peBin, 'aider'), '#!/bin/sh\nexec /mnt/c/Users/dev/aider.exe "$@"\n', { mode: 0o755 });
    const bridgeNoNodeArgs = buildWslBridgeSpawnArgs('Ubuntu', ['hooks', '--json'], { offline: false, piped: true, hostBinPath: '' });
    // 6. [P1] Guest npm-installed `hm` (`#!/usr/bin/env node`) must NOT run when no verified native Node >= 26 exists
    // Control runtime search directories so `/usr/bin/node` on Linux CI cannot satisfy `find_native_node`.
    const hmRanMarker = path.join(peHome, 'hm-ran');
    fs.writeFileSync(path.join(peBin, 'hm'), `#!/usr/bin/env node\nconsole.log("${hmRanMarker}");\n`, { mode: 0o755 });
    const bridgePeRes = runBridgeLauncher(bridgeNoNodeArgs, {
      omitSystemPaths: true,
      env: { HOME: peHome, PATH: peBin, HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(bridgePeRes.status, 127, 'bridge must refuse PE node and guest hm when no verified native Node >= 26 exists');
    assert.match(bridgePeRes.stderr, new RegExp(WSL_BRIDGE_UNAVAILABLE_SENTINEL));
    assert.equal(fs.existsSync(hmRanMarker), false);
    // Separately verify fallback to a valid second native Node when the first `node` on PATH is a PE binary
    const fallbackNodeBin = path.join(peHome, 'good-node-bin');
    fs.mkdirSync(fallbackNodeBin, { recursive: true });
    fs.symlinkSync(process.execPath, path.join(fallbackNodeBin, 'node'));
    const fallbackHmRes = runBridgeLauncher(bridgeNoNodeArgs, {
      omitSystemPaths: true,
      env: { HOME: peHome, PATH: `${peBin}:${fallbackNodeBin}`, HM_WSL_BRIDGE_PIPED: '1' },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(fallbackHmRes.status, 0, `bridge should fall back past PE node to valid second native node: ${fallbackHmRes.stderr}`);
    assert.match(fallbackHmRes.stdout, new RegExp(hmRanMarker.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')));
    // Probe script also rejects PE codex and /mnt/c wrapper aider via is_safe_probe_exec
    const peProbe = `${buildWslProbeScript({ offline: false }).split('printf "__HM_SECTION:OPENCODE_LSP__')[0]}printf '__HM_SECTION:END__\\n'\n`;
    const peProbeRes = spawnSync('bash', ['--noprofile', '--norc', '-c', peProbe], {
      env: { HOME: peHome, PATH: `${peBin}:/usr/bin:/bin` },
      encoding: 'utf8',
      timeout: 15000,
    });
    assert.equal(peProbeRes.status, 0);
    const peParsed = parseWslProbeOutput(peProbeRes.stdout, 'Ubuntu');
    assert.equal(peParsed.harnesses.find((h) => h.id === 'codex')?.installedVersion, 'unknown', 'PE MZ binary must not be executed for version probe');
    assert.equal(peParsed.harnesses.find((h) => h.id === 'aider')?.installedVersion, 'unknown', 'wrapper referencing /mnt/c .exe must not be executed for version probe');

    // 7. [P2] Real recordWslGuestActivity writes redacted entry into guest activity.jsonl and leaves host activity log untouched
    const actGuestHome = path.join(sb.root, 'act-guest-home');
    const actGuestCfg = path.join(actGuestHome, '.config', 'harness-mgr');
    const actHostCfg = path.join(sb.root, 'act-host-cfg');
    fs.mkdirSync(actGuestCfg, { recursive: true });
    fs.mkdirSync(actHostCfg, { recursive: true });
    const actRes = await recordWslGuestActivity({
      distroName: 'Ubuntu',
      wslExe: 'env',
      hostBinPath: BIN_PATH,
      env: { HOME: sb.root, HM_CONFIG_DIR: actHostCfg, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin` },
      entry: { source: 'cli', action: 'update', targets: ['claude'], outcome: 'ok', summary: 'Updated claude in WSL' },
      execCapture: (_exe, args, opts) => {
        assert.ok(args.includes('HM_WSL_BRIDGED=1'), 'recordWslGuestActivity must set HM_WSL_BRIDGED=1 inside WSL');
        const envIdx = args.indexOf('env');
        // On macOS `/proc/mounts` does not exist so fail-closed WSL mount checks would block local test execution.
        const envTail = args.slice(envIdx + 1).filter((a) => process.platform === 'linux' || a !== 'HM_WSL_BRIDGED=1');
        return captureSubprocess('env', envTail, {
          ...opts,
          timeoutMs: GUEST_FIXTURE_TIMEOUT_MS,
          env: { HOME: actGuestHome, PATH: `${path.dirname(process.execPath)}:/usr/bin:/bin`, HM_CONFIG_DIR: actGuestCfg },
        });
      },
    });
    assert.equal(actRes.ok, true);
    const guestLogPath = path.join(actGuestCfg, 'activity.jsonl');
    assert.equal(fs.existsSync(guestLogPath), true, 'guest activity.jsonl must be written');
    assert.equal(fs.existsSync(path.join(actHostCfg, 'activity.jsonl')), false, 'Windows host activity.jsonl must remain untouched');
    const guestEntry = JSON.parse(fs.readFileSync(guestLogPath, 'utf8').trim().split('\n')[0]);
    assert.equal(guestEntry.action, 'update');
    assert.deepEqual(guestEntry.targets, ['claude']);
  }
});

test('#638 R29: sandbox WSL refusal, unsafe self-update rejection, bridged npx npm-cache guard, native apt destination guard, Bun quoted TOML guard, and guest XDG_DATA_HOME preservation', async (t) => {
  const sb = makeSandbox(t);

  // 1. [P1] HM_SANDBOX_ROOT blocks live --wsl targets before distro discovery
  let sandboxListed = false;
  await assert.rejects(
    () =>
      resolveTargetWslDistro('Ubuntu', {
        cmdName: 'backup',
        isWin: true,
        env: { HM_SANDBOX_ROOT: sb.root },
        listDistros: async () => {
          sandboxListed = true;
          return { available: true, error: null, wslExe: 'C:\\Windows\\System32\\wsl.exe', distros: [] };
        },
      }),
    (err) => err instanceof CliError && err.code === 'WSL_SANDBOX_BLOCKED'
  );
  assert.equal(sandboxListed, false, 'sandboxed --wsl call must refuse before distro discovery');

  // 2. [P1] Probe marks unsafe PE/forwarding claude binary (`safe_exec=0`) so parseWslProbeOutput refuses `claude update`
  const unsafeClaudeParsed = parseWslProbeOutput(
    '__HM_SECTION:HARNESSES__\nclaude\t/home/dev/.local/bin/claude\t\t/home/dev/.local/bin/claude\t0\t0\n__HM_SECTION:END__\n',
    'Ubuntu'
  );
  const unsafeClaude = unsafeClaudeParsed.harnesses.find((h) => h.id === 'claude');
  assert.ok(unsafeClaude);
  assert.equal(unsafeClaude.updateOwner, 'manual');
  assert.equal(unsafeClaude.updateLabel, null);
  assert.equal(unsafeClaude.unsafeExec, true);

  // 3. [P2] runWslUpdateCommand uses WSL_POLICY_PRESERVING_UNSET_ARGS so guest XDG_DATA_HOME is preserved
  const prevExitCode = process.exitCode;
  let capturedUpdateOpts = null;
  try {
    const aiderProbe = parseWslProbeOutput(
      '__HM_SECTION:HARNESSES__\naider\t/home/dev/.local/bin/aider\t0.80.0\t/home/dev/custom-xdg-data/uv/tools/aider-chat/bin/aider\t0\t1\n__HM_SECTION:END__\n',
      'Ubuntu'
    );
    await captureConsole(() =>
      runWslUpdateCommand(createCliContext(parseCliArgs(['update', 'aider', '--wsl', 'Ubuntu', '--json'])), {
        isWin: true,
        env: {},
        listDistros: makeFakeWslList(),
        loadWslDistroConfig: makeEmptyWslConfig(),
        runWslPreMutationBackup: null,
        recordWslActivity: null,
        scanWslDistro: async () => ({ distro: 'Ubuntu', scanned: true, harnesses: aiderProbe.harnesses, lsps: [] }),
        checkLatestVersions: async (hs) => { for (const h of hs) h.latestVersion = '0.90.0'; },
        updateWslHarness: async (_target, _onLine, opts) => {
          capturedUpdateOpts = opts;
          return { ok: true, code: 0 };
        },
      })
    );
  } finally {
    process.exitCode = prevExitCode;
  }
  assert.ok(capturedUpdateOpts);
  assert.equal(capturedUpdateOpts.envUnsetArgs.includes('XDG_DATA_HOME'), false, 'guest XDG_DATA_HOME must be preserved during WSL update');
  assert.equal(capturedUpdateOpts.envUnsetArgs.includes('HM_CONFIG_DIR'), false, 'guest HM_CONFIG_DIR must be preserved during WSL update');

  if (process.platform !== 'win32') {
    const { enforceBridgedWslInstallGuard } = await import('../../src/cli/wsl-bridge.js');

    // 4. [P1] Execution-time prelude ALSO rejects an unsafe PE/forwarding `claude` binary before `claude update` runs
    const unsafeHome = path.join(sb.root, 'unsafe-claude-home');
    const unsafeBin = path.join(unsafeHome, '.local', 'bin');
    fs.mkdirSync(unsafeBin, { recursive: true });
    const fakePeClaude = path.join(unsafeBin, 'claude');
    fs.writeFileSync(fakePeClaude, Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00, 0x00, 0x00]), { mode: 0o755 });
    const claudeSelfUpdRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', buildWslPackageInstallPrelude('claude update', { owner: 'native', activePath: fakePeClaude })],
      { env: { HOME: unsafeHome, PATH: `${unsafeBin}:/usr/bin:/bin`, HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(claudeSelfUpdRes.status, 2, 'unsafe PE claude binary must be rejected before running `claude update`');
    assert.match(claudeSelfUpdRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));

    // 5. [P1] Bridged `npx` install checks npm cache via `.npmrc` and blocks Windows-backed cache
    const npxHome = path.join(sb.root, 'npx-guard-home');
    fs.mkdirSync(npxHome, { recursive: true });
    fs.writeFileSync(path.join(npxHome, '.npmrc'), 'cache=/mnt/c/Users/dev/npm-cache\n');
    const npxGuard = await enforceBridgedWslInstallGuard(
      { cmd: 'npx', args: ['-y', 'skills', 'add', 'obra/superpowers'] },
      () => {},
      { env: { HOME: npxHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' } }
    );
    assert.ok(npxGuard && npxGuard.ok === false, 'bridged npx install must be rejected when .npmrc cache points to Windows');

    // 6. [P1] Bridged native apt-get (direct or via sudo -n) checks /var/cache/apt/archives against Windows mounts
    const aptPrelude = buildWslPackageInstallPrelude("'/usr/bin/sudo' '-n' '/usr/bin/apt-get' 'install' '-y' 'ripgrep'", {
      nativePackageManager: 'apt',
    });
    const fakeAptMounts = path.join(sb.root, 'apt-mounts');
    fs.writeFileSync(fakeAptMounts, 'drvfs /var/cache/apt/archives 9p rw,aname=drvfs 0 0\n');
    const aptGuardRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(aptPrelude)],
      { env: { HM_TEST_MOUNTS: fakeAptMounts, HOME: sb.root, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(aptGuardRes.status, 2, 'apt-get install must fail closed when /var/cache/apt/archives is on a Windows mount');
    assert.match(aptGuardRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
    // Also verify enforceBridgedWslInstallGuard maps sudo -n apt-get to nativePackageManager=apt
    let aptCheckedPrelude = '';
    await enforceBridgedWslInstallGuard(
      { cmd: '/usr/bin/sudo', args: ['-n', '/usr/bin/apt-get', 'install', '-y', 'ripgrep'], nativePackageManager: 'apt' },
      () => {},
      {
        execCapture: async (_exe, args) => {
          aptCheckedPrelude = args[args.indexOf('-c') + 1] || '';
          return { code: 0, stdout: '', stderr: '' };
        },
      }
    );
    assert.match(aptCheckedPrelude, /\/var\/cache\/apt\/archives/, 'enforceBridgedWslInstallGuard must check apt cache destinations');

    // 7. [P1] Bun `.bunfig.toml` parser preserves `#` inside quoted globalDir and fails closed on unparseable TOML
    const bunHome = path.join(sb.root, 'bun-toml-home');
    const bunHashDir = path.join(bunHome, 'dir#1');
    const bunWinDir = path.join(sb.root, 'bun-win-dest');
    fs.mkdirSync(bunHashDir, { recursive: true });
    fs.mkdirSync(bunWinDir, { recursive: true });
    const bunWinLink = path.join(bunHashDir, 'global');
    fs.symlinkSync(bunWinDir, bunWinLink);
    fs.writeFileSync(path.join(bunHome, '.bunfig.toml'), `[install]\nglobalDir = "${bunWinLink}" # comment\n`);
    const bunMounts = path.join(sb.root, 'bun-mounts');
    fs.writeFileSync(bunMounts, `drvfs ${fs.realpathSync(bunWinDir)} 9p rw,aname=drvfs 0 0\n`);
    const bunHashRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('bun add -g @openai/codex', { owner: 'bun' }))],
      { env: { HM_TEST_MOUNTS: bunMounts, HOME: bunHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(bunHashRes.status, 2, 'bunfig globalDir with `#` inside quotes must not be truncated before mount check');
    assert.match(bunHashRes.stderr, new RegExp(WSL_HOST_PATH_BLOCKED_SENTINEL));
    fs.writeFileSync(path.join(bunHome, '.bunfig.toml'), '[install]\nglobalBinDir = "\\u002fmnt\\u002fc"\n');
    const bunEscRes = spawnSync(
      'bash',
      ['--noprofile', '--norc', '-c', withTestMounts(buildWslPackageInstallPrelude('bun add -g @openai/codex', { owner: 'bun' }))],
      { env: { HM_TEST_MOUNTS: bunMounts, HOME: bunHome, PATH: '/usr/bin:/bin', HM_WSL_BRIDGE_PIPED: '1' }, encoding: 'utf8', timeout: 15000 }
    );
    assert.equal(bunEscRes.status, 2, 'unparseable unicode escape in bunfig.toml must fail closed');
  }

  // 8. Native unbridged WSL projects under /mnt/c remain allowed when HM_WSL_BRIDGED is not set
  const { isPathOrSubtreeWindowsMountInWsl, isProjectPathWindowsMountInWsl } = await import('../../src/checked-removal.js');
  const prevBridged = process.env.HM_WSL_BRIDGED;
  delete process.env.HM_WSL_BRIDGED;
  try {
    assert.equal(isPathOrSubtreeWindowsMountInWsl('/mnt/c/Users/dev/proj'), false, 'unbridged native WSL /mnt/c project must not be blocked');
    assert.equal(isProjectPathWindowsMountInWsl('/mnt/c/Users/dev/proj', '/mnt/c/Users/dev/proj/CLAUDE.md'), false);
    process.env.HM_WSL_BRIDGED = '1';
    assert.equal(isPathOrSubtreeWindowsMountInWsl('/mnt/c/Users/dev/proj'), true, 'bridged --wsl run must still block /mnt/c project');
  } finally {
    if (prevBridged === undefined) delete process.env.HM_WSL_BRIDGED;
    else process.env.HM_WSL_BRIDGED = prevBridged;
  }
});
