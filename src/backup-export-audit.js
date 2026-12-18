// Read-only redacted backup preview builder for the opt-in second-pass leak audit (#854).
// Validates export destination safety and runs deterministic `redactExportBuffer` while keeping
// memory bounded to at most `MAX_AUDIT_LINES` candidate lines, without touching `destDir` or
// migrating/locking the backup store.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  MAX_FILE_BYTES,
  getBackupStoreDir,
  hasExplicitBackupStoreOverride,
  isBinaryBuffer,
  isPathInsideOrEqual,
  loadAllSnapshotsDetailed,
  readAndVerifyBlob,
  readSnapshotManifestFile,
  resolveBackupConfigDir,
  withBackupStoreLock,
} from './backup.js';
import { decodeBackupTextBuffer } from './backup-catalog-helpers.js';
import {
  mapEntryToExportRelPath,
  redactExportBuffer,
  tildeHomePath,
  validateAncestorsNoSymlinkEscape,
} from './backup-export-helpers.js';
import { resolveRefInStore } from './backup-ops.js';
import { assertTrustedStagingParent, getSiblingExportLockPath } from './backup-export-stage.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { isWriteLockPath } from './atomic-stage.js';
import { inspectWriterLock } from './file-lock.js';
import { MAX_AUDIT_LINES, extractAuditCandidateLines, maskAuditKeyInLabel } from './leak-audit.js';
import { IS_WIN, getConfigDir, getLegacyConfigDir } from './platform.js';

function fsKey(p) {
  const norm = path.resolve(p);
  return IS_WIN ? norm.toLowerCase() : norm;
}

function isRealDir(p) {
  try {
    const lst = fs.lstatSync(p);
    return !lst.isSymbolicLink() && lst.isDirectory();
  } catch {
    // Missing or unreadable directory is treated as absent for read-only store lookup.
    return false;
  }
}

/**
 * Mirror `exportBackupSnapshot`'s pre-flight destination checks before sending redacted snapshot
 * lines to an external opt-in audit service. Write-time checks inside `exportBackupSnapshot` remain
 * authoritative.
 *
 * @param {unknown} destDir
 * @param {{ homeDir?: string, winOps?: Record<string, any>, posixOps?: Record<string, any> }} [opts]
 * @returns {{ ok: true, pinnedDest: { canonicalDest: string, anchorPath: string, anchorDev: bigint, anchorIno: bigint } } | { ok: false, code: string, error: string }}
 */
export function validateBackupExportDest(destDir, opts = {}) {
  if (typeof destDir !== 'string' || !destDir.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Export destination directory is required' };
  }
  if (isRemoteOrWslUncPath(destDir)) {
    return { ok: false, code: 'EACCES', error: 'Refused to export to remote/UNC path' };
  }
  const absDest = path.resolve(destDir.trim());
  if (isWriteLockPath(absDest)) {
    return { ok: false, code: 'EINVAL', error: 'Export destination is reserved for the atomic write lock.' };
  }
  const rootParsed = path.parse(absDest).root;
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  if (fsKey(absDest) === fsKey(rootParsed) || fsKey(absDest) === fsKey(homeDir)) {
    return { ok: false, code: 'EACCES', error: 'Refused to export directly into filesystem root or home directory' };
  }
  const dirAccessMode = IS_WIN ? fs.constants.W_OK : fs.constants.W_OK | fs.constants.X_OK;
  try {
    const lst = fs.lstatSync(absDest);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: 'Export destination must be a non-symlink directory' };
    }
    const existingEntries = fs.readdirSync(absDest);
    const nonLockEntries = existingEntries.filter((name) => name !== '.hm-export.lock');
    if (nonLockEntries.length > 0) {
      return {
        ok: false,
        code: 'ENOTEMPTY',
        error: 'Export destination directory must be empty for an audited redacted export',
      };
    }
    try {
      fs.accessSync(absDest, dirAccessMode);
    } catch (accessErr) {
      return {
        ok: false,
        code: /** @type {any} */ (accessErr)?.code || 'EACCES',
        error: `Export destination directory is not writable: ${absDest}`,
      };
    }
    const realDest = fs.realpathSync(absDest);
    const resolvedParent = path.dirname(realDest);
    try {
      fs.accessSync(resolvedParent, dirAccessMode);
    } catch (parentAccessErr) {
      return {
        ok: false,
        code: /** @type {any} */ (parentAccessErr)?.code || 'EACCES',
        error: `Export destination parent directory is not writable for staging: ${resolvedParent}`,
      };
    }
    if (!IS_WIN) {
      const uid = typeof process.getuid === 'function' ? process.getuid() : null;
      const parentSt = fs.lstatSync(resolvedParent);
      if ((parentSt.mode & 0o1000) !== 0 && uid !== null && uid !== 0 && lst.uid !== uid && parentSt.uid !== uid) {
        return {
          ok: false,
          code: 'EPERM',
          error: `Export destination in sticky directory is owned by another user and cannot be replaced: ${absDest}`,
        };
      }
    }
    try {
      assertTrustedStagingParent(resolvedParent, opts.winOps, opts.posixOps);
    } catch (trustErr) {
      return {
        ok: false,
        code: /** @type {any} */ (trustErr)?.code || 'EACCES',
        error: /** @type {any} */ (trustErr)?.message || String(trustErr),
      };
    }
    const sibState = inspectWriterLock(getSiblingExportLockPath(realDest), { requireDeadOwner: true });
    if (sibState === 'invalid') {
      return { ok: false, code: 'EACCES', error: 'Export destination sibling lock entry is invalid' };
    }
    if (sibState === 'live') {
      return { ok: false, code: 'ECONFLICT', error: 'Export destination is locked by another export' };
    }
    if (existingEntries.includes('.hm-export.lock')) {
      const lockPath = path.join(absDest, '.hm-export.lock');
      const lockState = inspectWriterLock(lockPath, { requireDeadOwner: true });
      if (lockState === 'invalid') {
        return { ok: false, code: 'EACCES', error: 'Export destination contains an invalid .hm-export.lock entry' };
      }
      if (lockState === 'live') {
        return { ok: false, code: 'ECONFLICT', error: 'Export destination is locked by another export' };
      }
    }
    const parentId = fs.lstatSync(resolvedParent, { bigint: true });
    return {
      ok: true,
      pinnedDest: {
        canonicalDest: realDest,
        anchorPath: resolvedParent,
        anchorDev: parentId.dev,
        anchorIno: parentId.ino,
      },
    };
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') {
      return { ok: false, code: /** @type {any} */ (err)?.code || 'EIO', error: /** @type {any} */ (err)?.message || String(err) };
    }
    // Check existing ancestors before treating ENOENT as creatable so paths under a dangling symlink,
    // regular file, or non-writable parent are rejected without sending backup text to TypeSafe.
    let cur = path.dirname(absDest);
    while (cur) {
      try {
        const ancLst = fs.lstatSync(cur);
        if (ancLst.isSymbolicLink()) {
          try {
            const targetStat = fs.statSync(cur);
            if (!targetStat.isDirectory()) {
              return { ok: false, code: 'ENOTDIR', error: `Export destination ancestor is not a directory: ${cur}` };
            }
          } catch (symErr) {
            return {
              ok: false,
              code: /** @type {any} */ (symErr)?.code || 'ENOENT',
              error: `Export destination ancestor symlink cannot be resolved: ${cur}`,
            };
          }
        } else if (!ancLst.isDirectory()) {
          return { ok: false, code: 'ENOTDIR', error: `Export destination ancestor is not a directory: ${cur}` };
        }
        try {
          fs.accessSync(cur, dirAccessMode);
        } catch (accessErr) {
          return {
            ok: false,
            code: /** @type {any} */ (accessErr)?.code || 'EACCES',
            error: `Export destination ancestor is not writable: ${cur}`,
          };
        }
        const realAnc = fs.realpathSync(cur);
        try {
          assertTrustedStagingParent(realAnc, opts.winOps, opts.posixOps);
        } catch (trustErr) {
          return {
            ok: false,
            code: /** @type {any} */ (trustErr)?.code || 'EACCES',
            error: /** @type {any} */ (trustErr)?.message || String(trustErr),
          };
        }
        const tailRel = path.relative(cur, absDest);
        const canonicalDest = tailRel ? path.join(realAnc, tailRel) : realAnc;
        if (cur === path.dirname(absDest)) {
          const sibState = inspectWriterLock(getSiblingExportLockPath(canonicalDest), {
            requireDeadOwner: true,
          });
          if (sibState === 'invalid') {
            return { ok: false, code: 'EACCES', error: 'Export destination sibling lock entry is invalid' };
          }
          if (sibState === 'live') {
            return { ok: false, code: 'ECONFLICT', error: 'Export destination is locked by another export' };
          }
        }
        const ancId = fs.lstatSync(realAnc, { bigint: true });
        return {
          ok: true,
          pinnedDest: {
            canonicalDest,
            anchorPath: realAnc,
            anchorDev: ancId.dev,
            anchorIno: ancId.ino,
          },
        };
      } catch (ancErr) {
        const parent = path.dirname(cur);
        if (/** @type {any} */ (ancErr)?.code === 'ENOENT' && parent !== cur) {
          cur = parent;
          continue;
        }
        return {
          ok: false,
          code: /** @type {any} */ (ancErr)?.code || 'EIO',
          error: /** @type {any} */ (ancErr)?.message || String(ancErr),
        };
      }
    }
  }
  return { ok: false, code: 'EACCES', error: `Could not resolve export destination parent: ${absDest}` };
}

/**
 * Resolve the existing backup store directory for read-only preview with the same legacy-fallback
 * semantics as `ensureDefaultBackupStoreMigrated`, without migrating or creating anything.
 * Falls back to the legacy store ONLY when the primary store is absent (`ENOENT`); rejects unsafe
 * primary store entries (symlinks, regular files, unreadable dirs) immediately.
 *
 * @param {Record<string, any>} opts
 * @returns {{ ok: true, storeDir: string } | { ok: false, code: string, error: string }}
 */
function resolveReadOnlyBackupStoreDir(opts) {
  const primary = getBackupStoreDir(opts);
  if (hasExplicitBackupStoreOverride(opts)) return { ok: true, storeDir: primary };
  try {
    const lst = fs.lstatSync(primary);
    if (lst.isSymbolicLink() || !lst.isDirectory()) {
      return { ok: false, code: 'EACCES', error: `Backup store path must be a non-symlink directory: ${primary}` };
    }
    return { ok: true, storeDir: primary };
  } catch (err) {
    if (/** @type {any} */ (err)?.code !== 'ENOENT') {
      return {
        ok: false,
        code: /** @type {any} */ (err)?.code || 'EIO',
        error: /** @type {any} */ (err)?.message || String(err),
      };
    }
  }
  const canonicalDefault = path.join(getConfigDir(), 'backups');
  if (fsKey(primary) === fsKey(canonicalDefault)) {
    const legacy = path.join(getLegacyConfigDir(), 'backups');
    if (isRealDir(getLegacyConfigDir()) && isRealDir(legacy)) return { ok: true, storeDir: legacy };
  }
  return { ok: true, storeDir: primary };
}

/**
 * Collect bounded, deterministically redacted candidate lines for a snapshot without writing any files
 * or migrating/locking the backup store.
 * Uses opaque file IDs (`file-1`, `file-2`, ...) in outbound audit items so filenames containing personal
 * emails or client names never leave the machine; `sourceLabels` maps each opaque ID back to the local
 * tilde-redacted, escape-stripped, API-key-masked path for interactive human warnings.
 *
 * @param {string} id
 * @param {Record<string, any>} [opts]
 * @returns {{ ok: true, items: Array<{ source: string, lineNumber: number, text: string }>, localFindings: import('./leak-audit.js').LeakFinding[], sourceLabels: Record<string, string>, manifestDigest: string, truncated: boolean } | { ok: false, code?: string, error?: string }}
 * @feature backup-store
 * @boundary Reads snapshot blobs strictly read-only (lockless, without migrating legacy stores), runs deterministic export redaction, and retains only bounded candidate lines with opaque file IDs in memory without modifying the store or destination directory.
 */
export function collectRedactedBackupAuditItems(id, opts = {}) {
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const configDir = resolveBackupConfigDir(opts);
  const maxLines = Number.isInteger(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : MAX_AUDIT_LINES;
  const apiKey = typeof opts.apiKey === 'string' ? opts.apiKey : '';
  const storeRes = resolveReadOnlyBackupStoreDir(opts);
  if (storeRes.ok === false) return storeRes;
  const storeDir = storeRes.storeDir;
  let realExistingDest = null;
  if (typeof opts.destDir === 'string' && opts.destDir.trim()) {
    const absDest = path.resolve(opts.destDir.trim());
    try {
      const lst = fs.lstatSync(absDest);
      if (!lst.isSymbolicLink() && lst.isDirectory()) {
        realExistingDest = fs.realpathSync(absDest);
      }
    } catch {
      // Destination does not exist yet; mapped path checks apply only to existing directories.
    }
  }
  const targetRoot =
    realExistingDest || (typeof opts.destDir === 'string' && opts.destDir.trim() ? path.resolve(opts.destDir.trim()) : null);
  return withBackupStoreLock(
    storeDir,
    (dirs) => {
      if (!dirs.exists) {
        return { ok: false, code: 'ENOENT', error: `Snapshot "${String(id ?? '')}" not found` };
      }
      const resolved = resolveRefInStore(dirs, id, loadAllSnapshotsDetailed, opts);
      if (!resolved.ok) return resolved;
      const got = readSnapshotManifestFile(dirs.snapshotsDir, resolved.id);
      if (!got.ok) return got;
      const manifestDigest = crypto.createHash('sha256').update(JSON.stringify(got.snapshot)).digest('hex');
      if (targetRoot) {
        const seenMapped = new Set();
        for (const entry of got.snapshot.entries || []) {
          if (entry.kind !== 'file') continue;
          const relPath = mapEntryToExportRelPath(entry.path, {
            homeDir,
            configDir,
            platform: got.snapshot.platform || process.platform,
            isPathInsideOrEqual,
          });
          const outPath = path.resolve(targetRoot, relPath);
          if (isWriteLockPath(outPath)) {
            return { ok: false, code: 'EINVAL', error: 'Export target is reserved for the atomic write lock.', path: outPath };
          }
          const relCheck = path.relative(targetRoot, outPath);
          if (!relCheck || relCheck === '..' || relCheck.startsWith(`..${path.sep}`) || path.isAbsolute(relCheck)) {
            return { ok: false, code: 'EACCES', error: `Export path traversal blocked for "${entry.path}"` };
          }
          const mapKey = fsKey(outPath);
          if (seenMapped.has(mapKey)) {
            return { ok: false, code: 'ECOLLISION', error: `Export filename collision at "${relPath}" for "${entry.path}"` };
          }
          seenMapped.add(mapKey);
          if (realExistingDest) {
            const ancCheck = validateAncestorsNoSymlinkEscape(path.dirname(outPath), realExistingDest);
            if (!ancCheck.ok) {
              return { ok: false, code: 'EACCES', error: ancCheck.error };
            }
            try {
              const targetLst = fs.lstatSync(outPath);
              if (targetLst.isSymbolicLink() || targetLst.isDirectory()) {
                return { ok: false, code: 'EACCES', error: `Refused to overwrite symlink/directory at ${outPath}` };
              }
            } catch (targetErr) {
              if (/** @type {any} */ (targetErr)?.code !== 'ENOENT') {
                return { ok: false, code: /** @type {any} */ (targetErr)?.code || 'EIO', error: /** @type {any} */ (targetErr)?.message || String(targetErr) };
              }
            }
          }
        }
      }
      /** @type {Array<{ source: string, lineNumber: number, text: string }>} */
      const items = [];
      /** @type {import('./leak-audit.js').LeakFinding[]} */
      const localFindings = [];
      /** @type {Record<string, string>} */
      const sourceLabels = {};
      let fileIndex = 0;
      let truncated = false;
      for (const entry of got.snapshot.entries || []) {
        fileIndex += 1;
        const opaqueId = `file-${fileIndex}`;
        const rawLabel = tildeHomePath(entry.path, homeDir);
        const labelCheck = maskAuditKeyInLabel(rawLabel, apiKey);
        const pathCheck = maskAuditKeyInLabel(entry.path, apiKey);
        const filenameHasKey = labelCheck.hasKey || pathCheck.hasKey;
        const maskedLabel = labelCheck.masked || opaqueId;
        sourceLabels[opaqueId] = maskedLabel;
        if (filenameHasKey) {
          if (localFindings.length < maxLines) {
            localFindings.push({
              source: opaqueId,
              lineNumber: 0,
              snippet: maskedLabel,
              categories: [{ id: 'residual_credential', label: 'residual credential', noul: 1 }],
              maxNoul: 1,
            });
          } else {
            truncated = true;
          }
        }
        if (entry.kind !== 'file') continue;
        const remaining = maxLines - items.length;
        const remainingLocal = maxLines - localFindings.length;
        // Stop reading blobs only when both outbound sample AND local key finding caps are exhausted (or no key to check locally).
        if (remaining <= 0 && (remainingLocal <= 0 || apiKey.length < 4)) {
          truncated = true;
          continue;
        }
        const blob = readAndVerifyBlob(dirs.storeDir, entry.sha256, MAX_FILE_BYTES, { keepBuffer: true });
        if (!blob.ok) {
          return { ok: false, code: 'ECORRUPT', error: blob.error };
        }
        const category = entry.shellProfile ? 'shell-profile' : entry.category || null;
        const red = redactExportBuffer(blob.buffer, entry.path, homeDir, isBinaryBuffer, category);
        if (red.ok === false) continue;
        const extracted = extractAuditCandidateLines(
          [{ source: opaqueId, text: decodeBackupTextBuffer(red.buffer, entry.path, category).text }],
          {
            maxLines: remaining > 0 ? remaining + 1 : 1,
            maxLocalFindings: remainingLocal > 0 ? remainingLocal + 1 : 1,
            apiKey,
          }
        );
        if (remainingLocal > 0 && extracted.localFindings.length > 0) {
          localFindings.push(...extracted.localFindings.slice(0, remainingLocal));
        }
        if (remaining > 0) {
          items.push(...extracted.lines.slice(0, remaining));
        }
        if (
          extracted.truncated ||
          extracted.lines.length > remaining ||
          extracted.localFindings.length > remainingLocal
        ) {
          truncated = true;
        }
      }
      return { ok: true, items, localFindings, sourceLabels, manifestDigest, truncated };
    },
    {
      lockless: true,
      create: false,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}
