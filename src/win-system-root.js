import fs from 'node:fs';

const NT_SYSTEM_ROOT_PATH = '\\\\?\\GLOBALROOT\\SystemRoot';
const TRUSTED_WIN_DRIVES = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const AUTHORITATIVE_WIN_ROOT_RE = /^([A-Za-z]):[\\/]([^\\/:*?"<>|]+)$/;
const SAFE_WIN_ROOT_DIR_RE = /^[A-Za-z0-9._ -]{1,64}$/;

/**
 * Resolve the authoritative Windows SystemRoot directly from the NT kernel `\SystemRoot`
 * object-manager symlink (`\\?\GLOBALROOT\SystemRoot`), independent of mutable env vars.
 * Returns a canonical `<Drive>:\<Dir>` path (e.g. `C:\Windows` or `D:\Windows`), or `null`.
 */
export function resolveAuthoritativeWindowsSystemRoot(opts = {}) {
  const fsOps = opts.fs || fs;
  const canQuery = opts.fs !== undefined || process.platform === 'win32';
  if (!canQuery) return null;
  const realpathFn =
    typeof fsOps.realpathSync?.native === 'function'
      ? fsOps.realpathSync.native
      : typeof fsOps.realpathSync === 'function'
        ? fsOps.realpathSync
        : null;
  if (!realpathFn) return null;

  try {
    const raw = String(realpathFn(NT_SYSTEM_ROOT_PATH) || '').trim();
    if (!raw) return null;
    const stripped = raw.replace(/^\\\\\?\\/, '').replace(/[\\/]+$/, '');
    const m = stripped.match(AUTHORITATIVE_WIN_ROOT_RE);
    if (!m) return null;
    const driveIdx = TRUSTED_WIN_DRIVES.indexOf(m[1].toUpperCase());
    if (driveIdx === -1) return null;
    const dir = m[2];
    if (!dir || dir === '.' || dir === '..' || dir.includes('..') || !SAFE_WIN_ROOT_DIR_RE.test(dir)) {
      return null;
    }
    return `${TRUSTED_WIN_DRIVES[driveIdx]}:\\${dir}`;
  } catch {
    return null;
  }
}

/**
 * Resolve `reg.exe` from the authoritative NT kernel `\\SystemRoot` only. `SystemRoot`/`windir` env
 * overrides are never trusted: when the kernel root cannot be verified this returns `null` (fail closed).
 * @param {{ fs?: any }} [opts]
 * @returns {string | null}
 */
export function resolveWindowsRegExe(opts = {}) {
  const authRoot = resolveAuthoritativeWindowsSystemRoot(opts);
  return authRoot ? `${authRoot}\\System32\\reg.exe` : null;
}
