import path from 'node:path';
import { c, padRight, cErr } from '../ansi.js';
import {
  ACTIVITY_ACTIONS,
  activityLogFingerprint,
  clearActivityLog,
  getActivityLogPath,
  isActivityLogEnabled,
  pinActivityLog,
  readActivityLog,
  selectActivityEntries,
} from '../activity-log.js';
import { pad2 } from '../backup-time.js';
import { canPromptInteractively, promptConfirm, cleanSingleLine, findCommandSpec, CliError, validateLimitValue, writePagedOutput } from './shared.js';
import { isQuietMode } from './plain.js';
import { warnDeprecated } from './safety.js';
import { guardPreMutation, preBackupBlockedError } from './pre-mutation.js';

const DEFAULT_LOG_LIMIT = 20;

function formatLocalTimestamp(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return cleanSingleLine(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function formatDuration(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return '—';
  if (ms < 1000) return `${ms}ms`;
  if (ms < 60_000) return `${(ms / 1000).toFixed(1)}s`;
  const totalSec = Math.round(ms / 1000);
  return `${Math.floor(totalSec / 60)}m${pad2(totalSec % 60)}s`;
}

function colorOutcome(outcome) {
  const label = padRight(outcome, 9);
  if (outcome === 'ok') return c.green(label);
  if (outcome === 'failed') return c.red(label);
  if (outcome === 'cancelled' || outcome === 'warn') return c.yellow(label);
  return c.cyan(label);
}

/**
 * Back up the log pinned to the inode that `fingerprint` names (#644): the backup reads only that
 * file, never a link or a file swapped in since the check. A pin that fails is a failed backup.
 * @param {any} ctx
 * @param {string} fingerprint
 * @returns {Promise<string | null>}
 */
async function backupActivityLog(ctx, fingerprint) {
  const logPath = path.resolve(getActivityLogPath());
  const fileId = pinActivityLog(fingerprint);
  if (fileId) return guardPreMutation(ctx, 'log-clear', [logPath], { destructive: true, expectedFileIds: { [logPath]: fileId } });
  const error = 'the activity log changed or cannot be opened safely';
  if (!(ctx.flags.has('--force') || ctx.flags.has('-f'))) throw preBackupBlockedError('log-clear', error);
  console.error(cErr.yellow(`Warning: pre-log-clear backup failed: ${error}`));
  return null;
}

/**
 * @feature config-writes
 * @boundary Implements hm log: prints the re-sanitized activity log (text or JSON) and deletes activity.jsonl only for `clear` / legacy `--clear` after an interactive confirmation or an explicit --yes, and after a pre-mutation backup (or --force).
 */
export async function cmdLog(ctx) {
  const { flags, positional } = ctx;
  const spec = findCommandSpec('log');
  const isJson = flags.has('--json');
  const usageOpts = { exitCode: 2, usage: spec.usage, examples: spec.examples.slice(0, 2), hint: "Run 'hm log --help' for details." };
  const isClearSub = positional.length > 0 && String(positional[0] || '').toLowerCase() === 'clear';

  if (positional.length > 0 && !isClearSub) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[0])}" for \`hm log\`.`, {
      ...usageOpts,
      code: 'INVALID_ARG',
      hint: "Use 'hm log' to view entries or 'hm log clear' to delete the activity log.",
    });
  }
  if (isClearSub && flags.has('--clear')) {
    throw new CliError('Conflicting options: `hm log clear` cannot be combined with `--clear`.', {
      ...usageOpts,
      code: 'CONFLICTING_OPTIONS',
      hint: "Use 'hm log clear' without also passing '--clear'.",
    });
  }

  if (isClearSub || flags.has('--clear')) {
    if (flags.has('--clear')) {
      warnDeprecated(flags, `${cErr.yellow('Warning:')} \`hm log --clear\` is deprecated; use \`hm log clear\` instead.`, ctx.cliFormat);
    }
    if (flags.has('--limit') || flags.has('--action')) {
      throw new CliError('Clearing the activity log cannot be combined with `--limit` or `--action`.', {
        ...usageOpts,
        code: 'CONFLICTING_OPTIONS',
      });
    }
    const autoYes = flags.has('--yes') || flags.has('-y');
    if (!autoYes) {
      const noInput = Boolean(ctx.noInput || flags.has('--no-input'));
      if (isJson || noInput || !canPromptInteractively(ctx)) {
        throw new CliError('Refusing to run `hm log clear` non-interactively without confirmation.', {
          exitCode: 2,
          code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
          hint: "Pass --yes (-y) to confirm non-interactively (e.g. 'hm log clear --yes').",
        });
      }
      const confirmed = await promptConfirm('Permanently delete the activity log? [y/N]: ', {
        input: ctx?.stdin || process.stdin,
        output: ctx?.stderr || process.stderr,
        signal: ctx?.signal || null,
      });
      if (!confirmed) {
        if (!isQuietMode(ctx)) console.log(c.gray('Cancelled.'));
        return;
      }
    }
    // Clearing deletes history: back the log up first. A failed backup stops here unless --force (#644).
    // Only a log that hm itself would read is backed up, pinned to the inode checked here. A symlink
    // or a hard link is removed as a directory entry, so the content it points at is not lost.
    const before = activityLogFingerprint();
    if (before?.startsWith('other:')) {
      throw new CliError('Refusing to clear the activity log: its path is not a regular file or a link.', { exitCode: 1, code: 'ACTIVITY_LOG_CLEAR_FAILED' });
    }
    // Another user's file is never read, so nothing backs it up: deleting it needs --force.
    if (before?.startsWith('foreign:') && !(flags.has('--force') || flags.has('-f'))) {
      throw new CliError('Refusing to clear the activity log: it is owned by another user and cannot be backed up.', {
        exitCode: 1, code: 'ACTIVITY_LOG_CLEAR_FAILED', hint: 'Pass --force to delete it without a backup.',
      });
    }
    const backupId = before?.startsWith('file:') ? await backupActivityLog(ctx, before) : null;
    ctx.signal?.throwIfAborted();
    const res = clearActivityLog({ expectedFingerprint: before });
    if (!res.ok) {
      throw new CliError(`Failed to clear the activity log: ${cleanSingleLine(res.error || 'unknown error')}`, {
        exitCode: 1,
        code: 'ACTIVITY_LOG_CLEAR_FAILED',
        details: { path: cleanSingleLine(res.path) },
      });
    }
    if (isJson) {
      console.log(JSON.stringify({ ok: true, cleared: res.removed, path: res.path, backupId }, null, 2));
      return;
    }
    if (!isQuietMode(ctx)) {
      console.log(res.removed ? c.green('Activity log cleared.') : c.gray('Activity log is already empty.'));
    }
    return;
  }

  let action = null;
  if (flags.has('--action')) {
    action = String(ctx.cliAction || '').trim().toLowerCase();
    if (!ACTIVITY_ACTIONS.includes(action)) {
      throw new CliError(`Unknown action type "${cleanSingleLine(ctx.cliAction || '')}" for \`--action\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Valid types: ${ACTIVITY_ACTIONS.join(', ')}.`,
      });
    }
  }

  let limit = DEFAULT_LOG_LIMIT;
  if (ctx.cliLimitOverride !== null && ctx.cliLimitOverride !== undefined) {
    const limRes = validateLimitValue(ctx.cliLimitOverride, 'hm log');
    if (!limRes.ok) throw limRes.error;
    limit = limRes.limit;
  }

  const read = readActivityLog();
  if (!read.ok) {
    throw new CliError(
      read.reason === 'unsafe-target'
        ? 'Refusing to read the activity log: the file is a symbolic link or not a regular file owned by you.'
        : 'Failed to read the activity log.',
      {
        exitCode: 1,
        code: read.reason === 'unsafe-target' ? 'ACTIVITY_LOG_UNSAFE' : 'ACTIVITY_LOG_READ_FAILED',
        hint: "Inspect the file, or run 'hm log --clear --yes' to remove it.",
        details: { path: cleanSingleLine(read.path) },
      }
    );
  }

  const enabled = isActivityLogEnabled();
  const matching = selectActivityEntries(read.entries, { action });
  const entries = selectActivityEntries(read.entries, { action, limit });

  if (isJson) {
    console.log(
      JSON.stringify(
        { path: read.path, enabled, total: read.entries.length, matched: matching.length, count: entries.length, entries },
        null,
        2
      )
    );
    return;
  }

  const lines = ['', c.bold(c.cyan('Activity Log')), ''];
  if (entries.length === 0) {
    lines.push(
      `  ${c.gray(action ? `No "${action}" activity recorded yet.` : 'No activity recorded yet.')}`
    );
  } else {
    for (const e of entries) {
      const targets = e.targets.length > 0 ? `${c.bold(cleanSingleLine(e.targets.join(', ')))}  ` : '';
      const backupPart = e.backupId ? `  ${c.gray(`backup:${cleanSingleLine(e.backupId)}`)}` : '';
      lines.push(
        `  ${c.gray(formatLocalTimestamp(e.timestamp))}  ${padRight(e.source, 3)}  ${c.cyan(padRight(e.action, 11))} ${colorOutcome(e.outcome)} ${padRight(formatDuration(e.durationMs), 7)} ${targets}${cleanSingleLine(e.summary)}${backupPart}`
      );
      if (e.error) lines.push(`      ${c.red(`error: ${cleanSingleLine(e.error)}`)}`);
    }
  }
  lines.push('');
  if (matching.length > entries.length) {
    lines.push(c.gray(`  Showing ${entries.length} of ${matching.length} entries (newest first). Pass --limit all to see every entry.`));
  } else if (entries.length > 0) {
    lines.push(c.gray(`  ${entries.length} ${entries.length === 1 ? 'entry' : 'entries'} (newest first).`));
  }
  lines.push(c.gray(`  File: ${cleanSingleLine(read.path)}`));
  if (!enabled) {
    lines.push(c.yellow('  Activity logging is OFF (`hm config activity-log on` to record new activity).'));
  }
  lines.push('');
  await writePagedOutput(`${lines.join('\n')}\n`, ctx);
}
