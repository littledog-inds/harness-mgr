import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  buildUtilityUpdateWithheldReason,
  classifyUtilitySource,
  createWingetUtilityOwnerResolver,
  probeWingetUtilityPackageAsync,
  resolveStandaloneInstallerCommand,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
} from '../../src/utilities.js';
import {
  extractValidatedWingetId,
  isDirectWingetUtilityPath,
  isWindowsMsiUtilityPath,
  parseWingetListHasPackageId,
  parseWingetListTableHasPackageId,
  refineWingetUtilityOwnershipAsync,
} from '../../src/winget-owner.js';
import { IS_WIN } from '../../src/platform.js';

const GH_SPEC = {
  id: 'util-gh',
  name: 'GitHub CLI (gh)',
  checkCmd: 'gh',
  githubRepo: 'cli/cli',
  installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'], label: 'winget install --id GitHub.cli -e' },
  installMac: { cmd: 'brew', args: ['install', 'gh'], label: 'brew install gh' },
};

const WINGET_GH_PARTIAL_SOURCE_FAIL_STDOUT = [
  'Failed when searching source: msstore',
  'An unexpected error occurred while executing the command:',
  '0x8a15000f : Data required by the source is missing',
  '',
  'The following packages were found among the remaining sources:',
  'Name       Id         Version Available Source',
  '----------------------------------------------',
  'GitHub CLI GitHub.cli 2.106.1 2.107.0   winget',
  '',
].join('\r\n');

const WINGET_MSSTORE_AGREEMENT_STDERR = [
  "The 'msstore' source requires that you view the following agreements before using.",
  'Do you agree to all the source agreements terms?',
].join('\r\n');

const WINGET_GH_CLEAN_STDOUT = [
  '\uFEFF\x1b]0;winget\x07\r  ████████████████  100%\r\n',
  'Name       Id         Version Available Source',
  '----------------------------------------------',
  'GitHub CLI GitHub.cli 2.106.1 2.107.0   winget',
  '',
].join('\n');

test('#1019: Windows ARM64 Program Files (Arm), extended-length, 8.3 short paths, and realpaths classify safely', () => {
  // Standard & ARM64 Program Files + extended-length prefix
  assert.equal(isWindowsMsiUtilityPath('C:\\Program Files (Arm)\\GitHub CLI\\gh.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('\\\\?\\C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('\\\\?\\C:\\Program Files (Arm)\\GitHub CLI\\gh.exe', { platform: 'win32' }), true);
  assert.equal(
    isWindowsMsiUtilityPath('D:\\ArmApps\\GitHub CLI\\gh.exe', {
      platform: 'win32',
      env: { 'ProgramFiles(Arm)': 'D:\\ArmApps' },
    }),
    true
  );

  // Direct WinGet paths on ARM64 and extended-length / symlink targets
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files (Arm)\\WinGet\\Packages\\GitHub.cli_1\\gh.exe'), true);
  assert.equal(isDirectWingetUtilityPath('\\\\?\\C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\gh.exe'), true);
  assert.equal(
    isDirectWingetUtilityPath('C:\\Users\\Dev\\bin\\gh.exe', {
      platform: 'win32',
      realpathSync: () => 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\GitHub.cli_1\\gh.exe',
    }),
    true
  );

  // 8.3 short path or symlink resolving into Program Files (Arm)
  assert.equal(
    isWindowsMsiUtilityPath('C:\\PROGRA~1\\GITHUB~1\\gh.exe', {
      platform: 'win32',
      realpathSync: () => 'C:\\Program Files\\GitHub CLI\\gh.exe',
    }),
    true
  );
  assert.equal(
    isWindowsMsiUtilityPath('C:\\Users\\Dev\\bin\\gh.exe', {
      platform: 'win32',
      realpathSync: () => 'C:\\Program Files (Arm)\\GitHub CLI\\gh.exe',
    }),
    true
  );

  // Security exclusions: ARM64 WindowsApps, UNC, symlinks into excluded locations, non-Windows
  const rejected = [
    ['C:\\Program Files (Arm)\\WindowsApps\\GitHub.cli\\gh.exe', { platform: 'win32' }],
    ['C:\\Program Files (Arm)\\WinGet\\Packages\\GitHub.cli_1\\gh.exe', { platform: 'win32' }],
    ['\\\\?\\UNC\\fileserver\\share\\Program Files\\GitHub CLI\\gh.exe', { platform: 'win32' }],
    [
      'C:\\Users\\Dev\\bin\\gh.exe',
      { platform: 'win32', realpathSync: () => 'C:\\Program Files (Arm)\\WindowsApps\\GitHub.cli\\gh.exe' },
    ],
    [
      'C:\\Users\\Dev\\bin\\gh.exe',
      { platform: 'win32', realpathSync: () => 'C:\\Users\\Dev\\scoop\\apps\\gh\\current\\bin\\gh.exe' },
    ],
    [
      'C:\\Users\\Dev\\bin\\gh.exe',
      { platform: 'win32', realpathSync: () => '\\\\fileserver\\share\\Program Files\\GitHub CLI\\gh.exe' },
    ],
    ['C:\\Program Files (Arm)\\GitHub CLI\\gh.exe', { platform: 'linux' }],
    ['C:\\Program Files (Arm)\\GitHub CLI\\gh.exe', { platform: 'darwin' }],
  ];
  for (const [p, opts] of rejected) {
    assert.equal(isWindowsMsiUtilityPath(p, opts), false, `must reject ${p}`);
  }
  assert.equal(isDirectWingetUtilityPath('\\\\?\\UNC\\fileserver\\share\\WinGet\\Links\\gh.exe'), false);

  // Non-WinGet Program Files (Arm) binary still gets Program Files withheld reason
  const reason = buildUtilityUpdateWithheldReason({
    source: 'PATH',
    activePath: 'C:\\Program Files (Arm)\\GitHub CLI\\gh.exe',
    platform: 'win32',
  });
  assert.match(reason, /Program Files/i);

  // Symlink resolving into WinGet\Packages classifies directly as winget without probing
  assert.equal(
    classifyUtilitySource('C:\\Users\\Dev\\bin\\gh.exe', 'C:\\Users\\Dev\\bin', true, null, {
      platform: 'win32',
      realpathSync: () => 'C:\\Program Files (Arm)\\WinGet\\Packages\\GitHub.cli_1\\gh.exe',
    }),
    'winget'
  );
});

test('#1019: parseWingetListTableHasPackageId handles BOM/OSC/partial-source failures and rejects error echoes', () => {
  assert.equal(parseWingetListHasPackageId(WINGET_GH_CLEAN_STDOUT, 'GitHub.cli'), true);
  assert.equal(parseWingetListTableHasPackageId(WINGET_GH_CLEAN_STDOUT, 'GitHub.cli'), true);
  assert.equal(parseWingetListTableHasPackageId(WINGET_GH_PARTIAL_SOURCE_FAIL_STDOUT, 'GitHub.cli'), true);

  // Must NOT false-positive on error lines echoing the queried package ID (even after a separator) or substring IDs
  assert.equal(
    parseWingetListTableHasPackageId('No installed package found matching input criteria: GitHub.cli\n', 'GitHub.cli'),
    false
  );
  assert.equal(parseWingetListTableHasPackageId('Error searching for GitHub.cli in msstore\n', 'GitHub.cli'), false);
  assert.equal(
    parseWingetListTableHasPackageId(
      'Header\n----------------\nError searching for GitHub.cli in msstore\n',
      'GitHub.cli'
    ),
    false
  );
  assert.equal(
    parseWingetListTableHasPackageId('Header\n----------------\nError searching for GitHub.cli\n', 'GitHub.cli'),
    false
  );
  assert.equal(
    parseWingetListTableHasPackageId(
      'Name Id Version\n----------------\nGitHub CLI GitHub.cli < 2.106.1\n',
      'GitHub.cli'
    ),
    true
  );
  assert.equal(
    parseWingetListTableHasPackageId(
      'Name Id Version\n----------------\nGitHub CLI GitHub.cli.nightly 2.0.0\n',
      'GitHub.cli'
    ),
    false
  );
});

test('#1019: sync and async WinGet probes succeed on partial msstore failure and retry with --source winget on msstore agreement block', async () => {
  const ghArmPath = 'C:\\Program Files (Arm)\\GitHub CLI\\gh.exe';

  // Case A: non-zero exit due to msstore failure, but stdout already includes valid winget table row
  const syncPartialCalls = [];
  const syncPartial = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) => {
      syncPartialCalls.push(args);
      return { ok: false, stdout: WINGET_GH_PARTIAL_SOURCE_FAIL_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(syncPartial.isOwned('GitHub.cli', ghArmPath), true);
  assert.deepEqual(syncPartialCalls, [['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']]);

  const asyncPartialCalls = [];
  const asyncPartialOwned = await probeWingetUtilityPackageAsync('GitHub.cli', {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) => {
      asyncPartialCalls.push(args);
      return { ok: false, stdout: WINGET_GH_PARTIAL_SOURCE_FAIL_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(asyncPartialOwned, true);
  assert.deepEqual(asyncPartialCalls, [['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']]);

  // Case B: msstore source agreement error blocks default query -> retries once with --source winget (never accepts agreements)
  const syncRetryCalls = [];
  const syncRetry = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (_cmd, args) => {
      syncRetryCalls.push(args);
      if (args.includes('--source')) {
        return { ok: true, stdout: WINGET_GH_CLEAN_STDOUT, stderr: '', timedOut: false, error: null };
      }
      return { ok: false, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR, timedOut: false, error: null };
    },
  });
  assert.equal(syncRetry.isOwned('GitHub.cli', ghArmPath), true);
  assert.deepEqual(syncRetryCalls, [
    ['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity'],
    ['list', '--id', 'GitHub.cli', '-e', '--source', 'winget', '--disable-interactivity'],
  ]);
  for (const args of syncRetryCalls) {
    assert.ok(!args.some((a) => /accept/i.test(a)), 'must never accept WinGet source agreements');
  }

  const asyncRetryCalls = [];
  const asyncRetryOwned = await probeWingetUtilityPackageAsync('GitHub.cli', {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) => {
      asyncRetryCalls.push(args);
      if (args.includes('--source')) {
        return { ok: true, stdout: WINGET_GH_CLEAN_STDOUT, stderr: '', timedOut: false, error: null };
      }
      return { ok: false, stdout: WINGET_MSSTORE_AGREEMENT_STDERR, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(asyncRetryOwned, true);
  assert.deepEqual(asyncRetryCalls, [
    ['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity'],
    ['list', '--id', 'GitHub.cli', '-e', '--source', 'winget', '--disable-interactivity'],
  ]);

  // Case C: when --source winget retry also fails (e.g. winget agreements not accepted), stays false
  const bothFailCalls = [];
  const bothFailOwned = await probeWingetUtilityPackageAsync('GitHub.cli', {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) => {
      bothFailCalls.push(args);
      return { ok: false, stdout: WINGET_MSSTORE_AGREEMENT_STDERR, stderr: '', timedOut: false, error: null };
    },
  });
  assert.equal(bothFailOwned, false);
  assert.equal(bothFailCalls.length, 2);

  // Case D: clean not-found does NOT trigger a retry
  const notFoundCalls = [];
  const notFoundOwned = await probeWingetUtilityPackageAsync('GitHub.cli', {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) => {
      notFoundCalls.push(args);
      return { ok: false, stdout: 'No installed package found matching input criteria.\n', stderr: '', error: null };
    },
  });
  assert.equal(notFoundOwned, false);
  assert.equal(notFoundCalls.length, 1);

  // Case D2: async --source winget retry shares one deadline and never exceeds caller timeoutMs
  let clock = 1000;
  const retryTimeouts = [];
  const deadlineOwned = await probeWingetUtilityPackageAsync('GitHub.cli', {
    platform: 'win32',
    env: {},
    timeoutMs: 5000,
    now: () => clock,
    runCapture: async (_cmd, args, opts) => {
      retryTimeouts.push(opts.timeoutMs);
      if (!args.includes('--source')) {
        clock += 3200;
        return { ok: false, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR, error: null };
      }
      return { ok: true, stdout: WINGET_GH_CLEAN_STDOUT, stderr: '' };
    },
  });
  assert.equal(deadlineOwned, true);
  assert.deepEqual(retryTimeouts, [5000, 1800]);

  let expiredClock = 1000;
  let expiredCalls = 0;
  const expiredOwned = await probeWingetUtilityPackageAsync('GitHub.cli', {
    platform: 'win32',
    env: {},
    timeoutMs: 5000,
    now: () => expiredClock,
    runCapture: async () => {
      expiredCalls += 1;
      expiredClock += 5000;
      return { ok: false, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR, error: null };
    },
  });
  assert.equal(expiredOwned, false);
  assert.equal(expiredCalls, 1, 'must skip retry when timeout budget is exhausted');

  // Case E: refineWingetUtilityOwnershipAsync falls back to row.installWin when catalogEntry lacks installWin
  const rows = [
    {
      id: 'util-gh',
      installed: true,
      activePath: ghArmPath,
      activeDir: 'C:\\Program Files (Arm)\\GitHub CLI',
      source: 'PATH',
      installWin: GH_SPEC.installWin,
      updateAction: null,
      updateWithheldReason: 'Managed by system package manager (Program Files) — update via your OS package manager.',
      updateGuidance: null,
    },
  ];
  await refineWingetUtilityOwnershipAsync(rows, [{ id: 'util-gh', checkCmd: 'gh' }], {
    platform: 'win32',
    env: {},
    runCapture: async (_cmd, args) => {
      if (args.includes('--source')) {
        return { ok: true, stdout: WINGET_GH_CLEAN_STDOUT, stderr: '' };
      }
      return { ok: false, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR, error: null };
    },
  });
  assert.equal(rows[0].source, 'winget');
  assert.deepEqual(rows[0].updateAction, {
    cmd: 'winget',
    args: ['upgrade', '--id', 'GitHub.cli', '-e'],
    label: 'winget upgrade --id GitHub.cli -e',
  });
  assert.equal(rows[0].updateWithheldReason, null);
});

test('#1019: resolveStandaloneInstallerCommand recognizes WindowsApps winget.exe aliases on EINVAL, EIO, and ENOENT from statSync', (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1019-winapps-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const repoDir = path.join(root, 'repo');
  const fakeHome = path.join(root, 'home');
  const winAppsDir = path.join(fakeHome, 'AppData', 'Local', 'Microsoft', 'WindowsApps');
  const otherDir = path.join(root, 'other-bin');
  fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
  fs.mkdirSync(winAppsDir, { recursive: true });
  fs.mkdirSync(otherDir, { recursive: true });

  const aliasExe = path.join(winAppsDir, 'winget.exe');
  const otherExe = path.join(otherDir, 'winget.exe');
  const norm = (p) => path.resolve(p).toLowerCase();

  for (const statErrCode of ['EINVAL', 'EIO', 'ENOENT']) {
    const makeErr = (code, p) => Object.assign(new Error(`${code}: ${p}`), { code });
    const aliasFs = {
      statSync(p) {
        const k = norm(p);
        if (k === norm(aliasExe) || k === norm(otherExe)) throw makeErr(statErrCode, p);
        return fs.statSync(p);
      },
      lstatSync(p) {
        const k = norm(p);
        if (k === norm(aliasExe) || k === norm(otherExe)) {
          return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0 };
        }
        throw makeErr('ENOENT', p);
      },
      existsSync: () => false,
    };

    const res = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: fakeHome,
      pathEnv: winAppsDir,
      fs: aliasFs,
    });
    assert.equal(res.ok, true, `WindowsApps winget.exe should resolve when statSync throws ${statErrCode}`);
    assert.equal(res.path, aliasExe);

    // Non-WindowsApps dir throwing the same error must NOT resolve
    const nonWinApps = resolveStandaloneInstallerCommand('winget', {
      platform: 'win32',
      cwd: repoDir,
      homeDir: path.join(root, 'empty-home'),
      localAppDataDir: path.join(root, 'empty-local'),
      pathEnv: otherDir,
      fs: aliasFs,
    });
    assert.equal(nonWinApps.ok, false, `Non-WindowsApps ${statErrCode} must not resolve`);
  }

  // Truly missing winget.exe in WindowsApps (both statSync and lstatSync throw ENOENT) returns ok: false
  const missingFs = {
    statSync(p) {
      if (norm(p) === norm(aliasExe)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.statSync(p);
    },
    lstatSync() {
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    existsSync: () => false,
  };
  const missingRes = resolveStandaloneInstallerCommand('winget', {
    platform: 'win32',
    cwd: repoDir,
    homeDir: fakeHome,
    pathEnv: winAppsDir,
    fs: missingFs,
  });
  assert.equal(missingRes.ok, false, 'missing WindowsApps winget.exe must not resolve');

  // Ordinary dangling symlink in WindowsApps (statSync ENOENT, readlinkSync returns target) must NOT resolve
  const danglingFs = {
    statSync(p) {
      if (norm(p) === norm(aliasExe)) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
      return fs.statSync(p);
    },
    lstatSync(p) {
      if (norm(p) === norm(aliasExe)) {
        return { isFile: () => false, isDirectory: () => false, isSymbolicLink: () => true, size: 0 };
      }
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    readlinkSync(p) {
      if (norm(p) === norm(aliasExe)) return 'C:\\Missing\\winget.exe';
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    existsSync: () => false,
  };
  const danglingRes = resolveStandaloneInstallerCommand('winget', {
    platform: 'win32',
    cwd: repoDir,
    homeDir: fakeHome,
    pathEnv: winAppsDir,
    fs: danglingFs,
  });
  assert.equal(danglingRes.ok, false, 'dangling symlink in WindowsApps must not resolve');
});

test('#1019: scanInstalledUtilities and scanInstalledUtilitiesAsync detect Windows ARM64 util-gh under ProgramFiles(Arm) with msstore fallback', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1019-arm64-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const armPfDir = path.join(tmpRoot, 'Program Files (Arm)');
  const ghDir = path.join(armPfDir, 'GitHub CLI');
  fs.mkdirSync(ghDir, { recursive: true });

  const ghBin = path.join(ghDir, IS_WIN ? 'gh.cmd' : 'gh');
  fs.writeFileSync(ghBin, IS_WIN ? '@echo off\r\necho gh version 2.106.1\r\n' : '#!/bin/sh\necho "gh version 2.106.1"\n', {
    encoding: 'utf8',
    mode: 0o755,
  });

  const registry = { utilities: [GH_SPEC] };
  const env = { 'ProgramFiles(Arm)': armPfDir, HOME: tmpRoot, USERPROFILE: tmpRoot };

  const syncList = scanInstalledUtilities({
    registry,
    platform: 'win32',
    pathEnv: ghDir,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    skipCacheWrite: true,
    wingetProbeRunner: (_cmd, args) => {
      if (args.includes('--source')) {
        return { ok: true, stdout: WINGET_GH_CLEAN_STDOUT, stderr: '', timedOut: false, error: null };
      }
      return { ok: false, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR, timedOut: false, error: null };
    },
  });

  const asyncList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv: ghDir,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    skipCacheWrite: true,
    wingetRunCapture: async (_cmd, args) => {
      if (args.includes('--source')) {
        return { ok: true, stdout: WINGET_GH_CLEAN_STDOUT, stderr: '' };
      }
      return { ok: false, stdout: '', stderr: WINGET_MSSTORE_AGREEMENT_STDERR, error: null };
    },
  });

  for (const [label, list] of [
    ['sync', syncList],
    ['async', asyncList],
  ]) {
    const gh = list.find((u) => u.id === 'util-gh');
    assert.equal(gh?.source, 'winget', `${label}: ARM64 util-gh source must be winget`);
    assert.deepEqual(gh?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'GitHub.cli', '-e'],
      label: 'winget upgrade --id GitHub.cli -e',
    });
    assert.equal(gh?.updateWithheldReason, null);
    assert.equal(extractValidatedWingetId(GH_SPEC), 'GitHub.cli');
  }
});
