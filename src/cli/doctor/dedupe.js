import fs from 'node:fs';
import path from 'node:path';
import { asciiVerbatim, c, cErr, padRight } from '../../ansi.js';
import { IS_WIN } from '../../platform.js';
import {
  canPromptInteractively,
  isDryRun,
  promptLine,
  promptConfirm,
  cleanSingleLine,
  CliError,
  streamLineVerbatim,
  withCliActivity,
} from '../shared.js';
import { isQuietMode } from '../plain.js';
import { runDedupeRemovalPlan } from '../../updater.js';
import { guardHarnessMutation } from '../pre-mutation.js';

export function getDedupeActiveCopyUnsafeReason(target, activeCopy, toRemove = []) {
  if (!activeCopy || activeCopy.role !== 'ACTIVE') {
    return 'active copy is not a healthy binary';
  }
  if (
    /shim/i.test(activeCopy.source || '') ||
    Boolean(target.shimOnly) ||
    Boolean(target.shimWarning) ||
    target.health === 'shim-only'
  ) {
    const detail = cleanSingleLine(activeCopy.source || target.healthNote || 'shim');
    return `active copy is a shim (${detail})`;
  }
  if (target.health === 'needs-repair' || Boolean(target.needsRepair)) {
    const detail = cleanSingleLine(target.healthNote || 'needs-repair');
    return `active copy needs repair (${detail})`;
  }
  if (target.health && target.health !== 'ok') {
    const note = target.healthNote ? ` — ${cleanSingleLine(target.healthNote)}` : '';
    return `active copy is not a healthy binary (health: ${cleanSingleLine(target.health)}${note})`;
  }
  if (!activeCopy.path || !fs.existsSync(activeCopy.path)) {
    return 'active executable path does not exist on disk';
  }
  if (target.needsLiveProbe === true) {
    return 'active executable health was not verified by a live probe (re-run online without --offline)';
  }
  if (
    target.probeFailed === true ||
    target.probeTimedOut === true ||
    !activeCopy.version ||
    activeCopy.version === 'unknown' ||
    /package\.json/i.test(String(target.versionSource || ''))
  ) {
    return 'active executable version could not be directly probed';
  }
  const norm = (p) => {
    try {
      const rp = fs.realpathSync(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    } catch {
      const rp = path.resolve(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    }
  };
  const keepNorm = norm(activeCopy.path);
  const keepDirNorm = norm(path.dirname(activeCopy.path));
  for (const dup of toRemove) {
    const act = dup?.removeAction;
    if (!act) continue;
    const candidates = [
      dup.path,
      act.path,
      act.targetPath,
      act.packageDir,
      act.prefix,
      ...(Array.isArray(act.paths) ? act.paths : []),
    ].filter((v) => typeof v === 'string' && v.trim());
    for (const cPath of candidates) {
      const cNorm = norm(cPath);
      if (
        cNorm === keepNorm ||
        keepNorm.startsWith(cNorm + path.sep) ||
        (act.prefix && norm(act.prefix) === keepDirNorm) ||
        (act.cmd && activeCopy.removeAction?.label && act.label === activeCopy.removeAction.label)
      ) {
        return `duplicate removal action (${cleanSingleLine(act.label || cPath)}) overlaps the kept installation`;
      }
    }
  }
  return null;
}

function serializeCopy(cp) {
  return {
    index: cp.index,
    role: cp.role,
    source: cp.source,
    version: cp.version,
    path: cp.path,
    sizeBytes: cp.sizeBytes ?? null,
    command: cp.removeAction?.label || null,
  };
}

function buildDedupeCopies(target) {
  return [
    {
      index: 1,
      role: 'ACTIVE',
      source: target.source,
      version: target.installedVersion,
      path: target.activePath,
      sizeBytes: target.sizeBytes,
      removeAction: target.removeAction,
    },
    ...target.duplicates.map((d, i) => ({
      index: i + 2,
      role: 'DUPLICATE',
      source: d.source,
      version: d.version || 'unknown',
      path: d.path,
      sizeBytes: d.sizeBytes,
      removeAction: d.removeAction,
    })),
  ];
}

function selectDedupeTarget(ctx, withDups, { targetId, isJson, dryRun }) {
  if (targetId) {
    const target = withDups.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!target) {
      throw new CliError(
        `No duplicates found for "${cleanSingleLine(targetId)}". Harnesses with duplicates: ${withDups.map((h) => h.id).join(', ')}`,
        { exitCode: 1, code: 'NO_DUPLICATES' }
      );
    }
    return target;
  }
  if (withDups.length === 1) return withDups[0];

  ctx.activity?.skip();
  if (isJson) {
    if (!dryRun) process.exitCode = 2;
    console.log(
      JSON.stringify(
        {
          ok: dryRun,
          dryRun,
          duplicatesFound: true,
          requiresTargetSelection: true,
          harnesses: withDups.map((h) => ({ id: h.id, name: h.name, copies: h.duplicates.length + 1 })),
        },
        null,
        2
      )
    );
    return null;
  }
  console.log(`\n${c.bold(c.cyan('Harnesses with duplicate installations:'))}\n`);
  for (const h of withDups) {
    console.log(`  ${padRight(c.cyan(h.id), 12)} ${h.name} (${h.duplicates.length + 1} copies)`);
  }
  console.log(`\nRun ${c.bold('hm dedupe <id>')} to choose which copy to keep.\n`);
  return null;
}

function renderDedupeDryRun(target, copies, { isJson, quiet }) {
  const defaultRemove = copies.slice(1);
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: true,
          dryRun: true,
          duplicatesFound: true,
          target: target.id,
          name: target.name,
          keep: serializeCopy(copies[0]),
          wouldRemove: defaultRemove.map(serializeCopy),
        },
        null,
        2
      )
    );
    return;
  }
  if (!quiet) {
    console.log(c.bold('Dry-run preview (if keeping [1] Active):'));
    for (const r of defaultRemove) {
      console.log(`  Would run: ${c.cyan(asciiVerbatim(r.removeAction?.label || 'Manual'))}`);
    }
    console.log('');
  }
}

async function executeDedupeRemoval(
  ctx,
  { target, keep, toRemove, autoYes, isJson, quiet, signal, deps, removeInstallAction, printPlan = true }
) {
  if (printPlan && !quiet && !isJson) {
    console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${asciiVerbatim(keep.path)})`);
    for (const r of toRemove) {
      console.log(
        `  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(asciiVerbatim(r.removeAction?.label || 'Manual'))}`
      );
    }
  }
  /** @type {Map<any, string[]>} */
  const itemErrLines = new Map();
  let activeItem = null;
  const onLine = (line, isErr, meta) => {
    if (isJson) {
      if (isErr && activeItem) {
        const list = itemErrLines.get(activeItem) || [];
        if (list.length < 20) list.push(cleanSingleLine(String(line ?? '')));
        itemErrLines.set(activeItem, list);
      }
      return;
    }
    const text = streamLineVerbatim(line, meta);
    if (isErr) {
      console.error(cErr.red(text));
    } else if (!quiet) {
      console.log(text);
    }
  };
  if (!deps || deps.preMutation) {
    const { watchKeptInstall } = await import('../../auto-backup.js');
    const checkKept = watchKeptInstall(keep.path);
    await (deps?.preMutation || guardHarnessMutation)(ctx, 'dedupe', [target.id], { destructive: true });
    // The backup takes time: the copy being kept must still be the same file and survive the removal.
    const stale =
      (await checkKept(toRemove.map((r) => r.removeAction), ctx.signal)) ??
      (autoYes ? getDedupeActiveCopyUnsafeReason(target, keep, toRemove) : null);
    if (stale) {
      throw new CliError(`Aborting deduplication for ${target.name}: ${stale}.`, { exitCode: 1, code: 'UNSAFE_DEDUPE' });
    }
  }
  const planRes = await runDedupeRemovalPlan(toRemove, {
    onLine,
    signal,
    removeAction: removeInstallAction,
    onItemStart: (r) => {
      activeItem = r;
      if (!quiet && !isJson) {
        console.log(c.bold(c.cyan(`\n=== Removing [${r.index}] ${r.source} ===`)));
      }
    },
  });
  const planEntries = Array.isArray(planRes.results) ? planRes.results : [];
  const removedList = planEntries.filter((entry) => entry?.res?.ok).map((entry) => serializeCopy(entry.item));
  const failedList = planEntries
    .filter((entry) => !entry?.res?.ok)
    .map((entry) => ({
      ...serializeCopy(entry.item),
      code: entry?.res?.code ?? null,
      error: cleanSingleLine(
        entry?.res?.error || (itemErrLines.get(entry.item) || []).join(' | ') || 'Removal failed'
      ),
    }));
  if (planRes.cancelled) {
    ctx.activity?.set({ outcome: 'cancelled' });
    if (isJson) {
      console.log(
        JSON.stringify(
          {
            ok: false,
            cancelled: true,
            dryRun: false,
            target: target.id,
            name: target.name,
            kept: serializeCopy(keep),
            removed: removedList,
            failed: failedList,
          },
          null,
          2
        )
      );
    } else if (!quiet) {
      console.log(c.gray('\nCancelled.'));
    }
    process.exitCode = 130;
    return;
  }
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok: Boolean(planRes.ok),
          dryRun: false,
          target: target.id,
          name: target.name,
          kept: serializeCopy(keep),
          removed: removedList,
          failed: failedList,
        },
        null,
        2
      )
    );
  } else if (!quiet) {
    console.log(
      planRes.ok
        ? c.green(`\nDone! ${target.name} is now deduplicated.`)
        : c.yellow('\nFinished with some warnings/errors above.')
    );
  }
  process.exitCode = planRes.ok ? 0 : 1;
}

async function runDedupeCommand(ctx, deps = null) {
  const { flags, positional, signal } = ctx;
  const [{ scanHostHarnesses }, { removeInstallAction, formatBytes }] =
    deps?.scanner && deps?.updater
      ? [deps.scanner, deps.updater]
      : await Promise.all([import('../../scanner.js'), import('../../updater.js')]);
  const { harnesses } = await scanHostHarnesses();
  const withDups = harnesses.filter((h) => h.installed && h.duplicates?.length > 0);
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  const isJson = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const noInputFlag = Boolean(ctx.noInput || flags.has('--no-input'));
  const isInteractive =
    typeof deps?.isInteractive === 'function' ? Boolean(deps.isInteractive(ctx)) : canPromptInteractively(ctx);

  if (withDups.length === 0) {
    ctx.activity?.skip();
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun, duplicatesFound: false, targets: [], removed: [] }, null, 2));
      return;
    }
    if (!quiet) console.log(c.green('No duplicate harness installations detected.'));
    return;
  }

  const target = selectDedupeTarget(ctx, withDups, { targetId: positional[0]?.toLowerCase(), isJson, dryRun });
  if (!target) return;

  const copies = buildDedupeCopies(target);
  const willPromptInteractively = !dryRun && !autoYes && !isJson && isInteractive;
  const promptOut = ctx?.stderr || process.stderr;
  const writePromptLine = (line) => {
    if (quiet) promptOut.write(`${line}\n`);
    else console.log(line);
  };

  if (!isJson && (!quiet || willPromptInteractively)) {
    const pal = quiet ? cErr : c;
    writePromptLine(`\n${pal.bold(pal.cyan(`Deduplicate ${target.name}`))} (${copies.length} installs found)\n`);
    for (const cp of copies) {
      const badge = cp.role === 'ACTIVE' ? pal.green('[ACTIVE]   ') : pal.yellow('[DUPLICATE]');
      const sz = cp.sizeBytes ? ` (${formatBytes(cp.sizeBytes)})` : '';
      writePromptLine(`  ${pal.bold(`[${cp.index}]`)} ${badge} ${pal.bold(cp.source)}  v${cp.version}${sz}`);
      writePromptLine(`      Path:   ${pal.gray(asciiVerbatim(cp.path))}`);
      writePromptLine(`      Remove: ${pal.gray(asciiVerbatim(cp.removeAction?.label || 'Manual removal'))}`);
    }
    writePromptLine('');
  }

  if (dryRun) {
    renderDedupeDryRun(target, copies, { isJson, quiet });
    return;
  }

  const execOpts = { target, autoYes, isJson, quiet, signal, deps, removeInstallAction };
  if (autoYes) {
    const unsafeReason = getDedupeActiveCopyUnsafeReason(target, copies[0], copies.slice(1));
    if (unsafeReason) {
      throw new CliError(`Refusing unattended deduplication for ${target.name} with --yes: ${unsafeReason}.`, {
        exitCode: 1,
        code: 'UNSAFE_DEDUPE',
        hint: `Run 'hm dedupe ${target.id}' interactively to choose which copy to keep.`,
      });
    }
    await executeDedupeRemoval(ctx, { ...execOpts, keep: copies[0], toRemove: copies.slice(1) });
    return;
  }

  if (flags.has('--json') || !isInteractive) {
    throw new CliError(
      `${noInputFlag ? 'Interactive input disabled (`--no-input`).' : 'Non-interactive/CI terminal detected.'} Refusing to run \`hm dedupe\` without confirmation.`,
      {
        exitCode: 2,
        code: noInputFlag ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
      }
    );
  }

  const promptOpts = {
    input: ctx?.stdin || process.stdin,
    output: ctx?.stderr || process.stderr,
    signal,
  };
  const rawChoice = await promptLine(`Which copy do you want to KEEP? [1-${copies.length}, or q to cancel]: `, promptOpts);
  const choice = rawChoice === null ? '' : rawChoice.trim().toLowerCase();
  if (!choice || choice === 'q') {
    ctx.activity?.set({ outcome: 'cancelled' });
    if (!quiet) console.log(c.gray('Cancelled.'));
    return;
  }
  const keepIdx = Number(choice);
  if (!Number.isInteger(keepIdx) || keepIdx < 1 || keepIdx > copies.length) {
    throw new CliError(`Invalid selection: ${cleanSingleLine(choice)}`, {
      exitCode: 1,
      code: 'INVALID_SELECTION',
    });
  }

  const keep = copies[keepIdx - 1];
  const toRemove = copies.filter((_, idx) => idx !== keepIdx - 1);

  const pal = quiet ? cErr : c;
  writePromptLine(`\n  ${pal.green('KEEP:')}   [${keep.index}] ${keep.source} (${asciiVerbatim(keep.path)})`);
  for (const r of toRemove) {
    writePromptLine(
      `  ${pal.red('REMOVE:')} [${r.index}] ${r.source} -> ${pal.cyan(asciiVerbatim(r.removeAction?.label || 'Manual'))}`
    );
  }

  const confirmed = await promptConfirm(`\nProceed with removing ${toRemove.length} copy/copies? [y/N]: `, promptOpts);
  if (!confirmed) {
    ctx.activity?.set({ outcome: 'cancelled' });
    if (!quiet) console.log(c.gray('Cancelled.'));
    return;
  }

  await executeDedupeRemoval(ctx, { ...execOpts, keep, toRemove, printPlan: false });
}

export async function cmdDedupe(ctx, deps = null) {
  const targetId = ctx.positional?.[0]?.toLowerCase();
  return withCliActivity(ctx, { action: 'dedupe', targets: targetId ? [targetId] : [] }, () =>
    runDedupeCommand(ctx, deps)
  );
}
