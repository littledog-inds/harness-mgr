import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { getEffectiveCatalog } from '../../src/catalog.js';
import {
  loadBundledRegistry,
  writeCachedRemoteRegistry,
} from '../../src/registry.js';
import { writeVersionCache } from '../../src/versions.js';
import { formatWindowsNpmCmdShim } from '../../scripts/lib/fuzz-monkey-shim-runtime.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';
const LOOPBACK_CREDENTIAL_REGISTRY_URL =
  'https://demo-user:demo-pass-redacted@127.0.0.1:1/catalog/registry.json?sig=demo_query_redacted';
const SUBPROCESS_TIMEOUT_MS = 25_000;

const STRIPPED_ENV_KEYS = new Set([
  'PATH',
  'HOME',
  'USERPROFILE',
  'APPDATA',
  'LOCALAPPDATA',
  'XDG_CONFIG_HOME',
  'XDG_CACHE_HOME',
  'NO_COLOR',
  'CI',
  'FORCE_COLOR',
  'TERM',
  'WT_SESSION',
  'CONEMUPID',
  'HTTP_PROXY',
  'HTTPS_PROXY',
  'ALL_PROXY',
  'NO_PROXY',
]);

function buildMinimalPath(extraDirs = []) {
  const dirs = [...extraDirs, path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function seedSandboxCaches(cacheDir, registryUrl = LOOPBACK_REGISTRY_URL, configDir = null) {
  const now = Math.trunc(Date.now());
  fs.mkdirSync(cacheDir, { recursive: true });

  const versionCache = {
    schemaVersion: 2,
    installedById: {},
  };

  for (const item of getEffectiveCatalog()) {
    const src = item?.latestSource;
    if (src && src.type !== 'none') {
      if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
        versionCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
      }
    }
    if (typeof item?.githubRepo === 'string' && item.githubRepo.trim()) {
      versionCache[`stars:${item.githubRepo.trim()}`] = { stars: 1000, ts: now };
    }
  }

  writeVersionCache(versionCache, { cacheDir });
  if (configDir && path.resolve(configDir) !== path.resolve(cacheDir)) {
    fs.mkdirSync(configDir, { recursive: true });
    writeVersionCache(versionCache, { cacheDir: configDir });
  }
  writeCachedRemoteRegistry(loadBundledRegistry(), registryUrl, now, cacheDir);

  fs.writeFileSync(
    path.join(cacheDir, 'self-update-cache.json'),
    JSON.stringify(
      {
        latestVersion: PKG.version,
        checkedAt: now,
        releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases',
        publishedAt: null,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
}

function createIsolatedSandbox({
  seedCaches = true,
  configPatch = {},
  extraPathDirs = [],
  registryUrl = LOOPBACK_REGISTRY_URL,
} = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cli-matrix-'));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const work = path.join(tmp, 'work');

  for (const dir of [home, xdgConfig, xdgCache, appdata, localappdata, work]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const cacheDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgCache, 'harness-mgr');
  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        detectDesktopApps: false,
        registryUrl,
        ...configPatch,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );

  if (seedCaches) {
    seedSandboxCaches(cacheDir, registryUrl, configDir);
  }

  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('HM_') || upper.startsWith('WSL_') || STRIPPED_ENV_KEYS.has(upper)) {
      continue;
    }
    env[key] = value;
  }

  env.PATH = buildMinimalPath(extraPathDirs);
  env.HOME = home;
  env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.APPDATA = appdata;
  env.LOCALAPPDATA = localappdata;
  env.HM_CONFIG_DIR = configDir;
  env.HM_NO_WELCOME = '1';
  env.HM_NO_DEPRECATION = '1';
  env.NO_COLOR = '1';
  env.CI = '1';

  return {
    tmp,
    home,
    xdgConfig,
    xdgCache,
    appdata,
    localappdata,
    work,
    cacheDir,
    configDir,
    env,
  };
}

function writeFetchStubModule(dir, { failRegistry = false, failNpm = false, version = '9.9.9', hmTag = 'v2.5.0' } = {}) {
  const stubPath = path.join(dir, 'fetch-stub.mjs');
  const bundled = loadBundledRegistry();
  const registryPayload = JSON.stringify({
    ...bundled,
    updatedAt: '2026-12-06',
  });
  const src = `
const REGISTRY_JSON = ${JSON.stringify(registryPayload)};
const FAIL_REGISTRY = ${JSON.stringify(Boolean(failRegistry))};
const FAIL_NPM = ${JSON.stringify(Boolean(failNpm))};
const STUB_VERSION = ${JSON.stringify(version)};
const STUB_HM_TAG = ${JSON.stringify(hmTag)};

function jsonResp(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  if (url.includes('/catalog/registry.json')) {
    if (FAIL_REGISTRY) {
      throw new Error('stubbed registry network failure for ' + url);
    }
    return jsonResp(REGISTRY_JSON, 200);
  }
  if (url.includes('api.github.com/repos/littledog-inds/harness-mgr/releases/latest')) {
    return jsonResp({ tag_name: STUB_HM_TAG, html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/' + STUB_HM_TAG, published_at: '2026-12-06T00:00:00Z' });
  }
  if (url.includes('registry.npmjs.org')) {
    if (FAIL_NPM) throw new Error('stubbed npm failure');
    return jsonResp({ version: STUB_VERSION });
  }
  if (url.includes('pypi.org')) {
    return jsonResp({ info: { version: STUB_VERSION } });
  }
  if (url.includes('api.github.com/repos/')) {
    return jsonResp({ tag_name: 'v' + STUB_VERSION, stargazers_count: 1000 });
  }
  throw new Error('unexpected outbound fetch in test: ' + url);
};
`;
  fs.writeFileSync(stubPath, src, 'utf8');
  return pathToFileURL(stubPath).href;
}

function runHmAsync(args, sandbox, { timeout = SUBPROCESS_TIMEOUT_MS, nodeArgs = [] } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [...nodeArgs, HM_BIN, ...args], {
      cwd: sandbox.work,
      env: sandbox.env,
      shell: false,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    const outChunks = [];
    const errChunks = [];
    let timedOut = false;
    let settled = false;

    const timer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill('SIGKILL');
      } catch {
        try {
          child.kill();
        } catch {}
      }
    }, timeout);

    child.stdout.on('data', (chunk) => outChunks.push(chunk));
    child.stderr.on('data', (chunk) => errChunks.push(chunk));

    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({
        status,
        signal,
        error,
        timedOut,
        stdout: Buffer.concat(outChunks).toString('utf8'),
        stderr: Buffer.concat(errChunks).toString('utf8'),
      });
    };

    child.on('error', (err) => finish(null, null, err));
    child.on('close', (code, signal) => finish(code, signal, undefined));
  });
}

async function runBatch(items, concurrency, fn) {
  const results = Array.from({ length: items.length });
  let nextIdx = 0;
  const workers = Array.from({ length: Math.min(concurrency, items.length) }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

function assertCleanRun(res, label, expectedCode = 0) {
  assert.equal(res.error, undefined, `${label}: spawn error: ${res.error?.message}`);
  assert.equal(res.timedOut, false, `${label}: subprocess timed out`);
  assert.equal(res.signal, null, `${label}: terminated by signal ${res.signal}`);
  assert.equal(
    res.status,
    expectedCode,
    `${label}: expected exit ${expectedCode}, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  assert.equal(res.stdout.includes('\x1b'), false, `${label}: unexpected ANSI escape in stdout`);
  assert.equal(res.stderr.includes('\x1b'), false, `${label}: unexpected ANSI escape in stderr`);
  const combined = `${res.stdout}\n${res.stderr}`;
  assert.equal(combined.includes('UnhandledPromiseRejection'), false, `${label}: UnhandledPromiseRejection`);
  assert.equal(combined.includes('TypeError:'), false, `${label}: TypeError`);
  assert.equal(combined.includes('ReferenceError:'), false, `${label}: ReferenceError`);
}

function snapshotTree(rootDir) {
  const entries = [];
  const walk = (dir) => {
    for (const dirent of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, dirent.name);
      const rel = path.relative(rootDir, full).split(path.sep).join('/');
      if (dirent.isDirectory()) {
        entries.push({ rel, kind: 'dir' });
        walk(full);
      } else {
        entries.push({ rel, kind: 'file', content: fs.readFileSync(full, 'utf8') });
      }
    }
  };
  walk(rootDir);
  entries.sort((a, b) => a.rel.localeCompare(b.rel));
  return entries;
}

test('cli-matrix: --version, --help, and <cmd> --help across core subcommands', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: false });
  try {
    const coreHelpCmds = [
      'status',
      'discover',
      'doctor',
      'ecosystem',
      'config',
      'refresh',
      'dedupe',
      'clean',
      'repair',
      'registry',
      'completion',
    ];

    const tasks = [
      { args: ['--version'], label: 'hm --version' },
      { args: ['-v'], label: 'hm -v' },
      { args: ['--help'], label: 'hm --help' },
      { args: ['help', 'refresh'], label: 'hm help refresh' },
      { args: ['sync', '--help'], label: 'hm sync --help' },
      ...coreHelpCmds.map((cmd) => ({ args: [cmd, '--help'], label: `hm ${cmd} --help`, cmd })),
    ];

    const results = await runBatch(tasks, 6, async (t) => ({ task: t, res: await runHmAsync(t.args, sandbox) }));

    for (const { task, res } of results) {
      assertCleanRun(res, task.label, 0);
      assert.equal(res.stderr.trim(), '', `${task.label}: expected empty stderr`);
      if (task.label === 'hm --version' || task.label === 'hm -v') {
        assert.equal(res.stdout.trim(), `hm v${PKG.version}`);
      } else if (task.label === 'hm --help') {
        for (const cmd of coreHelpCmds) {
          assert.ok(res.stdout.includes(cmd), `hm --help should list "${cmd}"`);
        }
      } else if (task.label === 'hm help refresh' || task.label === 'hm sync --help') {
        assert.ok(res.stdout.includes('hm refresh'), `${task.label} should show hm refresh header`);
        assert.ok(res.stdout.includes('--json'), `${task.label} should document --json`);
        assert.ok(res.stdout.includes('sync'), `${task.label} should mention alias sync`);
      } else if (task.cmd) {
        assert.ok(res.stdout.includes(`hm ${task.cmd}`), `${task.label} should reference hm ${task.cmd}`);
        assert.ok(res.stdout.includes('Usage:'), `${task.label} should print Usage section`);
        if (task.cmd === 'clean') {
          assert.ok(res.stdout.includes('--dry-run'), 'hm clean --help should document --dry-run');
        }
      }
    }
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('cli-matrix: shell completions (pwsh, bash, zsh) include refresh subcommand', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: false });
  try {
    const shells = [
      { shell: 'pwsh', token: 'Register-ArgumentCompleter' },
      { shell: 'bash', token: 'complete -F _hm_completions' },
      { shell: 'zsh', token: '#compdef hm' },
    ];
    const results = await runBatch(shells, 3, async (s) => ({
      ...s,
      res: await runHmAsync(['completion', s.shell], sandbox),
    }));
    for (const { shell, token, res } of results) {
      assertCleanRun(res, `hm completion ${shell}`, 0);
      assert.equal(res.stderr.trim(), '', `hm completion ${shell}: expected empty stderr`);
      assert.ok(res.stdout.includes(token), `hm completion ${shell} should include "${token}"`);
      assert.ok(res.stdout.includes('refresh'), `hm completion ${shell} should include "refresh"`);
    }
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('cli-matrix: POSIX exit code 2 on invalid flags, unknown commands, and bad args', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: false });
  try {
    const invalidCases = [
      ['config', 'view', 'badval'],
      ['discover', '--limit', 'nope'],
      ['completion', 'tcsh'],
      ['completion'],
      ['unknown-cmd-xyz'],
      ['status', '--unknown-flag-xyz'],
      ['refresh', '--unknown-flag-xyz'],
      ['registry'],
      ['config', 'nonexistent-key-xyz'],
      ['--simple', '--full'],
      ['--theme', 'nonexistent-theme-xyz'],
    ];

    const results = await runBatch(invalidCases, 6, async (argv) => ({
      argv,
      res: await runHmAsync(argv, sandbox),
    }));

    for (const { argv, res } of results) {
      const label = `hm ${argv.join(' ')}`;
      assertCleanRun(res, label, 2);
      assert.ok(res.stderr.trim().length > 0, `${label}: expected diagnostic error message on stderr`);
    }
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('cli-matrix: --dry-run safety on hm clean --dry-run and hm dedupe --dry-run (zero mutations)', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: true });
  try {
    // 1. Seed leftover artifacts in isolated HOME/.local/bin
    const localBin = path.join(sandbox.home, '.local', 'bin');
    fs.mkdirSync(localBin, { recursive: true });
    const oldFile1 = path.join(localBin, 'claude.exe.old.1');
    const oldFile2 = path.join(localBin, 'claude.exe.old.2');
    const brokenDir = path.join(localBin, 'claude.broken-20260101');
    const brokenInner = path.join(brokenDir, 'stub.txt');
    fs.writeFileSync(oldFile1, 'old-backup-1', 'utf8');
    fs.writeFileSync(oldFile2, 'old-backup-2', 'utf8');
    fs.mkdirSync(brokenDir, { recursive: true });
    fs.writeFileSync(brokenInner, 'broken-content', 'utf8');

    // Give oldFile1 an older mtime so keepLatestOld marks oldFile1 for removal and keeps oldFile2
    const olderTime = new Date(Date.now() - 120_000);
    fs.utimesSync(oldFile1, olderTime, olderTime);

    // 2. Seed duplicate harness binaries in two isolated PATH dirs
    const binA = path.join(sandbox.tmp, 'bin-a');
    const binB = path.join(sandbox.tmp, 'bin-b');
    fs.mkdirSync(binA, { recursive: true });
    fs.mkdirSync(binB, { recursive: true });
    const exeName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
    const scriptBody = process.platform === 'win32' ? '@echo 1.0.0\r\n' : '#!/bin/sh\necho 1.0.0\n';
    const exeA = path.join(binA, exeName);
    const exeB = path.join(binB, exeName);
    fs.writeFileSync(exeA, scriptBody, { encoding: 'utf8', mode: 0o755 });
    fs.writeFileSync(exeB, scriptBody, { encoding: 'utf8', mode: 0o755 });

    const drySandbox = {
      ...sandbox,
      env: {
        ...sandbox.env,
        PATH: buildMinimalPath([binA, binB]),
      },
    };

    const beforeLocalBin = snapshotTree(localBin);
    const beforeBinA = snapshotTree(binA);
    const beforeBinB = snapshotTree(binB);

    const [cleanRes, cleanAllRes, dedupeRes, dedupeIdRes] = await Promise.all([
      runHmAsync(['clean', '--dry-run'], drySandbox),
      runHmAsync(['clean', '--all', '--dry-run'], drySandbox),
      runHmAsync(['dedupe', '--dry-run'], drySandbox),
      runHmAsync(['dedupe', 'claude', '--dry-run'], drySandbox),
    ]);

    assertCleanRun(cleanRes, 'hm clean --dry-run', 0);
    assert.ok(cleanRes.stdout.includes('Dry-run preview'), 'hm clean --dry-run should print dry-run header');
    assert.ok(cleanRes.stdout.includes('Would remove'), 'hm clean --dry-run should list items it would remove');

    assertCleanRun(cleanAllRes, 'hm clean --all --dry-run', 0);
    assert.ok(cleanAllRes.stdout.includes('Dry-run preview'), 'hm clean --all --dry-run should print dry-run header');
    assert.ok(cleanAllRes.stdout.includes('claude.broken-20260101'), 'hm clean --all --dry-run should include .broken-* dir');

    assertCleanRun(dedupeRes, 'hm dedupe --dry-run', 0);
    assertCleanRun(dedupeIdRes, 'hm dedupe claude --dry-run', 0);
    assert.ok(dedupeIdRes.stdout.includes('Dry-run preview'), 'hm dedupe claude --dry-run should print dry-run preview');

    // Verify ZERO filesystem mutations across all seeded directories
    assert.deepEqual(snapshotTree(localBin), beforeLocalBin, 'hm clean --dry-run must not mutate leftover artifacts');
    assert.deepEqual(snapshotTree(binA), beforeBinA, 'hm dedupe --dry-run must not mutate active harness dir');
    assert.deepEqual(snapshotTree(binB), beforeBinB, 'hm dedupe --dry-run must not mutate duplicate harness dir');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('cli-matrix: --json validity across all core read-only subcommands', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: true });
  try {
    const jsonMatrix = [
      {
        args: ['status', '--json', '--no-desktop'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.ok(Array.isArray(d.harnesses));
          assert.ok(Array.isArray(d.artifacts));
          assert.ok(Array.isArray(d.utilities));
          assert.equal(typeof d.ecosystemSummary, 'object');
        },
      },
      {
        args: ['discover', '--json', '--no-desktop'],
        validate: (d) => {
          assert.ok(Array.isArray(d) && d.length > 0);
          for (const it of d) {
            assert.ok(Array.isArray(it.worksWith), 'discover --json item should include worksWith array');
            assert.ok(
              it.worksWithLabel === null || typeof it.worksWithLabel === 'string',
              'discover --json item should include worksWithLabel string or null'
            );
          }
        },
      },
      {
        args: ['doctor', '--json'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.ok(d.summary && typeof d.summary === 'object');
          assert.ok(Array.isArray(d.items));
        },
      },
      {
        args: ['ecosystem', '--json'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.ok(Array.isArray(d.mcpServers));
          assert.ok(Array.isArray(d.skills));
          assert.ok(Array.isArray(d.lsps));
        },
      },
      {
        args: ['config', '--json'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.equal(typeof d.path, 'string');
          assert.ok(d.config && typeof d.config === 'object');
        },
      },
      {
        args: ['registry', 'status', '--json'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.ok(d.counts && typeof d.counts.total === 'number' && d.counts.total > 0);
        },
      },
      {
        args: ['mcp', '--json'],
        validate: (d) => assert.ok(Array.isArray(d)),
      },
      {
        args: ['skills', '--json'],
        validate: (d) => assert.ok(Array.isArray(d)),
      },
      {
        args: ['lsp', '--json'],
        validate: (d) => assert.ok(Array.isArray(d)),
      },
      {
        args: ['rules', '--json'],
        validate: (d) => assert.ok(Array.isArray(d)),
      },
      {
        args: ['desktop', '--json'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.ok(Array.isArray(d.installed));
        },
      },
      {
        args: ['ps', '--json'],
        validate: (d) => {
          assert.equal(typeof d, 'object');
          assert.ok(Array.isArray(d.activeProcesses));
        },
      },
    ];

    const results = await runBatch(jsonMatrix, 4, async (entry) => ({
      entry,
      res: await runHmAsync(entry.args, sandbox),
    }));

    for (const { entry, res } of results) {
      const label = `hm ${entry.args.join(' ')}`;
      assertCleanRun(res, label, 0);
      assert.equal(res.stderr.trim(), '', `${label}: expected clean empty stderr`);
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        assert.fail(`${label}: stdout was not valid JSON (${err.message})\nstdout:\n${res.stdout}`);
      }
      entry.validate(parsed);
    }
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('cli-matrix (#78): hm refresh --json & text mode redact credentials and return structured summary', async () => {
  const sandbox = createIsolatedSandbox({
    seedCaches: true,
    registryUrl: LOOPBACK_CREDENTIAL_REGISTRY_URL,
  });
  try {
    const stubUrl = writeFetchStubModule(sandbox.tmp, { failRegistry: true, hmTag: `v${PKG.version}` });
    const [jsonRes, textRes] = await Promise.all([
      runHmAsync(['refresh', '--json'], sandbox, { nodeArgs: ['--import', stubUrl] }),
      runHmAsync(['refresh'], sandbox, { nodeArgs: ['--import', stubUrl] }),
    ]);

    // Verify neither stdout nor stderr leaks URL credentials or query params
    for (const [label, res] of [
      ['hm refresh --json', jsonRes],
      ['hm refresh', textRes],
    ]) {
      assert.equal(res.error, undefined, `${label}: spawn error`);
      assert.equal(res.timedOut, false, `${label}: timed out`);
      assert.equal(res.signal, null, `${label}: signal ${res.signal}`);
      assert.equal(res.stdout.includes('\x1b'), false, `${label}: ANSI leak in stdout`);
      assert.equal(res.stderr.includes('\x1b'), false, `${label}: ANSI leak in stderr`);
      const combined = `${res.stdout}\n${res.stderr}`;
      assert.equal(combined.includes('demo-pass-redacted'), false, `${label}: leaked password from registryUrl`);
      assert.equal(combined.includes('demo_query_redacted'), false, `${label}: leaked query param from registryUrl`);
      assert.equal(combined.includes('demo-user'), false, `${label}: leaked username from registryUrl`);
    }

    const payload = JSON.parse(jsonRes.stdout);
    assert.equal(typeof payload.ok, 'boolean');
    assert.equal(jsonRes.status, payload.ok ? 0 : 1);
    assert.equal(typeof payload.refreshedAt, 'string');
    assert.ok(!Number.isNaN(Date.parse(payload.refreshedAt)), 'refreshedAt should be valid ISO timestamp');

    assert.equal(typeof payload.harnesses, 'object');
    assert.equal(typeof payload.harnesses.installed, 'number');
    assert.equal(typeof payload.harnesses.actionableUpdates, 'number');
    assert.equal(typeof payload.harnesses.skippedUpdates, 'number');

    assert.equal(typeof payload.registry, 'object');
    assert.equal(payload.registry.ok, false, 'failed registry fetch should report registry.ok=false');
    assert.equal(payload.registry.persisted, false, 'failed registry fetch must report persisted=false');
    assert.equal(payload.registry.cachedAvailable, true, 'pre-existing disk cache must still report cachedAvailable=true');
    assert.equal(typeof payload.registry.source, 'string');
    assert.ok(payload.registry.updatedAt === null || typeof payload.registry.updatedAt === 'string');
    assert.equal(typeof payload.registry.error, 'string');
    assert.ok(payload.registry.error.length > 0);

    assert.equal(typeof payload.selfUpdate, 'object');
    assert.equal(payload.selfUpdate.currentVersion, PKG.version);
    assert.ok(payload.selfUpdate.latestVersion === null || typeof payload.selfUpdate.latestVersion === 'string');
    assert.equal(typeof payload.selfUpdate.updateAvailable, 'boolean');
    assert.ok(payload.selfUpdate.error === null || typeof payload.selfUpdate.error === 'string');

    // Text mode output checks
    assert.equal(textRes.status, payload.ok ? 0 : 1);
    assert.ok(textRes.stdout.includes('Harnesses:'), 'hm refresh text mode should print Harnesses summary');
    assert.ok(textRes.stdout.includes('Catalog:'), 'hm refresh text mode should print Catalog summary');
    assert.ok(textRes.stdout.includes('hm CLI:'), 'hm refresh text mode should print hm CLI summary');
    assert.ok(textRes.stdout.includes(`v${PKG.version}`), 'hm refresh text mode should show current hm version');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('cli-matrix (#77): hm discover includes worksWith in --json and compact [works: ...] hint in text output', async () => {
  const longWorksLabel = 'Claude Code, OpenAI Codex, Gemini CLI, OpenCode, Cursor, Windsurf';
  const sandbox = createIsolatedSandbox({
    seedCaches: true,
    configPatch: {
      discoverLimitPerCategory: 50,
      customHarnesses: [
        {
          id: 'demo-exclusive-arr',
          name: 'Demo Exclusive Arr',
          commands: ['demo-exclusive-arr'],
          description: 'Custom test harness with worksWith array.',
          worksWith: ['claude', 'codex'],
          popularRank: 1,
        },
        {
          id: 'demo-exclusive-lbl',
          name: 'Demo Exclusive Lbl',
          commands: ['demo-exclusive-lbl'],
          description: 'Custom test harness with explicit worksWithLabel.',
          worksWith: ['claude'],
          worksWithLabel: 'Claude Code only',
          popularRank: 2,
        },
        {
          id: 'demo-long-lbl',
          name: 'Demo Long Lbl',
          commands: ['demo-long-lbl'],
          description: 'Custom test harness with very long worksWithLabel.',
          worksWith: ['claude', 'codex', 'gemini', 'opencode', 'cursor', 'windsurf'],
          worksWithLabel: longWorksLabel,
          popularRank: 3,
        },
        {
          id: 'demo-universal-cli',
          name: 'Demo Universal Cli',
          commands: ['demo-universal-cli'],
          description: 'Custom universal harness.',
          worksWith: ['any'],
          popularRank: 4,
        },
      ],
    },
  });

  try {
    const [jsonRes, textRes] = await Promise.all([
      runHmAsync(['discover', 'cli', '--json', '--no-desktop'], sandbox),
      runHmAsync(['discover', 'cli', '--no-desktop'], sandbox),
    ]);

    assertCleanRun(jsonRes, 'hm discover cli --json --no-desktop', 0);
    assertCleanRun(textRes, 'hm discover cli --no-desktop', 0);

    const items = JSON.parse(jsonRes.stdout);
    const byId = new Map(items.map((it) => [it.id, it]));

    assert.deepEqual(byId.get('demo-exclusive-arr')?.worksWith, ['claude', 'codex']);
    assert.equal(byId.get('demo-exclusive-arr')?.worksWithLabel, 'Claude Code · Codex');

    assert.deepEqual(byId.get('demo-exclusive-lbl')?.worksWith, ['claude']);
    assert.equal(byId.get('demo-exclusive-lbl')?.worksWithLabel, 'Claude Code only');

    assert.equal(byId.get('demo-universal-cli')?.worksWithLabel, 'Any CLI / Editor');

    // Text output should show compact [works: ...] hints for non-universal entries without overflowing
    assert.ok(
      textRes.stdout.includes('[works: Claude Code · Codex]'),
      'text output should include [works: Claude Code · Codex]'
    );
    assert.ok(
      textRes.stdout.includes('[works: Claude Code only]'),
      'text output should include [works: Claude Code only]'
    );
    assert.equal(
      textRes.stdout.includes(`[works: ${longWorksLabel}]`),
      false,
      'overly long worksWithLabel should be truncated to avoid overflowing lines'
    );
    assert.equal(
      textRes.stdout.includes('[works: Any CLI / Editor]'),
      false,
      'universal CLI items should not clutter output with [works: Any CLI / Editor]'
    );
  } finally {
    rmTemp(sandbox.tmp);
  }
});

function writeVersionedHarnessFixture(binDir, name, npmPkg, version) {
  if (process.platform === 'win32') {
    const pkgDir = path.join(binDir, 'node_modules', ...npmPkg.split('/'));
    const scriptPath = path.join(pkgDir, 'bin', `${name}.js`);
    fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
    fs.writeFileSync(
      path.join(pkgDir, 'package.json'),
      JSON.stringify({ name: npmPkg, version, bin: { [name]: `bin/${name}.js` } }),
      'utf8'
    );
    fs.writeFileSync(scriptPath, `console.log(${JSON.stringify(version)});\n`, 'utf8');
    fs.writeFileSync(
      path.join(binDir, `${name}.cmd`),
      formatWindowsNpmCmdShim(path.relative(binDir, scriptPath)),
      { encoding: 'utf8', mode: 0o755 }
    );
    return;
  }
  fs.writeFileSync(path.join(binDir, name), `#!/bin/sh\necho ${version}\n`, { encoding: 'utf8', mode: 0o755 });
}

test('cli-matrix (#78): hm refresh --json respects ignoredHarnesses and pinnedVersions in update counts', async () => {
  const tmpBin = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cli-matrix-bin-'));
  const baselineSandbox = createIsolatedSandbox({
    seedCaches: true,
    extraPathDirs: [tmpBin],
  });
  const patchedSandbox = createIsolatedSandbox({
    seedCaches: true,
    extraPathDirs: [tmpBin],
    configPatch: {
      ignoredHarnesses: ['claude'],
      pinnedVersions: { codex: '0.0.1' },
    },
  });
  try {
    writeVersionedHarnessFixture(tmpBin, 'claude', '@anthropic-ai/claude-code', '0.0.1');
    writeVersionedHarnessFixture(tmpBin, 'codex', '@openai/codex', '0.0.1');
    if (process.platform === 'win32') {
      for (const sb of [baselineSandbox, patchedSandbox]) {
        for (const k of Object.keys(sb.env)) {
          if (k.toLowerCase() === 'npm_config_prefix') delete sb.env[k];
        }
        sb.env.npm_config_prefix = tmpBin;
      }
    }
    const stubUrl = writeFetchStubModule(tmpBin, { failRegistry: false, version: '9.9.9', hmTag: `v${PKG.version}` });

    const baseRes = await runHmAsync(['refresh', '--json'], baselineSandbox, { nodeArgs: ['--import', stubUrl] });
    assert.equal(baseRes.error, undefined);
    assert.equal(baseRes.timedOut, false);
    const basePayload = JSON.parse(baseRes.stdout);

    const res = await runHmAsync(['refresh', '--json'], patchedSandbox, { nodeArgs: ['--import', stubUrl] });
    assert.equal(res.error, undefined);
    assert.equal(res.timedOut, false);
    assert.equal(res.signal, null);
    assert.equal(res.stdout.includes('\x1b'), false);

    const payload = JSON.parse(res.stdout);
    assert.equal(res.status, payload.ok ? 0 : 1);
    assert.equal(typeof payload.harnesses.manualUpdates, 'number');
    assert.equal(typeof payload.harnesses.failedChecks, 'number');
    assert.equal(typeof payload.registry.persisted, 'boolean');
    assert.ok(payload.harnesses.installed >= 2, 'should detect both seeded harnesses');
    assert.equal(
      payload.harnesses.skippedUpdates - basePayload.harnesses.skippedUpdates,
      2,
      `ignored claude and pinned codex (v0.0.1 < latest) must add +2 skippedUpdates over baseline (base=${JSON.stringify(basePayload.harnesses)}, patched=${JSON.stringify(payload.harnesses)})`
    );
    assert.ok(
      payload.harnesses.actionableUpdates <= basePayload.harnesses.actionableUpdates,
      'ignoring and pinning must not increase actionableUpdates relative to baseline'
    );
    if (basePayload.harnesses.actionableUpdates >= 2) {
      assert.equal(
        basePayload.harnesses.actionableUpdates - payload.harnesses.actionableUpdates,
        2,
        'ignoring claude and pinning codex should remove both from actionableUpdates'
      );
    }
  } finally {
    rmTemp(baselineSandbox.tmp);
    rmTemp(patchedSandbox.tmp);
    rmTemp(tmpBin);
  }
});
