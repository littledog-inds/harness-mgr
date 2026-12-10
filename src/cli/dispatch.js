import fs from 'node:fs';
import path from 'node:path';
import { setDefaultNetworkTimeoutMs, parseTimeoutDurationMs, validateEnvTimeout } from '../net.js';
import {
  parseCliArgs,
  resolveRootUpdateAlias,
  setNoInputMode,
  findCommandSpec,
  validateStartupOptions,
  validateFlagsForSpec,
  createUnknownCommandError,
  printCommandHelp,
  printHelp,
  cleanSingleLine,
  isDumbTerminal,
  CliError,
  DUMB_TERMINAL_FALLBACK_HINT,
} from './shared.js';
import { deleteRemoteEnv, getRemoteDisableReason, isRemoteControlEnvOn, parseRemoteTtl } from '../remote/policy.js';
import {
  loadStatus,
  loadDoctor,
  loadPackages,
  loadLaunch,
  loadWorkspace,
  loadEcosystem,
  loadConfig,
  loadBackup,
  loadDotfiles,
  loadLog,
  loadBugReport,
  loadRemote,
  loadCompletion,
  loadTui,
} from './command-loaders.js';

/**
 * Parse argv, resolve the root `--update` alias, and apply non-interactive mode.
 */
export function parseStartupArgs(argv) {
  const parsed = parseCliArgs(argv);
  const { flags } = parsed;
  // Root `hm --update` / `-U` is shorthand for `hm update self` (#254, #517); `hm discover --update` is unaffected.
  const cmd = resolveRootUpdateAlias(parsed.cmd, flags);
  if (cmd !== parsed.cmd) parsed.positional = ['self'];
  parsed.cmd = cmd;
  const noInputEnabled = flags.has('--no-input') || flags.has('--ci');
  setNoInputMode(noInputEnabled);
  if (noInputEnabled) {
    // Propagate non-interactive mode into Git & Git Credential Manager subprocesses (e.g. `hm update --apply --no-input`)
    process.env.GIT_TERMINAL_PROMPT = '0';
    process.env.GCM_INTERACTIVE = 'never';
  }
  return parsed;
}

/**
 * Validate startup arguments and apply the `--timeout` override (or check `HM_TIMEOUT`).
 *
 * @returns {CliError | null}
 */
function resolveStartupError(parsed, isMetaHelpOrVersion) {
  /** @type {CliError | null} */
  let startupError = validateStartupOptions(parsed);

  if (!startupError && parsed.cliTimeoutOverride !== null) {
    const parsedTimeout = parseTimeoutDurationMs(parsed.cliTimeoutOverride);
    if (!parsedTimeout.ok) {
      const safeTimeout = cleanSingleLine(parsed.cliTimeoutOverride);
      startupError = new CliError(
        `Invalid \`--timeout\` value "${safeTimeout}". Use a positive duration such as 10s, 5000ms, or 2m.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Valid range: 100ms to 300s (5m). Example: `hm status --timeout 10s`.',
        }
      );
    } else {
      setDefaultNetworkTimeoutMs(parsedTimeout.ms);
    }
  } else if (!startupError && !isMetaHelpOrVersion) {
    const envTimeout = validateEnvTimeout(process.env);
    if (!envTimeout.ok) {
      const safeEnvTimeout = cleanSingleLine(String(process.env.HM_TIMEOUT ?? ''));
      startupError = new CliError(
        `Invalid \`HM_TIMEOUT\` value "${safeEnvTimeout}". Use a positive duration such as 10s, 5000ms, or 2m.`,
        {
          exitCode: 2,
          code: 'INVALID_OPTION',
          hint: 'Valid range: 100ms to 300s (5m), or override with `--timeout <duration>`.',
        }
      );
    }
  }
  return startupError;
}

const SIGNAL_AWARE_COMMANDS = new Set([
  'status', 'check', 'refresh', 'update', 'discover', 'registry',
  'self-update', 'install', 'desktop', 'ps', 'launch', 'workspace', 'changelog', 'wsl', 'bug-report', 'remote', 'mcp-server', 'dotfiles',
]);

/**
 * Classify a parsed invocation before any config is loaded: startup errors, read-only fast paths,
 * TUI launch, and signal interception.
 */
export function analyzeStartup(parsed) {
  const { cmd, flags, positional } = parsed;
  const isHelpRequest = flags.has('-h') || flags.has('--help') || cmd === 'help';
  const isVersionRequest = flags.has('-v') || flags.has('-V') || flags.has('--version') || cmd === 'version';
  const isMetaHelpOrVersion = isHelpRequest || isVersionRequest;

  const dumbTerminal = isDumbTerminal(process.env, process.stdout);

  // Reject malformed args, flag conflicts, and invalid --limit BEFORE loadConfig()
  // so malformed invocations never migrate or mutate user state.
  const startupError = resolveStartupError(parsed, isMetaHelpOrVersion);

  const resolvedCmdName = cmd ? findCommandSpec(cmd)?.name || null : null;
  const isProjectDoctorFastPath = resolvedCmdName === 'doctor' && flags.has('--project') && !isMetaHelpOrVersion;
  const isDryRunDoctorFix =
    resolvedCmdName === 'doctor' && (flags.has('--fix') || flags.has('--fix-path')) && (flags.has('--dry-run') || flags.has('-n')) && !isMetaHelpOrVersion;
  const isDryRunLaunch =
    resolvedCmdName === 'launch' && (flags.has('--dry-run') || flags.has('-n')) && !isMetaHelpOrVersion;
  const isDryRunSync =
    (resolvedCmdName === 'rules' || resolvedCmdName === 'mcp') &&
    typeof positional[0] === 'string' &&
    positional[0].toLowerCase() === 'sync' &&
    (flags.has('--dry-run') || flags.has('-n')) &&
    !isMetaHelpOrVersion;
  const isReadOnlyCommand = ['bug-report', 'workspace'].includes(resolvedCmdName) && !isMetaHelpOrVersion;
  const isMcpServerReadOnly = resolvedCmdName === 'mcp-server' && !isMetaHelpOrVersion;
  // `hm dotfiles status` and every `--dry-run` are read-only: no startup migration of legacy config directories.
  const isDotfilesReadOnly =
    resolvedCmdName === 'dotfiles' &&
    !isMetaHelpOrVersion &&
    (!['link', 'unlink', 'export'].includes(String(positional[0] || '').toLowerCase()) || flags.has('--dry-run') || flags.has('-n'));
  // `hm remote soak` and `spawn --sandbox` run an isolated child; the parent must not migrate the caller's config either.
  const isIsolatedRemote =
    resolvedCmdName === 'remote' &&
    (String(positional[0] || '').toLowerCase() === 'soak' || flags.has('--sandbox') || flags.has('--scenario'));
  const shouldSkipConfigLoad =
    isMetaHelpOrVersion ||
    isProjectDoctorFastPath ||
    isDryRunDoctorFix ||
    isDryRunLaunch ||
    isDryRunSync ||
    isReadOnlyCommand ||
    isMcpServerReadOnly ||
    isDotfilesReadOnly ||
    isIsolatedRemote ||
    startupError !== null;
  const isPureVersionFastPath = isVersionRequest && !isHelpRequest && startupError === null;

  const willLaunchTui =
    !cmd &&
    !isMetaHelpOrVersion &&
    !dumbTerminal &&
    !flags.has('--no-input') &&
    !flags.has('--json') &&
    !flags.has('--plain') &&
    !flags.has('-q') &&
    !flags.has('--quiet') &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

  const shouldInterceptSignals =
    !isMetaHelpOrVersion &&
    !willLaunchTui &&
    (!cmd ||
      (resolvedCmdName !== null &&
        (SIGNAL_AWARE_COMMANDS.has(resolvedCmdName) ||
          (resolvedCmdName === 'doctor' && (flags.has('--live') || flags.has('--fix') || flags.has('--fix-path'))) ||
          ((resolvedCmdName === 'rules' || resolvedCmdName === 'mcp') &&
            typeof positional[0] === 'string' &&
            positional[0].toLowerCase() === 'sync'))));

  return {
    isMetaHelpOrVersion,
    dumbTerminal,
    startupError,
    resolvedCmdName,
    isProjectDoctorFastPath,
    isMcpServerReadOnly,
    shouldSkipConfigLoad,
    isPureVersionFastPath,
    willLaunchTui,
    shouldInterceptSignals,
  };
}

const SELF_UPDATE_TARGETS = new Set(['self', 'hm']);
const HARNESS_UPDATE_FLAGS = ['--all', '--json'];
const SELF_UPDATE_DEPRECATION_NOTICE =
  'hm self-update is deprecated and will be removed in v3.0.0; use "hm update" instead';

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

/** Validate `hm update` against the flags of the route it takes, so `hm update <id> --check` stays an error. */
function validateUpdateRoute(spec, flags, positional) {
  const route = resolveUpdateRoute(flags, positional);
  if (route.self) {
    const { allowedFlags } = findCommandSpec('self-update');
    validateFlagsForSpec({ ...spec, allowedFlags, maxPositionals: 0 }, flags, route.positional);
  } else {
    validateFlagsForSpec({ ...spec, allowedFlags: HARNESS_UPDATE_FLAGS }, flags, positional);
  }
  return route;
}

function warnSelfUpdateDeprecated(flags) {
  if (process.env.HM_NO_DEPRECATION === '1') return;
  if (['--json', '--plain', '-q', '--quiet'].some((f) => flags.has(f))) return;
  process.stderr.write(`${SELF_UPDATE_DEPRECATION_NOTICE}\n`);
}

/**
 * Handle `help`, `--help`, and `--version`.
 *
 * @returns {boolean} true when the invocation was fully handled.
 */
export function runHelpOrVersion(ctx, cmd) {
  const { flags, positional } = ctx;
  if (cmd === 'help') {
    validateFlagsForSpec(findCommandSpec('help'), flags);
    const topic = positional[0];
    if (topic) {
      const targetSpec = findCommandSpec(topic);
      if (!targetSpec) {
        throw createUnknownCommandError(topic);
      }
      printCommandHelp(targetSpec);
      return true;
    }
    if (flags.has('-h') || flags.has('--help')) {
      printCommandHelp(findCommandSpec('help'));
    } else {
      printHelp();
    }
    return true;
  }

  if (flags.has('-h') || flags.has('--help')) {
    if (cmd) {
      const targetSpec = findCommandSpec(cmd);
      if (targetSpec) {
        printCommandHelp(targetSpec);
        return true;
      }
      throw createUnknownCommandError(cmd);
    }
    printHelp();
    return true;
  }

  if (flags.has('-v') || flags.has('-V') || flags.has('--version') || cmd === 'version') {
    if (cmd === 'version') {
      validateFlagsForSpec(findCommandSpec('version'), flags, positional);
    }
    console.log(`hm v${ctx.appVersion}`);
    return true;
  }

  return false;
}

/**
 * Map `--remote-*` startup flags to `runTui` options; empty when no remote flag was passed.
 */
function remoteControlOptions(ctx) {
  const { flags } = ctx;
  const remoteEnabled =
    flags.has('--remote-control') ||
    flags.has('--remote-http') ||
    flags.has('--remote-lan') ||
    Boolean(ctx.cliRemoteListen);
  const hasAnyRemoteFlags =
    remoteEnabled ||
    flags.has('--remote-readonly') ||
    flags.has('--remote-allow-insecure-lan') ||
    Boolean(ctx.cliRemoteTlsCert) ||
    Boolean(ctx.cliRemoteTlsKey) ||
    Boolean(ctx.cliRemoteTtl);
  if (hasAnyRemoteFlags || isRemoteControlEnvOn(process.env)) {
    const reason = getRemoteDisableReason();
    if (reason) throw new CliError(reason, { exitCode: 2, code: 'REMOTE_DISABLED' });
  }
  if (!hasAnyRemoteFlags) return {};
  const ttlMs = ctx.cliRemoteTtl ? parseRemoteTtl(ctx.cliRemoteTtl) : null;
  if (ctx.cliRemoteTtl && !ttlMs) {
    throw new CliError(`Invalid --remote-ttl value "${cleanSingleLine(ctx.cliRemoteTtl)}". Use e.g. 30m or 8h (max 7d).`, {
      exitCode: 2,
      code: 'INVALID_OPTION',
    });
  }
  return {
    remoteControl: {
      enabled: remoteEnabled,
      http: flags.has('--remote-http') || flags.has('--remote-lan') || Boolean(ctx.cliRemoteListen),
      lan: flags.has('--remote-lan'),
      allowInsecureLan: flags.has('--remote-allow-insecure-lan'),
      listen: ctx.cliRemoteListen || null,
      readonly: flags.has('--remote-readonly'),
      tlsCert: ctx.cliRemoteTlsCert || null,
      tlsKey: ctx.cliRemoteTlsKey || null,
      ttlMs,
    },
  };
}

/**
 * Cheap pre-filter: on POSIX, shadowing needs `hm` or `harness-mgr` in two PATH directories. The full check
 * loads the Doctor module tree, which a clean machine should not pay for on every command.
 * Windows always runs it: one directory can hold `.cmd` and `.ps1` shims for different installs.
 */
export function mayShadowHm(env, platform = process.platform) {
  if (platform === 'win32') return true;
  let found = 0;
  for (const raw of new Set(String(env.PATH || '').split(':'))) {
    const dir = path.resolve(raw);
    if (['hm', 'harness-mgr'].some((name) => fs.existsSync(path.join(dir, name)))) found++;
    if (found > 1) return true;
  }
  return false;
}

/** Skip the import entirely on runs that never warn (#519). Advisory: it must not fail the command. */
async function warnOnPathShadow(ctx, cmdName) {
  if (!process.stderr.isTTY || process.env.HM_NO_PATH_CHECK === '1') return;
  try {
    if (!mayShadowHm(process.env)) return;
    const { maybeWarnPathShadow } = await import('./path-check.js');
    await maybeWarnPathShadow(ctx, cmdName);
  } catch {}
}

/**
 * @feature remote-control
 * @boundary Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands.
 */
export async function dispatchCommand(ctx, cmd, { dumbTerminal, willLaunchTui }) {
  const { flags, positional } = ctx;
  if (!cmd) {
    validateFlagsForSpec(null, flags);
    // Checked before choosing TUI or plain status so a disabled flag never silently falls through.
    const remote = remoteControlOptions(ctx);
    // The TUI reads and then drops these itself; the status fallbacks spawn harness binaries.
    if (!willLaunchTui || dumbTerminal) deleteRemoteEnv(process.env);
    if (dumbTerminal && !flags.has('--json') && !flags.has('--plain') && !flags.has('-q') && !flags.has('--quiet')) {
      process.stderr.write(`${DUMB_TERMINAL_FALLBACK_HINT}\n`);
      await warnOnPathShadow(ctx, 'status');
      const { cmdStatus } = await loadStatus();
      await cmdStatus(ctx, flags.has('--fresh'));
    } else if (willLaunchTui) {
      const { runTui } = await loadTui();
      await runTui({
        iconOverride: ctx.cliIconOverride,
        mouseOverride: ctx.cliMouseOverride,
        themeOverride: ctx.cliThemeOverride,
        viewModeOverride: ctx.cliViewModeOverride,
        flags,
        noColorFlag: ctx.noColor,
        colorFlag: ctx.forceColor,
        ...remote,
      });
    } else {
      await warnOnPathShadow(ctx, 'status');
      const { cmdStatus } = await loadStatus();
      await cmdStatus(ctx, flags.has('--fresh'));
    }
    return;
  }

  const spec = findCommandSpec(cmd);
  if (!spec) {
    throw createUnknownCommandError(cmd);
  }
  // Only `hm remote` needs these; every other command spawns installers or agents that must not see them.
  if (spec.name !== 'remote') deleteRemoteEnv(process.env);

  const updateRoute = spec.name === 'update' ? validateUpdateRoute(spec, flags, positional) : null;
  if (!updateRoute) validateFlagsForSpec(spec, flags, positional);
  ctx.debugLog('dispatch', { command: spec.name, positionalCount: positional.length, flags: [...flags] });

  // A self-update runs its own check afterwards.
  await warnOnPathShadow(ctx, updateRoute?.self ? 'self-update' : spec.name);

  switch (spec.name) {
    case 'status': await (await loadStatus()).cmdStatus(ctx, flags.has('--fresh')); break;
    case 'check': await (await loadStatus()).cmdStatus(ctx, true); break;
    case 'refresh': await (await loadStatus()).cmdRefresh(ctx); break;
    case 'doctor': await (await loadDoctor()).cmdDoctor(ctx); break;
    case 'repair': await (await loadDoctor()).cmdRepair(ctx); break;
    case 'dedupe': await (await loadDoctor()).cmdDedupe(ctx); break;
    case 'clean': await (await loadDoctor()).cmdClean(ctx); break;
    case 'discover': await (await loadPackages()).cmdDiscover(ctx); break;
    case 'registry': await (await loadPackages()).cmdRegistry(ctx); break;
    case 'update': {
      const packages = await loadPackages();
      await (updateRoute?.self ? packages.cmdSelfUpdate(ctx) : packages.cmdUpdate(ctx));
      break;
    }
    case 'install': await (await loadPackages()).cmdInstall(ctx); break;
    case 'desktop': await (await loadStatus()).cmdDesktop(ctx); break;
    case 'ps': await (await loadStatus()).cmdPs(ctx); break;
    case 'launch': await (await loadLaunch()).cmdLaunch(ctx); break;
    case 'workspace': await (await loadWorkspace()).cmdWorkspace(ctx); break;
    case 'ecosystem': await (await loadEcosystem()).cmdEcosystem(ctx); break;
    case 'mcp': await (await loadEcosystem()).cmdMcp(ctx); break;
    case 'mcp-server': await (await loadEcosystem()).cmdMcpServer(ctx); break;
    case 'skills': await (await loadEcosystem()).cmdSkills(ctx); break;
    case 'lsp': await (await loadEcosystem()).cmdLsp(ctx); break;
    case 'rules': await (await loadEcosystem()).cmdRules(ctx); break;
    case 'hooks': await (await loadEcosystem()).cmdHooks(ctx); break;
    case 'sessions':
      if (ctx.flags.has('--usage') || ctx.flags.has('--days')) await (await loadEcosystem()).cmdUsage(ctx);
      else await (await loadStatus()).cmdSessions(ctx);
      break;
    case 'usage': await (await loadEcosystem()).cmdUsage(ctx); break;
    case 'changelog': await (await loadStatus()).cmdChangelog(ctx); break;
    case 'config': await (await loadConfig()).cmdConfig(ctx); break;
    case 'backup': await (await loadBackup()).cmdBackup(ctx); break;
    case 'dotfiles': await (await loadDotfiles()).cmdDotfiles(ctx); break;
    case 'log': await (await loadLog()).cmdLog(ctx); break;
    case 'bug-report': await (await loadBugReport()).cmdBugReport(ctx); break;
    case 'remote': await (await loadRemote()).cmdRemote(ctx); break;
    case 'self-update':
      warnSelfUpdateDeprecated(flags);
      await (await loadPackages()).cmdSelfUpdate(ctx);
      break;
    case 'wsl': await (await loadStatus()).cmdWsl(ctx); break;
    case 'completion': (await loadCompletion()).cmdCompletion(ctx); break;
    default:
      throw createUnknownCommandError(cmd);
  }
}
