// Both restore and undo must stop before the ordinary file preview for a PATH receipt.
import { readBackupEntryBytes } from '../backup.js';
import { readPathReceipt, USER_PATH_KEY } from '../backup-path-hygiene.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isQuietMode } from './plain.js';
import { canPromptInteractively, CliError, isDryRun, promptConfirm, throwIfAborted } from './shared.js';

function refuse(id, code, reason) {
  throw new CliError(reason, {
    code, exitCode: 1, journal: false,
    hint: `For manual recovery, run hm backup export ${id} <private-directory>. On Windows, save the current User Path in Registry Editor. Compare it with nextValue and merge previousValue into ${USER_PATH_KEY} using valueKind. Preserve later edits.`,
  });
}

async function checkCurrentPath(adapter, receipt, id) {
  let current;
  try {
    current = await adapter.readUserPath();
  } catch {
    refuse(id, 'EIO', 'Cannot read the Windows User PATH.');
  }
  if (!current || current.missing || current.value !== receipt.nextValue || current.kind !== receipt.valueKind) {
    refuse(id, 'ECONFLICT', 'Windows User PATH drift detected. The Registry value or kind changed since the fix.');
  }
}

/**
 * @param {any} ctx
 * @param {Record<string, any>} snapshot
 * @param {string | null} backupDir
 * @feature config-writes
 * @boundary Restores only the current Windows User PATH from a hash-checked Doctor receipt after confirmation and raw value and kind checks.
 */
export async function runPathHygieneRestore(ctx, snapshot, backupDir) {
  const { id } = snapshot;
  const { flags, signal, winUserPathAdapter } = ctx;
  const dryRun = isDryRun(ctx);
  const json = flags.has('--json');
  const quiet = isQuietMode(ctx);
  throwIfAborted(signal);
  const { createDefaultWinUserPathAdapter, isWinUserPathProbeDisabled } = await import('../doctor/fixers/path-hygiene.js');
  const disabled = isWinUserPathProbeDisabled({ winUserPathAdapter });
  const platform = winUserPathAdapter || disabled ? ctx.platform ?? process.platform : process.platform;
  if (platform !== 'win32') refuse(id, 'ENOTSUP', 'This receipt can restore the User PATH only on Windows.');
  if (disabled) {
    refuse(id, 'EACCES', 'Windows User PATH access is disabled in a sandbox or when host discovery is disabled.');
  }

  throwIfAborted(signal);
  const receipt = readPathReceipt(snapshot, (snapId, file) => {
    const blob = readBackupEntryBytes(snapId, file, { backupDir });
    if (!blob.ok && blob.code === 'ELOCKED') {
      throw new CliError('Backup store is busy. Retry shortly.', { code: 'ELOCKED', journal: false });
    }
    // readBackupEntryBytes also maps gzip and hash failures to EIO. Treat an
    // unverifiable receipt as unsafe and keep the manual recovery instructions.
    return blob;
  });
  if (!receipt) refuse(id, 'ECORRUPT', 'Cannot verify the Windows User PATH receipt.');
  const adapter = winUserPathAdapter || createDefaultWinUserPathAdapter();
  const { valueKind, previousValue, nextValue } = receipt;
  const target = `${USER_PATH_KEY} (${valueKind}) from snapshot ${id}`;
  await checkCurrentPath(adapter, receipt, id);
  if (!dryRun && !flags.has('--yes') && !flags.has('-y')) {
    if (json || !canPromptInteractively(ctx)) {
      throw new CliError('Restoring the Windows User PATH requires confirmation.', {
        code: ctx.noInput || flags.has('--no-input') ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        exitCode: 2, hint: 'Use --yes to confirm or --dry-run to preview.',
      });
    }
    const accepted = await promptConfirm(`Restore ${target}? [y/N]: `, {
      input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal,
    });
    if (!accepted) {
      ctx.activity?.set?.({ outcome: 'cancelled', targets: [id] });
      if (!quiet) console.log('Cancelled.');
      return;
    }
    await checkCurrentPath(adapter, receipt, id);
  }

  throwIfAborted(signal);
  if (!dryRun) {
    // PowerShell compares the raw value and kind again on the writable key before one SetValue.
    let result;
    try {
      result = await adapter.writeUserPath(previousValue, valueKind, nextValue);
    } catch (err) {
      if (err?.status === 3) refuse(id, 'ECONFLICT', 'Windows User PATH drift detected before the Registry write.');
      refuse(id, 'EIO', 'Could not write or verify the Windows User PATH. Check the Registry before retrying.');
    }
    if (result?.ok === false) refuse(id, 'EIO', 'Could not verify the Windows User PATH. Check the Registry before retrying.');
    ctx.activity?.set?.({ targets: [id], backupId: id, summary: 'Restored Windows User PATH' });
  }
  if (json) {
    console.log(JSON.stringify({
      schemaVersion: JSON_SCHEMA_VERSION, ok: true, dryRun, snapshotId: id, trigger: snapshot.trigger,
      registryKey: USER_PATH_KEY, valueKind, registryRestored: !dryRun, preRestoreSnapshotId: null,
      restored: [], skipped: [], changedFiles: [], unchangedCount: 0, detachLinks: [],
    }, null, 2));
  } else if (!quiet) {
    console.log(dryRun ? `Dry run — would restore ${target}.` : `Restored ${target}. Start a new terminal to use the restored PATH.`);
  }
}
