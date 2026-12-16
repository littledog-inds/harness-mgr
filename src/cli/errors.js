// `hm errors` (#675): list recorded errors with live GitHub issue status, file new ones in one batch, dismiss, clear.
import { c, cErr, padRight } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { isOfflineMode } from '../net.js';
import { checkGhCliAvailabilityAsync, GITHUB_REPO } from '../bug-report.js';
import {
  clearErrorJournal,
  countUnfiledErrors,
  describeIssueStatus,
  findErrorEntries,
  isErrorJournalEnabled,
  patchErrorEntries,
  readErrorJournal,
} from '../error-journal.js';
import { buildErrorIssueDraft, isOfflineError, refreshErrorStatuses, uploadErrorBatch } from '../error-upload.js';
import { canPromptInteractively, promptConfirm, cleanSingleLine, findCommandSpec, CliError, writePagedOutput } from './shared.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isQuietMode } from './plain.js';

const ACTIONS = ['list', 'upload', 'import', 'dismiss', 'clear'];
const UPLOAD_ONLY_FLAGS = ['--select', '--dismiss-offline', '--dry-run', '-n'];
const IMPORT_ONLY_FLAGS = ['--upload', '--merge'];

function pad2(n) {
  return String(n).padStart(2, '0');
}

function formatLocal(iso) {
  const d = new Date(iso);
  if (!Number.isFinite(d.getTime())) return cleanSingleLine(iso);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function colorStatus(status) {
  const label = padRight(status, 20);
  if (status === 'not uploaded') return c.yellow(label);
  if (status === 'open' || status === 'uploaded') return c.cyan(label);
  if (status === 'in progress') return c.magenta(label);
  if (status.startsWith('fixed') || status === 'closed') return c.green(label);
  return c.gray(label);
}

function journalOpts(deps) {
  return deps.configDir ? { configDir: deps.configDir } : {};
}

function readOrThrow(deps) {
  const read = readErrorJournal(journalOpts(deps));
  if (read.ok) return read;
  throw new CliError(
    read.reason === 'unsafe-target'
      ? 'Refusing to read the error journal: the file is a symbolic link, a hard link, or not a regular file owned by you.'
      : 'Failed to read the error journal.',
    {
      exitCode: 1,
      code: read.reason === 'unsafe-target' ? 'ERROR_JOURNAL_UNSAFE' : 'ERROR_JOURNAL_READ_FAILED',
      hint: "Inspect the file, or run 'hm errors clear --yes' to remove it.",
      details: { path: cleanSingleLine(read.path) },
    }
  );
}

async function confirmOrThrow(ctx, question, commandText) {
  const { flags } = ctx;
  if (flags.has('--yes') || flags.has('-y')) return true;
  const noInput = Boolean(ctx.noInput || flags.has('--no-input'));
  if (flags.has('--json') || noInput || !canPromptInteractively(ctx)) {
    throw new CliError(`Refusing to run \`${commandText}\` non-interactively without confirmation.`, {
      exitCode: 2,
      code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: `Pass --yes (-y) to confirm non-interactively (e.g. '${commandText} --yes').`,
    });
  }
  return promptConfirm(question, { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null });
}

function toJsonEntry(e) {
  return { ...e, status: describeIssueStatus(e) };
}

function entryLine(e) {
  const status = describeIssueStatus(e);
  const issue = e.issueNumber ? c.bold(`#${e.issueNumber}`) : '    ';
  const cmd = e.subcommand ? c.gray(`hm ${e.subcommand}  `) : '';
  return `  ${c.bold(e.id)}  ${padRight(`${e.count}x`, 5)} ${c.gray(formatLocal(e.lastSeen))}  ${colorStatus(status)} ${padRight(issue, 6)} ${cmd}${cleanSingleLine(e.code)}: ${cleanSingleLine(e.message)}`;
}

/**
 * Resolve id arguments to journal records; every id must match exactly one record.
 *
 * @param {import('../types.js').ErrorJournalEntry[]} entries
 * @param {string[]} ids
 * @param {string} commandText
 * @returns {import('../types.js').ErrorJournalEntry[]}
 */
function resolveIds(entries, ids, commandText) {
  const out = [];
  for (const raw of ids) {
    const matches = findErrorEntries(entries, raw);
    if (matches.length !== 1) {
      throw new CliError(
        matches.length === 0
          ? `No recorded error matches "${cleanSingleLine(raw)}".`
          : `Error id "${cleanSingleLine(raw)}" is ambiguous (${matches.length} matches).`,
        {
          exitCode: 2,
          code: matches.length === 0 ? 'ERROR_NOT_FOUND' : 'AMBIGUOUS_ID',
          hint: `Run 'hm errors --all' to see the ids, then '${commandText} <id>'.`,
        }
      );
    }
    if (!out.includes(matches[0])) out.push(matches[0]);
  }
  return out;
}

async function runList(ctx, deps) {
  const { flags } = ctx;
  const isJson = flags.has('--json');
  const read = readOrThrow(deps);
  let entries = read.entries;
  const refresh = await refreshErrorStatuses(entries, {
    force: flags.has('--refresh'),
    now: deps.now,
    configDir: deps.configDir,
    runGh: deps.runGh,
    env: deps.env,
    signal: ctx.signal || null,
  });
  entries = refresh.entries;
  const shown = flags.has('--all') ? entries : entries.filter((e) => e.state !== 'dismissed');
  const enabled = isErrorJournalEnabled(journalOpts(deps));
  const unfiled = countUnfiledErrors(entries);
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          path: read.path,
          enabled,
          total: entries.length,
          shown: shown.length,
          unfiled,
          refresh: { checked: refresh.checked, failed: refresh.failed, offline: refresh.offline, ghMissing: refresh.ghMissing },
          entries: shown.map(toJsonEntry),
        },
        null,
        2
      )
    );
    return;
  }
  const lines = ['', c.bold(c.cyan('Recorded Errors')), ''];
  if (shown.length === 0) {
    lines.push(`  ${c.gray(entries.length ? 'No errors to show (pass --all to include dismissed ones).' : 'No errors recorded.')}`);
  } else {
    for (const e of shown) {
      lines.push(entryLine(e));
      if (e.issueUrl) lines.push(`        ${c.gray(e.issueUrl)}`);
    }
  }
  lines.push('');
  if (unfiled > 0) {
    lines.push(c.yellow(`  ${unfiled} ${unfiled === 1 ? 'error is' : 'errors are'} not filed yet. Run 'hm errors upload' to file ${unfiled === 1 ? 'it' : 'them'} as GitHub issues.`));
  }
  if (refresh.offline) lines.push(c.gray('  Offline mode: showing the last known GitHub status.'));
  else if (refresh.ghMissing) lines.push(c.gray('  gh CLI not found: showing the last known GitHub status.'));
  else if (refresh.failed > 0) lines.push(c.yellow(`  Could not refresh ${refresh.failed} issue status(es); showing the last known status.`));
  lines.push(c.gray(`  File: ${cleanSingleLine(read.path)}`));
  if (!enabled) lines.push(c.yellow('  Error recording is OFF (`hm config error-journal on` to record new errors).'));
  lines.push('');
  await writePagedOutput(`${lines.join('\n')}\n`, ctx);
}

function printUploadPreview(candidates) {
  console.log('');
  console.log(c.bold(`Redacted preview (${candidates.length} new ${candidates.length === 1 ? 'issue' : 'issues'} for ${GITHUB_REPO}):`));
  for (const e of candidates) console.log(`  ${c.bold(e.id)}  ${padRight(`${e.count}x`, 5)} ${cleanSingleLine(buildErrorIssueDraft(e).title)}`);
  console.log('');
}

function commitDismissedOffline(dismissed, deps, log) {
  if (dismissed.length === 0) return;
  const patch = typeof deps.patchErrorEntries === 'function' ? deps.patchErrorEntries : patchErrorEntries;
  const res = patch(Object.fromEntries(dismissed.map((e) => [e.fingerprint, { state: 'dismissed' }])), journalOpts(deps));
  if (!res?.ok) {
    throw new CliError('Failed to update the error journal.', { exitCode: 1, code: 'ERROR_JOURNAL_WRITE_FAILED', details: { reason: res?.reason || null } });
  }
  for (const e of dismissed) log(c.gray(`  ${e.id}: network/offline error dismissed.`));
}

async function runUpload(ctx, deps, ids) {
  const { flags } = ctx;
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);
  const dryRun = flags.has('--dry-run') || flags.has('-n');
  const select = flags.has('--select');
  if (select && (isJson || flags.has('--yes') || flags.has('-y'))) {
    throw new CliError('Option `--select` asks about each error and cannot be combined with `--json` or `--yes`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: "Pass error ids instead: 'hm errors upload <id> <id> --yes'.",
    });
  }
  const read = readOrThrow(deps);
  const pool = ids.length > 0 ? resolveIds(read.entries, ids, 'hm errors upload') : read.entries.filter((e) => e.state === 'new');
  const alreadyFiled = pool.filter((e) => e.state !== 'new');
  let candidates = pool.filter((e) => e.state === 'new');

  const dismissed = flags.has('--dismiss-offline') ? candidates.filter(isOfflineError) : [];
  if (dismissed.length > 0) candidates = candidates.filter((e) => !dismissed.includes(e));

  const log = (msg) => {
    if (!isJson && !quiet) console.log(msg);
  };
  for (const e of alreadyFiled) {
    log(c.gray(`  ${e.id}: already ${e.state === 'dismissed' ? 'dismissed' : `filed${e.issueNumber ? ` as #${e.issueNumber}` : ''}`}; skipped.`));
  }

  if (candidates.length === 0 && dismissed.length === 0) {
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun, results: [], dismissed: [], skipped: alreadyFiled.map((e) => e.id) }, null, 2));
    } else {
      log(c.gray('No new errors to upload.'));
    }
    return;
  }

  if (dryRun) {
    for (const e of dismissed) log(c.gray(`  ${e.id}: network/offline error would be dismissed.`));
    if (candidates.length === 0) {
      if (isJson) {
        console.log(JSON.stringify({ ok: true, dryRun: true, results: [], dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
      } else {
        log(c.gray('No new errors to upload.'));
      }
      return;
    }
    if (!isJson && !quiet) printUploadPreview(candidates);
    const res = await uploadErrorBatch(candidates, { dryRun: true });
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun: true, results: res.results, dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
    } else {
      log(c.cyan(`Dry run: would file ${candidates.length} GitHub ${candidates.length === 1 ? 'issue' : 'issues'}. Nothing was sent.`));
    }
    return;
  }

  const config = deps.config || loadConfigReadOnly();
  if (config.bugReportEnabled === false) {
    throw new CliError('Outbound bug reporting is disabled in configuration (`bugReportEnabled: false`).', {
      exitCode: 1,
      code: 'BUG_REPORT_DISABLED',
      hint: "Run 'hm config bug-report on' to allow filing issues.",
    });
  }
  if (isOfflineMode({ env: deps.env || process.env })) {
    throw new CliError('Cannot upload errors while offline mode is active.', {
      exitCode: 1,
      code: 'OFFLINE',
      hint: "Run without --offline / HM_OFFLINE=1, or use 'hm errors upload --dry-run' to preview.",
    });
  }
  const checkGh = typeof deps.checkGh === 'function' ? deps.checkGh : checkGhCliAvailabilityAsync;
  const gh = await checkGh({ signal: ctx.signal || null });
  if (!gh?.authenticated) {
    throw new CliError(`GitHub CLI is not ready: ${cleanSingleLine(gh?.reason || 'gh unavailable')}.`, {
      exitCode: 1,
      code: 'GH_UNAVAILABLE',
      hint: "Run 'hm install util-gh', then 'gh auth login', and try again.",
    });
  }

  if (!isJson && !quiet && candidates.length > 0) printUploadPreview(candidates);

  if (select) {
    if (!canPromptInteractively(ctx) || ctx.noInput || flags.has('--no-input')) {
      throw new CliError('Option `--select` needs an interactive terminal.', {
        exitCode: 2,
        code: 'INTERACTION_DISABLED',
        hint: "Pass error ids instead: 'hm errors upload <id> <id> --yes'.",
      });
    }
    const prompt = typeof deps.prompt === 'function' ? deps.prompt : promptConfirm;
    const promptOpts = { input: ctx?.stdin || process.stdin, output: ctx?.stderr || process.stderr, signal: ctx?.signal || null };
    if (candidates.length > 0) {
      const picked = [];
      for (const e of candidates) {
        if (await prompt(`File ${e.id} (${cleanSingleLine(e.code)}) as a GitHub issue? [y/N]: `, promptOpts)) {
          picked.push(e);
        }
      }
      candidates = picked;
      if (candidates.length === 0) {
        log(c.gray('Nothing selected.'));
        return;
      }
    } else if (!(await prompt(`Dismiss ${dismissed.length} offline ${dismissed.length === 1 ? 'error' : 'errors'}? [y/N]: `, promptOpts))) {
      log(c.gray('Cancelled.'));
      return;
    }
  } else {
    const question = candidates.length > 0
      ? `File ${candidates.length} GitHub ${candidates.length === 1 ? 'issue' : 'issues'} on ${GITHUB_REPO}? [y/N]: `
      : `Dismiss ${dismissed.length} offline ${dismissed.length === 1 ? 'error' : 'errors'}? [y/N]: `;
    const ok = await confirmOrThrow(ctx, question, 'hm errors upload');
    if (!ok) {
      log(c.gray('Cancelled.'));
      return;
    }
  }

  commitDismissedOffline(dismissed, deps, log);
  if (candidates.length === 0) {
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun: false, results: [], dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
    } else {
      log(c.gray('No new errors to upload.'));
    }
    return;
  }

  const res = await uploadErrorBatch(candidates, {
    configDir: deps.configDir,
    runGh: deps.runGh,
    submit: deps.submit,
    ghCmd: gh.ghCmd || undefined,
    signal: ctx.signal || null,
    now: deps.now,
  });
  const failed = res.results.filter((r) => r.action === 'failed' || r.action === 'created-unsaved' || r.error);
  if (isJson) {
    console.log(JSON.stringify({ ok: failed.length === 0, dryRun: false, results: res.results, dismissed: dismissed.map((e) => e.id), skipped: alreadyFiled.map((e) => e.id) }, null, 2));
  } else {
    for (const r of res.results) {
      if (r.action === 'created') console.log(`  ${c.green('filed')}   ${c.bold(r.id)} -> ${r.issueNumber ? `#${r.issueNumber} ` : ''}${r.issueUrl || ''}`);
      else if (r.action === 'linked') console.log(`  ${c.cyan('linked')}  ${c.bold(r.id)} -> existing #${r.issueNumber} ${r.issueUrl || ''}`);
      else if (r.action === 'created-unsaved') console.error(`  ${cErr.red('unsaved')} ${cErr.bold(r.id)} -> ${r.issueUrl || 'issue'}: filed, but the journal could not be updated; stopped. Run 'hm errors dismiss ${r.id}' after checking the issue.`);
      else if (r.action === 'failed') console.error(`  ${cErr.red('failed')}  ${cErr.bold(r.id)}: ${cleanSingleLine(r.error || 'unknown error')}`);
    }
    const notSent = candidates.length - res.results.length;
    if (notSent > 0) console.error(cErr.yellow(`  ${notSent} not sent; run 'hm errors upload' again to retry.`));
  }
  if (failed.length > 0 || res.results.length < candidates.length) process.exitCode = 1;
}

async function runDismiss(ctx, deps, ids) {
  if (ids.length === 0) {
    const spec = findCommandSpec('errors');
    throw new CliError('Missing required error <id> for `hm errors dismiss`.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      usage: spec.usage,
      hint: "Run 'hm errors' to see the ids.",
    });
  }
  const read = readOrThrow(deps);
  const targets = resolveIds(read.entries, ids, 'hm errors dismiss');
  const res = patchErrorEntries(Object.fromEntries(targets.map((e) => [e.fingerprint, { state: 'dismissed' }])), journalOpts(deps));
  if (!res.ok) {
    throw new CliError('Failed to update the error journal.', { exitCode: 1, code: 'ERROR_JOURNAL_WRITE_FAILED', details: { reason: res.reason || null } });
  }
  if (ctx.flags.has('--json')) {
    console.log(JSON.stringify({ ok: true, dismissed: targets.map((e) => e.id) }, null, 2));
  } else if (!isQuietMode(ctx)) {
    console.log(c.green(`Dismissed ${targets.length} ${targets.length === 1 ? 'error' : 'errors'}: ${targets.map((e) => e.id).join(', ')}`));
  }
}

async function runClear(ctx, deps) {
  const ok = await confirmOrThrow(ctx, 'Permanently delete all recorded errors? [y/N]: ', 'hm errors clear');
  if (!ok) {
    if (!isQuietMode(ctx)) console.log(c.gray('Cancelled.'));
    return;
  }
  const res = clearErrorJournal(journalOpts(deps));
  if (!res.ok) {
    throw new CliError(`Failed to clear the error journal: ${cleanSingleLine(res.error || 'unknown error')}`, {
      exitCode: 1,
      code: 'ERROR_JOURNAL_CLEAR_FAILED',
      details: { path: cleanSingleLine(res.path) },
    });
  }
  if (ctx.flags.has('--json')) console.log(JSON.stringify({ ok: true, cleared: res.removed, path: res.path }, null, 2));
  else if (!isQuietMode(ctx)) console.log(res.removed ? c.green('Recorded errors cleared.') : c.gray('No errors recorded.'));
}

/**
 * @param {any} ctx
 * @param {{ configDir?: string, runGh?: Function, submit?: Function, checkGh?: Function, prompt?: Function, patchErrorEntries?: Function, config?: Record<string, any>, env?: Record<string, string | undefined>, now?: number }} [deps]
 * @feature network
 * @boundary Implements hm errors: reads the redacted error journal, refreshes linked GitHub issue status through gh, files new errors as issues only after confirmation or --yes, and dismisses or clears records on request.
 */
export async function cmdErrors(ctx, deps = {}) {
  const { flags, positional } = ctx;
  const action = String(positional[0] || 'list').toLowerCase();
  const args = positional.slice(1);
  if (!ACTIONS.includes(action)) {
    const spec = findCommandSpec('errors');
    throw new CliError(`Unknown action "${cleanSingleLine(positional[0])}" for \`hm errors\`.`, {
      exitCode: 2,
      code: 'INVALID_ARG',
      usage: spec.usage,
      hint: `Valid actions: ${ACTIONS.join(', ')}.`,
    });
  }
  if (action !== 'upload' && action !== 'import') {
    const bad = UPLOAD_ONLY_FLAGS.find((f) => flags.has(f));
    if (bad) {
      throw new CliError(`Option \`${bad}\` only applies to \`hm errors upload\` or \`hm errors import\`.`, { exitCode: 2, code: 'INVALID_OPTION' });
    }
  }
  if (action !== 'import') {
    const badImport = IMPORT_ONLY_FLAGS.find((f) => flags.has(f));
    if (badImport) {
      throw new CliError(`Option \`${badImport}\` only applies to \`hm errors import\`.`, { exitCode: 2, code: 'INVALID_OPTION' });
    }
  }
  if ((action === 'list' || action === 'clear') && args.length > 0) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(args[0])}" for \`hm errors ${action}\`.`, { exitCode: 2, code: 'INVALID_ARG' });
  }
  if (action !== 'list' && (flags.has('--refresh') || flags.has('--all'))) {
    throw new CliError(`Options \`--refresh\` and \`--all\` only apply to \`hm errors\` (list).`, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  if (action === 'list') return runList(ctx, deps);
  if (action === 'upload') return runUpload(ctx, deps, args);
  if (action === 'import') return (await import('./doctor-bundle.js')).runErrorsImportCli(ctx, deps);
  if (action === 'dismiss') return runDismiss(ctx, deps, args);
  return runClear(ctx, deps);
}
