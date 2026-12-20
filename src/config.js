import { knowledgeHttpsUrl } from './knowledge-url.js';
import { checkKeybindings } from './keybindings.js';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN, getConfigDir, getLegacyConfigDir, migrateLegacyAppDirs, normalizeFsPath, readPlatformEnvVar } from './platform.js';
import { readFileHash, writeFileAtomic } from './fs-safe.js';
import { acquireWriterLock } from './file-lock.js';
import { jsonDeepEqual } from './json-equal.js';
import { matchesPinnedAncestor, physicalPath } from './physical-dir.js';
import { HOVER_MODES, ASK_AGENT_IDS, normalizeAskAgent, normalizeNetworkTimeout, normalizeAdvisorDecisions, normalizeAdvisorSeenHarnesses, normalizeAdvisorVersion, BACKUP_CONFIG_KEY_ENTRIES, DEFAULT_BACKUP_CONFIG, mergeBackupConfig, normalizeBackupConfig } from './config-values.js';
import { DEFAULT_DISCOVER_CONFIG, normalizeDiscoverConfig, mergeDiscoverConfig } from './discover-feeds-config.js';
import { RESERVED_THEME_IDS, THEME_ID_RE } from './themes.js';
export { ASK_AGENT_IDS, resolveAskAgentArg, MIN_CONFIG_NETWORK_TIMEOUT_MS, MAX_CONFIG_NETWORK_TIMEOUT_MS, ADVISOR_DECISION_VALUES, MAX_ADVISOR_DECISIONS, MAX_ADVISOR_SEEN_HARNESSES, normalizeAdvisorDecisions, normalizeAdvisorSeenHarnesses, normalizeAdvisorVersion } from './config-values.js';
// Windows refuses to rename over a file that a reader or scanner holds open. Config readers take no
// lock, so wait longer than the default (785 ms in total, inside the 2 s writer-lock wait) (#611).
const CONFIG_RENAME_RETRY_DELAYS_MS = [10, 25, 50, 100, 200, 400];
export const DEFAULT_CONFIG = {
  keybindings: {},
  askAgent: null, // null = show the agent picker; or an installed agent id to hand off directly (#752)
  troubleshootAllowWrite: true, // pass --allow-write to one-shot hm mcp-server during [a] troubleshooting (#1026)
  detectDesktopApps: true,
  icons: 'auto', // 'auto' | 'nerd' | 'unicode' | 'ascii'
  theme: 'copper-slate', // e.g. 'catppuccin-mocha', 'tokyo-night', 'gruvbox-dark', 'nord', 'dracula', 'system'
  noColor: false, // disable ANSI colors in CLI & TUI when no CLI/env color override is active
  oscProgress: true, // emit OSC 9;4 terminal taskbar/tab progress (overridden by HM_OSC_PROGRESS)
  networkTimeout: null, // optional default network timeout in ms (1000..120000, or null for operation default)
  offlineMode: false, // block all outbound HTTP(S) network requests (overridden by --offline and HM_OFFLINE)
  useGithubToken: true, // attach ambient GITHUB_TOKEN/GH_TOKEN to https://api.github.com (overridden by HM_NO_GITHUB_AUTH=1)
  knowledgeUrl: null,
  registryUrl: null, // optional custom https:// URL for catalog/registry.json
  discoverLimitPerCategory: 10, // max items shown per category in Discover (0 = unlimited)
  discoverCategoryBreakdown: true, // show normalized sub-category accordion/pills and group dividers in Discover
  mouse: true,
  hover: /** @type {'off' | 'auto' | 'on'} */ ('off'),
  keepLatestOldBackup: true,
  autoBackupEnabled: true, // change-detected periodic snapshots in TUI & CLI (restore stays manual)
  autoBackupIntervalHours: 24, // minimum hours between automatic snapshots (1..8760)
  backup: DEFAULT_BACKUP_CONFIG, // retention tiers (preOp/daily/weekly/manual), maxStoreBytes, includeShellProfiles
  pinnedVersions: {}, // e.g. { "opencode": "2.4.5" }
  ignoredHarnesses: [], // e.g. ["copilot"]
  pinnedSkillOverrides: {}, // skill drift pins (#583)
  autoSyncSkills: false, // post-update skill auto-sync (#584)
  autoSbom: true, // change-only local CycloneDX auto-SBOM (#1070)
  updateOverrides: {}, // e.g. { "claude": "npm install -g @anthropic-ai/claude-code@latest" }
  customHarnesses: [], // array of catalog-shaped custom harness definitions
  viewMode: 'simple', // 'simple' | 'full'
  density: 'comfortable', // 'comfortable' | 'compact'
  reducedMotion: false,
  showWhatsNew: true,
  bugReportEnabled: true, // allow in-app bug report submission (browser / gh CLI)
  remoteControlEnabled: true, // false hard-disables every remote-control server and client entry point (HM_NO_REMOTE=1 always wins)
  activityLogEnabled: true, // persist the secret-redacted activity log (<configDir>/activity.jsonl; `hm log`)
  errorJournalEnabled: true, // record redacted errors locally (<configDir>/errors.jsonl; `hm errors`)
  telemetry: false, // strictly opt-in anonymous local usage counters (respects DO_NOT_TRACK/HM_NO_TELEMETRY/CI)
  environmentId: null, // random UUIDv4 uniquely identifying this hm environment (opt-outable, resettable)
  shareEnvironmentId: true, // include environmentId in bug reports, diagnostics, and remote control info
  shareSystemInfo: true, // include extended OS/Node/runtime/terminal metadata in bug reports & diagnostics
  lastSeenVersion: null,
  advisorDecisions: {},
  advisorLastReviewedVersion: null,
  advisorNoticeDismissedVersion: null,
  advisorNoticeDismissedHarnesses: [],
  advisorSeenHarnesses: [],
  discover: DEFAULT_DISCOVER_CONFIG,
  ui: {
    showRamChip: null,
    showDoctorChip: null,
    showWslChip: null,
    showThemeHint: null,
    inspectorMode: null,
    tabs: { discover: null, doctor: null, ecosystem: null },
  },
};

const MAX_SYMLINK_HOPS = 16;
const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const COMMAND_BAD_CTRL_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/;
const CTRL_OR_WS_RE = /[\s\x00-\x1f\x7f]/;
const VALID_ICON_MODES = new Set(['auto', 'nerd', 'unicode', 'ascii']);
const CANONICAL_TAB_IDS = ['installed', 'discover', 'doctor', 'ecosystem'];

export const UI_CONFIG_KEY_SPECS = Object.freeze([
  Object.freeze({
    id: 'ui.inspectorMode',
    cliName: 'ui.inspectorMode',
    aliases: Object.freeze(['ui.inspectormode', 'ui.inspector-mode', 'ui.inspector']),
    field: 'inspectorMode',
    tab: null,
    kind: 'tri-inspector',
    values: Object.freeze(['auto', 'split', 'popup']),
    usage: 'hm config ui.inspectorMode <auto|split|popup>',
    examples: Object.freeze(['hm config ui.inspectorMode split', 'hm config ui.inspectorMode auto']),
  }),
  Object.freeze({
    id: 'ui.showRamChip',
    cliName: 'ui.showRamChip',
    aliases: Object.freeze(['ui.showramchip', 'ui.show-ram-chip', 'ui.ram-chip', 'ui.ramchip']),
    field: 'showRamChip',
    tab: null,
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.showRamChip <auto|on|off>',
    examples: Object.freeze(['hm config ui.showRamChip on', 'hm config ui.showRamChip auto']),
  }),
  Object.freeze({
    id: 'ui.showDoctorChip',
    cliName: 'ui.showDoctorChip',
    aliases: Object.freeze(['ui.showdoctorchip', 'ui.show-doctor-chip', 'ui.doctor-chip', 'ui.doctorchip']),
    field: 'showDoctorChip',
    tab: null,
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.showDoctorChip <auto|on|off>',
    examples: Object.freeze(['hm config ui.showDoctorChip on', 'hm config ui.showDoctorChip auto']),
  }),
  Object.freeze({
    id: 'ui.showWslChip',
    cliName: 'ui.showWslChip',
    aliases: Object.freeze(['ui.showwslchip', 'ui.show-wsl-chip', 'ui.wsl-chip', 'ui.wslchip']),
    field: 'showWslChip',
    tab: null,
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.showWslChip <auto|on|off>',
    examples: Object.freeze(['hm config ui.showWslChip off', 'hm config ui.showWslChip auto']),
  }),
  Object.freeze({
    id: 'ui.showThemeHint',
    cliName: 'ui.showThemeHint',
    aliases: Object.freeze(['ui.showthemehint', 'ui.show-theme-hint', 'ui.theme-hint', 'ui.themehint']),
    field: 'showThemeHint',
    tab: null,
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.showThemeHint <auto|on|off>',
    examples: Object.freeze(['hm config ui.showThemeHint on', 'hm config ui.showThemeHint auto']),
  }),
  Object.freeze({
    id: 'ui.tabs.discover',
    cliName: 'ui.tabs.discover',
    aliases: Object.freeze(['ui.tabs.discover', 'ui.tab.discover']),
    field: null,
    tab: 'discover',
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.tabs.discover <auto|on|off>',
    examples: Object.freeze(['hm config ui.tabs.discover off', 'hm config ui.tabs.discover auto']),
  }),
  Object.freeze({
    id: 'ui.tabs.doctor',
    cliName: 'ui.tabs.doctor',
    aliases: Object.freeze(['ui.tabs.doctor', 'ui.tab.doctor']),
    field: null,
    tab: 'doctor',
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.tabs.doctor <auto|on|off>',
    examples: Object.freeze(['hm config ui.tabs.doctor on', 'hm config ui.tabs.doctor auto']),
  }),
  Object.freeze({
    id: 'ui.tabs.ecosystem',
    cliName: 'ui.tabs.ecosystem',
    aliases: Object.freeze(['ui.tabs.ecosystem', 'ui.tab.ecosystem']),
    field: null,
    tab: 'ecosystem',
    kind: 'tri-bool',
    values: Object.freeze(['auto', 'on', 'off']),
    usage: 'hm config ui.tabs.ecosystem <auto|on|off>',
    examples: Object.freeze(['hm config ui.tabs.ecosystem on', 'hm config ui.tabs.ecosystem auto']),
  }),
]);
const UI_CONFIG_KEY_MAP = new Map();
for (const spec of UI_CONFIG_KEY_SPECS) {
  UI_CONFIG_KEY_MAP.set(spec.id.toLowerCase(), spec);
  for (const alias of spec.aliases) {
    UI_CONFIG_KEY_MAP.set(alias.toLowerCase(), spec);
  }
}

export function resolveUiConfigKey(rawKey) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) return null;
  return UI_CONFIG_KEY_MAP.get(rawKey.trim().toLowerCase()) || null;
}

export const CONFIG_KEY_REGISTRY = Object.freeze([
  Object.freeze({ name: 'show', aliases: Object.freeze([]), configPath: null, kind: 'action', values: Object.freeze([]) }),
  Object.freeze({ name: 'view', aliases: Object.freeze(['viewmode']), configPath: 'viewMode', kind: 'enum', values: Object.freeze(['simple', 'full']) }),
  Object.freeze({ name: 'density', aliases: Object.freeze([]), configPath: 'density', kind: 'enum', values: Object.freeze(['comfortable', 'compact']) }),
  Object.freeze({ name: 'theme', aliases: Object.freeze(['themes']), configPath: 'theme', kind: 'theme', values: Object.freeze(['list']) }),
  Object.freeze({ name: 'no-color', aliases: Object.freeze(['nocolor']), configPath: 'noColor', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'color', aliases: Object.freeze([]), configPath: 'noColor', kind: 'enum', values: Object.freeze(['auto', 'off']) }),
  Object.freeze({ name: 'osc-progress', aliases: Object.freeze(['oscprogress']), configPath: 'oscProgress', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'desktop', aliases: Object.freeze(['detectdesktopapps']), configPath: 'detectDesktopApps', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'icons', aliases: Object.freeze(['nerd', 'nerdfont']), configPath: 'icons', kind: 'enum', values: Object.freeze(['auto', 'nerd', 'unicode', 'ascii']) }),
  Object.freeze({ name: 'hover', aliases: Object.freeze([]), configPath: 'hover', kind: 'enum', values: HOVER_MODES }),
  Object.freeze({ name: 'mouse', aliases: Object.freeze([]), configPath: 'mouse', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'reduced-motion', aliases: Object.freeze(['reducedmotion']), configPath: 'reducedMotion', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'whats-new', aliases: Object.freeze(['showwhatsnew']), configPath: 'showWhatsNew', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'bug-report', aliases: Object.freeze(['bugreport', 'bugreportenabled']), configPath: 'bugReportEnabled', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'auto-backup', aliases: Object.freeze(['autobackup', 'autobackupenabled']), configPath: 'autoBackupEnabled', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  ...BACKUP_CONFIG_KEY_ENTRIES,
  Object.freeze({ name: 'remote-control', aliases: Object.freeze(['remotecontrol', 'remotecontrolenabled']), configPath: 'remoteControlEnabled', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'activity-log', aliases: Object.freeze(['activitylog', 'activitylogenabled']), configPath: 'activityLogEnabled', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'error-journal', aliases: Object.freeze(['errorjournal', 'errorjournalenabled']), configPath: 'errorJournalEnabled', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'telemetry', aliases: Object.freeze(['telemetryenabled', 'telemetry-enabled']), configPath: 'telemetry', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'auto-sync-skills', aliases: Object.freeze(['autosyncskills']), configPath: 'autoSyncSkills', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'auto-sbom', aliases: Object.freeze(['autosbom']), configPath: 'autoSbom', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'env-id', aliases: Object.freeze(['envid', 'environment-id', 'environmentid']), configPath: 'environmentId', kind: 'action', values: Object.freeze(['regenerate', 'clear']) }),
  Object.freeze({ name: 'share-env-id', aliases: Object.freeze(['shareenvid', 'share-environment-id', 'shareenvironmentid']), configPath: 'shareEnvironmentId', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'system-info', aliases: Object.freeze(['systeminfo', 'share-system-info', 'sharesysteminfo']), configPath: 'shareSystemInfo', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'keep-backup', aliases: Object.freeze(['keeplatestold', 'keeplatestoldbackup']), configPath: 'keepLatestOldBackup', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'discover-limit', aliases: Object.freeze(['discoverlimit', 'discoverlimitpercategory', 'limit']), configPath: 'discoverLimitPerCategory', kind: 'limit', values: Object.freeze(['5', '10', '15', '20', '30', 'all']) }),
  Object.freeze({ name: 'discover-categories', aliases: Object.freeze(['discovercategories', 'discover-category-breakdown', 'discovercategorybreakdown']), configPath: 'discoverCategoryBreakdown', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'discover', aliases: Object.freeze(['discover-feeds']), configPath: 'discover', kind: 'action', values: Object.freeze(['show', 'enable', 'disable', 'reset']) }),
  Object.freeze({ name: 'timeout', aliases: Object.freeze(['network-timeout', 'networktimeout']), configPath: 'networkTimeout', kind: 'timeout', values: Object.freeze(['auto', 'off', '5s', '10s', '15s', '30s', '60s', '2m']) }),
  Object.freeze({ name: 'offline', aliases: Object.freeze(['offlinemode', 'offline-mode']), configPath: 'offlineMode', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'github-token', aliases: Object.freeze(['usegithubtoken', 'use-github-token', 'githubtoken']), configPath: 'useGithubToken', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'knowledge', aliases: Object.freeze(['knowledgeurl']), configPath: 'knowledgeUrl', kind: 'url', values: Object.freeze(['default', 'off']) }),
  Object.freeze({ name: 'registry', aliases: Object.freeze(['registryurl']), configPath: 'registryUrl', kind: 'url', values: Object.freeze(['default', 'off']) }),
  Object.freeze({ name: 'keybindings', aliases: Object.freeze([]), configPath: 'keybindings', kind: 'action', values: Object.freeze(['reset']) }),
  Object.freeze({ name: 'ask-agent', aliases: Object.freeze(['askagent']), configPath: 'askAgent', kind: 'enum', values: Object.freeze(['prompt', ...ASK_AGENT_IDS]) }),
  Object.freeze({ name: 'troubleshoot-allow-write', aliases: Object.freeze(['troubleshootallowwrite']), configPath: 'troubleshootAllowWrite', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
  Object.freeze({ name: 'pin', aliases: Object.freeze([]), configPath: 'pinnedVersions', kind: 'pin', values: Object.freeze([]) }),
  Object.freeze({ name: 'ignore', aliases: Object.freeze(['ignored']), configPath: 'ignoredHarnesses', kind: 'ignore', values: Object.freeze([]) }),
  Object.freeze({ name: 'pinned-skill-overrides', aliases: Object.freeze(['skill-pins']), configPath: 'pinnedSkillOverrides', kind: 'action', values: Object.freeze(['clear', 'remove']) }),
  ...UI_CONFIG_KEY_SPECS.map((spec) =>
    Object.freeze({
      name: spec.cliName,
      aliases: spec.aliases,
      configPath: spec.id,
      kind: spec.kind,
      values: spec.values,
    })
  ),
  Object.freeze({ name: 'reset', aliases: Object.freeze([]), configPath: null, kind: 'action', values: Object.freeze([]) }),
  Object.freeze({ name: 'purge', aliases: Object.freeze([]), configPath: null, kind: 'action', values: Object.freeze([]) }),
]);

export function getConfigSubactions() {
  return CONFIG_KEY_REGISTRY.map((entry) => entry.name);
}

/**
 * @param {string} rawKey
 * @param {{ themeIds?: readonly string[] }} [opts]
 * @returns {string[]}
 */
export function getConfigValueCompletions(rawKey, { themeIds = [] } = {}) {
  if (typeof rawKey !== 'string' || !rawKey.trim()) return [];
  const norm = rawKey.trim().toLowerCase();
  const entry = CONFIG_KEY_REGISTRY.find(
    (item) => item.name.toLowerCase() === norm || item.aliases.some((a) => a.toLowerCase() === norm)
  );
  if (!entry) return [];
  if (entry.kind === 'theme') {
    return [...new Set(['list', ...(Array.isArray(themeIds) ? themeIds : [])])];
  }
  return [...entry.values];
}

function normalizeEnvironmentId(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim().toLowerCase();
  return UUID_RE.test(trimmed) ? trimmed : null;
}
export function isValidEnvironmentId(val) { return typeof val === 'string' && UUID_RE.test(val.trim()); }
export function generateEnvironmentId() { return crypto.randomUUID(); }

/**
 * Return this hm environment's persistent random UUIDv4 (`environmentId`).
 * When `opts.persist !== false` and `shareEnvironmentId !== false` and no valid
 * UUID exists yet, generates one and persists it safely to `config.json`.
 * Never mutates disk when `opts.persist === false` or when the user opted out.
 */
export function ensureEnvironmentId(opts = {}) {
  const cfg = opts.config && typeof opts.config === 'object' ? normalizeConfig(opts.config) : loadConfigReadOnly(opts);
  if (cfg.shareEnvironmentId === false) {
    return { environmentId: null, optedOut: true, persisted: false };
  }
  if (cfg.environmentId && isValidEnvironmentId(cfg.environmentId)) {
    return { environmentId: cfg.environmentId, optedOut: false, persisted: false };
  }
  const generated = generateEnvironmentId();
  if (opts.persist === false) {
    return { environmentId: generated, optedOut: false, persisted: false };
  }
  const saved = saveConfigSafe({ environmentId: generated }, {
    ...opts,
    expectedFields: { environmentId: cfg.environmentId, shareEnvironmentId: cfg.shareEnvironmentId },
  });
  if (saved.ok === false && saved.code === 'ECONFLICT') {
    const current = loadConfigReadOnly(opts);
    return {
      environmentId: current.shareEnvironmentId ? current.environmentId : null,
      optedOut: !current.shareEnvironmentId,
      persisted: false,
    };
  }
  return {
    environmentId: saved?.ok ? saved.config.environmentId || generated : generated,
    optedOut: false,
    persisted: Boolean(saved?.ok),
  };
}

function normalizeThemeId(val) {
  if (typeof val !== 'string') return DEFAULT_CONFIG.theme;
  const norm = val.trim().toLowerCase();
  return THEME_ID_RE.test(norm) && !RESERVED_THEME_IDS.has(norm) ? norm : DEFAULT_CONFIG.theme;
}

function normalizeRegistryUrl(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || CTRL_OR_WS_RE.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

function normalizeDiscoverLimit(val) {
  return typeof val === 'number' && Number.isInteger(val) && val >= 0 && val <= 100
    ? val
    : DEFAULT_CONFIG.discoverLimitPerCategory;
}

function normalizeStringRecord(val, { rejectCtrl = true } = {}) {
  const out = {};
  if (!val || typeof val !== 'object' || Array.isArray(val)) return out;
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || typeof k !== 'string') continue;
    const cleanKey = k.trim();
    if (!cleanKey || CTRL_CHAR_RE.test(cleanKey)) continue;
    if (typeof v !== 'string') continue;
    const cleanVal = v.trim();
    if (!cleanVal) continue;
    if (rejectCtrl && CTRL_CHAR_RE.test(cleanVal)) continue;
    Object.defineProperty(out, cleanKey, { value: cleanVal, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function normalizeUpdateOverrides(val) {
  const out = {};
  if (!val || typeof val !== 'object' || Array.isArray(val)) return out;
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || typeof k !== 'string') continue;
    const cleanKey = k.trim();
    if (!cleanKey || CTRL_CHAR_RE.test(cleanKey)) continue;
    if (typeof v !== 'string' || !v.trim()) continue;
    if (COMMAND_BAD_CTRL_RE.test(v)) continue;
    Object.defineProperty(out, cleanKey, { value: v, enumerable: true, writable: true, configurable: true });
  }
  return out;
}

function normalizeIgnoredHarnesses(val) {
  if (!Array.isArray(val)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of val) {
    if (typeof entry !== 'string') continue;
    const norm = entry.trim().toLowerCase();
    if (!norm || CTRL_CHAR_RE.test(norm) || seen.has(norm)) continue;
    seen.add(norm);
    out.push(norm);
  }
  return out;
}

const PINNED_SKILL_SCOPE_RE = /^[a-z0-9][a-z0-9-]{0,39}$/;
const PINNED_SKILL_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_PINNED_SKILL_OVERRIDES = 500;
const MAX_PINNED_SKILL_SCOPES = 16;

function isPlainRecord(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

function normalizePinnedSkillScopes(val) {
  if (!Array.isArray(val)) return null;
  const out = [];
  for (const entry of val) {
    if (typeof entry !== 'string') continue;
    const scope = entry.trim().toLowerCase();
    if (!PINNED_SKILL_SCOPE_RE.test(scope) || out.includes(scope)) continue;
    out.push(scope);
    if (out.length >= MAX_PINNED_SKILL_SCOPES) break;
  }
  return out;
}

/**
 * Normalize `pinnedSkillOverrides` (#583): a map of lowercased skill name to
 * `{ scopes, canonicalVersion, pinnedAt? }`. Invalid entries are dropped; never throws.
 *
 * @param {unknown} value
 * @returns {Record<string, { scopes: string[], canonicalVersion: string | null, pinnedAt?: string }>}
 */
export function normalizePinnedSkillOverrides(value) {
  /** @type {Map<string, { scopes: string[], canonicalVersion: string | null, pinnedAt?: string }>} */
  const acc = new Map();
  if (!isPlainRecord(value)) return {};
  for (const rawKey of Object.keys(/** @type {object} */ (value))) {
    if (acc.size >= MAX_PINNED_SKILL_OVERRIDES) break;
    const name = rawKey.trim().toLowerCase();
    if (
      !name ||
      name.length > 128 ||
      CTRL_CHAR_RE.test(name) ||
      /[\\/]/.test(name) ||
      PINNED_SKILL_FORBIDDEN_KEYS.has(name) ||
      acc.has(name)
    ) {
      continue;
    }
    const entry = /** @type {Record<string, unknown>} */ (value)[rawKey];
    if (!isPlainRecord(entry)) continue;
    const rec = /** @type {Record<string, unknown>} */ (entry);
    const scopes = normalizePinnedSkillScopes(rec.scopes);
    if (!scopes) continue;
    let canonicalVersion = null;
    if (typeof rec.canonicalVersion === 'string') {
      const v = rec.canonicalVersion.trim();
      if (!v || v.length > 64 || CTRL_CHAR_RE.test(v)) continue;
      canonicalVersion = v;
    } else if (rec.canonicalVersion !== null && rec.canonicalVersion !== undefined) {
      continue;
    }
    /** @type {{ scopes: string[], canonicalVersion: string | null, pinnedAt?: string }} */
    const normalized = { scopes, canonicalVersion };
    if (typeof rec.pinnedAt === 'string') {
      const at = rec.pinnedAt.trim();
      if (at && at.length <= 40 && !CTRL_CHAR_RE.test(at) && Number.isFinite(Date.parse(at))) normalized.pinnedAt = at;
    }
    acc.set(name, normalized);
  }
  return Object.fromEntries(acc);
}

function normalizeCustomHarnesses(val) {
  if (!Array.isArray(val)) return [];
  return val.filter((item) => Boolean(item && typeof item === 'object' && !Array.isArray(item)));
}

function normalizeTriBool(val) {
  return val === true || val === false ? val : null;
}

function normalizeInspectorMode(val) {
  return val === 'split' || val === 'popup' ? val : null;
}

/**
 * @param {unknown} val
 * @returns {'full' | 'simple'}
 */
function normalizeViewMode(val) {
  return val === 'full' || val === 'simple' ? val : /** @type {'full' | 'simple'} */ (DEFAULT_CONFIG.viewMode);
}

/**
 * @param {unknown} val
 * @returns {'compact' | 'comfortable'}
 */
function normalizeDensity(val) {
  return val === 'compact' || val === 'comfortable' ? val : /** @type {'compact' | 'comfortable'} */ (DEFAULT_CONFIG.density);
}

/**
 * @param {unknown} val
 * @returns {'auto' | 'nerd' | 'unicode' | 'ascii'}
 */
function normalizeIconConfig(val) {
  return typeof val === 'string' && VALID_ICON_MODES.has(val)
    ? /** @type {'auto' | 'nerd' | 'unicode' | 'ascii'} */ (val)
    : /** @type {'auto' | 'nerd' | 'unicode' | 'ascii'} */ (DEFAULT_CONFIG.icons);
}

function normalizeLastSeenVersion(val) {
  return typeof val === 'string' && SEMVER_RE.test(val) ? val : null;
}

function normalizeUi(rawUi) {
  const src = rawUi && typeof rawUi === 'object' && !Array.isArray(rawUi) ? rawUi : {};
  const rawTabs = src.tabs && typeof src.tabs === 'object' && !Array.isArray(src.tabs) ? src.tabs : {};
  // Unknown keys (written by a newer or older release) pass through so upgrades and rollbacks keep them.
  const { tabs: _tabs, ...extraUi } = copySafeRecord(src);
  return {
    ...extraUi,
    showRamChip: normalizeTriBool(src.showRamChip),
    showDoctorChip: normalizeTriBool(src.showDoctorChip),
    showWslChip: normalizeTriBool(src.showWslChip),
    showThemeHint: normalizeTriBool(src.showThemeHint),
    inspectorMode: normalizeInspectorMode(src.inspectorMode),
    tabs: {
      ...copySafeRecord(rawTabs),
      discover: normalizeTriBool(rawTabs.discover),
      doctor: normalizeTriBool(rawTabs.doctor),
      ecosystem: normalizeTriBool(rawTabs.ecosystem),
    },
  };
}

/**
 * @returns {import('./types.js').HmConfig}
 */
function createDefaultConfig() {
  return {
    ...DEFAULT_CONFIG,
    icons: normalizeIconConfig(DEFAULT_CONFIG.icons),
    viewMode: normalizeViewMode(DEFAULT_CONFIG.viewMode),
    density: normalizeDensity(DEFAULT_CONFIG.density),
    keybindings: {},
    pinnedVersions: {},
    ignoredHarnesses: [],
    pinnedSkillOverrides: {},
    updateOverrides: {},
    customHarnesses: [],
    advisorDecisions: {},
    advisorNoticeDismissedHarnesses: [],
    advisorSeenHarnesses: [],
    backup: normalizeBackupConfig(null),
    discover: normalizeDiscoverConfig(null),
    ui: normalizeUi(null),
  };
}

function copySafeRecord(val) {
  const out = {};
  if (!val || typeof val !== 'object' || Array.isArray(val)) return out;
  for (const [k, v] of Object.entries(val)) {
    if (k === '__proto__' || v === undefined) continue;
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function sanitizeConfigInput(raw) {
  return copySafeRecord(raw);
}

/**
 * Strictly normalize and validate all known keys in a raw config object,
 * falling back invalid types/ranges to safe defaults while preserving unknown keys.
 *
 * @param {unknown} raw
 * @returns {import('./types.js').HmConfig}
 */
export function normalizeConfig(raw) {
  const cleaned = sanitizeConfigInput(raw);
  const defaults = createDefaultConfig();
  return {
    ...defaults,
    ...cleaned,
    detectDesktopApps: typeof cleaned.detectDesktopApps === 'boolean' ? cleaned.detectDesktopApps : defaults.detectDesktopApps,
    icons: normalizeIconConfig(cleaned.icons),
    theme: normalizeThemeId(cleaned.theme),
    noColor: typeof cleaned.noColor === 'boolean' ? cleaned.noColor : defaults.noColor,
    oscProgress: typeof cleaned.oscProgress === 'boolean' ? cleaned.oscProgress : defaults.oscProgress,
    networkTimeout: normalizeNetworkTimeout(cleaned.networkTimeout),
    offlineMode: typeof cleaned.offlineMode === 'boolean' ? cleaned.offlineMode : defaults.offlineMode,
    useGithubToken: typeof cleaned.useGithubToken === 'boolean' ? cleaned.useGithubToken : defaults.useGithubToken,
    knowledgeUrl: knowledgeHttpsUrl(cleaned.knowledgeUrl),
    registryUrl: normalizeRegistryUrl(cleaned.registryUrl),
    keybindings: checkKeybindings(cleaned.keybindings ?? {}).bindings,
    askAgent: normalizeAskAgent(cleaned.askAgent),
    discoverLimitPerCategory: normalizeDiscoverLimit(cleaned.discoverLimitPerCategory),
    discoverCategoryBreakdown: typeof cleaned.discoverCategoryBreakdown === 'boolean' ? cleaned.discoverCategoryBreakdown : defaults.discoverCategoryBreakdown,
    hover: HOVER_MODES.includes(cleaned.hover) ? cleaned.hover : defaults.hover,
    mouse: typeof cleaned.mouse === 'boolean' ? cleaned.mouse : defaults.mouse,
    keepLatestOldBackup: typeof cleaned.keepLatestOldBackup === 'boolean' ? cleaned.keepLatestOldBackup : defaults.keepLatestOldBackup,
    autoBackupEnabled: typeof cleaned.autoBackupEnabled === 'boolean' ? cleaned.autoBackupEnabled : defaults.autoBackupEnabled,
    autoBackupIntervalHours: Number.isFinite(cleaned.autoBackupIntervalHours) && Number(cleaned.autoBackupIntervalHours) >= 1 && Number(cleaned.autoBackupIntervalHours) <= 8760
      ? Number(cleaned.autoBackupIntervalHours)
      : defaults.autoBackupIntervalHours,
    backup: normalizeBackupConfig(cleaned.backup),
    viewMode: normalizeViewMode(cleaned.viewMode),
    density: normalizeDensity(cleaned.density),
    reducedMotion: typeof cleaned.reducedMotion === 'boolean' ? cleaned.reducedMotion : defaults.reducedMotion,
    showWhatsNew: typeof cleaned.showWhatsNew === 'boolean' ? cleaned.showWhatsNew : defaults.showWhatsNew,
    bugReportEnabled: typeof cleaned.bugReportEnabled === 'boolean' ? cleaned.bugReportEnabled : defaults.bugReportEnabled,
    troubleshootAllowWrite: typeof cleaned.troubleshootAllowWrite === 'boolean' ? cleaned.troubleshootAllowWrite : defaults.troubleshootAllowWrite,
    // Kill-switch: only an absent or literal `true` value enables, so a typo like "false" stays off.
    remoteControlEnabled: cleaned.remoteControlEnabled === undefined || cleaned.remoteControlEnabled === true,
    activityLogEnabled: typeof cleaned.activityLogEnabled === 'boolean' ? cleaned.activityLogEnabled : defaults.activityLogEnabled,
    errorJournalEnabled: typeof cleaned.errorJournalEnabled === 'boolean' ? cleaned.errorJournalEnabled : defaults.errorJournalEnabled,
    telemetry: cleaned.telemetry === true,
    autoSyncSkills: typeof cleaned.autoSyncSkills === 'boolean' ? cleaned.autoSyncSkills : defaults.autoSyncSkills,
    autoSbom: typeof cleaned.autoSbom === 'boolean' ? cleaned.autoSbom : defaults.autoSbom,
    environmentId: normalizeEnvironmentId(cleaned.environmentId),
    shareEnvironmentId: typeof cleaned.shareEnvironmentId === 'boolean' ? cleaned.shareEnvironmentId : defaults.shareEnvironmentId,
    shareSystemInfo: typeof cleaned.shareSystemInfo === 'boolean' ? cleaned.shareSystemInfo : defaults.shareSystemInfo,
    lastSeenVersion: normalizeLastSeenVersion(cleaned.lastSeenVersion),
    advisorDecisions: normalizeAdvisorDecisions(cleaned.advisorDecisions),
    advisorLastReviewedVersion: normalizeAdvisorVersion(cleaned.advisorLastReviewedVersion),
    advisorNoticeDismissedVersion: normalizeAdvisorVersion(cleaned.advisorNoticeDismissedVersion),
    advisorNoticeDismissedHarnesses: normalizeAdvisorSeenHarnesses(cleaned.advisorNoticeDismissedHarnesses),
    advisorSeenHarnesses: normalizeAdvisorSeenHarnesses(cleaned.advisorSeenHarnesses),
    ui: normalizeUi(cleaned.ui),
    discover: normalizeDiscoverConfig(cleaned.discover),
    pinnedVersions: normalizeStringRecord(cleaned.pinnedVersions),
    ignoredHarnesses: normalizeIgnoredHarnesses(cleaned.ignoredHarnesses),
    pinnedSkillOverrides: normalizePinnedSkillOverrides(cleaned.pinnedSkillOverrides),
    updateOverrides: normalizeUpdateOverrides(cleaned.updateOverrides),
    customHarnesses: normalizeCustomHarnesses(cleaned.customHarnesses),
  };
}

function mergeUiObjects(existingUi, rawPatchUi) {
  const baseUi = normalizeUi(existingUi);
  const patchUi = sanitizeConfigInput(rawPatchUi);
  let mergedTabs = { ...baseUi.tabs };
  if (Object.hasOwn(patchUi, 'tabs')) {
    mergedTabs =
      patchUi.tabs && typeof patchUi.tabs === 'object' && !Array.isArray(patchUi.tabs)
        ? { ...baseUi.tabs, ...sanitizeConfigInput(patchUi.tabs) }
        : patchUi.tabs;
  }
  return {
    ...baseUi,
    ...patchUi,
    tabs: mergedTabs,
  };
}

function resolveConfigDir(opts = {}) {
  if (opts && typeof opts.configDir === 'string' && opts.configDir.trim()) {
    return path.resolve(opts.configDir.trim());
  }
  const env = opts?.env && typeof opts.env === 'object' ? opts.env : process.env;
  const envConfigDir = readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN);
  if (envConfigDir) return path.resolve(envConfigDir);
  return getConfigDir(opts?.env ? { env } : undefined);
}

export function getConfigPath(opts = {}) {
  return path.join(resolveConfigDir(opts), 'config.json');
}

/**
 * Check whether config.json exists on disk (including symlinks) without throwing on ENOENT.
 *
 * @param {{ configDir?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {boolean}
 */
export function configFileExists(opts = {}) {
  try {
    fs.lstatSync(getConfigPath(opts));
    return true;
  } catch (err) {
    return err?.code !== 'ENOENT';
  }
}

/**
 * Resolve effective UI flags, preset defaults, and visible tabs for a config and optional CLI session overrides.
 *
 * @param {Record<string, unknown>} [config]
 * @param {Record<string, unknown>} [sessionOverrides]
 * @returns {import('./types.js').EffectiveUi}
 */
export function resolveEffectiveUi(config = {}, sessionOverrides = {}) {
  const cfg = normalizeConfig(config);
  const overrides = sessionOverrides && typeof sessionOverrides === 'object' && !Array.isArray(sessionOverrides)
    ? sessionOverrides
    : {};
  const isCliViewOverride = overrides.viewMode === 'simple' || overrides.viewMode === 'full';
  const viewMode =
    overrides.viewMode === 'simple' || overrides.viewMode === 'full' ? overrides.viewMode : cfg.viewMode;
  const isFull = viewMode === 'full';

  const ui = cfg.ui;
  const showRamChip = ui.showRamChip ?? isFull;
  const showDoctorChip = ui.showDoctorChip ?? isFull;
  const showWslChip = ui.showWslChip ?? isFull;
  const showThemeHint = ui.showThemeHint ?? isFull;
  const inspectorMode = ui.inspectorMode ?? (isFull ? 'split' : 'popup');

  const tabs = {
    installed: true,
    discover: ui.tabs.discover ?? true,
    doctor: ui.tabs.doctor ?? isFull,
    ecosystem: ui.tabs.ecosystem ?? isFull,
  };
  const visibleTabIds = CANONICAL_TAB_IDS.filter((id) => tabs[id]);

  const density =
    overrides.density === 'compact' || overrides.density === 'comfortable' ? overrides.density : cfg.density;
  const reducedMotion = typeof overrides.reducedMotion === 'boolean' ? overrides.reducedMotion : cfg.reducedMotion;

  let asciiMode = cfg.icons === 'ascii';
  if (typeof overrides.asciiMode === 'boolean') {
    asciiMode = overrides.asciiMode;
  } else if (overrides.icons === 'ascii' || overrides.iconOverride === 'ascii') {
    asciiMode = true;
  } else if (
    (typeof overrides.iconOverride === 'string' && VALID_ICON_MODES.has(overrides.iconOverride)) ||
    (typeof overrides.icons === 'string' && VALID_ICON_MODES.has(overrides.icons))
  ) {
    asciiMode = false;
  }

  return {
    viewMode,
    showRamChip,
    showDoctorChip,
    showWslChip,
    showThemeHint,
    inspectorMode,
    tabs,
    visibleTabIds,
    density,
    reducedMotion,
    asciiMode,
    isCliViewOverride,
  };
}

function hasExplicitConfigOpt(opts = {}) {
  return Boolean(opts && typeof opts.configDir === 'string' && opts.configDir.trim());
}

function hasExplicitConfigDir(opts = {}) {
  if (hasExplicitConfigOpt(opts)) return true;
  const env = opts?.env && typeof opts.env === 'object' ? opts.env : process.env;
  return Boolean(readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN));
}

function readRegularConfigNoFollow(filePath) {
  const legacyDir = path.dirname(filePath);
  const constants = fs.constants || {};
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const openFlags = (constants.O_RDONLY ?? 0) | noFollow | nonBlock;

  let fd = null;
  try {
    const dirStat = fs.lstatSync(legacyDir);
    if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) return null;
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > 4 * 1024 * 1024) return null;
    if (!noFollow) {
      const realParent =
        typeof fs.realpathSync?.native === 'function'
          ? fs.realpathSync.native(legacyDir)
          : fs.realpathSync(legacyDir);
      const realFile =
        typeof fs.realpathSync?.native === 'function'
          ? fs.realpathSync.native(filePath)
          : fs.realpathSync(filePath);
      if (normalizeFsPath(realFile) !== normalizeFsPath(path.join(realParent, path.basename(filePath)))) {
        return null;
      }
    }
    return fs.readFileSync(fd, 'utf8');
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

function readRegularFileNonBlocking(filePath) {
  const constants = fs.constants || {};
  const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  const openFlags = (constants.O_RDONLY ?? 0) | nonBlock;
  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { text: null, err: null };
    }
    return { text: fs.readFileSync(fd, 'utf8'), err: null };
  } catch (err) {
    return { text: null, err };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

const REVOCATION_FILE = 'remote-revocation';

/**
 * Where the revocation marker lives: beside the real file behind `config.json`, in its canonical
 * directory, so every symlink alias of one config shares it and no other config does.
 */
function revocationMarkerPath(configDir, lockedTargetPath = null) {
  let target = lockedTargetPath || path.join(configDir, 'config.json');
  if (!lockedTargetPath) {
    try { target = resolveConfigWriteTarget(target, configDir).targetPath; } catch {} // An unresolvable config.json already reads as disabled.
  }
  target = physicalPath(target) ?? target;
  const dir = path.dirname(target);
  const name = path.basename(target);
  return path.join(dir, name === 'config.json' ? REVOCATION_FILE : `${name}.${REVOCATION_FILE}`);
}

/** A missing marker is normal; a symlink there (dangling or not) is refused rather than followed. */
function readRevocationMarker(markerPath) {
  try {
    if (fs.lstatSync(markerPath).isSymbolicLink()) return { text: null, err: null, refused: true };
  } catch (err) {
    return { text: null, err, refused: false };
  }
  return { ...readRegularFileNonBlocking(markerPath), refused: false };
}

/**
 * Config as the remote kill-switch sees it: a `config.json` that exists but cannot be read or parsed
 * (including a FIFO or directory) is `{ remoteControlEnabled: false, unreadable: true }`.
 * One non-blocking read, so a hostile file can neither hang the caller nor change between checks.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {{ remoteControlEnabled: boolean, unreadable?: boolean, remoteControlRevocation?: string }}
 */
export function loadRemoteControlConfig(opts = {}) {
  try {
    // Marker before config: the writer publishes in the opposite order.
    const held = readRevocationMarker(revocationMarkerPath(resolveConfigDir(opts)));
    if (held.refused) return { remoteControlEnabled: false, unreadable: true };
    const marker = held.text?.trim();
    return { ...readRemotePolicy(opts), ...(marker ? { remoteControlRevocation: marker } : {}) };
  } catch {
    return { remoteControlEnabled: false, unreadable: true };
  }
}

/** @returns {{ remoteControlEnabled: boolean, unreadable?: boolean }} */
function readRemotePolicy(opts) {
  const files = [getConfigPath(opts)];
  if (!hasExplicitConfigDir(opts)) files.push(path.join(getLegacyConfigDir(opts?.env ? { env: opts.env } : undefined), 'config.json'));
  for (const file of files) {
    const { text, err } = readRegularFileNonBlocking(file);
    if (text === null && err?.code === 'ENOENT') {
      // A dangling symlink also reads as ENOENT, but it means "config unavailable", not "no config".
      try {
        fs.lstatSync(file);
      } catch {
        continue;
      }
    }
    try {
      const raw = JSON.parse(/** @type {string} */ (text));
      if (raw && typeof raw === 'object' && !Array.isArray(raw)) return normalizeConfig(raw);
    } catch {
      // Fail closed: text that does not parse to a config object keeps remote control disabled.
    }
    return { remoteControlEnabled: false, unreadable: true };
  }
  return createDefaultConfig();
}

/**
 * Read and normalize `config.json` strictly read-only (no legacy directory migration or filesystem writes).
 * Uses `O_NONBLOCK` + regular-file verification so non-regular files (e.g. POSIX FIFOs) never block startup.
 *
 * @param {{ configDir?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {import('./types.js').HmConfig}
 */
export function loadConfigReadOnly(opts = {}) {
  const explicitDir = hasExplicitConfigDir(opts);
  const configFile = getConfigPath(opts);
  const primary = readRegularFileNonBlocking(configFile);
  let text = primary.text;
  if (
    text === null &&
    !explicitDir &&
    (primary.err?.code === 'ENOENT' ||
      primary.err?.code === 'ENOTDIR' ||
      primary.err?.code === 'EACCES' ||
      primary.err?.code === 'EPERM')
  ) {
    text = readRegularConfigNoFollow(path.join(getLegacyConfigDir(opts?.env ? { env: opts.env } : undefined), 'config.json'));
  }
  return (text === null ? null : parseConfigText(text)) || createDefaultConfig();
}

/**
 * Like `loadConfigReadOnly`, but null when a config file exists and cannot be read or parsed.
 * One nonblocking read supplies both that verdict and the settings.
 *
 * @param {{ configDir?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {import('./types.js').HmConfig | null}
 */
export function loadConfigStrict(opts = {}) {
  const { text, err } = readRegularFileNonBlocking(getConfigPath(opts));
  if (text === null) {
    // A dangling link also reads as ENOENT, and its target may hold an opt-out.
    if (err?.code !== 'ENOENT' || fs.lstatSync(getConfigPath(opts), { throwIfNoEntry: false })) return null;
    if (hasExplicitConfigDir(opts)) return createDefaultConfig();
    const legacyFile = path.join(getLegacyConfigDir(opts?.env ? { env: opts.env } : undefined), 'config.json');
    const legacy = readRegularConfigNoFollow(legacyFile);
    if (legacy !== null) return parseConfigText(legacy);
    try {
      fs.lstatSync(legacyFile);
      return null; // there, but unreadable: it may hold an opt-out
    } catch (e) {
      return e?.code === 'ENOENT' || e?.code === 'ENOTDIR' ? createDefaultConfig() : null;
    }
  }
  return parseConfigText(text);
}

function parseConfigText(text) {
  try {
    const raw = JSON.parse(text);
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
    return normalizeConfig(raw);
  } catch {
    return null;
  }
}

/**
 * @feature config-writes
 * @boundary Reads config.json and performs one-time legacy harness-manager directory migration when no explicit config directory override is provided.
 */
export function loadConfig(opts = {}) {
  const explicitOpt = hasExplicitConfigOpt(opts);
  // Still migrate separate default XDG cache dir when HM_CONFIG_DIR env var is set
  // (migrateLegacyAppDirs itself skips config dir migration whenever HM_CONFIG_DIR is set).
  if (!explicitOpt) {
    migrateLegacyAppDirs(opts?.env ? { env: opts.env } : undefined);
  }
  return loadConfigReadOnly(opts);
}

function splitPathSegments(relPath) {
  return relPath
    .split(process.platform === 'win32' ? /[\\/]+/ : '/')
    .filter((seg) => seg.length > 0);
}

function hasTrailingSeparator(p) {
  return p.endsWith('/') || (process.platform === 'win32' && p.endsWith('\\'));
}

function resolveSymlinkLeftToRight(configFile, startDir, initialLinkTarget) {
  let curPath;
  let pending;
  let expectsDir = hasTrailingSeparator(initialLinkTarget);

  if (path.isAbsolute(initialLinkTarget)) {
    let root = path.parse(initialLinkTarget).root;
    if (process.platform === 'win32' && (root === '\\' || root === '/')) {
      root = path.parse(startDir).root || root;
    }
    curPath = root;
    pending = splitPathSegments(initialLinkTarget.slice(path.parse(initialLinkTarget).root.length));
  } else {
    curPath = startDir;
    pending = splitPathSegments(initialLinkTarget);
  }

  let hops = 1;
  let hasMissingPrefix = false;

  while (pending.length > 0) {
    const seg = pending.shift();
    if (!seg) continue;

    if (seg === '.') {
      if (hasMissingPrefix) {
        const err = new Error(`ENOENT: no such file or directory, stat '${curPath}'`);
        err.code = 'ENOENT';
        throw err;
      }
      const curStat = fs.statSync(curPath);
      if (!curStat.isDirectory()) {
        const err = new Error(`ENOTDIR: not a directory, scandir '${curPath}'`);
        err.code = 'ENOTDIR';
        throw err;
      }
      if (pending.length === 0) {
        expectsDir = true;
      }
      continue;
    }

    if (seg === '..') {
      if (hasMissingPrefix) {
        const err = new Error(
          `Cannot traverse '..' through non-existent directory in config symlink target: ${configFile}`
        );
        err.code = 'EINVAL';
        throw err;
      }
      const curStat = fs.statSync(curPath);
      if (!curStat.isDirectory()) {
        const err = new Error(`ENOTDIR: not a directory, scandir '${curPath}'`);
        err.code = 'ENOTDIR';
        throw err;
      }
      curPath = path.dirname(curPath);
      continue;
    }

    if (hasMissingPrefix) {
      curPath = path.join(curPath, seg);
      continue;
    }

    const candidate = path.join(curPath, seg);
    let candStat = null;
    try {
      candStat = fs.lstatSync(candidate);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        curPath = candidate;
        hasMissingPrefix = true;
        continue;
      }
      throw err;
    }

    if (candStat.isSymbolicLink()) {
      hops += 1;
      if (hops > MAX_SYMLINK_HOPS) {
        const loopErr = new Error(`Too many symbolic links encountered resolving config path: ${configFile}`);
        loopErr.code = 'ELOOP';
        throw loopErr;
      }
      const nextTarget = fs.readlinkSync(candidate);
      if (pending.length === 0 && hasTrailingSeparator(nextTarget)) {
        expectsDir = true;
      }
      if (path.isAbsolute(nextTarget)) {
        let root = path.parse(nextTarget).root;
        if (process.platform === 'win32' && (root === '\\' || root === '/')) {
          root = path.parse(curPath).root || root;
        }
        curPath = root;
        const targetSegs = splitPathSegments(nextTarget.slice(path.parse(nextTarget).root.length));
        pending.unshift(...targetSegs);
      } else {
        const targetSegs = splitPathSegments(nextTarget);
        pending.unshift(...targetSegs);
      }
      continue;
    }

    if (pending.length > 0 && !candStat.isDirectory()) {
      const notDirErr = new Error(`ENOTDIR: not a directory, scandir '${candidate}'`);
      notDirErr.code = 'ENOTDIR';
      throw notDirErr;
    }

    curPath = candidate;
  }

  if (expectsDir) {
    const dirErr = new Error(`Config symlink target is a directory: ${curPath}`);
    dirErr.code = 'EISDIR';
    throw dirErr;
  }

  if (hasMissingPrefix) {
    return {
      targetPath: curPath,
      targetDir: path.dirname(curPath),
      existingStat: null,
      exists: false,
    };
  }

  const resolvedTarget = fs.realpathSync(curPath);
  const targetStat = fs.statSync(resolvedTarget);
  if (targetStat.isDirectory()) {
    const dirErr = new Error(`Config symlink target is a directory: ${resolvedTarget}`);
    dirErr.code = 'EISDIR';
    throw dirErr;
  }

  return {
    targetPath: resolvedTarget,
    targetDir: path.dirname(resolvedTarget),
    existingStat: targetStat,
    exists: true,
  };
}

function resolveConfigWriteTarget(configFile, configDir) {
  let existingStat = null;
  try {
    existingStat = fs.lstatSync(configFile);
  } catch (statErr) {
    if (statErr?.code !== 'ENOENT') throw statErr;
  }

  if (!existingStat) {
    return {
      targetPath: configFile,
      targetDir: configDir,
      existingStat: null,
      exists: false,
    };
  }

  if (existingStat.isDirectory()) throw Object.assign(new Error(`Config path is a directory: ${configFile}`), { code: 'EISDIR' });

  if (!existingStat.isSymbolicLink()) {
    return {
      targetPath: configFile,
      targetDir: configDir,
      existingStat,
      exists: true,
    };
  }

  // Resolve symlink components left-to-right in filesystem order (up to MAX_SYMLINK_HOPS)
  // so symlinks before '..' match kernel resolution and dangling targets resolve accurately.
  const startDir = fs.realpathSync(path.dirname(configFile));
  const initialLinkTarget = fs.readlinkSync(configFile);
  return resolveSymlinkLeftToRight(configFile, startDir, initialLinkTarget);
}

/**
 * The existing entry a config write would replace (links followed in filesystem order, as the writer
 * does), or null when there is nothing there (with `planned`, the path the writer would create). A
 * non-regular entry is returned too, so its backup fails and the reset needs an override.
 */
export function resolveExistingConfigFile(configFile, { planned = false } = {}) {
  try {
    const target = resolveConfigWriteTarget(configFile, path.dirname(configFile));
    return target.exists || planned ? target.targetPath : null;
  } catch {
    return null;
  }
}

function readExistingConfigStrict(targetPath, displayPath) {
  // Runs under the writer lock, so a FIFO here must fail instead of blocking every other writer.
  const C = fs.constants;
  const fd = fs.openSync(targetPath, C.O_RDONLY | (C.O_NONBLOCK ?? 0) | (C.O_NOFOLLOW ?? 0));
  let bytes;
  try {
    if (!fs.fstatSync(fd).isFile()) {
      throw Object.assign(new Error(`Existing config (${displayPath}) is not a regular file`), { code: 'ECONFIGINVALID' });
    }
    bytes = fs.readFileSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  let parsed;
  try {
    parsed = JSON.parse(bytes.toString('utf8'));
  } catch (parseErr) {
    // Never forward raw JSON.parse error messages verbatim — they can quote unquoted file content/credentials.
    const rawMsg = String(parseErr?.message || '');
    const lineColMatch = /line\s+(\d+)\s+column\s+(\d+)/i.exec(rawMsg);
    const posMatch = /position\s+(\d+)/i.exec(rawMsg);
    let locSuffix = '';
    if (lineColMatch) {
      locSuffix = ` at line ${lineColMatch[1]} column ${lineColMatch[2]}`;
    } else if (posMatch) {
      locSuffix = ` at position ${posMatch[1]}`;
    }
    throw Object.assign(new Error(`Failed to parse config file ${displayPath} (invalid JSON${locSuffix})`), { code: 'ECONFIGPARSE' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error(`Existing config (${displayPath}) must be a JSON object`), { code: 'ECONFIGINVALID' });
  }
  return { config: normalizeConfig(parsed), hash: crypto.createHash('sha256').update(bytes).digest('hex') };
}

/**
 * @param {Record<string, unknown>} input
 * @param {{ configDir?: string, env?: Record<string, string | undefined>, replace?: boolean, keepRemoteDisabled?: boolean, expectedFields?: Record<string, unknown>, expectedHash?: string | null, expectedTarget?: string | null, expectedAncestor?: { path: string, dev: bigint, ino: bigint } | null, fsOps?: typeof fs, platform?: string }} [opts]
 * @param {{ replace?: boolean }} [mode]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 */
function writeConfigAtomic(input, opts = {}, mode = {}) {
  // Serialize read-merge-write across processes: otherwise a save that read the old file could finish
  // after `hm config remote-control off` and silently switch it back on.
  const configDir = resolveConfigDir(opts);
  const configFile = path.join(configDir, 'config.json');
  const failure = (error, code) => ({
    ok: /** @type {const} */ (false),
    error,
    code,
    config: normalizeConfig(input),
    path: configFile,
  });
  const bindingError = input && Object.hasOwn(input, 'keybindings') && checkKeybindings(input.keybindings).error;
  if (bindingError) return failure(bindingError, 'EINVAL');
  let release;
  let target;
  // Lock and write the physical file: a directory link that moves after the check cannot redirect either.
  const physical = (t) => { const p = physicalPath(t.targetPath); return { ...t, physicalResolved: p !== null, targetPath: p ?? t.targetPath, targetDir: path.dirname(p ?? t.targetPath) }; };
  try {
    // Lock the file actually written, so every symlink alias of it contends for the same lock.
    target = resolveConfigWriteTarget(configFile, configDir);
    target = physical(target);
    // Check before mkdir so a redirected or dangling missing dir is never created as a side effect.
    if ((typeof opts.expectedTarget === 'string' && (!target.physicalResolved || target.targetPath !== opts.expectedTarget)) || !matchesPinnedAncestor(opts.expectedAncestor)) return failure('Config changed. Reload the config and try again.', 'ECONFLICT');
    fs.mkdirSync(target.targetDir, { recursive: true });
    const lockPath = `${target.targetPath}.lock`;
    release = acquireWriterLock(lockPath, { waitMs: 2000, requireDeadOwner: true });
    if (!release) {
      // Never write unlocked. An unwritable directory is reported as such rather than as contention.
      fs.accessSync(target.targetDir, fs.constants.W_OK);
      return failure(`Config is locked by another hm process (${lockPath}). Try again; if no hm process is running, delete that file.`, 'ECONFIGLOCKED');
    }
    // Look again under the lock: another writer may have created the file while this one waited.
    const locked = physical(resolveConfigWriteTarget(configFile, configDir));
    if (locked.targetPath !== target.targetPath) {
      release();
      return failure(`Config path changed while waiting for the lock (${configFile}). Try again.`, 'ECONFIGLOCKED');
    }
    target = locked;
  } catch (err) {
    release?.();
    return failure(err?.message || String(err), err?.code || null);
  }
  try {
    // The locked target is passed on: resolving the symlink again could pick a different, unlocked file.
    return writeConfigLocked(input, opts, { ...mode, target });
  } finally {
    release();
  }
}

/**
 * @param {Record<string, unknown>} input
 * @param {{ configDir?: string, env?: Record<string, string | undefined>, replace?: boolean, keepRemoteDisabled?: boolean, expectedFields?: Record<string, unknown>, expectedHash?: string | null, expectedTarget?: string | null, expectedAncestor?: { path: string, dev: bigint, ino: bigint } | null, fsOps?: typeof fs, platform?: string }} [opts]
 * @param {{ replace?: boolean, target?: any }} [mode]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 */
function writeConfigLocked(input, opts = {}, { replace = false, target: lockedTarget } = {}) {
  const configDir = resolveConfigDir(opts);
  const configFile = path.join(configDir, 'config.json');
  const shouldReplace = Boolean(replace || opts?.replace === true);
  let next = normalizeConfig(input);

  try {
    const target = lockedTarget || resolveConfigWriteTarget(configFile, configDir);

    // On POSIX, atomic rename would otherwise silently replace a read-only (0444) config file.
    if (process.platform !== 'win32' && target.exists) {
      fs.accessSync(target.targetPath, fs.constants.W_OK);
      if (target.existingStat && (target.existingStat.mode & 0o222) === 0) {
        throw Object.assign(new Error(`EACCES: permission denied, open '${target.targetPath}'`), { code: 'EACCES' });
      }
    }
    if ((typeof opts.expectedTarget === 'string' && (physicalPath(target.targetPath) !== opts.expectedTarget || physicalPath(resolveConfigWriteTarget(configFile, configDir).targetPath) !== opts.expectedTarget)) || !matchesPinnedAncestor(opts.expectedAncestor)) throw Object.assign(new Error('Config changed. Reload the config and try again.'), { code: 'ECONFLICT' });

    let expectedHash = null;
    if (shouldReplace) {
      expectedHash = opts.expectedHash === undefined
        ? (target.exists ? readFileHash(target.targetPath) : null)
        : opts.expectedHash;
    } else {
      let existing = createDefaultConfig();
      if (target.exists) {
        const snapshot = readExistingConfigStrict(target.targetPath, configFile);
        existing = snapshot.config;
        expectedHash = snapshot.hash;
      } else if (!hasExplicitConfigDir(opts)) {
        // Migration may leave the legacy file as the only copy; preserve its settings.
        const legacyText = readRegularConfigNoFollow(path.join(getLegacyConfigDir(opts?.env ? { env: opts.env } : undefined), 'config.json'));
        if (legacyText !== null) existing = parseConfigText(legacyText) || existing;
      }
      if (opts.expectedHash !== undefined && expectedHash !== opts.expectedHash) {
        throw Object.assign(new Error('Config changed. Reload the config and try again.'), { code: 'ECONFLICT' });
      }
      // A patch that replaces a collection (for example a pin map) depends on the caller's
      // earlier read. Compare those fields under the lock before merging the patch.
      for (const [key, value] of Object.entries(opts.expectedFields || {})) {
        if (!jsonDeepEqual(existing[key], value)) {
          throw Object.assign(new Error(`Config setting ${key} changed. Reload the config and try again.`), { code: 'ECONFLICT' });
        }
      }
      const cleanPatch = sanitizeConfigInput(input);
      const mergedInput = { ...existing, ...cleanPatch };
      if (Object.hasOwn(cleanPatch, 'ui') && cleanPatch.ui && typeof cleanPatch.ui === 'object' && !Array.isArray(cleanPatch.ui)) {
        mergedInput.ui = mergeUiObjects(existing.ui, cleanPatch.ui);
      }
      if (Object.hasOwn(cleanPatch, 'backup') && cleanPatch.backup && typeof cleanPatch.backup === 'object' && !Array.isArray(cleanPatch.backup)) {
        mergedInput.backup = mergeBackupConfig(existing.backup, cleanPatch.backup);
      }
      if (Object.hasOwn(cleanPatch, 'discover') && cleanPatch.discover && typeof cleanPatch.discover === 'object' && !Array.isArray(cleanPatch.discover)) {
        mergedInput.discover = mergeDiscoverConfig(existing.discover, cleanPatch.discover);
      }
      next = normalizeConfig(mergedInput);
    }

    // A remote session may never turn remote control back on; judged here, under the lock, fail-closed.
    if (opts.keepRemoteDisabled && loadRemoteControlConfig(opts).remoteControlEnabled === false) {
      next.remoteControlEnabled = false;
    }
    // A new marker on every switch-off lets a running server notice even if it is switched back on at
    // once. It lives beside config.json so that a reset or a backup restore cannot roll it back.
    // Validated before anything is written; published only after the disabled config is on disk.
    const rawMarkerPath = next.remoteControlEnabled === false ? revocationMarkerPath(configDir, target.targetPath) : null;
    const markerPath = rawMarkerPath ? (physicalPath(rawMarkerPath) ?? rawMarkerPath) : null;
    let markerHash = null;
    if (markerPath) {
      const held = readRevocationMarker(markerPath);
      // Never overwrite something that is not a marker we wrote (including any symlink).
      const replaceable = !held.refused && (held.text === null ? held.err?.code === 'ENOENT' : /^[0-9a-f-]{36}$/i.test(held.text.trim()));
      if (!replaceable) {
        throw new Error(`Refusing to overwrite ${markerPath}: it is not an hm revocation marker.`);
      }
      if (held.text !== null) markerHash = crypto.createHash('sha256').update(held.text).digest('hex');
    }

    const payload = JSON.stringify(next, null, 2) + '\n';
    fs.mkdirSync(target.targetDir, { recursive: true });
    if (process.platform !== 'win32') {
      fs.accessSync(target.targetDir, fs.constants.W_OK);
    }

    // Clamp replacement permissions to owner-only so group/other never gain read access to config credentials.
    const clampedMode =
      process.platform !== 'win32' && target.exists && target.existingStat
        ? (target.existingStat.mode & 0o600) || 0o600
        : 0o600;
    // `fsOps` and `platform` are test seams for the rename retry.
    const renameOpts = { retryDelaysMs: CONFIG_RENAME_RETRY_DELAYS_MS, fsOps: opts.fsOps, platform: opts.platform };
    const beforePublish = lockedTarget ? () => { if (physicalPath(resolveConfigWriteTarget(configFile, configDir).targetPath) !== target.targetPath || !matchesPinnedAncestor(opts.expectedAncestor)) throw Object.assign(new Error('Config changed. Reload the config and try again.'), { code: 'ECONFLICT' }); } : undefined;
    writeFileAtomic(target.targetPath, payload, {
      ...renameOpts,
      beforePublish,
      expectedHash,
      mode: clampedMode,
      mkdir: false,
      tmpPrefix: '.config',
    });
    // Config first, marker second, both under the writer lock: a server that can see the new marker
    // can then only read a config that already says off.
    if (markerPath) {
      writeFileAtomic(markerPath, `${crypto.randomUUID()}\n`, { ...renameOpts, beforePublish: () => { if (physicalPath(markerPath) !== markerPath) throw Object.assign(new Error('Config changed. Reload the config and try again.'), { code: 'ECONFLICT' }); }, expectedHash: markerHash, mode: 0o600, tmpPrefix: '.remote-revocation' });
    }
    return { ok: true, config: next, path: configFile };
  } catch (err) {
    return {
      ok: false,
      error: err?.message || String(err),
      code: err?.code || null,
      config: next,
      path: configFile,
    };
  }
}

/**
 * Atomically persist a config patch to disk (temp file + rename) and return
 * a structured result so callers can surface write errors cleanly.
 *
 * @param {Record<string, unknown>} patch
 * @param {{ configDir?: string, replace?: boolean, keepRemoteDisabled?: boolean, expectedFields?: Record<string, unknown>, expectedHash?: string | null, expectedTarget?: string | null, expectedAncestor?: { path: string, dev: bigint, ino: bigint } | null, fsOps?: typeof fs, platform?: string }} [opts]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 * @feature config-writes
 * @boundary Validates and atomically persists partial config.json updates with symlink traversal protection and structured error reporting.
 */
export function saveConfigSafe(patch, opts = {}) {
  return writeConfigAtomic(patch, opts, { replace: Boolean(opts?.replace === true) });
}

/**
 * Atomically replace config.json with `{ ...DEFAULT_CONFIG, ...(sanitized nextConfig) }`
 * without merging obsolete or unknown keys from any existing config file.
 *
 * @param {Record<string, unknown>} nextConfig
 * @param {{ configDir?: string, keepRemoteDisabled?: boolean, expectedHash?: string | null, expectedTarget?: string | null, expectedAncestor?: { path: string, dev: bigint, ino: bigint } | null }} [opts]
 * @returns {{ ok: true, config: import('./types.js').HmConfig, path: string } | { ok: false, error: string, code: string | null, config: import('./types.js').HmConfig, path: string }}
 * @feature config-writes
 * @boundary Atomically replaces config.json with a normalized full configuration object without preserving stale or unknown keys.
 */
export function replaceConfigSafe(nextConfig, opts = {}) {
  return writeConfigAtomic(nextConfig, opts, { replace: true });
}

export function saveConfig(patch, opts = {}) {
  return saveConfigSafe(patch, opts);
}
