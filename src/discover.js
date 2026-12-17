import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync } from 'node:child_process';
import { IS_WIN, IS_WSL, resolveAuthoritativeWindowsSystemRoot } from './platform.js';
import { isWslInteropDir } from './inventory-cache.js';
import { getConfiguredCargoBinDir, getSandboxProbeGuard, isSandboxBlockedStub } from './sandbox-probes.js';
import { classifyInstallActionPlatform, resolveHarnessInstallSpec } from './install-spec.js';
import { HARNESS_CATALOG, SUB_CATEGORIES_BY_KIND, ALL_SUB_CATEGORIES } from './catalog.js';
import { registryAppDesktopId } from './desktop-registry.js';
import { isDiscoverDesktopAppInstalled } from './registry-app-meta.js';
import { REX_SERVER_UTILITY_ID, isDiscoverRexServerUtilityInstalled } from './utility-rex.js';
import { attachDiscoverFeeds } from './discover-subscriptions.js';
import {
  REGISTRY_SUB_CATEGORIES, SKILL_CATEGORIES, VALID_PLATFORMS, VALID_SKILL_CATEGORIES, VALID_SUB_CATEGORIES,
  VALID_DISCOVER_TIERS, formatStarVelocity, getActiveRegistry, isRecentlyAdded, isStaleEntry, isTrendingEntry,
  resolveHomebrewExecutable, resolveRegistryInstallAction, validateDiscoverTier, validatePairsWith,
  validatePlatforms, validateRepoSignals, validateSubCategory,
} from './registry.js';
import {
  applyDiscoverLens, buildEssentialFeed, buildForYouFeed, detectWorkspaceRepoSignals,
  evaluateDiscoverFeedItem, extractDiscoverFeedMeta, getEntryDiscoverTier, matchEntryRepoSignals,
} from './discover-feeds.js';

export {
  REGISTRY_SUB_CATEGORIES, SKILL_CATEGORIES, SUB_CATEGORIES_BY_KIND, ALL_SUB_CATEGORIES,
  VALID_PLATFORMS, VALID_SKILL_CATEGORIES, VALID_SUB_CATEGORIES, VALID_DISCOVER_TIERS,
  validateDiscoverTier, validatePairsWith, validateRepoSignals, getEntryDiscoverTier,
  detectWorkspaceRepoSignals, matchEntryRepoSignals, evaluateDiscoverFeedItem,
  buildEssentialFeed, buildForYouFeed, applyDiscoverLens,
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
}
// Skill aliases that predate #277 (e.g. `design` -> `frontend`) win over the new short labels in unscoped lookups
for (const [alias, slug] of SKILL_CATEGORY_ALIAS_MAP.entries()) {
  if (!GLOBAL_SUB_CATEGORY_ALIAS_MAP.has(alias)) {
    GLOBAL_SUB_CATEGORY_ALIAS_MAP.set(alias, slug);
  }
}
for (const entry of ALL_SUB_CATEGORIES) {
  if (!GLOBAL_SUB_CATEGORY_ALIAS_MAP.has(entry.shortLabel.toLowerCase())) {
    GLOBAL_SUB_CATEGORY_ALIAS_MAP.set(entry.shortLabel.toLowerCase(), entry.slug);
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
  if (kind && kind !== 'all' && kind !== 'hot' && kind !== 'new' && kind !== 'essential' && kind !== 'for-you') {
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
  const canonKind = kind && kind !== 'all' && kind !== 'hot' && kind !== 'new' && kind !== 'essential' && kind !== 'for-you' ? canonicalDiscoverKind(kind) : null;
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
 * @param {any} item
 * @param {any} [installedHarnesses]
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
  // A sandbox session (#443) takes "installed" from its fixtures only, unless confined real
  // probes (#627) are on: then only paths that resolve inside the root count.
  const sandbox = getSandboxProbeGuard();
  if (process.env.HM_SANDBOX_ROOT && !sandbox) return false;
  const pathEnv = process.env.PATH || process.env.Path || '';
  const sep = IS_WIN ? ';' : ':';
  const customCargoBin = getConfiguredCargoBinDir(process.env, IS_WIN);
  const extraDirs = [
    ...(customCargoBin ? [customCargoBin] : []),
    ...(IS_WIN
      ? [path.join(HOME, '.local', 'bin'), path.join(HOME, '.cargo', 'bin'), path.join(HOME, 'go', 'bin'), path.join(APPDATA, 'npm'), path.join(HOME, '.bun', 'bin')]
      : [path.join(HOME, '.local', 'bin'), path.join(HOME, '.opencode', 'bin'), path.join(HOME, '.cargo', 'bin'), path.join(HOME, 'go', 'bin'), path.join(HOME, '.bun', 'bin'), '/opt/homebrew/bin', '/usr/local/bin']),
  ];
  const dirs = [
    ...pathEnv
      .split(sep)
      .map((d) => d.trim().replace(/^"|"$/g, ''))
      .filter((d) => d && !isWslInteropDir(d, { isWsl: IS_WSL })),
    ...extraDirs,
  ].filter((d) => !sandbox || sandbox.contains(d));
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  for (const dir of dirs) {
    for (const ext of exts) {
      try {
        const p = path.join(dir, cmdName + ext);
        if (sandbox && !sandbox.contains(p)) continue;
        if (!fs.existsSync(p) || !fs.statSync(p).isFile()) continue;
        if (!IS_WIN) fs.accessSync(p, fs.constants.X_OK);
        if (sandbox && isSandboxBlockedStub(p, fs)) return false;
        return true;
      } catch {}
    }
  }
  return false;
}

function isGlobalNpmPkgInstalled(pkgName) {
  const sandbox = getSandboxProbeGuard();
  if (!pkgName || (process.env.HM_SANDBOX_ROOT && !sandbox)) return false;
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
      const manifest = path.join(base, ...pkgName.split('/'), 'package.json');
      // Confined probes (#627) ignore global prefixes outside the sandbox root.
      if (sandbox && !(sandbox.contains(base) && sandbox.contains(manifest))) continue;
      if (fs.existsSync(manifest)) return true;
    } catch {}
  }
  return false;
}

// Skill scope labels from scanSkills() -> `hm install --harnesses` skill ids (#617).
const SKILL_SCOPE_HARNESS = new Map([
  ['claude (~/.claude)', 'claude'],
  ['codex (~/.codex)', 'codex'],
  ['antigravity', 'antigravity'],
  ['cursor (~/.cursor)', 'cursor'],
  ['opencode (~/.config/opencode)', 'opencode'],
  ['hermes', 'hermes'],
]);

/** Harness ids whose global skill root holds a valid copy or link of any of `ids`. */
function skillHarnessIds(scannedSkills, ids) {
  const want = new Set((ids || []).map((id) => String(id).toLowerCase()));
  const out = new Set();
  for (const sk of Array.isArray(scannedSkills) ? scannedSkills : []) {
    if (!want.has(String(sk?.name || '').toLowerCase()) && !want.has(String(sk?.id || '').toLowerCase())) continue;
    for (const rec of Array.isArray(sk.copyHashes) ? sk.copyHashes : []) {
      const id = rec && !rec.isDanglingSymlink ? SKILL_SCOPE_HARNESS.get(String(rec.scope || '').toLowerCase()) : null;
      if (id) out.add(id);
    }
  }
  return [...out].sort();
}

function detectViaBadge(installAction) {
  if (!installAction?.cmd) return 'web';
  if (typeof installAction.nativePackageManager === 'string') return installAction.nativePackageManager;
  const cmd = path.basename(String(installAction.cmd)).toLowerCase().replace(/\.exe$/, '');
  if (cmd === 'pwsh' || cmd === 'powershell' || cmd === 'bash') return 'script';
  return cmd;
}

function buildMomentumFields(primary, fallback = null, nowMs = Date.now()) {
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
    isStale: isStaleEntry(meta, 365, nowMs),
    velocityLabel: formatStarVelocity(meta),
  };
}

/**
 * Cap each Discover category to `limitPerCategory` items (0 or null = unlimited).
 * Utilities tagged `hmCore: true` are exempt from the cutoff so core `hm` dependencies
 * stay visible under the default limit while non-core utilities still respect the cap.
 */
export function applyDiscoverCategoryLimit(items, limitPerCategory = 10) {
  const cap = Number(limitPerCategory);
  if (!Number.isFinite(cap) || cap <= 0) return items;
  const counts = new Map();
  const out = [];
  for (const it of items) {
    if (it && it.discoverKind === 'utility' && it.hmCore === true) {
      out.push(it);
      continue;
    }
    const bucket = it.discoverKind === 'tui' ? 'cli' : (it.discoverKind || 'cli');
    const n = counts.get(bucket) || 0;
    if (n >= cap) continue;
    counts.set(bucket, n + 1);
    out.push(it);
  }
  return out;
}

const PREREQUISITE_TOOL_TO_CATALOG_ID = Object.freeze({
  uv: 'util-uv',
  uvx: 'util-uv',
  cargo: 'util-rustup',
  rustup: 'util-rustup',
  go: 'util-go',
  git: 'util-git',
});

/** Catalog utility ID (`util-go`, …) that provides toolchain command `tool`, or `null`. */
export function getPrerequisiteCatalogId(tool) {
  const key = normalizeInstallCommandName(tool);
  return key && Object.hasOwn(PREREQUISITE_TOOL_TO_CATALOG_ID, key) ? PREREQUISITE_TOOL_TO_CATALOG_ID[key] : null;
}

export function normalizeInstallCommandName(rawCmd) {
  if (typeof rawCmd !== 'string') return '';
  const trimmed = rawCmd.trim().replace(/^["']|["']$/g, '').trim();
  if (!trimmed) return '';
  const base = trimmed.split(/[\\/]/).filter(Boolean).pop() || '';
  return base.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/i, '');
}

export function getPathEnvKey(env, isWin = IS_WIN) {
  if (!env || typeof env !== 'object') return 'PATH';
  if (!isWin) return 'PATH';
  for (const key of Object.keys(env)) {
    if (key.toLowerCase() === 'path') return key;
  }
  return 'PATH';
}

export function getPathEnvValue(env, isWin = IS_WIN) {
  if (!env || typeof env !== 'object') return '';
  const key = getPathEnvKey(env, isWin);
  return typeof env[key] === 'string' ? env[key] : '';
}

export function parsePathDirs(pathEnv, isWin = IS_WIN) {
  if (typeof pathEnv !== 'string' || !pathEnv) return [];
  const sep = isWin ? ';' : ':';
  return pathEnv
    .split(sep)
    .map((d) => d.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);
}

export function findExecutableInDirs(cmdName, dirs, opts = {}) {
  const name = typeof cmdName === 'string' ? cmdName.trim() : '';
  if (!name || !Array.isArray(dirs) || dirs.length === 0) return null;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const fsOps = opts.fs || fs;
  const lower = name.toLowerCase();
  const hasWinExt =
    lower.endsWith('.exe') || lower.endsWith('.com') || lower.endsWith('.cmd') || lower.endsWith('.bat');
  const exts = isWin ? (hasWinExt ? [''] : ['.exe', '.com', '.cmd', '.bat']) : [''];
  // Confined real probes (#627) skip anything whose real location is outside the sandbox root.
  const guard = opts.sandboxGuard || null;

  for (const rawDir of dirs) {
    const dir = typeof rawDir === 'string' ? rawDir.trim().replace(/^"|"$/g, '') : '';
    if (!dir) continue;
    if (isWin && !path.win32.isAbsolute(dir)) continue;
    if (guard && !guard.contains(dir)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, name + ext);
      if (guard && !guard.contains(candidate)) continue;
      try {
        if (!fsOps.existsSync(candidate) || !fsOps.statSync(candidate).isFile()) continue;
        if (!isWin) fsOps.accessSync(candidate, fs.constants.X_OK);
        if (guard && isSandboxBlockedStub(candidate, fsOps)) return null;
        return candidate;
      } catch {}
    }
  }
  return null;
}

/**
 * Check whether `cmdName` is directly resolvable on the actual executable `PATH`
 * that a child process will inherit (does NOT search non-PATH extra directories).
 */
export function isCommandOnExecPath(cmdName, env = process.env, opts = {}) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const dirs = parsePathDirs(getPathEnvValue(env, isWin), isWin);
  return Boolean(findExecutableInDirs(cmdName, dirs, { ...opts, isWin, sandboxGuard: getSandboxProbeGuard(env) }));
}

export function getStandardPrerequisiteBinDirs(opts = {}) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const env = opts.env || process.env;
  const home = opts.homeDir || HOME;
  // A sandbox session (#443) sees no system-wide tool directories; with confined real probes
  // (#627) it sees the ones that resolve inside its root.
  if (env.HM_SANDBOX_ROOT) {
    const sandbox = getSandboxProbeGuard(env);
    if (!sandbox) return [];
    return getStandardPrerequisiteBinDirs({ ...opts, env: { ...env, HM_SANDBOX_ROOT: '' } }).filter((d) =>
      sandbox.contains(d)
    );
  }
  const customCargoBin = getConfiguredCargoBinDir(env, isWin);
  if (isWin) {
    const localAppData = env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
    const appData = env.APPDATA || path.join(home, 'AppData', 'Roaming');
    const programFiles = env.ProgramFiles || 'C:\\Program Files';
    const programFilesX86 = env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
    return [
      path.join(home, '.local', 'bin'), path.join(localAppData, 'Microsoft', 'WinGet', 'Links'),
      ...(customCargoBin ? [customCargoBin] : []), path.join(home, '.cargo', 'bin'),
      path.join(home, 'go', 'bin'), path.join(programFiles, 'Go', 'bin'),
      path.join(programFiles, 'Git', 'cmd'), path.join(programFiles, 'Git', 'bin'),
      path.join(programFilesX86, 'Git', 'cmd'), path.join(localAppData, 'Programs', 'Git', 'cmd'),
      path.join(home, 'scoop', 'shims'), path.join(appData, 'npm'), path.join(home, '.bun', 'bin'),
    ];
  }
  return [
    path.join(home, '.local', 'bin'), ...(customCargoBin ? [customCargoBin] : []), path.join(home, '.cargo', 'bin'),
    path.join(home, 'go', 'bin'), '/usr/local/go/bin', '/opt/homebrew/bin', '/usr/local/bin',
    ...((opts.platform ?? process.platform) === 'darwin' ? [] : ['/home/linuxbrew/.linuxbrew/bin']),
    path.join(home, '.linuxbrew', 'bin'), path.join(home, '.bun', 'bin'),
  ];
}

function expandWindowsEnvVars(raw, env = process.env) {
  return String(raw || '').replace(/%([^%]+)%/g, (match, varName) => {
    const key = Object.keys(env || {}).find((k) => k.toLowerCase() === varName.toLowerCase());
    return key && typeof env[key] === 'string' ? env[key] : match;
  });
}

/**
 * Resolve `reg.exe` from the authoritative NT kernel `\\SystemRoot` only. `SystemRoot`/`windir` env
 * overrides are never trusted: when the kernel root cannot be verified this returns `null` (fail closed).
 * @param {{ fs?: any }} [opts]
 * @returns {string | null}
 */
export function resolveWindowsRegExe(opts = {}) {
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  return authRoot ? `${authRoot}\\System32\\reg.exe` : null;
}

/**
 * @feature subprocess
 * @boundary Runs reg.exe query with shell: false to read the Windows registry Path values.
 */
function readWindowsRegistryPathDirs(env = process.env) {
  if (!IS_WIN) return [];
  const regExe = resolveWindowsRegExe();
  if (!regExe) return [];
  const keys = [
    'HKCU\\Environment',
    'HKLM\\SYSTEM\\CurrentControlSet\\Control\\Session Manager\\Environment',
  ];
  const dirs = [];
  for (const key of keys) {
    try {
      const out = execFileSync(regExe, ['query', key, '/v', 'Path'], {
        encoding: 'utf8',
        timeout: 2000,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      });
      const match = String(out || '').match(/^\s*Path\s+REG_(?:EXPAND_)?SZ\s+(.+)$/im);
      if (!match || !match[1]) continue;
      const expanded = expandWindowsEnvVars(match[1].trim(), env);
      dirs.push(...parsePathDirs(expanded, true));
    } catch {}
  }
  return dirs;
}

export function prependDirToEnvPath(env, dir, isWin = IS_WIN) {
  const baseEnv = { ...(env || process.env) };
  if (!dir) return baseEnv;
  const sep = isWin ? ';' : ':';
  const key = getPathEnvKey(baseEnv, isWin);
  const current = typeof baseEnv[key] === 'string' ? baseEnv[key] : '';
  const existing = parsePathDirs(current, isWin);
  const norm = (d) => (isWin ? d.replace(/[\\/]+$/, '').toLowerCase() : d.replace(/\/+$/, ''));
  const normTarget = norm(dir);
  if (existing.some((d) => norm(d) === normTarget)) {
    return baseEnv;
  }
  baseEnv[key] = current ? `${dir}${sep}${current}` : dir;
  return baseEnv;
}

/**
 * Resolve a newly installed prerequisite executable by checking current `PATH`,
 * standard toolchain bin directories, and (on Windows) refreshed User/Machine registry PATH.
 */
export function resolvePrerequisiteExecutable(cmdName, opts = {}) {
  const tool = normalizeInstallCommandName(cmdName);
  if (!tool) return null;
  if (typeof opts.resolveExecutable === 'function') {
    const custom = opts.resolveExecutable(tool, opts);
    return typeof custom === 'string' && custom.trim() ? custom.trim() : null;
  }
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const env = opts.env || process.env;
  const sandboxGuard = getSandboxProbeGuard(env);
  const pathDirs = parsePathDirs(getPathEnvValue(env, isWin), isWin);
  const fromPath = findExecutableInDirs(tool, pathDirs, { ...opts, isWin, sandboxGuard });
  if (fromPath) return fromPath;

  const extraDirs = Array.isArray(opts.searchDirs)
    ? opts.searchDirs
    : [
        ...getStandardPrerequisiteBinDirs({ ...opts, isWin, env }),
        ...(Array.isArray(opts.extraDirs) ? opts.extraDirs : []),
      ];
  const fromExtra = findExecutableInDirs(tool, extraDirs, { ...opts, isWin, sandboxGuard });
  if (fromExtra) return fromExtra;

  // The registry holds the real user's PATH, which a sandbox session (#443) must not see.
  const shouldReadRegistry = env.HM_SANDBOX_ROOT
    ? false
    : typeof opts.readWindowsRegistryPath === 'boolean'
      ? opts.readWindowsRegistryPath
      : isWin && (opts.env === undefined || opts.env === process.env) && opts.searchDirs === undefined;
  if (shouldReadRegistry) {
    const regDirs = readWindowsRegistryPathDirs(env);
    const fromReg = findExecutableInDirs(tool, regDirs, { ...opts, isWin });
    if (fromReg) return fromReg;
  }

  return null;
}

/**
 * After step 1 installs a prerequisite, resolve its executable path and prepare
 * an updated target clone (concrete `defaultInstall.cmd` + prepended `env.PATH`) for step 2.
 * Returns `{ resolved: false, message }` with restart-terminal guidance when still unresolvable.
 */
export function resolveInstalledPrerequisiteTarget(target, prereqOrTool, opts = {}) {
  const rawTool = typeof prereqOrTool === 'string' ? prereqOrTool : prereqOrTool?.tool;
  const tool = normalizeInstallCommandName(rawTool || target?.defaultInstall?.cmd || '');
  const prereqName =
    (typeof prereqOrTool === 'object' && prereqOrTool?.name) || opts.prereqName || tool;
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const resolvedExe = resolvePrerequisiteExecutable(tool, { ...opts, isWin });

  if (!resolvedExe) {
    const targetId = target?.id || target?.name || 'target';
    return {
      ok: false,
      resolved: false,
      tool,
      executablePath: null,
      binDir: null,
      target,
      env: undefined,
      message: `Installed prerequisite ${prereqName}, but '${tool}' is not yet visible in this shell's PATH. Restart your terminal and run 'hm install ${targetId}'.`,
    };
  }

  const binDir =
    resolvedExe.includes('\\') && !resolvedExe.includes('/')
      ? path.win32.dirname(resolvedExe)
      : path.dirname(resolvedExe);

  const origCmd = typeof target?.defaultInstall?.cmd === 'string' ? target.defaultInstall.cmd.trim() : '';
  const cleanedOrigCmd = origCmd.replace(/^["']|["']$/g, '');
  const hasExplicitPath = cleanedOrigCmd.includes('/') || cleanedOrigCmd.includes('\\');
  const isBareCmd = cleanedOrigCmd.length > 0 && !hasExplicitPath;
  const nextEnv = prependDirToEnvPath(opts.env || process.env, binDir, isWin);

  if (hasExplicitPath && normalizeInstallCommandName(cleanedOrigCmd) === tool) {
    const fsOps = opts.fs || fs;
    let explicitExists = false;
    try {
      const st = fsOps.statSync(cleanedOrigCmd);
      if (st.isFile()) {
        if (!isWin && typeof fsOps.accessSync === 'function') {
          fsOps.accessSync(cleanedOrigCmd, fs.constants.X_OK);
        }
        explicitExists = true;
      }
    } catch {
      explicitExists = false;
    }
    if (!explicitExists) {
      const targetId = target?.id || target?.name || 'target';
      return {
        ok: false,
        resolved: false,
        tool,
        executablePath: resolvedExe,
        binDir,
        target,
        env: nextEnv,
        message: `Installed prerequisite ${prereqName} at '${resolvedExe}', but '${targetId}' is configured with an explicit missing path '${cleanedOrigCmd}'. Update the explicit executable path to '${resolvedExe}' and retry 'hm install ${targetId}'.`,
      };
    }
  }

  const nextTarget =
    isBareCmd && normalizeInstallCommandName(cleanedOrigCmd) === tool
      ? {
          ...target,
          defaultInstall: {
            ...target.defaultInstall,
            cmd: resolvedExe,
          },
        }
      : target;

  return {
    ok: true,
    resolved: true,
    tool,
    executablePath: resolvedExe,
    binDir,
    target: nextTarget,
    env: nextEnv,
    message: null,
  };
}

/**
 * Look up a catalog utility by ID and resolve its platform-appropriate install action.
 */
export function resolveCatalogUtilityInstallAction(utilId, opts = {}) {
  const normId = String(utilId || '').trim().toLowerCase();
  if (!normId) return { entry: null, installAction: null };
  const registry = opts.registry || getActiveRegistry();
  const entry =
    (registry?.utilities || []).find(
      (u) => u && typeof u.id === 'string' && u.id.trim().toLowerCase() === normId
    ) || null;
  if (!entry) return { entry: null, installAction: null };
  const resolveOpts = {};
  if (typeof opts.platform === 'string') resolveOpts.platform = opts.platform;
  if (opts.brewCmd !== undefined) resolveOpts.brewCmd = opts.brewCmd;
  if (opts.hasBrew !== undefined) resolveOpts.hasBrew = opts.hasBrew;
  if (opts.nativePackageManager !== undefined) resolveOpts.nativePackageManager = opts.nativePackageManager;
  if (opts.env !== undefined) resolveOpts.env = opts.env;
  const resolved = resolveRegistryInstallAction(entry, 'utility', resolveOpts);
  return { entry, installAction: resolved && resolved.cmd ? resolved : null };
}

/**
 * True when the command an install action runs (`installAction.cmd`) is available: an explicit
 * path must be an executable file; a bare name must resolve on the child process `PATH`.
 * `opts.isCommandAvailable` overrides the check (tests, TUI services).
 */
export function isInstallCommandAvailable(installAction, opts = {}) {
  if (!installAction || typeof installAction.cmd !== 'string') return false;
  const tool = normalizeInstallCommandName(installAction.cmd);
  if (!tool) return false;
  const rawCmd = installAction.cmd.trim().replace(/^["']|["']$/g, '');
  const hasExplicitPath = /[\\/]/.test(rawCmd);
  const isCmdAvail =
    typeof opts.isCommandAvailable === 'function'
      ? opts.isCommandAvailable
      : (cmd) => {
          if (hasExplicitPath) {
            const fsOps = opts.fs || fs;
            const winCheck = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
            try {
              const st = fsOps.statSync(rawCmd);
              if (st.isFile()) {
                if (!winCheck && typeof fsOps.accessSync === 'function') {
                  fsOps.accessSync(rawCmd, fs.constants.X_OK);
                }
                return true;
              }
            } catch {
              return false;
            }
            return false;
          }
          return isCommandOnExecPath(cmd, opts.env || process.env, {
            ...(typeof opts.isWin === 'boolean' ? { isWin: opts.isWin } : {}),
            ...(opts.fs ? { fs: opts.fs } : {}),
          });
        };
  return Boolean(isCmdAvail(tool));
}

/**
 * Inspect an install action's command binary (`uv`, `uvx`, `cargo`, `rustup`, `go`, `git`)
 * and detect if it is missing on PATH and maps to a catalog `hmCore` utility.
 * Guards against self-recursion and cycles via `targetId` / `visitedIds`.
 */
export function detectMissingInstallPrerequisite(installAction, opts = {}) {
  if (!installAction || typeof installAction !== 'object' || typeof installAction.cmd !== 'string') {
    return null;
  }
  const tool = normalizeInstallCommandName(installAction.cmd);
  if (!tool || !Object.hasOwn(PREREQUISITE_TOOL_TO_CATALOG_ID, tool)) {
    return null;
  }
  const catalogId = PREREQUISITE_TOOL_TO_CATALOG_ID[tool];
  if (isInstallCommandAvailable(installAction, opts)) {
    return null;
  }

  const visited = new Set();
  if (opts.visitedIds) {
    for (const id of opts.visitedIds) {
      if (typeof id === 'string' && id.trim()) visited.add(id.trim().toLowerCase());
    }
  }
  if (typeof opts.targetId === 'string' && opts.targetId.trim()) {
    visited.add(opts.targetId.trim().toLowerCase());
  }
  if (visited.has(catalogId)) {
    return null;
  }

  const registry = opts.registry || getActiveRegistry();
  const { entry, installAction: prereqAction } = resolveCatalogUtilityInstallAction(catalogId, {
    registry,
    platform: opts.platform,
    brewCmd: opts.brewCmd,
    hasBrew: opts.hasBrew,
    nativePackageManager: opts.nativePackageManager,
  });
  if (!entry || entry.hmCore !== true) {
    return null;
  }

  let validPrereqAction = prereqAction && prereqAction.cmd ? prereqAction : null;
  let cyclic = false;
  if (validPrereqAction) {
    const prereqTool = normalizeInstallCommandName(validPrereqAction.cmd);
    const prereqNextId = Object.hasOwn(PREREQUISITE_TOOL_TO_CATALOG_ID, prereqTool)
      ? PREREQUISITE_TOOL_TO_CATALOG_ID[prereqTool]
      : null;
    if (prereqTool === tool || prereqNextId === catalogId || (prereqNextId && visited.has(prereqNextId))) {
      validPrereqAction = null;
      cyclic = true;
    }
  }

  return {
    tool,
    catalogId,
    name: entry.name || catalogId,
    entry,
    installAction: validPrereqAction,
    canAutoInstall: Boolean(validPrereqAction?.cmd),
    installHint: `hm install ${catalogId}`,
    ...(cyclic ? { cyclic: true } : {}),
  };
}

/**
 * Resolve an ordered, cycle-safe chain of missing prerequisites (deepest dependency first).
 * `opts.detect` replaces `detectMissingInstallPrerequisite` (test seam).
 */
export function collectMissingInstallPrerequisites(installAction, opts = {}) {
  const maxDepth = Number.isInteger(opts.maxDepth) && opts.maxDepth > 0 ? Math.min(opts.maxDepth, 6) : 4;
  const visited = new Set();
  if (opts.visitedIds) {
    for (const id of opts.visitedIds) {
      if (typeof id === 'string' && id.trim()) visited.add(id.trim().toLowerCase());
    }
  }
  if (typeof opts.targetId === 'string' && opts.targetId.trim()) {
    visited.add(opts.targetId.trim().toLowerCase());
  }

  const detect = typeof opts.detect === 'function' ? opts.detect : detectMissingInstallPrerequisite;
  const chain = [];
  let curAction = installAction;
  for (let depth = 0; depth < maxDepth; depth++) {
    const missing = detect(curAction, {
      ...opts,
      targetId: undefined,
      visitedIds: visited,
    });
    if (!missing) break;
    visited.add(missing.catalogId);
    chain.push(missing);
    if (!missing.canAutoInstall || !missing.installAction?.cmd) break;
    curAction = missing.installAction;
  }
  return chain.reverse();
}

// #681: the Discover Inspector `Requires:` row.
/**
 * Every toolchain prerequisite an install action needs, outermost first, with live status.
 * Walks into a missing prerequisite's own install command; stops at an installed one.
 * `blocked` marks a missing chain hm cannot install on its own (no automated installer or a cycle).
 * @param {any} installAction
 * @param {any} [opts] registry/platform/brewCmd/hasBrew/isCommandAvailable/env/isWin/fs/targetId
 * @returns {{ tool: string, catalogId: string, name: string, installed: boolean, via: string|null, canAutoInstall: boolean, blocked: boolean }[]}
 */
export function listInstallRequirements(installAction, opts = {}) {
  const base = {
    ...(opts.registry ? { registry: opts.registry } : {}),
    ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
    ...(opts.brewCmd !== undefined ? { brewCmd: opts.brewCmd } : {}),
    ...(opts.hasBrew !== undefined ? { hasBrew: opts.hasBrew } : {}),
    ...(opts.nativePackageManager !== undefined ? { nativePackageManager: opts.nativePackageManager } : {}),
    ...(typeof opts.isCommandAvailable === 'function' ? { isCommandAvailable: opts.isCommandAvailable } : {}),
    ...(opts.env !== undefined ? { env: opts.env } : {}),
    ...(typeof opts.isWin === 'boolean' ? { isWin: opts.isWin } : {}), ...(opts.fs ? { fs: opts.fs } : {}),
  };
  const seen = new Set();
  if (typeof opts.targetId === 'string' && opts.targetId.trim()) seen.add(opts.targetId.trim().toLowerCase());
  const out = [];
  let action = installAction;
  for (let depth = 0; depth < 6; depth++) {
    const tool = normalizeInstallCommandName(action?.cmd);
    const catalogId = getPrerequisiteCatalogId(tool);
    if (!catalogId || seen.has(catalogId)) break;
    seen.add(catalogId);
    const { entry, installAction: next } = resolveCatalogUtilityInstallAction(catalogId, base);
    if (!entry || entry.hmCore !== true) break;
    const installed = isInstallCommandAvailable(action, base);
    const nextTool = normalizeInstallCommandName(next?.cmd);
    const cyclic = Boolean(next?.cmd) && (nextTool === tool || seen.has(getPrerequisiteCatalogId(nextTool) || ''));
    const canAutoInstall = Boolean(next?.cmd) && !cyclic;
    out.push({
      tool,
      catalogId,
      name: String(entry.name || catalogId),
      installed,
      via: canAutoInstall ? String(next.label || next.cmd) : null,
      canAutoInstall,
      blocked: false,
    });
    if (installed || !canAutoInstall) break;
    action = next;
  }
  if (out.some((r) => !r.installed && !r.canAutoInstall)) {
    for (const r of out) if (!r.installed) r.blocked = true;
  }
  return out;
}

/** `Go (installed)`, `Go (missing — will install first)`, or the manual-install form. */
export function formatRequirementStatus(req) {
  if (req.installed) return `${req.name} (installed)`;
  if (req.blocked) return `${req.name} (missing — install manually: hm install ${req.catalogId})`;
  return `${req.name} (missing — will install first)`;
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

const BUILTIN_HARNESS_ID_SET = new Set(HARNESS_CATALOG.map((h) => h.id.toLowerCase()));

function getCommandEligiblePlatforms(spec) {
  const kind = classifyInstallActionPlatform(spec);
  if (kind === 'win32') return ['win32'];
  if (kind === 'darwin') return ['darwin'];
  if (kind === 'unix') return ['darwin', 'linux', 'wsl'];
  if (kind === 'linux') return ['linux'];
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

function collectExcludedFeedEntries({ state, registry, runtimeEnv, hasCommand, installedAppsById, opts }) {
  /** @type {Array<{ id?: string, homepage?: string, skillRepo?: string }>} */
  const out = [];
  const includeHarnesses = Boolean(opts.includeInstalledHarnesses);
  const includeApps = Boolean(opts.includeInstalledApps);
  const includeArchived = Boolean(opts.includeArchived);
  for (const h of state?.harnesses || []) {
    if ((!includeHarnesses && h?.installed) || (!includeArchived && h?.archived === true)) {
      out.push(h);
    }
  }
  for (const rh of registry?.harnesses || []) {
    const installedRemote = !includeHarnesses && Array.isArray(rh?.commands) && rh.commands.some((cmd) => hasCommand(cmd));
    if (installedRemote || (!includeArchived && rh?.archived === true)) out.push(rh);
  }
  for (const a of registry?.apps || []) {
    const installedApp = !includeApps && isDiscoverDesktopAppInstalled(a, installedAppsById, registryAppDesktopId(a), runtimeEnv);
    if (installedApp || (!includeArchived && a?.archived === true)) out.push(a);
  }
  if (!includeArchived) {
    for (const list of [registry?.utilities, registry?.mcps, registry?.skills, registry?.lsps]) {
      for (const entry of list || []) {
        if (entry?.archived === true) out.push(entry);
      }
    }
  }
  return out;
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
  // `hostProbes: false` builds from `state` and the registry alone, for reproducible captures.
  const hostProbes = opts.hostProbes !== false;
  const hasCommand = hostProbes ? isCommandInstalled : () => false;
  const hasNpmPkg = hostProbes ? isGlobalNpmPkgInstalled : () => false;

  const regHarnessById = new Map((registry.harnesses || []).map((h) => [h.id.toLowerCase(), h]));
  const scannedHarnessIds = new Set((state.harnesses || []).map((h) => h.id.toLowerCase()));
  const harnessesScanned = opts.harnessesScanned !== undefined ? Boolean(opts.harnessesScanned) : Array.isArray(state?.harnesses);
  const installedHarnesses = harnessesScanned ? collectInstalledCompatIds(state) : null;

  // Resolve Homebrew executable lazily at most once per Discover catalog rebuild
  let cachedBrewResolved = false;
  let cachedBrewCmd = null;
  const getHostBrewCmd = () => {
    if (!cachedBrewResolved) {
      cachedBrewResolved = true;
      cachedBrewCmd = IS_WIN ? null : resolveHomebrewExecutable();
    }
    return cachedBrewCmd;
  };
  const resolveInstall = (entry, kind) => {
    if (hasExplicitEnv || !hostProbes) {
      return resolveRegistryInstallAction(entry, kind, { platform: runtimeEnv.platform, isWsl: runtimeEnv.isWsl });
    }
    const needsBrew =
      !IS_WIN &&
      (entry?.installMac?.cmd === 'brew' ||
        entry?.installUnix?.cmd === 'brew' ||
        entry?.installLinux?.cmd === 'brew' ||
        entry?.install?.cmd === 'brew' ||
        entry?.installWin?.cmd === 'brew');
    if (!needsBrew) return resolveRegistryInstallAction(entry, kind);
    return resolveRegistryInstallAction(entry, kind, { brewCmd: getHostBrewCmd() });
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
    if (!isUserCustom && runtimeEnv.platform === 'darwin' && regMeta?.installMac && classifyInstallActionPlatform(cur) === 'win32') {
      return resolveInstall(regMeta, 'harness');
    }
    // Same resolver as the scanner (#632): `installMac` (e.g. agy's Homebrew cask) only when Homebrew is
    // present, then a `defaultInstall` that runs here, then `wslInstall`, then the first npm package.
    const spec = resolveHarnessInstallSpec(h, {
      platform: runtimeEnv.platform,
      brewCmd: hasExplicitEnv || !hostProbes ? 'brew' : getHostBrewCmd(),
    });
    if (spec?.cmd) return spec;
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
        // Built-ins take the active registry's sub-category; user-defined harnesses keep their own
        ...(isUserCustom ? buildSubCategoryFields('cli', h, regMeta) : buildSubCategoryFields('cli', regMeta, h)),
        ...buildMomentumFields(h, regMeta, opts.nowMs),
        ...buildWorksWithFields(h, regMeta, installedHarnesses),
        ...extractDiscoverFeedMeta(regMeta || h, 'harness'),
        discoverKind,
        via: detectViaBadge(defaultInstall),
        addedAt,
        isNew: isRecentlyAdded(addedAt, 30, opts.nowMs),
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
    const presentOnPath = (rh.commands || []).some((cmd) => hasCommand(cmd));
    if (presentOnPath && !includeInstalledHarnesses) continue;
    const defaultInstall = resolveInstall(rh, 'harness');
    cliAndTui.push({
      ...rh,
      ...buildSubCategoryFields('cli', rh),
      ...buildMomentumFields(rh, null, opts.nowMs),
      ...buildWorksWithFields(rh, null, installedHarnesses),
      discoverKind,
      defaultInstall,
      via: detectViaBadge(defaultInstall),
      addedAt: rh.addedAt || null,
      isNew: isRecentlyAdded(rh.addedAt, 30, opts.nowMs),
      installed: presentOnPath,
      alreadyInstalled: presentOnPath,
      fromRemoteRegistry: true,
      key: `disc:cli:${rh.id}`,
    });
  }

  const installedAppsById = new Map((state.desktopInfo?.installed || []).map((a) => [a.id, a]));
  const apps = (registry.apps || [])
    .filter((a) => isEntrySupported(a, 'app'))
    .map((a) => {
      const defaultInstall = resolveInstall(a, 'app');
      return {
        ...a,
        ...buildSubCategoryFields('app', a),
        ...buildMomentumFields(a, null, opts.nowMs),
        ...buildWorksWithFields(a, null, installedHarnesses),
        discoverKind: 'app',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: a.addedAt || null,
        isNew: isRecentlyAdded(a.addedAt, 30, opts.nowMs),
        // Registry-only apps are detected under their derived desktop id (#637); headless servers count on Linux/WSL (#1018).
        alreadyInstalled: isDiscoverDesktopAppInstalled(a, installedAppsById, registryAppDesktopId(a), runtimeEnv),
        manualInstall: !defaultInstall?.cmd,
        key: `disc:app:${a.id}`,
      };
    })
    .filter((a) => includeInstalledApps || !a.alreadyInstalled);

  const utils = (registry.utilities || [])
    .filter((u) => isEntrySupported(u, 'utility'))
    .map((u) => {
      const defaultInstall = resolveInstall(u, 'utility');
      // Host probes are off in a sandbox session (#443), so its fixture inventory decides.
      const inFixtures =
        Boolean(process.env.HM_SANDBOX_ROOT) &&
        (state.utilities || []).some((s) => s.installed && `util-${s.id}` === u.id);
      const present = u.id === REX_SERVER_UTILITY_ID
        ? isDiscoverRexServerUtilityInstalled(state, runtimeEnv, { hostProbes, hasExplicitEnv, inFixtures })
        : Boolean(inFixtures || (u.checkCmd && hasCommand(u.checkCmd)) || (Array.isArray(u.altCmds) && u.altCmds.some((cmd) => hasCommand(cmd))) || (u.npmPkg && hasNpmPkg(u.npmPkg)));
      return {
        ...u,
        hmCore: u.hmCore === true,
        ...buildSubCategoryFields('utility', u),
        ...buildMomentumFields(u, null, opts.nowMs),
        ...buildWorksWithFields(u, null, installedHarnesses),
        discoverKind: 'utility',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: u.addedAt || null,
        isNew: isRecentlyAdded(u.addedAt, 30, opts.nowMs),
        alreadyInstalled: present,
        ...(!defaultInstall?.cmd ? { manualInstall: true } : {}),
        key: `disc:util:${u.id}`,
      };
    })
    .sort((a, b) => (b.hmCore ? 1 : 0) - (a.hmCore ? 1 : 0) || (a.popularRank ?? 99) - (b.popularRank ?? 99));

  const installedMcps = new Set((state.ecosystem?.mcpServers || []).map((m) => m.name.toLowerCase()));
  const mcps = (registry.mcps || [])
    .filter((m) => isEntrySupported(m, 'mcp'))
    .map((m) => {
      const defaultInstall = resolveInstall(m, 'mcp');
      const names = new Set((m.mcpNames || []).map((n) => n.toLowerCase()));
      // #613: which harness configs register this server, so `hm discover mcp --json` shows the targets.
      const configuredHarnesses = [
        ...new Set(
          (state.ecosystem?.mcpServers || [])
            .filter((s) => names.has(String(s.name || '').toLowerCase()) && s.harnessId)
            .map((s) => String(s.harnessId))
        ),
      ].sort();
      const present = Boolean(
        configuredHarnesses.length > 0 ||
        (m.mcpNames || []).some((n) => installedMcps.has(n.toLowerCase())) ||
          (m.checkCmd && hasCommand(m.checkCmd)) ||
          (m.npmPkg && hasNpmPkg(m.npmPkg))
      );
      return {
        ...m,
        ...buildSubCategoryFields('mcp', m),
        ...buildMomentumFields(m, null, opts.nowMs),
        ...buildWorksWithFields(m, null, installedHarnesses),
        discoverKind: 'mcp',
        configuredHarnesses,
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: m.addedAt || null,
        isNew: isRecentlyAdded(m.addedAt, 30, opts.nowMs),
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
      // #617: harness skill roots that hold a valid copy or link, so `hm discover skills --json` shows them.
      const configuredHarnesses = skillHarnessIds(state.ecosystem?.skills, ids);
      const subFields = buildSubCategoryFields('skill', sk);
      const skillCategory =
        typeof sk.skillCategory === 'string' && SKILL_CATEGORY_BY_SLUG.has(sk.skillCategory)
          ? sk.skillCategory
          : subFields.subCategory;
      const skillCategoryMeta = skillCategory ? SKILL_CATEGORY_BY_SLUG.get(skillCategory) : null;
      return {
        ...sk,
        ...subFields,
        ...buildMomentumFields(sk, null, opts.nowMs),
        ...buildWorksWithFields(sk, null, installedHarnesses),
        discoverKind: 'skill',
        skillCategory,
        skillCategoryLabel: skillCategoryMeta ? skillCategoryMeta.label : '',
        skillCategoryShortLabel: skillCategoryMeta ? skillCategoryMeta.shortLabel : '',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: sk.addedAt || null,
        isNew: isRecentlyAdded(sk.addedAt, 30, opts.nowMs),
        alreadyInstalled: ids.length > 0 && matchedCount === ids.length,
        partialMatch: matchedCount > 0 && matchedCount < ids.length,
        configuredHarnesses,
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
        (l.checkCmd && (installedLspCmds.has(l.checkCmd.toLowerCase()) || hasCommand(l.checkCmd))) ||
          (l.npmPkg && hasNpmPkg(l.npmPkg))
      );
      return {
        ...l,
        ...buildSubCategoryFields('lsp', l),
        ...buildMomentumFields(l, null, opts.nowMs),
        ...buildWorksWithFields(l, null, installedHarnesses),
        discoverKind: 'lsp',
        defaultInstall,
        via: detectViaBadge(defaultInstall),
        addedAt: l.addedAt || null,
        isNew: isRecentlyAdded(l.addedAt, 30, opts.nowMs),
        alreadyInstalled: present,
        key: `disc:lsp:${l.id}`,
      };
    });

  const all = [...cliAndTui, ...apps, ...utils, ...mcps, ...skills, ...lsps].filter(
    (item) => opts.includeArchived || item.archived !== true
  );
  // #681: toolchain prerequisites (with live status) for the Inspector `Requires:` row. Without
  // host probes the status is unknown, so reproducible captures carry no row.
  const toolProbe = new Map();
  const isToolOnPath = (cmd) => {
    if (!toolProbe.has(cmd)) toolProbe.set(cmd, isCommandOnExecPath(cmd));
    return toolProbe.get(cmd);
  };
  for (const item of hostProbes ? all : []) {
    if (!getPrerequisiteCatalogId(item?.defaultInstall?.cmd)) continue;
    const resolveOpts = hasExplicitEnv
      ? { platform: runtimeEnv.platform }
      : { brewCmd: cachedBrewResolved ? cachedBrewCmd : ((cachedBrewResolved = true), (cachedBrewCmd = IS_WIN ? null : resolveHomebrewExecutable())) };
    const requires = listInstallRequirements(item.defaultInstall, {
      registry, ...resolveOpts, isCommandAvailable: isToolOnPath, targetId: item.id,
    });
    if (requires.length > 0) item.requires = requires;
  }
  const withFeeds = opts.includeFeeds === true ? attachDiscoverFeeds(all, { config: opts.config, feedSnapshots: opts.feedSnapshots, cacheDir: opts.cacheDir, ascii: opts.ascii, excludedItems: collectExcludedFeedEntries({ state, registry, runtimeEnv, hasCommand, installedAppsById, opts }) }) : all;
  if (opts.limitPerCategory !== undefined) {
    return applyDiscoverCategoryLimit(withFeeds, opts.limitPerCategory);
  }
  return withFeeds;
}
