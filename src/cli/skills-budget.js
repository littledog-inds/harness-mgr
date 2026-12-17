// `hm skills --budget` and `hm skills lint` (#742): per-harness Always-Loaded vs. On-Demand context
// budgets, and the progressive-disclosure linter with CI exit codes.

import os from 'node:os';
import path from 'node:path';
import { c } from '../ansi.js';
import { cleanSingleLine, CliError } from './shared.js';
import { isPlainMode, isQuietMode, writePlainRecords } from './plain.js';
import { allocateColumnWidths, dividerLine, formatTableRow, resolveCliColumns, wrapIndentedText } from './layout.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { redactSecretsText } from '../redaction.js';
import { isPathInsideDir } from '../fs-safe.js';
import { normalizeFsPath } from '../platform.js';

/**
 * Show a path relative to the project, as `~/...` under the home directory, or as given.
 *
 * @param {string} cwd
 * @param {string} [home]
 * @returns {(p: string) => string}
 */
export function makeDisplayPath(cwd, home = os.homedir()) {
  return (p) => {
    if (typeof p !== 'string' || !p) return '';
    if (cwd && isPathInsideDir(p, cwd)) return path.relative(cwd, p).split(path.sep).join('/') || '.';
    if (home && isPathInsideDir(p, home)) return `~/${path.relative(home, p).split(path.sep).join('/')}`;
    return p;
  };
}

/** @param {any} copy @param {(p: string) => string} show */
function toSkillRecord(copy, show) {
  const d = copy.disclosure;
  return {
    name: copy.name,
    scope: copy.scope,
    path: show(copy.path),
    harnessIds: copy.harnessIds,
    disableModelInvocation: d.disableModelInvocation,
    paths: d.paths,
    tier1: d.tier1,
    tier2: d.tier2,
    tier3: d.tier3,
    danglingReferences: d.danglingReferences,
    ...(d.truncated ? { truncated: true } : {}),
  };
}

/**
 * Collect skill copies, rules budget, and per-harness budget for `cwd`.
 *
 * @param {{ cwd: string, repoOnly: boolean }} opts
 */
async function collectBudgetInputs({ cwd, repoOnly }) {
  const [{ auditRulesBudget }, tiers, budgetMod, manifestMod] = await Promise.all([
    import('../ecosystem/rules.js'),
    import('../ecosystem/skill-tiers.js'),
    import('../ecosystem/skill-budget.js'),
    import('../project-manifest.js'),
  ]);
  const manifest = manifestMod.discoverProjectManifest(cwd, {});
  const projectRoot = manifest.gitRoot || cwd;
  /** @type {any[]} */
  let copies = [];
  if (!repoOnly) {
    const { scanSkills } = await import('../ecosystem/skills.js');
    copies = budgetMod.skillCopiesFromScan(scanSkills({ cwd, measureDisclosure: true }));
  }
  const home = os.homedir();
  /** @type {number | null} */
  let scanTruncatedAt = null;
  if (repoOnly || normalizeFsPath(cwd) !== normalizeFsPath(home)) {
    const ws = tiers.collectWorkspaceSkills({ cwd, containmentRoots: [projectRoot, cwd] });
    copies = copies.concat(ws.skills);
    if (ws.truncated) scanTruncatedAt = ws.limit;
  }
  const rulesBudget = repoOnly ? auditRulesBudget({ homeDir: null, cwd, includeGlobal: false }) : auditRulesBudget({ cwd });
  const budget = budgetMod.computeSkillContextBudget({ rulesBudget, skills: copies });
  return { copies, rulesBudget, budget, manifest, budgetMod, scanTruncatedAt };
}

/**
 * `hm skills --budget [--json|--plain]`.
 *
 * @param {any} ctx
 * @param {string | null} targetCwd
 */
export async function cmdSkillsBudget(ctx, targetCwd) {
  const { flags } = ctx;
  const cwd = targetCwd || process.cwd();
  const { copies, budget, scanTruncatedAt } = await collectBudgetInputs({ cwd, repoOnly: false });
  const truncationNote =
    typeof scanTruncatedAt === 'number'
      ? `Only the first ${scanTruncatedAt} repository skills were measured; totals are lower bounds.`
      : null;
  const show = makeDisplayPath(cwd);
  // One record per real SKILL.md; a skill linked into several roots lists every harness that loads it.
  /** @type {Map<string, any>} */
  const byReal = new Map();
  for (const cp of copies) {
    const k = normalizeFsPath(cp.disclosure.realPath || cp.path);
    const prev = byReal.get(k);
    if (prev) {
      for (const id of cp.harnessIds) if (!prev.harnessIds.includes(id)) prev.harnessIds.push(id);
    } else {
      byReal.set(k, { ...cp, harnessIds: [...cp.harnessIds] });
    }
  }
  const skills = [...byReal.values()].map((cp) => toSkillRecord(cp, show));
  if (flags.has('--json')) {
    const harnesses = budget.harnesses.map((h) => ({
      ...h,
      alwaysLoaded: { ...h.alwaysLoaded, skillImports: h.alwaysLoaded.skillImports.map((s) => ({ ...s, path: show(s.path) })) },
      topOffenders: {
        alwaysLoaded: h.topOffenders.alwaysLoaded.map((o) => ({ ...o, path: o.path ? show(o.path) : null })),
        onDemand: h.topOffenders.onDemand.map((o) => ({ ...o, path: o.path ? show(o.path) : null })),
      },
    }));
    console.log(
      JSON.stringify(
        { schemaVersion: JSON_SCHEMA_VERSION, ...budget, truncated: truncationNote !== null, harnesses, skills },
        null,
        2
      )
    );
    return;
  }
  if (truncationNote) console.error(`warning: ${truncationNote}`);
  if (isPlainMode(ctx)) {
    writePlainRecords(
      budget.harnesses.map((h) => [
        h.harness,
        h.alwaysLoaded.totalTokens,
        h.alwaysLoaded.rulesTokens,
        h.alwaysLoaded.skillDescriptionTokens,
        h.alwaysLoaded.skillCount,
        h.onDemand.totalTokens,
        h.status,
      ])
    );
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Skills & Rules Context Budget'))}\n`);
  if (budget.harnesses.length === 0) {
    console.log(c.gray('  No skills or startup instruction files found.\n'));
    return;
  }
  const widths = allocateColumnWidths(
    cols,
    [
      { key: 'harness', min: 10, max: 22, flex: true, weight: 1.5 },
      { key: 'always', min: 8, max: 10, weight: 0.4 },
      { key: 'rules', min: 7, max: 9, weight: 0.3 },
      { key: 'desc', min: 7, max: 9, weight: 0.3 },
      { key: 'ondemand', min: 9, max: 11, weight: 0.4 },
      { key: 'status', min: 6, max: 8, weight: 0.3 },
    ],
    2,
    1
  );
  console.log(
    formatTableRow(
      [c.bold('HARNESS'), c.bold('ALWAYS'), c.bold('RULES'), c.bold('SKILLS'), c.bold('ON-DEMAND'), c.bold('STATUS')],
      widths,
      2,
      1
    )
  );
  console.log(c.gray(dividerLine(cols)));
  for (const h of budget.harnesses) {
    const status = h.status === 'error' ? c.red('high') : h.status === 'warn' ? c.yellow('warn') : c.green('ok');
    console.log(
      formatTableRow(
        [
          c.cyan(cleanSingleLine(h.harness)),
          `~${h.alwaysLoaded.totalTokens}`,
          `~${h.alwaysLoaded.rulesTokens}`,
          `~${h.alwaysLoaded.skillDescriptionTokens}`,
          `~${h.onDemand.totalTokens}`,
          status,
        ],
        widths,
        2,
        1
      )
    );
    const notes = [`${h.alwaysLoaded.skillCount} auto-invocable skill(s)`];
    if (h.onDemand.conditionalSkillCount) notes.push(`${h.onDemand.conditionalSkillCount} paths-scoped`);
    if (h.onDemand.disabledSkillCount) notes.push(`${h.onDemand.disabledSkillCount} disable-model-invocation`);
    if (h.alwaysLoaded.alwaysApplyRules) notes.push(`${h.alwaysLoaded.alwaysApplyRules} alwaysApply rule(s)`);
    if (h.alwaysLoaded.skillImports.length) notes.push(`${h.alwaysLoaded.skillImports.length} @import skill pull(s)`);
    for (const l of wrapIndentedText(notes.join(' · '), cols, { indent: 4, continuationIndent: 6, style: c.gray })) console.log(l);
    for (const o of h.topOffenders.alwaysLoaded.slice(0, 3)) {
      const text = `startup ~${o.estimatedTokens} tok  ${o.kind}  ${cleanSingleLine(o.name)}`;
      for (const l of wrapIndentedText(text, cols, { indent: 4, continuationIndent: 6, style: c.gray })) console.log(l);
    }
  }
  console.log('');
  console.log(
    c.gray(
      `  ALWAYS = startup rules + auto-invocable skill descriptions (warn >= ${budget.thresholds.warnTokens}, high >= ${budget.thresholds.errorTokens} tok). ON-DEMAND = SKILL.md bodies + references/ + scripts/.`
    )
  );
  console.log(c.gray('  Run `hm skills lint` to check progressive-disclosure limits.\n'));
}

/**
 * Run the repo-only progressive-disclosure lint for `cwd`.
 *
 * @param {{ cwd: string, strict?: boolean }} opts
 */
export async function runSkillsLint({ cwd, strict = false }) {
  const { copies, rulesBudget, budget, manifest, budgetMod, scanTruncatedAt } = await collectBudgetInputs({ cwd, repoOnly: true });
  const show = makeDisplayPath(cwd, '');
  /** @type {Array<any>} */
  const items = [];
  if (manifest.found && !manifest.valid) {
    items.push({
      key: 'project-manifest-invalid:skills-lint',
      kind: 'project-manifest-invalid',
      severity: 'error',
      title: 'hm.json is invalid; skills lint used default limits',
      subtitle: null,
      detail: (manifest.errors || []).join(' '),
      harness: null,
      path: manifest.path,
      line: 1,
    });
  }
  const limits = budgetMod.resolveSkillLimits(manifest.valid ? manifest.manifest?.skills : null);
  items.push(...budgetMod.lintSkillDisclosure({ skills: copies, rulesBudget, budget, limits, displayPath: show, scanTruncatedAt }));
  const safeItems = items.map((it) => ({
    ...it,
    title: redactSecretsText(String(it.title || '')),
    detail: redactSecretsText(String(it.detail || '')),
    ...(typeof it.brokenLink === 'string' ? { brokenLink: redactSecretsText(it.brokenLink) } : {}),
    path: it.path ? show(it.path) : null,
  }));
  const summary = budgetMod.summarizeSkillLint(safeItems, { strict });
  return { cwd, limits, summary, items: safeItems, skillCount: budget.totals.skills };
}

/**
 * `hm skills lint [--ci] [--strict] [--cwd <dir>] [--json]`. Exit code 1 on errors (and on warnings with `--strict`).
 *
 * @param {any} ctx
 * @param {string | null} targetCwd
 */
export async function cmdSkillsLint(ctx, targetCwd) {
  const { flags, positional } = ctx;
  if (positional.length > 1) {
    throw new CliError('`hm skills lint` takes no positional arguments.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Run `hm skills lint [--ci] [--strict] [--cwd <dir>] [--json]`.',
    });
  }
  const strict = flags.has('--strict');
  const result = await runSkillsLint({ cwd: targetCwd || process.cwd(), strict });
  process.exitCode = result.summary.exitCode;
  if (flags.has('--json')) {
    console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, mode: 'skills-lint', strict, ...result }, null, 2));
    return;
  }
  if (isPlainMode(ctx)) {
    writePlainRecords(result.items.map((it) => [it.severity, it.kind, it.path || null, it.line || null, it.title]));
    return;
  }
  if (isQuietMode(ctx)) {
    for (const it of result.items) {
      if (it.severity === 'error' || (strict && it.severity === 'warn')) {
        console.error(`[${cleanSingleLine(it.kind)}] ${cleanSingleLine(it.title)}`);
      }
    }
    return;
  }
  const cols = resolveCliColumns();
  console.log(`\n${c.bold(c.cyan('Skills Progressive-Disclosure Lint'))}\n`);
  for (const it of result.items) {
    const tag = it.severity === 'error' ? c.red('[ERROR]') : it.severity === 'warn' ? c.yellow('[WARN]') : c.gray('[INFO]');
    for (const l of wrapIndentedText(cleanSingleLine(it.title), cols, { indent: 2, continuationIndent: 4, prefix: `${tag} ` })) {
      console.log(l);
    }
    for (const l of wrapIndentedText(cleanSingleLine(it.detail), cols, { indent: 4, continuationIndent: 4, style: c.gray })) {
      console.log(l);
    }
  }
  const s = result.summary;
  const verdict = s.ok ? c.green('PASS') : c.red('FAIL');
  console.log(
    `${result.items.length ? '\n' : ''}  ${verdict} · ${result.skillCount} skill(s) · ${s.errors} error(s) · ${s.warnings} warning(s)${strict ? ' · --strict' : ''}\n`
  );
}
