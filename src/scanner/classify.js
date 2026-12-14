import fs from 'node:fs';
import path from 'node:path';
import { sanitizeBrewPkgName, sanitizeNpmPkgName } from '../package-names.js';
import { detectPythonToolOwner } from '../python-tool-owner.js';
import {
  APPDATA,
  HOME,
  LOCAL_APPDATA,
  isDriveRootOnly,
  normalizeSafeAbsoluteRootDir,
  normalizeSlashPath,
  readSmallTextFileSafe,
  toForwardSlash,
} from './paths.js';
import {
  extractExplicitWinNpmPrefixFromShimText,
  extractNpmPkgFromShimText,
  findGlobalNpmRecord,
  isSafeRegistryDepSpec,
  resolvePnpmStoreLinkDir,
} from './npm.js';
import {
  detectAppBundleOrIdeExtension,
  detectHomebrewCellarOrCaskInstall,
  detectScoopInstall,
  detectWingetInstall,
} from './classify-detectors.js';

function detectVersionManagerOrGlobalJsPm(normHit, harness, ctx, hitNorm, hitDirNormCase, lower) {
  const { isWin, env, fsOps, pathMod } = ctx;
  const p = normHit.path;
  const hitDir = normHit.dir;
  const hitCmd = normHit.command;

  // 4a. Volta global shims (Windows & POSIX — bind metadata & mismatch check to matched shim root)
  const envVoltaRaw = normalizeSafeAbsoluteRootDir(env.VOLTA_HOME, isWin);
  const voltaHomeNorm = envVoltaRaw ? normalizeSlashPath(envVoltaRaw, isWin) : '';
  const isVolta =
    (voltaHomeNorm && hitNorm.startsWith(`${voltaHomeNorm}/bin/`)) ||
    /(?:^|\/)\.?volta\/bin\//.test(lower);
  if (isVolta) {
    let pkgName = null;
    const matchedVoltaRoot = pathMod.dirname(hitDir);
    const matchedVoltaNorm = normalizeSlashPath(matchedVoltaRoot, isWin);
    const voltaRootMismatch = Boolean(voltaHomeNorm && matchedVoltaNorm && voltaHomeNorm !== matchedVoltaNorm);
    const binMetaTxt = readSmallTextFileSafe(
      pathMod.join(matchedVoltaRoot, 'tools', 'user', 'bins', `${hitCmd}.json`),
      fsOps
    );
    if (binMetaTxt) {
      try {
        pkgName = sanitizeNpmPkgName(JSON.parse(binMetaTxt)?.package);
      } catch {
        // Malformed Volta bin metadata falls back to harness default npm package.
      }
    }
    if (!pkgName) pkgName = sanitizeNpmPkgName(harness?.npmPackages?.[0]);
    return {
      source: pkgName ? `volta (${pkgName})` : 'volta',
      packageManager: 'volta',
      packageName: pkgName,
      npmPackage: pkgName,
      voltaRootMismatch,
      packageDir: null,
      localVersion: null,
    };
  }

  // 4b. mise shims (~/.local/share/mise/shims, $MISE_DATA_DIR/shims, $XDG_DATA_HOME/mise/shims)
  const envMiseRaw = normalizeSafeAbsoluteRootDir(env.MISE_DATA_DIR, isWin);
  const miseDataNorm = envMiseRaw ? normalizeSlashPath(envMiseRaw, isWin) : '';
  const envXdgDataRaw = !isWin ? normalizeSafeAbsoluteRootDir(env.XDG_DATA_HOME, false) : null;
  const xdgMiseShimsNorm = envXdgDataRaw
    ? normalizeSlashPath(pathMod.join(envXdgDataRaw, 'mise', 'shims'), false)
    : '';
  const isMise =
    (miseDataNorm && hitNorm.startsWith(`${miseDataNorm}/shims/`)) ||
    (xdgMiseShimsNorm && hitNorm.startsWith(`${xdgMiseShimsNorm}/`)) ||
    /(?:^|\/)mise\/shims\//.test(lower);
  if (isMise) {
    return {
      source: 'mise',
      packageManager: 'mise',
      packageName: null,
      npmPackage: null,
      packageDir: null,
      localVersion: null,
    };
  }

  // 4c. asdf shims (~/.asdf/shims, $ASDF_DATA_DIR/shims)
  const envAsdfRaw = normalizeSafeAbsoluteRootDir(env.ASDF_DATA_DIR, isWin);
  const asdfDataNorm = envAsdfRaw ? normalizeSlashPath(envAsdfRaw, isWin) : '';
  const isAsdf =
    (asdfDataNorm && hitNorm.startsWith(`${asdfDataNorm}/shims/`)) ||
    /(?:^|\/)\.asdf\/shims\//.test(lower);
  if (isAsdf) {
    return {
      source: 'asdf',
      packageManager: 'asdf',
      packageName: null,
      npmPackage: null,
      packageDir: null,
      localVersion: null,
    };
  }

  // 4d. pnpm global bin (Windows & POSIX — preserve POSIX case & detect PNPM_HOME mismatch)
  const envPnpmRaw = normalizeSafeAbsoluteRootDir(env.PNPM_HOME, isWin);
  const pnpmHomeNorm = envPnpmRaw ? normalizeSlashPath(envPnpmRaw, isWin) : '';
  const isPnpm =
    (pnpmHomeNorm && (hitNorm.startsWith(`${pnpmHomeNorm}/`) || hitDirNormCase === pnpmHomeNorm)) ||
    /(?:^|\/)(?:appdata\/local\/pnpm|\.local\/share\/pnpm|library\/pnpm)(?:\/|$)/.test(lower);
  if (isPnpm) {
    let pkgName = null;
    const managerRootMismatch = Boolean(pnpmHomeNorm && hitDirNormCase && hitDirNormCase !== pnpmHomeNorm);
    const hitExt = (typeof normHit?.ext === 'string' && normHit.ext ? normHit.ext : pathMod.extname(p)).toLowerCase();
    const shimCandidates = isWin
      ? hitExt === '.cmd' || hitExt === '.ps1'
        ? [p]
        : hitExt === ''
          ? [pathMod.join(hitDir, `${hitCmd}.cmd`), pathMod.join(hitDir, `${hitCmd}.ps1`), p]
          : []
      : [p];
    for (const sf of shimCandidates) {
      const txt = readSmallTextFileSafe(sf, fsOps);
      if (!txt) continue;
      const extracted = extractNpmPkgFromShimText(txt, harness?.npmPackages);
      if (extracted) {
        pkgName = extracted;
        break;
      }
    }
    if (!pkgName) pkgName = sanitizeNpmPkgName(harness?.npmPackages?.[0]);
    return {
      source: pkgName ? `pnpm (${pkgName})` : 'pnpm global',
      packageManager: 'pnpm',
      packageName: pkgName,
      npmPackage: pkgName,
      managerRootMismatch,
      packageDir: null,
      localVersion: null,
    };
  }

  // 4e. Bun global bin (Windows & POSIX — preserve POSIX case & detect BUN_INSTALL mismatch)
  const envBunRaw = normalizeSafeAbsoluteRootDir(env.BUN_INSTALL, isWin);
  const bunInstallNorm = envBunRaw ? normalizeSlashPath(envBunRaw, isWin) : '';
  const isBun =
    (bunInstallNorm && hitNorm.startsWith(`${bunInstallNorm}/bin/`)) ||
    /(?:^|\/)\.bun\/bin\//.test(lower);
  if (isBun) {
    let pkgName = null;
    let localVersion = null;
    const bunRoot = pathMod.dirname(hitDir);
    const bunRootNorm = normalizeSlashPath(bunRoot, isWin);
    const managerRootMismatch = Boolean(bunInstallNorm && bunRootNorm && bunRootNorm !== bunInstallNorm);
    const bunPkgTxt = readSmallTextFileSafe(pathMod.join(bunRoot, 'install', 'global', 'package.json'), fsOps);
    if (bunPkgTxt) {
      try {
        const deps = JSON.parse(bunPkgTxt)?.dependencies || {};
        for (const candidate of harness?.npmPackages || []) {
          if (Object.hasOwn(deps, candidate)) {
            pkgName = sanitizeNpmPkgName(candidate);
            break;
          }
        }
      } catch {
        // Malformed Bun global package.json falls back to catalog default.
      }
    }
    if (!pkgName) pkgName = sanitizeNpmPkgName(harness?.npmPackages?.[0]);
    if (pkgName) {
      const depPkgTxt = readSmallTextFileSafe(
        pathMod.join(bunRoot, 'install', 'global', 'node_modules', ...pkgName.split('/'), 'package.json'),
        fsOps
      );
      if (depPkgTxt) {
        try {
          localVersion = JSON.parse(depPkgTxt)?.version || null;
        } catch {
          // Malformed Bun package manifest leaves localVersion null.
        }
      }
    }
    return {
      source: 'bun global',
      packageManager: 'bun',
      packageName: pkgName,
      npmPackage: pkgName,
      managerRootMismatch,
      packageDir: null,
      localVersion,
    };
  }

  return null;
}

function detectLocalNodeModulesInstall(normHit, harness, realSlash, ctx) {
  const { isWin, localAppData, fsOps, pathMod } = ctx;
  const p = normHit.path;
  const hitDir = normHit.dir;
  const hitCmd = normHit.command;

  const nmMatch = p.match(/^(.+?)[\\/]node_modules[\\/]\.bin[\\/]/i);
  if (!nmMatch) return null;

  const projectRoot = nmMatch[1];
  let pkgName = null;
  let localVersion = null;
  let totalDeps = 0;
  let rootPkg = null;
  try {
    if (isWin) {
      const hitExt = (typeof normHit?.ext === 'string' && normHit.ext ? normHit.ext : pathMod.extname(p)).toLowerCase();
      const cmdTarget =
        hitExt === '.cmd' || hitExt === '.ps1' ? p : hitExt === '' ? pathMod.join(hitDir, `${hitCmd}.cmd`) : null;
      if (cmdTarget) {
        const txt = readSmallTextFileSafe(cmdTarget, fsOps);
        if (txt) pkgName = extractNpmPkgFromShimText(txt, harness?.npmPackages);
      }
    } else {
      for (const m of realSlash.matchAll(/\/node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/g)) {
        if (m[1].startsWith('.')) continue;
        const parsed = sanitizeNpmPkgName(m[1]);
        if (parsed) pkgName = parsed;
      }
    }
    const rootPkgTxt = readSmallTextFileSafe(pathMod.join(projectRoot, 'package.json'), fsOps);
    if (rootPkgTxt) {
      rootPkg = JSON.parse(rootPkgTxt);
      const deps = { ...rootPkg.dependencies, ...rootPkg.devDependencies };
      totalDeps = Object.keys(deps).length;
      if (!pkgName) {
        for (const candidate of harness?.npmPackages || []) {
          if (deps[candidate]) {
            pkgName = sanitizeNpmPkgName(candidate);
            break;
          }
        }
      }
    }
    if (pkgName) {
      const depPkgPath = pathMod.join(projectRoot, 'node_modules', ...pkgName.split('/'), 'package.json');
      const depTxt = readSmallTextFileSafe(depPkgPath, fsOps);
      if (depTxt) {
        localVersion = JSON.parse(depTxt).version || null;
      }
    }
  } catch {
    // Malformed local project or dependency package.json falls back to conservative metadata.
  }

  const normRoot = normalizeSlashPath(projectRoot, isWin);
  const normLocal = normalizeSlashPath(localAppData, isWin);
  let hasGit = false;
  try {
    hasGit = Boolean(fsOps.existsSync(pathMod.join(projectRoot, '.git')));
  } catch {
    // Best-effort .git probe; absence treated as false.
  }
  const verifiedWrapper =
    isWin &&
    Boolean(normLocal) &&
    normRoot.startsWith(`${normLocal}/`) &&
    !hasGit &&
    totalDeps > 0 &&
    totalDeps <= 2;

  // Detect owning project package manager via package.json#packageManager or lockfiles
  let localPm = null;
  if (typeof rootPkg?.packageManager === 'string') {
    const pmMatch = rootPkg.packageManager.trim().match(/^(npm|pnpm|yarn|bun)@/i);
    if (pmMatch) localPm = pmMatch[1].toLowerCase();
  }
  if (!localPm) {
    const detectedManagers = new Set();
    const hasFile = (name) => {
      try {
        return Boolean(fsOps.existsSync(pathMod.join(projectRoot, name)));
      } catch {
        return false;
      }
    };
    if (hasFile('package-lock.json') || hasFile('npm-shrinkwrap.json')) detectedManagers.add('npm');
    if (hasFile('pnpm-lock.yaml')) detectedManagers.add('pnpm');
    if (hasFile('yarn.lock')) detectedManagers.add('yarn');
    if (hasFile('bun.lock') || hasFile('bun.lockb')) detectedManagers.add('bun');
    if (detectedManagers.size === 1) {
      localPm = [...detectedManagers][0];
    } else if (detectedManagers.size > 1) {
      localPm = 'ambiguous';
    } else {
      localPm = verifiedWrapper ? 'npm' : 'ambiguous';
    }
  }

  const localSource =
    localPm === 'npm'
      ? pkgName
        ? `local npm (${pkgName})`
        : 'local npm'
      : localPm === 'ambiguous'
        ? pkgName
          ? `local package (${pkgName})`
          : 'local package'
        : pkgName
          ? `local ${localPm} (${pkgName})`
          : `local ${localPm}`;

  // Verify that the project directly declares a registry semver/tag spec for pkgName (not file:/git:/link:/alias)
  // and that the installed package manifest matches pkgName and is not a linked (`npm link` / `pnpm link` / `file:`) directory.
  // Under pnpm's default linker, direct dependencies are symlinks into `<projectOrWorkspace>/node_modules/.pnpm/<entry>/node_modules/<pkg>`.
  let localRegistrySpecValid = false;
  if (pkgName && rootPkg && typeof rootPkg === 'object') {
    const allDeps = {
      ...rootPkg.dependencies,
      ...rootPkg.devDependencies,
      ...rootPkg.optionalDependencies,
    };
    if (isSafeRegistryDepSpec(allDeps[pkgName])) {
      const depDir = pathMod.join(projectRoot, 'node_modules', ...pkgName.split('/'));
      let isSym = false;
      try {
        if (typeof fsOps.lstatSync === 'function' && fsOps.lstatSync(depDir)?.isSymbolicLink?.()) {
          isSym = true;
        }
      } catch {
        // Missing or unreadable depDir lstat leaves isSym false.
      }
      let isLinked = false;
      let manifestDir = depDir;
      if (isSym) {
        const pnpmStoreDir =
          localPm === 'pnpm' ? resolvePnpmStoreLinkDir(depDir, projectRoot, pkgName, fsOps, isWin) : null;
        if (pnpmStoreDir) {
          manifestDir = pnpmStoreDir;
        } else {
          isLinked = true;
        }
      }
      if (!isLinked) {
        const depTxt =
          readSmallTextFileSafe(pathMod.join(manifestDir, 'package.json'), fsOps) ||
          (manifestDir !== depDir ? readSmallTextFileSafe(pathMod.join(depDir, 'package.json'), fsOps) : null);
        if (depTxt) {
          try {
            const depJson = JSON.parse(depTxt);
            localRegistrySpecValid = depJson?.name === pkgName;
            if (!localVersion && typeof depJson?.version === 'string' && depJson.version) {
              localVersion = depJson.version;
            }
          } catch {
            // Malformed dependency manifest keeps localRegistrySpecValid false.
          }
        }
      }
    }
  }

  return {
    source: localSource,
    packageManager: localPm === 'ambiguous' ? 'local-ambiguous' : localPm,
    localPackageManager: localPm,
    localRegistrySpecValid,
    packageName: pkgName,
    npmPackage: pkgName,
    packageDir: projectRoot,
    verifiedWrapper,
    localVersion,
  };
}

function detectGlobalWinNpmInstall(normHit, harness, realTarget, globalNpm, npmBinDirs, ctx, lower) {
  const { appData, fsOps, pathMod } = ctx;
  const p = normHit.path;
  const hitDir = normHit.dir;
  const hitCmd = normHit.command;

  const rawWinNpmBins = Array.isArray(npmBinDirs) ? npmBinDirs : [pathMod.join(appData, 'npm')];
  const winNpmBinKeys = new Set();
  for (const d of rawWinNpmBins) {
    const norm = normalizeSlashPath(d, true);
    if (norm && !isDriveRootOnly(norm)) winNpmBinKeys.add(norm);
    if (typeof fsOps.realpathSync === 'function') {
      try {
        const r = normalizeSlashPath(fsOps.realpathSync(d), true);
        if (r && !isDriveRootOnly(r)) winNpmBinKeys.add(r);
      } catch {
        // Non-existent candidate npm bin dir is skipped when resolving realpath.
      }
    }
  }
  const hitDirNorm = normalizeSlashPath(hitDir, true);
  const hitDirReal = normalizeSlashPath(pathMod.dirname(realTarget), true);
  const isKnownWinNpmDir =
    [...winNpmBinKeys].some(
      (npmBin) =>
        (hitDirNorm && (hitDirNorm === npmBin || hitDirNorm.startsWith(`${npmBin}/`))) ||
        (hitDirReal && (hitDirReal === npmBin || hitDirReal.startsWith(`${npmBin}/`)))
    ) ||
    /(?:^|\/)(?:appdata\/roaming\/npm|nvm4w\/nodejs|nvm\/v[^/]+|fnm\/node-versions\/[^/]+\/installation|fnm_multishells\/[^/]+|program files\/nodejs|scoop\/(?:apps|persist)\/nodejs[^/]*\/[^/]+)(?:\/|$)/.test(
      hitDirNorm
    );

  // Only inspect the SELECTED shim file itself (.cmd / .ps1), never an unrelated same-name sibling next to a native .exe
  let shimPkgName = null;
  let shimText = null;
  const hitExt = (typeof normHit?.ext === 'string' && normHit.ext ? normHit.ext : pathMod.extname(p)).toLowerCase();
  const isSelectedTextShim = hitExt === '.cmd' || hitExt === '.ps1';
  if (hitDir && hitCmd && !lower.includes('/node_modules/.bin/')) {
    const shimFiles = isSelectedTextShim
      ? [p]
      : isKnownWinNpmDir && hitExt === ''
        ? [pathMod.join(hitDir, `${hitCmd}.cmd`), pathMod.join(hitDir, `${hitCmd}.ps1`)]
        : [];
    for (const sf of shimFiles) {
      const txt = readSmallTextFileSafe(sf, fsOps);
      if (!txt) continue;
      const extracted = extractNpmPkgFromShimText(txt, harness?.npmPackages);
      if (extracted) {
        shimPkgName = extracted;
        shimText = txt;
        break;
      }
    }
  }

  // For custom directories outside known npm bin dirs, verify that the target package's manifest actually exists
  // in either hitDir or an explicit target prefix referenced by the shim (prevents forwarding wrappers from mutating C:\Tools).
  let verifiedCustomPrefix = null;
  let verifiedCustomPkgDir = null;
  let verifiedCustomVersion = null;
  if (!isKnownWinNpmDir && shimPkgName) {
    const tryPrefix = (candidatePrefix) => {
      if (!candidatePrefix) return false;
      const candDir = pathMod.join(candidatePrefix, 'node_modules', ...shimPkgName.split('/'));
      const candTxt = readSmallTextFileSafe(pathMod.join(candDir, 'package.json'), fsOps);
      if (!candTxt) return false;
      try {
        const parsed = JSON.parse(candTxt);
        if (parsed?.name && parsed.name !== shimPkgName) return false;
        verifiedCustomPrefix = candidatePrefix;
        verifiedCustomPkgDir = candDir;
        verifiedCustomVersion = typeof parsed?.version === 'string' ? parsed.version : null;
        return true;
      } catch {
        return false;
      }
    };
    if (!tryPrefix(hitDir)) {
      const explicitPrefix = extractExplicitWinNpmPrefixFromShimText(shimText, shimPkgName);
      if (explicitPrefix) tryPrefix(explicitPrefix);
    }
  }

  if (!isKnownWinNpmDir && !verifiedCustomPrefix) return null;

  let pkgName = shimPkgName;
  const effectivePrefix = verifiedCustomPrefix || hitDir;
  let info = pkgName ? findGlobalNpmRecord(globalNpm, pkgName, effectivePrefix) : null;
  if (!pkgName) {
    // Match ONLY a catalog package present in this exact npm prefix (never borrow from another prefix)
    for (const candidate of harness?.npmPackages || []) {
      const matched = findGlobalNpmRecord(globalNpm, candidate, effectivePrefix);
      if (matched) {
        pkgName = sanitizeNpmPkgName(candidate);
        info = matched;
        break;
      }
    }
  }
  let pkgDir = verifiedCustomPkgDir || info?.dir || null;
  let localVersion = verifiedCustomVersion || info?.version || null;
  if (!pkgDir && pkgName && effectivePrefix) {
    const candDir = pathMod.join(effectivePrefix, 'node_modules', ...pkgName.split('/'));
    const candPkgTxt = readSmallTextFileSafe(pathMod.join(candDir, 'package.json'), fsOps);
    if (candPkgTxt) {
      pkgDir = candDir;
      try {
        localVersion = JSON.parse(candPkgTxt)?.version || null;
      } catch {
        // Malformed candidate manifest leaves localVersion null.
      }
    }
  }
  if (!pkgName && isKnownWinNpmDir && !Array.isArray(npmBinDirs) && harness?.npmPackages?.length === 1) {
    // Never infer npm ownership of a standalone .exe binary (e.g. C:\Program Files\nodejs\codex.exe) without a manifest or shim!
    if (hitExt !== '.exe') {
      pkgName = sanitizeNpmPkgName(harness.npmPackages[0]);
    }
  }
  if (hitExt === '.exe' && !pkgName && !pkgDir) {
    // Standalone .exe inside a Node bin dir with no npm package record or manifest -> fall through to native/PATH classification
    return null;
  }
  return {
    source: pkgName ? `npm (${pkgName})` : 'npm global',
    packageManager: 'npm',
    packageName: pkgName,
    npmPackage: pkgName,
    npmPrefix: effectivePrefix,
    packageDir: pkgDir,
    localVersion,
  };
}

function detectGlobalPosixNpmInstall(normHit, harness, realSlash, globalNpm, ctx, slash, lower) {
  const { fsOps, pathMod } = ctx;
  const hitDir = normHit.dir;

  const unixNm = realSlash.match(/\/node_modules\/((?:@[^/]+\/)?[^/]+)(?:\/|$)/);
  if (unixNm && !slash.includes('/node_modules/.bin/')) {
    const pkgName = sanitizeNpmPkgName(unixNm[1]);
    if (pkgName) {
      const idx = realSlash.indexOf(`/node_modules/${pkgName}`);
      const resolvedPkgDir = idx >= 0 ? realSlash.slice(0, idx) + `/node_modules/${pkgName}` : null;
      const info = findGlobalNpmRecord(globalNpm, pkgName, resolvedPkgDir || hitDir);
      let localVersion = info?.version || null;
      let pkgDir = info?.dir || resolvedPkgDir;
      if (!localVersion && pkgDir) {
        const pjTxt = readSmallTextFileSafe(pathMod.join(pkgDir, 'package.json'), fsOps);
        if (pjTxt) {
          try {
            localVersion = JSON.parse(pjTxt)?.version || null;
          } catch {
            // Malformed global npm package.json leaves localVersion null.
          }
        }
      }
      let npmPrefix = null;
      if (pkgDir) {
        const libIdx = pkgDir.lastIndexOf('/lib/node_modules/');
        if (libIdx > 0) npmPrefix = pkgDir.slice(0, libIdx);
      }
      return {
        source: `npm (${pkgName})`,
        packageManager: 'npm',
        packageName: pkgName,
        npmPackage: pkgName,
        npmPrefix,
        packageDir: pkgDir,
        localVersion,
      };
    }
  }

  // POSIX nvm / fnm / ~/.npm-global bin directories (even when symlink wasn't resolved on disk)
  const isPosixNodeMgrBin =
    /(?:^|\/)(?:\.nvm\/versions\/node\/[^/]+|fnm\/node-versions\/[^/]+\/installation|fnm_multishells\/[^/]+|\.npm-global)\/bin\//.test(
      lower
    );
  if (isPosixNodeMgrBin) {
    let pkgName = null;
    let info = null;
    for (const candidate of harness?.npmPackages || []) {
      const matched = findGlobalNpmRecord(globalNpm, candidate, hitDir);
      if (matched) {
        pkgName = sanitizeNpmPkgName(candidate);
        info = matched;
        break;
      }
    }
    if (!pkgName && harness?.npmPackages?.length > 0) {
      pkgName = sanitizeNpmPkgName(harness.npmPackages[0]);
    }
    const npmPrefix = hitDir.endsWith('/bin') ? hitDir.slice(0, -4) : null;
    return {
      source: pkgName ? `npm (${pkgName})` : 'npm global',
      packageManager: 'npm',
      packageName: pkgName,
      npmPackage: pkgName,
      npmPrefix,
      packageDir: info?.dir || null,
      localVersion: info?.version || null,
    };
  }

  return null;
}

function detectManagedPiInstall(normHit, harness, ctx, lower) {
  if (harness?.id !== 'pi' || !lower.includes('/.pi/agent/bin/')) return null;
  const { fsOps, pathMod } = ctx;
  const hitDir = normHit.dir;
  let pkgName = '@earendil-works/pi-coding-agent';
  let localVersion = null;
  try {
    const launcherTxt = readSmallTextFileSafe(pathMod.join(hitDir, 'pi-launcher.js'), fsOps);
    if (launcherTxt) {
      const m = launcherTxt.match(/packageName\s*=\s*["']([^"']+)["']/);
      if (m) pkgName = sanitizeNpmPkgName(m[1]) || pkgName;
    }
    const verTxt = readSmallTextFileSafe(pathMod.join(pathMod.dirname(hitDir), 'install', 'current-version'), fsOps);
    if (verTxt) localVersion = verTxt.trim();
  } catch {
    // Missing or unreadable Pi launcher files keep defaults.
  }
  return {
    source: `managed (${pkgName})`,
    packageManager: 'managed',
    packageName: pkgName,
    npmPackage: pkgName,
    packageDir: pathMod.dirname(hitDir),
    localVersion,
  };
}

function detectFallbackInstallSource(normHit, harness, realSlash, realLower, slash, lower, ctx) {
  const { platform, isWin, env, home, fsOps, pathMod } = ctx;
  const hitDir = normHit.dir;
  const hitCmd = normHit.command;

  // 12. Python tool managers (#632): pipx and `uv tool` both link into ~/.local/bin, so the owner comes
  // from the resolved venv path or the manager's receipt, never from the bin directory alone.
  const owner = detectPythonToolOwner({
    realPath: realSlash,
    pypiPackage: lower.includes('/.local/bin/') ? harness?.pypiPackage : null,
    platform, env, home, fs: fsOps,
  });
  if (owner) {
    const base = { npmPackage: null, packageDir: null, localVersion: null };
    if (owner?.manager === 'pipx') return { ...base, source: 'pipx', packageManager: 'pipx', packageName: owner.packageName };
    if (owner?.manager === 'uv') return { ...base, source: 'uv tool', packageManager: 'uv', packageName: owner.packageName };
    if ('ambiguous' in owner) {
      return { ...base, source: 'python tool (pipx and uv)', packageManager: null, packageName: owner.packageName, pythonToolAmbiguous: true };
    }
  }

  // 13. Check cargo / homebrew (non-node_modules bin under brew prefix) / native standalone installers
  if (lower.includes('/.cargo/bin/')) {
    return { source: 'cargo', packageManager: 'cargo', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  // Only classify as Homebrew when the RESOLVED binary itself stays inside a Homebrew prefix
  // (never treat a user-created symlink in /opt/homebrew/bin pointing to ~/.local/bin/claude as brew-owned).
  if (!isWin && (realLower.includes('/linuxbrew/') || realLower.includes('/opt/homebrew/'))) {
    const brewKind = harness?.brewCask && !harness?.brewFormula ? 'cask' : 'formula';
    const pkgName =
      sanitizeBrewPkgName(brewKind === 'cask' ? harness?.brewCask : harness?.brewFormula) ||
      sanitizeBrewPkgName(harness?.brewFormula || harness?.brewCask) ||
      sanitizeBrewPkgName(hitCmd);
    const brewPrefix = realLower.includes('/opt/homebrew/')
      ? '/opt/homebrew'
      : realLower.includes('/home/linuxbrew/.linuxbrew/')
        ? '/home/linuxbrew/.linuxbrew'
        : null;
    return {
      source: 'homebrew',
      packageManager: 'homebrew',
      packageName: pkgName,
      brewKind,
      brewPrefix,
      npmPackage: null,
      packageDir: null,
      localVersion: null,
    };
  }
  if (lower.includes('/.grok/bin/')) {
    return { source: 'native (~/.grok/bin)', packageManager: 'native', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  if (lower.includes('/.opencode/bin/')) {
    return { source: 'native (~/.opencode/bin)', packageManager: 'native', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  if (lower.includes('/.local/bin/')) {
    return { source: 'native (~/.local/bin)', packageManager: 'native', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  // Factory's Windows installer writes droid to %USERPROFILE%\bin (#632).
  if (isWin && home && toForwardSlash(hitDir).toLowerCase().replace(/\/+$/, '') === `${toForwardSlash(home).toLowerCase().replace(/\/+$/, '')}/bin`) {
    return { source: 'native (~/bin)', packageManager: 'native', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  if (isWin && (lower.includes('/appdata/local/programs/') || lower.includes('/program files/'))) {
    return { source: 'native installer', packageManager: 'native', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  if (isWin && lower.includes('/appdata/local/')) {
    return { source: 'native (LocalAppData)', packageManager: 'native', packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }
  if (!isWin && (slash.startsWith('/usr/local/bin/') || slash.startsWith('/usr/bin/'))) {
    return { source: `system (${pathMod.dirname(slash)})`, packageManager: null, packageName: null, npmPackage: null, packageDir: null, localVersion: null };
  }

  return { source: 'binary on PATH', packageManager: null, packageName: null, npmPackage: null, packageDir: null, localVersion: null };
}

/**
 * @typedef {object} InstallClassification
 * @property {string} source
 * @property {string|null} packageManager
 * @property {string|null} [packageName]
 * @property {string|null} npmPackage
 * @property {string|null} [npmPrefix]
 * @property {string|null} packageDir
 * @property {string|null} localVersion
 * @property {string|null} [brewKind]
 * @property {string|null} [brewPrefix]
 * @property {string|null} [scoopPackage]
 * @property {string|null} [scoopScope]
 * @property {string|null} [localPackageManager]
 * @property {boolean} [localRegistrySpecValid]
 * @property {boolean} [verifiedWrapper]
 * @property {boolean} [voltaRootMismatch]
 * @property {boolean} [managerRootMismatch]
 * @property {string|null} [managedByApp]
 * @property {boolean} [pythonToolAmbiguous]
 */

/**
 * Classify how a binary path was installed and detect its real package/version metadata.
 * @returns {InstallClassification}
 */
export function classifyInstall(hit, harness, globalNpm = new Map(), npmBinDirs = null, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const env =
    opts.env && typeof opts.env === 'object'
      ? opts.env
      : opts.platform || opts.homeDir
        ? {}
        : process.env;
  const home = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : HOME;
  const localAppData =
    typeof opts.localAppData === 'string' && opts.localAppData.trim()
      ? opts.localAppData.trim()
      : env.LOCALAPPDATA || (isWin ? path.win32.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  const appData =
    typeof opts.appData === 'string' && opts.appData.trim()
      ? opts.appData.trim()
      : env.APPDATA || (isWin ? path.win32.join(home, 'AppData', 'Roaming') : APPDATA);
  const fsOps = opts.fs || fs;
  const pathMod = isWin ? path.win32 : path.posix;

  const p = String(hit?.path || '');
  const hitDir = String(hit?.dir || (p ? pathMod.dirname(p) : ''));
  const hitCmd = String(hit?.command || (p ? pathMod.basename(p).replace(/\.(?:exe|cmd|bat|ps1)$/i, '') : ''));
  const normHit = { ...hit, path: p, dir: hitDir, command: hitCmd };
  const slash = toForwardSlash(p);
  const lower = slash.toLowerCase();

  let realTarget = p;
  try {
    if (typeof fsOps.realpathSync === 'function' && p) {
      realTarget = fsOps.realpathSync(p);
    }
  } catch {
    // Missing or virtual path falls back to unresolved hit path.
  }
  const realSlash = toForwardSlash(realTarget);
  const realLower = realSlash.toLowerCase();

  const ctx = { platform, isWin, env, home, localAppData, appData, fsOps, pathMod };

  // 1. Check VS Code copilot shim
  if (lower.includes('copilot-shim')) {
    return {
      source: 'VS Code shim',
      packageManager: 'ide-extension',
      managedByApp: 'VS Code',
      npmPackage: null,
      packageDir: null,
      localVersion: null,
    };
  }

  // 2. Check Scoop installs (Windows: ~/scoop/shims, ~/scoop/apps/<pkg>, $SCOOP, $SCOOP_GLOBAL)
  const scoopMeta = detectScoopInstall(normHit, harness, realTarget, ctx);
  if (scoopMeta) return scoopMeta;

  // 3. Check WinGet installs (Windows: WinGet/Links, WinGet/Packages/<PkgId>_...)
  const wingetMeta = detectWingetInstall(normHit, harness, realTarget, ctx);
  if (wingetMeta) return wingetMeta;

  const hitNorm = normalizeSlashPath(p, isWin);
  const hitDirNormCase = normalizeSlashPath(hitDir, isWin);
  const isLocalNodeModulesBin = lower.includes('/node_modules/.bin/');

  // 4. Check version-manager & global JS package-manager shims BEFORE Homebrew Cellar so
  // Homebrew-installed Volta / mise / asdf / pnpm / bun shims stay owned by their manager
  // rather than resolving into Cellar/<manager> as a Homebrew formula.
  if (!isLocalNodeModulesBin) {
    const vmMeta = detectVersionManagerOrGlobalJsPm(normHit, harness, ctx, hitNorm, hitDirNormCase, lower);
    if (vmMeta) return vmMeta;
  }

  // 5. Check Homebrew Cellar / Caskroom BEFORE POSIX node_modules so Node-based Brew formulas stay homebrew
  const brewCellarMeta = detectHomebrewCellarOrCaskInstall(normHit, harness, realTarget, ctx);
  if (brewCellarMeta) return brewCellarMeta;

  // 6. Check desktop app bundles (WindowsApps, macOS .app, Electron resources) & IDE extensions
  const bundleMeta = detectAppBundleOrIdeExtension(normHit, harness, realTarget, ctx);
  if (bundleMeta) return bundleMeta;

  // 7. Check local node_modules/.bin (e.g., AppData\Local\opencode2\node_modules\.bin or a project's .bin)
  const localMeta = detectLocalNodeModulesInstall(normHit, harness, realSlash, ctx);
  if (localMeta) return localMeta;

  // 8. Check global npm bin (Windows %APPDATA%\npm, nvm-windows, fnm, Scoop-hosted Node, verified custom prefixes; POSIX node_modules / nvm / fnm / npm-global)
  const npmMeta = isWin
    ? detectGlobalWinNpmInstall(normHit, harness, realTarget, globalNpm, npmBinDirs, ctx, lower)
    : detectGlobalPosixNpmInstall(normHit, harness, realSlash, globalNpm, ctx, slash, lower);
  if (npmMeta) return npmMeta;

  // 11. Check managed Pi launcher (~/.pi/agent/bin/pi.cmd)
  const piMeta = detectManagedPiInstall(normHit, harness, ctx, lower);
  if (piMeta) return piMeta;

  // 12–13. Python tool managers, cargo, non-cellar homebrew, native dirs, system dirs, and fallback
  return detectFallbackInstallSource(normHit, harness, realSlash, realLower, slash, lower, ctx);
}
