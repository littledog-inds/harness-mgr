// @ts-check
import fs from 'node:fs';

/**
 * @typedef {{ isSymbolicLink?: () => boolean, isDirectory?: () => boolean, isFile?: () => boolean }} DirentLike
 * @typedef {{ isSymbolicLink: boolean, isDirectory: boolean, isFile: boolean, missing?: boolean, error?: any }} DirentKind
 */

/**
 * Classify a directory entry safely, verifying Windows `Dirent` directories via `lstatSync`
 * because Node 20 on Windows reports directory junctions as `isDirectory() === true` and
 * `isSymbolicLink() === false`. Also resolves `DT_UNKNOWN` entries where neither flag is set.
 *
 * @param {DirentLike | null | undefined} ent
 * @param {string} fullPath
 * @param {{ platform?: string, lstatSync?: (p: string) => DirentLike }} [opts]
 * @returns {DirentKind}
 */
export function classifyDirentSync(ent, fullPath, opts = {}) {
  if (ent?.isSymbolicLink?.()) {
    return { isSymbolicLink: true, isDirectory: false, isFile: false };
  }
  const isDir = Boolean(ent?.isDirectory?.());
  const isFile = Boolean(ent?.isFile?.());
  const platform = typeof opts?.platform === 'string' ? opts.platform : process.platform;
  if ((platform === 'win32' && isDir) || (!isDir && !isFile)) {
    const lstatSync = typeof opts?.lstatSync === 'function' ? opts.lstatSync : fs.lstatSync;
    try {
      const st = lstatSync(fullPath);
      const stSym = Boolean(st?.isSymbolicLink?.());
      return {
        isSymbolicLink: stSym,
        isDirectory: !stSym && Boolean(st?.isDirectory?.()),
        isFile: !stSym && Boolean(st?.isFile?.()),
      };
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { isSymbolicLink: false, isDirectory: false, isFile: false, missing: true };
      }
      return { isSymbolicLink: false, isDirectory: false, isFile: false, error: err };
    }
  }
  return { isSymbolicLink: false, isDirectory: isDir, isFile: !isDir && isFile };
}

/**
 * Async counterpart to `classifyDirentSync`.
 *
 * @param {DirentLike | null | undefined} ent
 * @param {string} fullPath
 * @param {{ platform?: string, lstat?: (p: string) => Promise<DirentLike> }} [opts]
 * @returns {Promise<DirentKind>}
 */
export async function classifyDirentAsync(ent, fullPath, opts = {}) {
  if (ent?.isSymbolicLink?.()) {
    return { isSymbolicLink: true, isDirectory: false, isFile: false };
  }
  const isDir = Boolean(ent?.isDirectory?.());
  const isFile = Boolean(ent?.isFile?.());
  const platform = typeof opts?.platform === 'string' ? opts.platform : process.platform;
  if ((platform === 'win32' && isDir) || (!isDir && !isFile)) {
    const lstat = typeof opts?.lstat === 'function' ? opts.lstat : fs.promises.lstat;
    try {
      const st = await lstat(fullPath);
      const stSym = Boolean(st?.isSymbolicLink?.());
      return {
        isSymbolicLink: stSym,
        isDirectory: !stSym && Boolean(st?.isDirectory?.()),
        isFile: !stSym && Boolean(st?.isFile?.()),
      };
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        return { isSymbolicLink: false, isDirectory: false, isFile: false, missing: true };
      }
      return { isSymbolicLink: false, isDirectory: false, isFile: false, error: err };
    }
  }
  return { isSymbolicLink: false, isDirectory: isDir, isFile: !isDir && isFile };
}
