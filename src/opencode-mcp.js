// OpenCode v1 stores servers directly under mcp. In v2, sibling fields of
// mcp.servers are settings and must never be treated as executable servers.
import path from 'node:path';
import { normalizeFsPath } from './platform.js';
import { jsonDeepEqual } from './json-equal.js';
import { parseJsoncSafe, parseUniqueJsoncWithSpans, stripJsoncComments } from './jsonc.js';

const isMap = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);

export function isOpenCodeV2(mcp) {
  if (!isMap(mcp) || !Object.hasOwn(mcp, 'servers')) return false;
  // A v1 server can itself be called "servers".
  const entry = mcp.servers;
  return !(isMap(entry) && (
    Array.isArray(entry.command) || typeof entry.command === 'string' || typeof entry.url === 'string' ||
    typeof entry.enabled === 'boolean' || typeof entry.disabled === 'boolean'
  ));
}

export function openCodeServers(mcp) {
  return isOpenCodeV2(mcp) ? mcp.servers : mcp;
}

// Inventory includes both files. For diagnostics, an override applies only
// to a matching name in the same directory, even when it disables the server.
export function effectiveMcpRecords(records) {
  const overrides = new Set();
  const key = (row) => normalizeFsPath(path.dirname(row.configPath)) + '\0' + String(row.name).trim();
  for (const row of records) {
    if (row?.harnessId !== 'opencode' || typeof row.configPath !== 'string') continue;
    if (path.basename(row.configPath).toLowerCase() === 'opencode.jsonc') {
      overrides.add(key(row));
    }
  }
  return records.filter((row) => row?.harnessId !== 'opencode' || typeof row.configPath !== 'string' ||
    path.basename(row.configPath).toLowerCase() !== 'opencode.json' || !overrides.has(key(row)));
}

export function mcpMap(doc, key) {
  return key === 'mcp' ? openCodeServers(doc.mcp) : doc[key];
}

export function setMcpMap(doc, key, servers) {
  doc[key] = key === 'mcp' && isOpenCodeV2(doc.mcp) ? { ...doc.mcp, servers } : servers;
}

// Patch only changed tokens. Preserve the original spelling of unchanged
// numbers, strings, comments, line endings and trailing commas.
export function editOpenCodeJsonc(text, before, after) {
  try {
    const root = parseUniqueJsoncWithSpans(text);
    const eol = text.includes('\r\n') ? '\r\n' : '\n';
    /** @type {Array<{ start: number, end: number, value: string }>} */
    const edits = [];
    const edit = (start, end, value) => edits.push({ start, end, value });
    const visit = (node, old, next) => {
      if (jsonDeepEqual(old, next)) return;
      const array = node.type === 'array' && Array.isArray(next);
      if (!array && (node.type !== 'object' || !isMap(next))) {
        edit(node.start, node.end, JSON.stringify(next));
        return;
      }

      const props = array
        ? node.items.map((item, key) => ({ key, keyNode: item, valNode: item }))
        : node.props;
      const kept = props.filter((p) => Object.hasOwn(next, p.key));
      const last = kept.at(-1);
      for (const [i, prop] of props.entries()) {
        const { key, keyNode, valNode } = prop;
        const keep = Object.hasOwn(next, key);
        if (keep) visit(valNode, old[key], next[key]);
        else edit(keyNode.start, valNode.end, '');
        // Retain a separator only between surviving properties. Search the
        // gap alone so commas in comments or string values cannot match.
        if (!keep || (prop === last && i + 1 < props.length)) {
          const gap = text.slice(valNode.end, props[i + 1]?.keyNode.start ?? node.end - 1);
          const comma = stripJsoncComments(gap).text.indexOf(',');
          if (comma >= 0) edit(valNode.end + comma, valNode.end + comma + 1, '');
        }
      }

      if (array) {
        if (next.length > old.length) {
          const pos = last?.valNode.end ?? node.start + 1;
          const extra = next.slice(old.length).map((value) => JSON.stringify(value)).join(', ');
          edit(pos, pos, (last ? ', ' : '') + extra);
        }
        return;
      }
      const added = Object.keys(next).filter((key) => !Object.hasOwn(old, key));
      if (!added.length) return;
      const pos = node.start + 1;
      const firstLine = text.slice(pos).match(/^[ \t]*\r?\n([ \t]*)/);
      const indent = firstLine ? eol + firstLine[1] + (props.length ? '' : '  ') : '';
      const values = added.map((key) => {
        const value = indent ? JSON.stringify(next[key], null, 2).replaceAll('\n', indent) : JSON.stringify(next[key]);
        return indent + JSON.stringify(key) + ': ' + value;
      });
      edit(pos, pos, values.join(',') + (kept.length ? ',' : ''));
    };
    visit(root, before, after);
    let result = '';
    let offset = 0;
    for (const { start, end, value } of edits.sort((a, b) => a.start - b.start || a.end - b.end)) {
      result += text.slice(offset, start) + value;
      offset = end;
    }
    result += text.slice(offset);
    return jsonDeepEqual(parseJsoncSafe(result), after) ? result : null;
  } catch {
    // Includes duplicate keys. Never fall back to reserializing an ambiguous file.
    return null;
  }
}
