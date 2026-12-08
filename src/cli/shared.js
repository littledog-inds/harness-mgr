import fs from 'node:fs';
import { setMaxListeners } from 'node:events';
import {
  c,
  padRight,
  sanitizeText,
  isColorEnabled,
  formatOsc8Link,
} from '../ansi.js';

export const HM_GITHUB_REPO = 'ookla-ariel-ride/harness-manager';
export const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;
export const SKILL_CATEGORY_SLUGS_HINT = 'workflow|writing|frontend|backend|cloud|security|testing|ai';
export const DUMB_TERMINAL_FALLBACK_HINT =
  'TERM=dumb detected — falling back to plain status output. Set TERM=xterm-256color for the interactive TUI.';
export const INTERRUPT_NOTICE =
  'Interrupted — cancelling in-flight operations... (press Ctrl+C again to force exit)\n';

let cachedAppVersion = null;
export function getAppVersion() {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
    const raw = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/.test(raw)) {
      cachedAppVersion = raw;
      return cachedAppVersion;
    }
  } catch {}
  cachedAppVersion = '0.0.0';
  return cachedAppVersion;
}

export const KNOWN_SHORT_FLAGS = new Set(['h', 'v', 'V', 'y']);

export const GLOBAL_FLAGS = [
  '-h',
  '--help',
  '-v',
  '-V',
  '--version',
  '--theme',
  '--nerd',
  '--no-nerd',
  '--unicode',
  '--ascii',
  '--simple',
  '--full',
  '--mouse',
  '--no-mouse',
  '--no-color',
  '--color',
  '--debug',
];

export const GLOBAL_FLAG_SET = new Set(GLOBAL_FLAGS);

export const FLAG_DESCRIPTIONS = {
  '-h': 'Show help',
  '--help': 'Show help (general or scoped to a subcommand)',
  '-v': 'Show installed hm version',
  '-V': 'Show installed hm version',
  '--version': 'Show installed hm version',
  '--theme': 'Override TUI color theme for this run (<id>)',
  '--nerd': 'Force Nerd Font icons for this run',
  '--no-nerd': 'Force Unicode icons for this run',
  '--unicode': 'Force Unicode icons for this run',
  '--ascii': 'Force plain ASCII icons and borders for this run',
  '--simple': 'Launch TUI in Simple View for this session only',
  '--full': 'Launch TUI in Full View for this session only',
  '--mouse': 'Enable TUI mouse support for this run',
  '--no-mouse': 'Disable TUI mouse support for this run',
  '--no-color': 'Disable ANSI colors and terminal links (auto-disabled on non-TTY, NO_COLOR, or TERM=dumb)',
  '--color': 'Force ANSI colors even when stdout is not a TTY (overridden by --no-color, NO_COLOR, or TERM=dumb)',
  '--debug': 'Log timestamped diagnostic details to stderr',
  '--json': 'Output machine-readable JSON to stdout',
  '--fresh': 'Bypass local caches and fetch live data',
  '--desktop': 'Include companion AI desktop app detection',
  '--no-desktop': 'Skip companion AI desktop app detection',
  '--all': 'Apply to all eligible items (including .broken-* dirs for clean)',
  '--fix': 'Run automated repairs for all harnesses needing repair',
  '--report': 'Output a strictly redacted Markdown diagnostic report',
  '--grouped': 'Group MCP servers into a cross-harness sync matrix',
  '--diff': 'Show redacted unified diff across copies of a multi-location skill',
  '--dry-run': 'Preview actions without making changes',
  '--yes': 'Confirm non-interactively without prompting',
  '-y': 'Confirm non-interactively without prompting',
  '--purge': 'Remove all .old backups without retaining the newest copy',
  '--new': 'Show only recently added and trending Discover entries',
  '--trending': 'Sort Discover entries by star momentum / velocity',
  '--limit': 'Cap Discover results per category (<N|all>)',
  '--category': 'Filter Discover skills by category slug (workflow|writing|frontend|backend|cloud|security|testing|ai)',
  '--update': 'Refresh the remote Discover registry and show a change summary',
  '--check': 'Check for updates without modifying the local checkout',
  '--apply': 'Apply a fast-forward self-update (required alongside --json)',
  '--force': 'Attempt self-update even if the release API check fails',
  '--scan': 'Wake stopped WSL distros to perform a live scan',
  '--stop': 'Terminate a specific WSL distro or shut down WSL2',
  '--shutdown': 'Shut down WSL2 completely to free RAM',
  '--note': 'Attach a short descriptive note to a backup snapshot (<text>)',
};

export const COMMAND_SPECS = [
  {
    name: 'status',
    aliases: ['ls', 'list'],
    summary: 'Show installed harnesses, versions, and update status',
    usage: 'hm status [--fresh] [--desktop|--no-desktop] [--json]',
    allowedFlags: ['--fresh', '--desktop', '--no-desktop', '--json'],
    examples: ['hm status', 'hm status --fresh', 'hm status --json'],
  },
  {
    name: 'check',
    aliases: [],
    summary: 'Force an online version check for all installed harnesses',
    usage: 'hm check [--desktop|--no-desktop] [--json]',
    allowedFlags: ['--fresh', '--desktop', '--no-desktop', '--json'],
    examples: ['hm check', 'hm check --json'],
  },
  {
    name: 'refresh',
    aliases: ['sync'],
    summary: 'Force-refresh online versions, Discover catalog, and hm self-update cache',
    usage: 'hm refresh [--json]',
    allowedFlags: ['--json'],
    examples: ['hm refresh', 'hm refresh --json'],
  },
  {
    name: 'update',
    aliases: ['upgrade'],
    summary: 'Update a specific harness or all outdated harnesses',
    usage: 'hm update <id|--all>',
    allowedFlags: ['--all'],
    examples: ['hm update claude', 'hm update --all'],
  },
  {
    name: 'doctor',
    aliases: [],
    summary: 'Diagnose issues, output redacted Markdown report, run native doctor, or auto-repair',
    usage: 'hm doctor [id|--fix|--report] [--json]',
    allowedFlags: ['--fix', '--report', '--json'],
    examples: ['hm doctor', 'hm doctor --report', 'hm doctor --json', 'hm doctor hermes', 'hm doctor --fix'],
  },
  {
    name: 'repair',
    aliases: ['fix'],
    summary: 'Repair broken harness environments and verify with doctor',
    usage: 'hm repair [id|--all] [--json]',
    allowedFlags: ['--all', '--json'],
    examples: ['hm repair hermes', 'hm repair --all'],
  },
  {
    name: 'dedupe',
    aliases: [],
    summary: 'Remove duplicate installations of a harness',
    usage: 'hm dedupe [id] [--dry-run] [--yes|-y]',
    allowedFlags: ['--dry-run', '--yes', '-y'],
    examples: ['hm dedupe claude --dry-run', 'hm dedupe claude --yes'],
  },
  {
    name: 'clean',
    aliases: [],
    summary: 'Remove leftover .old backup binaries and .broken-* directories',
    usage: 'hm clean [--all|--purge] [--dry-run]',
    allowedFlags: ['--all', '--purge', '--dry-run'],
    examples: ['hm clean --dry-run', 'hm clean', 'hm clean --purge', 'hm clean --all'],
  },
  {
    name: 'discover',
    aliases: [],
    summary: 'Browse available AI harnesses, apps, utilities, MCPs, skills, and LSPs',
    usage: 'hm discover [all|new|cli|apps|utils|mcp|skills|lsp] [--category <slug>] [--new] [--trending] [--limit <N|all>] [--fresh] [--update] [--desktop|--no-desktop] [--json]',
    allowedFlags: ['--category', '--new', '--trending', '--limit', '--fresh', '--update', '--desktop', '--no-desktop', '--json'],
    subactions: ['all', 'new', 'cli', 'apps', 'utils', 'mcp', 'skills', 'lsp'],
    examples: ['hm discover', 'hm discover --new --trending', 'hm discover skills --category writing', 'hm discover lsp --limit 5', 'hm discover --update', 'hm discover mcp --json'],
  },
  {
    name: 'install',
    aliases: [],
    summary: 'Install a harness, desktop app, utility, MCP server, skill pack, or LSP',
    usage: 'hm install <id> [--desktop|--no-desktop]',
    allowedFlags: ['--desktop', '--no-desktop'],
    examples: ['hm install gemini', 'hm install util-tokenade', 'hm install skill-superpowers'],
  },
  {
    name: 'desktop',
    aliases: ['desktops', 'apps'],
    summary: 'Detect companion AI desktop apps and linked CLIs',
    usage: 'hm desktop [--json]',
    allowedFlags: ['--json'],
    examples: ['hm desktop', 'hm desktop --json'],
  },
  {
    name: 'ps',
    aliases: ['ram'],
    summary: 'Show live running AI harnesses, desktop apps, and WSL2 RAM usage',
    usage: 'hm ps [--json]',
    allowedFlags: ['--json'],
    examples: ['hm ps', 'hm ps --json'],
  },
  {
    name: 'ecosystem',
    aliases: ['eco'],
    summary: 'Show unified summary of MCP servers, skills, LSPs, configs/auth, rules, and hooks',
    usage: 'hm ecosystem [--json]',
    allowedFlags: ['--json'],
    examples: ['hm ecosystem', 'hm ecosystem --json'],
  },
  {
    name: 'mcp',
    aliases: [],
    summary: 'List MCP servers or cross-harness sync matrix across installed harnesses',
    usage: 'hm mcp [--grouped] [--json]',
    allowedFlags: ['--grouped', '--json'],
    examples: ['hm mcp', 'hm mcp --grouped', 'hm mcp --grouped --json', 'hm mcp --json'],
  },
  {
    name: 'skills',
    aliases: [],
    summary: 'List installed agent skills or diff multi-copy overrides across scopes',
    usage: 'hm skills [--diff <name>] [--json]',
    allowedFlags: ['--diff', '--json'],
    examples: ['hm skills', 'hm skills --diff superpowers', 'hm skills --json'],
  },
  {
    name: 'lsp',
    aliases: ['lsps'],
    summary: 'List installed and harness-configured Language Servers (LSPs)',
    usage: 'hm lsp [--json]',
    allowedFlags: ['--json'],
    examples: ['hm lsp', 'hm lsp --json'],
  },
  {
    name: 'rules',
    aliases: [],
    summary: 'List detected global and workspace agent rules/instruction files',
    usage: 'hm rules [--json]',
    allowedFlags: ['--json'],
    examples: ['hm rules', 'hm rules --json'],
  },
  {
    name: 'hooks',
    aliases: ['plugins'],
    summary: 'List detected harness hooks, plugins, custom commands, and agent configs',
    usage: 'hm hooks [--json]',
    allowedFlags: ['--json'],
    examples: ['hm hooks', 'hm hooks --json'],
  },
  {
    name: 'sessions',
    aliases: [],
    summary: 'List recent local sessions across harnesses with resume commands',
    usage: 'hm sessions [id] [--json]',
    allowedFlags: ['--json'],
    examples: ['hm sessions', 'hm sessions claude', 'hm sessions --json'],
  },
  {
    name: 'changelog',
    aliases: ['notes'],
    summary: 'Preview latest release notes or changelog for a harness',
    usage: 'hm changelog <id> [--fresh] [--json]',
    allowedFlags: ['--fresh', '--json'],
    examples: ['hm changelog claude', 'hm changelog codex --fresh'],
  },
  {
    name: 'config',
    aliases: [],
    summary: 'View, edit, reset, or purge harness-manager configuration',
    usage: 'hm config [show|view|density|theme|desktop|icons|mouse|reduced-motion|whats-new|keep-backup|discover-limit|registry|pin|ignore|reset|purge] [args...]',
    allowedFlags: ['--json', '--yes', '-y'],
    subactions: [
      'show',
      'view',
      'density',
      'theme',
      'desktop',
      'icons',
      'mouse',
      'reduced-motion',
      'whats-new',
      'keep-backup',
      'discover-limit',
      'registry',
      'pin',
      'ignore',
      'reset',
      'purge',
    ],
    examples: [
      'hm config',
      'hm config view full',
      'hm config density compact',
      'hm config theme list',
      'hm config ignore copilot on',
      'hm config reset --yes',
      'hm config purge --yes',
    ],
  },
  {
    name: 'backup',
    aliases: ['backups'],
    summary: 'Create, inspect, diff, restore, export, and prune local file backups',
    usage: 'hm backup <create|list|show|diff|restore|delete|prune|export> [args...] [--note <text>] [--dry-run] [--yes|-y] [--json]',
    allowedFlags: ['--note', '--dry-run', '--yes', '-y', '--json'],
    subactions: ['create', 'list', 'show', 'diff', 'restore', 'delete', 'prune', 'export'],
    examples: [
      'hm backup create --note "before mcp edit"',
      'hm backup list',
      'hm backup show <id>',
      'hm backup diff <id>',
      'hm backup restore <id> --dry-run',
      'hm backup restore <id> --yes',
      'hm backup prune --json',
      'hm backup export <id> ./backup-export',
    ],
  },
  {
    name: 'registry',
    aliases: [],
    summary: 'Inspect or refresh the remote Discover catalog registry',
    usage: 'hm registry <status|update> [--json]',
    allowedFlags: ['--json'],
    subactions: ['status', 'update'],
    examples: ['hm registry status', 'hm registry status --json', 'hm registry update', 'hm registry update --json'],
  },
  {
    name: 'self-update',
    aliases: ['selfupdate'],
    summary: 'Check GitHub Releases and fast-forward update hm safely',
    usage: 'hm self-update [--check|--apply] [--force] [--json]',
    allowedFlags: ['--check', '--apply', '--force', '--json'],
    examples: ['hm self-update --check', 'hm self-update --apply', 'hm self-update --apply --json'],
  },
  {
    name: 'wsl',
    aliases: [],
    summary: 'Inspect WSL distros, native Linux harnesses, and WSL LSPs',
    usage: 'hm wsl [--scan|--stop [distro]|--shutdown] [--json]',
    allowedFlags: ['--scan', '--stop', '--shutdown', '--json'],
    examples: ['hm wsl', 'hm wsl --scan', 'hm wsl --stop Ubuntu', 'hm wsl --json'],
  },
  {
    name: 'completion',
    aliases: [],
    summary: 'Generate opt-in shell completion scripts for pwsh, bash, or zsh',
    usage: 'hm completion <pwsh|bash|zsh>',
    allowedFlags: [],
    subactions: ['pwsh', 'bash', 'zsh'],
    examples: ['hm completion pwsh', 'hm completion bash', 'hm completion zsh'],
  },
  {
    name: 'help',
    aliases: [],
    summary: 'Show general help or scoped help for a specific subcommand',
    usage: 'hm help [subcommand]',
    allowedFlags: [],
    examples: ['hm help', 'hm help discover', 'hm help registry'],
  },
  {
    name: 'version',
    aliases: [],
    summary: 'Show installed hm version',
    usage: 'hm version',
    allowedFlags: [],
    examples: ['hm version', 'hm --version'],
  },
];

export const COMMAND_SPEC_MAP = new Map();
for (const spec of COMMAND_SPECS) {
  COMMAND_SPEC_MAP.set(spec.name, spec);
  for (const alias of spec.aliases) {
    COMMAND_SPEC_MAP.set(alias, spec);
  }
}

export const ROOT_ALLOWED_FLAGS = new Set([...GLOBAL_FLAGS, '--fresh', '--desktop', '--no-desktop', '--json']);

export function findCommandSpec(name) {
  if (!name) return null;
  return COMMAND_SPEC_MAP.get(String(name).toLowerCase()) || null;
}

/**
 * Parse raw CLI arguments into normalized flags, subcommand, positionals, and overrides.
 *
 * @param {string[]} argv
 * @returns {import('../types.js').ParsedCliArgs}
 */
export function parseCliArgs(argv) {
  const rawArgs = Array.isArray(argv) ? [...argv] : [];
  const flags = new Set();
  const nonFlags = [];
  let cliThemeOverride = null;
  let cliLimitOverride = null;
  let cliDiffTarget = null;
  let cliCategoryOverride = null;
  let cliNote = null;
  let cliArgError = null;
  let afterDoubleDash = false;

  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (afterDoubleDash) {
      nonFlags.push(a);
      continue;
    }
    if (a === '--') {
      afterDoubleDash = true;
      continue;
    }
    if (a === '--theme') {
      flags.add('--theme');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--theme` requires a theme id (run `hm config theme list` to see available themes).';
        }
        continue;
      }
      cliThemeOverride = rawArgs[++i];
    } else if (a.startsWith('--theme=')) {
      flags.add('--theme');
      const val = a.slice('--theme='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--theme` requires a non-empty theme id (run `hm config theme list`).';
        }
        continue;
      }
      cliThemeOverride = val;
    } else if (a === '--limit') {
      flags.add('--limit');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--limit` requires a number or `all` (e.g. `--limit 10` or `--limit all`).';
        }
        continue;
      }
      cliLimitOverride = rawArgs[++i];
    } else if (a.startsWith('--limit=')) {
      flags.add('--limit');
      const val = a.slice('--limit='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--limit` requires a number or `all`.';
        }
        continue;
      }
      cliLimitOverride = val;
    } else if (a === '--diff') {
      flags.add('--diff');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--diff` requires a skill name (e.g. `hm skills --diff <name>`).';
        }
        continue;
      }
      cliDiffTarget = rawArgs[++i];
    } else if (a.startsWith('--diff=')) {
      flags.add('--diff');
      const val = a.slice('--diff='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--diff` requires a non-empty skill name (e.g. `hm skills --diff <name>`).';
        }
        continue;
      }
      cliDiffTarget = val;
    } else if (a === '--category') {
      flags.add('--category');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = `Option \`--category\` requires a skill category slug (${SKILL_CATEGORY_SLUGS_HINT}).`;
        }
        continue;
      }
      cliCategoryOverride = rawArgs[++i];
    } else if (a.startsWith('--category=')) {
      flags.add('--category');
      const val = a.slice('--category='.length).trim();
      if (!val || val.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = `Option \`--category\` requires a non-empty skill category slug (${SKILL_CATEGORY_SLUGS_HINT}).`;
        }
        continue;
      }
      cliCategoryOverride = val;
    } else if (a === '--note') {
      flags.add('--note');
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-')) {
        if (!cliArgError) {
          cliArgError = 'Option `--note` requires a non-empty note string (e.g. `--note "before edit"`).';
        }
        continue;
      }
      cliNote = rawArgs[++i];
    } else if (a.startsWith('--note=')) {
      flags.add('--note');
      const val = a.slice('--note='.length).trim();
      if (!val) {
        if (!cliArgError) {
          cliArgError = 'Option `--note` requires a non-empty note string (e.g. `--note="before edit"`).';
        }
        continue;
      }
      cliNote = val;
    } else if (a.startsWith('-') && a.length > 2 && !a.startsWith('--')) {
      const chars = a.slice(1).split('');
      if (chars.every((ch) => KNOWN_SHORT_FLAGS.has(ch))) {
        for (const ch of chars) flags.add(`-${ch}`);
      } else {
        flags.add(a);
      }
    } else if (a.startsWith('-') && a.length > 1) {
      flags.add(a);
    } else {
      nonFlags.push(a);
    }
  }

  const cmd = nonFlags[0] ? nonFlags[0].toLowerCase() : null;
  const positional = nonFlags.slice(1);
  const cliViewModeOverride = flags.has('--simple') ? 'simple' : flags.has('--full') ? 'full' : null;
  const cliIconOverride = flags.has('--ascii')
    ? 'ascii'
    : flags.has('--nerd')
      ? 'nerd'
      : flags.has('--no-nerd') || flags.has('--unicode')
        ? 'unicode'
        : null;
  const cliMouseOverride = flags.has('--mouse') ? true : flags.has('--no-mouse') ? false : null;

  return /** @type {import('../types.js').ParsedCliArgs & { cliNote: string | null }} */ ({
    rawArgs,
    flags,
    nonFlags,
    cmd,
    positional,
    cliThemeOverride,
    cliLimitOverride,
    cliDiffTarget,
    cliCategoryOverride,
    cliNote,
    cliViewModeOverride,
    cliIconOverride,
    cliMouseOverride,
    cliArgError,
  });
}

export function createDebugLogger(enabled) {
  return function debugLog(message, details = null) {
    if (!enabled) return;
    const ts = new Date().toISOString();
    const suffix =
      details !== null && details !== undefined
        ? ` ${typeof details === 'string' ? details : JSON.stringify(details)}`
        : '';
    process.stderr.write(`[hm:debug ${ts}] ${message}${suffix}\n`);
  };
}

/**
 * Build the shared CLI execution context passed to all subcommand handlers.
 *
 * @param {import('../types.js').ParsedCliArgs} parsed
 * @param {{ debugEnabled?: boolean, appVersion?: string, signal?: AbortSignal | null }} [opts]
 * @returns {import('../types.js').CliContext & { cliNote: string | null, signal: AbortSignal | null }}
 */
export function createCliContext(
  parsed,
  { debugEnabled = false, appVersion = getAppVersion(), signal = null } = {}
) {
  const debugLog = createDebugLogger(debugEnabled);
  return /** @type {import('../types.js').CliContext & { cliNote: string | null, signal: AbortSignal | null }} */ ({
    rawArgs: parsed.rawArgs,
    flags: parsed.flags,
    cmd: parsed.cmd,
    positional: parsed.positional,
    jsonMode: parsed.flags.has('--json'),
    debugMode: Boolean(debugEnabled),
    noColor: parsed.flags.has('--no-color'),
    forceColor: parsed.flags.has('--color'),
    asciiMode: parsed.flags.has('--ascii'),
    simpleMode: parsed.flags.has('--simple'),
    fullMode: parsed.flags.has('--full'),
    cliThemeOverride: parsed.cliThemeOverride,
    cliLimitOverride: parsed.cliLimitOverride,
    cliDiffTarget: parsed.cliDiffTarget,
    cliCategoryOverride: parsed.cliCategoryOverride,
    cliNote: /** @type {any} */ (parsed).cliNote ?? null,
    cliViewModeOverride: parsed.cliViewModeOverride,
    cliIconOverride: parsed.cliIconOverride,
    cliMouseOverride: parsed.cliMouseOverride,
    signal: signal || null,
    appVersion,
    debugLog,
    c,
  });
}

/**
 * Return true when the environment declares a non-cursor-addressable dumb terminal (`TERM=dumb`).
 *
 * @param {Record<string, string | undefined>} [env]
 * @param {unknown} [_stdout]
 * @returns {boolean}
 */
export function isDumbTerminal(env = process.env, _stdout = process.stdout) {
  return String(env?.TERM || '').trim().toLowerCase() === 'dumb';
}

/**
 * Create a standard AbortError instance compatible with Node.js 20+.
 *
 * @param {string} [message]
 * @returns {Error}
 */
export function createAbortError(message = 'Operation aborted') {
  const err = new Error(message);
  err.name = 'AbortError';
  err.code = 'ABORT_ERR';
  return err;
}

/**
 * Return true when an error represents an AbortSignal cancellation.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function isAbortError(err) {
  if (!err || typeof err !== 'object') return false;
  const e = /** @type {{ name?: unknown, code?: unknown }} */ (err);
  return e.name === 'AbortError' || e.code === 'ABORT_ERR';
}

/**
 * Throw an AbortError immediately if `signal` is already aborted.
 *
 * @param {AbortSignal | null | undefined} signal
 */
export function throwIfAborted(signal) {
  if (signal?.aborted) {
    throw createAbortError('Operation aborted');
  }
}

/**
 * Race a promise against an optional AbortSignal so non-abort-aware async operations
 * settle promptly with AbortError on cancellation without leaking abort listeners or
 * causing unhandled rejections from late-settling work.
 *
 * @template T
 * @param {Promise<T>} promise
 * @param {AbortSignal | null | undefined} signal
 * @returns {Promise<T>}
 */
export function raceWithAbort(promise, signal) {
  if (!signal) return promise;
  if (signal.aborted) {
    promise.catch(() => {});
    return Promise.reject(createAbortError('Operation aborted'));
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      promise.catch(() => {});
      reject(createAbortError('Operation aborted'));
    };
    signal.addEventListener('abort', onAbort, { once: true });
    promise.then(
      (val) => {
        signal.removeEventListener('abort', onAbort);
        resolve(val);
      },
      (err) => {
        signal.removeEventListener('abort', onAbort);
        reject(err);
      }
    );
  });
}

/** @type {Set<() => unknown>} */
const forceExitHooks = new Set();
let activeProtectedSwapCount = 0;

/**
 * Mark a non-interruptible atomic swap section as active so a 2nd Ctrl+C defers
 * force-exit instead of killing a mid-swap installer and leaving hm partially replaced.
 * Returns an idempotent release function.
 *
 * @returns {() => void}
 */
export function beginProtectedSwap() {
  activeProtectedSwapCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeProtectedSwapCount = Math.max(0, activeProtectedSwapCount - 1);
  };
}

/**
 * Return true while a non-interruptible atomic swap is currently in flight.
 *
 * @returns {boolean}
 */
export function hasActiveProtectedSwap() {
  return activeProtectedSwapCount > 0;
}

/**
 * Register a synchronous cleanup callback invoked immediately before force-exit
 * (e.g. killing active detached streaming child process groups on 2nd Ctrl+C).
 *
 * @param {() => unknown} fn
 * @returns {() => void}
 */
export function registerForceExitHook(fn) {
  if (typeof fn !== 'function') return () => {};
  forceExitHooks.add(fn);
  return () => {
    forceExitHooks.delete(fn);
  };
}

/**
 * Run all registered force-exit hooks safely without throwing.
 */
export function runForceExitHooks() {
  for (const fn of Array.from(forceExitHooks)) {
    try {
      fn();
    } catch {}
  }
}

/**
 * Install uniform SIGINT/SIGTERM cancellation handlers for signal-aware non-TUI CLI commands.
 * 1st SIGINT (exit 130) or SIGTERM (exit 143) prints a concise stderr notice and aborts `controller`.
 * Any subsequent SIGINT/SIGTERM while cancellation is already in progress skips remaining cleanup,
 * invokes registered force-exit hooks (e.g. SIGKILLing active streaming process groups), and exits immediately
 * unless a protected atomic swap is active (in which case force-exit is deferred until the swap finishes).
 *
 * @param {AbortController} controller
 * @param {{
 *   signalTarget?: { on: Function, off?: Function, removeListener?: Function },
 *   stderr?: { write: (chunk: string) => unknown },
 *   exitFn?: (code: number) => unknown,
 *   onForceExit?: () => unknown,
 *   runGlobalHooks?: boolean,
 * }} [opts]
 * @returns {{
 *   getCancelExitCode: () => number | null,
 *   getCancelSignal: () => string | null,
 *   cleanup: () => void,
 * }}
 */
export function installCliSignalHandlers(controller, opts = {}) {
  const signalTarget = opts.signalTarget || process;
  const stderr = opts.stderr || process.stderr;
  const exitFn = typeof opts.exitFn === 'function' ? opts.exitFn : (code) => process.exit(code);

  try {
    if (controller?.signal) {
      setMaxListeners(0, controller.signal);
    }
  } catch {}

  let cancelling = false;
  let protectedSwapWarnings = 0;
  let cancelExitCode = null;
  let cancelSignal = null;

  const triggerForceExit = (code) => {
    try {
      if (typeof opts.onForceExit === 'function') opts.onForceExit();
    } catch {}
    if (opts.runGlobalHooks !== false) {
      runForceExitHooks();
    }
    exitFn(code);
  };

  const handleSignal = (sigName, exitCode) => {
    if (cancelling) {
      if (hasActiveProtectedSwap() && protectedSwapWarnings === 0) {
        protectedSwapWarnings += 1;
        try {
          stderr.write(
            'Self-update swap in progress — waiting for swap to finish (press Ctrl+C again to force exit anyway)\n'
          );
        } catch {}
        return;
      }
      triggerForceExit(exitCode);
      return;
    }
    cancelling = true;
    cancelExitCode = exitCode;
    cancelSignal = sigName;
    if (!opts.signalTarget) {
      process.exitCode = exitCode;
    }
    try {
      stderr.write(INTERRUPT_NOTICE);
    } catch {}
    if (!controller.signal.aborted) {
      controller.abort(
        createAbortError(sigName === 'SIGINT' ? 'Interrupted by SIGINT' : 'Terminated by SIGTERM')
      );
    }
  };

  const onSigint = () => handleSignal('SIGINT', 130);
  const onSigterm = () => handleSignal('SIGTERM', 143);

  signalTarget.on('SIGINT', onSigint);
  signalTarget.on('SIGTERM', onSigterm);

  const detach = (ev, fn) => {
    if (typeof signalTarget.off === 'function') {
      signalTarget.off(ev, fn);
    } else if (typeof signalTarget.removeListener === 'function') {
      signalTarget.removeListener(ev, fn);
    }
  };

  return {
    getCancelExitCode: () => cancelExitCode,
    getCancelSignal: () => cancelSignal,
    cleanup: () => {
      detach('SIGINT', onSigint);
      detach('SIGTERM', onSigterm);
    },
  };
}

export function isInteractiveTerminal() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
}

export function cleanSingleLine(val) {
  return sanitizeText(val).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
}

export function redactUrlForLog(rawUrl) {
  if (typeof rawUrl !== 'string' || !rawUrl.trim()) return '';
  try {
    const u = new URL(rawUrl);
    if (u.origin && u.origin !== 'null') {
      return `${u.origin}${u.pathname}`;
    }
    return `${u.protocol}//<redacted>`;
  } catch {
    return '<invalid-url>';
  }
}

export function redactUrlsInText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/https?:\/\/[^\s"<>]+/gi, (match) => redactUrlForLog(match.replace(/'+$/, '')));
}

export function linkUrl(url, label = url, stream = process.stdout) {
  if (!url) return '';
  return formatOsc8Link(label, url, { enabled: isColorEnabled() && Boolean(stream?.isTTY) });
}

export function formatAgeMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'n/a';
  if (ms < 1000) return 'just now';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

export function sanitizeRegistryStatusForOutput(status) {
  if (!status || typeof status !== 'object') return status;
  return {
    ...status,
    registryUrl: status.registryUrl ? redactUrlForLog(status.registryUrl) : status.registryUrl,
  };
}

export function countHarnessUpdates(installed, compareSemver) {
  const outdated = installed.filter(
    (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && Boolean(h.updateAction?.cmd)
  );
  const manualOutdated = installed.filter(
    (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && !h.updateAction?.cmd
  );
  const skippedOutdated = installed.filter((h) => {
    if (!h.ignored && !h.pinnedVersion) return false;
    if (h.updateStatus === 'outdated') return true;
    if (h.pinnedVersion && h.installedVersion && h.latestVersion) {
      const cmp = compareSemver(h.installedVersion, h.latestVersion);
      return cmp !== null && cmp < 0;
    }
    return false;
  });
  return { outdated, manualOutdated, skippedOutdated };
}

export function validateFlagsForSpec(spec, flags) {
  const allowed = spec ? new Set([...GLOBAL_FLAGS, ...spec.allowedFlags]) : ROOT_ALLOWED_FLAGS;
  for (const f of flags) {
    if (!allowed.has(f)) {
      const safeFlag = cleanSingleLine(f);
      if (spec) {
        console.error(
          c.red(`Unknown or unsupported option "${safeFlag}" for \`hm ${spec.name}\`. Run \`hm ${spec.name} --help\` for valid options.`)
        );
      } else {
        console.error(c.red(`Unknown option "${safeFlag}". Run \`hm --help\` for valid options.`));
      }
      process.exitCode = 2;
      return false;
    }
  }
  return true;
}

export function printCommandHelp(spec) {
  console.log(`\n${c.bold(c.cyan(`hm ${spec.name}`))} — ${spec.summary}\n`);
  console.log(`${c.bold('Usage:')}\n  ${spec.usage}`);
  if (spec.aliases.length > 0) {
    console.log(`\n${c.bold('Aliases:')}\n  ${spec.aliases.join(', ')}`);
  }
  if (spec.allowedFlags.length > 0) {
    console.log(`\n${c.bold('Options:')}`);
    for (const f of spec.allowedFlags) {
      console.log(`  ${padRight(c.cyan(f), 16)} ${FLAG_DESCRIPTIONS[f] || ''}`);
    }
  }
  console.log(`\n${c.bold('Global Options:')}`);
  console.log(`  ${padRight(c.cyan('-h, --help'), 20)} Show help`);
  console.log(`  ${padRight(c.cyan('--no-color'), 20)} Disable ANSI colors (auto-disabled on non-TTY, NO_COLOR, or TERM=dumb)`);
  console.log(`  ${padRight(c.cyan('--color'), 20)} Force ANSI colors even on non-TTY (overridden by --no-color/NO_COLOR/TERM=dumb)`);
  console.log(`  ${padRight(c.cyan('--theme <id>'), 20)} Override TUI color theme for this run`);
  console.log(`  ${padRight(c.cyan('--simple / --full'), 20)} Launch TUI in Simple View or Full View for this run`);
  console.log(`  ${padRight(c.cyan('--ascii'), 20)} Force plain ASCII icons and borders for this run`);
  console.log(`  ${padRight(c.cyan('--debug'), 20)} Log diagnostic details to stderr (or set HM_DEBUG=1)`);
  if (spec.examples.length > 0) {
    console.log(`\n${c.bold('Examples:')}`);
    for (const ex of spec.examples) {
      console.log(`  ${ex}`);
    }
  }
  console.log('');
}

export function printHelp() {
  console.log(`
${c.bold(c.cyan(`harness-manager (hm) v${getAppVersion()}`))} — Inspect, update, deduplicate & discover AI coding harnesses

${c.bold('Usage:')}
  hm                      Launch interactive Terminal TUI
  hm --version / -v       Show installed hm version
  hm help [subcommand]    Show general help or scoped help for any subcommand (\`<cmd> --help\`)
  hm self-update [--check|--apply] Check GitHub Releases and self-update hm safely (fast-forward git pull)
  hm status [--fresh]     Show installed harnesses, versions, and updates (--desktop / --no-desktop)
  hm check                Force online version check for all harnesses
  hm refresh [--json]     Force-refresh online versions, Discover catalog, and hm self-update cache (alias: sync)
  hm update <id|--all>    Update a specific harness (e.g. \`hm update claude\`) or all outdated
  hm doctor [id|--fix|--report] Diagnose harness/ecosystem issues, print redacted Markdown (\`--report\`) or \`--json\`, or \`--fix\`
  hm repair [id|--all]    Repair broken harness environments (e.g. \`hm repair hermes\`) and verify with doctor
  hm dedupe [id]          Pick which copy of a duplicate harness to keep (--dry-run / --yes)
  hm clean [--all|--purge] [--dry-run] Remove leftover .old backups (keeps 1 newest unless --purge/--all)
  hm discover [kind]      Browse all, \`new\`, \`cli\`, \`apps\`, \`utils\`, \`mcp\`, \`skills\`, or \`lsp\` (--category <slug> --new --trending --limit <N|all> --fresh --update)
  hm registry <status|update> Inspect or refresh the remote Discover registry (--json)
  hm install <id>         Install any harness, utility, MCP server, skill pack, or LSP (e.g. \`hm install tokenade\`)
  hm desktop              Detect companion AI desktop apps (Claude, Codex, OpenCode, Antigravity, Cursor, etc.)
  hm ps                   Show live running AI harnesses, desktop apps, and WSL2 RAM usage
  hm ecosystem [--json]   Show unified summary of MCP servers, skills, LSPs, configs/auth, rules, and hooks
  hm mcp [--grouped]      List MCP servers or cross-harness sync matrix (\`--grouped\`) across harnesses
  hm skills [--diff <id>] List installed agent skills (versions, identical/override status) or diff multi-copy skills
  hm lsp                  List installed & harness-configured Language Servers (LSPs) across PATH and tool bins
  hm rules [--json]       List global & workspace rules/instruction files (CLAUDE.md, AGENTS.md, GEMINI.md, SOUL.md)
  hm hooks [--json]       List harness hooks, plugins, custom commands, and agent configs across harnesses
  hm sessions [id]        List recent local sessions across harnesses with resume commands
  hm changelog <id>       Preview latest release notes / changelog for a harness
  hm config [key value]   View or set \`view\`, \`density\`, \`theme\`, \`desktop\`, \`icons\`, \`mouse\`, \`reduced-motion\`, \`whats-new\`, \`keep-backup\`, \`discover-limit\`, \`registry\`, \`pin\`, \`ignore\`, \`reset\`, \`purge\`
  hm backup <cmd>         Create, list, diff, restore, export, or prune local config & skill backups
  hm wsl [--scan|--stop]  Show WSL distros, harnesses & LSPs (--scan wakes & scans; --stop [distro] frees RAM)
  hm completion <shell>   Generate opt-in shell completions for \`pwsh\`, \`bash\`, or \`zsh\`

${c.bold('Global Options:')}
  --json                  Output machine-readable JSON (status, discover, registry, wsl, lsp, mcp, config, etc.)
  --no-color / --color    Disable or force ANSI colors (auto-disabled on non-TTY, NO_COLOR, or TERM=dumb)
  --debug                 Emit timestamped diagnostics to stderr (or set HM_DEBUG=1)
  --theme <id>            Override TUI color theme for this run (built-in or custom JSON theme id)
  --simple / --full       Launch TUI in Simple View or Full View for this session only
  --nerd / --no-nerd / --ascii  Force Nerd Font, Unicode, or plain ASCII icons for this run (--no-mouse disables mouse)

${c.bold('Environment:')}
  NO_COLOR                Disable ANSI colors and terminal links when non-empty
  FORCE_COLOR             Force ANSI colors when non-zero (overridden by --no-color, NO_COLOR, or TERM=dumb)
  TERM=dumb               Disable ANSI colors and fall back from interactive TUI to plain \`hm status\` output
  HM_DEBUG=1              Emit timestamped diagnostic details to stderr
  HM_THEME=<id>           Override the default TUI color theme

${c.bold('Examples:')}
  hm                      # Open interactive TUI
  hm status --fresh       # Live check versions in table view
  hm registry update      # Refresh Discover registry and view diff
  hm completion pwsh      # Print PowerShell completion script
  hm discover --help      # Show scoped help for discover
`);
}

export function buildBugReportUrl(err, cmd = null) {
  const ver = getAppVersion();
  const errName = cleanSingleLine(err?.name || 'Error').slice(0, 40) || 'Error';
  const errCode = typeof err?.code === 'string' && /^[A-Z0-9_-]{1,24}$/i.test(err.code) ? ` (${err.code})` : '';
  const knownSpec = findCommandSpec(cmd);
  const safeCmd = knownSpec ? `hm ${knownSpec.name}` : cmd ? 'hm <custom>' : 'hm';
  const title = `Bug report: hm v${ver} crash (${errName}${errCode})`;
  const body = [
    `**hm version:** v${ver}`,
    `**Node.js:** v${process.versions.node}`,
    `**OS / Arch:** ${process.platform} (${process.arch})`,
    `**Command:** \`${safeCmd}\``,
    '',
    '### Steps to reproduce',
    '<!-- Describe what you ran and paste the error output (redact any private paths or tokens). -->',
  ].join('\n');
  return `https://github.com/${HM_GITHUB_REPO}/issues/new?title=${encodeURIComponent(title)}&body=${encodeURIComponent(body)}`;
}
