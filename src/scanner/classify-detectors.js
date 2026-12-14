import { isHomebrewCellarPath } from '../platform.js';
import { sanitizeBrewPkgName, sanitizeScoopPkgName, sanitizeWingetPackageId } from '../package-names.js';
import {
  SCOOP_RUNTIME_PACKAGE_NAMES,
  TRUSTED_HOMEBREW_PREFIXES,
  isDriveRootOnly,
  normalizeSafeAbsoluteRootDir,
  normalizeSlashPath,
  readSmallTextFileSafe,
  toForwardSlash,
} from './paths.js';

export function extractScoopPkgFromText(text) {
  if (typeof text !== 'string' || !text) return null;
  // Prefer explicit `path = ...` line in Scoop .shim files
  const pathLine = text.match(/^\s*path\s*=\s*(.+)$/im);
  if (pathLine) {
    const rawTarget = pathLine[1].trim().replace(/^["']|["']$/g, '');
    const m = rawTarget.match(/(?:^|[\\/])apps[\\/]([^\\/\s"']+)(?:[\\/]|$)/i);
    if (m) return sanitizeScoopPkgName(m[1]);
  }
  const anyApps = text.match(/(?:^|[\\/])apps[\\/]([^\\/\s"']+)[\\/]/i);
  if (anyApps) return sanitizeScoopPkgName(anyApps[1]);
  return null;
}

export function extractWingetIdFromFolderName(folderName) {
  if (typeof folderName !== 'string' || !folderName.trim()) return null;
  const trimmed = folderName.trim();
  const explicitSource = trimmed.match(/^(.+?)_(?:Microsoft\.Winget\.Source|msstore|winget)(?:_|$)/i);
  if (explicitSource) {
    return sanitizeWingetPackageId(explicitSource[1]);
  }
  const dottedWithSuffix = trimmed.match(/^([A-Za-z0-9][A-Za-z0-9.-]*\.[A-Za-z0-9.-]+)_/i);
  if (dottedWithSuffix) {
    return sanitizeWingetPackageId(dottedWithSuffix[1]);
  }
  return sanitizeWingetPackageId(trimmed);
}

export function detectScoopInstall(hit, harness, realTarget, ctx) {
  const { isWin, env, home, fsOps, pathMod } = ctx;
  if (!isWin) return null;

  const envScoop = normalizeSafeAbsoluteRootDir(env.SCOOP, true);
  const envScoopGlobal = normalizeSafeAbsoluteRootDir(env.SCOOP_GLOBAL, true);
  const rawRoots = [
    envScoop ? { raw: envScoop, scope: 'user' } : null,
    envScoopGlobal ? { raw: envScoopGlobal, scope: 'global' } : null,
    { raw: pathMod.join(home, 'scoop'), scope: 'user' },
    { raw: 'C:\\ProgramData\\scoop', scope: 'global' },
  ].filter(Boolean);

  const scoopRoots = [];
  const seenRoots = new Set();
  for (const r of rawRoots) {
    const norm = normalizeSlashPath(r.raw, true);
    if (!norm || isDriveRootOnly(norm) || seenRoots.has(norm)) continue;
    seenRoots.add(norm);
    scoopRoots.push({ raw: r.raw.replace(/[\\/]+$/, ''), norm, scope: r.scope });
  }

  const candidates = [hit.path, realTarget].filter((s) => typeof s === 'string' && s);
  let matchedRootRaw = null;
  let matchedScope = 'user';
  let inShims = false;
  let pkgName = null;
  let appDir = null;

  for (const cand of candidates) {
    const slash = toForwardSlash(cand);
    const lowerSlash = slash.toLowerCase();

    for (const root of scoopRoots) {
      const appsPrefix = `${root.norm}/apps/`;
      const shimsPrefix = `${root.norm}/shims/`;
      if (lowerSlash.startsWith(appsPrefix)) {
        matchedRootRaw = root.raw;
        matchedScope = root.scope;
        const rest = slash.slice(appsPrefix.length);
        const seg = rest.split('/')[0];
        const parsedPkg = sanitizeScoopPkgName(seg);
        if (parsedPkg) {
          pkgName = parsedPkg;
          const verSeg = rest.split('/')[1] || 'current';
          appDir = pathMod.join(root.raw, 'apps', parsedPkg, verSeg);
        }
        break;
      }
      if (lowerSlash.startsWith(shimsPrefix) || lowerSlash === `${root.norm}/shims`) {
        matchedRootRaw = root.raw;
        matchedScope = root.scope;
        inShims = true;
        break;
      }
    }
    if (pkgName) break;

    const genericApps = slash.match(/^(.*\/scoop)\/apps\/([^/]+)(?:\/([^/]+))?(?:\/|$)/i);
    if (genericApps) {
      matchedRootRaw = genericApps[1].replace(/\//g, '\\');
      if (/\/programdata\/scoop$/i.test(genericApps[1])) matchedScope = 'global';
      const parsedPkg = sanitizeScoopPkgName(genericApps[2]);
      if (parsedPkg) {
        pkgName = parsedPkg;
        appDir = pathMod.join(matchedRootRaw, 'apps', parsedPkg, genericApps[3] || 'current');
      }
      break;
    }

    const genericShims = slash.match(/^(.*\/scoop)\/shims(?:\/|$)/i);
    if (genericShims) {
      matchedRootRaw = genericShims[1].replace(/\//g, '\\');
      if (/\/programdata\/scoop$/i.test(genericShims[1])) matchedScope = 'global';
      inShims = true;
    }
  }

  if (!matchedRootRaw && !inShims && !pkgName) return null;

  // Distinguish npm-installed CLIs hosted inside Scoop's Node.js/runtime package (e.g. scoop/apps/nodejs/current/codex.cmd)
  // from real Scoop-packaged harnesses (including Scoop packages that bundle their own JS/node_modules like gemini-cli).
  const isScoopRuntimeDir =
    Boolean(pkgName && SCOOP_RUNTIME_PACKAGE_NAMES.has(pkgName.toLowerCase()) && harness?.id?.toLowerCase() !== pkgName.toLowerCase()) ||
    /\/scoop\/(?:apps|persist)\/(?:nodejs[^/]*|nvm|fnm|volta|pnpm|bun)\//i.test(toForwardSlash(hit.path)) ||
    /\/scoop\/(?:apps|persist)\/(?:nodejs[^/]*|nvm|fnm|volta|pnpm|bun)\//i.test(toForwardSlash(realTarget));
  if (isScoopRuntimeDir) {
    return null;
  }

  if (!pkgName && inShims && hit.dir && hit.command) {
    for (const ext of ['.shim', '.cmd', '.ps1', '.bat']) {
      const shimFile = pathMod.join(hit.dir, `${hit.command}${ext}`);
      const txt = readSmallTextFileSafe(shimFile, fsOps);
      if (!txt) continue;
      const extracted = extractScoopPkgFromText(txt);
      if (extracted) {
        pkgName = extracted;
        break;
      }
    }
    if (pkgName && SCOOP_RUNTIME_PACKAGE_NAMES.has(pkgName.toLowerCase()) && harness?.id?.toLowerCase() !== pkgName.toLowerCase()) {
      return null;
    }
  }

  if (!pkgName) {
    const cmdCandidate = sanitizeScoopPkgName(hit.command);
    const catalogDefault = sanitizeScoopPkgName(harness?.scoopPackage);
    const firstCatalogCmd = harness?.commands?.[0]?.toLowerCase() || '';
    if (catalogDefault && (!cmdCandidate || cmdCandidate.toLowerCase() === firstCatalogCmd)) {
      pkgName = catalogDefault;
    } else {
      pkgName = cmdCandidate || catalogDefault || sanitizeScoopPkgName(harness?.id);
    }
  }

  let localVersion = null;
  if (pkgName && matchedRootRaw) {
    const currentDir = pathMod.join(matchedRootRaw, 'apps', pkgName, 'current');
    if (!appDir) {
      try {
        if (fsOps.existsSync(currentDir)) appDir = currentDir;
      } catch {
        // Scoop current-dir probe is best-effort.
      }
    }
    const manifestPath = pathMod.join(appDir || currentDir, 'manifest.json');
    const manifestTxt = readSmallTextFileSafe(manifestPath, fsOps);
    if (manifestTxt) {
      try {
        const parsed = JSON.parse(manifestTxt);
        if (typeof parsed?.version === 'string' && parsed.version.trim() && parsed.version.length <= 64) {
          localVersion = parsed.version.trim();
        }
      } catch {
        // Malformed Scoop manifest.json leaves localVersion null.
      }
    }
  }

  return {
    source: 'scoop',
    packageManager: 'scoop',
    packageName: pkgName || null,
    scoopPackage: pkgName || null,
    scoopScope: matchedScope,
    npmPackage: null,
    packageDir: appDir,
    localVersion,
  };
}

export function detectWingetInstall(hit, harness, realTarget, ctx) {
  const { isWin } = ctx;
  if (!isWin) return null;

  const candidates = [realTarget, hit.path].filter((s) => typeof s === 'string' && s);
  let matched = false;
  let wingetId = null;
  let packageDir = null;

  for (const cand of candidates) {
    const slash = toForwardSlash(cand);
    // Match both user-scope (%LOCALAPPDATA%\Microsoft\WinGet\Packages) and machine-scope (%ProgramFiles%\WinGet\Packages)
    const pkgMatch = slash.match(/^(.*\/(?:microsoft|program files(?: \(x86\))?)\/winget\/packages\/([^/]+))(?:\/|$)/i);
    if (pkgMatch) {
      matched = true;
      packageDir = pkgMatch[1].replace(/\//g, '\\');
      wingetId = extractWingetIdFromFolderName(pkgMatch[2]);
      break;
    }
    if (/\/(?:microsoft|program files(?: \(x86\))?)\/winget\/links(?:\/|$)/i.test(slash)) {
      matched = true;
    }
  }

  if (!matched) return null;
  if (!wingetId) {
    wingetId = sanitizeWingetPackageId(harness?.wingetId);
  }

  return {
    source: 'winget',
    packageManager: 'winget',
    packageName: wingetId || null,
    npmPackage: null,
    packageDir,
    localVersion: null,
  };
}

export function detectHomebrewCellarOrCaskInstall(hit, harness, realTarget, ctx) {
  const { isWin } = ctx;
  if (isWin) return null;

  const candidates = [realTarget, hit.path].filter((s) => typeof s === 'string' && s);
  for (const cand of candidates) {
    const slash = toForwardSlash(cand);
    // Only trust canonical Homebrew prefixes for Caskroom to prevent spoofed arbitrary prefixes from executing untrusted bin/brew
    const caskMatch = slash.match(/^(\/opt\/homebrew|\/usr\/local|\/home\/linuxbrew\/\.linuxbrew)\/Caskroom\/([^/]+)\/([^/]+)(?:\/|$)/i);
    if (caskMatch) {
      const brewPrefix = TRUSTED_HOMEBREW_PREFIXES.has(caskMatch[1]) ? caskMatch[1] : null;
      const pkg = sanitizeBrewPkgName(caskMatch[2]);
      return {
        source: 'homebrew',
        packageManager: 'homebrew',
        packageName: pkg || sanitizeBrewPkgName(harness?.brewCask) || null,
        brewKind: 'cask',
        brewPrefix,
        npmPackage: null,
        packageDir: `${caskMatch[1]}/Caskroom/${caskMatch[2]}/${caskMatch[3]}`,
        localVersion: null,
      };
    }
    if (isHomebrewCellarPath(cand, false)) {
      const cellarMatch = slash.match(/^(\/[^?]*?)\/Cellar\/([^/]+)\/([^/]+)(?:\/|$)/i);
      const rawPrefix = cellarMatch ? normalizeSafeAbsoluteRootDir(cellarMatch[1], false) : null;
      const pkg = cellarMatch ? sanitizeBrewPkgName(cellarMatch[2]) : null;
      // Do NOT classify global npm CLIs installed inside a Homebrew Node runtime keg
      // (e.g. Cellar/node@22/<ver>/lib/node_modules/@openai/codex/...) as the `node@22` Homebrew formula,
      // and never classify a Homebrew-installed version-manager binary/shim (volta, mise, asdf, etc.)
      // as the harness's own Homebrew formula.
      const isBrewRuntimeNodeGlobal =
        Boolean(pkg && /^(?:node(?:@\d+)?|nvm|fnm|bun|deno|pnpm|yarn)$/i.test(pkg)) &&
        slash.includes('/lib/node_modules/') &&
        !slash.includes('/libexec/');
      const isBrewVersionManagerShim =
        Boolean(pkg && /^(?:volta|mise|asdf|rtx|nvm|fnm|nodenv|pyenv|rbenv)$/i.test(pkg)) &&
        harness?.id?.toLowerCase() !== pkg.toLowerCase();
      if (isBrewRuntimeNodeGlobal || isBrewVersionManagerShim) {
        return null;
      }
      return {
        source: 'homebrew',
        packageManager: 'homebrew',
        packageName: pkg || sanitizeBrewPkgName(harness?.brewFormula) || null,
        brewKind: 'formula',
        // Preserve the detected prefix (even custom ones) so resolveUpdateAction declines bare `brew` for untrusted custom prefixes
        brewPrefix: rawPrefix,
        npmPackage: null,
        packageDir: cellarMatch ? `${cellarMatch[1]}/Cellar/${cellarMatch[2]}/${cellarMatch[3]}` : null,
        localVersion: null,
      };
    }
  }
  return null;
}

export function detectAppBundleOrIdeExtension(hit, harness, realTarget, ctx) {
  const { isWin } = ctx;
  const candidates = [realTarget, hit.path].filter((s) => typeof s === 'string' && s);

  for (const cand of candidates) {
    const slash = toForwardSlash(cand);
    const lowerSlash = slash.toLowerCase();

    // IDE extensions (cross-platform: VS Code, Cursor, Windsurf)
    if (/(?:^|\/)\.vscode(?:-insiders)?\/extensions\//.test(lowerSlash)) {
      return {
        source: 'IDE extension (VS Code)',
        packageManager: 'ide-extension',
        managedByApp: 'VS Code extension',
        npmPackage: null,
        packageDir: null,
        localVersion: null,
      };
    }
    if (/(?:^|\/)\.cursor\/extensions\//.test(lowerSlash)) {
      return {
        source: 'IDE extension (Cursor)',
        packageManager: 'ide-extension',
        managedByApp: 'Cursor extension',
        npmPackage: null,
        packageDir: null,
        localVersion: null,
      };
    }
    if (/(?:^|\/)\.windsurf\/extensions\//.test(lowerSlash)) {
      return {
        source: 'IDE extension (Windsurf)',
        packageManager: 'ide-extension',
        managedByApp: 'Windsurf extension',
        npmPackage: null,
        packageDir: null,
        localVersion: null,
      };
    }

    if (isWin) {
      // Microsoft Store / MSIX WindowsApps or App Execution Alias
      if (/(?:^|\/)(?:program files\/windowsapps|microsoft\/windowsapps)\//.test(lowerSlash)) {
        let managedByApp = 'Microsoft Store app';
        if (/openai\.codex|openai\.chatgpt/.test(lowerSlash) || harness?.id === 'codex') {
          managedByApp = 'Codex Desktop (Microsoft Store)';
        } else if (/anthropic\.claude/.test(lowerSlash) || harness?.id === 'claude') {
          managedByApp = 'Claude Desktop (Microsoft Store)';
        }
        return {
          source: 'app bundle (WindowsApps)',
          packageManager: 'app-bundle',
          managedByApp,
          npmPackage: null,
          packageDir: null,
          localVersion: null,
        };
      }

      // Windows desktop Electron app bundled resources (e.g. Programs\Codex\resources\codex.exe, Programs\cursor\resources\app\bin\cursor.cmd)
      const winAppRes = slash.match(/(?:^|\/)(?:appdata\/local\/programs|program files(?: \(x86\))?)\/([^/]+)\/resources\//i);
      if (winAppRes) {
        const rawApp = winAppRes[1];
        const managedByApp =
          rawApp.toLowerCase() === 'cursor'
            ? 'Cursor app'
            : `${rawApp} desktop app`;
        return {
          source: 'app bundle (desktop)',
          packageManager: 'app-bundle',
          managedByApp,
          npmPackage: null,
          packageDir: null,
          localVersion: null,
        };
      }
    } else {
      // macOS .app bundles (including /Applications/Codex.app/Contents/Resources/codex and Cursor.app)
      const macApp = slash.match(/\/([^/]+\.app)\/contents\/(?:resources|macos)\//i);
      if (macApp) {
        return {
          source: 'app bundle (.app)',
          packageManager: 'app-bundle',
          managedByApp: macApp[1],
          npmPackage: null,
          packageDir: null,
          localVersion: null,
        };
      }
    }
  }

  return null;
}
