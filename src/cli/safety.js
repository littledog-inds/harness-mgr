/**
 * Argument-safety checks that run before any scan or mutation (#522): root-only version flags,
 * conflicting destructive selectors, usage-error detection, and read-only preview support.
 */
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, getConfigDir, getLegacyConfigDir, readPlatformEnvVar } from '../platform.js';
import {
  CliError,
  canPromptInteractively,
  cleanSingleLine,
  findCommandSpec,
  isDryRun,
  validateFlagsForSpec,
} from './shared.js';

export function hasHelpFlag(flags) {
  return flags.has('-h') || flags.has('--help');
}

export function hasVersionFlag(flags) {
  return flags.has('-v') || flags.has('-V') || flags.has('--version');
}

/**
 * `-v` / `-V` / `--version` belong to bare `hm` (and `hm version`) only.
 *
 * @throws {CliError} when a version flag accompanies any other subcommand.
 */
export function assertVersionFlagIsRootOnly(cmd, flags) {
  if (!cmd || !hasVersionFlag(flags) || findCommandSpec(cmd)?.name === 'version') return;
  const safeCmd = cleanSingleLine(cmd);
  throw new CliError(`Options \`-v\`, \`-V\`, and \`--version\` cannot be combined with \`hm ${safeCmd}\`.`, {
    exitCode: 2,
    code: 'ROOT_ONLY_OPTION',
    hint: "Run 'hm --version' on its own to print the installed version.",
  });
}

function conflict(message, hint) {
  return new CliError(message, { exitCode: 2, code: 'CONFLICTING_OPTIONS', hint });
}

const SELF_UPDATE_TARGETS = new Set(['self', 'hm']);
const SELF_UPDATE_FLAGS = ['--check', '--dry-run', '-n', '--apply', '--force', '-f', '--yes', '-y', '--json'];
const HARNESS_UPDATE_FLAGS = ['--all', '--dry-run', '-n', '--check', '--json'];

/**
 * Decide whether `hm update` targets hm itself or installed harnesses (#517).
 *
 * @param {Set<string>} flags
 * @param {string[]} positional
 * @returns {{ self: boolean, positional: string[] }} `positional` excludes a consumed `self` / `hm` target.
 */
export function resolveUpdateRoute(flags, positional) {
  const target = positional[0]?.toLowerCase();
  if (target !== undefined && SELF_UPDATE_TARGETS.has(target)) return { self: true, positional: positional.slice(1) };
  const self = target === undefined && !flags.has('--all');
  return { self, positional };
}

function assertNoIdWithAll(spec, flags, positional) {
  if (!flags.has('--all') || positional.length === 0) return;
  throw conflict(
    `Cannot combine a harness <id> with \`--all\` for \`hm ${spec.name}\`.`,
    `Pass either 'hm ${spec.name} <id>' or 'hm ${spec.name} --all', not both.`
  );
}

function assertNoPreviewWithApply(flags) {
  if (!flags.has('--apply')) return;
  if (isDryRun(flags)) {
    throw conflict(
      'Conflicting options `--apply` and `--dry-run` cannot be used together.',
      "Pass either '--dry-run' (or '-n') to preview, or '--apply' to perform the update."
    );
  }
  if (flags.has('--check')) {
    throw conflict(
      'Conflicting options `--apply` and `--check` cannot be used together.',
      "Pass either '--check' to inspect availability, or '--apply' to perform the update."
    );
  }
}

/** Validate `hm update` against the flags of the route it takes (self-update vs target updates). */
function validateUpdateRoute(spec, flags, positional) {
  const route = resolveUpdateRoute(flags, positional);
  if (route.self) {
    validateFlagsForSpec({ ...spec, allowedFlags: SELF_UPDATE_FLAGS, maxPositionals: 0 }, flags, route.positional);
    assertNoPreviewWithApply(flags);
  } else {
    validateFlagsForSpec({ ...spec, allowedFlags: HARNESS_UPDATE_FLAGS, maxPositionals: 1 }, flags, positional);
    assertNoIdWithAll(spec, flags, positional);
  }
  return route;
}

// Check subcommand-specific limits here so startup also skips migration on usage errors.
// Never echo extra values: they can contain private registry or feed URLs.
function checkArgumentCount(args, max, usage) {
  if (args.length <= max) return;
  throw new CliError('Too many arguments.', {
    exitCode: 2,
    code: 'UNEXPECTED_ARG',
    usage,
    hint: usage,
  });
}

/** @param {string[]} args */
function validateConfigArguments(args) {
  const key = args[0]?.toLowerCase();
  const action = args[1]?.toLowerCase();
  if (key === 'show' || key === 'reset' || key === 'purge') {
    return checkArgumentCount(args, 1, `hm config ${key}`);
  }
  if (key === 'pin') return checkArgumentCount(args, 3, 'hm config pin <harness-id> <version|off>');
  if (key === 'keybindings') {
    return checkArgumentCount(args, action === 'reset' ? 2 : 3, 'hm config keybindings [reset|<scope.action> <key|default>]');
  }
  if (key === 'ignore' || key === 'ignored') return checkArgumentCount(args, 3, 'hm config ignore <harness-id> <on|off>');
  if (key === 'skill-pins' || key === 'pinned-skill-overrides') {
    return checkArgumentCount(args, action === 'remove' ? 3 : 2, 'hm config pinned-skill-overrides [clear|remove <skill>]');
  }
  if (key === 'backup-retention' || key === 'backup.retention') {
    return checkArgumentCount(args, 3, 'hm config backup-retention <tier> <count>');
  }
  if (key === 'backup') {
    const sub = action?.trim();
    if (sub === 'retention') return checkArgumentCount(args, 4, 'hm config backup retention <tier> <count>');
    return checkArgumentCount(args, !sub || sub === 'show' ? 2 : 3, 'hm config backup [show|<setting> <value>]');
  }
  if ((key === 'discover' || key === 'discover-feeds' || key?.startsWith('discover.')) && !key.startsWith('discover.feeds.')) {
    const sub = action?.trim();
    return checkArgumentCount(args, sub === 'enable' || sub === 'disable' ? 3 : 2, 'hm config discover [show|reset|enable <id>|disable <id>]');
  }
  checkArgumentCount(args, 2, 'hm config <key> <value>');
}

/** @param {string[]} args */
function validateFeedArguments(args) {
  const sub = (args[1] || 'list').trim().toLowerCase();
  if (sub === 'list') return checkArgumentCount(args, 2, 'hm discover feeds list');
  if (sub === 'add') return checkArgumentCount(args, 4, 'hm discover feeds add <url> [id]');
  if (sub === 'refresh') return checkArgumentCount(args, 3, 'hm discover feeds refresh [id]');
  if (sub === 'remove') return checkArgumentCount(args, 3, 'hm discover feeds remove <id|url>');
  if (sub === 'enable' || sub === 'disable') checkArgumentCount(args, 3, `hm discover feeds ${sub} <id>`);
}

/**
 * Validate flags and positionals for one subcommand, rejecting selectors that would silently widen scope.
 *
 * @returns {{ self: boolean, positional: string[] } | null} the update route for `hm update`, else null.
 * @throws {CliError}
 */
export function validateInvocation(spec, flags, positional, cliScope = undefined) {
  if (spec.name === 'update') return validateUpdateRoute(spec, flags, positional);
  validateFlagsForSpec(spec, flags, positional);
  if (spec.name === 'config') validateConfigArguments(positional);
  if (spec.name === 'discover' && positional[0]?.toLowerCase() === 'feeds') validateFeedArguments(positional);
  if (['install', 'uninstall', 'mcp-server'].includes(spec.name)) {
    const server = spec.name === 'mcp-server';
    const action = server ? positional[0] : positional[0]?.toLowerCase() === 'mcp-hm' ? spec.name : null;
    if (server && !action) validateFlagsForSpec({ ...spec, allowedFlags: ['--session', '--allow-write', '--allow-network'] }, flags, positional);
    if (server && action && !spec.subactions.includes(action)) throw conflict('Unknown mcp-server action.', 'Use install, uninstall or verify.');
    if (action) {
      const allowedFlags = ['--harnesses', '--all-harnesses', '--json'];
      if (action !== 'verify') allowedFlags.push('--dry-run', '-n', '--yes', '-y', '--force', '-f');
      if (action === 'install') allowedFlags.push('--allow-write');
      validateFlagsForSpec({ ...spec, allowedFlags }, flags, positional);
      if (flags.has('--harnesses') && flags.has('--all-harnesses')) throw conflict('Conflicting harness selectors.', 'Use one harness selector.');
    } else if (!server && (flags.has('--allow-write') || (spec.name === 'uninstall' && flags.has('--all-harnesses')))) {
      throw conflict('This option only applies to mcp-hm.', 'Use hm mcp-server --help.');
    }
  }
  if (spec.name === 'bug-report' && flags.has('--scope') && cliScope !== undefined && cliScope !== 'focused' && cliScope !== 'full') {
    throw new CliError('Option `--scope` requires `focused` or `full`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Use `--scope focused` or `--scope full` with `hm bug-report`.',
    });
  }
  if (spec.name === 'setup') {
    if (flags.has('--scope') && cliScope !== undefined && cliScope !== 'hm' && cliScope !== 'harnesses' && cliScope !== 'all') {
      throw new CliError('Option `--scope` for `hm setup` requires `hm`, `harnesses`, or `all`.', {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: 'Use `--scope hm`, `--scope harnesses`, or `--scope all` (default).',
      });
    }
    if (flags.has('--new') && flags.has('--all')) {
      throw conflict(
        'Conflicting options `--new` and `--all` cannot be used together for `hm setup`.',
        "Use 'hm setup --new' for unreviewed recommendations since your last review, or 'hm setup --all' to include previously decided settings."
      );
    }
    if (flags.has('--reset') && (flags.has('--new') || flags.has('--all') || flags.has('--apply-recommended') || flags.has('--scope'))) {
      throw conflict(
        'Option `--reset` cannot be combined with `--new`, `--all`, `--scope`, or `--apply-recommended`.',
        "Run 'hm setup --reset' first, then run 'hm setup'."
      );
    }
  }
  if (spec.name === 'install' && flags.has('--from-snapshot')) {
    if (positional.length > 0) {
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
  }
  if (spec.name === 'repair') assertNoIdWithAll(spec, flags, positional);
  if (spec.name !== 'wsl' || !flags.has('--shutdown')) return null;
  if (flags.has('--stop')) {
    throw conflict(
      'Conflicting options `--stop` and `--shutdown` cannot be used together.',
      "Use 'hm wsl --stop <distro>' for one distro, or 'hm wsl --shutdown' for the whole WSL2 VM."
    );
  }
  if (positional.length > 0) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[0])}": \`hm wsl --shutdown\` stops every distro.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
      hint: "Use 'hm wsl --stop <distro>' to stop one distro.",
    });
  }
  return null;
}

/**
 * Whether bare `hm repair` may ask for (or was given) confirmation. Startup and the handler share this.
 */
export function canConfirmBareRepair(ctx, isInteractive) {
  const { flags } = ctx;
  return Boolean((isInteractive || canPromptInteractively)(ctx)) && (!flags.has('--json') || flags.has('--yes') || flags.has('-y'));
}

/**
 * True when the invocation is certain to end in a usage error, so startup must stay read-only.
 */
export function isUsageErrorInvocation({ cmd, flags, positional, cliScope = null }) {
  if (!cmd) return false;
  const spec = findCommandSpec(cmd);
  if (!spec) return true;
  try {
    assertVersionFlagIsRootOnly(cmd, flags);
    validateInvocation(spec, flags, positional, cliScope);
  } catch {
    return true;
  }
  if (positional.length > 0 || flags.has('--all') || (spec.name === 'install' && flags.has('--from-snapshot'))) return false;
  if (spec.name === 'install' || spec.name === 'uninstall') return true;
  if (spec.name !== 'repair' || isDryRun(flags)) return false;
  return !canConfirmBareRepair({ flags, noInput: flags.has('--no-input') || flags.has('--ci') });
}

function isRealDir(p) {
  try {
    return fs.lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

/**
 * The pre-rename backup store, when it has not been migrated yet. Previews read it in place; the only
 * write is the store lock the restore preview holds while reading (reclaimed if the process dies).
 *
 * @returns {string | null}
 */
export function findPendingLegacyBackupDir(env = process.env) {
  if (readPlatformEnvVar(env, 'HM_BACKUP_DIR', IS_WIN) || readPlatformEnvVar(env, 'HM_CONFIG_DIR', IS_WIN)) return null;
  const dirOpts = { env };
  if (isRealDir(path.join(getConfigDir(dirOpts), 'backups'))) return null;
  const legacyDir = getLegacyConfigDir(dirOpts);
  const legacy = path.join(legacyDir, 'backups');
  return isRealDir(legacyDir) && isRealDir(legacy) ? legacy : null;
}
