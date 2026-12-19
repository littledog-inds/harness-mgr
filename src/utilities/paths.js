import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { IS_WIN, IS_WSL, normalizeFsPath } from '../platform.js';
import { isPathInsideExcludedCheckout } from '../mux/detect.js';
import { isWslInteropDir } from '../inventory-cache.js';
import { isExecutableFile as isStandardExecutableFile, realpathSafe } from '../fs-safe.js';
import { loadBundledRegistry } from '../registry.js';
import { resolveWindowsNpmNodeShim } from '../updater.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { isSandboxBlockedStub } from '../sandbox-probes.js';
import { REX_SERVER_UTILITY_ID } from '../utility-rex.js';

export const SAFE_NPM_PKG_RE = /^(?:@[a-z0-9][a-z0-9._-]{0,63}\/)?[a-z0-9][a-z0-9._-]{0,127}$/;
export const HOME = os.homedir();
export const DEFAULT_VERSION_TIMEOUT_MS = IS_WIN ? 5000 : 1500;
export const MAX_PROBE_BUFFER_BYTES = 256 * 1024;
export const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const DYNAMIC_SHIM_DIR_RE =
  /(?:^|\/)(?:\.(?:asdf|mise|rtx|pyenv|rbenv|nodenv|anyenv|volta|proto|shim)|asdf|mise|scoop|chocolatey|pyenv-win)\/(?:shims?|bin)\//i;

let cachedTrustedBundledCmds = null;
export function getTrustedBundledUtilityCmds() {
  if (cachedTrustedBundledCmds) return cachedTrustedBundledCmds;
  const set = new Set();
  try {
    const bundled = loadBundledRegistry();
    for (const u of bundled?.utilities || []) {
      if (u?.id === REX_SERVER_UTILITY_ID) continue;
      for (const raw of [u?.checkCmd, ...(Array.isArray(u?.altCmds) ? u.altCmds : [])]) {
        if (typeof raw === 'string' && raw.trim()) {
          set.add(IS_WIN ? raw.trim().toLowerCase() : raw.trim());
        }
      }
    }
  } catch {
    // Bundled registry unavailable: fall back to empty trusted command set.
  }
  cachedTrustedBundledCmds = set;
  return set;
}

/**
 * Return true if `dir` is a Windows/WSL UNC path (`\\server\...`, `\\wsl$\...`, `\\wsl.localhost\...`, `//server/...`).
 */
export function isUncPath(dir) {
  if (typeof dir !== 'string') return false;
  const trimmed = dir.trim();
  return /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(trimmed);
}

export function isWindowsMountInWsl(dir) {
  // Shared with the host harness scan: `/mnt/<drive>` interop dirs are never probed synchronously (#260).
  return isWslInteropDir(dir, { isWsl: IS_WSL });
}

export function readSafeRegularJsonFile(filePath, opts = {}) {
  if (typeof opts.readFileSync === 'function') {
    try {
      const text = opts.readFileSync(filePath, 'utf8');
      if (typeof text !== 'string' || !text.trim() || text.length > 64 * 1024) return null;
      return JSON.parse(text);
    } catch {
      return null;
    }
  }
  try {
    const lst = fs.lstatSync(filePath);
    if (lst.isSymbolicLink() || !lst.isFile()) return null;
    const res = readFileBoundedSingleFd(filePath, 64 * 1024);
    if (!res.ok || res.truncated || !res.text) return null;
    return JSON.parse(res.text);
  } catch {
    return null;
  }
}

export function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return undefined;
}

function findCheckoutRoot(startDir) {
  let cur = path.resolve(startDir);
  for (let i = 0; i < 32; i++) {
    try {
      if (fs.existsSync(path.join(cur, '.git'))) return cur;
    } catch {
      // Unreadable ancestor directory: continue walking upward.
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

export function computeExcludedCheckoutRoots({ cwd = process.cwd(), homeDir = HOME, allowCwdPath = false } = {}) {
  const excludedRoots = [];
  if (allowCwdPath || typeof cwd !== 'string' || !cwd.trim()) return excludedRoots;
  const normHome = homeDir ? normalizeFsPath(homeDir) : null;
  const normOsHome = HOME ? normalizeFsPath(HOME) : null;
  const absCwd = path.resolve(cwd);
  const isFsRoot = path.dirname(absCwd) === absCwd;
  const isHomeCwd = Boolean(
    (normHome && normalizeFsPath(absCwd) === normHome) ||
      (normOsHome && normalizeFsPath(absCwd) === normOsHome)
  );
  if (!isHomeCwd && !isFsRoot) {
    excludedRoots.push(absCwd);
    try {
      const realCwd = fs.realpathSync(absCwd);
      if (normalizeFsPath(realCwd) !== normalizeFsPath(absCwd)) excludedRoots.push(realCwd);
    } catch {
      // CWD may not exist or be unreadable; lexical path is still excluded.
    }
  }
  const gitRoot = findCheckoutRoot(absCwd);
  const normGitRoot = gitRoot ? normalizeFsPath(gitRoot) : null;
  if (
    gitRoot &&
    path.dirname(gitRoot) !== gitRoot &&
    (!normHome || normGitRoot !== normHome) &&
    (!normOsHome || normGitRoot !== normOsHome)
  ) {
    excludedRoots.push(gitRoot);
    try {
      const realRoot = fs.realpathSync(gitRoot);
      if (normalizeFsPath(realRoot) !== normalizeFsPath(gitRoot)) excludedRoots.push(realRoot);
    } catch {
      // Checkout root realpath unavailable; lexical path is still excluded.
    }
  }
  return excludedRoots;
}

export function isExecutableInsideExcludedRoots(activePath, excludedRoots) {
  if (!activePath || !Array.isArray(excludedRoots) || excludedRoots.length === 0) return false;
  const excluded = (candidate) => isPathInsideExcludedCheckout(candidate, excludedRoots, fs, IS_WIN);
  if (excluded(activePath)) return true;
  if (IS_WIN && /\.(?:cmd|bat)$/i.test(activePath)) {
    const shimTarget = resolveWindowsNpmNodeShim(activePath, fs, { forOwnership: true });
    return Boolean(shimTarget && excluded(shimTarget));
  }
  return false;
}

export function isDirSafeForProbe(dir, excludedRoots) {
  if (typeof dir !== 'string' || !path.isAbsolute(dir) || isUncPath(dir) || isWindowsMountInWsl(dir)) {
    return false;
  }
  return !isPathInsideExcludedCheckout(dir, excludedRoots, fs, IS_WIN);
}

export function parseSafePathDirs(pathEnv, { cwd = process.cwd(), homeDir = HOME, allowCwdPath = false, isWin = IS_WIN } = {}) {
  const sep = isWin ? ';' : ':';
  const dirs = [];
  const dirSet = new Set();
  const safeProbeDirs = [];
  const excludedRoots = computeExcludedCheckoutRoots({ cwd, homeDir, allowCwdPath });
  for (const part of String(pathEnv || '').split(sep)) {
    const cleaned = isWin ? part.trim().replace(/^"|"$/g, '').trim() : part;
    if (!cleaned || isUncPath(cleaned) || isWindowsMountInWsl(cleaned)) continue;
    // Reject relative PATH entries (e.g. ".", "./bin", "node_modules/.bin") so CWD cannot hijack probes
    if (!path.isAbsolute(cleaned)) continue;
    const absDir = path.resolve(cleaned);
    const norm = normalizeFsPath(absDir);
    if (!norm || dirSet.has(norm)) continue;
    dirSet.add(norm);
    dirs.push(absDir);
    // Keep excluded checkout directories visible in PATH inventory, but omit them from probe env PATH
    if (isDirSafeForProbe(absDir, excludedRoots)) {
      safeProbeDirs.push(absDir);
    }
  }
  return { dirs, dirSet, safeProbeDirs, excludedRoots };
}

export function buildSafeProbeEnv(baseEnv, safePathDirs, isWin = IS_WIN) {
  const sep = isWin ? ';' : ':';
  const env = {};
  for (const [k, v] of Object.entries(baseEnv || {})) {
    if (isWin && k.toLowerCase() === 'path') continue;
    if (!isWin && k === 'PATH') continue;
    env[k] = v;
  }
  const safePathStr = Array.isArray(safePathDirs) ? safePathDirs.join(sep) : '';
  if (isWin) {
    env.Path = safePathStr;
    env.NoDefaultCurrentDirectoryInExePath = '1';
  } else {
    env.PATH = safePathStr;
  }
  return env;
}

export function buildWellKnownUserBinDirs(homeDir, appDataDir) {
  const raw = [
    path.join(homeDir, '.local', 'bin'),
    path.join(homeDir, '.cargo', 'bin'),
    ...(appDataDir ? [path.join(appDataDir, 'npm')] : []),
    path.join(homeDir, '.npm-global', 'bin'),
    path.join(homeDir, 'go', 'bin'),
    path.join(homeDir, '.bun', 'bin'),
    ...(!IS_WIN ? ['/opt/homebrew/bin', '/usr/local/bin'] : []),
  ];
  const dirs = [];
  const seen = new Set();
  for (const d of raw) {
    if (!d || isUncPath(d) || isWindowsMountInWsl(d)) continue;
    const norm = normalizeFsPath(d);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    dirs.push(d);
  }
  return dirs;
}

function isWindowsAppsExePath(candidate, isWin = IS_WIN) {
  if (!isWin || typeof candidate !== 'string') return false;
  const norm = normalizeCrossPlatformPath(candidate, true);
  return norm.endsWith('.exe') && path.posix.dirname(norm).endsWith('/microsoft/windowsapps');
}

function isWindowsAppExecutionAlias(candidate, fsOps = fs, isWin = IS_WIN) {
  if (!isWindowsAppsExePath(candidate, isWin)) return false;
  try {
    if (typeof fsOps.lstatSync === 'function') {
      const lst = fsOps.lstatSync(candidate);
      if (lst && typeof lst.isDirectory === 'function' && lst.isDirectory()) return false;
      if (lst) return true;
    }
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return false;
    if (code === 'EACCES') return true;
  }
  try {
    if (typeof fsOps.existsSync === 'function' && fsOps.existsSync(candidate)) {
      return true;
    }
  } catch {
    // Reparse-point probe failed: treat as non-executable alias.
  }
  return false;
}

export function isExecutableFile(candidate, fsOps = fs, isWin = IS_WIN) {
  if (isStandardExecutableFile(candidate, { fsOps, isWin })) return true;
  if (!isWin || !isWindowsAppsExePath(candidate, isWin)) return false;
  try {
    const st = fsOps.statSync(candidate);
    if (!st.isFile() && isWindowsAppExecutionAlias(candidate, fsOps, isWin)) {
      return true;
    }
    return false;
  } catch (err) {
    const code = /** @type {{ code?: string }} */ (err)?.code;
    if (code === 'ENOENT' && typeof fsOps.readlinkSync === 'function') {
      try {
        // Ordinary dangling symlink (readable target) is broken, not an App Execution Alias.
        if (fsOps.readlinkSync(candidate)) return false;
      } catch {
        // App Execution Aliases (IO_REPARSE_TAG_APPEXECLINK) fail readlink; fall through to lstat check.
      }
    }
    if (code !== 'ENOTDIR') {
      if (isWindowsAppExecutionAlias(candidate, fsOps, isWin)) {
        return true;
      }
      if (typeof fsOps.lstatSync !== 'function' && code === 'EACCES') {
        return true;
      }
    }
    return false;
  }
}

const WINDOWS_TERMINAL_DIR = /[\\/](?:(?:Microsoft|Program Files(?: \(x86\))?)[\\/]WindowsApps|Microsoft\.WindowsTerminal(?:Preview|Canary)?(?:_[^\\/]+)?)[\\/]/i;

export function findCommandInDirs(cmdNames, dirs, winExts, { fsOps = fs, isWin = IS_WIN, sandboxGuard = null, blockedCmds = null, utilityScan = false } = {}) {
  const blocked = blockedCmds || (sandboxGuard ? new Set() : null);
  for (const dir of dirs) {
    if (!dir || isUncPath(dir)) continue;
    for (const cmdName of cmdNames) {
      const cmdKey = isWin ? cmdName.toLowerCase() : cmdName;
      if (blocked?.has(cmdKey)) continue;
      const lowerCmd = cmdName.toLowerCase();
      const hasWinExt = isWin && winExts.some((ext) => lowerCmd.endsWith(ext));
      const exts = isWin ? (hasWinExt ? [''] : winExts) : [''];
      for (const ext of exts) {
        const cand = path.join(dir, cmdName + ext);
        if (isExecutableFile(cand, fsOps, isWin)) {
          if (sandboxGuard && !sandboxGuard.contains(cand)) continue;
          // Windows Terminal owns the wt.exe alias. Skip it and junctions to it before probing Worktrunk.
          if (utilityScan && isWin && (cmdName + ext).toLowerCase() === 'wt.exe') {
            if (WINDOWS_TERMINAL_DIR.test(cand)) continue;
            const real = realpathSafe(cand, fsOps);
            if (!real || WINDOWS_TERMINAL_DIR.test(real)) continue;
          }
          if (sandboxGuard && isSandboxBlockedStub(cand, fsOps)) {
            blocked.add(cmdKey);
            break;
          }
          return { command: cmdName, path: cand, dir, ext: path.extname(cand).toLowerCase() };
        }
      }
    }
  }
  return null;
}

export function normalizeCrossPlatformPath(p, isWin = IS_WIN) {
  if (typeof p !== 'string') return '';
  const cleaned = p.replace(/^"|"$/g, '').trim();
  if (!cleaned || isUncPath(cleaned)) return '';
  const normalized = isWin
    ? path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\/g, '/')
    : path.posix.normalize(cleaned.replace(/\\/g, '/'));
  const stripped = normalized.length > 1 && !/^[A-Za-z]:\/$/.test(normalized)
    ? normalized.replace(/\/+$/, '')
    : normalized;
  return isWin ? stripped.toLowerCase() : stripped;
}

export function hasExactDirSegmentSequence(normFilePath, seq, caseInsensitive = false) {
  const lastSlash = normFilePath.lastIndexOf('/');
  if (lastSlash <= 0) return false;
  const dirPart = normFilePath.slice(0, lastSlash);
  const segs = dirPart.split('/').filter(Boolean);
  if (segs.length < seq.length) return false;
  const target = caseInsensitive ? seq.map((s) => s.toLowerCase()) : seq;
  const haystack = caseInsensitive ? segs.map((s) => s.toLowerCase()) : segs;
  for (let i = 0; i <= haystack.length - target.length; i++) {
    let ok = true;
    for (let j = 0; j < target.length; j++) {
      if (haystack[i + j] !== target[j]) {
        ok = false;
        break;
      }
    }
    if (ok) return true;
  }
  return false;
}

export function isDynamicVersionManagerShim(activePath) {
  if (!activePath || typeof activePath !== 'string') return false;
  const norm = activePath.replace(/\\/g, '/');
  return DYNAMIC_SHIM_DIR_RE.test(norm);
}
