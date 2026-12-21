import { c, cErr } from '../../ansi.js';
import {
  setConfigNetworkTimeoutMs,
  setCliOfflineMode,
  setConfigOfflineMode,
  setConfigUseGithubToken,
  setCliTraceNet,
  setNetworkDebugLogger,
} from '../../net.js';
import { createActivityTracker } from '../../activity-log.js';
import { recordError } from '../../error-journal.js';
import { stripAnsi } from '../../text.js';
import { getAppVersion } from '../../app-version.js';
import { sanitizeCliErrorText, SECRET_OBJECT_KEY_RE } from './format.js';
import { CliError } from './errors.js';
import { isAbortError } from './signals.js';
import { isDryRun } from './prompts.js';

/**
 * Apply CLI and config-level network policies (`networkTimeout`, `--offline`/`offlineMode`,
 * `--trace-net`, `useGithubToken`, and `--debug` network logger) once at CLI startup.
 *
 * @param {import('../../types.js').ParsedCliArgs} parsed
 * @param {Record<string, any>} config
 * @param {{ debugEnabled?: boolean, debugLog?: ((msg: string, details?: unknown) => void) | null }} [opts]
 */
export function applyNetworkStartupPolicy(parsed, config, { debugEnabled = false, debugLog = null } = {}) {
  setConfigNetworkTimeoutMs(config?.networkTimeout ?? null);
  setCliOfflineMode(parsed?.flags?.has('--offline') ? true : null);
  setConfigOfflineMode(config?.offlineMode === true);
  setConfigUseGithubToken(config?.useGithubToken !== false);
  setCliTraceNet(Boolean(parsed?.flags?.has('--trace-net')));
  setNetworkDebugLogger(debugEnabled && typeof debugLog === 'function' ? debugLog : null);
}

export function createDebugLogger(enabled) {
  return function debugLog(message, details = null) {
    if (!enabled) return;
    const ts = new Date().toISOString();
    const safeMsg = sanitizeCliErrorText(message);
    let suffix = '';
    if (details !== null && details !== undefined) {
      let serialized = '';
      if (typeof details === 'string') {
        serialized = sanitizeCliErrorText(details);
      } else {
        try {
          serialized = JSON.stringify(details, (key, value) => {
            if (key && SECRET_OBJECT_KEY_RE.test(key) && value !== null && value !== undefined) {
              return '[REDACTED]';
            }
            if (typeof value === 'string') {
              return sanitizeCliErrorText(value);
            }
            return value;
          });
        } catch {
          serialized = sanitizeCliErrorText(String(details));
        }
      }
      const safeDetails = sanitizeCliErrorText(serialized);
      if (safeDetails) suffix = ` ${safeDetails}`;
    }
    process.stderr.write(`${cErr.dim(`[hm:debug ${ts}]`)} ${safeMsg}${suffix}\n`);
  };
}

function wildcardMatchesCandidate(pattern, candidate) {
  if (!pattern.includes('*')) {
    return pattern === candidate;
  }
  const parts = pattern.split('*');
  let pos = 0;
  for (let i = 0; i < parts.length; i++) {
    const seg = parts[i];
    if (i === 0) {
      if (!candidate.startsWith(seg)) return false;
      pos = seg.length;
    } else if (i === parts.length - 1) {
      if (!candidate.endsWith(seg) || candidate.length - seg.length < pos) return false;
    } else {
      const idx = candidate.indexOf(seg, pos);
      if (idx === -1) return false;
      pos = idx + seg.length;
    }
  }
  return true;
}

const DEBUG_TARGET_NAMESPACES = ['hm', 'hm:cli', 'harness-mgr', 'harness-mgr:cli'];

function matchesDebugNamespaceToken(rawToken) {
  const tok = rawToken.toLowerCase();
  if (!tok) return false;
  if (tok === '*' || tok === '1' || tok === 'true') return true;
  if (tok === '0' || tok === 'false') return false;
  if (
    tok === 'hm' ||
    tok === 'harness-mgr' ||
    (tok.startsWith('hm:') && tok.length > 3) ||
    (tok.startsWith('harness-mgr:') && tok.length > 12)
  ) {
    return true;
  }
  if (tok.includes('*')) {
    return DEBUG_TARGET_NAMESPACES.some((ns) => wildcardMatchesCandidate(tok, ns));
  }
  return false;
}

function isGlobalDebugNegation(negPattern) {
  return (
    negPattern === '*' ||
    negPattern === 'hm' ||
    negPattern === 'hm:*' ||
    negPattern === 'harness-mgr' ||
    negPattern === 'harness-mgr:*'
  );
}

function isPositiveTokenExcluded(posToken, negPatterns) {
  const pos = posToken.toLowerCase();
  for (const neg of negPatterns) {
    if (neg === pos) return true;
    if (neg.includes('*') && wildcardMatchesCandidate(neg, pos)) return true;
    if (pos.startsWith('hm:') && (neg === 'hm' || neg === 'hm:*')) return true;
    if (pos.startsWith('harness-mgr:') && (neg === 'harness-mgr' || neg === 'harness-mgr:*')) return true;
  }
  return false;
}

/**
 * Return true when diagnostic logging is enabled via `--debug`, `HM_DEBUG`, or standard `DEBUG`.
 *
 * @param {Set<string> | string[] | null | undefined} flags
 * @param {Record<string, string | undefined>} [env]
 * @returns {boolean}
 */
export function isDebugEnabled(flags, env = process.env) {
  if (flags instanceof Set && (flags.has('--debug') || flags.has('-d'))) return true;
  if (Array.isArray(flags) && (flags.includes('--debug') || flags.includes('-d'))) return true;

  const hmDebug = String(env?.HM_DEBUG ?? '').trim();
  if (hmDebug && hmDebug !== '0' && hmDebug.toLowerCase() !== 'false') {
    return true;
  }

  const rawDebug = String(env?.DEBUG ?? '').trim();
  if (!rawDebug) return false;

  const tokens = rawDebug.split(/[\s,]+/).filter(Boolean);
  const positives = [];
  const negatives = [];
  for (const token of tokens) {
    if (token.startsWith('-')) {
      const negPattern = token.slice(1).toLowerCase();
      if (negPattern) negatives.push(negPattern);
    } else {
      positives.push(token.toLowerCase());
    }
  }

  if (negatives.some(isGlobalDebugNegation)) {
    return false;
  }

  for (const pos of positives) {
    if (!matchesDebugNamespaceToken(pos)) continue;
    if (!isPositiveTokenExcluded(pos, negatives)) {
      return true;
    }
  }
  return false;
}

/**
 * Build the shared CLI execution context passed to all subcommand handlers.
 *
 * @param {import('../../types.js').ParsedCliArgs} parsed
 * @param {{ debugEnabled?: boolean, appVersion?: string, signal?: AbortSignal | null }} [opts]
 * @returns {import('../../types.js').CliContext & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null, noInput: boolean, dryRun: boolean, signal: AbortSignal | null }}
 */
export function createCliContext(
  parsed,
  { debugEnabled = false, appVersion = getAppVersion(), signal = null } = {}
) {
  const verboseMode = parsed.flags.has('-v') || parsed.flags.has('--verbose');
  const debugLog = createDebugLogger(Boolean(debugEnabled || verboseMode));
  const ciMode = parsed.flags.has('--ci');
  const formatLower = typeof (/** @type {any} */ (parsed).cliFormat) === 'string'
    ? /** @type {any} */ (parsed).cliFormat.trim().toLowerCase()
    : null;
  const plainMode = parsed.flags.has('--plain') || formatLower === 'plain';
  const quietMode = parsed.flags.has('-q') || parsed.flags.has('--quiet');
  const rawJsonMode = parsed.flags.has('--json') || formatLower === 'json';
  const hasPlainJsonConflict = plainMode && rawJsonMode;
  return /** @type {import('../../types.js').CliContext & { cliNote: string | null, cliTimeoutOverride: string | null, cliCwd: string | null, cliFormat: string | null, noInput: boolean, dryRun: boolean, signal: AbortSignal | null }} */ ({
    rawArgs: parsed.rawArgs,
    flags: parsed.flags,
    cmd: parsed.cmd,
    positional: parsed.positional,
    jsonMode: !hasPlainJsonConflict && rawJsonMode,
    plainMode,
    verboseMode,
    quietMode,
    debugMode: Boolean(debugEnabled),
    offlineMode: parsed.flags.has('--offline'),
    traceNet: parsed.flags.has('--trace-net'),
    noPager: parsed.flags.has('--no-pager') || ciMode || plainMode || quietMode,
    noInput: parsed.flags.has('--no-input') || ciMode,
    dryRun: parsed.flags.has('--dry-run') || parsed.flags.has('-n'),
    noColor: parsed.flags.has('--no-color'),
    forceColor: parsed.flags.has('--color'),
    asciiMode: parsed.flags.has('--ascii'),
    simpleMode: parsed.flags.has('--simple'),
    fullMode: parsed.flags.has('--full'),
    cliThemeOverride: parsed.cliThemeOverride,
    cliLimitOverride: parsed.cliLimitOverride,
    cliTimeoutOverride: /** @type {any} */ (parsed).cliTimeoutOverride ?? null,
    cliDiffTarget: parsed.cliDiffTarget,
    cliShow: /** @type {any} */ (parsed).cliShow ?? null,
    cliCategoryOverride: parsed.cliCategoryOverride,
    cliNote: /** @type {any} */ (parsed).cliNote ?? null,
    cliAction: /** @type {any} */ (parsed).cliAction ?? null,
    cliCwd: /** @type {any} */ (parsed).cliCwd ?? null,
    cliDays: /** @type {any} */ (parsed).cliDays ?? null,
    cliFormat: /** @type {any} */ (parsed).cliFormat ?? null,
    cliScope: /** @type {any} */ (parsed).cliScope ?? null,
    cliTitle: /** @type {any} */ (parsed).cliTitle ?? null,
    cliDescription: /** @type {any} */ (parsed).cliDescription ?? null,
    cliSavePath: /** @type {any} */ (parsed).cliSavePath ?? null,
    cliRemoteListen: /** @type {any} */ (parsed).cliRemoteListen ?? null,
    cliRemoteTlsCert: /** @type {any} */ (parsed).cliRemoteTlsCert ?? null,
    cliRemoteTlsKey: /** @type {any} */ (parsed).cliRemoteTlsKey ?? null,
    cliRemoteTtl: /** @type {any} */ (parsed).cliRemoteTtl ?? null,
    cliRemoteUrl: /** @type {any} */ (parsed).cliRemoteUrl ?? null,
    cliTokenFile: /** @type {any} */ (parsed).cliTokenFile ?? null,
    cliTokenEnv: /** @type {any} */ (parsed).cliTokenEnv ?? null,
    cliCaFile: /** @type {any} */ (parsed).cliCaFile ?? null,
    cliPid: /** @type {any} */ (parsed).cliPid ?? null,
    cliSessionFile: /** @type {any} */ (parsed).cliSessionFile ?? null,
    cliOutPath: /** @type {any} */ (parsed).cliOutPath ?? null,
    cliSoakActions: /** @type {any} */ (parsed).cliSoakActions ?? null,
    cliThresholdsPath: /** @type {any} */ (parsed).cliThresholdsPath ?? null,
    cliScenario: /** @type {any} */ (parsed).cliScenario ?? null,
    cliCols: /** @type {any} */ (parsed).cliCols ?? null,
    cliRows: /** @type {any} */ (parsed).cliRows ?? null,
    cliWaitTab: /** @type {any} */ (parsed).cliWaitTab ?? null,
    cliWaitModal: /** @type {any} */ (parsed).cliWaitModal ?? null,
    cliWaitText: /** @type {any} */ (parsed).cliWaitText ?? null,
    cliOnDrift: /** @type {any} */ (parsed).cliOnDrift ?? null,
    cliStrategy: /** @type {any} */ (parsed).cliStrategy ?? null,
    cliFeed: /** @type {any} */ (parsed).cliFeed ?? null,
    cliSource: /** @type {any} */ (parsed).cliSource ?? null,
    cliSourceDir: /** @type {any} */ (parsed).cliSourceDir ?? null,
    cliDir: /** @type {any} */ (parsed).cliDir ?? null,
    cliEmitScript: /** @type {any} */ (parsed).cliEmitScript ?? null,
    cliReproBundle: /** @type {any} */ (parsed).cliReproBundle ?? null,
    cliGroup: /** @type {any} */ (parsed).cliGroup ?? null,
    cliTargets: /** @type {any} */ (parsed).cliTargets ?? null,
    cliHarnesses: /** @type {any} */ (parsed).cliHarnesses ?? null,
    cliHarness: /** @type {any} */ (parsed).cliHarness ?? null,
    cliPath: /** @type {any} */ (parsed).cliPath ?? null,
    cliTrigger: /** @type {any} */ (parsed).cliTrigger ?? null,
    cliPreset: /** @type {any} */ (parsed).cliPreset ?? null,
    cliSegments: /** @type {any} */ (parsed).cliSegments ?? null,
    cliGlobs: /** @type {any} */ (parsed).cliGlobs ?? null,
    cliPaths: /** @type {any} */ (parsed).cliPaths ?? null,
    cliFromSnapshot: /** @type {any} */ (parsed).cliFromSnapshot ?? null,
    cliPassphraseFile: /** @type {any} */ (parsed).cliPassphraseFile ?? null,
    cliKeyFile: /** @type {any} */ (parsed).cliKeyFile ?? null,
    cliRecoveryKeyFile: /** @type {any} */ (parsed).cliRecoveryKeyFile ?? null,
    cliRclonePath: /** @type {any} */ (parsed).cliRclonePath ?? null,
    cliGraceDays: /** @type {any} */ (parsed).cliGraceDays ?? null,
    cliMachine: /** @type {any} */ (parsed).cliMachine ?? null,
    cliSnapshot: /** @type {any} */ (parsed).cliSnapshot ?? null,
    cliProfile: /** @type {any} */ (parsed).cliProfile ?? null,
    cliOnly: /** @type {any} */ (parsed).cliOnly ?? null,
    cliExclude: /** @type {any} */ (parsed).cliExclude ?? null,
    cliFromHost: /** @type {any} */ (parsed).cliFromHost ?? null,
    cliHost: /** @type {any} */ (parsed).cliHost ?? null,
    cliViewModeOverride: parsed.cliViewModeOverride,
    cliIconOverride: parsed.cliIconOverride,
    cliMouseOverride: parsed.cliMouseOverride,
    signal: signal || null,
    appVersion,
    debugLog,
    c,
  });
}

const ERROR_KIND_BY_ACTION = new Set(['install', 'update', 'self-update', 'uninstall', 'repair', 'dedupe', 'clean']);
// Failures that describe the user's input or environment, not an hm defect; filing them would only add noise.
const NON_DEFECT_ERROR_CODES = new Set([
  'NOT_FOUND',
  'OFFLINE', 'OFFLINE_MODE', 'ERR_HM_OFFLINE',
  'BUG_REPORT_DISABLED',
  'GH_UNAVAILABLE',
  'INTERACTION_DISABLED',
  'CONFIRMATION_REQUIRED',
  'MISSING_PREREQUISITE',
]);

/**
 * Record a failed CLI command in the local error journal (#675). Never throws.
 *
 * @param {unknown} err
 * @param {string | null} subcommand
 * @param {any} [ctx]
 * @param {string | null} [kind] Overrides the kind derived from the subcommand.
 */
export function recordCliFailure(err, subcommand, ctx = null, kind = null) {
  try {
    if (err && typeof err === 'object' && /** @type {any} */ (err).journal === false) return;
    const code = /** @type {any} */ (err)?.code;
    if (typeof code === 'string' && NON_DEFECT_ERROR_CODES.has(code)) return;
    recordError(err, {
      kind: kind || (subcommand && ERROR_KIND_BY_ACTION.has(subcommand) ? 'installer' : 'cli-failure'),
      source: 'cli',
      subcommand,
      appVersion: typeof ctx?.appVersion === 'string' ? ctx.appVersion : null,
    });
  } catch {
    // Keep the original CLI failure if the journal is unavailable.
  }
}

/**
 * @param {unknown} res
 * @returns {string | null}
 */
function failureTextFromResult(res) {
  if (!res || typeof res !== 'object' || /** @type {any} */ (res).ok !== false) return null;
  const r = /** @type {any} */ (res);
  for (const v of [r.error, r.message, r.reason]) {
    if (typeof v === 'string' && v.trim()) return v;
    if (v && typeof v === 'object' && typeof v.message === 'string' && v.message.trim()) return v.message;
  }
  return null;
}

/**
 * Watch `process.stderr` while a command runs and remember its last non-empty line. Output is passed through unchanged.
 *
 * @returns {{ lastLine: () => string | null, restore: () => void }}
 */
function tapStderrTail() {
  const stream = process.stderr;
  const original = stream.write;
  let tail = '';
  const patched = function (chunk, ...rest) {
    try {
      const text = typeof chunk === 'string' ? chunk : Buffer.isBuffer(chunk) ? chunk.toString('utf8') : '';
      if (text) tail = (tail + text).slice(-4096);
    } catch {
      // Forward the original stderr chunk even when capture fails.
    }
    return original.call(this, chunk, ...rest);
  };
  stream.write = /** @type {any} */ (patched);
  return {
    lastLine() {
      const lines = stripAnsi(tail)
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      return lines.length ? lines[lines.length - 1] : null;
    },
    restore() {
      if (stream.write === patched) stream.write = original;
    },
  };
}

/**
 * Run one mutating CLI command and append exactly one redacted activity-log record for it (#255).
 * The handler may refine the record through `ctx.activity` (`set({ outcome, summary, targets })`)
 * or call `ctx.activity.skip()` on a read-only path. Usage errors (exit code 2) and `--dry-run` previews are never recorded.
 *
 * @template T
 * @param {any} ctx
 * @param {{ action: string, targets?: string[], summary?: string }} meta
 * @param {(tracker: import('../../types.js').ActivityTracker) => Promise<T> | T} fn
 * @returns {Promise<T>}
 * @feature config-writes
 * @boundary Wraps mutating CLI commands so each appends one secret-redacted record to activity.jsonl; an append failure never changes the command result or exit code.
 */
export async function withCliActivity(ctx, meta, fn) {
  // Previews change nothing, so they leave no activity record (#522).
  const preview = isDryRun(ctx);
  const targets = Array.isArray(meta?.targets) ? meta.targets.filter(Boolean) : [];
  const tracker = createActivityTracker({
    source: 'cli',
    summary: `hm ${meta.action}`,
    ...(Array.isArray(ctx?.rawArgs) ? { command: `hm ${ctx.rawArgs.join(' ')}` } : {}),
    ...meta,
    targets,
  });
  const hadActivity = Boolean(ctx && Object.hasOwn(ctx, 'activity'));
  const prevActivity = ctx?.activity;
  if (ctx && typeof ctx === 'object') ctx.activity = tracker;
  const finish = (defaults) => {
    if (preview) return;
    try {
      tracker.finish(defaults);
    } catch {
      // Activity-log append failures must never change the command result or exit code.
    }
  };
  // A handler that fails by setting `process.exitCode` usually explains why on stderr; keep that line (#675).
  const stderrTail = preview ? null : tapStderrTail();
  try {
    const res = await fn(tracker);
    const code = process.exitCode;
    const failed = typeof code === 'number' && code !== 0;
    const outcome =
      ctx?.signal?.aborted || code === 130 ? 'cancelled' : failed ? 'failed' : 'ok';
    let error = null;
    if (outcome === 'failed' && !preview) {
      // Exit 2 is a usage error: it gets an activity error text but is never recorded as a defect.
      const recorded = tracker.get?.('error');
      error =
        (typeof recorded === 'string' && recorded.trim() ? recorded : null) ||
        failureTextFromResult(res) ||
        stderrTail?.lastLine() ||
        `hm ${meta.action} failed (exit code ${code})`;
      if (code !== 2) recordCliFailure({ message: error, code: `EXIT_${code}` }, meta.action, ctx);
    }
    finish(error ? { outcome, error } : { outcome });
    return res;
  } catch (err) {
    if (err instanceof CliError && err.exitCode === 2) {
      tracker.skip();
    } else {
      const cancelled = isAbortError(err) || ctx?.signal?.aborted;
      tracker.set({
        outcome: cancelled ? 'cancelled' : 'failed',
        error: err?.message || String(err),
      });
      if (!cancelled && !preview) recordCliFailure(err, meta.action, ctx);
    }
    finish({});
    throw err;
  } finally {
    stderrTail?.restore();
    if (ctx && typeof ctx === 'object') {
      if (hadActivity) ctx.activity = prevActivity;
      else delete ctx.activity;
    }
  }
}
