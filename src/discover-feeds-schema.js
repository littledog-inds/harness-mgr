import { HM_GITHUB_REPO } from './app-version.js';

export const FEED_SCHEMA_VERSION = 1;
export const MAX_FEED_ITEMS = 200;

const SAFE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,48}$/i;
const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const FEED_TIMESTAMP_RE = /^((?:\d{4}|[+-]\d{6})-\d{2}-(\d{2}))T(?:[01]\d|2[0-3]):\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/i;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f\x80-\x9f]/g;
const SAFE_SLUG_RE = /^[a-z0-9][a-z0-9._-]*\/[a-z0-9][a-z0-9._-]*$/i;

const KIND_ALIAS_MAP = new Map([
  ['cli', 'cli'],
  ['tui', 'tui'],
  ['harness', 'cli'],
  ['harnesses', 'cli'],
  ['app', 'app'],
  ['apps', 'app'],
  ['desktop', 'app'],
  ['utility', 'utility'],
  ['utilities', 'utility'],
  ['util', 'utility'],
  ['utils', 'utility'],
  ['mcp', 'mcp'],
  ['mcps', 'mcp'],
  ['skill', 'skill'],
  ['skills', 'skill'],
  ['lsp', 'lsp'],
  ['lsps', 'lsp'],
]);

export function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Strip ANSI escape sequences, control characters, and collapse whitespace.
 *
 * @param {unknown} val
 * @param {number} [maxLen]
 * @returns {string}
 */
export function sanitizeFeedText(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const cleaned = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(CTRL_CHAR_RE_G, '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return '';
  return cleaned.length > maxLen ? cleaned.slice(0, maxLen).trimEnd() : cleaned;
}

/**
 * Validate a strict HTTPS URL (no credentials, no control characters, bounded length).
 *
 * @param {unknown} val
 * @returns {string | null}
 */
export function safeFeedHttpsUrl(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 2048 || /[\s\x00-\x1f\x7f]/.test(trimmed)) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' || !u.hostname || u.username || u.password) return null;
    const href = u.toString();
    return href.length <= 2048 ? href : null;
  } catch {
    return null;
  }
}

function safeBoundedInt(val, min = 0, max = 100_000_000) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const n = Math.trunc(val);
  return n >= min && n <= max ? n : null;
}

function normalizePairsWith(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const entry of raw) {
    if (out.length >= 8) break;
    const tok = sanitizeFeedText(entry, 32).toLowerCase();
    if (!tok || !SAFE_ID_RE.test(tok) || seen.has(tok)) continue;
    seen.add(tok);
    out.push(tok);
  }
  return out;
}

function validateFeedSignals(rawSignals) {
  if (!isPlainObject(rawSignals)) return {};
  /** @type {Record<string, any>} */
  const out = {};
  const hnPoints = safeBoundedInt(rawSignals.hnPoints, 0, 1_000_000);
  if (hnPoints !== null) out.hnPoints = hnPoints;
  const hnComments = safeBoundedInt(rawSignals.hnComments, 0, 1_000_000);
  if (hnComments !== null) out.hnComments = hnComments;
  const hnUrl = safeFeedHttpsUrl(rawSignals.hnUrl);
  if (hnUrl) out.hnUrl = hnUrl;
  const npmDeltaPct = safeBoundedInt(rawSignals.npmDeltaPct, -100, 10_000_000);
  if (npmDeltaPct !== null) out.npmDeltaPct = npmDeltaPct;
  const npmDownloadsWeekly = safeBoundedInt(rawSignals.npmDownloadsWeekly, 0, 1_000_000_000);
  if (npmDownloadsWeekly !== null) out.npmDownloadsWeekly = npmDownloadsWeekly;
  const brewInstalls30d = safeBoundedInt(rawSignals.brewInstalls30d, 0, 1_000_000_000);
  if (brewInstalls30d !== null) out.brewInstalls30d = brewInstalls30d;
  const stars = safeBoundedInt(rawSignals.stars, 0, 10_000_000);
  if (stars !== null) out.stars = stars;
  const starDelta7d = safeBoundedInt(rawSignals.starDelta7d, -10_000_000, 10_000_000);
  if (starDelta7d !== null) out.starDelta7d = starDelta7d;
  const starDelta30d = safeBoundedInt(rawSignals.starDelta30d, -10_000_000, 10_000_000);
  if (starDelta30d !== null) out.starDelta30d = starDelta30d;
  const lobstersScore = safeBoundedInt(rawSignals.lobstersScore, 0, 1_000_000);
  if (lobstersScore !== null) out.lobstersScore = lobstersScore;
  const org = sanitizeFeedText(rawSignals.org, 48);
  if (org) out.org = org;
  if (rawSignals.essential === true) out.essential = true;
  const pairsWith = normalizePairsWith(rawSignals.pairsWith || rawSignals.worksWith);
  if (pairsWith.length > 0) out.pairsWith = pairsWith;
  return out;
}

function validateFeedItem(raw) {
  if (!isPlainObject(raw)) return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id || !SAFE_ID_RE.test(id) || FORBIDDEN_KEYS.has(id.toLowerCase())) return null;
  const name = sanitizeFeedText(raw.name, 80);
  if (!name) return null;
  const url = safeFeedHttpsUrl(raw.url);
  if (!url) return null;
  const repoUrl = raw.repoUrl !== undefined ? safeFeedHttpsUrl(raw.repoUrl) : null;
  if (raw.repoUrl !== undefined && raw.repoUrl !== null && !repoUrl) return null;
  const rawCat = sanitizeFeedText(raw.category, 32).toLowerCase();
  const category = KIND_ALIAS_MAP.get(rawCat) || 'cli';
  const summary = sanitizeFeedText(raw.summary, 280);
  const signals = validateFeedSignals(raw.signals);
  let vettedCatalogId = null;
  if (raw.vettedCatalogId !== undefined && raw.vettedCatalogId !== null) {
    const cand = typeof raw.vettedCatalogId === 'string' ? raw.vettedCatalogId.trim() : '';
    if (!cand || !SAFE_ID_RE.test(cand) || FORBIDDEN_KEYS.has(cand.toLowerCase())) return null;
    vettedCatalogId = cand;
  }
  const sourceBadge = sanitizeFeedText(raw.sourceBadge, 32);
  // Executable/install fields from remote feeds are intentionally omitted and never preserved.
  return {
    id,
    name,
    category,
    url,
    ...(repoUrl ? { repoUrl } : {}),
    summary,
    signals,
    vettedCatalogId,
    ...(sourceBadge ? { sourceBadge } : {}),
  };
}

/**
 * Strictly validate and sanitize a normalized Feed JSON v1 payload.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, feed: { schemaVersion: 1, feedId: string, updatedAt: string, items: Array<Record<string, any>> } } | { ok: false, error: string }}
 */
export function validateFeedPayload(raw) {
  if (!isPlainObject(raw)) {
    return { ok: false, error: 'Feed payload must be a JSON object.' };
  }
  const rec = /** @type {Record<string, any>} */ (raw);
  if (rec.schemaVersion !== FEED_SCHEMA_VERSION) {
    return { ok: false, error: `Unsupported feed schemaVersion (expected ${FEED_SCHEMA_VERSION}).` };
  }
  const feedId = typeof rec.feedId === 'string' ? rec.feedId.trim().toLowerCase() : '';
  if (!feedId || !SAFE_ID_RE.test(feedId) || FORBIDDEN_KEYS.has(feedId)) {
    return { ok: false, error: 'Feed payload has missing or invalid feedId.' };
  }
  const rawTimestamp = typeof rec.updatedAt === 'string' ? rec.updatedAt.trim() : '';
  const parts = rawTimestamp.length <= 40 ? FEED_TIMESTAMP_RE.exec(rawTimestamp) : null;
  const parsedMs = parts ? Date.parse(rawTimestamp) : NaN;
  // Only days 29–31 can roll into the next month. At the Date minimum, the local
  // date's midnight can be out of range even when the offset timestamp is valid.
  const day = parts ? Number(parts[2]) : NaN;
  if (!parts || !Number.isFinite(parsedMs) || (day > 28 && new Date(parts[1]).getUTCDate() !== day)) {
    return { ok: false, error: 'Feed payload has missing or invalid updatedAt timestamp.' };
  }
  const updatedAt = new Date(parsedMs).toISOString();
  if (!Array.isArray(rec.items)) {
    return { ok: false, error: 'Feed payload items must be an array.' };
  }
  if (rec.items.length > MAX_FEED_ITEMS) {
    return { ok: false, error: `Feed payload exceeds ${MAX_FEED_ITEMS} item limit.` };
  }
  const items = [];
  const seenIds = new Set();
  for (let i = 0; i < rec.items.length; i++) {
    const clean = validateFeedItem(rec.items[i]);
    if (!clean) {
      return { ok: false, error: `Feed item at index ${i} failed schema validation.` };
    }
    const lowerId = clean.id.toLowerCase();
    if (seenIds.has(lowerId)) continue;
    seenIds.add(lowerId);
    items.push(clean);
  }
  return {
    ok: true,
    feed: { schemaVersion: 1, feedId, updatedAt, items },
  };
}

function formatCompactCount(n) {
  const abs = Math.abs(Math.trunc(n));
  if (abs >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(Math.trunc(n));
}

/**
 * Format compact, ANSI-safe source signal badges (e.g. `[HN 410pts]`, `[npm +240%]`, `[essential]`, `[pairs: claude]`).
 *
 * @param {Record<string, any> | null | undefined} signals
 * @param {string | null | undefined} [sourceBadge]
 * @param {{ ascii?: boolean }} [opts]
 * @returns {string[]}
 */
export function formatSignalBadges(signals, sourceBadge = '', opts = {}) {
  const out = [];
  const seen = new Set();
  const pushBadge = (raw) => {
    const clean = sanitizeFeedText(raw, 32);
    if (!clean) return;
    const wrapped = clean.startsWith('[') && clean.endsWith(']') ? clean : `[${clean}]`;
    const key = wrapped.toLowerCase();
    if (seen.has(key)) return;
    seen.add(key);
    out.push(wrapped);
  };
  const s = signals && typeof signals === 'object' ? signals : {};
  if (s.essential === true) pushBadge('essential');
  if (Array.isArray(s.pairsWith) && s.pairsWith.length > 0) pushBadge(`pairs: ${s.pairsWith[0]}`);
  if (typeof s.hnPoints === 'number' && Number.isFinite(s.hnPoints) && s.hnPoints > 0) pushBadge(`HN ${Math.trunc(s.hnPoints)}pts`);
  if (typeof s.npmDeltaPct === 'number' && Number.isFinite(s.npmDeltaPct) && s.npmDeltaPct > 0) pushBadge(`npm +${Math.trunc(s.npmDeltaPct)}%`);
  if (typeof s.brewInstalls30d === 'number' && Number.isFinite(s.brewInstalls30d) && s.brewInstalls30d > 0) pushBadge(`brew ${formatCompactCount(s.brewInstalls30d)}`);
  if (typeof s.lobstersScore === 'number' && Number.isFinite(s.lobstersScore) && s.lobstersScore > 0) pushBadge(`Lobste.rs ${Math.trunc(s.lobstersScore)}`);
  if (typeof s.starDelta7d === 'number' && Number.isFinite(s.starDelta7d) && s.starDelta7d >= 50) pushBadge(`${opts.ascii ? '*' : '★'} +${formatCompactCount(s.starDelta7d)}/wk`);
  if (s.org) pushBadge(String(s.org));
  if (sourceBadge) pushBadge(sourceBadge);
  return out;
}

/**
 * Format the explicit unvetted feed badge (`[feed:<name> · unvetted]`).
 *
 * @param {string} feedId
 * @param {{ ascii?: boolean }} [opts]
 * @returns {string}
 */
export function formatUnvettedBadge(feedId, opts = {}) {
  const cleanId = sanitizeFeedText(feedId || 'custom', 32) || 'custom';
  return `[feed:${cleanId} ${opts.ascii ? '|' : '·'} unvetted]`;
}

/**
 * Build a sanitized GitHub issue URL for proposing an unvetted feed item to the vetted catalog.
 *
 * @param {Record<string, any>} item
 * @param {string | null} [feedId]
 * @returns {string}
 */
export function buildProposeCatalogUrl(item, feedId = null) {
  const name = sanitizeFeedText(item?.name || item?.id || 'tool', 80);
  const srcFeed = sanitizeFeedText(feedId || item?.sourceFeedId || 'feed', 48);
  const repo = safeFeedHttpsUrl(item?.repoUrl || item?.homepage || item?.url) || '';
  const summary = sanitizeFeedText(item?.summary || item?.description || '', 180);
  const title = `Catalog proposal: ${name}`;
  const bodyLines = [
    `Proposing feed item \`${sanitizeFeedText(item?.id || name, 48)}\` from \`${srcFeed}\` for vetted catalog review.`,
    ...(repo ? [`- URL: ${repo}`] : []),
    ...(summary ? [`- Summary: ${summary}`] : []),
  ];
  const params = new URLSearchParams({ title, body: bodyLines.join('\n') });
  return `https://github.com/${HM_GITHUB_REPO}/issues/new?${params.toString()}`;
}

/**
 * True when a Discover item originates from an unvetted feed and must never execute auto-installs.
 *
 * @param {unknown} item
 * @returns {boolean}
 */
export function isUnvettedDiscoverItem(item) {
  if (!item || typeof item !== 'object') return false;
  const rec = /** @type {Record<string, any>} */ (item);
  if (rec.unvetted === true || rec.vetted === false || rec.trustTier === 'unvetted') return true;
  if (rec.sourceFeedId && rec.vetted !== true) return true;
  return false;
}

export function extractCanonicalGithubRepo(rawUrl) {
  if (typeof rawUrl !== 'string') return null;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' || u.hostname.toLowerCase() !== 'github.com') return null;
    const segs = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (segs.length < 2) return null;
    const slug = `${segs[0]}/${segs[1].replace(/\.git$/i, '')}`.toLowerCase();
    return SAFE_SLUG_RE.test(slug) ? slug : null;
  } catch {
    return null;
  }
}

export function addFeedTag(item, feedId) {
  if (!Array.isArray(item.feedIds)) item.feedIds = [];
  if (!item.feedIds.includes(feedId)) item.feedIds.push(feedId);
}

export function mergeBadges(existing, incoming) {
  const out = Array.isArray(existing) ? [...existing] : [];
  const seen = new Set(out.map((b) => String(b).toLowerCase()));
  for (const b of incoming) {
    const k = String(b).toLowerCase();
    if (!seen.has(k)) {
      seen.add(k);
      out.push(b);
    }
  }
  return out;
}

/**
 * Filter Discover items by feed subscription ID (`'all'` returns all items).
 *
 * @param {Array<Record<string, any>>} items
 * @param {string | null | undefined} feedId
 */
export function filterDiscoverByFeed(items, feedId) {
  if (!Array.isArray(items)) return [];
  const norm = typeof feedId === 'string' ? feedId.trim().toLowerCase() : 'all';
  if (!norm || norm === 'all') return items;
  return items.filter(
    (it) => it && ((Array.isArray(it.feedIds) && it.feedIds.includes(norm)) || it.sourceFeedId === norm)
  );
}
