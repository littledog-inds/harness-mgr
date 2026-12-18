import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  VALID_DISCOVER_TIERS,
  validateDiscoverTier,
  validatePairsWith,
  validateRepoSignals,
  validateRegistryPayload,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getActiveRegistry,
} from '../../src/registry.js';
import {
  buildDiscoverCatalog,
  detectWorkspaceRepoSignals,
  matchEntryRepoSignals,
  evaluateDiscoverFeedItem,
  buildEssentialFeed,
  buildForYouFeed,
  applyDiscoverLens,
} from '../../src/discover.js';
import { listDiscoverCatalog as apiDiscover } from '../../src/api.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { createInitialTuiState, TAB_FILTERS } from '../../src/tui/state.js';
import { getListForTab } from '../../src/tui/lists.js';
import { renderFrame } from '../../src/tui/render.js';
import { setIconMode, setTheme, stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

test('#709 schema: validateDiscoverTier, validatePairsWith, and validateRepoSignals enforce strict grammar', () => {
  assert.deepEqual(VALID_DISCOVER_TIERS, ['essential', 'recommended']);
  assert.ok(Object.isFrozen(VALID_DISCOVER_TIERS));

  assert.equal(validateDiscoverTier('essential'), 'essential');
  assert.equal(validateDiscoverTier(' Essential '), 'essential');
  assert.equal(validateDiscoverTier('RECOMMENDED'), 'recommended');
  for (const bad of [undefined, null, '', 1, 2, 'core', 'optional', 'essential\n', '\x1b[31messential\x1b[0m', {}]) {
    assert.equal(validateDiscoverTier(bad), null, `validateDiscoverTier(${JSON.stringify(bad)}) must be null`);
  }

  assert.deepEqual(validatePairsWith(['claude', 'codex', 'claude', 'util-git']), ['claude', 'codex', 'util-git']);
  assert.equal(validatePairsWith(Array.from({ length: 16 }, (_, i) => `tool-${i}`)).length, 16);
  for (const bad of [
    undefined,
    null,
    'claude',
    [],
    [''],
    ['Claude'],
    ['claude code'],
    ['-claude'],
    ['foo..bar'],
    ['../etc'],
    ['\x1b[31mclaude\x1b[0m'],
    [123],
    Array.from({ length: 17 }, (_, i) => `tool-${i}`),
  ]) {
    assert.equal(validatePairsWith(bad), null, `validatePairsWith(${JSON.stringify(bad)}) must be null`);
  }

  assert.deepEqual(
    validateRepoSignals(['playwright.config.*', 'Cargo.toml', 'prisma/', 'prisma/', '.github/workflows/', '*.tf']),
    ['playwright.config.*', 'Cargo.toml', 'prisma/', '.github/workflows/', '*.tf']
  );
  for (const bad of [
    undefined,
    null,
    'Cargo.toml',
    [],
    [''],
    ['../Cargo.toml'],
    ['foo/../bar'],
    ['/etc/passwd'],
    ['foo\\bar'],
    ['~'],
    ['C:Cargo.toml'],
    ['**/*.ts'],
    ['a*b*c'],
    ['*'],
    ['dir/*/file'],
    ['a/b/c/d'],
    ['foo bar'],
    ['Cargo.toml\n'],
    ['foo[0-9].toml'],
    ['foo?.toml'],
    Array.from({ length: 17 }, (_, i) => `file-${i}.txt`),
  ]) {
    assert.equal(validateRepoSignals(bad), null, `validateRepoSignals(${JSON.stringify(bad)}) must be null`);
  }
});

test('#709 schema: validateRegistryPayload preserves tier, pairsWith, repoSignals across cache round-trip and merge', () => {
  const payload = {
    schemaVersion: 2,
    updatedAt: '2026-12-14',
    utilities: [
      {
        id: 'util-ripgrep',
        name: 'ripgrep',
        tier: 'essential',
        pairsWith: ['claude', 'codex'],
        repoSignals: ['Cargo.toml'],
        worksWith: ['any'],
        platforms: ['win32', 'darwin', 'linux', 'wsl'],
        subCategory: 'search-files',
      },
      {
        id: 'util-invalid',
        name: 'Invalid Meta',
        tier: 'bogus',
        pairsWith: ['../bad'],
        repoSignals: ['../../etc/passwd'],
        worksWith: ['any'],
        platforms: ['linux'],
        subCategory: 'search-files',
      },
    ],
    harnesses: [
      {
        id: 'custom-h',
        name: 'Custom Harness',
        tier: 1,
        discoverTier: 'recommended',
        pairsWith: ['util-git'],
        repoSignals: ['package.json'],
        platforms: ['linux'],
        subCategory: 'cli-agent',
      },
    ],
  };

  const validated = validateRegistryPayload(payload);
  assert.ok(validated);
  const rg = validated.utilities.find((u) => u.id === 'util-ripgrep');
  assert.equal(rg.tier, 'essential');
  assert.deepEqual(rg.pairsWith, ['claude', 'codex']);
  assert.deepEqual(rg.repoSignals, ['Cargo.toml']);

  const bad = validated.utilities.find((u) => u.id === 'util-invalid');
  assert.equal(bad.tier, null);
  assert.equal(bad.pairsWith, null);
  assert.equal(bad.repoSignals, null);

  const ch = validated.harnesses.find((h) => h.id === 'custom-h');
  assert.equal(ch.tier, 1, 'Harness numeric support tier must remain untouched');
  assert.equal(ch.discoverTier, 'recommended');
  assert.deepEqual(ch.pairsWith, ['util-git']);
  assert.deepEqual(ch.repoSignals, ['package.json']);

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-709-cache-'));
  try {
    const url = 'https://example.com/registry-709.json';
    const remotePayload = {
      schemaVersion: 2,
      updatedAt: '2026-12-14',
      utilities: [
        {
          id: 'util-ripgrep',
          name: 'ripgrep (rg)',
          description: 'Remote copy omitting tier/pairsWith/repoSignals must inherit bundled tier',
          worksWith: ['any'],
          platforms: ['win32', 'darwin', 'linux', 'wsl'],
          subCategory: 'search-files',
        },
        {
          id: 'util-remote-rec',
          name: 'Remote Recommended',
          tier: 'recommended',
          pairsWith: ['claude'],
          repoSignals: ['playwright.config.*'],
          worksWith: ['claude'],
          platforms: ['linux'],
          subCategory: 'ai-context',
        },
      ],
    };
    assert.equal(writeCachedRemoteRegistry(remotePayload, url, Date.now(), tmpDir), true);
    const cached = readCachedRemoteRegistry(url, tmpDir);
    assert.ok(cached);
    const cachedRec = cached.data.utilities.find((u) => u.id === 'util-remote-rec');
    assert.equal(cachedRec.tier, 'recommended');
    assert.deepEqual(cachedRec.pairsWith, ['claude']);
    assert.deepEqual(cachedRec.repoSignals, ['playwright.config.*']);

    const merged = getActiveRegistry({ registryUrl: url, cacheDir: tmpDir, readOnly: true });
    const mergedRg = merged.utilities.find((u) => u.id === 'util-ripgrep');
    assert.equal(mergedRg.tier, 'essential', 'Bundled essential tier must be preserved when remote omits it');
    const mergedPlaywright = merged.mcps.find((m) => m.id === 'mcp-playwright');
    assert.ok(mergedPlaywright?.repoSignals?.includes('playwright.config.*'));
  } finally {
    rmTemp(tmpDir);
  }
});

test('#709 catalog: bundled catalog/registry.json marks foundational tools essential and adds pairsWith/repoSignals', () => {
  const reg = loadBundledRegistry();
  const byId = new Map(
    [...reg.apps, ...reg.utilities, ...reg.mcps, ...reg.skills, ...reg.lsps].map((e) => [e.id, e])
  );

  for (const essentialId of ['util-ripgrep', 'util-git', 'util-jq', 'util-gitleaks', 'mcp-context7']) {
    const entry = byId.get(essentialId);
    assert.ok(entry, `Expected ${essentialId} in bundled catalog`);
    assert.equal(entry.tier, 'essential', `${essentialId} must have tier: "essential"`);
  }

  assert.ok(byId.get('util-ccstatusline')?.pairsWith?.includes('claude'));
  assert.ok(byId.get('util-tokenade')?.pairsWith?.includes('claude'));
  assert.ok(byId.get('mcp-playwright')?.repoSignals?.includes('playwright.config.*'));
  assert.ok(byId.get('lsp-rust-analyzer')?.repoSignals?.includes('Cargo.toml'));
  assert.ok(byId.get('lsp-basedpyright')?.repoSignals?.includes('pyproject.toml'));
  assert.ok(byId.get('skill-docker')?.repoSignals?.includes('Dockerfile'));
  assert.ok(byId.get('skill-prisma')?.repoSignals?.includes('prisma/'));
  assert.ok(byId.get('mcp-supabase')?.repoSignals?.includes('supabase/'));
});

test('#709 essential feed: pins missing essentials first and emits [essential] badges', () => {
  const items = [
    { id: 'util-git', name: 'Git', discoverKind: 'utility', tier: 'essential', popularRank: 1, alreadyInstalled: true },
    { id: 'util-gitleaks', name: 'Gitleaks', discoverKind: 'utility', tier: 'essential', popularRank: 20, alreadyInstalled: false },
    { id: 'util-ripgrep', name: 'ripgrep', discoverKind: 'utility', tier: 'essential', popularRank: 11, alreadyInstalled: false },
    { id: 'mcp-context7', name: 'Context7 MCP', discoverKind: 'mcp', tier: 'essential', popularRank: 1, alreadyInstalled: true },
    { id: 'util-fzf', name: 'fzf', discoverKind: 'utility', tier: 'recommended', popularRank: 2, alreadyInstalled: false },
    { id: 'util-archived', name: 'Old Essential', discoverKind: 'utility', tier: 'essential', popularRank: 1, archived: true, alreadyInstalled: false },
  ];

  const feed = buildEssentialFeed(items);
  assert.deepEqual(
    feed.map((it) => it.id),
    ['util-ripgrep', 'util-gitleaks', 'mcp-context7', 'util-git'],
    'Missing essentials must be pinned first (sorted by popularRank), followed by installed essentials; non-essential and archived excluded'
  );
  assert.equal(feed[0].essentialMissing, true);
  assert.equal(feed[1].essentialMissing, true);
  assert.equal(feed[2].essentialMissing, false);
  for (const it of feed) {
    assert.equal(it.whyBadge, '[essential]');
    assert.ok(it.whyShown.includes('[essential]'));
  }
});

test('#709 repo-signals: matches real workspace files/dirs/globs, blocks escaping symlinks, and respects case sensitivity', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-709-repo-'));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-709-outside-'));
  try {
    fs.writeFileSync(path.join(root, 'playwright.config.ts'), 'export default {};\n', 'utf8');
    fs.writeFileSync(path.join(root, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');
    fs.writeFileSync(path.join(root, 'Dockerfile'), 'FROM node:22\n', 'utf8');
    fs.mkdirSync(path.join(root, 'prisma'), { recursive: true });
    fs.writeFileSync(path.join(root, 'prisma', 'schema.prisma'), '// schema\n', 'utf8');
    fs.mkdirSync(path.join(root, 'supabase'), { recursive: true });
    fs.writeFileSync(path.join(root, 'supabase', 'config.toml'), 'project_id = "demo"\n', 'utf8');
    fs.mkdirSync(path.join(root, '.github', 'workflows'), { recursive: true });

    // Create an escaping symlink pointing outside workspace (must fail closed)
    const outsidePyproject = path.join(outside, 'pyproject.toml');
    fs.writeFileSync(outsidePyproject, '[project]\nname = "escape"\n', 'utf8');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(outsidePyproject, path.join(root, 'pyproject.toml'));
      symlinkCreated = true;
    } catch {
      // Windows without developer mode / symlink privilege — skip symlink assertion gracefully
    }

    const snap = detectWorkspaceRepoSignals(root);
    assert.deepEqual(
      matchEntryRepoSignals({ repoSignals: ['playwright.config.*'] }, snap),
      { matchedSignals: ['playwright.config.*'], labels: ['playwright'] }
    );
    assert.deepEqual(
      matchEntryRepoSignals({ repoSignals: ['Cargo.toml'] }, snap),
      { matchedSignals: ['Cargo.toml'], labels: ['rust'] }
    );
    assert.deepEqual(
      matchEntryRepoSignals({ repoSignals: ['Dockerfile'] }, snap),
      { matchedSignals: ['Dockerfile'], labels: ['docker'] }
    );
    assert.deepEqual(
      matchEntryRepoSignals({ repoSignals: ['prisma/', 'prisma/schema.prisma'] }, snap),
      { matchedSignals: ['prisma/', 'prisma/schema.prisma'], labels: ['prisma'] }
    );
    assert.deepEqual(
      matchEntryRepoSignals({ repoSignals: ['supabase/'] }, snap),
      { matchedSignals: ['supabase/'], labels: ['supabase'] }
    );
    assert.deepEqual(
      matchEntryRepoSignals({ repoSignals: ['.github/workflows/'] }, snap),
      { matchedSignals: ['.github/workflows/'], labels: ['github'] }
    );
    if (symlinkCreated) {
      assert.deepEqual(
        matchEntryRepoSignals({ repoSignals: ['pyproject.toml'] }, snap),
        { matchedSignals: [], labels: [] },
        'Escaping symlink to outside file must never trigger a repo signal'
      );
    }

    // Cross-platform case sensitivity check (synthetic snapshot)
    const linuxSnap = detectWorkspaceRepoSignals(null, { repoFiles: ['cargo.toml'], caseInsensitive: false });
    assert.deepEqual(matchEntryRepoSignals({ repoSignals: ['Cargo.toml'] }, linuxSnap).labels, []);
    const winSnap = detectWorkspaceRepoSignals(null, { repoFiles: ['cargo.toml'], caseInsensitive: true });
    assert.deepEqual(matchEntryRepoSignals({ repoSignals: ['Cargo.toml'] }, winSnap).labels, ['rust']);

    // Missing dir & hostProbes: false fail cleanly
    const missingSnap = detectWorkspaceRepoSignals(path.join(root, 'does-not-exist'));
    assert.equal(missingSnap.files.size, 0);
    const noProbeSnap = detectWorkspaceRepoSignals(root, { hostProbes: false });
    assert.equal(noProbeSnap.files.size, 0);
  } finally {
    rmTemp(root);
    rmTemp(outside);
  }
});

test('#709 for-you feed: scores pairsWith, repoSignals, and setup gaps with multi-signal boost and concrete badges', () => {
  const repoSnapshot = detectWorkspaceRepoSignals(null, {
    repoFiles: ['playwright.config.ts', '.github/workflows/ci.yml'],
  });
  const items = [
    {
      id: 'mcp-github',
      name: 'GitHub MCP',
      discoverKind: 'mcp',
      tier: 'recommended',
      pairsWith: ['claude'],
      repoSignals: ['.github/workflows/'],
      popularRank: 3,
      alreadyInstalled: false,
    },
    {
      id: 'mcp-playwright',
      name: 'Playwright MCP',
      discoverKind: 'mcp',
      tier: 'recommended',
      repoSignals: ['playwright.config.*'],
      popularRank: 2,
      alreadyInstalled: false,
    },
    {
      id: 'util-gitleaks',
      name: 'Gitleaks',
      discoverKind: 'utility',
      tier: 'essential',
      popularRank: 20,
      alreadyInstalled: false,
    },
    {
      id: 'util-ccstatusline',
      name: 'ccstatusline',
      discoverKind: 'utility',
      tier: 'recommended',
      pairsWith: ['claude'],
      popularRank: 3,
      alreadyInstalled: false,
    },
    {
      id: 'util-git',
      name: 'Git',
      discoverKind: 'utility',
      tier: 'essential',
      popularRank: 22,
      alreadyInstalled: true,
    },
    {
      id: 'util-self-pair',
      name: 'Self Pair',
      discoverKind: 'utility',
      pairsWith: ['util-self-pair'],
      popularRank: 1,
      alreadyInstalled: false,
    },
    {
      id: 'util-unrelated',
      name: 'Unrelated Tool',
      discoverKind: 'utility',
      pairsWith: ['codex'],
      repoSignals: ['Cargo.toml'],
      popularRank: 1,
      alreadyInstalled: false,
    },
  ];

  const feed = buildForYouFeed(items, {
    harnesses: [{ id: 'claude', installed: true }],
    repoSnapshot,
  });

  // Multi-signal mcp-github (repo + pairs + recommended) must rank #1
  assert.equal(feed[0].id, 'mcp-github');
  assert.equal(feed[0].whyBadge, '[repo: github]');
  assert.ok(feed[0].whyShown.includes('[repo: github]') && feed[0].whyShown.includes('[pairs: claude]'));

  const pw = feed.find((it) => it.id === 'mcp-playwright');
  assert.ok(pw);
  assert.equal(pw.whyBadge, '[repo: playwright]');

  const gl = feed.find((it) => it.id === 'util-gitleaks');
  assert.ok(gl);
  assert.equal(gl.whyBadge, '[gap: secret scanner]');

  const cs = feed.find((it) => it.id === 'util-ccstatusline');
  assert.ok(cs);
  assert.equal(cs.whyBadge, '[pairs: claude]');

  // Already installed, self-pair, and non-matching items excluded
  assert.equal(feed.some((it) => it.id === 'util-git'), false);
  assert.equal(feed.some((it) => it.id === 'util-self-pair'), false);
  assert.equal(feed.some((it) => it.id === 'util-unrelated'), false);

  // Verify direct evaluateDiscoverFeedItem score ordering: multi-signal > single repo > single gap > pairs+rec
  const evGh = evaluateDiscoverFeedItem(items[0], { installedIds: new Set(['claude']), repoSnapshot });
  const evPw = evaluateDiscoverFeedItem(items[1], { installedIds: new Set(['claude']), repoSnapshot });
  assert.ok(evGh.score > evPw.score, 'Multi-signal match must outscore single-signal match');
  assert.deepEqual(applyDiscoverLens(items, 'other'), items);
});

test('#709 api: programmatic discover() supports essential and for-you lenses offline', async () => {
  const reg = loadBundledRegistry();
  const essentialRes = await apiDiscover({
    kind: 'essential',
    registry: reg,
    harnesses: [{ id: 'claude', installed: true }],
    platform: 'linux',
    isWsl: false,
    hostProbes: false,
  });
  assert.equal(essentialRes.ok, true);
  assert.ok(essentialRes.data.items.length >= 5);
  assert.ok(essentialRes.data.items.every((it) => it.whyBadge === '[essential]'));

  const forYouRes = await apiDiscover({
    kind: 'for-you',
    registry: reg,
    harnesses: [{ id: 'claude', installed: true }],
    repoFiles: ['playwright.config.ts', 'Cargo.toml'],
    platform: 'linux',
    isWsl: false,
    hostProbes: false,
  });
  assert.equal(forYouRes.ok, true);
  const byId = new Map(forYouRes.data.items.map((it) => [it.id, it]));
  assert.equal(byId.get('mcp-playwright')?.whyBadge, '[repo: playwright]');
  assert.equal(byId.get('lsp-rust-analyzer')?.whyBadge, '[repo: rust]');
  assert.equal(byId.get('util-ccstatusline')?.whyBadge, '[pairs: claude]');

  // hostProbes: false must not read cwd even when cwd is provided
  const noProbeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-709-noprobe-'));
  try {
    fs.writeFileSync(path.join(noProbeDir, 'playwright.config.ts'), 'export default {};\n', 'utf8');
    const noProbeRes = await apiDiscover({
      kind: 'for-you',
      registry: reg,
      harnesses: [],
      cwd: noProbeDir,
      platform: 'linux',
      isWsl: false,
      hostProbes: false,
    });
    assert.equal(noProbeRes.ok, true);
    assert.equal(noProbeRes.data.items.some((it) => it.id === 'mcp-playwright'), false, 'hostProbes: false must skip disk reads for cwd');
  } finally {
    rmTemp(noProbeDir);
  }
});

test('#709 cli: hm discover essential and for-you work offline with --cwd, --json, and badges', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-709-cli-'));
  const fakeHome = path.join(root, 'home');
  const fakeRepo = path.join(root, 'repo');
  const emptyPath = path.join(root, 'empty-bin');
  fs.mkdirSync(fakeHome, { recursive: true });
  fs.mkdirSync(fakeRepo, { recursive: true });
  fs.mkdirSync(emptyPath, { recursive: true });
  fs.writeFileSync(path.join(fakeRepo, 'playwright.config.mjs'), 'export default {};\n', 'utf8');
  fs.writeFileSync(path.join(fakeRepo, 'Cargo.toml'), '[package]\nname = "demo"\n', 'utf8');

  const env = {
    ...process.env,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    XDG_CONFIG_HOME: path.join(fakeHome, '.config'),
    XDG_CACHE_HOME: path.join(fakeHome, '.cache'),
    XDG_DATA_HOME: path.join(fakeHome, '.local', 'share'),
    APPDATA: path.join(fakeHome, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(fakeHome, 'AppData', 'Local'),
    HM_OFFLINE: '1',
    NO_COLOR: '1',
    PATH: emptyPath,
  };

  try {
    const essJsonRaw = execFileSync(
      process.execPath,
      [BIN_PATH, 'discover', 'essential', '--json', '--offline', '--no-desktop', '--limit', 'all'],
      { env, encoding: 'utf8', timeout: 15000 }
    );
    const essItems = JSON.parse(essJsonRaw);
    assert.ok(Array.isArray(essItems) && essItems.length >= 5);
    assert.ok(essItems.every((it) => it.whyBadge === '[essential]'));
    // Missing essentials must come strictly before any alreadyInstalled essential
    let sawInstalled = false;
    for (const it of essItems) {
      if (it.alreadyInstalled) sawInstalled = true;
      else assert.equal(sawInstalled, false, `Missing essential ${it.id} appeared after an installed essential`);
    }

    const essText = execFileSync(
      process.execPath,
      [BIN_PATH, 'discover', 'essential', '--offline', '--no-desktop', '--no-pager', '--limit', 'all'],
      { env, encoding: 'utf8', timeout: 15000 }
    );
    assert.ok(essText.includes('[essential]'), 'CLI essential output must show [essential] badge');

    const fyJsonRaw = execFileSync(
      process.execPath,
      [BIN_PATH, 'discover', 'for-you', '--cwd', fakeRepo, '--json', '--offline', '--no-desktop', '--limit', 'all'],
      { env, encoding: 'utf8', timeout: 15000 }
    );
    const fyItems = JSON.parse(fyJsonRaw);
    assert.ok(Array.isArray(fyItems) && fyItems.length > 0);
    const pw = fyItems.find((it) => it.id === 'mcp-playwright');
    assert.ok(pw, 'for-you --cwd playwright repo must surface mcp-playwright');
    assert.equal(pw.whyBadge, '[repo: playwright]');
    const ra = fyItems.find((it) => it.id === 'lsp-rust-analyzer');
    assert.ok(ra, 'for-you --cwd rust repo must surface lsp-rust-analyzer');
    assert.equal(ra.whyBadge, '[repo: rust]');

    const fyText = execFileSync(
      process.execPath,
      [BIN_PATH, 'discover', 'for-you', '--cwd', fakeRepo, '--offline', '--no-desktop', '--no-pager', '--limit', 'all'],
      { env, encoding: 'utf8', timeout: 15000 }
    );
    assert.ok(fyText.includes('[repo: playwright]'), 'CLI for-you output must render [repo: playwright] badge');
  } finally {
    rmTemp(root);
  }
});

test('#709 tui: Essential and For You lenses render badges in master panel and Inspector across layouts', () => {
  const prevTheme = 'copper';
  const prevIcon = 'unicode';
  setTheme('copper');
  setIconMode('unicode');

  try {
    assert.ok(TAB_FILTERS.discover.some((f) => f.id === 'essential' && f.label === 'Essential'));
    assert.ok(TAB_FILTERS.discover.some((f) => f.id === 'for-you' && f.label === 'For You'));

    const reg = loadBundledRegistry();
    const harnesses = [{ id: 'claude', name: 'Claude Code', installed: true, commands: ['claude'] }];
    const catalog = buildDiscoverCatalog(
      { harnesses, desktopInfo: { apps: [], installed: [] }, ecosystem: { mcpServers: [], skills: [], lsps: [] } },
      { registry: reg, hostProbes: false, platform: 'linux', isWsl: false }
    );
    // Mark util-git installed so we verify missing essentials pin ahead of installed ones
    for (const it of catalog) {
      if (it.id === 'util-git') it.alreadyInstalled = true;
    }

    const repoSignals = detectWorkspaceRepoSignals(null, { repoFiles: ['playwright.config.ts'] });
    const state = createInitialTuiState({
      tab: 1,
      config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverLimitPerCategory: 0 },
      discoverLimit: 0,
      harnesses,
      discoverCatalog: catalog,
      repoSignals,
    });

    // 1. Essential lens
    state.tabFilter.discover = 'essential';
    const essList = getListForTab(state, 'discover');
    assert.ok(essList.length >= 5);
    assert.equal(essList[essList.length - 1].id, 'util-git', 'Installed essential util-git must sort after missing essentials');
    assert.equal(essList[0].alreadyInstalled, false);
    assert.equal(essList[0].whyBadge, '[essential]');

    const essFrame = stripAnsi(renderFrame(state, 120, 34, {}));
    assert.ok(essFrame.includes('Essential'), 'Rail must render Essential pill');
    assert.ok(essFrame.includes('For You'), 'Rail must render For You pill');
    assert.ok(essFrame.includes('[essential]'), 'Essential lens must render [essential] badge');
    assert.ok(essFrame.includes('Why'), 'Inspector must show Why row');

    // 2. For-You lens (full 120x34 + narrow 80x24 + ASCII)
    state.tabFilter.discover = 'for-you';
    state.selected[1] = 0;
    state.selectedKey[1] = null;
    const fyList = getListForTab(state, 'discover');
    assert.ok(fyList.some((it) => it.whyBadge === '[repo: playwright]'), 'For-You must include [repo: playwright]');
    assert.ok(fyList.some((it) => it.whyBadge === '[pairs: claude]'), 'For-You must include [pairs: claude]');
    assert.ok(fyList.some((it) => it.whyBadge === '[gap: secret scanner]'), 'For-You must include [gap: secret scanner]');

    const fyFrameWide = stripAnsi(renderFrame(state, 120, 34, {}));
    assert.ok(fyFrameWide.includes('[repo: playwright]'), 'Wide TUI frame must show [repo: playwright]');
    assert.ok(fyFrameWide.includes('[gap: secret scanner]'), 'Wide TUI frame must show [gap: secret scanner]');

    // Narrow viewport pill bar + ASCII mode
    setIconMode('ascii');
    const fyFrameNarrow = stripAnsi(renderFrame(state, 80, 24, {}));
    assert.ok(fyFrameNarrow.includes('For You'), 'Narrow pill bar must include For You');
    assert.ok(fyFrameNarrow.includes('[repo: playwright]'), 'Narrow TUI frame must show [repo: playwright]');

    // discoverHideInstalled still preserves pairsWith against installed catalog tools (e.g. util-git -> util-lazygit)
    state.discoverHideInstalled = true;
    const fyHideList = getListForTab(state, 'discover');
    const lazygit = fyHideList.find((it) => it.id === 'util-lazygit');
    assert.ok(lazygit && lazygit.whyBadge === '[pairs: util-git]', 'pairsWith must still match installed catalog utility when hide-installed is enabled');
  } finally {
    setTheme(prevTheme);
    setIconMode(prevIcon);
  }
});
