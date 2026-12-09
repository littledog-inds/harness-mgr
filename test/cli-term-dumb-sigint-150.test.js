import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { EventEmitter, getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import * as shared from '../src/cli/shared.js';
import { cmdStatus, cmdRefresh, cmdDesktop, cmdPs } from '../src/cli/status.js';
import { cmdUpdate, cmdDiscover, cmdRegistry, cmdSelfUpdate, cmdInstall } from '../src/cli/packages.js';
import { runTui } from '../src/tui.js';
import { getEffectiveCatalog } from '../src/catalog.js';
import { loadBundledRegistry, writeCachedRemoteRegistry, refreshRemoteRegistry } from '../src/registry.js';
import { writeVersionCache, checkLatestVersions, fetchJson } from '../src/versions.js';
import { execCapture, scanHostHarnesses } from '../src/scanner.js';
import { scanWslDistro, terminateWslDistro, shutdownWsl } from '../src/wsl.js';
import { checkSelfUpdate, runSelfUpdate, hasActiveProtectedSwap } from '../src/self-update.js';
import { runStreamingCommand, forceKillActiveStreamingProcesses } from '../src/updater.js';
import { withoutV8Coverage } from '../scripts/lib/v8-coverage-env.mjs';

const HAS_MODULE_REGISTER = typeof Module.register === 'function';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/;
const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';

function buildMinimalPath() {
  const dirs = [path.dirname(process.execPath)];
  if (process.platform === 'win32') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    dirs.push(path.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(path.delimiter);
}

function createIsolatedSandbox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-'));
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

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });

  const now = Math.trunc(Date.now());
  const versionCache = { schemaVersion: 2, installedById: {}, binaryVersions: {} };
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
    if (Array.isArray(item?.npmPackages)) {
      for (const pkg of item.npmPackages) {
        if (typeof pkg === 'string' && pkg.trim()) {
          versionCache[`npm:${pkg.trim()}`] = { version: '1.0.0', ts: now };
        }
      }
    }
    if (typeof item?.githubRepo === 'string' && item.githubRepo.trim()) {
      versionCache[`stars:${item.githubRepo.trim()}`] = { stars: 1000, ts: now };
    }
  }
  writeVersionCache(versionCache, { cacheDir });
  writeCachedRemoteRegistry(loadBundledRegistry(), LOOPBACK_REGISTRY_URL, now, cacheDir);
  fs.writeFileSync(
    path.join(cacheDir, 'self-update-cache.json'),
    JSON.stringify(
      {
        latestVersion: PKG.version,
        checkedAt: now,
        releaseUrl: 'https://github.com/ookla-ariel-ride/harness-mgr/releases',
        publishedAt: null,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        detectDesktopApps: false,
        registryUrl: LOOPBACK_REGISTRY_URL,
      },
      null,
      2
    ),
    'utf8'
  );

  const env = { ...process.env };
  for (const key of [
    'NO_COLOR',
    'FORCE_COLOR',
    'TERM',
    'CI',
    'WT_SESSION',
    'CONEMUPID',
    'HM_DEBUG',
    'HM_THEME',
  ]) {
    delete env[key];
  }
  env.PATH = buildMinimalPath();
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = appdata;
  env.LOCALAPPDATA = localappdata;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.HM_CONFIG_DIR = configDir;

  return {
    tmp,
    work,
    env,
    cleanup() {
      fs.rmSync(tmp, { recursive: true, force: true });
    },
  };
}

function createMockTty() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.rawModeHistory = [];
  stdin.setRawMode = (flag) => {
    stdin.rawModeHistory.push(Boolean(flag));
    return stdin;
  };

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 34;
  stdout.chunks = [];
  const origOutWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origOutWrite(chunk, ...rest);
  };
  stdout.getOutput = () => stdout.chunks.join('');

  const stderr = new PassThrough();
  stderr.isTTY = true;
  stderr.chunks = [];
  const origErrWrite = stderr.write.bind(stderr);
  stderr.write = (chunk, ...rest) => {
    stderr.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origErrWrite(chunk, ...rest);
  };
  stderr.getOutput = () => stderr.chunks.join('');

  return { stdin, stdout, stderr };
}

function writeHookFiles(hookDir, loaderSource, registerExtra = '') {
  const loaderPath = path.join(hookDir, 'loader.mjs');
  const registerPath = path.join(hookDir, 'register.mjs');
  fs.writeFileSync(loaderPath, loaderSource, 'utf8');
  fs.writeFileSync(
    registerPath,
    `import { register } from 'node:module';\nregister(${JSON.stringify(pathToFileURL(loaderPath).href)});\n${registerExtra}`,
    'utf8'
  );
  return pathToFileURL(registerPath).href;
}

// ── 1. TERM=dumb detection & graceful fallback ──────────────────────────────

test('#150: isDumbTerminal detects TERM=dumb case-insensitively and ignores normal/unset TERM', () => {
  assert.equal(typeof shared.isDumbTerminal, 'function', 'shared.isDumbTerminal must be exported');
  assert.equal(shared.isDumbTerminal({ TERM: 'dumb' }), true);
  assert.equal(shared.isDumbTerminal({ TERM: 'DUMB' }), true);
  assert.equal(shared.isDumbTerminal({ TERM: '  dumb  ' }), true);
  assert.equal(shared.isDumbTerminal({ TERM: 'xterm-256color' }), false);
  assert.equal(shared.isDumbTerminal({ TERM: '' }), false);
  assert.equal(shared.isDumbTerminal({}), false);
});

test('#150: runTui with TERM=dumb returns null cleanly without alt-screen, ANSI escapes, or raw mode', async () => {
  const { stdin, stdout, stderr } = createMockTty();
  const signalTarget = new EventEmitter();
  const exitCodes = [];

  const res = await runTui({
    stdin,
    stdout,
    stderr,
    env: { TERM: 'dumb' },
    signalTarget,
    exitFn: (code) => exitCodes.push(code),
  });

  assert.equal(res, null, 'runTui must return null on TERM=dumb');
  assert.equal(stdout.getOutput(), '', 'runTui must write zero bytes (no alt-screen/ANSI) to stdout on TERM=dumb');
  assert.deepEqual(stdin.rawModeHistory, [], 'runTui must never enable raw mode on TERM=dumb');
  assert.deepEqual(exitCodes, [], 'runTui must not force-exit on TERM=dumb');
  assert.match(stderr.getOutput(), /TERM=dumb/i, 'runTui must emit an actionable TERM=dumb hint to stderr');
  assert.equal(ANSI_ESCAPE_RE.test(stderr.getOutput()), false, 'TERM=dumb stderr hint must contain zero ANSI escapes');
});

test('#150: bare `hm` with TERM=dumb (even with FORCE_COLOR=1) falls back to plain status with zero ANSI and exit 0', () => {
  const sandbox = createIsolatedSandbox();
  try {
    const res = spawnSync(process.execPath, [BIN_PATH], {
      cwd: sandbox.work,
      env: { ...sandbox.env, TERM: 'dumb', FORCE_COLOR: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
      windowsHide: true,
    });

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
    assert.equal(res.signal, null);
    assert.match(res.stderr, /TERM=dumb/i, 'stderr must explain TERM=dumb fallback');
    assert.match(res.stderr, /xterm-256color/i, 'stderr hint must suggest setting TERM=xterm-256color');
    assert.equal(ANSI_ESCAPE_RE.test(res.stdout), false, `stdout must emit zero ANSI escapes under TERM=dumb: ${JSON.stringify(res.stdout.slice(0, 200))}`);
    assert.equal(ANSI_ESCAPE_RE.test(res.stderr), false, `stderr must emit zero ANSI escapes under TERM=dumb: ${JSON.stringify(res.stderr)}`);
    assert.match(res.stdout, /HARNESS/, 'stdout must render plain status table');
    assert.match(res.stdout, /installed/, 'stdout must include status summary line');
  } finally {
    sandbox.cleanup();
  }
});

test('#150: bare `hm` with TERM=dumb on a simulated TTY falls back to plain status instead of launching TUI', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-tty-dumb-'));
  try {
    const registerUrl = writeHookFiles(
      hookDir,
      `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/tui.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export async function runTui() { throw new Error("TUI must not launch under TERM=dumb"); }',
          };
        }
        return nextLoad(url, context);
      }
      `,
      `
      Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      `
    );

    const res = spawnSync(process.execPath, ['--import', registerUrl, BIN_PATH], {
      cwd: sandbox.work,
      env: { ...sandbox.env, TERM: 'dumb' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 25_000,
      windowsHide: true,
    });

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stderr, /TERM=dumb/i);
    assert.equal(ANSI_ESCAPE_RE.test(res.stdout), false, 'stdout must emit zero ANSI escapes under TERM=dumb TTY');
    assert.equal(ANSI_ESCAPE_RE.test(res.stderr), false, 'stderr must emit zero ANSI escapes under TERM=dumb TTY');
    assert.match(res.stdout, /HARNESS/, 'must fall back to plain status output');
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

// ── 2. Help documentation parity ────────────────────────────────────────────

test('#150: `hm --help` documents NO_COLOR, FORCE_COLOR, --no-color, and TERM=dumb', () => {
  const res = spawnSync(process.execPath, [BIN_PATH, '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 15_000,
    windowsHide: true,
  });

  assert.equal(res.status, 0, `hm --help failed: ${res.stderr}`);
  assert.match(res.stdout, /--no-color/);
  assert.match(res.stdout, /\bNO_COLOR\b/);
  assert.match(res.stdout, /\bFORCE_COLOR\b/);
  assert.match(res.stdout, /TERM=dumb/);
});

// ── 3. Signal handler & AbortController unit tests ──────────────────────────

test('#150: installCliSignalHandlers handles 1st SIGINT (130), 2nd SIGINT force-exit (130), SIGTERM (143), and cleanup', () => {
  assert.equal(typeof shared.installCliSignalHandlers, 'function', 'shared.installCliSignalHandlers must be exported');

  // SIGINT: 1st aborts + writes notice + records 130; 2nd force-exits 130
  const ctrl1 = new AbortController();
  const target1 = new EventEmitter();
  const errChunks1 = [];
  const exitCodes1 = [];
  const h1 = shared.installCliSignalHandlers(ctrl1, {
    signalTarget: target1,
    stderr: { write: (s) => errChunks1.push(String(s)) },
    exitFn: (code) => exitCodes1.push(code),
  });

  assert.equal(h1.getCancelExitCode(), null);
  target1.emit('SIGINT');
  assert.equal(ctrl1.signal.aborted, true, '1st SIGINT must abort controller');
  assert.equal(h1.getCancelExitCode(), 130);
  assert.deepEqual(exitCodes1, [], '1st SIGINT must not immediately force-exit');
  assert.match(errChunks1.join(''), /Interrupted — cancelling in-flight operations/i);

  target1.emit('SIGINT');
  assert.deepEqual(exitCodes1, [130], '2nd SIGINT must immediately force-exit with 130');

  h1.cleanup();
  assert.equal(getEventListeners(target1, 'SIGINT').length, 0, 'cleanup must detach SIGINT listener');
  assert.equal(getEventListeners(target1, 'SIGTERM').length, 0, 'cleanup must detach SIGTERM listener');

  // SIGTERM: aborts + writes notice + records 143
  const ctrl2 = new AbortController();
  const target2 = new EventEmitter();
  const errChunks2 = [];
  const exitCodes2 = [];
  const h2 = shared.installCliSignalHandlers(ctrl2, {
    signalTarget: target2,
    stderr: { write: (s) => errChunks2.push(String(s)) },
    exitFn: (code) => exitCodes2.push(code),
  });

  target2.emit('SIGTERM');
  assert.equal(ctrl2.signal.aborted, true, 'SIGTERM must abort controller');
  assert.equal(h2.getCancelExitCode(), 143);
  assert.match(errChunks2.join(''), /Interrupted — cancelling in-flight operations/i);
  h2.cleanup();
  assert.equal(getEventListeners(target2, 'SIGTERM').length, 0);
});

test('#150: createCliContext attaches ctx.signal and pre-aborted ctx.signal cancels cmdStatus, cmdRefresh, and cmdUpdate immediately', async () => {
  const controller = new AbortController();
  controller.abort();

  const statusParsed = shared.parseCliArgs(['status', '--json']);
  const statusCtx = shared.createCliContext(statusParsed, { signal: controller.signal });
  assert.strictEqual(statusCtx.signal, controller.signal, 'createCliContext must attach opts.signal to ctx.signal');
  await assert.rejects(
    () => cmdStatus(statusCtx, false),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
    'cmdStatus must reject promptly with AbortError when ctx.signal is pre-aborted'
  );

  const refreshParsed = shared.parseCliArgs(['refresh', '--json']);
  const refreshCtx = shared.createCliContext(refreshParsed, { signal: controller.signal });
  await assert.rejects(
    () => cmdRefresh(refreshCtx),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
    'cmdRefresh must reject promptly with AbortError when ctx.signal is pre-aborted'
  );

  const updateParsed = shared.parseCliArgs(['update', '--all']);
  const updateCtx = shared.createCliContext(updateParsed, { signal: controller.signal });
  await assert.rejects(
    () => cmdUpdate(updateCtx),
    (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR',
    'cmdUpdate must reject promptly with AbortError when ctx.signal is pre-aborted'
  );
});

// ── 4. Mid-flight SIGINT / SIGTERM cancellation in real bin/hm.js subprocesses ──

test('#150: mid-flight SIGINT on `hm status` aborts scans, exits 130, prints concise notice, and suppresses bug-report URL', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-sigint-status-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/scanner.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanHostHarnesses(opts = {}) {
                globalThis.__hm150 = globalThis.__hm150 || {};
                globalThis.__hm150.hostSignal = opts?.signal || null;
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ harnesses: [], artifacts: [] }), 10000);
                  opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    resolve({ harnesses: [], artifacts: [] });
                  }, { once: true });
                  setTimeout(() => {
                    if (process.platform === 'win32') process.emit('SIGINT');
                    else process.kill(process.pid, 'SIGINT');
                  }, 30);
                });
              }
            \`,
          };
        }
        if (url.endsWith('/src/desktop.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanDesktopApps(opts = {}) {
                globalThis.__hm150 = globalThis.__hm150 || {};
                globalThis.__hm150.desktopSignal = opts?.signal || null;
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ apps: [], installed: [], appxAvailable: true }), 10000);
                  opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    resolve({ apps: [], installed: [], appxAvailable: true });
                  }, { once: true });
                });
              }
              export function attachDesktopApps() {}
            \`,
          };
        }
        if (url.endsWith('/src/utilities.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function getInstalledUtilitiesAsync(opts = {}) {
                globalThis.__hm150 = globalThis.__hm150 || {};
                globalThis.__hm150.utilSignal = opts?.signal || null;
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve([]), 10000);
                  opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    resolve([]);
                  }, { once: true });
                });
              }
              export async function checkUtilityLatestVersions() {}
            \`,
          };
        }
        if (url.endsWith('/src/ecosystem.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanEcosystemAsync(opts = {}) {
                globalThis.__hm150 = globalThis.__hm150 || {};
                globalThis.__hm150.ecoSignal = opts?.signal || null;
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }), 10000);
                  opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    resolve({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] });
                  }, { once: true });
                });
              }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(
      hookDir,
      loaderSource,
      `
      process.on('beforeExit', () => {
        const s = globalThis.__hm150 || {};
        process.stderr.write('SIGNALS=' + JSON.stringify({
          host: Boolean(s.hostSignal?.aborted),
          desktop: Boolean(s.desktopSignal?.aborted),
          util: Boolean(s.utilSignal?.aborted),
          eco: Boolean(s.ecoSignal?.aborted),
        }) + '\\n');
      });
      `
    );

    const res = spawnSync(
      process.execPath,
      ['--import', registerUrl, BIN_PATH, 'status', '--desktop'],
      {
        cwd: sandbox.work,
        env: { ...sandbox.env, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      }
    );

    assert.equal(res.status, 130, `expected exit 130 on SIGINT, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stderr, /Interrupted — cancelling in-flight operations/i);
    assert.doesNotMatch(res.stderr, /Fatal error/i, 'SIGINT cancellation must not print Fatal error');
    assert.doesNotMatch(res.stderr, /Please report this bug|issues\/new/i, 'SIGINT cancellation must not print bug-report URL');
    assert.equal(res.stdout.trim(), '', 'aborted status command must not emit partial stdout table');

    const sigMatch = res.stderr.match(/SIGNALS=(\{[^\n]+\})/);
    assert.ok(sigMatch, `expected SIGNALS summary in stderr: ${res.stderr}`);
    assert.deepEqual(JSON.parse(sigMatch[1]), {
      host: true,
      desktop: true,
      util: true,
      eco: true,
    });
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150: mid-flight SIGTERM on `hm refresh` cancels promptly, exits 143, and suppresses bug-report URL', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-sigterm-refresh-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/scanner.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanHostHarnesses() {
                return { harnesses: [], artifacts: [] };
              }
            \`,
          };
        }
        if (url.endsWith('/src/versions.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function checkLatestVersions(h, opts = {}) {
                return await new Promise((resolve) => {
                  const t = setTimeout(resolve, 10000);
                  opts?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve(); }, { once: true });
                });
              }
              export function compareSemver() { return 0; }
            \`,
          };
        }
        if (url.endsWith('/src/registry.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function refreshRemoteRegistry(opts = {}) {
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ ok: true }), 10000);
                  opts?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve({ ok: false, error: 'aborted' }); }, { once: true });
                  setTimeout(() => {
                    if (process.platform === 'win32') process.emit('SIGTERM');
                    else process.kill(process.pid, 'SIGTERM');
                  }, 30);
                });
              }
              export function getRegistryStatus() { return { source: 'bundled', counts: { total: 0 } }; }
              export function readCachedRemoteRegistry() { return null; }
            \`,
          };
        }
        if (url.endsWith('/src/self-update.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function checkSelfUpdate(opts = {}) {
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ currentVersion: '2.6.1', latestVersion: '2.6.1', updateAvailable: false }), 10000);
                  opts?.signal?.addEventListener('abort', () => { clearTimeout(t); resolve({ currentVersion: '2.6.1', latestVersion: null, updateAvailable: false, error: 'aborted' }); }, { once: true });
                });
              }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(hookDir, loaderSource);

    const res = spawnSync(process.execPath, ['--import', registerUrl, BIN_PATH, 'refresh'], {
      cwd: sandbox.work,
      env: { ...sandbox.env, NO_COLOR: '1' },
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      timeout: 15_000,
      windowsHide: true,
    });

    assert.equal(res.status, 143, `expected exit 143 on SIGTERM, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stderr, /Interrupted — cancelling in-flight operations/i);
    assert.doesNotMatch(res.stderr, /Fatal error|Please report this bug|issues\/new/i);
    assert.equal(res.stdout.trim(), '', 'aborted refresh must not print summary output');
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150: mid-flight SIGINT on `hm update --all` passes signal to updateHostHarness, stops loop cleanly, and exits 130', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-sigint-update-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/scanner.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanHostHarnesses() {
                return {
                  harnesses: [
                    {
                      id: 'h1',
                      name: 'Harness One',
                      installed: true,
                      installedVersion: '1.0.0',
                      latestVersion: '2.0.0',
                      updateStatus: 'outdated',
                      commands: ['h1'],
                      updateAction: { cmd: 'echo', args: ['h1'] },
                    },
                    {
                      id: 'h2',
                      name: 'Harness Two',
                      installed: true,
                      installedVersion: '1.0.0',
                      latestVersion: '2.0.0',
                      updateStatus: 'outdated',
                      commands: ['h2'],
                      updateAction: { cmd: 'echo', args: ['h2'] },
                    },
                  ],
                  artifacts: [],
                };
              }
            \`,
          };
        }
        if (url.endsWith('/src/versions.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export async function checkLatestVersions() {}',
          };
        }
        if (url.endsWith('/src/updater.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function updateHostHarness(h, onLine, opts = {}) {
                globalThis.__hm150Updates = globalThis.__hm150Updates || [];
                globalThis.__hm150Updates.push({ id: h.id, hasSignal: Boolean(opts?.signal) });
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ ok: true }), 10000);
                  opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    resolve({ ok: false, cancelled: true });
                  }, { once: true });
                  setTimeout(() => {
                    if (process.platform === 'win32') process.emit('SIGINT');
                    else process.kill(process.pid, 'SIGINT');
                  }, 30);
                });
              }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(
      hookDir,
      loaderSource,
      `
      process.on('beforeExit', () => {
        process.stderr.write('UPDATES=' + JSON.stringify(globalThis.__hm150Updates || []) + '\\n');
      });
      `
    );

    const res = spawnSync(
      process.execPath,
      ['--import', registerUrl, BIN_PATH, 'update', '--all'],
      {
        cwd: sandbox.work,
        env: { ...sandbox.env, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      }
    );

    assert.equal(res.status, 130, `expected exit 130 on SIGINT, got ${res.status}; stderr=${res.stderr}`);
    assert.match(res.stderr, /Interrupted — cancelling in-flight operations/i);
    assert.doesNotMatch(res.stderr, /Fatal error|Please report this bug|issues\/new/i);

    const m = res.stderr.match(/UPDATES=(\[[^\n]+\])/);
    assert.ok(m, `expected UPDATES summary in stderr: ${res.stderr}`);
    assert.deepEqual(
      JSON.parse(m[1]),
      [{ id: 'h1', hasSignal: true }],
      'must pass signal to updateHostHarness and stop loop before h2'
    );
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150: 2nd SIGINT during hung update skips cleanup and force-exits immediately with 130', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-sigint-double-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/scanner.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function scanHostHarnesses() {
                return {
                  harnesses: [
                    {
                      id: 'h1',
                      name: 'Harness One',
                      installed: true,
                      installedVersion: '1.0.0',
                      latestVersion: '2.0.0',
                      updateStatus: 'outdated',
                      commands: ['h1'],
                      updateAction: { cmd: 'echo', args: ['h1'] },
                    },
                  ],
                  artifacts: [],
                };
              }
            \`,
          };
        }
        if (url.endsWith('/src/versions.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'export async function checkLatestVersions() {}',
          };
        }
        if (url.endsWith('/src/updater.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function updateHostHarness() {
                // Intentionally ignore 1st abort to simulate hung cleanup; emit 2nd SIGINT shortly after
                return await new Promise((resolve) => {
                  setTimeout(() => resolve({ ok: true }), 15000);
                  setTimeout(() => {
                    if (process.platform === 'win32') process.emit('SIGINT');
                    else process.kill(process.pid, 'SIGINT');
                  }, 30);
                  setTimeout(() => {
                    if (process.platform === 'win32') process.emit('SIGINT');
                    else process.kill(process.pid, 'SIGINT');
                  }, 80);
                });
              }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(hookDir, loaderSource);

    const startMs = Date.now();
    const res = spawnSync(
      process.execPath,
      ['--import', registerUrl, BIN_PATH, 'update', 'h1'],
      {
        cwd: sandbox.work,
        env: { ...sandbox.env, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 10_000,
        windowsHide: true,
      }
    );
    const elapsedMs = Date.now() - startMs;

    assert.equal(res.status, 130, `expected exit 130 on 2nd SIGINT, got ${res.status}; stderr=${res.stderr}`);
    assert.ok(elapsedMs < 5000, `2nd SIGINT must force-exit promptly, took ${elapsedMs}ms`);
    assert.match(res.stderr, /Interrupted — cancelling in-flight operations/i);
    assert.doesNotMatch(res.stderr, /Fatal error|Please report this bug|issues\/new/i);
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150: pre-aborted ctx.signal cancels cmdDiscover, cmdRegistry, cmdSelfUpdate, cmdInstall, cmdDesktop, cmdPs and raceWithAbort detaches listeners', async () => {
  const controller = new AbortController();
  controller.abort();

  for (const [args, fn, name] of [
    [['discover'], cmdDiscover, 'cmdDiscover'],
    [['registry', 'update'], cmdRegistry, 'cmdRegistry'],
    [['self-update', '--check'], cmdSelfUpdate, 'cmdSelfUpdate'],
    [['install', 'gemini'], cmdInstall, 'cmdInstall'],
    [['desktop'], cmdDesktop, 'cmdDesktop'],
    [['ps'], cmdPs, 'cmdPs'],
  ]) {
    const parsed = shared.parseCliArgs(args);
    const ctx = shared.createCliContext(parsed, { signal: controller.signal });
    await assert.rejects(
      () => fn(ctx),
      (err) => shared.isAbortError(err),
      `${name} must reject immediately with AbortError when ctx.signal is pre-aborted`
    );
  }

  // Verify raceWithAbort cleans up abort listener on normal completion
  const liveCtrl = new AbortController();
  const val = await shared.raceWithAbort(Promise.resolve(42), liveCtrl.signal);
  assert.equal(val, 42);
  assert.equal(
    getEventListeners(liveCtrl.signal, 'abort').length,
    0,
    'raceWithAbort must detach abort listener after promise settles'
  );
});

// ── 5. Round 1 adversarial review regression tests ──────────────────────────

test('#150 review #1: non-signal-aware commands (dedupe, config, doctor) do not install CLI SIGINT/SIGTERM interception', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-scope-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/cli/doctor.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function cmdDedupe(ctx) {
                console.log(JSON.stringify({
                  hasSignal: Boolean(ctx.signal),
                  sigintListeners: process.listenerCount('SIGINT'),
                  sigtermListeners: process.listenerCount('SIGTERM'),
                }));
              }
              export async function cmdDoctor(ctx) {
                console.log(JSON.stringify({
                  hasSignal: Boolean(ctx.signal),
                  sigintListeners: process.listenerCount('SIGINT'),
                  sigtermListeners: process.listenerCount('SIGTERM'),
                }));
              }
              export async function cmdRepair() {}
              export async function cmdClean() {}
              export function getDedupeActiveCopyUnsafeReason() { return null; }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(hookDir, loaderSource);

    for (const subcmd of ['dedupe', 'doctor']) {
      const res = spawnSync(process.execPath, ['--import', registerUrl, BIN_PATH, subcmd], {
        cwd: sandbox.work,
        env: { ...sandbox.env, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      });
      assert.equal(res.status, 0, `${subcmd} failed: ${res.stderr}`);
      const parsed = JSON.parse(res.stdout.trim());
      assert.deepEqual(
        parsed,
        { hasSignal: false, sigintListeners: 0, sigtermListeners: 0 },
        `hm ${subcmd} must not intercept SIGINT/SIGTERM or suppress Node default signal termination`
      );
    }
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150 review #2 & #7: 2nd Ctrl+C (and Ctrl+C after SIGTERM) force-kills active streaming child even if it traps SIGTERM', async () => {
  // Part A: Ctrl+C after SIGTERM immediately triggers force-exit + onForceExit
  {
    const ctrl = new AbortController();
    const target = new EventEmitter();
    const exitCodes = [];
    let forceExitCalls = 0;
    const h = shared.installCliSignalHandlers(ctrl, {
      signalTarget: target,
      stderr: { write: () => {} },
      exitFn: (code) => exitCodes.push(code),
      onForceExit: () => {
        forceExitCalls += 1;
      },
      runGlobalHooks: false,
    });

    target.emit('SIGTERM');
    assert.equal(ctrl.signal.aborted, true);
    assert.equal(h.getCancelExitCode(), 143);
    assert.equal(forceExitCalls, 0);
    assert.deepEqual(exitCodes, []);

    target.emit('SIGINT');
    assert.equal(forceExitCalls, 1, 'Ctrl+C during active SIGTERM cancellation must trigger force-exit hook');
    assert.deepEqual(exitCodes, [130], 'Ctrl+C during active SIGTERM cancellation must force-exit 130');
    h.cleanup();
  }

  // Part B: Real child process trapping SIGTERM is SIGKILLed by forceKillActiveStreamingProcesses on 2nd SIGINT
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  };

  const ctrl = new AbortController();
  const target = new EventEmitter();
  const exitCodes = [];
  const h = shared.installCliSignalHandlers(ctrl, {
    signalTarget: target,
    stderr: { write: () => {} },
    exitFn: (code) => exitCodes.push(code),
  });

  let childPid = null;
  let readyResolve;
  const readyPromise = new Promise((r) => {
    readyResolve = r;
  });

  const trapScript = [
    "process.on('SIGTERM', () => {});",
    "console.log('PID=' + process.pid);",
    'setInterval(() => {}, 1000);',
  ].join(' ');

  const cmdPromise = runStreamingCommand(process.execPath, ['-e', trapScript], {
    env: withoutV8Coverage(), // #431: force-killed fixture
    signal: ctrl.signal,
    onLine: (line) => {
      const m = String(line).match(/^PID=(\d+)$/);
      if (m) {
        childPid = Number(m[1]);
        readyResolve();
      }
    },
  });

  let readyTimer = null;
  try {
    await Promise.race([
      readyPromise,
      new Promise((_, rej) => {
        readyTimer = setTimeout(() => rej(new Error('Timed out waiting for child PID')), 5000);
      }),
    ]);
    assert.ok(Number.isInteger(childPid) && childPid > 0, `expected valid child PID, got ${childPid}`);
    assert.equal(isPidAlive(childPid), true, 'child should be alive before signals');

    // 1st SIGINT aborts controller (sends SIGTERM on POSIX, taskkill on Win)
    target.emit('SIGINT');
    assert.equal(ctrl.signal.aborted, true);

    // 2nd SIGINT invokes forceKillActiveStreamingProcesses() via registered force-exit hook before exitFn(130)
    target.emit('SIGINT');
    assert.deepEqual(exitCodes, [130], '2nd SIGINT must call exitFn(130)');

    // Wait briefly for OS reaping and verify child is genuinely dead
    const deadline = Date.now() + 3000;
    while (Date.now() < deadline && isPidAlive(childPid)) {
      await new Promise((r) => setTimeout(r, 25));
    }
    assert.equal(isPidAlive(childPid), false, `Trapped child PID ${childPid} must be dead after 2nd SIGINT force-kill`);

    const res = await cmdPromise;
    assert.equal(res.cancelled, true);
    assert.equal(forceKillActiveStreamingProcesses(), 0, 'no active streaming children should remain');
  } finally {
    if (readyTimer) clearTimeout(readyTimer);
    h.cleanup();
    if (!ctrl.signal.aborted) ctrl.abort();
    forceKillActiveStreamingProcesses();
    if (childPid && isPidAlive(childPid)) {
      try {
        process.kill(childPid, 'SIGKILL');
      } catch {}
    }
    await cmdPromise.catch(() => {});
  }
});

test('#150 review #3: execCapture kills child on mid-flight AbortSignal and scanHostHarnesses/scanWslDistro skip cache writes on abort', async () => {
  // 1. execCapture mid-flight abort kills real child and detaches abort listener
  const ctrl = new AbortController();
  const startMs = Date.now();
  setTimeout(() => ctrl.abort(), 60);
  const res = await execCapture(process.execPath, ['-e', 'setTimeout(() => {}, 15000);'], {
    env: withoutV8Coverage(), // #431: aborted (force-killed) fixture
    timeoutMs: 10_000,
    signal: ctrl.signal,
  });
  const elapsedMs = Date.now() - startMs;
  assert.equal(res.aborted, true, 'execCapture must mark result aborted');
  assert.equal(res.timedOut, false);
  assert.ok(elapsedMs < 3000, `execCapture abort must settle promptly, took ${elapsedMs}ms`);
  assert.equal(getEventListeners(ctrl.signal, 'abort').length, 0, 'execCapture must detach abort listener');

  // 2. Pre-aborted scanHostHarnesses and scanWslDistro do not write cache files
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-cache-guard-'));
  try {
    const preAborted = new AbortController();
    preAborted.abort();

    const hostRes = await scanHostHarnesses({ cacheDir: tmpDir, signal: preAborted.signal });
    assert.deepEqual(hostRes, { harnesses: [], artifacts: [] });
    assert.equal(
      fs.existsSync(path.join(tmpDir, 'version-cache.json')),
      false,
      'aborted scanHostHarnesses must not write version-cache.json'
    );

    const wslCacheFile = path.join(tmpDir, 'wsl-cache.json');
    const wslRes = await scanWslDistro('Ubuntu', { cacheFile: wslCacheFile, signal: preAborted.signal });
    assert.equal(wslRes.aborted, true);
    assert.equal(wslRes.scanned, false);
    assert.equal(fs.existsSync(wslCacheFile), false, 'aborted scanWslDistro must not write wsl-cache.json');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#150 review #4: versions/registry/self-update link AbortSignal to fetches, detach listeners, and skip cache writes on abort', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-http-abort-'));
  const origFetch = globalThis.fetch;
  const savedProxyEnv = new Map();
  for (const key of Object.keys(process.env)) {
    if (/^(?:https?|all|no)_proxy$/i.test(key)) {
      savedProxyEnv.set(key, process.env[key]);
      delete process.env[key];
    }
  }
  try {
    let observedFetchSignals = 0;
    globalThis.fetch = (_url, init) =>
      new Promise((_resolve, reject) => {
        const sig = init?.signal;
        if (sig) observedFetchSignals += 1;
        const onAbort = () => {
          const err = new Error('Aborted');
          err.name = 'AbortError';
          reject(err);
        };
        if (sig?.aborted) {
          onAbort();
          return;
        }
        sig?.addEventListener('abort', onAbort, { once: true });
      });

    // 1. fetchJson mid-flight abort
    const c1 = new AbortController();
    setTimeout(() => c1.abort(), 30);
    const jsonRes = await fetchJson('https://127.0.0.1/test', 10_000, { signal: c1.signal });
    assert.equal(jsonRes, null);
    assert.equal(getEventListeners(c1.signal, 'abort').length, 0, 'fetchJson must detach external abort listener');

    // 2. checkLatestVersions mid-flight abort skips writing version-cache.json
    const c2 = new AbortController();
    setTimeout(() => c2.abort(), 30);
    const dummyHarnesses = [
      { id: 'demo', name: 'Demo', installed: true, installedVersion: '1.0.0', latestSource: { type: 'npm', pkg: 'demo-pkg' } },
    ];
    await checkLatestVersions(dummyHarnesses, { force: true, includeStars: false, cacheDir: tmpDir, signal: c2.signal });
    assert.equal(getEventListeners(c2.signal, 'abort').length, 0, 'checkLatestVersions must detach abort listener');
    assert.equal(fs.existsSync(path.join(tmpDir, 'version-cache.json')), false, 'aborted checkLatestVersions must not write cache');

    // 3. refreshRemoteRegistry mid-flight abort skips writing registry cache
    const c3 = new AbortController();
    setTimeout(() => c3.abort(), 30);
    const regRes = await refreshRemoteRegistry({
      force: true,
      registryUrl: 'https://127.0.0.1/registry.json',
      cacheDir: tmpDir,
      signal: c3.signal,
    });
    assert.equal(regRes.ok, false);
    assert.equal(regRes.aborted, true);
    assert.equal(getEventListeners(c3.signal, 'abort').length, 0, 'refreshRemoteRegistry must detach abort listener');

    // 4. checkSelfUpdate mid-flight abort skips writing self-update cache
    const c4 = new AbortController();
    const selfCacheFile = path.join(tmpDir, 'self-update-cache.json');
    setTimeout(() => c4.abort(), 30);
    const selfRes = await checkSelfUpdate({
      force: true,
      cacheFile: selfCacheFile,
      signal: c4.signal,
    });
    assert.equal(selfRes.aborted, true);
    assert.equal(getEventListeners(c4.signal, 'abort').length, 0, 'checkSelfUpdate must detach abort listener');
    assert.equal(fs.existsSync(selfCacheFile), false, 'aborted checkSelfUpdate must not write cache');
    assert.ok(observedFetchSignals >= 4, `expected AbortSignal passed to every fetch call, saw ${observedFetchSignals}`);
  } finally {
    globalThis.fetch = origFetch;
    for (const [key, val] of savedProxyEnv.entries()) {
      if (val === undefined) delete process.env[key];
      else process.env[key] = val;
    }
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#150 review #5: `hm self-update --apply --json` emits completed JSON result when deferredCancel finishes atomic swap', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-self-update-deferred-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/self-update.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export async function checkSelfUpdate() {
                return {
                  currentVersion: '2.6.0',
                  latestVersion: '2.6.1',
                  updateAvailable: true,
                  installMode: 'release',
                  isGitCheckout: false,
                  releaseUrl: 'https://github.com/ookla-ariel-ride/harness-mgr/releases',
                };
              }
              export async function runSelfUpdate(onLine, opts = {}) {
                if (process.platform === 'win32') process.emit('SIGINT');
                else process.kill(process.pid, 'SIGINT');
                await new Promise((r) => setTimeout(r, 20));
                onLine('Atomic swap finished safely.', false);
                return {
                  ok: true,
                  mode: 'release',
                  deferredCancel: true,
                  updated: true,
                  beforeVer: '2.6.0',
                  afterVer: '2.6.1',
                };
              }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(hookDir, loaderSource);

    const res = spawnSync(
      process.execPath,
      ['--import', registerUrl, BIN_PATH, 'self-update', '--apply', '--json'],
      {
        cwd: sandbox.work,
        env: { ...sandbox.env, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      }
    );

    const parsed = JSON.parse(res.stdout);
    assert.equal(parsed.ok, true, 'completed atomic swap JSON must be emitted even on deferredCancel');
    assert.equal(parsed.updated, true);
    assert.equal(parsed.deferredCancel, true);
    assert.equal(parsed.afterVer, '2.6.1');
    assert.doesNotMatch(res.stderr, /Fatal error|Please report this bug|issues\/new/i);
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150 review #6: isInteractiveTerminal stays independent of TERM=dumb so line-oriented prompts still work', () => {
  const prevTerm = process.env.TERM;
  const prevCi = process.env.CI;
  const prevInTty = Object.getOwnPropertyDescriptor(process.stdin, 'isTTY');
  const prevOutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  try {
    process.env.TERM = 'dumb';
    delete process.env.CI;
    Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });
    Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });

    assert.equal(shared.isDumbTerminal(process.env, process.stdout), true);
    assert.equal(
      shared.isInteractiveTerminal(),
      true,
      'isInteractiveTerminal() must stay true on TTY even when TERM=dumb so line-oriented prompts work'
    );
  } finally {
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
    if (prevCi === undefined) delete process.env.CI;
    else process.env.CI = prevCi;
    if (prevInTty) Object.defineProperty(process.stdin, 'isTTY', prevInTty);
    else delete process.stdin.isTTY;
    if (prevOutTty) Object.defineProperty(process.stdout, 'isTTY', prevOutTty);
    else delete process.stdout.isTTY;
  }
});

// ── 6. Round 2 & Round 3 adversarial review regression tests ────────────────

test('#150 round 2/3 #1: protected atomic swap defers 2nd Ctrl+C with escape hatch on 3rd Ctrl+C, and nonInterruptible commands are never force-killed', async () => {
  // Part A: beginProtectedSwap / hasActiveProtectedSwap defers 2nd SIGINT and allows 3rd SIGINT escape hatch
  assert.equal(hasActiveProtectedSwap(), false);
  const ctrl = new AbortController();
  const target = new EventEmitter();
  const exitCodes = [];
  const errChunks = [];
  let forceExitCalls = 0;
  const h = shared.installCliSignalHandlers(ctrl, {
    signalTarget: target,
    stderr: { write: (s) => errChunks.push(String(s)) },
    exitFn: (code) => exitCodes.push(code),
    onForceExit: () => {
      forceExitCalls += 1;
    },
    runGlobalHooks: false,
  });

  const endSwap = shared.beginProtectedSwap();
  try {
    assert.equal(hasActiveProtectedSwap(), true);
    target.emit('SIGINT');
    assert.equal(ctrl.signal.aborted, true);
    assert.equal(forceExitCalls, 0);
    assert.deepEqual(exitCodes, []);

    // 2nd SIGINT while protected swap is active defers with clear warning
    target.emit('SIGINT');
    assert.equal(forceExitCalls, 0, '2nd SIGINT during protected swap must defer force-exit');
    assert.deepEqual(exitCodes, [], '2nd SIGINT during protected swap must not call exitFn');
    assert.match(errChunks.join(''), /press Ctrl\+C again to force exit anyway/i);

    // 3rd SIGINT (2nd force-exit press) escapes even if protected swap is stalled
    target.emit('SIGINT');
    assert.equal(forceExitCalls, 1, '3rd SIGINT during stalled protected swap must allow force-exit escape hatch');
    assert.deepEqual(exitCodes, [130], '3rd SIGINT must force-exit 130');
  } finally {
    endSwap();
  }
  assert.equal(hasActiveProtectedSwap(), false);
  h.cleanup();

  // Part B: runStreamingCommand with nonInterruptible: true is excluded from forceKillActiveStreamingProcesses()
  let readyResolve;
  const readyPromise = new Promise((r) => {
    readyResolve = r;
  });
  let readyTimer = null;
  const nonIntPromise = runStreamingCommand(
    process.execPath,
    ['-e', "console.log('STARTED'); setTimeout(() => console.log('FINISHED'), 200);"],
    {
      nonInterruptible: true,
      onLine: (line) => {
        if (String(line).trim() === 'STARTED') readyResolve();
      },
    }
  );
  try {
    await Promise.race([
      readyPromise,
      new Promise((_, rej) => {
        readyTimer = setTimeout(() => rej(new Error('Timed out waiting for nonInterruptible child')), 5000);
      }),
    ]);
    assert.equal(
      forceKillActiveStreamingProcesses(),
      0,
      'nonInterruptible streaming command must never be registered in active force-kill set'
    );
    const res = await nonIntPromise;
    assert.equal(res.ok, true, 'nonInterruptible streaming command must complete uninterrupted');
  } finally {
    if (readyTimer) clearTimeout(readyTimer);
    await nonIntPromise.catch(() => {});
  }
});

test('#150 round 2 #3: terminateWslDistro and shutdownWsl honor pre-aborted AbortSignal without spawning wsl.exe', async () => {
  const preAborted = new AbortController();
  preAborted.abort();

  const termRes = await terminateWslDistro('Ubuntu', { signal: preAborted.signal });
  assert.equal(termRes.ok, false);
  assert.equal(termRes.aborted, true);

  const shutRes = await shutdownWsl({ signal: preAborted.signal });
  assert.equal(shutRes.ok, false);
  assert.equal(shutRes.aborted, true);
});

test('#150 round 2 #4: cmdDiscover and cmdInstall use async scanEcosystemAsync({ signal }) and abort cleanly', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sandbox = createIsolatedSandbox();
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-eco-async-'));
  try {
    const loaderSource = `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/ecosystem.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: \`
              export function scanEcosystem() {
                throw new Error('synchronous scanEcosystem must not be called by cmdDiscover/cmdInstall');
              }
              export async function scanEcosystemAsync(opts = {}) {
                console.error('ECO_OPTS=' + JSON.stringify({ hasSignal: Boolean(opts?.signal), hasRegistry: Boolean(opts?.registry) }));
                return await new Promise((resolve) => {
                  const t = setTimeout(() => resolve({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }), 10000);
                  opts?.signal?.addEventListener('abort', () => {
                    clearTimeout(t);
                    resolve({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] });
                  }, { once: true });
                  setTimeout(() => {
                    if (process.platform === 'win32') process.emit('SIGINT');
                    else process.kill(process.pid, 'SIGINT');
                  }, 30);
                });
              }
            \`,
          };
        }
        return nextLoad(url, context);
      }
    `;
    const registerUrl = writeHookFiles(hookDir, loaderSource);

    for (const args of [['discover', 'mcp'], ['install', 'gemini']]) {
      const res = spawnSync(process.execPath, ['--import', registerUrl, BIN_PATH, ...args], {
        cwd: sandbox.work,
        env: { ...sandbox.env, NO_COLOR: '1' },
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 15_000,
        windowsHide: true,
      });
      assert.equal(res.status, 130, `hm ${args.join(' ')} must exit 130 on SIGINT during async ecosystem scan; stderr=${res.stderr}`);
      assert.doesNotMatch(res.stderr, /Fatal error|synchronous scanEcosystem|issues\/new/i);
      const optMatch = res.stderr.match(/ECO_OPTS=(\{[^\n]+\})/);
      assert.ok(optMatch, `expected ECO_OPTS in stderr: ${res.stderr}`);
      const ecoOpts = JSON.parse(optMatch[1]);
      assert.equal(ecoOpts.hasSignal, true, `hm ${args.join(' ')} must pass signal to scanEcosystemAsync`);
      if (args[0] === 'discover') {
        assert.equal(ecoOpts.hasRegistry, true, 'hm discover must pass refreshed registry alongside signal to scanEcosystemAsync');
      }
    }
  } finally {
    sandbox.cleanup();
    fs.rmSync(hookDir, { recursive: true, force: true });
  }
});

test('#150 round 2 #5: runSelfUpdate passes signal to git preflight probes and stops cleanly before fetch/pull', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-150-self-preflight-'));
  try {
    fs.mkdirSync(path.join(tmpDir, '.git'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version: '2.6.0' }), 'utf8');

    const ctrl = new AbortController();
    const seenExecs = [];
    let runCmdCalls = 0;

    const res = await runSelfUpdate(() => {}, {
      installDir: tmpDir,
      signal: ctrl.signal,
      execCapture: async (cmd, args, opts) => {
        seenExecs.push({ cmd, args, hasSignal: Boolean(opts?.signal) });
        if (args.includes('--show-toplevel')) {
          ctrl.abort();
          return { code: 0, stdout: `${tmpDir}\n`, stderr: '' };
        }
        return { code: 0, stdout: '', stderr: '' };
      },
      runCommand: async () => {
        runCmdCalls += 1;
        return { ok: true, code: 0 };
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.cancelled, true);
    assert.equal(seenExecs.length, 1, 'must stop immediately after aborted preflight probe');
    assert.equal(seenExecs[0].hasSignal, true, 'must pass signal to git preflight execCapture');
    assert.equal(runCmdCalls, 0, 'must not launch git fetch/pull after preflight abort');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#150: installCliSignalHandlers raises AbortSignal maxListeners so >10 concurrent probes emit no warning', () => {
  const ctrl = new AbortController();
  const emitter = new EventEmitter();
  const warnings = [];
  const onWarning = (w) => warnings.push(w);
  process.on('warning', onWarning);
  const handlers = shared.installCliSignalHandlers(ctrl, {
    signalTarget: emitter,
    stderr: { write() {} },
    exitFn() {},
  });
  const listeners = [];
  try {
    for (let i = 0; i < 20; i += 1) {
      const fn = () => {};
      listeners.push(fn);
      ctrl.signal.addEventListener('abort', fn);
    }
    assert.equal(
      warnings.filter((w) => w?.name === 'MaxListenersExceededWarning').length,
      0,
      'must not emit MaxListenersExceededWarning on shared CLI AbortSignal'
    );
  } finally {
    for (const fn of listeners) {
      ctrl.signal.removeEventListener('abort', fn);
    }
    handlers.cleanup();
    process.off('warning', onWarning);
  }
});




