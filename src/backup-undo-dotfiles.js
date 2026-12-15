// Dotfiles ownership verification and state-sync helpers for `hm undo` (#645).

import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import {
  inspectAndHashDirectory,
  readDotfilesState,
  resolveAllowlistedSourceRelPath,
  resolveDotfilesEnv,
  saveDotfilesState,
} from './dotfiles.js';

const MAX_OWNERSHIP_VERIFY_BYTES = 2 * 1024 * 1024;
const SHA256_HEX_RE = /^[a-f0-9]{64}$/i;

function normPathCmp(p) {
  const abs = path.resolve(String(p || ''));
  return IS_WIN ? abs.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : abs.replace(/\/+$/, '');
}

export function readDotfilesUndoPreviewState(snap) {
  if (String(snap?.trigger || '').toLowerCase() !== 'auto:dotfiles-link') {
    return { active: false, state: null, expectedHash: null, allowedManagedCopyReplacements: [] };
  }
  const { state, expectedHash } = readDotfilesState();
  const allowedManagedCopyReplacements = [];
  if (!state.error && state.entries && typeof state.entries === 'object') {
    for (const rec of Object.values(state.entries)) {
      if (!rec || rec.method !== 'copy') continue;
      if (typeof rec.targetPath !== 'string' || !rec.targetPath) continue;
      if (typeof rec.targetHash !== 'string' || !SHA256_HEX_RE.test(rec.targetHash)) continue;
      allowedManagedCopyReplacements.push({ path: rec.targetPath, expectedSha256: rec.targetHash });
    }
  }
  return { active: true, state, expectedHash: expectedHash ?? null, allowedManagedCopyReplacements };
}

function captureLiveOwnershipTargetState(targetPath, kind) {
  if (kind === 'absent') {
    try {
      fs.lstatSync(targetPath);
      return { ok: false, state: 'present' };
    } catch (err) {
      return err?.code === 'ENOENT' ? { ok: true, kind: 'absent' } : { ok: false, state: err?.code || 'error' };
    }
  }
  if (kind === 'symlink') {
    try {
      return { ok: true, kind: 'symlink', target: fs.readlinkSync(targetPath) };
    } catch (err) {
      return { ok: false, state: err?.code || 'not-symlink' };
    }
  }
  let fd = null;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const pre = fs.lstatSync(targetPath);
      if (pre.isSymbolicLink() || !pre.isFile()) return { ok: false, state: 'not-file' };
    }
    fd = fs.openSync(targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_OWNERSHIP_VERIFY_BYTES) return { ok: false, state: 'not-file' };
    const chunks = [];
    let total = 0;
    const cap = MAX_OWNERSHIP_VERIFY_BYTES + 1;
    while (total < cap) {
      const buf = Buffer.allocUnsafe(Math.min(65536, cap - total));
      const n = fs.readSync(fd, buf, 0, buf.length, null);
      if (n <= 0) break;
      chunks.push(n === buf.length ? buf : buf.subarray(0, n));
      total += n;
    }
    if (total > MAX_OWNERSHIP_VERIFY_BYTES) return { ok: false, state: 'too-large' };
    const sha256 = crypto.createHash('sha256').update(Buffer.concat(chunks, total)).digest('hex');
    const modeMask = IS_WIN ? 0o200 : 0o777;
    return { ok: true, kind: 'file', sha256, mode: Number(st.mode) & modeMask };
  } catch (err) {
    return { ok: false, state: err?.code || 'read-error' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of read-only verification descriptor
      }
    }
  }
}

function sameCapturedLiveState(a, b) {
  if (!a?.ok || !b?.ok || a.kind !== b.kind) return false;
  if (a.kind === 'absent') return true;
  if (a.kind === 'symlink') return a.target === b.target;
  return a.sha256 === b.sha256 && a.mode === b.mode;
}

function matchesSnapshotLiveState(live, check) {
  if (!live?.ok || live.kind !== check.kind) return false;
  if (check.kind === 'absent') return true;
  if (check.kind === 'symlink') return check.expectedSymlinkTarget === null || live.target === check.expectedSymlinkTarget;
  if (check.expectedSha256 && live.sha256 !== check.expectedSha256) return false;
  if (check.expectedMode !== null && check.expectedMode !== undefined) {
    const modeMask = IS_WIN ? 0o200 : 0o777;
    if ((live.mode & modeMask) !== (Number(check.expectedMode) & modeMask)) return false;
  }
  return true;
}

function validateManagedOwnerTarget(entry, dotEnv) {
  const owner = entry?.managedOwner;
  if (!owner || typeof owner.repoKey !== 'string' || !owner.repoKey || typeof owner.sourcePath !== 'string' || !owner.sourcePath) {
    return null;
  }
  const resolved = resolveAllowlistedSourceRelPath(owner.repoKey, dotEnv);
  if (!resolved) return null;
  const hostKey = normPathCmp(resolved.hostPath);
  const eKey = normPathCmp(entry.path);
  if (typeof owner.targetPath === 'string' && owner.targetPath && normPathCmp(owner.targetPath) !== hostKey) {
    return null;
  }
  if (resolved.kind === 'dir') {
    const isExactDirLink = entry.kind === 'symlink' && eKey === hostKey;
    const isDirChild = entry.kind === 'file' && eKey.startsWith(`${hostKey}/`);
    if (!isExactDirLink && !isDirChild) return null;
    return { resolved, hostPath: resolved.hostPath, hostKey, isDirChild };
  }
  if (eKey !== hostKey) return null;
  return { resolved, hostPath: resolved.hostPath, hostKey, isDirChild: false };
}

function validatedPriorUnmanagedDirKey(entry, dotEnv, stateEntries) {
  if (typeof entry?.priorUnmanagedTarget !== 'string' || !entry.priorUnmanagedTarget) return null;
  const targetKey = normPathCmp(entry.priorUnmanagedTarget);
  const eKey = normPathCmp(entry.path);
  if (!eKey.startsWith(`${targetKey}/`)) return null;
  for (const [rk, rec] of Object.entries(stateEntries || {})) {
    if (!rec || typeof rec.targetPath !== 'string' || normPathCmp(rec.targetPath) !== targetKey) continue;
    const resolved = resolveAllowlistedSourceRelPath(rk, dotEnv);
    if (resolved?.kind === 'dir' && normPathCmp(resolved.hostPath) === targetKey) {
      return targetKey;
    }
  }
  return null;
}

function buildDirScopeChecker(snap, keySelector, scopeKeys) {
  const byDir = new Map();
  for (const e of snap.entries || []) {
    if (!e || typeof e.path !== 'string') continue;
    const parent = keySelector(e);
    if (!parent) continue;
    const dirKey = normPathCmp(parent);
    const eKey = normPathCmp(e.path);
    if (!eKey.startsWith(`${dirKey}/`)) continue;
    let list = byDir.get(dirKey);
    if (!list) {
      list = [];
      byDir.set(dirKey, list);
    }
    list.push(eKey);
  }
  const cache = new Map();
  return (dirKey) => {
    if (cache.has(dirKey)) return cache.get(dirKey);
    const children = byDir.get(dirKey);
    const ok = Boolean(children && children.length > 0 && children.every((k) => scopeKeys.has(k)));
    cache.set(dirKey, ok);
    return ok;
  };
}

function verifyLiveDirMatchesSnapshot(snap, hostPath, hostKey) {
  const liveDir = inspectAndHashDirectory(hostPath, { checkSecrets: false, requireComplete: true });
  if (liveDir.ok === false) {
    return { ok: false, reason: `directory "${hostPath}" could not be verified (${liveDir.reason})` };
  }
  const snapFileShaByKey = new Map();
  for (const e of snap.entries || []) {
    if (!e || typeof e.path !== 'string' || e.kind !== 'file') continue;
    const ek = normPathCmp(e.path);
    if (ek.startsWith(`${hostKey}/`)) snapFileShaByKey.set(ek, e.sha256);
  }
  for (const f of liveDir.files) {
    const fk = normPathCmp(f.absPath);
    if (!snapFileShaByKey.has(fk)) {
      return { ok: false, reason: `directory "${hostPath}" still contains extra file "${f.relPath}" not in the snapshot` };
    }
    const wantSha = snapFileShaByKey.get(fk);
    if (typeof wantSha === 'string' && f.sha256 !== wantSha) {
      return { ok: false, reason: `directory "${hostPath}" file "${f.relPath}" does not match snapshot contents` };
    }
  }
  if (liveDir.files.length !== snapFileShaByKey.size) {
    return { ok: false, reason: `directory "${hostPath}" is missing restored file(s) from the snapshot` };
  }
  return { ok: true, sha256: liveDir.sha256 };
}

export function findPendingDotfilesOwnershipSync(snap, preview, matchedPaths, previewDotfilesState = null) {
  const empty = { checkStateHash: false, stateError: null, paths: [], expectedStateHash: null, liveChecks: [] };
  if (String(snap?.trigger || '').toLowerCase() !== 'auto:dotfiles-link') return empty;
  const unchangedKeys = new Set((preview.restored || []).filter((i) => i?.action === 'unchanged').map((i) => normPathCmp(i.path)).filter(Boolean));
  const changedKeys = new Set((preview.restored || []).filter((i) => i?.action !== 'unchanged').map((i) => normPathCmp(i.path)).filter(Boolean));
  const alreadyAbsentKeys = new Set((preview.skipped || []).filter((s) => s?.reason === 'already-absent').map((s) => normPathCmp(s.path)).filter(Boolean));
  const scopeKeys = Array.isArray(matchedPaths) && matchedPaths.length > 0 ? new Set(matchedPaths.map((p) => normPathCmp(p)).filter(Boolean)) : null;
  const combinedScope = new Set([...unchangedKeys, ...changedKeys, ...alreadyAbsentKeys]);
  const { state, expectedHash } =
    previewDotfilesState?.active ? previewDotfilesState : readDotfilesState();
  if (state.error || !state.entries || typeof state.entries !== 'object') {
    return {
      checkStateHash: true,
      stateError: state.error || 'malformed dotfiles state',
      paths: [],
      expectedStateHash: expectedHash ?? null,
      liveChecks: [],
    };
  }
  const dotEnv = resolveDotfilesEnv();
  const isOwnerDirInScope = buildDirScopeChecker(snap, (e) => e.managedOwner?.targetPath, combinedScope);
  const isUnmanagedDirInScope = buildDirScopeChecker(snap, (e) => e.priorUnmanagedTarget, combinedScope);
  const paths = [];
  const liveChecks = [];
  const addPending = (entry, checkKind) => {
    const check = {
      path: entry.path,
      kind: checkKind,
      expectedSha256: checkKind === 'file' && typeof entry.sha256 === 'string' ? entry.sha256 : null,
      expectedMode: checkKind === 'file' && Number.isFinite(Number(entry.mode)) ? Number(entry.mode) : null,
      expectedSymlinkTarget: checkKind === 'symlink' && typeof entry.symlinkTarget === 'string' ? entry.symlinkTarget : null,
    };
    const captured = captureLiveOwnershipTargetState(entry.path, checkKind);
    if (!matchesSnapshotLiveState(captured, check)) return;
    paths.push(entry.path);
    liveChecks.push({ ...check, captured });
  };
  for (const entry of snap.entries || []) {
    if (!entry || typeof entry.path !== 'string') continue;
    const eKey = normPathCmp(entry.path);
    if (scopeKeys && !scopeKeys.has(eKey)) continue;
    if (unchangedKeys.has(eKey) && entry.managedOwner?.repoKey && entry.managedOwner?.sourcePath) {
      const validated = validateManagedOwnerTarget(entry, dotEnv);
      if (!validated) continue;
      if (validated.isDirChild && !isOwnerDirInScope(validated.hostKey)) continue;
      const cur = state.entries[validated.resolved.repoKey];
      const wantMethod = entry.managedOwner.method || (entry.kind === 'file' ? 'copy' : 'symlink');
      const wantSourceHash = entry.managedOwner.sourceHash || (wantMethod === 'copy' && !validated.isDirChild ? entry.sha256 || null : null);
      const wantTargetHash = entry.managedOwner.targetHash || (wantMethod === 'copy' && !validated.isDirChild ? entry.sha256 || null : null);
      const hashMismatch =
        (wantSourceHash && cur?.sourceHash !== wantSourceHash) || (wantTargetHash && cur?.targetHash !== wantTargetHash);
      if (
        !cur ||
        normPathCmp(String(cur.sourcePath || '')) !== normPathCmp(entry.managedOwner.sourcePath) ||
        cur.method !== wantMethod ||
        hashMismatch
      ) {
        addPending(entry, entry.kind === 'symlink' ? 'symlink' : 'file');
      }
    } else if (unchangedKeys.has(eKey) && entry.priorUnmanaged === true) {
      const targetKey = validatedPriorUnmanagedDirKey(entry, dotEnv, state.entries);
      if (entry.priorUnmanagedTarget && !targetKey) continue;
      if (targetKey && !isUnmanagedDirInScope(targetKey)) continue;
      const hasOwned = Object.values(state.entries).some(
        (rec) => rec && typeof rec.targetPath === 'string' && (normPathCmp(rec.targetPath) === eKey || (targetKey && normPathCmp(rec.targetPath) === targetKey))
      );
      if (hasOwned) addPending(entry, 'file');
    } else if (entry.kind === 'symlink' && entry.priorUnmanaged === true && !changedKeys.has(eKey)) {
      const hasOwned = Object.values(state.entries).some(
        (rec) => rec && typeof rec.targetPath === 'string' && normPathCmp(rec.targetPath) === eKey
      );
      if (hasOwned) addPending(entry, 'symlink');
    } else if (entry.kind === 'absent' && entry.receiptKind === 'dotfiles-link' && alreadyAbsentKeys.has(eKey)) {
      const hasOwned = Object.values(state.entries).some(
        (rec) => rec && typeof rec.targetPath === 'string' && normPathCmp(rec.targetPath) === eKey
      );
      if (hasOwned) addPending(entry, 'absent');
    }
  }
  return { checkStateHash: true, stateError: null, paths, expectedStateHash: expectedHash ?? null, liveChecks };
}

export function verifyPendingOwnershipUnderLock(pendingOwnership) {
  if (!pendingOwnership || !pendingOwnership.checkStateHash) return { ok: true };
  const curState = readDotfilesState();
  if (curState.state.error) {
    return { ok: false, code: 'EIO', error: `Restore aborted: dotfiles state unreadable (${curState.state.error}).` };
  }
  if ((curState.expectedHash ?? null) !== (pendingOwnership.expectedStateHash ?? null)) {
    return {
      ok: false,
      code: 'ECONFLICT',
      error: 'Restore aborted: dotfiles ownership state changed since preview (re-run preview before restoring).',
    };
  }
  for (const check of pendingOwnership.liveChecks || []) {
    const liveNow = captureLiveOwnershipTargetState(check.path, check.kind);
    if (!sameCapturedLiveState(liveNow, check.captured) || !matchesSnapshotLiveState(liveNow, check)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Restore aborted: "${check.path}" changed since preview (re-run preview before restoring).`,
      };
    }
  }
  return { ok: true };
}

export function syncDotfilesStateAfterUndo(snap, restoredItems, unchangedSyncPaths = []) {
  if (String(snap?.trigger || '').toLowerCase() !== 'auto:dotfiles-link') return null;
  const syncKeys = new Set(
    [
      ...(Array.isArray(restoredItems) ? restoredItems.map((item) => normPathCmp(item?.path || '')) : []),
      ...(Array.isArray(unchangedSyncPaths) ? unchangedSyncPaths.map((p) => normPathCmp(p || '')) : []),
    ].filter(Boolean)
  );
  if (syncKeys.size === 0) return null;
  const { state, expectedHash } = readDotfilesState();
  if (state.error || !state.entries || typeof state.entries !== 'object') {
    return state.error ? `dotfiles state could not be read for ownership sync (${state.error})` : null;
  }
  const dotEnv = resolveDotfilesEnv();
  const isOwnerDirInScope = buildDirScopeChecker(snap, (e) => e.managedOwner?.targetPath, syncKeys);
  const isUnmanagedDirInScope = buildDirScopeChecker(snap, (e) => e.priorUnmanagedTarget, syncKeys);
  const nextEntries = { ...state.entries };
  const verifiedDirs = new Map();
  const conflicts = [];
  let candidateSourceDir = null;
  let dirty = false;
  for (const entry of snap.entries || []) {
    if (!entry || typeof entry.path !== 'string') continue;
    const eKey = normPathCmp(entry.path);
    if (!syncKeys.has(eKey)) continue;
    if (
      ((entry.kind === 'symlink' && entry.managedLink === true) || entry.kind === 'file') &&
      entry.managedOwner?.repoKey &&
      entry.managedOwner?.sourcePath
    ) {
      const validated = validateManagedOwnerTarget(entry, dotEnv);
      if (!validated) {
        conflicts.push(`ignored unverified ownership metadata for "${entry.path}"`);
        continue;
      }
      if (validated.isDirChild && !isOwnerDirInScope(validated.hostKey)) {
        continue;
      }
      const prev = nextEntries[validated.resolved.repoKey] || {};
      const method = entry.managedOwner.method || (entry.kind === 'file' ? 'copy' : prev.method || 'symlink');
      const sourceHash = entry.managedOwner.sourceHash || (method === 'copy' && !validated.isDirChild && entry.sha256 ? entry.sha256 : null);
      let targetHash = entry.managedOwner.targetHash || (method === 'copy' && !validated.isDirChild && entry.sha256 ? entry.sha256 : null);
      if (validated.isDirChild && method === 'copy') {
        let dirCheck = verifiedDirs.get(validated.hostKey);
        if (!dirCheck) {
          dirCheck = verifyLiveDirMatchesSnapshot(snap, validated.hostPath, validated.hostKey);
          verifiedDirs.set(validated.hostKey, dirCheck);
          if (!dirCheck.ok) conflicts.push(dirCheck.reason);
        }
        if (!dirCheck.ok) continue;
        targetHash = targetHash || dirCheck.sha256;
      }
      nextEntries[validated.resolved.repoKey] = {
        repoKey: validated.resolved.repoKey,
        sourcePath: entry.managedOwner.sourcePath,
        targetPath: validated.hostPath,
        kind: validated.resolved.kind,
        category: validated.resolved.category,
        method,
        ...(sourceHash ? { sourceHash } : {}),
        ...(targetHash ? { targetHash } : {}),
        linkedAt: new Date().toISOString(),
      };
      if (entry.managedOwner.sourceDir) candidateSourceDir = entry.managedOwner.sourceDir;
      dirty = true;
    } else if ((entry.kind === 'absent' && entry.receiptKind === 'dotfiles-link') || entry.priorUnmanaged === true) {
      const targetKey = validatedPriorUnmanagedDirKey(entry, dotEnv, nextEntries);
      if (entry.priorUnmanagedTarget && !targetKey) continue;
      if (targetKey && !isUnmanagedDirInScope(targetKey)) {
        continue;
      }
      if (targetKey) {
        let dirCheck = verifiedDirs.get(targetKey);
        if (!dirCheck) {
          dirCheck = verifyLiveDirMatchesSnapshot(snap, entry.priorUnmanagedTarget, targetKey);
          verifiedDirs.set(targetKey, dirCheck);
          if (!dirCheck.ok) conflicts.push(dirCheck.reason);
        }
        if (!dirCheck.ok) continue;
      }
      for (const [rk, rec] of Object.entries(nextEntries)) {
        if (
          rec &&
          typeof rec.targetPath === 'string' &&
          (normPathCmp(rec.targetPath) === eKey || (targetKey && normPathCmp(rec.targetPath) === targetKey))
        ) {
          delete nextEntries[rk];
          dirty = true;
        }
      }
    }
  }
  const conflictMsg = conflicts.length > 0 ? conflicts.join('; ') : null;
  if (!dirty) return conflictMsg;
  const remainingRecords = Object.values(nextEntries);
  let nextSourceDir = state.sourceDir || null;
  if (remainingRecords.length === 0) {
    nextSourceDir = null;
  } else if (candidateSourceDir) {
    const normCand = normPathCmp(path.resolve(candidateSourceDir));
    const allInCandidate = remainingRecords.every((rec) => {
      if (typeof rec?.sourcePath !== 'string' || !rec.sourcePath) return false;
      const normSrc = normPathCmp(path.resolve(rec.sourcePath));
      return normSrc === normCand || normSrc.startsWith(`${normCand}/`);
    });
    if (allInCandidate) nextSourceDir = candidateSourceDir;
  }
  try {
    const errMsg = saveDotfilesState(
      { schemaVersion: state.schemaVersion || 1, sourceDir: nextSourceDir, entries: nextEntries },
      expectedHash ?? null
    );
    const saveMsg = errMsg ? `dotfiles state ownership sync failed (${errMsg})` : null;
    return [conflictMsg, saveMsg].filter(Boolean).join('; ') || null;
  } catch (err) {
    const saveMsg = `dotfiles state ownership sync failed (${err?.message || String(err)})`;
    return [conflictMsg, saveMsg].filter(Boolean).join('; ');
  }
}
