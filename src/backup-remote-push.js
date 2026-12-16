// @ts-check
// Plaintext and encrypted snapshot upload helpers for offsite backup remotes (#648).
// Zero runtime npm dependencies.

import path from 'node:path';
import {
  MAX_FILE_BYTES,
  MAX_MANIFEST_BYTES,
  readAndVerifyBlob,
  resolveBackupConfigDir,
} from './backup.js';
import {
  OBJ_KIND_BLOB,
  OBJ_KIND_MANIFEST,
  computeRemoteBlobName,
  encryptEnvelope,
  getBackupKeysDir,
  readKeyfile,
} from './backup-crypto.js';
import {
  SHA256_RE,
  isRemoteBlobHealthy,
  isRemoteManifestHealthy,
  preparePlaintextSnapshotPreflight,
  prepareSinglePlaintextBlob,
  readPassphraseFromOpts,
  resolveRemoteAuth,
  validateKeyFileOutsideDirRemote,
  yieldToEventLoop,
} from './backup-remote-auth.js';
import { readRegularFileNoFollowSafe } from './fs-safe.js';

/**
 * Validate and prepare key/passphrase settings for `addBackupRemote` without creating new keyfiles yet.
 *
 * @param {any} candidate
 * @param {any | null} meta
 * @param {any} params
 * @param {Record<string, any>} opts
 * @returns {Record<string, any>}
 */
export function prepareAddRemoteAuth(candidate, meta, params, opts) {
  const plaintext = Boolean(params.plaintext);
  let keyFilePath = typeof opts.keyFile === 'string' && opts.keyFile.trim() ? path.resolve(opts.keyFile.trim()) : undefined;
  if (candidate.type === 'dir' && keyFilePath) {
    const kfGuard = validateKeyFileOutsideDirRemote(keyFilePath, candidate.target);
    if (!kfGuard.ok) return kfGuard;
  }
  const hasExplicitPassOpt =
    (typeof opts.passphraseFile === 'string' && Boolean(opts.passphraseFile.trim())) ||
    (typeof opts.passphrase === 'string' && opts.passphrase.length > 0);
  const hasRecoveryOpt = Boolean(
    (typeof opts.recoveryKeyFile === 'string' && opts.recoveryKeyFile.trim()) ||
    (typeof opts.recoveryKey === 'string' && opts.recoveryKey.trim())
  );
  if (plaintext && (keyFilePath || hasExplicitPassOpt || hasRecoveryOpt)) {
    return { ok: false, code: 'EINVAL', error: '--plaintext cannot be combined with --key-file, --passphrase-file, or --recovery-key-file' };
  }
  if (hasRecoveryOpt) {
    return {
      ok: false,
      code: 'EINVAL',
      error: 'Recovery key options (--recovery-key-file) are only supported with `hm backup remote connect`, not `add`.',
    };
  }
  if (meta) {
    const metaIsPlain = meta.encryption === 'plaintext';
    if (plaintext && !metaIsPlain) {
      return { ok: false, code: 'EBADKEY', error: 'Remote is encrypted, but --plaintext was requested' };
    }
    if (!plaintext && metaIsPlain) {
      return { ok: false, code: 'EBADKEY', error: 'Remote is plaintext, but encrypted mode was requested (pass --plaintext)' };
    }
  }
  let needCreateKeyfile = false;
  if (!plaintext) {
    const passRes = readPassphraseFromOpts(opts);
    if (!passRes.ok) {
      return { ok: false, code: /** @type {any} */ (passRes).code, error: /** @type {any} */ (passRes).error };
    }
    if (meta) {
      if (meta.kdf === 'scrypt' && keyFilePath) {
        return { ok: false, code: 'EINVAL', error: 'Remote uses scrypt passphrase encryption; --key-file cannot be used with a scrypt remote' };
      }
      if (meta.kdf === 'keyfile' && hasExplicitPassOpt) {
        return { ok: false, code: 'EINVAL', error: 'Remote uses keyfile encryption; --passphrase-file cannot be combined with a keyfile remote' };
      }
      const auth = resolveRemoteAuth({ ...candidate, keyFilePath }, meta, opts);
      if (!auth.ok) {
        return { ok: false, code: auth.code, error: auth.error };
      }
      if (meta.kdf === 'scrypt' || meta.kdf === 'keyfile') {
        candidate.kdf = meta.kdf;
      }
    } else if (keyFilePath && passRes.passphrase) {
      return {
        ok: false,
        code: 'EINVAL',
        error:
          'Conflicting encryption options: --key-file cannot be combined with --passphrase-file or HM_BACKUP_PASSPHRASE. Unset HM_BACKUP_PASSPHRASE or omit --key-file.',
      };
    } else if (!passRes.passphrase) {
      keyFilePath =
        keyFilePath ||
        path.join(getBackupKeysDir({ ...opts, configDir: opts.configDir ?? resolveBackupConfigDir(opts) }), `${candidate.name}.key`);
      const existing = /** @type {any} */ (readKeyfile(keyFilePath));
      if (existing.ok) {
        // Reuse valid keyfile intentionally supplied/pre-existing at keyFilePath.
      } else if (existing.code === 'ENOENT') {
        needCreateKeyfile = true;
      } else {
        return existing;
      }
      candidate.kdf = 'keyfile';
    } else {
      candidate.kdf = 'scrypt';
    }
  }
  return { ok: true, keyFilePath: !plaintext ? keyFilePath : undefined, needCreateKeyfile };
}

/**
 * Validate requested encryption options against remote `meta.json` when connecting a machine.
 *
 * @param {any} meta
 * @param {any} params
 * @param {Record<string, any>} opts
 * @param {string | undefined} rawKeyOpt
 * @returns {{ ok: true, metaIsPlain: boolean } | { ok: false, code: string, error: string }}
 */
export function validateConnectEncryptionOpts(meta, params, opts, rawKeyOpt) {
  const hasExplicitPassOpt =
    (typeof opts.passphraseFile === 'string' && Boolean(opts.passphraseFile.trim())) ||
    (typeof opts.passphrase === 'string' && opts.passphrase.length > 0);
  const hasRecoveryOpt = Boolean(
    (typeof opts.recoveryKeyFile === 'string' && opts.recoveryKeyFile.trim()) ||
    (typeof opts.recoveryKey === 'string' && opts.recoveryKey.trim())
  );
  const metaIsPlain = meta.encryption === 'plaintext';
  if (params.plaintext && !metaIsPlain) {
    return { ok: false, code: 'EBADKEY', error: 'Remote is encrypted, but --plaintext was requested' };
  }
  if (metaIsPlain && (rawKeyOpt || hasExplicitPassOpt || hasRecoveryOpt)) {
    return {
      ok: false,
      code: 'EINVAL',
      error: 'Remote is plaintext, so encryption options (--key-file, --passphrase-file, --recovery-key-file) cannot be combined with it',
    };
  }
  const hasEnvPass = typeof process.env.HM_BACKUP_PASSPHRASE === 'string' && process.env.HM_BACKUP_PASSPHRASE.length > 0;
  if (metaIsPlain && !params.plaintext && hasEnvPass) {
    return {
      ok: false,
      code: 'EINVAL',
      error: 'Remote is plaintext, but HM_BACKUP_PASSPHRASE is set without --plaintext. Pass --plaintext explicitly or unset HM_BACKUP_PASSPHRASE.',
    };
  }
  if (!metaIsPlain && meta.kdf === 'scrypt' && (rawKeyOpt || hasRecoveryOpt)) {
    return {
      ok: false,
      code: 'EINVAL',
      error: 'Remote uses scrypt passphrase encryption; --key-file and --recovery-key-file cannot be used with a scrypt remote',
    };
  }
  if (!metaIsPlain && meta.kdf === 'keyfile' && hasExplicitPassOpt) {
    return {
      ok: false,
      code: 'EINVAL',
      error: 'Remote uses keyfile encryption; --passphrase-file cannot be combined with a keyfile remote',
    };
  }
  return { ok: true, metaIsPlain };
}

/**
 * Redact, secret-check, and upload plaintext snapshots and blobs to a `--plaintext` Git remote.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {any[]} records
 * @param {{ storeDir: string, homeDir: string, machineId: string, existingKeys: Set<string> | null, selective: boolean, signal?: AbortSignal | null }} ctx
 * @returns {Promise<Record<string, any>>}
 */
export async function pushPlaintextSnapshots(adapter, auth, records, ctx) {
  const { storeDir, homeDir, machineId, existingKeys, selective, signal = null } = ctx;
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
  /** @type {Map<string, string>} */
  const verifiedBlobShas = new Map();
  /** @type {Array<{ snapId: string, manifestKey: string, manifestText: string, expectedSnap: Record<string, any>, fileEntries: Array<{ entry: any, remoteBlobSha: string }> }>} */
  const plans = [];
  for (const rec of records) {
    if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
    const prep = preparePlaintextSnapshotPreflight(rec.snapshot, storeDir, homeDir, verifiedBlobShas);
    if (!prep.ok) return prep;
    plans.push({
      snapId: rec.snapshot.id,
      manifestKey: `machines/${machineId}/snapshots/${rec.snapshot.id}.json`,
      manifestText: prep.manifestText,
      expectedSnap: prep.expectedSnap,
      fileEntries: prep.fileEntries,
    });
  }

  let uploadedBlobs = 0;
  let deduplicatedBlobs = 0;
  let uploadedSnapshots = 0;
  let skippedSnapshots = 0;
  const stagedKeys = new Set();

  if (typeof adapter.beginBatch === 'function') await adapter.beginBatch({ selective });
  try {
    let opCount = 0;
    for (const plan of plans) {
      for (const { entry, remoteBlobSha } of plan.fileEntries) {
        if (opCount > 0 && opCount % 16 === 0) await yieldToEventLoop();
        opCount += 1;
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
        const blobKey = `blobs/${remoteBlobSha}.txt`;
        if (stagedKeys.has(blobKey)) {
          deduplicatedBlobs += 1;
          continue;
        }
        const mayExist = existingKeys === null || existingKeys.has(blobKey);
        if (mayExist && (await isRemoteBlobHealthy(adapter, auth, blobKey, remoteBlobSha))) {
          stagedKeys.add(blobKey);
          deduplicatedBlobs += 1;
          continue;
        }
        const blobRes = prepareSinglePlaintextBlob(storeDir, entry, homeDir, remoteBlobSha);
        if (!blobRes.ok) return blobRes;
        await adapter.put(blobKey, blobRes.buffer);
        if (existingKeys) existingKeys.add(blobKey);
        stagedKeys.add(blobKey);
        uploadedBlobs += 1;
      }
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
      if (stagedKeys.has(plan.manifestKey)) {
        skippedSnapshots += 1;
        continue;
      }
      const snapMayExist = existingKeys === null || existingKeys.has(plan.manifestKey);
      if (snapMayExist && (await isRemoteManifestHealthy(adapter, auth, plan.manifestKey, machineId, plan.snapId, plan.expectedSnap))) {
        skippedSnapshots += 1;
        continue;
      }
      await adapter.put(plan.manifestKey, Buffer.from(plan.manifestText, 'utf8'));
      if (existingKeys) existingKeys.add(plan.manifestKey);
      stagedKeys.add(plan.manifestKey);
      uploadedSnapshots += 1;
    }
    if (typeof adapter.commitBatch === 'function') await adapter.commitBatch(`hm backup push (${machineId})`);
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
  return { ok: true, uploadedBlobs, deduplicatedBlobs, uploadedSnapshots, skippedSnapshots };
}

/**
 * Encrypt and stream local backup blobs and snapshot manifests to an encrypted offsite remote.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {Array<{ snapshot: any }>} records
 * @param {{ storeDir: string, machineId: string, existingKeys: Set<string> | null, selective: boolean, signal?: AbortSignal | null }} ctx
 * @returns {Promise<Record<string, any>>}
 */
export async function pushEncryptedSnapshots(adapter, auth, records, { storeDir, machineId, existingKeys, selective, signal = null }) {
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
  let uploadedBlobs = 0;
  let deduplicatedBlobs = 0;
  let uploadedSnapshots = 0;
  let skippedSnapshots = 0;
  const stagedKeys = new Set();
  if (typeof adapter.beginBatch === 'function') {
    await adapter.beginBatch({ selective });
  }
  try {
    const masterKey = /** @type {Buffer} */ (auth.masterKey);
    const saltBuf = Buffer.from(auth.meta.remoteSalt, 'hex');
    let opCount = 0;
    for (const rec of records) {
      if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
      const snap = rec.snapshot;
      const expectedManifest = { ...snap, machineId };
      const manifestBytes = Buffer.from(JSON.stringify(expectedManifest, null, 2) + '\n', 'utf8');
      if (manifestBytes.length > MAX_MANIFEST_BYTES) {
        return {
          ok: false,
          code: 'EFBIG',
          error: `Snapshot manifest "${snap.id}" exceeds maximum manifest size (${MAX_MANIFEST_BYTES} bytes)`,
        };
      }
      for (const entry of snap.entries || []) {
        if (opCount > 0 && opCount % 16 === 0) await yieldToEventLoop();
        opCount += 1;
        if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote push aborted' };
        if (entry.kind !== 'file' || !SHA256_RE.test(String(entry.sha256 || ''))) continue;
        const remoteBlobName = computeRemoteBlobName(masterKey, saltBuf, entry.sha256);
        const blobKey = `blobs/${remoteBlobName}.enc`;
        if (stagedKeys.has(blobKey)) {
          deduplicatedBlobs += 1;
          continue;
        }
        const blobMayExist = existingKeys === null || existingKeys.has(blobKey);
        if (blobMayExist && (await isRemoteBlobHealthy(adapter, auth, blobKey, entry.sha256, remoteBlobName))) {
          stagedKeys.add(blobKey);
          deduplicatedBlobs += 1;
          continue;
        }
        const verified = readAndVerifyBlob(storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: false });
        if (!verified.ok) {
          return { ok: false, code: 'ECORRUPT', error: `Cannot push snapshot "${snap.id}": ${verified.error}` };
        }
        const gzRead = /** @type {any} */ (readRegularFileNoFollowSafe(path.join(storeDir, 'blobs', `${entry.sha256}.gz`), {
          maxBytes: MAX_FILE_BYTES + 65536,
        }));
        if (gzRead.status !== 'ok' || gzRead.truncated) {
          return { ok: false, code: 'EIO', error: `Cannot read local blob for "${entry.path}"` };
        }
        const encrypted = encryptEnvelope(masterKey, OBJ_KIND_BLOB, `blob:${remoteBlobName}`, gzRead.bytes);
        await adapter.put(blobKey, encrypted);
        if (existingKeys) existingKeys.add(blobKey);
        stagedKeys.add(blobKey);
        uploadedBlobs += 1;
      }
      const snapKey = `machines/${machineId}/snapshots/${snap.id}.enc`;
      const snapMayExist = existingKeys === null || existingKeys.has(snapKey);
      if (stagedKeys.has(snapKey) || (snapMayExist && (await isRemoteManifestHealthy(adapter, auth, snapKey, machineId, snap.id, expectedManifest)))) {
        skippedSnapshots += 1;
        continue;
      }
      const encryptedManifest = encryptEnvelope(masterKey, OBJ_KIND_MANIFEST, `manifest:${machineId}:${snap.id}`, manifestBytes);
      await adapter.put(snapKey, encryptedManifest);
      if (existingKeys) existingKeys.add(snapKey);
      stagedKeys.add(snapKey);
      uploadedSnapshots += 1;
    }
    if (typeof adapter.commitBatch === 'function') {
      await adapter.commitBatch(`hm backup push (${machineId})`);
    }
    return { ok: true, uploadedBlobs, deduplicatedBlobs, uploadedSnapshots, skippedSnapshots };
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}
