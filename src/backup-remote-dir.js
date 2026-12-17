// @ts-check
// Local / cloud-synced directory offsite backup adapter (iCloud, Dropbox, OneDrive, NAS) (#648).
// Zero runtime dependencies; prevents symlink traversal and store/keyfile self-overlap.

import fs from 'node:fs';
import path from 'node:path';
import { classifyDirentSync } from './dirent-kind.js';
import { validateAncestorsNoSymlinkEscape } from './backup-export-helpers.js';
import { withRemoteFileLock } from './backup-manifest-v2.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { IS_WIN } from './platform.js';

const MAX_REMOTE_OBJECT_BYTES = 16 * 1024 * 1024; // 16 MiB
const MAX_LIST_DEPTH = 6;
const MAX_LIST_ENTRIES = 10_000;
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));
const INTERNAL_REMOTE_TMP_RE =
  /^\.hm-remote\.(?:(?:[0-9a-f]{32}|unscoped)\.)?\d{1,12}\.\d{1,16}\.[0-9a-f]{12}\.tmp$/;
const INTERNAL_WRITE_LOCK_RE =
  /^\.hm-write-directory\.lock(?:\.recover[1-7]?)?(?:\.[1-9]\d{0,9}\.(?:[0-9a-f]{16}|guard(?:-[0-9a-f]{16})?)\.ns-[0-9a-f]{12}\.(?:tmp|stale))?$/;

/**
 * Exclude only known internal directory-adapter lockfiles and `writeFileAtomic` staging files.
 * Unexpected `.hm-*` files (such as renamed snapshots under `machines/`) are returned so GC fails closed.
 *
 * @param {{ name: string, isFile: () => boolean }} ent
 * @param {string} relPrefix
 * @returns {boolean}
 */
function isInternalDirAdapterFile(ent, relPrefix) {
  if (!ent.isFile()) return false;
  if (relPrefix === '' && ent.name === '.hm-remote.lock') return true;
  return INTERNAL_REMOTE_TMP_RE.test(ent.name) || INTERNAL_WRITE_LOCK_RE.test(ent.name);
}

/**
 * Canonicalize an existing or prospective path by resolving the deepest existing ancestor via `realpathSync`.
 *
 * @param {string} targetPath
 * @returns {string}
 */
export function canonicalizeProspectivePath(targetPath) {
  const realpathFn = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
  let cur = path.resolve(String(targetPath).trim());
  const tail = [];
  while (true) {
    try {
      const real = realpathFn(cur);
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    } catch {
      const parent = path.dirname(cur);
      if (parent === cur) return path.resolve(String(targetPath).trim());
      tail.push(path.basename(cur));
      cur = parent;
    }
  }
}

/**
 * Resolve and validate a `dir` adapter root directory, rejecting symlinks and self-overlap
 * with the local backup store or `backup-keys/` directory.
 *
 * @param {string} targetDir
 * @param {{ storeDir?: string, keysDir?: string, allowCreate?: boolean }} [opts]
 * @returns {{ ok: true, rootDir: string, exists: boolean } | { ok: false, code: string, error: string }}
 */
export function resolveSafeDirRemoteRoot(targetDir, opts = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Remote directory path is required' };
  }
  const raw = targetDir.trim();
  if (isRemoteOrWslUncPath(raw)) {
    return { ok: false, code: 'EACCES', error: 'Refused UNC/WSL network share path for dir remote; mount locally instead' };
  }
  const absRoot = path.resolve(raw);
  let exists = false;
  try {
    const lst = fs.lstatSync(absRoot);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: `Remote directory "${absRoot}" must be a real non-symlink directory` };
    }
    exists = true;
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return { ok: false, code: err?.code || 'EIO', error: `Cannot inspect remote directory "${absRoot}": ${err?.message || err}` };
    }
    if (opts.allowCreate) {
      try {
        fs.mkdirSync(absRoot, { recursive: true, mode: 0o700 });
        const lst = fs.lstatSync(absRoot);
        if (lst.isSymbolicLink() || !lst.isDirectory()) {
          return { ok: false, code: 'EACCES', error: `Remote directory "${absRoot}" must not be a symlink` };
        }
        exists = true;
      } catch (mkErr) {
        return { ok: false, code: mkErr?.code || 'EIO', error: `Cannot create remote directory "${absRoot}": ${mkErr?.message || mkErr}` };
      }
    }
  }

  const cmpRoot = canonicalizeProspectivePath(absRoot);

  const checkOverlap = (/** @type {string | undefined} */ forbidden, /** @type {string} */ label) => {
    if (!forbidden) return null;
    const absForb = path.resolve(forbidden);
    const cmpForb = canonicalizeProspectivePath(absForb);
    const norm = (/** @type {string} */ p) => (IS_WIN || process.platform === 'darwin' ? p.toLowerCase() : p);
    if (norm(cmpRoot) === norm(cmpForb) || isPathInsideDir(norm(cmpRoot), norm(cmpForb)) || isPathInsideDir(norm(cmpForb), norm(cmpRoot))) {
      return `Remote directory "${absRoot}" must not overlap ${label} "${absForb}"`;
    }
    return null;
  };

  const storeOverlap = checkOverlap(opts.storeDir, 'local backup store');
  if (storeOverlap) return { ok: false, code: 'EINVAL', error: storeOverlap };
  const keyOverlap = checkOverlap(opts.keysDir, 'backup-keys directory');
  if (keyOverlap) return { ok: false, code: 'EINVAL', error: keyOverlap };

  return { ok: true, rootDir: cmpRoot, exists };
}

/**
 * Validate and resolve the root-contained starting directory for remote subtree enumeration.
 *
 * @param {string} rootDir
 * @param {string} prefix
 * @returns {{ missing: true } | { missing: false, cleanPrefix: string, startRel: string, startDir: string }}
 */
function resolveDirSubtreeStart(rootDir, prefix) {
  const cleanPrefix = String(prefix || '').replace(/^\/+/, '').replace(/\/+$/, '');
  if (cleanPrefix.split('/').some((seg) => seg === '..')) {
    throw Object.assign(new Error(`Invalid remote prefix "${prefix}"`), { code: 'EINVAL' });
  }
  const startRel = cleanPrefix && cleanPrefix.includes('/') && !prefix.endsWith('/')
    ? path.posix.dirname(cleanPrefix)
    : cleanPrefix;
  const startDir = startRel ? path.resolve(rootDir, ...startRel.split('/')) : rootDir;
  if (!isPathInsideDir(startDir, rootDir) && path.resolve(startDir) !== path.resolve(rootDir)) {
    throw Object.assign(new Error(`Remote prefix "${prefix}" escapes root directory`), { code: 'EACCES' });
  }
  const startStat = fs.lstatSync(startDir, { throwIfNoEntry: false });
  if (!startStat) return { missing: true };
  if (startStat.isSymbolicLink() || !startStat.isDirectory()) {
    throw Object.assign(new Error(`Refused unsafe remote directory "${startRel}"`), { code: 'EACCES' });
  }
  const anc = validateAncestorsNoSymlinkEscape(startDir, rootDir);
  if (!anc.ok) throw Object.assign(new Error(anc.error), { code: 'EACCES' });
  return { missing: false, cleanPrefix, startRel, startDir };
}

/**
 * Incrementally stream non-symlink regular file keys in bounded pages via `fs.opendirSync`.
 *
 * @param {string} rootDir
 * @param {string} prefix
 * @param {(batch: string[]) => any} onPage
 * @param {{ pageSize?: number, maxEntries?: number, signal?: AbortSignal | null, yieldBetweenPages?: boolean }} [opts]
 */
async function walkDirSubtreePages(rootDir, prefix, onPage, opts = {}) {
  const start = resolveDirSubtreeStart(rootDir, prefix);
  if (start.missing) return;
  const { cleanPrefix, startRel, startDir } = /** @type {{ missing: false, cleanPrefix: string, startRel: string, startDir: string }} */ (start);
  const pageSize = Math.max(1, Number(opts.pageSize) || 500);
  const maxEntries = opts.maxEntries ?? Infinity;
  const signal = opts.signal || null;
  const yieldBetweenPages = opts.yieldBetweenPages !== false;

  /** @type {Array<{ dir: ReturnType<typeof fs.opendirSync>, curDir: string, relPrefix: string, depth: number }>} */
  const stack = [];
  /** @type {string[]} */
  let batch = [];
  let visited = 0;

  const openDir = (/** @type {string} */ curDir, /** @type {string} */ relPrefix, /** @type {number} */ depth) => {
    try {
      return { dir: fs.opendirSync(curDir), curDir, relPrefix, depth };
    } catch (err) {
      throw Object.assign(new Error(`Remote directory listing failed in "${relPrefix || '.'}": ${err.message}`), {
        code: 'EINCOMPLETE',
      });
    }
  };

  try {
    stack.push(openDir(startDir, startRel, 0));
    while (stack.length > 0) {
      if (signal?.aborted) {
        throw Object.assign(new Error('Directory remote operation aborted'), { code: 'EABORTED' });
      }
      const top = stack[stack.length - 1];
      let ent;
      try {
        ent = top.dir.readSync();
      } catch (err) {
        throw Object.assign(new Error(`Remote directory listing failed in "${top.relPrefix || '.'}": ${err.message}`), {
          code: 'EINCOMPLETE',
        });
      }
      if (!ent) {
        stack.pop();
        try { top.dir.closeSync(); } catch { /* ignore closed dir handle */ }
        continue;
      }
      const full = path.join(top.curDir, ent.name);
      const rel = top.relPrefix ? `${top.relPrefix}/${ent.name}` : ent.name;
      const kind = classifyDirentSync(ent, full);
      if (kind.missing) continue;
      if (kind.error) {
        throw Object.assign(new Error(`Remote directory listing failed for "${rel}": ${kind.error?.message || kind.error}`), {
          code: 'EINCOMPLETE',
        });
      }
      const isSymlink = kind.isSymbolicLink;
      const isDir = kind.isDirectory;
      const isFile = kind.isFile;
      if (isSymlink) {
        throw Object.assign(new Error(`Refused symbolic link "${rel}" inside remote directory`), { code: 'EINCOMPLETE' });
      }
      if (isFile && isInternalDirAdapterFile({ name: ent.name, isFile: () => true }, top.relPrefix)) continue;
      if (isDir) {
        if (top.depth + 1 > MAX_LIST_DEPTH) {
          throw Object.assign(new Error(`Remote listing exceeded depth limit (${MAX_LIST_DEPTH})`), { code: 'EINCOMPLETE' });
        }
        stack.push(openDir(full, rel, top.depth + 1));
      } else if (isFile) {
        visited += 1;
        if (visited > maxEntries) {
          throw Object.assign(new Error(`Remote listing exceeded entry limit (${maxEntries})`), { code: 'EINCOMPLETE' });
        }
        if (!cleanPrefix || rel === cleanPrefix || rel.startsWith(`${cleanPrefix}/`)) {
          batch.push(rel);
          if (batch.length >= pageSize) {
            const outBatch = batch;
            batch = [];
            const keepGoing = await onPage(outBatch);
            if (keepGoing === false) return;
            if (yieldBetweenPages) await yieldToEventLoop();
          }
        }
      }
    }
    if (batch.length > 0) {
      await onPage(batch);
    }
  } finally {
    while (stack.length > 0) {
      const frame = stack.pop();
      try { frame?.dir.closeSync(); } catch { /* ignore dir cleanup on abort/error */ }
    }
  }
}

/**
 * Check readability/writability and `meta.json` presence for a `dir` remote root.
 *
 * @param {{ target: string }} cfg
 * @param {{ storeDir?: string, keysDir?: string }} opts
 * @param {{ readOnly?: boolean }} [checkOpts]
 */
function checkDirRemoteRoot(cfg, opts, checkOpts = {}) {
  const res = /** @type {any} */ (resolveSafeDirRemoteRoot(cfg.target, {
    storeDir: opts.storeDir,
    keysDir: opts.keysDir,
    allowCreate: false,
  }));
  if (!res.ok) return { ok: false, type: 'dir', target: cfg.target, error: res.error, code: res.code };
  let readable = false;
  let writable = false;
  let hasMeta = false;
  if (res.exists) {
    try {
      fs.accessSync(res.rootDir, fs.constants.R_OK);
      readable = true;
    } catch {
      readable = false;
    }
    try {
      fs.accessSync(res.rootDir, fs.constants.R_OK | fs.constants.W_OK);
      writable = true;
    } catch {
      writable = false;
    }
    const metaStat = fs.lstatSync(path.join(res.rootDir, 'meta.json'), { throwIfNoEntry: false });
    hasMeta = Boolean(metaStat && metaStat.isFile() && !metaStat.isSymbolicLink());
  } else {
    readable = !checkOpts.readOnly;
    writable = true;
  }
  const ok = checkOpts.readOnly ? readable : writable;
  return {
    ok,
    type: 'dir',
    target: res.rootDir,
    exists: res.exists,
    readable,
    writable,
    hasMeta,
    ...(ok ? {} : { error: checkOpts.readOnly ? `Remote directory "${res.rootDir}" is not readable` : `Remote directory "${res.rootDir}" is not writable` }),
  };
}

/**
 * Create a local / cloud-synced directory offsite adapter (`list`, `get`, `put`, `del`, `check`).
 *
 * @param {{ target: string, sharedLock?: boolean, validateKey: (key: string) => string }} cfg
 * @param {{ storeDir?: string, keysDir?: string, sharedLock?: boolean, signal?: AbortSignal | null }} [opts]
 * @feature backup-store
 * @boundary Reads and writes offsite backup objects in a validated non-symlink directory with 0600 atomic writes and symlink-escape checks.
 */
export function createDirRemoteAdapter(cfg, opts = {}) {
  const validateKey = cfg.validateKey;
  const sharedLock = Boolean(cfg.sharedLock || opts.sharedLock);
  const signal = opts.signal || null;
  const assertNotAborted = () => {
    if (signal?.aborted) {
      throw Object.assign(new Error('Directory remote operation aborted'), { code: 'EABORTED' });
    }
  };

  const ensureRoot = (allowCreate = false) => {
    const res = /** @type {any} */ (resolveSafeDirRemoteRoot(cfg.target, {
      storeDir: opts.storeDir,
      keysDir: opts.keysDir,
      allowCreate,
    }));
    if (!res.ok) throw Object.assign(new Error(res.error), { code: res.code });
    return res;
  };

  const resolveKeyPath = (/** @type {string} */ rawKey, /** @type {string} */ rootDir) => {
    const key = validateKey(rawKey);
    const full = path.resolve(rootDir, ...key.split('/'));
    if (!isPathInsideDir(full, rootDir)) {
      throw Object.assign(new Error(`Remote key "${key}" escapes root directory`), { code: 'EACCES' });
    }
    return { key, full };
  };

  /** @type {{ lockPath: string, token: string, verifyOwnership: () => boolean } | null} */
  let activeLock = null;
  const assertActiveLockOwned = () => {
    if (activeLock && !activeLock.verifyOwnership()) {
      throw Object.assign(new Error('Remote directory mutation lock ownership lost before operation'), { code: 'ELOCKED' });
    }
  };

  const adapter = {
    type: /** @type {const} */ ('dir'),
    supportsAtomicExclusive: sharedLock,
    supportsRemoteLock: sharedLock,

    /** @param {string} [prefix] */
    async list(prefix = '') {
      assertNotAborted();
      const { rootDir, exists } = ensureRoot(false);
      if (!exists) return [];
      /** @type {string[]} */
      const out = [];
      await walkDirSubtreePages(
        rootDir,
        prefix,
        (batch) => {
          out.push(...batch);
        },
        { pageSize: 1000, maxEntries: MAX_LIST_ENTRIES, signal, yieldBetweenPages: false }
      );
      return out.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    },

    /** @param {string} rawKey */
    async get(rawKey) {
      assertNotAborted();
      const { rootDir, exists } = ensureRoot(false);
      if (!exists) return null;
      const { full } = resolveKeyPath(rawKey, rootDir);
      const anc = validateAncestorsNoSymlinkEscape(path.dirname(full), rootDir);
      if (!anc.ok) throw Object.assign(new Error(anc.error), { code: 'EACCES' });
      const read = /** @type {any} */ (readRegularFileNoFollowSafe(full, { maxBytes: MAX_REMOTE_OBJECT_BYTES }));
      if (read.status === 'missing') return null;
      if (read.status !== 'ok' || read.truncated) {
        throw Object.assign(new Error(`Cannot read remote object "${rawKey}" (${read.truncated ? 'too-large' : read.status})`), {
          code: 'EIO',
        });
      }
      return read.bytes;
    },

    /** @param {string} rawKey @param {Buffer | string} bytes */
    async put(rawKey, bytes) {
      assertNotAborted();
      assertActiveLockOwned();
      const { rootDir } = ensureRoot(true);
      const { full } = resolveKeyPath(rawKey, rootDir);
      const parentDir = path.dirname(full);
      const preAnc = validateAncestorsNoSymlinkEscape(parentDir, rootDir);
      if (!preAnc.ok) throw Object.assign(new Error(preAnc.error), { code: 'EACCES' });
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      const postAnc = validateAncestorsNoSymlinkEscape(parentDir, rootDir);
      if (!postAnc.ok) throw Object.assign(new Error(postAnc.error), { code: 'EACCES' });
      const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
      assertNotAborted();
      assertActiveLockOwned();
      writeFileAtomic(full, payload, { mode: 0o600, mkdir: false, tmpPrefix: '.hm-remote' });
    },

    /** @param {string} rawKey @param {Buffer | string} bytes */
    async putExclusive(rawKey, bytes) {
      assertNotAborted();
      assertActiveLockOwned();
      const { rootDir } = ensureRoot(true);
      const { full } = resolveKeyPath(rawKey, rootDir);
      const parentDir = path.dirname(full);
      const preAnc = validateAncestorsNoSymlinkEscape(parentDir, rootDir);
      if (!preAnc.ok) throw Object.assign(new Error(preAnc.error), { code: 'EACCES' });
      fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
      const postAnc = validateAncestorsNoSymlinkEscape(parentDir, rootDir);
      if (!postAnc.ok) throw Object.assign(new Error(postAnc.error), { code: 'EACCES' });
      const payload = Buffer.isBuffer(bytes) ? bytes : Buffer.from(String(bytes), 'utf8');
      assertNotAborted();
      assertActiveLockOwned();
      writeFileAtomic(full, payload, { mode: 0o600, mkdir: false, tmpPrefix: '.hm-remote', expectedHash: null });
    },

    /** @template T @param {() => Promise<T>} fn @returns {Promise<T>} */
    async withMutationLock(fn) {
      assertNotAborted();
      const { rootDir } = ensureRoot(true);
      return withRemoteFileLock(
        path.join(rootDir, '.hm-remote.lock'),
        async (lockHandle) => {
          assertNotAborted();
          const prev = activeLock;
          activeLock = lockHandle;
          try {
            return await fn();
          } finally {
            activeLock = prev;
          }
        },
        'remote mutation',
        { signal }
      );
    },

    /** @param {string} rawKey */
    async del(rawKey) {
      assertNotAborted();
      assertActiveLockOwned();
      const { rootDir, exists } = ensureRoot(false);
      if (!exists) return false;
      const { full } = resolveKeyPath(rawKey, rootDir);
      const anc = validateAncestorsNoSymlinkEscape(path.dirname(full), rootDir);
      if (!anc.ok) throw Object.assign(new Error(anc.error), { code: 'EACCES' });
      let lst;
      try {
        lst = fs.lstatSync(full);
      } catch (err) {
        if (err?.code === 'ENOENT') return false;
        throw err;
      }
      if (lst.isSymbolicLink() || !lst.isFile()) {
        throw Object.assign(new Error(`Refused to delete non-regular remote path "${rawKey}"`), { code: 'EACCES' });
      }
      assertActiveLockOwned();
      fs.unlinkSync(full);
      return true;
    },

    async check(checkOpts = {}) {
      return checkDirRemoteRoot(cfg, opts, checkOpts);
    },
  };
  Object.defineProperty(adapter, 'listPages', {
    enumerable: false,
    value: async (/** @type {string} */ prefix = '', /** @type {(batch: string[]) => any} */ onPage = () => {}, /** @type {{ pageSize?: number }} */ pageOpts = {}) => {
      assertNotAborted();
      const { rootDir, exists } = ensureRoot(false);
      if (!exists) return;
      await walkDirSubtreePages(rootDir, prefix, onPage, {
        pageSize: pageOpts?.pageSize || 500,
        maxEntries: Infinity,
        signal,
      });
    },
  });
  return adapter;
}
