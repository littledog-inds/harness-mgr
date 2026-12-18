// CLI side of pre-mutation backups (#259): warn on failure, block destructive commands without --force.

import { c, cErr } from '../ansi.js';
import { canPromptInteractively, CliError, cleanSingleLine, promptConfirm } from './shared.js';

// Shared by catalog uninstalls and both local hm registration routes. Previews return before this guard.
export async function confirmUninstall(ctx, name, showPreview, willBackup = true, deps = {}) {
  const { flags, signal } = ctx;
  const json = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = flags.has('--quiet') || flags.has('-q');
  if (!(flags.has('--yes') || flags.has('-y'))) {
    const interactive = typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx);
    const noInput = Boolean(ctx.noInput || flags.has('--no-input') || flags.has('--ci'));
    if (json || noInput || !interactive) {
      const reason = noInput
        ? 'Interactive input disabled (`--no-input`).'
        : json
          ? 'Cannot prompt in --json mode.'
          : 'Non-interactive terminal detected.';
      throw new CliError(`${reason} Refusing to run \`hm uninstall\` without confirmation.`, {
        exitCode: 2,
        code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
      });
    }
    showPreview();
    const ask = deps.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal }));
    const promptText = willBackup
      ? `Uninstall ${name}? A backup is taken first. [y/N] `
      : `Uninstall ${name}? [y/N] `;
    if (!(await ask(promptText))) {
      ctx.activity?.set?.({ outcome: 'cancelled' });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return false;
    }
  }

  return true;
}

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
 * @param {any} ctx
 * @param {string} action
 * @param {string[]} targets
 * @param {{ destructive?: boolean, allowSkipped?: boolean, extraAllowedRoots?: string[], filesOnly?: boolean, expectedFileIds?: Record<string, string> }} [opts]
 *   `extraAllowedRoots` lets the backup read targets outside the home and config directories.
 *   `filesOnly` captures each target only as a regular file: one that became a directory is never walked.
 *   `expectedFileIds` (absolute path to `createdFileId`) captures only that inode at the path, never a link target.
 * @returns {Promise<string | null>} the snapshot id, when one was written.
 */
export async function guardPreMutation(ctx, action, targets, { destructive = false, allowSkipped = false, extraAllowedRoots, filesOnly = false, expectedFileIds } = {}) {
  const { snapshotBeforeMutation } = await import('../auto-backup.js');
  const scope = { ...(extraAllowedRoots ? { extraAllowedRoots } : {}), ...(filesOnly || expectedFileIds ? { fileTargets: targets } : {}), ...(expectedFileIds ? { expectedFileIds } : {}) };
  const res = await snapshotBeforeMutation(action, targets, { allowSkipped, signal: ctx.signal, ...scope });
  ctx.signal?.throwIfAborted(); // Ctrl+C during the backup must not reach the mutator.
  if (res.ok) {
    if (res.backupId) ctx?.activity?.set?.({ backupId: res.backupId });
    return res.backupId;
  }
  if (destructive && !(ctx.flags.has('--force') || ctx.flags.has('-f'))) throw preBackupBlockedError(action, res.error);
  console.error(cErr.yellow(`Warning: pre-${action} backup failed: ${cleanSingleLine(res.error)}`));
  return null;
}

export async function guardHarnessMutation(ctx, action, harnessIds, opts = {}) {
  const { harnessBackupTargets } = await import('../auto-backup.js');
  return guardPreMutation(ctx, action, harnessBackupTargets(harnessIds), opts);
}

/**
 * Wrap an installer so that reinstalling a known harness over an existing copy snapshots that
 * harness's configs first, like the TUI and `hm update` do (#644). A fresh install, or anything
 * that is not a harness, writes only binaries and packages, which backups exclude by design.
 * @param {any} ctx
 * @param {(...args: any[]) => any} install `installDiscoverHarness(target, onLine, opts)`
 * @param {((ctx: any, action: string, ids: string[]) => Promise<any>) | null | undefined} preMutation
 */
export function guardReinstall(ctx, install, preMutation) {
  if (typeof preMutation !== 'function') return install;
  return async (target, onLine, opts, ...rest) => {
    const { isKnownBackupHarness } = await import('../auto-backup.js');
    const reinstall = Boolean(target?.alreadyInstalled || target?.installed === true || opts?.replacesInPlace);
    if (target?.defaultInstall?.cmd && isKnownBackupHarness(target.id) && reinstall) await preMutation(ctx, 'install', [target.id]);
    return install(target, onLine, opts, ...rest);
  };
}
