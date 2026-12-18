// Stdio wire contracts. Only initialize changes the legacy connection version.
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

/** @param {{ appVersion: string, homeDir: string, allowWrite: boolean, session: boolean }} options */
export function createProtocol({ appVersion, homeDir, allowWrite, session }) {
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
    /** @param {Record<string, any>} message */
    request({ method, params, id }) {
      const modern = usesMetadata({ method, params });
      const version = modern ? MODERN_VERSION : legacyVersion;
      /** @param {Record<string, any>} payload */
      const result = (payload) => ({
        jsonrpc: '2.0', id,
        result: modern ? { ...payload, resultType: 'complete', _meta: { [SERVER_INFO_KEY]: serverInfo } } : payload,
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
