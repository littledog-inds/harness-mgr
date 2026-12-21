import path from 'node:path';
import { resolveWindowsCommand, resolveWindowsPowerShellExe } from '../updater.js';
import { getHostArch, readPeArch, normalizeAppxArch, evaluateArchMatch } from '../arch.js';
import {
  probeWindowsRexCompanionVersionAsync,
  resolveRexWindowsClientPaths,
} from '../desktop-rex.js';
import { isUncPathEntry, resolveScopedRexFs } from '../rex-sandbox.js';
import { readPeVersion } from '../pe-version.js';
import { APPMODEL_TIMEOUT_MS, queryAppModelPackages } from './appmodel.js';
import { resolveKnowledgeExe } from './knowledge.js';
import { getEffectiveDesktopCatalog } from './catalog.js';
import { applyCompanionBinaries, detectCompanionBinaries } from './companions.js';
import {
  buildDesktopArchNote,
  buildStampDesktopApp,
  cleanVersion,
  createAbortedDesktopResult,
  createUninstalledDesktopApp,
  readBoundedFileBuffer,
  readElectronFallbackVersion,
  runExecCapture,
  yieldToEventLoop,
} from './shared.js';

const WIN_CATALOG_YIELD_BATCH = 8;
const MAX_APPX_MANIFEST_BYTES = 1024 * 1024;

const WIN_DESKTOP_META_PS_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
$wantedAppx = @()
$wantedExes = @()
try {
  if ($env:HM_PROBE_APPX_JSON) {
    $parsedAppx = ConvertFrom-Json $env:HM_PROBE_APPX_JSON
    if ($null -ne $parsedAppx) {
      $wantedAppx = if ($parsedAppx -is [System.Array]) { $parsedAppx } else { @($parsedAppx) }
    }
  }
} catch {}
try {
  if ($env:HM_PROBE_EXES_JSON) {
    $parsedExes = ConvertFrom-Json $env:HM_PROBE_EXES_JSON
    if ($null -ne $parsedExes) {
      $wantedExes = if ($parsedExes -is [System.Array]) { $parsedExes } else { @($parsedExes) }
    }
  }
} catch {}
$appxOut = @()
$appxOk = $false
try {
  $pkgs = Get-AppxPackage -ErrorAction Stop | Where-Object { $wantedAppx -contains $_.Name }
  $appxOk = $true
  foreach ($p in $pkgs) {
    $appId = $null
    try {
      $manifest = Get-AppxPackageManifest $p
      $appId = @($manifest.Package.Applications.Application | Select-Object -ExpandProperty Id)[0]
    } catch {}
    $appxOut += [PSCustomObject]@{
      Name = $p.Name
      Version = [string]$p.Version
      Architecture = [string]$p.Architecture
      InstallLocation = $p.InstallLocation
      PackageFamilyName = $p.PackageFamilyName
      AppId = $appId
    }
  }
} catch {}
$exeOut = @{}
foreach ($ep in $wantedExes) {
  try {
    if (Test-Path -LiteralPath $ep) {
      $vi = (Get-Item -LiteralPath $ep).VersionInfo
      $ver = if ($vi.ProductVersion) { $vi.ProductVersion } else { $vi.FileVersion }
      if ($ver) { $exeOut[$ep] = ([string]$ver).Trim() }
    }
  } catch {}
}
[PSCustomObject]@{
  appxOk = $appxOk
  appx = $appxOut
  exeVersions = $exeOut
} | ConvertTo-Json -Depth 4 -Compress
`.trim();

function classifyExeSource(exePath) {
  const lower = exePath.toLowerCase();
  if (lower.includes('\\windowsapps\\')) return 'MSIX Store';
  if (lower.includes('\\appdata\\local\\programs\\')) return 'LocalAppData';
  if (lower.includes('\\program files')) return 'Program Files';
  if (lower.includes('\\appdata\\local\\')) return 'LocalAppData';
  return 'Desktop exe';
}

function parseWindowsDesktopMetaOutput(res) {
  if (!res || res.timedOut || res.truncated || res.code !== 0 || !String(res.stdout || '').trim()) return null;
  try {
    const parsed = JSON.parse(String(res.stdout).trim());
    return {
      appxOk: Boolean(parsed.appxOk),
      appx: Array.isArray(parsed.appx) ? parsed.appx : parsed.appx ? [parsed.appx] : [],
      exeVersions: parsed.exeVersions && typeof parsed.exeVersions === 'object' ? parsed.exeVersions : {},
    };
  } catch {
    return null;
  }
}

/**
 * Reserve two seconds for the registry after the default PowerShell budget.
 * A shorter caller-supplied deadline still bounds the whole probe.
 * @feature subprocess
 * @boundary Runs one batched PowerShell query for MSIX package and executable version metadata.
 */
export async function probeWindowsDesktopMeta(appxNames, exePaths, opts = {}) {
  const customBudget = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const budget = customBudget ? Math.trunc(opts.timeoutMs) : 15000;
  const deadline = now() + budget;
  // Scans reserve time for AppModel even with a short timeout. Direct callers
  // with an explicit shell budget can use the full interval for PowerShell.
  const reserve = customBudget && !opts.reserveAppModel ? 0 : Math.min(APPMODEL_TIMEOUT_MS, Math.floor(budget / 2));
  const meta = await probePowerShell(appxNames, exePaths, opts, deadline - reserve, now);
  if (meta.aborted || meta.appxOk || !Array.isArray(appxNames) || !appxNames.length) return meta;
  const timeoutMs = Math.min(APPMODEL_TIMEOUT_MS, deadline - now());
  if (timeoutMs <= 0) return meta;
  const packages = await queryAppModelPackages({
    names: appxNames, resolveWindowsRegExe: opts.resolveWindowsRegExe,
    timeoutMs, signal: opts.signal, systemRootFs: opts.systemRootFs, execCapture: opts.execCapture,
    spawn: opts.spawn, resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
  });
  if (opts.signal?.aborted) return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
  // Registry evidence can establish presence, never absence (uninstall verification).
  return packages ? { ...meta, appx: [...packages, ...meta.appx] } : meta;
}

async function probePowerShell(appxNames, exePaths, opts, deadline, nowFn) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
  }
  const customExecFn = typeof opts.execCapture === 'function' ? opts.execCapture : null;
  const wantedAppx = JSON.stringify(Array.isArray(appxNames) ? appxNames : []);
  const wantedExes = JSON.stringify(Array.isArray(exePaths) ? exePaths : []);

  const psArgs = ['-NoProfile', '-NonInteractive', '-Command', WIN_DESKTOP_META_PS_SCRIPT];
  const psEnv = {
    ...process.env,
    HM_PROBE_APPX_JSON: wantedAppx,
    HM_PROBE_EXES_JSON: wantedExes,
  };
  const resolveCmd = typeof opts.resolveWindowsCommand === 'function' ? opts.resolveWindowsCommand : resolveWindowsCommand;
  const resolvedPwsh = resolveCmd('pwsh');
  const remainingBudgetMs = () => Math.max(0, Math.trunc(deadline - nowFn()));
  let primaryMeta = null;
  let primaryTimedOut = false;

  if (
    resolvedPwsh &&
    !resolvedPwsh.blockedCwdShadow &&
    !resolvedPwsh.isBatch &&
    typeof resolvedPwsh.path === 'string' &&
    path.isAbsolute(resolvedPwsh.path)
  ) {
    if (signal?.aborted) {
      return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
    }
    const pwshBudgetMs = remainingBudgetMs();
    if (pwshBudgetMs > 0) {
      const res = await runExecCapture(customExecFn, resolvedPwsh.path, psArgs, {
        timeoutMs: pwshBudgetMs,
        env: psEnv,
        signal,
        spawn: opts.spawn,
        platform: opts.platform,
        resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
      });
      if (signal?.aborted || res?.aborted) {
        return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
      }
      primaryTimedOut = Boolean(res?.timedOut);
      primaryMeta = parseWindowsDesktopMetaOutput(res);
    }
  }

  const needsAppxFallback = Boolean(
    Array.isArray(appxNames) && appxNames.length > 0 && primaryMeta && !primaryMeta.appxOk
  );
  const fallbackBudgetMs = primaryTimedOut ? 0 : remainingBudgetMs();
  if ((!primaryMeta || needsAppxFallback) && fallbackBudgetMs > 0) {
    if (signal?.aborted) {
      return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
    }
    const resolveWinPs =
      typeof opts.resolveWindowsPowerShellExe === 'function'
        ? opts.resolveWindowsPowerShellExe
        : resolveWindowsPowerShellExe;
    const winPsExe = resolveWinPs();
    if (winPsExe && path.isAbsolute(winPsExe)) {
      const fallbackRes = await runExecCapture(customExecFn, winPsExe, psArgs, {
        timeoutMs: fallbackBudgetMs,
        env: psEnv,
        signal,
        spawn: opts.spawn,
        platform: opts.platform,
        resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
      });
      if (signal?.aborted || fallbackRes?.aborted) {
        return { appxOk: false, appx: [], exeVersions: {}, aborted: true };
      }
      const fallbackMeta = parseWindowsDesktopMetaOutput(fallbackRes);
      if (fallbackMeta) {
        if (primaryMeta) {
          return {
            appxOk: primaryMeta.appxOk || fallbackMeta.appxOk,
            appx: fallbackMeta.appxOk ? fallbackMeta.appx : primaryMeta.appx,
            exeVersions: { ...fallbackMeta.exeVersions, ...primaryMeta.exeVersions },
          };
        }
        return fallbackMeta;
      }
    }
  }

  return primaryMeta || { appxOk: false, appx: [], exeVersions: {} };
}

/**
 * Match an MSIX package shared between two products: it carries this product's executable
 * (`app/<exeName>`) or names it in `AppxManifest.xml`. Returns the package, with `AppId`
 * pointed at the matching `<Application>` when the manifest has one, or null.
 */
function matchSharedAppx(pkg, shared, fsOps, programFiles) {
  if (!pkg?.InstallLocation && pkg?.PackageFullName) {
    // A shared package name is insufficient. Check the actual companion beneath WindowsApps.
    const exe = resolveKnowledgeExe(`$PROGRAMFILES/WindowsApps/${pkg.PackageFullName}/app/${shared.exeName}`,
      { fs: fsOps, platform: 'win32', programFiles });
    return exe ? pkg : null;
  }
  const root = pkg?.InstallLocation;
  if (!root) return null;
  let hasExe = false;
  try {
    hasExe = fsOps.existsSync(path.join(root, 'app', shared.exeName));
  } catch { /* treat unreadable shared MSIX app directory as missing */ }
  const buf = readBoundedFileBuffer(path.join(root, 'AppxManifest.xml'), MAX_APPX_MANIFEST_BYTES, fsOps);
  // One forward pass drops comments and CDATA, so a `<!--` inside either never opens another.
  const xml = (buf ? buf.toString('utf8') : '').split(/<!--[\s\S]*?-->|<!\[CDATA\[[\s\S]*?\]\]>/).join('');
  const exeName = shared.exeName.toLowerCase();
  const appTag = (xml.match(/<Application\s[^>]*>/gi) || []).find(
    (tag) => /\sExecutable\s*=\s*"([^"]*)"/i.exec(tag)?.[1].split(/[\\/]/).pop().toLowerCase() === exeName
  );
  const lower = xml.toLowerCase();
  const displayName = shared.displayName.toLowerCase();
  const named =
    lower.includes(`<displayname>${displayName}</displayname>`) || lower.includes(`displayname="${displayName}"`);
  if (!hasExe && !appTag && !named) return null;
  const appId = appTag && /\sId\s*=\s*"([^"]+)"/i.exec(appTag)?.[1];
  return appId ? { ...pkg, AppId: appId } : pkg;
}

/**
 * A package name alone does not distinguish publishers. Prefer the native build within a pinned family.
 * @param {Array<Record<string, any>> | undefined} packages
 * @param {string | undefined} familyName
 * @param {string} hostArch
 */
function selectAppxPackage(packages, familyName, hostArch) {
  if (!packages?.length) return null;
  if (!familyName) return packages.at(-1);
  const family = familyName.toLowerCase();
  const matches = packages.filter((pkg) =>
    typeof pkg.PackageFamilyName === 'string' && pkg.PackageFamilyName.toLowerCase() === family
  );
  return matches.find((pkg) => normalizeAppxArch(pkg.Architecture) === hostArch) ?? matches.at(-1);
}

function evaluateWindowsCatalogEntry(entry, ctx) {
  const { appxByName, foundExeById, meta, hostArch, readPeFn, fsOps } = ctx;

  // Check MSIX match first
  let appxMatch = null;
  for (const name of entry.appxNames || []) {
    const m = selectAppxPackage(appxByName.get(name.toLowerCase()), entry.appxFamilyName, hostArch);
    if (m) {
      appxMatch = m;
      break;
    }
  }
  if (!appxMatch && entry.sharedAppx) {
    const m = appxByName.get(entry.sharedAppx.name.toLowerCase())?.at(-1);
    if (m) appxMatch = matchSharedAppx(m, entry.sharedAppx, fsOps, ctx.programFiles);
  }

  const exePath = foundExeById.get(entry.id);
  if (appxMatch) {
    const appUserModelId =
      appxMatch.PackageFamilyName && appxMatch.AppId
        ? `${appxMatch.PackageFamilyName}!${appxMatch.AppId}`
        : null;
    const archEval = evaluateArchMatch(normalizeAppxArch(appxMatch.Architecture), hostArch, { platform: 'win32' });
    const archNote = buildDesktopArchNote(entry, archEval, { platform: 'win32' });
    return {
      ...entry,
      installed: true,
      version: cleanVersion(appxMatch.Version) || 'unknown',
      source: 'MSIX Store',
      appxFamilyName: appxMatch.PackageFamilyName || entry.appxFamilyName,
      installPath: appxMatch.InstallLocation || appxMatch.PackageFamilyName || 'WindowsApps',
      arch: archEval.arch,
      hostArch: archEval.hostArch,
      archStatus: archEval.status,
      archMismatch: archEval.mismatch,
      archLabel: archEval.label,
      archNote,
      arm64Note: archNote,
      launchAction: appUserModelId
        ? { type: 'msix', aumid: appUserModelId, label: `Launch ${entry.name}` }
        : appxMatch.PackageFullName && exePath ? { type: 'exe', exePath, label: `Launch ${entry.name}` } : null,
    };
  }

  // Check direct executable match
  if (exePath) {
    const version = cleanVersion(meta.exeVersions[exePath]) ||
      readElectronFallbackVersion(exePath, fsOps);
    const archEval = evaluateArchMatch(readPeFn(exePath), hostArch, { platform: 'win32' });
    const archNote = buildDesktopArchNote(entry, archEval, { platform: 'win32' });
    return {
      ...entry,
      installed: true,
      version: version || 'unknown',
      source: classifyExeSource(exePath),
      installPath: exePath,
      arch: archEval.arch,
      hostArch: archEval.hostArch,
      archStatus: archEval.status,
      archMismatch: archEval.mismatch,
      archLabel: archEval.label,
      archNote,
      arm64Note: archNote,
      launchAction: { type: 'exe', exePath, label: `Launch ${entry.name}` },
    };
  }

  // Check desktop stamp (e.g. Hermes Desktop local build)
  if (entry.stampPath && fsOps.existsSync(entry.stampPath)) {
    return buildStampDesktopApp(entry, entry.stampPath, hostArch, fsOps);
  }

  return createUninstalledDesktopApp(entry, hostArch);
}

export async function scanWindowsDesktopApps(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) {
    return createAbortedDesktopResult();
  }

  const platform = opts.platform || 'win32';
  const { fsOps } = resolveScopedRexFs(opts, 'win32');
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : getEffectiveDesktopCatalog({ ...opts, platform: 'win32' });
  const readPeFn = typeof opts.readPeArch === 'function' ? opts.readPeArch : readPeArch;

  // Step 1: fast filesystem check for direct .exe installs
  const foundExeById = new Map();
  const companionsById = new Map();
  const allFoundExes = [];
  const allAppxNames = [];
  const hostArch = opts.hostArch || getHostArch();

  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % WIN_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const app = catalog[i];
    for (const name of app.appxNames || []) allAppxNames.push(name);
    if (app.sharedAppx && !allAppxNames.includes(app.sharedAppx.name)) allAppxNames.push(app.sharedAppx.name);
    const exeCandidates =
      app.id === 'superlogical-rex' && (opts.programFiles || opts.localAppData)
        ? resolveRexWindowsClientPaths({ programFiles: opts.programFiles, localAppData: opts.localAppData, home: opts.home })
        : app.exePaths || [];
    for (const candidate of exeCandidates) {
      if (signal?.aborted) return createAbortedDesktopResult();
      if (isUncPathEntry(candidate)) continue;
      try {
        if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) {
          foundExeById.set(app.id, candidate);
          allFoundExes.push(candidate);
          break;
        }
      } catch { /* skip inaccessible Windows executable candidate */ }
    }
    const companions = detectCompanionBinaries(app, {
      platform,
      fs: fsOps,
      home: opts.home,
      programFiles: opts.programFiles,
      localAppData: opts.localAppData,
      pathEnv: opts.pathEnv !== undefined ? opts.pathEnv : opts.fs ? '' : process.env.PATH || '',
      pathExt: opts.pathExt !== undefined ? opts.pathExt : !opts.env && !opts.fs ? process.env.PATHEXT : undefined,
      hostArch,
      readPeArch: readPeFn,
      env: opts.env,
      sandboxRoot: opts.sandboxRoot,
      signal,
    });
    if (companions.length > 0) {
      companionsById.set(app.id, companions);
      for (const comp of companions) {
        if (comp.path) allFoundExes.push(comp.path);
      }
    }
  }

  if (signal?.aborted) return createAbortedDesktopResult();

  // Step 2: batched metadata with independent MSIX and PE fallbacks.
  const meta = await probeWindowsDesktopMeta(allAppxNames, allFoundExes, {
    timeoutMs: opts.timeoutMs,
    signal,
    execCapture: opts.execCapture,
    reserveAppModel: allAppxNames.length > 0,
    resolveWindowsRegExe: opts.resolveWindowsRegExe,
    systemRootFs: opts.systemRootFs ?? opts.fs,
    spawn: opts.spawn,
    resolveWindowsCommand: opts.resolveWindowsCommand,
    resolveWindowsPowerShellExe: opts.resolveWindowsPowerShellExe,
    resolveWindowsTaskkillExe: opts.resolveWindowsTaskkillExe,
    platform,
  });
  if (signal?.aborted || meta?.aborted) {
    return createAbortedDesktopResult();
  }

  for (const exe of new Set(allFoundExes)) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (cleanVersion(meta.exeVersions[exe])) continue;
    const version = cleanVersion(readPeVersion(exe, { fs: fsOps }));
    if (version) meta.exeVersions[exe] = version;
  }

  const appxByName = new Map();
  for (const pkg of meta.appx) {
    if (typeof pkg?.Name !== 'string' || !pkg.Name) continue;
    const name = pkg.Name.toLowerCase();
    if (!appxByName.has(name)) appxByName.set(name, []);
    appxByName.get(name).push(pkg);
  }

  // Step 3: assemble structured results
  const apps = [];
  const evalCtx = { appxByName, foundExeById, meta, hostArch, readPeFn, fsOps, programFiles: opts.programFiles };
  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % WIN_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    apps.push(evaluateWindowsCatalogEntry(catalog[i], evalCtx));
  }

  const finalApps = [];
  for (const app of apps) {
    if (signal?.aborted) return createAbortedDesktopResult();
    const companions = [];
    for (const comp of companionsById.get(app.id) || []) {
      const ver =
        (comp.path ? cleanVersion(meta.exeVersions?.[comp.path]) : null) ||
        comp.version ||
        (await probeWindowsRexCompanionVersionAsync(comp, opts));
      companions.push({ ...comp, version: ver });
    }
    finalApps.push(applyCompanionBinaries(app, companions, platform));
  }

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: meta.appxOk,
  };
}
