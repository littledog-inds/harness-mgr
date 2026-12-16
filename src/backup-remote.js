// @ts-check
// Pluggable offsite backup remote registry, strict key/name validation, and adapter factory (#648).
// Supports `dir` (local/cloud-synced), `git` (per-machine branches), and opt-in `rclone` remotes.

import fs from 'node:fs';
import path from 'node:path';
import { getBackupStoreDir, resolveBackupConfigDir } from './backup.js';
import { getBackupKeysDir } from './backup-crypto.js';
import { createDirRemoteAdapter } from './backup-remote-dir.js';
import { createGitRemoteAdapter } from './backup-remote-git.js';
import { createRcloneRemoteAdapter } from './backup-remote-rclone.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { isOfflineMode } from './net.js';

export const REMOTE_TYPES = Object.freeze(['dir', 'git', 'rclone']);
export const DEFAULT_GC_GRACE_DAYS = 7;

const REMOTES_REGISTRY_FILENAME = 'remotes.json';
const REMOTE_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,31}$/i;
const REMOTE_KEY_RE =
  /^(?:meta\.json|blobs\/[a-f0-9]{64}\.(?:enc|txt)|machines\/[a-zA-Z0-9][a-zA-Z0-9._-]{2,63}\/snapshots\/[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12}\.(?:enc|json)|gc\/orphans\.(?:enc|json))$/;

/**
 * Validate a remote name strictly (safe identifier, no traversal or reserved names).
 *
 * @param {unknown} rawName
 * @returns {string}
 */
export function validateRemoteName(rawName) {
  const name = typeof rawName === 'string' ? rawName.trim() : '';
  if (!REMOTE_NAME_RE.test(name) || name === '.' || name === '..' || name.includes('..')) {
    throw Object.assign(
      new Error(`Invalid remote name "${String(rawName ?? '')}" (use 1-32 alphanumeric, '.', '_', or '-' characters)`),
      { code: 'EINVAL' }
    );
  }
  return name;
}

/**
 * Validate a remote object key strictly against the canonical offsite layout.
 * Prevents path traversal across all adapters (`meta.json`, `blobs/*`, `machines/<id>/snapshots/*`, `gc/orphans.*`).
 *
 * @param {unknown} rawKey
 * @returns {string}
 */
export function validateRemoteKey(rawKey) {
  if (typeof rawKey !== 'string' || !REMOTE_KEY_RE.test(rawKey)) {
    throw Object.assign(new Error(`Invalid offsite remote key "${String(rawKey ?? '')}"`), { code: 'EINVAL' });
  }
  return rawKey;
}

/**
 * Resolve `<storeDir>/remotes.json` path.
 *
 * @param {Record<string, any>} [opts]
 * @returns {string}
 */
export function getRemotesRegistryPath(opts = {}) {
  return path.join(getBackupStoreDir(opts), REMOTES_REGISTRY_FILENAME);
}

/**
 * Load persisted offsite remotes registry from `<storeDir>/remotes.json` without following symlinks.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: true, registry: { version: number, remotes: Record<string, any> }, path: string } | { ok: false, code: string, error: string }}
 */
export function loadRemotesRegistry(opts = {}) {
  const regPath = getRemotesRegistryPath(opts);
  const read = readRegularFileNoFollowSafe(regPath, { maxBytes: 1024 * 1024 });
  if (read.status === 'missing') {
    return { ok: true, registry: { version: 1, remotes: {} }, path: regPath };
  }
  if (read.status !== 'ok') {
    return { ok: false, code: 'EIO', error: `Cannot read backup remotes registry "${regPath}" (${read.status})` };
  }
  try {
    const parsed = JSON.parse(read.raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || typeof parsed.remotes !== 'object' || !parsed.remotes) {
      return { ok: false, code: 'ECORRUPT', error: 'Backup remotes registry is malformed' };
    }
    return { ok: true, registry: { version: Number(parsed.version) || 1, remotes: { ...parsed.remotes } }, path: regPath };
  } catch {
    return { ok: false, code: 'ECORRUPT', error: 'Backup remotes registry contains invalid JSON' };
  }
}

/**
 * Atomically persist `<storeDir>/remotes.json` with `0600` permissions (never stores passphrases or raw keys).
 *
 * @param {{ version: number, remotes: Record<string, any> }} registry
 * @param {Record<string, any>} [opts]
 * @feature backup-store
 * @boundary Persists configured offsite remote definitions atomically with 0600 permissions without storing passphrases or raw key bytes.
 */
export function saveRemotesRegistry(registry, opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  fs.mkdirSync(storeDir, { recursive: true, mode: 0o700 });
  const dirStat = fs.lstatSync(storeDir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw Object.assign(new Error(`Backup store "${storeDir}" must be a non-symlink directory`), { code: 'EACCES' });
  }
  const regPath = path.join(storeDir, REMOTES_REGISTRY_FILENAME);
  writeFileAtomic(regPath, JSON.stringify(registry, null, 2) + '\n', {
    mode: 0o600,
    mkdir: false,
    tmpPrefix: '.hm-remotes',
  });
}

/**
 * Instantiate an offsite adapter (`dir`, `git`, or `rclone`) implementing `list`, `get`, `put`, `del`, `check`.
 *
 * @param {{ name?: string, type: string, target: string, sharedLock?: boolean, rclonePath?: string | null }} remoteConfig
 * @param {Record<string, any>} [opts]
 */
export function createRemoteAdapter(remoteConfig, opts = {}) {
  const storeDir = getBackupStoreDir(opts);
  const keysDir = getBackupKeysDir({ ...opts, configDir: opts.configDir ?? resolveBackupConfigDir(opts) });
  const offline = isOfflineMode({ offline: opts.offline });
  const signal = opts.signal || null;
  if (remoteConfig.type === 'dir') {
    return createDirRemoteAdapter(
      { target: remoteConfig.target, sharedLock: Boolean(remoteConfig.sharedLock || opts.sharedLock), validateKey: validateRemoteKey },
      { storeDir, keysDir, sharedLock: Boolean(remoteConfig.sharedLock || opts.sharedLock), signal }
    );
  }
  if (remoteConfig.type === 'git') {
    return createGitRemoteAdapter(
      { name: remoteConfig.name, target: remoteConfig.target, validateKey: validateRemoteKey },
      { storeDir, machineId: opts.machineId, gitPath: opts.gitPath, ghPath: opts.ghPath, offline, signal, persist: opts.persist }
    );
  }
  if (remoteConfig.type === 'rclone') {
    const explicitRclonePath = typeof opts.rclonePath === 'string' && opts.rclonePath.trim() ? opts.rclonePath.trim() : remoteConfig.rclonePath;
    return createRcloneRemoteAdapter(
      { target: remoteConfig.target, rclonePath: explicitRclonePath, validateKey: validateRemoteKey },
      { execFn: opts.rcloneExecFn, timeoutMs: opts.timeoutMs, offline, signal }
    );
  }
  throw Object.assign(new Error(`Unsupported remote type "${String(remoteConfig.type)}"`), { code: 'EINVAL' });
}

/**
 * Iterate over remote keys in bounded pages, preferring incremental `adapter.listPages` when supported.
 *
 * @param {any} adapter
 * @param {string} prefix
 * @param {(batch: string[]) => any} onPage
 * @param {{ pageSize?: number, ownOnly?: boolean }} [opts]
 */
export async function forEachRemoteKeyPage(adapter, prefix, onPage, opts = {}) {
  const pageSize = Math.max(1, Number(opts.pageSize) || 500);
  if (!opts.ownOnly && typeof adapter?.listPages === 'function') {
    await adapter.listPages(prefix, onPage, { pageSize });
    return;
  }
  const all = opts.ownOnly && typeof adapter?.listOwn === 'function' ? await adapter.listOwn(prefix) : await adapter.list(prefix);
  if (!Array.isArray(all) || all.length === 0) return;
  for (let i = 0; i < all.length; i += pageSize) {
    const keepGoing = await onPage(all.slice(i, i + pageSize));
    if (keepGoing === false) return;
  }
}
