// Deterministic Codex TOML serialization and section-preserving updater for MCP servers.

import { extractAuthSchemeEnvRef, extractEnvVarName, hasEnvRefToken } from './secrets.js';
import {
  findInlineCodexServerNames,
  findTomlValueEndLine,
  formatTomlKey,
  formatTomlString,
  parseTomlKeyValueLine,
  scanTomlSections,
} from './toml-parser.js';

/** @typedef {NonNullable<ReturnType<typeof import('./normalize.js').normalizeMcpServerDef>>} NormalizedMcpServer */

const CODEX_SYNC_MANAGED_KEYS = new Set([
  'command',
  'args',
  'cwd',
  'url',
  'type',
  'transport',
  'enabled',
  'disabled',
  'bearer_token_env_var',
  'env_vars',
  // Inline-table / dotted-key forms of the managed `[mcp_servers.<name>.<sub>]` sections.
  'env',
  'http_headers',
  'env_http_headers',
  'headers',
]);

/**
 * Extract non-sync-managed lines (e.g. `tool_timeout_sec`, `enabled_tools`, `disabled_tools`)
 * from an existing Codex `[mcp_servers.<name>]` primary section so harness-specific security settings are preserved.
 * Every key's COMPLETE value is tracked, so a managed key is dropped whole (multiline strings, inline
 * tables such as `env = { ... }`, arrays containing a quoted `]`) and no partial line or stale
 * inline credential is left behind.
 *
 * @param {string[]} sectionLines
 * @returns {string[]}
 */
function extractPreservedCodexServerLines(sectionLines) {
  const preserved = [];
  for (let i = 1; i < sectionLines.length; i++) {
    const line = sectionLines[i];
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed.startsWith('#')) {
      preserved.push(line);
      continue;
    }
    const kv = parseTomlKeyValueLine(line);
    if (!kv) {
      preserved.push(line);
      continue;
    }
    const endIdx = findTomlValueEndLine(sectionLines, i, kv.rhsCol);
    if (!CODEX_SYNC_MANAGED_KEYS.has(kv.key.toLowerCase())) {
      for (let j = i; j <= endIdx; j++) preserved.push(sectionLines[j]);
    }
    i = endIdx;
  }
  return preserved;
}

/**
 * Return the lines of a primary `[mcp_servers.<name>]` section with the server switched off: every
 * `enabled` / `disabled` key is dropped and `enabled = false` follows the header. All other lines stay.
 *
 * @param {string[]} sectionLines
 * @returns {string[]}
 */
function disableCodexServerSection(sectionLines) {
  const out = [sectionLines[0], 'enabled = false'];
  for (let i = 1; i < sectionLines.length; i++) {
    const kv = parseTomlKeyValueLine(sectionLines[i]);
    if (!kv) {
      out.push(sectionLines[i]);
      continue;
    }
    const endIdx = findTomlValueEndLine(sectionLines, i, kv.rhsCol);
    const key = kv.key.toLowerCase();
    if (!(kv.rest.length === 0 && (key === 'enabled' || key === 'disabled'))) {
      for (let j = i; j <= endIdx; j++) out.push(sectionLines[j]);
    }
    i = endIdx;
  }
  return out;
}

/**
 * Translate a canonical MCP server into Codex TOML structure using native env-var syntax:
 * - `Authorization: Bearer ${TOKEN}` -> `bearer_token_env_var = "TOKEN"`
 * - `Header: ${VAR}` -> `[mcp_servers.<name>.env_http_headers]` `Header = "VAR"`
 * - `env: { FOO: "${FOO}" }` -> `env_vars = ["FOO"]`
 * - `env: { NODE_ENV: "production" }` -> `[mcp_servers.<name>.env]` `NODE_ENV = "production"`
 * Rejects unrepresentable mappings (e.g. renamed env passthrough `FOO = "${BAR}"` or partial header interpolation).
 *
 * @param {NormalizedMcpServer} server
 * @returns {{
 *   ok: boolean,
 *   reason: string | null,
 *   bearerTokenEnvVar: string | null,
 *   envVars: string[],
 *   literalEnv: Record<string, string>,
 *   envHttpHeaders: Record<string, string>,
 *   literalHttpHeaders: Record<string, string>,
 * }}
 */
function mapServerToCodexTomlFields(server) {
  /** @type {string | null} */
  let bearerTokenEnvVar = null;
  /** @type {string[]} */
  const envVars = [];
  /** @type {Record<string, string>} */
  const literalEnv = {};
  /** @type {Record<string, string>} */
  const envHttpHeaders = {};
  /** @type {Record<string, string>} */
  const literalHttpHeaders = {};

  if (server.env) {
    for (const k of Object.keys(server.env).sort()) {
      const v = server.env[k];
      const refName = extractEnvVarName(v);
      if (refName) {
        if (refName !== k) {
          return {
            ok: false,
            reason: `Codex TOML cannot map env.${k} from a different variable \${${refName}} without resolving its value.`,
            bearerTokenEnvVar: null,
            envVars: [],
            literalEnv: {},
            envHttpHeaders: {},
            literalHttpHeaders: {},
          };
        }
        envVars.push(refName);
      } else if (hasEnvRefToken(v)) {
        return {
          ok: false,
          reason: `Codex TOML cannot interpolate partial env reference inside env.${k}.`,
          bearerTokenEnvVar: null,
          envVars: [],
          literalEnv: {},
          envHttpHeaders: {},
          literalHttpHeaders: {},
        };
      } else {
        literalEnv[k] = v;
      }
    }
  }

  if (server.headers) {
    for (const k of Object.keys(server.headers).sort()) {
      const v = server.headers[k];
      const authRef = extractAuthSchemeEnvRef(v);
      if (authRef) {
        if (k.toLowerCase() === 'authorization' && authRef.scheme.toLowerCase() === 'bearer') {
          bearerTokenEnvVar = authRef.varName;
          continue;
        }
        return {
          ok: false,
          reason: `Codex TOML cannot represent header "${k}" with scheme "${authRef.scheme} \${${authRef.varName}}".`,
          bearerTokenEnvVar: null,
          envVars: [],
          literalEnv: {},
          envHttpHeaders: {},
          literalHttpHeaders: {},
        };
      }
      const pureRef = extractEnvVarName(v);
      if (pureRef) {
        envHttpHeaders[k] = pureRef;
        continue;
      }
      if (hasEnvRefToken(v)) {
        return {
          ok: false,
          reason: `Codex TOML cannot interpolate partial env reference inside header "${k}".`,
          bearerTokenEnvVar: null,
          envVars: [],
          literalEnv: {},
          envHttpHeaders: {},
          literalHttpHeaders: {},
        };
      }
      literalHttpHeaders[k] = v;
    }
  }

  return {
    ok: true,
    reason: null,
    bearerTokenEnvVar,
    envVars,
    literalEnv,
    envHttpHeaders,
    literalHttpHeaders,
  };
}

/**
 * Serialize a single canonical MCP server into deterministic Codex TOML `[mcp_servers.<name>]` block(s),
 * preserving any extra harness-specific lines (`preservedLines`) from an existing entry.
 *
 * @param {NormalizedMcpServer} server
 * @param {string[]} [preservedLines]
 * @returns {{ ok: boolean, text: string | null, reason: string | null }}
 */
export function serializeCodexMcpServerBlock(server, preservedLines = []) {
  if (server.transport === 'sse') {
    return {
      ok: false,
      text: null,
      reason: 'Codex supports streamable HTTP only; a legacy SSE server cannot be represented.',
    };
  }
  // Codex reads these fields literally: a `${VAR}` reference would reach the server unexpanded.
  /** @type {Array<[string, unknown]>} */
  const literalFields =
    server.transport === 'http'
      ? [['url', server.url]]
      : [
          ['command', server.command],
          ...(server.args || []).map((a, i) => /** @type {[string, unknown]} */ ([`args[${i}]`, a])),
          ['cwd', server.cwd],
        ];
  const unresolved = literalFields.filter(([, v]) => hasEnvRefToken(v)).map(([f]) => f);
  if (unresolved.length > 0) {
    return {
      ok: false,
      text: null,
      reason: `Codex does not expand \${VAR} references in ${unresolved.join(', ')}.`,
    };
  }

  const mapped = mapServerToCodexTomlFields(server);
  if (!mapped.ok) {
    return { ok: false, text: null, reason: mapped.reason };
  }

  const key = formatTomlKey(server.name);
  const lines = [`[mcp_servers.${key}]`];

  if (server.transport === 'http') {
    if (server.url) {
      lines.push(`url = ${formatTomlString(server.url)}`);
    }
    if (mapped.bearerTokenEnvVar) {
      lines.push(`bearer_token_env_var = ${formatTomlString(mapped.bearerTokenEnvVar)}`);
    }
  } else {
    if (server.command) {
      lines.push(`command = ${formatTomlString(server.command)}`);
    }
    if (Array.isArray(server.args) && server.args.length > 0) {
      lines.push(`args = [${server.args.map((a) => formatTomlString(a)).join(', ')}]`);
    }
    if (server.cwd) {
      lines.push(`cwd = ${formatTomlString(server.cwd)}`);
    }
  }

  if (mapped.envVars.length > 0) {
    lines.push(`env_vars = [${mapped.envVars.map((v) => formatTomlString(v)).join(', ')}]`);
  }

  if (server.disabled) {
    lines.push('enabled = false');
  }

  for (const extraLine of preservedLines) {
    lines.push(extraLine);
  }

  if (Object.keys(mapped.literalEnv).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${key}.env]`);
    for (const k of Object.keys(mapped.literalEnv).sort()) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(mapped.literalEnv[k])}`);
    }
  }

  if (Object.keys(mapped.literalHttpHeaders).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${key}.http_headers]`);
    for (const k of Object.keys(mapped.literalHttpHeaders).sort()) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(mapped.literalHttpHeaders[k])}`);
    }
  }

  if (Object.keys(mapped.envHttpHeaders).length > 0) {
    lines.push('');
    lines.push(`[mcp_servers.${key}.env_http_headers]`);
    for (const k of Object.keys(mapped.envHttpHeaders).sort()) {
      lines.push(`${formatTomlKey(k)} = ${formatTomlString(mapped.envHttpHeaders[k])}`);
    }
  }

  return { ok: true, text: lines.join('\n'), reason: null };
}

/**
 * Update `.codex/config.toml` deterministically with synced `[mcp_servers.<name>]` blocks
 * without corrupting multiline strings, `[[array.of.tables]]`, unrelated sections, or preserved per-server settings.
 *
 * @param {string | null} existingToml
 * @param {NormalizedMcpServer[]} servers
 * @param {{ removeNames?: Iterable<string>, managedNames?: Iterable<string> }} [opts] `removeNames`:
 *   server names whose sections are dropped entirely. `managedNames`: names that an earlier sync wrote
 *   here; a managed server that is now disabled AND cannot be rendered has its existing block set to
 *   `enabled = false`, so the old definition never stays active while sync reports success
 * @returns {{ content: string, warnings: string[], code: string | null, error: string | null, written: string[], skipped: string[] }}
 *   `written`: names of the servers that the output holds as rendered here. `skipped`: names that Codex
 *   cannot represent (each one also has a warning). `error` is
 *   set (and `content` is the unchanged input) when a server to write or remove is defined as an inline
 *   table or dotted key: the rewrite is refused, so no duplicate TOML table is ever emitted
 */
export function updateCodexConfigToml(existingToml, servers, opts = {}) {
  const warnings = [];
  const removeSet = new Set(opts.removeNames || []);
  const managedSet = new Set(opts.managedNames || []);
  const raw = typeof existingToml === 'string' ? existingToml.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n') : '';
  const serverByName = new Map(servers.map((s) => [s.name, s]));

  /** @type {string[]} */
  const skipped = [];
  if (!raw.trim()) {
    const blocks = [];
    const written = [];
    for (const s of servers) {
      const ser = serializeCodexMcpServerBlock(s, []);
      if (!ser.ok || ser.text === null) {
        warnings.push(`Skipped MCP server "${s.name}" for Codex: ${ser.reason}`);
        skipped.push(s.name);
        continue;
      }
      blocks.push(ser.text);
      written.push(s.name);
    }
    return { content: blocks.length > 0 ? `${blocks.join('\n\n')}\n` : '', warnings, code: null, error: null, written, skipped };
  }

  const sections = scanTomlSections(raw);

  const inlineNames = findInlineCodexServerNames(sections);
  if (inlineNames.size > 0) {
    const touched = [...new Set([...serverByName.keys(), ...removeSet])];
    const blocked = inlineNames.has('*') ? touched : touched.filter((n) => inlineNames.has(n));
    if (blocked.length > 0) {
      return {
        content: raw,
        warnings,
        written: [],
        skipped,
        code: 'CODEX_INLINE_SERVER_TABLE',
        error: `Refused to rewrite Codex TOML: MCP server(s) ${blocked.map((n) => `"${n}"`).join(', ')} are defined as an inline table or dotted key (for example \`mcp_servers.${formatTomlKey(blocked[0])} = { ... }\`). Convert each one to a \`[mcp_servers.<name>]\` table, then run sync again.`,
      };
    }
  }

  // Collect preserved extra lines for any existing primary [mcp_servers.<name>] section we are updating
  /** @type {Map<string, string[]>} */
  const preservedByServer = new Map();
  for (const sec of sections) {
    if (sec.mcpName && !sec.mcpSub && serverByName.has(sec.mcpName)) {
      preservedByServer.set(sec.mcpName, extractPreservedCodexServerLines(sec.lines));
    }
  }

  // Pre-serialize all target servers so unrepresentable servers are skipped cleanly without dropping existing entries
  /** @type {Map<string, string>} */
  const serializedByName = new Map();
  // Managed servers that are disabled in the source but cannot be rendered: their existing block is
  // kept and switched to `enabled = false` instead of staying active.
  /** @type {Set<string>} */
  const disableInPlace = new Set();
  for (const s of servers) {
    const ser = serializeCodexMcpServerBlock(s, preservedByServer.get(s.name) || []);
    if (!ser.ok || ser.text === null) {
      if (s.disabled && managedSet.has(s.name) && preservedByServer.has(s.name)) {
        disableInPlace.add(s.name);
        warnings.push(
          `Disabled previously synced MCP server "${s.name}" in the Codex config (\`enabled = false\`): it is disabled in the canonical source and its new definition cannot be rendered (${ser.reason})`
        );
        continue;
      }
      warnings.push(`Skipped MCP server "${s.name}" for Codex: ${ser.reason}`);
      skipped.push(s.name);
      continue;
    }
    serializedByName.set(s.name, ser.text);
  }

  const emittedServers = new Set();
  /** @type {string[]} */
  const outputBlocks = [];

  const trimTrailingBlanks = (arr) => {
    const copy = [...arr];
    while (copy.length > 0 && copy[copy.length - 1].trim() === '') {
      copy.pop();
    }
    return copy;
  };

  for (const sec of sections) {
    if (sec.mcpName && removeSet.has(sec.mcpName) && !serverByName.has(sec.mcpName)) {
      continue;
    }
    if (sec.mcpName && serializedByName.has(sec.mcpName)) {
      const isManagedSub =
        sec.mcpSub === null ||
        sec.mcpSub === 'env' ||
        sec.mcpSub === 'http_headers' ||
        sec.mcpSub === 'env_http_headers' ||
        sec.mcpSub === 'headers';
      if (isManagedSub) {
        if (!emittedServers.has(sec.mcpName)) {
          emittedServers.add(sec.mcpName);
          outputBlocks.push(/** @type {string} */ (serializedByName.get(sec.mcpName)));
        }
        continue;
      }
    }
    const secLines =
      sec.mcpName && sec.mcpSub === null && disableInPlace.has(sec.mcpName) ? disableCodexServerSection(sec.lines) : sec.lines;
    const trimmed = trimTrailingBlanks(secLines);
    if (trimmed.length > 0) {
      outputBlocks.push(trimmed.join('\n'));
    }
  }

  for (const server of servers) {
    if (serializedByName.has(server.name) && !emittedServers.has(server.name)) {
      emittedServers.add(server.name);
      outputBlocks.push(/** @type {string} */ (serializedByName.get(server.name)));
    }
  }

  return {
    content: outputBlocks.length > 0 ? `${outputBlocks.join('\n\n')}\n` : '',
    warnings,
    code: null,
    error: null,
    written: [...serializedByName.keys()],
    skipped,
  };
}
