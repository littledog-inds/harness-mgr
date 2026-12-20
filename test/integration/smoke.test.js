import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { getEffectiveCatalog } from '../../src/catalog.js';
import {
  DEFAULT_REGISTRY_URL,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
} from '../../src/registry.js';
import { writeVersionCache } from '../../src/versions.js';
import {
  buildStagedWindowsLauncher,
  compileConPtyDriver,
  resolveConPtyCompiler,
  runPreferencesScenario,
  runWindowsConPtyScenario,
} from '../../scripts/lib/pty-harness.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from '../helpers/in-process-cli.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const PKG = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

const SEMVER_LINE_RE = /^hm v\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;
const UNICODE_BOX_RE = /[\u2500-\u257f]/;
const SUBPROCESS_TIMEOUT_MS = 20_000;
// Per-step PTY wait (#475). Every wait returns as soon as its condition holds, so only a stuck TUI pays it:
// a loaded CI runner can keep the event loop busy for seconds while startup scans run.
const PTY_STEP_TIMEOUT_S = 30;
// Cover all 7 interactive step waits (startup, resize, P, Esc, N, Esc, q-exit) plus child cleanup.
const PTY_SESSION_TIMEOUT_MS = (7 * PTY_STEP_TIMEOUT_S + 30) * 1000;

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

function seedSandboxCaches(cacheDir, configDir = null) {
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
  writeCachedRemoteRegistry(loadBundledRegistry(), DEFAULT_REGISTRY_URL, now, cacheDir);

  const selfUpdateCachePath = path.join(cacheDir, 'self-update-cache.json');
  fs.writeFileSync(
    selfUpdateCachePath,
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
]);

function createIsolatedSandbox({ interactive = false, seedCaches = true } = {}) {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-'));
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

  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (upper.startsWith('HM_') || upper.startsWith('WSL_') || STRIPPED_ENV_KEYS.has(upper)) {
      continue;
    }
    env[key] = value;
  }

  env.PATH = buildMinimalPath();
  env.HOME = home;
  env.USERPROFILE = home;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.APPDATA = appdata;
  env.LOCALAPPDATA = localappdata;
  env.HM_CONFIG_DIR = configDir;
  env.HM_NO_AUTO_BACKUP = '1';
  env.HM_NO_WELCOME = '1';

  if (interactive) {
    env.TERM = 'xterm-256color';
  } else {
    env.NO_COLOR = '1';
    env.CI = '1';
  }

  if (seedCaches) {
    seedSandboxCaches(cacheDir, configDir);
  }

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

function runHm(args, sandbox, { timeout = SUBPROCESS_TIMEOUT_MS } = {}) {
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd: sandbox.work,
    env: withNoAutoBackup(sandbox.env),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout,
  });
}

function runHmAsync(args, sandbox, { timeout = SUBPROCESS_TIMEOUT_MS } = {}) {
  return new Promise((resolve) => {
    const child = spawn(process.execPath, [HM_BIN, ...args], {
      cwd: sandbox.work,
      env: withNoAutoBackup(sandbox.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
    });
    const out = [];
    const err = [];
    let settled = false;
    const timer = setTimeout(() => {
      try {
        child.kill('SIGKILL');
      } catch {
        // already exited
      }
    }, timeout);
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status: null, signal: null, error, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
    child.on('close', (status, signal) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve({ status, signal, error: undefined, stdout: Buffer.concat(out).toString('utf8'), stderr: Buffer.concat(err).toString('utf8') });
    });
  });
}

function assertCleanExecution(res, label) {
  assert.equal(res.error, undefined, `${label}: spawn error: ${res.error?.message}`);
  assert.equal(res.signal, null, `${label}: terminated by signal ${res.signal}`);
  assert.equal(
    res.status,
    0,
    `${label}: expected exit 0, got ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );
  const stdout = res.stdout || '';
  const stderr = res.stderr || '';
  assert.equal(stdout.includes('\x1b'), false, `${label}: unexpected ANSI escape in stdout`);
  assert.equal(stderr.includes('\x1b'), false, `${label}: unexpected ANSI escape in stderr`);
  const combined = `${stdout}\n${stderr}`;
  assert.equal(combined.includes('UnhandledPromiseRejection'), false, `${label}: UnhandledPromiseRejection detected`);
  assert.equal(combined.includes('TypeError:'), false, `${label}: TypeError detected`);
  assert.equal(combined.includes('ReferenceError:'), false, `${label}: ReferenceError detected`);
}

function assertPathInside(targetPath, parentDir, label) {
  const normTarget = process.platform === 'win32' ? path.resolve(targetPath).toLowerCase() : path.resolve(targetPath);
  const normParent = process.platform === 'win32' ? path.resolve(parentDir).toLowerCase() : path.resolve(parentDir);
  const rel = path.relative(normParent, normTarget);
  assert.ok(
    rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel)),
    `${label}: expected "${targetPath}" to reside inside "${parentDir}"`
  );
}

test('smoke: CLI help, version, and invalid flag POSIX exit codes', () => {
  const sandbox = createIsolatedSandbox({ seedCaches: false });
  try {
    const verRes = runHm(['--version'], sandbox);
    assertCleanExecution(verRes, 'hm --version');
    const verLine = verRes.stdout.trim();
    assert.match(verLine, SEMVER_LINE_RE, `hm --version output "${verLine}" should match semver format`);
    assert.equal(verLine, `hm v${PKG.version}`);

    const helpRes = runHm(['--help'], sandbox);
    assertCleanExecution(helpRes, 'hm --help');
    for (const token of ['status', 'discover', 'doctor', 'ecosystem', 'config']) {
      assert.ok(helpRes.stdout.includes(token), `hm --help should mention "${token}"`);
    }

    const badFlagRes = runHm(['--unknown-flag-xyz'], sandbox);
    assert.equal(badFlagRes.error, undefined);
    assert.equal(badFlagRes.signal, null);
    assert.equal(badFlagRes.status, 2, `hm --unknown-flag-xyz should exit 2, got ${badFlagRes.status}`);
    assert.ok((badFlagRes.stderr || '').trim().length > 0, 'hm --unknown-flag-xyz should write to stderr');

    const badThemeRes = runHm(['status', '--theme', 'nonexistent-theme-xyz'], sandbox);
    assert.equal(badThemeRes.error, undefined);
    assert.equal(badThemeRes.signal, null);
    assert.equal(badThemeRes.status, 2, `hm status --theme nonexistent-theme-xyz should exit 2, got ${badThemeRes.status}`);
    assert.ok((badThemeRes.stderr || '').trim().length > 0, 'invalid --theme should write to stderr');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('smoke: CLI read-only JSON & plain subcommands across isolated sandbox', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: true });
  try {
    const jsonChecks = [
      {
        args: ['status', '--json', '--no-desktop'],
        validate: (data) => {
          assert.equal(typeof data, 'object');
          assert.ok(Array.isArray(data.harnesses), 'status --json should include harnesses array');
          assert.ok(Array.isArray(data.artifacts), 'status --json should include artifacts array');
        },
      },
      {
        args: ['discover', '--json', '--no-desktop'],
        validate: (data) => {
          assert.ok(Array.isArray(data), 'discover --json should return an array');
          assert.ok(data.length > 0, 'discover --json should return catalog entries');
        },
      },
      {
        args: ['discover', '--new', '--json', '--no-desktop'],
        validate: (data) => {
          assert.ok(Array.isArray(data), 'discover --new --json should return an array');
        },
      },
      {
        args: ['discover', '--trending', '--json', '--no-desktop'],
        validate: (data) => {
          assert.ok(Array.isArray(data), 'discover --trending --json should return an array');
        },
      },
      {
        args: ['doctor', '--json'],
        validate: (data) => {
          assert.equal(typeof data, 'object');
          assert.ok(data.summary && typeof data.summary === 'object', 'doctor --json should include summary');
          assert.ok(Array.isArray(data.items), 'doctor --json should include items array');
        },
      },
      {
        args: ['ecosystem', '--json'],
        validate: (data) => {
          assert.equal(typeof data, 'object');
          assert.ok(Array.isArray(data.mcpServers), 'ecosystem --json should include mcpServers array');
          assert.ok(Array.isArray(data.skills), 'ecosystem --json should include skills array');
          assert.ok(Array.isArray(data.lsps), 'ecosystem --json should include lsps array');
        },
      },
      {
        args: ['mcp', '--json'],
        validate: (data) => {
          assert.ok(data !== null && typeof data === 'object', 'mcp --json should return valid JSON');
        },
      },
      {
        args: ['skills', '--json'],
        validate: (data) => {
          assert.ok(data !== null && typeof data === 'object', 'skills --json should return valid JSON');
        },
      },
      {
        args: ['lsp', '--json'],
        validate: (data) => {
          assert.ok(data !== null && typeof data === 'object', 'lsp --json should return valid JSON');
        },
      },
      {
        args: ['rules', '--json'],
        validate: (data) => {
          assert.ok(data !== null && typeof data === 'object', 'rules --json should return valid JSON');
        },
      },
      {
        args: ['ps', '--json'],
        validate: (data) => {
          assert.equal(typeof data, 'object');
          assert.ok(Array.isArray(data.activeProcesses), 'ps --json should include activeProcesses array');
        },
      },
      {
        args: ['sessions', '--json'],
        validate: (data) => {
          assert.ok(data !== null && typeof data === 'object', 'sessions --json should return valid JSON');
        },
      },
      {
        args: ['config', '--json'],
        validate: (data) => {
          assert.equal(typeof data, 'object');
          assert.equal(typeof data.path, 'string');
          assertPathInside(data.path, sandbox.tmp, 'config --json path');
          assert.ok(data.config && typeof data.config === 'object', 'config --json should include config object');
        },
      },
      {
        args: ['registry', 'status', '--json'],
        validate: (data) => {
          assert.equal(typeof data, 'object');
          assert.ok(data.counts && typeof data.counts === 'object', 'registry status --json should include counts');
          assert.ok(data.counts.total > 0, 'registry status --json should report non-zero catalog count');
        },
      },
    ];

    const runJsonCheck = async (check) => {
      const label = `hm ${check.args.join(' ')}`;
      const res = await runHmAsync(check.args, sandbox);
      assertCleanExecution(res, label);
      let parsed;
      try {
        parsed = JSON.parse(res.stdout);
      } catch (err) {
        assert.fail(`${label}: invalid JSON output (${err.message})\nstdout:\n${res.stdout}`);
      }
      check.validate(parsed);
    };
    const CONCURRENCY = 4;
    for (let i = 0; i < jsonChecks.length; i += CONCURRENCY) {
      await Promise.all(jsonChecks.slice(i, i + CONCURRENCY).map(runJsonCheck));
    }

    const [asciiStatusRes, doctorReportRes] = await Promise.all([
      runHmAsync(['status', '--ascii', '--no-color', '--no-desktop'], sandbox),
      runHmAsync(['doctor', '--report'], sandbox),
    ]);
    assertCleanExecution(asciiStatusRes, 'hm status --ascii --no-color');
    assert.ok(asciiStatusRes.stdout.trim().length > 0, 'status --ascii --no-color should produce output');
    assert.equal(
      UNICODE_BOX_RE.test(asciiStatusRes.stdout),
      false,
      'status --ascii --no-color must not contain Unicode box-drawing characters'
    );

    assertCleanExecution(doctorReportRes, 'hm doctor --report');
    assert.ok(doctorReportRes.stdout.trim().length > 0, 'doctor --report should produce non-empty report');
    assert.ok(doctorReportRes.stdout.includes('#'), 'doctor --report should output Markdown headings');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('smoke: CLI shell completions & isolated config mutations', async () => {
  const sandbox = createIsolatedSandbox({ seedCaches: false });
  const runInProc = (args) => runCliInProcess(args, { cwd: sandbox.work, env: withNoAutoBackup(sandbox.env) });
  try {
    const completionChecks = [
      { shell: 'pwsh', expectedToken: 'Register-ArgumentCompleter' },
      { shell: 'bash', expectedToken: 'complete' },
      { shell: 'zsh', expectedToken: 'compdef' },
    ];

    for (const { shell, expectedToken } of completionChecks) {
      const res = await runInProc(['completion', shell]);
      assertCleanExecution(res, `hm completion ${shell}`);
      assert.ok(res.stdout.trim().length > 0, `completion ${shell} should be non-empty`);
      assert.ok(
        res.stdout.includes(expectedToken),
        `completion ${shell} should include "${expectedToken}"`
      );
    }

    const mutations = [
      ['config', 'view', 'simple'],
      ['config', 'density', 'compact'],
      ['config', 'icons', 'ascii'],
      ['config', 'reduced-motion', 'on'],
      ['config', 'hover', 'auto'],
    ];

    for (const args of mutations) {
      const res = await runInProc(args);
      assertCleanExecution(res, `hm ${args.join(' ')}`);
    }

    assert.equal((await runInProc(['config', 'hover', 'invalid'])).status, 2);
    assert.equal((await runInProc(['config', 'hover'])).status, 2);
    assert.match((await runInProc(['config', 'show'])).stdout, /hover:\s+auto/);
    const afterMutateRes = await runInProc(['config', '--json']);
    assertCleanExecution(afterMutateRes, 'hm config --json (after mutations)');
    const mutated = JSON.parse(afterMutateRes.stdout);
    assertPathInside(mutated.path, sandbox.tmp, 'mutated config path');
    assert.equal(mutated.config.viewMode, 'simple');
    assert.equal(mutated.config.density, 'compact');
    assert.equal(mutated.config.icons, 'ascii');
    assert.equal(mutated.config.reducedMotion, true);
    assert.equal(mutated.config.hover, 'auto');

    const persistedRaw = JSON.parse(fs.readFileSync(mutated.path, 'utf8'));
    assert.equal(persistedRaw.viewMode, 'simple');
    assert.equal(persistedRaw.density, 'compact');
    assert.equal(persistedRaw.icons, 'ascii');
    assert.equal(persistedRaw.reducedMotion, true);

    const resetRes = await runInProc(['config', 'reset', '--yes']);
    assertCleanExecution(resetRes, 'hm config reset --yes');

    const afterResetRes = await runInProc(['config', '--json']);
    assertCleanExecution(afterResetRes, 'hm config --json (after reset)');
    const restored = JSON.parse(afterResetRes.stdout);
    assertPathInside(restored.path, sandbox.tmp, 'restored config path');
    assert.equal(restored.config.viewMode, 'simple');
    assert.equal(restored.config.density, 'comfortable');
    assert.equal(restored.config.icons, 'auto');
    assert.equal(restored.config.hover, 'off');
    assert.equal(restored.config.reducedMotion, false);
  } finally {
    rmTemp(sandbox.tmp);
  }
});

function runPosixPtySession(pyBin, sandbox, mode) {
  const pyScript = [
    'import base64, fcntl, json, os, pty, re, select, signal, struct, subprocess, sys, termios, time',
    'node_bin, hm_bin = sys.argv[1], sys.argv[2]',
    'mode = os.environ.get("HM_PTY_MODE", "interactive")',
    'child_env = {k: v for k, v in os.environ.items() if k != "HM_PTY_MODE"}',
    'step_s = float(sys.argv[3])',
    'master_fd, slave_fd = pty.openpty()',
    'proc = None',
    'buf = bytearray()',
    'ansi_re = re.compile(r"\\x1b(?:\\][^\\x07\\x1b]*(?:\\x07|\\x1b\\\\)|\\[[0-9;?]*[ -/]*[@-~])")',
    'def strip_ansi(raw_bytes):',
    '    return ansi_re.sub("", raw_bytes.decode("utf-8", errors="replace"))',
    'def drain(duration, stop_fn=None):',
    '    end = time.monotonic() + duration',
    '    while True:',
    '        rem = end - time.monotonic()',
    '        if rem <= 0:',
    '            break',
    '        try:',
    '            r, _, _ = select.select([master_fd], [], [], min(0.05, rem))',
    '        except OSError:',
    '            break',
    '        if r:',
    '            try:',
    '                chunk = os.read(master_fd, 4096)',
    '            except OSError:',
    '                time.sleep(0.02)',
    '                break',
    '            if not chunk:',
    '                time.sleep(0.02)',
    '                break',
    '            buf.extend(chunk)',
    '        if stop_fn is not None and stop_fn():',
    '            break',
    'def has_initial_frame():',
    '    idx = buf.find(b"\\x1b[?1049h")',
    '    if idx == -1:',
    '        return False',
    '    end = buf.find(b"\\x1b[?2026l", idx)',
    '    if end == -1:',
    '        return False',
    '    plain = strip_ansi(bytes(buf[idx:]))',
    '    return ("Installed" in plain) or ("Harness Manager" in plain)',
    'def in_raw_mode():',
    '    return not (termios.tcgetattr(slave_fd)[3] & (termios.ICANON | termios.ECHO))',
    'row_pat = re.compile(rb"\\x1b\\[(\\d+);1H")',
    'screen = {}',
    'parsed_pos = 0',
    'def sync_screen():',
    '    global parsed_pos',
    '    while True:',
    '        s = buf.find(b"\\x1b[?2026h", parsed_pos)',
    '        if s == -1:',
    '            break',
    '        e = buf.find(b"\\x1b[?2026l", s + 8)',
    '        if e == -1:',
    '            break',
    '        frame = bytes(buf[s + 8:e])',
    '        parsed_pos = e + 8',
    '        if frame.startswith(b"\\x1b[H\\x1b[2J"):',
    '            screen.clear()',
    '            for idx, line in enumerate(strip_ansi(frame[7:]).splitlines(), 1):',
    '                screen[idx] = line',
    '        else:',
    '            matches = list(row_pat.finditer(frame))',
    '            for i, m in enumerate(matches):',
    '                row_num = int(m.group(1))',
    '                seg_end = matches[i + 1].start() if i + 1 < len(matches) else len(frame)',
    '                screen[row_num] = strip_ansi(frame[m.end():seg_end])',
    'def screen_has(text):',
    '    sync_screen()',
    '    return any(text in line for line in screen.values())',
    'def is_main_screen_restored(modal_title):',
    '    sync_screen()',
    '    if screen_has(modal_title) or screen_has("Preferences") or screen_has("Activity & Notices"):',
    '        return False',
    '    footer = screen.get(resized_rows, "")',
    '    if ("actions" in footer) and ("commands" in footer) and ("quit" in footer):',
    '        return True',
    '    return ("dismiss" in footer) and (not screen_has("Close")) and (not screen_has("close"))',
    'def press_escape(modal_title):',
    '    os.write(master_fd, b"\\x1b")',
    '    drain(step_s, lambda: is_main_screen_restored(modal_title))',
    '    return is_main_screen_restored(modal_title)',
    'try:',
    '    fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 30, 100, 0, 0))',
    '    initial_lflag = termios.tcgetattr(slave_fd)[3]',
    '    initial_echo = bool(initial_lflag & termios.ECHO)',
    '    initial_canon = bool(initial_lflag & termios.ICANON)',
    '    proc = subprocess.Popen(',
    '        [node_bin, hm_bin],',
    '        stdin=slave_fd,',
    '        stdout=slave_fd,',
    '        stderr=slave_fd,',
    '        env=child_env,',
    '        start_new_session=True,',
    '        close_fds=True,',
    '    )',
    '    drain(step_s, lambda: has_initial_frame() and in_raw_mode())',
    '    rendered_initial = has_initial_frame()',
    '    if rendered_initial:',
    '        drain(0.2)',
    '    raw_mode_entered = False',
    '    alive_after_resize = False',
    '    rendered_after_resize = False',
    '    resized_rows, resized_cols = 30, 100',
    '    saw_preferences = False',
    '    closed_preferences = False',
    '    saw_notices = False',
    '    if rendered_initial and proc.poll() is None:',
    '        raw_mode_entered = in_raw_mode()',
    '        if mode == "interactive":',
    '            resize_start = len(buf)',
    '            fcntl.ioctl(slave_fd, termios.TIOCSWINSZ, struct.pack("HHHH", 34, 120, 0, 0))',
    '            def has_resized_frame():',
    '                chunk = bytes(buf[resize_start:])',
    '                # Only a complete full redraw counts: diff repaints join rows into one long line.',
    '                for part in chunk.split(b"\\x1b[2J")[1:]:',
    '                    frame, closed, _ = part.partition(b"\\x1b[?2026l")',
    '                    if closed and max((len(line) for line in strip_ansi(frame).splitlines()), default=0) >= 115:',
    '                        return True',
    '                return False',
    '            resize_deadline = time.monotonic() + step_s',
    '            while not has_resized_frame() and proc.poll() is None and time.monotonic() < resize_deadline:',
    '                try:',
    '                    os.kill(proc.pid, signal.SIGWINCH)',
    '                except OSError:',
    '                    pass',
    '                drain(1.0, has_resized_frame)',
    '            rendered_after_resize = has_resized_frame()',
    '            alive_after_resize = proc.poll() is None',
    '            resized_rows, resized_cols = struct.unpack("HHHH", fcntl.ioctl(slave_fd, termios.TIOCGWINSZ, b"\\x00" * 8))[:2]',
    '            os.write(master_fd, b"P")',
    '            drain(step_s, lambda: screen_has("Preferences"))',
    '            saw_preferences = screen_has("Preferences")',
    '            closed_preferences = press_escape("Preferences")',
    '            os.write(master_fd, b"N")',
    '            drain(step_s, lambda: screen_has("Activity & Notices"))',
    '            saw_notices = screen_has("Activity & Notices")',
    '            press_escape("Activity & Notices")',
    '            os.write(master_fd, b"q")',
    '        elif mode == "ctrl-c":',
    '            os.write(master_fd, b"\\x03")',
    '        elif mode == "sigterm":',
    '            try:',
    '                os.kill(proc.pid, signal.SIGTERM)',
    '            except OSError:',
    '                pass',
    '    timed_out = False',
    '    exit_deadline = time.monotonic() + step_s',
    '    while proc.poll() is None:',
    '        rem = exit_deadline - time.monotonic()',
    '        if rem <= 0:',
    '            timed_out = True',
    '            try:',
    '                os.killpg(proc.pid, signal.SIGKILL)',
    '            except OSError:',
    '                pass',
    '            proc.wait(timeout=2.0)',
    '            break',
    '        drain(min(0.1, rem))',
    '    drain(0.25)',
    '    after_lflag = termios.tcgetattr(slave_fd)[3]',
    '    restored_echo = bool(after_lflag & termios.ECHO)',
    '    restored_canon = bool(after_lflag & termios.ICANON)',
    'finally:',
    '    if proc is not None and proc.poll() is None:',
    '        try:',
    '            os.killpg(proc.pid, signal.SIGKILL)',
    '        except OSError:',
    '            pass',
    '    for fd in (slave_fd, master_fd):',
    '        try:',
    '            os.close(fd)',
    '        except OSError:',
    '            pass',
    'raw_out = bytes(buf)',
    'print(json.dumps({',
    '    "exitCode": proc.returncode,',
    '    "timedOut": timed_out,',
    '    "renderedInitial": rendered_initial,',
    '    "initialEcho": initial_echo,',
    '    "initialCanon": initial_canon,',
    '    "rawModeEntered": raw_mode_entered,',
    '    "restoredEcho": restored_echo,',
    '    "restoredCanon": restored_canon,',
    '    "aliveAfterResize": alive_after_resize,',
    '    "renderedAfterResize": rendered_after_resize,',
    '    "resizedRows": resized_rows,',
    '    "resizedCols": resized_cols,',
    '    "sawAltEnter": b"\\x1b[?1049h" in raw_out,',
    '    "sawPreferences": saw_preferences,',
    '    "closedPreferences": closed_preferences,',
    '    "sawNotices": saw_notices,',
    '    "sawAltExit": b"\\x1b[?1049l" in raw_out,',
    '    "sawCursorRestore": b"\\x1b[?25h" in raw_out,',
    '    "sawMouseOff": (b"\\x1b[?1000l" in raw_out) and (b"\\x1b[?1006l" in raw_out),',
    '    "sawBracketedPasteOff": b"\\x1b[?2004l" in raw_out,',
    '    "sawOscProgressClear": b"\\x1b]9;4;0" in raw_out,',
    '    "outputB64": base64.b64encode(raw_out).decode("ascii"),',
    '}))',
  ].join('\n');

  const env = {
    ...sandbox.env,
    HM_OSC_PROGRESS: '1',
    HM_PTY_MODE: mode,
  };

  const res = spawnSync(pyBin, ['-c', pyScript, process.execPath, HM_BIN, String(PTY_STEP_TIMEOUT_S)], {
    cwd: sandbox.work,
    env,
    encoding: 'utf8',
    shell: false,
    timeout: PTY_SESSION_TIMEOUT_MS,
  });

  assert.equal(res.error, undefined, `PTY helper (${mode}) spawn error: ${res.error?.message}`);
  assert.equal(res.signal, null, `PTY helper (${mode}) terminated by signal ${res.signal}`);
  assert.equal(
    res.status,
    0,
    `PTY helper (${mode}) exited ${res.status}\nstdout:\n${res.stdout}\nstderr:\n${res.stderr}`
  );

  const payload = JSON.parse(res.stdout);
  const ptyOutput = Buffer.from(payload.outputB64 || '', 'base64').toString('utf8');
  return { payload, ptyOutput };
}

function assertPtyCleanRestore(payload, ptyOutput, label) {
  assert.equal(payload.initialEcho, true, `${label}: PTY should start with termios ECHO enabled`);
  assert.equal(payload.initialCanon, true, `${label}: PTY should start with termios ICANON enabled`);
  assert.equal(payload.rawModeEntered, true, `${label}: TUI should enter raw mode (ECHO/ICANON off) while running`);
  assert.equal(payload.restoredEcho, true, `${label}: TUI exit must restore termios ECHO flag`);
  assert.equal(payload.restoredCanon, true, `${label}: TUI exit must restore termios ICANON flag`);
  assert.equal(payload.sawAltEnter, true, `${label}: PTY output must include alt-screen enter (\\x1b[?1049h)`);
  assert.equal(payload.sawAltExit, true, `${label}: PTY output must include alt-screen exit (\\x1b[?1049l)`);
  assert.equal(payload.sawCursorRestore, true, `${label}: PTY output must include cursor restore (\\x1b[?25h)`);
  const hoverStart = ptyOutput.indexOf('\x1b[?1003h');
  assert.ok(hoverStart >= 0 && ptyOutput.lastIndexOf('\x1b[?1003l') > hoverStart, `${label}: restore hover after entry`);
  assert.equal(payload.sawMouseOff, true, `${label}: PTY output must disable mouse tracking (\\x1b[?1000l\\x1b[?1006l)`);
  assert.equal(payload.sawBracketedPasteOff, true, `${label}: PTY output must disable bracketed paste (\\x1b[?2004l)`);
  assert.equal(payload.sawOscProgressClear, true, `${label}: PTY output must emit OSC 9;4 progress clear (\\x1b]9;4;0)`);
  assert.equal(ptyOutput.includes('UnhandledPromiseRejection'), false, `${label}: PTY output had UnhandledPromiseRejection`);
  assert.equal(ptyOutput.includes('TypeError'), false, `${label}: PTY output had TypeError`);
  assert.equal(ptyOutput.includes('ReferenceError'), false, `${label}: PTY output had ReferenceError`);
}

test('smoke: POSIX PTY interactive TUI startup, SIGWINCH resize, modals, termios & SIGINT/SIGTERM restore (Linux/macOS)', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX PTY smoke test runs on Linux/macOS');
    return;
  }

  const pyCheck = spawnSync('python3', ['-c', 'import sys; print(sys.executable)'], {
    encoding: 'utf8',
    shell: false,
    timeout: 5000,
  });
  if (pyCheck.error || pyCheck.status !== 0) {
    t.skip('python3 not available for PTY test');
    return;
  }
  const pyBin = (pyCheck.stdout || '').trim() || 'python3';

  const sandbox = createIsolatedSandbox({ interactive: true, seedCaches: true });
  try {
    assertCleanExecution(runHm(['config', 'hover', 'on'], sandbox), 'hm config hover on');
    // 1. Interactive session: startup -> SIGWINCH resize (100x30 -> 120x34) -> Preferences -> Notices -> q exit
    const interactive = runPosixPtySession(pyBin, sandbox, 'interactive');
    assert.equal(interactive.payload.timedOut, false, 'TUI did not exit in time after sending q');
    assert.equal(interactive.payload.renderedInitial, true, 'TUI did not emit alt-screen + initial frame in time');
    assert.equal(interactive.payload.exitCode, 0, `TUI exited with code ${interactive.payload.exitCode} instead of 0`);
    assert.equal(interactive.payload.aliveAfterResize, true, 'TUI must stay alive after TIOCSWINSZ + SIGWINCH resize');
    assert.equal(interactive.payload.renderedAfterResize, true, 'TUI must re-render after TIOCSWINSZ + SIGWINCH resize');
    assert.equal(interactive.payload.resizedCols, 120, 'PTY columns should reflect 120 after TIOCSWINSZ');
    assert.equal(interactive.payload.resizedRows, 34, 'PTY rows should reflect 34 after TIOCSWINSZ');
    assert.equal(interactive.payload.sawPreferences, true, 'Pressing P must render the Preferences modal');
    assert.equal(interactive.payload.closedPreferences, true, 'Pressing Esc must close the Preferences modal');
    assert.equal(interactive.payload.sawNotices, true, 'Pressing N must render the Notices modal');
    assertPtyCleanRestore(interactive.payload, interactive.ptyOutput, 'PTY interactive q-exit');

    // 2. Ctrl+C (\x03) exit restores termios, alt-screen, cursor, mouse tracking, and OSC 9;4 progress
    const ctrlC = runPosixPtySession(pyBin, sandbox, 'ctrl-c');
    assert.equal(ctrlC.payload.timedOut, false, 'TUI did not exit in time after sending Ctrl+C (\\x03)');
    assert.equal(ctrlC.payload.renderedInitial, true, 'Ctrl+C session did not render initial frame');
    assert.equal(ctrlC.payload.exitCode, 0, `TUI Ctrl+C exited with code ${ctrlC.payload.exitCode} instead of 0`);
    assertPtyCleanRestore(ctrlC.payload, ctrlC.ptyOutput, 'PTY Ctrl+C (\\x03) exit');

    // 3. SIGTERM signal exit restores termios, alt-screen, cursor, mouse tracking, and OSC 9;4 progress
    const sigterm = runPosixPtySession(pyBin, sandbox, 'sigterm');
    assert.equal(sigterm.payload.timedOut, false, 'TUI did not exit in time after SIGTERM');
    assert.equal(sigterm.payload.renderedInitial, true, 'SIGTERM session did not render initial frame');
    const expectedSigtermCode = 128 + (os.constants.signals.SIGTERM || 15);
    assert.equal(
      sigterm.payload.exitCode,
      expectedSigtermCode,
      `TUI SIGTERM exited with code ${sigterm.payload.exitCode} instead of ${expectedSigtermCode}`
    );
    assertPtyCleanRestore(sigterm.payload, sigterm.ptyOutput, 'PTY SIGTERM exit');
  } finally {
    rmTemp(sandbox.tmp);
  }
});

test('smoke: Windows ConPTY interactive TUI startup, resize, Ctrl+C & hm.exe PE launcher raw/VT restore', (t) => {
  if (process.platform !== 'win32') {
    t.skip('Windows ConPTY smoke test runs on Windows');
    return;
  }

  const compiler = resolveConPtyCompiler();
  if (!compiler.ok) {
    t.skip(compiler.error || 'C# compiler unavailable for Windows ConPTY smoke test');
    return;
  }

  const buildTmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-smoke-conpty-'));
  const sandbox = createIsolatedSandbox({ interactive: true, seedCaches: true });
  sandbox.env.HM_NO_PATH_CHECK = '1';
  sandbox.env.HM_OFFLINE = '1';
  sandbox.env.HM_DISABLE_HOST_DISCOVERY = '1';

  try {
    const { exePath: driverExe } = compileConPtyDriver(path.join(buildTmp, 'driver'));
    const launcher = buildStagedWindowsLauncher(path.join(buildTmp, 'launcher'));

    // 1. hm.exe PE launcher interactive resize + q exit
    const interactive = runPreferencesScenario(runWindowsConPtyScenario, {
      driverExe,
      sandbox,
      targetExe: launcher.exePath,
      targetArgs: [],
      initialCols: 100,
      initialRows: 30,
      steps: [
        { type: 'wait_initial' },
        { type: 'resize', cols: 120, rows: 34, minLineLen: 112 },
      ],
    });
    assert.equal(interactive.payload.timedOut, false, 'Windows ConPTY hm.exe session timed out');
    assert.equal(interactive.payload.renderedInitial, true, 'Windows ConPTY hm.exe did not render initial frame');
    assert.equal(interactive.payload.exitCode, 0, `Windows ConPTY hm.exe exited ${interactive.payload.exitCode}`);
    assert.deepEqual(
      interactive.payload.stepResults.filter((s) => !s.ok),
      [],
      'Windows ConPTY interactive steps failed'
    );
    assert.deepEqual(interactive.consoleRestore.failures, [], 'Windows ConPTY raw-mode/VT cleanup failed');

    // 2. hm Ctrl+C (\x03) raw-mode & VT-mode cleanup
    const ctrlC = runWindowsConPtyScenario({
      driverExe,
      sandbox,
      targetExe: process.execPath,
      targetArgs: [HM_BIN],
      steps: [
        { type: 'wait_initial' },
        { type: 'write', text: '\x03' },
      ],
    });
    assert.equal(ctrlC.payload.timedOut, false, 'Windows ConPTY Ctrl+C session timed out');
    assert.equal(ctrlC.payload.exitCode, 0, `Windows ConPTY Ctrl+C exited ${ctrlC.payload.exitCode}`);
    assert.deepEqual(ctrlC.consoleRestore.failures, [], 'Windows ConPTY Ctrl+C raw-mode/VT cleanup failed');
  } finally {
    rmTemp(sandbox.tmp);
    rmTemp(buildTmp);
  }
});
