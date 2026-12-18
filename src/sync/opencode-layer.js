// A JSONC edit must not silently override or expose an opencode.json registration.
import path from 'node:path';
import { jsoncAstToPlain, parseUniqueJsoncWithSpans } from '../jsonc.js';
import { resolveOpenCodeMcpConfig } from '../ecosystem/mcp-paths.js';
import { mcpMap } from '../opencode-mcp.js';
import { assertSafeProjectPath, getBaselineEntry, normalizeBaselineKey, readFileUtf8Safe } from './drift-store.js';

export const LAYER_ERROR = 'Cannot safely read opencode.json alongside opencode.jsonc. Check both files before editing.';

/** Return null for an unsafe or ambiguous sibling, including duplicate keys. */
export function readOpenCodeLayer(root, target) {
  const empty = { hash: null, servers: {} };
  if (!target || path.basename(target).toLowerCase() !== 'opencode.jsonc') return empty;
  const file = path.join(path.dirname(target), 'opencode.json');
  if (!assertSafeProjectPath(root, file).ok) return null;
  const read = readFileUtf8Safe(file, { allowSymlink: false });
  if (!read.ok) return null;
  if (!read.exists) return empty;
  try {
    const doc = jsoncAstToPlain(parseUniqueJsoncWithSpans(read.content));
    if (!doc || typeof doc !== 'object' || Array.isArray(doc)) return null;
    const roots = ['mcp', 'mcpServers', 'mcp_servers'].filter((key) => Object.hasOwn(doc, key));
    if (roots.length > 1) return null;
    const servers = roots.length ? mcpMap(doc, roots[0]) : {};
    if (!servers || typeof servers !== 'object' || Array.isArray(servers)) return null;
    for (const [name, server] of Object.entries(servers)) {
      if (!name.trim() || !server || typeof server !== 'object' || Array.isArray(server)) return null;
    }
    return { hash: read.sha256, servers };
  } catch {
    return null;
  }
}

/** Include both baselines even if JSONC appeared after the last sync. */
export function checkOpenCodeSyncLayer(root, targets, store, servers) {
  if (!targets.some((target) => target.relPath === 'opencode.jsonc')) return null;
  const file = path.join(root, 'opencode.jsonc');
  const layer = readOpenCodeLayer(root, file);
  if (!layer) return { error: LAYER_ERROR };
  const names = new Set(Object.keys(layer.servers).map((name) => name.trim()));
  const managed = ['opencode.json', 'opencode.jsonc'].flatMap((rel) => {
    const baseline = getBaselineEntry(store, path.join(root, rel));
    // Older baselines record only the full list. An explicit empty managed list still wins.
    return baseline?.managedServers ?? baseline?.servers ?? [];
  });
  const overlaps = (entries) => entries.some((entry) => names.has(entry.name));
  const error = 'OpenCode MCP registration also exists in opencode.json. Resolve the overlap before syncing opencode.jsonc.';
  return {
    error: managed.some((name) => names.has(name)) || overlaps(servers) ? error : null,
    conflicts: overlaps,
    changed: () => readOpenCodeLayer(root, file)?.hash !== layer.hash,
  };
}

/** Carry ownership across an extension change only for the exact file we synced.
 * The in-memory alias is scoped to this plan. A successful sync moves the baseline atomically.
 */
export function recoverOpenCodeBaseline(root, targets, store, source) {
  const target = targets.find((t) => t.id === 'opencode');
  if (!target) return null;
  const active = path.join(root, target.relPath);
  const sibling = path.join(root, target.relPath === 'opencode.json' ? 'opencode.jsonc' : 'opencode.json');
  const prior = getBaselineEntry(store, sibling);
  if (!prior?.managedServers?.length || normalizeBaselineKey(prior.sourcePath) !== normalizeBaselineKey(source) ||
      resolveOpenCodeMcpConfig(root).warning) return null;
  if (!assertSafeProjectPath(root, active).ok) return null;
  const read = readFileUtf8Safe(active, { allowSymlink: false });
  if (!read.ok) return 'Cannot check the renamed OpenCode config.';
  if (!read.exists) return null;
  const current = getBaselineEntry(store, active);
  if (current && (current.sha256 === read.sha256 || current.updatedAt >= prior.updatedAt)) return null;
  if (prior.sha256 === read.sha256) {
    store.entries[normalizeBaselineKey(active)] = { ...prior, path: active, recoveredFrom: sibling };
    return null;
  }
  // A rename plus an edit cannot prove ownership. In particular, a pull
  // without the old hashes can silently restore a locally removed server.
  return 'OpenCode config changed paths and contents. Restore the original path and sync edits before renaming.';
}

/** A pull edits the canonical source even when OpenCode is not a selected target. */
export function guardOpenCodeSource(root, source) {
  const base = path.basename(source).toLowerCase();
  if (base !== 'opencode.jsonc' && base !== 'opencode.json') return null;
  const layer = readOpenCodeLayer(root, source);
  const shadowed = () => base === 'opencode.json' && resolveOpenCodeMcpConfig(path.dirname(source)).file.endsWith('.jsonc');
  const names = new Set(Object.keys(layer?.servers || {}).map((name) => name.trim()));
  return {
    conflicts: (removed, changed) => !layer || shadowed() || removed.some((name) => names.has(name)) ||
      changed.some((server) => names.has(server.name)),
    changed: () => shadowed() || readOpenCodeLayer(root, source)?.hash !== layer?.hash,
  };
}
