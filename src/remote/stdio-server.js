// Zero-daemon NDJSON JSON-RPC 2.0 stdio server for typed read-only F1 RPCs (#676, #669).
// Opens ZERO network sockets, enforces the HM_NO_REMOTE / remoteControlEnabled kill-switch,
// reuses src/mcp-server.js deeply-redacted read-only projections, and strips terminal escapes.

import { createPushSession, PUSH_SCHEMAS } from './push-session.js';
import os from 'node:os';
import { Worker } from 'node:worker_threads';
import { getAppVersion } from '../app-version.js';
import { isPlainObject } from '../json-equal.js';
import {
  JSON_RPC_ERRORS,
  createDefaultToolHandlers,
  redactPayloadDeep,
  validateSchemaValue,
} from '../mcp-server.js';
import { collectSessionUsage, DEFAULT_USAGE_DAYS, MAX_USAGE_DAYS, USAGE_HARNESSES } from '../session-usage.js';
import { REMOTE_PROTOCOL_VERSION } from './protocol.js';
import {
  assertRemoteControlEnabled,
  deleteRemoteEnv,
  getRemoteDisableReason,
  readRemoteControlConfig,
} from './policy.js';
import { sanitizeRemotePayload, sanitizeRemoteString } from './sanitize.js';

export const STDIO_RPC_PROTOCOL_VERSION = REMOTE_PROTOCOL_VERSION;
export const MAX_STDIO_LINE_BYTES = 256 * 1024;
export const DEFAULT_MAX_CONCURRENT_RPCS = 4;
export const MAX_QUEUED_RPCS = 64;
export const MAX_PENDING_OUTPUT_BYTES = 16 * 1024 * 1024;
export const DEFAULT_WRITE_STALL_TIMEOUT_MS = 5000;

export const STDIO_RPC_ERRORS = Object.freeze({
  ...JSON_RPC_ERRORS,
  REMOTE_DISABLED: -32020,
});

const USAGE_HARNESS_IDS = Object.freeze(USAGE_HARNESSES.map((h) => h.id));
const SESSION_USAGE_MODULE_URL = new URL('../session-usage.js', import.meta.url);
const USAGE_WORKER_SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
import(workerData.moduleUrl)
  .then((mod) => mod.collectSessionUsage(workerData.opts))
  .then(
    (usage) => parentPort.postMessage({ ok: true, usage }),
    (err) => parentPort.postMessage({ ok: false, error: String((err && err.message) || err) })
  )
  .finally(() => parentPort.close());
`;

/**
 * Run synchronous on-disk session log scanning in a short-lived worker thread so large scans
 * never block concurrent stdio `ping` / cancellation frames. Falls back in-process if a worker
 * cannot start.
 *
 * @param {{ days?: number, harnessId?: string | null }} usageOpts
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<any>}
 */
function runUsageSummaryInWorker(usageOpts, signal) {
  const cancelled = () => (signal?.reason instanceof Error ? signal.reason : new Error('Cancelled by client'));
  if (signal?.aborted) return Promise.reject(cancelled());
  /** @type {Worker} */
  let worker;
  try {
    worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(USAGE_WORKER_SOURCE)}`), {
      workerData: { moduleUrl: SESSION_USAGE_MODULE_URL.href, opts: usageOpts },
    });
  } catch {
    return Promise.resolve(collectSessionUsage(usageOpts));
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    const settle = (/** @type {() => void} */ fn) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      void worker.terminate().catch(() => {
        // Ignore termination race if the worker already exited.
      });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    /** @type {any} */
    let result = null;
    worker.once('message', (/** @type {any} */ msg) => {
      result = msg;
    });
    worker.once('error', (err) => settle(() => reject(signal?.aborted ? cancelled() : err)));
    worker.once('exit', () =>
      settle(() => {
        if (signal?.aborted) reject(cancelled());
        else if (result?.ok) resolve(result.usage);
        else reject(new Error(result?.error || 'Usage summary worker exited without a result.'));
      })
    );
  });
}

/**
 * Input schemas for F1 typed read-only stdio RPCs (additionalProperties: false).
 */
export const STDIO_RPC_SCHEMAS = Object.freeze({
  ping: Object.freeze({ type: 'object', properties: {}, additionalProperties: false }),
  info: Object.freeze({ type: 'object', properties: {}, additionalProperties: false }),
  inventory: Object.freeze({
    type: 'object',
    properties: {
      includeDesktop: { type: 'boolean' },
      includeUtilities: { type: 'boolean' },
      includeEcosystem: { type: 'boolean' },
      cwd: { type: 'string', minLength: 1, maxLength: 1024 },
    },
    additionalProperties: false,
  }),
  'doctor.report': Object.freeze({
    type: 'object',
    properties: {
      project: { type: 'boolean' },
      cwd: { type: 'string', minLength: 1, maxLength: 1024 },
      includeDesktop: { type: 'boolean' },
    },
    additionalProperties: false,
  }),
  'usage.summary': Object.freeze({
    type: 'object',
    properties: {
      days: { type: 'integer', minimum: 1, maximum: MAX_USAGE_DAYS },
      harnessId: { type: 'string', enum: USAGE_HARNESS_IDS },
    },
    additionalProperties: false,
  }),
  'backups.status': Object.freeze({
    type: 'object',
    properties: {
      limit: { type: 'integer', minimum: 1, maximum: 500 },
    },
    additionalProperties: false,
  }),
  ps: Object.freeze({ type: 'object', properties: {}, additionalProperties: false }),
});

export const STDIO_RPC_METHODS = Object.freeze(Object.keys(STDIO_RPC_SCHEMAS));

const USAGE_TOKEN_COUNTER_KEYS = Object.freeze(['input', 'output', 'cacheRead', 'cacheWrite', 'total']);

/**
 * Project a numeric token-counter breakdown (`{ input, output, cacheRead, cacheWrite, total }`)
 * strictly to finite non-negative numbers so `usage.summary` keeps its counts while preventing
 * any string or credential value from passing through under a `tokens` key.
 *
 * @param {unknown} rawTokens
 * @returns {Record<string, number>}
 */
function projectNumericTokenCounters(rawTokens) {
  /** @type {Record<string, number>} */
  const out = {};
  if (!isPlainObject(rawTokens)) return out;
  for (const key of USAGE_TOKEN_COUNTER_KEYS) {
    const val = rawTokens[key];
    if (typeof val === 'number' && Number.isFinite(val) && val >= 0) {
      out[key] = val;
    }
  }
  return out;
}

/**
 * Restore projected numeric `tokens` counters onto a redacted+sanitized usage bucket
 * (`totals`, `daily[]`, `weekly[]`, and their nested `harnesses[]` / `models[]`).
 *
 * @param {any} rawBucket
 * @param {any} safeBucket
 */
function restoreUsageBucketTokens(rawBucket, safeBucket) {
  if (!isPlainObject(rawBucket) || !isPlainObject(safeBucket)) return;
  if (isPlainObject(rawBucket.tokens)) {
    safeBucket.tokens = projectNumericTokenCounters(rawBucket.tokens);
  }
  if (Array.isArray(rawBucket.harnesses) && Array.isArray(safeBucket.harnesses)) {
    for (let i = 0; i < Math.min(rawBucket.harnesses.length, safeBucket.harnesses.length); i++) {
      const rh = rawBucket.harnesses[i];
      const sh = safeBucket.harnesses[i];
      if (!isPlainObject(rh) || !isPlainObject(sh)) continue;
      if (isPlainObject(rh.tokens)) sh.tokens = projectNumericTokenCounters(rh.tokens);
      if (Array.isArray(rh.models) && Array.isArray(sh.models)) {
        for (let j = 0; j < Math.min(rh.models.length, sh.models.length); j++) {
          const rm = rh.models[j];
          const sm = sh.models[j];
          if (isPlainObject(rm) && isPlainObject(sm) && isPlainObject(rm.tokens)) {
            sm.tokens = projectNumericTokenCounters(rm.tokens);
          }
        }
      }
    }
  }
}

/**
 * Escape DEL and 8-bit C1 controls (U+007F-U+009F) in serialized JSON so string request IDs
 * preserve their decoded JSON value while never emitting raw 8-bit terminal control bytes.
 *
 * @param {Record<string, any>} frame
 * @returns {string}
 */
function serializeSafeJsonFrame(frame) {
  return JSON.stringify(frame).replace(/[\x7f-\x9f]/g, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, '0')}`);
}

/**
 * Sanitize and deeply redact an RPC result payload before writing it to stdout.
 *
 * @param {unknown} value
 * @param {{ homeDir?: string, method?: string }} [opts]
 * @returns {any}
 */
function prepareSafeResult(value, opts = {}) {
  const redacted = redactPayloadDeep(value, opts);
  const safe = sanitizeRemotePayload(redacted, { multiline: true });
  if (opts.method === 'usage.summary' && isPlainObject(value) && isPlainObject(safe)) {
    restoreUsageBucketTokens(value.totals, safe.totals);
    if (Array.isArray(value.daily) && Array.isArray(safe.daily)) {
      for (let i = 0; i < Math.min(value.daily.length, safe.daily.length); i++) {
        restoreUsageBucketTokens(value.daily[i], safe.daily[i]);
      }
    }
    if (Array.isArray(value.weekly) && Array.isArray(safe.weekly)) {
      for (let i = 0; i < Math.min(value.weekly.length, safe.weekly.length); i++) {
        restoreUsageBucketTokens(value.weekly[i], safe.weekly[i]);
      }
    }
  }
  return safe;
}

/**
 * Create the F1 typed read-only RPC handlers, reusing `src/mcp-server.js` deeply-redacted
 * read-only projections on the source host.
 *
 * @param {{
 *   appVersion?: string,
 *   readonly?: boolean,
 *   doctorFix?: boolean,
 *   toolHandlers?: Record<string, (args: Record<string, any>, ctx: { signal?: AbortSignal | null }) => Promise<any>>,
 *   collectUsage?: (opts: { days?: number, harnessId?: string | null }) => any,
 *   platform?: string,
 *   arch?: string,
 *   osRelease?: string,
 *   nodeVersion?: string,
 * }} [deps]
 */
export function createStdioRpcHandlers(deps = {}) {
  const appVersion = typeof deps.appVersion === 'string' && deps.appVersion ? deps.appVersion : getAppVersion();
  const readonly = deps.readonly !== false;
  const collectUsage =
    typeof deps.collectUsage === 'function'
      ? (/** @type {{ days?: number, harnessId?: string | null }} */ opts) => Promise.resolve(deps.collectUsage(opts))
      : (/** @type {{ days?: number, harnessId?: string | null }} */ opts, /** @type {AbortSignal | null | undefined} */ signal) =>
          runUsageSummaryInWorker(opts, signal);
  const platform = deps.platform || process.platform;
  const arch = deps.arch || process.arch;
  const osRelease = deps.osRelease || os.release();
  const nodeVersion = deps.nodeVersion || process.version;
  const osFamily = platform === 'win32' ? 'windows' : platform === 'darwin' ? 'macos' : 'linux';

  /** @type {Record<string, (args: Record<string, any>, ctx: { signal?: AbortSignal | null }) => Promise<any>> | null} */
  let cachedTools = deps.toolHandlers || null;
  const getTools = () => {
    if (!cachedTools) cachedTools = createDefaultToolHandlers();
    return cachedTools;
  };

  return {
    async ping() {
      return {
        ok: true,
        pid: process.pid,
        appVersion,
        protocolVersion: STDIO_RPC_PROTOCOL_VERSION,
        transport: 'stdio',
        readonly,
      };
    },

    async info() {
      return {
        ok: true,
        pid: process.pid,
        appVersion,
        protocolVersion: STDIO_RPC_PROTOCOL_VERSION,
        transport: 'stdio',
        readonly,
        methods: [...STDIO_RPC_METHODS, ...(!readonly && deps.doctorFix ? ['doctor.preview', 'doctor.apply'] : [])],
        environment: {
          platform,
          osFamily,
          osRelease,
          arch,
          nodeVersion,
        },
      };
    },

    /** @param {Record<string, any>} params @param {{ signal?: AbortSignal | null }} ctx */
    async inventory(params, ctx) {
      const tools = getTools();
      const includeEcosystem = params.includeEcosystem !== false;
      const statusArgs = {
        includeDesktop: params.includeDesktop === true,
        includeUtilities: params.includeUtilities !== false,
        // Avoid scanning the server's CWD separately when `hm_ecosystem` scans the requested `cwd`.
        includeEcosystemSummary: false,
      };
      const ecoArgs = params.cwd ? { section: 'all', cwd: params.cwd } : { section: 'all' };
      const [status, ecosystem] = await Promise.all([
        tools.hm_status(statusArgs, ctx),
        includeEcosystem ? tools.hm_ecosystem(ecoArgs, ctx) : Promise.resolve(null),
      ]);
      const ecosystemSummary = ecosystem
        ? {
            mcps: ecosystem.summary?.mcpGroups || ecosystem.summary?.mcpServers || ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0,
            skills: ecosystem.summary?.skills ?? ecosystem.skills?.length ?? 0,
            lsps: ecosystem.summary?.lsps ?? ecosystem.lsps?.length ?? 0,
            hooks: ecosystem.summary?.hooks ?? ecosystem.hooks?.length ?? 0,
            rules: ecosystem.summary?.rules ?? ecosystem.rules?.length ?? 0,
          }
        : null;
      return {
        ok: true,
        appVersion,
        environment: { platform, osFamily, arch },
        ...status,
        ecosystemSummary,
        ...(includeEcosystem ? { ecosystem } : {}),
      };
    },

    /** @param {Record<string, any>} params @param {{ signal?: AbortSignal | null }} ctx */
    async 'doctor.report'(params, ctx) {
      const tools = getTools();
      const args = {
        ...(params.project === true ? { project: true } : {}),
        ...(typeof params.cwd === 'string' ? { cwd: params.cwd } : {}),
        ...(params.includeDesktop === true ? { includeDesktop: true } : {}),
      };
      return tools.hm_doctor(args, ctx);
    },

    /** @param {Record<string, any>} params @param {{ signal?: AbortSignal | null }} ctx */
    async 'usage.summary'(params, ctx) {
      const days = typeof params.days === 'number' ? params.days : DEFAULT_USAGE_DAYS;
      const harnessId = typeof params.harnessId === 'string' ? params.harnessId : null;
      return collectUsage({ days, harnessId }, ctx?.signal || null);
    },

    /** @param {Record<string, any>} params @param {{ signal?: AbortSignal | null }} ctx */
    async 'backups.status'(params, ctx) {
      const tools = getTools();
      const args = typeof params.limit === 'number' ? { limit: params.limit } : {};
      return tools.hm_backups_list(args, ctx);
    },

    /** @param {Record<string, any>} _params @param {{ signal?: AbortSignal | null }} ctx */
    async ps(_params, ctx) {
      const tools = getTools();
      return tools.hm_ps({}, ctx);
    },
  };
}

/**
 * Create a protocol-level JSON-RPC 2.0 dispatcher for F1 read-only RPCs.
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   config?: any,
 *   homeDir?: string,
 *   readonly?: boolean,
 *   receivePush?: boolean,
 *   doctorSession?: ReturnType<typeof import('./doctor.js').createDoctorSession>,
 *   appVersion?: string,
 *   handlers?: Record<string, (params: Record<string, any>, ctx: { signal?: AbortSignal | null }) => Promise<any>>,
 *   toolHandlers?: Record<string, (args: Record<string, any>, ctx: { signal?: AbortSignal | null }) => Promise<any>>,
 *   collectUsage?: (opts: { days?: number, harnessId?: string | null }) => any,
 *   readControlConfig?: () => { remoteControlEnabled?: boolean, remoteControlRevocation?: any, unreadable?: boolean },
 * }} [opts]
 */
export function createStdioRpcDispatcher(opts = {}) {
  if (opts.receivePush && opts.doctorSession) throw new Error('Artifact push and Doctor need separate sessions');
  const env = opts.env || process.env;
  const config = opts.config;
  const homeDir = opts.homeDir;
  const readCfg = typeof opts.readControlConfig === 'function' ? opts.readControlConfig : readRemoteControlConfig;
  const startRevocation = readCfg()?.remoteControlRevocation;
  const push = opts.receivePush ? createPushSession({ readonly: opts.readonly !== false, readControlConfig: readCfg, config, homeDir }) : null;
  const schemas = push ? PUSH_SCHEMAS : STDIO_RPC_SCHEMAS;
  const handlers =
    push || opts.handlers ||
    createStdioRpcHandlers({
      appVersion: opts.appVersion,
      readonly: opts.readonly !== false,
      doctorFix: Boolean(opts.doctorSession),
      toolHandlers: opts.toolHandlers,
      collectUsage: opts.collectUsage,
    });

  /**
   * @param {string | number | null} id
   * @param {number} code
   * @param {string} message
   * @param {string} [errCode]
   */
  const makeError = (id, code, message, errCode) => ({
    jsonrpc: '2.0',
    id,
    error: {
      code,
      message: sanitizeRemoteString(redactPayloadDeep(message, { homeDir }), { multiline: false }),
      ...(errCode ? { data: { code: errCode } } : {}),
    },
  });

  /**
   * Handle one parsed JSON-RPC 2.0 request object. Returns `null` for notifications (no `id`).
   *
   * @param {unknown} message
   * @param {{ signal?: AbortSignal | null }} [callCtx]
   * @returns {Promise<Record<string, any> | null>}
   */
  async function handleMessage(message, callCtx = {}) {
    if (!isPlainObject(message)) {
      return makeError(null, STDIO_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: expected a JSON object.');
    }
    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const id = hasId ? message.id : null;
    if (hasId && id !== null && typeof id !== 'string' && typeof id !== 'number') {
      return makeError(null, STDIO_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: "id" must be a string, number, or null.');
    }
    if (message.jsonrpc !== '2.0' || typeof message.method !== 'string' || !message.method.trim()) {
      return makeError(hasId ? id : null, STDIO_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: expected jsonrpc "2.0" and string method.');
    }

    const checkEnabled = () => {
      const disableReason = getRemoteDisableReason({ env, config });
      if (disableReason) return disableReason;
      if (readCfg()?.remoteControlRevocation !== startRevocation) {
        return 'Remote control was switched off during the session.';
      }
      return null;
    };

    const preDisableReason = checkEnabled();
    if (preDisableReason) {
      return hasId ? makeError(id, STDIO_RPC_ERRORS.REMOTE_DISABLED, preDisableReason, 'REMOTE_DISABLED') : null;
    }

    const method = message.method;
    if (opts.doctorSession && opts.readonly === false && (method === 'doctor.preview' || method === 'doctor.apply')) {
      if (!hasId || id === null) return null;
      const params = message.params === undefined ? {} : message.params;
      const apply = method === 'doctor.apply';
      if (!isPlainObject(params) || Object.keys(params).length !== (apply ? 2 : 0) ||
          (apply && (!Object.hasOwn(params, 'id') || !Object.hasOwn(params, 'hash') ||
            typeof params.id !== 'string' || typeof params.hash !== 'string'))) {
        return makeError(id, STDIO_RPC_ERRORS.INVALID_PARAMS, 'Invalid Doctor request', 'INVALID_PARAMS');
      }
      const check = () => {
        if (checkEnabled() || callCtx.signal?.aborted) throw new Error('Remote Doctor disabled');
      };
      try {
        // The session returns only structural fields. Never forward raw plans or fixer errors.
        const result = await opts.doctorSession(method, params, check, callCtx.signal);
        check();
        return { jsonrpc: '2.0', id, result: prepareSafeResult(result, { homeDir, method }) };
      } catch {
        return makeError(id, STDIO_RPC_ERRORS.INTERNAL_ERROR, 'Remote Doctor refused or failed. Preview again.', 'DOCTOR_FAILED');
      }
    }
    if ((push && (!hasId || id === null)) || !Object.prototype.hasOwnProperty.call(schemas, method) || typeof handlers[method] !== 'function') {
      return hasId
        ? makeError(id, STDIO_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: "${sanitizeRemoteString(method)}"`, 'METHOD_NOT_FOUND')
        : null;
    }

    const rawParams = message.params === undefined ? {} : message.params;
    const schema = /** @type {any} */ (schemas)[method];
    const validation = validateSchemaValue(rawParams, schema, 'params');
    if (!validation.ok) {
      return hasId
        ? makeError(id, STDIO_RPC_ERRORS.INVALID_PARAMS, validation.error || 'Invalid params', 'INVALID_PARAMS')
        : null;
    }

    try {
      const rawResult = await handlers[method](rawParams, { signal: callCtx.signal || null });
      // Recheck kill-switch and revocation after async work so a mid-call switch-off never leaks results.
      const postDisableReason = checkEnabled();
      if (postDisableReason) {
        return hasId ? makeError(id, STDIO_RPC_ERRORS.REMOTE_DISABLED, postDisableReason, 'REMOTE_DISABLED') : null;
      }
      if (!hasId) return null;
      return {
        jsonrpc: '2.0',
        id,
        result: prepareSafeResult(rawResult, { homeDir, method }),
      };
    } catch (err) {
      if (!hasId) return null;
      const errObj = /** @type {any} */ (err);
      const isCancelled = Boolean(callCtx.signal?.aborted) || errObj?.name === 'AbortError' || errObj?.code === 'ABORT_ERR';
      const code = isCancelled ? STDIO_RPC_ERRORS.REQUEST_CANCELLED : STDIO_RPC_ERRORS.INTERNAL_ERROR;
      const errCode = isCancelled ? 'REQUEST_CANCELLED' : typeof errObj?.code === 'string' ? errObj.code : 'RPC_ERROR';
      if (push) {
        const reason = ['BACKUP_SIZE_LIMIT', 'LEGACY_CONFIG'].includes(errCode) ? errCode : 'PUSH_REFUSED';
        return makeError(id, code, 'Artifact push refused.', reason);
      }
      return makeError(id, code, errObj?.message || String(err), errCode);
    }
  }

  return { handleMessage };
}

/**
 * Redirect `console.{log,info,warn,debug}` to `stderr` while serving stdio RPC frames so
 * accidental logging never corrupts protocol stdout.
 *
 * @param {any} stderr
 * @returns {() => void}
 */
function installConsoleStderrGuard(stderr) {
  const orig = { log: console.log, info: console.info, warn: console.warn, debug: console.debug };
  const writeErr = (...args) => {
    try {
      stderr.write(`${args.map((a) => String(a)).join(' ')}\n`);
    } catch {
      // Ignore broken stderr pipe while guarding protocol stdout.
    }
  };
  console.log = writeErr;
  console.info = writeErr;
  console.warn = writeErr;
  console.debug = writeErr;
  return () => {
    console.log = orig.log;
    console.info = orig.info;
    console.warn = orig.warn;
    console.debug = orig.debug;
  };
}

/**
 * Create a bounded-memory NDJSON line splitter for an incoming stream.
 *
 * @param {{
 *   maxLineBytes: number,
 *   onLine: (line: string) => void,
 *   onOversized: () => void,
 * }} opts
 */
function createNdjsonLineSplitter({ maxLineBytes, onLine, onOversized }) {
  let buf = Buffer.alloc(0);
  let discarding = false;

  const push = (/** @type {Buffer | string} */ chunk) => {
    const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
    buf = buf.length === 0 ? chunkBuf : Buffer.concat([buf, chunkBuf]);
    while (buf.length > 0) {
      const nlIdx = buf.indexOf(0x0a);
      if (discarding) {
        if (nlIdx === -1) {
          buf = Buffer.alloc(0);
          return;
        }
        buf = buf.subarray(nlIdx + 1);
        discarding = false;
        continue;
      }
      if (nlIdx === -1) {
        if (buf.length > maxLineBytes) {
          buf = Buffer.alloc(0);
          discarding = true;
          onOversized();
        }
        return;
      }
      if (nlIdx > maxLineBytes) {
        buf = buf.subarray(nlIdx + 1);
        onOversized();
        continue;
      }
      const line = buf.subarray(0, nlIdx).toString('utf8');
      buf = buf.subarray(nlIdx + 1);
      onLine(line);
    }
  };

  const flush = () => {
    if (!discarding && buf.length > 0 && buf.length <= maxLineBytes) {
      onLine(buf.toString('utf8'));
    }
    buf = Buffer.alloc(0);
  };

  return { push, flush };
}

/**
 * Create a backpressure- and stall-aware NDJSON frame writer for stdio RPC responses.
 *
 * @param {{
 *   input: any,
 *   output: any,
 *   writeStallTimeoutMs: number,
 *   onFatal: (err: Error) => void,
 *   onDrained: () => void,
 * }} opts
 */
function createStdioFrameWriter({ input, output, writeStallTimeoutMs, onFatal, onDrained }) {
  let closed = false;
  let pendingWrites = 0;
  let outputPaused = false;
  /** @type {ReturnType<typeof setTimeout> | null} */
  let stallTimer = null;
  const ignoreLateOutputError = () => {};

  const clearStallTimer = () => {
    if (stallTimer !== null) {
      clearTimeout(stallTimer);
      stallTimer = null;
    }
  };

  const armStallTimer = () => {
    clearStallTimer();
    if (closed || (pendingWrites === 0 && !outputPaused)) return;
    stallTimer = setTimeout(() => {
      onFatal(new Error('Output stream write timed out (stalled reader)'));
    }, writeStallTimeoutMs);
    stallTimer.unref?.();
  };

  const onDrain = () => {
    outputPaused = false;
    armStallTimer();
    if (!closed && typeof input.resume === 'function') input.resume();
  };

  /** @param {Record<string, any>} frame */
  const writeFrame = (frame) => {
    if (closed) return;
    const line = `${serializeSafeJsonFrame(frame)}\n`;
    const tracksCallback = typeof output.writable === 'boolean';
    try {
      let ok;
      if (tracksCallback) {
        pendingWrites += 1;
        armStallTimer();
        ok = output.write(line, (/** @type {Error | null | undefined} */ err) => {
          pendingWrites = Math.max(0, pendingWrites - 1);
          if (err) {
            setImmediate(() => onFatal(err));
            return;
          }
          armStallTimer();
          onDrained();
        });
      } else {
        ok = output.write(line);
      }
      if (typeof output.writableLength === 'number' && output.writableLength > MAX_PENDING_OUTPUT_BYTES) {
        onFatal(new Error('Output buffer limit exceeded'));
        return;
      }
      if (ok === false && !outputPaused) {
        outputPaused = true;
        armStallTimer();
        if (typeof input.pause === 'function') input.pause();
        output.once('drain', onDrain);
      }
    } catch (err) {
      onFatal(err instanceof Error ? err : new Error('Output stream write failed'));
    }
  };

  const dispose = () => {
    closed = true;
    clearStallTimer();
    output.off?.('drain', onDrain);
    // Keep a silent error sink if a final failed write emits 'error' on the next tick.
    if (typeof output.on === 'function') output.on('error', ignoreLateOutputError);
  };

  return {
    writeFrame,
    dispose,
    hasPendingWrites: () => pendingWrites > 0,
  };
}

/**
 * Run the zero-daemon NDJSON JSON-RPC 2.0 server over `input` / `output` streams.
 * Opens zero network sockets and enforces the remote-control kill-switch before serving.
 *
 * @param {{
 *   input?: any,
 *   output?: any,
 *   stderr?: any,
 *   signal?: AbortSignal | null,
 *   env?: Record<string, string | undefined>,
 *   config?: any,
 *   homeDir?: string,
 *   readonly?: boolean,
 *   receivePush?: boolean,
 *   doctorSession?: ReturnType<typeof import('./doctor.js').createDoctorSession>,
 *   appVersion?: string,
 *   maxLineBytes?: number,
 *   maxConcurrent?: number,
 *   writeStallTimeoutMs?: number,
 *   guardConsole?: boolean,
 *   handlers?: Record<string, (params: Record<string, any>, ctx: { signal?: AbortSignal | null }) => Promise<any>>,
 *   toolHandlers?: Record<string, (args: Record<string, any>, ctx: { signal?: AbortSignal | null }) => Promise<any>>,
 *   collectUsage?: (opts: { days?: number, harnessId?: string | null }) => any,
 *   readControlConfig?: () => any,
 * }} [opts]
 * @returns {Promise<{ servedCount: number }>}
 * @feature remote-control
 * @boundary Serves read-only F1 RPCs, scoped Doctor fixes or a dedicated single-artifact push over stdio with deep redaction, zero network sockets and HM_NO_REMOTE / remoteControlEnabled enforcement.
 */
export async function runStdioRpcServer(opts = {}) {
  const env = opts.env || process.env;
  assertRemoteControlEnabled({ env, config: opts.config });
  if (env === process.env) deleteRemoteEnv(process.env);

  const input = opts.input || process.stdin;
  const output = opts.output || process.stdout;
  const stderr = opts.stderr || process.stderr;
  const signal = opts.signal || null;
  const maxLineBytes =
    Number.isInteger(opts.maxLineBytes) && opts.maxLineBytes > 0 ? opts.maxLineBytes : MAX_STDIO_LINE_BYTES;
  const maxConcurrent =
    Number.isInteger(opts.maxConcurrent) && opts.maxConcurrent > 0 ? opts.maxConcurrent : DEFAULT_MAX_CONCURRENT_RPCS;
  const writeStallTimeoutMs =
    Number.isInteger(opts.writeStallTimeoutMs) && opts.writeStallTimeoutMs > 0
      ? opts.writeStallTimeoutMs
      : DEFAULT_WRITE_STALL_TIMEOUT_MS;

  const dispatcher = createStdioRpcDispatcher(opts);
  const restoreConsole = opts.guardConsole ? installConsoleStderrGuard(stderr) : () => {};

  let servedCount = 0;
  let closed = false;
  let eof = false;
  let inFlight = 0;
  /** @type {any[]} */
  const queue = [];
  const callAbort = new AbortController();
  const disconnected = new AbortController();
  const applySignal = AbortSignal.any([callAbort.signal, disconnected.signal]);

  return new Promise((resolve) => {
    let settled = false;
    const finish = () => {
      if (settled) return;
      settled = true;
      closed = true;
      queue.length = 0;
      input.off('data', onData);
      input.off('end', onEnd);
      input.off('close', onEnd);
      input.off('error', onEnd);
      if (typeof input.pause === 'function') input.pause();
      if (typeof input.unref === 'function') input.unref();
      output.off('error', onOutputError);
      output.off('close', onOutputError);
      writer.dispose();
      signal?.removeEventListener('abort', onAbort);
      restoreConsole();
      resolve({ servedCount });
    };

    const maybeFinish = () => {
      if (eof && inFlight === 0 && queue.length === 0 && !writer.hasPendingWrites()) finish();
    };

    const writer = createStdioFrameWriter({
      input,
      output,
      writeStallTimeoutMs,
      onFatal: (err) => {
        callAbort.abort(err);
        finish();
      },
      onDrained: maybeFinish,
    });
    const { writeFrame } = writer;

    const drainQueue = () => {
      if (closed) return;
      while (inFlight < maxConcurrent && queue.length > 0) {
        const parsed = queue.shift();
        inFlight += 1;
        dispatcher
          .handleMessage(parsed, { signal: parsed?.method === 'doctor.apply' ? applySignal : callAbort.signal })
          .then((response) => {
            servedCount += 1;
            if (response) writeFrame(response);
          })
          .catch((err) => {
            const errId =
              isPlainObject(parsed) && (typeof parsed.id === 'string' || typeof parsed.id === 'number') ? parsed.id : null;
            writeFrame({
              jsonrpc: '2.0',
              id: errId,
              error: {
                code: STDIO_RPC_ERRORS.INTERNAL_ERROR,
                message: sanitizeRemoteString(err?.message || 'Internal RPC error', { multiline: false }),
              },
            });
          })
          .finally(() => {
            inFlight -= 1;
            drainQueue();
            maybeFinish();
          });
      }
    };

    /** @param {string} line */
    const processLine = (line) => {
      if (closed) return;
      const trimmed = line.trim();
      if (!trimmed) return;
      /** @type {any} */
      let parsed;
      try {
        parsed = JSON.parse(trimmed);
      } catch {
        writeFrame({
          jsonrpc: '2.0',
          id: null,
          error: { code: STDIO_RPC_ERRORS.PARSE_ERROR, message: 'Parse error: invalid JSON payload.' },
        });
        return;
      }
      if (inFlight >= maxConcurrent && queue.length >= MAX_QUEUED_RPCS) {
        const hasId = isPlainObject(parsed) && Object.prototype.hasOwnProperty.call(parsed, 'id');
        if (!hasId) return;
        const busyId = typeof parsed.id === 'string' || typeof parsed.id === 'number' ? parsed.id : null;
        writeFrame({
          jsonrpc: '2.0',
          id: busyId,
          error: { code: STDIO_RPC_ERRORS.SERVER_BUSY, message: 'Server busy: too many queued requests.' },
        });
        return;
      }
      queue.push(parsed);
      drainQueue();
    };

    const splitter = createNdjsonLineSplitter({
      maxLineBytes,
      onLine: processLine,
      onOversized: () => {
        writeFrame({
          jsonrpc: '2.0',
          id: null,
          error: {
            code: STDIO_RPC_ERRORS.INVALID_REQUEST,
            message: `Invalid Request: line exceeds maximum size (${maxLineBytes} bytes).`,
          },
        });
      },
    });

    /** @param {Buffer | string} chunk */
    const onData = (chunk) => {
      if (!closed) splitter.push(chunk);
    };

    const onEnd = () => {
      // A piped read may drain after EOF. Apply needs a live client through backup.
      disconnected.abort();
      if (!closed) splitter.flush();
      eof = true;
      maybeFinish();
    };

    const onOutputError = () => {
      callAbort.abort(new Error('Output stream closed'));
      finish();
    };

    const onAbort = () => {
      callAbort.abort(signal?.reason || new Error('Aborted'));
      finish();
    };

    if (signal?.aborted) {
      onAbort();
      return;
    }
    signal?.addEventListener('abort', onAbort, { once: true });
    input.on('data', onData);
    input.on('end', onEnd);
    input.on('close', onEnd);
    input.on('error', onEnd);
    output.on('error', onOutputError);
    output.on('close', onOutputError);
    if (typeof input.resume === 'function') input.resume();
  });
}
