// Format-specific MCP target rendering (JSON & Codex TOML), target parsing, round-tripping, and diff sanitization.

import { editOpenCodeJsonc, isOpenCodeV2, mcpMap, setMcpMap } from '../../opencode-mcp.js';
import { jsonDeepEqual } from '../../json-equal.js';
import { parseJsoncSafe } from '../../ecosystem/shared.js';
import { redactSecretsText } from '../../redaction.js';
import {
  canonicalizeEnvRefs,
  inspectMcpServerForSecrets,
  translateToCursorEnvRefs,
  translateToOpenCodeEnvRefs,
} from './secrets.js';
import {
  extractCanonicalServersFromJson,
  findMalformedMcpServerMaps,
  findMcpServerNameProblems,
  normalizeMcpServerDef,
} from './normalize.js';
import {
  formatTomlKey,
  parseCodexTomlMcpServers,
  parseCodexTomlMcpServersDetailed,
  scanTomlSections,
} from './toml-parser.js';
import { updateCodexConfigToml } from './toml-writer.js';

/** @typedef {typeof import('./targets.js').MCP_SYNC_TARGETS[number]} McpSyncTargetDef */
/** @typedef {NonNullable<ReturnType<typeof normalizeMcpServerDef>>} NormalizedMcpServer */

const MCP_HEADER_ALIASES = Object.freeze(['headers', 'http_headers', 'httpHeaders']);
const MCP_ENV_ALIASES = Object.freeze(['env', 'environment']);

/**
 * Merge sync-managed fields onto an existing target server entry so harness-specific security settings
 * (`excludeTools`, `includeTools`, `trust`, `timeout`, `autoApprove`, etc.) are preserved intact.
 *
 * @param {string} format
 * @param {NormalizedMcpServer} server
 * @param {Record<string, any> | null} existingEntry
 * @param {{ canonical?: boolean, v2?: boolean }} [opts] `canonical`: the entry goes into an hm-owned canonical SOURCE
 *   file (`hm.mcp.json`), where `disabled: true` is the canonical way to record a disabled server. It is
 *   NOT set when the source is Claude's live `.mcp.json`: Claude ignores the field and would start the server
 * @returns {{ skip: boolean, reason: string | null, entry: Record<string, any> | null }}
 */
export function mergeServerForJsonTarget(format, server, existingEntry = null, opts = {}) {
  const isRemote = server.transport === 'http' || server.transport === 'sse';
  const base = existingEntry && typeof existingEntry === 'object' && !Array.isArray(existingEntry)
    ? { ...existingEntry }
    : {};

  // Never emit disabled servers as active configs in targets that lack a native disabled representation!
  // Claude Code does not honor a per-server `disabled` field in a project `.mcp.json`.
  const lacksDisabledState =
    format === 'gemini-json' || format === 'cursor-json' || (format === 'claude-json' && !opts.canonical);
  if (server.disabled && lacksDisabledState) {
    return {
      skip: true,
      reason: `Skipped disabled MCP server "${server.name}" for ${format} (target format does not represent disabled state natively).`,
      entry: null,
    };
  }

  for (const key of ['command', 'args', 'url', 'httpUrl', 'env', 'headers', 'cwd', 'type']) delete base[key];
  if (format === 'opencode-json') {
    delete base.environment;
    delete base.disabled;
    delete base.enabled;
    if (opts.v2) base.disabled = server.disabled;
    else base.enabled = !server.disabled;
    if (isRemote) {
      base.type = 'remote';
      if (server.url) base.url = translateToOpenCodeEnvRefs(server.url);
      if (server.headers) {
        base.headers = Object.fromEntries(
          Object.entries(server.headers).map(([k, v]) => [k, translateToOpenCodeEnvRefs(v)])
        );
      }
      return { skip: false, reason: null, entry: base };
    }
    base.type = 'local';
    if (opts.v2 && server.cwd) base.cwd = translateToOpenCodeEnvRefs(server.cwd);
    // Preserve empty string arguments unchanged in OpenCode command vector!
    base.command = [translateToOpenCodeEnvRefs(server.command || ''), ...(server.args || []).map((a) => translateToOpenCodeEnvRefs(a))];
    if (server.env) {
      base.environment = Object.fromEntries(
        Object.entries(server.env).map(([k, v]) => [k, translateToOpenCodeEnvRefs(v)])
      );
    }
    return { skip: false, reason: null, entry: base };
  }

  if (format === 'gemini-json') {
    if (isRemote) {
      if (server.transport === 'sse') {
        base.url = server.url;
      } else {
        base.httpUrl = server.url;
      }
      if (server.headers) base.headers = { ...server.headers };
      return { skip: false, reason: null, entry: base };
    }
    base.command = server.command;
    if (server.args.length > 0) base.args = [...server.args];
    if (server.env) base.env = { ...server.env };
    if (server.cwd) base.cwd = server.cwd;
    return { skip: false, reason: null, entry: base };
  }

  if (format === 'cursor-json') {
    // Cursor interpolates `${env:NAME}`; a plain `${NAME}` is not expanded.
    /** @param {Record<string, string>} map */
    const toCursorMap = (map) =>
      Object.fromEntries(Object.entries(map).map(([k, v]) => [k, translateToCursorEnvRefs(v)]));
    if (isRemote) {
      base.url = server.url ? translateToCursorEnvRefs(server.url) : server.url;
      if (server.headers) base.headers = toCursorMap(server.headers);
      return { skip: false, reason: null, entry: base };
    }
    base.command = server.command ? translateToCursorEnvRefs(server.command) : server.command;
    if (server.args.length > 0) base.args = server.args.map((a) => translateToCursorEnvRefs(a));
    if (server.env) base.env = toCursorMap(server.env);
    if (server.cwd) base.cwd = translateToCursorEnvRefs(server.cwd);
    return { skip: false, reason: null, entry: base };
  }

  // claude-json (.mcp.json)
  // Both spellings of the state: a stale `enabled: false` would otherwise keep the server disabled.
  delete base.disabled;
  delete base.enabled;
  if (isRemote) {
    base.type = server.transport;
    base.url = server.url;
    if (server.headers) base.headers = { ...server.headers };
    if (server.disabled) base.disabled = true;
    return { skip: false, reason: null, entry: base };
  }
  base.command = server.command;
  if (server.args.length > 0) base.args = [...server.args];
  if (server.env) base.env = { ...server.env };
  if (server.cwd) base.cwd = server.cwd;
  if (server.disabled) base.disabled = true;
  return { skip: false, reason: null, entry: base };
}

/**
 * Render the updated target file content (JSON or Codex TOML) preserving unrelated settings/sections
 * and per-server security restrictions.
 *
 * @param {McpSyncTargetDef | { id: 'agy', format: 'gemini-json', relPath: string }} targetDef
 * @param {string | null} existingContent
 * @param {NormalizedMcpServer[]} servers
 * @param {{ removeNames?: Iterable<string>, managedNames?: Iterable<string>, preserveJsonc?: boolean, deferJsoncRefusal?: boolean }} [opts] `removeNames`:
 *   previously managed server names to delete from the target. `managedNames`: names that an earlier
 *   sync wrote to this target; a managed server that is now disabled is REMOVED from a target that
 *   cannot represent the disabled state (Gemini, Cursor), so no active copy stays behind.
 *   `deferJsoncRefusal`: for a commented JSONC file that needs a change, return the rendered content
 *   with `jsoncRefusal` set instead of failing; the caller must refuse before it WRITES that content
 * @returns {{ ok: boolean, content: string | null, warnings: string[], error: string | null, code?: string | null, written: string[], jsoncRefusal?: string | null }}
 *   `written`: names of the servers that the rendered content holds as rendered here (skipped servers are not in it)
 */
export function renderMcpTargetContent(targetDef, existingContent, servers, opts = {}) {
  const removeNames = [...(opts.removeNames || [])];
  const managedNames = new Set(opts.managedNames || []);
  if (targetDef.format === 'codex-toml') {
    const res = updateCodexConfigToml(existingContent, servers, { removeNames, managedNames });
    if (res.error) {
      return { ok: false, content: null, warnings: res.warnings, error: `${targetDef.relPath}: ${res.error}`, code: res.code, written: [] };
    }
    return {
      ok: true,
      content: res.content,
      warnings: res.warnings,
      error: null,
      written: res.written,
    };
  }

  /** @type {Record<string, any>} */
  let doc = {};
  /** @type {Record<string, any> | null} */
  let parsedExisting = null;
  if (typeof existingContent === 'string' && existingContent.trim()) {
    const parsed = parseJsoncSafe(existingContent);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return {
        ok: false,
        content: null,
        warnings: [],
        error: `Existing ${targetDef.relPath} is not a valid JSON object; refusing to overwrite corrupted config.`,
        written: [],
      };
    }
    parsedExisting = parsed;
    doc = { ...parsed };
  }

  const rootKey = targetDef.format === 'opencode-json' ? 'mcp' : 'mcpServers';
  if (rootKey === 'mcp' && findMalformedMcpServerMaps(doc, [rootKey]).length) {
    return { ok: false, content: null, warnings: [], error: `Invalid MCP map in ${targetDef.relPath}.`, written: [] };
  }
  const map = mcpMap(doc, rootKey);
  const existingMap = map && typeof map === 'object' && !Array.isArray(map) ? { ...map } : {};
  const v2 = rootKey === 'mcp' && isOpenCodeV2(doc.mcp);
  const warnings = [];
  /** @type {string[]} */
  const written = [];
  for (const name of removeNames) {
    delete existingMap[name];
  }

  for (const server of servers) {
    // Own properties only: `constructor` or `__proto__` must never resolve through the prototype.
    const existingEntry = Object.hasOwn(existingMap, server.name) ? existingMap[server.name] : null;
    const merged = mergeServerForJsonTarget(targetDef.format, server, existingEntry, { v2 });
    if (merged.skip) {
      // A disabled server is never installed as active. An entry that an earlier sync wrote is
      // removed too: left in place, it stays ACTIVE in a target that has no disabled state. A local
      // edit of the target file is still caught first, as drift, by the file-level hash check.
      if (server.disabled && managedNames.has(server.name) && Object.hasOwn(existingMap, server.name)) {
        delete existingMap[server.name];
        warnings.push(
          `Removed previously synced MCP server "${server.name}" from ${targetDef.relPath}: it is disabled in the canonical source and ${targetDef.format} cannot represent a disabled server.`
        );
      } else if (merged.reason) {
        warnings.push(merged.reason);
      }
      continue;
    }
    if (merged.entry) {
      if (targetDef.id === 'agy' && !server.disabled) {
        delete merged.entry.enabled;
        delete merged.entry.disabled;
      }
      Object.defineProperty(existingMap, server.name, {
        value: merged.entry,
        writable: true,
        enumerable: true,
        configurable: true,
      });
      written.push(server.name);
    }
  }

  setMcpMap(doc, rootKey, existingMap);
  if ((rootKey === 'mcp' || opts.preserveJsonc) && parsedExisting) {
    const content = editOpenCodeJsonc(existingContent, parsedExisting, doc);
    if (content === null) return { ok: false, content, warnings, error: `Cannot safely edit ${targetDef.relPath}. Check for duplicate keys.`, written: [] };
    return { ok: true, content, warnings, error: null, written };
  }
  // JSON.stringify drops JSONC comments. Keep the file as it is when nothing changes; otherwise refuse.
  if (parsedExisting && typeof existingContent === 'string' && jsoncHasComments(existingContent)) {
    if (jsonDeepEqual(parsedExisting, doc)) {
      return { ok: true, content: existingContent, warnings, error: null, written };
    }
    if (opts.deferJsoncRefusal) {
      return {
        ok: true,
        content: `${JSON.stringify(doc, null, 2)}\n`,
        warnings,
        error: null,
        written,
        jsoncRefusal: jsoncCommentsError(targetDef.relPath),
      };
    }
    return { ok: false, content: null, warnings, error: jsoncCommentsError(targetDef.relPath), code: 'JSONC_COMMENTS_PRESENT', written: [] };
  }
  return {
    ok: true,
    content: `${JSON.stringify(doc, null, 2)}\n`,
    warnings,
    error: null,
    written,
  };
}

/**
 * Return true when JSONC text holds a `//` or a block comment outside a string.
 *
 * @param {string} text
 * @returns {boolean}
 */
export function jsoncHasComments(text) {
  let inStr = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inStr) {
      if (ch === '\\') i++;
      else if (ch === '"') inStr = false;
    } else if (ch === '"') {
      inStr = true;
    } else if (ch === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      return true;
    }
  }
  return false;
}

/** @param {string} relPath */
export function jsoncCommentsError(relPath) {
  return `Refused to rewrite ${relPath}: the file contains JSONC comments, and a rewrite would remove them. Remove the comments (or leave this file out with --targets), then run sync again.`;
}

/**
 * Redact unsafe MCP server fields (including high-entropy opaque args/env/headers/URLs flagged by
 * `inspectMcpServerForSecrets`) BEFORE building terminal or JSON diff previews.
 *
 * @param {McpSyncTargetDef} targetDef
 * @param {string | null} rawContent
 * @returns {string | null}
 */
export function sanitizeMcpContentForDiff(targetDef, rawContent) {
  if (rawContent === null || rawContent === undefined) return null;
  const text = String(rawContent);
  if (!text.trim()) return text;

  if (targetDef.format === 'codex-toml') {
    const parsedServers = parseCodexTomlMcpServers(text);
    const unsafeNames = new Set();
    for (const srv of parsedServers) {
      if (!inspectMcpServerForSecrets(srv.name, srv).safe) {
        unsafeNames.add(srv.name);
      }
    }
    if (unsafeNames.size === 0) {
      return redactSecretsText(text);
    }
    const sections = scanTomlSections(text);
    const emittedRedacted = new Set();
    const outBlocks = [];
    for (const sec of sections) {
      if (sec.mcpName && unsafeNames.has(sec.mcpName)) {
        if (!emittedRedacted.has(sec.mcpName)) {
          emittedRedacted.add(sec.mcpName);
          outBlocks.push(`[mcp_servers.${formatTomlKey(sec.mcpName)}]\n# [REDACTED: contains plaintext secret]`);
        }
        continue;
      }
      outBlocks.push(sec.lines.join('\n'));
    }
    return redactSecretsText(`${outBlocks.join('\n\n')}\n`);
  }

  const parsed = parseJsoncSafe(text);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return redactSecretsText(text);
  }
  const cloned = JSON.parse(JSON.stringify(parsed));
  let modified = false;
  for (const key of ['mcpServers', 'mcp', 'servers', 'mcp_servers']) {
    const map = mcpMap(cloned, key);
    if (!map || typeof map !== 'object' || Array.isArray(map)) continue;
    for (const [name, rawCfg] of Object.entries(map)) {
      const norm = normalizeMcpServerDef(name, rawCfg, { dialect: targetDef.format });
      if (!norm) continue;
      const sec = inspectMcpServerForSecrets(name, norm);
      if (!sec.safe) {
        modified = true;
        const entry = map[name];
        if (entry && typeof entry === 'object' && !Array.isArray(entry)) {
          for (const f of sec.findings) {
            if (f.field === 'url') {
              if (typeof entry.url === 'string') entry.url = '[REDACTED]';
              if (typeof entry.httpUrl === 'string') entry.httpUrl = '[REDACTED]';
            } else if (f.field === 'command') {
              if (Array.isArray(entry.command)) entry.command[0] = '[REDACTED]';
              else entry.command = '[REDACTED]';
            } else if (f.field.startsWith('args[')) {
              const idx = Number(f.field.slice(5, -1));
              if (Number.isInteger(idx)) {
                if (Array.isArray(entry.args) && idx < entry.args.length) entry.args[idx] = '[REDACTED]';
                else if (Array.isArray(entry.command) && idx + 1 < entry.command.length) entry.command[idx + 1] = '[REDACTED]';
              }
            } else if (f.field.startsWith('env.')) {
              const ek = f.field.slice(4);
              if (entry.env && typeof entry.env === 'object' && ek in entry.env) entry.env[ek] = '[REDACTED]';
              if (entry.environment && typeof entry.environment === 'object' && ek in entry.environment) entry.environment[ek] = '[REDACTED]';
            } else if (f.field.startsWith('headers.')) {
              const hk = f.field.slice(8);
              for (const alias of MCP_HEADER_ALIASES) {
                const hdrMap = entry[alias];
                if (hdrMap && typeof hdrMap === 'object' && !Array.isArray(hdrMap) && hk in hdrMap) hdrMap[hk] = '[REDACTED]';
              }
            }
          }
        }
      }
      // Inspect EVERY header alias on its own: normalization reads only one of them, so a credential in
      // `http_headers`/`httpHeaders` next to a clean `headers` map would otherwise reach the diff.
      const rawEntry = map[name];
      if (rawEntry && typeof rawEntry === 'object' && !Array.isArray(rawEntry)) {
        for (const alias of MCP_HEADER_ALIASES) {
          const hdrMap = rawEntry[alias];
          if (!hdrMap || typeof hdrMap !== 'object' || Array.isArray(hdrMap)) continue;
          const canonHeaders = Object.fromEntries(
            Object.entries(hdrMap)
              .filter(([, v]) => v !== undefined && v !== null)
              .map(([k, v]) => [k, canonicalizeEnvRefs(String(v))])
          );
          for (const f of inspectMcpServerForSecrets(name, { headers: canonHeaders }).findings) {
            const hk = f.field.slice('headers.'.length);
            if (hk in hdrMap) {
              hdrMap[hk] = '[REDACTED]';
              modified = true;
            }
          }
        }
        // Same for EVERY env alias: normalization reads `env` and ignores `environment` when both
        // exist, so a credential under the ignored alias would otherwise reach the diff.
        for (const alias of MCP_ENV_ALIASES) {
          const envMap = rawEntry[alias];
          if (!envMap || typeof envMap !== 'object' || Array.isArray(envMap)) continue;
          const canonEnv = Object.fromEntries(
            Object.entries(envMap)
              .filter(([, v]) => v !== undefined && v !== null)
              .map(([k, v]) => [k, canonicalizeEnvRefs(String(v))])
          );
          for (const f of inspectMcpServerForSecrets(name, { env: canonEnv }).findings) {
            if (!f.field.startsWith('env.')) continue;
            const ek = f.field.slice('env.'.length);
            if (ek in envMap) {
              envMap[ek] = '[REDACTED]';
              modified = true;
            }
          }
        }
      }
    }
  }
  return redactSecretsText(modified ? `${JSON.stringify(cloned, null, 2)}\n` : text);
}

/**
 * Extract normalized canonical MCP servers from a locally edited target file (for `--on-drift pull`).
 *
 * @param {McpSyncTargetDef} targetDef
 * @param {string} localContent
 */
export function parseServersFromTarget(targetDef, localContent) {
  if (targetDef.format === 'codex-toml') {
    const detailed = parseCodexTomlMcpServersDetailed(localContent);
    return { ok: true, servers: detailed.servers, error: null, errors: detailed.errors, missingRootKey: null };
  }
  const parsed = parseJsoncSafe(localContent);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { ok: false, servers: [], error: `Target ${targetDef.relPath} is not valid JSON.`, errors: [], missingRootKey: null };
  }
  const rootKey = targetDef.format === 'opencode-json' ? 'mcp' : 'mcpServers';
  const malformed = findMalformedMcpServerMaps(parsed, [rootKey]);
  if (malformed.length > 0) {
    return { ok: false, servers: [], error: `Target ${targetDef.relPath} is malformed: ${malformed.join('; ')}.`, errors: [], missingRootKey: null };
  }
  // A non-object entry is an error, never an absent (deleted) server.
  /** @type {string[]} */
  const errors = [];
  for (const [name, cfg] of Object.entries(mcpMap(parsed, rootKey) || {})) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) errors.push(`"${name}": definition is not an object`);
  }
  errors.push(...findMcpServerNameProblems(Object.keys(mcpMap(parsed, rootKey) || {})));
  return {
    ok: true,
    servers: extractCanonicalServersFromJson(parsed, { dialect: targetDef.format, rootKey }),
    error: null,
    errors,
    // The server map key itself is absent: a pull must not read that as "every server was removed".
    missingRootKey: Object.hasOwn(parsed, rootKey) ? null : rootKey,
  };
}

/**
 * Render one canonical server for `targetDef` and parse it back, giving the server exactly as that
 * target can represent it (e.g. OpenCode v1 has no `cwd`). Returns `null` when the target skips it.
 *
 * @param {McpSyncTargetDef} targetDef
 * @param {NormalizedMcpServer} server
 */
export function roundTripServerThroughTarget(targetDef, server, v2 = false) {
  const rendered = renderMcpTargetContent(targetDef, v2 ? '{"mcp":{"servers":{}}}' : null, [server]);
  if (!rendered.ok || rendered.content === null) return null;
  const parsed = parseServersFromTarget(targetDef, rendered.content);
  if (!parsed.ok) return null;
  return parsed.servers.find((s) => s.name === server.name) || null;
}

/**
 * Sorted MCP server names present in target file content (recorded in the baseline so a later
 * `--on-drift pull` can tell local additions and removals apart from never-synced servers).
 *
 * @param {McpSyncTargetDef} targetDef
 * @param {string | null} content
 * @returns {string[]}
 */
export function listTargetServerNames(targetDef, content) {
  if (typeof content !== 'string' || !content.trim()) return [];
  const parsed = parseServersFromTarget(targetDef, content);
  return parsed.ok ? [...new Set(parsed.servers.map((s) => s.name))].sort() : [];
}
