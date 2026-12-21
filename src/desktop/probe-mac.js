import fs from 'node:fs';
import path from 'node:path';
import { getHostArch, readMachOArch, evaluateArchMatch } from '../arch.js';
import { getEffectiveDesktopCatalog } from './catalog.js';
import { withCompanionBinaries, withCompanionBinariesAsync } from './companions.js';
import { parseInfoPlist } from './plist.js';
import {
  HOME,
  buildDesktopArchNote,
  buildStampDesktopApp,
  cleanVersion,
  createAbortedDesktopResult,
  createUninstalledDesktopApp,
  readBoundedFileBuffer,
  readDesktopStampVersion,
  yieldToEventLoop,
} from './shared.js';

const MAX_ELECTRON_PKG_BYTES = 512 * 1024;
const MAC_DIR_YIELD_BATCH = 16;
const MAC_CATALOG_YIELD_BATCH = 4;

/**
 * Check whether a macOS `.app` bundle's `CFBundleIdentifier` matches an entry's allowlist.
 * Returns true when no allowlist is configured (unambiguous `.app` names); fails closed when an
 * allowlist is configured and `bundleId` is missing or does not match.
 */
export function matchesMacBundleIdAllowlist(bundleId, allowlist) {
  if (!Array.isArray(allowlist) || allowlist.length === 0) return true;
  if (typeof bundleId !== 'string' || !bundleId.trim()) return false;
  const idLower = bundleId.trim().toLowerCase();
  for (const rawPattern of allowlist) {
    const pat = String(rawPattern || '').trim().toLowerCase();
    if (!pat) continue;
    if (pat.endsWith('.*') || pat.endsWith('-*')) {
      const prefix = pat.slice(0, -1);
      if (idLower.startsWith(prefix) && idLower.length > prefix.length) return true;
    } else if (idLower === pat) {
      return true;
    }
  }
  return false;
}

/**
 * Verify a macOS `.app` bundle's `CFBundleIdentifier` against an allowlist using TOCTOU-safe
 * single-FD `Info.plist` reading (`parseInfoPlist`).
 */
export function verifyMacAppBundleIdentity(appPath, entryOrAllowlist, opts = {}) {
  const signal = opts?.signal || null;
  if (signal?.aborted) {
    return { allowed: false, bundleId: null, verified: false, aborted: true };
  }
  const allowlist = Array.isArray(entryOrAllowlist) ? entryOrAllowlist : entryOrAllowlist?.macBundleIds;
  if (!Array.isArray(allowlist) || allowlist.length === 0) {
    return { allowed: true, bundleId: opts?.plistMeta?.bundleId || null, verified: false };
  }
  let plistMeta = opts?.plistMeta;
  if (plistMeta === undefined) {
    if (!appPath || typeof appPath !== 'string') {
      return { allowed: false, bundleId: null, verified: true };
    }
    const plistPath = path.join(appPath, 'Contents', 'Info.plist');
    plistMeta = parseInfoPlist(plistPath, {
      fs: opts?.fs || fs,
      platform: opts?.platform || 'darwin',
      spawnSync: opts?.spawnSync,
      strictSingleRead: true,
      signal,
    });
  }
  if (!plistMeta || plistMeta.fromBoundedBytes !== true) {
    return { allowed: false, bundleId: null, verified: true };
  }
  const bundleId = plistMeta.bundleId || null;
  return {
    allowed: matchesMacBundleIdAllowlist(bundleId, allowlist),
    bundleId,
    verified: true,
  };
}

function isSafeSinglePathSegment(name) {
  if (typeof name !== 'string') return false;
  const trimmed = name.trim();
  if (!trimmed || trimmed === '.' || trimmed === '..') return false;
  if (trimmed.includes('/') || trimmed.includes('\\') || trimmed.includes('\0')) return false;
  return path.basename(trimmed) === trimmed;
}

function resolveMacBundleExecutable(appPath, executableName, fsOps = fs) {
  const macOsDir = path.join(appPath, 'Contents', 'MacOS');
  const resolvedMacOsDir = path.resolve(macOsDir);

  const tryCandidate = (name) => {
    if (!isSafeSinglePathSegment(name)) return null;
    const candidate = path.join(macOsDir, name);
    const rel = path.relative(resolvedMacOsDir, path.resolve(candidate));
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    try {
      if (fsOps.existsSync(candidate) && fsOps.statSync(candidate).isFile()) {
        return candidate;
      }
    } catch { /* ignore unreadable candidate inside Contents/MacOS */ }
    return null;
  };

  if (executableName) {
    const direct = tryCandidate(executableName);
    if (direct) return direct;
  }

  // Fallback to bundle stem (e.g. Claude.app -> Contents/MacOS/Claude) or Electron
  const stem = path.basename(appPath).replace(/\.app$/i, '');
  const byStem = tryCandidate(stem);
  if (byStem) return byStem;

  const byElectron = tryCandidate('Electron');
  if (byElectron) return byElectron;

  try {
    if (fsOps.existsSync(macOsDir)) {
      const files = fsOps.readdirSync(macOsDir).filter((f) => {
        if (!isSafeSinglePathSegment(f)) return false;
        try {
          return fsOps.statSync(path.join(macOsDir, f)).isFile();
        } catch {
          return false;
        }
      });
      if (files.length === 1) {
        return path.join(macOsDir, files[0]);
      }
    }
  } catch { /* ignore unreadable Contents/MacOS directory */ }

  return null;
}

function readMacElectronFallbackVersion(appPath, fsOps = fs) {
  const pkgPath = path.join(appPath, 'Contents', 'Resources', 'app', 'package.json');
  const buf = readBoundedFileBuffer(pkgPath, MAX_ELECTRON_PKG_BYTES, fsOps);
  if (!buf) return null;
  try {
    const pkg = JSON.parse(buf.toString('utf8'));
    if (pkg?.version) return cleanVersion(pkg.version);
  } catch { /* ignore malformed Electron Resources/app/package.json */ }
  return null;
}

function hasMacBundleEvidence(appPath, fsOps = fs) {
  try {
    const plistStat = fsOps.statSync(path.join(appPath, 'Contents', 'Info.plist'));
    if (plistStat.isFile()) return true;
  } catch { /* Info.plist absent or inaccessible; fall back to checking Contents/MacOS */ }
  try {
    const macOsDir = path.join(appPath, 'Contents', 'MacOS');
    if (fsOps.statSync(macOsDir).isDirectory()) {
      for (const f of fsOps.readdirSync(macOsDir)) {
        if (!isSafeSinglePathSegment(f)) continue;
        try {
          if (fsOps.statSync(path.join(macOsDir, f)).isFile()) return true;
        } catch { /* skip unreadable file inside Contents/MacOS */ }
      }
    }
  } catch { /* Contents/MacOS absent or inaccessible */ }
  return false;
}

function classifyMacAppSource(appDir, home) {
  const normDir = String(appDir || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const normHomeApps = path.join(home, 'Applications').replace(/\\/g, '/').replace(/\/+$/, '');
  if (normDir === '/Applications') return '/Applications';
  if (normDir === normHomeApps) return '~/Applications';
  return 'macOS App';
}

function indexMacAppDirent(dir, dirent, source, fsOps, index) {
  if (!dirent?.name?.toLowerCase().endsWith('.app')) return;
  const fullPath = path.join(dir, dirent.name);
  let isDir = dirent.isDirectory();
  if (!isDir && dirent.isSymbolicLink()) {
    try {
      isDir = fsOps.statSync(fullPath).isDirectory();
    } catch {
      isDir = false;
    }
  }
  if (isDir && hasMacBundleEvidence(fullPath, fsOps)) {
    index.set(dirent.name.toLowerCase(), { name: dirent.name, fullPath, source });
  }
}

function evaluateMacCatalogEntry(entry, ctx) {
  const {
    dirIndexes,
    fsOps,
    home,
    hostArch,
    macPlatform,
    readMachOFn,
    openBin,
    ollamaBins,
    spawnSync: spawnSyncOpt,
    signal,
  } = ctx;

  if (signal?.aborted) return null;
  let foundApp = null;
  let foundMeta = null;
  let foundExec = null;
  let fallbackCandidate = null;

  const needsBundleVerification = Array.isArray(entry.macBundleIds) && entry.macBundleIds.length > 0;

  for (const index of dirIndexes) {
    if (signal?.aborted) return null;
    for (const appName of entry.macAppNames || []) {
      if (signal?.aborted) return null;
      const hit = index.get(appName.toLowerCase());
      if (!hit) continue;
      const plistPath = path.join(hit.fullPath, 'Contents', 'Info.plist');
      const plistMeta = parseInfoPlist(plistPath, {
        fs: fsOps,
        platform: macPlatform,
        spawnSync: spawnSyncOpt,
        strictSingleRead: needsBundleVerification,
        signal,
      });
      if (signal?.aborted) return null;
      if (needsBundleVerification) {
        const identity = verifyMacAppBundleIdentity(hit.fullPath, entry.macBundleIds, { plistMeta, signal });
        if (signal?.aborted) return null;
        if (!identity.allowed) continue;
      }
      const execPath = resolveMacBundleExecutable(hit.fullPath, plistMeta?.executable || null, fsOps);
      if (execPath) {
        foundApp = hit;
        foundMeta = plistMeta;
        foundExec = execPath;
        break;
      }
      if (!fallbackCandidate) {
        fallbackCandidate = { hit, plistMeta };
      }
    }
    if (foundApp) break;
  }

  if (signal?.aborted) return null;

  if (!foundApp && fallbackCandidate) {
    foundApp = fallbackCandidate.hit;
    foundMeta = fallbackCandidate.plistMeta;
    foundExec = null;
  }

  const macStamp = entry.id === 'hermes-desktop' ? path.join(home, '.hermes', 'desktop-build-stamp.json') : null;

  if (foundApp) {
    const machArch = foundExec ? readMachOFn(foundExec) : null;
    const archEval = evaluateArchMatch(machArch, hostArch, { platform: macPlatform });
    const version =
      foundMeta?.version ||
      readMacElectronFallbackVersion(foundApp.fullPath, fsOps) ||
      readDesktopStampVersion(macStamp, fsOps) ||
      (foundMeta?.placeholderVersion ? null : 'installed');

    const archNote = buildDesktopArchNote(entry, archEval, { platform: macPlatform });
    return {
      ...entry,
      installed: true,
      version,
      source: foundApp.source,
      installPath: foundApp.fullPath,
      bundleId: foundMeta?.bundleId || null,
      bundleExecutable: foundExec,
      arch: archEval.arch,
      hostArch: archEval.hostArch,
      archStatus: archEval.status,
      archMismatch: archEval.mismatch,
      archLabel: archEval.label,
      archNote,
      arm64Note: archNote,
      launchAction: foundExec
        ? {
            type: 'cmd',
            cmd: openBin,
            args: ['-a', foundApp.fullPath],
            label: `Launch ${entry.name}`,
          }
        : null,
    };
  }

  // Standalone macOS runtime fallback (including CLI-only Ollama installs).
  if (entry.id === 'ollama' || entry.knowledgeBins?.length) {
    const defaults = Array.isArray(ollamaBins)
      ? ollamaBins
      : ['/opt/homebrew/bin/ollama', '/usr/local/bin/ollama', path.join(home, '.local', 'bin', 'ollama')];
    const bins = [...(entry.knowledgeBins || []), ...(entry.id === 'ollama' ? defaults : [])];
    for (const bin of bins) {
      if (signal?.aborted) return null;
      try {
        if (!fsOps.existsSync(bin) || !fsOps.statSync(bin).isFile()) continue;
        const machArch = readMachOFn(bin);
        const archEval = evaluateArchMatch(machArch, hostArch, { platform: macPlatform });
        const normBin = bin.replace(/\\/g, '/');
        let resolvedBin = normBin;
        try {
          resolvedBin = fsOps.realpathSync(bin).replace(/\\/g, '/');
        } catch { /* keep normalized candidate path when realpath fails */ }
        const isHomebrew =
          normBin.startsWith('/opt/homebrew/') ||
          resolvedBin.includes('/Cellar/') ||
          resolvedBin.includes('/homebrew/');
        const binSource = isHomebrew ? 'Homebrew' : 'macOS binary';
        const archNote = buildDesktopArchNote(entry, archEval, { platform: macPlatform });
        return {
          ...entry,
          installed: true,
          version: 'installed',
          source: binSource,
          installPath: bin,
          arch: archEval.arch,
          hostArch: archEval.hostArch,
          archStatus: archEval.status,
          archMismatch: archEval.mismatch,
          archLabel: archEval.label,
          archNote,
          arm64Note: archNote,
          launchAction: null,
        };
      } catch { /* skip inaccessible macOS binary candidate */ }
    }
  }

  // Hermes desktop local build stamp on macOS (~/.hermes/desktop-build-stamp.json)
  if (macStamp && fsOps.existsSync(macStamp)) {
    return buildStampDesktopApp(entry, macStamp, hostArch, fsOps);
  }

  return createUninstalledDesktopApp(entry, hostArch);
}

/**
 * Scan macOS `/Applications` and `~/Applications` for companion AI `.app` bundles,
 * parsing `Contents/Info.plist` for version/executable and inspecting Mach-O architecture.
 */
export function scanMacDesktopApps(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedDesktopResult();

  const fsOps = opts.fs || fs;
  const home = opts.home || HOME;
  const hostArch = opts.hostArch || getHostArch();
  const readMachOFn = typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch;
  const appDirs = Array.isArray(opts.appDirs)
    ? opts.appDirs
    : ['/Applications', path.join(home, 'Applications')];
  const openBin = typeof opts.openBin === 'string' && opts.openBin ? opts.openBin : '/usr/bin/open';
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : getEffectiveDesktopCatalog({ ...opts, platform: 'darwin' });

  const dirIndexes = [];
  for (const dir of appDirs) {
    if (signal?.aborted) return createAbortedDesktopResult();
    const index = new Map();
    const source = classifyMacAppSource(dir, home);
    try {
      if (!fsOps.existsSync(dir)) continue;
      for (const dirent of fsOps.readdirSync(dir, { withFileTypes: true })) {
        if (signal?.aborted) return createAbortedDesktopResult();
        indexMacAppDirent(dir, dirent, source, fsOps, index);
      }
    } catch { /* skip unreadable macOS Applications directory */ }
    if (index.size > 0) dirIndexes.push(index);
  }

  if (signal?.aborted) return createAbortedDesktopResult();
  const ctx = {
    dirIndexes,
    fsOps,
    home,
    hostArch,
    macPlatform: opts.platform || 'darwin',
    readMachOFn,
    openBin,
    ollamaBins: opts.ollamaBins,
    spawnSync: opts.spawnSync,
    signal,
  };

  const apps = [];
  for (const entry of catalog) {
    if (signal?.aborted) return createAbortedDesktopResult();
    const evaluated = evaluateMacCatalogEntry(entry, ctx);
    if (!evaluated || signal?.aborted) return createAbortedDesktopResult();
    apps.push(evaluated);
  }

  const macPathEnv = opts.pathEnv !== undefined ? opts.pathEnv : opts.fs ? '' : process.env.PATH || '';
  const finalApps = withCompanionBinaries(apps, {
    platform: ctx.macPlatform,
    fs: fsOps,
    home,
    hostArch,
    readMachOArch: readMachOFn,
    pathEnv: macPathEnv,
    env: opts.env,
    sandboxRoot: opts.sandboxRoot,
    spawnSync: opts.spawnSync,
    noExec: opts.noExec,
    signal,
  });
  if (signal?.aborted) return createAbortedDesktopResult();

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: true,
  };
}

export async function scanMacDesktopAppsAsync(opts = {}) {
  const signal = opts.signal || null;
  if (signal?.aborted) return createAbortedDesktopResult();

  const fsOps = opts.fs || fs;
  const home = opts.home || HOME;
  const hostArch = opts.hostArch || getHostArch();
  const readMachOFn = typeof opts.readMachOArch === 'function' ? opts.readMachOArch : readMachOArch;
  const appDirs = Array.isArray(opts.appDirs)
    ? opts.appDirs
    : ['/Applications', path.join(home, 'Applications')];
  const openBin = typeof opts.openBin === 'string' && opts.openBin ? opts.openBin : '/usr/bin/open';
  const catalog = Array.isArray(opts.catalog) ? opts.catalog : getEffectiveDesktopCatalog({ ...opts, platform: 'darwin' });

  const dirIndexes = [];
  let workUnits = 0;
  for (const dir of appDirs) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (workUnits > 0 && workUnits % MAC_DIR_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    workUnits++;
    const index = new Map();
    const source = classifyMacAppSource(dir, home);
    try {
      if (!fsOps.existsSync(dir)) continue;
      const dirents = fsOps.readdirSync(dir, { withFileTypes: true });
      for (const dirent of dirents) {
        if (signal?.aborted) return createAbortedDesktopResult();
        if (workUnits > 0 && workUnits % MAC_DIR_YIELD_BATCH === 0) {
          await yieldToEventLoop();
          if (signal?.aborted) return createAbortedDesktopResult();
        }
        workUnits++;
        indexMacAppDirent(dir, dirent, source, fsOps, index);
      }
    } catch { /* skip unreadable macOS Applications directory */ }
    if (index.size > 0) dirIndexes.push(index);
  }

  if (signal?.aborted) return createAbortedDesktopResult();
  const ctx = {
    dirIndexes,
    fsOps,
    home,
    hostArch,
    macPlatform: opts.platform || 'darwin',
    readMachOFn,
    openBin,
    ollamaBins: opts.ollamaBins,
    spawnSync: opts.spawnSync,
    signal,
  };

  const apps = [];
  for (let i = 0; i < catalog.length; i++) {
    if (signal?.aborted) return createAbortedDesktopResult();
    if (i > 0 && i % MAC_CATALOG_YIELD_BATCH === 0) {
      await yieldToEventLoop();
      if (signal?.aborted) return createAbortedDesktopResult();
    }
    const evaluated = evaluateMacCatalogEntry(catalog[i], ctx);
    if (!evaluated || signal?.aborted) return createAbortedDesktopResult();
    apps.push(evaluated);
  }

  const macPathEnv = opts.pathEnv !== undefined ? opts.pathEnv : opts.fs ? '' : process.env.PATH || '';
  const finalApps = await withCompanionBinariesAsync(apps, {
    platform: ctx.macPlatform,
    fs: fsOps,
    home,
    hostArch,
    readMachOArch: readMachOFn,
    pathEnv: macPathEnv,
    env: opts.env,
    sandboxRoot: opts.sandboxRoot,
    spawnSync: opts.spawnSync,
    noExec: opts.noExec,
    signal,
  });
  if (signal?.aborted) return createAbortedDesktopResult();

  return {
    apps: finalApps,
    installed: finalApps.filter((a) => a.installed),
    appxAvailable: true,
  };
}
