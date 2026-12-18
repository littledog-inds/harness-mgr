// CLI handlers for `hm skills split`, `hm skills lazy-load`, and `hm rules lazy-load` (#743).

import fs from 'node:fs';
import path from 'node:path';
import { c, cErr } from '../ansi.js';
import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { isRemoteOrWslUncPath, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { collectWorkspaceSkills } from '../ecosystem/skill-tiers.js';
import { applySkillSplit, planSkillSplit } from '../ecosystem/skill-split.js';
import { applyFrontmatterToggle, planClaudeSkillLazyLoad, planCursorRuleLazyLoad } from '../ecosystem/lazy-load-toggles.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  isDryRun,
  promptConfirm,
  withCliActivity,
} from './shared.js';
import { isQuietMode } from './plain.js';
import { dividerLine, resolveCliColumns } from './layout.js';
import { makeDisplayPath } from './skills-budget.js';
import { redactSecretsText } from '../redaction.js';

const cleanSkillDisplay = (val) => {
  const first = cleanSingleLine(redactSecretsText(String(val ?? ''), { sanitizeUntrustedMetadata: true }));
  return cleanSingleLine(redactSecretsText(first, { sanitizeUntrustedMetadata: true }));
};

/** @param {string} line @param {typeof c} [paint] */
function colorDiffLine(line, paint = c) {
  const safe = cleanSingleLine(line);
  if (line.startsWith('+++') || line.startsWith('---')) return paint.bold(safe);
  if (line.startsWith('@@')) return paint.cyan(safe);
  if (line.startsWith('+')) return paint.green(safe);
  if (line.startsWith('-')) return paint.red(safe);
  return paint.gray(safe);
}

/** @param {string} diffText @param {(line: string) => void} write @param {number} [limit] @param {typeof c} [paint] */
function renderDiffBlock(diffText, write, limit = 80, paint = c) {
  if (!diffText) return;
  const lines = diffText.split('\n');
  for (const line of lines.slice(0, limit)) {
    write(`    ${colorDiffLine(line, paint)}`);
  }
  if (lines.length > limit) {
    write(`    ${paint.gray(`... (${lines.length - limit} more diff line(s) omitted)`)}`);
  }
}

/**
 * Resolve a `<skill>` query (direct local path, workspace skill, or installed skill name) to a local `SKILL.md`.
 *
 * @param {string} query
 * @param {{ cwd: string, source?: string | null }} opts
 * @returns {Promise<{ path: string, name: string }>}
 */
async function resolveSkillTargetPath(query, { cwd, source = null }) {
  const trimmed = String(query || '').trim();
  if (!trimmed) {
    throw new CliError('A skill name or local path is required.', {
      exitCode: 2,
      code: 'MISSING_ARG',
    });
  }
  if (isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(`Refusing remote/UNC/WSL skill path "${cleanSingleLine(trimmed)}".`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }

  // 1. Direct local file or skill directory path.
  const directCandidate = path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed);
  const directRes = resolveLocalPathSafe(directCandidate, { rejectProtectedAuth: true });
  if (directRes.ok && directRes.path) {
    if (directRes.isFile && path.basename(directRes.path).toLowerCase() === 'skill.md') {
      return { path: directRes.path, name: path.basename(path.dirname(directRes.path)) };
    }
    if (directRes.isDirectory) {
      const nested = resolveLocalPathSafe(path.join(directRes.path, 'SKILL.md'), { rejectProtectedAuth: true });
      if (nested.ok && nested.isFile && nested.path) {
        return { path: nested.path, name: path.basename(directRes.path) };
      }
    }
  }

  const lower = trimmed.toLowerCase();
  const sourceLower = typeof source === 'string' && source.trim() ? source.trim().toLowerCase() : null;

  // 2. Workspace skills in `cwd`.
  const cwdReal = resolveLocalPathSafe(cwd, { rejectProtectedAuth: false }).path || cwd;
  const ws = collectWorkspaceSkills({ cwd, containmentRoots: [...new Set([cwd, cwdReal])] });
  const wsMatches = ws.skills.filter((sk) => {
    const dirName = path.basename(path.dirname(sk.path)).toLowerCase();
    const nameMatch = sk.name.toLowerCase() === lower || dirName === lower;
    if (!nameMatch) return false;
    return !sourceLower || sk.scope.toLowerCase().includes(sourceLower);
  });
  if (wsMatches.length > 0) {
    return { path: wsMatches[0].path, name: wsMatches[0].name };
  }

  // 3. Host scanned skills.
  const { scanSkills, resolveSkillByQuery } = await import('../ecosystem/skills.js');
  const skills = scanSkills({ cwd });
  const found = resolveSkillByQuery(skills, trimmed);
  if (!found || found.ambiguous) {
    throw new CliError(
      found?.ambiguous
        ? `Skill query "${cleanSingleLine(trimmed)}" matched multiple skills: ${(found.matches || []).map((m) => cleanSingleLine(m.name)).join(', ')}.`
        : `Skill "${cleanSingleLine(trimmed)}" not found in workspace or local skill directories.`,
      {
        exitCode: 1,
        code: found?.ambiguous ? 'AMBIGUOUS_SKILL' : 'SKILL_NOT_FOUND',
        hint: 'Run `hm skills` to list detected skills, or pass the path to a skill directory or SKILL.md.',
      }
    );
  }
  const sk = found.skill || found;
  const copies = Array.isArray(sk.copyHashes)
    ? sk.copyHashes.filter((cp) => cp && !cp.isDanglingSymlink && typeof cp.path === 'string')
    : [];
  const chosen = sourceLower
    ? copies.find((cp) => String(cp.scope || '').toLowerCase().includes(sourceLower))
    : copies[0];
  const resolvedPath = chosen?.path || sk.path || (Array.isArray(sk.paths) ? sk.paths[0] : null);
  if (!resolvedPath) {
    throw new CliError(`Skill "${cleanSingleLine(sk.name || trimmed)}" has no readable SKILL.md copy.`, {
      exitCode: 1,
      code: 'SKILL_NOT_FOUND',
    });
  }
  return { path: resolvedPath, name: sk.name || trimmed };
}

/**
 * Confirm a non-dry-run mutation: honor `--yes`, reject non-interactive without `--yes`, or prompt interactively.
 *
 * @param {any} ctx
 * @param {string} question
 * @param {() => void} renderPreviewToStderr
 * @returns {Promise<boolean>}
 */
async function confirmMutation(ctx, question, renderPreviewToStderr) {
  const autoYes = Boolean(ctx.flags?.has('--yes') || ctx.flags?.has('-y'));
  if (autoYes) return true;
  const noInput = Boolean(ctx.noInput || ctx.flags?.has('--no-input'));
  if (noInput || !canPromptInteractively(ctx)) {
    const reason = noInput ? 'Interactive input disabled (`--no-input`)' : 'Non-interactive terminal detected';
    throw new CliError(`${reason}; re-run with \`--yes\` (-y) to confirm or \`--dry-run\` (-n) to preview.`, {
      exitCode: 2,
      code: noInput ? 'INTERACTION_DISABLED' : 'CONFIRMATION_REQUIRED',
      hint: 'Pass --yes (-y) to confirm non-interactively, or --dry-run (-n) to preview.',
    });
  }
  renderPreviewToStderr();
  return promptConfirm(question, {
    input: ctx?.stdin || process.stdin,
    output: ctx?.stderr || process.stderr,
    signal: ctx?.signal || null,
  });
}

/**
 * `hm skills split <skill> [--cwd <dir>] [--source <scope>] [--dry-run|-n] [--yes|-y] [--json]`.
 *
 * @param {any} ctx
 * @param {string | null} targetCwd
 */
export async function cmdSkillsSplit(ctx, targetCwd) {
  const { flags, positional } = ctx;
  if (positional.length < 2 || !String(positional[1] || '').trim()) {
    throw new CliError('`hm skills split` requires a skill name or local SKILL.md path.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      hint: 'Run `hm skills split <skill> --dry-run` to preview splitting a monolithic SKILL.md.',
    });
  }
  if (positional.length > 2) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[2])}": \`hm skills split\` takes one skill.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
      hint: 'Run `hm skills split <skill> [--dry-run] [--yes] [--json]`.',
    });
  }

  const cwd = targetCwd || process.cwd();
  const dryRun = isDryRun(flags);
  const jsonMode = Boolean(ctx.jsonMode || flags.has('--json'));
  const show = makeDisplayPath(cwd);
  const target = await resolveSkillTargetPath(positional[1], { cwd, source: ctx.cliSource });

  const { discoverProjectManifest } = await import('../project-manifest.js');
  const manifest = discoverProjectManifest(cwd, {});
  const maxBodyLines = typeof manifest.manifest?.skills?.maxBodyLines === 'number'
    ? manifest.manifest.skills.maxBodyLines
    : undefined;

  const plan = planSkillSplit(target.path, { fallbackName: target.name, maxBodyLines });
  if (plan.status === 'failed') {
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, mode: 'skills-split', ok: false, dryRun, status: 'failed', skill: target.name, path: show(target.path), error: plan.error }, null, 2));
      process.exitCode = 1;
      return;
    }
    throw new CliError(plan.error || 'Failed to plan skill split.', { exitCode: 1, code: 'SKILL_SPLIT_FAILED' });
  }

  /** @type {any} */
  let result = plan;
  if (plan.status === 'planned' && !dryRun) {
    const confirmed = await confirmMutation(
      ctx,
      `Split ${plan.refFiles.length} section(s) from ${cleanSkillDisplay(plan.skillName)}/SKILL.md into references/? [y/N] `,
      () => {
        const err = (l) => process.stderr.write(`${l}\n`);
        err(`\n  ${cErr.bold(cleanSkillDisplay(plan.summary || ''))}`);
        for (const rf of plan.refFiles) {
          err(`    ${cErr.green('+')} ${cleanSingleLine(rf.relPath)} ${cErr.gray(`(${rf.lineCount} lines) — ${rf.readWhen}`)}`);
        }
        renderDiffBlock(plan.diffText || '', err, 60, cErr);
        err('');
      }
    );
    if (!confirmed) {
      result = { ...plan, ok: true, status: 'skipped', reason: 'Declined at the prompt' };
    } else {
      await withCliActivity(ctx, { action: 'skills-sync', targets: [plan.skillName], summary: plan.summary }, async (tracker) => {
        result = await applySkillSplit(plan, { action: 'skills-split', signal: ctx.signal, maxBodyLines });
        tracker.set({
          outcome: result.ok ? 'ok' : 'failed',
          summary: `${result.summary || plan.summary}${result.backupId ? ` (backup ${result.backupId})` : ''}`,
          targets: [plan.skillName],
          ...(result.backupId ? { backupId: result.backupId } : {}),
        });
      });
    }
  }

  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: 'skills-split',
    ok: Boolean(result.ok),
    dryRun,
    status: result.status,
    skill: result.skillName || target.name,
    path: show(result.skillPath || target.path),
    backupId: result.backupId || null,
    summary: result.summary || result.reason || null,
    metrics: result.metrics || null,
    diff: result.diffText || null,
    refFiles: (result.refFiles || []).map((rf) => ({
      slug: rf.slug,
      relPath: rf.relPath,
      title: rf.title,
      readWhen: rf.readWhen,
      lineCount: rf.lineCount,
      estimatedTokens: rf.estimatedTokens,
    })),
    ...(result.createdFiles ? { createdFiles: result.createdFiles } : {}),
    ...(result.verification ? { verification: result.verification } : {}),
    ...(result.lintVerification ? { lintVerification: result.lintVerification } : {}),
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.error ? { error: result.error } : {}),
  };

  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
    if (!payload.ok) process.exitCode = 1;
    return;
  }

  if (!isQuietMode(ctx)) {
    const cols = resolveCliColumns();
    console.log(`\n${c.bold(c.cyan(dryRun ? 'Skill Split (dry-run)' : 'Skill Split'))}`);
    console.log(c.gray(dividerLine(cols)));
    console.log(`  ${c.bold('Skill:')} ${cleanSkillDisplay(payload.skill)} ${c.gray(`(${cleanSkillDisplay(payload.path)})`)}`);
    if (payload.status === 'noop' || payload.status === 'skipped') {
      console.log(`  ${c.gray(cleanSkillDisplay(payload.reason || 'No changes needed.'))}\n`);
    } else {
      console.log(`  ${c.bold('Plan:')}  ${cleanSkillDisplay(payload.summary || '')}`);
      for (const rf of payload.refFiles) {
        console.log(`    ${c.green('+')} ${c.bold(cleanSingleLine(rf.relPath))} ${c.gray(`(${rf.lineCount} lines, ~${rf.estimatedTokens} tok) — ${rf.readWhen}`)}`);
      }
      if (dryRun && payload.diff) {
        console.log('');
        renderDiffBlock(payload.diff, (l) => console.log(l), 80);
      }
      if (payload.backupId) {
        console.log(`  ${c.gray(`Backup snapshot: ${cleanSingleLine(payload.backupId)} (restore with \`hm backup restore ${cleanSingleLine(payload.backupId)}\`)`)}`);
      }
      if (payload.lintVerification) {
        const lv = payload.lintVerification;
        const badge = lv.ok ? c.green('[lint ok]') : c.yellow('[lint warn]');
        console.log(`  ${badge} ${lv.afterBodyLines} body lines · ${lv.referencesFiles} reference file(s) · ${lv.danglingReferences.length} broken link(s)`);
      }
      console.log(dryRun ? `  ${c.gray('Dry-run only — no files were modified.')}\n` : '');
    }
  }

  if (!payload.ok) {
    throw new CliError(payload.error || 'Skill split failed.', { exitCode: 1, code: 'SKILL_SPLIT_FAILED' });
  }
}

/**
 * `hm skills lazy-load <skill> [--disable-model-invocation | --paths <list>] [--cwd <dir>] [--source <scope>] [--dry-run|-n] [--yes|-y] [--json]`.
 *
 * @param {any} ctx
 * @param {string | null} targetCwd
 */
export async function cmdSkillsLazyLoad(ctx, targetCwd) {
  const { flags, positional } = ctx;
  if (flags.has('--disable-model-invocation') && flags.has('--paths')) {
    throw new CliError('Conflicting options `--disable-model-invocation` and `--paths` cannot be combined.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Use `--disable-model-invocation` for manual-only skills, or `--paths "<globs>"` for path-scoped skills.',
    });
  }
  if (positional.length < 2 || !String(positional[1] || '').trim()) {
    throw new CliError('`hm skills lazy-load` requires a skill name or local SKILL.md path.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      hint: 'Run `hm skills lazy-load <skill> --disable-model-invocation --dry-run` or `hm skills lazy-load <skill> --paths "src/**" --dry-run`.',
    });
  }
  if (positional.length > 2) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[2])}": \`hm skills lazy-load\` takes one skill.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
    });
  }

  const cwd = targetCwd || process.cwd();
  const dryRun = isDryRun(flags);
  const jsonMode = Boolean(ctx.jsonMode || flags.has('--json'));
  const show = makeDisplayPath(cwd);
  const target = await resolveSkillTargetPath(positional[1], { cwd, source: ctx.cliSource });
  const mode = flags.has('--paths') ? 'paths' : 'disable-model-invocation';

  const plan = planClaudeSkillLazyLoad(target.path, { mode, paths: ctx.cliPaths, cwd });
  if (plan.status === 'failed') {
    if (jsonMode) {
      console.log(JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, mode: 'skills-lazy-load', ok: false, dryRun, status: 'failed', skill: target.name, path: show(target.path), error: plan.error }, null, 2));
      process.exitCode = 1;
      return;
    }
    throw new CliError(plan.error || 'Failed to plan skill lazy-load toggle.', { exitCode: 1, code: 'LAZY_LOAD_FAILED' });
  }

  /** @type {any} */
  let result = plan;
  if (plan.status === 'planned' && !dryRun) {
    const confirmed = await confirmMutation(
      ctx,
      `Apply lazy-load toggle to ${cleanSkillDisplay(target.name)}/SKILL.md? [y/N] `,
      () => {
        const err = (l) => process.stderr.write(`${l}\n`);
        err(`\n  ${cErr.bold(cleanSkillDisplay(plan.summary || ''))}`);
        renderDiffBlock(plan.diffText || '', err, 60, cErr);
        err('');
      }
    );
    if (!confirmed) {
      result = { ...plan, ok: true, status: 'skipped', reason: 'Declined at the prompt' };
    } else {
      await withCliActivity(ctx, { action: 'skills-sync', targets: [target.name], summary: plan.summary }, async (tracker) => {
        result = await applyFrontmatterToggle(plan, { action: 'skills-lazy-load', signal: ctx.signal });
        tracker.set({
          outcome: result.ok ? 'ok' : 'failed',
          summary: `${result.summary || plan.summary}${result.backupId ? ` (backup ${result.backupId})` : ''}`,
          targets: [target.name],
          ...(result.backupId ? { backupId: result.backupId } : {}),
        });
      });
    }
  }

  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: 'skills-lazy-load',
    toggleMode: result.mode || mode,
    ok: Boolean(result.ok),
    dryRun,
    status: result.status,
    skill: target.name,
    path: show(result.targetPath || target.path),
    backupId: result.backupId || null,
    summary: result.summary || result.reason || null,
    ...(result.paths ? { paths: result.paths } : {}),
    diff: result.diffText || null,
    ...(result.reason ? { reason: result.reason } : {}),
    ...(result.error ? { error: result.error } : {}),
  };

  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
    if (!payload.ok) process.exitCode = 1;
    return;
  }
  if (!isQuietMode(ctx)) {
    const cols = resolveCliColumns();
    console.log(`\n${c.bold(c.cyan(dryRun ? 'Skill Lazy-Load Toggle (dry-run)' : 'Skill Lazy-Load Toggle'))}`);
    console.log(c.gray(dividerLine(cols)));
    console.log(`  ${c.bold('Skill:')} ${cleanSkillDisplay(payload.skill)} ${c.gray(`(${cleanSkillDisplay(payload.path)})`)}`);
    if (payload.status === 'noop' || payload.status === 'skipped') {
      console.log(`  ${c.gray(cleanSkillDisplay(payload.reason || 'No changes needed.'))}\n`);
    } else {
      console.log(`  ${c.bold('Edit:')}  ${cleanSkillDisplay(payload.summary || '')}`);
      if (dryRun && payload.diff) {
        console.log('');
        renderDiffBlock(payload.diff, (l) => console.log(l), 60);
      }
      if (payload.backupId) {
        console.log(`  ${c.gray(`Backup snapshot: ${cleanSingleLine(payload.backupId)}`)}`);
      }
      console.log(dryRun ? `  ${c.gray('Dry-run only — no files were modified.')}\n` : '');
    }
  }
  if (!payload.ok) {
    throw new CliError(payload.error || 'Skill lazy-load toggle failed.', { exitCode: 1, code: 'LAZY_LOAD_FAILED' });
  }
}

/**
 * Resolve one Cursor `.mdc` rule target path (absolute, cwd-relative, or `.cursor/rules/<name>`).
 *
 * @param {string} rawTarget
 * @param {string} cwd
 * @returns {string}
 */
function resolveCursorMdcTarget(rawTarget, cwd) {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed || isRemoteOrWslUncPath(trimmed)) {
    throw new CliError(`Invalid Cursor rule path "${cleanSingleLine(trimmed)}".`, { exitCode: 2, code: 'INVALID_OPTION' });
  }
  const candidates = [
    path.isAbsolute(trimmed) ? trimmed : path.resolve(cwd, trimmed),
    path.join(cwd, '.cursor', 'rules', trimmed),
    trimmed.endsWith('.mdc') ? null : path.join(cwd, '.cursor', 'rules', `${trimmed}.mdc`),
  ].filter(Boolean);
  for (const cand of /** @type {string[]} */ (candidates)) {
    const res = resolveLocalPathSafe(cand, { rejectProtectedAuth: true });
    if (res.ok && res.isFile && res.path && res.path.toLowerCase().endsWith('.mdc')) {
      return res.path;
    }
  }
  throw new CliError(`Cursor .mdc rule "${cleanSingleLine(trimmed)}" not found.`, {
    exitCode: 1,
    code: 'RULE_NOT_FOUND',
    hint: 'Pass a `.cursor/rules/<name>.mdc` path or `--all` to target all eager-loading Cursor rules.',
  });
}

/**
 * `hm rules lazy-load [<file>|--all] [--globs <list>] [--cwd <dir>] [--dry-run|-n] [--yes|-y] [--json]`.
 *
 * @param {any} ctx
 * @param {string | null} targetCwd
 */
export async function cmdRulesLazyLoad(ctx, targetCwd) {
  const { flags, positional } = ctx;
  for (const f of ['--plain', '--budget', '--effective', '--source', '--targets', '--prune', '--on-drift']) {
    if (flags.has(f)) {
      throw new CliError(`Conflicting option \`${f}\` cannot be used with \`hm rules lazy-load\`.`, {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm rules lazy-load [<file>|--all] [--globs <list>] [--dry-run] [--yes] [--json]`.',
      });
    }
  }
  const all = flags.has('--all');
  const rawTarget = typeof positional[1] === 'string' && positional[1].trim() ? positional[1].trim() : null;
  if (positional.length > 2) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[2])}" for \`hm rules lazy-load\`.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
    });
  }
  if (all && rawTarget) {
    throw new CliError('Conflicting arguments: pass a Cursor `.mdc` rule path or `--all`, not both.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
    });
  }
  if (!all && !rawTarget) {
    throw new CliError('`hm rules lazy-load` requires a Cursor `.mdc` rule path or `--all`.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      hint: 'Run `hm rules lazy-load --all --dry-run` or `hm rules lazy-load .cursor/rules/ts.mdc --globs "**/*.ts"`.',
    });
  }

  const cwd = targetCwd || process.cwd();
  const dryRun = isDryRun(flags);
  const jsonMode = Boolean(ctx.jsonMode || flags.has('--json'));
  const show = makeDisplayPath(cwd);

  /** @type {string[]} */
  let rulePaths = [];
  if (rawTarget) {
    rulePaths = [resolveCursorMdcTarget(rawTarget, cwd)];
  } else {
    const { auditRulesBudget } = await import('../ecosystem/rules.js');
    const rb = auditRulesBudget({ homeDir: null, cwd, includeGlobal: false });
    const cursor = rb.harnesses.find((h) => h.harnessId === 'cursor');
    rulePaths = (cursor?.files || [])
      .filter((f) => f.alwaysApply === true && (!Array.isArray(f.globs) || f.globs.length === 0))
      .map((f) => f.path)
      .filter((p) => typeof p === 'string' && fs.existsSync(p));
  }

  const plans = rulePaths.map((rp) => planCursorRuleLazyLoad(rp, { globs: ctx.cliGlobs, cwd }));
  const actionable = plans.filter((p) => p.status === 'planned');
  /** @type {any[]} */
  let results = plans;

  if (actionable.length > 0 && !dryRun) {
    const confirmed = await confirmMutation(
      ctx,
      `Convert ${actionable.length} Cursor rule(s) to alwaysApply: false with globs? [y/N] `,
      () => {
        const err = (l) => process.stderr.write(`${l}\n`);
        err('');
        for (const p of actionable) {
          err(`  ${cErr.bold(cleanSingleLine(p.summary || show(p.targetPath)))}`);
          renderDiffBlock(p.diffText || '', err, 40, cErr);
        }
        err('');
      }
    );
    if (!confirmed) {
      results = plans.map((p) => (p.status === 'planned' ? { ...p, ok: true, status: 'skipped', reason: 'Declined at the prompt' } : p));
    } else {
      await withCliActivity(ctx, { action: 'repair', targets: actionable.map((p) => show(p.targetPath)), summary: `hm rules lazy-load (${actionable.length} file(s))` }, async (tracker) => {
        const applied = [];
        for (const p of plans) {
          applied.push(p.status === 'planned' ? await applyFrontmatterToggle(p, { action: 'rules-lazy-load', signal: ctx.signal }) : p);
        }
        results = applied;
        tracker.set({
          outcome: results.every((r) => r.ok) ? 'ok' : 'failed',
          summary: `hm rules lazy-load: ${results.filter((r) => r.status === 'applied').length} rule(s) updated`,
          targets: results.map((r) => show(r.targetPath || '')).filter(Boolean),
        });
      });
    }
  }

  const ok = results.every((r) => r.ok);
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: 'rules-lazy-load',
    ok,
    dryRun,
    rules: results.map((r) => ({
      path: show(r.targetPath || ''),
      status: r.status,
      ok: Boolean(r.ok),
      summary: r.summary || r.reason || null,
      globs: r.globs || null,
      globsSuggested: Boolean(r.globsSuggested),
      backupId: r.backupId || null,
      diff: r.diffText || null,
      ...(r.reason ? { reason: r.reason } : {}),
      ...(r.error ? { error: r.error } : {}),
    })),
  };

  if (jsonMode) {
    console.log(JSON.stringify(payload, null, 2));
    if (!ok) process.exitCode = 1;
    return;
  }
  if (!isQuietMode(ctx)) {
    const cols = resolveCliColumns();
    console.log(`\n${c.bold(c.cyan(dryRun ? 'Cursor Rules Lazy-Load (dry-run)' : 'Cursor Rules Lazy-Load'))}`);
    console.log(c.gray(dividerLine(cols)));
    if (payload.rules.length === 0) {
      console.log(`  ${c.gray('No eager-loading Cursor .cursor/rules/*.mdc files (alwaysApply: true without globs) found.')}\n`);
    } else {
      for (const r of payload.rules) {
        console.log(`  ${c.bold(`[${r.status}]`)} ${cleanSingleLine(r.path)} ${c.gray(cleanSingleLine(r.summary || ''))}`);
        if (dryRun && r.diff) renderDiffBlock(r.diff, (l) => console.log(l), 40);
        if (r.backupId) console.log(`    ${c.gray(`Backup snapshot: ${cleanSingleLine(r.backupId)}`)}`);
      }
      console.log(dryRun ? `  ${c.gray('Dry-run only — no files were modified.')}\n` : '');
    }
  }
  if (!ok) {
    throw new CliError('One or more Cursor rule lazy-load edits failed.', { exitCode: 1, code: 'LAZY_LOAD_FAILED' });
  }
}
