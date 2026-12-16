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
import { getCacheDir, setLegacyMigrationSuspended } from '../src/platform.js';
import {
  getAppVersion,
  createCliContext,
  applyNetworkStartupPolicy,
  cleanSingleLine,
  sanitizeCliErrorText,
  redactMultilineText,
  linkUrl,
  buildBugReportUrl,
  isDebugEnabled,
  CliError,
  renderCliError,
  installCliSignalHandlers,
  isAbortError,
  applyCliAsciiTextMode,
  isExplicitAsciiRequest,
  recordCliFailure,
} from '../src/cli/shared.js';
import { getNodeDeprecationNotice } from '../src/cli/node-deprecation.js';
import { parseStartupArgs, analyzeStartup, runHelpOrVersion, dispatchCommand } from '../src/cli/dispatch.js';

// Startup Node.js >= 20 compatibility check (§4.3)
const nodeMajor = Number(String(process.versions.node || '').split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
  console.error(
    `harness-mgr (hm) requires Node.js >= 20 (detected v${process.versions.node || 'unknown'}). Please upgrade Node.js from https://nodejs.org/ and try again.`
  );
  process.exit(1);
}

const parsed = parseStartupArgs(process.argv.slice(2));
const { cmd, flags, positional } = parsed;

const DEBUG_ENABLED = isDebugEnabled(flags, process.env);

const startup = analyzeStartup(parsed);
const {
  isHelpFlag, isReadOnlyInvocation, isMetaHelpOrVersion, dumbTerminal, resolvedCmdName, isProjectDoctorFastPath, isMcpServerReadOnly,
  isWslTargetedInvocation, shouldSkipConfigLoad, isPureVersionFastPath, willLaunchTui, shouldInterceptSignals,
} = startup;
let { startupError } = startup;
setLegacyMigrationSuspended(isReadOnlyInvocation || isWslTargetedInvocation);

// Run config/cache migration and reload custom themes BEFORE validating `--theme`,
// while keeping `--version` / `--help`, `doctor --project`, and malformed-arg fast paths strictly read-only
// (and guaranteeing `hm doctor --project` performs ZERO reads of user home directories).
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

// Advance notice for the v3.0.0 Node.js baseline (#502): once, on stderr, before any TUI alternate screen.
const deprecation = getNodeDeprecationNotice({
  nodeVersion: process.versions.node,
  flags,
  env: process.env,
  resolvedCmdName,
  isMachineFormat,
  // Help, previews and other read-only paths must not create a cache or a lock.
  cacheDir: shouldSkipConfigLoad ? undefined : getCacheDir(),
});
if (deprecation) {
  // Best effort: a closed stderr pipe (EPIPE) must not fail the command.
  const ignore = () => {};
  process.stderr.once('error', ignore);
  process.stderr.write(`${cErr.yellow(deprecation)}\n`, (err) => {
    if (!err) process.stderr.off('error', ignore);
  });
}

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
    if (!matchedTheme && isHelpFlag) {
      parsed.cliThemeOverride = null;
      ctx.cliThemeOverride = null;
    } else if (!matchedTheme) {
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

const cliAbortController = shouldInterceptSignals ? new AbortController() : null;
const signalHandlers = cliAbortController ? installCliSignalHandlers(cliAbortController) : null;

const ctx = createCliContext(parsed, {
  debugEnabled: DEBUG_ENABLED,
  appVersion: getAppVersion(),
  signal: cliAbortController ? cliAbortController.signal : null,
});

applyNetworkStartupPolicy(parsed, initialConfig, { debugEnabled: DEBUG_ENABLED, debugLog: ctx.debugLog });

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

  if (runHelpOrVersion(ctx, cmd)) return;

  if (!uiConfigured) await ensureThemeAndIconsConfigured();
  if (startupError) throw startupError;

  await dispatchCommand(ctx, cmd, { dumbTerminal, willLaunchTui, skipTelemetryWrite: shouldSkipConfigLoad });

  if (!process.exitCode && !cliAbortController?.signal.aborted && !willLaunchTui) {
    const { isEligibleForCliAutoBackup, maybeRunCliAutoBackup } = await import('../src/cli/backup-auto.js');
    if (isEligibleForCliAutoBackup(ctx, startup, initialConfig, process.env)) {
      await maybeRunCliAutoBackup(ctx, startup, initialConfig);
    }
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
    // Usage errors (exit 2) and read-only fast paths leave no record; every other failure goes to `hm errors` (#675).
    const mayRecord = !isReadOnlyInvocation && !isProjectDoctorFastPath && !isPureVersionFastPath && !isMcpServerReadOnly && !isWslTargetedInvocation;
    if (err instanceof CliError) {
      if (mayRecord && err.exitCode !== 2 && err.exitCode !== 130) recordCliFailure(err, resolvedCmdName, ctx);
      process.exitCode = renderCliError(err, ctx);
      return;
    }
    if (mayRecord) recordCliFailure(err, resolvedCmdName, ctx, 'exception');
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
