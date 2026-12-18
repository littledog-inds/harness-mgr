import net from 'node:net';
import { HM_GITHUB_REPO } from './app-version.js';

const { isIP } = net;

export const FEED_BASE_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/feeds`;
export const MAX_CUSTOM_DISCOVER_FEEDS = 32;
export const MAX_FEED_URL_LENGTH = 2048;

const FEED_ID_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CTRL_OR_WS_RE = /[\s\x00-\x1f\x7f]/;

/**
 * @typedef {{
 *   id: string,
 *   kind: 'builtin-local' | 'builtin-remote',
 *   label: string,
 *   shortLabel: string,
 *   description: string,
 *   defaultEnabled: boolean,
 *   url: string | null,
 * }} BuiltinDiscoverFeedDef
 */

/** @type {readonly BuiltinDiscoverFeedDef[]} */
export const BUILTIN_DISCOVER_FEEDS = Object.freeze([
  Object.freeze({
    id: 'essential',
    kind: 'builtin-local',
    label: 'Essential',
    shortLabel: 'Essential',
    description: 'Core HM utilities and foundational top harnesses',
    defaultEnabled: true,
    url: null,
  }),
  Object.freeze({
    id: 'for-you',
    kind: 'builtin-local',
    label: 'For You',
    shortLabel: 'For You',
    description: 'Tools and extensions matching your installed harnesses',
    defaultEnabled: true,
    url: null,
  }),
  Object.freeze({
    id: 'github-breakouts',
    kind: 'builtin-remote',
    label: 'GitHub Breakouts',
    shortLabel: 'Breakouts',
    description: 'Age-adjusted GitHub repository velocity and active releases',
    defaultEnabled: true,
    url: `${FEED_BASE_URL}/github-breakouts.json`,
  }),
  Object.freeze({
    id: 'hackernews',
    kind: 'builtin-remote',
    label: 'Hacker News',
    shortLabel: 'HN',
    description: 'Show HN and agentic developer tool discussions',
    defaultEnabled: false,
    url: `${FEED_BASE_URL}/hackernews.json`,
  }),
  Object.freeze({
    id: 'npm-brew-movers',
    kind: 'builtin-remote',
    label: 'npm & Brew Movers',
    shortLabel: 'npm/Brew',
    description: 'Adoption spikes across npm, Homebrew, PyPI, and Crates.io',
    defaultEnabled: false,
    url: `${FEED_BASE_URL}/npm-brew-movers.json`,
  }),
  Object.freeze({
    id: 'mcp-skills-registries',
    kind: 'builtin-remote',
    label: 'MCP & Skills',
    shortLabel: 'MCP/Skills',
    description: 'Trending entries from MCP and Agent Skill registries',
    defaultEnabled: false,
    url: `${FEED_BASE_URL}/mcp-skills-registries.json`,
  }),
  Object.freeze({
    id: 'lobsters',
    kind: 'builtin-remote',
    label: 'Lobste.rs',
    shortLabel: 'Lobsters',
    description: 'Lobste.rs AI and CLI developer links',
    defaultEnabled: false,
    url: `${FEED_BASE_URL}/lobsters.json`,
  }),
  Object.freeze({
    id: 'trusted-orgs',
    kind: 'builtin-remote',
    label: 'Trusted Orgs',
    shortLabel: 'Orgs',
    description: 'New repositories and releases from high-signal orgs',
    defaultEnabled: false,
    url: `${FEED_BASE_URL}/trusted-orgs.json`,
  }),
]);

export const BUILTIN_DISCOVER_FEED_IDS = Object.freeze(BUILTIN_DISCOVER_FEEDS.map((f) => f.id));
export const BUILTIN_DISCOVER_FEED_MAP = new Map(BUILTIN_DISCOVER_FEEDS.map((f) => [f.id, f]));

/** @type {import('./types.js').HmDiscoverFeedsConfig} */
export const DEFAULT_DISCOVER_FEEDS_CONFIG = /** @type {any} */ (Object.freeze({
  essential: true,
  'for-you': true,
  'github-breakouts': true,
  hackernews: false,
  'npm-brew-movers': false,
  'mcp-skills-registries': false,
  lobsters: false,
  'trusted-orgs': false,
  custom: Object.freeze([]),
}));

/** @type {import('./types.js').HmDiscoverConfig} */
export const DEFAULT_DISCOVER_CONFIG = Object.freeze({
  feeds: DEFAULT_DISCOVER_FEEDS_CONFIG,
});

function copyPlainRecord(val) {
  /** @type {Record<string, unknown>} */
  const out = {};
  if (!val || typeof val !== 'object' || Array.isArray(val)) return out;
  const proto = Object.getPrototypeOf(val);
  if (proto !== Object.prototype && proto !== null) return out;
  for (const [k, v] of Object.entries(val)) {
    if (FORBIDDEN_KEYS.has(k) || v === undefined) continue;
    Object.defineProperty(out, k, {
      value: v,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

function stripFeedLabel(raw, maxLen = 64) {
  if (typeof raw !== 'string') return '';
  const cleaned = raw
    .replace(/\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g, '')
    .replace(/\x1b\[[0-9;?]*[ -/]*[@-~]/g, '')
    .replace(/[\x00-\x1f\x7f\x80-\x9f]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

function parseIpv4Quad(host) {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = [];
  for (const p of parts) {
    if (!/^(?:0|[1-9]\d{0,2})$/.test(p)) return null;
    const n = Number(p);
    if (!Number.isInteger(n) || n < 0 || n > 255) return null;
    nums.push(n);
  }
  return nums;
}

function isDisallowedIpv4(nums) {
  if (!nums) return false;
  const [a, b] = nums;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;
  if (a === 169 && b === 254) return true;
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && b === 168) return true;
  if (a >= 224) return true;
  return false;
}

function isNumericOrNonDecimalIpv4Host(host) {
  if (/^\d+$/.test(host) || /^0x[0-9a-f]+$/i.test(host)) return true;
  const parts = host.split('.');
  if (parts.length >= 2 && parts.length <= 4 && parts.every((p) => /^(?:0x[0-9a-f]+|0[0-7]+|\d+)$/i.test(p))) {
    return !parseIpv4Quad(host);
  }
  return false;
}

function isDisallowedHost(rawHost, allowLoopback = false) {
  const bare = String(rawHost || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!bare || bare.includes('%')) return true;
  if (allowLoopback && (bare === 'localhost' || bare === '127.0.0.1' || bare === '::1')) {
    return false;
  }
  if (bare === 'localhost' || bare.endsWith('.localhost') || bare.endsWith('.local') || bare.endsWith('.internal')) {
    return true;
  }
  if (bare === 'metadata.google.internal' || bare === 'metadata') return true;
  if (isNumericOrNonDecimalIpv4Host(bare)) return true;
  const ipVer = isIP(bare);
  if (ipVer === 4) return isDisallowedIpv4(parseIpv4Quad(bare));
  if (ipVer === 6) {
    if (bare === '::' || bare === '::1') return true;
    const mapped = bare.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/i);
    if (mapped) return isDisallowedIpv4(parseIpv4Quad(mapped[1]));
    const firstWord = bare.split(':')[0];
    if (/^[0-9a-f]{1,4}$/i.test(firstWord)) {
      const val = Number.parseInt(firstWord, 16);
      // fc00::/7 (ULA), fe80::/10 (link-local), ff00::/8 (multicast)
      if ((val & 0xfe00) === 0xfc00 || (val & 0xffc0) === 0xfe80 || (val & 0xff00) === 0xff00) return true;
    }
    if (bare.startsWith('::ffff:')) return true;
  }
  return false;
}

/**
 * Validate a custom Discover feed URL (HTTPS-only, no credentials, no private/loopback/link-local hosts).
 *
 * @param {unknown} rawUrl
 * @param {{ allowLoopback?: boolean }} [opts]
 * @returns {{ ok: true, url: string } | { ok: false, error: string, code: string }}
 */
export function validateCustomFeedUrl(rawUrl, opts = {}) {
  if (typeof rawUrl !== 'string') {
    return { ok: false, error: 'Feed URL must be a string.', code: 'INVALID_FEED_URL' };
  }
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > MAX_FEED_URL_LENGTH || CTRL_OR_WS_RE.test(trimmed)) {
    return { ok: false, error: 'Feed URL must be a valid non-empty https:// URL without spaces or control characters.', code: 'INVALID_FEED_URL' };
  }
  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    return { ok: false, error: 'Feed URL is not a valid URL.', code: 'INVALID_FEED_URL' };
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) {
    return { ok: false, error: 'Custom feeds must use https://.', code: 'INVALID_FEED_URL' };
  }
  if (parsed.username || parsed.password) {
    return { ok: false, error: 'Feed URL must not include embedded credentials.', code: 'INVALID_FEED_URL' };
  }
  if (isDisallowedHost(parsed.hostname, opts.allowLoopback === true)) {
    return { ok: false, error: `Refused private, loopback, or local feed host "${parsed.hostname}".`, code: 'INVALID_FEED_URL' };
  }
  return { ok: true, url: parsed.toString() };
}

/**
 * Validate a custom feed ID slug (cannot collide with built-ins or `all`).
 *
 * @param {unknown} rawId
 * @returns {string | null}
 */
export function normalizeCustomFeedId(rawId) {
  if (typeof rawId !== 'string') return null;
  const id = rawId.trim().toLowerCase();
  if (!FEED_ID_RE.test(id) || FORBIDDEN_KEYS.has(id) || id === 'all' || BUILTIN_DISCOVER_FEED_MAP.has(id)) {
    return null;
  }
  return id;
}

/**
 * Derive a deterministic safe custom feed ID from a feed payload ID or URL.
 *
 * @param {string} url
 * @param {string | null} [payloadFeedId]
 * @param {Set<string>} [existingIds]
 * @returns {string}
 */
export function deriveCustomFeedId(url, payloadFeedId = null, existingIds = new Set()) {
  const fromPayload = normalizeCustomFeedId(payloadFeedId);
  let base = fromPayload;
  if (!base) {
    try {
      const u = new URL(url);
      const rawSlug = `${u.hostname}${u.pathname.replace(/\.json$/i, '')}`
        .toLowerCase()
        .replace(/[^a-z0-9._-]+/g, '-')
        .replace(/^[._-]+|[._-]+$/g, '')
        .slice(0, 40);
      base = normalizeCustomFeedId(rawSlug) || 'custom-feed';
    } catch {
      base = 'custom-feed';
    }
  }
  if (!existingIds.has(base)) return base;
  for (let i = 2; i < 1000; i++) {
    const suffix = `-${i}`;
    const candidate = `${base.slice(0, 48 - suffix.length)}${suffix}`;
    if (!existingIds.has(candidate) && !BUILTIN_DISCOVER_FEED_MAP.has(candidate)) {
      return candidate;
    }
  }
  return `custom-${Date.now()}`;
}

function normalizeCustomFeedEntries(rawCustom) {
  if (!Array.isArray(rawCustom)) return [];
  /** @type {import('./types.js').HmCustomDiscoverFeed[]} */
  const out = [];
  const seenIds = new Set();
  const seenUrls = new Set();
  for (const entry of rawCustom) {
    if (out.length >= MAX_CUSTOM_DISCOVER_FEEDS) break;
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
    const rec = /** @type {Record<string, unknown>} */ (entry);
    const urlCheck = validateCustomFeedUrl(rec.url);
    if (!urlCheck.ok) continue;
    const id = normalizeCustomFeedId(rec.id) || deriveCustomFeedId(urlCheck.url, null, seenIds);
    if (seenIds.has(id) || seenUrls.has(urlCheck.url)) continue;
    seenIds.add(id);
    seenUrls.add(urlCheck.url);
    const label = stripFeedLabel(rec.label, 48);
    const addedAt =
      typeof rec.addedAt === 'string' &&
      rec.addedAt.trim().length <= 40 &&
      !CTRL_CHAR_RE.test(rec.addedAt) &&
      Number.isFinite(Date.parse(rec.addedAt))
        ? rec.addedAt.trim()
        : undefined;
    out.push({
      id,
      url: urlCheck.url,
      enabled: rec.enabled !== false,
      ...(label ? { label } : {}),
      ...(addedAt ? { addedAt } : {}),
    });
  }
  return out;
}

/**
 * Strictly normalize `config.discover` (`discover.feeds` built-in toggles + custom HTTPS feeds).
 *
 * @param {unknown} raw
 * @returns {import('./types.js').HmDiscoverConfig}
 */
export function normalizeDiscoverConfig(raw) {
  const src = copyPlainRecord(raw);
  const rawFeeds = copyPlainRecord(src.feeds);
  /** @type {Record<string, any>} */
  const feeds = { ...rawFeeds };
  for (const def of BUILTIN_DISCOVER_FEEDS) {
    feeds[def.id] = typeof rawFeeds[def.id] === 'boolean' ? rawFeeds[def.id] : def.defaultEnabled;
  }
  feeds.custom = normalizeCustomFeedEntries(rawFeeds.custom);
  return {
    ...src,
    feeds: /** @type {import('./types.js').HmDiscoverFeedsConfig} */ (feeds),
  };
}

/**
 * Deep-merge a partial `discover` patch onto existing normalized `discover` config.
 *
 * @param {unknown} existingDiscover
 * @param {unknown} rawPatchDiscover
 * @returns {import('./types.js').HmDiscoverConfig}
 */
export function mergeDiscoverConfig(existingDiscover, rawPatchDiscover) {
  const base = normalizeDiscoverConfig(existingDiscover);
  const patch = copyPlainRecord(rawPatchDiscover);
  if (!Object.hasOwn(patch, 'feeds') || !patch.feeds || typeof patch.feeds !== 'object' || Array.isArray(patch.feeds)) {
    return normalizeDiscoverConfig({ ...base, ...patch });
  }
  const mergedFeeds = {
    ...copyPlainRecord(base.feeds),
    ...copyPlainRecord(patch.feeds),
  };
  return normalizeDiscoverConfig({ ...base, ...patch, feeds: mergedFeeds });
}

/**
 * Return all configured built-in and custom feeds with effective enabled state.
 *
 * @param {Record<string, any> | null | undefined} config
 */
export function listConfiguredFeeds(config) {
  const norm = normalizeDiscoverConfig(config?.discover);
  const feeds = norm.feeds;
  /** @type {Array<{ id: string, kind: 'builtin-local' | 'builtin-remote' | 'custom', builtin: boolean, remote: boolean, label: string, shortLabel: string, description: string, defaultEnabled: boolean, enabled: boolean, url: string | null, addedAt: string | null }>} */
  const items = BUILTIN_DISCOVER_FEEDS.map((def) => ({
    id: def.id,
    kind: def.kind,
    builtin: true,
    remote: def.kind === 'builtin-remote',
    label: def.label,
    shortLabel: def.shortLabel,
    description: def.description,
    defaultEnabled: def.defaultEnabled,
    enabled: Boolean(feeds[def.id]),
    url: def.url,
    addedAt: null,
  }));
  for (const custom of feeds.custom || []) {
    items.push({
      id: custom.id,
      kind: /** @type {'custom'} */ ('custom'),
      builtin: false,
      remote: true,
      label: custom.label || custom.id,
      shortLabel: (custom.label || custom.id).slice(0, 14),
      description: 'Custom HTTPS JSON discovery feed',
      defaultEnabled: false,
      enabled: custom.enabled !== false,
      url: custom.url,
      addedAt: custom.addedAt || null,
    });
  }
  return items;
}

/**
 * Return currently enabled feeds (built-in local, built-in remote, and custom).
 *
 * @param {Record<string, any> | null | undefined} config
 */
export function getSubscribedFeeds(config) {
  return listConfiguredFeeds(config).filter((f) => f.enabled);
}

/**
 * Return only currently enabled remote/custom feeds that have a fetchable HTTPS URL.
 *
 * @param {Record<string, any> | null | undefined} config
 */
export function getSubscribedRemoteFeeds(config) {
  return listConfiguredFeeds(config).filter((f) => f.enabled && f.remote && typeof f.url === 'string' && f.url);
}

/**
 * Look up a configured built-in or custom feed by case-insensitive ID or custom URL.
 *
 * @param {Record<string, any> | null | undefined} config
 * @param {string} idOrUrl
 */
export function findConfiguredFeed(config, idOrUrl) {
  const needle = typeof idOrUrl === 'string' ? idOrUrl.trim() : '';
  if (!needle) return null;
  const lower = needle.toLowerCase();
  const all = listConfiguredFeeds(config);
  return all.find((f) => f.id.toLowerCase() === lower || (f.url && f.url === needle)) || null;
}

const DISCOVER_CFG_USAGE = 'hm config discover <show|enable|disable|reset> [feedId]';
const DISCOVER_CFG_EXAMPLES = [
  'hm config discover show',
  'hm config discover enable hackernews',
  'hm config discover disable github-breakouts',
  'hm config discover reset',
];

/**
 * Format `config.discover` as a compact one-line summary for `hm config show` and TUI Preferences.
 *
 * @param {unknown} rawDiscover
 * @returns {string}
 */
export function formatDiscoverFeedsSummary(rawDiscover) {
  const norm = normalizeDiscoverConfig(rawDiscover);
  const feeds = norm.feeds;
  const enabledBuiltins = BUILTIN_DISCOVER_FEEDS.filter((def) => Boolean(feeds[def.id])).map((def) => def.id);
  const customList = Array.isArray(feeds.custom) ? feeds.custom : [];
  const enabledCustom = customList.filter((f) => f.enabled !== false).length;
  const preview = enabledBuiltins.length > 0 ? ` (${enabledBuiltins.slice(0, 3).join(', ')}${enabledBuiltins.length > 3 ? ', ...' : ''})` : '';
  return `${enabledBuiltins.length}/${BUILTIN_DISCOVER_FEEDS.length} built-in · ${enabledCustom}/${customList.length} custom${preview}`;
}

/**
 * Parse and validate `hm config discover` / `discover-feeds` / `discover.feeds.<id>` subcommands.
 *
 * @param {string} rawKey
 * @param {string[]} args
 * @param {unknown} currentRaw
 * @returns {{ ok: boolean, mode?: 'show' | 'set', error?: string, isMissingArg?: boolean, usage?: string, examples?: string[], value?: any, nextDiscover?: import('./types.js').HmDiscoverConfig, message?: string }}
 */
export function parseDiscoverConfigCommand(rawKey, args, currentRaw) {
  const norm = normalizeDiscoverConfig(currentRaw);
  const key = String(rawKey || '').toLowerCase();
  const a0 = typeof args[0] === 'string' ? args[0].trim() : '';
  const a1 = typeof args[1] === 'string' ? args[1].trim() : '';

  if (key.startsWith('discover.feeds.')) {
    const feedId = key.slice('discover.feeds.'.length).trim();
    const target = BUILTIN_DISCOVER_FEED_MAP.get(feedId);
    if (!target) {
      return { ok: false, error: `Unknown built-in discover feed "${stripFeedLabel(feedId, 48)}".`, usage: 'hm config discover.feeds.<id> <on|off>', examples: ['hm config discover.feeds.hackernews on'] };
    }
    if (!a0) {
      return { ok: false, isMissingArg: true, error: `Missing <on|off> value for "${feedId}".`, usage: `hm config discover.feeds.${feedId} <on|off>`, examples: [`hm config discover.feeds.${feedId} on`] };
    }
    const low = a0.toLowerCase();
    if (low !== 'on' && low !== 'off' && low !== 'true' && low !== 'false') {
      return { ok: false, error: `Invalid setting "${stripFeedLabel(a0, 48)}". Expected \`on\` or \`off\`.`, usage: `hm config discover.feeds.${feedId} <on|off>`, examples: [`hm config discover.feeds.${feedId} on`] };
    }
    const enabled = low === 'on' || low === 'true';
    const nextDiscover = mergeDiscoverConfig(norm, { feeds: { [feedId]: enabled } });
    return { ok: true, mode: 'set', nextDiscover, message: `Discover feed "${feedId}" ${enabled ? 'enabled' : 'disabled'}` };
  }

  const sub = a0.toLowerCase();
  if (!sub || sub === 'show') {
    return { ok: true, mode: 'show', value: norm, message: `Discover feeds: ${formatDiscoverFeedsSummary(norm)}` };
  }
  if (sub === 'reset' || sub === 'default') {
    return { ok: true, mode: 'set', nextDiscover: DEFAULT_DISCOVER_CONFIG, message: 'Discover feeds reset to defaults' };
  }
  if (sub === 'enable' || sub === 'disable') {
    if (!a1) {
      return { ok: false, isMissingArg: true, error: `Missing feed ID for \`hm config discover ${sub}\`.`, usage: DISCOVER_CFG_USAGE, examples: DISCOVER_CFG_EXAMPLES };
    }
    const target = findConfiguredFeed({ discover: norm }, a1);
    if (!target) {
      return { ok: false, error: `Unknown discover feed "${stripFeedLabel(a1, 48)}".`, usage: DISCOVER_CFG_USAGE, examples: DISCOVER_CFG_EXAMPLES };
    }
    const enable = sub === 'enable';
    const nextDiscover = target.builtin
      ? mergeDiscoverConfig(norm, { feeds: { [target.id]: enable } })
      : mergeDiscoverConfig(norm, { feeds: { custom: (norm.feeds.custom || []).map((c) => (c.id === target.id ? { ...c, enabled: enable } : c)) } });
    return { ok: true, mode: 'set', nextDiscover, message: `Discover feed "${target.id}" ${enable ? 'enabled' : 'disabled'}` };
  }
  return { ok: false, error: `Unknown discover config action "${stripFeedLabel(a0, 48)}". Use show, enable, disable, or reset.`, usage: DISCOVER_CFG_USAGE, examples: DISCOVER_CFG_EXAMPLES };
}
