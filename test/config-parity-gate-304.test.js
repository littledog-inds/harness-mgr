import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import moduleApi from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

// Isolate process-level home/config/cache BEFORE importing app modules so live TUI/action tests
// never touch or migrate the developer's real user directories.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-304-env-'));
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
  { DEFAULT_CONFIG, getConfigPath },
  { getTheme, setTheme, listThemes, stripAnsi },
  {
    SETTINGS_CATEGORIES,
    createSettingsModalState,
    getSettingsRows,
    handleSettingsModalKey,
    buildSettingsModal,
  },
  { createTuiActions },
  { runTui },
  {
    checkConfigSurfaceParity,
    INTERNAL_ONLY_CONFIG_KEYS,
    PREFS_OR_FILE_ONLY_CONFIG_KEYS,
  },
] = await Promise.all([
  import('../src/config.js'),
  import('../src/ansi.js'),
  import('../src/tui/settings.js'),
  import('../src/tui/actions.js'),
  import('../src/tui.js'),
  import('../scripts/check-release.mjs'),
]);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');
const HAS_MODULE_REGISTER = typeof moduleApi.register === 'function';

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

function createCliSandbox(prefix = 'hm-304-cli-') {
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
    timeout: 25_000,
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
  stdout.on('data', () => {});
  return {
    stdin,
    stdout,
    stderr,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
  };
}

function waitTick(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendKey(stdin, seq, ms = 25) {
  stdin.write(seq);
  await waitTick(ms);
}

// ── 1. registryUrl redaction across hm config show, --json, and registry ────

test('#304: hm config show, show --json, and registry <url> redact credentials/query/hash in text and OSC-8 links', () => {
  const sb = createCliSandbox('hm-304-redact-');
  const secretUser = 'ci-bot-user';
  const secretPass = 'super-secret-pass-9876';
  const secretToken = 'ghp_SecretTokenValue123456';
  const secretFrag = 'private-anchor-xyz';
  const rawSecretUrl = `https://${secretUser}:${secretPass}@registry.example.com/catalog/registry.json?token=${secretToken}#${secretFrag}`;
  const expectedRedacted = 'https://registry.example.com/catalog/registry.json';

  const assertNoSecrets = (text, context) => {
    for (const secret of [secretUser, secretPass, secretToken, secretFrag]) {
      assert.equal(
        text.includes(secret),
        false,
        `${context}: leaked secret "${secret}" in output: ${JSON.stringify(text)}`
      );
    }
  };

  try {
    // Set secret-bearing URL in human TTY mode (OSC-8 hyperlink enabled!)
    const setHuman = runHm(['config', 'registry', rawSecretUrl, '--color'], sb, {}, { simulateTty: true });
    assert.equal(setHuman.status, 0, setHuman.stderr || setHuman.stdout);
    assertNoSecrets(setHuman.stdout, 'hm config registry (human TTY)');
    assertNoSecrets(setHuman.stderr, 'hm config registry (stderr)');
    assert.ok(setHuman.stdout.includes(expectedRedacted), 'human output must display redacted origin+path');
    assert.ok(
      setHuman.stdout.includes(`\x1b]8;;${expectedRedacted}\x07`),
      'OSC-8 link target must use the redacted URL'
    );

    // Persisted config.json retains the full URL for runtime fetches
    const onDisk = JSON.parse(fs.readFileSync(path.join(sb.configDir, 'config.json'), 'utf8'));
    assert.equal(onDisk.registryUrl, rawSecretUrl);

    // `hm config show` on simulated TTY (with OSC-8 links) redacts both visible text and OSC-8 target
    const showTty = runHm(['config', 'show', '--color'], sb, {}, { simulateTty: true });
    assert.equal(showTty.status, 0, showTty.stderr || showTty.stdout);
    assertNoSecrets(showTty.stdout, 'hm config show (TTY)');
    assert.ok(showTty.stdout.includes(expectedRedacted));
    assert.ok(
      showTty.stdout.includes(`\x1b]8;;${expectedRedacted}\x07`),
      'hm config show OSC-8 link target must use the redacted URL'
    );

    // Bare `hm config` redacts too
    const showBare = runHm(['config'], sb);
    assert.equal(showBare.status, 0, showBare.stderr || showBare.stdout);
    assertNoSecrets(showBare.stdout, 'hm config (bare)');
    assert.ok(showBare.stdout.includes(expectedRedacted));

    // `hm config --json` and `hm config show --json` redact config.registryUrl before JSON.stringify
    for (const args of [['config', '--json'], ['config', 'show', '--json']]) {
      const res = runHm(args, sb);
      assert.equal(res.status, 0, res.stderr || res.stdout);
      assertNoSecrets(res.stdout, `hm ${args.join(' ')}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.config.registryUrl, expectedRedacted);
    }

    // `hm config registry <url> --json` redacts value too
    const setJson = runHm(['config', 'registry', rawSecretUrl, '--json'], sb);
    assert.equal(setJson.status, 0, setJson.stderr || setJson.stdout);
    assertNoSecrets(setJson.stdout, 'hm config registry --json');
    const setJsonParsed = JSON.parse(setJson.stdout);
    assert.equal(setJsonParsed.ok, true);
    assert.equal(setJsonParsed.value, expectedRedacted);

    // Hand-edited non-http(s) blob: URL wrapping nested credentials never leaks userinfo in show or --json
    // (#305 strict normalizeConfig rejects non-https:// registryUrl and falls back safely to null)
    const blobSecretUrl = `blob:https://${secretUser}:${secretPass}@registry.example.com/catalog/registry.json?token=${secretToken}`;
    const cfgFilePath = path.join(sb.configDir, 'config.json');
    fs.writeFileSync(
      cfgFilePath,
      JSON.stringify({ detectDesktopApps: false, registryUrl: blobSecretUrl }, null, 2),
      'utf8'
    );
    const blobHuman = runHm(['config', 'show'], sb);
    assert.equal(blobHuman.status, 0, blobHuman.stderr || blobHuman.stdout);
    assertNoSecrets(blobHuman.stdout, 'hm config show (blob: URL)');
    const blobJson = runHm(['config', 'show', '--json'], sb);
    assert.equal(blobJson.status, 0, blobJson.stderr || blobJson.stdout);
    assertNoSecrets(blobJson.stdout, 'hm config show --json (blob: URL)');
    assert.equal(JSON.parse(blobJson.stdout).config.registryUrl, null);
  } finally {
    sb.cleanup();
  }
});

// ── 2. TUI Reset All creates a pre-mutation backup before replacing config ──

test('#304: TUI Reset All calls createPreMutationBackup("config-reset", ...) before replaceConfigSafe', async () => {
  const cfgPath = getConfigPath();
  fs.mkdirSync(path.dirname(cfgPath), { recursive: true });
  fs.writeFileSync(cfgPath, JSON.stringify({ ...DEFAULT_CONFIG, theme: 'dracula' }, null, 2), 'utf8');

  const callOrder = [];
  const backupCalls = [];
  let storedConfig = { ...DEFAULT_CONFIG, detectDesktopApps: false, theme: 'dracula' };

  const tty = createMockTty({ cols: 110, rows: 30 });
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
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...storedConfig }),
        saveConfigSafe: (patch) => {
          storedConfig = { ...storedConfig, ...patch };
          return { ok: true, config: { ...storedConfig } };
        },
        replaceConfigSafe: (nextCfg) => {
          callOrder.push('replaceConfigSafe');
          storedConfig = { ...DEFAULT_CONFIG, ...nextCfg };
          return { ok: true, config: { ...storedConfig } };
        },
        createPreMutationBackup: (actionName, targetPaths, opts) => {
          callOrder.push('createPreMutationBackup');
          backupCalls.push({ actionName, targetPaths, opts });
          return {
            ok: true,
            snapshot: {
              id: 'snap-reset-304',
              entries: [{ kind: 'file', path: targetPaths[0] }],
            },
          };
        },
        loadWslCache: () => ({}),
        resolveIconMode: () => ({
          mode: 'unicode',
          setting: 'auto',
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
    });

    await sendKey(tty.stdin, ',');
    assert.ok(ctl.state.settingsModal);
    await sendKey(tty.stdin, 'R');
    assert.equal(ctl.state.settingsModal.mode, 'confirm-reset');
    await sendKey(tty.stdin, 'y');

    assert.deepEqual(
      callOrder,
      ['createPreMutationBackup', 'replaceConfigSafe'],
      'createPreMutationBackup must run BEFORE replaceConfigSafe'
    );
    assert.equal(backupCalls.length, 1);
    assert.equal(backupCalls[0].actionName, 'config-reset');
    assert.deepEqual(backupCalls[0].targetPaths, [cfgPath]);
    assert.equal(backupCalls[0].opts?.lockTimeoutMs, 0);
    assert.deepEqual(backupCalls[0].opts?.requiredPaths, [cfgPath]);
    assert.match(ctl.state.toast?.text || '', /snap-reset-304/);
  } finally {
    ctl?.exitAltScreen?.();
    try {
      fs.unlinkSync(cfgPath);
    } catch {}
  }
});

// ── 3. Bare `hm --json` routes to cmdStatus on mocked TTY without loading TUI

test('#304: bare `hm --json` on a mocked TTY routes to cmdStatus without loading src/tui.js', (t) => {
  if (!HAS_MODULE_REGISTER) {
    t.skip('node:module register() requires Node.js >= 20.6');
    return;
  }
  const sb = createCliSandbox('hm-304-bare-json-');
  const hookDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-304-tty-hook-'));
  try {
    const loaderPath = path.join(hookDir, 'loader.mjs');
    const registerPath = path.join(hookDir, 'register.mjs');
    fs.writeFileSync(
      loaderPath,
      `
      export async function load(url, context, nextLoad) {
        if (url.endsWith('/src/tui.js')) {
          return {
            format: 'module',
            shortCircuit: true,
            source: 'throw new Error("src/tui.js must NOT be loaded for bare hm --json");',
          };
        }
        return nextLoad(url, context);
      }
      `,
      'utf8'
    );
    fs.writeFileSync(
      registerPath,
      [
        `import { register } from 'node:module';`,
        `register(${JSON.stringify(pathToFileURL(loaderPath).href)});`,
        `Object.defineProperty(process.stdin, 'isTTY', { value: true, configurable: true });`,
        `Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });`,
        `Object.defineProperty(process.stderr, 'isTTY', { value: true, configurable: true });`,
        `globalThis.fetch = async (input) => { const u = typeof input === 'string' ? input : input?.url || String(input); throw new Error('offline stub: ' + u); };`,
      ].join('\n') + '\n',
      'utf8'
    );

    const res = spawnSync(
      process.execPath,
      ['--import', pathToFileURL(registerPath).href, BIN_PATH, '--json'],
      {
        cwd: sb.work,
        env: sb.env(),
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
        timeout: 25_000,
        windowsHide: true,
      }
    );

    assert.equal(res.status, 0, `expected exit 0, got ${res.status}; stderr=${res.stderr}`);
    const parsed = JSON.parse(res.stdout);
    assert.ok(parsed && typeof parsed === 'object', 'bare hm --json must emit valid JSON object');
    assert.ok(Array.isArray(parsed.harnesses), 'status JSON must include harnesses array');
  } finally {
    sb.cleanup();
    rmTemp(hookDir);
  }
});

// ── 4. CLI/Prefs config parity: bug-report, camelCase aliases, updateOverrides count

test('#304: hm config bug-report, canonical camelCase aliases, updateOverrides count-only display, and help/completions', () => {
  const sb = createCliSandbox('hm-304-parity-cli-');
  try {
    // bug-report on/off plain + --json + validation
    const brOff = runHm(['config', 'bug-report', 'off', '--json'], sb);
    assert.equal(brOff.status, 0, brOff.stderr || brOff.stdout);
    const brOffJson = JSON.parse(brOff.stdout);
    assert.equal(brOffJson.ok, true);
    assert.equal(brOffJson.key, 'bugReportEnabled');
    assert.equal(brOffJson.value, false);

    const brOn = runHm(['config', 'bugReportEnabled', 'on'], sb);
    assert.equal(brOn.status, 0, brOn.stderr || brOn.stdout);
    assert.match(brOn.stdout, /bug reporting.*ON/i);

    const brBad = runHm(['config', 'bug-report', 'maybe'], sb);
    assert.equal(brBad.status, 2);

    const brMissing = runHm(['config', 'bug-report'], sb);
    assert.equal(brMissing.status, 2);

    // Canonical camelCase aliases
    const aliasChecks = [
      { args: ['config', 'reducedMotion', 'on', '--json'], key: 'reducedMotion', value: true },
      { args: ['config', 'showWhatsNew', 'off', '--json'], key: 'showWhatsNew', value: false },
      { args: ['config', 'discoverLimitPerCategory', '25', '--json'], key: 'discoverLimitPerCategory', value: 25 },
      { args: ['config', 'bugReportEnabled', 'off', '--json'], key: 'bugReportEnabled', value: false },
      { args: ['config', 'noColor', 'on', '--json'], key: 'noColor', value: true },
      { args: ['config', 'oscProgress', 'off', '--json'], key: 'oscProgress', value: false },
      { args: ['config', 'keepLatestOld', 'off', '--json'], key: 'keepLatestOldBackup', value: false },
      { args: ['config', 'keepLatestOldBackup', 'on', '--json'], key: 'keepLatestOldBackup', value: true },
    ];
    for (const chk of aliasChecks) {
      const res = runHm(chk.args, sb);
      assert.equal(res.status, 0, `hm ${chk.args.join(' ')} failed: ${res.stderr || res.stdout}`);
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.key, chk.key);
      assert.equal(parsed.value, chk.value);
    }

    // updateOverrides: show prints count only and NEVER leaks raw override command strings
    const secretOverrideCmd = 'TOKEN=secret_override_xyz_999 npm install -g @internal/tool@latest';
    const cfgPath = path.join(sb.configDir, 'config.json');
    const cfgOnDisk = JSON.parse(fs.readFileSync(cfgPath, 'utf8'));
    cfgOnDisk.updateOverrides = {
      claude: secretOverrideCmd,
      codex: 'echo another_secret_override_cmd',
    };
    fs.writeFileSync(cfgPath, JSON.stringify(cfgOnDisk, null, 2), 'utf8');

    const showRes = runHm(['config', 'show'], sb);
    assert.equal(showRes.status, 0, showRes.stderr || showRes.stdout);
    assert.match(showRes.stdout, /bugReportEnabled:\s+off/);
    assert.match(showRes.stdout, /updateOverrides:\s+2 configured/);
    assert.equal(showRes.stdout.includes('secret_override_xyz_999'), false, 'raw override command must never be printed');
    assert.equal(showRes.stdout.includes('another_secret_override_cmd'), false, 'raw override command must never be printed');

    // Help & shell completions include bug-report
    const helpRes = runHm(['config', '--help'], sb);
    assert.equal(helpRes.status, 0);
    assert.ok(helpRes.stdout.includes('bug-report'));

    const bashComp = runHm(['completion', 'bash'], sb);
    assert.equal(bashComp.status, 0);
    assert.ok(bashComp.stdout.includes('bug-report'));
  } finally {
    sb.cleanup();
  }
});

// ── 5. Preferences correctness & copy fixes + saveSelectedTheme revert ──────

test('#304: Preferences case-insensitive ignoredHarnesses, accurate copy, and saveSelectedTheme revert on save failure', () => {
  // 5a. Case-insensitive ignoredHarnesses without duplicates + "ignored" / "reveal config.json" copy
  const harnesses = [
    { id: 'copilot', name: 'GitHub Copilot CLI', installed: true, installedVersion: '1.2.0' },
    { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '2.0.0' },
  ];
  const sm = createSettingsModalState(
    { ...DEFAULT_CONFIG, ignoredHarnesses: ['Copilot'] },
    harnesses
  );

  const updatesCat = SETTINGS_CATEGORIES.find((cat) => cat.id === 'updates');
  assert.ok(updatesCat);
  assert.match(updatesCat.hint, /ignored harnesses/i);
  assert.doesNotMatch(updatesCat.hint, /hidden/i);

  const allRows = getSettingsRows(sm, 'Copper Slate');
  const ignoredRow = allRows.find((r) => r.key === 'ignoredHarnesses');
  assert.equal(ignoredRow.displayValue, '1 ignored');
  assert.match(ignoredRow.hint, /ignore or unignore/i);
  assert.doesNotMatch(ignoredRow.hint, /hide|unhide/i);

  const customRow = allRows.find((r) => r.key === 'customHarnesses');
  const overridesRow = allRows.find((r) => r.key === 'updateOverrides');
  assert.match(customRow.hint, /reveal config\.json/i);
  assert.doesNotMatch(customRow.hint, /\bedit\b/i);
  assert.match(overridesRow.hint, /reveal config\.json/i);
  assert.doesNotMatch(overridesRow.hint, /\bedit\b/i);

  // Enter ignore picker: "Copilot" must match `copilot` with NO duplicate row
  sm.mode = 'pick-ignore';
  sm.subSelected = 0;
  const renderedIgnore = buildSettingsModal(sm, 96, 26, 'Copper Slate');
  const plainIgnore = renderedIgnore.lines.map((l) => stripAnsi(l)).join('\n');
  assert.match(plainIgnore, /1 ignored/);
  assert.match(plainIgnore, /ignore \/ unignore/);
  assert.doesNotMatch(plainIgnore, /\bhidden\b/i);
  assert.doesNotMatch(plainIgnore, /hide \/ unhide/i);
  // Count occurrences of copilot (case-insensitive): should appear once (GitHub Copilot CLI), NOT duplicated as standalone "Copilot"
  const copilotMatches = plainIgnore.match(/copilot/gi) || [];
  assert.equal(copilotMatches.length, 1, `Expected 1 Copilot entry in ignore picker, got ${copilotMatches.length}:\n${plainIgnore}`);

  // Toggle Copilot OFF -> removes mixed-case "Copilot" cleanly and emits "Unignored ..."
  const patches = [];
  const notices = [];
  const cb = {
    onSavePatch: (p) => patches.push(p),
    onNotice: (level, text) => notices.push({ level, text }),
  };
  // Items are sorted alphabetically: Claude Code (0), GitHub Copilot CLI (1)
  sm.subSelected = 1;
  handleSettingsModalKey(sm, '\r', { name: 'return' }, cb);
  assert.deepEqual(sm.configSnapshot.ignoredHarnesses, []);
  assert.deepEqual(patches[0], { ignoredHarnesses: [] });
  assert.equal(notices[0].text, 'Unignored GitHub Copilot CLI');

  // Toggle Copilot ON -> writes canonical lowercase "copilot" and emits "Ignored ..."
  handleSettingsModalKey(sm, ' ', { name: 'space' }, cb);
  assert.deepEqual(sm.configSnapshot.ignoredHarnesses, ['copilot']);
  assert.deepEqual(patches[1], { ignoredHarnesses: ['copilot'] });
  assert.equal(notices[1].text, 'Ignored GitHub Copilot CLI');

  // Malformed non-string entries in ignoredHarnesses (e.g. null-prototype or { toString: null }) must not throw
  const malformedSm = createSettingsModalState(
    { ...DEFAULT_CONFIG, ignoredHarnesses: [{ toString: null }, null, 42, ' Copilot '] },
    harnesses
  );
  const malformedRows = getSettingsRows(malformedSm, 'Copper Slate');
  assert.equal(malformedRows.find((r) => r.key === 'ignoredHarnesses').displayValue, '1 ignored');

  // 5b. saveSelectedTheme reverts live preview theme when persistConfig fails
  const prevThemeId = getTheme().id;
  try {
    const allThemes = listThemes();
    assert.ok(allThemes.length >= 2);
    const origTheme = allThemes[0];
    const previewTheme = allThemes[1];
    setTheme(origTheme.id);

    const state = {
      config: { ...DEFAULT_CONFIG, theme: origTheme.id },
      harnesses: [{ id: 'copilot', name: 'GitHub Copilot CLI', ignored: false }],
      themeModal: null,
      settingsModal: null,
      sessionUiOverrides: {},
      appVersion: '2.7.0',
    };
    const actionNotices = [];
    let renderCount = 0;
    let resetFrames = 0;
    const actions = createTuiActions({
      state,
      runtime: { exited: false, tuiSuspended: false },
      services: {
        loadConfig: () => ({ ...state.config }),
        saveConfigSafe: () => ({ ok: false, error: 'EACCES' }),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'auto', detection: {} }),
        openExternalTarget: () => true,
      },
      core: {
        persistConfig: () => ({ ok: false, error: 'EACCES' }),
        replacePersistedConfig: () => ({ ok: true, config: { ...DEFAULT_CONFIG } }),
        setNotice: (level, text) => actionNotices.push({ level, text }),
        applyConfigState: () => {},
        resetFrameBuffer: () => {
          resetFrames++;
        },
        render: () => {
          renderCount++;
        },
        refreshAll: async () => {},
      },
    });

    const tm = {
      themes: allThemes,
      selected: 1,
      originalThemeId: origTheme.id,
    };
    state.themeModal = tm;
    // Simulate live preview active before user presses Enter to save
    setTheme(previewTheme.id);
    assert.equal(getTheme().id, previewTheme.id);

    actions.saveSelectedTheme(tm);
    assert.equal(getTheme().id, origTheme.id, 'Failed theme save must revert active theme to originalThemeId');
    assert.equal(state.themeModal, null);
    assert.ok(renderCount > 0);
    assert.ok(resetFrames > 0);
  } finally {
    setTheme(prevThemeId);
  }
});

// ── 6. Pre-build Config / Preferences / CLI / Docs Parity Gate ──────────────

test('#304: checkConfigSurfaceParity passes on live repo and fails on missing Preferences, CLI setter, CLI show, or Docs entries', () => {
  const liveRes = checkConfigSurfaceParity(REPO_ROOT);
  assert.equal(liveRes.ok, true, liveRes.errors.join('\n'));
  assert.equal(liveRes.count, Object.keys(DEFAULT_CONFIG).length);
  assert.deepEqual(INTERNAL_ONLY_CONFIG_KEYS, [
    'lastSeenVersion',
    'advisorDecisions',
    'advisorLastReviewedVersion',
    'advisorNoticeDismissedVersion',
    'advisorNoticeDismissedHarnesses',
    'advisorSeenHarnesses',
  ]);
  assert.deepEqual(PREFS_OR_FILE_ONLY_CONFIG_KEYS, [
    'ui',
    'customHarnesses',
    'updateOverrides',
    'lastSeenVersion',
    'advisorDecisions',
    'advisorLastReviewedVersion',
    'advisorNoticeDismissedVersion',
    'advisorNoticeDismissedHarnesses',
    'advisorSeenHarnesses',
  ]);

  // Build an isolated copy of the 4 parity-checked files to simulate adding a new DEFAULT_CONFIG key
  const tmpRepo = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-304-parity-gate-'));
  try {
    const relFiles = [
      'src/config.js',
      'src/tui/settings.js',
      'src/cli/config.js',
      'docs/configuration.md',
    ];
    for (const rel of relFiles) {
      const dst = path.join(tmpRepo, rel);
      fs.mkdirSync(path.dirname(dst), { recursive: true });
      fs.copyFileSync(path.join(REPO_ROOT, rel), dst);
    }
    const settingsSubDir = path.join(REPO_ROOT, 'src', 'tui', 'settings');
    if (fs.existsSync(settingsSubDir)) {
      const dstSubDir = path.join(tmpRepo, 'src', 'tui', 'settings');
      fs.mkdirSync(dstSubDir, { recursive: true });
      for (const entry of fs.readdirSync(settingsSubDir, { withFileTypes: true })) {
        if (entry.isFile() && entry.name.endsWith('.js')) {
          fs.copyFileSync(path.join(settingsSubDir, entry.name), path.join(dstSubDir, entry.name));
        }
      }
    }

    // Baseline temp copy passes
    const baseRes = checkConfigSurfaceParity(tmpRepo);
    assert.equal(baseRes.ok, true, baseRes.errors.join('\n'));

    // Add a brand-new key `experimentalSync: false` ONLY to src/config.js -> must fail all 4 checks!
    const cfgPath = path.join(tmpRepo, 'src', 'config.js');
    const cfgSrc = fs.readFileSync(cfgPath, 'utf8');
    fs.writeFileSync(
      cfgPath,
      cfgSrc.replace('  bugReportEnabled: true,', '  bugReportEnabled: true,\n  experimentalSync: false,'),
      'utf8'
    );

    const missingAll = checkConfigSurfaceParity(tmpRepo);
    assert.equal(missingAll.ok, false);
    assert.ok(
      missingAll.errors.some((e) => e.includes('experimentalSync') && e.includes('src/tui/settings.js')),
      `Expected missing TUI Preferences error, got: ${missingAll.errors.join('\n')}`
    );
    assert.ok(
      missingAll.errors.some((e) => e.includes('experimentalSync') && e.includes('hm config show')),
      `Expected missing hm config show error, got: ${missingAll.errors.join('\n')}`
    );
    assert.ok(
      missingAll.errors.some((e) => e.includes('experimentalSync') && e.includes('CLI setter')),
      `Expected missing CLI setter error, got: ${missingAll.errors.join('\n')}`
    );
    assert.ok(
      missingAll.errors.some((e) => e.includes('experimentalSync') && e.includes('docs/configuration.md')),
      `Expected missing docs/configuration.md error, got: ${missingAll.errors.join('\n')}`
    );

    // Write ESM package.json so `node --check` works across all supported Node 20.x versions
    fs.writeFileSync(path.join(tmpRepo, 'package.json'), JSON.stringify({ type: 'module' }) + '\n', 'utf8');

    // Wire it into Preferences (as a complete row), a dedicated human show line, a dedicated CLI setter branch, and docs/configuration.md -> must PASS!
    const settingsPath = path.join(tmpRepo, 'src', 'tui', 'settings', 'rows-advanced.js');
    fs.writeFileSync(
      settingsPath,
      fs.readFileSync(settingsPath, 'utf8').replace(
        "      key: 'openWelcome',",
        "      key: 'experimentalSync',\n      categoryId: 'advanced',\n      section: 'Catalog & Advanced',\n      kind: 'boolean',\n      label: 'Experimental Sync',\n      value: Boolean(cfg.experimentalSync),\n      displayValue: cfg.experimentalSync ? 'ON' : 'OFF',\n      defaultValue: false,\n      resetPatch: { experimentalSync: false },\n      modified: Boolean(cfg.experimentalSync),\n      keywords: ['sync'],\n      hint: 'Test setting.',\n    },\n    {\n      key: 'openWelcome',"
      ),
      'utf8'
    );
    const cliCfgPath = path.join(tmpRepo, 'src', 'cli', 'config.js');
    fs.writeFileSync(
      cliCfgPath,
      fs
        .readFileSync(cliCfgPath, 'utf8')
        .replace(
          'console.log(`  bugReportEnabled:  ${(cfg.bugReportEnabled ?? true) ? c.green(\'on\') : c.yellow(\'off\')}`);',
          'console.log(`  bugReportEnabled:  ${(cfg.bugReportEnabled ?? true) ? c.green(\'on\') : c.yellow(\'off\')}`);\n    console.log(`  experimentalSync:  ${cfg.experimentalSync ? c.green(\'on\') : c.yellow(\'off\')}`);'
        )
        .replace(
          "  if (key === 'mouse') {",
          "  if (key === 'experimental-sync' || key === 'experimentalsync') {\n    const enabled = val === 'on' || val === 'true';\n    persistConfigOrFail(ctx, { experimentalSync: enabled }, 'save experimentalSync');\n    return;\n  }\n\n  if (key === 'mouse') {"
        ),
      'utf8'
    );
    const syntaxCheck = spawnSync(process.execPath, ['--check', cliCfgPath], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(syntaxCheck.status, 0, `Generated CLI fixture must be valid JS: ${syntaxCheck.stderr}`);

    const docsPath = path.join(tmpRepo, 'docs', 'configuration.md');
    const origDocs = fs.readFileSync(docsPath, 'utf8');
    // HTML-commented doc entry must STILL fail
    fs.writeFileSync(
      docsPath,
      `${origDocs}\n<!-- | \`experimentalSync\` | \`false\` | Hidden comment | -->\n`,
      'utf8'
    );
    const commentedDocRes = checkConfigSurfaceParity(tmpRepo);
    assert.equal(commentedDocRes.ok, false, 'HTML-commented docs entry must NOT satisfy docs parity');

    // Uncommented doc entry satisfies all surfaces -> PASS!
    fs.writeFileSync(
      docsPath,
      `${origDocs}\n| \`experimentalSync\` | \`false\` | Test key |\n`,
      'utf8'
    );

    const fixedRes = checkConfigSurfaceParity(tmpRepo);
    assert.equal(fixedRes.ok, true, fixedRes.errors.join('\n'));
    assert.equal(fixedRes.count, Object.keys(DEFAULT_CONFIG).length + 1);
  } finally {
    rmTemp(tmpRepo);
  }
});
