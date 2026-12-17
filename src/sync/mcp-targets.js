import path from 'node:path';
import { resolveOpenCodeMcpConfig } from '../ecosystem/mcp-paths.js';
import { DEFAULT_OPENCODE_CONFIG } from '../opencode-config.js';

/**
 * Supported cross-format MCP sync targets relative to project root.
 */
export const MCP_SYNC_TARGETS = Object.freeze([
  Object.freeze({
    id: 'claude',
    label: 'Claude Code',
    relPath: '.mcp.json',
    format: 'claude-json',
    aliases: Object.freeze(['claude-code']),
  }),
  Object.freeze({
    id: 'gemini',
    label: 'Gemini CLI',
    relPath: '.gemini/settings.json',
    format: 'gemini-json',
    aliases: Object.freeze(['gemini-cli']),
  }),
  Object.freeze({
    id: 'opencode',
    label: 'OpenCode',
    relPath: /** @type {string} */ (DEFAULT_OPENCODE_CONFIG),
    format: 'opencode-json',
    aliases: Object.freeze([]),
  }),
  Object.freeze({
    id: 'cursor',
    label: 'Cursor',
    relPath: '.cursor/mcp.json',
    format: 'cursor-json',
    aliases: Object.freeze(['cursor-ide']),
  }),
  Object.freeze({
    id: 'codex',
    label: 'Codex CLI',
    relPath: '.codex/config.toml',
    format: 'codex-toml',
    aliases: Object.freeze(['codex-cli']),
  }),
]);

const MCP_TARGET_ALIAS_MAP = new Map();
for (const t of MCP_SYNC_TARGETS) {
  MCP_TARGET_ALIAS_MAP.set(t.id, t);
  for (const alias of t.aliases) {
    MCP_TARGET_ALIAS_MAP.set(alias, t);
  }
}

export const VALID_MCP_TARGET_IDS = Object.freeze(MCP_SYNC_TARGETS.map((t) => t.id));

// --- Target resolution ---

export function projectMcpTarget(target, dir, warnings = []) {
  if (target.id !== 'opencode') return target;
  const { file, warning } = resolveOpenCodeMcpConfig(dir);
  if (warning) warnings.push(warning);
  return { ...target, relPath: path.basename(file) };
}

/**
 * Parse and validate `--targets` for MCP sync.
 * Explicitly provided empty lists (e.g. `--targets ,` or `--targets ""`) are rejected.
 *
 * @param {string | string[] | null | undefined} rawTargets
 * @param {string} [projectRoot]
 * @returns {{ ok: boolean, targets: Array<typeof MCP_SYNC_TARGETS[number]>, invalid: string[] }}
 */
export function resolveMcpSyncTargets(rawTargets, projectRoot) {
  /** @param {readonly (typeof MCP_SYNC_TARGETS)[number][]} defs */
  const selected = (defs) => ({
    ok: true,
    targets: defs.map((t) => projectRoot ? projectMcpTarget(t, projectRoot) : t),
    invalid: [],
  });
  if (rawTargets === null || rawTargets === undefined) {
    return selected(MCP_SYNC_TARGETS);
  }
  const tokens = (Array.isArray(rawTargets) ? rawTargets : String(rawTargets).split(','))
    .map((s) => String(s ?? '').trim().toLowerCase())
    .filter(Boolean);
  if (tokens.length === 0) {
    return { ok: false, targets: [], invalid: ['<empty>'] };
  }
  /** @type {Array<typeof MCP_SYNC_TARGETS[number]>} */
  const out = [];
  const seen = new Set();
  const invalid = [];
  let wantsAll = false;
  for (const tok of tokens) {
    if (tok === 'all') {
      wantsAll = true;
      continue;
    }
    const found = MCP_TARGET_ALIAS_MAP.get(tok);
    if (!found) {
      invalid.push(tok);
      continue;
    }
    if (!seen.has(found.id)) {
      seen.add(found.id);
      out.push(found);
    }
  }
  // Validate EVERY token before expanding `all` so `--targets typo,all` is still a usage error.
  if (invalid.length > 0) {
    return { ok: false, targets: [], invalid };
  }
  if (wantsAll) {
    return selected(MCP_SYNC_TARGETS);
  }
  if (out.length === 0) {
    return { ok: false, targets: [], invalid: ['<empty>'] };
  }
  return selected(out);
}
