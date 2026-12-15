import path from 'node:path';

const IS_WIN_HOST = process.platform === 'win32';

/**
 * Convert Windows backslashes to POSIX forward slashes.
 *
 * @param {unknown} p
 * @returns {string}
 */
export function toForwardSlashes(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/') : '';
}

/**
 * Normalize a filesystem directory path for deduplication (case-insensitive on Windows, case-sensitive on Linux).
 *
 * @param {string} p
 * @param {{ isWin?: boolean, preserveWinDriveRoot?: boolean, literal?: boolean }} [opts]
 * @returns {string}
 */
export function normalizeFsPath(p, opts = {}) {
  if (!p) return '';
  const cleaned = opts?.literal ? String(p) : String(p).replace(/^"|"$/g, '').trim();
  if (!cleaned) return '';
  let resolved;
  try {
    resolved = path.resolve(cleaned);
  } catch {
    resolved = cleaned;
  }
  const minKeepLen = opts?.preserveWinDriveRoot ? 3 : 1;
  const trimmed = resolved.length > minKeepLen ? resolved.replace(/[\\/]+$/, '') : resolved;
  const useWin = typeof opts?.isWin === 'boolean' ? opts.isWin : IS_WIN_HOST;
  return useWin ? trimmed.toLowerCase() : trimmed;
}
