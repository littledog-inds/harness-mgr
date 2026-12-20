import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  parseNpmEexistCollision,
  inspectCollidingHmLauncher,
  isExpectedNpmPrefixDestination,
  buildNpmEexistRemediation,
  removeVerifiedCollidingLauncher,
  runSelfUpdate,
} from '../../src/self-update.js';
import {
  canPromptInteractively,
  findCommandSpec,
  parseCliArgs,
  validateFlagsForSpec,
} from '../../src/cli/shared.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const INSTALL_SH = path.join(REPO_ROOT, 'scripts', 'install.sh');
// Install, migration, and uninstall steps moved from README.md to docs/install.md (#626).
const INSTALL_MD = path.join(REPO_ROOT, 'docs', 'install.md');
const PACKAGES_JS = path.join(REPO_ROOT, 'src', 'cli', 'packages.js');
const SHIPPED_MAN_PAGE = path.join(REPO_ROOT, 'man', 'hm.1');

// Rebuilds the body that scripts/install.ps1 writes to hm-shim.ps1 from its `$ps1ShimContent` template.
function readShippedPs1ShimBody() {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'install.ps1'), 'utf8').replace(/\r\n/g, '\n');
  const m = /\$ps1ShimContent = @\(\n([\s\S]*?)\n\s*\) -join/.exec(src);
  assert.ok(m, 'install.ps1 must define $ps1ShimContent');
  const lines = m[1].split('\n').map((raw) => {
    const s = raw.trim();
    if (s.startsWith("'")) return s.slice(1, -1).replace(/''/g, "'");
    return s
      .slice(1, -1)
      .replace(/\$\(\$Script:MinNodeVersion\)/g, '24.11.0')
      .replace(/\$activeShimOwner/g, 'harness-mgr-shim')
      .replace(/`(.)/g, '$1');
  });
  return `${lines.join('\r\n')}\r\n`;
}

function createTempDir(t, prefix = 'hm-367-') {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => {
    rmTemp(dir);
  });
  return dir;
}

function makeFakeGlobalNpmInstall(prefixDir, version = '2.9.0') {
  const npmRoot = path.join(prefixDir, 'lib', 'node_modules');
  const installDir = path.join(npmRoot, 'harness-mgr');
  fs.mkdirSync(path.join(installDir, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(installDir, 'package.json'),
    JSON.stringify({ name: 'harness-mgr', version }, null, 2),
    'utf8'
  );
  fs.writeFileSync(path.join(installDir, 'bin', 'hm.js'), '#!/usr/bin/env node\n', 'utf8');
  return { npmRoot, installDir };
}

function findSafeBashBinary() {
  if (process.platform !== 'win32') {
    for (const candidate of ['/bin/bash', '/usr/bin/bash']) {
      if (fs.existsSync(candidate)) return candidate;
    }
    return null;
  }
  const gitBashCandidates = [
    path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe'),
    path.join(process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)', 'Git', 'bin', 'bash.exe'),
  ];
  for (const candidate of gitBashCandidates) {
    if (fs.existsSync(candidate)) return candidate;
  }
  return null;
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. EEXIST detection & path extraction from real npm stderr
// ═════════════════════════════════════════════════════════════════════════════

test('parseNpmEexistCollision: parses macOS/Linux npm v10+ EEXIST stderr', () => {
  const stderr = [
    'npm error code EEXIST',
    'npm error path /Users/alice/.local/bin/hm',
    'npm error EEXIST: file already exists',
    'npm error File exists: /Users/alice/.local/bin/hm',
    'npm error Remove the existing file and try again, or run npm',
    'npm error with --force to overwrite files recklessly.',
  ].join('\n');

  const res = parseNpmEexistCollision(stderr);
  assert.deepEqual(res, {
    code: 'EEXIST',
    path: '/Users/alice/.local/bin/hm',
  });
});

test('parseNpmEexistCollision: parses npm v7-v9 ERR! symlink EEXIST stderr, prefers dest over path in two-path errors, and strips ANSI', () => {
  const stderr = [
    '\x1b[31mnpm ERR!\x1b[0m code EEXIST',
    '\x1b[31mnpm ERR!\x1b[0m syscall symlink',
    '\x1b[31mnpm ERR!\x1b[0m errno -17',
    "\x1b[31mnpm ERR!\x1b[0m EEXIST: file already exists, symlink '../lib/node_modules/harness-mgr/bin/hm.js' -> '/home/bob/.local/bin/hm'",
  ];

  const res = parseNpmEexistCollision(stderr);
  assert.deepEqual(res, {
    code: 'EEXIST',
    path: '/home/bob/.local/bin/hm',
  });

  // P2 #9: Two-path symlink error with BOTH `path` (source) and `dest` (occupied target) MUST prefer `dest`
  const twoPathStderr = [
    'npm ERR! code EEXIST',
    'npm ERR! syscall symlink',
    'npm ERR! path ../lib/node_modules/harness-mgr/bin/hm.js',
    'npm ERR! dest /Users/alice/.local/bin/hm',
    "npm ERR! EEXIST: file already exists, symlink '../lib/node_modules/harness-mgr/bin/hm.js' -> '/Users/alice/.local/bin/hm'",
  ].join('\n');
  assert.deepEqual(parseNpmEexistCollision(twoPathStderr), {
    code: 'EEXIST',
    path: '/Users/alice/.local/bin/hm',
  });
});

test('parseNpmEexistCollision: parses Windows npm EEXIST stderr with drive path', () => {
  const stderr = [
    'npm error code EEXIST',
    'npm error path C:\\Users\\alice\\.local\\bin\\hm.cmd',
    'npm error EEXIST: file already exists',
    'npm error File exists: C:\\Users\\alice\\.local\\bin\\hm.cmd',
  ].join('\r\n');

  const res = parseNpmEexistCollision(stderr);
  assert.deepEqual(res, {
    code: 'EEXIST',
    path: 'C:\\Users\\alice\\.local\\bin\\hm.cmd',
  });
});

test('parseNpmEexistCollision: returns null for non-EEXIST npm failures', () => {
  const eacces = [
    'npm error code EACCES',
    'npm error path /usr/local/lib/node_modules',
    'npm error permission denied',
  ].join('\n');
  assert.equal(parseNpmEexistCollision(eacces), null);
  assert.equal(parseNpmEexistCollision(''), null);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Verified standalone hm launcher vs unverified / non-hm files & escaping
// ═════════════════════════════════════════════════════════════════════════════

test('inspectCollidingHmLauncher & remediation: verifies standalone POSIX wrapper and preserves POSIX backslashes verbatim', (t) => {
  const tmpDir = createTempDir(t);
  const fakeHome = path.join(tmpDir, 'home');
  const binDir = path.join(fakeHome, '.local', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const wrapperPath = path.join(binDir, 'hm');
  fs.writeFileSync(
    wrapperPath,
    [
      '#!/usr/bin/env sh',
      '# harness-mgr-shim',
      'set -eu',
      "exec node '/Users/alice/.local/share/harness-mgr/app/bin/hm.js' \"$@\"",
      '',
    ].join('\n'),
    'utf8'
  );

  const inspection = inspectCollidingHmLauncher(wrapperPath, { platform: 'darwin' });
  assert.equal(inspection.exists, true);
  assert.equal(inspection.verified, true);
  assert.equal(inspection.kind, 'standalone-posix-wrapper');

  // Pure POSIX home shortening
  const remediation = buildNpmEexistRemediation(
    { code: 'EEXIST', path: '/Users/alice/.local/bin/hm' },
    { ...inspection, path: '/Users/alice/.local/bin/hm' },
    { packageSpec: 'harness-mgr', platform: 'darwin', homeDir: '/Users/alice' }
  );
  assert.equal(remediation.verifiedLauncher, true);
  assert.equal(remediation.canAutoRemove, true);
  assert.equal(remediation.remediationCommand, 'rm -f ~/.local/bin/hm && npm install -g harness-mgr');

  // P1 #3: Literal backslashes in POSIX paths MUST be preserved verbatim inside single quotes
  const posixBackslashPath = '/Users/alice/foo\\bar/hm';
  const backslashRem = buildNpmEexistRemediation(
    { code: 'EEXIST', path: posixBackslashPath },
    { ...inspection, path: posixBackslashPath },
    { packageSpec: 'harness-mgr', platform: 'linux', homeDir: '/Users/alice' }
  );
  assert.equal(
    backslashRem.remediationCommand,
    "rm -f '/Users/alice/foo\\bar/hm' && npm install -g harness-mgr",
    'POSIX literal backslashes must not be converted to forward slashes'
  );

  const rmRes = removeVerifiedCollidingLauncher(wrapperPath, { platform: 'darwin' });
  assert.equal(rmRes.ok, true);
  assert.equal(rmRes.removed, true);
  assert.equal(rmRes.refused, false);
  assert.equal(fs.existsSync(wrapperPath), false);
});

test('buildNpmEexistRemediation (Windows): uses -LiteralPath, safe conditional chaining, and escapes PowerShell smart quotes', () => {
  // P1 #1 & P1 #2: wildcard brackets [1] + typographic smart quote \u2019 in path
  const trickyWinPath = 'C:\\Users\\o\u2019brien\\tools[1]\\hm.cmd';
  const verifiedRem = buildNpmEexistRemediation(
    { code: 'EEXIST', path: trickyWinPath },
    { exists: true, verified: true, kind: 'standalone-win-cmd-shim', path: trickyWinPath },
    { packageSpec: 'harness-mgr', platform: 'win32' }
  );
  assert.equal(verifiedRem.verifiedLauncher, true);
  assert.ok(verifiedRem.remediationCommand, 'Expected Windows remediation command');
  assert.ok(
    verifiedRem.remediationCommand.includes('Remove-Item -LiteralPath '),
    'Windows cleanup must use -LiteralPath to prevent wildcard globbing'
  );
  assert.ok(
    verifiedRem.remediationCommand.includes('[char]0x2019'),
    'PowerShell typographic single quotes must be escaped via [char]0x2019 concatenation'
  );
  assert.equal(
    verifiedRem.remediationCommand.includes('\u2019'),
    false,
    'Raw typographic single quote must never appear in PowerShell command string'
  );
  assert.ok(
    verifiedRem.remediationCommand.includes('if ($?) { npm install -g harness-mgr }'),
    'Windows cleanup must gate npm install on removal success'
  );

  // Unverified path with smart quote + brackets in inspection command
  const unverifiedRem = buildNpmEexistRemediation(
    { code: 'EEXIST', path: trickyWinPath },
    { exists: true, verified: false, kind: 'unverified-file', path: trickyWinPath, reason: 'Unrecognized file' },
    { packageSpec: 'harness-mgr', platform: 'win32' }
  );
  assert.equal(unverifiedRem.remediationCommand, null);
  const inspectLine = unverifiedRem.guidance[1] || '';
  const inspectText = unverifiedRem.guidance.join('\n');
  assert.ok(inspectLine.includes('Get-Item -LiteralPath '), 'Windows inspect hint must use -LiteralPath');
  assert.ok(inspectLine.includes('Get-Content -LiteralPath '), 'Windows Get-Content hint must use -LiteralPath');
  assert.ok(inspectLine.includes('[char]0x2019'), 'Windows inspect hint must escape typographic single quotes');
  assert.equal(inspectLine.includes('\u2019'), false, 'Raw smart quote must not appear in Windows inspect command');
  assert.equal(/\bRemove-Item\b/.test(inspectText), false);
});

test('inspectCollidingHmLauncher: verifies legacy POSIX wrapper, Windows shims, and real shipped man/hm.1 (~24 KiB)', (t) => {
  const tmpDir = createTempDir(t);

  const legacyPosix = path.join(tmpDir, 'hm');
  fs.writeFileSync(
    legacyPosix,
    ['#!/bin/sh', '# harness-manager-wrapper', 'set -eu', "exec node '/opt/harness-manager/app/bin/hm.js' \"$@\"", ''].join('\n'),
    'utf8'
  );
  const legacyRes = inspectCollidingHmLauncher(legacyPosix, { platform: 'linux' });
  assert.equal(legacyRes.verified, true);
  assert.equal(legacyRes.kind, 'standalone-posix-wrapper');

  const winCmd = path.join(tmpDir, 'hm.cmd');
  fs.writeFileSync(
    winCmd,
    ['@echo off', ':: harness-mgr-shim', 'setlocal', 'node "%~dp0hm-shim.mjs" %*', ''].join('\r\n'),
    'utf8'
  );
  const cmdRes = inspectCollidingHmLauncher(winCmd, { platform: 'win32' });
  assert.equal(cmdRes.verified, true);
  assert.equal(cmdRes.kind, 'standalone-win-cmd-shim');

  const winPs1 = path.join(tmpDir, 'hm.ps1');
  fs.writeFileSync(
    winPs1,
    readShippedPs1ShimBody(),
    'utf8'
  );
  const ps1Res = inspectCollidingHmLauncher(winPs1, { platform: 'win32' });
  assert.equal(ps1Res.verified, true);
  assert.equal(ps1Res.kind, 'standalone-win-ps1-shim');

  // P2 #7: Actual tracked man/hm.1 (> 16 KiB) must be verified cleanly
  assert.ok(fs.statSync(SHIPPED_MAN_PAGE).size > 16 * 1024, 'Expected shipped man/hm.1 to exceed 16 KiB');
  const manRes = inspectCollidingHmLauncher(SHIPPED_MAN_PAGE, { platform: 'darwin' });
  assert.equal(manRes.verified, true, `Shipped man/hm.1 must be verified: ${manRes.reason}`);
  assert.equal(manRes.kind, 'hm-manpage');
});

test('inspectCollidingHmLauncher (P1 #2, P2 #7, P2 #8): strict npm POSIX shim allowlist, staged Win .cmd originalDir, and O_NONBLOCK', (t) => {
  const tmpDir = createTempDir(t);

  // P1 #2: Standard unmodified npm POSIX shim is verified
  const standardNpmShim = path.join(tmpDir, 'hm-npm-std');
  fs.writeFileSync(
    standardNpmShim,
    [
      '#!/bin/sh',
      'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'case `uname` in',
      '    *CYGWIN*|*MINGW*|*MSYS*)',
      '        if command -v cygpath > /dev/null 2>&1; then',
      '            basedir=`cygpath -w "$basedir"`',
      '        fi',
      '    ;;',
      'esac',
      'if [ -x "$basedir/node" ]; then',
      '  exec "$basedir/node"  "$basedir/node_modules/harness-mgr/bin/hm.js" "$@"',
      'else',
      '  exec node  "$basedir/node_modules/harness-mgr/bin/hm.js" "$@"',
      'fi',
      '',
    ].join('\n'),
    'utf8'
  );
  const stdRes = inspectCollidingHmLauncher(standardNpmShim, { platform: 'darwin' });
  assert.equal(stdRes.verified, true);
  assert.equal(stdRes.kind, 'npm-hm-shim');

  // P1 #2: Customized npm POSIX shim with extra user export/command MUST be rejected
  const customizedNpmShim = path.join(tmpDir, 'hm-npm-custom');
  fs.writeFileSync(
    customizedNpmShim,
    [
      '#!/bin/sh',
      'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
      'export MY_CUSTOM_ENV=1',
      'exec node "$basedir/node_modules/harness-mgr/bin/hm.js" "$@"',
      '',
    ].join('\n'),
    'utf8'
  );
  const customRes = inspectCollidingHmLauncher(customizedNpmShim, { platform: 'darwin' });
  assert.equal(customRes.verified, false, 'Customized npm POSIX shim with extra commands/exports must be rejected');

  // P2 #7: Staged Windows npm .cmd shim resolves %dp0%\node_modules\... relative to originalDir, not stage dir
  const winPrefix = path.join(tmpDir, 'win-prefix');
  const winPkgBin = path.join(winPrefix, 'node_modules', 'harness-mgr', 'bin');
  const stageDir = path.join(winPrefix, '.hm-eexist-stage-test');
  fs.mkdirSync(winPkgBin, { recursive: true });
  fs.mkdirSync(stageDir, { recursive: true });
  fs.writeFileSync(path.join(winPkgBin, 'hm.js'), '#!/usr/bin/env node\n', 'utf8');
  const stagedCmdPath = path.join(stageDir, 'hm.cmd');
  fs.writeFileSync(
    stagedCmdPath,
    [
      '@ECHO off',
      'GOTO start',
      ':find_dp0',
      'SET dp0=%~dp0',
      'EXIT /b',
      ':start',
      'SETLOCAL',
      'CALL :find_dp0',
      'IF EXIST "%dp0%\\node.exe" (',
      '  SET "_prog=%dp0%\\node.exe"',
      ') ELSE (',
      '  SET "_prog=node"',
      '  SET PATHEXT=%PATHEXT:;.JS;=;%',
      ')',
      'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\harness-mgr\\bin\\hm.js" %*',
      '',
    ].join('\r\n'),
    'utf8'
  );
  assert.equal(
    inspectCollidingHmLauncher(stagedCmdPath, { platform: 'win32' }).verified,
    false,
    'Without originalDir, staged modern npm .cmd shim cannot resolve relative script inside stageDir'
  );
  const stagedCmdRes = inspectCollidingHmLauncher(stagedCmdPath, { platform: 'win32', originalDir: winPrefix });
  assert.equal(stagedCmdRes.verified, true, 'With originalDir, staged Windows npm .cmd shim must verify cleanly');
  assert.equal(stagedCmdRes.kind, 'npm-hm-shim');

  // P2 #8: openSync flags include O_NONBLOCK when defined by platform
  let observedOpenFlags = null;
  inspectCollidingHmLauncher(standardNpmShim, {
    platform: 'darwin',
    fsOps: {
      ...fs,
      openSync: (p, flags) => {
        observedOpenFlags = flags;
        return fs.openSync(p, flags);
      },
    },
  });
  assert.equal(typeof observedOpenFlags, 'number');
  if (typeof fs.constants?.O_NONBLOCK === 'number') {
    assert.ok((observedOpenFlags & fs.constants.O_NONBLOCK) !== 0, 'openSync must include O_NONBLOCK');
  }
  if (typeof fs.constants?.O_NOFOLLOW === 'number') {
    assert.ok((observedOpenFlags & fs.constants.O_NOFOLLOW) !== 0, 'openSync must include O_NOFOLLOW');
  }
});

test('inspectCollidingHmLauncher: verifies symlink to harness-mgr package (including staged relative symlinkOriginDir) and rejects unrelated target', (t) => {
  const tmpDir = createTempDir(t);
  const hmPkg = path.join(tmpDir, 'lib', 'node_modules', 'harness-mgr');
  fs.mkdirSync(path.join(hmPkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(hmPkg, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.9.1' }), 'utf8');
  const hmEntry = path.join(hmPkg, 'bin', 'hm.js');
  fs.writeFileSync(hmEntry, '#!/usr/bin/env node\n', 'utf8');

  const otherPkg = path.join(tmpDir, 'other-tool');
  fs.mkdirSync(path.join(otherPkg, 'bin'), { recursive: true });
  fs.writeFileSync(path.join(otherPkg, 'package.json'), JSON.stringify({ name: 'other-tool', version: '1.0.0' }), 'utf8');
  const otherEntry = path.join(otherPkg, 'bin', 'hm.js');
  fs.writeFileSync(otherEntry, '#!/usr/bin/env node\n', 'utf8');

  const mockLinkPath = path.join(tmpDir, 'bin', '.hm-eexist-stage-xyz', 'hm');
  const makeMockSymlinkFs = (targetPath, realTargetPath, throwRealpath = false) => ({
    ...fs,
    lstatSync: (p) =>
      p === mockLinkPath
        ? { isDirectory: () => false, isSymbolicLink: () => true, isFile: () => false }
        : fs.lstatSync(p),
    readlinkSync: (p) => (p === mockLinkPath ? targetPath : fs.readlinkSync(p)),
    realpathSync: (p) => {
      if (p === mockLinkPath) {
        if (throwRealpath) throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
        return realTargetPath;
      }
      return fs.realpathSync(p);
    },
  });

  // Relative symlink resolved from symlinkOriginDir (original bin dir before moving into stage dir)
  const verifiedRelativeLink = inspectCollidingHmLauncher(mockLinkPath, {
    platform: process.platform,
    symlinkOriginDir: path.join(tmpDir, 'bin'),
    fsOps: makeMockSymlinkFs('../lib/node_modules/harness-mgr/bin/hm.js', hmEntry),
  });
  assert.equal(verifiedRelativeLink.verified, true);
  assert.equal(verifiedRelativeLink.kind, 'hm-symlink');

  const unrelatedLink = inspectCollidingHmLauncher(mockLinkPath, {
    platform: 'darwin',
    fsOps: makeMockSymlinkFs('../other-tool/bin/hm.js', otherEntry),
  });
  assert.equal(unrelatedLink.verified, false);
  assert.equal(unrelatedLink.kind, 'unverified-symlink');

  const danglingLink = inspectCollidingHmLauncher(mockLinkPath, {
    platform: 'darwin',
    fsOps: makeMockSymlinkFs('../lib/node_modules/harness-mgr/bin/hm.js', '', true),
  });
  assert.equal(danglingLink.verified, false);
  assert.equal(danglingLink.kind, 'dangling-symlink');
});

test('inspectCollidingHmLauncher & remediation: NEVER suggests blind deletion and REFUSES deleting unverified files', (t) => {
  const tmpDir = createTempDir(t);

  const cases = [
    {
      name: 'unrelated shell script',
      filePath: path.join(tmpDir, 'hm-other'),
      setup: (p) => fs.writeFileSync(p, '#!/bin/sh\nexec home-manager "$@"\n', 'utf8'),
    },
    {
      name: 'spoofed script with marker plus arbitrary command',
      filePath: path.join(tmpDir, 'hm-spoof'),
      setup: (p) =>
        fs.writeFileSync(
          p,
          ['#!/usr/bin/env sh', '# harness-mgr-shim', 'echo "custom script"', "exec node '/tmp/harness-mgr/bin/hm.js' \"$@\""].join('\n'),
          'utf8'
        ),
    },
    {
      name: 'binary file containing NUL bytes',
      filePath: path.join(tmpDir, 'hm-bin'),
      setup: (p) => fs.writeFileSync(p, Buffer.from([0x7f, 0x45, 0x4c, 0x46, 0x00, 0x01, 0x02])),
    },
    {
      name: 'directory at colliding path',
      filePath: path.join(tmpDir, 'hm-dir'),
      setup: (p) => fs.mkdirSync(p),
    },
  ];

  for (const tc of cases) {
    tc.setup(tc.filePath);

    const inspection = inspectCollidingHmLauncher(tc.filePath, { platform: 'darwin' });
    assert.equal(inspection.verified, false, `${tc.name} must not be verified`);

    const remediation = buildNpmEexistRemediation(
      { code: 'EEXIST', path: tc.filePath },
      inspection,
      { packageSpec: 'harness-mgr', platform: 'darwin', homeDir: tmpDir }
    );
    assert.equal(remediation.verifiedLauncher, false, `${tc.name}: verifiedLauncher must be false`);
    assert.equal(remediation.canAutoRemove, false, `${tc.name}: canAutoRemove must be false`);
    assert.equal(remediation.remediationCommand, null, `${tc.name}: must NOT emit deletion remediationCommand`);

    const joinedGuidance = `${remediation.message}\n${remediation.guidance.join('\n')}`;
    assert.equal(/\brm\s+-f\b/i.test(joinedGuidance), false, `${tc.name}: guidance must never suggest rm -f`);
    assert.equal(/\bRemove-Item\b/i.test(joinedGuidance), false, `${tc.name}: guidance must never suggest Remove-Item`);
    assert.match(joinedGuidance, /inspect/i, `${tc.name}: guidance must recommend inspecting first`);

    const rmRes = removeVerifiedCollidingLauncher(tc.filePath, { platform: 'darwin' });
    assert.equal(rmRes.ok, false, `${tc.name}: removeVerifiedCollidingLauncher must fail`);
    assert.equal(rmRes.removed, false, `${tc.name}: must not remove`);
    assert.equal(rmRes.refused, true, `${tc.name}: must explicitly refuse`);
    assert.equal(fs.existsSync(tc.filePath), true, `${tc.name}: unverified path must remain untouched on disk`);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. P1 #4: Active npm prefix destination ownership check
// ═════════════════════════════════════════════════════════════════════════════

test('isExpectedNpmPrefixDestination (P1 #4 & P2 #6): derives exact platform npm destinations (never strips trailing lib on Windows)', () => {
  const posixRoot = '/Users/alice/.local/lib/node_modules';
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/bin/hm', posixRoot, { platform: 'darwin' }), true);
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/bin/harness-mgr', posixRoot, { platform: 'darwin' }), true);
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/share/man/man1/hm.1', posixRoot, { platform: 'darwin' }), true);

  // Reject relative paths, other prefixes, other filenames, path traversal, and non-lib POSIX roots
  assert.equal(isExpectedNpmPrefixDestination('.local/bin/hm', posixRoot, { platform: 'darwin' }), false);
  assert.equal(isExpectedNpmPrefixDestination('/usr/local/bin/hm', posixRoot, { platform: 'darwin' }), false);
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/bin/other', posixRoot, { platform: 'darwin' }), false);
  // P1 #2 & P2 #5: Reject `.` / `..` segments and preserve literal POSIX backslashes
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/bin/./hm', posixRoot, { platform: 'darwin' }), false);
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/bin/sub/../hm', posixRoot, { platform: 'darwin' }), false);
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/.local/bin\\/hm', posixRoot, { platform: 'darwin' }), false);
  assert.equal(isExpectedNpmPrefixDestination('/Users/alice/proj/bin/hm', '/Users/alice/proj/node_modules', { platform: 'darwin' }), false);

  // P2 #6: Windows npm prefix is parent of node_modules (NEVER strip trailing `lib` folder, no `bin` dir, no man pages)
  const winRoot = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules';
  assert.equal(isExpectedNpmPrefixDestination('C:\\Users\\alice\\AppData\\Roaming\\npm\\hm.cmd', winRoot, { platform: 'win32' }), true);
  assert.equal(isExpectedNpmPrefixDestination('C:\\Users\\alice\\AppData\\Roaming\\npm\\hm.ps1', winRoot, { platform: 'win32' }), true);
  assert.equal(isExpectedNpmPrefixDestination('C:\\Users\\alice\\.local\\bin\\hm.cmd', winRoot, { platform: 'win32' }), false);
  assert.equal(isExpectedNpmPrefixDestination('C:\\Users\\alice\\AppData\\Roaming\\npm\\bin\\hm.cmd', winRoot, { platform: 'win32' }), false);
  assert.equal(isExpectedNpmPrefixDestination('C:\\Users\\alice\\AppData\\Roaming\\npm\\share\\man\\man1\\hm.1', winRoot, { platform: 'win32' }), false);

  const winLibPrefixRoot = 'C:\\Tools\\lib\\node_modules';
  assert.equal(isExpectedNpmPrefixDestination('C:\\Tools\\lib\\hm.cmd', winLibPrefixRoot, { platform: 'win32' }), true);
  assert.equal(isExpectedNpmPrefixDestination('C:\\Tools\\hm.cmd', winLibPrefixRoot, { platform: 'win32' }), false);
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. runSelfUpdate npm EEXIST handling: staging, rollback, TOCTOU, prefix, tail
// ═════════════════════════════════════════════════════════════════════════════

test('runSelfUpdate (npm): handles verified launcher under active prefix, stages atomically, and discards backup only on retry success', async (t) => {
  const tmpDir = createTempDir(t);
  const fakeHome = path.join(tmpDir, 'home');
  const prefixDir = path.join(fakeHome, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  const launcherContent = [
    '#!/usr/bin/env sh',
    '# harness-mgr-shim',
    'set -eu',
    "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"",
    '',
  ].join('\n');
  fs.writeFileSync(launcherPath, launcherContent, 'utf8');

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  // A. Non-interactive (no confirmCleanup): does NOT delete launcher, returns structured EEXIST guidance
  const resNoConfirm = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    runCommand: async (_cmd, _args, { onLine }) => {
      onLine('npm error code EEXIST', true);
      onLine(`npm error path ${launcherPath}`, true);
      onLine(`npm error File exists: ${launcherPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(resNoConfirm.ok, false);
  assert.equal(resNoConfirm.code, 'EEXIST');
  assert.equal(resNoConfirm.collision?.verifiedLauncher, true);
  assert.equal(resNoConfirm.collision?.ownedByActivePrefix, true);
  assert.equal(resNoConfirm.collision?.canAutoRemove, true);
  assert.equal(resNoConfirm.collision?.path, launcherPath);
  assert.ok(
    resNoConfirm.collision?.remediationCommand?.includes('rm -f') &&
      resNoConfirm.collision?.remediationCommand?.includes('npm install -g harness-mgr@2.9.2')
  );
  assert.equal(fs.existsSync(launcherPath), true, 'Launcher must not be deleted without confirmation');

  // B. Interactive with confirmCleanup returning true: stages launcher, retries npm, discards backup on success
  let npmCalls = 0;
  const resConfirmed = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      npmCalls++;
      if (npmCalls === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error path ${launcherPath}`, true);
        onLine(`npm error File exists: ${launcherPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      fs.writeFileSync(
        path.join(installDir, 'package.json'),
        JSON.stringify({ name: 'harness-mgr', version: '2.9.2' }, null, 2),
        'utf8'
      );
      // Fake npm recreates a genuine npm POSIX shim at launcherPath on successful retry. The exclusive
      // 'wx' create fails with EEXIST unless the launcher was staged out of the way, which asserts that
      // without a separate check-then-write on the same path.
      fs.writeFileSync(launcherPath, NPM_POSIX_SHIM, { encoding: 'utf8', mode: 0o755, flag: 'wx' });
      return { ok: true, cancelled: false, code: 0 };
    },
  });

  assert.equal(npmCalls, 2);
  assert.equal(resConfirmed.ok, true);
  assert.equal(resConfirmed.updated, true);
  assert.equal(resConfirmed.afterVer, '2.9.2');
  assert.deepEqual(resConfirmed.cleanedCollisions, [launcherPath]);
  assert.equal(fs.existsSync(launcherPath), true);
  // No leftover staging directories in binDir
  const leftoverStages = fs.readdirSync(binDir).filter((name) => name.startsWith('.hm-eexist-stage-'));
  assert.deepEqual(leftoverStages, []);
});

test('runSelfUpdate (npm, P1 #3): restores backup and fails when npm retry exits 0 without recreating replacement (bin-links=false)', async (t) => {
  const tmpDir = createTempDir(t);
  const prefixDir = path.join(tmpDir, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  const originalContent = [
    '#!/usr/bin/env sh',
    '# harness-mgr-shim',
    'set -eu',
    "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"",
    '',
  ].join('\n');
  fs.writeFileSync(launcherPath, originalContent, 'utf8');

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  let calls = 0;
  const res = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      calls++;
      if (calls === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error File exists: ${launcherPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      // Simulate npm bin-links=false: exits 0 without creating launcherPath
      return { ok: true, cancelled: false, code: 0 };
    },
  });

  assert.equal(calls, 2);
  assert.equal(res.ok, false, 'Must fail when npm exited 0 without recreating expected launcher');
  assert.match(res.error || '', /bin-links|recreating/i);
  assert.deepEqual(res.restoredCollisions, [launcherPath]);
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), originalContent, 'Original launcher must be restored intact');

  // P1 #1: npm exits 0 but leaves an unrelated file at launcherPath -> must preserve backup & fail (never discard backup)
  let callsInvalid = 0;
  const unrelatedReplacement = '#!/bin/sh\necho "not harness-mgr"\n';
  const resInvalid = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      callsInvalid++;
      if (callsInvalid === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error File exists: ${launcherPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      fs.writeFileSync(launcherPath, unrelatedReplacement, 'utf8');
      return { ok: true, cancelled: false, code: 0 };
    },
  });
  assert.equal(callsInvalid, 2);
  assert.equal(resInvalid.ok, false, 'Must fail when recreated replacement is not a verified hm npm destination');
  assert.equal(resInvalid.rollbackFailures?.length, 1, 'Must preserve staged backup without clobbering unrelated replacement');
  assert.equal(fs.readFileSync(resInvalid.rollbackFailures[0].backupPath, 'utf8'), originalContent);
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), unrelatedReplacement);
});

test('runSelfUpdate (npm, P1 #5): restores original launcher if npm retry fails and does not clobber concurrent replacements', async (t) => {
  const tmpDir = createTempDir(t);
  const fakeHome = path.join(tmpDir, 'home');
  const prefixDir = path.join(fakeHome, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  const originalContent = [
    '#!/usr/bin/env sh',
    '# harness-mgr-shim',
    'set -eu',
    "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"",
    '',
  ].join('\n');
  fs.writeFileSync(launcherPath, originalContent, 'utf8');

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  // Case 1: retry fails with network error -> original launcher MUST be restored intact
  let calls = 0;
  const resRetryFailed = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      calls++;
      if (calls === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error File exists: ${launcherPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      onLine('npm error code ENOTFOUND', true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(calls, 2);
  assert.equal(resRetryFailed.ok, false);
  assert.equal(fs.existsSync(launcherPath), true, 'Original launcher must be restored when npm retry fails');
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), originalContent);
  assert.deepEqual(
    fs.readdirSync(binDir).filter((n) => n.startsWith('.hm-eexist-stage-')),
    []
  );

  // Case 2 (P1 #4 & P2 #5): concurrent file appears at launcherPath during failed retry ->
  // restore MUST NOT overwrite it AND MUST preserve backup + report exact backupPath in output & result
  let calls2 = 0;
  const concurrentContent = '#!/bin/sh\necho "concurrently created"\n';
  const logs2 = [];
  const resConcurrent = await runSelfUpdate((line) => logs2.push(line), {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      calls2++;
      if (calls2 === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error File exists: ${launcherPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      fs.writeFileSync(launcherPath, concurrentContent, 'utf8');
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(fs.readFileSync(launcherPath, 'utf8'), concurrentContent, 'Rollback must never overwrite a concurrent replacement');
  assert.equal(resConcurrent.ok, false);
  assert.equal(resConcurrent.rollbackFailures?.length, 1, 'Expected rollbackFailures to report preserved backup');
  const preservedBackup = resConcurrent.rollbackFailures[0].backupPath;
  assert.equal(fs.existsSync(preservedBackup), true, 'Backup must remain preserved intact when atomic restore hits EEXIST');
  assert.equal(fs.readFileSync(preservedBackup, 'utf8'), originalContent);
  assert.ok(resConcurrent.error?.includes(preservedBackup), 'Error message must include exact preserved backup path');
  assert.ok(logs2.join('\n').includes(preservedBackup), 'Human logs must include exact preserved backup path');

  // Case 3 (P1 #4): EXDEV fallback uses O_CREAT|O_EXCL copy when linkSync is unsupported, and symlink restore uses symlinkSync (never renameSync)
  const exdevPath = path.join(binDir, 'hm');
  fs.writeFileSync(exdevPath, originalContent, 'utf8');
  let linkAttempted = false;
  let renameRestoreAttempted = false;
  let calls3 = 0;
  const resExdev = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    fsOps: {
      ...fs,
      linkSync: () => {
        linkAttempted = true;
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      },
      renameSync: (src, dst) => {
        if (dst === exdevPath) renameRestoreAttempted = true;
        return fs.renameSync(src, dst);
      },
    },
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      calls3++;
      if (calls3 === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error File exists: ${exdevPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(linkAttempted, true);
  assert.equal(renameRestoreAttempted, false, 'Restore must NEVER call clobbering renameSync');
  assert.equal(resExdev.ok, false);
  assert.deepEqual(resExdev.restoredCollisions, [exdevPath]);
  assert.equal(fs.readFileSync(exdevPath, 'utf8'), originalContent);

  // Case 4 (P1 #3): copy-fallback write error after openSync(O_CREAT|O_EXCL) MUST NEVER unlink originalPath
  let unlinkedOriginal = false;
  let calls4 = 0;
  const resWriteErr = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    fsOps: {
      ...fs,
      linkSync: () => {
        throw Object.assign(new Error('EXDEV'), { code: 'EXDEV' });
      },
      writeSync: () => {
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      },
      unlinkSync: (p) => {
        if (p === exdevPath) unlinkedOriginal = true;
        return fs.unlinkSync(p);
      },
    },
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      calls4++;
      if (calls4 === 1) {
        onLine('npm error code EEXIST', true);
        onLine(`npm error File exists: ${exdevPath}`, true);
        return { ok: false, cancelled: false, code: 1 };
      }
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(unlinkedOriginal, false, 'Copy-fallback error must NEVER unlink originalPath');
  assert.equal(resWriteErr.ok, false);
  assert.equal(resWriteErr.rollbackFailures?.length, 1);
  assert.match(resWriteErr.rollbackFailures[0].error, /Incomplete restore/i);
  assert.equal(fs.existsSync(resWriteErr.rollbackFailures[0].backupPath), true);
});

test('removeVerifiedCollidingLauncher (P2 #6): refuses special files (FIFOs/sockets) BEFORE renameSync', () => {
  let renameCalled = false;
  const mockFifoPath = '/Users/alice/.local/bin/hm';
  const res = removeVerifiedCollidingLauncher(mockFifoPath, {
    platform: 'darwin',
    fsOps: {
      ...fs,
      lstatSync: () => ({
        isFile: () => false,
        isSymbolicLink: () => false,
        isDirectory: () => false,
        isFIFO: () => true,
      }),
      renameSync: () => {
        renameCalled = true;
      },
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.refused, true);
  assert.equal(res.inspection?.kind, 'special-file');
  assert.equal(renameCalled, false, 'Must refuse FIFO/special file BEFORE calling renameSync');
});

test('runSelfUpdate (npm, P1 #6): atomic stage-and-verify catches TOCTOU swap to unverified file and restores it without retrying', async (t) => {
  const tmpDir = createTempDir(t);
  const fakeHome = path.join(tmpDir, 'home');
  const prefixDir = path.join(fakeHome, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  fs.writeFileSync(
    launcherPath,
    ['#!/usr/bin/env sh', '# harness-mgr-shim', 'set -eu', "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"", ''].join('\n'),
    'utf8'
  );

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  const swappedContent = '#!/bin/sh\necho "swapped unverified script"\n';
  let npmCalls = 0;
  const res = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: fakeHome,
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => {
      // Simulate TOCTOU race: file is replaced with an unverified script while waiting for confirmation
      fs.writeFileSync(launcherPath, swappedContent, 'utf8');
      return true;
    },
    runCommand: async (_cmd, _args, { onLine }) => {
      npmCalls++;
      onLine('npm error code EEXIST', true);
      onLine(`npm error File exists: ${launcherPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(npmCalls, 1, 'Must NOT retry npm when exact staged object fails verification');
  assert.equal(res.ok, false);
  assert.equal(res.collision?.verifiedLauncher, false);
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), swappedContent, 'Swapped unverified file must be restored untouched');
});

test('runSelfUpdate (npm, P1 #4): refuses cleanup when verified launcher is outside the active global npm prefix', async (t) => {
  const tmpDir = createTempDir(t);
  const activePrefix = path.join(tmpDir, 'active-prefix');
  const otherBinDir = path.join(tmpDir, 'other-prefix', 'bin');
  fs.mkdirSync(otherBinDir, { recursive: true });
  const outsideLauncher = path.join(otherBinDir, 'hm');
  fs.writeFileSync(
    outsideLauncher,
    ['#!/usr/bin/env sh', '# harness-mgr-shim', 'set -eu', "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"", ''].join('\n'),
    'utf8'
  );

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(activePrefix, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  let confirmCalled = false;
  const res = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => {
      confirmCalled = true;
      return true;
    },
    runCommand: async (_cmd, _args, { onLine }) => {
      onLine('npm error code EEXIST', true);
      onLine(`npm error File exists: ${outsideLauncher}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(confirmCalled, false, 'Must never offer cleanup for path outside active npm prefix');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EEXIST');
  assert.equal(res.collision?.ownedByActivePrefix, false);
  assert.equal(res.collision?.canAutoRemove, false);
  assert.equal(res.collision?.remediationCommand, null);
  assert.equal(fs.existsSync(outsideLauncher), true, 'Launcher outside active npm prefix must remain untouched');
});

test('runSelfUpdate (npm, P2 #10): rolling tail capture still detects trailing EEXIST after verbose/oversized npm output', async (t) => {
  const tmpDir = createTempDir(t);
  const prefixDir = path.join(tmpDir, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  fs.writeFileSync(
    launcherPath,
    ['#!/usr/bin/env sh', '# harness-mgr-shim', 'set -eu', "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"", ''].join('\n'),
    'utf8'
  );

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  const res = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    runCommand: async (_cmd, _args, { onLine }) => {
      // Emit > 64 KiB across 300 verbose lines + oversized lines BEFORE final EEXIST lines
      const bigPad = 'x'.repeat(4096);
      for (let i = 0; i < 300; i++) {
        onLine(`npm http fetch GET 200 https://registry.npmjs.org/pkg-${i} ${i % 20 === 0 ? bigPad : ''}`, false);
      }
      // P2 #4: Incomplete mid-line preview (final: false) and oversized >2 KiB truncated path must be ignored
      onLine(`npm error File exists: ${launcherPath.slice(0, -2)}`, true, { stream: 'stderr', final: false, replace: false });
      onLine(`npm error File exists: /tmp/${'a'.repeat(3000)}/hm`, true, { stream: 'stderr', final: true, replace: false });
      onLine('npm error code EEXIST', true, { stream: 'stderr', final: true, replace: false });
      onLine(`npm error path ${launcherPath}`, true, { stream: 'stderr', final: true, replace: false });
      onLine(`npm error File exists: ${launcherPath}`, true, { stream: 'stderr', final: true, replace: false });
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(res.ok, false);
  assert.equal(res.code, 'EEXIST');
  assert.equal(res.collision?.path, launcherPath);
  assert.equal(res.collision?.verifiedLauncher, true);
});

test('runSelfUpdate (npm): NEVER prompts or deletes unverified colliding file even if confirmCleanup returns true', async (t) => {
  const tmpDir = createTempDir(t);
  const prefixDir = path.join(tmpDir, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const unrelatedPath = path.join(binDir, 'hm');
  const originalContent = '#!/bin/sh\necho "unrelated custom hm tool"\n';
  fs.writeFileSync(unrelatedPath, originalContent, 'utf8');

  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  let confirmCalled = false;
  const logs = [];
  const res = await runSelfUpdate((line) => logs.push(line), {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => {
      confirmCalled = true;
      return true;
    },
    runCommand: async (_cmd, _args, { onLine }) => {
      onLine('npm error code EEXIST', true);
      onLine(`npm error path ${unrelatedPath}`, true);
      onLine(`npm error File exists: ${unrelatedPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.equal(confirmCalled, false, 'confirmCleanup must NEVER be offered for an unverified file');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EEXIST');
  assert.equal(res.collision?.verifiedLauncher, false);
  assert.equal(res.collision?.canAutoRemove, false);
  assert.equal(res.collision?.remediationCommand, null);
  assert.equal(fs.readFileSync(unrelatedPath, 'utf8'), originalContent, 'Unverified file must remain untouched');
  assert.equal(/\brm\s+-f\b/i.test(logs.join('\n')), false, 'Logs must never suggest blind rm -f for unverified file');
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. P2 #8 & #9: CLI flag spec (--yes/-y) and canPromptInteractively stderr guard
// ═════════════════════════════════════════════════════════════════════════════

test('CLI update self (P2 #8 & #9): accepts --yes/-y in COMMAND_SPECS and guards prompts with canPromptInteractively', () => {
  const spec = findCommandSpec('update');
  assert.ok(spec, 'update command spec must exist');
  assert.ok(spec.allowedFlags.includes('--yes'), 'update must allow --yes');
  assert.ok(spec.allowedFlags.includes('-y'), 'update must allow -y');

  const parsedYes = parseCliArgs(['update', '--yes']);
  assert.equal(validateFlagsForSpec(spec, parsedYes.flags), true);
  const parsedShortY = parseCliArgs(['update', '-y', '--apply']);
  assert.equal(validateFlagsForSpec(spec, parsedShortY.flags), true);
  const parsedUnknown = parseCliArgs(['update', '--bogus-flag']);
  assert.throws(() => validateFlagsForSpec(spec, parsedUnknown.flags), /--bogus-flag/);

  // Redirected stderr must NOT allow interactive prompts even when stdin & stdout are TTYs
  assert.equal(
    canPromptInteractively({
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      stderr: { isTTY: false },
      env: {},
    }),
    false
  );
  assert.equal(
    canPromptInteractively({
      stdin: { isTTY: true },
      stdout: { isTTY: true },
      stderr: { isTTY: true },
      env: {},
    }),
    true
  );

  const packagesSource = fs.readFileSync(PACKAGES_JS, 'utf8');
  assert.ok(
    packagesSource.includes('canPromptInteractively(ctx)'),
    'cmdSelfUpdate must use canPromptInteractively(ctx) so redirected stderr never blocks on an invisible prompt'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. scripts/install.sh collision warnings (P2 #11, #12) & README.md (P2 #13)
// ═════════════════════════════════════════════════════════════════════════════

test('scripts/install.sh & README.md: strict npm wrapper check, man page warning, and Windows/Unix install instructions', () => {
  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');

  assert.ok(shSource.includes('detect_npm_managed_wrapper()'), 'install.sh must define detect_npm_managed_wrapper()');
  // P2 #11: Must NOT infer npm uninstall from an unverified raw symlink suffix
  const detectWrapperStart = shSource.indexOf('detect_npm_managed_wrapper() {');
  const detectWrapperBody = shSource.slice(detectWrapperStart, shSource.indexOf('\nassert_safe_wrapper_path()', detectWrapperStart));
  assert.equal(
    detectWrapperBody.includes('readlink'),
    false,
    'detect_npm_managed_wrapper must not infer npm uninstall from raw unverified symlink suffixes'
  );
  assert.ok(
    detectWrapperBody.includes('paths_refer_to_same_file "$expected_npm_bin" "$BIN_DIR"'),
    'detect_npm_managed_wrapper must verify WRAPPER_PATH belongs to the npm package own prefix bin dir'
  );

  // P2 #12 & R3 P2 #8: Mention both wrapper and man page when sharing npm prefix, and isolate npm prefix probe cache/logs
  assert.ok(
    shSource.includes('detect_npm_prefix_bin_collision()') && shSource.includes('print_npm_prefix_collision_warning()'),
    'install.sh must define npm prefix collision warning helpers'
  );
  assert.ok(
    shSource.includes('NPM_CONFIG_CACHE="$probe_cache"') &&
      shSource.includes('NPM_CONFIG_LOGS_MAX=0') &&
      shSource.includes('"$npm_path" prefix -g </dev/null'),
    'install.sh must isolate npm prefix -g probe with disposable NPM_CONFIG_CACHE, NPM_CONFIG_LOGS_MAX=0, and stdin from /dev/null'
  );
  const prefixWarnStart = shSource.indexOf('print_npm_prefix_collision_warning() {');
  const prefixWarnBody = shSource.slice(prefixWarnStart, prefixWarnStart + 2600);
  assert.ok(
    prefixWarnBody.includes('/man/man1/hm.1'),
    'print_npm_prefix_collision_warning must also mention checking/removing hm.1 man page under shared prefix'
  );
  // P1 #1: Must verify man page ownership via is_owned_hm_man_page before putting hm.1 into rm -f
  assert.ok(
    prefixWarnBody.includes('is_owned_hm_man_page "$man_path" "${INSTALL_DIR}/man/hm.1"'),
    'print_npm_prefix_collision_warning must verify man page ownership before including hm.1 in rm -f'
  );
  assert.ok(
    prefixWarnBody.includes('not verified as installer-owned'),
    'print_npm_prefix_collision_warning must instruct inspecting unowned man pages rather than deleting them'
  );

  // P2 #13 & R2 P2 #10: README has Unix one-liner, man-page check/removal, AND platform-independent npm install step
  const readme = fs.readFileSync(INSTALL_MD, 'utf8');
  assert.ok(
    readme.includes('rm -f ~/.local/bin/hm && npm install -g harness-mgr'),
    'docs/install.md must document the standalone-to-npm migration one-liner'
  );
  assert.ok(
    readme.includes('~/.local/share/man/man1/hm.1'),
    'docs/install.md must document verifying/removing ~/.local/share/man/man1/hm.1 under default ~/.local npm prefix'
  );
  const migrateSectionStart = readme.indexOf('### Migrating from a release installer');
  const migrateSection = readme.slice(migrateSectionStart, readme.indexOf('### Uninstall', migrateSectionStart));
  const step3Idx = migrateSection.indexOf('3. Install from npm');
  assert.ok(step3Idx > 0, 'docs/install.md migration section must retain Step 3 Install from npm');
  assert.ok(
    migrateSection.slice(step3Idx).includes('npm install -g harness-mgr'),
    'docs/install.md migration Step 3 must include platform-independent npm install -g harness-mgr for Windows and Unix users'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. Codex review round 4: unmarked wrappers, physical parent, npm ps1 shim, exec bit, metadata-only hints
// ═════════════════════════════════════════════════════════════════════════════

const STANDALONE_LAUNCHER = ['#!/usr/bin/env sh', '# harness-mgr-shim', 'set -eu', "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"", ''].join('\n');
// npm's current cmd-shim `sh` template, as written for a POSIX global install of harness-mgr.
const NPM_POSIX_SHIM = [
  '#!/bin/sh',
  'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
  '',
  'case `uname` in',
  '    *CYGWIN*|*MINGW*|*MSYS*)',
  '        if command -v cygpath > /dev/null 2>&1; then',
  '            basedir=`cygpath -w "$basedir"`',
  '        fi',
  '    ;;',
  'esac',
  '',
  'if [ -x "$basedir/node" ]; then',
  '  exec "$basedir/node"  "$basedir/../lib/node_modules/harness-mgr/bin/hm.js" "$@"',
  'else ',
  '  exec node  "$basedir/../lib/node_modules/harness-mgr/bin/hm.js" "$@"',
  'fi',
  '',
].join('\n');

function eexistThenRetry(launcherPath, onRetry) {
  let calls = 0;
  return async (_cmd, _args, { onLine }) => {
    calls++;
    if (calls === 1) {
      onLine('npm error code EEXIST', true);
      onLine(`npm error File exists: ${launcherPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    }
    onRetry();
    return { ok: true, cancelled: false, code: 0 };
  };
}

test('inspectCollidingHmLauncher (R4 P1 #1): unmarked wrapper is verified by the target package.json, never by a path substring', (t) => {
  const tmpDir = createTempDir(t);
  const writeWrapper = (name, entry) => {
    const p = path.join(tmpDir, name);
    // The wrapper is a POSIX script: write `/` separators so the fixture also parses on Windows CI.
    fs.writeFileSync(p, ['#!/bin/sh', 'set -eu', `exec node '${entry.replace(/\\/g, '/')}' "$@"`, ''].join('\n'), 'utf8');
    return p;
  };
  const makePkg = (dirName, pkg) => {
    const root = path.join(tmpDir, dirName);
    fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
    fs.writeFileSync(path.join(root, 'bin', 'hm.js'), '#!/usr/bin/env node\n', 'utf8');
    if (pkg) fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify(pkg), 'utf8');
    return path.join(root, 'bin', 'hm.js');
  };

  const rejected = [
    ['missing target with harness-mgr substring', '/opt/harness-mgr-tools/bin/hm.js'],
    ['unrelated package in a harness-mgr-named dir', makePkg('harness-mgr-tools', { name: 'other-tool', bin: { hm: 'bin/hm.js' } })],
    ['harness-mgr dir without package.json', makePkg('harness-mgr', null)],
    ['right name but bin.hm elsewhere', makePkg('pkg-wrong-bin', { name: 'harness-mgr', bin: { hm: 'cli.js' } })],
  ];
  rejected.forEach(([label, entry], i) => {
    const res = inspectCollidingHmLauncher(writeWrapper(`hm-rej-${i}`, entry), { platform: 'darwin' });
    assert.equal(res.verified, false, `${label} must not be verified`);
  });

  const realEntry = makePkg('anydir', { name: 'harness-mgr', bin: { hm: './bin/hm.js', 'harness-mgr': 'bin/hm.js' } });
  const okRes = inspectCollidingHmLauncher(writeWrapper('hm-ok', realEntry), { platform: 'darwin' });
  assert.equal(okRes.verified, true, okRes.reason);
  assert.equal(okRes.kind, 'standalone-posix-wrapper');
});

test('runSelfUpdate (npm, R4 P1 #2): resolves the physical parent once and refuses cleanup when the physical lookup fails', async (t) => {
  const tmpDir = createTempDir(t);
  const prefixDir = path.join(tmpDir, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  fs.writeFileSync(launcherPath, STANDALONE_LAUNCHER, 'utf8');
  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  // The ownership comparison resolves candidate dir + expected dir once each; nothing re-resolves afterwards.
  let binRealpathCalls = 0;
  const countingFs = {
    ...fs,
    realpathSync: (p, ...rest) => {
      if (p === binDir) binRealpathCalls++;
      return fs.realpathSync(p, ...rest);
    },
  };
  assert.equal(isExpectedNpmPrefixDestination(launcherPath, npmRoot, { platform: 'darwin', fsOps: countingFs }), true);
  assert.equal(binRealpathCalls, 2, 'bin dir must not be re-resolved after the ownership comparison');

  let confirmCalled = false;
  const res = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    fsOps: {
      ...fs,
      realpathSync: (p, ...rest) => {
        if (p === binDir) throw Object.assign(new Error('EACCES'), { code: 'EACCES' });
        return fs.realpathSync(p, ...rest);
      },
    },
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => {
      confirmCalled = true;
      return true;
    },
    runCommand: eexistThenRetry(launcherPath, () => {}),
  });
  assert.equal(confirmCalled, false, 'Must not offer cleanup when the physical parent lookup fails');
  assert.equal(res.ok, false);
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), STANDALONE_LAUNCHER);
  assert.deepEqual(fs.readdirSync(binDir), ['hm']);
});

test('inspectCollidingHmLauncher (R4 P2 #3): recognizes npm-generated hm.ps1 and exposes its package target', (t) => {
  const tmpDir = createTempDir(t);
  const target = '"$basedir/node_modules/harness-mgr/bin/hm.js"';
  const npmPs1 = [
    '#!/usr/bin/env pwsh',
    '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
    '',
    '$exe=""',
    'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
    '  # Fix case when both the Windows and Linux builds of Node',
    '  # are installed in the same directory',
    '  $exe=".exe"',
    '}',
    '$ret=0',
    'if (Test-Path "$basedir/node$exe") {',
    '  # Support pipeline input',
    '  if ($MyInvocation.ExpectingInput) {',
    `    $input | & "$basedir/node$exe"  ${target} $args`,
    '  } else {',
    `    & "$basedir/node$exe"  ${target} $args`,
    '  }',
    '  $ret=$LASTEXITCODE',
    '} else {',
    '  # Support pipeline input',
    '  if ($MyInvocation.ExpectingInput) {',
    `    $input | & "node$exe"  ${target} $args`,
    '  } else {',
    `    & "node$exe"  ${target} $args`,
    '  }',
    '  $ret=$LASTEXITCODE',
    '}',
    'exit $ret',
    '',
  ].join('\n');
  const ps1Path = path.join(tmpDir, 'hm.ps1');
  fs.writeFileSync(ps1Path, npmPs1, 'utf8');
  const res = inspectCollidingHmLauncher(ps1Path, { platform: 'win32' });
  assert.equal(res.verified, true, res.reason);
  assert.equal(res.kind, 'npm-hm-shim');
  assert.equal(res.resolvedTarget, path.join(tmpDir, 'node_modules', 'harness-mgr', 'bin', 'hm.js'));

  // Staged copy resolves against the original directory, not the stage dir
  const stageDir = path.join(tmpDir, '.hm-eexist-stage-x');
  fs.mkdirSync(stageDir);
  fs.writeFileSync(path.join(stageDir, 'hm.ps1'), npmPs1, 'utf8');
  const stagedRes = inspectCollidingHmLauncher(path.join(stageDir, 'hm.ps1'), { platform: 'win32', originalDir: tmpDir });
  assert.equal(stagedRes.resolvedTarget, res.resolvedTarget);

  for (const [label, tampered] of [
    ['extra command', npmPs1.replace('$ret=0', '$ret=0\nRemove-Item C:\\ -Recurse')],
    ['other package target', npmPs1.replaceAll('node_modules/harness-mgr/', 'node_modules/evil/')],
    ['mixed targets', npmPs1.replace('node_modules/harness-mgr/', 'node_modules/harness-manager/')],
  ]) {
    fs.writeFileSync(ps1Path, tampered, 'utf8');
    assert.equal(inspectCollidingHmLauncher(ps1Path, { platform: 'win32' }).verified, false, `${label} must be rejected`);
  }
});

test('runSelfUpdate (npm, R4 P2 #4): keeps the backup when the recreated POSIX destination is non-executable or resolves outside the package', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX mode bits are not meaningful on Windows');
    return;
  }
  const cases = [
    { label: 'non-executable shim', mode: 0o644, content: NPM_POSIX_SHIM, match: /not executable/ },
    {
      label: 'executable shim whose package entry does not exist',
      mode: 0o755,
      content: NPM_POSIX_SHIM.replaceAll('../lib/node_modules', 'node_modules'),
      match: /not the updated npm package/,
    },
  ];
  for (const tc of cases) {
    const tmpDir = createTempDir(t);
    const prefixDir = path.join(tmpDir, '.local');
    const binDir = path.join(prefixDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const launcherPath = path.join(binDir, 'hm');
    fs.writeFileSync(launcherPath, STANDALONE_LAUNCHER, 'utf8');
    const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
    const fakeNpmBin = path.join(tmpDir, 'fake-npm');
    fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

    const res = await runSelfUpdate(() => {}, {
      installDir,
      expectedVersion: '2.9.2',
      platform: 'darwin',
      npmBin: fakeNpmBin,
      execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
      confirmCleanup: async () => true,
      runCommand: eexistThenRetry(launcherPath, () => {
        fs.writeFileSync(launcherPath, tc.content, { encoding: 'utf8', mode: tc.mode });
      }),
    });
    assert.equal(res.ok, false, `${tc.label}: must fail`);
    assert.match(res.error || '', tc.match, tc.label);
    assert.equal(res.cleanedCollisions, undefined, `${tc.label}: backup must not be discarded`);
    assert.equal(res.rollbackFailures?.length, 1, `${tc.label}: staged backup must be preserved`);
    assert.equal(fs.readFileSync(res.rollbackFailures[0].backupPath, 'utf8'), STANDALONE_LAUNCHER);
  }
});

test('buildNpmEexistRemediation (R4 P2 #7): special files and symlinks get metadata-only inspection commands', () => {
  const p = '/Users/alice/.local/bin/hm';
  const opts = { packageSpec: 'harness-mgr', platform: 'darwin', homeDir: '/Users/alice' };
  for (const kind of ['special-file', 'unverified-symlink', 'dangling-symlink', 'directory', 'unreadable']) {
    const rem = buildNpmEexistRemediation({ code: 'EEXIST', path: p }, { exists: kind !== 'unreadable', verified: false, kind, path: p, reason: 'x' }, opts);
    const text = rem.guidance.join('\n');
    assert.equal(/\b(?:head|cat|less|tail)\b/.test(text), false, `${kind}: must never suggest reading content`);
    assert.ok(text.includes('ls -lad ~/.local/bin/hm; stat ~/.local/bin/hm'), `${kind}: must suggest metadata inspection`);
  }
  const regular = buildNpmEexistRemediation({ code: 'EEXIST', path: p }, { exists: true, verified: false, kind: 'unverified-file', path: p, reason: 'x' }, opts);
  assert.ok(regular.guidance.join('\n').includes('ls -la ~/.local/bin/hm && head -n 20 ~/.local/bin/hm'));

  const winP = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\hm.cmd';
  const winRem = buildNpmEexistRemediation({ code: 'EEXIST', path: winP }, { exists: true, verified: false, kind: 'unverified-symlink', path: winP, reason: 'x' }, { platform: 'win32' });
  assert.equal(winRem.guidance.join('\n').includes('Get-Content'), false);
});

test('scripts/install.sh & README.md (R4 P2 #5, P2 #6, P3 #8): separate man-page block, man-only collision, and no npm probe without mktemp', (t) => {
  const readme = fs.readFileSync(INSTALL_MD, 'utf8');
  const blocks = [...readme.matchAll(/```bash\n([\s\S]*?)```/g)].map((m) => m[1]);
  const wrapperBlock = blocks.find((b) => b.includes('rm -f ~/.local/bin/hm && npm install -g harness-mgr'));
  assert.ok(wrapperBlock, 'docs/install.md must keep the wrapper one-liner');
  assert.equal(wrapperBlock.includes('hm.1'), false, 'The main copy-paste block must never remove hm.1');
  const manBlock = blocks.find((b) => b.includes('rm -f ~/.local/share/man/man1/hm.1'));
  assert.ok(manBlock, 'docs/install.md must keep the optional man-page removal in its own block');
  assert.ok(
    readme.indexOf('confirm you own it') > readme.indexOf(wrapperBlock) && readme.indexOf('confirm you own it') < readme.indexOf(manBlock),
    'Path/ownership verification instructions must sit between the two blocks'
  );

  const bashBin = findSafeBashBinary();
  if (!bashBin || process.platform === 'win32') return;

  const tmpDir = createTempDir(t, 'hm-367-sh4-');
  const fakeHome = path.join(tmpDir, 'home');
  const fakeBin = path.join(tmpDir, 'mock-bin');
  const npmPrefix = path.join(tmpDir, 'npm-prefix');
  const probeLog = path.join(tmpDir, 'npm-probe.log');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });
  fs.mkdirSync(path.join(npmPrefix, 'share'), { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'tmp'), { recursive: true });
  fs.writeFileSync(
    path.join(fakeBin, 'npm'),
    `#!/bin/sh\nif [ "$1" = "prefix" ] && [ "$2" = "-g" ]; then\n  echo probed >> "${probeLog}"\n  printf '%s\\n' "${npmPrefix}"\nfi\nexit 0\n`,
    { mode: 0o755 }
  );
  const env = {
    HOME: fakeHome,
    XDG_DATA_HOME: path.join(npmPrefix, 'share'),
    TMPDIR: path.join(tmpDir, 'tmp'),
    NO_COLOR: '1',
    PATH: `${fakeBin}:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
  };
  const run = () =>
    spawnSync(bashBin, [INSTALL_SH, '--check-only', '--dir', path.join(tmpDir, 'install-target')], {
      cwd: fakeHome, // outside the mock npm directory: an npm under $PWD is refused
      env,
      encoding: 'utf8',
      shell: false,
      timeout: 20_000,
    });

  // P2 #6: bin dirs differ (~/.local/bin vs <npm-prefix>/bin) but the man-page destination is shared
  const manOnly = run();
  assert.match(manOnly.stdout, /npm prefix:\s+WARNING .*shares man page path .*hm\.1/, `stdout:\n${manOnly.stdout}\nstderr:\n${manOnly.stderr}`);
  assert.equal(fs.existsSync(probeLog), true);

  // P3 #8: mktemp fails -> the optional probe is skipped entirely in --check-only
  fs.rmSync(probeLog);
  fs.writeFileSync(path.join(fakeBin, 'mktemp'), '#!/bin/sh\nexit 1\n', { mode: 0o755 });
  const noMktemp = run();
  assert.equal(fs.existsSync(probeLog), false, `npm prefix -g must not run without a disposable cache\nstdout:\n${noMktemp.stdout}`);
  assert.equal(/npm prefix:\s+WARNING/.test(noMktemp.stdout), false);
  assert.equal(fs.existsSync(path.join(fakeHome, '.npm')), false);
});

test('scripts/install.sh: bash -n syntax check and runtime --check-only collision warnings', (t) => {
  const bashBin = findSafeBashBinary();
  if (!bashBin) {
    t.skip('No safe POSIX/Git Bash binary available on this host');
    return;
  }

  const syntaxRes = spawnSync(bashBin, ['-n', INSTALL_SH], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 15_000,
  });
  assert.equal(syntaxRes.error, undefined, `bash -n spawn error: ${syntaxRes.error?.message}`);
  assert.equal(syntaxRes.status, 0, `bash -n failed:\n${syntaxRes.stderr}`);

  if (process.platform === 'win32') {
    // Full POSIX --check-only execution uses POSIX PATH/symlink semantics; syntax check already verified above.
    return;
  }

  const tmpDir = createTempDir(t, 'hm-367-sh-');
  const fakeHome = path.join(tmpDir, 'home');
  const fakeBin = path.join(tmpDir, 'mock-bin');
  const installDir = path.join(tmpDir, 'install-target');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeBin, { recursive: true });

  // Case A: mock npm whose `npm prefix -g` resolves to $HOME/.local -> --check-only warns (including hm.1) without failing
  const mockNpm = path.join(fakeBin, 'npm');
  fs.writeFileSync(
    mockNpm,
    `#!/bin/sh\nif [ "$1" = "prefix" ] && [ "$2" = "-g" ]; then\n  printf '%s\\n' "${fakeHome}/.local"\n  exit 0\nfi\nexit 0\n`,
    { mode: 0o755 }
  );

  const env = {
    HOME: fakeHome,
    XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    TMPDIR: path.join(tmpDir, 'tmp'),
    NO_COLOR: '1',
    PATH: `${fakeBin}:${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`,
  };
  fs.mkdirSync(env.TMPDIR, { recursive: true });

  const prefixWarnRes = spawnSync(bashBin, [INSTALL_SH, '--check-only', '--dir', installDir], {
    cwd: fakeHome, // outside the mock npm directory: an npm under $PWD is refused
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20_000,
  });
  assert.equal(
    prefixWarnRes.status,
    0,
    `--check-only should warn (not fail) on matching npm prefix\nstdout:\n${prefixWarnRes.stdout}\nstderr:\n${prefixWarnRes.stderr}`
  );
  assert.match(prefixWarnRes.stdout, /npm prefix:\s+WARNING/i);
  assert.match(prefixWarnRes.stdout, /hm\.1/, '--check-only should mention man page when XDG_DATA_HOME shares npm prefix');

  // Case B: existing verified npm-managed hm occupies $HOME/.local/bin/hm -> --check-only flags npm-managed CONFLICT
  const localBin = path.join(fakeHome, '.local', 'bin');
  const npmPkgDir = path.join(fakeHome, '.local', 'lib', 'node_modules', 'harness-mgr');
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(path.join(npmPkgDir, 'bin'), { recursive: true });
  fs.writeFileSync(
    path.join(npmPkgDir, 'package.json'),
    JSON.stringify({ name: 'harness-mgr', version: '2.9.1' }),
    'utf8'
  );
  fs.writeFileSync(path.join(npmPkgDir, 'bin', 'hm.js'), '#!/usr/bin/env node\n', { mode: 0o755 });
  fs.symlinkSync('../lib/node_modules/harness-mgr/bin/hm.js', path.join(localBin, 'hm'));

  const npmOccupiedRes = spawnSync(bashBin, [INSTALL_SH, '--check-only', '--dir', installDir], {
    cwd: fakeHome,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20_000,
  });
  assert.equal(npmOccupiedRes.status, 1, '--check-only should fail when npm-managed hm already occupies ~/.local/bin/hm');
  assert.match(npmOccupiedRes.stdout, /npm-managed hm/i);
  assert.match(npmOccupiedRes.stdout, /npm uninstall -g/i);

  // Case C (P2 #11): symlink with matching suffix but NO valid global package -> generic symlink conflict (NOT npm uninstall)
  fs.unlinkSync(path.join(localBin, 'hm'));
  fs.rmSync(npmPkgDir, { recursive: true, force: true });
  fs.symlinkSync('../lib/node_modules/harness-mgr/bin/hm.js', path.join(localBin, 'hm'));

  const unverifiedLinkRes = spawnSync(bashBin, [INSTALL_SH, '--check-only', '--dir', installDir], {
    cwd: fakeHome,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: 20_000,
  });
  assert.equal(unverifiedLinkRes.status, 1);
  assert.match(unverifiedLinkRes.stdout, /is a symbolic link/i);
  assert.equal(/npm uninstall -g/i.test(unverifiedLinkRes.stdout), false);
});

test('inspectCollidingHmLauncher (R2 P1 #2): standalone hm.ps1 must match the shipped shim body line for line', (t) => {
  const tmpDir = createTempDir(t);
  const ps1 = path.join(tmpDir, 'hm.ps1');
  const body = readShippedPs1ShimBody();
  assert.ok(body.split('\r\n').length > 60, 'the parsed install.ps1 template must not be empty');

  fs.writeFileSync(ps1, body, 'utf8');
  const shipped = inspectCollidingHmLauncher(ps1, { platform: 'win32' });
  assert.equal(shipped.kind, 'standalone-win-ps1-shim', `shipped shim must verify: ${shipped.reason}`);

  const rejected = {
    'marker + hm-shim.mjs mention only': ['# harness-mgr-shim', '$shim = Join-Path $PSScriptRoot "hm-shim.mjs"', 'node $shim @args', ''].join('\r\n'),
    'shipped body with an extra command': body.replace('& $nodeExe $entryPath @args', 'Remove-Item -Recurse $HOME\r\n& $nodeExe $entryPath @args'),
    'shipped body with a changed invocation': body.replace('& $nodeExe $entryPath @args', '& $nodeExe $entryPath @args; calc.exe'),
    'shipped body without the marker': body.replace('# harness-mgr-shim\r\n', ''),
  };
  for (const [label, content] of Object.entries(rejected)) {
    fs.writeFileSync(ps1, content, 'utf8');
    const res = inspectCollidingHmLauncher(ps1, { platform: 'win32' });
    assert.equal(res.verified, false, `${label} must not be verified`);
  }
});

test('inspectCollidingHmLauncher (R2 P1 #3): hm.1 needs the shipped generated header, not a harness-mgr mention', (t) => {
  const tmpDir = createTempDir(t);
  const man = path.join(tmpDir, 'hm.1');
  const shipped = fs.readFileSync(SHIPPED_MAN_PAGE, 'utf8');
  const [titleLine, generatedLine] = shipped.split('\n');
  const rejected = {
    'foreign page naming harness-mgr(1) in SEE ALSO': '.TH HM 1 "2024" "hm 1.0" "Mercurial tools"\n.SH NAME\nhm \\- other tool\n.SH SEE ALSO\nharness-mgr(1)\n',
    'foreign title with harness-mgr in the header text': '.TH HM 1 "other" "see harness-mgr" "User Commands"\n.SH NAME\nhm\n',
    'shipped title without the generated-by line': `${titleLine}\n.SH NAME\nhm\n`,
    'generated-by line without the shipped title': `.TH HM 1 "x" "y" "z"\n${generatedLine}\n`,
    'shipped header not at the top': `.\\" note\n${titleLine}\n${generatedLine}\n`,
  };
  for (const [label, content] of Object.entries(rejected)) {
    fs.writeFileSync(man, content, 'utf8');
    assert.equal(inspectCollidingHmLauncher(man, { platform: 'darwin' }).verified, false, `${label} must not be verified`);
  }
  fs.writeFileSync(man, `${titleLine}\n${generatedLine}\n.SH NAME\nhm\n`, 'utf8');
  assert.equal(inspectCollidingHmLauncher(man, { platform: 'darwin' }).kind, 'hm-manpage');
});

test('runSelfUpdate (npm, R2 P2 #5): a man-page kind recreated at bin/hm is not a valid launcher', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX symlink semantics');
    return;
  }
  const tmpDir = createTempDir(t);
  const prefixDir = path.join(tmpDir, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  fs.writeFileSync(launcherPath, STANDALONE_LAUNCHER, 'utf8');
  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  fs.mkdirSync(path.join(installDir, 'man'), { recursive: true });
  fs.copyFileSync(SHIPPED_MAN_PAGE, path.join(installDir, 'man', 'hm.1'));
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  const res = await runSelfUpdate(() => {}, {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: eexistThenRetry(launcherPath, () => {
      fs.symlinkSync(path.join(installDir, 'man', 'hm.1'), launcherPath);
    }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /not a verified npm Harness Manager launcher \(hm-manpage-symlink/);
  assert.equal(res.cleanedCollisions, undefined);
  assert.equal(fs.readFileSync(res.rollbackFailures[0].backupPath, 'utf8'), STANDALONE_LAUNCHER);
});

test('runSelfUpdate (npm, R2 P2 #6): keeps the staged backup and reports its path when the installed version does not verify', async (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX mode bits are not meaningful on Windows');
    return;
  }
  const tmpDir = createTempDir(t);
  const prefixDir = path.join(tmpDir, '.local');
  const binDir = path.join(prefixDir, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  fs.writeFileSync(launcherPath, STANDALONE_LAUNCHER, 'utf8');
  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');

  const lines = [];
  // npm recreates a valid shim but leaves package.json at 2.9.0, so the version check fails.
  const res = await runSelfUpdate((line) => lines.push(String(line)), {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: eexistThenRetry(launcherPath, () => {
      fs.writeFileSync(launcherPath, NPM_POSIX_SHIM, { encoding: 'utf8', mode: 0o755 });
    }),
  });
  assert.equal(res.ok, false);
  assert.equal(res.expectedVersion, '2.9.2');
  assert.equal(res.cleanedCollisions, undefined, 'backup must not be discarded before the version verifies');
  assert.equal(res.rollbackFailures?.length, 1);
  assert.equal(res.rollbackFailures[0].skippedExisting, true);
  const backupPath = res.rollbackFailures[0].backupPath;
  assert.equal(fs.readFileSync(backupPath, 'utf8'), STANDALONE_LAUNCHER);
  assert.equal(fs.readFileSync(launcherPath, 'utf8'), NPM_POSIX_SHIM, 'rollback must not replace the existing file');
  assert.ok((res.error || '').includes(backupPath), 'result error must report the backup path');
  assert.ok(lines.some((l) => l.includes(backupPath)), 'output must report the backup path');
});

test('buildNpmEexistRemediation (R2 P2 #7): no auto-remove and no removal command without a resolved physical path', () => {
  const collision = { code: 'EEXIST', path: '/home/alice/.local/bin/hm' };
  const inspection = { exists: true, verified: true, kind: 'standalone-posix-wrapper', path: collision.path, reason: 'ok' };
  const base = { platform: 'linux', homeDir: '/home/alice', ownedByActivePrefix: true };
  const resolved = buildNpmEexistRemediation(collision, inspection, { ...base, physicalPathResolved: true });
  assert.equal(resolved.canAutoRemove, true);
  const unresolved = buildNpmEexistRemediation(collision, inspection, { ...base, physicalPathResolved: false });
  assert.equal(unresolved.canAutoRemove, false);
  assert.equal(unresolved.remediationCommand, null);
  assert.equal(unresolved.guidance.some((g) => /\brm -f\b|Remove-Item/.test(g)), false, 'guidance must not print a removal command');
  assert.match(unresolved.reason, /physical location/);
});

test('scripts/install.sh & README.md (R2 P1 #1, P2 #8): trusted absolute npm for the probe and dest-based man-page guidance', (t) => {
  const readme = fs.readFileSync(INSTALL_MD, 'utf8');
  assert.match(readme, /npm error dest …\/share\/man\/man1\/hm\.1/);
  assert.match(readme, /File exists: …\/share\/man\/man1\/hm\.1/);
  assert.equal(/Use the exact path npm printed \(`npm error path/.test(readme), false);

  const shSource = fs.readFileSync(INSTALL_SH, 'utf8');
  assert.equal((shSource.match(/"\$npm_path" prefix -g <\/dev\/null/g) || []).length, 2, 'both probe branches must run the resolved npm');
  assert.equal(/^\s*npm prefix -g/m.test(shSource), false, 'the probe must never run a bare `npm`');

  const bashBin = findSafeBashBinary();
  if (!bashBin || process.platform === 'win32') return;
  const tmpDir = createTempDir(t, 'hm-367-npm-');
  const fakeHome = path.join(tmpDir, 'home');
  const project = path.join(tmpDir, 'project');
  const projectBin = path.join(project, 'node_modules', '.bin');
  const trustedBin = path.join(tmpDir, 'trusted-bin');
  const marker = path.join(tmpDir, 'untrusted-npm-ran');
  for (const d of [fakeHome, projectBin, trustedBin, path.join(tmpDir, 'tmp')]) fs.mkdirSync(d, { recursive: true });
  const evil = `#!/bin/sh\n: > '${marker}'\nprintf '%s\\n' '${fakeHome}/.local'\n`;
  fs.writeFileSync(path.join(project, 'npm'), evil, { mode: 0o755 });
  fs.writeFileSync(path.join(projectBin, 'npm'), evil, { mode: 0o755 });
  fs.writeFileSync(path.join(trustedBin, 'npm'), `#!/bin/sh\nprintf '%s\\n' '${fakeHome}/.local'\n`, { mode: 0o755 });
  const sysPath = `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  const run = (pathPrefix) =>
    spawnSync(bashBin, [INSTALL_SH, '--check-only', '--dir', path.join(tmpDir, 'install-target')], {
      cwd: project,
      env: {
        HOME: fakeHome,
        XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
        TMPDIR: path.join(tmpDir, 'tmp'),
        NO_COLOR: '1',
        PATH: `${pathPrefix}:${sysPath}`,
      },
      encoding: 'utf8',
      shell: false,
      timeout: 20_000,
    });

  for (const prefix of ['.', project, projectBin, 'node_modules/.bin']) {
    const res = run(prefix);
    assert.equal(fs.existsSync(marker), false, `npm from PATH entry "${prefix}" must not run\n${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /npm prefix:\s+WARNING/i, `untrusted npm (${prefix}) must skip the probe`);
  }
  const trusted = run(trustedBin);
  assert.match(trusted.stdout, /npm prefix:\s+WARNING/i, `trusted absolute npm must still be probed\n${trusted.stdout}\n${trusted.stderr}`);
});

function runInstallCheckOnly(bashBin, { cwd, fakeHome, tmpRoot, pathPrefix, xdgDataHome }) {
  const sysPath = `${path.dirname(process.execPath)}:/usr/local/bin:/usr/bin:/bin`;
  return spawnSync(bashBin, [INSTALL_SH, '--check-only', '--dir', path.join(tmpRoot, 'install-target')], {
    cwd,
    env: {
      HOME: fakeHome,
      XDG_DATA_HOME: xdgDataHome || path.join(fakeHome, '.local', 'share'),
      TMPDIR: path.join(tmpRoot, 'tmp'),
      NO_COLOR: '1',
      PATH: `${pathPrefix}:${sysPath}`,
    },
    encoding: 'utf8',
    shell: false,
    timeout: 20_000,
  });
}

test('scripts/install.sh (R3 P1 #1): npm under $PWD, reached by a symlink into $PWD, or inside the enclosing git checkout is never run', (t) => {
  const bashBin = findSafeBashBinary();
  if (!bashBin || process.platform === 'win32') {
    t.skip('needs a POSIX bash');
    return;
  }
  const tmpDir = createTempDir(t, 'hm-367-r3npm-');
  const fakeHome = path.join(tmpDir, 'home');
  const repo = path.join(tmpDir, 'repo');
  const project = path.join(repo, 'packages', 'app');
  const projectBin = path.join(project, 'bin');
  const repoTools = path.join(repo, 'tools');
  const linkBin = path.join(tmpDir, 'link-bin');
  const trustedBin = path.join(tmpDir, 'trusted-bin');
  const marker = path.join(tmpDir, 'untrusted-npm-ran');
  for (const d of [fakeHome, path.join(repo, '.git'), projectBin, repoTools, linkBin, trustedBin, path.join(tmpDir, 'tmp')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  const evil = `#!/bin/sh\n: > '${marker}'\nprintf '%s\\n' '${fakeHome}/.local'\n`;
  fs.writeFileSync(path.join(projectBin, 'npm'), evil, { mode: 0o755 });
  fs.writeFileSync(path.join(repoTools, 'npm'), evil, { mode: 0o755 });
  fs.symlinkSync(path.join(projectBin, 'npm'), path.join(linkBin, 'npm'));
  fs.writeFileSync(path.join(trustedBin, 'npm'), `#!/bin/sh\nprintf '%s\\n' '${fakeHome}/.local'\n`, { mode: 0o755 });

  const cases = {
    '$PWD/bin': projectBin,
    'symlink outside $PWD whose target is inside $PWD': linkBin,
    'sibling directory of the enclosing git checkout': repoTools,
  };
  for (const [label, prefix] of Object.entries(cases)) {
    const res = runInstallCheckOnly(bashBin, { cwd: project, fakeHome, tmpRoot: tmpDir, pathPrefix: prefix });
    assert.equal(fs.existsSync(marker), false, `${label}: npm must not run\n${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /npm prefix:\s+WARNING/i, `${label}: probe must be skipped`);
  }
  const trusted = runInstallCheckOnly(bashBin, { cwd: project, fakeHome, tmpRoot: tmpDir, pathPrefix: trustedBin });
  assert.match(trusted.stdout, /npm prefix:\s+WARNING/i, `npm outside the checkout must still be probed\n${trusted.stdout}\n${trusted.stderr}`);
});

test('inspectCollidingHmLauncher (R3 P1 #2): unmarked hm.cmd needs a verified hm-shim.mjs, not just a sibling with that name', (t) => {
  const tmpDir = createTempDir(t);
  const cmd = path.join(tmpDir, 'hm.cmd');
  const mjs = path.join(tmpDir, 'hm-shim.mjs');
  fs.writeFileSync(cmd, ['@echo off', 'setlocal', 'node "%~dp0hm-shim.mjs" %*', ''].join('\r\n'), 'utf8');

  assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, false, 'no sibling hm-shim.mjs');

  fs.writeFileSync(mjs, "import { spawn } from 'node:child_process';\nspawn('my-own-tool');\n", 'utf8');
  assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, false, 'foreign sibling hm-shim.mjs');

  const shippedMjs = [
    '// harness-mgr-shim',
    "import { readFileSync } from 'node:fs';",
    "import { pathToFileURL } from 'node:url';",
    '',
    "const configPath = new URL('./hm-shim.json', import.meta.url);",
    "const config = JSON.parse(readFileSync(configPath, 'utf8'));",
    "if (!config || typeof config.entry !== 'string' || !config.entry) {",
    "  console.error('hm-shim: missing entry path in hm-shim.json');",
    '  process.exit(1);',
    '}',
    'await import(pathToFileURL(config.entry).href);',
    '',
  ].join('\n');
  fs.writeFileSync(mjs, `${shippedMjs}spawn('extra');\n`, 'utf8');
  assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, false, 'shipped hm-shim.mjs with an extra line');

  fs.writeFileSync(mjs, shippedMjs, 'utf8');
  const owned = inspectCollidingHmLauncher(cmd, { platform: 'win32' });
  assert.equal(owned.kind, 'standalone-win-cmd-shim', `shipped sibling must verify: ${owned.reason}`);

  // A staged copy is checked against the siblings of its original directory.
  const stageDir = path.join(tmpDir, '.hm-eexist-stage-x');
  fs.mkdirSync(stageDir);
  fs.renameSync(cmd, path.join(stageDir, 'hm.cmd'));
  assert.equal(inspectCollidingHmLauncher(path.join(stageDir, 'hm.cmd'), { platform: 'win32', originalDir: tmpDir }).verified, true);
});

test('scripts/install.sh (R3 P2 #3): the installer keeps its executable bit', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX mode bits only');
    return;
  }
  // Owner execute bit only: a checkout made under umask 077 has mode 0700, not 0755.
  assert.ok((fs.statSync(INSTALL_SH).mode & 0o100) !== 0, 'scripts/install.sh must be executable by its owner');
});

test('inspectCollidingHmLauncher (R3 P2 #4): standalone hm.ps1 must match the shipped body in order, with no repeated line', (t) => {
  const tmpDir = createTempDir(t);
  const ps1 = path.join(tmpDir, 'hm.ps1');
  const body = readShippedPs1ShimBody();
  const invoke = '& $nodeExe $entryPath @args';
  const lines = body.split('\r\n');
  const swapped = [...lines];
  [swapped[1], swapped[2]] = [swapped[2], swapped[1]];
  const rejected = {
    'version in the error differs from the check': body.replace('>= 24.11.0', '>= 24.10.0'),
    'extra template line `exit 1` before the invocation': body.replace(invoke, `exit 1\r\n${invoke}`),
    'two template lines swapped': swapped.join('\r\n'),
    'a template line removed': body.replace("$ErrorActionPreference = 'Stop'\r\n", ''),
  };
  for (const [label, content] of Object.entries(rejected)) {
    assert.notEqual(content, body, `${label}: fixture must differ from the shipped body`);
    fs.writeFileSync(ps1, content, 'utf8');
    assert.equal(inspectCollidingHmLauncher(ps1, { platform: 'win32' }).verified, false, `${label} must not be verified`);
  }
  const versionPattern = String.raw`^v?([0-9]{1,9}\.[0-9]{1,9}\.[0-9]{1,9})$`;
  const legacy = body
    .replace(new RegExp(RegExp.escape(versionPattern)), String.raw`^v?(\d+)\.`)
    .replace("[version]$Matches[1] -ge [version]'24.11.0'", '[int]$Matches[1] -ge 22')
    .replace('>= 24.11.0', '>= 22')
    .replace('# harness-mgr-shim', '# harness-manager-shim');
  for (const shim of [legacy, body.replaceAll('24.11.0', '22.0.0')]) {
    fs.writeFileSync(ps1, shim, 'utf8');
    assert.equal(inspectCollidingHmLauncher(ps1, { platform: 'win32' }).verified, true);
  }
});

test('runSelfUpdate (npm, R3 P2 #5): a staged backup that cannot be deleted is reported, not counted as cleaned', async (t) => {
  for (const code of ['EBUSY', 'EPERM']) {
    const tmpDir = createTempDir(t);
    const fakeHome = path.join(tmpDir, 'home');
    const prefixDir = path.join(fakeHome, '.local');
    const binDir = path.join(prefixDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const launcherPath = path.join(binDir, 'hm');
    fs.writeFileSync(
      launcherPath,
      ['#!/usr/bin/env sh', '# harness-mgr-shim', 'set -eu', "exec node '/opt/harness-mgr/app/bin/hm.js' \"$@\"", ''].join('\n'),
      'utf8'
    );
    const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
    const fakeNpmBin = path.join(tmpDir, 'fake-npm');
    fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');
    const lockedFs = {
      ...fs,
      unlinkSync: (p) => {
        if (String(p).includes('.hm-eexist-stage-')) throw Object.assign(new Error(`${code}: resource busy or locked`), { code });
        return fs.unlinkSync(p);
      },
    };
    const lines = [];
    let npmCalls = 0;
    const res = await runSelfUpdate((line) => lines.push(line), {
      installDir,
      expectedVersion: '2.9.2',
      platform: 'darwin',
      homeDir: fakeHome,
      npmBin: fakeNpmBin,
      fsOps: lockedFs,
      execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
      confirmCleanup: async () => true,
      runCommand: async (_cmd, _args, { onLine }) => {
        npmCalls++;
        if (npmCalls === 1) {
          onLine('npm error code EEXIST', true);
          onLine(`npm error path ${launcherPath}`, true);
          onLine(`npm error File exists: ${launcherPath}`, true);
          return { ok: false, cancelled: false, code: 1 };
        }
        fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.9.2' }), 'utf8');
        fs.writeFileSync(
          launcherPath,
          NPM_POSIX_SHIM,
          { encoding: 'utf8', mode: 0o755 }
        );
        return { ok: true, cancelled: false, code: 0 };
      },
    });

    assert.equal(res.ok, true, `${code}: the update itself succeeded`);
    assert.equal(res.cleanedCollisions, undefined, `${code}: a retained backup is not a cleaned collision`);
    assert.equal(res.retainedBackups?.length, 1, `${code}: retained backup must be reported`);
    const retained = res.retainedBackups[0];
    assert.equal(retained.originalPath, launcherPath);
    assert.match(retained.backupPath, /\.hm-eexist-stage-/);
    assert.match(retained.error, new RegExp(code));
    assert.equal(fs.existsSync(retained.backupPath), true, `${code}: reported path is what is left on disk`);
    assert.ok(lines.some((l) => String(l).includes(retained.backupPath)), `${code}: the retained path is printed`);
  }
});

test('scripts/install.sh (R3 P2 #6): hm.1 collision compares the directory entry, not the file a final symlink reaches', (t) => {
  const bashBin = findSafeBashBinary();
  if (!bashBin || process.platform === 'win32') {
    t.skip('needs a POSIX bash');
    return;
  }
  const setup = (name) => {
    const tmpDir = createTempDir(t, `hm-367-r3man-${name}-`);
    const fakeHome = path.join(tmpDir, 'home');
    const prefix = path.join(tmpDir, 'npm-prefix');
    const prefixMan = path.join(prefix, 'share', 'man', 'man1');
    const xdg = path.join(tmpDir, 'xdg-data');
    const npmBin = path.join(tmpDir, 'trusted-bin');
    for (const d of [fakeHome, prefixMan, xdg, npmBin, path.join(tmpDir, 'tmp'), path.join(tmpDir, 'cwd')]) fs.mkdirSync(d, { recursive: true });
    fs.writeFileSync(path.join(prefixMan, 'hm.1'), '.TH HM 1\n', 'utf8');
    fs.writeFileSync(path.join(npmBin, 'npm'), `#!/bin/sh\nprintf '%s\\n' '${prefix}'\n`, { mode: 0o755 });
    const run = () =>
      runInstallCheckOnly(bashBin, { cwd: path.join(tmpDir, 'cwd'), fakeHome, tmpRoot: tmpDir, pathPrefix: npmBin, xdgDataHome: xdg });
    return { prefixMan, xdg, run };
  };

  // Different directory entry: only the final hm.1 symlink reaches npm's page. A standalone install replaces the link, not npm's file.
  const a = setup('link');
  fs.mkdirSync(path.join(a.xdg, 'man', 'man1'), { recursive: true });
  fs.symlinkSync(path.join(a.prefixMan, 'hm.1'), path.join(a.xdg, 'man', 'man1', 'hm.1'));
  const linkRes = a.run();
  assert.doesNotMatch(linkRes.stdout, /npm prefix:\s+WARNING/i, `a final symlink is not the same entry\n${linkRes.stdout}\n${linkRes.stderr}`);

  // Same directory entry: the man1 directory itself is npm's directory.
  const b = setup('dir');
  fs.mkdirSync(path.join(b.xdg, 'man'), { recursive: true });
  fs.symlinkSync(b.prefixMan, path.join(b.xdg, 'man', 'man1'));
  const dirRes = b.run();
  assert.match(dirRes.stdout, /npm prefix:\s+WARNING/i, `a shared physical man1 directory is the same entry\n${dirRes.stdout}\n${dirRes.stderr}`);
});

// ═════════════════════════════════════════════════════════════════════════════
// R4 Codex review, second pass (1 P1, 5 P2, 1 P3)
// ═════════════════════════════════════════════════════════════════════════════

test('scripts/install.sh (R4b P1 #1): npm reached through a different capitalization of $PWD or the checkout is never run', (t) => {
  const bashBin = findSafeBashBinary();
  if (!bashBin || process.platform === 'win32') {
    t.skip('needs a POSIX bash');
    return;
  }
  const src = fs.readFileSync(INSTALL_SH, 'utf8');
  const fn = /\ndir_is_inside_cwd_or_git_checkout\(\) \{\n([\s\S]*?)\n\}\n/.exec(src);
  assert.ok(fn, 'dir_is_inside_cwd_or_git_checkout must exist');
  assert.match(fn[1], /is_same_or_ancestor_existing "\$PWD" "\$dir"/, '$PWD ancestry must use the -ef helper');
  assert.match(fn[1], /is_same_or_ancestor_existing "\$probe" "\$dir"/, 'git-checkout ancestry must use the -ef helper');

  const tmpDir = createTempDir(t, 'hm-367-r4case-');
  if (!fs.existsSync(path.join(path.dirname(tmpDir), path.basename(tmpDir).toUpperCase()))) {
    t.diagnostic('case-sensitive filesystem: runtime half skipped');
    return;
  }
  const fakeHome = path.join(tmpDir, 'home');
  const project = path.join(tmpDir, 'repo', 'packages', 'app');
  const marker = path.join(tmpDir, 'untrusted-npm-ran');
  const evil = `#!/bin/sh\n: > '${marker}'\nprintf '%s\\n' '${fakeHome}/.local'\n`;
  for (const d of [fakeHome, path.join(tmpDir, 'repo', '.git'), path.join(project, 'bin'), path.join(tmpDir, 'repo', 'tools'), path.join(tmpDir, 'tmp')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(path.join(project, 'bin', 'npm'), evil, { mode: 0o755 });
  fs.writeFileSync(path.join(tmpDir, 'repo', 'tools', 'npm'), evil, { mode: 0o755 });
  const cases = {
    '$PWD/bin in upper case': path.join(tmpDir, 'REPO', 'PACKAGES', 'APP', 'BIN'),
    'checkout sibling in upper case': path.join(tmpDir, 'REPO', 'TOOLS'),
  };
  for (const [label, prefix] of Object.entries(cases)) {
    const res = runInstallCheckOnly(bashBin, { cwd: project, fakeHome, tmpRoot: tmpDir, pathPrefix: prefix });
    assert.equal(fs.existsSync(marker), false, `${label}: npm must not run\n${res.stdout}\n${res.stderr}`);
    assert.doesNotMatch(res.stdout, /npm prefix:\s+WARNING/i, `${label}: probe must be skipped`);
  }
});

test('isExpectedNpmPrefixDestination / runSelfUpdate (R4b P2 #2): a foreign UNC path is rejected before any filesystem call', async (t) => {
  // Synthetic fs: no call in this test may reach a real UNC path (on Windows that contacts the named host).
  const touched = [];
  const spyFs = {
    ...fs,
    realpathSync: (p) => {
      touched.push(`realpath ${p}`);
      return String(p);
    },
    lstatSync: (p) => {
      touched.push(`lstat ${p}`);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
  const winRoot = 'C:\\Users\\alice\\AppData\\Roaming\\npm\\node_modules';
  for (const unc of ['\\\\evil.example\\share\\hm.cmd', '//evil.example/share/hm.cmd', '\\\\?\\UNC\\evil.example\\share\\hm']) {
    assert.equal(isExpectedNpmPrefixDestination(unc, winRoot, { platform: 'win32', fsOps: spyFs }), false, unc);
  }
  assert.deepEqual(touched, [], 'no realpath/lstat may reach a foreign UNC path');

  // A UNC path inside a UNC prefix is not foreign: it goes through the normal physical comparison.
  assert.equal(
    isExpectedNpmPrefixDestination('\\\\corp\\home\\npm\\hm.cmd', '\\\\corp\\home\\npm\\node_modules', { platform: 'win32', fsOps: spyFs }),
    true
  );
  assert.ok(touched.some((c) => c.startsWith('realpath ')), 'own-prefix UNC path is compared on disk');

  // The guidance for a rejected UNC path holds no command that touches it.
  const unc = '\\\\evil.example\\share\\hm.cmd';
  const rem = buildNpmEexistRemediation({ path: unc }, { exists: false, verified: false, kind: 'unknown', path: unc }, { platform: 'win32', foreignUnc: true });
  assert.equal(rem.canAutoRemove, false);
  assert.equal(rem.remediationCommand, null);
  assert.doesNotMatch(rem.guidance.join('\n'), /Get-Item|Get-Content|Remove-Item|-LiteralPath/, 'no filesystem command for a foreign UNC path');

  // End to end: npm reports the foreign UNC path; the updater must not inspect it or print a command for it.
  const tmpDir = createTempDir(t);
  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(path.join(tmpDir, 'prefix'), '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');
  const uncTouched = [];
  const watchFs = Object.fromEntries(
    Object.entries(fs).map(([name, fn]) => [
      name,
      typeof fn === 'function' && name.endsWith('Sync')
        ? (...args) => {
            if (typeof args[0] === 'string' && /evil\.example/i.test(args[0])) uncTouched.push(`${name} ${args[0]}`);
            return fn(...args);
          }
        : fn,
    ])
  );
  let prompted = false;
  let npmRuns = 0;
  const lines = [];
  const res = await runSelfUpdate((line) => lines.push(String(line)), {
    installDir,
    expectedVersion: '2.9.2',
    platform: 'win32',
    npmBin: fakeNpmBin,
    fsOps: watchFs,
    execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => {
      prompted = true;
      return true;
    },
    runCommand: async (_cmd, _args, { onLine }) => {
      npmRuns++;
      onLine('npm error code EEXIST', true);
      onLine(`npm error path ${unc}`, true);
      onLine(`npm error File exists: ${unc}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(npmRuns, 1, `the mocked npm install must run once (${res.error})`);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EEXIST');
  assert.deepEqual(uncTouched, [], 'the foreign UNC path must never reach the filesystem');
  assert.equal(prompted, false, 'no cleanup prompt for a foreign UNC path');
  assert.equal(res.collision.kind, 'foreign-unc-path');
  assert.equal(res.collision.canAutoRemove, false);
  assert.equal(res.collision.remediationCommand, null);
  assert.doesNotMatch(`${res.collision.guidance.join('\n')}\n${res.hint || ''}\n${lines.join('\n')}`, /Get-Item|Get-Content|Remove-Item/);
});

test('runSelfUpdate (npm, R4b P2 #3): keeps the backup when bin/hm.js physically resolves outside the updated package', async (t) => {
  if (process.platform === 'win32') {
    t.skip('needs POSIX symlinks');
    return;
  }
  for (const variant of ['bin directory is a symlink', 'bin/hm.js is a symlink']) {
    const tmpDir = createTempDir(t);
    const prefixDir = path.join(tmpDir, '.local');
    const binDir = path.join(prefixDir, 'bin');
    fs.mkdirSync(binDir, { recursive: true });
    const launcherPath = path.join(binDir, 'hm');
    fs.writeFileSync(launcherPath, STANDALONE_LAUNCHER, 'utf8');
    const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
    const fakeNpmBin = path.join(tmpDir, 'fake-npm');
    fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');
    const outsideBin = path.join(tmpDir, 'outside', 'bin');
    fs.mkdirSync(outsideBin, { recursive: true });
    fs.writeFileSync(path.join(outsideBin, 'hm.js'), '#!/usr/bin/env node\n', { encoding: 'utf8', mode: 0o755 });

    const res = await runSelfUpdate(() => {}, {
      installDir,
      expectedVersion: '2.9.2',
      platform: 'darwin',
      npmBin: fakeNpmBin,
      execCapture: async () => ({ code: 0, stdout: `${npmRoot}\n`, stderr: '' }),
      confirmCleanup: async () => true,
      runCommand: eexistThenRetry(launcherPath, () => {
        const pkgBin = path.join(installDir, 'bin');
        if (variant.startsWith('bin directory')) {
          fs.rmSync(pkgBin, { recursive: true, force: true });
          fs.symlinkSync(outsideBin, pkgBin);
        } else {
          fs.rmSync(path.join(pkgBin, 'hm.js'), { force: true });
          fs.symlinkSync(path.join(outsideBin, 'hm.js'), path.join(pkgBin, 'hm.js'));
        }
        fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.9.2' }), 'utf8');
        fs.writeFileSync(launcherPath, NPM_POSIX_SHIM, { encoding: 'utf8', mode: 0o755 });
      }),
    });
    assert.equal(res.ok, false, `${variant}: must fail`);
    assert.equal(res.cleanedCollisions, undefined, `${variant}: backup must not be discarded`);
    assert.equal(res.rollbackFailures?.length, 1, `${variant}: staged backup must be preserved (${res.error})`);
    assert.equal(fs.readFileSync(res.rollbackFailures[0].backupPath, 'utf8'), STANDALONE_LAUNCHER);
  }
});

test('inspectCollidingHmLauncher (R4b P2 #4): npm POSIX shim lines must be in template order', (t) => {
  const tmpDir = createTempDir(t);
  const { installDir } = makeFakeGlobalNpmInstall(path.join(tmpDir, 'prefix'), '2.9.2');
  const binDir = path.join(tmpDir, 'prefix', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  assert.ok(fs.existsSync(installDir));
  const shim = path.join(binDir, 'hm');
  const check = (text) => {
    fs.writeFileSync(shim, text, { encoding: 'utf8', mode: 0o755 });
    return inspectCollidingHmLauncher(shim, { platform: 'darwin' });
  };
  const legacy = [
    '#!/bin/sh',
    'basedir=$(dirname "$(echo "$0" | sed -e \'s,\\\\,/,g\')")',
    '',
    'case `uname` in',
    '    *CYGWIN*|*MINGW*|*MSYS*) basedir=`cygpath -w "$basedir"`;;',
    'esac',
    '',
    'if [ -x "$basedir/node" ]; then',
    '  "$basedir/node"  "$basedir/../lib/node_modules/harness-mgr/bin/hm.js" "$@"',
    '  ret=$?',
    'else ',
    '  node  "$basedir/../lib/node_modules/harness-mgr/bin/hm.js" "$@"',
    '  ret=$?',
    'fi',
    'exit $ret',
    '',
  ];
  for (const [label, text] of [['modern template', NPM_POSIX_SHIM], ['legacy ret/exit template', legacy.join('\n')]]) {
    const ok = check(text);
    assert.equal(ok.verified, true, `${label} must verify: ${ok.reason}`);
    assert.equal(ok.kind, 'npm-hm-shim');
  }

  const move = (arr, from, to) => {
    const copy = [...arr];
    const [line] = copy.splice(from, 1);
    copy.splice(to, 0, line);
    return copy;
  };
  const modern = NPM_POSIX_SHIM.split('\n');
  const rejected = {
    '`exit $ret` before the first invocation': move(legacy, legacy.indexOf('exit $ret'), legacy.indexOf('if [ -x "$basedir/node" ]; then')),
    '`exit $ret` as the first line of the if arm': move(legacy, legacy.indexOf('exit $ret'), legacy.indexOf('if [ -x "$basedir/node" ]; then') + 1),
    'invocation before basedir is set': move(modern, 12, 1),
    'arms swapped': move(modern, 14, 12),
    'trailing line after fi': [...modern.slice(0, -1), 'exit $ret', ''],
    'single invocation without the if block': [modern[0], modern[1], modern[14].trim(), ''],
    'legacy arm without ret=$?': legacy.filter((l, idx) => idx !== legacy.indexOf('  ret=$?')),
    'exec on one arm only': modern.map((l, idx) => (idx === 14 ? l.replace('exec ', '') : l)),
  };
  for (const [label, lines] of Object.entries(rejected)) {
    assert.equal(check(lines.join('\n')).verified, false, `${label} must not verify`);
  }
});

function twoCollisionSetup(t) {
  const tmpDir = createTempDir(t);
  const fakeHome = path.join(tmpDir, 'home');
  const prefixDir = path.join(fakeHome, '.local');
  const binDir = path.join(prefixDir, 'bin');
  const man1Dir = path.join(prefixDir, 'share', 'man', 'man1');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(man1Dir, { recursive: true });
  const launcherPath = path.join(binDir, 'hm');
  const manPath = path.join(man1Dir, 'hm.1');
  fs.writeFileSync(launcherPath, STANDALONE_LAUNCHER, { encoding: 'utf8', mode: 0o755 });
  fs.copyFileSync(SHIPPED_MAN_PAGE, manPath);
  const { npmRoot, installDir } = makeFakeGlobalNpmInstall(prefixDir, '2.9.0');
  const fakeNpmBin = path.join(tmpDir, 'fake-npm');
  fs.writeFileSync(fakeNpmBin, '#!/bin/sh\n', 'utf8');
  return { fakeHome, launcherPath, manPath, npmRoot, installDir, fakeNpmBin };
}

test('runSelfUpdate (npm, R4b P2 #5): after rollback restores an earlier collision, guidance names every blocking path and gives no single-file command', async (t) => {
  const s = twoCollisionSetup(t);
  const prompts = [];
  let npmCalls = 0;
  const lines = [];
  const res = await runSelfUpdate((line) => lines.push(String(line)), {
    installDir: s.installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: s.fakeHome,
    npmBin: s.fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${s.npmRoot}\n`, stderr: '' }),
    confirmCleanup: async ({ path: p }) => {
      prompts.push(p);
      return prompts.length === 1; // approve bin/hm, decline hm.1
    },
    runCommand: async (_cmd, _args, { onLine }) => {
      npmCalls++;
      const blocked = npmCalls === 1 ? s.launcherPath : s.manPath;
      onLine('npm error code EEXIST', true);
      onLine(`npm error path ${blocked}`, true);
      onLine(`npm error File exists: ${blocked}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });

  assert.deepEqual(prompts, [s.launcherPath, s.manPath], 'both collisions are offered for cleanup');
  assert.equal(res.ok, false);
  assert.equal(res.code, 'EEXIST');
  assert.deepEqual(res.restoredCollisions, [s.launcherPath]);
  assert.equal(fs.readFileSync(s.launcherPath, 'utf8'), STANDALONE_LAUNCHER, 'the first launcher is back in place');
  assert.deepEqual(res.collision.blockingPaths, [s.launcherPath, s.manPath]);
  assert.equal(res.collision.remediationCommand, null, 'a single-file retry command would fail on the restored launcher');
  const guidance = res.collision.guidance.join('\n');
  for (const p of [s.launcherPath, s.manPath]) {
    assert.ok(guidance.includes(p), `guidance must name ${p}`);
    assert.ok(res.error.includes(p), `error must name ${p}`);
  }
  for (const text of [guidance, res.hint || '', lines.join('\n')]) {
    assert.doesNotMatch(text, /rm -f [^\n]*&& npm install -g/, 'no single-file remove-and-retry command');
  }
});

test('runSelfUpdate (npm, R4b P2 #5): one collision that fails again keeps its single-file command', async (t) => {
  const s = twoCollisionSetup(t);
  const res = await runSelfUpdate(() => {}, {
    installDir: s.installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: s.fakeHome,
    npmBin: s.fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${s.npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => false,
    runCommand: async (_cmd, _args, { onLine }) => {
      onLine('npm error code EEXIST', true);
      onLine(`npm error File exists: ${s.launcherPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(res.code, 'EEXIST');
  assert.equal(res.collision.blockingPaths, undefined);
  assert.match(res.collision.remediationCommand, /^rm -f .*&& npm install -g /);
});

test('runSelfUpdate (npm, R4b P2 #6): a stage directory that survives rollback is returned in retainedBackups', async (t) => {
  for (const code of ['EBUSY', 'EPERM']) {
    const s = twoCollisionSetup(t);
    const lockedFs = {
      ...fs,
      rmdirSync: (p, ...rest) => {
        if (String(p).includes('.hm-eexist-stage-')) throw Object.assign(new Error(`${code}: resource busy or locked`), { code });
        return fs.rmdirSync(p, ...rest);
      },
    };
    const lines = [];
    let npmCalls = 0;
    const res = await runSelfUpdate((line) => lines.push(String(line)), {
      installDir: s.installDir,
      expectedVersion: '2.9.2',
      platform: 'darwin',
      homeDir: s.fakeHome,
      npmBin: s.fakeNpmBin,
      fsOps: lockedFs,
      execCapture: async () => ({ code: 0, stdout: `${s.npmRoot}\n`, stderr: '' }),
      confirmCleanup: async () => true,
      runCommand: async (_cmd, _args, { onLine }) => {
        npmCalls++;
        if (npmCalls === 1) {
          onLine('npm error code EEXIST', true);
          onLine(`npm error File exists: ${s.launcherPath}`, true);
          return { ok: false, cancelled: false, code: 1 };
        }
        onLine('npm error code E503', true);
        return { ok: false, cancelled: false, code: 1, error: 'npm registry unavailable' };
      },
    });
    assert.equal(res.ok, false, code);
    assert.deepEqual(res.restoredCollisions, [s.launcherPath], `${code}: launcher restored`);
    assert.equal(fs.readFileSync(s.launcherPath, 'utf8'), STANDALONE_LAUNCHER);
    assert.equal(res.rollbackFailures, undefined, `${code}: the restore itself succeeded`);
    assert.equal(res.retainedBackups?.length, 1, `${code}: retained stage directory must be reported`);
    const retained = res.retainedBackups[0];
    assert.equal(retained.originalPath, s.launcherPath);
    assert.match(retained.backupPath, /\.hm-eexist-stage-/);
    assert.match(retained.error, new RegExp(code));
    assert.equal(fs.statSync(retained.backupPath).isDirectory(), true, `${code}: reported path is what is left on disk`);
    assert.ok(lines.some((l) => l.includes(retained.backupPath)), `${code}: the retained path is printed`);
  }
});

test('scripts/install.sh (R4b P3 #7): the executable-bit test checks the owner bit, so a umask 077 checkout passes', () => {
  const self = fs.readFileSync(__filename, 'utf8');
  assert.doesNotMatch(self, /statSync\(INSTALL_SH\)\.mode & 0o777, 0o7[5]5/);
  assert.match(self, /statSync\(INSTALL_SH\)\.mode & 0o100\) !== 0/);
});

// ═════════════════════════════════════════════════════════════════════════════
// Pre-commit Codex review of the R4b changes (2 P1, 7 P2 in src)
// ═════════════════════════════════════════════════════════════════════════════

test('inspectCollidingHmLauncher (R5 P1 #1, R6 P1 #1, #2): nothing on Windows follows a link, junction or embedded path to a foreign UNC share', () => {
  const links = {
    'C:\\npm\\hm.cmd': '\\\\evil.example\\share\\hm.cmd',
    'C:\\npm\\hm': 'hop\\hm',
    'C:\\npm\\hop\\hm': '\\\\evil.example\\share\\bin\\hm.js',
    // The link target looks local; its parent directory `C:\data\pkg` is a junction to the foreign share.
    'C:\\npm\\harness-mgr': 'C:\\data\\pkg\\bin\\hm.js',
    'C:\\data\\pkg': '\\\\evil.example\\share\\pkg',
  };
  const makeFs = (followed, files = {}) => ({
    ...fs,
    lstatSync: (p) => {
      if (/evil\.example/i.test(p)) followed.push(`lstat ${p}`);
      const isLink = p in links;
      const isFile = p in files;
      return { isSymbolicLink: () => isLink, isDirectory: () => !isLink && !isFile, isFile: () => isFile, size: isFile ? files[p].length : 0, mode: 0o100644 };
    },
    readlinkSync: (p) => links[p],
    realpathSync: (p) => {
      followed.push(`realpath ${p}`);
      return p;
    },
    statSync: (p) => {
      followed.push(`stat ${p}`);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  });
  for (const start of ['C:\\npm\\hm.cmd', 'C:\\npm\\hm', 'C:\\npm\\harness-mgr']) {
    const followed = [];
    const res = inspectCollidingHmLauncher(start, { platform: 'win32', fsOps: makeFs(followed) });
    assert.equal(res.verified, false, start);
    assert.equal(res.kind, 'unverified-symlink', start);
    assert.match(res.reason, /UNC/, start);
    assert.deepEqual(followed, [], `${start}: nothing may follow the chain to the foreign share`);
  }
});

test('inspectCollidingHmLauncher (R6 P1 #1, P2 #3): hm.cmd with a package entry on a foreign share, or a program that only ends in "node", is not verified', (t) => {
  const tmpDir = createTempDir(t);
  const cmd = path.join(tmpDir, 'hm.cmd');
  const touched = [];
  const watchFs = Object.fromEntries(
    Object.entries(fs).map(([name, fn]) => [
      name,
      typeof fn === 'function' && name.endsWith('Sync')
        ? (...args) => {
            if (typeof args[0] === 'string' && /evil\.example/i.test(args[0])) touched.push(`${name} ${args[0]}`);
            return fn(...args);
          }
        : fn,
    ])
  );
  fs.writeFileSync(cmd, ['@echo off', 'setlocal', 'node "\\\\evil.example\\share\\harness-mgr\\bin\\hm.js" %*', ''].join('\r\n'), 'utf8');
  assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32', fsOps: watchFs }).verified, false);
  assert.deepEqual(touched, [], 'the embedded foreign UNC entry must never reach the filesystem');

  // Direct-entry form: the quoted program must be node itself.
  const { installDir } = makeFakeGlobalNpmInstall(path.join(tmpDir, 'prefix'), '2.9.2');
  fs.writeFileSync(path.join(installDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.9.2', bin: { hm: 'bin/hm.js' } }), 'utf8');
  const entry = path.join(installDir, 'bin', 'hm.js');
  const write = (exe) => fs.writeFileSync(cmd, ['@echo off', 'setlocal', `${exe} "${entry}" %*`, ''].join('\r\n'), 'utf8');
  write('"C:\\Program Files\\nodejs\\node.exe"');
  assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, true, 'a real Node invocation of a verified entry still verifies');
  for (const exe of ['"C:\\Tools\\notnode.exe"', '"notnode"']) {
    write(exe);
    assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, false, `${exe} must not verify`);
  }
});

test('createStreamLineParser (R6 P2 #6): a line whose CRLF spans two chunks still arrives as a final line', async () => {
  const { createStreamLineParser } = await import('../../src/updater.js');
  const finals = [];
  const handle = createStreamLineParser((line, _isErr, meta) => {
    if (meta.final !== false) finals.push(line);
  });
  handle('npm error code EEXIST\r', true);
  handle('\nnpm error File exists: C:\\npm\\hm.cmd\r', true);
  handle('\n', true);
  assert.deepEqual(finals, ['npm error code EEXIST', 'npm error File exists: C:\\npm\\hm.cmd']);
});

test('runSelfUpdate (npm, R6 P2 #5, #7): hm.cmd recreated as a symlink is not a launcher, and a staging copy left after a refused cleanup is reported', async (t) => {
  if (process.platform === 'win32') {
    t.skip('uses POSIX symlinks and hard links');
    return;
  }
  // #5: a `.cmd` destination that is a symlink to bin/hm.js cannot run in Command Prompt.
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'self-update', 'npm-staging.js'), 'utf8');
  assert.match(src, /destNeedsScriptShim && inspection\.kind !== 'npm-hm-shim'/);

  // #7: the file changes between inspection and staging; the restore works but the staging copy cannot be unlinked.
  const s = twoCollisionSetup(t);
  let swapped = false;
  const lockedFs = {
    ...fs,
    renameSync: (from, to) => {
      if (!swapped && from === s.launcherPath) {
        swapped = true;
        fs.writeFileSync(s.launcherPath, '#!/bin/sh\necho custom\n', 'utf8');
      }
      return fs.renameSync(from, to);
    },
    unlinkSync: (p) => {
      if (String(p).includes('.hm-eexist-stage-')) throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' });
      return fs.unlinkSync(p);
    },
  };
  const res = await runSelfUpdate(() => {}, {
    installDir: s.installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: s.fakeHome,
    npmBin: s.fakeNpmBin,
    fsOps: lockedFs,
    execCapture: async () => ({ code: 0, stdout: `${s.npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      onLine('npm error code EEXIST', true);
      onLine(`npm error File exists: ${s.launcherPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(fs.readFileSync(s.launcherPath, 'utf8'), '#!/bin/sh\necho custom\n', 'the unverified file is back in place');
  assert.equal(res.retainedBackups?.length, 1, 'the staging copy left on disk must be reported');
  assert.match(res.retainedBackups[0].backupPath, /\.hm-eexist-stage-/);
  assert.equal(fs.existsSync(res.retainedBackups[0].backupPath), true);
});

test('inspectCollidingHmLauncher (R5 P2 #3, #4): npm hm.ps1 must be in template order and a POSIX shim is not a Windows launcher', (t) => {
  const tmpDir = createTempDir(t);
  const pkgBin = path.join(tmpDir, 'node_modules', 'harness-mgr', 'bin');
  fs.mkdirSync(pkgBin, { recursive: true });
  fs.writeFileSync(path.join(tmpDir, 'node_modules', 'harness-mgr', 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.9.2' }), 'utf8');
  fs.writeFileSync(path.join(pkgBin, 'hm.js'), '#!/usr/bin/env node\n', 'utf8');
  const target = '"$basedir/node_modules/harness-mgr/bin/hm.js"';
  const head = [
    '#!/usr/bin/env pwsh',
    '$basedir=Split-Path $MyInvocation.MyCommand.Definition -Parent',
    '',
    '$exe=""',
    'if ($PSVersionTable.PSVersion -lt "6.0" -or $IsWindows) {',
    '  # Fix case when both the Windows and Linux builds of Node',
    '  # are installed in the same directory',
    '  $exe=".exe"',
    '}',
    '$ret=0',
  ];
  const older = [
    ...head,
    'if (Test-Path "$basedir/node$exe") {',
    `  & "$basedir/node$exe"  ${target} $args`,
    '  $ret=$LASTEXITCODE',
    '} else {',
    `  & "node$exe"  ${target} $args`,
    '  $ret=$LASTEXITCODE',
    '}',
    'exit $ret',
    '',
  ];
  const ps1 = path.join(tmpDir, 'hm.ps1');
  const check = (lines) => {
    fs.writeFileSync(ps1, lines.join('\n'), 'utf8');
    return inspectCollidingHmLauncher(ps1, { platform: 'win32' });
  };
  assert.equal(check(older).verified, true, 'older template without pipeline support verifies');
  const exitFirst = [...head, 'exit $ret', ...older.slice(head.length, -2), ''];
  assert.equal(exitFirst.filter((l) => l.includes('hm.js')).length, 2, 'fixture keeps both invocations');
  assert.equal(check(exitFirst).verified, false, '`exit $ret` before the invocations must not verify');
  const armsSwapped = [...older];
  [armsSwapped[head.length + 1], armsSwapped[head.length + 4]] = [armsSwapped[head.length + 4], armsSwapped[head.length + 1]];
  assert.equal(check(armsSwapped).verified, false, 'swapped arms must not verify');
  assert.equal(check(older.filter((l) => l !== 'exit $ret')).verified, false, 'missing final exit must not verify');

  // A POSIX npm shim under a Windows script name cannot run there.
  const posixAsWin = NPM_POSIX_SHIM.replaceAll('../lib/node_modules', 'node_modules');
  for (const name of ['hm.cmd', 'hm.ps1']) {
    const f = path.join(tmpDir, name);
    fs.writeFileSync(f, posixAsWin, 'utf8');
    assert.equal(inspectCollidingHmLauncher(f, { platform: 'win32' }).verified, false, `${name} with POSIX shell content must not verify`);
  }
  const extensionless = path.join(tmpDir, 'hm');
  fs.writeFileSync(extensionless, posixAsWin, 'utf8');
  assert.equal(inspectCollidingHmLauncher(extensionless, { platform: 'win32' }).verified, true, 'extensionless Git Bash launcher still verifies');
});

test('inspectCollidingHmLauncher (R5 P2 #5): a standalone hm.cmd that starts a program other than Node is not verified', (t) => {
  const tmpDir = createTempDir(t);
  const cmd = path.join(tmpDir, 'hm.cmd');
  const write = (exe) => fs.writeFileSync(cmd, ['@echo off', ':: harness-mgr-shim', 'setlocal', `${exe} "%~dp0hm-shim.mjs" %*`, ''].join('\r\n'), 'utf8');
  for (const exe of ['"C:\\Program Files\\nodejs\\node.exe"', '"node.exe"', 'node']) {
    write(exe);
    assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, true, `${exe} is the installer's Node invocation`);
  }
  for (const exe of ['"C:\\Tools\\wrapper.exe"', '"C:\\Tools\\notnode.exe"', '"C:\\Tools\\node.exe.bat"']) {
    write(exe);
    assert.equal(inspectCollidingHmLauncher(cmd, { platform: 'win32' }).verified, false, `${exe} must not verify`);
  }
});

test('isExpectedNpmPrefixDestination (R5 P2 #6): Windows prefixes that differ only by case need one filesystem identity', () => {
  const root = 'C:\\Tools\\node_modules';
  const mk = (inoFor) => ({
    ...fs,
    realpathSync: (p) => String(p),
    statSync: (p) => ({ dev: 1n, ino: inoFor(String(p)) }),
  });
  const cand = 'C:\\tools\\hm.cmd';
  assert.equal(isExpectedNpmPrefixDestination(cand, root, { platform: 'win32', fsOps: mk(() => 7n) }), true, 'one directory spelled two ways');
  assert.equal(
    isExpectedNpmPrefixDestination(cand, root, { platform: 'win32', fsOps: mk((p) => (p === 'C:\\tools' ? 8n : 7n)) }),
    false,
    'case-sensitive siblings `Tools` and `tools` are different prefixes'
  );
  assert.equal(isExpectedNpmPrefixDestination('C:\\Tools\\hm.cmd', root, { platform: 'win32', fsOps: mk((p) => BigInt(p.length)) }), true, 'exact spelling needs no identity lookup');
});

test('parseNpmEexistCollision (R5 P2 #7): two-path rename/link errors yield the destination, not the source', () => {
  for (const op of ['rename', 'link', 'symlink']) {
    const res = parseNpmEexistCollision([
      'npm error code EEXIST',
      `npm error EEXIST: file already exists, ${op} '/Users/a/.local/lib/node_modules/harness-mgr/bin/hm.js' -> '/Users/a/.local/bin/hm'`,
    ]);
    assert.equal(res?.path, '/Users/a/.local/bin/hm', op);
  }
  assert.equal(
    parseNpmEexistCollision(["npm error EEXIST: file already exists, open '/Users/a/.local/bin/hm'"])?.path,
    '/Users/a/.local/bin/hm'
  );
});

test('runSelfUpdate (npm, R5 P2 #8): keeps the backup when this process cannot execute the recreated launcher', async (t) => {
  if (process.platform === 'win32' || (typeof process.getuid === 'function' && process.getuid() === 0)) {
    t.skip('needs POSIX mode bits and a non-root user');
    return;
  }
  const s = twoCollisionSetup(t);
  const res = await runSelfUpdate(() => {}, {
    installDir: s.installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    npmBin: s.fakeNpmBin,
    execCapture: async () => ({ code: 0, stdout: `${s.npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: eexistThenRetry(s.launcherPath, () => {
      fs.writeFileSync(s.launcherPath, NPM_POSIX_SHIM, 'utf8');
      fs.chmodSync(s.launcherPath, 0o641); // only "other" may execute: the owner cannot
    }),
  });
  assert.equal(res.ok, false);
  assert.match(res.error || '', /not executable/);
  assert.equal(res.cleanedCollisions, undefined);
  assert.equal(res.rollbackFailures?.length, 1, 'staged backup must be preserved');
});

// ═════════════════════════════════════════════════════════════════════════════
// Pre-commit Codex review, round 4 (2 P1, 5 P2)
// ═════════════════════════════════════════════════════════════════════════════

test('isExpectedNpmPrefixDestination / inspectCollidingHmLauncher (R7 P1 #1, #2): a parent junction to a foreign share blocks every lookup below it', () => {
  // `C:\npm` is the real prefix. `C:\alias` is a junction to a foreign share, reached by a drive-letter path.
  const links = { 'C:\\alias': '\\\\evil.example\\share\\npm', 'C:\\npm\\node_modules\\harness-mgr': '\\\\evil.example\\share\\pkg' };
  const reached = [];
  const fakeFs = {
    ...fs,
    lstatSync: (p) => {
      if (/evil\.example|C:\\alias\\/i.test(p)) reached.push(`lstat ${p}`);
      const isLink = p in links;
      return { isSymbolicLink: () => isLink, isDirectory: () => !isLink, isFile: () => false };
    },
    readlinkSync: (p) => links[p],
    realpathSync: (p) => {
      if (/evil\.example|C:\\alias/i.test(p)) reached.push(`realpath ${p}`);
      return String(p);
    },
    statSync: (p) => {
      if (/evil\.example|C:\\alias|harness-mgr/i.test(p)) reached.push(`stat ${p}`);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
    openSync: (p) => {
      reached.push(`open ${p}`);
      throw Object.assign(new Error('ENOENT'), { code: 'ENOENT' });
    },
  };
  assert.equal(isExpectedNpmPrefixDestination('C:\\alias\\hm.cmd', 'C:\\npm\\node_modules', { platform: 'win32', fsOps: fakeFs }), false);
  const res = inspectCollidingHmLauncher('C:\\alias\\hm.cmd', { platform: 'win32', fsOps: fakeFs });
  assert.equal(res.verified, false);
  assert.equal(res.kind, 'unreadable');
  assert.deepEqual(reached, [], 'no lookup may pass through the junction to the foreign share');
});

test('isExpectedNpmPrefixDestination (R7 P2 #5): another spelling of the same directory on a case-insensitive volume is the same destination', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX prefix layout');
    return;
  }
  const tmpDir = createTempDir(t);
  const binDir = path.join(tmpDir, 'prefix', 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  fs.mkdirSync(path.join(tmpDir, 'prefix', 'lib', 'node_modules'), { recursive: true });
  const root = path.join(tmpDir, 'prefix', 'lib', 'node_modules');
  assert.equal(isExpectedNpmPrefixDestination(path.join(binDir, 'hm'), root), true);
  const upper = path.join(tmpDir, 'PREFIX', 'BIN');
  if (!fs.existsSync(upper)) {
    t.diagnostic('case-sensitive filesystem: alternate-spelling half skipped');
    return;
  }
  assert.equal(isExpectedNpmPrefixDestination(path.join(upper, 'hm'), root), true, 'same inode, other spelling');
  fs.mkdirSync(path.join(tmpDir, 'other', 'bin'), { recursive: true });
  assert.equal(isExpectedNpmPrefixDestination(path.join(tmpDir, 'other', 'bin', 'hm'), root), false);
});

test('buildNpmEexistRemediation / parseNpmEexistCollision (R7 P2 #3, #6): command uses the inspected physical path; npm records beat a bare "File exists:" line', () => {
  const alias = '/Users/a/.nvm/current/bin/hm';
  const physical = '/Users/a/.nvm/versions/node/v22.0.0/bin/hm';
  const rem = buildNpmEexistRemediation(
    { path: alias },
    { exists: true, verified: true, kind: 'standalone-posix-wrapper', path: physical },
    { platform: 'darwin', homeDir: '/Users/a', physicalPath: physical }
  );
  assert.ok(rem.remediationCommand.includes('versions/node/v22.0.0/bin/hm'), rem.remediationCommand);
  assert.ok(!rem.remediationCommand.includes('.nvm/current'), 'the alias is not what gets removed');
  assert.equal(rem.path, alias, 'the reported path stays in the diagnostics');

  const parsed = parseNpmEexistCollision([
    'File exists: /tmp/from-a-lifecycle-script',
    'npm error code EEXIST',
    'npm error path /Users/a/.local/lib/node_modules/harness-mgr/bin/hm.js',
    'npm error dest /Users/a/.local/bin/hm',
  ]);
  assert.equal(parsed.path, '/Users/a/.local/bin/hm');
  assert.equal(parseNpmEexistCollision(['npm error code EEXIST', 'File exists: /Users/a/.local/bin/hm']).path, '/Users/a/.local/bin/hm');
});

test('runSelfUpdate (npm, R7 P2 #4): a refused staging whose restore fails reports the only copy in rollbackFailures', async (t) => {
  if (process.platform === 'win32') {
    t.skip('uses POSIX hard links');
    return;
  }
  const s = twoCollisionSetup(t);
  let swapped = false;
  const failingFs = {
    ...fs,
    renameSync: (from, to) => {
      if (!swapped && from === s.launcherPath) {
        swapped = true;
        fs.writeFileSync(s.launcherPath, '#!/bin/sh\necho custom\n', 'utf8');
      }
      return fs.renameSync(from, to);
    },
    linkSync: () => {
      throw Object.assign(new Error('EPERM: operation not permitted'), { code: 'EPERM' });
    },
    openSync: (p, ...rest) => {
      if (swapped && p === s.launcherPath) throw Object.assign(new Error('EACCES: permission denied'), { code: 'EACCES' });
      return fs.openSync(p, ...rest);
    },
  };
  const res = await runSelfUpdate(() => {}, {
    installDir: s.installDir,
    expectedVersion: '2.9.2',
    platform: 'darwin',
    homeDir: s.fakeHome,
    npmBin: s.fakeNpmBin,
    fsOps: failingFs,
    execCapture: async () => ({ code: 0, stdout: `${s.npmRoot}\n`, stderr: '' }),
    confirmCleanup: async () => true,
    runCommand: async (_cmd, _args, { onLine }) => {
      onLine('npm error code EEXIST', true);
      onLine(`npm error File exists: ${s.launcherPath}`, true);
      return { ok: false, cancelled: false, code: 1 };
    },
  });
  assert.equal(res.ok, false);
  assert.equal(res.rollbackFailures?.length, 1, `the unrestored copy must be in the structured result (${res.error})`);
  const failure = res.rollbackFailures[0];
  assert.equal(failure.originalPath, s.launcherPath);
  assert.equal(fs.readFileSync(failure.backupPath, 'utf8'), '#!/bin/sh\necho custom\n');
  assert.ok(res.error.includes(failure.backupPath), 'the error names the backup path');
});

test('scripts/install.sh (R7 P2 #7): the npm prefix probe disables the Node compile cache', () => {
  const src = fs.readFileSync(INSTALL_SH, 'utf8');
  const probes = src.match(/NPM_CONFIG_LOGS_MAX=0 \\\n\s+NODE_DISABLE_COMPILE_CACHE=1 \\\n\s+"\$npm_path" prefix -g/g) || [];
  assert.equal(probes.length, (src.match(/"\$npm_path" prefix -g/g) || []).length, 'every probe invocation sets NODE_DISABLE_COMPILE_CACHE=1');
  assert.ok(probes.length >= 1);
});
