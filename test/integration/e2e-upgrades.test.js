import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { IS_WIN } from '../../src/platform.js';
import { buildFixArchAction, scanHostHarnesses, scanHostHarnessesFast } from '../../src/scanner.js';
import { runStreamingCommand } from '../../src/updater.js';
import { scanInstalledUtilitiesAsync } from '../../src/utilities.js';
import { getBinaryVersionSignature, getCachedBinaryVersion, readVersionCache } from '../../src/versions.js';
import {
  SMOKE_HARNESS_SPECS,
  SMOKE_UTILITY_SPECS,
  buildSmokeEnv,
  createStreamingLineCollector,
  evaluateUpgradeResult,
  formatSmokeSummaryMarkdown,
  formatSmokeSummaryText,
  isLiveExecutionAuthorized,
  isNodeEngineCompatible,
  parseCliArgs,
  parseHmStatusJson,
  resolveDownlevelGoVersion,
  resolveDownlevelNpmVersion,
  resolveLiveProbeCommand,
  runLiveSmoke,
  selectPlatformSmokeTargets,
  validatePostUpgradeTarget,
  validatePreflightTarget,
} from '../../scripts/e2e-upgrade-smoke.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function makeTempDir(prefix = 'hm-e2e-upg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

/**
 * Isolate `loadConfig()` and `version-cache.json` inside `cacheDir` for the duration of `fn`,
 * ensuring user `config.json` updateOverrides/ignoredHarnesses/pinnedVersions never affect hermetic scans.
 */
async function withIsolatedConfigDir(cacheDir, fn) {
  const prev = process.env.HM_CONFIG_DIR;
  process.env.HM_CONFIG_DIR = cacheDir;
  try {
    return await fn();
  } finally {
    if (prev === undefined) {
      delete process.env.HM_CONFIG_DIR;
    } else {
      process.env.HM_CONFIG_DIR = prev;
    }
  }
}

function posixSingleQuote(str) {
  return `'${String(str).replace(/'/g, "'\\''")}'`;
}

function buildIsolatedEnv(pathDirs, cacheDir, extraEnv = {}) {
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (IS_WIN && k.toLowerCase() === 'path') continue;
    if (!IS_WIN && k === 'PATH') continue;
    env[k] = v;
  }
  const nodeDir = path.dirname(process.execPath);
  const fullPathDirs = [...pathDirs, ...(pathDirs.includes(nodeDir) ? [] : [nodeDir])];
  if (IS_WIN) {
    env.Path = fullPathDirs.join(';');
    env.PATH = env.Path;
  } else {
    env.PATH = fullPathDirs.join(':');
  }
  env.HM_CONFIG_DIR = cacheDir;
  return { ...env, ...extraEnv };
}

/**
 * Create a cross-platform fake standalone executable (e.g. `uv`, `hermes`, `npm`).
 * - Windows: standard DIRECT_NODE_SHIM_RE `.cmd` -> `impl/<name>.mjs` (bypassing cmd.exe via resolveWindowsNpmNodeShim).
 * - POSIX: `#!/bin/sh` wrapper -> `exec <node> <impl.mjs> "$@"`.
 */
function createFakeStandaloneBinary(binDir, name, implSource) {
  const implDir = path.join(binDir, 'impl');
  fs.mkdirSync(implDir, { recursive: true });
  const implPath = path.join(implDir, `${name}.mjs`);
  fs.writeFileSync(implPath, implSource, 'utf8');

  if (IS_WIN) {
    const cmdPath = path.join(binDir, `${name}.cmd`);
    fs.writeFileSync(cmdPath, `@ECHO off\r\nnode "%~dp0\\impl\\${name}.mjs" %*\r\n`, 'utf8');
    return { activePath: cmdPath, implPath };
  }

  const wrapperPath = path.join(binDir, name);
  const wrapperBody = [
    '#!/bin/sh',
    `# hm-fake-bin:${name}:initial`,
    `exec ${posixSingleQuote(process.execPath)} ${posixSingleQuote(implPath)} "$@"`,
    '',
  ].join('\n');
  fs.writeFileSync(wrapperPath, wrapperBody, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(wrapperPath, 0o755);
  return { activePath: wrapperPath, implPath };
}

/**
 * Create a cross-platform fake global npm package (`@openai/codex`, `ccusage`, etc.)
 * laid out identically to real global npm installs so `scanner.js` and `utilities.js`
 * classify `source` as npm and derive real `updateAction` plans.
 */
function createFakeNpmPackage({ npmPrefix, pkgName, cmdName, initialVersion }) {
  const pkgDir = IS_WIN
    ? path.join(npmPrefix, 'node_modules', ...pkgName.split('/'))
    : path.join(npmPrefix, 'lib', 'node_modules', ...pkgName.split('/'));
  const binDir = IS_WIN ? npmPrefix : path.join(npmPrefix, 'bin');

  fs.mkdirSync(pkgDir, { recursive: true });
  fs.mkdirSync(binDir, { recursive: true });

  const pkgJsonPath = path.join(pkgDir, 'package.json');
  fs.writeFileSync(
    pkgJsonPath,
    JSON.stringify({ name: pkgName, version: initialVersion, type: 'module', bin: { [cmdName]: 'cli.js' } }, null, 2),
    'utf8'
  );

  const shebang = !IS_WIN && process.execPath.length < 110 ? `#!${process.execPath}` : '#!/usr/bin/env node';
  const cliPath = path.join(pkgDir, 'cli.js');
  const cliSrc = [
    shebang,
    'import fs from "node:fs";',
    'import path from "node:path";',
    'import { fileURLToPath } from "node:url";',
    'const dir = path.dirname(fileURLToPath(import.meta.url));',
    'const pkg = JSON.parse(fs.readFileSync(path.join(dir, "package.json"), "utf8"));',
    'const args = process.argv.slice(2);',
    'if (args.includes("--version") || args.includes("-v")) {',
    `  console.log(${JSON.stringify(cmdName)} + " " + pkg.version);`,
    '  process.exit(0);',
    '}',
    'console.log("ok");',
    '',
  ].join('\n');
  fs.writeFileSync(cliPath, cliSrc, { encoding: 'utf8', mode: 0o755 });
  if (!IS_WIN) fs.chmodSync(cliPath, 0o755);

  let activePath;
  if (IS_WIN) {
    activePath = path.join(binDir, `${cmdName}.cmd`);
    const relWin = path.join('node_modules', ...pkgName.split('/'), 'cli.js');
    fs.writeFileSync(activePath, `@ECHO off\r\nnode "%~dp0\\${relWin}" %*\r\n`, 'utf8');
  } else {
    activePath = path.join(binDir, cmdName);
    const relTarget = path.relative(binDir, cliPath);
    fs.symlinkSync(relTarget, activePath);
  }

  return { pkgDir, pkgJsonPath, cliPath, binDir, activePath };
}

/**
 * Create a fake `npm` shim that logs exact received argv JSONL and bumps target
 * fake npm packages when `install -g ... <pkg>@latest` is invoked (or fails cleanly
 * when `failWithCode` is configured).
 */
function createFakeNpmShim({ binDir, argvLogPath, packages, failWithCode = null, failMessage = '' }) {
  const impl = `
import fs from 'node:fs';

const ARGV_LOG = ${JSON.stringify(argvLogPath)};
const PACKAGES = ${JSON.stringify(packages)};
const FAIL_CODE = ${JSON.stringify(failWithCode)};
const FAIL_MSG = ${JSON.stringify(failMessage)};

const argv = process.argv.slice(2);
fs.appendFileSync(ARGV_LOG, JSON.stringify(argv) + '\\n', 'utf8');

if (typeof FAIL_CODE === 'number' && FAIL_CODE !== 0) {
  console.error(FAIL_MSG || 'ERR! simulated npm failure');
  process.exit(FAIL_CODE);
}

const specArg = [...argv].reverse().find((a) => !a.startsWith('-')) || '';
const pkgName = specArg.replace(/@[^@/]+$/, '');
const target = PACKAGES[pkgName];
if (!target) {
  console.error('Unknown fake npm package: ' + specArg);
  process.exit(1);
}

const pkg = JSON.parse(fs.readFileSync(target.pkgJsonPath, 'utf8'));
pkg.version = target.nextVersion;
fs.writeFileSync(target.pkgJsonPath, JSON.stringify(pkg, null, 2), 'utf8');

// Modify cli.js content + bump mtime on both cli.js and shim so binary signatures invalidate deterministically.
const existingCli = fs.readFileSync(target.cliPath, 'utf8');
fs.writeFileSync(target.cliPath, existingCli + '// upgraded-to-' + target.nextVersion + '\\n', 'utf8');
const futureSec = Math.floor(Date.now() / 1000) + 10;
try { fs.utimesSync(target.cliPath, futureSec, futureSec); } catch {}
try { fs.utimesSync(target.activePath, futureSec, futureSec); } catch {}

console.log('added 1 package (' + pkgName + '@' + target.nextVersion + ')');
process.exit(0);
`;
  return createFakeStandaloneBinary(binDir, 'npm', impl);
}

function readJsonl(filePath) {
  if (!fs.existsSync(filePath)) return [];
  return fs
    .readFileSync(filePath, 'utf8')
    .trim()
    .split(/\r?\n/)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
}

const UV_ONLY_REGISTRY = Object.freeze({
  utilities: [
    {
      id: 'util-uv',
      name: 'uv',
      vendor: 'Astral',
      category: 'Python Toolchain',
      checkCmd: 'uv',
      homepage: 'https://github.com/astral-sh/uv',
      worksWith: ['any'],
      description: 'Fast Python package and tool manager.',
    },
  ],
});

const CCUSAGE_ONLY_REGISTRY = Object.freeze({
  utilities: [
    {
      id: 'util-ccusage',
      name: 'ccusage',
      vendor: 'ryoppippi',
      category: 'Usage Analytics',
      checkCmd: 'ccusage',
      npmPkg: 'ccusage',
      homepage: 'https://github.com/ryoppippi/ccusage',
      worksWith: ['claude', 'codex', 'opencode'],
      description: 'Local token usage analytics CLI.',
      install: { label: 'npm install -g ccusage', cmd: 'npm', args: ['install', '-g', 'ccusage'] },
    },
  ],
});

// ============================================================================
// 1. Hermetic fake-binary upgrade E2E tests (runs inside `npm test` cross-OS)
// ============================================================================

test('e2e hermetic utility upgrade (uv self update) invalidates binaryVersions cache and advances version', async () => {
  const root = makeTempDir('hm-e2e-uv-');
  try {
    const fakeHome = path.join(root, 'home');
    const cacheDir = path.join(root, 'config');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const statePath = path.join(root, 'uv-state.json');
    const argvLogPath = path.join(root, 'uv-argv.jsonl');
    fs.writeFileSync(statePath, JSON.stringify({ version: '0.5.0' }), 'utf8');

    const uvWrapperPath = IS_WIN ? path.join(binDir, 'uv.cmd') : path.join(binDir, 'uv');
    const uvImplPath = path.join(binDir, 'impl', 'uv.mjs');
    const uvImpl = `
import fs from 'node:fs';

const STATE_PATH = ${JSON.stringify(statePath)};
const ARGV_LOG = ${JSON.stringify(argvLogPath)};
const WRAPPER_PATH = ${JSON.stringify(uvWrapperPath)};
const IMPL_PATH = ${JSON.stringify(uvImplPath)};
const IS_WIN = ${JSON.stringify(IS_WIN)};

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  const st = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  console.log('uv ' + st.version);
  process.exit(0);
}

fs.appendFileSync(ARGV_LOG, JSON.stringify(argv) + '\\n', 'utf8');
if (argv[0] === 'self' && argv[1] === 'update') {
  const nextVersion = '0.6.0';
  fs.writeFileSync(STATE_PATH, JSON.stringify({ version: nextVersion }), 'utf8');
  // Mutate the tracked binary file so (size, mtimeMs) changes and invalidates version-cache.json.
  const futureSec = Math.floor(Date.now() / 1000) + 10;
  if (IS_WIN) {
    fs.appendFileSync(IMPL_PATH, '// upgraded-to-' + nextVersion + '\\n', 'utf8');
    fs.utimesSync(IMPL_PATH, futureSec, futureSec);
    fs.utimesSync(WRAPPER_PATH, futureSec, futureSec);
  } else {
    const prev = fs.readFileSync(WRAPPER_PATH, 'utf8');
    fs.writeFileSync(WRAPPER_PATH, prev.replace('# hm-fake-bin:uv:initial', '# hm-fake-bin:uv:' + nextVersion + '-upgraded'), { mode: 0o755 });
    fs.chmodSync(WRAPPER_PATH, 0o755);
    fs.utimesSync(WRAPPER_PATH, futureSec, futureSec);
  }
  console.log('info: Successfully updated uv from 0.5.0 to ' + nextVersion);
  process.exit(0);
}

console.error('unexpected uv args: ' + argv.join(' '));
process.exit(1);
`;
    const uvBin = createFakeStandaloneBinary(binDir, 'uv', uvImpl);

    // Pre-upgrade scan populates version-cache.json binaryVersions with 0.5.0
    const beforeUtils = await scanInstalledUtilitiesAsync({
      registry: UV_ONLY_REGISTRY,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      onlyInstalled: true,
      versionTimeoutMs: 5000,
    });
    const beforeUv = beforeUtils.find((u) => u.id === 'util-uv');
    assert.ok(beforeUv, 'Expected util-uv to be detected');
    assert.equal(beforeUv.version, '0.5.0');

    const trackedBeforePath = IS_WIN ? uvBin.implPath : uvBin.activePath;
    const rawBeforeSig = getBinaryVersionSignature(trackedBeforePath);
    assert.ok(rawBeforeSig, 'Expected binary signature for fake uv');
    const cachedBefore = getCachedBinaryVersion(
      { path: uvBin.activePath, size: rawBeforeSig.size, mtimeMs: rawBeforeSig.mtimeMs },
      { cacheDir }
    );
    assert.equal(cachedBefore, '0.5.0', 'Expected version-cache.json binaryVersions to cache 0.5.0 before upgrade');

    // Run real src/updater.js streaming command runner
    const env = buildIsolatedEnv([binDir], cacheDir);
    const lines = [];
    const res = await runStreamingCommand('uv', ['self', 'update'], {
      env,
      onLine: (line, isErr) => lines.push({ line, isErr }),
    });
    assert.equal(res.ok, true, `Expected uv self update to succeed, got: ${JSON.stringify(res)}`);
    assert.equal(res.code, 0);
    assert.deepEqual(readJsonl(argvLogPath), [['self', 'update']]);
    assert.ok(lines.some((l) => l.line.includes('Successfully updated uv from 0.5.0 to 0.6.0')));

    // Post-upgrade re-scan with the SAME cacheDir must invalidate stale 0.5.0 and report 0.6.0
    const afterUtils = await scanInstalledUtilitiesAsync({
      registry: UV_ONLY_REGISTRY,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      onlyInstalled: true,
      versionTimeoutMs: 5000,
    });
    const afterUv = afterUtils.find((u) => u.id === 'util-uv');
    assert.ok(afterUv, 'Expected util-uv after upgrade');
    assert.equal(afterUv.version, '0.6.0', 'Post-upgrade re-scan must see new version 0.6.0, not cached 0.5.0');

    const rawAfterSig = getBinaryVersionSignature(trackedBeforePath);
    const cachedAfter = getCachedBinaryVersion(
      { path: uvBin.activePath, size: rawAfterSig.size, mtimeMs: rawAfterSig.mtimeMs },
      { cacheDir }
    );
    assert.equal(cachedAfter, '0.6.0', 'Expected version-cache.json binaryVersions to persist updated 0.6.0');
  } finally {
    cleanupDir(root);
  }
});

test('e2e hermetic npm utility upgrade (util-ccusage) runs hm updateAction and advances version', async () => {
  const root = makeTempDir('hm-e2e-npm-util-');
  try {
    const fakeHome = path.join(root, 'home');
    const fakeAppData = path.join(fakeHome, 'AppData', 'Roaming');
    const cacheDir = path.join(root, 'config');
    const fakeBinDir = path.join(root, 'bin');
    const npmPrefix = IS_WIN ? path.join(fakeAppData, 'npm') : path.join(fakeHome, '.npm-global');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    const ccusage = createFakeNpmPackage({
      npmPrefix,
      pkgName: 'ccusage',
      cmdName: 'ccusage',
      initialVersion: '1.0.0',
    });

    const npmArgvLog = path.join(root, 'npm-argv.jsonl');
    createFakeNpmShim({
      binDir: fakeBinDir,
      argvLogPath: npmArgvLog,
      packages: {
        ccusage: {
          pkgJsonPath: ccusage.pkgJsonPath,
          cliPath: ccusage.cliPath,
          activePath: ccusage.activePath,
          nextVersion: '1.1.0',
        },
      },
    });

    const scanPath = [ccusage.binDir, fakeBinDir].join(path.delimiter);
    const beforeUtils = await scanInstalledUtilitiesAsync({
      registry: CCUSAGE_ONLY_REGISTRY,
      pathEnv: scanPath,
      homeDir: fakeHome,
      appDataDir: fakeAppData,
      cacheDir,
      onlyInstalled: true,
      versionTimeoutMs: 5000,
    });
    const beforeCcusage = beforeUtils.find((u) => u.id === 'util-ccusage');
    assert.ok(beforeCcusage, 'Expected util-ccusage to be detected');
    assert.equal(beforeCcusage.source, 'npm');
    assert.equal(beforeCcusage.version, '1.0.0');
    assert.deepEqual(beforeCcusage.updateAction, {
      cmd: 'npm',
      args: ['install', '-g', 'ccusage@latest'],
      label: 'npm install -g ccusage@latest',
    });

    const env = buildIsolatedEnv([fakeBinDir, ccusage.binDir], cacheDir);
    const res = await runStreamingCommand(beforeCcusage.updateAction.cmd, beforeCcusage.updateAction.args, {
      env,
      onLine: () => {},
    });
    assert.equal(res.ok, true);
    assert.deepEqual(readJsonl(npmArgvLog), [['install', '-g', 'ccusage@latest']]);

    const afterUtils = await scanInstalledUtilitiesAsync({
      registry: CCUSAGE_ONLY_REGISTRY,
      pathEnv: scanPath,
      homeDir: fakeHome,
      appDataDir: fakeAppData,
      cacheDir,
      onlyInstalled: true,
      versionTimeoutMs: 5000,
    });
    const afterCcusage = afterUtils.find((u) => u.id === 'util-ccusage');
    assert.equal(afterCcusage.version, '1.1.0');
  } finally {
    cleanupDir(root);
  }
});

test('e2e hermetic npm harness upgrade (codex) + --cpu fixArchAction + version-cache.json invalidation', async () => {
  const root = makeTempDir('hm-e2e-codex-');
  try {
    const cacheDir = path.join(root, 'config');
    const fakeBinDir = path.join(root, 'bin');
    const npmPrefix = path.join(root, 'npm-prefix');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    const codexPkg = createFakeNpmPackage({
      npmPrefix,
      pkgName: '@openai/codex',
      cmdName: 'codex',
      initialVersion: '0.1.0',
    });

    const npmArgvLog = path.join(root, 'npm-argv.jsonl');
    createFakeNpmShim({
      binDir: fakeBinDir,
      argvLogPath: npmArgvLog,
      packages: {
        '@openai/codex': {
          pkgJsonPath: codexPkg.pkgJsonPath,
          cliPath: codexPkg.cliPath,
          activePath: codexPkg.activePath,
          nextVersion: '0.2.0',
        },
      },
    });

    const scanOpts = {
      cacheDir,
      disableHostDiscoveryRoots: true,
      discoveryRoots: {
        pathDirs: [codexPkg.binDir, fakeBinDir],
        knownBinDirs: [],
        npmPrefixDirs: [npmPrefix],
        artifactDirs: [],
      },
    };

    await withIsolatedConfigDir(cacheDir, async () => {
      // 1. Pre-upgrade scan detects codex at 0.1.0 with healthy live --version probe and writes installedById cache
      const beforeScan = await scanHostHarnesses(scanOpts);
      const beforeCodex = beforeScan.harnesses.find((h) => h.id === 'codex');
      assert.ok(beforeCodex?.installed, 'Expected codex to be detected as installed');
      assert.equal(beforeCodex.source, 'npm (@openai/codex)');
      assert.equal(beforeCodex.installedVersion, '0.1.0');
      assert.equal(beforeCodex.health, 'ok');
      assert.equal(beforeCodex.healthNote, null);
      const expectedUpdateArgs = beforeCodex.npmPrefix
        ? ['install', '-g', '--prefix', beforeCodex.npmPrefix, '@openai/codex@latest']
        : ['install', '-g', '@openai/codex@latest'];
      const expectedUpdatePrefixLabel = beforeCodex.npmPrefix
        ? ` --prefix ${/[\s"'`$\\;&|<>()?*[\]{}]/.test(beforeCodex.npmPrefix) ? `'${beforeCodex.npmPrefix.replace(/'/g, IS_WIN ? "''" : "'\\''")}'` : beforeCodex.npmPrefix}`
        : '';
      assert.deepEqual(beforeCodex.updateAction, {
        label: `npm install -g${expectedUpdatePrefixLabel} @openai/codex@latest`,
        cmd: 'npm',
        args: expectedUpdateArgs,
      });
      assert.equal(readVersionCache({ cacheDir }).installedById.codex?.installedVersion, '0.1.0');

      // 2. Execute real updateAction through src/updater.js runStreamingCommand
      const env = buildIsolatedEnv([fakeBinDir, codexPkg.binDir], cacheDir);
      const outputLines = [];
      const updRes = await runStreamingCommand(beforeCodex.updateAction.cmd, beforeCodex.updateAction.args, {
        cwd: beforeCodex.updateAction.cwd,
        env,
        onLine: (line) => outputLines.push(line),
      });
      assert.equal(updRes.ok, true, `Expected codex npm update to succeed, got: ${JSON.stringify(updRes)}`);
      assert.equal(updRes.code, 0);
      assert.ok(outputLines.some((l) => l.includes('@openai/codex@0.2.0')));

      // 3. Post-upgrade re-scan (both full and fast cache-backed) sees 0.2.0 and updates version-cache.json
      const afterScan = await scanHostHarnesses(scanOpts);
      const afterCodex = afterScan.harnesses.find((h) => h.id === 'codex');
      assert.equal(afterCodex.installedVersion, '0.2.0');
      assert.equal(afterCodex.health, 'ok');
      assert.equal(afterCodex.healthNote, null);
      assert.equal(readVersionCache({ cacheDir }).installedById.codex?.installedVersion, '0.2.0');

      const fastScan = await scanHostHarnessesFast(scanOpts);
      const fastCodex = fastScan.harnesses.find((h) => h.id === 'codex');
      assert.equal(fastCodex.installedVersion, '0.2.0');

      // 4. Verify arch-mismatch reinstall plan passes --cpu=<hostArch> (and --prefix when npmPrefix is detected) to npm
      const fixAction = buildFixArchAction(afterCodex, {
        mismatch: true,
        status: 'emulated',
        arch: 'x64',
        hostArch: 'arm64',
      });
      assert.ok(fixAction?.available && fixAction.cmd === 'npm');
      const expectedFixArgs = afterCodex.npmPrefix
        ? ['install', '-g', '--prefix', afterCodex.npmPrefix, '--cpu=arm64', '@openai/codex@latest']
        : ['install', '-g', '--cpu=arm64', '@openai/codex@latest'];
      assert.deepEqual(fixAction.args, expectedFixArgs);

      const archRes = await runStreamingCommand(fixAction.cmd, fixAction.args, {
        cwd: fixAction.cwd,
        env,
        onLine: () => {},
      });
      assert.equal(archRes.ok, true);

      assert.deepEqual(readJsonl(npmArgvLog), [
        expectedUpdateArgs,
        expectedFixArgs,
      ]);
    });
  } finally {
    cleanupDir(root);
  }
});

test('e2e hermetic native harness upgrade (hermes update) invalidates installedById cache', async () => {
  const root = makeTempDir('hm-e2e-hermes-');
  try {
    const cacheDir = path.join(root, 'config');
    const binDir = path.join(root, 'bin');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });

    const statePath = path.join(root, 'hermes-state.json');
    const argvLogPath = path.join(root, 'hermes-argv.jsonl');
    fs.writeFileSync(statePath, JSON.stringify({ version: '0.4.0' }), 'utf8');

    const wrapperPath = IS_WIN ? path.join(binDir, 'hermes.cmd') : path.join(binDir, 'hermes');
    const implPath = path.join(binDir, 'impl', 'hermes.mjs');
    const hermesImpl = `
import fs from 'node:fs';

const STATE_PATH = ${JSON.stringify(statePath)};
const ARGV_LOG = ${JSON.stringify(argvLogPath)};
const WRAPPER_PATH = ${JSON.stringify(wrapperPath)};
const IMPL_PATH = ${JSON.stringify(implPath)};
const IS_WIN = ${JSON.stringify(IS_WIN)};

const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  const st = JSON.parse(fs.readFileSync(STATE_PATH, 'utf8'));
  console.log('hermes ' + st.version);
  process.exit(0);
}
fs.appendFileSync(ARGV_LOG, JSON.stringify(argv) + '\\n', 'utf8');
if (argv[0] === 'update') {
  const nextVersion = '0.5.0';
  fs.writeFileSync(STATE_PATH, JSON.stringify({ version: nextVersion }), 'utf8');
  const futureSec = Math.floor(Date.now() / 1000) + 10;
  if (IS_WIN) {
    fs.appendFileSync(IMPL_PATH, '// upgraded-to-' + nextVersion + '\\n', 'utf8');
    fs.utimesSync(IMPL_PATH, futureSec, futureSec);
    fs.utimesSync(WRAPPER_PATH, futureSec, futureSec);
  } else {
    const prev = fs.readFileSync(WRAPPER_PATH, 'utf8');
    fs.writeFileSync(WRAPPER_PATH, prev.replace('# hm-fake-bin:hermes:initial', '# hm-fake-bin:hermes:' + nextVersion + '-upgraded'), { mode: 0o755 });
    fs.chmodSync(WRAPPER_PATH, 0o755);
    fs.utimesSync(WRAPPER_PATH, futureSec, futureSec);
  }
  console.log('Hermes updated to ' + nextVersion);
  process.exit(0);
}
process.exit(1);
`;
    createFakeStandaloneBinary(binDir, 'hermes', hermesImpl);

    const scanOpts = {
      cacheDir,
      disableHostDiscoveryRoots: true,
      discoveryRoots: { pathDirs: [binDir], knownBinDirs: [], npmPrefixDirs: [], artifactDirs: [] },
    };

    await withIsolatedConfigDir(cacheDir, async () => {
      const beforeScan = await scanHostHarnesses(scanOpts);
      const beforeHermes = beforeScan.harnesses.find((h) => h.id === 'hermes');
      assert.equal(beforeHermes.installed, true);
      assert.equal(beforeHermes.installedVersion, '0.4.0');
      assert.deepEqual(beforeHermes.updateAction, { label: 'hermes update', cmd: 'hermes', args: ['update'] });
      assert.equal(readVersionCache({ cacheDir }).installedById.hermes?.installedVersion, '0.4.0');

      const env = buildIsolatedEnv([binDir], cacheDir);
      const res = await runStreamingCommand(beforeHermes.updateAction.cmd, beforeHermes.updateAction.args, {
        env,
        onLine: () => {},
      });
      assert.equal(res.ok, true);
      assert.deepEqual(readJsonl(argvLogPath), [['update']]);

      const afterScan = await scanHostHarnesses(scanOpts);
      const afterHermes = afterScan.harnesses.find((h) => h.id === 'hermes');
      assert.equal(afterHermes.installedVersion, '0.5.0');
      assert.equal(readVersionCache({ cacheDir }).installedById.hermes?.installedVersion, '0.5.0');
    });
  } finally {
    cleanupDir(root);
  }
});

test('e2e hermetic upgrade failures surface non-zero exit code and leave reported versions unchanged', async () => {
  const root = makeTempDir('hm-e2e-fail-');
  try {
    const fakeHome = path.join(root, 'home');
    const cacheDir = path.join(root, 'config');
    const fakeBinDir = path.join(root, 'bin');
    const npmPrefix = path.join(root, 'npm-prefix');
    fs.mkdirSync(fakeHome, { recursive: true });
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(fakeBinDir, { recursive: true });

    // Failing harness upgrade (npm exits 42)
    const codexPkg = createFakeNpmPackage({
      npmPrefix,
      pkgName: '@openai/codex',
      cmdName: 'codex',
      initialVersion: '0.1.0',
    });
    const npmArgvLog = path.join(root, 'npm-argv.jsonl');
    createFakeNpmShim({
      binDir: fakeBinDir,
      argvLogPath: npmArgvLog,
      packages: {},
      failWithCode: 42,
      failMessage: 'ERR! E503 simulated registry outage',
    });

    // Failing utility upgrade (uv self update exits 2)
    const uvImpl = `
const argv = process.argv.slice(2);
if (argv.includes('--version')) {
  console.log('uv 0.5.0');
  process.exit(0);
}
console.error('error: failed to download uv release archive');
process.exit(2);
`;
    createFakeStandaloneBinary(fakeBinDir, 'uv', uvImpl);

    const scanOpts = {
      cacheDir,
      disableHostDiscoveryRoots: true,
      discoveryRoots: {
        pathDirs: [codexPkg.binDir, fakeBinDir],
        knownBinDirs: [],
        npmPrefixDirs: [npmPrefix],
        artifactDirs: [],
      },
    };

    await withIsolatedConfigDir(cacheDir, async () => {
      const beforeScan = await scanHostHarnesses(scanOpts);
      const beforeCodex = beforeScan.harnesses.find((h) => h.id === 'codex');
      assert.equal(beforeCodex.installedVersion, '0.1.0');
      const expectedFailUpdateArgs = beforeCodex.npmPrefix
        ? ['install', '-g', '--prefix', beforeCodex.npmPrefix, '@openai/codex@latest']
        : ['install', '-g', '@openai/codex@latest'];
      const expectedFailPrefixLabel = beforeCodex.npmPrefix
        ? ` --prefix ${/[\s"'`$\\;&|<>()?*[\]{}]/.test(beforeCodex.npmPrefix) ? `'${beforeCodex.npmPrefix.replace(/'/g, IS_WIN ? "''" : "'\\''")}'` : beforeCodex.npmPrefix}`
        : '';
      assert.deepEqual(beforeCodex.updateAction, {
        label: `npm install -g${expectedFailPrefixLabel} @openai/codex@latest`,
        cmd: 'npm',
        args: expectedFailUpdateArgs,
      });

      const env = buildIsolatedEnv([fakeBinDir, codexPkg.binDir], cacheDir);
      const harnessErrors = [];
      const harnessRes = await runStreamingCommand(beforeCodex.updateAction.cmd, beforeCodex.updateAction.args, {
        env,
        onLine: (line, isErr) => {
          if (isErr) harnessErrors.push(line);
        },
      });
      assert.equal(harnessRes.ok, false);
      assert.equal(harnessRes.code, 42);
      assert.equal(harnessRes.cancelled, false);
      assert.ok(harnessErrors.some((l) => l.includes('simulated registry outage')));

      const afterScan = await scanHostHarnesses(scanOpts);
      assert.equal(afterScan.harnesses.find((h) => h.id === 'codex').installedVersion, '0.1.0');

      const utilErrors = [];
      const utilRes = await runStreamingCommand('uv', ['self', 'update'], {
        env,
        onLine: (line, isErr) => {
          if (isErr) utilErrors.push(line);
        },
      });
      assert.equal(utilRes.ok, false);
      assert.equal(utilRes.code, 2);
      assert.ok(utilErrors.some((l) => l.includes('failed to download uv release archive')));

      const afterUtils = await scanInstalledUtilitiesAsync({
        registry: UV_ONLY_REGISTRY,
        pathEnv: fakeBinDir,
        homeDir: fakeHome,
        cacheDir,
        onlyInstalled: true,
        versionTimeoutMs: 5000,
      });
      assert.equal(afterUtils.find((u) => u.id === 'util-uv')?.version, '0.5.0');
    });
  } finally {
    cleanupDir(root);
  }
});

// ============================================================================
// 2. Unit tests for scripts/e2e-upgrade-smoke.mjs helpers & workflow contract
// ============================================================================

test('resolveDownlevelNpmVersion selects stable non-deprecated Node-compatible version and never falls back to incompatible builds', () => {
  const packument = {
    'dist-tags': { latest: '1.5.0' },
    versions: {
      '1.0.0': { engines: { node: '>=18' } },
      '1.1.0': { engines: { node: '>=20' } },
      '1.2.0': { engines: { node: '>=20' } },
      '1.3.0': { deprecated: 'broken build', engines: { node: '>=20' } },
      '1.4.0-beta.1': { engines: { node: '>=20' } },
      '1.4.0': { engines: { node: '>=20 <23 || >=24' } },
      '1.4.1': { engines: { node: '^24.0.0' } },
      '1.4.2': { engines: { node: '>=22.19.0' } },
      '1.5.0': { engines: { node: '>=20' } },
      '2.0.0-alpha.1': { engines: { node: '>=20' } },
    },
  };

  // On Node 22.14.0: 1.4.1 (^24.0.0) and 1.4.2 (>=22.19.0) are excluded; eligible older: 1.0.0, 1.1.0, 1.2.0, 1.4.0
  assert.deepEqual(resolveDownlevelNpmVersion(packument, { stepsBack: 2, currentNodeVersion: '22.14.0' }), {
    latest: '1.5.0',
    target: '1.2.0',
  });
  assert.deepEqual(resolveDownlevelNpmVersion(packument, { stepsBack: 10, currentNodeVersion: '22.14.0' }), {
    latest: '1.5.0',
    target: '1.0.0',
  });
  // Never falls back when all older versions require Node >= 24
  assert.equal(
    resolveDownlevelNpmVersion(
      {
        'dist-tags': { latest: '2.0.0' },
        versions: {
          '1.9.0': { engines: { node: '>=24.0.0' } },
          '1.9.1': { engines: { node: '^24.0.0' } },
          '2.0.0': { engines: { node: '>=20' } },
        },
      },
      { currentNodeVersion: '22.20.0' }
    ),
    null
  );
  // Returns null if latest itself is incompatible with current Node
  assert.equal(
    resolveDownlevelNpmVersion(
      {
        'dist-tags': { latest: '2.0.0' },
        versions: {
          '1.9.0': { engines: { node: '>=20' } },
          '2.0.0': { engines: { node: '>=24' } },
        },
      },
      { currentNodeVersion: '22.20.0' }
    ),
    null
  );
  assert.equal(isNodeEngineCompatible({ engines: { node: '^22.19.0' } }, '22.20.0'), true);
  assert.equal(isNodeEngineCompatible({ engines: { node: '^22.19.0' } }, '22.18.0'), false);
  assert.equal(isNodeEngineCompatible({ engines: { node: '^24.0.0' } }, '22.20.0'), false);
  assert.equal(isNodeEngineCompatible({ engines: { node: '20 - 22' } }, '22.14.0'), true);
  assert.equal(isNodeEngineCompatible({ engines: { node: '18.0.0 - 20.19.0' } }, '22.14.0'), false);
  assert.equal(isNodeEngineCompatible({ engines: { node: '>=20.0.0-0' } }, '22.1.0'), true);
  assert.equal(isNodeEngineCompatible({ engines: { node: 'unrecognized-range!' } }, '22.20.0'), false);
  assert.equal(
    resolveDownlevelNpmVersion({ 'dist-tags': { latest: '1.0.0' }, versions: { '1.0.0': {} } }),
    null
  );
  assert.equal(resolveDownlevelNpmVersion(null), null);
});

test('resolveDownlevelGoVersion selects stable downlevel Go module tag from unsorted proxy list', () => {
  const listText = [
    'v4.50.0',
    'v4.54.3',
    'v4.54.1',
    'v4.54.2-rc.1',
    'v4.54.2',
    'v4.53.6',
  ].join('\n');

  assert.deepEqual(resolveDownlevelGoVersion(listText, { latestVersion: 'v4.54.3', stepsBack: 2 }), {
    latest: '4.54.3',
    target: '4.54.1',
  });
  assert.deepEqual(resolveDownlevelGoVersion(listText, { stepsBack: 1 }), {
    latest: '4.54.3',
    target: '4.54.2',
  });
  assert.equal(resolveDownlevelGoVersion('v4.54.3\n'), null);
  assert.equal(resolveDownlevelGoVersion(''), null);
});

test('selectPlatformSmokeTargets covers live npm harnesses + npm/Go utilities with zero permanent skips and excludes agy/LSPs/skills/MCPs', () => {
  const expectedHarnesses = ['claude', 'codex', 'opencode', 'pi'];
  assert.deepEqual(
    SMOKE_HARNESS_SPECS.map((s) => s.id),
    expectedHarnesses
  );
  assert.ok(!SMOKE_HARNESS_SPECS.some((s) => s.id === 'agy'), 'agy auto-updates and must not be an upgrade smoke target');
  assert.ok(SMOKE_UTILITY_SPECS.every((s) => s.kind === 'utility'));

  for (const platform of ['linux', 'darwin', 'win32']) {
    const plan = selectPlatformSmokeTargets(platform);
    assert.deepEqual(
      plan.liveHarnesses.map((h) => h.id),
      ['claude', 'codex', 'opencode', 'pi']
    );
    assert.deepEqual(plan.skippedHarnesses, []);
    assert.deepEqual(
      plan.liveUtilities.map((u) => u.id),
      ['util-ccusage', 'util-repomix', 'util-yq']
    );
    assert.deepEqual(plan.skippedUtilities, []);
  }

  const subset = selectPlatformSmokeTargets('linux', { onlyIds: ['codex', 'util-yq'] });
  assert.deepEqual(subset.liveHarnesses.map((h) => h.id), ['codex']);
  assert.deepEqual(subset.liveUtilities.map((u) => u.id), ['util-yq']);
  assert.equal(subset.skippedHarnesses.length, 0);

  assert.throws(() => selectPlatformSmokeTargets('linux', { onlyIds: ['agy'] }), /Unknown smoke target ID/);
  assert.throws(() => selectPlatformSmokeTargets('linux', { onlyIds: ['lsp-typescript'] }), /Unknown smoke target ID/);
});

test('parseHmStatusJson validates structure and builds id maps cleanly', () => {
  const payload = JSON.stringify({
    harnesses: [{ id: 'codex', installed: true, installedVersion: '0.170.0' }],
    utilities: [{ id: 'util-ccusage', installed: true, version: '20.0.50' }],
  });
  const parsed = parseHmStatusJson(payload);
  assert.equal(parsed.harnessesById.get('codex')?.installedVersion, '0.170.0');
  assert.equal(parsed.utilitiesById.get('util-ccusage')?.version, '20.0.50');

  assert.throws(() => parseHmStatusJson(''), /empty stdout/);
  assert.throws(() => parseHmStatusJson('{not-json'), /Failed to parse/);
  assert.throws(() => parseHmStatusJson(JSON.stringify({ harnesses: [] })), /missing required/);
});

test('validatePreflightTarget blocks shadowing native installs, wrong packages, and version mismatches before updating', () => {
  const claudeSpec = SMOKE_HARNESS_SPECS.find((s) => s.id === 'claude');
  const ccusageSpec = SMOKE_UTILITY_SPECS.find((s) => s.id === 'util-ccusage');

  const okHarness = validatePreflightTarget(
    {
      id: 'claude',
      installed: true,
      installedVersion: '2.1.334',
      source: 'npm (@anthropic-ai/claude-code)',
      npmPackage: '@anthropic-ai/claude-code',
      health: 'ok',
      activePath: '/opt/node/bin/claude',
      updateAction: { cmd: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code@latest'] },
    },
    claudeSpec,
    '2.1.334'
  );
  assert.equal(okHarness.ok, true);

  // Native install shadowing npm on PATH must be rejected before running `claude update`
  const nativeShadow = validatePreflightTarget(
    {
      id: 'claude',
      installed: true,
      installedVersion: '2.1.334',
      source: 'native (~/.local/bin)',
      npmPackage: null,
      health: 'ok',
      activePath: '/home/runner/.local/bin/claude',
      updateAction: { cmd: 'claude', args: ['update'] },
    },
    claudeSpec,
    '2.1.334'
  );
  assert.equal(nativeShadow.ok, false);
  assert.match(nativeShadow.reason, /source mismatch/i);

  const wrongVersion = validatePreflightTarget(
    {
      id: 'claude',
      installed: true,
      installedVersion: '2.1.337',
      source: 'npm (@anthropic-ai/claude-code)',
      npmPackage: '@anthropic-ai/claude-code',
      health: 'ok',
      activePath: '/opt/node/bin/claude',
      updateAction: { cmd: 'npm', args: ['install', '-g', '@anthropic-ai/claude-code@latest'] },
    },
    claudeSpec,
    '2.1.334'
  );
  assert.equal(wrongVersion.ok, false);
  assert.match(wrongVersion.reason, /version mismatch/i);

  const okUtil = validatePreflightTarget(
    {
      id: 'util-ccusage',
      installed: true,
      version: '20.0.51',
      source: 'npm',
      npmPkg: 'ccusage',
      activePath: '/opt/node/bin/ccusage',
      updateAction: { cmd: 'npm', args: ['install', '-g', 'ccusage@latest'] },
    },
    ccusageSpec,
    '20.0.51'
  );
  assert.equal(okUtil.ok, true);

  const yqSpec = SMOKE_UTILITY_SPECS.find((s) => s.id === 'util-yq');
  const okGoUtil = validatePreflightTarget(
    {
      id: 'util-yq',
      installed: true,
      version: '4.54.1',
      source: 'go',
      activePath: '/home/runner/go/bin/yq',
      updateAction: { cmd: 'go', args: ['install', 'github.com/mikefarah/yq/v4@latest'] },
    },
    yqSpec,
    '4.54.1'
  );
  assert.equal(okGoUtil.ok, true);

  const shadowedGoUtil = validatePreflightTarget(
    {
      id: 'util-yq',
      installed: true,
      version: '4.54.1',
      source: 'PATH',
      activePath: '/usr/bin/yq',
      updateAction: null,
    },
    yqSpec,
    '4.54.1'
  );
  assert.equal(shadowedGoUtil.ok, false);
  assert.match(shadowedGoUtil.reason, /source mismatch/i);

  assert.equal(
    validatePostUpgradeTarget(
      { id: 'util-yq', installed: true, source: 'go', activePath: '/home/runner/go/bin/yq' },
      { activePath: '/home/runner/go/bin/yq' },
      yqSpec,
      'linux'
    ).ok,
    true
  );
  assert.equal(
    validatePostUpgradeTarget(
      { id: 'util-yq', installed: true, source: 'PATH', activePath: '/usr/bin/yq' },
      { activePath: '/home/runner/go/bin/yq' },
      yqSpec,
      'linux'
    ).ok,
    false
  );

  // Post-upgrade target must stay in the same npm package & install prefix
  assert.equal(
    validatePostUpgradeTarget(
      { id: 'claude', installed: true, source: 'npm (@anthropic-ai/claude-code)', npmPackage: '@anthropic-ai/claude-code', health: 'ok', activePath: '/opt/node/bin/claude' },
      { activePath: '/opt/node/bin/claude' },
      claudeSpec,
      'linux'
    ).ok,
    true
  );
  const shiftedInstall = validatePostUpgradeTarget(
    { id: 'claude', installed: true, source: 'npm (@anthropic-ai/claude-code)', npmPackage: '@anthropic-ai/claude-code', health: 'ok', activePath: '/usr/local/bin/claude' },
    { activePath: '/opt/node/bin/claude' },
    claudeSpec,
    'linux'
  );
  assert.equal(shiftedInstall.ok, false);
  assert.match(shiftedInstall.reason, /shifted from/i);
});

test('smoke runner safety guards: global prefix opt-in, empty live target rejection, partial line replacement, and .ps1 probe invocation', async () => {
  assert.equal(isLiveExecutionAuthorized({}, {}), false);
  assert.equal(isLiveExecutionAuthorized({}, { GITHUB_ACTIONS: 'true' }), false);
  assert.equal(isLiveExecutionAuthorized({ allowLive: true }, {}), true);
  assert.equal(isLiveExecutionAuthorized({}, { HM_E2E_ALLOW_LIVE: '1' }), true);

  await assert.rejects(
    () => runLiveSmoke({ dryRun: false, allowLive: false, env: { GITHUB_ACTIONS: 'true' } }),
    /Refusing to mutate the global npm prefix/i
  );
  await assert.rejects(
    () => runLiveSmoke({ dryRun: false, allowLive: true, platform: 'freebsd', env: {} }),
    /No live upgrade targets selected/i
  );

  // buildSmokeEnv sets GOBIN and prepends ~/go/bin ahead of system PATH so Go utilities shadow preinstalled binaries
  const linuxSmokeEnv = buildSmokeEnv('/tmp/hm-cfg', { PATH: '/usr/bin:/bin' }, 'linux', { homeDir: '/tmp/hm-home' });
  assert.equal(linuxSmokeEnv.GOBIN, '/tmp/hm-home/go/bin');
  assert.equal(linuxSmokeEnv.HM_NO_AUTO_BACKUP, '1');
  assert.equal(linuxSmokeEnv.PATH.split(':')[0], '/tmp/hm-home/go/bin');

  // Partial streaming line replacement preserves final completed semver instead of truncated prefix
  const collector = createStreamingLineCollector();
  collector.onLine('$ /opt/node/bin/codex --version', false, { replace: false });
  collector.onLine('codex 1.2.3', false, { replace: false });
  collector.onLine('codex 1.2.34', false, { replace: true });
  assert.equal(collector.getCombinedText(), 'codex 1.2.34');

  // Dry-run summary counts planned targets separately from passed targets
  const dryReport = {
    ok: true,
    dryRun: true,
    platform: 'linux',
    nodeVersion: '22.14.0',
    plannedCount: 2,
    passedCount: 0,
    failedCount: 0,
    skippedCount: 1,
    rows: [],
  };
  assert.match(formatSmokeSummaryText(dryReport), /Verdict: PLAN \(2 planned, 1 skipped\)/);
  assert.match(formatSmokeSummaryMarkdown(dryReport), /\*\*Verdict:\*\* PLAN \(2 planned, 1 skipped\)/);

  // Non-ps1 returns direct command; .ps1 on Windows uses PowerShell -File
  assert.deepEqual(resolveLiveProbeCommand('/opt/node/bin/codex', {}, 'linux'), {
    cmd: '/opt/node/bin/codex',
    args: ['--version'],
  });
  if (IS_WIN) {
    const psCmd = resolveLiveProbeCommand('C:\\Users\\demo\\AppData\\Roaming\\npm\\ccusage.ps1', process.env, 'win32');
    assert.ok(psCmd && path.win32.isAbsolute(psCmd.cmd));
    assert.ok(psCmd.args.includes('-File') && psCmd.args.includes('--version'));
  }
});

test('evaluateUpgradeResult enforces strict semver advancement, resolved latest reach, and live executable probe', () => {
  const pass = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: 'v0.170.0',
    afterVersion: '0.174.0',
    expectedDownlevel: '0.170.0',
    expectedLatest: '0.174.0',
    liveProbeVersion: '0.174.0',
  });
  assert.equal(pass.ok, true);
  assert.equal(pass.beforeVersion, '0.170.0');
  assert.equal(pass.afterVersion, '0.174.0');

  // Allows newer than resolved latest if registry published a newer version mid-run
  const passNewer = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: '0.170.0',
    afterVersion: '0.175.0',
    expectedDownlevel: '0.170.0',
    expectedLatest: '0.174.0',
    liveProbeVersion: '0.175.0',
  });
  assert.equal(passNewer.ok, true);

  // Rejects incomplete upgrade that stops below resolved latest
  const incomplete = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: '1.0.0',
    afterVersion: '1.0.1',
    expectedDownlevel: '1.0.0',
    expectedLatest: '1.0.3',
    liveProbeVersion: '1.0.1',
  });
  assert.equal(incomplete.ok, false);
  assert.match(incomplete.reason, /incomplete upgrade/i);

  // Rejects broken executable whose `--version` probe fails even if package.json advanced
  const brokenExec = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: '0.170.0',
    afterVersion: '0.174.0',
    expectedDownlevel: '0.170.0',
    expectedLatest: '0.174.0',
    liveProbeVersion: null,
  });
  assert.equal(brokenExec.ok, false);
  assert.match(brokenExec.reason, /--version.*failed/i);

  const unchanged = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: '0.174.0',
    afterVersion: '0.174.0',
  });
  assert.equal(unchanged.ok, false);
  assert.match(unchanged.reason, /did not advance/i);

  const downgrade = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: '0.174.0',
    afterVersion: '0.170.0',
  });
  assert.equal(downgrade.ok, false);

  const wrongStart = evaluateUpgradeResult({
    id: 'codex',
    kind: 'harness',
    beforeVersion: '0.173.0',
    afterVersion: '0.174.0',
    expectedDownlevel: '0.170.0',
  });
  assert.equal(wrongStart.ok, false);
  assert.match(wrongStart.reason, /did not match installed downlevel target/i);

  const missingAfter = evaluateUpgradeResult({
    id: 'util-ccusage',
    kind: 'utility',
    beforeVersion: '20.0.50',
    afterVersion: null,
  });
  assert.equal(missingAfter.ok, false);
});

test('parseCliArgs and summary formatters handle dry-run, filtering, strict option validation, and markdown escaping', () => {
  const parsed = parseCliArgs(['--dry-run', '--offline', '--only', 'claude,util-ccusage']);
  assert.equal(parsed.dryRun, true);
  assert.equal(parsed.offline, true);
  assert.deepEqual(parsed.onlyIds, ['claude', 'util-ccusage']);
  assert.throws(() => parseCliArgs(['--offline']), /only be used together with `--dry-run`/);
  assert.throws(() => parseCliArgs(['--offline', '--only=codex']), /only be used together with `--dry-run`/);
  assert.throws(() => parseCliArgs(['--bogus']), /Unknown option/);
  assert.throws(() => parseCliArgs(['--only']), /requires a comma-separated/);
  assert.throws(() => parseCliArgs(['--only', ',']), /at least one non-empty target ID/);
  assert.throws(() => parseCliArgs(['--only', ' ']), /at least one non-empty target ID/);
  assert.throws(() => parseCliArgs(['--only=,']), /at least one non-empty target ID/);
  assert.throws(() => selectPlatformSmokeTargets('linux', { onlyIds: [] }), /at least one target ID/);

  const report = {
    ok: true,
    dryRun: false,
    platform: 'linux',
    nodeVersion: '22.14.0',
    passedCount: 1,
    failedCount: 0,
    skippedCount: 1,
    rows: [
      { kind: 'harness', id: 'codex', status: 'PASS', beforeVersion: '0.170.0', afterVersion: '0.174.0', note: 'npm install -g @openai/codex@latest' },
      { kind: 'utility', id: 'util-yq', status: 'SKIP', beforeVersion: null, afterVersion: null, note: 'Unsupported | no CLI update' },
    ],
  };
  const text = formatSmokeSummaryText(report);
  assert.match(text, /Verdict: PASS \(1 passed, 0 failed, 1 skipped\)/);
  assert.match(text, /codex/);

  const md = formatSmokeSummaryMarkdown(report);
  assert.match(md, /\| harness \| `codex` \| \*\*PASS\*\* \| `0\.170\.0` \| `0\.174\.0` \|/);
  assert.match(md, /Unsupported \\\| no CLI update/);
});

test('e2e-upgrades.yml workflow enforces workflow_dispatch-only trigger, least privilege, and pinned actions', () => {
  const workflowPath = path.join(REPO_ROOT, '.github', 'workflows', 'e2e-upgrades.yml');
  const yml = fs.readFileSync(workflowPath, 'utf8');

  assert.match(yml, /^on:\s*\r?\n\s+workflow_dispatch:/m, 'Must trigger on workflow_dispatch');
  assert.doesNotMatch(yml, /^\s+(?:push|pull_request|pull_request_target|schedule):/m, 'Must NEVER trigger on push/PR/schedule');
  assert.match(yml, /^permissions:\s*\r?\n\s+contents:\s*read\b/m, 'Must declare least-privilege contents: read');
  assert.match(yml, /actions\/checkout@[0-9a-f]{40} # v7\./, 'Must pin actions/checkout v7 by SHA');
  assert.match(yml, /persist-credentials:\s*false\b/, 'Must set persist-credentials: false');
  assert.match(yml, /actions\/setup-node@[0-9a-f]{40} # v7\./, 'Must pin actions/setup-node v7 by SHA');
  assert.match(yml, /actions\/setup-go@[0-9a-f]{40} # v7\./, 'Must pin actions/setup-go v7 by SHA');
  assert.match(yml, /fail-fast:\s*false\b/);
  assert.match(yml, /timeout-minutes:\s*30\b/);
  assert.match(yml, /ubuntu-latest/);
  assert.match(yml, /macos-latest/);
  assert.match(yml, /windows-latest/);
});
