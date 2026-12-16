// @ts-check
// Mark-and-sweep offsite remote garbage collection with configurable N-day grace window (#648).
// Fails closed if any machine manifest cannot be read, decrypted, or validated.

import os from 'node:os';
import { MAX_MANIFEST_BYTES, validateManifestEntry } from './backup.js';
import {
  OBJ_KIND_GC,
  OBJ_KIND_MANIFEST,
  computeRemoteBlobName,
  decryptEnvelope,
  encryptEnvelope,
} from './backup-crypto.js';
import { isSupportedBackupSchema } from './backup-manifest-v2.js';
import { DEFAULT_GC_GRACE_DAYS, createRemoteAdapter, forEachRemoteKeyPage } from './backup-remote.js';
import {
  SHA256_RE,
  SNAPSHOT_KEY_RE,
  computeRemoteMetaFingerprint,
  ensureRemoteStoreMigrated,
  normalizePlaintextManifestForLocal,
  readRemoteMetaJson,
  reloadAndVerifyRemoteRegistration,
  resolveConfiguredRemote,
  resolveRemoteAuth,
} from './backup-remote-auth.js';

const MS_PER_DAY = 86_400_000;
const yieldToEventLoop = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Read, decrypt, validate, and mark referenced blob keys for a single remote snapshot manifest.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {string} key
 * @param {Buffer | null} saltBuf
 * @param {Set<string>} referenced
 * @param {AbortSignal | null} signal
 * @returns {Promise<{ ok: true } | { ok: false, code: string, error: string }>}
 */
async function collectSingleManifestRefs(adapter, auth, key, saltBuf, referenced, signal) {
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote GC aborted' };
  const m = SNAPSHOT_KEY_RE.exec(key);
  if (!m) {
    return {
      ok: false,
      code: 'EGCBLOCKED',
      error: `Remote GC aborted: unexpected or malformed entry under machines/: "${key}"`,
    };
  }
  const [, mId, snapId, ext] = m;
  if (auth.mode === 'encrypted' && ext !== 'enc') {
    return {
      ok: false,
      code: 'EGCBLOCKED',
      error: `Remote GC aborted: unexpected non-encrypted manifest "${key}" in encrypted remote`,
    };
  }
  if (auth.mode !== 'encrypted' && ext !== 'json') {
    return {
      ok: false,
      code: 'EGCBLOCKED',
      error: `Remote GC aborted: unexpected non-JSON manifest "${key}" in plaintext remote`,
    };
  }
  const rawObj = await adapter.get(key);
  if (!rawObj) {
    return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" could not be read` };
  }
  let manifest;
  if (auth.mode === 'encrypted') {
    const dec = /** @type {any} */ (decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_MANIFEST, `manifest:${mId}:${snapId}`, rawObj));
    if (!dec.ok) {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: failed to decrypt "${key}" (${dec.error})` };
    }
    if (dec.plaintext.length > MAX_MANIFEST_BYTES) {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" exceeds size limit` };
    }
    try {
      manifest = JSON.parse(dec.plaintext.toString('utf8'));
    } catch {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" is corrupt JSON` };
    }
  } else {
    if (rawObj.length > MAX_MANIFEST_BYTES) {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" exceeds size limit` };
    }
    try {
      manifest = JSON.parse(rawObj.toString('utf8'));
    } catch {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" is corrupt JSON` };
    }
  }
  if (!manifest || !isSupportedBackupSchema(manifest.schema) || manifest.id !== snapId || !Array.isArray(manifest.entries)) {
    return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" has invalid schema or ID` };
  }
  const entriesToCheck =
    auth.mode === 'plaintext'
      ? normalizePlaintextManifestForLocal(manifest, os.homedir()).entries
      : manifest.entries;
  if (!Array.isArray(entriesToCheck)) {
    return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" has malformed entries` };
  }
  for (const entry of entriesToCheck) {
    if (!validateManifestEntry(entry)) {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" has malformed entry` };
    }
    if (entry.kind !== 'file') {
      if (entry.remoteBlobSha256 !== undefined || (entry.sha256 !== undefined && entry.sha256 !== null)) {
        return {
          ok: false,
          code: 'EGCBLOCKED',
          error: `Remote GC aborted: non-file entry in "${key}" carries blob hash fields`,
        };
      }
      continue;
    }
    if (auth.mode === 'plaintext' && entry.remoteBlobSha256 !== undefined && !SHA256_RE.test(String(entry.remoteBlobSha256))) {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest "${key}" has invalid remoteBlobSha256` };
    }
    if (auth.mode === 'encrypted') {
      const blobName = computeRemoteBlobName(/** @type {Buffer} */ (auth.masterKey), /** @type {Buffer} */ (saltBuf), entry.sha256);
      referenced.add(`blobs/${blobName}.enc`);
    } else {
      if (!SHA256_RE.test(String(entry.remoteBlobSha256 || ''))) {
        return {
          ok: false,
          code: 'EGCBLOCKED',
          error: `Remote GC aborted: plaintext manifest "${key}" is missing valid remoteBlobSha256`,
        };
      }
      referenced.add(`blobs/${entry.remoteBlobSha256}.txt`);
    }
  }
  return { ok: true };
}

/**
 * Verify and collect referenced remote blob keys across every machine snapshot manifest.
 * Fails closed (`EGCBLOCKED`) if any manifest or entry is missing, undecryptable, or malformed.
 *
 * @param {any} adapter
 * @param {any} auth
 * @param {AbortSignal | null} [signal]
 * @returns {Promise<{ ok: true, referenced: Set<string> } | { ok: false, code: string, error: string }>}
 */
async function collectReferencedRemoteBlobs(adapter, auth, signal = null) {
  if (signal?.aborted) return { ok: false, code: 'EABORTED', error: 'Remote GC aborted' };
  const referenced = new Set();
  const saltBuf = auth.mode === 'encrypted' ? Buffer.from(auth.meta.remoteSalt, 'hex') : null;
  let machineIdx = 0;
  /** @type {any} */
  let markError = null;
  try {
    await forEachRemoteKeyPage(adapter, 'machines/', async (page) => {
      for (const key of page) {
        if (machineIdx > 0 && machineIdx % 32 === 0) await yieldToEventLoop();
        machineIdx += 1;
        const res = await collectSingleManifestRefs(adapter, auth, key, saltBuf, referenced, signal);
        if (!res.ok) {
          markError = res;
          return false;
        }
      }
      return true;
    });
  } catch (err) {
    return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: manifest listing failed (${err.message})` };
  }
  if (markError) return markError;
  return { ok: true, referenced };
}

/**
 * Mark-and-sweep remote GC across all machine manifests with an N-day grace window (`graceDays`, default 7).
 * Fails closed without deleting any blobs if any machine manifest cannot be read, decrypted, or validated.
 *
 * @param {string | null | undefined} remoteName
 * @param {Record<string, any>} [opts]
 * @returns {Promise<Record<string, any>>}
 * @feature backup-store
 * @boundary Marks referenced blobs across all machine manifests and sweeps unreferenced blobs only after the configured grace window expires.
 */
export async function gcBackupRemote(remoteName, opts = {}) {
  const migGuard = ensureRemoteStoreMigrated(opts);
  if (!migGuard.ok) return migGuard;
  const resolved = resolveConfiguredRemote(remoteName, opts);
  if (!resolved.ok) return resolved;
  const remote = resolved.remote;
  const adapter = opts.adapter || createRemoteAdapter(remote, opts);
  if (adapter.supportsRemoteLock === false) {
    return {
      ok: false,
      code: 'ENOTSUP',
      error: `Remote GC aborted: "${remote.name}" (${remote.type}) lacks cross-writer coordination for safe orphan deletion`,
    };
  }

  const abortErr = () => ({ ok: false, code: 'EABORTED', error: 'Remote GC aborted' });
  if (opts.signal?.aborted) return abortErr();

  const expectedRemote = opts.expectedRemote || remote;
  const nowMs = Number.isFinite(Number(opts.nowMs)) ? Number(opts.nowMs) : Date.now();

  const withLock = typeof adapter.withMutationLock === 'function' ? (/** @type {any} */ fn) => adapter.withMutationLock(fn) : (/** @type {any} */ fn) => fn();

  return withLock(async () => {
    if (opts.signal?.aborted) return abortErr();
    const regVerify = reloadAndVerifyRemoteRegistration(expectedRemote, opts);
    if (!regVerify.ok) return regVerify;
    const freshRemote = regVerify.remote;
    if (expectedRemote.metaFingerprint && freshRemote.metaFingerprint && expectedRemote.metaFingerprint !== freshRemote.metaFingerprint) {
      return {
        ok: false,
        code: 'EGCBLOCKED',
        error: `Remote GC aborted: metadata fingerprint mismatch for "${freshRemote.name}" (expected ${expectedRemote.metaFingerprint}, got ${freshRemote.metaFingerprint}); refusing to sweep replaced remote generation.`,
      };
    }
    const expectedFp = freshRemote.metaFingerprint || expectedRemote.metaFingerprint || null;
    const rawGrace = opts.graceDays !== undefined ? Number(opts.graceDays) : Number(freshRemote.graceDays ?? DEFAULT_GC_GRACE_DAYS);
    const graceDays = Number.isInteger(rawGrace) && rawGrace >= 0 ? rawGrace : DEFAULT_GC_GRACE_DAYS;
    const metaRes = await readRemoteMetaJson(adapter);
    if (!metaRes.ok) return metaRes;
    if (!metaRes.meta) {
      if (expectedFp) {
        return {
          ok: false,
          code: 'EGCBLOCKED',
          error: `Remote GC aborted: remote "${freshRemote.name}" is missing meta.json expected by local registration`,
        };
      }
      return { ok: true, remote: freshRemote.name, graceDays, referencedCount: 0, deletedBlobs: [], graceRetainedBlobs: [] };
    }
    const loadedFp = computeRemoteMetaFingerprint(freshRemote, metaRes.meta);
    if (!expectedFp || loadedFp !== expectedFp) {
      return {
        ok: false,
        code: 'EGCBLOCKED',
        error: !expectedFp
          ? `Remote GC aborted: remote "${freshRemote.name}" has initialized metadata but no registered fingerprint; push or reconnect before running GC.`
          : `Remote GC aborted: metadata fingerprint mismatch for "${freshRemote.name}" (expected ${expectedFp}, got ${loadedFp}); refusing to sweep replaced remote generation.`,
      };
    }
    const auth = resolveRemoteAuth(freshRemote, metaRes.meta, opts);
    if (!auth.ok) return auth;

    // Enumerate own blobs BEFORE manifests (inside lock) so concurrent writers' blobs are never deleted mid-push.
    /** @type {string[]} */
    const remoteBlobs = [];
    try {
      await forEachRemoteKeyPage(adapter, 'blobs/', (page) => {
        for (const k of page) remoteBlobs.push(k);
      }, { ownOnly: true });
    } catch (err) {
      return { ok: false, code: 'EGCBLOCKED', error: `Remote GC aborted: blob listing failed (${err.message})` };
    }

    const markRes = await collectReferencedRemoteBlobs(adapter, auth, opts.signal || null);
    if (!markRes.ok) return markRes;
    const { referenced } = markRes;

    const gcKey = auth.mode === 'encrypted' ? 'gc/orphans.enc' : 'gc/orphans.json';
    /** @type {Record<string, string>} */
    let firstSeen = {};
    const existingGc = await adapter.get(gcKey);
    if (existingGc) {
      try {
        let gcJson = existingGc.toString('utf8');
        if (auth.mode === 'encrypted') {
          const decGc = decryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_GC, 'gc:orphans', existingGc);
          if (!decGc.ok) return { ok: false, code: 'EGCBLOCKED', error: 'Remote GC aborted: cannot decrypt gc/orphans ledger' };
          gcJson = decGc.plaintext.toString('utf8');
        }
        const parsed = JSON.parse(gcJson);
        if (parsed && typeof parsed.firstSeen === 'object' && !Array.isArray(parsed.firstSeen)) {
          firstSeen = { ...parsed.firstSeen };
        }
      } catch {
        return { ok: false, code: 'EGCBLOCKED', error: 'Remote GC aborted: corrupt gc/orphans ledger' };
      }
    }

    const remoteBlobSet = new Set(remoteBlobs);
    for (const trackedKey of Object.keys(firstSeen)) {
      if (!remoteBlobSet.has(trackedKey) || referenced.has(trackedKey)) {
        delete firstSeen[trackedKey];
      }
    }

    const deletedBlobs = [];
    const graceRetainedBlobs = [];
    const graceMs = graceDays * MS_PER_DAY;

    if (typeof adapter.beginBatch === 'function') await adapter.beginBatch();
    try {
      await yieldToEventLoop();
      if (opts.signal?.aborted) return abortErr();
      for (let i = 0; i < remoteBlobs.length; i += 1) {
        if (i > 0 && i % 16 === 0) {
          await yieldToEventLoop();
        }
        if (opts.signal?.aborted) return abortErr();
        const blobKey = remoteBlobs[i];
        if (referenced.has(blobKey)) continue;
        if (!firstSeen[blobKey]) {
          firstSeen[blobKey] = new Date(nowMs).toISOString();
        }
        const seenMs = Date.parse(firstSeen[blobKey]);
        const ageMs = Number.isFinite(seenMs) ? nowMs - seenMs : 0;
        if (ageMs >= graceMs) {
          if (opts.signal?.aborted) return abortErr();
          await adapter.del(blobKey);
          delete firstSeen[blobKey];
          deletedBlobs.push(blobKey);
        } else {
          graceRetainedBlobs.push({ key: blobKey, firstSeen: firstSeen[blobKey] });
        }
      }
      await yieldToEventLoop();
      if (opts.signal?.aborted) return abortErr();

      const gcPayload = Buffer.from(JSON.stringify({ version: 1, firstSeen }, null, 2) + '\n', 'utf8');
      const outGc =
        auth.mode === 'encrypted'
          ? encryptEnvelope(/** @type {Buffer} */ (auth.masterKey), OBJ_KIND_GC, 'gc:orphans', gcPayload)
          : gcPayload;
      await adapter.put(gcKey, outGc);

      if (typeof adapter.commitBatch === 'function') {
        await adapter.commitBatch(`hm backup gc (${deletedBlobs.length} swept)`);
      }
    } catch (err) {
      return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
    }

    return {
      ok: true,
      remote: remote.name,
      graceDays,
      referencedCount: referenced.size,
      deletedBlobs,
      graceRetainedBlobs,
    };
  });
}
