#!/usr/bin/env node
// Deterministic roff man(1) generator for hm (harness-mgr).
// Sources commands, flags, descriptions, and version directly from src/cli/shared.js.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  COMMAND_SPECS,
  DEFAULT_REGISTRY_URL,
  FLAG_DESCRIPTIONS,
  GLOBAL_FLAGS,
  HM_GITHUB_REPO,
  ROOT_ALLOWED_FLAGS,
  ROOT_FLAG_DESCRIPTIONS,
  getAppVersion,
} from '../src/cli/shared.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
export const DEFAULT_MAN_PATH = path.join(REPO_ROOT, 'man', 'hm.1');

export const ENVIRONMENT_SPECS = Object.freeze([
  {
    name: 'NO_COLOR',
    description: 'Disable ANSI colors and OSC-8 terminal hyperlinks when set to any non-empty value.',
  },
  {
    name: 'HM_NO_COLOR',
    description: 'Disable ANSI colors and OSC-8 terminal hyperlinks when set to any non-empty value (alias for NO_COLOR).',
  },
  {
    name: 'FORCE_COLOR',
    description:
      'Force ANSI color output when set to a non-zero value (overridden by --no-color, NO_COLOR, HM_NO_COLOR, or TERM=dumb).',
  },
  {
    name: 'DEBUG',
    description:
      'Enable timestamped diagnostic logging to stderr using comma/space-separated tokens (1, *, hm, hm:*, harness-mgr, with -hm negation).',
  },
  {
    name: 'HM_DEBUG',
    description: 'Emit timestamped diagnostic details to stderr when set to any truthy value (not 0 or false).',
  },
  {
    name: 'PAGER',
    description:
      'Override the TTY pager command for long human-readable outputs (default: less -FIRX on POSIX; set to "" to disable paging).',
  },
  {
    name: 'COLUMNS',
    description:
      'Override terminal width in columns for non-TUI CLI tables, dividers, and wrapped text (positive integer clamped to 40..300; falls back to stdout.columns or 100).',
  },
  {
    name: 'TERM',
    description:
      'When set to dumb, disables ANSI colors and falls back from the interactive TUI to plain hm status output.',
  },
  {
    name: 'HTTP_PROXY',
    description: 'HTTP proxy URL for outbound requests (honored alongside HTTPS_PROXY, ALL_PROXY, and NO_PROXY).',
  },
  {
    name: 'HTTPS_PROXY',
    description: 'HTTPS proxy URL for outbound requests (including HTTPS CONNECT tunnels).',
  },
  {
    name: 'ALL_PROXY',
    description: 'Fallback proxy URL for outbound HTTP(S) requests when HTTP_PROXY and HTTPS_PROXY are unset.',
  },
  {
    name: 'NO_PROXY',
    description: 'Comma-separated exact IP addresses or hostname suffixes that bypass configured HTTP(S) proxies.',
  },
  {
    name: 'HM_THEME',
    description: 'Override the default TUI color theme identifier for this run (overridden by --theme; unknown values fall back to saved config.theme).',
  },
  {
    name: 'HM_ICONS',
    description: 'Override the icon mode (auto, nerd, unicode, or ascii) for this run (overridden by --ascii/--nerd/--no-nerd/--unicode).',
  },
  {
    name: 'HM_TIMEOUT',
    description: 'Set the default timeout for network requests and hm doctor --live probes (e.g. 10s, 5000ms, 2m; overrides config.networkTimeout, overridden by --timeout).',
  },
  {
    name: 'HM_OFFLINE',
    description: 'Disable all outbound HTTP(S) network requests when set to 1/true (0/false forces online over config.offlineMode; overridden by --offline).',
  },
  {
    name: 'HM_KNOWLEDGE_URL',
    description: 'Override knowledgeUrl with an HTTPS knowledge.json URL for hm data and TUI refresh.',
  },
  {
    name: 'HM_DEBUG_NET',
    description: 'Print every redacted outbound HTTP(S) request URL and purpose to stderr when set to 1/true (same as --trace-net).',
  },
  {
    name: 'HM_NO_GITHUB_AUTH',
    description: 'Prevent ambient GITHUB_TOKEN/GH_TOKEN from being attached to api.github.com requests when set to 1/true (overrides config.useGithubToken).',
  },
  {
    name: 'DO_NOT_TRACK',
    description: 'Disable opt-in local feature usage metrics when set to 1/true (or any non-off value).',
  },
  {
    name: 'HM_NO_TELEMETRY',
    description: 'Disable opt-in local feature usage metrics when set to 1/true (or any non-off value).',
  },
  {
    name: 'HM_OSC_PROGRESS',
    description: 'Override OSC 9;4 terminal taskbar/tab progress emission (0/false/off disables, 1/true/on enables; overrides saved oscProgress config).',
  },
  {
    name: 'HM_NO_WELCOME',
    description: 'Set to 1 to suppress the first-run / upgrade Welcome card.',
  },
  {
    name: 'HM_NO_PATH_CHECK',
    description: 'Set to 1 to skip the check for other hm installs shadowing each other on PATH (TUI startup prompt, stderr warning, and the prompt after hm updates itself).',
  },
  {
    name: 'HM_NO_DEPRECATION',
    description: 'Set to 1 to suppress warnings on stderr about deprecated CLI flags. The Node.js minimum still applies.',
  },
  {
    name: 'HM_CONFIG_DIR',
    description:
      'Override the directory used for hm configuration and custom theme files (the version cache also moves here unless HM_CACHE_DIR is set).',
  },
  {
    name: 'HM_CACHE_DIR',
    description: 'Override the directory used for hm caches and remote session files (defaults to harness-mgr under XDG_CACHE_HOME on POSIX or LOCALAPPDATA on Windows). hm config purge cleans it only when the directory is named harness-mgr (or legacy harness-manager, in any letter case) and is not a symlink.',
  },
  {
    name: 'HM_BACKUP_DIR',
    description: 'Override the directory used to store hm backup snapshots (defaults to <HM_CONFIG_DIR>/backups).',
  },
  {
    name: 'HM_BACKUP_PASSPHRASE',
    description: 'Passphrase used to derive the encryption key for scrypt-encrypted offsite backup remotes (overridden by --passphrase-file).',
  },
  {
    name: 'HM_NO_AUTO_BACKUP',
    description: 'Set to 1 to skip the non-blocking CLI periodic auto-backup cooldown check for one run.',
  },
  {
    name: 'HM_DOTFILES_DIR',
    description: 'Default source directory for hm dotfiles when <dir> is omitted.',
  },
  {
    name: 'HM_NO_REMOTE',
    description: 'Set to 1 as a hard kill-switch disabling all hm remote subcommands and --remote-* flags (overrides config.remoteControlEnabled and HM_REMOTE_CONTROL).',
  },
  {
    name: 'HM_REMOTE_CONTROL',
    description: 'Set to 1 to enable local IPC remote control when launching the TUI (same as --remote-control; blocked by HM_NO_REMOTE=1 or config.remoteControlEnabled=false).',
  },
  {
    name: 'HM_REMOTE_TOKEN',
    description: 'Bearer token for hm remote HTTP/LAN clients and headless servers (overridden by --token-file; ignored in --sandbox; scrubbed from child processes).',
  },
  {
    name: 'HM_REMOTE_URL',
    description: 'Default HTTP(S) target URL for hm remote client commands (overridden by --url, --pid, or --session).',
  },
  {
    name: 'HM_BROWSER_PATH',
    description: 'Override local Edge, Chrome, or Chromium discovery for PNG screenshots (hm remote screenshot and npm run ux:gallery).',
  },
  {
    name: 'HM_DISABLE_HOST_DISCOVERY',
    description: 'Set to 1 to skip all host harness discovery and installed-utility scans for sandboxed test runs.',
  },
  {
    name: 'HM_SANDBOX_ROOT',
    description: 'Confine sandboxed sessions and tests to a temporary root directory; skips host registry, LSP, Node runtime, and PATH probes outside that root.',
  },
  {
    name: 'HM_SANDBOX_PROBES',
    description: 'With HM_SANDBOX_ROOT set, run real command, global npm, LSP probes, and POSIX PATH fixes strictly inside that root when set to 1.',
  },
  {
    name: 'HM_NO_CACHE',
    description: 'Set to 1 to disable automatic local cache and auto-SBOM persistence (sbom.cdx.json) for the current run.',
  },
  {
    name: 'HM_REPRO_OVERLAY',
    description: 'Internal read-only JSON overlay path set by hm repro apply --sandbox --simulate-host to replay captured cross-OS inventory without touching the host.',
  },
]);

export const EXIT_STATUS_SPECS = Object.freeze([
  { code: '0', description: 'Command completed successfully.' },
  {
    code: '1',
    description: 'General operational failure (missing item, failed network check, repair/update error, or check mismatch).',
  },
  {
    code: '2',
    description: 'Invalid CLI usage (unknown option, missing required argument, or invalid argument value).',
  },
  {
    code: '129',
    description: 'Hung up by SIGHUP (terminal closed or kill -HUP; macOS, Linux, and WSL).',
  },
  { code: '130', description: 'Interrupted by SIGINT (Ctrl+C).' },
  { code: '143', description: 'Terminated by SIGTERM.' },
]);

/**
 * Escape plain text for safe inclusion in roff man(7) body lines.
 * Escapes backslashes (`\` -> `\\`), hyphens (`-` -> `\-`), and leading `.` or `'`
 * on any line (`\&.` / `\&'`) so text can never be misinterpreted as a roff request.
 *
 * @param {unknown} input
 * @returns {string}
 */
export function escapeRoffText(input) {
  const normalized = String(input ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/[\x00-\x08\x0b-\x1f\x7f]/g, '');
  return normalized
    .replace(/\\/g, '\\\\')
    .replace(/-/g, '\\-')
    .replace(/^([.'])/gm, '\\&$1');
}

/**
 * Escape a single-line string for safe inclusion inside a double-quoted roff macro argument.
 *
 * @param {unknown} input
 * @returns {string}
 */
function escapeRoffQuoted(input) {
  return String(input ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/[\x00-\x1f\x7f]/g, '')
    .replace(/\\/g, '\\\\')
    .replace(/-/g, '\\-')
    .replace(/"/g, '""')
    .trim();
}

function formatRoffBoldLine(input) {
  const escaped = escapeRoffText(input);
  return escaped.includes('"') ? `\\fB${escaped}\\fR` : `.B ${escaped}`;
}

/**
 * Render a deterministic roff man(1) page for `hm` with LF line endings and zero timestamps.
 *
 * @param {{
 *   version?: string,
 *   commandSpecs?: Array<{
 *     name: string,
 *     aliases?: string[],
 *     summary?: string,
 *     usage?: string,
 *     allowedFlags?: string[],
 *     examples?: string[],
 *   }>,
 *   globalFlags?: string[],
 *   flagDescriptions?: Record<string, string>,
 * }} [options]
 * @returns {string}
 */
export function generateManPage(options = {}) {
  const version =
    typeof options.version === 'string' && options.version.trim()
      ? options.version.trim()
      : getAppVersion();
  const commandSpecs = (Array.isArray(options.commandSpecs) ? options.commandSpecs : COMMAND_SPECS)
    .filter((spec) => spec?.name?.trim())
    .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const globalFlags = Array.isArray(options.globalFlags) ? options.globalFlags : GLOBAL_FLAGS;
  const flagDescriptions =
    options.flagDescriptions && typeof options.flagDescriptions === 'object'
      ? options.flagDescriptions
      : FLAG_DESCRIPTIONS;

  const lines = [];
  const safeVersion = escapeRoffQuoted(version);
  const repoUrl = `https://github.com/${HM_GITHUB_REPO}`;

  lines.push(`.TH HM 1 "harness-mgr ${safeVersion}" "harness-mgr" "User Commands"`);
  lines.push('.\\" Generated deterministically by scripts/generate-man.mjs — do not edit manually.');

  // NAME
  lines.push('.SH NAME');
  lines.push('hm \\- terminal TUI and CLI for managing AI coding harnesses');

  // SYNOPSIS
  lines.push('.SH SYNOPSIS');
  lines.push('.B hm');
  lines.push('[\\fIGLOBAL OPTIONS\\fR] [\\fICOMMAND\\fR] [\\fIOPTIONS\\fR]');

  // DESCRIPTION
  lines.push('.SH DESCRIPTION');
  lines.push(
    escapeRoffText(
      'hm (harness-mgr) is a zero-dependency terminal TUI and CLI for inspecting, updating, deduplicating, ' +
        'diagnosing, backing up, and discovering AI coding harnesses, companion desktop apps, utilities, ' +
        'MCP servers, agent skills, Language Servers (LSPs), rules, hooks, and local sessions across ' +
        'Windows, macOS, WSL, and Linux.'
    )
  );
  lines.push('.PP');
  lines.push(
    escapeRoffText(
      'Running hm without a subcommand launches the interactive Terminal TUI (or falls back to plain ' +
        'hm status output when TERM=dumb). Pass --json on supported commands for machine-readable output.'
    )
  );

  lines.push('.PP');
  lines.push(escapeRoffText(`Discover uses ${DEFAULT_REGISTRY_URL} by default. With --offline, hm uses the cache or bundled catalog. Run hm registry status or hm data status to check versions and available updates.`));

  // Options accepted without a command include both globals and root-specific flags.
  const rootFlags = [...ROOT_ALLOWED_FLAGS].filter((flag) => !GLOBAL_FLAGS.includes(flag));
  for (const [heading, flags] of [['GLOBAL OPTIONS', globalFlags], ['ROOT OPTIONS', rootFlags]]) {
    lines.push(`.SH ${heading}`);
    for (const flag of flags) {
      lines.push('.TP');
      lines.push(formatRoffBoldLine(flag));
      const rootDesc = heading === 'ROOT OPTIONS' ? ROOT_FLAG_DESCRIPTIONS[flag] : null;
      lines.push(escapeRoffText(rootDesc || flagDescriptions[flag] || 'Option.'));
    }
  }

  // Keep a shared flag's definition in one place, even when many commands accept it.
  const scopedFlags = new Set(commandSpecs.flatMap((spec) => Array.isArray(spec.allowedFlags) ? spec.allowedFlags.filter(Boolean) : []));
  const definedFlags = new Set([...globalFlags, ...rootFlags.filter((flag) => !ROOT_FLAG_DESCRIPTIONS[flag])]);
  const commandFlags = [...scopedFlags].filter((flag) => !definedFlags.has(flag)).sort();
  if (commandFlags.length > 0) {
    lines.push('.SH COMMAND OPTIONS');
    for (const flag of commandFlags) {
      lines.push('.TP', formatRoffBoldLine(flag), escapeRoffText(flagDescriptions[flag] || 'Option.'));
    }
  }

  // COMMANDS
  lines.push('.SH COMMANDS');
  for (const spec of commandSpecs) {
    const name = spec.name.trim();
    const usage = typeof spec.usage === 'string' && spec.usage.trim() ? spec.usage.trim() : `hm ${name}`;
    const summary = typeof spec.summary === 'string' ? spec.summary.trim() : '';
    const aliases = Array.isArray(spec.aliases) ? spec.aliases.filter(Boolean) : [];
    const allowedFlags = Array.isArray(spec.allowedFlags) ? spec.allowedFlags.filter(Boolean) : [];
    const examples = Array.isArray(spec.examples) ? spec.examples.filter(Boolean) : [];

    lines.push('.TP');
    lines.push(formatRoffBoldLine(usage));
    if (summary) {
      lines.push(escapeRoffText(summary));
    }
    if (aliases.length > 0) {
      lines.push('.br');
      lines.push(`\\fBAliases:\\fR ${escapeRoffText(aliases.join(', '))}`);
    }
    if (allowedFlags.length > 0) {
      lines.push('.br');
      lines.push(`\\fBOptions:\\fR ${escapeRoffText(allowedFlags.join(', '))}`);
    }
    if (examples.length > 0) {
      lines.push('.br');
      lines.push('\\fBExamples:\\fR');
      for (const example of examples) {
        lines.push('.br');
        lines.push(`\\ \\ ${escapeRoffText(example)}`);
      }
    }
  }

  // ENVIRONMENT
  lines.push('.SH ENVIRONMENT');
  for (const envSpec of ENVIRONMENT_SPECS) {
    lines.push('.TP');
    lines.push(`.B ${escapeRoffText(envSpec.name)}`);
    lines.push(escapeRoffText(envSpec.description));
  }

  // EXIT STATUS
  lines.push('.SH EXIT STATUS');
  for (const status of EXIT_STATUS_SPECS) {
    lines.push('.TP');
    lines.push(`.B ${escapeRoffText(status.code)}`);
    lines.push(escapeRoffText(status.description));
  }

  // SEE ALSO
  lines.push('.SH SEE ALSO');
  lines.push(
    escapeRoffText(
      `Run "hm help" or "hm <command> --help" for inline CLI help. Documentation and source: ${repoUrl}`
    )
  );

  // BUGS
  lines.push('.SH BUGS');
  lines.push(escapeRoffText(`Report bugs and feature requests at ${repoUrl}/issues`));

  return `${lines.join('\n')}\n`;
}

function formatHelp() {
  return [
    'Usage:',
    '  node scripts/generate-man.mjs [--check]',
    '',
    'Options:',
    '  --check      Verify man/hm.1 matches generated output without writing (exits 1 if out of sync)',
    '  -h, --help   Show this help message',
  ].join('\n');
}

export function runGenerateManCli(argv = process.argv.slice(2), manPath = DEFAULT_MAN_PATH) {
  let checkOnly = false;
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      return { exitCode: 0, stdout: `${formatHelp()}\n`, stderr: '' };
    }
    if (arg === '--check') {
      checkOnly = true;
      continue;
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: `Unknown option "${arg}". Run: node scripts/generate-man.mjs --help\n`,
    };
  }

  const generated = generateManPage();
  const relPath = path.relative(REPO_ROOT, manPath).split(path.sep).join('/') || 'man/hm.1';

  if (checkOnly) {
    if (!fs.existsSync(manPath)) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${relPath} is missing. Run: node scripts/generate-man.mjs\n`,
      };
    }
    const existing = fs.readFileSync(manPath, 'utf8');
    if (existing !== generated) {
      const crlfOnly = existing.replace(/\r\n/g, '\n') === generated;
      const reason = crlfOnly ? 'has CRLF line endings instead of LF' : 'is out of sync with CLI metadata';
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${relPath} ${reason}. Run: node scripts/generate-man.mjs\n`,
      };
    }
    return { exitCode: 0, stdout: `${relPath} is up to date.\n`, stderr: '' };
  }

  fs.mkdirSync(path.dirname(manPath), { recursive: true });
  fs.writeFileSync(manPath, generated, { encoding: 'utf8' });
  return { exitCode: 0, stdout: `Generated ${relPath} (${Buffer.byteLength(generated, 'utf8')} bytes).\n`, stderr: '' };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  const res = runGenerateManCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
