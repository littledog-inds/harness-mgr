import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { listFilesRecursive } from '../helpers/typecheck-coverage.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const SNAPSHOT_DIR = path.join(__dirname, '__snapshots__');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

// Isolate home/config/cache and pin truecolor capabilities BEFORE importing renderer modules
// so golden snapshots are 100% deterministic across Windows, Linux, macOS, WSL, and NO_COLOR CI runners.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-golden-env-'));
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
  COLORTERM: process.env.COLORTERM,
  FORCE_COLOR: process.env.FORCE_COLOR,
  NO_COLOR: process.env.NO_COLOR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');
process.env.COLORTERM = 'truecolor';
process.env.FORCE_COLOR = '3';
delete process.env.NO_COLOR;

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  { createInitialTuiState, renderFrame, runTui },
  { DEFAULT_CONFIG, resolveEffectiveUi },
  { getIconMode, getTheme, setIconMode, setTheme, stripAnsi, sliceVisible, visibleLength },
  { buildDiscoverCatalog },
  { groupMcpServers },
  { scanHostHarnesses, scanHostHarnessesFast },
  { recordInstalledVersionCache },
] = await Promise.all([
  import('../../src/tui.js'),
  import('../../src/config.js'),
  import('../../src/ansi.js'),
  import('../../src/discover.js'),
  import('../../src/ecosystem.js'),
  import('../../src/scanner.js'),
  import('../../src/versions.js'),
]);

/**
 * Normalize the two intentional OS-specific chrome elements using exact hitMap bounds
 * returned by renderFrame(), so golden snapshots match byte-for-byte on Windows, Linux,
 * macOS, and WSL (regardless of distro name in `WSL (<distro>)`):
 *  1) Row 1 right-aligned `platform` chip (present on non-Windows Full View).
 *  2) Row 4 Windows-only `wsl` filter pill on the Installed tab toolbar.
 */
function normalizeCrossPlatformFrame(rawFrame, width, hitMap = {}) {
  const plainLines = stripAnsi(rawFrame).split('\n');

  const platformChip = (hitMap?.topChips || []).find((ch) => ch.id === 'platform' && ch.row === 1);
  if (platformChip && plainLines[0]) {
    const line = plainLines[0];
    const lineW = visibleLength(line);
    const start0 = Math.max(0, platformChip.startCol - 1);
    const end0 = Math.min(lineW, platformChip.endCol);
    const prefixRaw = sliceVisible(line, 0, start0);
    const prefix = prefixRaw.endsWith(' ') ? prefixRaw.slice(0, -1) : prefixRaw;
    const suffix = sliceVisible(line, end0, lineW);
    const withoutChip = prefix + suffix;
    const gapMatch = withoutChip.match(/^(.*?\S)(\s{2,})(\S.*)$/);
    if (gapMatch) {
      const left = gapMatch[1];
      const right = gapMatch[3];
      const gap = Math.max(1, width - visibleLength(left) - visibleLength(right));
      plainLines[0] = left + ' '.repeat(gap) + right;
    } else {
      plainLines[0] = withoutChip;
    }
  }

  const wslPill = (hitMap?.filterPills || []).find((p) => p.filterId === 'wsl' && p.row === 4);
  if (wslPill && plainLines[3]) {
    const line = plainLines[3];
    const lineW = visibleLength(line);
    const start0 = Math.max(0, wslPill.startCol - 1);
    const end0 = Math.min(lineW, wslPill.endCol);
    plainLines[3] =
      sliceVisible(line, 0, start0) +
      ' '.repeat(Math.max(0, end0 - start0)) +
      sliceVisible(line, end0, lineW);
  }

  return plainLines.join('\n') + '\n';
}

const GOLDEN_REGISTRY = {
  schemaVersion: 2,
  harnesses: [
    {
      id: 'aider',
      name: 'Aider',
      vendor: 'Paul Gauthier',
      description: 'AI pair programming in your terminal.',
      homepage: 'https://aider.chat',
      stars: 28000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [{ label: 'pip install aider-chat', cmd: 'pip', args: ['install', 'aider-chat'] }],
      },
    },
  ],
  apps: [
    {
      id: 'windsurf',
      name: 'Windsurf',
      vendor: 'Codeium',
      description: 'Agentic AI code editor.',
      homepage: 'https://codeium.com/windsurf',
      stars: 12000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [{ label: 'Download Windsurf', cmd: 'open', args: ['https://codeium.com/windsurf'] }],
      },
    },
  ],
  utilities: [
    {
      id: 'fd',
      name: 'fd',
      vendor: 'sharkdp',
      description: 'Fast user-friendly alternative to find.',
      homepage: 'https://github.com/sharkdp/fd',
      stars: 34000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [{ label: 'cargo install fd-find', cmd: 'cargo', args: ['install', 'fd-find'] }],
      },
    },
  ],
  mcps: [
    {
      id: 'playwright-mcp',
      name: 'Playwright MCP',
      vendor: 'Microsoft',
      description: 'Browser automation MCP server.',
      homepage: 'https://github.com/microsoft/playwright-mcp',
      stars: 15000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [{ label: 'npx @playwright/mcp@latest', cmd: 'npx', args: ['-y', '@playwright/mcp@latest'] }],
      },
    },
  ],
  skills: [
    {
      id: 'superpowers',
      name: 'Superpowers (15 skills)',
      vendor: 'obra',
      skillCategory: 'workflow',
      skillIds: ['brainstorming', 'systematic-debugging'],
      description: 'Complete agentic engineering workflow: brainstorming, TDD, systematic debugging.',
      homepage: 'https://github.com/obra/superpowers',
      stars: 42000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [
          {
            label: 'npx skills add https://github.com/obra/superpowers',
            cmd: 'npx',
            args: ['--yes', '--package=skills', 'skills', 'add', 'https://github.com/obra/superpowers'],
          },
        ],
      },
    },
    {
      id: 'writing-clearly',
      name: 'Writing Clearly & Concisely',
      vendor: 'obra',
      skillCategory: 'writing',
      skillIds: ['writing-clearly-and-concisely'],
      description: 'Apply Strunk prose clarity rules to docs and explanations.',
      homepage: 'https://github.com/obra/the-elements-of-style',
      stars: 4500,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [
          {
            label: 'npx skills add https://github.com/obra/the-elements-of-style',
            cmd: 'npx',
            args: ['--yes', '--package=skills', 'skills', 'add', 'https://github.com/obra/the-elements-of-style'],
          },
        ],
      },
    },
    {
      id: 'vercel-frontend',
      name: 'Vercel Agent Skills',
      vendor: 'Vercel',
      skillCategory: 'frontend',
      skillIds: ['react-best-practices'],
      description: 'React, Next.js, and web performance agent skills.',
      homepage: 'https://github.com/vercel-labs/agent-skills',
      stars: 19000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [
          {
            label: 'npx skills add https://github.com/vercel-labs/agent-skills',
            cmd: 'npx',
            args: ['--yes', '--package=skills', 'skills', 'add', 'https://github.com/vercel-labs/agent-skills'],
          },
        ],
      },
    },
  ],
  lsps: [
    {
      id: 'pyright',
      name: 'Pyright LSP',
      vendor: 'Microsoft',
      description: 'Static type checker and LSP for Python.',
      homepage: 'https://github.com/microsoft/pyright',
      stars: 14000,
      addedAt: '2025-01-01',
      platforms: ['win32', 'darwin', 'linux'],
      install: {
        all: [{ label: 'npm i -g pyright', cmd: 'npm', args: ['i', '-g', 'pyright'] }],
      },
    },
  ],
};

function makeGoldenState({ viewMode = 'full', iconMode = 'unicode', tab = 0, discoverFilter = 'all' } = {}) {
  const cfg = {
    ...DEFAULT_CONFIG,
    viewMode,
    icons: iconMode,
    theme: 'copper',
    detectDesktopApps: true,
    reducedMotion: true,
    showRamChip: false,
    showWslChip: false,
    showStatusBanner: false,
    discoverLimitPerCategory: 10,
  };
  const effectiveUi = resolveEffectiveUi(cfg, {});

  const harnesses = [
    {
      id: 'claude-code',
      name: 'Claude Code',
      vendor: 'Anthropic',
      cmd: 'claude',
      binary: 'claude',
      installed: true,
      inPath: true,
      installedVersion: '1.0.10',
      latestVersion: '1.0.20',
      updateAvailable: true,
      updateStatus: 'outdated',
      status: 'outdated',
      source: 'npm',
      activePath: '/usr/local/bin/claude',
      activeSource: 'npm',
      allSources: ['npm'],
      homepage: 'https://docs.anthropic.com/en/docs/claude-code',
      updateAction: {
        label: 'npm i -g @anthropic-ai/claude-code@latest',
        cmd: 'npm',
        args: ['i', '-g', '@anthropic-ai/claude-code@latest'],
      },
      installs: [{ source: 'npm', path: '/usr/local/bin/claude', version: '1.0.10', active: true }],
      hasDuplicates: false,
      brokenInstall: false,
    },
    {
      id: 'codex',
      name: 'Codex CLI',
      vendor: 'OpenAI',
      cmd: 'codex',
      binary: 'codex',
      installed: true,
      inPath: true,
      installedVersion: '0.50.0',
      latestVersion: '0.50.0',
      updateAvailable: false,
      updateStatus: 'up-to-date',
      status: 'up-to-date',
      source: 'npm',
      activePath: '/usr/local/bin/codex',
      activeSource: 'npm',
      allSources: ['npm'],
      homepage: 'https://github.com/openai/codex',
      installs: [{ source: 'npm', path: '/usr/local/bin/codex', version: '0.50.0', active: true }],
      hasDuplicates: false,
      brokenInstall: false,
    },
  ];

  const desktopInfo = {
    available: true,
    appxAvailable: false,
    apps: [
      {
        id: 'cursor-app',
        name: 'Cursor',
        installed: true,
        version: '0.45.0',
        source: 'installer',
        installPath: '/opt/cursor',
        runtime: { running: false, pidCount: 0, ramBytes: 0 },
      },
    ],
    installed: [
      {
        id: 'cursor-app',
        name: 'Cursor',
        installed: true,
        version: '0.45.0',
        source: 'installer',
        installPath: '/opt/cursor',
        runtime: { running: false, pidCount: 0, ramBytes: 0 },
      },
    ],
  };

  const utilities = [
    {
      id: 'ripgrep',
      name: 'ripgrep',
      category: 'utility',
      installed: true,
      version: '14.1.0',
      installedVersion: '14.1.0',
      latestVersion: '14.1.0',
      updateAvailable: false,
      updateStatus: 'up-to-date',
      status: 'up-to-date',
      source: 'cargo',
      activePath: '/usr/local/bin/rg',
      activeSource: 'cargo',
    },
  ];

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
      file: '/home/user/.claude.json',
      configPath: '/home/user/.claude.json',
      path: '/home/user/.claude.json',
      status: 'ok',
      enabled: true,
    },
  ];

  const ecosystem = {
    mcpServers,
    mcpGroups: groupMcpServers(mcpServers, harnesses),
    skills: [
      {
        id: 'brainstorming',
        name: 'brainstorming',
        harness: 'Claude Code',
        harnessId: 'claude-code',
        scope: 'user',
        path: '/home/user/.agents/skills/brainstorming/SKILL.md',
        paths: ['/home/user/.agents/skills/brainstorming/SKILL.md'],
        duplicateStatus: 'unique',
      },
    ],
    lsps: [
      {
        id: 'ts-ls',
        name: 'typescript-language-server',
        command: 'typescript-language-server',
        language: 'TypeScript',
        installed: true,
        inPath: true,
        broken: false,
        path: '/usr/local/bin/typescript-language-server',
        version: '4.3.3',
      },
    ],
    configs: [],
    hooks: [],
  };

  const state = createInitialTuiState({
    config: cfg,
    effectiveUi,
    loading: false,
    statusMessage: '',
    appVersion: '2.5.0',
    detectDesktopApps: true,
    iconInfo: { mode: iconMode, setting: iconMode },
    harnesses,
    utilities,
    desktopInfo,
    ecosystem,
    artifacts: [],
    wslInfo: { available: false, distros: [] },
    processInfo: {
      totalAiRamBytes: 0,
      processes: [],
      byHarness: new Map(),
      byDesktop: new Map(),
      wslVm: { running: false, ramBytes: 0 },
    },
    tab,
  });

  state.tabFilter.discover = discoverFilter;
  // Deterministic fixture diagnostics (never inspect host PATH/configs in renderer snapshot tests)
  state.doctorDiagnostics = {
    items: [
      {
        id: 'fixture-warn-1',
        kind: 'arch',
        severity: 'warn',
        title: 'Fixture diagnostic warning',
        detail: 'Deterministic test fixture',
      },
    ],
    summary: { errors: 0, warnings: 1, info: 0, total: 1 },
  };
  state.discoverCatalog = buildDiscoverCatalog(state, { registry: GOLDEN_REGISTRY, isWsl: false });
  return state;
}

function assertMatchesSnapshot(snapName, actual) {
  const snapPath = path.join(SNAPSHOT_DIR, snapName);
  const update = process.env.UPDATE_SNAPSHOTS === '1' || process.env.UPDATE_SNAPSHOTS === 'true';

  if (update) {
    fs.mkdirSync(SNAPSHOT_DIR, { recursive: true });
    fs.writeFileSync(snapPath, actual, 'utf8');
    return;
  }

  assert.ok(
    fs.existsSync(snapPath),
    `Missing golden snapshot ${snapPath}. Run UPDATE_SNAPSHOTS=1 node --test test/snapshots/golden-snapshots.test.js to generate it.`
  );
  const expected = fs.readFileSync(snapPath, 'utf8').replace(/\r\n/g, '\n');
  if (actual !== expected) {
    const expLines = expected.split('\n');
    const actLines = actual.split('\n');
    const maxLen = Math.max(expLines.length, actLines.length);
    let firstDiff = -1;
    for (let i = 0; i < maxLen; i++) {
      if (expLines[i] !== actLines[i]) {
        firstDiff = i;
        break;
      }
    }
    assert.equal(
      actual,
      expected,
      `Golden snapshot mismatch in ${snapName} (first diff at line ${firstDiff + 1}):\n` +
        `  expected: ${JSON.stringify(expLines[firstDiff])}\n` +
        `  actual:   ${JSON.stringify(actLines[firstDiff])}\n` +
        `Run UPDATE_SNAPSHOTS=1 node --test test/snapshots/golden-snapshots.test.js if intentional.`
    );
  }
}

test('golden snapshots: canonical layouts (120x34 Full, 80x24 Simple, 60x18 compact, ASCII, Discover Skills)', () => {
  const prevTheme = getTheme()?.id || 'copper';
  const prevIcon = getIconMode() || 'unicode';
  try {
    setTheme('copper');

    const cases = [
      { name: 'installed-full-120x34.snap', cols: 120, rows: 34, opts: { viewMode: 'full', iconMode: 'unicode', tab: 0 } },
      { name: 'installed-simple-80x24.snap', cols: 80, rows: 24, opts: { viewMode: 'simple', iconMode: 'unicode', tab: 0 } },
      { name: 'installed-compact-60x18.snap', cols: 60, rows: 18, opts: { viewMode: 'full', iconMode: 'unicode', tab: 0 } },
      { name: 'installed-ascii-120x34.snap', cols: 120, rows: 34, opts: { viewMode: 'full', iconMode: 'ascii', tab: 0 } },
      {
        name: 'discover-skills-120x34.snap',
        cols: 120,
        rows: 34,
        opts: { viewMode: 'full', iconMode: 'unicode', tab: 1, discoverFilter: 'skill' },
      },
    ];

    for (const tc of cases) {
      setIconMode(tc.opts.iconMode);
      const state = makeGoldenState(tc.opts);
      const hitMap = {};
      const raw = renderFrame(state, tc.cols, tc.rows, hitMap);
      const normalized = normalizeCrossPlatformFrame(raw, tc.cols, hitMap);
      const lines = normalized.trimEnd().split('\n');
      assert.equal(lines.length, tc.rows, `${tc.name}: expected ${tc.rows} rendered rows, got ${lines.length}`);
      if (tc.opts.tab === 0 && tc.rows >= 24) {
        assert.ok(normalized.includes('context7'), `${tc.name}: Installed frame must include production-shaped MCP row`);
      }
      if (tc.opts.iconMode === 'ascii') {
        assert.equal(
          /[\u2500-\u257f]/.test(normalized),
          false,
          `${tc.name}: ASCII snapshot must not contain Unicode box-drawing chars`
        );
        assert.ok(
          normalized.includes('+-') && normalized.includes('|'),
          `${tc.name}: ASCII snapshot must use ASCII box-drawing borders`
        );
      }
      assertMatchesSnapshot(tc.name, normalized);
    }
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});

test('performance budgets: renderFrame() latency, isolated cold/warm scanHostHarnessesFast(), and hm --version startup', async () => {
  const prevTheme = getTheme()?.id || 'copper';
  const prevIcon = getIconMode() || 'unicode';
  const benchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-perf-bench-'));
  const emptyBinDir = path.join(benchDir, 'bin');
  const coldCacheDir = path.join(benchDir, 'cold-cache');
  const warmCacheDir = path.join(benchDir, 'warm-cache');
  fs.mkdirSync(emptyBinDir, { recursive: true });
  fs.mkdirSync(coldCacheDir, { recursive: true });
  fs.mkdirSync(warmCacheDir, { recursive: true });

  // Place a single controlled fixture binary on PATH so cold vs warm cache hydration is verifiable
  const fixtureBinName = process.platform === 'win32' ? 'claude.cmd' : 'claude';
  const fixtureBinPath = path.join(emptyBinDir, fixtureBinName);
  fs.writeFileSync(fixtureBinPath, process.platform === 'win32' ? '@echo off\r\necho 1.2.3\r\n' : '#!/bin/sh\necho 1.2.3\n', 'utf8');
  if (process.platform !== 'win32') fs.chmodSync(fixtureBinPath, 0o755);

  try {
    setTheme('copper');
    setIconMode('unicode');
    const state = makeGoldenState({ viewMode: 'full', iconMode: 'unicode', tab: 0 });

    // 1. renderFrame() budget (generous CI-safe limits: avg < 50ms, max < 250ms)
    for (let i = 0; i < 5; i++) renderFrame(state, 120, 34, {});
    const timings = [];
    for (let i = 0; i < 50; i++) {
      const t0 = performance.now();
      renderFrame(state, 120, 34, {});
      timings.push(performance.now() - t0);
    }
    const avgMs = timings.reduce((a, b) => a + b, 0) / timings.length;
    const maxMs = Math.max(...timings);
    assert.ok(avgMs < 50, `renderFrame(120x34) avg latency ${avgMs.toFixed(2)}ms exceeded 50ms budget`);
    assert.ok(maxMs < 250, `renderFrame(120x34) max latency ${maxMs.toFixed(2)}ms exceeded 250ms budget`);

    // 2. Controlled cold (empty version-cache.json) & warm (seeded version-cache.json) scanHostHarnessesFast()
    //    Use fixture-only discoveryRoots so host PATH, %APPDATA%\npm, /usr/local/bin, ~/.local/bin, etc.
    //    are completely isolated across machines with zero host leakage.
    const fixtureDiscoveryRoots = {
      pathDirs: [emptyBinDir],
      knownBinDirs: [],
      npmPrefixDirs: [],
      artifactDirs: [],
    };

    const tCold0 = performance.now();
    const coldRes = await scanHostHarnessesFast({
      cacheDir: coldCacheDir,
      discoveryRoots: fixtureDiscoveryRoots,
    });
    const coldMs = performance.now() - tCold0;
    assert.ok(Array.isArray(coldRes?.harnesses), 'scanHostHarnessesFast cold result must include harnesses array');
    const coldInstalled = coldRes.harnesses.filter((h) => h.installed);
    assert.deepEqual(
      coldInstalled.map((h) => h.id),
      ['claude'],
      'Isolated discoveryRoots must discover ONLY the fixture claude binary with zero host leakage'
    );
    const coldClaude = coldInstalled[0];
    // Seed real version-cache.json matching the discovered fixture binary signature
    recordInstalledVersionCache(
      [{ ...coldClaude, installedVersion: '1.2.3', latestVersion: '1.2.4', updateStatus: 'outdated' }],
      { cacheDir: warmCacheDir }
    );
    assert.ok(
      fs.existsSync(path.join(warmCacheDir, 'version-cache.json')),
      'Warm benchmark must seed real version-cache.json'
    );
    assert.ok(coldMs < 5000, `scanHostHarnessesFast() cold latency ${coldMs.toFixed(1)}ms exceeded 5000ms budget`);

    const tWarm0 = performance.now();
    const warmRes = await scanHostHarnessesFast({
      cacheDir: warmCacheDir,
      discoveryRoots: fixtureDiscoveryRoots,
    });
    const warmMs = performance.now() - tWarm0;
    assert.ok(Array.isArray(warmRes?.harnesses), 'scanHostHarnessesFast warm result must include harnesses array');
    const warmInstalled = warmRes.harnesses.filter((h) => h.installed);
    assert.deepEqual(
      warmInstalled.map((h) => h.id),
      ['claude'],
      'Warm isolated scan must discover ONLY the fixture claude binary'
    );
    assert.equal(warmInstalled[0]?.installedVersion, '1.2.3', 'Warm scan must hydrate version from version-cache.json');
    assert.ok(warmMs < 3000, `scanHostHarnessesFast() warm latency ${warmMs.toFixed(1)}ms exceeded 3000ms budget`);

    // 3. `hm --version` startup budget (generous under V8 coverage / CI load)
    const tCli0 = performance.now();
    const cliRes = spawnSync(process.execPath, [HM_BIN, '--version'], {
      encoding: 'utf8',
      shell: false,
      timeout: 10_000,
    });
    const cliMs = performance.now() - tCli0;
    assert.equal(cliRes.status, 0, `hm --version exited ${cliRes.status}: ${cliRes.stderr}`);
    assert.match((cliRes.stdout || '').trim(), /^hm v\d+\.\d+\.\d+/, 'hm --version must output semver');
    assert.ok(cliMs < 6000, `hm --version startup ${cliMs.toFixed(1)}ms exceeded 6000ms budget`);
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
    rmTemp(benchDir);
  }
});

test('#103: scanHostHarnesses / scanHostHarnessesFast discoveryRoots isolate host dirs and support custom fixture roots', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-discovery-roots-'));
  const cacheDir = path.join(root, 'cache');
  const knownDir = path.join(root, 'known-bin');
  const npmPrefix = path.join(root, 'npm-prefix');
  const artifactDir = path.join(root, 'artifacts');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(knownDir, { recursive: true });
  fs.mkdirSync(artifactDir, { recursive: true });

  const isWin = process.platform === 'win32';
  const codexBin = path.join(knownDir, isWin ? 'codex.cmd' : 'codex');
  fs.writeFileSync(codexBin, isWin ? '@echo off\r\necho 0.55.0\r\n' : '#!/bin/sh\necho 0.55.0\n', 'utf8');
  if (!isWin) fs.chmodSync(codexBin, 0o755);

  // Fixture global npm package under npmPrefix
  const nmRoot = isWin ? path.join(npmPrefix, 'node_modules') : path.join(npmPrefix, 'lib', 'node_modules');
  const pkgDir = path.join(nmRoot, '@anthropic-ai', 'claude-code');
  fs.mkdirSync(pkgDir, { recursive: true });
  fs.writeFileSync(
    path.join(pkgDir, 'package.json'),
    JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.3.4' }),
    'utf8'
  );

  // Fixture leftover artifact
  const oldArtifact = path.join(artifactDir, 'claude.old.1');
  fs.writeFileSync(oldArtifact, 'old-binary-bytes', 'utf8');

  try {
    // 1. Empty discoveryRoots returns zero installed harnesses and zero artifacts even when host has real installs
    const emptyRes = await scanHostHarnesses({
      cacheDir,
      skipCacheWrite: true,
      discoveryRoots: {
        pathDirs: [],
        knownBinDirs: [],
        npmPrefixDirs: [],
        artifactDirs: [],
      },
    });
    assert.deepEqual(
      emptyRes.harnesses.filter((h) => h.installed).map((h) => h.id),
      [],
      'Empty discoveryRoots must ignore host PATH, known OS dirs, and global npm prefix'
    );
    assert.deepEqual(emptyRes.artifacts, [], 'Empty discoveryRoots must ignore host leftover artifact dirs');

    // 2. Custom knownBinDirs + npmPrefixDirs + artifactDirs discover ONLY those fixture entries
    const customFast = await scanHostHarnessesFast({
      cacheDir,
      discoveryRoots: {
        pathDirs: [],
        knownBinDirs: [knownDir],
        npmPrefixDirs: [npmPrefix],
      },
    });
    const installedIds = customFast.harnesses.filter((h) => h.installed).map((h) => h.id).sort();
    assert.deepEqual(installedIds, ['claude', 'codex']);
    const codex = customFast.harnesses.find((h) => h.id === 'codex');
    assert.equal(codex.inPath, false, 'Hit from knownBinDirs when pathDirs=[] must be marked off-PATH');
    assert.equal(codex.activePath, codexBin);
    const claude = customFast.harnesses.find((h) => h.id === 'claude');
    assert.equal(claude.installedVersion, '2.3.4', 'npmPrefixDirs must read package.json version from fixture npm root');

    // 3. Full scan with custom artifactDirs finds only fixture artifacts (not host artifacts)
    const customFull = await scanHostHarnesses({
      cacheDir,
      skipCacheWrite: true,
      useCachedInstalledOnly: true,
      discoveryRoots: {
        pathDirs: [],
        knownBinDirs: [],
        npmPrefixDirs: [],
        artifactDirs: [artifactDir],
      },
    });
    assert.deepEqual(customFull.harnesses.filter((h) => h.installed), []);

    const artifactOnlyScan = await scanHostHarnesses({
      cacheDir,
      skipCacheWrite: true,
      discoveryRoots: {
        pathDirs: [],
        knownBinDirs: [],
        npmPrefixDirs: [],
        artifactDirs: [artifactDir],
      },
    });
    assert.deepEqual(
      artifactOnlyScan.artifacts.map((a) => a.name),
      ['claude.old.1']
    );

    // 4. Omitting pathDirs in discoveryRoots or setting disableHostDiscoveryRoots: true MUST default pathDirs to []
    //    (never leaking real host PATH binaries)
    const omittedPathRes = await scanHostHarnessesFast({
      cacheDir,
      discoveryRoots: { knownBinDirs: [knownDir] },
    });
    assert.deepEqual(
      omittedPathRes.harnesses.filter((h) => h.installed).map((h) => h.id),
      ['codex'],
      'Omitting pathDirs in discoveryRoots must default pathDirs to [] and ignore host PATH'
    );

    const disabledHostRes = await scanHostHarnessesFast({
      cacheDir,
      disableHostDiscoveryRoots: true,
    });
    assert.deepEqual(
      disabledHostRes.harnesses.filter((h) => h.installed),
      [],
      'disableHostDiscoveryRoots: true with no overrides must discover zero host harnesses'
    );

    // 5. Multiple npmPrefixDirs with distinct versions of the same package preserve per-prefix metadata & duplicates
    const prefixA = path.join(root, 'npm-prefix-a');
    const prefixB = path.join(root, 'npm-prefix-b');
    const pkgDirA = isWin
      ? path.join(prefixA, 'node_modules', '@anthropic-ai', 'claude-code')
      : path.join(prefixA, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    const pkgDirB = isWin
      ? path.join(prefixB, 'node_modules', '@anthropic-ai', 'claude-code')
      : path.join(prefixB, 'lib', 'node_modules', '@anthropic-ai', 'claude-code');
    fs.mkdirSync(pkgDirA, { recursive: true });
    fs.mkdirSync(pkgDirB, { recursive: true });
    fs.writeFileSync(
      path.join(pkgDirA, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '1.0.0' }),
      'utf8'
    );
    fs.writeFileSync(
      path.join(pkgDirB, 'package.json'),
      JSON.stringify({ name: '@anthropic-ai/claude-code', version: '2.0.0' }),
      'utf8'
    );

    // Without shims, both prefixes are recorded (one primary, one duplicate)
    const dualNoShim = await scanHostHarnessesFast({
      cacheDir,
      discoveryRoots: { npmPrefixDirs: [prefixA, prefixB] },
    });
    const dualClaudeNoShim = dualNoShim.harnesses.find((h) => h.id === 'claude');
    assert.equal(dualClaudeNoShim.installed, true);
    assert.equal(dualClaudeNoShim.npmInstalls.length, 2);
    assert.equal(dualClaudeNoShim.duplicates.length, 1);

    // When PATH selects prefixB's shim, classifyInstall must match prefixB's exact version & packageDir
    const binDirB = isWin ? prefixB : path.join(prefixB, 'bin');
    fs.mkdirSync(binDirB, { recursive: true });
    if (isWin) {
      fs.writeFileSync(
        path.join(binDirB, 'claude.cmd'),
        '@echo off\r\n"%~dp0\\node_modules\\@anthropic-ai\\claude-code\\cli.js" %*\r\n',
        'utf8'
      );
    } else {
      const cliJsB = path.join(pkgDirB, 'cli.js');
      fs.writeFileSync(cliJsB, '#!/usr/bin/env node\n', 'utf8');
      fs.chmodSync(cliJsB, 0o755);
      fs.symlinkSync(cliJsB, path.join(binDirB, 'claude'));
    }

    const dualShimRes = await scanHostHarnessesFast({
      cacheDir,
      discoveryRoots: {
        pathDirs: [binDirB],
        npmPrefixDirs: [prefixA, prefixB],
      },
    });
    const dualClaudeShim = dualShimRes.harnesses.find((h) => h.id === 'claude');
    assert.equal(dualClaudeShim.installedVersion, '2.0.0', 'Active shim in prefixB must use prefixB version, not prefixA');
    assert.equal(dualClaudeShim.packageDir, pkgDirB, 'Active shim in prefixB must use prefixB packageDir');
    assert.equal(dualClaudeShim.duplicates.length, 1, 'prefixA install must be reported as duplicate');
    assert.equal(dualClaudeShim.duplicates[0].version, '1.0.0');
    assert.equal(
      dualClaudeShim.duplicates[0].removeAction?.prefix,
      prefixA,
      'Duplicate npm package removal action must carry its exact prefix so cleanup never removes the active prefix'
    );

    // 6. Custom artifactDirs named with a harness substring (e.g. codex-project) must NOT bypass filename allowlist
    const projectArtifactDir = path.join(root, 'codex-project');
    fs.mkdirSync(projectArtifactDir, { recursive: true });
    fs.writeFileSync(path.join(projectArtifactDir, 'database.old'), 'user-db-backup', 'utf8');
    fs.writeFileSync(path.join(projectArtifactDir, 'codex.old.1'), 'harness-old-bin', 'utf8');
    const customArtifactScan = await scanHostHarnesses({
      cacheDir,
      skipCacheWrite: true,
      discoveryRoots: { artifactDirs: [projectArtifactDir] },
    });
    assert.deepEqual(
      customArtifactScan.artifacts.map((a) => a.name),
      ['codex.old.1'],
      'Unrelated database.old inside custom codex-project dir must not be flagged as a harness artifact'
    );
  } finally {
    rmTemp(root);
  }
});

test('WSL2 safety guard: routine startup and scans enforce listing-only wsl.exe --list --verbose and never wake stopped distros', async () => {
  // 1. Exact invocation contract on src/scanner.js and src/wsl.js:
  //    - src/scanner.js must never invoke wsl.exe or scanWslDistro
  //    - listWslDistros in src/wsl.js must make ONLY the single listing-only call
  //      execCapture(wslExe, ['--list', '--verbose'], ...) (default 'wsl.exe') and never pass -d / --distribution / bare wsl.exe
  const scannerFiles = [
    'src/scanner.js',
    ...listFilesRecursive(REPO_ROOT, 'src/scanner').filter((rel) => rel.endsWith('.js')),
  ];
  for (const scannerFile of scannerFiles) {
    const scannerSrc = fs.readFileSync(path.join(REPO_ROOT, scannerFile), 'utf8');
    assert.equal(
      /wsl\.exe|scanWslDistro|--distribution|['"]-d['"]/.test(scannerSrc),
      false,
      `${scannerFile} must never invoke wsl.exe or wake WSL distros during host scans`
    );
  }

  const wslSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'wsl.js'), 'utf8');
  const listFnMatch = wslSrc.match(/export async function listWslDistros\([\s\S]*?\n\}/);
  assert.ok(listFnMatch, 'listWslDistros must exist in src/wsl.js');
  const listFnBody = listFnMatch[0];
  const procCalls = listFnBody.match(/\b(?:execCapture|spawn|spawnSync|execFile|execFileSync)\s*\([^)]*\)/g) || [];
  assert.equal(procCalls.length, 1, `listWslDistros must make exactly 1 process call, found ${procCalls.length}`);
  assert.match(
    procCalls[0],
    /execCapture\(\s*wslExe\s*,\s*\[\s*['"]--list['"]\s*,\s*['"]--verbose['"]\s*\]/,
    `listWslDistros must invoke exact wsl.exe --list --verbose, got: ${procCalls[0]}`
  );
  // The executable is `wsl.exe` unless a caller supplies its own verified path to it (#405).
  assert.match(
    listFnBody,
    /const wslExe = typeof opts\?\.wslExe === 'string' && opts\.wslExe\.trim\(\) \? opts\.wslExe : 'wsl\.exe';/
  );
  assert.equal(
    /['"](?:-d|--distribution)['"]/.test(listFnBody),
    false,
    'listWslDistros must never pass -d or --distribution'
  );

  // 2. Runtime startup guard on runTui() refreshAll(false):
  //    With 1 Running distro and 2 Stopped distros, scanWslDistro must ONLY be called for the Running distro.
  const stdin = new PassThrough();
  const stdout = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 34;

  const scannedDistros = [];
  let ctl;
  try {
    ctl = await runTui({
      stdin,
      stdout,
      signalTarget: new EventEmitter(),
      exitFn: () => {},
      env: { HM_NO_WELCOME: '1' },
      escapeCodeTimeout: 10,
      services: {
        configFileExists: () => true,
        loadConfig: () => ({ ...DEFAULT_CONFIG, detectDesktopApps: false, reducedMotion: true }),
        loadWslCache: () => ({}),
        resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
        attachDiskFootprints: () => {},
        scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
        scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
        listWslDistros: async () => ({
          available: true,
          distros: [
            { name: 'Ubuntu-24.04', state: 'Running', version: '2', isDefault: true },
            { name: 'Debian-Stopped', state: 'Stopped', version: '2', isDefault: false },
            { name: 'Arch-Stopped', state: 'Stopped', version: '2', isDefault: false },
          ],
        }),
        scanWslDistro: async (name) => {
          scannedDistros.push(name);
          return { scanned: true, distro: name, harnesses: [], mcps: [], skills: [], lsps: [] };
        },
        scanDesktopApps: async () => ({ apps: [], installed: [], appxAvailable: false }),
        scanRunningProcesses: async () => ({
          totalAiRamBytes: 0,
          processes: [],
          byHarness: new Map(),
          byDesktop: new Map(),
          wslVm: { running: false, ramBytes: 0 },
        }),
        scanInstalledUtilitiesAsync: async () => [],
        scanEcosystem: () => ({ mcpServers: [], mcpGroups: [], skills: [], lsps: [], configs: [], hooks: [] }),
        checkLatestVersions: async () => {},
        checkUtilityLatestVersions: async () => {},
        checkSelfUpdate: async () => ({ updateAvailable: false }),
        refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
        shouldEmitTerminalOsc: () => false,
        shouldEmitOscProgress: () => false,
      },
    });

    assert.deepEqual(
      scannedDistros,
      ['Ubuntu-24.04'],
      'Routine TUI startup refreshAll must scan ONLY already-running WSL distros and never wake Stopped distros'
    );
    assert.equal(scannedDistros.includes('Debian-Stopped'), false);
    assert.equal(scannedDistros.includes('Arch-Stopped'), false);
  } finally {
    ctl?.exitAltScreen?.();
  }
});
