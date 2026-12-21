// TUI action helpers: persistent activity log (#255, #864)

import { appendActivity, readActivityLog, redactActivityText, selectActivityEntries } from '../../activity-log.js';
import { recordError } from '../../error-journal.js';

/** @type {{ at: number, text: string }} */
let lastFailure = { at: 0, text: '' };

const NOTICE_DEDUPE_WINDOW_MS = 10_000;
const NOTICE_DEDUPE_MAX_KEYS = 32;
/** @type {Map<string, number>} */
const recentNoticeWrites = new Map();

/**
 * Map a TUI notice severity level (`error`/`warn`/`ok`/`info`) to an activity-log outcome.
 *
 * @param {unknown} level
 * @returns {'failed' | 'warn' | 'ok' | 'info'}
 */
export function noticeLevelToOutcome(level) {
  const norm = typeof level === 'string' ? level.trim().toLowerCase() : '';
  if (norm === 'error') return 'failed';
  if (norm === 'warn') return 'warn';
  if (norm === 'ok') return 'ok';
  return 'info';
}

/**
 * Persist one secret-redacted TUI notice to `<configDir>/activity.jsonl` (honoring `activityLogEnabled`).
 * Suppresses empty messages, policy-only remote denials (`MUTATION_FORBIDDEN`), error toasts that restate
 * a just-recorded failed TUI activity, and rapid identical duplicates within the dedupe window.
 *
 * @param {{ ts?: number | Date, level?: string, text?: unknown, persistedTimestamp?: string, persistedSummary?: string } | null} entry
 * @param {{ configDir?: string, enabled?: boolean, config?: Record<string, unknown> | null, now?: number, dedupeWindowMs?: number }} [opts]
 * @returns {{ ok: boolean, written: boolean, reason?: string, code?: string | null, entry?: import('../../types.js').ActivityEntry, path?: string }}
 * @feature config-writes
 * @boundary Appends one secret-redacted TUI notice (`action: 'notice'`) to activity.jsonl when activityLogEnabled is not false, skipping policy-only noise and rapid duplicates, and never throws into the TUI event loop.
 */
export function recordTuiNotice(entry, opts = {}) {
  try {
    if (!entry || typeof entry !== 'object') return { ok: false, written: false, reason: 'invalid-entry' };
    const rawText = typeof entry.text === 'string' ? entry.text : String(entry.text ?? '');
    if (!rawText.trim()) return { ok: true, written: false, reason: 'empty' };
    const cleanSummary = redactActivityText(rawText);
    if (!cleanSummary) return { ok: true, written: false, reason: 'empty' };
    if (/^MUTATION_FORBIDDEN\b/.test(cleanSummary)) return { ok: true, written: false, reason: 'policy-noise' };

    const rawTs = entry.ts instanceof Date ? entry.ts.getTime() : Number(entry.ts);
    const now = Number.isFinite(opts.now) ? Number(opts.now) : Number.isFinite(rawTs) ? rawTs : Date.now();
    const normLevel = typeof entry.level === 'string' ? entry.level.trim().toLowerCase() : 'info';
    if (normLevel === 'error' && isRecentTuiFailureToast(cleanSummary, now)) {
      return { ok: true, written: false, reason: 'recent-failure' };
    }

    const outcome = noticeLevelToOutcome(normLevel);
    const dedupeWindowMs =
      typeof opts.dedupeWindowMs === 'number' && Number.isFinite(opts.dedupeWindowMs)
        ? Math.max(0, opts.dedupeWindowMs)
        : NOTICE_DEDUPE_WINDOW_MS;
    const scopeKey = typeof opts.configDir === 'string' && opts.configDir ? opts.configDir : process.env.HM_CONFIG_DIR || '';
    const dedupeKey = `${scopeKey}\0${outcome}\0${cleanSummary}`;
    if (dedupeWindowMs > 0) {
      const prevAt = recentNoticeWrites.get(dedupeKey);
      if (typeof prevAt === 'number' && now >= prevAt && now - prevAt < dedupeWindowMs) {
        return { ok: true, written: false, reason: 'duplicate' };
      }
    }

    const res = appendActivity(
      { source: 'tui', action: 'notice', targets: [], outcome, durationMs: 0, summary: cleanSummary },
      { ...opts, now }
    );
    if (res.written && res.entry) {
      if (dedupeWindowMs > 0) {
        recentNoticeWrites.set(dedupeKey, now);
        while (recentNoticeWrites.size > NOTICE_DEDUPE_MAX_KEYS) {
          const oldest = recentNoticeWrites.keys().next().value;
          if (oldest === undefined) break;
          recentNoticeWrites.delete(oldest);
        }
      }
      if (!Object.isFrozen(entry)) {
        entry.persistedTimestamp = res.entry.timestamp;
        entry.persistedSummary = res.entry.summary;
      }
    }
    return res;
  } catch {
    return { ok: false, written: false, reason: 'write-failed' };
  }
}

/**
 * True when an error toast restates the failed action `recordTuiActivity` recorded in the last few seconds,
 * so one failure is not journaled twice. Any other toast is recorded.
 *
 * @param {unknown} toastText
 * @param {number} [now]
 * @returns {boolean}
 */
export function isRecentTuiFailureToast(toastText, now = Date.now()) {
  if (!lastFailure.text || now - lastFailure.at > 5000) return false;
  const toast = String(toastText ?? '').toLowerCase();
  if (!toast) return false;
  // A toast may wrap the failure text; a shorter toast counts only when it is most of it, so a bare `failed` is still recorded.
  return toast.includes(lastFailure.text) || (lastFailure.text.includes(toast) && toast.length >= lastFailure.text.length * 0.7);
}

/** @type {Array<[RegExp, string, (m: RegExpExecArray) => string | null]>} */
const TUI_ACTIVITY_LABEL_RULES = [
  [/^Self-updating\b/i, 'self-update', () => 'hm'],
  [/^Update (?:Selected\b|(?:all )?\d+\b)/i, 'update', () => null],
  [/^Install Selected\b/i, 'install', () => null],
  [/^Updating\s+(.+)$/i, 'update', (m) => m[1]],
  [/^(?:Re)?installing\s+(.+)$/i, 'install', (m) => m[1]],
  [/^Repairing\s+(.+)$/i, 'repair', (m) => m[1]],
  [/^Fixing arch\s*\S?\s+(.+)$/i, 'repair', (m) => m[1]],
  [/^Fixing\s+(.+)$/i, 'repair', (m) => m[1]],
  [/^Applying\s+\d+\s+safe-auto fix/i, 'repair', () => null],
  [/^(?:Removing duplicate|Deduplicating)\s+(.+)$/i, 'dedupe', (m) => m[1]],
  [/^Adding\s+(.+)\s+to User PATH$/i, 'config', () => 'User PATH'],
];

/**
 * Map a Log Modal action label (e.g. `Updating Claude Code`) to an activity-log action and target.
 * Returns `null` for read-only modals (native doctor runs) so they are never recorded.
 *
 * @param {unknown} label
 * @returns {{ action: string, targets: string[] } | null}
 */
export function inferTuiActivity(label) {
  const text = String(label ?? '').replace(/\s+/g, ' ').trim();
  if (!text) return null;
  for (const [re, action, pickTarget] of TUI_ACTIVITY_LABEL_RULES) {
    const m = re.exec(text);
    if (!m) continue;
    const target = pickTarget(m);
    return { action, targets: target ? [String(target).trim()] : [] };
  }
  return null;
}

/**
 * @feature config-writes
 * @boundary Appends one secret-redacted TUI activity record to activity.jsonl (honoring activityLogEnabled) and never throws into the TUI event loop.
 */
export function recordTuiActivity(entry, opts = {}) {
  try {
    if (!entry || typeof entry !== 'object' || !entry.action) return null;
    if (entry.outcome === 'failed') {
      // A failed install, update, repair, or backup also goes to the local error journal (#675).
      const message = entry.error || `${entry.summary || entry.action} failed`;
      const rec = recordError(
        { message, code: Number.isInteger(entry.exitCode) ? `EXIT_${entry.exitCode}` : undefined },
        { kind: 'installer', source: 'tui', subcommand: String(entry.action), ...(opts.configDir ? { configDir: opts.configDir } : {}), ...(opts.config ? { config: opts.config } : {}) }
      );
      const text = String(message).trim().toLowerCase();
      if (rec?.written && text) lastFailure = { at: Date.now(), text };
    }
    return appendActivity({ ...entry, source: 'tui' }, opts);
  } catch {
    return null;
  }
}

/**
 * Load the newest persisted activity records (newest first) for the Activity & Notices popup.
 *
 * @param {number} [limit]
 * @param {{ configDir?: string }} [opts]
 * @returns {import('../../types.js').ActivityEntry[]}
 */
export function loadPersistedActivity(limit = 50, opts = {}) {
  try {
    const res = readActivityLog(opts);
    return res.ok ? selectActivityEntries(res.entries, { limit }) : [];
  } catch {
    return [];
  }
}
