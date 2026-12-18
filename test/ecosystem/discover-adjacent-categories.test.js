// #710: Expand Discover categories to adjacent agentic tooling
// (orchestrators, sandboxes, observability, routers, code-intel, guardrails, memory, browser-qa, mux-shell).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  REGISTRY_SUB_CATEGORIES,
  VALID_SUB_CATEGORIES,
  SUB_CATEGORIES_BY_KIND,
  ALL_SUB_CATEGORIES,
  HARNESS_CATALOG,
  formatPairsWith,
} from '../../src/catalog.js';
import {
  validateSubCategory,
  validatePairsWith,
  validateRegistryPayload,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getActiveRegistry,
  resolveRegistryInstallAction,
} from '../../src/registry.js';
import {
  getSubCategoriesForKind,
  getSubCategoryMeta,
  resolveSubCategoryKind,
  normalizeSubCategory,
  filterDiscoverBySubCategory,
  buildDiscoverCatalog,
} from '../../src/discover.js';
import { listDiscoverCatalog } from '../../src/api.js';
import { validateCliJsonPayload } from '../../src/json-contracts.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { renderFrame, createInitialTuiState, getListForTab } from '../../src/tui.js';
import {
  generatePwshCompletion,
  generateBashCompletion,
  generateZshCompletion,
  generateFishCompletion,
} from '../../src/cli/completion.js';
import { visibleLength, stripAnsi, setColorEnabled, setIconMode } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REGISTRY_JSON_PATH = path.join(REPO_ROOT, 'catalog', 'registry.json');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const ADJACENT_SLUGS = [
  'orchestrators',
  'sandboxes',
  'observability',
  'routers',
  'code-intel',
  'guardrails',
  'memory',
  'browser-qa',
  'mux-shell',
];

function buildFixtureCatalog(opts = {}) {
  return buildDiscoverCatalog(
    {
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: h.id === 'claude' })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    {
      registry: loadBundledRegistry(),
      includeInstalledHarnesses: true,
      hostProbes: false,
      ...opts,
    }
  );
}

test('#710 catalog: all 9 adjacent sub-category slugs are registered, globally unique, and have compact labels', () => {
  const seenGlobal = new Set();
  for (const entry of ALL_SUB_CATEGORIES) {
    assert.equal(seenGlobal.has(entry.slug), false, `Duplicate global sub-category slug: ${entry.slug}`);
    seenGlobal.add(entry.slug);
    assert.ok(entry.label.length > 0 && entry.shortLabel.length > 0);
    assert.ok(entry.shortLabel.length <= 10, `shortLabel "${entry.shortLabel}" for ${entry.slug} should fit narrow TUI pills (<=10 chars)`);
  }

  for (const slug of ADJACENT_SLUGS) {
    assert.ok(VALID_SUB_CATEGORIES.utilities.has(slug), `Missing ${slug} in VALID_SUB_CATEGORIES.utilities`);
    assert.equal(resolveSubCategoryKind(slug), 'utility', `resolveSubCategoryKind(${slug}) must return 'utility'`);
    const meta = getSubCategoryMeta('utility', slug);
    assert.ok(meta && meta.slug === slug && meta.label && meta.shortLabel, `Missing metadata for ${slug}`);
  }
  assert.equal(REGISTRY_SUB_CATEGORIES.utilities.length, 14);
  assert.equal(SUB_CATEGORIES_BY_KIND.utility.length, 14);
  assert.equal(getSubCategoriesForKind('utility').length, 14);
});

test('#710 discover: aliases normalize accurately, preserve unscoped qa -> testing precedence, and reject cross-kind mismatches', () => {
  const unscopedCases = [
    ['orchestrator', 'orchestrators'],
    ['Worktrees', 'orchestrators'],
    ['multi-agent', 'orchestrators'],
    ['sandbox', 'sandboxes'],
    ['isolation', 'sandboxes'],
    ['cost', 'observability'],
    ['tracing', 'observability'],
    ['statusline', 'observability'],
    ['router', 'routers'],
    ['proxy', 'routers'],
    ['local-models', 'routers'],
    ['code-intelligence', 'code-intel'],
    ['repo-map', 'code-intel'],
    ['ast', 'code-intel'],
    ['hooks', 'guardrails'],
    ['scanners', 'guardrails'],
    ['rule-packs', 'guardrails'],
    ['specs', 'memory'],
    ['spec-workflows', 'memory'],
    ['browser-drivers', 'browser-qa'],
    ['computer-use', 'browser-qa'],
    ['mux', 'mux-shell'],
    ['multiplexers', 'mux-shell'],
    ['shell-runtimes', 'mux-shell'],
  ];

  for (const [input, expected] of unscopedCases) {
    assert.equal(normalizeSubCategory(input), expected, `unscoped normalizeSubCategory(${JSON.stringify(input)})`);
    assert.equal(normalizeSubCategory(input, 'utility'), expected, `scoped utility normalizeSubCategory(${JSON.stringify(input)})`);
  }

  // Precedence: pre-existing skill alias `qa` stays `testing` unscoped, while utility-scoped `qa` maps to `browser-qa`
  assert.equal(normalizeSubCategory('qa'), 'testing');
  assert.equal(normalizeSubCategory('qa', 'skill'), 'testing');
  assert.equal(normalizeSubCategory('qa', 'utility'), 'browser-qa');
  assert.equal(normalizeSubCategory('browser-qa'), 'browser-qa');

  // Cross-kind rejection
  for (const slug of ADJACENT_SLUGS) {
    assert.equal(normalizeSubCategory(slug, 'mcp'), null, `${slug} must be rejected under mcp`);
    assert.equal(normalizeSubCategory(slug, 'app'), null, `${slug} must be rejected under app`);
    assert.equal(validateSubCategory(slug, 'mcps'), null, `validateSubCategory(${slug}, 'mcps') must return null`);
    assert.equal(validateSubCategory(slug, 'utilities'), slug);
  }
});

test('#710 registry: every adjacent category has >= 3 vetted entries with valid install/check/worksWith/pairsWith metadata', () => {
  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const validated = validateRegistryPayload(raw);
  assert.ok(validated);
  assert.equal(validated.utilities.length, raw.utilities.length);

  for (const slug of ADJACENT_SLUGS) {
    const items = validated.utilities.filter((u) => u.subCategory === slug);
    assert.ok(items.length >= 3, `Expected >= 3 vetted entries in "${slug}", got ${items.length}`);
    for (const u of items) {
      assert.ok(u.name && u.vendor && u.category && u.description, `${u.id} missing core metadata`);
      assert.ok(typeof u.homepage === 'string' && u.homepage.startsWith('https://'), `${u.id} invalid homepage`);
      assert.ok(Array.isArray(u.platforms) && u.platforms.length > 0, `${u.id} missing platforms`);
      assert.ok(Array.isArray(u.worksWith) && u.worksWith.length > 0, `${u.id} missing worksWith`);
      assert.ok(Array.isArray(u.pairsWith) && u.pairsWith.length > 0, `${u.id} missing pairsWith`);
      assert.ok(Boolean(u.checkCmd || u.npmPkg), `${u.id} must declare checkCmd or npmPkg for detection`);
      const hasAnyInstaller = Boolean(u.install || u.installWin || u.installMac || u.installUnix || u.installLinux || u.linuxPackages);
      assert.ok(hasAnyInstaller, `${u.id} must declare at least one validated install path`);
      // Verify at least one declared platform resolves an actionable install command (with brew/apt available)
      const resolvedAny = u.platforms.some((pl) => {
        const targetPlatform = pl === 'wsl' ? 'linux' : pl;
        const act = resolveRegistryInstallAction(u, 'utility', {
          platform: targetPlatform,
          brewCmd: 'brew',
          nativePackageManager: { manager: 'apt', path: '/usr/bin/apt-get', sudoPath: '/usr/bin/sudo', isRoot: false },
        });
        return Boolean(act?.cmd);
      });
      assert.ok(resolvedAny, `${u.id} must resolve a runnable install command on its declared platforms`);
    }
  }
});

test('#710 cross-platform: platform-scoped adjacent entries filter cleanly across win32, darwin, linux, and wsl', () => {
  const byEnv = {
    win32: new Set(buildFixtureCatalog({ platform: 'win32', isWsl: false }).map((i) => i.id)),
    darwin: new Set(buildFixtureCatalog({ platform: 'darwin', isWsl: false }).map((i) => i.id)),
    linux: new Set(buildFixtureCatalog({ platform: 'linux', isWsl: false }).map((i) => i.id)),
    wsl: new Set(buildFixtureCatalog({ platform: 'linux', isWsl: true }).map((i) => i.id)),
  };

  // macOS-only entries
  for (const id of ['util-mlx-lm', 'util-orbstack']) {
    assert.equal(byEnv.darwin.has(id), true, `${id} expected on darwin`);
    assert.equal(byEnv.win32.has(id), false, `${id} excluded on win32`);
    assert.equal(byEnv.linux.has(id), false, `${id} excluded on linux`);
    assert.equal(byEnv.wsl.has(id), false, `${id} excluded on wsl`);
  }

  // Linux/WSL-only entries
  for (const id of ['util-bubblewrap', 'util-vllm']) {
    assert.equal(byEnv.linux.has(id), true, `${id} expected on linux`);
    assert.equal(byEnv.wsl.has(id), true, `${id} expected on wsl`);
    assert.equal(byEnv.win32.has(id), false, `${id} excluded on win32`);
    assert.equal(byEnv.darwin.has(id), false, `${id} excluded on darwin`);
  }

  // Cross-platform entries present everywhere
  for (const id of ['util-worktrunk', 'util-devcontainer', 'util-e2b', 'util-beads', 'util-playwright-cli', 'util-starship', 'util-mise']) {
    for (const [envName, ids] of Object.entries(byEnv)) {
      assert.equal(ids.has(id), true, `${id} expected on ${envName}`);
    }
  }
});

test('#710 registry: validatePairsWith enforces token rules and disk cache + merge preserve pairsWith', () => {
  assert.deepEqual(validatePairsWith(['util-tmux', 'claude', 'util-tmux']), ['util-tmux', 'claude']);
  for (const bad of [
    null,
    undefined,
    '',
    'util-tmux',
    [],
    ['UPPER'],
    ['has space'],
    ['../etc'],
    ['-leading-dash'],
    ['\x1b[31mutil-tmux\x1b[0m'],
    Array.from({ length: 17 }, (_, i) => `tool-${i}`),
  ]) {
    assert.equal(validatePairsWith(bad), null, `Expected null for ${JSON.stringify(bad)}`);
  }

  const fmt = formatPairsWith({ pairsWith: ['util-tmux', 'claude', 'mcp-playwright'] }, new Map([['claude', 'Claude Code']]));
  assert.deepEqual(fmt.tokens, ['util-tmux', 'claude', 'mcp-playwright']);
  assert.equal(fmt.label, 'tmux · Claude Code · playwright');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pairs-cache-'));
  try {
    const url = 'https://example.com/pairs-registry.json';
    assert.equal(
      writeCachedRemoteRegistry(
        {
          schemaVersion: 2,
          updatedAt: '2026-12-14',
          utilities: [
            { id: 'util-remote-orch', name: 'Remote Orch', subCategory: 'orchestrators', pairsWith: ['util-tmux', 'claude'] },
            { id: 'util-beads', name: 'Beads', subCategory: 'memory', description: 'Remote override without pairsWith' },
          ],
        },
        url,
        Date.now(),
        tmpDir
      ),
      true
    );
    const cached = readCachedRemoteRegistry(url, tmpDir);
    assert.deepEqual(cached?.data?.utilities?.find((u) => u.id === 'util-remote-orch')?.pairsWith, ['util-tmux', 'claude']);

    const active = getActiveRegistry({ registryUrl: url, cacheDir: tmpDir });
    assert.ok(active.utilities.find((u) => u.id === 'util-beads')?.pairsWith?.includes('skill-superpowers'));
  } finally {
    rmTemp(tmpDir);
  }
});

test('#710 cli, api, completions & docs: filtering by new slugs/aliases, JSON contract, help text, and API work cleanly', async () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-adj-cli-'));
  try {
    const cfgDir = path.join(tmpHome, 'config');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        detectDesktopApps: false,
        discoverLimitPerCategory: 0,
        registryUrl: 'https://127.0.0.1:1/catalog/registry.json',
      }),
      'utf8'
    );
    const env = {
      ...process.env,
      HOME: tmpHome,
      USERPROFILE: tmpHome,
      APPDATA: path.join(tmpHome, 'appdata'),
      LOCALAPPDATA: path.join(tmpHome, 'localappdata'),
      HM_CONFIG_DIR: cfgDir,
      XDG_CONFIG_HOME: path.join(tmpHome, '.config'),
      XDG_CACHE_HOME: path.join(tmpHome, '.cache'),
      NO_COLOR: '1',
    };
    const runHm = (args) =>
      execFileSync(process.execPath, [BIN_PATH, ...args], {
        cwd: tmpHome,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });

    // Unscoped slug auto-infers utility kind
    const orch = JSON.parse(runHm(['discover', '--category', 'orchestrators', '--json']));
    assert.ok(orch.length >= 2);
    assert.ok(orch.every((it) => it.discoverKind === 'utility' && it.subCategory === 'orchestrators'));
    assert.ok(orch.every((it) => Array.isArray(it.pairsWith) && it.pairsWith.length > 0 && typeof it.pairsWithLabel === 'string'));
    assert.equal(validateCliJsonPayload('discover', orch).ok, true);

    // Scoped utility alias `qa` -> `browser-qa`
    const qaUtils = JSON.parse(runHm(['discover', 'utils', '--category', 'qa', '--json']));
    assert.ok(qaUtils.length >= 3);
    assert.ok(qaUtils.every((it) => it.discoverKind === 'utility' && it.subCategory === 'browser-qa'));
    assert.ok(qaUtils.some((it) => it.id === 'util-playwright-cli'));

    // Unscoped alias `mux` -> `mux-shell`
    const muxUtils = JSON.parse(runHm(['discover', '--category', 'mux', '--json']));
    assert.ok(muxUtils.length >= 3);
    assert.ok(muxUtils.every((it) => it.discoverKind === 'utility' && it.subCategory === 'mux-shell'));

    // CLI help mentions new adjacent categories
    const helpOut = runHm(['discover', '--help']);
    assert.ok(helpOut.includes('orchestrators') && helpOut.includes('sandboxes'));

    // JS API supports adjacent sub-categories and aliases
    const apiRes = await listDiscoverCatalog({
      kind: 'utility',
      category: 'routers',
      useBundledOnly: true,
      includeInstalled: true,
      includeUnsupportedPlatforms: true,
      harnesses: [],
    });
    assert.equal(apiRes.ok, true);
    assert.ok(apiRes.data.items.length >= 5);
    assert.ok(apiRes.data.items.every((it) => it.subCategory === 'routers'));

    // All 4 shell completion generators include all 9 new slugs
    for (const script of [generatePwshCompletion(), generateBashCompletion(), generateZshCompletion(), generateFishCompletion()]) {
      for (const slug of ADJACENT_SLUGS) {
        assert.ok(script.includes(slug), `Completion script missing slug "${slug}"`);
      }
    }
  } finally {
    rmTemp(tmpHome);
  }
});

test('#710 tui: Discover Utils accordion rail, narrow sub-pills, Pairs with inspector row, and paired search render cleanly', () => {
  const catalog = buildFixtureCatalog({ includeUnsupportedPlatforms: true });
  try {
    for (const iconMode of ['unicode', 'ascii']) {
      setColorEnabled(false);
      setIconMode(iconMode);

      // Wide 140x34: left rail accordion expands all 14 utility sub-categories without overflow
      const wideState = createInitialTuiState({
        tab: 1,
        config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverCategoryBreakdown: true, discoverLimitPerCategory: 0 },
        discoverCatalog: catalog,
        discoverLimit: 0,
        discoverCategoryBreakdown: true,
        tabFilter: { installed: 'all', discover: 'utility', doctor: 'all', ecosystem: 'all' },
        discoverSubCategory: 'orchestrators',
      });
      const wideHit = {};
      const wideFrame = renderFrame(wideState, 140, 34, wideHit);
      for (const line of wideFrame.split('\n')) {
        assert.ok(visibleLength(line) <= 140, `140x34 overflow (${iconMode}): ${visibleLength(line)}`);
      }
      const widePlain = stripAnsi(wideFrame);
      assert.ok(widePlain.includes('Pairs with'), 'Inspector must render Pairs with row for curated adjacent entry');
      assert.deepEqual(
        wideHit.subCategoryPills.map((p) => p.categoryId),
        SUB_CATEGORIES_BY_KIND.utility.map((sc) => sc.slug)
      );

      // Narrow 80x24: windowed Row 5 sub-pills with overflow arrows
      const narrowState = createInitialTuiState({
        tab: 1,
        config: { ...DEFAULT_CONFIG, viewMode: 'simple', discoverCategoryBreakdown: true, discoverLimitPerCategory: 0 },
        discoverCatalog: catalog,
        discoverLimit: 0,
        discoverCategoryBreakdown: true,
        tabFilter: { installed: 'all', discover: 'utility', doctor: 'all', ecosystem: 'all' },
      });
      const narrowHit = {};
      const narrowFrame = renderFrame(narrowState, 80, 24, narrowHit);
      for (const line of narrowFrame.split('\n')) {
        assert.ok(visibleLength(line) <= 80, `80x24 overflow (${iconMode}): ${visibleLength(line)}`);
      }
      assert.ok(narrowHit.subCategoryPills.length >= 2);
      assert.ok(narrowHit.subCategoryArrows.some((a) => a.dir === 'right' && a.row === 5));
    }

    // Filter search matches pairsWith tokens
    const searchState = createInitialTuiState({
      tab: 1,
      discoverCatalog: catalog,
      discoverLimit: 0,
      tabFilter: { installed: 'all', discover: 'utility', doctor: 'all', ecosystem: 'all' },
      filter: 'skill-superpowers',
    });
    const matched = getListForTab(searchState, 'discover');
    assert.ok(matched.some((it) => it.id === 'util-beads'), 'Searching by pairsWith token should match util-beads');

    // filterDiscoverBySubCategory returns exact slice for each new category
    for (const slug of ADJACENT_SLUGS) {
      const slice = filterDiscoverBySubCategory(catalog, slug, 'utility');
      assert.ok(slice.length >= 3, `filterDiscoverBySubCategory(${slug}) expected >= 3 items`);
      assert.ok(slice.every((it) => it.discoverKind === 'utility' && it.subCategory === slug));
    }
  } finally {
    setColorEnabled(true);
    setIconMode('unicode');
  }
});
