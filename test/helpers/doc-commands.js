// Extract documented `hm ...` / `npm run ...` commands and check them against the real CLI parser (#598).
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import {
  COMMAND_SPECS,
  GLOBAL_FLAGS,
  ROOT_ALLOWED_FLAGS,
  VALUE_FLAG_MAP,
  createUnknownCommandError,
  findCommandSpec,
  parseCliArgs,
  resolveRootUpdateAlias,
  validateFlagsForSpec,
  validateStartupOptions,
} from '../../src/cli/shared.js';
import { assertVersionFlagIsRootOnly, validateInvocation } from '../../src/cli/safety.js';
import { ALL_SUB_CATEGORIES, getEffectiveCatalog } from '../../src/catalog.js';
import { DOCTOR_KIND_META } from '../../src/doctor-kinds.js';
import { loadBundledRegistry } from '../../src/registry.js';

/** Historical release notes quote commands as they were; they are not active documentation. */
export const EXCLUDED_DOCS = new Set(['CHANGELOG.md']);

/** Used only when `git ls-files` is unavailable (for example in an exported tarball). */
const FALLBACK_DOCS = [
  'README.md',
  'CONTRIBUTING.md',
  'SECURITY.md',
  'PRIVACY.md',
  'ROADMAP.md',
  'docs/api.md',
  'docs/ci.md',
  'docs/cli-reference.md',
  'docs/configuration.md',
  'docs/install.md',
  'docs/mcp-server.md',
  'docs/trust-index.md',
  'docs/tui-guide.md',
  'docs/ux-review.md',
  'packaging/winget/README.md',
  'man/hm.1',
];

const SHELL_FENCES = new Set(['', 'bash', 'sh', 'shell', 'console', 'zsh', 'powershell', 'pwsh', 'ps1', 'cmd', 'bat', 'text', 'txt']);
const COMMAND_START = /^(?:hm|npm\s+run|npm\s+test)(?:\s|$)/;
/** `harness-mgr` is the package's second bin name; `npx harness-mgr ...` runs the same CLI as `hm ...`. */
const HARNESS_MGR_BIN = /^(?:npx\s+(?:-y\s+)?)?harness-mgr(?=\s|$)/;
const ENV_PREFIX = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)+/;
// `#` is not a prompt: in shell fences `# hm status ...` is a comment, not a command.
const PROMPT_PREFIX = /^(?:\$|>|%|PS>|PS [^>]*>)\s+/;
const TEMPLATE_MARKERS = /[<>[\]{}|…]|\.\.\./;

/**
 * Tracked Markdown docs (minus excluded history) plus the man page, as repo-relative POSIX paths.
 *
 * @param {string} root
 * @returns {string[]}
 */
export function listDocFiles(root) {
  const res = spawnSync('git', ['ls-files', '-z', '--', '*.md', 'man/hm.1'], {
    cwd: root,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  const tracked = res.status === 0 && !res.error ? res.stdout.split('\0').filter(Boolean) : FALLBACK_DOCS;
  return [...new Set(tracked)].filter((f) => !EXCLUDED_DOCS.has(f)).sort();
}

/** Decode the groff escapes `generate-man.mjs` emits. */
function decodeRoff(line) {
  return line
    .replace(/\\f[BIRP]/g, '')
    .replace(/\\-/g, '-')
    .replace(/\\ /g, ' ')
    .replace(/\\\(em/g, '—')
    .replace(/\\e/g, '\\');
}

/** Normalize one extracted span: Markdown table escapes, prompts, env prefixes, trailing comments. */
export function normalizeCommand(text) {
  return text
    .replace(/\\\|/g, '|')
    .trim()
    .replace(PROMPT_PREFIX, '')
    .replace(ENV_PREFIX, '')
    .replace(HARNESS_MGR_BIN, 'hm')
    .replace(/\s+#\s.*$/, '')
    .replace(/\s+[12]?>>?\s*\S+$/, '')
    .replace(/(?:[,:;]|(?<=[^\s.])\.)+$/, '')
    .trim();
}

function pushSpan(out, file, line, kind, text) {
  // `eval "$(hm completion bash)"`: the substituted command is documented too.
  for (const m of text.matchAll(/\$\(([^()]*)\)/g)) pushSpan(out, file, line, kind, m[1]);
  const command = normalizeCommand(text);
  if (COMMAND_START.test(command)) out.push({ file, line, kind, command });
}

/**
 * Split a shell line into the commands it chains (`&&`, `||`, `;`, `|`), quote-aware.
 *
 * @param {string} line
 * @returns {string[]}
 */
export function splitShellChain(line) {
  const parts = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (ch === quote) quote = '';
      cur += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
    } else if (ch === ';' || ch === '|' || (ch === '&' && line[i + 1] === '&')) {
      if (line[i + 1] === ch) i++;
      parts.push(cur);
      cur = '';
    } else {
      cur += ch;
    }
  }
  parts.push(cur);
  return parts;
}

/**
 * Extract every `hm` / `npm run` / `npm test` command from one document.
 *
 * Markdown: lines in shell-like fenced blocks (prompts, env prefixes and `\` continuations handled)
 * and inline code spans. Man page: EXAMPLES lines, `.B` usage lines and inline code spans.
 *
 * @param {string} file repo-relative path (selects the Markdown or roff reader)
 * @param {string} text
 * @returns {{ file: string, line: number, kind: 'block' | 'inline' | 'usage', command: string }[]}
 */
export function extractCommands(file, text) {
  const out = [];
  const lines = text.split(/\r?\n/);
  if (file.endsWith('.1')) {
    lines.forEach((raw, i) => {
      const line = decodeRoff(raw);
      if (raw.startsWith('\\ \\ ')) pushSpan(out, file, i + 1, 'block', line);
      else if (raw.startsWith('.B hm')) pushSpan(out, file, i + 1, 'usage', line.slice(3));
      // generate-man writes `\fB<usage>\fR` instead of `.B <usage>` when the usage holds a quote.
      else if (raw.startsWith('\\fBhm ')) pushSpan(out, file, i + 1, 'usage', line);
      else for (const m of line.matchAll(/`([^`\n]+)`/g)) pushSpan(out, file, i + 1, 'inline', m[1]);
    });
    return out;
  }
  let fence = null;
  let pending = null;
  lines.forEach((raw, i) => {
    const fm = /^\s*(`{3,}|~{3,})\s*([\w+-]*)/.exec(raw);
    if (fm && (!fence || (fm[1][0] === fence.char && fm[1].length >= fence.len && !fm[2]))) {
      fence = fence ? null : { char: fm[1][0], len: fm[1].length, lang: fm[2].toLowerCase() };
      pending = null;
      return;
    }
    if (fence) {
      if (!SHELL_FENCES.has(fence.lang)) return;
      const joined = pending ? `${pending.text} ${raw.trim()}` : raw;
      const startLine = pending ? pending.line : i + 1;
      if (/(?:\s\\|\s`)$/.test(joined)) {
        pending = { text: joined.replace(/\s[\\`]$/, ''), line: startLine };
        return;
      }
      pending = null;
      const body = joined.trim().replace(PROMPT_PREFIX, '');
      for (const seg of splitShellChain(body)) pushSpan(out, file, startLine, 'block', seg);
      return;
    }
    for (const m of raw.matchAll(/`([^`\n]+)`/g)) pushSpan(out, file, i + 1, 'inline', m[1]);
  });
  return out;
}

/**
 * @param {string} root
 * @returns {{ file: string, line: number, kind: string, command: string }[]}
 */
export function extractAllDocCommands(root) {
  return listDocFiles(root).flatMap((file) => extractCommands(file, fs.readFileSync(path.join(root, file), 'utf8')));
}

/**
 * Shell-like tokenizer (single/double quotes, no expansion).
 *
 * @param {string} command
 * @returns {string[]}
 */
export function tokenize(command) {
  const out = [];
  for (const m of command.matchAll(/"([^"]*)"|'([^']*)'|(\S+)/g)) out.push(m[1] ?? m[2] ?? m[3]);
  return out;
}

/** A synopsis such as `hm update [self|<id>]` rather than a runnable command line. */
export function isTemplate(command) {
  return TEMPLATE_MARKERS.test(command);
}

let catalogIds = null;
/** Every id `hm` accepts as an `<id>` operand: built-in harnesses plus bundled registry entries. */
export function knownItemIds() {
  if (catalogIds) return catalogIds;
  const ids = new Set(getEffectiveCatalog().map((item) => item.id));
  const reg = loadBundledRegistry();
  for (const list of Object.values(reg || {})) {
    if (Array.isArray(list)) for (const entry of list) if (entry?.id) ids.add(entry.id);
  }
  catalogIds = ids;
  return ids;
}

/** Ids `hm update <kind>:<id>` accepts for one kind: the registry id and the id without its kind prefix. */
function updateKindIds(kind) {
  const reg = loadBundledRegistry() || {};
  const ids = new Set();
  const addAll = (list, prefix) => {
    for (const e of Array.isArray(list) ? list : []) {
      if (!e?.id) continue;
      ids.add(e.id);
      if (e.id.startsWith(prefix)) ids.add(e.id.slice(prefix.length));
      if (e.desktopId) ids.add(e.desktopId);
    }
  };
  if (kind === 'harness') for (const h of getEffectiveCatalog()) ids.add(h.id);
  if (kind === 'utility' || kind === 'util') addAll(reg.utilities, 'util-');
  if (kind === 'lsp') addAll(reg.lsps, 'lsp-');
  if (kind === 'app' || kind === 'desktop') addAll(reg.apps, 'app-');
  return ids;
}

/** Commands whose first operand is a catalog `<id>` rather than a subaction. */
export const ID_OPERAND_COMMANDS = new Set([
  'update', 'repair', 'refresh', 'doctor', 'dedupe', 'changelog', 'launch', 'sessions', 'usage', 'install',
]);

const ALL_FLAGS = new Set([...GLOBAL_FLAGS, ...ROOT_ALLOWED_FLAGS, ...COMMAND_SPECS.flatMap((s) => s.allowedFlags)]);

function usageError(code, message) {
  return Object.assign(new Error(message), { code, exitCode: 2 });
}

function checkOperand(spec, operand, flags = new Set(), allPositionals = []) {
  if (!operand || !spec) return;
  if (spec.name === 'doctor' && flags.has('--fix')) {
    if (!Object.hasOwn(DOCTOR_KIND_META, operand) && operand !== 'hm-shadowed') {
      throw usageError('UNKNOWN_FIX_KIND', `\`hm doctor --fix\`: "${operand}" is not a Doctor fix kind`);
    }
    return;
  }
  if (spec.name === 'doctor' && operand === 'fix') {
    const fixKind = allPositionals[1];
    if (fixKind && !Object.hasOwn(DOCTOR_KIND_META, fixKind) && fixKind !== 'hm-shadowed') {
      throw usageError('UNKNOWN_FIX_KIND', `\`hm doctor fix\`: "${fixKind}" is not a Doctor fix kind`);
    }
    return;
  }
  if (spec.name === 'help') {
    if (!findCommandSpec(operand)) throw createUnknownCommandError(operand);
    return;
  }
  if (spec.subactions?.includes(operand)) return;
  // Local registration is reserved outside the catalog, only for this command.
  if (spec.name === 'install' && operand === 'mcp-hm') return;
  if (ID_OPERAND_COMMANDS.has(spec.name)) {
    // `hm update <kind>:<id>` (#632): the kind prefix names a utility, language server, or app.
    const kindMatch = spec.name === 'update' ? operand.match(/^(harness|utility|util|lsp|app|desktop):(.+)$/) : null;
    if (kindMatch) {
      if (!updateKindIds(kindMatch[1]).has(kindMatch[2])) {
        throw usageError('UNKNOWN_ID', `\`hm update\`: "${kindMatch[2]}" is not a ${kindMatch[1]} id`);
      }
      return;
    }
    if (!knownItemIds().has(operand)) throw usageError('UNKNOWN_ID', `\`hm ${spec.name}\`: "${operand}" is not a catalog id`);
    return;
  }
  if (spec.subactions) {
    throw usageError('UNKNOWN_SUBCOMMAND', `\`hm ${spec.name}\`: unknown subcommand "${operand}" (expected ${spec.subactions.join('|')})`);
  }
}

const CATEGORY_SLUGS = new Set(ALL_SUB_CATEGORIES.map((c) => c.slug));

/**
 * Check literal values of enum-valued flags (`--action`, `--format`, `--category`, `--on-drift`, ...).
 * Placeholders such as `<type>` are skipped. The parser itself leaves most of these to the handlers.
 */
function checkEnumValues(args, commandName) {
  for (let i = 0; i < args.length; i++) {
    const [flag, inline] = args[i].includes('=') ? args[i].split(/=(.*)/s, 2) : [args[i], undefined];
    const meta = VALUE_FLAG_MAP.get(flag);
    if (!meta || meta.kind !== 'enum' || meta.booleanOnCommands?.includes(commandName)) continue;
    const value = inline ?? args[i + 1];
    if (value === undefined || /[<[|]/.test(value)) continue;
    if (meta.signedNumber && /^-?\d+[a-z]*$/i.test(value)) continue;
    const allowed = (commandName && meta.valuesByCommand?.[commandName]) ?? meta.values ?? (meta.enumKind === 'category' ? CATEGORY_SLUGS : null);
    if (allowed && !allowed.includes?.(value) && !allowed.has?.(value)) {
      throw usageError('INVALID_VALUE', `Invalid value "${value}" for ${flag}.`);
    }
  }
}

/** Validate a synopsis: the command, a literal subcommand and every literal flag it names. */
function validateTemplate(args) {
  const words = [];
  for (const a of args) {
    if (/^[a-z][\w.-]*$/.test(a)) words.push(a);
    else break;
  }
  const spec = words[0] ? findCommandSpec(words[0]) : null;
  if (words[0] && !spec) throw createUnknownCommandError(words[0]);
  if (words[1]) checkOperand(spec, words[1]);
  const placeholderCmd = !words[0] && (args[0] || '').startsWith('<');
  const allowed = spec ? new Set([...GLOBAL_FLAGS, ...spec.allowedFlags]) : placeholderCmd ? ALL_FLAGS : ROOT_ALLOWED_FLAGS;
  for (const m of args.join(' ').matchAll(/(?:^|[\s[|(])(--?[A-Za-z][\w-]*)/g)) {
    if (!allowed.has(m[1])) {
      throw usageError('UNKNOWN_OPTION', `Unknown or unsupported option "${m[1]}"${spec ? ` for \`hm ${spec.name}\`` : ''}.`);
    }
  }
  checkEnumValues(args, spec?.name);
  return { spec, template: true };
}

/**
 * Run a documented `hm` command line through the real parser and validators without executing it.
 * Throws the CLI's own `CliError` (exit 2) for any unknown command/option, bad value, conflict or stray operand.
 *
 * @param {string} command e.g. `hm doctor --fix --dry-run`
 * @returns {{ spec: object | null, template: boolean, parsed?: object }}
 */
export function validateHmCommand(command) {
  const args = tokenize(command).slice(1);
  if (isTemplate(command)) return validateTemplate(args);
  const parsed = parseCliArgs(args);
  parsed.cmd = resolveRootUpdateAlias(parsed.cmd, parsed.flags);
  const startupError = validateStartupOptions(parsed);
  if (startupError) throw startupError;
  if (!parsed.cmd) {
    validateFlagsForSpec(null, parsed.flags);
    checkEnumValues(args, '');
    return { spec: null, template: false, parsed };
  }
  const spec = findCommandSpec(parsed.cmd);
  if (!spec) throw createUnknownCommandError(parsed.cmd);
  assertVersionFlagIsRootOnly(parsed.cmd, parsed.flags);
  validateInvocation(spec, parsed.flags, parsed.positional, parsed.cliScope, parsed.cliFormat);
  validateFlagsForSpec(spec, parsed.flags, parsed.positional);
  checkOperand(spec, parsed.positional[0], parsed.flags, parsed.positional);
  checkEnumValues(args, spec.name);
  return { spec, template: false, parsed };
}

/** Read-only commands: run live in the sandbox unless an unsafe flag or a write subaction is present. */
const READ_ONLY_COMMANDS = new Set([
  'status', 'check', 'doctor', 'log', 'usage', 'sessions', 'lsp', 'skills', 'hooks', 'mcp', 'rules', 'desktop',
  'ps', 'completion', 'discover', 'changelog', 'ecosystem', 'registry', 'backup', 'dotfiles', 'workspace',
  'config', 'bug-report', 'errors', 'help', 'version', 'shell', 'statusline', 'sbom', 'telemetry', 'fleet',
]);

/** Subactions of read-only commands that only read. Any other subaction is a write. */
const READ_ONLY_SUBACTIONS = new Map([
  ['registry', new Set(['status'])],
  ['backup', new Set(['list'])],
  ['dotfiles', new Set(['status'])],
  ['workspace', new Set(['list'])],
  ['mcp', new Set()],
  ['rules', new Set()],
  ['skills', new Set()],
  ['log', new Set()],
  ['errors', new Set(['list'])],
  ['statusline', new Set(['render'])],
  ['telemetry', new Set(['status', 'preview'])],
  ['fleet', new Set(['list'])],
]);

/** Commands that support `--dry-run` as a true preview; with it they run live in the sandbox. */
const DRY_RUN_COMMANDS = new Set([
  'doctor', 'repair', 'dedupe', 'clean', 'install', 'mcp', 'rules', 'skills', 'dotfiles', 'workspace', 'launch', 'backup', 'undo',
  'errors', 'statusline', 'setup', 'clone',
]);

/**
 * Why a documented command is NOT executed live. The flag reasons win over the command reasons.
 * Every concrete command must be live, an expected usage error, or match one of these.
 */
export const STATIC_ONLY_FLAG_REASONS = Object.freeze({
  '--fix': 'mutates harness config (Doctor fixers)',
  '--fix-path': 'mutates the user PATH',
  '--yes': 'confirms a mutation non-interactively',
  '-y': 'confirms a mutation non-interactively',
  '--apply': 'applies a self-update',
  '--apply-recommended': 'applies recommended settings to config.json',
  '--reset': 'clears saved settings-advisor decisions',
  '--open': 'opens a browser',
  '--gh': 'submits a GitHub issue via gh',
  '--upload': 'submits GitHub issues from an imported bundle via gh',
  '--merge': 'merges imported bundle errors into the local error journal',
  '--live': 'spawns MCP servers and auth probes',
  '--clear': 'clears the activity log',
  '--purge': 'deletes hm state',
  '--allow-write': 'starts a writable MCP server',
  '--update': 'refreshes the Discover registry over the network',
  '--wsl': 'starts or scans WSL distros on the host',
  '--scan': 'starts or scans WSL distros on the host',
  '--remote-control': 'starts a long-running remote-control server',
  '--remote-lan': 'starts a LAN-exposed remote-control server',
  '-U': 'self-updates hm',
});

export const STATIC_ONLY_COMMAND_REASONS = Object.freeze({
  '': 'bare `hm` opens the interactive TUI',
  install: 'installs packages over the network',
  uninstall: 'removes packages, skills and harness MCP entries',
  update: 'updates packages over the network',
  'update-node': 'upgrades the active Node.js runtime over the network',
  repair: 'reinstalls harnesses over the network',
  dedupe: 'removes duplicate installs',
  clean: 'deletes cache and broken install directories',
  launch: 'opens a harness in a new terminal or window',
  statusline: 'writes harness statusline settings',
  remote: 'drives a live PTY session or remote server',
  fleet: 'modifies fleet host registry or connects to remote targets',
  'mcp-server': 'long-running stdio MCP server',
  wsl: 'stops or scans WSL distros on the host',
  refresh: 'refreshes inventory and versions over the network',
  backup: 'creates, restores or prunes snapshots',
  undo: 'restores the latest pre-op backup snapshot',
  dotfiles: 'links or exports dotfiles',
  workspace: 'opens a multi-pane workspace',
  mcp: 'writes MCP configs into harnesses',
  rules: 'writes rule files into harnesses',
  skills: 'replaces drifted skill copies',
  config: 'changes hm config',
  registry: 'replaces the Discover registry cache over the network',
  errors: 'files GitHub issues or changes the local error journal',
  telemetry: 'disables telemetry in config.json',
  'troubleshoot-report': 'enqueues events into an active troubleshooting session outbox (requires active session and stdin payload)',
  repro: 'captures or replays repro bundles on disk',
  clone: 'installs tools and restores Gold Setup bundles on disk',
});

/**
 * Decide whether a validated, concrete documented `hm` command runs live in the sandbox.
 *
 * Relative paths are safe: the sandbox runs every command with its own temp `cwd` and `HOME`.
 *
 * @param {{ spec: object | null, parsed: { rawArgs: string[], flags: Set<string>, positional: string[] } }} v
 * @returns {{ live: boolean, reason: string | null }}
 */
export function classifyHmCommand({ spec, parsed }) {
  const { flags, positional } = parsed;
  const name = spec?.name ?? '';
  if (flags.has('--help') || flags.has('-h') || name === 'help' || name === 'version') return { live: true, reason: null };
  if (!spec && [...flags].some((f) => f === '--version' || f === '-V')) return { live: true, reason: null };
  const dryRun = flags.has('--dry-run') || flags.has('-n');
  for (const flag of flags) {
    const reason = STATIC_ONLY_FLAG_REASONS[flag];
    if (
      reason &&
      !(dryRun && (flag === '--fix' || flag === '--fix-path' || flag === '--apply-recommended' || flag === '--reset'))
    ) {
      return { live: false, reason: `${flag}: ${reason}` };
    }
  }
  const hostPath = parsed.rawArgs.find((a) => path.isAbsolute(a) || /^[A-Za-z]:[\\/]/.test(a) || a.split(/[\\/]/).includes('..'));
  if (hostPath) return { live: false, reason: `${hostPath}: names a path outside the sandbox` };
  if ((name === 'doctor' || name === 'errors') && positional[0] === 'import') {
    return { live: false, reason: `hm ${name} import: requires an exported offline bundle file` };
  }
  if (name === 'doctor' && positional[0] === 'fix' && !dryRun) {
    return { live: false, reason: 'hm doctor fix: mutates harness config (Doctor fixers)' };
  }
  if (name === 'log' && positional[0] === 'clear') {
    return { live: false, reason: 'hm log clear: clears the activity log' };
  }
  if (dryRun && DRY_RUN_COMMANDS.has(name)) return { live: true, reason: null };
  if (name === 'setup' && String(positional[0] || '').toLowerCase() === 'export') {
    if (dryRun) return { live: true, reason: null };
    return { live: false, reason: 'hm setup export: writes a Gold Setup bundle on disk' };
  }
  if (name === 'setup' && !flags.has('--apply-recommended') && !flags.has('--reset')) return { live: true, reason: null };
  // The documentation sandbox forces offline mode, so sync can only read the local pack.
  if (name === 'data' && ['status', 'sync'].includes(positional[0])) return { live: true, reason: null };
  if (name === 'refresh' && flags.has('--local') && positional.length === 0) return { live: true, reason: null };
  if (READ_ONLY_COMMANDS.has(name)) {
    const sub = positional[0];
    const readSubs = READ_ONLY_SUBACTIONS.get(name);
    const isWrite =
      (readSubs && sub !== undefined && !readSubs.has(sub)) ||
      (name === 'config' && !isConfigRead(positional));
    if (!isWrite) return { live: true, reason: null };
  }
  const reason = STATIC_ONLY_COMMAND_REASONS[name];
  return { live: false, reason: reason ? `hm ${name || ''}: ${reason}`.replace('hm : ', 'hm: ') : null };
}

/** `hm config`, `hm config theme list` and `hm config <key>` only read (`hm config view <mode>` saves the mode). */
function isConfigRead(positional) {
  if (positional.length === 0) return true;
  if (positional[0] === 'theme' && positional[1] === 'list') return true;
  return positional.length === 1 && !['reset', 'purge', 'ignore', 'pin'].includes(positional[0]);
}
