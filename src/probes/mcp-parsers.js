// TOML and YAML MCP config parsers for live probes.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { realpathSafe } from '../fs-safe.js';
import { advanceTomlMultilineState } from '../toml-scan.js';
import { normalizeTransport } from '../ecosystem/mcp.js';
import {
  expandHomePath,
  parseTomlStringArray,
  parseTomlStringValue,
  stripYamlScalar,
} from '../ecosystem/shared.js';
import { FORBIDDEN_ENV_KEYS, SAFE_ENV_KEY_RE } from './constants.js';

/**
 * Parse a simple YAML inline flow sequence (`["a", 'b', c]`) safely.
 *
 * @param {string} rawValue
 * @returns {{ ok: boolean, items: string[] }}
 */
export function parseYamlFlowStringArray(rawValue) {
  const trimmed = String(rawValue || '').trim();
  if (!trimmed.startsWith('[')) return { ok: false, items: [] };
  let quote = null;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === ']') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return { ok: false, items: [] };
  const afterClose = trimmed.slice(closeIdx + 1).trim();
  if (afterClose && !afterClose.startsWith('#')) return { ok: false, items: [] };
  const inner = trimmed.slice(1, closeIdx).trim();
  if (!inner) return { ok: true, items: [] };

  /** @type {string[]} */
  const items = [];
  let cur = '';
  let inQ = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (inQ === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += ch + inner[++i];
        continue;
      }
      if (ch === inQ) inQ = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQ = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const scalar = stripYamlScalar(cur);
      if (scalar === null) return { ok: false, items: [] };
      items.push(scalar);
      cur = '';
      continue;
    }
    cur += ch;
  }
  if (inQ) return { ok: false, items: [] };
  if (cur.trim()) {
    const scalar = stripYamlScalar(cur);
    if (scalar === null) return { ok: false, items: [] };
    items.push(scalar);
  }
  return { ok: true, items };
}

/**
 * Parse a single-line TOML inline table `{ key = "val", "X-Key" = 'val2' }` into a string record.
 *
 * @param {string} rhs
 * @returns {{ ok: boolean, map: Record<string, string> }}
 */
export function parseTomlInlineStringTable(rhs) {
  const trimmed = String(rhs || '').trim();
  if (!trimmed.startsWith('{')) return { ok: false, map: {} };
  let quote = null;
  let closeIdx = -1;
  for (let i = 1; i < trimmed.length; i++) {
    const ch = trimmed[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < trimmed.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '}') {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return { ok: false, map: {} };
  const after = trimmed.slice(closeIdx + 1).trim();
  if (after && !after.startsWith('#')) return { ok: false, map: {} };
  const inner = trimmed.slice(1, closeIdx).trim();
  /** @type {Record<string, string>} */
  const map = {};
  if (!inner) return { ok: true, map };

  // Split top-level commas outside quotes
  const pairs = [];
  let start = 0;
  let inQ = null;
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (inQ) {
      if (inQ === '"' && ch === '\\' && i + 1 < inner.length) {
        i++;
        continue;
      }
      if (ch === inQ) inQ = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQ = ch;
      continue;
    }
    if (ch === ',') {
      pairs.push(inner.slice(start, i));
      start = i + 1;
    }
  }
  if (inQ) return { ok: false, map: {} };
  pairs.push(inner.slice(start));

  for (const rawPair of pairs) {
    const pair = rawPair.trim();
    if (!pair) continue;
    const eqM = pair.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
    if (!eqM) return { ok: false, map: {} };
    const key = eqM[1] ?? eqM[2] ?? eqM[3];
    if (!key || FORBIDDEN_ENV_KEYS.has(key)) continue;
    const val = parseTomlStringValue(eqM[4]);
    if (val === null) return { ok: false, map: {} };
    map[key] = val;
  }
  return { ok: true, map };
}

/**
 * Create a default Codex TOML MCP server record.
 *
 * @param {string} name
 * @param {string} configPath
 * @param {Record<string, any>} meta
 * @returns {Record<string, any>}
 */
function createTomlServerEntry(name, configPath, meta) {
  return {
    name,
    source: meta.source || 'Codex CLI',
    harnessId: meta.harnessId || 'codex',
    configPath,
    resolvedConfigPath: meta.resolvedConfigPath || null,
    scope: meta.scope || null,
    projectPath: meta.projectPath || null,
    workspaceScoped: meta.scope === 'workspace' || meta.scope === 'project',
    transport: null,
    command: null,
    args: [],
    env: null,
    envVars: [],
    bearerTokenEnvVar: null,
    headers: null,
    envHttpHeaders: null,
    cwd: null,
    url: null,
    includeTools: null,
    excludeTools: null,
    enabled: true,
    disabled: false,
    notApproved: false,
    unsupportedConfig: false,
  };
}

/**
 * Apply a single `key = "val"` line inside a TOML `[mcp_servers.<name>.<sub>]` subsection.
 *
 * @param {Record<string, any>} current
 * @param {'env' | 'http_headers' | 'env_http_headers'} subSection
 * @param {string} line
 */
function applyTomlSubsectionKv(current, subSection, line) {
  const kvM = line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_.-]+))\s*=\s*(.+)$/);
  if (!kvM) return;
  const key = kvM[1] ?? kvM[2] ?? kvM[3];
  if (!key || FORBIDDEN_ENV_KEYS.has(key)) return;
  const val = parseTomlStringValue(kvM[4]);
  if (val === null) return;
  if (subSection === 'env') {
    if (!current.env) current.env = {};
    current.env[key] = val;
  } else if (subSection === 'env_http_headers') {
    if (!current.envHttpHeaders) current.envHttpHeaders = {};
    current.envHttpHeaders[key] = val.trim();
  } else {
    if (!current.headers) current.headers = {};
    current.headers[key] = val;
  }
}

/**
 * Apply a single property assignment under `[mcp_servers.<name>]` and return the updated line index.
 *
 * @param {Record<string, any>} current
 * @param {string} propKey
 * @param {string} propRhs
 * @param {string[]} lines
 * @param {number} lineIdx
 * @returns {number}
 */
function applyTomlServerProperty(current, propKey, propRhs, lines, lineIdx) {
  const rawLine = lines[lineIdx];
  if (propKey === 'command') {
    const val = parseTomlStringValue(propRhs);
    if (val !== null) current.command = val.trim() || null;
    return lineIdx;
  }
  if (propKey === 'args') {
    if (propRhs.trimStart().startsWith('[')) {
      const arrRes = parseTomlStringArray(lines, lineIdx, rawLine.indexOf('[') + 1);
      if (arrRes.ok) current.args = arrRes.items.filter((s) => typeof s === 'string');
      else current.unsupportedConfig = true;
      return arrRes.endLineIdx;
    }
    current.unsupportedConfig = true;
    return lineIdx;
  }
  if (propKey === 'env_vars') {
    if (propRhs.trimStart().startsWith('[')) {
      const arrRes = parseTomlStringArray(lines, lineIdx, rawLine.indexOf('[') + 1);
      if (arrRes.ok) current.envVars = arrRes.items.filter((s) => typeof s === 'string' && SAFE_ENV_KEY_RE.test(s));
      return arrRes.endLineIdx;
    }
    return lineIdx;
  }
  if (propKey === 'enabled_tools' || propKey === 'include_tools') {
    if (propRhs.trimStart().startsWith('[')) {
      const arrRes = parseTomlStringArray(lines, lineIdx, rawLine.indexOf('[') + 1);
      if (arrRes.ok) {
        current.includeTools = arrRes.items.filter((s) => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
      }
      return arrRes.endLineIdx;
    }
    return lineIdx;
  }
  if (propKey === 'disabled_tools' || propKey === 'exclude_tools') {
    if (propRhs.trimStart().startsWith('[')) {
      const arrRes = parseTomlStringArray(lines, lineIdx, rawLine.indexOf('[') + 1);
      if (arrRes.ok) {
        current.excludeTools = arrRes.items.filter((s) => typeof s === 'string' && s.trim().length > 0).map((s) => s.trim());
      }
      return arrRes.endLineIdx;
    }
    return lineIdx;
  }
  if (propKey === 'env') {
    const tbl = parseTomlInlineStringTable(propRhs);
    if (tbl.ok) current.env = { ...current.env, ...tbl.map };
    else current.unsupportedConfig = true;
    return lineIdx;
  }
  if (propKey === 'http_headers' || propKey === 'headers') {
    const tbl = parseTomlInlineStringTable(propRhs);
    if (tbl.ok) current.headers = { ...current.headers, ...tbl.map };
    else current.unsupportedConfig = true;
    return lineIdx;
  }
  if (propKey === 'env_http_headers') {
    const tbl = parseTomlInlineStringTable(propRhs);
    if (tbl.ok) current.envHttpHeaders = { ...current.envHttpHeaders, ...tbl.map };
    else current.unsupportedConfig = true;
    return lineIdx;
  }
  if (propKey === 'bearer_token_env_var') {
    const val = parseTomlStringValue(propRhs);
    if (val !== null && SAFE_ENV_KEY_RE.test(val.trim())) current.bearerTokenEnvVar = val.trim();
    return lineIdx;
  }
  if (propKey === 'cwd') {
    const val = parseTomlStringValue(propRhs);
    if (val !== null && val.trim()) current.cwd = val.trim();
    return lineIdx;
  }
  if (propKey === 'url') {
    const val = parseTomlStringValue(propRhs);
    if (val !== null) {
      current.url = val.trim() || null;
      if (current.url && !current.transport) current.transport = 'http';
    }
    return lineIdx;
  }
  if (propKey === 'type' || propKey === 'transport') {
    const val = parseTomlStringValue(propRhs);
    if (val !== null && val.trim()) current.transport = val.trim();
    return lineIdx;
  }
  if (propKey === 'enabled') {
    const enabledM = propRhs.trim().match(/^(true|false)(?:\s*(?:#.*)?$)/i);
    if (enabledM) {
      current.enabled = enabledM[1].toLowerCase() === 'true';
      current.disabled = !current.enabled;
    } else {
      current.unsupportedConfig = true;
    }
    return lineIdx;
  }
  if (propKey === 'disabled') {
    const disabledM = propRhs.trim().match(/^(true|false)(?:\s*(?:#.*)?$)/i);
    if (disabledM) {
      current.disabled = disabledM[1].toLowerCase() === 'true';
      current.enabled = !current.disabled;
    } else {
      current.unsupportedConfig = true;
    }
  }
  return lineIdx;
}

/**
 * Parse Codex TOML `[mcp_servers.<name>]` sections (tracking multiline strings so examples inside
 * `developer_instructions = """..."""` are ignored), including `args`, `env`, `env_vars`,
 * `bearer_token_env_var`, `http_headers`, and `env_http_headers` (table and inline forms).
 *
 * @param {string} text
 * @param {string} configPath
 * @param {{ source?: string, harnessId?: string, scope?: string | null, projectPath?: string | null, resolvedConfigPath?: string | null }} [meta]
 * @returns {Array<Record<string, any>>}
 */
export function parseTomlMcpServersFull(text, configPath, meta = {}) {
  const byName = new Map();
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split(/\r?\n/);
  let current = null;
  /** @type {null | 'env' | 'http_headers' | 'env_http_headers'} */
  let subSection = null;
  let multilineQuote = null;

  const ensureServer = (name) => {
    if (!byName.has(name)) byName.set(name, createTomlServerEntry(name, configPath, meta));
    return byName.get(name);
  };

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multilineQuote) {
      multilineQuote = advanceTomlMultilineState(rawLine, multilineQuote);
      continue;
    }

    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    // Check section headers BEFORE advancing multiline state (headers never open multiline strings)
    if (line.startsWith('[')) {
      const subM =
        line.match(/^\[mcp_servers\.([^\].\s"]+)\.(env|http_headers|env_http_headers|headers)\](?:\s*#.*)?$/i) ||
        line.match(/^\[mcp_servers\."([^"]+)"\.(env|http_headers|env_http_headers|headers)\](?:\s*#.*)?$/i);
      if (subM) {
        current = ensureServer(subM[1]);
        const subKey = subM[2].toLowerCase();
        subSection = subKey === 'env' ? 'env' : subKey === 'env_http_headers' ? 'env_http_headers' : 'http_headers';
        continue;
      }
      const secM =
        line.match(/^\[mcp_servers\.([^\].\s"]+)\](?:\s*#.*)?$/i) ||
        line.match(/^\[mcp_servers\."([^"]+)"\](?:\s*#.*)?$/i);
      if (secM) {
        current = ensureServer(secM[1]);
        subSection = null;
        continue;
      }
      current = null;
      subSection = null;
      continue;
    }

    // Track triple-quoted multiline strings in ANY section (e.g. `developer_instructions = """..."""`)
    const nextMultiline = advanceTomlMultilineState(rawLine, null);
    if (nextMultiline) {
      multilineQuote = nextMultiline;
      continue;
    }

    if (!current) continue;

    if (subSection) {
      applyTomlSubsectionKv(current, subSection, line);
      continue;
    }

    // Parse bare or quoted TOML property key (`key = ...`, `"key" = ...`, `'key' = ...`)
    const propM = line.match(/^(?:"([^"]+)"|'([^']+)'|([A-Za-z0-9_-]+))\s*=\s*(.*)$/);
    if (!propM) continue;
    const propKey = (propM[1] ?? propM[2] ?? propM[3] ?? '').trim();
    const propRhs = propM[4] ?? '';
    i = applyTomlServerProperty(current, propKey, propRhs, lines, i);
  }

  const out = [];
  for (const s of byName.values()) {
    s.transport = normalizeTransport(s.transport || (s.url ? 'http' : 'stdio'));
    out.push(s);
  }
  return out;
}

/**
 * Parse Codex `[projects."<path>"]` trust levels from `~/.codex/config.toml` and return
 * normalized paths explicitly marked `trust_level = "untrusted"`.
 *
 * @param {string} text
 * @param {string | null} homeDir
 * @returns {Set<string>}
 */
export function parseCodexUntrustedProjects(text, homeDir) {
  const untrusted = new Set();
  if (typeof text !== 'string' || !text) return untrusted;
  const lines = text.split(/\r?\n/);
  let currentProj = null;
  let multilineQuote = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (multilineQuote) {
      multilineQuote = advanceTomlMultilineState(rawLine, multilineQuote);
      continue;
    }
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('[')) {
      const dblM = line.match(/^\[projects\."((?:\\.|[^"\\])+)"\](?:\s*(?:#.*)?)$/i);
      const sglM = !dblM ? line.match(/^\[projects\.'([^']+)'\](?:\s*(?:#.*)?)$/i) : null;
      if (dblM) {
        try {
          currentProj = JSON.parse(`"${dblM[1]}"`);
        } catch {
          currentProj = dblM[1].replace(/\\(.)/g, '$1');
        }
      } else {
        currentProj = sglM ? sglM[1] : null;
      }
      continue;
    }
    const nextMultiline = advanceTomlMultilineState(rawLine, null);
    if (nextMultiline) {
      multilineQuote = nextMultiline;
      continue;
    }
    if (!currentProj) continue;
    const trustM = line.match(/^trust_level\s*=\s*(.+)$/);
    if (trustM) {
      const val = parseTomlStringValue(trustM[1]);
      if (val && val.trim().toLowerCase() === 'untrusted') {
        const expanded = homeDir ? expandHomePath(currentProj, homeDir) : currentProj;
        const resolved = path.resolve(expanded);
        untrusted.add(normalizeFsPath(resolved));
        const real = realpathSafe(resolved);
        if (real) untrusted.add(normalizeFsPath(path.resolve(real)));
      }
    }
  }
  return untrusted;
}

/**
 * Create a default Hermes YAML MCP server record.
 *
 * @param {string} name
 * @param {string} configPath
 * @param {string | null} resolvedConfigPath
 * @returns {Record<string, any>}
 */
function createYamlServerEntry(name, configPath, resolvedConfigPath) {
  return {
    name,
    source: 'Hermes Agent',
    harnessId: 'hermes',
    configPath,
    resolvedConfigPath,
    scope: 'global',
    projectPath: null,
    workspaceScoped: false,
    transport: null,
    command: null,
    args: [],
    env: null,
    envVars: [],
    bearerTokenEnvVar: null,
    headers: null,
    envHttpHeaders: null,
    cwd: null,
    url: null,
    enabled: true,
    disabled: false,
    unsupportedConfig: false,
  };
}

/**
 * Apply a single scalar or inline-array property line to a Hermes YAML MCP server record.
 *
 * @param {Record<string, any>} current
 * @param {string} trimmed
 */
function applyYamlServerProp(current, trimmed) {
  const inlineArgsM = trimmed.match(/^args\s*:\s*(.+)$/);
  if (inlineArgsM) {
    const flowRes = parseYamlFlowStringArray(inlineArgsM[1]);
    if (flowRes.ok) current.args = flowRes.items;
    else current.unsupportedConfig = true;
    return;
  }
  const cmdM = trimmed.match(/^command\s*:\s*(.*)$/);
  if (cmdM) {
    const val = stripYamlScalar(cmdM[1]);
    if (val !== null) current.command = val;
    return;
  }
  const cwdM = trimmed.match(/^cwd\s*:\s*(.*)$/);
  if (cwdM) {
    const val = stripYamlScalar(cwdM[1]);
    if (val !== null && val.trim()) current.cwd = val.trim();
    return;
  }
  const urlM = trimmed.match(/^url\s*:\s*(.*)$/);
  if (urlM) {
    const val = stripYamlScalar(urlM[1]);
    if (val !== null) {
      current.url = val;
      if (!current.transport) current.transport = 'http';
    }
    return;
  }
  const typeM = trimmed.match(/^(?:type|transport)\s*:\s*(.*)$/);
  if (typeM) {
    const val = stripYamlScalar(typeM[1]);
    if (val !== null) current.transport = val;
    return;
  }
  const enabledM = trimmed.match(/^enabled\s*:\s*(.*)$/);
  if (enabledM) {
    const val = stripYamlScalar(enabledM[1]);
    if (val !== null && /^(?:true|false)$/i.test(val)) {
      current.enabled = val.toLowerCase() === 'true';
      current.disabled = !current.enabled;
    }
    return;
  }
  const disabledM = trimmed.match(/^disabled\s*:\s*(.*)$/);
  if (disabledM) {
    const val = stripYamlScalar(disabledM[1]);
    if (val !== null && /^(?:true|false)$/i.test(val)) {
      current.disabled = val.toLowerCase() === 'true';
      current.enabled = !current.disabled;
    }
  }
}

/**
 * Parse Hermes YAML `mcp_servers:` entries with command, block (indented or indentless) or flow args,
 * cwd, url, and transport. Marks entries with unsupported complex `args:` syntax so they are skipped.
 *
 * @param {string} text
 * @param {string} configPath
 * @param {string | null} [resolvedConfigPath]
 * @returns {Array<Record<string, any>>}
 */
export function parseYamlMcpServersFull(text, configPath, resolvedConfigPath = null) {
  const servers = [];
  if (typeof text !== 'string' || !text) return servers;
  const lines = text.split(/\r?\n/);
  let inBlock = false;
  let blockIndent = 0;
  let serverIndent = null;
  let propIndent = null;
  let nestedKey = null;
  let nestedIndent = null;
  let blockScalarIndent = null;
  let current = null;

  const flush = () => {
    if (!current) return;
    current.transport = normalizeTransport(current.transport || (current.url ? 'http' : 'stdio'));
    servers.push(current);
    current = null;
  };

  for (const raw of lines) {
    if (!raw.trim() || raw.trim().startsWith('#')) continue;
    const indent = (raw.match(/^(\s*)/)?.[1] || '').length;
    const trimmed = raw.trim();

    if (blockScalarIndent !== null) {
      if (indent > blockScalarIndent) continue;
      blockScalarIndent = null;
    }

    if (!inBlock) {
      // Only match top-level `mcp_servers:` mapping (never indented examples inside YAML text blocks)
      if (indent === 0 && /^mcp_servers\s*:\s*$/.test(trimmed)) {
        inBlock = true;
        blockIndent = 0;
        serverIndent = null;
        propIndent = null;
        nestedKey = null;
        nestedIndent = null;
      } else if (/:\s*[|>][-+]?(?:\s+#.*)?$/.test(trimmed)) {
        blockScalarIndent = indent;
      }
      continue;
    }

    if (indent <= blockIndent) {
      flush();
      inBlock = false;
      continue;
    }

    if (serverIndent === null) serverIndent = indent;

    if (indent === serverIndent) {
      const nameM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*$/);
      if (nameM) {
        flush();
        current = createYamlServerEntry(nameM[1], configPath, resolvedConfigPath);
        propIndent = null;
        nestedKey = null;
        nestedIndent = null;
      }
      continue;
    }

    if (!current || indent < serverIndent) continue;

    if (nestedIndent !== null) {
      // Allow YAML indentless block sequence dashes at the same indentation as `args:`
      const isSameIndentArgItem = nestedKey === 'args' && indent === nestedIndent && /^-\s+/.test(trimmed);
      if (indent > nestedIndent || isSameIndentArgItem) {
        if (nestedKey === 'args' && /^-\s+/.test(trimmed)) {
          const item = stripYamlScalar(trimmed.replace(/^-\s+/, ''));
          if (item !== null) current.args.push(item);
        } else if (nestedKey === 'env' || nestedKey === 'headers') {
          const kvM = trimmed.match(/^["']?([A-Za-z0-9_.-]+)["']?\s*:\s*(.*)$/);
          if (kvM && !FORBIDDEN_ENV_KEYS.has(kvM[1])) {
            const val = stripYamlScalar(kvM[2]);
            if (val !== null) {
              if (nestedKey === 'env') {
                if (!current.env) current.env = {};
                current.env[kvM[1]] = val;
              } else {
                if (!current.headers) current.headers = {};
                current.headers[kvM[1]] = val;
              }
            }
          }
        }
        continue;
      }
      nestedKey = null;
      nestedIndent = null;
    }

    if (propIndent === null) propIndent = indent;
    if (indent !== propIndent) continue;

    const nestedM = trimmed.match(/^(args|env|headers)\s*:\s*$/);
    if (nestedM) {
      nestedKey = nestedM[1];
      nestedIndent = indent;
      continue;
    }

    applyYamlServerProp(current, trimmed);
  }
  flush();
  return servers;
}
