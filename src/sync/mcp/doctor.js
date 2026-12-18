// Doctor single-server MCP manifest inspection and surgical target insertion.

import { isOpenCodeV2, mcpMap } from '../../opencode-mcp.js';
import { readOpenCodeLayer } from '../opencode-layer.js';
import path from 'node:path';
import { jsonDeepEqual } from '../../json-equal.js';
import { parseUniqueJsoncWithSpans } from '../../jsonc.js';
import {
  assertSafeProjectPath,
  isSameFilePath,
  readFileUtf8Safe,
} from '../drift-store.js';
import { parseJsoncSafe } from '../../ecosystem/shared.js';
import { lstatSafe } from '../../fs-safe.js';
import { MCP_SYNC_TARGETS, projectMcpTarget, resolveCanonicalMcpSourcePath } from './targets.js';
import { inspectMcpServerForSecrets } from './secrets.js';
import {
  MCP_SERVER_FIELDS,
  detectJsonMcpSourceSchema,
  extractCanonicalServersFromJson,
  findMalformedMcpServerMaps,
  findMcpServerNameProblems,
  findMissingMcpServerMap,
  validateMcpServerDef,
} from './normalize.js';
import { scanTomlSections } from './toml-parser.js';
import {
  parseServersFromTarget,
  renderMcpTargetContent,
  roundTripServerThroughTarget,
  sanitizeMcpContentForDiff,
} from './render.js';

// Doctor installs only definitions fully represented by its normalized schema.
// Dropping a vendor field such as includeTools can broaden a server's permissions.
const DOCTOR_MCP_FIELDS = new Set([...MCP_SERVER_FIELDS, 'type', 'enabled', 'environment', 'http_headers', 'httpUrl', 'serverUrl', 'endpoint']);
const DOCTOR_MCP_TRANSPORTS = new Set(['stdio', 'local', 'sse', 'http', 'remote', 'streamable-http', 'streamablehttp']);

function isPortableDoctorMcpEntry(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return false;
  for (const [key, value] of Object.entries(raw)) {
    if (!DOCTOR_MCP_FIELDS.has(key)) return false;
    if (['env', 'environment', 'headers', 'http_headers'].includes(key)) {
      if (!value || typeof value !== 'object' || Array.isArray(value) ||
          Object.entries(value).some(([k, v]) => !k.trim() || typeof v !== 'string')) return false;
    } else if (key === 'enabled' || key === 'disabled') {
      if (typeof value !== 'boolean') return false;
    } else if (key === 'args' || (key === 'command' && Array.isArray(value))) {
      if (!Array.isArray(value) || value.some((v) => typeof v !== 'string')) return false;
    } else if (typeof value !== 'string' || !value.trim()) {
      return false;
    }
  }
  // The normalizer chooses one spelling per field. Decline overlapping values.
  for (const aliases of [['type', 'transport'], ['url', 'httpUrl', 'serverUrl', 'endpoint'],
    ['env', 'environment'], ['headers', 'http_headers'], ['enabled', 'disabled']]) {
    if (aliases.filter((key) => Object.hasOwn(raw, key)).length > 1) return false;
  }
  if (Object.hasOwn(raw, 'args') && typeof raw.command !== 'string') return false;
  const transport = raw.type || raw.transport;
  return !transport || DOCTOR_MCP_TRANSPORTS.has(transport.toLowerCase());
}

/**
 * Read the same canonical source as full sync. Doctor can preview one requested
 * entry without changing other servers or claiming ownership in sync baselines.
 */
export function readProjectMcpSource(projectRoot) {
  const source = resolveCanonicalMcpSourcePath(projectRoot, null);
  if (!source.ok || !source.absPath) return null;
  const read = readFileUtf8Safe(source.absPath, { allowSymlink: false });
  if (!read.ok || !read.exists || !read.content) return null;
  let doc;
  try {
    parseUniqueJsoncWithSpans(read.content);
    doc = source.relPath === '.mcp.json'
      ? JSON.parse(read.content.replace(/^\uFEFF/, ''))
      : parseJsoncSafe(read.content);
  } catch {
    return null;
  }
  if (findMissingMcpServerMap(doc) || findMalformedMcpServerMaps(doc).length) return null;
  const schema = detectJsonMcpSourceSchema(doc, source.absPath);
  if (findMcpServerNameProblems(Object.keys(mcpMap(doc, schema.rootKey))).length) return null;
  const unsupportedNames = new Set(
    Object.entries(mcpMap(doc, schema.rootKey)).filter(([, raw]) => !isPortableDoctorMcpEntry(raw))
      .map(([key]) => key.trim().toLowerCase())
  );
  return { path: source.absPath, hash: read.sha256, servers: extractCanonicalServersFromJson(doc, schema), unsupportedNames };
}

// Insert at the opening brace. This avoids moving or stripping even a
// trailing comment, a duplicate-looking string literal, or a large integer.
function insertMissingJsonServer(target, text, server, rendered) {
  const rootKey = 'mcpServers';
  let root;
  try {
    root = parseUniqueJsoncWithSpans(text);
  } catch {
    throw new Error('MCP target config is invalid.');
  }
  const map = root.props?.find((p) => p.key === rootKey)?.valNode;
  const container = map || root;
  if (container.type !== 'object') throw new Error('MCP target server map must be an object.');
  if (map?.props.some((p) => p.key.toLowerCase() === server.name.toLowerCase())) return null;
  const key = map ? server.name : rootKey;
  const value = map ? rendered[rootKey][server.name] : rendered[rootKey];
  const pos = container.start + 1;
  const firstLine = text.slice(pos).match(/^([ \t]*(?:\r?\n)[ \t]*)/);
  const eol = text.includes('\r\n') ? '\r\n' : '\n';
  const indent = firstLine ? firstLine[1].split('\n').at(-1) : '';
  const firstGap = firstLine ? eol + (container.props.length ? indent : indent + '  ') : '';
  const serialized = firstLine
    ? JSON.stringify(value, null, 2).replace(/\n/g, firstGap)
    : JSON.stringify(value);
  const entry = firstGap + JSON.stringify(key) + ': ' + serialized + (container.props.length ? ',' : '');
  return text.slice(0, pos) + entry + text.slice(pos);
}

export function missingMcpSyncSpec(projectRoot, req, source, repoServers = []) {
  if (!source || !['any', 'project'].includes(req.scope)) return null;
  const name = req.name.toLowerCase();
  if (source.unsupportedNames.has(name)) return null;
  const matches = source.servers.filter((s) => s.name.toLowerCase() === name);
  if (matches.length !== 1) return null;
  const server = matches[0];
  if (server.disabled || validateMcpServerDef(server) || !inspectMcpServerForSecrets(server.name, server).safe) return null;
  // A manifest accepts any one eligible harness. Leave disabled and uneditable
  // configs in place and try the next target without changing the canonical file.
  for (const def of MCP_SYNC_TARGETS) {
    const target = projectMcpTarget(def, projectRoot);
    if (req.harnesses.length && !req.harnesses.includes(target.id)) continue;
    if (repoServers.some((s) => typeof s?.name === 'string' && s.name.toLowerCase() === name &&
      (s.harnessId || s.harness) === target.id)) continue;
    const safe = assertSafeProjectPath(projectRoot, target.relPath);
    if (!safe.ok || !safe.absPath || isSameFilePath(source.path, safe.absPath)) continue;
    if (lstatSafe(path.dirname(safe.absPath))?.isSymbolicLink()) continue;
    const layer = readOpenCodeLayer(projectRoot, safe.absPath);
    if (!layer || Object.keys(layer.servers).some((key) => key.trim().toLowerCase() === name)) continue;
    const existing = readFileUtf8Safe(safe.absPath, { allowSymlink: false, maxBytes: 1024 * 1024 });
    if (!existing.ok || (target.format !== 'codex-toml' && existing.exists && !existing.content)) continue;
    const v2 = target.id === 'opencode' && isOpenCodeV2(parseJsoncSafe(existing.content)?.mcp);
    const projected = roundTripServerThroughTarget(target, server, v2);
    if (!projected || MCP_SERVER_FIELDS.some((field) => !jsonDeepEqual(server[field], projected[field]))) continue;
    const spec = missingMcpTargetSpec(projectRoot, source, server, target, safe.absPath);
    if (!spec) continue;
    try {
      if (spec.transform(existing.content || '') !== null) return spec;
    } catch {
      // Invalid config, unsupported syntax, or a rewrite that drops local settings.
    }
  }
  return null;
}

function missingMcpTargetSpec(projectRoot, source, server, target, targetPath) {
  const name = server.name.toLowerCase();
  if (target.id === 'claude') {
    for (const rel of ['.claude/settings.json', '.claude/settings.local.json']) {
      const safe = assertSafeProjectPath(projectRoot, rel);
      if (!safe.ok || !safe.absPath) return null;
      const settings = readFileUtf8Safe(safe.absPath, { allowSymlink: false });
      if (!settings.ok) return null;
      if (settings.exists) {
        let doc;
        try { doc = JSON.parse(settings.content.replace(/^\uFEFF/, '')); } catch { return null; }
        if (!doc || (Array.isArray(doc.disabledMcpjsonServers) && doc.disabledMcpjsonServers.some(
          (n) => typeof n === 'string' && n.trim().toLowerCase() === name
        ))) return null;
      }
    }
  }
  return {
    path: targetPath,
    targetId: target.id,
    sourceHash: source.hash,
    sourcePath: source.path,
    previewText(text) {
      if (!text) return '';
      const entry = parseServersFromTarget(target, text).servers.find((s) => s.name.toLowerCase() === name);
      if (!entry) return '';
      const v2 = target.id === 'opencode' && isOpenCodeV2(parseJsoncSafe(text)?.mcp);
      const single = renderMcpTargetContent(target, v2 ? '{"mcp":{"servers":{}}}' : null, [entry]);
      return sanitizeMcpContentForDiff(target, single.content || '');
    },
    transform(text) {
      if (text) {
        if (target.format !== 'opencode-json' && target.format !== 'codex-toml') {
          try { JSON.parse(text.replace(/^\uFEFF/, '')); } catch { throw new Error('MCP target requires strict JSON.'); }
        }
        const current = parseServersFromTarget(target, text);
        if (!current.ok || current.errors.length) throw new Error('MCP target config is invalid.');
        if (current.servers.some((s) => s.name.toLowerCase() === name)) return null;
      }
      const openCode = target.format === 'opencode-json';
      const rendered = renderMcpTargetContent(target, openCode ? text : null, [server]);
      if (!rendered.ok || !rendered.content || !rendered.written.includes(server.name)) {
        throw new Error('Cannot add the MCP server without changing unrelated settings.');
      }
      if (!text || openCode) return rendered.content;
      if (target.format !== 'codex-toml') {
        return insertMissingJsonServer(target, text, server, JSON.parse(rendered.content));
      }
      // A table array or an existing table for this server can occupy the
      // name even when it does not parse as a usable MCP definition.
      const occupied = scanTomlSections(text).some(({ segments, isArrayTable }) =>
        segments?.[0]?.toLowerCase() === 'mcp_servers' &&
        ((isArrayTable && segments.length === 1) || segments[1]?.toLowerCase() === name));
      if (occupied) throw new Error('Codex TOML already defines this MCP table.');
      const eol = text.includes('\r\n') ? '\r\n' : '\n';
      const gap = text.endsWith('\n') ? eol : eol + eol;
      return text + gap + rendered.content.replace(/\n/g, eol);
    },
  };
}
