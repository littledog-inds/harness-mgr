// WinGet utility upgrade derivation and MSI/Program-Files ownership detection (#933, #1019).
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { validateInstallAction } from './registry.js';
import { captureSubprocess, captureSubprocessSync } from './subprocess.js';
import { isOfflineMode } from './net.js';
import { hostProbesAllowed } from './node-runtime.js';
import { getEnvCaseInsensitive } from './win-system-exe.js';

const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/;
const NON_WS_CTRL_RE_G = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f]/g;
const ANSI_CSI_RE_G = /\x1b\[[0-9;?]*[ -/]*[@-~]/g;
const ANSI_OSC_RE_G = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const WINGET_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{1,95}$/;
const WINGET_PROBE_TIMEOUT_MS = 8000;
const WINGET_SYNC_TIMEOUT_MS = 4000;
const WINGET_SYNC_BUDGET_MS = 8000;
const WINGET_CACHE_TTL_MS = 10 * 60 * 1000;
const WINGET_MAX_STDOUT_BYTES = 64 * 1024;
const WINGET_ASYNC_CONCURRENCY = 2;

const EXCLUDED_MSI_PATH_RE =
  /(?:^|\/)(?:microsoft\/windowsapps|program files(?: \((?:x86|arm)\))?\/windowsapps|site-packages|dist-packages|pipx\/venvs|uv\/tools|\.venv|venv|virtualenv|conda|miniconda\d*|anaconda\d*|mambaforge|pyenv(?:-win)?|node_modules|\.cargo\/bin|\.bun\/bin|scoop|chocolatey)\//i;
const PYTHON_SCRIPTS_RE = /\/python[^/]*\/scripts\//i;
const DIRECT_WINGET_PKG_RE = /\/(?:microsoft|program files(?: \((?:x86|arm)\))?)\/winget\/packages\//i;
const DIRECT_WINGET_LINKS_RE = /\/winget\/links\//i;
const STANDARD_PROGRAM_FILES_RE = /^[a-z]:\/program files(?: \((?:x86|arm)\))?\//i;
const STANDARD_LOCAL_PROGRAMS_RE = /^[a-z]:\/users\/[^/]+\/appdata\/local\/programs\//i;
const EXTENDED_WIN_DRIVE_RE = /^\\\\\?\\([A-Za-z]:[\\/])/;
const WINGET_TABLE_SEP_RE = /^-{5,}$/;
const WINGET_SOURCE_ERROR_RE =
  /(?:failed when searching source|source requires|source agreements|agreement|msstore|0x8a150045|0x8a15000f|0x8a15000e|unexpected error occurred)/i;

/** @type {Map<string, { owned: boolean, at: number }>} */
const sharedWingetOwnerCache = new Map();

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
 * @param {{ platform?: string, realpathSync?: (p: string) => string }} [opts]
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
 * @param {{ platform?: string, env?: Record<string, string | undefined>, localAppDataDir?: string | null, realpathSync?: (p: string) => string }} [opts]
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

  if (matchesMsiRoots(norm, roots)) return true;
  if (normReal && matchesMsiRoots(normReal, roots)) return true;
  return false;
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

function isCleanNotFoundOutput(stdout, stderr) {
  const combined = `${stdout || ''}\n${stderr || ''}`.toLowerCase();
  return (
    combined.includes('no installed package found') &&
    !WINGET_SOURCE_ERROR_RE.test(combined)
  );
}

function shouldRetryWithWingetSource(res) {
  if (!res || res.ok || res.timedOut || res.aborted) return false;
  if (typeof res.error === 'string' && /ENOENT/i.test(res.error)) return false;
  if (isCleanNotFoundOutput(res.stdout, res.stderr)) return false;
  const combined = `${res.stdout || ''}\n${res.stderr || ''}`;
  return WINGET_SOURCE_ERROR_RE.test(combined);
}

function isWingetProbeResultOwned(res, wingetId) {
  if (!res || res.timedOut || res.aborted) return false;
  if (res.ok) return parseWingetListHasPackageId(res.stdout, wingetId);
  if (!res.error && parseWingetListTableHasPackageId(res.stdout, wingetId)) return true;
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
 *   realpathSync?: (p: string) => string,
 *   resolveCommand?: (cmd: string, opts?: any) => { ok: boolean, path?: string, env?: any, cwd?: string },
 *   runner?: (cmd: string, args: string[], opts: any) => { ok: boolean, stdout?: string, stderr?: string, timedOut?: boolean, error?: string | null },
 * }} [opts]
 * @returns {{ isOwned: (wingetId: string, activePath: string) => boolean }}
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
      // Inconclusive probe error: leave ownership false without poisoning shared cache.
      res = null;
    }
    spentMs += Math.max(0, now() - startedAt);
    return res;
  };

  return {
    isOwned(wingetId, activePath) {
      if (!enabled) return false;
      if (typeof wingetId !== 'string' || !WINGET_ID_RE.test(wingetId)) return false;
      if (
        !isWindowsMsiUtilityPath(activePath, {
          platform,
          env,
          localAppDataDir: opts.localAppDataDir,
          realpathSync: opts.realpathSync,
        })
      ) {
        return false;
      }
      const key = wingetId.toLowerCase();
      if (scanLocal.has(key)) return Boolean(scanLocal.get(key));
      if (useSharedCache) {
        const hit = sharedWingetOwnerCache.get(key);
        if (hit && now() - hit.at < WINGET_CACHE_TTL_MS) {
          scanLocal.set(key, hit.owned);
          return hit.owned;
        }
      }
      if (budgetMs - spentMs <= 0) return false;
      const exe = resolveWinget();
      if (!exe) {
        scanLocal.set(key, false);
        return false;
      }
      let res = runSyncQuery(exe, ['list', '--id', wingetId, '-e', '--disable-interactivity']);
      if (!res || res.timedOut) {
        scanLocal.set(key, false);
        return false;
      }
      if (isWingetProbeResultOwned(res, wingetId)) {
        scanLocal.set(key, true);
        if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
        return true;
      }
      if (res.ok) {
        scanLocal.set(key, false);
        if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
        return false;
      }
      if (typeof res.error === 'string' && /ENOENT/i.test(res.error)) {
        wingetResolved = null;
        scanLocal.set(key, false);
        return false;
      }
      if (shouldRetryWithWingetSource(res) && budgetMs - spentMs > 0) {
        const retryRes = runSyncQuery(exe, ['list', '--id', wingetId, '-e', '--source', 'winget', '--disable-interactivity']);
        if (retryRes && !retryRes.timedOut) {
          res = retryRes;
          if (isWingetProbeResultOwned(res, wingetId)) {
            scanLocal.set(key, true);
            if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
            return true;
          }
          if (res.ok) {
            scanLocal.set(key, false);
            if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
            return false;
          }
        }
      }
      scanLocal.set(key, false);
      if (useSharedCache && !res.error && isCleanNotFoundOutput(res.stdout, res.stderr)) {
        sharedWingetOwnerCache.set(key, { owned: false, at: now() });
      }
      return false;
    },
  };
}

/**
 * Asynchronously probe whether WinGet tracks `wingetId` using read-only
 * `winget list --id <wingetId> -e --disable-interactivity` (no agreement acceptance, `shell: false`).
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
 *   now?: () => number,
 *   resolvedWinget?: { path: string, env?: any, cwd?: string } | null,
 *   resolveCommand?: (cmd: string, opts?: any) => { ok: boolean, path?: string, env?: any, cwd?: string },
 *   runCapture?: (cmd: string, args: string[], opts: any) => Promise<{ ok: boolean, stdout?: string, stderr?: string, timedOut?: boolean, aborted?: boolean, error?: string | null }>,
 * }} [opts]
 * @returns {Promise<boolean>}
 * @feature subprocess
 * @boundary Asynchronously runs read-only `winget list --id <wingetId> -e --disable-interactivity` (and on source/agreement errors, retries with `--source winget`; never accepts agreements) with shell: false, AbortSignal, and a bounded timeout to detect WinGet-managed MSI utility installs.
 */
export async function probeWingetUtilityPackageAsync(wingetId, opts = {}) {
  if (typeof wingetId !== 'string' || !WINGET_ID_RE.test(wingetId)) return false;
  if (opts.signal?.aborted) return false;
  const injectedRun = typeof opts.runCapture === 'function' ? opts.runCapture : null;
  if (!isWingetProbeAllowed(opts, Boolean(injectedRun))) return false;

  const platform = typeof opts.platform === 'string' ? opts.platform : process.platform;
  const now = typeof opts.now === 'function' ? opts.now : Date.now;
  const useSharedCache = !injectedRun && platform === process.platform;
  const key = wingetId.toLowerCase();
  if (useSharedCache) {
    const hit = sharedWingetOwnerCache.get(key);
    if (hit && now() - hit.at < WINGET_CACHE_TTL_MS) return hit.owned;
  }

  let cmdPath = 'winget';
  let runOpts = {};
  if (!injectedRun) {
    let resolved = opts.resolvedWinget;
    if (resolved === undefined) {
      let resolveFn = opts.resolveCommand;
      if (typeof resolveFn !== 'function') {
        const mod = await import('./utilities.js');
        resolveFn = mod.resolveStandaloneInstallerCommand;
      }
      const r = resolveFn('winget', buildWingetResolveOpts(opts, opts.env, platform));
      resolved = r?.ok && r.path ? { path: r.path, env: r.env, cwd: r.cwd } : null;
    }
    if (!resolved || !resolved.path) return false;
    cmdPath = resolved.path;
    runOpts = { env: resolved.env, cwd: resolved.cwd };
  }

  const run = injectedRun || captureSubprocess;
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0 ? Math.trunc(opts.timeoutMs) : WINGET_PROBE_TIMEOUT_MS;
  const deadline = now() + timeoutMs;
  const execQuery = async (args, queryTimeoutMs) => {
    try {
      return await run(cmdPath, args, {
        ...runOpts,
        timeoutMs: queryTimeoutMs,
        signal: opts.signal || undefined,
        maxStdoutBytes: WINGET_MAX_STDOUT_BYTES,
        unrefTimer: true,
      });
    } catch {
      // Inconclusive async probe failure: leave ownership false without caching.
      return null;
    }
  };

  let res = await execQuery(['list', '--id', wingetId, '-e', '--disable-interactivity'], timeoutMs);
  if (!res || res.timedOut || res.aborted || opts.signal?.aborted) return false;
  if (isWingetProbeResultOwned(res, wingetId)) {
    if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
    return true;
  }
  if (res.ok) {
    if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
    return false;
  }
  const remainingMs = Math.trunc(deadline - now());
  if (shouldRetryWithWingetSource(res) && remainingMs > 0 && !opts.signal?.aborted) {
    const retryRes = await execQuery(
      ['list', '--id', wingetId, '-e', '--source', 'winget', '--disable-interactivity'],
      remainingMs
    );
    if (!retryRes || retryRes.timedOut || retryRes.aborted || opts.signal?.aborted) return false;
    res = retryRes;
    if (isWingetProbeResultOwned(res, wingetId)) {
      if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: true, at: now() });
      return true;
    }
    if (res.ok) {
      if (useSharedCache) sharedWingetOwnerCache.set(key, { owned: false, at: now() });
      return false;
    }
  }
  if (useSharedCache && !res.error && isCleanNotFoundOutput(res.stdout, res.stderr)) {
    sharedWingetOwnerCache.set(key, { owned: false, at: now() });
  }
  return false;
}

/**
 * Resolve a sync WinGet owner resolver for `scanInstalledUtilitiesWithContext`.
 *
 * @param {Record<string, any>} opts
 * @param {Record<string, any>} scanCtx
 * @param {(cmd: string, opts?: any) => any} resolveCommand
 * @returns {{ isOwned: (wingetId: string, activePath: string) => boolean }}
 */
export function resolveScanWingetOwnerResolver(opts, scanCtx, resolveCommand) {
  if (opts?.wingetOwnerResolver && typeof opts.wingetOwnerResolver.isOwned === 'function') {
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
    resolveCommand,
  });
}

/**
 * Refine installed Windows utility rows whose active binary lives in an MSI/Program-Files path
 * (`source` currently `PATH` or `user-bin`) by probing WinGet asynchronously in parallel.
 * Confirmed rows are updated in place to `source: 'winget'` with `winget upgrade --id <id> -e`.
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
 *   cacheOnly?: boolean,
 *   offline?: boolean,
 *   configOffline?: boolean,
 *   isRowExcluded?: (row: any) => boolean,
 *   realpathSync?: (p: string) => string,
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
    if (row.source !== 'PATH' && row.source !== 'user-bin') continue;
    if (typeof opts.isRowExcluded === 'function' && opts.isRowExcluded(row)) continue;
    if (
      !isWindowsMsiUtilityPath(row.activePath, {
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
    const wingetId = upgradeAction.args[2];
    const key = wingetId.toLowerCase();
    let group = byWingetId.get(key);
    if (!group) {
      group = { wingetId, upgradeAction, items: [] };
      byWingetId.set(key, group);
    }
    group.items.push(row);
  }
  if (byWingetId.size === 0) return;

  let resolvedWinget;
  if (!injectedRun) {
    try {
      let resolveFn = opts.resolveCommand;
      if (typeof resolveFn !== 'function') {
        const mod = await import('./utilities.js');
        resolveFn = mod.resolveStandaloneInstallerCommand;
      }
      const r = resolveFn('winget', buildWingetResolveOpts(opts, env, platform));
      if (!r?.ok || !r.path) return;
      resolvedWinget = { path: r.path, env: r.env, cwd: r.cwd };
    } catch {
      // Resolver failure leaves ownership unchanged rather than rejecting an async scan.
      return;
    }
  }

  const groups = [...byWingetId.values()];
  let nextIdx = 0;
  const workerCount = Math.min(WINGET_ASYNC_CONCURRENCY, groups.length);
  const runWorker = async () => {
    while (nextIdx < groups.length) {
      if (opts.signal?.aborted) return;
      const group = groups[nextIdx++];
      const owned = await probeWingetUtilityPackageAsync(group.wingetId, {
        ...opts,
        platform,
        env,
        resolvedWinget,
      });
      if (opts.signal?.aborted) return;
      if (!owned) continue;
      for (const row of group.items) {
        row.source = 'winget';
        row.updateAction = { ...group.upgradeAction, args: [...group.upgradeAction.args] };
        row.updateWithheldReason = null;
        row.updateGuidance = null;
        row.osPackageManager = null;
        row.osPackageName = null;
      }
    }
  };
  await Promise.all(Array.from({ length: workerCount }, () => runWorker()));
}
