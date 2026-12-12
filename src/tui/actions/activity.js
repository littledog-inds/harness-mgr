// TUI action helpers: persistent activity log (#255)

import { appendActivity, readActivityLog, selectActivityEntries } from '../../activity-log.js';
import { recordError } from '../../error-journal.js';

let lastFailureRecordedAt = 0;
/** When `recordTuiActivity` last recorded a failed action (ms since epoch); its error toast is the same failure. */
export function getLastTuiFailureRecordedAt() {
  return lastFailureRecordedAt;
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
      lastFailureRecordedAt = Date.now();
      recordError(
        { message: entry.error || `${entry.summary || entry.action} failed` },
        { kind: 'installer', source: 'tui', subcommand: String(entry.action), ...(opts.configDir ? { configDir: opts.configDir } : {}), ...(opts.config ? { config: opts.config } : {}) }
      );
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
