import { CliError } from './shared.js';

export function usageError(message, code = 'INVALID_ARG') {
  return new CliError(message, { exitCode: 2, code, hint: "Run 'hm remote --help' for details." });
}

export function validateRemoteTargetSelectors(ctx) {
  const selectors = [];
  if (ctx.cliRemoteUrl) selectors.push('--url');
  if (ctx.cliPid) selectors.push('--pid');
  if (ctx.flags?.has('--session')) selectors.push('--session');
  if (ctx.flags?.has('--session-file')) selectors.push('--session-file');
  if (selectors.length > 1) {
    throw new CliError(
      `Conflicting remote target options \`${selectors[0]}\` and \`${selectors[1]}\` cannot be used together.`,
      {
        exitCode: 2,
        code: 'CONFLICTING_OPTIONS',
        hint: 'Pass at most one remote target selector (`--url`, `--pid`, `--session`, or `--session-file`).',
      }
    );
  }
}

export function validateRemoteSubcommandFlags(sub, flags, ctx) {
  if (flags.has('--remote-allow-mutations')) throw usageError('Blanket remote mutations are disabled.', 'INVALID_OPTION');
  if (sub !== 'doctor' && flags.has('--ssh')) throw usageError('Use --ssh with doctor --fix.', 'INVALID_OPTION');
  if (flags.has('--fix') && sub !== 'doctor' &&
      (sub !== 'serve' || [...flags].some((f) => !['--stdio', '--fix'].includes(f)))) {
    throw usageError('Invalid remote Doctor options.', 'INVALID_OPTION');
  }
  if (sub !== 'spawn' && (flags.has('--sandbox') || (ctx.cliScenario ?? null) !== null)) {
    throw usageError('`--sandbox` and `--scenario` are only valid with `hm remote spawn`.', 'INVALID_OPTION');
  }
  if (sub !== 'push' && (flags.has('--to') || flags.has('--on-drift'))) {
    throw usageError('Use --to and --on-drift only with remote push.');
  }
  if (sub !== 'serve' && flags.has('--receive-push')) throw usageError('Use --receive-push only with remote serve.');
  if (sub !== 'push' && sub !== 'compare' && (flags.has('--dry-run') || flags.has('-n'))) {
    throw usageError('`--dry-run` and `-n` are only valid with `hm remote compare` or `hm remote push`.', 'INVALID_OPTION');
  }
  if (sub !== 'proxy-mcp' && flags.has('--from')) {
    throw usageError('`--from` is only valid with `hm remote proxy-mcp`.', 'INVALID_OPTION');
  }
  if (sub !== 'serve' && flags.has('--stdio')) {
    throw usageError('`--stdio` is only valid with `hm remote serve`.', 'INVALID_OPTION');
  }
}
