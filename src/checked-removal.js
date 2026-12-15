// Identity-checked deletion of leftover artifacts and skill trees (#259): split from auto-backup.js (#644).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_IDENTITY_ENTRIES = 100_000;

/** Which object sits at a path; files also pin size and mtime so a rewrite is noticed. */
function entryIdentity(st) {
  return st.isDirectory() ? `d:${st.dev}:${st.ino}` : `f:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`;
}

/**
 * Fingerprint of a path and, for a directory, everything under it. Symlinks are described, never
 * followed. Null when missing, unreadable, or too large to check.
 */
export async function treeIdentity(root, listed = null) {
  const hash = crypto.createHash('sha256');
  const stack = [root];
  let seen = 0;
  try {
    while (stack.length > 0) {
      const p = stack.pop();
      if (++seen > MAX_IDENTITY_ENTRIES) return null;
      if (seen % 500 === 0) await new Promise((resolve) => setImmediate(resolve));
      const st = fs.lstatSync(p, { bigint: true });
      listed?.push({ path: p, isDirectory: st.isDirectory(), id: entryIdentity(st) });
      // ctime catches rewrites that keep the size and restore the mtime.
      hash.update(`${p}\0${st.dev}:${st.ino}:${st.mode}:${st.size}:${st.mtimeNs}:${st.ctimeNs}\0`);
      if (st.isDirectory()) {
        for (const name of fs.readdirSync(p).sort()) stack.push(path.join(p, name));
      }
    }
  } catch {
    return null;
  }
  return hash.digest('hex');
}

/**
 * Remove exactly the listed entries, children first, with non-recursive `rmdir`: anything added
 * after the check keeps its directory (ENOTEMPTY) instead of being deleted unseen. Immediately
 * before each deletion the entry and every ancestor must still be the object that was checked, so
 * a swapped-in link is never followed.
 * @param {{ path: string, isDirectory: boolean, id: string }[]} listed Parents precede their children.
 * @feature backup-store
 * @boundary Deletes only the listed, identity-checked entries with unlink and non-recursive rmdir; never follows a link.
 */
export function removeListedTree(listed) {
  const checked = new Map(listed.map((e) => [e.path, e.id]));
  const verify = (p) => {
    if (entryIdentity(fs.lstatSync(p, { bigint: true })) !== checked.get(p)) {
      throw Object.assign(new Error(`Stopped: ${p} changed after it was checked`), { code: 'ECHANGED' });
    }
  };
  for (let i = listed.length - 1; i >= 0; i--) {
    const { path: target, isDirectory } = listed[i];
    for (let p = target; checked.has(p); p = path.dirname(p)) verify(p);
    if (isDirectory) fs.rmdirSync(target);
    else fs.unlinkSync(target);
  }
}

/**
 * Delete exactly the checked items (re-planning could pick an unchecked file), comparing each one
 * with its pre-backup identity immediately before removing it. A null identity proves nothing.
 * @param {any[]} items
 * @param {Map<string, string | null>} before
 * @param {(list: any[]) => { removedCount: number, freedBytes: number, errors: any[] }} remove
 * @param {AbortSignal | null} [signal]
 * @feature backup-store
 * @boundary Deletes leftover artifacts only when each still matches the identity recorded before its backup.
 */
export async function removeCheckedArtifacts(items, before, remove, signal = null) {
  const total = { removedCount: 0, freedBytes: 0, errors: [], changed: [], removedPaths: [] };
  for (const item of items) {
    const expected = before.get(item.path);
    const listed = [];
    const matches = Boolean(expected) && (await treeIdentity(item.path, listed)) === expected;
    // The scan yields: Ctrl+C may have arrived during it.
    if (signal?.aborted) break;
    if (!matches) {
      total.changed.push(item.path);
      continue;
    }
    let res;
    if (item.isDirectory) {
      try {
        removeListedTree(listed);
        res = { removedCount: 1, freedBytes: item.sizeBytes || 0, errors: [], removedPaths: [item.path] };
      } catch (err) {
        res = { removedCount: 0, freedBytes: 0, errors: [{ path: item.path, error: err.message, code: err.code, type: item.type }], removedPaths: [] };
      }
    } else {
      res = remove([item]);
    }
    total.removedCount += res.removedCount;
    total.freedBytes += res.freedBytes;
    total.errors.push(...res.errors);
    if (Array.isArray(res.removedPaths)) {
      total.removedPaths.push(...res.removedPaths);
    } else if (res.removedCount > 0 && (!Array.isArray(res.errors) || res.errors.length === 0)) {
      total.removedPaths.push(item.path);
    }
  }
  return total;
}
