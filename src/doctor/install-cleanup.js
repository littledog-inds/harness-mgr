// Doctor submodule: install-cleanup.js

import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { lstatSafe } from '../fs-safe.js';
import {
  quoteShellPathForCleanup,
  normalizePathKey,
  isOwnedWindowsShimFile,
  isOwnedPosixWrapperContent,
  readBoundedTextShimSafe,
  isReleaseDirSafeForRecursiveCleanup,
  deriveNpmGlobalPackageAndPrefix,
  deriveVerifiedBrewBinary,
} from './install-inspect.js';
import { HM_PKG_NAMES, MAX_HM_SHIM_INSPECT_BYTES } from './constants.js';

export function formatCleanupCommandText(cmdSpec, { isWin, transformPath = (p) => p }) {
  const quote = (rawPath) => quoteShellPathForCleanup(transformPath(rawPath), isWin);
  switch (cmdSpec.commandKind) {
    case 'remove-files': {
      const quoted = (cmdSpec.rawPaths || []).map(quote).filter(Boolean);
      if (quoted.length === 0) return null;
      return isWin
        ? `Remove-Item -Force -LiteralPath ${quoted.join(', ')}`
        : `rm -f ${quoted.join(' ')}`;
    }
    case 'remove-dir': {
      const qDir = cmdSpec.rawPaths?.[0] ? quote(cmdSpec.rawPaths[0]) : null;
      if (!qDir) return null;
      return isWin
        ? `Remove-Item -Recurse -Force -LiteralPath ${qDir}`
        : `rm -rf ${qDir}`;
    }
    case 'remove-symlink': {
      const qLink = cmdSpec.rawPaths?.[0] ? quote(cmdSpec.rawPaths[0]) : null;
      if (!qLink) return null;
      return isWin ? `Remove-Item -LiteralPath ${qLink}` : `rm -f ${qLink}`;
    }
    case 'npm-uninstall': {
      const prefix = cmdSpec.rawPaths?.[0];
      const pkgName = cmdSpec.packageName && HM_PKG_NAMES.has(cmdSpec.packageName) ? cmdSpec.packageName : null;
      if (!prefix || !pkgName) return null;
      const qPrefix = quote(prefix);
      if (!qPrefix) return null;
      return `npm uninstall -g --prefix ${qPrefix} ${pkgName}`;
    }
    case 'brew-uninstall': {
      const brewBin = cmdSpec.rawPaths?.[0];
      if (!brewBin) return null;
      const qBrew = quote(brewBin);
      if (!qBrew) return null;
      return `${qBrew} uninstall harness-mgr`;
    }
    case 'posix-path-prepend': {
      const qBin = cmdSpec.rawPaths?.[0] ? quote(cmdSpec.rawPaths[0]) : null;
      if (!qBin) return null;
      return `export PATH=${qBin}:"$PATH"`;
    }
    default:
      return null;
  }
}

/**
 * @param {any} entry
 * @param {any} role
 * @param {Record<string, any>} [opts]
 */
export function buildCleanupCommandsForInstall(entry, role, { isWin, desiredBinDir, safetyCtx } = {}) {
  const cmds = [];
  const effectiveWin = isWin ?? IS_WIN;
  const effectiveSafetyCtx = safetyCtx || { env: process.env, platform: effectiveWin ? 'win32' : process.platform };
  const configPathHint = effectiveWin
    ? '%LOCALAPPDATA%\\harness-mgr\\config.json'
    : '~/.config/harness-mgr/config.json';

  const rawOwnedFiles = Array.isArray(entry.ownedShimFiles) ? entry.ownedShimFiles : [];
  const seenOwned = new Set();
  const existingOwnedFiles = [];
  for (const f of rawOwnedFiles) {
    if (typeof f !== 'string' || !f.trim()) continue;
    const key = normalizePathKey(f, effectiveWin);
    if (seenOwned.has(key)) continue;
    if (lstatSafe(f)) {
      seenOwned.add(key);
      existingOwnedFiles.push(f);
    }
  }
  const isInstallerShimKind =
    entry.shimKind === 'hm-installer-shim' ||
    entry.shimKind === 'hm-installer-wrapper' ||
    rawOwnedFiles.length > 0;
  let ownedFiles = existingOwnedFiles;
  if (
    ownedFiles.length === 0 &&
    isInstallerShimKind &&
    typeof entry.execPath === 'string' &&
    entry.execPath.trim() &&
    Boolean(lstatSafe(entry.execPath))
  ) {
    const execBase = path.basename(entry.execPath);
    const verifiedExec = effectiveWin
      ? isOwnedWindowsShimFile(execBase, entry.execPath)
      : isOwnedPosixWrapperContent(
          readBoundedTextShimSafe(entry.execPath, { followSymlink: false, maxBytes: MAX_HM_SHIM_INSPECT_BYTES })
        );
    if (verifiedExec) {
      ownedFiles = [entry.execPath];
    }
  }
  const hasInstallerShim = isInstallerShimKind && ownedFiles.length > 0;

  if (hasInstallerShim) {
    const spec = {
      commandKind: 'remove-files',
      rawPaths: [...ownedFiles],
    };
    const command = formatCleanupCommandText(spec, { isWin: effectiveWin });
    if (command) {
      const binDirs = [...new Set(ownedFiles.map((f) => path.dirname(f)))];
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command,
        commandKind: spec.commandKind,
        rawPaths: spec.rawPaths,
        isWin: effectiveWin,
        note: `Removes legacy hm-shim files in ${binDirs.join(', ')} (preserves ${configPathHint}).`,
      });
    }
    if (
      entry.installType === 'release' &&
      entry.hasVerifiedReleaseMarker &&
      !entry.hasUnownedLauncher &&
      entry.installDir &&
      !entry.stale &&
      isReleaseDirSafeForRecursiveCleanup(entry.installDir, effectiveSafetyCtx)
    ) {
      const dirSpec = {
        commandKind: 'remove-dir',
        rawPaths: [entry.installDir],
      };
      const dirCmd = formatCleanupCommandText(dirSpec, { isWin: effectiveWin });
      if (dirCmd) {
        cmds.push({
          role,
          installType: entry.installType,
          path: entry.installDir,
          command: dirCmd,
          commandKind: dirSpec.commandKind,
          rawPaths: dirSpec.rawPaths,
          isWin: effectiveWin,
          note: `Optional: removes legacy release app directory while preserving ${configPathHint}.`,
        });
      }
    }
    return cmds;
  }

  if (entry.installType === 'npm') {
    const npmMeta = !entry.stale ? deriveNpmGlobalPackageAndPrefix(entry.installDir, effectiveWin, entry.pkgInfo) : null;
    const spec = {
      commandKind: 'npm-uninstall',
      rawPaths: npmMeta ? [npmMeta.prefix] : [],
      packageName: npmMeta ? npmMeta.packageName : null,
    };
    const command = formatCleanupCommandText(spec, { isWin: effectiveWin });
    cmds.push({
      role,
      installType: 'npm',
      path: entry.execPath,
      command,
      commandKind: spec.commandKind,
      rawPaths: spec.rawPaths,
      packageName: spec.packageName,
      isWin: effectiveWin,
      note: command
        ? 'Removes the global npm harness-mgr package from its verified npm prefix.'
        : 'Uninstall the global npm harness-mgr package from the Node/npm installation owning this path.',
    });
    return cmds;
  }

  if (entry.installType === 'homebrew') {
    const brewBin = deriveVerifiedBrewBinary(entry, effectiveWin);
    const spec = {
      commandKind: 'brew-uninstall',
      rawPaths: brewBin ? [brewBin] : [],
    };
    const command = formatCleanupCommandText(spec, { isWin: false });
    cmds.push({
      role,
      installType: 'homebrew',
      path: entry.execPath,
      command,
      commandKind: spec.commandKind,
      rawPaths: spec.rawPaths,
      isWin: false,
      note: command
        ? 'Removes the Homebrew harness-mgr formula using the verified owning brew binary.'
        : 'Uninstall harness-mgr using the Homebrew installation that owns this Cellar keg.',
    });
    return cmds;
  }

  // Never suggest deleting user git checkouts or external/manual binaries.
  if (entry.isSymlink) {
    const linkSpec = {
      commandKind: 'remove-symlink',
      rawPaths: [entry.execPath],
    };
    const linkCmd = formatCleanupCommandText(linkSpec, { isWin: effectiveWin });
    if (linkCmd) {
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command: linkCmd,
        commandKind: linkSpec.commandKind,
        rawPaths: linkSpec.rawPaths,
        isWin: effectiveWin,
        note:
          entry.installType === 'git'
            ? 'Removes only the PATH symlink (leaves your git checkout untouched).'
            : 'Removes only the PATH symlink (leaves the target binary untouched).',
      });
      return cmds;
    }
  }

  if (desiredBinDir) {
    if (effectiveWin) {
      // Never put prose ("Move ...") in the executable command field (`Move` is a PowerShell alias for Move-Item).
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command: null,
        commandKind: 'manual-path-reorder',
        rawPaths: [desiredBinDir],
        isWin: effectiveWin,
        note:
          entry.installType === 'git'
            ? `Reorder User PATH to place ${desiredBinDir} earlier instead of deleting your git checkout.`
            : `Reorder User PATH to place ${desiredBinDir} earlier instead of deleting an unmanaged external binary.`,
      });
    } else {
      const prepSpec = {
        commandKind: 'posix-path-prepend',
        rawPaths: [desiredBinDir],
      };
      const prepCmd = formatCleanupCommandText(prepSpec, { isWin: false });
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command: prepCmd,
        commandKind: prepSpec.commandKind,
        rawPaths: prepSpec.rawPaths,
        isWin: false,
        note:
          entry.installType === 'git'
            ? 'Reorder PATH instead of deleting your git checkout.'
            : 'Reorder PATH instead of deleting an unmanaged external binary.',
      });
    }
  }
  return cmds;
}
