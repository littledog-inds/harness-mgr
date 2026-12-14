import { cleanSingleLine, CliError } from './shared.js';

const SKILLS_SYNC_ONLY_FLAGS = ['--all', '--strategy', '--source', '--dry-run', '-n', '--yes', '-y'];

/**
 * Validate `hm skills sync` arguments; returns the skill query (or null for `--all`).
 *
 * @param {any} ctx
 * @returns {string | null}
 */
export function validateSkillsSyncArgs(ctx) {
  const { flags, positional } = ctx;
  for (const f of ['--plain', '--diff', '--budget', '--strict', '--cwd']) {
    if (flags.has(f)) {
      throw new CliError(`Conflicting option \`${f}\` cannot be used with \`hm skills sync\`.`, {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Run `hm skills sync <name> --dry-run` to preview, or `hm skills sync --all --json` for machine-readable results.',
      });
    }
  }
  if (positional.length > 2) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[2])}": \`hm skills sync\` takes one skill name.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
      hint: 'Run `hm skills sync <name>` for one skill, or `hm skills sync --all` for every drifted skill.',
    });
  }
  const name = typeof positional[1] === 'string' && positional[1].trim() ? positional[1].trim() : null;
  const all = flags.has('--all');
  if (name && all) {
    throw new CliError('Conflicting arguments: pass a skill name or `--all`, not both.', {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: `Run \`hm skills sync ${cleanSingleLine(name)}\` or \`hm skills sync --all\`.`,
    });
  }
  if (!name && !all) {
    throw new CliError('`hm skills sync` needs a skill name or `--all`.', {
      exitCode: 2,
      code: 'MISSING_ARG',
      hint: 'Run `hm skills sync <name>` for one skill, or `hm skills sync --all --dry-run` to preview every drifted skill.',
    });
  }
  return name;
}

export function getSkillsMode({ flags, positional }) {
  for (const f of SKILLS_SYNC_ONLY_FLAGS) {
    if (flags.has(f)) {
      throw new CliError(`Option \`${f}\` is only valid with \`hm skills sync\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Run \`hm skills sync ${f === '--all' ? '' : '<name> '}${f}\` or \`hm skills --help\`.`,
      });
    }
  }
  const sub = typeof positional?.[0] === 'string' ? positional[0].toLowerCase() : '';
  const isLint = sub === 'lint';
  if (flags.has('--strict') && !isLint) {
    throw new CliError('Option `--strict` is only valid with `hm skills lint`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Run `hm skills lint --strict`.',
    });
  }
  if (flags.has('--budget') && (isLint || flags.has('--diff'))) {
    throw new CliError(`Option \`--budget\` cannot be combined with ${isLint ? '`hm skills lint`' : '`--diff`'}.`, {
      exitCode: 2,
      code: 'CONFLICTING_OPTIONS',
      hint: 'Run `hm skills --budget` or `hm skills lint` separately.',
    });
  }
  if (flags.has('--cwd') && !isLint && !flags.has('--budget')) {
    throw new CliError('Option `--cwd` is only valid with `hm skills --budget` or `hm skills lint`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Run `hm skills lint --cwd <dir>` or `hm skills --budget --cwd <dir>`.',
    });
  }
  if (isLint) return 'lint';
  return flags.has('--budget') ? 'budget' : 'list';
}
