#!/usr/bin/env node
// Opt-in real-world mutating E2E test suite for live test systems (#374)
// Zero runtime dependencies; Node >=20.0 ESM; shell: false everywhere.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { loadConfigReadOnly } from '../src/config.js';
import { isRemoteOrWslUncPath } from '../src/ecosystem/shared.js';
import { lstatSafe, writeFileAtomic } from '../src/fs-safe.js';
import { IS_WIN, getLegacyCacheDir, getLegacyConfigDir, resolveAuthoritativeWindowsSystemRoot } from '../src/platform.js';
import { redactSensitiveOutput } from '../src/redaction.js';
import { callRemote, readTokenFromFile, resolveRemoteTarget } from '../src/remote/client.js';
import { listBackupSnapshots } from '../src/backup.js';
import {
  buildSafeCmdBatchArgs,
  killProcessTree,
  resolveWindowsCmdExe,
  resolveWindowsCommand,
  resolveWindowsNpmNodeShim,
  resolveWindowsPowerShellExe,
} from '../src/updater.js';
import { resolveSafeGhExecutable } from '../src/tui/bug-report.js';
import { extractSemver } from '../src/utilities.js';
import { compareSemver } from '../src/versions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const DEFAULT_HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');

export const EXIT_OK = 0;
export const EXIT_FAIL = 1;
export const EXIT_USAGE = 2;

export const HM_GITHUB_REPO = 'littledog-inds/harness-mgr';
export const SAFE_DISTRO_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
export const SAFE_HARNESS_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/i;
const VALID_TARGET_NAMES = new Set(['local', 'wsl', 'sandbox']);

const MAX_CAPTURE_BYTES = 4 * 1024 * 1024;
const DEFAULT_CMD_TIMEOUT_MS = 60_000;
const DEFAULT_UPDATE_TIMEOUT_MS = 180_000;
const DEFAULT_PROBE_TIMEOUT_MS = 10_000;
const MIN_TIMEOUT_MS = 1_000;
const MAX_TIMEOUT_MS = 600_000;

export const SILENT_ADVISORY_PATTERNS = Object.freeze([
  Object.freeze({
    id: 'npm-install-scripts',
    label: 'npm lifecycle install-scripts warning',
    re: /npm\s+warn\s+install-scripts|ignore-scripts|lifecycle\s+scripts?\s+(?:are|have\s+been)\s+disabled/i,
  }),
  Object.freeze({
    id: 'eexist',
    label: 'EEXIST filesystem/symlink collision',
    re: /\bEEXIST\b/,
  }),
  Object.freeze({
    id: 'shadowed-path',
    label: 'Shadowed binary / PATH precedence warning',
    re: /\bshadowed\b|takes\s+precedence\s+over|PATH\s+order|another\s+copy\s+of/i,
  }),
  Object.freeze({
    id: 'permission-or-lock',
    label: 'Permission or file lock warning (EACCES/EPERM/EBUSY/ENOTEMPTY)',
    re: /\b(?:EACCES|EPERM|EBUSY|ENOTEMPTY)\b|permission\s+denied/i,
  }),
]);

export function formatHelp() {
  return [
    'Usage:',
    '  node scripts/live-mutate-e2e.mjs <--live-mutate|--dry-run> [target] [options]',
    '',
    'Safety Gate (required):',
    '  --live-mutate              Explicit opt-in to perform real-world mutations on dedicated test systems',
    '  --dry-run, -n              Read-only / preview mode (zero mutations; safe on any host)',
    '',
    'Target Modes (choose at most one; default: --local):',
    '  --local                    Run against current OS hm CLI (default)',
    '  --wsl                      Run real hm commands inside WSL login shell (`bash -lc`)',
    '  --distro <name>            WSL distribution name (requires --wsl; validated strictly)',
    '  --url <http(s)://...>      Attach to live LAN `hm remote` session via HM_REMOTE_TOKEN',
    '  --sandbox                  Isolated temp fixture (HOME/HM_CONFIG_DIR/HM_BACKUP_DIR overridden).',
    '                             The suite itself runs only fixture executables. The hm discovery scan is',
    '                             NOT confined: it still reads well-known host directories (for example',
    '                             /usr/local/bin) and can run `<harness> --version` there, as `hm status` does.',
    '  --target <local|wsl|sandbox> Alias for selecting target mode',
    '',
    'Update Flow Controls:',
    '  --update-target <id>       Specific installed harness ID to update in Flow 5',
    '  --allow-updates            Explicitly enable Flow 5 harness updates (default when --live-mutate)',
    '  --skip-updates             Skip Flow 5 harness updates',
    '',
    'Output & Bug-Filing Options:',
    '  --out <dir>                Write redacted report bundle (report.json, summary.md, bug-drafts.json)',
    '  --json                     Print redacted JSON report to stdout',
    '  --file-bugs                Deduplicate against open GitHub issues and file (or plan in --dry-run)',
    '  --hm-bin <path>            Override local/sandbox bin/hm.js path (Flow 4 fixes are skipped: external-bin-inprocess-skip)',
    '  --use-path-hm              Invoke `hm` from PATH instead of repo bin/hm.js (local mode)',
    '  --token-file <path>        Bearer token file for --url mode (alternative to HM_REMOTE_TOKEN)',
    '  --ca <path>                Custom CA certificate PEM for HTTPS --url endpoints',
    '  --sandbox-dir <dir>        Custom sandbox root directory (requires --sandbox)',
    '  --keep-sandbox             Keep auto-created sandbox temp directory after run',
    '  --timeout <ms>             Per-command timeout in milliseconds (1000..600000)',
    '  -h, --help                 Show this help message',
  ].join('\n');
}

function consumeOptionValue(argv, index, flagName) {
  const next = argv[index + 1];
  if (next === undefined || !String(next).trim() || String(next).startsWith('-')) {
    throw new Error(`Option \`${flagName}\` requires a non-flag value.`);
  }
  return { value: String(next), nextIndex: index + 1 };
}

function consumeInlineOptionValue(arg, prefix, flagName) {
  const val = arg.slice(prefix.length);
  if (!val.trim() || val.startsWith('-')) {
    throw new Error(`Option \`${flagName}\` requires a non-flag value.`);
  }
  return val;
}

export function validateDistroName(name) {
  if (typeof name !== 'string' || !SAFE_DISTRO_RE.test(name)) {
    throw new Error(
      `Invalid WSL distro name "${String(name ?? '')}". Expected 1-64 alphanumeric, dot, underscore, or hyphen characters.`
    );
  }
  return name;
}

export function validateRemoteUrl(rawUrl) {
  let parsed;
  try {
    parsed = new URL(String(rawUrl || '').trim());
  } catch {
    // The raw value is never echoed: it can carry userinfo or query credentials
    throw new Error('Invalid `--url` value (not shown: it can contain credentials). Expected http://<host>:<port> or https://<host>:<port>.');
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`Unsupported \`--url\` protocol "${parsed.protocol}". Use http:// or https://.`);
  }
  if (parsed.username || parsed.password) {
    throw new Error('Option `--url` must not embed credentials; pass HM_REMOTE_TOKEN or --token-file instead.');
  }
  return parsed.toString().replace(/\/+$/, '');
}

export function parseCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    help: false,
    liveMutate: false,
    dryRun: false,
    target: null,
    distro: null,
    url: null,
    tokenFile: null,
    caFile: null,
    updateTarget: null,
    allowUpdates: false,
    skipUpdates: false,
    outDir: null,
    json: false,
    fileBugs: false,
    hmBin: DEFAULT_HM_BIN,
    usePathHm: false,
    sandboxDir: null,
    keepSandbox: false,
    timeoutMs: DEFAULT_CMD_TIMEOUT_MS,
  };

  const setTarget = (nextTarget, flagLabel) => {
    if (opts.target !== null && opts.target !== nextTarget) {
      throw new Error(`Conflicting target options: cannot combine \`${flagLabel}\` with target "${opts.target}".`);
    }
    opts.target = nextTarget;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '--live-mutate') {
      opts.liveMutate = true;
    } else if (arg === '--dry-run' || arg === '-n') {
      opts.dryRun = true;
    } else if (arg === '--local') {
      setTarget('local', '--local');
    } else if (arg === '--wsl') {
      setTarget('wsl', '--wsl');
    } else if (arg === '--sandbox') {
      setTarget('sandbox', '--sandbox');
    } else if (arg === '--allow-updates') {
      opts.allowUpdates = true;
    } else if (arg === '--skip-updates') {
      opts.skipUpdates = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--file-bugs') {
      opts.fileBugs = true;
    } else if (arg === '--use-path-hm') {
      opts.usePathHm = true;
    } else if (arg === '--keep-sandbox') {
      opts.keepSandbox = true;
    } else if (arg === '--target') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--target');
      i = nextIndex;
      const norm = value.trim().toLowerCase();
      if (!VALID_TARGET_NAMES.has(norm)) {
        throw new Error(`Invalid \`--target\` value "${value}". Expected one of: local, wsl, sandbox (or use --url <http://...>).`);
      }
      setTarget(norm, `--target ${norm}`);
    } else if (arg.startsWith('--target=')) {
      const val = consumeInlineOptionValue(arg, '--target=', '--target').trim().toLowerCase();
      if (!VALID_TARGET_NAMES.has(val)) {
        throw new Error(`Invalid \`--target\` value "${val}". Expected one of: local, wsl, sandbox (or use --url <http://...>).`);
      }
      setTarget(val, `--target=${val}`);
    } else if (arg === '--distro') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--distro');
      i = nextIndex;
      opts.distro = validateDistroName(value.trim());
    } else if (arg.startsWith('--distro=')) {
      const val = consumeInlineOptionValue(arg, '--distro=', '--distro').trim();
      opts.distro = validateDistroName(val);
    } else if (arg === '--url') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--url');
      i = nextIndex;
      setTarget('url', '--url');
      opts.url = validateRemoteUrl(value);
    } else if (arg.startsWith('--url=')) {
      const val = consumeInlineOptionValue(arg, '--url=', '--url');
      setTarget('url', '--url');
      opts.url = validateRemoteUrl(val);
    } else if (arg === '--out') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--out');
      i = nextIndex;
      opts.outDir = value.trim();
    } else if (arg.startsWith('--out=')) {
      opts.outDir = consumeInlineOptionValue(arg, '--out=', '--out').trim();
    } else if (arg === '--update-target') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--update-target');
      i = nextIndex;
      const id = value.trim().toLowerCase();
      if (!SAFE_HARNESS_ID_RE.test(id)) {
        throw new Error(`Invalid \`--update-target\` harness ID "${value}".`);
      }
      opts.updateTarget = id;
    } else if (arg.startsWith('--update-target=')) {
      const val = consumeInlineOptionValue(arg, '--update-target=', '--update-target').trim().toLowerCase();
      if (!SAFE_HARNESS_ID_RE.test(val)) {
        throw new Error(`Invalid \`--update-target\` harness ID "${val}".`);
      }
      opts.updateTarget = val;
    } else if (arg === '--hm-bin') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--hm-bin');
      i = nextIndex;
      opts.hmBin = path.resolve(value.trim());
      opts.hmBinExplicit = true;
    } else if (arg.startsWith('--hm-bin=')) {
      const val = consumeInlineOptionValue(arg, '--hm-bin=', '--hm-bin').trim();
      opts.hmBin = path.resolve(val);
      opts.hmBinExplicit = true;
    } else if (arg === '--token-file') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--token-file');
      i = nextIndex;
      opts.tokenFile = path.resolve(value.trim());
    } else if (arg.startsWith('--token-file=')) {
      const val = consumeInlineOptionValue(arg, '--token-file=', '--token-file').trim();
      opts.tokenFile = path.resolve(val);
    } else if (arg === '--ca') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--ca');
      i = nextIndex;
      opts.caFile = path.resolve(value.trim());
    } else if (arg.startsWith('--ca=')) {
      const val = consumeInlineOptionValue(arg, '--ca=', '--ca').trim();
      opts.caFile = path.resolve(val);
    } else if (arg === '--sandbox-dir') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--sandbox-dir');
      i = nextIndex;
      opts.sandboxDir = path.resolve(value.trim());
    } else if (arg.startsWith('--sandbox-dir=')) {
      const val = consumeInlineOptionValue(arg, '--sandbox-dir=', '--sandbox-dir').trim();
      opts.sandboxDir = path.resolve(val);
    } else if (arg === '--timeout') {
      const { value, nextIndex } = consumeOptionValue(argv, i, '--timeout');
      i = nextIndex;
      const ms = Number(value.trim());
      if (!Number.isInteger(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
        throw new Error(`Invalid \`--timeout\` value "${value}". Expected integer milliseconds (${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}).`);
      }
      opts.timeoutMs = ms;
    opts.timeoutExplicit = true;
    } else if (arg.startsWith('--timeout=')) {
      const val = consumeInlineOptionValue(arg, '--timeout=', '--timeout').trim();
      const ms = Number(val);
      if (!Number.isInteger(ms) || ms < MIN_TIMEOUT_MS || ms > MAX_TIMEOUT_MS) {
        throw new Error(`Invalid \`--timeout\` value "${val}". Expected integer milliseconds (${MIN_TIMEOUT_MS}..${MAX_TIMEOUT_MS}).`);
      }
      opts.timeoutMs = ms;
    opts.timeoutExplicit = true;
    } else {
      throw new Error(`Unknown option: ${arg}`);
    }
  }

  if (opts.help) {
    return opts;
  }

  if (opts.target === null) {
    opts.target = 'local';
  }
  if (opts.distro && opts.target !== 'wsl') {
    throw new Error('Option `--distro` requires `--wsl` (or `--target wsl`).');
  }
  if ((opts.tokenFile || opts.caFile) && opts.target !== 'url') {
    throw new Error('Options `--token-file` and `--ca` require `--url <http(s)://...>`.');
  }
  if ((opts.sandboxDir || opts.keepSandbox) && opts.target !== 'sandbox') {
    throw new Error('Options `--sandbox-dir` and `--keep-sandbox` require `--sandbox`.');
  }
  if (opts.skipUpdates && (opts.updateTarget || opts.allowUpdates)) {
    throw new Error('Conflicting options: `--skip-updates` cannot be combined with `--update-target` or `--allow-updates`.');
  }
  if (opts.hmBinExplicit && opts.usePathHm) {
    throw new Error('Conflicting options: `--hm-bin` and `--use-path-hm` select different hm binaries; pass only one.');
  }
  if (opts.liveMutate && opts.dryRun) {
    throw new Error('Conflicting options: `--live-mutate` and `--dry-run` cannot be combined; `--dry-run` guarantees zero mutations.');
  }

  return opts;
}

export function checkSafetyGate(opts) {
  if (opts.help) return { ok: true };
  if (!opts.liveMutate && !opts.dryRun) {
    return {
      ok: false,
      exitCode: EXIT_USAGE,
      message:
        'Refused: real-world mutations require explicit `--live-mutate` (intended for dedicated test systems only). Pass `--dry-run` for a zero-mutation preview, or `--sandbox --live-mutate` to test safely in an isolated temporary fixture.',
    };
  }
  return { ok: true };
}

function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Redact personal home paths across all OSes, HM_REMOTE_TOKEN, Authorization headers,
 * API keys, and any explicit runtime secrets.
 */
export function redactText(raw, extraSecrets = []) {
  if (raw === null || raw === undefined) return '';
  let out = redactSensitiveOutput(String(raw));

  // Scrub explicit runtime secret values first (e.g. HM_REMOTE_TOKEN value)
  if (Array.isArray(extraSecrets)) {
    for (const secret of extraSecrets) {
      if (typeof secret === 'string' && secret.trim().length >= 6) {
        out = out.replace(new RegExp(escapeRegExp(secret.trim()), 'g'), '[REDACTED]');
      }
    }
  }

  // Scrub cross-OS personal home directory paths even when testing remote machines (macOS/WSL/Windows)
  out = out
    // Windows profile names may contain spaces; when a path separator follows, redact the full segment.
    // These run BEFORE the POSIX `/Users/` rule, which would otherwise stop at the first space.
    .replace(/([A-Za-z]):\\Users\\[^\\/:*?"<>|\r\n]+(?=[\\/])/gi, '$1:\\Users\\<user>')
    .replace(/([A-Za-z]):\/Users\/[^\\/:*?"<>|\r\n]+(?=[\\/])/gi, '$1:/Users/<user>')
    // POSIX account directories may contain spaces too: redact the whole component before a separator
    .replace(/\/(Users|home)\/[^/\s"'`<>|;,)\]]+(?: [^/\s"'`<>|;,)\]]+){1,3}(?=\/)/g, '/$1/<user>')
    .replace(/\/Users\/[^/\s"'`<>|;,)\]]+/g, '/Users/<user>')
    .replace(/\/home\/[^/\s"'`<>|;,)\]]+/g, '/home/<user>')
    .replace(/([A-Za-z]):\\Users\\[^\\/\s"'`<>|;,)\]]+/gi, '$1:\\Users\\<user>')
    .replace(/([A-Za-z]):\/Users\/[^\\/\s"'`<>|;,)\]]+/gi, '$1:/Users/<user>')
    .replace(/(HM_REMOTE_TOKEN\s*[=:]\s*)(?:"[^"]*"|'[^']*'|[^\s"',;}{)\]]+)/gi, '$1[REDACTED]')
    .replace(/(Authorization\s*:\s*Bearer\s+)[^\s"',;}{)\]]+/gi, '$1[REDACTED]');

  return out;
}

export function redactDeep(value, extraSecrets = [], seen = new WeakSet()) {
  if (typeof value === 'string') {
    return redactText(value, extraSecrets);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (seen.has(value)) {
    return '[Circular]';
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => redactDeep(item, extraSecrets, seen));
    }
    /** @type {Record<string, any>} */
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      if (/(?:token|secret|password|passwd|apikey|api_key|authorization)$/i.test(k) && typeof v === 'string') {
        out[k] = '[REDACTED]';
      } else {
        out[k] = redactDeep(v, extraSecrets, seen);
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

export function quotePosixSingle(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

/**
 * Resolve the trusted system `wsl.exe` by absolute path (`<SystemRoot>\\System32`, then `Sysnative`).
 * The root comes ONLY from the authoritative NT kernel `\\SystemRoot` link: `SystemRoot`/`WINDIR`
 * environment values are never trusted and there is no `C:\\Windows` fallback. Returns null when
 * the root or the executable is unavailable; bare `wsl.exe` is never spawned.
 */
export function resolveTrustedWslExe(opts = {}) {
  const fsOps = opts.fs || fs;
  const resolveRoot = opts.resolveSystemRoot || resolveAuthoritativeWindowsSystemRoot;
  const sysRoot = String(resolveRoot(opts.fs ? { fs: opts.fs } : {}) || '').trim();
  if (!sysRoot || !path.win32.isAbsolute(sysRoot) || /[\0\r\n]/.test(sysRoot)) return null;
  for (const sub of ['System32', 'Sysnative']) {
    const cand = path.win32.join(sysRoot, sub, 'wsl.exe');
    try {
      if (fsOps.statSync(cand).isFile()) return cand;
    } catch {}
  }
  return null;
}

export function buildWslCommandArgs(distro, cliArgs, hmCmd = 'hm', opts = {}) {
  if (distro) {
    validateDistroName(distro);
  }
  const safeCmd = String(hmCmd || 'hm').trim();
  if (!safeCmd || /[\0\r\n]/.test(safeCmd)) {
    throw new Error('Invalid WSL command executable.');
  }
  const tokens = [safeCmd, ...(Array.isArray(cliArgs) ? cliArgs : []).map((a) => String(a))];
  const posixLine = tokens.map(quotePosixSingle).join(' ');
  const args = [];
  if (distro) {
    args.push('-d', distro);
  }
  args.push('--', 'bash', '-lc', posixLine);
  const isWin = opts.isWin ?? (typeof opts.platform === 'string' ? opts.platform === 'win32' : IS_WIN);
  if (!isWin) return { command: 'wsl', args };
  const wslExe = (opts.wslResolver || opts.resolveWslExe || resolveTrustedWslExe)();
  if (!wslExe || !path.win32.isAbsolute(wslExe)) {
    throw new Error('Trusted wsl.exe not found in System32; refusing to run WSL commands.');
  }
  return { command: wslExe, args };
}

const OS_TEMP_ALIASES = Object.freeze({ '/var': '/private/var', '/tmp': '/private/tmp' });

function isAllowedOsTempAlias(p, fsOps = fs) {
  const expected = OS_TEMP_ALIASES[p];
  if (!expected) return false;
  try {
    return fsOps.realpathSync.native(p) === expected;
  } catch {
    return false;
  }
}

/**
 * Resolve the physical path of `p`, following the deepest existing ancestor and appending the
 * not-yet-existing tail lexically.
 */
function physicalPath(p) {
  let cur = path.resolve(p);
  const tail = [];
  while (true) {
    try {
      return path.join(fs.realpathSync.native(cur), ...tail);
    } catch {}
    const parent = path.dirname(cur);
    if (parent === cur) return path.join(cur, ...tail);
    tail.unshift(path.basename(cur));
    cur = parent;
  }
}

/**
 * True only when the PHYSICAL location of `candidate` is `root` or strictly inside it.
 */
export function isPathInsideSandbox(candidate, root) {
  if (typeof candidate !== 'string' || !candidate.trim() || typeof root !== 'string' || !root.trim()) return false;
  // Fold case on win32 only: macOS and Linux volumes can be case-sensitive, so a case-variant
  // sibling is a different directory there. `physicalPath` already returns the on-disk case.
  const fold = (v) => (IS_WIN ? v.toLowerCase() : v);
  const cand = fold(physicalPath(candidate));
  const base = fold(physicalPath(root));
  return cand === base || cand.startsWith(base.endsWith(path.sep) ? base : base + path.sep);
}

/**
 * Validate a sandbox fixture child path BEFORE creating it: every existing component between the
 * sandbox root and the child must be a real directory (no symlinks/junctions), and the physical
 * path must stay inside the physical sandbox root.
 */
export function assertSandboxChildPath(root, childPath, { leafIsFile = false } = {}) {
  const rel = path.relative(root, childPath);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`Refusing sandbox fixture path outside the sandbox root: "${childPath}".`);
  }
  const segments = rel.split(path.sep).filter(Boolean);
  let cur = root;
  segments.forEach((seg, idx) => {
    cur = path.join(cur, seg);
    const st = lstatSafe(cur);
    if (!st) return;
    const isLeaf = idx === segments.length - 1;
    if (st.isSymbolicLink()) {
      throw new Error(`Refusing symlinked or junction sandbox fixture path: "${cur}".`);
    }
    if (isLeaf && leafIsFile ? !st.isFile() : !st.isDirectory()) {
      throw new Error(`Refusing sandbox fixture path with unexpected file type: "${cur}".`);
    }
  });
  if (!isPathInsideSandbox(childPath, root)) {
    throw new Error(`Refusing sandbox fixture path that escapes the sandbox root: "${childPath}".`);
  }
  return childPath;
}

const NPM_PREFIX_ENV_RE = /^npm_config_(prefix|global[-_]prefix|local[-_]prefix|globalconfig|userconfig|cache|logs[-_]dir)$/i;
// Host variables that make child processes write outside the fixture or load host code
const HOST_OUTPUT_ENV_RE = /^(NODE_V8_COVERAGE|NODE_OPTIONS|NODE_REDIRECT_WARNINGS|NODE_COMPILE_CACHE|TMPDIR|TEMP|TMP)$/i;
const SHELL_WRAPPER_RE = /^(bash|sh|zsh|dash|fish|cmd|pwsh|powershell|env|sudo|doas)$/;

function commandBaseName(cmd) {
  return path
    .basename(String(cmd || '').replace(/\\/g, '/'))
    .toLowerCase()
    .replace(/\.(exe|cmd|bat|ps1)$/, '');
}

/**
 * Classify where an update command ACTUALLY writes. Only two shapes have a provable destination:
 * an npm global install (the npm prefix from the sandbox environment) and a harness self-update
 * (the directory of the harness executable itself). Everything else is unverifiable.
 */
export function classifyUpdateDestination(harness, env = {}) {
  const action = harness?.updateAction;
  const cmd = typeof action?.cmd === 'string' ? action.cmd.trim() : '';
  if (!cmd) return { kind: 'none', reason: 'harness has no automated update command' };
  const args = (Array.isArray(action.args) ? action.args : []).map((a) => String(a));
  const base = commandBaseName(cmd);
  if (SHELL_WRAPPER_RE.test(base)) {
    return { kind: 'unverifiable', reason: `update command runs through "${base}", so its destination cannot be verified` };
  }
  if (base === 'npm') {
    const isGlobal = args.some((a) => a === '-g' || a === '--global' || a === '--location=global');
    if (!isGlobal || args.includes('-C')) {
      return { kind: 'unverifiable', reason: 'npm update command is not a plain global install' };
    }
    // `--prefix <dir>` / `--prefix=<dir>` outranks the environment prefix: it IS the destination
    const explicitPrefixes = [];
    for (let i = 0; i < args.length; i += 1) {
      if (args[i] === '--prefix') {
        explicitPrefixes.push(i + 1 < args.length ? args[i + 1] : '');
        i += 1;
      } else if (args[i].startsWith('--prefix=')) {
        explicitPrefixes.push(args[i].slice('--prefix='.length));
      }
    }
    if (explicitPrefixes.length > 0) {
      const explicit = explicitPrefixes[0].trim();
      if (explicitPrefixes.length !== 1 || !explicit || explicit.startsWith('-') || !path.isAbsolute(explicit)) {
        return { kind: 'unverifiable', reason: 'npm update command has a missing, repeated, or relative --prefix' };
      }
      return { kind: 'npm-global', destinations: [explicit] };
    }
    const prefixKeys = Object.keys(env || {}).filter((k) => /^npm_config_prefix$/i.test(k));
    const prefix = prefixKeys.length === 1 ? String(env[prefixKeys[0]] || '').trim() : '';
    if (!prefix) return { kind: 'unverifiable', reason: 'npm prefix is not pinned by the sandbox environment' };
    return { kind: 'npm-global', destinations: [prefix] };
  }
  const exe = typeof harness?.activePath === 'string' ? harness.activePath.trim() : '';
  const ownNames = new Set(
    [commandBaseName(exe), ...(Array.isArray(harness?.commands) ? harness.commands.map(commandBaseName) : [])].filter(Boolean)
  );
  const cmdIsOwnExe = path.isAbsolute(cmd) ? exe && path.resolve(cmd) === path.resolve(exe) : ownNames.has(base);
  if (cmdIsOwnExe && exe) return { kind: 'self-update', destinations: [path.dirname(exe)] };
  return { kind: 'unverifiable', reason: `destination of update command "${base}" cannot be verified` };
}

/**
 * Flow 5 sandbox guard: a harness may be updated in `--sandbox` only when its executable, every
 * known install location, AND the destination that the actual update command writes to are all
 * physically inside the sandbox fixture.
 */
export function isHarnessUpdateConfinedToSandbox(harness, sandboxRoot, opts = {}) {
  const exe = typeof harness?.activePath === 'string' ? harness.activePath.trim() : '';
  if (!exe || !path.isAbsolute(exe)) {
    return { ok: false, reason: 'harness executable path is unknown or not absolute' };
  }
  if (!isPathInsideSandbox(exe, sandboxRoot)) {
    return { ok: false, reason: 'harness executable resolves outside the sandbox fixture' };
  }
  const destinations = [harness.packageDir, harness.npmPrefix, harness.brewPrefix, harness.activeDir].filter(
    (d) => typeof d === 'string' && d.trim()
  );
  if (destinations.length === 0) {
    return { ok: false, reason: 'update destination is unknown' };
  }
  for (const dest of destinations) {
    if (!path.isAbsolute(dest) || !isPathInsideSandbox(dest, sandboxRoot)) {
      return { ok: false, reason: 'update destination resolves outside the sandbox fixture' };
    }
  }
  // The install locations above describe the CURRENT install; the command decides where the update lands
  const actual = classifyUpdateDestination(harness, opts.env || {});
  if (actual.kind === 'self-update') {
    // A launcher inside the fixture can delegate to a host installation: its real write
    // destination cannot be proven from the launcher path, so self-updates never run in --sandbox.
    return { ok: false, reason: 'self-update destination cannot be verified from the launcher path' };
  }
  if (actual.kind !== 'npm-global') {
    return { ok: false, reason: actual.reason };
  }
  const actionCwd = harness.updateAction?.cwd;
  for (const dest of [...actual.destinations, ...(typeof actionCwd === 'string' && actionCwd.trim() ? [actionCwd] : [])]) {
    if (!path.isAbsolute(dest) || !isPathInsideSandbox(dest, sandboxRoot)) {
      return { ok: false, reason: `actual update command destination (${actual.kind}) resolves outside the sandbox fixture` };
    }
  }
  return { ok: true, reason: null, destinationKind: actual.kind };
}

/**
 * Flow 5 sandbox binding: build the EXACT update command that was checked, so the update never goes
 * through a second `hm update` discovery pass that could pick a host installation. Only an npm
 * global install into the fixture prefix qualifies; it runs the `npm` beside the running Node, and
 * `PATH` holds only the fixture `bin` directory and that Node directory.
 * Any mismatch refuses before anything starts; there is no host fallback.
 */
/** `npm-cli.js` of the npm that ships beside the running Node, or null. Never a PATH lookup. */
function resolveTrustedNpmCli(nodeDir, fsOps = fs) {
  const candidates = [];
  try {
    const real = fsOps.realpathSync(path.join(nodeDir, 'npm'));
    if (/[\\/]npm-cli\.js$/i.test(real)) candidates.push(real);
  } catch {}
  candidates.push(path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'), path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  for (const c of candidates) {
    try {
      if (fsOps.statSync(c).isFile()) return c;
    } catch {}
  }
  return null;
}

export function buildSandboxUpdateCommand(harness, sandbox, opts = {}) {
  const refuse = (reason) => ({ ok: false, reason });
  if (!sandbox?.root || !sandbox.env || !sandbox.binDir) return refuse('sandbox fixture is unavailable');
  const confinement = isHarnessUpdateConfinedToSandbox(harness, sandbox.root, { env: sandbox.env });
  if (!confinement.ok) return refuse(confinement.reason);
  const fsOps = opts.fs || fs;
  const nodeDir = path.dirname(opts.execPath || process.execPath);
  const action = harness.updateAction;
  // Only an npm global install has a provable destination (the fixture npm prefix).
  // The npm CLI SCRIPT runs with the running Node binary: the `npm` launcher starts with
  // `#!/usr/bin/env node`, which a `node` file in the fixture bin directory could capture.
  const command = opts.execPath || process.execPath;
  const npmCli = resolveTrustedNpmCli(nodeDir, fsOps);
  if (!npmCli) return refuse('the npm CLI script was not found beside the running Node; refusing a host PATH lookup');
  const cwd = typeof action.cwd === 'string' && action.cwd.trim() ? action.cwd.trim() : sandbox.workDir || sandbox.homeDir;
  if (!cwd || !isPathInsideSandbox(cwd, sandbox.root)) return refuse('update working directory resolves outside the sandbox fixture');
  const env = {};
  for (const [k, v] of Object.entries(sandbox.env)) {
    if (k.toLowerCase() !== 'path') env[k] = v;
  }
  // The running Node directory comes FIRST, so a fixture `node` can never replace the interpreter
  env.PATH = [nodeDir, sandbox.binDir].join(path.delimiter);
  // Package lifecycle scripts run arbitrary code that the npm prefix does not confine: never run them
  for (const k of Object.keys(env)) {
    if (/^npm_config_ignore[-_]scripts$/i.test(k)) delete env[k];
  }
  env.npm_config_ignore_scripts = 'true';
  const args = (Array.isArray(action.args) ? action.args : []).map((a) => String(a)).filter((a) => !/^--(no-)?ignore-scripts(=.*)?$/i.test(a));
  args.push('--ignore-scripts');
  args.unshift(npmCli);
  return {
    ok: true,
    reason: null,
    destinationKind: confinement.destinationKind,
    command,
    args,
    cwd,
    env,
  };
}

/**
 * Executable that a `--sandbox` version probe may run, or null. An absolute path must resolve
 * physically inside the fixture. A bare name is looked up ONLY in the fixture bin directory: the
 * sandbox PATH also holds the Node directory (for example /opt/homebrew/bin), where host harnesses live.
 */
export function resolveSandboxProbePath(candidate, sandbox, opts = {}) {
  if (typeof candidate !== 'string' || !candidate.trim() || !sandbox?.root || !sandbox?.binDir) return null;
  const cmd = candidate.trim();
  const isWin = opts.isWin ?? IS_WIN;
  let paths;
  if (path.isAbsolute(cmd)) paths = [cmd];
  else if (/[\\/]/.test(cmd)) return null;
  else paths = (isWin ? ['', '.exe', '.cmd', '.bat', '.ps1'] : ['']).map((ext) => path.join(sandbox.binDir, cmd + ext));
  for (const p of paths) {
    try {
      if (fs.statSync(p).isFile() && isPathInsideSandbox(p, sandbox.root)) return p;
    } catch {}
  }
  return null;
}

/** True when the `hm` under test is not this checkout's `bin/hm.js` (`--hm-bin` or `--use-path-hm`). */
export function isExternalHmBinary(opts = {}) {
  if (opts.target === 'wsl' || opts.target === 'url') return false;
  if (opts.usePathHm && opts.target === 'local') return true;
  return Boolean(opts.hmBin) && path.resolve(opts.hmBin) !== DEFAULT_HM_BIN;
}

/**
 * Exact identity key for a path on the target filesystem. POSIX paths keep their spelling (case and
 * backslashes are significant on Linux and on case-sensitive APFS). Only Windows drive/UNC paths on
 * a win32 target fold case and separators.
 */
export function exactPathKey(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const trimmed = p.trim();
  if (platform === 'win32' && (/^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\'))) {
    return trimmed.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
  }
  return trimmed.length > 1 ? trimmed.replace(/\/+$/, '') : trimmed;
}

/**
 * Check that the safety snapshot manifest captured every EXISTING mutation target: each target path
 * must be a `file` snapshot entry (a `symlink` entry stores only the link, not the content that a
 * write changes) and must not be listed in `snapshot.skipped`. Paths compare by exact identity.
 * A target with no known path counts as uncaptured.
 */
export function verifySnapshotCoverage(snapshot, targets = [], opts = {}) {
  const platform = opts.platform || process.platform;
  const key = (p) => exactPathKey(p, platform);
  const entries = Array.isArray(snapshot?.entries) ? snapshot.entries : [];
  const fileKeys = new Set(entries.filter((e) => e?.kind === 'file').map((e) => key(e?.path)).filter(Boolean));
  const otherKinds = new Map(entries.filter((e) => e?.kind !== 'file').map((e) => [key(e?.path), String(e?.kind || 'unknown')]).filter(([k]) => k));
  const skippedReasons = new Map(
    (Array.isArray(snapshot?.skipped) ? snapshot.skipped : []).map((sk) => [key(sk?.path), String(sk?.reason || 'skipped')]).filter(([k]) => k)
  );
  const uncaptured = [];
  const list = Array.isArray(targets) ? targets : [];
  for (const t of list) {
    const k = key(t?.path);
    const label = t?.label || 'target';
    if (!k) uncaptured.push({ label, path: null, reason: 'target path is unknown' });
    else if (skippedReasons.has(k)) uncaptured.push({ label, path: t.path, reason: `skipped by the snapshot (${skippedReasons.get(k)})` });
    else if (fileKeys.has(k)) continue;
    else if (otherKinds.has(k)) uncaptured.push({ label, path: t.path, reason: `snapshot holds a ${otherKinds.get(k)} entry, not the file content` });
    else uncaptured.push({ label, path: t.path, reason: 'not in the snapshot entries' });
  }
  return { ok: uncaptured.length === 0, checked: list.length, uncaptured };
}

/**
 * Flow 4 binding: apply Doctor fixes IN-PROCESS, only to the plan items that were checked (inside
 * the fixture and/or against the safety snapshot). The plan is rebuilt in-process, only the plans
 * whose kind and target match a checked item are kept, and every kept target is checked again right
 * before it is applied. When one checked item cannot be bound, nothing is applied (`bound: false`).
 * No kind-only CLI rescan runs, so a file outside the checked plan cannot be touched.
 *
 * `root` (sandbox): every target must be strictly inside it. `kinds`: allowed fix kinds.
 */
export async function applyBoundDoctorFixes({ items = [], plannedFixes = [], root = null, kinds = null, cwd, applyOpts = {}, planOpts = {}, signal = null, deps = {} } = {}) {
  const unbound = (reason) => ({ bound: false, reason, data: null });
  const kindOk = (k) => typeof k === 'string' && k && (!kinds || kinds.includes(k));
  const targetOk = (p) =>
    typeof p === 'string' && path.isAbsolute(p) && (!root || (path.resolve(p) !== path.resolve(root) && isPathInsideSandbox(p, root)));
  const idOf = (kind, targetPath) => `${kind}|${exactPathKey(physicalPath(targetPath))}`;
  const checked = new Set();
  for (const p of Array.isArray(plannedFixes) ? plannedFixes : []) {
    if (!kindOk(p?.kind) || !targetOk(p?.targetPath)) return unbound('a checked plan item has no allowed kind or no checkable file target');
    checked.add(idOf(p.kind, p.targetPath));
  }
  if (checked.size === 0) return unbound('no checked plan items');
  // With a root, the planner sees only diagnostic items inside it, so it never reads a host file
  const scopedItems = (Array.isArray(items) ? items : []).filter(
    (item) => item && typeof item === 'object' && (!root || (kindOk(item.kind) && targetOk(item.path)))
  );

  let planFixes = deps.planDoctorFixes;
  let applyFix = deps.applyDoctorFix;
  if (!planFixes || !applyFix) {
    const mod = await import('../src/doctor-fixers.js');
    planFixes ||= mod.planDoctorFixes;
    applyFix ||= mod.applyDoctorFix;
  }
  const bundle = await planFixes({ items: scopedItems }, { ...planOpts, safeOnly: true, cwd });
  const planOk = (plan) => kindOk(plan?.kind) && plan.status === 'planned' && targetOk(plan.targetPath) && checked.has(idOf(plan.kind, plan.targetPath));
  const plans = (Array.isArray(bundle?.tier1) ? bundle.tier1 : []).filter(planOk);
  if (new Set(plans.map((plan) => idOf(plan.kind, plan.targetPath))).size !== checked.size || plans.length !== checked.size) {
    return unbound('a checked plan item has no matching in-process plan');
  }

  const record = (r) => ({
    key: r.key ?? null,
    kind: r.kind ?? null,
    title: r.title ?? null,
    status: r.status ?? null,
    ok: Boolean(r.ok),
    targetPath: r.targetPath ?? null,
    ...(r.backupId ? { backupId: r.backupId } : {}),
    ...(r.message ? { message: r.message } : {}),
    ...(r.error ? { error: r.error } : {}),
  });
  const applied = [];
  const skipped = [];
  const failed = [];
  for (const plan of plans) {
    // Application-time check: the target can change between the plan and the write
    if (signal?.aborted || !planOk(plan)) {
      failed.push(record({ ...plan, ok: false, status: 'failed', error: signal?.aborted ? 'Aborted' : 'Refused: target no longer matches the checked plan item' }));
      continue;
    }
    const res = await applyFix(plan, { ...applyOpts, cwd, signal });
    if (res?.status === 'applied') applied.push(record(res));
    else if (res?.status === 'skipped' || res?.status === 'noop') skipped.push(record(res));
    else failed.push(record({ ...plan, ...res, ok: false }));
  }
  return { bound: true, reason: null, data: { ok: failed.length === 0, inProcess: true, applied, skipped, failed } };
}

/** Sandbox form of `applyBoundDoctorFixes`: `hook-crlf` only, targets and backups inside the fixture. */
export function applySandboxBoundDoctorFixes({ items = [], plannedFixes = [], sandbox, signal = null, deps = {} } = {}) {
  if (!sandbox?.root) return Promise.resolve({ bound: false, reason: 'sandbox fixture is unavailable', data: null });
  return applyBoundDoctorFixes({
    items,
    plannedFixes,
    root: sandbox.root,
    kinds: ['hook-crlf'],
    cwd: sandbox.workDir || sandbox.homeDir,
    planOpts: { kindFilter: 'hook-crlf' },
    applyOpts: { homeDir: sandbox.homeDir, configDir: sandbox.hmConfigDir, backupDir: sandbox.hmBackupDir, extraAllowedRoots: [sandbox.root] },
    signal,
    deps,
  });
}

export function resolveSafeOutDir(rawDir) {
  if (typeof rawDir !== 'string' || !rawDir.trim()) {
    throw new Error('Option `--out` requires a non-empty local directory path.');
  }
  const trimmed = rawDir.trim();
  if (trimmed.includes('\0') || isRemoteOrWslUncPath(trimmed)) {
    throw new Error(`Refusing unsafe \`--out\` path "${trimmed}": remote/UNC/null paths are disallowed.`);
  }
  const resolved = path.resolve(trimmed);

  // Walk existing ancestors to reject symlinked output dir or symlinked parent components
  const parts = [];
  let cur = resolved;
  while (true) {
    parts.unshift(cur);
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  for (const p of parts) {
    const st = lstatSafe(p);
    if (!st) break;
    if (st.isSymbolicLink()) {
      // Reject every symlinked component except the explicitly checked OS temp aliases
      // (`/var` -> `/private/var`, `/tmp` -> `/private/tmp`), and never on the target or its parent.
      if (p === resolved || p === path.dirname(resolved) || !isAllowedOsTempAlias(p)) {
        throw new Error(`Refusing symlinked \`--out\` directory or ancestor: "${p}".`);
      }
    } else if (p === resolved && !st.isDirectory()) {
      throw new Error(`Target \`--out\` path "${resolved}" exists and is not a directory.`);
    }
  }

  fs.mkdirSync(resolved, { recursive: true, mode: 0o700 });
  const postStat = lstatSafe(resolved);
  if (!postStat || postStat.isSymbolicLink() || !postStat.isDirectory()) {
    throw new Error(`Refusing non-directory or symlinked \`--out\` path "${resolved}".`);
  }
  try {
    const parentReal = fs.realpathSync.native(path.dirname(resolved));
    const selfReal = fs.realpathSync.native(resolved);
    const expectedReal = path.join(parentReal, path.basename(resolved));
    const same = IS_WIN ? selfReal.toLowerCase() === expectedReal.toLowerCase() : selfReal === expectedReal;
    if (!same) {
      throw new Error(`Refusing reparse-point or symlinked \`--out\` path "${resolved}".`);
    }
  } catch (err) {
    if (err?.message?.startsWith('Refusing ')) throw err;
    throw new Error(`Unable to verify physical \`--out\` path "${resolved}": ${err?.message || String(err)}`);
  }
  return resolved;
}

function writeSafeBundleFile(dirPath, fileName, content) {
  const dest = path.join(dirPath, fileName);
  const existing = lstatSafe(dest);
  if (existing?.isSymbolicLink() || existing?.isDirectory()) {
    throw new Error(`Refusing to write report bundle file to symlink or directory: "${dest}".`);
  }
  writeFileAtomic(dest, content, { mode: 0o600, tmpPrefix: '.hm-live-e2e' });
  return dest;
}

export function writeReportBundle(rawOutDir, report, extraSecrets = []) {
  const safeDir = resolveSafeOutDir(rawOutDir);
  const redactedReport = redactDeep(report, extraSecrets);
  const reportPath = writeSafeBundleFile(safeDir, 'report.json', `${JSON.stringify(redactedReport, null, 2)}\n`);
  const summaryPath = writeSafeBundleFile(safeDir, 'summary.md', `${formatReportMarkdown(redactedReport)}\n`);
  const draftsPayload = {
    generatedAt: redactedReport.finishedAt || new Date().toISOString(),
    target: redactedReport.target,
    bugFiling: redactedReport.bugFiling || null,
    drafts: redactedReport.bugFiling?.drafts || [],
  };
  const draftsPath = writeSafeBundleFile(safeDir, 'bug-drafts.json', `${JSON.stringify(draftsPayload, null, 2)}\n`);
  return { dir: safeDir, reportPath, summaryPath, draftsPath };
}

export function createSandboxFixture(customDir = null, fixtureOpts = {}) {
  // Any validation or setup failure removes the temp root that this call created (never a user dir)
  const created = { tempRoot: null };
  try {
    return buildSandboxFixture(customDir, fixtureOpts, created);
  } catch (err) {
    if (created.tempRoot) {
      try {
        fs.rmSync(created.tempRoot, { recursive: true, force: true });
      } catch {}
    }
    throw err;
  }
}

function buildSandboxFixture(customDir, fixtureOpts, created) {
  // `preview` (used by --dry-run): NEVER create or seed anything inside a user-provided directory.
  // The fixture is a disposable temp directory, seeded from a copy of the user directory if it exists.
  const preview = Boolean(fixtureOpts.preview && customDir);
  const autoCreated = !customDir || preview;
  let root;
  let previewOf = null;
  if (preview) {
    const trimmed = String(customDir).trim();
    if (!trimmed || trimmed.includes('\0') || isRemoteOrWslUncPath(trimmed)) {
      throw new Error(`Refusing unsafe \`--sandbox-dir\` path "${trimmed}": remote/UNC/null paths are disallowed.`);
    }
    previewOf = path.resolve(trimmed);
    const srcStat = lstatSafe(previewOf);
    if (srcStat && (srcStat.isSymbolicLink() || !srcStat.isDirectory())) {
      throw new Error(`Refusing \`--sandbox-dir\` "${previewOf}": it is a symlink or not a directory.`);
    }
    created.tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-live-mutate-preview-'));
    root = fs.realpathSync.native(created.tempRoot);
    if (srcStat) {
      try {
        fs.cpSync(previewOf, root, { recursive: true, errorOnExist: false, force: true });
      } catch (err) {
        throw new Error(`Unable to copy \`--sandbox-dir\` for a dry-run preview: ${err?.message || String(err)}`);
      }
    }
  } else if (customDir) {
    root = fs.realpathSync.native(resolveSafeOutDir(customDir));
  } else {
    created.tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-live-mutate-sandbox-'));
    root = fs.realpathSync.native(created.tempRoot);
  }

  const homeDir = path.join(root, 'home');
  const binDir = path.join(root, 'bin');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const xdgConfig = path.join(homeDir, '.config');
  const xdgCache = path.join(homeDir, '.cache');
  const hmConfigDir = path.join(root, 'hm-config');
  const hmBackupDir = path.join(root, 'hm-backups');
  const claudeDir = path.join(homeDir, '.claude');
  const workDir = path.join(root, 'work');
  const npmPrefixDir = path.join(root, 'npm-global');
  const npmCacheDir = path.join(root, 'npm-cache');
  const npmLogsDir = path.join(root, 'npm-logs');
  const tmpDir = path.join(root, 'tmp');
  const configPath = path.join(hmConfigDir, 'config.json');
  const claudeSettingsPath = path.join(claudeDir, 'settings.json');

  // Validate EVERY fixture path against the physical sandbox root before creating or seeding anything
  const fixtureDirs = [homeDir, binDir, localAppData, appData, xdgConfig, xdgCache, hmConfigDir, hmBackupDir, claudeDir, workDir, npmPrefixDir, npmCacheDir, npmLogsDir, tmpDir];
  for (const d of fixtureDirs) assertSandboxChildPath(root, d);
  assertSandboxChildPath(root, configPath, { leafIsFile: true });
  assertSandboxChildPath(root, claudeSettingsPath, { leafIsFile: true });

  for (const d of fixtureDirs) {
    fs.mkdirSync(d, { recursive: true, mode: 0o700 });
    assertSandboxChildPath(root, d);
  }

  if (!fs.existsSync(configPath)) {
    writeFileAtomic(
      configPath,
      `${JSON.stringify(
        {
          density: 'comfortable',
          theme: 'copper-slate',
          detectDesktopApps: false,
          bugReportEnabled: true,
        },
        null,
        2
      )}\n`,
      { mode: 0o600 }
    );
  }

  // Seed a benign harness config file so `hm backup create` always snapshots real content
  if (!fs.existsSync(claudeSettingsPath)) {
    writeFileAtomic(claudeSettingsPath, `${JSON.stringify({ theme: 'dark' }, null, 2)}\n`, { mode: 0o600 });
  }

  const baseEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (k.toLowerCase() === 'path') continue;
    // Drop every host npm prefix / config-file / cache / logs override (any case) so none outranks the sandbox values
    if (NPM_PREFIX_ENV_RE.test(k) || HOST_OUTPUT_ENV_RE.test(k)) continue;
    baseEnv[k] = v;
  }
  const minimalPath = [binDir, path.dirname(process.execPath)].join(path.delimiter);

  const env = {
    ...baseEnv,
    PATH: minimalPath,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_CACHE_HOME: xdgCache,
    HM_CONFIG_DIR: hmConfigDir,
    HM_NO_AUTO_BACKUP: '1',
    HM_BACKUP_DIR: hmBackupDir,
    // `npm install -g` from the sandbox can only write under the fixture
    npm_config_prefix: npmPrefixDir,
    npm_config_userconfig: path.join(homeDir, '.npmrc'),
    npm_config_globalconfig: path.join(npmPrefixDir, 'etc', 'npmrc'),
    npm_config_cache: npmCacheDir,
    TMPDIR: tmpDir,
    TEMP: tmpDir,
    TMP: tmpDir,
    npm_config_logs_dir: npmLogsDir,
    NO_COLOR: '1',
  };

  const cleanup = () => {
    if (!autoCreated) return;
    try {
      fs.rmSync(root, { recursive: true, force: true });
    } catch {}
  };

  return { root, homeDir, binDir, workDir, hmConfigDir, hmBackupDir, npmPrefixDir, npmCacheDir, npmLogsDir, env, autoCreated, preview, previewOf, cleanup };
}

const SAFE_BARE_COMMAND_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const DISALLOWED_BARE_SHELLS = new Set([
  'sh',
  'bash',
  'zsh',
  'dash',
  'fish',
  'csh',
  'tcsh',
  'ksh',
  'cmd',
  'cmd.exe',
  'powershell',
  'powershell.exe',
  'pwsh',
  'pwsh.exe',
]);
const SPAWN_CTRL_RE = /[\0\r\n\x00-\x1f\x7f]/;

/**
 * Validate executable and argument array before spawning with `shell: false`.
 * Accepts either a host-platform absolute executable path or a safe bare command
 * name outside the interactive shell blocklist. Checks the exact executable string
 * without trimming so control chars or surrounding whitespace are never silently altered.
 */
export function validateSpawnCommand(command, args, opts = {}) {
  if (typeof command !== 'string') {
    return { ok: false, error: 'Refused to spawn non-string command.' };
  }
  if (!command || !command.trim() || SPAWN_CTRL_RE.test(command)) {
    return { ok: false, error: 'Refused to spawn empty or control-character command.' };
  }
  const isWin = opts.isWin ?? IS_WIN;
  // On Windows, require a fully qualified drive (`C:\...`) or UNC (`\\server\share\...`) path;
  // drive-relative rooted paths like `\tools\hm.exe` depend on the current drive.
  const isAbs = isWin
    ? /^[A-Za-z]:[\\/]/.test(command) || /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/.test(command)
    : path.posix.isAbsolute(command);
  if (!isAbs) {
    if (!SAFE_BARE_COMMAND_RE.test(command)) {
      return { ok: false, error: `Refused to spawn unsafe bare command "${command}".` };
    }
    const baseLower = command.toLowerCase().replace(/\.(?:exe|cmd|bat|com)$/, '');
    if (DISALLOWED_BARE_SHELLS.has(command.toLowerCase()) || DISALLOWED_BARE_SHELLS.has(baseLower)) {
      return { ok: false, error: `Refused to spawn bare shell "${command}" in spawnCapture.` };
    }
  }
  if (args !== undefined && args !== null && !Array.isArray(args)) {
    return { ok: false, error: 'Refused to spawn command with non-array arguments.' };
  }
  const argv = Array.isArray(args) ? args : [];
  const safeArgs = [];
  for (const a of argv) {
    const s = String(a);
    if (s.includes('\0')) {
      return { ok: false, error: 'Refused to spawn command with NUL byte in arguments.' };
    }
    safeArgs.push(s);
  }
  return { ok: true, command, args: safeArgs };
}

function writeStreamSafe(stream, text) {
  const onErr = () => {};
  stream.once('error', onErr);
  try {
    stream.write(text, (cbErr) => {
      // Keep the error listener attached when write fails so Node's subsequent `error` event is handled.
      if (!cbErr) stream.off('error', onErr);
    });
  } catch {
    stream.off('error', onErr);
  }
}

/**
 * Spawn a child process with shell: false, proper UTF-8 Buffer decoding, timeout,
 * abort support, and active-child tracking for clean SIGINT/SIGTERM teardown.
 */
export function spawnCapture(command, args, opts = {}) {
  // Always validate executable paths against the real host OS that calls `spawn`;
  // `opts.isWin` is strictly a test seam for the process-tree cleanup branch.
  const checked = validateSpawnCommand(command, args, { isWin: IS_WIN });
  if (!checked.ok) {
    return Promise.resolve({
      ok: false,
      exitCode: null,
      signal: null,
      stdout: '',
      stderr: checked.error,
      errorCode: 'ERR_INVALID_COMMAND',
      timedOut: false,
      aborted: false,
      durationMs: 0,
    });
  }
  const timeoutMs = Math.max(500, Math.floor(Number(opts.timeoutMs) || DEFAULT_CMD_TIMEOUT_MS));
  const maxCaptureBytes = Math.max(1, Math.floor(Number(opts.maxCaptureBytes) || MAX_CAPTURE_BYTES));
  const activeChildren = opts.activeChildren || null;
  const signal = opts.signal || null;
  // Test seams: the platform branch and the tree killer
  const isWin = opts.isWin ?? IS_WIN;
  const killTree = opts.killProcessTree || killProcessTree;

  return new Promise((resolve) => {
    const startedAt = Date.now();
    let settled = false;
    let leaderExited = false;
    let stopRequested = false;
    let outputTruncated = false;
    let timedOut = false;
    let aborted = false;
    let stdoutBytes = 0;
    let stderrBytes = 0;
    const stdoutChunks = [];
    const stderrChunks = [];

    if (signal?.aborted) {
      resolve({
        ok: false,
        exitCode: 130,
        signal: 'SIGINT',
        stdout: '',
        stderr: 'Aborted before start',
        timedOut: false,
        aborted: true,
        durationMs: 0,
      });
      return;
    }

    let child;
    try {
      child = spawn(checked.command, checked.args, {
        cwd: opts.cwd || REPO_ROOT,
        env: opts.env || process.env,
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
        // Own process group on POSIX so timeout/signal cleanup kills descendants too
        detached: !isWin,
        windowsVerbatimArguments: Boolean(opts.windowsVerbatimArguments),
      });
    } catch (err) {
      resolve({
        ok: false,
        exitCode: null,
        signal: null,
        stdout: '',
        stderr: err?.message || String(err),
        errorCode: err?.code || null,
        timedOut: false,
        aborted: false,
        durationMs: Date.now() - startedAt,
      });
      return;
    }

    if (activeChildren) activeChildren.add(child);

    // Signal the OWNED POSIX process group. This also works after the group leader exited, so
    // descendants that still hold the stdout/stderr pipes are reached too.
    const signalGroup = (sig) => {
      if (isWin || !child.pid) return false;
      try {
        process.kill(-child.pid, sig);
        return true;
      } catch {
        return false;
      }
    };
    let killEscalation = null;
    let pipeDrainTimer = null;
    const pipeDrainMs = Math.max(50, Math.floor(Number(opts.pipeDrainMs) || 2_000));

    const terminateChild = () => {
      try {
        if (isWin) {
          // Windows can reuse the pid of an exited launcher: a tree kill by pid could then stop an
          // unrelated process. After the exit, only the bounded pipe drain reports the failure.
          if (leaderExited || stopRequested) return;
          stopRequested = true;
          if (child.pid) killTree(child);
          else child.kill('SIGTERM');
          return;
        }
        // One graceful stop request only (timeout and abort can both arrive): a second SIGTERM
        // makes `hm` force-exit in the middle of its own cleanup
        if (stopRequested) return;
        stopRequested = true;
        if (!signalGroup('SIGTERM')) child.kill('SIGTERM');
        if (!killEscalation) {
          killEscalation = setTimeout(() => signalGroup('SIGKILL'), 1_500);
          killEscalation.unref?.();
        }
      } catch {}
    };

    const timer = setTimeout(() => {
      timedOut = true;
      terminateChild();
    }, timeoutMs);

    const onAbort = () => {
      aborted = true;
      terminateChild();
    };
    if (signal) {
      signal.addEventListener('abort', onAbort, { once: true });
    }

    const finish = (res) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearTimeout(pipeDrainTimer);
      if (signal) signal.removeEventListener('abort', onAbort);
      if (activeChildren) activeChildren.delete(child);
      resolve({
        ...res,
        // Output past the capture limit was dropped: an advisory can hide there, so this is not a success
        ...(outputTruncated ? { ok: false, outputTruncated: true, incompleteCapture: true } : {}),
        stdout: Buffer.concat(stdoutChunks, stdoutBytes).toString('utf8'),
        stderr: Buffer.concat(stderrChunks, stderrBytes).toString('utf8'),
        timedOut,
        aborted,
        durationMs: Date.now() - startedAt,
      });
    };

    child.stdout?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stdoutBytes < maxCaptureBytes) {
        const take = Math.min(buf.length, maxCaptureBytes - stdoutBytes);
        stdoutChunks.push(take === buf.length ? buf : buf.subarray(0, take));
        stdoutBytes += take;
        if (take < buf.length) outputTruncated = true;
      } else if (buf.length > 0) outputTruncated = true;
    });

    child.stderr?.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (stderrBytes < maxCaptureBytes) {
        const take = Math.min(buf.length, maxCaptureBytes - stderrBytes);
        stderrChunks.push(take === buf.length ? buf : buf.subarray(0, take));
        stderrBytes += take;
        if (take < buf.length) outputTruncated = true;
      } else if (buf.length > 0) outputTruncated = true;
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        signal: null,
        errorCode: err?.code || null,
        errorMessage: err?.message || String(err),
      });
    });

    // `close` waits for every holder of the pipes. After the leader exits, wait only a bounded
    // time for them: a lingering descendant must never hang the capture.
    child.on('exit', (code, sig) => {
      leaderExited = true;
      pipeDrainTimer = setTimeout(() => {
        // A descendant still holds the pipes: kill the owned POSIX group BEFORE the pipes are
        // abandoned, and never report this truncated capture as a success. On Windows the exited
        // launcher pid is NOT signalled (pid reuse hazard); the failure is only reported.
        if (!isWin) signalGroup('SIGKILL');
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish({
          ok: false,
          exitCode: code,
          signal: sig || null,
          pipesAbandoned: true,
          incompleteCapture: true,
        });
      }, pipeDrainMs);
      pipeDrainTimer.unref?.();
    });

    child.on('close', (code, sig) => {
      finish({
        ok: code === 0 && !timedOut && !aborted,
        exitCode: code,
        signal: sig || null,
      });
    });
  });
}

function parseJsonSafe(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) {
    return { ok: false, data: null, error: 'Empty output' };
  }
  try {
    return { ok: true, data: JSON.parse(rawText), error: null };
  } catch (err) {
    return { ok: false, data: null, error: err?.message || 'Invalid JSON' };
  }
}

export function extractVersionString(rawText) {
  if (typeof rawText !== 'string' || !rawText.trim()) return null;
  const ver = extractSemver(rawText);
  if (ver) return ver;
  const fallback = rawText.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/);
  return fallback ? fallback[1] : null;
}

function normalizeVer(v) {
  if (typeof v !== 'string') return '';
  return v.trim().replace(/^v/i, '');
}

/**
 * Pure consistency checker comparing `hm status --json` harness records against
 * direct `<binary> --version` probes and semver updateStatus invariants.
 */
export function checkVersionConsistency(harnesses = [], probeResults = new Map()) {
  const checked = [];
  const mismatches = [];
  const unverified = [];
  const findings = [];

  for (const h of harnesses) {
    if (!h || !h.installed || h.shimOnly) continue;
    const reported = normalizeVer(h.installedVersion);
    const latest = normalizeVer(h.latestVersion);
    const probe = probeResults instanceof Map ? probeResults.get(h.id) : probeResults?.[h.id];
    const probed = probe?.ok ? normalizeVer(probe.version) : null;

    const record = {
      id: h.id,
      reportedVersion: reported || null,
      probedVersion: probed,
      latestVersion: latest || null,
      updateStatus: h.updateStatus || null,
      probeOk: Boolean(probe?.ok),
      // `matched` is true ONLY for a successful probe that equals the reported version
      matched: false,
      unverified: false,
    };

    if (!probe || !probe.ok || !probed || !reported) {
      record.unverified = true;
      const reason = !probe
        ? 'no binary probe result'
        : probe.skipped
          ? String(probe.error || 'binary probe skipped')
          : !probe.ok
          ? `binary probe failed (${probe.error || `exit ${probe.exitCode ?? 'null'}`})`
          : !probed
            ? 'binary probe returned no version'
            : 'hm status reported no installed version';
      record.unverifiedReason = reason;
      unverified.push({ id: h.id, reason });
    } else {
      const cmp = compareSemver(reported, probed);
      const isEqual = cmp !== null ? cmp === 0 : reported === probed;
      record.matched = isEqual;
      if (!isEqual) {
        const msg = `Version mismatch for ${h.id}: hm status reported v${reported}, binary --version returned v${probed}.`;
        mismatches.push({ id: h.id, kind: 'version-mismatch', reported, probed, message: msg });
        findings.push({
          id: `version-mismatch:${h.id}`,
          flow: 'refresh-version-consistency',
          severity: 'high',
          code: 'VERSION_MISMATCH',
          target: h.id,
          title: `Version mismatch for ${h.id}: hm reports v${reported} vs binary v${probed}`,
          detail: msg,
        });
      }
    }

    // Cross-check updateStatus / hasUpdate consistency when both installed and latest are valid semver
    if (reported && latest && !h.ignored && !h.pinnedVersion && h.updateStatus !== 'managed') {
      const cmpLatest = compareSemver(reported, latest);
      if (cmpLatest !== null) {
        const expectedOutdated = cmpLatest < 0;
        const statusSaysOutdated = h.updateStatus === 'outdated' || h.hasUpdate === true;
        const statusSaysCurrent = h.updateStatus === 'up-to-date' || h.updateStatus === 'ahead';
        if (expectedOutdated && statusSaysCurrent) {
          record.matched = false;
          const msg = `Update status contradiction for ${h.id}: installed v${reported} < latest v${latest}, but hm reported "${h.updateStatus}".`;
          mismatches.push({ id: h.id, kind: 'update-status-contradiction', reported, latest, updateStatus: h.updateStatus, message: msg });
          findings.push({
            id: `update-status-contradiction:${h.id}`,
            flow: 'refresh-version-consistency',
            severity: 'high',
            code: 'UPDATE_STATUS_CONTRADICTION',
            target: h.id,
            title: `Update status mismatch for ${h.id} (v${reported} vs latest v${latest})`,
            detail: msg,
          });
        } else if (!expectedOutdated && statusSaysOutdated) {
          record.matched = false;
          const msg = `False-positive update for ${h.id}: installed v${reported} >= latest v${latest}, but hm reported "${h.updateStatus}".`;
          mismatches.push({ id: h.id, kind: 'false-positive-update', reported, latest, updateStatus: h.updateStatus, message: msg });
          findings.push({
            id: `false-positive-update:${h.id}`,
            flow: 'refresh-version-consistency',
            severity: 'medium',
            code: 'FALSE_POSITIVE_UPDATE',
            target: h.id,
            title: `False-positive update status for ${h.id} (v${reported} >= latest v${latest})`,
            detail: msg,
          });
        }
      }
    }

    checked.push(record);
  }

  return {
    ok: mismatches.length === 0,
    checked,
    mismatches,
    unverified,
    findings,
  };
}

/**
 * Normalize a path for comparison. Case is folded only for Windows-style paths and on darwin;
 * POSIX paths on Linux/WSL keep their case.
 */
export function normalizePathKey(p, platform = process.platform) {
  if (typeof p !== 'string' || !p.trim()) return '';
  const trimmed = p.trim();
  const windowsStyle = /^[A-Za-z]:[\\/]/.test(trimmed) || trimmed.startsWith('\\\\');
  const normalized = trimmed.replace(/\\/g, '/').replace(/\/+$/, '');
  if (platform === 'darwin' || (platform === 'win32' && windowsStyle)) {
    return normalized.toLowerCase();
  }
  return normalized;
}

/**
 * Pure verification of `hm doctor --fix --safe-only --yes --json` remediation outcome.
 */
export function evaluateDoctorRemediation(beforeDoctor, fixResult, afterDoctor, opts = {}) {
  const platform = opts.platform || process.platform;
  const findings = [];
  const errorsBefore = Number(beforeDoctor?.summary?.errors || 0);
  const errorsAfter = Number(afterDoctor?.summary?.errors || 0);
  const warningsBefore = Number(beforeDoctor?.summary?.warnings || 0);
  const warningsAfter = Number(afterDoctor?.summary?.warnings || 0);
  const applied = Array.isArray(fixResult?.applied) ? fixResult.applied : [];
  const failed = Array.isArray(fixResult?.failed) ? fixResult.failed : [];
  const afterItems = Array.isArray(afterDoctor?.items) ? afterDoctor.items : [];

  if (fixResult?.ok === false || failed.length > 0) {
    findings.push({
      id: 'doctor-safe-fix-failed',
      flow: 'doctor-safe-fix',
      severity: 'high',
      code: 'DOCTOR_FIX_FAILED',
      target: 'doctor',
      title: `hm doctor --fix --safe-only reported ${failed.length} failed fix(es)`,
      detail: failed.map((f) => `${f.kind || 'unknown'}: ${f.error || f.title || 'failed'}`).join('; ') || 'Command returned ok=false.',
    });
  }

  if (errorsAfter > errorsBefore) {
    findings.push({
      id: 'doctor-error-regression',
      flow: 'doctor-safe-fix',
      severity: 'high',
      code: 'DOCTOR_ERROR_REGRESSION',
      target: 'doctor',
      title: `Doctor error count increased after safe-only fix (${errorsBefore} -> ${errorsAfter})`,
      detail: `Running hm doctor --fix --safe-only increased errors from ${errorsBefore} to ${errorsAfter}.`,
    });
  }

  const uncleared = [];
  for (const app of applied) {
    const appKey = typeof app?.key === 'string' && app.key ? app.key : null;
    const appKind = typeof app?.kind === 'string' && app.kind ? app.kind : null;
    const appPath = normalizePathKey(app?.targetPath || app?.path || '', platform);

    const stillPresent = afterItems.some((it) => {
      // Prefer the exact finding `key` when both sides carry one; fall back to kind + path only otherwise
      if (appKey && typeof it?.key === 'string' && it.key) return it.key === appKey;
      if (appKind && appPath && it?.kind === appKind && normalizePathKey(it?.path || '', platform) === appPath) return true;
      return false;
    });

    if (stillPresent) {
      uncleared.push({ key: appKey, kind: appKind, targetPath: app?.targetPath || null });
      findings.push({
        id: `doctor-fix-not-cleared:${appKind || 'item'}:${appKey || appPath || 'unknown'}`,
        flow: 'doctor-safe-fix',
        severity: 'high',
        code: 'DOCTOR_FIX_NOT_CLEARED',
        target: appKind || 'doctor',
        title: `Doctor safe-only fix "${appKind || 'unknown'}" reported applied but finding persisted`,
        detail: `Applied fix (${appKey || appPath || appKind}) still appears in subsequent hm doctor --json output.`,
      });
    }
  }

  return {
    ok: findings.length === 0,
    errorsBefore,
    errorsAfter,
    warningsBefore,
    warningsAfter,
    appliedCount: applied.length,
    failedCount: failed.length,
    uncleared,
    findings,
  };
}

export function detectSilentAdvisories(combinedOutput) {
  const text = String(combinedOutput || '');
  if (!text.trim()) return [];
  const matches = [];
  for (const pat of SILENT_ADVISORY_PATTERNS) {
    const m = text.match(pat.re);
    if (m) {
      const idx = m.index ?? 0;
      const lineStart = text.lastIndexOf('\n', idx) + 1;
      const lineEnd = text.indexOf('\n', idx);
      const excerpt = text.slice(lineStart, lineEnd === -1 ? undefined : lineEnd).trim().slice(0, 240);
      matches.push({ id: pat.id, label: pat.label, excerpt });
    }
  }
  return matches;
}

/**
 * Pure analyzer for Flow 5 real harness updates.
 * Detects non-zero failures, silent exit-0 non-advances, broken binaries, and silent npm/path advisories.
 */
export function analyzeUpdateOutcome({ targetId, beforeEntry, updateRun, afterEntry, liveProbe = null, statusScan = null }) {
  // `statusScan` describes the post-update `hm status --fresh` run. A failed or timed-out scan
  // says nothing about the binary, so it is reported separately from UPDATE_BROKE_BINARY.
  const statusScanFailed = statusScan !== null && statusScan.ok !== true;
  const findings = [];
  const beforeVersion = normalizeVer(beforeEntry?.installedVersion);
  const targetLatest = normalizeVer(beforeEntry?.latestVersion);
  const afterVersion = normalizeVer(afterEntry?.installedVersion);
  const combinedOut = `${updateRun?.stdout || ''}\n${updateRun?.stderr || ''}`;
  const advisories = detectSilentAdvisories(combinedOut);

  const exitedOk = updateRun?.exitCode === 0 && !updateRun?.timedOut && !updateRun?.aborted;
  if (!exitedOk) {
    findings.push({
      id: `update-exit-failed:${targetId}`,
      flow: 'harness-update',
      severity: 'high',
      code: 'UPDATE_COMMAND_FAILED',
      target: targetId,
      title: `hm update ${targetId} failed (exit ${updateRun?.exitCode ?? 'null'})`,
      detail: `Command exited with code ${updateRun?.exitCode ?? 'null'}${updateRun?.timedOut ? ' (timed out)' : ''}.`,
    });
  }

  // Check if binary disappeared or broke after update
  if (statusScanFailed) {
    findings.push({
      id: `update-status-scan-failed:${targetId}`,
      flow: 'harness-update',
      severity: 'high',
      code: 'UPDATE_STATUS_SCAN_FAILED',
      target: targetId,
      title: `Post-update hm status --fresh scan failed for ${targetId}; update result is unverified`,
      detail: `hm status --fresh --json ${statusScan.timedOut ? 'timed out' : `failed (exit ${statusScan.exitCode ?? 'null'})`}${statusScan.error ? `: ${String(statusScan.error).slice(0, 200)}` : ''}.`,
    });
  }
  const binaryMissing = !statusScanFailed && (!afterEntry || !afterEntry.installed || !afterVersion);
  const binaryUnhealthy = afterEntry?.health === 'needs-repair';
  const liveProbeFailed = liveProbe !== null && !liveProbe.ok;
  const probeVersion = liveProbe?.ok ? normalizeVer(liveProbe.version) : '';
  // A successful upgrade needs the real binary to agree with post-update `hm status`
  const probeMatchesStatus = (() => {
    if (!probeVersion || !afterVersion) return null;
    const cmp = compareSemver(probeVersion, afterVersion);
    return cmp !== null ? cmp === 0 : probeVersion === afterVersion;
  })();

  if (binaryMissing || binaryUnhealthy || liveProbeFailed) {
    const reasons = [];
    if (binaryMissing) reasons.push('not installed or empty version in hm status --fresh');
    if (binaryUnhealthy) reasons.push(`health="${afterEntry.health}"`);
    if (liveProbeFailed) reasons.push(`binary --version probe failed (${liveProbe.error || `exit ${liveProbe.exitCode}`})`);
    findings.push({
      id: `update-broke-binary:${targetId}`,
      flow: 'harness-update',
      severity: 'high',
      code: 'UPDATE_BROKE_BINARY',
      target: targetId,
      title: `hm update ${targetId} left binary broken or missing after update`,
      detail: `Post-update verification failed: ${reasons.join('; ')}.`,
    });
  }

  if (probeMatchesStatus === false) {
    findings.push({
      id: `update-probe-status-mismatch:${targetId}`,
      flow: 'harness-update',
      severity: 'high',
      code: 'UPDATE_PROBE_STATUS_MISMATCH',
      target: targetId,
      title: `hm update ${targetId}: binary reports v${probeVersion} but hm status reports v${afterVersion}`,
      detail: `Post-update hm status --fresh reports v${afterVersion}, but the binary --version probe returned v${probeVersion}.`,
    });
  }

  // Check whether version actually advanced when harness was outdated before update
  const wasOutdated =
    beforeEntry?.updateStatus === 'outdated' ||
    (beforeVersion && targetLatest && compareSemver(beforeVersion, targetLatest) < 0);

  let versionAdvanced = false;
  if (beforeVersion && afterVersion) {
    const cmp = compareSemver(beforeVersion, afterVersion);
    versionAdvanced = cmp !== null ? cmp < 0 : afterVersion !== beforeVersion;
  }
  if (probeMatchesStatus === false) versionAdvanced = false;

  const reachedLatest =
    Boolean(afterVersion && targetLatest) &&
    (() => {
      const cmp = compareSemver(afterVersion, targetLatest);
      return cmp !== null ? cmp >= 0 : afterVersion === targetLatest;
    })() &&
    probeMatchesStatus !== false;

  // A lower version after an update is always wrong, whether or not the harness was outdated
  const isLower = (v) => {
    if (!beforeVersion || !v) return false;
    const cmp = compareSemver(v, beforeVersion);
    return cmp !== null && cmp < 0;
  };
  const downgraded = isLower(afterVersion) || isLower(probeVersion);
  if (downgraded) {
    const lowered = isLower(afterVersion) ? afterVersion : probeVersion;
    findings.push({
      id: `update-downgraded:${targetId}`,
      flow: 'harness-update',
      severity: 'high',
      code: 'UPDATE_DOWNGRADED',
      target: targetId,
      title: `hm update ${targetId} downgraded the harness from v${beforeVersion} to v${lowered}`,
      detail: `Pre-update version was v${beforeVersion}; post-update ${isLower(afterVersion) ? 'hm status --fresh' : 'binary --version probe'} reports v${lowered}.`,
    });
  }

  if (exitedOk && wasOutdated && !versionAdvanced && !reachedLatest && !binaryMissing && !statusScanFailed && !downgraded) {
    findings.push({
      id: `silent-update-no-advance:${targetId}`,
      flow: 'harness-update',
      severity: 'high',
      code: 'SILENT_UPDATE_NO_ADVANCE',
      target: targetId,
      title: `Silent update failure: hm update ${targetId} exited 0 but version stayed at v${afterVersion || beforeVersion}`,
      detail:
        `Expected version to advance from v${beforeVersion} toward v${targetLatest || 'latest'}, ` +
        `but post-update hm status still reports v${afterVersion || 'unknown'}` +
        (advisories.length > 0 ? ` (advisories: ${advisories.map((a) => a.id).join(', ')})` : '') +
        '.',
    });
  }

  if (advisories.length > 0) {
    const hasHighAlready = findings.some((f) => f.severity === 'high');
    findings.push({
      id: `update-silent-advisory:${targetId}:${advisories.map((a) => a.id).join(',')}`,
      flow: 'harness-update',
      severity: hasHighAlready ? 'high' : 'medium',
      code: 'UPDATE_SILENT_ADVISORY',
      target: targetId,
      title: `Silent advisory during hm update ${targetId}: ${advisories.map((a) => a.id).join(', ')}`,
      detail: advisories.map((a) => `[${a.id}] ${a.excerpt}`).join(' | '),
    });
  }

  const ok = !findings.some((f) => f.severity === 'critical' || f.severity === 'high');
  return {
    ok,
    targetId,
    beforeVersion: beforeVersion || null,
    afterVersion: afterVersion || null,
    latestVersion: targetLatest || null,
    probeVersion: probeVersion || null,
    probeMatchesStatus,
    wasOutdated: Boolean(wasOutdated),
    versionAdvanced,
    reachedLatest,
    downgraded,
    statusScanFailed,
    advisories,
    findings,
  };
}

function normalizeTitleTokens(title) {
  return new Set(
    String(title || '')
      .toLowerCase()
      .replace(/[^a-z0-9]+/g, ' ')
      .trim()
      .split(/\s+/)
      .filter((t) => t.length >= 3)
  );
}

function jaccardSimilarity(setA, setB) {
  if (setA.size === 0 || setB.size === 0) return 0;
  let inter = 0;
  for (const x of setA) {
    if (setB.has(x)) inter += 1;
  }
  const union = setA.size + setB.size - inter;
  return union === 0 ? 0 : inter / union;
}

const LIVE_E2E_SIGNATURE_RE = /\[live-e2e:[^\]\s]+\]/;

/**
 * Stable dedup signature for a finding; includes the target so target-specific findings
 * (e.g. the same update failure on two harnesses) stay distinct.
 */
export function buildFindingSignature(finding) {
  const clean = (v) => String(v || '').replace(/[^A-Za-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  const code = clean(finding?.code || finding?.id) || 'finding';
  const target = clean(finding?.target);
  return target ? `[live-e2e:${code}:${target}]` : `[live-e2e:${code}]`;
}

/**
 * Deduplicate actionable findings against open GitHub issues and honor `bugReportEnabled`.
 */
export function planBugFilings(findings = [], existingIssues = [], opts = {}) {
  // Public filing needs EXPLICIT opt-in; an unknown preference keeps drafts local
  const bugReportEnabled = opts.bugReportEnabled === true;
  const dryRun = Boolean(opts.dryRun);
  const extraSecrets = Array.isArray(opts.extraSecrets) ? opts.extraSecrets : [];
  const targetMeta = opts.targetMeta || {};

  const actionable = (Array.isArray(findings) ? findings : []).filter((f) =>
    ['critical', 'high', 'medium'].includes(String(f?.severity || '').toLowerCase())
  );

  // Deduplicate identical `code:target` signatures within this run, combining their details
  const SEVERITY_RANK = { critical: 3, high: 2, medium: 1 };
  const bySignature = new Map();
  for (const f of actionable) {
    const signature = buildFindingSignature(f);
    const detail = String(f.detail || '').trim();
    const existing = bySignature.get(signature);
    if (!existing) {
      bySignature.set(signature, { ...f, findingIds: [f.id || null].filter(Boolean), details: detail ? [detail] : [] });
      continue;
    }
    if (f.id && !existing.findingIds.includes(f.id)) existing.findingIds.push(f.id);
    if (detail && !existing.details.includes(detail)) existing.details.push(detail);
    const sev = String(f.severity || '').toLowerCase();
    if ((SEVERITY_RANK[sev] || 0) > (SEVERITY_RANK[String(existing.severity || '').toLowerCase()] || 0)) existing.severity = f.severity;
  }

  // Environment comes from the TARGET's privacy-filtered diagnostics, never from this process
  const envPlatform = typeof targetMeta.platform === 'string' && targetMeta.platform.trim() ? targetMeta.platform.trim() : 'unknown';
  const envArch =
    targetMeta.shareSystemInfo !== false && typeof targetMeta.arch === 'string' && targetMeta.arch.trim() ? targetMeta.arch.trim() : null;
  const envLabel = envArch ? `${envPlatform}/${envArch}` : envPlatform;

  const openList = Array.isArray(existingIssues) ? existingIssues : [];
  const drafts = [];
  const toFile = [];
  const duplicates = [];

  for (const [signature, f] of bySignature) {
    const draftTitle = redactText(`bug(e2e): ${f.title || f.code || 'Live E2E failure'}`, extraSecrets).slice(0, 140);
    const draftBody = redactText(
      [
        '## Live Mutating E2E Finding',
        '',
        `- **Signature:** \`${signature}\``,
        `- **Flow:** \`${f.flow || 'unknown'}\``,
        `- **Severity:** \`${f.severity || 'high'}\``,
        `- **Code:** \`${f.code || 'UNKNOWN'}\``,
        `- **Target:** \`${f.target || 'unknown'}\``,
        `- **Environment:** \`${targetMeta.mode || 'local'}\` (${envLabel}, hm ${targetMeta.hmVersion || 'unknown'})`,
        ...(f.findingIds.length > 1 ? [`- **Occurrences in this run:** ${f.findingIds.length}`] : []),
        '',
        '### Details',
        '',
        f.details.length > 0 ? f.details.join('\n\n') : 'No additional detail recorded.',
        '',
        '_Auto-drafted by `scripts/live-mutate-e2e.mjs` with strict path and credential redaction._',
      ].join('\n'),
      extraSecrets
    );

    const draftNorm = draftTitle.toLowerCase().trim();
    const draftTokens = normalizeTitleTokens(draftTitle);

    let matchedIssue = null;
    for (const issue of openList) {
      const issueTitle = String(issue?.title || '');
      const issueNorm = issueTitle.toLowerCase().trim();
      const issueBody = String(issue?.body || '');
      // An issue that carries a live-e2e signature is matched by signature only, so a finding for
      // one target never deduplicates against another target's issue via a similar title.
      const issueHasSignature = LIVE_E2E_SIGNATURE_RE.test(issueTitle) || LIVE_E2E_SIGNATURE_RE.test(issueBody);
      if (
        issueTitle.includes(signature) ||
        issueBody.includes(signature) ||
        (!issueHasSignature &&
          (issueNorm === draftNorm || jaccardSimilarity(draftTokens, normalizeTitleTokens(issueTitle)) >= 0.65))
      ) {
        matchedIssue = {
          number: issue.number ?? null,
          title: redactText(issueTitle, extraSecrets),
          url: issue.url || null,
        };
        break;
      }
    }

    const draft = {
      findingId: f.findingIds[0] || null,
      findingIds: f.findingIds,
      signature,
      severity: f.severity,
      title: draftTitle,
      body: draftBody,
      labels: ['type: bug', 'status: triage'],
      duplicateOf: matchedIssue,
    };
    drafts.push(draft);

    if (matchedIssue) {
      duplicates.push({ title: draftTitle, duplicateOf: matchedIssue });
    } else if (bugReportEnabled) {
      toFile.push(draft);
    }
  }

  return {
    bugReportEnabled,
    dryRun,
    blockedByConfig: !bugReportEnabled,
    totalFindings: actionable.length,
    uniqueFindings: bySignature.size,
    drafts,
    toFile,
    duplicates,
    filed: [],
    skippedDisabled: !bugReportEnabled ? drafts.filter((d) => !d.duplicateOf).length : 0,
  };
}

export function formatReportMarkdown(report) {
  const lines = [
    `# Live Mutating E2E Report (${report.mode}${report.dryRun ? ' · DRY-RUN' : ''})`,
    '',
    `- **Verdict:** ${report.ok ? 'PASS' : 'FAIL'}`,
    `- **Target:** \`${report.target?.mode || 'local'}\`${report.target?.distro ? ` (distro: \`${report.target.distro}\`)` : ''}${report.target?.url ? ` (\`${report.target.url}\`)` : ''}`,
    `- **hm Version:** \`${report.baseline?.hmVersion || 'unknown'}\``,
    `- **Started:** ${report.startedAt}`,
    `- **Finished:** ${report.finishedAt}`,
    `- **Pre-Mutation Backup:** \`${report.precheck?.backupId || 'none'}\``,
    '',
    '## Flows',
    '',
    '| Flow | Status | Mutated | Duration | Summary |',
    '| --- | --- | --- | --- | --- |',
  ];

  for (const f of report.flows || []) {
    const esc = (s) => String(s ?? '').replace(/\\/g, '\\\\').replace(/\|/g, '\\|').replace(/\r?\n/g, ' ');
    lines.push(
      `| ${esc(f.name)} | **${esc(String(f.status || '').toUpperCase())}** | ${f.mutated ? 'yes' : 'no'} | ${f.durationMs ?? 0}ms | ${esc(f.summary)} |`
    );
  }

  const allFindings = report.findings || [];
  lines.push('');
  lines.push(`## Findings (${allFindings.length})`);
  lines.push('');
  if (allFindings.length === 0) {
    lines.push('No issues or regressions detected.');
  } else {
    for (const item of allFindings) {
      lines.push(`- **[${String(item.severity || 'info').toUpperCase()}]** \`${item.code || 'FINDING'}\` (${item.flow}): ${item.title}`);
      if (item.detail) lines.push(`  - ${item.detail}`);
    }
  }

  if (report.bugFiling) {
    lines.push('');
    lines.push('## Bug Filing Plan');
    lines.push('');
    lines.push(`- **bugReportEnabled:** ${report.bugFiling.bugReportEnabled ? 'true' : 'false'}`);
    lines.push(`- **Planned / Eligible:** ${report.bugFiling.toFile?.length || 0}`);
    lines.push(`- **Deduplicated:** ${report.bugFiling.duplicates?.length || 0}`);
    const filedAttempts = Array.isArray(report.bugFiling.filed) ? report.bugFiling.filed : [];
    lines.push(`- **Filed:** ${filedAttempts.filter((f) => f?.ok === true).length}`);
    const filingErrors = filedAttempts.filter((f) => f?.ok !== true);
    if (filingErrors.length > 0) {
      lines.push(`- **Filing errors:** ${filingErrors.length}`);
      for (const f of filingErrors) lines.push(`  - ${f?.title || '(untitled draft)'}: ${f?.error || 'filing failed'}`);
    }
  }

  return lines.join('\n');
}

/**
 * Signature of the color palette in an ANSI screen frame: the sorted set of SGR color sequences.
 * Two frames of the same view painted with different themes give different signatures.
 * Returns null when the frame carries no color sequences.
 */
export function themePaletteSignature(ansiText) {
  const codes = new Set();
  for (const m of String(ansiText || '').matchAll(/\x1b\[([0-9;]*)m/g)) {
    if (/(^|;)(38|48);/.test(m[1]) || /(^|;)(3[0-7]|4[0-7]|9[0-7]|10[0-7])(;|$)/.test(m[1])) codes.add(m[1]);
  }
  return codes.size > 0 ? [...codes].sort().join('|') : null;
}

/** Keep only the privacy-filtered environment fields of a target's diagnostics. */
export function normalizeBaselineEnvironment(env) {
  if (!env || typeof env !== 'object') return null;
  const shareSystemInfo = env.systemInfoOptedOut !== true;
  return {
    platform: typeof env.platform === 'string' && env.platform ? env.platform : null,
    arch: shareSystemInfo && typeof env.arch === 'string' && env.arch ? env.arch : null,
    shareSystemInfo,
  };
}

/**
 * Guarded wrapper around `callRemote` that HARD-BLOCKS any quit call to an attached `--url` session.
 */
export async function callRemoteNoQuit(target, method, params = {}, opts = {}) {
  const m = String(method || '').trim().toLowerCase();
  const act = String(params?.action || '').trim().toLowerCase();
  const key = String(params?.key || '').trim().toLowerCase();
  if (m === 'quit' || (m === 'action' && act === 'quit') || (m === 'key' && key === 'q')) {
    throw new Error('Safety violation: refusing to send quit to an attached --url remote session.');
  }
  return callRemote(target, m, params, opts);
}

/**
 * Restore an attached `--url` remote session back to Tab 1 with modals dismissed (NEVER sends quit).
 */
export async function restoreRemoteSessionSafe(target, timeoutMs = 5_000, deps = {}) {
  if (!target) return { ok: true, restored: false };
  const rpc = deps.callRemote || callRemoteNoQuit;
  let rpcFailed = false;
  const attempt = async (method, params) => {
    try {
      await rpc(target, method, params, { timeoutMs });
      return true;
    } catch {
      return false;
    }
  };
  // Send Escape only while a modal is actually open: check `activeModal` before EACH key
  for (let i = 0; i < 3; i += 1) {
    let modal;
    try {
      modal = (await rpc(target, 'state', {}, { timeoutMs }))?.activeModal;
    } catch {
      rpcFailed = true;
      break;
    }
    if (modal === null || modal === undefined) break;
    if (!(await attempt('key', { key: 'escape' }))) {
      rpcFailed = true;
      break;
    }
  }
  if (!(await attempt('action', { action: 'tab', value: 'installed' }))) {
    if (!(await attempt('key', { key: '1' }))) rpcFailed = true;
  }

  // Verify the final tab and modal state; never assume the keys worked
  let activeTab = null;
  let activeModal = null;
  let stateOk = false;
  try {
    const state = await rpc(target, 'state', {}, { timeoutMs });
    activeTab = state?.activeTab ?? null;
    activeModal = state?.activeModal ?? null;
    const firstTab = Array.isArray(state?.visibleTabs) && state.visibleTabs[0]?.id ? state.visibleTabs[0].id : 'installed';
    stateOk = activeTab === firstTab && (activeModal === null || activeModal === undefined);
  } catch {
    rpcFailed = true;
  }
  const restored = !rpcFailed && stateOk;
  return { ok: restored, restored, rpcFailed, activeTab, activeModal };
}

/**
 * Build a `shell: false` spawn spec for a local command. On Windows this uses the real
 * `{ path, isBatch }` shape of `resolveWindowsCommand`, keeps arguments separate, and launches
 * `.cmd`/`.bat` shims through the Node shim bypass or the trusted `cmd.exe` safe-quoting launcher.
 */
export function buildLocalSpawnSpec(cmd, args = [], opts = {}) {
  const isWin = opts.isWin ?? IS_WIN;
  const argv = (Array.isArray(args) ? args : []).map((a) => String(a));
  if (!isWin) return { ok: true, command: cmd, args: argv };
  const resolveCmd = opts.resolveWindowsCommand || resolveWindowsCommand;
  const resolveShim = opts.resolveWindowsNpmNodeShim || resolveWindowsNpmNodeShim;
  const resolveCmdExe = opts.resolveWindowsCmdExe || resolveWindowsCmdExe;
  const resolved = resolveCmd(cmd, { cwd: opts.cwd, env: opts.env });
  if (!resolved || resolved.blockedCwdShadow || !resolved.path) {
    return { ok: false, error: `Refused to launch ${cmd} from current working directory` };
  }
  if (/\.ps1$/i.test(resolved.path)) {
    // A `.ps1` shim is not directly executable: run it through a trusted PowerShell with `-File`.
    // `pwsh` counts only when it resolved to an ABSOLUTE path; a bare name is never spawned.
    const pwsh = resolveCmd('pwsh', { cwd: opts.cwd, env: opts.env });
    const psExe =
      pwsh && !pwsh.blockedCwdShadow && typeof pwsh.path === 'string' && path.win32.isAbsolute(pwsh.path) && !pwsh.isBatch
        ? pwsh.path
        : (opts.resolveWindowsPowerShellExe || resolveWindowsPowerShellExe)({ cwd: opts.cwd, env: opts.env });
    if (!psExe) return { ok: false, error: 'Could not locate a trusted PowerShell interpreter for a .ps1 shim' };
    return { ok: true, command: psExe, args: ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', resolved.path, ...argv] };
  }
  if (!resolved.isBatch) return { ok: true, command: resolved.path, args: argv };
  const nodeShimScript = resolveShim(resolved.path);
  if (nodeShimScript) {
    return { ok: true, command: opts.execPath || process.execPath, args: [nodeShimScript, ...argv] };
  }
  const cmdExePath = resolveCmdExe({ cwd: opts.cwd, env: opts.env });
  if (!cmdExePath) return { ok: false, error: 'Could not locate a trusted Windows cmd.exe interpreter' };
  try {
    return {
      ok: true,
      command: cmdExePath,
      args: buildSafeCmdBatchArgs(resolved.path, argv),
      windowsVerbatimArguments: true,
    };
  } catch (err) {
    return { ok: false, error: err?.message || String(err) };
  }
}

function spawnSpecFailure(spec) {
  return {
    ok: false,
    exitCode: null,
    signal: null,
    stdout: '',
    stderr: spec.error,
    timedOut: false,
    aborted: false,
    durationMs: 0,
  };
}

export function createHmRunner(opts, sandbox, activeChildren, signal) {
  const env = sandbox ? sandbox.env : { ...process.env, NO_COLOR: '1' };
  // Sandbox commands NEVER run from the repository checkout: cwd stays inside the fixture
  const cwd = sandbox ? sandbox.workDir || sandbox.homeDir : undefined;

  const runLocal = (cmd, cmdArgs, spawnOpts) => {
    const spec = buildLocalSpawnSpec(cmd, cmdArgs, { cwd, env });
    if (!spec.ok) return Promise.resolve(spawnSpecFailure(spec));
    return spawnCapture(spec.command, spec.args, {
      ...spawnOpts,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  };

  const runHm = async (hmArgs, runOpts = {}) => {
    const timeoutMs = runOpts.timeoutMs || opts.timeoutMs || DEFAULT_CMD_TIMEOUT_MS;
    const spawnOpts = { env, cwd, timeoutMs, activeChildren, signal: runOpts.signal || signal };
    if (opts.target === 'wsl') {
      let wslSpec;
      try {
        wslSpec = buildWslCommandArgs(opts.distro, hmArgs);
      } catch (err) {
        return spawnSpecFailure({ error: err?.message || String(err) });
      }
      return spawnCapture(wslSpec.command, wslSpec.args, spawnOpts);
    }
    if (opts.usePathHm && opts.target === 'local') {
      return runLocal('hm', hmArgs, spawnOpts);
    }
    return spawnCapture(process.execPath, [opts.hmBin, ...hmArgs], spawnOpts);
  };

  // Read-only backup listing for baselines: reads the store in-process, never spawns `hm`
  // (the CLI path runs legacy-directory migration). Not available for WSL targets.
  const listBackupsReadOnly = async () => {
    if (opts.target === 'wsl') return { ok: false, skipped: true, snapshots: [], error: 'no read-only backup listing for WSL targets' };
    try {
      const res = listBackupSnapshots(sandbox ? { backupDir: sandbox.hmBackupDir } : {});
      if (!res?.ok) return { ok: false, skipped: false, snapshots: [], scanErrors: [], error: res?.error || 'backup store unreadable' };
      // `scanErrors` (corrupt or unreadable manifests) separates a damaged store from an empty one
      const scanErrors = Array.isArray(res.scanErrors) ? res.scanErrors : [];
      return { ok: true, skipped: false, snapshots: res.snapshots || [], scanErrors, error: null };
    } catch (err) {
      return { ok: false, skipped: false, snapshots: [], scanErrors: [], error: err?.message || String(err) };
    }
  };

  // An explicit --timeout is a hard per-command limit for probes too
  const probeTimeoutMs = opts.timeoutExplicit && opts.timeoutMs ? opts.timeoutMs : DEFAULT_PROBE_TIMEOUT_MS;

  const probeBinaryVersion = async (harness) => {
    let cmdCandidate = harness?.activePath || (Array.isArray(harness?.commands) ? harness.commands[0] : null);
    if (!cmdCandidate || typeof cmdCandidate !== 'string') {
      return { ok: false, version: null, exitCode: null, error: 'No executable path or command' };
    }
    if (sandbox) {
      // NEVER execute a host harness from --sandbox: only an executable inside the fixture is probed
      cmdCandidate = resolveSandboxProbePath(cmdCandidate, sandbox);
      if (!cmdCandidate) {
        return { ok: false, skipped: true, version: null, exitCode: null, error: 'not probed: executable resolves outside the sandbox fixture' };
      }
    }
    if (opts.target === 'wsl') {
      let wslSpec;
      try {
        wslSpec = buildWslCommandArgs(opts.distro, ['--version'], cmdCandidate);
      } catch (err) {
        return { ok: false, version: null, exitCode: null, error: err?.message || String(err) };
      }
      const res = await spawnCapture(wslSpec.command, wslSpec.args, { env, cwd, timeoutMs: probeTimeoutMs, activeChildren, signal });
      const ver = extractVersionString(`${res.stdout}\n${res.stderr}`);
      return { ok: res.ok && Boolean(ver), version: ver, exitCode: res.exitCode, error: res.ok ? null : (res.stderr || `exit ${res.exitCode}`).trim() };
    }
    const res = await runLocal(cmdCandidate, ['--version'], { env, cwd, timeoutMs: probeTimeoutMs, activeChildren, signal });
    const ver = extractVersionString(`${res.stdout}\n${res.stderr}`);
    return { ok: res.ok && Boolean(ver), version: ver, exitCode: res.exitCode, error: res.ok ? null : (res.stderr || `exit ${res.exitCode}`).trim() };
  };

  // Does `p` exist on the target? An unknown answer counts as "exists", so the target must be captured.
  const pathExists = async (p) => {
    if (typeof p !== 'string' || !p.trim()) return false;
    if (opts.target !== 'wsl') return Boolean(lstatSafe(p));
    try {
      const wslSpec = buildWslCommandArgs(opts.distro, ['-e', p], 'test');
      const res = await spawnCapture(wslSpec.command, wslSpec.args, { env, cwd, timeoutMs: probeTimeoutMs, activeChildren, signal });
      return !(res.exitCode === 1 && !res.timedOut && !res.aborted);
    } catch {
      return true;
    }
  };

  // Does a legacy `harness-manager` directory exist on the target? The first `hm` command that loads
  // config migrates it, which would change disk BEFORE the safety snapshot. Read-only; `pending: null`
  // means unknown. The sandbox fixture is exempt: every migration stays inside the fixture.
  const legacyMigrationPending = async () => {
    if (sandbox) return { pending: false, paths: [] };
    if (opts.target === 'wsl') {
      try {
        const script = 'test -e "${XDG_CONFIG_HOME:-$HOME/.config}/harness-manager" || test -e "${XDG_CACHE_HOME:-$HOME/.cache}/harness-manager"';
        const wslSpec = buildWslCommandArgs(opts.distro, ['-c', script], 'sh');
        const res = await spawnCapture(wslSpec.command, wslSpec.args, { env, cwd, timeoutMs: probeTimeoutMs, activeChildren, signal });
        if (res.timedOut || res.aborted || (res.exitCode !== 0 && res.exitCode !== 1)) return { pending: null, paths: [], error: `exit ${res.exitCode}` };
        return { pending: res.exitCode === 0, paths: res.exitCode === 0 ? ['~/.config/harness-manager or ~/.cache/harness-manager'] : [] };
      } catch (err) {
        return { pending: null, paths: [], error: err?.message || String(err) };
      }
    }
    const paths = [...new Set([getLegacyConfigDir(), getLegacyCacheDir()])].filter((p) => Boolean(lstatSafe(p)));
    return { pending: paths.length > 0, paths };
  };

  // Run one exact, already-checked command (sandbox Flow 5). The caller supplies env and cwd.
  const runDirect = (command, cmdArgs, runOpts = {}) => {
    const spec = buildLocalSpawnSpec(command, cmdArgs, { cwd: runOpts.cwd, env: runOpts.env });
    if (!spec.ok) return Promise.resolve(spawnSpecFailure(spec));
    return spawnCapture(spec.command, spec.args, {
      env: runOpts.env,
      cwd: runOpts.cwd,
      timeoutMs: runOpts.timeoutMs || DEFAULT_UPDATE_TIMEOUT_MS,
      activeChildren,
      signal: runOpts.signal || signal,
      ...(spec.windowsVerbatimArguments ? { windowsVerbatimArguments: true } : {}),
    });
  };

  return { runHm, probeBinaryVersion, listBackupsReadOnly, pathExists, legacyMigrationPending, runDirect, env, cwd };
}

/**
 * Derive a flow verdict from its checks and findings. A failed MANDATORY check (any check not
 * marked `mandatory: false` or `skipped: true`) always fails the flow.
 */
export function deriveFlowStatus(checks = [], findings = [], opts = {}) {
  const failOnAnyFinding = opts.failOnAnyFinding !== false;
  const mandatoryFailed = (Array.isArray(checks) ? checks : [])
    .filter((c) => c && c.mandatory !== false && c.skipped !== true && c.ok !== true)
    .map((c) => c.name);
  const list = Array.isArray(findings) ? findings : [];
  const findingFail = failOnAnyFinding
    ? list.some((f) => f?.severity !== 'info')
    : list.some((f) => f?.severity === 'critical' || f?.severity === 'high');
  return { status: mandatoryFailed.length > 0 || findingFail ? 'fail' : 'pass', mandatoryFailed };
}

function normalizeBaselineConfig(cfg) {
  if (!cfg || typeof cfg !== 'object') return null;
  return {
    density: typeof cfg.density === 'string' && cfg.density ? cfg.density : null,
    theme: typeof cfg.theme === 'string' && cfg.theme ? cfg.theme : null,
    // Tri-state: only an explicit boolean counts as a known preference
    bugReportEnabled: cfg.bugReportEnabled === true ? true : cfg.bugReportEnabled === false ? false : null,
  };
}

/**
 * Track one attached remote session so restoration runs ONCE, only after interactive mutations
 * started, and only after the in-flight interaction settled.
 */
export function createRemoteSession(getTarget, restoreFn = restoreRemoteSessionSafe) {
  const session = {
    mutationStarted: false,
    inFlight: null,
    restorePromise: null,
    restoreOnce() {
      const target = getTarget();
      if (!target || !session.mutationStarted) return Promise.resolve(null);
      session.restorePromise ??= (async () => {
        try {
          await session.inFlight;
        } catch {}
        return restoreFn(target, 5_000);
      })();
      return session.restorePromise;
    },
  };
  return session;
}

async function runFlowRemoteInteractive(opts, remoteTarget, reportRef, signal, session = createRemoteSession(() => remoteTarget)) {
  const startedAt = Date.now();
  const findings = [];
  const checks = [];
  // An explicit --timeout is the hard limit of every remote request; the defaults apply only without one
  const explicitTimeoutMs = opts.timeoutExplicit && opts.timeoutMs ? opts.timeoutMs : null;
  const reqTimeoutMs = explicitTimeoutMs || Math.min(opts.timeoutMs || 15_000, 30_000);

  if (opts.target !== 'url') {
    return {
      id: 'flow-6-remote-interactive',
      name: 'Live LAN Remote Interactive Flow',
      status: 'skip',
      mutated: false,
      durationMs: Date.now() - startedAt,
      summary: 'Skipped (applies only to --url remote sessions).',
      before: null,
      after: null,
      checks,
      findings,
    };
  }

  let mutated = false;
  let restoreResult = null;
  // Every remote interaction re-checks the abort signal first and is tracked as in-flight
  const rpc = async (method, params = {}, rpcOpts = { timeoutMs: reqTimeoutMs }) => {
    if (signal?.aborted) throw new Error('Aborted before remote interaction');
    const pending = callRemoteNoQuit(remoteTarget, method, params, rpcOpts);
    session.inFlight = pending.catch(() => {});
    return pending;
  };
  let beforeState = null;
  let afterState = null;

  try {
    const info = await rpc('info', {});
    const state = await rpc('state', {});
    const screen = await rpc('screen', {});
    const diagnostics = await rpc('diagnostics', {});

    beforeState = {
      appVersion: info?.appVersion || null,
      readonly: Boolean(info?.readonly),
      activeTab: state?.activeTab || null,
      activeModal: state?.activeModal || null,
      theme: diagnostics?.config?.theme || null,
      screenLines: String(screen?.text || '').split('\n').length,
      doctorSummary: diagnostics?.doctor?.summary || null,
    };
    reportRef.baseline = {
      hmVersion: info?.appVersion ? `hm v${info.appVersion}` : 'unknown',
      remoteInfo: beforeState,
      config: diagnostics?.config || null,
      environment: normalizeBaselineEnvironment(diagnostics?.environment),
      doctorSummary: diagnostics?.doctor?.summary || null,
    };

    const hasScreen = String(screen?.text || '').trim().length > 0;
    checks.push({ name: 'remote-info-state-screen', ok: Boolean(info?.ok !== false && hasScreen) });
    if (!hasScreen) {
      findings.push({
        id: 'remote-empty-screen',
        flow: 'remote-interactive',
        severity: 'high',
        code: 'REMOTE_EMPTY_SCREEN',
        target: 'remote',
        title: 'Attached remote TUI returned an empty screen frame',
        detail: 'hm remote screen returned empty text from live session.',
      });
    }

    if (opts.dryRun || !opts.liveMutate) {
      return {
        id: 'flow-6-remote-interactive',
        name: 'Live LAN Remote Interactive Flow',
        status: findings.length === 0 ? 'pass' : 'fail',
        mutated: false,
        durationMs: Date.now() - startedAt,
        summary: 'Dry-run: verified remote info, state, screen, and diagnostics without sending interactive keys.',
        before: beforeState,
        after: beforeState,
        checks,
        findings,
      };
    }

    if (info?.readonly) {
      return {
        id: 'flow-6-remote-interactive',
        name: 'Live LAN Remote Interactive Flow',
        status: findings.length === 0 ? 'pass' : 'fail',
        mutated: false,
        durationMs: Date.now() - startedAt,
        summary: 'Remote session is read-only; verified info, state, screen, and diagnostics.',
        before: beforeState,
        after: beforeState,
        checks,
        findings,
      };
    }

    if (signal?.aborted) throw new Error('Aborted');

    // 1. Theme preview + Esc revert
    // The ACTIVE theme is what the TUI paints, so it is read from the ANSI frame palette. The saved
    // `config.theme` only proves that the preview was not persisted.
    const paletteOf = async () => themePaletteSignature((await rpc('screen', { ansi: true }))?.text);
    const themeBefore = diagnostics?.config?.theme || null;
    const paletteBefore = await paletteOf();
    // Restoration is armed only now, right before the first request that changes the session
    mutated = true;
    session.mutationStarted = true;
    await rpc('action', { action: 'open-modal', value: 'theme' });
    const themeOpenState = await rpc('state', {});
    const themeOpened = themeOpenState?.activeModal === 'theme';
    let palettePreviewStart = null;
    let palettePreview = null;
    if (themeOpened) {
      palettePreviewStart = await paletteOf();
      await rpc('key', { key: 'down' });
      palettePreview = await paletteOf();
      // On the LAST list entry `down` selects nothing new: go up to reach a different theme
      if (palettePreviewStart && palettePreview === palettePreviewStart) {
        await rpc('key', { key: 'up' });
        palettePreview = await paletteOf();
      }
      await rpc('key', { key: 'escape' });
    }
    const themeAfterState = await rpc('state', {});
    const diagAfterTheme = await rpc('diagnostics', {});
    const themeAfter = diagAfterTheme?.config?.theme || null;
    const paletteAfter = await paletteOf();
    const paletteObservable = Boolean(paletteBefore && paletteAfter);
    const previewChanged = Boolean(palettePreviewStart && palettePreview && palettePreviewStart !== palettePreview);
    const activeThemeReverted = paletteObservable ? paletteBefore === paletteAfter : null;
    const themeReverted =
      themeAfterState?.activeModal === null && (!themeBefore || themeBefore === themeAfter) && activeThemeReverted !== false;
    checks.push({ name: 'remote-theme-modal-is-theme', ok: themeOpened, openedModal: themeOpenState?.activeModal ?? null });
    checks.push({ name: 'remote-theme-preview-escape-revert', ok: themeOpened && themeReverted });
    // Informational when the session returns no ANSI colors (nothing to compare)
    checks.push({ name: 'remote-active-theme-observed', ok: paletteObservable, mandatory: false });
    // With distinguishable ANSI colors, selecting a different theme MUST change the painted palette
    const previewObservable = Boolean(themeOpened && palettePreviewStart);
    checks.push({
      name: 'remote-theme-preview-applied',
      ok: previewChanged,
      ...(previewObservable ? {} : { mandatory: false, skipped: true, reason: 'session returned no ANSI colors to compare' }),
    });
    if (previewObservable && !previewChanged) {
      findings.push({
        id: 'remote-theme-preview-not-applied',
        flow: 'remote-interactive',
        severity: 'medium',
        code: 'REMOTE_THEME_PREVIEW_NOT_APPLIED',
        target: 'remote',
        title: 'Remote TUI theme preview did not change the painted palette',
        detail: 'Selecting a different theme in the theme modal (down, then up from the last entry) left the ANSI palette unchanged.',
      });
    }
    if (!themeOpened || !themeReverted) {
      findings.push({
        id: 'remote-theme-revert-failed',
        flow: 'remote-interactive',
        severity: 'high',
        code: 'REMOTE_THEME_REVERT_FAILED',
        target: 'remote',
        title: themeOpened
          ? 'Remote TUI theme preview did not cleanly revert on Escape'
          : 'Remote TUI did not open the theme modal for the preview check',
        detail: `openedModal=${themeOpenState?.activeModal ?? null}, modalAfter=${themeAfterState?.activeModal}, themeBefore=${themeBefore}, themeAfter=${themeAfter}, activeThemeReverted=${activeThemeReverted}, previewChanged=${previewChanged}.`,
      });
    }

    // 2. Help modal open + Esc dismiss
    await rpc('action', { action: 'open-modal', value: 'help' });
    const helpOpen = await rpc('state', {});
    // Escape goes ONLY to the help modal: with no modal (or another one) it acts on the session itself
    const helpOpened = helpOpen?.activeModal === 'help';
    let helpClosed = helpOpen;
    if (helpOpened) {
      await rpc('key', { key: 'escape' });
      helpClosed = await rpc('state', {});
    }
    const modalOk = helpOpened && helpClosed?.activeModal === null;
    checks.push({ name: 'remote-modal-open-dismiss', ok: modalOk });
    if (!modalOk) {
      findings.push({
        id: 'remote-modal-dismiss-failed',
        flow: 'remote-interactive',
        severity: 'medium',
        code: 'REMOTE_MODAL_DISMISS_FAILED',
        target: 'remote',
        title: 'Remote TUI help modal failed to open or dismiss cleanly',
        detail: `openModal=${helpOpen?.activeModal}, afterEscape=${helpClosed?.activeModal}.`,
      });
    }

    // 3. Refresh + wait idle
    await rpc('action', { action: 'refresh' }, { timeoutMs: explicitTimeoutMs || Math.max(reqTimeoutMs, 30_000) });
    // The server-side wait ends before the request limit, so a slow session reports `matched: false`
    const waitRes = await rpc(
      'wait',
      { idle: true, timeoutMs: explicitTimeoutMs ? Math.max(100, Math.floor(explicitTimeoutMs * 0.75)) : 15_000 },
      { timeoutMs: explicitTimeoutMs || 20_000 }
    );
    checks.push({ name: 'remote-refresh-idle', ok: Boolean(waitRes?.matched) });
    if (!waitRes?.matched) {
      findings.push({
        id: 'remote-refresh-timeout',
        flow: 'remote-interactive',
        severity: 'medium',
        code: 'REMOTE_REFRESH_TIMEOUT',
        target: 'remote',
        title: 'Remote TUI did not settle to idle after refresh',
        detail: `wait --idle timed out after ${waitRes?.elapsedMs ?? 0}ms.`,
      });
    }

    // 4. Doctor tab check + restore tab 1 (skipped cleanly when Simple View hides the Doctor tab)
    const preDocState = await rpc('state', {});
    const visibleTabIds = Array.isArray(preDocState?.visibleTabs) ? preDocState.visibleTabs.map((t) => t?.id) : null;
    if (visibleTabIds && !visibleTabIds.includes('doctor')) {
      checks.push({ name: 'remote-doctor-tab', ok: true, skipped: true, mandatory: false, reason: 'Doctor tab is hidden in the current view' });
    } else {
      await rpc('action', { action: 'tab', value: 'doctor' });
      const docTabState = await rpc('state', {});
      const docTabScreen = await rpc('screen', {});
      const docTabOk = docTabState?.activeTab === 'doctor' && String(docTabScreen?.text || '').trim().length > 0;
      checks.push({ name: 'remote-doctor-tab', ok: docTabOk });
      if (!docTabOk) {
        findings.push({
          id: 'remote-doctor-tab-failed',
          flow: 'remote-interactive',
          severity: 'medium',
          code: 'REMOTE_DOCTOR_TAB_FAILED',
          target: 'remote',
          title: 'Remote TUI failed to switch to Doctor tab cleanly',
          detail: `activeTab=${docTabState?.activeTab}, screenLen=${String(docTabScreen?.text || '').length}.`,
        });
      }
    }
  } catch (err) {
    findings.push({
      id: 'remote-flow-error',
      flow: 'remote-interactive',
      severity: 'high',
      code: 'REMOTE_FLOW_ERROR',
      target: 'remote',
      title: 'Live LAN remote interactive flow encountered an error',
      detail: err?.message || String(err),
    });
  } finally {
    // Read-only runs (dry-run, read-only session, failure before the first key) never send keys:
    // `restoreOnce` is a no-op until interactive mutations started, and it runs at most once.
    restoreResult = await session.restoreOnce();
    if (restoreResult) {
      checks.push({ name: 'remote-session-restored', ok: restoreResult.restored === true });
      if (!restoreResult.restored) {
        findings.push({
          id: 'remote-restore-failed',
          flow: 'remote-interactive',
          severity: 'high',
          code: 'REMOTE_RESTORE_FAILED',
          target: 'remote',
          title: 'Remote TUI session was not restored to Tab 1 with modals dismissed',
          detail: `rpcFailed=${Boolean(restoreResult.rpcFailed)}, activeTab=${restoreResult.activeTab}, activeModal=${restoreResult.activeModal}.`,
        });
      }
    }
    try {
      // Read-only end-state capture (direct call: allowed after abort because it sends no keys)
      const endState = await callRemoteNoQuit(remoteTarget, 'state', {}, { timeoutMs: 5_000 });
      afterState = {
        activeTab: endState?.activeTab || null,
        activeModal: endState?.activeModal || null,
        loading: Boolean(endState?.loading),
        busy: Boolean(endState?.busy),
      };
    } catch {}
  }

  return {
    id: 'flow-6-remote-interactive',
    name: 'Live LAN Remote Interactive Flow',
    status: deriveFlowStatus(checks, findings).status,
    mutated,
    restore: restoreResult,
    durationMs: Date.now() - startedAt,
    summary:
      deriveFlowStatus(checks, findings).status === 'pass'
        ? 'Verified live remote state, theme preview + Esc revert, modal open/dismiss, refresh, and doctor tab; restored Tab 1.'
        : `Completed with ${findings.length} finding(s); ${
            restoreResult?.restored ? 'restored Tab 1' : mutated ? 'Tab 1 restore NOT verified' : 'no keys sent'
          } without quitting remote session.`,
    before: beforeState,
    after: afterState,
    checks,
    findings,
  };
}

export function buildIssueListArgs() {
  return ['issue', 'list', '--repo', HM_GITHUB_REPO, '--state', 'open', '--limit', '1000', '--json', 'number,title,url,labels,body'];
}

const GH_UNAVAILABLE_ERROR = 'No trusted GitHub CLI (gh) executable found outside the working directory; no gh command was run.';

/** Resolve `gh` through `resolveSafeGhExecutable`: an absolute path outside the CWD, or null. */
function resolveTrustedGh(deps = {}) {
  try {
    const resolved = (deps.resolveGh || resolveSafeGhExecutable)();
    return typeof resolved === 'string' && resolved.trim() && path.isAbsolute(resolved.trim()) ? resolved.trim() : null;
  } catch {
    return null;
  }
}

export async function fetchOpenGitHubIssues(activeChildren, signal, deps = {}) {
  const run = deps.spawnCapture || spawnCapture;
  const gh = resolveTrustedGh(deps);
  if (!gh) return { ok: false, issues: [], ghUnavailable: true, error: GH_UNAVAILABLE_ERROR };
  const baseArgs = buildIssueListArgs();
  // `gh issue list` paginates internally up to --limit. The second, searched query catches
  // signature-bearing issues that fall outside the first page window on a busy tracker.
  const [listRes, searchRes] = await Promise.all([
    run(gh, baseArgs, { timeoutMs: 30_000, activeChildren, signal }),
    run(gh, [...baseArgs, '--search', 'live-e2e in:title,body'], { timeoutMs: 30_000, activeChildren, signal }),
  ]);
  if (!listRes.ok) {
    return { ok: false, issues: [], error: (listRes.stderr || listRes.errorMessage || `exit ${listRes.exitCode}`).trim() };
  }
  const parsed = parseJsonSafe(listRes.stdout);
  if (!parsed.ok || !Array.isArray(parsed.data)) {
    return { ok: false, issues: [], error: parsed.error || 'Unexpected gh issue list output' };
  }
  // Signature dedup depends on the searched page too: a failed search is a lookup failure
  const searched = searchRes.ok ? parseJsonSafe(searchRes.stdout) : null;
  if (!searched?.ok || !Array.isArray(searched.data)) {
    return {
      ok: false,
      issues: [],
      error: (searchRes.stderr || searchRes.errorMessage || searched?.error || `exit ${searchRes.exitCode}`).trim(),
    };
  }
  const byNumber = new Map();
  for (const issue of [...parsed.data, ...searched.data]) {
    if (issue && !byNumber.has(issue.number)) byNumber.set(issue.number, issue);
  }
  return { ok: true, issues: [...byNumber.values()], error: null };
}

export async function fileGitHubBugDraft(draft, activeChildren, signal, deps = {}) {
  const run = deps.spawnCapture || spawnCapture;
  const gh = resolveTrustedGh(deps);
  if (!gh) return { ok: false, url: null, ghUnavailable: true, error: GH_UNAVAILABLE_ERROR };
  const args = [
    'issue',
    'create',
    '--repo',
    HM_GITHUB_REPO,
    '--title',
    draft.title,
    '--body',
    draft.body,
    '--label',
    'type: bug',
  ];
  const res = await run(gh, args, { timeoutMs: 25_000, activeChildren, signal });
  if (!res.ok) {
    return { ok: false, url: null, error: (res.stderr || res.errorMessage || `exit ${res.exitCode}`).trim() };
  }
  const url = String(res.stdout || '').trim().split(/\r?\n/).pop() || null;
  return { ok: true, url, error: null };
}

/**
 * Execute the full E2E live-mutating test suite according to parsed CLI options.
 */
export async function runLiveMutateSuite(opts, deps = {}) {
  const startedAt = new Date().toISOString();
  const activeChildren = new Set();
  const abortController = new AbortController();
  const extraSecrets = [];
  if (typeof process.env.HM_REMOTE_TOKEN === 'string' && process.env.HM_REMOTE_TOKEN.trim()) {
    extraSecrets.push(process.env.HM_REMOTE_TOKEN.trim());
  }

  let sandbox = null;
  let remoteTarget = null;
  let pendingConfigRevert = null;
  let hmRunner = null;
  let teardownRunning = false;
  let inFlightConfigWrite = null;
  let configRollbackPromise = null;
  const remoteSession = createRemoteSession(() => remoteTarget);

  // Roll back a pending config mutation: wait for the interrupted write to settle, then revert and
  // VERIFY with a fresh bounded signal (the suite signal is already aborted on SIGINT/SIGTERM).
  const rollbackConfig = () => {
    if (!pendingConfigRevert || !hmRunner) return Promise.resolve({ ok: true, attempted: false, observed: null });
    configRollbackPromise ??= (async () => {
      const { key, value } = pendingConfigRevert;
      try {
        await inFlightConfigWrite;
      } catch {}
      const rollbackAbort = new AbortController();
      const timer = setTimeout(() => rollbackAbort.abort(), 25_000);
      timer.unref?.();
      let ok = false;
      let observed = null;
      try {
        const revertRes = await hmRunner.runHm(['config', key, value, '--json'], { timeoutMs: 10_000, signal: rollbackAbort.signal });
        const verifyRes = await hmRunner.runHm(['config', '--json'], { timeoutMs: 10_000, signal: rollbackAbort.signal });
        observed = parseJsonSafe(verifyRes.stdout).data?.config?.[key] ?? null;
        ok = Boolean(revertRes.ok && verifyRes.ok && observed === value);
      } catch {
      } finally {
        clearTimeout(timer);
      }
      if (ok) pendingConfigRevert = null;
      report.configRollback = { attempted: true, ok, key, expected: value, observed };
      return { ok, attempted: true, observed };
    })();
    return configRollbackPromise;
  };

  const performEmergencyTeardown = async () => {
    if (teardownRunning) return;
    teardownRunning = true;
    // The abort is the ONE stop request: each `spawnCapture` owns its child and stops it once.
    // A second signal here made `hm` force-exit in the middle of its own cleanup.
    abortController.abort();
    await rollbackConfig();
    await remoteSession.restoreOnce();
    // The fixture is removed by the suite's outer `finally`, after the stopped operation settles:
    // a child that still writes or holds its lock must not lose its directory first.
  };
  if (typeof deps.onTeardownHandle === 'function') deps.onTeardownHandle(performEmergencyTeardown);

  const onSignal = (sigName) => {
    abortController.abort();
    process.exitCode = sigName === 'SIGTERM' ? 143 : 130;
    void performEmergencyTeardown();
  };

  const installSignals = deps.installSignals !== false;
  if (installSignals) {
    process.on('SIGINT', onSignal);
    process.on('SIGTERM', onSignal);
  }

  /** @type {any} */
  const report = {
    schemaVersion: 1,
    ok: false,
    mode: opts.liveMutate ? 'live-mutate' : 'dry-run',
    dryRun: Boolean(opts.dryRun),
    liveMutate: Boolean(opts.liveMutate),
    startedAt,
    finishedAt: null,
    target: {
      mode: opts.target,
      platform: process.platform,
      arch: process.arch,
      nodeVersion: process.version,
      ...(opts.distro ? { distro: opts.distro } : {}),
      ...(opts.url ? { url: opts.url } : {}),
    },
    baseline: null,
    precheck: {
      required: Boolean(opts.liveMutate && opts.target !== 'url'),
      ok: false,
      abortedBeforeMutation: false,
      backupId: null,
      verifiedInList: false,
      error: null,
    },
    flows: [],
    findings: [],
    bugFiling: null,
    bundle: null,
  };

  try {
    if (opts.target === 'sandbox') {
      // --dry-run never creates or seeds anything inside a user-provided --sandbox-dir
      sandbox = createSandboxFixture(opts.sandboxDir, { preview: !opts.liveMutate });
      report.target.sandboxRoot = sandbox.root;
      if (sandbox.preview) report.target.sandboxPreviewOf = sandbox.previewOf;
    }

    if (opts.target === 'url') {
      if (opts.tokenFile) {
        try {
          extraSecrets.push(readTokenFromFile(opts.tokenFile));
        } catch {}
      }
      remoteTarget = resolveRemoteTarget({
        url: opts.url,
        tokenFile: opts.tokenFile,
        caFile: opts.caFile,
      });
      if (remoteTarget?.token) extraSecrets.push(remoteTarget.token);
    }

    hmRunner = deps.hmRunner || createHmRunner(opts, sandbox, activeChildren, abortController.signal);

    // ── URL Remote Mode ───────────────────────────────────────────────────────
    if (opts.target === 'url') {
      report.precheck.ok = true;
      const remoteFlow = await runFlowRemoteInteractive(opts, remoteTarget, report, abortController.signal, remoteSession);
      report.flows.push(remoteFlow);
      report.findings.push(...remoteFlow.findings);
    } else {
      // ── Read-Only Baseline (local / wsl / sandbox) ──────────────────────────
      // Before the safety backup exists (and for the whole of --dry-run) only strictly read-only
      // paths run: `hm --version`, `hm bug-report --json` (no legacy migration, no cache writes),
      // and an in-process read of the backup store. `hm status|doctor|config|backup list` run
      // legacy migration and write caches, so they wait until the safety snapshot is verified.
      const [verRes, diagRes, roBackups] = await Promise.all([
        hmRunner.runHm(['--version']),
        hmRunner.runHm(['bug-report', '--json']),
        typeof hmRunner.listBackupsReadOnly === 'function'
          ? hmRunner.listBackupsReadOnly()
          : Promise.resolve({ ok: false, skipped: true, snapshots: [], error: 'read-only backup listing unavailable' }),
      ]);

      const hmVersion = String(verRes.stdout || '').trim() || 'unknown';
      const diagJson = parseJsonSafe(diagRes.stdout);
      const diag = diagRes.ok && diagJson.ok && diagJson.data?.diagnostics ? diagJson.data.diagnostics : null;

      // Harness and doctor views derived from the read-only diagnostics summary (dry-run only)
      let baselineStatus = {
        ok: Boolean(diag?.harnesses),
        data: diag?.harnesses
          ? {
              harnesses: (Array.isArray(diag.harnesses.items) ? diag.harnesses.items : []).map((it) => ({
                id: it.id,
                installed: true,
                shimOnly: false,
                installedVersion: it.version || null,
                latestVersion: it.latestVersion || null,
                updateStatus: it.updateStatus || null,
                health: it.health || null,
                // Eligibility fields are kept when the summary carries them; the preview never guesses them
                ignored: it.ignored === true,
                pinnedVersion: it.pinnedVersion || null,
                updateAction: it.updateAction && typeof it.updateAction === 'object' ? it.updateAction : null,
                latestCheckFailed: it.latestCheckFailed === true,
                fromReadOnlySummary: true,
              })),
            }
          : null,
      };
      let baselineDoctor = {
        ok: Boolean(diag?.doctor),
        data: diag?.doctor ? { summary: diag.doctor.summary || null, items: [] } : null,
      };

      report.baseline = {
        hmVersion,
        versionExitCode: verRes.exitCode,
        readOnlyDiagnosticsOk: Boolean(diag),
        installedHarnessCount: Number.isFinite(diag?.harnesses?.installed) ? diag.harnesses.installed : 0,
        doctorSummary: diag?.doctor?.summary || null,
        config: normalizeBaselineConfig(diag?.config),
        environment: normalizeBaselineEnvironment(diag?.environment),
        backupCount: roBackups.ok ? roBackups.snapshots.length : null,
        backupScanErrorCount: roBackups.ok && Array.isArray(roBackups.scanErrors) ? roBackups.scanErrors.length : null,
      };

      // ── Pre-Mutation Safety Snapshot (mandatory before ANY live mutation) ──
      let precheckBackupId = null;
      // Manifest of the verified safety snapshot and the active config path (both set in live runs)
      let safetySnapshot = null;
      let activeConfigPath = null;
      const targetExists = async (p) =>
        typeof hmRunner.pathExists === 'function' ? Boolean(await hmRunner.pathExists(p)) : opts.target === 'wsl' ? true : Boolean(lstatSafe(p));
      // Coverage of the EXISTING mutation targets by the safety snapshot; checked before the first write
      const checkSnapshotCoverage = async (targets) => {
        const existing = [];
        for (const t of targets) {
          if (typeof t.path !== 'string' || !t.path.trim() || (await targetExists(t.path))) existing.push(t);
        }
        return verifySnapshotCoverage(safetySnapshot, existing, opts.target === 'wsl' ? { platform: 'linux' } : {});
      };
      const uncapturedDetail = (cov) => cov.uncaptured.map((u) => `${u.label}: ${u.path || '(unknown path)'} — ${u.reason}`).join('; ').slice(0, 600);
      if (opts.liveMutate) {
        // A pending legacy-directory migration would run inside `hm backup create`, BEFORE the snapshot
        // exists: refuse without starting `hm`, so "aborted before mutation" stays true.
        const legacy = typeof hmRunner.legacyMigrationPending === 'function' ? await hmRunner.legacyMigrationPending() : { pending: false, paths: [] };
        report.precheck.legacyMigrationPending = legacy.pending;
        const createRes =
          legacy.pending === false
            ? await hmRunner.runHm(['backup', 'create', '--note', 'live-mutate-precheck', '--json'])
            : {
                ok: false,
                exitCode: null,
                stdout: '',
                stderr: `refused before running hm: ${legacy.pending === null ? `could not check for a legacy harness-manager directory (${legacy.error || 'unknown'})` : `a legacy harness-manager directory exists (${legacy.paths.join(', ')})`}; hm migrates it before the safety snapshot. Run hm once outside this suite, then start the run again.`,
                durationMs: 0,
              };
        const createJson = parseJsonSafe(createRes.stdout);
        const snapId = createJson.ok && createJson.data?.ok === true ? createJson.data?.snapshot?.id : null;
        if (!createRes.ok || !snapId) {
          const errMsg = `Pre-mutation backup create failed (exit ${createRes.exitCode}): ${createRes.stderr || createJson.error || createRes.stdout || 'unknown error'}`.trim();
          report.precheck.ok = false;
          report.precheck.abortedBeforeMutation = true;
          report.precheck.error = errMsg;
          report.findings.push({
            id: 'precheck-backup-create-failed',
            flow: 'precheck',
            severity: 'critical',
            code: 'PRECHECK_BACKUP_FAILED',
            target: 'backup',
            title: 'Pre-mutation safety backup creation failed; aborted before any live mutation',
            detail: errMsg,
          });
          report.flows.push({
            id: 'flow-1-backup-lifecycle',
            name: 'Backup Lifecycle',
            status: 'fail',
            mutated: false,
            durationMs: createRes.durationMs || 0,
            summary: 'Aborted: pre-mutation backup snapshot failed.',
            before: { backupCount: report.baseline.backupCount },
            after: null,
            checks: [{ name: 'backup-create', ok: false }],
            findings: [...report.findings],
          });
          report.ok = false;
          report.finishedAt = new Date().toISOString();
          return finalizeReport(opts, report, extraSecrets, activeChildren, abortController.signal, deps);
        }

        const verifyListRes = await hmRunner.runHm(['backup', 'list', '--json']);
        const verifyListJson = parseJsonSafe(verifyListRes.stdout);
        const foundInList = Boolean(
          verifyListRes.ok &&
            verifyListJson.ok &&
            Array.isArray(verifyListJson.data?.snapshots) &&
            verifyListJson.data.snapshots.some((s) => s.id === snapId)
        );
        if (!foundInList) {
          const errMsg = `Pre-mutation backup "${snapId}" was not found in hm backup list --json; aborting before any live mutation.`;
          report.precheck.ok = false;
          report.precheck.abortedBeforeMutation = true;
          report.precheck.backupId = snapId;
          report.precheck.verifiedInList = false;
          report.precheck.error = errMsg;
          report.findings.push({
            id: 'precheck-backup-not-listed',
            flow: 'precheck',
            severity: 'critical',
            code: 'PRECHECK_BACKUP_UNVERIFIED',
            target: 'backup',
            title: 'Pre-mutation safety backup missing from backup list; aborted before mutation',
            detail: errMsg,
          });
          report.flows.push({
            id: 'flow-1-backup-lifecycle',
            name: 'Backup Lifecycle',
            status: 'fail',
            mutated: true,
            durationMs: (createRes.durationMs || 0) + (verifyListRes.durationMs || 0),
            summary: 'Aborted: pre-mutation backup ID missing from backup list.',
            before: { backupCount: report.baseline.backupCount },
            after: { backupId: snapId, verifiedInList: false },
            checks: [
              { name: 'backup-create', ok: true },
              { name: 'backup-list-contains-id', ok: false },
            ],
            findings: [...report.findings],
          });
          report.ok = false;
          report.finishedAt = new Date().toISOString();
          return finalizeReport(opts, report, extraSecrets, activeChildren, abortController.signal, deps);
        }

        precheckBackupId = snapId;
        report.precheck.ok = true;
        report.precheck.backupId = snapId;
        report.precheck.verifiedInList = true;
        if (report.baseline.backupCount === null) {
          report.baseline.backupCount = Math.max(0, verifyListJson.data.snapshots.length - 1);
        }

        // Full baseline scans run only now that the safety snapshot exists
        const [statusRes, doctorRes, configRes] = await Promise.all([
          hmRunner.runHm(['status', '--json']),
          hmRunner.runHm(['doctor', '--json']),
          hmRunner.runHm(['config', '--json']),
        ]);
        const statusJson = parseJsonSafe(statusRes.stdout);
        const doctorJson = parseJsonSafe(doctorRes.stdout);
        const configJson = parseJsonSafe(configRes.stdout);
        baselineStatus = { ok: Boolean(statusRes.ok && statusJson.ok), data: statusJson.data || null };
        baselineDoctor = { ok: Boolean(doctorRes.ok && doctorJson.ok), data: doctorJson.data || null };
        if (Array.isArray(baselineStatus.data?.harnesses)) {
          report.baseline.installedHarnessCount = baselineStatus.data.harnesses.filter((h) => h.installed).length;
        }
        if (baselineDoctor.data?.summary) report.baseline.doctorSummary = baselineDoctor.data.summary;
        // Live config baseline is authoritative: a failed `hm config --json` leaves it unknown
        report.baseline.config = configRes.ok && configJson.ok ? normalizeBaselineConfig(configJson.data?.config) : null;
        const reportedConfigPath = configRes.ok && configJson.ok && typeof configJson.data?.path === 'string' ? configJson.data.path.trim() : '';
        activeConfigPath = reportedConfigPath || (sandbox ? path.join(sandbox.hmConfigDir, 'config.json') : null);
      } else {
        report.precheck.ok = Boolean(roBackups.ok || roBackups.skipped);
      }

      // ── Flow 1: Backup Lifecycle ────────────────────────────────────────────
      {
        const t0 = Date.now();
        const flowFindings = [];
        const checks = [];
        if (opts.liveMutate && precheckBackupId) {
          checks.push({ name: 'backup-create', ok: true });
          checks.push({ name: 'backup-list-contains-id', ok: true });
          const showRes = await hmRunner.runHm(['backup', 'show', precheckBackupId, '--json']);
          const showJson = parseJsonSafe(showRes.stdout);
          const showOk = Boolean(showRes.ok && showJson.ok && showJson.data?.ok === true && showJson.data?.snapshot?.id === precheckBackupId);
          checks.push({ name: 'backup-show', ok: showOk });
          if (showOk) safetySnapshot = showJson.data.snapshot;
          if (!showOk) {
            flowFindings.push({
              id: 'backup-show-failed',
              flow: 'backup-lifecycle',
              severity: 'high',
              code: 'BACKUP_SHOW_FAILED',
              target: 'backup',
              title: `hm backup show ${precheckBackupId} failed`,
              detail: (showRes.stderr || showJson.error || `exit ${showRes.exitCode}`).trim(),
            });
          }

          const diffRes = await hmRunner.runHm(['backup', 'diff', precheckBackupId, '--json']);
          const diffJson = parseJsonSafe(diffRes.stdout);
          const diffHasNonErrorChanges = diffRes.exitCode === 1 && diffJson.data?.hasDifferences === true;
          const diffOk = Boolean((diffRes.ok || diffHasNonErrorChanges) && diffJson.ok && diffJson.data?.ok === true && diffJson.data?.hasErrors === false);
          checks.push({ name: 'backup-diff', ok: diffOk });
          if (!diffOk) {
            flowFindings.push({
              id: 'backup-diff-failed',
              flow: 'backup-lifecycle',
              severity: 'high',
              code: 'BACKUP_DIFF_FAILED',
              target: 'backup',
              title: `hm backup diff ${precheckBackupId} failed`,
              detail: (diffRes.stderr || diffJson.error || `exit ${diffRes.exitCode}`).trim(),
            });
          }

          report.flows.push({
            id: 'flow-1-backup-lifecycle',
            name: 'Backup Lifecycle',
            status: deriveFlowStatus(checks, flowFindings).status,
            mutated: true,
            durationMs: Date.now() - t0,
            summary:
              deriveFlowStatus(checks, flowFindings).status === 'pass'
                ? `Created & verified snapshot ${precheckBackupId} via list, show, and diff.`
                : `Backup lifecycle verification had ${flowFindings.length} failure(s).`,
            before: { backupCount: report.baseline.backupCount },
            after: {
              backupId: precheckBackupId,
              entryCount: showJson.data?.snapshot?.entries?.length ?? null,
              diffFiles: Array.isArray(diffJson.data?.files) ? diffJson.data.files.length : null,
            },
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);

          // The safety snapshot must be readable before ANY further mutation (Flow 2 onward)
          if (!showOk || !diffOk) {
            const errMsg = `Safety snapshot "${precheckBackupId}" failed read verification (backup show ok=${showOk}, backup diff ok=${diffOk}); aborted before further live mutation.`;
            report.precheck.ok = false;
            report.precheck.abortedAfterBackupVerification = true;
            report.precheck.error = errMsg;
            report.findings.push({
              id: 'precheck-backup-unreadable',
              flow: 'precheck',
              severity: 'critical',
              code: 'PRECHECK_BACKUP_UNREADABLE',
              target: 'backup',
              title: 'Safety snapshot reported a read error; aborted before Flow 2',
              detail: errMsg,
            });
            report.ok = false;
            report.finishedAt = new Date().toISOString();
            return finalizeReport(opts, report, extraSecrets, activeChildren, abortController.signal, deps);
          }
        } else {
          // Dry-run: in-process read-only listing only (no `hm backup` CLI, which runs migration)
          const listSkipped = Boolean(roBackups.skipped);
          const listOk = Boolean(roBackups.ok);
          const scanErrors = Array.isArray(roBackups.scanErrors) ? roBackups.scanErrors : [];
          const manifestsOk = scanErrors.length === 0;
          checks.push({ name: 'backup-list-readable', ok: listOk, ...(listSkipped ? { skipped: true } : {}) });
          if (listOk && !listSkipped) checks.push({ name: 'backup-manifests-readable', ok: manifestsOk, scanErrorCount: scanErrors.length });
          const dryBackupFindings = [];
          if (!listOk && !listSkipped) {
            dryBackupFindings.push({
              id: 'backup-list-failed',
              flow: 'backup-lifecycle',
              severity: 'high',
              code: 'BACKUP_LIST_FAILED',
              target: 'backup',
              title: 'Backup store could not be read',
              detail: String(roBackups.error || 'backup store unreadable').trim(),
            });
          } else if (listOk && !manifestsOk) {
            dryBackupFindings.push({
              id: 'backup-manifests-unreadable',
              flow: 'backup-lifecycle',
              severity: 'medium',
              code: 'BACKUP_MANIFEST_UNREADABLE',
              target: 'backup',
              title: `Backup store has ${scanErrors.length} corrupt or unreadable snapshot manifest(s)`,
              detail: scanErrors.map((e) => `${e?.path || '(unknown path)'}: ${e?.error || 'unreadable manifest'}`).join('; ').slice(0, 600),
            });
          }
          report.flows.push({
            id: 'flow-1-backup-lifecycle',
            name: 'Backup Lifecycle',
            status: listSkipped ? 'skip' : listOk && manifestsOk ? 'pass' : 'fail',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: listSkipped
              ? 'Dry-run: no read-only backup listing for this target; skipped.'
              : !listOk
              ? 'Dry-run: backup store could not be read.'
              : manifestsOk
              ? `Dry-run: verified backup list (${report.baseline.backupCount} snapshot(s)); no backup created.`
              : `Dry-run: backup list has ${report.baseline.backupCount} readable snapshot(s) and ${scanErrors.length} corrupt manifest(s).`,
            before: { backupCount: report.baseline.backupCount },
            after: { backupCount: report.baseline.backupCount, scanErrorCount: scanErrors.length },
            checks,
            findings: dryBackupFindings,
          });
          report.findings.push(...dryBackupFindings);
        }
      }

      // ── Flow 2: Refresh & Version Consistency ──────────────────────────────
      let latestStatusData = baselineStatus.data || null;
      let freshStatusFailed = false;
      {
        const t0 = Date.now();
        const flowFindings = [];
        const checks = [];
        let mutated = false;

        if (opts.liveMutate && opts.target !== 'sandbox') {
          mutated = true;
          const refreshRes = await hmRunner.runHm(['refresh', '--json']);
          const refreshJson = parseJsonSafe(refreshRes.stdout);
          checks.push({ name: 'hm-refresh', ok: Boolean(refreshRes.ok && refreshJson.ok && refreshJson.data?.ok === true) });
          if (!refreshRes.ok) {
            flowFindings.push({
              id: 'hm-refresh-failed',
              flow: 'refresh-version-consistency',
              severity: 'medium',
              code: 'REFRESH_FAILED',
              target: 'refresh',
              title: `hm refresh --json exited with code ${refreshRes.exitCode}`,
              detail: (refreshRes.stderr || refreshJson.error || refreshRes.stdout || 'refresh failed').trim().slice(0, 300),
            });
          }

          const freshStatusRes = await hmRunner.runHm(['status', '--fresh', '--json']);
          const freshStatusJson = parseJsonSafe(freshStatusRes.stdout);
          checks.push({ name: 'hm-status-fresh', ok: Boolean(freshStatusRes.ok && freshStatusJson.ok) });
          if (freshStatusRes.ok && freshStatusJson.ok) {
            latestStatusData = freshStatusJson.data;
          } else {
            // Never select an update from the stale baseline after a failed fresh scan
            freshStatusFailed = true;
            flowFindings.push({
              id: 'hm-status-fresh-failed',
              flow: 'refresh-version-consistency',
              severity: 'high',
              code: 'STATUS_FRESH_FAILED',
              target: 'status',
              title: `hm status --fresh --json failed (exit ${freshStatusRes.exitCode})`,
              detail: (freshStatusRes.stderr || freshStatusJson.error || 'status failed').trim().slice(0, 300),
            });
          }
        } else {
          checks.push({ name: 'hm-status-baseline', ok: Boolean(baselineStatus.ok) });
        }

        const harnesses = Array.isArray(latestStatusData?.harnesses) ? latestStatusData.harnesses : [];
        const installed = harnesses.filter((h) => h.installed && !h.shimOnly);
        const probeMap = new Map();
        for (const h of installed) {
          if (abortController.signal.aborted) break;
          const hasExecutable = Boolean(h.activePath) || (Array.isArray(h.commands) && h.commands.length > 0);
          // The read-only summary carries no executable path: no binary ran, so this is not a failed probe
          const probe =
            h.fromReadOnlySummary && !hasExecutable
              ? { ok: false, skipped: true, version: null, exitCode: null, error: 'not probed: read-only diagnostics carry no executable path' }
              : await hmRunner.probeBinaryVersion(h);
          probeMap.set(h.id, probe);
        }

        const consistency = checkVersionConsistency(harnesses, probeMap);
        checks.push({ name: 'version-consistency', ok: consistency.ok, checkedCount: consistency.checked.length });
        flowFindings.push(...consistency.findings);
        checks.push({
          name: 'version-probes-verified',
          ok: consistency.unverified.length === 0,
          mandatory: false,
          unverifiedCount: consistency.unverified.length,
        });
        if (consistency.unverified.length > 0) {
          flowFindings.push({
            id: 'version-probe-unverified',
            flow: 'refresh-version-consistency',
            severity: 'info',
            code: 'VERSION_PROBE_UNVERIFIED',
            target: 'status',
            title: `${consistency.unverified.length} installed harness version(s) could not be verified against the binary`,
            detail: consistency.unverified.map((u) => `${u.id}: ${u.reason}`).join('; ').slice(0, 600),
          });
        }

        // Verdict comes from the mandatory checks (hm refresh, hm status) plus high findings
        const flow2Verdict = deriveFlowStatus(checks, flowFindings, { failOnAnyFinding: false });
        const verifiedCount = consistency.checked.length - consistency.unverified.length;
        report.flows.push({
          id: 'flow-2-refresh-version-consistency',
          name: 'Refresh & Version Consistency',
          status: flow2Verdict.status,
          mutated,
          durationMs: Date.now() - t0,
          summary:
            flow2Verdict.status === 'fail'
              ? flow2Verdict.mandatoryFailed.length > 0
                ? `Mandatory check(s) failed: ${flow2Verdict.mandatoryFailed.join(', ')}; ${consistency.mismatches.length} version/status discrepancy(ies).`
                : `Detected ${consistency.mismatches.length} version/status discrepancy(ies) across ${consistency.checked.length} harness(es).`
              : `Checked ${consistency.checked.length} installed harness(es): ${verifiedCount} verified against the binary, ${consistency.unverified.length} unverified; no contradictions found.`,
          before: { installedCount: report.baseline.installedHarnessCount },
          after: { checked: consistency.checked, mismatches: consistency.mismatches, unverified: consistency.unverified },
          checks,
          findings: flowFindings,
        });
        report.findings.push(...flowFindings);
      }

      // ── Flow 3: Real Config Change + Verified Revert ───────────────────────
      {
        const t0 = Date.now();
        const flowFindings = [];
        const checks = [];
        // Never guess the baseline: mutate only when `hm config --json` returned a recognized density
        const rawDensity = report.baseline?.config?.density ?? null;
        const densityKnown = rawDensity === 'comfortable' || rawDensity === 'compact';
        const baselineDensity = densityKnown ? rawDensity : null;
        const alternateDensity = baselineDensity === 'compact' ? 'comfortable' : 'compact';

        // A config write on a fresh installation CREATES config.json, and a revert cannot remove it
        const configFileAbsent = Boolean(opts.liveMutate && densityKnown && activeConfigPath && !(await targetExists(activeConfigPath)));
        const configCoverage =
          opts.liveMutate && densityKnown && !configFileAbsent ? await checkSnapshotCoverage([{ label: 'active config.json', path: activeConfigPath }]) : null;

        if (!opts.liveMutate) {
          report.flows.push({
            id: 'flow-3-config-change-revert',
            name: 'Config Change & Verified Revert',
            status: 'skip',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: densityKnown
              ? `Dry-run: would toggle density ${baselineDensity} -> ${alternateDensity} -> ${baselineDensity} (zero mutations).`
              : 'Dry-run: baseline density is unknown; a live run would refuse to change it.',
            before: { density: baselineDensity },
            after: { density: baselineDensity },
            checks: [{ name: 'config-readable', ok: report.baseline?.config !== null, mandatory: false }],
            findings: [],
          });
        } else if (!densityKnown) {
          checks.push({ name: 'config-baseline-density-known', ok: false });
          flowFindings.push({
            id: 'config-baseline-unknown',
            flow: 'config-change-revert',
            severity: 'high',
            code: 'CONFIG_BASELINE_UNKNOWN',
            target: 'config',
            title: 'Baseline hm config --json did not return a recognized density; refused to mutate config',
            detail: `Baseline density=${JSON.stringify(rawDensity)} (expected "comfortable" or "compact"); no config change was made.`,
          });
          report.flows.push({
            id: 'flow-3-config-change-revert',
            name: 'Config Change & Verified Revert',
            status: 'fail',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Refused: baseline density is unknown, so an exact revert cannot be guaranteed.',
            before: { density: null },
            after: { density: null },
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);
        } else if (configFileAbsent) {
          report.flows.push({
            id: 'flow-3-config-change-revert',
            name: 'Config Change & Verified Revert',
            status: 'skip',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Skipped: no config.json exists on the target; a config change would create one that a revert cannot remove.',
            before: { density: baselineDensity },
            after: { density: baselineDensity },
            checks: [{ name: 'config-file-exists', ok: false, skipped: true, mandatory: false }],
            findings: [],
          });
        } else if (!configCoverage.ok) {
          const cov = configCoverage;
          checks.push({ name: 'config-target-captured-by-safety-snapshot', ok: false, uncapturedCount: cov.uncaptured.length });
          flowFindings.push({
            id: 'config-target-uncaptured',
            flow: 'config-change-revert',
            severity: 'high',
            code: 'SNAPSHOT_TARGET_UNCAPTURED',
            target: 'config',
            title: 'Safety snapshot did not capture the active config.json; refused to mutate config',
            detail: uncapturedDetail(cov),
          });
          report.flows.push({
            id: 'flow-3-config-change-revert',
            name: 'Config Change & Verified Revert',
            status: 'fail',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Refused: the safety snapshot does not cover the active config.json; no config change was made.',
            before: { density: baselineDensity },
            after: { density: baselineDensity },
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);
        } else {
          checks.push({ name: 'config-target-captured-by-safety-snapshot', ok: true });
          let afterChangeDensity = null;
          let afterRevertDensity = null;
          let mutated = false;
          try {
            pendingConfigRevert = { key: 'density', value: baselineDensity };
            mutated = true;
            inFlightConfigWrite = hmRunner.runHm(['config', 'density', alternateDensity, '--json']);
            const setRes = await inFlightConfigWrite;
            const setJson = parseJsonSafe(setRes.stdout);
            const setOk = Boolean(setRes.ok && setJson.ok && setJson.data?.ok === true && setJson.data?.value === alternateDensity);
            checks.push({ name: 'config-set-alternate', ok: setOk });

            const verifyRes = await hmRunner.runHm(['config', '--json']);
            const verifyJson = parseJsonSafe(verifyRes.stdout);
            afterChangeDensity = verifyJson.data?.config?.density || null;
            const persistedOk = Boolean(verifyRes.ok && verifyJson.ok && afterChangeDensity === alternateDensity);
            checks.push({ name: 'config-persisted-alternate', ok: persistedOk });

            if (!setOk || !persistedOk) {
              flowFindings.push({
                id: 'config-change-failed',
                flow: 'config-change-revert',
                severity: 'high',
                code: 'CONFIG_PERSIST_FAILED',
                target: 'config',
                title: `Config change density=${alternateDensity} failed to persist`,
                detail: `setOk=${setOk}, persistedDensity=${afterChangeDensity}, expected=${alternateDensity}.`,
              });
            }
          } finally {
            // ALWAYS attempt revert to exact baseline value
            let revertedOk = false;
            let revertRes = { exitCode: null };
            if (!abortController.signal.aborted) {
              revertRes = await hmRunner.runHm(['config', 'density', baselineDensity, '--json']);
              const revertVerifyRes = await hmRunner.runHm(['config', '--json']);
              const revertVerifyJson = parseJsonSafe(revertVerifyRes.stdout);
              afterRevertDensity = revertVerifyJson.data?.config?.density || null;
              revertedOk = Boolean(revertRes.ok && revertVerifyRes.ok && afterRevertDensity === baselineDensity);
            }
            if (revertedOk) {
              pendingConfigRevert = null;
            } else {
              // Interrupted or failed: retry once with a fresh bounded signal and verify the result
              const rollback = await rollbackConfig();
              revertedOk = Boolean(rollback.ok && rollback.attempted);
              if (rollback.attempted) afterRevertDensity = rollback.observed;
            }
            checks.push({ name: 'config-reverted-baseline', ok: revertedOk });
            if (!revertedOk) {
              flowFindings.push({
                id: 'config-revert-failed',
                flow: 'config-change-revert',
                severity: 'high',
                code: 'CONFIG_REVERT_FAILED',
                target: 'config',
                title: `Failed to revert config density back to "${baselineDensity}"`,
                detail: `revertExit=${revertRes.exitCode}, postRevertDensity=${afterRevertDensity}.`,
              });
            }
          }

          report.flows.push({
            id: 'flow-3-config-change-revert',
            name: 'Config Change & Verified Revert',
            status: deriveFlowStatus(checks, flowFindings).status,
            mutated,
            durationMs: Date.now() - t0,
            summary:
              deriveFlowStatus(checks, flowFindings).status === 'pass'
                ? `Changed density ${baselineDensity} -> ${alternateDensity}, verified persistence, and reverted to ${baselineDensity}.`
                : `Config change/revert encountered ${flowFindings.length} failure(s).`,
            before: { density: baselineDensity },
            after: { changedTo: afterChangeDensity, revertedTo: afterRevertDensity },
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);
        }
      }

      // ── Flow 4: Real Safe Doctor Remediation ───────────────────────────────
      {
        const t0 = Date.now();
        const flowFindings = [];
        const checks = [];
        // In --sandbox mode, scope to sandbox-local Tier 1 `hook-crlf` so we never touch host Windows Registry User PATH
        const doctorFixScopeArgs = opts.target === 'sandbox' ? ['hook-crlf'] : [];
        const dryRes = await hmRunner.runHm(['doctor', '--fix', ...doctorFixScopeArgs, '--safe-only', '--dry-run', '--json']);
        const dryJson = parseJsonSafe(dryRes.stdout);
        const dryOk = Boolean(dryRes.ok && dryJson.ok && dryJson.data?.ok === true);
        const plannedCount = Number(dryJson.data?.summary?.planned || 0);
        checks.push({ name: 'doctor-safe-only-dry-run', ok: dryOk, plannedCount });
        // In --sandbox every planned fix target must be strictly inside the fixture (unknown = escape)
        const plannedFixes = Array.isArray(dryJson.data?.planned) ? dryJson.data.planned : [];
        const sandboxFixEscapes =
          opts.target === 'sandbox' && sandbox
            ? plannedFixes.length !== plannedCount
              ? [{ kind: 'plan-shape', targetPath: `planned list (${plannedFixes.length}) does not match summary count (${plannedCount})` }]
              : plannedFixes.filter(
                  (p) =>
                    typeof p?.targetPath !== 'string' ||
                    !path.isAbsolute(p.targetPath) ||
                    path.resolve(p.targetPath) === path.resolve(sandbox.root) ||
                    !isPathInsideSandbox(p.targetPath, sandbox.root)
                )
            : [];

        // Every existing file that a planned fix rewrites must be in the safety snapshot
        const doctorCoverage =
          dryOk && plannedCount > 0 && opts.liveMutate && sandboxFixEscapes.length === 0
            ? await checkSnapshotCoverage(
                plannedFixes
                  .filter((p) => typeof p?.targetPath === 'string' && p.targetPath.trim())
                  .map((p) => ({ label: `doctor ${p.kind || 'fix'} target`, path: p.targetPath }))
              )
            : null;

        if (!dryOk) {
          flowFindings.push({
            id: 'doctor-dry-run-failed',
            flow: 'doctor-safe-fix',
            severity: 'high',
            code: 'DOCTOR_DRY_RUN_FAILED',
            target: 'doctor',
            title: `hm doctor --fix --safe-only --dry-run --json failed (exit ${dryRes.exitCode})`,
            detail: (dryRes.stderr || dryJson.error || 'dry-run failed').trim().slice(0, 300),
          });
          report.flows.push({
            id: 'flow-4-doctor-safe-fix',
            name: 'Doctor Safe-Only Remediation',
            status: 'fail',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Doctor safe-only dry-run planning failed.',
            before: baselineDoctor.data?.summary || null,
            after: null,
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);
        } else if (plannedCount === 0) {
          report.flows.push({
            id: 'flow-4-doctor-safe-fix',
            name: 'Doctor Safe-Only Remediation',
            status: 'pass',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'No Tier 1 safe-auto Doctor fixes needed (dry-run planned 0 fixes).',
            before: baselineDoctor.data?.summary || null,
            after: baselineDoctor.data?.summary || null,
            checks,
            findings: [],
          });
        } else if (!opts.liveMutate) {
          report.flows.push({
            id: 'flow-4-doctor-safe-fix',
            name: 'Doctor Safe-Only Remediation',
            status: 'skip',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: `Dry-run: ${plannedCount} safe-only fix(es) planned; not applied in --dry-run mode.`,
            before: baselineDoctor.data?.summary || null,
            after: baselineDoctor.data?.summary || null,
            checks,
            findings: [],
          });
        } else if (opts.target === 'sandbox' && sandboxFixEscapes.length > 0) {
          checks.push({ name: 'doctor-fix-targets-inside-sandbox', ok: false, escapingCount: sandboxFixEscapes.length });
          flowFindings.push({
            id: 'doctor-fix-outside-sandbox',
            flow: 'doctor-safe-fix',
            severity: 'high',
            code: 'DOCTOR_FIX_OUTSIDE_SANDBOX',
            target: 'doctor',
            title: `Refused sandbox Doctor fix: ${sandboxFixEscapes.length} planned target(s) are not strictly inside the fixture`,
            detail: sandboxFixEscapes.map((p) => `${p?.kind || 'unknown'}: ${p?.targetPath || '(no target path)'}`).join('; ').slice(0, 600),
          });
          report.flows.push({
            id: 'flow-4-doctor-safe-fix',
            name: 'Doctor Safe-Only Remediation',
            status: 'fail',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Refused: planned Doctor fix targets escape the sandbox fixture; nothing was applied.',
            before: baselineDoctor.data?.summary || null,
            after: baselineDoctor.data?.summary || null,
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);
        } else if (doctorCoverage && !doctorCoverage.ok) {
          checks.push({ name: 'doctor-targets-captured-by-safety-snapshot', ok: false, uncapturedCount: doctorCoverage.uncaptured.length });
          flowFindings.push({
            id: 'doctor-target-uncaptured',
            flow: 'doctor-safe-fix',
            severity: 'high',
            code: 'SNAPSHOT_TARGET_UNCAPTURED',
            target: 'doctor',
            title: `Safety snapshot did not capture ${doctorCoverage.uncaptured.length} Doctor fix target(s); refused to apply fixes`,
            detail: uncapturedDetail(doctorCoverage),
          });
          report.flows.push({
            id: 'flow-4-doctor-safe-fix',
            name: 'Doctor Safe-Only Remediation',
            status: 'fail',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Refused: the safety snapshot does not cover every Doctor fix target; nothing was applied.',
            before: baselineDoctor.data?.summary || null,
            after: baselineDoctor.data?.summary || null,
            checks,
            findings: flowFindings,
          });
          report.findings.push(...flowFindings);
        } else {
          checks.push({ name: 'doctor-targets-captured-by-safety-snapshot', ok: true });
          // `hm doctor --fix --yes` is NEVER run: it re-scans by kind and can change a file that is not
          // in the checked plan. The checked items are applied in-process, or nothing is applied.
          const doctorItems = Array.isArray(baselineDoctor.data?.items) ? baselineDoctor.data.items : [];
          const bindFn = deps.applyBoundDoctorFixes || (opts.target === 'sandbox' ? null : applyBoundDoctorFixes);
          // The in-process fixers are THIS checkout's code. With an external `hm` (--hm-bin or
          // --use-path-hm) they do not test the binary under test, so nothing is applied.
          const sandboxBound = isExternalHmBinary(opts)
            ? { bound: false, reason: 'external-bin-inprocess-skip: in-process Doctor fixers come from this checkout, not from the external hm binary under test' }
            : opts.target === 'wsl'
              ? { bound: false, reason: 'Doctor fixes cannot be bound to checked targets over WSL' }
              : opts.target === 'sandbox'
                ? sandbox
                  ? await (deps.applySandboxDoctorFixes || applySandboxBoundDoctorFixes)({ items: doctorItems, plannedFixes, sandbox, signal: abortController.signal })
                  : { bound: false, reason: 'sandbox fixture is unavailable' }
                : await bindFn({ items: doctorItems, plannedFixes, cwd: hmRunner.cwd || process.cwd(), signal: abortController.signal });
          if (!sandboxBound.bound) {
            checks.push({ name: 'doctor-plan-bound-to-checked-items', ok: false, skipped: true, mandatory: false, reason: sandboxBound.reason });
            report.flows.push({
              id: 'flow-4-doctor-safe-fix',
              name: 'Doctor Safe-Only Remediation',
              status: 'skip',
              mutated: false,
              durationMs: Date.now() - t0,
              summary: `Skipped: planned Doctor fixes could not be bound to the checked items (${sandboxBound.reason}); nothing was applied.`,
              before: baselineDoctor.data?.summary || null,
              after: baselineDoctor.data?.summary || null,
              checks,
              findings: [],
            });
          } else {
            checks.push({ name: 'doctor-plan-bound-to-checked-items', ok: true });
            const fixRes = { exitCode: sandboxBound.data.ok ? 0 : 1 };
            const fixJson = { ok: true, data: sandboxBound.data, error: null };
            const afterDocRes = await hmRunner.runHm(['doctor', '--json']);
            const afterDocJson = parseJsonSafe(afterDocRes.stdout);

            if (!fixJson.ok || !afterDocRes.ok || !afterDocJson.ok) {
              flowFindings.push({
                id: 'doctor-fix-execution-error',
                flow: 'doctor-safe-fix',
                severity: 'high',
                code: 'DOCTOR_FIX_EXEC_ERROR',
                target: 'doctor',
                title: 'hm doctor --fix --safe-only --yes or post-fix doctor check failed',
                detail: `fixExit=${fixRes.exitCode}, afterDocExit=${afterDocRes.exitCode}.`,
              });
            } else {
              const evalRes = evaluateDoctorRemediation(baselineDoctor.data, fixJson.data, afterDocJson.data);
              checks.push({
                name: 'doctor-safe-only-apply',
                ok: evalRes.ok,
                appliedCount: evalRes.appliedCount,
                errorsBefore: evalRes.errorsBefore,
                errorsAfter: evalRes.errorsAfter,
              });
              flowFindings.push(...evalRes.findings);
            }

            report.flows.push({
              id: 'flow-4-doctor-safe-fix',
              name: 'Doctor Safe-Only Remediation',
              status: deriveFlowStatus(checks, flowFindings).status,
              mutated: true,
              durationMs: Date.now() - t0,
              summary:
                deriveFlowStatus(checks, flowFindings).status === 'pass'
                  ? `Applied ${fixJson.data?.applied?.length || 0} safe-only Doctor fix(es); findings cleared with no error regression.`
                  : `Doctor safe-only remediation reported ${flowFindings.length} issue(s).`,
              before: {
                summary: baselineDoctor.data?.summary || null,
                planned: plannedCount,
              },
              after: {
                summary: afterDocJson.data?.summary || null,
                applied: fixJson.data?.applied?.length || 0,
                failed: fixJson.data?.failed?.length || 0,
              },
              checks,
              findings: flowFindings,
            });
            report.findings.push(...flowFindings);
          }
        }
      }

      // ── Flow 5: Real Harness Update ────────────────────────────────────────
      {
        const t0 = Date.now();
        const harnesses = Array.isArray(latestStatusData?.harnesses) ? latestStatusData.harnesses : [];
        const installed = harnesses.filter((h) => h.installed);

        if (opts.skipUpdates) {
          report.flows.push({
            id: 'flow-5-harness-update',
            name: 'Real Harness Update',
            status: 'skip',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Skipped via --skip-updates.',
            before: null,
            after: null,
            checks: [],
            findings: [],
          });
        } else if (freshStatusFailed) {
          report.flows.push({
            id: 'flow-5-harness-update',
            name: 'Real Harness Update',
            status: 'skip',
            mutated: false,
            durationMs: Date.now() - t0,
            summary: 'Skipped: the fresh status scan failed, so no update is selected from stale status data.',
            before: null,
            after: null,
            checks: [{ name: 'fresh-status-available', ok: false, skipped: true, mandatory: false }],
            findings: [],
          });
        } else {
          let targetHarness = null;
          if (opts.updateTarget) {
            targetHarness = installed.find(
              (h) => h.id === opts.updateTarget || (Array.isArray(h.commands) && h.commands.includes(opts.updateTarget))
            );
          } else if (opts.allowUpdates || opts.liveMutate || opts.dryRun) {
            targetHarness =
              installed.find(
                // `latestCheckFailed` means `latestVersion` came from a stale cache: never update from it
                (h) => !h.ignored && !h.pinnedVersion && h.updateStatus === 'outdated' && h.latestCheckFailed !== true && (h.updateAction?.cmd || h.fromReadOnlySummary)
              ) || null;
          }
          const staleLatest = targetHarness?.latestCheckFailed === true;
          // The read-only summary carries no `ignored` / `updateAction`: the preview cannot decide eligibility
          const eligibilityKnown = Boolean(targetHarness?.updateAction?.cmd);

          // --sandbox: bind the update to the exact checked command; never a second `hm update` discovery
          const sandboxUpdate =
            targetHarness && !staleLatest && opts.liveMutate && opts.target === 'sandbox'
              ? typeof hmRunner.runDirect === 'function'
                ? buildSandboxUpdateCommand(targetHarness, sandbox)
                : { ok: false, reason: 'runner cannot execute a bound sandbox update command' }
              : null;

          if (!targetHarness) {
            // The read-only summary lists at most 30 harnesses and no command aliases: in --dry-run an
            // absent target is unknown, not "not installed"
            const absenceUnknown = Boolean(opts.updateTarget) && !opts.liveMutate;
            const missingExplicit = Boolean(opts.updateTarget) && !absenceUnknown;
            const flowFindings = missingExplicit
              ? [
                  {
                    id: `update-target-missing:${opts.updateTarget}`,
                    flow: 'harness-update',
                    severity: 'high',
                    code: 'UPDATE_TARGET_NOT_INSTALLED',
                    target: opts.updateTarget,
                    title: `Requested --update-target "${opts.updateTarget}" is not installed`,
                    detail: `Could not locate installed harness matching "${opts.updateTarget}".`,
                  },
                ]
              : [];
            report.flows.push({
              id: 'flow-5-harness-update',
              name: 'Real Harness Update',
              status: missingExplicit ? 'fail' : 'skip',
              mutated: false,
              durationMs: Date.now() - t0,
              summary: missingExplicit
                ? `Requested --update-target "${opts.updateTarget}" is not installed.`
                : absenceUnknown
                  ? `Dry-run: cannot establish whether "${opts.updateTarget}" is installed (read-only diagnostics list at most 30 harnesses and no command aliases). A live run decides from the full status.`
                  : 'Skipped: no outdated updatable harnesses detected.',
              before: null,
              after: null,
              checks: absenceUnknown ? [{ name: 'update-target-in-full-status', ok: false, skipped: true, mandatory: false, reason: 'read-only-summary' }] : [],
              findings: flowFindings,
            });
            report.findings.push(...flowFindings);
          } else if (staleLatest) {
            report.flows.push({
              id: 'flow-5-harness-update',
              name: 'Real Harness Update',
              status: 'skip',
              mutated: false,
              durationMs: Date.now() - t0,
              summary: `Skipped: the latest-version check for ${targetHarness.id} failed (latestCheckFailed), so no update runs from a stale cached version.`,
              before: {
                id: targetHarness.id,
                installedVersion: targetHarness.installedVersion || null,
                latestVersion: targetHarness.latestVersion || null,
                latestCheckFailed: true,
              },
              after: null,
              checks: [{ name: 'latest-version-check-fresh', ok: false, skipped: true, mandatory: false, reason: 'latestCheckFailed' }],
              findings: [],
            });
          } else if (!opts.liveMutate) {
            report.flows.push({
              id: 'flow-5-harness-update',
              name: 'Real Harness Update',
              status: 'skip',
              mutated: false,
              durationMs: Date.now() - t0,
              summary: eligibilityKnown
                ? `Dry-run: would run \`hm update ${targetHarness.id}\` (${targetHarness.installedVersion || '?'} -> ${targetHarness.latestVersion || 'latest'}).`
                : `Dry-run: ${targetHarness.id} is reported outdated (${targetHarness.installedVersion || '?'} -> ${targetHarness.latestVersion || 'latest'}); update eligibility is not checked, because read-only diagnostics carry no \`ignored\` or \`updateAction\` fields. A live run decides from the full status.`,
              before: {
                id: targetHarness.id,
                installedVersion: targetHarness.installedVersion || null,
                latestVersion: targetHarness.latestVersion || null,
                activePath: targetHarness.activePath || null,
              },
              after: null,
              checks: eligibilityKnown ? [] : [{ name: 'update-eligibility-from-full-status', ok: false, skipped: true, mandatory: false, reason: 'read-only-summary' }],
              findings: [],
            });
          } else if (sandboxUpdate && !sandboxUpdate.ok) {
            // NEVER update a real host installation from --sandbox
            const confinement = sandboxUpdate;
            report.flows.push({
              id: 'flow-5-harness-update',
              name: 'Real Harness Update',
              status: 'skip',
              mutated: false,
              durationMs: Date.now() - t0,
              summary: `Skipped in --sandbox: ${targetHarness.id} is not confined to the sandbox fixture (${confinement.reason}).`,
              before: {
                id: targetHarness.id,
                installedVersion: targetHarness.installedVersion || null,
                latestVersion: targetHarness.latestVersion || null,
                activePath: targetHarness.activePath || null,
              },
              after: null,
              checks: [{ name: 'update-confined-to-sandbox', ok: false, skipped: true, reason: confinement.reason }],
              findings: [],
            });
          } else {
            // An explicit --timeout is a hard per-command limit; the longer update default applies only without one
            const updateTimeoutMs = opts.timeoutExplicit && opts.timeoutMs ? opts.timeoutMs : DEFAULT_UPDATE_TIMEOUT_MS;
            // Re-check right before the start: the executable and destination can move after the first check
            const boundUpdate = sandboxUpdate ? buildSandboxUpdateCommand(targetHarness, sandbox) : null;
            const boundSame =
              boundUpdate?.ok && boundUpdate.command === sandboxUpdate.command && boundUpdate.cwd === sandboxUpdate.cwd && boundUpdate.args.join('\0') === sandboxUpdate.args.join('\0');
            const updateRun = !sandboxUpdate
              ? await hmRunner.runHm(['update', targetHarness.id, '--no-input'], { timeoutMs: updateTimeoutMs })
              : boundSame
                ? await hmRunner.runDirect(boundUpdate.command, boundUpdate.args, { env: boundUpdate.env, cwd: boundUpdate.cwd, timeoutMs: updateTimeoutMs })
                : spawnSpecFailure({ error: `Refused sandbox update: ${boundUpdate?.reason || 'the checked update command changed before it started'}` });
            const postStatusRes = await hmRunner.runHm(['status', '--fresh', '--json']);
            const postStatusJson = parseJsonSafe(postStatusRes.stdout);
            const afterEntry = postStatusJson.ok
              ? (postStatusJson.data?.harnesses || []).find((h) => h.id === targetHarness.id) || null
              : null;
            const postStatusOk = Boolean(postStatusRes.ok && postStatusJson.ok);
            // Without a status entry, the binary itself is still probed at its pre-update path
            const liveProbe = afterEntry
              ? await hmRunner.probeBinaryVersion(afterEntry)
              : postStatusOk
                ? null
                : await hmRunner.probeBinaryVersion(targetHarness);

            const outcome = analyzeUpdateOutcome({
              targetId: targetHarness.id,
              beforeEntry: targetHarness,
              updateRun,
              afterEntry,
              liveProbe,
              statusScan: {
                ok: postStatusOk,
                timedOut: Boolean(postStatusRes.timedOut),
                exitCode: postStatusRes.exitCode ?? null,
                error: postStatusOk ? null : (postStatusRes.stderr || postStatusJson.error || '').trim(),
              },
            });

            const flow5Checks = [
              { name: 'update-exit-zero', ok: updateRun.exitCode === 0 && !updateRun.timedOut && !updateRun.aborted && !updateRun.incompleteCapture },
              ...(sandboxUpdate ? [{ name: 'update-bound-to-sandbox-command', ok: Boolean(boundSame), destinationKind: sandboxUpdate.destinationKind }] : []),
              { name: 'post-update-status', ok: postStatusOk },
              { name: 'post-update-runnable', ok: Boolean(afterEntry?.installed && afterEntry?.installedVersion), skipped: !postStatusOk },
              { name: 'no-downgrade', ok: !outcome.downgraded },
              { name: 'probe-matches-status', ok: outcome.probeMatchesStatus === true },
              { name: 'version-advanced-or-latest', ok: outcome.versionAdvanced || outcome.reachedLatest, mandatory: outcome.wasOutdated },
              { name: 'no-silent-advisories', ok: outcome.advisories.length === 0, mandatory: false },
            ];
            const flow5Ok = outcome.ok && deriveFlowStatus(flow5Checks, []).status === 'pass';
            report.flows.push({
              id: 'flow-5-harness-update',
              name: 'Real Harness Update',
              status: flow5Ok ? 'pass' : 'fail',
              mutated: true,
              durationMs: Date.now() - t0,
              summary: flow5Ok
                ? `Updated ${targetHarness.id}: v${outcome.beforeVersion || '?'} -> v${outcome.afterVersion || '?'}.`
                : `Update verification failed for ${targetHarness.id} (${
                    [...outcome.findings.map((f) => f.code), ...deriveFlowStatus(flow5Checks, []).mandatoryFailed].join(', ') || 'unknown'
                  }).`,
              before: {
                id: targetHarness.id,
                installedVersion: outcome.beforeVersion,
                latestVersion: outcome.latestVersion,
                activePath: targetHarness.activePath || null,
              },
              after: {
                installed: Boolean(afterEntry?.installed),
                installedVersion: outcome.afterVersion,
                activePath: afterEntry?.activePath || null,
                liveProbeVersion: liveProbe?.version || null,
                exitCode: updateRun.exitCode,
                advisories: outcome.advisories,
              },
              checks: flow5Checks,
              findings: outcome.findings,
            });
            report.findings.push(...outcome.findings);
          }
        }
      }
    }

    const hasFlowFailure = report.flows.some((f) => f.status === 'fail');
    const hasHighFinding = report.findings.some((f) => f.severity === 'critical' || f.severity === 'high');
    report.ok = !hasFlowFailure && !hasHighFinding;
    report.finishedAt = new Date().toISOString();

    return await finalizeReport(opts, report, extraSecrets, activeChildren, abortController.signal, deps);
  } finally {
    if (installSignals) {
      process.removeListener('SIGINT', onSignal);
      process.removeListener('SIGTERM', onSignal);
    }
    await rollbackConfig();
    await remoteSession.restoreOnce();
    if (sandbox && !opts.keepSandbox) {
      sandbox.cleanup();
    }
  }
}

async function finalizeReport(opts, report, extraSecrets, activeChildren, signal, deps = {}) {
  // Determine effective bugReportEnabled honoring both target config and local config opt-out
  let localBugEnabled = true;
  try {
    const localCfg = loadConfigReadOnly();
    if (localCfg?.bugReportEnabled === false) localBugEnabled = false;
  } catch {}
  // Public filing needs EXPLICIT target opt-in. When the target preference is unknown (for example
  // baseline diagnostics failed) drafts stay local and nothing is filed.
  const targetPref = report.baseline?.config?.bugReportEnabled;
  const targetPreferenceKnown = targetPref === true || targetPref === false;
  const effectiveBugReportEnabled = localBugEnabled && targetPref === true;

  if (opts.fileBugs || report.findings.length > 0) {
    let existingIssues = [];
    let issueLookupError = null;
    let fetchedGhUnavailable = false;
    if (opts.fileBugs) {
      const fetchFn = deps.fetchOpenIssues || (() => fetchOpenGitHubIssues(activeChildren, signal));
      const fetched = await fetchFn();
      if (fetched.ok) {
        existingIssues = fetched.issues;
      } else {
        issueLookupError = fetched.error;
        fetchedGhUnavailable = fetched.ghUnavailable === true;
      }
    }

    const plan = planBugFilings(report.findings, existingIssues, {
      bugReportEnabled: effectiveBugReportEnabled,
      dryRun: opts.dryRun || !opts.fileBugs,
      extraSecrets,
      targetMeta: {
        mode: opts.target,
        platform: report.baseline?.environment?.platform || null,
        arch: report.baseline?.environment?.arch || null,
        shareSystemInfo: report.baseline?.environment?.shareSystemInfo === true,
        hmVersion: report.baseline?.hmVersion || 'unknown',
      },
    });
    plan.targetPreferenceKnown = targetPreferenceKnown;
    if (issueLookupError) {
      plan.issueLookupWarning = redactText(issueLookupError, extraSecrets);
    }
    if (fetchedGhUnavailable) plan.ghUnavailable = true;

    if (opts.fileBugs && !opts.dryRun && effectiveBugReportEnabled === true && targetPreferenceKnown && !issueLookupError) {
      const fileFn = deps.fileBugDraft || ((draft) => fileGitHubBugDraft(draft, activeChildren, signal));
      for (const draft of plan.toFile) {
        if (signal?.aborted) break;
        const created = await fileFn(draft);
        plan.filed.push({
          title: draft.title,
          ok: created.ok,
          url: created.url,
          ...(created.error ? { error: redactText(created.error, extraSecrets) } : {}),
        });
      }
    }

    // Only a successful filing counts as filed; failed attempts are listed with their errors
    plan.filedCount = plan.filed.filter((f) => f?.ok === true).length;
    plan.filingErrors = plan.filed.filter((f) => f?.ok !== true).map((f) => ({ title: f?.title ?? null, error: f?.error || 'filing failed' }));

    report.bugFiling = plan;
  }

  const redactedReport = redactDeep(report, extraSecrets);
  if (opts.outDir) {
    const bundle = writeReportBundle(opts.outDir, redactedReport, extraSecrets);
    redactedReport.bundle = redactDeep(bundle, extraSecrets);
  }
  return redactedReport;
}

export async function main(argv = process.argv.slice(2)) {
  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    const msg = err?.message || String(err);
    console.error(`[test-live-mutate] Error: ${msg}`);
    console.error('Run `node scripts/live-mutate-e2e.mjs --help` for usage.');
    process.exitCode = EXIT_USAGE;
    return;
  }

  if (opts.help) {
    console.log(formatHelp());
    process.exitCode = EXIT_OK;
    return;
  }

  const gate = checkSafetyGate(opts);
  if (!gate.ok) {
    console.error(`[test-live-mutate] ${gate.message}`);
    if (opts.json) {
      console.log(JSON.stringify({ ok: false, exitCode: gate.exitCode, error: gate.message }, null, 2));
    }
    process.exitCode = gate.exitCode;
    return;
  }

  try {
    const report = await runLiveMutateSuite(opts);
    if (opts.json) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(formatReportMarkdown(report));
      if (report.bundle?.dir) {
        console.log(`\nReport bundle saved to: ${report.bundle.dir}`);
      }
    }
    if (process.exitCode === undefined || process.exitCode === 0) {
      process.exitCode = report.ok ? EXIT_OK : EXIT_FAIL;
    }
  } catch (err) {
    const safeErr = redactText(err?.message || String(err)).replace(/[\r\n\x00-\x1f\x7f]+/g, ' ');
    writeStreamSafe(process.stderr, `[test-live-mutate] Fatal error: ${safeErr}\n`);
    if (opts.json) {
      writeStreamSafe(process.stdout, JSON.stringify({ ok: false, exitCode: EXIT_FAIL, error: safeErr }, null, 2) + '\n');
    }
    process.exitCode = EXIT_FAIL;
  }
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
  main().catch((err) => {
    const safeErr = redactText(err?.message || String(err)).replace(/[\r\n\x00-\x1f\x7f]+/g, ' ');
    writeStreamSafe(process.stderr, `[test-live-mutate] Fatal error: ${safeErr}\n`);
    process.exitCode = EXIT_FAIL;
  });
}
