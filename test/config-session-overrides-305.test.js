import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';
import { runCliInProcess, withNoAutoBackup } from './helpers/in-process-cli.js';
import { waitForCondition } from './helpers/wait-for.js';

// Isolate process-level home/config/cache BEFORE importing app modules so live TUI tests
// never touch or migrate the developer's real user directories.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-305-env-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_CONFIG = path.join(ISOLATED_ROOT, 'config');
const ISOLATED_CACHE = path.join(ISOLATED_ROOT, 'cache');
for (const d of [ISOLATED_HOME, ISOLATED_CONFIG, ISOLATED_CACHE]) {
  fs.mkdirSync(d, { recursive: true });
}
const SAVED_PROCESS_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  APPDATA: process.env.APPDATA,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
  HM_CACHE_DIR: process.env.HM_CACHE_DIR,
};
process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.APPDATA = ISOLATED_ROOT;
process.env.LOCALAPPDATA = ISOLATED_ROOT;
process.env.XDG_CONFIG_HOME = ISOLATED_ROOT;
process.env.XDG_CACHE_HOME = ISOLATED_CACHE;
process.env.HM_CONFIG_DIR = ISOLATED_CONFIG;
process.env.HM_CACHE_DIR = ISOLATED_CACHE;

after(() => {
  for (const [k, v] of Object.entries(SAVED_PROCESS_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  {
    DEFAULT_CONFIG,
    MIN_CONFIG_NETWORK_TIMEOUT_MS,
    MAX_CONFIG_NETWORK_TIMEOUT_MS,
    CONFIG_KEY_REGISTRY,
    UI_CONFIG_KEY_SPECS,
    normalizeConfig,
    resolveUiConfigKey,
    getConfigValueCompletions,
  },
  {
    DEFAULT_NETWORK_TIMEOUT_MS,
    setDefaultCliTimeoutMs,
    getDefaultCliTimeoutMs,
    setConfigNetworkTimeoutMs,
    getConfigNetworkTimeoutMs,
    resolveNetworkTimeoutMs,
  },
  {
    isCiEnv,
    shouldEmitTerminalOsc,
    getOscProgressOverrideReason,
    resolveThemeSelection,
    getTheme,
    setTheme,
    getIconMode,
    setIconMode,
    isColorEnabled,
    isStderrColorEnabled,
    setColorPolicy,
    isOscProgressConfigEnabled,
    setOscProgressEnabled,
    stripAnsi,
  },
  { isInteractiveTerminal, findConflictingFlags },
  { generatePwshCompletion, generateBashCompletion, generateZshCompletion },
  {
    SETTINGS_CATEGORIES,
    createSettingsModalState,
    getSettingsRows,
    handleSettingsModalKey,
    buildSettingsModal,
    syncSettingsModalHarnesses,
  },
  { applyConfigPinsAndIgnores },
  { runTui },
] = await Promise.all([
  import('../src/config.js'),
  import('../src/net.js'),
  import('../src/ansi.js'),
  import('../src/cli/shared.js'),
  import('../src/cli/completion.js'),
  import('../src/tui/settings.js'),
  import('../src/tui/state.js'),
  import('../src/tui.js'),
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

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

function createCliSandbox(prefix = 'hm-305-cli-') {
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
    JSON.stringify({ detectDesktopApps: false }, null, 2),
    'utf8'
  );

  const offlineStubPath = path.join(tmp, 'offline-stub.mjs');
  fs.writeFileSync(
    offlineStubPath,
    "globalThis.fetch = async (input) => { const u = typeof input === 'string' ? input : input?.url || String(input); throw new Error('offline stub: ' + u); };\n",
    'utf8'
  );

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
    configDir,
    offlineStubUrl: pathToFileURL(offlineStubPath).href,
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

function runHmSubprocess(args, sandbox, extraEnv = {}) {
  return spawnSync(process.execPath, ['--import', sandbox.offlineStubUrl, BIN_PATH, ...args], {
    cwd: sandbox.work,
    env: withNoAutoBackup(sandbox.env(extraEnv)),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: 25_000,
    windowsHide: true,
  });
}

async function runHm(args, sandbox, extraEnv = {}) {
  return runCliInProcess(args, {
    cwd: sandbox.work,
    env: withNoAutoBackup(sandbox.env(extraEnv)),
  });
}

function createMockTty({ cols = 110, rows = 30 } = {}) {
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  const stderr = new PassThrough();
  stdin.isTTY = true;
  stdout.isTTY = true;
  stderr.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdin.setRawMode = () => stdin;
  stdout.on('data', () => {});
  return {
    stdin,
    stdout,
    stderr,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
  };
}

function waitTick(ms = 10) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendKey(stdin, seq, ms = 12) {
  stdin.write(seq);
  await waitTick(ms);
}

function createMockTuiServices(initialConfig = {}, extra = {}) {
  let storedConfig = normalizeConfig({ detectDesktopApps: false, ...initialConfig });
  const savedPatches = [];
  return {
    getConfig: () => storedConfig,
    setConfig: (next) => {
      storedConfig = normalizeConfig(next);
    },
    savedPatches,
    services: {
      configFileExists: () => true,
      loadConfig: () => normalizeConfig(storedConfig),
      saveConfig: (patch) => {
        savedPatches.push(patch);
        storedConfig = normalizeConfig({ ...storedConfig, ...patch });
        return { ok: true, config: normalizeConfig(storedConfig) };
      },
      saveConfigSafe: (patch) => {
        savedPatches.push(patch);
        storedConfig = normalizeConfig({ ...storedConfig, ...patch });
        return { ok: true, config: normalizeConfig(storedConfig) };
      },
      replaceConfigSafe: (nextCfg) => {
        storedConfig = normalizeConfig(nextCfg);
        return { ok: true, config: normalizeConfig(storedConfig) };
      },
      loadWslCache: () => ({}),
      attachDiskFootprints: () => {},
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanWslDistro: async () => ({ scanned: true, harnesses: [], mcps: [], skills: [], lsps: [] }),
      scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
      scanRunningProcesses: async () => ({
        totalAiRamBytes: 0,
        processes: [],
        byHarness: new Map(),
        byDesktop: new Map(),
        wslVm: { running: false, ramBytes: 0 },
      }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: () => ({
        configs: [],
        mcpServers: [],
        mcpGroups: [],
        skills: [],
        lsps: [],
        rules: [],
        hooks: [],
      }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      shouldEmitTerminalOsc: () => false,
      ...extra,
    },
  };
}

// ── 1. Strict normalizeConfig() validation ──────────────────────────────────

test('#305 normalizeConfig strictly validates all config keys while preserving valid values and unknown keys', () => {
  const valid = normalizeConfig({
    detectDesktopApps: false,
    icons: 'nerd',
    theme: '  Tokyo-Night  ',
    noColor: true,
    oscProgress: false,
    networkTimeout: 15000,
    registryUrl: 'https://example.com/catalog/registry.json',
    discoverLimitPerCategory: 25,
    mouse: false,
    keepLatestOldBackup: false,
    pinnedVersions: { claude: ' 2.1.0 ', prototype: '1.0.0' },
    ignoredHarnesses: [' Copilot ', 'COPILOT', 'aider'],
    updateOverrides: { claude: 'npm i -g @anthropic-ai/claude-code@latest' },
    customHarnesses: [{ id: 'my-agent', name: 'My Agent' }],
    viewMode: 'full',
    density: 'compact',
    reducedMotion: true,
    showWhatsNew: false,
    bugReportEnabled: false,
    lastSeenVersion: '2.8.1',
    ui: {
      showRamChip: true,
      showDoctorChip: false,
      inspectorMode: 'split',
      tabs: { discover: false, doctor: true, ecosystem: null },
    },
    extraCustomUserKey: 'keep-me',
  });

  assert.equal(valid.detectDesktopApps, false);
  assert.equal(valid.icons, 'nerd');
  assert.equal(valid.theme, 'tokyo-night');
  assert.equal(valid.noColor, true);
  assert.equal(valid.oscProgress, false);
  assert.equal(valid.networkTimeout, 15000);
  assert.equal(valid.registryUrl, 'https://example.com/catalog/registry.json');
  assert.equal(valid.discoverLimitPerCategory, 25);
  assert.equal(valid.mouse, false);
  assert.equal(valid.keepLatestOldBackup, false);
  assert.deepEqual(valid.pinnedVersions, { claude: '2.1.0', prototype: '1.0.0' });
  assert.deepEqual(valid.ignoredHarnesses, ['copilot', 'aider']);
  assert.deepEqual(valid.updateOverrides, { claude: 'npm i -g @anthropic-ai/claude-code@latest' });
  // Multiline / tab-containing updateOverrides commands are preserved verbatim
  const multilineOverride = normalizeConfig({
    updateOverrides: { claude: 'npm i -g foo &&\n\techo done' },
  });
  assert.equal(multilineOverride.updateOverrides.claude, 'npm i -g foo &&\n\techo done');
  assert.deepEqual(normalizeConfig({ updateOverrides: { bad: 'echo \x00nul' } }).updateOverrides, {});
  assert.equal(valid.customHarnesses.length, 1);
  assert.equal(valid.ui.inspectorMode, 'split');
  assert.equal(valid.ui.tabs.discover, false);
  assert.equal(valid.ui.tabs.doctor, true);
  assert.equal(/** @type {any} */ (valid).extraCustomUserKey, 'keep-me');

  // Invalid types & out-of-range values fall back cleanly to defaults
  const invalid = normalizeConfig({
    detectDesktopApps: 'false',
    icons: 'emoji',
    theme: '../etc/passwd',
    noColor: 1,
    oscProgress: 'off',
    networkTimeout: 500, // below MIN_CONFIG_NETWORK_TIMEOUT_MS
    registryUrl: 'http://insecure.example/registry.json',
    discoverLimitPerCategory: 101,
    mouse: 'no',
    keepLatestOldBackup: 0,
    pinnedVersions: { '': '1.0.0', badNum: 123, ctrl: '1.0\n0', ok: '1.2.3' },
    ignoredHarnesses: [null, 42, '', '  ', 'bad\nkey', 'Codex', 'codex'],
    updateOverrides: { bad: null, good: 'echo ok' },
    customHarnesses: ['bad', 123, null, ['arr'], { id: 'ok' }],
    viewMode: 'ultra',
    density: 'tiny',
    reducedMotion: 'yes',
    showWhatsNew: 0,
    bugReportEnabled: 'no',
    lastSeenVersion: 'not-semver',
    ui: { showRamChip: 'on', inspectorMode: 'floating', tabs: { discover: 1 } },
  });

  assert.equal(invalid.detectDesktopApps, DEFAULT_CONFIG.detectDesktopApps);
  assert.equal(invalid.icons, DEFAULT_CONFIG.icons);
  assert.equal(invalid.theme, DEFAULT_CONFIG.theme);
  assert.equal(invalid.noColor, DEFAULT_CONFIG.noColor);
  assert.equal(invalid.oscProgress, DEFAULT_CONFIG.oscProgress);
  assert.equal(invalid.networkTimeout, null);
  assert.equal(invalid.registryUrl, null);
  assert.equal(invalid.discoverLimitPerCategory, DEFAULT_CONFIG.discoverLimitPerCategory);
  assert.equal(invalid.mouse, DEFAULT_CONFIG.mouse);
  assert.equal(invalid.keepLatestOldBackup, DEFAULT_CONFIG.keepLatestOldBackup);
  assert.deepEqual(invalid.pinnedVersions, { ok: '1.2.3' });
  assert.deepEqual(invalid.ignoredHarnesses, ['codex']);
  assert.deepEqual(invalid.updateOverrides, { good: 'echo ok' });
  assert.deepEqual(invalid.customHarnesses, [{ id: 'ok' }]);
  assert.equal(invalid.viewMode, DEFAULT_CONFIG.viewMode);
  assert.equal(invalid.density, DEFAULT_CONFIG.density);
  assert.equal(invalid.reducedMotion, DEFAULT_CONFIG.reducedMotion);
  assert.equal(invalid.showWhatsNew, DEFAULT_CONFIG.showWhatsNew);
  assert.equal(invalid.bugReportEnabled, DEFAULT_CONFIG.bugReportEnabled);
  assert.equal(invalid.lastSeenVersion, null);
  assert.equal(invalid.ui.showRamChip, null);
  assert.equal(invalid.ui.inspectorMode, null);
  assert.equal(invalid.ui.tabs.discover, null);

  // Reserved theme IDs and upper bounds rejected
  assert.equal(normalizeConfig({ theme: 'list' }).theme, DEFAULT_CONFIG.theme);
  assert.equal(normalizeConfig({ networkTimeout: MAX_CONFIG_NETWORK_TIMEOUT_MS + 1 }).networkTimeout, null);
  assert.equal(normalizeConfig({ networkTimeout: 10_000.5 }).networkTimeout, null);
  assert.equal(normalizeConfig({ networkTimeout: MIN_CONFIG_NETWORK_TIMEOUT_MS }).networkTimeout, MIN_CONFIG_NETWORK_TIMEOUT_MS);
  assert.equal(normalizeConfig({ networkTimeout: MAX_CONFIG_NETWORK_TIMEOUT_MS }).networkTimeout, MAX_CONFIG_NETWORK_TIMEOUT_MS);
  assert.equal(normalizeConfig({ discoverLimitPerCategory: -1 }).discoverLimitPerCategory, DEFAULT_CONFIG.discoverLimitPerCategory);
  assert.equal(normalizeConfig({ discoverLimitPerCategory: 0 }).discoverLimitPerCategory, 0);
  assert.equal(normalizeConfig({ registryUrl: 'javascript:alert(1)' }).registryUrl, null);
});

// ── 2. networkTimeout precedence (call > --timeout > HM_TIMEOUT > config > default) ──

test('#305 resolveNetworkTimeoutMs enforces strict precedence: call > --timeout > HM_TIMEOUT > config > default', () => {
  const prevCli = getDefaultCliTimeoutMs();
  const prevCfg = getConfigNetworkTimeoutMs();
  try {
    setDefaultCliTimeoutMs(null);
    setConfigNetworkTimeoutMs(null);

    // 5. Operation default when nothing else set
    assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: {} }), 4500);
    assert.equal(resolveNetworkTimeoutMs({ env: {} }), DEFAULT_NETWORK_TIMEOUT_MS);

    // 4. config.networkTimeout beats operation default
    setConfigNetworkTimeoutMs(15_000);
    assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: {} }), 15_000);
    assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, configTimeoutMs: 22_000, env: {} }), 22_000);

    // 3. HM_TIMEOUT beats config.networkTimeout
    assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: { HM_TIMEOUT: '25s' } }), 25_000);

    // 2. CLI --timeout beats HM_TIMEOUT and config.networkTimeout
    setDefaultCliTimeoutMs(8000);
    assert.equal(resolveNetworkTimeoutMs({ defaultMs: 4500, env: { HM_TIMEOUT: '25s' } }), 8000);

    // 1. Explicit call timeoutMs beats everything
    assert.equal(resolveNetworkTimeoutMs({ timeoutMs: 3200, defaultMs: 4500, env: { HM_TIMEOUT: '25s' } }), 3200);
  } finally {
    setDefaultCliTimeoutMs(prevCli);
    setConfigNetworkTimeoutMs(prevCfg);
  }
});

// ── 3. Preferences session-override badges & effective toggles (unit) ───────

test('#305 Preferences sessionOverrides display badges and toggle/cycle cleanly from effective values', () => {
  const sm = createSettingsModalState(
    {
      ...DEFAULT_CONFIG,
      theme: 'copper-slate',
      icons: 'auto',
      mouse: true,
      noColor: false,
      oscProgress: true,
      networkTimeout: null,
    },
    [],
    {
      sessionOverrides: {
        theme: 'dracula',
        themeSource: '--theme',
        icons: 'ascii',
        iconOverride: 'ascii',
        iconsSource: '--ascii',
        mouse: false,
        mouseSource: '--no-mouse',
        noColor: true,
        noColorSource: 'NO_COLOR',
        noColorLocked: true,
        oscProgress: false,
        oscProgressSource: 'CI',
        oscProgressLocked: true,
        networkTimeout: 30_000,
        networkTimeoutSource: '--timeout',
        networkTimeoutLocked: true,
      },
    }
  );

  const rows = getSettingsRows(sm, 'Dracula');
  const byKey = new Map(rows.map((r) => [r.key, r]));

  assert.equal(byKey.get('theme').displayValue, 'Dracula (--theme)');
  assert.equal(byKey.get('theme').isSessionOverride, true);
  assert.equal(byKey.get('icons').displayValue, 'ascii (--ascii)');
  assert.equal(byKey.get('icons').effectiveValue, 'ascii');
  assert.equal(byKey.get('mouse').displayValue, 'OFF (--no-mouse)');
  assert.equal(byKey.get('mouse').effectiveValue, false);
  assert.equal(byKey.get('noColor').displayValue, 'ON (NO_COLOR; saved: OFF)');
  assert.equal(byKey.get('noColor').overrideLocked, true);
  assert.equal(byKey.get('oscProgress').displayValue, 'OFF (CI; saved: ON)');
  assert.equal(byKey.get('oscProgress').overrideLocked, true);
  assert.equal(byKey.get('networkTimeout').displayValue, '30s (--timeout; saved: Auto)');
  assert.equal(byKey.get('networkTimeout').overrideLocked, true);

  const patches = [];
  const notices = [];
  const cb = {
    onSavePatch: (p) => patches.push(p),
    onNotice: (level, text) => notices.push({ level, text }),
  };

  // Appearance category
  sm.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'appearance');

  // Toggle mouse (index 4): effective is OFF (--no-mouse) even though saved was ON -> MUST toggle to ON (true) and clear override!
  sm.selected = 4;
  handleSettingsModalKey(sm, '\r', { name: 'return' }, cb);
  assert.deepEqual(patches[0], { mouse: true });
  assert.equal(sm.sessionOverrides.mouse, null);
  assert.equal(getSettingsRows(sm, 'Dracula').find((r) => r.key === 'mouse').displayValue, 'ON');

  // Cycle icons (index 2): effective is ascii (--ascii) -> forward cycles ascii -> auto and clears override!
  sm.selected = 2;
  handleSettingsModalKey(sm, '', { name: 'right' }, cb);
  assert.deepEqual(patches[1], { icons: 'auto' });
  assert.equal(sm.sessionOverrides.icons, null);
  assert.equal(sm.sessionOverrides.iconOverride, null);
  assert.equal(sm.sessionOverrides.iconsCleared, true);
  assert.equal(getSettingsRows(sm, 'Dracula').find((r) => r.key === 'icons').displayValue, 'auto');

  // Toggle locked noColor (index 1): saved was false -> flips saved to true (not a silent no-op!)
  sm.selected = 1;
  handleSettingsModalKey(sm, '\r', { name: 'return' }, cb);
  assert.deepEqual(patches[2], { noColor: true });
  assert.equal(sm.configSnapshot.noColor, true);
  assert.equal(getSettingsRows(sm, 'Dracula').find((r) => r.key === 'noColor').displayValue, 'ON (NO_COLOR)');

  // Backspace reset on theme (index 0) clears session theme override even when saved theme was already default
  sm.selected = 0;
  handleSettingsModalKey(sm, '', { name: 'backspace' }, cb);
  assert.deepEqual(patches[3], { theme: DEFAULT_CONFIG.theme });
  assert.equal(sm.sessionOverrides.theme, null);

  // Cycle networkTimeout in Catalog & Advanced when custom value (7500) is saved
  sm.configSnapshot.networkTimeout = 7500;
  sm.sessionOverrides.networkTimeout = null;
  sm.sessionOverrides.networkTimeoutLocked = false;
  sm.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'advanced');
  const advRows = getSettingsRows(sm, 'Copper Slate').filter((r) => r.categoryId === 'advanced');
  const timeoutIdx = advRows.findIndex((r) => r.key === 'networkTimeout');
  assert.ok(timeoutIdx >= 0);
  sm.selected = timeoutIdx;
  handleSettingsModalKey(sm, '', { name: 'right' }, cb);
  assert.deepEqual(patches[4], { networkTimeout: 10_000 });
  assert.equal(sm.configSnapshot.networkTimeout, 10_000);
});

// ── 4. Live TUI: session overrides, HM_THEME fallback, live picker refresh, external reload ──

test('#305 live TUI: session overrides clear cleanly, invalid HM_THEME falls back to config.theme, picker refreshes live, and Preferences reloads external edits', async () => {
  const prevTheme = getTheme().id;
  const prevIcon = getIconMode();
  const prevStdoutColor = isColorEnabled();
  const prevStderrColor = isStderrColorEnabled();
  const prevOsc = isOscProgressConfigEnabled();
  const prevCfgTimeout = getConfigNetworkTimeoutMs();

  let resolveSlowScan;
  const slowScanPromise = new Promise((resolve) => {
    resolveSlowScan = resolve;
  });

  const tty = createMockTty({ cols: 110, rows: 30 });
  const mock = createMockTuiServices(
    {
      theme: 'dracula',
      icons: 'unicode',
      mouse: true,
      discoverLimitPerCategory: 10,
      networkTimeout: 15_000,
    },
    {
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnesses: () => slowScanPromise,
    }
  );

  let ctl;
  let runPromise = null;
  let scanSettled = false;
  const finishSlowScan = (payload = { harnesses: [], artifacts: [] }) => {
    if (!scanSettled && typeof resolveSlowScan === 'function') {
      scanSettled = true;
      resolveSlowScan(payload);
    }
  };
  try {
    // Start TUI without awaiting initial refresh so we can open Preferences while scan is in flight
    runPromise = runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: {
        HM_NO_WELCOME: '1',
        TERM: 'xterm-256color',
        HM_THEME: 'nonexistent-theme-305',
        HM_ICONS: 'ascii',
      },
      mouseOverride: false,
      flags: new Set(['--no-mouse']),
      escapeCodeTimeout: 10,
      services: mock.services,
    });

    await waitTick(30);
    // Invalid HM_THEME must fall back to saved config.theme ('dracula'), NOT default 'copper-slate'
    assert.equal(getTheme().id, 'dracula');
    assert.equal(getIconMode(), 'ascii');
    assert.equal(getConfigNetworkTimeoutMs(), 15_000);

    // Open Preferences while initial scan is still running and enter Pinned Versions picker
    await sendKey(tty.stdin, ',');
    await sendKey(tty.stdin, ']'); // tabs
    await sendKey(tty.stdin, ']'); // appearance
    await sendKey(tty.stdin, ']'); // updates
    await sendKey(tty.stdin, 'j'); // keepLatestOldBackup
    await sendKey(tty.stdin, 'j'); // pinnedVersions
    await sendKey(tty.stdin, '\r'); // enter pick-pin while harnesses === []

    // Now finish the initial host scan -> live picker must populate automatically!
    finishSlowScan({
      harnesses: [
        {
          id: 'claude',
          name: 'Claude Code',
          installed: true,
          installedVersion: '2.1.0',
          latestVersion: '3.0.0',
          updateStatus: 'outdated',
        },
        {
          id: 'codex',
          name: 'OpenAI Codex',
          installed: true,
          installedVersion: '0.50.0',
          latestVersion: '0.60.0',
          updateStatus: 'outdated',
        },
      ],
      artifacts: [],
    });
    ctl = await runPromise;
    await waitTick(30);

    assert.equal(ctl.state.settingsModal.mode, 'pick-pin');
    assert.equal(ctl.state.settingsModal.harnesses.length, 2, 'Live picker must refresh when initial scan finishes');
    const pinPlain = buildSettingsModal(ctl.state.settingsModal, 96, 26, 'Dracula')
      .lines.map((l) => stripAnsi(l))
      .join('\n');
    assert.match(pinPlain, /Claude Code/);
    assert.match(pinPlain, /OpenAI Codex/);

    // Warning notice recorded for invalid HM_THEME
    assert.ok(
      ctl.state.noticeHistory.some((n) => /nonexistent-theme-305/i.test(n.text) && /dracula/i.test(n.text)),
      'Invalid HM_THEME must emit fallback warning mentioning saved theme'
    );
    assert.equal(ctl.state.sessionUiOverrides.theme || null, null, 'Invalid HM_THEME must not create a session theme override');
    assert.equal(ctl.state.sessionUiOverrides.icons, 'ascii');
    assert.equal(ctl.state.sessionUiOverrides.iconsSource, 'HM_ICONS');
    assert.equal(ctl.state.sessionUiOverrides.mouse, false);
    assert.equal(ctl.state.sessionUiOverrides.mouseSource, '--no-mouse');

    // Direct unit check on syncSettingsModalHarnesses preserving selected harness by ID when a new item sorts ahead
    ctl.state.settingsModal.subSelected = 1; // OpenAI Codex
    syncSettingsModalHarnesses(ctl.state.settingsModal, [
      { id: 'aider', name: 'Aider', installed: true, installedVersion: '0.80.0' },
      { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.1.0' },
      { id: 'codex', name: 'OpenAI Codex', installed: true, installedVersion: '0.50.0' },
    ]);
    assert.equal(ctl.state.settingsModal.subSelected, 2, 'Highlighted harness ID must stay selected when list re-sorts');
    // Restore original 2 harnesses and verify clamping when highlighted item disappears
    syncSettingsModalHarnesses(ctl.state.settingsModal, ctl.state.harnesses);
    ctl.state.settingsModal.subSelected = 99;
    syncSettingsModalHarnesses(ctl.state.settingsModal, ctl.state.harnesses);
    assert.equal(ctl.state.settingsModal.subSelected, 1);

    async function escapeTo(expectedMode) {
      tty.stdin.write('\x1b');
      // Both the input demuxer and readline buffer a lone Escape before dispatch.
      const mode = () => (ctl.state.settingsModal === null ? null : ctl.state.settingsModal.mode);
      await waitForCondition(() => mode() === expectedMode, {
        intervalMs: 10,
        timeoutMs: 5000,
        throwOnTimeout: false,
      });
      assert.equal(mode(), expectedMode, 'Escape must reach the expected Preferences state');
    }

    // Exit pin picker -> go to Appearance -> toggle mouse (clears --no-mouse) and cycle icons (clears HM_ICONS)
    await escapeTo('main');
    ctl.state.settingsModal.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'appearance');
    ctl.state.settingsModal.selected = 4; // mouse
    await sendKey(tty.stdin, '\r');
    assert.equal(ctl.state.mouseEnabled, true, 'Toggling mouse from --no-mouse OFF must turn mouse ON live');
    assert.equal(ctl.state.sessionUiOverrides.mouse, null);

    ctl.state.settingsModal.selected = 2; // icons
    await sendKey(tty.stdin, '\r'); // ascii -> auto
    assert.equal(ctl.state.sessionUiOverrides.icons, null);
    assert.equal(ctl.state.sessionUiOverrides.iconsCleared, true);
    assert.notEqual(getIconMode(), 'ascii', 'Changing icons in Preferences must override HM_ICONS live');

    // Close Preferences, simulate external CLI edit to config.json, then reopen Preferences
    await escapeTo(null);

    mock.setConfig({
      theme: 'nord',
      icons: 'ascii',
      mouse: false,
      discoverLimitPerCategory: 30,
      networkTimeout: 60_000,
      pinnedVersions: { claude: '2.1.0' },
      ignoredHarnesses: ['codex'],
      viewMode: 'full',
    });

    await sendKey(tty.stdin, ',');
    assert.ok(ctl.state.settingsModal);
    assert.equal(getTheme().id, 'nord', 'Reopening Preferences must reload external theme edit');
    assert.equal(getIconMode(), 'ascii', 'Reopening Preferences must reload external icons edit');
    assert.equal(ctl.state.mouseEnabled, false, 'Reopening Preferences must reload external mouse edit');
    assert.equal(ctl.state.discoverLimit, 30, 'Reopening Preferences must reload external discoverLimit edit');
    assert.equal(getConfigNetworkTimeoutMs(), 60_000, 'Reopening Preferences must reload external networkTimeout edit');
    assert.equal(ctl.state.effectiveUi.viewMode, 'full', 'Reopening Preferences must reload external viewMode edit');
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'claude')?.pinnedVersion, '2.1.0');
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'claude')?.updateStatus, 'pinned');
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'codex')?.ignored, true);

    // Externally unpin claude and add a brand-new custom theme, then reopen Preferences
    await escapeTo(null);
    const customThemesDir = path.join(ISOLATED_CONFIG, 'themes');
    fs.mkdirSync(customThemesDir, { recursive: true });
    fs.writeFileSync(
      path.join(customThemesDir, 'live-custom-305.json'),
      JSON.stringify({
        id: 'live-custom-305',
        name: 'Live Custom 305',
        mode: 'dark',
        palette: {
          accent: '#cba6f7',
          accent2: '#89b4fa',
          ok: '#a6e3a1',
          warn: '#f9e2af',
          err: '#f38ba8',
          info: '#89dceb',
          text: '#cdd6f4',
          subtle: '#a6adc8',
          muted: '#6c7086',
          border: '#45475a',
          borderFocus: '#cba6f7',
          selBg: '#313244',
          tabBg: '#45475a',
          chipBg: '#24273a',
        },
      }),
      'utf8'
    );
    mock.setConfig({
      theme: 'live-custom-305',
      pinnedVersions: {},
      ignoredHarnesses: [],
    });
    await sendKey(tty.stdin, ',');
    assert.equal(getTheme().id, 'live-custom-305', 'Reopening Preferences must reload newly added custom themes');
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'claude')?.pinnedVersion, null);
    assert.equal(
      ctl.state.harnesses.find((h) => h.id === 'claude')?.updateStatus,
      'outdated',
      'Externally unpinning an outdated harness must recompute updateStatus to outdated'
    );
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'codex')?.ignored, false);

    // Verify applyConfigPinsAndIgnores reconciles stale in-flight scan results against latest config
    const staleScanHarnesses = [
      {
        id: 'claude',
        installed: true,
        installedVersion: '2.1.0',
        latestVersion: '3.0.0',
        pinnedVersion: null,
        ignored: false,
        updateStatus: 'outdated',
      },
      {
        id: 'codex',
        installed: true,
        installedVersion: '0.50.0',
        latestVersion: '0.60.0',
        pinnedVersion: '0.50.0',
        ignored: false,
        updateStatus: 'pinned',
      },
    ];
    applyConfigPinsAndIgnores(staleScanHarnesses, {
      pinnedVersions: { claude: '2.1.0' },
      ignoredHarnesses: ['codex'],
    });
    assert.equal(staleScanHarnesses[0].pinnedVersion, '2.1.0');
    assert.equal(staleScanHarnesses[0].updateStatus, 'pinned');
    assert.equal(staleScanHarnesses[1].pinnedVersion, null);
    assert.equal(staleScanHarnesses[1].updateStatus, 'outdated');
    assert.equal(staleScanHarnesses[1].ignored, true);
  } finally {
    finishSlowScan();
    if (!ctl && runPromise) {
      try {
        ctl = await runPromise;
      } catch {}
    }
    ctl?.exitAltScreen?.();
    setTheme(prevTheme);
    setIconMode(prevIcon);
    setColorPolicy({ stdout: prevStdoutColor, stderr: prevStderrColor });
    setOscProgressEnabled(prevOsc);
    setConfigNetworkTimeoutMs(prevCfgTimeout);
  }
});

// ── 5. Unified CI=false / CI=0 handling ─────────────────────────────────────

test('#305 unified CI=false / CI=0 handling never treats falsy CI values as CI', () => {
  for (const falsyCi of [undefined, '', '   ', '0', ' 0 ', 'false', 'FALSE', ' False ']) {
    const env = falsyCi === undefined ? { TERM: 'xterm-256color' } : { TERM: 'xterm-256color', CI: falsyCi };
    assert.equal(isCiEnv(env), false, `isCiEnv should be false for CI=${JSON.stringify(falsyCi)}`);
    assert.equal(
      isInteractiveTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true }, env }),
      true,
      `isInteractiveTerminal should allow TTY when CI=${JSON.stringify(falsyCi)}`
    );
    assert.equal(
      shouldEmitTerminalOsc({ isTTY: true, env }),
      true,
      `shouldEmitTerminalOsc should allow OSC when CI=${JSON.stringify(falsyCi)}`
    );
    assert.equal(getOscProgressOverrideReason({ env }).locked, false);
  }

  for (const truthyCi of ['1', 'true', 'TRUE', 'github']) {
    const env = { TERM: 'xterm-256color', CI: truthyCi };
    assert.equal(isCiEnv(env), true, `isCiEnv should be true for CI=${JSON.stringify(truthyCi)}`);
    assert.equal(isInteractiveTerminal({ stdin: { isTTY: true }, stdout: { isTTY: true }, env }), false);
    assert.equal(shouldEmitTerminalOsc({ isTTY: true, env }), false);
    const oscOv = getOscProgressOverrideReason({ env });
    assert.equal(oscOv.locked, true);
    assert.equal(oscOv.source, 'CI');
  }
});

// ── 6. Conflicting CLI flags, HM_THEME fallback, blank registry/pin, timeout & ui.* CLI setters ──

test('#305 CLI: conflicting flags exit 2 without mutating config', async () => {
  const conflictPairs = [
    ['--mouse', '--no-mouse'],
    ['--ascii', '--nerd'],
    ['--ascii', '--unicode'],
    ['--ascii', '--no-nerd'],
    ['--nerd', '--unicode'],
    ['--nerd', '--no-nerd'],
    ['--simple', '--full'],
  ];

  for (const pair of conflictPairs) {
    const conflict = findConflictingFlags(new Set(pair));
    assert.ok(conflict, `findConflictingFlags must detect ${pair.join(' ')}`);
  }

  const sb = createCliSandbox('hm-305-conflicts-');
  try {
    const e2eRes = runHmSubprocess(['--ascii', '--unicode', 'config', 'show'], sb);
    assert.equal(e2eRes.status, 2, `Expected E2E exit 2, got ${e2eRes.status}: ${e2eRes.stderr}`);
    assert.match(e2eRes.stderr, /Conflicting options/i);

    for (const pair of conflictPairs) {
      const res = await runHm([...pair, 'config', 'show'], sb);
      assert.equal(res.status, 2, `Expected exit 2 for ${pair.join(' ')}, got ${res.status}: ${res.stderr}`);
      assert.match(res.stderr, /Conflicting options/i);
    }
  } finally {
    sb.cleanup();
  }
});

test('#305 CLI: hm config timeout, ui.* setters, blank registry/pin rejection, invalid HM_THEME fallback, and value-aware completions', async () => {
  const sb = createCliSandbox('hm-305-cli-');
  try {
    // 1. hm config timeout <ms|duration|auto|off> + validation
    const setMs = await runHm(['config', 'timeout', '15000', '--json'], sb);
    assert.equal(setMs.status, 0, setMs.stderr || setMs.stdout);
    assert.deepEqual(JSON.parse(setMs.stdout).value, 15_000);
    assert.equal(JSON.parse(setMs.stdout).key, 'networkTimeout');

    const setDur = await runHm(['config', 'network-timeout', '45s', '--json'], sb);
    assert.equal(setDur.status, 0, setDur.stderr || setDur.stdout);
    assert.equal(JSON.parse(setDur.stdout).value, 45_000);

    const showTimeout = await runHm(['config', 'show'], sb);
    assert.equal(showTimeout.status, 0, showTimeout.stderr || showTimeout.stdout);
    assert.match(showTimeout.stdout, /networkTimeout:\s+45s \(45000ms\)/);

    const setAuto = await runHm(['config', 'timeout', 'auto', '--json'], sb);
    assert.equal(setAuto.status, 0, setAuto.stderr || setAuto.stdout);
    assert.equal(JSON.parse(setAuto.stdout).value, null);

    const setOff = await runHm(['config', 'timeout', 'off', '--json'], sb);
    assert.equal(setOff.status, 0, setOff.stderr || setOff.stdout);
    assert.equal(JSON.parse(setOff.stdout).value, null);

    for (const badArgs of [
      ['config', 'timeout'],
      ['config', 'timeout', '500'],
      ['config', 'timeout', '120001'],
      ['config', 'timeout', '5m'],
      ['config', 'timeout', '0'],
      ['config', 'timeout', '-5000'],
      ['config', 'timeout', 'nope'],
    ]) {
      const bad = await runHm(badArgs, sb);
      assert.equal(bad.status, 2, `Expected exit 2 for hm ${badArgs.join(' ')}, got ${bad.status}`);
    }

    // 2. ui.* and ui.tabs.* CLI setters (including auto -> null and aliases)
    assert.equal(UI_CONFIG_KEY_SPECS.length, 8);
    assert.ok(CONFIG_KEY_REGISTRY.some((e) => e.name === 'timeout'));
    assert.equal(resolveUiConfigKey('ui.ram-chip')?.id, 'ui.showRamChip');
    assert.equal(resolveUiConfigKey('ui.tab.doctor')?.id, 'ui.tabs.doctor');

    const uiChecks = [
      { args: ['config', 'ui.inspectorMode', 'split', '--json'], key: 'ui.inspectorMode', value: 'split' },
      { args: ['config', 'ui.inspector', 'auto', '--json'], key: 'ui.inspectorMode', value: null },
      { args: ['config', 'ui.showRamChip', 'on', '--json'], key: 'ui.showRamChip', value: true },
      { args: ['config', 'ui.ram-chip', 'auto', '--json'], key: 'ui.showRamChip', value: null },
      { args: ['config', 'ui.showDoctorChip', 'off', '--json'], key: 'ui.showDoctorChip', value: false },
      { args: ['config', 'ui.showWslChip', 'on', '--json'], key: 'ui.showWslChip', value: true },
      { args: ['config', 'ui.showThemeHint', 'off', '--json'], key: 'ui.showThemeHint', value: false },
      { args: ['config', 'ui.tabs.discover', 'off', '--json'], key: 'ui.tabs.discover', value: false },
      { args: ['config', 'ui.tabs.doctor', 'on', '--json'], key: 'ui.tabs.doctor', value: true },
      { args: ['config', 'ui.tab.ecosystem', 'on', '--json'], key: 'ui.tabs.ecosystem', value: true },
      { args: ['config', 'ui.tabs.ecosystem', 'auto', '--json'], key: 'ui.tabs.ecosystem', value: null },
    ];
    for (const chk of uiChecks) {
      const res = await runHm(chk.args, sb);
      assert.equal(res.status, 0, `hm ${chk.args.join(' ')} failed: ${res.stderr || res.stdout}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.key, chk.key);
      assert.equal(parsed.value, chk.value);
    }

    assert.equal((await runHm(['config', 'ui.inspectorMode'], sb)).status, 2);
    assert.equal((await runHm(['config', 'ui.inspectorMode', 'bogus'], sb)).status, 2);
    assert.equal((await runHm(['config', 'ui.tabs.doctor', 'maybe'], sb)).status, 2);

    // 3. Blank `hm config registry` and `hm config pin <id>` exit 2 without wiping existing settings
    assert.equal((await runHm(['config', 'registry', 'https://example.com/custom.json'], sb)).status, 0);
    assert.equal((await runHm(['config', 'pin', 'claude', '2.1.0'], sb)).status, 0);

    const blankReg = await runHm(['config', 'registry'], sb);
    assert.equal(blankReg.status, 2, 'Blank `hm config registry` must exit 2 instead of resetting');
    const blankPin = await runHm(['config', 'pin', 'claude'], sb);
    assert.equal(blankPin.status, 2, 'Blank `hm config pin <id>` must exit 2 instead of unpinning');
    const wsPin = await runHm(['config', 'pin', 'claude', '   '], sb);
    assert.equal(wsPin.status, 2, 'Whitespace-only pin version must exit 2 instead of silently unpinning');
    const protoPin = await runHm(['config', 'pin', '__proto__', '1.0.0', '--json'], sb);
    assert.equal(protoPin.status, 2, 'Reserved prototype key pin ID must exit 2');

    const afterBlank = JSON.parse(fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8'));
    assert.equal(afterBlank.registryUrl, 'https://example.com/custom.json');
    assert.equal(afterBlank.pinnedVersions.claude, '2.1.0');

    // Explicit default/off works cleanly
    assert.equal((await runHm(['config', 'registry', 'off', '--json'], sb)).status, 0);
    assert.equal((await runHm(['config', 'pin', 'claude', 'off', '--json'], sb)).status, 0);

    // 4. Invalid HM_THEME falls back to saved config.theme (not default copper-slate)
    assert.equal((await runHm(['config', 'theme', 'dracula'], sb)).status, 0);
    const badThemeShow = await runHm(['config', 'show'], sb, { HM_THEME: 'totally-unknown-theme' });
    assert.equal(badThemeShow.status, 0, badThemeShow.stderr || badThemeShow.stdout);
    assert.match(badThemeShow.stdout, /theme:\s+dracula\b/);
    assert.match(badThemeShow.stderr, /Ignoring unknown HM_THEME/i);
    assert.match(badThemeShow.stderr, /dracula/);

    // --json stays clean even with invalid HM_THEME
    const badThemeJson = await runHm(['config', 'show', '--json'], sb, { HM_THEME: 'totally-unknown-theme' });
    assert.equal(badThemeJson.status, 0);
    assert.equal(JSON.parse(badThemeJson.stdout).config.theme, 'dracula');

    // resolveThemeSelection unit check (including C1 control stripping)
    const sel = resolveThemeSelection({ envTheme: 'missing\u009b[31m', configTheme: 'nord' });
    assert.equal(sel.theme.id, 'nord');
    assert.equal(sel.source, null);
    assert.match(sel.warning || '', /nord/);
    assert.equal(/[\u0080-\u009f]/.test(sel.warning || ''), false, 'Warning must strip C1 controls');

    // 5. Value-aware completions across pwsh, bash, zsh
    assert.deepEqual(getConfigValueCompletions('ui.inspectorMode'), ['auto', 'split', 'popup']);
    assert.deepEqual(getConfigValueCompletions('ui.tabs.doctor'), ['auto', 'on', 'off']);
    assert.ok(getConfigValueCompletions('timeout').includes('auto'));
    assert.ok(getConfigValueCompletions('theme', { themeIds: ['dracula'] }).includes('dracula'));

    const pwsh = generatePwshCompletion();
    const bash = generateBashCompletion();
    const zsh = generateZshCompletion();
    assert.ok(bash.includes('((++pos_count))'), 'Bash completion must use pre-increment for set -e safety');
    assert.ok(!bash.includes('((pos_count++))'), 'Bash completion must avoid failing post-increment from 0');
    for (const [label, script] of [['pwsh', pwsh], ['bash', bash], ['zsh', zsh]]) {
      assert.ok(script.includes('timeout'), `${label} completion must include timeout`);
      assert.ok(script.includes('ui.inspectorMode'), `${label} completion must include ui.inspectorMode`);
      assert.ok(script.includes('ui.tabs.doctor'), `${label} completion must include ui.tabs.doctor`);
      assert.ok(script.includes('split'), `${label} completion must include inspector values`);
      assert.ok(script.includes('dracula'), `${label} completion must include theme values`);
    }
  } finally {
    sb.cleanup();
  }
});

test('#305 Welcome save failure restores effective --ascii icon override', async () => {
  const prevTheme = getTheme().id;
  const prevIcon = getIconMode();
  const prevStdoutColor = isColorEnabled();
  const prevStderrColor = isStderrColorEnabled();
  const prevOsc = isOscProgressConfigEnabled();
  const prevCfgTimeout = getConfigNetworkTimeoutMs();

  const tty = createMockTty({ cols: 110, rows: 30 });
  const mock = createMockTuiServices(
    { theme: 'copper-slate', icons: 'unicode' },
    {
      saveConfigSafe: () => ({ ok: false, code: 'EACCES', error: 'read-only config' }),
    }
  );
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color' },
      iconOverride: 'ascii',
      flags: new Set(['--ascii']),
      escapeCodeTimeout: 10,
      services: mock.services,
    });
    assert.equal(getIconMode(), 'ascii');

    // Open Welcome manually via Preferences -> Open Welcome & Setup card
    await sendKey(tty.stdin, ',');
    assert.ok(ctl.state.settingsModal);
    const allRows = getSettingsRows(ctl.state.settingsModal, 'Copper Slate');
    const welcomeRow = allRows.find((r) => r.key === 'openWelcome');
    assert.ok(welcomeRow, 'Preferences must include openWelcome row');
    ctl.state.settingsModal.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === welcomeRow.categoryId);
    const catRows = allRows.filter((r) => r.categoryId === welcomeRow.categoryId);
    ctl.state.settingsModal.selected = catRows.findIndex((r) => r.key === 'openWelcome');
    await sendKey(tty.stdin, '\r');
    assert.ok(ctl.state.welcomeModal, 'Welcome modal should open');

    // Preview another icon set (focus icons row: down twice -> viewMode -> theme -> icons) and cycle right
    await sendKey(tty.stdin, 'j'); // theme
    await sendKey(tty.stdin, 'j'); // icons
    await sendKey(tty.stdin, 'l'); // preview next icon set (ascii -> auto/unicode)
    assert.notEqual(getIconMode(), 'ascii', 'Previewing icon mode in Welcome should render preview live');

    // Press Enter to save -> saveConfigSafe fails -> must revert back to --ascii override!
    await sendKey(tty.stdin, '\r');
    assert.equal(ctl.state.welcomeModal, null);
    assert.equal(getIconMode(), 'ascii', 'Failed Welcome save must restore effective --ascii icon mode');
    assert.equal(ctl.state.sessionUiOverrides.icons, 'ascii');
  } finally {
    ctl?.exitAltScreen?.();
    setTheme(prevTheme);
    setIconMode(prevIcon);
    setColorPolicy({ stdout: prevStdoutColor, stderr: prevStderrColor });
    setOscProgressEnabled(prevOsc);
    setConfigNetworkTimeoutMs(prevCfgTimeout);
  }
});

test('#305 live TUI refresh (r) preserves externally added pins and ignores without opening Preferences', async () => {
  const prevTheme = getTheme().id;
  const prevIcon = getIconMode();
  const prevStdoutColor = isColorEnabled();
  const prevStderrColor = isStderrColorEnabled();
  const prevOsc = isOscProgressConfigEnabled();
  const prevCfgTimeout = getConfigNetworkTimeoutMs();

  const tty = createMockTty({ cols: 110, rows: 30 });
  const mock = createMockTuiServices(
    { theme: 'copper-slate', pinnedVersions: {}, ignoredHarnesses: [] },
    {
      scanHostHarnesses: async () => ({
        harnesses: [
          {
            id: 'claude',
            name: 'Claude Code',
            installed: true,
            installedVersion: '2.1.0',
            latestVersion: '3.0.0',
            pinnedVersion: null,
            ignored: false,
            updateStatus: 'outdated',
          },
          {
            id: 'codex',
            name: 'OpenAI Codex',
            installed: true,
            installedVersion: '0.50.0',
            latestVersion: '0.60.0',
            pinnedVersion: null,
            ignored: false,
            updateStatus: 'outdated',
          },
        ],
        artifacts: [],
      }),
    }
  );
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color' },
      escapeCodeTimeout: 10,
      services: mock.services,
    });
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'claude')?.updateStatus, 'outdated');
    assert.equal(ctl.state.harnesses.find((h) => h.id === 'codex')?.ignored, false);

    // Simulate external CLI pin & ignore without opening Preferences, then trigger TUI refresh ('r')
    mock.setConfig({
      pinnedVersions: { claude: '2.1.0' },
      ignoredHarnesses: ['codex'],
    });
    await sendKey(tty.stdin, 'r', 80);
    await waitTick(40);

    const claude = ctl.state.harnesses.find((h) => h.id === 'claude');
    const codex = ctl.state.harnesses.find((h) => h.id === 'codex');
    assert.equal(claude?.pinnedVersion, '2.1.0', 'Refresh must preserve externally saved pin');
    assert.equal(claude?.updateStatus, 'pinned', 'Refresh must mark externally pinned harness as pinned');
    assert.equal(codex?.ignored, true, 'Refresh must preserve externally saved ignore');
  } finally {
    ctl?.exitAltScreen?.();
    setTheme(prevTheme);
    setIconMode(prevIcon);
    setColorPolicy({ stdout: prevStdoutColor, stderr: prevStderrColor });
    setOscProgressEnabled(prevOsc);
    setConfigNetworkTimeoutMs(prevCfgTimeout);
  }
});
