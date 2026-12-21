// Zero-dependency local JSON-RPC 2.0 / MCP stdio server (Issues #285, #405).
// Read-only, secret-redacted diagnostic tools by default; two write tools exist only with
// `allowWrite` (`hm mcp-server --allow-write`). Protocol frames ONLY on stdout.
// Zero runtime dependencies; Node.js >= 20 ESM.

import {
  contains, counts, diagnosticResponse, doctorOptions, doctorResult, ecosystemResult,
  fieldList, flag, selectFields, summaryOptions, textFilter,
} from './mcp-diagnostics.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { getEffectiveCatalog } from './catalog.js';
import { loadConfigReadOnly as loadConfigReadOnlyDefault } from './config.js';
import { getItemFixTier } from './doctor-fixers.js';
import { MCP_EXTRA_READ_TOOL_DEFINITIONS, MCP_WRITE_TOOL_DEFINITIONS, MCP_WRITE_TOOL_NAMES, createExtendedToolHandlers, throwIfCancelled } from './mcp-server-tools.js';
import { MCP_SESSION_TOOL_DEFINITIONS, createSessionToolHandlers, resolveMcpSessionBinding, resolveSessionDoctorCwd } from './mcp-server-session.js';
import { TROUBLESHOOT_CONTEXT_MAX_BYTES } from './troubleshoot-context.js';
import { runProjectDoctorAudit } from './project-audit.js';
import { redactSensitiveOutput } from './redaction.js';
import { contentResponse, resourceReader } from './mcp-content.js';
import { LIVE, REFRESH, networkHandler } from './mcp-network.js';
import { isValidNotification, trackDelivery, createProtocol, createRequestTracker, createStdioInput, isPlainObject, JSON_RPC_ERRORS, LEGACY_VERSIONS } from './mcp-server-protocol.js';
import { InputRequired } from './mcp-confirmation.js';

export { JSON_RPC_ERRORS };
export const MCP_PROTOCOL_VERSION = LEGACY_VERSIONS[0];
export const DEFAULT_MAX_MESSAGE_BYTES = 1024 * 1024; // 1 MiB safety cap
export const MAX_HEADER_BYTES = 4096;
export const DEFAULT_MAX_CONCURRENT_TOOL_CALLS = 4;
const MAX_BATCH_ENTRIES = 100;
const DEFAULT_MAX_QUEUED_RESPONSES = 64;
const SHUTDOWN_WRITE_GRACE_MS = 1000;
// After end of input, each queued response frame gets this many grace periods to be written.
const EOF_DRAIN_GRACE_FACTOR = 5;
// While backpressure pauses stdin (EOF is then invisible), a write with no progress gets this many.
const STALLED_WRITE_GRACE_FACTOR = 10;
const MAX_REDACT_DEPTH = 32;

const CONTENT_LENGTH_LINE_RE = /^content-length\s*:\s*(\d+)\s*$/i;
const HEADER_PREFIX_RE = /^(?:content-length|content-type)\s*:/i;
const DISALLOWED_OBJECT_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const SAFE_METADATA_KEYS = new Set([
  'hasAuth',
  'hasAuthFile',
  'hasEnvKey',
  'hasOAuth',
  'authPresence',
  'authPath',
  'authStatus',
  'authType',
  'auth',
  'tokenStatus',
  'contextTokens',
  'expectedEnvVars',
  'hasToken',
]);

const SECRET_CONTAINER_KEYS = new Set(['env', 'headers', 'httpHeaders']);

const SECRET_KEY_NAME_RE =
  /(?:api[_-]?keys?|access[_-]?tokens?|refresh[_-]?tokens?|auth[_-]?tokens?|id[_-]?tokens?|session[_-]?tokens?|security[_-]?tokens?|secret[_-]?access[_-]?keys?|access[_-]?keys?(?:[_-]?id)?|secret[_-]?keys?|client[_-]?secrets?|private[_-]?keys?|signing[_-]?keys?|signing[_-]?secrets?|webhook[_-]?secrets?|passwords?|passwd|pwd|tokens?|secrets?|credentials?|authorization|set[_-]?cookie|cookies?|bearer)$/i;

// Count metadata (`estimatedTokens`, `warnTokens`, `max_tokens`, `tokenCount`): a finite NUMBER under
// such a key is a size, not a credential. Credential-style names (`accessTokens`, `apiTokens`) stay redacted.
const TOKEN_COUNT_KEY_RE = /(?:tokens|token[_-]?(?:count|budget|limit|estimate))$/i;
const CREDENTIAL_TOKEN_KEY_RE =
  /(?:access|refresh|auth|id|session|security|api|bearer|secret|oauth|csrf|xsrf|bot|user|client|personal|private|device|push|reset|invite|verification)[_-]?tokens?$/i;

/**
 * @param {string} key
 * @param {unknown} val
 * @returns {boolean}
 */
function isTokenCountField(key, val) {
  return (
    typeof val === 'number' &&
    Number.isFinite(val) &&
    TOKEN_COUNT_KEY_RE.test(key) &&
    !/^tokens?$/i.test(key) &&
    !CREDENTIAL_TOKEN_KEY_RE.test(key)
  );
}

// argv-style flags whose value may sit in the NEXT array element (`--token`, `<opaque>`) or inline (`--token=<opaque>`).
const ARG_FLAG_RE = /^(--?[A-Za-z][\w.-]*)(?:=([\s\S]*))?$/;
const HEADER_ARG_FLAG_RE = /^(?:H|header)$/;
// Credential flags that `SECRET_KEY_NAME_RE` does not cover; mirrors `CLI_FLAG_SECRET_RE`,
// `SERIALIZED_FLAG_ARG_RE`, and the curl short-flag pattern in `src/redaction.js`.
// Case-sensitive on purpose: `-u`/`-U`/`-b` are curl `--user`/`--proxy-user`/`--cookie`.
const CREDENTIAL_ARG_FLAG_RE = /^(?:user|proxy-user|u|U|b|auth|oauth2-bearer|proxy-header)$/;
const CREDENTIAL_ARG_FLAG_NAME_RE =
  /^(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user)$/i;

/**
 * Check whether an argv flag (e.g. `--api-key`, `-H`) carries a secret or opaque header value.
 *
 * @param {string} flag
 * @returns {boolean}
 */
function isSecretArgFlag(flag) {
  const name = flag.replace(/^-+/, '');
  return (
    SECRET_KEY_NAME_RE.test(name) ||
    HEADER_ARG_FLAG_RE.test(name) ||
    CREDENTIAL_ARG_FLAG_RE.test(name) ||
    CREDENTIAL_ARG_FLAG_NAME_RE.test(name)
  );
}

// Lazy module URLs keep `hm mcp-server` startup fast and avoid pulling untyped legacy
// modules into `jsconfig.typecheck.json` checkJs compilation.
const MODULE_URLS = Object.freeze({
  registrationHealth: new URL('./mcp-registration-health.js', import.meta.url),
  scanner: new URL('./scanner.js', import.meta.url),
  desktop: new URL('./desktop.js', import.meta.url),
  utilities: new URL('./utilities.js', import.meta.url),
  ecosystem: new URL('./ecosystem.js', import.meta.url),
  ecosystemShared: new URL('./ecosystem/shared.js', import.meta.url),
  liveProbes: new URL('./live-probes.js', import.meta.url),
  versions: new URL('./versions.js', import.meta.url),
  doctorWorker: new URL('./doctor-worker.js', import.meta.url),
  platform: new URL('./platform.js', import.meta.url),
  discover: new URL('./discover.js', import.meta.url),
  registry: new URL('./registry.js', import.meta.url),
  processes: new URL('./processes.js', import.meta.url),
  backup: new URL('./backup.js', import.meta.url),
  wsl: new URL('./wsl.js', import.meta.url),
  doctor: new URL('./doctor.js', import.meta.url),
  doctorFixers: new URL('./doctor-fixers.js', import.meta.url),
});

/** @type {Map<string, Promise<any>>} */
const moduleCache = new Map();

/**
 * Lazily load a sibling module by key.
 *
 * @param {keyof typeof MODULE_URLS} key
 * @returns {Promise<any>}
 */
function loadSiblingModuleDefault(key) {
  let cached = moduleCache.get(key);
  if (!cached) {
    cached = import(MODULE_URLS[key].href);
    moduleCache.set(key, cached);
  }
  return cached;
}

/**
 * Strict, zero-dependency JSON Schema subset validator for MCP tool inputs.
 *
 * @param {unknown} value
 * @param {Record<string, any>} schema
 * @param {string} [fieldPath]
 * @returns {{ ok: boolean, error?: string }}
 */
export function validateSchemaValue(value, schema, fieldPath = 'arguments') {
  if (!schema || typeof schema !== 'object') {
    return { ok: true };
  }

  const expectedType = schema.type;
  if (expectedType === 'object') {
    if (!isPlainObject(value)) {
      return { ok: false, error: `${fieldPath} must be a JSON object` };
    }
    const props = isPlainObject(schema.properties) ? schema.properties : {};
    const required = Array.isArray(schema.required) ? schema.required : [];
    for (const reqKey of required) {
      if (!Object.prototype.hasOwnProperty.call(value, reqKey) || value[reqKey] === undefined) {
        return { ok: false, error: `Missing required property "${reqKey}" at ${fieldPath}` };
      }
    }
    for (const key of Object.keys(value)) {
      if (DISALLOWED_OBJECT_KEYS.has(key)) {
        return { ok: false, error: `Disallowed property name "${key}" at ${fieldPath}` };
      }
      const hasProp = Object.prototype.hasOwnProperty.call(props, key);
      if (!hasProp) {
        if (schema.additionalProperties === false) {
          return { ok: false, error: `Unknown property "${key}" at ${fieldPath}` };
        }
        continue;
      }
      const childVal = value[key];
      if (childVal === undefined) continue;
      const childRes = validateSchemaValue(childVal, props[key], `${fieldPath}.${key}`);
      if (!childRes.ok) return childRes;
    }
    return { ok: true };
  }

  if (expectedType === 'boolean') {
    if (typeof value !== 'boolean') {
      return { ok: false, error: `${fieldPath} must be a boolean` };
    }
  } else if (expectedType === 'string') {
    if (typeof value !== 'string') {
      return { ok: false, error: `${fieldPath} must be a string` };
    }
    if (typeof schema.minLength === 'number' && value.length < schema.minLength) {
      return { ok: false, error: `${fieldPath} must have length >= ${schema.minLength}` };
    }
    if (typeof schema.maxLength === 'number' && value.length > schema.maxLength) {
      return { ok: false, error: `${fieldPath} must have length <= ${schema.maxLength}` };
    }
  } else if (expectedType === 'integer') {
    if (typeof value !== 'number' || !Number.isInteger(value)) {
      return { ok: false, error: `${fieldPath} must be an integer` };
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return { ok: false, error: `${fieldPath} must be >= ${schema.minimum}` };
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return { ok: false, error: `${fieldPath} must be <= ${schema.maximum}` };
    }
  } else if (expectedType === 'number') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      return { ok: false, error: `${fieldPath} must be a finite number` };
    }
    if (typeof schema.minimum === 'number' && value < schema.minimum) {
      return { ok: false, error: `${fieldPath} must be >= ${schema.minimum}` };
    }
    if (typeof schema.maximum === 'number' && value > schema.maximum) {
      return { ok: false, error: `${fieldPath} must be <= ${schema.maximum}` };
    }
  } else if (expectedType === 'array') {
    if (!Array.isArray(value)) {
      return { ok: false, error: `${fieldPath} must be an array` };
    }
    if (typeof schema.minItems === 'number' && value.length < schema.minItems) {
      return { ok: false, error: `${fieldPath} must have at least ${schema.minItems} items` };
    }
    if (typeof schema.maxItems === 'number' && value.length > schema.maxItems) {
      return { ok: false, error: `${fieldPath} must have at most ${schema.maxItems} items` };
    }
    if (schema.items && typeof schema.items === 'object') {
      for (let i = 0; i < value.length; i++) {
        const itemRes = validateSchemaValue(value[i], schema.items, `${fieldPath}[${i}]`);
        if (!itemRes.ok) return itemRes;
      }
    }
  }

  if (Array.isArray(schema.enum) && !schema.enum.includes(value)) {
    return {
      ok: false,
      error: `${fieldPath} must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`,
    };
  }

  return { ok: true };
}

/**
 * Recursively redact secrets, credential containers, and home directory paths from any JSON-serializable payload.
 *
 * @param {unknown} value
 * @param {{ homeDir?: string, maxInputChars?: number }} [opts]
 * @returns {any}
 */
export function redactPayloadDeep(value, opts = {}) {
  const homeDir = typeof opts?.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : os.homedir();
  const redactOpts = {
    homeDir,
    sanitizeUntrustedMetadata: true,
    ...(Number.isInteger(opts?.maxInputChars) ? { maxInputChars: opts.maxInputChars } : {}),
  };
  const seen = new WeakSet();

  /**
   * @param {unknown} node
   * @param {number} depth
   * @returns {any}
   */
  const walk = (node, depth) => {
    if (node === null || node === undefined) return node ?? null;
    if (typeof node === 'string') return redactSensitiveOutput(node, redactOpts);
    if (typeof node === 'boolean') return node;
    if (typeof node === 'number') return Number.isFinite(node) ? node : null;
    if (typeof node === 'bigint') return String(node);
    if (typeof node !== 'object') return null;

    if (depth >= MAX_REDACT_DEPTH) {
      return '[TRUNCATED]';
    }
    if (seen.has(node)) {
      return '[CIRCULAR]';
    }
    seen.add(node);

    try {
      if (node instanceof Date) {
        return Number.isNaN(node.getTime()) ? null : node.toISOString();
      }
      if (Array.isArray(node)) {
        // Redact opaque values after secret argv flags (`['--token', '<v>']` or `'--token=<v>'`).
        let redactNext = false;
        return node.map((item) => {
          if (typeof item !== 'string') {
            redactNext = false;
            return walk(item, depth + 1);
          }
          if (redactNext) {
            redactNext = false;
            return '[REDACTED]';
          }
          const normItem = walk(item, depth + 1);
          const flagMatch = item.match(ARG_FLAG_RE) || (typeof normItem === 'string' ? normItem.match(ARG_FLAG_RE) : null);
          if (flagMatch && isSecretArgFlag(flagMatch[1])) {
            if (flagMatch[2] !== undefined) return `${flagMatch[1]}=[REDACTED]`;
            redactNext = true;
            return flagMatch[1];
          }
          return normItem;
        });
      }

      /** @type {Record<string, any>} */
      const out = {};
      for (const [rawKey, childVal] of Object.entries(node)) {
        if (childVal === undefined || typeof childVal === 'function' || typeof childVal === 'symbol') {
          continue;
        }
        const safeKey = redactSensitiveOutput(rawKey, redactOpts);
        if (DISALLOWED_OBJECT_KEYS.has(safeKey)) continue;

        // Blanket-redact values inside raw env / headers maps so opaque secrets never leak
        if ((SECRET_CONTAINER_KEYS.has(rawKey) || SECRET_CONTAINER_KEYS.has(safeKey)) && isPlainObject(childVal)) {
          /** @type {Record<string, string>} */
          const scrubbedMap = {};
          for (const mapKey of Object.keys(childVal)) {
            const safeMapKey = redactSensitiveOutput(mapKey, redactOpts);
            if (DISALLOWED_OBJECT_KEYS.has(safeMapKey)) continue;
            scrubbedMap[safeMapKey] = '[REDACTED]';
          }
          out[safeKey] = scrubbedMap;
          continue;
        }

        if (!(SAFE_METADATA_KEYS.has(rawKey) && safeKey === rawKey) && (SECRET_KEY_NAME_RE.test(rawKey) || SECRET_KEY_NAME_RE.test(safeKey))) {
          if (childVal === null || typeof childVal === 'boolean' || (isTokenCountField(rawKey, childVal) && isTokenCountField(safeKey, childVal))) {
            out[safeKey] = childVal;
          } else if (Array.isArray(childVal)) {
            out[safeKey] = ['[REDACTED]'];
          } else {
            out[safeKey] = '[REDACTED]';
          }
          continue;
        }

        out[safeKey] = walk(childVal, depth + 1);
      }
      return out;
    } finally {
      seen.delete(node);
    }
  };

  return walk(value, 0);
}

const HARNESS_SCALAR_KEYS = [
  'id',
  'tier',
  'name',
  'vendor',
  'category',
  'description',
  'homepage',
  'githubRepo',
  'brewCask',
  'brewFormula',
  'wingetId',
  'scoopPackage',
  'pypiPackage',
  'popularRank',
  'installed',
  'ignored',
  'pinnedVersion',
  'inPath',
  'shimOnly',
  'activePath',
  'activeDir',
  'activeCommand',
  'installedVersion',
  'latestVersion',
  'status',
  'updateStatus',
  'fromVersionCache',
  'needsLiveProbe',
  'cachedCheckedAt',
  'source',
  'packageManager',
  'packageName',
  'brewKind',
  'brewPrefix',
  'scoopScope',
  'localPackageManager',
  'managedByApp',
  'npmPackage',
  'npmPrefix',
  'packageDir',
  'arch',
  'hostArch',
  'archStatus',
  'archMismatch',
  'archLabel',
  'archNote',
  'arm64NativeStatus',
  'arm64Note',
  'sizeBytes',
  'health',
  'healthNote',
  'healthDetail',
  'stars',
];
const HARNESS_STRING_ARRAY_KEYS = ['commands', 'npmPackages', 'platforms', 'arm64NotePlatforms'];
const HARNESS_ACTION_KEYS = [
  'doctorAction',
  'defaultInstall',
  'updateAction',
  'repairAction',
  'removeAction',
  'addToPathAction',
  'fixArchAction',
];
const DISCOVER_SCALAR_KEYS = [
  'id',
  'key',
  'tier',
  'name',
  'vendor',
  'category',
  'discoverKind',
  'via',
  'description',
  'homepage',
  'githubRepo',
  'installed',
  'alreadyInstalled',
  'inPath',
  'installedVersion',
  'latestVersion',
  'status',
  'source',
  'packageManager',
  'health',
  'stars',
  'starDelta7d',
  'starDelta30d',
  'lastPushedAt',
  'addedAt',
  'archived',
  'isNew',
  'isTrending',
  'isStale',
  'velocityLabel',
  'worksWithLabel',
  'popularRank',
  'brewCask',
  'brewFormula',
  'wingetId',
  'scoopPackage',
  'pypiPackage',
  'npmPackage',
  'npmPkg',
  'checkCmd',
  'desktopId',
  'skillRepo',
  'skillSelector',
  'skillCategory',
  'skillCategoryLabel',
  'skillCategoryShortLabel',
  'partialMatch',
  'language',
  'arm64NativeStatus',
  'arm64Note',
];

/**
 * Strictly read-only MCP tool catalog with JSON Schema input validation and MCP ToolAnnotations.
 */
export const MCP_TOOL_DEFINITIONS = Object.freeze([
  Object.freeze({
    name: 'hm_status',
    title: 'Harness Manager Status',
    description:
      'Inspect installed AI coding harnesses, cached latest versions, leftover artifacts, optional companion desktop apps, utilities, and ecosystem counts (strictly read-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        outdatedOnly: flag, installedOnly: flag, harness: textFilter, fields: fieldList(HARNESS_SCALAR_KEYS),
        includeDesktop: {
          type: 'boolean',
          description: 'Include companion AI desktop app detection (default: false).',
        },
        includeUtilities: {
          type: 'boolean',
          description: 'Include installed utilities (default: false with a harness filter or fields, otherwise true).',
        },
        includeEcosystemSummary: {
          type: 'boolean',
          description: 'Include ecosystem counts (default: false with a harness filter or fields, otherwise true).',
        },
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }),
  }),
  Object.freeze({
    name: 'hm_doctor',
    title: 'Harness Manager Doctor',
    description:
      'Run read-only diagnostic health checks across harnesses, configs, auth presence, and ecosystem, or run a fast repo-only project audit (strictly read-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        ...doctorOptions,
        project: {
          type: 'boolean',
          description: 'Run a fast, repo-only project audit without scanning home directories or WSL (default: false).',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: 'Local workspace/repository directory path to inspect.',
        },
        includeDesktop: {
          type: 'boolean',
          description: 'Include companion desktop app checks during host diagnostics (default: false).',
        },
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }),
  }),
  Object.freeze({
    name: 'hm_ecosystem',
    title: 'Harness Manager Ecosystem',
    description:
      'Inspect local MCP servers (and cross-harness sync groups), agent skills, Language Servers (LSPs), configs/auth presence, rules, and hooks (strictly read-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        ...summaryOptions,
        section: {
          type: 'string',
          enum: ['all', 'mcp', 'skills', 'lsp', 'configs', 'rules', 'hooks'],
          description: 'Optional ecosystem section filter (default: "all").',
        },
        cwd: {
          type: 'string',
          minLength: 1,
          maxLength: 1024,
          description: 'Optional local workspace directory for workspace-scoped rules and MCP detection.',
        },
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }),
  }),
  Object.freeze({
    name: 'hm_discover',
    title: 'Harness Manager Discover Catalog',
    description:
      'Browse the bundled or locally cached Discover catalog of AI harnesses, desktop apps, utilities, MCP servers, skills, and LSPs (strictly read-only, offline/cache-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        query: textFilter, notInstalledOnly: flag, fields: fieldList(DISCOVER_SCALAR_KEYS),
        kind: {
          type: 'string',
          enum: ['all', 'new', 'cli', 'apps', 'utils', 'mcp', 'skills', 'lsp'],
          description: 'Category filter (default: "all").',
        },
        category: {
          type: 'string',
          enum: ['all', 'workflow', 'writing', 'frontend', 'backend', 'cloud', 'security', 'testing', 'ai'],
          description: 'Skill category slug filter (only applies when kind is "all" or "skills").',
        },
        onlyNew: {
          type: 'boolean',
          description: 'Filter to recently added or trending non-archived entries (default: false).',
        },
        trending: {
          type: 'boolean',
          description: 'Sort entries by star momentum / velocity (default: false).',
        },
        limit: {
          type: 'integer',
          minimum: 0,
          maximum: 500,
          description: 'Maximum items per category (0 for unlimited; default: 20).',
        },
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }),
  }),
  Object.freeze({
    name: 'hm_ps',
    title: 'Harness Manager Running Processes',
    description:
      'List live running AI coding harnesses, companion desktop apps, and WSL2 VM RAM usage without waking stopped WSL distros (strictly read-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {},
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }),
  }),
  Object.freeze({
    name: 'hm_backups_list',
    title: 'Harness Manager Backups List',
    description:
      'List local harness-mgr configuration and skill backup snapshots and compressed store metadata (strictly read-only, secret-redacted).',
    inputSchema: Object.freeze({
      type: 'object',
      properties: {
        limit: {
          type: 'integer',
          minimum: 1,
          maximum: 500,
          description: 'Maximum number of snapshots to return (default: all).',
        },
      },
      additionalProperties: false,
    }),
    annotations: Object.freeze({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    }),
  }),
  ...MCP_EXTRA_READ_TOOL_DEFINITIONS,
]);

export { MCP_WRITE_TOOL_DEFINITIONS, MCP_WRITE_TOOL_NAMES };

/**
 * Project Doctor diagnostics to explicit safe JSON fields (matching `hm doctor --json`).
 *
 * @param {any} diagnostics
 * @returns {Record<string, any>}
 */
export function projectDoctorDiagnostics(diagnostics) {
  const items = (diagnostics?.items || []).map((item) => {
    // A hook finding embeds the hook's raw command line in its text; `hm_ecosystem` hides it.
    const hookCommand = typeof item?.hook?.command === 'string' ? item.hook.command.trim() : '';
    /** @param {unknown} text */
    const withoutHookCommand = (text) => {
      if (!hookCommand || typeof text !== 'string' || !text.includes(hookCommand)) return text ?? null;
      return text.split(` — ${hookCommand}`).join('').split(hookCommand).join('(command hidden)');
    };
    const harnessObj = item?.harness && typeof item.harness === 'object' ? item.harness : null;
    const harnessStr = typeof item?.harness === 'string' ? item.harness : null;
    return {
      key: item?.key ?? null,
      kind: item?.kind ?? null,
      fixTier: item?.fixTier || getItemFixTier(item),
      severity: item?.severity ?? null,
      title: withoutHookCommand(item?.title),
      subtitle: withoutHookCommand(item?.subtitle),
      detail: withoutHookCommand(item?.detail),
      harnessId: harnessObj?.id || item?.harnessId || harnessStr || null,
      harnessName: harnessObj?.name || null,
      ...(Array.isArray(item?.harnessIds) ? { harnessIds: pickStringArray(item.harnessIds) } : {}),
      path: item?.path || null,
      // The cached-only harness scan never measures duplicate installs (it reports 0).
      sizeBytes: item?.kind === 'duplicate' && !item?.sizeBytes ? null : (item?.sizeBytes ?? null),
      ...(Array.isArray(item?.cleanupCommands)
        ? {
            cleanupCommands: item.cleanupCommands.map((cmd) => ({
              role: cmd?.role ?? null,
              installType: cmd?.installType ?? null,
              path: cmd?.path ?? null,
              command: cmd?.command ?? null,
              note: cmd?.note ?? null,
            })),
          }
        : {}),
      ...(item?.cloudProvider ? { cloudProvider: item.cloudProvider } : {}),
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
    active: projectHmInstallEntry(diagnostics?.hmInstall?.active),
    shadowed: (diagnostics?.hmInstall?.shadowed || []).map(projectHmInstallEntry),
    isShadowed: Boolean(diagnostics?.hmInstall?.isShadowed),
    cleanupCommands: (diagnostics?.hmInstall?.cleanupCommands || []).map((cmd) => ({
      role: cmd?.role ?? null,
      installType: cmd?.installType ?? null,
      path: cmd?.path ?? null,
      command: cmd?.command ?? null,
      note: cmd?.note ?? null,
    })),
    cloudSync: diagnostics?.hmInstall?.cloudSync
      ? {
          provider: diagnostics.hmInstall.cloudSync.provider ?? null,
          matchedSegment: diagnostics.hmInstall.cloudSync.matchedSegment ?? null,
          path: diagnostics.hmInstall.cloudSync.path ?? null,
        }
      : null,
  };

  const authPresence = {
    harnesses: (diagnostics?.authPresence?.harnesses || []).map((ah) => ({
      id: ah?.id ?? null,
      name: ah?.name ?? null,
      present: Boolean(ah?.present),
      status: ah?.status || (ah?.present ? 'present' : 'missing'),
      hasAuthFile: Boolean(ah?.hasAuthFile),
      hasEnvKey: Boolean(ah?.hasEnvKey),
      expectedEnvVars: Array.isArray(ah?.expectedEnvVars) ? [...ah.expectedEnvVars] : [],
      sources: Array.isArray(ah?.sources) ? [...ah.sources] : [],
    })),
    envVars: (diagnostics?.authPresence?.envVars || []).map((ev) => ({
      name: ev?.name ?? null,
      harnessId: ev?.harnessId ?? null,
      label: ev?.label ?? null,
      present: Boolean(ev?.present),
      status: ev?.status || (ev?.present ? 'present' : 'missing'),
    })),
    conflicts: (diagnostics?.authPresence?.conflicts || []).map((cf) => ({
      harnessId: cf?.harnessId ?? null,
      envVar: cf?.envVar ?? null,
    })),
    overrides: (diagnostics?.authPresence?.overrides || []).map((ov) => ({
      name: ov?.name ?? null,
      kind: ov?.kind ?? null,
      harnessId: ov?.harnessId ?? null,
      label: ov?.label ?? null,
      active: Boolean(ov?.active),
      target: ov?.target ?? null,
    })),
    items: (diagnostics?.authPresence?.items || []).map((it) => ({
      harnessId: it?.auth?.id || it?.harness?.id || it?.harnessId || null,
      harnessName: it?.auth?.name || it?.harness?.name || it?.harnessName || null,
      hasAuthFile: Boolean(it?.auth?.hasAuthFile ?? it?.hasAuthFile),
      envVarsPresent: Array.isArray(it?.auth?.sources)
        ? it.auth.sources.filter((s) => s !== 'auth file')
        : Array.isArray(it?.envVarsPresent)
          ? [...it.envVarsPresent]
          : [],
      authenticated: Boolean(it?.auth?.present ?? it?.authenticated),
    })),
  };

  // A custom harness's doctor label is user-typed (or generated from its command and every
  // argument). Only a built-in harness's own catalog label is returned.
  const nativeDoctorTargets = (diagnostics?.nativeDoctorTargets || []).map((t) => {
    const ownLabel = t?.harness?.doctorAction?.label;
    const builtIn = isPlainObject(t?.harness) && t.harness.custom !== true;
    return {
      id: t?.id ?? null,
      name: t?.name ?? null,
      command: builtIn && typeof ownLabel === 'string' && ownLabel.trim() ? ownLabel : CUSTOM_ACTION_LABEL,
    };
  });

  return {
    mode: 'host',
    summary: diagnostics?.summary || { errors: 0, warnings: 0, info: 0, total: items.length },
    items,
    hmInstall,
    authPresence,
    nativeDoctorTargets,
  };
}

const RECORD_ACTION_SCALAR_KEYS = ['label', 'cmd', 'type', 'filePath', 'dir', 'cwd'];
const CUSTOM_ACTION_SCALAR_KEYS = ['type'];
const CUSTOM_ACTION_LABEL = 'Custom command (hidden)';
// Interpreters that take a whole command line as ONE argument (`bash -lc "<line>"`): the line is
// free text (`updateOverrides`, `wslInstall`) and the action's `label` normally repeats it.
const SHELL_LINE_CMD_RE = /^(?:(?:ba|z|da|k|fi|a)?sh|cmd|powershell|pwsh|wsl)(?:\.exe)?$/i;
const LATEST_SOURCE_SCALAR_KEYS = ['type', 'pkg', 'repo'];
const DUPLICATE_SCALAR_KEYS = [
  'command',
  'path',
  'dir',
  'prefix',
  'source',
  'npmPackage',
  'packageDir',
  'version',
  'offPath',
  'sizeBytes',
  'reason',
];
const DESKTOP_APP_SCALAR_KEYS = [
  'id',
  'name',
  'vendor',
  'category',
  'harnessId',
  'homepage',
  'description',
  'installed',
  'version',
  'source',
  'installPath',
  'bundleId',
  'arch',
  'hostArch',
  'archStatus',
  'archMismatch',
  'archLabel',
  'archNote',
  'arm64Note',
];
const DISCOVER_STRING_ARRAY_KEYS = ['commands', 'npmPackages', 'platforms', 'worksWith', 'mcpNames', 'skillIds'];
const DISCOVER_ACTION_KEYS = ['defaultInstall', 'install', 'installWin', 'installMac', 'doctorAction'];

/**
 * Copy only allowlisted keys whose value is a JSON scalar (string, finite number, boolean, null).
 *
 * @param {any} rec
 * @param {readonly string[]} keys
 * @returns {Record<string, any>}
 */
function pickScalarFields(rec, keys) {
  /** @type {Record<string, any>} */
  const out = {};
  if (!rec || typeof rec !== 'object') return out;
  for (const key of keys) {
    if (!Object.prototype.hasOwnProperty.call(rec, key)) continue;
    const val = rec[key];
    if (val === null || typeof val === 'string' || typeof val === 'boolean') out[key] = val;
    else if (typeof val === 'number' && Number.isFinite(val)) out[key] = val;
  }
  return out;
}

/**
 * @param {unknown} val
 * @returns {string[]}
 */
function pickStringArray(val) {
  return Array.isArray(val) ? val.filter((x) => typeof x === 'string') : [];
}

/**
 * A user-defined record (a `customHarnesses` entry) carries installer text the user typed, which
 * can embed credentials. `getEffectiveCatalog()` flags every such entry `custom: true`.
 *
 * @param {any} rec
 * @returns {boolean}
 */
function isCustomRecord(rec) {
  return Boolean(rec) && typeof rec === 'object' && rec.custom === true;
}

/**
 * Project an install/update/doctor action onto `{ label, cmd, ... }` scalars. Raw `args` are never
 * copied: an action can carry arbitrary CLI flags (`-p <password>`) that no flag-name heuristic
 * reliably recognizes.
 *
 * A custom record's action gets a fixed label and no command text: its `label` is usually the raw
 * installer line itself (`wslInstall` is copied into `label` and into `bash -lc <line>`).
 *
 * The same applies to any shell-line action (`bash -lc <line>`, e.g. a `updateOverrides` command
 * on a built-in harness) unless its label is exactly the built-in catalog's public `wslInstall`.
 *
 * @param {any} action
 * @param {boolean} [custom]
 * @param {string | null} [publicCommand] The record's built-in catalog `wslInstall`, if any.
 * @returns {Record<string, any> | null}
 */
function projectRecordAction(action, custom = false, publicCommand = null) {
  if (!isPlainObject(action)) return null;
  const isShellLine =
    typeof action.cmd === 'string' && SHELL_LINE_CMD_RE.test(action.cmd.trim().split(/[\\/]/).pop() || '');
  const isPublicLine = publicCommand !== null && action.label === publicCommand;
  if (custom || (isShellLine && !isPublicLine)) {
    return { ...pickScalarFields(action, CUSTOM_ACTION_SCALAR_KEYS), label: CUSTOM_ACTION_LABEL, cmd: null };
  }
  return pickScalarFields(action, RECORD_ACTION_SCALAR_KEYS);
}

/**
 * Shared allowlist projection for harness and discover records. Unknown properties (for example a
 * `customHarnesses` entry carrying its own `auth` field) are dropped before redaction.
 *
 * @param {any} rec
 * @param {{ scalars: readonly string[], arrays: readonly string[], actions: readonly string[] }} spec
 * @returns {Record<string, any>}
 */
function projectCatalogRecord(rec, spec) {
  const out = pickScalarFields(rec, spec.scalars);
  if (!rec || typeof rec !== 'object') return out;
  const custom = isCustomRecord(rec);
  if (custom) out.custom = true;
  // The built-in catalog's `wslInstall` is public; a custom record's is user-typed command text.
  else if (rec.wslInstall === null || typeof rec.wslInstall === 'string') out.wslInstall = rec.wslInstall;
  const publicCommand = !custom && typeof rec.wslInstall === 'string' && rec.wslInstall.trim() ? rec.wslInstall : null;
  for (const key of spec.arrays) {
    if (Array.isArray(rec[key])) out[key] = pickStringArray(rec[key]);
    else if (rec[key] === null) out[key] = null;
  }
  for (const key of spec.actions) {
    if (rec[key] !== undefined) out[key] = projectRecordAction(rec[key], custom, publicCommand);
  }
  if (rec.latestSource !== undefined) {
    out.latestSource = isPlainObject(rec.latestSource)
      ? pickScalarFields(rec.latestSource, LATEST_SOURCE_SCALAR_KEYS)
      : null;
  }
  return out;
}

/**
 * @param {any} app
 * @returns {Record<string, any>}
 */
function projectDesktopAppRecord(app) {
  return pickScalarFields(app, DESKTOP_APP_SCALAR_KEYS);
}

/**
 * Project a scanned harness onto the explicit allowlist of known diagnostic fields.
 *
 * @param {any} harness
 * @returns {Record<string, any>}
 */
export function projectHarnessRecord(harness) {
  const out = projectCatalogRecord(harness, {
    scalars: HARNESS_SCALAR_KEYS,
    arrays: HARNESS_STRING_ARRAY_KEYS,
    actions: HARNESS_ACTION_KEYS,
  });
  for (const key of ['duplicates', 'npmInstalls']) {
    if (Array.isArray(harness?.[key])) {
      out[key] = harness[key].map((/** @type {any} */ d) => pickScalarFields(d, DUPLICATE_SCALAR_KEYS));
    }
  }
  if (Array.isArray(harness?.desktopApps)) out.desktopApps = harness.desktopApps.map(projectDesktopAppRecord);
  if (isPlainObject(harness?.desktopApp)) out.desktopApp = projectDesktopAppRecord(harness.desktopApp);
  return out;
}

/**
 * The cached-only harness scan skips size measurement and reports `sizeBytes: 0`. Report `null`
 * (unmeasured) so a client cannot mistake it for an empty install.
 *
 * @param {Record<string, any>} record Projected harness record (mutated).
 * @returns {Record<string, any>}
 */
function markSizesUnmeasured(record) {
  if ('sizeBytes' in record) record.sizeBytes = null;
  for (const key of ['duplicates', 'npmInstalls']) {
    for (const entry of Array.isArray(record[key]) ? record[key] : []) {
      if ('sizeBytes' in entry) entry.sizeBytes = null;
    }
  }
  return record;
}

const MCP_ENDPOINT_URL_RE = /^(?:https?|wss?):\/\//i;
const MCP_ENDPOINT_URL_KEYS = new Set(['url', 'target']);

/**
 * Reduce an HTTP(S)/WS(S) MCP endpoint URL to its origin (`scheme://host[:port]`). The path, query,
 * fragment, and userinfo of a remote MCP endpoint are often opaque capability tokens.
 *
 * @param {unknown} val
 * @returns {unknown}
 */
export function mcpEndpointOrigin(val) {
  if (typeof val !== 'string') return val;
  const text = val.trim();
  if (!MCP_ENDPOINT_URL_RE.test(text)) return val;
  try {
    const parsed = new URL(text);
    if (parsed.host) return `${parsed.protocol}//${parsed.host}`;
  } catch { /* unparseable URL falls back to redacted placeholder below */ }
  return '(redacted url)';
}

/**
 * Deep-copy MCP server / group records with every `url` and `target` endpoint reduced to its origin
 * (covers the `entries` nested inside each `mcpGroups` item).
 *
 * @param {any} value
 * @param {number} [depth]
 * @returns {any}
 */
function stripMcpEndpointPaths(value, depth = 0) {
  if (depth > MAX_REDACT_DEPTH) return null;
  if (Array.isArray(value)) return value.map((item) => stripMcpEndpointPaths(item, depth + 1));
  if (!value || typeof value !== 'object') return value;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(value)) {
    out[key] = MCP_ENDPOINT_URL_KEYS.has(key) ? mcpEndpointOrigin(val) : stripMcpEndpointPaths(val, depth + 1);
  }
  return out;
}

// Leading `NAME=value` environment assignments of a shell command line.
const HOOK_ENV_ASSIGNMENT_RE = /^[A-Za-z_][A-Za-z0-9_]*=/;
const HOOK_COMMAND_KEYS = ['command', 'url'];
const HOOK_EMBEDDED_URL_RE = /(?:https?|wss?):\/\/[^\s"'<>`]+/gi;

/**
 * Reduce a hook command line to its executable basename. Arguments, environment assignments,
 * and the directory are dropped: a hook's argv routinely carries tokens (`--api-key <opaque>`,
 * `curl -H "Authorization: ..."`) that no pattern reliably recognizes.
 *
 * @param {string} commandLine
 * @returns {string}
 */
function hookCommandBasename(commandLine) {
  const REDACTED = '(redacted command)';
  // Shell words: runs of double-quoted, single-quoted, backslash-escaped, or plain characters.
  const WORD_RE = /(?:"(?:\\[\s\S]|[^"\\])*"|'[^']*'|\\[\s\S]|[^\s"'\\])+/g;
  const text = commandLine.trim();
  const words = text.match(WORD_RE) || [];
  // Fail closed when the words do not cover the whole line (unbalanced quote, trailing backslash).
  if (words.length === 0 || text.replace(WORD_RE, '').trim() !== '') return REDACTED;
  const exeIndex = words.findIndex((word) => !HOOK_ENV_ASSIGNMENT_RE.test(word));
  if (exeIndex < 0) return REDACTED;
  const exe = words[exeIndex];
  // A substitution or grouping in a leading assignment (`A=$(printf x) cmd`) splits across words,
  // so the word after it is not the executable.
  if (words.slice(0, exeIndex).some((word) => /[`$(){}<>|&;]/.test(word))) return REDACTED;
  // Substitutions and expansions cannot be resolved here; never guess at them.
  const bare = exe.replace(/["']/g, '');
  const isWindowsPath = /^(?:[A-Za-z]:[\\/]|\\\\)/.test(bare);
  if (/[`$(){}<>|&;]/.test(exe) || (!isWindowsPath && exe.includes('\\'))) return REDACTED;
  if (MCP_ENDPOINT_URL_RE.test(bare)) return /** @type {string} */ (mcpEndpointOrigin(bare));
  const base = bare.split(/[\\/]/).filter(Boolean).pop() || '';
  // A bare word with `=`/`:`/`@` and no path separator may itself be an inline secret.
  return base && !/[=:@\s]/.test(base) ? base : REDACTED;
}

/**
 * Project one hook / plugin record: an HTTP(S)/WS(S) hook keeps only its origin
 * (`scheme://host[:port]`), an executable hook keeps only the command basename.
 *
 * @param {any} hook
 * @returns {any}
 */
export function projectHookRecord(hook) {
  if (!isPlainObject(hook)) return hook;
  /** @type {Record<string, any>} */
  const out = {};
  for (const [key, val] of Object.entries(hook)) {
    if (key.startsWith('_')) continue;
    if (!HOOK_COMMAND_KEYS.includes(key) || typeof val !== 'string' || !val.trim()) {
      // Any other text field (a plugin `name` is its download spec) keeps only the origin of a URL.
      out[key] =
        typeof val === 'string'
          ? val.replace(HOOK_EMBEDDED_URL_RE, (url) => /** @type {string} */ (mcpEndpointOrigin(url)))
          : val;
      continue;
    }
    out[key] = MCP_ENDPOINT_URL_RE.test(val.trim()) ? mcpEndpointOrigin(val) : hookCommandBasename(val);
  }
  return out;
}

// Part of the `hm discover --json` item contract even when `null`.
const DISCOVER_NULLABLE_CONTRACT_KEYS = new Set(['platforms', 'worksWith']);

/**
 * Project a discover catalog item onto the explicit allowlist of known diagnostic fields.
 * To keep results small, `null` and empty-string values are omitted, and so are the per-platform
 * installers when `defaultInstall` (the one resolved for this host) is present.
 *
 * @param {any} item
 * @returns {Record<string, any>}
 */
export function projectDiscoverRecord(item) {
  const out = projectCatalogRecord(item, {
    scalars: DISCOVER_SCALAR_KEYS,
    arrays: DISCOVER_STRING_ARRAY_KEYS,
    actions: DISCOVER_ACTION_KEYS,
  });
  if (out.defaultInstall) {
    for (const key of ['install', 'installWin', 'installMac']) delete out[key];
  }
  for (const [key, val] of Object.entries(out)) {
    if ((val === null || val === '') && !DISCOVER_NULLABLE_CONTRACT_KEYS.has(key)) delete out[key];
  }
  return out;
}

const PROJECT_AUDIT_MODULE_URL = new URL('./project-audit.js', import.meta.url);
const PROJECT_AUDIT_WORKER_KILL_MS = 250;
// ES-module worker with an explicit format (a `data:text/javascript` URL), independent of the
// parent's `--input-type`: runs the audit off the protocol event loop and aborts it on request.
const PROJECT_AUDIT_WORKER_SOURCE = `
import { parentPort, workerData } from 'node:worker_threads';
const ctrl = new AbortController();
parentPort.on('message', (msg) => {
  if (msg === 'abort') ctrl.abort(new Error('Cancelled by client'));
});
import(workerData.moduleUrl)
  .then((mod) => mod.runProjectDoctorAudit({ ...workerData.opts, signal: ctrl.signal }))
  .then(
    (audit) => parentPort.postMessage({ ok: true, audit }),
    (err) => parentPort.postMessage({ ok: false, error: String((err && err.message) || err) })
  )
  .finally(() => parentPort.close());
`;

/**
 * Run the repo-only project audit in a short-lived worker thread: its file walk is synchronous, so
 * in-process it would block pings and cancellations. On abort the worker aborts its Git
 * subprocesses, then is terminated (which also interrupts a synchronous file walk). Falls back to
 * the in-process audit when a worker cannot be started.
 *
 * @param {Record<string, any>} auditOpts
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<any>}
 */
export function runProjectAuditInWorker(auditOpts, signal) {
  const cancelled = () => (signal?.reason instanceof Error ? signal.reason : new Error('Cancelled by client'));
  if (signal?.aborted) return Promise.reject(cancelled());
  /** @type {Worker} */
  let worker;
  try {
    worker = new Worker(new URL(`data:text/javascript,${encodeURIComponent(PROJECT_AUDIT_WORKER_SOURCE)}`), {
      workerData: { moduleUrl: PROJECT_AUDIT_MODULE_URL.href, opts: auditOpts },
    });
  } catch {
    return runProjectDoctorAudit({ ...auditOpts, signal });
  }
  return new Promise((resolve, reject) => {
    let settled = false;
    /** @param {() => void} fn */
    const settle = (fn) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener('abort', onAbort);
      fn();
    };
    const onAbort = () => {
      try {
        worker.postMessage('abort');
      } catch { /* worker already terminated; kill timer handles leftovers */ }
      // Not settled here: the tool-call slot stays occupied until the worker is really gone.
      const killTimer = setTimeout(() => void worker.terminate().catch(() => {}), PROJECT_AUDIT_WORKER_KILL_MS);
      worker.once('exit', () => clearTimeout(killTimer));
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
        else if (result?.ok) resolve(result.audit);
        else reject(new Error(result?.error || 'Project audit worker exited without a result.'));
      })
    );
  });
}

/**
 * Default strictly read-only tool handlers backed by core hm modules.
 *
 * Every scan is side-effect free: read-only config, read-only registry cache (no legacy
 * migration or cache re-keying), cached-only harness versions (no binary execution), and no
 * `version-cache.json` writes.
 *
 * @param {{ loadModule?: (key: keyof typeof MODULE_URLS) => Promise<any>, loadConfig?: () => Record<string, any>, getCwd?: () => string, runProjectDoctorAudit?: (opts: Record<string, any>) => Promise<any>, isWin?: boolean, resolveWslExe?: () => string | null, session?: any, allowWrite?: boolean, homeDir?: string, sessionToken?: string | null, now?: () => number }} [deps] Test seams & session options.
 * @returns {Record<string, (args: Record<string, any>, ctx: import('./mcp-server-protocol.js').ToolContext) => Promise<any>>}
 */
export function createDefaultToolHandlers(deps = {}) {
  const loadSiblingModule = typeof deps.loadModule === 'function' ? deps.loadModule : loadSiblingModuleDefault;
  const loadConfigReadOnly = typeof deps.loadConfig === 'function' ? deps.loadConfig : loadConfigReadOnlyDefault;
  const getProcessCwd = typeof deps.getCwd === 'function' ? deps.getCwd : () => process.cwd();
  const runProjectAudit =
    typeof deps.runProjectDoctorAudit === 'function'
      ? deps.runProjectDoctorAudit
      : (/** @type {Record<string, any>} */ { signal, ...auditOpts }) => runProjectAuditInWorker(auditOpts, signal);

  /**
   * Side-effect-free registry read (never falls back to migrating `loadConfig()` or re-keys caches).
   *
   * @param {Record<string, any>} cfg
   * @returns {Promise<any>}
   */
  const loadReadOnlyRegistry = async (cfg) => {
    const registryMod = await loadSiblingModule('registry');
    return registryMod.getActiveRegistry({ registryUrl: cfg?.registryUrl || undefined, readOnly: true });
  };

  /**
   * @param {string | undefined} rawCwd
   * @returns {Promise<string>}
   */
  const resolveValidatedLocalCwd = async (rawCwd) => {
    // The server's own working directory gets the same local-directory / UNC checks as an explicit `cwd`.
    const isDefault = rawCwd === undefined;
    const label = isDefault ? 'The server working directory' : 'Option "cwd"';
    // `.trim()` only rejects blank input: leading/trailing whitespace is significant in a POSIX path.
    const localPath = isDefault ? getProcessCwd() : rawCwd;
    if (typeof localPath !== 'string' || !localPath.trim()) {
      throw new Error(`${label} must be a non-empty local directory path.`);
    }
    const { isRemoteOrWslUncPath, resolveLocalPathSafe } = await loadSiblingModule('ecosystemShared');
    if (isRemoteOrWslUncPath(localPath)) {
      throw new Error(
        `${label} does not allow remote, UNC, or WSL network paths${isDefault ? '; pass an explicit local "cwd"' : ''}.`
      );
    }
    const resolved = resolveLocalPathSafe(localPath, { rejectProtectedAuth: false });
    if (!resolved?.ok || !resolved.path || !resolved.isDirectory) {
      throw new Error(`${label} must point to an existing local directory.`);
    }
    return resolved.path;
  };

  /** @param {string | undefined} rawCwd */
  const resolveToolCwd = (rawCwd) => resolveSessionDoctorCwd(rawCwd, deps.session, resolveValidatedLocalCwd);
  const resolveImplicitWorkspaceCwd = async () => {
    try { return await resolveToolCwd(undefined); } catch { return null; }
  };

  /**
   * @param {any} scannerMod
   * @param {Record<string, any>} cfg
   * @returns {any[]}
   */
  const scanArtifactsReadOnly = (scannerMod, cfg) => {
    const found = scannerMod.scanLeftoverArtifacts({ config: cfg });
    return Array.isArray(found) ? found : [];
  };

  /**
   * Host Doctor diagnostics from side-effect-free scans (cached-only versions, no cache writes).
   *
   * @param {string} targetCwd A validated local directory.
   * @param {boolean} includeDesktop
   * @param {AbortSignal | null | undefined} signal
   * @param {(step: number, message: string) => void} [progress]
   * @returns {Promise<any>} Raw `runDoctorDiagnostics` payload.
   */
  const collectHostDiagnostics = async (targetCwd, includeDesktop, signal, progress = undefined) => {
    progress?.(0, 'Scanning host');
    const cfg = loadConfigReadOnly();
    const [scannerMod, desktopMod, ecosystemMod, doctorWorkerMod] = await Promise.all([
      loadSiblingModule('scanner'),
      includeDesktop ? loadSiblingModule('desktop') : Promise.resolve(null),
      loadSiblingModule('ecosystem'),
      loadSiblingModule('doctorWorker'),
    ]);
    const registry = await loadReadOnlyRegistry(cfg);

    const [hostRes, desktopInfo, ecosystem] = await Promise.all([
      scannerMod.scanHostHarnesses({ config: cfg, useCachedInstalledOnly: true, skipCacheWrite: true, signal }),
      includeDesktop && desktopMod ? desktopMod.scanDesktopApps({ signal, noExec: true }) : Promise.resolve(null),
      ecosystemMod.scanEcosystemAsync({ cwd: targetCwd, registry, skipCacheWrite: true, signal }),
    ]);

    throwIfCancelled(signal);
    progress?.(1, 'Checking Doctor findings');
    // Worker-backed so a slow host audit never blocks the protocol event loop (cancellation,
    // ping, and other requests keep flowing); resolves `null` when aborted.
    const diagnostics = await doctorWorkerMod.runDoctorDiagnosticsAsync({
      harnesses: hostRes?.harnesses || [],
      artifacts: scanArtifactsReadOnly(scannerMod, cfg),
      ecosystem,
      desktopInfo, detectDesktopApps: includeDesktop,
      keepLatestOldBackup: cfg.keepLatestOldBackup !== false,
      cwd: targetCwd,
      signal,
    });
    throwIfCancelled(signal);
    if (!diagnostics) {
      throw new Error('Host doctor diagnostics did not complete.');
    }
    if (includeDesktop && desktopInfo) diagnostics.detectDesktopApps = true;
    progress?.(2, 'Host scan complete');
    return diagnostics;
  };

  /** @param {string} dir */
  const isRealDir = (dir) => {
    try {
      const st = fs.lstatSync(dir);
      return !st.isSymbolicLink() && st.isDirectory();
    } catch {
      return false;
    }
  };

  /**
   * Pending legacy migration: with no explicit store override and no canonical store on disk,
   * the pre-rename `harness-manager/backups` store is read in place (never migrated here).
   *
   * @param {string | null | undefined} storeDir The store the backup module resolved.
   * @returns {Promise<string | null>} The legacy store directory, or `null` to use `storeDir`.
   */
  const findPendingLegacyBackupDir = async (storeDir) => {
    // An explicit backup OR config directory disables the fallback: `migrateLegacyAppDirs` never
    // migrates config/backups when `HM_CONFIG_DIR` is set, so nothing is pending there.
    const hasStoreOverride = ['HM_BACKUP_DIR', 'HM_CONFIG_DIR'].some((name) => Boolean(process.env[name]?.trim()));
    if (hasStoreOverride || typeof storeDir !== 'string' || isRealDir(storeDir)) return null;
    const platformMod = await loadSiblingModule('platform');
    const canonicalStore = path.join(platformMod.getConfigDir(), 'backups');
    const legacyCfgDir = platformMod.getLegacyConfigDir();
    const legacyBackups = path.join(legacyCfgDir, 'backups');
    return path.resolve(storeDir) === path.resolve(canonicalStore) &&
      path.resolve(legacyBackups) !== path.resolve(canonicalStore) &&
      isRealDir(legacyCfgDir) &&
      isRealDir(legacyBackups)
      ? legacyBackups
      : null;
  };

  const runHostDiagnostics = async (args, signal) => {
    const targetCwd = await resolveToolCwd(args.cwd);
    const includeDesktop = args.includeDesktop === true;
    const diagnostics = await collectHostDiagnostics(targetCwd, includeDesktop, signal);
    const detectors = { desktop: Boolean(includeDesktop && diagnostics?.detectDesktopApps === true), nodeRuntime: Boolean(diagnostics?.nodeRuntime), liveProbes: Boolean(diagnostics?.liveProbes?.enabled || diagnostics?.summary?.liveProbesEnabled), liveHarnessProbe: false, workspace: Boolean(targetCwd) };
    return { diagnostics, targetCwd, detectors };
  };
  const extendedHandlers = createExtendedToolHandlers({
    loadSiblingModule, loadConfigReadOnly, loadReadOnlyRegistry,
    resolveValidatedLocalCwd: resolveToolCwd,
    resolveReadOnlyBackupDir: async (backupMod) => findPendingLegacyBackupDir(backupMod.getBackupStoreDir()),
    runHostDiagnostics, projectHookRecord, stripMcpEndpointPaths,
    homeDir: deps.homeDir, isWin: deps.isWin, resolveWslExe: deps.resolveWslExe,
  });
  const sessionHandlers = deps.session?.active
    ? createSessionToolHandlers({
        session: deps.session, allowWrite: deps.allowWrite === true, homeDir: deps.homeDir,
        token: deps.sessionToken ?? null, runHostDiagnostics, projectDoctorDiagnostics, now: deps.now,
      })
    : {};

  return {
    ...extendedHandlers,
    ...sessionHandlers,

    async hm_status(args, { signal }) {
      const cfg = loadConfigReadOnly();
      const includeDesktop = args.includeDesktop === true;
      const compact = Boolean(args.fields || args.harness || args.outdatedOnly || args.installedOnly);
      const includeUtilities = args.includeUtilities ?? !compact;
      const needVersions = !args.fields || args.outdatedOnly || args.fields.some(k =>
        ['installedVersion', 'latestVersion', 'updateStatus', 'cachedCheckedAt', 'fromVersionCache', 'stars', 'health', 'healthNote'].includes(k));
      const includeEcosystemSummary = args.includeEcosystemSummary ?? !compact;

      const [scannerMod, desktopMod, utilitiesMod, ecosystemMod, versionsMod] = await Promise.all([
        loadSiblingModule('scanner'),
        includeDesktop ? loadSiblingModule('desktop') : Promise.resolve(null),
        includeUtilities ? loadSiblingModule('utilities') : Promise.resolve(null),
        includeEcosystemSummary ? loadSiblingModule('ecosystem') : Promise.resolve(null),
        needVersions ? loadSiblingModule('versions') : null,
      ]);
      const registry = includeUtilities || includeEcosystemSummary ? await loadReadOnlyRegistry(cfg) : null;
      const workspaceCwd = includeUtilities || includeEcosystemSummary ? await resolveImplicitWorkspaceCwd() : null;

      const [hostRes, desktopInfo, utilities, ecosystem] = await Promise.all([
        scannerMod.scanHostHarnesses({ config: cfg, ...(args.harness ? { onlyIds: [args.harness] } : {}), useCachedInstalledOnly: true, skipCacheWrite: true, signal }),
        includeDesktop && desktopMod ? desktopMod.scanDesktopApps({ signal, noExec: true }) : Promise.resolve(null),
        includeUtilities && utilitiesMod
          ? utilitiesMod
              // `cacheOnly`: versions come from npm shim manifests / version-cache.json only; a PATH
              // wrapper for `rg`, `jq`, etc. is never executed.
              .getInstalledUtilitiesAsync({ cwd: workspaceCwd, registry, cacheOnly: true, skipCacheWrite: true, signal })
              .then(async (utils) => {
                if (signal?.aborted) return utils;
                await utilitiesMod.checkUtilityLatestVersions(utils, { force: false, cacheOnly: true, signal });
                return utils;
              })
          : Promise.resolve([]),
        includeEcosystemSummary && ecosystemMod
          ? ecosystemMod.scanEcosystemAsync({ cwd: workspaceCwd, registry, skipCacheWrite: true, signal })
          : Promise.resolve(null),
      ]);

      const harnesses = Array.isArray(hostRes?.harnesses) ? hostRes.harnesses : [];
      // The cached-only harness scan always returns `artifacts: []`; scan leftovers separately (fs reads only).
      const artifacts = compact ? [] : scanArtifactsReadOnly(scannerMod, cfg);
      versionsMod?.hydrateHarnessesFromVersionCache(harnesses);
      if (desktopInfo && desktopMod) {
        desktopMod.attachDesktopApps(harnesses, desktopInfo);
      }

      const matches = harnesses.filter(h => (!args.harness || h.id?.toLowerCase() === args.harness.toLowerCase()) &&
        (!args.installedOnly || h.installed) && (!args.outdatedOnly || h.updateStatus === 'outdated'));
      const times = matches.map(h => h.cachedCheckedAt).filter(Number.isFinite);
      return {
        ...counts(harnesses.length, matches.length, matches.length),
        cache: { cacheOnly: true, oldestCheckedAt: times.length ? Math.min(...times) : null,
          unknownCount: matches.length - times.length },
        harnesses: matches.map(h => selectFields(markSizesUnmeasured(projectHarnessRecord(h)), args.fields)),
        artifacts,
        desktopApps: (Array.isArray(desktopInfo?.installed) ? desktopInfo.installed : []).map(projectDesktopAppRecord),
        utilities: Array.isArray(utilities) ? utilities : [],
        ecosystemSummary: ecosystem
          ? {
              mcps: ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0,
              skills: ecosystem.skills?.length || 0,
              lsps: ecosystem.lsps?.length || 0,
              hooks: ecosystem.hooks?.length || 0,
              rules: ecosystem.rules?.length || 0,
            }
          : null,
      };
    },

    async hm_doctor(args, { signal, progress }) {
      const targetCwd = await resolveToolCwd(args.cwd);
      if (args.project === true) {
        if (!targetCwd) throw new Error('Project audit requires an explicit local "cwd" inside a host-scoped troubleshooting session.');
        throwIfCancelled(signal);
        const audit = await runProjectAudit({
          cwd: targetCwd,
          format: 'json',
          ci: false,
          failOn: 'error',
          signal,
        });
        throwIfCancelled(signal);
        return doctorResult({
          mode: 'project',
          ok: audit.exitCode === 0,
          cwd: audit.cwd,
          gitRoot: audit.gitRoot ?? null,
          summary: audit.summary,
          items: audit.items || [],
        }, args);
      }

      const host = await collectHostDiagnostics(targetCwd, args.includeDesktop === true, signal, progress);
      return doctorResult(projectDoctorDiagnostics(host), args);
    },

    async hm_ecosystem(args, { signal }) {
      const targetCwd = await resolveToolCwd(args.cwd);
      const ecosystemMod = await loadSiblingModule('ecosystem');
      const registry = await loadReadOnlyRegistry(loadConfigReadOnly());
      const eco = await ecosystemMod.scanEcosystemAsync({ cwd: targetCwd, registry, skipCacheWrite: true, signal });

      return ecosystemResult(eco, args, stripMcpEndpointPaths, projectHookRecord);
    },

    async hm_discover(args, { signal }) {
      const cfg = loadConfigReadOnly();
      const rawKind = typeof args.kind === 'string' ? args.kind : 'all';
      const kindMap = {
        all: 'all',
        new: 'new',
        cli: 'cli',
        apps: 'app',
        utils: 'utility',
        mcp: 'mcp',
        skills: 'skill',
        lsp: 'lsp',
      };
      const normFilter = kindMap[rawKind] || 'all';
      const rawCategory = typeof args.category === 'string' ? args.category : null;
      if (rawCategory && rawCategory !== 'all' && normFilter !== 'all' && normFilter !== 'skill') {
        throw new Error('Option "category" only applies when kind is "all" or "skills".');
      }
      const effectiveFilter = rawCategory && rawCategory !== 'all' && normFilter === 'all' ? 'skill' : normFilter;
      const limit = typeof args.limit === 'number' ? args.limit : 20;
      const onlyNew = args.onlyNew === true;
      const trending = args.trending === true;

      const needsHarnesses = effectiveFilter === 'all' || effectiveFilter === 'cli' || effectiveFilter === 'new';
      // Match `hm discover`: scan desktop apps whenever the filter can return apps so `alreadyInstalled` is accurate.
      const needsDesktop =
        (effectiveFilter === 'all' || effectiveFilter === 'app' || effectiveFilter === 'new') &&
        cfg.detectDesktopApps !== false;
      // Installed state of MCPs, skills, and LSPs is the only thing the ecosystem scan feeds.
      const needsEcosystem = !['cli', 'app', 'utility'].includes(effectiveFilter);

      const [discoverMod, scannerMod, desktopMod, ecosystemMod, registry] = await Promise.all([
        loadSiblingModule('discover'),
        loadSiblingModule('scanner'),
        needsDesktop ? loadSiblingModule('desktop') : Promise.resolve(null),
        needsEcosystem ? loadSiblingModule('ecosystem') : Promise.resolve(null),
        loadReadOnlyRegistry(cfg),
      ]);

      const emptyDesktopInfo = { apps: [], installed: [], appxAvailable: false };
      const workspaceCwd = needsEcosystem ? await resolveImplicitWorkspaceCwd() : null;
      const [hostRes, desktopInfo, ecosystem] = await Promise.all([
        needsHarnesses
          ? scannerMod.scanHostHarnesses({ config: cfg, useCachedInstalledOnly: true, skipCacheWrite: true, signal })
          : Promise.resolve({ harnesses: [] }),
        needsDesktop && desktopMod ? desktopMod.scanDesktopApps({ signal, noExec: true }) : Promise.resolve(emptyDesktopInfo),
        needsEcosystem
          ? ecosystemMod.scanEcosystemAsync({ cwd: workspaceCwd, registry, skipCacheWrite: true, signal })
          : Promise.resolve({}),
      ]);

      const fullItems = discoverMod.buildDiscoverCatalog(
        {
          harnesses: hostRes?.harnesses || [],
          desktopInfo: desktopInfo || emptyDesktopInfo,
          ecosystem,
        },
        { registry, harnessesScanned: needsHarnesses }
      );

      let filtered =
        effectiveFilter === 'all'
          ? fullItems
          : effectiveFilter === 'new'
            ? fullItems.filter((it) => it.isNew).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''))
            : effectiveFilter === 'cli'
              ? fullItems.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui')
              : fullItems.filter((it) => it.discoverKind === effectiveFilter);

      if (rawCategory && rawCategory !== 'all') {
        filtered = discoverMod.filterDiscoverBySkillCategory(filtered, rawCategory);
      }
      if (onlyNew) {
        filtered = filtered.filter((it) => (it.isNew || it.isTrending) && !it.archived);
      }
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

      const matches = filtered.filter(it => (!args.notInstalledOnly || !(it.installed || it.alreadyInstalled)) &&
        contains(args.query, it.id, it.name, it.vendor, it.description));
      const items = discoverMod.applyDiscoverCategoryLimit(matches, limit)
        .map(it => selectFields(projectDiscoverRecord(it), args.fields));
      return {
        filter: effectiveFilter,
        category: rawCategory || null,
        ...counts(filtered.length, matches.length, items.length),
        items,
      };
    },

    async hm_ps(_args, { signal }) {
      const catalog = getEffectiveCatalog(loadConfigReadOnly().customHarnesses);
      const processesMod = await loadSiblingModule('processes');
      const procInfo = await processesMod.scanRunningProcesses({ harnesses: catalog, signal, noExec: true });
      return {
        available: Boolean(procInfo?.available),
        activeAgents: procInfo?.byHarness?.size ?? null,
        wslVm: procInfo?.wslVm || { running: false, ramBytes: 0 },
        totalAiRamBytes: Number(procInfo?.totalAiRamBytes || 0),
        activeProcesses: Array.isArray(procInfo?.activeProcesses) ? procInfo.activeProcesses : [],
      };
    },

    async hm_backups_list(args, { signal }) {
      const backupMod = await loadSiblingModule('backup');
      let res = await backupMod.listBackupSnapshotsAsync({ signal });
      if (!res?.ok) {
        throw new Error(res?.error || 'Failed to list backup snapshots.');
      }
      // Pending legacy migration: list the pre-rename store read-only instead of reporting `[]`.
      let legacyStore = false;
      const legacyBackups = await findPendingLegacyBackupDir(res.storeDir);
      if (legacyBackups) {
        const legacyRes = await backupMod.listBackupSnapshotsAsync({ signal, backupDir: legacyBackups });
        if (!legacyRes?.ok) {
          throw new Error(legacyRes?.error || 'Failed to list legacy backup snapshots.');
        }
        res = legacyRes;
        legacyStore = true;
      }
      const allSnapshots = Array.isArray(res.snapshots) ? res.snapshots : [];
      const snapshots = typeof args.limit === 'number' ? allSnapshots.slice(0, args.limit) : allSnapshots;
      return {
        ok: true,
        storeDir: res.storeDir || null,
        legacyStore,
        migrationPending: legacyStore,
        totalSnapshots: allSnapshots.length,
        returnedSnapshots: snapshots.length,
        totalBlobBytes: Number(res.totalBlobBytes || 0),
        blobCount: Number(res.blobCount || 0),
        snapshots,
        scanErrors: Array.isArray(res.scanErrors) ? res.scanErrors : [],
      };
    },
  };
}

/**
 * Format a JSON-RPC 2.0 message in either newline-delimited or Content-Length framing.
 *
 * @param {Record<string, any>} message
 * @param {'newline' | 'content-length'} [framing]
 * @returns {string}
 */
export function formatJsonRpcFrame(message, framing = 'newline') {
  const body = JSON.stringify(message);
  if (framing === 'content-length') {
    return `Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`;
  }
  return `${body}\n`;
}

/**
 * Incremental, bounded-memory JSON-RPC stdio stream parser supporting both
 * `Content-Length` framed messages and newline-delimited JSON-RPC messages.
 *
 * @param {{
 *   onMessage: (msg: any, framing: 'newline' | 'content-length') => void,
 *   onError: (err: { code: number, message: string, framing: 'newline' | 'content-length', fatal: boolean }) => void,
 *   maxMessageBytes?: number,
 *   isPaused?: () => boolean,
 *   onFrameStart?: () => void,
 * }} options `isPaused` is checked before each frame is parsed; while it returns true the remaining
 *   bytes stay buffered (unparsed) until `resume()` is called.
 */
export function createJsonRpcMessageParser(options) {
  const onMessage = options.onMessage;
  const onError = options.onError;
  const maxMessageBytes =
    Number.isInteger(options.maxMessageBytes) && options.maxMessageBytes > 0
      ? options.maxMessageBytes
      : DEFAULT_MAX_MESSAGE_BYTES;

  const isPaused = typeof options.isPaused === 'function' ? options.isPaused : () => false;

  let buf = Buffer.alloc(0);
  let aborted = false;
  let discardingLine = false;

  /**
   * Apply the buffered-bytes cap to the unconsumed remainder after a drain pass.
   *
   * @param {number} sourceLength Size of the buffer the remainder was sliced from.
   */
  const enforceBufferCap = (sourceLength) => {
    if (aborted || discardingLine) return;
    // Paused: complete frames may still be waiting, so the cap is applied on `resume()` instead.
    if (buf.length > 0 && isPaused()) return;
    const maxBufferedBytes = maxMessageBytes + MAX_HEADER_BYTES + 16;
    if (buf.length > maxBufferedBytes) {
      aborted = true;
      buf = Buffer.alloc(0);
      onError({
        code: JSON_RPC_ERRORS.INVALID_REQUEST,
        message: `Invalid Request: buffered frame exceeds maximum size (${maxMessageBytes} bytes)`,
        framing: 'content-length',
        fatal: true,
      });
      return;
    }
    // Detach a small remainder from a large consumed chunk so it is not kept alive
    if (buf.length > 0 && buf.length < sourceLength) {
      buf = Buffer.from(buf);
    }
  };

  /**
   * @param {string} rawText
   * @param {'newline' | 'content-length'} framing
   */
  const parseAndEmit = (rawText, framing) => {
    const trimmed = rawText.trim();
    if (!trimmed) {
      // A blank newline separator is ignored; an explicitly framed empty body is a parse error.
      if (framing === 'content-length') {
        onError({
          code: JSON_RPC_ERRORS.PARSE_ERROR,
          message: 'Parse error: empty Content-Length body',
          framing,
          fatal: false,
        });
      }
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(trimmed);
    } catch {
      onError({
        code: JSON_RPC_ERRORS.PARSE_ERROR,
        message: 'Parse error: invalid JSON payload',
        framing,
        fatal: false,
      });
      return;
    }
    onMessage(parsed, framing);
  };

  const drain = () => {
    while (!aborted && buf.length > 0) {
      if (isPaused()) return;
      if (discardingLine) {
        const nlIdx = buf.indexOf(0x0a);
        if (nlIdx === -1) {
          buf = Buffer.alloc(0);
          return;
        }
        buf = buf.subarray(nlIdx + 1);
        discardingLine = false;
        continue;
      }

      // Skip leading blank CR/LF separators between messages
      let skip = 0;
      while (skip < buf.length && (buf[skip] === 0x0d || buf[skip] === 0x0a)) {
        skip++;
      }
      if (skip > 0) {
        buf = buf.subarray(skip);
        if (buf.length === 0) break;
      }

      options.onFrameStart?.();
      const headProbe = buf.subarray(0, Math.min(buf.length, 32)).toString('ascii');
      const startsLikeHeader = HEADER_PREFIX_RE.test(headProbe);

      if (startsLikeHeader) {
        // Pick the EARLIEST header terminator: a bare `\n\n` that ends this header block wins over a
        // `\r\n\r\n` that belongs to a later message already sitting in the buffer.
        const crlfIdx = buf.indexOf('\r\n\r\n');
        const lfIdx = buf.indexOf('\n\n');
        let sepIdx = crlfIdx;
        let sepLen = 4;
        if (crlfIdx === -1 || (lfIdx !== -1 && lfIdx < crlfIdx)) {
          sepIdx = lfIdx;
          sepLen = 2;
        }
        if (sepIdx === -1) {
          if (buf.length > MAX_HEADER_BYTES) {
            aborted = true;
            buf = Buffer.alloc(0);
            onError({
              code: JSON_RPC_ERRORS.INVALID_REQUEST,
              message: `Invalid Request: header block exceeds ${MAX_HEADER_BYTES} bytes`,
              framing: 'content-length',
              fatal: true,
            });
          }
          return;
        }
        if (sepIdx > MAX_HEADER_BYTES) {
          aborted = true;
          buf = Buffer.alloc(0);
          onError({
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: `Invalid Request: header block exceeds ${MAX_HEADER_BYTES} bytes`,
            framing: 'content-length',
            fatal: true,
          });
          return;
        }

        const headerBlock = buf.subarray(0, sepIdx).toString('ascii');
        let contentLength = -1;
        let headerError = null;
        for (const rawLine of headerBlock.split(/\r?\n/)) {
          const hLine = rawLine.trim();
          if (!hLine) continue;
          if (/^content-length\s*:/i.test(hLine)) {
            const m = hLine.match(CONTENT_LENGTH_LINE_RE);
            if (!m) {
              headerError = 'Invalid Request: malformed Content-Length header';
              break;
            }
            const parsedLen = Number.parseInt(m[1], 10);
            if (!Number.isSafeInteger(parsedLen) || parsedLen < 0) {
              headerError = 'Invalid Request: invalid Content-Length value';
              break;
            }
            if (contentLength !== -1 && contentLength !== parsedLen) {
              headerError = 'Invalid Request: conflicting Content-Length headers';
              break;
            }
            contentLength = parsedLen;
          }
        }

        if (headerError || contentLength < 0) {
          aborted = true;
          buf = Buffer.alloc(0);
          onError({
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: headerError || 'Invalid Request: missing Content-Length header',
            framing: 'content-length',
            fatal: true,
          });
          return;
        }

        if (contentLength > maxMessageBytes) {
          aborted = true;
          buf = Buffer.alloc(0);
          onError({
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: `Invalid Request: Content-Length ${contentLength} exceeds maximum message size (${maxMessageBytes} bytes)`,
            framing: 'content-length',
            fatal: true,
          });
          return;
        }

        const bodyStart = sepIdx + sepLen;
        if (buf.length < bodyStart + contentLength) {
          return;
        }
        const bodyText = buf.subarray(bodyStart, bodyStart + contentLength).toString('utf8');
        buf = buf.subarray(bodyStart + contentLength);
        parseAndEmit(bodyText, 'content-length');
        continue;
      }

      const nlIdx = buf.indexOf(0x0a);
      if (nlIdx === -1) {
        if (buf.length > maxMessageBytes) {
          discardingLine = true;
          buf = Buffer.alloc(0);
          onError({
            code: JSON_RPC_ERRORS.INVALID_REQUEST,
            message: `Invalid Request: message exceeds maximum size (${maxMessageBytes} bytes)`,
            framing: 'newline',
            fatal: false,
          });
        }
        return;
      }
      if (nlIdx > maxMessageBytes) {
        buf = buf.subarray(nlIdx + 1);
        onError({
          code: JSON_RPC_ERRORS.INVALID_REQUEST,
          message: `Invalid Request: message exceeds maximum size (${maxMessageBytes} bytes)`,
          framing: 'newline',
          fatal: false,
        });
        continue;
      }

      const lineText = buf.subarray(0, nlIdx).toString('utf8');
      buf = buf.subarray(nlIdx + 1);
      parseAndEmit(lineText, 'newline');
    }
  };

  return {
    /**
     * @param {Buffer | string} chunk
     */
    push(chunk) {
      if (aborted || !chunk) return;
      const chunkBuf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (chunkBuf.length === 0) return;

      if (discardingLine) {
        const nlIdx = chunkBuf.indexOf(0x0a);
        if (nlIdx === -1) return;
        discardingLine = false;
        const remainder = chunkBuf.subarray(nlIdx + 1);
        if (remainder.length > 0) {
          this.push(remainder);
        }
        return;
      }

      // Consume every complete frame first; the size cap applies only to the unconsumed remainder
      // (`drain` rejects an oversized partial line, header block, or declared Content-Length).
      buf = buf.length === 0 ? chunkBuf : Buffer.concat(/** @type {any[]} */ ([buf, chunkBuf]));
      drain();
      enforceBufferCap(chunkBuf.length);
    },

    /** Continue parsing buffered bytes after `isPaused()` turned false. */
    resume() {
      if (aborted || buf.length === 0) return;
      const before = buf.length;
      drain();
      enforceBufferCap(before);
    },

    flush() {
      if (aborted || discardingLine || buf.length === 0) {
        buf = Buffer.alloc(0);
        return;
      }
      const tail = buf.toString('utf8').trim();
      buf = Buffer.alloc(0);
      if (!tail) return;
      if (HEADER_PREFIX_RE.test(tail)) {
        onError({
          code: JSON_RPC_ERRORS.PARSE_ERROR,
          message: 'Parse error: truncated Content-Length frame at EOF',
          framing: 'content-length',
          fatal: false,
        });
        return;
      }
      parseAndEmit(tail, 'newline');
    },

    isAborted() { return aborted; },
    get bufferedBytes() { return buf.length; },
  };
}

function buildMcpToolsMap(options, homeDir) {
  const allowWrite = options.allowWrite === true;
  const allowNetwork = options.allowNetwork === true;
  const load = options.handlerDeps?.loadModule ?? loadSiblingModuleDefault;
  const activeSession = resolveMcpSessionBinding(options);
  const envObj = options.env || process.env;
  const effectiveNow = options.now ?? options.handlerDeps?.now;
  const defaultHandlers = createDefaultToolHandlers({
    ...(isPlainObject(options.handlerDeps) ? options.handlerDeps : {}),
    session: activeSession,
    allowWrite, homeDir,
    sessionToken: envObj?.HM_TROUBLESHOOT_SESSION_TOKEN ?? null,
    now: typeof effectiveNow === 'number' ? () => effectiveNow : effectiveNow,
  });
  const customHandlers = isPlainObject(options.toolHandlers) ? options.toolHandlers : {};
  /** @type {Map<string, { def: { name: string, inputSchema: Record<string, any> }, handler: (args: Record<string, any>, ctx: import('./mcp-server-protocol.js').ToolContext) => Promise<any> }>} */
  const toolsByName = new Map();
  /** @type {ReadonlyArray<{ name: string, title: string, description: string, inputSchema: Record<string, any>, annotations: Record<string, boolean> }>} */
  const activeToolDefinitions = [
    ...MCP_TOOL_DEFINITIONS,
    ...(allowWrite ? MCP_WRITE_TOOL_DEFINITIONS : []),
    ...(allowNetwork ? [LIVE] : []),
    ...(allowNetwork && allowWrite ? [REFRESH] : []),
    ...(activeSession?.active ? MCP_SESSION_TOOL_DEFINITIONS : []),
  ];
  for (const def of activeToolDefinitions) {
    const override = Object.prototype.hasOwnProperty.call(customHandlers, def.name) ? customHandlers[def.name] : null;
    const handler = def === LIVE || def === REFRESH
      ? networkHandler(def.name, { ...options, session: activeSession }, homeDir, load, override)
      : typeof override === 'function' ? override : defaultHandlers[def.name];
    toolsByName.set(def.name, { def, handler });
  }
  const read = uri => resourceReader(uri, defaultHandlers, load);
  return { allowWrite, allowNetwork, toolsByName, activeToolDefinitions, read };
}

/**
 * Create a JSON-RPC 2.0 / MCP handler. Backup and fix tools need explicit write access.
 * A verified troubleshooting session also exposes local outbox tools.
 *
 * @param {{ appVersion?: string, allowWrite?: boolean, allowNetwork?: boolean, offline?: boolean, homeDir?: string, sessionDir?: string | null, cwd?: string | null, env?: Record<string, string | undefined>, session?: any, now?: number | (() => number), handlerDeps?: Record<string, any>, toolHandlers?: Partial<Record<string, (args: Record<string, any>, ctx: import('./mcp-server-protocol.js').ToolContext) => Promise<any>>>, debugLog?: (event: string, data?: Record<string, any>) => void, maxConcurrentToolCalls?: number, onRequestStart?: (id: string | number) => void }} [options]
 */
export function createMcpServer(options = {}) {
  const appVersion =
    typeof options.appVersion === 'string' && options.appVersion.trim() ? options.appVersion.trim() : '0.0.0';
  const homeDir = typeof options.homeDir === 'string' && options.homeDir.trim() ? options.homeDir.trim() : os.homedir();
  const debugLog = typeof options.debugLog === 'function' ? options.debugLog : () => {};
  const onRequestStart = typeof options.onRequestStart === 'function' ? options.onRequestStart : null;
  const { allowWrite, allowNetwork, toolsByName, activeToolDefinitions, read } = buildMcpToolsMap(options, homeDir);

  const maxConcurrentToolCalls =
    Number.isInteger(options.maxConcurrentToolCalls) && /** @type {number} */ (options.maxConcurrentToolCalls) > 0
      ? /** @type {number} */ (options.maxConcurrentToolCalls)
      : DEFAULT_MAX_CONCURRENT_TOOL_CALLS;

  let initialized = false;
  let activeToolCalls = 0;
  // Keyed by the RAW JSON-RPC id so number `1` and string `"1"` stay distinct requests.
  /** @type {Map<string | number, AbortController>} */
  const inflightById = new Map();
  // Batch entries admitted but not started yet (entries run in order). Keyed by RAW id; a
  // `notifications/cancelled` marks every waiting entry with that id so it is never started.
  /** @type {Map<string | number, Set<{ cancelled: boolean }>>} */
  const pendingBatchById = new Map();

  const clock = options.now ?? options.handlerDeps?.now;
  const protocol = createProtocol({ appVersion, homeDir, allowWrite, allowNetwork, now: typeof clock === 'number' ? () => clock : clock, session: toolsByName.has('hm_session_context') });
  const { makeError } = protocol;
  const reserve = createRequestTracker();

  /**
   * Handle a parsed JSON-RPC 2.0 message or a JSON-RPC batch array (MCP `2025-03-26`).
   * Batch entries run in order; the result is an array of responses, or `null` when every
   * entry was a notification. Once `callOpts.signal` aborts, the remaining entries are not dispatched.
   *
   * @param {unknown} message
   * @param {{ signal?: AbortSignal | null, notify?: (frame: Record<string, any>) => void }} [callOpts]
   * @returns {Promise<Record<string, any> | Record<string, any>[] | null>}
   */
  async function handleMessage(message, callOpts = {}) {
    if (Array.isArray(message) && message.length === 0) {
      return makeError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: batch array must not be empty');
    }
    if (Array.isArray(message) && message.length > MAX_BATCH_ENTRIES) {
      return makeError(
        null,
        JSON_RPC_ERRORS.INVALID_REQUEST,
        `Invalid Request: batch exceeds ${MAX_BATCH_ENTRIES} entries`
      );
    }
    if (Array.isArray(message) && !protocol.acceptsBatch(message)) {
      return makeError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Batching is not supported by this protocol version');
    }
    const releaseIds = reserve(message);
    if (!releaseIds) return makeError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Duplicate outstanding request id');
    if (!Array.isArray(message)) {
      try {
        return await handleSingleMessage(message, callOpts);
      } finally {
        releaseIds();
      }
    }
    const batch = protocol.startBatch();
    // Register every request id at admission so a cancellation that arrives while an earlier
    // entry runs still finds the entries that wait behind it.
    /** @type {Array<{ id: string | number, state: { cancelled: boolean } } | null>} */
    const waiting = message.map((entry) => {
      const id = isPlainObject(entry) && Object.prototype.hasOwnProperty.call(entry, 'id') ? entry.id : null;
      if (typeof id !== 'string' && !(typeof id === 'number' && Number.isFinite(id))) return null;
      const state = { cancelled: false };
      let states = pendingBatchById.get(id);
      if (!states) pendingBatchById.set(id, (states = new Set()));
      states.add(state);
      return { id, state };
    });
    // A cancellation later in the SAME batch targets the entries queued before it: apply it at
    // admission (the loop would otherwise only read it after its target finished) and consume it,
    // so it cannot also cancel a later entry that reuses the id.
    /** @type {Set<number>} */
    const consumed = new Set();
    message.forEach((entry, j) => {
      if (
        !isPlainObject(entry) ||
        entry.jsonrpc !== '2.0' ||
        entry.method !== 'notifications/cancelled' ||
        Object.prototype.hasOwnProperty.call(entry, 'id')
      ) {
        return;
      }
      const reqId = isPlainObject(entry.params) ? entry.params.requestId : undefined;
      for (let i = 0; i < j; i++) {
        const target = waiting[i];
        if (target && target.id === reqId && message[i].method !== 'initialize') {
          target.state.cancelled = true;
          consumed.add(j);
        }
      }
    });
    /** @param {number} index */
    const release = (index) => {
      const slot = waiting[index];
      if (!slot) return;
      waiting[index] = null;
      const states = pendingBatchById.get(slot.id);
      states?.delete(slot.state);
      if (states && states.size === 0) pendingBatchById.delete(slot.id);
    };
    /** @type {Record<string, any>[]} */
    const responses = [];
    try {
      for (let i = 0; i < message.length; i++) {
        // Session shutdown (stdout closed, SIGTERM, abort): never start the remaining entries.
        if (callOpts.signal?.aborted) break;
        if (consumed.has(i)) continue;
        const slot = waiting[i];
        release(i);
        if (slot?.state.cancelled) {
          debugLog('mcp:cancelled-before-start', { requestId: String(slot.id) });
          responses.push(makeError(slot.id, JSON_RPC_ERRORS.REQUEST_CANCELLED, 'Request cancelled by client before it started'));
          continue;
        }
        const res = await handleSingleMessage(message[i], callOpts, batch);
        if (res !== null) responses.push(res);
      }
    } finally {
      for (let i = 0; i < waiting.length; i++) release(i);
      releaseIds();
    }
    return responses.length > 0 ? responses : null;
  }

  /**
   * Handle a single parsed JSON-RPC 2.0 message.
   * Returns `null` for notifications (no response should be sent).
   *
   * @param {unknown} message
   * @param {{ signal?: AbortSignal | null, notify?: (frame: Record<string, any>) => void }} [callOpts]
   * @returns {Promise<Record<string, any> | null>}
   * @param {{ version: string }} [batch]
   */
  async function handleSingleMessage(message, callOpts = {}, batch) {
    if (!isPlainObject(message)) {
      return makeError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: JSON-RPC message must be an object');
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id');
    const rawId = hasId ? message.id : undefined;
    const validId =
      !hasId ||
      typeof rawId === 'string' ||
      (typeof rawId === 'number' && Number.isFinite(rawId));

    if (!validId) {
      return makeError(
        null,
        JSON_RPC_ERRORS.INVALID_REQUEST,
        'Invalid Request: "id" must be a string or finite number'
      );
    }
    if (typeof rawId === 'string' && Buffer.byteLength(JSON.stringify(rawId)) > 65536) {
      return makeError(null, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: encoded id exceeds 64 KiB');
    }
    const id = hasId ? rawId : null;

    if (message.jsonrpc !== '2.0') {
      return makeError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: "jsonrpc" must be "2.0"');
    }

    if (typeof message.method !== 'string' || !message.method.trim()) {
      return makeError(id, JSON_RPC_ERRORS.INVALID_REQUEST, 'Invalid Request: "method" must be a non-empty string');
    }

    const method = message.method;
    const params = message.params;

    // Notifications have no `id` property and MUST NOT receive a response
    if (!hasId) {
      if (method === 'notifications/initialized' || method === 'initialized') {
        initialized = true;
        debugLog('mcp:initialized', {});
      } else if (method === 'notifications/cancelled') {
        const reqId = isPlainObject(params) ? params.requestId : undefined;
        if (typeof reqId === 'string' || typeof reqId === 'number') {
          const ctrl = inflightById.get(reqId);
          const waitingStates = pendingBatchById.get(reqId);
          if (ctrl) ctrl.abort(new Error('Cancelled by client'));
          if (waitingStates) for (const state of waitingStates) state.cancelled = true;
          if (ctrl || waitingStates) debugLog('mcp:cancelled', { requestId: String(reqId) });
        }
      }
      return null;
    }

    const request = protocol.request(message, batch);
    const response = request.handshake();
    if (response) {
      if (method === 'initialize' && response.result) debugLog('mcp:initialize', { protocolVersion: response.result.protocolVersion });
      return response;
    }

    if (!request.modern && (method === 'notifications/initialized' || method === 'initialized')) {
      initialized = true;
      return request.result({});
    }

    if (!request.modern && method === 'ping') return request.result({});

    if (['tools/list', 'prompts/list', 'resources/list', 'resources/templates/list'].includes(method) && params?.cursor !== undefined && typeof params.cursor !== 'string') {
      return request.invalidParams('Invalid params: cursor must be a string');
    }
    if (method === 'tools/list') return request.list(activeToolDefinitions);
    const content = contentResponse(method, params ?? {}, request);
    if (content) return content;

    if (method === 'tools/call' || method === 'resources/read') {
      const resource = method === 'resources/read';
      if (resource && (typeof params?.uri !== 'string' || !params.uri)) return request.invalidParams('Missing resource URI');
      const reader = resource ? read(params.uri) : null;
      if (resource && !reader) return makeError(id, JSON_RPC_ERRORS.RESOURCE_NOT_FOUND, 'Resource not found');
      const toolName = resource ? method : typeof params?.name === 'string' ? params.name.trim() : '';
      if (!toolName) return request.invalidParams('Invalid params: tool "name" must be a non-empty string');
      const entry = toolsByName.get(toolName);
      const rawArgs = resource || params.arguments === undefined ? {} : params.arguments;
      if (!resource) {
        if (!entry && (MCP_WRITE_TOOL_NAMES.includes(toolName) || (allowNetwork && toolName === REFRESH.name))) {
          debugLog('mcp:tool:write-disabled', { tool: toolName });
          return makeError(id, JSON_RPC_ERRORS.WRITE_DISABLED,
            `Tool "${toolName}" changes local files and is disabled: this server is read-only. Restart it as \`hm mcp-server ${allowNetwork ? '--allow-network ' : ''}--allow-write\` to enable write tools.`);
        }
        if (!entry) return request.invalidParams(`Unknown tool: ${toolName}`);
        const check = validateSchemaValue(rawArgs, entry.def.inputSchema, 'arguments');
        if (!check.ok) return request.invalidArguments(`Invalid params: ${check.error || 'schema validation failed'}`);
      }

      if (activeToolCalls >= maxConcurrentToolCalls) {
        debugLog('mcp:tool:busy', { tool: toolName });
        return makeError(
          id,
          JSON_RPC_ERRORS.SERVER_BUSY,
          `Server busy: at most ${maxConcurrentToolCalls} concurrent tool calls are allowed; retry after one completes`
        );
      }
      activeToolCalls++;

      const reqController = new AbortController();
      const parentSignal = callOpts.signal || null;
      const onParentAbort = () => reqController.abort(parentSignal?.reason || new Error('Server shutting down'));
      if (parentSignal) {
        if (parentSignal.aborted) {
          reqController.abort(parentSignal.reason);
        } else {
          parentSignal.addEventListener('abort', onParentAbort, { once: true });
        }
      }

      inflightById.set(id, reqController);

      debugLog('mcp:tool:start', { tool: toolName });
      try {
        const requestSignal = reqController.signal;
        const handler = reader ?? entry.handler;
        const running = handler(rawArgs, request.context(rawArgs, requestSignal, callOpts.notify, toolName === LIVE.name));
        // After the handler started, so a cancellation delivered from this hook reaches its abort listeners.
        onRequestStart?.(id);
        const rawPayload = await running;
        // Scanners may resolve with partial/empty collections when aborted; never report that as success.
        if (requestSignal.aborted) {
          throw requestSignal.reason instanceof Error ? requestSignal.reason : new Error('Cancelled by client');
        }
        if (rawPayload instanceof InputRequired) return request.result(rawPayload);
        const redactedPayload = redactPayloadDeep(rawPayload, {
          homeDir,
          ...(toolName === 'hm_session_context' ? { maxInputChars: TROUBLESHOOT_CONTEXT_MAX_BYTES } : {}),
        });
        if (resource) return request.cached({
          contents: [{ uri: params.uri, mimeType: 'application/json', text: JSON.stringify(redactedPayload) }],
        });
        const response = diagnosticResponse(toolName, redactedPayload, payload => request.result({
          content: [{ type: 'text', text: JSON.stringify(payload) }],
          ...(isPlainObject(payload) ? { structuredContent: payload } : {}),
          isError: false,
        }));
        debugLog('mcp:tool:done', { tool: toolName, ok: true, bytes: Buffer.byteLength(response.result.content[0].text) });
        return response;
      } catch (err) {
        if (request.modern && reqController.signal.aborted) return null;
        if (resource) return makeError(id, JSON_RPC_ERRORS.INTERNAL_ERROR, 'Resource read failed');
        const safeErrText = redactSensitiveOutput(err?.message || String(err || 'Tool execution failed'), { homeDir });
        debugLog('mcp:tool:error', { tool: toolName, error: safeErrText });
        return request.result({
          content: [{ type: 'text', text: `Error executing ${toolName}: ${safeErrText}` }],
          isError: true,
        });
      } finally {
        activeToolCalls--;
        inflightById.delete(id);
        if (parentSignal) {
          parentSignal.removeEventListener('abort', onParentAbort);
        }
      }
    }

    return makeError(id, JSON_RPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`);
  }

  return {
    handleMessage,
    isInitialized: () => initialized,
    getTools: () => activeToolDefinitions,
    isWriteEnabled: () => allowWrite,
    /** @param {unknown} id */
    isInflight: (id) =>
      (typeof id === 'string' || typeof id === 'number') && (inflightById.has(id) || pendingBatchById.has(id)),
    abortAll: () => {
      for (const ctrl of inflightById.values()) {
        try {
          ctrl.abort(new Error('Server shutting down'));
        } catch { /* best-effort shutdown abort; remaining requests must still abort */ }
      }
      inflightById.clear();
    },
  };
}

/**
 * Run the local stdio JSON-RPC 2.0 / MCP server on the provided streams.
 * Guarantees protocol JSON-RPC frames ONLY on `output`; diagnostics go to `stderr`.
 *
 * @param {{ input?: any, output?: any, stderr?: any, signal?: AbortSignal | null, framing?: 'auto' | 'newline' | 'content-length', maxMessageBytes?: number, appVersion?: string, allowWrite?: boolean, allowNetwork?: boolean, offline?: boolean, homeDir?: string, sessionDir?: string | null, cwd?: string | null, env?: Record<string, string | undefined>, toolHandlers?: Partial<Record<string, (args: Record<string, any>, ctx: import('./mcp-server-protocol.js').ToolContext) => Promise<any>>>, debugLog?: (event: string, data?: Record<string, any>) => void, guardConsole?: boolean, maxConcurrentToolCalls?: number, maxQueuedResponses?: number, shutdownWriteGraceMs?: number }} [options]
 * @returns {Promise<{ forcedShutdown: boolean }>} `forcedShutdown`: the shutdown grace expired while a
 *   write to `output` was still blocked; the owner of a process-level stream must then exit explicitly.
 */
export function runStdioMcpServer(options = {}) {
  const input = options.input || process.stdin;
  const output = options.output || process.stdout;
  const stderr = options.stderr || process.stderr;
  const signal = options.signal || null;
  const framingMode =
    options.framing === 'newline' || options.framing === 'content-length' ? options.framing : 'auto';
  const debugLog = typeof options.debugLog === 'function' ? options.debugLog : () => {};
  const guardConsole = options.guardConsole ?? output === process.stdout;

  // Assigned once the stdio loop exists; a tool call that just registered may already have a
  // queued `notifications/cancelled` waiting behind a blocked request.
  /** @type {() => void} */
  let onRequestStart = () => {};
  const server = createMcpServer({
    appVersion: options.appVersion, allowWrite: options.allowWrite === true, homeDir: options.homeDir,
    allowNetwork: options.allowNetwork, offline: options.offline,
    sessionDir: options.sessionDir, cwd: options.cwd, env: options.env,
    toolHandlers: options.toolHandlers, debugLog,
    maxConcurrentToolCalls: options.maxConcurrentToolCalls, onRequestStart: () => onRequestStart(),
  });
  const maxQueuedResponses =
    Number.isInteger(options.maxQueuedResponses) && /** @type {number} */ (options.maxQueuedResponses) > 0
      ? /** @type {number} */ (options.maxQueuedResponses)
      : DEFAULT_MAX_QUEUED_RESPONSES;
  // Valid notifications produce no response, so they may queue past `maxQueuedResponses` (a
  // cancellation must stay readable behind a blocked request) up to this hard bound.
  const maxInboxMessages = maxQueuedResponses * 2;
  const shutdownWriteGraceMs =
    Number.isFinite(options.shutdownWriteGraceMs) && /** @type {number} */ (options.shutdownWriteGraceMs) >= 0
      ? /** @type {number} */ (options.shutdownWriteGraceMs)
      : SHUTDOWN_WRITE_GRACE_MS;
  // Aborted by `finish()` on every shutdown path (stdout close/error, abort signal, end of input).
  const session = new AbortController();

  // Redirect console.log/info/debug/dir to stderr while serving on real process.stdout
  // so no helper or dependency can ever corrupt JSON-RPC framing on stdout.
  /** @type {Record<string, any> | null} */
  let savedConsole = null;
  if (guardConsole) {
    savedConsole = {
      log: console.log,
      info: console.info,
      debug: console.debug,
      dir: console.dir,
    };
    const writeToStderr = (...args) => {
      try {
        const line = args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
        stderr.write(`${redactSensitiveOutput(line, { homeDir: options.homeDir })}\n`);
      } catch { /* best-effort log redirect; never crash MCP stdio transport */ }
    };
    console.log = writeToStderr;
    console.info = writeToStderr;
    console.debug = writeToStderr;
    console.dir = writeToStderr;
  }

  return new Promise((resolve) => {
    let closed = false; // finish() started: nothing new is dispatched; queued frames are dropped
    let inputEof = false; // stdin ended/closed/errored; buffered bytes may still be unparsed
    let flushAtEof = false; // stdin ended cleanly: parse the unterminated tail once the buffer drains
    let inputEnded = false; // no more messages will be parsed: finish once inbox, handlers, and writes drain
    let inputPaused = false;
    let outputBroken = false;
    /** @type {Set<Promise<void>>} */
    const pending = new Set();
    /** @type {Array<{ msg?: any, release?: () => void, frameError?: { code: number, message: string, fatal: boolean }, framing: 'newline' | 'content-length' }>} */
    const inbox = [];
    // One parsed response-producing message that found the inbox full. While it waits, the parser
    // is paused, so the rest of the stdin chunk stays as unparsed bytes.
    /** @type {typeof inbox[number] | null} */
    let held = null;
    let queuedWrites = 0;
    let writeChain = Promise.resolve();
    // Force-settles the one write in flight (and removes its output listeners); set by `writeFrame`.
    /** @type {(() => void) | null} */
    let settleActiveWrite = null;
    let forcedShutdown = false; // the shutdown grace expired with a write still blocked

    /**
     * Write one frame and resolve only after the write callback fired and, when `write()`
     * reported backpressure, after `drain` (or once the output closed/errored).
     *
     * @param {string} frame
     * @returns {Promise<void>}
     */
    const writeFrame = (frame) =>
      new Promise((done) => {
        let settled = false;
        let flushed = false;
        let drained = true;
        /** @param {boolean} force */
        const end = (force) => {
          if (settled || (!force && !(flushed && drained))) return;
          settled = true;
          if (settleActiveWrite === forceEnd) settleActiveWrite = null;
          output.off?.('drain', onDrain);
          output.off?.('close', onGone);
          output.off?.('error', onGone);
          done();
        };
        const forceEnd = () => end(true);
        const onDrain = () => {
          drained = true;
          end(false);
        };
        const onGone = () => {
          outputBroken = true;
          end(true);
        };
        settleActiveWrite = forceEnd;
        maybeFinish();
        output.on?.('close', onGone);
        output.on?.('error', onGone);
        try {
          const accepted = output.write(frame, (/** @type {any} */ err) => {
            if (err) outputBroken = true;
            flushed = true;
            end(Boolean(err));
          });
          if (accepted === false && !settled) {
            drained = false;
            output.on?.('drain', onDrain);
          }
        } catch {
          outputBroken = true;
          end(true);
        }
      });

    /**
     * @param {Record<string, any> | Record<string, any>[]} payload
     * @param {'newline' | 'content-length'} incomingFraming
     * @param {() => void} [release]
     */
    const enqueueWrite = (payload, incomingFraming, release) => {
      if (outputBroken || closed) return;
      const outFraming = framingMode === 'auto' ? incomingFraming : framingMode;
      const frame = formatJsonRpcFrame(/** @type {any} */ (payload), outFraming);
      queuedWrites++;
      writeChain = writeChain
        .then(() => incoming.beforeReply())
        .then(() => {
          if (outputBroken || closed) return;
          release = trackDelivery(output, frame, release);
          return writeFrame(frame);
        })
        .then(() => {
          release?.();
          queuedWrites--;
          pump();
        });
    };

    const finish = () => {
      if (closed) return;
      closed = true;
      if (eofDrainTimer !== null) clearTimeout(eofDrainTimer);
      inbox.length = 0;
      held = null;
      session.abort(new Error('Server shutting down'));
      server.abortAll();
      try {
        // Pause stdin so an open pipe cannot keep the process alive after SIGTERM/abort
        incoming.stop();
        input.off?.('end', onEnd);
        input.off?.('close', onClose);
        input.off?.('error', onInputError);
      } catch { /* best-effort input listener cleanup */ }
      if (signal) {
        try {
          signal.removeEventListener('abort', onAbort);
        } catch { /* best-effort abort listener cleanup */ }
      }

      // Keep the output error listener until the in-flight write settles (bounded grace),
      // so a late EPIPE never surfaces as an unhandled 'error' event.
      let completed = false;
      const complete = () => {
        if (completed) return;
        completed = true;
        clearTimeout(graceTimer);
        try {
          output.off?.('error', onOutputError);
          output.off?.('close', onOutputClose);
        } catch { /* best-effort output listener cleanup */ }
        if (savedConsole) {
          console.log = savedConsole.log;
          console.info = savedConsole.info;
          console.debug = savedConsole.debug;
          console.dir = savedConsole.dir;
          savedConsole = null;
        }
        debugLog('mcp:stop', { forcedShutdown });
        resolve({ forcedShutdown });
      };
      // Grace expired with a write still blocked (no callback, no `drain`): settle it so its
      // `drain`/`close`/`error` listeners and its promise do not outlive the server.
      const graceTimer = setTimeout(() => {
        if (settleActiveWrite) {
          settleActiveWrite();
          // The transport still holds the blocked write. A pending pipe write keeps a Node
          // process alive (`process.stdout.destroy()` does not release it), so tell the owner.
          forcedShutdown = true;
        }
        complete();
      }, shutdownWriteGraceMs);
      writeChain.then(complete, complete);
    };

    // After end of input, a client that never drains stdout must not hold the server open: once
    // every handler finished, each queued write gets a bounded period to make progress.
    /** @type {ReturnType<typeof setTimeout> | null} */
    let eofDrainTimer = null;
    const maybeFinish = () => {
      if (eofDrainTimer !== null) {
        clearTimeout(eofDrainTimer);
        eofDrainTimer = null;
      }
      if (closed || pending.size > 0) return;
      const drained = inbox.length === 0 && held === null;
      if (inputEnded && drained && queuedWrites === 0) {
        finish();
      } else if (settleActiveWrite && (inputEnded || inputEof || inputPaused)) {
        // No handler runs and no input can advance: only a write can make progress (queued
        // requests may wait behind it). Every completed write re-arms this timer. A paused stdin
        // hides EOF, so a write stalled behind backpressure is bounded too, with a longer period.
        const factor = inputEnded || inputEof ? EOF_DRAIN_GRACE_FACTOR : STALLED_WRITE_GRACE_FACTOR;
        eofDrainTimer = setTimeout(finish, shutdownWriteGraceMs * factor);
      }
    };

    /**
     * @param {any} msg
     * @param {'newline' | 'content-length'} incomingFraming
     * @param {() => void} [release]
     */
    const dispatch = (msg, incomingFraming, release) => {
      // Called synchronously: a tool call is registered as in-flight before `dispatch` returns, so a
      // cancellation parsed from the same stdin chunk finds it.
      /** @type {Promise<any>} */
      let handled;
      try {
        handled = server.handleMessage(msg, { signal: session.signal, notify: (frame) => {
          if (queuedWrites < maxQueuedResponses) enqueueWrite(frame, incomingFraming);
        } });
      } catch (err) {
        handled = Promise.reject(err);
      }
      const task = handled
        .then((response) => {
          if (response !== null) {
            enqueueWrite(response, incomingFraming, release);
          } else release?.();
        })
        .catch((err) => {
          const id = isPlainObject(msg) && Object.prototype.hasOwnProperty.call(msg, 'id') ? msg.id : null;
          enqueueWrite(
            {
              jsonrpc: '2.0',
              id: id === null || typeof id === 'string' || typeof id === 'number' ? id : null,
              error: {
                code: JSON_RPC_ERRORS.INTERNAL_ERROR,
                message: redactSensitiveOutput(err?.message || 'Internal error', { homeDir: options.homeDir }),
              },
            },
            incomingFraming, release
          );
        })
        .finally(() => {
          pending.delete(task);
          pump();
        });
      pending.add(task);
    };

    // Admission rejects ID conflicts, so a queued cancellation for a running
    // request can always bypass the queue, even under output backpressure.
    const dispatchQueuedCancellations = () => {
      for (let i = 0; i < inbox.length; ) {
        const item = inbox[i];
        const reqId =
          !item.frameError && isValidNotification(item.msg) && item.msg.method === 'notifications/cancelled'
            ? item.msg.params?.requestId
            : undefined;
        if (reqId !== undefined && server.isInflight(reqId)) {
          inbox.splice(i, 1);
          dispatch(item.msg, item.framing, item.release);
          continue;
        }
        i++;
      }
    };

    onRequestStart = () => {
      if (!closed && inbox.length > 0) dispatchQueuedCancellations();
    };

    const parseBlocked = () => held !== null || inbox.length >= maxInboxMessages;

    /** @param {typeof inbox[number]} item */
    const admit = (item) => {
      if (!item.frameError && !(Array.isArray(item.msg) && item.msg.length > MAX_BATCH_ENTRIES)) {
        const release = incoming.reserve(item.msg);
        if (release) item.release = release;
        else item.frameError = { code: JSON_RPC_ERRORS.INVALID_REQUEST, message: 'Duplicate outstanding request id', fatal: false };
      }
      const isNotification = !item.frameError && isValidNotification(item.msg);
      if (!isNotification && inbox.length >= maxQueuedResponses) held = item;
      else inbox.push(item);
    };

    // Dispatch parsed messages in order while the outstanding response count (running handlers +
    // unwritten frames) stays under the cap. Valid notifications never produce a response, so they
    // are never held back at the head.
    const drainInbox = () => {
      while (inbox.length > 0) {
        const item = inbox[0];
        const isNotification = !item.frameError && isValidNotification(item.msg);
        if (!isNotification && pending.size + queuedWrites >= maxQueuedResponses) break;
        inbox.shift();
        if (item.frameError) {
          enqueueWrite(
            { jsonrpc: '2.0', id: null, error: { code: item.frameError.code, message: item.frameError.message } },
            item.framing
          );
          if (item.frameError.fatal) inputEnded = true;
          continue;
        }
        dispatch(item.msg, item.framing, item.release);
      }
      if (inbox.length > 0) dispatchQueuedCancellations();
    };

    // Backpressure applies while a chunk is parsed: the parser stops as soon as a response-producing
    // message finds `maxQueuedResponses` messages queued, stdin is paused, and the remaining buffered
    // bytes are parsed only as capacity frees up.
    const pump = () => {
      if (closed) return;
      for (;;) {
        drainInbox();
        const queuedBefore = inbox.length;
        const heldBefore = held;
        if (held !== null && inbox.length < maxQueuedResponses) {
          inbox.push(held);
          held = null;
        }
        if (!inputEnded && !parseBlocked()) {
          const buffered = incoming.take();
          if (buffered) parser.push(buffered);
          else parser.resume();
          if (inputEof && !parseBlocked()) {
            if (flushAtEof) parser.flush();
            inputEnded = true;
          }
        }
        if (inbox.length === queuedBefore && held === heldBefore) break;
      }
      incoming.drain();
      if (!inputEnded && !inputEof) {
        const shouldPause = parseBlocked();
        if (shouldPause !== inputPaused) {
          inputPaused = shouldPause;
          try {
            incoming.pause(shouldPause);
          } catch { /* custom or closed input stream without pause/resume */ }
        }
      }
      maybeFinish();
    };

    const endInput = () => {
      inputEof = true;
      pump();
    };

    const parser = createJsonRpcMessageParser({
      maxMessageBytes: options.maxMessageBytes,
      isPaused: () => closed || parseBlocked(),
      // Release IDs through skipped separators, but never through the frame about to be admitted.
      onFrameStart: () => incoming.drain(),
      onMessage(msg, incomingFraming) {
        if (closed) return;
        admit({ msg, framing: incomingFraming });
      },
      onError({ code, message, framing, fatal }) {
        if (closed) return;
        debugLog('mcp:frame-error', { code, message, fatal });
        admit({ frameError: { code, message, fatal }, framing });
      },
    });

    const onData = (chunk) => {
      if (closed || inputEnded || inputEof) return;
      parser.push(chunk);
      pump();
    };

    const incoming = createStdioInput(input, onData, () => parser.bufferedBytes, () => {
      debugLog('mcp:input-overflow', {});
      finish();
    });

    const onEnd = () => {
      if (closed) return;
      if (!inputEof) flushAtEof = true;
      endInput();
    };

    const onClose = () => {
      if (closed) return;
      endInput();
    };

    const onInputError = (err) => {
      debugLog('mcp:stdin-error', { error: redactSensitiveOutput(err?.message || 'stdin error') });
      endInput();
    };

    const onOutputError = (err) => {
      outputBroken = true;
      debugLog('mcp:stdout-error', { error: redactSensitiveOutput(err?.message || 'stdout error') });
      finish();
    };

    // A closed stdout can never carry another response: stop even while stdin stays open.
    const onOutputClose = () => {
      outputBroken = true;
      debugLog('mcp:stdout-close', {});
      finish();
    };

    const onAbort = () => {
      debugLog('mcp:abort', {});
      finish();
    };

    if (signal?.aborted) {
      finish();
      return;
    }

    debugLog('mcp:start', { framing: framingMode });
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }
    output.on?.('error', onOutputError);
    output.on?.('close', onOutputClose);
    input.on('end', onEnd);
    input.on('close', onClose);
    input.on('error', onInputError);
    incoming.start();
  });
}
