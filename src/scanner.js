import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { HARNESS_CATALOG, getEffectiveCatalog, normalizeSupportTier } from './catalog.js';
import { loadConfig } from './config.js';
import { getHostArch, detectHarnessArch, evaluateArchMatch, inspectShebangRuntime } from './arch.js';
import { IS_WIN, IS_WSL, getPlatformLabel, isHomebrewCellarPath, normalizeFsPath } from './platform.js';
import { isWslInteropDir, partitionWslPathDirs } from './inventory-cache.js';
import { hasCacheWipeOccurred, isExecutableFile, readCacheWipeMarker, withCacheWipeLock } from './fs-safe.js';
import { captureSubprocess } from './subprocess.js';
import {
  buildSafeCmdBatchArgs,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
} from './updater.js';
import {
  getVersionCachePath,
  readVersionCache,
  getCachedInstalledVersion,
  recordInstalledVersionCache,
  hydrateHarnessesFromVersionCache,
} from './versions.js';
import { getLocalCacheWipeGeneration, isOfflineMode } from './net.js';
import { detectPythonToolOwner, sanitizePythonPkgName } from './python-tool-owner.js';
import { SAFE_NPM_PKG_RE, sanitizeNpmPkgName, sanitizeScoopPkgName, sanitizeWingetPackageId, sanitizeBrewPkgName } from './package-names.js';
export { sanitizeNpmPkgName, sanitizeWingetPackageId, sanitizeBrewPkgName };
import { resolveHarnessInstallSpec } from './install-spec.js';
import { getReproOverlayHarnesses, isConfinedSandboxExecutable, resolveSandboxedDiscoveryRoots } from './repro/overlay.js';

const HOME = os.homedir();
const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';

function normalizeDir(dir) {
  return normalizeFsPath(dir);
}

function isWindowsMountInWsl(dir) {
  return isWslInteropDir(dir, { isWsl: IS_WSL });
}

function getPathDirInfo(pathDirsOverride = null) {
  const rawDirs = Array.isArray(pathDirsOverride)
    ? pathDirsOverride
    : (process.env.PATH || process.env.Path || '').split(path.delimiter).filter(Boolean);
  // WSL: probe native Linux dirs only. `/mnt/<drive>` Windows-interop dirs (drvfs, 10-50x slower to stat)
  // are partitioned out and never probed synchronously during a host scan (#260).
  const { native } = partitionWslPathDirs(rawDirs, { isWsl: IS_WSL });
  const dirs = [];
  const dirSet = new Set();
  for (const cleaned of native) {
    const norm = normalizeDir(cleaned);
    if (!norm || dirSet.has(norm)) continue;
    dirSet.add(norm);
    dirs.push(cleaned);
  }
  return { dirs, dirSet };
}

/**
 * Resolve optional discovery-root overrides for `scanHostHarnesses` / `scanHostHarnessesFast`
 * so benchmarks and tests can run against fixture-only roots with zero host directory leakage.
 */
// HM_DISABLE_HOST_DISCOVERY=1 lets sandboxed runs (the CLI matrix, #373) scan nothing on the host, so
// mutating commands such as `hm repair --all` or `hm clean --all` can never reach a real installation.
function hostDiscoveryDisabledByEnv() {
  return /^(?:1|true|yes)$/i.test(String(process.env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}

function resolveDiscoveryRoots(opts = {}) {
  const sandboxed = resolveSandboxedDiscoveryRoots(opts);
  if (sandboxed) return sandboxed;
  const dr = opts?.discoveryRoots && typeof opts.discoveryRoots === 'object' ? opts.discoveryRoots : null;
  const envDisabled = hostDiscoveryDisabledByEnv();
  const isolateHost = Boolean(opts?.disableHostDiscoveryRoots || dr || envDisabled);

  const pathDirs = Array.isArray(opts?.pathDirs)
    ? opts.pathDirs
    : Array.isArray(dr?.pathDirs)
      ? dr.pathDirs
      : isolateHost
        ? []
        : null;

  const knownBinDirs = Array.isArray(opts?.knownBinDirs)
    ? opts.knownBinDirs
    : Array.isArray(dr?.knownBinDirs)
      ? dr.knownBinDirs
      : isolateHost
        ? []
        : null;

  const rawNpmPrefixDirs = Array.isArray(opts?.npmPrefixDirs)
    ? opts.npmPrefixDirs
    : Array.isArray(dr?.npmPrefixDirs)
      ? dr.npmPrefixDirs
      : null;

  const rawNpmNodeModulesDirs = Array.isArray(opts?.npmNodeModulesDirs)
    ? opts.npmNodeModulesDirs
    : Array.isArray(dr?.npmNodeModulesDirs)
      ? dr.npmNodeModulesDirs
      : null;

  const artifactDirs = Array.isArray(opts?.artifactDirs)
    ? opts.artifactDirs
    : Array.isArray(dr?.artifactDirs)
      ? dr.artifactDirs
      : isolateHost
        ? []
        : null;

  let npmRoots = null;
  let npmBinDirs = null;
  if (rawNpmNodeModulesDirs !== null || rawNpmPrefixDirs !== null || isolateHost) {
    npmRoots = [];
    npmBinDirs = [];
    for (const prefix of rawNpmPrefixDirs || []) {
      if (typeof prefix !== 'string' || !prefix.trim()) continue;
      const p = prefix.trim();
      if (IS_WIN) {
        npmRoots.push(path.join(p, 'node_modules'));
        npmBinDirs.push(p);
      } else {
        npmRoots.push(path.join(p, 'lib', 'node_modules'));
        npmBinDirs.push(path.join(p, 'bin'));
      }
    }
    for (const nmDir of rawNpmNodeModulesDirs || []) {
      if (typeof nmDir !== 'string' || !nmDir.trim()) continue;
      const d = nmDir.trim();
      npmRoots.push(d);
      const norm = d.replace(/\\/g, '/').replace(/\/+$/, '');
      if (IS_WIN) {
        npmBinDirs.push(path.dirname(d));
      } else if (norm.endsWith('/lib/node_modules')) {
        npmBinDirs.push(path.resolve(d, '..', '..', 'bin'));
      } else {
        npmBinDirs.push(path.dirname(d));
      }
    }
  }

  return {
    isolateHost,
    pathDirs,
    knownBinDirs,
    npmRoots,
    npmBinDirs,
    artifactDirs,
  };
}

function resolveRealPathLower(filePath) {
  if (!filePath) return '';
  try {
    const real = fs.realpathSync(filePath);
    return IS_WIN ? real.toLowerCase() : real;
  } catch {
    return normalizeDir(filePath);
  }
}

function listNvmBinDirs() {
  const root = path.join(HOME, '.nvm', 'versions', 'node');
  try {
    if (!fs.existsSync(root)) return [];
    return fs
      .readdirSync(root, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name)
      .sort((a, b) => b.localeCompare(a, undefined, { numeric: true }))
      .map((ver) => path.join(root, ver, 'bin'));
  } catch {
    return [];
  }
}

function normalizeSafeAbsoluteRootDir(raw, isWin) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || /[\x00-\x1f\x7f]/.test(trimmed)) return null;
  if (isWin) {
    if (!/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return null;
    if (/(?:^|[\\/])\.\.(?:[\\/]|$)/.test(trimmed)) return null;
    const normalized = path.win32.normalize(trimmed).replace(/[\\/]+$/, '');
    if (!/^[A-Za-z]:\\.+/.test(normalized)) return null;
    return normalized;
  }
  if (trimmed.includes('\\') || !trimmed.startsWith('/') || trimmed.startsWith('//')) return null;
  if (/(?:^|\/)\.\.(?:\/|$)/.test(trimmed)) return null;
  const normalized = path.posix.normalize(trimmed).replace(/\/+$/, '');
  if (!normalized || normalized === '/' || !normalized.startsWith('/')) return null;
  return normalized;
}

const TRUSTED_HOMEBREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);
const SCOOP_RUNTIME_PACKAGE_NAMES = new Set([
  'nodejs',
  'nodejs-lts',
  'nodejs-nightly',
  'nvm',
  'fnm',
  'volta',
  'pnpm',
  'bun',
  'yarn',
  'python',
  'uv',
]);

/**
 * Standard install locations checked first for off-PATH & orphaned harness detection (Windows + Linux/WSL/macOS).
 */
export function getKnownInstallDirs(harness = null, opts = {}) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const isWin = platform === 'win32';
  const isMac = platform === 'darwin';
  const home = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : HOME;
  const env =
    opts.env && typeof opts.env === 'object'
      ? opts.env
      : !opts.platform && !opts.homeDir
        ? process.env
        : {};
  const localAppData =
    typeof opts.localAppData === 'string' && opts.localAppData.trim()
      ? opts.localAppData.trim()
      : env.LOCALAPPDATA || (isWin ? path.win32.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  const appData =
    typeof opts.appData === 'string' && opts.appData.trim()
      ? opts.appData.trim()
      : env.APPDATA || (isWin ? path.win32.join(home, 'AppData', 'Roaming') : APPDATA);
  const programFiles =
    typeof opts.programFiles === 'string' && opts.programFiles.trim()
      ? opts.programFiles.trim()
      : env.ProgramFiles || PROGRAM_FILES;
  const joinPath = isWin ? path.win32.join : path.posix.join;

  const envScoop = normalizeSafeAbsoluteRootDir(env.SCOOP, true);
  const envScoopGlobal = normalizeSafeAbsoluteRootDir(env.SCOOP_GLOBAL, true);
  const scoopShimDirs = isWin
    ? [
        envScoop ? joinPath(envScoop, 'shims') : null,
        envScoopGlobal ? joinPath(envScoopGlobal, 'shims') : null,
        joinPath(home, 'scoop', 'shims'),
        'C:\\ProgramData\\scoop\\shims',
      ].filter(Boolean)
    : [];

  const envPnpm = normalizeSafeAbsoluteRootDir(env.PNPM_HOME, isWin);
  const pnpmDir = envPnpm
    ? envPnpm
    : isWin
      ? joinPath(localAppData, 'pnpm')
      : isMac
        ? joinPath(home, 'Library', 'pnpm')
        : joinPath(home, '.local', 'share', 'pnpm');

  const envVolta = normalizeSafeAbsoluteRootDir(env.VOLTA_HOME, isWin);
  const voltaBinDir = envVolta
    ? joinPath(envVolta, 'bin')
    : isWin
      ? joinPath(localAppData, 'Volta', 'bin')
      : joinPath(home, '.volta', 'bin');

  const envBun = normalizeSafeAbsoluteRootDir(env.BUN_INSTALL, isWin);
  const bunBinDir = envBun ? joinPath(envBun, 'bin') : joinPath(home, '.bun', 'bin');

  const candidates = isWin
    ? [
        joinPath(home, '.local', 'bin'),
        joinPath(localAppData, 'agy', 'bin'),
        joinPath(localAppData, 'hermes', 'bin'),
        joinPath(localAppData, 'Programs', 'OpenAI', 'Codex', 'bin'),
        joinPath(home, '.pi', 'agent', 'bin'),
        joinPath(home, '.grok', 'bin'),
        joinPath(localAppData, 'opencode2', 'node_modules', '.bin'),
        joinPath(home, '.herdr', 'packages', 'standalone', 'current'),
        joinPath(localAppData, 'Programs', 'Herdr', 'bin'),
        joinPath(appData, 'npm'),
        pnpmDir,
        voltaBinDir,
        bunBinDir,
        joinPath(home, '.cargo', 'bin'),
        ...scoopShimDirs,
        joinPath(localAppData, 'Microsoft', 'WinGet', 'Links'),
        joinPath(programFiles, 'WinGet', 'Links'),
        joinPath(programFiles, 'cursor', 'resources', 'app', 'bin'),
        joinPath(localAppData, 'Programs', 'cursor', 'resources', 'app', 'bin'),
        joinPath(localAppData, 'Programs', 'Windsurf', 'bin'),
        joinPath(localAppData, 'Programs', 'Microsoft VS Code', 'bin', 'copilot-shim'),
        joinPath(localAppData, 'Programs', 'Goose', 'bin'),
      ]
    : [
        joinPath(home, '.local', 'bin'),
        joinPath(home, '.opencode', 'bin'),
        joinPath(home, '.npm-global', 'bin'),
        pnpmDir,
        bunBinDir,
        joinPath(home, '.cargo', 'bin'),
        voltaBinDir,
        joinPath(home, '.local', 'share', 'mise', 'shims'),
        joinPath(home, '.asdf', 'shims'),
        joinPath(home, '.local', 'share', 'fnm', 'aliases', 'default', 'bin'),
        joinPath(home, '.nvm', 'current', 'bin'),
        ...(!opts.platform && !opts.homeDir ? listNvmBinDirs() : []),
        ...(!opts.platform ? [path.dirname(process.execPath)] : []),
        joinPath(home, '.pi', 'agent', 'bin'),
        joinPath(home, '.grok', 'bin'),
        joinPath(home, '.herdr', 'packages', 'standalone', 'current'),
        joinPath(home, '.hermes', 'bin'),
        ...(isMac
          ? [
              '/Applications/Cursor.app/Contents/Resources/app/bin',
              '/Applications/Visual Studio Code.app/Contents/Resources/app/bin',
              '/Applications/Windsurf.app/Contents/Resources/app/bin',
              '/Applications/Antigravity.app/Contents/Resources/app/bin',
            ]
          : []),
        '/usr/local/bin',
        '/usr/bin',
        // `/home` is an autofs mount on macOS: each miss under it costs tens of milliseconds.
        ...(isMac ? [] : ['/home/linuxbrew/.linuxbrew/bin']),
        '/opt/homebrew/bin',
        '/snap/bin',
      ];

  const all = [...candidates, ...(harness?.knownDirs || [])];
  const out = [];
  const seen = new Set();
  for (const dir of all) {
    if (!dir || (!opts.platform && isWindowsMountInWsl(dir))) continue;
    const norm = opts.platform
      ? (isWin ? dir.replace(/[\\/]+$/, '').toLowerCase() : dir.replace(/\/+$/, '') || '/')
      : normalizeDir(dir);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(dir);
  }
  return out;
}

/**
 * Resolve the platform-appropriate install command for a catalog harness.
 */
export function resolveInstallAction(harness, opts = {}) {
  if (!harness) return null;
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform === 'win32') return harness.defaultInstall || null;
  // Shared with Discover (#632) so both honor `installMac` the same way.
  const spec = resolveHarnessInstallSpec(harness, opts);
  if (spec) return spec;
  const platformLabel =
    typeof opts.platform === 'string'
      ? platform === 'darwin'
        ? 'macOS'
        : platform === 'linux'
          ? 'Linux'
          : platform
      : getPlatformLabel();
  return { label: `Manual install on ${platformLabel}`, cmd: null, args: [] };
}

/**
 * Run a short probe command with timeout and capture stdout + stderr.
 * Kills the entire process tree on timeout so lingering child processes cannot hang the CLI.
 * @feature subprocess
 * @boundary Runs a short probe command through captureSubprocess with a timeout and process-tree teardown.
 */
export function execCapture(cmd, args = [], opts = {}) {
  return captureSubprocess(cmd, args, opts);
}

/**
 * Extract a clean semver-ish string (e.g., 2.1.337, 0.174.0-beta.1) from version output.
 */
export function parseVersionString(text) {
  if (!text) return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(/\bv?(\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]+)?)\b/);
  return m ? m[1] : null;
}

/**
 * Walk PATH directories in order and find ALL executable hits for a command name.
 * Deduplicates same-directory shim triplets (.exe/.cmd/.ps1) into one entry per directory.
 */
function findAllOnPath(commandName, pathDirs = null) {
  const dirs = pathDirs || getPathDirInfo().dirs;
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  const hits = [];
  const seenDirs = new Set();

  for (const dir of dirs) {
    if (isWindowsMountInWsl(dir)) continue;
    const normDir = normalizeDir(dir);
    if (!normDir || seenDirs.has(normDir)) continue;

    for (const ext of exts) {
      const candidate = path.join(dir, commandName + ext);
      if (isExecutableFile(candidate)) {
        seenDirs.add(normDir);
        hits.push({
          command: commandName,
          path: candidate,
          dir,
          ext: ext.toLowerCase(),
          offPath: false,
        });
        break;
      }
    }
  }
  return hits;
}

function computeGlobalNpmBinDir(rootDir) {
  if (IS_WIN) return path.dirname(rootDir);
  const norm = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.endsWith('/lib/node_modules')) {
    return path.resolve(rootDir, '..', '..', 'bin');
  }
  return path.dirname(rootDir);
}

function computeGlobalNpmPrefix(rootDir) {
  if (IS_WIN) return path.dirname(rootDir);
  const norm = rootDir.replace(/\\/g, '/').replace(/\/+$/, '');
  if (norm.endsWith('/lib/node_modules')) {
    return path.resolve(rootDir, '..', '..');
  }
  return null;
}

function addGlobalNpmRecord(map, pkgName, record) {
  let list = map.get(pkgName);
  if (!list) {
    list = [];
    map.set(pkgName, list);
  }
  const realDir = resolveRealPathLower(record.dir);
  if (list.some((existing) => resolveRealPathLower(existing.dir) === realDir)) return;
  list.push(record);
}

function findGlobalNpmRecord(globalNpm, pkgName, matchTarget = null) {
  const list = globalNpm.get(pkgName);
  if (!Array.isArray(list) || list.length === 0) return null;
  if (matchTarget) {
    const normTarget = normalizeDir(matchTarget);
    const realTarget = resolveRealPathLower(matchTarget);
    const matchesExact = (candidate) => {
      const normCand = normalizeDir(candidate);
      if (normTarget && normCand && normCand === normTarget) return true;
      const realCand = resolveRealPathLower(candidate);
      return Boolean(realTarget && realCand && realCand === realTarget);
    };
    const matchesPrefix = (candidate) => {
      const normCand = normalizeDir(candidate);
      if (normTarget && normCand && normTarget.startsWith(`${normCand}${path.sep}`)) return true;
      const realCand = resolveRealPathLower(candidate);
      return Boolean(realTarget && realCand && realTarget.startsWith(`${realCand}${path.sep}`));
    };
    if (normTarget || realTarget) {
      const byExact = list.find((rec) => matchesExact(rec.dir) || matchesExact(rec.binDir));
      if (byExact) return byExact;
      const byPrefix = list.find((rec) => matchesPrefix(rec.dir) || matchesPrefix(rec.binDir));
      if (byPrefix) return byPrefix;
      return null;
    }
  }
  return list[0];
}

/**
 * Fast read of global npm packages directly from global node_modules roots (Windows + Linux/WSL/macOS).
 * Preserves distinct records across multiple npm prefixes so shims and duplicates resolve to their exact prefix.
 */
function readGlobalNpmPackages(rootsOverride = null) {
  const map = new Map();
  const roots = Array.isArray(rootsOverride)
    ? rootsOverride
    : IS_WIN
      ? [path.join(APPDATA, 'npm', 'node_modules')]
      : [
          path.resolve(path.dirname(process.execPath), '..', 'lib', 'node_modules'),
          path.join(HOME, '.npm-global', 'lib', 'node_modules'),
          '/usr/local/lib/node_modules',
          '/usr/lib/node_modules',
        ];

  const seenRoots = new Set();
  for (const root of roots) {
    const normRoot = normalizeDir(root);
    if (!normRoot || seenRoots.has(normRoot)) continue;
    seenRoots.add(normRoot);
    const rootBinDir = computeGlobalNpmBinDir(root);
    const rootNpmPrefix = computeGlobalNpmPrefix(root);
    try {
      if (!fs.existsSync(root)) continue;
      for (const entry of fs.readdirSync(root, { withFileTypes: true })) {
        if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
        if (entry.name.startsWith('@')) {
          const scopeDir = path.join(root, entry.name);
          try {
            for (const sub of fs.readdirSync(scopeDir, { withFileTypes: true })) {
              const pkgName = `${entry.name}/${sub.name}`;
              const pkgPath = path.join(scopeDir, sub.name, 'package.json');
              if (fs.existsSync(pkgPath)) {
                try {
                  const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
                  addGlobalNpmRecord(map, pkgName, {
                    name: pkg.name || pkgName,
                    version: pkg.version || null,
                    dir: path.join(scopeDir, sub.name),
                    binDir: rootBinDir,
                    npmPrefix: rootNpmPrefix,
                  });
                } catch { /* malformed or unreadable scoped package.json; skip */ }
              }
            }
          } catch { /* scoped dir unreadable; skip */ }
        } else {
          const pkgPath = path.join(root, entry.name, 'package.json');
          if (fs.existsSync(pkgPath)) {
            try {
              const pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
              addGlobalNpmRecord(map, entry.name, {
                name: pkg.name || entry.name,
                version: pkg.version || null,
                dir: path.join(root, entry.name),
                binDir: rootBinDir,
                npmPrefix: rootNpmPrefix,
              });
            } catch { /* malformed or unreadable package.json; skip */ }
          }
        }
      }
    } catch { /* global node_modules root absent or unreadable; skip */ }
  }
  return map;
}

const MAX_SHIM_INSPECT_BYTES = 64 * 1024;

function toForwardSlash(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/') : '';
}

function trimTrailingSlashes(s) {
  if (!s) return '';
  const stripped = s.replace(/\/+$/, '');
  return stripped || (s.startsWith('/') ? '/' : '');
}

function normalizeSlashPath(p, isWin) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const norm = trimTrailingSlashes(toForwardSlash(p.trim()));
  return isWin ? norm.toLowerCase() : norm;
}

function isDriveRootOnly(normSlash) {
  return /^[a-z]:$/i.test(normSlash) || normSlash === '/';
}

function readSmallTextFileSafe(filePath, fsOps = fs, maxBytes = MAX_SHIM_INSPECT_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  try {
    if (typeof fsOps.statSync === 'function') {
      const st = fsOps.statSync(filePath);
      if (!st.isFile() || st.size < 0 || st.size > maxBytes) return null;
    } else if (typeof fsOps.existsSync === 'function' && !fsOps.existsSync(filePath)) {
      return null;
    }
    if (typeof fsOps.readFileSync === 'function') {
      const raw = fsOps.readFileSync(filePath);
      if (Buffer.isBuffer(raw)) {
        if (raw.length > maxBytes) return null;
        return raw.toString('utf8');
      }
      if (typeof raw === 'string') {
        return Buffer.byteLength(raw, 'utf8') <= maxBytes ? raw : null;
      }
    }
  } catch { /* file missing or unreadable; return null */ }
  return null;
}

function extractNpmPkgFromShimText(text, preferredPackages = null) {
  if (typeof text !== 'string' || !text) return null;
  const preferred = Array.isArray(preferredPackages) ? new Set(preferredPackages) : null;
  const matches = [];
  for (const m of text.matchAll(/node_modules[\\/]((?:@[^\\/\s"':;]+[\\/])?[^\\/\s"':;]+)/gi)) {
    const raw = m[1].replace(/\\/g, '/');
    if (raw.startsWith('.')) continue; // skip .pnpm, .bin, .store, etc.
    const clean = sanitizeNpmPkgName(raw);
    if (clean) matches.push(clean);
  }
  if (matches.length === 0) return null;
  if (preferred) {
    // Prefer the last match belonging to the harness's known npm packages (invocation lines sit after NODE_PATH)
    for (let i = matches.length - 1; i >= 0; i--) {
      if (preferred.has(matches[i])) return matches[i];
    }
  }
  return matches[matches.length - 1];
}

function extractExplicitWinNpmPrefixFromShimText(text, pkgName) {
  const escaped = pkgName.replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\//g, '[\\\\/]');
  const re = new RegExp(`([A-Za-z]:[\\\\/][^"'\\r\\n\\t;]*?)[\\\\/]node_modules[\\\\/]${escaped}(?:[\\\\/"'\\s]|$)`, 'ig');
  let last = null;
  for (const m of text.matchAll(re)) {
    const norm = normalizeSafeAbsoluteRootDir(m[1], true);
    if (norm) last = norm;
  }
  return last;
}

function extractScoopPkgFromText(text) {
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

function extractWingetIdFromFolderName(folderName) {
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

function detectScoopInstall(hit, harness, realTarget, ctx) {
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
      } catch { /* scoop current dir absent or unreadable */ }
    }
    const manifestPath = pathMod.join(appDir || currentDir, 'manifest.json');
    const manifestTxt = readSmallTextFileSafe(manifestPath, fsOps);
    if (manifestTxt) {
      try {
        const parsed = JSON.parse(manifestTxt);
        if (typeof parsed?.version === 'string' && parsed.version.trim() && parsed.version.length <= 64) {
          localVersion = parsed.version.trim();
        }
      } catch { /* malformed scoop manifest.json; keep localVersion null */ }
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

function detectWingetInstall(hit, harness, realTarget, ctx) {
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

function detectHomebrewCellarOrCaskInstall(hit, harness, realTarget, ctx) {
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

function detectAppBundleOrIdeExtension(hit, harness, realTarget, ctx) {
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

function resolvePnpmStoreLinkDir(depDir, projectRoot, pkgName, fsOps, isWin) {
  if (!depDir || !projectRoot || !pkgName || typeof fsOps?.realpathSync !== 'function') return null;
  let realDepDir = null;
  try {
    realDepDir = fsOps.realpathSync(depDir);
  } catch {
    return null;
  }
  if (typeof realDepDir !== 'string' || !realDepDir) return null;

  let realProjectRoot = projectRoot;
  try {
    const resolvedProj = fsOps.realpathSync(projectRoot);
    if (typeof resolvedProj === 'string' && resolvedProj) realProjectRoot = resolvedProj;
  } catch { /* fall back to unresolved projectRoot when realpath fails */ }

  const realDepNorm = normalizeSlashPath(realDepDir, isWin);
  const realProjNorm = normalizeSlashPath(realProjectRoot, isWin);
  const rawProjNorm = normalizeSlashPath(projectRoot, isWin);
  const pkgNorm = isWin ? pkgName.toLowerCase() : pkgName;

  // pnpm default virtual store layout: <storeParent>/node_modules/.pnpm/<pkg-entry>/node_modules/<pkgName>
  const expectedTail = `/node_modules/${pkgNorm}`;
  if (!realDepNorm.endsWith(expectedTail)) return null;
  const beforePkgNm = realDepNorm.slice(0, -expectedTail.length);
  const pnpmMarker = '/node_modules/.pnpm/';
  const pnpmIdx = beforePkgNm.lastIndexOf(pnpmMarker);
  if (pnpmIdx < 0) return null;
  const storeEntry = beforePkgNm.slice(pnpmIdx + pnpmMarker.length);
  if (!storeEntry || storeEntry.includes('/') || storeEntry === '.' || storeEntry === '..') return null;
  const storeParent = beforePkgNm.slice(0, pnpmIdx);
  if (!storeParent || isDriveRootOnly(storeParent)) return null;

  const isSameOrAncestor = (parent, child) =>
    Boolean(parent && child && (child === parent || child.startsWith(`${parent}/`)));
  if (!isSameOrAncestor(storeParent, realProjNorm) && !isSameOrAncestor(storeParent, rawProjNorm)) {
    return null;
  }
  return realDepDir;
}

/**
 * Classify how a binary path was installed and detect its real package/version metadata.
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
  } catch { /* fall back to original path when realpath fails */ }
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
        } catch { /* malformed Volta bin metadata; fall back to default pkgName */ }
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
      const hitExt = (typeof hit?.ext === 'string' && hit.ext ? hit.ext : pathMod.extname(p)).toLowerCase();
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
        } catch { /* malformed package.json; fall back to default pkgName */ }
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
          } catch { /* malformed dependency package.json; keep localVersion null */ }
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
  }

  // 5. Check Homebrew Cellar / Caskroom BEFORE POSIX node_modules so Node-based Brew formulas stay homebrew
  const brewCellarMeta = detectHomebrewCellarOrCaskInstall(normHit, harness, realTarget, ctx);
  if (brewCellarMeta) return brewCellarMeta;

  // 6. Check desktop app bundles (WindowsApps, macOS .app, Electron resources) & IDE extensions
  const bundleMeta = detectAppBundleOrIdeExtension(normHit, harness, realTarget, ctx);
  if (bundleMeta) return bundleMeta;

  // 7. Check local node_modules/.bin (e.g., AppData\Local\opencode2\node_modules\.bin or a project's .bin)
  const nmMatch = p.match(/^(.+?)[\\/]node_modules[\\/]\.bin[\\/]/i);
  if (nmMatch) {
    const projectRoot = nmMatch[1];
    let pkgName = null;
    let localVersion = null;
    let totalDeps = 0;
    let rootPkg = null;
    try {
      if (isWin) {
        const hitExt = (typeof hit?.ext === 'string' && hit.ext ? hit.ext : pathMod.extname(p)).toLowerCase();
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
    } catch { /* malformed package.json; keep localVersion null */ }
    const normRoot = normalizeSlashPath(projectRoot, isWin);
    const normLocal = normalizeSlashPath(localAppData, isWin);
    let hasGit = false;
    try {
      hasGit = Boolean(fsOps.existsSync(pathMod.join(projectRoot, '.git')));
    } catch { /* .git probe failed; treat as non-git */ }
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
        } catch { /* depDir absent or unreadable; treat as non-symlink */ }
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
            } catch { /* malformed dep package.json; leave localRegistrySpecValid false */ }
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

  // 8. Check global npm bin (Windows %APPDATA%\npm, nvm-windows, fnm, Scoop-hosted Node, verified custom prefixes; POSIX node_modules / nvm / fnm / npm-global)
  if (isWin) {
    const rawWinNpmBins = Array.isArray(npmBinDirs) ? npmBinDirs : [pathMod.join(appData, 'npm')];
    const winNpmBinKeys = new Set();
    for (const d of rawWinNpmBins) {
      const norm = normalizeSlashPath(d, true);
      if (norm && !isDriveRootOnly(norm)) winNpmBinKeys.add(norm);
      if (typeof fsOps.realpathSync === 'function') {
        try {
          const r = normalizeSlashPath(fsOps.realpathSync(d), true);
          if (r && !isDriveRootOnly(r)) winNpmBinKeys.add(r);
        } catch { /* npm bin dir realpath unavailable; normalized input is already in set */ }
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
    const hitExt = (typeof hit?.ext === 'string' && hit.ext ? hit.ext : pathMod.extname(p)).toLowerCase();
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

    if (isKnownWinNpmDir || verifiedCustomPrefix) {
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
          } catch { /* malformed candidate package.json; keep localVersion null */ }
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
      } else {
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
    }
  } else {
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
            } catch { /* malformed package.json; keep localVersion null */ }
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
  }

  // 11. Check managed Pi launcher (~/.pi/agent/bin/pi.cmd)
  if (harness?.id === 'pi' && lower.includes('/.pi/agent/bin/')) {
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
    } catch { /* managed install metadata absent or unreadable */ }
    return {
      source: `managed (${pkgName})`,
      packageManager: 'managed',
      packageName: pkgName,
      npmPackage: pkgName,
      packageDir: pathMod.dirname(hitDir),
      localVersion,
    };
  }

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

function shouldMigrateOpencodeToV2(item, pkgName) {
  if (item?.id !== 'opencode' || pkgName !== 'opencode-ai') return false;
  const installedStr = String(item?.installedVersion || '').trim();
  const latestStr = String(item?.latestVersion || '').trim();
  const parsedInstalled = parseVersionString(installedStr);
  const isV1 = /^v?1(?:\.|$)/i.test(parsedInstalled || installedStr);
  const latestIsV2 = /^v?2(?:\.|$)/i.test(latestStr);
  return isV1 || latestIsV2 || !parsedInstalled;
}

/**
 * Determine the best update command for an installed harness based on how it was installed.
 * Routes package-manager installs (Scoop, Homebrew, WinGet, npm, pnpm, Volta, Bun) to their
 * package manager BEFORE falling back to native self-updaters.
 */
export function resolveUpdateAction(item) {
  const { id, npmPackage, packageDir, health } = item || {};
  const src = typeof item?.source === 'string' ? item.source : '';
  const pm = typeof item?.packageManager === 'string' ? item.packageManager : null;
  const isOpencodeV1 = id === 'opencode' && /^v?1(?:\.|$)/i.test(String(item?.installedVersion || '').trim());

  if (health === 'needs-repair' && id === 'hermes') {
    return {
      label: 'hermes pm repair',
      cmd: 'hermes',
      args: ['pm', 'repair'],
      cwd: undefined,
      isRepair: true,
    };
  }

  // 1. Desktop app bundles, IDE extensions, and built-in shims (managed by parent app)
  if (pm === 'app-bundle' || src.startsWith('app bundle') || src.startsWith('desktop app')) {
    if (id === 'cursor') {
      return { label: 'Auto-updates via Cursor app', cmd: null, args: [] };
    }
    if (id === 'agy') {
      return { label: 'Auto-updates via Antigravity', cmd: null, args: [] };
    }
    const appName =
      item?.managedByApp ||
      (id === 'codex' ? 'Codex desktop app' : 'parent desktop app');
    return {
      label: `Managed by ${appName} (updates via parent app)`,
      cmd: null,
      args: [],
      note: `This CLI binary is bundled inside ${appName} and updates with the parent app.`,
    };
  }
  if (src === 'VS Code shim') {
    return {
      label: 'Managed by VS Code shim',
      cmd: null,
      args: [],
      note: 'VS Code built-in shim; install the standalone CLI to manage updates directly.',
    };
  }
  if (pm === 'ide-extension' || src.startsWith('IDE extension')) {
    const extName = item?.managedByApp || src;
    return {
      label: `Managed by ${extName} (updates via extension)`,
      cmd: null,
      args: [],
      note: `This CLI binary is bundled inside ${extName}; update the extension in your IDE or install the standalone CLI.`,
    };
  }

  // 2. Package-manager-first routing (never invoke native self-updaters on package-manager-owned binaries)
  if (src === 'scoop' || pm === 'scoop') {
    const pkg = sanitizeScoopPkgName(item?.packageName || item?.scoopPackage || item?.activeCommand || id);
    if (!pkg) {
      return {
        label: 'Run `scoop update` manually',
        cmd: null,
        args: [],
        note: 'Scoop install detected, but the Scoop package name could not be verified safely.',
      };
    }
    const isGlobalScoop = item?.scoopScope === 'global';
    const args = isGlobalScoop ? ['update', pkg, '--global'] : ['update', pkg];
    const label = isGlobalScoop ? `scoop update ${pkg} --global` : `scoop update ${pkg}`;
    if (isOpencodeV1) {
      const uninstallCmd = isGlobalScoop ? `scoop uninstall ${pkg} --global` : `scoop uninstall ${pkg}`;
      return {
        label,
        cmd: 'scoop',
        args,
        note: `OpenCode 1.x is managed by Scoop (${pkg}${isGlobalScoop ? ', global' : ''}); \`opencode upgrade --major\` is rejected on Scoop installs. If your Scoop bucket still ships 1.x, migrate in two steps: (1) ${uninstallCmd}  (2) After uninstall succeeds, run: npm install -g @opencode/cli@latest`,
      };
    }
    return {
      label,
      cmd: 'scoop',
      args,
    };
  }

  if (src === 'homebrew' || pm === 'homebrew') {
    const brewKind =
      item?.brewKind === 'cask' || (item?.brewKind !== 'formula' && item?.brewCask && !item?.brewFormula)
        ? 'cask'
        : 'formula';
    const pkg = sanitizeBrewPkgName(
      item?.packageName || (brewKind === 'cask' ? item?.brewCask : item?.brewFormula) || item?.brewFormula || item?.brewCask
    );
    if (!pkg) {
      return {
        label: 'Run `brew upgrade` manually',
        cmd: null,
        args: [],
        note: 'Homebrew install detected, but the formula or cask name could not be determined automatically.',
      };
    }
    let brewCmd = 'brew';
    if (item?.brewPrefix !== undefined && item?.brewPrefix !== null && item?.brewPrefix !== '') {
      const normPrefix = normalizeSafeAbsoluteRootDir(item.brewPrefix, false);
      if (!normPrefix || !TRUSTED_HOMEBREW_PREFIXES.has(normPrefix)) {
        return {
          label: 'Run `brew upgrade` manually',
          cmd: null,
          args: [],
          note: 'Custom Homebrew prefix detected; run your Homebrew binary directly to upgrade.',
        };
      }
      brewCmd = path.posix.join(normPrefix, 'bin', 'brew');
    }
    return brewKind === 'cask'
      ? { label: `${brewCmd} upgrade --cask ${pkg}`, cmd: brewCmd, args: ['upgrade', '--cask', pkg] }
      : { label: `${brewCmd} upgrade ${pkg}`, cmd: brewCmd, args: ['upgrade', pkg] };
  }

  if (src === 'winget' || pm === 'winget') {
    const wingetId = sanitizeWingetPackageId(item?.packageName || item?.wingetId);
    if (!wingetId) {
      return {
        label: 'Run `winget upgrade` manually',
        cmd: null,
        args: [],
        note: 'WinGet install detected, but the WinGet package ID could not be determined automatically.',
      };
    }
    return {
      label: `winget upgrade --id ${wingetId} -e`,
      cmd: 'winget',
      args: ['upgrade', '--id', wingetId, '-e'],
    };
  }

  // Project-local installs (checked BEFORE global pnpm/bun/npm handlers; NEVER fall through to global scope)
  if (src.startsWith('local ')) {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName);
    const dirBase = packageDir ? path.basename(packageDir) : 'project';
    const localPm =
      item?.localPackageManager ||
      (src.startsWith('local pnpm')
        ? 'pnpm'
        : src.startsWith('local yarn')
          ? 'yarn'
          : src.startsWith('local bun')
            ? 'bun'
            : src.startsWith('local package')
              ? 'ambiguous'
              : 'npm');
    if (!pkg || !packageDir) {
      return {
        label: `Manual update required (local ${localPm} install)`,
        cmd: null,
        args: [],
        ...(packageDir ? { cwd: packageDir } : {}),
        note: 'Project-local installation detected, but the owning package name could not be determined safely; update inside the project directly.',
      };
    }
    if (item?.localRegistrySpecValid === false) {
      return {
        label: `Update ${pkg} manually (in ${dirBase})`,
        cmd: null,
        args: [],
        cwd: packageDir,
        note: `Project ${dirBase} declares ${pkg} using a non-registry, linked, or aliased dependency spec; update it manually so local forks/links are not overwritten.`,
      };
    }
    if (localPm === 'pnpm') {
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: `pnpm remove opencode-ai && pnpm add @opencode/cli@latest (in ${dirBase})`,
          cmd: null,
          args: [],
          cwd: packageDir,
          note: `OpenCode 1.x (\`opencode-ai\`) and 2.x (\`@opencode/cli\`) both publish the \`opencode\` binary; remove \`opencode-ai\` before adding \`@opencode/cli@latest\` in ${dirBase}.`,
        };
      }
      return {
        label: `pnpm update ${pkg} --latest (in ${dirBase})`,
        cmd: 'pnpm',
        args: ['update', pkg, '--latest'],
        cwd: packageDir,
      };
    }
    if (localPm === 'npm') {
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: `npm uninstall opencode-ai && npm install @opencode/cli@latest (in ${dirBase})`,
          cmd: null,
          args: [],
          cwd: packageDir,
          note: `OpenCode 1.x (\`opencode-ai\`) and 2.x (\`@opencode/cli\`) both publish the \`opencode\` binary; uninstall \`opencode-ai\` first to avoid bin collisions, then install \`@opencode/cli@latest\` in ${dirBase}.`,
        };
      }
      return {
        label: `npm install ${pkg}@latest (in ${dirBase})`,
        cmd: 'npm',
        args: ['install', `${pkg}@latest`],
        cwd: packageDir,
      };
    }
    return {
      label: `Update ${pkg} with project package manager (in ${dirBase})`,
      cmd: null,
      args: [],
      cwd: packageDir,
      note: `Project ${dirBase} uses ${localPm === 'ambiguous' ? 'multiple or unrecognized lockfiles' : localPm}; update ${pkg} using the project's own package manager so lockfiles stay consistent.`,
    };
  }

  if (src.startsWith('pnpm') || pm === 'pnpm') {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0]);
    if (pkg) {
      if (item?.managerRootMismatch) {
        return {
          label: `Update ${pkg} in the active pnpm global home`,
          cmd: null,
          args: [],
          note: 'Active pnpm shim belongs to a different global directory than PNPM_HOME; update manually with the matching PNPM_HOME.',
        };
      }
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: 'pnpm remove -g opencode-ai && pnpm add -g @opencode/cli@latest',
          cmd: null,
          args: [],
          note: 'OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both publish the `opencode` binary; remove `opencode-ai` first to avoid a bin collision, then install `@opencode/cli@latest`.',
        };
      }
      return { label: `pnpm add -g ${pkg}@latest`, cmd: 'pnpm', args: ['add', '-g', `${pkg}@latest`] };
    }
  }

  if (src.startsWith('volta') || pm === 'volta') {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0]);
    if (pkg) {
      if (item?.voltaRootMismatch) {
        return {
          label: `Update ${pkg} in the active Volta root`,
          cmd: null,
          args: [],
          note: 'Active Volta shim belongs to a different Volta root than VOLTA_HOME; update manually with the matching VOLTA_HOME so the active installation is updated.',
        };
      }
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: 'volta uninstall opencode-ai && volta install @opencode/cli@latest',
          cmd: null,
          args: [],
          note: 'OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both publish the `opencode` binary; uninstall `opencode-ai` first before installing `@opencode/cli@latest`.',
        };
      }
      return { label: `volta install ${pkg}@latest`, cmd: 'volta', args: ['install', `${pkg}@latest`] };
    }
  }

  if (src === 'mise' || pm === 'mise') {
    return {
      label: 'Update via mise (e.g. mise upgrade)',
      cmd: null,
      args: [],
      note: 'Managed by mise shim; update via mise so shims and pinned tool versions stay in sync.',
    };
  }

  if (src === 'asdf' || pm === 'asdf') {
    return {
      label: 'Update via asdf',
      cmd: null,
      args: [],
      note: 'Managed by asdf shim; update via asdf so shims and pinned tool versions stay in sync.',
    };
  }

  if (src === 'bun global' || pm === 'bun') {
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0]);
    if (pkg) {
      if (item?.managerRootMismatch) {
        return {
          label: `Update ${pkg} in the active Bun global root`,
          cmd: null,
          args: [],
          note: 'Active Bun shim belongs to a different global directory than BUN_INSTALL; update manually with the matching BUN_INSTALL.',
        };
      }
      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: 'bun remove -g opencode-ai && bun add -g @opencode/cli@latest',
          cmd: null,
          args: [],
          note: 'OpenCode 1.x (`opencode-ai`) and 2.x (`@opencode/cli`) both publish the `opencode` binary; remove `opencode-ai` first before installing `@opencode/cli@latest`.',
        };
      }
      return { label: `bun add -g ${pkg}@latest`, cmd: 'bun', args: ['add', '-g', `${pkg}@latest`] };
    }
  }

  // Python tool managers (#632): upgrade through the manager that owns the venv.
  if (pm === 'pipx' || pm === 'uv') {
    const pkg = sanitizePythonPkgName(item?.packageName || item?.pypiPackage);
    if (!pkg) {
      return {
        label: pm === 'pipx' ? 'Run `pipx upgrade` manually' : 'Run `uv tool upgrade` manually',
        cmd: null,
        args: [],
        note: 'The Python package name could not be verified safely.',
      };
    }
    return pm === 'pipx'
      ? { label: `pipx upgrade ${pkg}`, cmd: 'pipx', args: ['upgrade', pkg] }
      : { label: `uv tool upgrade ${pkg}`, cmd: 'uv', args: ['tool', 'upgrade', pkg] };
  }
  if (item?.pythonToolAmbiguous) {
    return {
      label: 'Manual update required',
      cmd: null,
      args: [],
      note: 'Both pipx and `uv tool` have a copy of this package; upgrade the one you use, then remove the other.',
    };
  }

  if (src.startsWith('npm')) {
    const fallbackNpmById = {
      claude: '@anthropic-ai/claude-code',
      codex: '@openai/codex',
      opencode: '@opencode/cli',
      gemini: '@google/gemini-cli',
      pi: '@earendil-works/pi-coding-agent',
      grok: '@xai-official/grok',
    };
    const pkg = sanitizeNpmPkgName(npmPackage || item?.packageName || item?.npmPackages?.[0] || fallbackNpmById[id]);
    if (pkg) {
      // Verify catalog & on-disk package identity so aliased or `npm link`ed packages are never replaced with an unrelated registry name
      const identity = verifyInstalledNpmPackageIdentity(item, pkg, false);
      if (!identity.ok) {
        return {
          label: 'Manual npm update required',
          cmd: null,
          args: [],
          note: `Installed npm package (${pkg}) is aliased, linked, or does not match the expected catalog package; update manually.`,
        };
      }
      let safePrefix = null;
      let prefixIsWin = IS_WIN;
      if (item?.npmPrefix !== undefined && item?.npmPrefix !== null && item?.npmPrefix !== '') {
        prefixIsWin = /^[A-Za-z]:[\\/]/.test(String(item.npmPrefix));
        safePrefix = normalizeSafeNpmDir(item.npmPrefix, prefixIsWin);
        if (!safePrefix) {
          return {
            label: 'Manual npm update required',
            cmd: null,
            args: [],
            note: 'Detected npm prefix could not be validated safely; update manually in the owning npm prefix.',
          };
        }
      }
      const prefixArgs = safePrefix ? ['--prefix', safePrefix] : [];
      const prefixLabel = safePrefix ? ` --prefix ${formatShellArgForLabel(safePrefix, prefixIsWin)}` : '';

      if (shouldMigrateOpencodeToV2(item, pkg)) {
        return {
          label: `npm uninstall -g${prefixLabel} opencode-ai && npm install -g${prefixLabel} @opencode/cli@latest`,
          cmd: null,
          args: [],
          note: `OpenCode 1.x (\`opencode-ai\`) and 2.x (\`@opencode/cli\`) both publish the \`opencode\` binary; uninstall \`opencode-ai\` first to avoid an npm EEXIST bin collision, then install \`@opencode/cli@latest\`.`,
        };
      }
      return {
        label: `npm install -g${prefixLabel} ${pkg}@latest`,
        cmd: 'npm',
        args: ['install', '-g', ...prefixArgs, `${pkg}@latest`],
      };
    }
  }

  // 3. Native self-updaters & harness-specific defaults
  if (id === 'claude') {
    return { label: 'claude update', cmd: 'claude', args: ['update'] };
  }

  if (id === 'codex') {
    return { label: 'codex update', cmd: 'codex', args: ['update'] };
  }

  if (id === 'opencode') {
    const opencodeCmd =
      item.inPath === false && typeof item.activePath === 'string' && path.isAbsolute(item.activePath)
        ? item.activePath
        : 'opencode';
    if (isOpencodeV1) {
      return { label: 'opencode upgrade --major', cmd: opencodeCmd, args: ['upgrade', '--major'] };
    }
    return { label: 'opencode upgrade', cmd: opencodeCmd, args: ['upgrade'] };
  }

  if (id === 'hermes') {
    return { label: 'hermes update', cmd: 'hermes', args: ['update'] };
  }

  if (id === 'pi') {
    if (src.startsWith('managed')) {
      return { label: 'pi update', cmd: 'pi', args: ['update'] };
    }
    const pkg = sanitizeNpmPkgName(npmPackage) || '@earendil-works/pi-coding-agent';
    return { label: `npm install -g ${pkg}@latest`, cmd: 'npm', args: ['install', '-g', `${pkg}@latest`] };
  }

  if (id === 'agy') {
    return { label: 'Auto-updates via Antigravity', cmd: null, args: [] };
  }

  if (id === 'cursor') {
    return { label: 'Auto-updates via Cursor app', cmd: null, args: [] };
  }

  if (id === 'goose') {
    return { label: 'goose update', cmd: 'goose', args: ['update'] };
  }

  if (id === 'aider') {
    // No pipx/uv receipt found (#632): `uv tool upgrade` would fail on a pip or system install.
    return {
      label: 'Manual update required',
      cmd: null,
      args: [],
      note: 'Aider was not installed by pipx or `uv tool`; update aider-chat with the tool that installed it.',
    };
  }

  if (id === 'herdr') {
    return { label: 'herdr update', cmd: 'herdr', args: ['update'] };
  }

  if (id === 'grok') {
    return { label: 'grok update', cmd: 'grok', args: ['update'] };
  }

  // Harnesses whose official installer is also their updater (#632): re-run it for its own native install.
  if (item?.reinstallUpdates && pm === 'native' && item?.defaultInstall?.cmd) {
    const inst = item.defaultInstall;
    return { label: inst.label, cmd: inst.cmd, args: Array.isArray(inst.args) ? [...inst.args] : [] };
  }

  const safeFallbackNpm = sanitizeNpmPkgName(npmPackage);
  if (safeFallbackNpm) {
    return { label: `npm install -g ${safeFallbackNpm}@latest`, cmd: 'npm', args: ['install', '-g', `${safeFallbackNpm}@latest`] };
  }

  return { label: 'Manual update required', cmd: null, args: [] };
}

/**
 * Share npm discovery roots and a lazy package lookup across all binary owners in one scan.
 * Non-npm installs never enumerate global manifests.
 * @param {Record<string, any>} [opts] Discovery roots and optional preloaded globalNpm map.
 */
export function createBinaryOwnerLookup(opts = {}) {
  const { npmRoots, npmBinDirs } = resolveDiscoveryRoots(opts);
  let inventory = opts.globalNpm;
  return {
    npmBinDirs,
    globalNpm: {
      get(name) {
        inventory ??= readGlobalNpmPackages(npmRoots);
        return inventory.get(name);
      },
    },
  };
}

/**
 * Resolve the owning package manager and its update command for one installed binary (#632).
 * Reuses the harness classifier, so a language server or other tool installed by npm, pnpm, Bun,
 * Volta, Homebrew, Scoop, pipx, or `uv tool` updates through that manager. The caller's descriptor
 * supplies identity hints (`id`, `npmPackages`, `pypiPackage`); harness-specific self-updaters
 * never apply to it.
 *
 * @param {string} binPath Absolute path of the installed command.
 * @param {{ id: string, npmPackages?: string[], pypiPackage?: string|null, installedVersion?: string|null }} descriptor
 * @param {Record<string, any>} [opts] Forwarded to the classifier and discovery roots (tests inject roots).
 * @returns {{ meta: Record<string, any>, updateAction: { label: string, cmd: string|null, args: string[], cwd?: string, note?: string } } | null}
 */
export function resolveBinaryOwnerUpdate(binPath, descriptor, opts = {}) {
  if (typeof binPath !== 'string' || !binPath.trim() || !descriptor?.id) return null;
  const isWin = (typeof opts.platform === 'string' ? opts.platform : process.platform) === 'win32';
  const pathMod = isWin ? path.win32 : path.posix;
  const p = binPath.trim();
  const hit = { path: p, dir: pathMod.dirname(p), command: pathMod.basename(p).replace(/\.(?:exe|cmd|bat|ps1)$/i, '') };
  const { globalNpm, npmBinDirs } = opts.ownerLookup || createBinaryOwnerLookup(opts);
  const harnessLike = {
    id: `owner:${descriptor.id}`,
    commands: [hit.command],
    npmPackages: Array.isArray(descriptor.npmPackages) ? descriptor.npmPackages.filter((x) => typeof x === 'string' && x) : [],
    pypiPackage: descriptor.pypiPackage || null,
  };
  const meta = classifyInstall(hit, harnessLike, globalNpm, npmBinDirs, opts);
  // npm rechecks the manifest on disk before offering an update. Keep that check inside the sandbox.
  if (opts.canReadOwner && ((meta.packageDir && !opts.canReadOwner(pathMod.join(meta.packageDir, 'package.json'))) ||
      (meta.npmPrefix && !opts.canReadOwner(meta.npmPrefix)))) return null;
  const updateAction = resolveUpdateAction({
    ...harnessLike,
    ...meta,
    ...(meta.pythonToolAmbiguous ? { pythonToolAmbiguous: true } : {}),
    activePath: p,
    activeCommand: hit.command,
    installedVersion: descriptor.installedVersion || null,
  });
  return { meta, updateAction };
}

const HERMES_REPAIR_RE = /pm repair|retry limit reached|completing source-update dependencies/i;
const HERMES_VERSION_RE = /\bhermes(?:\s+agent)?\s+v?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/im;

function parseHermesPartialVersion(text) {
  if (!text) return null;
  const clean = text.replace(/\x1b\[[0-9;]*m/g, '');
  const m = clean.match(HERMES_VERSION_RE);
  return m ? m[1] : null;
}

/**
 * Classify `hermes --version` probe output without falsely flagging slow healthy installs as broken.
 */
export function classifyHermesProbeResult(
  res,
  { hasLockFile = false, fallbackVer = null, rootCause = null, lockPath = null } = {}
) {
  const stdout = res?.stdout || '';
  const stderr = res?.stderr || '';
  const combined = `${stdout}\n${stderr}`.trim();
  const staleLockPath = hasLockFile && lockPath ? lockPath : null;
  const hasRepairError = HERMES_REPAIR_RE.test(combined);
  const partialVer = parseHermesPartialVersion(stdout);
  const parsedVer = res?.code === 0 && !res?.timedOut ? parseVersionString(combined) : null;

  if (hasRepairError) {
    return {
      version: fallbackVer || 'unknown',
      health: 'needs-repair',
      healthNote: 'Environment needs repair — run `hermes pm repair`',
      healthDetail: rootCause ?? null,
      staleLockPath,
    };
  }

  if (parsedVer) {
    return {
      version: parsedVer,
      health: 'ok',
      healthNote: null,
      staleLockPath: null,
    };
  }

  if (res?.timedOut && partialVer) {
    return {
      version: partialVer,
      health: 'ok',
      healthNote: null,
      staleLockPath: null,
    };
  }

  if (res?.timedOut && hasLockFile) {
    return {
      version: fallbackVer || 'unknown',
      health: 'needs-repair',
      healthNote: 'Environment needs repair — run `hermes pm repair`',
      healthDetail: rootCause ?? null,
      staleLockPath,
    };
  }

  return null;
}

function sameBinaryPath(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string') return false;
  const ta = a.trim();
  const tb = b.trim();
  if (!ta || !tb) return false;
  const na = path.normalize(ta);
  const nb = path.normalize(tb);
  return IS_WIN ? na.toLowerCase() === nb.toLowerCase() : na === nb;
}

/**
 * Read the file metadata signature (activePath, mtimeMs, sizeBytes) for a binary file.
 */
export function getBinaryFileSignature(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile()) return null;
    if (!Number.isFinite(st.mtimeMs) || !Number.isFinite(st.size)) return null;
    return {
      activePath: filePath,
      mtimeMs: Math.trunc(st.mtimeMs),
      sizeBytes: Math.trunc(st.size),
    };
  } catch {
    return null;
  }
}

/**
 * Pure fallback helper: when a live `--version` probe returns missing/'unknown'/'timeout'
 * (and is not `needs-repair` or `shim-only`), reuse the cached installed version if
 * the binary on disk has an unchanged path, mtimeMs, and sizeBytes.
 * Never replaces a real parsed/local version and never erases non-timeout live failure diagnostics.
 */
export function applyCachedProbeFallback(probe, cachedEntry, currentSig) {
  if (!probe || typeof probe !== 'object') return probe;
  if (!cachedEntry || typeof cachedEntry !== 'object') return probe;
  if (!currentSig || typeof currentSig !== 'object') return probe;

  const rawVer = typeof probe.version === 'string' ? probe.version.trim() : '';
  const normalizedVer = rawVer.toLowerCase();
  const needsVersionFallback = !rawVer || normalizedVer === 'unknown' || normalizedVer === 'timeout';
  if (!needsVersionFallback) return probe;
  if (probe.health === 'needs-repair' || probe.health === 'shim-only') return probe;

  const cachedVer = typeof cachedEntry.installedVersion === 'string' ? cachedEntry.installedVersion.trim() : '';
  if (!cachedVer || cachedVer.toLowerCase() === 'unknown' || cachedVer.toLowerCase() === 'timeout') {
    return probe;
  }

  if (!sameBinaryPath(currentSig.activePath, cachedEntry.activePath)) return probe;
  if (
    typeof currentSig.mtimeMs !== 'number' ||
    !Number.isFinite(currentSig.mtimeMs) ||
    typeof cachedEntry.mtimeMs !== 'number' ||
    !Number.isFinite(cachedEntry.mtimeMs) ||
    Math.trunc(currentSig.mtimeMs) !== Math.trunc(cachedEntry.mtimeMs)
  ) {
    return probe;
  }
  if (
    typeof currentSig.sizeBytes !== 'number' ||
    !Number.isFinite(currentSig.sizeBytes) ||
    typeof cachedEntry.sizeBytes !== 'number' ||
    !Number.isFinite(cachedEntry.sizeBytes) ||
    Math.trunc(currentSig.sizeBytes) !== Math.trunc(cachedEntry.sizeBytes)
  ) {
    return probe;
  }

  const isPureTimeout = probe.timedOut === true;
  return {
    ...probe,
    version: cachedVer,
    health: isPureTimeout ? 'ok' : (probe.health ?? 'ok'),
    healthNote: isPureTimeout ? null : (probe.healthNote ?? null),
    fromVersionCache: true,
    cachedCheckedAt: cachedEntry.checkedAt ?? null,
  };
}

/**
 * Run the harness binary to get its live version and detect shims or broken installs.
 */
async function probeBinaryVersion(hit, harness, meta, signal = null, env = process.env) {
  if (signal?.aborted) {
    return { version: 'unknown', health: 'ok', healthNote: null, timedOut: false, aborted: true };
  }
  const isWinBatch = IS_WIN && (hit.ext === '.cmd' || hit.ext === '.bat');
  const nodeShimScript = isWinBatch ? resolveWindowsNpmNodeShim(hit.path) : null;
  const useCmdBatch = isWinBatch && !nodeShimScript;

  let runCmd;
  let runArgs;
  if (!IS_WIN) {
    runCmd = hit.path;
    runArgs = ['--version'];
  } else if (hit.ext === '.ps1') {
    const resolvedPwsh = resolveWindowsCommand('pwsh');
    if (resolvedPwsh.blockedCwdShadow || !resolvedPwsh.path) {
      return {
        version: meta.localVersion || 'unknown',
        health: 'warn',
        healthNote: 'Refused to launch pwsh from current working directory',
        timedOut: false,
      };
    }
    runCmd = resolvedPwsh.path;
    runArgs = ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', hit.path, '--version'];
  } else if (nodeShimScript) {
    runCmd = process.execPath;
    runArgs = [nodeShimScript, '--version'];
  } else if (useCmdBatch) {
    const cmdExePath = resolveWindowsCmdExe();
    if (!cmdExePath) {
      return {
        version: meta.localVersion || 'unknown',
        health: 'warn',
        healthNote: 'Could not locate a trusted Windows cmd.exe interpreter',
        timedOut: false,
      };
    }
    runCmd = cmdExePath;
    try {
      runArgs = buildSafeCmdBatchArgs(hit.path, ['--version']);
    } catch (err) {
      return {
        version: meta.localVersion || 'unknown',
        health: 'warn',
        healthNote: err.message,
        timedOut: false,
      };
    }
  } else {
    runCmd = hit.path;
    runArgs = ['--version'];
  }

  const probeEnv = {
    ...(env && typeof env === 'object' ? env : process.env),
    GOTOOLCHAIN: 'local',
    RUSTUP_AUTO_INSTALL: '0',
    COREPACK_ENABLE_DOWNLOAD_PROMPT: '0',
    COREPACK_ENABLE_AUTO_PIN: '0',
    MISE_AUTO_INSTALL: '0',
    ASDF_AUTO_INSTALL: '0',
    UV_OFFLINE: '1',
    PIP_NO_INDEX: '1',
    NPM_CONFIG_OFFLINE: 'true',
    PNPM_CONFIG_OFFLINE: 'true',
  };
  const res = await execCapture(runCmd, runArgs, {
    timeoutMs: harness.id === 'hermes' ? 9000 : 4500,
    windowsVerbatimArguments: useCmdBatch,
    env: probeEnv,
    signal,
  });
  if (signal?.aborted || res?.aborted) {
    return { version: 'unknown', health: 'ok', healthNote: null, timedOut: false, aborted: true };
  }
  const timedOut = Boolean(res?.timedOut);
  const combined = `${res.stdout}\n${res.stderr}`.trim();

  // Detect VS Code copilot shim when Copilot CLI isn't actually installed
  if (harness.id === 'copilot' && /not found/i.test(combined)) {
    return {
      version: null,
      health: 'shim-only',
      healthNote: 'VS Code shim only — Copilot CLI is not installed yet',
      timedOut,
    };
  }

  // Classify Hermes probe output (preserve healthy version if slow/stale-locked, flag genuine repair errors)
  if (harness.id === 'hermes') {
    const hermesHome = IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : path.join(HOME, '.hermes');
    const hermesLockFile = path.join(hermesHome, '.hermes-update-in-progress.lock');
    const hasLockFile = fs.existsSync(hermesLockFile);
    const partialVer = parseHermesPartialVersion(res.stdout);
    const needsRepairMeta =
      HERMES_REPAIR_RE.test(combined) || (res.timedOut && hasLockFile && !partialVer);

    let fallbackVer = meta.localVersion;
    let rootCause = null;
    if (needsRepairMeta) {
      try {
        const stampPath = path.join(hermesHome, 'desktop-build-stamp.json');
        if (fs.existsSync(stampPath)) {
          const stamp = JSON.parse(fs.readFileSync(stampPath, 'utf8'));
          fallbackVer = stamp.version || fallbackVer;
        }
      } catch { /* optional version stamp unreadable or malformed */ }

      // Inspect hermes update.log for root-cause diagnostic hint
      try {
        const logPath = path.join(hermesHome, 'logs', 'update.log');
        if (fs.existsSync(logPath)) {
          const tail = fs.readFileSync(logPath, 'utf8').slice(-4000);
          const errLine = tail
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => /ObjectNotFound|non-zero exit status|did not finish|Error:/i.test(l));
          if (errLine) rootCause = errLine.slice(0, 140);
        }
      } catch { /* optional update.log unreadable */ }
    }

    const hermesResult = classifyHermesProbeResult(res, {
      hasLockFile,
      fallbackVer,
      rootCause,
      lockPath: hermesLockFile,
    });
    if (hermesResult) return { ...hermesResult, timedOut };
  }

  // Only trust a version parsed from stdout/stderr when the binary exited cleanly (exit code 0).
  // Rejects stack traces from crashed tools (e.g. `Node.js v22.1.0`) being misreported as a healthy harness version.
  const parsed = res.code === 0 && !res.timedOut ? parseVersionString(combined) : null;
  if (parsed) {
    return { version: parsed, health: 'ok', healthNote: null, timedOut };
  }

  if (meta.localVersion) {
    return {
      version: meta.localVersion,
      health: res.code !== 0 && /EPERM|error/i.test(combined) ? 'warn' : 'ok',
      healthNote: res.code !== 0 ? combined.split(/\r?\n/)[0]?.slice(0, 90) : null,
      timedOut,
    };
  }

  if (timedOut) {
    return { version: 'timeout', health: 'warn', healthNote: '--version timed out', timedOut: true };
  }

  return {
    version: 'unknown',
    health: res.code === 0 ? 'ok' : 'warn',
    healthNote: combined ? combined.split(/\r?\n/)[0]?.slice(0, 90) : null,
    timedOut,
  };
}

/**
 * Recursively compute directory or file size in bytes (bounded depth for speed).
 */
function getSizeBytes(targetPath, maxDepth = 4) {
  try {
    const st = fs.lstatSync(targetPath);
    if (!st.isDirectory()) return st.size;
    if (maxDepth <= 0) return 0;
    let total = 0;
    for (const entry of fs.readdirSync(targetPath, { withFileTypes: true })) {
      total += getSizeBytes(path.join(targetPath, entry.name), maxDepth - 1);
    }
    return total;
  } catch {
    return 0;
  }
}

// Harness-private bin dirs (#636): every entry is owned by one harness, so leftovers there are safe to list.
const EXTRA_PRIVATE_BIN_DIRS = [
  path.join(HOME, '.grok', 'bin'),
  path.join(HOME, '.opencode', 'bin'),
  path.join(HOME, '.pi', 'agent', 'bin'),
];
// ~/.herdr is also the user's config root, so it is scanned but keeps the filename-prefix allowlist.
const EXTRA_CLEAN_DIRS = [...EXTRA_PRIVATE_BIN_DIRS, path.join(HOME, '.herdr')];

/**
 * Scan known harness install directories for leftover .old / .old.* / .broken-* artifacts.
 */
export function scanLeftoverArtifacts(opts = {}) {
  const artifacts = [];
  // The host switch also covers this direct scan; explicit fixture directories still run.
  if (!Array.isArray(opts?.checkDirs) && hostDiscoveryDisabledByEnv()) return artifacts;
  const checkDirs = Array.isArray(opts?.checkDirs)
    ? opts.checkDirs
    : IS_WIN
      ? [
          path.join(HOME, '.local', 'bin'),
          ...EXTRA_CLEAN_DIRS,
          path.join(LOCAL_APPDATA, 'agy', 'bin'),
          path.join(LOCAL_APPDATA, 'hermes'),
          path.join(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        ]
      : [
          path.join(HOME, '.local', 'bin'),
          ...EXTRA_CLEAN_DIRS,
          path.join(HOME, '.hermes'),
          path.join(HOME, '.local', 'share', 'hermes'),
        ];

  // Restrict shared-directory backup/broken-dir cleanup strictly to built-in catalog harnesses
  // (plus custom harnesses that explicitly declare `cleanupPrefixes`) so an arbitrary custom
  // harness launcher command (e.g. `node`, `java`, `dotnet`) can never delete unrelated backups.
  const cfg = opts?.config && typeof opts.config === 'object' ? opts.config : loadConfig();
  const customCleanup = Array.isArray(cfg.customHarnesses)
    ? cfg.customHarnesses.flatMap((h) => (Array.isArray(h?.cleanupPrefixes) ? h.cleanupPrefixes : []))
    : [];
  const normalizePrefix = (s) => (IS_WIN ? s.toLowerCase() : s);
  const knownPrefixes = new Set(
    [
      ...HARNESS_CATALOG.flatMap((h) => [h.id, ...(h.commands || [])]),
      ...customCleanup,
    ]
      .map((s) => normalizePrefix(String(s || '').trim()))
      .filter(Boolean)
  );
  const knownPrivateDirs = new Set(
    (IS_WIN
      ? [
          ...EXTRA_PRIVATE_BIN_DIRS,
          path.join(LOCAL_APPDATA, 'agy', 'bin'),
          path.join(LOCAL_APPDATA, 'hermes'),
          path.join(LOCAL_APPDATA, 'Programs', 'OpenAI', 'Codex', 'bin'),
        ]
      : [
          ...EXTRA_PRIVATE_BIN_DIRS,
          path.join(HOME, '.hermes'),
          path.join(HOME, '.local', 'share', 'hermes'),
        ]
    )
      .map((d) => normalizeDir(d))
      .filter(Boolean)
  );
  const isHarnessOwnedArtifact = (name, dir) => {
    // Only exact known harness-private directories bypass the filename prefix allowlist
    if (knownPrivateDirs.has(normalizeDir(dir))) {
      return true;
    }
    const base = normalizePrefix(
      name
        .replace(/\.broken-[0-9-]+$/i, '')
        .replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '')
        .replace(/\.exe(?:\.old\..*)?$/i, '')
    );
    return knownPrefixes.has(base);
  };

  for (const dir of checkDirs) {
    try {
      if (!fs.existsSync(dir)) continue;
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const name = entry.name;
        const isOldBinary = /\.old(\.[0-9.]+)?$/i.test(name) || /\.exe\.old\./i.test(name);
        const isBrokenDir = /\.broken-[0-9-]+$/i.test(name);
        if ((isOldBinary || isBrokenDir) && isHarnessOwnedArtifact(name, dir)) {
          const fullPath = path.join(dir, name);
          let mtimeMs = 0;
          try { mtimeMs = fs.lstatSync(fullPath).mtimeMs || 0; } catch { /* unreadable mtime falls back to planBackupCleanup */ }
          artifacts.push({
            path: fullPath,
            name,
            type: isBrokenDir ? 'broken-dir' : 'old-binary',
            isDirectory: entry.isDirectory(),
            sizeBytes: getSizeBytes(fullPath),
            ...(mtimeMs > 0 ? { mtimeMs } : {}),
          });
        }
      }
    } catch { /* artifact dir absent or unreadable; skip */ }
  }

  return artifacts.sort((a, b) => b.sizeBytes - a.sizeBytes);
}

/**
 * Build a safe removal action for a duplicate (or swappable primary) install.
 */
export function buildRemoveAction(meta, hitPath) {
  const src = typeof meta?.source === 'string' ? meta.source : '';
  const pm = typeof meta?.packageManager === 'string' ? meta.packageManager : null;
  if (
    pm === 'app-bundle' ||
    pm === 'ide-extension' ||
    pm === 'scoop' ||
    pm === 'winget' ||
    pm === 'homebrew' ||
    pm === 'pnpm' ||
    pm === 'volta' ||
    pm === 'mise' ||
    pm === 'asdf' ||
    pm === 'bun' ||
    pm === 'yarn' ||
    pm === 'local-ambiguous' ||
    src === 'scoop' ||
    src === 'winget' ||
    src === 'homebrew' ||
    src === 'mise' ||
    src === 'asdf' ||
    src === 'bun global' ||
    src.startsWith('pnpm') ||
    src.startsWith('volta') ||
    src.startsWith('local pnpm') ||
    src.startsWith('local yarn') ||
    src.startsWith('local bun') ||
    src.startsWith('local package') ||
    src.startsWith('app bundle') ||
    src.startsWith('IDE extension') ||
    (typeof hitPath === 'string' && (/\.app[\\/]contents[\\/]/i.test(hitPath) || /[\\/]windowsapps[\\/]/i.test(hitPath)))
  ) {
    // Never delete individual files inside app bundles, IDE extensions, or package-manager-owned directories during duplicate cleanup.
    return null;
  }
  if (meta.source?.startsWith('npm (') && meta.npmPackage) {
    const prefixArg = meta.npmPrefix ? ` --prefix ${meta.npmPrefix}` : '';
    return {
      type: 'npm-global',
      pkg: meta.npmPackage,
      prefix: meta.npmPrefix || null,
      label: `npm uninstall -g${prefixArg} ${meta.npmPackage}`,
    };
  }
  if (meta.source?.startsWith('local npm') && meta.packageDir) {
    if (meta.verifiedWrapper) {
      return {
        type: 'local-npm-dir',
        dir: meta.packageDir,
        pkg: meta.npmPackage || null,
        verifiedWrapper: true,
        binDir: path.join(meta.packageDir, 'node_modules', '.bin'),
        label: `Remove wrapper ${meta.packageDir} and clean User PATH entry`,
      };
    }
    if (meta.npmPackage) {
      return {
        type: 'npm-local',
        dir: meta.packageDir,
        pkg: meta.npmPackage,
        label: `npm uninstall ${meta.npmPackage} (in ${path.basename(meta.packageDir)})`,
      };
    }
    return null;
  }
  if (hitPath && fs.existsSync(hitPath)) {
    return {
      type: 'file',
      filePath: hitPath,
      label: `Delete ${hitPath}`,
    };
  }
  return null;
}

/**
 * Check known standard harness install locations FIRST and tag whether each hit is on PATH or off PATH.
 */
function findKnownLocationInstalls(commandName, harness, pathDirSet, knownDirsOverride = null) {
  const knownDirs = Array.isArray(knownDirsOverride) ? knownDirsOverride : getKnownInstallDirs(harness);
  const exts = IS_WIN ? ['.exe', '.cmd', '.bat', '.ps1', ''] : [''];
  const hits = [];
  const seen = new Set();

  for (const dir of knownDirs) {
    if (typeof dir !== 'string' || !dir.trim()) continue;
    const norm = normalizeDir(dir);
    if (!norm || seen.has(norm)) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, commandName + ext);
      if (isExecutableFile(candidate)) {
        seen.add(norm);
        hits.push({
          command: commandName,
          path: candidate,
          dir,
          ext: ext.toLowerCase(),
          offPath: !pathDirSet.has(norm),
          fromKnownDir: true,
        });
        break;
      }
    }
  }
  return hits;
}

function detectScriptInterpreterInfo(item, opts = {}) {
  const targetPath = typeof item?.activePath === 'string' && item.activePath.trim() ? item.activePath : null;
  if (targetPath) {
    const shebang = inspectShebangRuntime(targetPath, opts);
    if (shebang?.kind) {
      return {
        kind: shebang.kind,
        explicitPath: Boolean(shebang.explicitPath),
        runtimePath: shebang.runtimePath || null,
        runtimeArch: shebang.runtimeArch || null,
        inspected: Boolean(shebang.inspected),
      };
    }
  }
  const src = String(item?.source || '');
  if (src === 'bun global' || item?.packageManager === 'bun') {
    return { kind: 'bun', explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
  }
  if (
    src.startsWith('npm') ||
    src.startsWith('local npm') ||
    src.startsWith('pnpm') ||
    src.startsWith('volta') ||
    src.startsWith('managed') ||
    (targetPath && /\.(cmd|bat|ps1)$/i.test(targetPath))
  ) {
    return { kind: 'node', explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
  }
  return { kind: null, explicitPath: false, runtimePath: null, runtimeArch: null, inspected: false };
}

const VALID_NPM_CPUS = new Set([
  'arm64',
  'x64',
  'ia32',
  'arm',
  'ppc64',
  's390x',
  'riscv64',
  'loong64',
  'mips',
  'mipsel',
]);

function mapHostArchToNpmCpu(host) {
  if (typeof host !== 'string') return null;
  const lower = host.trim().toLowerCase();
  const mapped = lower === 'x86' ? 'ia32' : lower;
  return VALID_NPM_CPUS.has(mapped) ? mapped : null;
}

const SINGLE_SEMVER_COMP_RE =
  /^(?:>=?|<=?|=|\^|~)?(?:\d+|[*xX])(?:\.(?:\d+|[*xX])){0,2}(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
const DIST_TAG_RE = /^[a-z][a-z0-9._-]{0,31}$/i;
const TARBALL_EXT_RE = /\.(?:tgz|tar\.gz|tar)$/i;
const SAFE_SEMVER_VER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;

function isSafeRegistryDepSpec(rawSpec) {
  if (typeof rawSpec !== 'string') return false;
  const trimmed = rawSpec.trim();
  if (!trimmed || trimmed.length > 128) return false;
  if (/[/:\\#]/.test(trimmed) || TARBALL_EXT_RE.test(trimmed)) return false;
  if (DIST_TAG_RE.test(trimmed)) return true;
  const branches = trimmed.split('||');
  if (branches.length > 8) return false;
  for (const branch of branches) {
    const tokens = branch.trim().split(/\s+/).filter(Boolean);
    if (tokens.length === 0 || tokens.length > 8) return false;
    for (let i = 0; i < tokens.length; i++) {
      const tok = tokens[i];
      if (tok === '-') {
        if (i === 0 || i === tokens.length - 1) return false;
        continue;
      }
      if (!SINGLE_SEMVER_COMP_RE.test(tok)) return false;
    }
  }
  return true;
}

function normalizeSafeNpmDir(rawDir, isWin) {
  if (typeof rawDir !== 'string' || !rawDir) return null;
  // Reject control chars, leading '-', leading/trailing whitespace (trimmed by npm), and '${' (expanded by npm).
  if (/[\x00-\x1f\x7f]/.test(rawDir) || rawDir.startsWith('-') || rawDir !== rawDir.trim() || rawDir.includes('${')) {
    return null;
  }
  if (isWin) {
    // Reject UNC paths (cmd.exe rejects UNC cwd and synchronous SMB probes stall) and literal '%'
    // which cmd.exe batch fallback cannot preserve verbatim.
    if (rawDir.includes('%')) return null;
    return /^[A-Za-z]:[\\/]/.test(rawDir) ? rawDir : null;
  }
  return rawDir.startsWith('/') && !rawDir.startsWith('//') ? rawDir : null;
}

function formatShellArgForLabel(arg, isWin) {
  if (!/[\s"'`$\\;&|<>()?*[\]{}]/.test(arg)) return arg;
  if (isWin) {
    return `'${arg.replace(/'/g, "''")}'`;
  }
  return `'${arg.replace(/'/g, "'\\''")}'`;
}

function readJsonManifestSingleFd(manifestPath) {
  let fd = null;
  try {
    const flags = (fs.constants.O_RDONLY || 0) | (fs.constants.O_NONBLOCK || 0);
    fd = fs.openSync(manifestPath, flags);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size <= 0 || st.size > 512 * 1024) return { exists: true, json: null };
    const buf = Buffer.alloc(st.size);
    let offset = 0;
    while (offset < st.size) {
      const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
      if (n <= 0) break;
      offset += n;
    }
    return { exists: true, json: JSON.parse(buf.subarray(0, offset).toString('utf8')) };
  } catch (err) {
    if (err && (err.code === 'ENOENT' || err.code === 'ENOTDIR')) {
      return { exists: false, json: null };
    }
    return { exists: true, json: null };
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch { /* best-effort fd close */ }
    }
  }
}

function verifyInstalledNpmPackageIdentity(item, pkg, isLocal) {
  if (Array.isArray(item?.npmPackages) && item.npmPackages.length > 0 && !item.npmPackages.includes(pkg)) {
    return { ok: false, version: null };
  }
  if (typeof item?.packageDir !== 'string' || !item.packageDir) {
    return { ok: !isLocal, version: null };
  }

  const pkgDirOnDisk = isLocal ? path.join(item.packageDir, 'node_modules', ...pkg.split('/')) : item.packageDir;

  // Do not overwrite `npm link`ed package directories (symlinks/junctions) for either global or local installs.
  try {
    if (fs.lstatSync(pkgDirOnDisk).isSymbolicLink()) return { ok: false, version: null };
  } catch {
    return { ok: false, version: null };
  }

  if (isLocal) {
    // Require a readable project manifest declaring a registry semver/range/tag for this package.
    const rootManifest = readJsonManifestSingleFd(path.join(item.packageDir, 'package.json'));
    if (!rootManifest.exists || !rootManifest.json || typeof rootManifest.json !== 'object') {
      return { ok: false, version: null };
    }
    const deps = {
      ...rootManifest.json.dependencies,
      ...rootManifest.json.devDependencies,
      ...rootManifest.json.optionalDependencies,
    };
    if (!isSafeRegistryDepSpec(deps[pkg])) {
      return { ok: false, version: null };
    }
  }

  // Require a readable installed package manifest whose `name` matches `pkg` (prevents alias hijacks).
  const manifest = readJsonManifestSingleFd(path.join(pkgDirOnDisk, 'package.json'));
  if (!manifest.exists || !manifest.json || typeof manifest.json !== 'object') {
    return { ok: false, version: null };
  }
  const manifestName = typeof manifest.json.name === 'string' ? manifest.json.name.trim() : null;
  if (manifestName !== pkg) {
    return { ok: false, version: null };
  }
  const rawVer = typeof manifest.json.version === 'string' ? manifest.json.version.trim() : '';
  const verifiedVersion = SAFE_SEMVER_VER_RE.test(rawVer) ? rawVer : null;
  return { ok: true, version: verifiedVersion };
}

function isItemHomebrewCellarOwned(item, isWin, opts = {}) {
  if (isWin) return false;
  const realpathSyncFn = typeof opts?.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  for (const cand of [item?.activePath, item?.packageDir, item?.npmPrefix]) {
    if (typeof cand !== 'string' || !cand) continue;
    if (isHomebrewCellarPath(cand, false)) return true;
    try {
      const real = realpathSyncFn(cand);
      if (isHomebrewCellarPath(real, false)) return true;
    } catch { /* candidate realpath unavailable; try next */ }
  }
  return false;
}

function buildNpmFixArchAction(item, host, isWin, opts = {}, note = null) {
  const isLocalNpm = Boolean(item?.source?.startsWith('local npm'));
  const isGlobalNpm = !isLocalNpm && Boolean(item?.source?.startsWith('npm'));
  if (isItemHomebrewCellarOwned(item, isWin, opts)) {
    return { matched: true, rejected: true, action: null };
  }
  if (!isLocalNpm && !isGlobalNpm) {
    return { matched: false, rejected: false, action: null };
  }

  const npmCpu = mapHostArchToNpmCpu(host);
  const pkg = typeof item?.npmPackage === 'string' ? item.npmPackage.trim() : '';
  if (!npmCpu || !pkg || !SAFE_NPM_PKG_RE.test(pkg)) {
    return { matched: true, rejected: true, action: null };
  }

  if (isLocalNpm) {
    // Validate packageDir BEFORE any manifest I/O (rejects UNC paths immediately without SMB stalls).
    const safePackageDir = normalizeSafeNpmDir(item.packageDir, isWin);
    if (!safePackageDir) return { matched: true, rejected: true, action: null };
    const identity = verifyInstalledNpmPackageIdentity(item, pkg, true);
    if (!identity.ok || !identity.version) {
      return { matched: true, rejected: true, action: null };
    }
    return {
      matched: true,
      rejected: false,
      action: {
        available: true,
        label: `npm install --no-save --cpu=${npmCpu} ${pkg}@${identity.version}`,
        cmd: 'npm',
        args: ['install', '--no-save', `--cpu=${npmCpu}`, `${pkg}@${identity.version}`],
        cwd: safePackageDir,
        ...(note ? { note } : {}),
      },
    };
  }

  // When packageDir is known for a global npm hit (e.g. a symlink into a project's node_modules
  // outside lib/node_modules) without a verified owning npmPrefix, withhold global reinstall.
  if (item.packageDir && !item.npmPrefix) {
    return { matched: true, rejected: true, action: null };
  }

  let prefix = null;
  if (item.npmPrefix !== undefined && item.npmPrefix !== null && item.npmPrefix !== '') {
    prefix = normalizeSafeNpmDir(item.npmPrefix, isWin);
    if (!prefix) return { matched: true, rejected: true, action: null };
  }
  if (item.packageDir && !normalizeSafeNpmDir(item.packageDir, isWin)) {
    return { matched: true, rejected: true, action: null };
  }
  const identity = verifyInstalledNpmPackageIdentity(item, pkg, false);
  if (!identity.ok) {
    return { matched: true, rejected: true, action: null };
  }

  const prefixArgs = prefix ? ['--prefix', prefix] : [];
  const prefixLabel = prefix ? ` --prefix ${formatShellArgForLabel(prefix, isWin)}` : '';
  return {
    matched: true,
    rejected: false,
    action: {
      available: true,
      label: `npm install -g${prefixLabel} --cpu=${npmCpu} ${pkg}@latest`,
      cmd: 'npm',
      args: ['install', '-g', ...prefixArgs, `--cpu=${npmCpu}`, `${pkg}@latest`],
      ...(note ? { note } : {}),
    },
  };
}

/**
 * Classify a script-based runtime architecture (`js/*` or `py/*`) by inspecting the script's
 * interpreter shebang/source and checking whether the runtime architecture was directly confirmed.
 */
export function classifyScriptRuntimeArch(item, archEval, opts = {}) {
  const rawArch = String(archEval?.arch || '');
  const archLower = rawArch.toLowerCase();
  const isJs = archLower.startsWith('js/');
  const isPy = archLower.startsWith('py/');
  if (!isJs && !isPy) return null;

  const rawRtArch = rawArch.slice(3);
  const rtArch = archLower.slice(3) || 'emulated';
  const interp = detectScriptInterpreterInfo(item, opts);
  const runtimeLabel = isPy
    ? 'Python'
    : interp.kind === 'bun'
      ? 'Bun'
      : interp.kind === 'deno'
        ? 'Deno'
        : interp.kind === 'node'
          ? 'Node.js'
          : 'JavaScript';
  const confirmedInspected = Boolean(
    interp.inspected && interp.runtimeArch && interp.runtimeArch.toLowerCase() === rtArch
  );
  const src = String(item?.source || '');
  const isManagedNodePkg =
    src.startsWith('npm') || src.startsWith('local npm') || src.startsWith('managed');
  const isManagedPureJsNode = isJs && interp.kind === 'node' && isManagedNodePkg && !interp.explicitPath;

  return {
    family: isJs ? 'js' : 'py',
    rawRtArch,
    rtArch,
    interp,
    runtimeLabel,
    confirmedInspected,
    isManagedNodePkg,
    isManagedPureJsNode,
  };
}

function isX64OnlyOnArm64Platform(harness, hostArch, platform = process.platform) {
  if (harness?.arm64NativeStatus !== 'x64-only' || hostArch !== 'arm64') return false;
  const platforms = Array.isArray(harness.arm64NotePlatforms) ? harness.arm64NotePlatforms : null;
  return !platforms || platforms.includes(platform);
}

/**
 * Build the human-readable architecture mismatch note for a scanned harness item.
 */
export function buildArchNote(harness, archEval, scriptRt = undefined, opts = {}) {
  if (!archEval?.mismatch) return null;
  const hostArch = archEval.hostArch;
  const platform = opts?.platform || process.platform;
  if (archEval.status === 'incompatible') {
    return `Installed binary is ${archEval.arch}, which is incompatible with this ${hostArch} host`;
  }
  if (isX64OnlyOnArm64Platform(harness, hostArch, platform) && harness.arm64Note) {
    return harness.arm64Note;
  }
  const rt = scriptRt !== undefined ? scriptRt : classifyScriptRuntimeArch(harness, archEval, opts);
  if (rt?.family === 'js') {
    const rtArchLabel = rt.rawRtArch || rt.rtArch;
    if (rt.confirmedInspected) {
      return `${rt.runtimeLabel} script runs on ${rtArchLabel} ${rt.runtimeLabel}${rt.interp.runtimePath ? ` (${rt.interp.runtimePath})` : ''} under emulation on a ${hostArch} host`;
    }
    if (rt.isManagedPureJsNode) {
      return `Pure-JS CLI runs on ${rtArchLabel} Node.js under emulation on a ${hostArch} host`;
    }
    return `Script runtime arch (${rtArchLabel}) was inferred from hm's Node.js process on a ${hostArch} host; verify interpreter arch`;
  }
  if (rt?.family === 'py') {
    const rtArchLabel = rt.rawRtArch || rt.rtArch;
    if (rt.confirmedInspected) {
      return `Python script runs on ${rtArchLabel} Python${rt.interp.runtimePath ? ` (${rt.interp.runtimePath})` : ''} under emulation on a ${hostArch} host`;
    }
    return `Python runtime arch (${rtArchLabel}) was inferred from hm's Node.js process on a ${hostArch} host; verify interpreter arch`;
  }
  return `Installed binary is ${archEval.arch} on a ${hostArch} host (running emulated)`;
}

function buildFixArchActionWithScriptRt(item, archEval, opts = {}, precomputedScriptRt = undefined) {
  if (!archEval?.mismatch) return null;

  const host = archEval.hostArch;
  const archLower = String(archEval.arch || '').toLowerCase();
  const platform = opts?.platform || process.platform;
  const isWin = platform === 'win32';
  const isX64OnlyHere = Array.isArray(item?.arm64NotePlatforms)
    ? isX64OnlyOnArm64Platform(item, host, platform)
    : isWin && host === 'arm64' && item?.arm64NativeStatus === 'x64-only';

  if (archEval.status === 'incompatible') {
    // Restore native reinstall for npm-installed binaries where --cpu=<host> can fetch the right build.
    // Never claim emulation/Rosetta, never offer --cpu for script runtimes (js/*, py/*), and keep null for non-npm sources.
    if (archLower.startsWith('js/') || archLower.startsWith('py/')) return null;
    if (isX64OnlyHere) return null;
    return buildNpmFixArchAction(
      item,
      host,
      isWin,
      opts,
      `Installed ${archEval.arch} binary is incompatible with ${host}; reinstall the native ${host} build via npm.`
    ).action;
  }

  const scriptRt =
    precomputedScriptRt !== undefined ? precomputedScriptRt : classifyScriptRuntimeArch(item, archEval, opts);
  if (scriptRt?.family === 'js') {
    const { rtArch, interp, runtimeLabel, confirmedInspected, isManagedPureJsNode } = scriptRt;
    if (confirmedInspected) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} ${runtimeLabel} runtime`,
        note: `${runtimeLabel} script runs on ${rtArch} ${runtimeLabel}${interp.runtimePath ? ` (${interp.runtimePath})` : ''} under emulation on ${host}; reinstalling the package does not change runtime architecture. Install or switch to native ${host} ${runtimeLabel} instead.`,
      };
    }
    if (isManagedPureJsNode) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} Node.js runtime`,
        note: `Pure-JS CLI runs on ${rtArch} Node.js under emulation on ${host}; reinstalling the npm package does not change Node.js architecture. Install or switch to native ${host} Node.js instead.`,
      };
    }
    return {
      available: false,
      cmd: null,
      args: [],
      label: `Verify native ${host} ${runtimeLabel} runtime`,
      note: `${runtimeLabel} script runtime architecture (${rtArch}) was inferred from hm's Node.js process on ${host}; verify that the script's ${runtimeLabel} executable is a native ${host} build (reinstalling the package does not change runtime architecture).`,
    };
  }

  if (scriptRt?.family === 'py') {
    const { rtArch, interp, confirmedInspected } = scriptRt;
    if (confirmedInspected) {
      return {
        available: false,
        cmd: null,
        args: [],
        label: `Switch to native ${host} Python runtime`,
        note: `Python script runs on ${rtArch} Python${interp.runtimePath ? ` (${interp.runtimePath})` : ''} under emulation on ${host}; reinstalling the package does not change interpreter architecture. Install or switch to native ${host} Python instead.`,
      };
    }
    return {
      available: false,
      cmd: null,
      args: [],
      label: `Verify native ${host} Python runtime`,
      note: `Python script runtime architecture (${rtArch}) was inferred from hm's Node.js process on ${host}; verify that the script's Python interpreter is a native ${host} build (reinstalling the package does not change interpreter architecture).`,
    };
  }

  if (isX64OnlyHere) {
    return {
      available: false,
      isCheckOnly: true,
      note: item.arm64Note || 'No native Windows ARM64 release is published upstream yet (running via Prism emulation).',
      label: 'No native ARM64 build available yet',
      cmd: null,
      args: [],
    };
  }

  const npmFixRes = buildNpmFixArchAction(item, host, isWin, opts);
  if (npmFixRes.action) return npmFixRes.action;
  if (npmFixRes.rejected) {
    return {
      available: false,
      note: `Reinstall the native ${host} build manually for this installation.`,
      label: `Manual ${host} reinstall required`,
      cmd: null,
      args: [],
    };
  }

  const inst = resolveInstallAction(item, opts);
  if (inst?.cmd) {
    return {
      available: true,
      label: `Reinstall native ${host}: ${inst.label}`,
      cmd: inst.cmd,
      args: inst.args || [],
    };
  }

  return {
    available: false,
    note: `Reinstall the native ${host} build from ${item.homepage || item.vendor}.`,
    label: `Manual ${host} reinstall required`,
    cmd: null,
    args: [],
  };
}

export function buildFixArchAction(item, archEval, opts = {}) {
  return buildFixArchActionWithScriptRt(item, archEval, opts, undefined);
}

/**
 * Resolve final harness health & healthNote considering PATH visibility.
 * Only replaces healthNote with the off-PATH hint when the binary itself probed healthy (`ok`);
 * never clobbers `needs-repair` or `shim-only` diagnostics.
 */
export function resolveHealthWithPath(probe, primaryInPath, primaryDir) {
  const offPathHealthy = !primaryInPath && probe?.health === 'ok';
  return {
    health: offPathHealthy ? 'not-in-path' : probe?.health,
    healthNote: offPathHealthy
      ? `Installed on disk, but ${primaryDir} is missing from PATH`
      : probe?.healthNote,
  };
}

function normalizeOnlyIds(raw) {
  if (!Array.isArray(raw) && !(raw instanceof Set)) return null;
  const ids = [...raw].filter((id) => typeof id === 'string' && id.trim()).map((id) => id.trim().toLowerCase());
  return new Set(ids);
}

/**
 * Scan the host for all cataloged harnesses, duplicates, off-PATH installs, architecture mismatches, and leftover artifacts.
 */
export async function scanHostHarnesses(opts = {}) {
  if ((opts?.env || process.env)?.HM_REPRO_OVERLAY) { const ov = getReproOverlayHarnesses(opts); if (ov) return ov; }
  const startWipeGen = getLocalCacheWipeGeneration();
  const signal = opts?.signal || null;
  if (signal?.aborted) return { harnesses: [], artifacts: [] };
  const cacheDir = opts?.cacheDir ?? null;
  const useCachedInstalledOnly = Boolean(opts?.useCachedInstalledOnly);
  const skipCacheWrite = Boolean(opts?.skipCacheWrite);
  const cacheOpts = cacheDir ? { cacheDir } : {};
  const versionCacheDir = path.dirname(getVersionCachePath(cacheOpts));
  const startWipeMarker = readCacheWipeMarker(versionCacheDir);
  // Tiered refresh (#266): `onlyIds` narrows the scan to the listed harnesses (no other binary is probed, no
  // artifact sweep); `bypassVersionCache` drops the binary-signature version fallback so a probe is never masked.
  const onlyIds = normalizeOnlyIds(opts?.onlyIds);
  const bypassVersionCache = Boolean(opts?.bypassVersionCache);

  const cfg = opts?.config && typeof opts.config === 'object' ? opts.config : loadConfig();
  const fullCatalog = getEffectiveCatalog(cfg.customHarnesses);
  const catalog = onlyIds ? fullCatalog.filter((h) => onlyIds.has(String(h.id).toLowerCase())) : fullCatalog;
  const ignoredSet = new Set(
    (Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [])
      .filter((s) => typeof s === 'string')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean)
  );
  const discovery = resolveDiscoveryRoots(opts);
  const offlineSkipProbes = !('confinedProbes' in discovery && discovery.confinedProbes) && isOfflineMode({ env: opts?.env || process.env, offline: opts?.offline, configOffline: opts?.configOffline });
  const globalNpm = readGlobalNpmPackages(discovery.npmRoots);
  const { dirs: pathDirs, dirSet: pathDirSet } = getPathDirInfo(discovery.pathDirs);
  const hostArch = getHostArch();
  const versionCache = readVersionCache(cacheOpts);

  const results = await Promise.all(
    catalog.map(async (harness) => {
      // 1. Check known install locations FIRST so off-PATH binaries and orphaned copies are always found
      const knownHits = [];
      for (const cmd of harness.commands) {
        for (const hit of findKnownLocationInstalls(cmd, harness, pathDirSet, discovery.knownBinDirs)) {
          if (!('confinedProbes' in discovery && discovery.confinedProbes) || isConfinedSandboxExecutable(hit.path, opts?.env || process.env)) knownHits.push(hit);
        }
      }

      // 2. Walk PATH in resolution order so the active shell binary always comes first when on PATH
      const pathHits = [];
      for (const cmd of harness.commands) {
        for (const hit of findAllOnPath(cmd, pathDirs)) {
          if (!('confinedProbes' in discovery && discovery.confinedProbes) || isConfinedSandboxExecutable(hit.path, opts?.env || process.env)) pathHits.push(hit);
        }
      }

      // 3. Merge: PATH hits first (exact shell priority), followed by off-PATH known-location hits
      // Deduplicate by both normalized dir+cmd AND resolved realpath so junctions/symlinks (e.g. Herdr) aren't double-counted
      const allHits = [];
      const seenHitDirs = new Set();
      const seenRealPaths = new Set();
      for (const hit of pathHits) {
        const key = `${normalizeDir(hit.dir)}::${hit.command.toLowerCase()}`;
        const real = resolveRealPathLower(hit.path);
        if (seenHitDirs.has(key) || (real && seenRealPaths.has(real))) continue;
        seenHitDirs.add(key);
        if (real) seenRealPaths.add(real);
        allHits.push(hit);
      }
      for (const hit of knownHits) {
        const key = `${normalizeDir(hit.dir)}::${hit.command.toLowerCase()}`;
        const real = resolveRealPathLower(hit.path);
        if (seenHitDirs.has(key) || (real && seenRealPaths.has(real))) continue;
        seenHitDirs.add(key);
        if (real) seenRealPaths.add(real);
        allHits.push(hit);
      }

      // Also record global npm packages belonging to this harness across all prefixes even if shadowed
      const npmInstalls = [];
      for (const pkg of harness.npmPackages || []) {
        const entries = globalNpm.get(pkg);
        if (Array.isArray(entries)) {
          for (const entry of entries) {
            npmInstalls.push(entry);
          }
        }
      }

      const defaultInstallAction = resolveInstallAction(harness);
      const tier = normalizeSupportTier(harness.tier, 2);
      if (allHits.length === 0 && npmInstalls.length === 0) {
        return {
          ...harness,
          tier,
          defaultInstall: defaultInstallAction,
          installed: false,
          inPath: false,
          activePath: null,
          activeCommand: null,
          installedVersion: null,
          binaryMtimeMs: null,
          binarySizeBytes: null,
          fromVersionCache: false,
          source: null,
          packageManager: null,
          packageName: null,
          brewKind: null,
          brewPrefix: null,
          scoopScope: null,
          localPackageManager: null,
          managedByApp: null,
          npmPackage: harness.npmPackages?.[0] || null,
          packageDir: null,
          health: 'not-installed',
          healthNote: null,
          duplicates: [],
          npmInstalls: [],
          updateAction: null,
          removeAction: null,
          addToPathAction: null,
        };
      }

      const fallbackNpmDir =
        npmInstalls[0]?.binDir ||
        discovery.npmBinDirs?.[0] ||
        (IS_WIN ? path.join(APPDATA, 'npm') : path.dirname(process.execPath));
      const primaryHit = allHits[0] || {
        command: harness.commands[0],
        path: npmInstalls[0].dir,
        dir: fallbackNpmDir,
        ext: '',
        offPath: !pathDirSet.has(normalizeDir(fallbackNpmDir)),
      };
      const primaryInPath = !primaryHit.offPath;

      const meta = classifyInstall(primaryHit, harness, globalNpm, discovery.npmBinDirs);
      const binarySig = allHits.length > 0 ? getBinaryFileSignature(primaryHit.path) : null;
      const cachedEntry =
        binarySig && !bypassVersionCache ? getCachedInstalledVersion(harness.id, binarySig, versionCache) : null;

      let probe;
      if (allHits.length > 0) {
        if (useCachedInstalledOnly || offlineSkipProbes) {
          if (meta.source === 'VS Code shim') {
            probe = {
              version: null,
              health: 'shim-only',
              healthNote: 'VS Code shim detected (standalone CLI not installed)',
              timedOut: false,
              fromVersionCache: false,
              needsLiveProbe: true,
            };
          } else if (meta.localVersion) {
            probe = {
              version: meta.localVersion,
              health: 'ok',
              healthNote: null,
              timedOut: false,
              fromVersionCache: false,
              needsLiveProbe: true,
            };
          } else if (cachedEntry) {
            probe = {
              version: cachedEntry.installedVersion,
              health: 'ok',
              healthNote: null,
              timedOut: false,
              fromVersionCache: true,
              cachedCheckedAt: cachedEntry.checkedAt ?? null,
              needsLiveProbe: true,
            };
          } else {
            probe = {
              version: 'unknown',
              health: 'ok',
              healthNote: null,
              timedOut: false,
              fromVersionCache: false,
              needsLiveProbe: true,
            };
          }
        } else if (signal?.aborted) {
          return null;
        } else {
          const liveProbe = await probeBinaryVersion(primaryHit, harness, meta, signal, opts.env || process.env);
          if (signal?.aborted) return null;
          probe = applyCachedProbeFallback(liveProbe, cachedEntry, binarySig);
        }
      } else {
        probe = {
          version: npmInstalls[0].version || 'unknown',
          health: 'ok',
          healthNote: null,
          timedOut: false,
          fromVersionCache: false,
        };
      }

      // Build duplicate list (deduplicate multi-bin aliases inside the exact same install folder
      // and canonical physical package directories so aliased/symlinked prefixes never double-count)
      const duplicates = [];
      const seenInstallKeys = new Set([
        `${normalizeDir(primaryHit.dir)}::${(meta.npmPackage || '').toLowerCase()}`,
      ]);
      const seenPackageRealDirs = new Set();
      if (meta.packageDir) {
        const realPrimaryPkg = resolveRealPathLower(meta.packageDir);
        if (realPrimaryPkg) seenPackageRealDirs.add(realPrimaryPkg);
      }

      for (const hit of allHits.slice(1)) {
        const dupMeta = classifyInstall(hit, harness, globalNpm, discovery.npmBinDirs);
        // Never treat VS Code's built-in copilot shim as a removable duplicate when a real CLI is installed
        if (dupMeta.source === 'VS Code shim') continue;
        const installKey = `${normalizeDir(hit.dir)}::${(dupMeta.npmPackage || '').toLowerCase()}`;
        const realDupPkg = dupMeta.packageDir ? resolveRealPathLower(dupMeta.packageDir) : '';
        if (seenInstallKeys.has(installKey) || (realDupPkg && seenPackageRealDirs.has(realDupPkg))) continue;
        seenInstallKeys.add(installKey);
        if (realDupPkg) seenPackageRealDirs.add(realDupPkg);
        const sizeTarget = dupMeta.packageDir || hit.path;
        duplicates.push({
          command: hit.command,
          path: hit.path,
          source: dupMeta.source,
          npmPackage: dupMeta.npmPackage,
          packageDir: dupMeta.packageDir,
          version: dupMeta.localVersion,
          offPath: Boolean(hit.offPath),
          sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(sizeTarget, 5),
          reason: hit.offPath
            ? 'installed off PATH (orphaned)'
            : hit.command === primaryHit.command
              ? 'shadowed on PATH'
              : 'extra install on PATH',
          removeAction: buildRemoveAction(dupMeta, hit.path),
        });
      }

      // Check for extra global npm packages not already represented
      for (const np of npmInstalls) {
        const npmBinLower = normalizeDir(
          np.binDir ||
            discovery.npmBinDirs?.[0] ||
            (IS_WIN ? path.join(APPDATA, 'npm') : path.dirname(process.execPath))
        );
        const key = `${npmBinLower}::${np.name.toLowerCase()}`;
        const realNpDir = resolveRealPathLower(np.dir);
        if (seenInstallKeys.has(key) || (realNpDir && seenPackageRealDirs.has(realNpDir))) continue;
        seenInstallKeys.add(key);
        if (realNpDir) seenPackageRealDirs.add(realNpDir);
        const dupMeta = {
          source: `npm (${np.name})`,
          npmPackage: np.name,
          npmPrefix: np.npmPrefix || null,
          packageDir: np.dir,
          localVersion: np.version,
        };
        duplicates.push({
          command: np.name,
          path: np.dir,
          source: dupMeta.source,
          npmPackage: np.name,
          packageDir: np.dir,
          version: np.version,
          offPath: !pathDirSet.has(npmBinLower),
          sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(np.dir, 5),
          reason: 'duplicate global npm package',
          // Carry exact prefix into removal action; withhold removal if prefix cannot be determined safely
          removeAction: dupMeta.npmPrefix ? buildRemoveAction(dupMeta, np.dir) : null,
        });
      }

      // If it's ONLY a VS Code shim and not installed, treat as not installed (but record shim note)
      const isShimOnly = probe.health === 'shim-only' && duplicates.length === 0;

      // Dynamic latestSource override if we detected a specific npm package (e.g. pi legacy vs new),
      // except legacy OpenCode 1.x (`opencode-ai`), which stays pointed at `@opencode/cli` so 2.x updates are detected.
      let latestSource = harness.latestSource;
      if (meta.npmPackage && !(harness.id === 'opencode' && meta.npmPackage === 'opencode-ai')) {
        latestSource = { type: 'npm', pkg: meta.npmPackage };
      }

      const rawArch = detectHarnessArch(primaryHit, meta, { pathDirs });
      const archEval = evaluateArchMatch(rawArch, hostArch);

      const pinnedVersion = cfg.pinnedVersions?.[harness.id] || null;
      const ignored = ignoredSet.has(String(harness.id ?? '').trim().toLowerCase());
      const overrideCmd = cfg.updateOverrides?.[harness.id] || null;

      const resolvedHealth = resolveHealthWithPath(probe, primaryInPath, primaryHit.dir);

      const scriptRt =
        archEval.mismatch && archEval.status !== 'incompatible'
          ? classifyScriptRuntimeArch({ activePath: primaryHit.path, source: meta.source }, archEval, { pathDirs })
          : null;

      /** @type {Record<string, any>} */
      const item = {
        ...harness,
        tier,
        defaultInstall: defaultInstallAction,
        installed: !isShimOnly,
        ignored,
        pinnedVersion,
        inPath: primaryInPath,
        shimOnly: isShimOnly,
        activePath: primaryHit.path,
        activeDir: primaryHit.dir,
        activeCommand: primaryHit.command,
        installedVersion: probe.version,
        binaryMtimeMs: binarySig?.mtimeMs ?? null,
        binarySizeBytes: binarySig?.sizeBytes ?? null,
        fromVersionCache: Boolean(probe.fromVersionCache),
        ...(probe.needsLiveProbe ? { needsLiveProbe: true } : {}),
        ...(probe.cachedCheckedAt ? { cachedCheckedAt: probe.cachedCheckedAt } : {}),
        source: meta.source,
        packageManager: meta.packageManager || null,
        packageName: meta.packageName || null,
        brewKind: meta.brewKind || null,
        brewPrefix: meta.brewPrefix || null,
        scoopScope: meta.scoopScope || null,
        localPackageManager: meta.localPackageManager || null,
        localRegistrySpecValid: meta.localRegistrySpecValid ?? null,
        voltaRootMismatch: Boolean(meta.voltaRootMismatch),
        managerRootMismatch: Boolean(meta.managerRootMismatch),
        managedByApp: meta.managedByApp || null,
        ...(meta.pythonToolAmbiguous ? { pythonToolAmbiguous: true } : {}),
        npmPackage: meta.npmPackage,
        npmPrefix: meta.npmPrefix || null,
        packageDir: meta.packageDir,
        arch: archEval.arch,
        hostArch: archEval.hostArch,
        archStatus: archEval.status,
        archMismatch: archEval.mismatch,
        archLabel: archEval.label,
        archNote: buildArchNote(harness, archEval, scriptRt),
        sizeBytes: useCachedInstalledOnly ? 0 : getSizeBytes(meta.packageDir || primaryHit.path, 5),
        latestSource,
        health: resolvedHealth.health,
        healthNote: resolvedHealth.healthNote,
        healthDetail: probe.healthDetail || null,
        staleLockPath: probe.staleLockPath || null,
        duplicates,
        npmInstalls,
        removeAction: buildRemoveAction(meta, primaryHit.path),
        addToPathAction: !primaryInPath
          ? { dir: primaryHit.dir, label: `Add ${primaryHit.dir} to User PATH` }
          : null,
        repairAction: harness.repairAction || (probe.health === 'needs-repair' ? resolveUpdateAction({ id: harness.id, health: 'needs-repair' }) : null),
        doctorAction: harness.doctorAction || null,
      };
      item.updateAction = overrideCmd
        ? {
            label: overrideCmd,
            cmd: IS_WIN ? 'pwsh' : 'bash',
            args: IS_WIN ? ['-NoProfile', '-Command', overrideCmd] : ['-lc', overrideCmd],
          }
        : resolveUpdateAction(item);
      item.fixArchAction = buildFixArchActionWithScriptRt(item, archEval, { pathDirs }, scriptRt);
      return item;
    })
  );

  const harnesses = signal?.aborted ? [] : results.filter(Boolean);

  if (!useCachedInstalledOnly && !offlineSkipProbes && !skipCacheWrite && !signal?.aborted) {
    const verifiedHarnesses = harnesses.filter((h) => h && !h.needsLiveProbe);
    if (verifiedHarnesses.length > 0) {
      withCacheWipeLock(versionCacheDir, () => {
        if (
          getLocalCacheWipeGeneration() !== startWipeGen ||
          hasCacheWipeOccurred(versionCacheDir, startWipeMarker)
        ) {
          return;
        }
        recordInstalledVersionCache(verifiedHarnesses, { ...cacheOpts, skipUnverified: true });
      });
    }
  }

  const artifacts =
    useCachedInstalledOnly || onlyIds || signal?.aborted
      ? []
      : scanLeftoverArtifacts({
          config: cfg,
          ...(discovery.artifactDirs !== null ? { checkDirs: discovery.artifactDirs } : {}),
        });
  return { harnesses, artifacts };
}

/**
 * Fast frame-1 startup scan: purely cache/metadata-only (never spawns `--version` probes),
 * reuses verified cached installed versions, marks cache misses with `needsLiveProbe: true`,
 * and hydrates cached `latestVersion` / `updateStatus` from `version-cache.json`.
 */
export async function scanHostHarnessesFast(opts = {}) {
  const result = await scanHostHarnesses({
    ...opts,
    useCachedInstalledOnly: true,
    skipCacheWrite: true,
  });
  hydrateHarnessesFromVersionCache(result.harnesses, opts?.cacheDir ? { cacheDir: opts.cacheDir } : {});
  return result;
}
