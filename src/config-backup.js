// Pre-save backup for the public `saveConfig()` API (#644).
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath } from './config.js';
import { matchesPinnedAncestor, physicalPath, realpathPhysical } from './physical-dir.js';
import { getBackupSnapshot, isProtectedBackupAuthPath } from './backup.js';
import { AUTH_DIR_SEGMENTS } from './backup-path-rules.js';
import { createdFileId } from './backup-created-file.js';
import { snapshotBeforeMutation } from './auto-backup.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';

const MAX_CONFIG_LINK_HOPS = 32;

function pinConflictError() {
  return Object.assign(new Error('Config changed. Reload the config and try again.'), { code: 'ECONFLICT' });
}

/**
 * Walk `configFile` once from the filesystem root, checking every directory and leaf component
 * (including every symlink hop) for protected credential names, remote UNC targets, or Windows
 * 8.3 aliases. Returns a checked canonical existing target + its bigint stat entry, a checked
 * canonical planned path for a missing file/parent, `{ refused: true }`, or `{ error }` (#644).
 */
function resolveProtectedConfigPath(configFile) {
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  const split = (value) => value.split(separator);
  const absolute = path.isAbsolute(configFile) ? configFile : `${process.cwd()}${path.sep}${configFile}`;
  if (isRemoteOrWslUncPath(absolute)) return { refused: true };
  const parsedRoot = path.parse(absolute).root;
  const pending = split(absolute.slice(parsedRoot.length));
  let hops = 0;
  try {
    let current = realpathPhysical(parsedRoot);
    let currentStat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!currentStat || currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
      return { refused: false, error: 'Config parent is not a directory' };
    }
    while (pending.length > 0) {
      const part = pending.shift();
      if (part === '' || part === '.' || part === '..') {
        const curStat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
        if (!curStat || curStat.isSymbolicLink() || !curStat.isDirectory()) return { refused: false, error: 'Config parent is not a directory' };
        if (curStat.dev !== currentStat.dev || (currentStat.ino !== 0n && curStat.ino !== currentStat.ino)) {
          return { refused: false, error: 'Config changed. Reload the config and try again.' };
        }
        if (part === '..') {
          const parentDir = path.dirname(current);
          const parentReal = realpathPhysical(parentDir);
          const parentStat = fs.lstatSync(parentReal, { bigint: true, throwIfNoEntry: false });
          if (parentReal !== parentDir || !parentStat || parentStat.isSymbolicLink() || !parentStat.isDirectory()) {
            return { refused: false, error: 'Config changed. Reload the config and try again.' };
          }
          current = parentReal;
          currentStat = parentStat;
        }
        continue;
      }
      const isLeaf = pending.length === 0;
      const next = path.join(current, part);
      const isProtectedDirSeg = (seg) => AUTH_DIR_SEGMENTS.has(seg.toLowerCase());
      if (isProtectedDirSeg(part) || (isLeaf && isProtectedBackupAuthPath(next))) return { refused: true };
      const st = fs.lstatSync(next, { bigint: true, throwIfNoEntry: false });
      if (!st) {
        // Missing segment: verify the checked physical ancestor did not swap before pinning it.
        const ancestorStat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
        if (
          !ancestorStat ||
          ancestorStat.isSymbolicLink() ||
          !ancestorStat.isDirectory() ||
          realpathPhysical(current) !== current ||
          ancestorStat.dev !== currentStat.dev ||
          (currentStat.ino !== 0n && ancestorStat.ino !== currentStat.ino)
        ) {
          return { refused: false, error: 'Config changed. Reload the config and try again.' };
        }
        const ancestor = { path: current, dev: currentStat.dev, ino: currentStat.ino };
        let planned = path.join(current, part);
        for (let i = 0; i < pending.length; i++) {
          const rest = pending[i];
          if (rest === '' || rest === '.') continue;
          if (rest === '..') {
            planned = path.dirname(planned);
          } else {
            if (process.platform === 'win32' && /~[0-9]/.test(rest)) return { refused: true };
            if (isProtectedDirSeg(rest)) return { refused: true };
            planned = path.join(planned, rest);
          }
        }
        if (isProtectedBackupAuthPath(planned)) return { refused: true };
        return { refused: false, target: null, planned, ancestor, entry: null, exists: false };
      }
      if (!st.isSymbolicLink()) {
        const real = realpathPhysical(next);
        if (isRemoteOrWslUncPath(real)) return { refused: true };
        const realStat = fs.lstatSync(real, { bigint: true });
        if (realStat.isSymbolicLink() || realStat.dev !== st.dev || realStat.ino !== st.ino) {
          return { refused: false, error: 'Config changed. Reload the config and try again.' };
        }
        if (isProtectedDirSeg(path.basename(real)) || (isLeaf && isProtectedBackupAuthPath(real))) return { refused: true };
        current = real;
        currentStat = realStat;
        continue;
      }
      if (isProtectedBackupAuthPath(next)) return { refused: true };
      if (++hops > MAX_CONFIG_LINK_HOPS) return { refused: true };
      if (process.platform === 'win32' && /~[0-9]/.test(part)) return { refused: true };
      const raw = fs.readlinkSync(next);
      if (isRemoteOrWslUncPath(raw)) return { refused: true };
      let rest = raw;
      if (path.isAbsolute(raw)) {
        const driveless = process.platform === 'win32' && /^[\\/](?![\\/])/.test(raw);
        const root = driveless ? path.parse(current).root : path.parse(raw).root;
        rest = raw.slice(driveless ? 1 : root.length);
        current = realpathPhysical(root);
        currentStat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
        if (!currentStat || currentStat.isSymbolicLink() || !currentStat.isDirectory()) {
          return { refused: false, error: 'Config parent is not a directory' };
        }
      }
      pending.unshift(...split(rest));
    }
    const finalStat = fs.lstatSync(current, { bigint: true, throwIfNoEntry: false });
    if (!finalStat) return { refused: false, target: null, planned: current, entry: null, exists: false };
    if (finalStat.isSymbolicLink()) return { refused: false, error: 'Config changed. Reload the config and try again.' };
    return { refused: false, target: current, planned: null, entry: finalStat, exists: true };
  } catch (err) {
    return { refused: false, error: err?.message || 'Unable to resolve config path' };
  }
}

function hashPinnedConfigSnapshot(filePath, entry) {
  const flags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) |
    (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
  let fd;
  try {
    fd = fs.openSync(filePath, flags, 0o600);
    const opened = fs.fstatSync(fd, { bigint: true });
    if (!opened.isFile() || opened.dev !== entry.dev || opened.ino !== entry.ino ||
        opened.ctimeNs !== entry.ctimeNs || opened.size !== entry.size) throw pinConflictError();
    if (!fs.constants.O_NOFOLLOW) {
      const leaf = fs.lstatSync(filePath, { bigint: true });
      if (!leaf.isFile() || leaf.dev !== opened.dev || leaf.ino !== opened.ino) throw pinConflictError();
    }
    const hash = crypto.createHash('sha256');
    const chunk = Buffer.allocUnsafe(64 * 1024);
    let count;
    let size = 0n;
    while ((count = fs.readSync(fd, chunk, 0, chunk.length, null)) > 0) {
      size += BigInt(count);
      if (size > opened.size) throw pinConflictError();
      hash.update(chunk.subarray(0, count));
    }
    const current = fs.lstatSync(filePath, { bigint: true });
    if (size !== opened.size || !current.isFile() || current.dev !== opened.dev || current.ino !== opened.ino ||
        current.ctimeNs !== opened.ctimeNs || current.size !== opened.size) throw pinConflictError();
    return { hash: hash.digest('hex'), fileId: createdFileId(fs.fstatSync(fd)) };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ELOOP') throw pinConflictError();
    throw err;
  } finally {
    if (fd !== undefined) fs.closeSync(fd);
  }
}

function snapshotCapturedTarget(backupId, pinnedTarget, expectedHash, cfgOpts) {
  if (!backupId) return false;
  const got = getBackupSnapshot(backupId, cfgOpts);
  if (!got.ok || !Array.isArray(got.snapshot?.entries)) return false;
  const absTarget = path.resolve(pinnedTarget);
  return got.snapshot.entries.some(
    (e) => e.kind === 'file' && e.sha256 === expectedHash && (e.path === absTarget || physicalPath(e.path) === pinnedTarget)
  );
}

/**
 * Back up the config file before `saveConfig()` writes it. One protected traversal checks every
 * directory and leaf symlink hop before hashing; protected paths or changed parent directories
 * refuse the unguarded save. The checked target, its SHA-256 hash, and its file identity are
 * pinned during capture so mismatched bytes never enter the store or trigger retention (#644).
 *
 * @param {{ configDir?: string }} cfgOpts
 * @param {AbortSignal | null} signal
 * @returns {Promise<{ ok: boolean, backupId: string | null, code?: string, error?: string, expectedHash: string | null | undefined, expectedTarget: string | null, expectedAncestor?: { path: string, dev: bigint, ino: bigint } | null }>}
 * @feature backup-store
 * @boundary Reads hm's config file to hash it and snapshots it into the local backup store; never writes the config.
 */
export async function backupConfigBeforeSave(cfgOpts, signal) {
  const configFile = getConfigPath(cfgOpts);
  const resolved = resolveProtectedConfigPath(configFile);
  if (resolved.refused) {
    return {
      ok: false,
      backupId: null,
      code: 'ECONFLICT',
      error: `backup could not cover 1 item(s): ${configFile} (protected-auth)`,
      expectedHash: undefined,
      expectedTarget: null,
    };
  }
  if (resolved.error || (!resolved.exists && !resolved.planned)) {
    return {
      ok: false,
      backupId: null,
      code: 'ECONFLICT',
      error: resolved.error || 'Config changed. Reload the config and try again.',
      expectedHash: undefined,
      expectedTarget: null,
    };
  }
  const checkedPath = resolved.target ?? resolved.planned;
  // Never adopt a different physical destination if a parent became a symlink after the protected walk.
  if (physicalPath(checkedPath) !== checkedPath || !matchesPinnedAncestor(resolved.ancestor)) {
    return {
      ok: false,
      backupId: null,
      code: 'ECONFLICT',
      error: 'Config changed. Reload the config and try again.',
      expectedHash: undefined,
      expectedTarget: null,
    };
  }
  if (signal?.aborted) {
    return { ok: false, backupId: null, error: 'Backup operation cancelled', expectedHash: undefined, expectedTarget: checkedPath };
  }
  if (!resolved.exists) {
    return { ok: true, backupId: null, expectedHash: null, expectedTarget: checkedPath, expectedAncestor: resolved.ancestor ?? null };
  }
  if (!resolved.entry?.isFile()) {
    return { ok: false, backupId: null, error: 'Config path is not a regular file.', expectedHash: undefined, expectedTarget: checkedPath };
  }
  let pinned;
  try {
    pinned = hashPinnedConfigSnapshot(checkedPath, resolved.entry);
  } catch (err) {
    if (err?.code === 'ECONFLICT') {
      return { ok: false, backupId: null, code: 'ECONFLICT', error: err.message, expectedHash: undefined, expectedTarget: checkedPath };
    }
    return { ok: false, backupId: null, error: err?.message || String(err), expectedHash: undefined, expectedTarget: checkedPath };
  }
  const { hash: expectedHash, fileId } = pinned;
  const absPinned = path.resolve(checkedPath);
  const backupOpts = {
    ...cfgOpts,
    signal,
    fileTargets: [absPinned],
    expectedFileIds: { [absPinned]: { id: fileId, allowHardLinks: true, sha256: expectedHash } },
  };
  const res = await snapshotBeforeMutation('config', [absPinned], backupOpts).catch((err) => ({
    ok: false,
    backupId: null,
    error: err?.message || String(err),
  }));
  if (res.ok && !snapshotCapturedTarget(res.backupId, checkedPath, expectedHash, cfgOpts)) {
    return { ok: false, backupId: null, error: 'Config changed while backing it up.', expectedHash, expectedTarget: checkedPath };
  }
  return { ...res, expectedHash, expectedTarget: checkedPath };
}
