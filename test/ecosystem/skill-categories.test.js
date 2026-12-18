import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { renderFrame, createInitialTuiState, getListForTab } from '../../src/tui.js';
import { visibleLength, stripAnsi, setColorEnabled, setIconMode } from '../../src/ansi.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

import {
  SKILL_CATEGORIES,
  VALID_SKILL_CATEGORIES,
  validateSkillCategory,
  validateRegistryPayload,
  loadBundledRegistry,
  writeCachedRemoteRegistry,
  readCachedRemoteRegistry,
  getActiveRegistry,
  resolveRegistryInstallAction,
} from '../../src/registry.js';
import {
  SKILL_CATEGORIES as DISCOVER_SKILL_CATEGORIES,
  VALID_SKILL_CATEGORIES as DISCOVER_VALID_SKILL_CATEGORIES,
  normalizeSkillCategory,
  filterDiscoverBySkillCategory,
  buildDiscoverCatalog,
} from '../../src/discover.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REGISTRY_JSON_PATH = path.resolve(__dirname, '..', '..', 'catalog', 'registry.json');

const EXPECTED_SLUGS = [
  'workflow',
  'writing',
  'frontend',
  'backend',
  'cloud',
  'security',
  'testing',
  'ai',
];

test('catalog: SKILL_CATEGORIES and VALID_SKILL_CATEGORIES expose the 8 canonical categories from both registry and discover', () => {
  assert.equal(SKILL_CATEGORIES.length, 8);
  assert.deepEqual(
    SKILL_CATEGORIES.map((c) => c.slug),
    EXPECTED_SLUGS
  );
  assert.equal(VALID_SKILL_CATEGORIES.size, 8);
  for (const slug of EXPECTED_SLUGS) {
    assert.ok(VALID_SKILL_CATEGORIES.has(slug), `Missing slug ${slug}`);
  }
  assert.strictEqual(DISCOVER_SKILL_CATEGORIES, SKILL_CATEGORIES);
  assert.strictEqual(DISCOVER_VALID_SKILL_CATEGORIES, VALID_SKILL_CATEGORIES);
});

test('catalog: all 33 skills in catalog/registry.json have valid skillCategory, required fields, and >= 2 skills per category', () => {
  const raw = JSON.parse(fs.readFileSync(REGISTRY_JSON_PATH, 'utf8'));
  const bundled = loadBundledRegistry();

  assert.equal(raw.skills.length, 33, `Expected 33 skills in catalog/registry.json, got ${raw.skills.length}`);
  assert.equal(bundled.skills.length, 33, `Expected all 33 skills to pass validation, got ${bundled.skills.length}`);

  const seenIds = new Set();
  const countsByCategory = new Map(EXPECTED_SLUGS.map((slug) => [slug, 0]));

  for (const sk of bundled.skills) {
    assert.ok(sk.id && !seenIds.has(sk.id), `Duplicate or missing skill id: ${sk.id}`);
    seenIds.add(sk.id);
    assert.ok(sk.name && sk.vendor && sk.category && sk.description, `${sk.id} missing core metadata`);
    assert.ok(
      typeof sk.homepage === 'string' && sk.homepage.startsWith('https://'),
      `${sk.id} must have a valid https:// homepage`
    );
    assert.ok(Number.isFinite(sk.popularRank) && sk.popularRank > 0, `${sk.id} must have a valid popularRank`);
    assert.ok(Array.isArray(sk.worksWith) && sk.worksWith.length > 0, `${sk.id} must have non-empty worksWith`);
    assert.ok(
      VALID_SKILL_CATEGORIES.has(sk.skillCategory),
      `${sk.id} has invalid skillCategory: ${JSON.stringify(sk.skillCategory)}`
    );

    const installAct = resolveRegistryInstallAction(sk, 'skill');
    assert.ok(installAct?.cmd && Array.isArray(installAct.args) && installAct.args.length > 0 && installAct.label,
      `${sk.id} must resolve to a runnable install action`
    );

    countsByCategory.set(sk.skillCategory, countsByCategory.get(sk.skillCategory) + 1);
  }

  for (const slug of EXPECTED_SLUGS) {
    const count = countsByCategory.get(slug);
    assert.ok(count >= 2, `Category "${slug}" must have >= 2 skills, got ${count}`);
  }

  // Spot-check required curated writing entries
  for (const id of ['skill-elements-of-style', 'skill-crafting-readmes', 'skill-humanizer', 'skill-avoid-ai-writing']) {
    const item = bundled.skills.find((s) => s.id === id);
    assert.ok(item, `Expected ${id} in bundled registry`);
    assert.equal(item.skillCategory, 'writing', `${id} must be in writing category`);
  }
  const elements = bundled.skills.find((s) => s.id === 'skill-elements-of-style');
  assert.equal(elements.skillRepo, 'obra/the-elements-of-style');
  assert.ok(elements.skillIds.includes('writing-clearly-and-concisely'));
});

test('#575: Discover installs only Vitest from its multi-skill repository on every supported platform', () => {
  const registry = loadBundledRegistry();
  const homepage = 'https://github.com/antfu/skills';
  const environments = [
    { platform: 'win32', isWsl: false },
    { platform: 'darwin', isWsl: false },
    { platform: 'linux', isWsl: false },
    { platform: 'linux', isWsl: true },
  ];
  for (const env of environments) {
    const catalog = buildDiscoverCatalog({}, { registry, hostProbes: false, ...env });
    const vitest = catalog.find((item) => item.id === 'skill-vitest');
    assert.ok(vitest, `Missing Vitest on ${env.isWsl ? 'WSL' : env.platform}`);
    assert.equal(vitest.homepage, homepage);
    assert.deepEqual(vitest.skillIds, ['vitest']);
    assert.equal(vitest.defaultInstall.cmd, 'npx');
    assert.deepEqual(vitest.defaultInstall.args, [
      '--yes', '--package=skills', 'skills', 'add', homepage, '--skill', 'vitest', '-g', '-y',
    ]);
  }
});

test('registry: validateRegistryPayload accepts valid skillCategory and rejects invalid slugs/types', () => {
  const validPayload = validateRegistryPayload({
    schemaVersion: 2,
    updatedAt: '2026-12-07',
    skills: [
      ...EXPECTED_SLUGS.map((slug, i) => ({
        id: `skill-valid-${slug}`,
        name: `Valid ${slug}`,
        skillCategory: slug,
        popularRank: i + 1,
      })),
      {
        id: 'skill-omitted',
        name: 'Omitted Category',
      },
    ],
  });

  assert.ok(validPayload);
  for (const slug of EXPECTED_SLUGS) {
    const entry = validPayload.skills.find((s) => s.id === `skill-valid-${slug}`);
    assert.equal(entry.skillCategory, slug);
  }
  assert.equal(validPayload.skills.find((s) => s.id === 'skill-omitted').skillCategory, null);

  const invalidCases = [
    { id: 'bad-unknown', skillCategory: 'unknown' },
    { id: 'bad-uppercase', skillCategory: 'Writing' },
    { id: 'bad-whitespace', skillCategory: ' writing ' },
    { id: 'bad-empty', skillCategory: '' },
    { id: 'bad-all', skillCategory: 'all' },
    { id: 'bad-ansi', skillCategory: '\x1b[31mwriting\x1b[0m' },
    { id: 'bad-number', skillCategory: 42 },
    { id: 'bad-array', skillCategory: ['writing'] },
    { id: 'bad-object', skillCategory: { slug: 'writing' } },
    { id: 'bad-bool', skillCategory: true },
    { id: 'bad-proto', skillCategory: '__proto__' },
    { id: 'bad-ctor', skillCategory: 'constructor' },
  ];

  const rejectedPayload = validateRegistryPayload({
    schemaVersion: 2,
    skills: invalidCases.map((tc) => ({
      id: tc.id,
      name: tc.id,
      skillCategory: tc.skillCategory,
    })),
  });

  assert.ok(rejectedPayload);
  for (const tc of invalidCases) {
    assert.equal(validateSkillCategory(tc.skillCategory), null);
    const entry = rejectedPayload.skills.find((s) => s.id === tc.id);
    assert.ok(entry, `Entry ${tc.id} should remain with stripped invalid skillCategory`);
    assert.equal(entry.skillCategory, null, `Invalid skillCategory for ${tc.id} must be rejected to null`);
  }
});

test('registry: remote cache write/read and bundled merge preserve skillCategory metadata', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-skillcat-cache-'));
  try {
    const url = 'https://example.com/skill-cat-registry.json';
    const remotePayload = {
      schemaVersion: 2,
      updatedAt: '2026-12-07',
      skills: [
        {
          id: 'skill-humanizer',
          name: 'Humanizer',
          description: 'Remote override without skillCategory should inherit bundled skillCategory',
        },
        {
          id: 'skill-remote-new',
          name: 'Remote Testing Skill',
          skillCategory: 'testing',
          skillRepo: 'example/remote-testing-skill',
          worksWith: ['skills-agents'],
        },
      ],
    };

    assert.equal(writeCachedRemoteRegistry(remotePayload, url, Date.now(), tmpDir), true);

    const cached = readCachedRemoteRegistry(url, tmpDir);
    assert.ok(cached?.data);
    assert.equal(cached.data.skills.find((s) => s.id === 'skill-remote-new').skillCategory, 'testing');
    assert.equal(cached.data.skills.find((s) => s.id === 'skill-humanizer').skillCategory, null);

    const active = getActiveRegistry({ registryUrl: url, cacheDir: tmpDir });
    assert.equal(
      active.skills.find((s) => s.id === 'skill-humanizer').skillCategory,
      'writing',
      'Bundled skillCategory must be preserved when remote entry omits it'
    );
    assert.equal(
      active.skills.find((s) => s.id === 'skill-remote-new').skillCategory,
      'testing',
      'Remote skillCategory must be preserved through cache and merge'
    );
  } finally {
    rmTemp(tmpDir);
  }
});

test('discover: normalizeSkillCategory handles exact slugs, case-insensitive labels/aliases, all, and unknown values', () => {
  for (const cat of SKILL_CATEGORIES) {
    assert.equal(normalizeSkillCategory(cat.slug), cat.slug);
    assert.equal(normalizeSkillCategory(cat.slug.toUpperCase()), cat.slug);
    assert.equal(normalizeSkillCategory(`  ${cat.label}  `), cat.slug);
    assert.equal(normalizeSkillCategory(cat.label.toLowerCase()), cat.slug);
    assert.equal(normalizeSkillCategory(cat.shortLabel), cat.slug);
    assert.equal(normalizeSkillCategory(cat.shortLabel.toUpperCase()), cat.slug);
  }

  assert.equal(normalizeSkillCategory('all'), 'all');
  assert.equal(normalizeSkillCategory('  ALL  '), 'all');
  assert.equal(normalizeSkillCategory('docs'), 'writing');
  assert.equal(normalizeSkillCategory('QA'), 'testing');
  assert.equal(normalizeSkillCategory('DevOps'), 'cloud');
  assert.equal(normalizeSkillCategory('AppSec'), 'security');

  for (const bad of ['', '   ', 'unknown', 'bogus-cat', 'constructor', '__proto__', null, undefined, 123, {}, []]) {
    assert.equal(normalizeSkillCategory(bad), null, `Expected null for ${JSON.stringify(bad)}`);
  }
});

test('discover: filterDiscoverBySkillCategory filters by exact/case-insensitive category, supports all, and returns [] for unknown', () => {
  const items = [
    { id: 'mcp-context7', discoverKind: 'mcp', name: 'Context7 MCP' },
    { id: 'skill-a', discoverKind: 'skill', skillCategory: 'writing', name: 'Skill A' },
    { id: 'skill-b', discoverKind: 'skill', skillCategory: 'testing', name: 'Skill B' },
    { id: 'skill-c', discoverKind: 'skill', skillCategory: 'writing', name: 'Skill C' },
    { id: 'skill-d', discoverKind: 'skill', skillCategory: null, name: 'Skill D' },
  ];

  assert.deepEqual(
    filterDiscoverBySkillCategory(items, 'writing').map((i) => i.id),
    ['skill-a', 'skill-c']
  );
  assert.deepEqual(
    filterDiscoverBySkillCategory(items, 'WRITING').map((i) => i.id),
    ['skill-a', 'skill-c']
  );
  assert.deepEqual(
    filterDiscoverBySkillCategory(items, 'Testing & QA').map((i) => i.id),
    ['skill-b']
  );
  assert.equal(filterDiscoverBySkillCategory(items, 'all').length, items.length);
  assert.equal(filterDiscoverBySkillCategory(items, 'ALL').length, items.length);
  assert.equal(filterDiscoverBySkillCategory(items, null).length, items.length);
  assert.equal(filterDiscoverBySkillCategory(items, '').length, items.length);
  assert.deepEqual(filterDiscoverBySkillCategory(items, 'nonexistent'), []);
  assert.deepEqual(filterDiscoverBySkillCategory(null, 'writing'), []);
});

test('discover: buildDiscoverCatalog attaches skillCategory and skillCategoryLabel to Discover skill items', () => {
  const catalog = buildDiscoverCatalog(
    {
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry: loadBundledRegistry() }
  );

  const skills = catalog.filter((it) => it.discoverKind === 'skill');
  assert.equal(skills.length, 33);

  const labelBySlug = new Map(SKILL_CATEGORIES.map((c) => [c.slug, c.label]));
  for (const sk of skills) {
    assert.ok(VALID_SKILL_CATEGORIES.has(sk.skillCategory), `${sk.id} missing valid skillCategory`);
    assert.equal(sk.skillCategoryLabel, labelBySlug.get(sk.skillCategory));
    assert.ok(typeof sk.skillCategoryShortLabel === 'string' && sk.skillCategoryShortLabel.length > 0);
  }

  const writingSkills = filterDiscoverBySkillCategory(catalog, 'writing');
  assert.ok(writingSkills.length >= 4);
  assert.ok(writingSkills.some((s) => s.id === 'skill-elements-of-style'));
  assert.ok(writingSkills.every((s) => s.discoverKind === 'skill' && s.skillCategory === 'writing'));
});

test('#90 tui: contextual 1-row Skill Sub-Filter Pill Bar renders ONLY on Discover -> Skills and filters cleanly', () => {
  const catalog = buildDiscoverCatalog(
    {
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
      desktopInfo: { installed: [] },
      ecosystem: { mcpServers: [], skills: [], lsps: [] },
    },
    { registry: loadBundledRegistry() }
  );

  setColorEnabled(false);
  setIconMode('ascii');

  // Wide (>=100 cols): contextual accordion in Left Rail expands Skills sub-categories
  const skillState = createInitialTuiState({
    tab: 1,
    discoverCatalog: catalog,
    discoverLimit: 0,
    tabFilter: { installed: 'all', discover: 'skill', doctor: 'all', ecosystem: 'all' },
    discoverSkillCategory: 'writing',
  });
  const hitSkill = {};
  const frameSkill = renderFrame(skillState, 128, 28, hitSkill);
  for (const line of frameSkill.split('\n')) {
    assert.ok(visibleLength(line) <= 128, `Discover Skills frame overflowed 128: ${visibleLength(line)}`);
  }
  assert.ok(Array.isArray(hitSkill.skillCategoryPills) && hitSkill.skillCategoryPills.length >= 4);
  assert.ok(hitSkill.skillCategoryPills.some((p) => p.categoryId === 'writing'));

  // Narrow (<100 cols): windowed horizontal sub-pill row renders on Row 5
  const hitSkillNarrow = {};
  const frameSkillNarrow = renderFrame(skillState, 88, 24, hitSkillNarrow);
  for (const line of frameSkillNarrow.split('\n')) {
    assert.ok(visibleLength(line) <= 88, `Narrow Discover Skills frame overflowed 88: ${visibleLength(line)}`);
  }
  assert.ok(Array.isArray(hitSkillNarrow.skillCategoryPills) && hitSkillNarrow.skillCategoryPills.length >= 2);
  assert.ok(hitSkillNarrow.skillCategoryPills.every((p) => p.row === 5));
  assert.ok(hitSkillNarrow.skillCategoryPills.some((p) => p.categoryId === 'writing'));

  const filteredList = getListForTab(skillState, 'discover');
  assert.ok(filteredList.length >= 4);
  assert.ok(filteredList.every((it) => it.discoverKind === 'skill' && it.skillCategory === 'writing'));
  const plainSkill = stripAnsi(frameSkill);
  assert.ok(plainSkill.includes('Writing') && plainSkill.includes('5'));
  // #754: `c` left the <= 5-item footer; Help and the Discover Command Palette list it.
  assert.ok(!plainSkill.includes('[c] category'));
  assert.ok(
    buildCommandPaletteItems(skillState, {}).some((it) => it.hint === 'c' && /Sub-Category/.test(it.label)),
    'Discover palette lists c (Cycle Sub-Category)'
  );

  // When Discover filter is 'mcp', skillCategoryPills is empty while MCP subCategoryPills expands
  const mcpState = createInitialTuiState({
    tab: 1,
    discoverCatalog: catalog,
    tabFilter: { installed: 'all', discover: 'mcp', doctor: 'all', ecosystem: 'all' },
  });
  const hitMcp = {};
  renderFrame(mcpState, 128, 28, hitMcp);
  assert.deepEqual(hitMcp.skillCategoryPills, []);
  assert.ok(Array.isArray(hitMcp.subCategoryPills) && hitMcp.subCategoryPills.length >= 4);
});

test('#90 cli: hm discover skills --category writing [--json] filters skills and rejects invalid category with exit code 2', () => {
  const tmpHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cat-cli-'));
  try {
    const cfgDir = path.join(tmpHome, 'config');
    const localAppData = path.join(tmpHome, 'localappdata');
    const appData = path.join(tmpHome, 'appdata');
    fs.mkdirSync(cfgDir, { recursive: true });
    fs.mkdirSync(localAppData, { recursive: true });
    fs.mkdirSync(appData, { recursive: true });
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({ detectDesktopApps: false, discoverLimitPerCategory: 10, registryUrl: 'https://127.0.0.1:1/catalog/registry.json' }),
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
    const jsonOut = execFileSync(process.execPath, [BIN_PATH, 'discover', 'skills', '--category', 'writing', '--json'], {
      cwd: tmpHome,
      env,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const parsed = JSON.parse(jsonOut);
    assert.ok(Array.isArray(parsed) && parsed.length >= 4);
    assert.ok(parsed.every((it) => it.discoverKind === 'skill' && it.skillCategory === 'writing'));
    assert.ok(parsed.some((it) => it.id === 'skill-elements-of-style'));

    let badStatus = 0;
    try {
      execFileSync(process.execPath, [BIN_PATH, 'discover', 'skills', '--category', 'not-a-category'], {
        cwd: tmpHome,
        env,
        encoding: 'utf8',
        stdio: ['ignore', 'pipe', 'pipe'],
      });
    } catch (err) {
      badStatus = err.status;
    }
    assert.equal(badStatus, 2, 'Invalid --category must exit with POSIX usage error code 2');
  } finally {
    rmTemp(tmpHome);
  }
});
