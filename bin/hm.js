#!/usr/bin/env node
import {
  cErr,
  getIconMode,
  setIconMode,
  getTheme,
  setTheme,
  resolveThemeSelection,
  listThemes,
  resolveStreamColorPolicy,
  setColorPolicy,
  setOscProgressEnabled,
} from '../src/ansi.js';
import { loadConfig, loadConfigReadOnly, DEFAULT_CONFIG } from '../src/config.js';
import {
  parseTimeoutDurationMs,
  validateEnvTimeout,
  setDefaultNetworkTimeoutMs,
  setConfigNetworkTimeoutMs,
  setNetworkDebugLogger,
} from '../src/net.js';
import {
  getAppVersion,
  findCommandSpec,
  validateStartupOptions,
  parseCliArgs,
  createCliContext,
  validateFlagsForSpec,
  createUnknownCommandError,
  resolveRootUpdateAlias,
  printCommandHelp,
  printHelp,
  cleanSingleLine,
  sanitizeCliErrorText,
  redactMultilineText,
  linkUrl,
  buildBugReportUrl,
  isDumbTerminal,
  isDebugEnabled,
  setNoInputMode,
  CliError,
  renderCliError,
  DUMB_TERMINAL_FALLBACK_HINT,
  installCliSignalHandlers,
  isAbortError,
  applyCliAsciiTextMode,
  isExplicitAsciiRequest,
} from '../src/cli/shared.js';

// Startup Node.js >= 20 compatibility check (§4.3)
const nodeMajor = Number(String(process.versions.node || '').split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
  console.error(
    `harness-mgr (hm) requires Node.js >= 20 (detected v${process.versions.node || 'unknown'}). Please upgrade Node.js from https://nodejs.org/ and try again.`
  );
  process.exit(1);
}

const parsed = parseCliArgs(process.argv.slice(2));
const { flags, positional } = parsed;
// Root `hm --update` is shorthand for `hm self-update` (#254); `hm discover --update` is unaffected.
const cmd = resolveRootUpdateAlias(parsed.cmd, flags);
parsed.cmd = cmd;
const noInputEnabled = flags.has('--no-input') || flags.has('--ci');
setNoInputMode(noInputEnabled);
if (noInputEnabled) {
  // Propagate non-interactive mode into Git & Git Credential Manager subprocesses (e.g. `hm self-update --apply --no-input`)
  process.env.GIT_TERMINAL_PROMPT = '0';
  process.env.GCM_INTERACTIVE = 'never';
}

const isHelpRequest = flags.has('-h') || flags.has('--help') || cmd === 'help';
const isVersionRequest = flags.has('-v') || flags.has('-V') || flags.has('--version') || cmd === 'version';
const isMetaHelpOrVersion = isHelpRequest || isVersionRequest;

const dumbTerminal = isDumbTerminal(process.env, process.stdout);
const DEBUG_ENABLED = isDebugEnabled(flags, process.env);

// Reject malformed args, flag conflicts, and invalid --limit BEFORE loadConfig()
// so malformed invocations never migrate or mutate user state.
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

// Run config/cache migration and reload custom themes BEFORE validating `--theme`,
// while keeping `--version` / `--help`, `doctor --project`, and malformed-arg fast paths strictly read-only
// (and guaranteeing `hm doctor --project` performs ZERO reads of user home directories).
const resolvedCmdName = cmd ? findCommandSpec(cmd)?.name || null : null;
const isProjectDoctorFastPath = resolvedCmdName === 'doctor' && flags.has('--project') && !isMetaHelpOrVersion;
const isDryRunDoctorFix =
  resolvedCmdName === 'doctor' && flags.has('--fix') && (flags.has('--dry-run') || flags.has('-n')) && !isMetaHelpOrVersion;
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
const shouldSkipConfigLoad =
  isMetaHelpOrVersion ||
  isProjectDoctorFastPath ||
  isDryRunDoctorFix ||
  isDryRunLaunch ||
  isDryRunSync ||
  isReadOnlyCommand ||
  isMcpServerReadOnly ||
  isDotfilesReadOnly ||
  startupError !== null;
const isPureVersionFastPath = isVersionRequest && !isHelpRequest && startupError === null;
const initialConfig = shouldSkipConfigLoad
  ? isPureVersionFastPath || isProjectDoctorFastPath
    ? { ...DEFAULT_CONFIG }
    : loadConfigReadOnly()
  : loadConfig();

// Configure per-stream ANSI color and OSC 9;4 policies BEFORE emitting any output or errors (§1.4, §4.2, #229, #303)
const formatLower = typeof parsed.cliFormat === 'string' ? parsed.cliFormat.trim().toLowerCase() : null;
const isMachineFormat = formatLower === 'json' || formatLower === 'github';
const colorPolicy = resolveStreamColorPolicy({
  flags,
  env: process.env,
  stdout: process.stdout,
  stderr: process.stderr,
  configNoColor: initialConfig.noColor === true,
});
if (isMachineFormat || isMcpServerReadOnly) {
  colorPolicy.stdout = false;
}
if (flags.has('--ci') && !flags.has('--color')) {
  colorPolicy.stdout = false;
  colorPolicy.stderr = false;
}
setColorPolicy(colorPolicy);
setOscProgressEnabled(!flags.has('--ci') && !isMcpServerReadOnly && initialConfig.oscProgress !== false);
setConfigNetworkTimeoutMs(initialConfig.networkTimeout ?? null);

const applyAsciiTextMode = (explicitAscii) =>
  applyCliAsciiTextMode(explicitAscii, { flags, positional, resolvedCmdName, isMetaHelpOrVersion, isMachineFormat, willLaunchTui });

let customThemesReloaded = false;
async function ensureThemeAndIconsConfigured() {
  const shouldSkipCustomThemes = isProjectDoctorFastPath || isPureVersionFastPath || startupError !== null;
  if (!shouldSkipCustomThemes && !customThemesReloaded) {
    const { reloadCustomThemes } = await import('../src/themes.js');
    reloadCustomThemes();
    customThemesReloaded = true;
  }
  if (!startupError && parsed.cliThemeOverride !== null) {
    const allThemes = listThemes();
    const matchedTheme = allThemes.find((t) => t.id === parsed.cliThemeOverride.toLowerCase());
    if (!matchedTheme) {
      const safeVal = cleanSingleLine(parsed.cliThemeOverride);
      startupError = new CliError(`Unknown theme "${safeVal}" for \`--theme\`.`, {
        exitCode: 2,
        code: 'INVALID_OPTION',
        hint: `Run 'hm config theme list' to see all ${allThemes.length} themes.`,
      });
    } else {
      parsed.cliThemeOverride = matchedTheme.id;
      ctx.cliThemeOverride = matchedTheme.id;
    }
  }
  if (isProjectDoctorFastPath) {
    if (!startupError) {
      const envBuiltIn =
        !ctx.cliThemeOverride && typeof process.env.HM_THEME === 'string'
          ? listThemes().find((t) => t.id === process.env.HM_THEME.trim().toLowerCase())
          : null;
      if (ctx.cliThemeOverride || envBuiltIn) {
        setTheme(ctx.cliThemeOverride || envBuiltIn.id);
      }
    }
    const envIcon = String(process.env.HM_ICONS || '').trim().toLowerCase();
    const validEnvIcon = envIcon === 'nerd' || envIcon === 'unicode' || envIcon === 'ascii' ? envIcon : null;
    setIconMode(
      ctx.cliIconOverride ||
        validEnvIcon ||
        (flags.has('--json') || flags.has('--plain') || isMachineFormat || flags.has('--ci') || dumbTerminal || !process.stdout.isTTY
          ? 'ascii'
          : 'unicode')
    );
    applyAsciiTextMode((ctx.cliIconOverride || validEnvIcon) === 'ascii');
    ctx.debugLog('ui', { icons: getIconMode(), theme: getTheme().id });
    return;
  }
  const { resolveIconMode } = await import('../src/fonts.js');
  const resolvedIcons = resolveIconMode(initialConfig.icons, ctx.cliIconOverride, {
    env: process.env,
    isTTY: Boolean(process.stdout.isTTY) && !flags.has('--ci'),
    json: flags.has('--json') || isMachineFormat,
    plain: flags.has('--plain'),
  });
  setIconMode(resolvedIcons.mode);
  applyAsciiTextMode(resolvedIcons.setting === 'ascii');
  const themeSelection = resolveThemeSelection({
    cliTheme: ctx.cliThemeOverride,
    envTheme: process.env.HM_THEME,
    configTheme: initialConfig.theme,
    themes: listThemes(),
  });
  setTheme(themeSelection.theme.id);
  if (themeSelection.warning) {
    ctx.debugLog('theme:fallback', { envTheme: process.env.HM_THEME, fallback: themeSelection.theme.id });
    if (
      !flags.has('--json') &&
      !flags.has('--plain') &&
      !flags.has('-q') &&
      !flags.has('--quiet') &&
      !isMachineFormat &&
      !isMetaHelpOrVersion &&
      !willLaunchTui &&
      startupError === null
    ) {
      process.stderr.write(`${cErr.yellow('Warning:')} ${themeSelection.warning}\n`);
    }
  }
}

const SIGNAL_AWARE_COMMANDS = new Set([
  'status', 'check', 'refresh', 'update', 'discover', 'registry',
  'self-update', 'install', 'desktop', 'ps', 'launch', 'workspace', 'changelog', 'wsl', 'bug-report', 'remote', 'mcp-server', 'dotfiles',
]);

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
        (resolvedCmdName === 'doctor' && (flags.has('--live') || flags.has('--fix'))) ||
        ((resolvedCmdName === 'rules' || resolvedCmdName === 'mcp') &&
          typeof positional[0] === 'string' &&
          positional[0].toLowerCase() === 'sync'))));

const cliAbortController = shouldInterceptSignals ? new AbortController() : null;
const signalHandlers = cliAbortController ? installCliSignalHandlers(cliAbortController) : null;

const ctx = createCliContext(parsed, {
  debugEnabled: DEBUG_ENABLED,
  appVersion: getAppVersion(),
  signal: cliAbortController ? cliAbortController.signal : null,
});

setNetworkDebugLogger(DEBUG_ENABLED ? ctx.debugLog : null);

ctx.debugLog('startup', {
  version: ctx.appVersion,
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  color: colorPolicy.stdout,
  stderrColor: colorPolicy.stderr,
  tty: Boolean(process.stdout.isTTY),
  cmd: cmd || (willLaunchTui ? '(tui)' : 'status'),
  ...(ctx.noInput ? { noInput: true } : {}),
  ...(ctx.cliTimeoutOverride ? { timeout: ctx.cliTimeoutOverride } : {}),
});

/**
 * @feature remote-control
 * @boundary Parses CLI/TUI startup flags, forwards opt-in remote-control server options to runTui, and dispatches subcommands.
 */
async function main() {
  // Help, version, and startup errors return before font/theme setup (#269); explicit ASCII still folds (#331).
  if (isExplicitAsciiRequest(ctx.cliIconOverride, initialConfig.icons)) {
    setIconMode('ascii');
    applyAsciiTextMode(true);
  }
  // `--theme <id>` is validated before any output, including help and version (as in v2.10.0).
  const uiConfigured = parsed.cliThemeOverride !== null;
  if (uiConfigured) await ensureThemeAndIconsConfigured();
  if (startupError) {
    throw startupError;
  }

  if (cmd === 'help') {
    validateFlagsForSpec(findCommandSpec('help'), flags);
    const topic = positional[0];
    if (topic) {
      const targetSpec = findCommandSpec(topic);
      if (!targetSpec) {
        throw createUnknownCommandError(topic);
      }
      printCommandHelp(targetSpec);
      return;
    }
    if (flags.has('-h') || flags.has('--help')) {
      printCommandHelp(findCommandSpec('help'));
    } else {
      printHelp();
    }
    return;
  }

  if (flags.has('-h') || flags.has('--help')) {
    if (cmd) {
      const targetSpec = findCommandSpec(cmd);
      if (targetSpec) {
        printCommandHelp(targetSpec);
        return;
      }
      throw createUnknownCommandError(cmd);
    }
    printHelp();
    return;
  }

  if (flags.has('-v') || flags.has('-V') || flags.has('--version') || cmd === 'version') {
    if (cmd === 'version') {
      validateFlagsForSpec(findCommandSpec('version'), flags, positional);
    }
    console.log(`hm v${ctx.appVersion}`);
    return;
  }

  if (!uiConfigured) await ensureThemeAndIconsConfigured();
  if (startupError) throw startupError;

  if (!cmd) {
    validateFlagsForSpec(null, flags);
    if (dumbTerminal && !flags.has('--json') && !flags.has('--plain') && !flags.has('-q') && !flags.has('--quiet')) {
      process.stderr.write(`${DUMB_TERMINAL_FALLBACK_HINT}\n`);
      const { cmdStatus } = await import('../src/cli/status.js');
      await cmdStatus(ctx, flags.has('--fresh'));
    } else if (willLaunchTui) {
      const { runTui } = await import('../src/tui.js');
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
        Boolean(ctx.cliRemoteTlsKey);
      await runTui({
        iconOverride: ctx.cliIconOverride,
        mouseOverride: ctx.cliMouseOverride,
        themeOverride: ctx.cliThemeOverride,
        viewModeOverride: ctx.cliViewModeOverride,
        flags,
        noColorFlag: ctx.noColor,
        colorFlag: ctx.forceColor,
        ...(hasAnyRemoteFlags
          ? {
              remoteControl: {
                enabled: remoteEnabled,
                http: flags.has('--remote-http') || flags.has('--remote-lan') || Boolean(ctx.cliRemoteListen),
                lan: flags.has('--remote-lan'),
                allowInsecureLan: flags.has('--remote-allow-insecure-lan'),
                listen: ctx.cliRemoteListen || null,
                readonly: flags.has('--remote-readonly'),
                tlsCert: ctx.cliRemoteTlsCert || null,
                tlsKey: ctx.cliRemoteTlsKey || null,
              },
            }
          : {}),
      });
    } else {
      const { cmdStatus } = await import('../src/cli/status.js');
      await cmdStatus(ctx, flags.has('--fresh'));
    }
    return;
  }

  const spec = findCommandSpec(cmd);
  if (!spec) {
    throw createUnknownCommandError(cmd);
  }

  validateFlagsForSpec(spec, flags, positional);
  ctx.debugLog('dispatch', { command: spec.name, positionalCount: positional.length, flags: [...flags] });

  switch (spec.name) {
    case 'status': await (await import('../src/cli/status.js')).cmdStatus(ctx, flags.has('--fresh')); break;
    case 'check': await (await import('../src/cli/status.js')).cmdStatus(ctx, true); break;
    case 'refresh': await (await import('../src/cli/status.js')).cmdRefresh(ctx); break;
    case 'doctor': await (await import('../src/cli/doctor.js')).cmdDoctor(ctx); break;
    case 'repair': await (await import('../src/cli/doctor.js')).cmdRepair(ctx); break;
    case 'dedupe': await (await import('../src/cli/doctor.js')).cmdDedupe(ctx); break;
    case 'clean': await (await import('../src/cli/doctor.js')).cmdClean(ctx); break;
    case 'discover': await (await import('../src/cli/packages.js')).cmdDiscover(ctx); break;
    case 'registry': await (await import('../src/cli/packages.js')).cmdRegistry(ctx); break;
    case 'update': await (await import('../src/cli/packages.js')).cmdUpdate(ctx); break;
    case 'install': await (await import('../src/cli/packages.js')).cmdInstall(ctx); break;
    case 'desktop': await (await import('../src/cli/status.js')).cmdDesktop(ctx); break;
    case 'ps': await (await import('../src/cli/status.js')).cmdPs(ctx); break;
    case 'launch': await (await import('../src/cli/launch.js')).cmdLaunch(ctx); break;
    case 'workspace': await (await import('../src/cli/workspace.js')).cmdWorkspace(ctx); break;
    case 'ecosystem': await (await import('../src/cli/ecosystem.js')).cmdEcosystem(ctx); break;
    case 'mcp': await (await import('../src/cli/ecosystem.js')).cmdMcp(ctx); break;
    case 'mcp-server': await (await import('../src/cli/ecosystem.js')).cmdMcpServer(ctx); break;
    case 'skills': await (await import('../src/cli/ecosystem.js')).cmdSkills(ctx); break;
    case 'lsp': await (await import('../src/cli/ecosystem.js')).cmdLsp(ctx); break;
    case 'rules': await (await import('../src/cli/ecosystem.js')).cmdRules(ctx); break;
    case 'hooks': await (await import('../src/cli/ecosystem.js')).cmdHooks(ctx); break;
    case 'sessions':
      if (ctx.flags.has('--usage') || ctx.flags.has('--days')) await (await import('../src/cli/ecosystem.js')).cmdUsage(ctx);
      else await (await import('../src/cli/status.js')).cmdSessions(ctx);
      break;
    case 'usage': await (await import('../src/cli/ecosystem.js')).cmdUsage(ctx); break;
    case 'changelog': await (await import('../src/cli/status.js')).cmdChangelog(ctx); break;
    case 'config': await (await import('../src/cli/config.js')).cmdConfig(ctx); break;
    case 'backup': await (await import('../src/cli/backup.js')).cmdBackup(ctx); break;
    case 'dotfiles': await (await import('../src/cli/dotfiles.js')).cmdDotfiles(ctx); break;
    case 'log': await (await import('../src/cli/log.js')).cmdLog(ctx); break;
    case 'bug-report': await (await import('../src/cli/bug-report.js')).cmdBugReport(ctx); break;
    case 'remote': await (await import('../src/cli/remote.js')).cmdRemote(ctx); break;
    case 'self-update': await (await import('../src/cli/packages.js')).cmdSelfUpdate(ctx); break;
    case 'wsl': await (await import('../src/cli/status.js')).cmdWsl(ctx); break;
    case 'completion': (await import('../src/cli/completion.js')).cmdCompletion(ctx); break;
    default:
      throw createUnknownCommandError(cmd);
  }
}

main()
  .then(() => {
    const cancelExitCode = signalHandlers?.getCancelExitCode() ?? null;
    if (cancelExitCode !== null || cliAbortController?.signal.aborted) {
      process.exitCode = cancelExitCode ?? 130;
    }
  })
  .catch((err) => {
    const cancelExitCode = signalHandlers?.getCancelExitCode() ?? null;
    if (cancelExitCode !== null || cliAbortController?.signal.aborted || isAbortError(err)) {
      const errExitCode = Number.isInteger(err?.exitCode) ? err.exitCode : null;
      process.exitCode = cancelExitCode ?? errExitCode ?? 130;
      return;
    }
    if (err instanceof CliError) {
      process.exitCode = renderCliError(err, ctx);
      return;
    }
    const ver = ctx.appVersion;
    const safeMsg = sanitizeCliErrorText(err?.message || String(err));
    console.error(cErr.red(`hm v${ver} — Fatal error: ${safeMsg}`));
    if (DEBUG_ENABLED && err?.stack) {
      console.error(cErr.gray(redactMultilineText(err.stack)));
    }
    const safeIssueUrl = sanitizeCliErrorText(buildBugReportUrl(err, cmd)).replace(/[\r\n\x00-\x1f\x7f]+/g, '');
    process.stderr.write(`\nPlease report this bug: ${linkUrl(safeIssueUrl, safeIssueUrl, process.stderr)}\n`);
    console.error(`Or run 'hm bug-report --open' to send full redacted diagnostics.`);
    process.exitCode = 1;
  })
  .finally(() => {
    signalHandlers?.cleanup();
  });
