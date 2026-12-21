import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as nodeModule from 'node:module';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { IS_WIN } from '../../src/platform.js';
import {
  getVersionCachePath,
  readVersionCache,
  writeVersionCache,
  getBinaryVersionSignature,
  getCachedBinaryVersion,
  recordBinaryVersionCache,
  recordInstalledVersionCache,
} from '../../src/versions.js';
import { scanInstalledUtilities, scanInstalledUtilitiesAsync } from '../../src/utilities.js';
import { scanLsps, probeLspVersionsAsync } from '../../src/ecosystem.js';
import { runTui, buildFrameDiffPayload } from '../../src/tui.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempDir(prefix = 'hm-perf-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function createFakeBinary(dir, name, content = '#!/bin/sh\necho 1.0.0\n') {
  fs.mkdirSync(dir, { recursive: true });
  const fileName = IS_WIN && !/\.(?:exe|cmd|bat)$/i.test(name) ? `${name}.cmd` : name;
  const filePath = path.join(dir, fileName);
  fs.writeFileSync(filePath, content, 'utf8');
  if (!IS_WIN) {
    fs.chmodSync(filePath, 0o755);
  }
  return filePath;
}

function createMockSpawnEmitter(outputText, exitCode = 0) {
  const child = new EventEmitter();
  child.pid = 0;
  child.stdout = new EventEmitter();
  child.stdout.destroy = () => {};
  child.stderr = new EventEmitter();
  child.stderr.destroy = () => {};
  child.kill = () => {};
  setImmediate(() => {
    if (outputText) child.stdout.emit('data', Buffer.from(outputText, 'utf8'));
    child.emit('close', exitCode, null);
  });
  return child;
}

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
  stdout.getPlain = () => stripAnsi(stdout.getOutput());
  stdout.clearOutput = () => {
    stdout.chunks.length = 0;
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code) => exitCodes.push(code);

  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 10) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

// ── 1. Lazy-load verification in bin/hm.js ─────────────────────────────────

test('bin/hm.js lazy-loading: --version, --help, and config skip loading src/tui.js and heavy subcommand modules', () => {
  const tmpDir = makeTempDir('hm-lazy-');
  try {
    const loaderPath = path.join(tmpDir, 'trace-loader.mjs');
    const hookPath = path.join(tmpDir, 'trace-hooks.mjs');
    const traceFile = path.join(tmpDir, 'loaded.log');
    const cfgDir = path.join(tmpDir, 'cfg');
    fs.mkdirSync(cfgDir, { recursive: true });

    const hasModuleRegister = typeof nodeModule.register === 'function';
    if (hasModuleRegister) {
      fs.writeFileSync(
        hookPath,
        [
          `import fs from 'node:fs';`,
          `const outFile = process.env.HM_TRACE_LOADED_FILE;`,
          `export async function resolve(specifier, context, nextResolve) {`,
          `  const res = await nextResolve(specifier, context);`,
          `  if (outFile && typeof res?.url === 'string' && res.url.includes('/src/')) {`,
          `    fs.appendFileSync(outFile, res.url.split('/src/').pop() + '\\n', 'utf8');`,
          `  }`,
          `  return res;`,
          `}`,
        ].join('\n'),
        'utf8'
      );

      fs.writeFileSync(
        loaderPath,
        [
          `import { register } from 'node:module';`,
          `import { pathToFileURL } from 'node:url';`,
          `register(pathToFileURL(${JSON.stringify(hookPath)}).href);`,
        ].join('\n'),
        'utf8'
      );
    }

    const forbiddenHeavy = [
      'tui.js',
      'scanner.js',
      'ecosystem.js',
      'doctor.js',
      'discover.js',
      'desktop.js',
      'processes.js',
      'utilities.js',
      'wsl.js',
      'sessions.js',
      'updater.js',
      'versions.js',
      'registry.js',
      'self-update.js',
      'diff.js',
      'arch.js',
    ];

    // Static check works across all Node >= 20.0.0 releases (including 20.0-20.5 without module.register)
    const hmSource = fs.readFileSync(BIN_HM, 'utf8');
    for (const heavy of forbiddenHeavy) {
      const staticRe = new RegExp(`^import\\s+[\\s\\S]*?from\\s+['"]\\.\\.\\/src\\/${heavy.replace('.', '\\.')}['"]`, 'm');
      assert.equal(staticRe.test(hmSource), false, `bin/hm.js must not statically import ../src/${heavy}`);
    }

    for (const cliArgs of [['--version'], ['--help'], ['config', '--json']]) {
      fs.writeFileSync(traceFile, '', 'utf8');
      const nodeArgs = hasModuleRegister
        ? ['--import', pathToFileURL(loaderPath).href, BIN_HM, ...cliArgs]
        : [BIN_HM, ...cliArgs];
      const res = spawnSync(process.execPath, nodeArgs, {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        env: {
          ...process.env,
          HM_CONFIG_DIR: cfgDir,
          HM_TRACE_LOADED_FILE: traceFile,
          NO_COLOR: '1',
        },
      });
      assert.equal(res.status, 0, `hm ${cliArgs.join(' ')} failed: ${res.stderr}`);
      if (hasModuleRegister) {
        const loaded = fs
          .readFileSync(traceFile, 'utf8')
          .split(/\r?\n/)
          .map((s) => s.trim())
          .filter(Boolean);
        const loadedSet = new Set(loaded);
        for (const heavy of forbiddenHeavy) {
          assert.equal(
            loadedSet.has(heavy),
            false,
            `hm ${cliArgs.join(' ')} must NOT eagerly load src/${heavy} (loaded: ${[...loadedSet].join(', ')})`
          );
        }
      }
      if (cliArgs[0] === '--version') {
        assert.match(res.stdout.trim(), /^hm v\d+\.\d+\.\d+/);
      } else if (cliArgs[0] === '--help') {
        assert.match(res.stdout, /Usage:/i);
      } else if (cliArgs[0] === 'config') {
        const parsed = JSON.parse(res.stdout);
        assert.ok(parsed && typeof parsed.config === 'object');
      }
    }
  } finally {
    cleanupDir(tmpDir);
  }
});

// ── 2. Binary version cache (versions.js, utilities.js, ecosystem.js) ──────

test('version-cache.json binaryVersions: backward compatibility, HM_CONFIG_DIR, atomic preservation, and sanitization', () => {
  const tmpDir = makeTempDir('hm-bincache-');
  const prevHmConfigDir = process.env.HM_CONFIG_DIR;
  try {
    const cacheDir = path.join(tmpDir, 'cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const binA = createFakeBinary(path.join(tmpDir, 'bin'), 'tool-a', 'echo 1.2.3\n');
    const sigA = getBinaryVersionSignature(binA);
    assert.ok(sigA && sigA.size > 0 && sigA.mtimeMs > 0);

    // 1. Legacy v2 cache without binaryVersions loads cleanly; corrupt cache still yields clean empty v2 shape
    const legacyDir = path.join(tmpDir, 'legacy');
    fs.mkdirSync(legacyDir, { recursive: true });
    fs.writeFileSync(
      getVersionCachePath(legacyDir),
      JSON.stringify({
        schemaVersion: 2,
        installedById: {
          claude: {
            installedVersion: '2.1.0',
            activePath: binA,
            mtimeMs: sigA.mtimeMs,
            sizeBytes: sigA.size,
            checkedAt: 1700000000000,
            latestVersion: '2.2.0',
            latestCheckedAt: 1700000000000,
            latestSourceKey: 'npm:@anthropic-ai/claude-code',
          },
        },
        'npm:@anthropic-ai/claude-code': { version: '2.2.0', ts: 1700000000000 },
      }),
      'utf8'
    );
    const loadedLegacy = readVersionCache({ cacheDir: legacyDir });
    assert.equal(loadedLegacy.schemaVersion, 2);
    assert.equal(loadedLegacy.installedById.claude.installedVersion, '2.1.0');
    assert.equal(loadedLegacy.binaryVersions, undefined);

    // 2. recordBinaryVersionCache preserves existing harness installedById + npm:* entries atomically
    recordBinaryVersionCache([{ ...sigA, version: '1.2.3' }], { cacheDir: legacyDir });
    const afterBinWrite = readVersionCache({ cacheDir: legacyDir });
    assert.equal(afterBinWrite.installedById.claude.installedVersion, '2.1.0');
    assert.equal(afterBinWrite['npm:@anthropic-ai/claude-code'].version, '2.2.0');
    assert.equal(getCachedBinaryVersion(sigA, afterBinWrite), '1.2.3');

    // 3. Subsequent recordInstalledVersionCache preserves binaryVersions entries without clobbering
    recordInstalledVersionCache(
      [
        {
          id: 'codex',
          installed: true,
          installedVersion: '0.50.0',
          activePath: binA,
          binaryMtimeMs: sigA.mtimeMs,
          binarySizeBytes: sigA.size,
          health: 'ok',
        },
      ],
      { cacheDir: legacyDir }
    );
    const afterHarnessWrite = readVersionCache({ cacheDir: legacyDir });
    assert.equal(afterHarnessWrite.installedById.codex.installedVersion, '0.50.0');
    assert.equal(getCachedBinaryVersion(sigA, afterHarnessWrite), '1.2.3');

    // 4. Prototype pollution & ANSI escape sanitization on binaryVersions
    const evilDir = path.join(tmpDir, 'evil');
    fs.mkdirSync(evilDir, { recursive: true });
    const normKey = IS_WIN ? path.normalize(binA).toLowerCase() : path.normalize(binA);
    const evilJson =
      `{"schemaVersion":2,"installedById":{},"binaryVersions":{` +
      `"__proto__":{"path":"__proto__","size":1,"mtimeMs":1,"version":"9.9.9"},` +
      `${JSON.stringify(normKey)}:{"path":${JSON.stringify(binA)},"size":${sigA.size},"mtimeMs":${sigA.mtimeMs},` +
      `"version":"\\u001b[32m3.4.5\\u001b[0m","checkedAt":1700000000000}}}`;
    fs.writeFileSync(getVersionCachePath(evilDir), evilJson, 'utf8');
    const cleanEvil = readVersionCache({ cacheDir: evilDir });
    assert.equal(({}).polluted, undefined);
    assert.equal(Object.hasOwn(cleanEvil.binaryVersions, '__proto__'), false);
    assert.equal(getCachedBinaryVersion(sigA, cleanEvil), '3.4.5');

    // 5. Respects HM_CONFIG_DIR when cacheDir is omitted
    const envDir = path.join(tmpDir, 'hm-env-cfg');
    fs.mkdirSync(envDir, { recursive: true });
    process.env.HM_CONFIG_DIR = envDir;
    assert.equal(getVersionCachePath(), path.join(envDir, 'version-cache.json'));
    recordBinaryVersionCache([{ ...sigA, version: '4.5.6' }]);
    assert.equal(fs.existsSync(path.join(envDir, 'version-cache.json')), true);
    assert.equal(getCachedBinaryVersion(sigA), '4.5.6');

    // 6. Write/read roundtrip rejects invalidation on size, mtimeMs (including sub-ms fractional diff), or path mismatch
    assert.equal(getCachedBinaryVersion({ ...sigA, size: sigA.size + 1 }), null);
    assert.equal(getCachedBinaryVersion({ ...sigA, mtimeMs: sigA.mtimeMs + 1000 }), null);
    assert.equal(getCachedBinaryVersion({ ...sigA, path: `${sigA.path}.other` }), null);

    // Sub-millisecond mtimeMs precision is preserved so same-ms rewrites still invalidate
    const fracSig1 = { path: binA, size: sigA.size, mtimeMs: 1700000000123.25 };
    const fracSig2 = { path: binA, size: sigA.size, mtimeMs: 1700000000123.75 };
    recordBinaryVersionCache([{ ...fracSig1, version: '6.0.1' }], { cacheDir });
    assert.equal(getCachedBinaryVersion(fracSig1, { cacheDir }), '6.0.1');
    assert.equal(getCachedBinaryVersion(fracSig2, { cacheDir }), null, 'Sub-ms mtimeMs change must invalidate cache');

    // Ensure writeVersionCache also persists binaryVersions cleanly
    const manualCache = readVersionCache({ cacheDir: envDir });
    assert.equal(writeVersionCache(manualCache, { cacheDir }), true);
    assert.equal(getCachedBinaryVersion(sigA, { cacheDir }), '4.5.6');
  } finally {
    if (prevHmConfigDir === undefined) delete process.env.HM_CONFIG_DIR;
    else process.env.HM_CONFIG_DIR = prevHmConfigDir;
    cleanupDir(tmpDir);
  }
});

test('utilities.js + ecosystem.js (LSP): warm runs skip --version spawns and invalidate on size, mtimeMs, or path change', async () => {
  const tmpDir = makeTempDir('hm-probe-cache-');
  try {
    const cacheDir = path.join(tmpDir, 'cache');
    const fakeHome = path.join(tmpDir, 'home');
    const binDir = path.join(tmpDir, 'bin');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(fakeHome, { recursive: true });

    const utilBin = createFakeBinary(binDir, 'hm-util-probe', 'echo 1.0.0\n');
    const lspBin = createFakeBinary(binDir, 'hm-lsp-probe', 'echo 2.0.0\n');

    const utilRegistry = {
      utilities: [{ id: 'u-probe', name: 'ProbeUtil', checkCmd: 'hm-util-probe', worksWith: ['any'] }],
    };
    const lspRegistry = {
      lsps: [{ id: 'lsp-probe', name: 'ProbeLSP', checkCmd: 'hm-lsp-probe', language: 'TypeScript' }],
    };

    // ── A. Async utility scan: cold spawn -> warm 0 spawns -> size change -> mtime change ──
    let asyncUtilSpawns = 0;
    let utilReturnVer = '1.0.0';
    const mockUtilSpawn = () => {
      asyncUtilSpawns += 1;
      return createMockSpawnEmitter(`hm-util-probe v${utilReturnVer}\n`, 0);
    };

    const uCold = await scanInstalledUtilitiesAsync({
      registry: utilRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawn: mockUtilSpawn,
    });
    assert.equal(uCold[0].version, '1.0.0');
    assert.equal(asyncUtilSpawns, 1, 'Cold utility run must spawn once');

    // Warm async run: 0 spawns
    const uWarm = await scanInstalledUtilitiesAsync({
      registry: utilRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawn: mockUtilSpawn,
    });
    assert.equal(uWarm[0].version, '1.0.0');
    assert.equal(asyncUtilSpawns, 1, 'Warm async utility run must hit cache with 0 spawns');

    // Warm sync run: 0 spawns
    let syncUtilSpawns = 0;
    const uWarmSync = scanInstalledUtilities({
      registry: utilRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawnSync: () => {
        syncUtilSpawns += 1;
        return { status: 0, stdout: '9.9.9', stderr: '', error: null, signal: null };
      },
    });
    assert.equal(uWarmSync[0].version, '1.0.0');
    assert.equal(syncUtilSpawns, 0, 'Warm sync utility run must hit cache with 0 spawns');

    // Invalidate by changing file size
    utilReturnVer = '1.1.0';
    fs.writeFileSync(utilBin, 'echo 1.1.0 -- updated size!\n', 'utf8');
    const uAfterSize = await scanInstalledUtilitiesAsync({
      registry: utilRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawn: mockUtilSpawn,
    });
    assert.equal(uAfterSize[0].version, '1.1.0');
    assert.equal(asyncUtilSpawns, 2, 'Size change must invalidate utility cache and re-probe');

    // Invalidate by changing mtimeMs (preserving exact file size)
    utilReturnVer = '1.2.0';
    const stUtil = fs.statSync(utilBin);
    const nextSec = Math.floor(stUtil.mtimeMs / 1000) + 120;
    fs.utimesSync(utilBin, nextSec, nextSec);
    const uAfterMtime = await scanInstalledUtilitiesAsync({
      registry: utilRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawn: mockUtilSpawn,
    });
    assert.equal(uAfterMtime[0].version, '1.2.0');
    assert.equal(asyncUtilSpawns, 3, 'mtimeMs change must invalidate utility cache and re-probe');

    // ── B. LSP scanLsps & probeLspVersionsAsync: cold -> warm 0 spawns -> size & mtime invalidation ──
    let lspSyncSpawns = 0;
    let lspReturnVer = '2.0.0';
    const mockLspSpawnSync = (_cmd, _args, opts) => {
      assert.equal(opts.shell, false, 'LSP version probe must enforce shell: false');
      lspSyncSpawns += 1;
      return { status: 0, stdout: `probe-lsp ${lspReturnVer}\n`, stderr: '', error: null, signal: null };
    };

    const lspCold = scanLsps({
      registry: lspRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      opencodeConfigPath: path.join(fakeHome, 'missing-opencode.json'),
      cacheDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      spawnSync: mockLspSpawnSync,
    });
    assert.equal(lspCold.length, 1);
    assert.equal(lspCold[0].version, '2.0.0');
    assert.equal(lspSyncSpawns, 1, 'Cold LSP probe must spawn once');

    // Utility cache entry must still be intact alongside LSP cache entry
    assert.equal(getCachedBinaryVersion(utilBin, { cacheDir }), '1.2.0');
    assert.equal(getCachedBinaryVersion(lspBin, { cacheDir }), '2.0.0');

    // Warm scanLsps (both with probeVersions: true and default cache-hydration) must spawn 0 times
    const lspWarm = scanLsps({
      registry: lspRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      opencodeConfigPath: path.join(fakeHome, 'missing-opencode.json'),
      cacheDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      spawnSync: mockLspSpawnSync,
    });
    assert.equal(lspWarm[0].version, '2.0.0');
    assert.equal(lspSyncSpawns, 1, 'Warm LSP scan must hit cache with 0 spawns');

    // Warm probeLspVersionsAsync must also skip spawns
    let lspAsyncSpawns = 0;
    const mockLspSpawnAsync = () => {
      lspAsyncSpawns += 1;
      return createMockSpawnEmitter(`probe-lsp ${lspReturnVer}\n`, 0);
    };
    const lspWarmAsyncTarget = [{ ...lspWarm[0], version: null }];
    await probeLspVersionsAsync(lspWarmAsyncTarget, {
      cacheDir,
      allowUntrustedProbes: true,
      spawn: mockLspSpawnAsync,
    });
    assert.equal(lspWarmAsyncTarget[0].version, '2.0.0');
    assert.equal(lspAsyncSpawns, 0, 'Warm probeLspVersionsAsync must hit cache with 0 spawns');

    // Invalidate LSP cache via size change -> probeLspVersionsAsync re-probes
    lspReturnVer = '2.1.0';
    fs.writeFileSync(lspBin, 'echo 2.1.0 -- resized lsp binary\n', 'utf8');
    await probeLspVersionsAsync(lspWarmAsyncTarget, {
      cacheDir,
      allowUntrustedProbes: true,
      spawn: mockLspSpawnAsync,
    });
    assert.equal(lspWarmAsyncTarget[0].version, '2.1.0');
    assert.equal(lspAsyncSpawns, 1, 'LSP size change must invalidate cache and re-probe');

    // Invalidate LSP cache via mtimeMs change (same size) -> scanLsps re-probes
    lspReturnVer = '2.2.0';
    const stLsp = fs.statSync(lspBin);
    const nextLspSec = Math.floor(stLsp.mtimeMs / 1000) + 120;
    fs.utimesSync(lspBin, nextLspSec, nextLspSec);
    const lspAfterMtime = scanLsps({
      registry: lspRegistry,
      pathEnv: binDir,
      homeDir: fakeHome,
      opencodeConfigPath: path.join(fakeHome, 'missing-opencode.json'),
      cacheDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      spawnSync: mockLspSpawnSync,
    });
    assert.equal(lspAfterMtime[0].version, '2.2.0');
    assert.equal(lspSyncSpawns, 2, 'LSP mtimeMs change must invalidate cache and re-probe');

    // ── C. Security: untrusted checkout / arbitrary OpenCode explicit LSP paths must NEVER be auto-probed ──
    const repoDir = path.join(tmpDir, 'untrusted-repo');
    const repoBin = path.join(repoDir, 'bin');
    fs.mkdirSync(path.join(repoDir, '.git'), { recursive: true });
    const checkoutRuff = createFakeBinary(repoBin, 'ruff', 'echo 9.9.9\n');
    const ocCfgPath = path.join(fakeHome, 'opencode.json');
    fs.writeFileSync(
      ocCfgPath,
      JSON.stringify({ lsp: { python: { command: [checkoutRuff, 'server'] } } }),
      'utf8'
    );
    let untrustedSpawns = 0;
    const blockedLsps = scanLsps({
      registry: { lsps: [{ id: 'lsp-ruff', name: 'Ruff LSP', checkCmd: 'ruff', language: 'Python' }] },
      pathEnv: repoBin,
      homeDir: fakeHome,
      cwd: repoDir,
      opencodeConfigPath: ocCfgPath,
      cacheDir,
      probeVersions: true,
      spawnSync: () => {
        untrustedSpawns += 1;
        return { status: 0, stdout: 'ruff 9.9.9\n', stderr: '', error: null, signal: null };
      },
    });
    assert.ok(blockedLsps.length >= 1, 'Checkout LSP remains visible in inventory');
    assert.equal(untrustedSpawns, 0, 'Checkout / explicit OpenCode LSP binary must never be auto-probed');

    // Path-traversal checkCmd in a remote registry entry must be rejected and never probed
    let traversalSpawns = 0;
    const traversalLsps = scanLsps({
      registry: { lsps: [{ id: 'lsp-trav', name: 'Traversal', checkCmd: '../bin/hm-lsp-probe', language: 'TS' }] },
      pathEnv: path.join(tmpDir, 'other'),
      homeDir: fakeHome,
      opencodeConfigPath: path.join(fakeHome, 'missing-opencode.json'),
      cacheDir,
      probeVersions: true,
      allowUntrustedProbes: true,
      spawnSync: () => {
        traversalSpawns += 1;
        return { status: 0, stdout: '9.9.9\n', stderr: '', error: null, signal: null };
      },
    });
    assert.equal(traversalLsps.length, 0, 'Registry LSP checkCmd with path traversal must be rejected');
    assert.equal(traversalSpawns, 0, 'Rejected traversal LSP must never be spawned');

    // Dynamic version-manager shims (e.g. .mise/shims) must bypass persistent binary-signature cache
    const shimDir = path.join(tmpDir, '.mise', 'shims');
    createFakeBinary(shimDir, 'hm-shim-util', 'echo shim\n');
    let shimSpawns = 0;
    let shimVer = '3.0.0';
    const shimReg = { utilities: [{ id: 'u-shim', name: 'ShimUtil', checkCmd: 'hm-shim-util', worksWith: ['any'] }] };
    const shimSpawn = () => {
      shimSpawns += 1;
      return createMockSpawnEmitter(`hm-shim-util ${shimVer}\n`, 0);
    };
    const s1 = await scanInstalledUtilitiesAsync({
      registry: shimReg,
      pathEnv: shimDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawn: shimSpawn,
    });
    shimVer = '3.1.0';
    const s2 = await scanInstalledUtilitiesAsync({
      registry: shimReg,
      pathEnv: shimDir,
      homeDir: fakeHome,
      cacheDir,
      allowUntrustedProbes: true,
      spawn: shimSpawn,
    });
    assert.equal(s1[0].version, '3.0.0');
    assert.equal(s2[0].version, '3.1.0', 'Dynamic version-manager shim must re-probe instead of returning stale cached version');
    assert.equal(shimSpawns, 2);
  } finally {
    cleanupDir(tmpDir);
  }
});

// ── 3. Frame 1 deferral + background hydration + exit/race cancellation ────

function makeMinimalTuiServices(overrides = {}) {
  const harnesses = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      binary: 'claude',
      installed: true,
      installedVersion: '1.2.3',
      latestVersion: '1.2.3',
      updateStatus: 'up-to-date',
      activePath: '/usr/local/bin/claude',
      source: 'npm',
      health: 'ok',
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      binary: 'codex',
      installed: true,
      installedVersion: '0.50.0',
      latestVersion: '0.50.0',
      updateStatus: 'up-to-date',
      activePath: '/usr/local/bin/codex',
      source: 'npm',
      health: 'ok',
    },
  ];
  return {
    harnesses,
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', detectDesktopApps: true }),
      saveConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
      saveConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
      replaceConfigSafe: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
      loadWslCache: () => ({}),
      resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
      attachDiskFootprints: () => {},
      scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanWslDistro: async () => ({ scanned: false, harnesses: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ available: true, processes: [], byHarness: new Map(), byDesktop: new Map(), wslVm: null }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ currentVersion: '2.5.0', latestVersion: '2.5.0', updateAvailable: false }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      ...overrides,
    },
  };
}

test('tui Frame 1 deferral: renders cached Installed immediately, accepts keypresses before background scans finish, and hydrates cleanly', async () => {
  const tty = createMockTty({ cols: 120, rows: 34 });
  const desktopDef = createDeferred();
  const procDef = createDeferred();
  let ecosystemCalls = 0;

  const { services } = makeMinimalTuiServices({
    scanDesktopApps: () => desktopDef.promise,
    scanRunningProcesses: () => procDef.promise,
    scanEcosystem: () => {
      ecosystemCalls += 1;
      return {
        configs: [],
        mcpServers: [{ id: 'ctx7', name: 'context7', harnessId: 'claude', transport: 'stdio', status: 'ok' }],
        mcpGroups: [],
        skills: [],
        lsps: [],
        rules: [],
        hooks: [],
      };
    },
  });

  let ctl;
  try {
    // runTui MUST resolve without blocking on pending scanDesktopApps / scanRunningProcesses
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services,
    });

    // Frame 1 already rendered cached Installed inventory while desktop & process scans are still pending
    assert.equal(ctl.state.loading, false);
    assert.ok(tty.stdout.getPlain().includes('Claude Code'), 'Frame 1 must render cached Installed harnesses immediately');
    assert.equal(ctl.state.desktopInfo.installed.length, 0, 'Desktop apps should still be pending');

    // Interactive keypress handling works immediately while background scans are still pending
    tty.stdin.write('j');
    const moved = await waitFor(() => ctl.state.selected[0] === 1, 500);
    assert.equal(moved, true, 'Keypress navigation must work immediately while background scans are pending');

    // Now resolve deferred background scans -> state hydrates and re-renders
    desktopDef.resolve({
      apps: [{ id: 'claude-desktop', harnessId: 'claude-code', name: 'Claude Desktop', installed: true, version: '0.9.1' }],
      installed: [{ id: 'claude-desktop', harnessId: 'claude-code', name: 'Claude Desktop', installed: true, version: '0.9.1' }],
      appxAvailable: true,
    });
    procDef.resolve({
      available: true,
      processes: [{ pid: 4242, name: 'claude', ramBytes: 1024 * 1024 }],
      byHarness: new Map([['claude-code', { running: true, pidCount: 1, ramBytes: 1024 * 1024, pids: [4242] }]]),
      byDesktop: new Map([['claude-desktop', { running: true, pidCount: 1, ramBytes: 2048 * 1024, pids: [4243] }]]),
      wslVm: null,
    });

    await ctl.waitForBackgroundHydration();
    assert.equal(ctl.state.desktopInfo.installed.length, 1, 'Deferred desktop scan must hydrate state.desktopInfo');
    assert.equal(ctl.state.processInfo.processes.length, 1, 'Deferred process scan must hydrate state.processInfo');
    assert.equal(ctl.state.harnesses[0].desktopApp?.id, 'claude-desktop', 'Deferred desktop app must attach to matching harness');
    assert.equal(ctl.state.harnesses[0].runtime?.running, true, 'Deferred process runtime must attach to matching harness');
    assert.equal(ctl.state.harnesses[0].runtime?.ramBytes, 1024 * 1024);
    assert.ok(ecosystemCalls >= 1 && ctl.state.ecosystem.mcpServers.length === 1, 'Deferred ecosystem scan must hydrate state.ecosystem');
  } finally {
    ctl?.exitAltScreen?.();
  }
});

test('tui background hydration cancellation: exitAltScreen ignores late-resolving scans and emits zero post-exit writes', async () => {
  const tty = createMockTty({ cols: 120, rows: 34 });
  const desktopDef = createDeferred();
  const procDef = createDeferred();
  let desktopSignal = null;

  const { services } = makeMinimalTuiServices({
    scanDesktopApps: (opts) => {
      desktopSignal = opts?.signal || null;
      return desktopDef.promise;
    },
    scanRunningProcesses: () => procDef.promise,
  });

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { HM_NO_WELCOME: '1' },
    escapeCodeTimeout: 10,
    services,
  });

  // Allow setImmediate to kick off desktop/process scans
  await waitFor(() => desktopSignal !== null, 500);

  // Exit BEFORE deferred background scans resolve
  ctl.exitAltScreen();
  assert.equal(desktopSignal?.aborted, true, 'exitAltScreen must abort background hydration AbortSignal');
  tty.stdout.clearOutput();

  // Resolve late background scans after exit
  desktopDef.resolve({
    apps: [{ id: 'late-app', name: 'Late App', installed: true }],
    installed: [{ id: 'late-app', name: 'Late App', installed: true }],
    appxAvailable: true,
  });
  procDef.resolve({
    available: true,
    processes: [{ pid: 9999, name: 'late-proc', ramBytes: 512 }],
    byHarness: new Map([['claude-code', { running: true, pidCount: 1, ramBytes: 512, pids: [9999] }]]),
    byDesktop: new Map(),
    wslVm: null,
  });

  await ctl.waitForBackgroundHydration();
  await flush(25);

  assert.equal(ctl.state.desktopInfo.installed.length, 0, 'Late desktop scan must be ignored after exitAltScreen');
  assert.equal(ctl.state.processInfo?.processes?.length || 0, 0, 'Late process scan must be ignored after exitAltScreen');
  assert.equal(tty.stdout.getOutput(), '', 'Zero terminal output must be written after exitAltScreen');
});

// ── 4. Row-diff terminal flush ─────────────────────────────────────────────

test('#1404: Windows draws full-width rows without wrapping or scrolling the footer', () => {
  const windows = { windowsConsole: true };
  const first = buildFrameDiffPayload(null, '1234\nabcd', 4, 2, windows);
  assert.equal(first.output, '\x1b[?2026h\x1b[H\x1b[2J\x1b[?7l1234\nabcd\x1b[?7h\x1b[?2026l');
  const hover = buildFrameDiffPayload(first.nextState, '1234\nhelp', 4, 2, windows);
  assert.equal(hover.output, '\x1b[?2026h\x1b[?7l\x1b[2;1H\x1b[0m\x1b[Khelp\x1b[0m\x1b[?7h\x1b[?2026l');
  assert.equal(buildFrameDiffPayload(hover.nextState, '1234\nhelp', 4, 2, windows).output, '');
  assert.equal(buildFrameDiffPayload(null, '1234\nabcd', 4, 2, { windowsConsole: false }).output,
    '\x1b[?2026h\x1b[H\x1b[2J1234\nabcd\x1b[?2026l');
});

test('buildFrameDiffPayload: emits full frame on first/resize/fullRedraw and only modified rows otherwise', () => {
  const baseLines = Array.from({ length: 24 }, (_, i) => `Row ${String(i + 1).padStart(2, '0')} content`);
  const frame1 = baseLines.join('\n');

  // 1. First frame: full redraw
  const first = buildFrameDiffPayload(null, frame1, 100, 24);
  assert.equal(first.fullRedraw, true);
  assert.equal(first.changedRows, 24);
  assert.ok(first.output.startsWith('\x1b[?2026h\x1b[H\x1b[2J'));
  assert.ok(first.output.endsWith('\x1b[?2026l'));

  // 2. Identical frame: zero output
  const same = buildFrameDiffPayload(first.nextState, frame1, 100, 24);
  assert.equal(same.fullRedraw, false);
  assert.equal(same.changedRows, 0);
  assert.equal(same.output, '');

  // 3. Only 2 rows modified: emits only those 2 rows with cursor pos + pre-clear + content + reset, NO full clear
  const modLines = [...baseLines];
  modLines[4] = 'Row 05 SELECTED';
  modLines[5] = 'Row 06 UNSELECTED';
  const diff = buildFrameDiffPayload(same.nextState, modLines.join('\n'), 100, 24);
  assert.equal(diff.fullRedraw, false);
  assert.equal(diff.changedRows, 2);
  assert.ok(!diff.output.includes('\x1b[2J'), 'Row diff must NOT emit full-screen clear \\x1b[2J');
  assert.ok(diff.output.includes('\x1b[5;1H\x1b[0m\x1b[KRow 05 SELECTED\x1b[0m'));
  assert.ok(diff.output.includes('\x1b[6;1H\x1b[0m\x1b[KRow 06 UNSELECTED\x1b[0m'));
  assert.ok(!diff.output.includes('\x1b[1;1H'), 'Unchanged row 1 must not be emitted');
  assert.ok(diff.output.length < first.output.length / 2, 'Row diff payload must be significantly smaller than full frame');

  // 4. Resize: forces full redraw
  const resized = buildFrameDiffPayload(diff.nextState, modLines.join('\n'), 110, 24);
  assert.equal(resized.fullRedraw, true);
  assert.ok(resized.output.includes('\x1b[H\x1b[2J'));

  // 5. Explicit fullRedraw: forces full redraw even with matching dimensions
  const forced = buildFrameDiffPayload(resized.nextState, modLines.join('\n'), 110, 24, { fullRedraw: true });
  assert.equal(forced.fullRedraw, true);
  assert.ok(forced.output.includes('\x1b[H\x1b[2J'));
});

test('runTui row-diff flush end-to-end: navigation emits row-diff only, resize & fullRedraw emit full frame', async () => {
  const tty = createMockTty({ cols: 120, rows: 34 });
  const { harnesses, services } = makeMinimalTuiServices();

  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      initialState: { harnesses, loading: false },
      services,
    });

    const firstOut = tty.stdout.getOutput();
    assert.ok(firstOut.includes('\x1b[H\x1b[2J'), 'Initial frame must perform a full-screen write');

    // Move selection down with `j` -> should emit row-diff only (no \x1b[2J)
    tty.stdout.clearOutput();
    tty.stdin.write('j');
    await waitFor(() => ctl.state.selected[0] === 1, 500);
    const navOut = tty.stdout.getOutput();
    assert.ok(navOut.length > 0, 'Navigation must write modified rows');
    assert.ok(!navOut.includes('\x1b[2J'), 'Incremental navigation must use row-diff without \\x1b[2J');
    assert.match(navOut, /\x1b\[\d+;1H/, 'Row-diff must position cursor with \\x1b[<row>;1H');
    assert.ok(navOut.includes('\x1b[K'), 'Row-diff must clear to EOL with \\x1b[K');
    assert.ok(navOut.includes('\x1b[0m'), 'Row-diff must include SGR reset \\x1b[0m');
    assert.ok(navOut.length < firstOut.length, 'Row-diff write should be smaller than initial full frame');

    // Resize -> must reset buffer and emit full-screen write
    tty.stdout.clearOutput();
    tty.stdout.columns = 115;
    tty.stdout.rows = 32;
    tty.stdout.emit('resize');
    const resizeOut = tty.stdout.getOutput();
    assert.ok(resizeOut.includes('\x1b[H\x1b[2J'), 'Terminal resize must trigger full-frame redraw');

    // Explicit fullRedraw -> must emit full-screen write even at same dimensions
    tty.stdout.clearOutput();
    ctl.render({ fullRedraw: true });
    const forcedOut = tty.stdout.getOutput();
    assert.ok(forcedOut.includes('\x1b[H\x1b[2J'), 'Explicit fullRedraw must trigger full-frame write');
  } finally {
    ctl?.exitAltScreen?.();
  }
});
