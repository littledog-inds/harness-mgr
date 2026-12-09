import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, IS_WSL } from './platform.js';
import { HARNESS_CATALOG, SUB_CATEGORIES_BY_KIND, ALL_SUB_CATEGORIES } from './catalog.js';
import {
  REGISTRY_SUB_CATEGORIES,
  SKILL_CATEGORIES,
  VALID_PLATFORMS,
  VALID_SKILL_CATEGORIES,
  VALID_SUB_CATEGORIES,
  formatStarVelocity,
  getActiveRegistry,
  isRecentlyAdded,
  isStaleEntry,
  isTrendingEntry,
  resolveHomebrewExecutable,
  resolveRegistryInstallAction,
  validatePlatforms,
  validateSubCategory,
} from './registry.js';

export {
  REGISTRY_SUB_CATEGORIES,
  SKILL_CATEGORIES,
  SUB_CATEGORIES_BY_KIND,
  ALL_SUB_CATEGORIES,
  VALID_PLATFORMS,
  VALID_SKILL_CATEGORIES,
  VALID_SUB_CATEGORIES,
};

/** @type {Map<string, Map<string, { slug: string, label: string, shortLabel: string }>>} */
const SUB_CATEGORY_META_BY_KIND = new Map();
for (const [kind, list] of Object.entries(SUB_CATEGORIES_BY_KIND)) {
  const bySlug = new Map();
  for (const item of list) bySlug.set(item.slug, item);
  SUB_CATEGORY_META_BY_KIND.set(kind, bySlug);
}
const SUB_CATEGORY_KIND_BY_SLUG = new Map();
for (const item of ALL_SUB_CATEGORIES) {
  SUB_CATEGORY_KIND_BY_SLUG.set(item.slug, item.discoverKind);
}

function canonicalDiscoverKind(kind) {
  if (typeof kind !== 'string') return null;
  const norm = kind.trim().toLowerCase();
  if (norm === 'cli' || norm === 'tui' || norm === 'harness' || norm === 'harnesses') return 'cli';
  if (norm === 'app' || norm === 'apps') return 'app';
  if (norm === 'utility' || norm === 'utilities' || norm === 'util' || norm === 'utils') return 'utility';
  if (norm === 'mcp' || norm === 'mcps') return 'mcp';
  if (norm === 'skill' || norm === 'skills') return 'skill';
  if (norm === 'lsp' || norm === 'lsps') return 'lsp';
  return null;
}

/**
 * Return the ordered list of normalized sub-categories for a Discover type (`cli`, `app`, `utility`, `mcp`, `skill`, `lsp`).
 */
export function getSubCategoriesForKind(kind) {
  const canon = canonicalDiscoverKind(kind);
  return canon ? SUB_CATEGORIES_BY_KIND[canon] : [];
}

/**
 * Look up `{ slug, label, shortLabel }` metadata for a Discover sub-category slug.
 */
export function getSubCategoryMeta(kind, slug) {
  const canon = canonicalDiscoverKind(kind);
  if (!canon || typeof slug !== 'string') return null;
  return SUB_CATEGORY_META_BY_KIND.get(canon)?.get(slug) || null;
}

/**
 * Resolve the canonical Discover kind (`'cli' | 'app' | 'utility' | 'mcp' | 'skill' | 'lsp'`) for a canonical sub-category slug.
 */
export function resolveSubCategoryKind(slug) {
  if (typeof slug !== 'string') return null;
  return SUB_CATEGORY_KIND_BY_SLUG.get(slug.trim().toLowerCase()) || null;
}

const SKILL_CATEGORY_BY_SLUG = new Map();
for (const c of SKILL_CATEGORIES) SKILL_CATEGORY_BY_SLUG.set(c.slug, c);

const SKILL_CATEGORY_ALIAS_MAP = new Map();
for (const c of SKILL_CATEGORIES) {
  SKILL_CATEGORY_ALIAS_MAP.set(c.slug, c.slug);
  SKILL_CATEGORY_ALIAS_MAP.set(c.label.toLowerCase(), c.slug);
  SKILL_CATEGORY_ALIAS_MAP.set(c.shortLabel.toLowerCase(), c.slug);
}
for (const [alias, slug] of [
  ['planning', 'workflow'],
  ['git', 'workflow'],
  ['refactoring', 'workflow'],
  ['docs', 'writing'],
  ['documentation', 'writing'],
  ['prose', 'writing'],
  ['ui', 'frontend'],
  ['ux', 'frontend'],
  ['ui/ux', 'frontend'],
  ['design', 'frontend'],
  ['web', 'frontend'],
  ['api', 'backend'],
  ['apis', 'backend'],
  ['database', 'backend'],
  ['db', 'backend'],
  ['devops', 'cloud'],
  ['infra', 'cloud'],
  ['infrastructure', 'cloud'],
  ['ops', 'cloud'],
  ['review', 'security'],
  ['appsec', 'security'],
  ['sec', 'security'],
  ['qa', 'testing'],
  ['test', 'testing'],
  ['tests', 'testing'],
  ['tdd', 'testing'],
  ['e2e', 'testing'],
  ['agents', 'ai'],
  ['agent', 'ai'],
  ['ml', 'ai'],
  ['llm', 'ai'],
]) {
  SKILL_CATEGORY_ALIAS_MAP.set(alias, slug);
}

/** @type {Map<string, Map<string, string>>} */
const SUB_CATEGORY_ALIAS_BY_KIND = new Map();
for (const [kind, list] of Object.entries(SUB_CATEGORIES_BY_KIND)) {
  const map = new Map();
  if (kind === 'skill') {
    for (const [k, v] of SKILL_CATEGORY_ALIAS_MAP.entries()) map.set(k, v);
  } else {
    for (const c of list) {
      map.set(c.slug, c.slug);
      map.set(c.label.toLowerCase(), c.slug);
      map.set(c.shortLabel.toLowerCase(), c.slug);
    }
  }
  SUB_CATEGORY_ALIAS_BY_KIND.set(kind, map);
}

const GLOBAL_SUB_CATEGORY_ALIAS_MAP = new Map();
for (const entry of ALL_SUB_CATEGORIES) {
  GLOBAL_SUB_CATEGORY_ALIAS_MAP.set(entry.slug, entry.slug);
  GLOBAL_SUB_CATEGORY_ALIAS_MAP.set(entry.label.toLowerCase(), entry.slug);
  if (!GLOBAL_SUB_CATEGORY_ALIAS_MAP.has(entry.shortLabel.toLowerCase())) {
    GLOBAL_SUB_CATEGORY_ALIAS_MAP.set(entry.shortLabel.toLowerCase(), entry.slug);
  }
}
for (const [alias, slug] of SKILL_CATEGORY_ALIAS_MAP.entries()) {
  if (!GLOBAL_SUB_CATEGORY_ALIAS_MAP.has(alias)) {
    GLOBAL_SUB_CATEGORY_ALIAS_MAP.set(alias, slug);
  }
}

/**
 * Normalize a Discover sub-category slug, label, or alias into a canonical slug or `'all'`.
 * When `kind` is provided (e.g. `'app'`, `'mcp'`, `'skill'`), restricts matching to that type's allowlist.
 * Returns `null` for empty, non-string, or unknown inputs.
 */
export function normalizeSubCategory(raw, kind = null) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  if (cleaned === 'all') return 'all';
  if (kind && kind !== 'all' && kind !== 'hot' && kind !== 'new') {
    const canon = canonicalDiscoverKind(kind);
    if (!canon) return null;
    return SUB_CATEGORY_ALIAS_BY_KIND.get(canon)?.get(cleaned) || null;
  }
  return GLOBAL_SUB_CATEGORY_ALIAS_MAP.get(cleaned) || null;
}

/**
 * Filter Discover items by normalized sub-category slug/alias across any or a specific Discover type.
 * `'all'`, `null`, `undefined`, or `''` returns items unfiltered; unknown category returns `[]`.
 */
export function filterDiscoverBySubCategory(items, categorySlug, kind = null) {
  if (!Array.isArray(items)) return [];
  if (categorySlug === undefined || categorySlug === null || categorySlug === '') {
    return [...items];
  }
  const normalized = normalizeSubCategory(categorySlug, kind);
  if (normalized === 'all') return [...items];
  if (!normalized) return [];
  const canonKind = kind && kind !== 'all' && kind !== 'hot' && kind !== 'new' ? canonicalDiscoverKind(kind) : null;
  return items.filter((it) => {
    if (!it) return false;
    if (canonKind) {
      const itemKind = it.discoverKind === 'tui' ? 'cli' : it.discoverKind;
      if (itemKind !== undefined && itemKind !== canonKind) return false;
    }
    const itemSub = it.subCategory || (it.discoverKind === 'skill' ? it.skillCategory : null);
    return itemSub === normalized;
  });
}

function buildSubCategoryFields(kind, primary, fallback = null) {
  const canon = canonicalDiscoverKind(kind);
  if (!canon) {
    return { subCategory: null, subCategoryLabel: '', subCategoryShortLabel: '' };
  }
  let subCategory =
    validateSubCategory(primary?.subCategory, canon) ||
    validateSubCategory(fallback?.subCategory, canon) ||
    null;
  if (!subCategory && canon === 'skill') {
    subCategory =
      validateSubCategory(primary?.skillCategory, 'skill') ||
      validateSubCategory(fallback?.skillCategory, 'skill') ||
      null;
  }
  const meta = subCategory ? getSubCategoryMeta(canon, subCategory) : null;
  return {
    subCategory,
    subCategoryLabel: meta ? meta.label : '',
    subCategoryShortLabel: meta ? meta.shortLabel : '',
  };
}

/**
 * Normalize a skill category slug, label, or alias into a canonical slug or `'all'`.
 * Returns `null` for empty, non-string, or unknown inputs.
 */
export function normalizeSkillCategory(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.trim().toLowerCase().replace(/\s+/g, ' ');
  if (!cleaned) return null;
  if (cleaned === 'all') return 'all';
  return SKILL_CATEGORY_ALIAS_MAP.get(cleaned) || null;
}

/**
 * Filter Discover items (or raw skill entries) by canonical skill category slug/alias.
 * `'all'`, `null`, `undefined`, or `''` returns items unfiltered; unknown category returns `[]`.
 */
export function filterDiscoverBySkillCategory(items, categorySlug) {
  if (!Array.isArray(items)) return [];
  if (categorySlug === undefined || categorySlug === null || categorySlug === '') {
    return [...items];
  }
  const normalized = normalizeSkillCategory(categorySlug);
  if (normalized === 'all') return [...items];
  if (!normalized) return [];
  return items.filter(
    (it) => it && (it.discoverKind === undefined || it.discoverKind === 'skill') && it.skillCategory === normalized
  );
}

const HOME = os.homedir();
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');

const WORKS_WITH_LABEL_MAP = new Map([
  ['claude', 'Claude Code'],
  ['codex', 'Codex'],
  ['opencode', 'OpenCode'],
  ['agy', 'Antigravity'],
  ['hermes', 'Hermes'],
  ['gemini', 'Gemini CLI'],
  ['cursor', 'Cursor'],
  ['copilot', 'Copilot'],
  ['aider', 'Aider'],
  ['goose', 'Goose'],
  ['cline', 'Cline'],
  ['amp', 'Amp'],
  ['crush', 'Crush'],
  ['kilocode', 'Kilo Code'],
  ['droid', 'Factory Droid'],
  ['pi', 'Pi'],
  ['grok', 'Grok'],
  ['herdr', 'Herdr'],
  ['vscode', 'VS Code'],
  ['zed', 'Zed'],
  ['windsurf', 'Windsurf'],
]);

const UNIVERSAL_WORKS_WITH_LABEL_MAP = new Map([
  ['any', 'Any CLI / Editor'],
  ['mcp-clients', 'Any MCP client (Claude, Codex, OpenCode, Cursor, …)'],
  ['lsp-editors', 'Any LSP editor / harness'],
  ['skills-agents', 'Agent Skills (Claude, Codex, Antigravity, OpenCode, …)'],
]);

function normalizeInstalledHarnessIds(installedHarnesses) {
  const ids = new Set();
  if (!installedHarnesses) return ids;
  const iter = installedHarnesses instanceof Set || Array.isArray(installedHarnesses)
    ? installedHarnesses
    : [];
  for (const entry of iter) {
    if (typeof entry === 'string') {
      const id = entry.trim().toLowerCase();
      if (id) ids.add(id);
    } else if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
      if (entry.installed === false) continue;
      const id = entry.id.trim().toLowerCase();
      if (id) ids.add(id);
    }
  }
  return ids;
}

function formatWorksWithToken(tok) {
  return WORKS_WITH_LABEL_MAP.get(tok) || tok;
}

/**
 * Format a catalog item's `worksWith` compatibility metadata for TUI Inspector, Detail Popup, and CLI output.
 * Safely handles universal tokens, single-harness exclusive tools, multi-harness lists, installed matches, and unknown/missing IDs.
 */
export function formatWorksWith(item, installedHarnesses = []) {
  const rawTokens = Array.isArray(item) ? item : item?.worksWith;
  if (!Array.isArray(rawTokens) || rawTokens.length === 0) {
    return {
      label: '',
      tokens: [],
      matchedInstalled: [],
      isUniversal: false,
      isExclusive: false,
    };
  }

  const tokens = [];
  const seen = new Set();
  for (const raw of rawTokens) {
    if (typeof raw !== 'string') continue;
    const tok = raw.trim().toLowerCase();
    if (!tok || seen.has(tok)) continue;
    seen.add(tok);
    tokens.push(tok);
  }

  if (tokens.length === 0) {
    return {
      label: '',
      tokens: [],
      matchedInstalled: [],
      isUniversal: false,
      isExclusive: false,
    };
  }

  const inventoryScanned = installedHarnesses !== null;
  const installedIds = inventoryScanned ? normalizeInstalledHarnessIds(installedHarnesses) : null;
  const universalTok = tokens.find((t) => UNIVERSAL_WORKS_WITH_LABEL_MAP.has(t)) || null;
  if (universalTok) {
    return {
      label: UNIVERSAL_WORKS_WITH_LABEL_MAP.get(universalTok),
      tokens,
      matchedInstalled: inventoryScanned ? [] : null,
      isUniversal: true,
      isExclusive: false,
    };
  }

  const matchedInstalled = inventoryScanned ? tokens.filter((t) => installedIds.has(t)) : null;
  if (tokens.length === 1) {
    return {
      label: `${formatWorksWithToken(tokens[0])} only`,
      tokens,
      matchedInstalled,
      isUniversal: false,
      isExclusive: true,
    };
  }

  return {
    label: tokens.map(formatWorksWithToken).join(' · '),
    tokens,
    matchedInstalled,
    isUniversal: false,
    isExclusive: false,
  };
}

function buildWorksWithFields(primary, fallback, installedHarnesses) {
  const raw =
    Array.isArray(primary?.worksWith) && primary.worksWith.length > 0
      ? primary.worksWith
      : (Array.isArray(fallback?.worksWith) && fallback.worksWith.length > 0 ? fallback.worksWith : null);
  const info = formatWorksWith({ worksWith: raw }, installedHarnesses);
  return {
    worksWith: info.tokens.length > 0 ? info.tokens : null,
    worksWithLabel: info.label,
    worksWithInfo: info,
  };
}

function isCommandInstalled(cmdName) {
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = IS_WIN ? ';' : ':';
  const extraDirs = IS_WIN
    ? [
        path.join(HOME, '.local', 'bin'),
        path.join(HOME, '.cargo', 'bin'),
        path.join(HOME, 'go', 'bin'),
        path.join(APPDATA, 'npm'),
        path.join(HOME, '.bun', 'bin'),
      ]
    : [
        path.join(HOME, '.local', 'bin'),
        path.join(HOME, '.opencode', 'bin'),
        path.join(HOME, '.cargo', 'bin'),
        path.join(HOME, 'go', 'bin'),
        path.join(HOME, '.bun', 'bin'),
        '/opt/homebrew/bin',
        '/usr/local/bin',
      ];
  const dirs = [
    ...pathEnv.split(sep).map((d) => d.trim().replace(/^"|"$/g, '')).filter(Boolean),
    ...extraDirs,
  ];
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        const p = path.join(dir, cmdName + ext);
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
        return true;
      } catch {}
    }
  }
  return false;
}

function isGlobalNpmPkgInstalled(pkgName) {
  if (!pkgName) return false;
  const bases = IS_WIN
    ? [path.join(APPDATA, 'npm', 'node_modules')]
    : [
        path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules'),
        '/usr/local/lib/node_modules',
        '/usr/lib/node_modules',
        path.join(HOME, '.npm-global', 'lib', 'node_modules'),
      ];
  if (process.env.npm_config_prefix) {
    bases.unshift(
      IS_WIN
        ? path.join(process.env.npm_config_prefix, 'node_modules')
        : path.join(process.env.npm_config_prefix, 'lib', 'node_modules')
    );
  }
  for (const base of bases) {
    try {
      if (fs.existsSync(path.join(base, ...pkgName.split('/'), 'package.json'))) return true;
    } catch {}
  }
  return false;
}

function detectViaBadge(installAction) {
  if (!installAction?.cmd) return 'web';
  const cmd = path.basename(String(installAction.cmd)).toLowerCase().replace(/\.exe$/, '');
  if (cmd === 'pwsh' || cmd === 'powershell' || cmd === 'bash') return 'script';
  return cmd;
}

function buildMomentumFields(primary, fallback = null) {
  const starDelta7d =
    typeof primary?.starDelta7d === 'number' && Number.isFinite(primary.starDelta7d)
      ? Math.trunc(primary.starDelta7d)
      : (typeof fallback?.starDelta7d === 'number' && Number.isFinite(fallback.starDelta7d)
          ? Math.trunc(fallback.starDelta7d)
          : null);
  const starDelta30d =
    typeof primary?.starDelta30d === 'number' && Number.isFinite(primary.starDelta30d)
      ? Math.trunc(primary.starDelta30d)
      : (typeof fallback?.starDelta30d === 'number' && Number.isFinite(fallback.starDelta30d)
          ? Math.trunc(fallback.starDelta30d)
          : null);
  const lastPushedAt =
    (typeof primary?.lastPushedAt === 'string' && primary.lastPushedAt) ||
    (typeof fallback?.lastPushedAt === 'string' && fallback.lastPushedAt) ||
    null;
  const archived =
    typeof primary?.archived === 'boolean'
      ? primary.archived
      : fallback?.archived === true;
  const meta = { starDelta7d, starDelta30d, lastPushedAt, archived };
  return {
    starDelta7d,
    starDelta30d,
    lastPushedAt,
    archived,
    isTrending: isTrendingEntry(meta),
    isStale: isStaleEntry(meta),
    velocityLabel: formatStarVelocity(meta),
  };
}

/**
 * Cap each Discover category to `limitPerCategory` items (0 or null = unlimited).
 */
export function applyDiscoverCategoryLimit(items, limitPerCategory = 10) {
  const cap = Number(limitPerCategory);
  if (!Number.isFinite(cap) || cap <= 0) return items;
  const counts = new Map();
  const out = [];
  for (const it of items) {
    const bucket = it.discoverKind === 'tui' ? 'cli' : (it.discoverKind || 'cli');
    const n = counts.get(bucket) || 0;
    if (n >= cap) continue;
    counts.set(bucket, n + 1);
    out.push(it);
  }
  return out;
}

/**
 * Build the unified Discover catalog from the active registry (bundled + cached remote updates):
 * 1. CLIs & Agent TUIs
 * 2. Companion Desktop Apps
 * 3. Useful AI coding CLI/TUI utilities
 * 4. Popular MCP servers
 * 5. Cross-agent Skill packs
 * 6. Language Servers (LSPs)
 */
const DESKTOP_APP_COMPAT_ID_MAP = new Map([
  ['vscode', 'vscode'],
  ['app-vscode', 'vscode'],
  ['zed', 'zed'],
  ['zed-editor', 'zed'],
  ['app-zed', 'zed'],
  ['windsurf', 'windsurf'],
  ['windsurf-ide', 'windsurf'],
  ['app-windsurf', 'windsurf'],
  ['cursor-ide', 'cursor'],
  ['app-cursor', 'cursor'],
]);

export function collectInstalledCompatIds(state) {
  const ids = new Set();
  for (const h of state?.harnesses || []) {
    if (h && h.installed && typeof h.id === 'string' && h.id.trim()) {
      ids.add(h.id.trim().toLowerCase());
    }
  }
  for (const app of state?.desktopInfo?.installed || []) {
    if (!app || typeof app.id !== 'string' || !app.id.trim()) continue;
    const norm = app.id.trim().toLowerCase();
    const mapped = DESKTOP_APP_COMPAT_ID_MAP.get(norm);
    if (mapped) {
      ids.add(mapped);
    }
  }
  return ids;
}

function resolveActiveRuntimeEnv(envOpts = {}) {
  const hasExplicitPlatform = typeof envOpts?.platform === 'string' && envOpts.platform.trim().length > 0;
  const rawPlatform = hasExplicitPlatform ? envOpts.platform.trim().toLowerCase() : process.platform;
  const isWsl =
    typeof envOpts?.isWsl === 'boolean'
      ? envOpts.isWsl
      : hasExplicitPlatform
        ? rawPlatform === 'wsl'
        : IS_WSL;
  if (isWsl || rawPlatform === 'wsl') {
    return { activeEnv: 'wsl', platform: 'linux', isWsl: true };
  }
  return { activeEnv: rawPlatform, platform: rawPlatform, isWsl: false };
}

function hasInstallerSpec(spec) {
  if (!spec) return false;
  if (typeof spec === 'string') return spec.trim().length > 0;
  if (typeof spec === 'object') {
    return Boolean(spec.cmd || Object.keys(spec).length > 0);
  }
  return false;
}

function classifyInstallActionPlatform(spec) {
  const cmd = typeof spec === 'string' ? spec : spec?.cmd;
  if (typeof cmd !== 'string' || !cmd.trim()) return null;
  const base = path.basename(cmd.trim()).toLowerCase().replace(/\.exe$/, '');
  if (base === 'winget' || base === 'pwsh' || base === 'powershell' || base === 'cmd') return 'win32';
  if (base === 'brew') {
    const args = Array.isArray(spec?.args) ? spec.args : [];
    return args.includes('--cask') ? 'darwin' : 'unix';
  }
  if (base === 'bash' || base === 'sh') return 'unix';
  return 'generic';
}

const BUILTIN_HARNESS_ID_SET = new Set(HARNESS_CATALOG.map((h) => h.id.toLowerCase()));

function getCommandEligiblePlatforms(spec) {
  const kind = classifyInstallActionPlatform(spec);
  if (kind === 'win32') return ['win32'];
  if (kind === 'darwin') return ['darwin'];
  if (kind === 'unix') return ['darwin', 'linux', 'wsl'];
  return ['win32', 'darwin', 'linux', 'wsl'];
}

/**
 * Determine whether a Discover catalog entry is supported in the target runtime environment.
 * Evaluates explicit `entry.platforms` allowlists first, then applies safe fallback heuristics
 * for third-party / remote entries that omit `platforms`.
 */
export function isEntrySupportedInEnvironment(entry, kind, envOpts = {}) {
  if (!entry || typeof entry !== 'object') return false;
  const { activeEnv, isWsl } = resolveActiveRuntimeEnv(envOpts);
  const normKind = typeof kind === 'string' ? kind.trim().toLowerCase() : '';

  const explicitPlatforms = validatePlatforms(entry.platforms);
  if (explicitPlatforms) {
    return explicitPlatforms.includes(activeEnv);
  }

  // Fallback when `entry.platforms` is absent (e.g., third-party remote registry entry):
  // Host desktop GUI apps never run natively inside WSL.
  if (normKind === 'app' && isWsl) {
    return false;
  }

  const hasCrossPlatformPkg = Boolean(
    (typeof entry.npmPkg === 'string' && entry.npmPkg.trim()) ||
      (Array.isArray(entry.npmPackages) && entry.npmPackages.length > 0) ||
      (typeof entry.pypiPackage === 'string' && entry.pypiPackage.trim()) ||
      (typeof entry.skillRepo === 'string' && entry.skillRepo.trim())
  );
  if (hasCrossPlatformPkg) {
    return true;
  }

  let hasDeclaredInstaller = false;
  const eligiblePlatforms = new Set();
  const addFieldSupport = (spec, fieldTargets) => {
    if (!hasInstallerSpec(spec)) return;
    hasDeclaredInstaller = true;
    const cmdTargets = getCommandEligiblePlatforms(spec);
    for (const target of fieldTargets) {
      if (cmdTargets.includes(target)) {
        eligiblePlatforms.add(target);
      }
    }
  };

  addFieldSupport(entry.installWin, ['win32']);
  addFieldSupport(entry.installMac, ['darwin']);
  addFieldSupport(entry.installUnix, normKind === 'app' ? ['darwin', 'linux'] : ['darwin', 'linux', 'wsl']);
  addFieldSupport(entry.installLinux, normKind === 'app' ? ['linux'] : ['linux', 'wsl']);
  addFieldSupport(entry.install, normKind === 'app' ? ['win32', 'darwin', 'linux'] : ['win32', 'darwin', 'linux', 'wsl']);

  if (typeof entry.wslInstall === 'string' && entry.wslInstall.trim().length > 0) {
    hasDeclaredInstaller = true;
    eligiblePlatforms.add('darwin');
    eligiblePlatforms.add('linux');
    eligiblePlatforms.add('wsl');
  }

  if (normKind !== 'app') {
    if (entry.wingetId || entry.scoopPackage) {
      hasDeclaredInstaller = true;
      eligiblePlatforms.add('win32');
    }
    if (entry.brewFormula) {
      hasDeclaredInstaller = true;
      eligiblePlatforms.add('darwin');
      eligiblePlatforms.add('linux');
      eligiblePlatforms.add('wsl');
    }
    if (entry.brewCask) {
      hasDeclaredInstaller = true;
      eligiblePlatforms.add('darwin');
    }
    if (entry.defaultInstall?.cmd) {
      addFieldSupport(entry.defaultInstall, ['win32', 'darwin', 'linux', 'wsl']);
    }
  }

  if (!hasDeclaredInstaller) {
    return true;
  }

  return eligiblePlatforms.has(activeEnv);
}

export function buildDiscoverCatalog(state, opts = {}) {
  const includeInstalledApps = Boolean(opts.includeInstalledApps);
  const includeInstalledHarnesses = Boolean(opts.includeInstalledHarnesses);
  const includeUnsupportedPlatforms = Boolean(opts.includeUnsupportedPlatforms);
  const hasExplicitEnv = opts.platform !== undefined || opts.isWsl !== undefined;
  const runtimeEnv = resolveActiveRuntimeEnv(opts);
  const isEntrySupported = (entry, kind) =>
    includeUnsupportedPlatforms || isEntrySupportedInEnvironment(entry, kind, runtimeEnv);
  const registry = opts.registry || getActiveRegistry();

  const regHarnessById = new Map((registry.harnesses || []).map((h) => [h.id.toLowerCase(), h]));
  const scannedHarnessIds = new Set((state.harnesses || []).map((h) => h.id.toLowerCase()));
  const harnessesScanned = opts.harnessesScanned !== undefined ? Boolean(opts.harnessesScanned) : Array.isArray(state?.harnesses);
  const installedHarnesses = harnessesScanned ? collectInstalledCompatIds(state) : null;

  // Resolve Homebrew executable lazily at most once per Discover catalog rebuild
  let cachedBrewResolved = false;
  let cachedBrewCmd = null;
  const resolveInstall = (entry, kind) => {
    if (hasExplicitEnv) {
      return resolveRegistryInstallAction(entry, kind, { platform: runtimeEnv.platform });
    }
    const needsBrew =
      !IS_WIN &&
      (entry?.installMac?.cmd === 'brew' ||
        entry?.installUnix?.cmd === 'brew' ||
        entry?.installLinux?.cmd === 'brew' ||
        entry?.install?.cmd === 'brew' ||
        entry?.installWin?.cmd === 'brew');
    if (!needsBrew) return resolveRegistryInstallAction(entry, kind);
    if (!cachedBrewResolved) {
      cachedBrewResolved = true;
      cachedBrewCmd = resolveHomebrewExecutable();
    }
    return resolveRegistryInstallAction(entry, kind, { brewCmd: cachedBrewCmd });
  };

  const resolveHarnessDiscoverInstall = (h, regMeta, isUserCustom) => {
    // Preserve user-configured customHarnesses installers on registry ID collisions.
    if (!isUserCustom && regMeta) {
      const hasTargetRegInstaller =
        (runtimeEnv.platform === 'win32' && Boolean(regMeta.installWin)) ||
        (runtimeEnv.platform === 'darwin' && Boolean(regMeta.installMac || regMeta.installUnix)) ||
        (runtimeEnv.platform === 'linux' && Boolean(regMeta.installLinux || regMeta.installUnix));
      if (hasTargetRegInstaller) {
        const regAction = resolveInstall(regMeta, 'harness');
        if (regAction?.cmd) return regAction;
      }
    }
    const cur = h.defaultInstall || null;
    if (runtimeEnv.platform === 'win32') return cur;
    const curKind = classifyInstallActionPlatform(cur);
    if (curKind !== 'win32') return cur;
    if (!isUserCustom && runtimeEnv.platform === 'darwin' && regMeta?.installMac) {
      return resolveInstall(regMeta, 'harness');
    }
    if (typeof h.wslInstall === 'string' && h.wslInstall.trim()) {
      const cmdStr = h.wslInstall.trim();
      return { label: cmdStr, cmd: 'bash', args: ['-lc', cmdStr] };
    }
    if (Array.isArray(h.npmPackages) && typeof h.npmPackages[0] === 'string' && h.npmPackages[0].trim()) {
      const pkg = h.npmPackages[0].trim();
      return { label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] };
    }
    return isUserCustom ? resolveInstall(h, 'harness') : resolveInstall(regMeta || h, 'harness');
  };

  const cliAndTui = (state.harnesses || [])
    .filter((h) => includeInstalledHarnesses || !h.installed)
    .sort((a, b) => (a.popularRank ?? 99) - (b.popularRank ?? 99))
    .reduce((acc, h) => {
      const normId = h.id.toLowerCase();
      const isUserCustom = h.custom === true || !BUILTIN_HARNESS_ID_SET.has(normId);
      const regMeta = isUserCustom ? null : regHarnessById.get(normId);
      const discoverKind = h.category === 'Agent TUI' ? 'tui' : 'cli';
      // Prefer active-registry platform overrides for built-in harnesses; preserve customHarnesses locally.
      const platforms = isUserCustom
        ? validatePlatforms(h.platforms) || null
        : validatePlatforms(regMeta?.platforms) || validatePlatforms(h.platforms) || null;
      const envCandidate = platforms ? { ...regMeta, ...h, platforms } : { ...regMeta, ...h };
      if (!isEntrySupported(envCandidate, discoverKind)) return acc;
      const defaultInstall = resolveHarnessDiscoverInstall(h, regMeta, isUserCustom);
      const addedAt = h.addedAt || regMeta?.addedAt || null;
      acc.push({
        ...h,
        platforms,
        defaultInstall,
        ...buildSubCategoryFields('cli', h, regMeta),
        ...buildMomentumFields(h, regMeta),
        ...buildWorksWithFields(h, regMeta, installedHarnesses),
        discoverKind,
        via: detectViaBadge(defaultInstall),
        addedAt,
        isNew: isRecentlyAdded(addedAt),
        alreadyInstalled: Boolean(h.installed),
        key: `disc:cli:${h.id}`,
      });
      return acc;
    }, []);

  // Include any brand-new harnesses published to the remote registry that aren't in the local static catalog yet
  for (const rh of registry.harnesses || []) {
    if (scannedHarnessIds.has(rh.id.toLowerCase())) continue;
    const discoverKind = rh.category === 'Agent TUI' ? 'tui' : 'cli';
    if (!isEntrySupported(rh, discoverKind)) continue;
    const presentOnPath = (rh.commands || []).some((cmd) => isCommandInstalled(cmd));
    if (presentOnPath && !includeInstalledHarnesses) continue;
    const defaultInstall = resolveInstall(rh, 'harness');
    cliAndTui.push({
      ...rh,
      ...buildSubCategoryFields('cli', rh),
      ...buildMomentumFields(rh),
      ...buildWorksWithFields(rh, null, installedHarnesses),
      discoverKind,
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: rh.addedAt || null,
      isNew: isRecentlyAdded(rh.addedAt),
      installed: presentOnPath,
      alreadyInstalled: presentOnPath,
      fromRemoteRegistry: true,
      key: `disc:cli:${rh.id}`,
    });
  }

  const installedAppIds = new Set((state.desktopInfo?.installed || []).map((a) => a.id));
  const apps = (registry.apps || [])
    .filter((a) => isEntrySupported(a, 'app'))
    .map((a) => {
      const defaultInstall = resolveInstall(a, 'app');
      return {
        ...a,
        ...buildSubCategoryFields('app', a),
        ...buildMomentumFields(a),
        ...buildWorksWithFields(a, null, installedHarnesses),
        discoverKind: 'app',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: a.addedAt || null,
        isNew: isRecentlyAdded(a.addedAt),
        alreadyInstalled: Boolean(a.desktopId && installedAppIds.has(a.desktopId)),
        key: `disc:app:${a.id}`,
      };
    })
    .filter((a) => includeInstalledApps || !a.alreadyInstalled);

  const utils = (registry.utilities || [])
    .filter((u) => isEntrySupported(u, 'utility'))
    .map((u) => {
      const defaultInstall = resolveInstall(u, 'utility');
      const present = Boolean(
        (u.checkCmd && isCommandInstalled(u.checkCmd)) || (u.npmPkg && isGlobalNpmPkgInstalled(u.npmPkg))
      );
      return {
        ...u,
        ...buildSubCategoryFields('utility', u),
        ...buildMomentumFields(u),
        ...buildWorksWithFields(u, null, installedHarnesses),
        discoverKind: 'utility',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: u.addedAt || null,
        isNew: isRecentlyAdded(u.addedAt),
        alreadyInstalled: present,
        key: `disc:util:${u.id}`,
      };
    });

  const installedMcps = new Set((state.ecosystem?.mcpServers || []).map((m) => m.name.toLowerCase()));
  const mcps = (registry.mcps || [])
    .filter((m) => isEntrySupported(m, 'mcp'))
    .map((m) => {
      const defaultInstall = resolveInstall(m, 'mcp');
      const present = Boolean(
        (m.mcpNames || []).some((n) => installedMcps.has(n.toLowerCase())) ||
          (m.checkCmd && isCommandInstalled(m.checkCmd)) ||
          (m.npmPkg && isGlobalNpmPkgInstalled(m.npmPkg))
      );
      return {
        ...m,
        ...buildSubCategoryFields('mcp', m),
        ...buildMomentumFields(m),
        ...buildWorksWithFields(m, null, installedHarnesses),
        discoverKind: 'mcp',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: m.addedAt || null,
        isNew: isRecentlyAdded(m.addedAt),
        alreadyInstalled: present,
        key: `disc:mcp:${m.id}`,
      };
    });

  const installedSkills = new Set(
    (state.ecosystem?.skills || [])
      .filter((s) => s && !(s.hasDanglingSymlink && (s.physicalCopyCount ?? 0) === 0 && (s.symlinkCount ?? 0) === 0))
      .flatMap((s) => [s.id?.toLowerCase(), s.name?.toLowerCase()].filter(Boolean))
  );
  const skills = (registry.skills || [])
    .filter((sk) => isEntrySupported(sk, 'skill'))
    .map((sk) => {
      const defaultInstall = resolveInstall(sk, 'skill');
      const ids = sk.skillIds || [];
      const matchedCount = ids.filter((id) => installedSkills.has(id.toLowerCase())).length;
      const subFields = buildSubCategoryFields('skill', sk);
      const skillCategory =
        typeof sk.skillCategory === 'string' && SKILL_CATEGORY_BY_SLUG.has(sk.skillCategory)
          ? sk.skillCategory
          : subFields.subCategory;
      const skillCategoryMeta = skillCategory ? SKILL_CATEGORY_BY_SLUG.get(skillCategory) : null;
      return {
        ...sk,
        ...subFields,
        ...buildMomentumFields(sk),
        ...buildWorksWithFields(sk, null, installedHarnesses),
        discoverKind: 'skill',
        skillCategory,
        skillCategoryLabel: skillCategoryMeta ? skillCategoryMeta.label : '',
        skillCategoryShortLabel: skillCategoryMeta ? skillCategoryMeta.shortLabel : '',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: sk.addedAt || null,
        isNew: isRecentlyAdded(sk.addedAt),
        alreadyInstalled: ids.length > 0 && matchedCount === ids.length,
        partialMatch: matchedCount > 0 && matchedCount < ids.length,
        key: `disc:skill:${sk.id}`,
      };
    });

  const installedLspCmds = new Set(
    (state.ecosystem?.lsps || [])
      .filter((l) => !l.broken)
      .map((l) => (l.command || '').toLowerCase())
  );
  const lsps = (registry.lsps || [])
    .filter((l) => isEntrySupported(l, 'lsp'))
    .map((l) => {
      const defaultInstall = resolveInstall(l, 'lsp');
      const present = Boolean(
        (l.checkCmd && (installedLspCmds.has(l.checkCmd.toLowerCase()) || isCommandInstalled(l.checkCmd))) ||
          (l.npmPkg && isGlobalNpmPkgInstalled(l.npmPkg))
      );
      return {
        ...l,
        ...buildSubCategoryFields('lsp', l),
        ...buildMomentumFields(l),
        ...buildWorksWithFields(l, null, installedHarnesses),
        discoverKind: 'lsp',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: l.addedAt || null,
        isNew: isRecentlyAdded(l.addedAt),
        alreadyInstalled: present,
        key: `disc:lsp:${l.id}`,
      };
    });

  const all = [...cliAndTui, ...apps, ...utils, ...mcps, ...skills, ...lsps];
  if (opts.limitPerCategory !== undefined) {
    return applyDiscoverCategoryLimit(all, opts.limitPerCategory);
  }
  return all;
}
