export const HOVER_MODES = Object.freeze(['off', 'auto', 'on']);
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

export const DEFAULT_BACKUP_RETENTION = Object.freeze({
  preOp: 20,
  daily: 14,
  weekly: 8,
  manual: 30,
});

export const BACKUP_RETENTION_LIMITS = Object.freeze({
  preOp: Object.freeze({ min: 1, max: 1000 }),
  daily: Object.freeze({ min: 1, max: 365 }),
  weekly: Object.freeze({ min: 1, max: 260 }),
  manual: Object.freeze({ min: 1, max: 1000 }),
});

export const DEFAULT_MAX_STORE_BYTES = 50 * 1024 * 1024; // 50 MiB
export const MIN_MAX_STORE_BYTES = 1 * 1024 * 1024; // 1 MiB
export const MAX_MAX_STORE_BYTES = 10 * 1024 * 1024 * 1024; // 10 GiB

export const DEFAULT_BACKUP_CONFIG = Object.freeze({
  retention: DEFAULT_BACKUP_RETENTION,
  maxStoreBytes: DEFAULT_MAX_STORE_BYTES,
  includeShellProfiles: true,
});

/**
 * Clamp and normalize a single integer retention tier count.
 *
 * @param {unknown} value
 * @param {'preOp' | 'daily' | 'weekly' | 'manual'} tier
 * @returns {number}
 */
export function normalizeRetentionTier(value, tier) {
  const limits = BACKUP_RETENTION_LIMITS[tier];
  const fallback = DEFAULT_BACKUP_RETENTION[tier];
  if (typeof value !== 'number' || !Number.isInteger(value)) return fallback;
  if (value < limits.min || value > limits.max) return fallback;
  return value;
}

/**
 * Normalize persisted `config.backup` object strictly, falling back invalid fields to safe defaults.
 *
 * @param {unknown} raw
 * @returns {{ retention: { preOp: number, daily: number, weekly: number, manual: number }, maxStoreBytes: number, includeShellProfiles: boolean }}
 */
export function normalizeBackupConfig(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? /** @type {Record<string, any>} */ (raw) : {};
  const rawRet =
    src.retention && typeof src.retention === 'object' && !Array.isArray(src.retention)
      ? /** @type {Record<string, any>} */ (src.retention)
      : {};
  const maxStoreBytes =
    typeof src.maxStoreBytes === 'number' &&
    Number.isInteger(src.maxStoreBytes) &&
    src.maxStoreBytes >= MIN_MAX_STORE_BYTES &&
    src.maxStoreBytes <= MAX_MAX_STORE_BYTES
      ? src.maxStoreBytes
      : DEFAULT_MAX_STORE_BYTES;
  return {
    retention: {
      preOp: normalizeRetentionTier(rawRet.preOp, 'preOp'),
      daily: normalizeRetentionTier(rawRet.daily, 'daily'),
      weekly: normalizeRetentionTier(rawRet.weekly, 'weekly'),
      manual: normalizeRetentionTier(rawRet.manual, 'manual'),
    },
    maxStoreBytes,
    includeShellProfiles: typeof src.includeShellProfiles === 'boolean' ? src.includeShellProfiles : true,
  };
}

/**
 * Deep-merge a partial `backup` config patch into an existing normalized `backup` config object.
 *
 * @param {unknown} existing
 * @param {unknown} rawPatch
 * @returns {{ retention: { preOp: number, daily: number, weekly: number, manual: number }, maxStoreBytes: number, includeShellProfiles: boolean }}
 */
export function mergeBackupConfig(existing, rawPatch) {
  const base = normalizeBackupConfig(existing);
  const patch = rawPatch && typeof rawPatch === 'object' && !Array.isArray(rawPatch) ? /** @type {Record<string, any>} */ (rawPatch) : {};
  const patchRet =
    patch.retention && typeof patch.retention === 'object' && !Array.isArray(patch.retention)
      ? /** @type {Record<string, any>} */ (patch.retention)
      : {};
  const pickTier = (/** @type {'preOp' | 'daily' | 'weekly' | 'manual'} */ tier) => {
    const val = patchRet[tier];
    const limits = BACKUP_RETENTION_LIMITS[tier];
    return typeof val === 'number' && Number.isInteger(val) && val >= limits.min && val <= limits.max
      ? val
      : base.retention[tier];
  };
  const maxStoreBytes =
    typeof patch.maxStoreBytes === 'number' &&
    Number.isInteger(patch.maxStoreBytes) &&
    patch.maxStoreBytes >= MIN_MAX_STORE_BYTES &&
    patch.maxStoreBytes <= MAX_MAX_STORE_BYTES
      ? patch.maxStoreBytes
      : base.maxStoreBytes;
  return {
    retention: {
      preOp: pickTier('preOp'),
      daily: pickTier('daily'),
      weekly: pickTier('weekly'),
      manual: pickTier('manual'),
    },
    maxStoreBytes,
    includeShellProfiles: typeof patch.includeShellProfiles === 'boolean' ? patch.includeShellProfiles : base.includeShellProfiles,
  };
}

/** Config key registry entries for backup retention, store cap, and shell profile backup (#647). */
export const BACKUP_CONFIG_KEY_ENTRIES = Object.freeze([
  Object.freeze({ name: 'backup-retention', aliases: Object.freeze(['backup.retention']), configPath: 'backup', kind: 'action', values: Object.freeze(['preOp', 'daily', 'weekly', 'manual']) }),
  Object.freeze({ name: 'backup-cap', aliases: Object.freeze(['backup-max-store', 'backup.maxStoreBytes']), configPath: 'backup', kind: 'action', values: Object.freeze(['50mb', '100mb', '250mb', '500mb', '1gb', 'default']) }),
  Object.freeze({ name: 'backup-shell-profiles', aliases: Object.freeze(['backup.includeShellProfiles']), configPath: 'backup', kind: 'boolean', values: Object.freeze(['on', 'off']) }),
]);

/**
 * Parse a human-readable byte size (`50m`, `100mb`, `100mib`, `1gb`, `52428800`) into exact bytes.
 * Returns `null` on invalid or out-of-range inputs.
 *
 * @param {unknown} raw
 * @returns {number | null}
 */
export function parseBackupMaxStoreBytes(raw) {
  if (typeof raw === 'number') {
    if (!Number.isInteger(raw) || raw < MIN_MAX_STORE_BYTES || raw > MAX_MAX_STORE_BYTES) return null;
    return raw;
  }
  const str = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!str) return null;
  if (str === 'default' || str === 'reset') return DEFAULT_MAX_STORE_BYTES;
  const m = /^(\d+(?:\.\d+)?)\s*(b|kb|kib|k|mb|mib|m|gb|gib|g)?$/.exec(str);
  if (!m) return null;
  const num = Number(m[1]);
  if (!Number.isFinite(num) || num <= 0) return null;
  const unit = m[2] || 'b';
  const mult =
    unit === 'b'
      ? 1
      : unit === 'k' || unit === 'kb' || unit === 'kib'
        ? 1024
        : unit === 'm' || unit === 'mb' || unit === 'mib'
          ? 1024 * 1024
          : 1024 * 1024 * 1024;
  const bytes = Math.round(num * mult);
  if (!Number.isSafeInteger(bytes) || bytes < MIN_MAX_STORE_BYTES || bytes > MAX_MAX_STORE_BYTES) return null;
  return bytes;
}

/**
 * Format a byte cap cleanly for human display (e.g. `50 MiB`, `1 GiB`).
 *
 * @param {number} bytes
 * @returns {string}
 */
export function formatBackupCapBytes(bytes) {
  const n = Number(bytes);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  const gib = 1024 * 1024 * 1024;
  const mib = 1024 * 1024;
  if (n >= gib && n % gib === 0) return `${n / gib} GiB`;
  if (n >= mib && n % mib === 0) return `${n / mib} MiB`;
  if (n >= mib) return `${(n / mib).toFixed(1)} MiB`;
  return `${Math.round(n / 1024)} KiB`;
}

/**
 * Resolve effective retention tiers, store byte cap, and shell profile inclusion from
 * `config.backup` merged with explicit per-call `opts` overrides.
 *
 * @param {Record<string, any> | null | undefined} config
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   retention: { preOp: number, daily: number, weekly: number, manual: number },
 *   maxStoreBytes: number,
 *   includeShellProfiles: boolean,
 * }}
 */
export function resolveEffectiveBackupPolicy(config, opts = {}) {
  const cfg = normalizeBackupConfig(config?.backup);
  const rawOptRet = opts?.retention && typeof opts.retention === 'object' ? opts.retention : {};
  const optInt = (v, fallback) => (Number.isFinite(Number(v)) && Number(v) >= 1 ? Math.floor(Number(v)) : fallback);
  const retention = {
    preOp: optInt(rawOptRet.preOp ?? opts?.keepPreOpSnapshots, cfg.retention.preOp),
    daily: optInt(rawOptRet.daily ?? opts?.keepDailySnapshots, cfg.retention.daily),
    weekly: optInt(rawOptRet.weekly ?? opts?.keepWeeklySnapshots, cfg.retention.weekly),
    manual: optInt(rawOptRet.manual ?? opts?.keepManualSnapshots, cfg.retention.manual),
  };
  const maxStoreBytes =
    Number.isFinite(Number(opts?.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? Math.floor(Number(opts.maxStoreBytes))
      : cfg.maxStoreBytes;
  let includeShellProfiles = cfg.includeShellProfiles;
  if (typeof opts?.includeShellProfiles === 'boolean') includeShellProfiles = opts.includeShellProfiles;
  else if (typeof opts?.skipShellProfiles === 'boolean') includeShellProfiles = !opts.skipShellProfiles;
  return { retention, maxStoreBytes, includeShellProfiles };
}

