/**
 * Argument-safety checks that run before any scan or mutation (#522): root-only version flags,
 * conflicting destructive selectors, usage-error detection, and read-only preview support.
 */
import fs from 'node:fs';
import path from 'node:path';
import { cErr } from '../ansi.js';
import { IS_WIN, getConfigDir, getLegacyConfigDir, readPlatformEnvVar } from '../platform.js';
import {
  CliError,
  cleanSingleLine,
  findCommandSpec,
  isDryRun,
  throwMissingArgumentError,
  validateFlagsForSpec,
} from './shared.js';

/**
 * Emit a one-line deprecation notice to stderr unless muted by machine-output/quiet flags or `HM_NO_DEPRECATION=1`.
 *
 * @param {Set<string>} flags
 * @param {string} notice
 * @param {string | null} [cliFormat]
 */
export function warnDeprecated(flags, notice, cliFormat = null) {
  if (process.env.HM_NO_DEPRECATION === '1') return;
  if (['--json', '--plain', '-q', '--quiet'].some((f) => flags?.has?.(f))) return;
  const fmt = typeof cliFormat === 'string' ? cliFormat.trim().toLowerCase() : '';
  if (fmt === 'json' || fmt === 'plain' || fmt === 'github') return;
  process.stderr.write(`${notice}\n`);
}

/**
 * Normalize `hm doctor fix [kind]` and `--fix-path` shorthand (#519, #525); deprecate legacy `--fix`.
 *
 * @param {any} ctx
 */
export function expandFixPathAlias(ctx) {
  const { flags, positional } = ctx;
  if (String(positional[0] || '').toLowerCase() === 'fix') {
    if (flags.has('--fix') || flags.has('--fix-path')) {
      throw conflict('`hm doctor fix` cannot be combined with `--fix` or `--fix-path`.', "Use 'hm doctor fix [kind]' on its own.");
    }
    return { ...ctx, flags: new Set([...flags, '--fix']), positional: positional.slice(1) };
  }
  if (!flags.has('--fix-path')) {
    if (flags.has('--fix')) warnDeprecated(flags, `${cErr.yellow('Warning:')} \`hm doctor --fix\` is deprecated; use \`hm doctor fix\` instead.`, ctx.cliFormat);
    return ctx;
  }
  const conflicts = ['--all', '--fix', '--batch', '--group', '--audit-fixes', '--safe-only', '--project', '--report', '--bug-report', '--live', '--ci', '--strict'].filter((f) => flags.has(f));
  if (conflicts.length > 0 || positional.length > 0) {
    throw conflict(
      `\`--fix-path\` cannot be combined with ${conflicts.length > 0 ? `\`${conflicts[0]}\`` : 'a positional argument'}.`,
      "Run 'hm doctor --fix-path [--dry-run] [--yes]'."
    );
  }
  if (String(ctx.cliFormat || '').trim().toLowerCase() === 'github') {
    throw conflict('`--fix-path` does not support `--format github`.', 'Use `--fix-path` with `--json` or omit `--format`.');
  }
  return { ...ctx, flags: new Set([...flags, '--fix']), positional: ['hm-shadowed'] };
}

export function hasHelpFlag(flags) {
  return flags.has('-h') || flags.has('--help');
}

export function hasVersionFlag(flags) {
  return flags.has('-V') || flags.has('--version');
}

/**
 * `-V` / `--version` belong to bare `hm` (and `hm version`) only (`-v` is `--verbose` in v3.0.0).
 *
 * @throws {CliError} when a version flag accompanies any other subcommand.
 */
export function assertVersionFlagIsRootOnly(cmd, flags) {
  if (!cmd || !hasVersionFlag(flags) || findCommandSpec(cmd)?.name === 'version') return;
  const safeCmd = cleanSingleLine(cmd);
  throw new CliError(`Options \`-V\` and \`--version\` cannot be combined with \`hm ${safeCmd}\`.`, {
    exitCode: 2,
    code: 'ROOT_ONLY_OPTION',
    hint: "Run 'hm --version' (or 'hm -V') on its own to print the installed version.",
  });
}

function conflict(message, hint) {
  return new CliError(message, { exitCode: 2, code: 'CONFLICTING_OPTIONS', hint });
}

const REMOTE_SELECTOR_FLAGS = ['--url', '--pid', '--session', '--session-file'];

/**
 * Validate `--format` values and reject conflicts with `--json` / `--plain` (exit 2, `CONFLICTING_OPTIONS`).
 *
 * @param {import('../types.js').CliCommandSpec | null} spec
 * @param {Set<string>} flags
 * @param {string[]} positional
 * @param {string | null | undefined} cliFormat
 * @returns {string | null}
 */
export function validateFormatOption(spec, flags, positional, cliFormat) {
  if (!flags.has('--format')) return null;
  const raw = typeof cliFormat === 'string' ? cliFormat.trim().toLowerCase() : '';
  const cmdName = spec?.name || null;
  if (cmdName === 'repro') return raw || null;
  if (cmdName === 'doctor') {
    const sub = String(positional?.[0] || '').toLowerCase();
    if (sub === 'export' || sub === 'import') return raw || null;
    if (flags.has('--json') && raw && raw !== 'json') {
      throw conflict(
        `Conflicting options \`--json\` and \`--format ${cleanSingleLine(raw)}\` cannot be used together.`,
        'Use either `--json` or `--format <text|json|github>`.'
      );
    }
    return raw || null;
  }
  const allowsPlain = spec ? spec.allowedFlags.includes('--plain') : true;
  const allowsJson = spec ? spec.allowedFlags.includes('--json') : true;
  const valid = ['text', ...(allowsJson ? ['json'] : []), ...(allowsPlain ? ['plain'] : [])];
  if (!raw || !valid.includes(raw)) {
    throw new CliError(
      `Invalid \`--format\` value "${cleanSingleLine(cliFormat || '')}". Expected one of: ${valid.join(', ')}.`,
      {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Use \`--format ${valid.join('|')}\`.`,
      }
    );
  }
  if (flags.has('--json') && raw !== 'json') {
    throw conflict(
      `Conflicting options \`--json\` and \`--format ${cleanSingleLine(raw)}\` cannot be used together.`,
      `Use either \`--json\` or \`--format ${valid.join('|')}\`.`
    );
  }
  if (flags.has('--plain') && raw !== 'plain') {
    throw conflict(
      `Conflicting options \`--plain\` and \`--format ${cleanSingleLine(raw)}\` cannot be used together.`,
      `Use either \`--plain\` or \`--format ${valid.join('|')}\`.`
    );
  }
  return raw;
}

const SELF_UPDATE_TARGETS = new Set(['self', 'hm']);
const SELF_UPDATE_FLAGS = ['--check', '--dry-run', '-n', '--apply', '--force', '-f', '--yes', '-y', '--json', '--format'];
const HARNESS_UPDATE_FLAGS = ['--all', '--dry-run', '-n', '--check', '--json', '--format'];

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

function validateWslInvocation(spec, flags, positional) {
  const sub = String(positional[0] || '').toLowerCase();
  const isStopSub = sub === 'stop';
  const isShutdownSub = sub === 'shutdown';
  if (flags.has('--stop') && flags.has('--shutdown')) {
    throw conflict(
      'Conflicting options `--stop` and `--shutdown` cannot be used together.',
      "Use 'hm wsl stop <distro>' for one distro, or 'hm wsl shutdown' for the whole WSL2 VM."
    );
  }
  if (flags.has('--scan') && (flags.has('--stop') || flags.has('--shutdown') || isStopSub || isShutdownSub)) {
    throw conflict(
      'Conflicting options: `--scan` cannot be combined with `stop`, `shutdown`, `--stop`, or `--shutdown`.',
      "Run 'hm wsl --scan' to inspect distros, or 'hm wsl stop <distro>' / 'hm wsl shutdown' to stop them."
    );
  }
  if (isStopSub) {
    if (flags.has('--stop') || flags.has('--shutdown')) {
      throw conflict(
        'Conflicting options: `hm wsl stop` cannot be combined with `--stop` or `--shutdown`.',
        "Use 'hm wsl stop <distro>' for one distro, or 'hm wsl shutdown' for the whole WSL2 VM."
      );
    }
    if (positional.length < 2 || !String(positional[1] || '').trim()) {
      throwMissingArgumentError(spec, 'Missing required <distro> for `hm wsl stop <distro>`.');
    }
    return;
  }
  if (isShutdownSub) {
    if (flags.has('--stop') || flags.has('--shutdown')) {
      throw conflict(
        'Conflicting options: `hm wsl shutdown` cannot be combined with `--stop` or `--shutdown`.',
        "Use 'hm wsl shutdown' on its own, or 'hm wsl stop <distro>' for one distro."
      );
    }
    if (positional.length > 1) {
      throw new CliError(`Unexpected argument "${cleanSingleLine(positional[1])}": \`hm wsl shutdown\` stops every distro.`, {
        exitCode: 2,
        code: 'UNEXPECTED_ARG',
        hint: "Use 'hm wsl stop <distro>' to stop one distro.",
      });
    }
    return;
  }
  if (flags.has('--shutdown')) {
    if (positional.length > 0) {
      throw new CliError(`Unexpected argument "${cleanSingleLine(positional[0])}": \`hm wsl --shutdown\` stops every distro.`, {
        exitCode: 2,
        code: 'UNEXPECTED_ARG',
        hint: "Use 'hm wsl stop <distro>' to stop one distro.",
      });
    }
    return;
  }
  if (flags.has('--stop')) {
    if (positional.length > 1) {
      throw new CliError(`Unexpected argument "${cleanSingleLine(positional[1])}": \`hm wsl --stop\` takes at most one distro.`, {
        exitCode: 2,
        code: 'UNEXPECTED_ARG',
        hint: "Use 'hm wsl stop <distro>' to stop one distro.",
      });
    }
    return;
  }
  if (positional.length > 0) {
    throw new CliError(`Unexpected argument "${cleanSingleLine(positional[0])}" for \`hm wsl\`.`, {
      exitCode: 2,
      code: 'UNEXPECTED_ARG',
      usage: spec.usage,
      hint: "Use 'hm wsl', 'hm wsl --scan', 'hm wsl stop <distro>', or 'hm wsl shutdown'.",
    });
  }
}

const SETUP_ADVISOR_FLAGS = ['--scope', '--new', '--all', '--apply-recommended', '--reset'];
const SETUP_EXPORT_FLAGS = ['--out', '--output', '-o', '--profile', '--host', '--only', '--exclude', '--redacted', '--passphrase-file'];

/**
 * Validate flags and positionals for one subcommand, rejecting selectors that would silently widen scope.
 *
 * @returns {{ self: boolean, positional: string[] } | null} the update route for `hm update`, else null.
 * @throws {CliError}
 */
export function validateInvocation(spec, flags, positional, cliScope = undefined, cliFormat = null) {
  if (spec.name === 'update') {
    const route = validateUpdateRoute(spec, flags, positional);
    validateFormatOption(spec, flags, positional, cliFormat);
    return route;
  }
  validateFlagsForSpec(spec, flags, positional);
  if (spec.name === 'config') validateConfigArguments(positional);
  if (spec.name === 'discover' && positional[0]?.toLowerCase() === 'feeds') validateFeedArguments(positional);
  if (['install', 'uninstall', 'mcp-server'].includes(spec.name)) {
    const server = spec.name === 'mcp-server';
    const action = server ? positional[0] : positional[0]?.toLowerCase() === 'mcp-hm' ? spec.name : null;
    if (server && !action) validateFlagsForSpec({ ...spec, allowedFlags: ['--session', '--allow-write', '--allow-network'] }, flags, positional);
    if (server && action && !spec.subactions.includes(action)) throw conflict('Unknown mcp-server action.', 'Use install, uninstall or verify.');
    if (action) {
      const allowedFlags = ['--harnesses', '--all-harnesses', '--json', '--format'];
      if (action !== 'verify') allowedFlags.push('--dry-run', '-n', '--yes', '-y', '--force', '-f');
      if (action === 'install') allowedFlags.push('--allow-write');
      validateFlagsForSpec({ ...spec, allowedFlags }, flags, positional);
      if (flags.has('--harnesses') && flags.has('--all-harnesses')) throw conflict('Conflicting harness selectors.', 'Use one harness selector.');
    } else if (!server && (flags.has('--allow-write') || (spec.name === 'uninstall' && flags.has('--all-harnesses')))) {
      throw conflict('This option only applies to mcp-hm.', 'Use hm mcp-server --help.');
    }
  }
  const format = validateFormatOption(spec, flags, positional, cliFormat);
  if (spec.name === 'bug-report' && flags.has('--scope') && cliScope !== undefined && cliScope !== 'focused' && cliScope !== 'full') {
    throw new CliError('Option `--scope` requires `focused` or `full`.', {
      exitCode: 2,
      code: 'INVALID_OPTION',
      hint: 'Use `--scope focused` or `--scope full` with `hm bug-report`.',
    });
  }
  if (spec.name === 'setup') {
    const sub = String(positional[0] || '').toLowerCase();
    if (sub === 'export') {
      if (positional.length > 2) {
        throw new CliError(`Unexpected argument "${cleanSingleLine(positional[2])}" for \`hm setup export\`.`, {
          exitCode: 2,
          code: 'UNEXPECTED_ARG',
        });
      }
      const badAdvisor = SETUP_ADVISOR_FLAGS.find((f) => flags.has(f));
      if (badAdvisor) {
        throw conflict(
          `Option \`${badAdvisor}\` cannot be used with \`hm setup export\`.`,
          "Run 'hm setup export --help' to see Gold Setup export options."
        );
      }
    } else {
      if (positional.length > 0) {
        throw new CliError(`Unexpected argument "${cleanSingleLine(positional[0])}" for \`hm setup\`.`, {
          exitCode: 2,
          code: 'UNEXPECTED_ARG',
          hint: "Use 'hm setup export' to export a setup bundle, or run 'hm setup --help'.",
        });
      }
      const badExport = SETUP_EXPORT_FLAGS.find((f) => flags.has(f));
      if (badExport) {
        throw conflict(
          `Option \`${badExport}\` belongs to \`hm setup export\`, not \`hm setup\`.`,
          "Run 'hm setup export' with export flags, or 'hm setup' for settings advisor."
        );
      }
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
  }
  if (spec.name === 'clone' && flags.has('--interactive')) {
    const badInteractive = format === 'json' ? '--format json' : ['--json', '--yes', '-y', '--no-input', '--ci'].find((f) => flags.has(f));
    if (badInteractive) {
      throw conflict(
        `Conflicting options \`--interactive\` and \`${badInteractive}\` cannot be used together for \`hm clone\`.`,
        "Pass either '--interactive' for the TUI checklist or '--yes'/'--json' for non-interactive clone."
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
  if (spec.name === 'repair') {
    assertNoIdWithAll(spec, flags, positional);
    if (!flags.has('--all') && positional.length === 0) {
      throwMissingArgumentError(spec, 'Missing required target: pass a harness <id> or `--all` (e.g. `hm repair <id>` or `hm repair --all`).');
    }
  }
  if (spec.name === 'doctor' && String(positional[0] || '').toLowerCase() === 'fix' && (flags.has('--fix') || flags.has('--fix-path'))) {
    throw conflict(
      'Conflicting options: `hm doctor fix` cannot be combined with `--fix` or `--fix-path`.',
      "Use 'hm doctor fix [kind]' on its own, or 'hm doctor --fix-path' for PATH-only repair."
    );
  }
  if (spec.name === 'log' && String(positional[0] || '').toLowerCase() === 'clear' && flags.has('--clear')) {
    throw conflict('Conflicting options: `hm log clear` cannot be combined with `--clear`.', "Use 'hm log clear' on its own.");
  }
  if (spec.name === 'remote') {
    const remoteSub = String(positional[0] || '').toLowerCase();
    if (remoteSub && remoteSub !== 'compare' && (flags.has('--dry-run') || flags.has('-n'))) {
      throw new CliError(
        `Option \`--dry-run\` / \`-n\` is only supported on \`hm remote compare\`, not \`hm remote ${cleanSingleLine(remoteSub)}\`.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Omit `--dry-run` / `-n`, or use `hm remote compare --apply --dry-run` to preview config comparisons.',
        }
      );
    }
    if (flags.has('--wsl')) {
      const remoteSel = REMOTE_SELECTOR_FLAGS.find((f) => flags.has(f));
      if (remoteSel) {
        throw conflict(
          `Conflicting remote target options \`--wsl\` and \`${remoteSel}\` cannot be used together.`,
          'Pass either `--wsl` or a remote target selector (`--url`, `--pid`, `--session`, or `--session-file`), not both.'
        );
      }
    }
  }
  if (spec.name === 'wsl') validateWslInvocation(spec, flags, positional);
  return null;
}

/**
 * True when the invocation is certain to end in a usage error, so startup must stay read-only.
 */
export function isUsageErrorInvocation({ cmd, flags, positional, cliScope = null, cliFormat = null }) {
  if (!cmd) {
    if (flags.has('-h') || flags.has('--help')) return false;
    try {
      validateFlagsForSpec(null, flags);
      validateFormatOption(null, flags, positional, cliFormat);
    } catch {
      return true;
    }
    return false;
  }
  const spec = findCommandSpec(cmd);
  if (!spec) return true;
  try {
    assertVersionFlagIsRootOnly(cmd, flags);
    validateInvocation(spec, flags, positional, cliScope, cliFormat);
  } catch {
    return true;
  }
  if (positional.length > 0 || flags.has('--all') || (spec.name === 'install' && flags.has('--from-snapshot'))) return false;
  if (spec.name === 'install' || spec.name === 'uninstall' || spec.name === 'repair' || spec.name === 'clone') return true;
  return false;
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
