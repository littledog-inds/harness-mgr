// Leftover-artifact cleanup in a progress modal (#544).

import { formatBytes } from '../updater.js';

const LOCKED_HINT = 'The file may be in use (EBUSY/EPERM). Close any running copies of the tool or other apps using the file, then try cleanup again.';

/**
 * Run a guarded artifact cleanup inside a progress modal. The modal swallows every key while it runs,
 * and Esc (or x) cancels between items. The log keeps the partial counts, each failure, and any
 * backup warning, also when the run was cancelled.
 * @param {(title: string, fn: (onLine: (line: string, isErr?: boolean) => void, signal: AbortSignal) => Promise<any>, opts?: Record<string, any>) => Promise<any>} runInModal
 * @param {(artifacts: any[], opts: Record<string, any>) => Promise<any>} cleanLeftoverArtifacts
 * @param {string} title
 * @param {any[]} artifacts
 * @param {Record<string, any>} [opts] passed to `cleanLeftoverArtifacts` (includeDirs, keepLatestOld)
 */
export function runArtifactCleanupModal(runInModal, cleanLeftoverArtifacts, title, artifacts, opts = {}) {
  return runInModal(
    title,
    async (onLine, signal) => {
      onLine('Backing up before cleanup…', false);
      // Repeating a cleanup that a failed backup blocked is the explicit override (#644).
      const res = (await cleanLeftoverArtifacts(artifacts, { ...opts, signal, repeatOverrides: true })) || {};
      if (res.backupBlocked) {
        onLine(res.backupWarning, true); // names the override: repeat the action
        return { ok: false, cancelled: false };
      }
      const errors = Array.isArray(res.errors) ? res.errors : [];
      for (const e of errors) onLine(`Failed: ${e.path}: ${e.error || e.code || 'unknown error'}`, true);
      if (errors.some((e) => e.code === 'EBUSY' || e.code === 'EPERM')) onLine(LOCKED_HINT, true);
      if (res.backupWarning) onLine(`Warning: ${res.backupWarning}`, true);
      const cancelled = Boolean(res.cancelled || signal.aborted);
      const done = `${Number(res.removedCount || 0)} artifact(s), freed ${formatBytes(res.freedBytes || 0)}`;
      const kept = res.keptCount ? ` (kept ${res.keptCount} newest for rollback)` : '';
      onLine(cancelled ? `Cancelled after removing ${done}.` : `Removed ${done}${kept}.`, cancelled || errors.length > 0);
      if (!cancelled && !errors.length && !res.removedCount && res.keptCount > 0) {
        onLine(`Kept ${res.keptCount} newest .old backup for rollback — press [C] or Enter→Delete to remove it.`, false);
      }
      return { ok: !cancelled && errors.length === 0, cancelled };
    },
    { actionLabel: title, escCancels: true }
  );
}
