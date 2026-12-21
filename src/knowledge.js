import path from 'node:path';
import { dataVersion, updatedNotice } from './data-version.js';
import { createHash } from 'node:crypto';
import { getAppVersion, getRepoRoot, getMinimalUserAgent } from './app-version.js';
import { loadConfigReadOnly } from './config.js';
import { prepareCoordParentAsync } from './coord-parents.js';
import {
  hasCacheWipeOccurred, lstatSafe, readCacheWipeMarkerState, readRegularFileNoFollowSafe,
  withCacheWipeLockAsync, writeFileAtomic,
} from './fs-safe.js';
import { fetchWithNetPolicy, isOfflineMode } from './net.js';
import { getCacheDir, IS_WIN, readPlatformEnvVar } from './platform.js';
import { readResponseBytesLimited } from './registry.js';
import { DEFAULT_KNOWLEDGE_URL, knowledgeHttpsUrl } from './knowledge-url.js';
import {
  MAX_KNOWLEDGE_BYTES, SUPPORTED_KNOWLEDGE_CAPABILITIES, compatible, resolveValidated, validateKnowledgePack,
} from './knowledge-schema.js';

export { DEFAULT_KNOWLEDGE_URL, SUPPORTED_KNOWLEDGE_CAPABILITIES, validateKnowledgePack };

const pendingRefresh = new Map();
const TTL = 6 * 60 * 60 * 1000;
const HEX_CHARS = '0123456789abcdef';
const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=';
const ETAG_CHARS = '!"#$%&\'()*+,-./0123456789:;<=>?@ABCDEFGHIJKLMNOPQRSTUVWXYZ[\\]^_`abcdefghijklmnopqrstuvwxyz{|}~';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
function cleanHex64(value) {
  if (typeof value !== 'string' || value.length !== 64) return null;
  let out = '';
  for (let i = 0; i < 64; i++) {
    const idx = HEX_CHARS.indexOf(value[i]);
    if (idx < 0) return null;
    out += HEX_CHARS[idx];
  }
  return out;
}
function cleanBase64(bytes) {
  const raw = Buffer.from(bytes).toString('base64');
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    const idx = B64_CHARS.indexOf(raw[i]);
    if (idx < 0) return null;
    out += B64_CHARS[idx];
  }
  return out;
}
function tag(value) {
  if (typeof value !== 'string' || !/^(?:W\/)?"[!#-~]{0,254}"$/.test(value)) return null;
  let out = '';
  for (let i = 0; i < value.length; i++) {
    const idx = ETAG_CHARS.indexOf(value[i]);
    if (idx < 0) return null;
    out += ETAG_CHARS[idx];
  }
  return out;
}

function parse(bytes) {
  if (!bytes || bytes.length > MAX_KNOWLEDGE_BYTES) return null;
  const pack = validateKnowledgePack(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)));
  return pack ? { pack, sha256: digest(bytes) } : null;
}

function read(file, maxBytes) {
  const record = readRegularFileNoFollowSafe(file, { maxBytes, skipTruncated: true });
  return record.status === 'ok' && !record.truncated && record.st.size === record.bytes.length ? record.bytes : null;
}

function bundled() {
  const file = path.join(getRepoRoot(), 'catalog', 'knowledge.json');
  const snapshot = parse(read(file, MAX_KNOWLEDGE_BYTES));
  if (!snapshot) throw new Error('Invalid bundled knowledge pack');
  return snapshot;
}

export function resolveKnowledgeForHmVersion(pack, hmVersion, capabilities = SUPPORTED_KNOWLEDGE_CAPABILITIES) {
  const validated = validateKnowledgePack(pack);
  return resolveValidated(compatible(validated, hmVersion) ? validated : bundled().pack, hmVersion, capabilities);
}

/** @typedef {{ env?: Record<string,string|undefined>, cacheDir?: string, knowledgeUrl?: string|null,
 * hmVersion?: string, force?: boolean, signal?: AbortSignal, fetchFn?: typeof fetch }} KnowledgeOptions */

/** @param {KnowledgeOptions} opts */
function context(opts) {
  const env = opts.env ?? process.env;
  const config = loadConfigReadOnly({ env });
  const override = IS_WIN ? readPlatformEnvVar(env, 'HM_KNOWLEDGE_URL', true) : env.HM_KNOWLEDGE_URL;
  const url = knowledgeHttpsUrl(override || opts.knowledgeUrl || config.knowledgeUrl || DEFAULT_KNOWLEDGE_URL);
  const dir = opts.cacheDir || getCacheDir({ env });
  return {
    env, config, url, dir, file: path.join(dir, 'knowledge-cache.json'),
    version: opts.hmVersion ?? getAppVersion(), urlHash: url && digest(url),
  };
}

function cacheBytes(ctx) {
  try {
    if (!ctx.url || lstatSafe(ctx.dir)?.isSymbolicLink()) return null;
    return read(ctx.file, 2 * MAX_KNOWLEDGE_BYTES);
  } catch {
    return null;
  }
}

function cached(ctx, bytes = cacheBytes(ctx)) {
  try {
    if (!bytes) return null;
    const record = JSON.parse(bytes.toString('utf8'));
    const { urlHash, body, sha256, lastSyncedAt, etag, endpoint } = record;
    const time = Date.parse(lastSyncedAt);
    if (urlHash !== ctx.urlHash || typeof body !== 'string' || !Number.isFinite(time) ||
        new Date(time).toISOString() !== lastSyncedAt || time > Date.now()) return null;
    const decoded = Buffer.from(body, 'base64');
    if (decoded.toString('base64') !== body) return null;
    const data = parse(decoded);
    if (!data || data.sha256 !== sha256 || !compatible(data.pack, ctx.version)) return null;
    return { ...data, previousDataVersion: dataVersion(record.previousDataVersion), body, endpoint, lastSyncedAt, etag: tag(etag), time };
  } catch {
    return null;
  }
}

function active(ctx, cache) {
  const { pack, sha256 } = cache || bundled();
  const { resolved, stats, sections } = resolveValidated(pack, ctx.version, SUPPORTED_KNOWLEDGE_CAPABILITIES);
  return {
    resolved, stats, sections, sha256, schemaVersion: pack.schemaVersion, dataVersion: pack.dataVersion,
    updatedAt: pack.updatedAt, previousDataVersion: cache?.previousDataVersion ?? null,
    official: ctx.url === DEFAULT_KNOWLEDGE_URL,
    source: cache ? 'remote-cache' : 'bundled', etag: cache?.etag ?? null, lastSyncedAt: cache?.lastSyncedAt ?? null,
  };
}

/** Read only the local snapshot. The TTL controls network revalidation, including after offline use.
 * @param {KnowledgeOptions} [opts]
 */
export function getActiveKnowledge(opts = {}) {
  const ctx = context(opts);
  return active(ctx, cached(ctx));
}

async function download(ctx, prior, opts) {
  let url = ctx.url;
  for (let hop = 0; hop <= 3; hop++) {
    // A redirect must never carry a validator to a different endpoint.
    const endpoint = digest(url);
    const validator = prior?.endpoint === endpoint && prior.etag;
    const headers = { 'User-Agent': getMinimalUserAgent(), Accept: 'application/json' };
    if (validator) headers['If-None-Match'] = validator;
    const response = await fetchWithNetPolicy(url, { redirect: 'manual', headers, signal: opts.signal }, {
      env: ctx.env, fetchFn: opts.fetchFn, maxBytes: MAX_KNOWLEDGE_BYTES, defaultTimeoutMs: 4500,
      purpose: 'Knowledge pack refresh',
    });
    const etag = tag(response.headers.get('etag'));
    if (response.status === 200) {
      if (!response.body?.getReader) return null;
      const result = await readResponseBytesLimited(response, MAX_KNOWLEDGE_BYTES);
      if (!result.ok) return null;
      const data = parse(result.bytes);
      if (!data || !compatible(data.pack, ctx.version)) return null;
      const body = cleanBase64(result.bytes);
      const safeSha = cleanHex64(data.sha256);
      if (!body || !safeSha) return null;
      return { ...data, sha256: safeSha, body, endpoint: cleanHex64(endpoint), etag };
    }
    await response.body?.cancel?.();
    if (response.status === 304 && validator) return { ...prior, etag: etag ?? validator };
    if (![301, 302, 303, 307, 308].includes(response.status)) return null;
    const location = response.headers.get('location');
    if (!location || /[\x00-\x1f\x7f\\]/.test(location)) return null;
    url = knowledgeHttpsUrl(new URL(location, url).href);
    if (!url) return null;
  }
  return null;
}

/**
 * @feature network
 * @boundary Fetch a declarative pack over HTTPS with at most three checked redirects and a 512 KiB streaming cap. Cache only validated compatible bytes.
 * @param {KnowledgeOptions} [opts]
 */
export async function refreshRemoteKnowledge(opts = {}) {
  const ctx = context(opts);
  // Compare the whole file under the write lock, even if it belongs to another mirror.
  const initial = cacheBytes(ctx);
  const initialHash = initial && digest(initial);
  const prior = cached(ctx, initial);
  const fallback = error => ({ ...active(ctx, null), ok: false, error });
  if (isOfflineMode({ env: ctx.env, configOffline: ctx.config.offlineMode }))
    return { ...active(ctx, prior), ok: true, offline: true };
  if (!ctx.url) return fallback('Invalid knowledge URL');
  if (!opts.force && prior && Date.now() - prior.time < TTL) return { ...active(ctx, prior), ok: true };
  const request = Symbol();
  pendingRefresh.set(ctx.file, request);
  try {
    await prepareCoordParentAsync(false, { signal: opts.signal });
    const marker = readCacheWipeMarkerState(ctx.dir);
    const data = await download(ctx, prior, opts);
    if (!data) return fallback('No compatible knowledge pack received');
    const safeBody = typeof data.body === 'string' ? data.body : null;
    const safeSha = cleanHex64(data.sha256);
    const safeEndpoint = cleanHex64(data.endpoint);
    const safeUrlHash = cleanHex64(ctx.urlHash);
    const safeEtag = tag(data.etag);
    if (!safeBody || !safeSha || !safeEndpoint || !safeUrlHash) return fallback('No compatible knowledge pack received');
    const previous = (prior || bundled()).pack.dataVersion;
    const next = data.pack.dataVersion;
    const record = {
      previousDataVersion: previous === next ? prior?.previousDataVersion ?? null : previous,
      body: safeBody,
      sha256: safeSha,
      etag: safeEtag,
      endpoint: safeEndpoint,
      urlHash: safeUrlHash,
      lastSyncedAt: new Date().toISOString(),
    };
    const saved = await withCacheWipeLockAsync(ctx.dir, () => {
      if (pendingRefresh.get(ctx.file) !== request) return false;
      if (opts.signal?.aborted || marker.status !== 'ok' || hasCacheWipeOccurred(ctx.dir, marker.marker)) return false;
      const current = cacheBytes(ctx);
      if (initialHash !== (current && digest(current))) return !!cached(ctx, current);
      writeFileAtomic(ctx.file, JSON.stringify(record), { mode: 0o600 });
      return true;
    }, { signal: opts.signal, busyValue: false });
    const result = saved && cached(ctx);
    return result ? { ...active(ctx, result), ok: true, updateNotice: updatedNotice(previous, result.pack.dataVersion) } : fallback('Knowledge cache unavailable');
  } catch {
    return fallback('Knowledge sync failed');
  } finally {
    if (pendingRefresh.get(ctx.file) === request) pendingRefresh.delete(ctx.file);
  }
}
