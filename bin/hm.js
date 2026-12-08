#!/usr/bin/env node
import {
  c,
  sanitizeText,
  setIconMode,
  setTheme,
  listThemes,
  setColorEnabled,
  isColorEnabled,
} from '../src/ansi.js';
import { loadConfig, DEFAULT_CONFIG } from '../src/config.js';
import { reloadCustomThemes } from '../src/themes.js';
import { resolveIconMode } from '../src/fonts.js';
import {
  getAppVersion,
  findCommandSpec,
  parseCliArgs,
  createCliContext,
  validateFlagsForSpec,
  printCommandHelp,
  printHelp,
  cleanSingleLine,
  linkUrl,
  buildBugReportUrl,
  isDumbTerminal,
  DUMB_TERMINAL_FALLBACK_HINT,
  installCliSignalHandlers,
  isAbortError,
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
const { flags, cmd, positional } = parsed;

// Configure ANSI color policy BEFORE emitting any output or errors (§1.4, §4.2)
const hasEnvNoColor = Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
const hasEnvForceColor = Boolean(process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0');
const dumbTerminal = isDumbTerminal(process.env, process.stdout);
if (flags.has('--no-color') || hasEnvNoColor || dumbTerminal) {
  setColorEnabled(false);
} else if (flags.has('--color') || hasEnvForceColor) {
  setColorEnabled(true);
} else if (!process.stdout.isTTY) {
  setColorEnabled(false);
} else {
  setColorEnabled(true);
}

const DEBUG_ENABLED =
  flags.has('--debug') ||
  (Boolean(process.env.HM_DEBUG) &&
    process.env.HM_DEBUG !== '0' &&
    process.env.HM_DEBUG.toLowerCase() !== 'false');

if (parsed.cliArgError) {
  console.error(c.red(parsed.cliArgError));
  process.exit(2);
}

if (flags.has('--simple') && flags.has('--full')) {
  console.error(c.red('Conflicting options `--simple` and `--full` cannot be used together.'));
  process.exit(2);
}

const isMetaHelpOrVersion =
  flags.has('-h') ||
  flags.has('--help') ||
  flags.has('-v') ||
  flags.has('-V') ||
  flags.has('--version') ||
  cmd === 'help' ||
  cmd === 'version';

// Run config/cache migration and reload custom themes BEFORE validating `--theme`,
// while keeping `--version` / `--help` fast paths strictly read-only (never migrating live user state).
const initialConfig = isMetaHelpOrVersion ? { ...DEFAULT_CONFIG } : loadConfig();
if (!isMetaHelpOrVersion) {
  reloadCustomThemes();
}

// Validate explicit --theme and --limit option values with POSIX exit code 2 (§1.1, §6.4)
if (parsed.cliThemeOverride !== null) {
  const allThemes = listThemes();
  const matchedTheme = allThemes.find((t) => t.id === parsed.cliThemeOverride.toLowerCase());
  if (!matchedTheme) {
    const safeVal = sanitizeText(parsed.cliThemeOverride).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
    console.error(
      c.red(`Unknown theme "${safeVal}" for \`--theme\`. Run \`hm config theme list\` to see all ${allThemes.length} themes.`)
    );
    process.exit(2);
  }
  parsed.cliThemeOverride = matchedTheme.id;
}

if (parsed.cliLimitOverride !== null) {
  const lowerLim = parsed.cliLimitOverride.toLowerCase();
  if (lowerLim !== 'all' && lowerLim !== '0') {
    const parsedLim = Number(parsed.cliLimitOverride);
    if (!Number.isInteger(parsedLim) || parsedLim < 1) {
      const safeLim = sanitizeText(parsed.cliLimitOverride).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
      console.error(c.red(`Invalid \`--limit\` value "${safeLim}". Use a positive integer or \`all\`.`));
      process.exit(2);
    }
  }
}

const SIGNAL_AWARE_COMMANDS = new Set([
  'status',
  'check',
  'refresh',
  'update',
  'discover',
  'registry',
  'self-update',
  'install',
  'desktop',
  'ps',
  'changelog',
  'wsl',
]);

const willLaunchTui =
  !cmd &&
  !isMetaHelpOrVersion &&
  !dumbTerminal &&
  Boolean(process.stdin.isTTY && process.stdout.isTTY);

const resolvedCmdName = cmd ? findCommandSpec(cmd)?.name || null : null;
const shouldInterceptSignals =
  !isMetaHelpOrVersion &&
  !willLaunchTui &&
  (!cmd || (resolvedCmdName !== null && SIGNAL_AWARE_COMMANDS.has(resolvedCmdName)));

const cliAbortController = shouldInterceptSignals ? new AbortController() : null;
const signalHandlers = cliAbortController ? installCliSignalHandlers(cliAbortController) : null;

const ctx = createCliContext(parsed, {
  debugEnabled: DEBUG_ENABLED,
  appVersion: getAppVersion(),
  signal: cliAbortController ? cliAbortController.signal : null,
});

const resolvedIcons = resolveIconMode(initialConfig.icons, ctx.cliIconOverride);
setIconMode(resolvedIcons.mode);
setTheme(ctx.cliThemeOverride || process.env.HM_THEME || initialConfig.theme);

ctx.debugLog('startup', {
  version: ctx.appVersion,
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  color: isColorEnabled(),
  tty: Boolean(process.stdout.isTTY),
  cmd: cmd || '(tui)',
});

async function main() {
  if (cmd === 'help') {
    if (!validateFlagsForSpec(findCommandSpec('help'), flags)) return;
    const topic = positional[0];
    if (topic) {
      const targetSpec = findCommandSpec(topic);
      if (!targetSpec) {
        console.error(c.red(`Unknown command: ${cleanSingleLine(topic)}. Run \`hm --help\` to see available commands.`));
        process.exitCode = 2;
        return;
      }
      printCommandHelp(targetSpec);
      return;
    }
    printHelp();
    return;
  }

  if (flags.has('-h') || flags.has('--help')) {
    if (cmd) {
      const targetSpec = findCommandSpec(cmd);
      if (targetSpec) {
        printCommandHelp(targetSpec);
        return;
      }
      console.error(c.red(`Unknown command: ${cleanSingleLine(cmd)}. Run \`hm --help\` to see available commands.`));
      process.exitCode = 2;
      return;
    }
    printHelp();
    return;
  }

  if (flags.has('-v') || flags.has('-V') || flags.has('--version') || cmd === 'version') {
    if (cmd === 'version' && !validateFlagsForSpec(findCommandSpec('version'), flags)) return;
    console.log(`hm v${ctx.appVersion}`);
    return;
  }

  if (!cmd) {
    if (!validateFlagsForSpec(null, flags)) return;
    if (dumbTerminal) {
      process.stderr.write(`${DUMB_TERMINAL_FALLBACK_HINT}\n`);
      const { cmdStatus } = await import('../src/cli/status.js');
      await cmdStatus(ctx, flags.has('--fresh'));
    } else if (process.stdin.isTTY && process.stdout.isTTY) {
      const { runTui } = await import('../src/tui.js');
      await runTui({
        iconOverride: ctx.cliIconOverride,
        mouseOverride: ctx.cliMouseOverride,
        themeOverride: ctx.cliThemeOverride,
        viewModeOverride: ctx.cliViewModeOverride,
      });
    } else {
      const { cmdStatus } = await import('../src/cli/status.js');
      await cmdStatus(ctx, flags.has('--fresh'));
    }
    return;
  }

  const spec = findCommandSpec(cmd);
  if (!spec) {
    console.error(c.red(`Unknown command: ${cleanSingleLine(cmd)}. Run \`hm --help\` to see available commands.`));
    process.exitCode = 2;
    return;
  }

  if (!validateFlagsForSpec(spec, flags)) return;
  ctx.debugLog('dispatch', { command: spec.name, positionalCount: positional.length, flags: [...flags] });

  switch (spec.name) {
    case 'status': {
      const { cmdStatus } = await import('../src/cli/status.js');
      await cmdStatus(ctx, flags.has('--fresh'));
      break;
    }
    case 'check': {
      const { cmdStatus } = await import('../src/cli/status.js');
      await cmdStatus(ctx, true);
      break;
    }
    case 'refresh': {
      const { cmdRefresh } = await import('../src/cli/status.js');
      await cmdRefresh(ctx);
      break;
    }
    case 'doctor': {
      const { cmdDoctor } = await import('../src/cli/doctor.js');
      await cmdDoctor(ctx);
      break;
    }
    case 'repair': {
      const { cmdRepair } = await import('../src/cli/doctor.js');
      await cmdRepair(ctx);
      break;
    }
    case 'dedupe': {
      const { cmdDedupe } = await import('../src/cli/doctor.js');
      await cmdDedupe(ctx);
      break;
    }
    case 'clean': {
      const { cmdClean } = await import('../src/cli/doctor.js');
      await cmdClean(ctx);
      break;
    }
    case 'discover': {
      const { cmdDiscover } = await import('../src/cli/packages.js');
      await cmdDiscover(ctx);
      break;
    }
    case 'registry': {
      const { cmdRegistry } = await import('../src/cli/packages.js');
      await cmdRegistry(ctx);
      break;
    }
    case 'update': {
      const { cmdUpdate } = await import('../src/cli/packages.js');
      await cmdUpdate(ctx);
      break;
    }
    case 'install': {
      const { cmdInstall } = await import('../src/cli/packages.js');
      await cmdInstall(ctx);
      break;
    }
    case 'desktop': {
      const { cmdDesktop } = await import('../src/cli/status.js');
      await cmdDesktop(ctx);
      break;
    }
    case 'ps': {
      const { cmdPs } = await import('../src/cli/status.js');
      await cmdPs(ctx);
      break;
    }
    case 'ecosystem': {
      const { cmdEcosystem } = await import('../src/cli/ecosystem.js');
      await cmdEcosystem(ctx);
      break;
    }
    case 'mcp': {
      const { cmdMcp } = await import('../src/cli/ecosystem.js');
      await cmdMcp(ctx);
      break;
    }
    case 'skills': {
      const { cmdSkills } = await import('../src/cli/ecosystem.js');
      await cmdSkills(ctx);
      break;
    }
    case 'lsp': {
      const { cmdLsp } = await import('../src/cli/ecosystem.js');
      await cmdLsp(ctx);
      break;
    }
    case 'rules': {
      const { cmdRules } = await import('../src/cli/ecosystem.js');
      await cmdRules(ctx);
      break;
    }
    case 'hooks': {
      const { cmdHooks } = await import('../src/cli/ecosystem.js');
      await cmdHooks(ctx);
      break;
    }
    case 'sessions': {
      const { cmdSessions } = await import('../src/cli/status.js');
      await cmdSessions(ctx);
      break;
    }
    case 'changelog': {
      const { cmdChangelog } = await import('../src/cli/status.js');
      await cmdChangelog(ctx);
      break;
    }
    case 'config': {
      const { cmdConfig } = await import('../src/cli/config.js');
      await cmdConfig(ctx);
      break;
    }
    case 'backup': {
      const { cmdBackup } = await import('../src/cli/backup.js');
      await cmdBackup(ctx);
      break;
    }
    case 'self-update': {
      const { cmdSelfUpdate } = await import('../src/cli/packages.js');
      await cmdSelfUpdate(ctx);
      break;
    }
    case 'wsl': {
      const { cmdWsl } = await import('../src/cli/status.js');
      await cmdWsl(ctx);
      break;
    }
    case 'completion': {
      const { cmdCompletion } = await import('../src/cli/completion.js');
      cmdCompletion(ctx);
      break;
    }
    default:
      console.error(c.red(`Unknown command: ${cleanSingleLine(cmd)}. Run \`hm --help\` to see available commands.`));
      process.exitCode = 2;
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
      process.exitCode = cancelExitCode ?? 130;
      return;
    }
    const ver = ctx.appVersion;
    const safeMsg = cleanSingleLine(err?.message || String(err));
    console.error(c.red(`hm v${ver} — Fatal error: ${safeMsg}`));
    if (DEBUG_ENABLED && err?.stack) {
      console.error(c.gray(sanitizeText(err.stack)));
    }
    const issueUrl = buildBugReportUrl(err, cmd);
    console.error(`\nPlease report this bug: ${linkUrl(issueUrl, issueUrl, process.stderr)}`);
    process.exitCode = 1;
  })
  .finally(() => {
    signalHandlers?.cleanup();
  });
