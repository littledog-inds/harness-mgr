/**
 * Versioned Feed JSON schema, strict sanitizer, and validator for multi-source discovery feeds.
 * Zero runtime npm dependencies; Node built-ins only.
 */

import { dataVersion } from './data-version.js';
import { isPlainObject } from './json-equal.js';

export const FEED_SCHEMA_VERSION = 1;
export const MAX_FEED_BYTES = 256 * 1024; // 256 KiB per feed snapshot
export const MAX_FEED_ITEMS = 100;
export const MAX_FEED_URL_LENGTH = 2048;
export const MAX_FEED_SIGNALS_KEYS = 16;

export const BUILTIN_FEED_IDS = Object.freeze([
  'github-breakouts',
  'hackernews',
  'npm-brew-movers',
  'mcp-skills-registries',
  'lobsters',
  'trusted-orgs',
]);

export const FEED_CATEGORIES = Object.freeze([
  'apps',
  'utilities',
  'mcps',
  'skills',
  'lsps',
  'harnesses',
]);

export const DEFAULT_FEED_ITEM_HOSTS = Object.freeze(
  new Set([
    'github.com',
    'gitlab.com',
    'codeberg.org',
    'www.npmjs.com',
    'npmjs.com',
    'pypi.org',
    'crates.io',
    'formulae.brew.sh',
    'registry.modelcontextprotocol.io',
    'modelcontextprotocol.io',
    'smithery.ai',
    'glama.ai',
    'www.pulsemcp.com',
    'pulsemcp.com',
    'skills.sh',
    'claude.ai',
    'docs.anthropic.com',
    'www.anthropic.com',
    'anthropic.com',
    'news.ycombinator.com',
    'lobste.rs',
    'openai.com',
    'platform.openai.com',
    'docs.astral.sh',
    'astral.sh',
    'zed.dev',
  ]),
);

const BUILTIN_FEED_ID_SET = new Set(BUILTIN_FEED_IDS);
const FEED_CATEGORY_SET = new Set(FEED_CATEGORIES);
const TOP_LEVEL_KEYS = Object.freeze(['schemaVersion', 'feedId', 'updatedAt', 'items']);
const ITEM_KEYS = Object.freeze([
  'id',
  'name',
  'category',
  'url',
  'summary',
  'signals',
  'vettedCatalogId',
  'sourceBadge',
]);
const DISALLOWED_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_FEED_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/;
export const SAFE_ITEM_ID_RE = /^[a-z0-9][a-z0-9._-]{0,79}$/i;
const SAFE_CATALOG_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;
const SAFE_SIGNAL_KEY_RE = /^[A-Za-z0-9_.-]{1,32}$/;
const ISO_UTC_TIMESTAMP_RE = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/;

const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_SINGLE_RE_G = /\x1b[@-Z\\-_]/g;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f]/g;
const C1_CTRL_RE_G = /[\x80-\x9f]/g;
const BIDI_CHAR_RE_G = /[\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/g;
const WHITESPACE_RUN_RE_G = /\s+/g;

const IPV4_LITERAL_RE = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/**
 * Linear-time secret and script-injection detection rules (never echoes matched values).
 * @type {readonly { id: string, re: RegExp }[]}
 */
const SECRET_OR_INJECTION_RULES = Object.freeze([
  { id: 'github-token', re: /\bgh[pousr]_[A-Za-z0-9_]{20,}\b/ },
  { id: 'github-fine-pat', re: /\bgithub_pat_[A-Za-z0-9_]{20,}\b/ },
  { id: 'openai-or-anthropic-key', re: /\bsk-(?:proj|ant)-[A-Za-z0-9_-]{16,}\b/ },
  { id: 'aws-access-key', re: /\bAKIA[0-9A-Z]{16}\b/ },
  { id: 'slack-token', re: /\bxox[baprs]-[A-Za-z0-9-]{10,}\b/ },
  { id: 'npm-token', re: /\bnpm_[A-Za-z0-9]{20,}\b/ },
  { id: 'private-key-pem', re: /-----BEGIN [A-Z0-9 ]{1,32}PRIVATE KEY-----/ },
  { id: 'bearer-token', re: /\bBearer\s+[A-Za-z0-9._-]{20,}\b/i },
  { id: 'script-tag', re: /<script\b/i },
  { id: 'javascript-uri', re: /\bjavascript:/i },
  { id: 'data-html-uri', re: /\bdata:text\/html\b/i },
]);

/**
 * @typedef {Object} FeedItem
 * @property {string} id
 * @property {string} name
 * @property {string} category
 * @property {string} url
 * @property {string} summary
 * @property {Record<string, number | boolean | string>} signals
 * @property {string | null} vettedCatalogId
 * @property {string} sourceBadge
 */

/**
 * @typedef {Object} FeedDocument
 * @property {number} schemaVersion
 * @property {string} feedId
 * @property {string} updatedAt
 * @property {FeedItem[]} items
 */

/**
 * Check whether a string contains raw ANSI/ESC, C0/C1 control chars, DEL, or BiDi override/isolate characters.
 * @param {unknown} val
 * @returns {boolean}
 */
export function containsDisallowedControlOrAnsi(val) {
  if (typeof val !== 'string') return true;
  for (const ch of val) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) return true;
    if (
      cp === 0x061c ||
      cp === 0x200e ||
      cp === 0x200f ||
      (cp >= 0x202a && cp <= 0x202e) ||
      (cp >= 0x2066 && cp <= 0x2069)
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Strip ANSI escape sequences, control characters, BiDi overrides, and newlines; collapse whitespace and cap length.
 * @param {unknown} val
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeFeedText(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const limit = Number.isInteger(maxLen) && maxLen > 0 ? maxLen : 220;
  const stripped = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(ANSI_SINGLE_RE_G, '')
    .replace(BIDI_CHAR_RE_G, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CTRL_CHAR_RE_G, '')
    .replace(C1_CTRL_RE_G, '')
    .replace(WHITESPACE_RUN_RE_G, ' ')
    .trim();

  let out = '';
  for (const ch of stripped) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    const cleanChar = String.fromCodePoint(cp);
    if (out.length + cleanChar.length > limit) break;
    out += cleanChar;
  }
  return out.trimEnd();
}

/**
 * Verify a hostname is a non-local, non-IP domain present in the allowlist.
 * @param {string} hostname
 * @param {ReadonlySet<string>} [allowedHosts]
 * @returns {boolean}
 */
export function isAllowedFeedItemHost(hostname, allowedHosts = DEFAULT_FEED_ITEM_HOSTS) {
  if (typeof hostname !== 'string' || !hostname) return false;
  const host = hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return false;
  if (host.startsWith('[') || host.includes(':') || IPV4_LITERAL_RE.test(host)) return false;
  return allowedHosts.has(host);
}

/**
 * Validate and normalize an HTTPS feed item URL against the host allowlist.
 * Rejects non-HTTPS, control characters, credentialed URLs, and disallowed hosts.
 * @param {unknown} rawUrl
 * @param {{ allowedHosts?: ReadonlySet<string>, maxLength?: number }} [opts]
 * @returns {string | null}
 */
export function sanitizeFeedUrl(rawUrl, opts = {}) {
  if (typeof rawUrl !== 'string' || containsDisallowedControlOrAnsi(rawUrl)) return null;
  const maxLength = Number.isInteger(opts.maxLength) && opts.maxLength > 0 ? opts.maxLength : MAX_FEED_URL_LENGTH;
  const allowedHosts = opts.allowedHosts instanceof Set ? opts.allowedHosts : DEFAULT_FEED_ITEM_HOSTS;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > maxLength) return null;

  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return null;
    if (u.username || u.password) return null;
    if (!isAllowedFeedItemHost(u.hostname, allowedHosts)) return null;
    const href = u.toString();
    if (!href || href.length > maxLength || containsDisallowedControlOrAnsi(href)) return null;
    return href;
  } catch {
    return null;
  }
}

/**
 * Scan text for leaked secret tokens or HTML/script injection payloads.
 * @param {unknown} text
 * @returns {string[]}
 */
export function scanTextForSecretsOrInjection(text) {
  if (typeof text !== 'string' || !text) return [];
  /** @type {string[]} */
  const hits = [];
  for (const rule of SECRET_OR_INJECTION_RULES) {
    if (rule.re.test(text)) hits.push(rule.id);
  }
  return hits;
}

/**
 * Validate an ISO-8601 UTC timestamp string without calendar rollover.
 * @param {unknown} raw
 * @returns {string | null}
 */
export function validateIsoUtcTimestamp(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const match = ISO_UTC_TIMESTAMP_RE.exec(trimmed);
  if (!match) return null;
  const year = Number.parseInt(match[1], 10);
  const month = Number.parseInt(match[2], 10);
  const day = Number.parseInt(match[3], 10);
  const hour = Number.parseInt(match[4], 10);
  const minute = Number.parseInt(match[5], 10);
  const second = Number.parseInt(match[6], 10);
  const msPart = match[7] ? Number.parseInt(match[7].padEnd(3, '0'), 10) : 0;
  const utcMs = Date.UTC(year, month - 1, day, hour, minute, second, msPart);
  if (!Number.isFinite(utcMs)) return null;
  const d = new Date(utcMs);
  if (
    d.getUTCFullYear() !== year ||
    d.getUTCMonth() !== month - 1 ||
    d.getUTCDate() !== day ||
    d.getUTCHours() !== hour ||
    d.getUTCMinutes() !== minute ||
    d.getUTCSeconds() !== second
  ) {
    return null;
  }
  return trimmed;
}

/**
 * @param {unknown} rawSignals
 * @returns {{ ok: boolean, value: Record<string, number | boolean | string>, errors: string[] }}
 */
function validateSignalsObject(rawSignals) {
  if (!isPlainObject(rawSignals)) {
    return { ok: false, value: {}, errors: ['signals must be a plain object'] };
  }
  const keys = Object.keys(rawSignals);
  if (keys.length > MAX_FEED_SIGNALS_KEYS) {
    return { ok: false, value: {}, errors: [`signals exceeds ${MAX_FEED_SIGNALS_KEYS} key limit`] };
  }
  /** @type {Record<string, number | boolean | string>} */
  const out = {};
  /** @type {string[]} */
  const errors = [];
  for (const key of keys) {
    if (DISALLOWED_KEYS.has(key) || !SAFE_SIGNAL_KEY_RE.test(key)) {
      errors.push(`signals has invalid key "${sanitizeFeedText(key, 32)}"`);
      continue;
    }
    const val = rawSignals[key];
    if (typeof val === 'number') {
      if (!Number.isFinite(val)) {
        errors.push(`signals.${key} must be a finite number`);
      } else {
        out[key] = val;
      }
    } else if (typeof val === 'boolean') {
      out[key] = val;
    } else if (typeof val === 'string') {
      if (containsDisallowedControlOrAnsi(val)) {
        errors.push(`signals.${key} contains disallowed control/ANSI characters`);
      } else if (val.length > 64) {
        errors.push(`signals.${key} exceeds 64 char limit`);
      } else if (scanTextForSecretsOrInjection(val).length > 0) {
        errors.push(`signals.${key} failed secret/injection scan`);
      } else {
        out[key] = val;
      }
    } else {
      errors.push(`signals.${key} must be a number, boolean, or string`);
    }
  }
  return { ok: errors.length === 0, value: out, errors };
}

/**
 * Normalize and sanitize an untrusted raw feed item into canonical FeedItem shape, or return null if invalid.
 * @param {unknown} raw
 * @param {{ allowedHosts?: ReadonlySet<string> }} [opts]
 * @returns {FeedItem | null}
 */
export function normalizeFeedItem(raw, opts = {}) {
  if (!isPlainObject(raw)) return null;
  const category = sanitizeFeedText(String(raw.category || ''), 24).toLowerCase();
  if (!FEED_CATEGORY_SET.has(category)) return null;

  const url = sanitizeFeedUrl(raw.url, opts);
  if (!url) return null;

  const rawId = sanitizeFeedText(String(raw.id || ''), 80)
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!rawId || DISALLOWED_KEYS.has(rawId) || !SAFE_ITEM_ID_RE.test(rawId)) return null;

  const name = sanitizeFeedText(String(raw.name || ''), 80);
  if (!name) return null;

  const summary = sanitizeFeedText(String(raw.summary || ''), 220);
  const sourceBadge = sanitizeFeedText(String(raw.sourceBadge || ''), 40);
  if (!sourceBadge) return null;

  if (
    scanTextForSecretsOrInjection(name).length > 0 ||
    scanTextForSecretsOrInjection(summary).length > 0 ||
    scanTextForSecretsOrInjection(sourceBadge).length > 0 ||
    scanTextForSecretsOrInjection(url).length > 0
  ) {
    return null;
  }

  let vettedCatalogId = null;
  if (raw.vettedCatalogId !== null && raw.vettedCatalogId !== undefined) {
    if (typeof raw.vettedCatalogId !== 'string') return null;
    const trimmedCatId = raw.vettedCatalogId.trim();
    if (trimmedCatId) {
      if (DISALLOWED_KEYS.has(trimmedCatId) || !SAFE_CATALOG_ID_RE.test(trimmedCatId)) return null;
      vettedCatalogId = trimmedCatId;
    }
  }

  /** @type {Record<string, number | boolean | string>} */
  const signals = {};
  if (isPlainObject(raw.signals)) {
    for (const [k, v] of Object.entries(raw.signals)) {
      if (Object.keys(signals).length >= MAX_FEED_SIGNALS_KEYS) break;
      if (DISALLOWED_KEYS.has(k) || !SAFE_SIGNAL_KEY_RE.test(k)) continue;
      if (typeof v === 'number' && Number.isFinite(v)) {
        signals[k] = v;
      } else if (typeof v === 'boolean') {
        signals[k] = v;
      } else if (typeof v === 'string') {
        const cleanVal = sanitizeFeedText(v, 64);
        if (cleanVal && scanTextForSecretsOrInjection(cleanVal).length === 0) {
          signals[k] = cleanVal;
        }
      }
    }
  }

  return {
    id: rawId,
    name,
    category,
    url,
    summary,
    signals,
    vettedCatalogId,
    sourceBadge,
  };
}

/**
 * Validate a single already-normalized feed item strictly (exact keys, no raw ANSI/control chars, no secrets).
 * @param {unknown} rawItem
 * @param {number} idx
 * @param {{ allowedHosts?: ReadonlySet<string> }} [opts]
 * @returns {{ ok: boolean, item: FeedItem | null, errors: string[] }}
 */
function validateFeedItemStrict(rawItem, idx, opts = {}) {
  const prefix = `items[${idx}]`;
  if (!isPlainObject(rawItem)) {
    return { ok: false, item: null, errors: [`${prefix} must be a plain object`] };
  }
  const errors = [];
  const keys = Object.keys(rawItem);
  for (const key of keys) {
    if (!ITEM_KEYS.includes(key)) errors.push(`${prefix} has unexpected property "${sanitizeFeedText(key, 32)}"`);
  }
  for (const reqKey of ITEM_KEYS) {
    if (!Object.hasOwn(rawItem, reqKey)) errors.push(`${prefix} is missing required property "${reqKey}"`);
  }

  if (typeof rawItem.id !== 'string' || DISALLOWED_KEYS.has(rawItem.id) || !SAFE_ITEM_ID_RE.test(rawItem.id)) {
    errors.push(`${prefix}.id is invalid`);
  }
  if (typeof rawItem.name !== 'string' || !rawItem.name.trim() || rawItem.name.length > 80 || containsDisallowedControlOrAnsi(rawItem.name)) {
    errors.push(`${prefix}.name is invalid`);
  } else if (scanTextForSecretsOrInjection(rawItem.name).length > 0) {
    errors.push(`${prefix}.name failed secret/injection scan`);
  }
  if (typeof rawItem.category !== 'string' || !FEED_CATEGORY_SET.has(rawItem.category)) {
    errors.push(`${prefix}.category is invalid`);
  }
  const safeUrl = sanitizeFeedUrl(rawItem.url, opts);
  if (!safeUrl || safeUrl !== rawItem.url) {
    errors.push(`${prefix}.url must be a normalized allowlisted HTTPS URL`);
  } else if (scanTextForSecretsOrInjection(safeUrl).length > 0) {
    errors.push(`${prefix}.url failed secret/injection scan`);
  }
  if (typeof rawItem.summary !== 'string' || rawItem.summary.length > 220 || containsDisallowedControlOrAnsi(rawItem.summary)) {
    errors.push(`${prefix}.summary is invalid`);
  } else if (scanTextForSecretsOrInjection(rawItem.summary).length > 0) {
    errors.push(`${prefix}.summary failed secret/injection scan`);
  }
  if (
    rawItem.vettedCatalogId !== null &&
    (typeof rawItem.vettedCatalogId !== 'string' ||
      DISALLOWED_KEYS.has(rawItem.vettedCatalogId) ||
      !SAFE_CATALOG_ID_RE.test(rawItem.vettedCatalogId))
  ) {
    errors.push(`${prefix}.vettedCatalogId must be null or a safe catalog ID`);
  }
  if (
    typeof rawItem.sourceBadge !== 'string' ||
    !rawItem.sourceBadge.trim() ||
    rawItem.sourceBadge.length > 40 ||
    containsDisallowedControlOrAnsi(rawItem.sourceBadge)
  ) {
    errors.push(`${prefix}.sourceBadge is invalid`);
  } else if (scanTextForSecretsOrInjection(rawItem.sourceBadge).length > 0) {
    errors.push(`${prefix}.sourceBadge failed secret/injection scan`);
  }

  const sigRes = validateSignalsObject(rawItem.signals);
  if (!sigRes.ok) {
    for (const err of sigRes.errors) errors.push(`${prefix}.${err}`);
  }

  if (errors.length > 0) return { ok: false, item: null, errors };
  return {
    ok: true,
    item: {
      id: /** @type {string} */ (rawItem.id),
      name: /** @type {string} */ (rawItem.name),
      category: /** @type {string} */ (rawItem.category),
      url: /** @type {string} */ (safeUrl),
      summary: /** @type {string} */ (rawItem.summary),
      signals: sigRes.value,
      vettedCatalogId: /** @type {string | null} */ (rawItem.vettedCatalogId),
      sourceBadge: /** @type {string} */ (rawItem.sourceBadge),
    },
    errors: [],
  };
}

/**
 * Validate a discovery feed JSON payload against the versioned Feed JSON schema.
 *
 * @feature network
 * @boundary Validates untrusted discovery feed JSON payloads against the versioned Feed JSON schema, HTTPS host allowlist, 256 KiB byte cap, ANSI/control-char restrictions, and secret/injection guards.
 * @param {unknown} raw
 * @param {{ requireBuiltinFeedId?: boolean, maxBytes?: number, maxItems?: number, allowedHosts?: ReadonlySet<string> }} [opts]
 * @returns {{ ok: boolean, value: FeedDocument | null, errors: string[] }}
 */
export function validateFeedPayload(raw, opts = {}) {
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_FEED_BYTES;
  const maxItems = Number.isInteger(opts.maxItems) && opts.maxItems > 0 ? opts.maxItems : MAX_FEED_ITEMS;
  if (!isPlainObject(raw)) {
    return { ok: false, value: null, errors: ['Feed payload must be a plain JSON object'] };
  }

  const errors = [];
  for (const key of Object.keys(raw)) {
    if (key !== 'dataVersion' && !TOP_LEVEL_KEYS.includes(key)) errors.push(`Unexpected top-level property "${sanitizeFeedText(key, 32)}"`);
  }
  for (const reqKey of TOP_LEVEL_KEYS) {
    if (!Object.hasOwn(raw, reqKey)) errors.push(`Missing required top-level property "${reqKey}"`);
  }

  if (Object.hasOwn(raw, 'dataVersion') && !dataVersion(raw.dataVersion)) errors.push('Invalid dataVersion');
  if (raw.schemaVersion !== FEED_SCHEMA_VERSION) {
    errors.push(`schemaVersion must equal ${FEED_SCHEMA_VERSION}`);
  }
  const feedId = typeof raw.feedId === 'string' ? raw.feedId : '';
  if (!feedId || DISALLOWED_KEYS.has(feedId) || !SAFE_FEED_ID_RE.test(feedId)) {
    errors.push('feedId is invalid');
  } else if (opts.requireBuiltinFeedId && !BUILTIN_FEED_ID_SET.has(feedId)) {
    errors.push(`feedId "${feedId}" is not a built-in feed`);
  }

  const updatedAt = validateIsoUtcTimestamp(raw.updatedAt);
  if (!updatedAt) {
    errors.push('updatedAt must be a valid ISO-8601 UTC timestamp');
  }

  /** @type {FeedItem[]} */
  const validatedItems = [];
  if (!Array.isArray(raw.items)) {
    errors.push('items must be an array');
  } else {
    if (raw.items.length > maxItems) {
      errors.push(`items length (${raw.items.length}) exceeds ${maxItems} item cap`);
    }
    const seenIds = new Set();
    for (let i = 0; i < Math.min(raw.items.length, maxItems); i++) {
      const itemRes = validateFeedItemStrict(raw.items[i], i, opts);
      if (!itemRes.ok || !itemRes.item) {
        errors.push(...itemRes.errors);
        continue;
      }
      if (seenIds.has(itemRes.item.id)) {
        errors.push(`Duplicate feed item id "${itemRes.item.id}"`);
        continue;
      }
      seenIds.add(itemRes.item.id);
      validatedItems.push(itemRes.item);
    }
  }

  if (errors.length > 0) {
    return { ok: false, value: null, errors };
  }

  /** @type {FeedDocument} */
  const doc = {
    schemaVersion: FEED_SCHEMA_VERSION,
    ...(raw.dataVersion ? { dataVersion: raw.dataVersion } : {}),
    feedId,
    updatedAt: /** @type {string} */ (updatedAt),
    items: validatedItems,
  };
  const jsonBytes = Buffer.byteLength(JSON.stringify(doc), 'utf8');
  if (jsonBytes > maxBytes) {
    return { ok: false, value: null, errors: [`Feed payload exceeds ${maxBytes} byte limit (${jsonBytes} bytes)`] };
  }

  return { ok: true, value: doc, errors: [] };
}

/**
 * Validate and deterministically serialize a feed document, enforcing byte cap and secret/injection scans.
 * @param {unknown} payload
 * @param {{ requireBuiltinFeedId?: boolean, maxBytes?: number, maxItems?: number, allowedHosts?: ReadonlySet<string> }} [opts]
 * @returns {{ ok: boolean, json: string | null, value: FeedDocument | null, errors: string[] }}
 */
export function serializeValidatedFeed(payload, opts = {}) {
  const maxBytes = Number.isInteger(opts.maxBytes) && opts.maxBytes > 0 ? opts.maxBytes : MAX_FEED_BYTES;
  const check = validateFeedPayload(payload, opts);
  if (!check.ok || !check.value) {
    return { ok: false, json: null, value: null, errors: check.errors };
  }
  const json = `${JSON.stringify(check.value, null, 2)}\n`;
  const bytes = Buffer.byteLength(json, 'utf8');
  if (bytes > maxBytes) {
    return {
      ok: false,
      json: null,
      value: null,
      errors: [`Serialized feed exceeds ${maxBytes} byte limit (${bytes} bytes)`],
    };
  }
  const scanHits = scanTextForSecretsOrInjection(json);
  if (scanHits.length > 0) {
    return {
      ok: false,
      json: null,
      value: null,
      errors: [`Serialized feed failed secret/injection scan: ${scanHits.join(', ')}`],
    };
  }
  return { ok: true, json, value: check.value, errors: [] };
}
