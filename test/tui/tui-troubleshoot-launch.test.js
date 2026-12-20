import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';
import { isPathInsideDir, realpathSafe } from '../../src/fs-safe.js';

import { DEFAULT_CONFIG, normalizeConfig } from '../../src/config.js';
import {
  buildAgentMcpArgs,
  buildSandboxClipboardBundle,
  buildTroubleshootingBundle,
  listTroubleshootingAgents,
  resolveEffectiveTroubleshootAllowWrite,
} from '../../src/tui/troubleshoot.js';
import { createTroubleshootSession, enqueueTroubleshootOutboxEvent, HM_TROUBLESHOOT_SESSION_ACTIVE_ENV, HM_TROUBLESHOOT_SESSION_DIR_ENV, HM_TROUBLESHOOT_SESSION_TOKEN_ENV } from '../../src/troubleshoot-session.js';
import { createTroubleshootReturnController, prepareTroubleshootSessionLaunch } from '../../src/tui/troubleshoot-return.js';
import { buildTmuxLaunchArgs } from '../../src/mux/tmux.js';
import { buildRexLaunchArgs } from '../../src/mux/rex.js';
import { buildHerdrPaneCommand, launchHerdr } from '../../src/mux/herdr.js';
import { runTui } from '../../src/tui.js';

function makeTempDir(prefix = 'hm-tui-launch-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakeTty(columns = 100, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  return { stdin, stdout };
}

async function waitUntil(pred, timeoutMs = 15000, intervalMs = 20, label = 'condition') {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  if (pred()) return;
  throw new Error(`waitUntil timed out waiting for ${label} after ${timeoutMs}ms`);
}

function makeBaseServices(harnesses, overrides = {}) {
  return {
    configFileExists: () => true,
    loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full', askAgent: 'claude' }),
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
      available: false, byHarness: new Map(), byDesktop: new Map(), activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 },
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

test('#1026: troubleshootAllowWrite defaults to true, normalizes strictly, and is forced false under remote read-only', () => {
  assert.equal(DEFAULT_CONFIG.troubleshootAllowWrite, true);
  assert.equal(normalizeConfig({}).troubleshootAllowWrite, true);
  assert.equal(normalizeConfig({ troubleshootAllowWrite: false }).troubleshootAllowWrite, false);
  assert.equal(normalizeConfig({ troubleshootAllowWrite: 'yes' }).troubleshootAllowWrite, true);

  assert.equal(resolveEffectiveTroubleshootAllowWrite({ config: { troubleshootAllowWrite: true } }), true);
  assert.equal(resolveEffectiveTroubleshootAllowWrite({ config: { troubleshootAllowWrite: false } }), false);
  assert.equal(resolveEffectiveTroubleshootAllowWrite({ config: { troubleshootAllowWrite: true }, remoteReadOnly: true }), false);
  assert.equal(resolveEffectiveTroubleshootAllowWrite({ config: { troubleshootAllowWrite: true }, allowMutations: false }), false);
});

test('#1026: flag-based promptMode works for opencode, agy, gemini while keeping Windows cmd-batch clipboard-only safe', () => {
  const winRoot = 'C:\\Tools\\Agents';
  const files = new Map([
    [`${winRoot}\\claude.exe`, 'MZ'],
    [`${winRoot}\\codex.exe`, 'MZ'],
    [`${winRoot}\\opencode.exe`, 'MZ'],
    [`${winRoot}\\agy.exe`, 'MZ'],
    [`${winRoot}\\gemini.exe`, 'MZ'],
    [`${winRoot}\\hermes.exe`, 'MZ'],
    [`${winRoot}\\opencode-batch.cmd`, '@echo off\r\necho custom batch\r\n'],
    ['C:\\Windows\\System32\\cmd.exe', 'MZ'],
  ]);
  const vfs = {
    statSync(p) {
      if (files.has(p)) return { isFile: () => true, isDirectory: () => false };
      if (p === winRoot) return { isFile: () => false, isDirectory: () => true };
      const err = new Error(`ENOENT: ${p}`);
      err.code = 'ENOENT';
      throw err;
    },
    realpathSync: (p) => p,
    readFileSync: (p) => files.get(p) || '',
  };

  const harnesses = [
    { id: 'claude', name: 'Claude Code', installed: true, activePath: `${winRoot}\\claude.exe` },
    { id: 'codex', name: 'Codex', installed: true, activePath: `${winRoot}\\codex.exe` },
    { id: 'opencode', name: 'OpenCode', installed: true, activePath: `${winRoot}\\opencode.exe` },
    { id: 'agy', name: 'Antigravity', installed: true, activePath: `${winRoot}\\agy.exe` },
    { id: 'gemini', name: 'Gemini CLI', installed: true, activePath: `${winRoot}\\gemini.exe` },
    { id: 'hermes', name: 'Hermes', installed: true, activePath: `${winRoot}\\hermes.exe` },
  ];
  const agents = listTroubleshootingAgents(harnesses, {
    platform: 'win32',
    processCwd: 'C:\\Work\\repo',
    env: { SystemRoot: 'C:\\Windows', PATH: winRoot },
    fs: vfs,
  });

  const byId = new Map(agents.map((a) => [a.id, a]));
  assert.deepEqual(byId.get('opencode').argsBuilder('Check context.md'), ['--prompt', 'Check context.md']);
  assert.deepEqual(byId.get('agy').argsBuilder('Check context.md'), ['--prompt-interactive', 'Check context.md']);
  assert.deepEqual(byId.get('gemini').argsBuilder('Check context.md'), ['--prompt-interactive', 'Check context.md']);
  assert.deepEqual(byId.get('hermes').argsBuilder('ignored'), []);
  assert.equal(byId.get('opencode').usesClipboardOnly, false);
  assert.equal(byId.get('agy').usesClipboardOnly, false);
  assert.equal(byId.get('gemini').usesClipboardOnly, false);
  assert.equal(byId.get('hermes').usesClipboardOnly, true);

  // Batch wrapper for flag-mode agent MUST stay clipboard-only safe
  const batchAgents = listTroubleshootingAgents(
    [{ id: 'opencode', name: 'OpenCode', installed: true, activePath: `${winRoot}\\opencode-batch.cmd` }],
    { platform: 'win32', processCwd: 'C:\\Work\\repo', env: { SystemRoot: 'C:\\Windows', PATH: winRoot }, fs: vfs }
  );
  assert.equal(batchAgents.length, 1);
  assert.equal(batchAgents[0].usesClipboardOnly, true);
  assert.equal(batchAgents[0].useCmdBatch, true);
  assert.ok(!batchAgents[0].argsBuilder('--prompt evil && calc').join(' ').includes('calc'));
});

test('#1026: buildAgentMcpArgs wires claude/codex safely and omits --mcp-config on Windows herdr with spaces or quotes', () => {
  const plainSession = {
    sessionDir: 'C:\\hm-cache\\troubleshoot-sessions\\0123456789abcdef01234567',
    mcpConfigPath: 'C:\\hm-cache\\troubleshoot-sessions\\0123456789abcdef01234567\\mcp-config.json',
    allowWrite: true,
  };
  const spacedSession = {
    sessionDir: 'C:\\Users\\Alice Smith\\AppData\\Local\\harness-mgr\\troubleshoot-sessions\\0123456789abcdef01234567',
    mcpConfigPath: 'C:\\Users\\Alice Smith\\AppData\\Local\\harness-mgr\\troubleshoot-sessions\\0123456789abcdef01234567\\mcp-config.json',
    allowWrite: true,
  };

  assert.deepEqual(
    buildAgentMcpArgs({ id: 'claude' }, spacedSession, { platform: 'win32', muxBackend: null }),
    ['--mcp-config', spacedSession.mcpConfigPath]
  );
  assert.deepEqual(
    buildAgentMcpArgs({ id: 'claude' }, spacedSession, { platform: 'win32', muxBackend: 'herdr' }),
    [],
    'Windows herdr must omit --mcp-config when path has spaces/quotes'
  );
  assert.deepEqual(
    buildAgentMcpArgs({ id: 'claude' }, plainSession, { platform: 'win32', muxBackend: 'herdr' }),
    ['--mcp-config', plainSession.mcpConfigPath]
  );

  const codexArgs = buildAgentMcpArgs({ id: 'codex' }, plainSession, {
    platform: 'linux',
    muxBackend: 'tmux',
    nodeExecPath: '/usr/bin/node',
    hmBinPath: '/opt/hm/bin/hm.js',
  });
  assert.equal(codexArgs[0], '-c');
  assert.match(codexArgs[1], /^mcp_servers\.hm_troubleshoot\.command="\/usr\/bin\/node"$/);
  assert.match(codexArgs[3], /--allow-write/);
  assert.deepEqual(buildAgentMcpArgs({ id: 'codex' }, plainSession, { platform: 'win32', muxBackend: 'herdr' }), []);
  assert.deepEqual(buildAgentMcpArgs({ id: 'opencode' }, plainSession, { platform: 'darwin' }), []);
});

test('#1026: all 3 TUI [a] entry points launch with cwd = sessionDir, keeping token out of mux splits and private in full-screen env', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const sessionsBase = path.join(root, 'sessions');
  const harnesses = [
    { id: 'claude', name: 'Claude Code', installed: true, inPath: true, installedVersion: '2.1.0', latestVersion: '2.1.0', updateStatus: 'up-to-date', source: 'native', activePath: process.execPath, duplicates: [] },
  ];

  // Subtest 1: Mux split from Doctor finding (with sibling findings) -> cwd = sessionDir, NO token in split env
  {
    const tty = makeFakeTty();
    let capturedSplit = null;
    const doctorItems = [
      { key: 'cfg:claude', kind: 'config-syntax', ruleId: 'config-syntax', severity: 'error', harness: { id: 'claude' }, title: 'Primary error' },
      { key: 'cfg:codex', kind: 'config-syntax', ruleId: 'config-syntax', severity: 'warn', harness: { id: 'codex' }, title: 'Sibling error' },
    ];
    const ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: new EventEmitter(),
      exitFn: () => {},
      escapeCodeTimeout: 5,
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: makeBaseServices(harnesses, {
        copyToClipboardAsync: async () => true,
        runDoctorDiagnostics: async () => ({ items: doctorItems, summary: { errors: 1, warnings: 1, info: 0 } }),
        createTroubleshootSession: (opts) => createTroubleshootSession({ ...opts, baseDir: sessionsBase }),
        detectActiveMux: async () => ({ active: true, backend: 'tmux', inSessionEnv: true, supportsSplitHandoff: true }),
        openSplitHandoff: async (cmd, args, opts) => {
          capturedSplit = { cmd, args, opts };
          return { ok: true, backend: 'tmux' };
        },
      }),
    });
    try {
      await waitUntil(() => !ctl.state.loading, 15000, 20, 'initial load');
      ctl.state.doctorDiagnostics = { items: doctorItems, summary: { errors: 1, warnings: 1, info: 0 }, pendingFsScan: false };
      tty.stdin.write('3'); // Doctor tab
      await waitUntil(() => ctl.state.tab === 2, 5000, 20, 'doctor tab');
      tty.stdin.write('a');
      await waitUntil(() => capturedSplit !== null, 10000, 20, 'mux split launch');

      assert.ok(isPathInsideDir(capturedSplit.opts.cwd, realpathSafe(sessionsBase) || sessionsBase), 'Mux split must launch with cwd = sessionDir');
      assert.equal(capturedSplit.opts.env[HM_TROUBLESHOOT_SESSION_TOKEN_ENV], undefined, 'Mux split env must NEVER contain session token');
      assert.equal(capturedSplit.opts.env[HM_TROUBLESHOOT_SESSION_ACTIVE_ENV], '1', 'Mux split env must carry non-secret session marker');
      assert.equal(capturedSplit.opts.paneEnv?.[HM_TROUBLESHOOT_SESSION_ACTIVE_ENV], '1');
      assert.equal(capturedSplit.opts.paneEnv?.[HM_TROUBLESHOOT_SESSION_DIR_ENV], capturedSplit.opts.cwd);
      assert.equal(capturedSplit.opts.paneEnv?.[HM_TROUBLESHOOT_SESSION_TOKEN_ENV], undefined);
      // Verify tmux/rex/herdr forward non-secret paneEnv markers while ignoring any token key
      const paneEnv = { ...capturedSplit.opts.paneEnv, [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: 'secret-must-be-dropped' };
      const tmuxArgv = buildTmuxLaunchArgs({ cmd: '/usr/bin/claude', args: [], cwd: capturedSplit.opts.cwd, safePath: '/usr/bin', paneEnv });
      assert.ok(tmuxArgv.some((a) => a.includes('HM_TROUBLESHOOT_SESSION_ACTIVE=1')));
      assert.ok(!tmuxArgv.some((a) => a.includes('secret-must-be-dropped')));
      const rexArgv = buildRexLaunchArgs({ cmd: '/usr/bin/claude', args: [], cwd: capturedSplit.opts.cwd, safePath: '/usr/bin', paneEnv });
      assert.ok(rexArgv.includes('HM_TROUBLESHOOT_SESSION_ACTIVE=1'));
      assert.ok(!rexArgv.some((a) => a.includes('secret-must-be-dropped')));
      const herdrCmd = buildHerdrPaneCommand('/usr/bin/claude', [], '/usr/bin', paneEnv);
      assert.match(herdrCmd, /HM_TROUBLESHOOT_SESSION_ACTIVE='1'/);
      assert.ok(!herdrCmd.includes('secret-must-be-dropped'));
      // Verify live launchHerdr (not just dry-run) forwards paneEnv markers to the real `pane run` step
      const herdrSteps = [];
      const liveHerdr = await launchHerdr('/usr/bin/claude', [], {
        binary: '/usr/bin/herdr',
        cwd: capturedSplit.opts.cwd,
        safePath: '/usr/bin',
        paneEnv,
        runner: async (_bin, argv) => {
          herdrSteps.push(argv);
          if (argv[0] === 'pane' && argv[1] === 'split') {
            return { ok: true, code: 0, stdout: JSON.stringify({ ok: true, result: { pane: { pane_id: 'p-42' } } }), stderr: '' };
          }
          return { ok: true, code: 0, stdout: '{}', stderr: '' };
        },
      });
      assert.equal(liveHerdr.ok, true);
      assert.equal(herdrSteps.length, 2);
      assert.match(herdrSteps[1][4], /HM_TROUBLESHOOT_SESSION_ACTIVE='1'/);
      assert.ok(!herdrSteps[1][4].includes('secret-must-be-dropped'));
      assert.equal(capturedSplit.args[0], '--mcp-config');
      assert.equal(capturedSplit.args[2], '--', 'Claude must separate variadic --mcp-config from positional prompt with --');
      assert.equal(capturedSplit.args.length, 4);
      const ctxJson = JSON.parse(fs.readFileSync(path.join(capturedSplit.opts.cwd, 'context.json'), 'utf8'));
      assert.equal(ctxJson.trigger, 'doctor-item');
      assert.equal(ctxJson.siblings.length, 1, 'Doctor trigger must include sibling findings');
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }

  // Subtest 2: Full-screen handoff from Run modal & Text modal -> cwd = sessionDir, token passed ONLY in private child env
  for (const kind of ['run-modal', 'text-modal']) {
    const tty = makeFakeTty();
    let capturedFull = null;
    const ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: new EventEmitter(),
      exitFn: () => {},
      escapeCodeTimeout: 5,
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      services: makeBaseServices(harnesses, {
        copyToClipboardAsync: async () => true,
        createTroubleshootSession: (opts) => createTroubleshootSession({ ...opts, baseDir: sessionsBase }),
        startInteractiveHandoff: (agent, args, opts) => {
          capturedFull = { agent, args, opts };
          return {
            promise: Promise.resolve({ error: null, status: 0, signal: null }),
            terminate: () => {},
            isActive: () => false,
            getPid: () => 4242,
          };
        },
      }),
    });
    try {
      await waitUntil(() => !ctl.state.loading, 15000, 20, `initial load (${kind})`);
      if (kind === 'run-modal') {
        ctl.state.modal = { title: 'Update Run', running: false, done: true, ok: false, exitCode: 1, lines: ['stderr: boom'], scrollOffset: 0 };
      } else {
        ctl.state.textModal = { title: 'Error Details', lines: ['line 1', 'line 2'], scrollOffset: 0 };
      }
      tty.stdin.write('a');
      await waitUntil(() => capturedFull !== null, 10000, 20, `fullscreen launch (${kind})`);

      assert.ok(isPathInsideDir(capturedFull.opts.cwd, realpathSafe(sessionsBase) || sessionsBase), `${kind} must launch with cwd = sessionDir`);
      assert.match(capturedFull.opts.env[HM_TROUBLESHOOT_SESSION_TOKEN_ENV] || '', /^[0-9a-f]{48}$/);
      const ctxJson = JSON.parse(fs.readFileSync(path.join(capturedFull.opts.cwd, 'context.json'), 'utf8'));
      assert.equal(ctxJson.trigger, kind);
    } finally {
      ctl.exit(0);
      await ctl.waitForExit();
    }
  }
});

test('#1026 R3: aborts troubleshooting handoff safely if isolated scratch workspace cannot be created (never launches in process.cwd())', async () => {
  const harnesses = [
    { id: 'claude', name: 'Claude Code', installed: true, inPath: true, installedVersion: '2.1.0', latestVersion: '2.1.0', updateStatus: 'up-to-date', source: 'native', activePath: process.execPath, duplicates: [] },
  ];
  const tty = makeFakeTty();
  let splitCalled = false;
  let fullscreenCalled = false;
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    services: makeBaseServices(harnesses, {
      copyToClipboardAsync: async () => true,
      createTroubleshootSession: () => {
        throw new Error('EACCES: read-only cache and tmpdir');
      },
      detectActiveMux: async () => ({ active: true, backend: 'tmux', inSessionEnv: true, supportsSplitHandoff: true }),
      openSplitHandoff: async () => {
        splitCalled = true;
        return { ok: true, backend: 'tmux' };
      },
      startInteractiveHandoff: () => {
        fullscreenCalled = true;
        return { promise: Promise.resolve({ error: null, status: 0, signal: null }), terminate: () => {}, isActive: () => false, getPid: () => 1 };
      },
    }),
  });
  try {
    await waitUntil(() => !ctl.state.loading, 10000, 20, 'initial load');
    ctl.state.textModal = { title: 'Error Details', lines: ['boom'], scrollOffset: 0 };
    tty.stdin.write('a');
    await waitUntil(() => /Troubleshooting handoff aborted/i.test(ctl.state.notice?.text || ''), 5000, 15, 'abort notice');
    assert.equal(ctl.state.notice.level, 'error');
    assert.equal(splitCalled, false, 'Must NEVER launch split handoff in process.cwd() when sandbox creation fails');
    assert.equal(fullscreenCalled, false, 'Must NEVER launch fullscreen handoff in process.cwd() when sandbox creation fails');
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#1026 review fixes: split env strips inherited token, forwards HM_CACHE_DIR, Windows herdr fails closed on paneEnv, and return loop preserves order & retries failed drafts', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const customCache = path.join(root, 'custom-cache');
  fs.mkdirSync(customCache, { recursive: true });

  const plan = prepareTroubleshootSessionLaunch({
    agent: { id: 'claude', argsBuilder: () => [] },
    bundle: 'err',
    shortPrompt: 'help',
    copied: true,
    state: { appVersion: '2.16.0', config: {} },
    env: { HM_CACHE_DIR: customCache },
    createSession: (opts) => createTroubleshootSession({ ...opts, baseDir: path.join(root, 'sessions') }),
  });

  // 1. Inherited HM_TROUBLESHOOT_SESSION_TOKEN must be stripped from split env
  const splitEnv = plan.buildSplitEnv({
    PATH: '/usr/bin',
    [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: 'parent-secret-token-must-not-leak',
  });
  assert.equal(splitEnv[HM_TROUBLESHOOT_SESSION_TOKEN_ENV], undefined, 'Inherited token must never leak into split env');
  assert.equal(splitEnv.HM_CACHE_DIR, path.resolve(customCache));
  assert.equal(plan.splitPaneEnv.HM_CACHE_DIR, path.resolve(customCache));

  // 2. tmux, rex, and POSIX herdr forward HM_CACHE_DIR; Windows herdr fails closed when paneEnv has session markers
  const posixPaneEnv = {
    [HM_TROUBLESHOOT_SESSION_ACTIVE_ENV]: '1',
    [HM_TROUBLESHOOT_SESSION_DIR_ENV]: '/tmp/hm-sess',
    HM_CACHE_DIR: '/tmp/hm-cache',
  };
  assert.ok(buildTmuxLaunchArgs({ cmd: '/usr/bin/claude', args: [], cwd: '/tmp/hm-sess', safePath: '/usr/bin', paneEnv: posixPaneEnv }).some((a) => a === 'HM_CACHE_DIR=/tmp/hm-cache'));
  assert.ok(buildRexLaunchArgs({ cmd: '/usr/bin/claude', args: [], cwd: '/tmp/hm-sess', safePath: '/usr/bin', paneEnv: posixPaneEnv }).includes('HM_CACHE_DIR=/tmp/hm-cache'));
  assert.match(buildHerdrPaneCommand('/usr/bin/claude', [], '/usr/bin', posixPaneEnv), /HM_CACHE_DIR='\/tmp\/hm-cache'/);
  assert.throws(
    () => buildHerdrPaneCommand('claude', [], null, posixPaneEnv),
    /Windows herdr cannot forward pane environment markers/
  );

  // 3. Batch stops on handler error so later events are not acknowledged out of order
  const sess = createTroubleshootSession({ baseDir: path.join(root, 'batch-sess'), trigger: 'text-modal', lines: ['a'] });
  const ts = 1_700_000_002_000;
  enqueueTroubleshootOutboxEvent(sess.sessionDir, 'bug-draft', { title: 'Draft 1', summary: 'First body' }, { now: ts });
  enqueueTroubleshootOutboxEvent(sess.sessionDir, 'bug-draft', { title: 'Draft 2', summary: 'Second body' }, { now: ts });
  let shouldThrow = true;
  const openedTitles = [];
  const state = {};
  const ctrl = createTroubleshootReturnController({
    state,
    setNotice: () => {},
    render: () => {},
    openBugReportModal: (opts) => {
      if (shouldThrow) throw new Error('modal boom');
      openedTitles.push(opts.troubleshootEvent.title);
    },
    getTopActiveModal: () => null,
    now: () => ts,
  });
  const firstDrain = await ctrl.drainNow(sess);
  assert.equal(firstDrain.drainedCount, 0, 'When Draft 1 throws, Draft 2 must NOT be acknowledged out of order');
  shouldThrow = false;
  const secondDrain = await ctrl.drainNow(sess);
  assert.equal(secondDrain.drainedCount, 2);
  assert.deepEqual(openedTitles, ['Draft 1']);
  assert.equal(ctrl.getPendingCount(), 1, 'Draft 2 must be queued behind Draft 1');

  // 4. openNextPendingDraft retains the draft, emits a warning, and does not throw when openBugReportModal fails
  const warnNotices = [];
  const ctrlWarn = createTroubleshootReturnController({
    state: {},
    setNotice: (level, text) => warnNotices.push({ level, text }),
    render: () => {},
    openBugReportModal: (opts) => {
      if (shouldThrow) throw new Error('modal boom');
      openedTitles.push(opts.troubleshootEvent.title);
    },
    getTopActiveModal: () => null,
    now: () => ts,
  });
  const sessWarn = createTroubleshootSession({ baseDir: path.join(root, 'warn-sess'), trigger: 'text-modal', lines: ['a'] });
  enqueueTroubleshootOutboxEvent(sessWarn.sessionDir, 'bug-draft', { title: 'Warn Draft 1', summary: 'Body 1' }, { now: ts });
  enqueueTroubleshootOutboxEvent(sessWarn.sessionDir, 'bug-draft', { title: 'Warn Draft 2', summary: 'Body 2' }, { now: ts });
  shouldThrow = false;
  await ctrlWarn.drainNow(sessWarn);
  assert.equal(ctrlWarn.getPendingCount(), 1);
  shouldThrow = true;
  assert.equal(ctrlWarn.openNextPendingDraft(), false, 'Failed openNextPendingDraft must catch and return false');
  assert.equal(ctrlWarn.getPendingCount(), 1, 'Failed openNextPendingDraft must keep queued draft for retry');
  assert.ok(warnNotices.some((n) => n.level === 'warn' && /modal boom/.test(n.text)));
  shouldThrow = false;
  assert.equal(ctrlWarn.openNextPendingDraft(), true);
  assert.equal(ctrlWarn.getPendingCount(), 0);

  // 5. Fullscreen env forwards resolved HM_CACHE_DIR (even when relative) and clipboard-only launch wraps bundle with sandbox instructions
  const relCachePlan = prepareTroubleshootSessionLaunch({
    agent: { id: 'aider', name: 'Aider', cmd: '/usr/bin/aider', usesClipboardOnly: true, argsBuilder: () => [] },
    bundle: 'Original diagnostic bundle',
    shortPrompt: 'fallback',
    copied: true,
    state: { appVersion: '2.16.0', config: { troubleshootAllowWrite: true } },
    env: { HM_CACHE_DIR: '.relative-hm-cache' },
    createSession: (opts) => createTroubleshootSession({ ...opts, baseDir: path.join(root, 'rel-cache-sess') }),
  });
  const fsEnv = relCachePlan.buildFullscreenEnv({ HM_CACHE_DIR: '.relative-hm-cache', PATH: '/usr/bin' });
  assert.equal(fsEnv.HM_CACHE_DIR, path.resolve('.relative-hm-cache'), 'Fullscreen env must forward resolved HM_CACHE_DIR');
  assert.ok(relCachePlan.clipboardBundle.includes('AGENTS.md'), 'Clipboard-only launch must introduce AGENTS.md');
  assert.ok(relCachePlan.clipboardBundle.includes('context.md'), 'Clipboard-only launch must introduce context.md');
  assert.ok(relCachePlan.clipboardBundle.includes('hm troubleshoot-report'), 'Clipboard-only launch must introduce CLI fallback');
  assert.ok(relCachePlan.clipboardBundle.includes('Original diagnostic bundle'), 'Clipboard-only launch must preserve redacted bundle');

  // 5b. Oversized JSON password array fails closed in BOTH buildTroubleshootingBundle and buildSandboxClipboardBundle,
  //     and private originCwd is masked in clipboard handoffs
  const clipTailSecret = 'opaque_clipboard_tail_secret_777888';
  const oversizedClipBundle = buildTroubleshootingBundle({
    title: 'Huge output',
    lines: ['{', '"password": [', `"${'p'.repeat(530 * 1024)}",`, `"${clipTailSecret}"`, ']', '}'],
  });
  assert.ok(!oversizedClipBundle.includes(clipTailSecret), 'buildTroubleshootingBundle must fail closed on oversized JSON password array');
  const wrappedOver = buildSandboxClipboardBundle(oversizedClipBundle, {
    allowWrite: false,
    trigger: 'run-modal',
    triggerScope: 'host',
    originCwd: '/srv/client-private-clip',
  });
  assert.ok(!wrappedOver.includes(clipTailSecret));
  const wrappedOrigin = buildSandboxClipboardBundle('Error at /srv/client-private-clip/app.js', {
    allowWrite: false,
    trigger: 'run-modal',
    triggerScope: 'host',
    originCwd: '/srv/client-private-clip',
  });
  assert.ok(!wrappedOrigin.includes('client-private-clip'), 'buildSandboxClipboardBundle must mask POSIX originCwd across platforms');
  const nativeOrigin = path.join(root, 'native-private-clip');
  const wrappedNativeOrigin = buildSandboxClipboardBundle(`Error at ${path.join(nativeOrigin, 'app.js')}`, {
    allowWrite: false,
    trigger: 'run-modal',
    triggerScope: 'host',
    originCwd: nativeOrigin,
  });
  assert.ok(!wrappedNativeOrigin.includes('native-private-clip'), 'buildSandboxClipboardBundle must mask native originCwd');
  const wrappedWinOrigin = buildSandboxClipboardBundle('Error at C:\\srv\\win-private-clip\\app.js', {
    allowWrite: false,
    trigger: 'run-modal',
    triggerScope: 'host',
    originCwd: 'C:\\srv\\win-private-clip',
  });
  assert.ok(!wrappedWinOrigin.includes('win-private-clip'), 'buildSandboxClipboardBundle must mask Windows originCwd across platforms');
  const wrappedWinRoot = buildSandboxClipboardBundle('Drive C:\\stays intact', {
    allowWrite: false,
    trigger: 'run-modal',
    triggerScope: 'host',
    originCwd: 'C:\\',
  });
  assert.ok(wrappedWinRoot.includes('Drive C:\\stays intact'), 'buildSandboxClipboardBundle must not mask drive roots');

  // 6. HandoffController enforces effective remoteControl.readonly even when allowMutations is true
  const remoteSessions = [];
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = true;
  stdout.isTTY = true;
  stdin.setRawMode = () => {};
  const claudeHarness = [{ id: 'claude', name: 'Claude Code', installed: true, inPath: true, activePath: process.execPath, duplicates: [] }];
  const remoteTui = await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    escapeCodeTimeout: 5,
    env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    remoteControl: { enabled: true, readonly: true, allowMutations: true },
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...DEFAULT_CONFIG, troubleshootAllowWrite: true, viewMode: 'full', askAgent: 'claude', welcomeCompleted: true, lastSeenVersion: '9.9.9' }),
      saveConfig: () => {}, saveConfigSafe: () => ({ ok: true }), replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => ({}), resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode' }), attachDiskFootprints: () => {},
      scanHostHarnessesFast: async () => ({ harnesses: claudeHarness, artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: claudeHarness, artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({ available: false, byHarness: new Map(), byDesktop: new Map(), activeProcesses: [], totalAiRamBytes: 0, wslVm: { running: false, ramBytes: 0 } }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [] }),
      checkLatestVersions: async () => {}, checkUtilityLatestVersions: async () => {}, checkSelfUpdate: async () => null, refreshRemoteRegistry: async () => ({ ok: false }),
      copyToClipboardAsync: async () => true,
      createTroubleshootSession: (opts) => {
        const s = createTroubleshootSession({ ...opts, baseDir: path.join(root, 'remote-ro-sess') });
        remoteSessions.push(s);
        return s;
      },
      detectActiveMux: async () => ({ active: true, backend: 'tmux', inSessionEnv: true, supportsSplitHandoff: true }),
      openSplitHandoff: async () => ({ ok: true, backend: 'tmux' }),
    },
  });
  try {
    await waitUntil(() => !remoteTui.state.loading, 10000, 20, 'remoteTui loaded');
    remoteTui.state.remoteControl = { enabled: true, readonly: true, allowMutations: true };
    remoteTui.state.textModal = { title: 'Error details', lines: ['err'], scrollOffset: 0 };
    stdin.write('a');
    await waitUntil(() => remoteSessions.length === 1, 5000, 15, 'remote readonly troubleshoot session created');
    assert.equal(remoteSessions[0].allowWrite, false, 'Effective remoteControl.readonly=true must win over allowMutations=true');
  } finally {
    remoteTui.exitAltScreen({ skipTty: true });
    stdin.destroy();
    stdout.destroy();
  }
});
