import path from 'node:path';
import { getMinimalUserAgent } from './app-version.js';
import { loadConfigReadOnly } from './config.js';
import { prepareCoordParentAsync } from './coord-parents.js';
import { DATA_ROOT, DEFAULT_REGISTRY_URL } from './data-urls.js';
import { dataVersion, updateNotice } from './data-version.js';
import { hasCacheWipeOccurred, lstatSafe, readCacheWipeMarkerState, readRegularFileNoFollowSafe,
  withCacheWipeLockAsync, writeFileAtomic } from './fs-safe.js';
import { fetchWithNetPolicy, isOfflineMode } from './net.js';
import { getCacheDir } from './platform.js';
import { readResponseBytesLimited } from './registry.js';

const MAX_BYTES = 64 * 1024;
const url = `${DATA_ROOT}/manifest.json`;

function tag(value) {
  return typeof value === 'string' && /^(?:W\/)?"[!#-~]{1,254}"$/.test(value) ? value : null;
}

function versions(value) {
  const knowledge = dataVersion(value?.knowledge);
  const registry = dataVersion(value?.registry);
  return knowledge && registry ? { knowledge, registry, etag: tag(value.etag) } : null;
}

function read(file) {
  try {
    const result = readRegularFileNoFollowSafe(file, { maxBytes: 1024, skipTruncated: true });
    return result.status === 'ok' && !result.truncated ? versions(JSON.parse(result.raw)) : null;
  } catch {
    return null;
  }
}

/**
 * @feature network
 * @boundary Check harness-mgr-data/main/manifest.json over HTTPS without redirects. Offline mode keeps local data and skips the request.
 * @param {{env?: Record<string,string|undefined>, signal?: AbortSignal, fetchFn?: typeof fetch}} [opts]
 */
export async function checkDataVersions(opts = {}) {
  const env = opts.env ?? process.env;
  const signal = opts.signal;
  try {
    if (signal?.aborted || isOfflineMode({ env, configOffline: loadConfigReadOnly({ env }).offlineMode })) return null;
    const dir = getCacheDir({ env });
    if (lstatSafe(dir)?.isSymbolicLink()) return null;
    const file = path.join(dir, 'data-manifest-cache.json');
    const marker = readCacheWipeMarkerState(dir);
    const prior = read(file);
    const headers = { Accept: 'application/json', 'User-Agent': getMinimalUserAgent() };
    if (prior?.etag) headers['If-None-Match'] = prior.etag;
    const response = await fetchWithNetPolicy(url, { headers, signal, redirect: 'manual' }, {
      env, fetchFn: opts.fetchFn, defaultTimeoutMs: 2500, maxBytes: MAX_BYTES, purpose: 'Data version check',
    });
    if (response.status !== 200 || !response.body?.getReader) {
      await response.body?.cancel?.();
      return response.status === 304 && prior?.etag ? prior : null;
    }
    const body = await readResponseBytesLimited(response, MAX_BYTES);
    if (!body.ok) return null;
    const doc = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body.bytes));
    if (doc?.schemaVersion !== 1 || !dataVersion(doc.dataVersion)) return null;
    const result = versions({
      knowledge: doc.files?.['knowledge.json']?.dataVersion,
      registry: doc.files?.['registry.json']?.dataVersion,
      etag: response.headers.get('etag'),
    });
    if (!result || signal?.aborted) return null;
    try {
      await prepareCoordParentAsync(false, { signal });
      await withCacheWipeLockAsync(dir, () => {
        if (signal?.aborted || marker.status !== 'ok' || hasCacheWipeOccurred(dir, marker.marker)) return;
        writeFileAtomic(file, JSON.stringify(result), { mode: 0o600 });
      }, { signal });
    } catch { /* A read-only cache still permits a live version check. */ }
    return result;
  } catch {
    return null;
  }
}

export async function dataStatus(local, kind, signal) {
  const enabled = kind === 'registry' ? local.registryUrl === DEFAULT_REGISTRY_URL : local.official;
  const versions = enabled ? await checkDataVersions({ signal }) : null;
  const remoteDataVersion = versions?.[kind] ?? null;
  const available = updateNotice(remoteDataVersion, local.dataVersion);
  const updateAvailable = remoteDataVersion && local.dataVersion ? !!available : null;
  const notice = available || (updateAvailable === false ? 'Data is up to date.' : 'Data update check unavailable.');
  return { remoteDataVersion, updateAvailable, notice };
}
