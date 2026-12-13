export const MIN_CONFIG_NETWORK_TIMEOUT_MS = 1000;
export const MAX_CONFIG_NETWORK_TIMEOUT_MS = 120_000;

/** Harness ids that Ask Agent can hand off to; must match the troubleshooting agent registry (#752). */
export const ASK_AGENT_IDS = Object.freeze(['claude', 'codex', 'opencode', 'agy', 'hermes', 'gemini', 'aider', 'pi']);

const ASK_AGENT_PROMPT_ALIASES = new Set(['prompt', 'ask', 'off', 'none', 'default', 'reset', 'null']);

/**
 * Parse a user-supplied Ask Agent value: an agent id, or `prompt` (and aliases) for the picker.
 * @param {unknown} raw
 * @returns {{ ok: true, value: string | null } | { ok: false }}
 */
export function resolveAskAgentArg(raw) {
  const norm = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (ASK_AGENT_IDS.includes(norm)) return { ok: true, value: norm };
  if (ASK_AGENT_PROMPT_ALIASES.has(norm)) return { ok: true, value: null };
  return { ok: false };
}

export function normalizeAskAgent(val) {
  if (typeof val !== 'string') return null;
  const norm = val.trim().toLowerCase();
  return ASK_AGENT_IDS.includes(norm) ? norm : null;
}

export function normalizeNetworkTimeout(val) {
  return typeof val === 'number' &&
    Number.isInteger(val) &&
    val >= MIN_CONFIG_NETWORK_TIMEOUT_MS &&
    val <= MAX_CONFIG_NETWORK_TIMEOUT_MS
    ? val
    : null;
}
