import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Module from 'node:module';
import { PassThrough } from 'node:stream';
import { spawnSync } from 'node:child_process';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { resolveIconMode } from '../../src/fonts.js';
import { scanRecentSessions } from '../../src/sessions.js';
import { getAppVersion, HM_GITHUB_REPO, HM_RELEASES_URL } from '../../src/app-version.js';
import {
  DUMB_TERMINAL_FALLBACK_HINT,
  isDumbTerminal,
  beginProtectedSwap,
  hasActiveProtectedSwap,
  registerForceExitHook,
  runForceExitHooks,
} from '../../src/runtime-lifecycle.js';
import { cmdWsl } from '../../src/cli/status.js';
import { createCliContext, parseCliArgs, isAbortError } from '../../src/cli/shared.js';
import { runTui } from '../../src/tui.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_HM = path.join(REPO_ROOT, 'bin', 'hm.js');
const SRC_DIR = path.join(REPO_ROOT, 'src');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function cleanupDir(dir) {
  try {
    rmTemp(dir);
  } catch {}
}

function writeModuleTraceHooks(tmpDir) {
  const hooksPath = path.join(tmpDir, 'trace-hooks.mjs');
  const loaderPath = path.join(tmpDir, 'trace-loader.mjs');
  const srcPrefix = pathToFileURL(SRC_DIR).href.replace(/\/?$/, '/');

  fs.writeFileSync(
    hooksPath,
    `
import fs from 'node:fs';
const SRC_PREFIX = ${JSON.stringify(srcPrefix)};
const TRACE_FILE = process.env.HM_TRACE_269_FILE;
export async function load(url, context, nextLoad) {
  if (TRACE_FILE && url.startsWith(SRC_PREFIX)) {
    fs.appendFileSync(TRACE_FILE, url.slice(SRC_PREFIX.length) + '\\n', 'utf8');
  }
  return nextLoad(url, context);
}
`,
    'utf8'
  );
  fs.writeFileSync(
    loaderPath,
    `
import { register } from 'node:module';
register(${JSON.stringify(pathToFileURL(hooksPath).href)});
`,
    'utf8'
  );
  return { loaderPath };
}

function readTracedModules(traceFile) {
  if (!fs.existsSync(traceFile)) return new Set();
  return new Set(
    fs
      .readFileSync(traceFile, 'utf8')
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean)
  );
}

function makeFakeTtyStreams(cols = 120, rows = 34) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.on('data', () => {});
  const stderr = new PassThrough();
  stderr.on('data', () => {});
  return { stdin, stdout, stderr };
}

function makeBaseTuiServices(overrides = {}) {
  return {
    configFileExists: () => true,
    loadConfig: () => ({
      detectDesktopApps: false,
      viewMode: 'full',
      theme: 'copper-slate',
      icons: 'unicode',
      mouse: false,
      noColor: true,
      oscProgress: false,
      lastSeenVersion: getAppVersion(),
    }),
    saveConfig: () => ({ ok: true }),
    saveConfigSafe: () => ({ ok: true }),
    replaceConfigSafe: () => ({ ok: true }),
    loadWslCache: () => ({}),
    resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detection: { detected: false, installedFonts: [], reason: 'stub' } }),
    attachDiskFootprints: async () => {},
    scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
    scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
    listWslDistros: async () => ({ available: false, distros: [] }),
    scanWslDistro: async () => ({ scanned: true, harnesses: [], lsps: [] }),
    scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
    scanRunningProcesses: async () => ({ available: true, wslVm: { running: false, ramBytes: 0 }, totalAiRamBytes: 0, activeProcesses: [] }),
    scanInstalledUtilitiesAsync: async () => [],
    scanEcosystem: async () => ({ configs: [], mcpServers: [], mcpGroups: [], skills: [], lsps: [], rules: [], hooks: [] }),
    runDoctorDiagnostics: async () => ({ items: [], summary: { errors: 0, warnings: 0, infos: 0 } }),
    checkLatestVersions: async () => {},
    checkUtilityLatestVersions: async () => {},
    checkSelfUpdate: async () => ({ currentVersion: getAppVersion(), latestVersion: getAppVersion(), updateAvailable: false }),
    refreshRemoteRegistry: async () => ({ ok: true, cached: true, source: 'bundled', registry: null }),
    ...overrides,
  };
}

// ── AC 1: Startup fast-path, fonts skip, themes lazy-load, extracted core & lazy TUI backends ──

test('#269 AC1: hm --version and hm --help skip font/theme disk scans even on TTY', () => {
  const tmpDir = makeTempDir('hm-269-fastpath-');
  try {
    const cfgDir = path.join(tmpDir, 'config');
    const themesDir = path.join(cfgDir, 'themes');
    fs.mkdirSync(themesDir, { recursive: true });
    fs.writeFileSync(
      path.join(themesDir, 'canary.json'),
      JSON.stringify({ id: 'canary', name: 'Canary', palette: { accent: '#ff0000' } }),
      'utf8'
    );

    const spyPath = path.join(tmpDir, 'fs-and-tty-spy.mjs');
    const spyLog = path.join(tmpDir, 'spy.log');
    fs.writeFileSync(
      spyPath,
      `
import fs from 'node:fs';
import path from 'node:path';
const logPath = process.env.HM_269_SPY_LOG;
const watchedDir = path.resolve(process.env.HM_269_THEMES_DIR);
Object.defineProperty(process.stdout, 'isTTY', { value: true, configurable: true });
for (const method of ['readdirSync', 'openSync', 'readFileSync', 'statSync', 'lstatSync']) {
  const orig = fs[method];
  if (typeof orig !== 'function') continue;
  fs[method] = function patched(target, ...rest) {
    if (typeof target === 'string' && path.resolve(target).startsWith(watchedDir)) {
      fs.appendFileSync(logPath, method + ':' + target + '\\n', 'utf8');
    }
    return orig.call(this, target, ...rest);
  };
}
`,
      'utf8'
    );

    const hasModuleRegister = typeof Module.register === 'function';
    const { loaderPath } = writeModuleTraceHooks(tmpDir);
    const traceFile = path.join(tmpDir, 'modules.log');

    for (const args of [['--version'], ['--help'], ['status', '--help']]) {
      fs.writeFileSync(spyLog, '', 'utf8');
      fs.writeFileSync(traceFile, '', 'utf8');
      const nodeArgs = [
        '--import',
        pathToFileURL(spyPath).href,
        ...(hasModuleRegister ? ['--import', pathToFileURL(loaderPath).href] : []),
        BIN_HM,
        ...args,
      ];
      const res = spawnSync(process.execPath, nodeArgs, {
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        env: withoutV8Coverage({ ...process.env,
          HM_CONFIG_DIR: cfgDir,
          HM_269_SPY_LOG: spyLog,
          HM_269_THEMES_DIR: themesDir,
          HM_TRACE_269_FILE: traceFile,
          TERM: 'xterm-256color',
        }),
      });
      assert.equal(res.status, 0, `hm ${args.join(' ')} failed: ${res.stderr}`);
      const themeReads = fs.readFileSync(spyLog, 'utf8').trim();
      assert.equal(themeReads, '', `hm ${args.join(' ')} must NOT scan custom themes dir, got: ${themeReads}`);
      if (hasModuleRegister) {
        const loaded = readTracedModules(traceFile);
        assert.equal(loaded.has('fonts.js'), false, `hm ${args.join(' ')} must NOT import src/fonts.js`);
      }
    }
  } finally {
    cleanupDir(tmpDir);
  }
});

test('#269 AC1: resolveIconMode skips detectNerdFont() for explicit ascii/nerd/unicode and only scans on auto', () => {
  let fsCalls = 0;
  const spyFs = {
    existsSync: () => {
      fsCalls += 1;
      return false;
    },
    readdirSync: () => {
      fsCalls += 1;
      return [];
    },
  };
  const ttyOpts = {
    isTTY: true,
    platform: 'linux',
    homeDir: '/home/tester',
    env: { TERM: 'xterm-256color' },
    fs: spyFs,
  };

  for (const mode of ['ascii', 'nerd', 'unicode']) {
    const fromConfig = resolveIconMode(mode, null, ttyOpts);
    assert.equal(fromConfig.mode, mode);
    assert.equal(fromConfig.setting, mode);
    assert.equal(fromConfig.detection.detected, false);
    assert.ok(typeof fromConfig.detection.reason === 'string' && fromConfig.detection.reason.length > 0);

    const fromCli = resolveIconMode('auto', mode, ttyOpts);
    assert.equal(fromCli.mode, mode);
    assert.equal(fromCli.setting, mode);

    const fromEnv = resolveIconMode('auto', null, {
      ...ttyOpts,
      env: { TERM: 'xterm-256color', HM_ICONS: mode },
    });
    assert.equal(fromEnv.mode, mode);
    assert.equal(fromEnv.setting, mode);
  }

  assert.equal(fsCalls, 0, 'Explicit non-auto icon modes must NEVER invoke detectNerdFont() disk scans');

  const autoTty = resolveIconMode('auto', null, ttyOpts);
  assert.equal(autoTty.mode, 'unicode');
  assert.equal(autoTty.setting, 'auto');
  assert.ok(fsCalls > 0, 'TTY auto mode must still run detectNerdFont() scan');
});

test('#269 AC1: extracted app-version/runtime-lifecycle modules and lazy TUI backend imports', () => {
  assert.match(getAppVersion(), /^\d+\.\d+\.\d+/);
  assert.equal(HM_GITHUB_REPO, 'littledog-inds/harness-mgr');
  assert.match(HM_RELEASES_URL, /^https:\/\/github\.com\/littledog-inds\/harness-mgr\/releases/);
  assert.equal(isDumbTerminal({ TERM: 'dumb' }), true);
  assert.equal(isDumbTerminal({ TERM: 'xterm-256color' }), false);
  assert.ok(DUMB_TERMINAL_FALLBACK_HINT.includes('TERM=dumb'));

  assert.equal(hasActiveProtectedSwap(), false);
  const endSwap = beginProtectedSwap();
  assert.equal(hasActiveProtectedSwap(), true);
  endSwap();
  endSwap();
  assert.equal(hasActiveProtectedSwap(), false);

  let hookRan = 0;
  const unregister = registerForceExitHook(() => {
    hookRan += 1;
  });
  runForceExitHooks();
  assert.equal(hookRan, 1);
  unregister();
  runForceExitHooks();
  assert.equal(hookRan, 1);

  for (const rel of ['src/backup.js', 'src/self-update.js', 'src/updater.js', 'src/tui.js']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.equal(
      /^import\s+[\s\S]*?from\s+['"]\.\/cli\/shared\.js['"]/m.test(src),
      false,
      `${rel} must not statically import ./cli/shared.js`
    );
  }

  const tuiSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'tui', 'default-services.js'), 'utf8');
  for (const lazyMod of [
    '../backup.js',
    '../doctor-worker.js',
    './handoff.js',
    './bug-report.js',
    './settings.js',
    '../sessions.js',
    '../updater.js',
    '../self-update.js',
  ]) {
    const escaped = lazyMod.replace(/[\\^$.*+?()[\]{}|/]/g, '\\$&');
    const staticRe = new RegExp(`^import\\s+[\\s\\S]*?from\\s+['"]${escaped}['"]`, 'm');
    assert.equal(staticRe.test(tuiSrc), false, `default-services.js must dynamically import ${lazyMod}`);
  }

  if (typeof Module.register === 'function') {
    const tmpDir = makeTempDir('hm-269-tui-trace-');
    try {
      const { loaderPath } = writeModuleTraceHooks(tmpDir);
      const traceFile = path.join(tmpDir, 'tui-import.log');
      const tuiUrl = pathToFileURL(path.join(SRC_DIR, 'tui.js')).href;
      const res = spawnSync(
        process.execPath,
        ['--import', pathToFileURL(loaderPath).href, '--input-type=module', '-e', `await import(${JSON.stringify(tuiUrl)});`],
        {
          encoding: 'utf8',
          shell: false,
          windowsHide: true,
          env: withoutV8Coverage({ ...process.env, HM_TRACE_269_FILE: traceFile }),
        }
      );
      assert.equal(res.status, 0, res.stderr);
      const loaded = readTracedModules(traceFile);
      for (const deferred of ['backup.js', 'self-update.js', 'doctor-worker.js', 'tui/handoff.js', 'cli/shared.js']) {
        assert.equal(
          loaded.has(deferred),
          false,
          `Importing src/tui.js must not eagerly load src/${deferred} (loaded: ${[...loaded].join(', ')})`
        );
      }
    } finally {
      cleanupDir(tmpDir);
    }
  }
});

// ── AC 2: Top-K-first scanRecentSessions ─────────────────────────────────────

test('#269 AC2: scanRecentSessions sorts metadata first and reads 4 KiB titles only for top limit winners', () => {
  const tmpDir = makeTempDir('hm-269-sessions-');
  try {
    const claudeDir = path.join(tmpDir, '.claude', 'projects', 'proj-alpha');
    const codexDir = path.join(tmpDir, '.codex', 'sessions', '2026', '12');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(codexDir, { recursive: true });

    const baseTimeSec = 1_700_000_000;
    const expectedFiles = [];

    for (let i = 0; i < 15; i++) {
      const cPath = path.join(claudeDir, `claude-sess-${String(i).padStart(2, '0')}.jsonl`);
      fs.writeFileSync(cPath, JSON.stringify({ title: `Claude Title ${i}` }) + '\n', 'utf8');
      const mtime = baseTimeSec + i * 20;
      fs.utimesSync(cPath, mtime, mtime);
      expectedFiles.push({ filePath: cPath, title: `Claude Title ${i}`, mtimeMs: mtime * 1000 });

      const xId = `12345678-1234-1234-1234-${String(i).padStart(12, '0')}`;
      const xPath = path.join(codexDir, `rollout-${xId}.jsonl`);
      fs.writeFileSync(xPath, JSON.stringify({ summary: `Codex Summary ${i}` }) + '\n', 'utf8');
      const xMtime = baseTimeSec + i * 20 + 10;
      fs.utimesSync(xPath, xMtime, xMtime);
      expectedFiles.push({ filePath: xPath, title: `Codex Summary ${i}`, mtimeMs: xMtime * 1000 });
    }

    const openedFiles = [];
    const spyFs = {
      existsSync: (...args) => fs.existsSync(...args),
      readdirSync: (...args) => fs.readdirSync(...args),
      statSync: (...args) => fs.statSync(...args),
      openSync: (p, ...rest) => {
        openedFiles.push(p);
        return fs.openSync(p, ...rest);
      },
      readSync: (...args) => fs.readSync(...args),
      closeSync: (...args) => fs.closeSync(...args),
    };

    const top5 = scanRecentSessions(5, null, { homeDir: tmpDir, fs: spyFs });
    assert.equal(top5.length, 5);
    assert.equal(
      openedFiles.length,
      5,
      `Expected only 5 transcript opens for limit=5 across 30 files, got ${openedFiles.length}`
    );

    const sortedExpected = [...expectedFiles].sort((a, b) => b.mtimeMs - a.mtimeMs).slice(0, 5);
    assert.deepEqual(
      top5.map((s) => s.title),
      sortedExpected.map((e) => e.title)
    );
    assert.deepEqual(
      new Set(openedFiles),
      new Set(sortedExpected.map((e) => e.filePath)),
      'Only top-5 newest transcripts should be opened for title extraction'
    );

    // Filtered harness + limit=3 reads only 3 Claude files
    openedFiles.length = 0;
    const top3Claude = scanRecentSessions(3, 'claude', { homeDir: tmpDir, fs: spyFs });
    assert.equal(top3Claude.length, 3);
    assert.equal(openedFiles.length, 3);
    assert.ok(top3Claude.every((s) => s.harnessId === 'claude'));
    assert.deepEqual(
      top3Claude.map((s) => s.title),
      ['Claude Title 14', 'Claude Title 13', 'Claude Title 12']
    );

    // limit=0 returns immediately without touching any file
    openedFiles.length = 0;
    assert.deepEqual(scanRecentSessions(0, null, { homeDir: tmpDir, fs: spyFs }), []);
    assert.equal(openedFiles.length, 0);

    // limit=Infinity returns all sessions without clamping to 25
    openedFiles.length = 0;
    const allSessions = scanRecentSessions(Infinity, null, { homeDir: tmpDir, fs: spyFs });
    assert.equal(allSessions.length, 30);
    assert.equal(openedFiles.length, 30);
  } finally {
    cleanupDir(tmpDir);
  }
});

// ── AC 3: Section-scoped CLI ecosystem commands ──────────────────────────────

test('#269 AC3: hm mcp, hm skills, and hm lsp invoke only their respective ecosystem scanner', () => {
  const ecoCliSrc = fs.readFileSync(path.join(SRC_DIR, 'cli', 'ecosystem.js'), 'utf8');
  for (const fnName of ['cmdMcp', 'cmdSkills', 'cmdLsp']) {
    const startIdx = ecoCliSrc.indexOf(`export async function ${fnName}(`);
    assert.ok(startIdx >= 0, `Expected ${fnName} in src/cli/ecosystem.js`);
    const nextExportIdx = ecoCliSrc.indexOf('\nexport async function ', startIdx + 1);
    const body = nextExportIdx > 0 ? ecoCliSrc.slice(startIdx, nextExportIdx) : ecoCliSrc.slice(startIdx);
    assert.equal(body.includes('scanEcosystem'), false, `${fnName} must not call full scanEcosystem()`);
  }

  const tmpDir = makeTempDir('hm-269-eco-scoped-');
  try {
    const home = path.join(tmpDir, 'home');
    const cfgDir = path.join(tmpDir, 'config');
    const work = path.join(tmpDir, 'work');
    const skillDir = path.join(home, '.agents', 'skills', 'demo-skill');
    fs.mkdirSync(skillDir, { recursive: true });
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(work, { recursive: true });
    fs.writeFileSync(
      path.join(home, '.claude.json'),
      JSON.stringify({ mcpServers: { demoMcp: { command: process.execPath, args: ['-v'] } } }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(skillDir, 'SKILL.md'),
      '---\nname: demo-skill\ndescription: Scoped skill test\n---\nBody\n',
      'utf8'
    );

    const hasModuleRegister = typeof Module.register === 'function';
    const { loaderPath } = writeModuleTraceHooks(tmpDir);
    const traceFile = path.join(tmpDir, 'eco-trace.log');

    const cases = [
      {
        args: ['mcp', '--json'],
        mustLoad: 'ecosystem/mcp.js',
        mustNotLoad: ['ecosystem.js', 'ecosystem/skills.js', 'ecosystem/lsps.js', 'ecosystem/rules.js', 'ecosystem/hooks.js'],
        validate: (data) => {
          assert.ok(Array.isArray(data));
          assert.ok(data.some((s) => s.name === 'demoMcp'), 'hm mcp --json must return configured MCP server');
        },
      },
      {
        args: ['skills', '--json'],
        mustLoad: 'ecosystem/skills.js',
        mustNotLoad: ['ecosystem.js', 'ecosystem/mcp.js', 'ecosystem/lsps.js', 'ecosystem/rules.js', 'ecosystem/hooks.js'],
        validate: (data) => {
          assert.ok(Array.isArray(data));
          assert.ok(data.some((sk) => sk.name === 'demo-skill'), 'hm skills --json must return installed skill');
        },
      },
      {
        args: ['lsp', '--json'],
        mustLoad: 'ecosystem/lsps.js',
        mustNotLoad: ['ecosystem.js', 'ecosystem/mcp.js', 'ecosystem/skills.js', 'ecosystem/rules.js', 'ecosystem/hooks.js'],
        validate: (data) => {
          assert.ok(Array.isArray(data));
        },
      },
    ];

    for (const c of cases) {
      fs.writeFileSync(traceFile, '', 'utf8');
      const nodeArgs = hasModuleRegister
        ? ['--import', pathToFileURL(loaderPath).href, BIN_HM, ...c.args]
        : [BIN_HM, ...c.args];
      const res = spawnSync(process.execPath, nodeArgs, {
        cwd: work,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
        env: withoutV8Coverage({ ...process.env,
          HOME: home,
          USERPROFILE: home,
          APPDATA: path.join(tmpDir, 'appdata'),
          LOCALAPPDATA: path.join(tmpDir, 'localappdata'),
          HM_CONFIG_DIR: cfgDir,
          HM_TRACE_269_FILE: traceFile,
          NO_COLOR: '1',
          CI: '1',
        }),
      });
      assert.equal(res.status, 0, `hm ${c.args.join(' ')} failed: ${res.stderr}`);
      c.validate(JSON.parse(res.stdout));

      if (hasModuleRegister) {
        const loaded = readTracedModules(traceFile);
        assert.equal(loaded.has(c.mustLoad), true, `hm ${c.args.join(' ')} must load src/${c.mustLoad}`);
        for (const forbidden of c.mustNotLoad) {
          assert.equal(
            loaded.has(forbidden),
            false,
            `hm ${c.args.join(' ')} must NOT load src/${forbidden} (loaded: ${[...loaded].join(', ')})`
          );
        }
      }
    }
  } finally {
    cleanupDir(tmpDir);
  }
});

// ── AC 4: Concurrent WSL distro probes (concurrency 2 + AbortSignal) & cache fixtures ──

test('#269 AC4: cmdWsl probes running WSL distros with bounded concurrency 2 and respects AbortSignal', async () => {
  const distros = [
    { name: 'Ubuntu-1', state: 'Running', version: '2', isDefault: true },
    { name: 'Stopped-A', state: 'Stopped', version: '2', isDefault: false },
    { name: 'Debian-2', state: 'Running', version: '2', isDefault: false },
    { name: 'Fedora-3', state: 'Running', version: '2', isDefault: false },
    { name: 'Arch-4', state: 'Running', version: '2', isDefault: false },
    { name: 'Kali-5', state: 'Running', version: '2', isDefault: false },
  ];

  let inFlight = 0;
  let maxInFlight = 0;
  const scanned = [];
  const signals = [];

  const parsed = parseCliArgs(['wsl', '--json']);
  const ctx = createCliContext(parsed, { signal: new AbortController().signal });
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await cmdWsl(ctx, {
      isWin: true,
      wsl: {
        listWslDistros: async ({ signal } = {}) => {
          assert.ok(signal instanceof AbortSignal, 'listWslDistros must receive AbortSignal');
          return { available: true, error: null, distros };
        },
        loadWslCache: () => ({}),
        formatRelativeAge: () => 'just now',
        terminateWslDistro: async () => ({ ok: true }),
        shutdownWsl: async () => ({ ok: true }),
        scanWslDistro: async (name, opts = {}) => {
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          scanned.push(name);
          signals.push(opts.signal);
          await new Promise((r) => setTimeout(r, 25));
          inFlight -= 1;
          return { scanned: true, scannedAt: '2026-12-09T00:00:00Z', harnesses: [{ id: 'claude', name: 'Claude' }], lsps: [] };
        },
      },
    });
  } finally {
    console.log = origLog;
  }

  assert.equal(maxInFlight, 2, `Expected bounded concurrency 2, got maxInFlight=${maxInFlight}`);
  assert.equal(scanned.includes('Stopped-A'), false, 'Stopped WSL distro must never be woken');
  assert.equal(scanned.length, 5);
  assert.ok(signals.every((s) => s instanceof AbortSignal), 'Every scanWslDistro call must receive AbortSignal');

  const out = JSON.parse(logs.join('\n'));
  assert.deepEqual(
    out.distros.map((d) => d.name),
    distros.map((d) => d.name),
    'Output distro order must match input distro order'
  );

  // Mid-flight abort stops remaining distros from starting
  const abortCtrl = new AbortController();
  const abortCtx = createCliContext(parseCliArgs(['wsl', '--json']), { signal: abortCtrl.signal });
  const startedOnAbort = [];
  const seenAbortSignals = [];

  await assert.rejects(
    () =>
      cmdWsl(abortCtx, {
        isWin: true,
        wsl: {
          listWslDistros: async () => ({ available: true, error: null, distros }),
          loadWslCache: () => ({}),
          formatRelativeAge: () => 'just now',
          terminateWslDistro: async () => ({ ok: true }),
          shutdownWsl: async () => ({ ok: true }),
          scanWslDistro: (name, { signal } = {}) =>
            new Promise((resolve) => {
              startedOnAbort.push(name);
              seenAbortSignals.push(signal);
              if (startedOnAbort.length === 2) {
                setTimeout(() => abortCtrl.abort(), 5);
              }
              const t = setTimeout(() => resolve({ scanned: true, harnesses: [], lsps: [] }), 5000);
              signal?.addEventListener(
                'abort',
                () => {
                  clearTimeout(t);
                  resolve({ scanned: false, aborted: true, harnesses: [], lsps: [] });
                },
                { once: true }
              );
            }),
        },
      }),
    (err) => isAbortError(err)
  );
  assert.equal(startedOnAbort.length, 2, 'Abort during initial batch of 2 must prevent starting remaining distros');
  assert.ok(seenAbortSignals.every((s) => s?.aborted === true));
});

test('#269 AC4: runTui probes running WSL distros with bounded concurrency 2 and passes AbortSignal', async () => {
  const distros = [
    { name: 'Ubuntu-A', state: 'Running', version: '2', isDefault: true },
    { name: 'Stopped-B', state: 'Stopped', version: '2', isDefault: false },
    { name: 'Debian-C', state: 'Running', version: '2', isDefault: false },
    { name: 'Arch-D', state: 'Running', version: '2', isDefault: false },
    { name: 'Fedora-E', state: 'Running', version: '2', isDefault: false },
  ];

  let inFlight = 0;
  let maxInFlight = 0;
  const scanned = [];
  const receivedSignals = [];

  const streams = makeFakeTtyStreams();
  const ctl = await runTui({
    ...streams,
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    exitFn: () => {},
    services: makeBaseTuiServices({
      listWslDistros: async (opts = {}) => {
        assert.ok(opts?.signal instanceof AbortSignal, 'TUI listWslDistros must receive AbortSignal');
        return { available: true, error: null, distros };
      },
      scanWslDistro: async (name, opts = {}) => {
        inFlight += 1;
        maxInFlight = Math.max(maxInFlight, inFlight);
        scanned.push(name);
        receivedSignals.push(opts?.signal);
        await new Promise((r) => setTimeout(r, 25));
        inFlight -= 1;
        return { distro: name, scanned: true, cached: false, harnesses: [], lsps: [] };
      },
    }),
  });

  try {
    assert.equal(maxInFlight, 2, `Expected TUI WSL probe max concurrency 2, got ${maxInFlight}`);
    assert.equal(scanned.includes('Stopped-B'), false, 'TUI must never wake stopped WSL distros');
    assert.equal(scanned.length, 4);
    assert.ok(receivedSignals.every((s) => s instanceof AbortSignal), 'TUI scanWslDistro must pass { signal }');
    for (const name of ['Ubuntu-A', 'Debian-C', 'Arch-D', 'Fedora-E']) {
      assert.equal(ctl.state.wslScans.get(name)?.scanned, true);
    }
  } finally {
    ctl.exit(0);
    await ctl.waitForExit();
  }
});

test('#269 AC4: smoke and cli-matrix sandbox fixtures seed version-cache.json in configDir', () => {
  for (const rel of ['test/integration/smoke.test.js', 'test/cli/cli-matrix.test.js']) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(
      src,
      /writeVersionCache\(versionCache,\s*\{\s*cacheDir:\s*configDir\s*\}\)/,
      `${rel} must seed version-cache.json in configDir so HM_CONFIG_DIR hits locally on all OSes`
    );
  }
});
