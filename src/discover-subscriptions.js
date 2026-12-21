import { registryAppDesktopId } from './desktop-registry.js';
import { isDiscoverDesktopAppInstalled } from './registry-app-meta.js';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { getCacheDir } from './platform.js';
import {
  hasCacheWipeOccurred,
  readCacheWipeMarker,
  readRegularFileNoFollowSafe,
  withCacheWipeLock,
  writeFileAtomic,
} from './fs-safe.js';
import { loadConfig, loadConfigReadOnly, saveConfigSafe } from './config.js';
import {
  createLinkedTimeoutController,
  fetchWithNetPolicy,
  getOfflineOverrideReason,
  isOfflineError,
  isOfflineMode,
  resolveNetworkTimeoutMs,
} from './net.js';
import { getMinimalUserAgent, getRepoRoot } from './app-version.js';
import {
  BUILTIN_DISCOVER_FEED_MAP,
  MAX_CUSTOM_DISCOVER_FEEDS,
  deriveCustomFeedId,
  getSubscribedFeeds,
  getSubscribedRemoteFeeds,
  listConfiguredFeeds,
  normalizeDiscoverConfig,
  validateCustomFeedUrl,
} from './discover-feeds-config.js';
import {
  FEED_SCHEMA_VERSION,
  MAX_FEED_ITEMS,
  isPlainObject,
  sanitizeFeedText,
  safeFeedHttpsUrl,
  validateFeedPayload,
  formatSignalBadges,
  formatUnvettedBadge,
  buildProposeCatalogUrl,
  isUnvettedDiscoverItem,
  extractCanonicalGithubRepo,
  addFeedTag,
  mergeBadges,
  filterDiscoverByFeed,
} from './discover-feeds-schema.js';

export {
  FEED_SCHEMA_VERSION,
  MAX_FEED_ITEMS,
  extractCanonicalGithubRepo,
  sanitizeFeedText,
  safeFeedHttpsUrl,
  validateFeedPayload,
  formatSignalBadges,
  formatUnvettedBadge,
  buildProposeCatalogUrl,
  isUnvettedDiscoverItem,
  filterDiscoverByFeed,
};

export const FEED_CACHE_SUBDIR = 'discover-feeds';
export const FEED_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_FEED_BYTES = 256 * 1024;
export const MAX_FEED_CACHE_BYTES = 2 * 1024 * 1024;
export const MAX_FEED_REDIRECTS = 3;

const inMemoryFeedCache = new Map();
let feedCacheWipeGen = 0;

function resolveCacheBaseDir(cacheDir = null) {
  return typeof cacheDir === 'string' && cacheDir.trim() ? path.resolve(cacheDir.trim()) : path.resolve(getCacheDir());
}

export function getFeedCacheDir(cacheDir = null) {
  return path.join(resolveCacheBaseDir(cacheDir), FEED_CACHE_SUBDIR);
}

export function getFeedCacheFilePath(feedId, url, cacheDir = null) {
  const key = `${String(feedId || '').trim().toLowerCase()}\0${String(url || '').trim()}`;
  const digest = createHash('sha256').update(key).digest('hex');
  return path.join(getFeedCacheDir(cacheDir), `${digest}.json`);
}

function getMemKey(feedId, url, cacheDir = null) {
  return `${resolveCacheBaseDir(cacheDir)}::${String(feedId || '').toLowerCase()}::${String(url || '')}`;
}

/**
 * Clear the in-memory Discover feed cache for `cacheDir` (or all cache dirs).
 *
 * @param {string | null} [cacheDir]
 */
export function clearInMemoryFeedCache(cacheDir = null) {
  feedCacheWipeGen += 1;
  if (!cacheDir) {
    inMemoryFeedCache.clear();
    return;
  }
  const prefix = `${resolveCacheBaseDir(cacheDir)}::`;
  for (const key of inMemoryFeedCache.keys()) {
    if (key.startsWith(prefix)) inMemoryFeedCache.delete(key);
  }
}

/**
 * Read a locally cached remote feed snapshot strictly without following symlinks.
 *
 * @param {string} feedId
 * @param {string} url
 * @param {{ cacheDir?: string | null, nowMs?: number, ttlMs?: number }} [opts]
 */
export function readCachedFeed(feedId, url, opts = {}) {
  const safeUrl = safeFeedHttpsUrl(url);
  if (!safeUrl || !feedId) return null;
  const cacheBase = resolveCacheBaseDir(opts.cacheDir);
  const memKey = getMemKey(feedId, safeUrl, opts.cacheDir);
  const nowMs = Number.isFinite(opts.nowMs) ? Number(opts.nowMs) : Date.now();
  const ttlMs = Number.isFinite(opts.ttlMs) ? Number(opts.ttlMs) : FEED_CACHE_TTL_MS;

  let mem = inMemoryFeedCache.get(memKey) || null;
  if (mem && hasCacheWipeOccurred(cacheBase, mem.wipeMarker)) {
    inMemoryFeedCache.delete(memKey);
    mem = null;
  }

  const filePath = getFeedCacheFilePath(feedId, safeUrl, opts.cacheDir);
  const read = readRegularFileNoFollowSafe(filePath, { maxBytes: MAX_FEED_CACHE_BYTES });
  let disk = null;
  if (read.status === 'ok') {
    try {
      const parsed = JSON.parse(read.raw);
      if (isPlainObject(parsed) && parsed.url === safeUrl && typeof parsed.fetchedAt === 'number' && Number.isFinite(parsed.fetchedAt)) {
        const v = validateFeedPayload(parsed.data);
        if (v.ok) {
          disk = { url: safeUrl, fetchedAt: Math.max(0, Math.trunc(parsed.fetchedAt)), data: v.feed, cacheFile: filePath };
        }
      }
    } catch (err) {
      if (err instanceof SyntaxError) disk = null;
    }
  }

  const chosen = mem && disk ? (mem.fetchedAt >= disk.fetchedAt ? mem : disk) : mem || disk;
  if (!chosen) return null;
  const ageMs = nowMs - chosen.fetchedAt;
  return {
    feed: chosen.data,
    fetchedAt: chosen.fetchedAt,
    ageMs,
    fresh: ageMs >= 0 && ageMs < ttlMs,
    cacheFile: chosen.cacheFile || filePath,
  };
}

/**
 * Atomically persist a validated feed snapshot to disk with mode 0600.
 *
 * @feature config-writes
 * @boundary Atomically persists schema-validated Discover feed snapshots under a per-cache lock with mode 0600.
 * @param {string} feedId
 * @param {string} url
 * @param {unknown} feedData
 * @param {number} [fetchedAt]
 * @param {string | null} [cacheDir]
 */
export function persistCachedFeed(feedId, url, feedData, fetchedAt = Date.now(), cacheDir = null, expectedWipeMarker = undefined) {
  const safeUrl = safeFeedHttpsUrl(url);
  if (!safeUrl || !feedId) return false;
  const validated = validateFeedPayload(feedData);
  if (!validated.ok) return false;
  const cacheBase = resolveCacheBaseDir(cacheDir);
  const destFile = getFeedCacheFilePath(feedId, safeUrl, cacheDir);
  const ts = Math.max(0, Math.trunc(Number(fetchedAt) || Date.now()));
  const payload = JSON.stringify({ url: safeUrl, fetchedAt: ts, data: validated.feed }, null, 2);
  if (Buffer.byteLength(payload) > MAX_FEED_CACHE_BYTES) return false;

  const res = withCacheWipeLock(
    cacheBase,
    () => {
      if (expectedWipeMarker !== undefined && hasCacheWipeOccurred(cacheBase, expectedWipeMarker)) {
        return false;
      }
      fs.mkdirSync(path.dirname(destFile), { recursive: true });
      writeFileAtomic(destFile, payload, { mode: 0o600, mkdir: false, tmpPrefix: `.feed-${feedId.slice(0, 12)}` });
      inMemoryFeedCache.set(getMemKey(feedId, safeUrl, cacheDir), {
        url: safeUrl,
        fetchedAt: ts,
        data: validated.feed,
        cacheFile: destFile,
        wipeMarker: readCacheWipeMarker(cacheBase),
      });
      return true;
    },
    { onBusy: () => false, onError: () => false }
  );
  return Boolean(res);
}

/**
 * Remove a cached feed snapshot file safely (refuses symlinks).
 *
 * @param {string} feedId
 * @param {string} url
 * @param {string | null} [cacheDir]
 * @returns {boolean}
 */
export function removeCachedFeed(feedId, url, cacheDir = null) {
  const safeUrl = safeFeedHttpsUrl(url);
  if (!safeUrl || !feedId) return false;
  inMemoryFeedCache.delete(getMemKey(feedId, safeUrl, cacheDir));
  const destFile = getFeedCacheFilePath(feedId, safeUrl, cacheDir);
  try {
    const st = fs.lstatSync(destFile);
    if (st.isSymbolicLink() || !st.isFile()) return false;
    fs.unlinkSync(destFile);
    return true;
  } catch (err) {
    return err?.code === 'ENOENT';
  }
}

async function readFeedBytesLimited(res, maxBytes = MAX_FEED_BYTES) {
  const lenHdr = res.headers?.get?.('content-length');
  if (lenHdr !== null && lenHdr !== undefined) {
    const declared = Number(lenHdr);
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel?.();
      } catch (cancelErr) {
        void cancelErr;
      }
      return { ok: false, error: `Feed response exceeded ${Math.round(maxBytes / 1024)} KB limit` };
    }
  }
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = value instanceof Uint8Array ? value : Buffer.from(value);
        totalBytes += buf.byteLength;
        if (totalBytes > maxBytes) {
          try {
            await reader.cancel();
          } catch (cancelErr) {
            void cancelErr;
          }
          return { ok: false, error: `Feed response exceeded ${Math.round(maxBytes / 1024)} KB limit` };
        }
        chunks.push(buf);
      }
    } finally {
      try {
        reader.releaseLock();
      } catch (lockErr) {
        void lockErr;
      }
    }
    return { ok: true, bytes: Buffer.concat(chunks, totalBytes) };
  }
  if (typeof res.arrayBuffer === 'function') {
    const ab = await res.arrayBuffer();
    if (ab.byteLength > maxBytes) {
      return { ok: false, error: `Feed response exceeded ${Math.round(maxBytes / 1024)} KB limit` };
    }
    return { ok: true, bytes: new Uint8Array(ab) };
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) {
    return { ok: false, error: `Feed response exceeded ${Math.round(maxBytes / 1024)} KB limit` };
  }
  return { ok: true, bytes: Buffer.from(text, 'utf8') };
}

function validateFeedHopUrl(url, isCustom, allowLoopback) {
  if (isCustom) return validateCustomFeedUrl(url, { allowLoopback });
  const safe = safeFeedHttpsUrl(url);
  return safe ? { ok: true, url: safe } : { ok: false, error: 'Feed URL must be a valid https:// URL.' };
}

/**
 * Fetch, validate, and locally cache a single remote or custom discovery feed.
 * Respects `HM_OFFLINE`, timeouts, 256 KiB byte caps, manual HTTPS redirect validation, and strict schema checks.
 *
 * @feature network
 * @boundary Fetches a single subscribed Discover feed over HTTPS with offline gating, timeout, 256 KiB byte cap, and strict schema validation.
 * @param {{ id: string, url: string, builtin?: boolean, kind?: string }} feedSpec
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function fetchAndValidateFeed(feedSpec, opts = {}) {
  const {
    force = false,
    cacheDir = null,
    signal = null,
    timeoutMs = undefined,
    env = process.env,
    offline = undefined,
    configOffline = undefined,
    fetchFn = null,
    maxBytes = MAX_FEED_BYTES,
    allowLoopback = false,
    noCacheFallback = false,
    skipPersist = false,
    config = null,
  } = opts;
  const isCustom = feedSpec?.builtin === false || feedSpec?.kind === 'custom';
  const urlCheck = validateFeedHopUrl(feedSpec?.url, isCustom, allowLoopback);
  if (!urlCheck.ok) {
    const errText = 'error' in urlCheck ? urlCheck.error : 'Invalid feed URL';
    return { ok: false, feedId: feedSpec?.id || null, error: errText, cached: false, feed: null };
  }
  const targetUrl = urlCheck.url;
  const cached = noCacheFallback ? null : readCachedFeed(feedSpec.id, targetUrl, { cacheDir });
  const effectiveCfgOffline =
    typeof configOffline === 'boolean'
      ? configOffline
      : !getOfflineOverrideReason({ env }).locked && config?.offlineMode === true
        ? true
        : undefined;

  if (isOfflineMode({ env, offline, configOffline: effectiveCfgOffline })) {
    return {
      ok: false,
      offline: true,
      feedId: feedSpec.id,
      url: targetUrl,
      cached: Boolean(cached),
      stale: Boolean(cached),
      error: 'Offline mode enabled',
      feed: cached?.feed || null,
      fetchedAt: cached?.fetchedAt || null,
    };
  }
  if (!force && cached?.fresh) {
    return {
      ok: true,
      feedId: feedSpec.id,
      url: targetUrl,
      cached: true,
      stale: false,
      feed: cached.feed,
      fetchedAt: cached.fetchedAt,
    };
  }

  const cacheBase = resolveCacheBaseDir(cacheDir);
  const startInMemGen = feedCacheWipeGen;
  const startWipeMarker = readCacheWipeMarker(cacheBase);
  const effectiveTimeoutMs = resolveNetworkTimeoutMs({ timeoutMs, defaultMs: 4500, env });
  const linked = createLinkedTimeoutController(effectiveTimeoutMs, signal);
  const failWithFallback = (error, extra = {}) => ({
    ok: false,
    feedId: feedSpec.id,
    url: targetUrl,
    cached: Boolean(cached),
    stale: Boolean(cached),
    error,
    feed: cached?.feed || null,
    fetchedAt: cached?.fetchedAt || null,
    ...extra,
  });

  try {
    let curUrl = targetUrl;
    let res = null;
    for (let hop = 0; hop <= MAX_FEED_REDIRECTS; hop++) {
      res = await fetchWithNetPolicy(
        curUrl,
        {
          redirect: 'manual',
          signal: linked.signal,
          headers: { 'User-Agent': getMinimalUserAgent(), Accept: 'application/json' },
        },
        {
          env,
          timeoutMs: effectiveTimeoutMs,
          maxBytes,
          fetchFn,
          ...(typeof offline === 'boolean' ? { offline } : {}),
          ...(typeof effectiveCfgOffline === 'boolean' ? { configOffline: effectiveCfgOffline } : {}),
          purpose: `Discover feed fetch (${feedSpec.id})`,
        }
      );
      if (res.status >= 300 && res.status < 400) {
        try {
          await res.body?.cancel?.();
        } catch (cancelErr) {
          void cancelErr;
        }
        if (hop >= MAX_FEED_REDIRECTS) return failWithFallback('Too many redirects');
        const loc = res.headers?.get?.('location');
        if (!loc) return failWithFallback(`HTTP ${res.status}`);
        let resolvedLoc = '';
        try {
          resolvedLoc = new URL(loc, curUrl).toString();
        } catch {
          return failWithFallback('Refused invalid redirect URL');
        }
        const hopCheck = validateFeedHopUrl(resolvedLoc, isCustom, allowLoopback);
        if (!hopCheck.ok) return failWithFallback(`Refused redirect: ${'error' in hopCheck ? hopCheck.error : 'invalid URL'}`);
        curUrl = hopCheck.url;
        continue;
      }
      break;
    }

    if (!res || !res.ok) {
      try {
        await res?.body?.cancel?.();
      } catch (cancelErr) {
        void cancelErr;
      }
      return failWithFallback(`HTTP ${res ? res.status : 'error'}`);
    }

    const bodyRes = await readFeedBytesLimited(res, maxBytes);
    if (!bodyRes.ok) return failWithFallback(bodyRes.error);

    let parsedJson;
    try {
      parsedJson = JSON.parse(new TextDecoder('utf-8').decode(bodyRes.bytes));
    } catch {
      return failWithFallback('Invalid feed JSON');
    }

    const validated = validateFeedPayload(parsedJson);
    if (!validated.ok) return failWithFallback('error' in validated ? validated.error : 'Invalid feed payload.');

    const fetchedAt = Date.now();
    const cleanFeed = 'feed' in validated ? validated.feed : null;
    if (signal?.aborted) return failWithFallback('Aborted', { aborted: true });
    const wipedDuringFetch = feedCacheWipeGen !== startInMemGen || hasCacheWipeOccurred(cacheBase, startWipeMarker);
    const persisted =
      skipPersist || !cleanFeed || wipedDuringFetch
        ? false
        : persistCachedFeed(feedSpec.id, targetUrl, cleanFeed, fetchedAt, cacheDir, startWipeMarker);
    return {
      ok: true,
      feedId: feedSpec.id,
      url: targetUrl,
      cached: false,
      stale: false,
      persisted,
      feed: cleanFeed,
      fetchedAt,
    };
  } catch (err) {
    const offlineErr = isOfflineError(err);
    const msg = signal?.aborted
      ? 'Aborted'
      : offlineErr
        ? 'Offline mode enabled'
        : err?.code === 'ERR_RESPONSE_TOO_LARGE'
          ? `Feed response exceeded ${Math.round(maxBytes / 1024)} KB limit`
          : err?.name === 'AbortError'
            ? `Feed request timed out after ${effectiveTimeoutMs}ms`
            : err?.message || 'Feed fetch failed';
    return failWithFallback(msg, {
      ...(offlineErr ? { offline: true } : {}),
      ...(signal?.aborted ? { aborted: true } : {}),
    });
  } finally {
    linked.cleanup();
  }
}

/**
 * Validate a custom HTTPS Feed JSON URL live and persist it atomically in `config.json` (0600).
 * Rejects offline mode, invalid URLs, non-HTTPS redirects, oversize responses, and invalid Feed JSON.
 *
 * @feature network
 * @feature config-writes
 * @boundary Validates a custom feed URL over HTTPS against the Feed JSON schema before caching and writing config.json (0600).
 * @param {string} rawUrl
 * @param {Record<string, any>} [opts]
 */
export async function validateAndAddCustomFeed(rawUrl, opts = {}) {
  const {
    id: requestedId = null,
    label = null,
    configDir = undefined,
    cacheDir = null,
    env = process.env,
    fetchFn = null,
    timeoutMs = undefined,
    signal = null,
    allowLoopback = false,
  } = opts;
  const urlCheck = validateCustomFeedUrl(rawUrl, { allowLoopback });
  if (!urlCheck.ok) {
    return { ok: false, code: 'INVALID_FEED_URL', error: 'error' in urlCheck ? urlCheck.error : 'Invalid feed URL.' };
  }
  const diskCfg = loadConfig({ configDir });
  const cfg = opts.config && typeof opts.config === 'object' ? { ...diskCfg, ...opts.config } : diskCfg;
  if (isOfflineMode({ env, configOffline: cfg?.offlineMode })) {
    return { ok: false, code: 'OFFLINE', error: 'Cannot add and validate a custom feed while offline mode is active.' };
  }
  const norm = normalizeDiscoverConfig(diskCfg?.discover);
  const existingCustom = norm.feeds.custom || [];
  if (existingCustom.some((c) => c.url === urlCheck.url)) {
    return { ok: false, code: 'DUPLICATE_FEED', error: `Feed URL already subscribed (${urlCheck.url}).` };
  }
  if (existingCustom.length >= MAX_CUSTOM_DISCOVER_FEEDS) {
    return {
      ok: false,
      code: 'MAX_CUSTOM_FEEDS',
      error: `Maximum of ${MAX_CUSTOM_DISCOVER_FEEDS} custom feeds reached; remove one first.`,
    };
  }
  const existingIds = new Set(existingCustom.map((c) => c.id));
  if (requestedId) {
    const cleanId = String(requestedId).trim().toLowerCase();
    if (BUILTIN_DISCOVER_FEED_MAP.has(cleanId) || cleanId === 'all') {
      return { ok: false, code: 'INVALID_FEED_ID', error: `Feed ID "${cleanId}" is reserved by a built-in feed.` };
    }
    if (existingIds.has(cleanId)) {
      return { ok: false, code: 'DUPLICATE_FEED', error: `Custom feed ID "${cleanId}" already exists.` };
    }
  }

  const startInMemGen = feedCacheWipeGen;
  const startWipeMarker = readCacheWipeMarker(resolveCacheBaseDir(cacheDir));
  const probe = await fetchAndValidateFeed(
    { id: requestedId || 'custom-probe', url: urlCheck.url, builtin: false, kind: 'custom' },
    { force: true, noCacheFallback: true, skipPersist: true, cacheDir, env, fetchFn, timeoutMs, signal, allowLoopback, config: cfg }
  );
  if (!probe.ok || !probe.feed) {
    return { ok: false, code: 'INVALID_FEED_PAYLOAD', error: probe.error || 'Feed validation failed.' };
  }

  const finalId = requestedId
    ? deriveCustomFeedId(urlCheck.url, requestedId, existingIds)
    : deriveCustomFeedId(urlCheck.url, probe.feed.feedId, existingIds);
  const cleanLabel = sanitizeFeedText(label || '', 48);
  const entry = {
    id: finalId,
    url: urlCheck.url,
    enabled: true,
    ...(cleanLabel ? { label: cleanLabel } : {}),
    addedAt: new Date().toISOString().slice(0, 10),
  };

  if (feedCacheWipeGen === startInMemGen) {
    persistCachedFeed(finalId, urlCheck.url, probe.feed, probe.fetchedAt || Date.now(), cacheDir, startWipeMarker);
  }
  const nextCustom = [...existingCustom, entry];
  const saved = saveConfigSafe(
    { discover: { feeds: { custom: nextCustom } } },
    { ...(configDir ? { configDir } : {}), expectedFields: { discover: diskCfg.discover } }
  );
  if (!saved.ok) {
    const errObj = /** @type {{ code?: string, error?: string }} */ (saved);
    return { ok: false, code: errObj.code || 'WRITE_FAILED', error: errObj.error || 'Failed to save config.' };
  }
  return {
    ok: true,
    feed: entry,
    snapshot: probe.feed,
    itemCount: probe.feed.items.length,
    config: saved.config,
  };
}

function bundledFeed(id) {
  const spec = BUILTIN_DISCOVER_FEED_MAP.get(id);
  if (spec?.kind !== 'builtin-remote') return null;
  const file = path.join(getRepoRoot(), 'feeds', `${spec.id}.json`);
  const result = readRegularFileNoFollowSafe(file, { maxBytes: MAX_FEED_BYTES, skipTruncated: true });
  if (result.status !== 'ok' || result.truncated) return null;
  try {
    const checked = validateFeedPayload(JSON.parse(result.raw));
    return checked.ok && checked.feed.feedId === id ? checked.feed : null;
  } catch {
    return null;
  }
}

/**
 * Load locally cached snapshots for subscribed remote feeds synchronously (zero network calls).
 *
 * @param {Record<string, any> | null | undefined} config
 * @param {{ cacheDir?: string | null, nowMs?: number, offline?: boolean, env?: Record<string,string|undefined> }} [opts]
 * @returns {Record<string, { feed: any, fetchedAt: number, ageMs: number, fresh: boolean, url: string }>}
 */
export function loadCachedSubscribedFeedSnapshots(config, opts = {}) {
  const remoteFeeds = getSubscribedRemoteFeeds(config);
  /** @type {Record<string, { feed: any, fetchedAt: number, ageMs: number, fresh: boolean, url: string }>} */
  const out = {};
  for (const f of remoteFeeds) {
    const cached = readCachedFeed(f.id, f.url, opts);
    if (cached?.feed) {
      out[f.id] = { ...cached, url: f.url };
    } else if (f.builtin && isOfflineMode({ env: opts.env, offline: opts.offline, configOffline: config?.offlineMode })) {
      const feed = bundledFeed(f.id);
      if (feed) {
        const fetchedAt = Date.parse(feed.updatedAt);
        out[f.id] = { feed, fetchedAt, ageMs: (opts.nowMs ?? Date.now()) - fetchedAt, fresh: false, url: f.url };
      }
    }
  }
  return out;
}

/**
 * Fetch and cache ONLY currently subscribed remote feeds (never touches disabled/unsubscribed feeds).
 *
 * @feature network
 * @boundary Refreshes only subscribed remote/custom Discover feeds with partial-failure isolation and offline fallback.
 * @param {Record<string, any> | null | undefined} config
 * @param {Record<string, any>} [opts]
 */
export async function refreshSubscribedFeeds(config, opts = {}) {
  const subscribed = getSubscribedRemoteFeeds(config);
  let targets = subscribed;
  if (opts.feedId) {
    const want = String(opts.feedId).trim().toLowerCase();
    const allFeeds = listConfiguredFeeds(config);
    const matched = allFeeds.find((f) => f.id.toLowerCase() === want);
    if (!matched) {
      return { ok: false, code: 'NOT_FOUND', error: `Unknown feed "${want}".`, results: [], snapshots: {} };
    }
    if (!matched.enabled) {
      return {
        ok: false,
        code: 'FEED_DISABLED',
        error: `Feed "${matched.id}" is disabled; enable it first before refreshing.`,
        results: [],
        snapshots: {},
      };
    }
    if (!matched.remote || !matched.url) {
      return {
        ok: true,
        offline: false,
        results: [{ ok: true, feedId: matched.id, local: true, cached: false, stale: false }],
        snapshots: loadCachedSubscribedFeedSnapshots(config, opts),
      };
    }
    targets = [matched];
  }

  const results = await Promise.all(
    targets.map((f) =>
      fetchAndValidateFeed(f, {
        ...opts,
        config,
        allowLoopback: opts.allowLoopback === true,
      })
    )
  );
  const snapshots = loadCachedSubscribedFeedSnapshots(config, opts);
  for (const r of results) {
    if (r.feed) {
      snapshots[r.feedId] = {
        feed: r.feed,
        fetchedAt: r.fetchedAt || Date.now(),
        ageMs: 0,
        fresh: Boolean(r.ok),
        url: r.url,
      };
    }
  }
  const anyOffline = results.some((r) => r.offline);
  const anyFailed = results.some((r) => !r.ok);
  return {
    ok: !anyFailed,
    offline: anyOffline,
    results,
    snapshots,
  };
}

// Keep installed or archived entries out of the feed-only results.
export function attachCatalogFeeds(items, { state, registry, runtimeEnv, hasCommand, installedAppsById, opts }) {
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
  return attachDiscoverFeeds(items, {
    config: opts.config,
    feedSnapshots: opts.feedSnapshots,
    cacheDir: opts.cacheDir,
    ascii: opts.ascii,
    excludedItems: out,
  });
}

/**
 * Attach subscribed feed memberships, signal badges, and vetted/unvetted trust metadata to Discover items.
 * Matched catalog items remain vetted (`vetted: true`, preserving vetted `defaultInstall`); unmatched feed items
 * are appended as unvetted (`vetted: false`, `unvetted: true`, `defaultInstall: null`, `[feed:<name> · unvetted]`).
 *
 * @param {Array<Record<string, any>>} vettedItems
 * @param {{ config?: Record<string, any> | null, feedSnapshots?: Record<string, any> | null, cacheDir?: string | null, ascii?: boolean, excludedItems?: Array<Record<string, any>> }} [opts]
 * @returns {Array<Record<string, any>>}
 */
export function attachDiscoverFeeds(vettedItems, opts = {}) {
  const cfg = opts.config || loadConfigReadOnly();
  const subscribed = getSubscribedFeeds(cfg);
  const subscribedIds = new Set(subscribed.map((f) => f.id));
  const snapshots = opts.feedSnapshots || loadCachedSubscribedFeedSnapshots(cfg, { cacheDir: opts.cacheDir });

  const byId = new Map();
  const byRepo = new Map();
  const suppressedById = new Map();
  const suppressedByRepo = new Map();
  for (const ex of Array.isArray(opts.excludedItems) ? opts.excludedItems : []) {
    if (!ex || typeof ex !== 'object') continue;
    if (typeof ex.id === 'string' && ex.id) suppressedById.set(ex.id.toLowerCase(), ex);
    const repo = extractCanonicalGithubRepo(ex.homepage) || (typeof ex.skillRepo === 'string' ? ex.skillRepo.split('@')[0].toLowerCase() : null);
    if (repo && !suppressedByRepo.has(repo)) suppressedByRepo.set(repo, ex);
  }
  const enriched = (Array.isArray(vettedItems) ? vettedItems : []).map((raw) => {
    /** @type {Record<string, any>} */
    const item = {
      ...raw,
      vetted: true,
      unvetted: false,
      trustTier: 'vetted',
      feedIds: Array.isArray(raw.feedIds) ? [...raw.feedIds] : [],
      signalBadges: Array.isArray(raw.signalBadges) ? [...raw.signalBadges] : [],
    };
    if (subscribedIds.has('essential') && (item.hmCore === true || (typeof item.popularRank === 'number' && item.popularRank <= 5))) {
      addFeedTag(item, 'essential');
      item.signalBadges = mergeBadges(item.signalBadges, ['[essential]']);
    }
    const matchedInstalled = item.worksWithInfo?.matchedInstalled;
    if (subscribedIds.has('for-you') && Array.isArray(matchedInstalled) && matchedInstalled.length > 0) {
      addFeedTag(item, 'for-you');
      item.signalBadges = mergeBadges(item.signalBadges, [`[pairs: ${matchedInstalled[0]}]`]);
    }
    if (typeof item.id === 'string') byId.set(item.id.toLowerCase(), item);
    const repo = extractCanonicalGithubRepo(item.homepage) || (typeof item.skillRepo === 'string' ? item.skillRepo.split('@')[0].toLowerCase() : null);
    if (repo && !byRepo.has(repo)) byRepo.set(repo, item);
    return item;
  });

  const unvettedList = [];
  for (const feedDef of subscribed) {
    if (!feedDef.remote) continue;
    const snap = snapshots?.[feedDef.id];
    const items = snap?.feed?.items;
    if (!Array.isArray(items)) continue;
    for (const fi of items) {
      const catId = fi.vettedCatalogId ? fi.vettedCatalogId.toLowerCase() : null;
      const itemRepo = extractCanonicalGithubRepo(fi.repoUrl || fi.url);
      const matched =
        (catId && byId.get(catId)) ||
        byId.get(fi.id.toLowerCase()) ||
        (itemRepo && byRepo.get(itemRepo)) ||
        null;
      const sigBadges = formatSignalBadges(fi.signals, fi.sourceBadge, { ascii: Boolean(opts.ascii) });
      if (matched) {
        addFeedTag(matched, feedDef.id);
        matched.signalBadges = mergeBadges(matched.signalBadges, sigBadges);
        continue;
      }
      const suppressed =
        (catId && suppressedById.get(catId)) ||
        suppressedById.get(fi.id.toLowerCase()) ||
        (itemRepo && suppressedByRepo.get(itemRepo)) ||
        null;
      if (suppressed) continue;
      const unvettedBadge = formatUnvettedBadge(feedDef.id, { ascii: Boolean(opts.ascii) });
      unvettedList.push({
        id: fi.id,
        name: fi.name,
        vendor: sanitizeFeedText(fi.signals?.org || feedDef.label || feedDef.id, 48),
        category: fi.category,
        discoverKind: fi.category,
        description: fi.summary || '',
        homepage: fi.url,
        repoUrl: fi.repoUrl || fi.url,
        stars: fi.signals?.stars || null,
        starDelta7d: fi.signals?.starDelta7d ?? null,
        starDelta30d: fi.signals?.starDelta30d ?? null,
        via: 'feed',
        defaultInstall: null,
        manualInstall: true,
        alreadyInstalled: false,
        vetted: false,
        unvetted: true,
        trustTier: 'unvetted',
        sourceFeedId: feedDef.id,
        sourceFeedLabel: feedDef.label,
        feedIds: [feedDef.id],
        unvettedBadge,
        signalBadges: sigBadges,
        proposeUrl: buildProposeCatalogUrl(fi, feedDef.id),
        key: `disc:feed:${feedDef.id}:${fi.id}`,
      });
    }
  }
  return [...enriched, ...unvettedList];
}

/**
 * Look up an unvetted item by ID/key in cached subscribed feed snapshots so `hm install <id>` fails closed.
 *
 * @param {string} targetId
 * @param {Record<string, any> | null | undefined} config
 * @param {{ cacheDir?: string | null, feedSnapshots?: Record<string, any> | null }} [opts]
 */
export function findUnvettedFeedItemById(targetId, config, opts = {}) {
  const want = typeof targetId === 'string' ? targetId.trim().toLowerCase() : '';
  if (!want) return null;
  const snapshots = opts.feedSnapshots || loadCachedSubscribedFeedSnapshots(config, { cacheDir: opts.cacheDir });
  for (const feedDef of getSubscribedRemoteFeeds(config)) {
    const items = snapshots?.[feedDef.id]?.feed?.items;
    if (!Array.isArray(items)) continue;
    for (const fi of items) {
      if (fi.id.toLowerCase() === want || `disc:feed:${feedDef.id}:${fi.id}`.toLowerCase() === want) {
        return { ...fi, sourceFeedId: feedDef.id, vetted: false, unvetted: true, trustTier: 'unvetted' };
      }
    }
  }
  return null;
}
