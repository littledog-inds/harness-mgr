import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildInstallerUrl,
  parseChecksumsForWinZips,
  renderWingetManifests,
  DEFAULT_REPO_SLUG,
  MANIFEST_VERSION,
  PACKAGE_IDENTIFIER,
  SHA256_PLACEHOLDER,
  WINGET_MANIFEST_FILENAMES,
  parseCliArgs as parseWingetCliArgs,
  updateWingetManifests,
} from '../../scripts/update-winget-manifests.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import crypto from 'node:crypto';
import {
  PE_MACHINE_BY_ARCH,
  SUPPORTED_WIN_ARCHES,
  assertValidLauncherPe,
  buildHmPs1Launcher,
  buildWindowsPortableZips,
  collectPortableRepoFiles,
  crc32,
  createDeterministicZip,
  getWinZipFilename,
  parseCliArgs as parseZipCliArgs,
  readPeMachine,
  readZipEntries,
} from '../../scripts/build-windows-zip.mjs';
import { buildWindowsLaunchers, resolveRoslynCompiler } from '../../scripts/build-windows-launcher.mjs';
import { checkVersionSync, extractTopLevelYamlScalar } from '../../scripts/check-release.mjs';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import {
  buildUtilityUninstallAction,
  buildUtilityUpdateAction,
  classifyUtilitySource,
  createWingetUtilityOwnerResolver,
  probeWingetUtilityPackageAsync,
  resolveStandaloneUtilityInstallAction,
  scanInstalledUtilities,
  scanInstalledUtilitiesAsync,
  buildUtilityUpdateWithheldReason,
  resolveStandaloneInstallerCommand,
} from '../../src/utilities.js';
import {
  deriveWingetUpgradeAction,
  extractValidatedWingetId,
  isDirectWingetUtilityPath,
  isWindowsMsiUtilityPath,
  parseWingetListHasPackageId,
  refineWingetUtilityOwnershipAsync,
  parseWingetListTableHasPackageId,
} from '../../src/winget-owner.js';
import { IS_WIN } from '../../src/platform.js';

describe('winget-assets-796', () => {
const renderScript = fileURLToPath(new URL('../../scripts/update-winget-manifests.mjs', import.meta.url));
const buildScript = fileURLToPath(new URL('../../scripts/build-windows-zip.mjs', import.meta.url));

test('WinGet uses the published filename for the release line, including prereleases', () => {
  for (const [version, channel] of [
    ['2.9.1', 'win'], ['2.14.10', 'win'], ['2.15.0-rc.1', 'winget'],
    ['2.15.0', 'winget'], ['2.100.0', 'winget'], ['3.0.0', 'winget'],
  ]) {
    for (const arch of ['x64', 'arm64']) {
      assert.equal(buildInstallerUrl(version, arch),
        `https://github.com/littledog-inds/harness-mgr/releases/download/v${version}/harness-mgr-v${version}-${channel}-${arch}.zip`);
    }
  }
});

test('distribution verification renders only the WinGet URL and matching hash for each architecture', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm winget-'));
  t.after(() => rmTemp(dir));
  const sums = path.join(dir, 'SHA256SUMS.txt');
  const name = 'harness-mgr-v2.15.0';
  const portable = ['x64', 'arm64'].map((arch) => `${'c'.repeat(64)}  ${name}-win-${arch}.zip`);
  const x64 = `${'a'.repeat(64)} *dist\\${name}-winget-x64.zip`;
  const arm64 = `${'b'.repeat(64)}  dist/${name}-winget-arm64.zip`;
  for (const [only, missing] of [[x64, 'arm64'], [arm64, 'x64']]) {
    assert.throws(() => parseChecksumsForWinZips([...portable, only].join('\r\n'), '2.15.0'),
      { message: `Missing SHA-256 entry for "${name}-winget-${missing}.zip" in checksums file.` });
  }
  fs.writeFileSync(sums, [...portable, x64, arm64].join('\r\n'));
  const res = spawnSync(process.execPath, [renderScript, '--version', '2.15.0', '--checksums', sums, '--out-dir', dir],
    { encoding: 'utf8', shell: false });
  assert.equal(res.status, 0, res.stderr);
  const yaml = fs.readFileSync(path.join(dir, 'LittleDogInds.HarnessManager.installer.yaml'), 'utf8');
  for (const [arch, hash] of [['x64', 'A'], ['arm64', 'B']]) {
    assert.ok(yaml.includes(`/${name}-winget-${arch}.zip\n    InstallerSha256: ${hash.repeat(64)}\n`));
  }
  assert.throws(() => renderWingetManifests({
    version: '2.15.0', releaseDate: '2026-01-01', sha256X64: 'a'.repeat(64), sha256Arm64: 'b'.repeat(64),
    x64Url: buildInstallerUrl('2.15.0', 'x64').replace('-winget-', '-win-'),
  }), /does not match expected/);
});

test('a WinGet build without the native executable fails before writing archives', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-winget-launcher-'));
  t.after(() => rmTemp(dir));
  const res = spawnSync(process.execPath, [buildScript, '--include-winget', '--arch', 'arm64', '--out-dir', dir],
    { encoding: 'utf8', shell: false });
  assert.equal(res.status, 1);
  assert.match(res.stderr, /requires a native arm64 launcher/);
  assert.deepEqual(fs.readdirSync(dir), []);
});
});

describe('winget-packaging-253', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

const SAMPLE_SHA_X64 = 'a'.repeat(64);
const SAMPLE_SHA_ARM64 = 'b'.repeat(64);

function makeTempDir(prefix = 'hm-winget-253-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function safeRmDir(dir) {
  try {
    rmTemp(dir);
  } catch {
    // Ignore transient Windows AV locks on freshly compiled temporary .exe files
  }
}

function makeMinimalPe(machine) {
  const buf = Buffer.alloc(0x80, 0);
  buf[0] = 0x4d; // 'M'
  buf[1] = 0x5a; // 'Z'
  buf.writeUInt32LE(0x40, 0x3c); // e_lfanew -> 0x40
  buf[0x40] = 0x50; // 'P'
  buf[0x41] = 0x45; // 'E'
  buf[0x42] = 0x00;
  buf[0x43] = 0x00;
  buf.writeUInt16LE(machine, 0x44);
  return buf;
}

function isPidAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

async function waitForCondition(predicate, timeoutMs = 8000, intervalMs = 50) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await new Promise((resolve) => setTimeout(resolve, intervalMs));
  }
  return predicate();
}

function extractYamlRunBlocks(yamlSection) {
  const lines = String(yamlSection || '').replace(/\r\n/g, '\n').replace(/\r/g, '\n').split('\n');
  const blocks = [];

  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)run:\s*(.*)$/.exec(lines[i]);
    if (!m) continue;
    const keyIndent = m[1].length;
    const rest = m[2].trim();

    if (/^[|>][+-]?$/.test(rest)) {
      const bodyLines = [];
      let blockIndent = null;
      for (let j = i + 1; j < lines.length; j++) {
        const line = lines[j];
        if (!line.trim()) {
          bodyLines.push('');
          continue;
        }
        const indent = line.length - line.trimStart().length;
        if (blockIndent === null) {
          if (indent <= keyIndent) break;
          blockIndent = indent;
        } else if (indent < blockIndent) {
          break;
        }
        bodyLines.push(line.slice(blockIndent));
        i = j;
      }
      blocks.push(bodyLines.join('\n'));
    } else if (rest) {
      blocks.push(rest);
    }
  }

  return blocks;
}

test('#253: createDeterministicZip produces readable, CRC-verified, order-independent deterministic ZIP archives', () => {
  const entriesA = [
    { name: 'b/second.txt', data: Buffer.from('hello world '.repeat(50), 'utf8') },
    { name: 'a/first.txt', data: Buffer.from('tiny', 'utf8') },
    { name: 'empty.txt', data: Buffer.alloc(0) },
  ];
  const entriesB = [entriesA[2], entriesA[0], entriesA[1]];

  const zipA = createDeterministicZip(entriesA);
  const zipB = createDeterministicZip(entriesB);
  assert.deepEqual(zipA, zipB, 'ZIP bytes must be deterministic regardless of input ordering');

  const shaA = crypto.createHash('sha256').update(zipA).digest('hex');
  const shaB = crypto.createHash('sha256').update(zipB).digest('hex');
  assert.equal(shaA, shaB);

  const parsed = readZipEntries(zipA);
  assert.deepEqual([...parsed.keys()], ['a/first.txt', 'b/second.txt', 'empty.txt']);
  assert.equal(parsed.get('a/first.txt').toString('utf8'), 'tiny');
  assert.equal(parsed.get('b/second.txt').toString('utf8'), 'hello world '.repeat(50));
  assert.equal(parsed.get('empty.txt').length, 0);

  // Known IEEE 802.3 CRC-32 test vector: "123456789" -> 0xcbf43926
  assert.equal(crc32(Buffer.from('123456789', 'ascii')), 0xcbf43926);

  // Rejects path traversal, backslashes, leading slashes, and duplicate entries
  for (const badName of ['', '../evil.txt', 'a/../b.txt', '/abs.txt', 'dir\\file.txt', 'dir/', 'a//b']) {
    assert.throws(
      () => createDeterministicZip([{ name: badName, data: Buffer.from('x') }]),
      /Unsafe ZIP entry|non-empty string/i,
      `Expected bad entry name ${JSON.stringify(badName)} to throw`
    );
  }
  assert.throws(
    () =>
      createDeterministicZip([
        { name: 'dup.txt', data: Buffer.from('1') },
        { name: 'dup.txt', data: Buffer.from('2') },
      ]),
    /Duplicate ZIP entry/i
  );
});

test('#1256: portable zip rejects links at either level of skills/hm', (t) => {
  for (const dir of ['skills', 'skills/hm']) {
    const root = makeTempDir();
    t.after(() => safeRmDir(root));
    const target = path.join(root, 'other');
    const link = path.join(root, dir);
    fs.mkdirSync(target);
    fs.mkdirSync(path.dirname(link), { recursive: true });
    fs.symlinkSync(target, link, process.platform === 'win32' ? 'junction' : 'dir');
    assert.throws(() => collectPortableRepoFiles(root), /Portable zip refuses symlinked directory/);
  }
});

test('#253: buildWindowsPortableZips enforces version match, PE arch validation, CWD-safe hm.ps1 (no hm.cmd), and deterministic archives', () => {
  const tmpDir1 = makeTempDir('hm-zip-run1-');
  const tmpDir2 = makeTempDir('hm-zip-run2-');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

    // Reject --version mismatch against package.json before writing any files
    const mismatchDir = path.join(tmpDir1, 'mismatch-out');
    assert.throws(
      () => buildWindowsPortableZips({ repoRoot: REPO_ROOT, outDir: mismatchDir, version: '9.9.9' }),
      /Version mismatch/i
    );
    assert.equal(fs.existsSync(mismatchDir), false, 'Mismatch must fail before writing output');

    // PE header validation helpers
    const x64Pe = makeMinimalPe(PE_MACHINE_BY_ARCH.x64);
    const arm64Pe = makeMinimalPe(PE_MACHINE_BY_ARCH.arm64);
    assert.equal(readPeMachine(x64Pe), PE_MACHINE_BY_ARCH.x64);
    assert.equal(readPeMachine(arm64Pe), PE_MACHINE_BY_ARCH.arm64);
    assert.equal(readPeMachine(Buffer.from('not-a-pe')), null);
    assert.doesNotThrow(() => assertValidLauncherPe(x64Pe, 'x64'));
    assert.doesNotThrow(() => assertValidLauncherPe(arm64Pe, 'arm64'));
    assert.throws(() => assertValidLauncherPe(x64Pe, 'arm64'), /does not match target arch/i);
    assert.throws(() => assertValidLauncherPe(arm64Pe, 'x64'), /does not match target arch/i);
    assert.throws(() => assertValidLauncherPe(Buffer.from('MZ-invalid'), 'x64'), /not a valid Windows PE/i);

    const x64ExePath = path.join(tmpDir1, 'stub-x64.exe');
    const arm64ExePath = path.join(tmpDir1, 'stub-arm64.exe');
    const badPePath = path.join(tmpDir1, 'not-pe.exe');
    fs.writeFileSync(x64ExePath, x64Pe);
    fs.writeFileSync(arm64ExePath, arm64Pe);
    fs.writeFileSync(badPePath, Buffer.from('plain text'));

    // Reject --launcher-exe with --arch all, mismatched PE arch, or non-PE binary
    assert.throws(
      () =>
        buildWindowsPortableZips({
          repoRoot: REPO_ROOT,
          outDir: tmpDir1,
          arch: 'all',
          launcherExePath: x64ExePath,
        }),
      /--launcher-exe cannot be used with --arch all/i
    );
    assert.throws(
      () =>
        buildWindowsPortableZips({
          repoRoot: REPO_ROOT,
          outDir: tmpDir1,
          arch: 'all',
          launcherExeX64Path: arm64ExePath,
          launcherExeArm64Path: arm64ExePath,
        }),
      /does not match target arch/i
    );
    assert.throws(
      () =>
        buildWindowsPortableZips({
          repoRoot: REPO_ROOT,
          outDir: tmpDir1,
          arch: 'x64',
          launcherExePath: badPePath,
        }),
      /not a valid Windows PE/i
    );

    const checksumsOut = path.join(tmpDir1, 'SHA256SUMS.txt');
    const run1 = buildWindowsPortableZips({
      repoRoot: REPO_ROOT,
      outDir: tmpDir1,
      arch: 'all',
      launcherExeX64Path: x64ExePath,
      launcherExeArm64Path: arm64ExePath,
      includeWinget: true,
      writeChecksumsPath: checksumsOut,
    });
    const run2 = buildWindowsPortableZips({
      repoRoot: REPO_ROOT,
      outDir: tmpDir2,
      arch: 'all',
      launcherExeX64Path: x64ExePath,
      launcherExeArm64Path: arm64ExePath,
    });

    assert.equal(run1.version, pkg.version);
    assert.equal(run1.artifacts.length, 2 * SUPPORTED_WIN_ARCHES.length);
    const sums = fs.readFileSync(checksumsOut, 'utf8').trimEnd().split('\n');
    for (const arch of SUPPORTED_WIN_ARCHES) {
      const portable = run1.artifacts.find((a) => a.filename === `harness-mgr-v${pkg.version}-win-${arch}.zip`);
      const winget = run1.artifacts.find((a) => a.filename === `harness-mgr-v${pkg.version}-winget-${arch}.zip`);
      assert.deepEqual(fs.readFileSync(winget.outPath), fs.readFileSync(portable.outPath));
      const digest = crypto.createHash('sha256').update(fs.readFileSync(winget.outPath)).digest('hex');
      assert.ok(sums.includes(`${digest}  ${winget.filename}`));
      assert.ok(sums.includes(`${digest}  ${portable.filename}`));
    }
    assert.ok(fs.existsSync(checksumsOut), '--write-checksums must write SHA256SUMS.txt');

    const x64Run1 = run1.artifacts.find((a) => a.arch === 'x64');
    const arm64Run1 = run1.artifacts.find((a) => a.arch === 'arm64');
    const x64Run2 = run2.artifacts.find((a) => a.arch === 'x64');

    assert.ok(x64Run1 && arm64Run1 && x64Run2);
    assert.equal(x64Run1.hasNativeExe, true);
    assert.equal(arm64Run1.hasNativeExe, true);
    assert.equal(x64Run1.filename, getWinZipFilename(pkg.version, 'x64'));
    assert.equal(arm64Run1.filename, getWinZipFilename(pkg.version, 'arm64'));
    assert.equal(x64Run1.sha256, x64Run2.sha256, 'Repeated zip builds must yield identical SHA-256');
    assert.notEqual(
      x64Run1.sha256,
      arm64Run1.sha256,
      'x64 and arm64 archives must carry distinct arch metadata/launchers and distinct SHA-256 digests'
    );

    // Generated SHA256SUMS.txt feeds cleanly into parseChecksumsForWinZips
    const parsedSums = parseChecksumsForWinZips(fs.readFileSync(checksumsOut, 'utf8'), pkg.version);
    assert.equal(parsedSums.sha256X64, x64Run1.sha256Upper);
    assert.equal(parsedSums.sha256Arm64, arm64Run1.sha256Upper);

    const zipBuf = fs.readFileSync(x64Run1.outPath);
    const actualSha = crypto.createHash('sha256').update(zipBuf).digest('hex');
    assert.equal(actualSha, x64Run1.sha256);

    const entries = readZipEntries(zipBuf);
    assert.equal(entries.has('hm.cmd'), false, 'Portable zip must not ship hm.cmd (%* reparsing risk)');
    for (const required of [
      'hm.exe',
      'hm.ps1',
      'PORTABLE-META.json',
      'package.json',
      'bin/hm.js',
      'catalog/registry.json',
      'man/hm.1',
      'README.md',
      'LICENSE',
      'CHANGELOG.md',
    ]) {
      assert.ok(entries.has(required), `Windows portable zip missing required entry "${required}"`);
    }

    assert.equal(readPeMachine(entries.get('hm.exe')), PE_MACHINE_BY_ARCH.x64);
    const arm64Entries = readZipEntries(fs.readFileSync(arm64Run1.outPath));
    assert.equal(readPeMachine(arm64Entries.get('hm.exe')), PE_MACHINE_BY_ARCH.arm64);
    const skill = fs.readFileSync(path.join(REPO_ROOT, 'skills', 'hm', 'SKILL.md'));
    assert.deepEqual(entries.get('skills/hm/SKILL.md'), skill);
    assert.deepEqual(arm64Entries.get('skills/hm/SKILL.md'), skill);

    const x64Meta = JSON.parse(entries.get('PORTABLE-META.json').toString('utf8'));
    assert.deepEqual(x64Meta, {
      name: 'harness-mgr',
      version: pkg.version,
      platform: 'win32',
      arch: 'x64',
    });
    assert.equal(JSON.parse(arm64Entries.get('PORTABLE-META.json').toString('utf8')).arch, 'arm64');

    // Verify hardened CWD-safe hm.ps1 (explicit absolute PATH scan, File.Exists try/catch, ProcessStartInfo quoting)
    const ps1Text = entries.get('hm.ps1').toString('utf8');
    assert.equal(ps1Text, buildHmPs1Launcher().toString('utf8'));
    assert.ok(ps1Text.includes('\r\n'), 'hm.ps1 must use CRLF line endings');
    assert.ok(!ps1Text.includes('Get-Command'), 'hm.ps1 must not call Get-Command (CWD/relative PATH safety)');
    assert.ok(ps1Text.includes("$env:PATH -split ';'"));
    assert.ok(ps1Text.includes('[System.IO.File]::Exists($candidate)'));
    assert.ok(ps1Text.includes('System.Diagnostics.ProcessStartInfo'));
    assert.ok(ps1Text.includes("function Quote-WinArg"));

    // Verify zero disallowed files (test/, docs/, scripts/, .github/, packaging/, .env, etc.)
    const repoFiles = collectPortableRepoFiles(REPO_ROOT);
    assert.equal(entries.size, repoFiles.length + 3);
    for (const name of entries.keys()) {
      assert.ok(!name.startsWith('test/'), `Disallowed test file in zip: ${name}`);
      assert.ok(!name.startsWith('docs/'), `Disallowed docs file in zip: ${name}`);
      assert.ok(!name.startsWith('scripts/'), `Disallowed scripts file in zip: ${name}`);
      assert.ok(!name.startsWith('.github/'), `Disallowed .github file in zip: ${name}`);
      assert.ok(!name.startsWith('packaging/'), `Disallowed packaging file in zip: ${name}`);
    }
  } finally {
    safeRmDir(tmpDir1);
    safeRmDir(tmpDir2);
  }
});

test('#1308: the launcher rejects an incomplete final path even after the buffer grows', () => {
  const source = fs.readFileSync(path.join(REPO_ROOT, 'packaging/winget/launcher/hm-launcher.cs'), 'utf8');
  assert.match(source, /using \(SafeFileHandle handle = CreateFileW\(/);
  const retry = source.slice(source.indexOf('sb = new StringBuilder((int)len'), source.indexOf('string raw = sb.ToString()'));
  assert.match(retry, /len = GetFinalPathNameByHandleW\(/);
  assert.match(retry, /if \(len == 0 \|\| len >= sb\.Capacity\) return path;/);
});

test('#253: Windows hm.exe and hm.ps1 resist CWD node.exe shadowing, preserve !/metachars, and terminate child node.exe on PID kill', async (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows-only live launcher, .NET ZipFile, and Job Object verification');
    return;
  }

  const tmpDir = makeTempDir('hm-win-live-253-');
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const compiler = resolveRoslynCompiler();
    const hostArch = process.arch === 'arm64' ? 'arm64' : 'x64';

    let x64ExePath = null;
    let arm64ExePath = null;
    if (compiler.ok) {
      const launchers1 = buildWindowsLaunchers({ arch: 'all', outDir: path.join(tmpDir, 'l1') });
      const launchers2 = buildWindowsLaunchers({ arch: hostArch, outDir: path.join(tmpDir, 'l2') });
      const l1x64 = launchers1.artifacts.find((a) => a.arch === 'x64');
      const l1arm64 = launchers1.artifacts.find((a) => a.arch === 'arm64');
      const l1Host = launchers1.artifacts.find((a) => a.arch === hostArch);
      const l2Host = launchers2.artifacts[0];
      assert.equal(l1Host.sha256, l2Host.sha256, 'Compiled hm.exe must be deterministic across builds');
      assert.equal(l1x64.machine, PE_MACHINE_BY_ARCH.x64);
      assert.equal(l1arm64.machine, PE_MACHINE_BY_ARCH.arm64);
      x64ExePath = l1x64.outPath;
      arm64ExePath = l1arm64.outPath;
    }

    const zipRes = buildWindowsPortableZips({
      repoRoot: REPO_ROOT,
      outDir: path.join(tmpDir, 'dist'),
      arch: 'all',
      launcherExeX64Path: x64ExePath,
      launcherExeArm64Path: arm64ExePath,
    });

    const hostZip = zipRes.artifacts.find((a) => a.arch === hostArch);
    assert.ok(hostZip);

    // Extract into a path containing BOTH spaces AND '!' via native .NET ZipFile
    const extractDir = path.join(tmpDir, 'extract ! dir');
    const psExe = fs.existsSync('C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe')
      ? 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe'
      : 'pwsh';
    const psCmd = [
      "$ErrorActionPreference = 'Stop'",
      'Add-Type -AssemblyName System.IO.Compression.FileSystem',
      `[System.IO.Compression.ZipFile]::ExtractToDirectory('${hostZip.outPath.replace(/'/g, "''")}', '${extractDir.replace(/'/g, "''")}')`,
    ].join('; ');
    const expandRes = spawnSync(psExe, ['-NoProfile', '-Command', psCmd], {
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 20_000,
    });
    assert.equal(expandRes.status, 0, expandRes.stderr || expandRes.stdout);

    // Decoy CWD containing malicious/corrupt node.exe & where.exe, disconnected drive Q:\tools, and relative `.` in PATH
    const decoyCwd = path.join(tmpDir, 'decoy-cwd');
    fs.mkdirSync(decoyCwd, { recursive: true });
    fs.writeFileSync(path.join(decoyCwd, 'node.exe'), 'CORRUPT_DECOY_NODE', 'ascii');
    fs.writeFileSync(path.join(decoyCwd, 'where.exe'), 'CORRUPT_DECOY_WHERE', 'ascii');
    // #431: every child below is a packaged-launcher fixture, and some are force-killed (Job Object,
    // SIGKILL); none of them may write V8 coverage JSON.
    const hostileEnv = {
      ...withoutV8Coverage(),
      PATH: `.;.\\;Q:\\hm-disconnected-drive\\bin;${process.env.PATH || process.env.Path || ''}`,
    };

    // 1. hm.ps1 skips disconnected drives & decoy CWD and preserves empty, quoted, backslash, and metachar args under Windows PowerShell 5.1
    const psVer = spawnSync(
      psExe,
      ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', path.join(extractDir, 'hm.ps1'), '--version'],
      {
        cwd: decoyCwd,
        env: hostileEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      }
    );
    assert.equal(psVer.status, 0, `hm.ps1 failed from decoy CWD:\n${psVer.stderr || psVer.stdout}`);
    assert.equal(psVer.stdout.trim(), `hm v${pkg.version}`);

    const echoDir = path.join(tmpDir, 'ps-echo-test');
    fs.mkdirSync(path.join(echoDir, 'bin'), { recursive: true });
    fs.copyFileSync(path.join(extractDir, 'hm.ps1'), path.join(echoDir, 'hm.ps1'));
    fs.writeFileSync(
      path.join(echoDir, 'bin', 'hm.js'),
      'process.stdout.write(JSON.stringify(process.argv.slice(2)));',
      'utf8'
    );
    const psEchoCmd = `& '${path.join(echoDir, 'hm.ps1').replace(/'/g, "''")}' '' 'a"b' 'a!b&c' 'C:\\dir\\'`;
    const psArgEcho = spawnSync(psExe, ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-Command', psEchoCmd], {
      cwd: decoyCwd,
      env: hostileEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      timeout: 15_000,
    });
    assert.equal(psArgEcho.status, 0, `hm.ps1 arg-echo failed:\n${psArgEcho.stderr || psArgEcho.stdout}`);
    assert.deepEqual(JSON.parse(psArgEcho.stdout), ['', 'a"b', 'a!b&c', 'C:\\dir\\']);

    if (compiler.ok) {
      // 2. Native hm.exe works from decoy CWD and preserves metacharacters verbatim
      const nativeEnv = { ...hostileEnv };
      for (const key of Object.keys(nativeEnv)) {
        if (key.toUpperCase() === 'PATH') delete nativeEnv[key];
      }
      // Skip malformed and drive-relative entries. The only valid entry is quoted with a trailing slash.
      nativeEnv.PATH = `.;C:relative;C:\\bad|dir;"${path.dirname(process.execPath)}\\"`;
      const exeVer = spawnSync(path.join(extractDir, 'hm.exe'), ['--version'], {
        cwd: decoyCwd,
        env: nativeEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(exeVer.status, 0, `hm.exe failed from decoy CWD:\n${exeVer.stderr || exeVer.stdout}`);
      assert.equal(exeVer.stdout.trim(), `hm v${pkg.version}`);

      await t.test('WinGet-style file link finds bin/hm.js beside the target', (subtest) => {
        const alias = path.join(tmpDir, 'alias.exe');
        try {
          fs.symlinkSync(path.join(extractDir, 'hm.exe'), alias, 'file');
        } catch (err) {
          if (err.code === 'EPERM') return subtest.skip('Windows file symlinks need Developer Mode or link privileges');
          throw err;
        }
        const linked = spawnSync(alias, ['--version'], {
          cwd: decoyCwd, env: nativeEnv, encoding: 'utf8', windowsHide: true, timeout: 15_000,
        });
        assert.equal(linked.status, 0, linked.stderr || linked.error?.message);
        assert.equal(linked.stdout.trim(), exeVer.stdout.trim());
      });

      const exeMetaArg = spawnSync(path.join(extractDir, 'hm.exe'), ['help', 'a!b&c|d'], {
        cwd: decoyCwd,
        env: hostileEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        timeout: 15_000,
      });
      assert.equal(exeMetaArg.status, 2);
      assert.ok(
        (exeMetaArg.stderr + exeMetaArg.stdout).includes('a!b&c|d'),
        `Expected literal 'a!b&c|d' from hm.exe, got: ${exeMetaArg.stderr || exeMetaArg.stdout}`
      );

      // 3. Detached child survives normal hm.exe exit (KILL_ON_JOB_CLOSE cleared before job close)
      const detachDir = path.join(tmpDir, 'detach-survive-test');
      fs.mkdirSync(path.join(detachDir, 'bin'), { recursive: true });
      const detachExe = path.join(detachDir, 'hm.exe');
      fs.copyFileSync(path.join(extractDir, 'hm.exe'), detachExe);
      const detachedPidFile = path.join(detachDir, 'detached.pid');
      fs.writeFileSync(
        path.join(detachDir, 'bin', 'hm.js'),
        [
          "const fs = require('node:fs');",
          "const { spawn } = require('node:child_process');",
          "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { detached: true, stdio: 'ignore', windowsHide: true });",
          `fs.writeFileSync(${JSON.stringify(detachedPidFile)}, String(child.pid), 'utf8');`,
          'child.unref();',
          'process.exit(0);',
        ].join('\n'),
        'utf8'
      );

      let detachedPid = null;
      try {
        const detachRes = spawnSync(detachExe, [], {
          cwd: decoyCwd,
          env: hostileEnv,
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 15_000,
        });
        assert.equal(detachRes.status, 0, detachRes.stderr || detachRes.stdout);
        detachedPid = Number.parseInt(fs.readFileSync(detachedPidFile, 'utf8').trim(), 10);
        assert.ok(Number.isInteger(detachedPid) && detachedPid > 0);
        // Wait briefly to confirm OS job close did NOT terminate the detached process
        await new Promise((resolve) => setTimeout(resolve, 400));
        assert.equal(
          isPidAlive(detachedPid),
          true,
          `Detached child (PID ${detachedPid}) should survive normal hm.exe exit`
        );
      } finally {
        if (detachedPid && isPidAlive(detachedPid)) {
          try {
            process.kill(detachedPid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }

      // 4. Job Object lifetime test: force-killing hm.exe by PID must terminate its foreground child node.exe
      const jobTestDir = path.join(tmpDir, 'job-kill-test');
      fs.mkdirSync(path.join(jobTestDir, 'bin'), { recursive: true });
      const copiedExe = path.join(jobTestDir, 'hm.exe');
      fs.copyFileSync(path.join(extractDir, 'hm.exe'), copiedExe);
      const pidFile = path.join(jobTestDir, 'child.pid');
      fs.writeFileSync(
        path.join(jobTestDir, 'bin', 'hm.js'),
        [
          "const fs = require('node:fs');",
          `fs.writeFileSync(${JSON.stringify(pidFile)}, String(process.pid), 'utf8');`,
          'setInterval(() => {}, 1000);',
        ].join('\n'),
        'utf8'
      );

      const launcherProc = spawn(copiedExe, [], {
        cwd: decoyCwd,
        env: hostileEnv,
        stdio: 'ignore',
        shell: false,
        windowsHide: true,
      });

      let childPid = null;
      try {
        const pidWritten = await waitForCondition(() => {
          if (!fs.existsSync(pidFile)) return false;
          const raw = fs.readFileSync(pidFile, 'utf8').trim();
          const n = Number.parseInt(raw, 10);
          if (Number.isInteger(n) && n > 0) {
            childPid = n;
            return true;
          }
          return false;
        }, 10_000);
        assert.equal(pidWritten, true, 'Child node.exe did not report its PID in time');
        assert.ok(childPid && isPidAlive(childPid), 'Child node.exe must be alive before killing hm.exe');

        // Force-kill hm.exe by PID
        launcherProc.kill('SIGKILL');
        const childDied = await waitForCondition(() => !isPidAlive(childPid), 8_000);
        assert.equal(
          childDied,
          true,
          `Child node.exe (PID ${childPid}) remained alive after hm.exe was force-killed`
        );
      } finally {
        try {
          launcherProc.kill('SIGKILL');
        } catch {
          // Already exited
        }
        if (childPid && isPidAlive(childPid)) {
          try {
            process.kill(childPid, 'SIGKILL');
          } catch {
            // Already exited
          }
        }
      }
    }
  } finally {
    safeRmDir(tmpDir);
  }
});

test('#253: build-windows-zip CLI supports --json, --arch, --write-checksums, --help, and clean error exits', () => {
  const tmpDir = makeTempDir('hm-zip-cli-');
  try {
    const scriptPath = path.join(REPO_ROOT, 'scripts', 'build-windows-zip.mjs');
    const sumsPath = path.join(tmpDir, 'SHA256SUMS.txt');
    const res = spawnSync(
      process.execPath,
      [scriptPath, '--arch', 'x64', '--out-dir', tmpDir, '--write-checksums', sumsPath, '--json'],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(res.status, 0, res.stderr || res.stdout);
    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.artifacts.length, 1);
    assert.equal(parsed.artifacts[0].arch, 'x64');
    assert.ok(fs.existsSync(parsed.artifacts[0].outPath));
    assert.ok(fs.readFileSync(sumsPath, 'utf8').includes(parsed.artifacts[0].sha256));

    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--out-dir/);
    assert.match(helpRes.stdout, /--launcher-exe-x64/);
    assert.match(helpRes.stdout, /--write-checksums/);

    assert.ok(parseZipCliArgs(['--unknown']).error);
    assert.ok(parseZipCliArgs(['--arch']).error);

    const badArch = spawnSync(process.execPath, [scriptPath, '--arch', 'mips'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(badArch.status, 1);
    assert.match(badArch.stderr, /Invalid arch/i);

    const badVersion = spawnSync(process.execPath, [scriptPath, '--version', '9.9.9', '--out-dir', tmpDir], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(badVersion.status, 1);
    assert.match(badVersion.stderr, /Version mismatch/i);
  } finally {
    safeRmDir(tmpDir);
  }
});

for (const [version, minimum] of [
  ['2.16.2', '20.0.0'],
  ['2.17.0', '20.0.0'],
  ['2.17.1-rc.1', '22.0.0'],
  ['2.17.1', '22.0.0'],
  ['2.17.2', '22.0.0'],
  ['2.18.0', '22.0.0'],
  ['2.19.0', '22.0.0'],
  ['3.0.0-rc.1', '24.11.0'],
  ['3.0.0', '24.11.0'],
  ['3.1.0', '24.11.0'],
  ['4.0.0', '24.11.0'],
]) {
  test(`#1323: WinGet v${version} requires Node.js >= ${minimum}`, () => {
    const { installerYaml } = renderWingetManifests({
      version, releaseDate: '2026-12-18', sha256X64: SAMPLE_SHA_X64, sha256Arm64: SAMPLE_SHA_ARM64,
    });
    assert.ok(installerYaml.includes(
      '    - PackageIdentifier: OpenJS.NodeJS.LTS\n' +
      `      MinimumVersion: ${minimum}\n`
    ));
  });
}

test('#253: renderWingetManifests produces valid synchronized manifests with ARM64 MinimumOSVersion 10.0.22000.0, zero placeholders, and rejects malformed inputs', () => {
  const rendered = renderWingetManifests({
    version: '2.10.0',
    releaseDate: '2026-12-10',
    sha256X64: SAMPLE_SHA_X64,
    sha256Arm64: SAMPLE_SHA_ARM64,
    repoSlug: DEFAULT_REPO_SLUG,
  });

  assert.equal(PACKAGE_IDENTIFIER, 'LittleDogInds.HarnessManager');
  assert.deepEqual(Object.keys(rendered.files).sort(), [
    'LittleDogInds.HarnessManager.installer.yaml',
    'LittleDogInds.HarnessManager.locale.en-US.yaml',
    'LittleDogInds.HarnessManager.yaml',
  ]);

  // Zero placeholders and LF-only endings across all 3 manifests
  for (const [filename, content] of Object.entries(rendered.files)) {
    assert.ok(!content.includes(SHA256_PLACEHOLDER), `${filename} must not contain ${SHA256_PLACEHOLDER}`);
    assert.ok(!content.includes('\r'), `${filename} must use LF line endings`);
    assert.ok(content.endsWith('\n'), `${filename} must end with trailing newline`);
    assert.equal(extractTopLevelYamlScalar(content, 'PackageIdentifier').value, PACKAGE_IDENTIFIER);
    assert.equal(extractTopLevelYamlScalar(content, 'PackageVersion').value, '2.10.0');
    assert.equal(extractTopLevelYamlScalar(content, 'ManifestVersion').value, MANIFEST_VERSION);
  }

  assert.equal(extractTopLevelYamlScalar(rendered.versionYaml, 'ManifestType').value, 'version');
  assert.equal(extractTopLevelYamlScalar(rendered.localeYaml, 'ManifestType').value, 'defaultLocale');
  assert.equal(
    extractTopLevelYamlScalar(rendered.localeYaml, 'ReleaseNotesUrl').value,
    'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.10.0'
  );
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'ManifestType').value, 'installer');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'ReleaseDate').value, '2026-12-10');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'MinimumOSVersion').value, '10.0.17763.0');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'InstallerType').value, 'zip');
  assert.equal(extractTopLevelYamlScalar(rendered.installerYaml, 'NestedInstallerType').value, 'portable');
  assert.ok(rendered.installerYaml.includes('RelativeFilePath: hm.exe'));
  assert.ok(rendered.installerYaml.includes('PackageIdentifier: OpenJS.NodeJS.LTS'));
  assert.ok(rendered.installerYaml.includes('MinimumVersion: 20.0.0'));
  assert.ok(
    rendered.installerYaml.includes('  - Architecture: arm64\n    MinimumOSVersion: 10.0.22621.0\n'),
    'arm64 installer must declare Windows 11 22H2 MinimumOSVersion 10.0.22621.0'
  );
  assert.ok(
    rendered.installerYaml.includes(
      `InstallerUrl: ${buildInstallerUrl('2.10.0', 'x64', DEFAULT_REPO_SLUG)}`
    )
  );
  assert.ok(
    rendered.installerYaml.includes(
      `InstallerUrl: ${buildInstallerUrl('2.10.0', 'arm64', DEFAULT_REPO_SLUG)}`
    )
  );
  assert.ok(rendered.installerYaml.includes(`InstallerSha256: ${SAMPLE_SHA_X64.toUpperCase()}`));
  assert.ok(rendered.installerYaml.includes(`InstallerSha256: ${SAMPLE_SHA_ARM64.toUpperCase()}`));

  // Reject identical x64 and arm64 digests
  assert.throws(
    () =>
      renderWingetManifests({
        version: '2.10.0',
        releaseDate: '2026-12-10',
        sha256X64: SAMPLE_SHA_X64,
        sha256Arm64: SAMPLE_SHA_X64.toUpperCase(),
      }),
    /must be distinct digests/i
  );

  // Rejects invalid options, versions, dates, hashes, placeholders, repos, URLs, and YAML injection
  assert.throws(() => renderWingetManifests(null), /options object/i);

  for (const badVersion of ['', 'v2.9.1', '2.9', '02.9.1', '2.9.1\nEvil: true', '2.9.1 # comment']) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: badVersion,
          releaseDate: '2026-12-08',
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: SAMPLE_SHA_ARM64,
        }),
      /Invalid version/i
    );
  }

  for (const badDate of ['', '2026-02-30', '2026-13-01', '12-08-2026', '2026-12-08\nFoo: bar']) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: badDate,
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: SAMPLE_SHA_ARM64,
        }),
      /Invalid releaseDate/i
    );
  }

  for (const badSha of [
    '',
    SHA256_PLACEHOLDER,
    'abc',
    'a'.repeat(63),
    'a'.repeat(65),
    'z'.repeat(64),
    `${'a'.repeat(64)}\nEvil: 1`,
  ]) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: '2026-12-08',
          sha256X64: badSha,
          sha256Arm64: SAMPLE_SHA_ARM64,
        }),
      /Invalid sha256X64/i
    );
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: '2026-12-08',
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: badSha,
        }),
      /Invalid sha256Arm64/i
    );
  }

  for (const badUrl of [
    'http://github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip',
    'https://evil.example/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip',
    'https://user:pass@github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-x64.zip?raw=1',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.9.0/harness-mgr-v2.9.0-win-x64.zip',
    'https://github.com/littledog-inds/harness-mgr/releases/download/v2.9.1/harness-mgr-v2.9.1-win-arm64.zip',
  ]) {
    assert.throws(
      () =>
        renderWingetManifests({
          version: '2.9.1',
          releaseDate: '2026-12-08',
          sha256X64: SAMPLE_SHA_X64,
          sha256Arm64: SAMPLE_SHA_ARM64,
          x64Url: badUrl,
        }),
      /Invalid installerUrl/i
    );
  }
});

test('#253: parseChecksumsForWinZips and update-winget-manifests CLI require separate x64/arm64 digests and pass live winget validate', () => {
  const checksums = [
    `${'c'.repeat(64)}  harness-mgr-2.10.0.tgz`,
    `${SAMPLE_SHA_X64}  harness-mgr-v2.10.0-win-x64.zip`,
    `${SAMPLE_SHA_ARM64} *dist/harness-mgr-v2.10.0-win-arm64.zip`,
  ].join('\n');

  const parsed = parseChecksumsForWinZips(checksums, '2.10.0');
  assert.equal(parsed.sha256X64, SAMPLE_SHA_X64.toUpperCase());
  assert.equal(parsed.sha256Arm64, SAMPLE_SHA_ARM64.toUpperCase());

  assert.throws(
    () => parseChecksumsForWinZips(`${SAMPLE_SHA_X64}  harness-mgr-v2.10.0-win-x64.zip`, '2.10.0'),
    /Missing SHA-256 entry/i
  );
  assert.throws(
    () =>
      parseChecksumsForWinZips(
        [
          `${SAMPLE_SHA_X64}  harness-mgr-v2.10.0-win-x64.zip`,
          `${SAMPLE_SHA_ARM64}  harness-mgr-v2.10.0-win-x64.zip`,
          `${SAMPLE_SHA_ARM64}  harness-mgr-v2.10.0-win-arm64.zip`,
        ].join('\n'),
        '2.10.0'
      ),
    /Conflicting SHA-256/i
  );

  // Single --sha256 flag and conflicting --checksums + --sha256-* must be rejected
  assert.ok(parseWingetCliArgs(['--sha256', SAMPLE_SHA_X64]).error);
  assert.match(
    parseWingetCliArgs(['--checksums', 'SHA256SUMS.txt', '--sha256-x64', SAMPLE_SHA_X64]).error || '',
    /Conflicting options/i
  );
  assert.match(
    parseWingetCliArgs(['--checksums', 'SHA256SUMS.txt', '--sha256-arm64', SAMPLE_SHA_ARM64]).error || '',
    /Conflicting options/i
  );

  const tmpDir = makeTempDir('hm-winget-cli-');
  try {
    const checksumsPath = path.join(tmpDir, 'SHA256SUMS.txt');
    const outDir = path.join(tmpDir, 'manifests');
    fs.writeFileSync(checksumsPath, `${checksums}\n`, 'utf8');

    const scriptPath = path.join(REPO_ROOT, 'scripts', 'update-winget-manifests.mjs');
    const writeRes = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--version',
        '2.10.0',
        '--release-date',
        '2026-12-10',
        '--checksums',
        checksumsPath,
        '--out-dir',
        outDir,
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(writeRes.status, 0, writeRes.stderr || writeRes.stdout);

    // Live winget validate on the rendered zero-placeholder manifests
    if (process.platform === 'win32') {
      const wingetCheck = spawnSync('where.exe', ['winget'], {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      });
      if (wingetCheck.status === 0) {
        const validateRes = spawnSync('winget', ['validate', '--manifest', outDir], {
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          timeout: 20_000,
        });
        assert.equal(
          validateRes.status,
          0,
          `winget validate failed:\n${validateRes.stdout}\n${validateRes.stderr}`
        );
      }
    }

    // --check passes on freshly written manifests
    const checkOk = spawnSync(
      process.execPath,
      [
        scriptPath,
        '--version',
        '2.10.0',
        '--release-date',
        '2026-12-10',
        '--checksums',
        checksumsPath,
        '--out-dir',
        outDir,
        '--check',
      ],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(checkOk.status, 0, checkOk.stderr || checkOk.stdout);

    // Mutate installer manifest -> --check fails cleanly
    const installerPath = path.join(outDir, WINGET_MANIFEST_FILENAMES.installer);
    fs.writeFileSync(
      installerPath,
      fs.readFileSync(installerPath, 'utf8').replace(SAMPLE_SHA_X64.toUpperCase(), SHA256_PLACEHOLDER),
      'utf8'
    );
    const checkFail = updateWingetManifests({
      version: '2.10.0',
      releaseDate: '2026-12-10',
      sha256X64: SAMPLE_SHA_X64,
      sha256Arm64: SAMPLE_SHA_ARM64,
      outDir,
      check: true,
    });
    assert.equal(checkFail.ok, false);
    assert.ok(checkFail.mismatches.some((m) => m.includes(WINGET_MANIFEST_FILENAMES.installer)));

    // --help exits 0; missing one arch hash exits 2
    const helpRes = spawnSync(process.execPath, [scriptPath, '--help'], {
      cwd: REPO_ROOT,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    assert.equal(helpRes.status, 0);
    assert.match(helpRes.stdout, /--checksums/);
    assert.ok(!helpRes.stdout.includes('--sha256 <'));

    assert.ok(parseWingetCliArgs(['--unknown']).error);
    const missingArm64 = spawnSync(
      process.execPath,
      [scriptPath, '--version', '2.10.0', '--sha256-x64', SAMPLE_SHA_X64],
      { cwd: REPO_ROOT, encoding: 'utf8', shell: false, windowsHide: true }
    );
    assert.equal(missingArm64.status, 2);
  } finally {
    safeRmDir(tmpDir);
  }
});

test('#253: tracked packaging/winget/manifests stay honest templates for pre-ZIP v2.9.1 and pass checkVersionSync', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const changelogText = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');
  const manifestsDir = path.join(REPO_ROOT, 'packaging', 'winget', 'manifests');

  const manifestEntries = Object.values(WINGET_MANIFEST_FILENAMES).map((name) => {
    const filePath = path.join(manifestsDir, name);
    const content = fs.readFileSync(filePath, 'utf8');
    assert.ok(!content.includes('\r'), `${name} must use LF line endings`);
    return { file: `packaging/winget/manifests/${name}`, content };
  });

  const installerContent = manifestEntries.find((m) => m.file.endsWith('.installer.yaml')).content;
  assert.ok(installerContent.includes('PackageIdentifier: OpenJS.NodeJS.LTS'));
  const [major, minor, patch] = pkg.version.split('-', 1)[0].split('.').map(Number);
  const expectedNode = major >= 3 ? '24.11.0' : major === 2 && (minor > 17 || (minor === 17 && patch >= 1)) ? '22.0.0' : '20.0.0';
  assert.ok(installerContent.includes(`MinimumVersion: ${expectedNode}\n`));
  assert.ok(
    installerContent.includes('  - Architecture: arm64\n    MinimumOSVersion: 10.0.22621.0\n'),
    'Tracked installer manifest must set arm64 MinimumOSVersion: 10.0.22621.0'
  );
  if (pkg.version === '2.9.1') {
    assert.ok(
      installerContent.includes(SHA256_PLACEHOLDER),
      'v2.9.1 predates Windows ZIP release assets and must remain a clearly marked template'
    );
  }

  for (const arch of SUPPORTED_WIN_ARCHES) {
    assert.ok(installerContent.includes(`InstallerUrl: ${buildInstallerUrl(pkg.version, arch)}\n`));
  }

  const syncRes = checkVersionSync({
    pkgVersion: pkg.version,
    changelogText,
    wingetManifests: manifestEntries,
  });
  assert.equal(syncRes.ok, true, syncRes.errors.join('\n'));
});

test('#253: release.yml, ci.yml, and packaging/winget/README.md wire native hm.exe launchers, Windows zips, SHA256SUMS, provenance, winget validate, and gated winget-publish safely', () => {
  const releaseYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'),
    'utf8'
  );
  const ciYml = fs.readFileSync(
    path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'),
    'utf8'
  );
  const wingetReadme = fs.readFileSync(
    path.join(REPO_ROOT, 'packaging', 'winget', 'README.md'),
    'utf8'
  );

  // Native launcher build job precedes release, keeps 30-day artifact retention, and passes verified SHA-256 outputs
  const launcherJobIdx = releaseYml.indexOf('\n  build-windows-launchers:\n');
  const releaseJobIdx = releaseYml.indexOf('\n  release:\n');
  assert.notEqual(launcherJobIdx, -1, 'release.yml must define build-windows-launchers job');
  assert.ok(launcherJobIdx < releaseJobIdx, 'build-windows-launchers must appear before release');
  const nextJob = releaseYml.slice(launcherJobIdx + 1).search(/\r?\n {2}[a-z0-9-]+:\r?\n/);
  const launcherJobBlock = releaseYml.slice(launcherJobIdx, launcherJobIdx + 1 + nextJob);
  assert.ok(launcherJobBlock.includes('needs: [advisory-gate]'));
  assert.ok(launcherJobBlock.includes('runs-on: windows-latest'));
  assert.ok(launcherJobBlock.includes('persist-credentials: false'));
  assert.ok(launcherJobBlock.includes('scripts/build-windows-launcher.mjs --arch all'));
  assert.match(launcherJobBlock, /uses: actions\/upload-artifact@[0-9a-f]{40} # v7\./);
  assert.ok(launcherJobBlock.includes('retention-days: 30'));

  // Release job depends on build-windows-launchers, verifies launcher hashes, and bundles hm.exe into both zips
  assert.ok(releaseYml.includes('needs: [advisory-gate, build-windows-launchers, live-e2e, node-compat, node-compat-windows, hostile-env-macos, prepublish-e2e, validate, arm64-linux]'));
  assert.match(releaseYml, /uses: actions\/download-artifact@[0-9a-f]{40} # v8\./);
  assert.ok(releaseYml.includes('--launcher-exe-x64 "$LAUNCHER_X64"'));
  assert.ok(releaseYml.includes('--launcher-exe-arm64 "$LAUNCHER_ARM64"'));
  assert.ok(releaseYml.includes('win_x64_zip_name: ${{ steps.pack.outputs.win_x64_zip_name }}'));
  assert.ok(releaseYml.includes('win_x64_zip_sha256: ${{ steps.pack.outputs.win_x64_zip_sha256 }}'));
  for (const arch of SUPPORTED_WIN_ARCHES) {
    assert.ok(releaseYml.includes(`winget_${arch}_zip_sha256: \${{ steps.pack.outputs.winget_${arch}_zip_sha256 }}`));
    assert.ok(releaseYml.includes(`WINGET_${arch.toUpperCase()}_ZIP_NAME="harness-mgr-v\${PKG_VERSION}-winget-${arch}.zip"`));
  }
  assert.ok(releaseYml.includes('WIN_X64_ZIP_NAME="harness-mgr-v${PKG_VERSION}-win-x64.zip"'));
  assert.ok(releaseYml.includes('WIN_ARM64_ZIP_NAME="harness-mgr-v${PKG_VERSION}-win-arm64.zip"'));
  assert.match(releaseYml, /node scripts\/build-windows-zip\.mjs \\\s+--include-winget/);
  const checksumInputs = releaseYml.slice(releaseYml.indexOf('(cd dist && sha256sum "$TARBALL_NAME"'), releaseYml.indexOf(' > SHA256SUMS.txt)'));
  for (const asset of ['TARBALL_NAME', 'HOMEBREW_TARBALL_NAME', 'WIN_X64_ZIP_NAME', 'WIN_ARM64_ZIP_NAME', 'WINGET_X64_ZIP_NAME', 'WINGET_ARM64_ZIP_NAME']) {
    assert.ok(checksumInputs.includes(`"$${asset}"`));
  }

  // Build provenance attestation includes both Windows zips and SHA256SUMS.txt
  const attestIdx = releaseYml.indexOf('uses: actions/attest-build-provenance@');
  assert.notEqual(attestIdx, -1);
  const attestEnd = releaseYml.indexOf('\n      - name:', attestIdx);
  assert.notEqual(attestEnd, -1);
  const attestBlock = releaseYml.slice(attestIdx, attestEnd);
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.tarball_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.homebrew_tarball_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.win_x64_zip_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.win_arm64_zip_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.winget_x64_zip_path }}'));
  assert.ok(attestBlock.includes('${{ steps.pack.outputs.winget_arm64_zip_path }}'));
  assert.ok(attestBlock.includes('dist/SHA256SUMS.txt'));

  // The same explicit asset list feeds release creation and recovery.
  assert.ok(releaseYml.includes('assets=("$TARBALL_PATH" "$HOMEBREW_TARBALL_PATH" "$WIN_X64_ZIP_PATH" "$WIN_ARM64_ZIP_PATH" "$WINGET_X64_ZIP_PATH" "$WINGET_ARM64_ZIP_PATH" dist/SHA256SUMS.txt)'));
  assert.ok(releaseYml.includes('for local_file in "${assets[@]}"; do'));
  assert.ok(releaseYml.includes('args=(release create "$RELEASE_TAG" "${assets[@]}"'));

  // Post-release Windows verification checks hm.exe and hm.ps1 (no hm.cmd) and runs winget validate
  const verifyStepIdx = releaseYml.indexOf('- name: Verify Windows portable zip and validate WinGet manifests');
  assert.notEqual(verifyStepIdx, -1);
  const wingetJobIdx = releaseYml.indexOf('\n  winget-publish:\n');
  assert.notEqual(wingetJobIdx, -1, 'release.yml must define winget-publish job');
  const homebrewJobIdx = releaseYml.indexOf('\n  homebrew-bump:\n');
  assert.notEqual(homebrewJobIdx, -1);
  assert.ok(wingetJobIdx < homebrewJobIdx, 'winget-publish must appear before homebrew-bump');

  const verifyStepBlock = releaseYml.slice(verifyStepIdx, wingetJobIdx);
  assert.ok(verifyStepBlock.includes("Join-Path $extractDir 'hm.exe'"));
  assert.ok(verifyStepBlock.includes("Join-Path $extractDir 'hm.ps1'"));
  assert.ok(!verifyStepBlock.includes('hm.cmd'));
  assert.ok(verifyStepBlock.includes('node scripts/update-winget-manifests.mjs'));
  assert.ok(verifyStepBlock.includes('validate --manifest $manifestDir'));
  assert.ok(verifyStepBlock.includes('Get-Command winget -ErrorAction SilentlyContinue'));

  // winget-publish job is guarded, runs on windows-latest, validates, and submits via wingetcreate
  const wingetJobBlock = releaseYml.slice(wingetJobIdx, homebrewJobIdx);
  assert.ok(wingetJobBlock.includes('needs: [release, post-release-verify]'));
  assert.ok(wingetJobBlock.includes("if: needs.release.outputs.prerelease != 'true'"));
  assert.ok(wingetJobBlock.includes('runs-on: windows-latest'));
  assert.ok(wingetJobBlock.includes('contents: read'));
  assert.ok(wingetJobBlock.includes('persist-credentials: false'));
  assert.ok(wingetJobBlock.includes("HAS_WINGET_TOKEN: ${{ secrets.WINGET_GITHUB_TOKEN != '' }}"));
  assert.ok(wingetJobBlock.includes('WINGET_GITHUB_TOKEN: ${{ secrets.WINGET_GITHUB_TOKEN }}'));
  assert.ok(wingetJobBlock.includes('::notice::Skipping WinGet manifest submission:'));
  assert.ok(wingetJobBlock.includes('node scripts/update-winget-manifests.mjs'));
  assert.ok(wingetJobBlock.includes('validate --manifest $manifestDir'));
  assert.ok(wingetJobBlock.includes('Microsoft.WingetCreate'));
  assert.match(wingetJobBlock, /WINGETCREATE_VERSION:\s*'\d+\.\d+\.\d+\.\d+'/);
  assert.match(wingetJobBlock, /WINGETCREATE_SHA256:\s*'[0-9a-f]{64}'/);
  assert.ok(wingetJobBlock.includes('Get-FileHash -Algorithm SHA256 -LiteralPath $wingetCreatePath'));
  assert.ok(!wingetJobBlock.includes('install --id Microsoft.WingetCreate'));
  assert.ok(wingetJobBlock.includes('submit `'));

  for (const step of [verifyStepBlock, wingetJobBlock]) {
    for (const arch of SUPPORTED_WIN_ARCHES) {
      const envName = `WINGET_${arch.toUpperCase()}_ZIP_SHA256`;
      assert.ok(step.includes(`${envName}: \${{ needs.release.outputs.winget_${arch}_zip_sha256 }}`));
      assert.ok(step.includes(`--sha256-${arch} $env:${envName}`));
    }
  }

  // CodeQL safety: zero `${{` interpolations inside any `run:` block in launcherJobBlock, verifyStepBlock, or winget-publish
  for (const scriptBody of [
    ...extractYamlRunBlocks(launcherJobBlock),
    ...extractYamlRunBlocks(verifyStepBlock),
    ...extractYamlRunBlocks(wingetJobBlock),
  ]) {
    assert.ok(
      !scriptBody.includes('${{'),
      `WinGet workflow run: block must never interpolate \${{ ... }} directly:\n${scriptBody}`
    );
  }

  // CI validates the actual tracked WinGet manifests on Windows (substituting only placeholders when present)
  assert.ok(ciYml.includes('- name: Validate WinGet manifests (Windows)'));
  assert.ok(ciYml.includes("Copy-Item -LiteralPath (Get-ChildItem -Path .\\packaging\\winget\\manifests -Filter '*.yaml'"));
  assert.ok(ciYml.includes('validate --manifest'));

  // README documents downloading published release SHA256SUMS.txt for submission and local verification separately
  const pkgVersion = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8')).version;
  const dlIdx = wingetReadme.indexOf('gh release download');
  const submitRenderIdx = wingetReadme.indexOf(`update-winget-manifests.mjs --version ${pkgVersion} --checksums`);
  assert.ok(dlIdx !== -1 && submitRenderIdx !== -1 && dlIdx < submitRenderIdx);
  assert.ok(wingetReadme.includes('--write-checksums dist/SHA256SUMS.txt'));
  assert.ok(wingetReadme.includes('scripts/build-windows-launcher.mjs'));
});
});

describe('winget-utilities-933', () => {
const RG_SPEC = {
  id: 'util-ripgrep',
  name: 'ripgrep',
  checkCmd: 'rg',
  installWin: { cmd: 'winget', args: ['install', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget install BurntSushi.ripgrep.MSVC' },
  installMac: { cmd: 'brew', args: ['install', 'ripgrep'], label: 'brew install ripgrep' },
  install: { cmd: 'cargo', args: ['install', 'ripgrep'], label: 'cargo install ripgrep' },
};

const GITLEAKS_SPEC = {
  id: 'util-gitleaks',
  name: 'gitleaks',
  checkCmd: 'gitleaks',
  installWin: { cmd: 'winget', args: ['install', '--id', 'Gitleaks.Gitleaks', '-e'], label: 'winget install Gitleaks.Gitleaks' },
  installMac: { cmd: 'brew', args: ['install', 'gitleaks'], label: 'brew install gitleaks' },
};

const GH_SPEC = {
  id: 'util-gh',
  name: 'GitHub CLI (gh)',
  checkCmd: 'gh',
  githubRepo: 'cli/cli',
  installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e'], label: 'winget install --id GitHub.cli -e' },
  installMac: { cmd: 'brew', args: ['install', 'gh'], label: 'brew install gh' },
};

const WINGET_GH_OUTDATED_STDOUT = [
  '\r   - \r   \\ \r   | \r   / \r',
  'Name       Id         Version Available Source',
  '----------------------------------------------',
  'GitHub CLI GitHub.cli 2.106.1 2.107.0   winget',
  '',
].join('\n');

test('#933: buildUtilityUpdateAction emits winget upgrade (not winget install) for installed WinGet utilities', () => {
  for (const [spec, id] of [
    [RG_SPEC, 'BurntSushi.ripgrep.MSVC'],
    [GITLEAKS_SPEC, 'Gitleaks.Gitleaks'],
    [GH_SPEC, 'GitHub.cli'],
  ]) {
    assert.deepEqual(
      buildUtilityUpdateAction(spec, 'winget', { platform: 'win32' }),
      {
        cmd: 'winget',
        args: ['upgrade', '--id', id, '-e'],
        label: `winget upgrade --id ${id} -e`,
      },
      `${spec.id} must emit winget upgrade on Windows`
    );
    assert.equal(buildUtilityUpdateAction(spec, 'winget', { platform: 'darwin' }), null);
    assert.equal(buildUtilityUpdateAction(spec, 'winget', { platform: 'linux' }), null);
  }

  // Fresh standalone install still uses winget install, and uninstall still uses winget uninstall
  assert.deepEqual(resolveStandaloneUtilityInstallAction(GH_SPEC, { platform: 'win32' }), {
    cmd: 'winget',
    args: ['install', '--id', 'GitHub.cli', '-e'],
    label: 'winget install --id GitHub.cli -e',
  });
  assert.deepEqual(buildUtilityUninstallAction(GH_SPEC, 'winget', { platform: 'win32' }), {
    cmd: 'winget',
    args: ['uninstall', '--id', 'GitHub.cli', '-e'],
    label: 'winget uninstall --id GitHub.cli -e',
  });

  // Malicious / malformed WinGet install actions are rejected and never upgraded
  const badSpecs = [
    { installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli;calc', '-e'] } },
    { installWin: { cmd: 'winget', args: ['install', '--id', 'GitHub.cli', '-e', '--accept-source-agreements'] } },
    { installWin: { cmd: 'winget', args: ['upgrade', '--id', 'GitHub.cli', '-e'] } },
    { installWin: { cmd: 'winget', args: ['install', 'GitHub.cli'] } },
  ];
  for (const bad of badSpecs) {
    assert.equal(deriveWingetUpgradeAction(bad.installWin), null);
    assert.equal(extractValidatedWingetId(bad), null);
    assert.equal(buildUtilityUpdateAction(bad, 'winget', { platform: 'win32' }), null);
  }
});

test('#933: isDirectWingetUtilityPath and isWindowsMsiUtilityPath classify Windows paths safely', () => {
  assert.equal(isDirectWingetUtilityPath('C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Packages\\BurntSushi.ripgrep.MSVC_1\\rg.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files\\WinGet\\Packages\\Gitleaks.Gitleaks_1\\gitleaks.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files\\WinGet\\Links\\gitleaks.exe'), true);
  assert.equal(isDirectWingetUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe'), false);

  // MSI / Program Files / LocalAppData Programs matches on Windows
  assert.equal(isWindowsMsiUtilityPath('C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('C:\\Program Files (x86)\\Git\\cmd\\git.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('D:\\Program Files\\Go\\bin\\go.exe', { platform: 'win32' }), true);
  assert.equal(isWindowsMsiUtilityPath('C:\\Users\\Dev\\AppData\\Local\\Programs\\Git\\cmd\\git.exe', { platform: 'win32' }), true);
  assert.equal(
    isWindowsMsiUtilityPath('E:\\CustomApps\\GitHub CLI\\gh.exe', {
      platform: 'win32',
      env: { ProgramFiles: 'E:\\CustomApps' },
    }),
    true
  );

  // Rejects prefix collisions, non-Windows, UNC, WindowsApps, Windows system, Python Scripts, direct WinGet, other managers
  const nonMsi = [
    ['C:\\Program Files-Evil\\GitHub CLI\\gh.exe', { platform: 'win32' }],
    ['C:\\Windows\\System32\\curl.exe', { platform: 'win32' }],
    ['C:\\Program Files\\WindowsApps\\GitHub.cli\\gh.exe', { platform: 'win32' }],
    ['C:\\Users\\Dev\\AppData\\Local\\Programs\\Python\\Python312\\Scripts\\uv.exe', { platform: 'win32' }],
    ['C:\\Program Files\\nodejs\\node_modules\\.bin\\foo.cmd', { platform: 'win32' }],
    ['C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe', { platform: 'win32' }],
    ['C:\\Program Files\\WinGet\\Packages\\BurntSushi.ripgrep.MSVC_1\\rg.exe', { platform: 'win32' }],
    ['C:\\Users\\Dev\\bin\\gh.exe', { platform: 'win32' }],
    ['\\\\fileserver\\share\\Program Files\\GitHub CLI\\gh.exe', { platform: 'win32' }],
    ['C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'linux' }],
    ['C:\\Program Files\\GitHub CLI\\gh.exe', { platform: 'darwin' }],
    ['/usr/bin/gh', { platform: 'linux' }],
  ];
  for (const [p, opts] of nonMsi) {
    assert.equal(isWindowsMsiUtilityPath(p, opts), false, `must not treat ${p} as MSI path`);
  }
});

test('#933: parseWingetListHasPackageId matches exact token and rejects substrings or not-found output', () => {
  assert.equal(parseWingetListHasPackageId(WINGET_GH_OUTDATED_STDOUT, 'GitHub.cli'), true);
  assert.equal(parseWingetListHasPackageId('\x1b[32mGitHub.cli\x1b[0m 2.106.1', 'GitHub.cli'), true);
  assert.equal(parseWingetListHasPackageId('GitHub CLI  GitHub.cli.nightly  2.0.0  winget\n', 'GitHub.cli'), false);
  assert.equal(parseWingetListHasPackageId('No installed package found matching input criteria.\n', 'GitHub.cli'), false);
  assert.equal(parseWingetListHasPackageId('GitHub.cli', 'bad;id'), false);
});

test('#933: classifyUtilitySource + createWingetUtilityOwnerResolver detects WinGet-installed GitHub.cli in Program Files', () => {
  const calls = [];
  const resolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    runner: (cmd, args, opts) => {
      calls.push({ cmd, args, opts });
      return { ok: args[2] === 'GitHub.cli', stdout: args[2] === 'GitHub.cli' ? WINGET_GH_OUTDATED_STDOUT : '', stderr: '', timedOut: false, error: null };
    },
  });

  const ghPath = 'C:\\Program Files\\GitHub CLI\\gh.exe';
  const source = classifyUtilitySource(ghPath, 'C:\\Program Files\\GitHub CLI', true, null, {
    platform: 'win32',
    wingetId: extractValidatedWingetId(GH_SPEC),
    wingetOwnerResolver: resolver,
  });
  assert.equal(source, 'winget');
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].args, ['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']);
  assert.ok(!calls[0].args.some((a) => /accept/i.test(a)), 'never accepts WinGet agreements');
  assert.equal(calls[0].opts.shell, undefined);

  // Second query for the same ID reuses per-scan cache without spawning again
  assert.equal(
    classifyUtilitySource(ghPath, 'C:\\Program Files\\GitHub CLI', true, null, {
      platform: 'win32',
      wingetId: 'GitHub.cli',
      wingetOwnerResolver: resolver,
    }),
    'winget'
  );
  assert.equal(calls.length, 1);

  // Non-MSI path is never probed and stays PATH
  assert.equal(
    classifyUtilitySource('C:\\Users\\Dev\\bin\\gh.exe', 'C:\\Users\\Dev\\bin', true, null, {
      platform: 'win32',
      wingetId: 'GitHub.cli',
      wingetOwnerResolver: resolver,
    }),
    'PATH'
  );
  assert.equal(calls.length, 1);

  // Machine-scope WinGet Packages path is classified directly without probing
  assert.equal(
    classifyUtilitySource(
      'C:\\Program Files\\WinGet\\Packages\\Gitleaks.Gitleaks_1\\gitleaks.exe',
      'C:\\Program Files\\WinGet\\Packages\\Gitleaks.Gitleaks_1',
      true,
      null,
      { platform: 'win32', wingetId: 'Gitleaks.Gitleaks', wingetOwnerResolver: resolver }
    ),
    'winget'
  );
  assert.equal(calls.length, 1);

  // When WinGet does not report the package, Program Files binary stays PATH
  const notOwned = classifyUtilitySource('C:\\Program Files\\Git\\cmd\\git.exe', 'C:\\Program Files\\Git\\cmd', true, null, {
    platform: 'win32',
    wingetId: 'Git.Git',
    wingetOwnerResolver: resolver,
  });
  assert.equal(notOwned, 'PATH');
  assert.equal(calls.length, 2);

  // Timed-out sync probe is recorded in scan-local cache so one scan never retries it
  let timeoutCalls = 0;
  const timeoutResolver = createWingetUtilityOwnerResolver({
    platform: 'win32',
    env: {},
    timeoutMs: 2500,
    budgetMs: 1000,
    runner: (_cmd, _args, opts) => {
      timeoutCalls += 1;
      assert.ok(opts.timeoutMs <= 1000, 'sync probe timeout must stay within remaining scan budget');
      return { ok: false, stdout: '', stderr: '', timedOut: true, error: 'ETIMEDOUT' };
    },
  });
  assert.equal(timeoutResolver.isOwned('GitHub.cli', ghPath), false);
  assert.equal(timeoutResolver.isOwned('GitHub.cli', ghPath), false);
  assert.equal(timeoutCalls, 1);

  // Offline / cacheOnly / non-Windows resolvers never spawn
  let spawned = 0;
  for (const disabledOpts of [
    { platform: 'win32', offline: true },
    { platform: 'win32', cacheOnly: true },
    { platform: 'win32', probes: false },
    { platform: 'darwin' },
    { platform: 'linux' },
  ]) {
    const disabled = createWingetUtilityOwnerResolver({
      ...disabledOpts,
      env: {},
      runner: () => {
        spawned += 1;
        return { ok: true, stdout: WINGET_GH_OUTDATED_STDOUT };
      },
    });
    assert.equal(disabled.isOwned('GitHub.cli', ghPath), false);
  }
  assert.equal(spawned, 0);
});

test('#933: probeWingetUtilityPackageAsync and refineWingetUtilityOwnershipAsync upgrade util-gh rows safely', async () => {
  const calls = [];
  const runCapture = async (cmd, args, opts) => {
    calls.push({ cmd, args, opts });
    return { ok: args[2] === 'GitHub.cli', stdout: args[2] === 'GitHub.cli' ? WINGET_GH_OUTDATED_STDOUT : '', stderr: '' };
  };

  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'win32', env: {}, runCapture }), true);
  assert.equal(await probeWingetUtilityPackageAsync('Git.Git', { platform: 'win32', env: {}, runCapture }), false);
  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'linux', env: {}, runCapture }), false);
  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'win32', env: {}, offline: true, runCapture }), false);

  const ac = new AbortController();
  ac.abort();
  assert.equal(await probeWingetUtilityPackageAsync('GitHub.cli', { platform: 'win32', env: {}, signal: ac.signal, runCapture }), false);

  calls.length = 0;
  const rows = [
    {
      id: 'util-gh',
      installed: true,
      activePath: 'C:\\Program Files\\GitHub CLI\\gh.exe',
      activeDir: 'C:\\Program Files\\GitHub CLI',
      source: 'PATH',
      updateAction: null,
      updateWithheldReason: 'Managed by system package manager (Program Files) — update via your OS package manager.',
      updateGuidance: null,
    },
    {
      id: 'util-ripgrep',
      installed: true,
      activePath: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links\\rg.exe',
      activeDir: 'C:\\Users\\Dev\\AppData\\Local\\Microsoft\\WinGet\\Links',
      source: 'winget',
      updateAction: { cmd: 'winget', args: ['upgrade', '--id', 'BurntSushi.ripgrep.MSVC', '-e'], label: 'winget upgrade --id BurntSushi.ripgrep.MSVC -e' },
      updateWithheldReason: null,
      updateGuidance: null,
    },
    {
      id: 'util-gitleaks',
      installed: true,
      activePath: 'C:\\Program Files\\Gitleaks\\gitleaks.exe',
      activeDir: 'C:\\Program Files\\Gitleaks',
      source: 'PATH',
      updateAction: null,
      updateWithheldReason: 'withheld',
      updateGuidance: null,
    },
  ];

  await refineWingetUtilityOwnershipAsync(rows, [GH_SPEC, RG_SPEC, GITLEAKS_SPEC], {
    platform: 'win32',
    env: {},
    runCapture,
    isRowExcluded: (r) => r.id === 'util-gitleaks',
  });

  // Only util-gh was probed (util-ripgrep is already winget; util-gitleaks was excluded)
  assert.deepEqual(
    calls.map((c) => c.args),
    [['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']]
  );
  assert.equal(rows[0].source, 'winget');
  assert.deepEqual(rows[0].updateAction, {
    cmd: 'winget',
    args: ['upgrade', '--id', 'GitHub.cli', '-e'],
    label: 'winget upgrade --id GitHub.cli -e',
  });
  assert.equal(rows[0].updateWithheldReason, null);
  assert.equal(rows[0].updateGuidance, null);
  assert.equal(rows[2].source, 'PATH');
  assert.equal(rows[2].updateAction, null);
});

test('#933: scanInstalledUtilities and scanInstalledUtilitiesAsync end-to-end detect WinGet rg/gitleaks upgrades and MSI util-gh', async (t) => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-winget-933-'));
  t.after(() => fs.rmSync(tmpRoot, { recursive: true, force: true }));

  const wingetLinksDir = path.join(tmpRoot, 'AppData', 'Local', 'Microsoft', 'WinGet', 'Links');
  const pfDir = path.join(tmpRoot, 'Program Files');
  const ghDir = path.join(pfDir, 'GitHub CLI');
  fs.mkdirSync(wingetLinksDir, { recursive: true });
  fs.mkdirSync(ghDir, { recursive: true });

  const makeExe = (dir, name) => {
    const p = path.join(dir, IS_WIN ? `${name}.cmd` : name);
    fs.writeFileSync(p, IS_WIN ? `@echo off\r\necho ${name} 1.0.0\r\n` : `#!/bin/sh\necho "${name} 1.0.0"\n`, {
      encoding: 'utf8',
      mode: 0o755,
    });
    return p;
  };

  makeExe(wingetLinksDir, 'rg');
  makeExe(wingetLinksDir, 'gitleaks');
  makeExe(ghDir, 'gh');

  const registry = { utilities: [RG_SPEC, GITLEAKS_SPEC, GH_SPEC] };
  const pathEnv = [wingetLinksDir, ghDir].join(path.delimiter);
  const env = { ProgramFiles: pfDir, HOME: tmpRoot, USERPROFILE: tmpRoot };

  const syncCalls = [];
  const syncList = scanInstalledUtilities({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    skipCacheWrite: true,
    wingetProbeRunner: (cmd, args) => {
      syncCalls.push({ cmd, args });
      return { ok: args[2] === 'GitHub.cli', stdout: WINGET_GH_OUTDATED_STDOUT, stderr: '', timedOut: false, error: null };
    },
  });

  const asyncCalls = [];
  const asyncList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    skipCacheWrite: true,
    wingetRunCapture: async (cmd, args) => {
      asyncCalls.push({ cmd, args });
      return { ok: args[2] === 'GitHub.cli', stdout: WINGET_GH_OUTDATED_STDOUT, stderr: '' };
    },
  });

  for (const [label, list, calls] of [
    ['sync', syncList, syncCalls],
    ['async', asyncList, asyncCalls],
  ]) {
    assert.deepEqual(
      calls.map((c) => c.args),
      [['list', '--id', 'GitHub.cli', '-e', '--disable-interactivity']],
      `${label}: only Program Files MSI candidate should invoke winget list`
    );

    const rg = list.find((u) => u.id === 'util-ripgrep');
    const gitleaks = list.find((u) => u.id === 'util-gitleaks');
    const gh = list.find((u) => u.id === 'util-gh');

    assert.equal(rg?.source, 'winget', `${label}: rg source`);
    assert.deepEqual(rg?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'BurntSushi.ripgrep.MSVC', '-e'],
      label: 'winget upgrade --id BurntSushi.ripgrep.MSVC -e',
    });

    assert.equal(gitleaks?.source, 'winget', `${label}: gitleaks source`);
    assert.deepEqual(gitleaks?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'Gitleaks.Gitleaks', '-e'],
      label: 'winget upgrade --id Gitleaks.Gitleaks -e',
    });

    assert.equal(gh?.source, 'winget', `${label}: gh source`);
    assert.deepEqual(gh?.updateAction, {
      cmd: 'winget',
      args: ['upgrade', '--id', 'GitHub.cli', '-e'],
      label: 'winget upgrade --id GitHub.cli -e',
    });
    assert.equal(gh?.updateWithheldReason, null, `${label}: gh withheld reason cleared`);
  }

  // cacheOnly and offline modes never spawn winget
  let blockedCalls = 0;
  const cachedList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    cacheOnly: true,
    skipCacheWrite: true,
    wingetRunCapture: async () => {
      blockedCalls += 1;
      return { ok: true, stdout: WINGET_GH_OUTDATED_STDOUT };
    },
  });
  const offlineList = await scanInstalledUtilitiesAsync({
    registry,
    platform: 'win32',
    pathEnv,
    homeDir: tmpRoot,
    env,
    probeVersions: false,
    offline: true,
    skipCacheWrite: true,
    wingetRunCapture: async () => {
      blockedCalls += 1;
      return { ok: true, stdout: WINGET_GH_OUTDATED_STDOUT };
    },
  });
  assert.equal(blockedCalls, 0);
  assert.equal(cachedList.find((u) => u.id === 'util-gh')?.source, 'PATH');
  assert.equal(offlineList.find((u) => u.id === 'util-gh')?.source, 'PATH');
});
});

describe('winget-win-arm64-1019', () => {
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
});
