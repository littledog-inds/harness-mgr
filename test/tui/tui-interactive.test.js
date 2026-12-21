import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';
import { waitForCondition } from '../helpers/wait-for.js';

// Isolate home/config/cache BEFORE importing app modules so tests never read or write real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-interactive-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  { runTui, TAB_FILTERS },
  { DEFAULT_CONFIG },
  { getTheme, stripAnsi },
  { groupMcpServers },
  { getDoctorDisplayItems },
  { computeInMemoryDoctorDiagnostics },
] = await Promise.all([
  import('../../src/tui.js'),
  import('../../src/config.js'),
  import('../../src/ansi.js'),
  import('../../src/ecosystem.js'),
  import('../../src/tui/doctor.js'),
  import('../../src/doctor-worker.js'),
]);

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.rawModeHistory = [];
  stdin.setRawMode = (flag) => {
    stdin.rawModeHistory.push(Boolean(flag));
    return stdin;
  };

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
  const exitFn = (code) => {
    exitCodes.push(code);
  };

  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 5) {
  return waitForCondition(predicate, { timeoutMs, intervalMs: stepMs, throwOnTimeout: false });
}

async function assertWaitFor(predicate, label, timeoutMs = 2000) {
  const ok = await waitFor(predicate, timeoutMs);
  assert.equal(ok, true, `Timed out waiting for: ${label}`);
}

async function dismissModalAndWaitForRefresh(stdin, ctl, label, timeoutMs = 5000) {
  if (ctl.state.modal?.running) {
    await assertWaitFor(() => !ctl.state.modal?.running, `${label} finish running`, timeoutMs);
  }
  await sendKey(stdin, '\r', 40);
  await assertWaitFor(() => ctl.state.modal === null && !ctl.state.busy, label, timeoutMs);
  await ctl.waitForBackgroundHydration?.();
  await assertWaitFor(() => !ctl.state.busy, `${label} idle`, timeoutMs);
}

async function sendKey(stdin, seq, waitMs = 10) {
  stdin.write(seq);
  await flush(waitMs);
}

async function sendEsc(stdin, checkClosed = null) {
  stdin.write('\x1b');
  if (typeof checkClosed === 'function') {
    await waitFor(checkClosed, 1500);
  } else {
    // A bare Esc crosses two chained timers (input demuxer 30ms, then readline escapeCodeTimeout).
    // Two sequential waits stay ordered behind both on a stalled event loop; one long wait does not,
    // and the next key then merges into Meta+<key>.
    await flush(50);
    await flush(50);
  }
}

async function sendSgrMouse(stdin, btn, col, row, waitMs = 25) {
  stdin.write(`\x1b[<${btn};${col};${row}M`);
  await flush(waitMs);
}

function makeRichFixtures(tmpDir) {
  const skillA = path.join(tmpDir, 'skills-a', 'review', 'SKILL.md');
  const skillB = path.join(tmpDir, 'skills-b', 'review', 'SKILL.md');
  fs.mkdirSync(path.dirname(skillA), { recursive: true });
  fs.mkdirSync(path.dirname(skillB), { recursive: true });
  fs.writeFileSync(skillA, '# Review Skill\nline one\nline two\nversion: 1.0.0\n', 'utf8');
  fs.writeFileSync(skillB, '# Review Skill\nline one\nline two modified\nversion: 1.1.0\n', 'utf8');

  const cfgFile = path.join(tmpDir, 'claude.json');
  fs.writeFileSync(cfgFile, JSON.stringify({ theme: 'dark', mcpServers: { ctx: { command: 'npx' } } }, null, 2), 'utf8');

  const harnesses = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      binary: 'claude',
      installed: true,
      installedVersion: '1.0.10',
      latestVersion: '1.0.20',
      updateAvailable: true,
      updateStatus: 'outdated',
      status: 'outdated',
      activePath: path.join(tmpDir, 'bin', 'claude'),
      activeSource: 'npm',
      allSources: ['npm', 'volta'],
      homepage: 'https://docs.anthropic.com/en/docs/claude-code',
      updateAction: { label: 'npm i -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code@latest'] },
      repairAction: { label: 'npm i -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code@latest'] },
      doctorAction: { label: 'claude doctor', cmd: 'claude', args: ['doctor'] },
      installs: [
        { source: 'npm', path: path.join(tmpDir, 'bin', 'claude'), version: '1.0.10', active: true },
        {
          source: 'volta',
          path: path.join(tmpDir, 'volta', 'claude'),
          version: '1.0.8',
          active: false,
          removeAction: { label: 'volta uninstall @anthropic-ai/claude-code', cmd: 'volta', args: ['uninstall', '@anthropic-ai/claude-code'] },
        },
      ],
      hasDuplicates: true,
      duplicates: [
        {
          source: 'volta',
          path: path.join(tmpDir, 'volta', 'claude'),
          version: '1.0.8',
          sizeBytes: 2048,
          removeAction: { label: 'volta uninstall @anthropic-ai/claude-code', cmd: 'volta', args: ['uninstall', '@anthropic-ai/claude-code'] },
        },
      ],
      brokenInstall: false,
      archMismatch: true,
      arch: 'x64',
      hostArch: 'arm64',
      fixArchAction: { available: true, label: 'Reinstall arm64 binary', cmd: 'npm', args: ['i', '-g', '@anthropic-ai/claude-code@latest'] },
      addToPathAction: { dir: path.join(tmpDir, 'bin'), label: 'Add bin to User PATH' },
      notInPath: true,
      desktopApp: {
        id: 'claude-desktop',
        name: 'Claude Desktop',
        version: '0.9.1',
        source: 'winget',
        installPath: tmpDir,
        launchAction: { cmd: 'claude', args: [] },
      },
      diskFootprint: { totalBytes: 4096, cacheBytes: 1024, cacheDirs: [path.join(tmpDir, 'cache')] },
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      binary: 'codex',
      installed: true,
      installedVersion: '0.50.0',
      latestVersion: '0.50.0',
      status: 'ok',
      activePath: path.join(tmpDir, 'bin', 'codex'),
      activeSource: 'npm',
      allSources: ['npm'],
      homepage: 'https://github.com/openai/codex',
      updateAction: { label: 'npm i -g @openai/codex@latest', cmd: 'npm', args: ['i', '-g', '@openai/codex@latest'] },
      installs: [{ source: 'npm', path: path.join(tmpDir, 'bin', 'codex'), version: '0.50.0', active: true }],
      hasDuplicates: false,
      brokenInstall: false,
    },
  ];

  const utilities = [
    {
      id: 'ripgrep',
      name: 'ripgrep',
      category: 'utility',
      installed: true,
      installedVersion: '14.0.0',
      latestVersion: '14.1.0',
      updateAvailable: true,
      updateStatus: 'outdated',
      status: 'outdated',
      activePath: path.join(tmpDir, 'bin', 'rg'),
      activeSource: 'npm',
      homepage: 'https://github.com/BurntSushi/ripgrep',
      updateAction: { label: 'npm i -g @vscode/ripgrep@latest', cmd: 'npm', args: ['i', '-g', '@vscode/ripgrep@latest'] },
    },
  ];

  const desktopInfo = {
    available: true,
    appxAvailable: true,
    apps: [
      {
        id: 'claude-desktop',
        harnessId: 'claude-code',
        name: 'Claude Desktop',
        installed: true,
        version: '0.9.1',
        source: 'winget',
        installPath: tmpDir,
        launchAction: { cmd: 'claude', args: [] },
        runtime: { running: false, pidCount: 0, ramBytes: 0 },
      },
      {
        id: 'cursor-app',
        name: 'Cursor',
        installed: true,
        version: '0.45.0',
        source: 'installer',
        installPath: tmpDir,
        homepage: 'https://cursor.com',
        launchAction: { cmd: 'cursor', args: [] },
        runtime: { running: true, ramBytes: 128 * 1024 * 1024 },
      },
    ],
    installed: [
      {
        id: 'claude-desktop',
        harnessId: 'claude-code',
        name: 'Claude Desktop',
        installed: true,
        version: '0.9.1',
        source: 'winget',
        installPath: tmpDir,
        launchAction: { cmd: 'claude', args: [] },
        runtime: { running: false, pidCount: 0, ramBytes: 0 },
      },
      {
        id: 'cursor-app',
        name: 'Cursor',
        installed: true,
        version: '0.45.0',
        source: 'installer',
        installPath: tmpDir,
        homepage: 'https://cursor.com',
        launchAction: { cmd: 'cursor', args: [] },
        runtime: { running: true, ramBytes: 128 * 1024 * 1024 },
      },
    ],
  };

  const mcpServers = [
    {
      id: 'context7',
      name: 'context7',
      source: 'Claude Code',
      harness: 'Claude Code',
      harnessId: 'claude-code',
      transport: 'stdio',
      command: 'npx',
      args: ['-y', '@upstash/context7-mcp'],
      file: cfgFile,
      configPath: cfgFile,
      path: cfgFile,
      status: 'ok',
      enabled: true,
    },
  ];

  const ecosystem = {
    mcpServers,
    mcpGroups: groupMcpServers(mcpServers, harnesses),
    skills: [
      {
        id: 'review',
        name: 'review',
        harness: 'Claude Code',
        harnessId: 'claude-code',
        scope: 'user',
        path: skillA,
        paths: [skillA, skillB],
        duplicateStatus: 'diverged',
        version: '1.0.0',
        copies: [
          { path: skillA, harness: 'Claude Code', scope: 'user', hash: 'aaa111' },
          { path: skillB, harness: 'Codex CLI', scope: 'user', hash: 'bbb222' },
        ],
      },
    ],
    lsps: [
      {
        id: 'ts-ls',
        name: 'typescript-language-server',
        command: 'typescript-language-server',
        language: 'TypeScript',
        installed: true,
        inPath: false,
        broken: false,
        path: path.join(tmpDir, 'bin', 'typescript-language-server'),
        version: '4.3.3',
      },
    ],
    configs: [
      {
        id: 'claude-settings',
        name: 'Claude Settings',
        harness: 'Claude Code',
        harnessId: 'claude-code',
        path: cfgFile,
        exists: true,
        sizeBytes: 64,
      },
    ],
    hooks: [
      {
        harness: 'Claude Code',
        harnessId: 'claude-code',
        kind: 'hook',
        event: 'PreToolUse',
        name: 'lint-check',
        command: 'node lint.mjs',
        path: cfgFile,
        broken: false,
      },
    ],
  };

  const artifacts = [
    {
      name: 'claude-stale.old',
      path: path.join(tmpDir, 'claude-stale.old'),
      sizeBytes: 512,
      isDir: false,
    },
  ];

  const wslInfo = {
    available: true,
    distros: [
      { name: 'Ubuntu', state: 'Running', version: '2', isDefault: true },
      { name: 'Debian', state: 'Stopped', version: '2', isDefault: false },
    ],
  };

  const processInfo = {
    totalAiRamBytes: 256 * 1024 * 1024,
    byHarness: new Map([
      ['claude-code', { running: true, pidCount: 1, ramBytes: 128 * 1024 * 1024, pids: [1234] }],
    ]),
    byDesktop: new Map([
      ['cursor-app', { running: true, pidCount: 1, ramBytes: 128 * 1024 * 1024, pids: [5678] }],
    ]),
    processes: [
      { pid: 1234, name: 'claude', harnessId: 'claude-code', ramBytes: 128 * 1024 * 1024 },
      { pid: 5678, name: 'cursor', harnessId: 'cursor-app', ramBytes: 128 * 1024 * 1024 },
    ],
    wslVm: { running: true, ramBytes: 512 * 1024 * 1024 },
  };

  return { harnesses, utilities, desktopInfo, ecosystem, artifacts, wslInfo, processInfo, skillA, skillB, cfgFile };
}

function createMockServices(fixtures, overrides = {}) {
  let storedConfig = {
    ...DEFAULT_CONFIG,
    viewMode: 'full',
    detectDesktopApps: true,
    mouse: true,
    theme: 'midnight',
    reducedMotion: true,
    ...overrides.initialConfig,
  };

  const calls = {
    saveConfig: [],
    saveConfigSafe: [],
    replaceConfigSafe: [],
    openExternalTarget: [],
    copyToClipboardAsync: [],
    updateHostHarness: [],
    installDiscoverHarness: [],
    repairHostHarness: [],
    runNativeDoctor: [],
    removeInstallAction: [],
    cleanLeftoverArtifacts: [],
    scanWslDistro: [],
    fetchReleaseNotes: [],
    launchDesktopApp: [],
    runSelfUpdate: [],
    fixHarnessArch: [],
    addDirToUserPath: [],
    terminateWslDistro: [],
    runDoctorDiagnostics: [],
  };

  const services = {
    configFileExists: () => true,
    loadConfig: () => ({ ...storedConfig }),
    saveConfig: (patch) => {
      calls.saveConfig.push(patch);
      storedConfig = { ...storedConfig, ...patch };
      return { ok: true, config: { ...storedConfig } };
    },
    saveConfigSafe: (patch) => {
      calls.saveConfigSafe.push(patch);
      storedConfig = { ...storedConfig, ...patch };
      return { ok: true, config: { ...storedConfig } };
    },
    replaceConfigSafe: (nextCfg) => {
      calls.replaceConfigSafe.push(nextCfg);
      storedConfig = { ...DEFAULT_CONFIG, ...nextCfg };
      return { ok: true, config: { ...storedConfig } };
    },
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
    attachDiskFootprints: () => {},
    scanHostHarnessesFast: async () => ({ harnesses: fixtures.harnesses, artifacts: fixtures.artifacts }),
    scanHostHarnesses: async () => ({ harnesses: fixtures.harnesses, artifacts: fixtures.artifacts }),
    listWslDistros: async () => fixtures.wslInfo,
    scanWslDistro: async (name) => {
      calls.scanWslDistro.push(name);
      return {
        scanned: true,
        distro: name,
        harnesses: [
          {
            id: 'claude-code',
            name: 'Claude Code',
            installedVersion: '1.0.9',
            activePath: '/usr/local/bin/claude',
            updateAction: { label: 'npm i -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['i', '-g'] },
          },
        ],
        mcps: [],
        skills: [],
        lsps: [],
      };
    },
    scanDesktopApps: async () => fixtures.desktopInfo,
    scanRunningProcesses: async () => fixtures.processInfo,
    scanInstalledUtilitiesAsync: async () => fixtures.utilities,
    scanEcosystem: () => fixtures.ecosystem,
    runDoctorDiagnostics: async (opts = {}) => {
      calls.runDoctorDiagnostics.push(opts);
      const inMem = computeInMemoryDoctorDiagnostics({
        harnesses: opts.harnesses ?? fixtures.harnesses,
        artifacts: opts.artifacts ?? fixtures.artifacts,
        ecosystem: opts.ecosystem ?? fixtures.ecosystem,
        desktopInfo: opts.desktopInfo ?? fixtures.desktopInfo,
        detectDesktopApps: opts.detectDesktopApps ?? true,
        utilities: opts.utilities ?? fixtures.utilities,
        keepLatestOldBackup: opts.keepLatestOldBackup !== false,
      });
      return { ...inMem, pendingFsScan: false };
    },
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => ({
      currentVersion: '2.5.0',
      latestVersion: '2.6.0',
      updateAvailable: true,
      releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0',
    }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
    fetchReleaseNotes: async (h) => {
      calls.fetchReleaseNotes.push(h.id);
      return {
        ok: true,
        tag: `v${h.latestVersion || '1.0.20'}`,
        url: 'https://github.com/anthropics/claude-code/releases',
        body: '## Highlights\n- Faster streaming\n- Bug fixes\n',
      };
    },
    copyToClipboardAsync: async (text) => {
      calls.copyToClipboardAsync.push(text);
      return true;
    },
    openExternalTarget: (target, reveal) => {
      calls.openExternalTarget.push({ target, reveal });
      return { ok: true };
    },
    updateHostHarness: async (h, onLine) => {
      calls.updateHostHarness.push(h.id || h.name);
      onLine?.(`Updating ${h.name}...\n`);
      return { ok: true, code: 0 };
    },
    installDiscoverHarness: async (it, onLine) => {
      calls.installDiscoverHarness.push(it.id || it.name);
      onLine?.(`Installing ${it.name}...\n`);
      return { ok: true, code: 0 };
    },
    updateWslHarness: async (h, onLine) => {
      onLine?.(`Updating WSL ${h.name}...\n`);
      return { ok: true, code: 0 };
    },
    repairHostHarness: async (h, onLine) => {
      calls.repairHostHarness.push(h.id || h.name);
      onLine?.(`Repairing ${h.name}...\n`);
      return { ok: true, code: 0 };
    },
    runNativeDoctor: async (h, onLine) => {
      calls.runNativeDoctor.push(h.id || h.name);
      onLine?.(`Doctor OK for ${h.name}\n`);
      return { ok: true, code: 0 };
    },
    fixHarnessArch: async (h, onLine) => {
      calls.fixHarnessArch.push(h.id);
      onLine?.('Arch fixed\n');
      return { ok: true, code: 0 };
    },
    removeInstallAction: async (act, onLine) => {
      calls.removeInstallAction.push(act?.label || 'remove');
      onLine?.('Removed duplicate\n');
      return { ok: true, code: 0 };
    },
    addDirToUserPath: async (dir, onLine) => {
      calls.addDirToUserPath.push(dir);
      onLine?.(`Added ${dir} to PATH\n`);
      return { ok: true, code: 0 };
    },
    cleanLeftoverArtifacts: (arts) => {
      calls.cleanLeftoverArtifacts.push(arts.length);
      return { removed: arts.length, failed: 0, freedBytes: 512, errors: [] };
    },
    runStreamingCommand: async (_cmd, _args, { onLine }) => {
      onLine?.('Streaming OK\n');
      return { ok: true, code: 0 };
    },
    runSelfUpdate: async (onLine) => {
      calls.runSelfUpdate.push(true);
      onLine?.('Self-updated\n');
      return { ok: true, code: 0 };
    },
    launchDesktopApp: (app) => {
      calls.launchDesktopApp.push(app?.name || app?.id);
      return { ok: true };
    },
    pruneHarnessCache: () => ({ ok: true, freedBytes: 1024, removed: 1, errors: [] }),
    scanRecentSessions: () => [
      {
        id: 'sess-1',
        harnessId: 'claude-code',
        title: 'Fix tests',
        cwd: process.cwd(),
        mtimeMs: Date.now() - 60_000,
        resumeLabel: 'claude --resume sess-1',
      },
    ],
    openSessionInTerminal: () => ({ ok: true }),
    terminateWslDistro: async (name) => {
      calls.terminateWslDistro.push(name);
      return { ok: true };
    },
    shutdownWsl: async () => ({ ok: true }),
    shouldEmitTerminalOsc: () => false,
    shouldEmitOscProgress: () => true,
    ...overrides.services,
  };

  return { services, calls, getConfig: () => storedConfig };
}

test('runTui: returns null safely for non-TTY injected streams without mutating process.exitCode', async () => {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = false;
  stdout.isTTY = false;
  const res = await runTui({ stdin, stdout });
  assert.equal(res, null);
});

test('runTui: full startup refreshAll, search typing/paste/clear, detail popup, theme preview/revert/save, prefs, notices, palette, simple/full toggle', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-1-'));
  const tty = createMockTty({ cols: 120, rows: 34 });
  const fixtures = makeRichFixtures(tmpDir);
  const { services, calls } = createMockServices(fixtures);

  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services,
    });

    assert.equal(ctl.state.loading, false);
    assert.deepEqual(calls.scanWslDistro, ['Ubuntu'], 'Startup refreshAll must only scan Running WSL distros, never Stopped ones');
    assert.equal(tty.stdin.rawModeHistory[0], true, 'TUI must enter raw mode');
    assert.ok(tty.stdout.getOutput().includes('\x1b[?1049h'), 'TUI must enter alt-screen');

    // 1. Live search `/`, typing, backspace, bracketed paste, Enter confirm, Esc clear
    await sendKey(tty.stdin, '/');
    assert.equal(ctl.state.filtering, true);
    await sendKey(tty.stdin, 'cla');
    assert.equal(ctl.state.filter, 'cla');
    await sendKey(tty.stdin, '\x7f'); // backspace
    assert.equal(ctl.state.filter, 'cl');
    await sendKey(tty.stdin, '\x1b[200~aude\x1b[201~'); // bracketed paste
    assert.equal(ctl.state.filter, 'claude');
    await sendKey(tty.stdin, '\r');
    assert.equal(ctl.state.filtering, false);
    assert.equal(ctl.state.filter, 'claude');
    await sendEsc(tty.stdin, () => ctl.state.filter === '');
    assert.equal(ctl.state.filter, '', 'Esc must clear active filter');

    // 2. Centered Detail Popup (`Space` / `I`), scroll, copy, close
    await sendKey(tty.stdin, ' ');
    assert.ok(ctl.state.detailPopup, 'Space must open detail popup');
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'k');
    await sendKey(tty.stdin, '\x1b[6~'); // PgDn
    await sendKey(tty.stdin, '\x1b[5~'); // PgUp
    await sendKey(tty.stdin, '\x1b[H'); // Home
    await sendKey(tty.stdin, '\x1b[F'); // End
    await sendKey(tty.stdin, 'c');
    assert.ok(calls.copyToClipboardAsync.length >= 1, 'Pressing c in detail popup must copy primary target');
    await sendKey(tty.stdin, ' ');
    assert.equal(ctl.state.detailPopup, null, 'Space must close detail popup');
    await sendKey(tty.stdin, 'I');
    assert.ok(ctl.state.detailPopup, 'I must open detail popup');
    await sendEsc(tty.stdin, () => ctl.state.detailPopup === null);
    assert.equal(ctl.state.detailPopup, null);

    // 3. Live Theme Selector (`t`): preview next theme + Esc revert + reopen + Enter save
    const origThemeId = getTheme().id;
    await sendKey(tty.stdin, 't');
    assert.ok(ctl.state.themeModal, 't must open theme selector');
    await sendKey(tty.stdin, '\x1b[B'); // Down arrow -> live preview
    const previewThemeId = getTheme().id;
    assert.notEqual(previewThemeId, origThemeId, 'Moving selection in theme modal must live-preview new theme');
    await sendEsc(tty.stdin, () => ctl.state.themeModal === null);
    assert.equal(ctl.state.themeModal, null);
    assert.equal(getTheme().id, origThemeId, 'Esc in theme modal must revert live preview');

    await sendKey(tty.stdin, 't');
    await sendKey(tty.stdin, '\x1b[B');
    const chosenId = getTheme().id;
    await sendKey(tty.stdin, '\r');
    assert.equal(ctl.state.themeModal, null);
    assert.equal(getTheme().id, chosenId, 'Enter in theme modal must commit theme');
    assert.ok(calls.saveConfig.some((p) => p.theme === chosenId), 'Theme selection must persist via saveConfig');

    // 4. Preferences modal (`P`): navigate, toggle, search/paste, close
    await sendKey(tty.stdin, 'P');
    assert.ok(ctl.state.settingsModal, 'P must open Preferences modal');
    await sendKey(tty.stdin, '\x1b[B');
    await sendKey(tty.stdin, '\x1b[A');
    await sendKey(tty.stdin, '\r'); // toggle first setting
    await sendKey(tty.stdin, '/');
    await sendKey(tty.stdin, '\x1b[200~mouse\x1b[201~');
    await sendEsc(tty.stdin, () => !ctl.state.settingsModal?.searchQuery); // clear settings search
    await sendEsc(tty.stdin, () => ctl.state.settingsModal === null); // close settings
    assert.equal(ctl.state.settingsModal, null);

    // 5. Notices modal (`N`): open, scroll, copy (`c`), clear (`X`), close
    await sendKey(tty.stdin, 'N');
    assert.ok(ctl.state.noticesModal, 'N must open Notices modal');
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'k');
    await sendKey(tty.stdin, 'c');
    assert.ok(ctl.state.noticeHistory.length > 0, 'c in Notices modal must copy without clearing notice history');
    await sendKey(tty.stdin, 'X');
    assert.equal(ctl.state.noticeHistory.length, 0, 'X in Notices modal must clear notice history');
    await sendEsc(tty.stdin, () => ctl.state.noticesModal === null);
    assert.equal(ctl.state.noticesModal, null);

    // 6. Command Palette (`:`): filter, paste, execute command
    await sendKey(tty.stdin, ':');
    assert.ok(ctl.state.paletteModal, ': must open Command Palette');
    await sendKey(tty.stdin, '\x1b[200~notices\x1b[201~');
    await sendKey(tty.stdin, '\r');
    assert.equal(ctl.state.paletteModal, null);
    assert.ok(ctl.state.noticesModal, 'Executing Notices from Command Palette must open Notices modal');
    await sendKey(tty.stdin, 'N');
    assert.equal(ctl.state.noticesModal, null);

    // 7. Simple <-> Full View toggle (`V`), Help (`?`), Processes (`p`)
    const beforeV = ctl.state.effectiveUi.viewMode;
    await sendKey(tty.stdin, 'V');
    assert.notEqual(ctl.state.effectiveUi.viewMode, beforeV, 'V must toggle Simple <-> Full view mode');
    await sendKey(tty.stdin, 'V');
    assert.equal(ctl.state.effectiveUi.viewMode, beforeV, 'Second V must toggle view mode back');

    await sendKey(tty.stdin, '?');
    assert.equal(ctl.state.showHelp, true);
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'k');
    await sendKey(tty.stdin, '?');
    assert.equal(ctl.state.showHelp, false);

    await sendKey(tty.stdin, 'M');
    assert.equal(ctl.state.psModal, true, 'M must open Live AI RAM / Processes modal');
    await sendKey(tty.stdin, 'r');
    await sendEsc(tty.stdin, () => ctl.state.psModal === false);
    assert.equal(ctl.state.psModal, false);

    // 8. Clean `q` exit
    await sendKey(tty.stdin, 'q');
    assert.deepEqual(tty.exitCodes, [0]);
    assert.equal(tty.stdin.rawModeHistory.at(-1), false, 'q exit must restore raw mode off');
    assert.ok(tty.stdout.getOutput().includes('\x1b[?1049l'), 'q exit must leave alt-screen');
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});

test('runTui: batch selection (b/B), scoped update confirm + log modal, Discover Skills category cycling (c/C), Ecosystem diff modal (v), Doctor & Action Menus', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-2-'));
  const tty = createMockTty({ cols: 120, rows: 34 });
  const fixtures = makeRichFixtures(tmpDir);
  const { services, calls } = createMockServices(fixtures);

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
      initialState: {
        harnesses: fixtures.harnesses,
        utilities: fixtures.utilities,
        desktopInfo: fixtures.desktopInfo,
        ecosystem: fixtures.ecosystem,
        artifacts: fixtures.artifacts,
        wslInfo: fixtures.wslInfo,
        processInfo: fixtures.processInfo,
        selfUpdate: { currentVersion: '2.5.0', latestVersion: '2.6.0', updateAvailable: true, releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases' },
      },
      services,
    });

    // 1. Batch select single item (`b`), toggle all visible outdated (`B`), trigger batch confirm (`u`) and scoped update (`U`)
    await sendKey(tty.stdin, 'b');
    assert.equal(ctl.state.batchSelected.size, 1, 'b must toggle batch selection on outdated item');
    await sendKey(tty.stdin, 'B');
    assert.ok(ctl.state.batchSelected.size >= 1, 'B must select visible outdated items');
    await sendKey(tty.stdin, 'u');
    assert.ok(ctl.state.confirm, 'u with batch selection must open batch update confirmation modal');
    await sendKey(tty.stdin, '\t'); // cycle confirm button
    await sendKey(tty.stdin, '\x1b[D'); // back to Yes
    await sendKey(tty.stdin, 'y', 80); // confirm and run update modal
    assert.ok(calls.updateHostHarness.length >= 1, 'Confirming batch update must invoke updateHostHarness');
    if (ctl.state.modal) {
      await sendKey(tty.stdin, 'j');
      await sendKey(tty.stdin, 'k');
      await sendKey(tty.stdin, '\x1b[6~'); // PgDn
      await sendKey(tty.stdin, '\x1b[5~'); // PgUp
      await sendKey(tty.stdin, '\x1b[H'); // Home
      await sendKey(tty.stdin, 'G'); // End
      await sendKey(tty.stdin, 'c');
      await sendKey(tty.stdin, 'a'); // troubleshoot agent picker (or notice if none)
      if (ctl.state.actionMenu) await sendEsc(tty.stdin);
      await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Batch update modal close');
    }
    assert.equal(ctl.state.modal, null);

    // Scoped update all (`U`) + cancel via `n`
    await sendKey(tty.stdin, 'U');
    assert.ok(ctl.state.confirm, 'U must open scoped update confirmation modal');
    await sendKey(tty.stdin, 'n');
    assert.equal(ctl.state.confirm, null, 'n must cancel confirmation modal');

    // 2. Installed Action Menu (`Enter`) + release notes (`n`) + homepage (`o`) + sort (`s`)
    await sendKey(tty.stdin, 's'); // cycle sort
    await sendKey(tty.stdin, '\r');
    assert.ok(ctl.state.actionMenu, 'Enter must open Action Menu');
    await sendKey(tty.stdin, '\x1b[B');
    await sendEsc(tty.stdin);
    assert.equal(ctl.state.actionMenu, null);

    // Release notes modal on selected CLI harness
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'n', 60);
    if (ctl.state.textModal) {
      await sendKey(tty.stdin, 'j');
      await sendKey(tty.stdin, 'k');
      await sendKey(tty.stdin, 'c');
      await sendEsc(tty.stdin);
      assert.equal(ctl.state.textModal, null);
    }

    // 3. Switch to Discover (`2`) -> Skills filter -> `c`/`C` skill category sub-filter cycling + batch select
    await sendKey(tty.stdin, '2');
    assert.equal(ctl.state.tab, 1);
    ctl.state.tabFilter.discover = 'skill';
    ctl.render();
    assert.equal(ctl.state.discoverSkillCategory, 'all');
    await sendKey(tty.stdin, 'c');
    assert.notEqual(ctl.state.discoverSkillCategory, 'all', 'c must cycle Discover Skills sub-category forward');
    const afterC = ctl.state.discoverSkillCategory;
    await sendKey(tty.stdin, 'C');
    assert.equal(ctl.state.discoverSkillCategory, 'all', 'C must cycle Discover Skills sub-category backward');
    assert.notEqual(afterC, 'all');
    await sendKey(tty.stdin, 'H'); // toggle hide installed
    await sendKey(tty.stdin, 'L'); // toggle discover limit
    await sendKey(tty.stdin, 'b'); // batch-select a discover item
    if (ctl.state.batchSelected.size > 0) {
      await sendKey(tty.stdin, 'i'); // open batch install confirm
      if (ctl.state.confirm) {
        await sendKey(tty.stdin, 'y', 80);
        if (ctl.state.modal) await sendKey(tty.stdin, '\r', 80);
      }
    }

    // 4. Switch to Doctor (`3`) -> inspect, filter, sort, Action Menu, copy report (`c`)
    await sendKey(tty.stdin, '3');
    assert.equal(ctl.state.tab, 2);
    await sendKey(tty.stdin, 's');
    await sendKey(tty.stdin, 'c'); // copy redacted doctor report
    await sendKey(tty.stdin, '\r'); // open doctor action menu
    if (ctl.state.actionMenu) {
      await sendEsc(tty.stdin);
    }

    // 5. Switch to Ecosystem (`4`) -> toggles (`G`, `H`, `b`), Skills section -> Diff Viewer (`v`)
    await sendKey(tty.stdin, '4');
    assert.equal(ctl.state.tab, 3);
    await sendKey(tty.stdin, 'G');
    await sendKey(tty.stdin, 'H');
    await sendKey(tty.stdin, 'b');
    ctl.state.ecosystemHarnessPivot = 'all';
    ctl.state.tabFilter.ecosystem = 'skill';
    ctl.state.selected[3] = 0;
    ctl.render();

    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, 'v on multi-copy skill must open Diff Viewer modal');
    const initMode = ctl.state.diffModal.mode;
    await sendKey(tty.stdin, 's');
    assert.notEqual(ctl.state.diffModal.mode, initMode, 's must toggle side-by-side / unified diff mode');
    await sendKey(tty.stdin, 'f'); // toggle changes-only
    await sendKey(tty.stdin, 'n'); // next hunk
    await sendKey(tty.stdin, 'N'); // prev hunk
    await sendKey(tty.stdin, ']'); // next pair
    await sendKey(tty.stdin, '['); // prev pair
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'k');
    await sendKey(tty.stdin, '\x1b[6~'); // PgDn
    await sendKey(tty.stdin, '\x1b[5~'); // PgUp
    await sendKey(tty.stdin, 'c'); // copy diff
    await sendSgrMouse(tty.stdin, 65, 60, 14); // wheel down in diff modal
    await sendSgrMouse(tty.stdin, 64, 60, 14); // wheel up in diff modal
    await sendEsc(tty.stdin, () => ctl.state.diffModal === null);
    assert.equal(ctl.state.diffModal, null, 'Esc must close Diff Viewer modal');

    // Preview modal (`Enter` -> preview or `Space` detail)
    await sendKey(tty.stdin, '\r');
    if (ctl.state.actionMenu) {
      await sendEsc(tty.stdin);
    }

    await sendKey(tty.stdin, 'q');
    assert.deepEqual(tty.exitCodes, [0]);
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});

test('runTui: SGR mouse clicks & wheel scrolling, resize clamping (<60x18 lock), and SIGINT/SIGTERM terminal restoration', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-3-'));
  const fixtures = makeRichFixtures(tmpDir);

  // Part A: SGR mouse clicks, wheel, and resize clamping
  {
    const tty = createMockTty({ cols: 120, rows: 34 });
    // Keep the Linux CI catalog even when the host already has the CLIs installed.
    const { services } = createMockServices(fixtures, {
      services: { discoverOptions: { platform: 'linux', hostProbes: false } },
    });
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
        initialState: {
          harnesses: fixtures.harnesses,
          utilities: fixtures.utilities,
          desktopInfo: fixtures.desktopInfo,
          ecosystem: fixtures.ecosystem,
          artifacts: fixtures.artifacts,
          wslInfo: fixtures.wslInfo,
          processInfo: fixtures.processInfo,
        },
        services,
      });

      const hm0 = ctl.getLastHitMap();
      assert.ok(hm0.tabs.length >= 2, 'HitMap must include tab bounds');

      // Click Discover tab
      const discoverTab = hm0.tabs.find((t) => t.tabId === 'discover');
      assert.ok(discoverTab);
      await sendSgrMouse(tty.stdin, 0, discoverTab.startCol, discoverTab.row);
      assert.equal(ctl.state.tab, 1, 'Clicking Discover tab must switch active tab');

      // Click Skills filter pill on Discover, then click a Skill Category Sub-Filter pill
      // At 120 columns Skills can be more than one page away.
      const findSkills = () => ctl.getLastHitMap().filterPills.find((p) => p.filterId === 'skill');
      let offset = 0;
      while (!findSkills()) {
        const next = ctl.getLastHitMap().filterPillArrows.find((a) => a.dir === 'right');
        assert.ok(next, 'Offscreen Skills needs a clickable scroll arrow');
        assert.ok(next.targetOffset > offset && next.targetOffset < TAB_FILTERS.discover.length,
          'Discover scroll arrow must advance within the filter list');
        offset = next.targetOffset;
        await sendSgrMouse(tty.stdin, 0, next.startCol, next.row);
      }
      const skillPill = findSkills();
      assert.ok(skillPill, 'Discover tab must register clickable Skills filter pill');
      await sendSgrMouse(tty.stdin, 0, skillPill.startCol, skillPill.row);
      assert.equal(ctl.state.tabFilter.discover, 'skill');
      const hmSkill = ctl.getLastHitMap();
      assert.ok(hmSkill.skillCategoryPills.length >= 2, 'Discover Skills must register clickable skillCategoryPills');
      const secondCat = hmSkill.skillCategoryPills[1];
      await sendSgrMouse(tty.stdin, 0, secondCat.startCol, secondCat.row);
      assert.equal(ctl.state.discoverSkillCategory, secondCat.categoryId, 'Clicking skill category pill must filter skills');

      // Click Installed tab back, click a row twice (double-click opens Action Menu), click outside to dismiss
      const hm1 = ctl.getLastHitMap();
      const instTab = hm1.tabs.find((t) => t.tabId === 'installed');
      await sendSgrMouse(tty.stdin, 0, instTab.startCol, instTab.row);
      assert.equal(ctl.state.tab, 0);

      const hmInst = ctl.getLastHitMap();
      if (hmInst.rows.length > 0) {
        const r0 = hmInst.rows[0];
        await sendSgrMouse(tty.stdin, 0, r0.startCol + 1, r0.row);
        await sendSgrMouse(tty.stdin, 0, r0.startCol + 1, r0.row);
        assert.ok(ctl.state.actionMenu, 'Double-clicking a table row must open Action Menu');
        await sendSgrMouse(tty.stdin, 0, 1, 1); // outside click dismisses Action Menu
        assert.equal(ctl.state.actionMenu, null);
      }

      // Mouse wheel on table and inspector
      await sendSgrMouse(tty.stdin, 65, 10, 12); // wheel down
      await sendSgrMouse(tty.stdin, 64, 10, 12); // wheel up
      if (hmInst.inspectorBounds) {
        const ib = hmInst.inspectorBounds;
        await sendSgrMouse(tty.stdin, 65, ib.startCol + 2, ib.startRow + 2);
        await sendSgrMouse(tty.stdin, 64, ib.startCol + 2, ib.startRow + 2);
      }

      // Click the Row 1 theme pill (#754: moved from Row 2), then outside click to cancel
      const themeChip = (hmInst.topChips || []).find((ch) => ch.id === 'theme');
      if (themeChip) {
        await sendSgrMouse(tty.stdin, 0, themeChip.startCol, themeChip.row);
        assert.ok(ctl.state.themeModal);
        await sendSgrMouse(tty.stdin, 0, 1, 1);
        assert.equal(ctl.state.themeModal, null);
      }

      // Click prefs button, then outside click to close
      if (hmInst.prefsBtn) {
        await sendSgrMouse(tty.stdin, 0, hmInst.prefsBtn.startCol, hmInst.prefsBtn.row);
        assert.ok(ctl.state.settingsModal);
        await sendSgrMouse(tty.stdin, 0, 1, 1);
        assert.equal(ctl.state.settingsModal, null);
      }
      assert.ok(themeChip, '#754: Full View at 120 cols shows the clickable Row 1 theme pill');

      // #754: palette hotkey entries replay their key through the dispatcher (`s` cycles the sort)
      const sortBefore = ctl.state.tabSort?.installed;
      await sendKey(tty.stdin, ':');
      assert.ok(ctl.state.paletteModal, ': must open the Command Palette');
      for (const ch of 'Cycle Sort Order') await sendKey(tty.stdin, ch, 5);
      await sendKey(tty.stdin, '\r', 60);
      assert.equal(ctl.state.paletteModal, null, 'running a palette entry closes the palette');
      assert.notEqual(ctl.state.tabSort?.installed, sortBefore, 'palette "Cycle Sort Order" must act like the s hotkey');

      // Click help button, then click to close
      if (hmInst.helpBtn) {
        await sendSgrMouse(tty.stdin, 0, hmInst.helpBtn.startCol, hmInst.helpBtn.row);
        assert.equal(ctl.state.showHelp, true);
        await sendSgrMouse(tty.stdin, 0, 10, 10);
        assert.equal(ctl.state.showHelp, false);
      }

      // Resize clamping: shrink below 60x18 -> normal keys locked, small-terminal notice rendered
      tty.stdout.clearOutput();
      tty.stdout.columns = 50;
      tty.stdout.rows = 14;
      tty.stdout.emit('resize');
      await flush(25);
      assert.ok(tty.stdout.getPlain().includes('Terminal too small') || tty.stdout.getPlain().includes('60'), 'Shrink below 60x18 must render small-terminal lock');
      await sendKey(tty.stdin, 'P');
      assert.equal(ctl.state.settingsModal, null, 'Small-terminal lock must block normal modal shortcuts');
      await sendKey(tty.stdin, 'q');
      assert.deepEqual(tty.exitCodes, [0], 'q must still exit during small-terminal lock');
    } finally {
      ctl?.exitAltScreen?.();
    }
  }

  // Part B: SIGINT and SIGTERM terminal restoration via signalTarget
  for (const [sig, expectedCode] of [
    ['SIGINT', 130],
    ['SIGTERM', 143],
  ]) {
    const tty = createMockTty({ cols: 100, rows: 30 });
    const { services } = createMockServices(fixtures);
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
        initialState: { harnesses: fixtures.harnesses },
        services,
      });
      tty.stdout.clearOutput();
      tty.signalTarget.emit(sig);
      const code = await ctl.waitForExit();
      assert.equal(code, expectedCode, `${sig} must exit with code ${expectedCode}`);
      const out = tty.stdout.getOutput();
      assert.ok(out.includes('\x1b[?1049l'), `${sig} must emit alt-screen exit`);
      assert.ok(out.includes('\x1b[?25h'), `${sig} must emit cursor show`);
      assert.ok(out.includes('\x1b[?1000l') && out.includes('\x1b[?1006l'), `${sig} must disable mouse tracking`);
      assert.ok(out.includes('\x1b[?2004l'), `${sig} must disable bracketed paste`);
      assert.ok(out.includes('\x1b]9;4;0'), `${sig} must clear OSC 9;4 progress`);
      assert.equal(tty.stdin.rawModeHistory.at(-1), false, `${sig} must restore raw mode off`);
    } finally {
      ctl?.exitAltScreen?.();
    }
  }

  rmTemp(tmpDir);
});

test('runTui: Welcome modal lifecycle, Action Menu execution across tabs, Dedupe Picker, WSL pill, Doctor batch fixes & modal mouse interactions', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-4-'));
  const fixtures = makeRichFixtures(tmpDir);

  // Part A: First-run Welcome Modal (scroll, continue -> closes cleanly and persists)
  {
    const tty = createMockTty({ cols: 120, rows: 34 });
    const { services, calls } = createMockServices(fixtures, {
      services: {
        configFileExists: () => false,
      },
    });
    let ctl;
    try {
      ctl = await runTui({
        stdin: tty.stdin,
        stdout: tty.stdout,
        signalTarget: tty.signalTarget,
        exitFn: tty.exitFn,
        env: {},
        escapeCodeTimeout: 10,
        skipInitialRefresh: true,
        initialState: { harnesses: fixtures.harnesses },
        services,
      });
      assert.ok(ctl.state.welcomeModal, 'First run without config must open Welcome modal');
      await sendSgrMouse(tty.stdin, 65, 60, 16); // wheel down in welcome modal
      await sendSgrMouse(tty.stdin, 64, 60, 16); // wheel up in welcome modal
      await sendKey(tty.stdin, 'j');
      await sendKey(tty.stdin, 'k');
      await sendKey(tty.stdin, '\r'); // finish welcome
      assert.equal(ctl.state.welcomeModal, null, 'Enter on Welcome modal must dismiss it');
      assert.ok(calls.saveConfigSafe.length >= 1, 'Welcome completion must persist via injected saveConfigSafe, never real user config');
      await sendKey(tty.stdin, 'q');
    } finally {
      ctl?.exitAltScreen?.();
    }
  }

  // Part B: Deep Action Menu, Dedupe Picker, Settings modal mouse, Confirm modal mouse, Doctor/Ecosystem/WSL actions
  {
    const tty = createMockTty({ cols: 120, rows: 34 });
    const { services, calls } = createMockServices(fixtures);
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
        initialState: {
          harnesses: fixtures.harnesses,
          utilities: fixtures.utilities,
          desktopInfo: fixtures.desktopInfo,
          ecosystem: fixtures.ecosystem,
          artifacts: fixtures.artifacts,
          wslInfo: fixtures.wslInfo,
          processInfo: fixtures.processInfo,
          selfUpdate: {
            currentVersion: '2.5.0',
            latestVersion: '2.6.0',
            updateAvailable: true,
            releaseUrl: 'https://github.com/littledog-inds/harness-mgr/releases/tag/v2.6.0',
          },
        },
        services,
      });

      // Installed shortcuts on Claude Code (index 0):
      // `x` dedupe picker -> select item 0 (keep ACTIVE) -> Enter -> confirm -> cancel
      await sendKey(tty.stdin, 'x');
      if (ctl.state.picker) {
        await sendKey(tty.stdin, 'j');
        await sendKey(tty.stdin, 'k');
        await sendKey(tty.stdin, '\r'); // opens dedupe confirm
        if (ctl.state.confirm) {
          const cb = ctl.getLastHitMap().confirmBtns;
          if (cb) {
            await sendSgrMouse(tty.stdin, 0, cb.noStart, cb.row);
          } else {
            await sendKey(tty.stdin, 'n');
          }
          assert.equal(ctl.state.confirm, null);
        }
        if (ctl.state.picker) await sendEsc(tty.stdin, () => ctl.state.picker === null);
      }

      // `p` add-to-PATH confirm -> confirm via Yes mouse button
      await sendKey(tty.stdin, 'p');
      if (ctl.state.confirm) {
        const cb = ctl.getLastHitMap().confirmBtns;
        if (cb) {
          await sendSgrMouse(tty.stdin, 0, cb.yesStart, cb.row, 60);
        } else {
          await sendKey(tty.stdin, 'y', 60);
        }
        if (ctl.state.modal) await sendKey(tty.stdin, '\r', 60);
      }

      // `o` homepage, `l` launch desktop app, `d` native doctor
      await sendKey(tty.stdin, 'o');
      assert.ok(calls.openExternalTarget.length >= 1, 'o must open homepage');
      await sendKey(tty.stdin, 'l');
      assert.ok(calls.launchDesktopApp.length >= 1, 'l must launch linked desktop app');
      await sendKey(tty.stdin, 'd', 60);
      assert.ok(calls.runNativeDoctor.length >= 1, 'd must run native doctor');
      if (ctl.state.modal) await sendKey(tty.stdin, '\r', 60);

      // Action menu on CLI: inspect actions and execute several safe entries (sessions, pin, arch fix, prune cache)
      await sendKey(tty.stdin, '\r');
      assert.ok(ctl.state.actionMenu);
      const cliActions = ctl.state.actionMenu.actions || [];
      assert.ok(cliActions.length >= 3, 'CLI Action Menu must offer multiple actions');
      for (const act of cliActions) {
        if (/sessions|pin|fix arch|prune cache/i.test(act.label || '')) {
          await act.run();
          if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
          if (ctl.state.actionMenu) await sendEsc(tty.stdin);
          if (ctl.state.modal) await sendKey(tty.stdin, '\r', 60);
        }
      }
      if (ctl.state.actionMenu) await sendEsc(tty.stdin);

      // Click top chips (self-update button, RAM chip, Doctor chip)
      const hmTop = ctl.getLastHitMap();
      if (hmTop.selfUpdateBtn) {
        await sendSgrMouse(tty.stdin, 0, hmTop.selfUpdateBtn.startCol, hmTop.selfUpdateBtn.row);
        if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
      }
      const ramChip = (hmTop.topChips || []).find((ch) => ch.id === 'ram');
      if (ramChip) {
        await sendSgrMouse(tty.stdin, 0, ramChip.startCol, ramChip.row);
        assert.equal(ctl.state.psModal, true);
        await sendEsc(tty.stdin);
      }

      // Mouse interactions inside Settings Modal (categories, items, wheel, reset)
      await sendKey(tty.stdin, 'P');
      assert.ok(ctl.state.settingsModal);
      const hmSet = ctl.getLastHitMap();
      if (hmSet.settingsCategories?.length > 1) {
        const cat1 = hmSet.settingsCategories[1];
        await sendSgrMouse(tty.stdin, 0, cat1.startCol, cat1.rowStart);
      }
      await sendSgrMouse(tty.stdin, 65, 60, 14);
      await sendSgrMouse(tty.stdin, 64, 60, 14);
      if (hmSet.modalItems?.length > 0) {
        const mi = hmSet.modalItems[0];
        await sendSgrMouse(tty.stdin, 0, mi.startCol, mi.rowStart);
      }
      await sendEsc(tty.stdin);

      // Mouse interactions inside Theme Modal (wheel, click preview, click same to save)
      await sendKey(tty.stdin, 't');
      assert.ok(ctl.state.themeModal);
      await sendSgrMouse(tty.stdin, 65, 60, 14);
      await sendSgrMouse(tty.stdin, 64, 60, 14);
      const hmTheme = ctl.getLastHitMap();
      if (hmTheme.modalItems?.length > 0) {
        const ti = hmTheme.modalItems[0];
        await sendSgrMouse(tty.stdin, 0, ti.startCol, ti.rowStart);
        await sendSgrMouse(tty.stdin, 0, ti.startCol, ti.rowStart);
      }
      if (ctl.state.themeModal) await sendEsc(tty.stdin);

      // Mouse interactions inside Notices Modal (wheel + outside click)
      await sendKey(tty.stdin, 'N');
      assert.ok(ctl.state.noticesModal);
      await sendSgrMouse(tty.stdin, 65, 60, 14);
      await sendSgrMouse(tty.stdin, 64, 60, 14);
      await sendSgrMouse(tty.stdin, 0, 1, 1);
      assert.equal(ctl.state.noticesModal, null);

      // Mouse interactions inside Detail Popup (wheel + outside click)
      await sendKey(tty.stdin, ' ');
      assert.ok(ctl.state.detailPopup);
      await sendSgrMouse(tty.stdin, 65, 60, 14);
      await sendSgrMouse(tty.stdin, 64, 60, 14);
      await sendSgrMouse(tty.stdin, 0, 1, 1);
      assert.equal(ctl.state.detailPopup, null);

      // Switch to Installed -> Utility filter, open Action Menu
      ctl.state.tabFilter.installed = 'utility';
      ctl.state.selected[0] = 0;
      ctl.render();
      await sendKey(tty.stdin, '\r');
      assert.ok(ctl.state.actionMenu, 'Utility Action Menu must open');
      await sendEsc(tty.stdin);

      // Switch to Installed -> App filter, open Action Menu
      ctl.state.tabFilter.installed = 'app';
      ctl.state.selected[0] = 0;
      ctl.render();
      await sendKey(tty.stdin, '\r');
      if (ctl.state.actionMenu) await sendEsc(tty.stdin);

      // Switch to Installed -> WSL filter (`w` scan, `S` stop confirm -> cancel)
      ctl.state.tabFilter.installed = 'wsl';
      ctl.state.selected[0] = 0;
      ctl.render();
      await sendKey(tty.stdin, 'w', 60);
      await sendKey(tty.stdin, 'S');
      if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
      await sendKey(tty.stdin, '\r');
      if (ctl.state.actionMenu) await sendEsc(tty.stdin);

      // Switch to Doctor tab: batch native doctors (`D`), metadata preview (`Space`)
      await sendKey(tty.stdin, '3');
      await waitFor(() => ctl.state.tab === 2, 1000);
      await sendKey(tty.stdin, ' '); // doctor detail popup
      if (ctl.state.detailPopup) await sendEsc(tty.stdin, () => ctl.state.detailPopup === null);
      await sendKey(tty.stdin, 'D', 80); // batch native doctor
      if (ctl.state.confirm) await sendKey(tty.stdin, 'y', 80);
      if (ctl.state.modal) {
        await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Doctor batch native modal close');
      }

      // Switch to Ecosystem tab: test all section filters (mcp, skill, lsp, config, hook), preview & diff
      await sendKey(tty.stdin, '4');
      await waitFor(() => ctl.state.tab === 3, 1000);
      for (const sec of ['mcp', 'skill', 'lsp', 'config', 'hook']) {
        ctl.state.tabFilter.ecosystem = sec;
        ctl.state.selected[3] = 0;
        ctl.state.selectedKey[3] = null;
        ctl.render();
        if (sec === 'mcp') {
          assert.ok(tty.stdout.getPlain().includes('context7'), 'Ecosystem MCP section must render context7 MCP server');
        }
        await sendKey(tty.stdin, '\r');
        if (sec === 'mcp') {
          await waitFor(() => Boolean(ctl.state.actionMenu), 1000);
          assert.ok(ctl.state.actionMenu, 'Enter on context7 MCP row must open Action Menu');
        }
        if (ctl.state.actionMenu) {
          const previewAct = (ctl.state.actionMenu.actions || []).find((a) => /preview|inspect|view/i.test(a.label || ''));
          if (previewAct) {
            ctl.state.actionMenu = null;
            await previewAct.run();
            if (ctl.state.textModal) {
              await sendKey(tty.stdin, 'j');
              await sendKey(tty.stdin, 'k');
              await sendKey(tty.stdin, 'c');
              await sendEsc(tty.stdin);
            }
            if (ctl.state.diffModal) {
              await sendEsc(tty.stdin);
            }
          } else {
            await sendEsc(tty.stdin);
          }
        }
      }
      // Ecosystem LSP `p` (add dir to PATH)
      ctl.state.tabFilter.ecosystem = 'lsp';
      ctl.state.selected[3] = 0;
      ctl.render();
      await sendKey(tty.stdin, 'p');
      if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

      // Ecosystem Config `o` (open target) + `i` (jump to discover)
      ctl.state.tabFilter.ecosystem = 'config';
      ctl.state.selected[3] = 0;
      ctl.render();
      await sendKey(tty.stdin, 'o');
      await sendKey(tty.stdin, 'i');
      await waitFor(() => ctl.state.tab === 1, 1500);
      assert.equal(ctl.state.tab, 1, 'Pressing i on Ecosystem item must jump to Discover tab');

      // Tab cycling (`Tab` / `Shift+Tab`), manual refresh (`r`), Ctrl+C exit
      await sendKey(tty.stdin, '\t');
      await sendKey(tty.stdin, '\x1b[Z');
      await sendKey(tty.stdin, 'r', 80);
      await sendKey(tty.stdin, '\x03'); // Ctrl+C
      assert.deepEqual(tty.exitCodes, [0]);
    } finally {
      ctl?.exitAltScreen?.();
    }
  }

  rmTemp(tmpDir);
});

test('runTui: Doctor all-issue actions, Discover WSL install, Dedupe Picker keyboard, Settings & Command Palette callbacks, and Ecosystem skill/toolbar controls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-5-'));
  const fixtures = makeRichFixtures(tmpDir);

  // Create real lockfile, cache dir, and duplicate skill dirs inside tmpDir for safe validation paths
  const lockFile = path.join(tmpDir, 'claude.lock');
  fs.writeFileSync(lockFile, '999999', 'utf8');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(cacheDir, 'blob.tmp'), 'cached-bytes', 'utf8');

  // Enrich harnesses with a broken install + stale lock + cache bloat so Doctor produces every diagnostic kind
  fixtures.harnesses.push({
    id: 'gemini-cli',
    name: 'Gemini CLI',
    binary: 'gemini',
    installed: true,
    installedVersion: '0.1.0',
    latestVersion: '0.2.0',
    updateAvailable: true,
    updateStatus: 'outdated',
    status: 'outdated',
    activePath: path.join(tmpDir, 'bin', 'gemini'),
    activeSource: 'npm',
    allSources: ['npm'],
    homepage: 'https://github.com/google-gemini/gemini-cli',
    brokenInstall: true,
    health: 'needs-repair',
    healthNote: 'broken shim',
    repairAction: { label: 'npm i -g @google/gemini-cli@latest', cmd: 'npm', args: ['i', '-g', '@google/gemini-cli@latest'] },
    updateAction: { label: 'npm i -g @google/gemini-cli@latest', cmd: 'npm', args: ['i', '-g', '@google/gemini-cli@latest'] },
    installs: [{ source: 'npm', path: path.join(tmpDir, 'bin', 'gemini'), version: '0.1.0', active: true }],
  });

  const tty = createMockTty({ cols: 120, rows: 34 });
  const { services, calls } = createMockServices(fixtures);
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
      initialState: {
        harnesses: fixtures.harnesses,
        utilities: fixtures.utilities,
        desktopInfo: fixtures.desktopInfo,
        ecosystem: fixtures.ecosystem,
        artifacts: fixtures.artifacts,
        wslInfo: fixtures.wslInfo,
        processInfo: fixtures.processInfo,
        doctorDiagnostics: {
          items: [
            {
              id: 'doc-broken',
              kind: 'broken',
              severity: 'error',
              title: 'Gemini CLI broken install',
              detail: 'Broken npm shim',
              harness: fixtures.harnesses[2],
              path: fixtures.harnesses[2].activePath,
            },
            {
              id: 'doc-dup',
              kind: 'duplicate',
              severity: 'warn',
              title: 'Claude Code duplicate install (volta)',
              detail: 'Shadowed by npm',
              harness: fixtures.harnesses[0],
              duplicate: fixtures.harnesses[0].installs[1],
              path: fixtures.harnesses[0].installs[1].path,
            },
            {
              id: 'doc-arch',
              kind: 'arch-mismatch',
              severity: 'warn',
              title: 'Claude Code x64 on arm64',
              detail: 'Architecture mismatch',
              harness: fixtures.harnesses[0],
              path: fixtures.harnesses[0].activePath,
            },
            {
              id: 'doc-path',
              kind: 'off-path',
              severity: 'warn',
              title: 'Claude Code off PATH',
              detail: 'Add bin dir to PATH',
              harness: fixtures.harnesses[0],
              path: fixtures.harnesses[0].activePath,
            },
            {
              id: 'doc-lock',
              kind: 'stale-lock',
              severity: 'warn',
              title: 'Stale lockfile',
              detail: 'Leftover lock',
              harness: fixtures.harnesses[0],
              path: lockFile,
            },
            {
              id: 'doc-cache',
              kind: 'cache-bloat',
              severity: 'info',
              title: 'Claude Code cache bloat',
              detail: '1 KB cache',
              harness: fixtures.harnesses[0],
              cacheDirs: [cacheDir],
              sizeBytes: 1024,
              path: cacheDir,
            },
            {
              id: 'doc-art',
              kind: 'artifact',
              severity: 'info',
              title: 'Leftover backup artifact',
              detail: 'claude-stale.old',
              artifact: fixtures.artifacts[0],
              path: fixtures.artifacts[0].path,
            },
            {
              id: 'doc-cfg',
              kind: 'config-invalid',
              severity: 'error',
              title: 'Invalid config',
              detail: 'Parse warning',
              path: fixtures.cfgFile,
              config: fixtures.ecosystem.configs[0],
            },
            {
              id: 'doc-skill',
              kind: 'skill-duplicate',
              severity: 'warn',
              title: 'Duplicate skill: review',
              detail: '2 copies',
              skill: fixtures.ecosystem.skills[0],
              path: fixtures.skillA,
            },
            {
              id: 'doc-hook',
              kind: 'hook-broken',
              severity: 'error',
              title: 'Broken hook: lint-check',
              detail: 'Missing target script',
              hook: fixtures.ecosystem.hooks[0],
              path: fixtures.cfgFile,
            },
          ],
          summary: { errors: 3, warnings: 5, info: 2, total: 10 },
        },
      },
      services,
    });

    // 1. Toggle Desktop Detection (`a` on Installed tab -> toggles off and back on)
    await sendKey(tty.stdin, 'a', 60);
    assert.equal(ctl.state.detectDesktopApps, false, 'a must toggle desktop detection off');
    await sendKey(tty.stdin, 'a', 60);
    assert.equal(ctl.state.detectDesktopApps, true, 'Second a must toggle desktop detection back on');

    // 2. Dedupe Picker full keyboard navigation (`x`, `j`, `k`, `Enter` -> destructive confirm defaults Cancel -> `n`)
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'x');
    if (ctl.state.picker) {
      await sendKey(tty.stdin, 'j');
      await sendKey(tty.stdin, 'k');
      await sendKey(tty.stdin, '\r');
      if (ctl.state.confirm) {
        assert.equal(ctl.state.confirm.selected, 1, 'Dedupe confirm must default focus to Cancel');
        await sendKey(tty.stdin, 'j');
        await sendKey(tty.stdin, 'k');
        await sendKey(tty.stdin, '\x1b[6~');
        await sendKey(tty.stdin, '\x1b[5~');
        await sendKey(tty.stdin, 'n');
      }
      if (ctl.state.picker) await sendEsc(tty.stdin, () => ctl.state.picker === null);
    }

    // 3. Installed Filter pills + Sort pill clicks via mouse
    const hmInst = ctl.getLastHitMap();
    if (hmInst.filterPills?.length > 1) {
      const p1 = hmInst.filterPills[1];
      await sendSgrMouse(tty.stdin, 0, p1.startCol, p1.row);
      const p0 = hmInst.filterPills[0];
      await sendSgrMouse(tty.stdin, 0, p0.startCol, p0.row);
    }
    if (hmInst.sortPill) {
      await sendSgrMouse(tty.stdin, 0, hmInst.sortPill.startCol, hmInst.sortPill.row);
    }

    // 4. Discover tab: click Hide Installed, Limit Cap, open Action Menu, WSL install confirm, homepage `o`
    await sendKey(tty.stdin, '2');
    await waitFor(() => ctl.state.tab === 1);
    ctl.state.tabFilter.discover = 'cli';
    ctl.state.selected[1] = 0;
    ctl.render();
    const hmDisc = ctl.getLastHitMap();
    if (hmDisc.discoverHideBtn) {
      await sendSgrMouse(tty.stdin, 0, hmDisc.discoverHideBtn.startCol, hmDisc.discoverHideBtn.row);
      await sendSgrMouse(tty.stdin, 0, hmDisc.discoverHideBtn.startCol, hmDisc.discoverHideBtn.row);
    }
    if (hmDisc.discoverLimitBtn) {
      await sendSgrMouse(tty.stdin, 0, hmDisc.discoverLimitBtn.startCol, hmDisc.discoverLimitBtn.row);
      await sendSgrMouse(tty.stdin, 0, hmDisc.discoverLimitBtn.startCol, hmDisc.discoverLimitBtn.row);
    }
    await sendKey(tty.stdin, 'o'); // open homepage
    await sendKey(tty.stdin, '\r'); // Discover Action Menu
    if (ctl.state.actionMenu) {
      await sendKey(tty.stdin, 'j');
      await sendKey(tty.stdin, 'k');
      // Execute WSL install action if listed, then cancel confirm
      const wslAct = (ctl.state.actionMenu.actions || []).find((a) => /wsl/i.test(a.label || ''));
      if (wslAct) {
        ctl.state.actionMenu = null;
        await wslAct.run();
        if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
      } else {
        await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
      }
    }

    // 5. Doctor tab: open Action Menu on EVERY doctor item kind, exercise metadata preview, keyboard fix/clean/remove shortcuts
    await sendKey(tty.stdin, '3');
    await waitFor(() => ctl.state.tab === 2);
    const docCount = ctl.state.doctorDiagnostics.items.length;
    for (let idx = 0; idx < docCount; idx++) {
      ctl.state.selected[2] = idx;
      ctl.render();
      await sendKey(tty.stdin, '\r');
      if (ctl.state.actionMenu) {
        // Trigger first safe confirm/preview/inspect action on each doctor item to cover all doctor action builders
        const safeAct = (ctl.state.actionMenu.actions || []).find((a) =>
          /preview|inspect|details|prune|clean|remove|fix arch|path|copy/i.test(a.label || '')
        );
        if (safeAct) {
          ctl.state.actionMenu = null;
          await safeAct.run();
          if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
          if (ctl.state.textModal) {
            await sendKey(tty.stdin, 'j');
            await sendKey(tty.stdin, 'k');
            await sendKey(tty.stdin, '\x1b[6~');
            await sendKey(tty.stdin, '\x1b[5~');
            await sendKey(tty.stdin, 'c');
            await sendEsc(tty.stdin, () => ctl.state.textModal === null);
          }
          if (ctl.state.diffModal) await sendEsc(tty.stdin, () => ctl.state.diffModal === null);
          if (ctl.state.modal) await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Doctor action modal close');
        } else {
          await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
        }
      }
    }
    // Doctor tab direct shortcuts: `f`/`r` repair, `x` dedupe, `C` clean artifacts, `o` open, `c` copy report
    ctl.state.selected[2] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'c'); // copy redacted report
    await sendKey(tty.stdin, 'C'); // clean leftover artifacts confirm -> confirm `y`
    if (ctl.state.confirm) {
      await sendKey(tty.stdin, 'y', 50);
    }
    // Cleanup runs in a progress modal that swallows keys (#544): close it before the next shortcut.
    if (ctl.state.modal) {
      await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Cleanup modal close');
    }
    await sendKey(tty.stdin, 'o'); // open path
    await sendKey(tty.stdin, 'f', 60); // repair broken harness
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
    if (ctl.state.modal) await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Repair modal close');

    // 6. Ecosystem tab: toolbar button clicks (Group, Hide, Pivot) + skill `d` must not remove a copy
    await sendKey(tty.stdin, '4');
    await waitFor(() => ctl.state.tab === 3);
    const hmEco = ctl.getLastHitMap();
    if (hmEco.ecoGroupBtn) await sendSgrMouse(tty.stdin, 0, hmEco.ecoGroupBtn.startCol, hmEco.ecoGroupBtn.row);
    if (hmEco.ecoHideBtn) await sendSgrMouse(tty.stdin, 0, hmEco.ecoHideBtn.startCol, hmEco.ecoHideBtn.row);
    if (hmEco.ecoPivotBtn) await sendSgrMouse(tty.stdin, 0, hmEco.ecoPivotBtn.startCol, hmEco.ecoPivotBtn.row);

    ctl.state.ecosystemHarnessPivot = 'all';
    ctl.state.tabFilter.ecosystem = 'skill';
    ctl.state.selected[3] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.confirm, null, 'd is reserved for shell profile diff');

    // 7. Command Palette: execute multiple commands (density, reduced motion, icons, mouse, theme, help, welcome, refresh)
    for (const q of ['density', 'reduced', 'icon', 'welcome', 'help', 'refresh']) {
      await sendKey(tty.stdin, ':');
      await waitFor(() => Boolean(ctl.state.paletteModal));
      await sendKey(tty.stdin, q);
      await sendKey(tty.stdin, '\r', 60);
      if (ctl.state.welcomeModal) await sendEsc(tty.stdin, () => ctl.state.welcomeModal === null);
      if (ctl.state.showHelp) await sendEsc(tty.stdin, () => ctl.state.showHelp === false);
      if (ctl.state.paletteModal) await sendEsc(tty.stdin, () => ctl.state.paletteModal === null);
    }

    // 8. Preferences modal: exercise every category and reset-to-defaults path
    await sendKey(tty.stdin, 'P');
    await waitFor(() => Boolean(ctl.state.settingsModal));
    for (let cat = 0; cat < 4; cat++) {
      await sendKey(tty.stdin, '\x1b[B');
      await sendKey(tty.stdin, '\r');
    }
    await sendEsc(tty.stdin, () => ctl.state.settingsModal === null);

    assert.ok(calls.copyToClipboardAsync.length >= 1);
    assert.ok(calls.openExternalTarget.length >= 1);
    await sendKey(tty.stdin, 'q');
    assert.deepEqual(tty.exitCodes, [0]);
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});

test('runTui: deep modal coverage (Release Notes, Dedupe Picker + confirm, Doctor all kinds, Troubleshoot Picker, Report fallback, WSL/App/Discover actions)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-6-'));
  const fixtures = makeRichFixtures(tmpDir);
  const lockFile = path.join(tmpDir, 'claude.lock');
  fs.writeFileSync(lockFile, '999999', 'utf8');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });

  const tty = createMockTty({ cols: 120, rows: 34 });
  let allowClipboard = true;
  const { services, calls } = createMockServices(fixtures, {
    services: {
      copyToClipboardAsync: async (text) => {
        calls.copyToClipboardAsync.push(text);
        return allowClipboard;
      },
      fetchReleaseNotes: async (h) => {
        calls.fetchReleaseNotes.push(h.id);
        return {
          ok: true,
          source: 'github',
          version: `v${h.latestVersion || '1.0.20'}`,
          publishedAt: '2026-11-01',
          url: 'https://github.com/anthropics/claude-code/releases',
          body: '## Highlights\n- Line 1\n- Line 2\n- Line 3\n',
        };
      },
    },
  });

  const doctorItems = [
    { id: 'd1', kind: 'config-syntax', severity: 'error', title: 'Bad JSON', detail: 'Syntax error', path: fixtures.cfgFile, config: fixtures.ecosystem.configs[0] },
    { id: 'd2', kind: 'mcp-broken', severity: 'error', title: 'Broken MCP', detail: 'Missing cmd', path: fixtures.cfgFile, mcp: fixtures.ecosystem.mcpServers[0], discoverQuery: 'context7' },
    { id: 'd3', kind: 'lsp-broken', severity: 'error', title: 'Broken LSP', detail: 'Missing bin', path: fixtures.cfgFile, configPath: fixtures.cfgFile, lsp: fixtures.ecosystem.lsps[0], discoverQuery: 'typescript' },
    { id: 'd4', kind: 'lsp-off-path', severity: 'warn', title: 'LSP off PATH', detail: 'Add dir', addPathDir: path.join(tmpDir, 'bin'), lsp: fixtures.ecosystem.lsps[0] },
    { id: 'd5', kind: 'repair', severity: 'error', title: 'Repair CLI', detail: 'Broken shim', harness: fixtures.harnesses[0] },
    { id: 'd6', kind: 'path', severity: 'warn', title: 'Off PATH', detail: 'Not on PATH', harness: fixtures.harnesses[0], addPathDir: path.join(tmpDir, 'bin') },
    { id: 'd7', kind: 'arch', severity: 'warn', title: 'Arch mismatch', detail: 'x64 on arm64', harness: fixtures.harnesses[0] },
    {
      id: 'd8',
      kind: 'cache-bloat',
      severity: 'info',
      title: 'Cache bloat',
      detail: '1 KB',
      harness: fixtures.harnesses[0],
      sizeBytes: 1024,
      cacheDirs: [cacheDir],
      pruneTarget: { canPrune: true, harness: fixtures.harnesses[0], cacheDirs: [cacheDir] },
      path: cacheDir,
    },
    { id: 'd9', kind: 'stale-lock', severity: 'warn', title: 'Stale lock', detail: 'Lockfile', harness: fixtures.harnesses[0], path: lockFile },
    { id: 'd10', kind: 'duplicate', severity: 'warn', title: 'Duplicate CLI', detail: 'volta copy', harness: fixtures.harnesses[0], duplicate: fixtures.harnesses[0].duplicates[0] },
    { id: 'd11', kind: 'artifact', severity: 'info', title: 'Backup file', detail: 'claude.old', artifact: fixtures.artifacts[0], path: fixtures.artifacts[0].path },
    { id: 'd12', kind: 'skill-duplicate', severity: 'warn', title: 'Duplicate skill', detail: '2 copies', skill: fixtures.ecosystem.skills[0], path: fixtures.skillA },
    { id: 'd13', kind: 'hook-broken', severity: 'error', title: 'Broken hook', detail: 'Missing script', hook: fixtures.ecosystem.hooks[0], path: fixtures.cfgFile },
  ];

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
      initialState: {
        harnesses: fixtures.harnesses,
        utilities: fixtures.utilities,
        desktopInfo: fixtures.desktopInfo,
        ecosystem: fixtures.ecosystem,
        artifacts: fixtures.artifacts,
        wslInfo: fixtures.wslInfo,
        processInfo: fixtures.processInfo,
        wslScans: new Map([
          [
            'Ubuntu',
            {
              scanned: true,
              distro: 'Ubuntu',
              harnesses: [
                {
                  id: 'claude-code',
                  name: 'Claude Code',
                  installedVersion: '1.0.9',
                  activePath: '/usr/local/bin/claude',
                  updateAction: { label: 'npm i -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['i', '-g'] },
                },
              ],
              mcps: [],
              skills: [],
              lsps: [],
            },
          ],
        ]),
        doctorDiagnostics: { items: doctorItems, summary: { errors: 5, warnings: 6, info: 2, total: doctorItems.length } },
      },
      services,
    });

    // 1. Dedupe Picker keyboard (`j`/`k`/`Tab`/`Home`/`End`/`1`) + confirmDedupeSelection
    await sendKey(tty.stdin, 'x');
    assert.ok(ctl.state.picker, 'x on harness with duplicates must open Dedupe Picker');
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'k');
    await sendKey(tty.stdin, '\t');
    await sendKey(tty.stdin, '\x1b[F'); // End
    await sendKey(tty.stdin, '\x1b[H'); // Home (keep ACTIVE copy 0, remove duplicate copy 1)
    await sendKey(tty.stdin, '1'); // jump to copy 1 (index 0)
    await sendKey(tty.stdin, '\r'); // opens confirmDedupeSelection
    assert.ok(ctl.state.confirm, 'Enter in Dedupe Picker must open dedupe confirmation modal');
    await sendKey(tty.stdin, 'y', 60); // execute removeInstallAction in modal
    assert.ok(calls.removeInstallAction.length >= 1, 'Confirming dedupe must invoke removeInstallAction');
    if (ctl.state.modal) {
      // Trigger Troubleshoot agent picker (`a`) with clipboard unavailable, then available
      allowClipboard = false;
      await sendKey(tty.stdin, 'a', 30);
      await waitFor(() => Boolean(ctl.state.actionMenu || ctl.state.textModal), 1000);
      if (ctl.state.actionMenu) await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
      if (ctl.state.textModal) await sendEsc(tty.stdin, () => ctl.state.textModal === null);
      allowClipboard = true;
      await sendKey(tty.stdin, 'a', 30);
      await waitFor(() => Boolean(ctl.state.actionMenu || ctl.state.textModal), 1000);
      if (ctl.state.actionMenu) await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
      if (ctl.state.textModal) await sendEsc(tty.stdin, () => ctl.state.textModal === null);
      await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Dedupe modal close');
    }

    // 2. Release Notes modal (`Enter` -> Release notes) + full TextModal keyboard (`j`/`k`/`PgUp`/`PgDn`/`Home`/`End`/`o`/`c`/`a`/`Esc`) & mouse wheel
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, '\r');
    await waitFor(() => Boolean(ctl.state.actionMenu), 1500);
    assert.ok(ctl.state.actionMenu);
    const rnAct = (ctl.state.actionMenu.actions || []).find((a) => /release notes/i.test(a.label || ''));
    if (rnAct) {
      ctl.state.actionMenu = null;
      await rnAct.run();
      await waitFor(() => Boolean(ctl.state.textModal));
      assert.ok(ctl.state.textModal, 'Release notes action must open TextModal');
      await sendKey(tty.stdin, 'j');
      await sendKey(tty.stdin, 'k');
      await sendKey(tty.stdin, '\x1b[6~');
      await sendKey(tty.stdin, '\x1b[5~');
      await sendKey(tty.stdin, '\x1b[H');
      await sendKey(tty.stdin, '\x1b[F');
      await sendKey(tty.stdin, 'o'); // open release URL
      await sendKey(tty.stdin, 'c'); // copy release notes
      await sendSgrMouse(tty.stdin, 65, 60, 14);
      await sendSgrMouse(tty.stdin, 64, 60, 14);
      await sendEsc(tty.stdin, () => ctl.state.textModal === null);
    } else {
      await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
    }

    // 3. WSL pill: open Action Menu on distro row (0) and WSL harness row (1), plus `u` update WSL harness
    ctl.state.tabFilter.installed = 'wsl';
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, '\r');
    if (ctl.state.actionMenu) await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
    ctl.state.selected[0] = 1;
    ctl.render();
    await sendKey(tty.stdin, '\r');
    if (ctl.state.actionMenu) await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
    ctl.state.tabFilter.installed = 'all';

    // 4. Desktop App Action Menu: launch & reveal
    ctl.state.tabFilter.installed = 'app';
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, '\r');
    if (ctl.state.actionMenu) {
      for (const act of ctl.state.actionMenu.actions || []) {
        if (/launch|reveal|open/i.test(act.label || '')) {
          ctl.state.actionMenu = null;
          await act.run();
        }
      }
      if (ctl.state.actionMenu) await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
    }
    ctl.state.tabFilter.installed = 'all';

    // 5. Doctor tab: restore rich 13-kind doctor diagnostics (refreshAll recomputed host diagnostics),
    //    exercise EVERY doctor item kind's Action Menu + all Doctor shortcuts (B, R, K, f, F, o, i, x, p, d, D)
    await ctl.waitForBackgroundHydration?.();
    await assertWaitFor(() => !ctl.state.busy, 'Idle before injecting Doctor fixture', 5000);
    ctl.state.doctorDiagnostics = {
      items: doctorItems,
      summary: { errors: 5, warnings: 6, info: 2, total: doctorItems.length },
    };
    await sendKey(tty.stdin, '3');
    await assertWaitFor(() => ctl.state.tab === 2, 'Switch to Doctor tab');
    const displayedDoctor = getDoctorDisplayItems(ctl.state);
    assert.equal(displayedDoctor.length, doctorItems.length, 'Doctor display list must expose all 13 diagnostic kinds');
    const seenDoctorKinds = new Set();
    for (let i = 0; i < displayedDoctor.length; i++) {
      ctl.state.selected[2] = i;
      ctl.state.selectedKey[2] = null;
      ctl.render();
      await sendKey(tty.stdin, '\r');
      await assertWaitFor(() => Boolean(ctl.state.actionMenu), `Doctor Action Menu for ${displayedDoctor[i].kind}`);
      seenDoctorKinds.add(displayedDoctor[i].kind);
      const actions = ctl.state.actionMenu.actions || [];
      const target = actions.find((a) =>
        /preview|prune|stale|remove|fix arch|reinstall|path|open|find|install|view|copy/i.test(a.label || '')
      );
      if (target) {
        ctl.state.actionMenu = null;
        await target.run();
        if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
        if (ctl.state.picker) await sendEsc(tty.stdin, () => ctl.state.picker === null);
        if (ctl.state.textModal) await sendEsc(tty.stdin, () => ctl.state.textModal === null);
        if (ctl.state.diffModal) await sendEsc(tty.stdin, () => ctl.state.diffModal === null);
        if (ctl.state.modal) {
          await dismissModalAndWaitForRefresh(tty.stdin, ctl, `Doctor modal close (${displayedDoctor[i].kind})`);
          ctl.state.doctorDiagnostics = {
            items: doctorItems,
            summary: { errors: 5, warnings: 6, info: 2, total: doctorItems.length },
          };
        }
        if (ctl.state.tab !== 2) {
          ctl.state.tab = 2;
          ctl.render();
        }
      } else {
        await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
      }
    }
    assert.equal(seenDoctorKinds.size, doctorItems.length, 'Loop must cover all 13 unique Doctor diagnostic kinds');

    // Restore full 13-kind Doctor fixture & clear any search query set by jump-to-Discover actions
    ctl.state.doctorDiagnostics = {
      items: doctorItems,
      summary: { errors: 5, warnings: 6, info: 2, total: doctorItems.length },
    };
    ctl.state.tabFilter.doctor = 'all';
    ctl.state.filter = '';
    ctl.render();

    // Direct Doctor keyboard shortcuts across kinds (selecting by displayed order & clearing selectedKey):
    allowClipboard = true;
    await sendKey(tty.stdin, 'c', 50);
    allowClipboard = false;
    await sendKey(tty.stdin, 'c', 50);
    await waitFor(() => Boolean(ctl.state.textModal), 1000);
    if (ctl.state.textModal) await sendEsc(tty.stdin, () => ctl.state.textModal === null);
    allowClipboard = true;

    const selectKind = (kind) => {
      const disp = getDoctorDisplayItems(ctl.state);
      const idx = disp.findIndex((it) => it.kind === kind);
      assert.ok(idx >= 0, `Doctor display list must contain kind "${kind}"`);
      ctl.state.selected[2] = idx;
      ctl.state.selectedKey[2] = null;
      ctl.render();
      assert.equal(getDoctorDisplayItems(ctl.state)[ctl.state.selected[2]]?.kind, kind);
    };
    selectKind('cache-bloat');
    await sendKey(tty.stdin, 'K');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    selectKind('arch');
    await sendKey(tty.stdin, 'f');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    selectKind('stale-lock');
    await sendKey(tty.stdin, 'f');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    selectKind('repair');
    await sendKey(tty.stdin, 'f');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    await sendKey(tty.stdin, 'F');
    await assertWaitFor(() => Boolean(ctl.state.actionMenu), 'Doctor mixed-tier Fix all menu');
    assert.match(ctl.state.actionMenu.actions[1].label, /All fixable/);
    await sendKey(tty.stdin, '2');
    await assertWaitFor(() => Boolean(ctl.state.confirm), 'Doctor grouped diff review');
    assert.equal(ctl.state.confirm.selected, 1, 'Cancel must be preselected');
    assert.match(ctl.state.confirm.lines.join('\n'), /manual-guided/);
    await sendKey(tty.stdin, 'n');

    selectKind('duplicate');
    await sendKey(tty.stdin, 'd');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
    await sendKey(tty.stdin, 'D');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    selectKind('lsp-off-path');
    await sendKey(tty.stdin, 'p');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    selectKind('config-syntax');
    await sendKey(tty.stdin, 'o');

    selectKind('mcp-broken');
    await sendKey(tty.stdin, 'i');
    await waitFor(() => ctl.state.tab === 1, 1000);
    await sendKey(tty.stdin, '3');
    await waitFor(() => ctl.state.tab === 2, 1000);

    // Doctor batch native doctors (`B`)
    await sendKey(tty.stdin, 'B', 60);
    await waitFor(() => Boolean(ctl.state.modal), 1000);
    if (ctl.state.modal) {
      await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'Doctor batch native doctors modal close');
    }

    // 6. Preferences modal: exercise reset defaults + close cleanly
    await sendKey(tty.stdin, 'P');
    await waitFor(() => Boolean(ctl.state.settingsModal), 1000);
    await sendKey(tty.stdin, 'R');
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
    for (let tries = 0; tries < 3 && ctl.state.settingsModal; tries++) {
      await sendEsc(tty.stdin);
    }
    assert.equal(ctl.state.settingsModal, null);

    await sendKey(tty.stdin, 'q');
    await assertWaitFor(() => tty.exitCodes.length > 0, 'Test 7 q exit');
    assert.deepEqual(tty.exitCodes, [0]);

    // Buffered post-exit keypresses (e.g. `qV` in one chunk) must be ignored after exitAltScreen()
    const viewAfterExit = ctl.state.effectiveUi.viewMode;
    await sendKey(tty.stdin, 'V', 20);
    assert.equal(ctl.state.effectiveUi.viewMode, viewAfterExit, 'Keypresses after exit must be ignored');
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});

test('runTui: global nav/scroll shortcuts, Discover & WSL action menus, Doctor metadata preview, and modal mouse/wheel controls', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-7-'));
  const fixtures = makeRichFixtures(tmpDir);
  const tty = createMockTty({ cols: 120, rows: 34 });
  const { services } = createMockServices(fixtures);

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
      initialState: {
        harnesses: fixtures.harnesses,
        utilities: fixtures.utilities,
        desktopInfo: fixtures.desktopInfo,
        ecosystem: fixtures.ecosystem,
        artifacts: fixtures.artifacts,
        wslInfo: fixtures.wslInfo,
        processInfo: fixtures.processInfo,
        wslScans: new Map([
          [
            'Ubuntu',
            {
              scanned: true,
              distro: 'Ubuntu',
              harnesses: [
                {
                  id: 'claude-code',
                  name: 'Claude Code',
                  installedVersion: '1.0.9',
                  activePath: '/usr/local/bin/claude',
                  updateAction: { label: 'npm i -g @anthropic-ai/claude-code@latest', cmd: 'npm', args: ['i', '-g'] },
                },
              ],
              mcps: [],
              skills: [],
              lsps: [],
            },
          ],
        ]),
      },
      services,
    });

    // 1. Global table navigation, filter cycling (`g`), sort (`s`), inspector scroll (`[`/`]`), `PgUp`/`PgDn`/`Home`/`End`, `Ctrl+P`, `,`
    for (const seq of ['j', 'k', '\x1b[6~', '\x1b[5~', '\x1b[F', '\x1b[H', ']', '[', 'g', 'g', 's']) {
      await sendKey(tty.stdin, seq, 18);
    }
    ctl.state.tabFilter.installed = 'all';
    ctl.render();

    // Ctrl+P opens Command Palette; wheel & click item inside palette
    await sendKey(tty.stdin, '\x10', 25); // Ctrl+P
    await waitFor(() => Boolean(ctl.state.paletteModal), 1000);
    await sendSgrMouse(tty.stdin, 65, 60, 14);
    await sendSgrMouse(tty.stdin, 64, 60, 14);
    const hmPal = ctl.getLastHitMap();
    if (hmPal.modalItems?.length > 0) {
      const pi = hmPal.modalItems[0];
      await sendSgrMouse(tty.stdin, 0, pi.startCol, pi.rowStart);
    }
    if (ctl.state.paletteModal) await sendEsc(tty.stdin, () => ctl.state.paletteModal === null);
    if (ctl.state.helpModal || ctl.state.showHelp) {
      ctl.state.showHelp = false;
      ctl.render();
    }

    // Comma `,` opens Preferences; walk settings categories + toggle rows to cover Settings callbacks
    await sendKey(tty.stdin, ',', 25);
    await waitFor(() => Boolean(ctl.state.settingsModal), 1000);
    for (let step = 0; step < 6; step++) {
      await sendKey(tty.stdin, '\x1b[B', 15);
      await sendKey(tty.stdin, '\r', 20);
      if (ctl.state.confirm) await sendKey(tty.stdin, 'n', 15);
      if (ctl.state.themeModal) await sendEsc(tty.stdin, () => ctl.state.themeModal === null);
    }
    for (let tries = 0; tries < 3 && ctl.state.settingsModal; tries++) {
      await sendEsc(tty.stdin);
    }

    // 2. Action Menu mouse wheel + item click, Dedupe Picker mouse wheel + outside click
    ctl.state.tab = 0;
    ctl.state.tabFilter.installed = 'all';
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, '\r', 25);
    await waitFor(() => Boolean(ctl.state.actionMenu), 1000);
    await sendSgrMouse(tty.stdin, 65, 60, 14);
    await sendSgrMouse(tty.stdin, 64, 60, 14);
    const hmAct = ctl.getLastHitMap();
    if (hmAct.modalItems?.length > 1) {
      const ai = hmAct.modalItems[1];
      await sendSgrMouse(tty.stdin, 0, ai.startCol, ai.rowStart);
    }
    if (ctl.state.actionMenu) await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);

    await sendKey(tty.stdin, 'x', 25);
    await waitFor(() => Boolean(ctl.state.picker), 1000);
    await sendSgrMouse(tty.stdin, 65, 60, 14);
    await sendSgrMouse(tty.stdin, 64, 60, 14);
    const hmPk = ctl.getLastHitMap();
    if (hmPk.modalItems?.length > 0) {
      const pki = hmPk.modalItems[0];
      await sendSgrMouse(tty.stdin, 0, pki.startCol, pki.rowStart);
    }
    await sendSgrMouse(tty.stdin, 0, 1, 1); // outside click closes picker
    if (ctl.state.picker) await sendEsc(tty.stdin, () => ctl.state.picker === null);
    if (ctl.state.confirm) await sendKey(tty.stdin, 'n');

    // 3. WSL harness `u` update shortcut
    ctl.state.tabFilter.installed = 'wsl';
    ctl.state.selected[0] = 1;
    ctl.render();
    await sendKey(tty.stdin, 'u', 50);
    if (ctl.state.modal) {
      await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'WSL update modal close');
    }
    ctl.state.tabFilter.installed = 'all';

    // 4. Discover tab: CLI / MCP / Skill / LSP Action Menus + `i` install confirm + `w` WSL install confirm
    await sendKey(tty.stdin, '2', 25);
    await waitFor(() => ctl.state.tab === 1, 1000);
    for (const cat of ['cli', 'mcp', 'skill', 'lsp']) {
      ctl.state.tabFilter.discover = cat;
      ctl.state.selected[1] = 0;
      ctl.render();
      await sendKey(tty.stdin, '\r', 25);
      if (ctl.state.actionMenu) {
        const copyAct = (ctl.state.actionMenu.actions || []).find((a) => /copy|install/i.test(a.label || ''));
        if (copyAct) {
          ctl.state.actionMenu = null;
          await copyAct.run();
          if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
          if (ctl.state.modal) {
            await dismissModalAndWaitForRefresh(tty.stdin, ctl, `Discover ${cat} modal close`);
          }
        } else {
          await sendEsc(tty.stdin, () => ctl.state.actionMenu === null);
        }
      }
      await sendKey(tty.stdin, 'w', 25); // WSL install confirm if applicable
      if (ctl.state.confirm) await sendKey(tty.stdin, 'n');
    }

    // 5. Doctor tab: `v` metadata preview modal (`previewDoctorMetadataModal`) + TextModal outside click
    await sendKey(tty.stdin, '3', 25);
    await waitFor(() => ctl.state.tab === 2, 1000);
    await ctl.waitForBackgroundHydration?.();
    await assertWaitFor(() => !ctl.state.busy, 'Idle before Doctor metadata preview fixture', 5000);
    ctl.state.doctorDiagnostics = {
      items: [
        {
          id: 'meta-1',
          kind: 'arch',
          severity: 'warn',
          title: 'Claude Code x64 on arm64',
          detail: 'Running under emulation',
          harness: fixtures.harnesses[0],
          path: fixtures.harnesses[0].activePath,
          remediation: 'Reinstall arm64 build',
        },
      ],
      summary: { errors: 0, warnings: 1, info: 0, total: 1 },
    };
    ctl.state.selected[2] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'v', 30);
    if (ctl.state.textModal) {
      await sendSgrMouse(tty.stdin, 65, 60, 14);
      await sendSgrMouse(tty.stdin, 64, 60, 14);
      await sendSgrMouse(tty.stdin, 0, 1, 1); // outside click closes textModal
      if (ctl.state.textModal) await sendEsc(tty.stdin, () => ctl.state.textModal === null);
    }

    // 6. Direct Installed shortcuts (`u`, `x`, `p`, `d` on app & skill & CLI + running modal cancel via `x` and `Ctrl+C`)
    await sendKey(tty.stdin, '1', 20);
    await waitFor(() => ctl.state.tab === 0, 1000);
    ctl.state.tabFilter.installed = 'app';
    ctl.state.selected[0] = 0;
    ctl.render();
    for (const k of ['u', 'x', 'p', 'd']) {
      await sendKey(tty.stdin, k, 15);
    }
    ctl.state.tabFilter.installed = 'skill';
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'u', 15);

    // Direct CLI single-item `u` (no batch selection) + `u` on needs-repair CLI + `r` with non-cached remote registry
    ctl.state.batchSelected.clear();
    ctl.state.tabFilter.installed = 'cli';
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'u', 50);
    await waitFor(() => Boolean(ctl.state.modal), 1000);
    if (ctl.state.modal) {
      await dismissModalAndWaitForRefresh(tty.stdin, ctl, 'CLI update modal close');
    }

    // Running modal abort via `x` and `Ctrl+C` (in both normal and small-terminal mode)
    const ac1 = new AbortController();
    ctl.state.modal = { title: 'Long op', running: true, done: false, ok: false, lines: ['running...'], scrollOffset: 0, follow: true, controller: ac1 };
    ctl.render();
    await sendKey(tty.stdin, 'x', 20);
    assert.equal(ac1.signal.aborted, true, 'x must abort running log modal');

    const ac2 = new AbortController();
    ctl.state.modal = { title: 'Long op 2', running: true, done: false, ok: false, lines: ['running...'], scrollOffset: 0, follow: true, controller: ac2 };
    ctl.render();
    await sendKey(tty.stdin, '\x03', 20);
    assert.equal(ac2.signal.aborted, true, 'Ctrl+C must abort running log modal before exiting');
    ctl.state.modal = null;
    ctl.render();

    await sendKey(tty.stdin, 'q');
    await assertWaitFor(() => tty.exitCodes.length > 0, 'Test 7 q exit');
    assert.deepEqual(tty.exitCodes, [0]);

    // Buffered post-exit keypresses (e.g. `qV` in one chunk) must be ignored after exitAltScreen()
    const viewAfterExit = ctl.state.effectiveUi.viewMode;
    await sendKey(tty.stdin, 'V', 20);
    assert.equal(ctl.state.effectiveUi.viewMode, viewAfterExit, 'Keypresses after exit must be ignored');
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});

test('#1162: createMockServices isolates Doctor from host OS and post-modal refresh waits for slow Doctor scan before tab switch', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-tui-int-1162-'));
  const fixtures = makeRichFixtures(tmpDir);
  const tty = createMockTty({ cols: 120, rows: 34 });

  // 1. Default mock services must run deterministic in-memory Doctor diagnostics without host OS FS/PATH probes.
  const { services: defaultServices, calls: defaultCalls } = createMockServices(fixtures);
  let ctlHermetic;
  try {
    ctlHermetic = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services: defaultServices,
    });
    await ctlHermetic.waitForBackgroundHydration?.();
    assert.ok(defaultCalls.runDoctorDiagnostics.length >= 1, 'Startup refresh must invoke mocked runDoctorDiagnostics');
    const hostOnlyKinds = new Set(['toolchain', 'path-hygiene', 'state-bloat', 'instruction-size', 'hook-hygiene']);
    const leaked = (ctlHermetic.state.doctorDiagnostics?.items || []).filter((it) => hostOnlyKinds.has(it.kind));
    assert.deepEqual(leaked, [], 'Mocked TUI test services must never leak live host OS Doctor findings');
    assert.equal(ctlHermetic.state.doctorDiagnostics?.pendingFsScan, false);
  } finally {
    ctlHermetic?.exitAltScreen?.();
  }

  // 2. Regression for Windows CI slow post-modal Doctor refresh: even when runDoctorDiagnostics is delayed,
  //    dismissModalAndWaitForRefresh must drain the refresh so late Doctor output cannot clobber synthetic items.
  const ttySlow = createMockTty({ cols: 120, rows: 34 });
  let resolveSlowDoctor = null;
  let doctorStarted = false;
  const { services: slowServices } = createMockServices(fixtures, {
    services: {
      runDoctorDiagnostics: () => {
        doctorStarted = true;
        return new Promise((resolve) => {
          resolveSlowDoctor = resolve;
        });
      },
    },
  });

  const syntheticItems = Array.from({ length: 13 }, (_, idx) => ({
    id: `s-${idx + 1}`,
    kind: idx === 0 ? 'config-syntax' : 'repair',
    severity: 'warn',
    title: `Synthetic finding ${idx + 1}`,
    detail: 'Fixture detail',
  }));

  let ctlSlow;
  let dismissPromise = null;
  try {
    ctlSlow = await runTui({
      stdin: ttySlow.stdin,
      stdout: ttySlow.stdout,
      signalTarget: ttySlow.signalTarget,
      exitFn: ttySlow.exitFn,
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      skipInitialRefresh: true,
      initialState: {
        harnesses: fixtures.harnesses,
        utilities: fixtures.utilities,
        desktopInfo: fixtures.desktopInfo,
        ecosystem: fixtures.ecosystem,
        artifacts: fixtures.artifacts,
        wslInfo: fixtures.wslInfo,
        processInfo: fixtures.processInfo,
        doctorDiagnostics: { items: syntheticItems, summary: { errors: 0, warnings: 13, info: 0, total: 13 } },
      },
      services: slowServices,
    });

    // Open Dedupe Picker -> Confirm -> Run modal -> Dismiss modal with delayed Doctor response
    await sendKey(ttySlow.stdin, 'x');
    await assertWaitFor(() => Boolean(ctlSlow.state.picker), 'Dedupe picker open');
    await sendKey(ttySlow.stdin, '\r');
    await assertWaitFor(() => Boolean(ctlSlow.state.confirm), 'Dedupe confirm open');
    await sendKey(ttySlow.stdin, 'y', 60);
    await assertWaitFor(() => Boolean(ctlSlow.state.modal) && !ctlSlow.state.modal.running, 'Dedupe modal done');

    // Start dismissing modal while Doctor refresh is blocked (simulating loaded Windows CI worker)
    let dismissSettled = false;
    dismissPromise = dismissModalAndWaitForRefresh(ttySlow.stdin, ctlSlow, 'Slow dedupe modal close', 5000).finally(() => {
      dismissSettled = true;
    });
    await assertWaitFor(() => doctorStarted && typeof resolveSlowDoctor === 'function', 'Slow Doctor scan started');
    // Keep Doctor blocked past sendKey's 40ms flush to prove the helper actively waits for the refresh.
    await flush(80);
    assert.equal(ctlSlow.state.busy, true, 'TUI must stay busy until slow post-modal Doctor scan settles');
    assert.equal(dismissSettled, false, 'dismissModalAndWaitForRefresh must stay pending until slow Doctor scan finishes');

    // Release slow Doctor scan with 11 items (reproducing the exact Windows CI count mismatch)
    const slowItems = Array.from({ length: 11 }, (_, idx) => ({
      id: `slow-${idx + 1}`,
      kind: 'duplicate',
      severity: 'warn',
      title: `Slow refresh finding ${idx + 1}`,
    }));
    resolveSlowDoctor({ items: slowItems, summary: { errors: 0, warnings: 11, info: 0, total: 11 } });
    await dismissPromise;

    assert.equal(ctlSlow.state.doctorDiagnostics?.items?.length, 11, 'Slow post-modal Doctor refresh must finish before continuing');

    // Now inject the 13-item fixture and switch to Doctor tab: no late refresh can overwrite it
    ctlSlow.state.doctorDiagnostics = {
      items: syntheticItems,
      summary: { errors: 0, warnings: 13, info: 0, total: 13 },
    };
    await sendKey(ttySlow.stdin, '3');
    await assertWaitFor(() => ctlSlow.state.tab === 2, 'Switch to Doctor tab after slow refresh');
    assert.equal(
      getDoctorDisplayItems(ctlSlow.state).length,
      13,
      'Doctor display list must retain all 13 synthetic items after post-modal refresh drains'
    );
  } finally {
    if (typeof resolveSlowDoctor === 'function') {
      resolveSlowDoctor({ items: [], summary: { errors: 0, warnings: 0, info: 0, total: 0 } });
    }
    ctlSlow?.exitAltScreen?.();
    await dismissPromise?.catch(() => {});
    rmTemp(tmpDir);
  }
});
