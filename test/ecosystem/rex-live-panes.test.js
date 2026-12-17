import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { DEFAULT_CONFIG } from '../../src/config.js';
import { parseCliArgs, createCliContext } from '../../src/cli/shared.js';
import { cmdPs } from '../../src/cli/status.js';
import { scanRunningProcesses } from '../../src/processes.js';
import { runTui } from '../../src/tui.js';
import { getTopActiveModal } from '../../src/tui/state.js';
import { stripAnsi } from '../../src/ansi.js';
import { listRexPanes, focusRexPane, peekRexPane } from '../../src/mux/rex.js';
import { detectActiveMux, listLiveMuxPanes, focusMuxPane, peekMuxPane, joinProcessesWithMuxPanes } from '../../src/mux/index.js';

// Sanitized captured Rex 1.0.2-preview.3 (API revision 41) CLI outputs:
// - `rex --autostart=false ls --json`
// - `rex --autostart=false block ls -s <session_id> --json`
// - `rex --autostart=false api call -s <session_id> block.method '{"block_id":"<id>","method":"process"}'`
const SESS_WORK = 'session:019c1000-0000-7000-8000-000000000001';
const SESS_BG = 'session:019c1000-0000-7000-8000-000000000002';
const SESS_UNLABELED = 'session:019c1000-0000-7000-8000-000000000003';
const HOST_ID = '019c1000-0000-7000-8000-0000000000aa';

const BLK_CLAUDE = 'block:019c1000-0000-7000-8000-000000000101';
const BLK_CODEX = 'block:019c1000-0000-7000-8000-000000000102';
const BLK_SHELL_IDLE = 'block:019c1000-0000-7000-8000-000000000103';
const BLK_FS_NON_TERM = 'block:019c1000-0000-7000-8000-000000000104';
const BLK_GEMINI_DIRECT = 'block:019c1000-0000-7000-8000-000000000201';

const WIN_1 = 'window:019c1000-0000-7000-8000-000000000301';
const WIN_2 = 'window:019c1000-0000-7000-8000-000000000302';
const LAYER_1 = 'layer:019c1000-0000-7000-8000-000000000401';
const LAYER_2 = 'layer:019c1000-0000-7000-8000-000000000402';

const REX_102_SESSIONS = {
  sessions: [
    { session_id: SESS_WORK, label: 'work' },
    { session_id: SESS_BG, label: 'agents' },
  ],
};

const REX_102_BLOCKS_BY_SESSION = {
  [SESS_WORK]: {
    blocks: [
      {
        block_id: BLK_CLAUDE,
        label: 'shell',
        creator_name: 'com.superlogical.terminal',
        flavor: 'com.superlogical.terminal.shell',
        host_id: HOST_ID,
        placement: 'placed',
        window_id: WIN_1,
        layer_id: LAYER_1,
      },
      {
        block_id: BLK_SHELL_IDLE,
        label: 'shell',
        creator_name: 'com.superlogical.terminal',
        flavor: 'com.superlogical.terminal.shell',
        host_id: HOST_ID,
        placement: 'placed',
        window_id: WIN_1,
        layer_id: LAYER_1,
      },
      {
        block_id: BLK_FS_NON_TERM,
        label: 'fs',
        creator_name: 'com.superlogical.fs',
        flavor: 'com.superlogical.fs.default',
        host_id: HOST_ID,
        placement: 'detached',
      },
    ],
  },
  [SESS_BG]: {
    blocks: [
      {
        block_id: BLK_CODEX,
        label: 'codex-pane',
        creator_name: 'com.superlogical.terminal',
        flavor: 'com.superlogical.terminal.shell',
        host_id: HOST_ID,
        placement: 'placed',
        window_id: WIN_2,
        layer_id: LAYER_2,
      },
      {
        block_id: BLK_GEMINI_DIRECT,
        label: 'gemini',
        creator_name: 'com.superlogical.terminal',
        flavor: 'com.superlogical.terminal.shell',
        host_id: HOST_ID,
        placement: 'placed',
        window_id: WIN_2,
        layer_id: LAYER_2,
      },
    ],
  },
};

const REX_102_PROCESS_BY_BLOCK = {
  [BLK_CLAUDE]: {
    child: { pid: 4100, name: 'zsh', argv0: '-zsh', cwd: '/home/dev/workspace' },
    foreground: { pid: 4210, name: 'claude', argv0: 'claude', cwd: '/home/dev/workspace/app' },
    ancestors: [{ pid: 4100, name: 'zsh' }],
  },
  [BLK_SHELL_IDLE]: {
    child: { pid: 4105, name: 'zsh', argv0: '-zsh', cwd: '/home/dev/workspace' },
    foreground: null,
  },
  [BLK_CODEX]: {
    child: { pid: 5500, name: 'pwsh.exe', argv0: 'pwsh.exe', cwd: 'C:\\src\\project' },
    foreground: { pid: 5511, name: 'codex.exe', argv0: 'C:\\Tools\\codex.exe', cwd: 'C:\\src\\project' },
    ancestors: [{ pid: 5500, name: 'pwsh.exe' }],
  },
  // Direct `--shell=none` block where foreground is null and the tracked harness is `child`
  [BLK_GEMINI_DIRECT]: {
    child: { pid: 6622, name: 'node.exe', argv0: 'gemini', cwd: 'C:\\src\\docs' },
    foreground: null,
  },
};

function makeRex102Runner(overrides = {}) {
  const calls = [];
  const runner = async (cmd, args, runOpts) => {
    assert.equal(runOpts.shell, false, 'Every rex command must run with shell: false');
    calls.push([cmd, ...args]);

    if (typeof overrides.onCall === 'function') {
      const custom = await overrides.onCall(cmd, args, runOpts);
      if (custom !== undefined) return custom;
    }

    // Real Rex 1.0.2 rejects `block ls --all --json`
    if (args[1] === 'block' && args[2] === 'ls' && args.includes('--all') && args.includes('--json')) {
      return {
        ok: false,
        code: 1,
        stdout: '',
        stderr: 'Error: rex block ls --json requires one session. Pass -s SESSION\n',
      };
    }

    if (args[0] === '--autostart=false' && args[1] === 'ls' && args[2] === '--json') {
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify(overrides.sessions ?? REX_102_SESSIONS),
        stderr: '',
      };
    }

    if (args[0] === '--autostart=false' && args[1] === 'block' && args[2] === 'ls' && args[3] === '-s' && args[5] === '--json') {
      const sid = args[4];
      const map = overrides.blocksBySession ?? REX_102_BLOCKS_BY_SESSION;
      if (Object.hasOwn(map, sid)) {
        const entry = map[sid];
        if (entry instanceof Error) {
          return { ok: false, code: 1, stdout: '', stderr: entry.message };
        }
        return { ok: true, code: 0, stdout: JSON.stringify(entry), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: `Error: session_not_found: ${sid}\n` };
    }

    if (args[0] === '--autostart=false' && args[1] === 'api' && args[2] === 'call' && args[3] === '-s' && args[5] === 'block.method') {
      const payload = JSON.parse(args[6]);
      assert.ok(
        payload.method === 'process' || payload.method === 'program_status',
        `Unexpected block.method: ${payload.method}`
      );
      if (payload.method === 'program_status') {
        const statusMap = overrides.programStatusByBlock ?? {};
        if (Object.hasOwn(statusMap, payload.block_id)) {
          const entry = statusMap[payload.block_id];
          if (entry instanceof Error) {
            return { ok: false, code: 1, stdout: '', stderr: entry.message };
          }
          return { ok: true, code: 0, stdout: JSON.stringify(entry), stderr: '' };
        }
        return { ok: true, code: 0, stdout: JSON.stringify({ records: [] }), stderr: '' };
      }
      const map = overrides.processByBlock ?? REX_102_PROCESS_BY_BLOCK;
      if (Object.hasOwn(map, payload.block_id)) {
        const entry = map[payload.block_id];
        if (entry instanceof Error) {
          return { ok: false, code: 1, stdout: '', stderr: entry.message };
        }
        return { ok: true, code: 0, stdout: JSON.stringify(entry), stderr: '' };
      }
      return { ok: false, code: 1, stdout: '', stderr: `Error: not_found: ${payload.block_id}\n` };
    }

    if (args[0] === '--autostart=false' && args[1] === 'focus') {
      return { ok: true, code: 0, stdout: '', stderr: '' };
    }

    if (args[0] === '--autostart=false' && args[1] === 'capture') {
      return {
        ok: true,
        code: 0,
        stdout: overrides.captureStdout ?? 'Prompt ready.\n',
        stderr: '',
      };
    }

    return { ok: false, code: 1, stdout: '', stderr: `Unexpected rex args: ${args.join(' ')}` };
  };
  return { calls, runner };
}

function makeFakeTty(columns = 100, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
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

test('#1077 AC1/AC4/AC5: Rex 1.0.2 discovery lists terminal blocks with session label, PID, command, cwd and feeds hm ps --json without starting server', async () => {
  const { calls, runner } = makeRex102Runner();
  const procInfo = await scanRunningProcesses({
    platform: 'win32',
    harnesses: [
      { id: 'claude', name: 'Claude Code', commands: ['claude'] },
      { id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] },
      { id: 'gemini', name: 'Gemini CLI', commands: ['gemini'] },
    ],
    desktopApps: [],
    rawProcesses: [
      { name: 'claude', lower: 'claude', pid: 4210, ramBytes: 180 * 1024 * 1024 },
      { name: 'codex.exe', lower: 'codex.exe', pid: 5511, ramBytes: 95 * 1024 * 1024 },
      { name: 'node.exe', lower: 'node.exe', pid: 6622, ramBytes: 70 * 1024 * 1024, harnessId: 'gemini' },
    ],
  });
  // Ensure gemini PID 6622 is indexed under gemini (simulating command-line matched node harness)
  procInfo.pidsByHarness.set('gemini', [6622]);
  procInfo.byHarness.set('gemini', { running: true, pidCount: 1, ramBytes: 70 * 1024 * 1024 });
  procInfo.activeProcesses.push({ name: 'gemini', harnessId: 'gemini', pidCount: 1, pids: [6622], ramBytes: 70 * 1024 * 1024 });

  const muxRes = await listLiveMuxPanes({
    env: {},
    binaries: { tmux: null, herdr: null, rex: 'C:\\Program Files\\Rex Server\\rex.exe', wt: null },
    runner,
  });

  assert.equal(muxRes.ok, true);
  assert.deepEqual(muxRes.backends, ['rex']);
  // 4 terminal blocks (non-terminal com.superlogical.fs block must be skipped)
  assert.equal(muxRes.panes.length, 4);

  // Every single rex invocation passes --autostart=false first and NEVER passes --all to block ls
  assert.ok(calls.length > 0);
  for (const call of calls) {
    assert.equal(call[1], '--autostart=false', `Discovery call must pass --autostart=false: ${call.join(' ')}`);
    assert.ok(!call.includes('--all'), `Must never run rejected block ls --all --json: ${call.join(' ')}`);
  }
  // Non-terminal block must never be queried via block.method
  assert.ok(
    !calls.some((c) => c.some((arg) => arg.includes(BLK_FS_NON_TERM))),
    'Non-terminal block must not be probed for process info'
  );

  const claudePane = muxRes.panes.find((p) => p.paneId === BLK_CLAUDE);
  assert.equal(claudePane.session, 'work');
  assert.equal(claudePane.sessionId, SESS_WORK);
  assert.equal(claudePane.pid, 4210);
  assert.equal(claudePane.command, 'claude');
  assert.equal(claudePane.cwd, '/home/dev/workspace/app');
  assert.equal(claudePane.label, `work:shell (${BLK_CLAUDE})`);

  const codexPane = muxRes.panes.find((p) => p.paneId === BLK_CODEX);
  assert.equal(codexPane.session, 'agents');
  assert.equal(codexPane.sessionId, SESS_BG);
  assert.equal(codexPane.pid, 5511);
  assert.equal(codexPane.command, 'codex.exe');
  assert.equal(codexPane.cwd, 'C:\\src\\project');

  // Direct `--shell=none` block falls back from null `foreground` to `child` (and prefers argv0 over generic node.exe)
  const geminiPane = muxRes.panes.find((p) => p.paneId === BLK_GEMINI_DIRECT);
  assert.equal(geminiPane.session, 'agents');
  assert.equal(geminiPane.pid, 6622);
  assert.equal(geminiPane.command, 'gemini');
  assert.equal(geminiPane.cwd, 'C:\\src\\docs');

  // End-to-end `hm ps --json` includes matched Rex blocks with session label and PID
  const origLog = console.log;
  const psLogs = [];
  console.log = (...a) => psLogs.push(a.join(' '));
  try {
    await cmdPs(createCliContext(parseCliArgs(['ps', '--json'])), {
      scanRunningProcesses: async () => procInfo,
      listLiveMuxPanes: async () => muxRes,
    });
  } finally {
    console.log = origLog;
  }

  const psJson = JSON.parse(psLogs.join('\n'));
  assert.equal(psJson.mux.backend, 'rex');
  assert.deepEqual(psJson.mux.backends, ['rex']);
  assert.equal(psJson.mux.panes.length, 3, 'Idle zsh pane must not match tracked harnesses');
  const psClaude = psJson.mux.panes.find((p) => p.paneId === BLK_CLAUDE);
  const psCodex = psJson.mux.panes.find((p) => p.paneId === BLK_CODEX);
  const psGemini = psJson.mux.panes.find((p) => p.paneId === BLK_GEMINI_DIRECT);
  assert.equal(psClaude.session, 'work');
  assert.equal(psClaude.pid, 4210);
  assert.equal(psCodex.session, 'agents');
  assert.equal(psCodex.pid, 5511);
  assert.equal(psGemini.session, 'agents');
  assert.equal(psGemini.pid, 6622);

  const codexProcRow = psJson.activeProcesses.find((p) => p.name === 'codex.exe');
  assert.equal(codexProcRow.muxPanes[0].paneId, BLK_CODEX);
  assert.equal(codexProcRow.muxPanes[0].session, 'agents');
  assert.equal(codexProcRow.muxPanes[0].pid, 5511);
});

test('#1077 AC2: Jump and peek work on listed Rex 1.0.2 panes (with sessionId, direct block:<uuid>, redaction, and TUI M modal)', async () => {
  const secretToken = ['sk', 'ant', 'api03', 'SyntheticRex102SecretValue1234567890'].join('-');
  const fakeHome = '/home/dev-example';
  const captureOut = `Working in ${fakeHome}/src/app\nANTHROPIC_API_KEY=${secretToken}\nCodex ready.\n`;
  const { calls, runner } = makeRex102Runner({ captureStdout: captureOut });

  const listed = await listRexPanes({
    binary: '/usr/local/bin/rex',
    runner,
  });
  assert.equal(listed.ok, true);
  const target = listed.panes.find((p) => p.paneId === BLK_CODEX);
  assert.ok(target);

  // 1. Focus with explicit sessionId from listed pane
  const focusWithSess = await focusMuxPane('rex', target.paneId, {
    sessionId: target.sessionId,
    binaries: { rex: '/usr/local/bin/rex' },
    runner,
  });
  assert.equal(focusWithSess.ok, true);
  assert.deepEqual(focusWithSess.argv, ['/usr/local/bin/rex', '--autostart=false', 'focus', '-s', SESS_BG, BLK_CODEX]);

  // 2. Focus with full `block:<uuid>` and no sessionId still targets the owning session via `-s block:<uuid>`
  const focusBlockOnly = await focusRexPane(target.paneId, {
    binary: '/usr/local/bin/rex',
    runner,
  });
  assert.equal(focusBlockOnly.ok, true);
  assert.deepEqual(focusBlockOnly.argv, ['/usr/local/bin/rex', '--autostart=false', 'focus', '-s', BLK_CODEX, BLK_CODEX]);

  // 3. Peek with explicit sessionId redacts secrets and home path
  const peekWithSess = await peekMuxPane('rex', target.paneId, {
    sessionId: target.sessionId,
    homeDir: fakeHome,
    lines: 40,
    binaries: { rex: '/usr/local/bin/rex' },
    runner,
  });
  assert.equal(peekWithSess.ok, true);
  assert.equal(peekWithSess.redacted, true);
  assert.deepEqual(peekWithSess.argv, [
    '/usr/local/bin/rex',
    '--autostart=false',
    'capture',
    '-s',
    SESS_BG,
    '--unwrap',
    '--block',
    BLK_CODEX,
  ]);
  assert.ok(!peekWithSess.text.includes(secretToken));
  assert.ok(!peekWithSess.text.includes(fakeHome));
  assert.ok(peekWithSess.text.includes('[REDACTED]'));
  assert.ok(peekWithSess.text.includes('Codex ready.'));

  // 4. Peek with full `block:<uuid>` and no sessionId still passes `-s block:<uuid>`
  const peekBlockOnly = await peekRexPane(target.paneId, {
    homeDir: fakeHome,
    binary: '/usr/local/bin/rex',
    runner,
  });
  assert.equal(peekBlockOnly.ok, true);
  assert.deepEqual(peekBlockOnly.argv, [
    '/usr/local/bin/rex',
    '--autostart=false',
    'capture',
    '-s',
    BLK_CODEX,
    '--unwrap',
    '--block',
    BLK_CODEX,
  ]);

  // 5. Rejects unsafe sessionId option injection
  await assert.rejects(() => focusRexPane(BLK_CODEX, { sessionId: '--evil', binary: '/usr/local/bin/rex', runner }));
  await assert.rejects(() => peekRexPane(BLK_CODEX, { sessionId: '-x', binary: '/usr/local/bin/rex', runner }));

  // 6. TUI M modal forwards `sessionId` for Rex jump ('f') and peek ('p')
  const procInfo = await scanRunningProcesses({
    platform: 'linux',
    harnesses: [{ id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] }],
    desktopApps: [],
    rawProcesses: [{ name: 'codex', lower: 'codex', pid: 5511, ramBytes: 95 * 1024 * 1024 }],
  });
  const tuiCalls = [];
  const tty = makeFakeTty(100, 30);
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }),
      saveConfig: () => {},
      saveConfigSafe: () => ({ ok: true }),
      replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({}),
      resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }),
      attachDiskFootprints: () => {},
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => procInfo,
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => null,
      refreshRemoteRegistry: async () => ({ ok: false, error: 'offline' }),
      listLiveMuxPanes: async () => ({ ok: true, backend: 'rex', backends: ['rex'], panes: [target], error: null }),
      focusMuxPane: async (backend, paneId, opts) => {
        tuiCalls.push({ kind: 'focus', backend, paneId, sessionId: opts?.sessionId });
        return focusMuxPane(backend, paneId, { ...opts, binaries: { rex: '/usr/local/bin/rex' }, runner });
      },
      peekMuxPane: async (backend, paneId, opts) => {
        tuiCalls.push({ kind: 'peek', backend, paneId, sessionId: opts?.sessionId });
        return peekMuxPane(backend, paneId, { ...opts, homeDir: fakeHome, binaries: { rex: '/usr/local/bin/rex' }, runner });
      },
    },
  });

  try {
    await waitUntil(() => !ctl.state.loading, 10000, 15, 'initial load');
    tty.stdin.write('M');
    await waitUntil(() => ctl.state.psModal === true && ctl.state.muxPanes.length === 1, 10000, 15, 'M modal rex pane');

    tty.stdin.write('f');
    await waitUntil(() => tuiCalls.some((c) => c.kind === 'focus'), 10000, 15, 'TUI focus rex pane');
    assert.deepEqual(tuiCalls.find((c) => c.kind === 'focus'), {
      kind: 'focus',
      backend: 'rex',
      paneId: BLK_CODEX,
      sessionId: SESS_BG,
    });

    tty.clearOut();
    tty.stdin.write('p');
    await waitUntil(() => getTopActiveModal(ctl.state) === 'text', 10000, 15, 'TUI peek rex pane');
    assert.deepEqual(tuiCalls.find((c) => c.kind === 'peek'), {
      kind: 'peek',
      backend: 'rex',
      paneId: BLK_CODEX,
      sessionId: SESS_BG,
    });
    const rendered = stripAnsi(tty.getOut());
    assert.ok(rendered.includes('Codex ready.'));
    assert.ok(!rendered.includes(secretToken));
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }

  // Every call made during focus/peek also kept `--autostart=false`
  assert.ok(calls.every((c) => c[1] === '--autostart=false'));
});

test('#1077 AC3: A session or block closing mid-scan does not drop panes from surviving sessions or blocks', async () => {
  // Case A: SESS_BG closes between `ls` and `block ls`; SESS_WORK survives
  const { runner: closedSessionRunner } = makeRex102Runner({
    blocksBySession: {
      [SESS_WORK]: REX_102_BLOCKS_BY_SESSION[SESS_WORK],
      [SESS_BG]: new Error(`Error: session_not_found: ${SESS_BG}`),
    },
  });
  const resA = await listRexPanes({ binary: '/usr/local/bin/rex', runner: closedSessionRunner });
  assert.equal(resA.ok, true);
  assert.deepEqual(
    resA.panes.map((p) => p.paneId),
    [BLK_CLAUDE, BLK_SHELL_IDLE]
  );
  assert.equal(resA.panes[0].session, 'work');
  assert.equal(resA.panes[0].pid, 4210);

  // Case B: BLK_SHELL_IDLE and BLK_GEMINI_DIRECT close between `block ls` and `block.method process`; other blocks survive
  const { runner: closedBlockRunner } = makeRex102Runner({
    processByBlock: {
      [BLK_CLAUDE]: REX_102_PROCESS_BY_BLOCK[BLK_CLAUDE],
      [BLK_SHELL_IDLE]: new Error(`Error: not_found: ${BLK_SHELL_IDLE}`),
      [BLK_CODEX]: REX_102_PROCESS_BY_BLOCK[BLK_CODEX],
      [BLK_GEMINI_DIRECT]: new Error(`Error: not_found: ${BLK_GEMINI_DIRECT}`),
    },
  });
  const resB = await listRexPanes({ binary: '/usr/local/bin/rex', runner: closedBlockRunner });
  assert.equal(resB.ok, true);
  assert.deepEqual(
    resB.panes.map((p) => p.paneId),
    [BLK_CLAUDE, BLK_CODEX]
  );
  assert.equal(resB.panes[0].session, 'work');
  assert.equal(resB.panes[1].session, 'agents');
});

test('#1077 AC4: Discovery never starts a Rex server when server is stopped or has zero sessions', async () => {
  // Case A: server stopped -> ls --json fails, no follow-up calls, every probe passes --autostart=false
  const stoppedCalls = [];
  const stoppedRunner = async (cmd, args, runOpts) => {
    assert.equal(runOpts.shell, false);
    stoppedCalls.push([cmd, ...args]);
    return { ok: false, code: 1, stdout: '', stderr: 'Error: server is not running (autostart disabled)\n' };
  };

  const detected = await detectActiveMux({
    env: {},
    binaries: { tmux: null, herdr: null, rex: '/usr/local/bin/rex', wt: null },
    includeFallback: false,
    runner: stoppedRunner,
  });
  assert.equal(detected.active, false);
  assert.equal(stoppedCalls.length, 1);
  assert.deepEqual(stoppedCalls[0], ['/usr/local/bin/rex', '--autostart=false', 'ls', '--json']);

  const listed = await listRexPanes({ binary: '/usr/local/bin/rex', runner: stoppedRunner });
  assert.equal(listed.ok, false);
  assert.deepEqual(listed.panes, []);
  assert.equal(stoppedCalls.length, 2);
  assert.deepEqual(stoppedCalls[1], ['/usr/local/bin/rex', '--autostart=false', 'ls', '--json']);

  // Case B: server running with 0 sessions -> ok: true, empty panes, no block ls calls
  const emptyCalls = [];
  const emptyRes = await listRexPanes({
    binary: '/usr/local/bin/rex',
    runner: async (cmd, args) => {
      emptyCalls.push([cmd, ...args]);
      return { ok: true, code: 0, stdout: '{"sessions":[]}', stderr: '' };
    },
  });
  assert.equal(emptyRes.ok, true);
  assert.deepEqual(emptyRes.panes, []);
  assert.equal(emptyCalls.length, 1);
  assert.deepEqual(emptyCalls[0], ['/usr/local/bin/rex', '--autostart=false', 'ls', '--json']);
});

test('#1077: Bounds concurrency, enforces totalTimeoutMs keeping completed panes, and honors caller AbortSignal', async () => {
  // 1. Concurrency cap enforced across 6 sessions / 6 blocks
  const manySessions = {
    sessions: Array.from({ length: 6 }, (_, i) => ({
      session_id: `session:019c2000-0000-7000-8000-00000000000${i + 1}`,
      label: `sess-${i + 1}`,
    })),
  };
  let inFlight = 0;
  let maxInFlight = 0;
  const concRes = await listRexPanes({
    binary: '/usr/local/bin/rex',
    concurrency: 2,
    runner: async (_cmd, args) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      if (args[1] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify(manySessions), stderr: '' };
      }
      if (args[1] === 'block') {
        const idx = args[4].slice(-1);
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            blocks: [
              {
                block_id: `block:019c2000-0000-7000-8000-00000000010${idx}`,
                label: 'shell',
                creator_name: 'com.superlogical.terminal',
                flavor: 'com.superlogical.terminal.shell',
                placement: 'placed',
              },
            ],
          }),
          stderr: '',
        };
      }
      const payload = JSON.parse(args[6]);
      const idx = Number(payload.block_id.slice(-1));
      return {
        ok: true,
        code: 0,
        stdout: JSON.stringify({ foreground: { pid: 7000 + idx, name: 'claude', cwd: '/home/dev/proj' } }),
        stderr: '',
      };
    },
  });
  assert.equal(concRes.ok, true);
  assert.equal(concRes.panes.length, 6);
  assert.ok(maxInFlight <= 2, `Expected maxInFlight <= 2, got ${maxInFlight}`);

  // 2. Total time budget (`totalTimeoutMs`) stops slow probes and preserves completed panes
  const startedAt = Date.now();
  const budgetRes = await listRexPanes({
    binary: '/usr/local/bin/rex',
    concurrency: 2,
    totalTimeoutMs: 120,
    runner: async (_cmd, args) => {
      if (args[1] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify({ sessions: [{ session_id: SESS_WORK, label: 'work' }] }), stderr: '' };
      }
      if (args[1] === 'block') {
        return {
          ok: true,
          code: 0,
          stdout: JSON.stringify({
            blocks: [
              { block_id: BLK_CLAUDE, label: 'fast', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell' },
              { block_id: BLK_CODEX, label: 'slow', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell' },
            ],
          }),
          stderr: '',
        };
      }
      const payload = JSON.parse(args[6]);
      if (payload.block_id === BLK_CLAUDE) {
        return { ok: true, code: 0, stdout: JSON.stringify(REX_102_PROCESS_BY_BLOCK[BLK_CLAUDE]), stderr: '' };
      }
      await new Promise((r) => setTimeout(r, 1500));
      return { ok: true, code: 0, stdout: JSON.stringify(REX_102_PROCESS_BY_BLOCK[BLK_CODEX]), stderr: '' };
    },
  });
  const elapsed = Date.now() - startedAt;
  assert.equal(budgetRes.ok, true);
  assert.deepEqual(budgetRes.panes.map((p) => p.paneId), [BLK_CLAUDE]);
  assert.ok(elapsed < 1000, `Expected scan to end near totalTimeoutMs (120ms), took ${elapsed}ms`);

  // 3. Pre-aborted caller signal makes zero calls
  const preCtrl = new AbortController();
  preCtrl.abort();
  let preCalls = 0;
  const preAbortRes = await listRexPanes({
    binary: '/usr/local/bin/rex',
    signal: preCtrl.signal,
    runner: async () => {
      preCalls += 1;
      return { ok: true, code: 0, stdout: '{}', stderr: '' };
    },
  });
  assert.equal(preAbortRes.ok, false);
  assert.equal(preAbortRes.error, 'aborted');
  assert.equal(preCalls, 0);

  // 4. Mid-scan caller abort cancels in-flight probes and returns aborted
  const midCtrl = new AbortController();
  let childAborted = false;
  const midPromise = listRexPanes({
    binary: '/usr/local/bin/rex',
    signal: midCtrl.signal,
    runner: async (_cmd, args, runOpts) => {
      if (args[1] === 'ls') {
        return { ok: true, code: 0, stdout: JSON.stringify({ sessions: [{ session_id: SESS_WORK, label: 'work' }] }), stderr: '' };
      }
      return new Promise((resolve) => {
        runOpts.signal?.addEventListener('abort', () => {
          childAborted = true;
          resolve({ ok: false, code: -1, stdout: '', stderr: '', aborted: true, error: 'aborted' });
        });
      });
    },
  });
  await new Promise((r) => setTimeout(r, 30));
  midCtrl.abort();
  const midRes = await midPromise;
  assert.equal(midRes.ok, false);
  assert.equal(midRes.error, 'aborted');
  assert.equal(childAborted, true);
});

test('#1077: Handles unlabeled sessions, invalid/unsafe IDs, and cross-platform Windows command normalization', async () => {
  const { calls, runner } = makeRex102Runner({
    sessions: {
      sessions: [
        { session_id: '--evil-flag', label: 'bad' },
        { session_id: 'session bad space', label: 'bad2' },
        { session_id: SESS_UNLABELED, label: '' },
      ],
    },
    blocksBySession: {
      [SESS_UNLABELED]: {
        blocks: [
          { block_id: '--inject', label: 'bad', creator_name: 'com.superlogical.terminal' },
          { block_id: BLK_CODEX, label: 'shell', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell' },
        ],
      },
    },
  });

  const res = await listRexPanes({ binary: '/usr/local/bin/rex', runner });
  assert.equal(res.ok, true);
  assert.equal(res.panes.length, 1);
  assert.equal(res.panes[0].session, SESS_UNLABELED);
  assert.equal(res.panes[0].sessionId, SESS_UNLABELED);
  assert.ok(!calls.some((c) => c.includes('--evil-flag') || c.includes('--inject')));

  // Cross-platform command-name fallback when PID is absent and command is a Windows path
  const procInfo = await scanRunningProcesses({
    platform: 'win32',
    harnesses: [{ id: 'codex', name: 'OpenAI Codex CLI', commands: ['codex'] }],
    desktopApps: [],
    rawProcesses: [{ name: 'codex.exe', lower: 'codex.exe', pid: 9999, ramBytes: 50 * 1024 * 1024 }],
  });
  const joined = joinProcessesWithMuxPanes(procInfo, [
    {
      ...res.panes[0],
      pid: null,
      command: 'C:\\Tools\\codex.exe',
    },
  ]);
  assert.equal(joined.matchedPanes.length, 1);
  assert.equal(joined.matchedPanes[0].harnessId, 'codex');
  assert.equal(joined.matchedPanes[0].matchType, 'command');

  // Foreground command without PID must NOT borrow parent shell's PID (only cwd may fall back)
  const { runner: fgNoPidRunner } = makeRex102Runner({
    sessions: { sessions: [{ session_id: SESS_WORK, label: 'work' }] },
    blocksBySession: {
      [SESS_WORK]: {
        blocks: [
          { block_id: BLK_CODEX, label: 'shell', creator_name: 'com.superlogical.terminal', flavor: 'com.superlogical.terminal.shell' },
        ],
      },
    },
    processByBlock: {
      [BLK_CODEX]: {
        child: { pid: 5500, name: 'pwsh.exe', cwd: 'C:\\src\\project' },
        foreground: { name: 'codex.exe' },
      },
    },
  });
  const fgNoPidRes = await listRexPanes({ binary: '/usr/local/bin/rex', runner: fgNoPidRunner });
  assert.equal(fgNoPidRes.ok, true);
  assert.equal(fgNoPidRes.panes[0].command, 'codex.exe');
  assert.equal(fgNoPidRes.panes[0].pid, null, 'Must not pair foreground command with parent shell PID');
  assert.equal(fgNoPidRes.panes[0].cwd, 'C:\\src\\project');
});
