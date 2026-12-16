// @ts-check
// Zero-dependency encryption (scrypt / random keyfile -> HKDF -> AES-256-GCM + HMAC-SHA256)
// and fail-closed plaintext redaction pipeline for offsite backup remotes (#648).

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { isBinaryBuffer, resolveBackupConfigDir } from './backup.js';
import { decodeBackupTextBuffer, isBinaryBufferForBackup, isShellMaskTarget } from './backup-catalog-helpers.js';
import { validateAncestorsNoSymlinkEscape } from './backup-export-helpers.js';
import { detectPlaintextSecrets, redactDotfileContent } from './dotfiles.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { scanForSurvivingSecrets } from './repro/redact.js';
import { maskShellSecrets } from './shell-profiles/mask.js';

export const ENVELOPE_MAGIC = Buffer.from('HMB2', 'ascii');
export const ENVELOPE_VERSION = 2;
export const OBJ_KIND_BLOB = 1;
export const OBJ_KIND_MANIFEST = 2;
export const OBJ_KIND_GC = 3;

const HEADER_LEN = 4 + 1 + 1 + 16 + 12; // magic(4) + ver(1) + kind(1) + salt(16) + iv(12) = 34
const TAG_LEN = 16;
const KEY_LEN = 32;
const KEYFILE_MAGIC = 'hm-backup-key-v2';

export const DEFAULT_SCRYPT_PARAMS = Object.freeze({
  N: 32768,
  r: 8,
  p: 1,
  maxmem: 64 * 1024 * 1024,
});

/**
 * Validate `scrypt` parameters against safe bounds (power-of-two `N` in [1024, 131072]).
 *
 * @param {unknown} raw
 * @returns {{ N: number, r: number, p: number, maxmem: number }}
 */
export function normalizeScryptParams(raw) {
  const src = raw && typeof raw === 'object' ? /** @type {Record<string, unknown>} */ (raw) : {};
  const N = Number(src.N ?? DEFAULT_SCRYPT_PARAMS.N);
  const r = Number(src.r ?? DEFAULT_SCRYPT_PARAMS.r);
  const p = Number(src.p ?? DEFAULT_SCRYPT_PARAMS.p);
  if (!Number.isInteger(N) || N < 1024 || N > 131072 || (N & (N - 1)) !== 0) {
    throw new Error(`Invalid scrypt cost N=${String(src.N)}`);
  }
  if (!Number.isInteger(r) || r < 1 || r > 16) {
    throw new Error(`Invalid scrypt block size r=${String(src.r)}`);
  }
  if (!Number.isInteger(p) || p < 1 || p > 4) {
    throw new Error(`Invalid scrypt parallelization p=${String(src.p)}`);
  }
  const maxmem = Math.max(64 * 1024 * 1024, 256 * N * r);
  return { N, r, p, maxmem };
}

/**
 * Derive a 32-byte master key from a passphrase using `crypto.scryptSync`.
 *
 * @param {string} passphrase
 * @param {Buffer} saltBuf
 * @param {unknown} [params]
 * @returns {Buffer}
 * @feature backup-store
 * @boundary Derives a 256-bit backup master key from a user passphrase with scrypt without persisting the passphrase.
 */
export function deriveMasterKeyFromPassphrase(passphrase, saltBuf, params = DEFAULT_SCRYPT_PARAMS) {
  if (typeof passphrase !== 'string' || !passphrase) {
    throw new Error('Passphrase must be a non-empty string');
  }
  if (!Buffer.isBuffer(saltBuf) || saltBuf.length < 16) {
    throw new Error('Remote salt must be at least 16 bytes');
  }
  const safe = normalizeScryptParams(params);
  return crypto.scryptSync(Buffer.from(passphrase, 'utf8'), saltBuf, KEY_LEN, {
    N: safe.N,
    r: safe.r,
    p: safe.p,
    maxmem: safe.maxmem,
  });
}

/** Generate a fresh 32-byte cryptographically random master key. */
export function generateMasterKey() {
  return crypto.randomBytes(KEY_LEN);
}

/**
 * Resolve `<configDir>/backup-keys` (kept strictly outside any synced offsite remote directory).
 *
 * @param {Record<string, any>} [opts]
 * @returns {string}
 */
export function getBackupKeysDir(opts = {}) {
  return path.join(resolveBackupConfigDir(opts), 'backup-keys');
}

/**
 * Atomically write a 32-byte keyfile with `0600` permissions after rejecting symlink ancestors.
 *
 * @param {string} keyPath
 * @param {Buffer} masterKey
 * @feature backup-store
 * @boundary Persists 32-byte backup encryption keyfiles atomically with 0600 permissions outside synced remote folders.
 */
export function writeKeyfileAtomic(keyPath, masterKey, opts = {}) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_LEN) {
    throw new Error('Master key must be exactly 32 bytes');
  }
  const absPath = path.resolve(keyPath);
  const dir = path.dirname(absPath);
  const rootDir = path.parse(dir).root;
  const baseDir = path.dirname(dir);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (baseDir && baseDir !== dir && baseDir !== rootDir) {
    const realBase = fs.realpathSync(baseDir);
    const anc = validateAncestorsNoSymlinkEscape(path.join(realBase, path.basename(dir)), realBase);
    if (!anc.ok) throw new Error(anc.error);
  }
  const dirStat = fs.lstatSync(dir);
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    throw new Error(`Refused symlinked key directory: ${dir}`);
  }
  const payload = JSON.stringify({ format: KEYFILE_MAGIC, keyHex: masterKey.toString('hex') }, null, 2) + '\n';
  writeFileAtomic(absPath, payload, {
    mode: 0o600,
    mkdir: false,
    tmpPrefix: '.hm-key',
    ...(opts.exclusive ? { expectedHash: null } : {}),
  });
}

/**
 * Read a 32-byte keyfile without following symlinks. Supports JSON (`keyHex`) or raw 64-char hex.
 *
 * @param {string} keyPath
 * @returns {{ ok: true, key: Buffer } | { ok: false, code: string, error: string }}
 */
export function readKeyfile(keyPath) {
  if (typeof keyPath !== 'string' || !keyPath.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Keyfile path is required' };
  }
  const read = readRegularFileNoFollowSafe(path.resolve(keyPath.trim()), { maxBytes: 4096 });
  if (read.status !== 'ok') {
    return {
      ok: false,
      code: read.status === 'missing' ? 'ENOENT' : 'EACCES',
      error: `Cannot read keyfile "${keyPath}" (${read.status})`,
    };
  }
  const trimmed = read.raw.trim();
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return { ok: true, key: Buffer.from(trimmed, 'hex') };
  }
  try {
    const parsed = JSON.parse(trimmed);
    if (parsed?.format === KEYFILE_MAGIC && typeof parsed.keyHex === 'string' && /^[0-9a-f]{64}$/i.test(parsed.keyHex)) {
      return { ok: true, key: Buffer.from(parsed.keyHex, 'hex') };
    }
  } catch {
    // Fall through to structured error below.
  }
  return { ok: false, code: 'ECORRUPT', error: `Invalid backup keyfile format in "${keyPath}"` };
}

/**
 * Format a printable recovery kit string with a 4-byte SHA-256 checksum (`HMRK-<hex-groups>-<chk>`).
 *
 * @param {{ remoteName: string, masterKey: Buffer, remoteSalt?: Buffer }} params
 * @returns {{ recoveryKey: string, text: string }}
 */
export function formatRecoveryKit({ remoteName, masterKey }) {
  if (!Buffer.isBuffer(masterKey) || masterKey.length !== KEY_LEN) {
    throw new Error('Master key must be 32 bytes');
  }
  const hex = masterKey.toString('hex').toUpperCase();
  const chk = crypto.createHash('sha256').update(masterKey).digest('hex').slice(0, 8).toUpperCase();
  const groups = hex.match(/.{1,8}/g) || [];
  const recoveryKey = `HMRK-${groups.join('-')}-${chk}`;
  const text = [
    `Recovery Kit for remote "${remoteName}"`,
    'Store this recovery key in a password manager (NOT inside the synced backup folder):',
    `  ${recoveryKey}`,
  ].join('\n');
  return { recoveryKey, text };
}

/**
 * Parse and checksum-verify a recovery kit string (`HMRK-...`) or 64-char hex key.
 *
 * @param {string} rawText
 * @returns {{ ok: true, key: Buffer } | { ok: false, error: string }}
 */
export function parseRecoveryKey(rawText) {
  const cleaned = String(rawText || '').trim().toUpperCase();
  if (/^[0-9A-F]{64}$/.test(cleaned)) {
    return { ok: true, key: Buffer.from(cleaned, 'hex') };
  }
  const match = /^HMRK-([0-9A-F-]{64,80})-([0-9A-F]{8})$/.exec(cleaned);
  if (!match) return { ok: false, error: 'Invalid recovery key format (expected HMRK-...)' };
  const hex = match[1].replace(/-/g, '');
  if (!/^[0-9A-F]{64}$/.test(hex)) return { ok: false, error: 'Recovery key payload must be 256 bits' };
  const key = Buffer.from(hex, 'hex');
  const expected = crypto.createHash('sha256').update(key).digest('hex').slice(0, 8).toUpperCase();
  if (!crypto.timingSafeEqual(Buffer.from(match[2], 'utf8'), Buffer.from(expected, 'utf8'))) {
    return { ok: false, error: 'Recovery key checksum mismatch' };
  }
  return { ok: true, key };
}

/**
 * Derive a 32-byte subkey via HKDF-SHA256 (`crypto.hkdfSync`).
 *
 * @param {Buffer} masterKey
 * @param {Buffer} salt
 * @param {string} info
 * @returns {Buffer}
 */
export function deriveSubkey(masterKey, salt, info) {
  return Buffer.from(crypto.hkdfSync('sha256', masterKey, salt, Buffer.from(info, 'utf8'), KEY_LEN));
}

/**
 * Compute keyed HMAC-SHA256 remote blob filename so identical content deduplicates across machines
 * without leaking plaintext SHA-256 hashes.
 *
 * @param {Buffer} masterKey
 * @param {Buffer} remoteSalt
 * @param {string} plaintextSha256
 * @returns {string}
 */
export function computeRemoteBlobName(masterKey, remoteSalt, plaintextSha256) {
  const hmacKey = deriveSubkey(masterKey, remoteSalt, 'hm-backup-v2:blob-name-hmac');
  return crypto.createHmac('sha256', hmacKey).update(String(plaintextSha256).toLowerCase(), 'utf8').digest('hex');
}

/**
 * Compute a non-secret verification tag for `meta.json` so wrong keys/passphrases fail fast.
 *
 * @param {Buffer} masterKey
 * @param {Buffer} remoteSalt
 * @returns {string}
 */
export function computeKeyCheck(masterKey, remoteSalt) {
  const checkKey = deriveSubkey(masterKey, remoteSalt, 'hm-backup-v2:key-check');
  return crypto.createHmac('sha256', checkKey).update('hm-backup-v2-key-check', 'utf8').digest('hex');
}

/**
 * Constant-time verification of a master key against `meta.keyCheck`.
 *
 * @param {Buffer} masterKey
 * @param {Buffer} remoteSalt
 * @param {string} expectedHex
 * @returns {boolean}
 */
export function verifyKeyCheck(masterKey, remoteSalt, expectedHex) {
  if (typeof expectedHex !== 'string' || !/^[0-9a-f]{64}$/i.test(expectedHex)) return false;
  const actual = Buffer.from(computeKeyCheck(masterKey, remoteSalt), 'hex');
  const expected = Buffer.from(expectedHex, 'hex');
  return actual.length === expected.length && crypto.timingSafeEqual(actual, expected);
}

/**
 * Encrypt an object using HKDF per-object subkey + AES-256-GCM authenticated with header + context AAD.
 *
 * @param {Buffer} masterKey
 * @param {number} kind
 * @param {string} contextInfo
 * @param {Buffer} plaintextBuf
 * @returns {Buffer}
 * @feature backup-store
 * @boundary Encrypts backup blobs and manifests with HKDF per-object subkeys and AES-256-GCM authenticated against object context AAD.
 */
export function encryptEnvelope(masterKey, kind, contextInfo, plaintextBuf) {
  const objSalt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const subkey = deriveSubkey(masterKey, objSalt, `hm-backup-v2:enc:${contextInfo}`);
  const header = Buffer.concat([ENVELOPE_MAGIC, Buffer.from([ENVELOPE_VERSION, kind]), objSalt, iv]);
  const aad = Buffer.concat([header, Buffer.from(contextInfo, 'utf8')]);
  const cipher = crypto.createCipheriv('aes-256-gcm', subkey, iv);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(plaintextBuf), cipher.final()]);
  const tag = cipher.getAuthTag();
  return Buffer.concat([header, tag, ciphertext]);
}

/**
 * Decrypt and authenticate an `HMB2` envelope against expected kind and context AAD.
 *
 * @param {Buffer} masterKey
 * @param {number} expectedKind
 * @param {string} contextInfo
 * @param {Buffer} envelopeBuf
 * @returns {{ ok: true, plaintext: Buffer } | { ok: false, code: 'EBADKEY' | 'ECORRUPT', error: string }}
 */
export function decryptEnvelope(masterKey, expectedKind, contextInfo, envelopeBuf) {
  if (!Buffer.isBuffer(envelopeBuf) || envelopeBuf.length < HEADER_LEN + TAG_LEN) {
    return { ok: false, code: 'ECORRUPT', error: 'Encrypted object is truncated or malformed' };
  }
  if (envelopeBuf.toString('ascii', 0, 4) !== 'HMB2') {
    return { ok: false, code: 'ECORRUPT', error: 'Encrypted object has invalid magic header' };
  }
  if (envelopeBuf[4] !== ENVELOPE_VERSION || envelopeBuf[5] !== expectedKind) {
    return { ok: false, code: 'ECORRUPT', error: 'Encrypted object has unexpected version or kind' };
  }
  const header = envelopeBuf.subarray(0, HEADER_LEN);
  const objSalt = envelopeBuf.subarray(6, 22);
  const iv = envelopeBuf.subarray(22, 34);
  const tag = envelopeBuf.subarray(HEADER_LEN, HEADER_LEN + TAG_LEN);
  const ciphertext = envelopeBuf.subarray(HEADER_LEN + TAG_LEN);
  const subkey = deriveSubkey(masterKey, objSalt, `hm-backup-v2:enc:${contextInfo}`);
  const aad = Buffer.concat([header, Buffer.from(contextInfo, 'utf8')]);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', subkey, iv);
    decipher.setAAD(aad);
    decipher.setAuthTag(tag);
    const plaintext = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    return { ok: true, plaintext };
  } catch {
    return { ok: false, code: 'EBADKEY', error: `Failed to decrypt or authenticate ${contextInfo} (wrong key or tampered object)` };
  }
}

/**
 * Fail-closed redaction pipeline for `--plaintext` Git backup mode.
 * Applies shell masking + strict dotfile redaction, then verifies zero secrets survive via
 * both `detectPlaintextSecrets` and `scanForSurvivingSecrets`.
 *
 * @param {Buffer} rawBuf
 * @param {string} entryPath
 * @param {string | null} [category]
 * @param {{ homeDir?: string }} [opts]
 * @returns {{ ok: true, buffer: Buffer, redacted: boolean } | { ok: false, code: 'ESECRET', reason: string, error: string }}
 * @feature secret-redaction
 * @boundary Enforces strict dotfile redaction plus fail-closed detectPlaintextSecrets and scanForSurvivingSecrets checks before plaintext Git push.
 */
export function redactAndVerifyPlaintextEntry(rawBuf, entryPath, category = null, opts = {}) {
  if (isBinaryBufferForBackup(rawBuf, isBinaryBuffer, entryPath, category)) {
    return {
      ok: false,
      code: 'ESECRET',
      reason: 'binary-not-allowed',
      error: `Plaintext remote refused binary file "${entryPath}" (use encrypted remote for binary artifacts).`,
    };
  }
  const homeDir = opts.homeDir || os.homedir();
  const { text } = decodeBackupTextBuffer(rawBuf, entryPath, category);
  const isShell = isShellMaskTarget(entryPath, category);
  const preMasked = isShell ? maskShellSecrets(text) : text;
  const redRes = redactDotfileContent(preMasked, entryPath, { homeDir });
  if (redRes.refused) {
    return {
      ok: false,
      code: 'ESECRET',
      reason: redRes.refused,
      error: `Plaintext remote refused "${entryPath}": redaction failed (${redRes.refused}).`,
    };
  }
  const candidate = redRes.content;
  if (detectPlaintextSecrets(candidate, entryPath)) {
    return {
      ok: false,
      code: 'ESECRET',
      reason: 'secret-survived-redaction',
      error: `Plaintext remote refused "${entryPath}": detectPlaintextSecrets flagged surviving secret content.`,
    };
  }
  const trimmed = candidate.trimStart();
  let scanText = candidate;
  if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
    try {
      // Single-line compact JSON avoids redactYamlSecretBlocks false-positiving on pretty-printed `"[REDACTED]"` values.
      scanText = JSON.stringify(JSON.parse(candidate));
    } catch {
      // Unparseable JSON falls through to raw scanning so any surviving secret or malformed secret fragment fails closed.
      scanText = candidate;
    }
  }
  const surviving = scanForSurvivingSecrets(scanText, { label: entryPath });
  if (!surviving.ok) {
    return {
      ok: false,
      code: 'ESECRET',
      reason: surviving.findings[0]?.kind || 'secret-survived-redaction',
      error: `Plaintext remote refused "${entryPath}": surviving secret detected (${surviving.findings[0]?.kind || 'secret'}).`,
    };
  }
  return {
    ok: true,
    buffer: Buffer.from(candidate, 'utf8'),
    redacted: candidate !== text,
  };
}

/**
 * Verify a sanitized manifest object contains no surviving plaintext secrets before `--plaintext` Git push.
 *
 * @param {Record<string, any>} manifestObj
 * @returns {{ ok: true, jsonText: string } | { ok: false, code: 'ESECRET', error: string }}
 */
export function verifyPlaintextManifestSafe(manifestObj) {
  const jsonText = JSON.stringify(manifestObj, null, 2) + '\n';
  if (detectPlaintextSecrets(jsonText, 'manifest.json')) {
    return { ok: false, code: 'ESECRET', error: 'Plaintext remote refused manifest: detectPlaintextSecrets flagged sensitive content.' };
  }
  const surviving = scanForSurvivingSecrets(jsonText, { label: 'manifest.json' });
  if (!surviving.ok) {
    return { ok: false, code: 'ESECRET', error: `Plaintext remote refused manifest (${surviving.findings[0]?.kind || 'secret'}).` };
  }
  return { ok: true, jsonText };
}
