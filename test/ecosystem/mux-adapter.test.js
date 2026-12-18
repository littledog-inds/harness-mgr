import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { cmdLaunch, preflightHarnessBinary, resolveLaunchExecutable, runDirectInteractiveSpawn } from '../../src/cli/launch.js';
import { buildSafeMuxEnv, collectExcludedCheckoutDirs, runMuxCommand, shouldUseSplitHandoff, validateSafeCwd } from '../../src/mux/detect.js';
import { buildHerdrCleanupArgs, buildHerdrPaneCommand, launchHerdr } from '../../src/mux/herdr.js';
import { cmdPs } from '../../src/cli/status.js';
import { scanRunningProcesses } from '../../src/processes.js';
import { runTui } from '../../src/tui.js';
import { getTopActiveModal } from '../../src/tui/state.js';
import { buildProcessesModal } from '../../src/tui/modals.js';
import {
  detectActiveMux,
  resolveMuxBinary,
  launchInMux,
  openSplitHandoff,
  listLiveMuxPanes,
  focusMuxPane,
  peekMuxPane,
  joinProcessesWithMuxPanes,
  validatePaneId,
  validateCommandArgv,
  buildTmuxLaunchArgs,
  buildRexLaunchArgs,
  buildHerdrLaunchPlanArgs,
  buildWindowsTerminalLaunchArgs,
  escapeTmuxArg,
  escapeTmuxCwd,
  escapeWindowsTerminalArg,
} from '../../src/mux/index.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

// Rex panes get the checkout-filtered PATH (POSIX hosts only); these tests pass no PATH, so it is the fallback
const REX_ENV_ARGS = process.platform === 'win32' ? [] : ['--env', 'PATH=/usr/local/bin:/usr/bin:/bin'];
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeFakeTty(columns = 100, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.rawModes = [];
  stdin.setRawMode = (mode) => {
    stdin.rawModes.push(Boolean(mode));
  };
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  let outBuf = '';
  stdout.on('data', (chunk) => {
    outBuf += chunk.toString('utf8');
  });
  return {
    stdin,
    stdout,
    getOut: () => outBuf,
    clearOut: () => {
      outBuf = '';
    },
  };
}

async function waitUntil(pred, timeoutMs = 10000, intervalMs = 15, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (pred()) return;
  throw new Error(`waitUntil timed out waiting for ${label} after ${timeoutMs}ms`);
}

function makeBaseTuiServices(harnesses, overrides = {}) {
  return {
    configFileExists: () => true,
    loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
    saveConfig: () => {},
    saveConfigSafe: () => ({ ok: true }),
    replaceConfigSafe: () => ({ ok: true }),
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: async () => ({ harnesses, artifacts: [] }),
    scanHostHarnesses: async () => ({ harnesses, artifacts: [] }),
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
    scanRunningProcesses: async () => ({
      available: false,
      byHarness: new Map(),
      pidsByHarness: new Map(),
      byDesktop: new Map(),
      activeProcesses: [],
      totalAiRamBytes: 0,
      wslVm: { running: false, ramBytes: 0 },
    }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => null,
    refreshRemoteRegistry: async () => ({ ok: false, error: 'offline' }),
    ...overrides,
  };
}

// ---------------------------------------------------------------------------
// 1. Multiplexer Detection (tmux, herdr, rex with --autostart=false, wt, none)
//    + checkout-excluding binary resolution
// ---------------------------------------------------------------------------

test('#294 detect: identifies tmux, herdr 0.9.5, rex (--autostart=false), wt fallback, and none with stubbed runners', async () => {
  const seenShellFlags = [];

  // tmux active ($TMUX + tmux binary on PATH)
  const tmuxRes = await detectActiveMux({
    env: { TMUX: '/tmp/tmux-1000/default,4123,0', TMUX_PANE: '%7' },
    binaries: { tmux: '/usr/bin/tmux', herdr: null, rex: null, wt: null },
  });
  assert.equal(tmuxRes.active, true);
  assert.equal(tmuxRes.backend, 'tmux');
  assert.equal(tmuxRes.paneId, '%7');
  assert.equal(tmuxRes.supportsSplitHandoff, true);
  assert.equal(tmuxRes.supportsLivePanes, true);

  // tmux NOT active when binary is missing even if $TMUX is set
  const tmuxMissingBin = await detectActiveMux({
    env: { TMUX: '/tmp/tmux-1000/default,4123,0' },
    binaries: { tmux: null, herdr: null, rex: null, wt: null },
  });
  assert.equal(tmuxMissingBin.active, false);
  assert.equal(tmuxMissingBin.backend, null);

  // herdr 0.9.5 active via nested `result.pane.pane_id` envelope (ignoring outer request `id`)
  const herdrCalls = [];
  const herdrRes = await detectActiveMux({
    env: { HERDR_ENV: '1', HERDR_WORKSPACE_ID: 'w1' },
    binaries: { tmux: null, herdr: '/usr/local/bin/herdr', rex: null, wt: null },
    runner: async (cmd, args, runOpts) => {
      seenShellFlags.push(runOpts.shell);
      herdrCalls.push([cmd, ...args]);
      if (args[0] === 'pane' && args[1] === 'current') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            id: 'req-outer-999',
            ok: true,
            result: { pane: { pane_id: 'w1:p4', workspace_id: 'w1' } },
          }),
          stderr: '',
        };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(herdrRes.active, true);
  assert.equal(herdrRes.backend, 'herdr');
  assert.equal(herdrRes.paneId, 'w1:p4');
  assert.equal(herdrRes.session, 'w1');
  assert.equal(herdrRes.supportsSplitHandoff, true);
  assert.ok(herdrCalls.some((c) => c[1] === 'pane' && c[2] === 'current'));

  // herdr fallback to `herdr status` when `herdr pane current` fails
  const herdrStatusRes = await detectActiveMux({
    env: {},
    binaries: { tmux: null, herdr: '/usr/local/bin/herdr', rex: null, wt: null },
    runner: async (_cmd, args, runOpts) => {
      seenShellFlags.push(runOpts.shell);
      if (args[0] === 'status') {
        return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { running: true, session: 'main' } }), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: 'unsupported' };
    },
  });
  assert.equal(herdrStatusRes.active, true);
  assert.equal(herdrStatusRes.backend, 'herdr');
  assert.equal(herdrStatusRes.session, 'main');

  // rex active via `rex --autostart=false ls --json` (must NEVER autostart server during detection)
  const rexProbeArgs = [];
  const rexRes = await detectActiveMux({
    env: { REX_SESSION: 'work' },
    binaries: { tmux: null, herdr: null, rex: '/usr/local/bin/rex', wt: null },
    runner: async (_cmd, args, runOpts) => {
      seenShellFlags.push(runOpts.shell);
      rexProbeArgs.push([...args]);
      if (args[0] === '--autostart=false' && args[1] === 'ls' && args[2] === '--json') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify([{ id: 'sess-1', label: 'work', active: true }]),
          stderr: '',
        };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(rexRes.active, true);
  assert.equal(rexRes.backend, 'rex');
  assert.deepEqual(rexProbeArgs[0], ['--autostart=false', 'ls', '--json']);

  // Windows Terminal fallback ($WT_SESSION + wt on PATH)
  const wtRes = await detectActiveMux({
    env: { WT_SESSION: '00000000-1111-2222-3333-444444444444' },
    binaries: { tmux: null, herdr: null, rex: null, wt: 'C:\\Windows\\System32\\wt.exe' },
  });
  assert.equal(wtRes.active, true);
  assert.equal(wtRes.backend, 'wt');
  assert.equal(wtRes.supportsSplitHandoff, false);
  assert.equal(wtRes.supportsLivePanes, false);

  // includeFallback: false excludes wt
  const noFallbackRes = await detectActiveMux({
    env: { WT_SESSION: '00000000-1111-2222-3333-444444444444' },
    binaries: { tmux: null, herdr: null, rex: null, wt: 'C:\\Windows\\System32\\wt.exe' },
    includeFallback: false,
  });
  assert.equal(noFallbackRes.active, false);
  assert.equal(noFallbackRes.backend, null);

  // None active
  const noneRes = await detectActiveMux({
    env: {},
    binaries: { tmux: null, herdr: null, rex: null, wt: null },
  });
  assert.equal(noneRes.active, false);
  assert.equal(noneRes.backend, null);
  assert.deepEqual(noneRes.detected, []);

  // All runner invocations strictly pass shell: false
  assert.ok(seenShellFlags.length > 0 && seenShellFlags.every((f) => f === false));
});

test('#294 security: resolveMuxBinary excludes checkout-local PATH dirs, checkout symlinks, and untrusted Windows batch files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mux-sec-294-'));
  const checkoutDir = path.join(tmpRoot, 'repo');
  const checkoutSub = path.join(checkoutDir, 'packages', 'app');
  const localBin = path.join(checkoutDir, 'node_modules', '.bin');
  const externalBin = path.join(tmpRoot, 'system-bin');
  fs.mkdirSync(path.join(checkoutDir, '.git'), { recursive: true });
  fs.mkdirSync(checkoutSub, { recursive: true });
  fs.mkdirSync(localBin, { recursive: true });
  fs.mkdirSync(externalBin, { recursive: true });

  try {
    const ext = process.platform === 'win32' ? '.exe' : '';
    const badRex = path.join(localBin, `rex${ext}`);
    const goodRex = path.join(externalBin, `rex${ext}`);
    fs.writeFileSync(badRex, 'evil', { mode: 0o755 });
    fs.writeFileSync(goodRex, 'good', { mode: 0o755 });

    // Project-local `node_modules/.bin` BEFORE external bin must be skipped in favor of external bin
    const envPath = `${localBin}${path.delimiter}${externalBin}`;
    const resolved = resolveMuxBinary('rex', {
      env: { PATH: envPath, Path: envPath },
      processCwd: checkoutSub,
    });
    assert.equal(path.resolve(resolved), path.resolve(goodRex));

    // When only checkout-local binary exists, resolveMuxBinary returns null (never probes checkout)
    const blockedOnly = resolveMuxBinary('rex', {
      env: { PATH: localBin, Path: localBin },
      processCwd: checkoutSub,
    });
    assert.equal(blockedOnly, null);

    // Windows batch probe binary is rejected unless `allowBatch: true`
    if (process.platform === 'win32') {
      const batHerdr = path.join(externalBin, 'herdr.cmd');
      fs.writeFileSync(batHerdr, '@echo off\r\necho hijacked\r\n', 'utf8');
      assert.equal(
        resolveMuxBinary('herdr', { env: { PATH: externalBin, Path: externalBin }, processCwd: checkoutSub }),
        null,
        'Automatic mux probe on Windows must reject .cmd batch files'
      );
    }

    // Symlink outside checkout pointing INTO checkout must also be rejected (when platform supports symlinks)
    const symlinkBinDir = path.join(tmpRoot, 'symlink-bin');
    fs.mkdirSync(symlinkBinDir, { recursive: true });
    const symlinkPath = path.join(symlinkBinDir, `herdr${ext}`);
    const targetInsideCheckout = path.join(localBin, `herdr${ext}`);
    fs.writeFileSync(targetInsideCheckout, 'evil', { mode: 0o755 });
    let symlinkCreated = false;
    try {
      fs.symlinkSync(targetInsideCheckout, symlinkPath);
      symlinkCreated = true;
    } catch {}
    if (symlinkCreated) {
      const resolvedLink = resolveMuxBinary('herdr', {
        env: { PATH: symlinkBinDir, Path: symlinkBinDir },
        processCwd: checkoutSub,
      });
      assert.equal(resolvedLink, null, 'Symlink resolving inside checkout must be rejected');
    }
  } finally {
    rmTemp(tmpRoot);
  }
});

// ---------------------------------------------------------------------------
// 2. Strict arg validation, tmux direct-exec + `;` escaping, WT `;` escaping
// ---------------------------------------------------------------------------

test('#294 security: rejects option injection and preserves tmux direct-exec & WT command separator escaping', async () => {
  for (const badId of ['-t', '--all', 'pane 1', 'pane\n2', 'pane\0id', '', '   ']) {
    assert.throws(() => validatePaneId(badId), `Must reject unsafe pane ID: ${JSON.stringify(badId)}`);
  }
  assert.equal(validatePaneId('%12'), '%12');
  assert.equal(validatePaneId('main:0.1'), 'main:0.1');
  assert.equal(validatePaneId('w1:p2'), 'w1:p2');

  assert.throws(() => validateCommandArgv('-rf', []));
  assert.throws(() => validateCommandArgv('claude\nrm', []));
  assert.throws(() => validateCommandArgv('claude', ['bad\0arg']));

  await assert.rejects(() => focusMuxPane('tmux', '--evil-flag', { binaries: { tmux: '/usr/bin/tmux' } }));
  await assert.rejects(() => peekMuxPane('rex', '-f', { binaries: { rex: '/usr/bin/rex' } }));
  await assert.rejects(() => focusMuxPane('herdr', 'bad id', { binaries: { herdr: '/usr/bin/herdr' } }));

  // tmux direct-exec multi-arg form even with zero args & spaces/metachars in executable path
  const tmuxNoArgs = buildTmuxLaunchArgs({
    cmd: '/opt/my tools/claude $(id)',
    args: [],
    mode: 'split',
    cwd: '/tmp/my repo',
  });
  assert.deepEqual(tmuxNoArgs, [
    'split-window',
    '-h',
    '-c',
    '/tmp/my repo',
    '--',
    '/usr/bin/env',
    '--',
    '/opt/my tools/claude $(id)',
  ]);

  // tmux zero-arg executable containing `=` uses positional sh exec without interpolation
  const tmuxEqPath = buildTmuxLaunchArgs({ cmd: '/opt/a=b/claude', args: [], mode: 'window' });
  assert.deepEqual(tmuxEqPath, ['new-window', '--', '/bin/sh', '-c', 'exec "$1"', '_', '/opt/a=b/claude']);

  // tmux escapes standalone `;` and `\;` tokens so tmux never splits into a second tmux command
  assert.equal(escapeTmuxArg(';'), '\\;');
  assert.equal(escapeTmuxArg('\\;'), '\\\\;');
  assert.equal(escapeTmuxArg('a;b'), 'a;b');
  const tmuxSemi = buildTmuxLaunchArgs({
    cmd: '/usr/bin/claude',
    args: ['echo', ';', 'kill-server'],
    mode: 'split',
  });
  assert.deepEqual(tmuxSemi, ['split-window', '-h', '--', '/usr/bin/claude', 'echo', '\\;', 'kill-server']);

  // tmux session mode omits `-s` by default so repeated launches never fail with duplicate session name
  const tmuxSess = buildTmuxLaunchArgs({
    cmd: '/usr/bin/codex',
    args: [],
    mode: 'session',
    title: 'codex',
    insideTmux: true,
  });
  assert.ok(!tmuxSess.includes('-s'), `tmux new-session must not force fixed -s from title: ${tmuxSess.join(' ')}`);
  assert.deepEqual(tmuxSess, ['new-session', '-d', '--', '/usr/bin/env', '--', '/usr/bin/codex']);

  // Windows Terminal escapes `;` -> `\;` in cwd, cmd, and args, and rejects unrepresentable `\;`
  assert.equal(escapeWindowsTerminalArg('C:\\a;b\\repo'), 'C:\\a\\;b\\repo');
  assert.throws(() => escapeWindowsTerminalArg('bad\\;arg'));
  const wtArgs = buildWindowsTerminalLaunchArgs({
    cmd: 'C:\\tools;v1\\claude.exe',
    args: ['hello;world'],
    cwd: 'C:\\proj;1',
    mode: 'split',
  });
  assert.deepEqual(wtArgs, [
    '-w',
    '0',
    'split-pane',
    '-d',
    'C:\\proj\\;1',
    '--',
    'C:\\tools\\;v1\\claude.exe',
    'hello\\;world',
  ]);
});

// ---------------------------------------------------------------------------
// 3. Real Rex & Herdr 0.9.5 launch / split-handoff argv + TUI handoff ownership
// ---------------------------------------------------------------------------

test('#294 split handoff & layout creation: matches real rex, tmux, and herdr 0.9.5 schemas and falls back when inactive', async () => {
  // Real Rex creation commands: split, window (`rex run`), session (`rex new`)
  assert.deepEqual(buildRexLaunchArgs({ cmd: '/usr/bin/claude', args: ['hi'], cwd: '/repo', mode: 'split' }), [
    'run', '--split=right', '--shell=none', '--json', '--cwd', '/repo', '--', '/usr/bin/claude', 'hi',
  ]);
  assert.deepEqual(buildRexLaunchArgs({ cmd: '/usr/bin/claude', args: [], cwd: '/repo', mode: 'window' }), [
    'run', '--shell=none', '--json', '--cwd', '/repo', '--', '/usr/bin/claude',
  ]);
  assert.deepEqual(buildRexLaunchArgs({ cmd: '/usr/bin/claude', args: [], cwd: '/repo', mode: 'session' }), [
    'new', '--shell=none', '--json', '--cwd', '/repo', '--', '/usr/bin/claude',
  ]);

  // rex split handoff
  const rexSplit = await openSplitHandoff('/usr/local/bin/claude', ['Help diagnose doctor output'], {
    env: { REX_SESSION: 'dev' },
    binaries: { tmux: null, herdr: null, rex: '/usr/local/bin/rex', wt: null },
    runner: async (_cmd, args, runOpts) => {
      assert.equal(runOpts.shell, false);
      if (args[0] === '--autostart=false' && args[1] === 'ls') {
        return { ok: true, code: 0, stdout: '[{"id":"sess-1","label":"dev"}]', stderr: '' };
      }
      return { ok: true, code: 0, stdout: '{"block_id":"blk-2"}', stderr: '' };
    },
  });
  assert.equal(rexSplit.ok, true);
  assert.equal(rexSplit.backend, 'rex');
  assert.equal(rexSplit.paneId, 'blk-2');
  assert.deepEqual(rexSplit.argv, [
    '/usr/local/bin/rex',
    'run',
    '--split=right',
    '--shell=none',
    '--json',
    ...REX_ENV_ARGS,
    '--',
    '/usr/local/bin/claude',
    'Help diagnose doctor output',
  ]);

  // tmux split handoff
  const tmuxSplit = await openSplitHandoff('/usr/local/bin/codex', ['Inspect issue'], {
    env: { TMUX: '/tmp/tmux-1000/default,99,0' },
    binaries: { tmux: '/usr/bin/tmux', herdr: null, rex: null, wt: null },
    platform: 'linux',
    cwd: '/tmp/project',
    runner: async (_cmd, _args, runOpts) => {
      assert.equal(runOpts.shell, false);
      return { ok: true, code: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(tmuxSplit.ok, true);
  assert.equal(tmuxSplit.backend, 'tmux');
  assert.deepEqual(tmuxSplit.argv, [
    '/usr/bin/tmux',
    'split-window',
    '-h',
    '-e',
    'PATH=/usr/local/bin:/usr/bin:/bin',
    '-c',
    '/tmp/project',
    '--',
    '/usr/local/bin/codex',
    'Inspect issue',
  ]);

  // Real Herdr 0.9.5 split handoff: extracts `result.pane.pane_id` (NOT outer request `id`)
  const herdrSplit = await openSplitHandoff('/usr/local/bin/gemini', ['Check MCP'], {
    env: { HERDR_ENV: '1', HERDR_PANE_ID: 'w1:p1' },
    safePath: '/usr/local/bin:/usr/bin:/bin',
    binaries: { tmux: null, herdr: '/usr/local/bin/herdr', rex: null, wt: null },
    runner: async (_cmd, args, runOpts) => {
      assert.equal(runOpts.shell, false);
      if (args[0] === 'pane' && args[1] === 'current') {
        return { ok: true, code: 0, stdout: JSON.stringify({ id: 'req-1', ok: true, result: { pane: { pane_id: 'w1:p1' } } }), stderr: '' };
      }
      if (args[0] === 'pane' && args[1] === 'split') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ id: 'req-outer-do-not-use', ok: true, result: { pane: { pane_id: 'w1:p2' } } }),
          stderr: '',
        };
      }
      if (args[0] === 'pane' && args[1] === 'run') {
        assert.equal(args[2], 'w1:p2', 'Must target result.pane.pane_id, never outer request id');
        return { ok: true, code: 0, stdout: '{"id":"req-3","ok":true}', stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(herdrSplit.ok, true);
  assert.equal(herdrSplit.backend, 'herdr');
  assert.equal(herdrSplit.paneId, 'w1:p2');
  assert.deepEqual(herdrSplit.steps[0], ['/usr/local/bin/herdr', 'pane', 'split', '--direction', 'right']);
  // `pane run` takes ONE command string for the pane shell: fully quoted, with the filtered PATH
  assert.deepEqual(herdrSplit.steps[1], [
    '/usr/local/bin/herdr',
    'pane',
    'run',
    'w1:p2',
    '--',
    "PATH='/usr/local/bin:/usr/bin:/bin' '/usr/local/bin/gemini' 'Check MCP'",
  ]);

  // Herdr split fails cleanly without calling untargeted `pane run` when pane_id is missing
  let untargetedPaneRunCalled = false;
  const herdrNoPaneId = await launchInMux('/usr/local/bin/gemini', [], {
    backend: 'herdr',
    mode: 'split',
    binaries: { herdr: '/usr/local/bin/herdr' },
    runner: async (_cmd, args) => {
      if (args[0] === 'pane' && args[1] === 'split') {
        return { ok: true, code: 0, stdout: JSON.stringify({ id: 'req-only', ok: true, result: {} }), stderr: '' };
      }
      if (args[0] === 'pane' && args[1] === 'run') untargetedPaneRunCalled = true;
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(herdrNoPaneId.ok, false);
  assert.equal(untargetedPaneRunCalled, false, 'Must NOT call untargeted herdr pane run when pane_id is absent');

  // Real Herdr 0.9.5 window (`tab create` -> `result.root_pane.pane_id`) and session (`workspace create` -> `result.root_pane.pane_id`)
  assert.deepEqual(buildHerdrLaunchPlanArgs({ cmd: '/usr/bin/claude', args: [], cwd: '/repo', mode: 'window' }).primaryArgs, [
    'tab', 'create', '--cwd', '/repo',
  ]);
  assert.deepEqual(buildHerdrLaunchPlanArgs({ cmd: '/usr/bin/claude', args: [], cwd: '/repo', mode: 'session' }).primaryArgs, [
    'workspace', 'create', '--cwd', '/repo',
  ]);
  const herdrTab = await launchInMux('/usr/bin/claude', [], {
    backend: 'herdr',
    mode: 'window',
    cwd: '/repo',
    binaries: { herdr: '/usr/local/bin/herdr' },
    runner: async (_cmd, args) => {
      if (args[0] === 'tab' && args[1] === 'create') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ id: 'req-10', ok: true, result: { tab: { tab_id: 'w1:t2' }, root_pane: { pane_id: 'w1:p5' } } }),
          stderr: '',
        };
      }
      if (args[0] === 'pane' && args[1] === 'run') {
        assert.equal(args[2], 'w1:p5');
        return { ok: true, code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(herdrTab.ok, true);
  assert.equal(herdrTab.paneId, 'w1:p5');

  const herdrWs = await launchInMux('/usr/bin/claude', [], {
    backend: 'herdr',
    mode: 'session',
    cwd: '/repo',
    binaries: { herdr: '/usr/local/bin/herdr' },
    runner: async (_cmd, args) => {
      if (args[0] === 'workspace' && args[1] === 'create') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({ id: 'req-11', ok: true, result: { workspace: { workspace_id: 'w2' }, root_pane: { pane_id: 'w2:p1' } } }),
          stderr: '',
        };
      }
      if (args[0] === 'pane' && args[1] === 'run') {
        assert.equal(args[2], 'w2:p1');
        return { ok: true, code: 0, stdout: '{"ok":true}', stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(herdrWs.ok, true);
  assert.equal(herdrWs.paneId, 'w2:p1');

  // Fallback when no split-capable mux active (only wt)
  const fallbackNone = await openSplitHandoff('/usr/local/bin/claude', ['Help'], {
    env: { WT_SESSION: 'abc' },
    binaries: { tmux: null, herdr: null, rex: null, wt: 'C:\\Windows\\System32\\wt.exe' },
  });
  assert.equal(fallbackNone.ok, false);
  assert.equal(fallbackNone.supported, false);
  assert.equal(fallbackNone.fallback, true);
});

test('#294 TUI Ask Agent: right split inside tmux, fullscreen fallback, and aborts cleanly if TUI exits during async mux probe', async () => {
  const harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      latestVersion: '2.1.0',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: process.execPath,
      commands: ['claude'],
      duplicates: [],
    },
  ];

  // Subtest A: active tmux -> opens right split without calling startInteractiveHandoff or leaving alt screen
  {
    const tty = makeFakeTty(100, 30);
    const signalTarget = new EventEmitter();
    let splitCall = null;
    let fullscreenCalled = false;

    const ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget,
      exitFn: () => {},
      escapeCodeTimeout: 5,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1', TMUX: '/tmp/tmux-1000/default,1,0' },
      services: makeBaseTuiServices(harnesses, {
        copyToClipboardAsync: async () => true,
        detectActiveMux: async () => ({
          active: true,
          backend: 'tmux',
          binary: '/usr/bin/tmux',
          session: '0',
          paneId: '%1',
          inSessionEnv: true,
          supportsSplitHandoff: true,
          supportsLivePanes: true,
          detected: [],
        }),
        openSplitHandoff: async (cmd, args) => {
          splitCall = { cmd, args };
          return { ok: true, backend: 'tmux', supported: true, fallback: false, argv: ['/usr/bin/tmux', 'split-window', '-h', '--', cmd, ...args] };
        },
        startInteractiveHandoff: () => {
          fullscreenCalled = true;
          return { promise: Promise.resolve({ error: null, status: 0, signal: null }), terminate: () => {}, isActive: () => false };
        },
      }),
    });

    try {
      await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
      tty.clearOut();
      ctl.state.textModal = { title: 'Doctor Output', lines: ['[WARN] PATH issue'], scrollOffset: 0 };
      tty.stdin.write('a');
      await waitUntil(() => Boolean(ctl.state.actionMenu), 10000, 15, 'troubleshoot picker');
      tty.clearOut();
      tty.stdin.write('\r');
      await waitUntil(() => splitCall !== null, 10000, 15, 'split handoff invocation');

      assert.equal(fullscreenCalled, false, 'Must NOT trigger full-screen handoff when split succeeds');
      assert.ok(!tty.getOut().includes('\x1b[?1049l'), 'Must keep alt screen active so Doctor findings stay visible');
      assert.equal(splitCall.cmd, process.execPath);
      assert.ok(splitCall.args.length >= 1, 'Split handoff should receive short prompt arg');
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }

  // Subtest B: TUI exits while async detectActiveMux is in flight -> NEVER falls through to full-screen handoff
  {
    const tty = makeFakeTty(100, 30);
    const signalTarget = new EventEmitter();
    let fullscreenCalled = false;
    let probeStarted = false;
    let probeAborted = false;
    let resolveProbe = null;

    const ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget,
      exitFn: () => {},
      escapeCodeTimeout: 5,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: makeBaseTuiServices(harnesses, {
        copyToClipboardAsync: async () => true,
        detectActiveMux: (opts) => {
          probeStarted = true;
          opts?.signal?.addEventListener?.('abort', () => {
            probeAborted = true;
          });
          return new Promise((resolve) => {
            resolveProbe = resolve;
          });
        },
        startInteractiveHandoff: () => {
          fullscreenCalled = true;
          return { promise: Promise.resolve({ error: null, status: 0, signal: null }), terminate: () => {}, isActive: () => false };
        },
      }),
    });

    try {
      await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
      ctl.state.textModal = { title: 'Doctor Output', lines: ['[WARN] PATH issue'], scrollOffset: 0 };
      tty.stdin.write('a');
      await waitUntil(() => Boolean(ctl.state.actionMenu), 10000, 15, 'troubleshoot picker');
      tty.stdin.write('\r');
      await waitUntil(() => probeStarted, 10000, 15, 'async mux probe start');

      // Exit TUI while mux probe is still pending
      ctl.exit(0);
      await ctl.waitForExit();
      resolveProbe?.({ active: false, backend: null, supportsSplitHandoff: false, detected: [] });
      await new Promise((r) => setTimeout(r, 40));

      assert.equal(probeAborted, true, 'Exit must abort in-flight mux probe');
      assert.equal(fullscreenCalled, false, 'Must NEVER launch full-screen handoff after TUI exit');
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }
});

// ---------------------------------------------------------------------------
// 4. `hm launch` CLI, Windows npm shim unwrapping, read-only fallback, direct --json guard, async cancel
// ---------------------------------------------------------------------------

test('#294 CLI launch: supports --cwd, --split/--window/--session, --dry-run --json, Windows npm shims, read-only fallback, and guards', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-launch-294-'));
  const workDir = path.join(tmpDir, 'workspace');
  const fakeBinDir = path.join(tmpDir, 'ext-bin');
  fs.mkdirSync(workDir, { recursive: true });
  fs.mkdirSync(fakeBinDir, { recursive: true });
  const dummyFile = path.join(tmpDir, 'not-a-dir.txt');
  fs.writeFileSync(dummyFile, 'hi', 'utf8');

  try {
    // Verify --session flag parsing: boolean on `hm launch`, value-taking on `hm remote`
    const parsedLaunch = parseCliArgs(['launch', 'claude', '--session', '--dry-run', '--json']);
    assert.equal(parsedLaunch.cliArgError, null);
    assert.equal(parsedLaunch.flags.has('--session'), true);
    assert.deepEqual(parsedLaunch.positional, ['claude']);

    const parsedRemote = parseCliArgs(['remote', '--session', '/tmp/sess.json', 'info']);
    assert.equal(parsedRemote.cliArgError, null);
    assert.equal(parsedRemote.cliSessionFile, '/tmp/sess.json');

    // Dry-run JSON in tmux (--split) uses multi-arg direct exec (`-- env -- <bin>`)
    const outChunks = [];
    const ctxSplit = createCliContext(
      parseCliArgs(['launch', 'claude', '--cwd', workDir, '--split', '--dry-run', '--json'])
    );
    const splitPayload = await cmdLaunch(ctxSplit, {
      env: { TMUX: '/tmp/tmux-1000/default,100,0' },
      platform: 'linux',
      binaries: { claude: '/usr/local/bin/claude', tmux: '/usr/bin/tmux', rex: null, herdr: null, wt: null },
      skipHostScan: true,
      writeStdout: (s) => outChunks.push(s),
    });
    const parsedOut = JSON.parse(outChunks.join('\n'));
    assert.equal(splitPayload.ok, true);
    assert.equal(parsedOut.dryRun, true);
    assert.equal(parsedOut.agent.id, 'claude');
    assert.equal(parsedOut.backend, 'tmux');
    assert.equal(parsedOut.mode, 'split');
    assert.deepEqual(parsedOut.argv, [
      '/usr/bin/tmux',
      'split-window',
      '-h',
      '-e',
      'PATH=/usr/local/bin:/usr/bin:/bin',
      '-c',
      path.resolve(workDir),
      '--',
      '/usr/bin/env',
      '--',
      '/usr/local/bin/claude',
    ]);

    // Dry-run JSON in rex (--window uses `rex run --shell=none`, --session uses `rex new --shell=none`)
    const rexWinChunks = [];
    await cmdLaunch(
      createCliContext(parseCliArgs(['launch', 'codex', '--cwd', workDir, '--window', '--dry-run', '--json'])),
      {
        env: { REX_SESSION: 'work' },
        binaries: { codex: '/usr/local/bin/codex', rex: '/usr/local/bin/rex', tmux: null, herdr: null, wt: null },
        runner: async (_cmd, args) => {
          if (args[0] === '--autostart=false' && args[1] === 'ls') {
            return { ok: true, code: 0, stdout: '[{"id":"s1","label":"work"}]', stderr: '' };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
        skipHostScan: true,
        writeStdout: (s) => rexWinChunks.push(s),
      }
    );
    const rexWinOut = JSON.parse(rexWinChunks.join('\n'));
    assert.deepEqual(rexWinOut.argv, [
      '/usr/local/bin/rex',
      'run',
      '--shell=none',
      '--json',
      ...REX_ENV_ARGS,
      '--cwd',
      path.resolve(workDir),
      '--',
      '/usr/local/bin/codex',
    ]);

    const rexSessChunks = [];
    await cmdLaunch(
      createCliContext(parseCliArgs(['launch', 'codex', '--cwd', workDir, '--session', '--dry-run', '--json'])),
      {
        env: { REX_SESSION: 'work' },
        binaries: { codex: '/usr/local/bin/codex', rex: '/usr/local/bin/rex', tmux: null, herdr: null, wt: null },
        runner: async (_cmd, args) => {
          if (args[0] === '--autostart=false' && args[1] === 'ls') {
            return { ok: true, code: 0, stdout: '[{"id":"s1","label":"work"}]', stderr: '' };
          }
          return { ok: true, code: 0, stdout: '', stderr: '' };
        },
        skipHostScan: true,
        writeStdout: (s) => rexSessChunks.push(s),
      }
    );
    const rexSessOut = JSON.parse(rexSessChunks.join('\n'));
    assert.deepEqual(rexSessOut.argv, [
      '/usr/local/bin/rex',
      'new',
      '--shell=none',
      '--json',
      ...REX_ENV_ARGS,
      '--cwd',
      path.resolve(workDir),
      '--',
      '/usr/local/bin/codex',
    ]);

    // Windows npm `.cmd` shim unwrapping to `[node, script]` + rejection of unsupported `.cmd` batch files
    const npmBinDir = path.join(tmpDir, 'npm-global');
    const pkgBinDir = path.join(npmBinDir, 'node_modules', '@openai', 'codex', 'bin');
    fs.mkdirSync(pkgBinDir, { recursive: true });
    const realJsScript = path.join(pkgBinDir, 'codex.js');
    fs.writeFileSync(realJsScript, 'console.log("codex");\n', 'utf8');
    const validNpmCmd = path.join(npmBinDir, 'codex.cmd');
    fs.writeFileSync(
      validNpmCmd,
      '@ECHO off\r\nnode "%~dp0\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n',
      'utf8'
    );
    const badBatchCmd = path.join(npmBinDir, 'claude.cmd');
    fs.writeFileSync(badBatchCmd, '@echo off\r\necho custom batch not npm\r\n', 'utf8');

    // A win32 PATH scan only accepts drive-letter directories, so a POSIX host cannot reach the
    // temp dir through PATH. There the shim path is injected; Windows hosts still scan PATH.
    const hostIsWin = process.platform === 'win32';
    const npmPreflight = await preflightHarnessBinary(
      { id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] },
      {
        platform: 'win32',
        env: { PATH: npmBinDir, Path: npmBinDir },
        ...(hostIsWin ? {} : { binaries: { codex: validNpmCmd } }),
        processCwd: workDir,
        nodeExecPath: 'C:\\Program Files\\nodejs\\node.exe',
        skipHostScan: true,
      }
    );
    assert.equal(npmPreflight.ok, true);
    assert.equal(npmPreflight.resolution, 'node-shim');
    assert.equal(npmPreflight.launchCmd, 'C:\\Program Files\\nodejs\\node.exe');
    assert.equal(npmPreflight.launchPrefixArgs.length, 1);
    assert.equal(path.basename(npmPreflight.launchPrefixArgs[0]), 'codex.js');

    const badBatchPreflight = await preflightHarnessBinary(
      { id: 'claude', name: 'Claude Code', commands: ['claude'] },
      {
        platform: 'win32',
        env: { PATH: npmBinDir, Path: npmBinDir },
        ...(hostIsWin ? {} : { binaries: { claude: badBatchCmd } }),
        processCwd: workDir,
        skipHostScan: true,
      }
    );
    assert.equal(badBatchPreflight.ok, false);
    assert.match(badBatchPreflight.reason || '', /not a recognized npm Node shim/i);

    // Fallback host scan in preflight passes read-only config + skipCacheWrite: true
    let receivedScanOpts = null;
    await preflightHarnessBinary(
      { id: 'claude', name: 'Claude Code', commands: ['claude'] },
      {
        env: {},
        binaries: { claude: null },
        scanHostHarnesses: async (opts) => {
          receivedScanOpts = opts;
          return { harnesses: [] };
        },
      }
    );
    assert.ok(receivedScanOpts && receivedScanOpts.config && typeof receivedScanOpts.config === 'object');
    assert.equal(receivedScanOpts.skipCacheWrite, true);
    assert.equal(receivedScanOpts.useCachedInstalledOnly, true);

    // Non-dry-run direct `--json` launch (no mux) is rejected cleanly with exitCode 2
    await assert.rejects(
      () =>
        cmdLaunch(createCliContext(parseCliArgs(['launch', 'gemini', '--cwd', workDir, '--json'])), {
          env: {},
          binaries: { gemini: '/usr/local/bin/gemini', tmux: null, rex: null, herdr: null, wt: null },
          skipHostScan: true,
        }),
      (err) => err?.code === 'INVALID_OPTION' && err?.exitCode === 2
    );

    // Direct async launch honors AbortSignal cancellation
    const abortCtrl = new AbortController();
    const fakeChild = new EventEmitter();
    fakeChild.pid = 424242;
    let killedOnAbort = false;
    fakeChild.kill = () => {
      killedOnAbort = true;
    };
    const cancelPromise = cmdLaunch(
      createCliContext(parseCliArgs(['launch', 'gemini', '--cwd', workDir]), { signal: abortCtrl.signal }),
      {
        env: {},
        binaries: { gemini: '/usr/local/bin/gemini', tmux: null, rex: null, herdr: null, wt: null },
        skipHostScan: true,
        spawn: () => fakeChild,
      }
    );
    await new Promise((r) => setTimeout(r, 20));
    abortCtrl.abort();
    await assert.rejects(() => cancelPromise, (err) => err?.name === 'AbortError' || /abort/i.test(String(err?.message)));
    assert.equal(killedOnAbort, true, 'Aborting direct launch must terminate the spawned child');

    // Pre-flight missing binary rejection
    await assert.rejects(
      () =>
        cmdLaunch(createCliContext(parseCliArgs(['launch', 'claude', '--cwd', workDir, '--split', '--dry-run', '--json'])), {
          env: {},
          binaries: { claude: null, tmux: null, rex: null, herdr: null, wt: null },
          skipHostScan: true,
        }),
      (err) => err?.code === 'HARNESS_NOT_INSTALLED' && err?.exitCode === 1
    );

    // Invalid --cwd (file instead of directory) & conflicting mode flags & unknown catalog harness
    await assert.rejects(
      () => cmdLaunch(createCliContext(parseCliArgs(['launch', 'claude', '--cwd', dummyFile, '--dry-run'])), {
        env: {}, binaries: { claude: '/usr/local/bin/claude' }, skipHostScan: true,
      }),
      (err) => err?.code === 'INVALID_OPTION' && err?.exitCode === 2
    );
    await assert.rejects(
      () => cmdLaunch(createCliContext(parseCliArgs(['launch', 'claude', '--split', '--window', '--dry-run'])), { skipHostScan: true }),
      (err) => err?.code === 'CONFLICTING_OPTIONS' && err?.exitCode === 2
    );
    await assert.rejects(
      () => cmdLaunch(createCliContext(parseCliArgs(['launch', 'not-a-real-harness', '--dry-run'])), { skipHostScan: true }),
      (err) => err?.code === 'NOT_FOUND' && err?.exitCode === 1
    );

    // Real CLI subprocess smoke test (`node bin/hm.js launch claude --cwd <dir> --split --dry-run --json`)
    const fakeClaudePath = path.join(fakeBinDir, process.platform === 'win32' ? 'claude.exe' : 'claude');
    const fakeTmuxPath = path.join(fakeBinDir, process.platform === 'win32' ? 'tmux.exe' : 'tmux');
    fs.writeFileSync(fakeClaudePath, 'stub', { mode: 0o755 });
    fs.writeFileSync(fakeTmuxPath, 'stub', { mode: 0o755 });

    const proc = spawnSync(
      process.execPath,
      [HM_BIN, 'launch', 'claude', '--cwd', workDir, '--split', '--dry-run', '--json'],
      {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        shell: false,
        env: {
          ...process.env,
          PATH: fakeBinDir,
          Path: fakeBinDir,
          TMUX: '/tmp/tmux-1000/default,777,0',
          REX_SESSION: '',
          HERDR_PANE: '',
          HERDR_PANE_ID: '',
          HERDR_ENV: '',
          WT_SESSION: '',
        },
      }
    );
    assert.equal(proc.status, 0, `Expected exit 0, got ${proc.status}: ${proc.stderr}`);
    const cliJson = JSON.parse(proc.stdout);
    assert.equal(cliJson.ok, true);
    assert.equal(cliJson.dryRun, true);
    assert.equal(cliJson.backend, 'tmux');
    assert.equal(cliJson.agent.id, 'claude');
    assert.equal(cliJson.cwd, path.resolve(workDir));
    assert.equal(cliJson.argv[1], 'split-window');
    assert.equal(cliJson.argv[2], '-h');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#294 TUI key l: launches selected CLI harness into active mux split', async () => {
  const harnesses = [
    {
      id: 'claude',
      name: 'Claude Code',
      vendor: 'Anthropic',
      category: 'CLI Agent',
      installed: true,
      inPath: true,
      installedVersion: '2.1.0',
      latestVersion: '2.1.0',
      updateStatus: 'up-to-date',
      source: 'native',
      activePath: process.execPath,
      commands: ['claude'],
      duplicates: [],
    },
  ];
  const tty = makeFakeTty(100, 30);
  const signalTarget = new EventEmitter();
  let launched = null;

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget,
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1', TMUX: '/tmp/tmux-1000/default,1,0' },
    services: makeBaseTuiServices(harnesses, {
      detectActiveMux: async () => ({
        active: true,
        backend: 'tmux',
        binary: '/usr/bin/tmux',
        inSessionEnv: true,
        session: '0',
        paneId: '%1',
        supportsSplitHandoff: true,
        supportsLivePanes: true,
        detected: [],
      }),
      launchInMux: async (cmd, args, opts) => {
        launched = { cmd, args, mode: opts.mode };
        return { ok: true, backend: 'tmux', mode: opts.mode, argv: ['/usr/bin/tmux', 'split-window', '-h', '--', 'env', '--', cmd] };
      },
    }),
  });

  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.stdin.write('l');
    await waitUntil(() => launched !== null, 10000, 15, 'TUI l key mux launch');
    assert.equal(launched.cmd, process.execPath);
    assert.equal(launched.mode, 'split');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

// ---------------------------------------------------------------------------
// 5. Live pane PID join (retaining executable name), cross-session tmux focus,
//    real rex `block ls`/`capture --block` tail capture, real herdr `result.snapshot`,
//    strictly redacted peek, `hm ps`, and TUI `M` modal z-order visibility
// ---------------------------------------------------------------------------

test('#294 live panes: real rex/herdr/tmux listing, PID join row indexing, cross-session focus, bounded redacted peek, and TUI peek z-order', async () => {
  const procInfo = await scanRunningProcesses({
    platform: 'linux',
    harnesses: [
      { id: 'claude', name: 'Claude Code', commands: ['claude'] },
      { id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] },
      { id: 'gemini', name: 'Gemini CLI', commands: ['gemini'] },
    ],
    desktopApps: [],
    rawProcesses: [
      { name: 'claude', lower: 'claude', pid: 4210, ramBytes: 180 * 1024 * 1024 },
      { name: 'codex', lower: 'codex', pid: 5511, ramBytes: 95 * 1024 * 1024 },
      { name: 'gemini', lower: 'gemini', pid: 6622, ramBytes: 60 * 1024 * 1024 },
      { name: 'vim', lower: 'vim', pid: 9001, ramBytes: 20 * 1024 * 1024 },
    ],
  });

  assert.deepEqual(procInfo.byHarness.get('claude'), { running: true, pidCount: 1, ramBytes: 180 * 1024 * 1024 });
  assert.deepEqual(procInfo.pidsByHarness.get('codex'), [5511]);

  // Representative real fixtures across tmux, rex 1.0.2 (`ls --json` -> `block ls -s <session> --json` -> `api call block.method process`), and herdr 0.9.5 (`result.snapshot`)
  const tmuxListOut = [
    '%1\tmain\t0\t0\t4210\t1\tclaude\t/home/dev/repo\tClaude Code',
    '%2\tmain\t0\t1\t9001\t0\tvim\t/home/dev/repo\tEditor',
  ].join('\n');
  const rexSessionId = 'session:019c0000-0000-7000-8000-000000000001';
  const rexBlockId = 'block:019c0000-0000-7000-8000-000000000011';
  const rexSessionsFixture = {
    sessions: [{ session_id: rexSessionId, label: 'bg' }],
  };
  const rexBlocksFixture = {
    blocks: [
      {
        block_id: rexBlockId,
        label: 'codex-block',
        creator_name: 'com.superlogical.terminal',
        flavor: 'com.superlogical.terminal.shell',
        host_id: '019c0000-0000-7000-8000-000000000099',
        placement: 'placed',
        window_id: 'window:019c0000-0000-7000-8000-000000000021',
        layer_id: 'layer:019c0000-0000-7000-8000-000000000031',
      },
    ],
  };
  const rexProcessFixture = {
    child: { pid: 5500, name: 'bash', argv0: 'bash', cwd: '/home/dev/repo' },
    foreground: { pid: 5511, name: 'codex', argv0: 'codex', cwd: '/home/dev/repo' },
  };
  const herdrSnapshotFixture = {
    id: 'req-snap-1',
    ok: true,
    result: {
      snapshot: {
        panes: [
          {
            pane_id: 'w1:p7',
            workspace_id: 'w1',
            tab_id: 'w1:t1',
            title: 'gemini-pane',
            foreground_command: 'gemini',
            foreground_pid: 6622,
            focused: true,
          },
        ],
      },
    },
  };

  const listCalls = [];
  const muxList = await listLiveMuxPanes({
    env: { TMUX: '/tmp/tmux-1000/default,100,0', REX_SESSION: 'bg', HERDR_ENV: '1' },
    binaries: { tmux: '/usr/bin/tmux', rex: '/usr/local/bin/rex', herdr: '/usr/local/bin/herdr', wt: null },
    runner: async (cmd, args, runOpts) => {
      assert.equal(runOpts.shell, false);
      listCalls.push([cmd, ...args]);
      if (cmd.includes('tmux') && args[0] === 'list-panes') {
        return { ok: true, code: 0, stdout: tmuxListOut, stderr: '' };
      }
      if (cmd.includes('rex') && args[0] === '--autostart=false' && args[1] === 'ls' && args[2] === '--json') {
        return { ok: true, code: 0, stdout: JSON.stringify(rexSessionsFixture), stderr: '' };
      }
      if (
        cmd.includes('rex') &&
        args[0] === '--autostart=false' &&
        args[1] === 'block' &&
        args[2] === 'ls' &&
        args[3] === '-s' &&
        args[4] === rexSessionId &&
        args[5] === '--json'
      ) {
        return { ok: true, code: 0, stdout: JSON.stringify(rexBlocksFixture), stderr: '' };
      }
      if (
        cmd.includes('rex') &&
        args[0] === '--autostart=false' &&
        args[1] === 'api' &&
        args[2] === 'call' &&
        args[3] === '-s' &&
        args[4] === rexSessionId &&
        args[5] === 'block.method' &&
        args[6] === JSON.stringify({ block_id: rexBlockId, method: 'process' })
      ) {
        return { ok: true, code: 0, stdout: JSON.stringify(rexProcessFixture), stderr: '' };
      }
      if (cmd.includes('herdr') && args[0] === 'pane' && args[1] === 'current') {
        return { ok: true, code: 0, stdout: JSON.stringify({ id: 'req-0', ok: true, result: { pane: { pane_id: 'w1:p7' } } }), stderr: '' };
      }
      if (cmd.includes('herdr') && args[0] === 'api' && args[1] === 'snapshot') {
        return { ok: true, code: 0, stdout: JSON.stringify(herdrSnapshotFixture), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });

  assert.equal(muxList.ok, true);
  assert.ok(
    listCalls.some(
      (c) =>
        c[0] === '/usr/local/bin/rex' &&
        c[1] === '--autostart=false' &&
        c[2] === 'block' &&
        c[3] === 'ls' &&
        c[4] === '-s' &&
        c[5] === rexSessionId &&
        c[6] === '--json'
    ),
    'Rex 1.0.2 live discovery must query `rex --autostart=false block ls -s <session_id> --json`'
  );
  assert.ok(
    !listCalls.some((c) => c[0] === '/usr/local/bin/rex' && c.includes('--all')),
    'Rex 1.0.2 live discovery must never pass rejected `--all` with `block ls --json`'
  );
  assert.ok(
    listCalls.some(
      (c) =>
        c[0] === '/usr/local/bin/rex' &&
        c[1] === '--autostart=false' &&
        c[2] === 'api' &&
        c[3] === 'call' &&
        c[4] === '-s' &&
        c[5] === rexSessionId &&
        c[6] === 'block.method' &&
        c[7] === JSON.stringify({ block_id: rexBlockId, method: 'process' })
    ),
    'Rex 1.0.2 live discovery must query terminal process via `block.method` `process`'
  );
  assert.equal(muxList.panes.length, 4);

  // Verify Herdr fallback continues to `pane list` when `api snapshot` returns unrecognized JSON
  const herdrFallbackCalls = [];
  const herdrFallback = await listLiveMuxPanes({
    mux: { active: true, backend: 'herdr', binary: '/usr/local/bin/herdr', detected: [{ backend: 'herdr', active: true, binary: '/usr/local/bin/herdr' }] },
    runner: async (_cmd, args) => {
      herdrFallbackCalls.push(args.join(' '));
      if (args[0] === 'api' && args[1] === 'snapshot') {
        return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { unknownField: 123 } }), stderr: '' };
      }
      if (args[0] === 'pane' && args[1] === 'list') {
        return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { panes: [{ pane_id: 'w1:p9', foreground_pid: 6622 }] } }), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: '' };
    },
  });
  assert.equal(herdrFallback.ok, true);
  assert.equal(herdrFallback.panes[0].paneId, 'w1:p9');
  assert.deepEqual(herdrFallbackCalls, ['api snapshot', 'pane list']);

  // PID join retains actual process executable name (`codex`) AND catalog display name (`OpenAI Codex CLI`)
  const joined = joinProcessesWithMuxPanes(procInfo, muxList.panes);
  assert.equal(joined.matchedPanes.length, 3, 'Unrelated vim pane must not match tracked harnesses');
  const codexPane = joined.matchedPanes.find((p) => p.harnessId === 'codex');
  assert.equal(codexPane.backend, 'rex');
  assert.equal(codexPane.paneId, rexBlockId);
  assert.equal(codexPane.session, 'bg');
  assert.equal(codexPane.sessionId, rexSessionId);
  assert.equal(codexPane.pid, 5511);
  assert.equal(codexPane.processName, 'codex', 'PID join must retain actual executable name for cmdPs row matching');
  assert.equal(codexPane.harnessName, 'OpenAI Codex CLI');
  assert.ok(joined.panesByProcessName.get('codex')?.length === 1, 'panesByProcessName must index codex under executable name');

  // Focus across tmux (including switch-client across sessions), rex, herdr
  const focusCalls = [];
  const focusRunner = async (cmd, args, runOpts) => {
    assert.equal(runOpts.shell, false);
    focusCalls.push([cmd, ...args]);
    return { ok: true, code: 0, stdout: '', stderr: '' };
  };
  const fTmux = await focusMuxPane('tmux', '%1', { binaries: { tmux: '/usr/bin/tmux' }, runner: focusRunner });
  const fRex = await focusMuxPane('rex', rexBlockId, { sessionId: rexSessionId, binaries: { rex: '/usr/local/bin/rex' }, runner: focusRunner });
  const fHerdr = await focusMuxPane('herdr', 'w1:p7', { binaries: { herdr: '/usr/local/bin/herdr' }, runner: focusRunner });
  assert.equal(fTmux.ok, true);
  assert.equal(fRex.ok, true);
  assert.equal(fHerdr.ok, true);
  assert.ok(focusCalls.some((c) => c[0] === '/usr/bin/tmux' && c[1] === 'switch-client' && c[3] === '%1'), 'tmux focus must switch-client across sessions');
  assert.ok(focusCalls.some((c) => c[0] === '/usr/bin/tmux' && c[1] === 'select-window' && c[3] === '%1'));
  assert.ok(focusCalls.some((c) => c[0] === '/usr/bin/tmux' && c[1] === 'select-pane' && c[3] === '%1'));
  assert.ok(
    focusCalls.some(
      (c) =>
        c[0] === '/usr/local/bin/rex' &&
        c[1] === '--autostart=false' &&
        c[2] === 'focus' &&
        c[3] === '-s' &&
        c[4] === rexSessionId &&
        c[5] === rexBlockId
    )
  );
  assert.ok(focusCalls.some((c) => c[0] === '/usr/local/bin/herdr' && c[1] === 'agent' && c[2] === 'focus' && c[3] === 'w1:p7'));

  // tmux focus propagates switch-client error rather than falsely reporting success
  const fTmuxFail = await focusMuxPane('tmux', '%1', {
    binaries: { tmux: '/usr/bin/tmux' },
    runner: async () => ({ ok: false, code: 1, stdout: '', stderr: 'no current client' }),
  });
  assert.equal(fTmuxFail.ok, false);

  // Strictly redacted Peek across tmux, rex (`capture --unwrap --block <id>` + rolling tail), and herdr (`pane read --lines N <id>`)
  const secretApiKey = ['sk', 'ant', 'api03', 'SyntheticTestTokenValue1234567890'].join('-');
  const secretGhToken = ['ghp', '1234567890abcdef1234567890abcdef'].join('_');
  const secretBearer = [
    'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9',
    'eyJzdWIiOiIxMjM0NTY3ODkwIn0',
    'SyntheticJwtSignaturePayload9876543210',
  ].join('.');
  const pemBegin = ['-----BEGIN', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
  const pemEnd = ['-----END', 'OPENSSH', 'PRIVATE', 'KEY-----'].join(' ');
  const fakeHome = '/home/alice-secret-user';
  const rawPaneOutput = [
    `Working in ${fakeHome}/src/private-app`,
    `ANTHROPIC_API_KEY=${secretApiKey}`,
    `Authorization: Bearer ${secretBearer}`,
    `{"github_token": "${secretGhToken}"}`,
    pemBegin,
    'b3BlbnNzaC1rZXktdjEAAAAACmFlczI1Ni1jdHI=',
    pemEnd,
    'Ready for prompt.',
  ].join('\n');

  const peekCalls = [];
  for (const backend of ['tmux', 'rex', 'herdr']) {
    const targetId = backend === 'tmux' ? '%1' : backend === 'rex' ? rexBlockId : 'w1:p7';
    const peekRes = await peekMuxPane(backend, targetId, {
      ...(backend === 'rex' ? { sessionId: rexSessionId } : {}),
      homeDir: fakeHome,
      lines: 20,
      binaries: { tmux: '/usr/bin/tmux', rex: '/usr/local/bin/rex', herdr: '/usr/local/bin/herdr' },
      runner: async (cmd, args, runOpts) => {
        assert.equal(runOpts.shell, false);
        peekCalls.push([cmd, ...args]);
        if (backend === 'herdr') {
          return { ok: true, code: 0, stdout: JSON.stringify({ id: 'req-read', ok: true, result: { text: rawPaneOutput } }), stderr: '' };
        }
        return { ok: true, code: 0, stdout: rawPaneOutput, stderr: '' };
      },
    });
    assert.equal(peekRes.ok, true);
    assert.equal(peekRes.redacted, true);
    assert.ok(!peekRes.text.includes(secretApiKey), `${backend} peek must scrub Anthropic API key`);
    assert.ok(!peekRes.text.includes(secretGhToken), `${backend} peek must scrub GitHub token`);
    assert.ok(!peekRes.text.includes(secretBearer), `${backend} peek must scrub Bearer JWT`);
    assert.ok(!peekRes.text.includes('b3BlbnNzaC1rZXktdjE'), `${backend} peek must scrub PEM private key body`);
    assert.ok(!peekRes.text.includes(fakeHome), `${backend} peek must redact home directory path`);
    assert.ok(peekRes.text.includes('[REDACTED]'), `${backend} peek must include [REDACTED] markers`);
    assert.ok(peekRes.text.includes('Ready for prompt.'), `${backend} peek should preserve safe non-secret lines`);
  }

  // Assert exact `rex --autostart=false capture -s <session> --unwrap --block <id>` invocation
  assert.ok(
    peekCalls.some(
      (c) =>
        c[0] === '/usr/local/bin/rex' &&
        c[1] === '--autostart=false' &&
        c[2] === 'capture' &&
        c[3] === '-s' &&
        c[4] === rexSessionId &&
        c[5] === '--unwrap' &&
        c[6] === '--block' &&
        c[7] === rexBlockId
    ),
    'Rex peek must pass `--autostart=false capture -s <session> --unwrap --block <id>`'
  );

  // Bounded rolling tail capture preserves LATEST output when Rex scrollback exceeds cap
  const oldPrefix = 'VERY_FIRST_STALE_LINE\n' + 'old-stale-line\n'.repeat(4000); // ~60 KiB
  const latestTail = [
    `LATEST_SECRET=${secretApiKey}`,
    'LATEST_LINE_2',
    'LATEST_LINE_3',
    'LATEST_LINE_4',
    'LATEST_PROMPT_LINE',
    '',
  ].join('\n');
  const rexTailPeek = await peekMuxPane('rex', 'blk-9', {
    maxTailBytes: 1024,
    lines: 5,
    binaries: { rex: '/usr/local/bin/rex' },
    runner: async () => ({ ok: true, code: 0, stdout: oldPrefix + latestTail, stderr: '' }),
  });
  assert.equal(rexTailPeek.ok, true);
  assert.ok(rexTailPeek.text.includes('LATEST_PROMPT_LINE'), 'Rolling tail capture must preserve latest output');
  assert.ok(!rexTailPeek.text.includes('VERY_FIRST_STALE_LINE'), 'Rolling tail capture must discard stale head');
  assert.ok(!rexTailPeek.text.includes('old-stale-line'), 'Rolling tail capture must discard older lines outside requested tail');
  assert.ok(!rexTailPeek.text.includes(secretApiKey), 'Rolling tail capture must scrub secrets in latest tail');

  // tmux peek enforces requested trailing line count even when capture-pane returns history + visible screen
  const longTmuxOut = Array.from({ length: 25 }, (_, i) => `line-${i + 1}`).join('\n') + '\n';
  const tmuxBounded = await peekMuxPane('tmux', '%1', {
    lines: 5,
    binaries: { tmux: '/usr/bin/tmux' },
    runner: async () => ({ ok: true, code: 0, stdout: longTmuxOut, stderr: '' }),
  });
  assert.deepEqual(tmuxBounded.text.split('\n'), ['line-21', 'line-22', 'line-23', 'line-24', 'line-25']);

  // `hm ps --json` attaches matched panes onto EVERY matching process row (including `codex`!)
  const origLog = console.log;
  const psLogs = [];
  console.log = (...a) => psLogs.push(a.join(' '));
  try {
    const psCtx = createCliContext(parseCliArgs(['ps', '--json']));
    await cmdPs(psCtx, {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => muxList,
    });
  } finally {
    console.log = origLog;
  }
  const psJson = JSON.parse(psLogs.join('\n'));
  assert.equal(psJson.mux.panes.length, 3);
  const claudeRow = psJson.activeProcesses.find((p) => p.name === 'claude');
  const codexRow = psJson.activeProcesses.find((p) => p.name === 'codex');
  const geminiRow = psJson.activeProcesses.find((p) => p.name === 'gemini');
  assert.equal(claudeRow.muxPanes[0].paneId, '%1');
  assert.equal(codexRow.muxPanes[0].paneId, rexBlockId, 'codex process row must include joined rex pane');
  assert.equal(geminiRow.muxPanes[0].paneId, 'w1:p7', 'gemini process row must include joined herdr pane');

  // Processes modal renders Live Agent Panes within W x H bounds
  const psModalLines = buildProcessesModal(
    { psScroll: 0, psSelectedPane: 0, processInfo: procInfo, muxPanes: joined.matchedPanes },
    80,
    22
  );
  assert.ok(psModalLines.length <= 22);
  for (const line of psModalLines) assert.ok(visibleLength(line) <= 80);
  const plainModal = stripAnsi(psModalLines.join('\n'));
  assert.ok(plainModal.includes('Live Agent Panes'));
  assert.ok(plainModal.includes('[tmux]') && plainModal.includes('[rex]') && plainModal.includes('[herdr]'));

  // TUI `M` modal interactive test: `p` suspends `psModal` so peek modal IS the rendered top modal,
  // and `Esc` restores `psModal`!
  const tty = makeFakeTty(100, 30);
  const signalTarget = new EventEmitter();
  let focusedCall = null;

  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget,
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: makeBaseTuiServices([], {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => muxList,
      focusMuxPane: async (backend, paneId) => {
        focusedCall = { backend, paneId };
        return { ok: true, backend, paneId };
      },
      peekMuxPane: async (backend, paneId) =>
        peekMuxPane(backend, paneId, {
          homeDir: fakeHome,
          binaries: { tmux: '/usr/bin/tmux', rex: '/usr/local/bin/rex', herdr: '/usr/local/bin/herdr' },
          runner: async () => ({ ok: true, code: 0, stdout: rawPaneOutput, stderr: '' }),
        }),
    }),
  });

  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.stdin.write('M');
    await waitUntil(() => ctl.state.psModal === true && ctl.state.muxPanes.length === 3, 10000, 15, 'processes modal mux panes');
    assert.equal(getTopActiveModal(ctl.state), 'processes');

    // Press 'f' to focus/jump
    tty.stdin.write('f');
    await waitUntil(() => focusedCall !== null, 10000, 15, 'focusMuxPane call');
    assert.equal(focusedCall.backend, joined.matchedPanes[0].backend);
    assert.equal(focusedCall.paneId, joined.matchedPanes[0].paneId);

    // Press 'p' to peek -> top active modal MUST immediately become 'text' (NOT occluded by 'processes')
    tty.clearOut();
    tty.stdin.write('p');
    await waitUntil(() => getTopActiveModal(ctl.state) === 'text', 10000, 15, 'peek modal on top');
    assert.equal(ctl.state.psModal, false, 'Processes modal must suspend while peek modal is active');
    const renderedPeek = stripAnsi(tty.getOut());
    assert.ok(renderedPeek.includes('Peek (redacted)'), 'Rendered frame must display Peek modal on top');
    assert.ok(!renderedPeek.includes(secretApiKey), 'Rendered peek modal must never leak API key');
    assert.ok(!renderedPeek.includes(secretGhToken), 'Rendered peek modal must never leak GitHub token');
    assert.ok(!renderedPeek.includes(fakeHome), 'Rendered peek modal must never leak home directory');

    // Pressing 'q' closes peek modal and restores Processes modal
    tty.stdin.write('q');
    await waitUntil(() => getTopActiveModal(ctl.state) === 'processes', 10000, 15, 'restore processes modal');
    assert.equal(ctl.state.textModal, null);
    assert.equal(ctl.state.psModal, true);
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

// ---------------------------------------------------------------------------
// 6. Codex review regressions (P1/P2/P3)
// ---------------------------------------------------------------------------

const IS_WIN_HOST = process.platform === 'win32';
const IS_ROOT = typeof process.getuid === 'function' && process.getuid() === 0;

test('#294 review: tmux escapes every trailing `;`, keeps `-c` literal, sets pane PATH, and uses absolute helpers', async () => {
  // P1-1: ANY argument that ends in `;` gets one `\` before the final `;`
  assert.equal(escapeTmuxArg('value;'), 'value\\;');
  assert.equal(escapeTmuxArg('value\\;'), 'value\\\\;');
  assert.equal(escapeTmuxArg('a;b;'), 'a;b\\;');
  assert.equal(escapeTmuxArg(';'), '\\;');
  assert.equal(escapeTmuxArg('value'), 'value');
  assert.deepEqual(
    buildTmuxLaunchArgs({ cmd: '/usr/bin/claude', args: ['echo hi;', 'kill-server'], mode: 'split' }),
    ['split-window', '-h', '--', '/usr/bin/claude', 'echo hi\\;', 'kill-server']
  );

  // P1-2: `-c <cwd>` is a tmux format; `#{...}` / `#(...)` must stay literal in all three modes
  assert.equal(escapeTmuxCwd('/tmp/a#{pane_pid}'), '/tmp/a##{pane_pid}');
  assert.equal(escapeTmuxCwd('/tmp/#(touch pwned)/x'), '/tmp/##(touch pwned)/x');
  assert.equal(escapeTmuxCwd('/tmp/dir;'), '/tmp/dir\\;');
  assert.throws(() => escapeTmuxCwd('/tmp/#[fg=red]'), /#\[/);
  for (const mode of /** @type {const} */ (['split', 'window', 'session'])) {
    const argv = buildTmuxLaunchArgs({ cmd: '/usr/bin/claude', args: ['x'], mode, cwd: '/tmp/#(id)#{session_name}' });
    const cIdx = argv.indexOf('-c');
    assert.ok(cIdx !== -1, `${mode} must pass -c`);
    assert.equal(argv[cIdx + 1], '/tmp/##(id)##{session_name}', `${mode} must double every # in -c`);
    assert.ok(!argv.some((tok) => /(^|[^#])#[({]/.test(tok)), `${mode} must not pass a live tmux format marker`);
  }

  // P1-5: checkout-filtered PATH goes to the pane itself (`-e PATH=...`) in all three modes
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mux-path-294-'));
  try {
    const checkout = path.join(tmpRoot, 'repo');
    const localBin = path.join(checkout, 'node_modules', '.bin');
    const otherCheckout = path.join(tmpRoot, 'other');
    const otherBin = path.join(otherCheckout, 'bin');
    fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
    fs.mkdirSync(localBin, { recursive: true });
    fs.mkdirSync(otherBin, { recursive: true });
    for (const mode of /** @type {const} */ (['split', 'window', 'session'])) {
      const res = await launchInMux('/usr/local/bin/claude', [], {
        backend: 'tmux',
        mode,
        dryRun: true,
        platform: 'linux',
        binaries: { tmux: '/usr/bin/tmux' },
        cwd: otherCheckout,
        processCwd: checkout,
        env: { PATH: `${localBin}:.:relative/bin:${otherBin}:/usr/bin:/bin` },
      });
      const eIdx = res.argv.indexOf('-e');
      assert.ok(eIdx !== -1, `${mode} must pass -e`);
      assert.equal(res.argv[eIdx + 1], 'PATH=/usr/bin:/bin', `${mode} must drop both checkouts and relative PATH entries`);
      assert.ok(eIdx < res.argv.indexOf('--'), `${mode}: -e must come before the command separator`);
      // zero-arg direct exec uses an absolute helper, never a PATH lookup of `env`
      assert.deepEqual(res.argv.slice(res.argv.indexOf('--')), ['--', '/usr/bin/env', '--', '/usr/local/bin/claude']);
    }
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#294 review: bounded tmux and herdr captures redact fail-closed when they start inside a secret block', async () => {
  // P1-6: the capture starts mid-block, so the key line that marks the secret is not in the capture
  const midBlock = ['    c2VjcmV0LWNvbnRpbnVhdGlvbi1ib2R5LTAwMQ==', '    bW9yZS1zZWNyZXQtYm9keS0wMDI=', 'Ready for prompt.'].join('\n');
  for (const backend of /** @type {const} */ (['tmux', 'herdr', 'rex'])) {
    const res = await peekMuxPane(backend, backend === 'tmux' ? '%1' : 'w1:p7', {
      lines: 20,
      maxTailBytes: 64,
      binaries: { tmux: '/usr/bin/tmux', herdr: '/usr/local/bin/herdr', rex: '/usr/local/bin/rex' },
      runner: async () => ({
        ok: true,
        code: 0,
        stdout:
          backend === 'herdr'
            ? JSON.stringify({ ok: true, result: { text: midBlock } })
            : backend === 'rex'
              ? `${'x'.repeat(200)}\n${midBlock}`
              : midBlock,
        stderr: '',
      }),
    });
    assert.equal(res.ok, true);
    assert.ok(!res.text.includes('c2VjcmV0'), `${backend} must drop a leading secret continuation line`);
    assert.ok(!res.text.includes('bW9yZS1zZWNyZXQ'), `${backend} must drop every leading continuation line`);
    assert.ok(res.text.includes('Ready for prompt.'), `${backend} must keep the safe line`);
  }
});

test('#294 review: preflight excludes both checkouts, resolves relative scanner paths, and skips non-runnable PATH entries', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-preflight-294-'));
  const ext = IS_WIN_HOST ? '.exe' : '';
  try {
    const procCheckout = path.join(tmpRoot, 'proc-repo');
    const targetCheckout = path.join(tmpRoot, 'target-repo');
    const extBin = path.join(tmpRoot, 'ext-bin');
    for (const dir of [path.join(procCheckout, 'bin'), path.join(targetCheckout, 'bin'), extBin]) {
      fs.mkdirSync(dir, { recursive: true });
    }
    fs.mkdirSync(path.join(procCheckout, '.git'));
    fs.mkdirSync(path.join(targetCheckout, '.git'));
    const procClaude = path.join(procCheckout, 'bin', `claude${ext}`);
    const targetClaude = path.join(targetCheckout, 'bin', `claude${ext}`);
    const extClaude = path.join(extBin, `claude${ext}`);
    for (const f of [procClaude, targetClaude, extClaude]) fs.writeFileSync(f, 'stub', { mode: 0o755 });
    const d = path.delimiter;

    // P1-4: a binary in EITHER checkout (process dir or `--cwd` target) is excluded, also in --dry-run
    for (const binDir of [path.dirname(procClaude), path.dirname(targetClaude)]) {
      await assert.rejects(
        () =>
          cmdLaunch(createCliContext(parseCliArgs(['launch', 'claude', '--cwd', targetCheckout, '--dry-run', '--json'])), {
            env: { PATH: binDir, Path: binDir },
            processCwd: procCheckout,
            skipHostScan: true,
            writeStdout: () => {},
          }),
        (err) => err?.code === 'HARNESS_NOT_INSTALLED',
        `binary in ${binDir} must be excluded`
      );
    }
    const seenDetectOpts = [];
    const okPayload = await cmdLaunch(
      createCliContext(parseCliArgs(['launch', 'claude', '--cwd', targetCheckout, '--dry-run', '--json'])),
      {
        env: { PATH: [path.dirname(procClaude), path.dirname(targetClaude), extBin].join(d) },
        processCwd: procCheckout,
        skipHostScan: true,
        writeStdout: () => {},
        detectActiveMux: async (opts) => {
          seenDetectOpts.push(opts);
          return { active: false };
        },
      }
    );
    assert.equal(okPayload.agent.binary, extClaude, 'must skip both checkout binaries and take the external one');
    assert.equal(seenDetectOpts[0].cwd, path.resolve(targetCheckout));
    assert.equal(seenDetectOpts[0].processCwd, procCheckout);

    // P2-8: a relative scanner `activePath` resolves against processCwd BEFORE the checks
    const entry = { id: 'claude', name: 'Claude Code', commands: ['claude'] };
    const scanOpts = (activePath) => ({
      env: {},
      binaries: { claude: null },
      cwd: targetCheckout,
      processCwd: procCheckout,
      config: {},
      scanHostHarnesses: async () => ({ harnesses: [{ id: 'claude', installed: true, inPath: false, activePath }] }),
    });
    const relInside = await preflightHarnessBinary(entry, scanOpts(path.join('bin', `claude${ext}`)));
    assert.equal(relInside.ok, false, 'relative path inside the process checkout must be rejected');
    const relOutside = await preflightHarnessBinary(entry, scanOpts(path.join('..', 'ext-bin', `claude${ext}`)));
    assert.equal(relOutside.ok, true);
    assert.equal(relOutside.binary, extClaude, 'returned binary must be absolute');
    assert.ok(path.isAbsolute(relOutside.launchCmd));

    // P2-9: a PATH candidate the user cannot execute is skipped for a later runnable one
    if (!IS_WIN_HOST && !IS_ROOT) {
      const noExecDir = path.join(tmpRoot, 'noexec-bin');
      fs.mkdirSync(noExecDir);
      fs.writeFileSync(path.join(noExecDir, 'claude'), 'stub');
      fs.chmodSync(path.join(noExecDir, 'claude'), 0o670); // group-exec bit only: `mode & 0o111` is nonzero
      assert.equal(
        resolveMuxBinary('claude', { env: { PATH: `${noExecDir}:${extBin}` }, processCwd: procCheckout }),
        extClaude
      );
    }
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#294 review: rex --json block IDs, --no-input guard, and --session=<value> rejection', async () => {
  // P2-10: Rex 1.0.1 documented shapes plus the fallback keys
  const rexLaunch = (mode, stdout) =>
    launchInMux('/usr/bin/claude', [], {
      backend: 'rex',
      mode,
      binaries: { rex: '/usr/local/bin/rex' },
      runner: async (_cmd, args) => {
        assert.ok(args.includes('--json'), 'rex run/new must pass --json');
        assert.ok(args.indexOf('--json') < args.indexOf('--'), '--json must come before the command separator');
        return { ok: true, code: 0, stdout, stderr: '' };
      },
    });
  assert.equal((await rexLaunch('split', '{"block_ids":["blk-7"]}')).paneId, 'blk-7');
  assert.equal((await rexLaunch('window', '{"window_id":"w1","block_ids":["blk-8","blk-9"]}')).paneId, 'blk-8');
  assert.equal((await rexLaunch('session', '{"session_id":"s1","initial_windows":[{"block_ids":["blk-10"]}]}')).paneId, 'blk-10');
  assert.equal((await rexLaunch('split', '{"block_id":"blk-11"}')).paneId, 'blk-11');
  assert.equal((await rexLaunch('split', '{"id":"blk-12"}')).paneId, 'blk-12');
  assert.equal((await rexLaunch('split', '{"block_ids":[]}')).paneId, null);

  // P2-11: --ci / --no-input refuse a direct interactive spawn (exit 2) but allow --dry-run
  const noMux = { env: {}, binaries: { gemini: '/usr/local/bin/gemini', tmux: null, rex: null, herdr: null, wt: null }, skipHostScan: true };
  for (const flag of ['--no-input', '--ci']) {
    let spawned = false;
    await assert.rejects(
      () =>
        cmdLaunch(createCliContext(parseCliArgs(['launch', 'gemini', flag])), {
          ...noMux,
          spawn: () => {
            spawned = true;
            return new EventEmitter();
          },
        }),
      (err) => err?.code === 'INTERACTION_DISABLED' && err?.exitCode === 2,
      `${flag} must reject a direct interactive launch`
    );
    assert.equal(spawned, false, `${flag} must not spawn`);
    const dry = await cmdLaunch(createCliContext(parseCliArgs(['launch', 'gemini', flag, '--dry-run', '--json'])), {
      ...noMux,
      writeStdout: () => {},
    });
    assert.equal(dry.ok, true);
    assert.equal(dry.backend, 'direct');
  }

  // P3-14: `--session=<value>` is an error for `hm launch`, still a file path for `hm remote`
  for (const argv of [['launch', 'claude', '--session=work'], ['--session=work', 'launch', 'claude'], ['launch', 'claude', '--session=']]) {
    const parsed = parseCliArgs(argv);
    assert.match(parsed.cliArgError || '', /--session/, `must reject ${argv.join(' ')}`);
    assert.equal(parsed.cliSessionFile, null);
  }
  assert.equal(parseCliArgs(['launch', 'claude', '--session']).cliArgError, null);
  const remoteEq = parseCliArgs(['remote', '--session=/tmp/sess.json', 'info']);
  assert.equal(remoteEq.cliArgError, null);
  assert.equal(remoteEq.cliSessionFile, '/tmp/sess.json');
});

test('#294 review: POSIX direct-launch cancellation stops the child and its descendants, not hm\'s process group', { skip: IS_WIN_HOST }, async () => {
  // P2-7: injected kill records every signal target
  const fakeChild = new EventEmitter();
  fakeChild.pid = 50001;
  const sent = [];
  const alive = new Set([50001, 50002, 50003]);
  const ctrl = new AbortController();
  const fakeRun = runDirectInteractiveSpawn('/usr/local/bin/gemini', [], {
    cwd: os.tmpdir(),
    env: {},
    signal: ctrl.signal,
    platform: 'linux',
    spawn: /** @type {any} */ (() => fakeChild),
    killGraceMs: 80,
    // Live table: each PID keeps its start identity for as long as it is alive
    readProcessTable: () => ({
      procs: new Map(
        [[50001, 1], [50002, 50001], [50003, 50002]]
          .filter(([pid]) => alive.has(pid))
          .map(([pid, ppid]) => [pid, { ppid, startToken: `start-${pid}` }])
      ),
      childrenByParent: new Map(),
    }),
    processKill: (pid, sig) => {
      if (sig === 0) {
        if (!alive.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
        return true;
      }
      sent.push([pid, sig]);
      if (sig === 'SIGKILL' || pid !== 50003) alive.delete(pid); // 50003 ignores SIGTERM
      if (pid === 50001) setImmediate(() => fakeChild.emit('close', null, sig));
      return true;
    },
  });
  ctrl.abort();
  const fakeRes = await fakeRun;
  assert.equal(fakeRes.aborted, true);
  assert.equal(fakeRes.code, 130);
  assert.deepEqual(sent.slice(0, 3), [[50003, 'SIGTERM'], [50002, 'SIGTERM'], [50001, 'SIGTERM']], 'SIGTERM deepest first');
  assert.deepEqual(sent.slice(3), [[50003, 'SIGKILL']], 'only the survivor gets SIGKILL');
  assert.ok(sent.every(([pid]) => pid > 0), 'must never signal a process group (negative PID)');

  // Real processes: a child that starts a grandchild; both must be gone and this test process must live
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cancel-294-'));
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  const script = [
    "const { spawn } = require('node:child_process');",
    "const g = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' });",
    `require('node:fs').writeFileSync(${JSON.stringify(pidFile)}, String(g.pid));`,
    'setInterval(() => {}, 1000);',
  ].join('\n');
  const realCtrl = new AbortController();
  let childPid = null;
  const { spawn: realSpawn } = await import('node:child_process');
  const isPidAlive = (pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  };
  let grandPid = null;
  try {
    const realRun = runDirectInteractiveSpawn(process.execPath, ['-e', script], {
      cwd: tmpDir,
      env: withoutV8Coverage(), // #431: aborted and SIGKILLed fixture tree
      signal: realCtrl.signal,
      // Same spawn, but record the child PID; `processKill` keeps the POSIX tree path active
      spawn: /** @type {any} */ ((cmd, args, spawnOpts) => {
        const child = realSpawn(cmd, args, { ...spawnOpts, stdio: 'ignore' });
        childPid = child.pid;
        return child;
      }),
      processKill: (pid, sig) => process.kill(pid, sig),
      killGraceMs: 3000,
    });
    await waitUntil(() => fs.existsSync(pidFile) && fs.readFileSync(pidFile, 'utf8').trim() !== '', 10000, 20, 'grandchild pid file');
    grandPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(isPidAlive(childPid) && isPidAlive(grandPid));
    realCtrl.abort();
    const realRes = await realRun;
    assert.equal(realRes.aborted, true);
    await waitUntil(() => !isPidAlive(grandPid), 5000, 20, 'grandchild exit');
    assert.equal(isPidAlive(childPid), false, 'attached child must be stopped');
  } finally {
    for (const pid of [childPid, grandPid]) {
      if (pid && isPidAlive(pid)) {
        try {
          process.kill(pid, 'SIGKILL');
        } catch {}
      }
    }
    rmTemp(tmpDir);
  }
});

test('#294 review: TUI `l` reuses preflight, never double-launches, aborts on exit, and drops stale peeks', async () => {
  const mkHarness = (over = {}) => ({
    id: 'claude',
    name: 'Claude Code',
    vendor: 'Anthropic',
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: '2.1.0',
    latestVersion: '2.1.0',
    updateStatus: 'up-to-date',
    source: 'native',
    activePath: process.execPath,
    commands: ['hm-test-no-such-claude-294'],
    duplicates: [],
    ...over,
  });
  const activeMux = {
    active: true,
    backend: 'tmux',
    binary: '/usr/bin/tmux',
    inSessionEnv: true,
    session: '0',
    paneId: '%1',
    supportsSplitHandoff: true,
    supportsLivePanes: true,
    detected: [],
  };
  const startTui = (harnesses, services) => {
    const tty = makeFakeTty(100, 30);
    return runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: new EventEmitter(),
      exitFn: () => {},
      escapeCodeTimeout: 5,
      env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1', PATH: '' },
      services: makeBaseTuiServices(harnesses, services),
    }).then((ctl) => ({ ctl, tty }));
  };

  // P1-3: `activePath` inside the current checkout is rejected by preflight (no blind trust)
  {
    let detectCalls = 0;
    let launchCalls = 0;
    const { ctl, tty } = await startTui([mkHarness({ activePath: HM_BIN })], {
      detectActiveMux: async () => {
        detectCalls += 1;
        return activeMux;
      },
      launchInMux: async () => {
        launchCalls += 1;
        return { ok: true, backend: 'tmux' };
      },
    });
    try {
      await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
      tty.stdin.write('l');
      await waitUntil(() => /Cannot launch/.test(stripAnsi(tty.getOut())), 10000, 15, 'checkout binary rejection notice');
      assert.equal(launchCalls, 0, 'a checkout-local activePath must never reach the mux');
      assert.equal(detectCalls, 0);
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }

  // P2-12: repeated `l` presses during the mux probe start exactly one launch
  {
    let releaseDetect = () => {};
    let detectCalls = 0;
    let launchCalls = 0;
    const { ctl, tty } = await startTui([mkHarness()], {
      detectActiveMux: () => {
        detectCalls += 1;
        return new Promise((resolve) => {
          releaseDetect = () => resolve(activeMux);
        });
      },
      launchInMux: async () => {
        launchCalls += 1;
        return { ok: true, backend: 'tmux' };
      },
    });
    try {
      await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
      tty.stdin.write('l');
      await waitUntil(() => detectCalls === 1, 10000, 15, 'first mux probe');
      tty.stdin.write('l');
      tty.stdin.write('l');
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(detectCalls, 1, 'a pending launch must block repeated `l` presses');
      releaseDetect();
      await waitUntil(() => launchCalls === 1, 10000, 15, 'single mux launch');
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(launchCalls, 1);
      // The guard releases after the launch settles
      tty.stdin.write('l');
      await waitUntil(() => detectCalls === 2, 10000, 15, 'launch guard release');
      releaseDetect();
      await waitUntil(() => launchCalls === 2, 10000, 15, 'second launch');
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }

  // P2-12: quitting during the mux probe aborts it and never launches after exit
  {
    let releaseDetect = () => {};
    let probeSignal = null;
    let launchCalls = 0;
    const { ctl, tty } = await startTui([mkHarness()], {
      detectActiveMux: (opts) => {
        probeSignal = opts.signal;
        return new Promise((resolve) => {
          releaseDetect = () => resolve(activeMux);
        });
      },
      launchInMux: async () => {
        launchCalls += 1;
        return { ok: true, backend: 'tmux' };
      },
    });
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.stdin.write('l');
    await waitUntil(() => probeSignal !== null, 10000, 15, 'mux probe start');
    assert.equal(probeSignal.aborted, false);
    ctl.exit(0);
    await ctl.waitForExit();
    assert.equal(probeSignal.aborted, true, 'TUI exit must abort the in-flight mux probe');
    releaseDetect();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(launchCalls, 0, 'no mux launch after TUI exit');
  }

  // P2-13: a peek result that arrives after the Processes modal closed is dropped
  {
    const procInfo = await scanRunningProcesses({
      platform: 'linux',
      harnesses: [{ id: 'claude', name: 'Claude Code', commands: ['claude'] }, { id: 'codex', name: 'Codex', commands: ['codex'] }],
      desktopApps: [],
      rawProcesses: [
        { name: 'claude', lower: 'claude', pid: 4210, ramBytes: 1024 },
        { name: 'codex', lower: 'codex', pid: 5511, ramBytes: 1024 },
      ],
    });
    const panes = [
      { backend: 'tmux', paneId: '%1', session: 'main', window: '0', title: null, command: 'claude', cwd: null, pid: 4210, active: true, label: 'main:0.0' },
      { backend: 'tmux', paneId: '%2', session: 'main', window: '0', title: null, command: 'codex', cwd: null, pid: 5511, active: false, label: 'main:0.1' },
    ];
    const pendingPeeks = [];
    const { ctl, tty } = await startTui([], {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => ({ ok: true, backend: 'tmux', backends: ['tmux'], panes, error: null }),
      peekMuxPane: (backend, paneId) =>
        new Promise((resolve) => {
          pendingPeeks.push({ paneId, resolve: () => resolve({ ok: true, backend, paneId, text: `OUTPUT-OF-${paneId}`, redacted: true }) });
        }),
    });
    try {
      await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
      tty.stdin.write('M');
      await waitUntil(() => ctl.state.psModal === true && ctl.state.muxPanes.length === 2, 10000, 15, 'processes modal panes');

      // Close the modal while the peek is pending: the late result must not open a modal
      tty.stdin.write('p');
      await waitUntil(() => pendingPeeks.length === 1, 10000, 15, 'first peek request');
      ctl.state.psModal = false;
      pendingPeeks[0].resolve();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(ctl.state.textModal, null, 'peek result after modal close must be dropped');
      assert.equal(ctl.state.psModal, false);

      // Move the selection while the peek is pending: the result for the old pane is dropped
      ctl.state.psModal = true;
      tty.stdin.write('p');
      await waitUntil(() => pendingPeeks.length === 2, 10000, 15, 'second peek request');
      const firstPaneId = pendingPeeks[1].paneId;
      ctl.state.psSelectedPane = ctl.state.psSelectedPane === 0 ? 1 : 0;
      pendingPeeks[1].resolve();
      await new Promise((r) => setTimeout(r, 60));
      assert.equal(ctl.state.textModal, null, 'peek result for a pane that is no longer selected must be dropped');

      // A current request still opens the peek modal
      tty.stdin.write('p');
      await waitUntil(() => pendingPeeks.length === 3, 10000, 15, 'third peek request');
      assert.notEqual(pendingPeeks[2].paneId, firstPaneId);
      pendingPeeks[2].resolve();
      await waitUntil(() => ctl.state.textModal !== null, 10000, 15, 'current peek modal');
      assert.ok(ctl.state.textModal.lines.join('\n').includes(`OUTPUT-OF-${pendingPeeks[2].paneId}`));
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }
});

// ---------------------------------------------------------------------------
// R3 review regressions
// ---------------------------------------------------------------------------

test('#294 R3-1: a `--cwd` through a symlink into a checkout subdirectory still excludes the real checkout', { skip: IS_WIN_HOST }, () => {
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r3-link-294-')));
  const checkout = path.join(tmpRoot, 'repo');
  const sub = path.join(checkout, 'packages', 'app');
  const checkoutBin = path.join(checkout, 'bin');
  const elsewhere = path.join(tmpRoot, 'elsewhere');
  const link = path.join(tmpRoot, 'link-to-sub');
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.mkdirSync(sub, { recursive: true });
  fs.mkdirSync(checkoutBin, { recursive: true });
  fs.mkdirSync(elsewhere, { recursive: true });
  fs.symlinkSync(sub, link, 'dir');
  fs.writeFileSync(path.join(checkoutBin, 'tmux'), '#!/bin/sh\n', { mode: 0o755 });
  try {
    const opts = { cwd: link, processCwd: elsewhere, env: { PATH: checkoutBin, HOME: path.join(tmpRoot, 'home') } };
    const excluded = collectExcludedCheckoutDirs(opts, fs, false);
    assert.ok(excluded.includes(checkout), 'the physical checkout root must be excluded');
    assert.equal(resolveMuxBinary('tmux', opts), null, 'a binary in the real checkout `bin` dir must not resolve');
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#294 R3-2: tmux and rex peeks join wrapped lines and discard an incomplete leading logical line', async () => {
  // R4-4: the head of a bounded tmux capture is ALWAYS taken as cut. No second
  // `display-message #{history_size}` query (it is not atomic with the capture).
  const tmuxCalls = [];
  const cut = await peekMuxPane('tmux', '%1', {
    lines: 20,
    binaries: { tmux: '/usr/bin/tmux' },
    runner: async (_cmd, args) => {
      tmuxCalls.push(args);
      return { ok: true, code: 0, stdout: 'WRAPPEDSECRETTAIL\nReady for prompt.\n', stderr: '' };
    },
  });
  assert.equal(cut.ok, true);
  assert.deepEqual(tmuxCalls, [['capture-pane', '-p', '-J', '-t', '%1', '-S', '-20']], 'one capture, no history query');
  assert.ok(!cut.text.includes('WRAPPEDSECRETTAIL'), 'the leading logical line must always be discarded');
  assert.ok(cut.text.includes('Ready for prompt.'));

  // Rex: `--unwrap`, and the tail capture drops the cut first logical line
  const rexCalls = [];
  const rex = await peekMuxPane('rex', 'blk-9', {
    lines: 20,
    maxTailBytes: 48,
    binaries: { rex: '/usr/local/bin/rex' },
    runner: async (_cmd, args) => {
      rexCalls.push(args);
      return { ok: true, code: 0, stdout: `API_KEY=${'x'.repeat(300)}WRAPPEDSECRETTAIL\nReady for prompt.\n`, stderr: '' };
    },
  });
  assert.deepEqual(rexCalls[0], ['--autostart=false', 'capture', '--unwrap', '--block', 'blk-9']);
  assert.ok(!rex.text.includes('WRAPPEDSECRETTAIL'));
  assert.ok(rex.text.includes('Ready for prompt.'));
});

test('#294 R3-3/R3-6: rex launches use --shell=none, pass the filtered PATH with --env, and anchor splits to REX_BLOCK', async () => {
  for (const mode of /** @type {const} */ (['split', 'window', 'session'])) {
    const argv = buildRexLaunchArgs({ cmd: '/usr/bin/claude', mode, safePath: '/usr/bin:/bin', anchorBlock: 'blk-7' });
    assert.ok(argv.includes('--shell=none'), `${mode} must start the command directly`);
    assert.ok(!argv.includes('--interactive'), `${mode} must not read shell startup files`);
    assert.equal(argv[argv.indexOf('--env') + 1], 'PATH=/usr/bin:/bin', `${mode} must pass the filtered PATH`);
    assert.equal(argv.includes('--block'), mode === 'split', 'only a split takes the anchor block');
    assert.ok(argv.indexOf('--env') < argv.indexOf('--'), 'options must come before `--`');
  }
  assert.deepEqual(buildRexLaunchArgs({ cmd: '/usr/bin/claude', mode: 'split', anchorBlock: 'blk-7' }), [
    'run', '--split=right', '--shell=none', '--json', '--block', 'blk-7', '--', '/usr/bin/claude',
  ]);
  for (const bad of ['--window=evil', 'a b', '', null]) {
    assert.ok(!buildRexLaunchArgs({ cmd: '/usr/bin/claude', mode: 'split', anchorBlock: bad }).includes('--block'));
  }

  if (IS_WIN_HOST) return;
  const tmpRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r3-rex-294-')));
  const checkout = path.join(tmpRoot, 'repo');
  const shimDir = path.join(checkout, 'node_modules', '.bin');
  fs.mkdirSync(path.join(checkout, '.git'), { recursive: true });
  fs.mkdirSync(shimDir, { recursive: true });
  try {
    const res = await launchInMux('/usr/local/bin/claude', [], {
      backend: 'rex',
      mode: 'split',
      dryRun: true,
      cwd: checkout,
      processCwd: checkout,
      env: { PATH: `${shimDir}:/usr/bin:/bin`, REX_BLOCK: 'blk-42', HOME: path.join(tmpRoot, 'home') },
      binaries: { rex: '/usr/local/bin/rex' },
    });
    assert.equal(res.ok, true);
    assert.equal(res.argv[res.argv.indexOf('--block') + 1], 'blk-42');
    assert.equal(res.argv[res.argv.indexOf('--env') + 1], 'PATH=/usr/bin:/bin', 'checkout shim dir must not be on the pane PATH');
  } finally {
    rmTemp(tmpRoot);
  }
});

test('#294 R3-4/R3-5: direct-launch cancellation SIGKILLs only identity-verified PIDs and keeps a force-exit hook during the grace period', { skip: IS_WIN_HOST }, async () => {
  // PID reuse: 60002 ignores SIGTERM, then the PID belongs to an unrelated process (new start identity)
  {
    const fakeChild = new EventEmitter();
    fakeChild.pid = 60001;
    const sent = [];
    let reused = false;
    const ctrl = new AbortController();
    const run = runDirectInteractiveSpawn('/usr/local/bin/gemini', [], {
      cwd: os.tmpdir(),
      env: {},
      signal: ctrl.signal,
      platform: 'linux',
      spawn: /** @type {any} */ (() => fakeChild),
      killGraceMs: 60,
      registerForceExitHook: () => () => {},
      readProcessTable: () => ({
        procs: new Map([
          [60001, { ppid: 1, startToken: 'root' }],
          [60002, { ppid: 60001, startToken: reused ? 'unrelated-process' : 'kid' }],
        ]),
        childrenByParent: new Map(),
      }),
      processKill: (pid, sig) => {
        if (sig === 0) return true;
        sent.push([pid, sig]);
        if (pid === 60002 && sig === 'SIGTERM') reused = true;
        if (pid === 60001) setImmediate(() => fakeChild.emit('close', null, sig));
        return true;
      },
    });
    ctrl.abort();
    const res = await run;
    assert.equal(res.aborted, true);
    assert.deepEqual(sent, [[60002, 'SIGTERM'], [60001, 'SIGTERM']], 'a reused PID must never get SIGKILL');
  }

  // Force exit during the grace period: the hook kills the verified survivors, then unregisters
  {
    const fakeChild = new EventEmitter();
    fakeChild.pid = 61001;
    const sent = [];
    const alive = new Set([61001, 61002, 61003]);
    const hooks = [];
    let unregistered = 0;
    const ctrl = new AbortController();
    const run = runDirectInteractiveSpawn('/usr/local/bin/gemini', [], {
      cwd: os.tmpdir(),
      env: {},
      signal: ctrl.signal,
      platform: 'linux',
      spawn: /** @type {any} */ (() => fakeChild),
      killGraceMs: 20000,
      registerForceExitHook: (fn) => {
        hooks.push(fn);
        return () => {
          unregistered += 1;
        };
      },
      readProcessTable: () => ({
        procs: new Map(
          [[61001, 1], [61002, 61001], [61003, 61001]]
            .filter(([pid]) => alive.has(pid))
            // 61003 was reused after the snapshot: a different identity from the second read on
            .map(([pid, ppid]) => [pid, { ppid, startToken: pid === 61003 && sent.length > 0 ? 'other' : `start-${pid}` }])
        ),
        childrenByParent: new Map(),
      }),
      processKill: (pid, sig) => {
        if (sig === 0) {
          if (!alive.has(pid)) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          return true;
        }
        sent.push([pid, sig]);
        if (sig === 'SIGKILL') {
          alive.delete(pid);
          if (pid === 61001) setImmediate(() => fakeChild.emit('close', null, sig));
        }
        return true;
      },
    });
    assert.equal(hooks.length, 0, 'no hook before cancellation');
    ctrl.abort();
    assert.equal(hooks.length, 1, 'cancellation must register a force-exit hook for the grace period');
    assert.equal(unregistered, 0);
    alive.delete(61003); // the poll must not wait for the unrelated process
    hooks[0](); // second Ctrl+C
    const kills = sent.filter(([, sig]) => sig === 'SIGKILL').map(([pid]) => pid);
    assert.deepEqual(kills, [61002, 61001], 'the hook kills only identity-verified survivors');
    const res = await run;
    assert.equal(res.aborted, true);
    assert.equal(unregistered, 1, 'the hook must be unregistered when the launch settles');
  }
});

test('#294 R3-7: a Windows `.ps1` harness path runs through trusted PowerShell -File or is rejected in preflight', async () => {
  const ps1 = 'C:\\Users\\dev\\AppData\\Roaming\\npm\\agent.ps1';
  const psExe = 'C:\\Windows\\System32\\WindowsPowerShell\\v1.0\\powershell.exe';
  const ok = await resolveLaunchExecutable(ps1, { platform: 'win32', powerShellExe: psExe, excludedDirs: [] });
  assert.deepEqual(ok, {
    ok: true,
    launchCmd: psExe,
    launchPrefixArgs: ['-NoProfile', '-File', ps1],
    resolution: 'powershell-file',
    error: null,
  });
  const missing = await resolveLaunchExecutable(ps1, { platform: 'win32', powerShellExe: null, excludedDirs: [] });
  assert.equal(missing.ok, false);
  assert.equal(missing.launchCmd, null);
  assert.notEqual(missing.resolution, 'native');
  assert.match(String(missing.error), /PowerShell/);
  // POSIX: the extension has no meaning and the file stays native
  assert.equal((await resolveLaunchExecutable('/usr/local/bin/agent.ps1', { platform: 'linux' })).resolution, 'native');
});

test('#294 R3-8: Windows Terminal session mode always opens a new window (`-w -1`)', () => {
  assert.deepEqual(buildWindowsTerminalLaunchArgs({ cmd: 'C:\\bin\\claude.exe', mode: 'session' }), [
    '-w', '-1', 'new-tab', '--', 'C:\\bin\\claude.exe',
  ]);
  assert.deepEqual(buildWindowsTerminalLaunchArgs({ cmd: 'C:\\bin\\claude.exe', mode: 'window' }).slice(0, 3), ['-w', '0', 'new-tab']);
  assert.deepEqual(buildWindowsTerminalLaunchArgs({ cmd: 'C:\\bin\\claude.exe', mode: 'split' }).slice(0, 3), ['-w', '0', 'split-pane']);
});

test('#294 R3-9: stdout over 128 KiB is an explicit error, never a silently cut pane list', async () => {
  const big = await runMuxCommand(process.execPath, ['-e', "process.stdout.write('[' + '\"x\",'.repeat(60000))"], {});
  assert.equal(big.ok, false);
  assert.equal(big.truncated, true);
  assert.equal(big.stdout, '');
  assert.match(String(big.error), /128 KiB/);

  const small = await runMuxCommand(process.execPath, ['-e', "process.stdout.write('x'.repeat(1024))"], {});
  assert.equal(small.ok, true);
  assert.equal(small.stdout.length, 1024);
  assert.ok(!small.truncated);

  const list = await listLiveMuxPanes({
    env: { REX_SESSION: 'dev' },
    binaries: { tmux: null, herdr: null, rex: '/usr/local/bin/rex', wt: null },
    runner: async (_cmd, args) =>
      args[1] === 'ls'
        ? { ok: true, code: 0, stdout: '[{"id":"s1","label":"dev"}]', stderr: '' }
        : { ok: true, code: 0, stdout: '[{"id":"blk-1"', stderr: '', truncated: true },
  });
  assert.equal(list.ok, false, 'a truncated listing must fail');
  assert.match(String(list.error), /128 KiB/);
});

test('#294 R3-11: a failed herdr `pane run` closes only the layout entity that the request created', async () => {
  const cases = /** @type {const} */ ([
    ['split', { ok: true, result: { pane: { pane_id: 'w1:p9' } } }, ['pane', 'close', 'w1:p9']],
    ['window', { ok: true, result: { tab: { tab_id: 'w1:t3' }, root_pane: { pane_id: 'w1:p9' } } }, ['tab', 'close', 'w1:t3']],
    [
      'session',
      { ok: true, result: { workspace: { workspace_id: 'w2' }, tab: { tab_id: 'w2:t1' }, root_pane: { pane_id: 'w2:p1' } } },
      ['workspace', 'close', 'w2'],
    ],
  ]);
  for (const [mode, created, expectedClose] of cases) {
    const calls = [];
    const res = await launchHerdr('/usr/local/bin/claude', [], {
      mode,
      binary: '/usr/local/bin/herdr',
      runner: async (_cmd, args) => {
        calls.push(args);
        if (args[1] === 'run') return { ok: false, code: 1, stdout: '', stderr: 'run failed' };
        return { ok: true, code: 0, stdout: JSON.stringify(created), stderr: '' };
      },
    });
    assert.equal(res.ok, false);
    assert.equal(res.paneId, null);
    assert.match(String(res.error), /run failed/);
    const closes = calls.filter((a) => a[1] === 'close');
    assert.deepEqual(closes, [expectedClose], `${mode} must close exactly the created entity`);
  }
  // No tab ID in the response: the created root pane is closed, never an entity from another request
  assert.deepEqual(buildHerdrCleanupArgs('window', '{"result":{"root_pane":{"pane_id":"w1:p9"}}}', 'w1:p9'), ['pane', 'close', 'w1:p9']);

  // A successful run closes nothing
  const okCalls = [];
  const okRes = await launchHerdr('/usr/local/bin/claude', [], {
    mode: 'split',
    binary: '/usr/local/bin/herdr',
    runner: async (_cmd, args) => {
      okCalls.push(args);
      return { ok: true, code: 0, stdout: '{"ok":true,"result":{"pane":{"pane_id":"w1:p9"}}}', stderr: '' };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.paneId, 'w1:p9');
  assert.ok(!okCalls.some((a) => a[1] === 'close'));
});

test('#294 R3-13: a direct fallback reports mode `direct` and keeps the requested mode separately', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r3-direct-294-'));
  try {
    const run = async (argv) => {
      const chunks = [];
      await cmdLaunch(createCliContext(parseCliArgs(argv)), {
        env: {},
        binaries: { codex: '/usr/local/bin/codex', rex: null, tmux: null, herdr: null, wt: null },
        detectActiveMux: async () => ({ active: false, backend: 'none', detected: [] }),
        skipHostScan: true,
        writeStdout: (s) => chunks.push(s),
      });
      return JSON.parse(chunks.join('\n'));
    };
    const withFlag = await run(['launch', 'codex', '--cwd', tmpDir, '--split', '--dry-run', '--json']);
    assert.equal(withFlag.backend, 'direct');
    assert.equal(withFlag.mode, 'direct');
    assert.equal(withFlag.requestedMode, 'split');
    assert.equal(withFlag.fallback, true);
    const noFlag = await run(['launch', 'codex', '--cwd', tmpDir, '--dry-run', '--json']);
    assert.equal(noFlag.mode, 'direct');
    assert.ok(!('requestedMode' in noFlag));
  } finally {
    rmTemp(tmpDir);
  }
});

test('#294 R3-10/R3-12: one refresh generation for pane lists, and a reopened Processes modal drops peeks from the prior instance', async () => {
  const procInfo = await scanRunningProcesses({
    platform: 'linux',
    harnesses: [{ id: 'claude', name: 'Claude Code', commands: ['claude'] }, { id: 'codex', name: 'Codex', commands: ['codex'] }],
    desktopApps: [],
    rawProcesses: [
      { name: 'claude', lower: 'claude', pid: 4210, ramBytes: 1024 },
      { name: 'codex', lower: 'codex', pid: 5511, ramBytes: 1024 },
    ],
  });
  const paneA = { backend: 'tmux', paneId: '%1', session: 'main', window: '0', title: null, command: 'claude', cwd: null, pid: 4210, active: true, label: 'main:0.0' };
  const paneB = { backend: 'tmux', paneId: '%2', session: 'main', window: '0', title: null, command: 'codex', cwd: null, pid: 5511, active: false, label: 'main:0.1' };
  const pendingLists = [];
  const pendingPeeks = [];
  const tty = makeFakeTty(100, 30);
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1', PATH: '' },
    services: makeBaseTuiServices([], {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: () =>
        new Promise((resolve) => {
          pendingLists.push((panes) => resolve({ ok: true, backend: 'tmux', backends: ['tmux'], panes, error: null }));
        }),
      peekMuxPane: (backend, paneId) =>
        new Promise((resolve) => {
          pendingPeeks.push(() => resolve({ ok: true, backend, paneId, text: `OUTPUT-OF-${paneId}`, redacted: true }));
        }),
    }),
  });
  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');

    // R3-10: the startup refresh and the background refresh from opening the modal answer AFTER the manual `r` refresh
    tty.stdin.write('M');
    await waitUntil(() => pendingLists.length >= 1, 10000, 15, 'background refresh');
    const openCount = pendingLists.length;
    tty.stdin.write('r');
    await waitUntil(() => pendingLists.length > openCount, 10000, 15, 'manual refresh');
    await new Promise((r) => setTimeout(r, 30));
    const newest = pendingLists.length - 1;
    pendingLists[newest]([paneA, paneB]);
    await waitUntil(() => ctl.state.muxPanes.length === 2, 10000, 15, 'newer pane list');
    for (let i = 0; i < newest; i++) pendingLists[i]([paneA]);
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ctl.state.muxPanes.length, 2, 'an older response must never replace a newer pane list');

    // R3-12: close and reopen Processes on the same pane while a peek is in flight
    const genBefore = ctl.state.psModalGen;
    tty.stdin.write('p');
    await waitUntil(() => pendingPeeks.length === 1, 10000, 15, 'peek request');
    tty.stdin.write('q');
    await waitUntil(() => ctl.state.psModal === false, 10000, 15, 'modal close');
    tty.stdin.write('M');
    await waitUntil(() => ctl.state.psModal === true && pendingLists.length > newest + 1, 10000, 15, 'modal reopen');
    assert.equal(ctl.state.psModalGen, genBefore + 1);
    pendingLists[pendingLists.length - 1]([paneA, paneB]);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(ctl.state.psSelectedPane, 0, 'same pane selected in the new modal instance');
    pendingPeeks[0]();
    await new Promise((r) => setTimeout(r, 60));
    assert.equal(ctl.state.textModal, null, 'a peek from the prior modal instance must be dropped');
    assert.equal(ctl.state.psModal, true);

    // A peek from the current instance still opens
    tty.stdin.write('p');
    await waitUntil(() => pendingPeeks.length === 2, 10000, 15, 'current peek request');
    pendingPeeks[1]();
    await waitUntil(() => ctl.state.textModal !== null, 10000, 15, 'current peek modal');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

// ---------------------------------------------------------------------------
// R4 review regressions
// ---------------------------------------------------------------------------

/**
 * In-memory POSIX fs stub for PATH lookups. `dirs` maps a directory to its `[dev, ino]`
 * identity (or null for a stub without identities); `files` are executable regular files.
 */
function makeLookupFs(dirs, files, gitRoots = []) {
  const enoent = (p) => Object.assign(new Error(`ENOENT: ${p}`), { code: 'ENOENT' });
  const dirStat = (id, opts) => ({
    isFile: () => false,
    isDirectory: () => true,
    isSymbolicLink: () => false,
    mode: 0o755,
    ...(id && opts?.bigint ? { dev: id[0], ino: id[1] } : {}),
  });
  return {
    realpathSync: (p) => p,
    lstatSync: (p) => {
      if (gitRoots.some((root) => p === `${root}/.git`)) return dirStat(null, null);
      throw enoent(p);
    },
    statSync: (p, opts) => {
      if (Object.hasOwn(dirs, p)) return dirStat(dirs[p], opts);
      if (files.includes(p)) {
        return { isFile: () => true, isDirectory: () => false, isSymbolicLink: () => false, mode: 0o755 };
      }
      throw enoent(p);
    },
  };
}

test('#294 R4-1: the checkout-root walk has no depth cap', { skip: IS_WIN_HOST }, () => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r4-deep-294-')));
  try {
    const repo = path.join(tmpDir, 'repo');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    const deep = path.join(repo, ...Array.from({ length: 40 }, (_, i) => `d${i}`));
    fs.mkdirSync(deep, { recursive: true });
    const excluded = collectExcludedCheckoutDirs({ cwd: deep, processCwd: deep, env: { HOME: '/nonexistent-home-294' } }, fs, false);
    assert.ok(excluded.includes(repo), 'a checkout root more than 32 levels up must still be excluded');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#294 R4-2: a second mount of the checkout is excluded by (dev, ino) identity', () => {
  const mk = (aliasId) =>
    makeLookupFs(
      {
        '/': [1n, 2n],
        '/work': [5n, 10n],
        '/work/repo': [5n, 100n],
        '/mnt': [1n, 20n],
        '/mnt/alias': aliasId,
        '/mnt/alias/bin': [5n, 101n],
        '/usr': [1n, 30n],
        '/usr/bin': [1n, 31n],
      },
      ['/mnt/alias/bin/tmux', '/usr/bin/tmux'],
      ['/work/repo']
    );
  const opts = (fsStub) => ({
    platform: 'linux',
    isWsl: false,
    env: { PATH: '/mnt/alias/bin:/usr/bin', HOME: '/home/u' },
    cwd: '/work/repo',
    processCwd: '/work/repo',
    fs: fsStub,
  });
  // Bind mount: `/mnt/alias` is the same directory as `/work/repo`; no path string shows that
  assert.equal(resolveMuxBinary('tmux', opts(mk([5n, 100n]))), '/usr/bin/tmux');
  // Control: an unrelated directory at the same path stays usable
  assert.equal(resolveMuxBinary('tmux', opts(mk([7n, 100n]))), '/mnt/alias/bin/tmux');
});

test('#294 R4-3: the herdr in-pane command gets the checkout-filtered PATH', async () => {
  const base = {
    mode: /** @type {const} */ ('split'),
    binary: '/usr/local/bin/herdr',
    env: { PATH: '/tmp/hm-r4-repo-294/node_modules/.bin:/usr/bin:/bin', HOME: '/home/u' },
    cwd: '/tmp/hm-r4-repo-294',
    processCwd: '/tmp/hm-r4-repo-294',
  };
  const calls = [];
  const res = await launchHerdr('/usr/local/bin/claude', ['--resume'], {
    ...base,
    platform: 'linux',
    runner: async (_cmd, args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { pane: { pane_id: 'w1:p2' } } }), stderr: '' };
    },
  });
  assert.equal(res.ok, true);
  const expectedRun = ['pane', 'run', 'w1:p2', '--', "PATH='/usr/bin:/bin' '/usr/local/bin/claude' '--resume'"];
  assert.deepEqual(calls[1], expectedRun, 'the pane process must not get checkout PATH entries');

  const dry = await launchHerdr('/usr/local/bin/claude', [], { ...base, platform: 'linux', dryRun: true });
  assert.deepEqual(dry.steps[1].slice(4), ['--', "PATH='/usr/bin:/bin' '/usr/local/bin/claude'"]);

  // R5: `pane run` submits text to the pane shell, so every word is quoted for that shell
  assert.equal(
    buildHerdrPaneCommand('/opt/my tools/a=b/claude', ["it's; rm -rf $HOME `id`", '--flag'], '/opt/my tools/bin:/usr/bin'),
    `PATH='/opt/my tools/bin:/usr/bin' '/opt/my tools/a=b/claude' 'it'\\''s; rm -rf $HOME \`id\`' '--flag'`
  );
  // What a POSIX shell makes of that text is exactly the original argv
  if (!IS_WIN_HOST) {
    const text = buildHerdrPaneCommand('/bin/echo', ["it's; echo PWNED $HOME `id`"], '/usr/bin:/bin');
    const out = spawnSync('/bin/sh', ['-c', text], { encoding: 'utf8' });
    assert.equal(out.stdout, "it's; echo PWNED $HOME `id`\n");
  }

  // Fail closed BEFORE a pane exists: a word or a PATH that cannot be encoded safely
  assert.throws(() => buildHerdrPaneCommand('/bin/x', ['a\\b'], '/usr/bin'), /launch refused/);
  assert.throws(() => buildHerdrPaneCommand('/bin/x', ['a\nb'], '/usr/bin'), /launch refused/);
  assert.throws(() => buildHerdrPaneCommand('/bin/x', [], 'relative/bin:/opt/a\\b'), /launch refused/);
  // Windows: the pane shell is unknown, so only words that need no quoting pass
  assert.equal(buildHerdrPaneCommand('C:\\tools\\claude.exe', ['--resume'], null), 'C:\\tools\\claude.exe --resume');
  assert.throws(() => buildHerdrPaneCommand('C:\\Program Files\\x.exe', [], null), /launch refused/);
  assert.throws(() => buildHerdrPaneCommand('C:\\tools\\x.exe', ['a & calc'], null), /launch refused/);
  const win = await launchHerdr('C:\\tools\\claude.exe', [], { ...base, platform: 'win32', dryRun: true });
  assert.deepEqual(win.steps[1].slice(4), ['--', 'C:\\tools\\claude.exe']);

  let created = 0;
  await assert.rejects(
    launchHerdr('/usr/local/bin/claude', ['back\\slash'], {
      ...base,
      platform: 'linux',
      runner: async () => {
        created += 1;
        return { ok: true, code: 0, stdout: '{}', stderr: '' };
      },
    }),
    /launch refused/
  );
  assert.equal(created, 0, 'no herdr command may run for a refused launch');
});

test('#294 R4-5: direct-launch cancellation restores the terminal settings when it escalates to SIGKILL', { skip: IS_WIN_HOST }, async () => {
  const runCase = async ({ viaHook }) => {
    const fakeChild = new EventEmitter();
    fakeChild.pid = 62001;
    const restored = [];
    const hooks = [];
    let killed = false;
    const ctrl = new AbortController();
    const run = runDirectInteractiveSpawn('/usr/local/bin/gemini', [], {
      cwd: os.tmpdir(),
      env: {},
      signal: ctrl.signal,
      platform: 'linux',
      spawn: /** @type {any} */ (() => fakeChild),
      killGraceMs: viaHook ? 20000 : 40,
      registerForceExitHook: (fn) => {
        hooks.push(fn);
        return () => {};
      },
      captureTermios: () => 'saved-termios-294',
      restoreTermios: (saved) => restored.push(saved),
      readProcessTable: () => ({ procs: new Map([[62001, { ppid: 1, startToken: 'root' }]]), childrenByParent: new Map() }),
      processKill: (pid, sig) => {
        if (sig === 0) {
          if (killed) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          return true;
        }
        if (sig === 'SIGKILL') {
          killed = true;
          setImmediate(() => fakeChild.emit('close', null, sig));
        }
        return true; // SIGTERM is ignored: the harness holds the terminal in raw mode
      },
    });
    ctrl.abort();
    assert.deepEqual(restored, [], 'no restore before the escalation');
    if (viaHook) hooks[0]();
    const res = await run;
    assert.equal(res.aborted, true);
    assert.equal(killed, true);
    assert.deepEqual(restored, ['saved-termios-294'], 'the saved settings are restored exactly once');
  };
  await runCase({ viaHook: false });
  await runCase({ viaHook: true });

  // Cancellation without escalation: the harness exits on SIGTERM and leaves echo off
  {
    const termChild = new EventEmitter();
    termChild.pid = 62003;
    const restoredTerm = [];
    let gone = false;
    const ctrl = new AbortController();
    const run = runDirectInteractiveSpawn('/usr/local/bin/gemini', [], {
      cwd: os.tmpdir(),
      env: {},
      signal: ctrl.signal,
      platform: 'linux',
      spawn: /** @type {any} */ (() => termChild),
      killGraceMs: 2000,
      registerForceExitHook: () => () => {},
      captureTermios: () => 'saved-term',
      restoreTermios: (saved) => restoredTerm.push(saved),
      readProcessTable: () => ({ procs: new Map([[62003, { ppid: 1, startToken: 'root' }]]), childrenByParent: new Map() }),
      processKill: (_pid, sig) => {
        if (sig === 0) {
          if (gone) throw Object.assign(new Error('gone'), { code: 'ESRCH' });
          return true;
        }
        assert.notEqual(sig, 'SIGKILL');
        gone = true;
        setImmediate(() => termChild.emit('close', null, sig));
        return true;
      },
    });
    ctrl.abort();
    assert.equal((await run).aborted, true);
    assert.deepEqual(restoredTerm, ['saved-term'], 'restore also when no SIGKILL was needed');
  }

  // A harness that exits by itself restores its own terminal: hm does not touch it
  const fakeChild = new EventEmitter();
  fakeChild.pid = 62002;
  const restored = [];
  const run = runDirectInteractiveSpawn('/usr/local/bin/gemini', [], {
    cwd: os.tmpdir(),
    env: {},
    platform: 'linux',
    spawn: /** @type {any} */ (() => fakeChild),
    captureTermios: () => 'saved',
    restoreTermios: (saved) => restored.push(saved),
    readProcessTable: () => ({ procs: new Map(), childrenByParent: new Map() }),
  });
  setImmediate(() => fakeChild.emit('close', 0, null));
  assert.equal((await run).ok, true);
  assert.deepEqual(restored, []);
});

test('#294 R4-6/R4-7: Ask Agent splits only with session-env evidence and never for a cmd-batch agent', async () => {
  const rexRunner = async () => ({ ok: true, code: 0, stdout: JSON.stringify([{ id: 's1', name: 'main', block_id: 'b1' }]), stderr: '' });
  const binaries = { rex: '/usr/local/bin/rex', tmux: null, herdr: null, wt: null };
  const serverOnly = await detectActiveMux({ env: {}, platform: 'linux', binaries, runner: rexRunner, includeFallback: false });
  assert.equal(serverOnly.active, true, 'a running server stays visible to discovery and `hm ps`');
  assert.equal(serverOnly.inSessionEnv, false);
  assert.equal(shouldUseSplitHandoff(serverOnly, { cmd: '/usr/local/bin/claude' }), false);

  const inSession = await detectActiveMux({
    env: { REX_SESSION: 'main', REX_BLOCK: 'b1' },
    platform: 'linux',
    binaries,
    runner: rexRunner,
    includeFallback: false,
  });
  assert.equal(inSession.inSessionEnv, true);
  assert.equal(shouldUseSplitHandoff(inSession, { cmd: '/usr/local/bin/claude' }), true);
  assert.equal(shouldUseSplitHandoff(inSession, { cmd: 'C:\\npm\\claude.cmd', useCmdBatch: true }), false);
  assert.equal(shouldUseSplitHandoff(inSession, { cmd: 'C:\\npm\\claude.cmd', resolution: 'cmd-batch' }), false);
  assert.equal(shouldUseSplitHandoff(null, null), false);

  // TUI: a server-only detection goes to the full-screen handoff, not to a split
  const tty = makeFakeTty(100, 30);
  let splitCalled = false;
  let fullscreenCalled = false;
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: makeBaseTuiServices(
      [
        {
          id: 'claude',
          name: 'Claude Code',
          vendor: 'Anthropic',
          category: 'CLI Agent',
          installed: true,
          inPath: true,
          installedVersion: '2.1.0',
          latestVersion: '2.1.0',
          updateStatus: 'up-to-date',
          source: 'native',
          activePath: process.execPath,
          commands: ['claude'],
          duplicates: [],
        },
      ],
      {
        copyToClipboardAsync: async () => true,
        detectActiveMux: async () => serverOnly,
        openSplitHandoff: async () => {
          splitCalled = true;
          return { ok: true, backend: 'rex' };
        },
        startInteractiveHandoff: () => {
          fullscreenCalled = true;
          return { promise: Promise.resolve({ error: null, status: 0, signal: null }), terminate: () => {}, isActive: () => false };
        },
      }
    ),
  });
  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    ctl.state.textModal = { title: 'Doctor Output', lines: ['[WARN] PATH issue'], scrollOffset: 0 };
    tty.stdin.write('a');
    await waitUntil(() => Boolean(ctl.state.actionMenu), 10000, 15, 'troubleshoot picker');
    tty.stdin.write('\r');
    await waitUntil(() => fullscreenCalled, 10000, 15, 'full-screen handoff');
    assert.equal(splitCalled, false, 'a server-only mux must not get the split');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#294 R4-8: a WSL lookup skips inherited Windows /mnt/<drive> PATH entries', () => {
  const fsStub = makeLookupFs(
    { '/': null, '/mnt': null, '/mnt/c': null, '/mnt/c/Users': null, '/mnt/c/Users/u': null, '/mnt/c/Users/u/bin': null, '/usr': null, '/usr/bin': null },
    ['/mnt/c/Users/u/bin/claude', '/usr/bin/claude', '/mnt/c/Users/u/bin/only-win']
  );
  const base = { platform: 'linux', cwd: '/work', processCwd: '/work', fs: fsStub };
  const PATH = '/mnt/c/Users/u/bin:/usr/bin';
  assert.equal(resolveMuxBinary('claude', { ...base, env: { PATH, HOME: '/home/u', WSL_DISTRO_NAME: 'Ubuntu' } }), '/usr/bin/claude');
  assert.equal(resolveMuxBinary('only-win', { ...base, env: { PATH, HOME: '/home/u', WSL_INTEROP: '/run/WSL/1_interop' } }), null);
  // The child PATH drops the same entries
  assert.equal(
    buildSafeMuxEnv({ ...base, env: { PATH, HOME: '/home/u', WSL_DISTRO_NAME: 'Ubuntu' } }).PATH,
    '/usr/bin'
  );
  // Control: outside WSL, `/mnt/c` is an ordinary directory
  assert.equal(resolveMuxBinary('claude', { ...base, isWsl: false, env: { PATH, HOME: '/home/u' } }), '/mnt/c/Users/u/bin/claude');
});

test('#294 R4-9: an adapter validation error becomes a failed launch result with valid --json output', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r4-style-294-'));
  const priorExitCode = process.exitCode;
  try {
    const styleDir = path.join(tmpDir, 'a#[b');
    fs.mkdirSync(styleDir);
    const deps = {
      env: { TMUX: '/tmp/tmux-1000/default,1,0' },
      platform: 'linux',
      binaries: { codex: '/usr/local/bin/codex', tmux: '/usr/bin/tmux', rex: null, herdr: null, wt: null },
      detectActiveMux: async () => ({
        active: true,
        backend: 'tmux',
        binary: '/usr/bin/tmux',
        inSessionEnv: true,
        supportsSplitHandoff: true,
        supportsLivePanes: true,
        detected: [],
      }),
      skipHostScan: true,
    };
    const chunks = [];
    const payload = await cmdLaunch(createCliContext(parseCliArgs(['launch', 'codex', '--cwd', styleDir, '--dry-run', '--json'])), {
      ...deps,
      writeStdout: (s) => chunks.push(s),
    });
    const parsed = JSON.parse(chunks.join('\n'));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.backend, 'tmux');
    assert.match(parsed.error, /#\[/);
    assert.equal(payload.ok, false);
    assert.equal(process.exitCode, 1);

    // Without `--json` the same failure is a structured CliError
    await assert.rejects(
      cmdLaunch(createCliContext(parseCliArgs(['launch', 'codex', '--cwd', styleDir, '--dry-run'])), { ...deps, writeStdout: () => {} }),
      (err) => /** @type {any} */ (err)?.code === 'LAUNCH_FAILED' && /#\[/.test(String(/** @type {any} */ (err)?.message))
    );
  } finally {
    process.exitCode = priorExitCode;
    rmTemp(tmpDir);
  }
});

test('#294 R4-10: `l` on an installed Agent TUI entry launches it', async () => {
  const tty = makeFakeTty(100, 30);
  let launched = null;
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1', PATH: '' },
    services: makeBaseTuiServices(
      [
        {
          id: 'herdr',
          name: 'Herdr',
          vendor: 'Herdr',
          category: 'Agent TUI',
          installed: true,
          inPath: true,
          installedVersion: '0.9.5',
          latestVersion: '0.9.5',
          updateStatus: 'up-to-date',
          source: 'native',
          activePath: process.execPath,
          commands: ['hm-test-no-such-herdr-294'],
          duplicates: [],
        },
      ],
      {
        detectActiveMux: async () => ({
          active: true,
          backend: 'tmux',
          binary: '/usr/bin/tmux',
          inSessionEnv: true,
          supportsSplitHandoff: true,
          supportsLivePanes: true,
          detected: [],
        }),
        launchInMux: async (cmd, args, opts) => {
          launched = { cmd, mode: opts.mode };
          return { ok: true, backend: 'tmux', mode: opts.mode };
        },
      }
    ),
  });
  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.stdin.write('l');
    await waitUntil(() => launched !== null, 10000, 15, 'Agent TUI launch');
    assert.ok(!/cannot be launched directly/.test(stripAnsi(tty.getOut())));
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#294 R5: exact checkout paths, and a checkout-filtered PATH for the mux probe itself', { skip: IS_WIN_HOST }, async () => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r5-294-')));
  try {
    // A checkout whose name ends in a space: trimming names a different directory
    const repo = path.join(tmpDir, 'repo ');
    const binDir = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'tmux'), '#!/bin/sh\n', { mode: 0o755 });
    const lookup = { platform: process.platform, isWsl: false, env: { PATH: binDir, HOME: '/nonexistent-home-294' }, cwd: repo, processCwd: repo };
    assert.equal(resolveMuxBinary('tmux', lookup), null, 'a binary in a checkout whose name ends in a space must be excluded');
    assert.equal(validateSafeCwd(repo), repo, 'the launch directory keeps its exact name');
    assert.equal(parseCliArgs(['launch', 'codex', `--cwd=${repo}`]).cliCwd, repo, '`--cwd=value` keeps a trailing space');

    // Direct launch (no mux): the harness PATH has no entry of that checkout
    let directEnv = null;
    await cmdLaunch(createCliContext(parseCliArgs(['launch', 'codex', '--cwd', repo])), {
      env: { PATH: `${binDir}:/usr/bin:/bin`, HOME: '/nonexistent-home-294' },
      processCwd: repo,
      binaries: { codex: '/usr/local/bin/codex', rex: null, tmux: null, herdr: null, wt: null },
      detectActiveMux: async () => ({ active: false, backend: null, detected: [] }),
      skipHostScan: true,
      writeStdout: () => {},
      spawnDirect: async (_cmd, _args, spawnOpts) => {
        directEnv = spawnOpts.env;
        return { ok: true };
      },
    });
    assert.equal(directEnv.PATH, '/usr/bin:/bin');

    // The probe child gets the filtered PATH, with the same checkout roots as the lookup
    const probeEnv = { PATH: `${binDir}:relative/bin:/usr/bin:/bin`, HOME: '/nonexistent-home-294', KEEP: '1' };
    let seenEnv = null;
    await runMuxCommand('/usr/local/bin/rex', ['ls'], {
      env: probeEnv,
      excludeCwd: repo,
      processCwd: repo,
      runner: async (_cmd, _args, runOpts) => {
        seenEnv = runOpts.env;
        return { ok: true, code: 0, stdout: '', stderr: '' };
      },
    });
    assert.equal(seenEnv.PATH, '/usr/bin:/bin');
    assert.equal(seenEnv.KEEP, '1');
    assert.equal(probeEnv.PATH.startsWith(binDir), true, 'the caller environment is not changed');

    // detectActiveMux passes its checkout roots to the probes
    const probePaths = [];
    await detectActiveMux({
      env: probeEnv,
      cwd: repo,
      processCwd: repo,
      binaries: { rex: '/usr/local/bin/rex', herdr: '/usr/local/bin/herdr', tmux: null, wt: null },
      includeFallback: false,
      runner: async (_cmd, _args, runOpts) => {
        probePaths.push(runOpts.env.PATH);
        return { ok: false, code: 1, stdout: '', stderr: '' };
      },
    });
    assert.ok(probePaths.length >= 2);
    assert.ok(probePaths.every((p) => p === '/usr/bin:/bin'), 'no probe may inherit a checkout PATH entry');

    // Windows: same filter on the `Path` variable
    const winEnv = buildSafeMuxEnv({
      platform: 'win32',
      env: { Path: 'C:\\work\\repo\\node_modules\\.bin;.;C:\\Windows\\System32', USERPROFILE: 'C:\\Users\\u' },
      cwd: 'C:\\work\\repo',
      processCwd: 'C:\\work\\repo',
      fs: { statSync: () => { throw new Error('ENOENT'); }, lstatSync: () => { throw new Error('ENOENT'); }, realpathSync: (p) => p },
    });
    assert.equal(winEnv.Path, 'C:\\Windows\\System32');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#294 R5: HOME that points at the workspace keeps the checkout exclusion', { skip: IS_WIN_HOST }, () => {
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r5-home-294-')));
  try {
    const repo = path.join(tmpDir, 'repo');
    const binDir = path.join(repo, 'node_modules', '.bin');
    fs.mkdirSync(path.join(repo, '.git'), { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'herdr'), '#!/bin/sh\n', { mode: 0o755 });
    const lookup = { platform: process.platform, isWsl: false, env: { PATH: binDir, HOME: repo }, cwd: repo, processCwd: repo };
    // CI sets HOME to the checkout: `$HOME` alone gives no home-directory exemption
    assert.equal(resolveMuxBinary('herdr', lookup), null);
    assert.equal(resolveMuxBinary('herdr', { ...lookup, cwd: path.join(repo, 'node_modules'), processCwd: path.join(repo, 'node_modules') }), null);
    // The account home with a dotfiles repo keeps its exemption (`~/.local/bin` stays usable)
    assert.equal(resolveMuxBinary('herdr', { ...lookup, accountHome: repo }), path.join(binDir, 'herdr'));
  } finally {
    rmTemp(tmpDir);
  }
});

test('#294 R5: herdr peek reads unwrapped rows and discards the leading logical line', async () => {
  const calls = [];
  const res = await peekMuxPane('herdr', 'w1:p7', {
    lines: 20,
    binaries: { herdr: '/usr/local/bin/herdr' },
    runner: async (_cmd, args) => {
      calls.push(args);
      return { ok: true, code: 0, stdout: 'WRAPPEDSECRETTAIL\nReady for prompt.\n', stderr: '' };
    },
  });
  assert.equal(res.ok, true);
  assert.deepEqual(calls[0], ['pane', 'read', '--source', 'recent-unwrapped', '--lines', '20', 'w1:p7']);
  assert.ok(!res.text.includes('WRAPPEDSECRETTAIL'));
  assert.ok(res.text.includes('Ready for prompt.'));
});

test('#294 R5: a cut capture that starts with a PEM header redacts the key body, and every enclosing checkout is excluded', { skip: IS_WIN_HOST }, async () => {
  const pemHead = ['-----BEGIN OPENSSH PRIVATE KEY-----', 'b3BlbnNzaC1rZXktdjEAAAAABG5vbmUAAAAEbm9uZQAAAAAAAAAB', 'QyNTUxOQAAACDsecretbodysecretbodysecretbodyAAAA', 'Ready for prompt.'].join('\n');
  for (const backend of /** @type {const} */ (['tmux', 'herdr'])) {
    const res = await peekMuxPane(backend, backend === 'tmux' ? '%1' : 'w1:p7', {
      lines: 20,
      binaries: { tmux: '/usr/bin/tmux', herdr: '/usr/local/bin/herdr' },
      runner: async () => ({ ok: true, code: 0, stdout: `${pemHead}\n`, stderr: '' }),
    });
    assert.equal(res.ok, true);
    assert.ok(!res.text.includes('b3BlbnNzaC1rZXk'), `${backend} must redact the key body after a header on the first line`);
    assert.ok(!res.text.includes('secretbody'), `${backend} must redact every key body line`);
  }

  // Submodule: the parent checkout is excluded too
  const tmpDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-r5-sub-294-')));
  try {
    const parent = path.join(tmpDir, 'parent');
    const sub = path.join(parent, 'vendor', 'sub');
    const binDir = path.join(parent, 'node_modules', '.bin');
    fs.mkdirSync(path.join(parent, '.git'), { recursive: true });
    fs.mkdirSync(sub, { recursive: true });
    fs.writeFileSync(path.join(sub, '.git'), 'gitdir: ../../.git/modules/sub\n');
    fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'rex'), '#!/bin/sh\n', { mode: 0o755 });
    const excluded = collectExcludedCheckoutDirs({ cwd: sub, processCwd: sub, env: {} }, fs, false);
    assert.ok(excluded.includes(sub) && excluded.includes(parent));
    assert.equal(resolveMuxBinary('rex', { platform: process.platform, isWsl: false, env: { PATH: binDir }, cwd: sub, processCwd: sub }), null);
  } finally {
    rmTemp(tmpDir);
  }
});

// ---------------------------------------------------------------------------
// Review round 6: Ctrl+C belongs to a direct-launched harness, and a multiplexer server that
// does not contain this terminal never takes a launch
// ---------------------------------------------------------------------------

test('#294 R6-1: SIGINT/SIGQUIT during a direct launch never reach hm\'s cancel handler; SIGTERM abort and SIGHUP stop the child', async () => {
  const makeRun = (extra = {}) => {
    const signalTarget = new EventEmitter();
    const cliCancels = [];
    const cliSigint = () => cliCancels.push('SIGINT');
    signalTarget.on('SIGINT', cliSigint);
    const child = /** @type {any} */ (new EventEmitter());
    const kills = [];
    child.kill = (sig) => kills.push(sig);
    let duringSpawn = null;
    const run = runDirectInteractiveSpawn('/usr/local/bin/claude', [], {
      cwd: os.tmpdir(),
      env: {},
      platform: 'linux',
      spawn: /** @type {any} */ (() => {
        duringSpawn = signalTarget.rawListeners('SIGINT').includes(cliSigint);
        return child;
      }),
      signalTarget,
      ...extra,
    });
    return { signalTarget, cliCancels, cliSigint, child, kills, run, wasShieldedAtSpawn: () => duringSpawn === false };
  };

  // Ctrl+C / Ctrl+\ while the harness runs: hm ignores both and the child stays alive
  const a = makeRun();
  await waitUntil(() => a.wasShieldedAtSpawn(), 2000, 5, 'signal shield before spawn');
  assert.equal(a.signalTarget.listenerCount('SIGINT'), 1);
  assert.equal(a.signalTarget.listenerCount('SIGQUIT'), 1);
  a.signalTarget.emit('SIGINT');
  a.signalTarget.emit('SIGINT');
  a.signalTarget.emit('SIGQUIT');
  assert.deepEqual(a.cliCancels, []);
  assert.deepEqual(a.kills, []);
  a.child.emit('close', 0, null);
  const resA = await a.run;
  assert.deepEqual(resA, { ok: true, code: 0, signal: null, aborted: false, error: null });
  // The CLI handler is back, and nothing of the shield stays
  assert.deepEqual(a.signalTarget.rawListeners('SIGINT'), [a.cliSigint]);
  assert.equal(a.signalTarget.listenerCount('SIGQUIT'), 0);
  assert.equal(a.signalTarget.listenerCount('SIGHUP'), 0);
  a.signalTarget.emit('SIGINT');
  assert.deepEqual(a.cliCancels, ['SIGINT']);

  // SIGTERM (the AbortSignal) still stops the child
  const ctrl = new AbortController();
  const b = makeRun({ signal: ctrl.signal });
  await waitUntil(() => b.wasShieldedAtSpawn(), 2000, 5, 'spawn (abort case)');
  b.signalTarget.emit('SIGINT');
  assert.deepEqual(b.kills, []);
  ctrl.abort();
  const resB = await b.run;
  assert.equal(resB.aborted, true);
  assert.deepEqual(b.kills, ['SIGTERM']);
  assert.deepEqual(b.signalTarget.rawListeners('SIGINT'), [b.cliSigint]);

  // SIGHUP (the terminal went away) stops the child too
  const h = makeRun();
  await waitUntil(() => h.wasShieldedAtSpawn(), 2000, 5, 'spawn (SIGHUP case)');
  h.signalTarget.emit('SIGHUP');
  const resH = await h.run;
  assert.equal(resH.aborted, true);
  assert.deepEqual(h.kills, ['SIGTERM']);
  assert.equal(h.signalTarget.listenerCount('SIGHUP'), 0);

  // A spawn that throws also restores the CLI handler
  const signalTarget = new EventEmitter();
  const cliSigint = () => {};
  signalTarget.on('SIGINT', cliSigint);
  const resT = await runDirectInteractiveSpawn('/nope', [], {
    cwd: os.tmpdir(),
    env: {},
    platform: 'linux',
    spawn: /** @type {any} */ (() => {
      throw new Error('ENOENT');
    }),
    signalTarget,
  });
  assert.equal(resT.ok, false);
  assert.deepEqual(signalTarget.rawListeners('SIGINT'), [cliSigint]);
  assert.equal(signalTarget.listenerCount('SIGQUIT'), 0);
});

test('#294 R6-2: a mux server outside this terminal (active, not inSessionEnv) never takes `hm launch` or the TUI `l` key', async () => {
  const serverOnlyMux = {
    active: true,
    backend: 'rex',
    binary: '/usr/local/bin/rex',
    inSessionEnv: false,
    supportsSplitHandoff: true,
    supportsLivePanes: true,
    detected: [{ backend: 'rex', active: true, inSessionEnv: false, binary: '/usr/local/bin/rex' }],
  };
  const baseDeps = (over = {}) => ({
    env: { PATH: '/usr/bin' },
    platform: 'linux',
    binaries: { claude: '/usr/local/bin/claude', tmux: null, rex: '/usr/local/bin/rex', herdr: null, wt: null },
    skipHostScan: true,
    detectActiveMux: async () => serverOnlyMux,
    writeStdout: () => {},
    ...over,
  });

  // CLI: direct spawn on the inherited terminal, never the mux adapter
  let muxCalls = 0;
  let direct = null;
  const payload = await cmdLaunch(createCliContext(parseCliArgs(['launch', 'claude', '--cwd', os.tmpdir()])), baseDeps({
    launchInMux: async () => {
      muxCalls += 1;
      return { ok: true, backend: 'rex', mode: 'split' };
    },
    spawnDirect: async (cmd) => {
      direct = cmd;
      return { ok: true };
    },
  }));
  assert.equal(muxCalls, 0);
  assert.equal(direct, '/usr/local/bin/claude');
  assert.equal(payload.backend, 'direct');
  assert.equal(payload.fallback, true);

  // CLI: an explicit --split is not applied either, and the dry-run says so
  const dry = await cmdLaunch(
    createCliContext(parseCliArgs(['launch', 'claude', '--cwd', os.tmpdir(), '--split', '--dry-run', '--json'])),
    baseDeps({
      launchInMux: async () => {
        muxCalls += 1;
        return { ok: true, backend: 'rex', mode: 'split' };
      },
    })
  );
  assert.equal(muxCalls, 0);
  assert.equal(dry.backend, 'direct');
  assert.equal(dry.mode, 'direct');
  assert.equal(dry.fallback, true);

  // CLI: the same server with inSessionEnv takes the launch
  const inside = await cmdLaunch(
    createCliContext(parseCliArgs(['launch', 'claude', '--cwd', os.tmpdir(), '--dry-run', '--json'])),
    baseDeps({
      detectActiveMux: async () => ({ ...serverOnlyMux, inSessionEnv: true }),
      launchInMux: async (cmd, _args, opts) => {
        muxCalls += 1;
        return { ok: true, backend: 'rex', mode: opts.mode, dryRun: true, argv: [cmd], steps: [[cmd]] };
      },
    })
  );
  assert.equal(muxCalls, 1);
  assert.equal(inside.backend, 'rex');
  assert.equal(inside.mode, 'split');

  // TUI: `l` shows the shell hint and does not split
  const tty = makeFakeTty(100, 30);
  let tuiMuxCalls = 0;
  let probes = 0;
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: makeBaseTuiServices(
      [
        {
          id: 'claude',
          name: 'Claude Code',
          vendor: 'Anthropic',
          category: 'CLI Agent',
          installed: true,
          inPath: true,
          installedVersion: '2.1.0',
          latestVersion: '2.1.0',
          updateStatus: 'up-to-date',
          source: 'native',
          activePath: process.execPath,
          commands: ['claude'],
          duplicates: [],
        },
      ],
      {
        detectActiveMux: async () => {
          probes += 1;
          return serverOnlyMux;
        },
        launchInMux: async () => {
          tuiMuxCalls += 1;
          return { ok: true, backend: 'rex', mode: 'split' };
        },
      }
    ),
  });
  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.stdin.write('l');
    await waitUntil(() => /hm launch claude/.test(String(ctl.state.statusMessage || '')), 10000, 15, 'TUI l key shell hint');
    assert.ok(probes >= 1);
    assert.equal(tuiMuxCalls, 0);
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});
