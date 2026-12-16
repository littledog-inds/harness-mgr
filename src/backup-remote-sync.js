// @ts-check
// Offsite backup remote lifecycle and encrypted push/pull sync (#648).
// Zero runtime npm dependencies.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_MANIFEST_BYTES,
  getBackupStoreDir,
  loadAllSnapshotsDetailed,
  readSnapshotManifestFile,
  validateManifestEntry,
} from './backup.js';
import {
  OBJ_KIND_MANIFEST,
  decryptEnvelope,
  formatRecoveryKit,
  generateMasterKey,
  readKeyfile,
  writeKeyfileAtomic,
} from './backup-crypto.js';
import {
  getOrCreateBackupMachineId,
  isSupportedBackupSchema,
  isValidMachineId,
  withRemoteFileLock,
} from './backup-manifest-v2.js';
import { resolveRefInStore } from './backup-ops.js';
import {
  DEFAULT_GC_GRACE_DAYS,
  REMOTE_TYPES,
  createRemoteAdapter,
  forEachRemoteKeyPage,
  getRemotesRegistryPath,
  loadRemotesRegistry,
  saveRemotesRegistry,
  validateRemoteName,
} from './backup-remote.js';
import { validateGitRemoteTarget } from './backup-remote-git.js';
import {
  SHA256_RE,
  SNAPSHOT_KEY_RE,
  computePulledRemoteCacheId,
  computeRemoteMetaFingerprint,
  commitConnectRegistration,
  ensureRemoteStoreMigrated,
  ensureVerifiedPulledBlob,
  normalizePlaintextManifestForLocal,
  readRemoteMetaJson,
  recordRemoteMetaFingerprint,
  reloadAndVerifyRemoteRegistration,
  resolveConfiguredRemote,
  resolveRemoteAuth,
  validateKeyFileOutsideDirRemote,
  yieldToEventLoop,
} from './backup-remote-auth.js';
import {
  prepareAddRemoteAuth,
  pushEncryptedSnapshots,
  pushPlaintextSnapshots,
  validateConnectEncryptionOpts,
} from './backup-remote-push.js';
import { gcBackupRemote } from './backup-remote-gc.js';
import { writeFileAtomic } from './fs-safe.js';

export { gcBackupRemote, resolveConfiguredRemote };

/**
 * Add and initialize a new offsite backup remote (`dir`, `git`, or opt-in `rclone`).
 *
 * @param {{ name: string, type: string, target: string, plaintext?: boolean, sharedLock?: boolean, rclonePath?: string, graceDays?: number, force?: boolean }} params
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function addBackupRemote(params, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Remote add aborted' };
  }
  let name;
  try {
    name = validateRemoteName(params.name);
  } catch (err) {
    return { ok: false, code: 'EINVAL', error: err.message };
  }
  const type = String(params.type || '').trim().toLowerCase();
  if (!REMOTE_TYPES.includes(type)) {
    return { ok: false, code: 'EINVAL', error: `Invalid remote type "${type}" (expected ${REMOTE_TYPES.join(', ')})` };
  }
  const plaintext = Boolean(params.plaintext);
  if (plaintext && type !== 'git') {
    return { ok: false, code: 'EINVAL', error: '--plaintext is only supported for git remotes' };
  }
  const sharedLock = Boolean(params.sharedLock);
  if (sharedLock && type !== 'dir') {
    return { ok: false, code: 'EINVAL', error: '--shared-lock is only supported for dir remotes' };
  }
  const graceDays = params.graceDays !== undefined ? Number(params.graceDays) : DEFAULT_GC_GRACE_DAYS;
  if (!Number.isInteger(graceDays) || graceDays < 0 || graceDays > 3650) {
    return { ok: false, code: 'EINVAL', error: 'graceDays must be an integer between 0 and 3650' };
  }
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;

  const regRes = loadRemotesRegistry(opts);
  if (!regRes.ok) return regRes;
  if (regRes.registry.remotes[name] && !params.force) {
    return { ok: false, code: 'EEXIST', error: `Remote "${name}" already exists (remove it first or pass --force)` };
  }

  const rawTarget = String(params.target || '').trim();
  const gitCheck = type === 'git' ? /** @type {any} */ (validateGitRemoteTarget(rawTarget)) : null;
  if (gitCheck && !gitCheck.ok) return { ok: false, code: 'EINVAL', error: gitCheck.error };
  const canonicalTarget = type === 'dir' && rawTarget ? path.resolve(rawTarget) : gitCheck ? gitCheck.target : rawTarget;
  /** @type {{ name: string, type: string, target: string, [key: string]: any }} */
  const candidate = {
    name,
    type,
    target: canonicalTarget,
    encryption: plaintext ? 'plaintext' : 'aes-256-gcm',
    ...(type === 'dir' && sharedLock ? { sharedLock: true } : {}),
    ...(params.rclonePath ? { rclonePath: String(params.rclonePath).trim() } : {}),
    graceDays,
    registrationId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };

  let adapter;
  try {
    adapter = createRemoteAdapter(candidate, { ...opts, persist: opts.persist ?? false });
  } catch (err) {
    return { ok: false, code: err.code || 'EINVAL', error: err.message };
  }
  if (type === 'rclone' && candidate.rclonePath) {
    candidate.rclonePath = path.resolve(candidate.rclonePath);
  }
  const check = await adapter.check({ readOnly: type !== 'dir' });
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote add aborted' };
  if (!check.ok) {
    return { ok: false, code: check.code || 'EIO', error: check.error || 'Remote check failed', check };
  }
  if (typeof check.target === 'string' && check.target.trim()) {
    candidate.target = check.target;
  }
  if (type === 'git' && check.githubPrivacy?.checked && check.githubPrivacy.isPrivate === false && plaintext) {
    return {
      ok: false,
      code: 'EPUBLICREPO',
      error: `Refused --plaintext on public GitHub repository "${check.githubPrivacy.repo}". Make the repository private or use default encryption.`,
    };
  }

  const metaRes = await readRemoteMetaJson(adapter);
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote add aborted' };
  if (!metaRes.ok) return metaRes;

  const authPrep = prepareAddRemoteAuth(candidate, metaRes.meta, params, opts);
  if (!authPrep.ok) return authPrep;
  const { keyFilePath, needCreateKeyfile } = authPrep;

  const needsInit = !metaRes.meta && adapter.supportsAtomicExclusive === false;

  if (metaRes.meta) {
    candidate.metaFingerprint = computeRemoteMetaFingerprint(candidate, metaRes.meta);
  }
  if (!plaintext && keyFilePath) candidate.keyFilePath = keyFilePath;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote add aborted' };
  const regLockPath = `${getRemotesRegistryPath(opts)}.lock`;
  let recoveryKit;
  let saveRes;
  try {
    fs.mkdirSync(path.dirname(regLockPath), { recursive: true, mode: 0o700 });
    saveRes = await withRemoteFileLock(
      regLockPath,
      async () => {
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote add aborted' };
        const freshReg = loadRemotesRegistry(opts);
        if (!freshReg.ok) return freshReg;
        if (freshReg.registry.remotes[name] && !params.force) {
          return { ok: false, code: 'EEXIST', error: `Remote "${name}" already exists (remove it first or pass --force)` };
        }
        let createdKeyFileNow = null;
        if (needCreateKeyfile && keyFilePath) {
          const recheck = /** @type {any} */ (readKeyfile(keyFilePath));
          if (recheck.ok) {
            // Reuse valid keyfile created concurrently before lock acquisition.
          } else if (recheck.code === 'ENOENT') {
            const keyBuf = generateMasterKey();
            writeKeyfileAtomic(keyFilePath, keyBuf, { exclusive: true });
            createdKeyFileNow = keyFilePath;
            recoveryKit = formatRecoveryKit({ remoteName: name, masterKey: keyBuf });
          } else {
            return recheck;
          }
        }
        freshReg.registry.remotes[name] = candidate;
        try {
          saveRemotesRegistry(freshReg.registry, opts);
        } catch (saveErr) {
          if (createdKeyFileNow) {
            try {
              fs.unlinkSync(createdKeyFileNow);
            } catch {
              // Best-effort cleanup of newly generated keyfile when registry save fails.
            }
          }
          throw saveErr;
        }
        return { ok: true };
      },
      'remotes registry',
      { signal }
    );
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  if (!saveRes.ok) return saveRes;

  return {
    ok: true,
    remote: candidate,
    check,
    ...(needsInit ? { needsInit: true } : {}),
    ...(recoveryKit ? { recoveryKit } : {}),
    ...(check.warning ? { warning: check.warning } : {}),
  };
}

/**
 * Explicitly bootstrap `meta.json` on a remote (required once from a single machine for backends
 * like `rclone` that lack atomic server-side exclusive create). Refuses if `meta.json` or any backup
 * objects already exist on the remote.
 *
 * @param {string} remoteName
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function initBackupRemote(remoteName, opts = {}) {
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const resolved = resolveConfiguredRemote(remoteName, opts);
  if (!resolved.ok) return resolved;
  const remote = resolved.remote;
  if (remote.encryption === 'plaintext') {
    return { ok: false, code: 'EINVAL', error: 'Plaintext Git remotes do not require key metadata initialization' };
  }
  if (remote.type === 'dir' && (opts.keyFile || remote.keyFilePath)) {
    const kfGuard = validateKeyFileOutsideDirRemote(String(opts.keyFile || remote.keyFilePath), remote.target);
    if (!kfGuard.ok) return kfGuard;
  }
  const adapter = opts.adapter || createRemoteAdapter(remote, { ...opts, persist: opts.persist ?? false });
  const initLockPath = `${getRemotesRegistryPath(opts)}.init-${remote.name}.lock`;
  fs.mkdirSync(path.dirname(initLockPath), { recursive: true, mode: 0o700 });
  let lockedRemote = remote;
  const initRes = await withRemoteFileLock(initLockPath, async () => {
    const freshCheck = reloadAndVerifyRemoteRegistration(remote, opts);
    if (!freshCheck.ok) return freshCheck;
    lockedRemote = freshCheck.remote;
    const existingKeys = await adapter.list('');
    if (existingKeys.includes('meta.json')) {
      return { ok: false, code: 'EEXIST', error: `Remote "${lockedRemote.name}" already has meta.json; use connect instead.` };
    }
    if (existingKeys.some((k) => k.startsWith('blobs/') || k.startsWith('machines/'))) {
      return { ok: false, code: 'ECORRUPT', error: `Remote "${lockedRemote.name}" already contains backup objects but is missing meta.json` };
    }
    const metaRes = await readRemoteMetaJson(adapter);
    if (!metaRes.ok) return metaRes;
    if (metaRes.meta) {
      return { ok: false, code: 'EEXIST', error: `Remote "${lockedRemote.name}" already has meta.json` };
    }
    const auth = resolveRemoteAuth(lockedRemote, null, opts);
    if (!auth.ok) return auth;
    const metaBytes = Buffer.from(JSON.stringify(auth.meta, null, 2) + '\n', 'utf8');
    if (typeof adapter.putExclusive === 'function') {
      await adapter.putExclusive('meta.json', metaBytes);
    } else {
      await adapter.put('meta.json', metaBytes);
      const checkRes = await readRemoteMetaJson(adapter);
      if (!checkRes.ok || !checkRes.meta || checkRes.meta.remoteSalt !== auth.meta.remoteSalt || checkRes.meta.keyCheck !== auth.meta.keyCheck) {
        return { ok: false, code: 'EEXIST', error: 'Concurrent metadata write detected on non-atomic remote; aborting.' };
      }
    }
    return {
      ok: true,
      remote: lockedRemote.name,
      meta: auth.meta,
      ...(auth.keyFilePath ? { keyFilePath: auth.keyFilePath } : {}),
      ...(auth.recoveryKit ? { recoveryKit: auth.recoveryKit } : {}),
      ...(adapter.supportsAtomicExclusive === false
        ? { warning: 'Initialized non-atomic remote metadata under coordinator lock; run from one bootstrapping machine only.' }
        : {}),
    };
  }, `init ${remote.name}`);
  if (initRes.ok) {
    const authExtra = /** @type {any} */ (initRes).keyFilePath && !lockedRemote.keyFilePath ? { keyFilePath: /** @type {any} */ (initRes).keyFilePath, kdf: 'keyfile' } : null;
    const fpRes = await recordRemoteMetaFingerprint(lockedRemote, computeRemoteMetaFingerprint(lockedRemote, /** @type {any} */ (initRes).meta), opts, authExtra);
    if (!fpRes?.ok) {
      return fpRes?.code ? fpRes : { ok: false, code: 'EIO', error: `Failed to persist metadata fingerprint for "${lockedRemote.name}"` };
    }
  }
  return initRes;
}

/**
 * Connect a cold/new machine to an existing offsite backup remote, verifying key material against `meta.json`.
 *
 * @param {{ name: string, type: string, target: string, plaintext?: boolean, sharedLock?: boolean, rclonePath?: string, graceDays?: number, force?: boolean }} params
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 */
export async function connectBackupRemote(params, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Remote connect aborted' };
  }
  let name;
  try {
    name = validateRemoteName(params.name);
  } catch (err) {
    return { ok: false, code: 'EINVAL', error: err.message };
  }
  const type = String(params.type || '').trim().toLowerCase();
  if (!REMOTE_TYPES.includes(type)) {
    return { ok: false, code: 'EINVAL', error: `Invalid remote type "${type}"` };
  }
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const regRes = loadRemotesRegistry(opts);
  if (!regRes.ok) return regRes;
  if (regRes.registry.remotes[name] && !params.force) {
    return { ok: false, code: 'EEXIST', error: `Remote "${name}" already exists (remove it first or pass --force)` };
  }

  const rawTarget = String(params.target || '').trim();
  const gitCheck = type === 'git' ? /** @type {any} */ (validateGitRemoteTarget(rawTarget)) : null;
  if (gitCheck && !gitCheck.ok) return { ok: false, code: 'EINVAL', error: gitCheck.error };
  const canonicalTarget = type === 'dir' && rawTarget ? path.resolve(rawTarget) : gitCheck ? gitCheck.target : rawTarget;
  /** @type {{ name: string, type: string, target: string, [key: string]: any }} */
  const candidate = {
    name,
    type,
    target: canonicalTarget,
    encryption: params.plaintext ? 'plaintext' : 'aes-256-gcm',
    ...(params.rclonePath ? { rclonePath: String(params.rclonePath).trim() } : {}),
    graceDays: params.graceDays !== undefined ? Number(params.graceDays) : DEFAULT_GC_GRACE_DAYS,
    registrationId: crypto.randomUUID(),
    createdAt: new Date().toISOString(),
  };

  let adapter;
  try {
    adapter = createRemoteAdapter(candidate, { ...opts, persist: opts.persist ?? false });
  } catch (err) {
    return { ok: false, code: err.code || 'EINVAL', error: err.message };
  }
  if (type === 'rclone' && candidate.rclonePath) {
    candidate.rclonePath = path.resolve(candidate.rclonePath);
  }
  const check = await adapter.check({ readOnly: true });
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote connect aborted' };
  if (!check.ok) return { ok: false, code: check.code || 'EIO', error: check.error || 'Remote check failed' };
  if (typeof check.target === 'string' && check.target.trim()) {
    candidate.target = check.target;
  }

  const rawKeyOpt = typeof opts.keyFile === 'string' && opts.keyFile.trim() ? path.resolve(opts.keyFile.trim()) : undefined;
  if (type === 'dir' && rawKeyOpt) {
    const kfGuard = validateKeyFileOutsideDirRemote(rawKeyOpt, candidate.target);
    if (!kfGuard.ok) return kfGuard;
  }
  const metaRes = await readRemoteMetaJson(adapter);
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote connect aborted' };
  if (!metaRes.ok) return metaRes;
  if (!metaRes.meta) {
    return {
      ok: false,
      code: 'ENOENT',
      error: 'Remote has no meta.json yet. Push from an existing machine first or use `hm backup remote add`.',
    };
  }

  const encCheck = validateConnectEncryptionOpts(metaRes.meta, params, opts, rawKeyOpt);
  if (!encCheck.ok) return encCheck;

  candidate.encryption = encCheck.metaIsPlain ? 'plaintext' : 'aes-256-gcm';
  if (type === 'git' && candidate.encryption === 'plaintext' && check.githubPrivacy?.checked && check.githubPrivacy.isPrivate === false) {
    return {
      ok: false,
      code: 'EPUBLICREPO',
      error: `Refused --plaintext on public GitHub repository "${check.githubPrivacy.repo}". Make the repository private or use default encryption.`,
    };
  }
  candidate.metaFingerprint = computeRemoteMetaFingerprint(candidate, metaRes.meta);
  if (params.sharedLock && type === 'dir') {
    candidate.sharedLock = true;
  }
  const auth = resolveRemoteAuth(candidate, metaRes.meta, opts);
  if (!auth.ok) return auth;

  // Complete remote discovery BEFORE writing local keyfiles or saving registry so failed probes leave clean state.
  const machines = new Set();
  let snapshotCount = 0;
  await forEachRemoteKeyPage(adapter, 'machines/', (page) => {
    if (signal?.aborted) return false;
    for (const k of page) {
      const m = SNAPSHOT_KEY_RE.exec(k);
      if (m) {
        machines.add(m[1]);
        snapshotCount += 1;
      }
    }
    return true;
  });
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote connect aborted' };

  const regLockPath = `${getRemotesRegistryPath(opts)}.lock`;
  let saveRes;
  try {
    fs.mkdirSync(path.dirname(regLockPath), { recursive: true, mode: 0o700 });
    saveRes = await withRemoteFileLock(
      regLockPath,
      async () => {
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote connect aborted' };
        const freshReg = loadRemotesRegistry(opts);
        if (!freshReg.ok) return freshReg;
        if (freshReg.registry.remotes[name] && !params.force) {
          return { ok: false, code: 'EEXIST', error: `Remote "${name}" already exists (remove it first or pass --force)` };
        }
        return commitConnectRegistration(candidate, { ...auth, meta: metaRes.meta }, params, opts, freshReg);
      },
      'remotes registry',
      { signal }
    );
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  if (!saveRes.ok) return saveRes;

  return {
    ok: true,
    remote: candidate,
    machines: [...machines].sort(),
    snapshotCount,
    ...(check.warning ? { warning: check.warning } : {}),
  };
}

/**
 * List configured offsite backup remotes (never exposing raw keys or passphrases).
 *
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function listBackupRemotes(opts = {}) {
  const regRes = loadRemotesRegistry(opts);
  if (!regRes.ok) return regRes;
  const remotes = Object.values(regRes.registry.remotes).sort((a, b) => a.name.localeCompare(b.name));
  return { ok: true, remotes, registryPath: regRes.path };
}

/**
 * Remove a configured offsite remote entry from `remotes.json` (does not delete remote data).
 *
 * @param {string} remoteName
 * @param {Record<string, any>} [opts]
 */
export async function removeBackupRemote(remoteName, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Remote removal aborted' };
  }
  let clean;
  try {
    clean = validateRemoteName(remoteName);
  } catch (err) {
    return { ok: false, code: 'EINVAL', error: err.message };
  }
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const regLockPath = `${getRemotesRegistryPath(opts)}.lock`;
  try {
    fs.mkdirSync(path.dirname(regLockPath), { recursive: true, mode: 0o700 });
    return await withRemoteFileLock(
      regLockPath,
      async () => {
        if (signal?.aborted) {
          return { ok: false, code: 'EABORTED', error: 'Remote removal aborted' };
        }
        const regRes = loadRemotesRegistry(opts);
        if (!regRes.ok) return regRes;
        if (!regRes.registry.remotes[clean]) {
          return { ok: false, code: 'ENOENT', error: `Offsite remote "${clean}" is not configured` };
        }
        const removed = regRes.registry.remotes[clean];
        delete regRes.registry.remotes[clean];
        saveRemotesRegistry(regRes.registry, opts);
        return { ok: true, removed };
      },
      'remotes registry',
      { signal }
    );
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

/**
 * Check connectivity, privacy, and metadata state of a configured offsite remote.
 *
 * @param {string | null | undefined} remoteName
 * @param {Record<string, any>} [opts]
 */
export async function checkBackupRemote(remoteName, opts = {}) {
  const resolved = resolveConfiguredRemote(remoteName, opts);
  if (!resolved.ok) return resolved;
  const adapter = createRemoteAdapter(resolved.remote, { ...opts, persist: opts.persist ?? false });
  const check = await adapter.check({ readOnly: true });
  return { ...check, name: resolved.remote.name, encryption: resolved.remote.encryption };
}

/**
 * Compact remote history (for `git` remotes: squash `hm-backup/<machineId>` history and run `git gc`).
 *
 * @param {string | null | undefined} remoteName
 * @param {Record<string, any>} [opts]
 */
export async function compactBackupRemote(remoteName, opts = {}) {
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const resolved = resolveConfiguredRemote(remoteName, opts);
  if (!resolved.ok) return resolved;
  let adapter;
  try {
    adapter = createRemoteAdapter(resolved.remote, opts);
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  if (typeof adapter.compact !== 'function') {
    return { ok: false, code: 'ENOTSUP', error: `Remote "${resolved.remote.name}" (type ${resolved.remote.type}) does not support history compaction` };
  }
  const res = await adapter.compact();
  return { ...res, name: resolved.remote.name };
}

/**
 * Initialize `meta.json` exclusively when absent, refusing populated remotes and reloading on race.
 *
 * @param {any} adapter
 * @param {any} remote
 * @param {any} auth
 * @param {Record<string, any>} opts
 * @param {Set<string>} existingKeys
 * @returns {Promise<Record<string, any>>}
 */
async function ensurePublishedRemoteMeta(adapter, remote, auth, opts, existingKeys) {
  if (!auth.createdMeta) return { ok: true, auth, metaCreatedNow: false };
  const hasObjects = [...existingKeys].some((k) => k.startsWith('blobs/') || k.startsWith('machines/'));
  if (hasObjects) {
    return {
      ok: false,
      code: 'ECORRUPT',
      error: `Remote "${remote.name}" already contains backup objects but is missing meta.json; refusing to regenerate encryption metadata.`,
    };
  }
  if (remote?.metaFingerprint) {
    return {
      ok: false,
      code: 'ENOENT',
      error: `Remote "${remote.name}" was previously initialized (fingerprint ${remote.metaFingerprint}) but meta.json is missing; refusing automatic reinitialization. Verify the target/mount or remove and re-add the remote.`,
    };
  }
  if (adapter.supportsAtomicExclusive === false) {
    return {
      ok: false,
      code: 'ENOENT',
      error: `Remote "${remote.name}" (${remote.type}) has no meta.json and requires \`hm backup remote init ${remote.name} --yes\` from a single bootstrapping machine first.`,
    };
  }
  const metaBytes = Buffer.from(JSON.stringify(auth.meta, null, 2) + '\n', 'utf8');
  if (typeof adapter.putExclusive === 'function') {
    try {
      await adapter.putExclusive('meta.json', metaBytes);
      return { ok: true, auth, metaCreatedNow: true };
    } catch (err) {
      if (err?.code !== 'EEXIST' && err?.code !== 'ECONFLICT') throw err;
      const winnerRes = await readRemoteMetaJson(adapter);
      if (!winnerRes.ok) return winnerRes;
      if (!winnerRes.meta) {
        return { ok: false, code: 'ECORRUPT', error: 'Remote meta.json disappeared during concurrent initialization' };
      }
      const nextAuth = resolveRemoteAuth(remote, winnerRes.meta, opts);
      if (!nextAuth.ok) return nextAuth;
      return { ok: true, auth: nextAuth, metaCreatedNow: false };
    }
  }
  await adapter.put('meta.json', metaBytes);
  return { ok: true, auth, metaCreatedNow: true };
}

/**
 * Push local backup snapshots and blobs to an offsite remote (`dir`, `git`, or `rclone`).
 *
 * @param {string | null | undefined} remoteName
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature backup-store
 * @boundary Encrypts local blobs and manifests (or fails closed through plaintext redaction) before pushing to offsite remotes.
 */
export async function pushBackupRemote(remoteName, opts = {}) {
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const resolved = resolveConfiguredRemote(remoteName, opts);
  if (!resolved.ok) return resolved;
  const remote = resolved.remote;
  const storeDir = getBackupStoreDir(opts);
  const snapshotsDir = path.join(storeDir, 'snapshots');
  let machineId;
  try {
    machineId = getOrCreateBackupMachineId(storeDir, opts);
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }

  let records;
  if (opts.snapshotId) {
    const snapsExist = Boolean(fs.lstatSync(snapshotsDir, { throwIfNoEntry: false }));
    const refRes = /** @type {any} */ (resolveRefInStore(
      { exists: snapsExist, snapshotsDir },
      opts.snapshotId,
      loadAllSnapshotsDetailed,
      opts
    ));
    if (!refRes.ok) {
      return { ok: false, code: refRes.code || 'ENOENT', error: refRes.error || `Local snapshot "${opts.snapshotId}" not found` };
    }
    const single = /** @type {any} */ (readSnapshotManifestFile(snapshotsDir, refRes.id));
    if (!single.ok) return single;
    records = [{ snapshot: single.snapshot, fileId: single.fileId, filePath: single.filePath }];
  } else {
    const loaded = loadAllSnapshotsDetailed(snapshotsDir);
    if (!loaded.ok) {
      return { ok: false, code: 'EIO', error: 'Failed to read local backup snapshots for push' };
    }
    records = loaded.records;
  }

  if (opts.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
  const adapter = opts.adapter || createRemoteAdapter(remote, { ...opts, machineId });
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const withLock = typeof adapter.withMutationLock === 'function' ? (/** @type {any} */ fn) => adapter.withMutationLock(fn) : (/** @type {any} */ fn) => fn();

  let expectedRemote = remote;
  let pushRes;
  try {
    pushRes = await withLock(async () => {
      if (opts.signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
      const freshCheck = reloadAndVerifyRemoteRegistration(remote, opts);
      if (!freshCheck.ok) return freshCheck;
      const freshRemote = freshCheck.remote;
      expectedRemote = freshRemote;
      const metaRes = await readRemoteMetaJson(adapter);
      if (!metaRes.ok) return metaRes;
      /** @type {Set<string> | null} */
      let existingKeys = null;
      if (!metaRes.meta) {
        existingKeys = new Set(await adapter.list(''));
      } else {
        const collected = new Set();
        let capExceeded = false;
        const collectPage = (/** @type {string[]} */ page) => {
          for (const k of page) {
            if (collected.size >= 50_000) {
              capExceeded = true;
              return false;
            }
            collected.add(k);
          }
          return true;
        };
        try {
          await forEachRemoteKeyPage(adapter, `machines/${machineId}/snapshots/`, collectPage);
          if (!capExceeded) await forEachRemoteKeyPage(adapter, 'blobs/', collectPage);
          if (!capExceeded) existingKeys = collected;
        } catch (err) {
          if (err?.code !== 'EINCOMPLETE') throw err;
        }
      }
      const initialAuth = resolveRemoteAuth(freshRemote, metaRes.meta, opts);
      if (!initialAuth.ok) return initialAuth;

      const metaPublish = await ensurePublishedRemoteMeta(adapter, freshRemote, initialAuth, opts, existingKeys || new Set());
      if (!metaPublish.ok) return metaPublish;
      const auth = metaPublish.auth;
      if (metaPublish.metaCreatedNow && existingKeys) existingKeys.add('meta.json');
      const metaFp = computeRemoteMetaFingerprint(freshRemote, auth.meta);
      if (freshRemote.metaFingerprint && freshRemote.metaFingerprint !== metaFp) {
        return {
          ok: false,
          code: 'ECONFLICT',
          error: `Remote "${freshRemote.name}" metadata fingerprint mismatch (expected ${freshRemote.metaFingerprint}, got ${metaFp}); refusing to push against replaced remote metadata.`,
        };
      }
      const authExtra = auth.keyFilePath && !freshRemote.keyFilePath ? { keyFilePath: auth.keyFilePath, kdf: 'keyfile' } : null;
      if (freshRemote.metaFingerprint !== metaFp || authExtra) {
        const fpRes = await recordRemoteMetaFingerprint(freshRemote, metaFp, opts, authExtra);
        if (!fpRes?.ok) {
          return fpRes?.code ? fpRes : { ok: false, code: 'EIO', error: `Failed to persist metadata fingerprint for "${freshRemote.name}"` };
        }
        freshRemote.metaFingerprint = metaFp;
        remote.metaFingerprint = metaFp;
      }

      const pushCtx = { storeDir, homeDir, machineId, existingKeys, selective: Boolean(opts.snapshotId), signal: opts.signal || null };
      const stats =
        auth.mode === 'plaintext'
          ? await pushPlaintextSnapshots(adapter, auth, records, pushCtx)
          : await pushEncryptedSnapshots(adapter, auth, records, pushCtx);
      if (!stats.ok) return stats;

      return {
        ok: true,
        remote: remote.name,
        type: remote.type,
        encryption: auth.mode === 'plaintext' ? 'plaintext' : 'aes-256-gcm',
        machineId,
        uploadedSnapshots: stats.uploadedSnapshots,
        skippedSnapshots: stats.skippedSnapshots,
        uploadedBlobs: stats.uploadedBlobs,
        deduplicatedBlobs: stats.deduplicatedBlobs,
        ...(auth.recoveryKit ? { recoveryKit: auth.recoveryKit } : {}),
      };
    });
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }

  if (!pushRes.ok) return pushRes;
  const publicPushRes = pushRes;

  let gcResult = null;
  if (opts.gc) {
    gcResult = await gcBackupRemote(remote.name, { ...opts, adapter, graceDays: opts.graceDays, expectedRemote });
    if (!gcResult.ok) {
      return {
        ...publicPushRes,
        ok: false,
        code: gcResult.code || 'EGCBLOCKED',
        error: gcResult.error || 'Remote garbage collection failed after push',
        gc: gcResult,
      };
    }
  }

  return {
    ...publicPushRes,
    ...(gcResult ? { gc: gcResult } : {}),
  };
}

/** @param {any} adapter @param {any} auth @param {string} key @param {Record<string, any>} pullCtx */
async function pullSingleRemoteSnapshot(adapter, auth, key, pullCtx) {
  const { filterMachine, homeDir, storeDir, pulledRoot, pulledBlobsDir, saltBuf, signal } = pullCtx;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote pull aborted' };
  const m = SNAPSHOT_KEY_RE.exec(key);
  if (!m) {
    if (filterMachine && !key.startsWith(`machines/${filterMachine}/`)) return { ok: true, skip: true };
    return {
      ok: false,
      code: 'EINCOMPLETE',
      error: `Remote pull aborted: unexpected or malformed entry under machines/: "${key}"`,
    };
  }
  const [, mId, snapId, ext] = m;
  if (filterMachine && mId !== filterMachine) return { ok: true, skip: true };
  if (auth.mode === 'encrypted' && ext !== 'enc') {
    return {
      ok: false,
      code: 'EINCOMPLETE',
      error: `Remote pull aborted: unexpected non-encrypted manifest "${key}" in encrypted remote`,
    };
  }
  if (auth.mode !== 'encrypted' && ext !== 'json') {
    return {
      ok: false,
      code: 'EINCOMPLETE',
      error: `Remote pull aborted: unexpected non-JSON manifest "${key}" in plaintext remote`,
    };
  }
  const rawObj = await adapter.get(key);
  if (!rawObj) {
    return { ok: false, code: 'EINCOMPLETE', error: `Remote snapshot "${key}" could not be read during pull` };
  }

  let manifest;
  if (auth.mode === 'encrypted') {
    const dec = /** @type {any} */ (decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_MANIFEST, `manifest:${mId}:${snapId}`, rawObj));
    if (!dec.ok) return dec;
    if (dec.plaintext.length > MAX_MANIFEST_BYTES) {
      return { ok: false, code: 'ECORRUPT', error: `Remote snapshot "${key}" exceeds maximum manifest size` };
    }
    try {
      manifest = JSON.parse(dec.plaintext.toString('utf8'));
    } catch {
      return { ok: false, code: 'ECORRUPT', error: `Remote snapshot "${key}" contains invalid JSON` };
    }
  } else {
    if (rawObj.length > MAX_MANIFEST_BYTES) {
      return { ok: false, code: 'ECORRUPT', error: `Remote snapshot "${key}" exceeds maximum manifest size` };
    }
    try {
      manifest = JSON.parse(rawObj.toString('utf8'));
    } catch {
      return { ok: false, code: 'ECORRUPT', error: `Remote snapshot "${key}" contains invalid JSON` };
    }
    manifest = normalizePlaintextManifestForLocal(manifest, homeDir);
  }

  if (!manifest || !isSupportedBackupSchema(manifest.schema) || manifest.id !== snapId || !Array.isArray(manifest.entries)) {
    return { ok: false, code: 'ECORRUPT', error: `Remote snapshot "${key}" failed manifest validation` };
  }
  for (const entry of manifest.entries) {
    if (!validateManifestEntry(entry)) {
      return { ok: false, code: 'ECORRUPT', error: `Remote snapshot "${key}" has malformed entry` };
    }
  }

  const cachedManifestText = JSON.stringify(manifest, null, 2) + '\n';
  if (Buffer.byteLength(cachedManifestText, 'utf8') > MAX_MANIFEST_BYTES) {
    return {
      ok: false,
      code: 'EFBIG',
      error: `Remote snapshot "${key}" exceeds maximum local manifest size (${MAX_MANIFEST_BYTES} bytes) after path expansion`,
    };
  }

  let downloadedBlobs = 0;
  let deduplicatedBlobs = 0;
  let entryIdx = 0;
  for (const entry of manifest.entries) {
    if (entryIdx > 0 && entryIdx % 16 === 0) await yieldToEventLoop();
    entryIdx += 1;
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote pull aborted' };
    if (entry.kind !== 'file' || !SHA256_RE.test(String(entry.sha256 || ''))) continue;
    const blobRes = await ensureVerifiedPulledBlob(adapter, auth, entry, snapId, storeDir, pulledRoot, pulledBlobsDir, saltBuf);
    if (!blobRes.ok) return blobRes;
    downloadedBlobs += blobRes.downloaded;
    deduplicatedBlobs += blobRes.deduplicated;
  }
  await yieldToEventLoop();
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote pull aborted' };

  const destSnapDir = path.join(pulledRoot, 'machines', mId, 'snapshots');
  fs.mkdirSync(destSnapDir, { recursive: true, mode: 0o700 });
  writeFileAtomic(path.join(destSnapDir, `${snapId}.json`), cachedManifestText, {
    mode: 0o600,
    mkdir: false,
    tmpPrefix: '.hm-pulled-snap',
  });
  return { ok: true, skip: false, machineId: mId, downloadedBlobs, deduplicatedBlobs };
}

/**
 * Pull encrypted (or plaintext) manifests and blobs from an offsite remote into `<storeDir>/remote-cache/pulled/`.
 *
 * @param {string | null | undefined} remoteName
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature backup-store
 * @boundary Downloads, decrypts, and SHA-256-verifies offsite snapshots and blobs into the local pulled remote cache.
 */
export async function pullBackupRemote(remoteName, opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote pull aborted' };
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const resolved = resolveConfiguredRemote(remoteName, opts);
  if (!resolved.ok) return resolved;
  const remote = resolved.remote;
  const storeDir = getBackupStoreDir(opts);
  const adapter = opts.adapter || createRemoteAdapter(remote, { ...opts, persist: opts.persist ?? false });

  try {
    const metaRes = await readRemoteMetaJson(adapter);
    if (!metaRes.ok) return metaRes;
    if (!metaRes.meta) {
      return { ok: false, code: 'ENOENT', error: `Remote "${remote.name}" has no meta.json yet` };
    }
    const auth = resolveRemoteAuth(remote, metaRes.meta, opts);
    if (!auth.ok) return auth;

    let filterMachine = null;
    if (opts.machineId !== undefined && opts.machineId !== null) {
      const trimmedMachine = typeof opts.machineId === 'string' ? opts.machineId.trim() : '';
      if (!trimmedMachine || !isValidMachineId(trimmedMachine)) {
        return { ok: false, code: 'EINVAL', error: `Invalid machineId filter "${String(opts.machineId)}"` };
      }
      filterMachine = trimmedMachine;
    }

    const cacheId = computePulledRemoteCacheId(remote, metaRes.meta);
    const pulledRoot = path.join(storeDir, 'remote-cache', 'pulled', cacheId);
    const pulledBlobsDir = path.join(pulledRoot, 'blobs');
    fs.mkdirSync(pulledBlobsDir, { recursive: true, mode: 0o700 });
    const metaFingerprint = computeRemoteMetaFingerprint(remote, metaRes.meta);
    writeFileAtomic(
      path.join(pulledRoot, '.hm-remote-meta.json'),
      JSON.stringify({ remoteName: remote.name, type: remote.type, target: remote.target, metaFingerprint }, null, 2) + '\n',
      { mode: 0o600, mkdir: false, tmpPrefix: '.hm-pulled-meta' }
    );

    const homeDir = path.resolve(opts.homeDir || os.homedir());
    const machines = new Set();
    let pulledSnapshots = 0;
    let downloadedBlobs = 0;
    let deduplicatedBlobs = 0;
    const saltBuf = auth.mode === 'encrypted' ? Buffer.from(auth.meta.remoteSalt, 'hex') : null;
    const pullCtx = { filterMachine, homeDir, storeDir, pulledRoot, pulledBlobsDir, saltBuf, signal };
    /** @type {any} */
    let pullError = null;
    let snapIdx = 0;

    await forEachRemoteKeyPage(adapter, filterMachine ? `machines/${filterMachine}/snapshots/` : 'machines/', async (page) => {
      for (const key of page) {
        if (snapIdx > 0 && snapIdx % 16 === 0) await yieldToEventLoop();
        snapIdx += 1;
        const itemRes = await pullSingleRemoteSnapshot(adapter, auth, key, pullCtx);
        if (!itemRes.ok) {
          pullError = itemRes;
          return false;
        }
        if (!itemRes.skip) {
          machines.add(itemRes.machineId);
          pulledSnapshots += 1;
          downloadedBlobs += itemRes.downloadedBlobs;
          deduplicatedBlobs += itemRes.deduplicatedBlobs;
        }
      }
      return true;
    });
    if (pullError) return pullError;
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote pull aborted' };

    if (remote.metaFingerprint !== metaFingerprint) {
      const fpRes = await recordRemoteMetaFingerprint(remote, metaFingerprint, opts);
      if (!fpRes?.ok) {
        return fpRes?.code ? fpRes : { ok: false, code: 'EIO', error: `Failed to persist metadata fingerprint for "${remote.name}"` };
      }
    }

    return {
      ok: true,
      remote: remote.name,
      pulledRoot,
      machines: [...machines].sort(),
      pulledSnapshots,
      downloadedBlobs,
      deduplicatedBlobs,
    };
  } catch (err) {
    return {
      ok: false,
      code: signal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError' ? 'EABORTED' : err?.code || 'EIO',
      error: err?.message || String(err),
    };
  }
}
