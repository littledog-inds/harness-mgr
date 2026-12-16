// @ts-check
// Canonical categories, aliases, profile/host validation, and filter parsing for `hm setup export` & `hm clone` (#664).

import os from 'node:os';

export const CLONE_CATEGORIES = Object.freeze([
  'harnesses',
  'utilities',
  'lsps',
  'apps',
  'mcps',
  'skills',
  'configs',
  'rules',
  'hooks',
  'settings',
  'statuslines',
  'shell-profiles',
]);

export const CLONE_TOOL_CATEGORIES = Object.freeze([
  'harnesses',
  'utilities',
  'lsps',
  'apps',
  'mcps',
  'skills',
]);

export const DEFAULT_CLONE_PROFILE = 'gold';

const CATEGORY_ALIASES = Object.freeze({
  harness: 'harnesses',
  harnesses: 'harnesses',
  utility: 'utilities',
  utilities: 'utilities',
  util: 'utilities',
  utils: 'utilities',
  lsp: 'lsps',
  lsps: 'lsps',
  app: 'apps',
  apps: 'apps',
  desktop: 'apps',
  'desktop-apps': 'apps',
  mcp: 'mcps',
  mcps: 'mcps',
  skill: 'skills',
  skills: 'skills',
  config: 'configs',
  configs: 'configs',
  'harness-config': 'configs',
  'harness-configs': 'configs',
  rule: 'rules',
  rules: 'rules',
  hook: 'hooks',
  hooks: 'hooks',
  plugins: 'hooks',
  setting: 'settings',
  settings: 'settings',
  'hm-config': 'settings',
  'hm-settings': 'settings',
  statusline: 'statuslines',
  statuslines: 'statuslines',
  'shell-profile': 'shell-profiles',
  'shell-profiles': 'shell-profiles',
  shell: 'shell-profiles',
  shells: 'shell-profiles',
});

const GROUP_ALIASES = Object.freeze({
  tools: CLONE_TOOL_CATEGORIES,
  tool: CLONE_TOOL_CATEGORIES,
  all: CLONE_CATEGORIES,
});

export const CLONE_CATEGORY_META = Object.freeze({
  harnesses: Object.freeze({ label: 'AI Harnesses', description: 'Claude Code, Codex CLI, Gemini CLI, OpenCode, Hermes, etc.' }),
  utilities: Object.freeze({ label: 'CLI Utilities', description: 'ripgrep, fd, jq, gh, lazygit, gitleaks, and tracked dev tools' }),
  lsps: Object.freeze({ label: 'Language Servers', description: 'Installed LSP binaries and harness wiring' }),
  apps: Object.freeze({ label: 'Desktop Apps', description: 'Companion AI desktop applications' }),
  mcps: Object.freeze({ label: 'MCP Servers', description: 'Catalog and custom MCP server definitions' }),
  skills: Object.freeze({ label: 'Agent Skills', description: 'Catalog skills, custom local skills, and harness links' }),
  configs: Object.freeze({ label: 'Harness Configs', description: 'Portable harness configuration files (no auth/credentials)' }),
  rules: Object.freeze({ label: 'Rules & Prompts', description: 'Global instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, etc.)' }),
  hooks: Object.freeze({ label: 'Hooks & Commands', description: 'Harness hooks, plugins, custom commands, and agent configs' }),
  settings: Object.freeze({ label: 'hm Settings', description: 'harness-mgr config, statusline preset, and custom themes' }),
  statuslines: Object.freeze({ label: 'Statuslines', description: 'Harness statusline configs and referenced local scripts' }),
  'shell-profiles': Object.freeze({ label: 'Shell Profiles', description: 'OS-aware shell startup profiles (secret-masked when redacted)' }),
});

const PROFILE_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const HOST_ALIAS_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

/**
 * Expand a comma-separated `--only` or `--exclude` list into canonical category IDs.
 *
 * @param {string | string[] | null | undefined} raw
 * @returns {{ ok: boolean, categories: string[], unknown: string[] }}
 */
export function expandCategorySelector(raw) {
  if (raw === null || raw === undefined) return { ok: true, categories: [], unknown: [] };
  const parts = (Array.isArray(raw) ? raw : String(raw).split(','))
    .map((s) => String(s || '').trim().toLowerCase())
    .filter(Boolean);
  /** @type {string[]} */
  const categories = [];
  /** @type {string[]} */
  const unknown = [];
  for (const part of parts) {
    if (Object.hasOwn(GROUP_ALIASES, part)) {
      for (const cat of GROUP_ALIASES[/** @type {keyof typeof GROUP_ALIASES} */ (part)]) {
        if (!categories.includes(cat)) categories.push(cat);
      }
      continue;
    }
    if (Object.hasOwn(CATEGORY_ALIASES, part)) {
      const cat = CATEGORY_ALIASES[/** @type {keyof typeof CATEGORY_ALIASES} */ (part)];
      if (!categories.includes(cat)) categories.push(cat);
      continue;
    }
    unknown.push(part.slice(0, 48));
  }
  return { ok: unknown.length === 0, categories, unknown };
}

/**
 * Resolve `--only` and `--exclude` into an ordered list and Set of active clone categories.
 *
 * @param {{ only?: string | string[] | null, exclude?: string | string[] | null }} [opts]
 * @returns {{ ok: boolean, selected?: string[], set?: Set<string>, error?: string, unknown?: string[] }}
 */
export function parseCloneCategoryFilter(opts = {}) {
  const hasOnly = opts.only !== undefined && opts.only !== null && String(opts.only).trim() !== '';
  const hasExclude = opts.exclude !== undefined && opts.exclude !== null && String(opts.exclude).trim() !== '';

  let base = [...CLONE_CATEGORIES];
  if (hasOnly) {
    const parsedOnly = expandCategorySelector(opts.only);
    if (!parsedOnly.ok) {
      return {
        ok: false,
        unknown: parsedOnly.unknown,
        error: `Unknown category in \`--only\`: ${parsedOnly.unknown.join(', ')}. Valid: tools, ${CLONE_CATEGORIES.join(', ')}.`,
      };
    }
    if (parsedOnly.categories.length === 0) {
      return { ok: false, error: 'Option `--only` must name at least one category.' };
    }
    base = parsedOnly.categories;
  }

  if (hasExclude) {
    const parsedEx = expandCategorySelector(opts.exclude);
    if (!parsedEx.ok) {
      return {
        ok: false,
        unknown: parsedEx.unknown,
        error: `Unknown category in \`--exclude\`: ${parsedEx.unknown.join(', ')}. Valid: tools, ${CLONE_CATEGORIES.join(', ')}.`,
      };
    }
    const exSet = new Set(parsedEx.categories);
    base = base.filter((c) => !exSet.has(c));
  }

  if (base.length === 0) {
    return { ok: false, error: 'No categories remain after applying `--only` and `--exclude`.' };
  }
  return { ok: true, selected: base, set: new Set(base) };
}

/**
 * Normalize and validate a named setup profile (defaults to `gold`).
 *
 * @param {string | null | undefined} raw
 * @returns {{ ok: boolean, value?: string, error?: string }}
 */
export function normalizeProfileName(raw) {
  if (raw === undefined || raw === null || String(raw).trim() === '') {
    return { ok: true, value: DEFAULT_CLONE_PROFILE };
  }
  const norm = String(raw).trim().toLowerCase();
  if (!PROFILE_RE.test(norm) || norm.includes('..')) {
    return {
      ok: false,
      error: `Invalid profile name "${norm.slice(0, 48)}". Use 1-48 lowercase letters, digits, '.', '_', or '-' (e.g. gold, work, minimal).`,
    };
  }
  return { ok: true, value: norm };
}

/**
 * Normalize and validate a host alias for remote repositories.
 *
 * @param {string | null | undefined} raw
 * @param {{ fallbackHostname?: string | null }} [opts]
 * @returns {{ ok: boolean, value?: string, error?: string }}
 */
export function normalizeHostAlias(raw, opts = {}) {
  if (raw !== undefined && raw !== null && String(raw).trim() !== '') {
    const norm = String(raw).trim().toLowerCase();
    if (!HOST_ALIAS_RE.test(norm) || norm.includes('..')) {
      return {
        ok: false,
        error: `Invalid host alias "${norm.slice(0, 48)}". Use 1-64 lowercase letters, digits, '.', '_', or '-'.`,
      };
    }
    return { ok: true, value: norm };
  }
  const baseHost = String(opts.fallbackHostname ?? os.hostname() ?? 'host')
    .trim()
    .toLowerCase()
    .replace(/\.local$/, '')
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const safe = baseHost && HOST_ALIAS_RE.test(baseHost) && !baseHost.includes('..') ? baseHost : 'default-host';
  return { ok: true, value: safe };
}
