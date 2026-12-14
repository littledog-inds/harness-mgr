import path from 'node:path';
import { IS_WIN } from '../platform.js';

export const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)$/;

export function resolveResolvablePathDir(rawPath, isDir = false) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  // Preserve leading/trailing spaces on POSIX where they are valid path characters; trim on Windows.
  const candidate = IS_WIN ? rawPath.trim() : rawPath;
  if (IS_WIN) {
    const trimmedStart = candidate.trimStart();
    if (/^[\\/]{2}/.test(trimmedStart) && !/^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(trimmedStart)) return null;
    // Require a drive-qualified local path on Windows (reject drive-relative `\tools\bin`).
    if (!/^(?:[\\/]{2}\?[\\/])?[A-Za-z]:[\\/]/.test(candidate)) return null;
  } else if (!path.isAbsolute(candidate)) {
    return null;
  }
  const rawDir = isDir ? candidate : path.dirname(candidate);
  if (!rawDir || rawDir === '.') return null;
  // Check PATH delimiter and control characters on the actual directory to be persisted (not the executable filename).
  if (rawDir.includes(path.delimiter) || /[\0\r\n\t\x01-\x1f\x7f]/.test(rawDir)) return null;
  // Decline ambiguous `..` segments using native separators only.
  const sepRe = IS_WIN ? /[\\/]+/ : /\/+/;
  if (rawDir.split(sepRe).includes('..')) return null;
  const normalizedDir = path.normalize(rawDir);
  if (!normalizedDir || normalizedDir === '.' || path.parse(normalizedDir).root === normalizedDir) return null;
  // Decline POSIX shared world-writable temporary root directories (`/tmp`, `/var/tmp`, `/dev/shm`).
  if (!IS_WIN && POSIX_SHARED_TMP_ROOT_RE.test(normalizedDir)) return null;
  return normalizedDir;
}
