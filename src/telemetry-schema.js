// Pure schema constants and runtime validator for Phase 1 telemetry payloads (#302).
// Zero runtime dependencies and ZERO imports (no filesystem, env, or platform probes on import).

export const TELEMETRY_SCHEMA_VERSION = 1;
export const MAX_USAGE_STATS_BYTES = 64 * 1024;
export const MAX_COUNTER_VALUE = 1_000_000_000;

export const ALLOWED_TELEMETRY_OS = Object.freeze(
  new Set(['darwin', 'linux', 'win32', 'freebsd', 'openbsd', 'sunos', 'aix', 'other'])
);
export const ALLOWED_TELEMETRY_ARCH = Object.freeze(
  new Set(['arm64', 'x64', 'ia32', 'arm', 'ppc64', 's390x', 'riscv64', 'other'])
);
export const ALLOWED_TUI_TABS = Object.freeze(new Set(['installed', 'discover', 'doctor', 'ecosystem']));
export const ALLOWED_TELEMETRY_COMMANDS = Object.freeze(
  new Set([
    'status',
    'check',
    'refresh',
    'update',
    'update-node',
    'doctor',
    'repair',
    'dedupe',
    'clean',
    'discover',
    'install',
    'uninstall',
    'desktop',
    'ps',
    'launch',
    'workspace',
    'ecosystem',
    'mcp',
    'mcp-server',
    'skills',
    'lsp',
    'rules',
    'hooks',
    'statusline',
    'sessions',
    'usage',
    'changelog',
    'setup',
    'clone',
    'config',
    'backup',
    'undo',
    'shell',
    'dotfiles',
    'log',
    'errors',
    'registry',
    'data',
    'wsl',
    'bug-report',
    'troubleshoot-report',
    'remote',
    'sbom',
    'repro',
    'telemetry',
    'fleet',
    'completion',
    'help',
    'version',
    'tui',
  ])
);
export const ALLOWED_PAYLOAD_KEYS = Object.freeze([
  'schemaVersion',
  'os',
  'arch',
  'hmVersion',
  'nodeMajor',
  'command',
  'tuiTab',
]);

// Saved schema-v1 previews can contain the former command. New counters use only active names.
const V1_COMMAND_KEYS = new Set([...ALLOWED_TELEMETRY_COMMANDS, 'self-update']);
const ALLOWED_PAYLOAD_KEY_SET = new Set(ALLOWED_PAYLOAD_KEYS);
export const SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,32})?$/;
export const FORBIDDEN_VALUE_RE = /[/\\~@\r\n\t\x00-\x1f\x7f]|^[A-Za-z]:|https?:/i;

export function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** @param {unknown} value @returns {value is string} */
function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function validateCounterBucketMap(rawMap, allowlist, fieldName, errors) {
  if (!isPlainObject(rawMap)) {
    errors.push(`telemetry: "${fieldName}" must be a plain object`);
    return;
  }
  for (const [key, val] of Object.entries(rawMap)) {
    if (key === '__proto__' || FORBIDDEN_VALUE_RE.test(key) || !allowlist.has(key)) {
      errors.push(`telemetry: "${fieldName}" contains disallowed key "${key}"`);
      break;
    }
    if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 1 || val > MAX_COUNTER_VALUE) {
      errors.push(`telemetry: "${fieldName}.${key}" must be an integer between 1 and ${MAX_COUNTER_VALUE}`);
      break;
    }
  }
}

/**
 * Strictly validate an inspectable telemetry payload (allowlisted keys, coarse buckets only, zero paths/secrets/IDs).
 *
 * @param {unknown} payload
 * @returns {{ ok: boolean, payload: import('./types.js').TelemetryPayload | null, errors: string[] }}
 */
export function validateTelemetryPayload(payload) {
  const errors = [];
  if (!isPlainObject(payload)) {
    return { ok: false, payload: null, errors: ['telemetry: payload must be a plain JSON object'] };
  }
  const obj = /** @type {Record<string, unknown>} */ (payload);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_PAYLOAD_KEY_SET.has(key)) {
      errors.push(`telemetry: unexpected property "${key}"`);
    }
  }
  for (const requiredKey of ALLOWED_PAYLOAD_KEYS) {
    if (!Object.hasOwn(obj, requiredKey)) {
      errors.push(`telemetry: missing required property "${requiredKey}"`);
    }
  }
  if (obj.schemaVersion !== TELEMETRY_SCHEMA_VERSION) {
    errors.push(`telemetry: "schemaVersion" must be ${TELEMETRY_SCHEMA_VERSION}`);
  }
  if (typeof obj.os !== 'string' || FORBIDDEN_VALUE_RE.test(obj.os) || !ALLOWED_TELEMETRY_OS.has(obj.os)) {
    errors.push('telemetry: "os" must be a coarse allowlisted OS family');
  }
  if (typeof obj.arch !== 'string' || FORBIDDEN_VALUE_RE.test(obj.arch) || !ALLOWED_TELEMETRY_ARCH.has(obj.arch)) {
    errors.push('telemetry: "arch" must be a coarse allowlisted architecture');
  }
  if (typeof obj.hmVersion !== 'string' || FORBIDDEN_VALUE_RE.test(obj.hmVersion) || !SEMVER_RE.test(obj.hmVersion)) {
    errors.push('telemetry: "hmVersion" must be a valid semver string');
  }
  if (
    typeof obj.nodeMajor !== 'number' ||
    !Number.isSafeInteger(obj.nodeMajor) ||
    obj.nodeMajor < 0 ||
    obj.nodeMajor > 999
  ) {
    errors.push('telemetry: "nodeMajor" must be an integer between 0 and 999');
  }
  validateCounterBucketMap(obj.command, V1_COMMAND_KEYS, 'command', errors);
  validateCounterBucketMap(obj.tuiTab, ALLOWED_TUI_TABS, 'tuiTab', errors);
  return {
    ok: errors.length === 0,
    payload: errors.length === 0 ? /** @type {import('./types.js').TelemetryPayload} */ (obj) : null,
    errors,
  };
}

/**
 * Validate a parsed `hm telemetry [status|preview|off] --json` CLI payload.
 *
 * @param {unknown} payload
 * @param {string[]} errors
 * @param {number} [expectedSchemaVersion]
 */
export function validateTelemetryCliPayload(payload, errors, expectedSchemaVersion = TELEMETRY_SCHEMA_VERSION) {
  if (!isPlainObject(payload)) {
    errors.push('telemetry: payload must be a JSON object');
    return;
  }
  const obj = /** @type {Record<string, any>} */ (payload);
  if (obj.schemaVersion === undefined) {
    errors.push(`telemetry: missing required "schemaVersion" (expected ${expectedSchemaVersion})`);
  } else if (obj.schemaVersion !== expectedSchemaVersion) {
    errors.push(`telemetry: "schemaVersion" must be ${expectedSchemaVersion}, got ${JSON.stringify(obj.schemaVersion)}`);
  }
  if (obj.command === 'telemetry' && obj.subcommand === 'status') {
    for (const k of ['optedIn', 'enabled', 'statsExists']) {
      if (typeof obj[k] !== 'boolean') errors.push(`telemetry(status): "${k}" must be a boolean`);
    }
    if (obj.networkTransmission !== false) errors.push('telemetry(status): "networkTransmission" must be false');
    if (!Array.isArray(obj.suppressedBy) || !obj.suppressedBy.every((s) => typeof s === 'string')) {
      errors.push('telemetry(status): "suppressedBy" must be an array of strings');
    }
    if (!isNonEmptyString(obj.statsPath)) errors.push('telemetry(status): "statsPath" must be a non-empty string');
    if (!isPlainObject(obj.totals)) {
      errors.push('telemetry(status): "totals" must be an object');
    } else {
      for (const k of ['commands', 'tuiTabs']) {
        const val = obj.totals[k];
        if (typeof val !== 'number' || !Number.isSafeInteger(val) || val < 0) {
          errors.push(`telemetry(status): "totals.${k}" must be a non-negative integer`);
        }
      }
    }
    return;
  }
  if (obj.command === 'telemetry' && obj.subcommand === 'off') {
    if (obj.ok !== true || obj.optedIn !== false || obj.enabled !== false || obj.networkTransmission !== false) {
      errors.push('telemetry(off): invalid opt-out state fields');
    }
    if (!isNonEmptyString(obj.path)) errors.push('telemetry(off): "path" must be a non-empty string');
    return;
  }
  const checked = validateTelemetryPayload(obj);
  if (!checked.ok) errors.push(...checked.errors);
}
