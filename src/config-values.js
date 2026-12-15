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

export const ADVISOR_DECISION_VALUES = Object.freeze(['accepted', 'kept', 'dismissed']);
const ADVISOR_DECISION_SET = new Set(ADVISOR_DECISION_VALUES);
const ADVISOR_ID_RE = /^[a-z0-9][a-z0-9-]{0,63}$/;
const ADVISOR_SEMVER_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;
const ADVISOR_CTRL_RE = /[\x00-\x1f\x7f]/;
const ADVISOR_FORBIDDEN_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
export const MAX_ADVISOR_DECISIONS = 200;
export const MAX_ADVISOR_SEEN_HARNESSES = 64;
const ADVISOR_HARNESS_ID_RE = /^[a-z0-9][a-z0-9-]{0,31}$/;

/**
 * Strictly normalize persisted `advisorSeenHarnesses` (catalog harness IDs already reviewed/seen).
 * Invalid entries are dropped; returns a sorted, deduplicated array.
 *
 * @param {unknown} value
 * @returns {string[]}
 */
export function normalizeAdvisorSeenHarnesses(value) {
  if (!Array.isArray(value)) return [];
  const seen = new Set();
  for (const raw of value) {
    if (seen.size >= MAX_ADVISOR_SEEN_HARNESSES) break;
    if (typeof raw !== 'string') continue;
    const id = raw.trim().toLowerCase();
    if (!ADVISOR_HARNESS_ID_RE.test(id) || ADVISOR_FORBIDDEN_KEYS.has(id)) continue;
    seen.add(id);
  }
  return [...seen].sort();
}

/**
 * Validate a semver string stored in advisor review/dismissal metadata.
 * @param {unknown} val
 * @returns {string | null}
 */
export function normalizeAdvisorVersion(val) {
  if (typeof val !== 'string') return null;
  const trimmed = val.trim();
  return ADVISOR_SEMVER_RE.test(trimmed) ? trimmed : null;
}

/**
 * Strictly normalize persisted `advisorDecisions` records.
 * Invalid entries and forbidden prototype keys are dropped; never throws.
 *
 * @param {unknown} value
 * @returns {Record<string, { decision: 'accepted' | 'kept' | 'dismissed', decidedAt: string, version: string }>}
 */
export function normalizeAdvisorDecisions(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return {};
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) return {};
  /** @type {Map<string, { decision: 'accepted' | 'kept' | 'dismissed', decidedAt: string, version: string }>} */
  const acc = new Map();
  for (const rawKey of Object.keys(/** @type {object} */ (value))) {
    if (acc.size >= MAX_ADVISOR_DECISIONS) break;
    const id = rawKey.trim().toLowerCase();
    if (!ADVISOR_ID_RE.test(id) || ADVISOR_FORBIDDEN_KEYS.has(id) || acc.has(id)) continue;
    const rawEntry = /** @type {Record<string, unknown>} */ (value)[rawKey];
    if (!rawEntry || typeof rawEntry !== 'object' || Array.isArray(rawEntry)) continue;
    const entryProto = Object.getPrototypeOf(rawEntry);
    if (entryProto !== Object.prototype && entryProto !== null) continue;
    const rec = /** @type {Record<string, unknown>} */ (rawEntry);
    if (typeof rec.decision !== 'string' || !ADVISOR_DECISION_SET.has(rec.decision)) continue;
    const version = normalizeAdvisorVersion(rec.version);
    if (!version) continue;
    let decidedAt = '';
    if (typeof rec.decidedAt === 'string') {
      const at = rec.decidedAt.trim();
      if (at && at.length <= 40 && !ADVISOR_CTRL_RE.test(at) && Number.isFinite(Date.parse(at))) {
        decidedAt = at;
      }
    }
    if (!decidedAt) continue;
    acc.set(id, {
      decision: /** @type {'accepted' | 'kept' | 'dismissed'} */ (rec.decision),
      decidedAt,
      version,
    });
  }
  return Object.fromEntries(acc);
}
