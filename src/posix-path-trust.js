import fs from 'node:fs';
import path from 'node:path';

/**
 * No other user can replace any component of `dirPath`: each one, symlinks and their targets included,
 * belongs to us or root, and is not group- or world-writable unless sticky (like `/tmp`). No group is
 * exempt, since membership cannot be established.
 * Components are walked in filesystem order: a symlink is followed before any later `..` applies.
 * @param {string} dirPath
 * @param {number | null} uid
 */
export function isTrustedPathChain(dirPath, uid) {
  const absolute = path.isAbsolute(dirPath) ? dirPath : `${process.cwd()}/${dirPath}`;
  const pending = absolute.split('/');
  let current = '/';
  let links = 0;
  while (pending.length > 0) {
    const part = pending.shift();
    if (!part || part === '.') continue;
    if (part === '..') {
      current = path.dirname(current);
      continue;
    }
    const next = path.join(current, part);
    const st = fs.lstatSync(next);
    if (uid !== null && st.uid !== uid && st.uid !== 0) return false;
    if (st.isSymbolicLink()) {
      if (++links > 16) return false;
      const target = fs.readlinkSync(next);
      if (target.startsWith('/')) current = '/';
      pending.unshift(...target.split('/'));
      continue;
    }
    if ((st.mode & 0o022) !== 0 && (st.mode & 0o1000) === 0) return false;
    current = next;
  }
  return true;
}
