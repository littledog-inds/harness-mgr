// `hm uninstall <id>` / `hm remove <id>` (#614; desktop apps and harnesses #637).

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { c, cErr } from '../ansi.js';
import { HARNESS_CATALOG } from '../catalog.js';
import { registryAppDesktopId } from '../desktop-registry.js';
import { MCP_INSTALL_HARNESS_IDS, parseMcpHarnessList } from '../mcp-install.js';
import { isSafeSkillName } from '../skill-uninstall.js';
import { applyUninstall, planUninstall, publicUninstallPlan, uninstallKindOf, uninstallRefusal } from '../uninstall.js';
import { skillUninstallExtraRoots } from '../skill-uninstall.js';
import { isQuietMode } from './plain.js';
import {
  canPromptInteractively,
  CliError,
  cleanSingleLine,
  findCommandSpec,
  isDryRun,
  promptConfirm,
  streamLineVerbatim,
  throwIfAborted,
  throwMissingArgumentError,
  withCliActivity,
} from './shared.js';
import { guardPreMutation } from './pre-mutation.js';

const MCP_ONLY_FLAGS = ['--harnesses', '--keep-package'];

const usageError = (message, hint) => new CliError(message, { exitCode: 2, code: 'INVALID_OPTION', hint });

/**
 * Resolve `<id>` to a catalog item, or to an installed skill directory name when no catalog item matches.
 * Only local data is read: uninstall never needs the network.
 *
 * @returns {Promise<{ item: any, skillNames?: string[] }>}
 */
export async function resolveUninstallTarget(rawId, deps = {}) {
  const targetId = String(rawId || '').toLowerCase();
  const home = deps.homeDir || os.homedir();
  const skillDir = isSafeSkillName(rawId) ? path.join(home, '.agents', 'skills', rawId) : null;
  const skillTarget = () => {
    try {
      if (skillDir) fs.lstatSync(skillDir);
      return skillDir ? { item: { id: rawId, name: rawId, discoverKind: 'skill' }, skillNames: [rawId] } : null;
    } catch {
      return null;
    }
  };
  const [{ buildDiscoverCatalog, isEntrySupportedInEnvironment }, { getActiveRegistry }, { resolveInstallCandidate }] = await Promise.all([
    deps.discover ? Promise.resolve(deps.discover) : import('../discover.js'),
    deps.registry ? Promise.resolve(deps.registry) : import('../registry.js'),
    // Untyped like the command loaders: packages.js is outside the typecheck set.
    import(/** @type {string} */ ('./packages.js')),
  ]);
  const resolved = resolveInstallCandidate(targetId, {
    harnesses: [],
    ecosystem: null,
    registry: getActiveRegistry(),
    buildDiscoverCatalog,
    isEntrySupportedInEnvironment,
  });
  // An exact harness id (`cursor`) is exact too: it never falls through to an app alias (`app-cursor`).
  const harness = HARNESS_CATALOG.find((h) => h.id.toLowerCase() === targetId);
  if (harness && !resolved.exact) return { item: { ...harness, _kind: 'cli' } };
  // An exact catalog id wins; an installed skill directory beats a short alias (`fetch` -> `mcp-fetch`).
  if (!resolved.exact) {
    const skill = skillTarget();
    if (skill) return skill;
  }
  if (resolved.ambiguous) {
    throw new CliError(`Ambiguous ID "${cleanSingleLine(targetId)}". Specify one of: ${resolved.ambiguous.map((m) => m.id).join(', ')}`, {
      exitCode: 1,
      code: 'AMBIGUOUS_ID',
      hint: "Run 'hm discover' to inspect exact canonical IDs.",
    });
  }
  // An item this platform cannot install may still be installed (synced home, old release): plan it anyway.
  const item = resolved.target || resolved.unsupported;
  if (item) return { item };
  // A desktop id from `hm desktop` (`zed-editor`) names the registry app that installs it.
  const app = (getActiveRegistry({ readOnly: true }).apps || []).find((a) => registryAppDesktopId(a) === targetId);
  if (app) return { item: { ...app, discoverKind: 'app' } };
  throw new CliError(`Unknown item "${cleanSingleLine(targetId)}".`, {
    exitCode: 1,
    code: 'NOT_FOUND',
    hint: "Run 'hm discover' to see catalog IDs, or 'hm skills' for installed skill names.",
  });
}

export async function cmdUninstall(ctx, deps = null) {
  const targetId = ctx.positional[0]?.toLowerCase();
  return withCliActivity(ctx, { action: 'uninstall', targets: targetId ? [targetId] : [] }, () => runUninstallCommand(ctx, deps || {}));
}

async function runUninstallCommand(ctx, deps) {
  const { flags, signal } = ctx;
  throwIfAborted(signal);
  const targetId = ctx.positional[0]?.toLowerCase();
  if (!targetId) throwMissingArgumentError(findCommandSpec('uninstall'), 'Missing required item <id>.');
  const json = Boolean(ctx.jsonMode || flags.has('--json'));
  const quiet = isQuietMode(ctx);
  const dryRun = isDryRun(ctx);
  const homeOpt = deps.homeDir ? { homeDir: deps.homeDir } : {};

  let harnessIds = null;
  if (flags.has('--harnesses')) {
    const { ids, unknown } = parseMcpHarnessList(ctx.cliHarnesses);
    if (unknown.length > 0 || ids.length === 0) {
      throw usageError(`Invalid --harnesses value "${cleanSingleLine(ctx.cliHarnesses || '')}".`, `Use a comma-separated list of: ${MCP_INSTALL_HARNESS_IDS.join(', ')}.`);
    }
    harnessIds = ids;
  }

  const { item, skillNames } = await (deps.resolveTarget || resolveUninstallTarget)(ctx.positional[0], { ...deps, ...homeOpt });
  throwIfAborted(signal);
  const refusal = skillNames ? null : uninstallRefusal(item);
  if (refusal) throw new CliError(refusal, { exitCode: 1, code: 'UNINSTALL_REFUSED' });
  const kind = uninstallKindOf(item);
  const mcpOnly = MCP_ONLY_FLAGS.filter((f) => flags.has(f));
  if (mcpOnly.length && kind !== 'mcp') {
    throw usageError(`${mcpOnly.join(' and ')} ${mcpOnly.length > 1 ? 'apply' : 'applies'} only to MCP server items.`, "Run 'hm discover mcp' to list MCP server IDs.");
  }

  const plan = await planUninstall(item, {
    ...homeOpt,
    ...(harnessIds ? { harnessIds } : {}),
    keepPackage: flags.has('--keep-package'),
    ...(skillNames ? { skillNames } : {}),
    ...deps.planOpts,
  });
  throwIfAborted(signal);
  const preview = publicUninstallPlan(plan);

  if (!plan.hasWork) {
    const errors = [...(plan.mcp?.targets.filter((t) => t.status === 'error') || []), ...(plan.skills?.errors || [])];
    if (errors.length) {
      throw new CliError(`Cannot uninstall ${plan.name}: ${errors.map((e) => `${e.path}: ${e.reason}`).join('; ')}`, { exitCode: 1, code: 'UNINSTALL_FAILED' });
    }
    if (plan.package?.status === 'manual') {
      throw new CliError(`Cannot uninstall ${plan.name} automatically: ${plan.package.reason}.`, { exitCode: 1, code: 'MANUAL_UNINSTALL' });
    }
    if (plan.package?.status === 'kept' && plan.mcp) {
      throw new CliError(`${plan.name} is not registered in the selected harnesses; the package is ${plan.package.reason}.`, { exitCode: 1, code: 'NOT_INSTALLED' });
    }
    throw new CliError(`${plan.name} is not installed.`, { exitCode: 1, code: 'NOT_INSTALLED', hint: "Run 'hm ecosystem' or 'hm status' to see what is installed." });
  }

  if (dryRun) {
    if (json) console.log(JSON.stringify({ ok: true, dryRun: true, ...preview }, null, 2));
    else if (!quiet) printPlan(preview, true);
    return;
  }

  if (!(flags.has('--yes') || flags.has('-y'))) {
    const interactive = typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx);
    const noInput = Boolean(ctx.noInput || flags.has('--no-input') || flags.has('--ci'));
    if (json || noInput || !interactive) {
      const reason = noInput
        ? 'Interactive input disabled (`--no-input`).'
        : json
          ? 'Cannot prompt in --json mode.'
          : 'Non-interactive terminal detected.';
      throw new CliError(`${reason} Refusing to run \`hm uninstall\` without confirmation.`, {
        exitCode: 2,
        code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
        hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
      });
    }
    printPlan(preview, false);
    const ask = deps.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal }));
    const willBackup = Boolean(
      plan.skills ||
      plan.mcp?.targets?.some((t) => t.status === 'remove') ||
      (Array.isArray(plan.backupHarnessIds) && plan.package?.status === 'uninstall')
    );
    const promptText = willBackup
      ? `Uninstall ${plan.name}? A backup is taken first. [y/N] `
      : `Uninstall ${plan.name}? [y/N] `;
    if (!(await ask(promptText))) {
      ctx.activity?.set?.({ outcome: 'cancelled' });
      if (!quiet) console.log(c.gray('Cancelled.'));
      return;
    }
  }

  const onLine = (line, isErr, meta) => {
    if (json) return;
    const text = streamLineVerbatim(line, meta);
    if (isErr) console.error(cErr.red(text));
    else if (!quiet) console.log(text);
  };
  const extraAllowedRoots = skillUninstallExtraRoots(plan.skills);
  const snapshot =
    deps.snapshot ||
    ((paths) => guardPreMutation(ctx, 'uninstall', paths, { destructive: true, ...(extraAllowedRoots.length ? { extraAllowedRoots } : {}) }));
  let applied;
  try {
    applied = await applyUninstall(plan, { snapshot, onLine, signal, ...homeOpt, ...deps.applyOpts });
  } catch (err) {
    if (signal?.aborted || err?.name === 'AbortError' || err instanceof CliError) throw err;
    throw new CliError(cleanSingleLine(err?.message || String(err)), { exitCode: 1, code: err?.code || 'UNINSTALL_FAILED' });
  }
  try {
    const { invalidateInventoryCache } = await import('../inventory-cache.js');
    invalidateInventoryCache('ecosystem');
  } catch {
    // The TUI cache is an optimization; a stale entry refreshes on its own.
  }
  if (applied.backupId) ctx?.activity?.set?.({ backupId: applied.backupId });
  const result = publicUninstallPlan(plan, applied);
  const note = applied.package?.note || null;
  if (json) {
    console.log(JSON.stringify({ ok: applied.ok, backupId: applied.backupId, ...result, ...(note ? { note } : {}) }, null, 2));
  } else if (!quiet) {
    if (applied.backupId) console.log(c.dim(`Backup ${applied.backupId} (restore with \`hm backup restore ${applied.backupId}\`)`));
    if (result.package && result.package.status !== 'none') console.log(`Package: ${statusText(result.package.status)} ${c.dim(cleanSingleLine(result.package.reason || ''))}`);
    if (note) console.log(c.yellow(`Note: ${cleanSingleLine(note)}`));
    if (applied.ok) console.log(c.green(`Uninstalled ${cleanSingleLine(plan.name)}.`));
  }
  if (!applied.ok) {
    ctx.activity?.set?.({ outcome: 'failed' });
    if (!json) console.error(cErr.red(`Uninstall of ${cleanSingleLine(plan.name)} did not finish; see the lines above.`));
  }
  process.exitCode = applied.ok ? 0 : 1;
}

const statusText = (s) =>
  ({ remove: c.yellow('remove'), removed: c.green('removed'), uninstall: c.yellow('uninstall'), uninstalled: c.green('uninstalled'), error: c.red('error') })[s] || c.dim(s);

function printPlan(p, isDryRun) {
  if (isDryRun) console.log(c.bold('Dry-run preview (no changes will be made):'));
  console.log(`  Item:    ${c.cyan(cleanSingleLine(p.name || p.id))} (${p.id}, ${p.kind})`);
  if (p.app?.installed) {
    const where = [p.app.installPath, p.app.source, p.app.version].filter(Boolean).map((v) => cleanSingleLine(String(v)));
    console.log(`  App:     ${c.dim(where.join(', '))}`);
  }
  if (p.backup) {
    const what = p.backup.harnesses.length ? `${p.backup.harnesses.join(', ')} config` : 'no harness config to save';
    console.log(`  Backup:  ${c.dim(`taken first (${what})`)}`);
  }
  for (const t of p.mcp?.harnesses || []) {
    console.log(`  ${cleanSingleLine(t.label).padEnd(12)} ${statusText(t.status)} ${c.dim(`${t.path}: ${cleanSingleLine(t.reason)}`)}`);
  }
  for (const s of p.skills?.skills || []) {
    const parts = [s.canonical, ...s.links.map((l) => `${l.path} (link)`)].filter(Boolean);
    console.log(`  Skill:   ${c.cyan(s.name)} ${c.dim(parts.join(', ') || 'lock entry only')}`);
    for (const k of s.kept) console.log(`           ${c.dim(`keeps ${k.path}: ${k.reason}`)}`);
  }
  for (const l of p.skills?.lockFiles || []) console.log(`  Lock:    ${c.dim(`${l.path}: removes ${l.removes.join(', ')}`)}`);
  if (p.package) console.log(`  Package: ${statusText(p.package.status)} ${c.dim(cleanSingleLine(p.package.command || p.package.reason || ''))}`);
}
