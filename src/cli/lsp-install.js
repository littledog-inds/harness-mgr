// `hm install <lsp-id>`: after the package installs, wire the language server into OpenCode and
// Claude Code (#631). Mirrors the MCP flow in ./mcp-install.js.

import os from 'node:os';
import { c, cErr } from '../ansi.js';
import { getCatalogLspWiring } from '../ecosystem/lsp-wiring.js';
import {
  applyLspInstallPlan,
  detectLspInstallHarnesses,
  LSP_INSTALL_HARNESS_IDS,
  parseLspHarnessList,
  planLspInstall,
  publicLspPlan,
  requiredLspSnapshot,
  verifyLspInstall,
} from '../lsp-install.js';
import { isQuietMode } from './plain.js';
import { canPromptInteractively, CliError, cleanSingleLine, promptConfirm, promptLine } from './shared.js';

export const isLspInstallTarget = (target) => (target?.discoverKind || target?._kind) === 'lsp';

const isJsonMode = (ctx) => Boolean(ctx?.jsonMode || ctx?.flags?.has('--json'));
const isForce = (ctx) => Boolean(ctx?.flags?.has('--force') || ctx?.flags?.has('-f'));
const homeOf = (deps) => deps.homeDir || os.homedir();

/**
 * Decide which harnesses get the server. Prompts only on an interactive terminal without
 * --yes/--json/--dry-run and without an explicit selection flag.
 */
export async function selectLspHarnesses(ctx, target, deps = {}) {
  const detected = detectLspInstallHarnesses({ installedHarnessIds: deps.installedHarnessIds || [], homeDir: homeOf(deps) });
  const found = detected.filter((h) => h.detected);
  if (ctx.flags.has('--no-configure')) return { ids: [], detected, skipped: 'no-configure' };
  if (!getCatalogLspWiring(target?.id)) return { ids: [], detected, skipped: 'no-lsp-wiring' };
  if (ctx.flags.has('--harnesses')) {
    const { ids, unknown } = parseLspHarnessList(ctx.cliHarnesses);
    if (unknown.length > 0 || ids.length === 0) {
      throw new CliError(`Invalid --harnesses value "${cleanSingleLine(ctx.cliHarnesses || '')}" for a language server.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Use a comma-separated list of: ${LSP_INSTALL_HARNESS_IDS.join(', ')}.`,
      });
    }
    const missing = ids.filter((id) => !found.some((h) => h.id === id));
    if (missing.length > 0) {
      throw new CliError(`Harness not detected on this machine: ${missing.join(', ')}.`, {
        exitCode: 1,
        code: 'HARNESS_NOT_DETECTED',
        hint: found.length ? `Detected LSP-capable harnesses: ${found.map((h) => h.id).join(', ')}.` : 'Install OpenCode or Claude Code first, or pass --no-configure.',
      });
    }
    return { ids, detected, skipped: null };
  }
  const assumeAll =
    ctx.flags.has('--all-harnesses') || ctx.flags.has('--yes') || ctx.flags.has('-y') || isJsonMode(ctx) || Boolean(deps.dryRun) || found.length === 0;
  const interactive = typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx);
  if (assumeAll || !interactive) return { ids: found.map((h) => h.id), detected, skipped: found.length ? null : 'none-detected' };
  const ask = deps.promptLine || ((q) => promptLine(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal: ctx.signal }));
  const choices = found.map((h) => `${h.id} (${h.label})`).join(', ');
  for (;;) {
    const answer = String((await ask(`Wire ${target.name} into which harnesses? Detected: ${choices}.\nEnter ids, "all" or "none" [all]: `)) ?? '')
      .trim()
      .toLowerCase();
    if (answer === '' || answer === 'all') return { ids: found.map((h) => h.id), detected, skipped: null };
    if (answer === 'none') return { ids: [], detected, skipped: 'declined' };
    const { ids, unknown } = parseLspHarnessList(answer);
    const bad = [...unknown, ...ids.filter((id) => !found.some((h) => h.id === id))];
    if (bad.length === 0 && ids.length > 0) return { ids, detected, skipped: null };
    console.error(cErr.yellow(`Not a detected harness: ${bad.map(cleanSingleLine).join(', ')}.`));
  }
}

const skipText = (reason) =>
  ({
    'no-configure': 'not configured (--no-configure)',
    'no-lsp-wiring': 'not configured (hm has no harness wiring for this server)',
    'none-detected': 'no LSP-capable harness detected (OpenCode, Claude Code)',
    declined: 'not configured (none selected)',
  })[reason] || reason;

const statusText = (s) =>
  ({ add: c.green('add'), added: c.green('added'), replace: c.yellow('replace'), replaced: c.yellow('replaced'), conflict: c.red('conflict'), error: c.red('error') })[s] ||
  c.dim(s);

/** `--dry-run` preview. The binary is usually not installed yet, so the plan may only name the targets. */
export function previewLspInstall(ctx, target, selection, deps = {}) {
  const human = !isJsonMode(ctx) && !isQuietMode(ctx);
  if (selection.skipped) {
    if (human) console.log(`  Harnesses: ${c.dim(skipText(selection.skipped))}`);
    return { configure: false, reason: selection.skipped, detected: selection.detected };
  }
  const plan = planLspInstall(target, { harnessIds: selection.ids, force: isForce(ctx), homeDir: homeOf(deps), ...(deps.env ? { env: deps.env } : {}) });
  if (!plan.ok) {
    if (human) console.log(`  Harnesses: ${selection.ids.join(', ')} ${c.dim(`(after install; ${cleanSingleLine(plan.error)})`)}`);
    return { configure: true, detected: selection.detected, serverName: plan.serverName, harnesses: selection.ids.map((id) => ({ id, status: 'pending' })), note: plan.error };
  }
  if (human) {
    for (const t of plan.targets) console.log(`  ${t.label.padEnd(12)} ${statusText(t.status)} ${c.dim(`${t.path}: ${t.reason}`)}`);
  }
  return { configure: true, detected: selection.detected, ...publicLspPlan(plan) };
}

/**
 * After a successful package install: plan, resolve conflicts, back up once, write, verify.
 * Returns the `lsp` block for `--json` output; `ok: false` when a harness write failed.
 */
export async function configureLspAfterInstall(ctx, target, selection, deps = {}) {
  const json = isJsonMode(ctx);
  const log = (line) => {
    if (!json && !isQuietMode(ctx)) console.log(line);
  };
  if (selection.skipped) {
    if (selection.skipped === 'none-detected' && !json) console.error(cErr.yellow(`Warning: ${skipText(selection.skipped)}; installed the server only.`));
    return { ok: true, value: { configure: false, reason: selection.skipped, harnesses: [] } };
  }
  const base = { harnessIds: selection.ids, homeDir: homeOf(deps), ...(deps.env ? { env: deps.env } : {}) };
  let plan = planLspInstall(target, { ...base, force: isForce(ctx) });
  if (!plan.ok) {
    if (!json) console.error(cErr.red(cleanSingleLine(plan.error)));
    return { ok: false, value: { configure: true, code: plan.code, error: plan.error, harnesses: [] } };
  }
  const conflicts = plan.targets.filter((t) => t.status === 'conflict');
  const interactive =
    !json &&
    !ctx.flags.has('--yes') &&
    !ctx.flags.has('-y') &&
    (typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx));
  if (conflicts.length > 0 && interactive) {
    const confirm = deps.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal: ctx.signal }));
    const forceIds = [];
    for (const t of conflicts) {
      console.error(`${cErr.bold(t.label)} (${t.path}): ${t.reason}`);
      console.error(`  ${cErr.red('-')} ${cleanSingleLine(t.existing)}`);
      console.error(`  ${cErr.green('+')} ${cleanSingleLine(t.proposed)}`);
      if (await confirm('Replace it? [y/N] ')) forceIds.push(t.id);
    }
    if (forceIds.length > 0) plan = planLspInstall(target, { ...base, forceIds });
  }
  const snapshot = deps.guardPreMutation ? (paths) => deps.guardPreMutation(ctx, 'install', paths) : requiredLspSnapshot(ctx.signal);
  let applied;
  try {
    applied = await applyLspInstallPlan(plan, { snapshot, signal: ctx.signal });
  } catch (err) {
    if (ctx.signal?.aborted || err?.name === 'AbortError') throw err;
    const error = cleanSingleLine(err?.message || String(err));
    if (!json) console.error(cErr.red(error));
    return { ok: false, value: { configure: true, serverName: plan.serverName, code: err?.code || 'LSP_CONFIGURE_FAILED', error, harnesses: [] } };
  }
  const verified = await verifyLspInstall(getCatalogLspWiring(target.id).command, selection.ids, base);
  const harnesses = applied.targets.map((t) => ({ ...t, configured: verified.includes(t.id) }));
  log(c.bold(`Language server "${plan.serverName}" (${plan.command}):`));
  for (const t of harnesses) log(`  ${t.label.padEnd(12)} ${statusText(t.status)} ${c.dim(`${t.path}: ${t.reason}`)}`);
  if (json || isQuietMode(ctx)) {
    for (const t of harnesses.filter((h) => h.status === 'error')) console.error(cErr.red(`${t.label}: ${cleanSingleLine(t.reason)}`));
  }
  if (harnesses.some((t) => t.status === 'conflict') && !json) {
    console.error(cErr.yellow('Kept existing entries marked "conflict". Re-run with --force to replace them (a backup is taken first).'));
  }
  if (harnesses.some((t) => t.id === 'claude' && (t.status === 'added' || t.status === 'replaced'))) {
    log(c.dim('  Claude Code loads the hm-lsp plugin when its next session starts.'));
  }
  if (applied.backupId) ctx?.activity?.set?.({ backupId: applied.backupId });
  return { ok: applied.ok, value: { configure: true, serverName: plan.serverName, command: plan.command, backupId: applied.backupId, harnesses } };
}
