import fs from 'node:fs';
import path from 'node:path';
import { IS_WSL } from '../platform.js';
import { isWslInteropDir } from '../inventory-cache.js';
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
  assertVersionFlagIsRootOnly,
  hasHelpFlag,
  hasVersionFlag,
  isUsageErrorInvocation,
  validateFormatOption,
  validateInvocation,
} from './safety.js';
import { WSL_BRIDGED_COMMANDS, WSL_TARGETED_COMMANDS } from './shared/wsl-args.js';

export { resolveUpdateRoute } from './safety.js';
import {
  loadStatus,
  loadDoctor,
  loadPackages,
  loadUpdateNode,
  loadUninstall,
  loadLaunch,
  loadWorkspace,
  loadEcosystem,
  loadConfig,
  loadSetup,
  loadBackup,
  loadDotfiles,
  loadShell,
  loadLog,
  loadBugReport,
  loadTroubleshootReport,
  loadErrors,
  loadRemote,
  loadFleet,
  loadCompletion,
  loadStatusline,
  loadSbom,
  loadRepro,
  loadTelemetry,
  loadTui,
} from './command-loaders.js';
import { recordTelemetryEvent } from '../telemetry.js';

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
  'status', 'check', 'refresh', 'update', 'update-node', 'discover', 'registry', 'data', 'backup',
  'install', 'uninstall', 'desktop', 'ps', 'launch', 'workspace', 'changelog', 'wsl', 'bug-report', 'troubleshoot-report', 'remote', 'fleet', 'mcp-server', 'dotfiles', 'errors', 'sbom', 'repro',
]);

/**
 * Classify a parsed invocation before any config is loaded: startup errors, read-only fast paths,
 * TUI launch, and signal interception.
 */
export function analyzeStartup(parsed) {
  const { cmd, flags, positional } = parsed;
  const isHelpFlag = hasHelpFlag(flags);
  const isHelpRequest = isHelpFlag || cmd === 'help';
  const isVersionRequest = hasVersionFlag(flags) || cmd === 'version';
  const isMetaHelpOrVersion = isHelpRequest || isVersionRequest;

  const dumbTerminal = isDumbTerminal(process.env, process.stdout);

  // Reject malformed args, flag conflicts, and invalid --limit BEFORE loadConfig()
  // so malformed invocations never migrate or mutate user state.
  // `-h` / `--help` always wins: no value, conflict, timeout, or theme error can pre-empt it (#522).
  const startupError = isHelpFlag ? null : resolveStartupError(parsed, isMetaHelpOrVersion);

  const resolvedCmdName = cmd ? findCommandSpec(cmd)?.name || null : null;
  const isProjectDoctorFastPath = resolvedCmdName === 'doctor' && flags.has('--project') && !isMetaHelpOrVersion;
  const isDoctorBundleReadOnly =
    resolvedCmdName === 'doctor' &&
    !isMetaHelpOrVersion &&
    ['export', 'import'].includes(String(positional[0] || '').toLowerCase()) &&
    !flags.has('--merge') &&
    !flags.has('--upload');
  // `hm statusline` (list) and `hm statusline render` only read; render runs on every Claude Code statusline refresh.
  const isStatuslineReadOnly =
    resolvedCmdName === 'statusline' && String(positional[0] || '').toLowerCase() !== 'sync';
  const isReadOnlyCommand =
    (['bug-report', 'troubleshoot-report', 'workspace', 'shell', 'repro', 'data'].includes(resolvedCmdName) || isStatuslineReadOnly) &&
    !isMetaHelpOrVersion;
  const isMcpServerReadOnly = resolvedCmdName === 'mcp-server' && !isMetaHelpOrVersion && !['install', 'uninstall'].includes(positional[0]);
  const isRemoteServeStdio =
    resolvedCmdName === 'remote' && !isMetaHelpOrVersion && String(positional[0] || '').toLowerCase() === 'serve';
  const isFleetListReadOnly =
    resolvedCmdName === 'fleet' && !isMetaHelpOrVersion && ['list', 'ls'].includes(String(positional[0] || '').toLowerCase());
  // `hm dotfiles status` and every `--dry-run` are read-only: no startup migration of legacy config directories.
  const isDotfilesReadOnly =
    resolvedCmdName === 'dotfiles' &&
    !isMetaHelpOrVersion &&
    (!['link', 'unlink', 'export', 'protect'].includes(String(positional[0] || '').toLowerCase()) || flags.has('--dry-run') || flags.has('-n'));
  // `hm remote soak` and `spawn --sandbox` run an isolated child; the parent must not migrate the caller's config either.
  const isIsolatedRemote =
    resolvedCmdName === 'remote' &&
    (String(positional[0] || '').toLowerCase() === 'soak' || flags.has('--sandbox') || flags.has('--scenario'));
  const formatLower = typeof parsed.cliFormat === 'string' ? parsed.cliFormat.trim().toLowerCase() : '';
  // `hm setup --json` / `--format json` (read-only status) never mutates or migrates legacy directories.
  const isSetupReadOnly =
    resolvedCmdName === 'setup' &&
    !isMetaHelpOrVersion &&
    (flags.has('--json') || formatLower === 'json') &&
    !flags.has('--apply-recommended') &&
    !flags.has('--reset');
  // `hm telemetry [status|preview]` is strictly read-only.
  const isTelemetryReadOnly =
    resolvedCmdName === 'telemetry' &&
    !isMetaHelpOrVersion &&
    String(positional[0] || 'status').toLowerCase() !== 'off';
  // `hm backup export --redact` may pause for an opt-in leak audit & confirmation: defer legacy migration until export confirms.
  const isBackupRedactedExport =
    resolvedCmdName === 'backup' &&
    !isMetaHelpOrVersion &&
    String(positional[0] || '').toLowerCase() === 'export' &&
    flags.has('--redact');
  // Previews, update checks, and usage errors must never migrate legacy directories, even from deep inside a handler.
  const isUpdateCheck = (resolvedCmdName === 'update' || resolvedCmdName === 'update-node') && flags.has('--check');
  const isReproReadOnly = resolvedCmdName === 'repro' && !isMetaHelpOrVersion;
  const isWslTargetedInvocation = Boolean(
    resolvedCmdName && WSL_TARGETED_COMMANDS.has(resolvedCmdName) && flags.has('--wsl') && !isMetaHelpOrVersion
  );
  const isReadOnlyInvocation =
    flags.has('--dry-run') ||
    flags.has('-n') ||
    isUpdateCheck ||
    isReproReadOnly ||
    isFleetListReadOnly ||
    startupError !== null ||
    isUsageErrorInvocation(parsed) ||
    isTelemetryReadOnly;
  const shouldSkipConfigLoad =
    isReadOnlyInvocation ||
    isMetaHelpOrVersion ||
    isProjectDoctorFastPath ||
    isDoctorBundleReadOnly ||
    isReadOnlyCommand ||
    isMcpServerReadOnly ||
    isDotfilesReadOnly ||
    isRemoteServeStdio ||
    isFleetListReadOnly ||
    isIsolatedRemote ||
    isSetupReadOnly ||
    isTelemetryReadOnly ||
    isBackupRedactedExport ||
    isWslTargetedInvocation;
  const isPureVersionFastPath = isVersionRequest && !isHelpRequest && startupError === null;

  const willLaunchTui =
    !cmd &&
    !isMetaHelpOrVersion &&
    !dumbTerminal &&
    !flags.has('--no-input') &&
    !flags.has('--ci') &&
    !flags.has('--json') &&
    !flags.has('--plain') &&
    formatLower !== 'json' &&
    formatLower !== 'plain' &&
    !flags.has('-q') &&
    !flags.has('--quiet') &&
    Boolean(process.stdin.isTTY && process.stdout.isTTY);

  const shouldInterceptSignals =
    !isMetaHelpOrVersion &&
    !willLaunchTui &&
    (!cmd ||
      isWslTargetedInvocation ||
      (resolvedCmdName !== null &&
        (SIGNAL_AWARE_COMMANDS.has(resolvedCmdName) ||
          (resolvedCmdName === 'skills' && ['remove', 'replace', 'keep'].includes(positional[0])) ||
          (resolvedCmdName === 'doctor' &&
            (flags.has('--live') ||
              flags.has('--all') ||
              flags.has('--fix') ||
              flags.has('--fix-path') ||
              (typeof positional[0] === 'string' && ['fix', 'export'].includes(positional[0].toLowerCase())))) ||
          ((resolvedCmdName === 'rules' || resolvedCmdName === 'mcp' || resolvedCmdName === 'skills' || resolvedCmdName === 'statusline') &&
            typeof positional[0] === 'string' &&
            positional[0].toLowerCase() === 'sync'))));

  return {
    isHelpFlag,
    isReadOnlyInvocation,
    isMetaHelpOrVersion,
    dumbTerminal,
    startupError,
    resolvedCmdName,
    isProjectDoctorFastPath,
    isMcpServerReadOnly,
    isRemoteServeStdio,
    isWslTargetedInvocation,
    shouldSkipConfigLoad,
    isPureVersionFastPath,
    willLaunchTui,
    shouldInterceptSignals,
  };
}


/**
 * Handle `help`, `--help`, and `--version`.
 *
 * @returns {boolean} true when the invocation was fully handled.
 */
export function runHelpOrVersion(ctx, cmd) {
  const { flags, positional } = ctx;
  if (cmd === 'help') {
    if (!hasHelpFlag(flags)) {
      assertVersionFlagIsRootOnly(cmd, flags);
      validateFlagsForSpec(findCommandSpec('help'), flags, positional);
    }
    const topic = positional[0];
    if (topic) {
      const targetSpec = findCommandSpec(topic);
      if (!targetSpec) {
        throw createUnknownCommandError(topic);
      }
      printCommandHelp(targetSpec);
      return true;
    }
    if (hasHelpFlag(flags)) {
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

  if (hasVersionFlag(flags) || cmd === 'version') {
    assertVersionFlagIsRootOnly(cmd, flags);
    // Keep root text options such as --plain, but apply the version command's JSON contract to every spelling.
    const spec = cmd || flags.has('--json') ? findCommandSpec('version') : null;
    validateFlagsForSpec(spec, flags, cmd ? positional : null);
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
    flags.has('--remote-allow-mutations') ||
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
      allowMutations: flags.has('--remote-allow-mutations'),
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
export function mayShadowHm(env, platform = process.platform, opts = {}) {
  if (platform === 'win32') return true;
  const isWsl = typeof opts.isWsl === 'boolean' ? opts.isWsl : IS_WSL;
  const fsOps = opts.fs || fs;
  let found = 0;
  for (const raw of new Set(String(env.PATH || '').split(':'))) {
    // Guard the resolved directory: `.` or an empty entry can be on a Windows drive.
    const dir = path.posix.resolve(opts.cwd || process.cwd(), raw);
    if (isWslInteropDir(dir, { isWsl })) continue;
    if (['hm', 'harness-mgr'].some((name) => fsOps.existsSync(path.posix.join(dir, name)))) found++;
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
  } catch { /* best-effort advisory warning; never block CLI dispatch */ }
}

/**
 * @feature remote-control
 * @boundary Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands.
 */
export async function dispatchCommand(ctx, cmd, { dumbTerminal, willLaunchTui, skipTelemetryWrite = false }) {
  const { flags, positional } = ctx;
  const maybeRecordCliTelemetry = (commandBucket) => {
    if (
      skipTelemetryWrite ||
      commandBucket === 'telemetry' ||
      commandBucket === 'mcp-server' ||
      flags.has('--dry-run') ||
      flags.has('-n') ||
      (commandBucket === 'doctor' && flags.has('--project'))
    ) {
      return;
    }
    recordTelemetryEvent('command', commandBucket, {
      env: process.env,
      flags,
      noInput: ctx.noInput,
      jsonMode: Boolean(ctx.jsonMode),
    });
  };
  if (!cmd) {
    validateFlagsForSpec(null, flags);
    const rootFormat = validateFormatOption(null, flags, positional, ctx.cliFormat);
    if (rootFormat === 'json') {
      flags.add('--json');
      ctx.jsonMode = true;
    } else if (rootFormat === 'plain') {
      flags.add('--plain');
      ctx.plainMode = true;
    }
    // Checked before choosing TUI or plain status so a disabled flag never silently falls through.
    const remote = remoteControlOptions(ctx);
    // The TUI reads and then drops these itself; the status fallbacks spawn harness binaries.
    if (!willLaunchTui || dumbTerminal) deleteRemoteEnv(process.env);
    if (dumbTerminal && !flags.has('--json') && !flags.has('--plain') && !flags.has('-q') && !flags.has('--quiet')) {
      process.stderr.write(`${DUMB_TERMINAL_FALLBACK_HINT}\n`);
      await warnOnPathShadow(ctx, 'status');
      maybeRecordCliTelemetry('status');
      const { cmdStatus } = await loadStatus();
      await cmdStatus(ctx, flags.has('--fresh'), { fast: !flags.has('--fresh') });
    } else if (willLaunchTui) {
      maybeRecordCliTelemetry('tui');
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
      maybeRecordCliTelemetry('status');
      const { cmdStatus } = await loadStatus();
      await cmdStatus(ctx, flags.has('--fresh'), { fast: !flags.has('--fresh') });
    }
    return;
  }

  const spec = findCommandSpec(cmd);
  if (!spec) {
    throw createUnknownCommandError(cmd);
  }
  // Only `hm remote` and `hm fleet` need these; every other command spawns installers or agents that must not see them.
  if (spec.name !== 'remote' && spec.name !== 'fleet') deleteRemoteEnv(process.env);

  const updateRoute = validateInvocation(spec, flags, positional, ctx.cliScope, ctx.cliFormat);
  if (flags.has('--format') && spec.name !== 'doctor' && spec.name !== 'repro') {
    const normFmt = String(ctx.cliFormat || '').trim().toLowerCase();
    if (normFmt === 'json') {
      flags.add('--json');
      ctx.jsonMode = true;
    } else if (normFmt === 'plain') {
      flags.add('--plain');
      ctx.plainMode = true;
    }
    flags.delete('--format');
  }
  ctx.debugLog('dispatch', { command: spec.name, positionalCount: positional.length, flags: [...flags] });

  // WSL-bridged commands run natively inside the target WSL distro without touching host state (#638).
  if (flags.has('--wsl') && WSL_BRIDGED_COMMANDS.has(spec.name)) {
    const { runWslBridgeCommand } = await import('./wsl-bridge.js');
    await runWslBridgeCommand(spec.name, ctx);
    return;
  }

  // A self-update runs its own check afterwards; WSL-targeted installs/updates never scan host PATH.
  const isWslTargeted = flags.has('--wsl') && WSL_TARGETED_COMMANDS.has(spec.name);
  if (!isWslTargeted) {
    await warnOnPathShadow(ctx, updateRoute?.self ? 'self-update' : spec.name);
  }
  const isConfigTelemetryOff =
    spec.name === 'config' &&
    ['telemetry', 'telemetryenabled', 'telemetry-enabled'].includes(String(positional[0] || '').toLowerCase()) &&
    ['off', 'false'].includes(String(positional[1] || '').toLowerCase());
  if (!isConfigTelemetryOff && !isWslTargeted) {
    maybeRecordCliTelemetry(spec.name);
  }

  switch (spec.name) {
    case 'status': await (await loadStatus()).cmdStatus(ctx, flags.has('--fresh')); break;
    case 'check': await (await loadStatus()).cmdStatus(ctx, true); break;
    case 'refresh': await (await loadStatus()).cmdRefresh(ctx); break;
    case 'doctor': await (await loadDoctor()).cmdDoctor(ctx); break;
    case 'repair': await (await loadDoctor()).cmdRepair(ctx); break;
    case 'dedupe': await (await loadDoctor()).cmdDedupe(ctx); break;
    case 'clean': await (await loadDoctor()).cmdClean(ctx); break;
    case 'discover': await (await loadPackages()).cmdDiscover(ctx); break;
    case 'data': await (await import('./data.js')).cmdData(ctx); break;
    case 'registry': await (await loadPackages()).cmdRegistry(ctx); break;
    case 'update': {
      const packages = await loadPackages();
      await (updateRoute?.self ? packages.cmdSelfUpdate(ctx) : packages.cmdUpdate(ctx));
      break;
    }
    case 'update-node': await (await loadUpdateNode()).cmdUpdateNode(ctx); break;
    case 'install': await (await loadPackages()).cmdInstall(ctx); break;
    case 'uninstall': await (await loadUninstall()).cmdUninstall(ctx); break;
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
    case 'statusline': await (await loadStatusline()).cmdStatusline(ctx); break;
    case 'sessions':
      if (ctx.flags.has('--usage') || ctx.flags.has('--days')) await (await loadEcosystem()).cmdUsage(ctx);
      else await (await loadStatus()).cmdSessions(ctx);
      break;
    case 'usage': await (await loadEcosystem()).cmdUsage(ctx); break;
    case 'changelog': await (await loadStatus()).cmdChangelog(ctx); break;
    case 'config': await (await loadConfig()).cmdConfig(ctx); break;
    case 'setup': await (await loadSetup()).cmdSetup(ctx); break;
    case 'backup': await (await loadBackup()).cmdBackup(ctx); break;
    case 'undo': await (await loadBackup()).cmdUndo(ctx); break;
    case 'dotfiles': await (await loadDotfiles()).cmdDotfiles(ctx); break;
    case 'shell': await (await loadShell()).cmdShell(ctx); break;
    case 'log': await (await loadLog()).cmdLog(ctx); break;
    case 'errors': await (await loadErrors()).cmdErrors(ctx); break;
    case 'bug-report': await (await loadBugReport()).cmdBugReport(ctx); break;
    case 'troubleshoot-report': await (await loadTroubleshootReport()).cmdTroubleshootReport(ctx); break;
    case 'remote': await (await loadRemote()).cmdRemote(ctx); break;
    case 'fleet': await (await loadFleet()).cmdFleet(ctx); break;
    case 'wsl': await (await loadStatus()).cmdWsl(ctx); break;
    case 'sbom': await (await loadSbom()).cmdSbom(ctx); break;
    case 'repro': await (await loadRepro()).cmdRepro(ctx); break;
    case 'telemetry': await (await loadTelemetry()).cmdTelemetry(ctx); break;
    case 'completion': (await loadCompletion()).cmdCompletion(ctx); break;
    default:
      throw createUnknownCommandError(cmd);
  }
}
