// `hm install <mcp-id>`: pick harnesses, then register the server in their MCP configs (#613).

import { c, cErr } from '../ansi.js';
import {
  applyMcpInstallPlan,
  detectMcpInstallHarnesses,
  MCP_INSTALL_HARNESS_IDS,
  parseMcpHarnessList,
  planMcpInstall,
  publicPlan,
  requiredMcpSnapshot,
  verifyMcpInstall,
} from '../mcp-install.js';
import { isQuietMode } from './plain.js';
import { canPromptInteractively, CliError, cleanSingleLine, promptConfirm, promptLine } from './shared.js';

const SELECTION_FLAGS = ['--harnesses', '--all-harnesses', '--no-configure', '--no-link'];

export const isMcpInstallTarget = (target) => (target?.discoverKind || target?._kind) === 'mcp';

const isJsonMode = (ctx) => Boolean(ctx?.jsonMode || ctx?.flags?.has('--json'));
const isForce = (ctx) => Boolean(ctx?.flags?.has('--force') || ctx?.flags?.has('-f'));

function usageError(message, hint) {
  return new CliError(message, { exitCode: 2, code: 'INVALID_OPTION', hint });
}

/** Reject harness-selection flags that conflict, or that target an item that is not an MCP server, skill, or LSP. */
export function checkMcpInstallFlags(ctx, target) {
  const used = SELECTION_FLAGS.filter((f) => ctx.flags.has(f));
  if (used.length > 1) {
    throw usageError(`${used.join(' and ')} cannot be combined.`, 'Pick one of --harnesses <list>, --all-harnesses or --no-configure.');
  }
  const kind = target?.discoverKind || target?._kind;
  if (used.length === 1 && used[0] === '--no-link' && kind !== 'skill') {
    throw usageError('--no-link applies only to skill items.', "Run 'hm discover skills' to list skill IDs.");
  }
  // #617/#631: skill and language server items take the same harness selection (./skill-install.js, ./lsp-install.js).
  if (used.length === 1 && !isMcpInstallTarget(target) && !['skill', 'lsp'].includes(kind)) {
    throw usageError(`${used[0]} applies only to MCP server, skill, and language server (LSP) items.`, "Run 'hm discover mcp', 'hm discover skills', or 'hm discover lsp' to list their IDs.");
  }
}

/**
 * Shared harness picker for `hm install` (#613 MCP servers, #617 skills). Prompts only on an
 * interactive terminal without --yes/--json/--dry-run and without an explicit selection flag.
 *
 * @template {{ id: string, label: string, detected: boolean }} H
 * @param {any} ctx
 * @param {{ detected: H[], parse: (raw: string) => { ids: string[], unknown: string[] },
 *   allIds: readonly string[], noun: string, question: string, skip?: string | null }} cfg
 * @param {any} [deps]
 * @returns {Promise<{ ids: string[], detected: H[], skipped: string | null }>}
 */
export async function pickInstallHarnesses(ctx, cfg, deps = {}) {
  const { detected } = cfg;
  const found = detected.filter((h) => h.detected);
  if (ctx.flags.has('--no-configure') || ctx.flags.has('--no-link')) return { ids: [], detected, skipped: 'no-configure' };
  if (cfg.skip) return { ids: [], detected, skipped: cfg.skip };
  if (ctx.flags.has('--harnesses')) {
    const { ids, unknown } = cfg.parse(ctx.cliHarnesses);
    if (unknown.length > 0 || ids.length === 0) {
      throw usageError(`Invalid --harnesses value "${cleanSingleLine(ctx.cliHarnesses || '')}".`, `Use a comma-separated list of: ${cfg.allIds.join(', ')}.`);
    }
    const missing = ids.filter((id) => !found.some((h) => h.id === id));
    if (missing.length > 0) {
      throw new CliError(`Harness not detected on this machine: ${missing.join(', ')}.`, {
        exitCode: 1,
        code: 'HARNESS_NOT_DETECTED',
        hint: found.length ? `Detected ${cfg.noun} harnesses: ${found.map((h) => h.id).join(', ')}.` : 'Install a supported harness first, or pass --no-configure.',
      });
    }
    return { ids, detected, skipped: null };
  }
  const assumeAll =
    ctx.flags.has('--all-harnesses') ||
    ctx.flags.has('--yes') ||
    ctx.flags.has('-y') ||
    isJsonMode(ctx) ||
    Boolean(deps.dryRun) ||
    found.length === 0;
  const interactive = typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx);
  if (assumeAll || !interactive) return { ids: found.map((h) => h.id), detected, skipped: found.length ? null : 'none-detected' };
  const ask =
    deps.promptLine || ((q) => promptLine(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal: ctx.signal }));
  const choices = found.map((h) => `${h.id} (${h.label})`).join(', ');
  for (;;) {
    const answer = String((await ask(`${cfg.question} Detected: ${choices}.\nEnter ids, "all" or "none" [all]: `)) ?? '').trim().toLowerCase();
    if (answer === '' || answer === 'all') return { ids: found.map((h) => h.id), detected, skipped: null };
    if (answer === 'none') return { ids: [], detected, skipped: 'declined' };
    const { ids, unknown } = cfg.parse(answer);
    const bad = [...unknown, ...ids.filter((id) => !found.some((h) => h.id === id))];
    if (bad.length === 0 && ids.length > 0) return { ids, detected, skipped: null };
    console.error(cErr.yellow(`Not a detected harness: ${bad.map(cleanSingleLine).join(', ')}.`));
  }
}

/**
 * Decide which harnesses `hm install <mcp-id>` configures.
 *
 * @returns {Promise<{ ids: string[], detected: ReturnType<typeof detectMcpInstallHarnesses>, skipped: string | null }>}
 */
export async function selectMcpHarnesses(ctx, target, deps = {}) {
  const pathOpt = { ...(deps.homeDir ? { homeDir: deps.homeDir } : {}), ...(deps.env !== undefined ? { env: deps.env } : {}) };
  const detected = detectMcpInstallHarnesses({ installedHarnessIds: deps.installedHarnessIds || [], ...pathOpt });
  return pickInstallHarnesses(
    ctx,
    {
      detected,
      parse: parseMcpHarnessList,
      allIds: MCP_INSTALL_HARNESS_IDS,
      noun: 'MCP-capable',
      question: `Register ${target.name} in which harnesses?`,
      skip: target?.mcpConfig ? null : 'no-mcp-config',
    },
    deps
  );
}

function envHints(envVars) {
  return envVars
    .filter((e) => !e.set)
    .map((e) => `${e.required ? 'Set' : 'Optional:'} ${e.name}${e.description ? ` (${e.description})` : ''}`);
}

const mcpPlanOpts = (deps) => ({
  ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
  ...(deps.env !== undefined ? { env: deps.env } : {}),
  ...(deps.platform ? { platform: deps.platform } : {}),
});

/** `--dry-run` preview of the harness changes. Prints the human form; returns the JSON form. */
export function previewMcpInstall(ctx, target, selection, deps = {}) {
  if (selection.skipped) {
    if (!isJsonMode(ctx) && !isQuietMode(ctx)) console.log(`  Harnesses: ${c.dim(skipText(selection.skipped))}`);
    return { configure: false, reason: selection.skipped, detected: selection.detected };
  }
  const plan = planMcpInstall(target, { harnessIds: selection.ids, force: isForce(ctx), ...mcpPlanOpts(deps) });
  if (!plan.ok) throw new CliError(plan.error || 'Invalid mcpConfig.', { exitCode: 1, code: plan.code || 'NO_MCP_CONFIG' });
  if (!isJsonMode(ctx) && !isQuietMode(ctx)) {
    for (const t of plan.targets) console.log(`  ${t.label.padEnd(12)} ${statusText(t.status)} ${c.dim(`${t.path}: ${t.reason}`)}`);
    for (const line of envHints(plan.envVars)) console.log(`  ${c.yellow(line)}`);
  }
  return { configure: true, detected: selection.detected, ...publicPlan(plan) };
}

const skipText = (reason) =>
  ({
    'no-configure': 'not configured (--no-configure)',
    'no-mcp-config': 'not configured (this item has no mcpConfig)',
    'none-detected': 'no MCP-capable harness detected',
    declined: 'not configured (none selected)',
  })[reason] || reason;

const statusText = (s) =>
  ({ add: c.green('add'), added: c.green('added'), replace: c.yellow('replace'), replaced: c.yellow('replaced'), conflict: c.red('conflict'), error: c.red('error') })[s] ||
  c.dim(s);

/**
 * After a successful package install: plan, resolve conflicts, back up once, write, then re-scan.
 * Returns the `mcp` block for `--json` output; `ok: false` when a harness write failed.
 */
export async function configureMcpAfterInstall(ctx, target, selection, deps = {}) {
  const json = isJsonMode(ctx);
  const quiet = isQuietMode(ctx);
  const log = (line) => {
    if (!json && !quiet) console.log(line);
  };
  if (selection.skipped) {
    if (selection.skipped === 'none-detected' || selection.skipped === 'no-mcp-config') {
      if (!json) console.error(cErr.yellow(`Warning: ${skipText(selection.skipped)}; installed the package only.`));
    }
    return { ok: true, value: { configure: false, reason: selection.skipped, harnesses: [] } };
  }
  const planOpts = mcpPlanOpts(deps);
  const pathOpt = { ...(deps.homeDir ? { homeDir: deps.homeDir } : {}), ...(deps.env !== undefined ? { env: deps.env } : {}) };
  let plan = planMcpInstall(target, { harnessIds: selection.ids, force: isForce(ctx), ...planOpts });
  if (!plan.ok) {
    if (!json) console.error(cErr.red(cleanSingleLine(plan.error)));
    return { ok: false, value: { configure: true, error: plan.error, harnesses: [] } };
  }
  const conflicts = plan.targets.filter((t) => t.status === 'conflict');
  const interactive =
    !json && !ctx.flags.has('--yes') && !ctx.flags.has('-y') &&
    (typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx));
  if (conflicts.length > 0 && interactive) {
    const confirm =
      deps.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal: ctx.signal }));
    const forceIds = [];
    for (const t of conflicts) {
      console.error(`${cErr.bold(t.label)} (${t.path}) already has "${plan.serverName}":`);
      console.error(`  ${cErr.red('-')} ${cleanSingleLine(t.existing)}`);
      console.error(`  ${cErr.green('+')} ${cleanSingleLine(t.proposed)}`);
      if (await confirm(`Replace it? [y/N] `)) forceIds.push(t.id);
    }
    if (forceIds.length > 0) plan = planMcpInstall(target, { harnessIds: selection.ids, forceIds, ...planOpts });
  }
  // `deps.guardPreMutation(ctx, action, paths)` lets tests stub the backup.
  const extraAllowedRoots = [...new Set(plan.targets.map((t) => t.rootDir).filter(Boolean))];
  const snapshot = deps.guardPreMutation
    ? (paths) => deps.guardPreMutation(ctx, 'install', paths)
    : requiredMcpSnapshot(ctx.signal, { ...(deps.homeDir ? { homeDir: deps.homeDir } : {}), extraAllowedRoots });
  let applied;
  try {
    applied = await applyMcpInstallPlan(plan, { snapshot, signal: ctx.signal, ...pathOpt });
  } catch (err) {
    // The package is installed already: report the failure inside the normal result, never instead of it.
    if (ctx.signal?.aborted || err?.name === 'AbortError') throw err;
    const error = cleanSingleLine(err?.message || String(err));
    if (!json) console.error(cErr.red(error));
    return { ok: false, value: { configure: true, serverName: plan.serverName, code: err?.code || 'MCP_CONFIGURE_FAILED', error, harnesses: [] } };
  }
  const verified = await verifyMcpInstall(plan._resolved.names, selection.ids, pathOpt);
  const harnesses = applied.targets.map((t) => ({ ...t, configured: verified.includes(t.id) }));
  log(c.bold(`MCP server "${plan.serverName}":`));
  for (const t of harnesses) log(`  ${t.label.padEnd(12)} ${statusText(t.status)} ${c.dim(`${t.path}: ${t.reason}`)}`);
  for (const t of harnesses.filter((h) => h.status === 'error')) {
    if (json || quiet) console.error(cErr.red(`${t.label}: ${cleanSingleLine(t.reason)}`));
  }
  if (harnesses.some((t) => t.status === 'conflict') && !json) {
    console.error(cErr.yellow('Kept existing entries marked "conflict". Re-run with --force to replace them (a backup is taken first).'));
  }
  for (const line of envHints(plan.envVars)) log(`  ${c.yellow(line)}`);
  if (applied.backupId) ctx?.activity?.set?.({ backupId: applied.backupId });
  return {
    ok: applied.ok,
    value: { configure: true, serverName: plan.serverName, backupId: applied.backupId, envVars: plan.envVars, harnesses },
  };
}
