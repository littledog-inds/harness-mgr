/**
 * Public programmatic ESM API for Harness Manager (`harness-mgr`).
 *
 * All exported async functions return a uniform versioned envelope:
 *   `{ ok: true, schemaVersion: 1, data }`
 *   `{ ok: false, schemaVersion: 1, error: { code, message, details? } }`
 *
 * Zero runtime dependencies. Importing this module performs no CLI parsing,
 * TUI initialization, filesystem writes, or stdout/stderr output.
 */

import { setMaxListeners } from 'node:events';
import path from 'node:path';
import {
  JSON_SCHEMA_VERSION,
  CLI_JSON_CONTRACTS,
  CLI_JSON_COMMAND_NAMES,
  resolveCliJsonContractName,
  validateCliJsonPayload,
  validateApiEnvelope,
} from './json-contracts.js';

export {
  JSON_SCHEMA_VERSION,
  CLI_JSON_CONTRACTS,
  CLI_JSON_COMMAND_NAMES,
  resolveCliJsonContractName,
  validateCliJsonPayload,
  validateApiEnvelope,
};

/**
 * Explicit allowlist of internal module URLs lazy-loaded on demand.
 * Using `new URL(..., import.meta.url)` avoids eager startup work and keeps
 * `jsconfig.typecheck.json` scoped to typed modules without pulling unchecked files.
 */
const INTERNAL_MODULE_URLS = Object.freeze({
  configBackup: new URL('./config-backup.js', import.meta.url),
  backup: new URL('./backup.js', import.meta.url),
  catalog: new URL('./catalog.js', import.meta.url),
  config: new URL('./config.js', import.meta.url),
  desktop: new URL('./desktop.js', import.meta.url),
  discover: new URL('./discover.js', import.meta.url),
  doctor: new URL('./doctor.js', import.meta.url),
  doctorGuidance: new URL('./doctor-guidance.js', import.meta.url),
  doctorFixers: new URL('./doctor-fixers.js', import.meta.url),
  doctorWorker: new URL('./doctor-worker.js', import.meta.url),
  ecosystem: new URL('./ecosystem.js', import.meta.url),
  skills: new URL('./ecosystem/skills.js', import.meta.url),
  liveProbes: new URL('./live-probes.js', import.meta.url),
  net: new URL('./net.js', import.meta.url),
  processes: new URL('./processes.js', import.meta.url),
  projectAudit: new URL('./project-audit.js', import.meta.url),
  registry: new URL('./registry.js', import.meta.url),
  scanner: new URL('./scanner.js', import.meta.url),
  sessions: new URL('./sessions.js', import.meta.url),
  utilities: new URL('./utilities.js', import.meta.url),
  versions: new URL('./versions.js', import.meta.url),
});

/**
 * @param {keyof typeof INTERNAL_MODULE_URLS} key
 * @returns {Promise<Record<string, any>>}
 */
function loadInternalModule(key) {
  return import(INTERNAL_MODULE_URLS[key].href);
}

/**
 * Internal structured error class mapped directly to API error envelopes.
 */
class ApiOperationError extends Error {
  /**
   * @param {string} code
   * @param {string} message
   * @param {Record<string, any>} [details]
   */
  constructor(code, message, details) {
    super(String(message || 'Operation failed'));
    this.name = 'ApiOperationError';
    this.apiCode = String(code || 'INTERNAL_ERROR');
    /** @type {Record<string, any> | undefined} */
    this.details = details;
  }
}

/**
 * @template T
 * @param {T} data
 * @returns {import('./types.js').ApiSuccessEnvelope<T>}
 */
function okEnvelope(data) {
  return {
    ok: true,
    schemaVersion: JSON_SCHEMA_VERSION,
    data,
  };
}

/**
 * @param {string} code
 * @param {string} message
 * @param {Record<string, any>} [details]
 * @returns {import('./types.js').ApiErrorEnvelope}
 */
function errorEnvelope(code, message, details) {
  return {
    ok: false,
    schemaVersion: JSON_SCHEMA_VERSION,
    error: {
      code: String(code || 'INTERNAL_ERROR'),
      message: String(message || 'Operation failed'),
      ...(isPlainObject(details) ? { details } : {}),
    },
  };
}

/** Largest delay `setTimeout` accepts (32-bit signed int); larger values fire after 1ms. */
const MAX_TIMEOUT_MS = 2_147_483_647;

/**
 * @param {unknown} v
 * @returns {v is Record<string, any>}
 */
function isPlainObject(v) {
  if (v === null || typeof v !== 'object') return false;
  const proto = Object.getPrototypeOf(v);
  return proto === Object.prototype || proto === null;
}

/**
 * @param {unknown} err
 * @returns {boolean}
 */
function isAbortLikeError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ name?: unknown, code?: unknown }} */ (err);
  return (
    e.name === 'AbortError' ||
    e.code === 'ABORT_ERR' ||
    e.code === 'EABORTED' ||
    e.code === 'ABORTED'
  );
}

/**
 * @param {AbortSignal | null | undefined} signal
 * @returns {string}
 */
function getAbortReasonMessage(signal) {
  const reason = signal?.reason;
  if (typeof reason === 'string' && reason.trim()) return reason.trim();
  if (reason && typeof reason === 'object' && typeof reason.message === 'string' && reason.message.trim()) {
    return reason.message.trim();
  }
  return 'Operation aborted';
}

/**
 * Normalize `{ signal, timeoutMs }` and run an async operation with deterministic
 * cancellation, bounded timeout, and uniform `{ ok, schemaVersion, data | error }` envelope.
 *
 * @template T
 * @param {unknown} rawOpts
 * @param {(ctx: { signal: AbortSignal, timeoutMs: number | null, deadlineAt: number | null, opts: Record<string, any>, abort: (reason: unknown) => void }) => Promise<T>} runner
 * @param {{ awaitRunnerOnCancel?: boolean | ((opts: Record<string, any>) => boolean) }} [behavior] `awaitRunnerOnCancel` marks a mutating runner: after a
 *   cancel or timeout the operation waits for the runner to settle. A runner that resolved committed its
 *   change, so its result is returned; a runner that rejected supplies the recovery details.
 * @returns {Promise<import('./types.js').ApiResult<T>>}
 */
const DIRECTORY_OPTION_NAMES = Object.freeze([
  'backupDir',
  'cacheDir',
  'configDir',
  'homeDir',
  'appDataDir',
  'localAppDataDir',
  'cwd',
]);

async function withApiOperation(rawOpts, runner, behavior = {}) {
  if (rawOpts !== undefined && !isPlainObject(rawOpts)) {
    return errorEnvelope('INVALID_OPTIONS', 'Options argument must be a plain object when provided.');
  }
  // Options are forwarded with object spread, which copies enumerable own properties only. A
  // hidden `dryRun` or directory override must fail here, never silently drop out of the call.
  const startedAt = performance.now();
  for (const key of Object.getOwnPropertyNames(rawOpts || {})) {
    // A `__proto__` key (from parsed JSON) must never supply inherited option values.
    if (key === '__proto__') {
      return errorEnvelope('INVALID_OPTIONS', 'Option "__proto__" is not allowed.');
    }
    if (!Object.prototype.propertyIsEnumerable.call(rawOpts, key)) {
      return errorEnvelope('INVALID_OPTIONS', `Option "${key}" must be an enumerable property.`);
    }
  }
  // One snapshot, taken before the first async boundary: each accessor runs once, and a caller
  // that changes its options object (or a nested list) afterwards cannot change this operation.
  /** @type {Record<string, any>} */
  let opts;
  try {
    opts = cloneSnapshot(/** @type {Record<string, any>} */ (rawOpts || {}));
  } catch (err) {
    const reason = err instanceof Error && err.message ? err.message : String(err);
    return errorEnvelope('INVALID_OPTIONS', `Options could not be read: ${reason}`);
  }
  const awaitRunnerOnCancel =
    typeof behavior.awaitRunnerOnCancel === 'function'
      ? behavior.awaitRunnerOnCancel(opts) === true
      : behavior.awaitRunnerOnCancel === true;
  // A blank directory override must never fall back to a host directory.
  for (const key of DIRECTORY_OPTION_NAMES) {
    const dir = opts[key];
    if (dir !== undefined && (typeof dir !== 'string' || !dir.trim())) {
      return errorEnvelope('INVALID_OPTIONS', `Option "${key}" must be a non-empty string when provided.`);
    }
  }
  const externalSignal = opts.signal ?? null;
  if (
    externalSignal !== null &&
    (typeof externalSignal !== 'object' ||
      typeof externalSignal.aborted !== 'boolean' ||
      typeof externalSignal.addEventListener !== 'function' ||
      typeof externalSignal.removeEventListener !== 'function')
  ) {
    return errorEnvelope('INVALID_OPTIONS', 'Option "signal" must be a valid AbortSignal.');
  }

  /** @type {number | null} */
  let timeoutMs = null;
  if (opts.timeoutMs !== undefined && opts.timeoutMs !== null) {
    if (typeof opts.timeoutMs !== 'number' || !Number.isFinite(opts.timeoutMs) || opts.timeoutMs <= 0) {
      return errorEnvelope('INVALID_OPTIONS', 'Option "timeoutMs" must be a positive finite number.');
    }
    if (opts.timeoutMs > MAX_TIMEOUT_MS) {
      return errorEnvelope('INVALID_OPTIONS', `Option "timeoutMs" must not exceed ${MAX_TIMEOUT_MS}.`);
    }
    // Sub-millisecond values round up so the timer delay is never 0.
    timeoutMs = Math.max(1, Math.trunc(opts.timeoutMs));
  }

  if (externalSignal?.aborted) {
    return errorEnvelope('ABORTED', getAbortReasonMessage(externalSignal));
  }

  // Option processing (accessors, large lists) counts against the timeout.
  if (timeoutMs !== null && performance.now() - startedAt >= timeoutMs) {
    return errorEnvelope('TIMEOUT', `Operation timed out after ${timeoutMs}ms.`);
  }

  const controller = new AbortController();
  try {
    setMaxListeners(0, controller.signal);
  } catch {
    // Ignore environments where setMaxListeners does not support AbortSignal
  }

  let timedOut = false;
  let abortedByCaller = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let timer = null;
  /** @type {(() => void) | null} */
  let onExternalAbort = null;
  /** @type {((err: ApiOperationError) => void) | null} */
  let rejectCancel = null;

  const cancelPromise = new Promise((_resolve, reject) => {
    rejectCancel = reject;
  });
  // Prevent unhandledRejection if runner finishes first or throws simultaneously
  cancelPromise.catch(() => {});

  if (externalSignal) {
    onExternalAbort = () => {
      // The first cancellation wins: a caller abort is never replaced by a later TIMEOUT.
      if (timedOut || abortedByCaller) return;
      abortedByCaller = true;
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      const msg = getAbortReasonMessage(externalSignal);
      const err = new ApiOperationError('ABORTED', msg);
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
      rejectCancel?.(err);
    };
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  if (timeoutMs !== null) {
    timer = setTimeout(() => {
      timer = null;
      if (timedOut || abortedByCaller) return;
      timedOut = true;
      const err = new ApiOperationError('TIMEOUT', `Operation timed out after ${timeoutMs}ms.`);
      if (!controller.signal.aborted) {
        controller.abort(err);
      }
      rejectCancel?.(err);
    }, Math.max(1, Math.ceil(timeoutMs - (performance.now() - startedAt))));
    // Deliberately not unref'd: a standalone caller awaiting this operation must stay alive
    // until TIMEOUT fires. `finally` clears the timer as soon as the operation settles.
  }

  /** @param {unknown} reason */
  const abort = (reason) => {
    if (!controller.signal.aborted) controller.abort(reason);
  };

  const deadlineAt = timeoutMs !== null ? startedAt + timeoutMs : null;
  const runnerPromise = Promise.resolve().then(() =>
    runner({ signal: controller.signal, timeoutMs, deadlineAt, opts, abort })
  );
  /** @param {unknown} err */
  const detailsOf = (err) => (err instanceof ApiOperationError ? err.details : undefined);
  /** Recovery details of a runner that was cancelled mid-flight (the cancel wins the race). */
  const cancelledRunnerDetails = async () => {
    if (!awaitRunnerOnCancel) return undefined;
    const settled = await runnerPromise.then(
      () => null,
      (e) => e
    );
    return detailsOf(settled);
  };

  try {
    const data = await Promise.race([runnerPromise, cancelPromise]);
    // A mutating runner that resolved already committed: a late cancel must not discard the result.
    if (awaitRunnerOnCancel) return okEnvelope(data);
    if (abortedByCaller) {
      return errorEnvelope('ABORTED', getAbortReasonMessage(externalSignal));
    }
    // A synchronous scan can overrun the deadline without ever letting the timer fire.
    if (timedOut || (timeoutMs !== null && performance.now() - startedAt >= timeoutMs)) {
      return errorEnvelope('TIMEOUT', `Operation timed out after ${timeoutMs}ms.`);
    }
    if (externalSignal?.aborted) {
      return errorEnvelope('ABORTED', getAbortReasonMessage(externalSignal));
    }
    if (controller.signal.aborted) {
      return errorEnvelope('ABORTED', getAbortReasonMessage(controller.signal));
    }
    return okEnvelope(data);
  } catch (err) {
    if (awaitRunnerOnCancel && (timedOut || abortedByCaller)) {
      // The cancel won the race. Wait for the mutation: a resolved runner committed its change.
      const committed = await runnerPromise.then(
        (value) => ({ value }),
        () => null
      );
      if (committed) return okEnvelope(committed.value);
    }
    // A read-only runner can block past the deadline and then throw before the timer fires.
    const overran =
      !awaitRunnerOnCancel &&
      !abortedByCaller &&
      timeoutMs !== null &&
      performance.now() - startedAt >= timeoutMs;
    if (timedOut || overran) {
      return errorEnvelope(
        'TIMEOUT',
        `Operation timed out after ${timeoutMs}ms.`,
        detailsOf(err) || (await cancelledRunnerDetails())
      );
    }
    if (abortedByCaller || externalSignal?.aborted || isAbortLikeError(err)) {
      return errorEnvelope(
        'ABORTED',
        err instanceof Error && err.message ? err.message : getAbortReasonMessage(externalSignal),
        detailsOf(err) || (await cancelledRunnerDetails())
      );
    }
    if (err instanceof ApiOperationError) {
      return errorEnvelope(err.apiCode, err.message, err.details);
    }
    const errObj = /** @type {{ code?: unknown, message?: unknown }} */ (err);
    const code =
      typeof errObj?.code === 'string' && errObj.code.trim()
        ? errObj.code.trim()
        : 'INTERNAL_ERROR';
    const message =
      typeof errObj?.message === 'string' && errObj.message.trim()
        ? errObj.message.trim()
        : String(err ?? 'Operation failed');
    return errorEnvelope(code, message);
  } finally {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
    if (externalSignal && onExternalAbort) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * @param {AbortSignal} signal
 */
function assertNotAborted(signal) {
  if (signal.aborted) {
    const reason = signal.reason;
    if (reason instanceof ApiOperationError) throw reason;
    throw new ApiOperationError('ABORTED', getAbortReasonMessage(signal));
  }
}

/**
 * Normalize structured `{ ok: false, code, error }` results from internal modules.
 *
 * @param {any} res
 * @param {string} fallbackCode
 * @param {string} fallbackMessage
 * @param {Record<string, any>} [details]
 */
function throwIfInternalFailure(res, fallbackCode, fallbackMessage, details) {
  if (res && res.ok === true) return;
  const rawCode = typeof res?.code === 'string' && res.code.trim() ? res.code.trim() : fallbackCode;
  const mappedCode = rawCode === 'EABORTED' ? 'ABORTED' : rawCode;
  const message =
    typeof res?.error === 'string' && res.error.trim() ? res.error.trim() : fallbackMessage;
  throw new ApiOperationError(mappedCode, message, details);
}

/**
 * Read the selected config without migration or writes (`config` object wins over `configDir`).
 *
 * @param {Record<string, any>} o
 * @param {(opts: Record<string, any>) => any} loadConfigReadOnly
 */
/**
 * Resolve per-call offline / GitHub-auth privacy flags from the selected config when neither
 * explicit call options nor active CLI/env overrides take precedence.
 *
 * @param {Record<string, any> | null | undefined} cfg
 * @param {Record<string, any>} o
 * @param {Record<string, any>} netMod
 * @returns {{ offline?: boolean, configOffline?: boolean | { value: boolean, gen: number }, useGithubToken?: boolean }}
 */
function resolveApiPrivacyNetOpts(cfg, o, netMod) {
  const env = o?.env && typeof o.env === 'object' ? o.env : process.env;
  const offlineOverride = netMod.getOfflineOverrideReason({ env });
  let offline;
  let configOffline;
  if (typeof o?.offline === 'boolean') {
    offline = o.offline;
  } else if (offlineOverride.locked && offlineOverride.source === 'HM_OFFLINE') {
    // Preserve explicit caller-supplied HM_OFFLINE across scoped probe environments (e.g., runDoctor with homeDir).
    offline = offlineOverride.enabled;
  } else if (cfg && typeof cfg.offlineMode === 'boolean') {
    // Capture the caller's starting config selection tied to the live switch generation so
    // any subsequent `setConfigOfflineMode()` toggle takes effect before retries or follow-ups.
    configOffline = netMod.createConfigOfflinePolicy(cfg.offlineMode);
  }

  const ghOverride = netMod.getGithubAuthOverrideReason({ env });
  let useGithubToken;
  if (typeof o?.useGithubToken === 'boolean') {
    useGithubToken = o.useGithubToken;
  } else if (ghOverride.locked && ghOverride.source === 'HM_NO_GITHUB_AUTH') {
    useGithubToken = ghOverride.enabled;
  } else if (!ghOverride.locked && cfg && typeof cfg.useGithubToken === 'boolean') {
    useGithubToken = cfg.useGithubToken;
  }

  return {
    ...(typeof offline === 'boolean' ? { offline } : {}),
    ...(configOffline !== undefined ? { configOffline } : {}),
    ...(typeof useGithubToken === 'boolean' ? { useGithubToken } : {}),
  };
}

function readSelectedConfig(o, loadConfigReadOnly) {
  return o.config && isPlainObject(o.config)
    ? o.config
    : loadConfigReadOnly(o.configDir ? { configDir: o.configDir } : {});
}

/**
 * Resolve the Discover registry once from the selected `configDir`/`cacheDir` (read-only),
 * so no scan falls back to the host `getActiveRegistry()`.
 *
 * @param {Record<string, any>} o
 * @param {Record<string, any>} [cfg]
 * @returns {Promise<Record<string, any>>}
 */
async function resolveSelectedRegistry(o, cfg) {
  if (isPlainObject(o.registry)) return o.registry;
  const [{ getActiveRegistry, DEFAULT_REGISTRY_URL }, { loadConfigReadOnly }] = await Promise.all([
    loadInternalModule('registry'),
    loadInternalModule('config'),
  ]);
  const selected = cfg || readSelectedConfig(o, loadConfigReadOnly);
  return getActiveRegistry({
    registryUrl: selected.registryUrl || DEFAULT_REGISTRY_URL,
    ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
    // `skipCacheWrite` (default true) also forbids the legacy-URL cache re-key write.
    readOnly: o.skipCacheWrite !== false,
  });
}

/**
 * Harness discovery `pathDirs` for the selected `pathEnv`. Explicit `pathDirs` (option or
 * `discoveryRoots.pathDirs`) win; without `pathEnv` the scanner keeps its own default.
 *
 * @param {Record<string, any>} o
 * @returns {{ pathDirs?: string[] }}
 */
function selectedPathDirs(o) {
  if (Array.isArray(o.pathDirs)) return { pathDirs: o.pathDirs };
  if (Array.isArray(o.discoveryRoots?.pathDirs)) return {};
  if (typeof o.pathEnv === 'string') {
    return { pathDirs: o.pathEnv.split(path.delimiter).filter(Boolean) };
  }
  return {};
}

/**
 * Deep-copy arrays and plain objects so a returned snapshot shares no nested data with the
 * built-in catalog (or with another call). Other values are kept as they are.
 *
 * @template T
 * @param {T} value
 * @param {Map<object, any>} [seen]
 * @returns {T}
 */
function cloneSnapshot(value, seen = new Map()) {
  if (value === null || typeof value !== 'object') return value;
  const isArr = Array.isArray(value);
  if (!isArr && !isPlainObject(value)) return value;
  if (seen.has(value)) return seen.get(value);
  /** @type {any} */
  const copy = isArr ? [] : {};
  seen.set(value, copy);
  if (isArr) {
    for (const entry of /** @type {any[]} */ (value)) copy.push(cloneSnapshot(entry, seen));
  } else {
    // Own data properties only: assigning a `__proto__` key would change the copy's prototype.
    for (const [key, entry] of Object.entries(value)) {
      Object.defineProperty(copy, key, {
        value: cloneSnapshot(entry, seen),
        enumerable: true,
        writable: true,
        configurable: true,
      });
    }
  }
  return copy;
}

/** Environment names that select a home, config, data, cache, or credential directory. */
const HOME_SCOPED_ENV_NAMES = Object.freeze([
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'XDG_STATE_HOME',
  'APPDATA',
  'LOCALAPPDATA',
  'CODEX_HOME',
  'CLAUDE_CONFIG_DIR',
  'GEMINI_CONFIG_DIR',
  'GEMINI_CLI_HOME',
  'OPENCODE_CONFIG',
  'OPENCODE_CONFIG_DIR',
  'CURSOR_CONFIG_DIR',
]);

/**
 * Environment for live Doctor probes, scoped to the selected `homeDir`/`pathEnv` so an ambient
 * `CODEX_HOME`, `XDG_DATA_HOME`, or `PATH` outside the selection never reaches a probe.
 * Returns `undefined` (host environment) when neither option is set.
 *
 * @param {Record<string, any>} o
 * @returns {Record<string, string | undefined> | undefined}
 */
function buildScopedProbeEnv(o) {
  const home = typeof o.homeDir === 'string' && o.homeDir.trim() ? path.resolve(o.homeDir.trim()) : null;
  if (!home && o.pathEnv === undefined) return undefined;
  /** @type {Record<string, string | undefined>} */
  const env = { ...(o.env && typeof o.env === 'object' ? o.env : process.env) };
  /** @param {readonly string[]} names */
  const drop = (names) => {
    const wanted = new Set(names);
    for (const key of Object.keys(env)) {
      if (wanted.has(key.toUpperCase())) delete env[key];
    }
  };
  if (home) {
    drop(HOME_SCOPED_ENV_NAMES);
    env.HOME = home;
    env.USERPROFILE = home;
    env.XDG_CONFIG_HOME = path.join(home, '.config');
    env.XDG_DATA_HOME = path.join(home, '.local', 'share');
    env.XDG_CACHE_HOME = path.join(home, '.cache');
    env.XDG_STATE_HOME = path.join(home, '.local', 'state');
    const isWin = process.platform === 'win32';
    if (o.appDataDir || isWin) env.APPDATA = o.appDataDir || path.join(home, 'AppData', 'Roaming');
    if (o.localAppDataDir || isWin) {
      env.LOCALAPPDATA = o.localAppDataDir || path.join(home, 'AppData', 'Local');
    }
  }
  if (o.pathEnv !== undefined) {
    drop(['PATH']);
    env.PATH = typeof o.pathEnv === 'string' ? o.pathEnv : '';
  }
  return env;
}

/**
 * `loadConfig`/`saveConfig` select the config file with `configDir` only. Reject `homeDir`
 * on its own so a caller that expects home isolation never reads or writes the host config.
 *
 * @param {Record<string, any>} o
 * @param {string} fnName
 * @returns {{ configDir?: string }}
 */
function resolveConfigDirOption(o, fnName) {
  if (o.configDir !== undefined && (typeof o.configDir !== 'string' || !o.configDir.trim())) {
    throw new ApiOperationError('INVALID_OPTIONS', 'Option "configDir" must be a non-empty string.');
  }
  if (o.homeDir !== undefined && o.configDir === undefined) {
    throw new ApiOperationError(
      'INVALID_OPTIONS',
      `Option "homeDir" does not isolate ${fnName}(); pass "configDir" to select the config directory.`
    );
  }
  return o.configDir !== undefined ? { configDir: o.configDir } : {};
}

/**
 * Check the directory overrides of a backup operation. A supplied `backupDir`, `configDir`, or
 * `homeDir` must be a non-empty string: a blank value must never fall back to the host store.
 * `homeDir` moves neither the backup store nor the config root, so it needs an explicit store, and
 * a restore (which may write under the config root) needs an explicit `configDir`.
 *
 * @param {Record<string, any>} o
 * @param {string} fnName
 * @param {{ homeNeedsConfigDir?: boolean }} [rules]
 */
function assertBackupScope(o, fnName, rules = {}) {
  for (const key of ['backupDir', 'configDir', 'homeDir']) {
    if (o[key] !== undefined && (typeof o[key] !== 'string' || !o[key].trim())) {
      throw new ApiOperationError('INVALID_OPTIONS', `Option "${key}" must be a non-empty string when provided.`);
    }
  }
  if (o.homeDir === undefined) return;
  if (rules.homeNeedsConfigDir === true && o.configDir === undefined) {
    throw new ApiOperationError(
      'INVALID_OPTIONS',
      `Option "homeDir" does not isolate ${fnName}(); pass "configDir" to select the config directory and the backup store.`
    );
  }
  if (o.backupDir === undefined && o.configDir === undefined) {
    throw new ApiOperationError(
      'INVALID_OPTIONS',
      `Option "homeDir" does not isolate the ${fnName}() store; pass "backupDir" or "configDir".`
    );
  }
}

/**
 * Project raw Doctor diagnostics into a deterministic, JSON-serializable payload matching `hm doctor --json`.
 *
 * @param {any} diagnostics
 * @param {(item: any) => string} getItemFixTier
 */
function projectDoctorDiagnostics(diagnostics, getItemFixTier, resolveGuidance = null) {
  const items = (diagnostics.items || []).map((item) => {
    const harnessObj = item.harness && typeof item.harness === 'object' ? item.harness : null;
    const harnessStr = typeof item.harness === 'string' ? item.harness : null;
    const guidance = resolveGuidance ? resolveGuidance(item) : (item.guidance ?? null);
    return {
      key: item.key ?? null,
      kind: item.kind ?? null,
      fixTier: item.fixTier || getItemFixTier(item),
      severity: item.severity ?? null,
      title: item.title ?? null,
      subtitle: item.subtitle ?? null,
      detail: item.detail ?? null,
      guidance,
      harnessId: harnessObj?.id || item.harnessId || harnessStr || null,
      harnessName: harnessObj?.name || null,
      path: item.path || null,
      sizeBytes: item.sizeBytes ?? null,
      ...(Array.isArray(item.cleanupCommands)
        ? { cleanupCommands: item.cleanupCommands.map((cmd) => ({ role: cmd.role ?? null, installType: cmd.installType ?? null, path: cmd.path ?? null, command: cmd.command ?? null, note: cmd.note ?? null })) }
        : {}),
      ...(item.cloudProvider ? { cloudProvider: item.cloudProvider } : {}),
    };
  });

  const projectHmInstallEntry = (entry) =>
    entry
      ? {
          execPath: entry.execPath ?? null,
          binDir: entry.binDir ?? null,
          entryPath: entry.entryPath ?? null,
          installDir: entry.installDir ?? null,
          installType: entry.installType ?? 'manual',
          shimKind: entry.shimKind ?? null,
          version: entry.version ?? null,
          stale: Boolean(entry.stale),
          commands: Array.isArray(entry.commands) ? [...entry.commands] : [],
          shims: Array.isArray(entry.shims) ? [...entry.shims] : [],
        }
      : null;

  const hmInstall = {
    active: projectHmInstallEntry(diagnostics.hmInstall?.active),
    shadowed: (diagnostics.hmInstall?.shadowed || []).map(projectHmInstallEntry),
    isShadowed: Boolean(diagnostics.hmInstall?.isShadowed),
    cleanupCommands: (diagnostics.hmInstall?.cleanupCommands || []).map((cmd) => ({
      role: cmd.role ?? null,
      installType: cmd.installType ?? null,
      path: cmd.path ?? null,
      command: cmd.command ?? null,
      note: cmd.note ?? null,
    })),
    cloudSync: diagnostics.hmInstall?.cloudSync
      ? {
          provider: diagnostics.hmInstall.cloudSync.provider ?? null,
          matchedSegment: diagnostics.hmInstall.cloudSync.matchedSegment ?? null,
          path: diagnostics.hmInstall.cloudSync.path ?? null,
        }
      : null,
  };

  const authPresence = {
    harnesses: (diagnostics.authPresence?.harnesses || []).map((ah) => ({
      id: ah.id ?? null,
      name: ah.name ?? null,
      present: Boolean(ah.present),
      status: ah.status || (ah.present ? 'present' : 'missing'),
      hasAuthFile: Boolean(ah.hasAuthFile),
      hasEnvKey: Boolean(ah.hasEnvKey),
      expectedEnvVars: Array.isArray(ah.expectedEnvVars) ? [...ah.expectedEnvVars] : [],
      sources: Array.isArray(ah.sources) ? [...ah.sources] : [],
    })),
    envVars: (diagnostics.authPresence?.envVars || []).map((ev) => ({
      name: ev.name ?? null,
      harnessId: ev.harnessId ?? null,
      label: ev.label ?? null,
      present: Boolean(ev.present),
      status: ev.status || (ev.present ? 'present' : 'missing'),
    })),
    conflicts: (diagnostics.authPresence?.conflicts || []).map((cf) => ({
      harnessId: cf.harnessId ?? null,
      envVar: cf.envVar ?? null,
    })),
    overrides: (diagnostics.authPresence?.overrides || []).map((ov) => ({
      name: ov.name ?? null,
      kind: ov.kind ?? null,
      harnessId: ov.harnessId ?? null,
      label: ov.label ?? null,
      active: Boolean(ov.active),
      target: ov.target ?? null,
    })),
    items: (diagnostics.authPresence?.items || []).map((it) => ({
      harnessId: it.auth?.id || it.harness?.id || it.harnessId || null,
      harnessName: it.auth?.name || it.harness?.name || it.harnessName || null,
      hasAuthFile: Boolean(it.auth?.hasAuthFile ?? it.hasAuthFile),
      envVarsPresent: Array.isArray(it.auth?.sources)
        ? it.auth.sources.filter((s) => s !== 'auth file')
        : Array.isArray(it.envVarsPresent)
          ? [...it.envVarsPresent]
          : [],
      authenticated: Boolean(it.auth?.present ?? it.authenticated),
    })),
  };

  const nativeDoctorTargets = (diagnostics.nativeDoctorTargets || []).map((t) => ({
    id: t.id ?? null,
    name: t.name ?? null,
    command: t.doctorAction?.label || null,
  }));

  const liveProbes = diagnostics.liveProbes?.enabled
    ? {
        enabled: true,
        allowWorkspaceMcp: Boolean(diagnostics.liveProbes.allowWorkspaceMcp),
        mcpServers: diagnostics.liveProbes.mcpServers || [],
        auth: diagnostics.liveProbes.auth || [],
        summary: diagnostics.liveProbes.summary || null,
      }
    : undefined;

  return {
    summary: diagnostics.summary,
    items,
    configSyntax: diagnostics.configSyntax,
    pathHygiene: diagnostics.pathHygiene,
    hmInstall,
    toolchains: diagnostics.toolchains,
    authPresence,
    nativeDoctorTargets,
    ...(liveProbes ? { liveProbes } : {}),
  };
}

/**
 * Scan installed AI coding harnesses, artifacts, optional companion desktop apps,
 * utilities, and ecosystem summary counts.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   fresh?: boolean,
 *   includeDesktop?: boolean,
 *   includeUtilities?: boolean,
 *   includeEcosystem?: boolean,
 *   includeVersions?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   cwd?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   localAppDataDir?: string,
 *   pathEnv?: string,
 *   discoveryRoots?: Record<string, any>,
 *   disableHostDiscoveryRoots?: boolean,
 *   skipCacheWrite?: boolean,
 *   config?: import('./types.js').HmConfig,
 *   fetchJson?: Function,
 *   fetchFn?: Function,
 *   registry?: Record<string, any>,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   harnesses: import('./types.js').HarnessItem[],
 *   artifacts: Array<Record<string, any>>,
 *   desktopApps: import('./types.js').DesktopApp[],
 *   utilities: Array<Record<string, any>>,
 *   skills: Array<{ name: string, installedVersion: string | null, source: string | null, commit?: string, sourceType?: string, updatedAt?: string }>,
 *   ecosystemSummary: { mcps: number, skills: number, lsps: number, hooks: number },
 * }>>}
 */
export async function scanStatus(opts = {}) {
  return withApiOperation(opts, async ({ signal, timeoutMs, opts: o, abort }) => {
    const [
      { loadConfigReadOnly },
      { scanHostHarnesses },
      { scanDesktopApps, attachDesktopApps },
      { getInstalledUtilitiesAsync, checkUtilityLatestVersions },
      { scanEcosystemAsync },
      { checkLatestVersions },
      netMod,
      { toSkillStatusRecord },
    ] = await Promise.all([
      loadInternalModule('config'),
      loadInternalModule('scanner'),
      loadInternalModule('desktop'),
      loadInternalModule('utilities'),
      loadInternalModule('ecosystem'),
      loadInternalModule('versions'),
      loadInternalModule('net'),
      loadInternalModule('skills'),
    ]);
    assertNotAborted(signal);

    const cfg = o.config && isPlainObject(o.config)
      ? o.config
      : loadConfigReadOnly(o.configDir ? { configDir: o.configDir } : {});
    const fresh = Boolean(o.fresh);
    const includeDesktop = o.includeDesktop !== undefined ? Boolean(o.includeDesktop) : Boolean(cfg.detectDesktopApps);
    const includeUtilities = o.includeUtilities !== false;
    const includeEcosystem = o.includeEcosystem !== false;
    const includeVersions = o.includeVersions !== false;
    const skipCacheWrite = o.skipCacheWrite !== undefined ? Boolean(o.skipCacheWrite) : true;
    const privacyNetOpts = resolveApiPrivacyNetOpts(cfg, o, netMod);
    const scopedProbeEnv = buildScopedProbeEnv(o) || (o.env && typeof o.env === 'object' ? o.env : undefined);
    const probeOfflineOpts = {
      ...(typeof privacyNetOpts.offline === 'boolean' ? { offline: privacyNetOpts.offline } : {}),
      ...(privacyNetOpts.configOffline !== undefined ? { configOffline: privacyNetOpts.configOffline } : {}),
      ...(scopedProbeEnv ? { env: scopedProbeEnv } : {}),
    };
    // One registry for the utilities scan and the ecosystem/LSP scan.
    const registry = includeUtilities || includeEcosystem ? await resolveSelectedRegistry(o, cfg) : null;

    const hostBranch = scanHostHarnesses({
      signal,
      config: cfg,
      skipCacheWrite,
      ...probeOfflineOpts,
      ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
      ...(o.discoveryRoots ? { discoveryRoots: o.discoveryRoots } : {}),
      ...(o.disableHostDiscoveryRoots ? { disableHostDiscoveryRoots: true } : {}),
      ...selectedPathDirs(o),
      ...(Array.isArray(o.knownBinDirs) ? { knownBinDirs: o.knownBinDirs } : {}),
      ...(Array.isArray(o.artifactDirs) ? { artifactDirs: o.artifactDirs } : {}),
    }).then(async (res) => {
      assertNotAborted(signal);
      if (includeVersions) {
        await checkLatestVersions(res.harnesses, {
          force: fresh,
          includeStars: false,
          signal,
          ...(timeoutMs !== null ? { timeoutMs } : {}),
          skipCacheWrite,
          ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
          ...(typeof o.fetchJson === 'function' ? { fetchJson: o.fetchJson } : {}),
          ...(typeof o.fetchFn === 'function' ? { fetchFn: o.fetchFn } : {}),
          ...(o.env ? { env: o.env } : {}),
          ...privacyNetOpts,
        });
      }
      return res;
    });

    const desktopBranch = includeDesktop
      ? scanDesktopApps({
          signal,
          ...(o.homeDir ? { home: o.homeDir } : {}),
          ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
        })
      : Promise.resolve(null);

    const utilitiesBranch = includeUtilities
      ? getInstalledUtilitiesAsync({
          probeVersions: true,
          signal,
          skipCacheWrite,
          registry,
          ...probeOfflineOpts,
          ...(o.cwd ? { cwd: o.cwd } : {}),
          ...(o.homeDir ? { homeDir: o.homeDir } : {}),
          ...(o.appDataDir ? { appDataDir: o.appDataDir } : {}),
          ...(o.localAppDataDir ? { localAppDataDir: o.localAppDataDir } : {}),
          ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
          ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
        }).then(async (utils) => {
          assertNotAborted(signal);
          if (includeVersions) {
            await checkUtilityLatestVersions(utils, {
              force: fresh,
              cacheOnly: !fresh,
              signal,
              skipCacheWrite,
              ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
              ...(typeof o.fetchJson === 'function' ? { fetchJson: o.fetchJson } : {}),
              ...(typeof o.fetchFn === 'function' ? { fetchFn: o.fetchFn } : {}),
              ...(o.env ? { env: o.env } : {}),
              ...privacyNetOpts,
            });
          }
          return utils;
        })
      : Promise.resolve([]);

    const ecosystemBranch = includeEcosystem
      ? scanEcosystemAsync({
          signal,
          ...probeOfflineOpts,
          ...(timeoutMs !== null ? { timeoutMs } : {}),
          ...(o.cwd ? { cwd: o.cwd } : {}),
          ...(o.homeDir ? { homeDir: o.homeDir } : {}),
          ...(o.appDataDir ? { appDataDir: o.appDataDir } : {}),
          ...(o.localAppDataDir ? { localAppDataDir: o.localAppDataDir } : {}),
          ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
          ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
          registry,
          skipCacheWrite,
        })
      : Promise.resolve({ mcpGroups: [], mcpServers: [], skills: [], lsps: [], hooks: [] });

    const branches = [hostBranch, desktopBranch, utilitiesBranch, ecosystemBranch];
    let settled;
    try {
      settled = await Promise.all(branches);
    } catch (err) {
      // One branch failed: cancel the sibling scans and let them wind down before reporting.
      abort(err);
      await Promise.allSettled(branches);
      throw err;
    }
    const [hostRes, desktopInfo, utilities, ecosystem] = settled;
    assertNotAborted(signal);

    const { harnesses, artifacts } = hostRes;
    if (desktopInfo) {
      attachDesktopApps(harnesses, desktopInfo);
    }

    // Copy nested data (for example `commands`) so a caller cannot mutate the built-in catalog.
    return {
      harnesses: cloneSnapshot(harnesses),
      artifacts: cloneSnapshot(artifacts),
      desktopApps: cloneSnapshot(desktopInfo?.installed || []),
      utilities: cloneSnapshot(utilities),
      skills: (ecosystem.skills || []).map(toSkillStatusRecord),
      ecosystemSummary: {
        mcps: ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0,
        skills: ecosystem.skills?.length || 0,
        lsps: ecosystem.lsps?.length || 0,
        hooks: ecosystem.hooks?.length || 0,
      },
    };
  });
}

/**
 * Scan local AI coding ecosystem: configs/auth presence, MCP servers & sync matrix,
 * agent skills, LSP servers, rules/instructions, and hooks/plugins.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   cwd?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   localAppDataDir?: string,
 *   pathEnv?: string,
 *   cacheDir?: string,
 *   installedHarnesses?: import('./types.js').HarnessItem[],
 *   registry?: Record<string, any>,
 *   configDir?: string,
 *   config?: import('./types.js').HmConfig,
 *   probeLspVersions?: boolean,
 *   skipCacheWrite?: boolean,
 *   useWorker?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<import('./types.js').EcosystemResult>>}
 */
export async function scanEcosystem(opts = {}) {
  return withApiOperation(opts, async ({ signal, timeoutMs, opts: o }) => {
    const [
      {
        scanEcosystem: scanEcoSync,
        scanEcosystemAsync,
        probeLspVersionsAsync,
      },
      { loadConfigReadOnly },
      netMod,
    ] = await Promise.all([
      loadInternalModule('ecosystem'),
      loadInternalModule('config'),
      loadInternalModule('net'),
    ]);
    assertNotAborted(signal);

    const cfg = readSelectedConfig(o, loadConfigReadOnly);
    const privacyNetOpts = resolveApiPrivacyNetOpts(cfg, o, netMod);
    const scopedProbeEnv = buildScopedProbeEnv(o) || (o.env && typeof o.env === 'object' ? o.env : undefined);
    const probeOfflineOpts = {
      ...(typeof privacyNetOpts.offline === 'boolean' ? { offline: privacyNetOpts.offline } : {}),
      ...(privacyNetOpts.configOffline !== undefined ? { configOffline: privacyNetOpts.configOffline } : {}),
      ...(scopedProbeEnv ? { env: scopedProbeEnv } : {}),
    };
    const registry = await resolveSelectedRegistry(o, cfg);
    const scanOpts = {
      signal,
      ...probeOfflineOpts,
      ...(timeoutMs !== null ? { timeoutMs } : {}),
      ...(o.cwd ? { cwd: o.cwd } : {}),
      ...(o.homeDir ? { homeDir: o.homeDir } : {}),
      ...(o.appDataDir ? { appDataDir: o.appDataDir } : {}),
      ...(o.localAppDataDir ? { localAppDataDir: o.localAppDataDir } : {}),
      ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
      ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
      ...(Array.isArray(o.installedHarnesses) ? { installedHarnesses: o.installedHarnesses } : {}),
      registry,
      skipCacheWrite: o.skipCacheWrite !== undefined ? Boolean(o.skipCacheWrite) : true,
    };

    const eco = o.useWorker === false ? scanEcoSync(scanOpts) : await scanEcosystemAsync(scanOpts);
    assertNotAborted(signal);

    if (o.probeLspVersions === true && Array.isArray(eco.lsps) && eco.lsps.length > 0) {
      await probeLspVersionsAsync(eco.lsps, {
        signal,
        ...probeOfflineOpts,
        skipCacheWrite: scanOpts.skipCacheWrite,
        ...(o.cwd ? { cwd: o.cwd } : {}),
        ...(o.homeDir ? { homeDir: o.homeDir } : {}),
        ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
        ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
      });
      assertNotAborted(signal);
    }

    return eco;
  });
}

/**
 * Run Harness Doctor diagnostics (`mode: 'host'` default, or fast repo-only `mode: 'project'`).
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   mode?: 'host' | 'project',
 *   project?: boolean,
 *   cwd?: string,
 *   failOn?: 'error' | 'warn',
 *   configDir?: string,
 *   cacheDir?: string,
 *   homeDir?: string,
 *   appDataDir?: string,
 *   localAppDataDir?: string,
 *   pathEnv?: string,
 *   includeDesktop?: boolean,
 *   includeLive?: boolean,
 *   allowWorkspaceMcp?: boolean,
 *   skipDiskFootprints?: boolean,
 *   harnesses?: import('./types.js').HarnessItem[],
 *   artifacts?: Array<Record<string, any>>,
 *   ecosystem?: import('./types.js').EcosystemResult,
 *   discoveryRoots?: Record<string, any>,
 *   disableHostDiscoveryRoots?: boolean,
 *   pathDirs?: string[],
 *   config?: import('./types.js').HmConfig,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<Record<string, any>>>}
 */
export async function runDoctor(opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    if (o.allowWorkspaceMcp !== undefined && typeof o.allowWorkspaceMcp !== 'boolean') {
      throw new ApiOperationError('INVALID_OPTIONS', 'Option "allowWorkspaceMcp" must be a boolean.');
    }
    // Both modes: only an omitted `cwd` selects the current directory.
    if (o.cwd !== undefined && (typeof o.cwd !== 'string' || !o.cwd.trim())) {
      throw new ApiOperationError('INVALID_OPTIONS', 'Option "cwd" must be a non-empty string when provided.');
    }
    const isProject = o.mode === 'project' || o.project === true;
    if (isProject) {
      const { runProjectDoctorAudit, formatProjectAuditJson } = await loadInternalModule('projectAudit');
      assertNotAborted(signal);
      const audit = await runProjectDoctorAudit({
        cwd: o.cwd === undefined ? process.cwd() : o.cwd,
        format: 'json',
        ci: Boolean(o.ci),
        failOn: o.failOn === 'warn' ? 'warn' : 'error',
        signal,
      });
      assertNotAborted(signal);
      const projected = JSON.parse(formatProjectAuditJson(audit));
      delete projected.schemaVersion;
      return projected;
    }

    const [
      { loadConfigReadOnly },
      { scanHostHarnesses },
      { scanDesktopApps },
      { attachDiskFootprintsAsync, buildDataDirMap },
      { scanEcosystemAsync },
      { attachLiveProbeResults },
      { resolveDoctorItemGuidance },
      { getItemFixTier },
      { runDoctorDiagnosticsAsync },
      netMod,
    ] = await Promise.all([
      loadInternalModule('config'),
      loadInternalModule('scanner'),
      loadInternalModule('desktop'),
      loadInternalModule('sessions'),
      loadInternalModule('ecosystem'),
      loadInternalModule('doctor'),
      loadInternalModule('doctorGuidance'),
      loadInternalModule('doctorFixers'),
      loadInternalModule('doctorWorker'),
      loadInternalModule('net'),
    ]);
    assertNotAborted(signal);

    const cfg = readSelectedConfig(o, loadConfigReadOnly);
    const livePrivacyOpts = resolveApiPrivacyNetOpts(cfg, o, netMod);
    const scopedDoctorProbeEnv = buildScopedProbeEnv(o) || (o.env && typeof o.env === 'object' ? o.env : undefined);
    const probeOfflineOpts = {
      ...(typeof livePrivacyOpts.offline === 'boolean' ? { offline: livePrivacyOpts.offline } : {}),
      ...(livePrivacyOpts.configOffline !== undefined ? { configOffline: livePrivacyOpts.configOffline } : {}),
      ...(scopedDoctorProbeEnv ? { env: scopedDoctorProbeEnv } : {}),
    };
    const detectDesktopApps = o.includeDesktop !== undefined ? Boolean(o.includeDesktop) : Boolean(cfg.detectDesktopApps);

    // Copy caller harnesses: the footprint scan writes `dataBytes`/`cacheBytes` onto each item.
    let harnesses = Array.isArray(o.harnesses)
      ? o.harnesses.map((h) => (h && typeof h === 'object' ? { ...h } : h))
      : null;
    let artifacts = Array.isArray(o.artifacts) ? o.artifacts : null;
    if (!harnesses || !artifacts) {
      const scanned = await scanHostHarnesses({
        signal,
        config: cfg,
        skipCacheWrite: true,
        ...probeOfflineOpts,
        ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
        ...(o.discoveryRoots ? { discoveryRoots: o.discoveryRoots } : {}),
        ...(o.disableHostDiscoveryRoots ? { disableHostDiscoveryRoots: true } : {}),
        ...selectedPathDirs(o),
      });
      assertNotAborted(signal);
      harnesses = harnesses || scanned.harnesses;
      artifacts = artifacts || scanned.artifacts;
    }

    let desktopInfo = null;
    if (detectDesktopApps) {
      desktopInfo = await scanDesktopApps({
        signal,
        ...(o.homeDir ? { home: o.homeDir } : {}),
        ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
      });
      assertNotAborted(signal);
    }

    if (!o.skipDiskFootprints) {
      // Footprint directories follow the selected home, never the host home.
      await attachDiskFootprintsAsync(harnesses, {
        signal,
        ...(o.homeDir || o.localAppDataDir
          ? {
              dataDirMap: buildDataDirMap({
                ...(o.homeDir ? { homeDir: o.homeDir } : {}),
                ...(o.localAppDataDir ? { localAppDataDir: o.localAppDataDir } : {}),
              }),
            }
          : {}),
      });
      assertNotAborted(signal);
    }

    // One set of caller directories for the ecosystem scan, the diagnostics, and the live probes.
    const dirOpts = {
      cwd: o.cwd || process.cwd(),
      ...(o.homeDir ? { homeDir: o.homeDir } : {}),
      ...(o.appDataDir ? { appDataDir: o.appDataDir } : {}),
      ...(o.localAppDataDir ? { localAppDataDir: o.localAppDataDir } : {}),
    };

    const ecosystem = o.ecosystem && isPlainObject(o.ecosystem)
      ? o.ecosystem
      : await scanEcosystemAsync({
          signal,
          installedHarnesses: harnesses,
          skipCacheWrite: true,
          ...probeOfflineOpts,
          registry: await resolveSelectedRegistry(o, cfg),
          ...dirOpts,
          ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
          ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
        });
    assertNotAborted(signal);

    // Worker-backed so a slow host scan stays interruptible by `signal` and `timeoutMs`.
    const diagnostics = await runDoctorDiagnosticsAsync({
      signal,
      harnesses,
      artifacts,
      ecosystem,
      desktopInfo, detectDesktopApps,
      keepLatestOldBackup: cfg.keepLatestOldBackup !== false,
      ...dirOpts,
      ...(o.pathEnv !== undefined ? { pathEnv: o.pathEnv } : {}),
    });
    assertNotAborted(signal);
    if (!diagnostics) {
      throw new ApiOperationError('INTERNAL_ERROR', 'Doctor diagnostics returned no result.');
    }

    if (o.includeLive === true) {
      assertNotAborted(signal);
      const { runDoctorLiveProbes } = await loadInternalModule('liveProbes');
      // Scope the probe environment so ambient credential directories outside `homeDir` stay out.
      // (`livePrivacyOpts` was resolved from the caller's environment before scoping.)
      const probeEnv = buildScopedProbeEnv(o);
      const effectiveLiveEnv = probeEnv || (o.env && typeof o.env === 'object' ? o.env : undefined);
      const liveProbes = await runDoctorLiveProbes({
        harnesses,
        ecosystem,
        ...dirOpts,
        ...(effectiveLiveEnv ? { env: effectiveLiveEnv } : {}),
        ...(probeEnv ? { xdgDataHome: probeEnv.XDG_DATA_HOME } : {}),
        ...(typeof livePrivacyOpts.offline === 'boolean' ? { offline: livePrivacyOpts.offline } : {}),
        ...(livePrivacyOpts.configOffline !== undefined
          ? { configOffline: livePrivacyOpts.configOffline }
          : {}),
        allowWorkspaceMcp: o.allowWorkspaceMcp === true,
        signal,
      });
      assertNotAborted(signal);
      attachLiveProbeResults(diagnostics, liveProbes);
    }

    return projectDoctorDiagnostics(diagnostics, getItemFixTier, (it) => { const g = resolveDoctorItemGuidance(it); return g ? { ...g } : null; });
  });
}

/**
 * List entries from the Discover catalog with optional kind, skill-category, trending, and limit filters.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   kind?: string,
 *   category?: string | null,
 *   onlyNew?: boolean,
 *   trending?: boolean,
 *   limit?: number,
 *   includeInstalled?: boolean,
 *   includeUnsupportedPlatforms?: boolean,
 *   harnesses?: import('./types.js').HarnessItem[],
 *   desktopInfo?: import('./types.js').DesktopScanResult | null,
 *   ecosystem?: import('./types.js').EcosystemResult | null,
 *   registry?: Record<string, any> | null,
 *   useBundledOnly?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   config?: import('./types.js').HmConfig,
 *   platform?: string,
 *   isWsl?: boolean,
 *   cwd?: string,
 *   repoFiles?: readonly string[],
 *   hostProbes?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   items: Array<Record<string, any>>,
 *   total: number,
 *   filter: { kind: string, category: string | null, limit: number, onlyNew: boolean, trending: boolean },
 * }>>}
 */
export async function listDiscoverCatalog(opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    const [
      {
        buildDiscoverCatalog, applyDiscoverCategoryLimit, applyDiscoverLens,
        detectWorkspaceRepoSignals, normalizeSubCategory, resolveSubCategoryKind, filterDiscoverBySubCategory,
      },
      { getActiveRegistry, loadBundledRegistry, DEFAULT_REGISTRY_URL },
      { loadConfigReadOnly },
      { getEffectiveCatalog },
    ] = await Promise.all([
      loadInternalModule('discover'),
      loadInternalModule('registry'),
      loadInternalModule('config'),
      loadInternalModule('catalog'),
    ]);
    assertNotAborted(signal);

    const aliasMap = {
      all: 'all', essential: 'essential', essentials: 'essential', 'for-you': 'for-you', foryou: 'for-you', recommended: 'for-you',
      new: 'new', newest: 'new', cli: 'cli', tui: 'cli', app: 'app', apps: 'app', desktop: 'app',
      util: 'utility', utils: 'utility', utility: 'utility', utilities: 'utility',
      mcp: 'mcp', mcps: 'mcp', skill: 'skill', skills: 'skill', lsp: 'lsp', lsps: 'lsp',
    };

    const rawKind = typeof o.kind === 'string' && o.kind.trim() ? o.kind.trim().toLowerCase() : 'all';
    const normKind = Object.hasOwn(aliasMap, rawKind) ? aliasMap[rawKind] : null;
    if (!normKind) {
      throw new ApiOperationError('INVALID_ARGUMENT', `Unknown discover kind "${rawKind}".`);
    }

    /** @type {string | null} */
    let subCategory = null;
    if (o.category !== undefined && o.category !== null && String(o.category).trim() !== '') {
      const scopedKind = normKind !== 'all' && normKind !== 'new' ? normKind : null;
      const normalized = normalizeSubCategory(String(o.category), scopedKind);
      if (!normalized) {
        throw new ApiOperationError('INVALID_ARGUMENT', `Unknown discover category "${String(o.category)}".`);
      }
      subCategory = normalized;
    }

    let limit = 0;
    if (o.limit !== undefined && o.limit !== null) {
      if (typeof o.limit !== 'number' || !Number.isInteger(o.limit) || o.limit < 0) {
        throw new ApiOperationError('INVALID_OPTIONS', 'Option "limit" must be a non-negative integer (0 = unlimited).');
      }
      limit = o.limit;
    }

    const effectiveKind = subCategory && subCategory !== 'all' && normKind === 'all' ? resolveSubCategoryKind(subCategory) || normKind : normKind;
    let registry = o.registry;
    if (!registry && o.useBundledOnly) {
      registry = loadBundledRegistry();
    } else if (!registry) {
      // Read the selected config without migration or writes, and scope the registry cache to `cacheDir`.
      const cfg = o.config && isPlainObject(o.config)
        ? o.config
        : loadConfigReadOnly(o.configDir ? { configDir: o.configDir } : {});
      registry = getActiveRegistry({
        registryUrl: cfg.registryUrl || DEFAULT_REGISTRY_URL,
        ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
        readOnly: o.skipCacheWrite !== false,
      });
    }
    // Without scanned `harnesses`, the built-in catalog still supplies the harness entries (the
    // registry only supplements it). An explicit list, also an empty one, is used as it is.
    const harnesses = Array.isArray(o.harnesses) ? o.harnesses : cloneSnapshot(getEffectiveCatalog());
    const desktopInfo = o.desktopInfo || { apps: [], installed: [], appxAvailable: false };
    const ecosystem = o.ecosystem || null;

    const builtItems = buildDiscoverCatalog(
      { harnesses, desktopInfo, ecosystem },
      {
        registry,
        harnessesScanned: Array.isArray(o.harnesses),
        includeInstalledHarnesses: Boolean(o.includeInstalled),
        includeInstalledApps: Boolean(o.includeInstalled),
        includeUnsupportedPlatforms: Boolean(o.includeUnsupportedPlatforms),
        ...(typeof o.platform === 'string' ? { platform: o.platform } : {}),
        ...(typeof o.isWsl === 'boolean' ? { isWsl: o.isWsl } : {}),
        ...(typeof o.hostProbes === 'boolean' ? { hostProbes: o.hostProbes } : {}),
      }
    );

    // `includeInstalled` applies to every kind (MCPs, skills, utilities, LSPs too), before any limit.
    const isFeedLens = effectiveKind === 'essential' || effectiveKind === 'for-you';
    const fullItems = o.includeInstalled === true || effectiveKind === 'essential' ? builtItems : builtItems.filter((it) => !it.alreadyInstalled);

    let filtered;
    if (isFeedLens) {
      const repoSnapshot = detectWorkspaceRepoSignals(typeof o.cwd === 'string' ? o.cwd : null, {
        ...(Array.isArray(o.repoFiles) ? { repoFiles: o.repoFiles } : {}),
        hostProbes: typeof o.hostProbes === 'boolean' ? o.hostProbes : typeof o.cwd === 'string' || Array.isArray(o.repoFiles),
      });
      filtered = applyDiscoverLens(fullItems, effectiveKind, { harnesses, desktopInfo, allItems: builtItems, repoSnapshot });
    } else {
      filtered =
        effectiveKind === 'all'
          ? fullItems
          : effectiveKind === 'new'
            ? fullItems.filter((it) => it.isNew).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''))
            : effectiveKind === 'cli'
              ? fullItems.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui')
              : fullItems.filter((it) => it.discoverKind === effectiveKind);
    }

    if (subCategory && subCategory !== 'all') {
      const filterKind = effectiveKind !== 'all' && effectiveKind !== 'new' ? effectiveKind : null;
      filtered = filterDiscoverBySubCategory(filtered, subCategory, filterKind);
    }

    const onlyNew = Boolean(o.onlyNew);
    if (onlyNew) {
      filtered = filtered.filter((it) => (it.isNew || it.isTrending) && !it.archived);
    }

    const trending = Boolean(o.trending);
    if (trending) {
      const momentum = (it) => (Number(it?.starDelta7d) || 0) * 4 + (Number(it?.starDelta30d) || 0);
      filtered = [...filtered].sort(
        (a, b) =>
          (a.archived ? 1 : 0) - (b.archived ? 1 : 0) ||
          momentum(b) - momentum(a) ||
          (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) ||
          (b.stars || 0) - (a.stars || 0) ||
          (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
          String(a.name || '').localeCompare(String(b.name || ''))
      );
    }

    const items = applyDiscoverCategoryLimit(filtered, limit);
    assertNotAborted(signal);

    return {
      items,
      total: items.length,
      filter: {
        kind: effectiveKind,
        category: subCategory,
        limit,
        onlyNew,
        trending,
      },
    };
  });
}

/**
 * Check latest upstream versions (and optional GitHub stars) for scanned or provided harnesses.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   harnesses?: import('./types.js').HarnessItem[],
 *   force?: boolean,
 *   includeStars?: boolean,
 *   skipCacheWrite?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   discoveryRoots?: Record<string, any>,
 *   disableHostDiscoveryRoots?: boolean,
 *   fetchJson?: Function,
 *   fetchFn?: Function,
 *   env?: Record<string, string | undefined>,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   harnesses: import('./types.js').HarnessItem[],
 *   summary: {
 *     total: number,
 *     installed: number,
 *     outdated: number,
 *     upToDate: number,
 *     ahead: number,
 *     managed: number,
 *     pinned: number,
 *     needsRepair: number,
 *     unknown: number,
 *   },
 * }>>}
 */
export async function checkVersions(opts = {}) {
  return withApiOperation(opts, async ({ signal, timeoutMs, opts: o, abort }) => {
    const [{ checkLatestVersions }, { scanHostHarnesses }, { loadConfigReadOnly }, netMod] = await Promise.all([
      loadInternalModule('versions'),
      loadInternalModule('scanner'),
      loadInternalModule('config'),
      loadInternalModule('net'),
    ]);
    assertNotAborted(signal);

    const cfg = o.config && isPlainObject(o.config)
      ? o.config
      : loadConfigReadOnly(o.configDir ? { configDir: o.configDir } : {});
    const privacyNetOpts = resolveApiPrivacyNetOpts(cfg, o, netMod);

    let targets;
    if (Array.isArray(o.harnesses)) {
      targets = o.harnesses.map((h) => ({ ...h }));
    } else {
      const scanned = await scanHostHarnesses({
        signal,
        config: cfg,
        skipCacheWrite: true,
        ...(typeof privacyNetOpts.offline === 'boolean' ? { offline: privacyNetOpts.offline } : {}),
        ...(privacyNetOpts.configOffline !== undefined ? { configOffline: privacyNetOpts.configOffline } : {}),
        ...(o.env ? { env: o.env } : {}),
        ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
        ...(o.discoveryRoots ? { discoveryRoots: o.discoveryRoots } : {}),
        ...(o.disableHostDiscoveryRoots ? { disableHostDiscoveryRoots: true } : {}),
      });
      assertNotAborted(signal);
      targets = scanned.harnesses;
    }

    // The first failed request aborts the operation so sibling requests stop promptly.
    /** @type {unknown} */
    let firstFetchError;
    let fetchFailed = false;
    const callerFetchJson = typeof o.fetchJson === 'function' ? o.fetchJson : null;
    /** @param {...any} args */
    const guardedFetchJson = async (...args) => {
      try {
        return await callerFetchJson?.(...args);
      } catch (err) {
        if (!fetchFailed && !signal.aborted) {
          fetchFailed = true;
          firstFetchError = err;
          abort(err);
        }
        throw err;
      }
    };

    try {
      await checkLatestVersions(targets, {
        force: Boolean(o.force),
        includeStars: Boolean(o.includeStars),
        signal,
        ...(timeoutMs !== null ? { timeoutMs } : {}),
        ...(o.cacheDir ? { cacheDir: o.cacheDir } : {}),
        // `skipCacheWrite: true` keeps the check read-only: no `version-cache.json` write.
        ...(o.skipCacheWrite === true ? { skipCacheWrite: true } : {}),
        ...(callerFetchJson ? { fetchJson: guardedFetchJson } : {}),
        ...(typeof o.fetchFn === 'function' ? { fetchFn: o.fetchFn } : {}),
        ...(o.env ? { env: o.env } : {}),
        ...privacyNetOpts,
      });
    } catch (err) {
      throw fetchFailed ? firstFetchError : err;
    }
    if (fetchFailed) throw firstFetchError;
    assertNotAborted(signal);

    const installed = targets.filter((h) => h.installed);
    /** @param {string} status */
    const count = (status) => installed.filter((h) => h.updateStatus === status).length;
    // Each installed harness lands in exactly one bucket; `unknown` takes the remainder.
    const outdated = count('outdated');
    const upToDate = count('up-to-date');
    const ahead = count('ahead');
    const managed = count('managed');
    const pinned = count('pinned');
    const needsRepair = count('needs-repair');
    const unknown = installed.length - outdated - upToDate - ahead - managed - pinned - needsRepair;

    return {
      // Deep copy: scanned records share nested arrays with the built-in catalog.
      harnesses: cloneSnapshot(targets),
      summary: {
        total: targets.length,
        installed: installed.length,
        outdated,
        upToDate,
        ahead,
        managed,
        pinned,
        needsRepair,
        unknown,
      },
    };
  });
}

/**
 * Snapshot live running AI coding harnesses, companion desktop apps, and WSL2 VM RAM usage.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   platform?: string,
 *   harnesses?: import('./types.js').HarnessItem[],
 *   desktopApps?: import('./types.js').DesktopApp[],
 *   rawProcesses?: Array<Record<string, any>>,
 *   configDir?: string,
 *   config?: import('./types.js').HmConfig,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   available: boolean,
 *   wslVm: { running: boolean, ramBytes: number },
 *   totalAiRamBytes: number,
 *   activeProcesses: Array<Record<string, any>>,
 * }>>}
 */
export async function listProcesses(opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    for (const key of ['harnesses', 'desktopApps']) {
      if (o[key] !== undefined && !Array.isArray(o[key])) {
        throw new ApiOperationError('INVALID_OPTIONS', `Option "${key}" must be an array when provided.`);
      }
    }
    const [{ scanRunningProcesses }, { getEffectiveCatalog }, { loadConfigReadOnly }] = await Promise.all([
      loadInternalModule('processes'),
      loadInternalModule('catalog'),
      loadInternalModule('config'),
    ]);
    assertNotAborted(signal);
    // An explicit list (also an empty one) is used as given. An omitted `harnesses` list
    // comes from the selected config, read without migration or writes.
    const harnesses = Array.isArray(o.harnesses)
      ? o.harnesses
      : getEffectiveCatalog(readSelectedConfig(o, loadConfigReadOnly).customHarnesses);
    const procInfo = await scanRunningProcesses({
      ...o,
      harnesses,
      honorEmptyLists: true,
      signal,
    });
    assertNotAborted(signal);
    return {
      available: Boolean(procInfo.available),
      wslVm: procInfo.wslVm || { running: false, ramBytes: 0 },
      totalAiRamBytes: Number(procInfo.totalAiRamBytes || 0),
      activeProcesses: Array.isArray(procInfo.activeProcesses) ? procInfo.activeProcesses : [],
    };
  });
}

/**
 * List content-addressable local backup snapshots in the backup store.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   storeDir: string,
 *   snapshots: Array<Record<string, any>>,
 *   totalBlobBytes: number,
 *   blobCount: number,
 *   scanErrors: Array<Record<string, any>>,
 * }>>}
 */
export async function listBackups(opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    assertBackupScope(o, 'listBackups');
    const { listBackupSnapshotsAsync } = await loadInternalModule('backup');
    assertNotAborted(signal);
    const res = await listBackupSnapshotsAsync({ ...o, signal });
    assertNotAborted(signal);
    throwIfInternalFailure(res, 'BACKUP_LIST_FAILED', 'Failed to list backup snapshots.');
    return {
      storeDir: res.storeDir,
      snapshots: res.snapshots || [],
      totalBlobBytes: Number(res.totalBlobBytes || 0),
      blobCount: Number(res.blobCount || 0),
      scanErrors: res.scanErrors || [],
    };
  });
}

/**
 * Create a new local content-addressable backup snapshot.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   trigger?: string,
 *   note?: string,
 *   paths?: string[],
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   snapshot: Record<string, any>,
 *   storeDir: string,
 *   deduplicatedCount: number,
 *   newBlobCount: number,
 *   totalRawBytes: number,
 *   retentionWarning?: string,
 * }>>}
 */
export async function createBackup(opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    assertBackupScope(o, 'createBackup');
    const { createBackupSnapshotAsync } = await loadInternalModule('backup');
    assertNotAborted(signal);
    const { paths, ...rest } = o;
    // Default discovery is for an omitted `paths` only; a supplied value must name real targets.
    if (
      paths !== undefined &&
      // `Array.from` turns the empty slots of a sparse array into `undefined`, so they fail too.
      (!Array.isArray(paths) || paths.length === 0 || Array.from(paths).some((p) => typeof p !== 'string' || !p.trim()))
    ) {
      throw new ApiOperationError('INVALID_OPTIONS', 'Option "paths" must be a non-empty array of non-empty strings.');
    }
    // Default discovery reads the config directory, which `homeDir` does not move.
    if (
      o.homeDir !== undefined &&
      !Array.isArray(paths) &&
      !Array.isArray(rest.targets) &&
      o.configDir === undefined
    ) {
      throw new ApiOperationError(
        'INVALID_OPTIONS',
        'Option "homeDir" does not isolate createBackup() discovery; pass "configDir" (or explicit "paths").'
      );
    }
    const res = await createBackupSnapshotAsync({
      ...rest,
      // Public `paths` is the internal `targets`; an explicit `targets` wins.
      ...(Array.isArray(paths) && !Array.isArray(rest.targets) ? { targets: paths } : {}),
      trigger: typeof o.trigger === 'string' && o.trigger.trim() ? o.trigger.trim() : 'manual',
      signal,
    });
    // No abort check here: an `ok` result means the manifest is published and must be reported.
    throwIfInternalFailure(res, 'BACKUP_CREATE_FAILED', 'Failed to create backup snapshot.');
    return {
      snapshot: res.snapshot,
      storeDir: res.storeDir,
      deduplicatedCount: Number(res.deduplicatedCount || 0),
      newBlobCount: Number(res.newBlobCount || 0),
      totalRawBytes: Number(res.totalRawBytes || 0),
      ...(res.retentionWarning ? { retentionWarning: res.retentionWarning } : {}),
    };
  }, { awaitRunnerOnCancel: true });
}

/**
 * Diff a backup snapshot against current files on disk.
 *
 * @param {string} backupId
 * @param {import('./types.js').ApiCallOptions & {
 *   targetPath?: string | null,
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   snapshotId: string,
 *   files: Array<Record<string, any>>,
 *   hasErrors: boolean,
 * }>>}
 */
export async function diffBackup(backupId, opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    if (typeof backupId !== 'string' || !backupId.trim()) {
      throw new ApiOperationError('INVALID_ARGUMENT', 'Argument "backupId" must be a non-empty string.');
    }
    assertBackupScope(o, 'diffBackup');
    const { diffBackupSnapshotAsync } = await loadInternalModule('backup');
    assertNotAborted(signal);
    const targetPath = o.targetPath !== undefined ? o.targetPath : undefined;
    const res = await diffBackupSnapshotAsync(backupId.trim(), targetPath, { ...o, signal });
    assertNotAborted(signal);
    throwIfInternalFailure(res, 'BACKUP_DIFF_FAILED', `Failed to diff backup snapshot "${backupId}".`);
    const files = Array.isArray(res.files) ? res.files : [];
    const hasErrors = files.some((f) => f.status === 'error');
    return {
      snapshotId: res.snapshotId || backupId.trim(),
      files,
      hasErrors,
    };
  });
}

/**
 * Restore files from a backup snapshot (supports `dryRun: true` preview mode).
 * A restore that fails partway returns `error.details: { restored, failedPath, preRestoreSnapshotId }`.
 *
 * @param {string} backupId
 * @param {import('./types.js').ApiCallOptions & {
 *   targetPath?: string | null,
 *   dryRun?: boolean,
 *   backupDir?: string,
 *   configDir?: string,
 *   homeDir?: string,
 *   extraAllowedRoots?: string[],
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   dryRun: boolean,
 *   snapshotId: string,
 *   preRestoreSnapshotId: string | null,
 *   restored: Array<Record<string, any>>,
 *   skipped: Array<Record<string, any>>,
 *   retentionWarning?: string,
 * }>>}
 */
export async function restoreBackup(backupId, opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    if (typeof backupId !== 'string' || !backupId.trim()) {
      throw new ApiOperationError('INVALID_ARGUMENT', 'Argument "backupId" must be a non-empty string.');
    }
    // The restore allow-list includes the config root: `homeDir` alone would leave the host one in.
    assertBackupScope(o, 'restoreBackup', { homeNeedsConfigDir: true });
    const { restoreBackupSnapshotAsync } = await loadInternalModule('backup');
    assertNotAborted(signal);
    const res = await restoreBackupSnapshotAsync(backupId.trim(), { ...o, signal });
    // Report a failure before the abort check so a partial restore keeps its recovery details.
    const partial =
      res && res.ok !== true && (Array.isArray(res.restored) || res.failedPath || res.preRestoreSnapshotId);
    throwIfInternalFailure(
      res,
      'BACKUP_RESTORE_FAILED',
      `Failed to restore backup snapshot "${backupId}".`,
      partial
        ? {
            restored: Array.isArray(res.restored) ? res.restored : [],
            failedPath: res.failedPath ?? null,
            preRestoreSnapshotId: res.preRestoreSnapshotId ?? null,
          }
        : undefined
    );
    // No abort check here: an `ok` result means the targets are overwritten and must be reported.
    return {
      dryRun: Boolean(res.dryRun),
      snapshotId: res.snapshotId || backupId.trim(),
      preRestoreSnapshotId: res.preRestoreSnapshotId ?? null,
      restored: Array.isArray(res.restored) ? res.restored : [],
      skipped: Array.isArray(res.skipped) ? res.skipped : [],
      ...(res.retentionWarning ? { retentionWarning: res.retentionWarning } : {}),
    };
    // A dry run commits nothing, so a cancel or timeout discards its plan like any read.
  }, { awaitRunnerOnCancel: (o) => !o.dryRun });
}

/**
 * Load normalized Harness Manager configuration (`config.json`).
 * Defaults to read-only loading (no legacy directory migration or filesystem writes).
 * `configDir` selects the config directory; `homeDir` without `configDir` returns `INVALID_OPTIONS`.
 *
 * @param {import('./types.js').ApiCallOptions & {
 *   configDir?: string,
 *   readOnly?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   path: string,
 *   config: import('./types.js').HmConfig,
 * }>>}
 */
export async function loadConfig(opts = {}) {
  return withApiOperation(opts, async ({ signal, opts: o }) => {
    const {
      loadConfig: loadCfg,
      loadConfigReadOnly,
      getConfigPath,
    } = await loadInternalModule('config');
    assertNotAborted(signal);
    const cfgOpts = resolveConfigDirOption(o, 'loadConfig');
    const config = o.readOnly === false ? loadCfg(cfgOpts) : loadConfigReadOnly(cfgOpts);
    return {
      path: getConfigPath(cfgOpts),
      config,
    };
  });
}

/**
 * Atomically persist a configuration patch (or full replacement when `opts.replace === true`).
 * `configDir` selects the config directory; `homeDir` without `configDir` returns `INVALID_OPTIONS`
 * and writes nothing.
 *
 * @param {Record<string, unknown>} config
 * @param {import('./types.js').ApiCallOptions & {
 *   configDir?: string,
 *   replace?: boolean,
 * }} [opts]
 * @returns {Promise<import('./types.js').ApiResult<{
 *   path: string,
 *   config: import('./types.js').HmConfig,
 *   backupId: string | null,
 *   backupWarning?: string,
 * }>>}
 */
export async function saveConfig(config, opts = {}) {
  return withApiOperation(opts, async ({ signal, timeoutMs, deadlineAt, opts: o }) => {
    if (!isPlainObject(config)) throw new ApiOperationError('INVALID_ARGUMENT', 'Argument "config" must be a plain object.');
    const cfgOpts = resolveConfigDirOption(o, 'saveConfig');
    const { saveConfigSafe, replaceConfigSafe } = await loadInternalModule('config');
    const backup = await (await loadInternalModule('configBackup')).backupConfigBeforeSave(cfgOpts, signal);
    if (backup.code === 'ECONFLICT') throwIfInternalFailure(backup, 'CONFIG_WRITE_FAILED', 'Failed to save configuration.');
    const writeOpts = { ...cfgOpts, expectedTarget: backup.expectedTarget, ...(backup.expectedAncestor ? { expectedAncestor: backup.expectedAncestor } : {}), ...(backup.expectedHash === undefined ? {} : { expectedHash: backup.expectedHash }) };
    // Last cancellation point: the write is synchronous, so nothing can cancel it once it starts.
    assertNotAborted(signal);
    if (deadlineAt !== null && performance.now() >= deadlineAt) throw new ApiOperationError('TIMEOUT', `Operation timed out after ${timeoutMs}ms.`);
    const res = o.replace === true ? replaceConfigSafe(config, writeOpts) : saveConfigSafe(config, writeOpts);
    // No abort check here: an `ok` result means the config is written and must be reported.
    throwIfInternalFailure(res, 'CONFIG_WRITE_FAILED', 'Failed to save configuration.');
    return { path: res.path, config: res.config, backupId: backup.backupId ?? null, ...(backup.ok ? {} : { backupWarning: `Pre-save backup failed: ${backup.error}` }) };
  }, { awaitRunnerOnCancel: true });
}
