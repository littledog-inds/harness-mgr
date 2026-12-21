// TUI action controller: cleanup

import { withApplyProgress } from '../apply-progress.js';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN, normalizeFsPath } from '../../platform.js';
import { c, theme, sanitizeText, getIconMode } from '../../ansi.js';
import { isTrustedStaleLockPath } from '../../doctor.js';
import { formatBytes } from '../../updater.js';
import { formatDiskFootprint } from '../../sessions.js';
import { verifyNoSymlinkedAncestors } from '../state.js';
import { createDestructiveGate } from '../../destructive-gate.js';

/** A stale lockfile whose backup failed is kept; removing it again soon is the override (#644). */
const gateStaleLock = createDestructiveGate();

const EXPECTED_SKILL_SKIPS = new Set(['binary', 'ephemeral-cache', 'protected-auth', 'excluded-dir', 'symlink', 'symlink-dir', 'outside-root', 'not-regular-file']);

/** True when the snapshot lacks the skill file itself, or lost any asset it should have captured. */
export function missedSkillCapture(snapshot, skillFile) {
  return skillCaptureProblem(snapshot, skillFile) !== null;
}

/**
 * What blocks the removal: the first skip that is not an expected exclusion, else the skill file
 * itself when it was not captured (with its own skip reason when one exists). Null when complete.
 * @returns {{ path: string, reason: string } | null}
 */
export function skillCaptureProblem(snapshot, skillFile) {
  const identity = (p) => {
    try {
      const st = fs.lstatSync(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    } catch {
      return null;
    }
  };
  const target = path.resolve(skillFile);
  const targetId = identity(target);
  // A whole excluded directory is reported as one skip, so require the file itself in the manifest.
  // Compare identity too: on case-insensitive volumes `skill.md` on disk satisfies `SKILL.md`.
  const captured = (snapshot?.entries || []).some(
    (e) => path.resolve(e.path) === target || (targetId !== null && identity(e.path) === targetId)
  );
  const skipped = Array.isArray(snapshot?.skipped) ? snapshot.skipped : [];
  const unexpected = skipped.find((s) => !EXPECTED_SKILL_SKIPS.has(s.reason));
  if (unexpected) return { path: unexpected.path, reason: unexpected.reason };
  if (captured) return null;
  // The skill file (or a directory holding it) was skipped as a whole: name that skip.
  const own = skipped.find((s) => {
    const rel = path.relative(path.resolve(s.path), target);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  });
  return own ? { path: own.path, reason: own.reason } : { path: target, reason: 'not-captured' };
}

/**
 * Guarded removal of duplicate skill copies, stale lockfiles, and harness caches.
 * @param {{ state: any, runtime: any, services: any, core: any, actions: Record<string, any> }} ctx Shared TUI context; `actions` is the late-bound aggregate of every action controller.
 * @feature config-writes
 * @boundary Deletes duplicate skill directories and stale lockfiles after confirmation and safety re-checks.
 */
export function createCleanupActions(ctx) {
  const { state, services, core, actions } = ctx;
  const { pruneHarnessCache, createPreMutationBackup, createPreMutationBackupAsync } = services;
  const preBackupFn = typeof createPreMutationBackupAsync === 'function' ? createPreMutationBackupAsync : createPreMutationBackup;
  const { setNotice, render, refreshAll } = core;
  // Post-mutation (#266): rescan the local host only; a cleanup never changes upstream versions.
  const refreshAfterMutation = core.refreshAfterMutation || (() => refreshAll(false));

  /** Skill copies kept because their backup failed; confirming again soon overrides (#259). */
  const unbackedRemovals = new Map();
  const OVERRIDE_TTL_MS = 2 * 60_000;

  /** The exact copy that was warned about: a reinstall or rewrite at the same path is a new one. */
  function skillCopyKey(skillDir, skillFile) {
    const id = [skillDir, skillFile].map((p) => {
      const st = fs.lstatSync(p, { bigint: true, throwIfNoEntry: false });
      return st ? `${st.dev}:${st.ino}:${st.birthtimeNs}:${st.isDirectory() ? '' : st.mtimeNs}` : '';
    });
    return [skillDir, ...id].join('\0');
  }

  function getAllowedSkillRootSpecs() {
    const home = path.resolve(os.homedir());
    const specs = [
      { rootPath: path.join(home, '.agents', 'skills'), anchor: home },
      { rootPath: path.join(home, '.claude', 'skills'), anchor: home },
      { rootPath: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home },
      { rootPath: path.join(home, '.hermes', 'skills'), anchor: home },
    ];
    if (IS_WIN) {
      const localAppData = path.resolve(process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local'));
      const relToHome = path.relative(home, localAppData);
      const localUnderHome = Boolean(relToHome && !relToHome.startsWith('..') && !path.isAbsolute(relToHome));
      specs.push({
        rootPath: path.join(localAppData, 'hermes', 'skills'),
        anchor: localUnderHome ? home : localAppData,
      });
    }
    return specs.map((s) => ({
      ...s,
      rootNorm: normalizeFsPath(path.resolve(s.rootPath)),
    }));
  }

  function collectSkillCopyPaths(skillFilePath, item = null) {
    const resolvedTarget = path.resolve(skillFilePath);
    const resolvedTargetNorm = normalizeFsPath(resolvedTarget);
    const byNorm = new Map();
    const addCopy = (p) => {
      if (typeof p !== 'string' || !p.trim()) return;
      const abs = path.resolve(p.trim());
      const norm = normalizeFsPath(abs);
      if (!byNorm.has(norm)) byNorm.set(norm, abs);
    };

    addCopy(resolvedTarget);
    if (Array.isArray(item?.skill?.paths)) {
      for (const p of item.skill.paths) addCopy(p);
    }
    if (typeof item?.path === 'string') addCopy(item.path);

    const targetName = String(item?.skill?.name || item?.name || '').trim().toLowerCase();
    const targetId = String(item?.skill?.id || '').trim().toLowerCase();
    for (const sk of state.ecosystem?.skills || []) {
      if (!sk || typeof sk !== 'object') continue;
      const skPaths = Array.isArray(sk.paths) && sk.paths.length ? sk.paths : sk.path ? [sk.path] : [];
      const matchesPath = skPaths.some(
        (p) => typeof p === 'string' && normalizeFsPath(path.resolve(p)) === resolvedTargetNorm
      );
      const matchesRef = item?.skill && sk === item.skill;
      const matchesName = targetName && typeof sk.name === 'string' && sk.name.trim().toLowerCase() === targetName;
      const matchesId = targetId && typeof sk.id === 'string' && sk.id.trim().toLowerCase() === targetId;
      if (matchesRef || matchesPath || matchesName || matchesId) {
        for (const p of skPaths) addCopy(p);
      }
    }
    return [...byNorm.values()];
  }

  function validateSafeSkillDirRemoval(skillFilePath, item = null) {
    if (typeof skillFilePath !== 'string' || !skillFilePath.trim()) {
      return { ok: false, error: 'Missing skill path' };
    }
    const resolvedFile = path.resolve(skillFilePath);
    if (path.basename(resolvedFile).toLowerCase() !== 'skill.md') {
      return { ok: false, error: 'Target is not a SKILL.md entry' };
    }
    const skillDir = path.dirname(resolvedFile);
    const parentNorm = normalizeFsPath(path.dirname(skillDir));
    const matchedRoot = getAllowedSkillRootSpecs().find((spec) => spec.rootNorm === parentNorm);
    if (!matchedRoot) {
      return { ok: false, error: 'Refusing to remove directory outside known skill roots' };
    }

    // Resolve realpath for EVERY copy of this skill in state.ecosystem.skills before allowing duplicate deletion
    const allCopyPaths = collectSkillCopyPaths(resolvedFile, item);
    const isDuplicateSkill =
      allCopyPaths.length >= 2 || (Array.isArray(item?.skill?.scopes) && item.skill.scopes.length >= 2);
    if (isDuplicateSkill) {
      const distinctRealDirs = new Set();
      const distinctRealFiles = new Set();
      let targetRealDirNorm = null;
      let copiesSharingTargetRealDir = 0;
      const targetFileNorm = normalizeFsPath(resolvedFile);

      for (const copyPath of allCopyPaths) {
        try {
          const copyRealFile = normalizeFsPath(fs.realpathSync(copyPath));
          const copyRealDir = normalizeFsPath(fs.realpathSync(path.dirname(copyPath)));
          distinctRealFiles.add(copyRealFile);
          distinctRealDirs.add(copyRealDir);
          if (normalizeFsPath(copyPath) === targetFileNorm) {
            targetRealDirNorm = copyRealDir;
          }
        } catch {
          // Missing/broken copy does not count as an independent physical copy
        }
      }

      if (targetRealDirNorm) {
        for (const copyPath of allCopyPaths) {
          try {
            if (normalizeFsPath(fs.realpathSync(path.dirname(copyPath))) === targetRealDirNorm) {
              copiesSharingTargetRealDir += 1;
            }
          } catch { /* Missing or broken copy cannot share target real dir. */ }
        }
      }

      if (distinctRealDirs.size < 2 || distinctRealFiles.size < 2 || copiesSharingTargetRealDir > 1) {
        return {
          ok: false,
          error: 'Cannot delete: both paths resolve to the same physical directory',
        };
      }
    }

    // Reject if skill dir, skill root dir, or ANY ancestor between $HOME and skillDir is a symlink/junction
    const ancestorCheck = verifyNoSymlinkedAncestors(matchedRoot.anchor, skillDir, 'skill');
    if (!ancestorCheck.ok) {
      return ancestorCheck;
    }

    let fileStat;
    try {
      fileStat = fs.lstatSync(resolvedFile);
    } catch (err) {
      return { ok: false, error: `Skill copy not found on disk (${err.code || err.message})` };
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      return { ok: false, error: 'Refusing to remove symlinked SKILL.md' };
    }
    try {
      const actualRealFile = normalizeFsPath(fs.realpathSync(resolvedFile));
      const expectedRealFile = normalizeFsPath(path.join(ancestorCheck.realDir, path.basename(resolvedFile)));
      if (actualRealFile !== expectedRealFile) {
        return { ok: false, error: 'Refusing to remove symlinked SKILL.md' };
      }
    } catch (err) {
      return { ok: false, error: `Could not verify SKILL.md realpath (${err.code || err.message})` };
    }

    return { ok: true, skillDir, skillFile: resolvedFile, realDir: ancestorCheck.realDir };
  }

  function confirmRemoveSkillCopy(skillFilePath, item) {
    const check = validateSafeSkillDirRemoval(skillFilePath, item);
    if (!check.ok) {
      setNotice('warn', check.error);
      render();
      return;
    }
    state.confirm = {
      title: `Remove skill copy · ${item?.name || path.basename(check.skillDir)}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `Skill:  ${c.bold(theme.text(sanitizeText(item?.name || path.basename(check.skillDir))))}`,
        `Folder: ${theme.warn(sanitizeText(check.skillDir))}`,
        'Effect: Permanently deletes this non-symlink skill copy folder.',
      ],
      onConfirm: () => withApplyProgress(ctx, 'Backing up skill', async (setPhase) => {
        if (services.authorizeMutation?.('delete a skill copy') === false) return;
        const recheck = validateSafeSkillDirRemoval(skillFilePath, item);
        if (!recheck.ok) {
          setNotice('warn', recheck.error);
          render();
          return;
        }
        try {
          let origDirStat;
          try {
            origDirStat = fs.lstatSync(recheck.skillDir);
          } catch (err) {
            setNotice('warn', `Skill copy disappeared before deletion (${err?.code || err?.message})`);
            render();
            return;
          }
          let snapId = null;
          let skippedCount = 0;
          let backupAttempted = false;
          if (typeof preBackupFn === 'function') {
            backupAttempted = true;
            const snapRes = await Promise.resolve(
              preBackupFn('remove-dup-skill', [recheck.skillDir], {
                note: `Before removing skill ${item?.name || path.basename(recheck.skillDir)}`,
              })
            );
            // Ctrl+C during the backup cancels the deletion.
            if (ctx.runtime?.exited) return;
            const key = skillCopyKey(recheck.skillDir, recheck.skillFile);
            const warnedAt = unbackedRemovals.get(key);
            unbackedRemovals.delete(key);
            const problem = snapRes?.ok && snapRes.snapshot?.id ? skillCaptureProblem(snapRes.snapshot, skillFilePath) : null;
            if (snapRes?.ok && snapRes.snapshot?.id && !problem) {
              snapId = snapRes.snapshot.id;
              skippedCount = Array.isArray(snapRes.snapshot.skipped) ? snapRes.snapshot.skipped.length : 0;
            } else if (warnedAt !== undefined && Date.now() - warnedAt <= OVERRIDE_TTL_MS) {
              snapId = snapRes?.snapshot?.id || null;
              skippedCount = snapRes?.snapshot?.skipped?.length || 0;
            } else {
              unbackedRemovals.set(key, Date.now());
              // Name the skip that caused the block, not just the first one listed.
              const why =
                snapRes?.error ||
                (problem
                  ? `${problem.reason}: ${path.basename(problem.path)}`
                  : snapRes?.ok && !snapRes.snapshot?.id
                    ? 'no snapshot was written'
                    : 'incomplete');
              setNotice('warn', `Backup failed; skill copy kept. Remove it again to delete without a backup. (${why})`);
              render();
              return;
            }
          }
          setPhase('Removing skill copy');
          // Revalidate ancestor safety & directory identity immediately before deletion after async backup
          const postBackupCheck = validateSafeSkillDirRemoval(skillFilePath, item);
          if (!postBackupCheck.ok || postBackupCheck.realDir !== recheck.realDir) {
            setNotice('warn', `Aborted skill removal: directory changed during pre-delete backup (${postBackupCheck.error || 'target changed'})`);
            render();
            return;
          }
          let postDirStat;
          try {
            postDirStat = fs.lstatSync(postBackupCheck.skillDir);
          } catch (err) {
            setNotice('warn', `Aborted skill removal: target missing after backup (${err?.code || err?.message})`);
            render();
            return;
          }
          const sameIdentity =
            postDirStat.isDirectory() &&
            !postDirStat.isSymbolicLink() &&
            (origDirStat.ino === 0 || (postDirStat.ino === origDirStat.ino && postDirStat.dev === origDirStat.dev)) &&
            postDirStat.birthtimeMs === origDirStat.birthtimeMs;
          if (!sameIdentity) {
            setNotice('warn', 'Aborted skill removal: skill directory was replaced while pre-delete backup ran');
            render();
            return;
          }
          fs.rmSync(postBackupCheck.skillDir, { recursive: true, force: false });
          if (snapId && skippedCount > 0) {
            setNotice(
              'warn',
              `Removed skill copy: ${path.basename(recheck.skillDir)} (partial backup: ${snapId}; ${skippedCount} asset(s) skipped)`
            );
          } else if (snapId) {
            setNotice('ok', `Removed skill copy: ${path.basename(recheck.skillDir)} (backup: ${snapId})`);
          } else if (backupAttempted) {
            setNotice('warn', `Removed skill copy: ${path.basename(recheck.skillDir)} (pre-delete backup unavailable)`);
          } else {
            setNotice('ok', `Removed skill copy: ${path.basename(recheck.skillDir)}`);
          }
        } catch (err) {
          actions.showErrorDetails('Remove skill copy', [{ path: recheck.skillDir, error: err?.message || String(err) }]);
        }
        setPhase('Refreshing inventory');
        await refreshAfterMutation();
      }),
    };
    render();
  }

  function validateSafeStaleLockPath(lockPath, harness = null) {
    if (typeof lockPath !== 'string' || !lockPath.trim()) {
      return { ok: false, error: 'Missing lockfile path' };
    }
    const resolved = path.resolve(lockPath.trim());
    const trusted = Boolean(isTrustedStaleLockPath(harness, resolved));
    if (!trusted) {
      return { ok: false, error: 'Refusing to delete untrusted lockfile path' };
    }
    let lst;
    try {
      lst = fs.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: `Lockfile not found (${err.code || err.message})` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to delete symlinked lockfile' };
    }
    if (!lst.isFile()) {
      return { ok: false, error: 'Lock target is not a regular file' };
    }
    return { ok: true, path: resolved, sizeBytes: lst.size };
  }

  function confirmRemoveStaleLock(item) {
    const lockPath = item?.removeLockTarget?.path || item?.path;
    const check = validateSafeStaleLockPath(lockPath, item?.harness);
    if (!check.ok) {
      setNotice('warn', check.error);
      render();
      return;
    }
    state.confirm = {
      title: `Remove stale lockfile · ${item?.harness?.name || path.basename(check.path)}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `File: ${theme.warn(sanitizeText(check.path))}`,
        `Size: ${theme.subtle(formatBytes(check.sizeBytes))}`,
        'Note: Verified trusted non-symlink regular lockfile. Ensure the harness is not currently running.',
      ],
      onConfirm: () => withApplyProgress(ctx, 'Backing up lockfile', async (setPhase) => {
        if (services.authorizeMutation?.('delete a lockfile') === false) return;
        const recheck = validateSafeStaleLockPath(lockPath, item?.harness);
        if (!recheck.ok) {
          setNotice('warn', recheck.error);
          render();
          return;
        }
        try {
          const readLockIdentity = (targetPath) => {
            const MAX_LOCK_BYTES = 2 * 1024 * 1024;
            const flags =
              fs.constants.O_RDONLY |
              (fs.constants.O_NOFOLLOW || 0) |
              (fs.constants.O_NONBLOCK || 0);
            let fd;
            try {
              fd = fs.openSync(targetPath, flags);
              const fst = fs.fstatSync(fd);
              if (!fst.isFile() || fst.size > MAX_LOCK_BYTES) return null;
              const chunks = [];
              let total = 0;
              const buf = Buffer.allocUnsafe(16384);
              while (true) {
                const n = fs.readSync(fd, buf, 0, buf.length, null);
                if (n <= 0) break;
                total += n;
                if (total > MAX_LOCK_BYTES) return null;
                chunks.push(Buffer.from(buf.subarray(0, n)));
              }
              const data = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
              return {
                dev: fst.dev,
                ino: fst.ino,
                size: total,
                mtimeMs: fst.mtimeMs,
                sha256: crypto.createHash('sha256').update(data).digest('hex'),
              };
            } finally {
              if (fd !== undefined) {
                try {
                  fs.closeSync(fd);
                } catch { /* Best-effort fd close */ }
              }
            }
          };
          const origLockId = readLockIdentity(recheck.path);
          if (!origLockId) {
            setNotice('warn', 'Aborted stale lockfile removal: lockfile is unreadable or changed');
            render();
            return;
          }
          let snapId = null;
          let backupAttempted = false;
          if (typeof preBackupFn === 'function') {
            backupAttempted = true;
            const snapRes = await Promise.resolve(
              preBackupFn('remove-stale-lock', [recheck.path], {
                note: `Before removing stale lockfile ${path.basename(recheck.path)}`,
              })
            );
            // Verify lockfile was actually captured as a regular-file entry before claiming backup ID (Round 3 M15)
            const targetNorm = normalizeFsPath(recheck.path);
            const captured = Boolean(
              snapRes?.ok &&
                snapRes.snapshot?.id &&
                Array.isArray(snapRes.snapshot.entries) &&
                snapRes.snapshot.entries.some(
                  (e) => e?.kind === 'file' && typeof e.path === 'string' && normalizeFsPath(e.path) === targetNorm
                )
            );
            if (captured) snapId = snapRes.snapshot.id;
            const gate = gateStaleLock(recheck.path, captured ? snapRes : { ok: false, error: snapRes?.error || 'the lockfile was not captured' });
            if (!gate.proceed) {
              setNotice('warn', `Kept stale lockfile: ${gate.error}`);
              render();
              return;
            }
          }
          if (ctx.runtime?.exited) return;
          setPhase('Removing stale lockfile');
          // Revalidate trusted path & exact lockfile identity/content immediately before unlinking
          const postLockCheck = validateSafeStaleLockPath(lockPath, item?.harness);
          if (!postLockCheck.ok || postLockCheck.path !== recheck.path) {
            setNotice('warn', `Aborted stale lockfile removal: ${postLockCheck.error || 'lockfile changed during backup'}`);
            render();
            return;
          }
          const curLockId = readLockIdentity(postLockCheck.path);
          const sameLockFile =
            curLockId &&
            curLockId.sha256 === origLockId.sha256 &&
            curLockId.size === origLockId.size &&
            curLockId.mtimeMs === origLockId.mtimeMs &&
            (origLockId.ino === 0 || (curLockId.ino === origLockId.ino && curLockId.dev === origLockId.dev));
          if (!sameLockFile) {
            setNotice('warn', 'Aborted stale lockfile removal: lockfile was modified or replaced while backup ran');
            render();
            return;
          }
          fs.unlinkSync(postLockCheck.path);
          const removed = `Removed stale lockfile: ${path.basename(recheck.path)}`;
          if (snapId) setNotice('ok', `${removed} (backup: ${snapId})`);
          else setNotice(backupAttempted ? 'warn' : 'ok', backupAttempted ? `${removed} (deleted without restorable backup)` : removed);
        } catch (err) {
          actions.showErrorDetails('Remove stale lockfile', [{ path: recheck.path, error: err?.message || String(err) }]);
        }
        setPhase('Refreshing inventory');
        await refreshAfterMutation();
      }),
    };
    render();
  }

  function confirmPruneHarnessCache(harness, item = null) {
    const target = harness || item?.pruneTarget?.harness;
    const cacheDirs = item?.cacheDirs || item?.pruneTarget?.cacheDirs || target?.cacheDirs || [];
    if (!target || cacheDirs.length === 0) {
      setNotice('info', 'No prunable cache directories found for selected harness');
      render();
      return;
    }
    const rawSize =
      item?.pruneTarget?.cacheBytes !== undefined
        ? item.pruneTarget.cacheBytes
        : target.cacheBytes !== undefined
          ? target.cacheBytes
          : item?.sizeBytes;
    const isCapped = Boolean(item?.footprintCapped || item?.pruneTarget?.footprintCapped || target.diskFootprintCapped);
    const isUnscanned = Boolean(item?.footprintUnscanned || item?.pruneTarget?.footprintUnscanned || target.diskFootprintUnscanned || rawSize === null);
    const sizeLabel = formatDiskFootprint(isUnscanned ? null : rawSize || 0, {
      capped: isCapped,
      unscanned: isUnscanned,
      ascii: getIconMode() === 'ascii',
    });
    const shownDirs = cacheDirs.slice(0, 4);
    const extraDirs = cacheDirs.length - shownDirs.length;
    const ellipsis = getIconMode() === 'ascii' ? '...' : '…';
    state.confirm = {
      title: `Prune cache · ${target.name || target.id}`,
      destructive: true,
      selected: 1, // Safe default: Cancel
      lines: [
        `Size: ${theme.warn(sizeLabel)}`,
        ...shownDirs.map((d) => `• ${theme.muted(sanitizeText(d))}`),
        ...(extraDirs > 0 ? [theme.muted(`${ellipsis} and ${extraDirs} more`)] : []),
      ],
      onConfirm: () => withApplyProgress(ctx, 'Pruning cache', async (setPhase) => {
        const homeDir = os.homedir();
        const localAppData = process.env.LOCALAPPDATA ? path.resolve(process.env.LOCALAPPDATA) : null;
        const safeCacheDirs = [];
        for (const dir of cacheDirs) {
          const resolved = path.resolve(dir);
          const anchor =
            localAppData && normalizeFsPath(resolved).startsWith(normalizeFsPath(localAppData) + path.sep)
              ? localAppData
              : homeDir;
          const check = verifyNoSymlinkedAncestors(anchor, resolved, 'cache directory');
          if (!check.ok) {
            setNotice('error', `Refused cache prune: ${check.error || 'unsafe cache path'}`);
            render();
            return;
          }
          safeCacheDirs.push(resolved);
        }
        const r = await pruneHarnessCache({ ...target, cacheDirs: safeCacheDirs });
        if (r.errors?.length) {
          actions.showErrorDetails(`Cache cleanup · ${target.name || target.id}`, r.errors, 'Close the running harness and try again if a file is locked.');
        } else {
          setNotice('ok', `Cleared ${r.removedCount} cache item(s), freed ${formatBytes(r.freedBytes)}`);
        }
        setPhase('Refreshing inventory');
        await refreshAfterMutation();
      }),
    };
    render();
  }

  return {
    getAllowedSkillRootSpecs,
    collectSkillCopyPaths,
    validateSafeSkillDirRemoval,
    confirmRemoveSkillCopy,
    validateSafeStaleLockPath,
    confirmRemoveStaleLock,
    confirmPruneHarnessCache,
  };
}
