import path from 'node:path';
import { isProtectedAuthFile } from './ecosystem/shared.js';

export const EXCLUDED_DIR_SEGMENTS = new Set(['.git', 'node_modules']);
export const AUTH_DIR_SEGMENTS = new Set(['.ssh', '.gnupg']);
const EXTRA_AUTH_BASENAMES = new Set([
  'hosts.yml',
  'authorized_keys',
  'known_hosts',
  'secring.gpg',
  'pubring.kbx',
  'trustdb.gpg',
  'id_rsa',
  'id_rsa.pub',
  'id_ed25519',
  'id_ed25519.pub',
  'id_ecdsa',
  'id_ecdsa.pub',
  'id_dsa',
  'id_dsa.pub',
]);
const EXTRA_AUTH_EXT_RE = /\.(?:gpg|asc|pgp|ppk|jks|keystore|kdbx)$/i;

const EPHEMERAL_CACHE_BASENAMES = new Set([
  'version-cache.json',
  'wsl-cache.json',
  'self-update-cache.json',
  'registry-cache.json',
  'node-lts.json',
]);
const EPHEMERAL_DIR_SEGMENTS = new Set(['registry-cache']);

const BINARY_EXT_RE =
  /\.(?:exe|dll|so|dylib|bin|node|wasm|o|obj|a|lib|zip|tar|gz|bz2|xz|7z|png|jpe?g|gif|webp|ico|pdf|mp3|mp4|wav|mov|avi|sqlite|sqlite3|db|pyc|pyo|class|jar)$/i;

function getPathSegmentsLower(absPath) {
  const parsed = path.parse(absPath);
  const rest = absPath.slice(parsed.root.length);
  return rest.split(/[\\/]+/).filter(Boolean).map((s) => s.toLowerCase());
}

/**
 * Returns true if `filePath` is a protected auth/credential/key file that must never be backed up or restored.
 *
 * @feature backup-store
 * @feature secret-redaction
 * @boundary Identifies protected credential, auth, and private key paths excluded from backup snapshots and restores.
 */
export function isProtectedBackupAuthPath(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return true;
  if (isProtectedAuthFile(filePath)) return true;
  const base = path.basename(filePath).toLowerCase();
  const baseTrimmed = base.trim();
  if (!baseTrimmed) return true;
  if (EXTRA_AUTH_BASENAMES.has(baseTrimmed)) return true;
  if (EXTRA_AUTH_EXT_RE.test(baseTrimmed)) return true;
  if (
    baseTrimmed.startsWith('id_rsa') ||
    baseTrimmed.startsWith('id_ed25519') ||
    baseTrimmed.startsWith('id_ecdsa') ||
    baseTrimmed.startsWith('id_dsa')
  ) {
    return true;
  }
  const segs = getPathSegmentsLower(path.resolve(filePath));
  for (const seg of segs) {
    if (AUTH_DIR_SEGMENTS.has(seg)) return true;
  }
  return false;
}

export function excludedBackupPathReason(absPath) {
  const segs = getPathSegmentsLower(absPath);
  for (const seg of segs) {
    if (EXCLUDED_DIR_SEGMENTS.has(seg)) return 'excluded-dir';
    if (EPHEMERAL_DIR_SEGMENTS.has(seg)) return 'ephemeral-cache';
  }

  if (isProtectedBackupAuthPath(absPath)) {
    return 'protected-auth';
  }

  const base = path.basename(absPath).toLowerCase().trim();
  if (EPHEMERAL_CACHE_BASENAMES.has(base) || base.endsWith('.log')) {
    return 'ephemeral-cache';
  }

  if (BINARY_EXT_RE.test(base)) {
    return 'binary';
  }

  return null;
}
