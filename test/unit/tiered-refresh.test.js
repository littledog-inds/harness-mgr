import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate process-level home/config/cache BEFORE importing app modules so live TUI tests
// never touch or migrate the developer's real user directories.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-266-env-'));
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

const [{ normalizeConfig }, { runTui }, { resolveRefreshScope, buildCachedHarnessRows }, stateMod, { buildCommandPaletteItems }] =
  await Promise.all([
    import('../../src/config.js'),
    import('../../src/tui.js'),
    import('../../src/cli/refresh.js'),
    import('../../src/tui/state.js'),
    import('../../src/tui/palette.js'),
  ]);
const { resolveRefreshTarget, formatFreshnessLine, oldestLatestCheckedAt } = stateMod;

const BIN_PATH = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'bin', 'hm.js');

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

function createCliSandbox(prefix = 'hm-266-cli-') {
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

const scopeOf = (flags, positional) => resolveRefreshScope(new Set(flags), positional).scope;

test('#266 resolveRefreshScope maps flags and <id> to one scope', () => {
  assert.equal(scopeOf([], []), 'smart');
  assert.equal(scopeOf([], ['Claude']), 'item');
  assert.equal(scopeOf(['--local'], []), 'local');
  assert.equal(scopeOf(['--versions'], []), 'versions');
  assert.equal(scopeOf(['--all'], []), 'all');
  assert.equal(scopeOf(['--fresh'], []), 'all');
  assert.equal(resolveRefreshScope(new Set(['--all', '--wsl'])).wsl, true);
});

test('#266 resolveRefreshScope rejects contradictory scopes with exit 2', () => {
  for (const [flags, ids] of [
    [['--local', '--versions'], []],
    [['--all', '--local'], []],
    [['--all'], ['claude']],
    [['--wsl'], []],
    [[], ['claude', 'codex']],
  ]) {
    assert.throws(() => resolveRefreshScope(new Set(flags), ids), (err) => err.exitCode === 2, `${flags} ${ids}`);
  }
});

test('#266 buildCachedHarnessRows reads install state from the version cache only', () => {
  const rows = buildCachedHarnessRows(
    [{ id: 'a', name: 'A' }, { id: 'b', name: 'B' }],
    { installedById: { a: { installedVersion: '1.0.0' } } }
  );
  assert.deepEqual(rows.map((r) => [r.id, r.installed, r.installedVersion]), [['a', true, '1.0.0'], ['b', false, null]]);
});

test('#266 CLI: --local and <id> --local work offline with --json; --versions reports no host scan', () => {
  const sandbox = createCliSandbox();
  try {
    const local = runHm(['refresh', '--local', '--json'], sandbox);
    assert.equal(local.status, 0, local.stderr);
    const localJson = JSON.parse(local.stdout);
    assert.equal(localJson.scope, 'local');
    assert.equal(localJson.network, false);

    const item = runHm(['refresh', 'claude', '--local', '--json'], sandbox);
    assert.equal(item.status, 0, item.stderr);
    const itemJson = JSON.parse(item.stdout);
    assert.equal(itemJson.scope, 'item');
    assert.equal(itemJson.item.id, 'claude');
    assert.equal(itemJson.network, false);

    const versions = JSON.parse(runHm(['refresh', '--versions', '--json'], sandbox).stdout);
    assert.equal(versions.scope, 'versions');
    assert.equal(versions.hostScan, false);

    const unknown = runHm(['refresh', 'no-such-tool-xyz', '--json'], sandbox);
    assert.equal(unknown.status, 2);
    const conflict = runHm(['refresh', '--local', '--versions'], sandbox);
    assert.equal(conflict.status, 2);
  } finally {
    sandbox.cleanup();
  }
});

test('#266 resolveRefreshTarget picks the narrowest scope for the selected row', () => {
  assert.equal(resolveRefreshTarget(null).kind, 'local');
  assert.deepEqual(resolveRefreshTarget({ id: 'claude', name: 'Claude' }, 'installed'), { kind: 'harness', id: 'claude', name: 'Claude' });
  assert.equal(resolveRefreshTarget({ id: 'rg', itemKind: 'utility' }, 'installed').kind, 'utility');
  assert.equal(resolveRefreshTarget({ id: 'x', itemKind: 'app' }, 'installed').bucket, 'desktopApps');
  assert.equal(resolveRefreshTarget({ id: 'x' }, 'ecosystem').bucket, 'ecosystem');
  const wsl = resolveRefreshTarget({ kind: 'distro', distro: { name: 'Ubuntu', state: 'Stopped' } }, 'installed');
  assert.deepEqual([wsl.kind, wsl.running], ['wsl', false]);
});

test('#266 freshness helpers format per-bucket ages and skip never-refreshed buckets', () => {
  const now = 1_000_000_000;
  const line = formatFreshnessLine({ local: now - 12_000, versions: now - 360_000, wsl: 0 }, { now });
  assert.equal(line, 'Local: 12s ago · Versions: 6m ago');
  assert.equal(formatFreshnessLine({ local: 0, versions: 0, wsl: 0 }, { now }), '');
  assert.equal(oldestLatestCheckedAt([{ installed: true, latestCheckedAt: 5 }, { installed: true, latestCheckedAt: 9 }], 100), 5);
});

test('#266 command palette exposes all four refresh scopes and runs the matching action', () => {
  const calls = [];
  const items = buildCommandPaletteItems({}, {
    refreshSelected: () => calls.push('selected'),
    refreshLocal: () => calls.push('local'),
    refreshVersions: () => calls.push('versions'),
    refreshEverything: () => calls.push('everything'),
  });
  for (const label of [
    'Refresh: Selected Item',
    'Refresh: Local Host Only',
    'Refresh: Upstream Versions Only',
    'Refresh: Everything (Bypass Caches)',
  ]) {
    const item = items.find((i) => i.label === label);
    assert.ok(item, label);
    item.run();
  }
  assert.deepEqual(calls, ['selected', 'local', 'versions', 'everything']);
});

test('#266 TUI r re-probes only the selected harness; R runs a full cache-bypassing refresh', async () => {
  const scans = [];
  const versionChecks = [];
  const rows = () => ['claude', 'codex'].map((id) => ({ id, name: id, installed: true, installedVersion: '1.0.0' }));
  const mock = createMockTuiServices({}, {
    scanHostHarnesses: async (opts = {}) => {
      scans.push(opts);
      const all = rows();
      return { harnesses: opts.onlyIds ? all.filter((h) => opts.onlyIds.includes(h.id)) : all, artifacts: [] };
    },
    checkLatestVersions: async (list, opts = {}) => {
      versionChecks.push({ ids: list.map((h) => h.id), force: Boolean(opts.force) });
    },
  });
  const tty = createMockTty();
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    stderr: tty.stderr,
    signalTarget: tty.signalTarget,
    exitFn: tty.exitFn,
    env: { HM_NO_WELCOME: '1', TERM: 'xterm-256color' },
    escapeCodeTimeout: 10,
    services: mock.services,
  });
  try {
    await waitTick(80);
    scans.length = 0;
    versionChecks.length = 0;
    await sendKey(tty.stdin, 'r', 150);
    assert.equal(scans.length, 1);
    assert.equal(scans[0].onlyIds.length, 1);
    assert.equal(scans[0].bypassVersionCache, true);
    assert.deepEqual(versionChecks, [{ ids: scans[0].onlyIds, force: true }]);
    assert.equal(ctl.state.harnesses.length, 2, 'unrelated rows stay');
    assert.ok(ctl.state.freshness.local > 0);

    scans.length = 0;
    versionChecks.length = 0;
    await sendKey(tty.stdin, 'R', 200);
    assert.equal(scans.length, 1);
    assert.equal(scans[0].onlyIds, undefined);
    assert.equal(scans[0].bypassVersionCache, true);
    assert.equal(versionChecks[0].force, true);
  } finally {
    ctl.exitAltScreen?.();
  }
});
