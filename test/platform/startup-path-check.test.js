import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  checkHmSelfInstalls,
  getHmInstallFingerprint,
  isPathCheckDisabled,
  isPathCheckSilenced,
  silencePathCheck,
} from '../../src/doctor/path-check.js';
import { maybeWarnPathShadow, checkPostUpdatePathShadow } from '../../src/cli/path-check.js';
import { planHmShadowedFix } from '../../src/doctor-fixers.js';
import { mayShadowHm } from '../../src/cli/dispatch.js';
import { createInitialTuiState, getTopActiveModal } from '../../src/tui/state.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { renderFrame } from '../../src/tui/render.js';
import { runTui } from '../../src/tui.js';
import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const HM_BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const IS_WIN = process.platform === 'win32';

// Silence state and activity logs must never touch the real config directory.
const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-519-')));
const prevConfigDir = process.env.HM_CONFIG_DIR;
process.env.HM_CONFIG_DIR = path.join(sandbox, 'config');
after(() => {
  if (prevConfigDir === undefined) delete process.env.HM_CONFIG_DIR;
  else process.env.HM_CONFIG_DIR = prevConfigDir;
  rmTemp(sandbox);
});

function write(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
  return file;
}

/** An npm-style global install in `<root>/<name>`, laid out for the host platform. */
function npmInstall(root, name, version) {
  const prefix = path.join(root, name);
  const pkgDir = IS_WIN ? path.join(prefix, 'node_modules', 'harness-mgr') : path.join(prefix, 'lib', 'node_modules', 'harness-mgr');
  const entry = write(path.join(pkgDir, 'bin', 'hm.js'), '#!/usr/bin/env node\n');
  write(path.join(pkgDir, 'package.json'), JSON.stringify({ name: 'harness-mgr', version, bin: { hm: './bin/hm.js' } }));
  const binDir = IS_WIN ? prefix : path.join(prefix, 'bin');
  if (IS_WIN) {
    write(path.join(binDir, 'hm.cmd'), '@ECHO off\r\n"%~dp0\\node_modules\\harness-mgr\\bin\\hm.js" %*\r\n');
  } else {
    fs.chmodSync(entry, 0o755);
    fs.mkdirSync(binDir, { recursive: true });
    fs.symlinkSync(entry, path.join(binDir, 'hm'));
  }
  return { binDir, entry };
}

function shadowFixture(label) {
  const root = path.join(sandbox, label);
  const older = npmInstall(root, 'older', '2.0.0');
  const newer = npmInstall(root, 'newer', '2.5.0');
  const env = { PATH: [older.binDir, newer.binDir].join(path.delimiter), ...(IS_WIN ? { PATHEXT: '.CMD' } : {}) };
  return { older, newer, env };
}

function ttyStream() {
  const out = { isTTY: true, text: '' };
  out.write = (s) => {
    out.text += s;
    return true;
  };
  return out;
}

test('#519: detection reports active vs shadowed installs, and nothing on a clean PATH', async () => {
  const { older, env } = shadowFixture('detect');
  const found = await checkHmSelfInstalls({ env });
  assert.equal(found.active.version, '2.0.0');
  assert.deepEqual(found.shadowed.map((s) => s.version), ['2.5.0']);
  assert.equal(found.fingerprint, getHmInstallFingerprint([found.active, ...found.shadowed]));
  assert.equal(await checkHmSelfInstalls({ env: { ...env, PATH: older.binDir } }), null);
});

test('#519: the CLI pre-filter needs hm in two POSIX PATH directories and never filters Windows', { skip: IS_WIN }, () => {
  const { older, env } = shadowFixture('prefilter');
  assert.equal(mayShadowHm(env), true);
  assert.equal(mayShadowHm({ PATH: older.binDir }), false);
  assert.equal(mayShadowHm({ PATH: [older.binDir, older.binDir].join(':') }), false);
  assert.equal(mayShadowHm({ PATH: older.binDir }, 'win32'), true);
});

test('#519: HM_NO_PATH_CHECK and CI disable the check; silencing is per fingerprint and 0600', () => {
  assert.equal(isPathCheckDisabled({ HM_NO_PATH_CHECK: '1' }), true);
  assert.equal(isPathCheckDisabled({ CI: 'true' }), true);
  assert.equal(isPathCheckDisabled({}), false);

  assert.equal(isPathCheckSilenced('aaaa'), false);
  assert.deepEqual(silencePathCheck('aaaa'), { ok: true });
  assert.equal(isPathCheckSilenced('aaaa'), true);
  assert.equal(isPathCheckSilenced('bbbb'), false);
  if (!IS_WIN) {
    assert.equal(fs.statSync(path.join(process.env.HM_CONFIG_DIR, 'path-check.json')).mode & 0o777, 0o600);
  }
});

test('#519: interactive CLI warns on stderr, and is silent for machine, quiet, non-TTY, CI and opt-out runs', async () => {
  const { env } = shadowFixture('warn');
  const found = await checkHmSelfInstalls({ env });
  const run = async ({ flags = [], extraEnv = {}, cmd = 'status', stdin = { isTTY: true }, stdout = { isTTY: true }, stderr = ttyStream() } = {}) => {
    const warned = await maybeWarnPathShadow({ flags: new Set(flags) }, cmd, {
      check: async () => found,
      env: extraEnv,
      stdin,
      stdout,
      stderr,
    });
    return { warned, text: stripAnsi(stderr.text || '') };
  };

  const shown = await run();
  assert.equal(shown.warned, true);
  assert.equal(shown.text.trim().split('\n').length, 2);
  assert.match(shown.text, /older.*shadows.*newer/);
  assert.match(shown.text, /hm doctor --fix-path/);

  for (const flag of ['--json', '--plain', '-q', '--quiet', '--ci', '--format', '--no-input']) {
    assert.deepEqual(await run({ flags: [flag] }), { warned: false, text: '' }, flag);
  }
  assert.equal((await run({ extraEnv: { CI: '1' } })).warned, false);
  assert.equal((await run({ extraEnv: { HM_NO_PATH_CHECK: '1' } })).warned, false);
  assert.equal((await run({ stdin: { isTTY: false } })).warned, false);
  assert.equal((await run({ stdout: { isTTY: false } })).warned, false);
  assert.equal((await run({ stderr: { isTTY: false, text: '', write() {} } })).warned, false);
  for (const cmd of ['doctor', 'self-update', 'mcp-server', 'completion']) {
    assert.equal((await run({ cmd })).warned, false, cmd);
  }

  silencePathCheck(found.fingerprint);
  assert.equal((await run()).warned, false, 'silenced fingerprint');
});

test('#519: post-update check prints the exact command when it cannot prompt', async () => {
  const { newer, env } = shadowFixture('post-noinput');
  const lines = [];
  const res = await checkPostUpdatePathShadow(
    { flags: new Set(['--no-input']) },
    { env, currentEntryPath: newer.entry, canPrompt: false, write: (l) => lines.push(stripAnsi(l)) }
  );
  assert.equal(res.fixed, false);
  assert.equal(res.fixCommand, 'hm doctor --fix-path');
  assert.ok(lines.includes('Fix: hm doctor --fix-path'), lines.join('\n'));
});

test('#519: post-update check is quiet when the updated install is the active one or not shadowed', async () => {
  const { older, env } = shadowFixture('post-active');
  const lines = [];
  const opts = { currentEntryPath: older.entry, canPrompt: false, write: (l) => lines.push(l) };
  assert.equal(await checkPostUpdatePathShadow({ flags: new Set() }, { ...opts, env }), null);
  assert.equal(await checkPostUpdatePathShadow({ flags: new Set() }, { ...opts, env: { ...env, PATH: older.binDir } }), null);
  assert.deepEqual(lines, []);
});

test('#519: post-update prompt removes the shadowing install only after "yes", with argv and no shell', async () => {
  const { older, newer, env } = shadowFixture('post-prompt');
  const calls = [];
  const deps = {
    env,
    currentEntryPath: newer.entry,
    canPrompt: true,
    write: () => {},
    applyOptions: {
      lockPath: path.join(sandbox, 'cleanup.lock'),
      runCommand: async (cmd, args) => {
        calls.push([cmd, ...args]);
        return { ok: true, code: 0 };
      },
    },
  };

  const declined = await checkPostUpdatePathShadow({ flags: new Set() }, { ...deps, confirm: async () => false });
  assert.equal(declined.fixed, false);
  assert.deepEqual(calls, []);

  await checkPostUpdatePathShadow({ flags: new Set() }, { ...deps, confirm: async () => true });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0].slice(0, 3), ['npm', 'uninstall', '-g']);
  assert.equal(calls[0][calls[0].indexOf('--prefix') + 1], IS_WIN ? older.binDir : path.dirname(older.binDir));
});

test('#519: removing the active copy warns that the shell must be restarted or rehashed', async () => {
  const { env } = shadowFixture('rehash');
  const { item } = await checkHmSelfInstalls({ env });
  const plan = await planHmShadowedFix(item);
  assert.equal(plan.status, 'planned');
  assert.match(plan.warnings.join('\n'), /Removing the active hm copy/);
});

function runHm(args, env) {
  const home = path.join(sandbox, 'cli-home');
  fs.mkdirSync(home, { recursive: true });
  return spawnSync(process.execPath, [HM_BIN, ...args], {
    encoding: 'utf8',
    timeout: 60_000,
    env: {
      ...process.env,
      HOME: home,
      USERPROFILE: home,
      HM_CONFIG_DIR: path.join(home, 'config'),
      HM_CACHE_DIR: path.join(home, 'cache'),
      HM_DISABLE_HOST_DISCOVERY: '1',
      HM_NO_DEPRECATION: '1',
      ...env,
    },
  });
}

test('#519: `hm doctor --fix-path --dry-run` previews hm-shadowed cleanup without touching disk', () => {
  const { older, newer, env } = shadowFixture('dryrun');
  const res = runHm(['doctor', '--fix-path', '--dry-run', '--json'], {
    ...env,
    PATH: [env.PATH, path.dirname(process.execPath)].join(path.delimiter),
  });
  assert.equal(res.status, 0, res.stderr);
  const body = JSON.parse(res.stdout);
  assert.equal(body.dryRun, true);
  assert.deepEqual(body.planned.map((p) => p.kind), ['hm-shadowed']);
  assert.equal(res.stderr.includes('Warning:'), false, 'non-TTY runs never print the PATH warning');
  assert.equal(fs.existsSync(older.entry), true);
  assert.equal(fs.existsSync(newer.entry), true);
});

test('#519: `--fix-path` accepts --format json and rejects --format github', () => {
  const { env } = shadowFixture('format');
  const PATH = [env.PATH, path.dirname(process.execPath)].join(path.delimiter);
  const json = runHm(['doctor', '--fix-path', '--dry-run', '--format', 'json'], { ...env, PATH });
  assert.equal(json.status, 0, json.stderr);
  assert.equal(JSON.parse(json.stdout).dryRun, true);
  const github = runHm(['doctor', '--fix-path', '--format', 'github'], {});
  assert.equal(github.status, 2);
  assert.match(github.stderr + github.stdout, /--fix-path/);
});

test('#519: `--fix-path` rejects conflicting options', () => {
  for (const extra of [['--fix'], ['--safe-only'], ['--report'], ['--ci'], ['--strict'], ['claude']]) {
    const res = runHm(['doctor', '--fix-path', ...extra], {});
    assert.equal(res.status, 2, `${extra}: ${res.stderr}`);
    assert.match(res.stderr + res.stdout, /--fix-path/);
  }
});

function tuiHarness(found) {
  const state = createInitialTuiState({ loading: false });
  const calls = { copied: [], notices: [], silenced: [] };
  const runtime = { lastCols: 100, lastRows: 30, lastHitMap: {}, exited: false };
  const core = {
    stdout: { columns: 100, rows: 30 },
    render: () => {},
    setNotice: (level, text) => calls.notices.push({ level, text }),
    copyTextToClipboard: (text, { onResult }) => {
      calls.copied.push(text);
      onResult(true);
    },
    isSmallTerminal: () => false,
    clearToastTimer: () => {},
    resetTabSelection: () => {},
  };
  const services = {
    silenceHmPathCheck: async (fp) => {
      calls.silenced.push(fp);
      return { ok: true };
    },
    loadConfig: () => state.config,
  };
  const actions = { ...createTuiActions({ state, runtime, services, core }) };
  const ctx = { state, runtime, services, core, actions, actionMenu: {} };
  const press = createKeypressHandler(ctx);
  const mouse = createMouseHandler(ctx);
  actions.openPathShadowModal(found);
  return { state, runtime, actions, calls, mouse, key: (str, name = str) => press(str, { name }) };
}

function frame(state, cols = 100, rows = 30) {
  const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
  const out = renderFrame(state, cols, rows, hitMap);
  return { text: stripAnsi(out), lines: out.split('\n'), hitMap };
}

test('#519: TUI modal shows both installs with versions and managers and fits small terminals', async () => {
  const { env } = shadowFixture('render');
  const { state } = tuiHarness(await checkHmSelfInstalls({ env }));
  assert.equal(getTopActiveModal(state), 'pathShadow');
  for (const [cols, rows] of [[100, 30], [60, 18]]) {
    const { text, lines, hitMap } = frame(state, cols, rows);
    assert.match(text, /Multiple hm installs on PATH/);
    assert.match(text, /ACTIVE\s+npm\s+v2\.0\.0/);
    assert.match(text, /Copy cleanup command/);
    assert.match(text, /Don't remind me for this install set/);
    assert.equal(hitMap.modalItems.length, 5);
    assert.ok(lines.every((l) => visibleLength(l) <= cols));
  }
  assert.match(frame(state).text, /SHADOWED\s+npm\s+v2\.5\.0/);
});

test('#519: TUI modal keys copy, open Doctor, silence, clean up and dismiss', async () => {
  const { env } = shadowFixture('keys');
  const found = await checkHmSelfInstalls({ env });

  const copy = tuiHarness(found);
  await copy.key('c');
  assert.equal(copy.calls.copied.length, 1);
  assert.match(copy.calls.copied[0], /npm uninstall -g --prefix/);
  assert.equal(getTopActiveModal(copy.state), 'pathShadow', 'copy keeps the modal open');

  const doctor = tuiHarness(found);
  await doctor.key('d');
  assert.equal(doctor.state.pathShadowModal, null);
  assert.equal(doctor.state.doctorDiagnostics.items[0].kind, 'hm-shadowed');
  assert.equal(doctor.state.doctorDiagnostics.pendingFsScan, true, 'fix flows must still wait for the full scan');

  const keepsRows = tuiHarness(found);
  keepsRows.state.doctorDiagnostics = { items: [{ key: 'x', kind: 'arch', severity: 'warn', title: 'Arch' }] };
  await keepsRows.key('d');
  assert.deepEqual(keepsRows.state.doctorDiagnostics.items.map((i) => i.kind).sort(), ['arch', 'hm-shadowed']);
  assert.match(frame(doctor.state).text, /Multiple hm installs on PATH/);

  const silence = tuiHarness(found);
  await silence.key('s');
  assert.deepEqual(silence.calls.silenced, [found.fingerprint]);
  assert.equal(silence.state.pathShadowModal, null);

  // Enter runs the default option: the existing keep chooser, which confirms before removing anything.
  const cleanup = tuiHarness(found);
  await cleanup.key('\r', 'return');
  assert.equal(cleanup.state.pathShadowModal, null);
  assert.equal(cleanup.state.picker.kind, 'hm-shadowed');

  const dismiss = tuiHarness(found);
  await dismiss.key('\x1b', 'escape');
  assert.equal(getTopActiveModal(dismiss.state), null);
  assert.deepEqual(dismiss.calls.silenced, []);

  const clicked = tuiHarness(found);
  clicked.state.mouseEnabled = true;
  const { hitMap } = frame(clicked.state);
  clicked.runtime.lastHitMap = hitMap;
  const silenceRow = hitMap.modalItems[3];
  await clicked.mouse({ btn: 0, col: silenceRow.startCol, row: silenceRow.rowStart });
  assert.deepEqual(clicked.calls.silenced, [found.fingerprint]);
});

async function startTui({ env = {}, check }) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new EventEmitter();
  Object.assign(stdout, { isTTY: true, columns: 100, rows: 30, text: '' });
  stdout.write = (chunk) => {
    stdout.text += String(chunk);
    return true;
  };
  const done = runTui({
    stdin,
    stdout,
    env: { HM_NO_WELCOME: '1', ...env },
    skipInitialRefresh: true,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    services: { configFileExists: () => true, checkHmSelfInstalls: check },
  });
  await new Promise((r) => setTimeout(r, 150));
  const quit = async () => {
    stdin.write('\x03');
    await new Promise((r) => setTimeout(r, 50));
  };
  return { stdin, stdout, quit, done };
}

test('#519: TUI startup paints first, then opens the modal; CI and HM_NO_PATH_CHECK skip the check', async () => {
  const { env } = shadowFixture('startup');
  const found = await checkHmSelfInstalls({ env });
  let release;
  const pending = new Promise((r) => {
    release = r;
  });
  const tui = await startTui({ check: () => pending });
  assert.match(stripAnsi(tui.stdout.text), /Installed/, 'first paint happens while the check is pending');
  assert.doesNotMatch(stripAnsi(tui.stdout.text), /Multiple hm installs/);
  release(found);
  await new Promise((r) => setTimeout(r, 100));
  assert.match(stripAnsi(tui.stdout.text), /Multiple hm installs on PATH/);
  await tui.quit();

  for (const skipEnv of [{ CI: '1' }, { HM_NO_PATH_CHECK: '1' }]) {
    let called = 0;
    const skipped = await startTui({ env: skipEnv, check: async () => (called++, found) });
    assert.equal(called, 0, JSON.stringify(skipEnv));
    await skipped.quit();
  }
});

test('#519: TUI startup holds the modal while the user is typing a filter', async () => {
  const { env } = shadowFixture('typing');
  const found = await checkHmSelfInstalls({ env });
  let release;
  const pending = new Promise((r) => {
    release = r;
  });
  const tui = await startTui({ check: () => pending });
  tui.stdin.write('/');
  await new Promise((r) => setTimeout(r, 50));
  release(found);
  await new Promise((r) => setTimeout(r, 100));
  assert.doesNotMatch(stripAnsi(tui.stdout.text), /Multiple hm installs/);
  tui.stdin.write('\r'); // leave filter mode
  for (let i = 0; i < 200 && !stripAnsi(tui.stdout.text).includes('Multiple hm installs on PATH'); i++) {
    await new Promise((r) => setTimeout(r, 50));
  }
  assert.match(stripAnsi(tui.stdout.text), /Multiple hm installs on PATH/);
  await tui.quit();
});
