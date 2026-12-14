import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, IS_WSL, normalizeFsPath } from '../platform.js';
import { isWslInteropDir, partitionWslPathDirs } from '../inventory-cache.js';
import { isExecutableFile } from '../fs-safe.js';
import { resolveSandboxedDiscoveryRoots } from '../repro/overlay.js';

export const HOME = os.homedir();
export const LOCAL_APPDATA = process.env.LOCALAPPDATA || path.join(HOME, 'AppData', 'Local');
export const APPDATA = process.env.APPDATA || path.join(HOME, 'AppData', 'Roaming');
export const PROGRAM_FILES = process.env.ProgramFiles || 'C:\\Program Files';
export const MAX_SHIM_INSPECT_BYTES = 64 * 1024;

export const TRUSTED_HOMEBREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);
export const SCOOP_RUNTIME_PACKAGE_NAMES = new Set([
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

export function normalizeDir(dir) {
  return normalizeFsPath(dir);
}

export function isWindowsMountInWsl(dir) {
  return isWslInteropDir(dir, { isWsl: IS_WSL });
}

export function getPathDirInfo(pathDirsOverride = null) {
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
export function hostDiscoveryDisabledByEnv() {
  return /^(?:1|true|yes)$/i.test(String(process.env.HM_DISABLE_HOST_DISCOVERY || '').trim());
}

export function resolveDiscoveryRoots(opts = {}) {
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

export function resolveRealPathLower(filePath) {
  if (!filePath) return '';
  try {
    const real = fs.realpathSync(filePath);
    return IS_WIN ? real.toLowerCase() : real;
  } catch {
    return normalizeDir(filePath);
  }
}

export function listNvmBinDirs() {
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

export function normalizeSafeAbsoluteRootDir(raw, isWin) {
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
 * Walk PATH directories in order and find ALL executable hits for a command name.
 * Deduplicates same-directory shim triplets (.exe/.cmd/.ps1) into one entry per directory.
 */
export function findAllOnPath(commandName, pathDirs = null) {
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

/**
 * Check known standard harness install locations FIRST and tag whether each hit is on PATH or off PATH.
 */
export function findKnownLocationInstalls(commandName, harness, pathDirSet, knownDirsOverride = null) {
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

export function toForwardSlash(p) {
  return typeof p === 'string' ? p.replace(/\\/g, '/') : '';
}

export function trimTrailingSlashes(s) {
  if (!s) return '';
  const stripped = s.replace(/\/+$/, '');
  return stripped || (s.startsWith('/') ? '/' : '');
}

export function normalizeSlashPath(p, isWin) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const norm = trimTrailingSlashes(toForwardSlash(p.trim()));
  return isWin ? norm.toLowerCase() : norm;
}

export function isDriveRootOnly(normSlash) {
  return /^[a-z]:$/i.test(normSlash) || normSlash === '/';
}

export function readSmallTextFileSafe(filePath, fsOps = fs, maxBytes = MAX_SHIM_INSPECT_BYTES) {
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
  } catch {
    // Missing, unreadable, or transient shim/manifest files are treated as absent.
  }
  return null;
}

/**
 * Recursively compute directory or file size in bytes (bounded depth for speed).
 */
export function getSizeBytes(targetPath, maxDepth = 4) {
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
