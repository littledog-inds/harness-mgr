import { c, padRight, visibleLength } from '../../ansi.js';
import { HM_GITHUB_REPO, getAppVersion } from '../../app-version.js';
import {
  FLAG_DESCRIPTIONS,
  GLOBAL_FLAGS,
  GLOBAL_FLAG_SET,
  HELP_COMMAND_GROUPS,
  HM_DOCS_URL,
  HM_ISSUES_URL,
  ROOT_ALLOWED_FLAGS,
  ROOT_FLAG_DESCRIPTIONS,
} from './constants.js';
import { COMMAND_SPECS, findCommandSpec } from './commands.js';
import { cleanSingleLine, linkUrl } from './format.js';

function describeRootFlag(flag) {
  return ROOT_FLAG_DESCRIPTIONS[flag] || FLAG_DESCRIPTIONS[flag] || '';
}

function formatHelpOptions(flags, describe = (flag) => FLAG_DESCRIPTIONS[flag] || '') {
  const width = Math.max(16, ...flags.map((flag) => visibleLength(flag)));
  return flags.map((flag) =>
    `  ${padRight(c.cyan(flag), width)} ${describe(flag)}`
  ).join('\n');
}

export function printCommandHelp(spec) {
  console.log(`\n${c.bold(c.cyan(`hm ${spec.name}`))} — ${spec.summary}\n`);
  console.log(`${c.bold('Usage:')}\n  ${spec.usage}`);
  if (spec.aliases.length > 0) {
    console.log(`\n${c.bold('Aliases:')}\n  ${spec.aliases.join(', ')}`);
  }
  if (spec.allowedFlags.length > 0) {
    console.log(`\n${c.bold('Options:')}`);
    console.log(formatHelpOptions(spec.allowedFlags));
  }
  console.log(`\n${c.bold('Global Options:')}\n${formatHelpOptions(GLOBAL_FLAGS)}`);
  if (spec.examples.length > 0) {
    console.log(`\n${c.bold('Examples:')}`);
    for (const ex of spec.examples) {
      console.log(`  ${ex}`);
    }
  }
  console.log(`\n${c.bold('Docs & Issues:')}`);
  console.log(`  Docs:   ${linkUrl(HM_DOCS_URL, HM_DOCS_URL, process.stdout)}`);
  console.log(`  Issues: ${linkUrl(HM_ISSUES_URL, HM_ISSUES_URL, process.stdout)}`);
  console.log('');
}

const HELP_COMMAND_SIGNATURES = {
  status: 'hm status [--fresh] [--plain|--json]',
  check: 'hm check [--plain|--json]',
  refresh: 'hm refresh [id] [--local|--versions|--all] [-q] [--json]',
  update: 'hm update [id|--all] [-n|--check] [-q]',
  'update-node': 'hm update-node [-n|--check] [--relaunch] [-y] [--json]',
  install: 'hm install <id> [-n] [-q]',
  uninstall: 'hm uninstall <id> [-n] [-y]',
  launch: 'hm launch <agent> [--split|--window|--new-session]',
  workspace: 'hm workspace <list|up [name]> [--dry-run|-n]',
  discover: 'hm discover [kind] [--plain|--json]',
  changelog: 'hm changelog <id> [--fresh]',
  doctor: 'hm doctor [id|fix [kind]|--live|--project|--report]',
  repair: 'hm repair <id|--all> [-n] [-y] [-q]',
  dedupe: 'hm dedupe [id] [-n] [-y] [--json]',
  clean: 'hm clean [--all|--purge] [-n] [-y] [--json]',
  backup: 'hm backup <create|list|show|diff|restore|rollback|pin|unpin|delete|prune|export|import>',
  undo: 'hm undo [--harness <id>] [--action <type>] [--path <path>] [-n] [-y]',
  ecosystem: 'hm ecosystem [--plain|--json]',
  mcp: 'hm mcp [sync] [--grouped] [--plain|--json]',
  'mcp-server': 'hm mcp-server [--allow-write] [--allow-network] [--session <dir>] | hm mcp-server install|uninstall|verify [--harnesses <list>|--all-harnesses] [--json|--format <text|json>] [--dry-run] [--force] [--allow-write]',
  skills: 'hm skills [sync] [--diff <name>] [--json]',
  lsp: 'hm lsp [--plain|--json]',
  rules: 'hm rules [sync] [--budget] [--cwd <dir>] [--plain|--json]',
  hooks: 'hm hooks [--plain|--json]',
  statusline: 'hm statusline [sync|render] [--preset <name>] [--dry-run|-n]',
  desktop: 'hm desktop [--plain|--json]',
  ps: 'hm ps [--plain|--json]',
  sessions: 'hm sessions [id] [--usage] [--plain|--json]',
  usage: 'hm usage [id] [--days <N>] [--plain|--json]',
  shell: 'hm shell [--show <name|path>] [--diff [name|path]]',
  dotfiles: 'hm dotfiles <status|link|unlink|export|protect>',
  wsl: 'hm wsl [stop <distro>|shutdown|--scan]',
  config: 'hm config [key [value]]',
  data: 'hm data status [--json] | hm data sync [--force] [--json]',
  registry: 'hm registry <status|update>',
  log: 'hm log [clear] [--limit <N|all>]',
  errors: 'hm errors [list|upload|dismiss|clear]',
  'bug-report': 'hm bug-report [--open|--gh|-o <path>]',
  'troubleshoot-report': 'hm troubleshoot-report <bug|fix|recheck> [--json-stdin] [--session <dir>]',
  remote: 'hm remote <sessions|spawn|serve|preflight|info|screen|...>',
  fleet: 'hm fleet <add|list|remove|ping|status> [args...]',
  completion: 'hm completion <pwsh|bash|zsh|fish>',
  help: 'hm help [subcommand]',
  version: 'hm version',
};

export function printHelp() {
  const groupBlocks = [];
  for (const groupName of HELP_COMMAND_GROUPS) {
    const specs = COMMAND_SPECS.filter((s) => (s.group || 'Config & Tools') === groupName);
    if (specs.length === 0) continue;
    const rows = specs.map((spec) => {
      const sig = HELP_COMMAND_SIGNATURES[spec.name] || `hm ${spec.name}`;
      const aliasSuffix = spec.aliases.length > 0 ? ` (alias: ${spec.aliases.join(', ')})` : '';
      return `    ${padRight(c.cyan(sig), 44)} ${spec.summary}${aliasSuffix}`;
    });
    groupBlocks.push(`  ${c.bold(groupName)}:\n${rows.join('\n')}`);
  }

  console.log(`
${c.bold(c.cyan(`harness-mgr (hm) v${getAppVersion()}`))} — Inspect, update, deduplicate & discover AI coding harnesses

${c.bold('Usage:')}
  hm [global-options]                  Launch interactive Terminal TUI (or plain status on non-TTY/TERM=dumb)
  hm <command> [options] [args...]     Run a CLI subcommand
  hm help [subcommand]                 Show general help or scoped help for any subcommand (\`<cmd> --help\`)
  hm version                           Show installed hm version
  hm update [--check|-n|--apply]       Update hm itself
  hm --update, -U                      Shorthand for \`hm update\`

${c.bold('Examples:')}
  hm                                   # Open interactive Terminal TUI
  hm status --fresh                    # Live-check installed harnesses and latest versions
  hm status --plain                    # Tab-separated output (1 record/line) for awk/cut/grep
  hm doctor fix --dry-run              # Preview automated fixes without modifying files
  hm update                            # Update hm itself
  hm update --all -q                   # Quietly update all outdated harnesses
  hm discover --new --trending         # Browse new & trending AI harnesses, MCPs & skills
  hm data sync                         # Refresh knowledge pack if stale
  hm registry update                   # Refresh Discover catalog registry and show diff
  hm discover --help                   # Show scoped help and examples for a subcommand

${c.bold('Commands:')}
${groupBlocks.join('\n\n')}

${c.bold('Global Options:')}
${formatHelpOptions(GLOBAL_FLAGS)}

${c.bold('Root Options:')}
${formatHelpOptions([...ROOT_ALLOWED_FLAGS].filter((flag) => !GLOBAL_FLAG_SET.has(flag)), describeRootFlag)}

${c.bold('Environment:')}
  NO_COLOR / HM_NO_COLOR        Disable ANSI colors and terminal links when non-empty
  FORCE_COLOR                   Force ANSI colors when non-zero (overridden by --json, --plain, --no-color, NO_COLOR, HM_NO_COLOR, or TERM=dumb)
  TERM=dumb                     Disable ANSI colors and fall back from interactive TUI to plain \`hm status\` output
  DEBUG                         Standard debug filter (\`1\`, \`*\`, \`hm\`, \`hm:*\`, \`harness-mgr\`, with \`-hm\` negation)
  HM_DEBUG=1                    Emit timestamped diagnostic details to stderr
  HM_OFFLINE=1                  Block all outbound HTTP(S) network requests (overrides \`hm config offline\`; overridden by \`--offline\`)
  HM_KNOWLEDGE_URL=<https-url>  Override knowledgeUrl for the knowledge pack
  HM_DEBUG_NET=1                Print every redacted outbound HTTP(S) request URL and purpose to stderr (same as \`--trace-net\`)
  HM_NO_GITHUB_AUTH=1           Do not attach ambient \`GITHUB_TOKEN\`/\`GH_TOKEN\` to \`api.github.com\` requests
  HM_TIMEOUT=<duration>         Default timeout for network requests and \`hm doctor --live\` probes (overridden by \`--timeout\`)
  HTTP_PROXY / HTTPS_PROXY / ALL_PROXY / NO_PROXY  Standard corporate HTTP(S) proxy & bypass rules
  PAGER                         Override TTY pager for long outputs (default: \`less -FIRX\` on POSIX; set \`PAGER=""\` to disable)
  HM_THEME=<id>                 Override the default TUI color theme
  HM_OSC_PROGRESS=0|1           Force OSC 9;4 taskbar/tab progress off (0) or on (1) (overrides \`hm config osc-progress\`)

${c.bold('Docs & Issues:')}
  Docs:   ${linkUrl(HM_DOCS_URL, HM_DOCS_URL, process.stdout)}
  Issues: ${linkUrl(HM_ISSUES_URL, HM_ISSUES_URL, process.stdout)}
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
