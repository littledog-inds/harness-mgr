import fs from 'node:fs';
import { asciiVerbatim, c, cErr, padRight, visibleLength } from '../ansi.js';
import { formatBytes } from '../updater.js';
import {
  createBackupSnapshot,
  listBackupSnapshots,
  getBackupSnapshot,
  diffBackupSnapshot,
  restoreBackupSnapshot,
  deleteBackupSnapshot,
  pruneBackupStore,
  exportBackupSnapshot,
  importBackupSnapshot,
  resolveBackupSnapshotRef,
} from '../backup.js';
import { formatLocalBackupTime } from '../backup-time.js';
import {
  formatCliTriggerBadge,
  formatDryRunActionTag,
  runBackupPinCommand,
  runBackupRollback,
  runUndoCommand,
} from './backup-undo.js';
import {
  canPromptInteractively,
  isDryRun,
  promptConfirm,
  cleanSingleLine,
  findCommandSpec,
  CliError,
  throwMissingArgumentError,
  withCliActivity,
} from './shared.js';
import { isQuietMode } from './plain.js';
import { findPendingLegacyBackupDir } from './safety.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { verifyBackupStore } from '../backup-verify.js';

function resolveValidatedBackupCwd(flags, cliCwd) {
  if (!flags.has('--cwd')) return null;
  const trimmed = typeof cliCwd === 'string' ? cliCwd.trim() : '';
  if (!trimmed || isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(
      `Invalid \`--cwd\` path "${cleanSingleLine(cliCwd || '')}": ${trimmed ? 'remote/UNC/WSL paths are disallowed' : 'directory does not exist'}.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Pass an existing local project directory to `--cwd`.',
      }
    );
  }
  const localRes = resolveLocalPathSafe(trimmed, { rejectProtectedAuth: false });
  if (!localRes.ok || !localRes.path || !localRes.isDirectory) {
    throw new CliError(`Invalid \`--cwd\` path "${cleanSingleLine(cliCwd || '')}": directory does not exist.`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Pass an existing local project directory to `--cwd`.',
    });
  }
  // Canonicalize like createBackupSnapshot does: on Windows `realpathSync.native` expands 8.3 short names
  // (`RUNNER~1` -> `runneradmin`) so `--cwd` matches snapshot entries recorded with long paths.
  try {
    return fs.realpathSync.native(localRes.path);
  } catch {
    return localRes.path;
  }
}

const BACKUP_USAGE_LINE = 'hm backup <create|list|show|diff|restore|rollback|pin|unpin|delete|prune|verify|export|import> [args...]';
const BACKUP_DEFAULT_EXAMPLES = ['hm backup create --note "before edit"', 'hm backup list'];

function failUsage(_ctx, message, { usage = BACKUP_USAGE_LINE, examples = BACKUP_DEFAULT_EXAMPLES } = {}) {
  throw new CliError(message, {
    exitCode: 2,
    code: 'INVALID_ARG',
    usage,
    examples,
    hint: "Run 'hm backup --help' for details.",
  });
}

function throwMissingBackupArg(usage, examples, message) {
  throwMissingArgumentError({ name: 'backup', usage, examples }, message);
}

function reportError(_ctx, result, fallbackCode = 1, { journal = true } = {}) {
  const msg = cleanSingleLine(result?.error || 'Backup operation failed');
  const exitCode = result?.code === 'EINVAL' || result?.code === 'EAMBIGUOUS' ? 2 : fallbackCode;
  const hintParts = [];
  if (Array.isArray(result?.restored) && result.restored.length > 0) {
    hintParts.push(
      `Partially restored ${result.restored.length} file(s) before failing${result.failedPath ? ` at ${asciiVerbatim(cleanSingleLine(result.failedPath))}` : ''}.`
    );
  }
  if (result?.preRestoreSnapshotId) {
    hintParts.push(`Pre-restore safety snapshot available: ${cleanSingleLine(result.preRestoreSnapshotId)}`);
  }
  throw new CliError(msg, {
    exitCode,
    code: result?.code || null,
    hint: hintParts.length > 0 ? hintParts.join(' ') : null,
    journal,
    details: {
      code: result?.code || null,
      ...(result?.failedPath ? { failedPath: result.failedPath } : {}),
      ...(Array.isArray(result?.restored) ? { restored: result.restored } : {}),
      ...(result?.preRestoreSnapshotId
        ? { preRestoreSnapshotId: result.preRestoreSnapshotId, preRestoreBackupId: result.preRestoreSnapshotId }
        : {}),
      ...(Array.isArray(result?.matches) ? { matches: result.matches } : {}),
      ...(Array.isArray(result?.scanErrors) && result.scanErrors.length > 0 ? { scanErrors: result.scanErrors } : {}),
      ...(result?.warning ? { warning: cleanSingleLine(result.warning) } : {}),
    },
  });
}

/** Top-level `hm undo` handler (alias for `hm backup rollback`, #645). */
export async function cmdUndo(ctx) {
  return runUndoCommand(ctx, { resolveCwd: resolveValidatedBackupCwd, reportError });
}

/**
 * @feature backup-store
 * @boundary Dispatches CLI backup create, list, show, diff, restore, rollback, pin, unpin, delete, prune, verify, export, and import operations with confirmation and dry-run guards.
 */
export async function cmdBackup(ctx) {
  const sub = ctx.positional[0]?.toLowerCase() || '';
  if (ctx.flags.has('--repair') && sub !== 'verify') {
    failUsage(ctx, `Option \`--repair\` is only supported for \`hm backup verify\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  }
  if (sub === 'verify') {
    if (!ctx.flags.has('--repair')) return runBackupVerify(ctx);
    return withCliActivity(ctx, { action: 'backup', targets: [], summary: 'hm backup verify --repair' }, () => runBackupVerify(ctx));
  }
  const action =
    sub === 'restore' || sub === 'rollback'
      ? 'restore'
      : sub === 'create' || sub === 'delete' || sub === 'rm' || sub === 'prune' || sub === 'import' || sub === 'pin' || sub === 'unpin'
        ? 'backup'
        : null;
  if (!action) return runBackupCommand(ctx);
  const snapshotId = sub === 'create' || sub === 'prune' || sub === 'import' ? null : ctx.positional[1];
  return withCliActivity(
    ctx,
    { action, targets: snapshotId ? [snapshotId] : [], summary: `hm backup ${sub}` },
    () => runBackupCommand(ctx)
  );
}

const VERIFY_USAGE = 'hm backup verify [--repair] [--json]';
const VERIFY_EXAMPLES = ['hm backup verify', 'hm backup verify --repair'];

/** `hm backup verify [--repair]` (#644): check manifests and blob hashes; quarantine unreadable manifests. */
async function runBackupVerify(ctx) {
  const { flags, positional } = ctx;
  if (positional.length > 1) failUsage(ctx, 'Unexpected positional argument(s) for `hm backup verify`.', { usage: VERIFY_USAGE, examples: VERIFY_EXAMPLES });
  const extra = ['--dry-run', '-n', '--include-manual', '--note', '--cwd', '--redact', '--yes', '-y', '--harness', '--action', '--path'].find((f) => flags.has(f));
  if (extra) failUsage(ctx, `Option \`${extra}\` is not supported for \`hm backup verify\`.`, { usage: VERIFY_USAGE, examples: VERIFY_EXAMPLES });
  const repair = flags.has('--repair');
  const res = verifyBackupStore({ repair });
  if (!res.ok) {
    reportError(ctx, res, 1);
    return;
  }
  if (!res.healthy) process.exitCode = 1;
  if (flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
    return;
  }
  const quiet = isQuietMode(ctx);
  const safe = (v) => asciiVerbatim(cleanSingleLine(v));
  for (const m of res.corruptManifests) {
    const fate = m.quarantinedTo ? ` -> quarantined to ${safe(m.quarantinedTo)}` : m.repairError ? ` (repair failed: ${safe(m.repairError)})` : m.unsupported ? ' (written by a newer hm; left in place, upgrade hm to read it)' : m.oversized ? ' (too large to check; left in place)' : m.transient ? ' (read error; left in place, fix its permissions)' : '';
    console.error(cErr.yellow(`Unreadable manifest ${safe(m.file)}: ${safe(m.error)}${fate}`));
  }
  /** @type {Array<[string, import('../backup-verify.js').BadBlob[]]>} */
  const badBlobs = [['Missing', res.missingBlobs], ['Corrupt', res.corruptBlobs]];
  for (const [label, list] of badBlobs) {
    for (const b of list) console.error(cErr.yellow(`${b.transient ? 'Unreadable' : label} blob ${b.sha256.slice(0, 12)} used by snapshot(s) ${b.snapshots.map(safe).join(', ')}: ${safe(b.error)}`));
  }
  if (res.healthy) {
    if (!quiet) console.log(c.green(`Backup store OK: ${res.checkedSnapshots} snapshot(s), ${res.checkedBlobs} blob(s) checked${res.quarantined.length ? `; quarantined ${res.quarantined.length} unreadable manifest(s)` : ''}.`));
    return;
  }
  const quarantinable = res.corruptManifests.filter((m) => !m.quarantinedTo && !m.transient && !m.unsupported && !m.oversized).length;
  const keptActive = res.corruptManifests.filter((m) => !m.quarantinedTo && (m.transient || m.unsupported || m.oversized)).length;
  if (quarantinable > 0 && !repair) {
    if (keptActive > 0) {
      console.error(`Run \`hm backup verify --repair\` to quarantine ${quarantinable} malformed manifest(s) (${keptActive} newer-schema, oversized, or unreadable manifest(s) will be left in place and keep prune/GC blocked).`);
    } else {
      console.error('Run `hm backup verify --repair` to move unreadable manifests into the quarantine folder so prune and GC run again.');
    }
  }
  if (res.missingBlobs.length + res.corruptBlobs.filter((b) => !b.transient).length > 0) console.error('Snapshots that need a missing or corrupt blob cannot be restored in full; remove them with `hm backup delete <id>`.');
  if (res.corruptBlobs.some((b) => b.transient) || res.corruptManifests.some((m) => m.transient && !m.unsupported && !m.oversized)) console.error('Unreadable files may be intact: fix their permissions in the backup store, then run `hm backup verify` again.');
}

async function runBackupCommand(ctx) {
  const { flags, positional } = ctx;
  const sub = positional[0]?.toLowerCase() || '';
  const jsonMode = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const dryRun = isDryRun(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));

  if (!sub) {
    throwMissingArgumentError(findCommandSpec('backup'), 'Missing required backup subcommand.');
  }

  // Strictly reject flags on subcommands that do not support them (Finding #7)
  if (dryRun && sub !== 'restore' && sub !== 'rollback') return failUsage(ctx, `Option \`--dry-run\`/\`-n\` is only supported for \`hm backup restore\` and \`hm backup rollback\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--include-manual') && sub !== 'prune') return failUsage(ctx, `Option \`--include-manual\` is only supported for \`hm backup prune\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--note') && sub !== 'create') return failUsage(ctx, `Option \`--note\` is only supported for \`hm backup create\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--cwd') && sub !== 'diff' && sub !== 'restore' && sub !== 'rollback') return failUsage(ctx, `Option \`--cwd\` is only supported for \`hm backup diff\`, \`hm backup restore\`, and \`hm backup rollback\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (flags.has('--redact') && sub !== 'export') return failUsage(ctx, `Option \`--redact\` is only supported for \`hm backup export\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);
  if (autoYes && sub !== 'restore' && sub !== 'rollback' && sub !== 'delete' && sub !== 'rm') return failUsage(ctx, `Option \`--yes\`/\`-y\` is only supported for \`hm backup restore\`, \`hm backup rollback\`, and \`hm backup delete\`.`);
  const rollbackFlag = ['--harness', '--action', '--path'].find((f) => flags.has(f));
  if (rollbackFlag && sub !== 'rollback') return failUsage(ctx, `Option \`${rollbackFlag}\` is only supported for \`hm backup rollback\` / \`hm undo\` (not \`hm backup ${cleanSingleLine(sub)}\`).`);

  if (sub === 'rollback') {
    if (positional.length > 2) return failUsage(ctx, 'Too many arguments for `hm backup rollback [ref]`.');
    const hasExplicitRef = positional.length >= 2;
    return runBackupRollback(ctx, { aliasCommand: 'hm backup rollback', hasExplicitRef, ref: hasExplicitRef ? positional[1] : null, resolveCwd: resolveValidatedBackupCwd, reportError });
  }
  if (sub === 'pin' || sub === 'unpin') {
    return runBackupPinCommand(ctx, sub === 'pin', { reportError, failUsage, throwMissingBackupArg });
  }

  if (sub === 'create') {
    if (positional.length > 1) {
      failUsage(ctx, 'Unexpected positional argument(s) for `hm backup create`.');
      return;
    }
    const note = typeof ctx.cliNote === 'string' ? ctx.cliNote : '';
    const res = createBackupSnapshot({ trigger: 'manual', note });
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    ctx.activity?.set?.({ targets: [res.snapshot.id], backupId: res.snapshot.id });
    if (jsonMode) {
      console.log(
        JSON.stringify(
          {
            schemaVersion: JSON_SCHEMA_VERSION,
            ok: true,
            snapshot: res.snapshot,
            storeDir: res.storeDir,
            deduplicatedCount: res.deduplicatedCount,
            newBlobCount: res.newBlobCount,
            totalRawBytes: res.totalRawBytes,
            ...(res.retentionWarning ? { retentionWarning: res.retentionWarning } : {}),
          },
          null,
          2
        )
      );
      return;
    }
    const snap = res.snapshot;
    if (!quiet) {
      console.log(
        `${c.green('Created backup snapshot')} ${c.bold(c.cyan(snap.id))} ` +
          `(${snap.entries.length} file(s), ${formatBytes(res.totalRawBytes)}, ${res.newBlobCount} new / ${res.deduplicatedCount} deduplicated blob(s))`
      );
      if (snap.note) {
        console.log(`  Note:    ${cleanSingleLine(snap.note)}`);
      }
      if (snap.skipped.length > 0) {
        console.log(`  Skipped: ${c.gray(`${snap.skipped.length} item(s) (run \`hm backup show ${snap.id}\` for details)`)}`);
      }
    } else if (snap.skipped.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: backup snapshot ${cleanSingleLine(snap.id)} skipped ${snap.skipped.length} item(s) (run \`hm backup show ${cleanSingleLine(snap.id)}\` for details).`
        )
      );
    }
    if (res.retentionWarning) {
      console.error(cErr.yellow(`  Warning: backup saved, but retention prune failed: ${cleanSingleLine(res.retentionWarning)}`));
    }
    return;
  }

  if (sub === 'list' || sub === 'ls') {
    if (positional.length > 1) {
      failUsage(ctx, 'Unexpected positional argument(s) for `hm backup list`.');
      return;
    }
    const res = listBackupSnapshots();
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    const scanErrors = Array.isArray(res.scanErrors) ? res.scanErrors : [];
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res, scanErrors }, null, 2));
      return;
    }
    const blobErrors = Array.isArray(res.blobScanErrors) ? res.blobScanErrors : [];
    if (blobErrors.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: ${blobErrors.length} blob scan error(s); the store size is incomplete (first: ${cleanSingleLine(`${blobErrors[0]?.code || ''} ${blobErrors[0]?.path || ''}`.trim() || 'unknown error')}).`
        )
      );
    }
    if (res.snapshots.length === 0) {
      if (scanErrors.length > 0) {
        throw new CliError(
          `Backup store contains ${scanErrors.length} unreadable/corrupt snapshot manifest(s) (first: ${cleanSingleLine(scanErrors[0]?.error || scanErrors[0]?.path || 'unknown error')}).`,
          { exitCode: 1, code: 'CORRUPT_STORE' }
        );
      }
      console.log(c.gray('No backup snapshots found. Run `hm backup create` to create one.'));
      return;
    }
    console.log(
      `\n${c.bold(c.cyan(`Backup Snapshots (${res.snapshots.length})`))}  ` +
        `${c.gray(`Store: ${formatBytes(res.totalBlobBytes)} compressed (${res.blobCount} blobs)`)}\n`
    );
    const listRows = res.snapshots.map((s) => ({
      s,
      timeStr: cleanSingleLine(formatLocalBackupTime(s.createdAt)),
      trigBadge: formatCliTriggerBadge(s.trigger, false),
    }));
    const timeColW = Math.max(24, ...listRows.map((r) => visibleLength(r.timeStr)));
    const trigColW = Math.max(20, ...listRows.map((r) => visibleLength(r.trigBadge)));
    for (const { s, timeStr, trigBadge } of listRows) {
      const pinnedStr = s.pinned === true ? ` ${c.green('[pinned]')}` : '';
      const noteStr = s.note ? `  ${c.gray(cleanSingleLine(s.note))}` : '';
      console.log(
        `  ${padRight(c.cyan(s.id), 28)} ${padRight(c.gray(timeStr), timeColW)} ${padRight(trigBadge, trigColW)}${pinnedStr} ` +
          `${padRight(`${s.entryCount} file(s)`, 12)} ${padRight(formatBytes(s.totalSizeBytes), 10)}${noteStr}`
      );
    }
    if (scanErrors.length > 0) {
      console.error(
        cErr.yellow(
          `Warning: ${scanErrors.length} unreadable/corrupt snapshot manifest(s) skipped (first: ${cleanSingleLine(scanErrors[0]?.error || scanErrors[0]?.path || 'unknown error')}).`
        )
      );
    }
    console.log('');
    return;
  }

  if (sub === 'show') {
    if (positional.length > 2) {
      failUsage(ctx, 'Too many arguments for `hm backup show <id>`.');
      return;
    }
    const id = positional[1];
    if (!id) {
      throwMissingBackupArg(
        'hm backup show <id> [--json]',
        ['hm backup show <id>', 'hm backup list'],
        'Missing required snapshot <id> for `hm backup show <id>`.'
      );
    }
    const res = getBackupSnapshot(id);
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    const s = res.snapshot;
    console.log(`\n${c.bold(c.cyan(`Snapshot ${s.id}`))}`);
    console.log(`  Created:  ${cleanSingleLine(formatLocalBackupTime(s.createdAt))} ${c.gray(`(${cleanSingleLine(s.createdAt)})`)}`);
    console.log(`  Trigger:  ${formatCliTriggerBadge(s.trigger, s.pinned === true)}`);
    if (s.pinned) console.log(`  Pinned:   ${c.green('yes')}`);
    if (s.note) console.log(`  Note:     ${cleanSingleLine(s.note)}`);
    console.log(`  Platform: ${cleanSingleLine(s.platform)} (hm v${cleanSingleLine(s.hmVersion || '?')})`);
    console.log(`\n${c.bold(`Files (${s.entries.length}):`)}`);
    for (const e of s.entries) {
      const meta = e.kind === 'symlink' ? c.yellow(`symlink -> ${asciiVerbatim(cleanSingleLine(e.symlinkTarget || ''))}`) : c.gray(formatBytes(e.sizeBytes));
      console.log(`  ${padRight(meta, 14)} ${asciiVerbatim(cleanSingleLine(e.path))}`);
    }
    if (s.skipped.length > 0) {
      console.log(`\n${c.bold(`Skipped (${s.skipped.length}):`)}`);
      for (const sk of s.skipped) {
        console.log(`  ${padRight(c.yellow(cleanSingleLine(sk.reason)), 18)} ${asciiVerbatim(cleanSingleLine(sk.path))}`);
      }
    }
    console.log('');
    return;
  }

  if (sub === 'diff') {
    if (positional.length > 3) {
      failUsage(ctx, 'Too many arguments for `hm backup diff <id> [path]`. Quote paths containing spaces.');
      return;
    }
    const id = positional[1];
    const hasTargetArg = positional.length >= 3;
    const rawTarget = hasTargetArg ? String(positional[2] ?? '') : null;
    if (!id) {
      throwMissingBackupArg(
        'hm backup diff <id> [path] [--json]',
        ['hm backup diff <id>', 'hm backup diff <id> config.json'],
        'Missing required snapshot <id> for `hm backup diff <id> [path]`.'
      );
    }
    if (hasTargetArg && !rawTarget.trim()) {
      failUsage(ctx, 'Target [path] for `hm backup diff <id> [path]` cannot be empty or whitespace.');
      return;
    }
    const targetPath = hasTargetArg ? rawTarget : null;
    const projectCwd = resolveValidatedBackupCwd(flags, ctx.cliCwd);
    const res = diffBackupSnapshot(
      id,
      targetPath,
      projectCwd ? { extraAllowedRoots: [projectCwd] } : {}
    );
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    const hasErrors = res.files.some((f) => f.status === 'error');
    const hasDifferences = res.files.some((f) => f.status !== 'identical' && f.status !== 'error');
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res, ok: !hasErrors, hasErrors, hasDifferences }, null, 2));
      if (hasErrors || hasDifferences) process.exitCode = 1;
      return;
    }
    let changedCount = 0;
    for (const f of res.files) {
      if (f.status === 'identical') continue;
      changedCount += 1;
      if (f.status === 'error') {
        console.error(cErr.yellow(`! ${asciiVerbatim(cleanSingleLine(f.path))}: ${cleanSingleLine(f.error || 'diff unavailable')}`));
        continue;
      }
      // Header lines and symlink lines carry the entry path / link target: user data, never chrome.
      f.unifiedLines.forEach((line, i) => {
        const isPathLine = i < 2 || (f.kind === 'symlink' && /^[-+ ]symlink -> /.test(line));
        console.log(isPathLine ? asciiVerbatim(line) : line);
      });
      console.log('');
    }
    if (hasErrors || changedCount > 0) {
      if (res.scopeWarning) console.error(cErr.yellow(`Note: ${cleanSingleLine(res.scopeWarning)}`));
      process.exitCode = 1;
      return;
    }
    if (res.scopeWarning) {
      console.log(c.green(`No differences in backed-up entries for snapshot ${res.snapshotId}.`));
      console.error(cErr.yellow(`Note: ${cleanSingleLine(res.scopeWarning)}`));
      return;
    }
    console.log(c.green(`No differences between snapshot ${res.snapshotId} and live disk.`));
    return;
  }

  if (sub === 'restore') {
    if (positional.length > 3) {
      failUsage(ctx, 'Too many arguments for `hm backup restore <id> [path]`. Quote paths containing spaces.');
      return;
    }
    const id = positional[1];
    const hasTargetArg = positional.length >= 3;
    const rawTarget = hasTargetArg ? String(positional[2] ?? '') : null;
    if (!id) {
      throwMissingBackupArg(
        'hm backup restore <id> [path] [--dry-run|-n] [--yes|-y] [--json]',
        ['hm backup restore <id> --dry-run', 'hm backup restore <id> --yes'],
        'Missing required snapshot <id> for `hm backup restore <id> [path]`.'
      );
    }
    if (hasTargetArg && !rawTarget.trim()) {
      failUsage(ctx, 'Target [path] for `hm backup restore <id> [path]` cannot be empty or whitespace.');
      return;
    }
    const targetPath = hasTargetArg ? rawTarget : null;
    const legacyStore = dryRun ? findPendingLegacyBackupDir() : null;
    let resolvedId = id;
    if (!dryRun && !autoYes) {
      if (jsonMode || !canPromptInteractively(ctx)) {
        const scopeHint = targetPath ? ` (target scope: "${asciiVerbatim(cleanSingleLine(targetPath))}")` : '';
        const reason = noInputFlag ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
        throw new CliError(
          `${reason}; re-run your restore command with \`--yes\` (-y) to confirm or \`--dry-run\` (-n) to preview${scopeHint}.`,
          { exitCode: 2, code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED', hint: `Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview${scopeHint}.` }
        );
      }
      const refRes = resolveBackupSnapshotRef(id);
      if (!refRes.ok) return reportError(ctx, refRes, 1);
      resolvedId = refRes.id;
      const targetDesc = targetPath ? `"${asciiVerbatim(cleanSingleLine(targetPath))}" from snapshot ${cleanSingleLine(resolvedId)}` : `all files from snapshot ${cleanSingleLine(resolvedId)}`;
      const ok = await promptConfirm(`Restore ${targetDesc}? (A pre-restore safety snapshot will be created first) [y/N]: `, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null });
      if (!ok) {
        ctx.activity?.set({ outcome: 'cancelled' });
        if (!quiet) console.log(c.gray('Cancelled.'));
        return;
      }
    }

    const projectCwd = resolveValidatedBackupCwd(flags, ctx.cliCwd);
    const res = restoreBackupSnapshot(resolvedId, {
      ...(legacyStore ? { backupDir: legacyStore } : {}),
      ...(hasTargetArg ? { targetPath } : {}),
      ...(projectCwd ? { extraAllowedRoots: [projectCwd] } : {}),
      dryRun,
    });
    if (!dryRun && res.preRestoreSnapshotId) {
      ctx.activity?.set?.({
        targets: [res.snapshotId || resolvedId],
        backupId: res.preRestoreSnapshotId,
      });
    }
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (!res.dryRun) {
      ctx.activity?.set?.({ targets: [res.snapshotId], backupId: res.preRestoreSnapshotId || res.snapshotId });
    }
    if (jsonMode) {
      console.log(
        JSON.stringify(
          { schemaVersion: JSON_SCHEMA_VERSION, ...res, skipped: Array.isArray(res.skipped) ? res.skipped : [] },
          null,
          2
        )
      );
      return;
    }
    if (res.dryRun) {
      if (!quiet) {
        const changedCount = res.restored.filter((item) => item.action !== 'unchanged').length;
        const unchangedCount = res.restored.length - changedCount;
        const detail = unchangedCount > 0 ? ` (${changedCount} changed, ${unchangedCount} unchanged)` : '';
        console.log(c.cyan(`Dry run — would restore ${res.restored.length} file(s) from snapshot ${res.snapshotId}${detail}:`));
        const links = new Set(res.restored.map((item) => item.detachLink).filter(Boolean));
        for (const link of links) console.log(`  ${c.yellow('[detach link]')} ${asciiVerbatim(cleanSingleLine(link))}`);
        for (const item of res.restored) {
          console.log(`  ${formatDryRunActionTag(item.action)} ${asciiVerbatim(cleanSingleLine(item.path))} (${formatBytes(item.sizeBytes)})`);
        }
      }
      return;
    }
    if (!quiet) {
      console.log(c.green(`Restored ${res.restored.length} file(s) from snapshot ${res.snapshotId}.`));
      if (res.preRestoreSnapshotId) {
        console.log(`  Pre-restore backup: ${c.cyan(res.preRestoreSnapshotId)}`);
      }
    }
    if (res.retentionWarning) {
      console.error(cErr.yellow(`  Warning: restore succeeded, but retention prune reported a problem: ${cleanSingleLine(res.retentionWarning)}`));
    }
    return;
  }

  if (sub === 'delete' || sub === 'rm') {
    if (positional.length > 2) {
      failUsage(ctx, 'Too many arguments for `hm backup delete <id>`.');
      return;
    }
    const id = positional[1];
    if (!id) {
      throwMissingBackupArg(
        'hm backup delete <id> [--yes|-y] [--json]',
        ['hm backup delete <id> --yes', 'hm backup list'],
        'Missing required snapshot <id> for `hm backup delete <id>`.'
      );
    }
    let deleteTargetId = id;
    if (!autoYes) {
      if (jsonMode || !canPromptInteractively(ctx)) {
        const reason = noInputFlag ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
        throw new CliError(`${reason}; re-run with \`hm backup delete ${cleanSingleLine(id)} --yes\` (-y) to confirm.`, {
          exitCode: 2, code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED', hint: `Pass --yes (-y): run 'hm backup delete ${cleanSingleLine(id)} --yes' to confirm.`,
        });
      }
      const refRes = resolveBackupSnapshotRef(id);
      if (!refRes.ok) return reportError(ctx, refRes, 1);
      deleteTargetId = refRes.id;
      const ok = await promptConfirm(`Permanently delete backup snapshot ${cleanSingleLine(deleteTargetId)}? [y/N]: `, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null });
      if (!ok) {
        ctx.activity?.set({ outcome: 'cancelled' });
        if (!quiet) console.log(c.gray('Cancelled.'));
        return;
      }
    }
    const res = deleteBackupSnapshot(deleteTargetId);
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (res.gcSkipped) {
      if (quiet) {
        console.error(
          cErr.yellow(
            `Warning: deleted snapshot ${cleanSingleLine(res.id)}, but blob GC was skipped due to unreadable manifest(s) in store; run \`hm backup verify --repair\`.`
          )
        );
      } else {
        console.log(c.yellow(`Deleted snapshot ${res.id} (blob GC skipped due to unreadable manifest(s) in store; run \`hm backup verify --repair\`).`));
      }
    } else if (!quiet) {
      console.log(
        c.green(
          `Deleted snapshot ${res.id} (reclaimed ${res.removedBlobs} unreferenced blob(s), ${formatBytes(res.freedBytes)}).`
        )
      );
    }
    return;
  }

  if (sub === 'prune') {
    if (positional.length > 1) {
      failUsage(ctx, 'Unexpected positional argument(s) for `hm backup prune`.');
      return;
    }
    const res = pruneBackupStore({ includeManual: flags.has('--include-manual') });
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (!quiet) {
      console.log(
        c.green(
          `Pruned ${res.prunedSnapshots.length} snapshot(s) and ${res.removedBlobs} unreferenced blob(s) ` +
            `(freed ${formatBytes(res.freedBytes)}; ${res.remainingSnapshots} snapshot(s), ${formatBytes(res.totalBlobBytes)} remaining).`
        )
      );
    }
    return;
  }

  if (sub === 'export') {
    if (positional.length > 3) {
      failUsage(ctx, 'Too many arguments for `hm backup export <id> <dir>`. Quote paths containing spaces.');
      return;
    }
    const id = positional[1];
    const destDir = positional[2];
    if (!id || !destDir) {
      throwMissingBackupArg(
        'hm backup export <id> <dir> [--json]',
        ['hm backup export <id> ./backup-export', 'hm backup list'],
        !id
          ? 'Missing required snapshot <id> and destination <dir> for `hm backup export <id> <dir>`.'
          : 'Missing required destination <dir> for `hm backup export <id> <dir>`.'
      );
    }
    const res = exportBackupSnapshot(id, destDir, { redact: flags.has('--redact') });
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    // The plaintext warning goes to stderr in every mode, so `--json` and `--quiet` runs still see it.
    if (res.warning) console.error(cErr.yellow(`Warning: ${cleanSingleLine(res.warning)}`));
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) {
      const kind = res.redacted ? 'redacted' : 'unredacted';
      console.log(
        c.green(
          `Exported ${res.exported.length} ${kind} file(s) from snapshot ${res.snapshotId} to ${asciiVerbatim(cleanSingleLine(res.destDir))}.`
        )
      );
      if (res.skipped.length > 0) {
        console.log(c.gray(`  Skipped ${res.skipped.length} item(s) (symlinks, or files that cannot be redacted safely).`));
      }
    }
    return;
  }

  if (sub === 'import') {
    if (positional.length > 2) {
      failUsage(ctx, 'Too many arguments for `hm backup import <dir>`. Quote paths containing spaces.');
      return;
    }
    const srcDir = positional[1];
    if (!srcDir) {
      throwMissingBackupArg(
        'hm backup import <dir> [--json]',
        ['hm backup import ./backup-export', 'hm backup list'],
        'Missing required export directory <dir> for `hm backup import <dir>`.'
      );
    }
    const res = importBackupSnapshot(srcDir);
    if (!res.ok) {
      reportError(ctx, res, 1);
      return;
    }
    ctx.activity?.set?.({ targets: [res.snapshotId], backupId: res.snapshotId });
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...res }, null, 2));
      return;
    }
    if (!quiet) {
      console.log(c.green(`Imported ${res.imported.length} file(s) as snapshot ${res.snapshotId}. No live file was changed.`));
      if (res.skipped.length > 0) {
        console.log(c.gray(`  Skipped ${res.skipped.length} item(s) (symlinks or protected auth files).`));
      }
      console.log(`  Preview: hm backup diff ${res.snapshotId}`);
      console.log(`  Restore: hm backup restore ${res.snapshotId} --dry-run`);
    }
    return;
  }

  failUsage(ctx, `Unknown backup subcommand "${cleanSingleLine(sub)}".`);
}
