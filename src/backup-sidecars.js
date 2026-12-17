// Skill-sync sidecar manifest accounting/GC and dotfiles-link backup/restore helpers (#645).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { classifyDirentSync, classifyDirentAsync } from './dirent-kind.js';
import { removeVerifiedEntry } from './remove-verified-entry.js';
import { IS_WIN } from './platform.js';
import { isDotfilesLinkCreationReceipt, checkCreatedFile, validCreationPath } from './backup-created-file.js';
import { buildCanonicalBackupTargets, classifyPolicyPathExclusion, classifyWalkedDirExclusion, isProtectedBackupAuthPath } from './backup-policy.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { gcOrphanedBackupSboms, mergeBackupSbomSizes } from './repro/backup-sbom.js';

const SKILL_SYNC_MANIFEST_RE = /^skill-sync-manifest-.*\.json$/;
const MAX_SKILL_SYNC_MANIFEST_BYTES = 2 * 1024 * 1024;

const INCOMPLETE_WALK_REASONS = new Set([
  'walk-limit',
  'max-depth',
  'read-error',
  'readdir-error',
  'stat-error',
  'permission-denied',
]);

export function isWalkIncompleteReason(reason) {
  return INCOMPLETE_WALK_REASONS.has(String(reason || ''));
}

export function appendWalkSkipped(skipped, walkedSkipped, rootPath, incompleteRoots) {
  for (const sk of walkedSkipped || []) {
    skipped.push(sk);
    if (isWalkIncompleteReason(sk?.reason)) incompleteRoots.add(rootPath);
  }
}

export function buildDiscoveryScope(base, opts, walkOpts, incompleteRoots) {
  return {
    ...base,
    skipSkills: Boolean(opts.skipSkills),
    ...(typeof opts.includeShellProfiles === 'boolean' ? { includeShellProfiles: opts.includeShellProfiles } : {}),
    maxWalkDepth: walkOpts.maxDepth,
    maxWalkEntries: walkOpts.maxEntries,
    ...(incompleteRoots.size > 0 ? { incompleteRoots: [...incompleteRoots] } : {}),
  };
}

export function resolveDiscoveryEnv(opts, deps) {
  const homeDisabled = opts?.homeDir === null;
  const hasExplicitHome = !homeDisabled && typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = homeDisabled ? '' : hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());
  const configDir = opts?.configDir === null ? '' : deps.resolveBackupConfigDir(opts);
  const storeDir = deps.getBackupStoreDir(opts);
  const allowedRoots = deps.getAllowedBackupRoots(opts);

  const appData =
    opts?.appData === null
      ? ''
      : typeof opts?.appData === 'string' && opts.appData.trim()
        ? path.resolve(opts.appData.trim())
        : homeDisabled
          ? ''
          : hasExplicitHome
            ? path.join(homeDir, 'AppData', 'Roaming')
            : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');

  const localAppData =
    opts?.localAppData === null
      ? ''
      : typeof opts?.localAppData === 'string' && opts.localAppData.trim()
        ? path.resolve(opts.localAppData.trim())
        : homeDisabled
          ? ''
          : hasExplicitHome
            ? path.join(homeDir, 'AppData', 'Local')
            : process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');

  const xdgConfigHome =
    opts?.xdgConfigHome === null
      ? ''
      : typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()
        ? path.resolve(opts.xdgConfigHome.trim())
        : !hasExplicitHome && !IS_WIN && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
          ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
          : homeDir
            ? path.join(homeDir, '.config')
            : '';

  const opencodeDirs = [];
  const seenOpenCode = new Set();
  const ocCandidates = [
    ...(xdgConfigHome ? [path.join(xdgConfigHome, 'opencode')] : []),
    ...(homeDir ? [path.join(homeDir, '.config', 'opencode')] : []),
  ];
  for (const dir of ocCandidates) {
    const k = deps.exactFsKey(dir);
    if (!seenOpenCode.has(k)) {
      seenOpenCode.add(k);
      opencodeDirs.push(dir);
    }
  }

  const walkOpts = {
    maxDepth: Number.isFinite(Number(opts.maxWalkDepth)) ? Number(opts.maxWalkDepth) : deps.defaultMaxWalkDepth,
    maxEntries: Number.isFinite(Number(opts.maxWalkEntries)) ? Number(opts.maxWalkEntries) : deps.defaultMaxWalkEntries,
  };

  const documentsDir =
    opts?.documentsDir === null
      ? ''
      : typeof opts?.documentsDir === 'string' && opts.documentsDir.trim()
        ? path.resolve(opts.documentsDir.trim())
        : '';
  const oneDriveDir =
    opts?.oneDriveDir === null
      ? ''
      : typeof opts?.oneDriveDir === 'string' && opts.oneDriveDir.trim()
        ? path.resolve(opts.oneDriveDir.trim())
        : !hasExplicitHome && IS_WIN && typeof process.env.OneDrive === 'string' && process.env.OneDrive.trim()
          ? path.resolve(process.env.OneDrive.trim())
          : '';

  const buildScope = (incompleteRoots) =>
    buildDiscoveryScope(
      {
        homeDir: homeDisabled ? null : homeDir,
        configDir: opts?.configDir === null ? null : configDir,
        ...(IS_WIN ? { appData: opts?.appData === null ? null : appData, localAppData: opts?.localAppData === null ? null : localAppData } : {}),
        xdgConfigHome: opts?.xdgConfigHome === null ? null : xdgConfigHome,
        codexHome: opts?.codexHome === null ? null : deps.localCodexHome(opts) || '',
        ...(opts?.documentsDir === null || documentsDir ? { documentsDir: opts?.documentsDir === null ? null : documentsDir } : {}),
        ...(opts?.oneDriveDir === null || oneDriveDir ? { oneDriveDir: opts?.oneDriveDir === null ? null : oneDriveDir } : {}),
      },
      opts,
      walkOpts,
      incompleteRoots
    );

  return {
    hasExplicitHome,
    homeDir,
    configDir,
    storeDir,
    allowedRoots,
    appData,
    localAppData,
    xdgConfigHome,
    documentsDir,
    oneDriveDir,
    opencodeDirs,
    walkOpts,
    buildScope,
  };
}

export function buildDiscoveryTargetGroups(env, opts, deps) {
  return buildCanonicalBackupTargets(env, opts, {
    codexProfileFiles: deps.codexProfileFiles,
    includeShellProfiles: deps.includeShellProfiles,
  });
}

export function buildManagedLinkKindsMap(trigger, opts, exactFsKey) {
  const map = new Map();
  if (trigger === 'auto:dotfiles-link' && Array.isArray(opts?.managedLinkTargets)) {
    for (const m of opts.managedLinkTargets) {
      if (m && typeof m.path === 'string' && m.path) {
        map.set(exactFsKey(path.resolve(m.path)), {
          path: path.resolve(m.path),
          kind: m.kind === 'dir' ? 'dir' : 'file',
          ...(typeof m.repoKey === 'string' && m.repoKey ? { repoKey: m.repoKey } : {}),
          ...(typeof m.sourcePath === 'string' && m.sourcePath ? { sourcePath: m.sourcePath } : {}),
          ...(typeof m.method === 'string' && m.method ? { method: m.method } : {}),
          ...(typeof m.category === 'string' && m.category ? { category: m.category } : {}),
          ...(typeof m.sourceHash === 'string' && m.sourceHash ? { sourceHash: m.sourceHash } : {}),
          ...(typeof m.targetHash === 'string' && m.targetHash ? { targetHash: m.targetHash } : {}),
          ...(typeof m.sourceDir === 'string' && m.sourceDir ? { sourceDir: m.sourceDir } : {}),
        });
      }
    }
  }
  return map;
}

export function buildManagedLinkEntryMeta(absPath, managedLinkKinds, exactFsKey, windowsBackupLinkType, unmanagedTargets = null) {
  const key = exactFsKey(absPath);
  const meta = managedLinkKinds.get(key) || null;
  if (!meta || meta.method === 'copy') {
    if (Array.isArray(unmanagedTargets) && unmanagedTargets.length > 0) {
      for (const u of unmanagedTargets) {
        if (!u || typeof u.path !== 'string' || !u.path) continue;
        if (key === exactFsKey(u.path)) return { priorUnmanaged: true };
      }
    }
    return {};
  }
  const managedKind = meta.kind;
  const recoveryType = IS_WIN
    ? windowsBackupLinkType(absPath) || (managedKind === 'dir' ? 'junction' : 'file')
    : managedKind === 'dir'
      ? 'dir'
      : 'file';
  return {
    managedLink: true,
    recoveryType,
    ...(meta.repoKey && meta.sourcePath
      ? {
          managedOwner: {
            repoKey: meta.repoKey,
            sourcePath: meta.sourcePath,
            kind: managedKind,
            method: meta.method || (recoveryType === 'junction' ? 'junction' : 'symlink'),
            ...(meta.category ? { category: meta.category } : {}),
            ...(meta.sourceHash ? { sourceHash: meta.sourceHash } : {}),
            ...(meta.targetHash ? { targetHash: meta.targetHash } : {}),
            ...(meta.sourceDir ? { sourceDir: meta.sourceDir } : {}),
          },
        }
      : {}),
  };
}

export function buildManagedCopyEntryMeta(absPath, managedLinkKinds, exactFsKey, unmanagedTargets = null) {
  const key = exactFsKey(absPath);
  const meta = managedLinkKinds.get(key) || null;
  if (meta && meta.method === 'copy' && meta.repoKey && meta.sourcePath) {
    return {
      managedOwner: {
        repoKey: meta.repoKey,
        sourcePath: meta.sourcePath,
        kind: meta.kind,
        method: 'copy',
        ...(meta.category ? { category: meta.category } : {}),
        ...(meta.sourceHash ? { sourceHash: meta.sourceHash } : {}),
        ...(meta.targetHash ? { targetHash: meta.targetHash } : {}),
        ...(meta.sourceDir ? { sourceDir: meta.sourceDir } : {}),
      },
    };
  }
  for (const [mKey, m] of managedLinkKinds.entries()) {
    if (!m || m.method !== 'copy' || m.kind !== 'dir' || !m.repoKey || !m.sourcePath) continue;
    const sep = mKey.endsWith(path.sep) ? '' : path.sep;
    if (key.startsWith(`${mKey}${sep}`)) {
      return {
        managedOwner: {
          repoKey: m.repoKey,
          sourcePath: m.sourcePath,
          targetPath: m.path,
          kind: 'dir',
          method: 'copy',
          ...(m.category ? { category: m.category } : {}),
          ...(m.sourceHash ? { sourceHash: m.sourceHash } : {}),
          ...(m.targetHash ? { targetHash: m.targetHash } : {}),
          ...(m.sourceDir ? { sourceDir: m.sourceDir } : {}),
        },
      };
    }
  }
  if (Array.isArray(unmanagedTargets) && unmanagedTargets.length > 0) {
    for (const u of unmanagedTargets) {
      if (!u || typeof u.path !== 'string' || !u.path) continue;
      const uKey = exactFsKey(u.path);
      if (key === uKey) return { priorUnmanaged: true };
      const sep = uKey.endsWith(path.sep) ? '' : path.sep;
      if (u.kind === 'dir' && key.startsWith(`${uKey}${sep}`)) {
        return { priorUnmanaged: true, priorUnmanagedTarget: u.path };
      }
    }
  }
  return {};
}

export function buildManagedCopyReplacementMap(opts, exactFsKey) {
  const map = new Map();
  if (!Array.isArray(opts?.allowedManagedCopyReplacements)) return map;
  for (const item of opts.allowedManagedCopyReplacements) {
    if (!item || typeof item.path !== 'string' || !item.path) continue;
    if (typeof item.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.expectedSha256)) continue;
    map.set(exactFsKey(path.resolve(item.path)), item.expectedSha256.toLowerCase());
  }
  return map;
}

export function buildSnapshotScopeProps(opts, discoveryScope, captureRoots, captureIncompleteRoots, budgetExhausted) {
  const mergedIncomplete = [...captureIncompleteRoots];
  if (Array.isArray(opts.targets)) {
    return {
      targeted: true,
      captureRoots: Array.isArray(captureRoots) ? captureRoots : [],
      ...(mergedIncomplete.length > 0 ? { incompleteRoots: mergedIncomplete } : {}),
      ...(budgetExhausted ? { captureTruncated: true } : {}),
    };
  }
  const finalDiscoveryScope = discoveryScope
    ? {
        ...discoveryScope,
        ...(mergedIncomplete.length > 0 ? { incompleteRoots: mergedIncomplete } : {}),
        ...(budgetExhausted ? { captureTruncated: true } : {}),
      }
    : null;
  return {
    discovered: true,
    ...(finalDiscoveryScope ? { discoveryScope: finalDiscoveryScope } : {}),
  };
}

export function resolveRecoveryEntry(entry, trigger) {
  if (entry?.kind !== 'symlink' || !['file', 'dir', 'junction'].includes(entry.recoveryType)) return null;
  if (trigger === 'pre-restore' || (trigger === 'auto:dotfiles-link' && entry.managedLink === true)) return entry;
  return null;
}

export function planAbsentRestoreEntry(entry, absTarget, snapshot, ctx) {
  const { allowedRoots, storeDir, classifyPathExclusion, readFileSingleFd, maxFileBytes, resolveClosestPhysicalPath, exactFsKey } = ctx;
  const excl = classifyPathExclusion(absTarget, { allowedRoots, storeDir, configDir: ctx.scopeOpts?.configDir });
  if (excl !== null) {
    return { ok: false, code: 'EACCES', error: `Refused to restore excluded target "${absTarget}" (${excl})`, path: absTarget };
  }
  if (!validCreationPath(snapshot.trigger, absTarget, entry, ctx.scopeOpts) || snapshot.exactPaths !== true) {
    return { ok: false, code: 'ECORRUPT', error: 'Unrecognized creation receipt' };
  }
  const live = checkCreatedFile(entry, readFileSingleFd, maxFileBytes, resolveClosestPhysicalPath);
  if (!live.ok) return live;
  if (live.missing) return { ok: true, skipped: { path: absTarget, reason: 'already-absent' } };
  if (isDotfilesLinkCreationReceipt(entry) && live.linkIdentity) {
    return {
      ok: true,
      planItem: {
        ...entry,
        liveExists: false,
        link: {
          key: exactFsKey(absTarget),
          path: absTarget,
          ...live.linkIdentity,
          entry: {
            path: absTarget,
            kind: 'symlink',
            sha256: null,
            sizeBytes: 0,
            mode: 0,
            mtimeMs: 0,
            symlinkTarget: entry.symlinkTarget,
            recoveryType: entry.recoveryType || (entry.targetKind === 'dir' ? (IS_WIN ? 'junction' : 'dir') : 'file'),
          },
        },
      },
    };
  }
  return { ok: true, planItem: { ...entry, liveExists: true } };
}

/**
 * @feature backup-store
 * @boundary Finalizes pending dotfiles-link creation receipts under the backup store lock and atomically rewrites the snapshot manifest with 0600 permissions.
 */
export function publishDotfilesCreationsUnlocked(dirs, id, createdEntries, helpers) {
  const byPath = new Map(
    (createdEntries || [])
      .filter((c) => c && typeof c.path === 'string' && c.path)
      .map((c) => [helpers.exactFsKey(path.resolve(c.path)), c])
  );
  const got = helpers.readSnapshotManifestFile(dirs.snapshotsDir, id);
  if (!got.ok) return got;
  const { snapshot } = got;
  if (snapshot.trigger !== 'auto:dotfiles-link' || snapshot.exactPaths !== true) {
    return { ok: false, code: 'EINVAL', error: 'Snapshot is not a dotfiles-link snapshot.' };
  }
  const nextEntries = [];
  let changed = false;
  for (const entry of snapshot.entries || []) {
    if (entry?.kind === 'absent' && entry.receiptKind === 'dotfiles-link' && entry.pending === true) {
      const rec = byPath.get(helpers.exactFsKey(entry.path));
      changed = true;
      if (!rec) continue;
      if (rec.method === 'symlink' || rec.method === 'junction') {
        if (!rec.linkIdentity || typeof rec.symlinkTarget !== 'string') continue;
        nextEntries.push({
          ...entry,
          method: rec.method,
          symlinkTarget: rec.symlinkTarget,
          linkIdentity: rec.linkIdentity,
          recoveryType: rec.recoveryType || (entry.targetKind === 'dir' ? (IS_WIN ? 'junction' : 'dir') : 'file'),
          pending: false,
        });
      } else if (rec.method === 'copy' && rec.fileId && rec.createdSha256) {
        nextEntries.push({
          ...entry,
          method: 'copy',
          fileId: rec.fileId,
          createdSha256: rec.createdSha256,
          pending: false,
        });
      }
      continue;
    }
    nextEntries.push(entry);
  }
  if (!changed) return { ok: true };
  snapshot.entries = nextEntries;
  const payload = JSON.stringify(snapshot, null, 2) + '\n';
  if (Number.isFinite(Number(helpers.maxManifestBytes)) && Buffer.byteLength(payload, 'utf8') > Number(helpers.maxManifestBytes)) {
    return {
      ok: false,
      code: 'EMANIFESTSIZE',
      error: `Finalized snapshot manifest exceeds maximum size limit (${helpers.maxManifestBytes} bytes).`,
    };
  }
  try {
    helpers.writeFileAtomicSecure(got.filePath, payload, 0o600);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

function readFdBoundedSync(fd, maxBytes) {
  const chunks = [];
  let totalRead = 0;
  const cap = maxBytes + 1;
  while (totalRead < cap) {
    const chunk = Buffer.allocUnsafe(Math.min(65536, cap - totalRead));
    const n = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (n <= 0) break;
    chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
    totalRead += n;
  }
  if (totalRead > maxBytes) return { ok: false, size: totalRead };
  return { ok: true, size: totalRead, text: Buffer.concat(chunks, totalRead).toString('utf8') };
}

async function readHandleBoundedAsync(handle, maxBytes) {
  const chunks = [];
  let totalRead = 0;
  const cap = maxBytes + 1;
  while (totalRead < cap) {
    const chunk = Buffer.allocUnsafe(Math.min(65536, cap - totalRead));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead <= 0) break;
    chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    totalRead += bytesRead;
  }
  if (totalRead > maxBytes) return { ok: false, size: totalRead };
  return { ok: true, size: totalRead, text: Buffer.concat(chunks, totalRead).toString('utf8') };
}

function readSkillSyncManifestBackupIdSync(fullPath) {
  let fd = null;
  try {
    // Windows lacks O_NOFOLLOW: reject symlinks/reparse points via lstat before opening so external targets are never opened or counted.
    if (!fs.constants.O_NOFOLLOW) {
      const pre = fs.lstatSync(fullPath);
      if (pre.isSymbolicLink() || !pre.isFile()) return null;
    }
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const leaf = fs.lstatSync(fullPath);
    if (leaf.isSymbolicLink() || !leaf.isFile() || leaf.dev !== st.dev || leaf.ino !== st.ino) return null;
    if (st.size > MAX_SKILL_SYNC_MANIFEST_BYTES) {
      return { size: st.size, backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    const read = readFdBoundedSync(fd, MAX_SKILL_SYNC_MANIFEST_BYTES);
    if (!read.ok) {
      return { size: Math.max(st.size, read.size), backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    try {
      const parsed = JSON.parse(read.text);
      if (!parsed || typeof parsed !== 'object') {
        return { size: st.size, backupId: null, error: 'sidecar-malformed' };
      }
      return {
        size: st.size,
        dev: String(st.dev),
        ino: String(st.ino),
        backupId: typeof parsed.backupId === 'string' && parsed.backupId ? parsed.backupId : null,
        error: null,
      };
    } catch {
      return { size: st.size, backupId: null, error: 'sidecar-malformed' };
    }
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ELOOP' || err?.code === 'ENXIO') return null;
    return { size: 0, backupId: null, error: err?.code || err?.message || 'sidecar-read-error', sizeUnknown: true };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of read-only sidecar manifest descriptor
      }
    }
  }
}

async function readSkillSyncManifestBackupIdAsync(fullPath) {
  let handle = null;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const pre = await fs.promises.lstat(fullPath);
      if (pre.isSymbolicLink() || !pre.isFile()) return null;
    }
    handle = await fs.promises.open(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const leaf = await fs.promises.lstat(fullPath);
    if (leaf.isSymbolicLink() || !leaf.isFile() || leaf.dev !== st.dev || leaf.ino !== st.ino) return null;
    if (st.size > MAX_SKILL_SYNC_MANIFEST_BYTES) {
      return { size: st.size, backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    const read = await readHandleBoundedAsync(handle, MAX_SKILL_SYNC_MANIFEST_BYTES);
    if (!read.ok) {
      return { size: Math.max(st.size, read.size), backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    try {
      const parsed = JSON.parse(read.text);
      if (!parsed || typeof parsed !== 'object') {
        return { size: st.size, backupId: null, error: 'sidecar-malformed' };
      }
      return {
        size: st.size,
        dev: String(st.dev),
        ino: String(st.ino),
        backupId: typeof parsed.backupId === 'string' && parsed.backupId ? parsed.backupId : null,
        error: null,
      };
    } catch {
      return { size: st.size, backupId: null, error: 'sidecar-malformed' };
    }
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ELOOP' || err?.code === 'ENXIO') return null;
    return { size: 0, backupId: null, error: err?.code || err?.message || 'sidecar-read-error', sizeUnknown: true };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // best-effort close of read-only sidecar manifest handle
      }
    }
  }
}

export function scanSkillSyncManifestSizes(storeDir) {
  const bySnapshotId = new Map();
  const errors = [];
  let unownedBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(storeDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = readSkillSyncManifestBackupIdSync(full);
      if (!info) continue;
      if (info.error) errors.push({ path: full, error: info.error, ...(info.sizeUnknown ? { sizeUnknown: true } : {}) });
      if (info.backupId) bySnapshotId.set(info.backupId, (bySnapshotId.get(info.backupId) || 0) + info.size);
      else unownedBytes += info.size;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') errors.push({ path: storeDir, code: err?.code || 'EIO', error: err?.message || String(err), sizeUnknown: true });
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { bySnapshotId, unownedBytes, errors };
}

export async function scanSkillSyncManifestSizesAsync(storeDir, { signal = null } = {}) {
  const bySnapshotId = new Map();
  const errors = [];
  let unownedBytes = 0;
  let d = null;
  try {
    d = await fs.promises.opendir(storeDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = await readSkillSyncManifestBackupIdAsync(full);
      if (!info) continue;
      if (info.error) errors.push({ path: full, error: info.error, ...(info.sizeUnknown ? { sizeUnknown: true } : {}) });
      if (info.backupId) bySnapshotId.set(info.backupId, (bySnapshotId.get(info.backupId) || 0) + info.size);
      else unownedBytes += info.size;
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') errors.push({ path: storeDir, code: err?.code || 'EIO', error: err?.message || String(err), sizeUnknown: true });
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { bySnapshotId, unownedBytes, errors };
}

/**
 * @feature backup-store
 * @boundary Scans backup store skill-sync sidecars with O_NOFOLLOW|O_NONBLOCK and unlinks only regular non-symlink sidecars whose backupId is no longer retained.
 */
export function gcOrphanedSkillSyncManifests(storeDir, survivingRecords, noteGcError) {
  const errors = [];
  const survivingIds = new Set(
    (survivingRecords || []).map((rec) => (rec?.snapshot || rec)?.id).filter((id) => typeof id === 'string' && id)
  );
  let removedSidecars = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(storeDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = readSkillSyncManifestBackupIdSync(full);
      if (!info) continue;
      if (info.error) {
        noteGcError(errors, full, new Error(info.error));
        remainingBytes += info.size;
        continue;
      }
      if (info.backupId && !survivingIds.has(info.backupId)) {
        const rmRes = removeVerifiedEntry(full, (heldPath) => {
          const moved = readSkillSyncManifestBackupIdSync(heldPath);
          return Boolean(
            moved &&
            !moved.error &&
            moved.dev === info.dev &&
            moved.ino === info.ino &&
            moved.backupId &&
            !survivingIds.has(moved.backupId)
          );
        });
        if (rmRes.ok) {
          removedSidecars += 1;
          freedBytes += info.size;
        } else if (rmRes.code === 'ECONFLICT') {
          const cur = readSkillSyncManifestBackupIdSync(full);
          remainingBytes += cur ? cur.size : info.size;
        } else if (rmRes.code !== 'ENOENT') {
          noteGcError(errors, full, new Error(rmRes.error));
          remainingBytes += info.size;
        }
      } else {
        remainingBytes += info.size;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') noteGcError(errors, storeDir, err);
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { removedSidecars, freedBytes, remainingBytes, errors };
}

/**
 * @feature backup-store
 * @boundary Asynchronously scans backup store skill-sync sidecars with O_NOFOLLOW|O_NONBLOCK and unlinks only regular non-symlink sidecars whose backupId is no longer retained.
 */
export async function gcOrphanedSkillSyncManifestsAsync(storeDir, survivingRecords, noteGcError, { signal = null } = {}) {
  const errors = [];
  const survivingIds = new Set(
    (survivingRecords || []).map((rec) => (rec?.snapshot || rec)?.id).filter((id) => typeof id === 'string' && id)
  );
  let removedSidecars = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  try {
    d = await fs.promises.opendir(storeDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = await readSkillSyncManifestBackupIdAsync(full);
      if (!info) continue;
      if (info.error) {
        noteGcError(errors, full, new Error(info.error));
        remainingBytes += info.size;
        continue;
      }
      if (info.backupId && !survivingIds.has(info.backupId)) {
        const rmRes = removeVerifiedEntry(full, (heldPath) => {
          const moved = readSkillSyncManifestBackupIdSync(heldPath);
          return Boolean(
            moved &&
            !moved.error &&
            moved.dev === info.dev &&
            moved.ino === info.ino &&
            moved.backupId &&
            !survivingIds.has(moved.backupId)
          );
        });
        if (rmRes.ok) {
          removedSidecars += 1;
          freedBytes += info.size;
        } else if (rmRes.code === 'ECONFLICT') {
          const cur = await readSkillSyncManifestBackupIdAsync(full);
          remainingBytes += cur ? cur.size : info.size;
        } else if (rmRes.code !== 'ENOENT') {
          noteGcError(errors, full, new Error(rmRes.error));
          remainingBytes += info.size;
        }
      } else {
        remainingBytes += info.size;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') noteGcError(errors, storeDir, err);
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { removedSidecars, freedBytes, remainingBytes, errors };
}

/**
 * Component-by-component local symlink resolver for skill directories (#647).
 * Checks remote UNC, protected auth paths, and backup exclusion rules at EVERY component and EVERY
 * symlink hop (including parent-directory aliases like `~/alias/sub` where `~/alias -> ~/.ssh`),
 * rejecting chains exceeding `maxHops` without ever calling `realpathSync` on an unverified target.
 *
 * @param {string} linkPath
 * @param {{ allowedRoots: string[], storeDir?: string, maxHops?: number, expectType?: 'dir' | 'file', isPathInsideOrEqual: (c: string, b: string) => boolean }} opts
 * @returns {{ ok: boolean, realTarget?: string, reason?: string, watchTarget?: string, watchLinks?: string[] }}
 */
export function resolveSkillLinkComponentWalk(linkPath, { allowedRoots, storeDir = '', maxHops = 16, expectType = 'dir', isPathInsideOrEqual }) {
  const isWin = process.platform === 'win32';
  const splitNativeSegments = (raw) => (isWin ? raw.split(/[\\/]+/) : raw.split('/')).filter(Boolean);
  const splitTarget = (p) => {
    const abs = path.resolve(p);
    const root = path.parse(abs).root;
    return { root, segments: splitNativeSegments(abs.slice(root.length)) };
  };
  const isInAllowedRoot = (candidate) => allowedRoots.some((r) => isPathInsideOrEqual(candidate, r));
  const checkPath = (candidate) => {
    if (isRemoteOrWslUncPath(candidate)) return 'outside-root';
    if (storeDir && isPathInsideOrEqual(candidate, storeDir)) return 'backup-store';
    if (isProtectedBackupAuthPath(candidate)) return 'protected-auth';
    // Apply root-relative exclusions (`cache/`, `backups/`, `logs/`, `sessions/`) only inside an allowed backup root,
    // so an ancestor above home (e.g. `/srv/backups/alice`) never falsely excludes eligible linked skills.
    if (!isInAllowedRoot(candidate)) return null;
    return classifyPolicyPathExclusion(candidate, { roots: allowedRoots });
  };

  if (isRemoteOrWslUncPath(linkPath)) return { ok: false, reason: 'outside-root' };
  const initialAbs = path.resolve(linkPath);
  const initial = splitTarget(initialAbs);
  let cur = initial.root;
  const queue = [...initial.segments];
  const watchLinks = [];
  const fail = (reason, extra = {}) => ({ ok: false, reason, ...(watchLinks.length > 0 ? { watchLinks } : {}), ...extra });
  let hops = 0;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (!seg || seg === '.') continue;
    if (seg === '..') {
      cur = path.dirname(cur);
      const upExcl = checkPath(cur);
      if (upExcl) return fail(upExcl);
      continue;
    }
    cur = path.join(cur, seg);
    const excl = checkPath(cur);
    if (excl) return fail(excl);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
        const missingFull = queue.length > 0 ? path.resolve(cur, ...queue) : cur;
        const missingExcl = checkPath(missingFull);
        const watchOk = !missingExcl && isInAllowedRoot(missingFull);
        return fail('symlink-dir', watchOk ? { watchTarget: missingFull } : {});
      }
      return fail('symlink-dir');
    }
    if (st.isSymbolicLink()) {
      if (cur !== initialAbs && isInAllowedRoot(cur)) watchLinks.push(cur);
      hops += 1;
      if (hops > maxHops) return fail('symlink-dir');
      let rawTarget;
      try {
        rawTarget = fs.readlinkSync(cur);
      } catch {
        return fail('symlink-dir');
      }
      if (isRemoteOrWslUncPath(rawTarget)) return fail('outside-root');
      // Preserve `..` segments until reached so `alias/../skill` resolves against `alias`'s physical target.
      if (path.isAbsolute(rawTarget)) {
        const root = path.parse(rawTarget).root;
        const segs = splitNativeSegments(rawTarget.slice(root.length));
        cur = root;
        queue.unshift(...segs);
      } else {
        const segs = splitNativeSegments(rawTarget);
        cur = path.dirname(cur);
        queue.unshift(...segs);
      }
    }
  }
  const finalExcl = checkPath(cur);
  if (finalExcl) return fail(finalExcl);
  if (!isInAllowedRoot(cur)) return fail('outside-root');
  try {
    const finalSt = fs.lstatSync(cur);
    if (expectType === 'file' ? !finalSt.isFile() : !finalSt.isDirectory()) {
      return fail(expectType === 'file' ? 'not-regular-file' : 'symlink-dir');
    }
  } catch {
    return fail(expectType === 'file' ? 'not-regular-file' : 'symlink-dir');
  }
  return { ok: true, realTarget: cur, ...(watchLinks.length > 0 ? { watchLinks } : {}) };
}

/** Walk one skill root's immediate children (including safe in-root symlinked skill dirs) synchronously (#647). */
export function walkSkillChildrenSync(walkRoot, absDir, category, ctx) {
  const { allowedRoots, storeDir, walkOpts, directWalkedRealDirs, symlinkWalkedRealDirs, walkedDirs, skipped, incompleteRoots, addFileIfExists, resolveSafeLinkedSkillDir, exactFsKey, realpathIfExists, walkDirectoryBounded, viaSymlinkRoot = false } = ctx;
  let d = null;
  try {
    d = fs.opendirSync(walkRoot);
    let ent;
    while ((ent = d.readSync()) !== null) {
      const childPath = path.join(walkRoot, ent.name);
      const childDirExcl = classifyWalkedDirExclusion(ent.name, { parentDir: walkRoot, aliasParentDir: absDir !== walkRoot ? absDir : '' });
      if (childDirExcl) { skipped.push({ path: childPath, reason: childDirExcl }); continue; }
      const kind = classifyDirentSync(ent, childPath);
      if (kind.error || kind.missing) { skipped.push({ path: childPath, reason: 'read-error' }); incompleteRoots.add(absDir); continue; }
      if (kind.isSymbolicLink) {
        const linked = resolveSafeLinkedSkillDir(childPath, allowedRoots, storeDir);
        if (Array.isArray(linked.watchLinks)) {
          for (const wl of linked.watchLinks) walkOpts.onDir?.(wl);
        }
        if (!linked.ok) {
          if (linked.watchTarget) walkOpts.onDir?.(linked.watchTarget);
          skipped.push({ path: childPath, reason: linked.reason });
          continue;
        }
        addFileIfExists(childPath, category, walkRoot, viaSymlinkRoot);
        const rKey = exactFsKey(linked.realTarget);
        if (!directWalkedRealDirs.has(rKey) && !symlinkWalkedRealDirs.has(rKey)) {
          symlinkWalkedRealDirs.add(rKey);
          walkOpts.onDir?.(linked.realTarget);
          const walked = walkDirectoryBounded(linked.realTarget, walkOpts);
          // Never grant `--exact` removal authority over a physical directory reached only via a skill symlink.
          appendWalkSkipped(skipped, walked.skipped, linked.realTarget, incompleteRoots);
          for (const f of walked.files) addFileIfExists(f, category, linked.realTarget, true);
        }
        continue;
      }
      if (kind.isDirectory) {
        const rKey = exactFsKey(realpathIfExists(childPath) || childPath);
        if (viaSymlinkRoot) {
          if (directWalkedRealDirs.has(rKey) || symlinkWalkedRealDirs.has(rKey)) continue;
          symlinkWalkedRealDirs.add(rKey);
        } else {
          if (directWalkedRealDirs.has(rKey)) continue;
          directWalkedRealDirs.add(rKey);
        }
        const walked = walkDirectoryBounded(childPath, walkOpts);
        if (!viaSymlinkRoot && walked.skipped.length === 0) walkedDirs.push(childPath);
        appendWalkSkipped(skipped, walked.skipped, childPath, incompleteRoots);
        for (const f of walked.files) addFileIfExists(f, category, childPath, viaSymlinkRoot);
      } else if (kind.isFile) {
        addFileIfExists(childPath, category, walkRoot, viaSymlinkRoot);
      }
    }
  } catch {
    skipped.push({ path: absDir, reason: 'read-error' });
    incompleteRoots.add(absDir);
  } finally {
    if (d) { try { d.closeSync(); } catch { /* best-effort close of directory handle */ } }
  }
}

/** Combined skill-sync + SBOM sidecar size scan (sync). */
export function scanAllBackupSidecarSizes(storeDir) {
  const sizes = scanSkillSyncManifestSizes(storeDir);
  mergeBackupSbomSizes(storeDir, sizes);
  return sizes;
}

/** Combined skill-sync + SBOM sidecar size scan (async). */
export async function scanAllBackupSidecarSizesAsync(storeDir, opts = {}) {
  const sizes = await scanSkillSyncManifestSizesAsync(storeDir, opts);
  mergeBackupSbomSizes(storeDir, sizes);
  return sizes;
}

/** Combined skill-sync + SBOM sidecar orphan GC (sync). */
export function gcAllOrphanedBackupSidecars(storeDir, survivingRecords, noteGcError) {
  const res = gcOrphanedSkillSyncManifests(storeDir, survivingRecords, noteGcError);
  const sbomGc = gcOrphanedBackupSboms(storeDir, survivingRecords, noteGcError);
  return { ...res, remainingBytes: res.remainingBytes + sbomGc.remainingBytes, freedBytes: res.freedBytes + sbomGc.freedBytes, errors: [...(res.errors || []), ...sbomGc.errors] };
}

/** Combined skill-sync + SBOM sidecar orphan GC (async). */
export async function gcAllOrphanedBackupSidecarsAsync(storeDir, survivingRecords, noteGcError, opts = {}) {
  const res = await gcOrphanedSkillSyncManifestsAsync(storeDir, survivingRecords, noteGcError, opts);
  const sbomGc = gcOrphanedBackupSboms(storeDir, survivingRecords, noteGcError);
  return { ...res, remainingBytes: res.remainingBytes + sbomGc.remainingBytes, freedBytes: res.freedBytes + sbomGc.freedBytes, errors: [...(res.errors || []), ...sbomGc.errors] };
}

/** Async counterpart of `walkSkillChildrenSync` (#647). */
export async function walkSkillChildrenAsync(walkRoot, absDir, category, ctx) {
  const { allowedRoots, storeDir, walkOpts, directWalkedRealDirs, symlinkWalkedRealDirs, walkedDirs, skipped, incompleteRoots, addFileIfExistsAsync, resolveSafeLinkedSkillDir, exactFsKey, realpathIfExists, walkDirectoryBoundedAsync, signal, viaSymlinkRoot = false } = ctx;
  let d = null;
  try {
    d = await fs.promises.opendir(walkRoot);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      const childPath = path.join(walkRoot, ent.name);
      const childDirExcl = classifyWalkedDirExclusion(ent.name, { parentDir: walkRoot, aliasParentDir: absDir !== walkRoot ? absDir : '' });
      if (childDirExcl) { skipped.push({ path: childPath, reason: childDirExcl }); continue; }
      const kind = await classifyDirentAsync(ent, childPath);
      if (signal?.aborted) break;
      if (kind.error || kind.missing) { skipped.push({ path: childPath, reason: 'read-error' }); incompleteRoots.add(absDir); continue; }
      if (kind.isSymbolicLink) {
        const linked = resolveSafeLinkedSkillDir(childPath, allowedRoots, storeDir);
        if (Array.isArray(linked.watchLinks)) {
          for (const wl of linked.watchLinks) walkOpts.onDir?.(wl);
        }
        if (!linked.ok) {
          if (linked.watchTarget) walkOpts.onDir?.(linked.watchTarget);
          skipped.push({ path: childPath, reason: linked.reason });
          continue;
        }
        await addFileIfExistsAsync(childPath, category, walkRoot, viaSymlinkRoot);
        const rKey = exactFsKey(linked.realTarget);
        if (!directWalkedRealDirs.has(rKey) && !symlinkWalkedRealDirs.has(rKey)) {
          symlinkWalkedRealDirs.add(rKey);
          const walked = await walkDirectoryBoundedAsync(linked.realTarget, walkOpts);
          if (signal?.aborted) break;
          // Never grant `--exact` removal authority over a physical directory reached only via a skill symlink.
          appendWalkSkipped(skipped, walked.skipped, linked.realTarget, incompleteRoots);
          for (const f of walked.files) {
            await addFileIfExistsAsync(f, category, linked.realTarget, true);
            if (signal?.aborted) break;
          }
        }
        continue;
      }
      if (kind.isDirectory) {
        const rKey = exactFsKey(realpathIfExists(childPath) || childPath);
        if (viaSymlinkRoot) {
          if (directWalkedRealDirs.has(rKey) || symlinkWalkedRealDirs.has(rKey)) continue;
          symlinkWalkedRealDirs.add(rKey);
        } else {
          if (directWalkedRealDirs.has(rKey)) continue;
          directWalkedRealDirs.add(rKey);
        }
        const walked = await walkDirectoryBoundedAsync(childPath, walkOpts);
        if (!viaSymlinkRoot && !signal?.aborted && walked.skipped.length === 0) walkedDirs.push(childPath);
        if (signal?.aborted) break;
        appendWalkSkipped(skipped, walked.skipped, childPath, incompleteRoots);
        for (const f of walked.files) {
          await addFileIfExistsAsync(f, category, childPath, viaSymlinkRoot);
          if (signal?.aborted) break;
        }
      } else if (kind.isFile) {
        await addFileIfExistsAsync(childPath, category, walkRoot, viaSymlinkRoot);
      }
    }
  } catch {
    skipped.push({ path: absDir, reason: 'read-error' });
    incompleteRoots.add(absDir);
  } finally {
    if (d) { try { await d.close(); } catch { /* best-effort close of directory handle */ } }
  }
}
