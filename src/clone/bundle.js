// @ts-check
// Portable Gold Setup bundle (.hmbundle) encryption, integrity verification, and atomic 0600 file I/O (#664).
// Zero runtime dependencies: uses Node built-in node:crypto (AES-256-GCM + scrypt) and node:zlib.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';
import { readRegularFileNoFollowSafe, writeFileAtomic } from '../fs-safe.js';
import { scanForSurvivingSecrets } from '../repro/redact.js';

export const BUNDLE_FORMAT = 'hm-setup-bundle';
export const BUNDLE_SCHEMA_VERSION = 2;
export const MAX_BUNDLE_FILE_BYTES = 32 * 1024 * 1024;
export const MAX_PAYLOAD_BYTES = 64 * 1024 * 1024;
export const MAX_PASSPHRASE_FILE_BYTES = 4096;

const DEFAULT_SCRYPT_N = 16384;
const DEFAULT_SCRYPT_R = 8;
const DEFAULT_SCRYPT_P = 1;
const MAX_SCRYPT_N = 65536;
const MAX_SCRYPT_R = 16;
const MAX_SCRYPT_P = 4;
const SCRYPT_KEY_LEN = 32;
const SCRYPT_MAXMEM = 128 * 1024 * 1024;
const isPowerOfTwo = (n) => Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
const SHA256_RE = /^[0-9a-f]{64}$/;

/**
 * @param {string | Buffer} data
 * @returns {string}
 */
export function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

const EXACT_ENV_PLACEHOLDER_RE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

/**
 * Normalize exact `${ENV_VAR}` placeholders in a scan-only copy so redaction idempotency
 * verifies no real secret survives while still preserving `${VAR}` templates in redacted bundles.
 *
 * @param {string} rawText
 * @returns {string}
 */
function stripSafePlaceholdersForScan(rawText) {
  return String(rawText)
    .replace(/:\s*"\$\{[A-Za-z_][A-Za-z0-9_]*\}"/g, ':"[REDACTED]"')
    .replace(/([ \t]*=[ \t]*)"\$\{[A-Za-z_][A-Za-z0-9_]*\}"(?=[ \t]*(?:[#;\r\n]|$))/gm, '$1"[REDACTED]"')
    .replace(/([ \t]*=[ \t]*)\$\{[A-Za-z_][A-Za-z0-9_]*\}(?=[ \t]*(?:[#;\r\n]|$))/gm, '$1[REDACTED]');
}

/**
 * Verify a redacted setup payload contains no surviving secrets or raw home paths before writing unencrypted.
 *
 * @param {any} payload
 * @param {{ homeDir?: string | null }} [opts]
 * @feature secret-redaction
 * @boundary Fails closed if any unredacted credential, private key, JWT, or home path survives inside a redacted setup bundle.
 */
export function assertRedactedPayloadClean(payload, opts = {}) {
  const serialized = JSON.stringify(payload);
  /** @type {Array<{ kind: string, label: string }>} */
  const findings = [];

  if (opts.homeDir) {
    const rawHome = String(opts.homeDir);
    const jsonEscapedHome = JSON.stringify(rawHome).slice(1, -1);
    const posixHome = rawHome.replace(/\\/g, '/');
    if (
      serialized.includes(rawHome) ||
      (jsonEscapedHome && serialized.includes(jsonEscapedHome)) ||
      (posixHome && serialized.includes(posixHome))
    ) {
      findings.push({ kind: 'home-path', label: 'setup-bundle' });
    }
  }

  // Scan metadata with exact `${VAR}` placeholders in MCP env objects normalized in a clone only.
  const metaClone = JSON.parse(serialized);
  if (Array.isArray(metaClone?.files)) {
    for (const f of metaClone.files) {
      if (f && typeof f === 'object') f.content = '';
    }
  }
  const cloneSkills = metaClone?.inventory?.skills || metaClone?.skills;
  if (Array.isArray(cloneSkills?.custom)) {
    for (const sk of cloneSkills.custom) {
      if (Array.isArray(sk?.files)) {
        for (const sf of sk.files) {
          if (sf && typeof sf === 'object') sf.content = '';
        }
      }
    }
  }
  const cloneMcpDefs = Array.isArray(metaClone?.inventory?.mcps?.definitions)
    ? metaClone.inventory.mcps.definitions
    : Array.isArray(metaClone?.mcps)
      ? metaClone.mcps
      : [];
  for (const m of cloneMcpDefs) {
    for (const mapObj of [m?.server?.env, m?.server?.headers]) {
      if (!mapObj || typeof mapObj !== 'object') continue;
      for (const [k, v] of Object.entries(mapObj)) {
        if (typeof v === 'string' && EXACT_ENV_PLACEHOLDER_RE.test(v.trim())) {
          mapObj[k] = '[REDACTED]';
        }
      }
    }
  }
  const metaScan = scanForSurvivingSecrets(JSON.stringify(metaClone), { label: 'setup-bundle-meta' });
  findings.push(...(metaScan?.findings || []));

  // Scan every unescaped file and custom skill file directly (avoids JSON-escaping regex artifacts).
  for (const f of Array.isArray(payload?.files) ? payload.files : []) {
    if (typeof f?.content !== 'string') continue;
    const scanText = stripSafePlaceholdersForScan(f.content);
    const res = scanForSurvivingSecrets(scanText, { label: String(f.logicalPath || 'setup-file') });
    findings.push(...(res?.findings || []));
  }
  const rawSkills = payload?.inventory?.skills || payload?.skills;
  for (const sk of Array.isArray(rawSkills?.custom) ? rawSkills.custom : []) {
    for (const sf of Array.isArray(sk?.files) ? sk.files : []) {
      if (typeof sf?.content !== 'string') continue;
      const scanText = stripSafePlaceholdersForScan(sf.content);
      const res = scanForSurvivingSecrets(scanText, { label: `skill:${sk.name}/${sf.relPath}` });
      findings.push(...(res?.findings || []));
    }
  }

  if (findings.length > 0) {
    const err = Object.assign(
      new Error(`Refused to emit redacted setup bundle: detected surviving sensitive pattern (${findings[0].kind}).`),
      { code: 'SECRET_LEAK_BLOCKED', findings }
    );
    throw err;
  }
}

/**
 * @param {string} profile
 * @param {string} mode
 * @returns {Buffer}
 */
function buildBundleAad(profile, mode) {
  return Buffer.from(`${BUNDLE_FORMAT}:v${BUNDLE_SCHEMA_VERSION}:${profile}:${mode}`, 'utf8');
}

/**
 * Encode a Gold Setup payload into a versioned `.hmbundle` JSON envelope (AES-256-GCM encrypted by default,
 * or gzipped plaintext when `redacted: true` and no passphrase is supplied).
 *
 * @param {any} payload
 * @param {{
 *   mode?: 'encrypted' | 'redacted',
 *   passphrase?: string | null,
 *   profile?: string,
 *   host?: string,
 *   summary?: Record<string, any>,
 *   note?: string | null,
 *   homeDir?: string | null,
 *   scryptN?: number,
 * }} [opts]
 * @returns {Record<string, any>}
 * @feature backup-store
 * @feature secret-redaction
 * @boundary Serializes and optionally encrypts (AES-256-GCM + scrypt) a Gold Setup bundle; unencrypted output is allowed only for verified --redacted bundles.
 */
export function encodeSetupBundle(payload, opts = {}) {
  const profile = String(opts.profile || payload?.profile || 'gold');
  const host = String(opts.host || payload?.source?.hostAlias || 'default-host');
  const mode = opts.mode === 'redacted' ? 'redacted' : 'encrypted';
  const passphrase = typeof opts.passphrase === 'string' ? opts.passphrase : '';

  if (mode === 'redacted') {
    assertRedactedPayloadClean(payload, { homeDir: opts.homeDir || null });
  }
  if (mode === 'encrypted' && !passphrase) {
    throw Object.assign(
      new Error('Encryption passphrase is required unless `--redacted` is specified.'),
      { code: 'PASSPHRASE_REQUIRED' }
    );
  }

  const jsonBytes = Buffer.from(JSON.stringify(payload), 'utf8');
  if (jsonBytes.length > MAX_PAYLOAD_BYTES) {
    throw Object.assign(
      new Error(`Setup bundle payload exceeds maximum size (${jsonBytes.length} > ${MAX_PAYLOAD_BYTES} bytes).`),
      { code: 'PAYLOAD_TOO_LARGE' }
    );
  }
  const compressed = zlib.gzipSync(jsonBytes, { level: 6 });
  const payloadSha256 = sha256Hex(jsonBytes);
  const baseEnvelope = {
    format: BUNDLE_FORMAT,
    schemaVersion: BUNDLE_SCHEMA_VERSION,
    createdAt: payload?.createdAt || new Date().toISOString(),
    profile,
    host,
    mode,
    redacted: mode === 'redacted',
    encrypted: Boolean(passphrase),
    ...(opts.note ? { note: String(opts.note).slice(0, 200) } : {}),
    summary: opts.summary || {},
  };

  if (!passphrase) {
    return {
      ...baseEnvelope,
      payloadEncoding: 'gzip+base64',
      payloadSha256,
      payload: compressed.toString('base64'),
    };
  }

  const N =
    isPowerOfTwo(opts.scryptN) && opts.scryptN >= 1024 && opts.scryptN <= MAX_SCRYPT_N
      ? opts.scryptN
      : DEFAULT_SCRYPT_N;
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const aad = buildBundleAad(profile, mode);
  const key = crypto.scryptSync(passphrase, salt, SCRYPT_KEY_LEN, {
    N,
    r: DEFAULT_SCRYPT_R,
    p: DEFAULT_SCRYPT_P,
    maxmem: SCRYPT_MAXMEM,
  });
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', key, iv);
    cipher.setAAD(aad);
    const ciphertext = Buffer.concat([cipher.update(compressed), cipher.final()]);
    const tag = cipher.getAuthTag();
    return {
      ...baseEnvelope,
      payloadEncoding: 'gzip+aes-256-gcm',
      payloadSha256,
      kdf: {
        algorithm: 'scrypt',
        N,
        r: DEFAULT_SCRYPT_R,
        p: DEFAULT_SCRYPT_P,
        keyLen: SCRYPT_KEY_LEN,
        salt: salt.toString('base64'),
      },
      cipher: {
        algorithm: 'aes-256-gcm',
        iv: iv.toString('base64'),
        tag: tag.toString('base64'),
      },
      payload: ciphertext.toString('base64'),
    };
  } finally {
    key.fill(0);
  }
}

/**
 * Verify per-file SHA-256 hashes inside a decoded setup payload.
 *
 * @param {any} payload
 */
function verifyDecodedPayloadIntegrity(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw Object.assign(new Error('Setup bundle payload must be a JSON object.'), { code: 'INVALID_BUNDLE' });
  }
  const files = Array.isArray(payload.files) ? payload.files : [];
  for (const f of files) {
    if (!f || typeof f.content !== 'string' || typeof f.sha256 !== 'string' || !SHA256_RE.test(f.sha256)) {
      throw Object.assign(new Error(`Invalid file entry in setup bundle: ${String(f?.logicalPath || '(unknown)')}`), {
        code: 'ECORRUPT',
      });
    }
    const actual = sha256Hex(Buffer.from(f.content, 'utf8'));
    if (actual !== f.sha256) {
      throw Object.assign(new Error(`SHA-256 mismatch for ${String(f.logicalPath || 'bundle file')}.`), {
        code: 'ECORRUPT',
      });
    }
  }
  const customSkills = Array.isArray(payload.inventory?.skills?.custom) ? payload.inventory.skills.custom : [];
  for (const sk of customSkills) {
    for (const sf of Array.isArray(sk?.files) ? sk.files : []) {
      if (typeof sf?.content !== 'string' || typeof sf?.sha256 !== 'string' || sha256Hex(Buffer.from(sf.content, 'utf8')) !== sf.sha256) {
        throw Object.assign(new Error(`SHA-256 mismatch in custom skill "${String(sk?.name || 'unknown')}".`), {
          code: 'ECORRUPT',
        });
      }
    }
  }
}

/**
 * Decode, decrypt (when encrypted), and integrity-verify a `.hmbundle` envelope.
 *
 * @param {string | Buffer} rawInput
 * @param {{ passphrase?: string | null, requireEncrypted?: boolean }} [opts]
 * @returns {{ envelope: Record<string, any>, payload: Record<string, any> }}
 * @feature backup-store
 * @boundary Parses and decrypts (AES-256-GCM) a Gold Setup bundle with bounded decompression and SHA-256 verification.
 */
export function decodeSetupBundle(rawInput, opts = {}) {
  const text = Buffer.isBuffer(rawInput) ? rawInput.toString('utf8') : String(rawInput || '');
  let env;
  try {
    env = JSON.parse(text);
  } catch (err) {
    throw Object.assign(new Error(`Invalid setup bundle JSON: ${err instanceof Error ? err.message : String(err)}`), {
      code: 'INVALID_BUNDLE',
    });
  }
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw Object.assign(new Error('Setup bundle root must be a JSON object.'), { code: 'INVALID_BUNDLE' });
  }
  if (env.format !== BUNDLE_FORMAT || env.schemaVersion !== BUNDLE_SCHEMA_VERSION) {
    throw Object.assign(
      new Error(`Unsupported setup bundle format/version (${String(env.format || 'unknown')} v${String(env.schemaVersion ?? '?')}).`),
      { code: 'INVALID_BUNDLE' }
    );
  }
  if (typeof env.payload !== 'string' || !env.payload) {
    throw Object.assign(new Error('Setup bundle is missing payload data.'), { code: 'INVALID_BUNDLE' });
  }

  const requireEncrypted = opts.requireEncrypted !== undefined ? Boolean(opts.requireEncrypted) : Boolean(opts.passphrase);
  if (requireEncrypted && env.encrypted !== true) {
    throw Object.assign(
      new Error('Refused unencrypted setup bundle when encrypted bundle or passphrase verification is required.'),
      { code: 'INVALID_BUNDLE' }
    );
  }

  let compressed;
  if (env.encrypted) {
    const passphrase = typeof opts.passphrase === 'string' ? opts.passphrase : '';
    if (!passphrase) {
      throw Object.assign(new Error('This setup bundle is encrypted; pass `--passphrase-file <path>` or set `HM_SETUP_PASSPHRASE`.'), {
        code: 'PASSPHRASE_REQUIRED',
      });
    }
    const kdf = env.kdf;
    const cipherSpec = env.cipher;
    if (
      !kdf || kdf.algorithm !== 'scrypt' ||
      !isPowerOfTwo(kdf.N) || kdf.N < 1024 || kdf.N > MAX_SCRYPT_N ||
      !Number.isInteger(kdf.r) || kdf.r < 1 || kdf.r > MAX_SCRYPT_R ||
      !Number.isInteger(kdf.p) || kdf.p < 1 || kdf.p > MAX_SCRYPT_P ||
      kdf.N * kdf.r * 128 > SCRYPT_MAXMEM ||
      kdf.keyLen !== SCRYPT_KEY_LEN ||
      typeof kdf.salt !== 'string' ||
      !cipherSpec || cipherSpec.algorithm !== 'aes-256-gcm' ||
      typeof cipherSpec.iv !== 'string' || typeof cipherSpec.tag !== 'string'
    ) {
      throw Object.assign(new Error('Setup bundle has invalid encryption metadata.'), { code: 'INVALID_BUNDLE' });
    }
    const salt = Buffer.from(kdf.salt, 'base64');
    const iv = Buffer.from(cipherSpec.iv, 'base64');
    const tag = Buffer.from(cipherSpec.tag, 'base64');
    const ciphertext = Buffer.from(env.payload, 'base64');
    if (salt.length < 8 || iv.length !== 12 || tag.length !== 16) {
      throw Object.assign(new Error('Setup bundle has malformed IV/salt/tag length.'), { code: 'INVALID_BUNDLE' });
    }
    let key;
    try {
      key = crypto.scryptSync(passphrase, salt, SCRYPT_KEY_LEN, {
        N: kdf.N,
        r: kdf.r,
        p: kdf.p,
        maxmem: SCRYPT_MAXMEM,
      });
    } catch (err) {
      throw Object.assign(
        new Error(`Setup bundle KDF parameters rejected: ${err instanceof Error ? err.message : String(err)}`),
        { code: 'INVALID_BUNDLE' }
      );
    }
    try {
      const decipher = crypto.createDecipheriv('aes-256-gcm', key, iv);
      decipher.setAAD(buildBundleAad(String(env.profile || 'gold'), String(env.mode || 'encrypted')));
      decipher.setAuthTag(tag);
      compressed = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    } catch {
      throw Object.assign(new Error('Failed to decrypt setup bundle (wrong passphrase or tampered data).'), {
        code: 'DECRYPT_FAILED',
      });
    } finally {
      key.fill(0);
    }
  } else {
    if (env.redacted !== true || env.mode !== 'redacted') {
      throw Object.assign(new Error('Unencrypted setup bundles are permitted only in `--redacted` mode.'), {
        code: 'INVALID_BUNDLE',
      });
    }
    if (typeof env.payloadSha256 !== 'string' || !SHA256_RE.test(env.payloadSha256)) {
      throw Object.assign(new Error('Unencrypted setup bundle is missing required payloadSha256 integrity hash.'), {
        code: 'INVALID_BUNDLE',
      });
    }
    compressed = Buffer.from(env.payload, 'base64');
  }

  let jsonBytes;
  try {
    jsonBytes = zlib.gunzipSync(compressed, { maxOutputLength: MAX_PAYLOAD_BYTES });
  } catch {
    throw Object.assign(new Error('Failed to decompress setup bundle payload.'), { code: 'ECORRUPT' });
  }
  if (typeof env.payloadSha256 === 'string' && SHA256_RE.test(env.payloadSha256)) {
    const actualBuf = Buffer.from(sha256Hex(jsonBytes), 'utf8');
    const expectedBuf = Buffer.from(env.payloadSha256, 'utf8');
    if (actualBuf.length !== expectedBuf.length || !crypto.timingSafeEqual(actualBuf, expectedBuf)) {
      throw Object.assign(new Error('Setup bundle payload SHA-256 verification failed.'), { code: 'ECORRUPT' });
    }
  }

  let payload;
  try {
    payload = JSON.parse(jsonBytes.toString('utf8'));
  } catch {
    throw Object.assign(new Error('Decompressed setup bundle payload is not valid JSON.'), { code: 'ECORRUPT' });
  }
  verifyDecodedPayloadIntegrity(payload);
  return { envelope: env, payload };
}

/**
 * Atomically write a `.hmbundle` envelope with mode `0o600`, refusing symlinks.
 *
 * @param {string} outPath
 * @param {Record<string, any>} envelope
 * @returns {{ path: string, bytes: number, sha256: string }}
 * @feature config-writes
 * @boundary Writes .hmbundle files atomically with mode 0600 after refusing symlink destinations.
 */
export function writeSetupBundleFile(outPath, envelope) {
  const abs = path.resolve(outPath);
  try {
    const lst = fs.lstatSync(abs);
    if (lst.isSymbolicLink() || lst.isDirectory()) {
      throw Object.assign(new Error(`Refused unsafe setup bundle destination: ${abs}`), { code: 'EACCES' });
    }
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') throw err;
  }
  const body = `${JSON.stringify(envelope, null, 2)}\n`;
  writeFileAtomic(abs, body, { mode: 0o600, mkdir: true, fsync: true, tmpPrefix: '.hm-bundle' });
  return {
    path: abs,
    bytes: Buffer.byteLength(body, 'utf8'),
    sha256: sha256Hex(body),
  };
}

/**
 * Read a `.hmbundle` file safely without following symlinks and enforcing size limits.
 *
 * @param {string} bundlePath
 * @returns {string}
 */
export function readSetupBundleFile(bundlePath) {
  const abs = path.resolve(bundlePath);
  const res = readRegularFileNoFollowSafe(abs, { maxBytes: MAX_BUNDLE_FILE_BYTES });
  if (res.status === 'missing') {
    throw Object.assign(new Error(`Setup bundle not found: ${abs}`), { code: 'ENOENT' });
  }
  if (res.status === 'invalid') {
    throw Object.assign(new Error(`Refused symlinked or non-regular setup bundle path: ${abs}`), { code: 'EACCES' });
  }
  if (res.status !== 'ok' || res.truncated) {
    const reason = res.status === 'ok' && res.truncated ? 'exceeds 32 MiB limit' : res.status;
    throw Object.assign(new Error(`Unable to read setup bundle (${reason}): ${abs}`), {
      code: 'EIO',
    });
  }
  return res.raw;
}

/**
 * Read a passphrase from `--passphrase-file` safely (no symlinks, bounded size).
 *
 * @param {string} filePath
 * @returns {string}
 */
export function readPassphraseFromFile(filePath) {
  const abs = path.resolve(filePath);
  const res = readRegularFileNoFollowSafe(abs, { maxBytes: MAX_PASSPHRASE_FILE_BYTES });
  if (res.status === 'invalid') {
    throw Object.assign(new Error(`Refused symlinked or non-regular passphrase file: ${abs}`), { code: 'EACCES' });
  }
  if (res.status !== 'ok' || res.truncated) {
    throw Object.assign(new Error(`Failed to read passphrase file: ${abs}`), { code: 'INVALID_OPTION' });
  }
  const value = res.raw.replace(/[\r\n]+$/, '');
  if (!value) {
    throw Object.assign(new Error(`Passphrase file is empty: ${abs}`), { code: 'PASSPHRASE_REQUIRED' });
  }
  return value;
}
