// Thin backwards-compatible re-export facade for src/cli/shared/* submodules (#871).

export { isCiEnv } from '../ansi.js';
export { HM_GITHUB_REPO, getAppVersion } from '../app-version.js';
export {
  DUMB_TERMINAL_FALLBACK_HINT,
  isDumbTerminal,
  beginProtectedSwap,
  hasActiveProtectedSwap,
  registerForceExitHook,
  runForceExitHooks,
} from '../runtime-lifecycle.js';

export {
  KNOWN_SHORT_FLAGS,
  GLOBAL_FLAGS,
  GLOBAL_FLAG_SET,
  VALUE_FLAGS,
  VALUE_FLAG_MAP,
  FLAG_DESCRIPTIONS,
  COMMAND_SPECS,
  RETIRED_COMMAND_ALIASES,
} from './command-specs.js';

export {
  HM_DOCS_URL,
  HM_ISSUES_URL,
  DEFAULT_REGISTRY_URL,
  INTERRUPT_NOTICE,
  ROOT_FLAG_DESCRIPTIONS,
  ROOT_ALLOWED_FLAGS,
} from './shared/constants.js';

export {
  resolveRootUpdateAlias,
  findCommandSpec,
} from './shared/commands.js';

export {
  applyCliAsciiTextMode,
  isExplicitAsciiRequest,
  streamLineVerbatim,
  cleanSingleLine,
  redactUrlForLog,
  redactUrlsInText,
  linkUrl,
  formatAgeMs,
  sanitizeRegistryStatusForOutput,
  countHarnessUpdates,
  redactMultilineText,
  sanitizeCliErrorText,
} from './shared/format.js';

export {
  CliError,
  formatCliError,
  renderCliError,
  throwMissingArgumentError,
} from './shared/errors.js';

export {
  createAbortError,
  isAbortError,
  throwIfAborted,
  raceWithAbort,
  installCliSignalHandlers,
} from './shared/signals.js';

export {
  setNoInputMode,
  isNoInputMode,
  isDryRun,
  isInteractiveTerminal,
  canPromptInteractively,
  promptLine,
  promptConfirm,
} from './shared/prompts.js';

export {
  parseCliArgs,
  findConflictingFlags,
  validateLimitValue,
  validateStartupOptions,
  damerauLevenshtein,
  suggestCommand,
  suggestFlag,
  createUnknownCommandError,
  validateFlagsForSpec,
  validatePositionalsForSpec,
} from './shared/args.js';

export {
  applyNetworkStartupPolicy,
  createDebugLogger,
  isDebugEnabled,
  createCliContext,
  recordCliFailure,
  withCliActivity,
} from './shared/context.js';

export {
  resolvePagerCommand,
  writePagedOutput,
} from './shared/pager.js';

export {
  printCommandHelp,
  printHelp,
  buildBugReportUrl,
} from './shared/help.js';
