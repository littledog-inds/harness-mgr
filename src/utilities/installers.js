import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { collectExcludedCheckoutDirs } from '../mux/detect.js';
import { getWinPathExts } from '../fs-safe.js';
import { resolveRegistryInstallAction, validateInstallAction } from '../registry.js';
import { isSafeCmdName } from '../utility-version-helpers.js';
import {
  CTRL_CHAR_RE,
  HOME,
  buildSafeProbeEnv,
  buildWellKnownUserBinDirs,
  computeExcludedCheckoutRoots,
  findCommandInDirs,
  getEnvCaseInsensitive,
  isDirSafeForProbe,
  isExecutableFile,
  isExecutableInsideExcludedRoots,
  isUncPath,
  isWindowsMountInWsl,
  normalizeCrossPlatformPath,
  parseSafePathDirs,
} from './paths.js';

export function cloneInstallAction(act) {
  if (!act || typeof act !== 'object' || typeof act.cmd !== 'string' || !act.cmd.trim()) return null;
  const cmd = act.cmd.trim();
  const args = Array.isArray(act.args) ? act.args.map((a) => String(a)) : [];
  const label = typeof act.label === 'string' && act.label.trim() ? act.label.trim() : `${cmd} ${args.join(' ')}`.trim();
  return { cmd, args, label };
}

/**
 * Resolve a validated, platform-appropriate standalone install action for a utility catalog/item object.
 */
export function resolveStandaloneUtilityInstallAction(item, opts = {}) {
  if (!item || typeof item !== 'object') return null;
  const sanitizedEntry = {
    installWin: validateInstallAction(item.installWin),
    installMac: validateInstallAction(item.installMac),
    installUnix: validateInstallAction(item.installUnix),
    installLinux: validateInstallAction(item.installLinux),
    install: validateInstallAction(item.install),
  };
  const chosen = resolveRegistryInstallAction(sanitizedEntry, 'utility', opts);
  if (!chosen || !chosen.cmd) return null;
  return cloneInstallAction(chosen);
}

const RUNNABLE_WIN_INSTALLER_EXTS = new Set(['.exe', '.cmd', '.bat', '.com']);

function getSafeWinInstallerExts(pathExtRaw) {
  const out = [];
  const seen = new Set();
  for (const ext of getWinPathExts(pathExtRaw ?? '.EXE;.CMD;.BAT;.PS1')) {
    if (!RUNNABLE_WIN_INSTALLER_EXTS.has(ext) || seen.has(ext)) continue;
    seen.add(ext);
    out.push(ext);
  }
  for (const fallback of ['.exe', '.cmd', '.bat', '.com']) {
    if (!seen.has(fallback)) {
      seen.add(fallback);
      out.push(fallback);
    }
  }
  return out;
}

function chooseTrustedNonCheckoutCwd(homeDir, excludedRoots, { tmpDir = os.tmpdir(), fsOps = fs } = {}) {
  for (const cand of [homeDir, tmpDir]) {
    if (typeof cand !== 'string' || !cand.trim()) continue;
    try {
      const abs = path.resolve(cand);
      if (!fsOps.statSync(abs).isDirectory()) continue;
      if (isDirSafeForProbe(abs, excludedRoots)) return abs;
    } catch {
      // Candidate directory missing or inaccessible: try next fallback.
    }
  }
  return null;
}

/**
 * Resolve an installer executable (e.g. `cargo`, `npm`, `winget`, `brew`, `go`, `uv`) strictly outside
 * the current working directory and git checkout root, and return both a checkout-filtered `env` and
 * a trusted non-checkout `cwd` so child shebangs (e.g. `#!/usr/bin/env node`) cannot be hijacked.
 */
export function resolveStandaloneInstallerCommand(cmd, opts = {}) {
  if (typeof cmd !== 'string' || !cmd.trim() || CTRL_CHAR_RE.test(cmd)) {
    return { ok: false, blockedCheckout: false, error: 'Invalid standalone installer command.' };
  }
  const installerCmd = path.isAbsolute(cmd) ? cmd : cmd.trim();
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const fsOps = opts.fs && typeof opts.fs === 'object' ? opts.fs : fs;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const hasExplicitHome = typeof opts.homeDir === 'string' && Boolean(opts.homeDir.trim());
  const homeDir = hasExplicitHome
    ? opts.homeDir
    : String(getEnvCaseInsensitive(envObj, 'HOME') || getEnvCaseInsensitive(envObj, 'USERPROFILE') || HOME);
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : process.cwd();
  const excludedRoots = collectExcludedCheckoutDirs({ ...opts, cwd }, fs, IS_WIN);
  const rawPathEnv =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(getEnvCaseInsensitive(envObj, 'PATH') || '');
  const { dirs: allPathDirs, safeProbeDirs } = parseSafePathDirs(rawPathEnv, {
    cwd,
    homeDir,
    allowCwdPath: false,
    isWin,
  });
  const tmpDir = typeof opts.tmpDir === 'string' && opts.tmpDir.trim() ? opts.tmpDir : os.tmpdir();
  const safeCwd = chooseTrustedNonCheckoutCwd(homeDir, excludedRoots, { tmpDir, fsOps });
  if (!safeCwd) {
    return {
      ok: false,
      blockedCheckout: true,
      error: 'Refused to run installer: no safe working directory outside the current checkout.',
    };
  }
  const buildExecEnv = (resolvedExePath) => {
    const exeDir = path.dirname(resolvedExePath);
    // `safeProbeDirs` is only filtered against `cwd`: re-filter against EVERY excluded root (including the
    // active checkout `processCwd`) so a child shebang (`#!/usr/bin/env node`) cannot pick up a checkout binary.
    const dirs = safeProbeDirs.filter((d) => isDirSafeForProbe(d, excludedRoots));
    const seen = new Set(dirs.map((d) => normalizeFsPath(d)));
    if (exeDir && isDirSafeForProbe(exeDir, excludedRoots)) {
      const normExeDir = normalizeFsPath(exeDir);
      if (normExeDir && !seen.has(normExeDir)) dirs.push(exeDir);
    }
    return buildSafeProbeEnv(envObj, dirs, isWin);
  };

  const isExplicitPath = installerCmd.includes('/') || installerCmd.includes('\\');
  if (isExplicitPath) {
    if (isUncPath(installerCmd) || isWindowsMountInWsl(installerCmd) || !path.isAbsolute(installerCmd)) {
      return { ok: false, blockedCheckout: false, error: `Refused to launch unsafe installer path: ${installerCmd}` };
    }
    if (isExecutableInsideExcludedRoots(installerCmd, excludedRoots)) {
      return {
        ok: false,
        blockedCheckout: true,
        error: `Refused to run "${installerCmd}" from inside the current project checkout.`,
      };
    }
    if (!isExecutableFile(installerCmd, fsOps, isWin)) {
      return { ok: false, blockedCheckout: false, error: `Installer executable not found: ${installerCmd}` };
    }
    return { ok: true, path: installerCmd, env: buildExecEnv(installerCmd), cwd: safeCwd };
  }

  if (!isSafeCmdName(installerCmd)) {
    return { ok: false, blockedCheckout: false, error: `Unsafe installer command name: ${installerCmd}` };
  }

  const rawPathExt =
    opts.pathExt !== undefined
      ? opts.pathExt
      : getEnvCaseInsensitive(envObj, 'PATHEXT');
  const winExts = isWin ? getSafeWinInstallerExts(rawPathExt) : null;

  const explicitEnvAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'APPDATA') : undefined;
  const rawAppData =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : explicitEnvAppData
        ? String(explicitEnvAppData).trim()
        : hasExplicitHome
          ? isWin
            ? path.join(homeDir, 'AppData', 'Roaming')
            : null
          : getEnvCaseInsensitive(process.env, 'APPDATA') || (isWin ? path.join(homeDir, 'AppData', 'Roaming') : null);
  const explicitEnvLocalAppData = opts.env ? getEnvCaseInsensitive(opts.env, 'LOCALAPPDATA') : undefined;
  const rawLocalAppData =
    typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? opts.localAppDataDir.trim()
      : explicitEnvLocalAppData
        ? String(explicitEnvLocalAppData).trim()
        : hasExplicitHome
          ? isWin
            ? path.join(homeDir, 'AppData', 'Local')
            : null
          : getEnvCaseInsensitive(process.env, 'LOCALAPPDATA') || (isWin ? path.join(homeDir, 'AppData', 'Local') : null);

  const fallbackDirs = [
    ...buildWellKnownUserBinDirs(homeDir, rawAppData),
    ...(isWin && rawLocalAppData
      ? [
          path.join(rawLocalAppData, 'Microsoft', 'WinGet', 'Links'),
          path.join(rawLocalAppData, 'Microsoft', 'WindowsApps'),
        ]
      : []),
  ];
  const candidateSafeDirs = [];
  const seenDirs = new Set();
  for (const dir of [...safeProbeDirs, ...fallbackDirs]) {
    if (!dir || !isDirSafeForProbe(dir, excludedRoots)) continue;
    const norm = normalizeFsPath(dir);
    if (!norm || seenDirs.has(norm)) continue;
    seenDirs.add(norm);
    candidateSafeDirs.push(dir);
  }

  let blockedCheckout = false;
  // Check whether the command exists inside an excluded checkout dir on PATH or CWD so error messaging is actionable
  const excludedPathDirs = allPathDirs.filter((d) => !isDirSafeForProbe(d, excludedRoots));
  for (const dir of [...excludedPathDirs, cwd]) {
    if (!dir || isUncPath(dir)) continue;
    const hitInCheckout = findCommandInDirs([installerCmd], [dir], winExts, { fsOps, isWin });
    if (hitInCheckout && isExecutableInsideExcludedRoots(hitInCheckout.path, excludedRoots)) {
      blockedCheckout = true;
      break;
    }
  }

  for (const dir of candidateSafeDirs) {
    const hit = findCommandInDirs([installerCmd], [dir], winExts, { fsOps, isWin });
    if (!hit) continue;
    if (isExecutableInsideExcludedRoots(hit.path, excludedRoots)) {
      blockedCheckout = true;
      continue;
    }
    return { ok: true, path: hit.path, env: buildExecEnv(hit.path), cwd: safeCwd };
  }

  return {
    ok: false,
    blockedCheckout,
    error: blockedCheckout
      ? `Refused to run "${installerCmd}" from inside the current project checkout; no safe "${installerCmd}" binary was found outside it on PATH.`
      : `Could not locate "${installerCmd}" outside the current project checkout on PATH.`,
  };
}

/**
 * Resolve a Discover/prerequisite install item (e.g. `cargo`, `brew`, `winget`) for execution outside
 * the active checkout: returns a copy of the item whose `defaultInstall.cmd` is the resolved absolute
 * binary, plus the safe `cwd` and checkout-filtered child `env` to start it with.
 *
 * @param {any} item
 * @param {{ resolver?: Function, env?: Record<string, string | undefined>, platform?: string, homeDir?: string, cwd?: string, processCwd?: string }} [opts]
 * @returns {{ ok: true, item: any, env?: Record<string, string | undefined>, cwd?: string } | { ok: false, error: string, blockedCheckout: boolean }}
 */
export function resolveInstallItemOutsideCheckout(item, opts = {}) {
  const cmd = item?.defaultInstall?.cmd;
  if (typeof cmd !== 'string' || !cmd.trim()) return { ok: true, item };
  const resolver = typeof opts.resolver === 'function' ? opts.resolver : resolveStandaloneInstallerCommand;
  const activeCwd = typeof opts.processCwd === 'string' && opts.processCwd.trim() ? opts.processCwd : process.cwd();
  const resolved = resolver(cmd, {
    cwd: typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : activeCwd,
    processCwd: activeCwd,
    ...(opts.env && typeof opts.env === 'object' ? { env: opts.env } : {}),
    ...(typeof opts.platform === 'string' ? { platform: opts.platform } : {}),
    ...(typeof opts.homeDir === 'string' && opts.homeDir.trim() ? { homeDir: opts.homeDir } : {}),
  });
  if (!resolved?.ok || !resolved?.path) {
    return {
      ok: false,
      blockedCheckout: Boolean(resolved?.blockedCheckout),
      error: resolved?.error || `Refused to run "${cmd}" from inside the current project checkout.`,
    };
  }
  // An install action may configure its own working directory (a local npm prefix, for example). Keep it:
  // substituting the resolver's safe cwd would make a local install write to a different project. A
  // configured directory that is relative or inside the active checkout is refused, never replaced.
  const configuredCwd =
    typeof item.defaultInstall.cwd === 'string' && item.defaultInstall.cwd.trim() ? item.defaultInstall.cwd : null;
  if (configuredCwd) {
    const excludedRoots = computeExcludedCheckoutRoots({
      cwd: activeCwd,
      ...(typeof opts.homeDir === 'string' && opts.homeDir.trim() ? { homeDir: opts.homeDir } : {}),
    });
    // isDirSafeForProbe also checks the physical path, so a symlink or junction into the checkout is refused
    let realConfigured = null;
    try {
      realConfigured = fs.realpathSync(path.resolve(configuredCwd));
    } catch {
      // Missing or inaccessible configured cwd: treated as unsafe below.
    }
    const unsafe =
      !realConfigured ||
      !isDirSafeForProbe(configuredCwd, excludedRoots) ||
      !isDirSafeForProbe(realConfigured, excludedRoots);
    if (unsafe) {
      return {
        ok: false,
        blockedCheckout: true,
        error: `Refused to run "${cmd}" in its configured working directory (${configuredCwd}): it is missing, relative, or resolves inside the current project checkout.`,
      };
    }
    // The child starts in the checked physical directory, not in a link that can be retargeted
    return {
      ok: true,
      item: { ...item, defaultInstall: { ...item.defaultInstall, cmd: resolved.path, cwd: realConfigured } },
      ...(resolved.env ? { env: resolved.env } : {}),
      cwd: realConfigured,
    };
  }
  return {
    ok: true,
    item: { ...item, defaultInstall: { ...item.defaultInstall, cmd: resolved.path } },
    ...(resolved.env ? { env: resolved.env } : {}),
    ...(resolved.cwd ? { cwd: resolved.cwd } : {}),
  };
}

function resolveExpectedStandaloneDirs(cmdBase, { isWin, joinPath, delim, homeDir, readEnv, rawPathEnv, envObj, installAction, opts }) {
  if (cmdBase === 'cargo') {
    const cargoInstallRoot = readEnv('CARGO_INSTALL_ROOT');
    const cargoHome = readEnv('CARGO_HOME');
    if (cargoInstallRoot) return { expectedDirs: [joinPath(cargoInstallRoot, 'bin')], uncertainDestination: false };
    if (cargoHome) return { expectedDirs: [joinPath(cargoHome, 'bin')], uncertainDestination: false };
    return { expectedDirs: [joinPath(homeDir, '.cargo', 'bin')], uncertainDestination: false };
  }
  if (cmdBase === 'go') {
    const goBin = readEnv('GOBIN');
    const goPathRaw = readEnv('GOPATH');
    const firstGoPath = goPathRaw ? goPathRaw.split(delim).map((p) => p.trim()).find(Boolean) || '' : '';
    if (goBin) return { expectedDirs: [goBin], uncertainDestination: false };
    if (firstGoPath) return { expectedDirs: [joinPath(firstGoPath, 'bin')], uncertainDestination: false };
    return { expectedDirs: [joinPath(homeDir, 'go', 'bin')], uncertainDestination: false };
  }
  if (cmdBase === 'npm') {
    const npmPrefix = readEnv('NPM_CONFIG_PREFIX');
    if (npmPrefix) {
      return { expectedDirs: isWin ? [npmPrefix] : [joinPath(npmPrefix, 'bin')], uncertainDestination: false };
    }
    // Without an explicit NPM_CONFIG_PREFIX, npm global bin varies across nvm/fnm/volta/Homebrew/.npmrc
    return { expectedDirs: [], uncertainDestination: true };
  }
  if (cmdBase === 'brew') {
    const brewPrefix = readEnv('HOMEBREW_PREFIX');
    if (brewPrefix) return { expectedDirs: [joinPath(brewPrefix, 'bin')], uncertainDestination: false };
    if (!isWin) {
      let resolvedBrew =
        typeof opts.brewPath === 'string' && opts.brewPath.trim()
          ? opts.brewPath.trim()
          : typeof opts.resolvedInstallerPath === 'string' && opts.resolvedInstallerPath.trim()
            ? opts.resolvedInstallerPath.trim()
            : typeof installAction?.cmd === 'string' &&
                (installAction.cmd.includes('/') || installAction.cmd.includes('\\'))
              ? installAction.cmd.trim()
              : '';
      if (!resolvedBrew && (typeof opts.platform !== 'string' || opts.platform === process.platform)) {
        const probe = resolveStandaloneInstallerCommand('brew', {
          env: envObj,
          pathEnv: rawPathEnv,
          homeDir,
          fs: opts.fs,
        });
        if (probe.ok && probe.path) resolvedBrew = probe.path;
      }
      const brewDir = resolvedBrew ? path.posix.dirname(resolvedBrew.replace(/\\/g, '/')) : '';
      if (brewDir && brewDir !== '.' && brewDir.startsWith('/')) {
        return { expectedDirs: [brewDir], uncertainDestination: false };
      }
    }
    return { expectedDirs: [], uncertainDestination: true };
  }
  if (cmdBase === 'uv') {
    const uvToolBin = readEnv('UV_TOOL_BIN_DIR');
    const xdgBin = readEnv('XDG_BIN_HOME');
    if (uvToolBin) return { expectedDirs: [uvToolBin], uncertainDestination: false };
    if (xdgBin) return { expectedDirs: [xdgBin], uncertainDestination: false };
    return { expectedDirs: [joinPath(homeDir, '.local', 'bin')], uncertainDestination: false };
  }
  // WinGet installers may write to WinGet\Links, Program Files, or AppData\Local\Programs;
  // unknown package managers likewise have no single guaranteed destination bin directory.
  return { expectedDirs: [], uncertainDestination: true };
}

/**
 * Determine whether a utility's current (e.g. bundled) directory precedes the expected standalone
 * install directory on `PATH`, honoring package-manager env overrides and never recommending deletion
 * of managed/bundled binaries.
 */
export function checkBundledPathPrecedence(activeDir, installAction, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const delim = isWin ? ';' : ':';
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const readEnv = (key) => {
    const raw = getEnvCaseInsensitive(envObj, key);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  };

  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : readEnv('HOME') || readEnv('USERPROFILE') || HOME;
  const rawPathEnv =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : readEnv('PATH');

  const cmdBase = typeof installAction?.cmd === 'string'
    ? path.basename(installAction.cmd).replace(/\.(?:exe|cmd|bat)$/i, '').toLowerCase()
    : '';
  const { expectedDirs, uncertainDestination } = resolveExpectedStandaloneDirs(cmdBase, {
    isWin,
    joinPath,
    delim,
    homeDir,
    readEnv,
    rawPathEnv,
    envObj,
    installAction,
    opts,
  });

  const pathEntries = rawPathEnv
    .split(delim)
    .map((p) => p.replace(/^"|"$/g, '').trim())
    .filter(Boolean);
  const normPathEntries = pathEntries.map((p) => normalizeCrossPlatformPath(p, isWin));
  const normActiveDir = activeDir ? normalizeCrossPlatformPath(activeDir, isWin) : '';
  const activeIdx = normActiveDir ? normPathEntries.indexOf(normActiveDir) : -1;

  const harnessLabel = typeof opts.bundledByHarnessName === 'string' && opts.bundledByHarnessName.trim()
    ? opts.bundledByHarnessName.trim()
    : null;

  if (uncertainDestination || expectedDirs.length === 0) {
    return {
      bundledPrecedesStandalone: false,
      overwritesActiveCopy: false,
      uncertainDestination: true,
      activeDir: activeDir || null,
      standaloneDir: null,
      note: activeIdx >= 0 && activeDir
        ? `Installs a standalone copy via ${installAction?.label || 'package manager'}. Because ${activeDir} is on PATH, if the ${harnessLabel ? 'bundled' : 'current'} copy still runs afterward, reorder PATH or invoke the standalone binary by its full path.`
        : harnessLabel
          ? `Installs a standalone copy managed independently of ${harnessLabel}.`
          : `Installs a standalone copy via ${installAction?.label || 'package manager'}.`,
    };
  }

  let standaloneIdx = -1;
  let matchedStandaloneDir = expectedDirs[0] || null;
  for (const cand of expectedDirs) {
    const normCand = normalizeCrossPlatformPath(cand, isWin);
    if (!normCand) continue;
    const idx = normPathEntries.indexOf(normCand);
    if (idx >= 0 && (standaloneIdx === -1 || idx < standaloneIdx)) {
      standaloneIdx = idx;
      matchedStandaloneDir = pathEntries[idx];
    }
  }

  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  const canonicalizeDir = (dir) => {
    if (!dir) return '';
    let resolved = dir;
    if (realpathFn) {
      try {
        const real = realpathFn(dir);
        if (typeof real === 'string' && real) resolved = real;
      } catch {
        // Non-existent or virtual directory: compare normalized lexical path.
      }
    }
    return normalizeCrossPlatformPath(resolved, isWin);
  };
  const normStandaloneDir = matchedStandaloneDir ? normalizeCrossPlatformPath(matchedStandaloneDir, isWin) : '';
  const canonActiveDir = canonicalizeDir(activeDir);
  const canonStandaloneDir = canonicalizeDir(matchedStandaloneDir);
  const overwritesActiveCopy = Boolean(
    activeDir &&
      matchedStandaloneDir &&
      ((normActiveDir && normStandaloneDir && normActiveDir === normStandaloneDir) ||
        (canonActiveDir && canonStandaloneDir && canonActiveDir === canonStandaloneDir))
  );

  if (overwritesActiveCopy) {
    return {
      bundledPrecedesStandalone: false,
      overwritesActiveCopy: true,
      uncertainDestination: false,
      activeDir: activeDir || null,
      standaloneDir: matchedStandaloneDir,
      note: `Note: this installs into ${matchedStandaloneDir}, replacing your current copy in place.`,
    };
  }

  if (activeIdx >= 0 && standaloneIdx >= 0 && activeIdx < standaloneIdx) {
    return {
      bundledPrecedesStandalone: true,
      overwritesActiveCopy: false,
      uncertainDestination: false,
      activeDir: activeDir || null,
      standaloneDir: matchedStandaloneDir,
      note: `Note: ${activeDir} precedes ${matchedStandaloneDir} on PATH — reorder PATH or invoke the standalone binary by its full path so it runs first.`,
    };
  }
  if (activeIdx >= 0 && standaloneIdx === -1 && matchedStandaloneDir) {
    return {
      bundledPrecedesStandalone: true,
      overwritesActiveCopy: false,
      uncertainDestination: false,
      activeDir: activeDir || null,
      standaloneDir: matchedStandaloneDir,
      note: `Note: ${activeDir} is on PATH and ${matchedStandaloneDir} is not ahead of it — add ${matchedStandaloneDir} ahead on PATH or invoke the standalone binary by its full path after installing.`,
    };
  }
  return {
    bundledPrecedesStandalone: false,
    overwritesActiveCopy: false,
    uncertainDestination: false,
    activeDir: activeDir || null,
    standaloneDir: matchedStandaloneDir,
    note: harnessLabel
      ? `Installs a standalone copy managed independently of ${harnessLabel}.`
      : `Installs a standalone copy via ${installAction?.label || 'package manager'}.`,
  };
}
