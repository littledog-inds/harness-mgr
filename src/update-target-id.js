/**
 * `hm update` target ids (#632): `<id>` or `<kind>:<id>` for harnesses, utilities, language servers, MCP servers,
 * and desktop apps. Dependency-free, so the CLI can parse an id before loading any scanner.
 */
export const UPDATE_TARGET_KINDS = Object.freeze(['harness', 'utility', 'lsp', 'app', 'mcp']);

const KIND_ALIASES = Object.freeze({ harness: 'harness', utility: 'utility', util: 'utility', lsp: 'lsp', app: 'app', mcp: 'mcp', desktop: 'app' });

/**
 * Split `lsp:pyright` style ids. A bare id has `kind: null` (any kind may match).
 * @param {string} raw
 * @returns {{ kind: string|null, id: string }}
 */
export function parseUpdateTargetId(raw) {
  const text = String(raw || '').trim().toLowerCase();
  const m = text.match(/^([a-z]+):(.+)$/);
  if (m && KIND_ALIASES[m[1]]) return { kind: KIND_ALIASES[m[1]], id: m[2].trim() };
  return { kind: null, id: text };
}

export function isNodeUtilityTarget(raw) {
  const { kind, id } = parseUpdateTargetId(raw);
  return kind === 'utility' ? id === 'node' || id === 'util-node' : !kind && id === 'util-node';
}

/** Ids a user may type for an item: its id, the id without a kind prefix, and its command. */
export function updateTargetAliases(item) {
  const out = new Set();
  const add = (v) => {
    if (typeof v === 'string' && v.trim()) out.add(v.trim().toLowerCase());
  };
  add(item?.id);
  if (typeof item?.id === 'string') add(item.id.replace(/^(?:lsp|util|app|mcp)-/i, ''));
  add(item?.registryId);
  add(item?.command);
  for (const c of Array.isArray(item?.commands) ? item.commands : []) add(c);
  return out;
}
