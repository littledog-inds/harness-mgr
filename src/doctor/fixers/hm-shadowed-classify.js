// Doctor fixers: hm-shadowed helpers: kept-install checks and removability classification.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import path from 'node:path';
import fs from 'node:fs';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../../fs-safe.js';
import { IS_WIN, normalizeFsPath } from '../../platform.js';
import {
  HM_SHADOWED_CONTROL_CHAR_RE,
  doesResolvedTargetMatchPlanned,
  extractBrewPrefixFromBin,
  extractBrewPrefixFromKegPath,
  extractCellarKegRootLocal,
  extractEmbeddedHmShimTarget,
  findProtectedDataInsideRemovalRoots,
  normalizeHmComparePath,
  normalizeHmLinkPath,
  readSmallTextFileSafe,
  statSafeLocal,
} from './hm-shadowed-paths.js';
import { isRemoteOrWslUncPathLocal, isWslUncPathLocal, verifyNoSymlinkedAncestors } from './shared.js';

export function isKeptInstallBrokenOnDisk(inst) {
  if (!inst || typeof inst !== 'object') return true;
  if (inst.stale) return true;
  if (inst.execPath && !isRemoteOrWslUncPathLocal(inst.execPath) && !isWslUncPathLocal(inst.execPath)) {
    const lst = lstatSafe(inst.execPath);
    if (lst) {
      if (lst.isSymbolicLink() && !statSafeLocal(inst.execPath)) return true;
      if (
        inst.entryPath &&
        !isRemoteOrWslUncPathLocal(inst.entryPath) &&
        !isWslUncPathLocal(inst.entryPath) &&
        !statSafeLocal(inst.entryPath)
      ) {
        return true;
      }
    }
  }
  return false;
}

export function verifyKeptHmInstallBeforeRemoval(kept, isWin) {
  if (!kept || typeof kept !== 'object') {
    return { ok: false, error: 'Refusing removal without a verified kept hm installation.' };
  }
  if (kept.stale) {
    return {
      ok: false,
      error: `Refusing removal because kept hm installation is stale/broken (${kept.execPath || kept.installDir || 'unknown'}).`,
    };
  }
  const keptPathCheck = kept.execPath || kept.installDir;
  if (!keptPathCheck || !lstatSafe(keptPathCheck)) {
    return {
      ok: false,
      error: `Refusing removal because kept hm installation no longer exists on disk (${keptPathCheck || 'unknown'}).`,
    };
  }

  if (kept.execPath && !isRemoteOrWslUncPathLocal(kept.execPath) && !isWslUncPathLocal(kept.execPath)) {
    const execLst = lstatSafe(kept.execPath);
    if (!execLst) {
      return {
        ok: false,
        error: `Refusing removal because kept hm launcher no longer exists on disk (${kept.execPath}).`,
      };
    }
    if (execLst.isSymbolicLink()) {
      const execStat = statSafeLocal(kept.execPath);
      const execReal = realpathSafe(kept.execPath);
      if (!execStat || !execStat.isFile() || !execReal) {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher symlink is dangling or target vanished (${kept.execPath}).`,
        };
      }
      if (kept.entryPath || kept.installDir) {
        const directMatch = doesResolvedTargetMatchPlanned(execReal, kept, isWin);
        const embeddedFromReal = !directMatch
          ? extractEmbeddedHmShimTarget(execReal, path.dirname(execReal), isWin)
          : null;
        const embeddedMatch = embeddedFromReal ? doesResolvedTargetMatchPlanned(embeddedFromReal, kept, isWin) : false;
        if (!directMatch && !embeddedMatch) {
          return {
            ok: false,
            error: `Refusing removal because kept hm symlink target changed since preview (${kept.execPath} -> ${execReal}). Re-run for a fresh preview.`,
          };
        }
      }
    } else if (!execLst.isFile()) {
      return {
        ok: false,
        error: `Refusing removal because kept hm launcher is not a regular file (${kept.execPath}).`,
      };
    }
    if (!isWin) {
      try {
        fs.accessSync(kept.execPath, fs.constants.X_OK);
      } catch {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher is not executable (${kept.execPath}).`,
        };
      }
    }
    if (!execLst.isSymbolicLink() && (kept.entryPath || kept.installDir)) {
      const embedded = extractEmbeddedHmShimTarget(kept.execPath, path.dirname(path.resolve(kept.execPath)), isWin);
      // The scanner labels an ordinary POSIX launcher `wrapper`, and a launcher into a Homebrew keg
      // `homebrew`. A Homebrew entry whose launcher is not the entry file itself is a wrapper too.
      const keptExecReal = realpathSafe(kept.execPath) || path.resolve(kept.execPath);
      const keptEntryReal = kept.entryPath ? realpathSafe(kept.entryPath) || path.resolve(kept.entryPath) : null;
      const isHomebrewWrapper =
        kept.shimKind === 'homebrew' && Boolean(keptEntryReal) && normalizeFsPath(keptEntryReal) !== normalizeFsPath(keptExecReal);
      const requiresEmbeddedTarget =
        kept.shimKind === 'hm-installer-shim' ||
        kept.shimKind === 'hm-installer-wrapper' ||
        kept.shimKind === 'posix-wrapper' ||
        kept.shimKind === 'wrapper' ||
        isHomebrewWrapper ||
        kept.shimKind === 'npm' ||
        kept.shimKind === 'npm-cmd' ||
        kept.shimKind === 'npm-ps1';
      if (requiresEmbeddedTarget && !embedded) {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher (${kept.execPath}) lost its embedded target metadata. Re-run for a fresh preview.`,
        };
      }
      if (embedded && (!doesResolvedTargetMatchPlanned(embedded, kept, isWin) || !statSafeLocal(embedded)?.isFile())) {
        return {
          ok: false,
          error: `Refusing removal because kept hm launcher target changed or is missing (${kept.execPath} -> ${embedded}). Re-run for a fresh preview.`,
        };
      }
    }
  }

  let entryReal = null;
  if (kept.entryPath && !isRemoteOrWslUncPathLocal(kept.entryPath) && !isWslUncPathLocal(kept.entryPath)) {
    const entryStat = statSafeLocal(kept.entryPath);
    entryReal = realpathSafe(kept.entryPath);
    if (!entryStat || !entryStat.isFile() || !entryReal) {
      return {
        ok: false,
        error: `Refusing removal because kept hm entry point no longer exists on disk (${kept.entryPath}).`,
      };
    }
  }

  if (kept.installDir && !isRemoteOrWslUncPathLocal(kept.installDir) && !isWslUncPathLocal(kept.installDir)) {
    const dirStat = statSafeLocal(kept.installDir);
    const dirReal = realpathSafe(kept.installDir);
    if (!dirStat || !dirStat.isDirectory() || !dirReal) {
      return {
        ok: false,
        error: `Refusing removal because kept hm install directory no longer exists on disk (${kept.installDir}).`,
      };
    }
    if (
      entryReal &&
      !isPathInsideDir(entryReal, dirReal, process.platform) &&
      !isPathInsideDir(path.resolve(kept.entryPath), path.resolve(kept.installDir), process.platform)
    ) {
      return {
        ok: false,
        error: `Refusing removal because kept hm entry point (${kept.entryPath}) no longer resolves inside kept install directory (${kept.installDir}).`,
      };
    }
  }

  return { ok: true };
}

export function isHmEntryMatchingCurrentProcess(entry, currentEntryPath, platform) {
  if (typeof currentEntryPath !== 'string' || !currentEntryPath.trim()) return false;
  if (isRemoteOrWslUncPathLocal(currentEntryPath)) return false;
  const absCur = path.resolve(currentEntryPath.trim());
  const realCur = realpathSafe(absCur) || absCur;
  const isWin = platform === 'win32';
  const curNorm = normalizeHmComparePath(realCur, isWin);
  if (!curNorm) return false;

  if (entry.entryPath && normalizeHmComparePath(entry.entryPath, isWin) === curNorm) {
    return true;
  }
  if (entry.execPath && normalizeHmComparePath(entry.execPath, isWin) === curNorm) {
    return true;
  }
  if (entry.installDir && !isRemoteOrWslUncPathLocal(entry.installDir)) {
    const absDir = path.resolve(entry.installDir);
    const realDir = realpathSafe(absDir) || absDir;
    if (isPathInsideDir(realCur, realDir, process.platform) || isPathInsideDir(absCur, absDir, process.platform)) {
      return true;
    }
  }
  return false;
}

export function projectHmInstallSummary(inst) {
  if (!inst || typeof inst !== 'object') return null;
  return {
    index: inst.index ?? null,
    execPath: inst.execPath ?? null,
    binDir: inst.binDir ?? null,
    entryPath: inst.entryPath ?? null,
    installDir: inst.installDir ?? null,
    installType: inst.installType ?? 'manual',
    shimKind: inst.shimKind ?? null,
    version: inst.version ?? null,
    stale: Boolean(inst.stale),
    isActive: Boolean(inst.isActive),
    isCurrentProcess: Boolean(inst.isCurrentProcess),
    shims: Array.isArray(inst.shims) ? [...inst.shims] : [],
    removable: Boolean(inst.removable),
    ...(inst.unremovableReason ? { unremovableReason: inst.unremovableReason } : {}),
  };
}

export function buildManualGuidanceForHmInstalls(targets) {
  const lines = [];
  for (const t of targets || []) {
    const label = `[${t.index}] ${t.installType}${t.version ? ` v${t.version}` : ''} (${t.execPath || t.installDir || 'unknown'})`;
    lines.push(`${label}: ${t.unremovableReason || 'Manual cleanup required'}`);
    for (const cmd of t.manualCommands || []) {
      if (cmd?.command) {
        lines.push(`  Command: ${cmd.command}`);
      }
      if (cmd?.note) {
        lines.push(`  Note:    ${cmd.note}`);
      }
    }
  }
  return lines.join('\n');
}

export function formatHmInstallLabel(inst) {
  const ver = inst.version ? ` v${inst.version}` : '';
  const stale = inst.stale ? ', stale' : '';
  const role = inst.isActive ? 'active' : 'shadowed';
  return `[${inst.index}] ${inst.installType}${ver} (${role}${stale}) — ${inst.execPath || inst.installDir || 'unknown'}`;
}

function verifyHmShimFileInBinDir(filePath, binDir, isWin, doctorMod) {
  if (typeof filePath !== 'string' || !filePath.trim() || HM_SHADOWED_CONTROL_CHAR_RE.test(filePath)) return false;
  if (isRemoteOrWslUncPathLocal(filePath) || isWslUncPathLocal(filePath)) return false;
  const absFile = path.resolve(filePath);
  const absBin = binDir ? path.resolve(binDir) : path.dirname(absFile);
  if (!isPathInsideDir(absFile, absBin, process.platform)) return false;
  const lst = lstatSafe(absFile);
  if (!lst) return false;

  if (isWin) {
    if (lst.isSymbolicLink() || !lst.isFile()) return false;
    const anc = verifyNoSymlinkedAncestors(absBin, absFile, 'hm shim file', process.platform);
    if (!anc.ok) return false;
    return Boolean(doctorMod.isOwnedWindowsShimFile(path.basename(absFile), absFile));
  }

  if (lst.isSymbolicLink()) {
    const base = path.basename(absFile);
    if (base !== 'hm' && base !== 'harness-mgr') return false;
    const ancParent = verifyNoSymlinkedAncestors(absBin, path.dirname(absFile), 'hm bin dir', process.platform);
    return ancParent.ok;
  }

  if (!lst.isFile()) return false;
  const anc = verifyNoSymlinkedAncestors(absBin, absFile, 'hm wrapper file', process.platform);
  if (!anc.ok) return false;
  const raw = readSmallTextFileSafe(absFile, 16384);
  return Boolean(raw && doctorMod.isOwnedPosixWrapperContent(raw));
}

export function verifyHmShimFileMatchesTarget(filePath, binDir, target, isWin, doctorMod) {
  if (!verifyHmShimFileInBinDir(filePath, binDir, isWin, doctorMod)) {
    return { ok: false, reason: 'failed shim ownership/location verification' };
  }
  const actualTarget = extractEmbeddedHmShimTarget(filePath, binDir, isWin);
  if (!actualTarget) {
    return { ok: false, reason: 'could not resolve current shim target' };
  }
  if (!doesResolvedTargetMatchPlanned(actualTarget, target, isWin)) {
    return {
      ok: false,
      reason: `current target (${actualTarget}) no longer matches planned removal installation`,
    };
  }
  return { ok: true, actualTarget };
}

export function buildNpmRemovalRoots(entry, npmMeta, isWin) {
  const roots = [];
  if (entry?.installDir) roots.push(entry.installDir);
  if (npmMeta?.prefix && npmMeta?.packageName) {
    const primary = isWin
      ? path.join(npmMeta.prefix, 'node_modules', npmMeta.packageName)
      : path.join(npmMeta.prefix, 'lib', 'node_modules', npmMeta.packageName);
    roots.push(primary);
    roots.push(path.join(npmMeta.prefix, 'node_modules', npmMeta.packageName));
  }
  return roots;
}

/**
 * Re-verify, immediately before `npm uninstall -g`, that the live package directory is still the same
 * npm installation that was previewed. Returns a refusal message, or `null` when the identity is unchanged.
 */
export function detectNpmUninstallIdentityDrift(target, removalRoots, act, doctorMod, isWin) {
  const describe = (mode, version) => `${mode || 'unknown'}${version ? ` v${version}` : ''}`;
  const previewed = describe(String(target?.installType || 'npm').toLowerCase(), target?.version || null);
  const seen = new Set();
  let checkedPrimary = false;
  for (const rawRoot of [target?.installDir, ...(removalRoots || [])]) {
    if (typeof rawRoot !== 'string' || !rawRoot.trim()) continue;
    const absRoot = path.resolve(rawRoot.trim());
    const key = normalizeHmComparePath(absRoot, isWin) || absRoot;
    if (seen.has(key)) continue;
    seen.add(key);
    const isPrimary = rawRoot === target?.installDir;
    if (!lstatSafe(absRoot)) {
      if (isPrimary) {
        return `Refusing npm uninstall: ${absRoot} no longer exists (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
      }
      continue;
    }
    const live = doctorMod.detectInstallModeNonblocking(absRoot, isWin);
    if (live?.mode === 'git' || lstatSafe(path.join(absRoot, '.git'))) {
      return `Refusing npm uninstall: ${absRoot} is now a git checkout (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
    }
    const liveVersion = live?.pkgInfo?.version || null;
    const liveName = live?.pkgInfo?.name || null;
    if (
      live?.mode !== 'npm' ||
      (target?.version || null) !== liveVersion ||
      (act?.packageName && liveName !== act.packageName)
    ) {
      return `Refusing npm uninstall: ${absRoot} changed since preview (was ${previewed}, now ${describe(live?.mode, liveVersion)}${liveName && act?.packageName && liveName !== act.packageName ? `, package ${liveName}` : ''}). Re-run \`hm doctor\` to refresh.`;
    }
    if (isPrimary) checkedPrimary = true;
  }
  return checkedPrimary
    ? null
    : `Refusing npm uninstall: could not re-verify the live package directory (previewed as ${previewed}). Re-run \`hm doctor\` to refresh.`;
}

export function buildBrewRemovalRoots(entry, brewBin) {
  const roots = [];
  if (entry?.installDir) roots.push(entry.installDir);
  const kegRoot =
    extractCellarKegRootLocal(entry?.installDir || '') ||
    extractCellarKegRootLocal(entry?.entryPath || '') ||
    extractCellarKegRootLocal(entry?.execPath || '');
  if (kegRoot) roots.push(kegRoot);
  const brewPrefix = extractBrewPrefixFromBin(brewBin || '');
  if (brewPrefix) {
    roots.push(path.posix.join(brewPrefix, 'Cellar', 'harness-mgr'));
    roots.push(path.posix.join(brewPrefix, 'opt', 'harness-mgr'));
  }
  return roots;
}

/**
 * Classify a release (hm-installer) install: verified legacy shim files and the verified
 * `app` directory become removal actions; anything unverified stays manual.
 *
 * @param {any} entry
 * @param {any} entrySafetyCtx
 * @param {any[]} manualCommands
 * @param {boolean} isWin
 * @param {any} doctorMod
 */
function classifyReleaseHmInstall(entry, entrySafetyCtx, manualCommands, isWin, doctorMod) {
  const candidateFiles = [];
  const seen = new Set();
  const pushCandidate = (p) => {
    if (typeof p !== 'string' || !p.trim()) return;
    const key = normalizeHmLinkPath(p, isWin) || p;
    if (seen.has(key)) return;
    seen.add(key);
    candidateFiles.push(p);
  };
  const hasOwnedFiles = Array.isArray(entry.ownedShimFiles) && entry.ownedShimFiles.length > 0;
  if (hasOwnedFiles) {
    for (const f of entry.ownedShimFiles) pushCandidate(f);
  } else if (
    isWin &&
    entry.execPath &&
    (entry.shimKind === 'hm-installer-shim' || entry.shimKind === 'hm-installer-wrapper')
  ) {
    pushCandidate(entry.execPath);
  }

  if (!isWin) {
    const posixCandidates = [];
    if (Array.isArray(entry.shims)) posixCandidates.push(...entry.shims);
    if (entry.execPath) posixCandidates.push(entry.execPath);
    for (const p of posixCandidates) {
      if (typeof p !== 'string' || !p.trim()) continue;
      const lst = lstatSafe(p);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        pushCandidate(p);
      } else if (!hasOwnedFiles && entry.shimKind === 'hm-installer-wrapper' && lst.isFile()) {
        pushCandidate(p);
      }
    }
  }

  const verifiedShimFiles = candidateFiles.filter((f) => {
    const targetBinDir = path.dirname(path.resolve(f));
    return verifyHmShimFileMatchesTarget(f, targetBinDir, entry, isWin, doctorMod).ok;
  });

  let verifiedAppDir = null;
  if (
    entry.installDir &&
    !isRemoteOrWslUncPathLocal(entry.installDir) &&
    !isWslUncPathLocal(entry.installDir) &&
    !HM_SHADOWED_CONTROL_CHAR_RE.test(entry.installDir) &&
    !entry.hasUnownedLauncher &&
    !entry.stale
  ) {
    const absAppDir = path.resolve(entry.installDir);
    const appStat = lstatSafe(absAppDir);
    const isAppSubdir = path.basename(absAppDir).toLowerCase() === 'app';
    const hasMarker =
      Boolean(entry.hasVerifiedReleaseMarker) && Boolean(doctorMod.hasVerifiedReleaseMarkerNonblocking(absAppDir));
    const noBackupsInside = !lstatSafe(path.join(absAppDir, 'backups'));
    const noConfigInside = !lstatSafe(path.join(absAppDir, 'config.json'));
    const protectedAppOverlap = findProtectedDataInsideRemovalRoots([absAppDir], entrySafetyCtx);
    if (
      appStat &&
      !appStat.isSymbolicLink() &&
      appStat.isDirectory() &&
      isAppSubdir &&
      hasMarker &&
      noBackupsInside &&
      noConfigInside &&
      !protectedAppOverlap &&
      doctorMod.isReleaseDirSafeForRecursiveCleanup(absAppDir, entrySafetyCtx)
    ) {
      const parentDir = path.dirname(absAppDir);
      const anc = verifyNoSymlinkedAncestors(parentDir, absAppDir, 'release app directory', process.platform);
      if (anc.ok) {
        verifiedAppDir = absAppDir;
      }
    }
  }

  const actions = [];
  if (verifiedShimFiles.length > 0) {
    actions.push({
      kind: 'unlink-files',
      files: verifiedShimFiles,
      label: `Remove ${verifiedShimFiles.length} legacy hm shim file(s): ${verifiedShimFiles.map((f) => path.basename(f)).join(', ')}`,
    });
  }
  if (verifiedAppDir) {
    actions.push({
      kind: 'rmdir-release-app',
      dir: verifiedAppDir,
      label: `Remove legacy release app directory: ${verifiedAppDir}`,
    });
  }

  if (actions.length === 0) {
    return {
      removable: false,
      unremovableReason: 'No verified legacy hm-installer shim files or release app directory found on disk.',
      actions: [],
      manualCommands,
    };
  }

  return {
    removable: true,
    unremovableReason: null,
    actions,
    manualCommands,
  };
}

export function classifyHmInstallRemovability(entry, allRawInstalls, { isWin, safetyCtx, doctorMod, deriveBrewFn }) {
  const installType = String(entry.installType || 'manual').toLowerCase();
  const otherInstalls = allRawInstalls.filter((raw) => raw !== entry._raw);
  const entrySafetyCtx = { ...safetyCtx, otherInstalls };
  const role = entry.isActive ? 'active' : 'shadowed';
  const desiredBinDir = otherInstalls[0]?.binDir || null;
  const manualCommands = doctorMod.buildCleanupCommandsForInstall(entry._raw || entry, role, {
    isWin,
    desiredBinDir,
    safetyCtx: entrySafetyCtx,
  });

  if (installType === 'git') {
    return {
      removable: false,
      unremovableReason: 'Git checkout is never automatically deleted by hm — reorder PATH or remove its symlink manually.',
      actions: [],
      manualCommands,
    };
  }

  if (installType === 'release') {
    return classifyReleaseHmInstall(entry, entrySafetyCtx, manualCommands, isWin, doctorMod);
  }

  if (installType === 'npm') {
    if (entry.stale) {
      return {
        removable: false,
        unremovableReason: 'Stale npm shim target does not exist on disk — clean up npm prefix manually.',
        actions: [],
        manualCommands,
      };
    }
    const npmMeta = doctorMod.deriveNpmGlobalPackageAndPrefix(entry.installDir, isWin, entry.pkgInfo);
    if (
      !npmMeta ||
      !npmMeta.prefix ||
      !npmMeta.packageName ||
      isRemoteOrWslUncPathLocal(npmMeta.prefix) ||
      HM_SHADOWED_CONTROL_CHAR_RE.test(npmMeta.prefix)
    ) {
      return {
        removable: false,
        unremovableReason: 'Unable to derive a verified global npm prefix for this installation.',
        actions: [],
        manualCommands,
      };
    }
    const npmRoots = buildNpmRemovalRoots(entry, npmMeta, isWin);
    const protectedReason = findProtectedDataInsideRemovalRoots(npmRoots, entrySafetyCtx);
    if (protectedReason) {
      return {
        removable: false,
        unremovableReason: protectedReason,
        actions: [],
        manualCommands: [
          {
            command: null,
            note: `${protectedReason} Move HM_CONFIG_DIR / backups outside this directory before uninstalling.`,
          },
        ],
      };
    }
    const args = ['uninstall', '-g', '--prefix', npmMeta.prefix, npmMeta.packageName];
    return {
      removable: true,
      unremovableReason: null,
      actions: [
        {
          kind: 'npm-uninstall',
          cmd: 'npm',
          args,
          prefix: npmMeta.prefix,
          packageName: npmMeta.packageName,
          label: `npm uninstall -g --prefix ${npmMeta.prefix} ${npmMeta.packageName}`,
        },
      ],
      manualCommands,
    };
  }

  if (installType === 'homebrew') {
    const resolveBrew = typeof deriveBrewFn === 'function' ? deriveBrewFn : doctorMod.deriveVerifiedBrewBinary;
    const brewBin = resolveBrew(entry._raw || entry, isWin);
    if (!brewBin || HM_SHADOWED_CONTROL_CHAR_RE.test(brewBin)) {
      return {
        removable: false,
        unremovableReason: 'Unable to verify a trusted Homebrew binary for this Cellar keg.',
        actions: [],
        manualCommands,
      };
    }
    const brewRoots = buildBrewRemovalRoots(entry, brewBin);
    const protectedReason = findProtectedDataInsideRemovalRoots(brewRoots, entrySafetyCtx);
    if (protectedReason) {
      return {
        removable: false,
        unremovableReason: protectedReason,
        actions: [],
        manualCommands: [
          {
            command: null,
            note: `${protectedReason} Move HM_CONFIG_DIR / backups outside this directory before uninstalling.`,
          },
        ],
      };
    }
    return {
      removable: true,
      unremovableReason: null,
      actions: [
        {
          kind: 'brew-uninstall',
          cmd: brewBin,
          args: ['uninstall', 'harness-mgr'],
          brewBin,
          label: `${brewBin} uninstall harness-mgr`,
        },
      ],
      manualCommands,
    };
  }

  return {
    removable: false,
    unremovableReason: 'Unmanaged/manual installation is never automatically deleted by hm — clean up or reorder PATH manually.',
    actions: [],
    manualCommands,
  };
}

export function doesHmRemovalOverlapKeep(target, keep, isWin) {
  const rawKeepPaths = [
    keep.execPath,
    keep.entryPath,
    keep.installDir,
    ...(Array.isArray(keep.shims) ? keep.shims : []),
  ].filter((p) => typeof p === 'string' && p.trim() && !isRemoteOrWslUncPathLocal(p));
  const keepPaths = rawKeepPaths.map((p) => path.resolve(p));
  const keepNormSet = new Set(keepPaths.map((p) => normalizeHmComparePath(p, isWin)).filter(Boolean));
  const keepLinkNormSet = new Set(keepPaths.map((p) => normalizeHmLinkPath(p, isWin)).filter(Boolean));
  const keepDirAbs = keep.installDir && !isRemoteOrWslUncPathLocal(keep.installDir) ? path.resolve(keep.installDir) : null;

  for (const act of target.actions || []) {
    if (act.kind === 'unlink-files') {
      for (const f of act.files || []) {
        const fn = normalizeHmComparePath(f, isWin);
        const fl = normalizeHmLinkPath(f, isWin);
        if ((fn && keepNormSet.has(fn)) || (fl && keepLinkNormSet.has(fl))) {
          return `Shim file ${f} overlaps the kept installation`;
        }
      }
    } else if (act.kind === 'rmdir-release-app' && act.dir) {
      const absDir = path.resolve(act.dir);
      const realDir = realpathSafe(absDir) || absDir;
      for (const kp of keepPaths) {
        const realKp = realpathSafe(kp) || kp;
        if (isPathInsideDir(kp, absDir, process.platform) || isPathInsideDir(realKp, realDir, process.platform)) {
          return `Release app directory ${act.dir} overlaps the kept installation`;
        }
      }
    } else if (act.kind === 'npm-uninstall' && act.prefix) {
      const absPrefix = path.resolve(act.prefix);
      const realPrefix = realpathSafe(absPrefix) || absPrefix;
      if (keepDirAbs) {
        const realKeepDir = realpathSafe(keepDirAbs) || keepDirAbs;
        if (
          isPathInsideDir(keepDirAbs, absPrefix, process.platform) ||
          isPathInsideDir(realKeepDir, realPrefix, process.platform)
        ) {
          return `npm prefix ${act.prefix} owns the kept installation`;
        }
      }
      if (keep.execPath && !isRemoteOrWslUncPathLocal(keep.execPath)) {
        const absExec = path.resolve(keep.execPath);
        const realExec = realpathSafe(absExec) || absExec;
        if (
          isPathInsideDir(absExec, absPrefix, process.platform) ||
          isPathInsideDir(realExec, realPrefix, process.platform)
        ) {
          return `npm prefix ${act.prefix} overlaps the kept executable`;
        }
      }
    } else if (act.kind === 'brew-uninstall') {
      const candBrewPrefix = extractBrewPrefixFromBin(act.brewBin || act.cmd || '');
      if (!candBrewPrefix) {
        return 'Unable to verify Homebrew prefix for brew uninstall; refusing to risk removing the kept installation';
      }
      const candPrefixVariants = [candBrewPrefix];
      if (!IS_WIN) {
        const realCandPrefix = realpathSafe(candBrewPrefix);
        if (realCandPrefix && realCandPrefix !== candBrewPrefix) {
          candPrefixVariants.push(realCandPrefix.replace(/\\/g, '/'));
        }
      }

      if (keep.installType === 'homebrew') {
        const keepBrewPrefix =
          extractBrewPrefixFromKegPath(keep.installDir || '') ||
          extractBrewPrefixFromKegPath(keep.entryPath || '') ||
          extractBrewPrefixFromKegPath(keep.execPath || '') ||
          (Array.isArray(keep.shims) ? keep.shims.map((s) => extractBrewPrefixFromKegPath(s)).find(Boolean) : null);
        if (!keepBrewPrefix) {
          return 'Unable to verify kept Homebrew prefix; refusing brew uninstall harness-mgr';
        }
        const keepPrefixVariants = [keepBrewPrefix];
        if (!IS_WIN) {
          const realKeepPrefix = realpathSafe(keepBrewPrefix);
          if (realKeepPrefix && realKeepPrefix !== keepBrewPrefix) {
            keepPrefixVariants.push(realKeepPrefix.replace(/\\/g, '/'));
          }
        }
        for (const cpv of candPrefixVariants) {
          for (const kpv of keepPrefixVariants) {
            if (isPathInsideDir(kpv, cpv, 'linux')) {
              return `brew uninstall harness-mgr at ${candBrewPrefix} would remove the kept Homebrew installation`;
            }
          }
          for (const rawKp of rawKeepPaths) {
            const posixKp = rawKp.replace(/\\/g, '/');
            if (posixKp.startsWith('/') && isPathInsideDir(posixKp, cpv, 'linux')) {
              return `brew uninstall harness-mgr at ${candBrewPrefix} would remove the kept Homebrew installation`;
            }
          }
        }
      } else {
        for (const cpv of candPrefixVariants) {
          const cellarDir = path.posix.join(cpv, 'Cellar', 'harness-mgr');
          const optDir = path.posix.join(cpv, 'opt', 'harness-mgr');
          for (const rawKp of rawKeepPaths) {
            const posixKp = rawKp.replace(/\\/g, '/');
            if (
              posixKp.startsWith('/') &&
              (isPathInsideDir(posixKp, cellarDir, 'linux') || isPathInsideDir(posixKp, optDir, 'linux'))
            ) {
              return `brew uninstall harness-mgr at ${candBrewPrefix} overlaps the kept installation`;
            }
          }
        }
      }
    }
  }
  return null;
}
