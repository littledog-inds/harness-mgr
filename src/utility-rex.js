// @ts-check
// Superlogical Rex Server utility (`util-rex-server`) detection, version probing (`rex version`),
// Perl `(R)?ex` disambiguation, sandbox containment, uninstall identity checks, and arch metadata (#1018).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WSL } from './platform.js';
import { isWslInteropDir } from './inventory-cache.js';
import { isOfflineMode } from './net.js';
import { createSandboxScopedFs, isUncPathEntry, parseEffectiveWinPathExts, resolveRexSandboxRoot } from './rex-sandbox.js';
import {
  REX_DOCS_URL,
  collectDesktopArchWarnings,
  detectSuperlogicalRexCompanion,
  detectSuperlogicalRexCompanionAsync,
  probeWindowsRexCompanionVersion,
  probeWindowsRexCompanionVersionAsync,
} from './desktop-rex.js';
import { readPeVersion } from './pe-version.js';

export const REX_SERVER_UTILITY_ID = 'util-rex-server';

function joinWin(base, ...parts) {
  const s = String(base || '');
  return s.includes('\\') || /^[A-Za-z]:/.test(s) ? path.win32.join(s, ...parts) : path.join(s, ...parts);
}

function getEnvCI(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

/**
 * Canonical companion descriptor shared between `superlogical-rex` and `util-rex-server`.
 *
 * @param {{ programFiles?: string, localAppData?: string, home?: string }} [opts]
 */
export function buildRexServerCompanionSpec(opts = {}) {
  const home = opts.home || os.homedir();
  const programFiles = opts.programFiles || process.env.ProgramFiles || 'C:\\Program Files';
  const localAppData = opts.localAppData || process.env.LOCALAPPDATA || path.join(home, 'AppData', 'Local');
  return {
    id: 'rex-server',
    name: 'rex-server',
    winPaths: [
      joinWin(programFiles, 'Superlogical', 'Rex', 'rex-server.exe'),
      joinWin(programFiles, 'Superlogical', 'Rex', 'bin', 'rex-server.exe'),
      joinWin(localAppData, 'Superlogical', 'Rex', 'rex-server.exe'),
      joinWin(localAppData, 'Superlogical', 'Rex', 'bin', 'rex-server.exe'),
      joinWin(localAppData, 'Programs', 'Superlogical', 'Rex', 'rex-server.exe'),
      joinWin(localAppData, 'Programs', 'Superlogical', 'Rex', 'bin', 'rex-server.exe'),
    ].filter((p) => !isUncPathEntry(p)),
    homeRelPaths: ['.local/bin/rex-server'],
    posixPaths: ['/usr/local/bin/rex-server'],
  };
}

function normPathKey(p, isWin) {
  const s = String(p || '').trim();
  if (!s) return '';
  return isWin
    ? s.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase()
    : s.replace(/\\/g, '/').replace(/\/+$/, '') || '/';
}

function parseLocalPathDirs(pathEnv, isWin, cwd, isWsl = false) {
  if (typeof pathEnv !== 'string' || !pathEnv) return [];
  if (isWin) {
    return pathEnv
      .split(';')
      .map((d) => d.trim().replace(/^"|"$/g, ''))
      .filter((d) => d && !isUncPathEntry(d));
  }
  const effectiveCwd = typeof cwd === 'string' && cwd.trim() ? cwd.trim() : process.cwd();
  return pathEnv
    .split(':')
    .map((seg) => (seg === '' || seg === '.' ? effectiveCwd : seg))
    .filter((d) => d && !isUncPathEntry(d) && (!isWsl || !isWslInteropDir(d, { isWsl: true })));
}

function isRunnableCandidate(filePath, isWin, fsOps) {
  if (typeof filePath !== 'string' || !filePath.trim() || isUncPathEntry(filePath)) return false;
  try {
    if (!fsOps.existsSync(filePath)) return false;
    const st = fsOps.statSync(filePath);
    if (!st.isFile()) return false;
    if (!isWin && typeof st.mode === 'number' && (st.mode & 0o111) === 0) return false;
    return true;
  } catch {
    return false;
  }
}

function canonicalKey(filePath, isWin, fsOps) {
  if (typeof fsOps?.realpathSync === 'function') {
    try { return normPathKey(String(fsOps.realpathSync(filePath)), isWin); } catch { /* fallback to raw path */ }
  }
  return normPathKey(filePath, isWin);
}

/**
 * Determine whether invoking the bare command (`rex` or `rex-server`) via PATH resolves FIRST
 * to `activePath`: skips UNC shares, honors Windows `PATHEXT` precedence (`rex.cmd` vs `rex.exe`),
 * and returns `false` when an earlier Perl `/usr/bin/rex` or wrapper shadows the detected server.
 */
function isRexPathOnPath(activePath, pathEnv, isWin, fsOps, pathExt, cwd, isWsl = false) {
  const dirs = parseLocalPathDirs(pathEnv, isWin, cwd, isWsl);
  if (!activePath || dirs.length === 0) return false;
  const baseName = isWin
    ? path.win32.basename(activePath.replace(/\//g, '\\'))
    : path.posix.basename(activePath.replace(/\\/g, '/'));
  const targetKey = canonicalKey(activePath, isWin, fsOps);
  if (isWin) {
    const stem = baseName.replace(/\.(?:exe|cmd|bat|ps1|com)$/i, '');
    const exts = parseEffectiveWinPathExts(pathExt);
    for (const d of dirs) {
      for (const ext of exts) {
        const candidate = joinWin(d, `${stem}${ext}`);
        if (!isRunnableCandidate(candidate, true, fsOps)) continue;
        return canonicalKey(candidate, true, fsOps) === targetKey;
      }
    }
    return false;
  }
  for (const d of dirs) {
    const candidate = path.posix.join(d.replace(/\\/g, '/'), baseName);
    if (!isRunnableCandidate(candidate, false, fsOps)) continue;
    return canonicalKey(candidate, false, fsOps) === targetKey;
  }
  return false;
}

function classifyRexWindowsSource(activePath, inPath) {
  const low = String(activePath || '').replace(/\//g, '\\').toLowerCase();
  if (low.includes('\\winget\\packages\\superlogical.rexserver')) return 'winget';
  if (low.includes('\\superlogical\\rex\\')) return 'bundled (Superlogical Rex)';
  if (low.includes('\\rex server\\')) return 'standalone';
  return inPath ? 'PATH' : 'standalone';
}

/**
 * Build normalized options for Rex server utility scanning from `scanInstalledUtilities` opts & context.
 *
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} scanCtx
 * @param {{ probeVersions: boolean, isOffline: boolean }} flags
 */
export function buildRexUtilityScanCtx(opts, scanCtx, { probeVersions, isOffline }) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : platform === 'linux' ? IS_WSL : false;
  const envObj = scanCtx?.envObj || opts.env || process.env;
  const pathEnv = opts.pathEnv !== undefined ? String(opts.pathEnv ?? '') : String(getEnvCI(envObj, 'PATH') ?? '');
  const pathExt = opts.pathExt !== undefined ? opts.pathExt : getEnvCI(envObj, 'PATHEXT');
  const programFiles = opts.programFiles || getEnvCI(envObj, 'ProgramFiles') || undefined;
  const localAppData = opts.localAppData || opts.localAppDataDir || scanCtx?.rawLocalAppData || getEnvCI(envObj, 'LOCALAPPDATA') || undefined;
  const sandboxRoot = resolveRexSandboxRoot({ sandboxRoot: opts.sandboxRoot, env: envObj, fs: opts.fs });
  const baseFs = opts.fs || fs;
  const scopedFs = sandboxRoot ? createSandboxScopedFs(baseFs, sandboxRoot, platform === 'win32') : opts.fs;
  const noExec = opts.noExec === true || opts.cacheOnly === true || Boolean(sandboxRoot) || isOffline || !probeVersions;
  const explicitHome =
    (typeof scanCtx?.homeDir === 'string' && scanCtx.homeDir.trim()) ||
    (typeof opts.homeDir === 'string' && opts.homeDir.trim()) ||
    '';
  const envHome = opts.env ? String(getEnvCI(envObj, 'HOME') || getEnvCI(envObj, 'USERPROFILE') || '').trim() : '';
  const homeDir = explicitHome || envHome || os.homedir();
  return {
    platform,
    isWsl,
    homeDir,
    programFiles,
    localAppData,
    pathEnv,
    pathExt,
    env: scanCtx?.safeProbeEnv || (opts.env && typeof opts.env === 'object' ? opts.env : undefined),
    excludedRoots: Array.isArray(scanCtx?.excludedRoots) ? scanCtx.excludedRoots : undefined,
    sandboxRoot,
    fs: scopedFs,
    hostArch: opts.hostArch,
    readPeArch: opts.readPeArch,
    readPeVersion: opts.readPeVersion,
    readElfArch: opts.readElfArch,
    readMachOArch: opts.readMachOArch,
    linuxX64EmulationSupported: opts.linuxX64EmulationSupported,
    cwd: opts.cwd,
    signal: opts.signal,
    spawnSync: opts.spawnSync,
    probeVersions,
    noExec,
  };
}

function buildRexDetectOpts(ctx) {
  return {
    platform: ctx.platform,
    isWsl: ctx.isWsl,
    home: ctx.homeDir,
    programFiles: ctx.programFiles,
    localAppData: ctx.localAppData,
    pathEnv: ctx.pathEnv,
    pathExt: ctx.pathExt,
    env: ctx.env,
    excludedRoots: ctx.excludedRoots,
    sandboxRoot: ctx.sandboxRoot,
    fs: ctx.fs,
    hostArch: ctx.hostArch,
    readPeArch: ctx.readPeArch,
    readElfArch: ctx.readElfArch,
    readMachOArch: ctx.readMachOArch,
    linuxX64EmulationSupported: ctx.linuxX64EmulationSupported,
    cwd: ctx.cwd,
    signal: ctx.signal,
    spawnSync: ctx.spawnSync,
    noExec: ctx.noExec,
  };
}

function formatRexUtilityDetection(comp, version, ctx) {
  if (!comp?.installed || !comp.path) {
    return { installed: false, activePath: null, activeDir: null, inPath: false, version: null, sourceOverride: null, comp: null };
  }
  const isWin = ctx.platform === 'win32';
  const fsOps = ctx.fs || fs;
  const activePath = comp.path;
  const activeDir = isWin
    ? path.win32.dirname(activePath.replace(/\//g, '\\'))
    : path.posix.dirname(activePath.replace(/\\/g, '/'));
  const inPath = isRexPathOnPath(activePath, ctx.pathEnv, isWin, fsOps, ctx.pathExt, ctx.cwd, ctx.isWsl);
  const sourceOverride = isWin ? classifyRexWindowsSource(activePath, inPath) : null;
  return { installed: true, activePath, activeDir, inPath, version: version || comp.version || null, sourceOverride, comp };
}

function readWindowsUtilityPeVersion(comp, ctx, rexOpts) {
  if (!comp?.installed || !comp.path || ctx.platform !== 'win32' || isUncPathEntry(comp.path)) return null;
  const readPeVer = typeof ctx.readPeVersion === 'function' ? ctx.readPeVersion : readPeVersion;
  try {
    return readPeVer(comp.path, { fs: rexOpts.fs }) || null;
  } catch {
    return null;
  }
}

/**
 * Synchronously detect `util-rex-server` using the hardened Rex detector.
 *
 * @param {Record<string, any>} ctx
 */
export function detectRexServerUtilitySync(ctx) {
  const rexOpts = buildRexDetectOpts(ctx);
  const spec = buildRexServerCompanionSpec(rexOpts);
  const comp = detectSuperlogicalRexCompanion(spec, null, rexOpts);
  let version = comp?.version || readWindowsUtilityPeVersion(comp, ctx, rexOpts);
  if (comp?.installed && ctx.platform === 'win32' && !version && ctx.probeVersions && !ctx.noExec) {
    version = probeWindowsRexCompanionVersion(comp, rexOpts);
  }
  return formatRexUtilityDetection(comp, version, ctx);
}

/**
 * Asynchronously detect `util-rex-server` using the abort-aware hardened Rex detector.
 *
 * @param {Record<string, any>} ctx
 */
export async function detectRexServerUtilityAsync(ctx) {
  const rexOpts = buildRexDetectOpts(ctx);
  const spec = buildRexServerCompanionSpec(rexOpts);
  const comp = await detectSuperlogicalRexCompanionAsync(spec, null, rexOpts);
  let version = comp?.version || readWindowsUtilityPeVersion(comp, ctx, rexOpts);
  if (comp?.installed && ctx.platform === 'win32' && !version && ctx.probeVersions && !ctx.noExec && !ctx.signal?.aborted) {
    version = await probeWindowsRexCompanionVersionAsync(comp, rexOpts);
  }
  return formatRexUtilityDetection(comp, version, ctx);
}

/**
 * Attach arch, remediation, and docs metadata from a Rex server detection onto a utility scan row.
 *
 * @param {Record<string, any>} row
 * @param {any} detection
 * @param {any} catalogEntry
 */
export function applyRexUtilityMetadata(row, detection, catalogEntry) {
  row.docsUrl = catalogEntry?.docsUrl || REX_DOCS_URL;
  const comp = detection?.comp;
  if (!comp) return row;
  row.arch = comp.arch || null;
  row.hostArch = comp.hostArch || null;
  row.archStatus = comp.archStatus || null;
  row.archMismatch = Boolean(comp.archMismatch);
  row.archLabel = comp.archLabel || null;
  if (comp.archNote) row.archNote = comp.archNote;
  if (comp.remediation) row.remediation = comp.remediation;
  if (Array.isArray(comp.remediationSteps) && comp.remediationSteps.length > 0) {
    row.remediationSteps = [...comp.remediationSteps];
  }
  if (comp.shadowedNativePath) row.shadowedNativePath = comp.shadowedNativePath;
  return row;
}

/**
 * Synchronous Rex Server detection helper for `scanInstalledUtilitiesWithContext`.
 *
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} scanCtx
 * @param {{ probeVersions: boolean }} params
 */
export function resolveRexUtilitySyncHit(opts, scanCtx, { probeVersions }) {
  if (opts._deferRexProbe) return { rexDet: null, hit: null, inPath: false };
  const isOffline = isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline });
  const rexDet = detectRexServerUtilitySync(buildRexUtilityScanCtx(opts, scanCtx, { probeVersions, isOffline }));
  return {
    rexDet,
    hit: rexDet?.installed ? /** @type {any} */ ({ path: rexDet.activePath, dir: rexDet.activeDir, command: 'rex' }) : null,
    inPath: Boolean(rexDet?.inPath),
  };
}

/**
 * Hydrate the `util-rex-server` row in `list` asynchronously for `scanInstalledUtilitiesAsync`,
 * preserving full OS/WinGet package ownership, update action, and update guidance parity with sync scans.
 *
 * @param {any[]} list
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} scanCtx
 * @param {Record<string, any>} deps
 */
export async function finishRexServerUtilityScanAsync(list, opts, scanCtx, deps) {
  const row = Array.isArray(list) ? list.find((u) => u && u.id === REX_SERVER_UTILITY_ID) : null;
  if (!row || opts.signal?.aborted) return;
  const isOffline =
    typeof deps.isOffline === 'boolean'
      ? deps.isOffline
      : isOfflineMode({ env: opts.env || process.env, offline: opts.offline, configOffline: opts.configOffline });
  const rexCtx = buildRexUtilityScanCtx(opts, scanCtx, {
    probeVersions: deps.probeVersions,
    isOffline,
  });
  const det = await detectRexServerUtilityAsync(rexCtx);
  if (opts.signal?.aborted) return;
  row.installed = det.installed;
  row.activePath = det.activePath;
  row.activeDir = det.activeDir;
  row.inPath = det.inPath;
  row.version = det.version;
  const catalogEntry = (deps.catalogUtilities || []).find((u) => u && u.id === REX_SERVER_UTILITY_ID) || null;
  if (det.installed) {
    const platformOpt = typeof opts.platform === 'string' ? { platform: opts.platform } : {};
    const osPkgResolver =
      deps.osPkgResolver ||
      (opts.osPkgResolver && typeof opts.osPkgResolver.resolve === 'function'
        ? opts.osPkgResolver
        : typeof deps.createOsPackageOwnerResolver === 'function'
          ? deps.createOsPackageOwnerResolver({ runner: opts.osPkgProbeRunner, probes: opts.osPkgProbes !== false && opts.cacheOnly !== true })
          : null);
    const wingetOwnerResolver = deps.wingetOwnerResolver || null;
    const classifyOpts = {
      ...platformOpt,
      homeDir: scanCtx.homeDir,
      localAppDataDir: scanCtx.rawLocalAppData,
      osPkgResolver,
      wingetOwnerResolver,
      wingetId: catalogEntry && typeof deps.extractValidatedWingetId === 'function' ? deps.extractValidatedWingetId(catalogEntry) : null,
      env: scanCtx.envObj,
      npmPkg: catalogEntry?.npmPkg || null,
    };
    row.source = det.sourceOverride || deps.classifyUtilitySource(det.activePath, det.activeDir, det.inPath, scanCtx.npmBinDir, classifyOpts);
    row.updateAction =
      catalogEntry && typeof deps.buildUtilityUpdateAction === 'function'
        ? deps.buildUtilityUpdateAction(catalogEntry, row.source, {
            ...platformOpt,
            activePath: det.activePath,
            homeDir: scanCtx.homeDir,
            appDataDir: scanCtx.rawAppData,
            localAppDataDir: scanCtx.rawLocalAppData,
            env: scanCtx.envObj,
          })
        : null;
    const pkgOwner =
      catalogEntry && typeof deps.describeUtilityPackageOwner === 'function'
        ? deps.describeUtilityPackageOwner(catalogEntry, row.source, det.activePath, { osPkgResolver })
        : { osPackageManager: null, osPackageName: null, updateGuidance: null };
    row.osPackageManager = pkgOwner.osPackageManager;
    row.osPackageName = pkgOwner.osPackageName;
    row.updateGuidance = row.updateAction ? null : pkgOwner.updateGuidance;
    row.updateWithheldReason =
      !row.updateAction && typeof deps.buildUtilityUpdateWithheldReason === 'function'
        ? deps.buildUtilityUpdateWithheldReason({
            source: row.source,
            activePath: det.activePath,
            bundledByHarnessName: null,
            inExcludedCheckout: false,
            osPackageName: pkgOwner.osPackageName,
            updateGuidance: pkgOwner.updateGuidance,
          })
        : null;
  } else {
    row.source = null;
    row.updateAction = null;
    row.updateGuidance = null;
    row.updateWithheldReason = null;
  }
  applyRexUtilityMetadata(row, det, catalogEntry);
}

/**
 * Verify an installation of `util-rex-server` for `hm install` (`src/cli/install-verify.js`)
 * using the hardened Rex detector (never selecting Perl `(R)?ex` from PATH).
 *
 * @param {any} target
 * @param {Record<string, any>} opts
 * @param {(dir: string, isWin?: boolean) => string} formatPathRemediation
 */
export async function verifyRexServerTarget(target, opts, formatPathRemediation) {
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : process.platform === 'win32';
  const platform = typeof opts.platform === 'string' ? opts.platform : isWin ? 'win32' : process.platform;
  const commands = ['rex', 'rex-server'];
  const rexCtx = buildRexUtilityScanCtx(
    {
      ...opts,
      platform,
      noExec: opts.noExec === true || opts.probeVersion === false,
    },
    { envObj: opts.env || process.env, homeDir: opts.homeDir },
    { probeVersions: opts.probeVersion !== false, isOffline: false }
  );
  const det = await detectRexServerUtilityAsync(rexCtx);
  if (!det.installed || !det.activePath) {
    return { verified: false, commands, binaryPath: null, binDir: null, onPath: false, version: null };
  }
  let version = det.version || null;
  if (!version && typeof opts.probeVersion === 'function') {
    const customVer = await opts.probeVersion(target, det.activePath, { env: opts.env, signal: opts.signal, isWin });
    if (typeof customVer === 'string' && customVer) version = customVer;
  }
  return {
    verified: true,
    commands,
    command: isWin ? path.win32.basename(det.activePath.replace(/\//g, '\\')) : path.posix.basename(det.activePath),
    binaryPath: det.activePath,
    binDir: det.activeDir,
    onPath: det.inPath,
    version,
    ...(det.inPath ? {} : { pathRemediation: formatPathRemediation(det.activeDir, isWin) }),
  };
}

/**
 * Identity-checked uninstall planner for `util-rex-server`: verifies Superlogical Rex identity
 * before planning removal so unrelated Perl `(R)?ex` (e.g. Homebrew's `rex` formula) is never uninstalled.
 *
 * @param {any} item
 * @param {Record<string, any>} opts
 * @param {{ tildify: Function, classifyUtilitySource: Function, buildUtilityUninstallAction: Function }} deps
 */
export async function planRexServerPackageUninstall(item, opts, deps) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const pathOps = platform === 'win32' ? path.win32 : path.posix;
  const envHome = opts.env ? String(getEnvCI(opts.env, 'HOME') || getEnvCI(opts.env, 'USERPROFILE') || '').trim() : '';
  const home = pathOps.resolve((typeof opts.homeDir === 'string' && opts.homeDir.trim()) || envHome || os.homedir());
  const rexCtx = buildRexUtilityScanCtx(
    { ...opts, platform, homeDir: home },
    { envObj: opts.env || process.env, homeDir: home },
    { probeVersions: opts.noExec !== true, isOffline: false }
  );
  const det = await detectRexServerUtilityAsync(rexCtx);
  if (!det.installed || !det.activePath) {
    return {
      status: 'not-found',
      command: 'rex',
      source: null,
      path: null,
      action: null,
      reason: 'no verified Superlogical Rex Server installation found',
    };
  }
  const activePath = det.activePath;
  const command = platform === 'win32'
    ? path.win32.basename(activePath.replace(/\//g, '\\'))
    : path.posix.basename(activePath);
  const shown = deps.tildify(activePath, home);
  const source = opts.classify
    ? opts.classify(activePath)
    : det.sourceOverride || deps.classifyUtilitySource(activePath, det.activeDir, det.inPath, null, { platform, npmPkg: item?.npmPkg });
  const rawAction = deps.buildUtilityUninstallAction(item, source, { activePath, ...(opts.platform ? { platform: opts.platform } : {}) });
  // Homebrew's `rex` formula is Perl `(R)?ex`, never Superlogical Rex Server — refuse automated `brew uninstall rex` (including `/opt/homebrew/bin/brew`).
  const isBrewRexUninstall = Boolean(
    rawAction &&
      path.basename(String(rawAction.cmd || '')).toLowerCase().replace(/\.exe$/, '') === 'brew' &&
      Array.isArray(rawAction.args) &&
      rawAction.args.includes('uninstall') &&
      rawAction.args.includes('rex')
  );
  const safeAction = rawAction && !isBrewRexUninstall ? rawAction : null;
  if (!safeAction) {
    return {
      status: 'manual',
      command,
      source,
      path: shown,
      action: null,
      reason: `${shown} is managed by ${source || 'an unknown owner'}; remove it with that tool`,
      _activePath: activePath,
    };
  }
  return { status: 'uninstall', command, source, path: shown, action: safeAction, reason: `runs \`${safeAction.label}\``, _activePath: activePath };
}

/**
 * Determine whether `util-rex-server` is already installed for Discover (`buildDiscoverCatalog`),
 * strictly avoiding bare PATH `rex` lookups and NEVER executing binaries during read-only/MCP discovery.
 *
 * @param {any} state
 * @param {{ platform: string, isWsl: boolean }} runtimeEnv
 * @param {{ hostProbes?: boolean, hasExplicitEnv?: boolean, inFixtures?: boolean }} [opts]
 * @returns {boolean}
 */
export function isDiscoverRexServerUtilityInstalled(state, runtimeEnv, opts = {}) {
  if (opts.inFixtures) return true;
  let sawUtilityRow = false;
  if (Array.isArray(state?.utilities)) {
    const matched = state.utilities.find((s) => s && (s.id === REX_SERVER_UTILITY_ID || s.id === 'rex-server'));
    if (matched) {
      if (matched.installed) return true;
      sawUtilityRow = true;
    }
  }
  const desktopApps = state?.desktopInfo?.installed;
  if (Array.isArray(desktopApps)) {
    const rexApp = desktopApps.find((a) => a && a.id === 'superlogical-rex');
    if (rexApp) {
      if (rexApp.headless === true) return true;
      if (Array.isArray(rexApp.companions) && rexApp.companions.some((c) => c?.id === 'rex-server' && c.installed)) {
        return true;
      }
    }
  }
  if (!sawUtilityRow && opts.hostProbes && !opts.hasExplicitEnv && !process.env.HM_SANDBOX_ROOT) {
    // Metadata-only fallback (`noExec: true`): never spawns local binaries during read-only/MCP catalog queries.
    const comp = detectSuperlogicalRexCompanion(buildRexServerCompanionSpec(), null, {
      platform: runtimeEnv.platform,
      isWsl: runtimeEnv.isWsl,
      pathEnv: process.env.PATH || '',
      noExec: true,
    });
    return Boolean(comp?.installed);
  }
  return false;
}

function normArchDedupKey(p) {
  return typeof p === 'string' && p.trim() ? p.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase() : '';
}

/**
 * Collect architecture mismatch warnings from the full installed utilities list,
 * deduplicating binaries already reported by desktop/companion architecture warnings (#1018).
 *
 * @param {any[]} utilities
 * @param {{ installed?: any[] } | null | undefined} [desktopInfo]
 */
export function collectUtilityArchWarnings(utilities, desktopInfo = null) {
  const reportedPaths = new Set();
  for (const w of collectDesktopArchWarnings(desktopInfo)) {
    const k = normArchDedupKey(w?.path);
    if (k) reportedPaths.add(k);
  }
  const seenUtilPaths = new Set();
  const out = [];
  for (const u of Array.isArray(utilities) ? utilities : []) {
    if (!u || !u.installed || !u.archMismatch) continue;
    const uPath = u.activePath || u.path || null;
    const k = normArchDedupKey(uPath);
    if (k && (reportedPaths.has(k) || seenUtilPaths.has(k))) continue;
    if (k) seenUtilPaths.add(k);
    out.push({
      utility: u,
      label: u.name || u.id,
      arch: u.arch || null,
      hostArch: u.hostArch || null,
      archStatus: u.archStatus || null,
      path: uPath,
      archNote: u.archNote || null,
      remediation: u.remediation || null,
      docsUrl: u.docsUrl || null,
    });
  }
  return out;
}

/**
 * Print architecture mismatch warnings and remediation guidance for installed utilities
 * (independent of `--no-desktop` and the 6-item utility summary cap) (#1018).
 */
export function printUtilityArchWarnings(utilities, desktopInfo, cols, { c, cleanSingleLine, wrapSegments, wrapIndentedText }, withDetails = false) {
  const warnings = collectUtilityArchWarnings(utilities, desktopInfo);
  if (warnings.length === 0) return;
  const badges = warnings.map((w) => {
    const style = w.archStatus === 'incompatible' ? c.red : c.yellow;
    return style(`${cleanSingleLine(w.label)}: ${cleanSingleLine(w.arch || '?')} on ${cleanSingleLine(w.hostArch || '?')}`);
  });
  if (!withDetails) badges.push(c.gray('(`hm doctor` for fix)'));
  for (const line of wrapSegments(badges, cols, {
    indent: 2,
    continuationIndent: 4,
    sep: ', ',
    prefix: `${c.bold('Utility arch mismatch:')} `,
  })) {
    console.log(line);
  }
  for (const w of warnings) {
    const baseNote = w.archNote || (w.remediation ? w.remediation : null);
    const note = baseNote
      ? w.docsUrl && !baseNote.includes(w.docsUrl)
        ? `${baseNote} (docs: ${w.docsUrl})`
        : baseNote
      : w.docsUrl
        ? `See installation docs: ${w.docsUrl}`
        : null;
    if (!note) continue;
    for (const line of wrapIndentedText(cleanSingleLine(note), cols, {
      indent: 4,
      continuationIndent: 6,
      prefix: `${c.cyan(withDetails ? 'Note:' : 'Fix:')} `,
    })) {
      console.log(line);
    }
  }
}
