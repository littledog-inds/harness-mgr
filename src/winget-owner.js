// WinGet utility upgrade derivation and MSI/Program-Files ownership detection (#933, #1019, #1021, #1074).
import { captureSubprocess, captureSubprocessSync } from './subprocess.js';
import { isOfflineMode } from './net.js';
import { hasCoexistingSecondaryNode, hostProbesAllowed, isProgramFilesNode } from './node-win-paths.js';
import {
  NODE_WINGET_IDS,
  NODE_WINGET_ID_SET,
  WINGET_ID_RE,
  deriveWingetUpgradeAction,
  extractValidatedWingetId,
  extractValidatedWingetIds,
  isCleanNotFoundResult,
  isDirectWingetUtilityPath,
  isWindowsMsiUtilityPath,
  isWingetProbeResultOwned,
  parseWingetListHasPackageId,
  parseWingetListTableHasPackageId,
  pickValidatedWingetUpgrade,
  resolveOptionalRealpath,
  resolveWingetOwnerId,
  shouldRetryWithWingetSource,
} from './winget-owner-parse.js';

export {
  deriveWingetUpgradeAction,
  extractValidatedWingetId,
  extractValidatedWingetIds,
  isDirectWingetUtilityPath,
  isWindowsMsiUtilityPath,
  parseWingetListHasPackageId,
  parseWingetListTableHasPackageId,
  pickValidatedWingetUpgrade,
  resolveWingetOwnerId,
};

const WINGET_PROBE_TIMEOUT_MS = 8000;
const WINGET_PROBE_FIRST_QUERY_TIMEOUT_MS = 4000;
const WINGET_ASYNC_SCAN_BUDGET_MS = 10000;
const WINGET_SYNC_TIMEOUT_MS = 4000;
const WINGET_SYNC_BUDGET_MS = 8000;
const WINGET_CACHE_TTL_MS = 10 * 60 * 1000;
const WINGET_MAX_STDOUT_BYTES = 64 * 1024;
const WINGET_ASYNC_CONCURRENCY = 2;

/** @type {Map<string, { owned: boolean, at: number }>} */
const sharedWingetOwnerCache = new Map();
/** @type {Map<string, { promise: Promise<'owned' | 'absent' | 'unknown'>, signal: AbortSignal | null }>} */
const inFlightWingetProbes = new Map();
/** @type {WeakMap<Map<string, any>, { deadline: number, preferWingetSource: boolean, unresponsive: boolean }>} */
const wingetScanStates = new WeakMap();

/**
 * Lazily initialize per-scan WinGet probe budget and adaptive source/unresponsive state keyed by
 * the scan's `wingetProbeCache` Map so concurrent callers (Node runtime + utility scan) share it.
 *
 * @param {Map<string, any> | null} scanCache
 * @param {() => number} now
 * @param {number} budgetMs
 */
function getOrCreateWingetScanState(scanCache, now, budgetMs) {
  if (!scanCache) return null;
  let state = wingetScanStates.get(scanCache);
  if (!state) {
    state = {
      deadline: now() + budgetMs,
      preferWingetSource: false,
      unresponsive: false,
    };
    wingetScanStates.set(scanCache, state);
  }
  return state;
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
      const hitAge = hit ? now() - hit.at : -1;
      if (hit && hitAge >= 0 && hitAge < WINGET_CACHE_TTL_MS) {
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
 *   budgetMs?: number,
 *   probes?: boolean,
 *   wingetProbes?: boolean,
 *   cacheOnly?: boolean,
 *   offline?: boolean,
 *   configOffline?: boolean,
 *   bypassSharedCache?: boolean,
 *   now?: () => number,
 *   wingetProbeCache?: Map<string, any> | null,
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
  if (scanCache && scanCache.has(key)) {
    const cached = scanCache.get(key);
    return await (cached && typeof cached === 'object' && 'promise' in cached ? cached.promise : cached);
  }
  if (useSharedCache && !opts.bypassSharedCache) {
    const hit = sharedWingetOwnerCache.get(key);
    const hitAge = hit ? now() - hit.at : -1;
    if (hit && hitAge >= 0 && hitAge < WINGET_CACHE_TTL_MS) return hit.owned ? 'owned' : 'absent';
  }
  if (useSharedCache) {
    const inflight = inFlightWingetProbes.get(key);
    if (inflight && inflight.signal === signal && !signal?.aborted) return await inflight.promise;
  }

  const hasExplicitTimeout = Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0;
  const hasExplicitBudget = Number.isFinite(opts.budgetMs) && opts.budgetMs >= 0;
  const baseTimeoutMs = hasExplicitTimeout ? Math.trunc(opts.timeoutMs) : WINGET_PROBE_TIMEOUT_MS;
  const scanBudgetMs = hasExplicitBudget
    ? Math.trunc(opts.budgetMs)
    : hasExplicitTimeout
      ? Math.max(WINGET_ASYNC_SCAN_BUDGET_MS, baseTimeoutMs)
      : WINGET_ASYNC_SCAN_BUDGET_MS;
  const scanState = getOrCreateWingetScanState(scanCache, now, scanBudgetMs);
  if (scanState?.unresponsive) return 'unknown';
  const effectiveScanDeadline = scanState
    ? hasExplicitBudget
      ? Math.min(scanState.deadline, now() + Math.trunc(opts.budgetMs))
      : scanState.deadline
    : Infinity;
  const scanRemainingMs = Number.isFinite(effectiveScanDeadline)
    ? Math.trunc(effectiveScanDeadline - now())
    : baseTimeoutMs;
  const totalTimeoutMs = Math.min(baseTimeoutMs, scanRemainingMs);
  if (totalTimeoutMs <= 0) return 'unknown';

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

    if (scanState?.preferWingetSource) {
      const res = await execQuery(
        ['list', '--id', wingetId, '-e', '--source', 'winget', '--disable-interactivity'],
        totalTimeoutMs
      );
      if (!res || res.aborted || res.truncated || signal?.aborted) return /** @type {'unknown'} */ ('unknown');
      if (res.timedOut) {
        scanState.unresponsive = true;
        return /** @type {'unknown'} */ ('unknown');
      }
      return classifyAndCacheWingetStatus(res, wingetId, key, useSharedCache, now) || /** @type {'unknown'} */ ('unknown');
    }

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
      if (!retryRes || retryRes.aborted || retryRes.truncated || signal?.aborted) {
        return /** @type {'unknown'} */ ('unknown');
      }
      if (retryRes.timedOut) {
        if (scanState) scanState.unresponsive = true;
        return /** @type {'unknown'} */ ('unknown');
      }
      const verdict = classifyAndCacheWingetStatus(retryRes, wingetId, key, useSharedCache, now);
      if (verdict) {
        if (scanState) scanState.preferWingetSource = true;
        return verdict;
      }
    } else if (res.timedOut && scanState) {
      scanState.unresponsive = true;
    }
    return /** @type {'unknown'} */ ('unknown');
  };

  const promise = runProbe();
  const scanEntry = scanCache ? { promise } : null;
  const inflightEntry = useSharedCache ? { promise, signal } : null;
  if (scanCache && scanEntry) scanCache.set(key, scanEntry);
  if (useSharedCache && inflightEntry) inFlightWingetProbes.set(key, inflightEntry);
  try {
    return await promise;
  } finally {
    if (useSharedCache && inflightEntry && inFlightWingetProbes.get(key) === inflightEntry) {
      inFlightWingetProbes.delete(key);
    }
    if (scanCache && scanEntry && signal?.aborted && scanCache.get(key) === scanEntry) {
      scanCache.delete(key);
    }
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
  const scanCache = effectiveOpts.wingetProbeCache instanceof Map ? effectiveOpts.wingetProbeCache : new Map();
  const matched = [];
  for (const id of NODE_WINGET_IDS) {
    if (effectiveOpts.signal?.aborted) return { packageId: null, status: 'inconclusive' };
    const st = await probeWingetUtilityPackageStatusAsync(id, {
      ...effectiveOpts,
      resolvedWinget,
      wingetProbeCache: scanCache,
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
 *   budgetMs?: number,
 *   wingetProbes?: boolean,
 *   wingetProbeCache?: Map<string, any> | null,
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

  const scanCache = opts.wingetProbeCache instanceof Map ? opts.wingetProbeCache : new Map();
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
          wingetProbeCache: scanCache,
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
