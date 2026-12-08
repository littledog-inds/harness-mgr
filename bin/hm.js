#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline/promises';
import {
  c,
  BOX,
  padRight,
  stripAnsi,
  sanitizeText,
  statusBadge,
  icons,
  getIconMode,
  setIconMode,
  setTheme,
  getTheme,
  listThemes,
  renderThemeSwatches,
  setColorEnabled,
  isColorEnabled,
  formatOsc8Link,
} from '../src/ansi.js';
import { getThemesDir, getCustomThemeWarnings } from '../src/themes.js';
import { DEFAULT_CONFIG, loadConfig, saveConfigSafe, replaceConfigSafe, getConfigPath } from '../src/config.js';
import { resolveIconMode } from '../src/fonts.js';
import { IS_WIN, getPlatformLabel, getConfigDir, getCacheDir } from '../src/platform.js';
const HM_GITHUB_REPO = 'ookla-ariel-ride/harness-manager';
const DEFAULT_REGISTRY_URL = `https://raw.githubusercontent.com/${HM_GITHUB_REPO}/main/catalog/registry.json`;
const SKILL_CATEGORY_SLUGS_HINT = 'workflow|writing|frontend|backend|cloud|security|testing|ai';

let cachedAppVersion = null;
function getAppVersion() {
  if (cachedAppVersion) return cachedAppVersion;
  try {
    const pkg = JSON.parse(fs.readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const raw = typeof pkg?.version === 'string' ? pkg.version.trim() : '';
    if (/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/.test(raw)) {
      cachedAppVersion = raw;
      return cachedAppVersion;
    }
  } catch {}
  cachedAppVersion = '0.0.0';
  return cachedAppVersion;
}

// Cached lazy loaders so fast CLI paths (`--version`, `--help`, `config`, `completion`) skip parsing unused modules.
let _scannerMod;
let _discoverMod;
let _utilitiesMod;
let _selfUpdateMod;
let _registryMod;
let _versionsMod;
let _wslMod;
let _archMod;
let _desktopMod;
let _processesMod;
let _ecosystemMod;
let _diffMod;
let _troubleshootMod;
let _doctorMod;
let _sessionsMod;
let _updaterMod;
let _tuiMod;

const loadScanner = () => (_scannerMod ??= import('../src/scanner.js'));
const loadDiscover = () => (_discoverMod ??= import('../src/discover.js'));
const loadUtilities = () => (_utilitiesMod ??= import('../src/utilities.js'));
const loadSelfUpdate = () => (_selfUpdateMod ??= import('../src/self-update.js'));
const loadRegistry = () => (_registryMod ??= import('../src/registry.js'));
const loadVersions = () => (_versionsMod ??= import('../src/versions.js'));
const loadWsl = () => (_wslMod ??= import('../src/wsl.js'));
const loadArch = () => (_archMod ??= import('../src/arch.js'));
const loadDesktop = () => (_desktopMod ??= import('../src/desktop.js'));
const loadProcesses = () => (_processesMod ??= import('../src/processes.js'));
const loadEcosystem = () => (_ecosystemMod ??= import('../src/ecosystem.js'));
const loadDiff = () => (_diffMod ??= import('../src/diff.js'));
const loadTroubleshoot = () => (_troubleshootMod ??= import('../src/tui/troubleshoot.js'));
const loadDoctor = () => (_doctorMod ??= import('../src/doctor.js'));
const loadSessions = () => (_sessionsMod ??= import('../src/sessions.js'));
const loadUpdater = () => (_updaterMod ??= import('../src/updater.js'));
const loadTui = () => (_tuiMod ??= import('../src/tui.js'));

// Startup Node.js >= 20 compatibility check (§4.3)
const nodeMajor = Number(String(process.versions.node || '').split('.')[0]);
if (!Number.isFinite(nodeMajor) || nodeMajor < 20) {
  console.error(
    `harness-manager (hm) requires Node.js >= 20 (detected v${process.versions.node || 'unknown'}). Please upgrade Node.js from https://nodejs.org/ and try again.`
  );
  process.exit(1);
}

const KNOWN_SHORT_FLAGS = new Set(['h', 'v', 'V', 'y']);

const GLOBAL_FLAGS = [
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

const GLOBAL_FLAG_SET = new Set(GLOBAL_FLAGS);

const FLAG_DESCRIPTIONS = {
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
  '--no-color': 'Disable ANSI colors and terminal links',
  '--color': 'Force ANSI colors even when stdout is not a TTY',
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
};

const COMMAND_SPECS = [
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

const COMMAND_SPEC_MAP = new Map();
for (const spec of COMMAND_SPECS) {
  COMMAND_SPEC_MAP.set(spec.name, spec);
  for (const alias of spec.aliases) {
    COMMAND_SPEC_MAP.set(alias, spec);
  }
}

const ROOT_ALLOWED_FLAGS = new Set([...GLOBAL_FLAGS, '--fresh', '--desktop', '--no-desktop', '--json']);

function findCommandSpec(name) {
  if (!name) return null;
  return COMMAND_SPEC_MAP.get(String(name).toLowerCase()) || null;
}

const args = process.argv.slice(2);
const flags = new Set();
const nonFlags = [];
let cliThemeOverride = null;
let cliLimitOverride = null;
let cliDiffTarget = null;
let cliCategoryOverride = null;
let cliArgError = null;
let afterDoubleDash = false;

for (let i = 0; i < args.length; i++) {
  const a = args[i];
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
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      if (!cliArgError) {
        cliArgError = 'Option `--theme` requires a theme id (run `hm config theme list` to see available themes).';
      }
      continue;
    }
    cliThemeOverride = args[++i];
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
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      if (!cliArgError) {
        cliArgError = 'Option `--limit` requires a number or `all` (e.g. `--limit 10` or `--limit all`).';
      }
      continue;
    }
    cliLimitOverride = args[++i];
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
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      if (!cliArgError) {
        cliArgError = 'Option `--diff` requires a skill name (e.g. `hm skills --diff <name>`).';
      }
      continue;
    }
    cliDiffTarget = args[++i];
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
    const next = args[i + 1];
    if (!next || next.startsWith('-')) {
      if (!cliArgError) {
        cliArgError = `Option \`--category\` requires a skill category slug (${SKILL_CATEGORY_SLUGS_HINT}).`;
      }
      continue;
    }
    cliCategoryOverride = args[++i];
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

// Configure ANSI color policy BEFORE emitting any output or errors (§1.4, §4.2)
const hasEnvNoColor = Boolean(process.env.NO_COLOR && process.env.NO_COLOR.length > 0);
const hasEnvForceColor = Boolean(process.env.FORCE_COLOR && process.env.FORCE_COLOR !== '0');
if (flags.has('--no-color') || hasEnvNoColor) {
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

function debugLog(message, details = null) {
  if (!DEBUG_ENABLED) return;
  const ts = new Date().toISOString();
  const suffix =
    details !== null && details !== undefined
      ? ` ${typeof details === 'string' ? details : JSON.stringify(details)}`
      : '';
  process.stderr.write(`[hm:debug ${ts}] ${message}${suffix}\n`);
}

if (cliArgError) {
  console.error(c.red(cliArgError));
  process.exit(2);
}

if (flags.has('--simple') && flags.has('--full')) {
  console.error(c.red('Conflicting options `--simple` and `--full` cannot be used together.'));
  process.exit(2);
}

// Validate explicit --theme and --limit option values with POSIX exit code 2 (§1.1, §6.4)
if (cliThemeOverride !== null) {
  const allThemes = listThemes();
  const matchedTheme = allThemes.find((t) => t.id === cliThemeOverride.toLowerCase());
  if (!matchedTheme) {
    const safeVal = sanitizeText(cliThemeOverride).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
    console.error(
      c.red(`Unknown theme "${safeVal}" for \`--theme\`. Run \`hm config theme list\` to see all ${allThemes.length} themes.`)
    );
    process.exit(2);
  }
  cliThemeOverride = matchedTheme.id;
}

if (cliLimitOverride !== null) {
  const lowerLim = cliLimitOverride.toLowerCase();
  if (lowerLim !== 'all' && lowerLim !== '0') {
    const parsedLim = Number(cliLimitOverride);
    if (!Number.isInteger(parsedLim) || parsedLim < 1) {
      const safeLim = sanitizeText(cliLimitOverride).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
      console.error(c.red(`Invalid \`--limit\` value "${safeLim}". Use a positive integer or \`all\`.`));
      process.exit(2);
    }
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
const initialConfig = loadConfig();
const resolvedIcons = resolveIconMode(initialConfig.icons, cliIconOverride);
setIconMode(resolvedIcons.mode);
setTheme(cliThemeOverride || process.env.HM_THEME || initialConfig.theme);

debugLog('startup', {
  version: getAppVersion(),
  node: process.versions.node,
  platform: process.platform,
  arch: process.arch,
  color: isColorEnabled(),
  tty: Boolean(process.stdout.isTTY),
  cmd: cmd || '(tui)',
});

function isInteractiveTerminal() {
  return Boolean(process.stdin.isTTY && process.stdout.isTTY && !process.env.CI);
}

function cleanSingleLine(val) {
  return sanitizeText(val).replace(/[\r\n\x80-\x9f]+/g, ' ').trim();
}

function redactUrlForLog(rawUrl) {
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

function redactUrlsInText(text) {
  if (typeof text !== 'string' || !text) return '';
  return text.replace(/https?:\/\/[^\s"<>]+/gi, (match) => redactUrlForLog(match.replace(/'+$/, '')));
}

function linkUrl(url, label = url, stream = process.stdout) {
  if (!url) return '';
  return formatOsc8Link(label, url, { enabled: isColorEnabled() && Boolean(stream?.isTTY) });
}

function formatAgeMs(ms) {
  if (typeof ms !== 'number' || !Number.isFinite(ms) || ms < 0) return 'n/a';
  if (ms < 1000) return 'just now';
  if (ms < 60_000) return `${Math.round(ms / 1000)}s ago`;
  if (ms < 3_600_000) return `${Math.round(ms / 60_000)}m ago`;
  if (ms < 86_400_000) return `${Math.round(ms / 3_600_000)}h ago`;
  return `${Math.round(ms / 86_400_000)}d ago`;
}

function validateFlagsForSpec(spec) {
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

function printCommandHelp(spec) {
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
  console.log(`  ${padRight(c.cyan('--no-color'), 20)} Disable ANSI colors (auto-disabled on non-TTY / NO_COLOR)`);
  console.log(`  ${padRight(c.cyan('--color'), 20)} Force ANSI colors even on non-TTY`);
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

function printHelp() {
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
  hm wsl [--scan|--stop]  Show WSL distros, harnesses & LSPs (--scan wakes & scans; --stop [distro] frees RAM)
  hm completion <shell>   Generate opt-in shell completions for \`pwsh\`, \`bash\`, or \`zsh\`

${c.bold('Global Options:')}
  --json                  Output machine-readable JSON (status, discover, registry, wsl, lsp, mcp, config, etc.)
  --no-color / --color    Disable or force ANSI colors (auto-disabled when stdout is not a TTY or NO_COLOR is set)
  --debug                 Emit timestamped diagnostics to stderr (or set HM_DEBUG=1)
  --theme <id>            Override TUI color theme for this run (built-in or custom JSON theme id)
  --simple / --full       Launch TUI in Simple View or Full View for this session only
  --nerd / --no-nerd / --ascii  Force Nerd Font, Unicode, or plain ASCII icons for this run (--no-mouse disables mouse)

${c.bold('Examples:')}
  hm                      # Open interactive TUI
  hm status --fresh       # Live check versions in table view
  hm registry update      # Refresh Discover registry and view diff
  hm completion pwsh      # Print PowerShell completion script
  hm discover --help      # Show scoped help for discover
`);
}

function countHarnessUpdates(installed, compareSemver) {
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

async function cmdRefresh() {
  const [
    { scanHostHarnesses },
    { checkLatestVersions, compareSemver },
    { getRegistryStatus, readCachedRemoteRegistry, refreshRemoteRegistry },
    { checkSelfUpdate },
  ] = await Promise.all([loadScanner(), loadVersions(), loadRegistry(), loadSelfUpdate()]);
  const cfg = loadConfig();
  const registryUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
  const safeRegistryUrl = redactUrlForLog(registryUrl);
  const isJson = flags.has('--json');
  debugLog('refresh:start', { registryUrl: safeRegistryUrl });

  const [harnesses, registryRes, selfUpdateRes] = await Promise.all([
    (async () => {
      const { harnesses: scanned } = await scanHostHarnesses();
      await checkLatestVersions(scanned, { force: true, includeStars: false });
      return scanned;
    })(),
    refreshRemoteRegistry({ force: true, registryUrl }).catch((err) => ({
      ok: false,
      error: err?.message || 'Registry refresh failed',
    })),
    checkSelfUpdate({ force: true }).catch((err) => ({
      currentVersion: getAppVersion(),
      latestVersion: null,
      updateAvailable: false,
      error: err?.message || 'Self-update check failed',
    })),
  ]);

  const installed = harnesses.filter((h) => h.installed);
  const { outdated, manualOutdated, skippedOutdated } = countHarnessUpdates(installed, compareSemver);
  const unverifiedInstalled = installed.filter((h) => h.updateStatus === 'unknown').length;
  const needsRepairInstalled = installed.filter((h) => h.health === 'needs-repair').length;
  const allVerifiedCurrent = installed.every(
    (h) => h.updateStatus === 'up-to-date' || h.updateStatus === 'ahead' || h.updateStatus === 'managed'
  );
  const onlineChecked = harnesses.filter((h) => h.latestSource && h.latestSource.type !== 'none');
  const freshVersionChecks = onlineChecked.filter((h) => h.latestCheckStatus === 'fresh').length;
  const cachedFallbackChecks = onlineChecked.filter(
    (h) => h.latestCheckFailed && h.latestCheckStatus === 'cached'
  ).length;
  const failedVersionChecks = onlineChecked.filter(
    (h) => h.latestCheckStatus === 'failed' || h.latestCheckFailed
  ).length;
  const versionCachePersisted = harnesses.versionCachePersisted !== false;
  const versionChecksOk = failedVersionChecks === 0 && versionCachePersisted;

  const regFetched = Boolean(registryRes?.ok);
  const rawStatus = registryRes?.status || getRegistryStatus({ registryUrl });
  const status = sanitizeRegistryStatusForOutput(rawStatus);
  const regPersisted = regFetched && (registryRes?.persisted === true || (registryRes?.persisted === undefined && Boolean(registryRes?.status?.cacheFile)));
  const regCachedAvailable = Boolean(regPersisted || readCachedRemoteRegistry(registryUrl)?.data);
  const regOk = regFetched && regPersisted;
  const regSource = status?.source || registryRes?.registry?.source || 'bundled';
  const regUpdatedAt = status?.updatedAt || registryRes?.registry?.updatedAt || null;
  let regError = null;
  if (!regFetched) {
    const rawRegErr = String(registryRes?.error || 'Registry refresh failed');
    const withoutConfiguredUrl =
      registryUrl && safeRegistryUrl ? rawRegErr.replaceAll(registryUrl, safeRegistryUrl) : rawRegErr;
    regError = redactUrlsInText(cleanSingleLine(withoutConfiguredUrl));
  } else if (!regPersisted) {
    const targetCache = status?.targetCacheFile ? ` (${status.targetCacheFile})` : '';
    regError = `Registry update fetched the catalog, but could not persist it to disk cache${targetCache}.`;
  }

  const currentVersion = selfUpdateRes?.currentVersion || getAppVersion();
  const latestVersion = selfUpdateRes?.latestVersion || null;
  const updateAvailable = Boolean(selfUpdateRes?.updateAvailable);
  const selfUpdateError = selfUpdateRes?.error
    ? redactUrlsInText(cleanSingleLine(selfUpdateRes.error))
    : null;
  const selfUpdateVerified = Boolean(!selfUpdateError && latestVersion);
  const selfUpdatePersisted = selfUpdateVerified && selfUpdateRes?.persisted !== false;

  const ok = Boolean(regOk && selfUpdateVerified && selfUpdatePersisted && versionChecksOk);
  const refreshedAt = new Date().toISOString();
  process.exitCode = ok ? 0 : 1;

  debugLog('refresh:done', {
    ok,
    installed: installed.length,
    actionableUpdates: outdated.length,
    manualUpdates: manualOutdated.length,
    skippedUpdates: skippedOutdated.length,
    unverified: unverifiedInstalled,
    needsRepair: needsRepairInstalled,
    freshVersionChecks,
    cachedFallbackChecks,
    failedVersionChecks,
    versionCachePersisted,
    registryOk: regOk,
    registryPersisted: regPersisted,
    registryCachedAvailable: regCachedAvailable,
    selfUpdateVerified,
    selfUpdatePersisted,
    selfUpdateError,
  });

  if (isJson) {
    console.log(
      JSON.stringify(
        {
          ok,
          refreshedAt,
          harnesses: {
            installed: installed.length,
            actionableUpdates: outdated.length,
            manualUpdates: manualOutdated.length,
            skippedUpdates: skippedOutdated.length,
            unverified: unverifiedInstalled,
            needsRepair: needsRepairInstalled,
            freshChecks: freshVersionChecks,
            cachedFallbacks: cachedFallbackChecks,
            failedChecks: failedVersionChecks,
            cachePersisted: versionCachePersisted,
          },
          registry: {
            ok: regOk,
            persisted: regPersisted,
            cachedAvailable: regCachedAvailable,
            source: regSource,
            updatedAt: regUpdatedAt,
            error: regError,
          },
          selfUpdate: {
            currentVersion,
            latestVersion,
            updateAvailable,
            verified: selfUpdateVerified,
            persisted: selfUpdatePersisted,
            error: selfUpdateError,
          },
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`\n${c.bold(c.cyan('Harness Manager Refresh'))}\n`);
  const summaryParts = [];
  if (outdated.length > 0) summaryParts.push(c.yellow(`${outdated.length} actionable update(s)`));
  if (manualOutdated.length > 0) summaryParts.push(c.yellow(`${manualOutdated.length} manual update(s)`));
  if (needsRepairInstalled > 0) summaryParts.push(c.red(`${needsRepairInstalled} needs repair`));
  if (failedVersionChecks > 0) {
    const cachedNote = cachedFallbackChecks > 0 ? ` (${cachedFallbackChecks} cached fallback)` : '';
    summaryParts.push(c.red(`${failedVersionChecks} version check(s) failed${cachedNote}`));
  }
  if (!versionCachePersisted) {
    summaryParts.push(c.red('version cache write failed'));
  }
  if (unverifiedInstalled > 0) {
    summaryParts.push(c.gray(`${unverifiedInstalled} unverified`));
  }
  if (summaryParts.length === 0) {
    if (skippedOutdated.length > 0) {
      summaryParts.push(c.gray(`0 actionable updates (${skippedOutdated.length} ignored/pinned)`));
    } else if (allVerifiedCurrent) {
      summaryParts.push(c.green('all up to date'));
    } else {
      summaryParts.push(c.gray('no actionable updates'));
    }
  } else if (skippedOutdated.length > 0) {
    summaryParts.push(c.gray(`${skippedOutdated.length} ignored/pinned`));
  }
  console.log(`  Harnesses:  ${c.bold(`${installed.length} installed`)} · ${summaryParts.join(' · ')}`);

  if (regOk) {
    const updatedPart = regUpdatedAt ? c.gray(` · updatedAt ${regUpdatedAt}`) : '';
    const urlPart = safeRegistryUrl ? c.gray(` (${safeRegistryUrl})`) : '';
    console.log(`  Catalog:    ${c.green(regSource)}${updatedPart}${urlPart}`);
  } else {
    const urlPart = safeRegistryUrl ? c.gray(` (${safeRegistryUrl})`) : '';
    console.log(
      `  Catalog:    ${c.yellow(`fallback (${regSource})`)} · ${c.red(regError || 'refresh failed')}${urlPart}`
    );
  }

  if (selfUpdateError) {
    console.log(`  hm CLI:     v${currentVersion} · ${c.yellow(`check failed: ${selfUpdateError}`)}`);
  } else if (!latestVersion) {
    console.log(`  hm CLI:     v${currentVersion} · ${c.yellow('unverified (could not parse latest release version)')}`);
  } else if (!selfUpdatePersisted) {
    console.log(`  hm CLI:     v${currentVersion} -> v${latestVersion} · ${c.red('self-update cache write failed')}`);
  } else if (updateAvailable) {
    console.log(
      `  hm CLI:     ${c.yellow(`v${currentVersion} -> v${latestVersion} available`)} ${c.gray('(run `hm self-update`)')}`
    );
  } else {
    console.log(`  hm CLI:     ${c.green(`v${currentVersion} (up to date)`)}`);
  }
  console.log('');
}

async function cmdStatus(force = false) {
  const [
    { scanHostHarnesses },
    { scanDesktopApps, attachDesktopApps },
    { getInstalledUtilitiesAsync, checkUtilityLatestVersions },
    { scanEcosystemAsync },
    { checkLatestVersions, compareSemver },
    { getHostArch },
    { formatBytes },
  ] = await Promise.all([
    loadScanner(),
    loadDesktop(),
    loadUtilities(),
    loadEcosystem(),
    loadVersions(),
    loadArch(),
    loadUpdater(),
  ]);
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop')
    ? true
    : flags.has('--no-desktop')
      ? false
      : Boolean(cfg.detectDesktopApps);

  // Offload ecosystem scan to worker thread and overlap desktop/utility scans with host
  // scanning + network version checks so filesystem traversal never blocks version checks (#177).
  const scanController = new AbortController();
  const hostBranch = scanHostHarnesses().then(async (hostRes) => {
    if (scanController.signal.aborted) return hostRes;
    await checkLatestVersions(hostRes.harnesses, { force, includeStars: false });
    return hostRes;
  });
  const desktopBranch = detectDesktop
    ? scanDesktopApps({ signal: scanController.signal })
    : Promise.resolve(null);
  const utilitiesBranch = getInstalledUtilitiesAsync({
    probeVersions: true,
    signal: scanController.signal,
  }).then(async (utils) => {
    if (scanController.signal.aborted) return utils;
    await checkUtilityLatestVersions(utils, { force, cacheOnly: !force });
    return utils;
  });
  const ecosystemBranch = scanEcosystemAsync({ signal: scanController.signal });

  let hostRes;
  let desktopInfo;
  let installedUtilities;
  let ecosystem;
  try {
    [hostRes, desktopInfo, installedUtilities, ecosystem] = await Promise.all([
      hostBranch,
      desktopBranch,
      utilitiesBranch,
      ecosystemBranch,
    ]);
  } catch (err) {
    scanController.abort();
    throw err;
  }
  const { harnesses, artifacts } = hostRes;
  if (desktopInfo) attachDesktopApps(harnesses, desktopInfo);

  if (flags.has('--json')) {
    console.log(
      JSON.stringify(
        {
          harnesses,
          artifacts,
          desktopApps: desktopInfo?.installed || [],
          utilities: installedUtilities,
          ecosystemSummary: {
            mcps: ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0,
            skills: ecosystem.skills?.length || 0,
            lsps: ecosystem.lsps?.length || 0,
            hooks: ecosystem.hooks?.length || 0,
          },
        },
        null,
        2
      )
    );
    return;
  }

  const installed = harnesses.filter((h) => h.installed);
  console.log('');
  console.log(
    '  ' +
      padRight(c.bold('ID'), 11) +
      padRight(c.bold('HARNESS'), 19) +
      padRight(c.bold('INSTALLED'), 13) +
      padRight(c.bold('LATEST'), 13) +
      padRight(c.bold('STATUS'), 11) +
      padRight(c.bold('SOURCE'), 26) +
      c.bold('NOTES')
  );
  console.log('  ' + c.gray(BOX.h.repeat(106)));

  for (const h of installed) {
    const notes = [];
    if (h.ignored) notes.push(c.gray('ignored'));
    if (h.pinnedVersion) notes.push(c.cyan(`pinned:${cleanSingleLine(String(h.pinnedVersion))}`));
    if (!h.inPath) notes.push(c.yellow('off PATH'));
    if (h.archMismatch) {
      notes.push(
        h.archStatus === 'incompatible'
          ? c.red(`${h.arch} incompatible`)
          : c.yellow(`${h.arch}≠${h.hostArch}`)
      );
    }
    if (h.duplicates?.length) notes.push(c.yellow(`${h.duplicates.length} dup`));
    if (detectDesktop && h.desktopApp) notes.push(c.cyan(`app:${h.desktopApp.version || 'yes'}`));
    if (h.healthNote && h.health !== 'not-in-path') notes.push(c.red(cleanSingleLine(h.healthNote)));
    const latestCol = h.latestVersion || (h.updateStatus === 'managed' ? c.gray('via app') : '—');
    console.log(
      '  ' +
        padRight(c.cyan(h.id), 11) +
        padRight(h.name, 19) +
        padRight(h.installedVersion || '—', 13) +
        padRight(latestCol, 13) +
        padRight(statusBadge(h.updateStatus), 11) +
        padRight(h.source || '—', 26) +
        notes.join(' · ')
    );
  }

  const { outdated, manualOutdated, skippedOutdated } = countHarnessUpdates(installed, compareSemver);
  const dups = installed.reduce((n, h) => n + (h.duplicates?.length || 0), 0);
  const broken = installed.filter((h) => h.health === 'needs-repair').length;
  const incompatibleArch = installed.filter((h) => h.archMismatch && h.archStatus === 'incompatible').length;
  const emulated = installed.filter((h) => h.archMismatch && h.archStatus !== 'incompatible').length;
  const totalArtBytes = artifacts.reduce((n, a) => n + (a.sizeBytes || 0), 0);

  const statusUpdateParts = [];
  if (outdated.length) statusUpdateParts.push(c.yellow(`${outdated.length} update(s) available`));
  if (manualOutdated.length) statusUpdateParts.push(c.yellow(`${manualOutdated.length} manual update(s)`));
  if (statusUpdateParts.length === 0) {
    statusUpdateParts.push(
      skippedOutdated.length
        ? c.gray(`no actionable updates (${skippedOutdated.length} ignored/pinned)`)
        : c.green('all checked up to date')
    );
  } else if (skippedOutdated.length) {
    statusUpdateParts.push(c.gray(`${skippedOutdated.length} ignored/pinned`));
  }

  console.log('');
  console.log(
    `  ${c.bold(`${installed.length} installed`)} ${c.gray(`(${getPlatformLabel()} ${getHostArch()})`)} · ` +
      statusUpdateParts.join(' · ') +
      (dups ? ` · ${c.yellow(`${dups} duplicate(s)`)}` : '') +
      (emulated ? ` · ${c.yellow(`${emulated} emulated`)}` : '') +
      (incompatibleArch ? ` · ${c.red(`${incompatibleArch} incompatible arch`)}` : '') +
      (broken ? ` · ${c.red(`${broken} needs repair`)}` : '') +
      (artifacts.length ? ` · ${c.cyan(`${artifacts.length} leftover artifact(s) (${formatBytes(totalArtBytes)})`)}` : '')
  );
  if (desktopInfo && desktopInfo.installed.length > 0) {
    console.log(
      `  ${c.bold(`${desktopInfo.installed.length} desktop app(s):`)} ` +
        c.gray(desktopInfo.installed.map((a) => a.name).join(', ')) +
        `  (${c.bold('hm desktop')} for details)`
    );
  }
  if (installedUtilities.length > 0) {
    const utilList = installedUtilities
      .slice(0, 6)
      .map((u) => (u.version ? `${u.name} (v${u.version})` : u.name))
      .join(', ');
    const moreUtils = installedUtilities.length > 6 ? ` +${installedUtilities.length - 6} more` : '';
    console.log(
      `  ${c.bold(`${installedUtilities.length} utility(ies):`)} ${c.gray(utilList + moreUtils)}`
    );
  }
  const mcpCnt = ecosystem.mcpGroups?.length || ecosystem.mcpServers?.length || 0;
  const skillCnt = ecosystem.skills?.length || 0;
  const lspCnt = ecosystem.lsps?.length || 0;
  if (mcpCnt > 0 || skillCnt > 0 || lspCnt > 0) {
    console.log(
      `  ${c.bold('Ecosystem:')} ${c.gray(`${mcpCnt} MCP · ${skillCnt} skill(s) · ${lspCnt} LSP`)}  (${c.bold('hm ecosystem')} for details)`
    );
  }
  if (outdated.length) {
    console.log(`  Run ${c.bold('hm update --all')} or open ${c.bold('hm')} TUI to update.`);
  }
  if (dups || broken || artifacts.length) {
    console.log(`  Run ${c.bold('hm doctor')} for duplicate/cleanup details.`);
  }
  console.log('');
}

async function cmdDoctor() {
  const [
    { scanHostHarnesses },
    { scanDesktopApps },
    { attachDiskFootprints },
    { scanEcosystem },
    { runDoctorDiagnostics, buildDoctorReport, getBatchNativeDoctorTargets },
    { getHostArch },
    { runNativeDoctor, formatBytes },
  ] = await Promise.all([
    loadScanner(),
    loadDesktop(),
    loadSessions(),
    loadEcosystem(),
    loadDoctor(),
    loadArch(),
    loadUpdater(),
  ]);
  const { harnesses, artifacts } = await scanHostHarnesses();

  // `hm doctor --fix` -> run all pending repairs
  if (flags.has('--fix')) {
    await cmdRepair(harnesses, true);
    return;
  }

  // `hm doctor <id>` -> run that harness's native doctor command (e.g. `hermes doctor`, `claude doctor`)
  const targetId = positional[0]?.toLowerCase();
  if (!flags.has('--report') && !flags.has('--json') && targetId) {
    const target = harnesses.find((h) => h.installed && (h.id === targetId || h.commands.includes(targetId)));
    if (!target) {
      console.error(c.red(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`));
      process.exitCode = 1;
      return;
    }
    if (!target.doctorAction) {
      console.log(c.yellow(`${cleanSingleLine(target.name)} does not expose a native doctor command.`));
      return;
    }
    if (target.health === 'needs-repair') {
      console.log(
        c.yellow(
          `Note: ${cleanSingleLine(target.name)} currently reports needing repair (${cleanSingleLine(target.repairAction?.label || 'manual')}).`
        )
      );
      console.log(c.gray(`Run \`hm repair ${cleanSingleLine(target.id)}\` first if native doctor fails.\n`));
    }
    console.log(c.bold(c.cyan(`Running ${cleanSingleLine(target.doctorAction.label)}…\n`)));
    const res = await runNativeDoctor(target, (line, isErr) => {
      (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    });
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const cfg = loadConfig();
  const detectDesktopApps = Boolean(cfg.detectDesktopApps);
  let desktopInfo = null;
  if (detectDesktopApps) {
    try {
      desktopInfo = await scanDesktopApps();
    } catch {
      desktopInfo = null;
    }
  }
  attachDiskFootprints(harnesses);
  const ecosystem = scanEcosystem({ installedHarnesses: harnesses });
  const diagnostics = runDoctorDiagnostics({ harnesses, artifacts, ecosystem, desktopInfo, detectDesktopApps });

  // `hm doctor --report` -> print strictly redacted Markdown diagnostic report
  if (flags.has('--report')) {
    const report = buildDoctorReport({
      appVersion: getAppVersion(),
      platform: process.platform,
      arch: getHostArch(),
      nodeVersion: process.version,
      harnesses,
      diagnostics,
    });
    process.stdout.write(report);
    return;
  }

  // `hm doctor --json` -> output explicit projected diagnostic fields ONLY (never raw harness objects)
  if (flags.has('--json')) {
    const items = (diagnostics.items || []).map((item) => {
      const harnessObj = item.harness && typeof item.harness === 'object' ? item.harness : null;
      const harnessStr = typeof item.harness === 'string' ? item.harness : null;
      return {
        key: item.key ?? null,
        kind: item.kind ?? null,
        severity: item.severity ?? null,
        title: item.title ?? null,
        subtitle: item.subtitle ?? null,
        detail: item.detail ?? null,
        harnessId: harnessObj?.id || item.harnessId || harnessStr || null,
        harnessName: harnessObj?.name || null,
        path: item.path || null,
        sizeBytes: item.sizeBytes ?? null,
      };
    });
    const authPresence = {
      harnesses: (diagnostics.authPresence?.harnesses || []).map((ah) => ({
        id: ah.id ?? null,
        name: ah.name ?? null,
        present: Boolean(ah.present),
        status: ah.status || (ah.present ? 'present' : 'missing'),
        hasAuthFile: Boolean(ah.hasAuthFile),
        hasEnvKey: Boolean(ah.hasEnvKey),
        expectedEnvVars: Array.isArray(ah.expectedEnvVars) ? [...ah.expectedEnvVars] : [],
        sources: Array.isArray(ah.sources) ? [...ah.sources] : [],
      })),
      envVars: (diagnostics.authPresence?.envVars || []).map((ev) => ({
        name: ev.name ?? null,
        harnessId: ev.harnessId ?? null,
        label: ev.label ?? null,
        present: Boolean(ev.present),
        status: ev.status || (ev.present ? 'present' : 'missing'),
      })),
      items: (diagnostics.authPresence?.items || []).map((it) => ({
        harnessId: it.auth?.id || it.harness?.id || it.harnessId || null,
        harnessName: it.auth?.name || it.harness?.name || it.harnessName || null,
        hasAuthFile: Boolean(it.auth?.hasAuthFile ?? it.hasAuthFile),
        envVarsPresent: Array.isArray(it.auth?.sources)
          ? it.auth.sources.filter((s) => s !== 'auth file')
          : Array.isArray(it.envVarsPresent)
            ? [...it.envVarsPresent]
            : [],
        authenticated: Boolean(it.auth?.present ?? it.authenticated),
      })),
    };
    const nativeDoctorTargets = (diagnostics.nativeDoctorTargets || []).map((t) => ({
      id: t.id ?? null,
      name: t.name ?? null,
      command: t.doctorAction?.label || null,
    }));
    console.log(
      JSON.stringify(
        {
          summary: diagnostics.summary,
          items,
          configSyntax: diagnostics.configSyntax,
          pathHygiene: diagnostics.pathHygiene,
          toolchains: diagnostics.toolchains,
          authPresence,
          nativeDoctorTargets,
        },
        null,
        2
      )
    );
    return;
  }

  console.log(`\n${c.bold(c.cyan('Harness Doctor'))}\n`);
  let issueCount = 0;

  for (const h of harnesses) {
    const safeName = cleanSingleLine(h.name || h.id);
    const safeActivePath = cleanSingleLine(h.activePath || '');
    if (h.health === 'needs-repair') {
      issueCount++;
      console.log(`  ${c.bold(c.red('[REPAIR]'))} ${c.bold(safeName)}: ${cleanSingleLine(h.healthNote || '')}`);
      if (h.healthDetail) {
        console.log(`           Log hint: ${c.yellow(cleanSingleLine(h.healthDetail))}`);
      }
      if (h.staleLockPath) {
        console.log(`           Lock:     ${c.gray(cleanSingleLine(h.staleLockPath))}`);
      }
      console.log(
        `           Fix:      Run ${c.bold(`hm repair ${cleanSingleLine(h.id)}`)} (or ${c.bold('hm doctor --fix')}, or press ${c.bold('[f]')} in Doctor tab)\n`
      );
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      issueCount++;
      console.log(`  ${c.bold(c.yellow('[PATH]'))}   ${c.bold(safeName)} is installed on disk but missing from PATH:`);
      console.log(`           Binary: ${safeActivePath}`);
      console.log(
        `           Fix:    Press ${c.bold('[p]')} in hm to add ${c.cyan(cleanSingleLine(h.addToPathAction.dir || ''))} to User PATH\n`
      );
    }
    if (h.installed && h.duplicates?.length) {
      issueCount += h.duplicates.length;
      const actSz = h.sizeBytes ? `, ${formatBytes(h.sizeBytes)}` : '';
      console.log(`  ${c.bold(c.yellow('[DUPLICATE]'))} ${c.bold(safeName)} has ${h.duplicates.length + 1} installs:`);
      console.log(
        `           Active:    ${safeActivePath} (${cleanSingleLine(h.source || '—')}, v${cleanSingleLine(h.installedVersion || '—')}${actSz})`
      );
      for (const d of h.duplicates) {
        const dSz = d.sizeBytes ? `, ${formatBytes(d.sizeBytes)}` : '';
        console.log(
          `           Duplicate: ${cleanSingleLine(d.path || '')} (${cleanSingleLine(d.source || '—')}${d.version ? `, v${cleanSingleLine(d.version)}` : ''}${dSz}) — ${cleanSingleLine(d.reason || 'duplicate')}`
        );
        if (d.removeAction) {
          console.log(`                      Remove: ${c.cyan(cleanSingleLine(d.removeAction.label || ''))}`);
        }
      }
      console.log(`           Resolve:   Run ${c.bold(`hm dedupe ${cleanSingleLine(h.id)}`)} (or press ${c.bold('[d]')} in Doctor tab)\n`);
    }
    if (h.installed && h.archMismatch) {
      issueCount++;
      const isIncompatible = h.archStatus === 'incompatible';
      const archBadge = isIncompatible ? c.bold(c.red('[ARCH]')) : c.bold(c.yellow('[ARCH]'));
      const archVal = isIncompatible ? c.red(cleanSingleLine(h.arch || '')) : c.yellow(cleanSingleLine(h.arch || ''));
      const archSuffix = isIncompatible ? ' (incompatible)' : '';
      console.log(
        `  ${archBadge}   ${c.bold(safeName)} is ${archVal} on a ${c.green(cleanSingleLine(h.hostArch || ''))} host${archSuffix}:`
      );
      console.log(`           Binary: ${safeActivePath}`);
      if (h.archNote) console.log(`           Note:   ${c.gray(cleanSingleLine(h.archNote))}`);
      if (h.fixArchAction) {
        const shortcut = h.fixArchAction.cmd ? ` (press ${c.bold('[f]')} in Doctor tab)` : '';
        console.log(
          `           Action: ${c.cyan(cleanSingleLine(h.fixArchAction.label || ''))}${shortcut}\n`
        );
      } else {
        console.log('');
      }
    }
    if (h.shimOnly) {
      issueCount++;
      console.log(`  ${c.gray('[SHIM]')}   ${safeName}: ${cleanSingleLine(h.healthNote || '')} (${safeActivePath})\n`);
    }
  }

  const desktopArchItems = (diagnostics.items || []).filter((it) => it.kind === 'arch' && it.desktopApp);
  for (const it of desktopArchItems) {
    issueCount++;
    const app = it.desktopApp;
    const isIncompatible = app.archStatus === 'incompatible';
    const archBadge = isIncompatible ? c.bold(c.red('[ARCH]')) : c.bold(c.yellow('[ARCH]'));
    const archVal = isIncompatible ? c.red(cleanSingleLine(app.arch || '')) : c.yellow(cleanSingleLine(app.arch || ''));
    const archSuffix = isIncompatible ? ' (incompatible)' : '';
    console.log(
      `  ${archBadge}   ${c.bold(cleanSingleLine(app.name || app.id))} (desktop app) is ${archVal} on a ${c.green(cleanSingleLine(app.hostArch || ''))} host${archSuffix}:`
    );
    if (it.path) console.log(`           App:    ${cleanSingleLine(it.path)}`);
    if (it.detail) console.log(`           Note:   ${c.gray(cleanSingleLine(it.detail))}`);
    console.log('');
  }

  if (artifacts.length) {
    issueCount += artifacts.length;
    const total = artifacts.reduce((s, a) => s + (a.sizeBytes || 0), 0);
    console.log(`  ${c.bold(c.cyan('[LEFTOVERS]'))} ${artifacts.length} leftover backup artifact(s) (${formatBytes(total)}):`);
    for (const a of artifacts) {
      console.log(
        `           ${padRight(cleanSingleLine(a.type || ''), 11)} ${padRight(formatBytes(a.sizeBytes), 10)} ${cleanSingleLine(a.path || '')}`
      );
    }
    console.log(
      `\n           Run ${c.bold('hm clean')} to remove .old binaries (or ${c.bold('hm clean --all')} to also delete .broken-* dirs).\n`
    );
  }

  // Expanded diagnostics: config syntax errors & unreadable/skipped notices
  const configResults = diagnostics.configSyntax || [];
  const invalidConfigs = configResults.filter((cfg) => cfg.valid === false);
  const unreadableConfigs = configResults.filter((cfg) => cfg.valid === null && cfg.status === 'unreadable');
  const skippedConfigs = configResults.filter((cfg) => cfg.valid === null && cfg.status !== 'unreadable');
  if (invalidConfigs.length > 0) {
    issueCount += invalidConfigs.length;
    console.log(`  ${c.bold(c.red('[CONFIG]'))} ${invalidConfigs.length} config syntax error(s):`);
    for (const cfg of invalidConfigs) {
      const lineInfo = cfg.errorLine ? ` (line ${cfg.errorLine})` : '';
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Syntax error');
      console.log(`           ${c.red(fmt)} [${harnessLbl}] ${errMsg}${lineInfo}`);
      console.log(`             ${c.gray(cleanSingleLine(cfg.filePath || ''))}`);
    }
    console.log('');
  }
  if (unreadableConfigs.length > 0) {
    issueCount += unreadableConfigs.length;
    console.log(`  ${c.bold(c.yellow('[CONFIG]'))} ${unreadableConfigs.length} unreadable config file(s):`);
    for (const cfg of unreadableConfigs) {
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Unable to read config file');
      console.log(`           ${c.yellow(fmt)} [${harnessLbl}] ${errMsg}`);
      console.log(`             ${c.gray(cleanSingleLine(cfg.filePath || ''))}`);
    }
    console.log('');
  }
  if (skippedConfigs.length > 0) {
    console.log(`  ${c.bold(c.cyan('[CONFIG]'))} ${skippedConfigs.length} skipped config file(s):`);
    for (const cfg of skippedConfigs) {
      const fmt = cleanSingleLine(String(cfg.format || 'config').toUpperCase());
      const harnessLbl = cleanSingleLine(cfg.harness || 'unknown');
      const errMsg = cleanSingleLine(cfg.errorMessage || 'Skipped validation');
      console.log(`           ${c.gray(fmt)} [${harnessLbl}] ${errMsg}`);
      console.log(`             ${c.gray(cleanSingleLine(cfg.filePath || ''))}`);
    }
    console.log('');
  }

  // Expanded diagnostics: broken MCP servers
  const brokenMcpItems = (diagnostics.items || []).filter((it) => it.kind === 'mcp-broken');
  if (brokenMcpItems.length > 0) {
    issueCount += brokenMcpItems.length;
    console.log(`  ${c.bold(c.red('[MCP]'))}    ${brokenMcpItems.length} broken MCP server(s):`);
    for (const it of brokenMcpItems) {
      console.log(`           ${c.bold(cleanSingleLine(it.title || 'MCP'))} — ${cleanSingleLine(it.detail || '')}`);
      if (it.path) console.log(`             Config: ${c.gray(cleanSingleLine(it.path))}`);
    }
    console.log('');
  }

  // Expanded diagnostics: broken & off-PATH LSPs
  const brokenLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-broken');
  if (brokenLspItems.length > 0) {
    issueCount += brokenLspItems.length;
    console.log(`  ${c.bold(c.red('[LSP]'))}    ${brokenLspItems.length} broken LSP configuration(s):`);
    for (const it of brokenLspItems) {
      console.log(`           ${c.bold(cleanSingleLine(it.title || 'LSP'))} — ${cleanSingleLine(it.detail || '')}`);
      if (it.path) console.log(`             Config: ${c.gray(cleanSingleLine(it.path))}`);
    }
    console.log('');
  }

  const offPathLspItems = (diagnostics.items || []).filter((it) => it.kind === 'lsp-off-path');
  if (offPathLspItems.length > 0) {
    issueCount += offPathLspItems.length;
    console.log(`  ${c.bold(c.yellow('[LSP PATH]'))} ${offPathLspItems.length} installed LSP(s) off PATH:`);
    for (const it of offPathLspItems) {
      console.log(`           ${c.bold(cleanSingleLine(it.title || 'LSP'))} — ${cleanSingleLine(it.detail || '')}`);
      if (it.addPathDir) {
        console.log(`             Dir: ${c.cyan(cleanSingleLine(it.addPathDir))}`);
      }
    }
    console.log('');
  }

  // Expanded diagnostics: broken & duplicate hooks
  const hookDiagItems = (diagnostics.items || []).filter((it) => it.kind === 'hook-broken' || it.kind === 'hook-duplicate');
  if (hookDiagItems.length > 0) {
    issueCount += hookDiagItems.length;
    const brokenHookCnt = hookDiagItems.filter((it) => it.kind === 'hook-broken').length;
    console.log(
      `  ${c.bold(brokenHookCnt > 0 ? c.red('[HOOKS]') : c.yellow('[HOOKS]'))}  ${hookDiagItems.length} hook issue(s):`
    );
    for (const it of hookDiagItems) {
      console.log(`           ${c.bold(cleanSingleLine(it.title || 'Hook'))} — ${cleanSingleLine(it.detail || '')}`);
      if (it.path) console.log(`             Config: ${c.gray(cleanSingleLine(it.path))}`);
    }
    console.log('');
  }

  // Expanded diagnostics: duplicate & overridden skills
  const skillDiagItems = (diagnostics.items || []).filter((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override');
  if (skillDiagItems.length > 0) {
    const dupSkillCnt = skillDiagItems.filter((it) => it.kind === 'skill-duplicate').length;
    if (dupSkillCnt > 0) issueCount += dupSkillCnt;
    console.log(
      `  ${c.bold(dupSkillCnt > 0 ? c.yellow('[SKILLS]') : c.cyan('[SKILLS]'))} ${skillDiagItems.length} multi-location skill(s):`
    );
    for (const it of skillDiagItems) {
      console.log(`           ${c.bold(cleanSingleLine(it.title || 'Skill'))} — ${cleanSingleLine(it.detail || '')}`);
      if (it.path) console.log(`             File:   ${c.gray(cleanSingleLine(it.path))}`);
    }
    console.log('');
  }

  // Expanded diagnostics: cache bloat (> 250 MB)
  const cacheBloatItems = (diagnostics.items || []).filter((it) => it.kind === 'cache-bloat');
  if (cacheBloatItems.length > 0) {
    issueCount += cacheBloatItems.length;
    console.log(`  ${c.bold(c.yellow('[CACHE]'))}  ${cacheBloatItems.length} harness(es) exceed 250 MB cache/disk threshold:`);
    for (const it of cacheBloatItems) {
      console.log(
        `           ${c.bold(cleanSingleLine(it.title || 'Cache'))} (${formatBytes(it.sizeBytes || 0)}): ${cleanSingleLine(it.detail || '')}`
      );
      if (it.path) console.log(`             Path: ${c.gray(cleanSingleLine(it.path))}`);
    }
    console.log('');
  }

  // Expanded diagnostics: stale lockfiles
  const staleLockItems = (diagnostics.items || []).filter((it) => it.kind === 'stale-lock');
  if (staleLockItems.length > 0) {
    issueCount += staleLockItems.length;
    console.log(`  ${c.bold(c.yellow('[LOCK]'))}   ${staleLockItems.length} stale lockfile(s) detected:`);
    for (const it of staleLockItems) {
      console.log(
        `           ${c.bold(cleanSingleLine(it.title || 'Lockfile'))} (${formatBytes(it.sizeBytes || 0)}): ${cleanSingleLine(it.detail || '')}`
      );
      if (it.path) console.log(`             Path: ${c.gray(cleanSingleLine(it.path))}`);
    }
    console.log('');
  }

  // Environment & Readiness summary (Config Syntax, PATH Hygiene, Core Toolchains, Boolean Auth Presence)
  const cfgTotal = configResults.length;
  const cfgValid = configResults.filter((cfg) => cfg.valid === true).length;
  const cfgWarn = unreadableConfigs.length + skippedConfigs.length;
  const ph = diagnostics.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [] };
  if (ph.deadDirs.length > 0) issueCount++;

  const cfgSummaryParts = [c.green(`${cfgValid} valid`)];
  if (invalidConfigs.length > 0) cfgSummaryParts.push(c.red(`${invalidConfigs.length} invalid`));
  if (unreadableConfigs.length > 0) cfgSummaryParts.push(c.yellow(`${unreadableConfigs.length} unreadable`));
  if (skippedConfigs.length > 0) cfgSummaryParts.push(c.gray(`${skippedConfigs.length} skipped`));

  console.log(`  ${c.bold('Environment & Readiness:')}`);
  console.log(
    `           ${padRight(c.bold('Config syntax:'), 18)} ` +
      (cfgTotal === 0
        ? c.gray('no harness config files found')
        : invalidConfigs.length === 0 && cfgWarn === 0
          ? c.green(`${cfgValid}/${cfgTotal} valid`)
          : cfgSummaryParts.join(' · '))
  );
  console.log(
    `           ${padRight(c.bold('User PATH:'), 18)} ` +
      `${ph.totalEntries} entries (${c.green(`${ph.validDirs.length} valid`)}, ` +
      `${ph.deadDirs.length > 0 ? c.yellow(`${ph.deadDirs.length} dead`) : c.gray('0 dead')}, ` +
      `${ph.duplicates.length > 0 ? c.yellow(`${ph.duplicates.length} duplicate`) : c.gray('0 duplicate')})`
  );
  if (ph.deadDirs.length > 0) {
    const sampleDead = ph.deadDirs
      .slice(0, 4)
      .map((d) => cleanSingleLine(d))
      .join(', ');
    const more = ph.deadDirs.length > 4 ? ` (+${ph.deadDirs.length - 4} more)` : '';
    console.log(`           ${padRight('', 18)} ${c.gray(`Dead: ${sampleDead}${more}`)}`);
  }
  if (ph.duplicates.length > 0) {
    const sampleDups = ph.duplicates
      .slice(0, 3)
      .map((d) => cleanSingleLine(d))
      .join(', ');
    const more = ph.duplicates.length > 3 ? ` (+${ph.duplicates.length - 3} more)` : '';
    console.log(`           ${padRight('', 18)} ${c.gray(`Dupes: ${sampleDups}${more}`)}`);
  }

  const toolchains = diagnostics.toolchains || [];
  const readyTools = toolchains.filter((t) => t.available).length;
  const toolBadges = toolchains
    .map((t) => {
      const safeTool = cleanSingleLine(t.name);
      return t.available ? c.green(`${safeTool}:ok`) : t.essential ? c.yellow(`${safeTool}:missing`) : c.gray(`${safeTool}:missing`);
    })
    .join('  ');
  console.log(
    `           ${padRight(c.bold('Toolchains:'), 18)} ${readyTools}/${toolchains.length} ready${toolBadges ? ` — ${toolBadges}` : ''}`
  );

  // Strictly boolean auth presence (NEVER print auth values!)
  const auth = diagnostics.authPresence || { envVars: [], harnesses: [] };
  const envAuthPills = (auth.envVars || [])
    .map((ev) => {
      const safeVar = cleanSingleLine(ev.name);
      return ev.present ? c.green(`${safeVar}:present`) : c.gray(`${safeVar}:missing`);
    })
    .join('  ');
  console.log(`           ${padRight(c.bold('Auth env vars:'), 18)} ${envAuthPills || c.gray('none checked')}`);
  if ((auth.harnesses || []).length > 0) {
    const harnessAuthPills = auth.harnesses
      .map((ah) => {
        const safeH = cleanSingleLine(ah.id || ah.name);
        if (ah.status === 'present' || ah.present) return c.green(`${safeH}:present`);
        if (ah.status === 'n/a') return c.gray(`${safeH}:n/a`);
        return c.yellow(`${safeH}:missing`);
      })
      .join('  ');
    console.log(`           ${padRight(c.bold('Harness auth:'), 18)} ${harnessAuthPills}`);
  }
  console.log('');

  // Native harness doctors available
  const nativeTargetMap = new Map();
  for (const t of getBatchNativeDoctorTargets(harnesses)) {
    nativeTargetMap.set(t.id, { id: t.id, label: t.doctorAction?.label || `${t.id} doctor` });
  }
  for (const h of harnesses) {
    if (h.installed && h.doctorAction && !nativeTargetMap.has(h.id)) {
      nativeTargetMap.set(h.id, { id: h.id, label: h.doctorAction.label });
    }
  }
  const nativeDocs = [...nativeTargetMap.values()];
  if (nativeDocs.length) {
    console.log(`  ${c.bold('Native harness doctors available:')}`);
    for (const nd of nativeDocs) {
      console.log(`           ${padRight(c.cyan(`hm doctor ${cleanSingleLine(nd.id)}`), 26)} -> ${c.gray(cleanSingleLine(nd.label))}`);
    }
    console.log('');
  }

  const s = diagnostics.summary || { errors: 0, warnings: 0, info: 0 };
  if (issueCount === 0 && s.errors === 0 && s.warnings === 0) {
    console.log(`  ${c.green('All clean! No duplicates, broken installs, config errors, or ecosystem issues found.')}`);
  } else {
    console.log(
      `  ${c.bold('Summary:')} ` +
        `${s.errors > 0 ? c.red(`${s.errors} error(s)`) : c.green('0 errors')} · ` +
        `${s.warnings > 0 ? c.yellow(`${s.warnings} warning(s)`) : c.gray('0 warnings')} · ` +
        `${c.gray(`${s.info} info`)}`
    );
  }
  console.log(
    `  ${c.gray(`Tip: Run ${c.bold('hm doctor --report')} for a redacted Markdown report, or ${c.bold('hm doctor --json')} for JSON.`)}\n`
  );
}

async function cmdRepair(preScanned = null, fixAll = false) {
  const [{ scanHostHarnesses }, { repairHostHarness }] = await Promise.all([loadScanner(), loadUpdater()]);
  const harnesses = preScanned || (await scanHostHarnesses()).harnesses;
  const installed = harnesses.filter((h) => h.installed);
  const targetId = fixAll ? null : positional[0]?.toLowerCase();
  const isJson = flags.has('--json');

  const onLine = (line, isErr) => {
    if (isJson) return;
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  };

  let targets = [];
  if (fixAll || flags.has('--all') || !targetId) {
    targets = installed.filter((h) => h.health === 'needs-repair' && h.repairAction?.cmd);
    if (targets.length === 0) {
      if (isJson) {
        console.log(JSON.stringify({ ok: true, repaired: [], message: 'No broken harnesses currently need repair.' }, null, 2));
      } else {
        console.log(c.green('No broken harnesses currently need repair.'));
      }
      return;
    }
  } else {
    const found = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!found) {
      const msg = `Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`;
      if (isJson) {
        console.log(JSON.stringify({ ok: false, error: msg, repaired: [] }, null, 2));
      } else {
        console.error(c.red(msg));
      }
      process.exitCode = 1;
      return;
    }
    if (!found.repairAction?.cmd) {
      const msg = `${cleanSingleLine(found.name)} has no automated repair command configured.`;
      if (isJson) {
        console.log(JSON.stringify({ ok: false, error: msg, repaired: [] }, null, 2));
      } else {
        console.error(c.yellow(msg));
      }
      process.exitCode = 1;
      return;
    }
    targets = [found];
  }

  let allOk = true;
  const repaired = [];
  for (const h of targets) {
    const res = await repairHostHarness(h, onLine, { runDoctorAfter: true });
    if (!res.ok) allOk = false;
    repaired.push({
      id: h.id,
      name: h.name,
      ok: Boolean(res.ok),
      code: res.code ?? null,
      ...(res.error ? { error: res.error } : {}),
    });
  }
  if (isJson) {
    console.log(JSON.stringify({ ok: allOk, repaired }, null, 2));
  }
  process.exitCode = allOk ? 0 : 1;
}

function getDedupeActiveCopyUnsafeReason(target, activeCopy, toRemove = []) {
  if (!activeCopy || activeCopy.role !== 'ACTIVE') {
    return 'active copy is not a healthy binary';
  }
  if (
    /shim/i.test(activeCopy.source || '') ||
    Boolean(target.shimOnly) ||
    Boolean(target.shimWarning) ||
    target.health === 'shim-only'
  ) {
    const detail = cleanSingleLine(activeCopy.source || target.healthNote || 'shim');
    return `active copy is a shim (${detail})`;
  }
  if (target.health === 'needs-repair' || Boolean(target.needsRepair)) {
    const detail = cleanSingleLine(target.healthNote || 'needs-repair');
    return `active copy needs repair (${detail})`;
  }
  if (target.health && target.health !== 'ok') {
    const note = target.healthNote ? ` — ${cleanSingleLine(target.healthNote)}` : '';
    return `active copy is not a healthy binary (health: ${cleanSingleLine(target.health)}${note})`;
  }
  if (!activeCopy.path || !fs.existsSync(activeCopy.path)) {
    return 'active executable path does not exist on disk';
  }
  if (
    target.probeFailed === true ||
    target.probeTimedOut === true ||
    !activeCopy.version ||
    activeCopy.version === 'unknown' ||
    /package\.json/i.test(String(target.versionSource || ''))
  ) {
    return 'active executable version could not be directly probed';
  }
  const norm = (p) => {
    try {
      const rp = fs.realpathSync(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    } catch {
      const rp = path.resolve(p);
      return (IS_WIN ? rp.toLowerCase() : rp).replace(/[\\/]+$/, '');
    }
  };
  const keepNorm = norm(activeCopy.path);
  const keepDirNorm = norm(path.dirname(activeCopy.path));
  for (const dup of toRemove) {
    const act = dup?.removeAction;
    if (!act) continue;
    const candidates = [
      dup.path,
      act.path,
      act.targetPath,
      act.packageDir,
      act.prefix,
      ...(Array.isArray(act.paths) ? act.paths : []),
    ].filter((v) => typeof v === 'string' && v.trim());
    for (const cPath of candidates) {
      const cNorm = norm(cPath);
      if (
        cNorm === keepNorm ||
        keepNorm.startsWith(cNorm + path.sep) ||
        (act.prefix && norm(act.prefix) === keepDirNorm) ||
        (act.cmd && activeCopy.removeAction?.label && act.label === activeCopy.removeAction.label)
      ) {
        return `duplicate removal action (${cleanSingleLine(act.label || cPath)}) overlaps the kept installation`;
      }
    }
  }
  return null;
}

async function cmdDedupe() {
  const [{ scanHostHarnesses }, { removeInstallAction, formatBytes }] = await Promise.all([loadScanner(), loadUpdater()]);
  const { harnesses } = await scanHostHarnesses();
  const withDups = harnesses.filter((h) => h.installed && h.duplicates?.length > 0);
  const dryRun = flags.has('--dry-run');
  const autoYes = flags.has('--yes') || flags.has('-y');
  const isInteractive = isInteractiveTerminal();

  if (withDups.length === 0) {
    console.log(c.green('No duplicate harness installations detected.'));
    return;
  }

  const targetId = positional[0]?.toLowerCase();
  let target = null;
  if (targetId) {
    target = withDups.find((h) => h.id === targetId || h.commands.includes(targetId));
    if (!target) {
      console.error(c.red(`No duplicates found for "${targetId}". Harnesses with duplicates: ${withDups.map((h) => h.id).join(', ')}`));
      process.exitCode = 1;
      return;
    }
  } else if (withDups.length === 1) {
    target = withDups[0];
  } else {
    console.log(`\n${c.bold(c.cyan('Harnesses with duplicate installations:'))}\n`);
    for (const h of withDups) {
      console.log(`  ${padRight(c.cyan(h.id), 12)} ${h.name} (${h.duplicates.length + 1} copies)`);
    }
    console.log(`\nRun ${c.bold('hm dedupe <id>')} to choose which copy to keep.\n`);
    return;
  }

  const copies = [
    {
      index: 1,
      role: 'ACTIVE',
      source: target.source,
      version: target.installedVersion,
      path: target.activePath,
      sizeBytes: target.sizeBytes,
      removeAction: target.removeAction,
    },
    ...target.duplicates.map((d, i) => ({
      index: i + 2,
      role: 'DUPLICATE',
      source: d.source,
      version: d.version || 'unknown',
      path: d.path,
      sizeBytes: d.sizeBytes,
      removeAction: d.removeAction,
    })),
  ];

  console.log(`\n${c.bold(c.cyan(`Deduplicate ${target.name}`))} (${copies.length} installs found)\n`);
  for (const cp of copies) {
    const badge = cp.role === 'ACTIVE' ? c.green('[ACTIVE]   ') : c.yellow('[DUPLICATE]');
    const sz = cp.sizeBytes ? ` (${formatBytes(cp.sizeBytes)})` : '';
    console.log(`  ${c.bold(`[${cp.index}]`)} ${badge} ${c.bold(cp.source)}  v${cp.version}${sz}`);
    console.log(`      Path:   ${c.gray(cp.path)}`);
    console.log(`      Remove: ${c.gray(cp.removeAction?.label || 'Manual removal')}`);
  }
  console.log('');

  if (dryRun) {
    const defaultRemove = copies.slice(1);
    console.log(c.bold('Dry-run preview (if keeping [1] Active):'));
    for (const r of defaultRemove) {
      console.log(`  Would run: ${c.cyan(r.removeAction?.label || 'Manual')}`);
    }
    console.log('');
    return;
  }

  const executeRemoval = async (keep, toRemove) => {
    console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${keep.path})`);
    for (const r of toRemove) {
      console.log(`  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(r.removeAction?.label || 'Manual')}`);
    }
    const onLine = (line, isErr) => (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    let allOk = true;
    for (const r of toRemove) {
      console.log(c.bold(c.cyan(`\n=== Removing [${r.index}] ${r.source} ===`)));
      const res = await removeInstallAction(r.removeAction, onLine);
      if (!res.ok) allOk = false;
    }
    console.log(allOk ? c.green(`\nDone! ${target.name} is now deduplicated.`) : c.yellow('\nFinished with some warnings/errors above.'));
    process.exitCode = allOk ? 0 : 1;
  };

  if (autoYes) {
    const unsafeReason = getDedupeActiveCopyUnsafeReason(target, copies[0], copies.slice(1));
    if (unsafeReason) {
      console.error(
        c.red(
          `Refusing unattended deduplication for ${target.name} with --yes: ${unsafeReason}. Run \`hm dedupe ${target.id}\` interactively to choose which copy to keep.`
        )
      );
      process.exitCode = 1;
      return;
    }
    await executeRemoval(copies[0], copies.slice(1));
    return;
  }

  if (!isInteractive) {
    console.error(c.red('Non-interactive/CI terminal detected; re-run with --dry-run or --yes.'));
    process.exitCode = 1;
    return;
  }

  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  try {
    const choice = (await rl.question(`Which copy do you want to KEEP? [1-${copies.length}, or q to cancel]: `)).trim().toLowerCase();
    if (!choice || choice === 'q') {
      console.log(c.gray('Cancelled.'));
      return;
    }
    const keepIdx = Number(choice);
    if (!Number.isInteger(keepIdx) || keepIdx < 1 || keepIdx > copies.length) {
      console.error(c.red(`Invalid selection: ${choice}`));
      process.exitCode = 1;
      return;
    }

    const keep = copies[keepIdx - 1];
    const toRemove = copies.filter((_, idx) => idx !== keepIdx - 1);

    console.log(`\n  ${c.green('KEEP:')}   [${keep.index}] ${keep.source} (${keep.path})`);
    for (const r of toRemove) {
      console.log(`  ${c.red('REMOVE:')} [${r.index}] ${r.source} -> ${c.cyan(r.removeAction?.label || 'Manual')}`);
    }

    const confirm = (await rl.question(`\nProceed with removing ${toRemove.length} copy/copies? [y/N]: `)).trim().toLowerCase();
    if (confirm !== 'y' && confirm !== 'yes') {
      console.log(c.gray('Cancelled.'));
      return;
    }

    const onLine = (line, isErr) => (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
    let allOk = true;
    for (const r of toRemove) {
      console.log(c.bold(c.cyan(`\n=== Removing [${r.index}] ${r.source} ===`)));
      const res = await removeInstallAction(r.removeAction, onLine);
      if (!res.ok) allOk = false;
    }

    console.log(allOk ? c.green(`\nDone! ${target.name} is now deduplicated.`) : c.yellow('\nFinished with some warnings/errors above.'));
    process.exitCode = allOk ? 0 : 1;
  } finally {
    rl.close();
  }
}

async function cmdClean() {
  const [{ scanLeftoverArtifacts }, { cleanLeftoverArtifacts, formatBytes }] = await Promise.all([loadScanner(), loadUpdater()]);
  const artifacts = scanLeftoverArtifacts();
  const includeDirs = flags.has('--all');
  const purge = flags.has('--purge') || includeDirs;
  const keepLatestOld = !purge && Boolean(loadConfig().keepLatestOldBackup);
  if (artifacts.length === 0) {
    console.log(c.green('No leftover backup artifacts to clean.'));
    return;
  }
  if (flags.has('--dry-run')) {
    const keepSet = new Set();
    if (keepLatestOld && !includeDirs) {
      const groups = new Map();
      const norm = (s) => (IS_WIN ? s.toLowerCase() : s);
      for (const item of artifacts) {
        if (item.isDirectory || item.type !== 'old-binary') continue;
        const rawName = item?.name || path.basename(item?.path || '');
        const base = norm(rawName.replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '').replace(/\.exe\.old\..*$/i, '.exe'));
        const dir = norm(path.dirname(item?.path || ''));
        const key = `${dir}::${base}`;
        if (!groups.has(key)) groups.set(key, []);
        let mtime = item.mtimeMs || 0;
        if (!mtime) {
          try { mtime = fs.statSync(item.path).mtimeMs; } catch {}
        }
        groups.get(key).push({ item, mtime });
      }
      for (const entries of groups.values()) {
        entries.sort((a, b) => b.mtime - a.mtime);
        keepSet.add(entries[0].item.path);
      }
    }
    const wouldRemove = [];
    let keptCount = 0;
    let skippedDirCount = 0;
    let wouldFreeBytes = 0;
    for (const item of artifacts) {
      if (item.isDirectory && !includeDirs) {
        skippedDirCount++;
        continue;
      }
      if (keepSet.has(item.path)) {
        keptCount++;
        continue;
      }
      wouldRemove.push(item);
      wouldFreeBytes += item.sizeBytes || 0;
    }
    console.log(c.bold('Dry-run preview (no files will be deleted):'));
    if (wouldRemove.length === 0) {
      console.log(c.gray('  Would remove 0 artifact(s).'));
    } else {
      for (const item of wouldRemove) {
        console.log(`  Would remove: ${c.cyan(cleanSingleLine(item.path || ''))} (${formatBytes(item.sizeBytes || 0)})`);
      }
      console.log(c.green(`Would remove ${wouldRemove.length} artifact(s), freeing ${formatBytes(wouldFreeBytes)}.`));
    }
    if (keptCount > 0) {
      console.log(c.gray(`Would keep ${keptCount} newest .old binary for rollback (pass --purge or --all to include).`));
    }
    if (skippedDirCount > 0) {
      console.log(c.gray(`Would skip ${skippedDirCount} .broken-* director(ies) (pass --all to include).`));
    }
    return;
  }
  const res = cleanLeftoverArtifacts(artifacts, { includeDirs, keepLatestOld });
  console.log(c.green(`Removed ${res.removedCount} artifact(s), freed ${formatBytes(res.freedBytes)}.`));
  if (res.keptCount > 0) {
    console.log(c.gray(`Kept ${res.keptCount} newest .old binary for rollback (pass --purge or --all to delete everything).`));
  }
  if (!includeDirs && artifacts.some((a) => a.isDirectory)) {
    console.log(c.gray('Skipped .broken-* directories (pass --all to remove them too).'));
  }
  for (const e of res.errors) {
    console.error(c.red(`Failed to remove ${e.path}: ${e.error}`));
  }
  if (res.errors.length > 0) {
    process.exitCode = 1;
  }
}

function resolveDiscoverWorksWith(item) {
  const worksWith = Array.isArray(item?.worksWith)
    ? item.worksWith.map((v) => cleanSingleLine(String(v || ''))).filter(Boolean)
    : [];
  const rawLabel =
    typeof item?.worksWithLabel === 'string' && item.worksWithLabel.trim()
      ? cleanSingleLine(item.worksWithLabel)
      : worksWith.length > 0
        ? worksWith.join(', ')
        : null;
  const isUniversal =
    !rawLabel ||
    Boolean(item?.worksWithInfo?.isUniversal) ||
    worksWith.some((v) => v === '*' || v.toLowerCase() === 'all' || v.toLowerCase() === 'any') ||
    /^(?:all|any|universal)(?:\s+harnesses)?$/i.test(rawLabel);
  return {
    worksWith,
    worksWithLabel: rawLabel,
    isUniversal,
  };
}

async function cmdDiscover() {
  if (flags.has('--update')) {
    await runRegistryUpdate({ json: flags.has('--json') });
    return;
  }
  const [
    {
      buildDiscoverCatalog,
      applyDiscoverCategoryLimit,
      SKILL_CATEGORIES,
      normalizeSkillCategory,
      filterDiscoverBySkillCategory,
    },
    { scanHostHarnesses },
    { scanDesktopApps },
    { refreshRemoteRegistry },
    { checkLatestVersions, formatStars },
    { scanEcosystem },
  ] = await Promise.all([
    loadDiscover(),
    loadScanner(),
    loadDesktop(),
    loadRegistry(),
    loadVersions(),
    loadEcosystem(),
  ]);

  const cfg = loadConfig();
  const kindFilter = positional[0]?.toLowerCase() || 'all';
  const aliasMap = {
    all: 'all',
    new: 'new',
    newest: 'new',
    cli: 'cli',
    tui: 'cli',
    app: 'app',
    apps: 'app',
    desktop: 'app',
    util: 'utility',
    utils: 'utility',
    utility: 'utility',
    utilities: 'utility',
    mcp: 'mcp',
    mcps: 'mcp',
    skill: 'skill',
    skills: 'skill',
    lsp: 'lsp',
    lsps: 'lsp',
  };
  const normFilter = aliasMap[kindFilter] || kindFilter;
  let skillCategoryFilter = null;
  if (flags.has('--category')) {
    const normalizedCat = normalizeSkillCategory(cliCategoryOverride);
    if (!normalizedCat) {
      const validSlugs = ['all', ...SKILL_CATEGORIES.map((s) => s.slug)].join(', ');
      console.error(
        c.red(`Invalid --category "${cleanSingleLine(cliCategoryOverride || '')}". Valid skill categories: ${validSlugs}.`)
      );
      process.exitCode = 2;
      return;
    }
    if (normFilter !== 'all' && normFilter !== 'skill') {
      console.error(c.red('Option `--category` applies to Discover skills (`hm discover skills --category <slug>`).'));
      process.exitCode = 2;
      return;
    }
    skillCategoryFilter = normalizedCat;
  }
  const effectiveFilter = skillCategoryFilter && normFilter === 'all' ? 'skill' : normFilter;
  const needsHarnesses = effectiveFilter === 'all' || effectiveFilter === 'cli' || effectiveFilter === 'new';
  const needsDesktop = (effectiveFilter === 'all' || effectiveFilter === 'app' || effectiveFilter === 'new') && (flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps));

  const [hostRes, desktopInfo, regRes] = await Promise.all([
    needsHarnesses ? scanHostHarnesses() : Promise.resolve({ harnesses: [] }),
    needsDesktop ? scanDesktopApps() : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
    refreshRemoteRegistry({ force: flags.has('--fresh') }).catch(() => null),
  ]);
  const harnesses = hostRes.harnesses;
  if (needsHarnesses) {
    await checkLatestVersions(harnesses, { force: flags.has('--fresh'), includeStars: true });
  }
  const ecosystem = scanEcosystem();
  let limitPerCat = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
  if (cliLimitOverride !== null) {
    if (cliLimitOverride.toLowerCase() === 'all' || cliLimitOverride === '0') {
      limitPerCat = 0;
    } else {
      const parsed = Number(cliLimitOverride);
      if (!Number.isInteger(parsed) || parsed < 1) {
        console.error(c.red(`Invalid --limit value "${cleanSingleLine(cliLimitOverride)}". Use a positive integer or "all".`));
        process.exitCode = 2;
        return;
      }
      limitPerCat = parsed;
    }
  }
  // Filter & sort the full catalog FIRST, then cap per category so `new` and filtered items aren't dropped early
  const onlyNewOrHot = flags.has('--new');
  const sortTrending = flags.has('--trending');
  const fullItems = buildDiscoverCatalog(
    { harnesses, desktopInfo, ecosystem },
    { registry: regRes?.registry, harnessesScanned: needsHarnesses }
  );
  let filtered =
    effectiveFilter === 'all'
      ? fullItems
      : effectiveFilter === 'new'
        ? fullItems.filter((it) => it.isNew).sort((a, b) => (b.addedAt || '').localeCompare(a.addedAt || ''))
        : effectiveFilter === 'cli'
          ? fullItems.filter((it) => it.discoverKind === 'cli' || it.discoverKind === 'tui')
          : fullItems.filter((it) => it.discoverKind === effectiveFilter);
  if (skillCategoryFilter && skillCategoryFilter !== 'all') {
    filtered = filterDiscoverBySkillCategory(filtered, skillCategoryFilter);
  }
  if (onlyNewOrHot) {
    filtered = filtered.filter((it) => (it.isNew || it.isTrending) && !it.archived);
  }
  if (sortTrending) {
    const momentum = (it) => (Number(it?.starDelta7d) || 0) * 4 + (Number(it?.starDelta30d) || 0);
    filtered = [...filtered].sort(
      (a, b) =>
        (a.archived ? 1 : 0) - (b.archived ? 1 : 0) ||
        momentum(b) - momentum(a) ||
        (b.isNew ? 1 : 0) - (a.isNew ? 1 : 0) ||
        (b.stars || 0) - (a.stars || 0) ||
        (a.popularRank ?? 99) - (b.popularRank ?? 99) ||
        String(a.name || '').localeCompare(String(b.name || ''))
    );
  }
  const items = applyDiscoverCategoryLimit(filtered, limitPerCat);

  if (flags.has('--json')) {
    const jsonItems = items.map((it) => {
      const compat = resolveDiscoverWorksWith(it);
      return {
        ...it,
        starDelta7d: it.starDelta7d ?? null,
        starDelta30d: it.starDelta30d ?? null,
        lastPushedAt: it.lastPushedAt ?? null,
        archived: Boolean(it.archived),
        isTrending: Boolean(it.isTrending),
        isStale: Boolean(it.isStale),
        velocityLabel: typeof it.velocityLabel === 'string' ? it.velocityLabel : '',
        worksWith: compat.worksWith,
        worksWithLabel: compat.worksWithLabel,
        ...(it.discoverKind === 'skill'
          ? {
              skillCategory: it.skillCategory || null,
              skillCategoryLabel: it.skillCategoryLabel || null,
            }
          : {}),
      };
    });
    console.log(JSON.stringify(jsonItems, null, 2));
    return;
  }

  const modeNotes = [effectiveFilter];
  if (skillCategoryFilter && skillCategoryFilter !== 'all') modeNotes.push(`category:${skillCategoryFilter}`);
  if (onlyNewOrHot) modeNotes.push('new & trending');
  if (sortTrending) modeNotes.push('trending');
  console.log(`\n${c.bold(c.cyan(`Discover AI Harnesses, Apps, Utilities, MCPs & Skills (${modeNotes.join(' · ')})`))}\n`);
  console.log(
    '  ' +
      padRight(c.bold('TYPE'), 8) +
      padRight(c.bold('ID'), 24) +
      padRight(c.bold('NAME'), 24) +
      padRight(c.bold('STARS'), 8) +
      c.bold('DESCRIPTION')
  );
  console.log('  ' + c.gray(BOX.h.repeat(112)));

  if (items.length === 0) {
    console.log(`  ${c.gray('No matching Discover entries.')}`);
  }
  for (const h of items) {
    const kindStr = h.discoverKind === 'utility' ? 'UTIL' : (h.discoverKind || 'cli').toUpperCase();
    const velClean = !h.archived && h.velocityLabel ? cleanSingleLine(h.velocityLabel) : '';
    const newTag = !h.archived && h.isNew ? ` ${c.yellow('[NEW]')}` : '';
    const hotTag =
      !h.archived && h.isTrending
        ? ` ${c.green(velClean ? `[HOT ${velClean}]` : '[HOT]')}`
        : velClean
          ? ` ${c.gray(`[${velClean}]`)}`
          : '';
    const archivedTag = h.archived ? ` ${c.yellow('[ARCHIVED]')}` : '';
    const skillCatTag = h.discoverKind === 'skill' && h.skillCategoryShortLabel ? ` ${c.cyan(`[${h.skillCategoryShortLabel}]`)}` : '';
    const stateTag = h.alreadyInstalled ? ` ${c.green('[installed]')}` : '';
    const nameDisplay = h.homepage ? linkUrl(h.homepage, h.name) : h.name;
    console.log(
      '  ' +
        padRight(c.yellow(kindStr), 8) +
        padRight(c.cyan(h.id), 24) +
        padRight(nameDisplay, 24) +
        padRight(h.stars ? c.yellow(formatStars(h.stars)) : c.gray('—'), 8) +
        h.description +
        skillCatTag +
        newTag +
        hotTag +
        archivedTag +
        stateTag
    );
    const installLine = `Install: ${h.defaultInstall?.label || 'Manual'}`;
    const compat = resolveDiscoverWorksWith(h);
    const showWorksHint =
      Boolean(compat.worksWithLabel) &&
      (!compat.isUniversal ||
        h.discoverKind === 'utility' ||
        h.discoverKind === 'skill' ||
        h.discoverKind === 'mcp' ||
        h.discoverKind === 'lsp');
    let worksSuffix = '';
    if (showWorksHint) {
      const maxWorksLen = 36;
      const ellipsis = getIconMode() === 'ascii' ? '...' : '…';
      const compactLabel =
        compat.worksWithLabel.length > maxWorksLen
          ? compat.worksWithLabel.slice(0, maxWorksLen - ellipsis.length) + ellipsis
          : compat.worksWithLabel;
      worksSuffix = `  ${c.cyan(`[works: ${compactLabel}]`)}`;
    }
    const homeSuffix = h.homepage ? `  ·  ${linkUrl(h.homepage)}` : '';
    console.log('  ' + ' '.repeat(32) + c.gray(installLine) + worksSuffix + (homeSuffix ? c.gray(homeSuffix) : ''));
  }
  console.log(
    `\n  Filter: ${c.bold('hm discover [new|cli|apps|utils|mcp|skills|lsp]')} (${c.bold('--new')} ${c.bold('--trending')})  ·  Cap: ${c.bold(limitPerCat > 0 ? `top ${limitPerCat}/cat` : 'all')} (--limit <N|all>)  ·  Refresh: ${c.bold('hm discover --update')}  ·  Install: ${c.bold('hm install <id>')}\n`
  );
}

async function cmdUpdate() {
  const [{ scanHostHarnesses }, { checkLatestVersions }, { updateHostHarness }] = await Promise.all([
    loadScanner(),
    loadVersions(),
    loadUpdater(),
  ]);
  const { harnesses } = await scanHostHarnesses();
  await checkLatestVersions(harnesses, { force: true, includeStars: false });
  const installed = harnesses.filter((h) => h.installed);

  const onLine = (line, isErr) => {
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  };

  if (flags.has('--all')) {
    const targets = installed.filter((h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && h.updateAction?.cmd);
    if (targets.length === 0) {
      console.log(c.green('All updatable harnesses are already up to date!'));
      return;
    }
    let failed = 0;
    for (const h of targets) {
      console.log(c.bold(c.cyan(`\n=== Updating ${h.name} (${h.installedVersion} -> ${h.latestVersion}) ===`)));
      const res = await updateHostHarness(h, onLine);
      if (!res.ok) failed++;
    }
    if (failed > 0) process.exitCode = 1;
    return;
  }

  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    console.error('Specify a harness id (e.g. `hm update claude`) or `--all`.');
    process.exitCode = 1;
    return;
  }

  const target = installed.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    console.error(c.red(`Harness "${cleanSingleLine(targetId)}" is not installed on ${getPlatformLabel()}.`));
    process.exitCode = 1;
    return;
  }

  console.log(c.bold(c.cyan(`Updating ${target.name}…`)));
  const res = await updateHostHarness(target, onLine);
  process.exitCode = res.ok ? 0 : 1;
}

async function cmdInstall() {
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    console.error('Specify a canonical id from `hm discover` (e.g. `hm install gemini`, `hm install util-tokenade`, `hm install skill-superpowers`).');
    process.exitCode = 1;
    return;
  }
  const [
    { scanHostHarnesses },
    { scanDesktopApps },
    { scanEcosystem },
    { buildDiscoverCatalog },
    { refreshRemoteRegistry },
    { installDiscoverHarness },
  ] = await Promise.all([
    loadScanner(),
    loadDesktop(),
    loadEcosystem(),
    loadDiscover(),
    loadRegistry(),
    loadUpdater(),
  ]);
  const cfg = loadConfig();
  const detectDesktop = flags.has('--desktop') || (!flags.has('--no-desktop') && cfg.detectDesktopApps);
  const [{ harnesses }, desktopInfo] = await Promise.all([
    scanHostHarnesses(),
    detectDesktop ? scanDesktopApps() : Promise.resolve({ apps: [], installed: [], appxAvailable: false }),
  ]);
  const ecosystem = scanEcosystem();

  const resolveCandidates = (registryOverride = null) => {
    const discoverItems = buildDiscoverCatalog(
      { harnesses, desktopInfo, ecosystem },
      { includeInstalledApps: true, includeInstalledHarnesses: true, ...(registryOverride ? { registry: registryOverride } : {}) }
    );
    const scannedCliIds = new Set();
    const allCandidates = [];
    for (const h of harnesses) {
      const key = h.id.toLowerCase();
      if (!scannedCliIds.has(key)) {
        scannedCliIds.add(key);
        allCandidates.push({ ...h, _kind: 'cli' });
      }
    }
    for (const it of discoverItems) {
      const key = it.id.toLowerCase();
      // Only deduplicate the Discover mirror of an already-scanned local CLI harness;
      // preserve distinct items across categories so cross-category ID collisions are caught as ambiguous.
      const isScannedHarnessMirror =
        scannedCliIds.has(key) && (it.discoverKind === 'cli' || it.discoverKind === 'tui') && !it.fromRemoteRegistry;
      if (isScannedHarnessMirror) continue;
      allCandidates.push(it);
    }
    // 1. Prefer exact canonical ID match — reject if multiple distinct items collide on the exact ID
    const exactMatches = allCandidates.filter((it) => it.id.toLowerCase() === targetId);
    if (exactMatches.length === 1) return { target: exactMatches[0], exact: true, ambiguous: null };
    if (exactMatches.length > 1) return { target: null, exact: true, ambiguous: exactMatches };
    // 2. Fallback to short alias / command ONLY when unambiguous (matches exactly 1 item)
    const aliasMatches = allCandidates.filter(
      (it) =>
        it.id.toLowerCase().replace(/^(?:app|util|mcp|skill|lsp)-/, '') === targetId ||
        (Array.isArray(it.commands) && it.commands.some((cmdName) => cmdName.toLowerCase() === targetId)) ||
        (it.checkCmd && it.checkCmd.toLowerCase() === targetId)
    );
    if (aliasMatches.length === 1) return { target: aliasMatches[0], exact: false, ambiguous: null };
    if (aliasMatches.length > 1) return { target: null, exact: false, ambiguous: aliasMatches };
    return { target: null, exact: false, ambiguous: null };
  };

  let resolved = resolveCandidates();
  // Whenever there is no exact canonical ID locally (miss, alias-only, or ambiguous alias),
  // refresh the remote registry once so a fresh canonical remote ID wins before alias ambiguity.
  if (!resolved.exact) {
    const regRes = await refreshRemoteRegistry({ force: true }).catch(() => null);
    if (regRes?.registry) {
      resolved = resolveCandidates(regRes.registry);
    }
  }
  if (resolved.ambiguous) {
    if (resolved.exact) {
      const details = resolved.ambiguous
        .map((m) => `${m.id} (${m.discoverKind || m._kind || 'item'}: ${m.name})`)
        .join(', ');
      console.error(
        c.red(`Conflicting exact ID "${targetId}" across multiple items: ${details}. Rename the custom entry or install via the TUI Discover tab.`)
      );
    } else {
      console.error(
        c.red(`Ambiguous ID "${targetId}". Specify one of: ${resolved.ambiguous.map((m) => m.id).join(', ')}`)
      );
    }
    process.exitCode = 1;
    return;
  }
  const target = resolved.target;

  if (!target) {
    console.error(c.red(`Unknown item "${targetId}". Run \`hm discover\` to see available IDs.`));
    process.exitCode = 1;
    return;
  }
  if (target.alreadyInstalled && target.discoverKind === 'app') {
    console.log(c.green(`${target.name} is already installed on this machine.`));
    return;
  }
  console.log(c.bold(c.cyan(`Installing ${target.name}…`)));
  const res = await installDiscoverHarness(target, (line, isErr) => {
    (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
  });
  process.exitCode = res.ok ? 0 : 1;
}

async function cmdDesktop() {
  const [{ scanHostHarnesses }, { scanDesktopApps }] = await Promise.all([loadScanner(), loadDesktop()]);
  const cfg = loadConfig();
  const [{ harnesses }, desktopInfo] = await Promise.all([
    scanHostHarnesses(),
    scanDesktopApps(),
  ]);

  if (flags.has('--json')) {
    console.log(JSON.stringify({ enabled: cfg.detectDesktopApps, ...desktopInfo }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('Companion AI Desktop Apps'))}\n`);
  if (desktopInfo.installed.length === 0) {
    console.log(`  ${c.gray('No companion AI desktop apps detected.')}\n`);
    return;
  }

  console.log(
    '  ' +
      padRight(c.bold('APP'), 20) +
      padRight(c.bold('VERSION'), 18) +
      padRight(c.bold('ARCH'), 9) +
      padRight(c.bold('SOURCE'), 15) +
      padRight(c.bold('LINKED CLI'), 18) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(114)));

  for (const app of desktopInfo.installed) {
    const linked = app.harnessId ? harnesses.find((h) => h.id === app.harnessId) : null;
    const archCol = app.archMismatch
      ? app.archStatus === 'incompatible'
        ? c.red(`${icons.error} ${app.arch}`)
        : c.yellow(`${icons.warn} ${app.arch}`)
      : app.arch
        ? c.green(app.arch)
        : c.gray('—');
    const cliCol = linked
      ? linked.installed
        ? c.green(`${icons.cli} ${linked.id} ${linked.installedVersion || ''}`.trim())
        : c.gray(`${icons.avail} ${linked.id} (off)`)
      : c.gray('—');
    console.log(
      '  ' +
        padRight(c.bold(app.name), 19) + ' ' +
        padRight(app.version || '—', 17) + ' ' +
        padRight(archCol, 8) + ' ' +
        padRight(app.source || '—', 14) + ' ' +
        padRight(cliCol, 17) + ' ' +
        c.gray(app.installPath || '—')
    );
  }

  console.log('');
  console.log(
    `  ${c.bold(`${desktopInfo.installed.length} detected`)} · Auto-detect in TUI/status: ` +
      (cfg.detectDesktopApps ? c.green('ON') : c.yellow('OFF')) +
      c.gray(` (toggle via \`hm config desktop ${cfg.detectDesktopApps ? 'off' : 'on'}\` or [a] in Installed tab)`)
  );
  if (!desktopInfo.appxAvailable) {
    console.log(`  ${c.yellow('Note:')} MSIX Store package query was unavailable in this shell (showing direct .exe installs only).`);
  }
  console.log('');
}

function reportConfigWriteFailure(res, actionDesc, fallbackPath = getConfigPath()) {
  const safePath = cleanSingleLine(res?.path || fallbackPath);
  const safeErr = cleanSingleLine(res?.error || 'unknown error');
  if (flags.has('--json')) {
    console.log(JSON.stringify({ ok: false, error: `Failed to ${actionDesc}: ${safeErr}`, path: safePath }, null, 2));
  } else {
    console.error(c.red(`Failed to ${actionDesc} (${safePath}): ${safeErr}`));
  }
  process.exitCode = 1;
}

function reportConfigError(msg, exitCode = 2) {
  if (flags.has('--json')) {
    console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
  } else {
    console.error(c.red(msg));
  }
  process.exitCode = exitCode;
}

function persistConfigOrFail(patch, actionDesc) {
  const res = saveConfigSafe(patch);
  if (!res.ok) {
    reportConfigWriteFailure(res, actionDesc);
    return null;
  }
  return res;
}

const PURGE_OWNED_FILES = [
  'config.json',
  'version-cache.json',
  'self-update-cache.json',
  'wsl-cache.json',
  'registry-cache.json',
];
const PURGE_OWNED_DIRS = ['registry-cache', 'themes'];

function isSafePurgeDir(dirPath) {
  if (typeof dirPath !== 'string' || !dirPath.trim()) return false;
  const resolved = path.resolve(dirPath);
  const root = path.parse(resolved).root;
  const home = path.resolve(os.homedir());
  const norm = (p) => (IS_WIN ? p.toLowerCase() : p).replace(/[\\/]+$/, '');
  if (!norm(resolved) || norm(resolved) === norm(root) || norm(resolved) === norm(home)) {
    return false;
  }
  if (path.basename(resolved).toLowerCase() !== 'harness-manager') {
    return false;
  }
  try {
    const st = fs.lstatSync(resolved);
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  } catch (err) {
    if (err?.code === 'ENOENT') return true;
    return false;
  }
  return true;
}

async function cmdConfig() {
  const key = positional[0]?.toLowerCase();
  const val = positional[1]?.toLowerCase();

  if (!key || key === 'show') {
    const cfg = loadConfig();
    if (flags.has('--json')) {
      console.log(JSON.stringify({ path: getConfigPath(), config: cfg }, null, 2));
      return;
    }
    const iconState = resolveIconMode(cfg.icons, cliIconOverride);
    const effectiveRegUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
    console.log(`\n${c.bold(c.cyan('Harness Manager Config'))}`);
    console.log(`  File:              ${c.gray(getConfigPath())}`);
    console.log(`  detectDesktopApps: ${cfg.detectDesktopApps ? c.green('on') : c.yellow('off')}`);
    const activeTheme = getTheme();
    console.log(
      `  theme:             ${c.cyan(activeTheme.id)} ${c.gray(`(${activeTheme.name})`)}${activeTheme.custom ? ` ${c.yellow('[custom]')}` : ''}`
    );
    console.log(`  themesDir:         ${c.gray(cleanSingleLine(getThemesDir()))}`);
    console.log(`  mouse:             ${(cfg.mouse ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  keepLatestOld:     ${(cfg.keepLatestOldBackup ?? true) ? c.green('on') : c.yellow('off')}`);
    const lim = typeof cfg.discoverLimitPerCategory === 'number' ? cfg.discoverLimitPerCategory : 10;
    console.log(`  discoverLimit:     ${c.cyan(lim > 0 ? `${lim} per category` : 'all (unlimited)')}`);
    console.log(`  registryUrl:       ${c.gray(linkUrl(effectiveRegUrl))}`);
    console.log(
      `  icons:             ${c.cyan(cfg.icons || 'auto')} ${c.gray(`(active: ${iconState.mode} · ${iconState.detection.reason})`)}`
    );
    console.log(`  viewMode:          ${c.cyan(cfg.viewMode || 'simple')}`);
    console.log(`  density:           ${c.cyan(cfg.density || 'comfortable')}`);
    console.log(`  reducedMotion:     ${cfg.reducedMotion ? c.green('on') : c.yellow('off')}`);
    console.log(`  showWhatsNew:      ${(cfg.showWhatsNew ?? true) ? c.green('on') : c.yellow('off')}`);
    console.log(`  lastSeenVersion:   ${cfg.lastSeenVersion ? c.cyan(cfg.lastSeenVersion) : c.gray('none')}`);
    const uiOverrides = [];
    if (cfg.ui?.inspectorMode) uiOverrides.push(`inspector=${cfg.ui.inspectorMode}`);
    if (typeof cfg.ui?.showRamChip === 'boolean') uiOverrides.push(`ramChip=${cfg.ui.showRamChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showDoctorChip === 'boolean') uiOverrides.push(`doctorChip=${cfg.ui.showDoctorChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showWslChip === 'boolean') uiOverrides.push(`wslChip=${cfg.ui.showWslChip ? 'on' : 'off'}`);
    if (typeof cfg.ui?.showThemeHint === 'boolean') uiOverrides.push(`themeHint=${cfg.ui.showThemeHint ? 'on' : 'off'}`);
    for (const tabId of ['discover', 'doctor', 'ecosystem']) {
      if (typeof cfg.ui?.tabs?.[tabId] === 'boolean') {
        uiOverrides.push(`tab.${tabId}=${cfg.ui.tabs[tabId] ? 'on' : 'off'}`);
      }
    }
    console.log(
      `  ui:                ${uiOverrides.length > 0 ? c.cyan(uiOverrides.join(', ')) : c.gray('preset defaults (no overrides)')}`
    );
    const pins = Object.entries(cfg.pinnedVersions || {});
    if (pins.length > 0) {
      console.log(`  pinnedVersions:    ${c.cyan(pins.map(([k, v]) => `${k}=${v}`).join(', '))}`);
    }
    const ignored = Array.isArray(cfg.ignoredHarnesses) ? cfg.ignoredHarnesses : [];
    if (ignored.length > 0) {
      console.log(`  ignoredHarnesses:  ${c.yellow(ignored.join(', '))}`);
    }
    if ((cfg.customHarnesses || []).length > 0) {
      console.log(`  customHarnesses:   ${c.cyan(cfg.customHarnesses.map((h) => h.id).join(', '))}`);
    }
    if (iconState.detection.installedFonts.length > 0) {
      console.log(`  nerdFontsFound:    ${c.gray(iconState.detection.installedFonts.join(', '))}`);
    }
    console.log(
      `\n  Examples: ${c.bold('hm config theme list')}  ·  ${c.bold('hm config ignore copilot on')}  ·  ${c.bold('hm config reset --yes')}  ·  ${c.bold('hm config purge --yes')}\n`
    );
    return;
  }

  if (key === 'theme' || key === 'themes') {
    const all = listThemes();
    const themesDir = getThemesDir();
    const warnings = getCustomThemeWarnings();
    if (!val || val === 'list') {
      const activeId = getTheme().id;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              activeTheme: activeId,
              themesDir,
              themes: all.map((t) => ({
                id: t.id,
                name: t.name,
                mode: t.mode,
                description: t.description,
                custom: Boolean(t.custom),
                ...(t.filePath ? { filePath: t.filePath } : {}),
              })),
              warnings,
            },
            null,
            2
          )
        );
        return;
      }
      const customCount = all.filter((t) => t.custom).length;
      const builtInCount = all.length - customCount;
      const countSummary =
        customCount > 0 ? `${all.length}: ${builtInCount} built-in, ${customCount} custom` : `${all.length}`;
      console.log(`\n${c.bold(c.cyan(`Available TUI Themes (${countSummary})`))}\n`);
      for (const t of all) {
        const mark = t.id === activeId ? c.green('●') : ' ';
        const customTag = t.custom ? ` ${c.yellow('[custom]')}` : '';
        console.log(
          `  ${mark} ${renderThemeSwatches(t)}  ${padRight(c.cyan(t.id), 22)} ${padRight(t.name, 22)} ${padRight(c.gray(t.mode), 6)} ${c.gray(t.description)}${customTag}`
        );
      }
      console.log(`\n  Custom themes dir: ${c.gray(cleanSingleLine(themesDir))}`);
      if (warnings.length > 0) {
        console.log(`\n  ${c.bold(c.yellow(`Custom theme warning(s) (${warnings.length}):`))}`);
        for (const w of warnings) {
          console.log(`    ${c.yellow('!')} ${c.gray(cleanSingleLine(w.file))}: ${cleanSingleLine(w.message)}`);
        }
      }
      console.log(`\n  Apply via ${c.bold('hm config theme <id>')} or press ${c.bold('[t]')} inside ${c.bold('hm')} for live preview.\n`);
      return;
    }
    const matched = all.find((t) => t.id === val.toLowerCase());
    if (!matched) {
      const safeVal = cleanSingleLine(val);
      reportConfigError(`Unknown theme "${safeVal}". Run \`hm config theme list\` to see all ${all.length} themes.`, 1);
      return;
    }
    const saved = persistConfigOrFail({ theme: matched.id }, `save theme "${matched.id}"`);
    if (!saved) return;
    setTheme(matched.id);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'theme',
            value: matched.id,
            theme: { id: matched.id, name: matched.name, custom: Boolean(matched.custom) },
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    const customTag = matched.custom ? ` ${c.yellow('[custom]')}` : '';
    console.log(`Theme set to ${c.green(matched.name)} (${c.cyan(matched.id)})${customTag} ${renderThemeSwatches(matched)}`);
    return;
  }

  if (key === 'desktop' || key === 'detectdesktopapps') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError('Usage: hm config desktop <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail({ detectDesktopApps: enabled }, 'save desktop detection setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'detectDesktopApps', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(
      `Desktop app detection is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`
    );
    return;
  }

  if (key === 'view' || key === 'viewmode') {
    if (val !== 'simple' && val !== 'full') {
      reportConfigError('Usage: hm config view <simple|full>', 2);
      return;
    }
    const saved = persistConfigOrFail({ viewMode: val }, 'save view mode');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'viewMode', value: val, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`TUI view mode set to ${c.cyan(val)} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'density') {
    if (val !== 'comfortable' && val !== 'compact') {
      reportConfigError('Usage: hm config density <comfortable|compact>', 2);
      return;
    }
    const saved = persistConfigOrFail({ density: val }, 'save density setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'density', value: val, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`Row density set to ${c.cyan(val)} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'icons' || key === 'nerd' || key === 'nerdfont') {
    const normalized = val === 'on' || val === 'true' ? 'nerd' : val === 'off' || val === 'false' ? 'unicode' : val;
    if (normalized !== 'auto' && normalized !== 'nerd' && normalized !== 'unicode' && normalized !== 'ascii') {
      reportConfigError('Usage: hm config icons <auto|nerd|unicode|ascii>', 2);
      return;
    }
    const saved = persistConfigOrFail({ icons: normalized }, 'save icon mode');
    if (!saved) return;
    const resolved = resolveIconMode(normalized, null);
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'icons',
            value: normalized,
            active: resolved.mode,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(
      `Icon mode set to ${c.cyan(normalized)} (active: ${c.green(resolved.mode)} — ${resolved.detection.reason}).`
    );
    return;
  }

  if (key === 'reduced-motion') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError('Usage: hm config reduced-motion <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail({ reducedMotion: enabled }, 'save reduced motion setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'reducedMotion', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`Reduced motion is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'whats-new') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError('Usage: hm config whats-new <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail({ showWhatsNew: enabled }, 'save whats-new setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'showWhatsNew', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`What's New card on upgrades is now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`);
    return;
  }

  if (key === 'mouse') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError('Usage: hm config mouse <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail({ mouse: enabled }, 'save mouse setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'mouse', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(
      `TUI mouse clicks & wheel scrolling are now ${enabled ? c.green('ON') : c.yellow('OFF')} (${c.gray(getConfigPath())}).`
    );
    return;
  }

  if (key === 'keep-backup' || key === 'keeplatestoldbackup') {
    if (val !== 'on' && val !== 'off' && val !== 'true' && val !== 'false') {
      reportConfigError('Usage: hm config keep-backup <on|off>', 2);
      return;
    }
    const enabled = val === 'on' || val === 'true';
    const saved = persistConfigOrFail({ keepLatestOldBackup: enabled }, 'save backup retention setting');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, key: 'keepLatestOldBackup', value: enabled, path: saved.path || getConfigPath() }, null, 2));
      return;
    }
    console.log(`Smart .old backup retention is now ${enabled ? c.green('ON') : c.yellow('OFF')}.`);
    return;
  }

  if (key === 'pin') {
    const id = val;
    const ver = positional[2];
    if (!id) {
      reportConfigError('Usage: hm config pin <harness-id> <version|off>', 2);
      return;
    }
    const cfg = loadConfig();
    const pins = { ...(cfg.pinnedVersions || {}) };
    if (!ver || ver.toLowerCase() === 'off' || ver.toLowerCase() === 'none') {
      delete pins[id];
      const saved = persistConfigOrFail({ pinnedVersions: pins }, `unpin "${cleanSingleLine(id)}"`);
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'pinnedVersions',
              harnessId: id,
              value: null,
              pinnedVersions: pins,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Unpinned ${c.cyan(cleanSingleLine(id))}.`);
    } else {
      pins[id] = ver;
      const saved = persistConfigOrFail({ pinnedVersions: pins }, `pin "${cleanSingleLine(id)}"`);
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'pinnedVersions',
              harnessId: id,
              value: ver,
              pinnedVersions: pins,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Pinned ${c.cyan(cleanSingleLine(id))} to ${c.green(cleanSingleLine(ver))} (will be skipped in \`hm update --all\`).`);
    }
    return;
  }

  if (key === 'ignore' || key === 'ignored') {
    const id = cleanSingleLine(val || '').toLowerCase();
    const mode = positional[2]?.toLowerCase();
    if (!id || (mode !== 'on' && mode !== 'off' && mode !== 'true' && mode !== 'false')) {
      reportConfigError('Usage: hm config ignore <harness-id> <on|off>', 2);
      return;
    }
    const cfg = loadConfig();
    const existing = Array.isArray(cfg.ignoredHarnesses)
      ? cfg.ignoredHarnesses.map((x) => String(x).toLowerCase()).filter(Boolean)
      : [];
    const enable = mode === 'on' || mode === 'true';
    const next = enable
      ? [...new Set([...existing, id])]
      : existing.filter((x) => x !== id);
    const saved = persistConfigOrFail({ ignoredHarnesses: next }, `update ignoredHarnesses for "${id}"`);
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'ignoredHarnesses',
            harnessId: id,
            ignored: enable,
            ignoredHarnesses: next,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(
      enable
        ? `Ignored ${c.cyan(id)} (will be skipped in \`hm update --all\`).`
        : `Removed ${c.cyan(id)} from ignored harnesses.`
    );
    return;
  }

  if (key === 'registry' || key === 'registryurl') {
    if (!val || val === 'default' || val === 'reset') {
      const saved = persistConfigOrFail({ registryUrl: null }, 'reset registry URL');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'registryUrl',
              value: null,
              defaultUrl: DEFAULT_REGISTRY_URL,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Discover registry URL reset to default (${c.gray(linkUrl(DEFAULT_REGISTRY_URL))}).`);
      return;
    }
    try {
      const u = new URL(positional[1]);
      if (u.protocol !== 'https:') throw new Error('must use https://');
      const saved = persistConfigOrFail({ registryUrl: u.toString() }, 'save registry URL');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'registryUrl',
              value: redactUrlForLog(u.toString()),
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Discover registry URL set to ${c.cyan(linkUrl(u.toString()))}.`);
    } catch {
      reportConfigError('Usage: hm config registry <https://...|default>', 2);
    }
    return;
  }

  if (key === 'discover-limit' || key === 'discoverlimit' || key === 'limit') {
    if (!val) {
      reportConfigError('Usage: hm config discover-limit <number|all> (e.g. `hm config discover-limit 10` or `all`)', 2);
      return;
    }
    if (val === 'all' || val === '0' || val === 'off' || val === 'none') {
      const saved = persistConfigOrFail({ discoverLimitPerCategory: 0 }, 'save discover limit');
      if (!saved) return;
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: true,
              key: 'discoverLimitPerCategory',
              value: 0,
              path: saved.path || getConfigPath(),
            },
            null,
            2
          )
        );
        return;
      }
      console.log(`Discover per-category limit set to ${c.cyan('all (unlimited)')}.`);
      return;
    }
    const n = Number(val);
    if (!Number.isInteger(n) || n < 1 || n > 100) {
      reportConfigError('Usage: hm config discover-limit <1..100|all>', 2);
      return;
    }
    const saved = persistConfigOrFail({ discoverLimitPerCategory: n }, 'save discover limit');
    if (!saved) return;
    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: true,
            key: 'discoverLimitPerCategory',
            value: n,
            path: saved.path || getConfigPath(),
          },
          null,
          2
        )
      );
      return;
    }
    console.log(`Discover per-category limit set to ${c.cyan(`${n} per category`)}.`);
    return;
  }

  if (key === 'reset') {
    const autoYes = flags.has('--yes') || flags.has('-y');
    const cfgPath = getConfigPath();
    if (!autoYes) {
      if (!isInteractiveTerminal()) {
        console.error(c.red('Non-interactive/CI terminal detected; re-run with `hm config reset --yes` to confirm.'));
        process.exitCode = 1;
        return;
      }
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const confirm = (await rl.question(`Reset configuration (${cfgPath}) to defaults? [y/N]: `)).trim().toLowerCase();
        if (confirm !== 'y' && confirm !== 'yes') {
          console.log(c.gray('Cancelled.'));
          return;
        }
      } finally {
        rl.close();
      }
    }
    const res = replaceConfigSafe({ ...DEFAULT_CONFIG, lastSeenVersion: getAppVersion() });
    if (!res.ok) {
      reportConfigWriteFailure(res, 'reset configuration', cfgPath);
      return;
    }
    const writtenPath = res.path || cfgPath;
    if (flags.has('--json')) {
      console.log(JSON.stringify({ ok: true, path: writtenPath, config: res.config }, null, 2));
      return;
    }
    console.log(c.green(`Configuration reset to defaults (${c.gray(writtenPath)}).`));
    return;
  }

  if (key === 'purge') {
    const CONFIG_OWNED_FILES = ['config.json'];
    const CONFIG_OWNED_DIRS = ['themes'];
    const CACHE_OWNED_FILES = ['version-cache.json', 'self-update-cache.json', 'wsl-cache.json', 'registry-cache.json'];
    const CACHE_OWNED_DIRS = ['registry-cache'];

    const planByKey = new Map();
    const addPurgeOwner = (rawDir, files, dirs) => {
      if (!rawDir) return;
      const resolved = path.resolve(rawDir);
      const normKey = (IS_WIN ? resolved.toLowerCase() : resolved).replace(/[\\/]+$/, '');
      if (!planByKey.has(normKey)) {
        planByKey.set(normKey, { dir: resolved, files: new Set(), dirs: new Set() });
      }
      const entry = planByKey.get(normKey);
      for (const f of files) entry.files.add(f);
      for (const d of dirs) entry.dirs.add(d);
    };
    addPurgeOwner(getConfigDir(), CONFIG_OWNED_FILES, CONFIG_OWNED_DIRS);
    if (process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim()) {
      addPurgeOwner(path.dirname(getConfigPath()), [...CONFIG_OWNED_FILES, 'version-cache.json'], CONFIG_OWNED_DIRS);
    }
    addPurgeOwner(getCacheDir(), CACHE_OWNED_FILES, CACHE_OWNED_DIRS);
    const purgePlans = Array.from(planByKey.values());
    const targetDirs = purgePlans.map((p) => p.dir);

    for (const dir of targetDirs) {
      if (!isSafePurgeDir(dir)) {
        console.error(
          c.red(
            `Refusing to purge unsafe directory "${cleanSingleLine(dir)}" (must be a non-symlink directory ending in "harness-manager" and never home/root).`
          )
        );
        process.exitCode = 1;
        return;
      }
    }

    const autoYes = flags.has('--yes') || flags.has('-y');
    if (!autoYes) {
      if (!isInteractiveTerminal()) {
        console.error(c.red('Non-interactive/CI terminal detected; re-run with `hm config purge --yes` to confirm.'));
        process.exitCode = 1;
        return;
      }
      console.log(`\n${c.bold(c.yellow('Config & cache directories to purge (hm-owned files only):'))}`);
      for (const dir of targetDirs) {
        console.log(`  ${c.gray(dir)}${fs.existsSync(dir) ? '' : c.gray(' (not present)')}`);
      }
      console.log('');
      const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
      try {
        const confirm = (await rl.question('Permanently delete hm-owned config & cache files inside these directories? [y/N]: '))
          .trim()
          .toLowerCase();
        if (confirm !== 'y' && confirm !== 'yes') {
          console.log(c.gray('Cancelled.'));
          return;
        }
      } finally {
        rl.close();
      }
    }

    const removed = [];
    const unlinkedSymlinks = [];
    const missing = [];
    const errors = [];
    for (const plan of purgePlans) {
      const dir = plan.dir;
      let dirStat;
      try {
        dirStat = fs.lstatSync(dir);
      } catch (err) {
        if (err?.code === 'ENOENT') {
          missing.push(dir);
          continue;
        }
        errors.push({ path: dir, error: err?.message || String(err) });
        continue;
      }
      if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
        errors.push({ path: dir, error: 'Refused non-directory or symlink purge target' });
        continue;
      }

      for (const fileName of plan.files) {
        const entryPath = path.join(dir, fileName);
        try {
          const st = fs.lstatSync(entryPath);
          if (fileName === 'config.json' && st.isSymbolicLink()) {
            // Unlink only the symlink entry itself; never follow or delete the symlink target.
            fs.unlinkSync(entryPath);
            unlinkedSymlinks.push({ path: entryPath, targetUntouched: true });
          } else if (!st.isSymbolicLink() && st.isFile()) {
            fs.unlinkSync(entryPath);
            removed.push(entryPath);
          }
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            errors.push({ path: entryPath, error: err?.message || String(err) });
          }
        }
      }

      for (const subDirName of plan.dirs) {
        const subPath = path.join(dir, subDirName);
        try {
          const st = fs.lstatSync(subPath);
          if (!st.isSymbolicLink() && st.isDirectory()) {
            fs.rmSync(subPath, { recursive: true, force: true });
            removed.push(subPath);
          }
        } catch (err) {
          if (err?.code !== 'ENOENT') {
            errors.push({ path: subPath, error: err?.message || String(err) });
          }
        }
      }

      // Only remove the parent harness-manager directory if it is completely empty (non-recursive).
      try {
        if (fs.readdirSync(dir).length === 0) {
          fs.rmdirSync(dir);
          removed.push(dir);
        }
      } catch (err) {
        if (err?.code !== 'ENOENT' && err?.code !== 'ENOTEMPTY' && err?.code !== 'EEXIST') {
          errors.push({ path: dir, error: err?.message || String(err) });
        }
      }
    }

    if (flags.has('--json')) {
      console.log(
        JSON.stringify({ ok: errors.length === 0, removed, unlinkedSymlinks, missing, errors }, null, 2)
      );
      process.exitCode = errors.length === 0 ? 0 : 1;
      return;
    }

    for (const item of removed) {
      console.log(c.green(`Removed ${cleanSingleLine(item)}`));
    }
    for (const link of unlinkedSymlinks) {
      console.log(
        c.yellow(`Unlinked config.json symlink ${cleanSingleLine(link.path)} (target untouched)`)
      );
    }
    if (removed.length === 0 && unlinkedSymlinks.length === 0 && errors.length === 0) {
      console.log(c.gray('No harness-manager config or cache files were present.'));
    }
    for (const e of errors) {
      console.error(c.red(`Failed to remove ${cleanSingleLine(e.path)}: ${cleanSingleLine(e.error)}`));
    }
    process.exitCode = errors.length === 0 ? 0 : 1;
    return;
  }

  reportConfigError(
    `Unknown config key: ${cleanSingleLine(key)}. Supported: view, density, theme, desktop, icons, mouse, reduced-motion, whats-new, keep-backup, discover-limit, registry, pin, ignore, reset, purge`,
    2
  );
}

async function cmdPs() {
  const [{ scanRunningProcesses }, { formatBytes }] = await Promise.all([loadProcesses(), loadUpdater()]);
  const procInfo = await scanRunningProcesses();
  if (flags.has('--json')) {
    console.log(JSON.stringify({
      available: procInfo.available,
      wslVm: procInfo.wslVm,
      totalAiRamBytes: procInfo.totalAiRamBytes,
      activeProcesses: procInfo.activeProcesses,
    }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('Live AI Processes & RAM'))}\n`);
  if (procInfo.wslVm.running) {
    console.log(`  ${c.bold('WSL2 VM (vmmemWSL):')} ${c.yellow(formatBytes(procInfo.wslVm.ramBytes))}\n`);
  } else if (IS_WIN) {
    console.log(`  ${c.gray('WSL2 VM (vmmemWSL): stopped (0 B)')}\n`);
  }

  if (procInfo.activeProcesses.length === 0) {
    console.log(`  ${c.gray('No tracked AI harnesses or companion apps detected in process list.')}\n`);
    return;
  }

  console.log('  ' + padRight(c.bold('PROCESS'), 24) + padRight(c.bold('COUNT'), 8) + c.bold('RAM'));
  console.log('  ' + c.gray(BOX.h.repeat(46)));
  for (const p of procInfo.activeProcesses) {
    console.log(
      '  ' +
        padRight(c.cyan(p.name), 24) +
        padRight(String(p.pidCount), 8) +
        c.bold(formatBytes(p.ramBytes))
    );
  }
  console.log(`\n  ${c.bold('Total tracked AI RAM:')} ${c.cyan(formatBytes(procInfo.totalAiRamBytes))}\n`);
}

async function cmdEcosystem() {
  const [{ scanEcosystem, groupMcpServers, probeLspVersionsAsync }, { formatBytes }] = await Promise.all([loadEcosystem(), loadUpdater()]);
  const eco = scanEcosystem();
  await probeLspVersionsAsync(eco.lsps || []);
  if (flags.has('--json')) {
    console.log(JSON.stringify(eco, null, 2));
    return;
  }

  const mcpServers = eco.mcpServers || [];
  const mcpGroups = Array.isArray(eco.mcpGroups) ? eco.mcpGroups : groupMcpServers(mcpServers);
  const skills = eco.skills || [];
  const lsps = eco.lsps || [];
  const configs = eco.configs || [];
  const rules = eco.rules || [];
  const hooks = eco.hooks || [];

  const brokenMcps = mcpServers.filter((s) => s.broken).length;
  const mismatchGroups = mcpGroups.filter((g) => !g.brokenCount && g.hasIssues).length;
  const hasMcpMismatch = mcpGroups.some(
    (g) => g.transportMismatch || g.status === 'mismatch' || (!g.brokenCount && g.hasIssues)
  );
  const brokenLsps = lsps.filter((l) => l.broken).length;
  const offPathLsps = lsps.filter((l) => !l.broken && !l.inPath && !l.workspaceRelative && l.path).length;
  const onPathLsps = lsps.filter((l) => !l.broken && l.inPath).length;
  const brokenHooks = hooks.filter((h) => h.broken).length;
  const configuredHarnesses = configs.filter((cfg) => cfg.configured);
  const authHarnesses = configs.filter((cfg) => cfg.hasAuth);
  const globalRules = rules.filter((r) => r.scope === 'global');
  const workspaceRules = rules.filter((r) => r.scope === 'workspace');
  const hasDoctorIssues = brokenMcps > 0 || brokenLsps > 0 || offPathLsps > 0 || brokenHooks > 0;
  const issuesCount = brokenMcps + mismatchGroups + brokenLsps + offPathLsps + brokenHooks;

  console.log(`\n${c.bold(c.cyan('Ecosystem Summary'))}\n`);

  // 1. MCP Servers
  const mcpStats = [
    `${mcpServers.length} entry(ies)`,
    `${mcpGroups.length} unique`,
    ...(brokenMcps > 0 ? [c.red(`${brokenMcps} broken`)] : []),
    ...(mismatchGroups > 0 ? [c.yellow(`${mismatchGroups} mismatch`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('MCP Servers')} ${c.gray(`(${mcpStats})`)}`);
  if (mcpGroups.length === 0) {
    console.log(`    ${c.gray('No MCP servers found in local harness configs.')}`);
  } else {
    for (const g of mcpGroups.slice(0, 12)) {
      const safeName = cleanSingleLine(g.displayName || g.canonicalName || 'unknown');
      const safeTransport = cleanSingleLine(g.transport || 'stdio');
      const harnessList = (g.harnesses || []).map((h) => cleanSingleLine(h)).join(', ') || '—';
      const missingCount = (g.missingHarnesses || []).length;
      const statusBadgeStr =
        g.status === 'broken'
          ? c.red('[broken]')
          : g.status === 'mismatch'
            ? c.yellow('[mismatch]')
            : c.green('[ok]');
      const missingNote = missingCount > 0 ? c.gray(` · missing in ${missingCount}`) : '';
      const nameStyled =
        g.status === 'broken' ? c.red(safeName) : g.status === 'mismatch' ? c.yellow(safeName) : c.cyan(safeName);
      const transportStyled = g.transportMismatch ? c.yellow(safeTransport) : c.gray(safeTransport);
      console.log(
        `    ${padRight(nameStyled, 22)} ` +
          `${padRight(transportStyled, 9)} ${padRight(statusBadgeStr, 11)} ${harnessList}${missingNote}`
      );
    }
    if (mcpGroups.length > 12) {
      console.log(`    ${c.gray(`… and ${mcpGroups.length - 12} more (run \`hm mcp --grouped\`).`)}`);
    }
    if (hasMcpMismatch) {
      console.log(
        `    ${c.yellow('Tip:')} Run ${c.bold('hm mcp --grouped')} to inspect cross-harness MCP transport/config mismatches (sync matrix).`
      );
    }
  }
  console.log('');

  // 2. Skills
  console.log(`  ${c.bold('Skills')} ${c.gray(`(${skills.length} installed)`)}`);
  if (skills.length === 0) {
    console.log(`    ${c.gray('No SKILL.md entries detected in local skill directories.')}`);
  } else {
    const scopeCounts = new Map();
    for (const sk of skills) {
      for (const sc of sk.scopes || []) {
        const cleanSc = cleanSingleLine(sc);
        scopeCounts.set(cleanSc, (scopeCounts.get(cleanSc) || 0) + 1);
      }
    }
    const scopeSummary = [...scopeCounts.entries()].map(([sc, count]) => `${sc}: ${count}`).join(' · ');
    if (scopeSummary) {
      console.log(`    ${c.gray(scopeSummary)}`);
    }
    const sampleSkills = skills.slice(0, 8).map((sk) => cleanSingleLine(sk.name || sk.id || 'skill'));
    const moreSkills = skills.length > 8 ? ` (+${skills.length - 8} more)` : '';
    console.log(`    ${sampleSkills.join(', ')}${moreSkills ? c.gray(moreSkills) : ''}`);
  }
  console.log('');

  // 3. LSP
  const lspStats = [
    `${lsps.length} detected`,
    `${onPathLsps} on PATH`,
    ...(offPathLsps > 0 ? [c.yellow(`${offPathLsps} off PATH`)] : []),
    ...(brokenLsps > 0 ? [c.red(`${brokenLsps} missing bin`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('LSP')} ${c.gray(`(${lspStats})`)}`);
  if (lsps.length === 0) {
    console.log(`    ${c.gray('No Language Servers detected. Run `hm discover lsp` to install.')}`);
  } else {
    for (const l of lsps.slice(0, 10)) {
      const safeLang = cleanSingleLine(l.language || 'LSP');
      const safeName = cleanSingleLine(l.name || 'LSP');
      const rawVer = typeof l.version === 'string' && l.version.trim() ? cleanSingleLine(l.version.trim()) : null;
      const verTag = rawVer ? ` ${c.cyan(/^\d/.test(rawVer) ? `v${rawVer}` : rawVer)}` : '';
      const st = l.broken
        ? c.red('missing bin')
        : l.workspaceRelative
          ? c.cyan('workspace-relative')
          : l.inPath
            ? c.green('on PATH')
            : c.yellow(cleanSingleLine(l.source || 'off PATH'));
      console.log(`    ${padRight(c.cyan(safeLang), 16)} ${padRight(safeName + verTag, 32)} ${st}`);
    }
    if (lsps.length > 10) {
      console.log(`    ${c.gray(`… and ${lsps.length - 10} more (run \`hm lsp\`).`)}`);
    }
  }
  console.log('');

  // 4. Configs & Auth (presence-only boolean flags; never prints auth contents)
  console.log(
    `  ${c.bold('Configs & Auth')} ${c.gray(`(${configuredHarnesses.length}/${configs.length} configured · ${authHarnesses.length} with auth)`)}`
  );
  if (configuredHarnesses.length === 0) {
    console.log(`    ${c.gray('No local harness config or auth files detected.')}`);
  } else {
    for (const cfg of configuredHarnesses) {
      const safeName = cleanSingleLine(cfg.name || cfg.id);
      const flagsList = [];
      if (cfg.hasConfig) flagsList.push(c.green('config'));
      if (cfg.hasAuth) flagsList.push(c.cyan('auth'));
      const pathDisplay = cfg.primaryPath ? c.gray(cleanSingleLine(cfg.primaryPath)) : '';
      console.log(`    ${padRight(safeName, 18)} ${padRight(flagsList.join(' + ') || '—', 16)} ${pathDisplay}`);
    }
  }
  console.log('');

  // 5. Rules & Instructions
  console.log(
    `  ${c.bold('Rules & Instructions')} ${c.gray(`(${rules.length} file(s) · ${globalRules.length} global · ${workspaceRules.length} workspace)`)}`
  );
  if (rules.length === 0) {
    console.log(`    ${c.gray('No global or workspace rules/instruction files detected.')}`);
  } else {
    for (const r of rules.slice(0, 10)) {
      const safeFile = cleanSingleLine(r.fileName || 'rules');
      const safeHarness = cleanSingleLine(r.harness || r.harnessId || '—');
      const scopeTag = r.scope === 'workspace' ? c.green('workspace') : c.cyan('global');
      const safePath = cleanSingleLine(r.path || '');
      console.log(
        `    ${padRight(c.cyan(safeFile), 14)} ${padRight(scopeTag, 11)} ${padRight(safeHarness, 20)} ${padRight(formatBytes(r.sizeBytes || 0), 9)} ${c.gray(safePath)}`
      );
    }
    if (rules.length > 10) {
      console.log(`    ${c.gray(`… and ${rules.length - 10} more (run \`hm rules\`).`)}`);
    }
  }
  console.log('');

  // 6. Hooks & Plugins
  const hookStats = [
    `${hooks.length} item(s)`,
    ...(brokenHooks > 0 ? [c.red(`${brokenHooks} broken`)] : []),
  ].join(' · ');
  console.log(`  ${c.bold('Hooks & Plugins')} ${c.gray(`(${hookStats})`)}`);
  if (hooks.length === 0) {
    console.log(`    ${c.gray('No harness hooks, plugins, custom commands, or agent configs detected.')}`);
  } else {
    for (const h of hooks.slice(0, 10)) {
      const safeName = cleanSingleLine(h.name || h.event || 'hook');
      const safeKind = cleanSingleLine(h.event && h.event !== h.kind ? `${h.kind || 'hook'}:${h.event}` : h.kind || 'hook');
      const safeHarness = cleanSingleLine(h.harness || '—');
      const st = h.broken ? c.red('[broken]') : h.enabled === false ? c.gray('[disabled]') : c.green('[ok]');
      console.log(`    ${padRight(c.cyan(safeName), 22)} ${padRight(c.gray(safeKind), 20)} ${padRight(safeHarness, 12)} ${st}`);
    }
    if (hooks.length > 10) {
      console.log(`    ${c.gray(`… and ${hooks.length - 10} more (run \`hm hooks\`).`)}`);
    }
  }
  console.log('');

  // Issues count footer
  if (issuesCount > 0) {
    const parts = [];
    if (brokenMcps > 0) parts.push(`${brokenMcps} broken MCP`);
    if (mismatchGroups > 0) parts.push(`${mismatchGroups} MCP mismatch`);
    if (brokenLsps > 0) parts.push(`${brokenLsps} broken LSP`);
    if (offPathLsps > 0) parts.push(`${offPathLsps} off-PATH LSP`);
    if (brokenHooks > 0) parts.push(`${brokenHooks} broken hook`);
    const guidance =
      hasDoctorIssues && hasMcpMismatch
        ? `run ${c.bold('hm doctor')} for broken items and ${c.bold('hm mcp --grouped')} for MCP sync mismatches`
        : hasMcpMismatch
          ? `run ${c.bold('hm mcp --grouped')} to inspect cross-harness MCP sync mismatches`
          : `run ${c.bold('hm doctor')} for details`;
    console.log(
      `  ${c.bold(c.yellow(`Issues: ${issuesCount}`))} ${c.gray(`(${parts.join(', ')})`)} — ${guidance}.\n`
    );
  } else {
    console.log(`  ${c.green('Issues: 0')} — ecosystem looks healthy.\n`);
  }
}

async function cmdRules() {
  const [{ scanRulesFiles }, { formatBytes }] = await Promise.all([loadEcosystem(), loadUpdater()]);
  const rules = scanRulesFiles();
  if (flags.has('--json')) {
    console.log(JSON.stringify(rules, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Agent Rules & Instructions'))}\n`);
  if (rules.length === 0) {
    console.log(
      `  ${c.gray('No global or workspace rules/instruction files detected (CLAUDE.md, AGENTS.md, GEMINI.md, SOUL.md, etc.).')}\n`
    );
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('FILE'), 14) +
      padRight(c.bold('SCOPE'), 11) +
      padRight(c.bold('HARNESS'), 22) +
      padRight(c.bold('SIZE'), 10) +
      padRight(c.bold('MODIFIED'), 12) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(106)));
  for (const r of rules) {
    const safeFile = cleanSingleLine(r.fileName || '—');
    const scopeStr = r.scope === 'workspace' ? c.green('workspace') : c.cyan('global');
    const safeHarness = cleanSingleLine(r.harness || r.harnessId || '—');
    const sizeStr = formatBytes(r.sizeBytes || 0);
    const modDate = typeof r.modifiedAt === 'string' && r.modifiedAt.length >= 10 ? r.modifiedAt.slice(0, 10) : '—';
    const safePath = cleanSingleLine(r.path || '');
    console.log(
      '  ' +
        padRight(c.cyan(safeFile), 14) +
        padRight(scopeStr, 11) +
        padRight(safeHarness, 22) +
        padRight(sizeStr, 10) +
        padRight(c.gray(modDate), 12) +
        c.gray(safePath)
    );
  }
  const globalCount = rules.filter((r) => r.scope === 'global').length;
  const workspaceCount = rules.filter((r) => r.scope === 'workspace').length;
  console.log(
    `\n  ${c.bold(`${rules.length} rule file(s)`)} detected (${globalCount} global, ${workspaceCount} workspace).\n`
  );
}

async function cmdMcp() {
  const { scanEcosystem, groupMcpServers } = await loadEcosystem();
  const eco = scanEcosystem();
  if (flags.has('--grouped')) {
    const groups = Array.isArray(eco.mcpGroups) ? eco.mcpGroups : groupMcpServers(eco.mcpServers);
    if (flags.has('--json')) {
      console.log(JSON.stringify(groups, null, 2));
      return;
    }
    console.log(`\n${c.bold(c.cyan('MCP Cross-Harness Sync Matrix'))}\n`);
    if (groups.length === 0) {
      console.log(`  ${c.gray('No MCP servers found in local harness configs.')}\n`);
      return;
    }
    console.log(
      '  ' +
        padRight(c.bold('SERVER'), 22) +
        padRight(c.bold('TRANSPORT'), 11) +
        padRight(c.bold('STATUS'), 11) +
        padRight(c.bold('CONFIGURED'), 28) +
        c.bold('MISSING')
    );
    console.log('  ' + c.gray(BOX.h.repeat(104)));
    for (const g of groups) {
      const safeName = cleanSingleLine(g.displayName || g.canonicalName || 'unknown');
      const safeTransport = cleanSingleLine(g.transport || 'stdio');
      const statusStr =
        g.status === 'broken'
          ? c.red('broken')
          : g.status === 'mismatch'
            ? c.yellow('mismatch')
            : g.status === 'disabled'
              ? c.gray('disabled')
              : c.green('ok');
      const configuredStr = (g.harnesses || []).map((h) => cleanSingleLine(h)).join(', ') || '—';
      const missingStr = (g.missingHarnesses || []).map((h) => cleanSingleLine(h)).join(', ') || '—';
      const nameCol =
        g.status === 'broken'
          ? c.red(safeName)
          : g.status === 'mismatch'
            ? c.yellow(safeName)
            : g.status === 'disabled'
              ? c.gray(safeName)
              : c.cyan(safeName);
      console.log(
        '  ' +
          padRight(nameCol, 22) +
          padRight(safeTransport, 11) +
          padRight(statusStr, 11) +
          padRight(configuredStr, 28) +
          (missingStr === '—' ? c.gray('—') : c.yellow(missingStr))
      );
    }
    const issueGroups = groups.filter((g) => g.hasIssues).length;
    const issueSuffix = issueGroups > 0 ? ` · ${c.yellow(`${issueGroups} with issue(s)`)}` : '';
    console.log(
      `\n  ${c.bold(`${groups.length} canonical MCP server(s)`)} (${eco.mcpServers.length} total config entries)${issueSuffix}.\n`
    );
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.mcpServers, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Configured MCP Servers'))}\n`);
  if (eco.mcpServers.length === 0) {
    console.log(`  ${c.gray('No MCP servers found in local harness configs.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('SERVER'), 22) +
      padRight(c.bold('TOOL'), 16) +
      padRight(c.bold('TYPE'), 10) +
      c.bold('TARGET')
  );
  console.log('  ' + c.gray(BOX.h.repeat(92)));
  for (const s of eco.mcpServers) {
    const safeName = cleanSingleLine(s.name || 'unknown');
    const safeSource = cleanSingleLine(s.source || '—');
    const safeTransport = cleanSingleLine(s.transport || 'stdio');
    const safeTarget = cleanSingleLine(s.target || '—');
    const isDisabled = Boolean(s.disabled === true || s.enabled === false || s.status === 'disabled');
    const nameCol = s.broken ? c.red(safeName) : isDisabled ? c.gray(safeName) : c.cyan(safeName);
    const brokenLabel = s.urlMissing ? ' [missing url]' : ' [missing bin]';
    const sharedNote = s.sharedCount > 1 ? c.gray(` (${s.sharedCount}x)`) : '';
    const note = s.broken
      ? c.red(brokenLabel)
      : isDisabled
        ? `${c.gray(' [disabled]')}${sharedNote}`
        : sharedNote;
    console.log(
      '  ' +
        padRight(nameCol, 22) +
        padRight(safeSource, 16) +
        padRight(safeTransport, 10) +
        c.gray(safeTarget) +
        note
    );
  }
  console.log(
    `\n  ${c.bold(`${eco.mcpServers.length} MCP server entry(ies)`)} across local configs. ` +
      c.gray(`(Run ${c.bold('hm mcp --grouped')} for cross-harness sync matrix.)\n`)
  );
}

async function cmdHooks() {
  const { scanHooksAndPlugins } = await loadEcosystem();
  const hooks = scanHooksAndPlugins();
  if (flags.has('--json')) {
    console.log(JSON.stringify(hooks, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Harness Hooks, Plugins & Custom Commands'))}\n`);
  if (hooks.length === 0) {
    console.log(
      `  ${c.gray('No hooks, plugins, custom commands, or agent configs detected across Claude, Antigravity, OpenCode, Codex, Cursor, Hermes, or Gemini.')}\n`
    );
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('NAME'), 24) +
      padRight(c.bold('KIND / EVENT'), 20) +
      padRight(c.bold('HARNESS'), 14) +
      padRight(c.bold('SCOPE'), 11) +
      padRight(c.bold('STATUS'), 12) +
      c.bold('TARGET / PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(114)));
  let brokenCount = 0;
  for (const h of hooks) {
    if (h.broken) brokenCount++;
    const safeName = cleanSingleLine(h.name || h.event || 'hook');
    const safeKind = cleanSingleLine(h.event && h.event !== h.kind ? `${h.kind || 'hook'} · ${h.event}` : h.kind || 'hook');
    const safeHarness = cleanSingleLine(h.harness || '—');
    const safeScope = cleanSingleLine(h.scope || 'Global');
    const statusCell = h.broken
      ? c.red('broken')
      : h.enabled === false
        ? c.gray('disabled')
        : c.green('ok');
    const target = cleanSingleLine(h.issue || h.command || h.path || '—');
    console.log(
      '  ' +
        padRight(h.broken ? c.red(safeName) : c.cyan(safeName), 24) +
        padRight(c.gray(safeKind), 20) +
        padRight(safeHarness, 14) +
        padRight(safeScope === 'Workspace' ? c.green(safeScope) : c.cyan(safeScope), 11) +
        padRight(statusCell, 12) +
        (h.broken ? c.red(target) : c.gray(target))
    );
  }
  console.log(
    `\n  ${c.bold(`${hooks.length} item(s)`)} detected` +
      (brokenCount > 0 ? ` (${c.red(`${brokenCount} broken`)})` : '') +
      '.\n'
  );
}

async function cmdSkills() {
  const { scanEcosystem, resolveSkillByQuery, resolveSafeDiffReadPath } = await loadEcosystem();
  const eco = scanEcosystem();
  if (flags.has('--diff')) {
    const [{ compareFilesRedacted, renderUnifiedDiff, redactSecretsText }, { redactSensitiveOutput }] = await Promise.all([
      loadDiff(),
      loadTroubleshoot(),
    ]);
    const query = String(cliDiffTarget || positional[0] || '').trim();
    const resolved = resolveSkillByQuery(eco.skills, query);
    if (!resolved.ok) {
      if (resolved.ambiguous) {
        const candidates = resolved.matches.map((sk) => sk.name || sk.id).filter(Boolean);
        if (flags.has('--json')) {
          console.log(
            JSON.stringify(
              {
                ok: false,
                ambiguous: true,
                error: `Skill query "${query}" is ambiguous; matched ${candidates.length} skills`,
                query,
                candidates,
                skill: null,
              },
              null,
              2
            )
          );
        } else {
          const safeCandidates = candidates.map((name) => cleanSingleLine(name)).join(', ');
          console.error(
            c.red(
              `Skill query "${cleanSingleLine(query)}" is ambiguous (${candidates.length} matches): ${safeCandidates}. Specify an exact skill name.`
            )
          );
        }
        process.exitCode = 1;
        return;
      }
      if (flags.has('--json')) {
        console.log(JSON.stringify({ ok: false, error: `Skill "${query}" not found`, skill: null }, null, 2));
      } else {
        console.error(c.red(`Skill "${cleanSingleLine(query)}" not found. Run \`hm skills\` to list installed skills.`));
      }
      process.exitCode = 1;
      return;
    }
    const skill = resolved.skill;
    const copyRecords =
      Array.isArray(skill.copyHashes) && skill.copyHashes.length > 0
        ? skill.copyHashes.filter((rec) => typeof rec?.path === 'string' && rec.path.trim())
        : (Array.isArray(skill.paths) ? skill.paths.filter(Boolean) : []).map((p, idx) => ({
            path: p,
            scope: (skill.scopes || [])[idx] || null,
          }));
    const paths = copyRecords.map((r) => r.path);
    const scopes = copyRecords.map((r, idx) => r.scope || (idx === 0 ? 'Primary' : `Copy ${idx + 1}`));
    if (paths.length < 2) {
      if (flags.has('--json')) {
        console.log(
          JSON.stringify(
            {
              ok: false,
              error: `Skill "${skill.name}" exists in only ${paths.length} location; nothing to diff.`,
              skill: skill.name,
              paths,
            },
            null,
            2
          )
        );
      } else {
        console.error(
          c.yellow(`Skill "${cleanSingleLine(skill.name)}" exists in only ${paths.length} location — nothing to diff.`)
        );
      }
      process.exitCode = 1;
      return;
    }

    const pairResults = [];
    for (let i = 1; i < copyRecords.length; i++) {
      const leftLabel = `${scopes[0]} (${paths[0]})`;
      const rightLabel = `${scopes[i]} (${paths[i]})`;
      const leftSafe = resolveSafeDiffReadPath(copyRecords[0].path, copyRecords[0].realPath);
      const rightSafe = resolveSafeDiffReadPath(copyRecords[i].path, copyRecords[i].realPath);
      const diff =
        leftSafe.ok && rightSafe.ok
          ? compareFilesRedacted(leftSafe.readPath, rightSafe.readPath, {
              leftDisplayPath: paths[0],
              rightDisplayPath: paths[i],
              leftIdentity: leftSafe.identity,
              rightIdentity: rightSafe.identity,
              redactFn: (text) => redactSensitiveOutput(redactSecretsText(text)),
            })
          : {
              identical: false,
              redactedIdentical: false,
              differsOnlyInRedacted: false,
              hasConfirmedDiff: false,
              duplicateStatus: 'unverified',
              eofNewlineDiff: false,
              truncated: false,
              ok: false,
              stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
              ops: [],
              hunks: [],
              leftPath: paths[0],
              rightPath: paths[i],
              leftOk: leftSafe.ok,
              rightOk: rightSafe.ok,
              leftError: leftSafe.error,
              rightError: rightSafe.error,
            };
      const unifiedLines = renderUnifiedDiff(diff, { leftLabel, rightLabel, changesOnly: true });
      const plainUnified = redactSensitiveOutput(redactSecretsText(unifiedLines.map((l) => stripAnsi(l)).join('\n')));
      pairResults.push({
        index: i,
        left: { scope: scopes[0], path: paths[0] },
        right: { scope: scopes[i], path: paths[i] },
        diff,
        unifiedLines,
        plainUnified,
      });
    }

    const allOk = pairResults.every((pr) => pr.diff.ok);
    const anyTruncated = pairResults.some((pr) => pr.diff.truncated);
    const allIdentical = allOk && !anyTruncated && pairResults.every((pr) => pr.diff.identical && !pr.diff.differsOnlyInRedacted);
    const allDiffsRedactedOnly =
      allOk &&
      !anyTruncated &&
      !allIdentical &&
      pairResults.some((pr) => pr.diff.differsOnlyInRedacted) &&
      pairResults.every((pr) => pr.diff.identical || pr.diff.differsOnlyInRedacted);
    const anyConfirmedDiff = pairResults.some((pr) => pr.diff.ok && Boolean(pr.diff.hasConfirmedDiff));
    const computedDupStatus = allIdentical ? 'identical' : anyConfirmedDiff ? 'override' : 'unverified';
    const firstPair = pairResults[0];

    if (flags.has('--json')) {
      console.log(
        JSON.stringify(
          {
            ok: allOk,
            skill: skill.name,
            duplicateStatus: computedDupStatus,
            identical: allIdentical,
            differsOnlyInRedacted: allDiffsRedactedOnly,
            truncated: anyTruncated,
            stats: firstPair.diff.stats,
            left: firstPair.left,
            right: firstPair.right,
            unifiedDiff: firstPair.plainUnified,
            pairs: pairResults.map((pr) => ({
              left: pr.left,
              right: pr.right,
              ok: pr.diff.ok,
              identical: pr.diff.identical,
              differsOnlyInRedacted: pr.diff.differsOnlyInRedacted,
              hasConfirmedDiff: Boolean(pr.diff.hasConfirmedDiff),
              truncated: pr.diff.truncated,
              stats: pr.diff.stats,
              unifiedDiff: pr.plainUnified,
            })),
          },
          null,
          2
        )
      );
      process.exitCode = allOk ? 0 : 1;
      return;
    }

    if (!allOk) {
      const failed = pairResults.find((pr) => !pr.diff.ok);
      console.error(
        c.red(`Failed to read skill files for "${cleanSingleLine(skill.name)}": ${failed?.diff.leftError || failed?.diff.rightError}`)
      );
      process.exitCode = 1;
      return;
    }
    if (allIdentical) {
      console.log(
        `\n  ${c.green('Matching SKILL.md')} across ${paths.length} locations (${scopes.join(', ')}) — check companion files before deduplicating.\n`
      );
      return;
    }
    console.log('');
    for (const pr of pairResults) {
      if (pairResults.length > 1) {
        console.log(c.bold(`  === Pair ${pr.index}/${pairResults.length}: ${pr.left.scope} vs ${pr.right.scope} ===`));
      }
      if (pr.diff.differsOnlyInRedacted) {
        console.log(c.yellow('  Files differ only in redacted credentials/tokens (values hidden).'));
      } else if (pr.diff.identical) {
        console.log(c.gray('  (This pair has matching SKILL.md content.)'));
      } else {
        for (const line of pr.unifiedLines) {
          console.log(line);
        }
      }
      console.log('');
    }
    return;
  }

  if (flags.has('--json')) {
    console.log(JSON.stringify(eco.skills, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Installed Agent Skills'))}\n`);
  if (eco.skills.length === 0) {
    console.log(`  ${c.gray('No SKILL.md entries found in ~/.agents/skills, ~/.claude/skills, or Antigravity.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('SKILL'), 30) +
      padRight(c.bold('VERSION'), 11) +
      padRight(c.bold('STATUS / SCOPES'), 26) +
      c.bold('DESCRIPTION')
  );
  console.log('  ' + c.gray(BOX.h.repeat(112)));
  for (const sk of eco.skills) {
    const rawVer = sk.version || sk.installedVersion || null;
    const verText = rawVer ? `v${String(rawVer).replace(/^v/i, '')}` : '—';
    const dupBadge =
      sk.duplicateStatus === 'identical'
        ? c.yellow('identical')
        : sk.duplicateStatus === 'override'
          ? c.cyan('override')
          : null;
    const scopeStr = (sk.scopes || []).join(', ');
    const statusCell = dupBadge ? `${dupBadge} ${c.gray(`(${scopeStr})`)}` : c.gray(scopeStr || 'Universal');
    console.log(
      '  ' +
        padRight(c.cyan(cleanSingleLine(sk.name)), 30) +
        padRight(rawVer ? c.cyan(cleanSingleLine(verText)) : c.gray('—'), 11) +
        padRight(statusCell, 26) +
        cleanSingleLine(sk.description || '—').slice(0, 45)
    );
  }
  console.log(
    `\n  ${c.bold(`${eco.skills.length} skill(s)`)} detected.` +
      (eco.skills.some((sk) => (sk.paths || []).length > 1)
        ? ` ${c.gray('(Run `hm skills --diff <name>` to diff multi-copy skills.)')}`
        : '') +
      '\n'
  );
}

async function cmdSessions() {
  const [{ scanRecentSessions }, { formatRelativeAge }] = await Promise.all([loadSessions(), loadWsl()]);
  const filterId = positional[0]?.toLowerCase() || null;
  const sessions = scanRecentSessions(20, filterId);
  if (flags.has('--json')) {
    console.log(JSON.stringify(sessions, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Recent AI Coding Sessions'))}\n`);
  if (sessions.length === 0) {
    console.log(`  ${c.gray('No recent local sessions found.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('HARNESS'), 17) +
      padRight(c.bold('AGE'), 10) +
      padRight(c.bold('TITLE / PROJECT'), 38) +
      c.bold('RESUME COMMAND')
  );
  console.log('  ' + c.gray(BOX.h.repeat(106)));
  for (const s of sessions) {
    console.log(
      '  ' +
        padRight(c.cyan(s.harnessName), 17) +
        padRight(c.gray(formatRelativeAge(s.mtimeMs)), 10) +
        padRight(s.title, 38) +
        c.gray(s.resumeLabel)
    );
  }
  console.log('');
}

async function cmdChangelog() {
  const targetId = positional[0]?.toLowerCase();
  if (!targetId) {
    console.error('Usage: hm changelog <harness-id> (e.g. `hm changelog claude`)');
    process.exitCode = 1;
    return;
  }
  const [{ scanHostHarnesses }, { fetchReleaseNotes }] = await Promise.all([loadScanner(), loadVersions()]);
  const { harnesses } = await scanHostHarnesses();
  const target = harnesses.find((h) => h.id === targetId || h.commands.includes(targetId));
  if (!target) {
    console.error(c.red(`Unknown harness "${targetId}".`));
    process.exitCode = 1;
    return;
  }
  const notes = await fetchReleaseNotes(target, { force: flags.has('--fresh') });
  if (flags.has('--json')) {
    console.log(JSON.stringify(notes, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan(`${target.name} — Release Notes (${notes.version})`))}`);
  console.log(`  ${c.gray(`Source: ${notes.source}${notes.publishedAt ? ` · ${notes.publishedAt}` : ''}`)}`);
  if (notes.url) console.log(`  ${c.gray(`URL:    ${linkUrl(notes.url)}`)}`);
  console.log('');
  console.log(notes.body);
  console.log('');
}

async function cmdWsl() {
  const isJson = flags.has('--json');
  if (!IS_WIN) {
    if (isJson) {
      console.log(
        JSON.stringify(
          { available: false, error: `Running natively on ${getPlatformLabel()}`, distros: [] },
          null,
          2
        )
      );
      return;
    }
    console.log(
      c.gray(`Running natively on ${getPlatformLabel()} — use \`hm status\` or \`hm\` directly to manage native Linux harnesses.`)
    );
    return;
  }
  const { listWslDistros, scanWslDistro, loadWslCache, formatRelativeAge, terminateWslDistro, shutdownWsl } = await loadWsl();
  if (flags.has('--shutdown')) {
    const res = await shutdownWsl();
    if (isJson) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(res.ok ? c.green('WSL2 shut down — RAM freed.') : c.red(`Failed: ${res.error}`));
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }
  if (flags.has('--stop')) {
    const targetDistro = positional[0];
    const res = targetDistro ? await terminateWslDistro(targetDistro) : await shutdownWsl();
    if (isJson) {
      console.log(JSON.stringify({ ...res, ...(targetDistro ? { distro: targetDistro } : {}) }, null, 2));
    } else {
      console.log(
        res.ok
          ? c.green(targetDistro ? `Stopped WSL distro "${targetDistro}".` : 'WSL2 shut down — RAM freed.')
          : c.red(`Failed: ${res.error}`)
      );
    }
    process.exitCode = res.ok ? 0 : 1;
    return;
  }

  const info = await listWslDistros();
  if (!info.available) {
    if (isJson) {
      console.log(JSON.stringify({ available: false, error: info.error, distros: [] }, null, 2));
      return;
    }
    console.log(c.gray(`WSL unavailable: ${info.error}`));
    return;
  }

  const cache = loadWslCache();
  const forceScan = flags.has('--scan');
  const results = [];

  for (const d of info.distros) {
    // Preserve RAM-safe WSL2 invariant: NEVER wake stopped distros unless --scan is explicitly passed.
    if (d.state === 'Running' || forceScan) {
      const scan = await scanWslDistro(d.name);
      results.push({
        ...d,
        scanned: Boolean(scan.scanned),
        cached: false,
        scannedAt: scan.scannedAt || null,
        error: scan.error || null,
        harnesses: Array.isArray(scan.harnesses) ? scan.harnesses : [],
        lsps: Array.isArray(scan.lsps) ? scan.lsps : [],
        lspsScanned: Boolean(scan.scanned) && scan.lspsScanned !== false,
      });
    } else if (cache[d.name]?.scanned) {
      const cached = cache[d.name];
      results.push({
        ...d,
        scanned: true,
        cached: true,
        scannedAt: cached.scannedAt || null,
        error: null,
        harnesses: Array.isArray(cached.harnesses) ? cached.harnesses : [],
        lsps: Array.isArray(cached.lsps) ? cached.lsps : [],
        lspsScanned: cached.lspsScanned !== false,
      });
    } else {
      results.push({
        ...d,
        scanned: false,
        cached: false,
        scannedAt: null,
        error: null,
        harnesses: [],
        lsps: [],
        lspsScanned: false,
      });
    }
  }

  if (isJson) {
    console.log(JSON.stringify({ available: true, error: null, distros: results }, null, 2));
    return;
  }

  console.log(`\n${c.bold(c.cyan('WSL Distributions'))}\n`);
  for (const entry of results) {
    const st = entry.state === 'Running' ? c.green('Running') : c.gray('Stopped');
    console.log(`  ${c.bold(entry.name)} (${st}, WSL${entry.version})`);
    if (entry.error) {
      console.log(`    ${c.red(entry.error)}`);
      continue;
    }
    if (!entry.scanned) {
      console.log(`    ${c.gray('Skipped (stopped to save RAM). Run `hm wsl --scan` to wake & inspect.')}`);
      continue;
    }
    if (entry.cached) {
      const age = entry.scannedAt ? formatRelativeAge(entry.scannedAt) : '';
      console.log(`    ${c.gray(`Cached (${age || 'saved'}, distro stopped to save RAM):`)}`);
    }
    const branchGlyph = getIconMode() === 'ascii' ? '+-' : '└─';
    if (entry.harnesses.length > 0) {
      for (const h of entry.harnesses) {
        console.log(`    ${branchGlyph} ${padRight(h.name, 18)} ${padRight(h.installedVersion, 12)} ${c.gray(h.activePath)}`);
      }
    } else {
      console.log(
        `    ${c.gray(entry.cached ? 'No native Linux harnesses found in last scan.' : 'No native Linux harnesses found.')}`
      );
    }

    const lsps = entry.lsps || [];
    if (lsps.length > 0) {
      console.log(`    ${c.bold(c.cyan(`LSPs (${lsps.length}):`))}`);
      for (const l of lsps) {
        const pathStatus = l.workspaceRelative
          ? l.opencodeDisabled
            ? c.gray('workspace-relative')
            : c.cyan('workspace-relative')
          : l.installed === false
            ? l.opencodeDisabled
              ? c.gray('not installed')
              : c.red('missing bin')
            : l.onPath
              ? c.green('on PATH')
              : c.yellow('off PATH');
        const ocTag = l.opencodeConfigured
          ? l.opencodeDisabled
            ? ` ${c.gray('[OpenCode (disabled)]')}`
            : ` ${c.cyan('[OpenCode]')}`
          : l.opencodeDisabled
            ? ` ${c.gray('(disabled)')}`
            : '';
        const safeName = cleanSingleLine(l.name || 'LSP');
        const safeLang = cleanSingleLine(l.language || 'LSP');
        const safePath = l.path ? cleanSingleLine(l.path) : '';
        const loc = safePath ? ` ${c.gray(safePath)}` : '';
        console.log(
          `    ${branchGlyph} ${padRight(safeName, 26)} ${padRight(c.cyan(safeLang), 14)} ${padRight(pathStatus, 18)}${ocTag}${loc}`
        );
      }
    } else if (entry.lspsScanned === false) {
      console.log(`    ${c.gray('LSPs: not scanned yet (run hm wsl --scan)')}`);
    } else {
      console.log(`    ${c.gray('LSPs: none detected.')}`);
    }
  }
  console.log('');
}

async function cmdLsp() {
  const { scanEcosystem, probeLspVersionsAsync } = await loadEcosystem();
  const eco = scanEcosystem();
  const lsps = eco.lsps || [];
  await probeLspVersionsAsync(lsps);
  if (flags.has('--json')) {
    console.log(JSON.stringify(lsps, null, 2));
    return;
  }
  console.log(`\n${c.bold(c.cyan('Installed & Configured Language Servers (LSPs)'))}\n`);
  if (lsps.length === 0) {
    console.log(`  ${c.gray('No LSP servers detected. Run `hm discover lsp` to install language servers.')}\n`);
    return;
  }
  console.log(
    '  ' +
      padRight(c.bold('LANGUAGE'), 18) +
      padRight(c.bold('SERVER'), 24) +
      padRight(c.bold('VERSION'), 14) +
      padRight(c.bold('STATUS'), 18) +
      c.bold('PATH')
  );
  console.log('  ' + c.gray(BOX.h.repeat(114)));
  for (const l of lsps) {
    const isWsRel = Boolean(l.workspaceRelative || l.status === 'workspace-relative');
    const st = l.broken
      ? c.red('missing bin')
      : isWsRel
        ? c.cyan('workspace')
        : l.inPath
          ? c.green('on PATH')
          : c.yellow(cleanSingleLine(l.source || 'off PATH'));
    const rawVer = typeof l.version === 'string' && l.version.trim() ? cleanSingleLine(l.version.trim()) : null;
    const verCell = rawVer
      ? c.cyan(/^\d/.test(rawVer) ? `v${rawVer}` : rawVer)
      : c.gray('—');
    const pathText = l.path ? cleanSingleLine(l.path) : isWsRel ? '(workspace-relative)' : '—';
    console.log(
      '  ' +
        padRight(c.cyan(cleanSingleLine(l.language || 'LSP')), 18) +
        padRight(cleanSingleLine(l.name || 'LSP'), 24) +
        padRight(verCell, 14) +
        padRight(st, 18) +
        c.gray(pathText)
    );
  }
  console.log(`\n  Install more LSPs via ${c.bold('hm discover lsp')} or press ${c.bold('[2]')} → ${c.bold('LSP')} in ${c.bold('hm')}.\n`);
}

async function cmdSelfUpdate() {
  const { checkSelfUpdate, runSelfUpdate } = await loadSelfUpdate();
  const check = await checkSelfUpdate({ force: true });
  const isJson = flags.has('--json');
  const applyRequested = flags.has('--apply');
  // Preserve read-only behavior for `hm self-update --check` AND legacy `hm self-update --json`
  // (require explicit `--apply` to mutate the checkout when `--json` is used).
  if (flags.has('--check') || (isJson && !applyRequested)) {
    if (check.error) process.exitCode = 1;
    if (isJson) {
      console.log(JSON.stringify(check, null, 2));
      return;
    }
    if (check.updateAvailable) {
      console.log(
        c.yellow(`Update available: hm v${check.currentVersion} → v${check.latestVersion} (${linkUrl(check.releaseUrl)})`)
      );
      console.log(`Run ${c.bold('hm self-update')} to update.`);
    } else if (check.error) {
      console.error(c.red(`Could not check for updates: ${check.error}`));
    } else {
      console.log(c.green(`hm v${check.currentVersion} is up to date.`));
    }
    return;
  }

  if (check.error && !flags.has('--force')) {
    process.exitCode = 1;
    if (isJson) {
      console.log(JSON.stringify({ ok: false, error: `Could not check latest release: ${check.error}`, check }, null, 2));
    } else {
      console.error(c.red(`Could not verify latest release (${check.error}). Pass --force to attempt git pull anyway.`));
    }
    return;
  }

  const logs = [];
  const lastPartialIdx = { stdout: -1, stderr: -1 };
  let retainedLogBytes = 0;
  let logsTruncated = false;
  const MAX_JSON_LOG_BYTES = 64 * 1024;
  const MAX_JSON_LOG_ENTRIES = 500;
  const ENTRY_OVERHEAD_BYTES = 32;
  const res = await runSelfUpdate(
    (line, isErr, meta) => {
      if (isJson) {
        const errFlag = Boolean(isErr);
        const streamKey = errFlag ? 'stderr' : 'stdout';
        const text = String(line ?? '');
        const isReplace = Boolean(meta && meta.replace === true);
        if (isReplace) {
          const targetIdx = lastPartialIdx[streamKey];
          if (targetIdx >= 0 && targetIdx < logs.length && logs[targetIdx].isErr === errFlag) {
            const prevBytes = Buffer.byteLength(logs[targetIdx].line, 'utf8');
            const nextBytes = Buffer.byteLength(text, 'utf8');
            if (retainedLogBytes - prevBytes + nextBytes <= MAX_JSON_LOG_BYTES) {
              logs[targetIdx].line = text;
              retainedLogBytes = retainedLogBytes - prevBytes + nextBytes;
              return;
            }
            logsTruncated = true;
            return;
          }
          if (logsTruncated) return;
        }
        const addBytes = Buffer.byteLength(text, 'utf8') + ENTRY_OVERHEAD_BYTES;
        if (logs.length >= MAX_JSON_LOG_ENTRIES || retainedLogBytes + addBytes > MAX_JSON_LOG_BYTES) {
          logsTruncated = true;
          lastPartialIdx[streamKey] = -1;
          return;
        }
        const idx = logs.length;
        logs.push({ line: text, isErr: errFlag });
        retainedLogBytes += addBytes;
        lastPartialIdx[streamKey] = idx;
      } else {
        (isErr ? console.error : console.log)(isErr ? c.red(line) : line);
      }
    },
    { expectedVersion: check.updateAvailable ? check.latestVersion : null }
  );
  process.exitCode = res.ok ? 0 : 1;
  if (isJson) {
    console.log(JSON.stringify({ ...res, check, logs, ...(logsTruncated ? { logsTruncated: true } : {}) }, null, 2));
  }
}

function sanitizeRegistryStatusForOutput(status) {
  if (!status || typeof status !== 'object') return status;
  return {
    ...status,
    registryUrl: status.registryUrl ? redactUrlForLog(status.registryUrl) : status.registryUrl,
  };
}

async function runRegistryUpdate({ json = false } = {}) {
  const { getRegistryStatus, refreshRemoteRegistry } = await loadRegistry();
  const cfg = loadConfig();
  const registryUrl = cfg.registryUrl || DEFAULT_REGISTRY_URL;
  debugLog('registry:update:start', { registryUrl: redactUrlForLog(registryUrl) });
  const res = await refreshRemoteRegistry({ force: true, registryUrl });
  const safeError = res.error ? redactUrlsInText(cleanSingleLine(res.error)) : null;
  debugLog('registry:update:done', {
    ok: Boolean(res.ok),
    cached: Boolean(res.cached),
    persisted: Boolean(res.status?.cacheFile),
    error: safeError,
  });

  if (!res.ok) {
    process.exitCode = 1;
    const status = sanitizeRegistryStatusForOutput(getRegistryStatus({ registryUrl }));
    if (json) {
      console.log(JSON.stringify({ ok: false, error: safeError || 'Registry update failed', status }, null, 2));
    } else {
      console.error(c.red(`Registry update failed: ${safeError || 'Unknown error'}`));
      console.error(c.gray(`Using ${status.source} catalog (${status.counts.total} items).`));
    }
    return res;
  }

  const rawStatus = res.status || getRegistryStatus({ registryUrl });
  const status = sanitizeRegistryStatusForOutput(rawStatus);
  const diff = res.diff || null;
  if (!rawStatus?.cacheFile) {
    const targetCache = status?.targetCacheFile ? ` (${cleanSingleLine(status.targetCacheFile)})` : '';
    const errMsg = `Registry update fetched the catalog, but could not persist it to disk cache${targetCache}.`;
    process.exitCode = 1;
    if (json) {
      console.log(JSON.stringify({ ok: false, error: errMsg, cached: Boolean(res.cached), status, diff }, null, 2));
    }
    console.error(c.red(errMsg));
    return { ...res, ok: false, error: errMsg };
  }

  if (json) {
    console.log(JSON.stringify({ ok: true, cached: Boolean(res.cached), status, diff }, null, 2));
    return res;
  }

  const displayUrl = status.registryUrl ? linkUrl(status.registryUrl) : DEFAULT_REGISTRY_URL;
  console.log(`\n${c.bold(c.green('✓ Discover Registry Updated'))}`);
  console.log(`  URL:       ${c.gray(displayUrl)}`);
  console.log(`  Source:    ${c.green(status.source)}${status.updatedAt ? c.gray(` · updatedAt ${status.updatedAt}`) : ''}`);
  if (status.cacheFile) {
    console.log(`  Cache:     ${c.gray(status.cacheFile)}`);
  }

  if (diff && diff.changed) {
    console.log(
      `  Changes:   ${c.green(`+${diff.added} added`)} · ${c.yellow(`~${diff.updated} updated`)} · ${c.red(`-${diff.removed} removed`)}`
    );
    const categories = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
    for (const cat of categories) {
      const catDiff = diff.byCategory?.[cat];
      if (!catDiff || (!catDiff.addedCount && !catDiff.updatedCount && !catDiff.removedCount)) continue;
      const parts = [];
      if (catDiff.addedCount) {
        const sample = catDiff.added.slice(0, 6).join(', ') + (catDiff.added.length > 6 ? ', …' : '');
        parts.push(c.green(`+${catDiff.addedCount} (${sample})`));
      }
      if (catDiff.updatedCount) {
        const sample = catDiff.updated.slice(0, 6).join(', ') + (catDiff.updated.length > 6 ? ', …' : '');
        parts.push(c.yellow(`~${catDiff.updatedCount} (${sample})`));
      }
      if (catDiff.removedCount) {
        const sample = catDiff.removed.slice(0, 6).join(', ') + (catDiff.removed.length > 6 ? ', …' : '');
        parts.push(c.red(`-${catDiff.removedCount} (${sample})`));
      }
      console.log(`    ${padRight(c.cyan(cat), 12)} ${parts.join('  ')}`);
    }
  } else {
    console.log(`  Changes:   ${c.gray('No catalog changes detected (already up to date).')}`);
  }

  const cnt = status.counts;
  console.log(
    `  Catalog:   ${c.bold(`${cnt.total} total`)} ${c.gray(`(apps:${cnt.apps}, utilities:${cnt.utilities}, mcps:${cnt.mcps}, skills:${cnt.skills}, lsps:${cnt.lsps}, harnesses:${cnt.harnesses})`)}\n`
  );
  return res;
}

async function cmdRegistry() {
  const { getRegistryStatus } = await loadRegistry();
  const action = positional[0]?.toLowerCase();
  const isJson = flags.has('--json');

  if (action === 'status') {
    const cfg = loadConfig();
    const status = sanitizeRegistryStatusForOutput(getRegistryStatus({ registryUrl: cfg.registryUrl || null }));
    if (isJson) {
      console.log(JSON.stringify(status, null, 2));
      return;
    }
    const cnt = status.counts;
    console.log(`\n${c.bold(c.cyan('Discover Registry Status'))}\n`);
    console.log(`  URL:         ${status.registryUrl ? c.cyan(linkUrl(status.registryUrl)) : c.red('(invalid URL)')}`);
    console.log(`  Source:      ${status.source === 'remote-cached' ? c.green('remote-cached') : c.yellow('bundled')}`);
    console.log(`  Schema:      v${status.version ?? '—'}`);
    console.log(`  Updated:     ${status.updatedAt || c.gray('—')}`);
    console.log(
      `  Cache age:   ${status.cacheAgeMs !== null ? c.cyan(formatAgeMs(status.cacheAgeMs)) : c.gray('not cached (using bundled baseline)')}`
    );
    console.log(
      `  Cache file:  ${status.cacheFile ? c.gray(status.cacheFile) : c.gray(`(none — target: ${status.targetCacheFile || 'n/a'})`)}`
    );
    console.log(
      `  Counts:      ${c.bold(`${cnt.total} total`)}  (apps: ${cnt.apps}, utilities: ${cnt.utilities}, mcps: ${cnt.mcps}, skills: ${cnt.skills}, lsps: ${cnt.lsps}, harnesses: ${cnt.harnesses})`
    );
    console.log(`\n  Refresh via ${c.bold('hm registry update')} (or ${c.bold('hm discover --update')}).\n`);
    return;
  }

  if (action === 'update' || action === 'refresh') {
    await runRegistryUpdate({ json: isJson });
    return;
  }

  console.error(c.red('Usage: hm registry <status|update> [--json]'));
  process.exitCode = 2;
}

function generatePwshCompletion() {
  const esc = (s) => String(s).replace(/'/g, "''");
  const subEntries = COMMAND_SPECS.map((s) => `    '${esc(s.name)}' = '${esc(s.summary)}'`).join('\n');
  const flagMapEntries = COMMAND_SPECS.flatMap((s) => {
    const allFlags = [...new Set([...s.allowedFlags, ...GLOBAL_FLAGS])];
    const arr = allFlags.map((f) => `'${esc(f)}'`).join(', ');
    return [s.name, ...s.aliases].map((name) => `    '${esc(name)}' = @(${arr})`);
  }).join('\n');
  const subactionEntries = COMMAND_SPECS.filter((s) => Array.isArray(s.subactions) && s.subactions.length > 0)
    .flatMap((s) => {
      const arr = s.subactions.map((a) => `'${esc(a)}'`).join(', ');
      return [s.name, ...s.aliases].map((name) => `    '${esc(name)}' = @(${arr})`);
    })
    .concat([`    'help' = @(${COMMAND_SPECS.map((s) => `'${esc(s.name)}'`).join(', ')})`])
    .join('\n');
  const seenPwshFlagKeys = new Set();
  const flagDescEntries = Object.entries(FLAG_DESCRIPTIONS)
    .filter(([k]) => {
      const lower = k.toLowerCase();
      if (seenPwshFlagKeys.has(lower)) return false;
      seenPwshFlagKeys.add(lower);
      return true;
    })
    .map(([k, v]) => `    '${esc(k)}' = '${esc(v)}'`)
    .join('\n');
  const globalArr = GLOBAL_FLAGS.map((f) => `'${esc(f)}'`).join(', ');

  return `# PowerShell completion for harness-manager (hm)
# Opt-in install: add the line below to your PowerShell $PROFILE:
#   hm completion pwsh | Out-String | Invoke-Expression

Register-ArgumentCompleter -Native -CommandName @('hm', 'harness-mgr') -ScriptBlock {
  param($wordToComplete, $commandAst, $cursorPosition)

  $subcommands = [ordered]@{
${subEntries}
  }
  $subcommandFlags = @{
${flagMapEntries}
  }
  $subcommandArgs = @{
${subactionEntries}
  }
  $flagDescriptions = @{
${flagDescEntries}
  }
  $globalFlags = @(${globalArr})

  $tokens = @()
  foreach ($el in $commandAst.CommandElements | Select-Object -Skip 1) {
    $tokens += $el.Extent.Text
  }

  $activeCmd = $null
  $skipNext = $false
  foreach ($tok in $tokens) {
    if ($skipNext) { $skipNext = $false; continue }
    if ($tok -eq '--theme' -or $tok -eq '--limit') { $skipNext = $true; continue }
    if ($tok -eq $wordToComplete) { continue }
    if (-not $tok.StartsWith('-')) {
      $activeCmd = $tok.ToLowerInvariant()
      break
    }
  }

  $results = @()
  if (-not $activeCmd) {
    if ($wordToComplete.StartsWith('-')) {
      foreach ($f in $globalFlags) {
        if ($f -like "$wordToComplete*") {
          $tip = if ($flagDescriptions.ContainsKey($f)) { $flagDescriptions[$f] } else { $f }
          $results += [System.Management.Automation.CompletionResult]::new($f, $f, 'ParameterName', $tip)
        }
      }
    } else {
      foreach ($kv in $subcommands.GetEnumerator()) {
        if ($kv.Key -like "$wordToComplete*") {
          $results += [System.Management.Automation.CompletionResult]::new($kv.Key, $kv.Key, 'Command', $kv.Value)
        }
      }
    }
    return $results
  }

  if ($wordToComplete.StartsWith('-')) {
    $flagsForCmd = if ($subcommandFlags.ContainsKey($activeCmd)) { $subcommandFlags[$activeCmd] } else { $globalFlags }
    foreach ($f in $flagsForCmd) {
      if ($f -like "$wordToComplete*") {
        $tip = if ($flagDescriptions.ContainsKey($f)) { $flagDescriptions[$f] } else { $f }
        $results += [System.Management.Automation.CompletionResult]::new($f, $f, 'ParameterName', $tip)
      }
    }
    return $results
  }

  if ($subcommandArgs.ContainsKey($activeCmd)) {
    foreach ($arg in $subcommandArgs[$activeCmd]) {
      if ($arg -like "$wordToComplete*") {
        $results += [System.Management.Automation.CompletionResult]::new($arg, $arg, 'ParameterValue', $arg)
      }
    }
  }
  return $results
}
`;
}

function generateBashCompletion() {
  const allCmdNames = COMMAND_SPECS.map((s) => s.name).join(' ');
  const globalStr = GLOBAL_FLAGS.join(' ');
  const flagCases = COMMAND_SPECS.map((s) => {
    const names = [s.name, ...s.aliases].join('|');
    const fl = [...new Set([...s.allowedFlags, ...GLOBAL_FLAGS])].join(' ');
    return `      ${names}) opts="${fl}" ;;`;
  }).join('\n');
  const argCases = COMMAND_SPECS.filter((s) => Array.isArray(s.subactions) && s.subactions.length > 0)
    .map((s) => {
      const names = [s.name, ...s.aliases].join('|');
      return `      ${names}) subargs="${s.subactions.join(' ')}" ;;`;
    })
    .concat([`      help) subargs="${allCmdNames}" ;;`])
    .join('\n');

  return `# Bash completion for harness-manager (hm)
# Opt-in install: eval "$(hm completion bash)"
# Or save to: "\${XDG_DATA_HOME:-$HOME/.local/share}/bash-completion/completions/hm"

_hm_completions() {
  local cur prev cmd i skip
  cur="\${COMP_WORDS[COMP_CWORD]}"
  prev="\${COMP_WORDS[COMP_CWORD-1]}"

  local commands="${allCmdNames}"
  local global_flags="${globalStr}"

  cmd=""
  skip=0
  for ((i = 1; i < COMP_CWORD; i++)); do
    if ((skip)); then
      skip=0
      continue
    fi
    case "\${COMP_WORDS[i]}" in
      --theme|--limit) skip=1; continue ;;
      -*) continue ;;
      *) cmd="\${COMP_WORDS[i]}"; break ;;
    esac
  done

  if [[ -z "$cmd" ]]; then
    if [[ "$cur" == -* ]]; then
      COMPREPLY=( $(compgen -W "$global_flags" -- "$cur") )
    else
      COMPREPLY=( $(compgen -W "$commands" -- "$cur") )
    fi
    return 0
  fi

  if [[ "$cur" == -* ]]; then
    local opts="$global_flags"
    case "$cmd" in
${flagCases}
    esac
    COMPREPLY=( $(compgen -W "$opts" -- "$cur") )
    return 0
  fi

  local subargs=""
  case "$cmd" in
${argCases}
  esac
  if [[ -n "$subargs" ]]; then
    COMPREPLY=( $(compgen -W "$subargs" -- "$cur") )
  fi
  return 0
}

complete -F _hm_completions hm harness-mgr
`;
}

function generateZshCompletion() {
  const escZsh = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "'\\''").replace(/:/g, '\\:');
  const cmdDescs = COMMAND_SPECS.map((s) => `    '${escZsh(s.name)}:${escZsh(s.summary)}'`).join('\n');
  const globalSpecs = GLOBAL_FLAGS.map((f) => `'${escZsh(f)}[${escZsh(FLAG_DESCRIPTIONS[f] || f)}]'`).join(' ');
  const cases = COMMAND_SPECS.map((s) => {
    const names = [s.name, ...s.aliases].join('|');
    const fl = [...new Set([...s.allowedFlags, ...GLOBAL_FLAGS])]
      .map((f) => `'${escZsh(f)}[${escZsh(FLAG_DESCRIPTIONS[f] || f)}]'`)
      .join(' ');
    const subvals =
      s.name === 'help'
        ? COMMAND_SPECS.map((cSpec) => cSpec.name)
        : Array.isArray(s.subactions)
          ? s.subactions
          : [];
    const argPart = subvals.length > 0 ? ` '1:subaction:(${subvals.join(' ')})'` : '';
    return `      ${names})\n        _arguments -s ${fl}${argPart}\n        ;;`;
  }).join('\n');

  return `#compdef hm harness-mgr
# Zsh completion for harness-manager (hm)
# Opt-in install: eval "$(hm completion zsh)"
# Or place in your $fpath as _hm

_hm() {
  local -a commands
  commands=(
${cmdDescs}
  )

  _arguments -C \\
    ${globalSpecs} \\
    '1:command:->cmd' \\
    '*::arg:->args'

  case "$state" in
    cmd)
      _describe -t commands 'hm command' commands
      ;;
    args)
      case "$words[1]" in
${cases}
      esac
      ;;
  esac
}

if [[ "$funcstack[1]" == "_hm" ]]; then
  _hm "$@"
elif (( $+functions[compdef] )); then
  compdef _hm hm harness-mgr
fi
`;
}

function cmdCompletion() {
  const shell = positional[0]?.toLowerCase();
  if (shell === 'pwsh') {
    process.stdout.write(generatePwshCompletion());
    return;
  }
  if (shell === 'bash') {
    process.stdout.write(generateBashCompletion());
    return;
  }
  if (shell === 'zsh') {
    process.stdout.write(generateZshCompletion());
    return;
  }
  const msg = shell
    ? `Unsupported shell "${cleanSingleLine(shell)}". Supported shells: pwsh, bash, zsh.`
    : 'Missing shell argument. Usage: hm completion <pwsh|bash|zsh>';
  console.error(c.red(msg));
  process.exitCode = 2;
}

function buildBugReportUrl(err) {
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

async function main() {
  if (cmd === 'help') {
    if (!validateFlagsForSpec(findCommandSpec('help'))) return;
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
    if (cmd === 'version' && !validateFlagsForSpec(findCommandSpec('version'))) return;
    console.log(`hm v${getAppVersion()}`);
    return;
  }

  if (!cmd) {
    if (!validateFlagsForSpec(null)) return;
    if (process.stdin.isTTY && process.stdout.isTTY) {
      const { runTui } = await loadTui();
      await runTui({
        iconOverride: cliIconOverride,
        mouseOverride: cliMouseOverride,
        themeOverride: cliThemeOverride,
        viewModeOverride: cliViewModeOverride,
      });
    } else {
      await cmdStatus(flags.has('--fresh'));
    }
    return;
  }

  const spec = findCommandSpec(cmd);
  if (!spec) {
    console.error(c.red(`Unknown command: ${cleanSingleLine(cmd)}. Run \`hm --help\` to see available commands.`));
    process.exitCode = 2;
    return;
  }

  if (!validateFlagsForSpec(spec)) return;
  debugLog('dispatch', { command: spec.name, positionalCount: positional.length, flags: [...flags] });

  switch (spec.name) {
    case 'status':
      await cmdStatus(flags.has('--fresh'));
      break;
    case 'check':
      await cmdStatus(true);
      break;
    case 'refresh':
      await cmdRefresh();
      break;
    case 'doctor':
      await cmdDoctor();
      break;
    case 'repair':
      await cmdRepair();
      break;
    case 'dedupe':
      await cmdDedupe();
      break;
    case 'clean':
      await cmdClean();
      break;
    case 'discover':
      await cmdDiscover();
      break;
    case 'registry':
      await cmdRegistry();
      break;
    case 'update':
      await cmdUpdate();
      break;
    case 'install':
      await cmdInstall();
      break;
    case 'desktop':
      await cmdDesktop();
      break;
    case 'ps':
      await cmdPs();
      break;
    case 'ecosystem':
      await cmdEcosystem();
      break;
    case 'mcp':
      await cmdMcp();
      break;
    case 'skills':
      await cmdSkills();
      break;
    case 'lsp':
      await cmdLsp();
      break;
    case 'rules':
      await cmdRules();
      break;
    case 'hooks':
      await cmdHooks();
      break;
    case 'sessions':
      await cmdSessions();
      break;
    case 'changelog':
      await cmdChangelog();
      break;
    case 'config':
      await cmdConfig();
      break;
    case 'self-update':
      await cmdSelfUpdate();
      break;
    case 'wsl':
      await cmdWsl();
      break;
    case 'completion':
      cmdCompletion();
      break;
    default:
      console.error(c.red(`Unknown command: ${cleanSingleLine(cmd)}. Run \`hm --help\` to see available commands.`));
      process.exitCode = 2;
  }
}

main().catch((err) => {
  const ver = getAppVersion();
  const safeMsg = cleanSingleLine(err?.message || String(err));
  console.error(c.red(`hm v${ver} — Fatal error: ${safeMsg}`));
  if (DEBUG_ENABLED && err?.stack) {
    console.error(c.gray(sanitizeText(err.stack)));
  }
  const issueUrl = buildBugReportUrl(err);
  console.error(`\nPlease report this bug: ${linkUrl(issueUrl, issueUrl, process.stderr)}`);
  process.exitCode = 1;
});
