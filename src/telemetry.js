// Privacy-first, strictly opt-in anonymous feature usage metrics (Phase 1: local-only counters, #302).
// Defaults to OFF (config.telemetry === false). Never sends network requests in Phase 1.
// Automatically suppressed whenever DO_NOT_TRACK, HM_NO_TELEMETRY, CI, --ci, --no-input, or --json is active.

import fs from 'node:fs';
import path from 'node:path';
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads';
import { isCiEnv } from './ansi.js';
import { getAppVersion } from './app-version.js';
import { loadConfigStrict } from './config.js';
import { readRegularFileNoFollowSafe, withCacheWipeLock, withCacheWipeLockAsync, writeFileAtomic } from './fs-safe.js';
import { getCacheDir } from './platform.js';
import {
  ALLOWED_PAYLOAD_KEYS,
  ALLOWED_TELEMETRY_ARCH,
  ALLOWED_TELEMETRY_COMMANDS,
  ALLOWED_TELEMETRY_OS,
  ALLOWED_TUI_TABS,
  FORBIDDEN_VALUE_RE,
  MAX_COUNTER_VALUE,
  MAX_USAGE_STATS_BYTES,
  SEMVER_RE,
  TELEMETRY_SCHEMA_VERSION,
  isPlainObject,
  validateTelemetryPayload,
} from './telemetry-schema.js';

export {
  ALLOWED_PAYLOAD_KEYS,
  ALLOWED_TELEMETRY_ARCH,
  ALLOWED_TELEMETRY_COMMANDS,
  ALLOWED_TELEMETRY_OS,
  ALLOWED_TUI_TABS,
  MAX_COUNTER_VALUE,
  MAX_USAGE_STATS_BYTES,
  TELEMETRY_SCHEMA_VERSION,
  validateTelemetryPayload,
};

export const USAGE_STATS_FILENAME = 'usage-stats.json';
const TELEMETRY_WORKER_SENTINEL = '__hmTelemetryWorker';
const TELEMETRY_WORKER_URL = new URL('./telemetry.js', import.meta.url);
const OFF_VALUES = new Set(['', '0', 'false', 'no', 'off']);

function compareCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * True when an environment opt-out variable (`DO_NOT_TRACK`, `HM_NO_TELEMETRY`) is set to an active
 * truthy/non-off value (`1`, `true`, `yes`, etc.). Unset, empty, `0`, `false`, `no`, `off` return false.
 * Neither variable can ever opt in.
 *
 * @param {unknown} raw
 * @returns {boolean}
 */
export function isEnvSuppressionActive(raw) {
  if (raw === undefined || raw === null) return false;
  const norm = String(raw).trim().toLowerCase();
  return Boolean(norm && !OFF_VALUES.has(norm));
}

function hasFlag(flags, name) {
  if (!flags) return false;
  if (flags instanceof Set) return flags.has(name);
  if (Array.isArray(flags)) return flags.includes(name);
  if (typeof (/** @type {{ has?: unknown }} */ (flags)).has === 'function') {
    return Boolean((/** @type {{ has: (k: string) => unknown }} */ (flags)).has(name));
  }
  return false;
}

/**
 * Return ordered list of environment/CLI flags currently suppressing telemetry.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   flags?: Set<string> | string[] | null,
 *   noInput?: boolean,
 *   jsonMode?: boolean,
 * }} [opts]
 * @returns {readonly string[]}
 */
export function getTelemetryDisableReasons({ env = process.env, flags = null, noInput = false, jsonMode = false } = {}) {
  const reasons = [];
  if (isEnvSuppressionActive(env?.DO_NOT_TRACK)) reasons.push('DO_NOT_TRACK');
  if (isEnvSuppressionActive(env?.HM_NO_TELEMETRY)) reasons.push('HM_NO_TELEMETRY');
  if (isCiEnv(env)) reasons.push('CI');
  if (hasFlag(flags, '--ci')) reasons.push('--ci');
  if (Boolean(noInput) || hasFlag(flags, '--no-input')) reasons.push('--no-input');
  if (Boolean(jsonMode) || hasFlag(flags, '--json')) reasons.push('--json');
  return Object.freeze(reasons);
}

/**
 * Resolve effective telemetry policy. Fails closed on missing/unreadable config or any suppression signal.
 *
 * @param {{
 *   config?: { telemetry?: unknown } | null,
 *   env?: Record<string, string | undefined>,
 *   flags?: Set<string> | string[] | null,
 *   noInput?: boolean,
 *   jsonMode?: boolean,
 *   configDir?: string,
 * }} [opts]
 * @returns {{
 *   optedIn: boolean,
 *   enabled: boolean,
 *   mode: 'local-only',
 *   networkTransmission: false,
 *   suppressedBy: readonly string[],
 *   reason: string | null,
 * }}
 * @feature telemetry
 * @boundary Enforces strict default-off opt-in (config.telemetry === true) and hard suppression gates (DO_NOT_TRACK, HM_NO_TELEMETRY, CI, --ci, --no-input, --json) with zero network transmission.
 */
export function resolveTelemetryPolicy(opts = {}) {
  const env = opts?.env ?? process.env;
  const flags = opts?.flags ?? null;
  const noInput = Boolean(opts?.noInput);
  const jsonMode = Boolean(opts?.jsonMode);
  const resolvedConfig =
    opts && Object.hasOwn(opts, 'config') && opts.config !== undefined
      ? opts.config
      : loadConfigStrict(opts?.configDir ? { configDir: opts.configDir } : {});
  const optedIn = Boolean(resolvedConfig && resolvedConfig.telemetry === true);
  const suppressedBy = getTelemetryDisableReasons({ env, flags, noInput, jsonMode });
  const enabled = optedIn && suppressedBy.length === 0;
  const reason = suppressedBy[0] || (optedIn ? null : 'not-opted-in');
  return {
    optedIn,
    enabled,
    mode: 'local-only',
    networkTransmission: false,
    suppressedBy,
    reason,
  };
}

/**
 * Convenience helper returning true only when explicitly opted in and no suppression gate is active.
 *
 * @param {Parameters<typeof resolveTelemetryPolicy>[0]} [opts]
 * @returns {boolean}
 */
export function isTelemetryEnabled(opts = {}) {
  return resolveTelemetryPolicy(opts).enabled;
}

/**
 * Resolve `<cacheDir>/usage-stats.json`.
 *
 * @param {{ cacheDir?: string }} [opts]
 * @returns {string}
 */
export function getUsageStatsPath(opts = {}) {
  const baseDir =
    typeof opts?.cacheDir === 'string' && opts.cacheDir.trim()
      ? path.resolve(opts.cacheDir.trim())
      : getCacheDir();
  return path.join(baseDir, USAGE_STATS_FILENAME);
}

/**
 * @param {unknown} [raw]
 * @returns {string}
 */
export function normalizeOs(raw = process.platform) {
  const norm = String(raw ?? '').trim().toLowerCase();
  return ALLOWED_TELEMETRY_OS.has(norm) ? norm : 'other';
}

/**
 * @param {unknown} [raw]
 * @returns {string}
 */
export function normalizeArch(raw = process.arch) {
  const norm = String(raw ?? '').trim().toLowerCase();
  return ALLOWED_TELEMETRY_ARCH.has(norm) ? norm : 'other';
}

/**
 * @param {unknown} [raw]
 * @returns {string}
 */
export function normalizeHmVersion(raw = getAppVersion()) {
  const trimmed = String(raw ?? '').trim();
  return SEMVER_RE.test(trimmed) && !FORBIDDEN_VALUE_RE.test(trimmed) ? trimmed : '0.0.0';
}

/**
 * @param {unknown} [raw]
 * @returns {number}
 */
export function normalizeNodeMajor(raw = process.versions.node) {
  const head = String(raw ?? '').trim().split('.')[0];
  if (!/^\d{1,3}$/.test(head)) return 0;
  const parsed = Number.parseInt(head, 10);
  return Number.isSafeInteger(parsed) && parsed >= 0 && parsed <= 999 ? parsed : 0;
}

const LEGACY_TELEMETRY_COMMANDS = Object.freeze({ 'self-update': 'update' });

/**
 * Sanitize a bucket counter map against a strict allowlist, dropping unknown/unsafe keys and non-integer counts.
 *
 * @param {unknown} raw
 * @param {ReadonlySet<string>} allowlist
 * @param {Readonly<Record<string, string>> | null} [aliases]
 * @returns {Record<string, number>}
 */
export function sanitizeCounterMap(raw, allowlist, aliases = null) {
  const out = {};
  if (!isPlainObject(raw)) return out;
  /** @type {Map<string, number>} */
  const totals = new Map();
  for (const [k, v] of Object.entries(raw)) {
    if (k === '__proto__' || typeof k !== 'string') continue;
    let key = k.trim().toLowerCase();
    if (aliases && Object.hasOwn(aliases, key)) key = aliases[key];
    if (!key || FORBIDDEN_VALUE_RE.test(key) || !allowlist.has(key)) continue;
    if (typeof v !== 'number' || !Number.isSafeInteger(v) || v < 1) continue;
    const prev = totals.get(key) || 0;
    totals.set(key, Math.min(MAX_COUNTER_VALUE, prev + Math.min(MAX_COUNTER_VALUE, v)));
  }
  const cleanEntries = [...totals.entries()].sort((a, b) => compareCodePoint(a[0], b[0]));
  for (const [key, count] of cleanEntries) {
    Object.defineProperty(out, key, {
      value: count,
      enumerable: true,
      writable: true,
      configurable: true,
    });
  }
  return out;
}

/**
 * Build an empty canonical telemetry payload for the active OS/arch/hmVersion/nodeMajor.
 *
 * @param {{ platform?: string, arch?: string, hmVersion?: string, nodeVersion?: string }} [opts]
 * @returns {import('./types.js').TelemetryPayload}
 */
export function buildEmptyTelemetryPayload(opts = {}) {
  return {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    os: normalizeOs(opts.platform),
    arch: normalizeArch(opts.arch),
    hmVersion: normalizeHmVersion(opts.hmVersion),
    nodeMajor: normalizeNodeMajor(opts.nodeVersion),
    command: {},
    tuiTab: {},
  };
}

function normalizeDeltas(deltas) {
  if (!isPlainObject(deltas)) return { ok: false, reason: 'disallowed-kind', command: {}, tuiTab: {}, hasAny: false };
  const command = sanitizeCounterMap(deltas.command, ALLOWED_TELEMETRY_COMMANDS);
  const tuiTab = sanitizeCounterMap(deltas.tuiTab, ALLOWED_TUI_TABS);
  const hasRawCommand = isPlainObject(deltas.command) && Object.keys(deltas.command).length > 0;
  const hasRawTuiTab = isPlainObject(deltas.tuiTab) && Object.keys(deltas.tuiTab).length > 0;
  if ((hasRawCommand && Object.keys(command).length === 0) || (hasRawTuiTab && Object.keys(tuiTab).length === 0)) {
    return { ok: false, reason: 'disallowed-bucket', command: {}, tuiTab: {}, hasAny: false };
  }
  for (const key of Object.keys(deltas)) {
    if (key !== 'command' && key !== 'tuiTab') {
      return { ok: false, reason: 'disallowed-kind', command: {}, tuiTab: {}, hasAny: false };
    }
  }
  const hasAny = Object.keys(command).length > 0 || Object.keys(tuiTab).length > 0;
  return { ok: hasAny, reason: hasAny ? null : 'disallowed-bucket', command, tuiTab, hasAny };
}

function mergeCounterDeltas(baseMap, deltaMap, allowlist) {
  const next = { ...baseMap };
  for (const [key, inc] of Object.entries(deltaMap || {})) {
    const prevCount = Number.isSafeInteger(next[key]) ? next[key] : 0;
    next[key] = Math.min(MAX_COUNTER_VALUE, prevCount + inc);
  }
  return sanitizeCounterMap(next, allowlist);
}

/**
 * Atomically apply a validated batch of counter increments to `<cacheDir>/usage-stats.json`.
 * Re-verifies opt-in consent and suppression gates inside `withCacheWipeLock` so concurrent
 * `hm config purge` or `hm telemetry off` never gets undone.
 *
 * @param {{ command?: Record<string, number>, tuiTab?: Record<string, number> }} deltas
 * @param {Parameters<typeof recordTelemetryEvent>[2]} [opts]
 * @returns {{ recorded: boolean, reason: string | null, path: string | null }}
 */
export function recordTelemetryDeltas(deltas, opts = {}) {
  return recordBatch(deltas, opts, false);
}

/**
 * @param {Parameters<typeof recordTelemetryDeltas>[0]} deltas
 * @param {Parameters<typeof recordTelemetryDeltas>[1]} opts
 * @param {boolean} windowsWorker
 */
function recordBatch(deltas, opts, windowsWorker) {
  const policy = resolveTelemetryPolicy(opts);
  if (!policy.enabled) {
    return { recorded: false, reason: policy.reason, path: null };
  }
  const clean = normalizeDeltas(deltas);
  if (!clean.ok) {
    return { recorded: false, reason: clean.reason, path: null };
  }

  const filePath = getUsageStatsPath(opts);
  const cacheDir = path.dirname(filePath);
  const writeFailed = () => ({ recorded: false, reason: 'write-failed', path: filePath });
  const lockOpts = {
    onBusy: () => ({ recorded: false, reason: 'lock-busy', path: filePath }),
    onError: () => ({ recorded: false, reason: 'lock-error', path: filePath }),
  };
  const writeBatch = () => {
    // Re-verify opt-in consent inside the lock in case `hm config purge` or `hm telemetry off` completed meanwhile.
    const lockPolicy = resolveTelemetryPolicy(opts);
    if (!lockPolicy.enabled) {
      return { recorded: false, reason: lockPolicy.reason, path: filePath };
    }
    try {
      const st = fs.lstatSync(filePath);
      if (st.isSymbolicLink() || !st.isFile()) {
        return { recorded: false, reason: 'unsafe-target', path: filePath };
      }
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        return { recorded: false, reason: 'stat-failed', path: filePath };
      }
    }

    const readRes = readUsageStats({ ...opts, cacheDir });
    if (!readRes.valid) {
      return {
        recorded: false,
        reason: readRes.status === 'unreadable' ? 'unreadable-stats' : 'corrupt-stats',
        path: filePath,
      };
    }
    const current = readRes.stats;
    const nextPayload = {
      ...current,
      command: mergeCounterDeltas(current.command, clean.command, ALLOWED_TELEMETRY_COMMANDS),
      tuiTab: mergeCounterDeltas(current.tuiTab, clean.tuiTab, ALLOWED_TUI_TABS),
    };
    const checked = validateTelemetryPayload(nextPayload);
    if (!checked.ok || !checked.payload) {
      return { recorded: false, reason: 'invalid-payload', path: filePath };
    }
    writeFileAtomic(filePath, `${JSON.stringify(checked.payload, null, 2)}\n`, {
      mode: 0o600,
      tmpPrefix: '.hm-usage-stats',
    });
    return { recorded: true, reason: null, path: filePath };
  };

  // A zero wait disables Windows sharing-violation retries. Only the worker can wait
  // for the async lock's bounded backoff and post-wait profile ACL verification.
  if (windowsWorker) {
    return withCacheWipeLockAsync(cacheDir, writeBatch, lockOpts).catch(writeFailed);
  }
  try {
    return withCacheWipeLock(cacheDir, writeBatch, { ...lockOpts, waitMs: 0 });
  } catch {
    return writeFailed();
  }
}

/**
 * Record a batch off the calling thread inside a short-lived worker thread so
 * Windows `windowsCoordParent` ACL probes never block interactive TUI input or rendering.
 *
 * @param {{ command?: Record<string, number>, tuiTab?: Record<string, number> }} deltas
 * @param {Parameters<typeof recordTelemetryEvent>[2]} [opts]
 * @returns {Promise<{ recorded: boolean, reason: string | null, path: string | null }>}
 */
export function recordTelemetryDeltasAsync(deltas, opts = {}) {
  const policy = resolveTelemetryPolicy(opts);
  if (!policy.enabled) {
    return Promise.resolve({ recorded: false, reason: policy.reason, path: null });
  }
  const clean = normalizeDeltas(deltas);
  if (!clean.ok) {
    return Promise.resolve({ recorded: false, reason: clean.reason, path: null });
  }
  const flagsArr = opts?.flags instanceof Set ? [...opts.flags] : Array.isArray(opts?.flags) ? [...opts.flags] : null;
  const workerOpts = {
    ...(opts?.config !== undefined ? { config: opts.config } : {}),
    ...(flagsArr ? { flags: flagsArr } : {}),
    noInput: Boolean(opts?.noInput),
    jsonMode: Boolean(opts?.jsonMode),
    ...(opts?.configDir ? { configDir: opts.configDir } : {}),
    ...(opts?.cacheDir ? { cacheDir: opts.cacheDir } : {}),
    ...(opts?.platform ? { platform: opts.platform } : {}),
    ...(opts?.arch ? { arch: opts.arch } : {}),
    ...(opts?.hmVersion ? { hmVersion: opts.hmVersion } : {}),
    ...(opts?.nodeVersion ? { nodeVersion: opts.nodeVersion } : {}),
  };
  const workerEnv = {};
  for (const [k, v] of Object.entries(opts?.env ?? process.env)) {
    if (typeof v === 'string') workerEnv[k] = v;
  }

  return new Promise((resolve) => {
    let settled = false;
    const finish = (res) => {
      if (settled) return;
      settled = true;
      resolve(res);
    };
    try {
      const worker = new Worker(TELEMETRY_WORKER_URL, {
        workerData: {
          [TELEMETRY_WORKER_SENTINEL]: true,
          deltas: { command: clean.command, tuiTab: clean.tuiTab },
          opts: workerOpts,
        },
        env: workerEnv,
      });
      /** @type {{ unref?: () => void }} */ (/** @type {unknown} */ (worker)).unref?.();
      worker.once('message', (msg) => {
        finish(msg && typeof msg === 'object' ? msg : { recorded: false, reason: 'write-failed', path: null });
      });
      worker.once('error', () => finish({ recorded: false, reason: 'write-failed', path: null }));
      worker.once('exit', () => finish({ recorded: false, reason: 'write-failed', path: null }));
    } catch {
      finish({ recorded: false, reason: 'write-failed', path: null });
    }
  });
}

/**
 * Increment one local feature counter in `<cacheDir>/usage-stats.json` (mode 0600, atomic write).
 * Strictly no-ops with zero filesystem writes whenever telemetry is disabled or suppressed.
 *
 * @param {'command' | 'tuiTab'} kind
 * @param {string} bucket
 * @param {{
 *   config?: { telemetry?: unknown } | null,
 *   env?: Record<string, string | undefined>,
 *   flags?: Set<string> | string[] | null,
 *   noInput?: boolean,
 *   jsonMode?: boolean,
 *   configDir?: string,
 *   cacheDir?: string,
 *   platform?: string,
 *   arch?: string,
 *   hmVersion?: string,
 *   nodeVersion?: string,
 * }} [opts]
 * @returns {{ recorded: boolean, reason: string | null, path: string | null }}
 * @feature telemetry
 * @boundary Atomically persists allowlisted local usage counters to usage-stats.json (mode 0600) only after verifying opt-in and zero active suppression gates.
 */
export function recordTelemetryEvent(kind, bucket, opts = {}) {
  if (kind !== 'command' && kind !== 'tuiTab') {
    return { recorded: false, reason: 'disallowed-kind', path: null };
  }
  const allowlist = kind === 'command' ? ALLOWED_TELEMETRY_COMMANDS : ALLOWED_TUI_TABS;
  const cleanBucket = String(bucket ?? '').trim().toLowerCase();
  if (!cleanBucket || FORBIDDEN_VALUE_RE.test(cleanBucket) || !allowlist.has(cleanBucket)) {
    return { recorded: false, reason: 'disallowed-bucket', path: null };
  }
  return recordTelemetryDeltas({ [kind]: { [cleanBucket]: 1 } }, opts);
}

/**
 * Strictly read-only read of `<cacheDir>/usage-stats.json` (no directory creation, no symlink following).
 *
 * @param {{ cacheDir?: string, platform?: string, arch?: string, hmVersion?: string, nodeVersion?: string }} [opts]
 * @returns {{
 *   exists: boolean,
 *   valid: boolean,
 *   corrupt: boolean,
 *   status: 'missing' | 'ok' | 'unreadable' | 'corrupt',
 *   path: string,
 *   stats: import('./types.js').TelemetryPayload,
 * }}
 */
export function readUsageStats(opts = {}) {
  const filePath = getUsageStatsPath(opts);
  const empty = buildEmptyTelemetryPayload(opts);
  const res = readRegularFileNoFollowSafe(filePath, { maxBytes: MAX_USAGE_STATS_BYTES, skipTruncated: true });
  if (res.status === 'missing') {
    return { exists: false, valid: true, corrupt: false, status: 'missing', path: filePath, stats: empty };
  }
  if (res.status !== 'ok') {
    return { exists: true, valid: false, corrupt: false, status: 'unreadable', path: filePath, stats: empty };
  }
  if (res.truncated) {
    return { exists: true, valid: false, corrupt: true, status: 'corrupt', path: filePath, stats: empty };
  }
  let parsed;
  try {
    parsed = JSON.parse(res.raw);
  } catch {
    return { exists: true, valid: false, corrupt: true, status: 'corrupt', path: filePath, stats: empty };
  }
  if (!isPlainObject(parsed)) {
    return { exists: true, valid: false, corrupt: true, status: 'corrupt', path: filePath, stats: empty };
  }
  const hasValidSchema = parsed.schemaVersion === TELEMETRY_SCHEMA_VERSION;
  const hasValidCommand = parsed.command === undefined || isPlainObject(parsed.command);
  const hasValidTuiTab = parsed.tuiTab === undefined || isPlainObject(parsed.tuiTab);
  if (!hasValidSchema || !hasValidCommand || !hasValidTuiTab) {
    return { exists: true, valid: false, corrupt: true, status: 'corrupt', path: filePath, stats: empty };
  }
  const stats = {
    schemaVersion: TELEMETRY_SCHEMA_VERSION,
    os: empty.os,
    arch: empty.arch,
    hmVersion: empty.hmVersion,
    nodeMajor: empty.nodeMajor,
    command: sanitizeCounterMap(parsed.command, ALLOWED_TELEMETRY_COMMANDS, LEGACY_TELEMETRY_COMMANDS),
    tuiTab: sanitizeCounterMap(parsed.tuiTab, ALLOWED_TUI_TABS),
  };
  return { exists: true, valid: true, corrupt: false, status: 'ok', path: filePath, stats };
}

/**
 * Build and schema-validate the exact inspectable telemetry payload (no paths, args, hostnames, or IDs).
 *
 * @param {{
 *   cacheDir?: string,
 *   stats?: import('./types.js').TelemetryPayload,
 *   platform?: string,
 *   arch?: string,
 *   hmVersion?: string,
 *   nodeVersion?: string,
 * }} [opts]
 * @returns {{
 *   ok: boolean,
 *   payload: import('./types.js').TelemetryPayload | null,
 *   errors: string[],
 *   statsPath: string,
 *   statsExists: boolean,
 *   corrupt: boolean,
 *   status: 'ok' | 'missing' | 'unreadable' | 'corrupt',
 * }}
 * @feature telemetry
 * @boundary Builds and schema-validates the minimal coarse-bucket telemetry preview payload while excluding all paths, arguments, hostnames, and machine identifiers.
 */
export function buildTelemetryPayload(opts = {}) {
  const readRes = opts?.stats
    ? {
        exists: true,
        valid: true,
        corrupt: false,
        status: /** @type {'ok'} */ ('ok'),
        path: getUsageStatsPath(opts),
        stats: {
          schemaVersion: TELEMETRY_SCHEMA_VERSION,
          os: normalizeOs(opts.platform),
          arch: normalizeArch(opts.arch),
          hmVersion: normalizeHmVersion(opts.hmVersion),
          nodeMajor: normalizeNodeMajor(opts.nodeVersion),
          command: sanitizeCounterMap(opts.stats.command, ALLOWED_TELEMETRY_COMMANDS),
          tuiTab: sanitizeCounterMap(opts.stats.tuiTab, ALLOWED_TUI_TABS),
        },
      }
    : readUsageStats(opts);
  if (!readRes.valid) {
    const errMsg =
      readRes.status === 'unreadable'
        ? 'Usage stats file could not be read safely'
        : 'Usage stats file is corrupt JSON or invalid structure';
    return {
      ok: false,
      payload: null,
      errors: [errMsg],
      statsPath: readRes.path,
      statsExists: readRes.exists,
      corrupt: readRes.corrupt,
      status: readRes.status,
    };
  }
  const checked = validateTelemetryPayload(readRes.stats);
  return {
    ok: checked.ok,
    payload: checked.payload,
    errors: checked.errors,
    statsPath: readRes.path,
    statsExists: readRes.exists,
    corrupt: readRes.corrupt,
    status: readRes.status,
  };
}

/**
 * Safely remove `<cacheDir>/usage-stats.json` without following symlinks.
 *
 * @param {{ cacheDir?: string }} [opts]
 * @returns {{ ok: boolean, removed: boolean, path: string, error?: string }}
 * @feature telemetry
 * @boundary Safely deletes usage-stats.json under the cache-wipe lock while refusing symlinks or non-regular files.
 */
export function clearUsageStats(opts = {}) {
  const filePath = getUsageStatsPath(opts);
  const cacheDir = path.dirname(filePath);
  let result = { ok: true, removed: false, path: filePath };

  try {
    withCacheWipeLock(
      cacheDir,
      () => {
        try {
          const st = fs.lstatSync(filePath);
          if (st.isSymbolicLink() || !st.isFile()) {
            result = {
              ok: false,
              removed: false,
              path: filePath,
              error: 'Refused to remove symlinked or non-regular usage-stats.json',
            };
            return;
          }
          fs.unlinkSync(filePath);
          result = { ok: true, removed: true, path: filePath };
        } catch (err) {
          if (err?.code === 'ENOENT') {
            result = { ok: true, removed: false, path: filePath };
            return;
          }
          result = {
            ok: false,
            removed: false,
            path: filePath,
            error: err?.message || String(err),
          };
        }
      },
      {
        onBusy: (reason) => {
          result = { ok: false, removed: false, path: filePath, error: reason || 'Cache directory is locked' };
        },
        onError: (reason) => {
          result = { ok: false, removed: false, path: filePath, error: reason || 'Unable to lock cache directory' };
        },
      }
    );
  } catch (err) {
    return { ok: false, removed: false, path: filePath, error: err?.message || String(err) };
  }

  return result;
}

if (!isMainThread && workerData?.[TELEMETRY_WORKER_SENTINEL]) {
  const outcome = recordBatch(workerData.deltas, workerData.opts, process.platform === 'win32');
  Promise.resolve(outcome).then(result => parentPort?.postMessage(result));
}
