// `hm install skill-*` (#617): pick harnesses, then link the installed skills into their skill roots.

import { c, cErr } from '../ansi.js';
import {
  applySkillHarnessLinks,
  detectSkillInstallHarnesses,
  parseSkillHarnessList,
  planSkillHarnessLinks,
  publicSkillPlan,
  resolveCatalogSkillNames,
  SKILL_INSTALL_HARNESS_IDS,
  verifySkillHarnessLinks,
} from '../skill-install.js';
import { pickInstallHarnesses } from './mcp-install.js';
import { isQuietMode } from './plain.js';
import { canPromptInteractively, CliError, cleanSingleLine, promptConfirm } from './shared.js';

export const isSkillInstallTarget = (target) => (target?.discoverKind || target?._kind) === 'skill';

const isJsonMode = (ctx) => Boolean(ctx?.jsonMode || ctx?.flags?.has('--json'));
const isForce = (ctx) => Boolean(ctx?.flags?.has('--force') || ctx?.flags?.has('-f'));
const strategyOf = (ctx) => (String(ctx?.cliStrategy || 'link').trim().toLowerCase() === 'copy' ? 'copy' : 'link');

/** `--strategy` and `--no-link` only make sense for skill items. */
export function checkSkillInstallFlags(ctx, target) {
  if (isSkillInstallTarget(target)) return;
  for (const flag of ['--strategy', '--no-link']) {
    if (ctx.flags.has(flag)) {
      throw new CliError(`${flag} applies only to skill items.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: "Run 'hm discover skills' to list skill IDs.",
      });
    }
  }
}

/** Decide which harnesses `hm install <skill-id>` links the skills into. */
export async function selectSkillHarnesses(ctx, target, deps = {}) {
  const detected = detectSkillInstallHarnesses({
    installedHarnessIds: deps.installedHarnessIds || [],
    ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
    ...(deps.platform ? { platform: deps.platform } : {}),
    ...(deps.localAppDataDir ? { localAppDataDir: deps.localAppDataDir } : {}),
  });
  return pickInstallHarnesses(
    ctx,
    {
      detected,
      parse: parseSkillHarnessList,
      allIds: SKILL_INSTALL_HARNESS_IDS,
      noun: 'skill-capable',
      question: `Link ${target.name} into which harnesses?`,
    },
    deps
  );
}

const skipText = (reason) =>
  ({
    'no-configure': 'not linked (--no-configure/--no-link)',
    'none-detected': 'no skill-capable harness detected',
    'no-skill-names': 'not linked (no installed skill names found for this item)',
    declined: 'not linked (none selected)',
  })[reason] || reason;

const statusText = (s) =>
  ({
    link: c.green('link'),
    linked: c.green('linked'),
    present: c.green('present'),
    replace: c.yellow('replace'),
    replaced: c.yellow('replaced'),
    pending: c.dim('pending'),
    conflict: c.red('conflict'),
    blocked: c.red('blocked'),
    error: c.red('error'),
  })[s] || c.dim(s);

function printSkills(skills, log) {
  for (const s of skills) {
    const ver = s.canonical?.version ? ` ${cleanSingleLine(s.canonical.version)}` : '';
    log(`  ${c.bold(cleanSingleLine(s.name))}${c.dim(ver)}`);
    for (const h of s.harnesses) {
      log(`    ${h.label.padEnd(12)} ${statusText(h.status)} ${c.dim(`${cleanSingleLine(h.path)}${h.reason ? `: ${cleanSingleLine(h.reason)}` : ''}`)}`);
    }
  }
}

const homeOpts = (deps) => ({
  ...(deps.homeDir ? { homeDir: deps.homeDir } : {}),
  ...(deps.platform ? { platform: deps.platform } : {}),
  ...(deps.localAppDataDir ? { localAppDataDir: deps.localAppDataDir } : {}),
  ...(deps.skills ? { skills: deps.skills } : {}),
  ...(deps.fixers ? { fixers: deps.fixers } : {}),
});

/** `--dry-run` preview of the harness links. Prints the human form; returns the JSON form. */
export async function previewSkillInstall(ctx, target, selection, deps = {}) {
  const human = !isJsonMode(ctx) && !isQuietMode(ctx);
  if (selection.skipped) {
    if (human) console.log(`  Skills:  ${c.dim(skipText(selection.skipped))}`);
    return { configure: false, reason: selection.skipped, detected: selection.detected };
  }
  const names = resolveCatalogSkillNames(target, homeOpts(deps));
  const plan = await planSkillHarnessLinks(names, selection.ids, { ...homeOpts(deps), strategy: strategyOf(ctx), preview: true });
  const pub = publicSkillPlan(plan);
  const skills = pub.skills.map((s) => ({ name: s.name, canonical: s.canonical, harnesses: s.harnesses }));
  if (human) {
    console.log(`  Skills:  link into ${selection.ids.join(', ')} (${pub.strategy})`);
    printSkills(skills, (line) => console.log(line));
  }
  return { configure: true, strategy: pub.strategy, detected: selection.detected, skills };
}

/**
 * After a successful `skills add`: plan, confirm conflicts, back up once, link, then re-scan.
 * Returns the `skillLinks` block for `--json`; `ok: false` when a link could not be created.
 */
export async function linkSkillsAfterInstall(ctx, target, selection, deps = {}) {
  const json = isJsonMode(ctx);
  const quiet = isQuietMode(ctx);
  const log = (line) => {
    if (!json && !quiet) console.log(line);
  };
  const done = (ok, value, error = null) => ({ ok, key: 'skillLinks', value, ...(error ? { error } : {}) });
  if (selection.skipped) {
    if (selection.skipped === 'none-detected' && !json) console.error(cErr.yellow(`Warning: ${skipText(selection.skipped)}; installed the skills only.`));
    return done(true, { configure: false, reason: selection.skipped, skills: [] });
  }
  const names = resolveCatalogSkillNames(target, homeOpts(deps));
  if (names.length === 0) {
    if (!json) console.error(cErr.yellow(`Warning: ${skipText('no-skill-names')}.`));
    return done(true, { configure: false, reason: 'no-skill-names', skills: [] });
  }
  const strategy = strategyOf(ctx);
  let plan;
  try {
    // The install already happened, so a planning failure is reported inside the normal result.
    plan = await planSkillHarnessLinks(names, selection.ids, { ...homeOpts(deps), strategy });
  } catch (err) {
    const error = cleanSingleLine(err?.message || String(err));
    if (!json) console.error(cErr.red(error));
    return done(false, { configure: true, strategy, error, skills: [] }, 'Skills installed, but a harness skill link was not created');
  }
  const forceKeys = new Set();
  const conflicts = plan.skills.flatMap((s) => s.targets.filter((r) => r.status === 'conflict').map((r) => ({ s, r })));
  const interactive =
    !json && !isForce(ctx) && !ctx.flags.has('--yes') && !ctx.flags.has('-y') &&
    (typeof deps.canPromptInteractively === 'function' ? deps.canPromptInteractively() : canPromptInteractively(ctx));
  if (conflicts.length > 0 && interactive) {
    const confirm =
      deps.promptConfirm || ((q) => promptConfirm(q, { input: ctx.stdin || process.stdin, output: ctx.stderr || process.stderr, signal: ctx.signal }));
    for (const { s, r } of conflicts) {
      console.error(`${cErr.bold(r.label)}: ${cleanSingleLine(r.path)} ${cleanSingleLine(r.reason)}.`);
      if (await confirm(`Replace it with a ${strategy === 'copy' ? 'copy of' : 'link to'} ${cleanSingleLine(s.canonical.path)}? A backup is taken first. [y/N] `)) {
        forceKeys.add(`${s.name}:${r.id}`);
      }
    }
  }
  let applied;
  try {
    applied = await applySkillHarnessLinks(plan, {
      force: isForce(ctx),
      forceKeys,
      ...(deps.createBackup ? { createBackup: deps.createBackup } : {}),
      ...(deps.configDir ? { configDir: deps.configDir } : {}),
      ...(deps.fixers ? { fixers: deps.fixers } : {}),
    });
  } catch (err) {
    if (ctx.signal?.aborted || err?.name === 'AbortError') throw err;
    const error = cleanSingleLine(err?.message || String(err));
    if (!json) console.error(cErr.red(error));
    return done(false, { configure: true, strategy, error, skills: [] }, 'Skills installed, but a harness skill link was not created');
  }
  const verified = await verifySkillHarnessLinks(applied, homeOpts(deps));
  log(c.bold(`Skill links (${strategy}):`));
  printSkills(verified.skills, log);
  const rows = verified.skills.flatMap((s) => s.harnesses);
  for (const h of rows.filter((x) => x.status === 'error')) {
    if (json || quiet) console.error(cErr.red(`${h.label}: ${cleanSingleLine(h.reason)}`));
  }
  if (rows.some((h) => h.status === 'conflict') && !json) {
    console.error(cErr.yellow('Kept copies marked "conflict". Re-run with --force to replace them (a backup is taken first).'));
  }
  return done(
    applied.ok,
    { configure: true, ...verified },
    applied.ok ? null : 'Skills installed, but a harness skill link was not created'
  );
}
