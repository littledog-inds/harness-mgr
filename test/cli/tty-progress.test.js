import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter, getEventListeners } from 'node:events';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  shouldEmitCliProgress,
  createCliProgress,
  CLI_SPINNER_FRAMES_UNICODE,
  CLI_SPINNER_FRAMES_ASCII,
} from '../../src/cli/progress.js';
import {
  setColorEnabled,
  isColorEnabled,
  setIconMode,
  getIconMode,
  stripAnsi,
  visibleLength,
} from '../../src/ansi.js';
import { installCliSignalHandlers, INTERRUPT_NOTICE } from '../../src/cli/shared.js';
import { getEffectiveCatalog } from '../../src/catalog.js';
import { loadBundledRegistry, writeCachedRemoteRegistry } from '../../src/registry.js';
import { writeVersionCache } from '../../src/versions.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

const ANSI_ESCAPE_RE = /\x1b(?:\[[0-9;?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/;
const CLEAR_LINE_SEQ = '\r\x1b[2K';
const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';

function createMockStderr({ isTTY = true, columns = 80, throwOnWrite = false } = {}) {
  /** @type {string[]} */
  const chunks = [];
  return {
    isTTY,
    columns,
    chunks,
    get output() {
      return chunks.join('');
    },
    write(chunk) {
      if (throwOnWrite) {
        throw new Error('EPIPE');
      }
      chunks.push(String(chunk));
      return true;
    },
  };
}

function buildNodeOnlyPath() {
  return path.dirname(process.execPath);
}

function createIsolatedSandbox() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-236-'));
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
        releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases',
        publishedAt: null,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
  fs.writeFileSync(
    path.join(cacheDir, 'node-lts.json'),
    JSON.stringify(
      {
        schemaVersion: 1,
        fetchedAt: new Date(now).toISOString(),
        activeLts: {
          version: '24.0.0',
          major: 24,
          codename: 'Krypton',
          date: '2026-01-01',
        },
        latestByMajor: { 24: '24.0.0' },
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
    { encoding: 'utf8', mode: 0o600 }
  );

  // Strip case-variant Windows env keys (e.g., Path, LocalAppData) before applying sandbox overrides.
  const env = { ...process.env };
  const stripKeys = new Set([
    'HOME',
    'USERPROFILE',
    'XDG_CONFIG_HOME',
    'XDG_CACHE_HOME',
    'APPDATA',
    'LOCALAPPDATA',
    'PATH',
    'HM_CONFIG_DIR',
    'HM_CACHE_DIR',
    'HM_BACKUP_DIR',
    'GITHUB_TOKEN',
    'GH_TOKEN',
    'NO_COLOR',
    'HM_NO_COLOR',
    'FORCE_COLOR',
    'DEBUG',
    'HM_DEBUG',
    'TERM',
    'HM_NO_DEPRECATION',
  ]);
  for (const key of Object.keys(env)) {
    if (stripKeys.has(key.toUpperCase())) delete env[key];
  }
  Object.assign(env, {
    HOME: home,
    USERPROFILE: home,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    APPDATA: appdata,
    LOCALAPPDATA: localappdata,
    PATH: buildNodeOnlyPath(),
    TERM: 'xterm-256color',
    HM_NO_DEPRECATION: '1',
  });

  return {
    tmp,
    work,
    env,
    cleanup() {
      rmTemp(tmp);
    },
  };
}

function runNodeAsync(args, sandbox, extraEnv = {}) {
  const env = { ...sandbox.env, ...extraEnv };
  for (const [k, v] of Object.entries(extraEnv)) {
    if (v === undefined) delete env[k];
  }
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, args, {
      cwd: sandbox.work,
      env,
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {}
    }, 60000);
    if (typeof timer.unref === 'function') timer.unref();
    child.stdout.on('data', (d) => {
      stdout += String(d);
    });
    child.stderr.on('data', (d) => {
      stderr += String(d);
    });
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status) => {
      clearTimeout(timer);
      resolve({ status, stdout, stderr });
    });
  });
}

function runHmAsync(args, sandbox, extraEnv = {}) {
  return runNodeAsync([BIN_PATH, ...args], sandbox, extraEnv);
}

test('shouldEmitCliProgress enforces TTY, JSON, quiet, NO_COLOR, TERM=dumb, and reducedMotion', () => {
  const tty = createMockStderr({ isTTY: true });
  const nonTty = createMockStderr({ isTTY: false });
  const cleanEnv = { TERM: 'xterm-256color' };

  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv }), true);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: { ...cleanEnv, NO_COLOR: '' } }), true);
  assert.equal(shouldEmitCliProgress({ stderr: nonTty, env: cleanEnv }), false);
  assert.equal(shouldEmitCliProgress({ stderr: null, env: cleanEnv }), false);
  assert.equal(shouldEmitCliProgress({ stderr: /** @type {any} */ ({ isTTY: true }), env: cleanEnv }), false);

  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, json: true }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, flags: new Set(['--json']) }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, flags: ['--json'] }), false);

  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, quiet: true }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, flags: new Set(['-q']) }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, flags: new Set(['--quiet']) }), false);

  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, noColor: true }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, flags: new Set(['--no-color']) }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: { ...cleanEnv, NO_COLOR: '1' } }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: { ...cleanEnv, HM_NO_COLOR: '1' } }), false);

  assert.equal(shouldEmitCliProgress({ stderr: tty, env: { TERM: 'dumb' } }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: { TERM: 'DUMB' } }), false);
  assert.equal(shouldEmitCliProgress({ stderr: tty, env: cleanEnv, reducedMotion: true }), false);

  // Null/undefined options should not throw
  assert.equal(typeof shouldEmitCliProgress(null), 'boolean');
});

test('createCliProgress emits immediate (<100ms) first frame synchronously and animates on TTY stderr', async () => {
  const prevColor = isColorEnabled();
  setColorEnabled(false);
  try {
    const stderr = createMockStderr({ isTTY: true, columns: 80 });
    const progress = createCliProgress({
      stderr,
      env: { TERM: 'xterm-256color' },
      iconMode: 'unicode',
      intervalMs: 25,
    });

    assert.equal(progress.isActive(), false);
    const t0 = performance.now();
    progress.start('Checking installed harnesses...');
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 100, `expected synchronous first frame <100ms, got ${elapsedMs}ms`);
    assert.equal(progress.isActive(), true);
    assert.equal(stderr.chunks.length, 1);
    assert.equal(
      stderr.chunks[0],
      `${CLEAR_LINE_SEQ}${CLI_SPINNER_FRAMES_UNICODE[0]} Checking installed harnesses...`
    );

    await new Promise((r) => setTimeout(r, 85));
    assert.ok(stderr.chunks.length >= 2, `expected animated ticks, got ${stderr.chunks.length} chunk(s)`);
    assert.ok(
      stderr.chunks.some((chunk) => chunk.includes(CLI_SPINNER_FRAMES_UNICODE[1])),
      'expected spinner to advance to second frame'
    );

    progress.update('Fetching remote catalog...');
    const afterUpdate = stderr.chunks[stderr.chunks.length - 1];
    assert.ok(afterUpdate.includes('Fetching remote catalog...'));

    // Calling start() while already active updates text without leaking a second interval
    const countBeforeRestart = stderr.chunks.length;
    progress.start('Finalizing...');
    assert.equal(stderr.chunks.length, countBeforeRestart + 1);
    assert.ok(stderr.chunks[stderr.chunks.length - 1].includes('Finalizing...'));

    progress.stop();
    assert.equal(progress.isActive(), false);
    assert.equal(stderr.chunks[stderr.chunks.length - 1], CLEAR_LINE_SEQ);

    // Calling stop() again is idempotent and writes nothing more
    const countAfterStop = stderr.chunks.length;
    progress.stop();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(stderr.chunks.length, countAfterStop);
  } finally {
    setColorEnabled(prevColor);
  }
});

test('createCliProgress honors ASCII mode via iconMode, --ascii flag, and global iconMode', () => {
  const prevColor = isColorEnabled();
  const prevIcon = getIconMode();
  setColorEnabled(false);
  try {
    // 1. Explicit iconMode: 'ascii'
    const s1 = createMockStderr({ isTTY: true, columns: 24 });
    const p1 = createCliProgress({
      stderr: s1,
      env: { TERM: 'xterm-256color' },
      iconMode: 'ascii',
      intervalMs: 50,
    });
    p1.start('Very long status message that must truncate cleanly in ASCII');
    const frame1 = stripAnsi(s1.chunks[0].replace(CLEAR_LINE_SEQ, ''));
    assert.ok(frame1.startsWith(`${CLI_SPINNER_FRAMES_ASCII[0]} `));
    assert.ok(frame1.endsWith('...'), `expected ASCII ellipsis, got: ${frame1}`);
    assert.ok(visibleLength(frame1) <= 23, `expected <=23 cols, got ${visibleLength(frame1)}`);
    p1.succeed('Completed');
    assert.equal(s1.chunks[s1.chunks.length - 2], CLEAR_LINE_SEQ);
    assert.equal(s1.chunks[s1.chunks.length - 1], '+ Completed\n');

    // 2. --ascii flag
    const s2 = createMockStderr({ isTTY: true, columns: 80 });
    const p2 = createCliProgress({
      stderr: s2,
      env: { TERM: 'xterm-256color' },
      flags: new Set(['--ascii']),
    });
    p2.start('Scanning');
    assert.ok(s2.chunks[0].includes(`${CLI_SPINNER_FRAMES_ASCII[0]} Scanning`));
    p2.fail('Network timeout');
    assert.equal(s2.chunks[s2.chunks.length - 2], CLEAR_LINE_SEQ);
    assert.equal(s2.chunks[s2.chunks.length - 1], 'x Network timeout\n');

    // 3. Global getIconMode() fallback
    setIconMode('ascii');
    const s3 = createMockStderr({ isTTY: true, columns: 80 });
    const p3 = createCliProgress({
      stderr: s3,
      env: { TERM: 'xterm-256color' },
    });
    p3.start('Fallback ASCII');
    assert.ok(s3.chunks[0].includes(`${CLI_SPINNER_FRAMES_ASCII[0]} Fallback ASCII`));
    p3.stop();
  } finally {
    setColorEnabled(prevColor);
    setIconMode(prevIcon);
  }
});

test('createCliProgress truncates long, CJK, and emoji labels without wrapping and handles narrow widths', () => {
  const prevColor = isColorEnabled();
  setColorEnabled(false);
  try {
    const stderr = createMockStderr({ isTTY: true, columns: 20 });
    const progress = createCliProgress({
      stderr,
      env: { TERM: 'xterm-256color' },
      iconMode: 'unicode',
    });

    progress.start('检查安装的工具 👩‍💻👨‍💻🚀 with extra long trailing details');
    const rendered = stripAnsi(stderr.chunks[0].replace(CLEAR_LINE_SEQ, ''));
    assert.ok(visibleLength(rendered) <= 19, `line width ${visibleLength(rendered)} exceeded columns-1 (19)`);
    assert.ok(rendered.endsWith('…'));

    // Dynamic narrow resize down to 2 columns -> frame only, never emits cursor-up erase
    stderr.columns = 2;
    progress.update('Narrow check');
    const narrowRaw = stderr.chunks[stderr.chunks.length - 1];
    assert.equal(narrowRaw.includes('\x1b[1A'), false, 'must not erase preceding rows on resize');
    const narrowFrame = stripAnsi(narrowRaw.replace(CLEAR_LINE_SEQ, ''));
    assert.ok(visibleLength(narrowFrame) <= 1);

    // Narrow 5 columns with ASCII ellipsis fallback
    const sAscii = createMockStderr({ isTTY: true, columns: 5 });
    const pAscii = createCliProgress({
      stderr: sAscii,
      env: { TERM: 'xterm-256color' },
      iconMode: 'ascii',
    });
    pAscii.start('abcdef');
    const narrowAscii = stripAnsi(sAscii.chunks[0].replace(CLEAR_LINE_SEQ, ''));
    assert.ok(visibleLength(narrowAscii) <= 4);
    pAscii.stop();

    // Missing columns falls back to 80
    stderr.columns = undefined;
    progress.update('x'.repeat(200));
    const fallback = stripAnsi(stderr.chunks[stderr.chunks.length - 1].replace(CLEAR_LINE_SEQ, ''));
    assert.ok(visibleLength(fallback) <= 79);

    progress.stop();
    assert.equal(stderr.chunks[stderr.chunks.length - 1], CLEAR_LINE_SEQ);
  } finally {
    setColorEnabled(prevColor);
  }
});

test('createCliProgress fail() and succeed() clear spinner line and sanitize/redact secrets & ANSI', () => {
  const prevColor = isColorEnabled();
  setColorEnabled(true);
  try {
    const stderr = createMockStderr({ isTTY: true, columns: 80 });
    const progress = createCliProgress({
      stderr,
      env: { TERM: 'xterm-256color' },
      iconMode: 'unicode',
    });

    progress.start('Checking https://user:secret@example.com/api?token=abc123\x1b[31m\ninjected');
    const plainStart = stripAnsi(stderr.chunks[0].replace(CLEAR_LINE_SEQ, ''));
    assert.ok(!plainStart.includes('user:secret'));
    assert.ok(!plainStart.includes('token=abc123'));
    assert.ok(!plainStart.includes('\n'));

    progress.fail('Failed: Bearer supersecretvalue12345 \x1b]0;evil\x07\nline2');
    assert.equal(progress.isActive(), false);
    assert.equal(stderr.chunks[stderr.chunks.length - 2], CLEAR_LINE_SEQ);
    const failLine = stripAnsi(stderr.chunks[stderr.chunks.length - 1]);
    assert.ok(failLine.startsWith('✗ '));
    assert.ok(failLine.endsWith('\n'));
    assert.ok(!failLine.includes('supersecretvalue12345'));
    assert.ok(!failLine.includes('\x1b]0;evil'));

    // Calling fail() or succeed() when inactive is a no-op
    const countAfterFail = stderr.chunks.length;
    progress.fail('should not print');
    progress.succeed('should not print');
    assert.equal(stderr.chunks.length, countAfterFail);

    // succeed() with empty message clears line without printing a trailing newline
    progress.start('Working');
    progress.succeed('');
    assert.equal(progress.isActive(), false);
    assert.equal(stderr.chunks[stderr.chunks.length - 1], CLEAR_LINE_SEQ);
  } finally {
    setColorEnabled(prevColor);
  }
});

test('createCliProgress clears spinner BEFORE installCliSignalHandlers prints INTERRUPT_NOTICE and leaks zero listeners', async () => {
  const prevColor = isColorEnabled();
  setColorEnabled(false);
  try {
    const controller = new AbortController();
    const signalTarget = new EventEmitter();
    const stderr = createMockStderr({ isTTY: true, columns: 80 });
    const handlers = installCliSignalHandlers(controller, {
      signalTarget,
      stderr,
      exitFn: () => {},
      runGlobalHooks: false,
    });

    try {
      const progress = createCliProgress({
        stderr,
        env: { TERM: 'xterm-256color' },
        signal: controller.signal,
        signalTarget,
        intervalMs: 25,
      });

      // Normal stop removes both abort listener and pre-signal listeners
      progress.start('Phase 1');
      assert.equal(getEventListeners(controller.signal, 'abort').length, 1);
      assert.equal(signalTarget.listenerCount('SIGINT'), 2);
      progress.stop();
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(signalTarget.listenerCount('SIGINT'), 1);

      // SIGINT clears spinner BEFORE INTERRUPT_NOTICE is printed
      stderr.chunks.length = 0;
      progress.start('Phase 2 scanning...');
      assert.equal(progress.isActive(), true);
      signalTarget.emit('SIGINT');

      assert.equal(progress.isActive(), false);
      assert.equal(controller.signal.aborted, true);
      assert.equal(getEventListeners(controller.signal, 'abort').length, 0);
      assert.equal(signalTarget.listenerCount('SIGINT'), 1);

      const clearIdx = stderr.chunks.indexOf(CLEAR_LINE_SEQ);
      const noticeIdx = stderr.chunks.indexOf(INTERRUPT_NOTICE);
      assert.ok(clearIdx >= 1, `expected spinner clear chunk, got ${JSON.stringify(stderr.chunks)}`);
      assert.ok(noticeIdx > clearIdx, `expected clear (${clearIdx}) before INTERRUPT_NOTICE (${noticeIdx})`);

      const countAfterInterrupt = stderr.chunks.length;
      await new Promise((r) => setTimeout(r, 65));
      assert.equal(stderr.chunks.length, countAfterInterrupt);

      // Starting on an already-aborted signal is a safe no-op
      const p2 = createCliProgress({
        stderr,
        env: { TERM: 'xterm-256color' },
        signal: controller.signal,
        signalTarget,
      });
      p2.start('Should not start');
      assert.equal(p2.isActive(), false);
      assert.equal(stderr.chunks.length, countAfterInterrupt);
    } finally {
      handlers.cleanup();
    }
  } finally {
    setColorEnabled(prevColor);
  }
});

test('createCliProgress is a complete zero-output no-op when disabled', async () => {
  const cases = [
    { name: 'non-TTY stderr', opts: { stderr: createMockStderr({ isTTY: false }), env: { TERM: 'xterm-256color' } } },
    { name: '--json flag', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color' }, flags: new Set(['--json']) } },
    { name: 'json option', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color' }, json: true } },
    { name: '-q flag', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color' }, flags: new Set(['-q']) } },
    { name: '--quiet flag', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color' }, flags: new Set(['--quiet']) } },
    { name: 'NO_COLOR=1', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color', NO_COLOR: '1' } } },
    { name: 'HM_NO_COLOR=1', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color', HM_NO_COLOR: '1' } } },
    { name: '--no-color flag', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color' }, flags: new Set(['--no-color']) } },
    { name: 'TERM=dumb', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'dumb' } } },
    { name: 'reducedMotion', opts: { stderr: createMockStderr({ isTTY: true }), env: { TERM: 'xterm-256color' }, reducedMotion: true } },
  ];

  for (const { name, opts } of cases) {
    const progress = createCliProgress({ ...opts, intervalMs: 20 });
    progress.start('Loading...');
    progress.update('Still loading...');
    assert.equal(progress.isActive(), false, `${name}: expected inactive`);
    await new Promise((r) => setTimeout(r, 45));
    progress.fail('Failed');
    progress.succeed('Done');
    progress.stop();
    assert.equal(opts.stderr.chunks.length, 0, `${name}: expected zero bytes written to stderr`);
    assert.equal(ANSI_ESCAPE_RE.test(opts.stderr.output), false, `${name}: expected zero ANSI escapes`);
  }
});

test('createCliProgress tolerates stderr write failures without throwing', () => {
  const brokenStderr = createMockStderr({ isTTY: true, throwOnWrite: true });
  const progress = createCliProgress({
    stderr: brokenStderr,
    env: { TERM: 'xterm-256color' },
  });
  assert.doesNotThrow(() => {
    progress.start('Working');
    progress.update('More work');
    progress.fail('Err');
    progress.stop();
  });
  assert.equal(progress.isActive(), false);
});

test('CLI subprocesses emit clean stdout and zero ANSI spinner escapes on non-TTY and --json', async () => {
  const sandbox = createIsolatedSandbox();
  try {
    const [statusJson, doctorJson, discoverJson, statusPlain, doctorPlain, noColorStatus, dumbStatus] =
      await Promise.all([
        runHmAsync(['status', '--json', '--no-desktop'], sandbox),
        runHmAsync(['doctor', '--json'], sandbox),
        runHmAsync(['discover', 'mcp', '--json'], sandbox),
        runHmAsync(['status', '--no-desktop'], sandbox),
        runHmAsync(['doctor'], sandbox),
        runHmAsync(['status', '--no-desktop'], sandbox, { NO_COLOR: '1' }),
        runHmAsync(['status', '--no-desktop'], sandbox, { TERM: 'dumb' }),
      ]);

    // 1. hm status --json
    assert.equal(statusJson.status, 0, `status --json failed: ${statusJson.stderr}`);
    assert.doesNotThrow(() => JSON.parse(statusJson.stdout), 'status --json stdout must be valid JSON');
    assert.equal(ANSI_ESCAPE_RE.test(statusJson.stderr), false, `status --json stderr had ANSI: ${JSON.stringify(statusJson.stderr)}`);
    assert.equal(statusJson.stderr, '');

    // 2. hm doctor --json
    assert.equal(doctorJson.status, 0, `doctor --json failed: ${doctorJson.stderr}`);
    assert.doesNotThrow(() => JSON.parse(doctorJson.stdout), 'doctor --json stdout must be valid JSON');
    assert.equal(ANSI_ESCAPE_RE.test(doctorJson.stderr), false, `doctor --json stderr had ANSI: ${JSON.stringify(doctorJson.stderr)}`);
    assert.equal(doctorJson.stderr, '');

    // 3. hm discover --json
    assert.equal(discoverJson.status, 0, `discover --json failed: ${discoverJson.stderr}`);
    assert.doesNotThrow(() => JSON.parse(discoverJson.stdout), 'discover --json stdout must be valid JSON');
    assert.equal(ANSI_ESCAPE_RE.test(discoverJson.stderr), false, `discover --json stderr had ANSI: ${JSON.stringify(discoverJson.stderr)}`);
    assert.equal(discoverJson.stderr, '');

    // 4. Non-TTY plain hm status and hm doctor
    assert.equal(statusPlain.status, 0, `status failed: ${statusPlain.stderr}`);
    assert.ok(statusPlain.stdout.includes('HARNESS'));
    assert.equal(statusPlain.stderr, '');

    assert.equal(doctorPlain.status, 0, `doctor failed: ${doctorPlain.stderr}`);
    assert.ok(doctorPlain.stdout.includes('Harness Doctor'));
    assert.equal(doctorPlain.stderr, '');

    // 5. NO_COLOR and TERM=dumb non-TTY runs emit zero ANSI escapes on stderr
    assert.equal(noColorStatus.status, 0);
    assert.equal(ANSI_ESCAPE_RE.test(noColorStatus.stderr), false);

    assert.equal(dumbStatus.status, 0);
    assert.equal(ANSI_ESCAPE_RE.test(dumbStatus.stderr), false);
  } finally {
    sandbox.cleanup();
  }
});

test('wired CLI handlers emit and clear TTY stderr progress before stdout in an isolated process', async () => {
  const sandbox = createIsolatedSandbox();
  try {
    const sharedUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'cli', 'shared.js')).href;
    const statusUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'cli', 'status.js')).href;
    const packagesUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'cli', 'packages.js')).href;
    const doctorUrl = pathToFileURL(path.join(REPO_ROOT, 'src', 'cli', 'doctor.js')).href;

    const harnessScript = `
      import assert from 'node:assert/strict';
      import { createCliContext, parseCliArgs } from ${JSON.stringify(sharedUrl)};
      import { cmdStatus, cmdRefresh, cmdWsl } from ${JSON.stringify(statusUrl)};
      import { cmdDiscover, runRegistryUpdate } from ${JSON.stringify(packagesUrl)};
      import { cmdDoctor } from ${JSON.stringify(doctorUrl)};

      const CLEAR = '\\r\\x1b[2K';
      const events = [];
      const stderrChunks = [];
      Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
      Object.defineProperty(process.stderr, 'columns', { value: 80, configurable: true });
      process.stderr.write = (chunk) => {
        const s = String(chunk);
        stderrChunks.push(s);
        events.push({ stream: 'stderr', text: s });
        return true;
      };
      const origStdoutWrite = process.stdout.write.bind(process.stdout);
      process.stdout.write = (chunk) => {
        events.push({ stream: 'stdout', text: String(chunk) });
        return true;
      };
      console.log = (...args) => {
        events.push({ stream: 'stdout', text: args.join(' ') });
      };

      async function runAndAssertCleared(label, fn) {
        events.length = 0;
        stderrChunks.length = 0;
        process.exitCode = 0;
        await fn();
        const firstStdoutIdx = events.findIndex((e) => e.stream === 'stdout');
        const lastStderrIdx = events.map((e) => e.stream).lastIndexOf('stderr');
        assert.ok(stderrChunks.length >= 2, label + ': expected spinner start + clear on TTY stderr');
        assert.ok(stderrChunks[0].startsWith(CLEAR), label + ': expected spinner frame on stderr');
        assert.equal(stderrChunks[stderrChunks.length - 1], CLEAR, label + ': expected line clear on finish');
        if (firstStdoutIdx !== -1) {
          assert.ok(lastStderrIdx < firstStdoutIdx, label + ': expected stderr progress to clear before stdout');
        }
      }

      await runAndAssertCleared('cmdStatus', () =>
        cmdStatus(createCliContext(parseCliArgs(['status', '--no-desktop'])), false)
      );
      await runAndAssertCleared('cmdDoctor', () =>
        cmdDoctor(createCliContext(parseCliArgs(['doctor'])))
      );
      await runAndAssertCleared('cmdDiscover', () =>
        cmdDiscover(createCliContext(parseCliArgs(['discover', 'mcp', '--limit', '1', '--no-pager'])))
      );

      // cmdRefresh: deterministic offline abort via fetch stub (zero live network requests)
      events.length = 0;
      stderrChunks.length = 0;
      const refreshAc = new AbortController();
      const origFetch = globalThis.fetch;
      globalThis.fetch = async (_url, init) => {
        if (!refreshAc.signal.aborted) refreshAc.abort();
        const sig = init?.signal || refreshAc.signal;
        const err = new Error('Operation aborted');
        err.name = 'AbortError';
        err.code = 'ABORT_ERR';
        if (sig?.aborted) throw err;
        throw err;
      };
      try {
        await assert.rejects(
          () => cmdRefresh(createCliContext(parseCliArgs(['refresh']), { signal: refreshAc.signal })),
          (err) => err?.name === 'AbortError' || err?.code === 'ABORT_ERR'
        );
      } finally {
        globalThis.fetch = origFetch;
      }
      assert.ok(stderrChunks.length >= 2, 'cmdRefresh: expected spinner start + clear on abort');
      assert.ok(stderrChunks[0].startsWith(CLEAR));
      assert.equal(stderrChunks[stderrChunks.length - 1], CLEAR);

      // runRegistryUpdate against loopback registry URL clears spinner before CliError
      events.length = 0;
      stderrChunks.length = 0;
      await assert.rejects(
        () => runRegistryUpdate(createCliContext(parseCliArgs(['discover', '--update']))),
        /Registry update failed/
      );
      assert.ok(stderrChunks.length >= 2, 'runRegistryUpdate: expected spinner start + clear');
      assert.equal(stderrChunks[stderrChunks.length - 1], CLEAR);

      // cmdWsl with node-only PATH (no wsl.exe) verifies spinner start/clear on Windows without touching real distros
      events.length = 0;
      stderrChunks.length = 0;
      await cmdWsl(createCliContext(parseCliArgs(['wsl'])));
      if (process.platform === 'win32') {
        assert.ok(stderrChunks.length >= 2, 'cmdWsl: expected spinner start + clear on Windows');
        assert.equal(stderrChunks[stderrChunks.length - 1], CLEAR);
      }

      // --json suppresses stderr progress even when stderr.isTTY === true
      events.length = 0;
      stderrChunks.length = 0;
      await cmdStatus(createCliContext(parseCliArgs(['status', '--json', '--no-desktop'])), false);
      assert.equal(stderrChunks.length, 0, 'cmdStatus --json must write zero bytes to TTY stderr');

      origStdoutWrite('OK\\n');
    `;

    const res = await runNodeAsync(['--input-type=module', '-e', harnessScript], sandbox);
    assert.equal(res.status, 0, `isolated handler test failed (exit ${res.status}):\nstdout: ${res.stdout}\nstderr: ${res.stderr}`);
    assert.equal(res.stdout.trim(), 'OK');
  } finally {
    sandbox.cleanup();
  }
});
