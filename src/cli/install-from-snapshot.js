// Reinstall harnesses recorded in a Manifest v2 backup snapshot (`hm install --from-snapshot <ref>`) (#648).

import { c, cErr } from '../ansi.js';
import { resolveBackupOrRemoteSnapshot } from '../backup-rebase.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { getPlatformLabel } from '../platform.js';
import { guardHarnessMutation } from './pre-mutation.js';
import { isQuietMode } from './plain.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  isAbortError,
  isDryRun,
  promptConfirm,
  raceWithAbort,
  throwIfAborted,
} from './shared.js';

/**
 * Build install plan & skipped list for harnesses recorded in a snapshot.
 *
 * @param {any[]} recorded
 * @param {{ catalog: any[], installedIds: Set<string>, force: boolean, isEntrySupportedInEnvironment?: Function }} opts
 */
function buildSnapshotInstallPlan(recorded, { catalog, installedIds, force, isEntrySupportedInEnvironment }) {
  const plan = [];
  const skipped = [];
  for (const item of recorded) {
    const id = String(item?.id || '').toLowerCase();
    if (!id) continue;
    if (!force && installedIds.has(id)) {
      skipped.push({ id, reason: 'already-installed', recordedVersion: item.version || null });
      continue;
    }
    const entry = catalog.find(
      (cItem) => String(cItem.id || '').toLowerCase() === id && (cItem.discoverKind === 'cli' || cItem.discoverKind === 'tui' || cItem._kind === 'harness')
    );
    if (!entry) {
      skipped.push({ id, reason: 'not-in-catalog', recordedVersion: item.version || null });
      continue;
    }
    if (!force && entry.alreadyInstalled) {
      skipped.push({ id, reason: 'already-installed', recordedVersion: item.version || null });
      continue;
    }
    if (typeof isEntrySupportedInEnvironment === 'function' && !isEntrySupportedInEnvironment(entry)) {
      skipped.push({ id, reason: `unsupported-on-${getPlatformLabel()}`, recordedVersion: item.version || null });
      continue;
    }
    plan.push({ id, entry, recordedVersion: item.version || null });
  }
  return { plan, skipped };
}

/**
 * Build prerequisite-aware dry-run preview entries for `hm install --from-snapshot`.
 *
 * @param {any[]} plan
 * @param {any[]} skipped
 * @param {Record<string, any>} opts
 */
async function previewSnapshotInstallPlan(plan, skipped, { snapshotId, activeRegistry, detectMissingInstallPrerequisite, deps, isJson, quiet }) {
  const { buildInstallPlan, formatInstallPlan, serializeInstallPlan } = await import('../install-plan.js');
  const plannedEntries = plan.map((p) => {
    const installPlan = buildInstallPlan(p.entry, {
      registry: activeRegistry,
      ...(deps?.env !== undefined ? { env: deps.env } : {}),
      ...(typeof detectMissingInstallPrerequisite === 'function' ? { detect: detectMissingInstallPrerequisite } : {}),
      ...deps?.prereqOpts,
    });
    const prereq = installPlan.prereqs.length > 0 ? installPlan.prereqs[installPlan.prereqs.length - 1] : null;
    const culprit = installPlan.blocked || prereq;
    return { ...p, installPlan, prereq, culprit };
  });
  if (isJson) {
    console.log(
      JSON.stringify(
        {
          schemaVersion: JSON_SCHEMA_VERSION,
          ok: true,
          dryRun: true,
          snapshotId,
          toInstall: plannedEntries.map((p) => ({
            id: p.id,
            name: p.entry.name,
            recordedVersion: p.recordedVersion,
            command: p.entry.defaultInstall?.label || null,
            missingPrerequisite: p.culprit
              ? {
                  id: p.culprit.catalogId,
                  name: p.culprit.name,
                  tool: p.culprit.tool,
                  command: p.culprit.installAction?.label || null,
                  blocked: Boolean(p.installPlan.blocked),
                }
              : null,
            ...(p.prereq ? { installPlan: serializeInstallPlan(p.installPlan) } : {}),
          })),
          skipped,
        },
        null,
        2
      )
    );
    return;
  }
  if (!quiet) {
    console.log(c.cyan(`Dry run — would install ${plannedEntries.length} harness(es) from snapshot ${snapshotId}:`));
    for (const p of plannedEntries) {
      console.log(`  + ${c.bold(p.id)}${p.recordedVersion ? ` (recorded v${p.recordedVersion})` : ''}: ${p.entry.defaultInstall?.label || 'manual'}`);
      if (p.installPlan.blocked && p.culprit) {
        console.log(c.yellow(`    Blocked prerequisite: ${p.culprit.tool} (${p.culprit.catalogId}) — ${p.culprit.installHint || 'install manually'}`));
      }
      if (p.prereq) {
        for (const line of formatInstallPlan(p.installPlan, { clean: cleanSingleLine })) {
          console.log(`    ${line}`);
        }
      }
    }
    for (const s of skipped) {
      console.log(`  - ${c.gray(`${s.id} (${s.reason})`)}`);
    }
  }
}

/**
 * Execute `hm install --from-snapshot <ref> [--dry-run] [--yes] [--force] [--json]`.
 *
 * @param {any} ctx
 * @param {Record<string, any>} [deps]
 */
export async function runInstallFromSnapshot(ctx, deps = {}) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  if (Array.isArray(ctx.positional) && ctx.positional.length > 0) {
    throw new CliError('Positional install targets cannot be combined with `--from-snapshot`.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Run `hm install --from-snapshot <ref>` without a positional package/harness ID.',
    });
  }
  const incompatible = ['--harnesses', '--all-harnesses', '--no-configure', '--no-link', '--strategy', '--desktop', '--no-desktop'].find((f) =>
    flags.has(f)
  );
  if (incompatible) {
    throw new CliError(`Option \`${incompatible}\` cannot be combined with \`--from-snapshot\`.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Run `hm install --from-snapshot <ref> [--dry-run] [--yes] [--force] [--json]`.',
    });
  }
  const rawRef = ctx.cliFromSnapshot;
  if (!rawRef) {
    throw new CliError('Option `--from-snapshot` requires a snapshot reference (e.g. `latest` or `<machineId>/latest`).', {
      exitCode: 2,
      code: 'MISSING_ARG',
    });
  }

  const snapRes = resolveBackupOrRemoteSnapshot(rawRef, deps.backupOpts || {});
  if (!snapRes.ok) {
    throw new CliError(cleanSingleLine(snapRes.error || `Snapshot "${rawRef}" not found`), {
      exitCode: snapRes.code === 'EINVAL' || snapRes.code === 'EAMBIGUOUS' ? 2 : 1,
      code: snapRes.code || 'ENOENT',
    });
  }

  const snapshot = snapRes.snapshot;
  const recorded = Array.isArray(snapshot.installedHarnesses) ? snapshot.installedHarnesses : [];
  const dryRun = isDryRun(ctx);
  const isJson = Boolean(ctx?.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const force = flags.has('--force') || flags.has('-f');

  if (recorded.length === 0) {
    throw new CliError(`Snapshot ${snapshot.id} does not record any installed harnesses (v1 or empty inventory).`, {
      exitCode: 1,
      code: 'ENOTHING',
      hint: 'Create a Manifest v2 snapshot with `hm backup create`, or install harnesses individually.',
    });
  }

  const [
    { scanHostHarnesses },
    { buildDiscoverCatalog, isEntrySupportedInEnvironment, detectMissingInstallPrerequisite, resolveInstalledPrerequisiteTarget },
    { getActiveRegistry, refreshRemoteRegistry },
    { installDiscoverHarness },
  ] = await Promise.all([
    deps?.scanner ? Promise.resolve(deps.scanner) : import('../scanner.js'),
    deps?.discover ? Promise.resolve(deps.discover) : import('../discover.js'),
    deps?.registry ? Promise.resolve(deps.registry) : import('../registry.js'),
    deps?.updater ? Promise.resolve(deps.updater) : import('../updater.js'),
  ]);
  throwIfAborted(signal);

  const { harnesses } = await raceWithAbort(scanHostHarnesses({ signal, skipCacheWrite: dryRun }), signal);
  throwIfAborted(signal);

  const installedIds = new Set(harnesses.filter((h) => h?.installed && !h?.shimOnly).map((h) => String(h.id).toLowerCase()));
  let activeRegistry = getActiveRegistry();
  if (!dryRun && typeof refreshRemoteRegistry === 'function') {
    await raceWithAbort(
      refreshRemoteRegistry({ force: false, signal }).catch((err) => {
        if (signal?.aborted || isAbortError(err)) throw err;
        return null;
      }),
      signal
    );
    activeRegistry = getActiveRegistry();
  }

  const catalog = buildDiscoverCatalog({ harnesses, ecosystem: null }, { registry: activeRegistry, harnessesScanned: true, includeInstalledHarnesses: true });
  const { plan, skipped } = buildSnapshotInstallPlan(recorded, { catalog, installedIds, force, isEntrySupportedInEnvironment });

  if (dryRun) {
    await previewSnapshotInstallPlan(plan, skipped, {
      snapshotId: snapshot.id,
      activeRegistry,
      detectMissingInstallPrerequisite,
      deps,
      isJson,
      quiet,
    });
    return;
  }

  if (plan.length === 0) {
    if (isJson) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok: true, snapshotId: snapshot.id, installed: [], skipped }, null, 2));
    } else if (!quiet) {
      if (skipped.every((s) => s.reason === 'already-installed')) {
        console.log(c.green(`All recorded harnesses from snapshot ${snapshot.id} are already installed.`));
      } else {
        console.log(c.yellow(`No installable missing harnesses in snapshot ${snapshot.id}:`));
        for (const s of skipped) {
          console.log(`  - ${c.gray(`${s.id} (${s.reason})`)}`);
        }
      }
    }
    return;
  }

  const autoYes = flags.has('--yes') || flags.has('-y');
  const noInput = Boolean(ctx.noInput || flags.has('--no-input'));
  if (!autoYes) {
    if (isJson || !canPromptInteractively(ctx)) {
      const reason = noInput ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
      throw new CliError(`${reason}; re-run with \`--yes\` (-y) to install ${plan.length} harness(es).`, {
        exitCode: 2,
        code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      });
    }
    const ok = await promptConfirm(`Install ${plan.length} harness(es) (${plan.map((p) => p.id).join(', ')}) from snapshot ${snapshot.id}? [y/N]: `, {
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

  const runInstall = deps.runInstallWithPrerequisiteCheck;
  if (typeof runInstall !== 'function') {
    throw new CliError('Internal error: missing runInstallWithPrerequisiteCheck delegate', { exitCode: 1, code: 'INTERNAL_ERROR' });
  }

  const installed = [];
  const failed = [];
  ctx.activity?.set?.({ targets: plan.map((p) => p.id) });
  for (const item of plan) {
    const subCtx = isJson
      ? {
          ...ctx,
          jsonMode: false,
          quiet: true,
          noInput: true,
          flags: new Set([...flags, '--quiet', '--no-input'].filter((f) => f !== '--json')),
        }
      : ctx;
    let res;
    try {
      res = await runInstall(item.entry, subCtx, {
        detectMissingInstallPrerequisite,
        resolveInstalledPrerequisiteTarget,
        installDiscoverHarness,
        preMutation: deps.preMutation || guardHarnessMutation,
        registry: activeRegistry,
        ...deps,
      });
    } catch (err) {
      if (ctx?.signal?.aborted || err?.code === 'ABORT_ERR' || err?.name === 'AbortError') throw err;
      res = { ok: false, error: err?.message || String(err) };
    }
    if (res?.ok) installed.push({ id: item.id, recordedVersion: item.recordedVersion });
    else failed.push({ id: item.id, error: res?.error || 'install failed' });
  }

  if (failed.length > 0) process.exitCode = 1;
  if (isJson) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ok: failed.length === 0, snapshotId: snapshot.id, installed, failed, skipped }, null, 2));
    return;
  }
  if (!quiet) {
    console.log(c.green(`Installed ${installed.length}/${plan.length} harness(es) from snapshot ${snapshot.id}.`));
    for (const f of failed) console.error(cErr.red(`  Failed ${f.id}: ${cleanSingleLine(f.error)}`));
  }
}
