// CLI side of pre-mutation backups (#259): warn on failure, block destructive commands without --force.

import { cErr } from '../ansi.js';
import { CliError, cleanSingleLine } from './shared.js';

/** @returns {CliError} */
export function preBackupBlockedError(action, error, code = 'PRE_BACKUP_FAILED') {
  return new CliError(`Aborting ${action}: pre-mutation backup failed (${cleanSingleLine(error || 'unknown error')}).`, {
    exitCode: 1,
    code,
    hint: 'Fix the backup store, or pass --force to continue without a backup.',
  });
}

/**
 * Snapshot `targets` before `action`.
 * @returns {Promise<string | null>} the snapshot id, when one was written.
 */
export async function guardPreMutation(ctx, action, targets, { destructive = false, allowSkipped = false } = {}) {
  const { snapshotBeforeMutation } = await import('../auto-backup.js');
  const res = await snapshotBeforeMutation(action, targets, { allowSkipped, signal: ctx.signal });
  ctx.signal?.throwIfAborted(); // Ctrl+C during the backup must not reach the mutator.
  if (res.ok) return res.backupId;
  if (destructive && !(ctx.flags.has('--force') || ctx.flags.has('-f'))) throw preBackupBlockedError(action, res.error);
  console.error(cErr.yellow(`Warning: pre-${action} backup failed: ${cleanSingleLine(res.error)}`));
  return null;
}

export async function guardHarnessMutation(ctx, action, harnessIds, opts = {}) {
  const { harnessBackupTargets } = await import('../auto-backup.js');
  return guardPreMutation(ctx, action, harnessBackupTargets(harnessIds), opts);
}
