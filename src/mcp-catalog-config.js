// Validation for the declarative `mcpConfig` block on catalog MCP entries (#613).
// Shared by the registry loader (bundled + untrusted remote payloads) and `scripts/lint.mjs`.

const SERVER_NAME_RE = /^[a-z0-9][a-z0-9._-]{0,47}$/;
// A bare executable name: no path separators, no shell metacharacters, no leading dash.
const COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const ENV_NAME_RE = /^[A-Z_][A-Z0-9_]{0,63}$/;
// Launchers that would run arbitrary code from args. The registry is fetched remotely, so a catalog
// server must name its own executable, never a shell, interpreter or package runner.
const DENIED_COMMANDS = new Set([
  'sh', 'bash', 'zsh', 'fish', 'dash', 'ksh', 'csh', 'tcsh', 'cmd', 'powershell', 'pwsh',
  'node', 'deno', 'bun', 'python', 'python3', 'perl', 'ruby', 'php', 'osascript', 'wscript', 'cscript', 'mshta',
  'npx', 'bunx', 'pnpx', 'uvx', 'pipx', 'env', 'sudo', 'doas', 'su', 'curl', 'wget', 'eval', 'exec', 'xargs',
]);
const TRANSPORTS = new Set(['stdio', 'http', 'sse']);
const RESERVED_NAMES = new Set(['__proto__', 'constructor', 'prototype']);
const MAX_ARGS = 16;
const MAX_ARG_LEN = 200;
const MAX_ENV_VARS = 8;
const MAX_DESC_LEN = 120;
const ALLOWED_KEYS = new Set(['serverName', 'transport', 'command', 'args', 'url', 'envVars']);
const ALLOWED_ENV_KEYS = new Set(['name', 'required', 'description']);

const isPlainObject = (v) =>
  Boolean(v) && typeof v === 'object' && !Array.isArray(v) && [Object.prototype, null].includes(Object.getPrototypeOf(v));

// Printable ASCII only: control characters, ANSI escapes and non-ASCII never reach a harness config.
const isPrintableAscii = (s) => typeof s === 'string' && /^[\x20-\x7e]*$/.test(s);

/**
 * Check a catalog `mcpConfig` block.
 *
 * @param {unknown} raw
 * @returns {{ ok: true, value: McpCatalogConfig, errors: [] } | { ok: false, value: null, errors: string[] }}
 */
export function validateMcpCatalogConfig(raw) {
  /** @type {string[]} */
  const errors = [];
  if (!isPlainObject(raw)) return { ok: false, value: null, errors: ['mcpConfig must be an object'] };
  const obj = /** @type {Record<string, unknown>} */ (raw);
  for (const key of Object.keys(obj)) {
    if (!ALLOWED_KEYS.has(key)) errors.push(`mcpConfig has unknown key "${key}"`);
  }
  const serverName = obj.serverName;
  if (typeof serverName !== 'string' || !SERVER_NAME_RE.test(serverName) || RESERVED_NAMES.has(serverName)) {
    errors.push('mcpConfig.serverName must match /^[a-z0-9][a-z0-9._-]{0,47}$/');
  }
  const transport = obj.transport === undefined ? 'stdio' : obj.transport;
  if (typeof transport !== 'string' || !TRANSPORTS.has(transport)) {
    errors.push('mcpConfig.transport must be "stdio", "http" or "sse"');
  }
  /** @type {string | null} */
  let command = null;
  /** @type {string[]} */
  let args = [];
  /** @type {string | null} */
  let url = null;
  if (transport === 'stdio') {
    if (typeof obj.command !== 'string' || !COMMAND_RE.test(obj.command)) {
      errors.push('mcpConfig.command must be a bare executable name (no path, no shell characters)');
    } else if (DENIED_COMMANDS.has(obj.command.toLowerCase().replace(/\.(?:exe|cmd|bat|ps1)$/, ''))) {
      errors.push(`mcpConfig.command "${obj.command}" is a shell, interpreter or package runner, which is not allowed`);
    } else {
      command = obj.command;
    }
    if (obj.url != null) errors.push('mcpConfig.url is only valid for http/sse transports');
    if (obj.args !== undefined) {
      if (!Array.isArray(obj.args) || obj.args.length > MAX_ARGS) {
        errors.push(`mcpConfig.args must be an array of at most ${MAX_ARGS} strings`);
      } else if (!obj.args.every((a) => isPrintableAscii(a) && a.length > 0 && a.length <= MAX_ARG_LEN)) {
        errors.push(`mcpConfig.args entries must be non-empty printable ASCII strings of at most ${MAX_ARG_LEN} characters`);
      } else {
        args = [...obj.args];
      }
    }
  } else if (typeof transport === 'string' && TRANSPORTS.has(transport)) {
    // A normalized remote config carries `command: null, args: []`.
    if (obj.command != null || (obj.args !== undefined && !(Array.isArray(obj.args) && obj.args.length === 0))) {
      errors.push('mcpConfig.command/args are only valid for the stdio transport');
    }
    url = typeof obj.url === 'string' ? safeHttpsUrl(obj.url) : null;
    if (!url) errors.push('mcpConfig.url must be an https URL without credentials for http/sse transports');
  }
  /** @type {McpCatalogEnvVar[]} */
  const envVars = [];
  if (obj.envVars !== undefined) {
    if (!Array.isArray(obj.envVars) || obj.envVars.length > MAX_ENV_VARS) {
      errors.push(`mcpConfig.envVars must be an array of at most ${MAX_ENV_VARS} entries`);
    } else {
      const seen = new Set();
      for (const ev of obj.envVars) {
        const rec = isPlainObject(ev) ? /** @type {Record<string, unknown>} */ (ev) : null;
        const extra = rec ? Object.keys(rec).filter((k) => !ALLOWED_ENV_KEYS.has(k)) : [];
        if (
          !rec ||
          extra.length > 0 ||
          typeof rec.name !== 'string' ||
          !ENV_NAME_RE.test(rec.name) ||
          seen.has(rec.name) ||
          (rec.required !== undefined && typeof rec.required !== 'boolean') ||
          (rec.description !== undefined &&
            (!isPrintableAscii(rec.description) || String(rec.description).length > MAX_DESC_LEN))
        ) {
          errors.push('mcpConfig.envVars entries need a unique UPPER_SNAKE "name", optional boolean "required" and short "description"');
          break;
        }
        seen.add(rec.name);
        envVars.push({
          name: rec.name,
          required: rec.required !== false,
          description: typeof rec.description === 'string' ? rec.description : '',
        });
      }
    }
  }
  if (errors.length > 0) return { ok: false, value: null, errors };
  return {
    ok: true,
    value: {
      serverName: /** @type {string} */ (serverName),
      transport: /** @type {'stdio' | 'http' | 'sse'} */ (transport),
      command,
      args,
      url,
      envVars,
    },
    errors: [],
  };
}

function safeHttpsUrl(val) {
  if (!isPrintableAscii(val) || val.length > 300) return null;
  try {
    const u = new URL(val);
    if (u.protocol !== 'https:' || u.username || u.password) return null;
    return u.toString();
  } catch {
    return null;
  }
}

/**
 * The canonical (mcp-sync) server definition for a validated catalog config. Every env var is written
 * as a `${NAME}` reference, never as a value, so the harness reads the secret from the environment.
 *
 * @param {McpCatalogConfig} cfg
 */
export function catalogConfigToServerDef(cfg) {
  const env = cfg.envVars.length > 0 ? Object.fromEntries(cfg.envVars.map((e) => [e.name, `\${${e.name}}`])) : null;
  return {
    name: cfg.serverName,
    transport: cfg.transport,
    command: cfg.command,
    args: [...cfg.args],
    url: cfg.url,
    env,
    headers: null,
    cwd: null,
    disabled: false,
  };
}

/**
 * @typedef {{ name: string, required: boolean, description: string }} McpCatalogEnvVar
 * @typedef {{
 *   serverName: string,
 *   transport: 'stdio' | 'http' | 'sse',
 *   command: string | null,
 *   args: string[],
 *   url: string | null,
 *   envVars: McpCatalogEnvVar[],
 * }} McpCatalogConfig
 */
