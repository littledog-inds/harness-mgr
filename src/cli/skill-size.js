import { JSON_SCHEMA_VERSION } from '../json-contracts.js';
import { actOnLargeSkill } from '../skill-size-actions.js';
import { footprintLabel } from '../skill-overlap.js';
import { canPromptInteractively, CliError, promptConfirm } from './shared.js';

export function describeSkillAction(plan) {
  const lines = [`${plan.action} ${plan.skill} (${footprintLabel(plan.footprint)})`];
  if (plan.canonical) lines.push(`Remove directory: ${plan.canonical}`);
  if (plan.removeLinks?.length) lines.push(`Remove links: ${plan.removeLinks.join(', ')}`);
  if (plan.lockFiles?.length) lines.push(`Update: ${plan.lockFiles.join(', ')}`);
  if (plan.replacement) lines.push(`Use ${plan.replacement.kind} skill: ${plan.replacement.name}`);
  if (plan.linkTo?.length) lines.push(`Replacement locations: ${plan.linkTo.join(', ')}`);
  if (plan.action === 'keep') lines.push('Suppress this skill size warning in Doctor.');
  if (plan.error) lines.push(plan.error);
  if (plan.backupId) lines.push(`Backup: ${plan.backupId}`);
  return lines;
}

export async function cmdSkillSizeAction(ctx) {
  try {
    return await runSkillSizeAction(ctx);
  } catch (err) {
    if (err instanceof CliError || err?.name === 'AbortError') throw err;
    throw new CliError(err?.code ? `Skill action failed (${err.code}).` : err.message, { code: 'SKILL_ACTION_FAILED' });
  }
}

const UNSUPPORTED_FLAGS = [
  '--all', '--strategy', '--source', '--diff', '--budget', '--cwd',
  '--strict', '--disable-model-invocation', '--paths', '--plain',
];

async function runSkillSizeAction(ctx) {
  const [action, id, alternative] = ctx.positional;
  for (const flag of UNSUPPORTED_FLAGS) {
    if (ctx.flags.has(flag)) {
      throw new CliError(`Conflicting option \`${flag}\` cannot be used with \`hm skills ${action}\`.`, {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Use hm skills remove <skill>, keep <skill>, or replace <skill> <alternative>.',
      });
    }
  }
  if (ctx.positional.length !== (action === 'replace' ? 3 : 2)) {
    throw new CliError('Use hm skills remove <skill>, keep <skill>, or replace <skill> <alternative>.', { exitCode: 2 });
  }
  const dryRun = ctx.flags.has('--dry-run') || ctx.flags.has('-n');
  const json = ctx.flags.has('--json');
  const opts = { signal: ctx.signal, dryRun: true };
  const preview = await actOnLargeSkill(action, id, alternative, opts);
  if (!dryRun && !ctx.flags.has('--yes') && !ctx.flags.has('-y')) {
    if (json || !canPromptInteractively(ctx)) throw new CliError('Preview with --dry-run or confirm with --yes.', { exitCode: 2 });
    console.error(describeSkillAction(preview).join('\n'));
    if (!await promptConfirm('Apply this skill action? [y/N] ', { signal: ctx.signal })) return;
  }
  const result = dryRun ? preview : await actOnLargeSkill(action, id, alternative, { ...opts, dryRun: false, expected: preview });
  console.log(json ? JSON.stringify({ schemaVersion: JSON_SCHEMA_VERSION, ...result }, null, 2) : describeSkillAction(result).join('\n'));
  if (!result.ok) process.exitCode = 1;
}
