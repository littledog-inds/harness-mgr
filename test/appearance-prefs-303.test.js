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

// Isolate process-level home/config/cache BEFORE importing app modules so live TUI tests
// never touch or migrate the developer's real user directories.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-303-env-'));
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
  { DEFAULT_CONFIG, loadConfig, saveConfigSafe, replaceConfigSafe },
  {
    isColorEnabled,
    isStderrColorEnabled,
    resolveStreamColorPolicy,
    getColorPolicyOverrideReason,
    setColorPolicy,
    shouldEmitOscProgress,
    supportsOscProgress,
    setOscProgressEnabled,
    isOscProgressConfigEnabled,
    clearOscProgress,
    OSC_PROGRESS_CLEAR,
  },
  {
    SETTINGS_CATEGORIES,
    createSettingsModalState,
    getSettingsRows,
    getVisibleSettingsRows,
    handleSettingsModalKey,
    buildSettingsModal,
  },
  { shouldEmitCliProgress },
  { runTui },
] = await Promise.all([
  import('../src/config.js'),
  import('../src/ansi.js'),
  import('../src/tui/settings.js'),
  import('../src/cli/progress.js'),
  import('../src/tui.js'),
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const TTY = { isTTY: true };
const PIPE = { isTTY: false };
const CLEAN_ENV = { TERM: 'xterm-256color' };
const ANSI_ESCAPE_RE = /\x1b(?:\[|\])/;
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

function createCliSandbox(prefix = 'hm-303-') {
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

  const offlineStubPath = path.join(tmp, 'offline-stub.mjs');
  fs.writeFileSync(
    offlineStubPath,
    "globalThis.fetch = async (input) => { const u = typeof input === 'string' ? input : input?.url || String(input); throw new Error('offline stub: ' + u); };\n",
    'utf8'
  );
  const ttyPreloadPath = path.join(tmp, 'tty-preload.mjs');
  fs.writeFileSync(
    ttyPreloadPath,
    [
      "Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });",
      "Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });",
      "globalThis.fetch = async (input) => { const u = typeof input === 'string' ? input : input?.url || String(input); throw new Error('offline stub: ' + u); };",
    ].join('\n') + '\n',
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
    ttyPreloadUrl: pathToFileURL(ttyPreloadPath).href,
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

function runHm(args, sandbox, extraEnv = {}, { simulateTty = false } = {}) {
  const preloadUrl = simulateTty ? sandbox.ttyPreloadUrl : sandbox.offlineStubUrl;
  return spawnSync(process.execPath, ['--import', preloadUrl, BIN_PATH, ...args], {
    cwd: sandbox.work,
    env: sandbox.env(extraEnv),
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    timeout: process.platform === 'win32' ? 60_000 : 25_000,
    windowsHide: true,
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

  let output = '';
  stdout.on('data', (chunk) => {
    output += chunk.toString('utf8');
  });

  return {
    stdin,
    stdout,
    stderr,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    getOutput: () => output,
    clearOutput: () => {
      output = '';
    },
  };
}

function waitTick(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendKey(stdin, seq, ms = 25) {
  stdin.write(seq);
  await waitTick(ms);
}

function createTuiTestServices(initialConfig = {}) {
  let storedConfig = {
    ...DEFAULT_CONFIG,
    detectDesktopApps: false,
    reducedMotion: false,
    ...initialConfig,
  };
  const savedPatches = [];
  let resetCalls = 0;

  return {
    getConfig: () => storedConfig,
    savedPatches,
    getResetCalls: () => resetCalls,
    services: {
      configFileExists: () => true,
      loadConfig: () => ({ ...storedConfig }),
      saveConfig: (patch) => {
        savedPatches.push(patch);
        storedConfig = { ...storedConfig, ...patch };
        return { ok: true, config: { ...storedConfig } };
      },
      saveConfigSafe: (patch) => {
        savedPatches.push(patch);
        storedConfig = { ...storedConfig, ...patch };
        return { ok: true, config: { ...storedConfig } };
      },
      replaceConfigSafe: (nextCfg) => {
        resetCalls++;
        storedConfig = { ...DEFAULT_CONFIG, ...nextCfg };
        return { ok: true, config: { ...storedConfig } };
      },
      loadWslCache: () => ({}),
      resolveIconMode: (cfgIcons) => ({
        mode: cfgIcons === 'ascii' ? 'ascii' : 'unicode',
        setting: cfgIcons || 'auto',
        detection: { detected: false, reason: 'mock', installedFonts: [] },
      }),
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
    },
  };
}

// ── 1. Config defaults, normalization, strict boolean validation, and reset ──

test('#303 config: DEFAULT_CONFIG, loadConfig normalization, strict boolean validation, and resetConfig', () => {
  assert.equal(DEFAULT_CONFIG.noColor, false);
  assert.equal(DEFAULT_CONFIG.oscProgress, true);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-303-cfg-'));
  try {
    // Missing config file yields clean defaults
    const emptyCfg = loadConfig({ configDir: tmpDir });
    assert.equal(emptyCfg.noColor, false);
    assert.equal(emptyCfg.oscProgress, true);

    // Invalid non-boolean values fall back cleanly to defaults
    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ noColor: 'true', oscProgress: 0 }),
      'utf8'
    );
    const invalidCfg = loadConfig({ configDir: tmpDir });
    assert.equal(invalidCfg.noColor, false);
    assert.equal(invalidCfg.oscProgress, true);

    fs.writeFileSync(
      path.join(tmpDir, 'config.json'),
      JSON.stringify({ noColor: 1, oscProgress: 'false' }),
      'utf8'
    );
    const invalidCfg2 = loadConfig({ configDir: tmpDir });
    assert.equal(invalidCfg2.noColor, false);
    assert.equal(invalidCfg2.oscProgress, true);

    // Valid booleans persist and round-trip accurately
    const saveRes = saveConfigSafe({ noColor: true, oscProgress: false }, { configDir: tmpDir });
    assert.equal(saveRes.ok, true);
    assert.equal(saveRes.config.noColor, true);
    assert.equal(saveRes.config.oscProgress, false);

    const loaded = loadConfig({ configDir: tmpDir });
    assert.equal(loaded.noColor, true);
    assert.equal(loaded.oscProgress, false);

    // Saving non-boolean patch values normalizes cleanly to defaults
    const badPatch = saveConfigSafe({ noColor: 'yes', oscProgress: null }, { configDir: tmpDir });
    assert.equal(badPatch.ok, true);
    assert.equal(badPatch.config.noColor, false);
    assert.equal(badPatch.config.oscProgress, true);

    // Replace/reset restores defaults
    saveConfigSafe({ noColor: true, oscProgress: false }, { configDir: tmpDir });
    const resetRes = replaceConfigSafe({ ...DEFAULT_CONFIG }, { configDir: tmpDir });
    assert.equal(resetRes.ok, true);
    assert.equal(resetRes.config.noColor, false);
    assert.equal(resetRes.config.oscProgress, true);
  } finally {
    rmTemp(tmpDir);
  }
});

// ── 2. resolveStreamColorPolicy precedence matrix with configNoColor ─────────

test('#303 resolveStreamColorPolicy: full precedence matrix with configNoColor', () => {
  // configNoColor: true disables color on TTY when no higher override is active
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: TTY, stderr: TTY, configNoColor: true }),
    { stdout: false, stderr: false }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: TTY, stderr: PIPE, configNoColor: true }),
    { stdout: false, stderr: false }
  );

  // configNoColor: false falls through to per-stream TTY
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: CLEAN_ENV, stdout: TTY, stderr: PIPE, configNoColor: false }),
    { stdout: true, stderr: false }
  );

  // Non-boolean truthy configNoColor does not accidentally disable color (strict === true)
  assert.deepEqual(
    resolveStreamColorPolicy({
      flags: new Set(),
      env: CLEAN_ENV,
      stdout: TTY,
      stderr: TTY,
      configNoColor: /** @type {any} */ ('true'),
    }),
    { stdout: true, stderr: true }
  );

  // --color and non-zero FORCE_COLOR beat configNoColor: true (even off-TTY)
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(['--color']), env: CLEAN_ENV, stdout: PIPE, stderr: PIPE, configNoColor: true }),
    { stdout: true, stderr: true }
  );
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '1' }, stdout: PIPE, stderr: PIPE, configNoColor: true }),
    { stdout: true, stderr: true }
  );

  // FORCE_COLOR=0 does NOT override configNoColor: true
  assert.deepEqual(
    resolveStreamColorPolicy({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '0' }, stdout: TTY, stderr: TTY, configNoColor: true }),
    { stdout: false, stderr: false }
  );

  // Higher-priority opt-outs (--json, --plain, --no-color, NO_COLOR, HM_NO_COLOR, TERM=dumb) beat --color & FORCE_COLOR regardless of configNoColor
  const optOuts = [
    { flags: new Set(['--json', '--color']), env: { ...CLEAN_ENV, FORCE_COLOR: '1' } },
    { flags: new Set(['--plain', '--color']), env: { ...CLEAN_ENV, FORCE_COLOR: '1' } },
    { flags: new Set(['--no-color', '--color']), env: { ...CLEAN_ENV, FORCE_COLOR: '1' } },
    { flags: new Set(['--color']), env: { ...CLEAN_ENV, NO_COLOR: '1', FORCE_COLOR: '1' } },
    { flags: new Set(['--color']), env: { ...CLEAN_ENV, HM_NO_COLOR: '1', FORCE_COLOR: '1' } },
    { flags: new Set(['--color']), env: { TERM: 'dumb', FORCE_COLOR: '1' } },
  ];
  for (const scenario of optOuts) {
    assert.deepEqual(
      resolveStreamColorPolicy({ ...scenario, stdout: TTY, stderr: TTY, configNoColor: false }),
      { stdout: false, stderr: false }
    );
    assert.deepEqual(
      resolveStreamColorPolicy({ ...scenario, stdout: TTY, stderr: TTY, configNoColor: true }),
      { stdout: false, stderr: false }
    );
  }

  // getColorPolicyOverrideReason reports exact locking source
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(), env: CLEAN_ENV }), {
    locked: false,
    enabled: null,
    source: null,
  });
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(['--color']), env: CLEAN_ENV }), {
    locked: true,
    enabled: true,
    source: '--color',
  });
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(), env: { ...CLEAN_ENV, FORCE_COLOR: '1' } }), {
    locked: true,
    enabled: true,
    source: 'FORCE_COLOR',
  });
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(['--no-color', '--color']), env: CLEAN_ENV }), {
    locked: true,
    enabled: false,
    source: '--no-color',
  });
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(['--color']), env: { ...CLEAN_ENV, NO_COLOR: '1' } }), {
    locked: true,
    enabled: false,
    source: 'NO_COLOR',
  });
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(['--color']), env: { ...CLEAN_ENV, HM_NO_COLOR: '1' } }), {
    locked: true,
    enabled: false,
    source: 'HM_NO_COLOR',
  });
  assert.deepEqual(getColorPolicyOverrideReason({ flags: new Set(['--color']), env: { TERM: 'dumb' } }), {
    locked: true,
    enabled: false,
    source: 'TERM=dumb',
  });
});

// ── 3. OSC 9;4 progress precedence & helpers ────────────────────────────────

test('#303 OSC 9;4 progress: HM_OSC_PROGRESS > config.oscProgress > terminal detection, plus clearOscProgress', () => {
  const prevOscConfig = isOscProgressConfigEnabled();
  try {
    assert.equal(setOscProgressEnabled(null), true);
    assert.equal(isOscProgressConfigEnabled(), true);

    // Supported terminal with default config (enabled) -> true
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1', TERM: 'xterm-256color' }, true), true);
    assert.equal(supportsOscProgress({ TERM_PROGRAM: 'ghostty', TERM: 'xterm-ghostty' }, true), true);
    assert.equal(shouldEmitOscProgress({ env: { WT_SESSION: 'wt-1' }, isTTY: true }), true);

    // Unsupported terminal (iTerm2 / plain xterm) -> false even when config enabled
    assert.equal(supportsOscProgress({ TERM_PROGRAM: 'iTerm.app', TERM: 'xterm-256color' }, true), false);
    assert.equal(supportsOscProgress({ TERM: 'xterm-256color' }, true), false);

    // Non-TTY -> always false even with WT_SESSION or HM_OSC_PROGRESS=1
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1' }, false), false);
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1', HM_OSC_PROGRESS: '1' }, false), false);

    // Config oscProgress=false disables emission on supported terminals
    assert.equal(setOscProgressEnabled(false), false);
    assert.equal(isOscProgressConfigEnabled(), false);
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1', TERM: 'xterm-256color' }, true), false);
    assert.equal(shouldEmitOscProgress({ env: { TERM_PROGRAM: 'WezTerm' }, isTTY: true }), false);

    // HM_OSC_PROGRESS=1 overrides config oscProgress=false (even on plain xterm TTY)
    assert.equal(supportsOscProgress({ TERM: 'xterm-256color', HM_OSC_PROGRESS: '1' }, true), true);
    assert.equal(shouldEmitOscProgress({ env: { WT_SESSION: 'wt-1', HM_OSC_PROGRESS: '1' }, isTTY: true }), true);

    // HM_OSC_PROGRESS=0 overrides config oscProgress=true
    setOscProgressEnabled(true);
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1', HM_OSC_PROGRESS: '0' }, true), false);
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1', HM_OSC_PROGRESS: 'off' }, true), false);

    // Explicit opts.oscProgress overrides module default cleanly
    assert.equal(shouldEmitOscProgress({ env: { WT_SESSION: 'wt-1' }, isTTY: true, oscProgress: false }), false);
    setOscProgressEnabled(false);
    assert.equal(shouldEmitOscProgress({ env: { WT_SESSION: 'wt-1' }, isTTY: true, oscProgress: true }), true);

    // Whitespace-only HM_OSC_PROGRESS is treated as unset (falls back to config & terminal detection)
    setOscProgressEnabled(false);
    assert.equal(supportsOscProgress({ WT_SESSION: 'wt-1', HM_OSC_PROGRESS: '   ' }, true), false);
    setOscProgressEnabled(true);
    assert.equal(supportsOscProgress({ TERM: 'xterm-256color', HM_OSC_PROGRESS: '   ' }, true), false);

    // Term-only options object form is recognized by supportsOscProgress on TTY
    const origStdoutTty = Object.getOwnPropertyDescriptor(process.stdout, 'isTTY');
    const prevTermEnv = process.env.TERM;
    const prevWtEnv = process.env.WT_SESSION;
    const prevTermProgEnv = process.env.TERM_PROGRAM;
    const prevCiEnv = process.env.CI;
    const prevOscEnv = process.env.HM_OSC_PROGRESS;
    try {
      Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
      process.env.TERM = 'xterm-256color';
      delete process.env.WT_SESSION;
      delete process.env.TERM_PROGRAM;
      delete process.env.CI;
      delete process.env.HM_OSC_PROGRESS;
      assert.equal(supportsOscProgress({ term: 'xterm-ghostty' }), true);
    } finally {
      if (origStdoutTty) Object.defineProperty(process.stdout, 'isTTY', origStdoutTty);
      else delete process.stdout.isTTY;
      if (prevTermEnv === undefined) delete process.env.TERM;
      else process.env.TERM = prevTermEnv;
      if (prevWtEnv === undefined) delete process.env.WT_SESSION;
      else process.env.WT_SESSION = prevWtEnv;
      if (prevTermProgEnv === undefined) delete process.env.TERM_PROGRAM;
      else process.env.TERM_PROGRAM = prevTermProgEnv;
      if (prevCiEnv === undefined) delete process.env.CI;
      else process.env.CI = prevCiEnv;
      if (prevOscEnv === undefined) delete process.env.HM_OSC_PROGRESS;
      else process.env.HM_OSC_PROGRESS = prevOscEnv;
    }

    // shouldEmitCliProgress honors configNoColor unless --color or non-zero FORCE_COLOR overrides it
    const mockErrTty = { isTTY: true, write: () => true };
    assert.equal(shouldEmitCliProgress({ stderr: mockErrTty, env: CLEAN_ENV, configNoColor: false }), true);
    assert.equal(shouldEmitCliProgress({ stderr: mockErrTty, env: CLEAN_ENV, configNoColor: true }), false);
    assert.equal(
      shouldEmitCliProgress({ stderr: mockErrTty, env: CLEAN_ENV, flags: new Set(['--color']), configNoColor: true }),
      true
    );
    assert.equal(
      shouldEmitCliProgress({ stderr: mockErrTty, env: { ...CLEAN_ENV, FORCE_COLOR: '1' }, configNoColor: true }),
      true
    );
    assert.equal(
      shouldEmitCliProgress({ stderr: mockErrTty, env: { ...CLEAN_ENV, FORCE_COLOR: '0' }, configNoColor: true }),
      false
    );

    // clearOscProgress writes OSC_PROGRESS_CLEAR on TTY and skips non-TTY unless forced
    const written = [];
    const mockTtyStream = { isTTY: true, write: (s) => written.push(s) };
    const mockPipeStream = { isTTY: false, write: (s) => written.push(s) };
    assert.equal(clearOscProgress(mockPipeStream), '');
    assert.equal(written.length, 0);
    assert.equal(clearOscProgress(mockTtyStream), OSC_PROGRESS_CLEAR);
    assert.deepEqual(written, [OSC_PROGRESS_CLEAR]);
    assert.equal(clearOscProgress(mockPipeStream, { force: true }), OSC_PROGRESS_CLEAR);
    assert.deepEqual(written, [OSC_PROGRESS_CLEAR, OSC_PROGRESS_CLEAR]);
  } finally {
    setOscProgressEnabled(prevOscConfig);
  }
});

// ── 4. TUI Preferences: Appearance category items, search, toggle, and reset ─

test('#303 Preferences modal: Appearance category includes all 7 items, fuzzy search, toggle, and single-item reset', () => {
  const appearanceCat = SETTINGS_CATEGORIES.find((cat) => cat.id === 'appearance');
  assert.ok(appearanceCat, 'Appearance category must exist');
  assert.match(appearanceCat.hint, /No-Color Mode/i);
  assert.match(appearanceCat.hint, /taskbar progress/i);

  const sm = createSettingsModalState(DEFAULT_CONFIG, []);
  const allRows = getSettingsRows(sm, 'Copper Slate');
  const appearanceRows = allRows.filter((r) => r.categoryId === 'appearance');
  assert.deepEqual(
    appearanceRows.map((r) => r.key),
    ['theme', 'noColor', 'icons', 'reducedMotion', 'mouse', 'oscProgress', 'hover'],
    'Appearance category must contain all 7 appearance settings in order'
  );

  const noColorRow = appearanceRows.find((r) => r.key === 'noColor');
  assert.equal(noColorRow.label, 'No-Color Mode');
  assert.equal(noColorRow.kind, 'boolean');
  assert.equal(noColorRow.defaultValue, false);
  assert.equal(noColorRow.displayValue, 'OFF');
  assert.equal(noColorRow.modified, false);
  assert.match(noColorRow.hint, /--color/);
  assert.match(noColorRow.hint, /NO_COLOR/);

  const oscRow = appearanceRows.find((r) => r.key === 'oscProgress');
  assert.equal(oscRow.label, 'Taskbar Progress (OSC 9;4)');
  assert.equal(oscRow.kind, 'boolean');
  assert.equal(oscRow.defaultValue, true);
  assert.equal(oscRow.displayValue, 'ON');
  assert.equal(oscRow.modified, false);
  assert.match(oscRow.hint, /HM_OSC_PROGRESS/);

  // Navigate to Appearance category and toggle both settings
  sm.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'appearance');
  const patches = [];
  const notices = [];
  const callbacks = {
    onSavePatch: (p) => patches.push(p),
    onNotice: (level, text) => notices.push({ level, text }),
    onResetAll: () => {},
    onClose: () => {},
  };

  // Toggle No-Color Mode -> ON
  sm.selected = 1;
  handleSettingsModalKey(sm, '\r', { name: 'return' }, callbacks);
  assert.deepEqual(patches[0], { noColor: true });
  assert.equal(sm.configSnapshot.noColor, true);
  let visible = getVisibleSettingsRows(sm, 'Copper Slate');
  assert.equal(visible[1].displayValue, 'ON');
  assert.equal(visible[1].modified, true);

  // Backspace resets No-Color Mode back to OFF
  handleSettingsModalKey(sm, '', { name: 'backspace' }, callbacks);
  assert.deepEqual(patches[1], { noColor: false });
  assert.equal(sm.configSnapshot.noColor, false);

  // Toggle Taskbar Progress (OSC 9;4) -> OFF
  sm.selected = 5;
  handleSettingsModalKey(sm, ' ', { name: 'space' }, callbacks);
  assert.deepEqual(patches[2], { oscProgress: false });
  assert.equal(sm.configSnapshot.oscProgress, false);
  visible = getVisibleSettingsRows(sm, 'Copper Slate');
  assert.equal(visible[5].displayValue, 'OFF');
  assert.equal(visible[5].modified, true);

  // Fuzzy search matches monochrome -> noColor and taskbar -> oscProgress
  sm.searchQuery = 'monochrome';
  assert.ok(getVisibleSettingsRows(sm, 'Copper Slate').some((r) => r.key === 'noColor'));
  sm.searchQuery = 'taskbar';
  assert.ok(getVisibleSettingsRows(sm, 'Copper Slate').some((r) => r.key === 'oscProgress'));
  sm.searchQuery = '';

  // Rendering modal stays bounded across wide and narrow terminals
  for (const [w, h] of [[100, 30], [72, 22]]) {
    const rendered = buildSettingsModal(sm, w, h, 'Copper Slate');
    assert.ok(rendered.lines.length <= h, `Modal height overflow at ${w}x${h}`);
  }
});

// ── 5. Live TUI wiring: No-Color Mode, OSC 9;4 clear, session lock notice, Reset All ─

test('#303 live TUI: toggling No-Color Mode and Taskbar Progress updates state live, clears OSC 9;4, and Reset All restores defaults', async () => {
  const prevStdoutColor = isColorEnabled();
  const prevStderrColor = isStderrColorEnabled();
  const prevOscConfig = isOscProgressConfigEnabled();

  const tty = createMockTty({ cols: 110, rows: 30 });
  const mock = createTuiTestServices({ noColor: false, oscProgress: true });
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', WT_SESSION: 'wt-live-303', TERM: 'xterm-256color' },
      escapeCodeTimeout: 10,
      services: mock.services,
    });

    assert.equal(isColorEnabled(), true, 'Color should start enabled when noColor is false on TTY');
    assert.equal(isOscProgressConfigEnabled(), true);

    // Open Preferences (,) and switch to Appearance category (])
    await sendKey(tty.stdin, ',');
    assert.ok(ctl.state.settingsModal);
    const appearanceIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'appearance');
    ctl.state.settingsModal.categoryIdx = appearanceIdx;
    ctl.state.settingsModal.selected = 1; // No-Color Mode

    // Toggle No-Color Mode ON live
    await sendKey(tty.stdin, '\r');
    assert.equal(mock.getConfig().noColor, true);
    assert.equal(isColorEnabled(), false, 'Toggling No-Color Mode ON must disable ANSI colors live');

    // Toggle Taskbar Progress (OSC 9;4) OFF live -> must emit OSC_PROGRESS_CLEAR
    tty.clearOutput();
    ctl.state.settingsModal.selected = 5; // Taskbar Progress (OSC 9;4)
    await sendKey(tty.stdin, '\r');
    assert.equal(mock.getConfig().oscProgress, false);
    assert.equal(isOscProgressConfigEnabled(), false);
    assert.ok(
      tty.getOutput().includes(OSC_PROGRESS_CLEAR),
      'Turning Taskbar Progress OFF live must emit OSC 9;4 clear sequence'
    );

    // Trigger Reset All Settings (R -> y) -> must restore noColor: false and oscProgress: true live
    await sendKey(tty.stdin, 'R');
    assert.equal(ctl.state.settingsModal.mode, 'confirm-reset');
    await sendKey(tty.stdin, 'y');
    assert.equal(mock.getResetCalls(), 1);
    assert.equal(mock.getConfig().noColor, false);
    assert.equal(mock.getConfig().oscProgress, true);
    assert.equal(isColorEnabled(), true, 'Reset All Settings must restore color live');
    assert.equal(isOscProgressConfigEnabled(), true, 'Reset All Settings must restore oscProgress live');
  } finally {
    ctl?.exitAltScreen?.();
    setColorPolicy({ stdout: prevStdoutColor, stderr: prevStderrColor });
    setOscProgressEnabled(prevOscConfig);
  }
});

test('#303 live TUI: CLI/env color override keeps session lock and shows informative notice when toggling No-Color Mode', async () => {
  const prevStdoutColor = isColorEnabled();
  const prevStderrColor = isStderrColorEnabled();
  const prevOscConfig = isOscProgressConfigEnabled();

  const tty = createMockTty({ cols: 110, rows: 30 });
  const mock = createTuiTestServices({ noColor: false, oscProgress: true });
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color' },
      colorFlag: true,
      escapeCodeTimeout: 10,
      services: mock.services,
    });

    assert.equal(isColorEnabled(), true);
    await sendKey(tty.stdin, ',');
    ctl.state.settingsModal.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'appearance');
    ctl.state.settingsModal.selected = 1; // No-Color Mode

    await sendKey(tty.stdin, '\r');
    assert.equal(mock.getConfig().noColor, true, 'Config patch must still persist noColor: true');
    assert.equal(isColorEnabled(), true, 'CLI --color override must keep color enabled for this session');
    assert.match(ctl.state.toast?.text || '', /--color/, 'Toast notice must inform user that --color overrides session color');
  } finally {
    ctl?.exitAltScreen?.();
    setColorPolicy({ stdout: prevStdoutColor, stderr: prevStderrColor });
    setOscProgressEnabled(prevOscConfig);
  }
});

test('#303 live TUI: NO_COLOR and HM_OSC_PROGRESS env overrides keep session locks and notify user on toggle', async () => {
  const prevStdoutColor = isColorEnabled();
  const prevStderrColor = isStderrColorEnabled();
  const prevOscConfig = isOscProgressConfigEnabled();

  const tty = createMockTty({ cols: 110, rows: 30 });
  const mock = createTuiTestServices({ noColor: true, oscProgress: true });
  let ctl;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      stderr: tty.stderr,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color', NO_COLOR: '1', HM_OSC_PROGRESS: '1' },
      escapeCodeTimeout: 10,
      services: mock.services,
    });

    assert.equal(isColorEnabled(), false, 'NO_COLOR=1 must disable color at startup');
    await sendKey(tty.stdin, ',');
    ctl.state.settingsModal.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'appearance');

    // Toggle No-Color Mode OFF -> saved, but NO_COLOR=1 still keeps color disabled
    ctl.state.settingsModal.selected = 1;
    await sendKey(tty.stdin, '\r');
    assert.equal(mock.getConfig().noColor, false);
    assert.equal(isColorEnabled(), false, 'NO_COLOR=1 must keep color disabled');
    assert.match(ctl.state.toast?.text || '', /NO_COLOR/);

    // Toggle Taskbar Progress OFF -> saved, but HM_OSC_PROGRESS=1 notifies user of env override
    ctl.state.settingsModal.selected = 5;
    await sendKey(tty.stdin, '\r');
    assert.equal(mock.getConfig().oscProgress, false);
    assert.match(ctl.state.toast?.text || '', /HM_OSC_PROGRESS=1/);
  } finally {
    ctl?.exitAltScreen?.();
    setColorPolicy({ stdout: prevStdoutColor, stderr: prevStderrColor });
    setOscProgressEnabled(prevOscConfig);
  }
});

// ── 6. Subprocess CLI tests: hm config + precedence + completions ────────────

test('#303 CLI subprocess: hm config no-color / color / osc-progress / show / --json / reset and error handling', () => {
  const sb = createCliSandbox('hm-303-cli-');
  try {
    // Default hm config --json exposes noColor: false, oscProgress: true with zero ANSI
    const initialJson = runHm(['config', '--json'], sb);
    assert.equal(initialJson.status, 0, initialJson.stderr);
    assert.equal(ANSI_ESCAPE_RE.test(initialJson.stdout), false);
    const initialData = JSON.parse(initialJson.stdout);
    assert.equal(initialData.config.noColor, false);
    assert.equal(initialData.config.oscProgress, true);

    // hm config table shows No-Color Mode and Taskbar Progress (OSC 9;4)
    const tableOut = runHm(['config'], sb);
    assert.equal(tableOut.status, 0, tableOut.stderr);
    assert.match(tableOut.stdout, /No-Color Mode/);
    assert.match(tableOut.stdout, /Taskbar Progress \(OSC 9;4\)/);

    // hm config no-color on / off
    const ncOn = runHm(['config', 'no-color', 'on', '--json'], sb);
    assert.equal(ncOn.status, 0, ncOn.stderr);
    assert.equal(ANSI_ESCAPE_RE.test(ncOn.stdout), false);
    assert.deepEqual(JSON.parse(ncOn.stdout).value, true);
    assert.equal(JSON.parse(ncOn.stdout).key, 'noColor');

    const ncOff = runHm(['config', 'no-color', 'off'], sb);
    assert.equal(ncOff.status, 0, ncOff.stderr);
    assert.match(ncOff.stdout, /No-Color Mode is now OFF/);

    // hm config color off / auto
    const colOff = runHm(['config', 'color', 'off', '--json'], sb);
    assert.equal(colOff.status, 0, colOff.stderr);
    const colOffJson = JSON.parse(colOff.stdout);
    assert.equal(colOffJson.key, 'noColor');
    assert.equal(colOffJson.value, true);
    assert.equal(colOffJson.color, 'off');

    const colAuto = runHm(['config', 'color', 'auto', '--json'], sb);
    assert.equal(colAuto.status, 0, colAuto.stderr);
    const colAutoJson = JSON.parse(colAuto.stdout);
    assert.equal(colAutoJson.key, 'noColor');
    assert.equal(colAutoJson.value, false);
    assert.equal(colAutoJson.color, 'auto');

    // hm config osc-progress off / on
    const oscOff = runHm(['config', 'osc-progress', 'off', '--json'], sb);
    assert.equal(oscOff.status, 0, oscOff.stderr);
    assert.equal(JSON.parse(oscOff.stdout).key, 'oscProgress');
    assert.equal(JSON.parse(oscOff.stdout).value, false);

    const oscOn = runHm(['config', 'osc-progress', 'on'], sb);
    assert.equal(oscOn.status, 0, oscOn.stderr);
    assert.match(oscOn.stdout, /Taskbar Progress \(OSC 9;4\) is now ON/);

    // Invalid / missing args exit 2
    for (const badArgs of [
      ['config', 'no-color'],
      ['config', 'no-color', 'maybe'],
      ['config', 'color'],
      ['config', 'color', 'on'],
      ['config', 'osc-progress'],
      ['config', 'osc-progress', 'bogus'],
    ]) {
      const bad = runHm(badArgs, sb);
      assert.equal(bad.status, 2, `Expected exit 2 for hm ${badArgs.join(' ')}`);
    }

    // hm config reset --yes restores noColor: false and oscProgress: true
    assert.equal(runHm(['config', 'no-color', 'on'], sb).status, 0);
    assert.equal(runHm(['config', 'osc-progress', 'off'], sb).status, 0);
    const resetRes = runHm(['config', 'reset', '--yes', '--json'], sb);
    assert.equal(resetRes.status, 0, resetRes.stderr);
    const resetJson = JSON.parse(resetRes.stdout);
    assert.equal(resetJson.config.noColor, false);
    assert.equal(resetJson.config.oscProgress, true);

    // Completions include no-color, color, osc-progress
    for (const shell of ['pwsh', 'bash', 'zsh']) {
      const comp = runHm(['completion', shell], sb);
      assert.equal(comp.status, 0, comp.stderr);
      assert.match(comp.stdout, /no-color/, `${shell} completion must include no-color`);
      assert.match(comp.stdout, /\bcolor\b/, `${shell} completion must include color`);
      assert.match(comp.stdout, /osc-progress/, `${shell} completion must include osc-progress`);
    }
  } finally {
    sb.cleanup();
  }
});

test('#303 CLI subprocess: saved noColor: true suppresses ANSI on TTY while --color and FORCE_COLOR override it, and --json stays plain', () => {
  const sb = createCliSandbox('hm-303-tty-');
  try {
    // Control: with default noColor: false on simulated TTY, hm status emits ANSI
    const colorStatus = runHm(['status', '--no-desktop'], sb, {}, { simulateTty: true });
    assert.equal(colorStatus.status, 0, colorStatus.stderr);
    assert.ok(ANSI_ESCAPE_RE.test(colorStatus.stdout), 'Control TTY hm status with noColor: false should emit ANSI');

    // Enable noColor: true via CLI
    assert.equal(runHm(['config', 'no-color', 'on'], sb).status, 0);

    // Saved noColor: true suppresses ANSI on simulated TTY (both stdout and stderr progress)
    const plainStatus = runHm(['status', '--no-desktop'], sb, {}, { simulateTty: true });
    assert.equal(plainStatus.status, 0, plainStatus.stderr);
    assert.equal(
      ANSI_ESCAPE_RE.test(plainStatus.stdout),
      false,
      'Saved config noColor: true must suppress ANSI on TTY stdout'
    );
    assert.equal(
      ANSI_ESCAPE_RE.test(plainStatus.stderr),
      false,
      'Saved config noColor: true must suppress ANSI/spinner escapes on TTY stderr'
    );

    // Saved noColor: true is also honored read-only on --help and malformed-arg startup errors on TTY
    const ttyHelp = runHm(['--help'], sb, {}, { simulateTty: true });
    assert.equal(ttyHelp.status, 0, ttyHelp.stderr);
    assert.equal(ANSI_ESCAPE_RE.test(ttyHelp.stdout), false, 'Saved noColor: true must suppress ANSI on TTY --help');

    const ttyBadArg = runHm(['--limit', 'bad'], sb, {}, { simulateTty: true });
    assert.equal(ttyBadArg.status, 2);
    assert.equal(ANSI_ESCAPE_RE.test(ttyBadArg.stderr), false, 'Saved noColor: true must suppress ANSI on TTY startup error');

    // CLI --color overrides saved config noColor: true
    const forcedFlagStatus = runHm(['status', '--no-desktop', '--color'], sb, {}, { simulateTty: true });
    assert.equal(forcedFlagStatus.status, 0, forcedFlagStatus.stderr);
    assert.ok(
      ANSI_ESCAPE_RE.test(forcedFlagStatus.stdout),
      'CLI --color must override saved config noColor: true'
    );

    // FORCE_COLOR=1 overrides saved config noColor: true
    const forcedEnvStatus = runHm(['status', '--no-desktop'], sb, { FORCE_COLOR: '1' }, { simulateTty: true });
    assert.equal(forcedEnvStatus.status, 0, forcedEnvStatus.stderr);
    assert.ok(
      ANSI_ESCAPE_RE.test(forcedEnvStatus.stdout),
      'FORCE_COLOR=1 must override saved config noColor: true'
    );

    // --json NEVER emits ANSI even with --color & FORCE_COLOR=1 on simulated TTY
    const jsonOut = runHm(['config', '--json', '--color'], sb, { FORCE_COLOR: '1' }, { simulateTty: true });
    assert.equal(jsonOut.status, 0, jsonOut.stderr);
    assert.equal(ANSI_ESCAPE_RE.test(jsonOut.stdout), false, 'hm config --json must never emit ANSI');
    assert.equal(JSON.parse(jsonOut.stdout).config.noColor, true);

    // Fast paths (--version / --help) stay healthy
    const ver = runHm(['--version'], sb);
    assert.equal(ver.status, 0, ver.stderr);
    assert.match(ver.stdout, /^hm v\d+\.\d+\.\d+/);
    const help = runHm(['--help'], sb);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /no-color/);
    assert.match(help.stdout, /osc-progress/);
  } finally {
    sb.cleanup();
  }
});
