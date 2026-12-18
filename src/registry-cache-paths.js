import path from 'node:path';
import { getCacheDir, IS_WIN } from './platform.js';

const REGISTRY_CACHE_SUBDIR = 'registry-cache';

/** `{ readOnly: true }` (or `skipCacheWrite: true`) forbids the legacy-URL re-key write. */
export function isReadOnlyCacheLookup(cacheDirOrOpts) {
  return Boolean(
    cacheDirOrOpts &&
      typeof cacheDirOrOpts === 'object' &&
      (cacheDirOrOpts.readOnly || cacheDirOrOpts.skipCacheWrite)
  );
}

export function extractCacheDir(cacheDirOrOpts) {
  if (typeof cacheDirOrOpts === 'string' && cacheDirOrOpts.trim()) return cacheDirOrOpts;
  if (
    cacheDirOrOpts &&
    typeof cacheDirOrOpts === 'object' &&
    typeof cacheDirOrOpts.cacheDir === 'string' &&
    cacheDirOrOpts.cacheDir.trim()
  ) {
    return cacheDirOrOpts.cacheDir;
  }
  return null;
}

export function resolveCacheBaseDir(cacheDir) {
  const custom = extractCacheDir(cacheDir);
  return custom || getCacheDir();
}

export function getRegistryCacheDir(cacheDir) {
  return path.join(resolveCacheBaseDir(cacheDir), REGISTRY_CACHE_SUBDIR);
}

export function getCacheDirKey(cacheDir) {
  const resolvedDir = path.resolve(getRegistryCacheDir(cacheDir));
  return IS_WIN ? resolvedDir.toLowerCase() : resolvedDir;
}

export function getMemoryCacheKey(canonicalUrl, cacheDir) {
  return `${getCacheDirKey(cacheDir)}\0${canonicalUrl}`;
}
