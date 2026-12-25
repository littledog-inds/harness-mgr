import fs from 'node:fs';
import path from 'node:path';
import { getCacheDir, IS_WIN } from './platform.js';
import { readCacheWipeMarkerState, withCacheWipeLockAsync, writeFileAtomic } from './fs-safe.js';
import { prepareCoordParentAsync } from './coord-parents.js';
import { isPlainObject, jsonDeepEqual } from './json-equal.js';
import { validNpmVersion } from './npm-version.js';
import { getMinimalUserAgent } from './app-version.js';
import {
  createLinkedTimeoutController,
  fetchWithNetPolicy,
  getConfigUseGithubToken,
  getGithubAuthOverrideReason,
  getLocalCacheWipeGeneration,
  isGithubAuthEnabled,
  isOfflineError,
  isOfflineMode,
  resolveNetworkTimeoutMs,
  setConfigUseGithubToken,
} from './net.js';

export { setConfigUseGithubToken, getConfigUseGithubToken, isGithubAuthEnabled, getGithubAuthOverrideReason };

const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes
const STARS_TTL_MS = 6 * 60 * 60 * 1000; // 6 hours
const NOTES_TTL_MS = 60 * 60 * 1000; // 1 hour
const VERSION_CACHE_SCHEMA = 2;
const MAX_CACHE_FILE_BYTES = 256 * 1024; // 256 KiB hard cap
const READ_CHUNK_BYTES = 16 * 1024;
const MAX_INSTALLED_ENTRIES = 256;
const MAX_BINARY_VERSION_ENTRIES = 512;
const MAX_SOURCE_ENTRIES = 256;
const MAX_NOTES_ENTRIES = 64;
const MAX_NOTES_BODY_CHARS = 4096;

const FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const SAFE_HARNESS_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const SAFE_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const CTRL_CHAR_RE_G = /[\x00-\x1f\x7f]/g;

function isSafePropKey(key) {
  return typeof key === 'string' && key.length > 0 && !FORBIDDEN_KEYS.has(key);
}

function setCleanProp(obj, key, value) {
  Object.defineProperty(obj, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

function reconstructPrintableText(str, maxLen = 220) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === undefined || cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    const next = String.fromCodePoint(cp);
    if (out.length + next.length > maxLen) break;
    out += next;
  }
  return out;
}

function reconstructMultilineText(str, maxLen = MAX_NOTES_BODY_CHARS) {
  let out = '';
  for (const ch of str) {
    const cp = ch.codePointAt(0);
    if (cp === undefined) continue;
    if (cp === 0x0a) {
      if (out.length + 1 > maxLen) break;
      out += '\n';
      continue;
    }
    if (cp === 0x0d) continue;
    if (cp === 0x09) {
      if (out.length + 1 > maxLen) break;
      out += ' ';
      continue;
    }
    if (cp < 0x20 || cp === 0x7f || (cp >= 0x80 && cp <= 0x9f)) continue;
    const next = String.fromCodePoint(cp);
    if (out.length + next.length > maxLen) break;
    out += next;
  }
  return out;
}

function sanitizeSingleLine(val, maxLen = 220) {
  if (typeof val !== 'string') return '';
  const stripped = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(CTRL_CHAR_RE_G, '')
    .trim();
  return reconstructPrintableText(stripped, maxLen);
}

function sanitizeMultiline(val, maxLen = MAX_NOTES_BODY_CHARS) {
  if (typeof val !== 'string') return '';
  const stripped = val
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .trim();
  return reconstructMultilineText(stripped, maxLen);
}

function sanitizeNonNegInt(val, maxVal = Number.MAX_SAFE_INTEGER) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  const n = Math.trunc(val);
  if (n < 0 || n > maxVal) return null;
  return n === 0 ? 0 : n;
}

function sanitizeNonNegFinite(val, maxVal = Number.MAX_SAFE_INTEGER) {
  if (typeof val !== 'number' || !Number.isFinite(val)) return null;
  if (val < 0 || val > maxVal) return null;
  return val === 0 ? 0 : val;
}

function sanitizeVersionValue(val) {
  if (typeof val !== 'string') return null;
  // Registry and cache reads must compare the same complete prerelease identifiers.
  if (val.length > 64 && validNpmVersion(val)) return val;
  const clean = sanitizeSingleLine(val, 64);
  if (!clean) return null;
  const lower = clean.toLowerCase();
  if (lower === 'unknown' || lower === 'timeout') return null;
  return clean;
}

function sanitizePathValue(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return null;
  const clean = reconstructPrintableText(trimmed, 1024);
  return clean || null;
}

function sanitizeDateStr(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!SAFE_DATE_RE.test(trimmed)) return null;
  const year = Number.parseInt(trimmed.slice(0, 4), 10);
  const month = Number.parseInt(trimmed.slice(5, 7), 10);
  const day = Number.parseInt(trimmed.slice(8, 10), 10);
  if (!Number.isSafeInteger(year) || !Number.isSafeInteger(month) || !Number.isSafeInteger(day)) return null;
  return `${String(year).padStart(4, '0')}-${String(month).padStart(2, '0')}-${String(day).padStart(2, '0')}`;
}

function sanitizeHttpUrl(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (!trimmed || trimmed.length > 1024) return null;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
    if (u.username || u.password) return null;
    const href = u.toString();
    if (!href || href.length > 1024) return null;
    return reconstructPrintableText(href, 1024);
  } catch {
    return null;
  }
}

function sanitizeHarnessId(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  if (trimmed.length === 0 || trimmed.length > 64) return null;
  if (/[\x00-\x1f\x7f-\x9f]/.test(trimmed)) return null;
  if (!isSafePropKey(trimmed) || !SAFE_HARNESS_ID_RE.test(trimmed)) return null;
  return trimmed;
}

function sanitizeSourceKey(key) {
  if (!isSafePropKey(key) || key.length > 180) return null;
  if (
    !key.startsWith('npm:') && !key.startsWith('pypi:') && !key.startsWith('github:') &&
    !key.startsWith('brew:') && !key.startsWith('stars:') && !key.startsWith('notes:')
  ) {
    return null;
  }
  const clean = sanitizeSingleLine(key, 180);
  if (!clean || clean !== key.trim()) return null;
  return clean;
}

function sanitizeLatestSourceKey(val) {
  const key = sanitizeSourceKey(val);
  if (!key) return null;
  if (!key.startsWith('npm:') && !key.startsWith('pypi:') && !key.startsWith('github:') && !key.startsWith('brew:')) {
    return null;
  }
  return key;
}

function sanitizeInstalledEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const installedVersion = sanitizeVersionValue(raw.installedVersion);
  const activePath = sanitizePathValue(raw.activePath);
  const mtimeMs = sanitizeNonNegInt(raw.mtimeMs);
  const sizeBytes = sanitizeNonNegInt(raw.sizeBytes);
  const checkedAt = sanitizeNonNegInt(raw.checkedAt);
  const latestVersion = sanitizeVersionValue(raw.latestVersion);
  const latestCheckedAt = sanitizeNonNegInt(raw.latestCheckedAt);
  const latestSourceKey = latestVersion ? sanitizeLatestSourceKey(raw.latestSourceKey) : null;

  if (!installedVersion && !latestVersion) return null;
  return {
    installedVersion,
    activePath,
    mtimeMs,
    sizeBytes,
    checkedAt,
    latestVersion,
    latestCheckedAt,
    latestSourceKey,
  };
}

function sanitizeNotesData(raw) {
  if (!isPlainObject(raw)) return null;
  const source = sanitizeSingleLine(raw.source, 120) || 'Local catalog';
  const version = sanitizeSingleLine(raw.version, 64) || 'latest';
  const publishedAt = sanitizeDateStr(raw.publishedAt);
  const url = sanitizeHttpUrl(raw.url);
  const body = sanitizeMultiline(raw.body, MAX_NOTES_BODY_CHARS);
  return { source, version, publishedAt, url, body };
}

function sanitizeBinaryVersionEntry(raw) {
  if (!isPlainObject(raw)) return null;
  const filePath = sanitizePathValue(raw.path ?? raw.activePath);
  const size = sanitizeNonNegInt(raw.size ?? raw.sizeBytes);
  const mtimeMs = sanitizeNonNegFinite(raw.mtimeMs);
  const version = sanitizeVersionValue(raw.version);
  const checkedAt = sanitizeNonNegInt(raw.checkedAt) ?? 0;
  if (!filePath || size === null || mtimeMs === null || !version) return null;
  return {
    path: filePath,
    size,
    mtimeMs,
    version,
    checkedAt,
  };
}

function normalizeBinaryCacheKey(filePath) {
  const clean = sanitizePathValue(filePath);
  if (!clean) return null;
  const norm = path.normalize(clean);
  const key = IS_WIN ? norm.toLowerCase() : norm;
  if (!isSafePropKey(key) || key.length > 1024) return null;
  return key;
}

function createEmptyVersionCache() {
  return {
    schemaVersion: VERSION_CACHE_SCHEMA,
    installedById: {},
  };
}

function sanitizeVersionCache(raw) {
  const out = createEmptyVersionCache();
  if (!isPlainObject(raw)) return out;

  if (isPlainObject(raw.installedById)) {
    let installedCount = 0;
    for (const [rawId, rawEntry] of Object.entries(raw.installedById)) {
      if (installedCount >= MAX_INSTALLED_ENTRIES) break;
      const id = sanitizeHarnessId(rawId);
      if (!id) continue;
      const cleanEntry = sanitizeInstalledEntry(rawEntry);
      if (!cleanEntry) continue;
      setCleanProp(out.installedById, id, cleanEntry);
      installedCount += 1;
    }
  }

  if (isPlainObject(raw.binaryVersions)) {
    const cleanBinaries = {};
    let binaryCount = 0;
    for (const [rawKey, rawEntry] of Object.entries(raw.binaryVersions)) {
      if (binaryCount >= MAX_BINARY_VERSION_ENTRIES) break;
      const key = normalizeBinaryCacheKey(rawKey);
      if (!key) continue;
      const cleanEntry = sanitizeBinaryVersionEntry(rawEntry);
      if (!cleanEntry || !sameBinaryPath(cleanEntry.path, key)) continue;
      setCleanProp(cleanBinaries, key, cleanEntry);
      binaryCount += 1;
    }
    if (binaryCount > 0) {
      setCleanProp(out, 'binaryVersions', cleanBinaries);
    }
  }

  let sourceCount = 0;
  let notesCount = 0;
  for (const [rawKey, rawVal] of Object.entries(raw)) {
    if (rawKey === 'schemaVersion' || rawKey === 'installedById' || rawKey === 'binaryVersions') continue;
    const key = sanitizeSourceKey(rawKey);
    if (!key || !isPlainObject(rawVal)) continue;

    if (key.startsWith('npm:') || key.startsWith('pypi:') || key.startsWith('github:') || key.startsWith('brew:')) {
      if (sourceCount >= MAX_SOURCE_ENTRIES) continue;
      const version = sanitizeVersionValue(rawVal.version);
      const ts = sanitizeNonNegInt(rawVal.ts);
      if (!version || ts === null) continue;
      setCleanProp(out, key, { version, ts });
      sourceCount += 1;
    } else if (key.startsWith('stars:')) {
      if (sourceCount >= MAX_SOURCE_ENTRIES) continue;
      const stars = sanitizeNonNegInt(rawVal.stars, 100_000_000);
      const ts = sanitizeNonNegInt(rawVal.ts);
      if (stars === null || ts === null) continue;
      setCleanProp(out, key, { stars, ts });
      sourceCount += 1;
    } else if (key.startsWith('notes:')) {
      if (notesCount >= MAX_NOTES_ENTRIES) continue;
      const data = sanitizeNotesData(rawVal.data);
      const ts = sanitizeNonNegInt(rawVal.ts);
      if (!data || ts === null) continue;
      setCleanProp(out, key, { data, ts });
      notesCount += 1;
    }
  }

  return out;
}

function resolveCacheDirArg(cacheDirOrOpts) {
  if (typeof cacheDirOrOpts === 'string' && cacheDirOrOpts.trim()) {
    return path.resolve(cacheDirOrOpts.trim());
  }
  if (
    cacheDirOrOpts &&
    typeof cacheDirOrOpts === 'object' &&
    typeof cacheDirOrOpts.cacheDir === 'string' &&
    cacheDirOrOpts.cacheDir.trim()
  ) {
    return path.resolve(cacheDirOrOpts.cacheDir.trim());
  }
  if (!process.env.HM_CACHE_DIR?.trim() && process.env.HM_CONFIG_DIR?.trim()) {
    return path.resolve(process.env.HM_CONFIG_DIR.trim());
  }
  return getCacheDir();
}

function sameBinaryPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  const na = path.normalize(ta);
  const nb = path.normalize(tb);
  return IS_WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Return the full path to `version-cache.json` inside `cacheDir` (or the default hm cache directory).
 */
export function getVersionCachePath(cacheDir = null) {
  return path.join(resolveCacheDirArg(cacheDir), 'version-cache.json');
}

/**
 * Safely read and validate `<cacheDir>/version-cache.json` using descriptor-based TOCTOU-safe I/O
 * with a strict 256 KiB read cap. Returns a clean empty v2 cache structure on missing/corrupt/oversized files.
 * @returns {Record<string, any>}
 */
export function readVersionCache(opts = {}) {
  const filePath = getVersionCachePath(opts);
  const openFlags =
    fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(filePath, openFlags);
    const fdStat = fs.fstatSync(fd);
    if (!fdStat.isFile() || fdStat.size > MAX_CACHE_FILE_BYTES) {
      return createEmptyVersionCache();
    }

    const chunks = [];
    const chunkBuf = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let totalRead = 0;
    while (totalRead <= MAX_CACHE_FILE_BYTES) {
      const toRead = Math.min(READ_CHUNK_BYTES, MAX_CACHE_FILE_BYTES + 1 - totalRead);
      const bytesRead = fs.readSync(fd, chunkBuf, 0, toRead, null);
      if (bytesRead === 0) break;
      totalRead += bytesRead;
      if (totalRead > MAX_CACHE_FILE_BYTES) {
        return createEmptyVersionCache();
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, bytesRead)));
    }

    const rawText = Buffer.concat(chunks, totalRead).toString('utf8');
    if (!rawText.trim()) return createEmptyVersionCache();
    const parsed = JSON.parse(rawText);
    return sanitizeVersionCache(parsed);
  } catch {
    return createEmptyVersionCache();
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch { /* best-effort fd close */ }
    }
  }
}

/**
 * Sanitize and atomically persist `version-cache.json` (`0o600` temp file + full write loop + rename).
 * @feature config-writes
 * @boundary Sanitizes and atomically writes version-cache.json with mode 0600.
 */
export function writeVersionCache(cache, opts = {}) {
  const cleanCache = sanitizeVersionCache(cache);
  let payload = JSON.stringify(cleanCache, null, 2);

  // Keep serialized cache strictly within the 256 KiB reader cap by trimming oldest notes, then oldest binary entries.
  if (Buffer.byteLength(payload, 'utf8') > MAX_CACHE_FILE_BYTES) {
    const noteKeys = Object.keys(cleanCache)
      .filter((k) => k.startsWith('notes:'))
      .sort((a, b) => (cleanCache[a]?.ts || 0) - (cleanCache[b]?.ts || 0));
    for (const nk of noteKeys) {
      delete cleanCache[nk];
      payload = JSON.stringify(cleanCache, null, 2);
      if (Buffer.byteLength(payload, 'utf8') <= MAX_CACHE_FILE_BYTES) break;
    }
    if (Buffer.byteLength(payload, 'utf8') > MAX_CACHE_FILE_BYTES && isPlainObject(cleanCache.binaryVersions)) {
      const binKeys = Object.keys(cleanCache.binaryVersions).sort(
        (a, b) => (cleanCache.binaryVersions[a]?.checkedAt || 0) - (cleanCache.binaryVersions[b]?.checkedAt || 0)
      );
      for (const bk of binKeys) {
        delete cleanCache.binaryVersions[bk];
        if (Object.keys(cleanCache.binaryVersions).length === 0) {
          delete cleanCache.binaryVersions;
        }
        payload = JSON.stringify(cleanCache, null, 2);
        if (Buffer.byteLength(payload, 'utf8') <= MAX_CACHE_FILE_BYTES) break;
      }
    }
    if (Buffer.byteLength(payload, 'utf8') > MAX_CACHE_FILE_BYTES) {
      return false;
    }
  }

  const destPath = getVersionCachePath(opts);
  try {
    writeFileAtomic(destPath, payload, {
      mode: 0o600,
      tmpPrefix: '.version-cache',
    });
    return true;
  } catch {
    return false;
  }
}

/**
 * Look up a cached installed version entry for `harnessId` ONLY when `fileSig` matches
 * `activePath` (case-insensitive on win32), `mtimeMs`, and `sizeBytes`.
 * @param {any} harnessId
 * @param {any} fileSig
 * @param {Record<string, any>} [cacheOrOpts]
 */
export function getCachedInstalledVersion(harnessId, fileSig, cacheOrOpts = {}) {
  const id = sanitizeHarnessId(harnessId);
  if (!id) return null;
  if (!fileSig || typeof fileSig !== 'object') return null;

  const sigPath = sanitizePathValue(fileSig.activePath);
  const sigMtime = sanitizeNonNegInt(fileSig.mtimeMs);
  const sigSize = sanitizeNonNegInt(fileSig.sizeBytes);
  if (!sigPath || sigMtime === null || sigSize === null) return null;

  const cache =
    cacheOrOpts && typeof cacheOrOpts === 'object' && isPlainObject(cacheOrOpts.installedById)
      ? cacheOrOpts
      : readVersionCache(cacheOrOpts);

  if (!isPlainObject(cache?.installedById) || !Object.hasOwn(cache.installedById, id)) {
    return null;
  }
  const entry = sanitizeInstalledEntry(cache.installedById[id]);
  if (!entry || !entry.installedVersion) return null;
  if (!entry.activePath || entry.mtimeMs === null || entry.sizeBytes === null) return null;

  if (!sameBinaryPath(entry.activePath, sigPath)) return null;
  if (entry.mtimeMs !== sigMtime || entry.sizeBytes !== sigSize) return null;

  return {
    installedVersion: entry.installedVersion,
    activePath: entry.activePath,
    mtimeMs: entry.mtimeMs,
    sizeBytes: entry.sizeBytes,
    checkedAt: entry.checkedAt,
    latestVersion: entry.latestVersion,
    latestCheckedAt: entry.latestCheckedAt,
    latestSourceKey: entry.latestSourceKey,
  };
}

/**
 * Record verified installed harness versions and binary file signatures into `version-cache.json`,
 * preserving any previously cached `latestVersion` / `latestCheckedAt` / `latestSourceKey` metadata
 * on each harness ID while explicitly purging stale healthy signatures for `needs-repair` harnesses.
 */
export function recordInstalledVersionCache(harnesses, opts = {}) {
  const cache = readVersionCache(opts);
  if (!Array.isArray(harnesses) || harnesses.length === 0) return cache;

  const now = sanitizeNonNegInt(opts?.now) ?? Math.trunc(Date.now());
  let changed = false;

  for (const h of harnesses) {
    if (!h || !h.installed || (opts?.skipUnverified && h.needsLiveProbe === true)) continue;
    const id = sanitizeHarnessId(h.id);
    if (!id) continue;

    const prev = Object.hasOwn(cache.installedById, id) ? sanitizeInstalledEntry(cache.installedById[id]) : null;
    if (h.health === 'needs-repair' || h.updateStatus === 'needs-repair') {
      if (prev) {
        if (prev.latestVersion) {
          if (
            prev.installedVersion !== null ||
            prev.activePath !== null ||
            prev.mtimeMs !== null ||
            prev.sizeBytes !== null ||
            prev.checkedAt !== null
          ) {
            setCleanProp(cache.installedById, id, {
              installedVersion: null,
              activePath: null,
              mtimeMs: null,
              sizeBytes: null,
              checkedAt: null,
              latestVersion: prev.latestVersion,
              latestCheckedAt: prev.latestCheckedAt,
              latestSourceKey: prev.latestSourceKey,
            });
            changed = true;
          }
        } else {
          delete cache.installedById[id];
          changed = true;
        }
      }
      continue;
    }

    const installedVersion = sanitizeVersionValue(h.installedVersion);
    const activePath = sanitizePathValue(h.activePath);
    const hasBinaryFields = h.binaryMtimeMs !== undefined || h.binarySizeBytes !== undefined;
    const rawMtime = hasBinaryFields ? h.binaryMtimeMs : h.mtimeMs;
    const rawSize = hasBinaryFields ? h.binarySizeBytes : h.sizeBytes;
    const mtimeMs = sanitizeNonNegInt(rawMtime);
    const sizeBytes = sanitizeNonNegInt(rawSize);
    if (!installedVersion || !activePath || mtimeMs === null || sizeBytes === null) continue;

    const checkedAt = h.fromVersionCache
      ? sanitizeNonNegInt(h.cachedCheckedAt) ?? prev?.checkedAt ?? now
      : now;

    const itemSourceKey = getSourceCacheKey(h.latestSource);
    const itemLatestVersion = sanitizeVersionValue(h.latestVersion);
    let latestVersion = prev?.latestVersion ?? null;
    let latestCheckedAt = prev?.latestCheckedAt ?? null;
    let latestSourceKey = prev?.latestSourceKey ?? null;
    if (itemLatestVersion) {
      if (!latestVersion || (itemSourceKey && latestSourceKey && itemSourceKey !== latestSourceKey)) {
        latestVersion = itemLatestVersion;
        latestCheckedAt = prev?.latestSourceKey === itemSourceKey ? (prev?.latestCheckedAt ?? null) : null;
        latestSourceKey = itemSourceKey;
      } else if (!latestSourceKey && itemSourceKey) {
        latestSourceKey = itemSourceKey;
      }
    } else if (itemSourceKey && latestSourceKey && itemSourceKey !== latestSourceKey) {
      latestVersion = null;
      latestCheckedAt = null;
      latestSourceKey = null;
    }

    setCleanProp(cache.installedById, id, {
      installedVersion,
      activePath,
      mtimeMs,
      sizeBytes,
      checkedAt,
      latestVersion,
      latestCheckedAt,
      latestSourceKey,
    });
    changed = true;
  }

  if (changed) {
    writeVersionCache(cache, opts);
  }
  return cache;
}

/**
 * Read a file's `(path, size, mtimeMs)` signature for binary-version cache lookup/invalidation.
 * Metadata-only stat (never paired with `readFileSync`).
 */
export function getBinaryVersionSignature(filePath) {
  const cleanPath = sanitizePathValue(filePath);
  if (!cleanPath) return null;
  try {
    const st = fs.statSync(cleanPath);
    if (!st.isFile()) return null;
    if (!Number.isFinite(st.size) || !Number.isFinite(st.mtimeMs)) return null;
    const size = sanitizeNonNegInt(st.size);
    const mtimeMs = sanitizeNonNegFinite(st.mtimeMs);
    if (size === null || mtimeMs === null) return null;
    return { path: cleanPath, size, mtimeMs };
  } catch {
    return null;
  }
}

/**
 * Look up a cached binary version string (utility or LSP) ONLY when `(path, size, mtimeMs)` matches exactly.
 * @param {any} fileSigOrPath
 * @param {Record<string, any>} [cacheOrOpts]
 */
export function getCachedBinaryVersion(fileSigOrPath, cacheOrOpts = {}) {
  const sig =
    typeof fileSigOrPath === 'string'
      ? getBinaryVersionSignature(fileSigOrPath)
      : fileSigOrPath && typeof fileSigOrPath === 'object'
        ? fileSigOrPath
        : null;
  if (!sig) return null;

  const sigPath = sanitizePathValue(sig.path ?? sig.activePath);
  const sigSize = sanitizeNonNegInt(sig.size ?? sig.sizeBytes);
  const sigMtime = sanitizeNonNegFinite(sig.mtimeMs);
  if (!sigPath || sigSize === null || sigMtime === null) return null;

  const key = normalizeBinaryCacheKey(sigPath);
  if (!key) return null;

  const cache =
    cacheOrOpts &&
    typeof cacheOrOpts === 'object' &&
    (isPlainObject(cacheOrOpts.installedById) || isPlainObject(cacheOrOpts.binaryVersions))
      ? cacheOrOpts
      : readVersionCache(cacheOrOpts);

  if (!isPlainObject(cache?.binaryVersions) || !Object.hasOwn(cache.binaryVersions, key)) {
    return null;
  }
  const entry = sanitizeBinaryVersionEntry(cache.binaryVersions[key]);
  if (!entry) return null;
  if (!sameBinaryPath(entry.path, sigPath)) return null;
  if (entry.size !== sigSize || entry.mtimeMs !== sigMtime) return null;
  return entry.version;
}

/**
 * Atomically record verified binary version signatures (`(path, size, mtimeMs) -> version`) into
 * `version-cache.json` while preserving all existing harness `installedById` and online source entries.
 */
export function recordBinaryVersionCache(entries, opts = {}) {
  const cache = readVersionCache(opts);
  if (!Array.isArray(entries) || entries.length === 0) return cache;

  const now = sanitizeNonNegInt(opts?.now) ?? Math.trunc(Date.now());
  if (!isPlainObject(cache.binaryVersions)) {
    setCleanProp(cache, 'binaryVersions', {});
  }

  let changed = false;
  for (const raw of entries) {
    if (!raw || typeof raw !== 'object') continue;
    const cleanPath = sanitizePathValue(raw.path ?? raw.activePath);
    const size = sanitizeNonNegInt(raw.size ?? raw.sizeBytes);
    const mtimeMs = sanitizeNonNegFinite(raw.mtimeMs);
    const version = sanitizeVersionValue(raw.version);
    if (!cleanPath || size === null || mtimeMs === null || !version) continue;

    const key = normalizeBinaryCacheKey(cleanPath);
    if (!key) continue;

    const prev = Object.hasOwn(cache.binaryVersions, key)
      ? sanitizeBinaryVersionEntry(cache.binaryVersions[key])
      : null;
    if (
      prev &&
      sameBinaryPath(prev.path, cleanPath) &&
      prev.size === size &&
      prev.mtimeMs === mtimeMs &&
      prev.version === version
    ) {
      continue;
    }

    setCleanProp(cache.binaryVersions, key, {
      path: cleanPath,
      size,
      mtimeMs,
      version,
      checkedAt: now,
    });
    changed = true;
  }

  const keys = Object.keys(cache.binaryVersions);
  if (keys.length === 0) {
    delete cache.binaryVersions;
  } else if (keys.length > MAX_BINARY_VERSION_ENTRIES) {
    keys.sort((a, b) => (cache.binaryVersions[a]?.checkedAt || 0) - (cache.binaryVersions[b]?.checkedAt || 0));
    const excess = keys.length - MAX_BINARY_VERSION_ENTRIES;
    for (let i = 0; i < excess; i++) {
      delete cache.binaryVersions[keys[i]];
      changed = true;
    }
  }

  if (changed) {
    writeVersionCache(cache, opts);
  }
  return cache;
}

/**
 * Parse semver "major.minor.patch[-prerelease]" for comparison.
 */
function parseSemver(ver) {
  if (!ver || typeof ver !== 'string') return null;
  const clean = ver.trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?/);
  if (!m) return null;
  return {
    major: Number(m[1]),
    minor: Number(m[2]),
    patch: Number(m[3]),
    pre: m[4] || null,
  };
}

/**
 * Compare two semver strings: returns -1 if a < b, 0 if equal, 1 if a > b, null if uncomparable.
 */
export function compareSemver(a, b) {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return null;
  if (pa.major !== pb.major) return pa.major < pb.major ? -1 : 1;
  if (pa.minor !== pb.minor) return pa.minor < pb.minor ? -1 : 1;
  if (pa.patch !== pb.patch) return pa.patch < pb.patch ? -1 : 1;
  if (pa.pre === pb.pre) return 0;
  if (!pa.pre) return 1; // release > prerelease
  if (!pb.pre) return -1;
  // SemVer 2.0 prerelease comparison: compare dot-separated identifiers numerically when both are digits
  const aParts = pa.pre.split('.');
  const bParts = pb.pre.split('.');
  const len = Math.max(aParts.length, bParts.length);
  for (let i = 0; i < len; i++) {
    if (i >= aParts.length) return -1;
    if (i >= bParts.length) return 1;
    const ai = aParts[i];
    const bi = bParts[i];
    if (ai === bi) continue;
    const aNum = /^\d+$/.test(ai);
    const bNum = /^\d+$/.test(bi);
    if (aNum && bNum) return Number(ai) < Number(bi) ? -1 : 1;
    if (aNum !== bNum) return aNum ? -1 : 1; // numeric identifiers have lower precedence than non-numeric
    return ai < bi ? -1 : 1;
  }
  return 0;
}

function getSourceCacheKey(source) {
  if (!source || source.type === 'none') return null;
  const target = source.pkg || source.repo;
  if (!target || typeof target !== 'string') return null;
  return sanitizeLatestSourceKey(`${source.type}:${target}`);
}

function lookupCachedLatestForItem(cache, byIdEntry, latestSource) {
  if (latestSource?.type === 'none') {
    return { version: null, checkedAt: null };
  }
  const sourceKey = getSourceCacheKey(latestSource);
  if (sourceKey) {
    const topEntry = Object.hasOwn(cache, sourceKey) ? cache[sourceKey] : null;
    const nestedEntry =
      isPlainObject(cache.sources) && Object.hasOwn(cache.sources, sourceKey)
        ? cache.sources[sourceKey]
        : null;
    const srcEntry = topEntry || nestedEntry;
    const srcVersion = sanitizeVersionValue(srcEntry?.version);
    if (srcVersion) {
      return { version: srcVersion, checkedAt: sanitizeNonNegInt(srcEntry?.ts) };
    }
  }
  if (byIdEntry?.latestVersion && sourceKey !== null) {
    if (byIdEntry.latestSourceKey === sourceKey || byIdEntry.latestSourceKey === null) {
      return {
        version: byIdEntry.latestVersion,
        checkedAt: byIdEntry.latestCheckedAt ?? null,
      };
    }
  }
  return { version: null, checkedAt: null };
}

export function computeUpdateStatus(item) {
  if (!item.installed) {
    return item.shimOnly ? 'shim-only' : 'not-installed';
  }
  if (item.health === 'needs-repair') {
    return 'needs-repair';
  }
  if (item.pinnedVersion) {
    return 'pinned';
  }
  const latest = item.latestVersion;
  if (!latest) {
    return item.latestSource?.type === 'none' ? 'managed' : 'unknown';
  }
  const cmp = compareSemver(item.installedVersion, latest);
  if (cmp === null) return 'unknown';
  if (cmp < 0) return 'outdated';
  if (cmp === 0) return 'up-to-date';
  return 'ahead';
}

/**
 * Pure read-only hydration of scanned harness items from `version-cache.json`:
 * fills missing/unknown `installedVersion` (when file signature matches), missing `latestVersion`
 * (from `installedById[id]` or source cache), and recomputes `updateStatus` for instant frame-1 startup.
 * @param {any} harnesses
 * @param {Record<string, any>} [opts]
 */
export function hydrateHarnessesFromVersionCache(harnesses, opts = {}) {
  if (!Array.isArray(harnesses)) return [];
  const cache =
    opts && typeof opts === 'object' && isPlainObject(opts.installedById)
      ? opts
      : opts?.cache && isPlainObject(opts.cache.installedById)
        ? opts.cache
        : readVersionCache(opts);

  for (const item of harnesses) {
    if (!item || typeof item !== 'object') continue;
    const id = sanitizeHarnessId(item.id);
    const byIdEntry =
      id && isPlainObject(cache.installedById) && Object.hasOwn(cache.installedById, id)
        ? sanitizeInstalledEntry(cache.installedById[id])
        : null;

    if (
      item.installed &&
      !sanitizeVersionValue(item.installedVersion) &&
      item.health !== 'needs-repair' &&
      item.health !== 'shim-only'
    ) {
      const hasBinaryFields = item.binaryMtimeMs !== undefined || item.binarySizeBytes !== undefined;
      const sigMtime = hasBinaryFields ? item.binaryMtimeMs : item.mtimeMs;
      const sigSize = hasBinaryFields ? item.binarySizeBytes : item.sizeBytes;
      const matched = getCachedInstalledVersion(
        item.id,
        { activePath: item.activePath, mtimeMs: sigMtime, sizeBytes: sigSize },
        cache
      );
      if (matched) {
        item.installedVersion = matched.installedVersion;
        item.fromVersionCache = true;
        if (matched.checkedAt !== null) item.cachedCheckedAt = matched.checkedAt;
        if (item.health === 'warn' && (!item.healthNote || item.healthNote === '--version timed out')) {
          item.health = item.inPath === false ? 'not-in-path' : 'ok';
          if (item.health === 'ok') item.healthNote = null;
        }
      }
    }

    if (!sanitizeVersionValue(item.latestVersion)) {
      const cachedLatest = lookupCachedLatestForItem(cache, byIdEntry, item.latestSource);
      if (cachedLatest.version) {
        item.latestVersion = cachedLatest.version;
      }
    }

    if ((item.stars === undefined || item.stars === null) && item.githubRepo) {
      const starsKey = sanitizeSourceKey(`stars:${item.githubRepo}`);
      if (starsKey && Object.hasOwn(cache, starsKey) && typeof cache[starsKey]?.stars === 'number') {
        item.stars = cache[starsKey].stars;
      }
    }

    item.updateStatus = computeUpdateStatus(item);
  }

  return harnesses;
}

const STRICT_GITHUB_REPO_RE = /^[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+$/;
const STRICT_RELEASE_SEMVER_RE = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]{1,64}))?$/;
const RELEASE_TAG_PATH_RE = /^\/[A-Za-z0-9._-]+\/[A-Za-z0-9._-]+\/releases\/tag\/([^/?#]+)$/;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const GITHUB_TOKEN_CTRL_RE = /[\x00-\x1f\x7f]/;

/**
 * Return optional `Authorization: Bearer <token>` header from `GITHUB_TOKEN` / `GH_TOKEN`
 * strictly scoped to official `https://api.github.com` requests. Refuses all other hosts,
 * credentialed URLs, or when opted out via `HM_NO_GITHUB_AUTH=1` / `useGithubToken: false`.
 *
 * @feature network
 * @feature secret-redaction
 * @boundary Attaches optional GITHUB_TOKEN/GH_TOKEN bearer auth strictly to https://api.github.com requests unless opted out via HM_NO_GITHUB_AUTH=1 or useGithubToken=false, and refuses all other hosts or credentialed URLs.
 */
export function getGithubApiAuthHeaders(rawUrl, env = process.env, opts = {}) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return {};
  if (!isGithubAuthEnabled({ env, useGithubToken: opts?.useGithubToken })) {
    return {};
  }
  let parsed;
  try {
    parsed = new URL(rawUrl.trim());
  } catch {
    return {};
  }
  if (parsed.protocol !== 'https:' || parsed.hostname !== 'api.github.com' || parsed.username || parsed.password) {
    return {};
  }
  const rawToken =
    (typeof env?.GITHUB_TOKEN === 'string' && env.GITHUB_TOKEN.trim()) ||
    (typeof env?.GH_TOKEN === 'string' && env.GH_TOKEN.trim()) ||
    '';
  if (!rawToken || rawToken.length > 512 || GITHUB_TOKEN_CTRL_RE.test(rawToken)) {
    return {};
  }
  return { Authorization: `Bearer ${rawToken}` };
}

function parseStrictReleaseSemver(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  const hasV = /^v/i.test(trimmed);
  const body = hasV ? trimmed.slice(1) : trimmed;
  const m = STRICT_RELEASE_SEMVER_RE.exec(body);
  if (!m) return null;
  const major = Number.parseInt(m[1], 10);
  const minor = Number.parseInt(m[2], 10);
  const patch = Number.parseInt(m[3], 10);
  if (!Number.isSafeInteger(major) || !Number.isSafeInteger(minor) || !Number.isSafeInteger(patch)) {
    return null;
  }
  const version = m[4] ? `${major}.${minor}.${patch}-${m[4]}` : `${major}.${minor}.${patch}`;
  const tag = hasV ? `v${version}` : version;
  return { version, tag };
}

function getResponseHeader(headers, name) {
  if (!headers) return null;
  if (typeof headers.get === 'function') {
    return headers.get(name);
  }
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) {
    if (k.toLowerCase() === lower) return typeof v === 'string' ? v : null;
  }
  return null;
}

/**
 * Rate-limit-resilient GitHub latest-release resolver: sends a manual-redirect `HEAD` (falling
 * back to `GET` on 405/501) against `https://github.com/<owner>/<repo>/releases/latest` (never
 * sending auth tokens and never auto-following redirects) and extracts a strictly validated
 * semver tag from the `Location` header.
 *
 * @feature network
 * @boundary Sends unauthenticated manual-redirect HEAD/GET probes to GitHub releases/latest and parses validated semver tags from the Location header.
 */
export async function resolveGithubLatestReleaseRedirect(repo, opts = {}) {
  if (typeof repo !== 'string') return null;
  const cleanRepo = repo.trim();
  if (!STRICT_GITHUB_REPO_RE.test(cleanRepo)) return null;
  const [owner, name] = cleanRepo.split('/');
  if (!owner || !name || owner === '.' || owner === '..' || name === '.' || name === '..') {
    return null;
  }

  let injectedBase = null;
  let baseHref = 'https://github.com';
  if (typeof opts.githubWebBaseUrl === 'string' && opts.githubWebBaseUrl.trim()) {
    try {
      const parsedBase = new URL(opts.githubWebBaseUrl.trim());
      if ((parsedBase.protocol !== 'https:' && parsedBase.protocol !== 'http:') || parsedBase.username || parsedBase.password) {
        return null;
      }
      injectedBase = parsedBase;
      baseHref = parsedBase.href.replace(/\/+$/, '');
    } catch {
      return null;
    }
  }

  const env = opts.env || process.env;
  const fetchFn = typeof opts.fetchFn === 'function' ? opts.fetchFn : undefined;
  const targetUrl = `${baseHref}/${cleanRepo}/releases/latest`;
  const userAgent =
    typeof opts.userAgent === 'string' && opts.userAgent.trim()
      ? opts.userAgent.trim()
      : getMinimalUserAgent();
  const timeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: 4500,
    env,
  });

  const externalSignal = opts.signal || null;
  if (externalSignal?.aborted) return null;
  const linked = createLinkedTimeoutController(timeoutMs, externalSignal);

  try {
    const fetchOnce = async (method) => {
      const res = await fetchWithNetPolicy(
        targetUrl,
        {
          method,
          redirect: 'manual',
          signal: linked.signal,
          headers: {
            'User-Agent': userAgent,
          },
        },
        {
          env,
          timeoutMs,
          fetchFn,
          ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
          ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
          tracePath: !injectedBase,
          purpose: opts.purpose || 'GitHub latest-release redirect',
        }
      );
      await res?.body?.cancel?.().catch(() => {});
      return res;
    };

    let res = await fetchOnce('HEAD');
    if (res && (res.status === 405 || res.status === 501)) {
      res = await fetchOnce('GET');
    }
    if (!res || !REDIRECT_STATUSES.has(res.status)) return null;

    const rawLocation = getResponseHeader(res.headers, 'location');
    if (typeof rawLocation !== 'string' || !rawLocation.trim() || rawLocation.length > 1024) {
      return null;
    }

    let locUrl;
    try {
      locUrl = new URL(rawLocation.trim(), targetUrl);
    } catch {
      return null;
    }
    if (locUrl.username || locUrl.password) return null;

    const isOfficialGithubHttps = locUrl.protocol === 'https:' && locUrl.hostname === 'github.com';
    const isInjectedOrigin = Boolean(injectedBase && locUrl.origin === injectedBase.origin);
    if (!isOfficialGithubHttps && !isInjectedOrigin) {
      return null;
    }

    const pathMatch = RELEASE_TAG_PATH_RE.exec(locUrl.pathname);
    if (!pathMatch) return null;

    let decodedTag;
    try {
      decodedTag = decodeURIComponent(pathMatch[1]);
    } catch {
      return null;
    }

    const parsedSemver = parseStrictReleaseSemver(decodedTag);
    if (!parsedSemver) return null;

    const releaseUrl = `https://github.com/${cleanRepo}/releases/tag/${parsedSemver.tag}`;
    return {
      version: parsedSemver.version,
      tag: parsedSemver.tag,
      releaseUrl,
    };
  } catch {
    return null;
  } finally {
    linked.cleanup();
  }
}

const SAFE_TRACE_SLUG_RE = /^[A-Za-z0-9@._/-]{1,120}$/;

function isSafeTraceSlug(rawSlug) {
  return typeof rawSlug === 'string' && SAFE_TRACE_SLUG_RE.test(rawSlug) && !rawSlug.includes('..');
}

function formatSafeTracePurpose(prefix, rawSlug) {
  if (isSafeTraceSlug(rawSlug)) {
    return `${prefix} (${rawSlug})`;
  }
  return prefix;
}

/**
 * @feature network
 * @boundary Fetches JSON metadata from npm, PyPI, or GitHub APIs via fetchWithNetPolicy with timeout linking and 401 anonymous fallback.
 */
export async function fetchJson(url, timeoutMs = undefined, opts = {}) {
  const result = await fetchJsonStatus(url, timeoutMs, opts);
  return result.data;
}

async function fetchJsonStatus(url, timeoutMs, opts, accept = 'application/json') {
  const signal = opts?.signal || null;
  if (signal?.aborted) return { ok: false, status: 0, data: null, error: 'Request cancelled' };
  const env = opts?.env || process.env;
  const fetchFn = typeof opts?.fetchFn === 'function' ? opts.fetchFn : undefined;
  const effectiveTimeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: timeoutMs ?? opts?.timeoutMs,
    defaultMs: opts?.defaultTimeoutMs ?? 4500,
    env,
  });
  const linked = createLinkedTimeoutController(effectiveTimeoutMs, signal);
  const purpose = opts?.purpose || 'version metadata lookup';
  try {
    const authHeaders = getGithubApiAuthHeaders(url, env, { useGithubToken: opts?.useGithubToken });
    const hasAuth = Boolean(authHeaders.Authorization);
    const baseHeaders = {
      'User-Agent': getMinimalUserAgent(),
      Accept: accept,
    };
    let res = await fetchWithNetPolicy(
      url,
      {
        signal: linked.signal,
        headers: hasAuth ? { ...baseHeaders, ...authHeaders } : baseHeaders,
      },
      {
        env,
        timeoutMs: effectiveTimeoutMs,
        fetchFn,
        ...(typeof opts?.offline === 'boolean' ? { offline: opts.offline } : {}),
        ...(opts?.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
        tracePath: opts?.tracePath === true,
        purpose,
      }
    );
    if (res && res.status === 401 && hasAuth) {
      await res?.body?.cancel?.().catch(() => {});
      res = await fetchWithNetPolicy(
        url,
        {
          signal: linked.signal,
          headers: baseHeaders,
        },
        {
          env,
          timeoutMs: effectiveTimeoutMs,
          fetchFn,
          ...(typeof opts?.offline === 'boolean' ? { offline: opts.offline } : {}),
          ...(opts?.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
          tracePath: opts?.tracePath === true,
          purpose: `${purpose} (anonymous retry)`,
        }
      );
    }
    if (!res.ok) {
      await res?.body?.cancel?.().catch(() => {});
      return { ok: false, status: res.status, data: null, error: `HTTP ${res.status}` };
    }
    const data = await res.json();
    return { ok: true, status: res.status, data };
  } catch (err) {
    if (isOfflineError(err)) {
      return { ok: false, status: 0, data: null, offline: true, error: 'Offline mode enabled' };
    }
    const error = linked.signal.aborted ? 'Request timed out' : err instanceof SyntaxError ? 'Invalid JSON response' : 'Network request failed';
    return { ok: false, status: 0, data: null, error };
  } finally {
    linked.cleanup();
  }
}

async function fetchLatestFromSource(source, cache, force, fetchJsonFn, opts = {}) {
  if (!source || source.type === 'none') {
    return { version: null, checkedAt: null, cacheKey: null, mutated: false, status: 'managed', liveFailed: false };
  }

  const signal = opts.signal || null;
  const key = getSourceCacheKey(source);
  if (signal?.aborted) {
    return { version: null, checkedAt: null, cacheKey: key, mutated: false, status: 'aborted', liveFailed: false };
  }
  const now = Math.trunc(Date.now());
  const cachedEntry = key && Object.hasOwn(cache, key) ? cache[key] : null;
  const cachedVersion = sanitizeVersionValue(cachedEntry?.version);
  const cachedTs = sanitizeNonNegInt(cachedEntry?.ts);

  if (!force && key && cachedVersion && cachedTs !== null && now >= cachedTs && now - cachedTs < CACHE_TTL_MS) {
    return { version: cachedVersion, checkedAt: cachedTs, cacheKey: key, mutated: false, status: 'cached', liveFailed: false };
  }

  const latestTimeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: 4500,
    env: opts.env,
  });
  let error = 'Upstream response has no version';
  let offlineBlocked = false;
  const request = async (url, accept = 'application/json', purpose = 'latest version check', tracePath = false) => {
    if (opts.customFetchJson) {
      if (isOfflineMode({ env: opts.env, offline: opts.offline, configOffline: opts.configOffline })) {
        offlineBlocked = true;
        error = 'Offline mode enabled';
        return { data: null, status: 0, offline: true };
      }
      const data = await fetchJsonFn(url, latestTimeoutMs, { signal });
      return { data, status: 0 };
    }
    const result = await fetchJsonStatus(url, opts.timeoutMs, { ...opts, purpose, tracePath }, accept);
    if (!result.ok) {
      error = result.error;
      if (result.offline) offlineBlocked = true;
    }
    return result;
  };

  let version = null;
  if (source.type === 'npm' && typeof source.pkg === 'string' && source.pkg.trim()) {
    const encoded = encodeURIComponent(source.pkg).replaceAll('%40', '@');
    const { data } = await request(
      `https://registry.npmjs.org/${encoded}/latest`,
      'application/json',
      formatSafeTracePurpose('npm version check', source.pkg),
      isSafeTraceSlug(source.pkg)
    );
    version = sanitizeVersionValue(data?.version);
  } else if (source.type === 'pypi' && typeof source.pkg === 'string' && source.pkg.trim()) {
    const { data } = await request(
      `https://pypi.org/pypi/${encodeURIComponent(source.pkg)}/json`,
      'application/json',
      formatSafeTracePurpose('PyPI version check', source.pkg),
      isSafeTraceSlug(source.pkg)
    );
    version = sanitizeVersionValue(data?.info?.version);
  } else if (source.type === 'github' && typeof source.repo === 'string' && source.repo.trim()) {
    const { data, status } = await request(
      `https://api.github.com/repos/${source.repo}/releases/latest`,
      'application/vnd.github+json',
      formatSafeTracePurpose('GitHub release check', source.repo),
      isSafeTraceSlug(source.repo)
    );
    if (!signal?.aborted && !offlineBlocked && (status === 403 || status === 429)) {
      const redirectRes = await resolveGithubLatestReleaseRedirect(source.repo, {
        githubWebBaseUrl: opts.githubWebBaseUrl,
        signal,
        timeoutMs: opts.timeoutMs,
        env: opts.env,
        fetchFn: opts.fetchFn,
        ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
        ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
        purpose: formatSafeTracePurpose('GitHub latest-release redirect', source.repo),
      });
      if (redirectRes?.version) {
        version = sanitizeVersionValue(redirectRes.version);
      }
    }
    if (!version && data) {
      const tag =
        typeof data?.tag_name === 'string'
          ? data.tag_name
          : typeof data?.name === 'string'
            ? data.name
            : null;
      if (tag) {
        const m = tag.match(/v?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)/);
        version = sanitizeVersionValue(m ? m[1] : tag.replace(/^v/i, ''));
      }
    }
  }

  if (signal?.aborted) {
    return { version: null, checkedAt: null, cacheKey: key, mutated: false, status: 'aborted', liveFailed: false };
  }

  if (version) {
    return { version, checkedAt: now, cacheKey: key, mutated: Boolean(key), status: 'fresh', liveFailed: false };
  }

  if (offlineBlocked) {
    return {
      version: cachedVersion || null,
      checkedAt: cachedVersion ? cachedTs : null,
      cacheKey: key,
      mutated: false,
      status: 'offline',
      offline: true,
      liveFailed: false,
      error: 'Offline mode enabled',
    };
  }

  // Offline / timeout fallback: preserve last known cached version instead of wiping it to null
  if (cachedVersion) {
    return { version: cachedVersion, checkedAt: cachedTs, cacheKey: key, mutated: false, status: 'cached', liveFailed: true, error };
  }
  return { version: null, checkedAt: null, cacheKey: key, mutated: false, status: 'failed', liveFailed: true, error };
}

async function fetchGithubStars(repo, cache, force, fetchJsonFn, opts = {}) {
  if (typeof repo !== 'string' || !repo.trim()) {
    return { stars: null, cacheKey: null, ts: null, mutated: false };
  }
  const signal = opts.signal || null;
  const key = sanitizeSourceKey(`stars:${repo}`);
  const now = Math.trunc(Date.now());
  const cached = key && Object.hasOwn(cache, key) ? cache[key] : null;
  const cachedStars = sanitizeNonNegInt(cached?.stars, 100_000_000);
  const cachedTs = sanitizeNonNegInt(cached?.ts);
  if (signal?.aborted) {
    return { stars: cachedStars, cacheKey: key, ts: cachedTs, mutated: false };
  }
  // Cache GitHub star counts for 6 hours to stay well below unauthenticated rate limits
  if (!force && key && cachedStars !== null && cachedTs !== null && now >= cachedTs && now - cachedTs < STARS_TTL_MS) {
    return { stars: cachedStars, cacheKey: key, ts: cachedTs, mutated: false };
  }
  const starsTimeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: opts.timeoutMs,
    defaultMs: 4000,
    env: opts.env,
  });
  if (opts.customFetchJson && isOfflineMode({ env: opts.env, offline: opts.offline, configOffline: opts.configOffline })) {
    return { stars: cachedStars, cacheKey: key, ts: cachedTs, mutated: false };
  }
  const data = opts.customFetchJson
    ? await fetchJsonFn(`https://api.github.com/repos/${repo}`, starsTimeoutMs, { signal })
    : await fetchJsonFn(`https://api.github.com/repos/${repo}`, opts.timeoutMs, {
        signal,
        defaultTimeoutMs: 4000,
        env: opts.env,
        fetchFn: opts.fetchFn,
        ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
        ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
        ...(typeof opts.useGithubToken === 'boolean' ? { useGithubToken: opts.useGithubToken } : {}),
        tracePath: isSafeTraceSlug(repo),
        purpose: formatSafeTracePurpose('GitHub stars lookup', repo),
      });
  if (signal?.aborted) {
    return { stars: cachedStars, cacheKey: key, ts: cachedTs, mutated: false };
  }
  const liveStars = sanitizeNonNegInt(data?.stargazers_count, 100_000_000);
  if (liveStars !== null) {
    return { stars: liveStars, cacheKey: key, ts: now, mutated: Boolean(key) };
  }
  return { stars: cachedStars, cacheKey: key, ts: cachedTs, mutated: false };
}

export function formatStars(n) {
  if (!Number.isFinite(n)) return '—';
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

// A competing Windows writer can invalidate the shared directory fingerprint during
// the marker read. Reacquire once to recheck trust and the original epoch before merging.
async function persistVersionUpdate(dir, generation, start, signal, merge) {
  if (start.status !== 'ok') return false;
  const persist = (retry) => withCacheWipeLockAsync(dir, () => {
    if (getLocalCacheWipeGeneration() !== generation) return false;
    const current = readCacheWipeMarkerState(dir);
    if (current.status === 'unavailable') return null;
    if (current.marker !== start.marker) return false;
    return merge(retry);
  }, { busyValue: false, signal });
  const result = await persist(false);
  return result === null ? (await persist(true)) === true : result;
}

/**
 * Enrich scanned harnesses with latest online versions, update status, and GitHub stars.
 */
export async function checkLatestVersions(harnesses, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return harnesses;
  }
  const startWipeGen = Number.isInteger(opts.expectedWipeGen)
    ? opts.expectedWipeGen
    : getLocalCacheWipeGeneration();
  const cacheDirPath = path.dirname(getVersionCachePath(opts));
  let startMarkerState = opts.expectedWipeMarker !== undefined ? { status: 'ok', marker: opts.expectedWipeMarker } : readCacheWipeMarkerState(cacheDirPath);
  if (opts.expectedWipeMarker === undefined && startMarkerState.status === 'unavailable') { await prepareCoordParentAsync(false, { signal }).catch(() => null); startMarkerState = readCacheWipeMarkerState(cacheDirPath); }
  const force = Boolean(opts.force);
  const includeStars = opts.includeStars ?? true;
  const hasCustomFetchJson = typeof opts.fetchJson === 'function';
  const fetchJsonFn = hasCustomFetchJson ? opts.fetchJson : fetchJson;
  const initialCache = readVersionCache(opts);

  const updatedSources = new Map();
  const updatedStars = new Map();
  const updatedLatestById = new Map();

  await Promise.all(
    harnesses.map(async (item) => {
      if (signal?.aborted) return;
      const [latestRes, starsRes] = await Promise.all([
        fetchLatestFromSource(item.latestSource, initialCache, force, fetchJsonFn, {
          customFetchJson: hasCustomFetchJson,
          githubWebBaseUrl: opts.githubWebBaseUrl,
          signal,
          timeoutMs: opts.timeoutMs,
          env: opts.env,
          fetchFn: opts.fetchFn,
          ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
          ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
          ...(typeof opts.useGithubToken === 'boolean' ? { useGithubToken: opts.useGithubToken } : {}),
        }),
        includeStars
          ? fetchGithubStars(item.githubRepo, initialCache, force, fetchJsonFn, {
              customFetchJson: hasCustomFetchJson,
              signal,
              timeoutMs: opts.timeoutMs,
              env: opts.env,
              fetchFn: opts.fetchFn,
              ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
              ...(opts.configOffline !== undefined ? { configOffline: opts.configOffline } : {}),
              ...(typeof opts.useGithubToken === 'boolean' ? { useGithubToken: opts.useGithubToken } : {}),
            })
          : Promise.resolve({ stars: null, cacheKey: null, ts: null, mutated: false }),
      ]);
      if (signal?.aborted) return;

      if (latestRes.mutated && latestRes.cacheKey) {
        updatedSources.set(latestRes.cacheKey, { version: latestRes.version, ts: latestRes.checkedAt });
      }
      if (starsRes.mutated && starsRes.cacheKey) {
        updatedStars.set(starsRes.cacheKey, { stars: starsRes.stars, ts: starsRes.ts });
      }

      const id = sanitizeHarnessId(item.id);
      const sourceKey = getSourceCacheKey(item.latestSource);
      const prevById =
        id && isPlainObject(initialCache.installedById) && Object.hasOwn(initialCache.installedById, id)
          ? sanitizeInstalledEntry(initialCache.installedById[id])
          : null;

      let latest = latestRes.version;
      let latestCheckedAt = latestRes.checkedAt;
      let checkStatus = latestRes.status || (latest ? 'cached' : 'failed');
      if (!latest && item.latestSource?.type !== 'none') {
        const cachedLatest = lookupCachedLatestForItem(initialCache, prevById, item.latestSource);
        if (cachedLatest.version) {
          latest = cachedLatest.version;
          latestCheckedAt = cachedLatest.checkedAt;
          if (checkStatus !== 'offline') checkStatus = 'cached';
        }
      }

      item.latestVersion = latest;
      item.latestCheckStatus = checkStatus;
      item.latestCheckFailed = Boolean(latestRes.liveFailed);
      item.latestCheckError = latestRes.liveFailed || latestRes.offline ? latestRes.error : null;
      item.latestCheckedAt = latest && Number.isFinite(latestCheckedAt) ? latestCheckedAt : null;
      if (starsRes.stars !== null) item.stars = starsRes.stars;

      if (id && latest && sourceKey) {
        updatedLatestById.set(id, {
          latestVersion: latest,
          latestCheckedAt: latestCheckedAt ?? prevById?.latestCheckedAt ?? Math.trunc(Date.now()),
          latestSourceKey: sourceKey,
        });
      }

      item.updateStatus = computeUpdateStatus(item);
    })
  );

  let versionCachePersisted = true;
  if (!signal?.aborted && !opts.skipCacheWrite && (updatedSources.size || updatedStars.size || updatedLatestById.size)) {
    versionCachePersisted = await persistVersionUpdate(cacheDirPath, startWipeGen, startMarkerState, signal, (retry) => {
      // Read & merge inside the lock so concurrent refreshes updating different packages
      // never clobber each other's newly persisted entries.
      const merged = readVersionCache(opts);
      let dirty = false;

      // Keep newer concurrent results, but let a refresh repair unchanged future-dated entries.
      for (const [k, v] of [...updatedSources, ...updatedStars]) {
        if (retry && merged[k]?.ts >= v.ts && !jsonDeepEqual(merged[k], initialCache[k])) continue;
        setCleanProp(merged, k, v);
        dirty = true;
      }
      for (const [id, patch] of updatedLatestById.entries()) {
        const cur = Object.hasOwn(merged.installedById, id)
          ? sanitizeInstalledEntry(merged.installedById[id])
          : null;
        const sameLatest = (entry) => cur && entry &&
          cur.latestVersion === entry.latestVersion &&
          cur.latestCheckedAt === entry.latestCheckedAt &&
          cur.latestSourceKey === entry.latestSourceKey;
        if (sameLatest(patch)) continue;
        // A local scan can change installed metadata without a new upstream check.
        if (retry && cur?.latestCheckedAt >= patch.latestCheckedAt &&
            !sameLatest(initialCache.installedById[id])) continue;
        setCleanProp(merged.installedById, id, {
          installedVersion: cur?.installedVersion ?? null,
          activePath: cur?.activePath ?? null,
          mtimeMs: cur?.mtimeMs ?? null,
          sizeBytes: cur?.sizeBytes ?? null,
          checkedAt: cur?.checkedAt ?? null,
          latestVersion: patch.latestVersion,
          latestCheckedAt: patch.latestCheckedAt,
          latestSourceKey: patch.latestSourceKey,
        });
        dirty = true;
      }
      if (!dirty) return true;
      return writeVersionCache(merged, opts);
    });
  }
  Object.defineProperty(harnesses, 'versionCachePersisted', {
    value: versionCachePersisted,
    enumerable: false,
    configurable: true,
  });

  return harnesses;
}

const TRANSIENT_NOTES_FALLBACK_PREFIX = 'Could not fetch release notes right now';
const SAFE_GITHUB_REPO_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const STABLE_NPM_VERSION_RE = /^v?\d+\.\d+\.\d+$/;
const NPM_PLATFORM_TAG_RE =
  /-(?:win32|windows|darwin|macos|osx|linux|freebsd|openbsd|sunos|aix|android|ios|x64|x86_64|amd64|arm64|aarch64|ia32|arm|mips|ppc64|s390x|gnu|musl|msvc)\b/i;
const CHANGELOG_HEADING_RE =
  /^##\s+\[?(v?\d+\.\d+\.\d+(?:[-+][A-Za-z0-9._-]+)?)\]?(?:\s*[-–—(]\s*(\d{4}-\d{2}-\d{2})\)?)?\s*$/;

export function isTransientNotesFallback(data) {
  return typeof data?.body === 'string' && data.body.startsWith(TRANSIENT_NOTES_FALLBACK_PREFIX);
}

/**
 * Select the most recent npm releases from a packument `time` map, prioritizing
 * stable `X.Y.Z` releases over prerelease (`-alpha`/`-beta`/`-rc`) and
 * platform-suffixed (`-win32-arm64`, `-darwin-x64`, `-linux-x64`) tags.
 */
export function selectRecentNpmReleases(timeMap, { limit = 8 } = {}) {
  if (!timeMap || typeof timeMap !== 'object') return [];
  const cap = Number.isInteger(limit) && limit > 0 ? limit : 8;
  const entries = [];
  let idx = 0;
  for (const [ver, rawTs] of Object.entries(timeMap)) {
    if (ver === 'created' || ver === 'modified') continue;
    const tsStr = typeof rawTs === 'string' ? rawTs : String(rawTs ?? '');
    const parsedMs = Date.parse(tsStr);
    entries.push({
      ver,
      date: tsStr.slice(0, 10),
      ms: Number.isFinite(parsedMs) ? parsedMs : null,
      idx: idx++,
    });
  }
  entries.sort((a, b) => {
    if (a.ms !== null && b.ms !== null && a.ms !== b.ms) return b.ms - a.ms;
    return b.idx - a.idx;
  });

  const stable = entries.filter((e) => STABLE_NPM_VERSION_RE.test(e.ver));
  const selected = stable.length > 0 ? stable : entries.filter((e) => !NPM_PLATFORM_TAG_RE.test(e.ver));
  return selected.slice(0, cap).map((e) => [e.ver, e.date]);
}

/**
 * Extract the newest versioned release section from a raw `CHANGELOG.md` document.
 */
export function parseLatestChangelogSection(markdown) {
  if (typeof markdown !== 'string' || !markdown.trim()) return null;
  const lines = markdown.split(/\r?\n/);
  let startIdx = -1;
  let version = null;
  let publishedAt = null;
  for (let i = 0; i < lines.length; i++) {
    const m = CHANGELOG_HEADING_RE.exec(lines[i].trim());
    if (m) {
      startIdx = i + 1;
      version = m[1];
      publishedAt = m[2] || null;
      break;
    }
  }
  if (startIdx < 0 || !version) return null;
  const bodyLines = [];
  for (let i = startIdx; i < lines.length; i++) {
    if (/^##\s+/.test(lines[i])) break;
    bodyLines.push(lines[i]);
  }
  const body = bodyLines.join('\n').trim();
  if (!body) return null;
  return {
    version,
    publishedAt,
    body: body.slice(0, MAX_NOTES_BODY_CHARS),
  };
}

async function fetchTextBounded(url, timeoutMs, opts = {}, maxBytes = 64 * 1024) {
  const signal = opts?.signal || null;
  if (signal?.aborted) return null;
  const env = opts?.env || process.env;
  const fetchFn = typeof opts?.fetchFn === 'function' ? opts.fetchFn : undefined;
  const effectiveTimeoutMs = resolveNetworkTimeoutMs({
    timeoutMs: timeoutMs ?? opts?.timeoutMs,
    defaultMs: opts?.defaultTimeoutMs ?? 4000,
    env,
  });
  const linked = createLinkedTimeoutController(effectiveTimeoutMs, signal);
  try {
    const res = await fetchWithNetPolicy(
      url,
      {
        signal: linked.signal,
        headers: {
          'User-Agent': getMinimalUserAgent(),
          Accept: 'text/plain, text/markdown;q=0.9, */*;q=0.1',
        },
      },
      {
        env,
        timeoutMs: effectiveTimeoutMs,
        fetchFn,
        ...(typeof opts?.offline === 'boolean' ? { offline: opts.offline } : {}),
        tracePath: Boolean(opts?.tracePath),
        purpose: opts?.purpose,
      }
    );
    if (!res?.ok || /^\s*(?:text\/html|application\/xhtml\+xml)\b/i.test(getResponseHeader(res.headers, 'content-type') || '')) {
      await res?.body?.cancel?.().catch(() => {});
      return null;
    }
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        while (total < maxBytes) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value) continue;
          const remaining = maxBytes - total;
          if (value.byteLength > remaining) {
            chunks.push(Buffer.from(value.buffer, value.byteOffset, remaining));
            total += remaining;
            await reader.cancel().catch(() => {});
            break;
          }
          chunks.push(Buffer.from(value.buffer, value.byteOffset, value.byteLength));
          total += value.byteLength;
        }
      } finally {
        reader.releaseLock?.();
      }
      return Buffer.concat(chunks, total).toString('utf8');
    }
    const text = await res.text();
    return typeof text === 'string' ? text.slice(0, maxBytes) : null;
  } catch {
    return null;
  } finally {
    linked.cleanup();
  }
}

function formatNotesForAscii(notes, ascii) {
  if (!ascii || !notes || typeof notes !== 'object') return notes;
  const body = typeof notes.body === 'string' ? notes.body.replace(/^([ \t]*)• /gm, '$1- ') : notes.body;
  return body === notes.body ? notes : { ...notes, body };
}

/**
 * Fetch changelog / release notes preview for a harness (GitHub Releases, raw CHANGELOG.md, npm metadata, or PyPI summary).
 * Cached for 1 hour in version-cache.json (transient failure payloads are never persisted).
 *
 * @feature network
 * @boundary Fetches latest harness release notes from GitHub Releases, raw GitHub CHANGELOG.md, npm, or PyPI and caches sanitized non-error summaries in version-cache.json.
 */
export async function fetchReleaseNotes(harness, opts = {}) {
  const startWipeGen = getLocalCacheWipeGeneration();
  const notesCacheDir = path.dirname(getVersionCachePath(opts));
  const signal = opts.signal || null;
  let startMarkerState = readCacheWipeMarkerState(notesCacheDir);
  if (startMarkerState.status === 'unavailable') { await prepareCoordParentAsync(false, { signal }).catch(() => null); startMarkerState = readCacheWipeMarkerState(notesCacheDir); }
  const force = Boolean(opts.force), ascii = Boolean(opts.ascii);
  const hasCustomFetchJson = typeof opts.fetchJson === 'function';
  const fetchJsonFn = hasCustomFetchJson ? opts.fetchJson : fetchJson;
  const callFetchJson = (url, defaultMs, purpose, tracePath = false) => {
    if (hasCustomFetchJson && isOfflineMode({ env: opts.env, offline: opts.offline })) {
      return Promise.resolve(null);
    }
    return hasCustomFetchJson
      ? fetchJsonFn(url, resolveNetworkTimeoutMs({ timeoutMs: opts.timeoutMs, defaultMs, env: opts.env }), { signal })
      : fetchJsonFn(url, opts.timeoutMs, {
          signal,
          defaultTimeoutMs: defaultMs,
          env: opts.env,
          fetchFn: opts.fetchFn,
          ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
          ...(typeof opts.useGithubToken === 'boolean' ? { useGithubToken: opts.useGithubToken } : {}),
          tracePath,
          purpose,
        });
  };
  const hasCustomFetchText = typeof opts.fetchText === 'function';
  const callFetchText = (url, defaultMs, purpose, tracePath = false) => {
    if (hasCustomFetchText && isOfflineMode({ env: opts.env, offline: opts.offline })) {
      return Promise.resolve(null);
    }
    return hasCustomFetchText
      ? opts.fetchText(url, resolveNetworkTimeoutMs({ timeoutMs: opts.timeoutMs, defaultMs, env: opts.env }), { signal })
      : fetchTextBounded(url, opts.timeoutMs, {
          signal,
          defaultTimeoutMs: defaultMs,
          env: opts.env,
          fetchFn: opts.fetchFn,
          ...(typeof opts.offline === 'boolean' ? { offline: opts.offline } : {}),
          tracePath,
          purpose,
        });
  };
  const cache = readVersionCache(opts);
  const id = sanitizeHarnessId(harness?.id);
  const key = id ? sanitizeSourceKey(`notes:${id}`) : null;
  const now = Math.trunc(Date.now());
  if (
    !force &&
    key &&
    Object.hasOwn(cache, key) &&
    cache[key]?.data &&
    !isTransientNotesFallback(cache[key].data) &&
    typeof cache[key].ts === 'number' && now >= cache[key].ts && now - cache[key].ts < NOTES_TTL_MS
  ) {
    return formatNotesForAscii(cache[key].data, ascii);
  }

  const offline = isOfflineMode({ env: opts.env, offline: opts.offline });
  if (offline) {
    if (key && Object.hasOwn(cache, key) && cache[key]?.data) {
      return { ...cache[key].data, offline: true };
    }
    return {
      source: harness.vendor || 'Local catalog',
      version: harness.latestVersion || harness.installedVersion || 'managed',
      publishedAt: null,
      url: harness.homepage || null,
      offline: true,
      body: 'Offline mode is active (--offline / HM_OFFLINE=1); release notes were not fetched.',
    };
  }

  let data = null;
  const cleanGithubRepo =
    typeof harness.githubRepo === 'string' && SAFE_GITHUB_REPO_RE.test(harness.githubRepo.trim())
      ? harness.githubRepo.trim()
      : null;

  if (!signal?.aborted && cleanGithubRepo) {
    const rel = await callFetchJson(
      `https://api.github.com/repos/${cleanGithubRepo}/releases/latest`,
      5000,
      formatSafeTracePurpose('GitHub release notes', cleanGithubRepo),
      isSafeTraceSlug(cleanGithubRepo)
    );
    if (rel && (rel.tag_name || rel.body)) {
      data = {
        source: `GitHub (${cleanGithubRepo})`,
        version: rel.tag_name || rel.name || harness.latestVersion || 'latest',
        publishedAt: rel.published_at ? String(rel.published_at).slice(0, 10) : null,
        url: rel.html_url || `https://github.com/${cleanGithubRepo}/releases`,
        body: (rel.body || 'No release notes text provided.').trim(),
      };
    }
  }

  if (!signal?.aborted && !data && cleanGithubRepo) {
    const rawMd = await callFetchText(
      `https://raw.githubusercontent.com/${cleanGithubRepo}/main/CHANGELOG.md`,
      4000,
      formatSafeTracePurpose('GitHub CHANGELOG', cleanGithubRepo),
      isSafeTraceSlug(cleanGithubRepo)
    );
    const parsed = parseLatestChangelogSection(rawMd);
    if (parsed) {
      data = {
        source: `GitHub CHANGELOG (${cleanGithubRepo})`,
        version: parsed.version,
        publishedAt: parsed.publishedAt,
        url: `https://github.com/${cleanGithubRepo}/blob/main/CHANGELOG.md`,
        body: parsed.body,
      };
    }
  }

  if (!signal?.aborted && !data && harness.latestSource?.type === 'npm' && harness.latestSource.pkg) {
    const encoded = encodeURIComponent(harness.latestSource.pkg).replaceAll('%40', '@');
    const pkg = await callFetchJson(
      `https://registry.npmjs.org/${encoded}`,
      5000,
      formatSafeTracePurpose('npm release notes', harness.latestSource.pkg),
      isSafeTraceSlug(harness.latestSource.pkg)
    );
    const bullet = ascii ? '-' : '•';
    if (pkg) {
      const latestTag = pkg['dist-tags']?.latest || harness.latestVersion || 'latest';
      const pubTime = pkg.time?.[latestTag] ? String(pkg.time[latestTag]).slice(0, 10) : null;
      const recent = selectRecentNpmReleases(pkg.time, { limit: 8 }).map(
        ([ver, date]) => `  ${bullet} v${ver}  (${date})`
      );
      data = {
        source: `npm (${harness.latestSource.pkg})`,
        version: latestTag,
        publishedAt: pubTime,
        url: pkg.homepage || `https://www.npmjs.com/package/${harness.latestSource.pkg}`,
        body: [
          pkg.description || harness.description || '',
          '',
          recent.length ? 'Recent npm releases:' : '',
          ...recent,
        ]
          .filter((l, i, arr) => l !== '' || (i > 0 && arr[i - 1] !== ''))
          .join('\n'),
      };
    } else if (!signal?.aborted) {
      const latestPkg = await callFetchJson(
        `https://registry.npmjs.org/${encoded}/latest`,
        3000,
        formatSafeTracePurpose('npm release notes', harness.latestSource.pkg),
        isSafeTraceSlug(harness.latestSource.pkg)
      );
      if (latestPkg?.version) {
        data = {
          source: `npm (${harness.latestSource.pkg})`,
          version: latestPkg.version,
          publishedAt: null,
          url: latestPkg.homepage || `https://www.npmjs.com/package/${harness.latestSource.pkg}`,
          body: latestPkg.description || harness.description || `Latest npm release: v${latestPkg.version}.`,
        };
      }
    }
  }

  if (!signal?.aborted && !data && harness.latestSource?.type === 'pypi' && harness.latestSource.pkg) {
    const pypi = await callFetchJson(
      `https://pypi.org/pypi/${encodeURIComponent(harness.latestSource.pkg)}/json`,
      5000,
      formatSafeTracePurpose('PyPI release notes', harness.latestSource.pkg),
      isSafeTraceSlug(harness.latestSource.pkg)
    );
    if (pypi?.info) {
      data = {
        source: `PyPI (${harness.latestSource.pkg})`,
        version: pypi.info.version || harness.latestVersion || 'latest',
        publishedAt: null,
        url: pypi.info.release_url || pypi.info.home_page || harness.homepage,
        body: [pypi.info.summary || '', '', (pypi.info.description || '').slice(0, 1800)].filter(Boolean).join('\n'),
      };
    }
  }

  let isTransientFailure = false;
  if (!data) {
    // If offline mode was enabled mid-fetch (aborting the request without tripping caller `signal`),
    // return previously cached notes (or an unpersisted offline notice) rather than caching an error.
    if (isOfflineMode({ env: opts.env, offline: opts.offline })) {
      if (key && Object.hasOwn(cache, key) && cache[key]?.data) {
        return { ...cache[key].data, offline: true };
      }
      return {
        source: harness.vendor || 'Local catalog',
        version: harness.latestVersion || harness.installedVersion || 'managed',
        publishedAt: null,
        url: harness.homepage || null,
        offline: true,
        body: 'Offline mode is active (--offline / HM_OFFLINE=1); release notes were not fetched.',
      };
    }
    const isManagedNoFeed = harness.latestSource?.type === 'none';
    isTransientFailure = !isManagedNoFeed;
    data = {
      source: harness.vendor || 'Local catalog',
      version: harness.latestVersion || harness.installedVersion || 'managed',
      publishedAt: null,
      url: harness.homepage || null,
      body: isManagedNoFeed
        ? `${harness.name} auto-updates through its companion app and does not publish a public CLI release feed.`
        : `${TRANSIENT_NOTES_FALLBACK_PREFIX} (check network or visit ${harness.homepage || 'project homepage'}).`,
    };
  }

  const cachedData = sanitizeNotesData(data);
  if (!signal?.aborted && key && cachedData && !isTransientFailure && !isTransientNotesFallback(cachedData)) {
    await persistVersionUpdate(notesCacheDir, startWipeGen, startMarkerState, signal, (retry) => {
      const merged = readVersionCache(opts);
      // Another refresh can publish notes while we release and reacquire the lock.
      if (retry && !jsonDeepEqual(merged[key], cache[key])) return false;
      setCleanProp(merged, key, { data: cachedData, ts: Math.trunc(Date.now()) });
      return writeVersionCache(merged, opts);
    });
  }
  return formatNotesForAscii(cachedData || data, ascii);
}
