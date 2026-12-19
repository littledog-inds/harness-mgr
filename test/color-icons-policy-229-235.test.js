import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  c,
  cErr,
  isColorEnabled,
  isStderrColorEnabled,
  isStreamColorEnabled,
  resolveStreamColorPolicy,
  setColorEnabled,
  setColorPolicy,
  setStreamColorEnabled,
  stripAnsi,
} from '../src/ansi.js';
import { resolveIconMode } from '../src/fonts.js';
import {
  CliError,
  createDebugLogger,
  formatCliError,
  linkUrl,
  renderCliError,
} from '../src/cli/shared.js';
import { rmTemp } from './helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const TTY = { isTTY: true };
const PIPE = { isTTY: false };
const CLEAN_ENV = { TERM: 'xterm-256color' };
const ANSI_ESCAPE_RE = /\x1b(?:\[|\])/;
const NERD_PUA_RE = /[\uE000-\uF8FF]/;
const UNICODE_ICON_OR_BOX_RE = /[◆▸★●▲✗◇○✓⊘╭╮╰╯─│├┤┼]/;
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

function createSandbox(prefix = 'hm-229-235-') {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const home = path.join(tmp, 'home');
  const work = path.join(tmp, 'work');
  const configDir = path.join(tmp, 'config');
  const cacheDir = path.join(tmp, 'cache');
  for (const d of [home, work, configDir, cacheDir]) {
    fs.mkdirSync(d, { recursive: true });
  }
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify({ detectDesktopApps: false, registryUrl: LOOPBACK_REGISTRY_URL }, null, 2),
    'utf8'
  );
  const stubPath = path.join(tmp, 'offline-fetch-stub.mjs');
  fs.writeFileSync(
    stubPath,
    "globalThis.fetch = async (input) => { const u = typeof input === 'string' ? input : input?.url || String(input); throw new Error('offline stub: ' + u); };\n",
    'utf8'
  );
  const offlineStubUrl = pathToFileURL(stubPath).href;

  const baseEnv = {
    PATH: buildMinimalPath(),
    HOME: home,
    USERPROFILE: home,
    APPDATA: tmp,
    LOCALAPPDATA: tmp,
    XDG_CONFIG_HOME: tmp,
    XDG_CACHE_HOME: cacheDir,
    HM_CONFIG_DIR: configDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_CACHE_DIR: cacheDir,
    HM_NO_WELCOME: '1',
    TERM: 'xterm-256color',
  };
  if (process.platform === 'win32' && process.env.SystemRoot) {
    baseEnv.SystemRoot = process.env.SystemRoot;
  }

  return {
    tmp,
    work,
    offlineStubUrl,
    env(extra = {}) {
      const merged = { ...baseEnv, ...extra };
      for (const [k, v] of Object.entries(merged)) {
        if (v === undefined) delete merged[k];
      }
      return merged;
    },
    cleanup() {
      rmTemp(tmp);
    },
  };
}

function runHm(args, sandbox, extraEnv = {}) {
  return spawnSync(process.execPath, ['--import', sandbox.offlineStubUrl, BIN_PATH, ...args], {
    cwd: sandbox.work,
    env: sandbox.env(extraEnv),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 25_000,
    windowsHide: true,
  });
}

// ── #229: resolveStreamColorPolicy 5-tier precedence ────────────────────────

test('#229 resolveStreamColorPolicy: tier 1 (--json / --plain) overrides --color, FORCE_COLOR, and TTY on both streams', () => {
  const aggressiveEnv = { TERM: 'xterm-256color', FORCE_COLOR: '1' };

  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(['--json', '--color']), env: aggressiveEnv, stdout: TTY, stderr: TTY }),
    { stdout: false, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(['--plain', '--color']), env: aggressiveEnv, stdout: TTY, stderr: TTY }),
    { stdout: false, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: ['--json'], env: { FORCE_COLOR: '3' }, stdout: TTY, stderr: TTY }),
    { stdout: false, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: { plain: true, color: true }, env: aggressiveEnv, stdout: TTY, stderr: TTY }),
    { stdout: false, stderr: false }
  );
});

test('#229 resolveStreamColorPolicy: tier 2 (--no-color) overrides --color, FORCE_COLOR, and TTY', () => {
  assert.deepEqual(
    resolveStreamColorPolicy({
      flags: new Set(['--no-color', '--color']),
      env: { TERM: 'xterm-256color', FORCE_COLOR: '1' },
      stdout: TTY,
      stderr: TTY,
    }),
    { stdout: false, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({
      flags: { noColor: true, color: true },
      env: { FORCE_COLOR: '2' },
      stdout: TTY,
      stderr: TTY,
    }),
    { stdout: false, stderr: false }
  );
});

test('#229 resolveStreamColorPolicy: tier 3 (NO_COLOR, HM_NO_COLOR, TERM=dumb) overrides --color and FORCE_COLOR', () => {
  const colorFlags = new Set(['--color']);

  for (const env of [
    { TERM: 'xterm-256color', NO_COLOR: '1', FORCE_COLOR: '1' },
    { TERM: 'xterm-256color', NO_COLOR: '0', FORCE_COLOR: '1' },
    { TERM: 'xterm-256color', HM_NO_COLOR: '1', FORCE_COLOR: '1' },
    { TERM: 'xterm-256color', HM_NO_COLOR: '0', FORCE_COLOR: '1' },
    { TERM: 'dumb', FORCE_COLOR: '1' },
    { TERM: 'DUMB', FORCE_COLOR: '1' },
    { TERM: ' dumb ', FORCE_COLOR: '1' },
  ]) {
    assert.deepEqual(
      resolveStreamColorPolicy({ flags: colorFlags, env, stdout: TTY, stderr: TTY }),
      { stdout: false, stderr: false },
      `Expected tier 3 disable for env=${JSON.stringify(env)}`
    );
  }

  // Empty NO_COLOR / HM_NO_COLOR are treated as unset
  assert.deepEqual(
    resolveStreamColorPolicy({
      flags: new Set(),
      env: { TERM: 'xterm-256color', NO_COLOR: '', HM_NO_COLOR: '' },
      stdout: TTY,
      stderr: PIPE,
    }),
    { stdout: true, stderr: false }
  );
});

test('#229 resolveStreamColorPolicy: tier 4 (--color / non-zero FORCE_COLOR) enables both streams even when piped; FORCE_COLOR=0 is unset', () => {
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(['--color']), env: CLEAN_ENV, stdout: PIPE, stderr: PIPE }),
    { stdout: true, stderr: true }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '1' }, stdout: PIPE, stderr: PIPE }),
    { stdout: true, stderr: true }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '3' }, stdout: PIPE, stderr: PIPE }),
    { stdout: true, stderr: true }
  );

  // FORCE_COLOR=0 or empty string must NOT force color — falls through to tier 5 per-stream TTY
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '0' }, stdout: PIPE, stderr: TTY }),
    { stdout: false, stderr: true }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '' }, stdout: TTY, stderr: PIPE }),
    { stdout: true, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '0' }, stdout: PIPE, stderr: PIPE }),
    { stdout: false, stderr: false }
  );
});

test('#229 resolveStreamColorPolicy: tier 5 evaluates stdout.isTTY and stderr.isTTY independently', () => {
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: PIPE, stderr: TTY }),
    { stdout: false, stderr: true }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: TTY, stderr: PIPE }),
    { stdout: true, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: TTY, stderr: TTY }),
    { stdout: true, stderr: true }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: PIPE, stderr: PIPE }),
    { stdout: false, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: null, env: CLEAN_ENV, stdout: null, stderr: null }),
    { stdout: false, stderr: false }
  );
});

// ── #229: per-stream state, c vs cErr, and setColorEnabled backward compat ──

test('#229 per-stream state: setColorPolicy & setStreamColorEnabled gate c and cErr independently', () => {
  const prevStdout = isColorEnabled();
  const prevStderr = isStderrColorEnabled();
  try {
    const applied = setColorPolicy({ stdout: false, stderr: true });
    assert.deepEqual(applied, { stdout: false, stderr: true });
    assert.equal(isColorEnabled(), false);
    assert.equal(isStderrColorEnabled(), true);
    assert.equal(isStreamColorEnabled('stdout'), false);
    assert.equal(isStreamColorEnabled('stderr'), true);

    assert.equal(c.red('err'), 'err');
    assert.equal(c.bold('err'), 'err');
    assert.equal(c.reset, '');

    assert.ok(cErr.red('err').includes('\x1b['), 'cErr.red should emit ANSI when stderr color is enabled');
    assert.equal(stripAnsi(cErr.red('err')), 'err');
    assert.equal(cErr.bold('err'), '\x1b[1merr\x1b[22m');
    assert.equal(cErr.reset, '\x1b[0m');

    // Flip via setStreamColorEnabled independently
    assert.equal(setStreamColorEnabled('stdout', true), true);
    assert.equal(isStderrColorEnabled(), true);
    assert.equal(setStreamColorEnabled('stderr', false), false);
    assert.equal(isColorEnabled(), true);

    assert.ok(c.green('ok').includes('\x1b['));
    assert.equal(cErr.green('ok'), 'ok');
    assert.equal(cErr.reset, '');

    // cErr exposes the exact same surface as c
    assert.deepEqual(Object.keys(cErr).sort(), Object.keys(c).sort());
  } finally {
    setColorPolicy({ stdout: prevStdout, stderr: prevStderr });
  }
});

test('#229 backward compat: setColorEnabled updates both stdout and stderr and honors HM_NO_COLOR when reset to null', () => {
  const prevNoColor = process.env.NO_COLOR;
  const prevHmNoColor = process.env.HM_NO_COLOR;
  try {
    delete process.env.NO_COLOR;
    delete process.env.HM_NO_COLOR;

    assert.equal(setColorEnabled(false), false);
    assert.equal(isColorEnabled(), false);
    assert.equal(isStderrColorEnabled(), false);
    assert.equal(c.cyan('hi'), 'hi');
    assert.equal(cErr.cyan('hi'), 'hi');

    assert.equal(setColorEnabled(true), true);
    assert.equal(isColorEnabled(), true);
    assert.equal(isStderrColorEnabled(), true);
    assert.ok(c.cyan('hi').includes('\x1b['));
    assert.ok(cErr.cyan('hi').includes('\x1b['));

    // Resetting to null falls back to env (including HM_NO_COLOR)
    process.env.HM_NO_COLOR = '1';
    assert.equal(setColorEnabled(null), false);
    assert.equal(isStderrColorEnabled(), false);

    delete process.env.HM_NO_COLOR;
    assert.deepEqual(setColorPolicy(null), { stdout: true, stderr: true });
  } finally {
    if (prevNoColor === undefined) delete process.env.NO_COLOR;
    else process.env.NO_COLOR = prevNoColor;
    if (prevHmNoColor === undefined) delete process.env.HM_NO_COLOR;
    else process.env.HM_NO_COLOR = prevHmNoColor;
    setColorEnabled(null);
  }
});

// ── #235: resolveIconMode off-TTY / TERM=dumb / JSON / plain ASCII fallback ──

test('#235 resolveIconMode: auto falls back to ascii off-TTY, under TERM=dumb, or with json/plain and skips detectNerdFont()', () => {
  let fsCalls = 0;
  const spyFs = {
    existsSync: () => {
      fsCalls++;
      return false;
    },
    readdirSync: () => {
      fsCalls++;
      return [];
    },
  };

  // 2-arg form: resolveIconMode('auto', opts)
  const offTty = resolveIconMode('auto', { isTTY: false, env: CLEAN_ENV, platform: 'linux', fs: spyFs });
  assert.equal(offTty.mode, 'ascii');
  assert.equal(offTty.setting, 'auto');
  assert.equal(offTty.detection.detected, false);
  assert.ok(typeof offTty.detection.reason === 'string' && offTty.detection.reason.length > 0);

  // 3-arg form: resolveIconMode('auto', null, opts)
  const offTty3 = resolveIconMode('auto', null, { isTTY: false, env: CLEAN_ENV, platform: 'linux', fs: spyFs });
  assert.equal(offTty3.mode, 'ascii');
  assert.equal(offTty3.setting, 'auto');

  // Stream object form
  const offStdout = resolveIconMode('auto', null, { stdout: PIPE, env: CLEAN_ENV, platform: 'linux', fs: spyFs });
  assert.equal(offStdout.mode, 'ascii');

  // TERM=dumb (case-insensitive) even on TTY
  const dumbLower = resolveIconMode('auto', { isTTY: true, env: { TERM: 'dumb' }, platform: 'linux', fs: spyFs });
  assert.equal(dumbLower.mode, 'ascii');
  assert.equal(dumbLower.setting, 'auto');
  assert.match(dumbLower.detection.reason, /TERM=dumb/i);

  const dumbUpper = resolveIconMode('auto', { isTTY: true, env: { TERM: ' DUMB ' }, platform: 'linux', fs: spyFs });
  assert.equal(dumbUpper.mode, 'ascii');

  // JSON and plain modes even on TTY
  const jsonMode = resolveIconMode('auto', { isTTY: true, json: true, env: CLEAN_ENV, platform: 'linux', fs: spyFs });
  assert.equal(jsonMode.mode, 'ascii');
  assert.equal(jsonMode.setting, 'auto');

  const plainMode = resolveIconMode('auto', { isTTY: true, plain: true, env: CLEAN_ENV, platform: 'linux', fs: spyFs });
  assert.equal(plainMode.mode, 'ascii');
  assert.equal(plainMode.setting, 'auto');

  assert.equal(fsCalls, 0, 'detectNerdFont filesystem scanning must be skipped on off-TTY/dumb/json/plain auto fallback');

  // Injecting a virtual fs without isTTY must NOT infer TTY when stdout is piped
  const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
  try {
    Object.defineProperty(process.stdout, 'isTTY', { value: false, configurable: true });
    const fsWithoutTty = resolveIconMode('auto', { platform: 'linux', env: CLEAN_ENV, fs: spyFs });
    assert.equal(fsWithoutTty.mode, 'ascii');
    assert.equal(fsCalls, 0, 'Injecting fs without isTTY must not scan fonts or infer TTY');
  } finally {
    if (origStdoutTty) Object.defineProperty(process.stdout, 'isTTY', origStdoutTty);
    else delete process.stdout.isTTY;
  }

  // Passing process.env with isTTY: true (under non-dumb TERM) must reuse detectNerdFont() cache
  const prevTerm = process.env.TERM;
  const prevHmIcons = process.env.HM_ICONS;
  try {
    process.env.TERM = 'xterm-256color';
    delete process.env.HM_ICONS;
    const cachedA = resolveIconMode('auto', { env: process.env, isTTY: true });
    const cachedB = resolveIconMode('auto', { env: process.env, isTTY: true });
    assert.equal(cachedA.detection, cachedB.detection, 'env: process.env startup call must preserve detectNerdFont cache');
  } finally {
    if (prevTerm === undefined) delete process.env.TERM;
    else process.env.TERM = prevTerm;
    if (prevHmIcons === undefined) delete process.env.HM_ICONS;
    else process.env.HM_ICONS = prevHmIcons;
  }
});

test('#235 resolveIconMode: explicit overrides (config, CLI, HM_ICONS) remain respected off-TTY and under TERM=dumb', () => {
  const nonTtyDumb = { isTTY: false, json: true, env: { TERM: 'dumb' }, platform: 'linux', fs: { existsSync: () => false, readdirSync: () => [] } };

  assert.equal(resolveIconMode('nerd', nonTtyDumb).mode, 'nerd');
  assert.equal(resolveIconMode('nerd', nonTtyDumb).setting, 'nerd');

  assert.equal(resolveIconMode('unicode', nonTtyDumb).mode, 'unicode');
  assert.equal(resolveIconMode('unicode', nonTtyDumb).setting, 'unicode');

  assert.equal(resolveIconMode('ascii', { isTTY: true, env: CLEAN_ENV, platform: 'linux', fs: nonTtyDumb.fs }).mode, 'ascii');

  // Explicit CLI override wins over auto/config even off-TTY
  assert.equal(resolveIconMode('auto', 'nerd', nonTtyDumb).mode, 'nerd');
  assert.equal(resolveIconMode('auto', 'unicode', nonTtyDumb).mode, 'unicode');
  assert.equal(resolveIconMode('unicode', 'ascii', { isTTY: true, env: CLEAN_ENV, platform: 'linux', fs: nonTtyDumb.fs }).mode, 'ascii');

  // Explicit HM_ICONS env override
  assert.equal(
    resolveIconMode('auto', null, { isTTY: false, env: { TERM: 'dumb', HM_ICONS: 'unicode' }, platform: 'linux', fs: nonTtyDumb.fs }).mode,
    'unicode'
  );
  // HM_ICONS=auto triggers off-TTY ascii fallback even if config was 'nerd'
  assert.equal(
    resolveIconMode('nerd', null, { isTTY: false, env: { TERM: 'xterm-256color', HM_ICONS: 'auto' }, platform: 'linux', fs: nonTtyDumb.fs }).mode,
    'ascii'
  );
});

test('#235 resolveIconMode: TTY auto selects nerd when Nerd Font detected and unicode otherwise', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-235-fonts-'));
  try {
    const fontDir = path.join(tmpDir, 'fonts', 'JetBrainsMonoNerdFont');
    fs.mkdirSync(fontDir, { recursive: true });
    fs.writeFileSync(path.join(fontDir, 'JetBrainsMonoNerdFont-Regular.ttf'), 'fake');

    const virtualXdg = '/virtual-235';
    const mapPath = (p) => {
      if (p === virtualXdg) return tmpDir;
      if (p.startsWith(`${virtualXdg}/`)) return path.join(tmpDir, ...p.slice(virtualXdg.length + 1).split('/'));
      return null;
    };
    const virtualFs = {
      existsSync: (p) => {
        const m = mapPath(p);
        return m ? fs.existsSync(m) : false;
      },
      readdirSync: (p, o) => {
        const m = mapPath(p);
        if (!m) throw new Error('ENOENT');
        return fs.readdirSync(m, o);
      },
    };

    const ttyNerd = resolveIconMode('auto', {
      isTTY: true,
      platform: 'linux',
      homeDir: '/home/tester',
      env: { TERM: 'xterm-256color', XDG_DATA_HOME: virtualXdg },
      fs: virtualFs,
    });
    assert.equal(ttyNerd.mode, 'nerd');
    assert.equal(ttyNerd.setting, 'auto');

    const ttyUnicode = resolveIconMode('auto', {
      isTTY: true,
      platform: 'linux',
      homeDir: '/home/tester',
      env: { TERM: 'xterm-256color' },
      fs: { existsSync: () => false, readdirSync: () => [] },
    });
    assert.equal(ttyUnicode.mode, 'unicode');
    assert.equal(ttyUnicode.setting, 'auto');
  } finally {
    rmTemp(tmpDir);
  }
});

// ── #229 Phase 2: per-stream renderCliError / debugLog / linkUrl ────────────

test('#229 Phase 2: renderCliError, formatCliError, createDebugLogger, and linkUrl respect per-stream stdout:false / stderr:true policy', () => {
  const prevStdout = isColorEnabled();
  const prevStderr = isStderrColorEnabled();
  const origWrite = process.stderr.write;
  const origStderrTty = Object.getOwnPropertyDescriptor(process.stderr, 'isTTY');
  try {
    setColorPolicy({ stdout: false, stderr: true });

    // stdout helpers emit plain text while stderr error rendering stays colored
    assert.equal(c.red('plain-stdout'), 'plain-stdout');
    assert.equal(ANSI_ESCAPE_RE.test(c.bold('plain-stdout')), false);

    const outChunks = [];
    const errChunks = [];
    const err = new CliError('Disk quota exceeded', { exitCode: 1, code: 'QUOTA', hint: 'Free some space.' });
    const exitCode = renderCliError(err, null, {
      stdout: { write: (s) => outChunks.push(String(s)) },
      stderr: { write: (s) => errChunks.push(String(s)) },
    });
    assert.equal(exitCode, 1);
    assert.equal(outChunks.join(''), '');
    const errOutput = errChunks.join('');
    assert.ok(ANSI_ESCAPE_RE.test(errOutput), `Expected colored stderr error when stderr color is enabled: ${errOutput}`);
    assert.ok(stripAnsi(errOutput).includes('Error: Disk quota exceeded'));

    // formatCliError defaults to stderr color policy
    assert.ok(ANSI_ESCAPE_RE.test(formatCliError(err)));

    // JSON mode suppresses ANSI even when stderr color is enabled
    const jsonOutChunks = [];
    const jsonErrChunks = [];
    renderCliError(err, { jsonMode: true }, {
      stdout: { write: (s) => jsonOutChunks.push(String(s)) },
      stderr: { write: (s) => jsonErrChunks.push(String(s)) },
    });
    assert.equal(jsonErrChunks.join(''), '');
    const jsonOut = jsonOutChunks.join('');
    assert.equal(ANSI_ESCAPE_RE.test(jsonOut), false, 'JSON error output must never emit ANSI escapes');
    assert.equal(JSON.parse(jsonOut).ok, false);

    // createDebugLogger styles prefix via cErr (colored when stderr:true, plain when stderr:false)
    const debugColorChunks = [];
    process.stderr.write = (chunk) => {
      debugColorChunks.push(String(chunk));
      return true;
    };
    createDebugLogger(true)('phase2-color');
    assert.ok(ANSI_ESCAPE_RE.test(debugColorChunks.join('')), 'debugLog should style prefix when stderr color is enabled');

    setColorPolicy({ stdout: true, stderr: false });
    const debugPlainChunks = [];
    process.stderr.write = (chunk) => {
      debugPlainChunks.push(String(chunk));
      return true;
    };
    createDebugLogger(true)('phase2-plain');
    assert.equal(ANSI_ESCAPE_RE.test(debugPlainChunks.join('')), false, 'debugLog must emit zero ANSI when stderr color is disabled');

    // linkUrl evaluates stderr color independently when stream === process.stderr
    Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });
    setColorPolicy({ stdout: false, stderr: true });
    assert.ok(
      linkUrl('https://example.com', 'docs', process.stderr).includes('\x1b]8;;https://example.com\x07'),
      'linkUrl on TTY stderr should emit OSC-8 when stderr color is enabled even if stdout color is off'
    );
    setColorPolicy({ stdout: true, stderr: false });
    assert.equal(
      linkUrl('https://example.com', 'docs', process.stderr),
      'docs',
      'linkUrl on TTY stderr must omit OSC-8 when stderr color is disabled'
    );
  } finally {
    process.stderr.write = origWrite;
    if (origStderrTty) Object.defineProperty(process.stderr, 'isTTY', origStderrTty);
    else delete process.stderr.isTTY;
    setColorPolicy({ stdout: prevStdout, stderr: prevStderr });
  }
});

// ── #229 & #235 Phase 2: CLI subprocess verification ────────────────────────

test('#229 subprocess: HM_NO_COLOR=1 suppresses ANSI even with FORCE_COLOR=1 and --color on stdout and stderr', () => {
  const sb = createSandbox('hm-229-nocolor-');
  try {
    // Control: FORCE_COLOR=1 without HM_NO_COLOR emits ANSI on help stdout and error stderr
    const controlHelp = runHm(['--help'], sb, { FORCE_COLOR: '1' });
    assert.equal(controlHelp.status, 0, controlHelp.stderr);
    assert.ok(ANSI_ESCAPE_RE.test(controlHelp.stdout), 'Control FORCE_COLOR=1 should emit ANSI on --help');
    assert.match(controlHelp.stdout, /\bHM_NO_COLOR\b/, '--help must document HM_NO_COLOR');

    const controlErr = runHm(['nonexistent-subcmd-229'], sb, { FORCE_COLOR: '1' });
    assert.equal(controlErr.status, 2);
    assert.ok(ANSI_ESCAPE_RE.test(controlErr.stderr), 'Control FORCE_COLOR=1 should emit ANSI on error stderr');

    // HM_NO_COLOR=1 + FORCE_COLOR=1 + --color -> zero ANSI on stdout and stderr
    const helpRes = runHm(['--help', '--color'], sb, { HM_NO_COLOR: '1', FORCE_COLOR: '1' });
    assert.equal(helpRes.status, 0, helpRes.stderr);
    assert.equal(ANSI_ESCAPE_RE.test(helpRes.stdout), false, 'HM_NO_COLOR=1 must suppress ANSI on stdout even with --color & FORCE_COLOR=1');
    assert.equal(ANSI_ESCAPE_RE.test(helpRes.stderr), false, 'HM_NO_COLOR=1 must suppress ANSI on stderr');

    const errRes = runHm(['nonexistent-subcmd-229', '--color'], sb, { HM_NO_COLOR: '1', FORCE_COLOR: '1' });
    assert.equal(errRes.status, 2);
    assert.equal(ANSI_ESCAPE_RE.test(errRes.stdout), false);
    assert.equal(ANSI_ESCAPE_RE.test(errRes.stderr), false, 'HM_NO_COLOR=1 must suppress ANSI on stderr errors even with --color & FORCE_COLOR=1');
  } finally {
    sb.cleanup();
  }
});

test('#229 subprocess: --json suppresses ANSI escapes on stdout, stderr, errors, and --debug even with FORCE_COLOR=1 and --color', () => {
  const sb = createSandbox('hm-229-json-');
  try {
    const okJson = runHm(['config', 'show', '--json', '--color', '--debug'], sb, { FORCE_COLOR: '1' });
    assert.equal(okJson.status, 0, okJson.stderr);
    assert.equal(ANSI_ESCAPE_RE.test(okJson.stdout), false, '--json stdout must contain zero ANSI escapes');
    assert.equal(ANSI_ESCAPE_RE.test(okJson.stderr), false, '--json --debug stderr must contain zero ANSI escapes');
    const parsedOk = JSON.parse(okJson.stdout);
    assert.ok(parsedOk && typeof parsedOk === 'object');

    const errJson = runHm(['nonexistent-subcmd-229', '--json', '--color'], sb, { FORCE_COLOR: '1' });
    assert.equal(errJson.status, 2);
    assert.equal(ANSI_ESCAPE_RE.test(errJson.stdout), false, '--json error stdout must contain zero ANSI escapes');
    assert.equal(ANSI_ESCAPE_RE.test(errJson.stderr), false, '--json error stderr must contain zero ANSI escapes');
    const parsedErr = JSON.parse(errJson.stdout);
    assert.equal(parsedErr.ok, false);
    assert.equal(parsedErr.code, 'UNKNOWN_COMMAND');
  } finally {
    sb.cleanup();
  }
});

test('#235 subprocess: piped CLI commands emit zero Nerd Font PUA or Unicode status/box glyphs by default and honor explicit --unicode/--nerd overrides', () => {
  const sb = createSandbox('hm-235-piped-');
  try {
    const commands = [
      ['status', '--no-desktop'],
      ['doctor'],
      ['discover'],
      ['ecosystem'],
      ['mcp'],
      ['skills'],
    ];

    for (const args of commands) {
      const res = runHm(args, sb);
      assert.equal(res.status, 0, `hm ${args.join(' ')} failed: ${res.stderr}`);
      assert.equal(
        NERD_PUA_RE.test(res.stdout),
        false,
        `Piped hm ${args.join(' ')} must emit zero Nerd Font PUA glyphs`
      );
      assert.equal(
        UNICODE_ICON_OR_BOX_RE.test(res.stdout),
        false,
        `Piped hm ${args.join(' ')} must emit zero Unicode status/box glyphs`
      );
    }

    // Default piped config show reports active: ascii (auto fallback)
    const cfgAuto = runHm(['config', 'show'], sb);
    assert.equal(cfgAuto.status, 0, cfgAuto.stderr);
    assert.match(cfgAuto.stdout, /\(active:\s*ascii\b/i, `Expected active: ascii in piped config show:\n${cfgAuto.stdout}`);

    // Explicit --unicode and --nerd CLI overrides still work when piped off-TTY
    const cfgUnicode = runHm(['config', 'show', '--unicode'], sb);
    assert.equal(cfgUnicode.status, 0, cfgUnicode.stderr);
    assert.match(cfgUnicode.stdout, /\(active:\s*unicode\b/i, `Expected active: unicode with --unicode:\n${cfgUnicode.stdout}`);

    const cfgNerd = runHm(['config', 'show', '--nerd'], sb);
    assert.equal(cfgNerd.status, 0, cfgNerd.stderr);
    assert.match(cfgNerd.stdout, /\(active:\s*nerd\b/i, `Expected active: nerd with --nerd:\n${cfgNerd.stdout}`);
  } finally {
    sb.cleanup();
  }
});
