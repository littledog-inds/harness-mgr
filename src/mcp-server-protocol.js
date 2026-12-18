// Stdio wire contracts. Only initialize changes the legacy connection version.
import { createConfirmations, InputRequired } from './mcp-confirmation.js';
import { redactSensitiveOutput } from './redaction.js';

export const MODERN_VERSION = '2026-07-28';
export const LEGACY_VERSIONS = Object.freeze(['2025-11-25', '2025-06-18', '2025-03-26', '2024-11-05']);
const SUPPORTED = Object.freeze([MODERN_VERSION, ...LEGACY_VERSIONS]);
export const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion';
export const CAPABILITIES_KEY = 'io.modelcontextprotocol/clientCapabilities';
export const SERVER_INFO_KEY = 'io.modelcontextprotocol/serverInfo';

export const JSON_RPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  SERVER_BUSY: -32000,
  // A write tool was called on a server started without `--allow-write`.
  WRITE_DISABLED: -32010,
  MISSING_CAPABILITIES: -32021,
  UNSUPPORTED_VERSION: -32022,
  REQUEST_CANCELLED: -32800,
});

/**
 * Check whether a value is a non-null plain object (not an array).
 *
 * @param {unknown} val
 * @returns {val is Record<string, any>}
 */
export function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

const array = { type: 'array' };
const count = { type: 'integer', minimum: 0 };
const bool = { type: 'boolean' };
const nullableString = { type: ['string', 'null'] };
const counts = { totalCount: count, returnedCount: count, truncated: bool };

/** @param {Record<string, any>} properties */
function objectSchema(properties) {
  return { type: 'object', required: Object.keys(properties), properties };
}

// Describe stable fields after projection/redaction. Leave platform-specific records open.
const outputSchemas = new Map([
  ['hm_status', objectSchema({
    harnesses: array, artifacts: array, desktopApps: array, utilities: array, ecosystemSummary: { type: ['object', 'null'] },
  })],
  ['hm_doctor', objectSchema({
    mode: { type: 'string', enum: ['host', 'project'] }, summary: { type: 'object' }, items: array,
  })],
  ['hm_mcp_list', {
    ...objectSchema({ grouped: bool, ...counts }),
    oneOf: [
      { required: ['mcpGroups'], properties: { grouped: { const: true }, mcpGroups: array } },
      { required: ['mcpServers'], properties: { grouped: { const: false }, mcpServers: array } },
    ],
  }],
  ['hm_skills', objectSchema({ query: nullableString, ...counts, skills: array })],
  ['hm_backups_list', objectSchema({
    ok: bool, storeDir: nullableString, legacyStore: bool, migrationPending: bool, totalSnapshots: count,
    returnedSnapshots: count, totalBlobBytes: count, blobCount: count, snapshots: array, scanErrors: array,
  })],
]);

/** @param {any} params */
function negotiate(params) {
  const version = typeof params?.protocolVersion === 'string' ? params.protocolVersion.trim() : '';
  return LEGACY_VERSIONS.includes(version) ? version : LEGACY_VERSIONS[0];
}

/** @param {any} message */
function usesMetadata(message) {
  const meta = message?.params?._meta;
  return message?.method === 'server/discover' || meta?.[VERSION_KEY] !== undefined || meta?.[CAPABILITIES_KEY] !== undefined;
}

/** @param {{ appVersion: string, homeDir: string, allowWrite: boolean, session: boolean, now?: () => number }} options */
export function createProtocol({ appVersion, homeDir, allowWrite, session, now }) {
  const confirmations = allowWrite ? createConfirmations(now) : null;
  // Preserve the pre-handshake behavior of existing local clients.
  let legacyVersion = '2024-11-05';
  const serverInfo = { name: 'harness-mgr', version: appVersion };
  const cache = { ttlMs: session ? 0 : 60_000, cacheScope: 'private' };
  const instructions = (allowWrite
    ? 'Write mode is on. hm_backup_create and hm_doctor_fix change local files.'
    : session ? 'Backup creation and Doctor fixes are disabled.' : 'Strictly read-only, secret-redacted local diagnostics.')
    + (session ? ' Troubleshooting tools can queue local review and refresh events.' : '');

  /**
   * @param {string | number | null} id
   * @param {number} code
   * @param {string} message
   * @param {Record<string, any>} [data]
   * @returns {Record<string, any>}
   */
  function makeError(id, code, message, data) {
    return { jsonrpc: '2.0', id, error: {
      code, message: redactSensitiveOutput(message, { homeDir }), ...(data ? { data } : {}),
    } };
  }

  return {
    makeError,
    /** @param {any[]} entries */
    acceptsBatch(entries) {
      return legacyVersion <= '2025-03-26' && entries.every((entry) =>
        !usesMetadata(entry) && (entry?.method !== 'initialize' || negotiate(entry.params) <= '2025-03-26')
      );
    },
    startBatch: () => ({ version: legacyVersion }),
    /**
     * @param {Record<string, any>} message
     * @param {{ version: string }} [batch]
     */
    request({ method, params, id }, batch) {
      const modern = usesMetadata({ method, params });
      const version = modern ? MODERN_VERSION : batch?.version ?? legacyVersion;
      /** @param {Record<string, any>} payload */
      const result = (payload) => ({
        jsonrpc: '2.0', id,
        result: modern ? { ...payload, resultType: payload instanceof InputRequired ? 'input_required' : 'complete', _meta: { [SERVER_INFO_KEY]: serverInfo } } : payload,
      });

      /** @returns {Record<string, any> | null} */
      function handshake() {
        if (params !== undefined && !isPlainObject(params)) {
          return makeError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: expected an object');
        }
        if (params?._meta !== undefined && !isPlainObject(params._meta)) {
          return makeError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Invalid params: _meta must be an object');
        }
        if (!modern) {
          if (method !== 'initialize') return null;
          legacyVersion = negotiate(params);
          if (batch) batch.version = legacyVersion;
          return result({ protocolVersion: legacyVersion, capabilities: { tools: { listChanged: false } }, serverInfo, instructions });
        }
        const meta = params?._meta;
        const requested = meta?.[VERSION_KEY];
        if (typeof requested !== 'string' || !requested) {
          return makeError(id, JSON_RPC_ERRORS.INVALID_PARAMS, 'Missing protocol version');
        }
        if (requested !== MODERN_VERSION) {
          return makeError(id, JSON_RPC_ERRORS.UNSUPPORTED_VERSION, 'Unsupported protocol version', {
            requested: redactSensitiveOutput(requested, { homeDir }), supported: SUPPORTED,
          });
        }
        if (!isPlainObject(meta[CAPABILITIES_KEY])) {
          return makeError(id, JSON_RPC_ERRORS.MISSING_CAPABILITIES, 'Missing required client capabilities');
        }
        if (method === 'server/discover') {
          return result({ supportedVersions: SUPPORTED, capabilities: { tools: {} }, instructions, ...cache });
        }
        return null;
      }

      return {
        modern, result, handshake,
        context(args, signal, notify) {
          const meta = params._meta;
          const elicitation = meta?.[CAPABILITIES_KEY]?.elicitation;
          const form = modern && isPlainObject(elicitation) &&
            (isPlainObject(elicitation.form) || Object.keys(elicitation).length === 0);
          const confirmation = confirmations?.(params, args, form);
          const progressToken = meta?.progressToken;
          const progress = (step, message) => {
            if (!signal.aborted && (typeof progressToken === 'string' || Number.isFinite(progressToken))) {
              notify?.({ jsonrpc: '2.0', method: 'notifications/progress',
                params: { progressToken, progress: step, total: 2, message } });
            }
          };
          return { signal, confirmation, progress };
        },
        /** @param {ReadonlyArray<{ name: string }>} definitions */
        list(definitions) {
          const tools = definitions.map((tool) => {
            const outputSchema = version >= '2025-06-18' ? outputSchemas.get(tool.name) : undefined;
            return outputSchema ? { ...tool, outputSchema } : { ...tool };
          });
          return result({ tools, ...(modern ? cache : {}) });
        },
        /** @param {string} message */
        invalidArguments(message) {
          const error = makeError(id, JSON_RPC_ERRORS.INVALID_PARAMS, message);
          if (version < '2025-11-25') return error;
          return result({ isError: true, content: [{ type: 'text', text: error.error.message }] });
        },
      };
    },
  };
}

// Reserve a message's IDs atomically. The handler holds them through batch completion.
// Stdio holds a separate reservation from admission through the response write.
export function createRequestTracker() {
  /** @type {Set<string | number>} */
  const reserved = new Set();
  /** @param {unknown} message */
  return function reserve(message) {
    /** @type {Map<string | number, string | null>} */
    const entries = new Map();
    for (const entry of Array.isArray(message) ? message : [message]) {
      if (!isPlainObject(entry)) continue;
      const id = entry.id;
      if (typeof id === 'string' || typeof id === 'number') {
        if (reserved.has(id) || (entries.has(id) && entries.get(id) !== null)) return null;
        entries.set(id, typeof entry.method === 'string' ? entry.method : '');
      } else if (!Object.hasOwn(entry, 'id') && entry.jsonrpc === '2.0' && entry.method === 'notifications/cancelled') {
        // Only an earlier, cancellable entry in this batch can free its ID for reuse here.
        const target = entry.params?.requestId;
        if (entries.has(target) && entries.get(target) !== 'initialize') entries.set(target, null);
      }
    }
    for (const id of entries.keys()) reserved.add(id);
    return () => { for (const id of entries.keys()) reserved.delete(id); };
  };
}

/**
 * Pause dispatch under backpressure, but keep draining the pipe into a bounded
 * byte queue. The OS pipe, a Transform and a decoded Readable have different
 * notions of buffered length. Count only chunks actually read from the stream.
 *
 * @param {any} input
 * @param {(chunk: Buffer | string) => void} onData
 * @param {() => number} unparsed
 * @param {() => void} overflow
 */
export function createStdioInput(input, onData, unparsed, overflow) {
  const reserve = createRequestTracker();
  const limit = 2 * 1024 * 1024;
  // Pausing process.stdin can stop OS reads even when a readable listener
  // is attached. Keep the pipe flowing into the same bounded queue instead.
  const pipe = input === process.stdin;
  let paused = false;
  let stopped = false;
  let pushed = 0;
  let lastDrain = 0;
  let queued = 0;
  /** @type {Buffer[]} */
  let chunks = [];
  /** @type {Map<number, Array<() => void>>} */
  const deferred = new Map();

  /** @param {Buffer | string} chunk */
  function buffer(chunk) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (unparsed() + queued + buf.length > limit || chunks.length >= 8192) {
      overflow();
      return;
    }
    chunks.push(buf);
    queued += buf.length;
  }

  function readAhead() {
    if (pipe || !paused || stopped || typeof input.read !== 'function') return;
    for (;;) {
      const chunk = input.read();
      if (chunk === null || stopped) return;
      buffer(chunk);
      if (stopped) return;
    }
  }

  /** @param {Buffer | string} chunk */
  function receive(chunk) {
    if (paused) return buffer(chunk);
    pushed += Buffer.byteLength(chunk);
    onData(chunk);
  }

  return {
    start() {
      input.on('data', receive);
      input.resume?.();
    },
    // A single client write can arrive in several OS reads. Give each new
    // burst a bounded quiet interval to drain before sending its first reply.
    // Continuous writers must not starve output.
    async beforeReply() {
      if (!pipe || pushed + queued === lastDrain) return;
      for (let i = 0; i < 8; i++) {
        if (stopped || input.readableEnded) return;
        const before = pushed + queued;
        await new Promise(resolve => setTimeout(resolve, 10));
        if (!paused && pushed + queued === before) break;
      }
      lastDrain = pushed + queued;
    },
    stop() {
      stopped = true;
      input.pause?.();
      input.off?.('data', receive);
      input.off?.('readable', readAhead);
      if (pipe) input.unref?.();
      chunks = [];
    },
    /** @param {boolean} blocked */
    pause(blocked) {
      if (stopped || blocked === paused) return;
      paused = blocked;
      // The chunk that paused dispatch may already contain the entire backlog.
      if (paused && unparsed() + queued > limit) return overflow();
      if (pipe) return;
      if (paused) {
        input.pause?.();
        input.off?.('data', receive);
        input.on('readable', readAhead);
      } else {
        input.off?.('readable', readAhead);
        input.on('data', receive);
        input.resume?.();
      }
    },
    /** @param {unknown} message */
    reserve(message) {
      const release = reserve(message);
      if (!release) return null;
      return () => {
        readAhead();
        if (!queued && !unparsed()) return release();
        const end = pushed + queued;
        const group = deferred.get(end);
        if (group) group.push(release);
        else deferred.set(end, [release]);
      };
    },
    take() {
      if (!queued) return null;
      const data = Buffer.concat(chunks, queued);
      pushed += queued;
      queued = 0;
      chunks = [];
      return data;
    },
    drain() {
      const consumed = pushed - unparsed();
      for (const [end, group] of deferred) {
        if (end > consumed) break;
        deferred.delete(end);
        for (const release of group) release();
      }
    },
  };
}

/** @typedef {{ signal?: AbortSignal | null, progress?: (step: number, message: string) => void, confirmation?: ReturnType<ReturnType<typeof createConfirmations>> }} ToolContext */
