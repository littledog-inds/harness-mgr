import fs from 'node:fs';
// A creation receipt lets restore remove only the exact file Doctor published.
// It stores a content hash, never the generated contents.
import { removeVerifiedEntry } from './remove-verified-entry.js';
import { publishNoReplace } from './publish-no-replace.js';
import { IS_WIN, getCodexHome, getConfigDir } from './platform.js';
import { PORTABLE_DIR_SPECS, PORTABLE_FILE_SPECS } from './backup-portable-specs.js';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

const MAX_DOTFILE_COPY_BYTES = 2 * 1024 * 1024;

const names = {
  'auto:doctor-fix-gitignore-leak': ['.gitignore'],
  'auto:doctor-fix-project-instruction-missing': ['AGENTS.md', 'CLAUDE.md', 'GEMINI.md'],
  'auto:doctor-fix-project-mcp-missing': ['.mcp.json', 'opencode.json', '.gemini/settings.json', '.cursor/mcp.json', '.codex/config.toml'],
};

function normAllowPath(p) {
  const resolved = path.resolve(String(p || ''));
  return IS_WIN ? resolved.toLowerCase() : resolved;
}

function isChildUnderDir(targetNorm, dirPath, immediateOnly) {
  const baseNorm = normAllowPath(dirPath);
  const sep = baseNorm.endsWith(path.sep) ? '' : path.sep;
  if (!targetNorm.startsWith(baseNorm + sep)) return false;
  const rel = targetNorm.slice((baseNorm + sep).length);
  if (!rel || rel.includes('\0')) return false;
  const segs = rel.split(/[\\/]+/);
  if (segs.some((s) => !s || s === '.' || s === '..')) return false;
  return immediateOnly ? segs.length === 1 : segs.length >= 1;
}

function isRemoteUncLike(p) {
  if (typeof p !== 'string') return false;
  const trimmed = p.trimStart();
  if (!trimmed) return false;
  if (IS_WIN && /^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(trimmed)) return false;
  return /^[\\/]{2}/.test(trimmed);
}

function resolveCreationCodexHome(scopeOpts, hasExplicitHome, homeDir) {
  if (scopeOpts?.codexHome === null) return null;
  if (typeof scopeOpts?.codexHome === 'string' && scopeOpts.codexHome.trim()) {
    const raw = scopeOpts.codexHome.trim();
    if (isRemoteUncLike(raw)) return null;
    const resolved = path.resolve(raw);
    return isRemoteUncLike(resolved) ? null : resolved;
  }
  if (!hasExplicitHome && typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim()) {
    const raw = process.env.CODEX_HOME.trim();
    if (isRemoteUncLike(raw)) return null;
    const resolved = getCodexHome(homeDir);
    return isRemoteUncLike(resolved) ? null : resolved;
  }
  return null;
}

function isValidDotfilesCreationTarget(target, scopeOpts = null) {
  if (typeof target !== 'string' || !target || !path.isAbsolute(target)) return false;
  const targetNorm = normAllowPath(target);
  const hasExplicitHome = typeof scopeOpts?.homeDir === 'string' && scopeOpts.homeDir.trim().length > 0;
  const homeDir = hasExplicitHome ? path.resolve(scopeOpts.homeDir.trim()) : path.resolve(os.homedir());
  const configDir =
    typeof scopeOpts?.configDir === 'string' && scopeOpts.configDir.trim()
      ? path.resolve(scopeOpts.configDir.trim())
      : hasExplicitHome
        ? path.join(homeDir, '.config', 'harness-mgr')
        : process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()
          ? path.resolve(process.env.HM_CONFIG_DIR.trim())
          : path.resolve(getConfigDir());
  const xdgConfigHome =
    typeof scopeOpts?.xdgConfigHome === 'string' && scopeOpts.xdgConfigHome.trim()
      ? path.resolve(scopeOpts.xdgConfigHome.trim())
      : !hasExplicitHome && !IS_WIN && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
        ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
        : path.join(homeDir, '.config');
  const appData =
    typeof scopeOpts?.appData === 'string' && scopeOpts.appData.trim()
      ? path.resolve(scopeOpts.appData.trim())
      : !hasExplicitHome && IS_WIN && process.env.APPDATA && process.env.APPDATA.trim()
        ? path.resolve(process.env.APPDATA.trim())
        : path.join(homeDir, 'AppData', 'Roaming');
  const localAppData =
    typeof scopeOpts?.localAppData === 'string' && scopeOpts.localAppData.trim()
      ? path.resolve(scopeOpts.localAppData.trim())
      : !hasExplicitHome && IS_WIN && process.env.LOCALAPPDATA && process.env.LOCALAPPDATA.trim()
        ? path.resolve(process.env.LOCALAPPDATA.trim())
        : path.join(homeDir, 'AppData', 'Local');
  const codexHome = resolveCreationCodexHome(scopeOpts, hasExplicitHome, homeDir);

  const xdgCandidates = [...new Set([xdgConfigHome, path.join(homeDir, '.config')])];
  const codexCandidates = [...new Set([codexHome, path.join(homeDir, '.codex')])];
  for (const xdg of xdgCandidates) {
    for (const cHome of codexCandidates) {
      const env = {
        homeDir,
        configDir,
        appData,
        localAppData,
        xdgConfigHome: xdg,
        codexHome: cHome,
        platform: process.platform,
        isWin: IS_WIN,
      };
      if (PORTABLE_FILE_SPECS.some((spec) => targetNorm === normAllowPath(spec.resolveHostPath(env)))) return true;
      if (PORTABLE_DIR_SPECS.some((spec) => isChildUnderDir(targetNorm, spec.resolveHostDir(env), spec.entryKind === 'dir'))) {
        return true;
      }
    }
  }
  return false;
}

export function validCreationPath(trigger, target, entry = null, scopeOpts = null) {
  if (trigger === 'auto:dotfiles-link' && entry?.receiptKind === 'dotfiles-link') {
    return isValidDotfilesCreationTarget(target, scopeOpts);
  }
  return Object.hasOwn(names, trigger) && names[trigger].some((suffix) => target.endsWith(path.sep + suffix.split('/').join(path.sep)));
}

export function isDotfilesLinkCreationReceipt(entry) {
  return Boolean(
    entry &&
      entry.kind === 'absent' &&
      entry.receiptKind === 'dotfiles-link' &&
      (entry.method === 'symlink' || entry.method === 'junction')
  );
}

export function creationReceipt(opts, trigger, target, err, resolvePhysical) {
  if (err?.code !== 'ENOENT') return null;
  if (trigger === 'auto:dotfiles-link' && Array.isArray(opts.expectedDotfilesCreations)) {
    const match = opts.expectedDotfilesCreations.find((c) => c && path.resolve(String(c.path || '')) === target);
    if (!match || !validCreationPath(trigger, target, { receiptKind: 'dotfiles-link' }, opts)) return null;
    return {
      path: target,
      kind: 'absent',
      receiptKind: 'dotfiles-link',
      physicalParent: resolvePhysical(path.dirname(target)),
      sourcePath: typeof match.sourcePath === 'string' ? match.sourcePath : null,
      targetKind: match.kind === 'dir' ? 'dir' : 'file',
      pending: true,
      ...(typeof match.expectedSha256 === 'string' && /^[0-9a-f]{64}$/.test(match.expectedSha256)
        ? { createdSha256: match.expectedSha256 }
        : {}),
      sizeBytes: 0,
    };
  }
  const creation = opts.expectedCreation;
  if (creation?.path !== target || !validCreationPath(trigger, target)) return null;
  if (!/^[0-9a-f]{64}$/.test(creation.hash)) return null;
  return { path: target, kind: 'absent', physicalParent: resolvePhysical(path.dirname(target)),
    pending: true, createdSha256: creation.hash, sizeBytes: 0 };
}

export function checkCreatedFile(entry, readFile, maxBytes, resolvePhysical, expectedMode = undefined) {
  if (resolvePhysical(path.dirname(entry.path)) !== entry.physicalParent) {
    return { ok: false, code: 'ECONFLICT', error: 'The parent of the created file moved since the backup.' };
  }
  if (isDotfilesLinkCreationReceipt(entry)) {
    if (entry.pending !== false || !entry.linkIdentity || typeof entry.symlinkTarget !== 'string') {
      return { ok: false, code: 'EPENDING', error: 'Dotfiles link did not complete publication of this target.' };
    }
    let st;
    try {
      st = fs.lstatSync(entry.path, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return { ok: true, missing: true };
      return { ok: false, code: err?.code || 'EIO', error: err?.message || 'Unable to inspect created dotfile link.' };
    }
    if (!st.isSymbolicLink()) {
      return { ok: false, code: 'ECONFLICT', error: 'Restore refused because the dotfile link created by hm changed.' };
    }
    let rawTarget;
    try {
      rawTarget = fs.readlinkSync(entry.path);
    } catch {
      return { ok: false, code: 'ECONFLICT', error: 'Restore refused because the dotfile link created by hm could not be read.' };
    }
    if (
      String(st.dev) !== String(entry.linkIdentity.dev) ||
      String(st.ino) !== String(entry.linkIdentity.ino) ||
      String(st.ctimeNs) !== String(entry.linkIdentity.ctimeNs) ||
      rawTarget !== entry.symlinkTarget
    ) {
      return { ok: false, code: 'ECONFLICT', error: 'Restore refused because the dotfile link created by hm changed.' };
    }
    return {
      ok: true,
      missing: false,
      linkIdentity: { dev: String(st.dev), ino: String(st.ino), ctimeNs: String(st.ctimeNs) },
    };
  }
  if (entry.pending !== false || !entry.fileId) {
    return { ok: false, code: 'EPENDING', error: entry.receiptKind === 'dotfiles-link' ? 'Dotfiles link did not complete publication of this file.' : 'Doctor did not complete publication of this file.' };
  }
  const live = readFile(entry.path, maxBytes);
  if (live.status === 'skip' && live.reason === 'not-found') return { ok: true, missing: true };
  if (live.status !== 'file' || live.fileId !== entry.fileId || crypto.createHash('sha256').update(live.buffer).digest('hex') !== entry.createdSha256) {
    return { ok: false, code: 'ECONFLICT', error: entry.receiptKind === 'dotfiles-link' ? 'Restore refused because the dotfile copy created by hm changed.' : 'Restore refused because the file Doctor created changed.' };
  }
  if (typeof expectedMode === 'number' && process.platform !== 'win32' && live.mode !== expectedMode) {
    return { ok: false, code: 'ECONFLICT', error: 'Restore refused: target file permissions changed since the fix was applied' };
  }
  return { ok: true, missing: false };
}

/**
 * @feature backup-store
 * @boundary Checks the generated file or dotfile link against its creation receipt before removing it during backup restore.
 */
export function undoCreation(entry, readFile, maxBytes, resolvePhysical, expectedMode = undefined) {
  const state = checkCreatedFile(entry, readFile, maxBytes, resolvePhysical, expectedMode);
  if (!state.ok || state.missing) return state;
  if (isDotfilesLinkCreationReceipt(entry)) {
    return removeVerifiedEntry(
      entry.path,
      (held) => {
        if (resolvePhysical(path.dirname(entry.path)) !== entry.physicalParent) return false;
        try {
          const st = fs.lstatSync(held, { bigint: true });
          return (
            st.isSymbolicLink() &&
            String(st.dev) === String(entry.linkIdentity.dev) &&
            String(st.ino) === String(entry.linkIdentity.ino) &&
            fs.readlinkSync(held) === entry.symlinkTarget
          );
        } catch {
          return false;
        }
      },
      (held, source) => {
        try {
          fs.symlinkSync(fs.readlinkSync(held), source, entry.recoveryType || (entry.targetKind === 'dir' ? 'dir' : 'file'));
          return true;
        } catch {
          return false;
        }
      }
    );
  }
  return removeVerifiedEntry(entry.path, (held) => {
    if (resolvePhysical(path.dirname(entry.path)) !== entry.physicalParent) return false;
    const moved = readFile(held, maxBytes);
    if (typeof expectedMode === 'number' && process.platform !== 'win32' && moved.mode !== expectedMode) return false;
    return moved.status === 'file' && moved.fileId === entry.fileId && crypto.createHash('sha256').update(moved.buffer).digest('hex') === entry.createdSha256;
  });
}

export function creationDiff(entry, readFile, maxBytes, resolvePhysical) {
  const live = checkCreatedFile(entry, readFile, maxBytes, resolvePhysical);
  const exists = live.ok && !live.missing;
  return {
    path: entry.path, kind: entry.kind, identical: Boolean(live.missing),
    status: live.ok ? (exists ? 'modified' : 'identical') : 'error',
    ...(live.ok ? {} : { error: live.error }),
    unifiedLines: exists ? ['+file exists'] : [],
    stats: { added: exists ? 1 : 0, removed: 0, modified: 0, unchanged: 0 },
  };
}

export function createdFileId(stat) {
  return [stat.dev, stat.ino, stat.birthtimeMs].join('/');
}

/**
 * Hold a capture to the file the caller checked (#644): with `expectId` (a `createdFileId`), any
 * other inode, a link, or a special file at that path is skipped, so its bytes never reach the store.
 */
export function expectedPinId(expect) {
  return typeof expect === 'string' ? expect : expect?.id || null;
}

export function pinRejectsHardLink(expect) {
  return typeof expect === 'string' ? true : Boolean(expect?.id && !expect?.allowHardLinks);
}

export function pinnedRead(read, expectId) {
  const id = expectedPinId(expectId);
  if (!id) return read;
  if (read.status !== 'file' || read.fileId !== id) {
    return { status: 'skip', reason: read.status === 'skip' ? read.reason : 'changed-identity' };
  }
  if (typeof expectId === 'object' && expectId?.sha256) {
    const actual = crypto.createHash('sha256').update(read.buffer).digest('hex');
    if (actual !== expectId.sha256) return { status: 'skip', reason: 'changed-identity' };
  }
  return read;
}

/** A pinned path (`expectedFileIds`) that vanished or became a directory is a failed capture before discovery walks it. */
export function missingPinned(expectedFileIds, present) {
  const pins = Object.keys(expectedFileIds || {});
  const gone = pins.filter((p) => !present.some((q) => path.resolve(q) === p));
  if (gone.length) return { ok: false, backupId: null, error: `backup skipped ${gone.length} file(s): ${gone[0]} (not-found)` };
  const dirs = pins.filter((p) => {
    try { return fs.lstatSync(p).isDirectory(); } catch { return false; }
  });
  return dirs.length ? { ok: false, backupId: null, error: `backup skipped ${dirs.length} file(s): ${dirs[0]} (changed-identity)` } : null;
}

/**
 * Stage a symlink at a hidden sibling path, capture its pre-publish kernel identity `(dev, ino)`
 * BEFORE exposing it at `destPath`, and publish without replacing any existing entry (#645).
 * Returns the captured pre-publish identity so `buildFinalizedDotfilesCreation` binds the undo
 * receipt strictly to the symlink that `hm` created (never a concurrent replacement).
 *
 * @param {string} sourcePath
 * @param {string} destPath
 * @param {'file' | 'dir' | 'junction'} linkType
 * @param {{ isWin: boolean, fsOps: any }} env
 * @returns {{ createdLinkIdentity: { dev: string, ino: string, symlinkTarget: string } | null }}
 */
export function createVerifiedSymlinkExclusive(sourcePath, destPath, linkType, env) {
  // Custom mocked fsOps (unit tests) or Windows directory/junction links cannot capture pre-publish
  // kernel identity before exclusive exposure; create directly and leave receipt unfinalized (never
  // bind to a post-publication lstat that another writer could have raced).
  const canStageAtomic = env.fsOps === fs && (!env.isWin || linkType === 'file');
  if (!canStageAtomic) {
    if (env.isWin) env.fsOps.symlinkSync(sourcePath, destPath, linkType);
    else env.fsOps.symlinkSync(sourcePath, destPath);
    return { createdLinkIdentity: null };
  }
  const parentDir = path.dirname(destPath);
  const stagePath = path.join(parentDir, `.hm-link-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
  if (env.isWin) fs.symlinkSync(sourcePath, stagePath, linkType);
  else fs.symlinkSync(sourcePath, stagePath);
  let preIdentity = null;
  try {
    const pre = fs.lstatSync(stagePath, { bigint: true });
    if (pre.isSymbolicLink()) {
      preIdentity = { dev: String(pre.dev), ino: String(pre.ino), symlinkTarget: sourcePath };
    }
    publishNoReplace(stagePath, destPath);
    return { createdLinkIdentity: preIdentity };
  } catch (err) {
    try {
      fs.unlinkSync(stagePath);
    } catch {
      // Best-effort cleanup of our own unpublished stage symlink.
    }
    if (err?.code === 'ENOTSUP') {
      // Native no-replace helper unavailable (e.g. Linux without python3): preserve symlink creation
      // via direct exclusive symlinkSync, leaving receipt unfinalized so undo warns instead of guessing.
      if (env.isWin) fs.symlinkSync(sourcePath, destPath, linkType);
      else fs.symlinkSync(sourcePath, destPath);
      return { createdLinkIdentity: null };
    }
    throw err;
  }
}

/**
 * Capture creation-receipt metadata for a newly created `dotfiles link` target so `hm undo`
 * can safely verify and remove it later (#645).
 * Requires pre-publish identity (`expectedLinkIdentity` for symlinks, `expectedFileId` for copies)
 * so a concurrent replacement (even with the same target or identical bytes) is never bound.
 *
 * @param {{ targetPath: string, sourcePath?: string, kind: 'file' | 'dir', sha256?: string }} item
 * @param {'symlink' | 'junction' | 'copy'} method
 * @param {{ createdFileId?: string | null, createdLinkIdentity?: { dev: string, ino: string, symlinkTarget: string } | null }} [createdMeta]
 */
export function buildFinalizedDotfilesCreation(item, method, createdMeta = null) {
  const expectedFileId = typeof createdMeta === 'string' ? createdMeta : createdMeta?.createdFileId || null;
  const expectedLinkIdentity = typeof createdMeta === 'object' ? createdMeta?.createdLinkIdentity || null : null;
  try {
    if (method === 'symlink' || method === 'junction') {
      if (!expectedLinkIdentity?.dev || !expectedLinkIdentity?.ino || typeof expectedLinkIdentity?.symlinkTarget !== 'string') {
        return null;
      }
      const st = fs.lstatSync(item.targetPath, { bigint: true });
      if (!st.isSymbolicLink()) return null;
      if (String(st.dev) !== String(expectedLinkIdentity.dev) || String(st.ino) !== String(expectedLinkIdentity.ino)) {
        return null;
      }
      const rawTarget = fs.readlinkSync(item.targetPath);
      if (rawTarget !== expectedLinkIdentity.symlinkTarget) return null;
      const resolvedLinkTarget = path.resolve(path.dirname(item.targetPath), rawTarget);
      if (typeof item.sourcePath === 'string' && item.sourcePath) {
        const expectedReal = fs.realpathSync(item.sourcePath);
        const actualReal = fs.realpathSync(resolvedLinkTarget);
        if (actualReal !== expectedReal) return null;
      }
      // Re-stat after resolving target to ensure the symlink identity did not swap concurrently.
      const stAfter = fs.lstatSync(item.targetPath, { bigint: true });
      if (
        !stAfter.isSymbolicLink() ||
        stAfter.dev !== st.dev ||
        stAfter.ino !== st.ino ||
        stAfter.ctimeNs !== st.ctimeNs ||
        fs.readlinkSync(item.targetPath) !== rawTarget
      ) {
        return null;
      }
      return {
        path: item.targetPath,
        method,
        symlinkTarget: rawTarget,
        linkIdentity: { dev: String(st.dev), ino: String(st.ino), ctimeNs: String(st.ctimeNs) },
        recoveryType: method === 'junction' ? 'junction' : item.kind === 'dir' ? 'dir' : 'file',
      };
    }
    if (method === 'copy' && item.kind === 'file') {
      if (typeof expectedFileId !== 'string' || !expectedFileId) return null;
      let fd = null;
      try {
        fd = fs.openSync(item.targetPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
        const st = fs.fstatSync(fd);
        if (!st.isFile() || st.size > MAX_DOTFILE_COPY_BYTES) return null;
        const actualFileId = createdFileId(st);
        if (actualFileId !== expectedFileId) return null;
        const chunks = [];
        let totalRead = 0;
        const cap = MAX_DOTFILE_COPY_BYTES + 1;
        while (totalRead < cap) {
          const chunk = Buffer.allocUnsafe(Math.min(65536, cap - totalRead));
          const n = fs.readSync(fd, chunk, 0, chunk.length, null);
          if (n <= 0) break;
          chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
          totalRead += n;
        }
        if (totalRead > MAX_DOTFILE_COPY_BYTES) return null;
        const buf = Buffer.concat(chunks, totalRead);
        const actualSha = crypto.createHash('sha256').update(buf).digest('hex');
        if (item.sha256 && actualSha !== item.sha256) return null;
        return {
          path: item.targetPath,
          method: 'copy',
          fileId: actualFileId,
          createdSha256: actualSha,
        };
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
  } catch {
    // If stat/verification fails right after creation, omit receipt so pending entry is pruned rather than trusted blindly.
  }
  return null;
}

/**
 * Partition planned `dotfiles link` targets before pre-mutation backup so targets that fail
 * physical host-root or protected-path checks are rejected with their direct refusal error
 * instead of failing creation-receipt/backup coverage, and are never passed to apply (#290, #645).
 */
export function partitionSafeDotfilesTargets(planned, env, helpers) {
  const safePlanned = [];
  const errors = [];
  for (const p of planned) {
    if (!helpers.isWithinHostRoots(p.targetPath, env)) {
      errors.push({
        repoKey: p.repoKey,
        targetPath: p.targetPath,
        error: 'Refused target whose physical location is outside the allowed host roots.',
      });
      continue;
    }
    const protection = helpers.classifyTargetProtection(p.targetPath, env);
    if (protection) {
      errors.push({
        repoKey: p.repoKey,
        targetPath: p.targetPath,
        error: `Refused target whose physical parent directory or destination is a protected path (${protection}).`,
      });
      continue;
    }
    p.expectedFingerprint = helpers.fingerprintTarget(p.targetPath, env);
    safePlanned.push(p);
  }
  return { safePlanned, errors };
}

/**
 * Partition planned `dotfiles link` items and ownership-only refreshed records into previously absent
 * targets needing creation receipts, prior hm-managed links/copies, prior unmanaged targets, and
 * previous source repository roots (#645).
 */
export function collectDotfilesLinkBackupMeta(planned, state, discoveredSourceDir, env, helpers, refreshedRecords = null) {
  const absentTargets = [];
  const absentTargetKeys = new Set();
  const previousSourceDirs = [];
  const managedLinkTargets = [];
  const unmanagedTargets = [];
  const ownershipOnlyTargets = [];
  const prevRoot = typeof state?.sourceDir === 'string' && state.sourceDir ? state.sourceDir : null;
  const notePrevRoot = (trackedSource) => {
    if (
      prevRoot &&
      helpers.exactPathKey(prevRoot, env) !== helpers.exactPathKey(discoveredSourceDir, env) &&
      helpers.isPathInsideDir(trackedSource, prevRoot, env.platform) &&
      !previousSourceDirs.includes(prevRoot)
    ) {
      previousSourceDirs.push(prevRoot);
    }
  };
  const recordManagedOrUnmanaged = (targetPath, kind, repoKey, lst) => {
    const tracked = state?.entries?.[repoKey];
    if (!tracked) {
      unmanagedTargets.push({ path: targetPath, kind });
      return;
    }
    const trackedSource = String(tracked.sourcePath || '');
    const isManagedLink =
      (tracked.method === 'symlink' || tracked.method === 'junction') &&
      lst.isSymbolicLink() &&
      helpers.isSamePhysicalFile(targetPath, trackedSource, env);
    const isManagedCopy =
      tracked.method === 'copy' &&
      !lst.isSymbolicLink() &&
      (tracked.kind === 'dir' ? lst.isDirectory() : lst.isFile());
    if (isManagedLink || isManagedCopy) {
      managedLinkTargets.push({
        path: targetPath,
        kind,
        repoKey,
        sourcePath: trackedSource,
        method: tracked.method,
        ...(tracked.category ? { category: tracked.category } : {}),
        ...(typeof tracked.sourceHash === 'string' && tracked.sourceHash ? { sourceHash: tracked.sourceHash } : {}),
        ...(typeof tracked.targetHash === 'string' && tracked.targetHash ? { targetHash: tracked.targetHash } : {}),
        ...(prevRoot ? { sourceDir: prevRoot } : {}),
      });
      notePrevRoot(trackedSource);
    } else {
      unmanagedTargets.push({ path: targetPath, kind });
    }
  };
  for (const p of planned) {
    const lst = helpers.lstatSafe(p.targetPath, env.fsOps);
    if (!lst) {
      const key = helpers.exactPathKey(p.targetPath, env);
      if (!absentTargetKeys.has(key)) {
        absentTargetKeys.add(key);
        absentTargets.push({ path: p.targetPath, sourcePath: p.sourcePath, kind: p.kind, expectedSha256: p.sha256 });
      }
      continue;
    }
    recordManagedOrUnmanaged(p.targetPath, p.kind, p.repoKey, lst);
  }
  if (refreshedRecords && typeof refreshedRecords === 'object') {
    for (const [repoKey, rec] of Object.entries(refreshedRecords)) {
      if (!rec || typeof rec.targetPath !== 'string' || !rec.targetPath) continue;
      const lst = helpers.lstatSafe(rec.targetPath, env.fsOps);
      if (!lst) continue;
      ownershipOnlyTargets.push({ targetPath: rec.targetPath, kind: rec.kind || 'file', repoKey });
      recordManagedOrUnmanaged(rec.targetPath, rec.kind || 'file', repoKey, lst);
    }
  }
  return { absentTargets, absentTargetKeys, previousSourceDirs, managedLinkTargets, unmanagedTargets, ownershipOnlyTargets };
}

/**
 * Record creation receipt or directory-copy warning for a newly created dotfiles link target (#645).
 */
export function recordDotfilesCreationOutcome(item, method, absentTargetKeys, exactPathKey, env, finalizedCreations, createdMeta = null) {
  if (!absentTargetKeys.has(exactPathKey(item.targetPath, env))) return null;
  if (method === 'copy' && item.kind === 'dir') {
    return 'Newly copied directory targets are not auto-removed by `hm undo`; run `hm dotfiles unlink` to remove them.';
  }
  const receipt = buildFinalizedDotfilesCreation(item, method, createdMeta);
  if (receipt) {
    finalizedCreations.push(receipt);
    return null;
  }
  return 'Could not verify newly created target for undo receipt; `hm undo` will not automatically remove it.';
}

/**
 * Publish dotfiles creation receipts and record any failure in `errors` without discarding completed link state (#645).
 */
export function finalizeDotfilesLinkReceipts(backupSnapshotId, absentTargets, finalizedCreations, opts, env, sourceDir, errors, publishFn) {
  if (!backupSnapshotId || absentTargets.length === 0 || typeof opts.backupFn === 'function') return null;
  const pubRes = publishFn(backupSnapshotId, finalizedCreations, {
    homeDir: env.homeDir,
    configDir: env.configDir,
    backupDir: env.backupDir,
  });
  if (pubRes?.ok) return null;
  const msg = `Dotfiles linked, but failed to publish undo creation receipts in snapshot ${backupSnapshotId}: ${pubRes?.error || 'unknown error'}`;
  errors.push({ repoKey: 'backup-receipts', targetPath: sourceDir, error: msg });
  return msg;
}
