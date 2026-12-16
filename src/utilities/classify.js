import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, isHomebrewCellarPath, normalizeFsPath } from '../platform.js';
import { isConfiguredWindowsNpmShim } from '../windows-npm-owner.js';
import { isDirectWingetUtilityPath, resolveWingetOwnerId } from '../winget-owner.js';
import { nodeTarballLayout } from '../node-tarball-layout.js';
import { detectPythonToolOwner, isWindowsPythonToolLauncherPath } from '../python-tool-owner.js';
import { getSandboxProbeGuard } from '../sandbox-probes.js';
import { classifyNodeUtilitySource, classifyNodeVersionManagerSource } from '../node-utility.js';
import {
  CTRL_CHAR_RE,
  HOME,
  getEnvCaseInsensitive,
  hasExactDirSegmentSequence,
  isDynamicVersionManagerShim,
  normalizeCrossPlatformPath,
  readSafeRegularJsonFile,
} from './paths.js';
import { detectOsPackagePrefix, isOsManagedUtilitySource, resolveOsPackageTarget } from './os-owners.js';

function isUvManagedExecutable(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  if (norm.includes('/uv/tools/')) return true;
  try {
    const real = fs.realpathSync(activePath).replace(/\\/g, '/').toLowerCase();
    if (real.includes('/uv/tools/')) return true;
  } catch {
    // Broken symlink or virtual path: fall through to shebang check.
  }
  // Check POSIX wrapper shebang (e.g. `#!/home/user/.local/share/uv/tools/<pkg>/bin/python`)
  // or small launcher scripts referencing `/uv/tools/` without reading large binaries.
  try {
    const fd = fs.openSync(activePath, 'r');
    try {
      const buf = Buffer.alloc(512);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        const firstLine = buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] || '';
        if (firstLine.replace(/\\/g, '/').toLowerCase().includes('/uv/tools/')) {
          return true;
        }
      }
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  } catch {
    // Unreadable binary or virtual path: not a readable uv wrapper script.
  }
  return false;
}

const HARNESS_BUNDLED_BIN_RULES = Object.freeze([
  Object.freeze({
    harnessId: 'pi',
    harnessName: 'Pi Coding Agent',
    source: 'bundled (Pi)',
    homeRelDirs: [
      ['.pi', 'agent', 'bin'],
      ['.pi', 'bin'],
    ],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'hermes',
    harnessName: 'Hermes Agent',
    source: 'bundled (Hermes)',
    homeRelDirs: [['.hermes', 'bin']],
    localAppDataRelDirs: [['hermes', 'bin']],
  }),
  Object.freeze({
    harnessId: 'opencode',
    harnessName: 'OpenCode',
    source: 'bundled (OpenCode)',
    homeRelDirs: [['.opencode', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'grok',
    harnessName: 'Grok Build',
    source: 'bundled (Grok)',
    homeRelDirs: [['.grok', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'claude',
    harnessName: 'Claude Code',
    source: 'bundled (Claude)',
    homeRelDirs: [['.claude', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'codex',
    harnessName: 'OpenAI Codex CLI',
    source: 'bundled (Codex)',
    homeRelDirs: [['.codex', 'bin']],
    localAppDataRelDirs: [['Programs', 'OpenAI', 'Codex', 'bin']],
  }),
  Object.freeze({
    harnessId: 'aider',
    harnessName: 'Aider',
    source: 'bundled (Aider)',
    homeRelDirs: [['.aider', 'bin']],
    localAppDataRelDirs: [],
  }),
  Object.freeze({
    harnessId: 'goose',
    harnessName: 'Goose',
    source: 'bundled (Goose)',
    homeRelDirs: [['.goose', 'bin']],
    localAppDataRelDirs: [['Programs', 'Goose', 'bin']],
  }),
  Object.freeze({
    harnessId: 'agy',
    harnessName: 'Antigravity CLI',
    source: 'bundled (Antigravity)',
    homeRelDirs: [['.agy', 'bin']],
    localAppDataRelDirs: [['agy', 'bin']],
  }),
  Object.freeze({
    harnessId: 'herdr',
    harnessName: 'Herdr TUI',
    source: 'bundled (Herdr)',
    homeRelDirs: [['.herdr', 'packages', 'standalone', 'current']],
    localAppDataRelDirs: [['Programs', 'Herdr', 'bin']],
  }),
]);

/**
 * Detect whether a utility executable path lives inside a known harness-managed bin directory
 * (e.g. `~/.pi/agent/bin`, `%LOCALAPPDATA%/hermes/bin`, `~/.hermes/bin`, `~/.opencode/bin`, `~/.grok/bin`).
 * Uses cross-platform normalization and strict separator/segment boundaries to prevent prefix collisions
 * with sibling directories such as `.pi-extra` or `hermes-extra`.
 */
export function detectBundledUtilityHarness(activePath, opts = {}) {
  if (!activePath || typeof activePath !== 'string') return null;
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const hasExplicitHome = typeof opts.homeDir === 'string' && Boolean(opts.homeDir.trim());
  const homeDir = hasExplicitHome
    ? opts.homeDir.trim()
    : typeof opts.platform !== 'string' || opts.platform === process.platform
      ? HOME
      : '';
  const hasExplicitLocalAppData = typeof opts.localAppDataDir === 'string' && Boolean(opts.localAppDataDir.trim());
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const canReadEnv =
    (opts.env && typeof opts.env === 'object') ||
    typeof opts.platform !== 'string' ||
    opts.platform === process.platform;
  const envLocalAppData = canReadEnv
    ? String(getEnvCaseInsensitive(envObj, 'LOCALAPPDATA') || '').trim()
    : '';
  const localAppDataDir = hasExplicitLocalAppData
    ? opts.localAppDataDir.trim()
    : isWin
      ? !hasExplicitHome && envLocalAppData
        ? envLocalAppData
        : homeDir
          ? joinPath(homeDir, 'AppData', 'Local')
          : envLocalAppData
      : '';

  const candidates = [activePath];
  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  if (realpathFn) {
    try {
      const real = realpathFn(activePath);
      if (typeof real === 'string' && real && real !== activePath) {
        candidates.push(real);
      }
    } catch {
      // Unresolvable symlink or virtual fixture path: evaluate activePath directly.
    }
  }

  for (const cand of candidates) {
    const normCand = normalizeCrossPlatformPath(cand, isWin);
    if (!normCand) continue;

    for (const rule of HARNESS_BUNDLED_BIN_RULES) {
      if (homeDir) {
        for (const rel of rule.homeRelDirs) {
          const normDir = normalizeCrossPlatformPath(joinPath(homeDir, ...rel), isWin);
          if (normDir && normCand.startsWith(`${normDir}/`)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
      if (localAppDataDir) {
        for (const rel of rule.localAppDataRelDirs) {
          const normDir = normalizeCrossPlatformPath(joinPath(localAppDataDir, ...rel), isWin);
          if (normDir && normCand.startsWith(`${normDir}/`)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
    }

    // Fallback when homeDir is not explicitly anchored: match exact directory segment sequences only
    if (!hasExplicitHome) {
      for (const rule of HARNESS_BUNDLED_BIN_RULES) {
        for (const rel of rule.homeRelDirs) {
          if (hasExactDirSegmentSequence(normCand, rel, isWin)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
    }
    if (!hasExplicitLocalAppData && isWin) {
      for (const rule of HARNESS_BUNDLED_BIN_RULES) {
        for (const rel of rule.localAppDataRelDirs) {
          if (hasExactDirSegmentSequence(normCand, ['appdata', 'local', ...rel], true)) {
            return {
              harnessId: rule.harnessId,
              harnessName: rule.harnessName,
              source: rule.source,
            };
          }
        }
      }
    }
  }

  return null;
}

export function classifyUtilitySource(activePath, activeDir, inPath, npmBinDir, opts = {}) {
  if (!activePath) return null;
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const realpathSyncFn = opts.realpathSync === null ? null : typeof opts.realpathSync === 'function' ? opts.realpathSync : fs.realpathSync;
  const norm = activePath.replace(/\\/g, '/').toLowerCase();
  const normDir = activeDir ? normalizeFsPath(activeDir) : '';
  const normNpmBin = npmBinDir ? normalizeFsPath(npmBinDir) : '';
  const isNodeCandidate = opts.utilityId === 'util-node' || (!opts.npmPkg && /(?:^|\/)node(?:\.exe)?$/i.test(norm));

  // Homebrew Cellar formulas must classify as brew before /node_modules/ checks, while keeping Homebrew-Node global npm as npm.
  if (isHomebrewCellarPath(activePath, isWin)) return 'brew';

  let real = null;
  let realSlash = null;
  let realIsBrewCellar = false;
  if (!isWin && realpathSyncFn) {
    try {
      const realRaw = realpathSyncFn(activePath);
      if (typeof realRaw === 'string' && realRaw) {
        if (isHomebrewCellarPath(realRaw, isWin)) {
          if (!isNodeCandidate) return 'brew';
          realIsBrewCellar = true;
        }
        realSlash = realRaw.replace(/\\/g, '/');
        real = realSlash.toLowerCase();
      }
    } catch {
      // Unresolvable symlink or virtual path: classify using activePath.
    }
  }

  const bundled = detectBundledUtilityHarness(activePath, opts);
  if (bundled) return bundled.source;
  if (!isWin && nodeTarballLayout(realSlash || activePath)) return 'standalone tarball';
  if (isWin && isConfiguredWindowsNpmShim(activePath, opts.npmPkg, opts.env ?? process.env)) return 'npm';

  if (
    (normNpmBin && normDir === normNpmBin) ||
    norm.includes('/appdata/roaming/npm/') ||
    norm.includes('/.npm-global/') ||
    norm.includes('/node_modules/')
  ) {
    return 'npm';
  }
  if (real && real.includes('/node_modules/')) return realIsBrewCellar ? 'brew' : 'npm';
  if (isNodeCandidate) {
    const vm = classifyNodeVersionManagerSource(activePath, opts);
    if (vm) return vm;
  }
  if (realIsBrewCellar) return 'brew';
  if (
    real &&
    (real.includes('/opt/homebrew/') ||
      real.includes('/linuxbrew/') ||
      /\/Cellar\/[A-Za-z0-9][A-Za-z0-9@._+-]*\/(?:\d[A-Za-z0-9._+-]*|HEAD(?:-[A-Za-z0-9._+-]+)?)\/(?:bin|sbin)\//.test(realSlash))
  ) {
    return 'brew';
  }

  if (norm.includes('/.cargo/bin/')) return 'cargo';
  if (norm.includes('/opt/homebrew/') || norm.includes('/linuxbrew/') || norm.includes('/usr/local/cellar/')) {
    return 'brew';
  }
  if (isUvManagedExecutable(activePath)) return 'uv';
  const pyCtx = { platform: isWin ? 'win32' : process.platform, env: opts.env || process.env, home: typeof opts.homeDir === 'string' ? opts.homeDir : HOME };
  if (
    isWin &&
    opts.pypiPackage &&
    isWindowsPythonToolLauncherPath(activePath, { ...pyCtx, manager: 'uv' }) &&
    detectPythonToolOwner({ realPath: activePath, pypiPackage: opts.pypiPackage, ...pyCtx, ...(opts.fs ? { fs: opts.fs } : {}) })?.manager === 'uv'
  ) {
    return 'uv';
  }
  // Before the `~/.local/bin` rule: a symlink there to an OS package binary belongs to that package (#458).
  if (!isWin) {
    // An injected realpath means a virtual filesystem: never mix it with real readlink results.
    const readlinkSyncFn =
      typeof opts.readlinkSync === 'function' ? opts.readlinkSync : realpathSyncFn === fs.realpathSync ? fs.readlinkSync : null;
    const osTarget = resolveOsPackageTarget(activePath, { realpathSync: realpathSyncFn, readlinkSync: readlinkSyncFn });
    const osKind = osTarget ? detectOsPackagePrefix(osTarget) : null;
    if (osKind === 'snap' || osKind === 'nix' || osKind === 'port') return osKind;
    if (osKind === 'system') {
      const owner = opts.osPkgResolver && typeof opts.osPkgResolver.resolve === 'function' ? opts.osPkgResolver.resolve(osTarget) : null;
      return owner?.manager || 'system';
    }
    const sandboxGuard = getSandboxProbeGuard(opts.env || process.env);
    const sandboxOwner =
      sandboxGuard && sandboxGuard.contains(activePath) && typeof opts.osPkgResolver?.resolve === 'function'
        ? opts.osPkgResolver.resolve(activePath)
        : null;
    if (sandboxOwner?.manager && isOsManagedUtilitySource(sandboxOwner.manager)) return sandboxOwner.manager;
  }
  if (isWin && /^[a-z]:\/windows\//.test(norm)) return 'system';
  const wingetIds = Array.isArray(opts.wingetIds) ? opts.wingetIds : opts.wingetId ? [opts.wingetId] : [];
  if (isNodeCandidate) {
    return classifyNodeUtilitySource(activePath, { ...opts, wingetIds }) || (norm.includes('/.local/bin/') ? 'user-bin' : inPath ? 'PATH' : 'user-bin');
  }
  if (norm.includes('/.local/bin/')) return 'user-bin';
  if (norm.includes('/go/bin/')) return 'go';
  if (norm.includes('/.bun/bin/')) return 'bun';
  if (norm.includes('/scoop/shims/')) return 'scoop';
  if (isDirectWingetUtilityPath(activePath, { platform: isWin ? 'win32' : opts.platform, realpathSync: opts.realpathSync })) return 'winget';
  if (norm.includes('/chocolatey/bin/')) return 'choco';
  if (isWin && wingetIds.length > 0 && resolveWingetOwnerId(opts.wingetOwnerResolver, wingetIds, activePath)) return 'winget';
  return inPath ? 'PATH' : 'user-bin';
}

/** True for OS-immutable (`system`) or harness-private (`bundled (...)`) utilities hm cannot upgrade in place. */
export function isNonActionableUtility(u) {
  if (!u || typeof u !== 'object') return false;
  const src = typeof u.source === 'string' ? u.source.trim().toLowerCase() : '';
  return (
    src === 'system' ||
    src.startsWith('bundled (') ||
    Boolean((typeof u.bundledByHarnessId === 'string' && u.bundledByHarnessId.trim()) || (typeof u.bundledByHarnessName === 'string' && u.bundledByHarnessName.trim()))
  );
}

const PYTHON_MANAGED_PATH_RE =
  /(?:^|\/)(?:site-packages|dist-packages|pipx\/venvs|uv\/tools|\.venv|venv|virtualenv|conda|miniconda\d*|anaconda\d*|mambaforge|pyenv(?:-win)?|python\d+(?:\.\d+)*\/scripts)\//i;
const POSIX_SYSTEM_PREFIXES = [
  '/usr/bin/',
  '/bin/',
  '/usr/sbin/',
  '/sbin/',
  '/usr/local/bin/',
  '/usr/local/sbin/',
  '/opt/homebrew/',
  '/home/linuxbrew/',
  '/nix/store/',
  '/run/current-system/',
  '/snap/',
];

export function classifyExternalManagedPath(rawPath, isWin = IS_WIN) {
  const norm = normalizeCrossPlatformPath(rawPath, isWin);
  if (!norm) return null;
  const lower = norm.toLowerCase();

  if (lower.includes('/scoop/shims/')) return { kind: 'scoop', dir: null };
  if (isDirectWingetUtilityPath(norm)) return { kind: 'winget', dir: null };
  if (lower.includes('/programdata/chocolatey/')) return { kind: 'chocolatey', dir: null };
  if (isDynamicVersionManagerShim(rawPath)) {
    return { kind: 'shim', dir: null };
  }
  if (PYTHON_MANAGED_PATH_RE.test(lower) || (isWin && /\/python[^/]*\/scripts\//i.test(lower))) {
    return { kind: 'python', dir: null };
  }
  if (isHomebrewCellarPath(rawPath, isWin) || lower.includes('/opt/homebrew/') || lower.includes('/linuxbrew/')) {
    return { kind: 'brew', dir: null };
  }
  if (lower.startsWith('/nix/store/') || lower.startsWith('/run/current-system/')) {
    return { kind: 'nix', dir: '/nix/store' };
  }
  if (lower.startsWith('/snap/')) {
    return { kind: 'snap', dir: '/snap/bin' };
  }
  if (!isWin) {
    for (const prefix of POSIX_SYSTEM_PREFIXES) {
      if (lower.startsWith(prefix)) {
        return { kind: 'system', dir: prefix.replace(/\/$/, '') };
      }
    }
  } else {
    if (/^[a-z]:\/windows\//.test(lower)) return { kind: 'system', dir: 'Windows' };
    if (/^[a-z]:\/program files(?: \((?:x86|arm)\))?\//.test(lower)) return { kind: 'system', dir: 'Program Files' };
  }
  return null;
}

function isPythonScriptShebang(activePath) {
  try {
    const fd = fs.openSync(activePath, 'r');
    try {
      const buf = Buffer.alloc(256);
      const n = fs.readSync(fd, buf, 0, buf.length, 0);
      if (n > 2 && buf[0] === 0x23 && buf[1] === 0x21) {
        const firstLine = (buf.subarray(0, n).toString('utf8').split(/\r?\n/)[0] || '').toLowerCase();
        return /(?:python|pipx|venv|conda|\/uv\/tools\/)/.test(firstLine);
      }
    } finally {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error on read-only descriptor.
      }
    }
  } catch {
    // Unreadable binary or virtual path: not a readable Python script.
  }
  return false;
}

function isUvExecutableBasename(rawPath, isWin = IS_WIN) {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return false;
  const base = (isWin ? path.win32.basename(rawPath) : path.posix.basename(rawPath.replace(/\\/g, '/'))).toLowerCase();
  return base === 'uv' || base === 'uv.exe';
}

export function hasPyvenvCfgForExecutable(rawPath, { isWin = IS_WIN, existsSyncFn = null } = {}) {
  if (!rawPath || typeof rawPath !== 'string' || typeof existsSyncFn !== 'function') return false;
  const pathMod = isWin ? path.win32 : path.posix;
  const binDir = pathMod.dirname(rawPath);
  const envRoot = pathMod.dirname(binDir);
  if (!envRoot || envRoot === binDir) return false;
  try {
    return Boolean(existsSyncFn(pathMod.join(envRoot, 'pyvenv.cfg')));
  } catch {
    return false;
  }
}

function getUvReceiptCandidatePaths(opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const readEnv = (key) => {
    const raw = getEnvCaseInsensitive(envObj, key);
    return typeof raw === 'string' && raw.trim() ? raw.trim() : '';
  };
  const homeDir =
    typeof opts.homeDir === 'string' && opts.homeDir.trim()
      ? opts.homeDir.trim()
      : readEnv('HOME') || readEnv('USERPROFILE') || HOME;

  const rawPaths = [];
  if (isWin) {
    const localAppData =
      (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) ||
      readEnv('LOCALAPPDATA') ||
      (homeDir ? joinPath(homeDir, 'AppData', 'Local') : '');
    const appData =
      (typeof opts.appDataDir === 'string' && opts.appDataDir.trim()) ||
      readEnv('APPDATA') ||
      (homeDir ? joinPath(homeDir, 'AppData', 'Roaming') : '');
    if (localAppData) rawPaths.push(joinPath(localAppData, 'uv', 'uv-receipt.json'));
    if (appData) rawPaths.push(joinPath(appData, 'uv', 'uv-receipt.json'));
  } else {
    const xdgConfig = readEnv('XDG_CONFIG_HOME');
    if (xdgConfig) rawPaths.push(joinPath(xdgConfig, 'uv', 'uv-receipt.json'));
    if (homeDir) rawPaths.push(joinPath(homeDir, '.config', 'uv', 'uv-receipt.json'));
  }

  const out = [];
  const seen = new Set();
  for (const p of rawPaths) {
    const norm = normalizeCrossPlatformPath(p, isWin);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    out.push(p);
  }
  return out;
}

function doesUvReceiptMatchDirs(receipt, targetDirs, isWin) {
  if (!receipt || typeof receipt !== 'object') return false;
  if (typeof receipt.install_prefix !== 'string' || !receipt.install_prefix.trim()) return false;
  if (receipt.binaries !== undefined) {
    if (!Array.isArray(receipt.binaries)) return false;
    const hasUvBin = receipt.binaries.some(
      (b) => typeof b === 'string' && (b.trim().toLowerCase() === 'uv' || b.trim().toLowerCase() === 'uv.exe')
    );
    if (!hasUvBin) return false;
  }
  let layout = 'hierarchical';
  if (receipt.install_layout !== undefined && receipt.install_layout !== null) {
    if (typeof receipt.install_layout !== 'string') return false;
    const trimmedLayout = receipt.install_layout.trim().toLowerCase();
    if (trimmedLayout === 'flat') {
      layout = 'flat';
    } else if (trimmedLayout === 'hierarchical' || trimmedLayout === '') {
      layout = 'hierarchical';
    } else {
      return false;
    }
  }
  const joinPath = isWin ? path.win32.join : path.posix.join;
  const prefixRaw = receipt.install_prefix.trim();
  const expectedDir =
    layout === 'flat'
      ? normalizeCrossPlatformPath(prefixRaw, isWin)
      : normalizeCrossPlatformPath(joinPath(prefixRaw, 'bin'), isWin);
  if (!expectedDir) return false;
  for (const dir of targetDirs) {
    const normDir = normalizeCrossPlatformPath(dir, isWin);
    if (!normDir) continue;
    if (normDir === expectedDir) return true;
  }
  return false;
}

function hasMatchingStandaloneUvReceipt(activePath, realPath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const dirFn = isWin ? path.win32.dirname : (p) => path.posix.dirname(p.replace(/\\/g, '/'));
  const targetDirs = [];
  if (activePath) targetDirs.push(dirFn(activePath));
  if (realPath && realPath !== activePath) targetDirs.push(dirFn(realPath));
  if (targetDirs.length === 0) return false;

  if (Object.prototype.hasOwnProperty.call(opts, 'uvReceipt')) {
    return doesUvReceiptMatchDirs(opts.uvReceipt, targetDirs, isWin);
  }
  if (typeof opts.platform === 'string' && opts.platform !== process.platform && typeof opts.readFileSync !== 'function') {
    return false;
  }
  for (const receiptPath of getUvReceiptCandidatePaths(opts)) {
    const receipt = readSafeRegularJsonFile(receiptPath, opts);
    if (doesUvReceiptMatchDirs(receipt, targetDirs, isWin)) return true;
  }
  return false;
}

export function isStandaloneUvExecutable(u, source, opts = {}) {
  const isUvUtility = typeof u?.checkCmd === 'string' && u.checkCmd.trim().toLowerCase() === 'uv';
  if (!isUvUtility) return false;
  if (source !== 'user-bin' && source !== 'PATH') return false;

  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  const activePath = typeof opts.activePath === 'string' && opts.activePath.trim() ? opts.activePath.trim() : null;
  if (!activePath || CTRL_CHAR_RE.test(activePath)) return false;

  if (!isUvExecutableBasename(activePath, isWin)) return false;
  if (detectBundledUtilityHarness(activePath, opts)) return false;
  if (classifyExternalManagedPath(activePath, isWin)) return false;

  const existsSyncFn =
    typeof opts.existsSync === 'function'
      ? opts.existsSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.existsSync
        : null;
  if (hasPyvenvCfgForExecutable(activePath, { isWin, existsSyncFn })) return false;

  const norm = normalizeCrossPlatformPath(activePath, isWin).toLowerCase();
  if (
    norm.includes('/.cargo/bin/') ||
    norm.includes('/go/bin/') ||
    norm.includes('/.bun/bin/') ||
    norm.includes('/node_modules/')
  ) {
    return false;
  }

  let real = null;
  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync
        : null;
  if (realpathFn) {
    try {
      const resolved = realpathFn(activePath);
      if (typeof resolved === 'string' && resolved) {
        real = resolved;
        if (!isUvExecutableBasename(real, isWin)) return false;
        if (real !== activePath) {
          if (detectBundledUtilityHarness(real, opts)) return false;
          if (classifyExternalManagedPath(real, isWin)) return false;
          if (hasPyvenvCfgForExecutable(real, { isWin, existsSyncFn })) return false;
          const normReal = normalizeCrossPlatformPath(real, isWin).toLowerCase();
          if (
            normReal.includes('/.cargo/bin/') ||
            normReal.includes('/go/bin/') ||
            normReal.includes('/.bun/bin/') ||
            normReal.includes('/node_modules/')
          ) {
            return false;
          }
        }
      }
    } catch {
      // Unresolvable symlink or virtual fixture: validate receipt using activePath.
    }
  }

  if (typeof opts.platform !== 'string' || opts.platform === process.platform) {
    if (isPythonScriptShebang(activePath)) return false;
  }

  return hasMatchingStandaloneUvReceipt(activePath, real, opts);
}
