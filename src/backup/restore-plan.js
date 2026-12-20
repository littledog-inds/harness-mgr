// Restore path planning, containment verification, and worker commit helpers.

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { isWriteLockPath } from '../atomic-stage.js';
import { isDotfilesLinkCreationReceipt, undoCreation } from '../backup-created-file.js';
import { findExpectedRestoreMode, handleRestorePlanError, inspectRestorePath, resolveRestorePrecondition, storeUsesLink } from '../backup-restore-path.js';
import { runRestoreWorker } from '../backup-restore-worker.js';
import { planAbsentRestoreEntry, resolveRecoveryEntry } from '../backup-sidecars.js';
import { createCheckedInstructionLink, instructionLinkRoot, safeDanglingTarget } from '../doctor/dangling-links.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import { canonicalizeNonLinkPrefix, isCaseInsensitiveDir, realpathPhysical, resolveClosestPhysicalPath } from '../physical-dir.js';
import { IS_WIN } from '../platform.js';
import { readFileSingleFdForBackup } from './blobs.js';
import { MAX_FILE_BYTES, exactFsKey } from './constants.js';
import {
  buildAllowedJournalPaths,
  classifyPathExclusion,
  classifyPathRulesOnly,
  classifyPathVariants,
  isPathInsideOrEqual,
  isProtectedBackupAuthPath,
  localCodexHome,
  realpathIfExists,
  remapLegacyConfigEntryPath,
  resolveBackupConfigDir,
} from './policy.js';

export function claimRestoreTarget(seen, key, absTarget, id) {
  if (seen.has(key)) return { ok: false, code: 'EAMBIGUOUS', error: `Restore aborted: duplicate resolved restore destination "${absTarget}" in snapshot ${id}`, path: absTarget };
  seen.add(key);
  return null;
}

// Prefer the outermost allowed root so a nested root cannot hide a linked
// component. A configured root itself may be an intentional home alias.
export function getRestoreRoots(allowedRoots) {
  const roots = new Map();
  for (const root of allowedRoots) {
    const realRoot = resolveClosestPhysicalPath(root);
    if (exactFsKey(realRoot) === exactFsKey(path.parse(realRoot).root)) continue;
    roots.set(root, realRoot);
    if (IS_WIN) {
      try { const jsReal = fs.realpathSync(root); if (exactFsKey(jsReal) !== exactFsKey(path.parse(jsReal).root)) roots.set(jsReal, realRoot); } catch { /* root may not exist yet */ }
    }
    roots.set(realRoot, realRoot);
  }
  return [...roots].sort(([a], [b]) => a.length - b.length);
}

function assertSafeManagedRecoveryTarget(file, parentDir, rawTarget) {
  const raw = String(rawTarget || '');
  if (!raw || isRemoteOrWslUncPath(raw)) {
    throw Object.assign(new Error(`Refused to restore excluded symlink target "${file}" (remote-target)`), { code: 'EACCES' });
  }
  let cur = path.resolve(parentDir, raw);
  for (let hop = 0; hop < 16; hop += 1) {
    if (isRemoteOrWslUncPath(cur)) {
      throw Object.assign(new Error(`Refused to restore excluded symlink target "${file}" (remote-target)`), { code: 'EACCES' });
    }
    const phys = resolveClosestPhysicalPath(cur);
    if (isRemoteOrWslUncPath(phys) || isProtectedBackupAuthPath(cur) || isProtectedBackupAuthPath(phys)) {
      throw Object.assign(new Error(`Refused to restore excluded symlink target "${file}" (protected-auth)`), { code: 'EACCES' });
    }
    let nextRaw;
    try {
      nextRaw = fs.readlinkSync(cur);
    } catch {
      break;
    }
    if (isRemoteOrWslUncPath(nextRaw)) {
      throw Object.assign(new Error(`Refused to restore excluded symlink target "${file}" (remote-target)`), { code: 'EACCES' });
    }
    cur = path.resolve(path.dirname(cur), nextRaw);
  }
  const finalPhys = resolveClosestPhysicalPath(cur);
  if (isRemoteOrWslUncPath(cur) || isRemoteOrWslUncPath(finalPhys) || isProtectedBackupAuthPath(cur) || isProtectedBackupAuthPath(finalPhys)) {
    throw Object.assign(new Error(`Refused to restore excluded symlink target "${file}" (protected-auth)`), { code: 'EACCES' });
  }
}

export function planRestorePath(file, roots, storeDir, recovery, linkEntries, managedCopyAllowMap = null, configDir = '') {
  if (isRemoteOrWslUncPath(file)) {
    throw Object.assign(new Error(`Refused restore outside a configured root: "${file}"`), { code: 'EACCES' });
  }
  let restoreFile = file;
  let anchor = roots.find(([dir]) => isPathInsideOrEqual(restoreFile, dir));
  if (!anchor && IS_WIN) {
    restoreFile = canonicalizeNonLinkPrefix(file);
    anchor = roots.find(([dir]) => isPathInsideOrEqual(restoreFile, dir));
  }
  if (!anchor || exactFsKey(anchor[0]) === exactFsKey(restoreFile) || isRemoteOrWslUncPath(restoreFile)) {
    throw Object.assign(new Error(`Refused restore outside a configured root: "${file}"`), { code: 'EACCES' });
  }
  const [root, realRoot] = anchor;
  checkRestoreRoot({ root, realRoot });
  const realStoreDir = resolveClosestPhysicalPath(storeDir);
  const physicalFile = path.join(realRoot, path.relative(root, restoreFile));
  const canonicalTarget = IS_WIN ? canonicalizeNonLinkPrefix(restoreFile) : null;
  const storeCtx = { storeDir, realStoreDir, allowedRoots: roots.flat().filter(Boolean), allowedJournalPaths: buildAllowedJournalPaths(configDir) };
  // Check the eventual destination, even when an existing ancestor currently
  // points elsewhere. The restore walk detaches that link before descending.
  const initialReason = classifyPathVariants([file, restoreFile, physicalFile, canonicalTarget], storeCtx);
  if (initialReason) throw Object.assign(new Error(`Refused to restore excluded target "${file}" (${initialReason})`), { code: 'EACCES' });
  const state = inspectRestorePath(root, restoreFile, Boolean(recovery && !recovery.managedLink), realRoot, linkEntries);
  const checkedTarget = path.join(state.anchor.path, ...state.parts);
  const liveRealTarget = state.liveExists ? realpathIfExists(checkedTarget) : null;
  if (state.liveExists && (!liveRealTarget || path.dirname(liveRealTarget) !== state.anchor.path)) {
    throw Object.assign(new Error('Restore destination changed during preflight'), { code: 'ECONFLICT' });
  }
  const dedupeKey = isCaseInsensitiveDir(state.anchor.path) ? exactFsKey(liveRealTarget || checkedTarget).toLowerCase() : exactFsKey(liveRealTarget || checkedTarget);
  const checkedReason = classifyPathVariants([checkedTarget, liveRealTarget], storeCtx);
  if (checkedReason) throw Object.assign(new Error(`Refused to restore excluded target "${file}" (${checkedReason})`), { code: 'EACCES' });
  if (recovery) {
    if (recovery.managedLink === true) {
      assertSafeManagedRecoveryTarget(file, path.dirname(physicalFile), recovery.symlinkTarget);
    }
    if (recovery.managedLink === true && state.link && state.parts.length === 1) {
      const linkPath = state.link.path;
      const physicalLink = path.join(realRoot, path.relative(root, linkPath));
      if (exactFsKey(realpathPhysical(path.dirname(linkPath))) !== exactFsKey(path.dirname(physicalLink))) {
        throw Object.assign(new Error('Restore parent changed during preflight'), { code: 'ECONFLICT' });
      }
      if (isPathInsideOrEqual(storeDir, linkPath) || isPathInsideOrEqual(realStoreDir, physicalLink) || storeUsesLink(storeDir, state.link)) {
        throw Object.assign(new Error('Refused to detach an ancestor of the backup store'), { code: 'EACCES' });
      }
      const alreadyMatchesRecovery =
        state.link.entry?.symlinkTarget === recovery.symlinkTarget &&
        (!IS_WIN || state.link.entry?.recoveryType === recovery.recoveryType);
      return {
        root,
        realRoot,
        dedupeKey,
        ...state,
        ...(alreadyMatchesRecovery ? { link: null } : {}),
        action: alreadyMatchesRecovery ? 'unchanged' : 'overwrite',
        alreadyMatchesRecovery,
        recovery,
      };
    }
    if (recovery.managedLink === true && !state.link && state.liveExists && state.parts.length === 1 && managedCopyAllowMap?.size > 0) {
      const expectedCopySha = managedCopyAllowMap.get(exactFsKey(restoreFile)) || managedCopyAllowMap.get(exactFsKey(file)) || null;
      if (expectedCopySha) {
        const liveRead = readFileSingleFdForBackup(checkedTarget, MAX_FILE_BYTES);
        const liveSha = liveRead?.status === 'file' && Buffer.isBuffer(liveRead.buffer)
          ? crypto.createHash('sha256').update(liveRead.buffer).digest('hex')
          : null;
        if (liveSha !== expectedCopySha) {
          throw Object.assign(new Error(`Move the modified copy aside before recovering the link at "${file}"`), { code: 'ECONFLICT' });
        }
        return { root, realRoot, dedupeKey, ...state, action: 'overwrite', replaceManagedCopy: true, managedCopyExpectedSha256: expectedCopySha, recovery };
      }
    }
    if (state.link || state.liveExists) {
      throw Object.assign(new Error(`Move the current entry aside before recovering the link at "${file}"`), { code: 'ECONFLICT' });
    }
    return { root, realRoot, dedupeKey, ...state, action: 'create', recovery };
  }
  if (state.link) {
    const linkPath = state.link.path;
    const physicalLink = path.join(realRoot, path.relative(root, linkPath));
    if (exactFsKey(realpathPhysical(path.dirname(linkPath))) !== exactFsKey(path.dirname(physicalLink))) {
      throw Object.assign(new Error('Restore parent changed during preflight'), { code: 'ECONFLICT' });
    }
    if (isPathInsideOrEqual(storeDir, linkPath) || isPathInsideOrEqual(realStoreDir, physicalLink) || storeUsesLink(storeDir, state.link)) {
      throw Object.assign(new Error('Refused to detach an ancestor of the backup store'), { code: 'EACCES' });
    }
    // Preserve exclusions on the link itself and on protected physical parents.
    const linkReason = classifyPathRulesOnly(linkPath, storeCtx) || classifyPathRulesOnly(physicalLink, storeCtx);
    const linkTarget = path.resolve(path.dirname(physicalLink), state.link.entry.symlinkTarget);
    const targetFile = path.resolve(linkTarget, ...state.parts.slice(1));
    const reason = linkReason || classifyPathRulesOnly(targetFile, storeCtx);
    if (reason) throw Object.assign(new Error(`Refused to restore excluded target "${file}" (${reason})`), { code: 'EACCES' });
  }
  const action = state.liveExists || (state.link && state.parts.length === 1) ? 'overwrite' : 'create';
  return { root, realRoot, dedupeKey, action, ...state };
}

// A pre-restore snapshot keeps the link text (even for an external target).
// It must not read or discover files in the target. The detach worker checks
// this same link text and identity again in the selected parent directory.
export function getRecoveryLinks(plan) {
  const entries = new Map();
  for (const { link } of plan) {
    if (link) entries.set(link.key, link.entry);
  }
  return [...entries.values()];
}

export function checkRestoreRoot(item) {
  if (exactFsKey(resolveClosestPhysicalPath(item.root)) !== exactFsKey(item.realRoot)) {
    throw Object.assign(new Error('Restore root changed before write'), { code: 'ECONFLICT' });
  }
}

export function commitRestoreItem(item, bytes, hashes, replaced, asyncMode = false, expectedModes = null, expectedCurrentHashes = null, createdAbsentDirs = null, expectedCurrentModes = null) {
  checkRestoreRoot(item);
  const link = item.link && !replaced.has(item.link.key) ? item.link : null;
  const key = exactFsKey(item.path);
  const { expectedHash, expectedMode: explicitExpectedMode, absentDir, absentDirConstraint } =
    resolveRestorePrecondition(item, hashes.get(key), expectedCurrentHashes, createdAbsentDirs, expectedCurrentModes);
  const preMode = expectedModes instanceof Map && expectedModes.has(key) ? expectedModes.get(key) : undefined;
  let expectedMode = explicitExpectedMode !== undefined ? explicitExpectedMode : preMode;
  if (explicitExpectedMode !== undefined && preMode !== undefined) {
    const modeMask = process.platform === 'win32' ? 0o200 : 0o777;
    if ((Number(explicitExpectedMode) & modeMask) !== (Number(preMode) & modeMask)) {
      throw Object.assign(new Error('Restore refused: target file permissions changed since preview'), { code: 'ECONFLICT' });
    }
  }
  const req = {
    anchor: item.anchor, parts: item.parts, hostRootParts: item.hostRootParts, link, recovery: item.recovery, expectedHash,
    ...(item.replaceManagedCopy ? { replaceManagedCopy: true } : {}),
    ...(expectedMode !== undefined ? { expectedMode } : {}),
    mode: item.mode, sha256: item.sha256, limit: MAX_FILE_BYTES,
    ...(absentDirConstraint ? { absentDirConstraint } : {}),
  };
  const out = runRestoreWorker(req, bytes, asyncMode);
  if (!absentDir || !absentDirConstraint?.mustCreateExclusive || !createdAbsentDirs) return out;
  return asyncMode ? out.then((id) => { if (id) createdAbsentDirs.set(absentDir, id); }) : (out && createdAbsentDirs.set(absentDir, out));
}

// Only the dedicated one-link Doctor snapshot can recreate a symlink. Both the
// destination and its missing referent must still meet the Doctor allowlist.
export function restoreDanglingInstructionLink(snapshot, entries, allowedRoots, storeDir, dryRun) {
  const fail = (error) => ({ ok: false, code: 'EACCES', error });
  if (snapshot.entries.length !== 1 || entries.length !== 1 || entries[0].kind !== 'symlink') {
    return fail('Invalid dangling symlink snapshot');
  }
  const { path: file, symlinkTarget: raw, restoreLinkType } = entries[0];
  const root = instructionLinkRoot(file, allowedRoots, { nestedProjects: true });
  if (!root || !path.isAbsolute(file) || path.resolve(file) !== file ||
      !safeDanglingTarget(file, raw, allowedRoots) ||
      classifyPathExclusion(file, { allowedRoots, storeDir }) ||
      classifyPathExclusion(path.resolve(path.dirname(file), raw), { allowedRoots, storeDir }) ||
      (IS_WIN && !['file', 'dir', 'junction'].includes(restoreLinkType))) {
    return fail('Link path or target no longer meets restore safety checks');
  }
  try {
    let dir = root;
    if (!fs.lstatSync(dir).isDirectory()) return fail('Unsafe symlink restore root');
    for (const part of path.relative(root, path.dirname(file)).split(path.sep)) {
      dir = path.join(dir, part);
      if (!fs.lstatSync(dir).isDirectory()) return fail('Unsafe symlink restore ancestor');
    }
    if (fs.lstatSync(file, { throwIfNoEntry: false })) return fail('Restore destination already exists');
    if (!dryRun && !createCheckedInstructionLink(file, raw, root, IS_WIN ? restoreLinkType : undefined)) {
      return fail('Unable to create the link in the checked parent directory');
    }
  } catch (err) {
    return { ok: false, code: err.code || 'EIO', error: 'Unable to restore the dangling symlink' };
  }
  return { ok: true, dryRun, snapshotId: snapshot.id, preRestoreSnapshotId: null,
    restored: [{ path: file, sizeBytes: 0, sha256: null, action: 'create' }], skipped: [] };
}

export function prepareRestoreEntry(entry, ctx) {
  const {
    id, snapshot, opts, dirs, allowedRoots, restoreRoots, linkEntries,
    managedCopyAllowMap, allowLegacyRemap, snapshotEntryKeys, seenResolvedTargets,
  } = ctx;
  const mappedPath = allowLegacyRemap
    ? remapLegacyConfigEntryPath(entry.path, opts, snapshotEntryKeys)
    : entry.path;
  const recovery = resolveRecoveryEntry(entry, snapshot.trigger);
  if (entry.kind === 'symlink' && !recovery) return { status: 'skip', skipped: { path: mappedPath, reason: 'symlink-not-restored' } };
  if (entry.kind !== 'file' && entry.kind !== 'absent' && !recovery) return { status: 'skip', skipped: { path: mappedPath, reason: 'unsupported-kind' } };

  const absTarget = path.resolve(mappedPath);
  if (isWriteLockPath(absTarget)) return { status: 'error', error: { ok: false, code: 'EINVAL', error: 'Restore target is reserved for the atomic write lock.', path: absTarget } };

  const normTargetKey = exactFsKey(absTarget);
  const dupRaw = claimRestoreTarget(seenResolvedTargets, normTargetKey, absTarget, id);
  if (dupRaw) return { status: 'error', error: dupRaw };

  if (entry.kind === 'absent') {
    const absentPlan = planAbsentRestoreEntry(entry, absTarget, snapshot, {
      allowedRoots,
      storeDir: dirs.storeDir,
      scopeOpts: {
        homeDir: opts.homeDir,
        configDir: resolveBackupConfigDir(opts),
        xdgConfigHome: opts.xdgConfigHome,
        appData: opts.appData,
        localAppData: opts.localAppData,
        codexHome: localCodexHome(opts),
        storeDir: dirs.storeDir,
      },
      classifyPathExclusion,
      readFileSingleFd: readFileSingleFdForBackup,
      maxFileBytes: MAX_FILE_BYTES,
      resolveClosestPhysicalPath,
      exactFsKey,
    });
    if (!absentPlan.ok) return { status: 'error', error: absentPlan };
    if (absentPlan.skipped) return { status: 'skip', skipped: absentPlan.skipped };
    return { status: 'plan', item: absentPlan.planItem };
  }

  let destination;
  try {
    destination = planRestorePath(absTarget, restoreRoots, dirs.storeDir, recovery, linkEntries, managedCopyAllowMap, opts.configDir === null ? '' : resolveBackupConfigDir(opts));
    const physicalKey = destination.dedupeKey;
    if (physicalKey !== normTargetKey) {
      const dupPhys = claimRestoreTarget(seenResolvedTargets, physicalKey, absTarget, id);
      if (dupPhys) return { status: 'error', error: dupPhys };
    }
    if (recovery) {
      return { status: 'plan', item: { path: absTarget, ...destination, sizeBytes: 0, sha256: null } };
    }
  } catch (err) {
    const skipped = [];
    const error = handleRestorePlanError(err, absTarget, opts.targetPath ?? undefined, skipped);
    return error ? { status: 'error', error } : { status: 'skip', skipped: skipped[0] };
  }

  return { status: 'verify-blob', absTarget, destination };
}

export function buildPreRestoreSnapshotOpts(snapshot, id, existingLivePaths, opts) {
  return {
    ...opts,
    trigger: 'pre-restore',
    note: `Pre-restore safety snapshot before restoring ${id}`,
    targets: existingLivePaths,
    fileTargets: existingLivePaths,
    requiredPaths: existingLivePaths,
    targetCategories: new Map(
      (snapshot.entries || [])
        .filter((e) => (e?.category || e?.shellProfile) && typeof e.path === 'string')
        .map((e) => [exactFsKey(e.path), { category: e.category || null, shellProfile: e.shellProfile === true }])
    ),
    skipPrune: true,
  };
}

export function formatPreRestoreError(preRes, allowAbortCode = false) {
  return {
    ok: false,
    code: allowAbortCode && preRes.code === 'EABORTED' ? 'EABORTED' : 'EPREBACKUP',
    error:
      allowAbortCode && preRes.code === 'EABORTED'
        ? preRes.error
        : preRes.code === 'EPREBACKUP'
          ? `Restore aborted: ${preRes.error}`
          : `Restore aborted: failed to create pre-restore safety snapshot: ${preRes.error || 'unknown error'}`,
    ...(Array.isArray(preRes.missingPaths) ? { missingPaths: preRes.missingPaths } : {}),
    preRestoreSnapshotId: null,
  };
}

export function undoAbsentRestoreItem(item, dirs, allowedRoots, opts, preCapturedHashByPath) {
  if (classifyPathExclusion(item.path, { allowedRoots, storeDir: dirs.storeDir, configDir: opts.configDir === null ? '' : resolveBackupConfigDir(opts) }) !== null ||
      (!isDotfilesLinkCreationReceipt(item) && preCapturedHashByPath.get(exactFsKey(item.path)) !== item.createdSha256)) {
    return { ok: false, code: 'ECONFLICT', error: 'Restore refused because the target changed.' };
  }
  return undoCreation(item, readFileSingleFdForBackup, MAX_FILE_BYTES, resolveClosestPhysicalPath, process.platform === 'win32' ? undefined : findExpectedRestoreMode(item.path, opts.expectedCurrentModes));
}

export function buildRestoreResult(id, preRestoreSnapshotId, restored, exactRes, skipped, snapshot, retentionWarning) {
  return {
    ok: true,
    dryRun: false,
    snapshotId: id,
    preRestoreSnapshotId,
    restored,
    ...(exactRes.removed.length > 0 ? { removed: exactRes.removed } : {}),
    skipped,
    ...(Array.isArray(snapshot.skipped) && snapshot.skipped.length > 0 ? { snapshotSkipped: snapshot.skipped } : {}),
    ...(retentionWarning ? { retentionWarning } : {}),
  };
}
