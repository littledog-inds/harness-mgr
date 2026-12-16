// @ts-check
// Persistent non-sensitive inventory cache (stale-while-revalidate) for hm startup (#260).
//
// The cache holds DISPLAY metadata only. It never holds command specs (`updateAction`, `removeAction`,
// `launchAction`, ...), env vars, tokens, auth contents, or raw config files, so a tampered cache file
// can change what a row shows until the live scan lands but can never inject a command.
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { IS_WIN, IS_WSL, getConfigDir, readPlatformEnvVar } from './platform.js';
import { hasCacheWipeOccurred, withCacheWipeLock, writeFileAtomic } from './fs-safe.js';

export const INVENTORY_CACHE_SCHEMA_VERSION = 1;
export const INVENTORY_CACHE_FILE = 'inventory-cache.json';
/** Discovery buckets the TUI streams independently. */
export const INVENTORY_STREAM_BUCKETS = Object.freeze([
  'harnesses',
  'desktopApps',
  'utilities',
  'ecosystem',
  'processes',
  'versions',
  'wsl',
]);
/** Buckets that are persisted. `processes` is live-only; `versions` and `wsl` keep their own caches. */
const INVENTORY_CACHE_BUCKETS = Object.freeze(['harnesses', 'desktopApps', 'utilities', 'ecosystem']);
/** Buckets whose content depends on `PATH`; a PATH-hash mismatch drops them on load. */
const PATH_DEPENDENT_BUCKETS = new Set(['harnesses', 'utilities']);

const MAX_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_ITEMS_PER_BUCKET = 500;
const MAX_STRING_LEN = 1024;
const MAX_LIST_LEN = 32;

const HARNESS_FIELDS = Object.freeze([
  'id', 'name', 'vendor', 'category', 'tier', 'installed', 'ignored', 'inPath', 'shimOnly',
  'activePath', 'activeDir', 'activeCommand', 'installedVersion', 'latestVersion', 'updateStatus',
  'pinnedVersion', 'source', 'packageManager', 'packageName', 'npmPackage', 'arch', 'hostArch',
  'archStatus', 'archMismatch', 'archLabel', 'sizeBytes', 'health',
]);
const UTILITY_FIELDS = Object.freeze([
  'id', 'name', 'vendor', 'category', 'kind', 'type', 'installed', 'version', 'versionTool', 'latestVersion',
  'outdated', 'updateStatus', 'activePath', 'activeDir', 'inPath', 'source', 'bundledByHarnessId',
  'bundledByHarnessName', 'worksWithLabel',
]);
const DESKTOP_FIELDS = Object.freeze([
  'id', 'name', 'vendor', 'category', 'harnessId', 'installed', 'version', 'source', 'installPath',
  'bundleId', 'arch', 'hostArch', 'archStatus', 'archMismatch', 'archLabel',
]);
const ECOSYSTEM_COUNT_KEYS = Object.freeze(['configs', 'mcpServers', 'mcpGroups', 'skills', 'lsps', 'rules', 'hooks']);

const SENSITIVE_KEY_RE =
  /(?:token|secret|passw(?:or)?d|credential|api[-_]?key|auth|cookie|bearer|private[-_]?key|session|env|headers?|action|install|cmd|args|command(?!s?$))/i;
const SECRET_VALUE_RE = new RegExp(
  [
    '\\bsk-[A-Za-z0-9_-]{16,}',
    '\\bgh[pousr]_[A-Za-z0-9]{20,}',
    '\\bgithub_pat_[A-Za-z0-9_]{20,}',
    '\\bxox[abprs]-[A-Za-z0-9-]{10,}',
    '\\bAKIA[0-9A-Z]{16}\\b',
    '\\beyJ[A-Za-z0-9_-]{8,}\\.[A-Za-z0-9_-]{8,}\\.',
    '-----BEGIN [A-Z ]*PRIVATE KEY',
    '\\bBearer\\s+[A-Za-z0-9._~+/=-]{8,}',
    '[a-z][a-z0-9+.-]*://[^/\\s:@]+:[^/\\s@]+@',
    '(?:token|secret|password|passwd|api[-_]?key)\\s*[=:]\\s*\\S{6,}',
  ].join('|'),
  'i'
);
// eslint-disable-next-line no-control-regex
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;

/** @param {unknown} value */
function isSafeString(value) {
  return (
    typeof value === 'string' &&
    value.length <= MAX_STRING_LEN &&
    !CTRL_CHAR_RE.test(value) &&
    !SECRET_VALUE_RE.test(value)
  );
}

/** @param {unknown} value */
function isSafePrimitive(value) {
  if (value === null || typeof value === 'boolean') return true;
  if (typeof value === 'number') return Number.isFinite(value);
  return isSafeString(value);
}

/**
 * Copy only allowlisted primitive fields; anything else (objects, arrays, secret-looking strings) is dropped.
 * @param {any} item
 * @param {readonly string[]} fields
 */
function pickSafeFields(item, fields) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  if (!isSafeString(item.id) || !item.id) return null;
  /** @type {Record<string, any>} */
  const out = {};
  for (const key of fields) {
    if (!Object.hasOwn(item, key)) continue;
    const value = item[key];
    if (value === undefined || !isSafePrimitive(value)) continue;
    out[key] = value;
  }
  return out;
}

/** @param {unknown} list */
function safeStringList(list) {
  if (!Array.isArray(list)) return [];
  return list.filter((v) => isSafeString(v) && v).slice(0, MAX_LIST_LEN);
}

/**
 * `(path, size, mtimeMs)` stat signature of a regular file, or null.
 * @param {unknown} filePath
 * @param {{ statSync: Function }} [fsOps]
 */
export function statSignature(filePath, fsOps = fs) {
  if (typeof filePath !== 'string' || !filePath || !isSafeString(filePath)) return null;
  try {
    const st = fsOps.statSync(filePath);
    if (!st.isFile()) return null;
    return { path: filePath, size: Number(st.size), mtimeMs: Math.trunc(Number(st.mtimeMs)) };
  } catch {
    return null;
  }
}

/**
 * True when the file behind a cached stat signature has the same size and mtime.
 * @param {any} sig
 * @param {{ statSync: Function }} [fsOps]
 */
export function isStatSignatureCurrent(sig, fsOps = fs) {
  if (!sig || typeof sig !== 'object') return false;
  const live = statSignature(sig.path, fsOps);
  return Boolean(live && live.size === sig.size && live.mtimeMs === Math.trunc(Number(sig.mtimeMs)));
}

/** @param {any} sig */
function normalizeSig(sig) {
  if (!sig || typeof sig !== 'object' || !isSafeString(sig.path) || !sig.path) return null;
  const size = Number(sig.size);
  const mtimeMs = Math.trunc(Number(sig.mtimeMs));
  if (!Number.isFinite(size) || !Number.isFinite(mtimeMs)) return null;
  return { path: sig.path, size, mtimeMs };
}

/** @param {any} h */
function projectHarness(h) {
  const out = pickSafeFields(h, HARNESS_FIELDS);
  if (!out) return null;
  // The host scan already stat'ed the active binary; reuse it so saving costs no extra syscalls.
  const sig =
    normalizeSig(h.sig) ||
    normalizeSig({ path: h.activePath, size: h.binarySizeBytes, mtimeMs: h.binaryMtimeMs });
  if (sig) out.sig = sig;
  return out;
}

/**
 * @param {any} u
 * @param {{ statSync: Function } | null} fsOps
 */
function projectUtility(u, fsOps) {
  const out = pickSafeFields(u, UTILITY_FIELDS);
  if (!out) return null;
  const worksWith = safeStringList(u.worksWith);
  if (worksWith.length) out.worksWith = worksWith;
  const sig = normalizeSig(u.sig) || (fsOps && u.installed ? statSignature(u.activePath, fsOps) : null);
  if (sig) out.sig = sig;
  return out;
}

/** @param {any} list @param {(item: any) => any} project */
function projectList(list, project) {
  if (!Array.isArray(list)) return [];
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (out.length >= MAX_ITEMS_PER_BUCKET) break;
    const safe = project(item);
    if (!safe || seen.has(safe.id)) continue;
    seen.add(safe.id);
    out.push(safe);
  }
  return out;
}

/** @param {any} counts */
function projectCounts(counts) {
  /** @type {Record<string, number>} */
  const out = {};
  for (const key of ECOSYSTEM_COUNT_KEYS) {
    const raw = counts?.[key];
    const n = Array.isArray(raw) ? raw.length : Number(raw);
    if (Number.isFinite(n) && n >= 0) out[key] = Math.trunc(n);
  }
  return out;
}

/**
 * Reduce a live (or previously cached) inventory snapshot to the persistable allowlist.
 * Accepts either live shapes (`harnesses: []`, `desktopInfo`, `ecosystem` with item arrays)
 * or cached bucket shapes (`{ items }`, `{ counts }`). Unknown buckets and fields are dropped.
 *
 * @param {any} snapshot
 * @param {{ fsOps?: { statSync: Function } | null }} [opts]
 * @feature secret-redaction
 * @boundary Projects inventory rows onto a fixed allowlist of primitive display fields, dropping command specs, env vars, nested config objects, and secret-looking strings before anything is persisted.
 */
export function sanitizeInventoryForCache(snapshot, opts = {}) {
  const fsOps = opts.fsOps === undefined ? fs : opts.fsOps;
  /** @type {Record<string, any>} */
  const buckets = {};
  if (!snapshot || typeof snapshot !== 'object') return buckets;
  const listOf = (/** @type {any} */ v) => (Array.isArray(v) ? v : Array.isArray(v?.items) ? v.items : null);

  const harnesses = listOf(snapshot.harnesses);
  if (harnesses) buckets.harnesses = { items: projectList(harnesses, projectHarness) };

  const utilities = listOf(snapshot.utilities);
  if (utilities) buckets.utilities = { items: projectList(utilities, (u) => projectUtility(u, fsOps)) };

  const desktopSrc = snapshot.desktopApps ?? snapshot.desktopInfo;
  const desktop = listOf(desktopSrc) || (Array.isArray(desktopSrc?.apps) ? desktopSrc.apps : null);
  if (desktop) {
    buckets.desktopApps = {
      items: projectList(desktop, (a) => pickSafeFields(a, DESKTOP_FIELDS)),
      appxAvailable: Boolean(desktopSrc?.appxAvailable),
    };
  }

  if (snapshot.ecosystem && typeof snapshot.ecosystem === 'object') {
    // Ecosystem rows carry MCP env/args and config contents: persist summary counts only.
    buckets.ecosystem = { counts: projectCounts(snapshot.ecosystem.counts ?? snapshot.ecosystem) };
  }
  return buckets;
}

/**
 * Defense-in-depth gate: list every key path in a document whose key or value looks sensitive.
 * `saveInventoryCache` refuses to write when this is non-empty.
 * @param {any} doc
 * @returns {string[]}
 */
export function findSensitiveInventoryFields(doc) {
  /** @type {string[]} */
  const found = [];
  const walk = (/** @type {any} */ node, /** @type {string} */ trail, /** @type {number} */ depth) => {
    if (depth > 8 || found.length >= 32) return;
    if (typeof node === 'string') {
      if (SECRET_VALUE_RE.test(node)) found.push(trail);
      return;
    }
    if (!node || typeof node !== 'object') return;
    for (const [key, value] of Object.entries(node)) {
      const next = trail ? `${trail}.${key}` : key;
      if (!Array.isArray(node) && SENSITIVE_KEY_RE.test(key) && !SAFE_KEYS.has(key)) found.push(next);
      walk(value, next, depth + 1);
    }
  };
  walk(doc, '', 0);
  return found;
}
/** Allowlisted keys that trip the broad key pattern but hold display metadata only. */
const SAFE_KEYS = new Set(['activeCommand', 'installed', 'installedVersion', 'installPath']);

/**
 * Short SHA-256 of the PATH value, so the cache records which PATH produced it without storing the PATH.
 * @param {unknown} [pathEnv]
 */
export function hashPathEnv(pathEnv = process.env.PATH ?? process.env.Path ?? '') {
  return crypto.createHash('sha256').update(String(pathEnv ?? '')).digest('hex').slice(0, 16);
}

/** @param {{ configDir?: string, cacheFile?: string, env?: Record<string, string | undefined> }} [opts] */
export function getInventoryCachePath(opts = {}) {
  if (typeof opts.cacheFile === 'string' && opts.cacheFile.trim()) return path.resolve(opts.cacheFile.trim());
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const envConfigDir = readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN);
  const dir =
    typeof opts.configDir === 'string' && opts.configDir.trim()
      ? path.resolve(opts.configDir.trim())
      : envConfigDir
        ? path.resolve(envConfigDir)
        : getConfigDir(opts.env ? { env } : undefined);
  return path.join(dir, INVENTORY_CACHE_FILE);
}

/**
 * @param {Record<string, string | undefined>} env
 * @param {boolean} isWin
 */
function readRawPathEnv(env, isWin) {
  if (!isWin) return typeof env.PATH === 'string' ? env.PATH : '';
  const matches = Object.keys(env).filter((k) => k.toLowerCase() === 'path' && typeof env[k] === 'string');
  if (matches.length === 0) return '';
  if (matches.length === 1) return /** @type {string} */ (env[matches[0]]);
  matches.sort();
  return matches.map((k) => `${k}=${env[k]}`).join('\0');
}

/** @param {any} opts */
function resolveEnvIdentity(opts) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const pathFromEnv =
    opts.env && typeof opts.env === 'object' ? readRawPathEnv(opts.env, platform === 'win32') : undefined;
  return {
    platform,
    arch: typeof opts.arch === 'string' ? opts.arch : process.arch,
    wsl: typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL,
    pathHash: hashPathEnv(opts.pathEnv !== undefined ? opts.pathEnv : pathFromEnv),
  };
}

/**
 * Read the raw cache document through ONE file descriptor (open → fstat → read), never following a symlink.
 * @param {string} file
 * @returns {any | null}
 */
function readCacheDocument(file) {
  const constants = fs.constants || {};
  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  const nonBlock = typeof constants.O_NONBLOCK === 'number' ? constants.O_NONBLOCK : 0;
  let fd = null;
  try {
    fd = fs.openSync(file, (constants.O_RDONLY ?? 0) | noFollow | nonBlock);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > MAX_CACHE_BYTES) return null;
    if (typeof process.getuid === 'function' && st.uid !== process.getuid()) return null;
    if (!noFollow) {
      // No O_NOFOLLOW (Windows): the opened handle must be the directory entry itself, not a link target.
      const link = fs.lstatSync(file);
      if (link.isSymbolicLink() || !link.isFile()) return null;
    }
    // Bounded read: a file that grows after the fstat can never push the read past the cap.
    const buf = Buffer.allocUnsafe(st.size + 1);
    let total = 0;
    while (total < buf.length) {
      const n = fs.readSync(fd, buf, total, buf.length - total, total);
      if (n <= 0) break;
      total += n;
    }
    if (total > st.size) return null;
    const doc = JSON.parse(buf.toString('utf8', 0, total));
    return doc && typeof doc === 'object' && !Array.isArray(doc) ? doc : null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort fd close
      }
    }
  }
}

/** @param {any} doc */
function sanitizeDocumentBuckets(doc) {
  const raw = doc?.buckets && typeof doc.buckets === 'object' ? doc.buckets : {};
  // Re-project on read: the file is untrusted input, so it passes the same allowlist as a save.
  const buckets = sanitizeInventoryForCache(raw, { fsOps: null });
  for (const name of Object.keys(buckets)) {
    const savedAt = Number(raw[name]?.savedAt);
    buckets[name].savedAt = Number.isFinite(savedAt) ? savedAt : 0;
  }
  return buckets;
}

/**
 * Load the cached inventory synchronously for Frame-1 hydration. Returns null when the cache is absent,
 * unreadable, from another schema, platform, or CPU architecture, or when `fresh` is set. A PATH-hash mismatch keeps the
 * PATH-independent buckets and drops `harnesses` and `utilities`.
 *
 * @param {{ configDir?: string, cacheFile?: string, fresh?: boolean, platform?: string, arch?: string, isWsl?: boolean, pathEnv?: string }} [opts]
 * @feature config-writes
 * @boundary Reads `<configDir>/inventory-cache.json` through a single O_NOFOLLOW file descriptor (fstat-checked regular file, owner match, 2 MB cap) and re-applies the display-field allowlist to the parsed content.
 */
export function loadInventoryCache(opts = {}) {
  if (opts.fresh) return null;
  const doc = readCacheDocument(getInventoryCachePath(opts));
  if (!doc || doc.schemaVersion !== INVENTORY_CACHE_SCHEMA_VERSION) return null;
  const identity = resolveEnvIdentity(opts);
  if (doc.platform !== identity.platform || doc.arch !== identity.arch || Boolean(doc.wsl) !== identity.wsl) {
    return null;
  }
  const buckets = sanitizeDocumentBuckets(doc);
  const pathMatches = doc.pathHash === identity.pathHash;
  if (!pathMatches) {
    for (const name of PATH_DEPENDENT_BUCKETS) delete buckets[name];
  }
  if (Object.keys(buckets).length === 0) return null;
  const savedAt = Number(doc.savedAt);
  return {
    schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION,
    savedAt: Number.isFinite(savedAt) ? savedAt : 0,
    platform: identity.platform,
    wsl: identity.wsl,
    pathMatches,
    buckets,
  };
}

/** @param {string} file @param {any} doc */
function writeCacheDocument(file, doc) {
  const sensitive = findSensitiveInventoryFields(doc.buckets);
  if (sensitive.length > 0) return { ok: false, reason: 'sensitive-content', fields: sensitive };
  const body = JSON.stringify(doc) + '\n';
  if (Buffer.byteLength(body) > MAX_CACHE_BYTES) return { ok: false, reason: 'too-large' };
  try {
    writeFileAtomic(file, body, { mode: 0o600, tmpPrefix: '.inventory-cache' });
    return { ok: true, file };
  } catch (err) {
    return { ok: false, reason: 'write-failed', error: /** @type {any} */ (err)?.code || String(err) };
  }
}

/**
 * Persist the safe projection of an inventory snapshot. Buckets missing from `snapshot` are removed
 * from the file, so the caller passes every bucket that is still valid.
 *
 * @param {any} snapshot
 * @param {{ configDir?: string, cacheFile?: string, platform?: string, isWsl?: boolean, pathEnv?: string, now?: number, fsOps?: any, expectedWipeMarker?: string | null }} [opts]
 * @feature config-writes
 * @boundary Writes allowlisted inventory display metadata to `<configDir>/inventory-cache.json` via an exclusive temp file, mode 0600, fsync, and atomic rename; refuses to write when any key or value looks sensitive.
 */
export function saveInventoryCache(snapshot, opts = {}) {
  const now = Number.isFinite(opts.now) ? Number(opts.now) : Date.now();
  const buckets = sanitizeInventoryForCache(snapshot, { fsOps: opts.fsOps });
  for (const name of Object.keys(buckets)) {
    const prior = Number(snapshot?.[name]?.savedAt);
    buckets[name].savedAt = Number.isFinite(prior) && prior > 0 ? prior : now;
  }
  const doc = {
    schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION,
    savedAt: now,
    ...resolveEnvIdentity(opts),
    buckets,
  };
  const file = getInventoryCachePath(opts);
  const cacheDir = path.dirname(file);
  return withCacheWipeLock(
    cacheDir,
    () => {
      if (opts.expectedWipeMarker !== undefined && hasCacheWipeOccurred(cacheDir, opts.expectedWipeMarker)) {
        return { ok: false, reason: 'wiped' };
      }
      return writeCacheDocument(file, doc);
    },
    { busyValue: { ok: false, reason: 'locked' } }
  );
}

/**
 * Invalidate the whole cache, whole buckets, or single items by stable ID.
 *   invalidateInventoryCache()                                  → remove the file
 *   invalidateInventoryCache('utilities')                       → drop one bucket
 *   invalidateInventoryCache({ buckets: ['harnesses'] })        → drop several buckets
 *   invalidateInventoryCache({ bucket: 'harnesses', ids: [x] }) → drop single rows
 *
 * The read-modify-write is not locked. A caller that also saves must track a generation itself, so
 * that it never writes back a snapshot captured before the invalidation.
 *
 * @param {undefined | null | 'all' | string | { bucket?: string, buckets?: string[], ids?: string[] }} [target]
 * @param {{ configDir?: string, cacheFile?: string }} [opts]
 * @feature config-writes
 * @boundary Unlinks `<configDir>/inventory-cache.json`, or atomically rewrites it (mode 0600) without the invalidated buckets or item IDs.
 */
export function invalidateInventoryCache(target, opts = {}) {
  const file = getInventoryCachePath(opts);
  if (target === undefined || target === null || target === 'all') {
    try {
      fs.unlinkSync(file);
      return { ok: true, removed: 'all' };
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      return code === 'ENOENT' ? { ok: true, removed: 'none' } : { ok: false, reason: 'unlink-failed', error: code };
    }
  }
  const spec = typeof target === 'string' ? { bucket: target } : target;
  const names = [spec.bucket, ...(Array.isArray(spec.buckets) ? spec.buckets : [])].filter(
    (n) => typeof n === 'string' && INVENTORY_CACHE_BUCKETS.includes(n)
  );
  if (names.length === 0) return { ok: false, reason: 'unknown-bucket' };
  // `ids` given (even empty) means item-level: it can only ever remove the listed rows, never a whole bucket.
  const ids = Array.isArray(spec.ids) ? new Set(spec.ids.filter((id) => typeof id === 'string')) : null;
  // An explicitly empty ids array is a no-op: nothing was requested to be removed.
  if (ids && ids.size === 0) return { ok: true, removed: 0 };
  // Serialize partial read-modify-write under the same per-directory wipe lock as saveInventoryCache
  // so a concurrent local-data wipe or purge cannot be overwritten by a stale rewrite.
  const cacheDir = path.dirname(file);
  return withCacheWipeLock(
    cacheDir,
    () => {
      const doc = readCacheDocument(file);
      if (!doc || doc.schemaVersion !== INVENTORY_CACHE_SCHEMA_VERSION) return { ok: true, removed: 'none' };
      const buckets = sanitizeDocumentBuckets(doc);
      let removed = 0;
      for (const name of names) {
        const bucket = buckets[name];
        if (!bucket) continue;
        if (ids) {
          if (!Array.isArray(bucket.items)) continue;
          const kept = bucket.items.filter((/** @type {any} */ item) => !ids.has(item.id));
          removed += bucket.items.length - kept.length;
          bucket.items = kept;
        } else {
          delete buckets[name];
          removed += 1;
        }
      }
      if (removed === 0) return { ok: true, removed: 0 };
      // Rebuild from known fields only: nothing else from the (untrusted) file is written back.
      const isHash = typeof doc.pathHash === 'string' && /^[0-9a-f]{16}$/.test(doc.pathHash);
      const res = writeCacheDocument(file, {
        schemaVersion: INVENTORY_CACHE_SCHEMA_VERSION,
        savedAt: Number.isFinite(Number(doc.savedAt)) ? Number(doc.savedAt) : 0,
        platform: isSafeString(doc.platform) ? doc.platform : '',
        arch: isSafeString(doc.arch) ? doc.arch : '',
        wsl: Boolean(doc.wsl),
        pathHash: isHash ? doc.pathHash : '',
        buckets,
      });
      return res.ok ? { ok: true, removed } : res;
    },
    { busyValue: { ok: false, reason: 'locked' } }
  );
}

const MAX_SIGNATURE_NODES = 20000;

/**
 * Deterministic content signature. Cycle-safe (an ancestor that repeats prints as `[circular]`) and
 * bounded by a node budget, so cross-referenced live rows can neither recurse nor blow up combinatorially.
 * A row that exhausts the budget gets a unique signature, so it always counts as changed.
 * @param {any} root
 * @returns {string}
 */
function stableStringify(root) {
  let budget = MAX_SIGNATURE_NODES;
  const ancestors = new Set();
  const walk = (/** @type {any} */ value) => {
    if (--budget < 0) throw new RangeError('signature budget exhausted');
    if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
    if (ancestors.has(value)) return '"[circular]"';
    ancestors.add(value);
    /** @type {string} */
    const out = Array.isArray(value)
      ? `[${value.map(walk).join(',')}]`
      : `{${Object.keys(value)
          .sort()
          .filter((k) => value[k] !== undefined && typeof value[k] !== 'function')
          .map((k) => `${JSON.stringify(k)}:${walk(value[k])}`)
          .join(',')}}`;
    ancestors.delete(value);
    return out;
  };
  try {
    return walk(root);
  } catch {
    return `[unbounded:${++unboundedSignatureSeq}]`;
  }
}
let unboundedSignatureSeq = 0;

/** @param {any} item */
function defaultStableId(item) {
  return item?.key || item?.id || item?.path || null;
}

/**
 * Diff two inventory lists by stable item ID and build the selectively patched list.
 *
 * `items` follows the order of `next`. An unchanged row keeps the PREVIOUS object (same identity, so
 * references held by an open modal or inspector stay valid); a changed or added row takes the new
 * object. `selection` maps the active row to its new index by stable ID, so the cursor follows the
 * item, not the position; when the selected item disappeared it clamps to the nearest row.
 *
 * @param {any[] | null | undefined} prev
 * @param {any[] | null | undefined} next
 * @param {{ idOf?: (item: any) => string | null, signatureOf?: (item: any) => string, selectedId?: string | null, selectedIndex?: number, reuseUnchanged?: boolean }} [opts]
 */
export function diffInventoryByStableId(prev, next, opts = {}) {
  const idOf = typeof opts.idOf === 'function' ? opts.idOf : defaultStableId;
  const signatureOf = typeof opts.signatureOf === 'function' ? opts.signatureOf : stableStringify;
  const reuse = opts.reuseUnchanged !== false;
  const prevList = Array.isArray(prev) ? prev : [];
  const nextList = Array.isArray(next) ? next : [];
  const prevById = new Map();
  for (const item of prevList) {
    const id = idOf(item);
    if (id !== null && id !== undefined && !prevById.has(id)) prevById.set(id, item);
  }
  /** @type {string[]} */ const added = [];
  /** @type {string[]} */ const changed = [];
  /** @type {string[]} */ const unchanged = [];
  const items = [];
  const nextIds = [];
  const seen = new Set();
  for (const item of nextList) {
    const id = idOf(item);
    nextIds.push(id);
    if (id === null || id === undefined || seen.has(id)) {
      items.push(item);
      continue;
    }
    seen.add(id);
    if (!prevById.has(id)) {
      added.push(id);
      items.push(item);
    } else if (signatureOf(prevById.get(id)) === signatureOf(item)) {
      unchanged.push(id);
      items.push(reuse ? prevById.get(id) : item);
    } else {
      changed.push(id);
      items.push(item);
    }
  }
  const removed = [...prevById.keys()].filter((id) => !seen.has(id));
  const prevKept = [...prevById.keys()].filter((id) => seen.has(id));
  const nextKept = [...seen].filter((id) => prevById.has(id));
  const orderChanged = prevKept.some((id, i) => nextKept[i] !== id);

  const selectedId = opts.selectedId ?? null;
  const fallbackIndex = Number.isInteger(opts.selectedIndex) ? Number(opts.selectedIndex) : 0;
  const foundIndex = selectedId === null ? -1 : nextIds.indexOf(selectedId);
  const index = foundIndex >= 0 ? foundIndex : Math.max(0, Math.min(fallbackIndex, items.length - 1));
  return {
    added,
    removed,
    changed,
    unchanged,
    orderChanged,
    hasChanges: added.length > 0 || removed.length > 0 || changed.length > 0 || orderChanged,
    items,
    selection: { index, id: items.length ? idOf(items[index]) : null, preserved: foundIndex >= 0 },
  };
}

const WSL_INTEROP_DIR_RE = /^\/mnt\/[a-z](?:\/|$)/i;

/**
 * Split PATH directories into native Linux dirs and `/mnt/<drive>` Windows-interop dirs (drvfs/9p,
 * 10 to 50 times slower to stat). Outside WSL every dir is native. `ordered` lists native dirs first,
 * so a caller that probes interop dirs at all does it last.
 *
 * @param {unknown} dirs PATH entries (array) or a POSIX `:`-delimited PATH string (never a Windows `;` PATH).
 * @param {{ isWsl?: boolean }} [opts]
 * @feature wsl-probe
 * @boundary Classifies PATH entries by string pattern only (`/mnt/<drive>`); performs no filesystem access.
 */
export function partitionWslPathDirs(dirs, opts = {}) {
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const list = Array.isArray(dirs) ? dirs : typeof dirs === 'string' ? dirs.split(':') : [];
  /** @type {string[]} */ const native = [];
  /** @type {string[]} */ const interop = [];
  for (const raw of list) {
    if (typeof raw !== 'string') continue;
    const dir = raw.replace(/^"|"$/g, '').trim();
    if (!dir) continue;
    (isWsl && WSL_INTEROP_DIR_RE.test(dir) ? interop : native).push(dir);
  }
  return { native, interop, ordered: [...native, ...interop] };
}

/**
 * Resolve a POSIX PATH entry without filesystem access. Only relative entries need a live cwd.
 * @param {string} dir
 * @param {string} [cwd]
 * @returns {string | null}
 */
export function resolveWslPathEntry(dir, cwd) {
  if (typeof dir !== 'string' || !dir) return null;
  if (dir.startsWith('/')) return path.posix.normalize(dir);
  try {
    return path.posix.resolve(cwd || process.cwd(), dir);
  } catch {
    return null;
  }
}

/**
 * Keep the original entry outside WSL. In WSL, return the native path to use for subsequent probes.
 * @param {string} dir
 * @param {boolean} isWsl
 * @param {string} [cwd]
 * @returns {string | null}
 */
export function nativePathEntry(dir, isWsl, cwd) {
  if (!isWsl) return dir;
  const resolved = resolveWslPathEntry(dir, cwd);
  return resolved && !WSL_INTEROP_DIR_RE.test(resolved) ? resolved : null;
}

/**
 * True for a `/mnt/<drive>` Windows-interop directory inside WSL.
 * @param {unknown} dir
 * @param {{ isWsl?: boolean }} [opts]
 */
export function isWslInteropDir(dir, opts = {}) {
  return partitionWslPathDirs([dir], opts).interop.length === 1;
}

/** Resolve WSL entries before filtering so lookup and launch use the same absolute directory. */
export function getPosixCommandPathDirs(pathEnv, opts = {}) {
  const dirs = String(pathEnv || '').split(':').filter(Boolean);
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  if (!isWsl) return dirs;
  return dirs.map((dir) => resolveWslPathEntry(dir, opts.cwd))
    .filter((dir) => dir !== null && !isWslInteropDir(dir, { isWsl }));
}
