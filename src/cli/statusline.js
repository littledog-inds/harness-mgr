// `hm statusline` (alias `statuslines`): list, sync, and render harness statuslines (#667).

import { c } from '../ansi.js';
import { CliError, canPromptInteractively, cleanSingleLine, isDryRun, promptConfirm } from './shared.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';
import { allocateColumnWidths, dividerLine, formatTableRow, resolveCliColumns, wrapIndentedText } from './layout.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';

const SYNC_ONLY = ['--preset', '--source', '--targets', '--on-drift', '--dry-run', '-n', '--yes', '-y'];

function usageError(message, hint) {
  return new CliError(message, { exitCode: 2, code: 'INVALID_OPTION', hint });
}

function resolveCwd(ctx) {
  if (!ctx.flags.has('--cwd')) return process.cwd();
  const raw = typeof ctx.cliCwd === 'string' ? ctx.cliCwd.trim() : '';
  const res = raw && !isRemoteOrWslUncPath(raw) ? resolveLocalPathSafe(raw, { rejectProtectedAuth: false }) : null;
  if (!res || !res.ok || !res.path || !res.isDirectory) {
    throw usageError(`Invalid \`--cwd\` path "${cleanSingleLine(raw)}": directory does not exist.`, 'Pass an existing local directory path to `--cwd`.');
  }
  return res.path;
}

async function listStatuslines(ctx) {
  const { flags } = ctx;
  for (const f of [...SYNC_ONLY, '--segments']) {
    if (flags.has(f)) throw usageError(`Option \`${f}\` is only valid with \`hm statusline sync\`${f === '--segments' ? ' or `render`' : ''}.`, `Run \`hm statusline sync ${f}\` or \`hm statusline --help\`.`);
  }
  const cwd = resolveCwd(ctx);
  const [{ scanStatuslines }, model] = await Promise.all([import('../statusline/scan.js'), import('../statusline/model.js')]);
  const statuslines = scanStatuslines({ cwd });
  const canonPath = model.resolveCanonicalStatuslinePath();
  const saved = model.readCanonicalStatuslineFile(canonPath);
  const canonical = saved.ok && saved.exists ? saved.canonical : null;

  if (ctx.jsonMode || flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          statuslines,
          canonical: { path: canonPath, exists: Boolean(saved.exists), valid: saved.ok, ...(canonical ? { segments: canonical.segments, preset: canonical.preset, command: canonical.command } : {}) },
          presets: model.STATUSLINE_PRESETS,
          segments: model.STATUSLINE_SEGMENTS,
        },
        null,
        2
      )
    );
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(
      statuslines.map((s) => [
        s.harness,
        s.scope,
        s.key,
        s.broken ? 'broken' : !s.configured ? 'default' : s.enabled === false ? 'disabled' : 'ok',
        s.segments.join(',') || null,
        s.issue || s.detail || null,
        s.path,
      ])
    );
    return;
  }

  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Harness Statuslines'))}\n`);
  if (statuslines.length === 0) {
    for (const line of wrapIndentedText('No Claude Code, Codex, Gemini CLI, OpenCode, or Hermes configuration found.', cols, { indent: 2, continuationIndent: 2, style: c.gray })) {
      console.log(line);
    }
    console.log('');
    return;
  }
  const widths = allocateColumnWidths(
    cols,
    [
      { key: 'harness', min: 8, max: 12, weight: 0.6 },
      { key: 'scope', min: 6, max: 10, weight: 0.3 },
      { key: 'key', min: 10, max: 26, weight: 0.8 },
      { key: 'status', min: 7, max: 9, weight: 0.3 },
      { key: 'value', min: 12, flex: true, weight: 2 },
    ],
    2,
    1
  );
  console.log(formatTableRow([c.bold('HARNESS'), c.bold('SCOPE'), c.bold('SETTING'), c.bold('STATUS'), c.bold('VALUE')], widths, 2, 1));
  console.log(c.gray(dividerLine(cols)));
  let broken = 0;
  for (const s of statuslines) {
    if (s.broken) broken++;
    const status = s.broken ? c.red('broken') : !s.configured ? c.gray('default') : s.enabled === false ? c.yellow('hidden') : c.green('ok');
    const value = cleanSingleLine(s.issue || s.detail || '—');
    console.log(
      formatTableRow(
        [cleanSingleLine(s.harnessLabel), cleanSingleLine(s.scope), cleanSingleLine(s.key), status, s.broken ? c.red(value) : c.gray(value)],
        widths,
        2,
        1
      )
    );
  }
  const canonLine = canonical
    ? `Canonical: ${canonical.segments.join(', ')}${canonical.preset ? ` (preset ${canonical.preset})` : ''}`
    : `Canonical: not set (default preset ${model.DEFAULT_STATUSLINE_PRESET}: ${model.STATUSLINE_PRESETS[model.DEFAULT_STATUSLINE_PRESET].join(', ')})`;
  console.log(`\n  ${c.bold(`${statuslines.length} statusline setting(s)`)}${broken ? ` (${c.red(`${broken} broken`)})` : ''}. ${c.gray(canonLine)}`);
  console.log(`  ${c.gray('Run `hm statusline sync --dry-run` to preview a cross-harness sync.')}\n`);
}

function renderSyncResult(result, { compact = false } = {}) {
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan(result.dryRun ? 'Statusline Sync (dry-run)' : 'Statusline Sync'))}`);
  console.log(c.gray(dividerLine(cols)));
  if (result.canonical && !compact) {
    const origin = { preset: 'preset', segments: '--segments', source: '--source', saved: 'saved canonical', default: 'default preset' }[result.canonical.origin] || result.canonical.origin;
    console.log(`  ${c.bold('Canonical:')} ${cleanSingleLine(result.canonical.segments.join(', '))} ${c.gray(`(${origin}${result.canonical.preset ? ` ${result.canonical.preset}` : ''})`)}`);
  }
  console.log('');
  const badges = {
    create: c.green('[create]'), created: c.green('[created]'), update: c.cyan('[update]'), updated: c.cyan('[updated]'),
    drift: c.red('[DRIFT]'), overwritten: c.yellow('[overwritten]'), 'kept-local': c.yellow('[kept-local]'),
    unchanged: c.gray('[unchanged]'), skipped: c.gray('[skipped]'), error: c.red('[error]'),
  };
  for (const op of result.operations || []) {
    const action = op.appliedAction || op.status;
    console.log(`  ${badges[action] || c.gray(`[${action}]`)} ${c.bold(cleanSingleLine(op.label))} ${c.gray(cleanSingleLine(op.relPath))}`);
    // After a confirmed prompt the preview already showed the notes; only the outcome is new.
    // Show the reason whenever the outcome is not a plain success, e.g. a target that changed after the preview.
    const notes = compact
      ? [['create', 'update', 'unchanged'].includes(op.status) ? null : op.reason, ...(op.status === 'error' ? [] : op.warnings || [])]
      : [op.reason, ...(op.unsupportedSegments?.length ? [`No native equivalent for: ${op.unsupportedSegments.join(', ')}`] : []), ...(op.warnings || [])];
    for (const note of notes.filter(Boolean)) {
      for (const line of wrapIndentedText(cleanSingleLine(note), cols, { indent: 6, continuationIndent: 6, style: c.gray })) console.log(line);
    }
    if (result.dryRun && op.diff && Array.isArray(op.diff.unifiedLines) && !op.diff.identical) {
      for (const dl of op.diff.unifiedLines.slice(2, 40)) {
        const safe = cleanSingleLine(dl);
        console.log(`      ${dl.startsWith('+') ? c.green(safe) : dl.startsWith('-') ? c.red(safe) : dl.startsWith('@@') ? c.cyan(safe) : c.gray(safe)}`);
      }
    }
  }
  for (const w of result.warnings || []) console.log(`  ${c.yellow('[WARN]')} ${cleanSingleLine(w)}`);
  if (result.backup?.snapshotId) console.log(`\n  ${c.gray(`Backup snapshot: ${cleanSingleLine(result.backup.snapshotId)} (${result.backup.backedUpCount} file(s))`)}`);
  if (result.canonicalSaved) console.log(`  ${c.gray(`Canonical saved: ${cleanSingleLine(result.canonicalSaved)}`)}`);
  console.log(result.dryRun ? `\n  ${c.gray('Dry-run only: no files were changed.')}\n` : '');
}

async function syncCmd(ctx) {
  const { flags, positional } = ctx;
  if (positional.length > 1) {
    throw usageError(`Unexpected argument "${cleanSingleLine(positional[1])}" for \`hm statusline sync\`.`, 'Use `--targets <list>` to select harnesses.');
  }
  if (flags.has('--plain')) {
    throw new CliError('Conflicting option `--plain` cannot be used with `hm statusline sync`.', { exitCode: 2, code: 'CONFLICTING_OPTIONS', hint: 'Use `--json` for machine-readable sync results.' });
  }
  if (flags.has('--cwd')) throw usageError('Option `--cwd` is not valid with `hm statusline sync`: sync writes global harness settings.', 'Run `hm statusline sync` without `--cwd`.');
  const jsonMode = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInput = Boolean(ctx.noInput || flags.has('--no-input') || flags.has('--ci'));
  const { resolveStatuslineSyncOptions, syncStatuslines } = await import('../statusline/sync.js');
  const opts = {
    preset: ctx.cliPreset || null,
    segments: ctx.cliSegments || null,
    sourcePath: ctx.cliSource || null,
    targets: ctx.cliTargets ?? null,
    onDrift: ctx.cliOnDrift || null,
    signal: ctx.signal || null,
    diffWidth: resolveCliColumns(),
  };

  if (!dryRun && !autoYes) {
    const { error } = resolveStatuslineSyncOptions(opts);
    if (error) throw usageError(cleanSingleLine(error), 'Run `hm statusline sync --help` for valid options.');
    const interactive = !jsonMode && !noInput && canPromptInteractively(ctx);
    if (!interactive) {
      const reason = noInput ? 'Interactive input disabled (`--no-input`)' : jsonMode ? 'Cannot prompt in --json mode' : 'Non-interactive terminal detected';
      throw new CliError(`${reason}; re-run with \`--yes\` (-y) to confirm or \`--dry-run\` (-n) to preview.`, {
        exitCode: 2,
        code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
      });
    }
    const preview = await syncStatuslines({ ...opts, dryRun: true });
    if (!quiet && preview.canonical) renderSyncResult(preview);
    if (!preview.ok && preview.code !== 'SYNC_ERRORS') return finish(preview, jsonMode);
    const drifted = (preview.operations || []).filter((o) => o.status === 'drift');
    if (drifted.length > 0 && !opts.onDrift) {
      // Fail closed before asking: a "yes" must never be followed by a DRIFT_CONFLICT.
      const errored = (preview.operations || []).filter((o) => o.status === 'error').length;
      const also = errored ? ` ${errored} other target(s) also have errors.` : '';
      throw new CliError(`${drifted.length} target(s) have a statusline that hm did not write: ${drifted.map((o) => cleanSingleLine(o.label)).join(', ')}. Nothing was changed.${also}`, {
        exitCode: 1,
        code: 'DRIFT_CONFLICT',
        hint: 'Re-run with `--on-drift overwrite` to replace them, or `--on-drift keep-local` to skip them.',
      });
    }
    const pending = (preview.operations || []).filter((o) => ['create', 'update', 'drift'].includes(o.status));
    if (pending.length === 0) {
      if (!quiet) console.log(`  ${c.gray('Nothing to sync.')}\n`);
      return finish(preview, jsonMode, true);
    }
    const ok = await promptConfirm(`Write the statusline to ${pending.length} harness config(s)? [y/N] `, {
      input: ctx?.stdin || process.stdin,
      output: ctx?.stderr || process.stderr,
      signal: ctx?.signal || null,
    });
    if (!ok) {
      if (!quiet) console.log(`  ${c.gray('Cancelled: no files were changed.')}\n`);
      return;
    }
  }
  const result = await syncStatuslines({ ...opts, dryRun });
  if (jsonMode) {
    console.log(JSON.stringify(result, null, 2));
  } else if (!quiet && result.canonical) {
    renderSyncResult(result, { compact: !dryRun && !autoYes });
  }
  return finish(result, jsonMode, true);
}

function finish(result, jsonMode, alreadyPrinted = false) {
  if (result.ok) return;
  if (jsonMode) {
    if (!alreadyPrinted) console.log(JSON.stringify(result, null, 2));
    process.exitCode = Number.isInteger(result.exitCode) ? result.exitCode : 1;
    return;
  }
  const hint =
    result.code === 'DRIFT_CONFLICT'
      ? 'Re-run with `--on-drift overwrite` to replace them, or `--on-drift keep-local` to skip them.'
      : result.code === 'SOURCE_NOT_FOUND' || result.code === 'SOURCE_INVALID'
        ? 'Fix the canonical file, or pass `--preset <minimal|standard|full>`.'
        : null;
  throw new CliError(result.error || 'Statusline sync failed.', {
    exitCode: Number.isInteger(result.exitCode) ? result.exitCode : 1,
    code: result.code || 'SYNC_FAILED',
    hint,
  });
}

async function renderCmd(ctx) {
  const { flags, positional } = ctx;
  if (positional.length > 1) throw usageError(`Unexpected argument "${cleanSingleLine(positional[1])}" for \`hm statusline render\`.`, 'Use `--segments <list>`.');
  for (const f of [...SYNC_ONLY, '--json', '--plain', '--cwd']) {
    if (flags.has(f)) throw usageError(`Option \`${f}\` is not valid with \`hm statusline render\`.`, 'Run `hm statusline render --segments model,context,git-branch,cwd`.');
  }
  const { renderStatuslineFromStdin } = await import('../statusline/render.js');
  const res = await renderStatuslineFromStdin({ segments: ctx.cliSegments || null, stdin: ctx?.stdin || process.stdin });
  if (res.ok === false) {
    throw usageError(`Unknown statusline segment(s): ${res.unknown.map((u) => cleanSingleLine(u)).join(', ') || '(none)'}.`, 'Valid segments: model, context, git-branch, cwd, tokens, cost.');
  }
  process.stdout.write(`${res.line}\n`);
}

/**
 * `hm statusline [sync|render]`.
 */
export async function cmdStatusline(ctx) {
  const sub = typeof ctx.positional?.[0] === 'string' ? ctx.positional[0].toLowerCase() : null;
  if (sub === 'sync') return syncCmd(ctx);
  if (sub === 'render') return renderCmd(ctx);
  if (sub) {
    throw usageError(`Unknown \`hm statusline\` subcommand "${cleanSingleLine(ctx.positional[0])}".`, 'Use `hm statusline`, `hm statusline sync`, or `hm statusline render`.');
  }
  return listStatuslines(ctx);
}
