// WinGet utility upgrade derivation and MSI/Program-Files ownership detection (#933, #1019, #1021).
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { validateInstallAction } from './registry.js';
import { captureSubprocess, captureSubprocessSync } from './subprocess.js';
import { isOfflineMode } from './net.js';
import {
  WINGET_SOURCE_ERROR_RE,
  hasCoexistingSecondaryNode,
  hostProbesAllowed,
  isProgramFilesNode,
} from './node-win-paths.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NON_WS_CTRL_RE_G = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const WINGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,95}$/;
const WINGET_PROBE_TIMEOUT_MS = 20000;
const WINGET_PROBE_FIRST_QUERY_TIMEOUT_MS = 12000;
const WINGET_SYNC_TIMEOUT_MS = 4000;
const WINGET_SYNC_BUDGET_MS = 8000;
const WINGET_CACHE_TTL_MS = 10 * 60 * 1000;
const WINGET_MAX_STDOUT_BYTES = 64 * 1024;
const WINGET_ASYNC_CONCURRENCY = 2;
const NODE_WINGET_IDS = Object.freeze(['OpenJS.NodeJS.LTS', 'OpenJS.NodeJS']);
const NODE_WINGET_ID_SET = new Set(NODE_WINGET_IDS.map((id) => id.toLowerCase()));
const WINGET_NO_APP_FOUND_CODES = new Set([-1978335212, 0x8a150014]);

const EXCLUDED_MSI_PATH_RE =
  /(?:^|\/)(?:microsoft\/windowsapps|program files(?: \((?:x86|arm)\))?\/windowsapps|site-packages|dist-packages|pipx\/venvs|uv\/tools|\.venv|venv|virtualenv|conda|miniconda\d*|anaconda\d*|mambaforge|pyenv(?:-win)?|node_modules|\.cargo\/bin|\.bun\/bin|scoop|chocolatey)\//i;
const PYTHON_SCRIPTS_RE = /\/python[^/]*\/scripts\//i;
const DIRECT_WINGET_PKG_RE = /\/(?:microsoft|program files(?: \((?:x86|arm)\))?)\/winget\/packages\//i;
const DIRECT_WINGET_LINKS_RE = /\/winget\/links\//i;
const STANDARD_PROGRAM_FILES_RE = /^[a-z]:\/program files(?: \((?:x86|arm)\))?\//i;
const STANDARD_LOCAL_PROGRAMS_RE = /^[a-z]:\/users\/[^/]+\/appdata\/local\/programs\//i;
const EXTENDED_WIN_DRIVE_RE = /^(?:\\\\\?\\|\/\/\?\/)([A-Za-z]:[\\/])/;
const WINGET_TABLE_SEP_RE = /^-{5,}$/;

/** @type {Map<string, { owned: boolean, at: number }>} */
const sharedWingetOwnerCache = new Map();
/** @type {Map<string, { promise: Promise<'owned' | 'absent' | 'unknown'>, signal: AbortSignal | null }>} */
const inFlightWingetProbes = new Map();

function stripExtendedWinDrivePrefix(raw) {
  return raw.replace(EXTENDED_WIN_DRIVE_RE, '$1');
}

function isUncPath(raw) {
  if (typeof raw !== 'string') return false;
  const trimmed = raw.trim();
  if (EXTENDED_WIN_DRIVE_RE.test(trimmed)) return false;
  return /^(?:\\\\|\/\/|\\\\\?\\UNC\\)/i.test(trimmed);
}

function normalizeWinPath(raw) {
  if (typeof raw !== 'string') return '';
  const cleaned = stripExtendedWinDrivePrefix(raw.replace(/^"|"$/g, '').trim());
  if (!cleaned || CTRL_CHAR_RE.test(cleaned) || isUncPath(cleaned)) return '';
  const norm = path.win32.normalize(cleaned.replace(/\//g, '\\')).replace(/\\/g, '/');
  const stripped = norm.length > 1 && !/^[A-Za-z]:\/$/.test(norm) ? norm.replace(/\/+$/, '') : norm;
  return stripped.toLowerCase();
}

function resolveOptionalRealpath(rawPath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  if (!isWin || typeof rawPath !== 'string' || !rawPath) return null;
  if (opts.realpathSync === null) return null;
  const realpathFn =
    typeof opts.realpathSync === 'function'
      ? opts.realpathSync
      : typeof opts.platform !== 'string' || opts.platform === process.platform
        ? fs.realpathSync?.native || fs.realpathSync
        : null;
  if (!realpathFn) return null;
  try {
    const resolved = realpathFn(rawPath);
    return typeof resolved === 'string' && resolved ? resolved : null;
  } catch {
    // Missing or unreadable target falls back to the literal path.
    return null;
  }
}

function isDirectWingetNormalizedPath(norm) {
  return Boolean(norm && (DIRECT_WINGET_LINKS_RE.test(norm) || DIRECT_WINGET_PKG_RE.test(norm)));
}

/**
 * Return true when `rawPath` (or its resolved Windows physical path) lives inside a direct WinGet
 * portable package or Links directory (both user-scope `%LOCALAPPDATA%\Microsoft\WinGet\{Links,Packages}`
 * and machine-scope `%ProgramFiles%\WinGet\{Links,Packages}`, including Windows ARM64).
 *
 * @param {string | null | undefined} rawPath
 * @param {{ platform?: string, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {boolean}
 */
export function isDirectWingetUtilityPath(rawPath, opts = {}) {
  if (typeof rawPath !== 'string' || !rawPath || CTRL_CHAR_RE.test(rawPath) || isUncPath(rawPath)) return false;
  const cleaned = stripExtendedWinDrivePrefix(rawPath.replace(/^"|"$/g, '').trim());
  if (!cleaned) return false;
  const norm = cleaned.replace(/\\/g, '/').toLowerCase();
  if (isDirectWingetNormalizedPath(norm)) return true;
  const real = resolveOptionalRealpath(rawPath, opts);
  if (!real || CTRL_CHAR_RE.test(real) || isUncPath(real)) return false;
  const normReal = stripExtendedWinDrivePrefix(real.replace(/^"|"$/g, '').trim()).replace(/\\/g, '/').toLowerCase();
  return isDirectWingetNormalizedPath(normReal);
}

function isExcludedMsiNormPath(norm) {
  if (!norm) return true;
  if (isDirectWingetNormalizedPath(norm)) return true;
  if (/^[a-z]:\/windows\//.test(norm)) return true;
  return EXCLUDED_MSI_PATH_RE.test(norm) || PYTHON_SCRIPTS_RE.test(norm);
}

function matchesMsiRoots(norm, roots) {
  if (STANDARD_PROGRAM_FILES_RE.test(norm) || STANDARD_LOCAL_PROGRAMS_RE.test(norm)) return true;
  for (const root of roots) {
    const normRoot = normalizeWinPath(root);
    if (normRoot && norm.startsWith(`${normRoot}/`)) return true;
  }
  return false;
}

/**
 * Return true when `rawPath` (or its resolved Windows physical path, e.g. from an 8.3 short path or
 * symlink/junction) is a Windows MSI/EXE installer location (Program Files, Program Files (x86),
 * Program Files (Arm), or `%LOCALAPPDATA%\Programs`) that could be owned by a WinGet package like
 * `GitHub.cli` (`C:\Program Files\GitHub CLI\gh.exe`), excluding direct WinGet dirs, WindowsApps,
 * Windows system dirs, Python Scripts/venvs, and other package managers.
 *
 * @param {string | null | undefined} rawPath
 * @param {{ platform?: string, env?: Record<string, string | undefined>, localAppDataDir?: string | null, realpathSync?: ((p: string) => string) | null }} [opts]
 * @returns {boolean}
 */
export function isWindowsMsiUtilityPath(rawPath, opts = {}) {
  const isWin = typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN;
  if (!isWin) return false;
  const norm = normalizeWinPath(rawPath);
  if (isExcludedMsiNormPath(norm)) return false;

  const realRaw = resolveOptionalRealpath(rawPath, opts);
  let normReal = '';
  if (realRaw) {
    normReal = normalizeWinPath(realRaw);
    if (isExcludedMsiNormPath(normReal)) return false;
  }

  const canReadEnv =
    (opts.env && typeof opts.env === 'object') ||
    typeof opts.platform !== 'string' ||
    opts.platform === process.platform;
  const envObj = opts.env && typeof opts.env === 'object' ? opts.env : canReadEnv ? process.env : {};
  const roots = [
    getEnvCaseInsensitive(envObj, 'ProgramFiles'),
    getEnvCaseInsensitive(envObj, 'ProgramFiles(x86)'),
    getEnvCaseInsensitive(envObj, 'ProgramFiles(Arm)'),
    getEnvCaseInsensitive(envObj, 'ProgramW6432'),
  ];
  const localAppData =
    (typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()) ||
    String(getEnvCaseInsensitive(envObj, 'LOCALAPPDATA') || '').trim();
  if (localAppData) roots.push(path.win32.join(localAppData, 'Programs'));

  const resolvedRoots = [];
  for (const root of roots) {
    if (typeof root !== 'string' || !root.trim()) continue;
    resolvedRoots.push(root);
    const realRoot = resolveOptionalRealpath(root, opts);
    if (realRoot) resolvedRoots.push(realRoot);
  }

  if (!normReal) return matchesMsiRoots(norm, roots);
  if (matchesMsiRoots(normReal, resolvedRoots)) return true;
  if (!matchesMsiRoots(norm, roots)) return false;
  // Allow directory junctions under an installer root (e.g. C:\Program Files\GitHub CLI -> D:\Apps\GitHub CLI),
  // while rejecting file symlinks that redirect an executable to an unrelated location (e.g. D:\Tools\gh.exe).
  const cleanedRaw = stripExtendedWinDrivePrefix(String(rawPath).replace(/^"|"$/g, '').trim());
  const parentReal = resolveOptionalRealpath(path.win32.dirname(cleanedRaw), opts);
  const normParentReal = parentReal ? normalizeWinPath(parentReal) : '';
  return Boolean(normParentReal && path.posix.dirname(normReal) === normParentReal);
}

/**
 * Derive a validated `winget upgrade --id <id> -e` action from a catalog `winget install --id <id> -e` action.
 *
 * @param {unknown} rawAct
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function deriveWingetUpgradeAction(rawAct) {
  const validated = validateInstallAction(rawAct);
  if (
    !validated ||
    validated.cmd !== 'winget' ||
    validated.args.length !== 4 ||
    validated.args[0] !== 'install' ||
    validated.args[1] !== '--id' ||
    validated.args[3] !== '-e'
  ) {
    return null;
  }
  const id = validated.args[2];
  return {
    cmd: 'winget',
    args: ['upgrade', '--id', id, '-e'],
    label: `winget upgrade --id ${id} -e`,
  };
}

/**
 * Pick the first validated WinGet upgrade action for a catalog utility (preferring `installWin`).
 *
 * @param {any} u
 * @returns {{ cmd: string, args: string[], label: string } | null}
 */
export function pickValidatedWingetUpgrade(u) {
  for (const cand of [u?.installWin, u?.install, u?.installMac]) {
    const upgraded = deriveWingetUpgradeAction(cand);
    if (upgraded) return upgraded;
  }
  return null;
}

/**
 * Extract the validated WinGet package ID from a catalog utility entry, or null.
 *
 * @param {any} u
 * @returns {string | null}
 */
export function extractValidatedWingetId(u) {
  const act = pickValidatedWingetUpgrade(u);
  return act ? act.args[2] : null;
}

/**
 * Extract all validated candidate WinGet package IDs that may own a catalog utility
 * (for `util-node`, both `OpenJS.NodeJS.LTS` and Current-channel `OpenJS.NodeJS`).
 *
 * @param {any} u
 * @returns {string[]}
 */
export function extractValidatedWingetIds(u) {
  const primary = extractValidatedWingetId(u);
  if (!primary) return [];
  if (u?.id === 'util-node') {
    return [...NODE_WINGET_IDS];
  }
  return [primary];
}

/**
 * Resolve the single WinGet package ID from `wingetIds` confirmed by `resolver`, or `null`.
 * Supports both resolvers implementing `resolveOwner` and legacy/mock resolvers with only `isOwned`.
 *
 * @param {{ isOwned?: (id: string, p: string) => boolean, resolveOwner?: (ids: string | string[], p: string) => string | null } | null | undefined} resolver
 * @param {string | string[] | null | undefined} wingetIds
 * @param {string} activePath
 * @returns {string | null}
 */
export function resolveWingetOwnerId(resolver, wingetIds, activePath) {
  if (!resolver) return null;
  const ids = Array.isArray(wingetIds) ? wingetIds : typeof wingetIds === 'string' && wingetIds ? [wingetIds] : [];
  if (ids.length === 0) return null;
  if (typeof resolver.resolveOwner === 'function') return resolver.resolveOwner(ids, activePath);
  if (typeof resolver.isOwned !== 'function') return null;
  const matched = [];
  for (const id of ids) {
    if (resolver.isOwned(id, activePath)) matched.push(id);
  }
  return matched.length === 1 ? matched[0] : null;
}

function cleanWingetOutput(stdout) {
  return stdout
    .replace(/\uFEFF/g, '')
    .replace(ANSI_OSC_RE_G, '')
    .replace(ANSI_CSI_RE_G, '')
    .replace(NON_WS_CTRL_RE_G, ' ');
}

/**
 * Check whether `winget list --id <wingetId> -e` stdout reports `wingetId` as an exact whitespace-delimited token.
 *
 * @param {string | null | undefined} stdout
 * @param {string | null | undefined} wingetId
 * @returns {boolean}
 */
export function parseWingetListHasPackageId(stdout, wingetId) {
  if (typeof stdout !== 'string' || !stdout || typeof wingetId !== 'string') return false;
  const target = wingetId.trim();
  if (!WINGET_ID_RE.test(target)) return false;
  const targetLower = target.toLowerCase();
  const clean = cleanWingetOutput(stdout);
  for (const tok of clean.split(/\s+/)) {
    if (tok && tok.toLowerCase() === targetLower) return true;
  }
  return false;
}

const WINGET_VERSION_TOKEN_RE = /^(?:v?\d+(?:\.\d+){0,3}(?:[-+][A-Za-z0-9._-]+)?|unknown)$/i;

function hasWingetVersionAfterId(tokens, idIndex) {
  if (idIndex < 0 || idIndex + 1 >= tokens.length) return false;
  const next = tokens[idIndex + 1];
  if (WINGET_VERSION_TOKEN_RE.test(next)) return true;
  if ((next === '<' || next === '>' || next === '<=' || next === '>=') && idIndex + 2 < tokens.length) {
    return WINGET_VERSION_TOKEN_RE.test(tokens[idIndex + 2]);
  }
  return false;
}

/**
 * Stricter table-row check used when `winget list` exits non-zero (e.g. partial source failure when
 * `msstore` fails or requires agreements while `winget` still emitted the package table). Requires
 * a horizontal separator line (`-----`) followed by a data row containing `wingetId` as an exact
 * token immediately followed by a version column token.
 *
 * @param {string | null | undefined} stdout
 * @param {string | null | undefined} wingetId
 * @returns {boolean}
 */
export function parseWingetListTableHasPackageId(stdout, wingetId) {
  if (typeof stdout !== 'string' || !stdout || typeof wingetId !== 'string') return false;
  const target = wingetId.trim();
  if (!WINGET_ID_RE.test(target)) return false;
  const targetLower = target.toLowerCase();
  const lines = cleanWingetOutput(stdout).split(/\r?\n|\r/);
  let inTable = false;
  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (!trimmed) {
      if (inTable) inTable = false;
      continue;
    }
    if (!inTable) {
      if (WINGET_TABLE_SEP_RE.test(trimmed)) inTable = true;
      continue;
    }
    const tokens = trimmed.split(/\s+/);
    const idIdx = tokens.findIndex((tok) => tok.toLowerCase() === targetLower);
    if (idIdx >= 1 && hasWingetVersionAfterId(tokens, idIdx)) {
      return true;
    }
  }
  return false;
}

function isCleanNotFoundResult(res) {
  if (!res || res.error || res.truncated) return false;
  const combined = cleanWingetOutput(`${res.stdout || ''}\n${res.stderr || ''}`).toLowerCase();
  if (WINGET_SOURCE_ERROR_RE.test(combined)) return false;
  return WINGET_NO_APP_FOUND_CODES.has(Number(res.code)) || combined.includes('no installed package found');
}

function shouldRetryWithWingetSource(res) {
  if (!res || res.timedOut || res.aborted || res.truncated) return false;
  if (typeof res.error === 'string' && /ENOENT/i.test(res.error)) return false;
  if (isCleanNotFoundResult(res)) return false;
  const combined = cleanWingetOutput(`${res.stdout || ''}\n${res.stderr || ''}`);
  return WINGET_SOURCE_ERROR_RE.test(combined);
}

function isWingetProbeResultOwned(res, wingetId) {
  if (!res || res.timedOut || res.aborted || res.truncated || res.error) return false;
  if (res.ok) {
    const combined = `${res.stdout || ''}\n${res.stderr || ''}`.toLowerCase();
    if (combined.includes('agreement')) return false;
    return parseWingetListHasPackageId(res.stdout, wingetId);
  }
  if (parseWingetListTableHasPackageId(res.stdout, wingetId)) return true;
  return false;
}

function buildWingetResolveOpts(opts, env, platform) {
  return {
    env,
    platform,
    ...(typeof opts.homeDir === 'string' && opts.homeDir.trim() ? { homeDir: opts.homeDir } : {}),
    ...(typeof opts.localAppDataDir === 'string' && opts.localAppDataDir.trim()
      ? { localAppDataDir: opts.localAppDataDir }
      : {}),
    ...(typeof opts.cwd === 'string' && opts.cwd.trim() ? { cwd: opts.cwd } : {}),
  };
}

function isWingetProbeAllowed(opts, hasInjectedRunner) {
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  if (platform !== 'win32') return false;
  if (opts.probes === false || opts.wingetProbes === false || opts.cacheOnly === true) return false;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  if (isOfflineMode({ env, offline: opts.offline, configOffline: opts.configOffline })) return false;
  if (!hasInjectedRunner && (!hostProbesAllowed() || !hostProbesAllowed(env))) return false;
  return true;
}

function isEligibleNodeMsiBinary(activePath, { platform, env, homeDir, localAppDataDir, realpathSync, existsSync, readdirSync }) {
  const resolved = resolveOptionalRealpath(activePath, { platform, realpathSync }) || activePath;
  if (!isProgramFilesNode(resolved, env, { platform, realpathSync })) return false;
  const nodeExistsFn = typeof existsSync === 'function' ? existsSync : platform === process.platform ? undefined : () => false;
  const nodeReaddirFn = typeof readdirSync === 'function' ? readdirSync : platform === process.platform ? undefined : () => [];
  return !hasCoexistingSecondaryNode(env, nodeExistsFn, {
    homeDir,
    localAppDataDir,
    readdirSync: nodeReaddirFn,
  });
}

/**
 * Create a per-scan synchronous resolver that detects whether a Windows MSI/Program-Files utility binary
 * is owned by a WinGet package via read-only `winget list --id <id> -e --disable-interactivity`.
 *
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   localAppDataDir?: string | null,
 *   cwd?: string,
 *   probes?: boolean,
 *   cacheOnly?: boolean,
 *   offline?: boolean,
 *   configOffline?: boolean,
 *   timeoutMs?: number,
 *   budgetMs?: number,
 *   now?: () => number,
 *   realpathSync?: ((p: string) => string) | null,
 *   existsSync?: (p: string) => boolean,
 *   readdirSync?: (p: string) => string[],
 *   resolveCommand?: (cmd: string, opts?: any) => { ok: boolean, path?: string, env?: any, cwd?: string },
 *   runner?: (cmd: string, args: string[], opts: any) => { ok: boolean, code?: number | null, stdout?: string, stderr?: string, timedOut?: boolean, truncated?: boolean, error?: string | null },
 * }} [opts]
 * @returns {{ isOwned: (wingetId: string, activePath: string) => boolean, resolveOwner: (wingetIds: string | string[], activePath: string) => string | null }}
 * @feature subprocess
 * @boundary Runs read-only `winget list --id <wingetId> -e --disable-interactivity` (and on source/agreement errors, retries with `--source winget`; never accepts agreements) with shell: false and a bounded timeout to detect WinGet-managed MSI utility installs.
 */
export function createWingetUtilityOwnerResolver(opts = {}) {
  const injectedRunner = typeof opts.runner === 'function' ? opts.runner : null;
  const enabled = isWingetProbeAllowed(opts, Boolean(injectedRunner));
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.trunc(opts.timeoutMs) : WINGET_SYNC_TIMEOUT_MS;
  const budgetMs =
    Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0 ? opts.budgetMs : WINGET_SYNC_BUDGET_MS;
  const useSharedCache = !injectedRunner && platform === process.platform;
  /** @type {Map<string, 'owned' | 'absent' | 'unknown'>} */
  const scanLocal = new Map();
  let spentMs = 0;
  let wingetResolved = undefined;

  const resolveWinget = () => {
    if (wingetResolved !== undefined) return wingetResolved;
    if (injectedRunner) {
      wingetResolved = { path: 'winget', env, cwd: opts.cwd };
      return wingetResolved;
    }
    if (typeof opts.resolveCommand !== 'function') {
      wingetResolved = null;
      return null;
    }
    const res = opts.resolveCommand('winget', buildWingetResolveOpts(opts, env, platform));
    wingetResolved = res?.ok && res.path ? { path: res.path, env: res.env, cwd: res.cwd } : null;
    return wingetResolved;
  };

  const runSyncQuery = (exe, args) => {
    const remainingMs = budgetMs - spentMs;
    if (remainingMs <= 0) return null;
    const runOpts = {
      timeoutMs: Math.min(timeoutMs, remainingMs),
      env: exe.env,
      cwd: exe.cwd,
      maxBuffer: WINGET_MAX_STDOUT_BYTES,
    };
    const startedAt = now();
    let res = null;
    try {
      res = injectedRunner ? injectedRunner(exe.path, args, runOpts) : captureSubprocessSync(exe.path, args, runOpts);
    } catch {
      // Inconclusive probe error: leave ownership unknown without poisoning shared cache.
      res = null;
    }
    spentMs += Math.max(0, now() - startedAt);
    return res;
  };

  /**
   * @param {string} wingetId
   * @param {{ bypassSharedCache?: boolean }} [probeOpts]
   * @returns {'owned' | 'absent' | 'unknown'}
   */
  const probeStatus = (wingetId, probeOpts = {}) => {
    const key = wingetId.toLowerCase();
    if (!probeOpts.bypassSharedCache && scanLocal.has(key)) {
      return scanLocal.get(key) || 'unknown';
    }
    if (useSharedCache && !probeOpts.bypassSharedCache) {
      const hit = sharedWingetOwnerCache.get(key);
      if (hit && now() - hit.at < WINGET_CACHE_TTL_MS) {
        const status = hit.owned ? 'owned' : 'absent';
        scanLocal.set(key, status);
        return status;
      }
    }
    if (budgetMs - spentMs <= 0) return 'unknown';
    const exe = resolveWinget();
    if (!exe) {
      scanLocal.set(key, 'unknown');
      return 'unknown';
    }
    let res = runSyncQuery(exe, ['list', '--id', wingetId, '-e', '--disable-interactivity']);
    if (!res || res.timedOut || res.aborted || res.truncated) {
      scanLocal.set(key, 'unknown');
      return 'unknown';
    }
    if (isWingetProbeResultOwned(res, wingetId)) {
      scanLocal.set(key, 'owned');
      if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
      return 'owned';
    }
    if (isCleanNotFoundResult(res)) {
      scanLocal.set(key, 'absent');
      if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
      return 'absent';
    }
    if (typeof res.error === 'string' && /ENOENT/i.test(res.error)) {
      wingetResolved = null;
      scanLocal.set(key, 'unknown');
      return 'unknown';
    }
    if (shouldRetryWithWingetSource(res) && budgetMs - spentMs > 0) {
      const retryRes = runSyncQuery(exe, ['list', '--id', wingetId, '-e', '--source', 'winget', '--disable-interactivity']);
      if (retryRes && !retryRes.timedOut && !retryRes.aborted && !retryRes.truncated) {
        res = retryRes;
        if (isWingetProbeResultOwned(res, wingetId)) {
          scanLocal.set(key, 'owned');
          if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
          return 'owned';
        }
        if (isCleanNotFoundResult(res)) {
          scanLocal.set(key, 'absent');
          if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
          return 'absent';
        }
      }
    }
    scanLocal.set(key, 'unknown');
    return 'unknown';
  };

  const checkEligiblePath = (ids, activePath) => {
    const isNode = ids.some((id) => NODE_WINGET_ID_SET.has(id.toLowerCase()));
    if (isNode) {
      return isEligibleNodeMsiBinary(activePath, {
        platform,
        env,
        homeDir: opts.homeDir,
        localAppDataDir: opts.localAppDataDir,
        realpathSync: opts.realpathSync,
        existsSync: opts.existsSync,
        readdirSync: opts.readdirSync,
      });
    }
    return isWindowsMsiUtilityPath(activePath, {
      platform,
      env,
      localAppDataDir: opts.localAppDataDir,
      realpathSync: opts.realpathSync,
    });
  };

  return {
    isOwned(wingetId, activePath) {
      if (!enabled) return false;
      if (typeof wingetId !== 'string' || !WINGET_ID_RE.test(wingetId)) return false;
      if (!checkEligiblePath([wingetId], activePath)) return false;
      return probeStatus(wingetId) === 'owned';
    },
    resolveOwner(wingetIds, activePath) {
      if (!enabled) return null;
      const rawIds = Array.isArray(wingetIds)
        ? wingetIds
        : typeof wingetIds === 'string' && wingetIds
          ? [wingetIds]
          : [];
      const ids = [];
      const seen = new Set();
      for (const id of rawIds) {
        if (typeof id !== 'string' || !WINGET_ID_RE.test(id)) continue;
        const low = id.toLowerCase();
        if (!seen.has(low)) {
          seen.add(low);
          ids.push(id);
        }
      }
      if (ids.length === 0) return null;
      if (!checkEligiblePath(ids, activePath)) return null;
      // Multi-channel probes (e.g. OpenJS.NodeJS.LTS + OpenJS.NodeJS) bypass the shared 10-minute
      // cache so a newly installed second channel cannot be masked by an earlier cached 'absent'.
      const bypassSharedCache = ids.length > 1;
      const matched = [];
      for (const id of ids) {
        const st = probeStatus(id, { bypassSharedCache });
        if (st === 'unknown') return null;
        if (st === 'owned') matched.push(id);
      }
      // Require an unambiguous single match with every other candidate confirmed absent.
      return matched.length === 1 ? matched[0] : null;
    },
  };
}

async function resolveWingetExecutableAsync(opts, env, platform) {
  if (opts.resolvedWinget !== undefined) return opts.resolvedWinget;
  try {
    let resolveFn = opts.resolveCommand;
    if (typeof resolveFn !== 'function') {
      const mod = await import('./utilities.js');
      resolveFn = mod.resolveStandaloneInstallerCommand;
    }
    const r = resolveFn('winget', buildWingetResolveOpts(opts, env, platform));
    return r?.ok && r.path ? { path: r.path, env: r.env, cwd: r.cwd } : null;
  } catch {
    return null;
  }
}

function classifyAndCacheWingetStatus(res, wingetId, key, useSharedCache, now) {
  if (isWingetProbeResultOwned(res, wingetId)) {
    if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
    return /** @type {'owned'} */ ('owned');
  }
  if (isCleanNotFoundResult(res)) {
    if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
    return /** @type {'absent'} */ ('absent');
  }
  return null;
}

/**
 * Asynchronously probe WinGet ownership status (`owned`, `absent`, or `unknown`) for `wingetId`.
 *
 * @param {string} wingetId
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   localAppDataDir?: string | null,
 *   cwd?: string,
 *   signal?: AbortSignal | null,
 *   timeoutMs?: number,
 *   probes?: boolean,
 *   wingetProbes?: boolean,
 *   cacheOnly?: boolean,
 *   offline?: boolean,
 *   configOffline?: boolean,
 *   bypassSharedCache?: boolean,
 *   now?: () => number,
 *   wingetProbeCache?: Map<string, Promise<'owned' | 'absent' | 'unknown'>> | null,
 *   resolvedWinget?: { path: string, env?: any, cwd?: string } | null,
 *   resolveCommand?: (cmd: string, opts?: any) => { ok: boolean, path?: string, env?: any, cwd?: string },
 *   runCapture?: (cmd: string, args: string[], opts: any) => Promise<{ ok: boolean, code?: number | null, stdout?: string, stderr?: string, timedOut?: boolean, aborted?: boolean, truncated?: boolean, error?: string | null }>,
 * }} [opts]
 * @returns {Promise<'owned' | 'absent' | 'unknown'>}
 */
async function probeWingetUtilityPackageStatusAsync(wingetId, opts = {}) {
  if (typeof wingetId !== 'string' || !WINGET_ID_RE.test(wingetId)) return 'unknown';
  const signal = opts.signal || null;
  if (signal?.aborted) return 'unknown';
  const injectedRun = typeof opts.runCapture === 'function' ? opts.runCapture : null;
  if (!isWingetProbeAllowed(opts, Boolean(injectedRun))) return 'unknown';

  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const useSharedCache = !injectedRun && platform === process.platform;
  const key = wingetId.toLowerCase();
  const scanCache = opts.wingetProbeCache instanceof Map ? opts.wingetProbeCache : null;
  if (scanCache && scanCache.has(key)) return await scanCache.get(key);
  if (useSharedCache && !opts.bypassSharedCache) {
    const hit = sharedWingetOwnerCache.get(key);
    if (hit && now() - hit.at < WINGET_CACHE_TTL_MS) return hit.owned ? 'owned' : 'absent';
  }
  if (useSharedCache) {
    const inflight = inFlightWingetProbes.get(key);
    if (inflight && inflight.signal === signal && !signal?.aborted) return await inflight.promise;
  }

  const runProbe = async () => {
    let cmdPath = 'winget';
    let runOpts = {};
    if (!injectedRun) {
      const resolved = await resolveWingetExecutableAsync(opts, opts.env, platform);
      if (!resolved || !resolved.path) return /** @type {'unknown'} */ ('unknown');
      cmdPath = resolved.path;
      runOpts = { env: resolved.env, cwd: resolved.cwd };
    }

    const run = injectedRun || captureSubprocess;
    const hasExplicitTimeout = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
    const totalTimeoutMs = hasExplicitTimeout ? Math.trunc(opts.timeoutMs) : WINGET_PROBE_TIMEOUT_MS;
    const firstTimeoutMs = hasExplicitTimeout
      ? totalTimeoutMs
      : Math.min(WINGET_PROBE_FIRST_QUERY_TIMEOUT_MS, totalTimeoutMs);
    const deadline = now() + totalTimeoutMs;
    const execQuery = async (args, queryTimeoutMs) => {
      try {
        return await run(cmdPath, args, {
          ...runOpts,
          timeoutMs: queryTimeoutMs,
          signal: signal || undefined,
          maxStdoutBytes: WINGET_MAX_STDOUT_BYTES,
          unrefTimer: true,
        });
      } catch {
        // Inconclusive async probe failure: leave ownership unknown without caching.
        return null;
      }
    };

    const res = await execQuery(['list', '--id', wingetId, '-e', '--disable-interactivity'], firstTimeoutMs);
    if (!res || res.aborted || res.truncated || signal?.aborted) return /** @type {'unknown'} */ ('unknown');
    if (!res.timedOut) {
      const verdict = classifyAndCacheWingetStatus(res, wingetId, key, useSharedCache, now);
      if (verdict) return verdict;
    }
    const remainingMs = Math.trunc(deadline - now());
    if ((res.timedOut || shouldRetryWithWingetSource(res)) && remainingMs > 0 && !signal?.aborted) {
      const retryRes = await execQuery(
        ['list', '--id', wingetId, '-e', '--source', 'winget', '--disable-interactivity'],
        remainingMs
      );
      if (!retryRes || retryRes.timedOut || retryRes.aborted || retryRes.truncated || signal?.aborted) {
        return /** @type {'unknown'} */ ('unknown');
      }
      const verdict = classifyAndCacheWingetStatus(retryRes, wingetId, key, useSharedCache, now);
      if (verdict) return verdict;
    }
    return /** @type {'unknown'} */ ('unknown');
  };

  const promise = runProbe();
  if (scanCache) scanCache.set(key, promise);
  if (useSharedCache) inFlightWingetProbes.set(key, { promise, signal });
  try {
    return await promise;
  } finally {
    if (useSharedCache && inFlightWingetProbes.get(key)?.promise === promise) inFlightWingetProbes.delete(key);
    if (scanCache && signal?.aborted && scanCache.get(key) === promise) scanCache.delete(key);
  }
}

/**
 * Asynchronously determine which Node.js WinGet package (`OpenJS.NodeJS.LTS` or `OpenJS.NodeJS`)
 * owns an MSI Node.js install, distinguishing confirmed absence from ambiguous or inconclusive probes.
 *
 * @param {Parameters<typeof probeWingetUtilityPackageStatusAsync>[1]} [opts]
 * @returns {Promise<{ packageId: string | null, status: 'owned' | 'absent' | 'ambiguous' | 'inconclusive' }>}
 */
export async function probeWingetNodeOwnerAsync(opts = {}) {
  const injectedRun = typeof opts.runCapture === 'function' ? opts.runCapture : null;
  const effectiveOpts =
    injectedRun && typeof opts.platform !== 'string' ? { ...opts, platform: 'win32' } : opts;
  if (effectiveOpts.signal?.aborted || !isWingetProbeAllowed(effectiveOpts, Boolean(injectedRun))) {
    return { packageId: null, status: 'inconclusive' };
  }
  const platform = typeof effectiveOpts.platform === 'string' ? effectiveOpts.platform : process.platform;
  const resolvedWinget = injectedRun
    ? undefined
    : await resolveWingetExecutableAsync(effectiveOpts, effectiveOpts.env, platform);
  if (!injectedRun && (!resolvedWinget || !resolvedWinget.path)) {
    return { packageId: null, status: 'inconclusive' };
  }
  const matched = [];
  for (const id of NODE_WINGET_IDS) {
    if (effectiveOpts.signal?.aborted) return { packageId: null, status: 'inconclusive' };
    const st = await probeWingetUtilityPackageStatusAsync(id, {
      ...effectiveOpts,
      resolvedWinget,
      bypassSharedCache: true,
    });
    if (st === 'unknown') return { packageId: null, status: 'inconclusive' };
    if (st === 'owned') matched.push(id);
  }
  if (matched.length === 1) return { packageId: matched[0], status: 'owned' };
  if (matched.length > 1) return { packageId: null, status: 'ambiguous' };
  return { packageId: null, status: 'absent' };
}

/**
 * Asynchronously probe whether WinGet tracks `wingetId` using read-only
 * `winget list --id <wingetId> -e --disable-interactivity` (no agreement acceptance, `shell: false`).
 *
 * @param {string} wingetId
 * @param {Parameters<typeof probeWingetUtilityPackageStatusAsync>[1]} [opts]
 * @returns {Promise<boolean>}
 * @feature subprocess
 * @boundary Asynchronously runs read-only `winget list --id <wingetId> -e --disable-interactivity` (and on source/agreement errors or timeout, retries with `--source winget`; never accepts agreements) with shell: false, AbortSignal, and a bounded timeout to detect WinGet-managed MSI utility installs.
 */
export async function probeWingetUtilityPackageAsync(wingetId, opts = {}) {
  return (await probeWingetUtilityPackageStatusAsync(wingetId, opts)) === 'owned';
}

/**
 * Resolve a sync WinGet owner resolver for `scanInstalledUtilitiesWithContext`.
 *
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} scanCtx
 * @param {(cmd: string, opts?: any) => any} resolveCommand
 * @returns {{ isOwned: (wingetId: string, activePath: string) => boolean, resolveOwner?: (wingetIds: string | string[], activePath: string) => string | null }}
 */
export function resolveScanWingetOwnerResolver(opts, scanCtx, resolveCommand) {
  if (
    opts?.wingetOwnerResolver &&
    (typeof opts.wingetOwnerResolver.resolveOwner === 'function' || typeof opts.wingetOwnerResolver.isOwned === 'function')
  ) {
    return opts.wingetOwnerResolver;
  }
  return createWingetUtilityOwnerResolver({
    ...(typeof opts?.platform === 'string' ? { platform: opts.platform } : {}),
    env: scanCtx?.envObj,
    homeDir: scanCtx?.homeDir,
    localAppDataDir: scanCtx?.rawLocalAppData,
    cwd: opts?.cwd,
    probes: opts?.wingetProbes !== false && opts?.cacheOnly !== true,
    offline: opts?.offline,
    configOffline: opts?.configOffline,
    runner: opts?.wingetProbeRunner,
    realpathSync: opts?.realpathSync,
    existsSync: opts?.existsSync,
    readdirSync: opts?.readdirSync,
    resolveCommand,
  });
}

/**
 * Refine installed Windows utility rows whose active binary lives in an MSI/Program-Files path
 * (`source` currently `PATH`, `user-bin`, or `official installer`) by probing WinGet asynchronously in parallel.
 * Confirmed rows are updated in place to `source: 'winget'` with `winget upgrade --id <id> -e` (when matching the catalog upgrade channel).
 *
 * @param {Array<any>} rows
 * @param {Map<string, any> | Array<any> | null | undefined} catalogEntries
 * @param {{
 *   platform?: string,
 *   env?: Record<string, string | undefined>,
 *   homeDir?: string,
 *   localAppDataDir?: string | null,
 *   cwd?: string,
 *   signal?: AbortSignal | null,
 *   timeoutMs?: number,
 *   wingetProbes?: boolean,
 *   wingetProbeCache?: Map<string, Promise<'owned' | 'absent' | 'unknown'>> | null,
 *   cacheOnly?: boolean,
 *   offline?: boolean,
 *   configOffline?: boolean,
 *   isRowExcluded?: (row: any) => boolean,
 *   realpathSync?: ((p: string) => string) | null,
 *   existsSync?: (p: string) => boolean,
 *   readdirSync?: (p: string) => string[],
 *   resolveCommand?: (cmd: string, opts?: any) => { ok: boolean, path?: string, env?: any, cwd?: string },
 *   runCapture?: (cmd: string, args: string[], opts: any) => Promise<any>,
 *   now?: () => number,
 * }} [opts]
 */
export async function refineWingetUtilityOwnershipAsync(rows, catalogEntries, opts = {}) {
  if (!Array.isArray(rows) || rows.length === 0) return;
  if (opts.signal?.aborted) return;
  const injectedRun = typeof opts.runCapture === 'function' ? opts.runCapture : null;
  if (!isWingetProbeAllowed(opts, Boolean(injectedRun))) return;

  const catalogById =
    catalogEntries instanceof Map
      ? catalogEntries
      : new Map(
          (Array.isArray(catalogEntries) ? catalogEntries : [])
            .filter((u) => u && typeof u.id === 'string')
            .map((u) => [u.id, u])
        );
  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const env = opts.env && typeof opts.env === 'object' ? opts.env : process.env;
  const byWingetId = new Map();

  for (const row of rows) {
    if (!row || !row.installed || !row.activePath) continue;
    if (row.source !== 'PATH' && row.source !== 'user-bin' && row.source !== 'official installer') continue;
    if (typeof opts.isRowExcluded === 'function' && opts.isRowExcluded(row)) continue;
    const isNodeRow = row.id === 'util-node';
    if (
      isNodeRow
        ? !isEligibleNodeMsiBinary(row.activePath, {
            platform,
            env,
            homeDir: opts.homeDir,
            localAppDataDir: opts.localAppDataDir,
            realpathSync: opts.realpathSync,
            existsSync: opts.existsSync,
            readdirSync: opts.readdirSync,
          })
        : !isWindowsMsiUtilityPath(row.activePath, {
            platform,
            env,
            localAppDataDir: opts.localAppDataDir,
            realpathSync: opts.realpathSync,
          })
    ) {
      continue;
    }
    const catalogEntry = catalogById.get(row.id) || null;
    const upgradeAction = pickValidatedWingetUpgrade(catalogEntry) || pickValidatedWingetUpgrade(row);
    if (!upgradeAction) continue;
    const catalogIds = extractValidatedWingetIds(catalogEntry);
    const wingetIds = catalogIds.length > 0 ? catalogIds : extractValidatedWingetIds(row);
    if (wingetIds.length === 0) continue;
    const key = wingetIds.map((id) => id.toLowerCase()).join('|');
    let group = byWingetId.get(key);
    if (!group) {
      group = { wingetIds, upgradeAction, items: [] };
      byWingetId.set(key, group);
    }
    group.items.push(row);
  }
  if (byWingetId.size === 0) return;

  const resolvedWinget = injectedRun ? undefined : await resolveWingetExecutableAsync(opts, env, platform);
  if (!injectedRun && (!resolvedWinget || !resolvedWinget.path)) return;

  const groups = [...byWingetId.values()];
  let nextIdx = 0;
  const workerCount = Math.min(WINGET_ASYNC_CONCURRENCY, groups.length);
  const runWorker = async () => {
    while (nextIdx < groups.length) {
      if (opts.signal?.aborted) return;
      const group = groups[nextIdx++];
      const bypassSharedCache = group.wingetIds.length > 1;
      const matchedIds = [];
      let inconclusive = false;
      for (const candidateId of group.wingetIds) {
        if (opts.signal?.aborted) return;
        const st = await probeWingetUtilityPackageStatusAsync(candidateId, {
          ...opts,
          platform,
          env,
          resolvedWinget,
          bypassSharedCache,
        });
        if (opts.signal?.aborted) return;
        if (st === 'unknown') {
          inconclusive = true;
          break;
        }
        if (st === 'owned') matchedIds.push(candidateId);
      }
      // Ambiguous coexistence or incomplete channel probe: withhold automatic WinGet claim.
      const matchedId = !inconclusive && matchedIds.length === 1 ? matchedIds[0] : null;
      if (!matchedId) continue;
      for (const row of group.items) {
        row.source = 'winget';
        row.wingetPackageId = matchedId;
        row.osPackageManager = null;
        row.osPackageName = null;
        if (matchedId === group.upgradeAction.args[2] && (row.id !== 'util-node' || !row.nodeRuntime)) {
          row.updateAction = { ...group.upgradeAction, args: [...group.upgradeAction.args] };
          row.updateWithheldReason = null;
          row.updateGuidance = null;
        }
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}
