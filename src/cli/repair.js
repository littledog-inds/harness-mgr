import { asciiVerbatim, c, cErr } from '../ansi.js';
import { loadConfigReadOnly } from '../config.js';
import { getPlatformLabel } from '../platform.js';
import {
  canPromptInteractively,
  promptConfirm,
  isDryRun,
  cleanSingleLine,
  CliError,
  streamLineVerbatim,
  withCliActivity,
  throwMissingArgumentError,
  findCommandSpec,
} from './shared.js';
import { isQuietMode } from './plain.js';
import { guardHarnessMutation } from './pre-mutation.js';

export async function cmdRepair(ctx, preScanned = null, fixAll = false, deps = null) {
  return withCliActivity(ctx, { action: 'repair' }, () => runRepairCommand(ctx, preScanned, fixAll, deps));
}

async function runRepairCommand(ctx, preScanned, fixAll, deps) {
  const { flags, positional } = ctx;
  const dryRun = isDryRun(ctx);
  // Explicit `<id>` or `--all` is required in v3.0.0 (#525).
  if (!fixAll && !flags.has('--all') && !positional[0]) {
    throwMissingArgumentError(findCommandSpec('repair'), 'Missing required target: pass a harness <id> or `--all` (e.g. `hm repair <id>` or `hm repair --all`).');
  }
  const [{ scanHostHarnesses }, { repairHostHarness: defaultRepair }] = await Promise.all([
    import('../scanner.js'),
    import('../updater.js'),
  ]);
  const repairHostHarness = deps?.repairHostHarness || defaultRepair;
  const harnesses = preScanned || (await scanHostHarnesses({
    signal: ctx.signal, discoveryRoots: ctx.discoveryRoots,
    ...(dryRun ? { skipCacheWrite: true, config: loadConfigReadOnly() } : {}),
  })).harnesses;
  const installed = harnesses.filter((h) => h.installed);
  const targetId = fixAll ? null : positional[0]?.toLowerCase();
  const isJson = flags.has('--json');
  const quiet = isQuietMode(ctx);

  const onLine = (line, isErr, meta) => {
    if (isJson) return;
    const text = streamLineVerbatim(line, meta);
    if (isErr) {
      console.error(cErr.red(text));
    } else if (!quiet) {
      console.log(text);
    }
  };

  let targets = [];
  const batch = fixAll || flags.has('--all') || !targetId;
  if (batch) {
    targets = installed.filter((h) => h.health === 'needs-repair' && h.repairAction?.cmd);
    if (targets.length === 0) {
      ctx.activity?.skip();
      if (isJson) {
        console.log(JSON.stringify({ ok: true, repaired: [], message: 'No broken harnesses currently need repair.' }, null, 2));
      } else if (!quiet) {
        console.log(c.green('No broken harnesses currently need repair.'));
      }
      return;
    }
  } else {
    const found = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!found) {
      throw new CliError(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`, {
        exitCode: 1,
        code: 'NOT_INSTALLED',
        hint: "Run 'hm status' to see installed harnesses.",
        details: { repaired: [] },
      });
    }
    if (!found.repairAction?.cmd) {
      throw new CliError(`${cleanSingleLine(found.name)} has no automated repair command configured.`, {
        exitCode: 1,
        code: 'NO_REPAIR_ACTION',
        details: { repaired: [] },
      });
    }
    targets = [found];
  }

  if (dryRun) {
    const planned = targets.map((h) => ({ id: h.id, name: h.name, command: h.repairAction.label || h.repairAction.cmd }));
    if (isJson) {
      console.log(JSON.stringify({ ok: true, dryRun: true, planned, repaired: [] }, null, 2));
    } else if (!quiet) {
      console.log(c.bold('Dry-run preview (nothing will be repaired):'));
      for (const p of planned) {
        console.log(`  Would repair ${cleanSingleLine(p.name)}: ${c.cyan(asciiVerbatim(cleanSingleLine(p.command)))}`);
      }
    }
    return;
  }

  const confirmations = new Map();
  const skipped = [];
  let needsPrompt = false;
  for (const h of targets) {
    const action = h.repairAction;
    if (!action.localNpmRepair) continue;
    const interactive = !isJson && !ctx.noInput && !flags.has('--no-input') && !flags.has('--ci') &&
      (deps?.canPromptInteractively || canPromptInteractively)(ctx);
    if (!interactive) needsPrompt = true;
    const reviewed = action.localNpmRepair;
    const ask = deps?.promptConfirm || promptConfirm;
    const ok = interactive && await ask(`Run ${cleanSingleLine(action.label)} and check --version? [y/N] `, {
      input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal: ctx.signal,
    });
    if (!ok && (batch || !interactive)) {
      const reason = 'Confirm npm postinstall individually with hm repair ' + h.id;
      skipped.push({ id: h.id, reason });
      if (batch && !isJson && !quiet) console.log('Skipped ' + cleanSingleLine(h.name) + '. ' + reason);
      continue;
    }
    if (!ok) {
      ctx.activity?.skip();
      if (!quiet) console.log('Cancelled.');
      return;
    }
    confirmations.set(h, reviewed);
  }
  targets = targets.filter(h => !h.repairAction.localNpmRepair || confirmations.has(h));
  if (!targets.length) {
    ctx.activity?.skip();
    if (needsPrompt) {
      throw new CliError('Local npm postinstall needs interactive confirmation. Use --dry-run to preview.', {
        exitCode: 2, code: 'CONFIRMATION_REQUIRED', details: { repaired: [], skipped },
      });
    }
    return;
  }
  ctx.activity?.set({ targets: targets.map((h) => h.id) });
  let allOk = true;
  const repaired = [];
  // One snapshot for the whole batch, so `--all` spends one retention slot, not one per harness.
  await (deps?.preMutation || guardHarnessMutation)(ctx, 'repair', targets.map((h) => h.id));
  for (const h of targets) {
    const res = await repairHostHarness(h, onLine, {
      runDoctorAfter: true,
      ...(confirmations.has(h) ? { confirmedLocalNpmRepair: confirmations.get(h), signal: ctx.signal } : {}),
    });
    if (!res.ok) allOk = false;
    repaired.push({
      id: h.id,
      name: h.name,
      ok: Boolean(res.ok),
      code: res.code ?? null,
      ...(res.error ? { error: res.error } : {}),
    });
  }
  if (isJson) {
    console.log(JSON.stringify({ ok: allOk, repaired, ...(skipped.length ? { skipped } : {}) }, null, 2));
  }
  process.exitCode = allOk ? 0 : 1;
}
