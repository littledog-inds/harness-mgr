// Multiplexer agent status normalization, urgency sorting, formatting, and validation (Issue #1078)
// Pure module: zero I/O, zero runtime dependencies, zero side effects on import.
// Strictly omits untrusted program text (`msg` and `title`) from every output surface.

/**
 * Canonical urgency order for normalized agent states (most urgent first).
 * Panes without status (`null`) sort after `'idle'`.
 * @type {readonly ['blocked', 'error', 'done', 'working', 'idle']}
 */
export const AGENT_STATUS_ORDER = Object.freeze(['blocked', 'error', 'done', 'working', 'idle']);

/** @type {ReadonlySet<string>} */
export const AGENT_STATUS_STATES = new Set(AGENT_STATUS_ORDER);

/** @type {ReadonlySet<string>} */
export const HERDR_AGENT_STATUS_STATES = new Set(['blocked', 'done', 'working', 'idle']);

/** @type {readonly ['permission', 'question', 'auth']} */
export const AGENT_STATUS_KINDS_LIST = Object.freeze(['permission', 'question', 'auth']);

/** @type {ReadonlySet<string>} */
export const AGENT_STATUS_KINDS = new Set(AGENT_STATUS_KINDS_LIST);

/** @type {Readonly<Record<string, number>>} */
export const AGENT_STATUS_RANK = Object.freeze({
  blocked: 0,
  error: 1,
  done: 2,
  working: 3,
  idle: 4,
});

export const AGENT_STATUS_NONE_RANK = 5;

/**
 * Well-known OSC 7501 / mux `effective_app` aliases to catalog harness IDs.
 * Used only as a secondary fallback during process join when the harness is confirmed running.
 * @type {Readonly<Record<string, string>>}
 */
export const AGENT_APP_HARNESS_ALIASES = Object.freeze({
  'claude-code': 'claude',
  antigravity: 'agy',
  'gemini-cli': 'gemini',
  'openai-codex': 'codex',
  'codex-cli': 'codex',
});

// Strip ANSI/OSC/CSI escapes and C0/C1 control characters from short metadata fields.
// eslint-disable-next-line no-control-regex
const ANSI_ESCAPE_RE = /\x1b(?:\][^\x07\x1b]*(?:\x07|\x1b\\)|\[[0-9;?]*[ -/]*[@-~]|[@-Z\\-_])/g;
// eslint-disable-next-line no-control-regex
const CONTROL_CHARS_RE = /[\x00-\x1f\x7f-\x9f]/g;

/**
 * @typedef {'blocked' | 'error' | 'done' | 'working' | 'idle'} AgentStatusState
 * @typedef {'permission' | 'question' | 'auth'} AgentStatusKind
 * @typedef {{
 *   state: AgentStatusState,
 *   kind: AgentStatusKind | null,
 *   app: string | null,
 *   updatedAt: string | null,
 * }} MuxAgentStatus
 */

/**
 * Sanitize a short single-line metadata string (`app`, `updatedAt`, etc.).
 * Returns `null` for non-strings or blank values.
 *
 * @param {unknown} raw
 * @returns {string | null}
 */
function sanitizeShortStatusString(raw) {
  if (typeof raw !== 'string') return null;
  const cleaned = raw.replace(ANSI_ESCAPE_RE, '').replace(CONTROL_CHARS_RE, '').trim();
  return cleaned.length > 0 ? cleaned : null;
}

/**
 * Normalize a blocked/status `kind` to the strict allowlist (`permission | question | auth | null`).
 *
 * @param {unknown} raw
 * @returns {AgentStatusKind | null}
 */
export function normalizeAgentStatusKind(raw) {
  const cleaned = sanitizeShortStatusString(raw);
  if (!cleaned) return null;
  const lower = cleaned.toLowerCase();
  if (lower === 'permission' || lower === 'question' || lower === 'auth') {
    return lower;
  }
  return null;
}

/**
 * Return urgency rank for an `agentStatus` (0 = most urgent `blocked`, 5 = `null`/none).
 *
 * @param {MuxAgentStatus | null | undefined} status
 * @returns {number}
 */
export function getAgentStatusRank(status) {
  const state = status && typeof status === 'object' ? status.state : null;
  if (typeof state === 'string' && Object.prototype.hasOwnProperty.call(AGENT_STATUS_RANK, state)) {
    return AGENT_STATUS_RANK[state];
  }
  return AGENT_STATUS_NONE_RANK;
}

/**
 * Return a freshly constructed `{ state, kind, app, updatedAt }` or `null`,
 * stripping any extra properties (specifically never passing through `msg` or `title`).
 *
 * @param {unknown} raw
 * @returns {MuxAgentStatus | null}
 */
export function normalizeAgentStatus(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const rec = /** @type {Record<string, any>} */ (raw);
  const rawState = typeof rec.state === 'string' ? rec.state.trim().toLowerCase() : '';
  if (!AGENT_STATUS_STATES.has(rawState)) return null;
  return {
    state: /** @type {AgentStatusState} */ (rawState),
    kind: normalizeAgentStatusKind(rec.kind),
    app: sanitizeShortStatusString(rec.app),
    updatedAt: sanitizeShortStatusString(rec.updatedAt ?? rec.updated_at),
  };
}

/**
 * Compare two non-null timestamps (`updatedAt`); returns positive if `b` is strictly newer than `a`.
 *
 * @param {string | null} a
 * @param {string | null} b
 * @returns {number}
 */
function compareUpdatedAtDesc(a, b) {
  const ta = a ? Date.parse(a) : Number.NaN;
  const tb = b ? Date.parse(b) : Number.NaN;
  const aValid = Number.isFinite(ta);
  const bValid = Number.isFinite(tb);
  if (aValid && bValid && ta !== tb) return tb - ta;
  if (bValid && !aValid) return 1;
  if (aValid && !bValid) return -1;
  return 0;
}

/**
 * Pick the more urgent of two `MuxAgentStatus | null` values.
 * Ordering: `blocked` < `error` < `done` < `working` < `idle` < `null`.
 * On equal urgency: prefers non-null `kind`, then newer `updatedAt`, then `a` (stable).
 * When both share the same state, fills missing `app` / `updatedAt` from the other record.
 *
 * @param {MuxAgentStatus | null | undefined} a
 * @param {MuxAgentStatus | null | undefined} b
 * @returns {MuxAgentStatus | null}
 */
export function pickMoreUrgentAgentStatus(a, b) {
  const normA = normalizeAgentStatus(a);
  const normB = normalizeAgentStatus(b);
  if (!normA) return normB;
  if (!normB) return normA;

  const rankA = getAgentStatusRank(normA);
  const rankB = getAgentStatusRank(normB);
  if (rankA < rankB) return normA;
  if (rankB < rankA) return normB;

  const preferB =
    (!normA.kind && Boolean(normB.kind)) ||
    (Boolean(normA.kind) === Boolean(normB.kind) && compareUpdatedAtDesc(normA.updatedAt, normB.updatedAt) > 0);
  const primary = preferB ? normB : normA;
  const secondary = preferB ? normA : normB;
  return {
    state: primary.state,
    kind: primary.kind ?? secondary.kind,
    app: primary.app ?? secondary.app,
    updatedAt: primary.updatedAt ?? secondary.updatedAt,
  };
}

/**
 * Parse Rex `block.method` `program_status` JSON output into a single normalized `MuxAgentStatus | null`.
 * - Empty or missing `records` -> `null`.
 * - Unknown Rex `state` value -> `'idle'`.
 * - Multiple records (root + subagents) -> most urgent state wins.
 * - Identifies program by `effective_app` (fallback `app`), NEVER `owner.name`.
 * - Strictly ignores `msg` and `title` (untrusted program text).
 *
 * @param {string} stdout
 * @returns {MuxAgentStatus | null}
 */
export function parseRexProgramStatusOutput(stdout) {
  if (typeof stdout !== 'string' || !stdout.trim()) return null;
  let parsed;
  try {
    parsed = JSON.parse(stdout);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const root =
    parsed.result && typeof parsed.result === 'object' && !Array.isArray(parsed.result)
      ? parsed.result
      : parsed;
  const records = Array.isArray(root.records) ? root.records : null;
  if (!records || records.length === 0) return null;

  /** @type {MuxAgentStatus | null} */
  let best = null;
  for (const item of records) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const rawState = typeof item.state === 'string' ? item.state.trim().toLowerCase() : '';
    // Per contract: known states map directly; `idle` or any unknown Rex state value maps to `'idle'`.
    const state = /** @type {AgentStatusState} */ (AGENT_STATUS_STATES.has(rawState) ? rawState : 'idle');
    // Identify program by `effective_app` (falling back to `app`), NEVER `owner.name`.
    const app = sanitizeShortStatusString(item.effective_app) ?? sanitizeShortStatusString(item.app);
    const candidate = {
      state,
      kind: normalizeAgentStatusKind(item.kind),
      app,
      updatedAt: sanitizeShortStatusString(item.updated_at ?? item.updatedAt),
    };
    best = pickMoreUrgentAgentStatus(best, candidate);
  }
  return best;
}

/**
 * Normalize Herdr 0.9.5 pane/agent `agent_status` into `MuxAgentStatus | null`.
 * - `'blocked'`, `'done'`, `'working'`, `'idle'` -> corresponding hm state (`kind: null`).
 * - `'unknown'`, missing, or unrecognized -> `null`.
 * - Strictly ignores `msg` and `title`.
 *
 * @param {any} item
 * @returns {MuxAgentStatus | null}
 */
export function normalizeHerdrAgentStatus(item) {
  if (!item || typeof item !== 'object' || Array.isArray(item)) return null;
  const raw = item.agent_status ?? item.agentStatus;
  if (typeof raw !== 'string') return null;
  const state = raw.trim().toLowerCase();
  if (!HERDR_AGENT_STATUS_STATES.has(state)) return null;

  const app =
    sanitizeShortStatusString(item.effective_app) ??
    sanitizeShortStatusString(item.app) ??
    sanitizeShortStatusString(item.agent_kind) ??
    sanitizeShortStatusString(item.agent) ??
    sanitizeShortStatusString(item.harness);
  const updatedAt =
    sanitizeShortStatusString(item.agent_status_updated_at) ??
    sanitizeShortStatusString(item.status_updated_at) ??
    sanitizeShortStatusString(item.updated_at) ??
    sanitizeShortStatusString(item.updatedAt);

  return {
    state: /** @type {AgentStatusState} */ (state),
    kind: null,
    app,
    updatedAt,
  };
}

/**
 * Return a new array of mux panes stably sorted by `agentStatus` urgency:
 * `blocked`, `error`, `done`, `working`, `idle`, then `null` (no status).
 *
 * @template {{ agentStatus?: MuxAgentStatus | null }} T
 * @param {readonly T[]} panes
 * @returns {T[]}
 */
export function sortMuxPanesByUrgency(panes) {
  if (!Array.isArray(panes) || panes.length === 0) return [];
  return [...panes].sort((a, b) => getAgentStatusRank(a?.agentStatus) - getAgentStatusRank(b?.agentStatus));
}

/**
 * Count panes currently waiting for the user (`agentStatus.state === 'blocked'`).
 *
 * @param {readonly any[]} panes
 * @returns {number}
 */
export function countBlockedMuxPanes(panes) {
  if (!Array.isArray(panes)) return 0;
  let count = 0;
  for (const pane of panes) {
    if (pane?.agentStatus?.state === 'blocked') count += 1;
  }
  return count;
}

/**
 * Return the index of the first blocked pane in `panes`, or `-1` when none is blocked.
 *
 * @param {readonly any[]} panes
 * @returns {number}
 */
export function findFirstBlockedMuxPaneIndex(panes) {
  if (!Array.isArray(panes)) return -1;
  return panes.findIndex((pane) => pane?.agentStatus?.state === 'blocked');
}

/**
 * Keep the previously selected mux pane selected across list refreshes when urgency reorders panes.
 * Matches by `(backend, sessionId ?? null, paneId)`, falling back to a clamped index when absent.
 *
 * @param {readonly any[]} prevPanes
 * @param {number} prevSelectedIdx
 * @param {readonly any[]} nextPanes
 * @returns {number}
 */
export function resolvePreservedMuxPaneIndex(prevPanes, prevSelectedIdx, nextPanes) {
  if (!Array.isArray(nextPanes) || nextPanes.length === 0) return 0;
  const clampedPrev = Math.max(0, Math.min(Math.floor(Number(prevSelectedIdx) || 0), (Array.isArray(prevPanes) ? prevPanes.length : 0) - 1));
  const prev = Array.isArray(prevPanes) && prevPanes.length > 0 ? prevPanes[clampedPrev] : null;
  if (prev && prev.backend && prev.paneId) {
    const prevSession = prev.sessionId ?? null;
    const found = nextPanes.findIndex(
      (p) => p && p.backend === prev.backend && p.paneId === prev.paneId && (p.sessionId ?? null) === prevSession
    );
    if (found >= 0) return found;
  }
  return Math.max(0, Math.min(Math.floor(Number(prevSelectedIdx) || 0), nextPanes.length - 1));
}

/**
 * Plain-text (ASCII, color-independent) badge label for an `agentStatus`.
 * Returns `''` when `status` is `null` or invalid.
 *
 * @param {MuxAgentStatus | null | undefined} status
 * @returns {string}
 */
export function formatAgentStatusPlainLabel(status) {
  const norm = normalizeAgentStatus(status);
  if (!norm) return '';
  if (norm.state === 'blocked' && norm.kind) {
    return `[blocked: ${norm.kind}]`;
  }
  return `[${norm.state}]`;
}

/**
 * Styled CLI badge for `hm ps` output (degrades cleanly to plain ASCII text under `NO_COLOR`).
 *
 * @param {MuxAgentStatus | null | undefined} status
 * @param {{ bold: (s: string) => string, yellow: (s: string) => string, red: (s: string) => string, green: (s: string) => string, cyan: (s: string) => string, gray: (s: string) => string }} c
 * @returns {string}
 */
export function formatCliAgentStatusBadge(status, c) {
  const norm = normalizeAgentStatus(status);
  const label = formatAgentStatusPlainLabel(norm);
  if (!label || !norm) return '';
  switch (norm.state) {
    case 'blocked':
      return c.bold(c.yellow(label));
    case 'error':
      return c.bold(c.red(label));
    case 'done':
      return c.green(label);
    case 'working':
      return c.cyan(label);
    case 'idle':
      return c.gray(label);
    default:
      return '';
  }
}

/**
 * Styled TUI badge for the `M` (Processes & RAM) modal (degrades cleanly under `NO_COLOR`).
 *
 * @param {MuxAgentStatus | null | undefined} status
 * @param {{ c: { bold: (s: string) => string }, theme: { warn: (s: string) => string, err: (s: string) => string, ok: (s: string) => string, info: (s: string) => string, muted: (s: string) => string } }} style
 * @returns {string}
 */
export function formatTuiAgentStatusBadge(status, { c, theme }) {
  const norm = normalizeAgentStatus(status);
  const label = formatAgentStatusPlainLabel(norm);
  if (!label || !norm) return '';
  switch (norm.state) {
    case 'blocked':
      return c.bold(theme.warn(label));
    case 'error':
      return c.bold(theme.err(label));
    case 'done':
      return theme.ok(label);
    case 'working':
      return theme.info(label);
    case 'idle':
      return theme.muted(label);
    default:
      return '';
  }
}

/**
 * Validate a mux pane `agentStatus` value for `src/json-contracts.js` (`hm ps --json`).
 * Accepts `null` or `{ state, kind, app, updatedAt }`, and explicitly rejects `msg` or `title`.
 *
 * @param {unknown} value
 * @param {string[]} errors
 * @param {string} prefix
 */
export function validateAgentStatusContract(value, errors, prefix) {
  if (value === null) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    errors.push(`${prefix} must be an object or null`);
    return;
  }
  const obj = /** @type {Record<string, any>} */ (value);
  if (Object.prototype.hasOwnProperty.call(obj, 'msg') || Object.prototype.hasOwnProperty.call(obj, 'title')) {
    errors.push(`${prefix} must not include untrusted "msg" or "title" fields`);
  }
  if (typeof obj.state !== 'string' || !AGENT_STATUS_STATES.has(obj.state)) {
    errors.push(`${prefix}.state must be one of ${AGENT_STATUS_ORDER.join('|')}`);
  }
  if (obj.kind !== null && (typeof obj.kind !== 'string' || !AGENT_STATUS_KINDS.has(obj.kind))) {
    errors.push(`${prefix}.kind must be ${AGENT_STATUS_KINDS_LIST.join('|')} or null`);
  }
  if (obj.app !== null && typeof obj.app !== 'string') {
    errors.push(`${prefix}.app must be a string or null`);
  }
  if (obj.updatedAt !== null && typeof obj.updatedAt !== 'string') {
    errors.push(`${prefix}.updatedAt must be a string or null`);
  }
}
