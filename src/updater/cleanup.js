import fs from 'node:fs';
import path from 'node:path';
import { removeArtifactCheckedSync } from '../checked-removal.js';
import { IS_WIN } from '../platform.js';
import { isMissingPathError } from '../fs-safe.js';

function getOldBinaryBaseKey(artifact) {
  const rawName = artifact?.name || path.basename(artifact?.path || '');
  const norm = (s) => (IS_WIN ? s.toLowerCase() : s);
  const base = norm(rawName.replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '').replace(/\.exe\.old\..*$/i, '.exe'));
  const dir = norm(path.dirname(artifact?.path || ''));
  return `${dir}::${base}`;
}

/**
 * Plan which leftover backup artifacts will be deleted, kept for rollback, or skipped as directories.
 * Shared by both `hm clean --dry-run` and `cleanLeftoverArtifacts` so previews and deletions cannot disagree.
 */
export function planBackupCleanup(artifacts, opts = {}) {
  const list = Array.isArray(artifacts) ? artifacts : [];
  const includeDirs = Boolean(opts.includeDirs);
  const keepLatestOld = Boolean(opts.keepLatestOld) && !includeDirs;

  const keepSet = new Set();
  if (keepLatestOld) {
    const groups = new Map();
    for (const item of list) {
      if (item.isDirectory || item.type !== 'old-binary') continue;
      const key = getOldBinaryBaseKey(item);
      if (!groups.has(key)) groups.set(key, []);
      let mtime = item.mtimeMs || 0;
      if (!mtime) {
        try {
          mtime = fs.statSync(item.path).mtimeMs;
        } catch (err) {
          // #557: a vanished file ranks oldest. One that cannot be read (EACCES, EIO) might be the newest
          // rollback copy, so keep it rather than delete it.
          if (!isMissingPathError(err)) keepSet.add(item.path);
        }
      }
      groups.get(key).push({ item, mtime });
    }
    for (const entries of groups.values()) {
      entries.sort((a, b) => b.mtime - a.mtime);
      keepSet.add(entries[0].item.path);
    }
  }

  const toRemove = [];
  const kept = [];
  const skippedDirs = [];
  let bytesToFree = 0;

  for (const item of list) {
    if (item.isDirectory && !includeDirs) {
      skippedDirs.push(item);
      continue;
    }
    if (keepSet.has(item.path)) {
      kept.push(item);
      continue;
    }
    toRemove.push(item);
    bytesToFree += item.sizeBytes || 0;
  }

  return { toRemove, kept, skippedDirs, bytesToFree };
}

/**
 * Safely delete leftover .old / .old.* backup binaries (skips directories unless includeDirs=true).
 * When keepLatestOld is true (default when not purging), retains the 1 newest .old binary per executable
 * for quick rollback while cleaning older backups.
 *
 * @feature config-writes
 * @boundary Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged.
 */
export function cleanLeftoverArtifacts(artifacts, opts = {}) {
  const plan = planBackupCleanup(artifacts, opts);
  let removedCount = 0;
  let freedBytes = 0;
  const errors = [];
  const removedPaths = [];

  const wslMode = typeof opts?.isWsl === 'boolean' ? opts.isWsl : process.env.HM_WSL_BRIDGED === '1';
  for (const item of plan.toRemove) {
    try {
      removeArtifactCheckedSync(item.path, { isDirectory: Boolean(item.isDirectory), isWsl: wslMode, mountsText: opts?.mountsText });
      removedCount++;
      freedBytes += item.sizeBytes || 0;
      removedPaths.push(item.path);
    } catch (err) {
      errors.push({ path: item.path, error: err.message, code: err.code, type: item.type });
    }
  }

  return { removedCount, keptCount: plan.kept.length, freedBytes, errors, ...(removedPaths.length > 0 ? { removedPaths } : {}) };
}

export { formatBytes } from '../text.js';
