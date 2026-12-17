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
  validateSubCategory,
  validateRegistryPayload,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getActiveRegistry,
} from '../../src/registry.js';
import {
  SUB_CATEGORIES_BY_KIND,
  ALL_SUB_CATEGORIES,
  getSubCategoriesForKind,
  resolveSubCategoryKind,
  normalizeSubCategory,
  filterDiscoverBySubCategory,
  buildDiscoverCatalog,
} from '../../src/discover.js';
import { HARNESS_CATALOG } from '../../src/catalog.js';
import { IS_WSL } from '../../src/platform.js';
import { createInstallActions } from '../../src/tui/actions/install.js';
import { DEFAULT_CONFIG, normalizeConfig, getConfigSubactions, getConfigValueCompletions } from '../../src/config.js';
import { renderFrame, createInitialTuiState, getListForTab } from '../../src/tui.js';
import {
  SETTINGS_CATEGORIES,
  getSettingsRows,
  createSettingsModalState,
  handleSettingsModalKey,
} from '../../src/tui/settings.js';
import { generatePwshCompletion, generateBashCompletion, generateZshCompletion } from '../../src/cli/completion.js';
import { visibleLength, stripAnsi, setColorEnabled, setIconMode } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const REGISTRY_JSON_PATH = path.join(REPO_ROOT, 'catalog', 'registry.json');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const EXPECTED_ALLOWLIST = {
  apps: ['ai-ide', 'desktop', 'local-llm', 'terminal-editor'],
  utilities: [
    'ai-context',
    'search-files',
    'git-diff',
    'data-format',
    'dev-security',
    'orchestrators',
    'sandboxes',
    'observability',
    'routers',
    'code-intel',
    'guardrails',
    'memory',
    'browser-qa',
    'mux-shell',
  ],
  mcps: ['docs-search', 'browser-web', 'git-code', 'db-memory', 'cloud-ops', 'design-team'],
  skills: ['workflow', 'writing', 'frontend', 'backend', 'cloud', 'security', 'testing', 'ai'],
  lsps: ['web-js', 'python', 'systems', 'config-shell', 'other'],
  harnesses: ['cli-agent', 'multi-model', 'autonomous'],
};

function hasColorSgrCodes(line) {
  for (const m of line.matchAll(/\x1b\[([0-9;]*)m/g)) {
    const codes = m[1] ? m[1].split(';').map(Number) : [0];
    if (codes.some((n) => (n >= 30 && n <= 49) || (n >= 90 && n <= 109))) return true;
  }
  return false;
}

function buildFullDiscoverFixtureCatalog() {
  return buildDiscoverCatalog(
    {
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: h.id === 'claude' })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry: loadBundledRegistry(), includeInstalledHarnesses: true, includeUnsupportedPlatforms: true }
  );
}

test('#277 catalog: all 113+ registry entries and HARNESS_CATALOG validate against normalized subCategory allowlist while keeping fine-grained category', () => {
  for (const [type, expectedSlugs] of Object.entries(EXPECTED_ALLOWLIST)) {
    assert.deepEqual(
      REGISTRY_SUB_CATEGORIES[type].map((c) => c.slug),
      expectedSlugs,
      `REGISTRY_SUB_CATEGORIES.${type} must match canonical allowlist`
    );
    assert.deepEqual([...VALID_SUB_CATEGORIES[type]], expectedSlugs);
  }

  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const bundled = loadBundledRegistry();
  let totalCount = 0;

  for (const type of Object.keys(EXPECTED_ALLOWLIST)) {
    assert.equal(bundled[type].length, raw[type].length, `All ${type} entries must pass validation`);
    totalCount += bundled[type].length;
    for (let i = 0; i < raw[type].length; i++) {
      const rItem = raw[type][i];
      const bItem = bundled[type][i];
      assert.ok(
        VALID_SUB_CATEGORIES[type].has(rItem.subCategory),
        `${type}/${rItem.id} has invalid subCategory ${JSON.stringify(rItem.subCategory)}`
      );
      assert.equal(bItem.subCategory, rItem.subCategory);
      assert.ok(typeof bItem.category === 'string' && bItem.category.length > 0, `${type}/${bItem.id} must retain fine-grained category`);
      if (type === 'skills') {
        assert.equal(bItem.subCategory, bItem.skillCategory, `skills/${bItem.id} subCategory must match skillCategory`);
      }
    }
  }
  assert.ok(totalCount >= 113, `Expected >= 113 catalog entries, got ${totalCount}`);

  // Verify every built-in harness in HARNESS_CATALOG has a valid subCategory
  for (const h of HARNESS_CATALOG) {
    assert.ok(
      VALID_SUB_CATEGORIES.harnesses.has(h.subCategory),
      `HARNESS_CATALOG/${h.id} has invalid subCategory ${JSON.stringify(h.subCategory)}`
    );
  }

  // Spot-check fine-grained category labels are preserved alongside normalized subCategory
  const tokenade = bundled.utilities.find((u) => u.id === 'util-tokenade');
  assert.equal(tokenade.category, 'Token Optimizer');
  assert.equal(tokenade.subCategory, 'ai-context');
  const context7 = bundled.mcps.find((m) => m.id === 'mcp-context7');
  assert.equal(context7.category, 'Docs MCP');
  assert.equal(context7.subCategory, 'docs-search');
});

test('#277 registry: validateSubCategory and validateRegistryPayload reject invalid slugs/types and merge preserves bundled subCategory', () => {
  for (const bad of ['', ' ', 'AI-IDE', 'ai-ide ', 'unknown', 'all', '\x1b[31mai-ide\x1b[0m', '__proto__', 123, null, undefined, []]) {
    assert.equal(validateSubCategory(bad, 'apps'), null, `Expected null for ${JSON.stringify(bad)}`);
  }
  // Cross-type mismatch rejected
  assert.equal(validateSubCategory('ai-ide', 'mcps'), null);
  assert.equal(validateSubCategory('docs-search', 'apps'), null);
  assert.equal(validateSubCategory('python', 'utilities'), null);
  assert.equal(validateSubCategory('ai-ide', 'app'), 'ai-ide');
  assert.equal(validateSubCategory('cli-agent', 'cli'), 'cli-agent');

  const payload = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-09',
    apps: [
      { id: 'app-ok', name: 'OK App', subCategory: 'ai-ide' },
      { id: 'app-bad', name: 'Bad App', subCategory: 'docs-search' },
    ],
    mcps: [{ id: 'mcp-ok', name: 'OK MCP', subCategory: 'docs-search' }],
  });
  assert.equal(payload.apps[0].subCategory, 'ai-ide');
  assert.equal(payload.apps[1].subCategory, null);
  assert.equal(payload.mcps[0].subCategory, 'docs-search');

  // Remote cache merge preserves bundled subCategory when remote omits it
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-subcat-cache-'));
  try {
    const url = 'https://example.com/subcat-registry.json';
    assert.equal(
      writeCachedRemoteRegistry(
        {
          schemaVersion: 2,
          updatedAt: '2026-12-09',
          apps: [{ id: 'app-cursor', name: 'Cursor', description: 'Remote override without subCategory' }],
        },
        url,
        Date.now(),
        tmpDir
      ),
      true
    );
    const active = getActiveRegistry({ registryUrl: url, cacheDir: tmpDir });
    assert.equal(active.apps.find((a) => a.id === 'app-cursor').subCategory, 'ai-ide');
  } finally {
    rmTemp(tmpDir);
  }
});

test('#277 discover: normalizeSubCategory, resolveSubCategoryKind, filterDiscoverBySubCategory, and buildDiscoverCatalog cover all 6 types', () => {
  assert.equal(ALL_SUB_CATEGORIES.length, 40);
  assert.equal(getSubCategoriesForKind('all').length, 0);
  assert.equal(getSubCategoriesForKind('hot').length, 0);
  assert.equal(getSubCategoriesForKind('new').length, 0);
  assert.equal(getSubCategoriesForKind('app').length, 4);
  assert.equal(getSubCategoriesForKind('utility').length, 14);
  assert.equal(getSubCategoriesForKind('mcp').length, 6);
  assert.equal(getSubCategoriesForKind('skill').length, 8);
  assert.equal(getSubCategoriesForKind('lsp').length, 5);
  assert.equal(getSubCategoriesForKind('cli').length, 3);
  assert.equal(SUB_CATEGORIES_BY_KIND.app.length, 4);

  assert.equal(resolveSubCategoryKind('ai-ide'), 'app');
  assert.equal(resolveSubCategoryKind('ai-context'), 'utility');
  assert.equal(resolveSubCategoryKind('docs-search'), 'mcp');
  assert.equal(resolveSubCategoryKind('writing'), 'skill');
  assert.equal(resolveSubCategoryKind('python'), 'lsp');
  assert.equal(resolveSubCategoryKind('multi-model'), 'cli');
  assert.equal(resolveSubCategoryKind('nonexistent'), null);

  assert.equal(normalizeSubCategory('AI-IDE'), 'ai-ide');
  assert.equal(normalizeSubCategory('AI IDEs', 'app'), 'ai-ide');
  assert.equal(normalizeSubCategory('ai-ide', 'mcp'), null);
  assert.equal(normalizeSubCategory('all', 'app'), 'all');

  const catalog = buildFullDiscoverFixtureCatalog();
  for (const item of catalog) {
    assert.ok(item.subCategory, `${item.id} (${item.discoverKind}) must have subCategory`);
    assert.ok(item.subCategoryLabel, `${item.id} must have subCategoryLabel`);
    assert.ok(item.subCategoryShortLabel, `${item.id} must have subCategoryShortLabel`);
  }

  const aiIdes = filterDiscoverBySubCategory(catalog, 'ai-ide', 'app');
  assert.equal(aiIdes.length, 7);
  assert.ok(aiIdes.every((it) => it.discoverKind === 'app' && it.subCategory === 'ai-ide'));

  const pyLsps = filterDiscoverBySubCategory(catalog, 'python', 'lsp');
  assert.equal(pyLsps.length, 3);
  assert.ok(pyLsps.every((it) => it.discoverKind === 'lsp' && it.subCategory === 'python'));

  const multiCli = filterDiscoverBySubCategory(catalog, 'multi-model', 'cli');
  assert.ok(multiCli.length >= 4);
  assert.ok(multiCli.every((it) => (it.discoverKind === 'cli' || it.discoverKind === 'tui') && it.subCategory === 'multi-model'));
});

test('#277 tui: wide (>=128) accordion rail, narrow (<128) sub-pill bar, and group dividers across 60x18 / 80x24 / 140x34 with --ascii and NO_COLOR', () => {
  const catalog = buildFullDiscoverFixtureCatalog();
  const prevIcon = 'unicode';
  try {
    for (const colorEnabled of [true, false]) {
      for (const iconMode of ['unicode', 'ascii']) {
        setColorEnabled(colorEnabled);
        setIconMode(iconMode);

        // 1. Wide 140x34: Left Rail contextual accordion expands active type (`app`), collapses siblings, shows group dividers
        const wideState = createInitialTuiState({
          tab: 1,
          config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverCategoryBreakdown: true, discoverLimitPerCategory: 0 },
          discoverCatalog: catalog,
          discoverLimit: 0,
          discoverCategoryBreakdown: true,
          tabFilter: { installed: 'all', discover: 'app', doctor: 'all', ecosystem: 'all' },
        });
        const wideHit = {};
        const wideFrame = renderFrame(wideState, 140, 34, wideHit);
        const wideLines = wideFrame.split('\n');
        assert.equal(wideLines.length, 34);
        for (const l of wideLines) {
          assert.ok(visibleLength(l) <= 140, `140x34 overflow (${iconMode}, color=${colorEnabled}): ${visibleLength(l)}`);
          if (!colorEnabled) {
            assert.equal(hasColorSgrCodes(l), false, 'NO_COLOR frame must not emit ANSI color SGR codes');
          }
        }
        const widePlain = stripAnsi(wideFrame);
        if (iconMode === 'ascii') {
          assert.equal(/[\u2500-\u257f▾▸‹›]/.test(widePlain), false, 'ASCII mode must not emit Unicode box/accordion/arrow glyphs');
          assert.ok(widePlain.includes('v ') && widePlain.includes('> '), 'ASCII accordion must use v / > chevrons');
          assert.ok(widePlain.includes('-- AI IDEs (7) --'), 'ASCII group divider must use -- dashes');
        } else {
          assert.ok(widePlain.includes('▾ ') && widePlain.includes('▸ '), 'Unicode accordion must use ▾ / ▸ chevrons');
          assert.ok(widePlain.includes('── AI IDEs (7) ──'), 'Unicode group divider must render ── AI IDEs (7) ──');
        }
        // Only active type (`app`) expands its 4 sub-categories; sibling types stay collapsed
        assert.equal(wideHit.subCategoryPills.length, 4);
        assert.ok(wideHit.subCategoryPills.every((p) => p.typeId === 'app'));
        assert.ok(wideHit.subCategoryPills.some((p) => p.categoryId === 'ai-ide'));
        assert.ok(wideHit.subCategoryPills.some((p) => p.categoryId === 'terminal-editor'));
        // Divider rows are skipped in hitMap.rows (first item is below first divider!)
        assert.ok(wideHit.rows.length > 0 && wideHit.rows[0].idx === 0);

        // Selecting a specific sub-category filters items and hides group dividers
        const wideFilteredState = createInitialTuiState({
          tab: 1,
          config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverCategoryBreakdown: true, discoverLimitPerCategory: 0 },
          discoverCatalog: catalog,
          discoverLimit: 0,
          discoverCategoryBreakdown: true,
          tabFilter: { installed: 'all', discover: 'app', doctor: 'all', ecosystem: 'all' },
          discoverSubCategory: 'local-llm',
        });
        const filteredItems = getListForTab(wideFilteredState, 'discover');
        assert.equal(filteredItems.length, 4);
        assert.ok(filteredItems.every((it) => it.subCategory === 'local-llm'));
        const wideFilteredPlain = stripAnsi(renderFrame(wideFilteredState, 140, 34, {}));
        assert.equal(wideFilteredPlain.includes('AI IDEs ('), false, 'Specific sub-category view must hide All-slice group dividers');

        // 2. Narrow 80x24 and 60x18: windowed horizontal sub-pill row on Row 5 with ‹/› (ASCII </>)
        for (const [cols, rows] of [[80, 24], [60, 18]]) {
          const narrowState = createInitialTuiState({
            tab: 1,
            config: { ...DEFAULT_CONFIG, viewMode: 'simple', discoverCategoryBreakdown: true, discoverLimitPerCategory: 0 },
            discoverCatalog: catalog,
            discoverLimit: 0,
            discoverCategoryBreakdown: true,
            tabFilter: { installed: 'all', discover: 'mcp', doctor: 'all', ecosystem: 'all' },
          });
          const narrowHit = {};
          const narrowFrame = renderFrame(narrowState, cols, rows, narrowHit);
          const narrowLines = narrowFrame.split('\n');
          assert.equal(narrowLines.length, rows);
          for (const l of narrowLines) {
            assert.ok(visibleLength(l) <= cols, `${cols}x${rows} overflow (${iconMode}, color=${colorEnabled}): ${visibleLength(l)}`);
            if (!colorEnabled) {
              assert.equal(hasColorSgrCodes(l), false, `NO_COLOR ${cols}x${rows} must not emit ANSI color SGR codes`);
            }
          }
          const narrowPlain = stripAnsi(narrowFrame);
          if (iconMode === 'ascii') {
            assert.equal(/[\u2500-\u257f▾▸‹›]/.test(narrowPlain), false, `ASCII ${cols}x${rows} must not leak Unicode glyphs`);
          }
          assert.ok(narrowHit.subCategoryPills.length >= 2, `${cols}x${rows} narrow Discover MCP must render Row 5 sub-pills`);
          assert.ok(narrowHit.subCategoryPills.every((p) => p.row === 5 && p.typeId === 'mcp'));
          // 6 MCP sub-categories + All overflow at 60x18 (and 80x24), showing right arrow
          if (cols === 60) {
            assert.ok(
              narrowHit.subCategoryArrows.some((a) => a.dir === 'right' && a.row === 5),
              '60x18 narrow MCP sub-pill row must expose right overflow arrow'
            );
            const row5 = stripAnsi(narrowLines[4]);
            assert.ok(row5.includes(iconMode === 'ascii' ? '>' : '›'), 'Row 5 must display overflow arrow glyph');
          }
        }
      }
    }
  } finally {
    setColorEnabled(true);
    setIconMode(prevIcon);
  }
});

test('#277 tui: Inspector preserves fine-grained category label and discoverCategoryBreakdown=false hides accordion, sub-pills, and dividers', () => {
  const catalog = buildFullDiscoverFixtureCatalog();
  setColorEnabled(false);
  setIconMode('ascii');
  try {
    // Inspector preserves the fine-grained category (`Skill Manager`) of the first AI/Context utility
    // (HM Core utilities sort first since v2.10.0, so skills CLI leads the list ahead of util-tokenade)
    const utilState = createInitialTuiState({
      tab: 1,
      config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverCategoryBreakdown: true, discoverLimitPerCategory: 0 },
      discoverCatalog: catalog,
      discoverLimit: 0,
      discoverCategoryBreakdown: true,
      tabFilter: { installed: 'all', discover: 'utility', doctor: 'all', ecosystem: 'all' },
      discoverSubCategory: 'ai-context',
    });
    const utilPlain = stripAnsi(renderFrame(utilState, 120, 34, {}));
    assert.match(utilPlain, /Category\s+Skill Manager/, 'Inspector must display fine-grained category label');

    // Breakdown OFF in Wide 120x34: no accordion sub-rows, no chevrons, no group dividers
    const offWideState = createInitialTuiState({
      tab: 1,
      config: { ...DEFAULT_CONFIG, viewMode: 'full', discoverCategoryBreakdown: false, discoverLimitPerCategory: 0 },
      discoverCatalog: catalog,
      discoverLimit: 0,
      discoverCategoryBreakdown: false,
      tabFilter: { installed: 'all', discover: 'app', doctor: 'all', ecosystem: 'all' },
    });
    const offWideHit = {};
    const offWidePlain = stripAnsi(renderFrame(offWideState, 120, 34, offWideHit));
    assert.deepEqual(offWideHit.subCategoryPills, []);
    assert.equal(offWidePlain.includes('-- AI IDEs ('), false, 'Breakdown OFF must not render group dividers');

    // Breakdown OFF in Narrow 80x24: no Row 5 sub-pill bar
    const offNarrowHit = {};
    renderFrame(offWideState, 80, 24, offNarrowHit);
    assert.deepEqual(offNarrowHit.subCategoryPills, []);
  } finally {
    setColorEnabled(true);
    setIconMode('unicode');
  }
});

test('#277 preferences & config: discoverCategoryBreakdown defaults to true, normalizes strictly, and toggles in TUI Preferences', () => {
  assert.equal(DEFAULT_CONFIG.discoverCategoryBreakdown, true);
  assert.equal(normalizeConfig({}).discoverCategoryBreakdown, true);
  assert.equal(normalizeConfig({ discoverCategoryBreakdown: false }).discoverCategoryBreakdown, false);
  assert.equal(normalizeConfig({ discoverCategoryBreakdown: 'nope' }).discoverCategoryBreakdown, true);

  assert.ok(getConfigSubactions().includes('discover-categories'));
  assert.deepEqual(getConfigValueCompletions('discover-categories'), ['on', 'off']);

  const sm = createSettingsModalState({ ...DEFAULT_CONFIG });
  const rows = getSettingsRows(sm, 'Copper Slate');
  const rowIdx = rows.findIndex((r) => r.key === 'discoverCategoryBreakdown');
  assert.ok(rowIdx >= 0, 'TUI Preferences must include discoverCategoryBreakdown row');
  assert.equal(rows[rowIdx].displayValue, 'ON');

  let savedPatch = null;
  sm.categoryIdx = SETTINGS_CATEGORIES.findIndex((cat) => cat.id === 'advanced');
  const advRows = rows.filter((r) => r.categoryId === 'advanced');
  sm.selected = advRows.findIndex((r) => r.key === 'discoverCategoryBreakdown');
  handleSettingsModalKey(sm, ' ', { name: 'space' }, {
    onSavePatch: (patch) => {
      savedPatch = patch;
    },
    onNotice: () => {},
  });
  assert.deepEqual(savedPatch, { discoverCategoryBreakdown: false });
  assert.equal(sm.configSnapshot.discoverCategoryBreakdown, false);
});

test('#277 cli: hm config discover-categories <on|off>, hm discover --category <slug> across all types, and shell completions', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-subcat-cli-'));
  try {
    const cfgDir = path.join(tmpHome, 'config');
    const localAppData = path.join(tmpHome, 'localappdata');
    const appData = path.join(tmpHome, 'appdata');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });
    fs.mkdirSync(appData, { recursive: true });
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
      APPDATA: appData,
      LOCALAPPDATA: localAppData,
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

    // 1. hm config discover-categories off / on
    const offJson = JSON.parse(runHm(['config', 'discover-categories', 'off', '--json']));
    assert.equal(offJson.ok, true);
    assert.equal(offJson.key, 'discoverCategoryBreakdown');
    assert.equal(offJson.value, false);
    const showAfterOff = runHm(['config']);
    assert.match(showAfterOff, /discoverCategoryBreakdown:\s+off/);

    const onJson = JSON.parse(runHm(['config', 'discover-categories', 'on', '--json']));
    assert.equal(onJson.value, true);

    let badCfgStatus = 0;
    try {
      runHm(['config', 'discover-categories', 'maybe']);
    } catch (err) {
      badCfgStatus = err.status;
    }
    assert.equal(badCfgStatus, 2, 'Invalid discover-categories value must exit 2');

    // 2. hm discover --category <slug> across multiple catalog types
    const appItems = JSON.parse(runHm(['discover', 'apps', '--category', 'ai-ide', '--json']));
    // Bundled desktop apps declare no `wsl` platform, so Discover correctly lists none of them inside WSL
    if (!IS_WSL) assert.ok(appItems.length >= 6);
    assert.ok(appItems.every((it) => it.discoverKind === 'app' && it.subCategory === 'ai-ide'));

    // Unscoped --category automatically infers type
    const inferredMcp = JSON.parse(runHm(['discover', '--category', 'docs-search', '--json']));
    assert.ok(inferredMcp.length >= 3);
    assert.ok(inferredMcp.every((it) => it.discoverKind === 'mcp' && it.subCategory === 'docs-search'));
    assert.ok(inferredMcp.some((it) => it.id === 'mcp-context7'));

    const utilItems = JSON.parse(runHm(['discover', 'utils', '--category', 'ai-context', '--json']));
    assert.ok(utilItems.length >= 5);
    assert.ok(utilItems.every((it) => it.discoverKind === 'utility' && it.subCategory === 'ai-context'));

    const lspItems = JSON.parse(runHm(['discover', 'lsp', '--category', 'python', '--json']));
    assert.equal(lspItems.length, 3);
    assert.ok(lspItems.every((it) => it.discoverKind === 'lsp' && it.subCategory === 'python'));

    // Mismatched type + category exits with code 2
    let mismatchStatus = 0;
    try {
      runHm(['discover', 'mcp', '--category', 'ai-ide']);
    } catch (err) {
      mismatchStatus = err.status;
    }
    assert.equal(mismatchStatus, 2, 'Mismatched kind and --category must exit 2');

    // 3. Shell completions include discover-categories and cross-type --category slugs
    for (const script of [generatePwshCompletion(), generateBashCompletion(), generateZshCompletion()]) {
      assert.ok(script.includes('discover-categories'), 'Completion script must include discover-categories');
      for (const slug of ['ai-ide', 'ai-context', 'docs-search', 'writing', 'python', 'cli-agent']) {
        assert.ok(script.includes(slug), `Completion script must include --category slug "${slug}"`);
      }
    }
  } finally {
    rmTemp(tmpHome);
  }
});

test('#277 registry: the disk cache keeps subCategory for a remote-only entry of every type', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-subcat-cache-'));
  try {
    const url = 'https://example.com/subcat-remote-only.json';
    const remoteOnly = {
      apps: { id: 'app-remote-only', subCategory: 'ai-ide' },
      utilities: { id: 'util-remote-only', subCategory: 'git-diff' },
      mcps: { id: 'mcp-remote-only', subCategory: 'docs-search' },
      skills: { id: 'skill-remote-only', subCategory: 'writing' },
      lsps: { id: 'lsp-remote-only', subCategory: 'python' },
      harnesses: { id: 'remote-only-cli', subCategory: 'autonomous' },
    };
    const payload = { schemaVersion: 2, updatedAt: '2026-12-09' };
    for (const [type, entry] of Object.entries(remoteOnly)) {
      payload[type] = [{ ...entry, name: entry.id, description: 'Remote-only entry' }];
    }
    assert.equal(writeCachedRemoteRegistry(payload, url, Date.now(), tmpDir), true);
    const cached = readCachedRemoteRegistry(url, tmpDir);
    for (const [type, entry] of Object.entries(remoteOnly)) {
      const found = cached?.data?.[type]?.find((it) => it.id === entry.id);
      assert.equal(found?.subCategory, entry.subCategory, `${type} cache record must keep subCategory`);
    }
  } finally {
    rmTemp(tmpDir);
  }
});

test('#277 discover: unscoped `design` keeps the frontend skill alias and built-in harnesses take the registry sub-category', () => {
  assert.equal(normalizeSubCategory('design'), 'frontend');
  assert.equal(normalizeSubCategory('design', 'mcp'), 'design-team');
  assert.equal(normalizeSubCategory('design-team'), 'design-team');

  const bundled = loadBundledRegistry();
  const registry = {
    ...bundled,
    harnesses: bundled.harnesses.map((h) => (h.id === 'grok' ? { ...h, subCategory: 'autonomous' } : h)),
  };
  const catalog = buildDiscoverCatalog(
    {
      harnesses: HARNESS_CATALOG.map((h) => ({ ...h, installed: false })),
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry, includeInstalledHarnesses: true, includeUnsupportedPlatforms: true }
  );
  assert.equal(catalog.find((it) => it.id === 'grok')?.subCategory, 'autonomous');
});

test('#277 tui: an install shortcut that opens Discover clears the active sub-category', () => {
  const state = {
    filter: '',
    filtering: true,
    tabFilter: { discover: 'lsp' },
    discoverSubCategory: 'systems',
    discoverSkillCategory: 'writing',
    subCategoryScroll: 2,
    skillCategoryScroll: 1,
  };
  const switched = [];
  const actions = { switchToTab: (tab, filter) => switched.push([tab, filter]) };
  const { jumpToDiscoverForInstall } = createInstallActions({ state, runtime: {}, services: {}, core: {}, actions });
  jumpToDiscoverForInstall('lsp', 'pyright');
  assert.equal(state.filter, 'pyright');
  assert.equal(state.discoverSubCategory, 'all');
  assert.equal(state.discoverSkillCategory, 'all');
  assert.equal(state.subCategoryScroll, null);
  assert.deepEqual(switched, [['discover', 'lsp']]);
});
