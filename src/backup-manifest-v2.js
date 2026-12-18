// @ts-check
// Manifest v2 schema, logical path tokenization, backup-specific machineId, and harness inventory (#648).
// Backwards-compatible with Manifest v1 snapshots (`schema: 1`); zero runtime npm dependencies.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { readRegularFileNoFollowSafe, sleepSyncMs, writeFileAtomic } from './fs-safe.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { IS_WIN, getCacheDir } from './platform.js';
import { classifyBackupEntryCategory, inferEntryHarness } from './backup-catalog-helpers.js';

export const BACKUP_MANIFEST_V1 = 1;
export const BACKUP_MANIFEST_V2 = 2;

export const LOGICAL_PATH_ROOTS = Object.freeze([
  'home',
  'config',
  'appData',
  'localAppData',
  'xdgConfig',
  'codexHome',
  'project',
]);

const LOGICAL_ROOT_PRIORITY = Object.freeze([
  'project',
  'config',
  'codexHome',
  'appData',
  'localAppData',
  'xdgConfig',
  'home',
]);

const LOGICAL_ROOT_SET = new Set(LOGICAL_PATH_ROOTS);
const MACHINE_ID_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}$/;
const HARNESS_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const WIN_DRIVE_PREFIX_RE = /^[A-Za-z]:(?:[\\/]|$)/;
const MACHINE_ID_FILENAME = 'machine-id';
const MACHINE_ID_READ_RETRY_DELAYS_MS = Object.freeze([10, 25, 50, 100, 200]);

/**
 * Read `machine-id` without following symlinks, retrying transient `status: 'error'`
 * contention (e.g. concurrent Windows hard-link publication or antivirus scans) while
 * failing closed immediately on symlinks/directories (`invalid`) or corrupt content.
 *
 * @param {string} idPath
 */
function readMachineIdFile(idPath) {
  let read = readRegularFileNoFollowSafe(idPath, { maxBytes: 256 });
  for (const delayMs of MACHINE_ID_READ_RETRY_DELAYS_MS) {
    if (read.status !== 'error') break;
    sleepSyncMs(delayMs);
    read = readRegularFileNoFollowSafe(idPath, { maxBytes: 256 });
  }
  return read;
}

/**
 * True when a snapshot manifest schema version is supported for reading (`1` or `2`).
 *
 * @param {unknown} schema
 * @returns {boolean}
 */
export function isSupportedBackupSchema(schema) {
  return schema === BACKUP_MANIFEST_V1 || schema === BACKUP_MANIFEST_V2;
}

/**
 * Validate a backup-specific `machineId` (safe for branch names and remote directory keys).
 *
 * @param {unknown} id
 * @returns {boolean}
 */
export function isValidMachineId(id) {
  if (typeof id !== 'string') return false;
  if (!MACHINE_ID_RE.test(id)) return false;
  if (id === '.' || id === '..' || id.includes('..')) return false;
  return true;
}

/**
 * Validate a Manifest v2 logical path token `{ root, rel }`.
 *
 * @param {unknown} tok
 * @returns {boolean}
 */
export function validateLogicalPathToken(tok) {
  if (!tok || typeof tok !== 'object' || Array.isArray(tok)) return false;
  const rec = /** @type {Record<string, unknown>} */ (tok);
  if (typeof rec.root !== 'string' || !LOGICAL_ROOT_SET.has(rec.root)) return false;
  if (typeof rec.rel !== 'string' || !rec.rel || rec.rel.length > 1024) return false;
  if (CTRL_CHAR_RE.test(rec.rel) || rec.rel.startsWith('/') || rec.rel.includes('\\')) return false;
  if (WIN_DRIVE_PREFIX_RE.test(rec.rel)) return false;
  const segs = rec.rel.split('/');
  return segs.every((s) => Boolean(s) && s !== '.' && s !== '..');
}

/**
 * Read or lazily persist a random backup-specific `machineId` in `<storeDir>/machine-id` (0600).
 * Independent of opt-out `environmentId` and never derived from hostname or hardware identifiers.
 *
 * @param {string} storeDir
 * @param {{ machineId?: string, persist?: boolean }} [opts]
 * @returns {string}
 * @feature backup-store
 * @boundary Persists an independent random backup machineId (0600) in the local backup store without reading host hardware or telemetry IDs.
 */
export function getOrCreateBackupMachineId(storeDir, opts = {}) {
  if (typeof opts.machineId === 'string' && opts.machineId.trim()) {
    const explicit = opts.machineId.trim();
    if (!isValidMachineId(explicit)) {
      throw new Error(`Invalid backup machineId "${explicit}"`);
    }
    return explicit;
  }
  const hasStoreDir = typeof storeDir === 'string' && Boolean(storeDir.trim());
  const idPath = hasStoreDir ? path.join(path.resolve(storeDir), MACHINE_ID_FILENAME) : '';
  if (idPath) {
    const read = readMachineIdFile(idPath);
    if (read.status === 'ok') {
      const candidate = !read.truncated ? read.raw.trim() : '';
      if (isValidMachineId(candidate)) return candidate;
      throw Object.assign(new Error(`Corrupt or empty machine-id file at "${idPath}"`), { code: 'ECORRUPT' });
    }
    if (read.status !== 'missing') {
      throw Object.assign(new Error(`Unreadable or invalid machine-id file at "${idPath}"`), { code: 'EACCES' });
    }
  }
  const generated = crypto.randomUUID();
  const canPersist = opts.persist !== false && hasStoreDir;
  if (canPersist && idPath) {
    const storePath = path.dirname(idPath);
    const st = fs.lstatSync(storePath, { throwIfNoEntry: false });
    if (st && (st.isSymbolicLink() || !st.isDirectory())) {
      throw Object.assign(new Error(`Invalid backup store directory "${storePath}" for machine-id`), { code: 'EACCES' });
    }
    if (!st) {
      fs.mkdirSync(storePath, { recursive: true, mode: 0o700 });
    }
    try {
      writeFileAtomic(idPath, `${generated}\n`, {
        mode: 0o600,
        mkdir: false,
        tmpPrefix: '.hm-machine-id',
        expectedHash: null,
      });
    } catch (err) {
      if (err?.code === 'EEXIST' || err?.code === 'ECONFLICT') {
        const winner = readMachineIdFile(idPath);
        if (winner.status === 'ok') {
          const candidate = !winner.truncated ? winner.raw.trim() : '';
          if (isValidMachineId(candidate)) return candidate;
          throw Object.assign(new Error(`Corrupt or invalid machine-id file at "${idPath}"`), { code: 'ECORRUPT' });
        }
        throw Object.assign(new Error(`Unreadable or invalid machine-id file at "${idPath}"`), { code: 'EACCES' });
      }
      throw err;
    }
  }
  return generated;
}

/**
 * Resolve normalized candidate root paths for logical path tokenization.
 *
 * @param {Record<string, any>} [opts]
 * @param {{ configDir?: string, discoveryScope?: Record<string, any> | null, codexHome?: string | null, projectRoot?: string | null }} [ctx]
 * @returns {Partial<Record<'home' | 'config' | 'appData' | 'localAppData' | 'xdgConfig' | 'codexHome' | 'project', string>>}
 */
export function buildLogicalRootsMap(opts = {}, ctx = {}) {
  const scope = ctx.discoveryScope && typeof ctx.discoveryScope === 'object' ? ctx.discoveryScope : {};
  const pathMod = opts.pathSemantics === 'win32' ? path.win32 : opts.pathSemantics === 'posix' ? path.posix : path;
  const pickDir = (/** @type {unknown} */ val) => (typeof val === 'string' && val.trim() ? pathMod.resolve(val.trim()) : '');
  const firstNonEmpty = (/** @type {unknown[]} */ ...vals) => vals.find((v) => typeof v === 'string' && v.trim()) || '';
  const useHostEnv = !Object.hasOwn(opts, 'homeDir');
  const home = pickDir(opts.homeDir === null ? '' : opts.homeDir ?? scope.homeDir ?? os.homedir());
  const config = pickDir(opts.configDir === null ? '' : firstNonEmpty(ctx.configDir, opts.configDir, scope.configDir));
  const envCodexHome =
    useHostEnv && typeof process.env.CODEX_HOME === 'string' && !isRemoteOrWslUncPath(process.env.CODEX_HOME.trim())
      ? process.env.CODEX_HOME
      : '';
  const codexHome =
    opts.codexHome === null
      ? ''
      : pickDir(
          firstNonEmpty(
            ctx.codexHome,
            opts.codexHome,
            scope.codexHome,
            envCodexHome,
            home ? pathMod.join(home, '.codex') : ''
          )
        );
  const appData =
    opts.appData === null
      ? ''
      : pickDir(
          firstNonEmpty(
            opts.appData,
            scope.appData,
            useHostEnv ? process.env.APPDATA : '',
            home ? pathMod.join(home, 'AppData', 'Roaming') : ''
          )
        );
  const localAppData =
    opts.localAppData === null
      ? ''
      : pickDir(
          firstNonEmpty(
            opts.localAppData,
            scope.localAppData,
            useHostEnv ? process.env.LOCALAPPDATA : '',
            home ? pathMod.join(home, 'AppData', 'Local') : ''
          )
        );
  const envXdgConfig =
    useHostEnv && typeof process.env.XDG_CONFIG_HOME === 'string' && !isRemoteOrWslUncPath(process.env.XDG_CONFIG_HOME.trim())
      ? process.env.XDG_CONFIG_HOME
      : '';
  const xdgConfig =
    opts.xdgConfigHome === null
      ? ''
      : pickDir(
          firstNonEmpty(
            opts.xdgConfigHome,
            scope.xdgConfigHome,
            envXdgConfig,
            home ? pathMod.join(home, '.config') : ''
          )
        );
  const project = pickDir(ctx.projectRoot ?? opts.projectRoot ?? '');

  /** @type {Partial<Record<'home' | 'config' | 'appData' | 'localAppData' | 'xdgConfig' | 'codexHome' | 'project', string>>} */
  const roots = {};
  if (project) roots.project = project;
  if (config) roots.config = config;
  if (codexHome) roots.codexHome = codexHome;
  if (appData) roots.appData = appData;
  if (localAppData) roots.localAppData = localAppData;
  if (xdgConfig) roots.xdgConfig = xdgConfig;
  if (home) roots.home = home;
  return roots;
}

/**
 * Normalize a path for prefix comparison across POSIX and Windows.
 *
 * @param {string} raw
 * @param {boolean} isWin
 * @returns {string}
 */
function normComparePath(raw, isWin) {
  const pathMod = isWin ? path.win32 : path.posix;
  const resolved = pathMod.resolve(raw);
  const slash = isWin ? resolved.replace(/\\/g, '/') : resolved;
  const trimmed = slash.length > 1 && !/^[A-Za-z]:\/$/.test(slash) ? slash.replace(/\/+$/, '') : slash;
  return isWin ? trimmed.toLowerCase() : trimmed;
}

/**
 * Map an absolute path to `{ root, rel }` using the longest matching logical root (tie-breaking by root specificity).
 *
 * @param {string} absPath
 * @param {Partial<Record<string, string>>} rootsMap
 * @param {boolean} [isWin]
 * @returns {{ root: string, rel: string } | null}
 */
export function tokenizeLogicalPath(absPath, rootsMap, isWin = IS_WIN) {
  if (typeof absPath !== 'string' || !absPath || !rootsMap) return null;
  const pathMod = isWin ? path.win32 : path.posix;
  const resolved = pathMod.resolve(absPath);
  const targetCmp = normComparePath(resolved, isWin);
  /** @type {{ root: string, rel: string, len: number, rank: number } | null} */
  let best = null;

  for (let rank = 0; rank < LOGICAL_ROOT_PRIORITY.length; rank++) {
    const root = LOGICAL_ROOT_PRIORITY[rank];
    const rootDir = rootsMap[root];
    if (!rootDir) continue;
    const rootResolved = pathMod.resolve(rootDir);
    const rootCmp = normComparePath(rootResolved, isWin);
    if (!rootCmp || targetCmp === rootCmp) continue;
    const prefix = rootCmp.endsWith('/') ? rootCmp : `${rootCmp}/`;
    if (!targetCmp.startsWith(prefix)) continue;

    const isWinSource = isWin || /^[A-Za-z]:/.test(rootResolved) || rootResolved.startsWith('\\\\');
    const rootTrimmed = isWinSource ? rootResolved.replace(/[\\/]+$/, '') : rootResolved.replace(/\/+$/, '');
    const sliceRel = resolved.slice(rootTrimmed.length);
    const rawRel = isWinSource ? sliceRel.replace(/^[\\/]+/, '') : sliceRel.replace(/^\/+/, '');
    const rel = isWinSource ? rawRel.replace(/\\/g, '/') : rawRel;
    const candidate = { root, rel };
    if (!validateLogicalPathToken(candidate)) continue;
    if (!best || rootCmp.length > best.len || (rootCmp.length === best.len && rank < best.rank)) {
      best = { root, rel, len: rootCmp.length, rank };
    }
  }
  return best ? { root: best.root, rel: best.rel } : null;
}

/**
 * Normalize a harness inventory list into `{ id, version }` sorted entries.
 *
 * @param {unknown} rawList
 * @returns {Array<{ id: string, version: string | null }>}
 */
export function normalizeInstalledHarnessInventory(rawList) {
  if (!Array.isArray(rawList)) return [];
  /** @type {Map<string, { id: string, version: string | null }>} */
  const byId = new Map();
  for (const item of rawList) {
    if (!item) continue;
    const rawId = typeof item === 'string' ? item : typeof item === 'object' ? /** @type {any} */ (item).id : '';
    const id = typeof rawId === 'string' ? rawId.trim().toLowerCase() : '';
    if (!HARNESS_ID_RE.test(id)) continue;
    const rawVer = typeof item === 'object' ? /** @type {any} */ (item).version ?? /** @type {any} */ (item).installedVersion : null;
    const version = typeof rawVer === 'string' && rawVer.trim() && !CTRL_CHAR_RE.test(rawVer) ? rawVer.trim().slice(0, 64) : null;
    if (!byId.has(id)) byId.set(id, { id, version });
  }
  return [...byId.values()].sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0));
}

/**
 * Resolve installed harness IDs and versions from explicit `opts`, local `inventory-cache.json`, or `sbom.cdx.json`.
 * Never spawns slow host probes synchronously during backup creation.
 *
 * @param {Record<string, any>} [opts]
 * @param {string} [configDir]
 * @returns {Array<{ id: string, version: string | null }>}
 */
export function resolveInstalledHarnessInventory(opts = {}, configDir = '') {
  if (Array.isArray(opts.installedHarnesses)) {
    return normalizeInstalledHarnessInventory(opts.installedHarnesses);
  }
  const candidates = [];
  if (configDir) candidates.push(path.join(configDir, 'inventory-cache.json'));
  const hasIsolatedRoot = Boolean(opts.configDir || opts.homeDir || opts.backupDir);
  if (!hasIsolatedRoot) {
    candidates.push(path.join(getCacheDir(), 'inventory-cache.json'));
  }

  for (const cacheFile of candidates) {
    const read = readRegularFileNoFollowSafe(cacheFile, { maxBytes: 2 * 1024 * 1024 });
    if (read.status !== 'ok') continue;
    try {
      const parsed = JSON.parse(read.raw);
      const items = parsed?.buckets?.harnesses?.items;
      if (Array.isArray(items)) {
        const installed = items.filter((h) => h && h.installed === true && !h.shimOnly);
        return normalizeInstalledHarnessInventory(installed);
      }
    } catch {
      // Ignore corrupt cache; fall back to SBOM or empty inventory.
    }
  }

  if (configDir) {
    const sbomRead = readRegularFileNoFollowSafe(path.join(configDir, 'sbom.cdx.json'), { maxBytes: 2 * 1024 * 1024 });
    if (sbomRead.status === 'ok') {
      try {
        const bom = JSON.parse(sbomRead.raw);
        const comps = Array.isArray(bom?.components) ? bom.components : [];
        const harnesses = [];
        for (const comp of comps) {
          const props = Array.isArray(comp?.properties) ? comp.properties : [];
          const kind = props.find((/** @type {any} */ p) => p?.name === 'hm:kind')?.value;
          const idProp = props.find((/** @type {any} */ p) => p?.name === 'hm:id')?.value;
          if (kind === 'harness' && typeof (idProp || comp?.name) === 'string') {
            harnesses.push({ id: idProp || comp.name, version: comp.version || null });
          }
        }
        if (harnesses.length > 0) return normalizeInstalledHarnessInventory(harnesses);
      } catch {
        // Ignore corrupt SBOM; return empty inventory.
      }
    }
  }
  return [];
}

/**
 * Enrich a snapshot manifest with Manifest v2 metadata (`machineId`, `projectRoot`, `installedHarnesses`,
 * and per-entry `category`, `harness`, and `logicalPath` tokens) while keeping all v1 fields intact.
 *
 * @param {Record<string, any>} snapshot
 * @param {Record<string, any>} [opts]
 * @param {{ storeDir?: string, configDir?: string, discoveryScope?: Record<string, any> | null, codexHome?: string | null }} [ctx]
 * @returns {Record<string, any>}
 */
export function enrichSnapshotManifestV2(snapshot, opts = {}, ctx = {}) {
  const storeDir = ctx.storeDir || '';
  const configDir = ctx.configDir || '';
  const rawProject =
    typeof opts.projectRoot === 'string' && opts.projectRoot.trim()
      ? path.resolve(opts.projectRoot.trim())
      : null;
  let realProject = null;
  if (rawProject) {
    try {
      const rp = fs.realpathSync(rawProject);
      if (rp && rp !== rawProject) realProject = rp;
    } catch {
      // Project directory may not exist on disk yet; lexical rawProject still applies.
    }
  }
  const machineId = getOrCreateBackupMachineId(storeDir, opts);
  const installedHarnesses = resolveInstalledHarnessInventory(opts, configDir);
  const rootsMap = buildLogicalRootsMap(opts, { ...ctx, projectRoot: rawProject });
  const realProjectRootsMap = realProject ? { ...rootsMap, project: realProject } : null;
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;

  const entries = (Array.isArray(snapshot.entries) ? snapshot.entries : []).map((entry) => {
    if (!entry || typeof entry !== 'object') return entry;
    const category =
      typeof entry.category === 'string' && entry.category
        ? entry.category
        : classifyBackupEntryCategory(entry);
    const harness =
      typeof entry.harness === 'string' && entry.harness
        ? entry.harness
        : inferEntryHarness(entry.path, category);
    const existingLogical = validateLogicalPathToken(entry.logicalPath) ? entry.logicalPath : null;
    const useRealProject =
      !existingLogical &&
      Boolean(realProjectRootsMap) &&
      !tokenizeLogicalPath(entry.path, { project: /** @type {string} */ (rawProject) }, isWin) &&
      Boolean(tokenizeLogicalPath(entry.path, { project: /** @type {string} */ (realProject) }, isWin));
    const logicalPath =
      existingLogical || tokenizeLogicalPath(entry.path, useRealProject && realProjectRootsMap ? realProjectRootsMap : rootsMap, isWin);
    return {
      ...entry,
      category,
      harness,
      ...(logicalPath ? { logicalPath } : {}),
    };
  });

  return {
    ...snapshot,
    machineId,
    projectRoot: rawProject,
    installedHarnesses,
    entries,
  };
}

/**
 * @param {string} lockPath
 * @returns {{ status: 'ok' | 'incomplete' | 'missing' | 'invalid', mtimeMs: number, size: number, ino: number, raw: string, owner: Record<string, any> | null }}
 */
function readLockInfoNoFollow(lockPath) {
  let rfd = null;
  try {
    const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
    rfd = fs.openSync(lockPath, flags);
    const st = fs.fstatSync(rfd);
    if (!st.isFile()) return { status: 'invalid', mtimeMs: 0, size: 0, ino: 0, raw: '', owner: null };
    const raw = fs.readFileSync(rfd, 'utf8');
    if (!raw.trim()) return { status: 'incomplete', mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, raw, owner: null };
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return { status: 'incomplete', mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, raw, owner: null };
      }
      return { status: 'ok', mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, raw, owner: parsed };
    } catch {
      return { status: 'incomplete', mtimeMs: st.mtimeMs, size: st.size, ino: st.ino, raw, owner: null };
    }
  } catch (err) {
    if (err?.code === 'ENOENT') return { status: 'missing', mtimeMs: 0, size: 0, ino: 0, raw: '', owner: null };
    return { status: 'invalid', mtimeMs: 0, size: 0, ino: 0, raw: '', owner: null };
  } finally {
    if (rfd !== null) {
      try { fs.closeSync(rfd); } catch { /* ignore fd close */ }
    }
  }
}

/**
 * Serialize stale remote lock reclamation under a per-lock-identity `.reclaim.<sig>` guard and
 * never auto-unlink another waiter's guard, preventing concurrent stale-lock cleanup races.
 *
 * @param {string} lockPath
 * @param {(pid: number) => boolean} isPidAlive
 * @returns {boolean}
 */
function tryReclaimStaleRemoteLock(lockPath, isPidAlive) {
  const initial = readLockInfoNoFollow(lockPath);
  if (initial.status === 'missing') return true;
  if (initial.status === 'invalid') {
    const lst = fs.lstatSync(lockPath, { throwIfNoEntry: false });
    if (lst?.isSymbolicLink()) {
      throw Object.assign(new Error(`Refused symlinked lockfile "${lockPath}"`), { code: 'EACCES' });
    }
    return false;
  }
  const ageMs = Date.now() - initial.mtimeMs;
  const isIncompleteStale = initial.status === 'incomplete' && ageMs > 5_000;
  const ownerPid = Number(initial.owner?.pid);
  const isOwnerStale = Boolean(initial.status === 'ok' && ageMs > 300_000 && (!ownerPid || !isPidAlive(ownerPid)));
  if (!isIncompleteStale && !isOwnerStale) return false;

  const reclaimSig = crypto
    .createHash('sha256')
    .update(`${initial.status}|${initial.ino}|${initial.size}|${initial.mtimeMs}|${initial.raw}`)
    .digest('hex')
    .slice(0, 16);
  const reclaimPath = `${lockPath}.reclaim.${reclaimSig}`;
  const reclaimToken = crypto.randomBytes(8).toString('hex');
  let guardFd = null;
  /** @type {number | null} */
  let guardIno = null;
  try {
    guardFd = fs.openSync(reclaimPath, 'wx', 0o600);
    guardIno = !IS_WIN ? fs.fstatSync(guardFd).ino : null;
    fs.writeFileSync(guardFd, JSON.stringify({ pid: process.pid, token: reclaimToken, createdAt: Date.now() }) + '\n', 'utf8');
  } catch {
    if (guardFd !== null) {
      const cur = readLockInfoNoFollow(reclaimPath);
      const stillOurs = cur.owner?.token === reclaimToken || (guardIno !== null && cur.ino === guardIno);
      try { fs.closeSync(guardFd); } catch { /* ignore guard fd close */ }
      if (stillOurs) {
        try { fs.unlinkSync(reclaimPath); } catch { /* ignore failed guard cleanup */ }
      }
    }
    // Never auto-unlink an existing reclaim guard created by another process.
    return false;
  }

  try {
    const current = readLockInfoNoFollow(lockPath);
    if (current.status === 'missing') return true;
    const sameIdentity =
      current.status === initial.status &&
      current.raw === initial.raw &&
      current.mtimeMs === initial.mtimeMs &&
      current.size === initial.size &&
      (IS_WIN || current.ino === initial.ino);
    if (!sameIdentity) return false;
    try {
      fs.unlinkSync(lockPath);
      return true;
    } catch (err) {
      return err?.code === 'ENOENT';
    }
  } finally {
    try { fs.closeSync(guardFd); } catch { /* ignore guard fd close */ }
    if (verifyRemoteFileLockOwner(reclaimPath, reclaimToken, guardIno)) {
      try { fs.unlinkSync(reclaimPath); } catch { /* reclaim guard already removed */ }
    }
  }
}

/**
 * Verify that `lockPath` still exists as a regular file owned by `token` (and matching `expectedIno` on POSIX).
 *
 * @param {string} lockPath
 * @param {string} token
 * @param {number | null} [expectedIno]
 * @returns {boolean}
 */
export function verifyRemoteFileLockOwner(lockPath, token, expectedIno = null) {
  const info = readLockInfoNoFollow(lockPath);
  if (info.status !== 'ok' || info.owner?.token !== token) return false;
  if (!IS_WIN && expectedIno !== null && info.ino !== expectedIno) return false;
  return true;
}

/**
 * Acquire an exclusive `wx` lockfile with stale lock cleanup, heartbeat renewal, and ownership verification.
 *
 * @template T
 * @param {string} lockPath
 * @param {(lockHandle: { lockPath: string, token: string, verifyOwnership: () => boolean }) => Promise<T>} fn
 * @param {string} [label]
 * @param {{ signal?: AbortSignal | null }} [lockOpts]
 * @returns {Promise<T>}
 */
export async function withRemoteFileLock(lockPath, fn, label = 'remote', lockOpts = {}) {
  const signal = lockOpts?.signal || null;
  if (signal?.aborted) {
    throw Object.assign(new Error(`${label} aborted while waiting for lock`), { code: 'EABORTED' });
  }
  const startMs = Date.now();
  const token = crypto.randomBytes(8).toString('hex');
  const isPidAlive = (/** @type {number} */ pid) => {
    if (!Number.isInteger(pid) || pid <= 0) return false;
    try {
      process.kill(pid, 0);
      return true;
    } catch (err) {
      return err?.code === 'EPERM';
    }
  };
  let fd = null;
  /** @type {number | null} */
  let fdIno = null;
  let sharingRetries = 0;
  while (fd === null) {
    if (signal?.aborted) {
      throw Object.assign(new Error(`${label} aborted while waiting for lock`), { code: 'EABORTED' });
    }
    let openedFd = null;
    /** @type {number | null} */
    let openedIno = null;
    try {
      openedFd = fs.openSync(lockPath, 'wx', 0o600);
      openedIno = !IS_WIN ? fs.fstatSync(openedFd).ino : null;
      fs.writeFileSync(openedFd, JSON.stringify({ pid: process.pid, token, createdAt: Date.now() }) + '\n', 'utf8');
    } catch (err) {
      if (openedFd !== null) {
        const cur = readLockInfoNoFollow(lockPath);
        const stillOurs = cur.owner?.token === token || (openedIno !== null && cur.ino === openedIno);
        try { fs.closeSync(openedFd); } catch { /* ignore fd close after failed lock write */ }
        if (stillOurs) {
          try { fs.unlinkSync(lockPath); } catch { /* ignore unlink after failed lock write */ }
        }
        throw err;
      }
      if (err?.code === 'EEXIST') {
        if (tryReclaimStaleRemoteLock(lockPath, isPidAlive)) continue;
      } else {
        // Windows can deny exclusive creation while a previous lock is pending deletion.
        // Retry the open for up to 12 waits (300 ms). Never reclaim on a sharing error.
        if (process.platform !== 'win32' || !['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || sharingRetries >= 12) throw err;
        sharingRetries++;
      }
      if (Date.now() - startMs > 10_000) {
        throw Object.assign(new Error(`Timed out waiting for ${label} lock "${lockPath}"`), { code: 'ELOCKED' });
      }
      await new Promise((r) => setTimeout(r, 25));
      continue;
    }
    if (!verifyRemoteFileLockOwner(lockPath, token, openedIno)) {
      try { fs.closeSync(openedFd); } catch { /* ignore fd close after lost pre-entry ownership */ }
      if (Date.now() - startMs > 10_000) {
        throw Object.assign(new Error(`Timed out waiting for ${label} lock "${lockPath}"`), { code: 'ELOCKED' });
      }
      await new Promise((r) => setTimeout(r, 25));
      continue;
    }
    fd = openedFd;
    fdIno = openedIno;
  }
  const verifyOwnership = () => verifyRemoteFileLockOwner(lockPath, token, fdIno);
  const heartbeat = setInterval(() => {
    try {
      if (verifyOwnership()) {
        const now = new Date();
        fs.futimesSync(fd, now, now);
      }
    } catch {
      // Lock file gone or unreadable; outer holder finishes and cleans up.
    }
  }, 30_000);
  if (typeof heartbeat.unref === 'function') heartbeat.unref();
  try {
    return await fn({ lockPath, token, verifyOwnership });
  } finally {
    clearInterval(heartbeat);
    try { fs.closeSync(fd); } catch { /* ignore fd close during cleanup */ }
    if (verifyOwnership()) {
      try { fs.unlinkSync(lockPath); } catch { /* lock already released */ }
    }
  }
}
