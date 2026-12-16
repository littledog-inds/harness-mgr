// CLI handlers for offsite backup remotes (`remote`, `push`, `pull`) and `--rebase` restore (#648).

import { asciiVerbatim, c, cErr, padRight } from '../ansi.js';
import { formatBytes } from '../updater.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import {
  addBackupRemote,
  checkBackupRemote,
  compactBackupRemote,
  connectBackupRemote,
  initBackupRemote,
  listBackupRemotes,
  pullBackupRemote,
  pushBackupRemote,
  removeBackupRemote,
} from '../backup-remote-sync.js';
import { resolveBackupOrRemoteSnapshot, restoreRebasedSnapshotAsync } from '../backup-rebase.js';
import { isQuietMode } from './plain.js';
import { canPromptInteractively, cleanSingleLine, isDryRun, promptConfirm, CliError, throwIfAborted } from './shared.js';

const REMOTE_USAGE =
  'hm backup remote <add|connect|init|list|remove|check|compact> [args...] [--plaintext] [--shared-lock] [--passphrase-file <path>] [--key-file <path>] [--recovery-key-file <path>] [--rclone-path <path>] [--grace-days <N>] [--force|-f] [--yes|-y] [--json]';
const REMOTE_EXAMPLES = [
  'hm backup remote add cloud dir ~/Dropbox/hm-backups',
  'hm backup remote add origin git git@github.com:org/hm-backups.git',
  'hm backup remote connect origin git git@github.com:org/hm-backups.git --recovery-key-file ./key.txt',
  'hm backup remote list',
  'hm backup remote check origin',
  'hm backup remote compact origin --yes',
];

function parseGraceDaysOpt(ctx) {
  if (!ctx.flags.has('--grace-days')) return undefined;
  const raw = String(ctx.cliGraceDays ?? '').trim();
  if (!/^\d+$/.test(raw)) {
    throw new CliError(`Invalid \`--grace-days\` value "${cleanSingleLine(raw)}". Use a non-negative integer from 0 to 3650.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `--grace-days 7` or `--grace-days 14`.',
    });
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > 3650) {
    throw new CliError(`Invalid \`--grace-days\` value "${cleanSingleLine(raw)}". Use an integer from 0 to 3650.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Example: `--grace-days 7` or `--grace-days 14`.',
    });
  }
  return n;
}

function buildRemoteAuthOpts(ctx) {
  return {
    ...(ctx.cliPassphraseFile ? { passphraseFile: ctx.cliPassphraseFile } : {}),
    ...(ctx.cliKeyFile ? { keyFile: ctx.cliKeyFile } : {}),
    ...(ctx.cliRecoveryKeyFile ? { recoveryKeyFile: ctx.cliRecoveryKeyFile } : {}),
    ...(ctx.cliRclonePath ? { rclonePath: ctx.cliRclonePath } : {}),
    ...(ctx.flags.has('--offline') ? { offline: true } : {}),
    ...(ctx.signal ? { signal: ctx.signal } : {}),
  };
}

async function confirmRemoteAction(ctx, promptText, nonInteractiveCmd) {
  const autoYes = ctx.flags.has('--yes') || ctx.flags.has('-y');
  if (autoYes) return true;
  const jsonMode = ctx.flags.has('--json');
  const noInput = Boolean(ctx.noInput || ctx.flags.has('--no-input'));
  if (jsonMode || !canPromptInteractively(ctx)) {
    const reason = noInput ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
    throw new CliError(`${reason}; re-run with \`${nonInteractiveCmd} --yes\` (-y) to confirm.`, {
      exitCode: 2,
      code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: `Pass --yes (-y) to confirm: ${nonInteractiveCmd} --yes`,
    });
  }
  const ok = await promptConfirm(`${promptText} [y/N]: `, {
    input: ctx?.stdin || process.stdin,
    output: ctx?.stderr || process.stderr,
    signal: ctx?.signal || null,
  });
  if (!ok) {
    ctx.activity?.set?.({ outcome: 'cancelled' });
    if (!isQuietMode(ctx)) console.log(c.gray('Cancelled.'));
    return false;
  }
  return true;
}

/**
 * Dispatch `hm backup remote <add|connect|list|remove|check|compact>`.
 *
 * @param {any} ctx
 * @param {{ failUsage: Function, reportError: Function }} helpers
 */
export async function runBackupRemoteCommand(ctx, { failUsage, reportError }) {
  const { flags, positional } = ctx;
  const action = (positional[1] || '').toLowerCase();
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);
  if (!action) {
    return failUsage(ctx, 'Missing required remote subaction (`add`, `connect`, `list`, `remove`, `check`, or `compact`).', {
      usage: REMOTE_USAGE,
      examples: REMOTE_EXAMPLES,
    });
  }

  const graceDays = parseGraceDaysOpt(ctx);
  const authOpts = buildRemoteAuthOpts(ctx);

  if (action === 'list' || action === 'ls') {
    if (positional.length > 2) return failUsage(ctx, 'Unexpected arguments for `hm backup remote list`.', { usage: REMOTE_USAGE, examples: REMOTE_EXAMPLES });
    const res = listBackupRemotes();
    if (!res.ok) return reportError(ctx, res, 1);
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (res.remotes.length === 0) {
      if (!quiet) console.log(c.gray('No offsite backup remotes configured. Run `hm backup remote add <name> <type> <target>`.'));
      return;
    }
    if (!quiet) {
      console.log(`\n${c.bold(c.cyan(`Offsite Backup Remotes (${res.remotes.length})`))}\n`);
      for (const r of res.remotes) {
        console.log(`  ${padRight(c.cyan(r.name), 16)} ${padRight(r.type, 8)} ${padRight(r.encryption || 'aes-256-gcm', 13)} ${asciiVerbatim(cleanSingleLine(r.target))}`);
      }
      console.log('');
    }
    return;
  }

  if (action === 'add' || action === 'connect') {
    const [, , name, type, target] = positional;
    if (positional.length !== 5 || !name || !type || !target) {
      return failUsage(ctx, `Usage: \`hm backup remote ${action} <name> <dir|git|rclone> <target>\`.`, {
        usage: REMOTE_USAGE,
        examples: REMOTE_EXAMPLES,
      });
    }
    const params = {
      name,
      type,
      target,
      plaintext: flags.has('--plaintext'),
      sharedLock: flags.has('--shared-lock'),
      force: flags.has('--force') || flags.has('-f'),
      ...(ctx.cliRclonePath ? { rclonePath: ctx.cliRclonePath } : {}),
      ...(graceDays !== undefined ? { graceDays } : {}),
    };
    const res = action === 'add' ? await addBackupRemote(params, authOpts) : await connectBackupRemote(params, authOpts);
    if (!res.ok) return reportError(ctx, res, 1);
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) {
      console.log(c.green(`${action === 'add' ? 'Added' : 'Connected'} offsite remote ${c.bold(res.remote.name)} (${res.remote.type}, ${res.remote.encryption}).`));
      if (action === 'add' && res.needsInit) {
        console.log(c.yellow(`  Next: initialize metadata once from one bootstrapping machine: \`hm backup remote init ${cleanSingleLine(res.remote.name)} --yes\``));
      }
      if (res.recoveryKit?.text) {
        console.log('');
        console.log(c.yellow(res.recoveryKit.text));
      }
      if (Array.isArray(res.machines)) {
        console.log(`  Discovered machines: ${res.machines.length > 0 ? res.machines.join(', ') : '(none yet)'} (${res.snapshotCount || 0} snapshot(s))`);
      }
    }
    return;
  }

  if (action === 'remove' || action === 'rm') {
    const name = positional[2];
    if (positional.length !== 3 || !name) {
      return failUsage(ctx, 'Usage: `hm backup remote remove <name> [--yes]`.', { usage: REMOTE_USAGE, examples: REMOTE_EXAMPLES });
    }
    if (!(await confirmRemoteAction(ctx, `Remove remote "${cleanSingleLine(name)}" from local configuration? (Remote data is preserved)`, `hm backup remote remove ${cleanSingleLine(name)}`))) {
      return;
    }
    const res = await removeBackupRemote(name, authOpts);
    if (!res.ok) return reportError(ctx, res, 1);
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) console.log(c.green(`Removed remote "${cleanSingleLine(name)}".`));
    return;
  }

  if (action === 'check') {
    if (positional.length > 3) return failUsage(ctx, 'Usage: `hm backup remote check [name]`.', { usage: REMOTE_USAGE, examples: REMOTE_EXAMPLES });
    const res = await checkBackupRemote(positional[2] || null, authOpts);
    if (!res.ok) return reportError(ctx, res, 1);
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) {
      console.log(c.green(`Remote "${cleanSingleLine(res.name)}" (${res.type}) is reachable (${res.encryption}).`));
    }
    return;
  }

  if (action === 'compact') {
    if (positional.length > 3) return failUsage(ctx, 'Usage: `hm backup remote compact [name] [--yes]`.', { usage: REMOTE_USAGE, examples: REMOTE_EXAMPLES });
    const targetName = positional[2] || null;
    const label = targetName ? cleanSingleLine(targetName) : 'default remote';
    if (!(await confirmRemoteAction(ctx, `Rewrite remote Git branch history for ${label} and prune unreachable objects?`, `hm backup remote compact${targetName ? ` ${cleanSingleLine(targetName)}` : ''}`))) {
      return;
    }
    const res = await compactBackupRemote(targetName, authOpts);
    if (!res.ok) return reportError(ctx, res, 1);
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) console.log(c.green(`Compacted remote "${cleanSingleLine(res.name)}" branch ${res.branch} (${res.commit?.slice(0, 10) || ''}).`));
    return;
  }

  if (action === 'init') {
    const name = positional[2];
    if (positional.length !== 3 || !name) {
      return failUsage(ctx, 'Usage: `hm backup remote init <name> [--yes]`.', { usage: REMOTE_USAGE, examples: REMOTE_EXAMPLES });
    }
    if (!(await confirmRemoteAction(ctx, `Initialize remote metadata for "${cleanSingleLine(name)}"? Run from a single bootstrapping machine only.`, `hm backup remote init ${cleanSingleLine(name)}`))) {
      return;
    }
    const res = await initBackupRemote(name, authOpts);
    if (!res.ok) return reportError(ctx, res, 1);
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) {
      console.log(c.green(`Initialized metadata for remote "${cleanSingleLine(res.remote)}".`));
      if (res.recoveryKit?.text) {
        console.log('');
        console.log(c.yellow(res.recoveryKit.text));
      }
    }
    return;
  }

  return failUsage(ctx, `Unknown remote subaction "${cleanSingleLine(action)}".`, { usage: REMOTE_USAGE, examples: REMOTE_EXAMPLES });
}

/**
 * Handle `hm backup push [remote] [--snapshot <ref>] [--gc] [--grace-days <N>] [--json]`.
 *
 * @param {any} ctx
 * @param {{ failUsage: Function, reportError: Function }} helpers
 */
export async function runBackupPushCommand(ctx, { failUsage, reportError }) {
  if (ctx.positional.length > 2) {
    return failUsage(ctx, 'Too many arguments for `hm backup push [remote]`.');
  }
  const graceDays = parseGraceDaysOpt(ctx);
  const res = await pushBackupRemote(ctx.positional[1] || null, {
    ...buildRemoteAuthOpts(ctx),
    ...(ctx.cliSnapshot ? { snapshotId: ctx.cliSnapshot } : {}),
    gc: ctx.flags.has('--gc'),
    ...(graceDays !== undefined ? { graceDays } : {}),
  });
  if (!res.ok) return reportError(ctx, res, 1);
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  if (!isQuietMode(ctx)) {
    console.log(
      c.green(
        `Pushed ${res.uploadedSnapshots} snapshot(s) (${res.skippedSnapshots} already present) and ${res.uploadedBlobs} blob(s) (${res.deduplicatedBlobs} deduplicated) to "${cleanSingleLine(res.remote)}" [${res.branch || res.type}, ${res.encryption}].`
      )
    );
    if (res.recoveryKit?.text) {
      console.log('');
      console.log(c.yellow(res.recoveryKit.text));
    }
    if (res.gc?.ok) {
      console.log(
        c.gray(
          `  Remote GC: ${res.gc.deletedBlobs.length} blob(s) swept, ${res.gc.graceRetainedBlobs.length} retained within ${res.gc.graceDays}-day grace window.`
        )
      );
    }
  }
}

/**
 * Handle `hm backup pull [remote] [--machine <id>] [--json]`.
 *
 * @param {any} ctx
 * @param {{ failUsage: Function, reportError: Function }} helpers
 */
export async function runBackupPullCommand(ctx, { failUsage, reportError }) {
  if (ctx.positional.length > 2) {
    return failUsage(ctx, 'Too many arguments for `hm backup pull [remote]`.');
  }
  const res = await pullBackupRemote(ctx.positional[1] || null, {
    ...buildRemoteAuthOpts(ctx),
    ...(ctx.flags.has('--machine') ? { machineId: String(ctx.cliMachine ?? '') } : {}),
  });
  if (!res.ok) return reportError(ctx, res, 1);
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  if (!isQuietMode(ctx)) {
    console.log(
      c.green(
        `Pulled ${res.pulledSnapshots} snapshot(s) from ${res.machines.length} machine(s) and ${res.downloadedBlobs} blob(s) (${res.deduplicatedBlobs} cached) from "${cleanSingleLine(res.remote)}".`
      )
    );
  }
}

/**
 * Handle `hm backup restore <ref|machine/ref> --rebase [--cwd <dir>] [--dry-run] [--yes] [--json]`.
 *
 * @param {any} ctx
 * @param {{ reportError: Function, projectCwd: string | null, rawRef: string, backupDir?: string | null }} helpers
 */
export async function runBackupRebaseRestoreCommand(ctx, { reportError, projectCwd, rawRef, backupDir = null }) {
  const dryRun = isDryRun(ctx);
  const autoYes = ctx.flags.has('--yes') || ctx.flags.has('-y');
  const jsonMode = ctx.flags.has('--json');
  const quiet = isQuietMode(ctx);
  const noInput = Boolean(ctx.noInput || ctx.flags.has('--no-input'));
  const storeOpts = backupDir ? { backupDir } : {};

  const resolved = resolveBackupOrRemoteSnapshot(rawRef, storeOpts);
  if (!resolved.ok) return reportError(ctx, resolved, 1);

  if (!dryRun && !autoYes) {
    if (jsonMode || !canPromptInteractively(ctx)) {
      const reason = noInput ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
      throw new CliError(`${reason}; re-run with \`--yes\` (-y) to confirm or \`--dry-run\` (-n) to preview.`, {
        exitCode: 2,
        code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      });
    }
    const sourceDesc =
      resolved.source === 'remote-cache'
        ? `${resolved.remoteName ? `${cleanSingleLine(resolved.remoteName)}:` : ''}${cleanSingleLine(resolved.machineId || '')}/${cleanSingleLine(resolved.snapshot.id)} (pulled remote)`
        : `${cleanSingleLine(resolved.snapshot.id)} (local)`;
    const ok = await promptConfirm(`Rebase and restore snapshot ${sourceDesc} onto this machine? [y/N]: `, {
      input: ctx?.stdin || process.stdin,
      output: ctx?.stderr || process.stderr,
      signal: ctx?.signal || null,
    });
    if (!ok) {
      ctx.activity?.set?.({ outcome: 'cancelled' });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return;
    }
  }

  throwIfAborted(ctx.signal);
  const res = await restoreRebasedSnapshotAsync(resolved.snapshot.id, {
    ...storeOpts,
    dryRun,
    allowRedacted: ctx.flags.has('--allow-redacted'),
    resolvedSnapshot: resolved,
    signal: ctx.signal || null,
    ...(projectCwd ? { projectRoot: projectCwd, extraAllowedRoots: [projectCwd] } : {}),
  });
  if (!dryRun && res.preRestoreSnapshotId) {
    ctx.activity?.set?.({
      targets: [res.snapshotId || resolved.snapshot.id],
      backupId: res.preRestoreSnapshotId,
    });
  }
  if (!res.ok) {
    if (res.code === 'EABORTED') {
      ctx.activity?.set?.({ outcome: 'cancelled' });
      if (jsonMode) {
        console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      } else if (!quiet && (Array.isArray(res.restored) && res.restored.length > 0 || res.preRestoreSnapshotId)) {
        if (Array.isArray(res.restored) && res.restored.length > 0) {
          console.error(cErr.yellow(`Rebase restore cancelled after restoring ${res.restored.length} file(s).`));
        }
        if (res.preRestoreSnapshotId) {
          console.error(cErr.yellow(`Pre-restore safety snapshot available: ${cleanSingleLine(res.preRestoreSnapshotId)}`));
        }
      }
      return reportError(ctx, res, 130);
    }
    return reportError(ctx, res, 1);
  }
  if (!res.dryRun) {
    ctx.activity?.set?.({ targets: [res.snapshotId || resolved.snapshot.id], backupId: res.preRestoreSnapshotId || res.snapshotId });
  }

  if (jsonMode) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  if (!quiet) {
    const header = res.dryRun
      ? c.cyan(`Dry run (rebase) — would restore ${res.restored.length} file(s) from ${res.snapshotId}:`)
      : c.green(`Rebased and restored ${res.restored.length} file(s) from ${res.snapshotId}:`);
    console.log(header);
    for (const item of res.restored) {
      console.log(`  [${item.action}] ${asciiVerbatim(cleanSingleLine(item.path))} (${formatBytes(item.sizeBytes)})`);
    }
    if (res.incompatible.length > 0) {
      console.log(c.yellow(`\n  OS-incompatible paths skipped (${res.incompatible.length}):`));
      for (const inc of res.incompatible) {
        console.log(`    ${asciiVerbatim(cleanSingleLine(inc.path))} (${cleanSingleLine(inc.reason)})`);
      }
    }
    if (res.skipped.length > 0) {
      console.log(c.gray(`\n  Skipped ${res.skipped.length} entry(ies).`));
    }
    if (res.reloginChecklist.length > 0) {
      console.log(c.bold('\nPost-restore auth re-login checklist:'));
      for (const item of res.reloginChecklist) {
        console.log(`  - ${c.cyan(item.harness)}: run \`${item.command}\` — ${item.note}`);
      }
    }
  }
}
