// @ts-check
// Offsite backup remote auth resolution & metadata helpers (#648).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import {
  MAX_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  ensureDefaultBackupStoreMigrated,
  getBackupStoreDir,
  hasExplicitBackupStoreOverride,
  readAndVerifyBlob,
  resolveBackupConfigDir,
  validateManifestEntry,
} from './backup.js';
import {
  DEFAULT_SCRYPT_PARAMS,
  OBJ_KIND_BLOB,
  OBJ_KIND_MANIFEST,
  computeKeyCheck,
  computeRemoteBlobName,
  decryptEnvelope,
  deriveMasterKeyFromPassphrase,
  formatRecoveryKit,
  generateMasterKey,
  getBackupKeysDir,
  normalizeScryptParams,
  parseRecoveryKey,
  readKeyfile,
  redactAndVerifyPlaintextEntry,
  verifyKeyCheck,
  verifyPlaintextManifestSafe,
  writeKeyfileAtomic,
} from './backup-crypto.js';
import { tildeHomePath } from './backup-export-helpers.js';
import { isSupportedBackupSchema, withRemoteFileLock } from './backup-manifest-v2.js';
import { getRemotesRegistryPath, loadRemotesRegistry, saveRemotesRegistry, validateRemoteName } from './backup-remote.js';
import { canonicalizeProspectivePath } from './backup-remote-dir.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { IS_WIN } from './platform.js';

export const SNAPSHOT_KEY_RE =
  /^machines\/([a-zA-Z0-9][a-zA-Z0-9._-]{2,63})\/snapshots\/([0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12})\.(enc|json)$/;
export const SHA256_RE = /^[a-f0-9]{64}$/;
export const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Guard remote state mutations against creating an empty canonical backup store while a legacy migration is locked/pending.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: boolean, code?: string, error?: string }}
 */
export function ensureRemoteStoreMigrated(opts = {}) {
  return ensureDefaultBackupStoreMigrated(getBackupStoreDir(opts), {
    hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
  });
}

/**
 * Resolve a configured remote entry by name (or auto-select when exactly one remote is configured).
 *
 * @param {string | null | undefined} remoteName
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function resolveConfiguredRemote(remoteName, opts = {}) {
  const regRes = loadRemotesRegistry(opts);
  if (!regRes.ok) return regRes;
  const entries = Object.values(regRes.registry.remotes);
  if (typeof remoteName === 'string' && remoteName.trim()) {
    let clean;
    try {
      clean = validateRemoteName(remoteName);
    } catch (err) {
      return { ok: false, code: 'EINVAL', error: err.message };
    }
    const found = regRes.registry.remotes[clean];
    if (!found) {
      return { ok: false, code: 'ENOENT', error: `Offsite remote "${clean}" is not configured` };
    }
    return { ok: true, remote: found, registry: regRes.registry };
  }
  if (entries.length === 0) {
    return { ok: false, code: 'ENOENT', error: 'No offsite backup remotes configured (run `hm backup remote add <name> <type> <target>`)' };
  }
  if (entries.length > 1) {
    const names = entries.map((r) => r.name).sort().join(', ');
    return { ok: false, code: 'EAMBIGUOUS', error: `Multiple offsite remotes configured (${names}); specify [remote] explicitly` };
  }
  return { ok: true, remote: entries[0], registry: regRes.registry };
}

/** @param {Record<string, any>} [opts] */
export function readPassphraseFromOpts(opts = {}) {
  if (typeof opts.passphrase === 'string' && opts.passphrase.length > 0) {
    return { ok: true, passphrase: opts.passphrase };
  }
  if (typeof opts.passphraseFile === 'string' && opts.passphraseFile.trim()) {
    const read = /** @type {any} */ (readRegularFileNoFollowSafe(path.resolve(opts.passphraseFile.trim()), { maxBytes: 4096 }));
    if (read.status !== 'ok') {
      return { ok: false, code: 'ENOENT', error: `Cannot read passphrase file "${opts.passphraseFile}" (${read.status})` };
    }
    if (read.truncated) {
      return { ok: false, code: 'EFBIG', error: `Passphrase file "${opts.passphraseFile}" exceeds maximum size (4096 bytes)` };
    }
    const val = read.raw.replace(/\r?\n$/, '');
    if (!val) return { ok: false, code: 'EINVAL', error: `Passphrase file "${opts.passphraseFile}" is empty` };
    return { ok: true, passphrase: val };
  }
  if (typeof process.env.HM_BACKUP_PASSPHRASE === 'string' && process.env.HM_BACKUP_PASSPHRASE.length > 0) {
    return { ok: true, passphrase: process.env.HM_BACKUP_PASSPHRASE };
  }
  return { ok: true, passphrase: null };
}

/** @param {Record<string, any>} [opts] */
export function readRecoveryKeyFromOpts(opts = {}) {
  if (typeof opts.recoveryKey === 'string' && opts.recoveryKey.trim()) {
    return parseRecoveryKey(opts.recoveryKey);
  }
  if (typeof opts.recoveryKeyFile === 'string' && opts.recoveryKeyFile.trim()) {
    const read = /** @type {any} */ (readRegularFileNoFollowSafe(path.resolve(opts.recoveryKeyFile.trim()), { maxBytes: 4096 }));
    if (read.status !== 'ok') {
      return { ok: false, error: `Cannot read recovery key file "${opts.recoveryKeyFile}" (${read.status})` };
    }
    if (read.truncated) {
      return { ok: false, error: `Recovery key file "${opts.recoveryKeyFile}" exceeds maximum size (4096 bytes)` };
    }
    return parseRecoveryKey(read.raw);
  }
  return null;
}

/** @param {any} adapter */
export async function readRemoteMetaJson(adapter) {
  const raw = await adapter.get('meta.json');
  if (!raw) return { ok: true, meta: null };
  try {
    const parsed = JSON.parse(raw.toString('utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { ok: false, code: 'ECORRUPT', error: 'Remote meta.json is malformed' };
    }
    return { ok: true, meta: parsed };
  } catch {
    return { ok: false, code: 'ECORRUPT', error: 'Remote meta.json contains invalid JSON' };
  }
}

/**
 * Resolve and verify encryption key material for a remote against its `meta.json` (or initialize new metadata).
 *
 * @param {any} remoteConfig
 * @param {any | null} meta
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function resolveRemoteAuth(remoteConfig, meta, opts = {}) {
  const wantPlaintext = meta ? meta.encryption === 'plaintext' : remoteConfig.encryption === 'plaintext';
  if (wantPlaintext) {
    if (remoteConfig.type !== 'git') {
      return { ok: false, code: 'EINVAL', error: '--plaintext mode is only permitted for git remotes' };
    }
    if (remoteConfig.encryption !== 'plaintext' && meta) {
      return { ok: false, code: 'EBADKEY', error: 'Remote is plaintext, but local config expects encryption' };
    }
    const outMeta = meta || {
      version: 2,
      encryption: 'plaintext',
      remoteId: crypto.randomUUID(),
      createdAt: new Date().toISOString(),
    };
    return { ok: true, mode: 'plaintext', masterKey: null, meta: outMeta, createdMeta: !meta };
  }

  if (remoteConfig.encryption === 'plaintext' && meta && meta.encryption !== 'plaintext') {
    return { ok: false, code: 'EBADKEY', error: 'Remote is encrypted, but local config expects plaintext' };
  }

  const passRes = readPassphraseFromOpts(opts);
  if (!passRes.ok) return { ok: false, code: /** @type {any} */ (passRes).code, error: /** @type {any} */ (passRes).error };

  if (meta) {
    if (remoteConfig.kdf && meta.kdf && remoteConfig.kdf !== meta.kdf) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Remote "${remoteConfig.name}" is registered with KDF "${remoteConfig.kdf}", which conflicts with remote metadata KDF "${meta.kdf}". Reconnect with \`hm backup remote connect --force\`.`,
      };
    }
    if (typeof meta.remoteSalt !== 'string' || !/^[0-9a-f]{32,}$/i.test(meta.remoteSalt)) {
      return { ok: false, code: 'ECORRUPT', error: 'Remote meta.json is missing a valid remoteSalt' };
    }
    const saltBuf = Buffer.from(meta.remoteSalt, 'hex');
    /** @type {Buffer | null} */
    let masterKey = null;
    if (meta.kdf === 'scrypt') {
      if (!passRes.passphrase) {
        return { ok: false, code: 'EBADKEY', error: 'Passphrase required for scrypt-encrypted remote (pass --passphrase-file or HM_BACKUP_PASSPHRASE)' };
      }
      try {
        masterKey = deriveMasterKeyFromPassphrase(passRes.passphrase, saltBuf, normalizeScryptParams(meta.scryptParams));
      } catch (err) {
        return { ok: false, code: 'ECORRUPT', error: err.message };
      }
    } else if (meta.kdf === 'keyfile') {
      const recRes = /** @type {any} */ (readRecoveryKeyFromOpts(opts));
      if (recRes) {
        if (!recRes.ok) return { ok: false, code: 'EBADKEY', error: recRes.error };
        if (remoteConfig.keyFilePath) {
          const cfgRead = /** @type {any} */ (readKeyfile(remoteConfig.keyFilePath));
          const sameKey =
            cfgRead.ok &&
            cfgRead.key.length === recRes.key.length &&
            crypto.timingSafeEqual(cfgRead.key, recRes.key);
          if (!sameKey) {
            return {
              ok: false,
              code: 'ECONFLICT',
              error: `Remote "${remoteConfig.name}" is already registered with a different keyfile ("${remoteConfig.keyFilePath}") than the supplied recovery key. Reconnect with \`hm backup remote connect --force\` to update it.`,
            };
          }
        }
        masterKey = recRes.key;
      } else {
        const requestedKeyPath = typeof opts.keyFile === 'string' && opts.keyFile.trim() ? path.resolve(opts.keyFile.trim()) : null;
        const conflict = checkConfiguredKeyFileConflict(remoteConfig, requestedKeyPath);
        if (conflict) return conflict;
        const keyPath = requestedKeyPath || remoteConfig.keyFilePath;
        if (!keyPath) {
          return { ok: false, code: 'EBADKEY', error: 'Keyfile or recovery key required for encrypted remote (pass --key-file or --recovery-key-file)' };
        }
        const kf = /** @type {any} */ (readKeyfile(keyPath));
        if (!kf.ok) return kf;
        masterKey = kf.key;
      }
    } else {
      return { ok: false, code: 'ECORRUPT', error: `Unsupported remote KDF "${String(meta.kdf)}"` };
    }

    if (!verifyKeyCheck(masterKey, saltBuf, meta.keyCheck)) {
      return { ok: false, code: 'EBADKEY', error: 'Wrong encryption key or passphrase for remote' };
    }
    return { ok: true, mode: 'encrypted', masterKey, meta, createdMeta: false };
  }

  if (remoteConfig.kdf === 'scrypt' && !passRes.passphrase) {
    return {
      ok: false,
      code: 'EBADKEY',
      error: `Remote "${remoteConfig.name}" is configured with scrypt passphrase encryption; pass --passphrase-file or set HM_BACKUP_PASSPHRASE before initializing metadata.`,
    };
  }

  const saltBuf = crypto.randomBytes(16);
  if (passRes.passphrase) {
    if (remoteConfig.kdf === 'keyfile') {
      return {
        ok: false,
        code: 'EBADKEY',
        error: `Remote "${remoteConfig.name}" is configured with keyfile encryption, not passphrase scrypt.`,
      };
    }
    const scryptParams = DEFAULT_SCRYPT_PARAMS;
    const masterKey = deriveMasterKeyFromPassphrase(passRes.passphrase, saltBuf, scryptParams);
    const newMeta = {
      version: 2,
      encryption: 'aes-256-gcm',
      kdf: 'scrypt',
      remoteSalt: saltBuf.toString('hex'),
      scryptParams: { N: scryptParams.N, r: scryptParams.r, p: scryptParams.p },
      keyCheck: computeKeyCheck(masterKey, saltBuf),
      createdAt: new Date().toISOString(),
    };
    return { ok: true, mode: 'encrypted', masterKey, meta: newMeta, createdMeta: true };
  }

  const defaultKeyPath = path.join(getBackupKeysDir({ ...opts, configDir: opts.configDir ?? resolveBackupConfigDir(opts) }), `${remoteConfig.name}.key`);
  const configuredKeyPath = remoteConfig.keyFilePath ? path.resolve(String(remoteConfig.keyFilePath).trim()) : null;
  const requestedKeyPath = typeof opts.keyFile === 'string' && opts.keyFile.trim() ? path.resolve(opts.keyFile.trim()) : null;
  const conflict = checkConfiguredKeyFileConflict(remoteConfig, requestedKeyPath);
  if (conflict) return conflict;
  const keyFilePath = requestedKeyPath || configuredKeyPath || defaultKeyPath;
  if (remoteConfig.type === 'dir') {
    const kfGuard = validateKeyFileOutsideDirRemote(keyFilePath, remoteConfig.target);
    if (!kfGuard.ok) return kfGuard;
  }
  let masterKey;
  let recoveryKit;
  const existing = /** @type {any} */ (readKeyfile(keyFilePath));
  if (existing.ok) {
    masterKey = existing.key;
  } else if (existing.code === 'ENOENT') {
    masterKey = generateMasterKey();
    writeKeyfileAtomic(keyFilePath, masterKey, { exclusive: true });
    recoveryKit = formatRecoveryKit({ remoteName: remoteConfig.name, masterKey });
  } else {
    return existing;
  }
  const newMeta = {
    version: 2,
    encryption: 'aes-256-gcm',
    kdf: 'keyfile',
    remoteSalt: saltBuf.toString('hex'),
    keyCheck: computeKeyCheck(masterKey, saltBuf),
    createdAt: new Date().toISOString(),
  };
  return { ok: true, mode: 'encrypted', masterKey, meta: newMeta, createdMeta: true, keyFilePath, recoveryKit };
}

/**
 * Compute a deterministic fingerprint for a remote's metadata generation.
 *
 * @param {Record<string, any>} remote
 * @param {Record<string, any> | null | undefined} meta
 * @returns {string}
 */
export function computeRemoteMetaFingerprint(remote, meta) {
  if (meta?.remoteSalt) return String(meta.remoteSalt);
  const enc = String(meta?.encryption || remote?.encryption || 'unknown');
  if (meta?.remoteId) return `${enc}:${String(meta.remoteId)}`;
  if (meta?.createdAt) return `${enc}:${String(meta.createdAt)}`;
  return enc;
}

/**
 * Compute a target- and metadata-bound cache directory slug so replaced remotes never share caches.
 *
 * @param {Record<string, any>} remote
 * @param {Record<string, any> | null | undefined} meta
 * @returns {string}
 */
export function computePulledRemoteCacheId(remote, meta) {
  const metaSig = computeRemoteMetaFingerprint(remote, meta);
  const digest = crypto
    .createHash('sha256')
    .update(`${remote.name}|${remote.type}|${remote.target}|${metaSig}`)
    .digest('hex')
    .slice(0, 12);
  return `${remote.name}-${digest}`;
}

/**
 * Persist the active remote metadata fingerprint under the registry lock so reinitialized
 * remotes ignore stale pulled cache generations on later `--rebase` lookups without
 * letting stale in-flight operations overwrite a replaced or newer registry entry.
 *
 * @param {string | Record<string, any>} remoteOrName
 * @param {string} metaFingerprint
 * @param {Record<string, any>} [opts]
 * @param {Record<string, any> | null} [extraFields]
 * @returns {Promise<{ ok: boolean, code?: string, error?: string, alreadyPersisted?: boolean, metaFingerprint?: string }>}
 */
export async function recordRemoteMetaFingerprint(remoteOrName, metaFingerprint, opts = {}, extraFields = null) {
  const remoteName = typeof remoteOrName === 'string' ? remoteOrName : remoteOrName?.name;
  const expectedRemote = typeof remoteOrName === 'object' && remoteOrName ? remoteOrName : null;
  if (!remoteName || !metaFingerprint) {
    return { ok: false, code: 'EINVAL', error: 'Remote name and metadata fingerprint are required' };
  }
  const regLockPath = `${getRemotesRegistryPath(opts)}.lock`;
  try {
    fs.mkdirSync(path.dirname(regLockPath), { recursive: true, mode: 0o700 });
    return await withRemoteFileLock(regLockPath, async () => {
      const regRes = /** @type {any} */ (loadRemotesRegistry(opts));
      if (!regRes.ok) {
        return { ok: false, code: regRes.code || 'EIO', error: regRes.error || 'Failed to read remotes registry' };
      }
      const entry = regRes.registry.remotes[remoteName];
      if (!entry) {
        return { ok: false, code: 'ENOENT', error: `Offsite remote "${remoteName}" is no longer registered` };
      }
      if (expectedRemote) {
        const sameIdentity =
          entry.type === expectedRemote.type &&
          entry.target === expectedRemote.target &&
          entry.encryption === expectedRemote.encryption &&
          (entry.createdAt || null) === (expectedRemote.createdAt || null) &&
          (entry.registrationId || null) === (expectedRemote.registrationId || null);
        if (!sameIdentity) {
          return { ok: false, code: 'ECONFLICT', error: `Offsite remote "${remoteName}" registration changed concurrently` };
        }
        if ((entry.metaFingerprint || null) !== (expectedRemote.metaFingerprint || null)) {
          if (entry.metaFingerprint === metaFingerprint) {
            return { ok: true, alreadyPersisted: true };
          }
          return { ok: false, code: 'ECONFLICT', error: `Offsite remote "${remoteName}" metadata fingerprint changed concurrently` };
        }
      }
      const patch = extraFields && typeof extraFields === 'object'
        ? Object.fromEntries(Object.entries(extraFields).filter(([, v]) => v !== undefined && v !== null))
        : {};
      const patchNeeded = Object.entries(patch).some(([k, v]) => entry[k] !== v);
      if (entry.metaFingerprint === metaFingerprint && !patchNeeded) {
        return { ok: true, alreadyPersisted: true };
      }
      regRes.registry.remotes[remoteName] = { ...entry, ...patch, metaFingerprint };
      saveRemotesRegistry(regRes.registry, opts);
      return { ok: true, metaFingerprint };
    }, 'remotes registry');
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

/**
 * Verify an existing remote blob decrypts and matches expected uncompressed SHA-256 before deduplicating.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {string} key
 * @param {string} expectedSha
 * @param {string} [remoteBlobName]
 * @returns {Promise<boolean>}
 */
export async function isRemoteBlobHealthy(adapter, auth, key, expectedSha, remoteBlobName = '') {
  const verify = (/** @type {Buffer} */ raw) => {
    try {
      if (!raw || (auth.mode === 'encrypted' && raw.length === 0)) return false;
      if (auth.mode === 'plaintext') {
        return crypto.createHash('sha256').update(raw).digest('hex') === expectedSha;
      }
      const dec = /** @type {any} */ (decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_BLOB, `blob:${remoteBlobName}`, raw));
      if (!dec.ok) return false;
      const plain = zlib.gunzipSync(dec.plaintext, { maxOutputLength: MAX_FILE_BYTES + 1 });
      return crypto.createHash('sha256').update(plain).digest('hex') === expectedSha;
    } catch {
      return false;
    }
  };
  try {
    const raw = await adapter.get(key, { verify });
    return Boolean(raw && verify(raw));
  } catch {
    return false;
  }
}

/** @param {unknown} a @param {unknown} b @returns {boolean} */
function jsonDeepEqual(a, b) {
  if (Object.is(a, b)) return true;
  if (!a || !b || typeof a !== 'object' || typeof b !== 'object') return false;
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((v, i) => jsonDeepEqual(v, b[i]));
  }
  const keysA = Object.keys(a);
  const keysB = Object.keys(b);
  if (keysA.length !== keysB.length) return false;
  return keysA.every((k) => Object.hasOwn(b, k) && jsonDeepEqual(/** @type {any} */ (a)[k], /** @type {any} */ (b)[k]));
}

/**
 * Verify an existing remote manifest (encrypted or plaintext) is intact and matches the local snapshot
 * before skipping upload during `push`.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {string} snapKey
 * @param {string} machineId
 * @param {string} snapId
 * @param {Record<string, any>} expectedSnap
 * @returns {Promise<boolean>}
 */
export async function isRemoteManifestHealthy(adapter, auth, snapKey, machineId, snapId, expectedSnap) {
  let expectedNormalized = null;
  try {
    expectedNormalized = expectedSnap && typeof expectedSnap === 'object' ? JSON.parse(JSON.stringify(expectedSnap)) : null;
  } catch {
    expectedNormalized = null;
  }
  if (!expectedNormalized || typeof expectedNormalized !== 'object' || Array.isArray(expectedNormalized)) {
    return false;
  }
  const verify = (/** @type {Buffer} */ raw) => {
    try {
      if (!raw || (auth.mode === 'encrypted' && raw.length === 0)) return false;
      let plainBuf = raw;
      if (auth.mode === 'encrypted') {
        const dec = /** @type {any} */ (decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_MANIFEST, `manifest:${machineId}:${snapId}`, raw));
        if (!dec.ok) return false;
        plainBuf = dec.plaintext;
      }
      if (plainBuf.length > MAX_MANIFEST_BYTES) return false;
      const parsed = JSON.parse(plainBuf.toString('utf8'));
      if (!parsed || !isSupportedBackupSchema(parsed.schema) || parsed.id !== snapId || !Array.isArray(parsed.entries)) {
        return false;
      }
      const entriesToValidate =
        auth.mode === 'plaintext'
          ? normalizePlaintextManifestForLocal(parsed, os.homedir()).entries
          : parsed.entries;
      if (!Array.isArray(entriesToValidate) || !entriesToValidate.every(validateManifestEntry)) return false;
      return jsonDeepEqual(parsed, expectedNormalized);
    } catch {
      return false;
    }
  };
  try {
    const raw = await adapter.get(snapKey, { verify });
    return Boolean(raw && verify(raw));
  } catch {
    return false;
  }
}

/** @param {any} scope @param {(p: string) => any} transform */
function transformDiscoveryScopePaths(scope, transform) {
  if (!scope || typeof scope !== 'object' || Array.isArray(scope)) return scope;
  const out = { ...scope };
  for (const field of ['homeDir', 'configDir', 'xdgConfigHome', 'codexHome', 'appData', 'localAppData', 'documentsDir', 'oneDriveDir']) {
    if (typeof out[field] === 'string' && out[field]) {
      out[field] = transform(out[field]);
    }
  }
  if (Array.isArray(out.incompleteRoots)) {
    out.incompleteRoots = out.incompleteRoots.map((/** @type {unknown} */ r) => (typeof r === 'string' && r ? transform(r) : r));
  }
  return out;
}

/**
 * Redact and secret-check a single plaintext file entry on demand without retaining its buffer across snapshots.
 *
 * @param {string} storeDir
 * @param {any} entry
 * @param {string} homeDir
 * @param {string | null} [expectedRemoteSha]
 * @returns {Record<string, any>}
 */
export function prepareSinglePlaintextBlob(storeDir, entry, homeDir, expectedRemoteSha = null) {
  const blob = readAndVerifyBlob(storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: true });
  if (!blob.ok) {
    return { ok: false, code: 'ECORRUPT', error: `Cannot push blob for "${entry.path}": ${blob.error}` };
  }
  const red = redactAndVerifyPlaintextEntry(blob.buffer, entry.path, entry.category || null, { homeDir });
  if (!red.ok) return red;
  if (red.buffer.length > MAX_FILE_BYTES) {
    return { ok: false, code: 'EFBIG', error: `Prepared plaintext entry "${entry.path}" exceeds maximum file size (${MAX_FILE_BYTES} bytes)` };
  }
  const remoteBlobSha = crypto.createHash('sha256').update(red.buffer).digest('hex');
  if (expectedRemoteSha && remoteBlobSha !== expectedRemoteSha) {
    return { ok: false, code: 'ECORRUPT', error: `Redacted blob SHA-256 changed unexpectedly for "${entry.path}"` };
  }
  return { ok: true, remoteBlobSha, buffer: red.buffer };
}

/**
 * Validate and redact a snapshot manifest for `--plaintext` Git push without retaining file buffers in memory.
 *
 * @param {any} snapshot
 * @param {string} storeDir
 * @param {string} homeDir
 * @param {Map<string, string>} [verifiedBlobShas]
 * @returns {Record<string, any>}
 */
export function preparePlaintextSnapshotPreflight(snapshot, storeDir, homeDir, verifiedBlobShas = new Map()) {
  const safeEntries = [];
  const fileEntries = [];

  for (const entry of snapshot.entries || []) {
    if (entry.kind !== 'file') {
      safeEntries.push({
        ...entry,
        path: tildeHomePath(entry.path, homeDir),
        ...(entry.symlinkTarget ? { symlinkTarget: tildeHomePath(entry.symlinkTarget, homeDir) } : {}),
        ...(entry.resolvedTarget ? { resolvedTarget: tildeHomePath(entry.resolvedTarget, homeDir) } : {}),
        ...(entry.physicalParent ? { physicalParent: tildeHomePath(entry.physicalParent, homeDir) } : {}),
      });
      continue;
    }
    const cacheKey = `${entry.sha256}:${entry.category || ''}:${tildeHomePath(entry.path, homeDir)}`;
    let remoteBlobSha = verifiedBlobShas.get(cacheKey) || null;
    if (!remoteBlobSha) {
      const prep = prepareSinglePlaintextBlob(storeDir, entry, homeDir);
      if (!prep.ok) return prep;
      remoteBlobSha = prep.remoteBlobSha;
      verifiedBlobShas.set(cacheKey, /** @type {string} */ (remoteBlobSha));
    }
    fileEntries.push({ entry, remoteBlobSha });
    safeEntries.push({
      ...entry,
      path: tildeHomePath(entry.path, homeDir),
      ...(entry.resolvedTarget ? { resolvedTarget: tildeHomePath(entry.resolvedTarget, homeDir) } : {}),
      remoteBlobSha256: remoteBlobSha,
      redactedPlaintext: true,
    });
  }

  const mapTildePaths = (/** @type {unknown} */ arr) =>
    Array.isArray(arr) ? arr.map((p) => (typeof p === 'string' && p ? tildeHomePath(p, homeDir) : p)) : undefined;
  const sanitizedManifest = {
    ...snapshot,
    projectRoot: snapshot.projectRoot ? tildeHomePath(snapshot.projectRoot, homeDir) : null,
    ...(snapshot.discoveryScope
      ? { discoveryScope: transformDiscoveryScopePaths(snapshot.discoveryScope, (p) => tildeHomePath(p, homeDir)) }
      : {}),
    ...(Array.isArray(snapshot.captureRoots) ? { captureRoots: mapTildePaths(snapshot.captureRoots) } : {}),
    ...(Array.isArray(snapshot.capturedDirs) ? { capturedDirs: mapTildePaths(snapshot.capturedDirs) } : {}),
    ...(Array.isArray(snapshot.incompleteRoots) ? { incompleteRoots: mapTildePaths(snapshot.incompleteRoots) } : {}),
    redactedPlaintext: true,
    entries: safeEntries,
    skipped: (snapshot.skipped || []).map((sk) => ({ ...sk, path: tildeHomePath(sk.path, homeDir) })),
  };
  const verified = verifyPlaintextManifestSafe(sanitizedManifest);
  if (!verified.ok) return verified;
  if (Buffer.byteLength(verified.jsonText, 'utf8') > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      code: 'EFBIG',
      error: `Prepared plaintext manifest "${snapshot.id}" exceeds maximum manifest size (${MAX_MANIFEST_BYTES} bytes)`,
    };
  }

  return { ok: true, manifestText: verified.jsonText, expectedSnap: sanitizedManifest, fileEntries };
}

/**
 * Prepare a sanitized plaintext snapshot and redacted blobs for `--plaintext` Git push (fail-closed).
 *
 * @param {any} snapshot
 * @param {string} storeDir
 * @param {string} homeDir
 * @returns {Record<string, any>}
 */
export function preparePlaintextSnapshotPayload(snapshot, storeDir, homeDir) {
  /** @type {Map<string, Buffer>} */
  const blobsToUpload = new Map();
  const preflight = preparePlaintextSnapshotPreflight(snapshot, storeDir, homeDir);
  if (!preflight.ok) return preflight;
  for (const { entry, remoteBlobSha } of preflight.fileEntries) {
    const key = `blobs/${remoteBlobSha}.txt`;
    if (blobsToUpload.has(key)) continue;
    const prep = prepareSinglePlaintextBlob(storeDir, entry, homeDir, remoteBlobSha);
    if (!prep.ok) return prep;
    blobsToUpload.set(key, prep.buffer);
  }
  return { ok: true, blobsToUpload, manifestText: preflight.manifestText, expectedSnap: preflight.expectedSnap };
}

/** @param {unknown} rawPath @param {string} homeDir */
function expandTildePortablePath(rawPath, homeDir) {
  if (typeof rawPath !== 'string' || !rawPath) return rawPath;
  if (rawPath === '~') return homeDir;
  if (rawPath.startsWith('~/') || rawPath.startsWith('~\\')) {
    return path.join(homeDir, rawPath.slice(2));
  }
  return rawPath;
}

/**
 * Expand `~` prefixes inside a plaintext remote manifest against the local `homeDir`.
 *
 * @param {any} manifest
 * @param {string} homeDir
 * @returns {any}
 */
export function normalizePlaintextManifestForLocal(manifest, homeDir) {
  const scopeNormalized = manifest.discoveryScope
    ? {
        ...transformDiscoveryScopePaths(manifest.discoveryScope, (p) => expandTildePortablePath(p, homeDir)),
        ...(typeof manifest.discoveryScope?.homeDir === 'string' && manifest.discoveryScope.homeDir ? { homeDir } : {}),
      }
    : undefined;
  const expandArr = (/** @type {unknown} */ arr) =>
    Array.isArray(arr) ? arr.map((p) => expandTildePortablePath(p, homeDir)) : undefined;
  return {
    ...manifest,
    ...(manifest.projectRoot ? { projectRoot: expandTildePortablePath(manifest.projectRoot, homeDir) } : {}),
    ...(scopeNormalized ? { discoveryScope: scopeNormalized } : {}),
    ...(Array.isArray(manifest.captureRoots) ? { captureRoots: expandArr(manifest.captureRoots) } : {}),
    ...(Array.isArray(manifest.capturedDirs) ? { capturedDirs: expandArr(manifest.capturedDirs) } : {}),
    ...(Array.isArray(manifest.incompleteRoots) ? { incompleteRoots: expandArr(manifest.incompleteRoots) } : {}),
    entries: (manifest.entries || []).map((/** @type {any} */ entry) => ({
      ...entry,
      path: expandTildePortablePath(entry.path, homeDir),
      ...(entry.symlinkTarget ? { symlinkTarget: expandTildePortablePath(entry.symlinkTarget, homeDir) } : {}),
      ...(entry.resolvedTarget ? { resolvedTarget: expandTildePortablePath(entry.resolvedTarget, homeDir) } : {}),
      ...(entry.physicalParent ? { physicalParent: expandTildePortablePath(entry.physicalParent, homeDir) } : {}),
    })),
    ...(Array.isArray(manifest.skipped)
      ? { skipped: manifest.skipped.map((/** @type {any} */ sk) => ({ ...sk, path: expandTildePortablePath(sk.path, homeDir) })) }
      : {}),
  };
}

/**
 * Download (or reuse local) and SHA-256-verify a single pulled remote blob before publishing its manifest.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {any} entry
 * @param {string} snapId
 * @param {string} storeDir
 * @param {string} pulledRoot
 * @param {string} pulledBlobsDir
 * @param {Buffer | null} saltBuf
 * @returns {Promise<Record<string, any>>}
 * @feature backup-store
 * @boundary Persists active remote metadata fingerprints and downloads, verifies, and caches pulled remote blobs with 0600 atomic writes.
 */
export async function ensureVerifiedPulledBlob(adapter, auth, entry, snapId, storeDir, pulledRoot, pulledBlobsDir, saltBuf) {
  const isPlain = auth.mode === 'plaintext';
  const targetSha = isPlain ? (entry.remoteBlobSha256 || entry.sha256) : entry.sha256;
  const pulledBlobPath = path.join(pulledBlobsDir, `${targetSha}.gz`);

  if (fs.lstatSync(pulledBlobPath, { throwIfNoEntry: false })) {
    const existingOk = readAndVerifyBlob(pulledRoot, targetSha, MAX_FILE_BYTES, { keepBuffer: false });
    if (existingOk.ok) return { ok: true, downloaded: 0, deduplicated: 1 };
  }

  if (!isPlain) {
    const localBlobPath = path.join(storeDir, 'blobs', `${targetSha}.gz`);
    if (fs.lstatSync(localBlobPath, { throwIfNoEntry: false })) {
      const localVerified = readAndVerifyBlob(storeDir, targetSha, MAX_FILE_BYTES, { keepBuffer: false });
      const gzRead = localVerified.ok
        ? /** @type {any} */ (readRegularFileNoFollowSafe(localBlobPath, { maxBytes: MAX_FILE_BYTES + 65536 }))
        : null;
      if (localVerified.ok && gzRead?.status === 'ok' && !gzRead.truncated) {
        writeFileAtomic(pulledBlobPath, gzRead.bytes, { mode: 0o600, mkdir: false, tmpPrefix: '.hm-pulled-blob' });
        return { ok: true, downloaded: 0, deduplicated: 1 };
      }
    }
    const remoteBlobName = computeRemoteBlobName(/** @type {Buffer} */ (auth.masterKey), /** @type {Buffer} */ (saltBuf), targetSha);
    const verifyEnc = (/** @type {Buffer} */ raw) => {
      try {
        const dec = /** @type {any} */ (decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_BLOB, `blob:${remoteBlobName}`, raw));
        if (!dec.ok) return false;
        const plain = zlib.gunzipSync(dec.plaintext, { maxOutputLength: MAX_FILE_BYTES + 1 });
        return crypto.createHash('sha256').update(plain).digest('hex') === targetSha;
      } catch {
        return false;
      }
    };
    const encBlob = await adapter.get(`blobs/${remoteBlobName}.enc`, { verify: verifyEnc });
    if (!encBlob) return { ok: false, code: 'ENOENT', error: `Remote blob missing for ${entry.path} (${snapId})` };
    const decBlob = /** @type {any} */ (decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_BLOB, `blob:${remoteBlobName}`, encBlob));
    if (!decBlob.ok) return decBlob;
    const plain = zlib.gunzipSync(decBlob.plaintext, { maxOutputLength: MAX_FILE_BYTES + 1 });
    const actualSha = crypto.createHash('sha256').update(plain).digest('hex');
    if (actualSha !== targetSha) {
      return { ok: false, code: 'ECORRUPT', error: `Pulled blob SHA-256 mismatch for ${entry.path}` };
    }
    writeFileAtomic(pulledBlobPath, decBlob.plaintext, { mode: 0o600, mkdir: false, tmpPrefix: '.hm-pulled-blob' });
    return { ok: true, downloaded: 1, deduplicated: 0 };
  }

  const verifyPlain = (/** @type {Buffer} */ raw) => {
    try {
      return crypto.createHash('sha256').update(raw).digest('hex') === targetSha;
    } catch {
      return false;
    }
  };
  const txtBlob = await adapter.get(`blobs/${targetSha}.txt`, { verify: verifyPlain });
  if (!txtBlob) return { ok: false, code: 'ENOENT', error: `Remote plaintext blob missing for ${entry.path} (${snapId})` };
  const actualSha = crypto.createHash('sha256').update(txtBlob).digest('hex');
  if (actualSha !== targetSha) {
    return { ok: false, code: 'ECORRUPT', error: `Pulled plaintext blob SHA-256 mismatch for ${entry.path}` };
  }
  writeFileAtomic(pulledBlobPath, zlib.gzipSync(txtBlob), { mode: 0o600, mkdir: false, tmpPrefix: '.hm-pulled-blob' });
  return { ok: true, downloaded: 1, deduplicated: 0 };
}

/**
 * Reload a configured remote registration under a lock and verify identity fields match the snapshot read before waiting.
 *
 * @param {any} remote
 * @param {Record<string, any>} opts
 * @returns {{ ok: true, remote: any } | { ok: false, code: string, error: string }}
 */
export function reloadAndVerifyRemoteRegistration(remote, opts) {
  const freshResolved = resolveConfiguredRemote(remote.name, opts);
  if (!freshResolved.ok) return /** @type {any} */ (freshResolved);
  const freshRemote = freshResolved.remote;
  if (
    freshRemote.type !== remote.type ||
    freshRemote.target !== remote.target ||
    freshRemote.encryption !== remote.encryption ||
    (freshRemote.graceDays ?? null) !== (remote.graceDays ?? null) ||
    (freshRemote.createdAt || null) !== (remote.createdAt || null) ||
    (freshRemote.registrationId || null) !== (remote.registrationId || null)
  ) {
    return {
      ok: false,
      code: 'ECONFLICT',
      error: `Offsite remote "${remote.name}" registration changed while waiting for lock; retry operation.`,
    };
  }
  return { ok: true, remote: freshRemote };
}

/**
 * Reject keyfile paths placed inside a directory remote's root (prevents syncing key material beside ciphertext).
 *
 * @param {string} keyFilePath
 * @param {string} remoteTarget
 * @returns {{ ok: true } | { ok: false, code: string, error: string }}
 */
export function validateKeyFileOutsideDirRemote(keyFilePath, remoteTarget) {
  const trimmedKey = typeof keyFilePath === 'string' ? keyFilePath.trim() : '';
  if (!trimmedKey || !remoteTarget) return { ok: true };
  const absKey = path.resolve(trimmedKey);
  const cmpParentLeaf = path.join(canonicalizeProspectivePath(path.dirname(absKey)), path.basename(absKey));
  const cmpKey = canonicalizeProspectivePath(absKey);
  const cmpRemote = canonicalizeProspectivePath(remoteTarget);
  const norm = (/** @type {string} */ p) => (IS_WIN || process.platform === 'darwin' ? p.toLowerCase() : p);
  const normRemote = norm(cmpRemote);
  for (const candidate of [norm(cmpParentLeaf), norm(cmpKey)]) {
    if (candidate === normRemote || isPathInsideDir(candidate, normRemote)) {
      return {
        ok: false,
        code: 'EINVAL',
        error: `Keyfile "${trimmedKey}" must be stored outside directory remote "${remoteTarget}".`,
      };
    }
  }
  return { ok: true };
}

/**
 * Reject an explicit `--key-file` override when it conflicts with the remote's already-registered keyfile.
 *
 * @param {any} remoteConfig
 * @param {string | null} requestedKeyPath
 * @returns {{ ok: false, code: string, error: string } | null}
 */
function checkConfiguredKeyFileConflict(remoteConfig, requestedKeyPath) {
  const configuredKeyPath = remoteConfig?.keyFilePath ? path.resolve(String(remoteConfig.keyFilePath).trim()) : null;
  if (!configuredKeyPath || !requestedKeyPath || isSameKeyFileTarget(configuredKeyPath, requestedKeyPath)) {
    return null;
  }
  const cfgRead = /** @type {any} */ (readKeyfile(configuredKeyPath));
  const reqRead = /** @type {any} */ (readKeyfile(requestedKeyPath));
  const sameBytes =
    cfgRead.ok &&
    reqRead.ok &&
    cfgRead.key.length === reqRead.key.length &&
    crypto.timingSafeEqual(cfgRead.key, reqRead.key);
  if (sameBytes) return null;
  return {
    ok: false,
    code: 'ECONFLICT',
    error: `Remote "${remoteConfig.name}" is already configured with keyfile "${configuredKeyPath}", which conflicts with "${requestedKeyPath}". Re-add with --force --key-file to replace it.`,
  };
}

/**
 * Compare two keyfile paths by filesystem identity (`dev`, `ino`) when both exist (handling
 * case-insensitive macOS APFS/Windows volumes and hardlinks) and canonical path otherwise.
 *
 * @param {string} aPath
 * @param {string} bPath
 * @returns {boolean}
 */
function isSameKeyFileTarget(aPath, bPath) {
  const realpathFn = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native : fs.realpathSync;
  const inspect = (/** @type {string} */ p) => {
    const abs = path.resolve(p);
    let canonical = abs;
    try {
      canonical = realpathFn(abs);
    } catch {
      try {
        canonical = path.join(realpathFn(path.dirname(abs)), path.basename(abs));
      } catch {
        // Fallback to resolved path when parent/target doesn't exist yet.
      }
    }
    let st = null;
    try {
      const lst = fs.lstatSync(canonical, { bigint: true, throwIfNoEntry: false });
      st = lst && !lst.isSymbolicLink() ? lst : fs.statSync(canonical, { bigint: true, throwIfNoEntry: false });
    } catch {
      // Unreadable parent/target falls back to canonical path comparison.
    }
    const norm = IS_WIN ? canonical.toLowerCase() : canonical;
    const hasFileId = Boolean(st && st.isFile() && st.ino !== 0n);
    return {
      norm,
      dev: hasFileId ? st.dev : null,
      ino: hasFileId ? st.ino : null,
    };
  };
  const a = inspect(aPath);
  const b = inspect(bPath);
  if (a.dev !== null && b.dev !== null && a.ino !== null && b.ino !== null) {
    return a.dev === b.dev && a.ino === b.ino;
  }
  return a.norm === b.norm;
}

/**
 * Persist keyfile (when required) and commit candidate remote registration atomically under the registry lock.
 * Never overwrites a previous remote's keyfile before `saveRemotesRegistry` succeeds.
 *
 * @param {any} candidate
 * @param {any} auth
 * @param {any} params
 * @param {Record<string, any>} opts
 * @param {{ registry: { version: number, remotes: Record<string, any> } }} freshReg
 */
export function commitConnectRegistration(candidate, auth, params, opts, freshReg) {
  if (auth.mode === 'encrypted' && auth.meta?.kdf === 'keyfile' && auth.masterKey) {
    const keysDir = getBackupKeysDir({ ...opts, configDir: opts.configDir ?? resolveBackupConfigDir(opts) });
    const hasExplicitKeyFile = typeof opts.keyFile === 'string' && Boolean(opts.keyFile.trim());
    const destKeyPath = hasExplicitKeyFile
      ? path.resolve(String(opts.keyFile).trim())
      : path.join(keysDir, `${candidate.name}.key`);
    if (candidate.type === 'dir') {
      const kfGuard = validateKeyFileOutsideDirRemote(destKeyPath, candidate.target);
      if (!kfGuard.ok) return kfGuard;
    }
    const destLst = fs.lstatSync(destKeyPath, { throwIfNoEntry: false });
    if (destLst && (destLst.isSymbolicLink() || !destLst.isFile())) {
      return {
        ok: false,
        code: 'EACCES',
        error: `Refused non-regular or symlinked keyfile destination "${destKeyPath}"`,
      };
    }
    const existing = /** @type {any} */ (readKeyfile(destKeyPath));
    if (existing.ok) {
      const sameKey = existing.key.length === auth.masterKey.length && crypto.timingSafeEqual(existing.key, auth.masterKey);
      if (!sameKey && !params.force) {
        return {
          ok: false,
          code: 'EEXIST',
          error: `Different keyfile already exists at "${destKeyPath}" (pass --force to replace)`,
        };
      }
      if (sameKey) {
        candidate.keyFilePath = destKeyPath;
        candidate.kdf = 'keyfile';
        freshReg.registry.remotes[candidate.name] = candidate;
        saveRemotesRegistry(freshReg.registry, opts);
        return { ok: true };
      }
    } else if (existing.code !== 'ENOENT' && !params.force) {
      return existing;
    }

    const sharedWithOther = Object.entries(freshReg.registry.remotes || {}).some(
      ([otherName, entry]) => otherName !== candidate.name && entry?.keyFilePath && isSameKeyFileTarget(entry.keyFilePath, destKeyPath)
    );

    if (existing.code !== 'ENOENT' && hasExplicitKeyFile && !sharedWithOther) {
      const stagedPath = path.join(path.dirname(destKeyPath), `.${path.basename(destKeyPath)}.${candidate.registrationId.slice(0, 8)}.new`);
      const prevEntry = freshReg.registry.remotes[candidate.name];
      writeKeyfileAtomic(stagedPath, auth.masterKey, { exclusive: true });
      try {
        candidate.keyFilePath = destKeyPath;
        candidate.kdf = 'keyfile';
        freshReg.registry.remotes[candidate.name] = candidate;
        saveRemotesRegistry(freshReg.registry, opts);
      } catch (err) {
        try { fs.unlinkSync(stagedPath); } catch { /* best-effort staged keyfile cleanup */ }
        throw err;
      }
      try {
        fs.renameSync(stagedPath, destKeyPath);
        return { ok: true };
      } catch (err) {
        try { fs.unlinkSync(stagedPath); } catch { /* best-effort staged keyfile cleanup */ }
        try {
          if (prevEntry) freshReg.registry.remotes[candidate.name] = prevEntry;
          else delete freshReg.registry.remotes[candidate.name];
          saveRemotesRegistry(freshReg.registry, opts);
        } catch { /* best-effort registry rollback */ }
        throw err;
      }
    }

    const writePath =
      existing.code === 'ENOENT' && !sharedWithOther
        ? destKeyPath
        : path.join(keysDir, `${candidate.name}-${candidate.registrationId.slice(0, 8)}.key`);
    if (candidate.type === 'dir') {
      const writeGuard = validateKeyFileOutsideDirRemote(writePath, candidate.target);
      if (!writeGuard.ok) return writeGuard;
    }
    writeKeyfileAtomic(writePath, auth.masterKey, { exclusive: true });
    try {
      candidate.keyFilePath = writePath;
      candidate.kdf = 'keyfile';
      freshReg.registry.remotes[candidate.name] = candidate;
      saveRemotesRegistry(freshReg.registry, opts);
      return { ok: true };
    } catch (err) {
      try { fs.unlinkSync(writePath); } catch { /* best-effort keyfile rollback */ }
      throw err;
    }
  }
  if (auth.meta?.kdf === 'scrypt') {
    candidate.kdf = 'scrypt';
  }
  freshReg.registry.remotes[candidate.name] = candidate;
  saveRemotesRegistry(freshReg.registry, opts);
  return { ok: true };
}
