import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  buildDoctorReport,
  checkHmInstallHygiene,
  detectCloudSyncProvider,
  runDoctorDiagnostics,
} from '../../src/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const INSTALL_PS1 = path.join(REPO_ROOT, 'scripts', 'install.ps1');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');

// Match test/cli/installers.test.js for cold PowerShell starts and Git Bash subprocesses on busy Windows runners.
const INSTALLER_TIMEOUT_MS = process.platform === 'win32' ? 120_000 : 30_000;

function makeTempDir(t, prefix = 'hm-256-') {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  let dir = raw;
  try {
    dir = fs.realpathSync.native(raw);
  } catch {
    dir = raw;
  }
  t.after(() => {
    rmTemp(dir);
  });
  return dir;
}

function writeExecutable(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  if (process.platform !== 'win32') {
    fs.chmodSync(filePath, 0o755);
  }
}

function createFakeHmPackage(appDir, { version = '2.8.1', mode = 'release' } = {}) {
  fs.mkdirSync(path.join(appDir, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(appDir, 'package.json'),
    JSON.stringify({ name: 'harness-mgr', version, bin: { hm: 'bin/hm.js', 'harness-mgr': 'bin/hm.js' } }, null, 2),
    'utf8'
  );
  writeExecutable(path.join(appDir, 'bin', 'hm.js'), '#!/usr/bin/env node\nconsole.log("hm");\n');
  if (mode === 'release') {
    fs.writeFileSync(
      path.join(appDir, '.hm-installer-release.json'),
      JSON.stringify({ managedBy: 'harness-mgr-installer', mode: 'release', version }, null, 2),
      'utf8'
    );
  } else if (mode === 'git') {
    fs.mkdirSync(path.join(appDir, '.git'), { recursive: true });
  }
  return path.join(appDir, 'bin', 'hm.js');
}

function createWindowsInstallerShim(binDir, entryPath, { includeLegacyPs1 = false } = {}) {
  fs.mkdirSync(binDir, { recursive: true });
  const hmCmd = path.join(binDir, 'hm.cmd');
  const hmShimJson = path.join(binDir, 'hm-shim.json');
  const hmShimMjs = path.join(binDir, 'hm-shim.mjs');
  const hmShimPs1 = path.join(binDir, 'hm-shim.ps1');

  fs.writeFileSync(
    hmShimJson,
    JSON.stringify({ managedBy: 'harness-mgr-shim', node: process.execPath, entry: entryPath }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    hmShimMjs,
    [
      '// harness-mgr-shim',
      "import { readFileSync } from 'node:fs';",
      "const configPath = new URL('./hm-shim.json', import.meta.url);",
      "const config = JSON.parse(readFileSync(configPath, 'utf8'));",
      "if (!config?.entry) { console.error('hm-shim: missing entry path in hm-shim.json'); process.exit(1); }",
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    hmShimPs1,
    [
      '# harness-mgr-shim',
      "$cfgPath = Join-Path $PSScriptRoot 'hm-shim.json'",
      'exit 0',
    ].join('\r\n') + '\r\n',
    'utf8'
  );
  fs.writeFileSync(
    hmCmd,
    [
      '@echo off',
      ':: harness-mgr-shim',
      'setlocal DisableDelayedExpansion',
      `"${process.execPath}" "%~dp0hm-shim.mjs" %*`,
      'exit /b %ERRORLEVEL%',
    ].join('\r\n') + '\r\n',
    'utf8'
  );
  if (includeLegacyPs1) {
    fs.writeFileSync(
      path.join(binDir, 'hm.ps1'),
      "# harness-mgr-shim\r\n$cfgPath = Join-Path $PSScriptRoot 'hm-shim.json'\r\n",
      'utf8'
    );
  }
  return { hmCmd, hmShimJson, hmShimMjs, hmShimPs1 };
}

function createWindowsNpmGlobalShims(npmBinDir, { version = '2.9.0' } = {}) {
  const pkgDir = path.join(npmBinDir, 'node_modules', 'harness-mgr');
  createFakeHmPackage(pkgDir, { version, mode: 'npm' });

  const cmdBody = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "node"  "%dp0%\\node_modules\\harness-mgr\\bin\\hm.js" %*',
  ].join('\r\n') + '\r\n';

  const ps1Body = [
    '#!/usr/bin/env pwsh',
    '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
    '& "node.exe"  "$basedir/node_modules/harness-mgr/bin/hm.js" $args',
  ].join('\r\n') + '\r\n';

  const shBody = [
    '#!/bin/sh',
    'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
    'exec node  "$basedir/node_modules/harness-mgr/bin/hm.js" "$@"',
  ].join('\n') + '\n';

  for (const name of ['hm', 'harness-mgr']) {
    writeExecutable(path.join(npmBinDir, `${name}.cmd`), cmdBody);
    writeExecutable(path.join(npmBinDir, `${name}.ps1`), ps1Body);
    writeExecutable(path.join(npmBinDir, name), shBody);
  }

  return { npmBinDir, pkgDir, hmCmd: path.join(npmBinDir, 'hm.cmd') };
}

function createPosixInstallerWrapper(binDir, entryPath) {
  const wrapperPath = path.join(binDir, 'hm');
  const quoted = `'${entryPath.replace(/'/g, "'\\''")}'`;
  writeExecutable(
    wrapperPath,
    `#!/usr/bin/env sh\n# harness-mgr-shim\nset -eu\nexec node ${quoted} "$@"\n`
  );
  return wrapperPath;
}

function findPowerShellBinary() {
  const candidates = process.platform === 'win32' ? ['pwsh', 'powershell.exe'] : ['pwsh'];
  for (const bin of candidates) {
    const probe = spawnSync(
      bin,
      ['-NoProfile', '-NonInteractive', '-Command', '[System.Diagnostics.Process]::GetCurrentProcess().MainModule.FileName'],
      {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: INSTALLER_TIMEOUT_MS,
      }
    );
    if (probe.error && probe.error.code !== 'ENOENT') throw probe.error;
    if (!probe.error && probe.status === 0) {
      const resolved = (probe.stdout || '').trim();
      if (path.isAbsolute(resolved) && fs.existsSync(resolved)) return resolved;
      assert.notEqual(process.platform, 'win32', 'PowerShell probe did not return an absolute executable path');
      return bin;
    }
  }
  return null;
}

function findBashBinary() {
  const candidates = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
        path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'usr', 'bin', 'bash.exe'),
      ]
    : ['bash'];
  for (const bin of candidates) {
    if (process.platform === 'win32' && !fs.existsSync(bin)) continue;
    const probe = spawnSync(bin, ['--version'], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: INSTALLER_TIMEOUT_MS,
    });
    if (probe.error && probe.error.code !== 'ENOENT') throw probe.error;
    if (!probe.error && probe.status === 0) return bin;
  }
  return null;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. PATH shadowing & sibling shim deduplication
// ═════════════════════════════════════════════════════════════════════════════

test('#256: single install on PATH (release or npm with sibling shims) emits NO shadowing warning', (t) => {
  const tmp = makeTempDir(t);
  const npmBin = path.join(tmp, 'npm');
  createWindowsNpmGlobalShims(npmBin, { version: '2.9.0' });

  // Windows: hm, hm.cmd, hm.ps1, harness-mgr, harness-mgr.cmd, harness-mgr.ps1 in SAME dir -> ONE npm install!
  const res = checkHmInstallHygiene({
    pathEnv: npmBin,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: {},
  });

  assert.equal(res.isShadowed, false);
  assert.equal(res.installs.length, 1, 'Sibling npm shims in the same bin dir must deduplicate to 1 install');
  assert.equal(res.active?.installType, 'npm');
  assert.equal(res.active?.version, '2.9.0');
  assert.deepEqual(res.shadowed, []);
  assert.equal(res.items.length, 0);
  assert.ok(res.active.shims.length >= 6, 'All 6 sibling shims should be tracked under the single npm install');
  assert.deepEqual([...res.active.commands].sort(), ['harness-mgr', 'hm']);
});

test('#256: legacy ~/.local/bin/hm.cmd + hm-shim.* shadowing global npm install emits actionable warning preserving config.json', (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'home', '.local', 'bin');
  const releaseApp = path.join(tmp, 'home', 'AppData', 'Local', 'harness-mgr', 'app');
  const npmBin = path.join(tmp, 'home', 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.7.0', mode: 'release' });
  const shims = createWindowsInstallerShim(localBin, releaseEntry);
  const npm = createWindowsNpmGlobalShims(npmBin, { version: '2.8.1' });

  const res = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: {},
  });

  assert.equal(res.isShadowed, true);
  assert.equal(res.installs.length, 2);
  assert.equal(res.active?.execPath, shims.hmCmd);
  assert.equal(res.active?.installType, 'release');
  assert.equal(res.active?.version, '2.7.0');
  assert.equal(res.shadowed.length, 1);
  assert.equal(res.shadowed[0].execPath, npm.hmCmd);
  assert.equal(res.shadowed[0].installType, 'npm');
  assert.equal(res.shadowed[0].version, '2.8.1');

  const warnItem = res.items.find((it) => it.kind === 'hm-shadowed');
  assert.ok(warnItem, 'Expected hm-shadowed diagnostic item');
  assert.equal(warnItem.severity, 'warn');
  assert.match(warnItem.detail, /hm\.cmd/);
  assert.match(warnItem.detail, /release/);
  assert.match(warnItem.detail, /npm/);
  assert.match(warnItem.detail, /Remove-Item -Force -LiteralPath/);
  assert.match(warnItem.detail, /hm-shim\.json/);
  assert.match(warnItem.detail, /config\.json/);

  const activeShimCmd = res.cleanupCommands.find((c) => c.role === 'active' && c.command?.includes('hm-shim.json'));
  assert.ok(activeShimCmd, 'Expected copy-pasteable Remove-Item command for stale hm-shim.* files');
  assert.ok(activeShimCmd.command.includes('-LiteralPath'));
  assert.ok(activeShimCmd.command.includes('hm.cmd'));
  assert.ok(activeShimCmd.command.includes('hm-shim.mjs'));
  assert.ok(activeShimCmd.command.includes('hm-shim.ps1'));
  assert.match(activeShimCmd.note, /%LOCALAPPDATA%\\harness-mgr\\config\.json/);

  const appDirCmd = res.cleanupCommands.find((c) => c.role === 'active' && c.command?.includes('-Recurse'));
  assert.ok(appDirCmd, 'Expected optional release app dir cleanup command');
  assert.ok(appDirCmd.command.includes('-LiteralPath'));
  assert.match(appDirCmd.note, /%LOCALAPPDATA%\\harness-mgr\\config\.json/);

  const npmUninstallCmd = res.cleanupCommands.find((c) => c.role === 'shadowed' && c.installType === 'npm');
  assert.ok(npmUninstallCmd?.command?.startsWith('npm uninstall -g --prefix '));
  assert.ok(npmUninstallCmd?.command?.includes(npmBin));
  assert.ok(npmUninstallCmd?.command?.endsWith(' harness-mgr'));

  // Verify nothing on disk was deleted or mutated
  assert.equal(fs.existsSync(shims.hmCmd), true);
  assert.equal(fs.existsSync(shims.hmShimJson), true);
  assert.equal(fs.existsSync(npm.hmCmd), true);
});

test('#256: POSIX installer wrapper shadowing Homebrew Cellar & git checkout never suggests deleting git checkout', (t) => {
  const tmp = makeTempDir(t);
  const localBin = path.join(tmp, 'local-bin');
  const releaseApp = path.join(tmp, 'share', 'harness-mgr', 'app');
  const gitRepo = path.join(tmp, 'src', 'harness-mgr');
  const gitBin = path.join(tmp, 'git-bin');
  const brewPrefix = path.join(tmp, 'brew-root');
  const brewBin = path.join(brewPrefix, 'bin');
  const brewKeg = path.join(brewPrefix, 'Cellar', 'harness-mgr', '2.8.1', 'libexec', 'lib', 'node_modules', 'harness-mgr');
  const brewCliPath = path.join(brewBin, 'brew');
  writeExecutable(brewCliPath, '#!/bin/sh\necho brew\n');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.7.0', mode: 'release' });
  const wrapperPath = createPosixInstallerWrapper(localBin, releaseEntry.replace(/\\/g, '/'));

  const gitEntry = createFakeHmPackage(gitRepo, { version: '2.9.0', mode: 'git' }).replace(/\\/g, '/');
  writeExecutable(
    path.join(gitBin, 'hm'),
    `#!/usr/bin/env sh\nexec node '${gitEntry.replace(/'/g, "'\\''")}' "$@"\n`
  );

  const brewEntry = createFakeHmPackage(brewKeg, { version: '2.8.1', mode: 'npm' }).replace(/\\/g, '/');
  writeExecutable(
    path.join(brewBin, 'hm'),
    `#!/bin/bash\nexec node "${brewEntry}" "$@"\n`
  );
  writeExecutable(
    path.join(brewBin, 'harness-mgr'),
    `#!/bin/bash\nexec node "${brewEntry}" "$@"\n`
  );

  const res = checkHmInstallHygiene({
    validDirs: [localBin, brewBin, gitBin],
    platform: 'darwin',
    env: {},
  });

  assert.equal(res.isShadowed, true);
  assert.equal(res.installs.length, 3, 'Homebrew hm + harness-mgr should deduplicate into 1 homebrew install');
  assert.equal(res.active?.execPath, wrapperPath);
  assert.equal(res.active?.installType, 'release');
  assert.equal(res.shadowed[0].installType, 'homebrew');
  assert.equal(res.shadowed[1].installType, 'git');

  // Unverified user-writable Cellar prefix must NOT recommend executing an unverified brew binary
  const brewCleanup = res.cleanupCommands.find((c) => c.installType === 'homebrew');
  assert.ok(brewCleanup, 'Expected homebrew guidance entry');
  assert.equal(brewCleanup.command, null, 'Must withhold executable brew command for non-standard Cellar prefix');
  assert.match(brewCleanup.note, /Homebrew installation/i);
  // Installer wrapper cleanup uses rm -f
  assert.ok(res.cleanupCommands.some((c) => c.command.startsWith('rm -f ') && c.command.includes(wrapperPath)));
  // MUST NEVER suggest deleting the user git checkout directory!
  const gitCleanup = res.cleanupCommands.filter((c) => c.installType === 'git');
  for (const gc of gitCleanup) {
    assert.equal(/\brm\s+-rf?\b|\bRemove-Item\b/i.test(gc.command), false, `Must never suggest deleting git checkout: ${gc.command}`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Cloud-synced git checkout detection
// ═════════════════════════════════════════════════════════════════════════════

test('#256: detectCloudSyncProvider recognizes OneDrive, Dropbox, iCloud Drive, and Google Drive without false positives', () => {
  assert.equal(detectCloudSyncProvider('C:\\Users\\alice\\OneDrive\\repos\\harness-mgr', { platform: 'win32' })?.provider, 'OneDrive');
  assert.equal(detectCloudSyncProvider('C:\\Users\\alice\\OneDrive - Contoso\\harness-mgr', { platform: 'win32' })?.provider, 'OneDrive');
  assert.equal(detectCloudSyncProvider('/Users/alice/Library/CloudStorage/OneDrive-Personal/harness-mgr', { platform: 'darwin' })?.provider, 'OneDrive');
  assert.equal(detectCloudSyncProvider('/Users/alice/Dropbox/src/harness-mgr', { platform: 'darwin' })?.provider, 'Dropbox');
  assert.equal(detectCloudSyncProvider('C:\\Users\\alice\\Dropbox (Personal)\\harness-mgr', { platform: 'win32' })?.provider, 'Dropbox');
  assert.equal(
    detectCloudSyncProvider('/Users/alice/Library/Mobile Documents/com~apple~CloudDocs/dev/harness-mgr', { platform: 'darwin' })?.provider,
    'iCloud Drive'
  );
  assert.equal(detectCloudSyncProvider('C:\\Users\\alice\\iCloudDrive\\harness-mgr', { platform: 'win32' })?.provider, 'iCloud Drive');
  assert.equal(detectCloudSyncProvider('/Users/alice/Google Drive/My Drive/harness-mgr', { platform: 'darwin' })?.provider, 'Google Drive');
  assert.equal(
    detectCloudSyncProvider('/Users/alice/Library/CloudStorage/GoogleDrive-alice@example.com/My Drive/harness-mgr', { platform: 'darwin' })?.provider,
    'Google Drive'
  );

  // Non-cloud paths must NOT match
  assert.equal(detectCloudSyncProvider('C:\\Users\\alice\\src\\harness-mgr', { platform: 'win32' }), null);
  assert.equal(detectCloudSyncProvider('/home/alice/src/harness-mgr', { platform: 'linux' }), null);
  assert.equal(detectCloudSyncProvider('/Users/alice/projects/onedrive-cli/harness-mgr', { platform: 'darwin' }), null);
});

test('#256: active git checkout inside OneDrive, Dropbox, or iCloud Drive emits cloud-git warning; ~/src does not', (t) => {
  const tmp = makeTempDir(t);

  const cloudCases = [
    { rel: ['OneDrive', 'repos', 'harness-mgr'], expected: 'OneDrive', platform: 'win32' },
    { rel: ['Dropbox', 'dev', 'harness-mgr'], expected: 'Dropbox', platform: 'darwin' },
    { rel: ['Library', 'Mobile Documents', 'com~apple~CloudDocs', 'harness-mgr'], expected: 'iCloud Drive', platform: 'darwin' },
  ];

  for (const tc of cloudCases) {
    const repoDir = path.join(tmp, ...tc.rel);
    createFakeHmPackage(repoDir, { version: '2.8.1', mode: 'git' });

    const diag = runDoctorDiagnostics({
      harnesses: [],
      configFiles: [],
      pathEnv: '',
      env: {},
      platform: tc.platform,
      hmInstallDir: repoDir,
    });

    assert.equal(diag.hmInstall?.cloudSync?.provider, tc.expected);
    assert.equal(diag.summary.cloudSyncedHmGit, true);
    const cloudItem = diag.items.find((it) => it.kind === 'hm-cloud-git');
    assert.ok(cloudItem, `Expected hm-cloud-git warning for ${tc.expected}`);
    assert.equal(cloudItem.severity, 'warn');
    assert.match(cloudItem.detail, /\.git\/worktrees/);
    assert.match(cloudItem.detail, /\.git\/objects/);
    assert.match(cloudItem.detail, /~\/src\/harness-mgr/);
    assert.match(cloudItem.detail, /npm/i);
    assert.match(cloudItem.detail, /release archive/i);
  }

  // Non-cloud ~/src checkout -> NO cloud-git warning
  const cleanRepo = path.join(tmp, 'src', 'harness-mgr');
  createFakeHmPackage(cleanRepo, { version: '2.8.1', mode: 'git' });
  const cleanDiag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    pathEnv: '',
    env: {},
    platform: 'linux',
    hmInstallDir: cleanRepo,
  });
  assert.equal(cleanDiag.hmInstall?.cloudSync, null);
  assert.equal(cleanDiag.summary.cloudSyncedHmGit, false);
  assert.equal(cleanDiag.items.some((it) => it.kind === 'hm-cloud-git'), false);

  // Release archive install inside a OneDrive folder is NOT a git checkout -> NO cloud-git warning
  const releaseInCloud = path.join(tmp, 'OneDrive', 'apps', 'harness-mgr');
  createFakeHmPackage(releaseInCloud, { version: '2.8.1', mode: 'release' });
  const relDiag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    pathEnv: '',
    env: {},
    platform: 'win32',
    hmInstallDir: releaseInCloud,
  });
  assert.equal(relDiag.hmInstall?.cloudSync, null);
  assert.equal(relDiag.items.some((it) => it.kind === 'hm-cloud-git'), false);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. CLI text, --json, and redacted --report integration
// ═════════════════════════════════════════════════════════════════════════════

test('#256: hm doctor CLI (text, --json, --report) surfaces shadowed installs and redacts home paths', (t) => {
  const tmp = makeTempDir(t);
  const fakeHome = path.join(tmp, 'alice-home-secret');
  const localBin = path.join(fakeHome, '.local', 'bin');
  const releaseApp = path.join(fakeHome, 'AppData', 'Local', 'harness-mgr', 'app');
  let npmBin = path.join(fakeHome, 'AppData', 'Roaming', 'npm');

  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.7.0', mode: 'release' });
  if (process.platform === 'win32') {
    createWindowsInstallerShim(localBin, releaseEntry);
    createWindowsNpmGlobalShims(npmBin, { version: '2.8.1' });
  } else {
    createPosixInstallerWrapper(localBin, releaseEntry);
    const npmPrefix = path.join(fakeHome, 'npm-global');
    const npmPosixBin = path.join(npmPrefix, 'bin');
    const npmPkg = path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr');
    createFakeHmPackage(npmPkg, { version: '2.8.1', mode: 'npm' });
    writeExecutable(
      path.join(npmPosixBin, 'hm'),
      '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../lib/node_modules/harness-mgr/bin/hm.js" "$@"\n'
    );
    npmBin = npmPosixBin;
  }

  // Expose ONLY isolated fixture directories on PATH (never host Node dir where global hm might exist)
  const sep = process.platform === 'win32' ? ';' : ':';
  const basePath = `${localBin}${sep}${npmBin}`;
  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
    NO_COLOR: '1',
    PATH: basePath,
    ...(process.platform === 'win32' ? { Path: basePath } : {}),
  };

  // 1. hm doctor --json
  const jsonRes = spawnSync(process.execPath, [HM_BIN, 'doctor', '--json'], {
    cwd: tmp,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(jsonRes.status, 0, `doctor --json failed:\n${jsonRes.stderr}`);
  const parsed = JSON.parse(jsonRes.stdout);
  assert.equal(parsed.hmInstall?.isShadowed, true);
  assert.equal(parsed.hmInstall?.active?.installType, 'release');
  assert.equal(parsed.hmInstall?.shadowed?.length, 1);
  assert.equal(parsed.hmInstall?.shadowed?.[0]?.installType, 'npm');
  assert.ok(parsed.hmInstall?.cleanupCommands?.length >= 2);
  assert.ok(parsed.items.some((it) => it.kind === 'hm-shadowed' && it.severity === 'warn'));

  // 2. hm doctor (text)
  const textRes = spawnSync(process.execPath, [HM_BIN, 'doctor'], {
    cwd: tmp,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
  assert.equal(textRes.status, 0, `doctor text failed:\n${textRes.stderr}`);
  assert.match(textRes.stdout, /\[HM PATH\]/);
  assert.match(textRes.stdout, /Active:/);
  assert.match(textRes.stdout, /Shadowed:/);
  assert.match(textRes.stdout, /npm uninstall -g --prefix /);

  // 3. buildDoctorReport redaction (homeDir -> ~)
  const diag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    homeDir: fakeHome,
    pathEnv: basePath,
    env: {},
    platform: process.platform,
  });
  const report = buildDoctorReport({
    appVersion: '2.8.1',
    platform: process.platform,
    arch: process.arch,
    nodeVersion: process.version,
    homeDir: fakeHome,
    harnesses: [],
    diagnostics: diag,
  });
  assert.match(report, /### Harness Manager Install/);
  assert.match(report, /\*\*Shadowed Installs:\*\* 1/);
  assert.equal(report.includes('alice-home-secret'), false, 'Doctor report must redact home directory path');
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Installer post-install shadowing checks (install.ps1 & install.sh)
// ═════════════════════════════════════════════════════════════════════════════

test('#256: scripts/install.ps1 shadow check parses cleanly and deduplicates sibling npm shims', (t) => {
  const psBin = findPowerShellBinary();
  if (!psBin) {
    t.skip('pwsh / powershell.exe not available');
    return;
  }

  // Verify AST parse with zero syntax errors
  const parseRes = spawnSync(
    psBin,
    [
      '-NoProfile',
      '-NonInteractive',
      '-Command',
      '$t=$null;$e=$null;$a=[System.Management.Automation.Language.Parser]::ParseFile($env:HM_PS1,[ref]$t,[ref]$e);if($null -eq $a -or $e.Count -gt 0){$e|ForEach-Object{[Console]::Error.WriteLine($_)};exit 1}',
    ],
    {
      env: { ...process.env, HM_PS1: INSTALL_PS1 },
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: INSTALLER_TIMEOUT_MS,
    }
  );
  assert.ifError(parseRes.error);
  assert.equal(parseRes.status, 0, `install.ps1 parse error:\n${parseRes.stderr}`);

  if (process.platform !== 'win32') {
    return;
  }

  // Runtime test via `-CheckOnly` with an earlier npm dir containing 6 sibling shims
  const tmp = makeTempDir(t);
  const home = path.join(tmp, 'home');
  const localAppData = path.join(tmp, 'localappdata');
  const npmBin = path.join(tmp, 'npm-preceding');
  const installDir = path.join(localAppData, 'harness-mgr', 'app');
  const emptyFonts = path.join(tmp, 'fonts');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(emptyFonts, { recursive: true });
  createWindowsNpmGlobalShims(npmBin, { version: '2.8.1' });

  const sysRoot = process.env.SystemRoot || 'C:\\Windows';
  const testPath = [
    npmBin,
    path.dirname(process.execPath),
    path.join(sysRoot, 'System32'),
    sysRoot,
    path.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0'),
  ].join(';');

  const env = {
    SystemRoot: sysRoot,
    WINDIR: sysRoot,
    COMSPEC: process.env.COMSPEC || path.join(sysRoot, 'System32', 'cmd.exe'),
    PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1',
    USERPROFILE: home,
    HOME: home,
    LOCALAPPDATA: localAppData,
    APPDATA: path.join(tmp, 'appdata'),
    TEMP: tmp,
    TMP: tmp,
    Path: testPath,
    // A fresh LOCALAPPDATA otherwise makes PowerShell index unrelated runner modules.
    PSModulePath: path.join(path.dirname(psBin), 'Modules'),
    HM_FONT_SEARCH_DIRS: emptyFonts,
  };
  fs.mkdirSync(env.APPDATA, { recursive: true });

  const res = spawnSync(
    psBin,
    ['-NoProfile', '-NonInteractive', '-InputFormat', 'None', '-ExecutionPolicy', 'Bypass', '-File', INSTALL_PS1, '-CheckOnly', '-InstallDir', installDir],
    {
      cwd: tmp,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: INSTALLER_TIMEOUT_MS,
    }
  );
  assert.ifError(res.error);
  assert.equal(res.status, 0, `install.ps1 -CheckOnly failed:\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`);
  assert.match(res.stdout, /Another 'hm' \/ 'harness-mgr' command appears earlier on PATH/);
  assert.match(res.stdout, /\(npm\)/);
  assert.match(res.stdout, /npm uninstall -g --prefix /);
  // Must report ONE deduplicated npm entry (not 6 separate lines for hm.cmd, hm.ps1, hm, harness-mgr.*)
  const shadowBulletMatches = res.stdout.match(/^\s+-\s+.*npm-preceding/gm) || [];
  assert.equal(
    shadowBulletMatches.length,
    1,
    `Expected exactly 1 deduplicated shadowing bullet for sibling npm shims, got ${shadowBulletMatches.length}:\n${res.stdout}`
  );
});

test('#256: scripts/install.sh shadow check syntax and deduplication behavior', (t) => {
  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.ok(shSource.includes('find_shadowing_hm_entries'), 'install.sh must define find_shadowing_hm_entries');
  assert.ok(shSource.includes('print_shadowing_hm_warnings'), 'install.sh must define print_shadowing_hm_warnings');
  assert.ok(shSource.includes('npm uninstall -g --prefix '), 'install.sh shadow warning must include --prefix npm uninstall command');
  assert.ok(shSource.includes('uninstall harness-mgr'), 'install.sh shadow warning must include verified brew uninstall command');

  const bashBin = findBashBinary();
  if (!bashBin) {
    t.skip('bash binary not available on this host');
    return;
  }

  // 1. Bash syntax check
  const syntaxRes = spawnSync(bashBin, ['-n', INSTALL_SH], {
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: INSTALLER_TIMEOUT_MS,
  });
  assert.ifError(syntaxRes.error);
  assert.equal(syntaxRes.status, 0, `install.sh bash -n syntax error:\n${syntaxRes.stderr}`);

  // 2. Behavioral test of find_shadowing_hm_entries + print_shadowing_hm_warnings (POSIX & Git Bash)
  const tmp = makeTempDir(t);
  const fakeHome = path.join(tmp, 'home');
  const localBin = path.join(fakeHome, '.local', 'bin');
  const npmPrefix = path.join(tmp, 'npm-prefix');
  const npmBin = path.join(npmPrefix, 'bin');
  const sameTargetBin = path.join(tmp, 'same-target-bin');
  const cwdShadowDir = path.join(tmp, 'cwd-shadow');
  const npmPkg = path.join(npmPrefix, 'lib', 'node_modules', 'harness-mgr');
  const installDir = path.join(fakeHome, '.local', 'share', 'harness-mgr', 'app');
  createFakeHmPackage(npmPkg, { version: '2.8.1', mode: 'npm' });
  const appEntry = createFakeHmPackage(installDir, { version: '2.8.1', mode: 'release' });
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(cwdShadowDir, { recursive: true });

  const shNpmBody = '#!/bin/sh\nbasedir=$(dirname "$0")\nexec node "$basedir/../lib/node_modules/harness-mgr/bin/hm.js" "$@"\n';
  writeExecutable(path.join(npmBin, 'hm'), shNpmBody);
  writeExecutable(path.join(npmBin, 'harness-mgr'), shNpmBody);
  writeExecutable(path.join(cwdShadowDir, 'hm'), '#!/bin/sh\necho external\n');

  // Extract install.sh body up to the final `main` invocation so we can source its helper functions cleanly
  const mainCallIdx = shSource.lastIndexOf('\nmain');
  assert.ok(mainCallIdx > 0, 'install.sh must end with main invocation');
  const libScript = path.join(tmp, 'install-lib.sh');
  fs.writeFileSync(libScript, shSource.slice(0, mainCallIdx) + '\n', 'utf8');

  const toBashPath = (p) => {
    if (process.platform !== 'win32') return p;
    const m = /^([A-Za-z]):[\\/](.*)$/.exec(p);
    return m ? `/${m[1].toLowerCase()}/${m[2].replace(/\\/g, '/')}` : p.replace(/\\/g, '/');
  };

  createPosixInstallerWrapper(sameTargetBin, toBashPath(appEntry));

  // Pass all fixture paths via environment variables (never interpolated into Bash source)
  const driver = [
    'source "$HM_TEST_LIB"',
    'INSTALL_DIR="$HM_TEST_INSTALL_DIR"',
    'BIN_DIR="$HM_TEST_BIN_DIR"',
    'WRAPPER_PATH="$HM_TEST_WRAPPER"',
    'PATH="${HM_TEST_NPM_BIN}:${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===ENTRIES==="',
    'find_shadowing_hm_entries || true',
    'echo "===WARNINGS==="',
    'print_shadowing_hm_warnings 2>&1 || true',
    'PATH="${HM_TEST_SAME_BIN}:${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===SAME_TARGET==="',
    'find_shadowing_hm_entries || true',
    'cd "$HM_TEST_CWD_SHADOW"',
    'PATH=":${HM_TEST_BIN_DIR}:/usr/bin:/bin"',
    'echo "===EMPTY_PATH_ENTRY==="',
    'find_shadowing_hm_entries || true',
  ].join('\n');

  const runRes = spawnSync(bashBin, ['-c', driver], {
    cwd: tmp,
    env: {
      HOME: toBashPath(fakeHome),
      NO_COLOR: '1',
      PATH: process.platform === 'win32' ? '/usr/bin:/bin' : `${path.dirname(process.execPath)}:/usr/bin:/bin`,
      HM_TEST_LIB: toBashPath(libScript),
      HM_TEST_INSTALL_DIR: toBashPath(installDir),
      HM_TEST_BIN_DIR: toBashPath(localBin),
      HM_TEST_WRAPPER: toBashPath(path.join(localBin, 'hm')),
      HM_TEST_NPM_BIN: toBashPath(npmBin),
      HM_TEST_SAME_BIN: toBashPath(sameTargetBin),
      HM_TEST_CWD_SHADOW: toBashPath(cwdShadowDir),
    },
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: INSTALLER_TIMEOUT_MS,
  });
  assert.ifError(runRes.error);
  assert.equal(runRes.status, 0, `install.sh shadow helper run failed:\nstdout:\n${runRes.stdout}\nstderr:\n${runRes.stderr}`);

  const entriesBlock = (runRes.stdout.split('===ENTRIES===')[1] || '').split('===WARNINGS===')[0].trim();
  const entryLines = entriesBlock.split(/\r?\n/).filter(Boolean);
  assert.equal(
    entryLines.length,
    1,
    `Expected npm hm + harness-mgr to deduplicate to 1 shadowing entry, got ${entryLines.length}:\n${runRes.stdout}`
  );
  assert.match(entryLines[0], /\tnpm\tnpm uninstall -g --prefix '.*npm-prefix' harness-mgr$/);

  const warningsBlock = (runRes.stdout.split('===WARNINGS===')[1] || '').split('===SAME_TARGET===')[0];
  assert.match(warningsBlock, /npm uninstall -g --prefix /);
  assert.match(warningsBlock, /\(npm\)/);

  const sameTargetBlock = (runRes.stdout.split('===SAME_TARGET===')[1] || '').split('===EMPTY_PATH_ENTRY===')[0].trim();
  assert.equal(sameTargetBlock, '', `Same-target wrapper must not false-positive as shadowing:\n${sameTargetBlock}`);

  const emptyEntryBlock = (runRes.stdout.split('===EMPTY_PATH_ENTRY===')[1] || '').trim();
  assert.match(emptyEntryBlock, /cwd-shadow\/hm\tmanual$/, 'Leading empty PATH entry must inspect $PWD');
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Security & edge-case regressions (Review Round 1)
// ═════════════════════════════════════════════════════════════════════════════

test('#256 R1: -LiteralPath, PowerShell smart quotes, config-dir overlap, per-command shadowing, strict ownership, multi-dir aggregation, and apostrophe redaction', (t) => {
  const tmp = makeTempDir(t);

  // 1. Smart quote in user path + wildcard brackets in release dir + HM_CONFIG_DIR overlap protection
  const smartHome = path.join(tmp, 'O\u2019Brien');
  const localBin = path.join(smartHome, '.local', 'bin');
  const releaseApp = path.join(smartHome, 'AppData', 'Local', 'harness-mgr', 'app[1]');
  const npmBin = path.join(smartHome, 'npm');
  const releaseEntry = createFakeHmPackage(releaseApp, { version: '2.7.0', mode: 'release' });
  createWindowsInstallerShim(localBin, releaseEntry);
  createWindowsNpmGlobalShims(npmBin, { version: '2.8.1' });

  // When HM_CONFIG_DIR points inside releaseApp, recursive deletion MUST be withheld
  const overlappingRes = checkHmInstallHygiene({
    pathEnv: `${localBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: { HM_CONFIG_DIR: path.join(releaseApp, 'cfg') },
  });
  const shimCmd = overlappingRes.cleanupCommands.find((c) => c.command?.includes('hm-shim.json'));
  assert.ok(shimCmd, 'Shim cleanup should still be offered');
  assert.ok(shimCmd.command.includes('-LiteralPath'), 'Must use -LiteralPath');
  assert.ok(shimCmd.command.includes('O\u2019\u2019Brien'), 'Must escape PowerShell typographic single quotes');
  assert.equal(
    overlappingRes.cleanupCommands.some((c) => c.command?.includes('-Recurse')),
    false,
    'Must withhold recursive directory cleanup when HM_CONFIG_DIR overlaps release dir'
  );

  // 2. Standalone harness-mgr in dir1 + standalone hm in dir2 do NOT shadow each other
  const onlyAliasDir = path.join(tmp, 'only-alias');
  const onlyHmDir = path.join(tmp, 'only-hm');
  const pkgA = path.join(tmp, 'pkg-a');
  const pkgB = path.join(tmp, 'pkg-b');
  const entryA = createFakeHmPackage(pkgA, { version: '2.7.0', mode: 'release' }).replace(/\\/g, '/');
  const entryB = createFakeHmPackage(pkgB, { version: '2.8.1', mode: 'release' }).replace(/\\/g, '/');
  writeExecutable(path.join(onlyAliasDir, 'harness-mgr'), `#!/bin/sh\nexec node '${entryA}' "$@"\n`);
  writeExecutable(path.join(onlyHmDir, 'hm'), `#!/bin/sh\nexec node '${entryB}' "$@"\n`);
  const splitCmdRes = checkHmInstallHygiene({
    validDirs: [onlyAliasDir, onlyHmDir],
    platform: 'darwin',
    env: {},
  });
  assert.equal(splitCmdRes.isShadowed, false, 'Standalone harness-mgr and standalone hm must not report shadowing');

  // 3. Customized unmarked hm.cmd must keep its dependent hm-shim.* and release dir intact (no broken launcher!)
  const customBin = path.join(tmp, 'custom-bin');
  const customApp = path.join(tmp, 'custom-app');
  const customEntry = createFakeHmPackage(customApp, { version: '2.7.0', mode: 'release' });
  createWindowsInstallerShim(customBin, customEntry);
  // Overwrite hm.cmd with a customized unmarked wrapper (no :: harness-mgr-shim header + custom echo)
  fs.writeFileSync(
    path.join(customBin, 'hm.cmd'),
    '@echo off\r\necho custom hook\r\nnode "%~dp0hm-shim.mjs" %*\r\n',
    'utf8'
  );
  const customRes = checkHmInstallHygiene({
    pathEnv: `${customBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: {},
  });
  const activeCustomCmds = customRes.cleanupCommands.filter((c) => c.role === 'active');
  assert.equal(
    activeCustomCmds.some((c) => c.command && /Remove-Item|rm\s+-/i.test(c.command)),
    false,
    `Must never suggest deleting customized launcher or its dependent hm-shim.* files: ${JSON.stringify(activeCustomCmds)}`
  );

  // 4. Multi-dir wrappers pointing to the same release aggregate all owned shim files
  const binOne = path.join(tmp, 'bin-one');
  const binTwo = path.join(tmp, 'bin-two');
  const sharedRel = path.join(tmp, 'shared-rel');
  const sharedEntry = createFakeHmPackage(sharedRel, { version: '2.7.0', mode: 'release' }).replace(/\\/g, '/');
  const wrap1 = createPosixInstallerWrapper(binOne, sharedEntry);
  const wrap2 = createPosixInstallerWrapper(binTwo, sharedEntry);
  const aggRes = checkHmInstallHygiene({
    validDirs: [binOne, binTwo, onlyHmDir],
    platform: 'darwin',
    env: {},
  });
  const aggCmd = aggRes.cleanupCommands.find((c) => c.role === 'active' && c.command?.startsWith('rm -f '));
  assert.ok(aggCmd?.command.includes(wrap1) && aggCmd?.command.includes(wrap2), 'Must aggregate owned wrappers across all dirs');

  // 5. Home directory with ASCII apostrophe must be fully redacted in buildDoctorReport
  const apoHome = path.join(tmp, "O'Brien-secret");
  const apoBin = path.join(apoHome, '.local', 'bin');
  const apoRel = path.join(apoHome, 'app');
  const apoNpm = path.join(apoHome, 'npm');
  const apoEntry = createFakeHmPackage(apoRel, { version: '2.7.0', mode: 'release' });
  createWindowsInstallerShim(apoBin, apoEntry);
  createWindowsNpmGlobalShims(apoNpm, { version: '2.8.1' });
  const apoDiag = runDoctorDiagnostics({
    harnesses: [],
    configFiles: [],
    homeDir: apoHome,
    pathEnv: `${apoBin};${apoNpm}`,
    env: {},
    platform: 'win32',
  });
  const apoReport = buildDoctorReport({
    appVersion: '2.8.1',
    platform: 'win32',
    arch: 'x64',
    nodeVersion: process.version,
    homeDir: apoHome,
    harnesses: [],
    diagnostics: apoDiag,
  });
  assert.equal(
    apoReport.includes("O'Brien-secret") || apoReport.includes("O''Brien-secret"),
    false,
    `Doctor report must not leak apostrophe home directory:\n${apoReport}`
  );

  // 6. R2: Nested release directory containing another detected install must withhold recursive cleanup
  const outerApp = path.join(tmp, 'nested-hm');
  const innerApp = path.join(outerApp, 'next');
  const outerBin = path.join(tmp, 'nested-bin-1');
  const innerBin = path.join(tmp, 'nested-bin-2');
  const outerEntry = createFakeHmPackage(outerApp, { version: '2.7.0', mode: 'release' }).replace(/\\/g, '/');
  const innerEntry = createFakeHmPackage(innerApp, { version: '2.8.1', mode: 'release' }).replace(/\\/g, '/');
  createPosixInstallerWrapper(outerBin, outerEntry);
  createPosixInstallerWrapper(innerBin, innerEntry);
  const nestedRes = checkHmInstallHygiene({
    validDirs: [outerBin, innerBin],
    platform: 'darwin',
    env: {},
  });
  assert.equal(
    nestedRes.cleanupCommands.some((c) => c.role === 'active' && c.command?.startsWith('rm -rf ')),
    false,
    'Must withhold recursive deletion when another detected install resides inside the directory'
  );

  // 7. R2: Project-local node_modules/.bin shim is classified as manual (never npm uninstall -g)
  const localProj = path.join(tmp, 'my-project');
  fs.mkdirSync(localProj, { recursive: true });
  fs.writeFileSync(path.join(localProj, 'package.json'), JSON.stringify({ name: 'my-project', private: true }), 'utf8');
  const projBin = path.join(localProj, 'node_modules', '.bin');
  const projHmPkg = path.join(localProj, 'node_modules', 'harness-mgr');
  createFakeHmPackage(projHmPkg, { version: '2.8.1', mode: 'npm' });
  writeExecutable(
    path.join(projBin, 'hm.cmd'),
    '@ECHO off\r\n"node" "%~dp0\\..\\harness-mgr\\bin\\hm.js" %*\r\n'
  );
  const projRes = checkHmInstallHygiene({
    pathEnv: `${projBin};${npmBin}`,
    platform: 'win32',
    pathExt: '.COM;.EXE;.BAT;.CMD;.PS1',
    env: {},
  });
  assert.equal(projRes.active?.installType, 'manual', 'Project-local node_modules/.bin install must not be classified as global npm');
  assert.equal(
    projRes.cleanupCommands.some((c) => c.role === 'active' && c.command?.includes('npm uninstall')),
    false,
    'Must never recommend npm uninstall -g for a project-local dependency'
  );

  // 8. R2: Independent shadowing across both `hm` and `harness-mgr` preserves all shadowed targets
  const bothBin = path.join(tmp, 'multi-both');
  const hmOnlyBin = path.join(tmp, 'multi-hm-only');
  const aliasOnlyBin = path.join(tmp, 'multi-alias-only');
  const e1 = createFakeHmPackage(path.join(tmp, 'multi-p1'), { version: '2.7.0', mode: 'release' }).replace(/\\/g, '/');
  const e2 = createFakeHmPackage(path.join(tmp, 'multi-p2'), { version: '2.8.0', mode: 'release' }).replace(/\\/g, '/');
  const e3 = createFakeHmPackage(path.join(tmp, 'multi-p3'), { version: '2.8.1', mode: 'release' }).replace(/\\/g, '/');
  writeExecutable(path.join(bothBin, 'hm'), `#!/bin/sh\nexec node '${e1}' "$@"\n`);
  writeExecutable(path.join(bothBin, 'harness-mgr'), `#!/bin/sh\nexec node '${e1}' "$@"\n`);
  writeExecutable(path.join(hmOnlyBin, 'hm'), `#!/bin/sh\nexec node '${e2}' "$@"\n`);
  writeExecutable(path.join(aliasOnlyBin, 'harness-mgr'), `#!/bin/sh\nexec node '${e3}' "$@"\n`);
  const multiRes = checkHmInstallHygiene({
    validDirs: [bothBin, hmOnlyBin, aliasOnlyBin],
    platform: 'darwin',
    env: {},
  });
  assert.equal(multiRes.isShadowed, true);
  assert.equal(multiRes.shadowed.length, 2, 'Must report shadowed targets for both hm and harness-mgr independently');

  // 9. R3: Customized POSIX wrapper (even with # harness-mgr-shim marker) is NOT offered for rm -f,
  // and merging an owned + unowned wrapper for the same release withholds recursive release removal.
  const ownedPosixBin = path.join(tmp, 'r3-owned-bin');
  const customPosixBin = path.join(tmp, 'r3-custom-bin');
  const r3Rel = path.join(tmp, 'r3-rel');
  const r3Other = path.join(tmp, 'r3-other');
  const r3OtherBin = path.join(tmp, 'r3-other-bin');
  const r3Entry = createFakeHmPackage(r3Rel, { version: '2.7.0', mode: 'release' }).replace(/\\/g, '/');
  const r3OtherEntry = createFakeHmPackage(r3Other, { version: '2.8.1', mode: 'release' }).replace(/\\/g, '/');
  createPosixInstallerWrapper(ownedPosixBin, r3Entry);
  writeExecutable(
    path.join(customPosixBin, 'hm'),
    `#!/usr/bin/env sh\n# harness-mgr-shim\necho custom hook\nexec node '${r3Entry}' "$@"\n`
  );
  createPosixInstallerWrapper(r3OtherBin, r3OtherEntry);
  const r3Res = checkHmInstallHygiene({
    validDirs: [ownedPosixBin, customPosixBin, r3OtherBin],
    platform: 'darwin',
    env: {},
  });
  const activeR3Cmds = r3Res.cleanupCommands.filter((c) => c.role === 'active');
  assert.equal(
    activeR3Cmds.some((c) => c.command?.includes(customPosixBin)),
    false,
    'Must never suggest rm -f on a customized POSIX wrapper'
  );
  assert.equal(
    activeR3Cmds.some((c) => c.command?.startsWith('rm -rf ')),
    false,
    'Must withhold rm -rf on release dir when a surviving unowned launcher still depends on it'
  );
});
