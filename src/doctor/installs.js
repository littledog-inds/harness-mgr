// Doctor submodule: installs.js

import path from 'node:path';
import { getWinPathExts, isPathInsideDir, realpathSafe, statSafe } from '../fs-safe.js';
import { getRepoRoot } from '../app-version.js';
import { IS_WSL } from '../platform.js';
import { isWslInteropDir } from '../inventory-cache.js';
import { isWslUncPath, isExecutableFilePure } from './helpers.js';
import { normalizePathKey, inspectHmExecutableOnPath, detectInstallModeNonblocking } from './install-inspect.js';
import { buildCleanupCommandsForInstall } from './install-cleanup.js';

const HM_PATH_COMMANDS = Object.freeze(['hm', 'harness-mgr']);

/**
 * True when `p` looks like the `hm` entry script or shim, not any script that embeds the library.
 * A dev checkout is matched by its `bin/hm.js` under the repo root.
 *
 * @param {unknown} p
 */
export function isHmEntryPath(p) {
  if (typeof p !== 'string' || !p) return false;
  const posix = p.replace(/\\/g, '/');
  const base = path.posix.basename(posix);
  if (base === 'hm' || base === 'harness-mgr') return true;
  if (base === 'hm.js' && path.posix.basename(path.posix.dirname(posix)) === 'bin') return true;
  return false;
}

/**
 * Build the Doctor item for a WSL shell that runs the Windows-hosted `hm` (`/mnt/<drive>/.../hm`)
 * instead of a native Linux install. Returns null outside WSL, for a native path, or when `execPath`
 * is not the `hm` entry (a library caller's own script).
 *
 * @param {unknown} execPath Resolved `hm` entry path (normally `process.argv[1]`).
 * @param {{ isWsl?: boolean, installs?: Array<{ execPath: string, entryPath?: string, installDir?: string, stale: boolean }> }} [opts]
 */
export function detectWslInteropHm(execPath, opts = {}) {
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  if (!isWsl || typeof execPath !== 'string' || !execPath.startsWith('/')) return null;
  if (!isHmEntryPath(execPath)) return null;
  if (!isWslInteropDir(path.posix.normalize(execPath), { isWsl })) return null;
  const nativeInstall = opts.installs?.find((install) => {
    if (install.stale) return false;
    const launcher = realpathSafe(install.execPath);
    return launcher && [launcher, install.entryPath, install.installDir].every((p) => !isWslInteropDir(p, { isWsl }));
  })?.execPath ?? null;
  return {
    nativeInstall,
    key: 'hm-wsl-interop:active',
    kind: 'hm-wsl-interop',
    severity: 'info',
    title: 'hm runs from the Windows install through WSL interop',
    subtitle: 'Windows-hosted hm',
    detail: nativeInstall
      ? `This hm lives on a Windows drive and shadows the native hm at ${nativeInstall}. Scans cross the slow /mnt boundary and can see Windows host tools. Run the native copy, or move the native hm directory ahead of the /mnt entries in PATH.`
      : `This hm lives on a Windows drive. Scans cross the slow /mnt boundary and can see Windows host tools. Install a native copy inside WSL (with a WSL-native npm, not one under /mnt) using: npm i -g harness-mgr`,
    harness: null,
    path: execPath,
    sizeBytes: 0,
    actions: [],
  };
}

/**
 * Detect whether `targetPath` lies inside a known cloud-synced directory
 * (OneDrive, Dropbox, iCloud Drive / Mobile Documents/com~apple~CloudDocs, Google Drive).
 *
 * @param {string | null | undefined} targetPath
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ provider: string, matchedSegment: string, path: string } | null}
 */
export function detectCloudSyncProvider(targetPath, opts = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const env = opts.env && typeof opts.env === 'object' ? opts.env : null;

  const candidates = [targetPath.trim()];
  const real = realpathSafe(targetPath.trim());
  if (real && real !== candidates[0]) {
    candidates.push(real);
  }

  for (const candidate of candidates) {
    if (env) {
      for (const envKey of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
        const envVal = env[envKey];
        if (typeof envVal === 'string' && envVal.trim()) {
          const pathMod = isWin ? path.win32 : path.posix;
          if (pathMod.isAbsolute(envVal.trim()) && isPathInsideDir(candidate, envVal.trim(), platform)) {
            return { provider: 'OneDrive', matchedSegment: envVal.trim(), path: candidate };
          }
        }
      }
    }

    const slashNorm = candidate.replace(/\\/g, '/');
    if (/(?:^|\/)Mobile Documents\/com~apple~CloudDocs(?:\/|$)/i.test(slashNorm)) {
      return {
        provider: 'iCloud Drive',
        matchedSegment: 'Mobile Documents/com~apple~CloudDocs',
        path: candidate,
      };
    }

    const segments = slashNorm.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const lower = seg.toLowerCase();
      const prevLower = i > 0 ? segments[i - 1].toLowerCase() : '';

      if (
        lower === 'onedrive' ||
        lower.startsWith('onedrive - ') ||
        (prevLower === 'cloudstorage' && lower.startsWith('onedrive-'))
      ) {
        return { provider: 'OneDrive', matchedSegment: seg, path: candidate };
      }
      if (lower === 'dropbox' || lower.startsWith('dropbox (')) {
        return { provider: 'Dropbox', matchedSegment: seg, path: candidate };
      }
      if (lower === 'icloud drive' || lower === 'iclouddrive') {
        return { provider: 'iCloud Drive', matchedSegment: seg, path: candidate };
      }
      if (
        lower === 'google drive' ||
        lower === 'googledrive' ||
        (prevLower === 'cloudstorage' && lower.startsWith('googledrive-'))
      ) {
        return { provider: 'Google Drive', matchedSegment: seg, path: candidate };
      }
    }
  }

  return null;
}

/**
 * Scan PATH for all `hm` / `harness-mgr` executables, deduplicate same-target shims,
 * detect shadowed installs with copy-pasteable cleanup commands, and flag cloud-synced
 * git checkouts of the active `hm` install.
 *
 * Pure filesystem inspection — zero subprocess spawns and never mutates or deletes files.
 */
export function checkHmInstallHygiene(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const wsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const env = opts.env || process.env;
  const rawPath =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(env.PATH || env.Path || '');

  // Not trimmed: on POSIX `repo` and `repo ` are different directories.
  const scanCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : process.cwd();

  // WSL: a Windows `/mnt/<drive>` interop dir is the Windows-hosted install, not a native one.
  const isInterop = (dir) => !isWin && isWslInteropDir(path.posix.resolve(scanCwd, dir), { isWsl: wsl });

  let validDirs;
  if (Array.isArray(opts.validDirs)) {
    validDirs = opts.validDirs
      .filter((d) => typeof d === 'string' && d.length > 0 && !isInterop(d))
      .map((d) => (isWin && isWslUncPath(d) ? d : path.resolve(scanCwd, d)));
  } else {
    const rawParts = rawPath ? rawPath.split(delimiter) : [];
    const seenDirs = new Set();
    validDirs = [];
    for (const part of rawParts) {
      // Only strip quotes/whitespace on Windows; POSIX PATH entries are literal (trailing spaces are significant).
      const cleaned = isWin ? part.trim().replace(/^"|"$/g, '') : part;
      // On POSIX, an empty PATH entry refers to the current working directory.
      const dir = cleaned || (!isWin ? scanCwd : '');
      if (!dir) continue;
      if (isWin && isWslUncPath(dir)) continue;
      if (isInterop(dir)) continue;
      const absDir = path.resolve(scanCwd, dir);
      const key = normalizePathKey(absDir, isWin);
      if (!key || seenDirs.has(key)) continue;
      seenDirs.add(key);
      const st = statSafe(absDir);
      if (st && st.isDirectory()) {
        validDirs.push(absDir);
      }
    }
  }

  const winExts = isWin ? getWinPathExts(opts.pathExt ?? env.PATHEXT) : [''];
  const exts = isWin ? [...winExts, ''] : [''];

  const installs = [];
  const byTarget = new Map();
  /** @type {Map<string, any[]>} */
  const targetsByCommand = new Map([
    ['hm', []],
    ['harness-mgr', []],
  ]);
  let hasPs1CmdShellAmbiguity = false;

  for (const dir of validDirs) {
    if (!dir || (isWin && isWslUncPath(dir))) continue;
    for (const cmdName of HM_PATH_COMMANDS) {
      let dirCmdTargetKey = null;
      let dirPs1TargetKey = null;
      for (const ext of exts) {
        const candidate = path.join(dir, cmdName + ext);
        if (!isExecutableFilePure(candidate, isWin)) continue;

        const info = inspectHmExecutableOnPath(candidate, dir, cmdName, isWin);
        if (isWin && ext === '.cmd') dirCmdTargetKey = info.targetKey;
        if (isWin && ext === '.ps1') dirPs1TargetKey = info.targetKey;
        const existing = byTarget.get(info.targetKey);

        // On Windows, extensionless POSIX shims (e.g. npm's sh script) are not directly executable by
        // cmd.exe or PowerShell; merge them into their matching target for deduplication, but do not
        // let a standalone extensionless file win Windows PATH precedence over real .cmd/.exe/.ps1 shims.
        if (isWin && ext === '') {
          if (existing) {
            if (!existing.shims.includes(candidate)) {
              existing.shims.push(candidate);
            }
            if (!existing.commands.includes(cmdName)) {
              existing.commands.push(cmdName);
            }
          }
          continue;
        }

        if (existing) {
          if (!existing.shims.includes(candidate)) {
            existing.shims.push(candidate);
          }
          if (!existing.commands.includes(cmdName)) {
            existing.commands.push(cmdName);
          }
          if (info.ownedShimFiles.length === 0) {
            existing.hasUnownedLauncher = true;
          } else {
            for (const owned of info.ownedShimFiles) {
              if (!existing.ownedShimFiles.includes(owned)) {
                existing.ownedShimFiles.push(owned);
              }
            }
          }
          const cmdList = targetsByCommand.get(cmdName);
          if (cmdList && !cmdList.includes(existing)) {
            cmdList.push(existing);
          }
          continue;
        }

        const group = {
          execPath: info.execPath,
          binDir: info.binDir,
          entryPath: info.entryPath,
          installDir: info.installDir,
          installType: info.installType,
          shimKind: info.shimKind,
          pkgInfo: info.pkgInfo,
          version: info.version,
          stale: info.stale,
          isSymlink: info.isSymlink,
          hasVerifiedReleaseMarker: info.hasVerifiedReleaseMarker,
          hasUnownedLauncher: info.ownedShimFiles.length === 0,
          commands: [cmdName],
          shims: [candidate],
          ownedShimFiles: [...info.ownedShimFiles],
        };
        byTarget.set(info.targetKey, group);
        installs.push(group);
        const cmdList = targetsByCommand.get(cmdName);
        if (cmdList) {
          cmdList.push(group);
        }
      }
      if (isWin && dirCmdTargetKey && dirPs1TargetKey && dirCmdTargetKey !== dirPs1TargetKey) {
        hasPs1CmdShellAmbiguity = true;
      }
    }
  }

  // Determine shadowing independently per command name (`hm` and `harness-mgr`) without dropping conflicts
  // when one install wins `hm` while losing `harness-mgr` to an earlier alias-only directory.
  const hmTargets = targetsByCommand.get('hm') || [];
  const aliasTargets = targetsByCommand.get('harness-mgr') || [];
  const active =
    hmTargets.length > 1
      ? hmTargets[0]
      : aliasTargets.length > 1
        ? aliasTargets[0]
        : hmTargets[0] || aliasTargets[0] || null;
  const shadowedSet = new Set();
  if (hmTargets.length > 1) {
    for (const t of hmTargets.slice(1)) shadowedSet.add(t);
  }
  if (aliasTargets.length > 1) {
    for (const t of aliasTargets.slice(1)) {
      if (t !== active) shadowedSet.add(t);
    }
    if (active && aliasTargets[0] !== active) {
      shadowedSet.add(aliasTargets[0]);
    }
  }
  const shadowed = [...shadowedSet];

  const items = [];
  const cleanupCommands = [];
  const baseSafetyCtx = {
    env,
    platform,
    homeDir: opts.homeDir,
    localAppDataDir: opts.localAppDataDir,
    xdgConfigHome: opts.xdgConfigHome,
  };

  if (active && shadowed.length > 0) {
    const primaryShadow = shadowed[0];
    const activeCleanup = buildCleanupCommandsForInstall(active, 'active', {
      isWin,
      desiredBinDir: primaryShadow.binDir,
      safetyCtx: { ...baseSafetyCtx, otherInstalls: installs.filter((inst) => inst !== active) },
    });
    const shadowedCleanups = shadowed.flatMap((sh) =>
      buildCleanupCommandsForInstall(sh, 'shadowed', {
        isWin,
        desiredBinDir: active.binDir,
        safetyCtx: { ...baseSafetyCtx, otherInstalls: installs.filter((inst) => inst !== sh) },
      })
    );
    cleanupCommands.push(...activeCleanup, ...shadowedCleanups);

    const activeLabel = `${active.execPath} (${active.installType}${active.version ? `, v${active.version}` : ''}${active.stale ? ', stale' : ''})`;
    const shadowedLabels = shadowed.map(
      (sh) => `${sh.execPath} (${sh.installType}${sh.version ? `, v${sh.version}` : ''}${sh.stale ? ', stale' : ''})`
    );
    const shellNote = hasPs1CmdShellAmbiguity
      ? ' Note: same directory contains distinct .ps1 and .cmd shims (PowerShell prefers .ps1; cmd.exe prefers .cmd).'
      : '';
    const primaryCmd = cleanupCommands.find((c) => c.command) || cleanupCommands[0];
    const cmdHint = primaryCmd
      ? primaryCmd.command
        ? ` Cleanup: ${primaryCmd.command}${primaryCmd.note ? ` — ${primaryCmd.note}` : ''}`
        : primaryCmd.note
          ? ` Guidance: ${primaryCmd.note}`
          : ''
      : '';

    items.push({
      key: 'hm-shadowed:path',
      kind: 'hm-shadowed',
      severity: 'warn',
      title: `Multiple hm installs on PATH (${shadowed.length + 1} distinct targets)`,
      subtitle: `${active.installType} shadows ${shadowed.map((s) => s.installType).join(', ')}`,
      detail: `Active: ${activeLabel}. Shadowed: ${shadowedLabels.join('; ')}.${shellNote}${cmdHint}`,
      harness: null,
      path: active.execPath,
      sizeBytes: 0,
      activeInstall: active,
      shadowedInstalls: shadowed,
      allInstalls: [active, ...shadowed],
      installs: [active, ...shadowed],
      platform,
      hmSafetyContext: {
        platform,
        homeDir: opts.homeDir ?? null,
        localAppDataDir: opts.localAppDataDir ?? null,
        xdgConfigHome: opts.xdgConfigHome ?? null,
        hmConfigDir:
          typeof env?.HM_CONFIG_DIR === 'string' && env.HM_CONFIG_DIR.trim() ? env.HM_CONFIG_DIR.trim() : null,
      },
      shellPrecedenceNote: shellNote ? shellNote.trim() : null,
      cleanupCommands,
      actions: [],
    });
  }

  // Cloud-synced git checkout check for the active hm install
  let cloudSync = null;
  let gitCheckDir = null;
  if (active) {
    if (active.installType === 'git' && active.installDir) {
      gitCheckDir = active.installDir;
    }
  } else if (typeof opts.hmInstallDir === 'string' && opts.hmInstallDir.trim()) {
    const modeInfo = detectInstallModeNonblocking(opts.hmInstallDir.trim(), isWin);
    if (modeInfo.mode === 'git') {
      gitCheckDir = modeInfo.installDir;
    }
  } else if (opts.pathEnv === undefined && opts.hmInstallDir === undefined && opts.allowRepoRootFallback !== false) {
    const repoRoot = getRepoRoot();
    const modeInfo = detectInstallModeNonblocking(repoRoot, isWin);
    if (modeInfo.mode === 'git') {
      gitCheckDir = modeInfo.installDir;
    }
  }

  if (gitCheckDir) {
    const detected = detectCloudSyncProvider(gitCheckDir, { platform, env });
    if (detected) {
      cloudSync = {
        provider: detected.provider,
        matchedSegment: detected.matchedSegment,
        path: gitCheckDir,
      };
      const suggestedDir = '~/src/harness-mgr';
      items.push({
        key: 'hm-cloud-git:active',
        kind: 'hm-cloud-git',
        severity: 'warn',
        title: `Active hm git checkout is inside ${detected.provider}`,
        subtitle: detected.provider,
        detail: `Active hm git checkout (${gitCheckDir}) is inside ${detected.provider}. Cloud sync locks .git/worktrees and .git/objects, causing update failures and repo corruption. Move the clone outside sync folders (e.g. ${suggestedDir}) or install via npm (npm i -g harness-mgr) or a release archive.`,
        harness: null,
        path: gitCheckDir,
        sizeBytes: 0,
        cloudProvider: detected.provider,
        installDir: gitCheckDir,
        suggestedDir,
        actions: [],
      });
    }
  }

  const argv1 = opts.argv1 !== undefined ? opts.argv1 : opts.allowRepoRootFallback ? process.argv[1] : null;
  const interopItem = isWin ? null : detectWslInteropHm(argv1, { isWsl: wsl, installs });
  if (interopItem) items.push(interopItem);

  return {
    active,
    shadowed,
    installs,
    isShadowed: shadowed.length > 0,
    cleanupCommands,
    cloudSync,
    items,
  };
}
