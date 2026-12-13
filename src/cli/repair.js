import { asciiVerbatim, c, cErr } from '../ansi.js';
import { getPlatformLabel } from '../platform.js';
import {
  isDryRun,
  promptConfirm,
  cleanSingleLine,
  CliError,
  streamLineVerbatim,
  withCliActivity,
  throwMissingArgumentError,
  findCommandSpec,
} from './shared.js';
import { canConfirmBareRepair } from './safety.js';
import { isQuietMode } from './plain.js';
import { guardHarnessMutation } from './pre-mutation.js';

export async function cmdRepair(ctx, preScanned = null, fixAll = false, deps = null) {
  return withCliActivity(ctx, { action: 'repair' }, () => runRepairCommand(ctx, preScanned, fixAll, deps));
}

async function runRepairCommand(ctx, preScanned, fixAll, deps) {
  const { flags, positional } = ctx;
  const dryRun = isDryRun(ctx);
  const autoYes = flags.has('--yes') || flags.has('-y');
  // Neither <id> nor --all: repairing everything needs an interactive confirmation (#522).
  const isBare = !fixAll && !flags.has('--all') && !positional[0];
  if (isBare && !dryRun && !canConfirmBareRepair(ctx, deps?.isInteractive)) {
    throwMissingArgumentError(findCommandSpec('repair'), 'Missing required harness <id> (or pass --all).');
  }
  const [{ scanHostHarnesses }, { repairHostHarness: defaultRepair }] = await Promise.all([
    import('../scanner.js'),
    import('../updater.js'),
  ]);
  const repairHostHarness = deps?.repairHostHarness || defaultRepair;
  const harnesses = preScanned || (await scanHostHarnesses()).harnesses;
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
  if (fixAll || flags.has('--all') || !targetId) {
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

  if (isBare && !autoYes) {
    const output = ctx.stderr || process.stderr;
    for (const h of targets) {
      output.write(`  ${cleanSingleLine(h.name)}: ${asciiVerbatim(cleanSingleLine(h.repairAction.label || h.repairAction.cmd))}\n`);
    }
    const confirmFn =
      deps?.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output, signal: ctx.signal }));
    if (!(await confirmFn(`Repair ${targets.length} broken harness(es)? [y/N] `))) {
      ctx.activity?.set({ outcome: 'cancelled' });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return;
    }
  }

  ctx.activity?.set({ targets: targets.map((h) => h.id) });
  let allOk = true;
  const repaired = [];
  // One snapshot for the whole batch, so `--all` spends one retention slot, not one per harness.
  await (deps?.preMutation || guardHarnessMutation)(ctx, 'repair', targets.map((h) => h.id));
  for (const h of targets) {
    const res = await repairHostHarness(h, onLine, { runDoctorAfter: true });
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
    console.log(JSON.stringify({ ok: allOk, repaired }, null, 2));
  }
  process.exitCode = allOk ? 0 : 1;
}
