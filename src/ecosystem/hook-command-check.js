/**
 * Static checks for one hook command (#635): runner script paths, bare command names on PATH,
 * relative script bases, and variables the harness environment cannot expand.
 * Pure filesystem probes only; never spawns the hook command.
 */
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getWinPathExts } from '../fs-safe.js';
import { partitionWslPathDirs } from '../inventory-cache.js';
import {
  findExecutableInDirs,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  redactHookDisplayText,
  statSafe,
} from './shared.js';

const HOOK_SCRIPT_RUNNERS = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'bash',
  'bash.exe',
  'sh',
  'zsh',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
  'tsx',
  'ruby',
  'perl',
]);

const RUNNER_INLINE_CODE_FLAGS = new Set([
  '-e',
  '--eval',
  '-c',
  '-m',
  '-p',
  '--print',
  '-command',
  '--command',
  '-encodedcommand',
  '-enc',
  '-ec',
]);

const RUNNER_VALUE_FLAGS = {
  node: new Set([
    '-r',
    '-C',
    '--require',
    '--import',
    '--loader',
    '--experimental-loader',
    '--env-file',
    '--env-file-if-exists',
    '--conditions',
    '--title',
    '--redirect-warnings',
    '--input-type',
    '--test-name-pattern',
    '--test-reporter',
    '--test-reporter-destination',
    '--watch-path',
    '--cpu-prof-dir',
    '--cpu-prof-name',
    '--heap-prof-dir',
    '--heap-prof-name',
    '--diagnostic-dir',
    '--openssl-config',
    '--icu-data-dir',
  ]),
  python: new Set(['-W', '-X', '--check-hash-based-pycs']),
  shell: new Set(['-o', '+o', '-O', '+O', '--rcfile', '--init-file']),
  pwsh: new Set([
    '-executionpolicy',
    '-ep',
    '-windowstyle',
    '-w',
    '-inputformat',
    '-if',
    '-outputformat',
    '-of',
    '-configurationname',
    '-workingdirectory',
    '-wd',
    '-custompipename',
    '-settingsfile',
  ]),
  bun: new Set([
    '-r',
    '-c',
    '--preload',
    '--env-file',
    '--cwd',
    '--config',
    '--conditions',
    '--define',
    '--loader',
    '--tsconfig-override',
  ]),
  deno: new Set([
    '-c',
    '--config',
    '--import-map',
    '--lock',
    '--env-file',
    '--cert',
    '--seed',
    '--location',
  ]),
  ruby: new Set(['-I', '-r', '-C', '-E', '-K', '-F']),
  perl: new Set(['-I', '-M', '-m', '-x']),
};

function getRunnerFamily(baseName) {
  if (baseName === 'node' || baseName === 'node.exe' || baseName === 'tsx') return 'node';
  if (baseName.startsWith('python')) return 'python';
  if (baseName === 'bash' || baseName === 'bash.exe' || baseName === 'sh' || baseName === 'zsh') return 'shell';
  if (baseName.startsWith('pwsh') || baseName.startsWith('powershell')) return 'pwsh';
  if (baseName === 'bun' || baseName === 'bun.exe') return 'bun';
  if (baseName === 'deno' || baseName === 'deno.exe') return 'deno';
  if (baseName === 'ruby') return 'ruby';
  if (baseName === 'perl') return 'perl';
  return null;
}

const RUNNER_INLINE_SHORT_FLAGS = {
  node: new Set(['e', 'p']),
  python: new Set(['c', 'm']),
  shell: new Set(['c']),
  bun: new Set(['e', 'p']),
  deno: new Set(['e', 'p']),
  ruby: new Set(['e']),
  perl: new Set(['e', 'E']),
};

// Short flags that accept an optional attached value in the same token (e.g. `perl -isave`, `ruby -ibak`)
// without consuming the following argv token.
const RUNNER_ATTACHED_VALUE_SHORT_FLAGS = {
  ruby: new Set(['i']),
  perl: new Set(['i', 'F', 'C']),
};

// Runners that accept single-dash multi-letter options (e.g. `node -expose-gc`, `node -prof`):
// only treat a multi-char single-dash token as a short-flag cluster if every char is a known short flag.
const RUNNER_VALID_SHORT_CLUSTER_CHARS = {
  node: new Set(['c', 'C', 'e', 'h', 'i', 'p', 'r', 'v']),
  bun: new Set(['b', 'c', 'e', 'h', 'i', 'p', 'r', 'v']),
  deno: new Set(['c', 'e', 'h', 'p', 'v']),
};

// Bash accepts single-dash long options (e.g. `bash -restricted`, `bash -login`, `bash -norc`)
// which must not be misread as short-flag clusters containing `c`.
const SHELL_SINGLE_DASH_LONG_OPTS = new Set([
  '-debugger',
  '-dump-po-strings',
  '-dump-strings',
  '-help',
  '-init-file',
  '-login',
  '-noediting',
  '-noprofile',
  '-norc',
  '-posix',
  '-pretty-print',
  '-rcfile',
  '-restricted',
  '-rpm-requires',
  '-verbose',
  '-version',
  '-wordexp',
]);

function isRunnerInlineCodeFlag(family, arg) {
  if (typeof arg !== 'string' || !arg.startsWith('-')) return false;
  const lowerArg = arg.toLowerCase();
  const lowerFlagName = lowerArg.includes('=') ? lowerArg.slice(0, lowerArg.indexOf('=')) : lowerArg;
  const exactFlagName = arg.includes('=') ? arg.slice(0, arg.indexOf('=')) : arg;

  if (family === 'pwsh') {
    return (
      lowerFlagName === '-c' ||
      lowerFlagName === '-command' ||
      lowerFlagName === '--command' ||
      lowerFlagName === '-encodedcommand' ||
      lowerFlagName === '-enc' ||
      lowerFlagName === '-ec'
    );
  }
  if (arg.startsWith('--')) {
    if (family === 'node' || family === 'bun' || family === 'deno') {
      return lowerFlagName === '--eval' || lowerFlagName === '--print';
    }
    return false;
  }
  if (family === 'shell' && SHELL_SINGLE_DASH_LONG_OPTS.has(lowerFlagName)) {
    return false;
  }

  const inlineShorts = family ? RUNNER_INLINE_SHORT_FLAGS[family] : null;
  if (!inlineShorts) {
    return RUNNER_INLINE_CODE_FLAGS.has(lowerFlagName);
  }

  if (exactFlagName.length === 2) {
    return inlineShorts.has(exactFlagName[1]);
  }

  if (arg.length > 2) {
    const allowedClusterChars = RUNNER_VALID_SHORT_CLUSTER_CHARS[family];
    if (allowedClusterChars) {
      for (let k = 1; k < arg.length; k++) {
        if (!allowedClusterChars.has(arg[k])) return false;
      }
    }
    const valueFlags = RUNNER_VALUE_FLAGS[family];
    const attachedValueFlags = RUNNER_ATTACHED_VALUE_SHORT_FLAGS[family];
    for (let k = 1; k < arg.length; k++) {
      const ch = arg[k];
      if (!/[A-Za-z]/.test(ch)) break;
      if (inlineShorts.has(ch)) return true;
      if ((valueFlags && valueFlags.has(`-${ch}`)) || (attachedValueFlags && attachedValueFlags.has(ch))) {
        return false;
      }
    }
  }
  return false;
}

const SCRIPT_FILE_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|sh|bash|zsh|py|ps1|bat|cmd|rb|pl)$/i;

// Private-use markers for `$` / `%` the shell keeps literal (single quotes, backslash escapes).
const LITERAL_DOLLAR = '';
const LITERAL_PERCENT = '';

function restoreLiterals(text) {
  return String(text ?? '').replaceAll(LITERAL_DOLLAR, '$').replaceAll(LITERAL_PERCENT, '%');
}

/**
 * Split a command string into shell words. `$` and `%` inside single quotes, and `\$`,
 * become literal markers so variable expansion skips them, as the shell does.
 *
 * @param {string} cmd
 * @returns {Array<{ text: string, quoted: boolean }>}
 */
function tokenizeShellWords(cmd) {
  const words = [];
  if (typeof cmd !== 'string') return words;
  let i = 0;
  const len = cmd.length;
  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) i++;
    if (i >= len) break;
    let tok = '';
    let quoted = false;
    while (i < len && !/\s/.test(cmd[i])) {
      const ch = cmd[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        quoted = true;
        i++;
        while (i < len && cmd[i] !== quote) {
          if (quote === '"' && cmd[i] === '\\' && i + 1 < len && (cmd[i + 1] === '"' || cmd[i + 1] === '\\' || cmd[i + 1] === '$')) {
            tok += cmd[i + 1] === '$' ? LITERAL_DOLLAR : cmd[i + 1];
            i += 2;
            continue;
          }
          if (quote === "'" && (cmd[i] === '$' || cmd[i] === '%')) {
            tok += cmd[i] === '$' ? LITERAL_DOLLAR : LITERAL_PERCENT;
            i++;
            continue;
          }
          tok += cmd[i++];
        }
        if (i < len && cmd[i] === quote) i++;
      } else if (ch === '\\' && cmd[i + 1] === '$') {
        tok += LITERAL_DOLLAR;
        i += 2;
      } else {
        tok += cmd[i++];
      }
    }
    if (tok) words.push({ text: tok, quoted });
  }
  return words;
}

const OK = Object.freeze({ broken: false, issue: null });

const PROJECT_DIR_VAR_RE = /\$\{?(?:CLAUDE|GEMINI|CURSOR)_PROJECT_DIR\b\}?|%(?:CLAUDE|GEMINI|CURSOR)_PROJECT_DIR%/i;
// Variables a harness injects at hook run time; an unknown value means "unverified", never "broken".
const HARNESS_VAR_PREFIX_RE = /^(?:CLAUDE|GEMINI|CURSOR|CODEX|HERMES|AGY|ANTIGRAVITY|OPENCODE)_/i;
// Command substitution, backticks, and `${VAR:-default}`-style parameter operators cannot be resolved statically.
const DYNAMIC_SHELL_RE = /\$\(|`|\$\{[A-Za-z_][A-Za-z0-9_]*[^A-Za-z0-9_}]/;
const POSIX_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)/g;
const POSIX_AND_WIN_VAR_RE = /\$\{([A-Za-z_][A-Za-z0-9_]*)\}|\$([A-Za-z_][A-Za-z0-9_]*)|%([A-Za-z_][A-Za-z0-9_]*)%/g;
const BARE_COMMAND_RE = /^[A-Za-z0-9_][A-Za-z0-9_.+-]*$/;
const WIN_CMDLET_RE = /^[A-Z][a-z]+-[A-Z][A-Za-z]+$/;

// sh/bash/zsh keywords and builtins: matched case-sensitively, because POSIX shells are case-sensitive.
const POSIX_BUILTINS = new Set([
  'alias', 'bg', 'break', 'builtin', 'case', 'cd', 'command', 'continue', 'declare', 'dirs', 'disown',
  'echo', 'eval', 'exec', 'exit', 'export', 'false', 'fc', 'fg', 'for', 'function', 'getopts', 'hash',
  'if', 'jobs', 'kill', 'let', 'local', 'logout', 'popd', 'printf', 'pushd', 'pwd', 'read', 'readonly',
  'return', 'select', 'set', 'shift', 'shopt', 'source', 'test', 'time', 'times', 'trap', 'true', 'type',
  'typeset', 'ulimit', 'umask', 'unalias', 'unset', 'until', 'wait', 'while',
]);
// cmd.exe internal commands: Windows only, matched case-insensitively.
const CMD_BUILTINS = new Set([
  'assoc', 'call', 'cd', 'chdir', 'cls', 'color', 'copy', 'del', 'dir', 'echo', 'endlocal', 'erase',
  'exit', 'for', 'ftype', 'goto', 'if', 'md', 'mkdir', 'mklink', 'move', 'path', 'pause', 'popd',
  'prompt', 'pushd', 'rd', 'rem', 'ren', 'rename', 'rmdir', 'set', 'setlocal', 'shift', 'start',
  'time', 'title', 'type', 'ver', 'vol',
]);

function isShellBuiltin(name) {
  if (POSIX_BUILTINS.has(name)) return true;
  if (!IS_WIN) return false;
  const lower = name.toLowerCase();
  return POSIX_BUILTINS.has(lower) || CMD_BUILTINS.has(lower);
}

function lookupEnv(env, name) {
  if (!env || typeof name !== 'string') return undefined;
  if (Object.hasOwn(env, name)) return env[name];
  if (IS_WIN) {
    const lower = name.toLowerCase();
    for (const key of Object.keys(env)) {
      if (key.toLowerCase() === lower) return env[key];
    }
  }
  return undefined;
}

/**
 * Local PATH directories for one lookup. Relative entries (and empty POSIX entries, which mean
 * the current directory) resolve against the hook's run directory. Remote shares are skipped.
 */
function parseHookPathDirs(pathEnv, runDir) {
  let unknown = false;
  const dirs = [];
  for (const part of String(pathEnv).split(IS_WIN ? ';' : ':')) {
    let dir = part.trim().replace(/^"|"$/g, '');
    if (!dir) {
      if (IS_WIN) continue;
      dir = '.';
    }
    if (!isAbsolutePathAnyPlatform(dir)) {
      if (!runDir) {
        unknown = true;
        continue;
      }
      dir = path.resolve(runDir, dir);
    }
    if (isRemoteOrWslUncPath(dir)) {
      unknown = true;
      continue;
    }
    dirs.push(dir);
  }
  const { native, interop } = partitionWslPathDirs(uniqueDirs(dirs));
  return { native, interop, unknown };
}

function buildPathResolver(pathEnv, pathExt, runDir) {
  const hasPath = typeof pathEnv === 'string' && pathEnv.trim().length > 0;
  const { native, interop, unknown } = hasPath ? parseHookPathDirs(pathEnv, runDir) : { native: [], interop: [], unknown: true };
  const winExts = IS_WIN ? getWinPathExts(pathExt) : null;
  const cache = new Map();
  /** @returns {boolean | null} null when the answer is unknown */
  return (name) => {
    if (!hasPath) return null;
    const key = IS_WIN ? name.toLowerCase() : name;
    if (cache.has(key)) return cache.get(key);
    // WSL interop dirs (/mnt/<drive>) are probed only on a miss, because 9P stats are slow.
    const hit = Boolean(findExecutableInDirs(name, native, winExts) || (interop.length && findExecutableInDirs(name, interop, winExts)));
    // A miss is only "missing" when every PATH entry was checked locally.
    const result = hit ? true : unknown ? null : false;
    cache.set(key, result);
    return result;
  };
}

/**
 * Build the shared, cached lookup state for one hook scan.
 *
 * @param {{ homeDir: string, workDir?: string | null, env?: Record<string, string | undefined> | null }} params
 */
export function createHookCheckContext({ homeDir, workDir = null, env = null }) {
  const effEnv = env || process.env;
  const resolvers = new Map();
  /**
   * @param {string} name
   * @param {Record<string, string | null> | null} [vars] per-hook overrides; `PATH` / `PATHEXT` here win over the environment
   * @param {string | null} [runDir] directory the hook runs in, for relative PATH entries
   * @returns {boolean | null} null when the answer is unknown
   */
  const commandExists = (name, vars = null, runDir = null) => {
    const pathOverride = vars ? lookupEnv(vars, 'PATH') : undefined;
    const extOverride = vars ? lookupEnv(vars, 'PATHEXT') : undefined;
    if (pathOverride === null || extOverride === null) return null;
    const pathEnv = pathOverride ?? lookupEnv(effEnv, 'PATH');
    const pathExt = extOverride ?? lookupEnv(effEnv, 'PATHEXT');
    const key = `${pathEnv ?? ''}\0${pathExt ?? ''}\0${runDir ?? ''}`;
    if (!resolvers.has(key)) resolvers.set(key, buildPathResolver(pathEnv, pathExt, runDir));
    return resolvers.get(key)(name);
  };
  const vars = { HOME: homeDir };
  if (IS_WIN) vars.USERPROFILE = homeDir;
  if (workDir) {
    vars.CLAUDE_PROJECT_DIR = workDir;
    vars.GEMINI_PROJECT_DIR = workDir;
  }
  /**
   * Exact-name file lookup on PATH, as bash and sh do for a slashless script operand
   * (the file must be readable, not executable, and PATHEXT does not apply).
   *
   * @returns {boolean | null} null when the answer is unknown
   */
  const fileOnPath = (name, vars = null, runDir = null) => {
    const pathOverride = vars ? lookupEnv(vars, 'PATH') : undefined;
    if (pathOverride === null) return null;
    const pathEnv = pathOverride ?? lookupEnv(effEnv, 'PATH');
    if (typeof pathEnv !== 'string' || !pathEnv.trim()) return null;
    const { native, interop, unknown } = parseHookPathDirs(pathEnv, runDir);
    const hit = [...native, ...interop].some((dir) => {
      const cand = path.join(dir, name);
      if (!statSafe(cand)?.isFile()) return false;
      try {
        fs.accessSync(cand, fs.constants.R_OK);
        return true;
      } catch {
        return false;
      }
    });
    return hit ? true : unknown ? null : false;
  };
  return { homeDir, workDir, env: effEnv, vars, commandExists, fileOnPath };
}

/**
 * Derive a context with extra harness-provided variables (`null` value = injected at run time, value unknown).
 *
 * @param {ReturnType<typeof createHookCheckContext>} ctx
 * @param {Record<string, string | null>} extraVars
 */
export function withHookVars(ctx, extraVars) {
  if (!extraVars || Object.keys(extraVars).length === 0) return ctx;
  return { ...ctx, vars: { ...ctx.vars, ...extraVars } };
}

/**
 * Expand `~`, `$VAR`, `${VAR}` (and `%VAR%` on Windows) in one command token.
 * Literal markers from the tokenizer are restored without expansion.
 *
 * @returns {{ value: string, unset: string[], dynamic: boolean }}
 */
export function expandHookToken(raw, ctx) {
  let value = String(raw ?? '').trim();
  if (DYNAMIC_SHELL_RE.test(value)) return { value: restoreLiterals(value), unset: [], dynamic: true };
  const unset = [];
  let dynamic = false;
  value = value.replace(IS_WIN ? POSIX_AND_WIN_VAR_RE : POSIX_VAR_RE, (match, braced, bare, pct) => {
    const name = braced || bare || pct;
    const known = Object.hasOwn(ctx.vars, name) ? ctx.vars[name] : lookupEnv(ctx.vars, name);
    if (typeof known === 'string') return known;
    if (known === null) {
      dynamic = true;
      return match;
    }
    const fromEnv = lookupEnv(ctx.env, name);
    if (typeof fromEnv === 'string') return fromEnv;
    if (HARNESS_VAR_PREFIX_RE.test(name)) {
      dynamic = true;
      return match;
    }
    if (!unset.includes(name)) unset.push(name);
    return match;
  });
  if (/^~[\\/]/.test(value)) value = path.join(ctx.homeDir, value.slice(2));
  else if (value === '~') value = ctx.homeDir;
  return { value: restoreLiterals(value), unset, dynamic };
}

const LITERAL_EXPANSION = (raw) => ({ value: String(raw ?? '').trim(), unset: [], dynamic: false });

function isPathLike(token) {
  return isAbsolutePathAnyPlatform(token) || /^~[\\/]/.test(token) || token.includes('/') || token.includes('\\');
}

const LONE_VAR_RE = /^(?:\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%)$/;
const HAS_VAR_RE = /\$\{?[A-Za-z_]|%[A-Za-z_][A-Za-z0-9_]*%/;

// zsh option names (case and underscores ignored) that read commands from stdin, like `-s`.
const ZSH_STDIN_OPTION_NAMES = new Set(['stdin', 'shinstdin']);
// `set -o` names bash accepts (sh/dash accept a subset). Any other `-o` name makes bash exit with an error.
const BASH_SET_O_NAMES = new Set([
  'allexport', 'braceexpand', 'emacs', 'errexit', 'errtrace', 'functrace', 'hashall', 'histexpand', 'history',
  'ignoreeof', 'interactive-comments', 'keyword', 'monitor', 'noclobber', 'noexec', 'noglob', 'nolog', 'notify',
  'nounset', 'onecmd', 'physical', 'pipefail', 'posix', 'privileged', 'verbose', 'vi', 'xtrace',
]);
/**
 * @typedef {{ inline: boolean, script: string | null, invalidOption?: string, zshPathScript?: boolean }} ScriptArgResult
 * `inline: true` means the runner gets code inline or from stdin, so there is no script file to check.
 */
/** @type {ScriptArgResult} */
const NO_SCRIPT = Object.freeze({ inline: false, script: null });
/** @type {ScriptArgResult} */
const UNKNOWN = Object.freeze({ inline: true, script: null });

// An unquoted expansion that is empty: the shell drops the word entirely.
const VANISHED = Symbol('vanished');

/**
 * Resolve one shell word as the shell sees it, so `"$MODE"` or `$MODE` may be an option.
 * Returns `undefined` when the value cannot be known statically, and `VANISHED` when the word
 * disappears. When `allowUnset` is false, any unset variable makes expansion incomplete
 * (`undefined`); when true, longer words keep raw text so operands like `$UNSET/run.sh` still
 * report the unset variable name.
 *
 * @param {{ text: string, quoted: boolean } | undefined} word
 * @param {(raw: string) => { value: string, unset: string[], dynamic: boolean }} expand
 * @param {boolean} [allowUnset]
 * @returns {string | null | undefined | typeof VANISHED}
 */
function resolveShellWord(word, expand, allowUnset = false) {
  if (!word) return null;
  if (DYNAMIC_SHELL_RE.test(word.text)) return undefined;
  if (!HAS_VAR_RE.test(word.text)) return restoreLiterals(word.text);
  const exp = expand(word.text);
  if (exp.dynamic) return undefined;
  if (exp.unset.length) {
    if (!allowUnset) return undefined;
    if (LONE_VAR_RE.test(word.text)) {
      // A lone unset variable: quoted it is an empty word, unquoted the word vanishes.
      return word.quoted ? '' : undefined;
    }
  }
  // Inside a longer word (`$UNSET/run.sh`) the shape still decides; the caller reports the unset name.
  // An unquoted expansion that is empty vanishes, and one with spaces splits into several words.
  if (!word.quoted && exp.value === '') return VANISHED;
  if (!word.quoted && /\s/.test(exp.value)) return undefined;
  return exp.value;
}

/**
 * Find the script operand of `sh`/`bash`/`zsh`, reading options up to the first operand.
 * `-s` (also in clusters such as `-es`) and, for zsh, the named options `stdin` /
 * `shinstdin` select stdin mode. bash and sh read `-o` / `-O` values from the next word;
 * zsh's only value flag is `-o`, whose value may also be attached. zsh named and long options
 * (`no` prefix, `+o`, `+-`) and `+s` apply in order; bare `+-` and `-b`/`+b` end zsh options.
 * bash `+s` keeps stdin mode after `-s`, so it gives `UNKNOWN`, which is never reported as broken.
 *
 * @param {Array<{ text: string, quoted: boolean }>} words
 * @returns {ScriptArgResult}
 */
function findShellScriptArg(words, startIdx, shellBase, expand) {
  const isZsh = shellBase === 'zsh';
  let stdin = false;
  let unknown = false;
  let pathScript = false;
  // A zsh named option (`-o name`, `+o name`, `--name`, `+-name`): case and `_` are ignored,
  // `-` is ignored only in `--name` / `+-name` long forms, and a `no` prefix inverts it.
  const applyNamedOption = (name, on, stripHyphens = false) => {
    if (!isZsh) return;
    let norm = name.toLowerCase().replace(stripHyphens ? /[-_]/g : /_/g, '');
    let enable = on;
    if (norm.startsWith('no')) {
      norm = norm.slice(2);
      enable = !on;
    }
    if (ZSH_STDIN_OPTION_NAMES.has(norm)) stdin = enable;
    else if (norm === 'pathscript') pathScript = enable;
  };
  const endOptions = (nextIdx) => {
    if (stdin || unknown) return UNKNOWN;
    let k = nextIdx;
    while (k < words.length && resolveShellWord(words[k], expand, true) === VANISHED) k++;
    if (k >= words.length) return NO_SCRIPT;
    if (resolveShellWord(words[k], expand, true) === undefined) return UNKNOWN;
    return { inline: false, script: words[k].text, zshPathScript: pathScript };
  };
  const operand = (j, value) => {
    if (stdin || unknown) return UNKNOWN;
    const word = words[j];
    // An empty operand fails in sh/bash/zsh (`sh ""` exits 127), so check it as a missing script.
    if (value === '') return { inline: false, script: word.text };
    if (isPathLike(value) || SCRIPT_FILE_EXT_RE.test(value)) return { inline: false, script: word.text, zshPathScript: pathScript };
    // `sh "$HOOK_SCRIPT"` names a script through a variable. An unquoted lone `$VAR` may
    // expand to nothing or to flags, so it cannot be classified.
    if (word.quoted && HAS_VAR_RE.test(word.text)) return { inline: false, script: word.text, zshPathScript: pathScript };
    return NO_SCRIPT;
  };

  for (let j = startIdx; j < words.length; j++) {
    const value = resolveShellWord(words[j], expand, true);
    if (value === VANISHED) continue;
    if (value === undefined || value === null) return UNKNOWN;
    // `--`, lone `-`, and zsh's bare `+-` end options: the next word is the script, whatever its name.
    if (value === '--' || value === '-' || (isZsh && value === '+-')) return endOptions(j + 1);
    if (value.length < 2 || (value[0] !== '-' && value[0] !== '+')) return operand(j, value);
    // Option words whose variable expansion is incomplete cannot be matched statically.
    if (resolveShellWord(words[j], expand) === undefined) return UNKNOWN;
    if (isRunnerInlineCodeFlag('shell', value)) return UNKNOWN;
    // zsh long options: `--name` sets and `+-name` unsets, applied in order.
    if (isZsh && value.startsWith('+-')) {
      const optName = value.slice(2);
      if (optName === 'version' || optName === 'help') return NO_SCRIPT;
      applyNamedOption(optName, false, true);
      continue;
    }
    if (value.startsWith('--')) {
      if (value === '--version' || value === '--help') return NO_SCRIPT;
      if (isZsh) applyNamedOption(value.slice(2), true, true);
      if (!value.includes('=') && RUNNER_VALUE_FLAGS.shell.has(value)) j++;
      continue;
    }
    if (SHELL_SINGLE_DASH_LONG_OPTS.has(value.toLowerCase())) {
      if (!isZsh && (value === '-version' || value === '-help')) return NO_SCRIPT;
      continue;
    }
    const on = value[0] === '-';
    let takeNext = 0;
    let stopOptions = false;
    for (let k = 1; k < value.length; k++) {
      const ch = value[k];
      // An invalid option character ends what this checker can model in the cluster (zsh allows 0-9).
      if (!(isZsh ? /[A-Za-z0-9]/ : /[A-Za-z]/).test(ch)) break;
      if (ch === 'b' && isZsh) {
        stopOptions = true;
      } else if (ch === 's') {
        // zsh `+s` turns stdin mode off; bash keeps it after `-s +s`, so bash `+s` is unknown.
        if (on || isZsh) stdin = on;
        else unknown = true;
      } else if (ch === 'o' && isZsh && k + 1 < value.length) {
        applyNamedOption(value.slice(k + 1), on, false);
        break;
      } else if (ch === 'o' || (!isZsh && ch === 'O')) {
        let nameIdx = j + 1 + takeNext;
        while (nameIdx < words.length && resolveShellWord(words[nameIdx], expand) === VANISHED) nameIdx++;
        const nameWord = words[nameIdx];
        const name = resolveShellWord(nameWord, expand);
        if (name === undefined || name === VANISHED) return UNKNOWN;
        if (ch === 'o' && name && !isZsh && !BASH_SET_O_NAMES.has(name)) {
          // `bash -onoclobber ./x.sh`: bash reads `./x.sh` as the option name and exits.
          return { inline: false, script: null, invalidOption: nameWord.text };
        }
        if (ch === 'o' && name) applyNamedOption(name, on, false);
        takeNext = nameIdx - j;
      }
    }
    j += takeNext;
    if (stopOptions) return endOptions(j + 1);
  }
  return NO_SCRIPT;
}

function unsetVarIssue(name) {
  return { broken: true, issue: `Hook command uses unset variable $${name}` };
}

function checkBareCommand(name, displayToken, { ctx, lookupVars, runDir, literalArgv }) {
  // A shell string may hold syntax the simple tokenizer cannot parse; an argv name is exact.
  if (!literalArgv && !BARE_COMMAND_RE.test(name)) return null;
  // An argv array is exec'd directly: shell builtins do not exist there.
  if (!literalArgv && (isShellBuiltin(name) || (IS_WIN && WIN_CMDLET_RE.test(name)))) return null;
  if (ctx.commandExists(name, lookupVars, runDir) !== false) return null;
  // Report the token as written: an expanded `$VAR` value may be a secret the redactor cannot recognize.
  return { broken: true, issue: `Hook command not found on PATH: ${redactHookDisplayText(restoreLiterals(displayToken))}` };
}

function uniqueDirs(dirs) {
  const out = [];
  const seen = new Set();
  for (const d of dirs) {
    if (typeof d !== 'string' || !d.trim()) continue;
    const norm = normalizeFsPath(d);
    if (seen.has(norm)) continue;
    seen.add(norm);
    out.push(d);
  }
  return out;
}

/**
 * @param {Array<{ text: string, quoted: boolean }>} words
 * @returns {ScriptArgResult}
 */
function findRunnerScriptArg(words, startIdx, runnerFamily, expand, runnerBase = '') {
  if (runnerFamily === 'shell') return findShellScriptArg(words, startIdx, runnerBase, expand);
  const valueFlags = runnerFamily ? RUNNER_VALUE_FLAGS[runnerFamily] : null;
  for (let j = startIdx; j < words.length; j++) {
    const raw = words[j].text;
    // Classify a quoted variable by its value (`sh "$MODE" 'echo ok'` with MODE=-c runs inline code),
    // but return the token as written so diagnostics never show the expanded value.
    let arg = raw;
    if (words[j].quoted && HAS_VAR_RE.test(raw)) {
      const exp = expand(raw);
      if (!exp.unset.length && !exp.dynamic) arg = exp.value;
      // An empty operand: node, perl and ruby read the program from stdin, and python3 '' runs a
      // `__main__.py` it finds through the cwd or PYTHONPATH, so it stays unknown. (Shells: see above.)
      if (!arg) return NO_SCRIPT;
    }
    if (!arg) continue;
    const lowerArg = arg.toLowerCase();
    if (isRunnerInlineCodeFlag(runnerFamily, arg)) {
      // Inline snippet execution (e.g. `node -e "..."`, `bash -lc "..."`), not a script file path
      return { inline: true, script: null };
    }
    if (arg === '--') return { inline: false, script: words[j + 1]?.text ?? null };
    if (arg === '--version' || arg === '--help') return NO_SCRIPT;
    if (runnerFamily === 'pwsh' && (lowerArg === '-file' || lowerArg === '-f')) {
      return { inline: false, script: words[j + 1]?.text ?? null };
    }
    if ((runnerFamily === 'bun' || runnerFamily === 'deno') && lowerArg === 'run') continue;
    if (arg.startsWith('-') || (runnerFamily === 'shell' && (arg === '+o' || arg === '+O'))) {
      const flagLookup = runnerFamily === 'pwsh' || arg.startsWith('--') ? lowerArg : arg;
      if (!arg.includes('=') && valueFlags && valueFlags.has(flagLookup)) {
        // Skip the value argument belonging to this option (e.g. `node --require ./preload.js ./entry.js`)
        j++;
      } else if (
        runnerFamily !== 'pwsh' &&
        arg.startsWith('-') &&
        !arg.startsWith('--') &&
        !arg.includes('=') &&
        arg.length > 2 &&
        valueFlags
      ) {
        const attachedValueFlags = RUNNER_ATTACHED_VALUE_SHORT_FLAGS[runnerFamily];
        for (let k = 1; k < arg.length; k++) {
          const ch = arg[k];
          if (!/[A-Za-z]/.test(ch)) break;
          if (attachedValueFlags && attachedValueFlags.has(ch)) break;
          if (valueFlags.has(`-${ch}`)) {
            if (k === arg.length - 1) j++;
            break;
          }
        }
      }
      continue;
    }
    if (isPathLike(arg) || SCRIPT_FILE_EXT_RE.test(arg)) return { inline: false, script: raw };
    // `sh "$HOOK_SCRIPT"` names a script through a variable. An unquoted lone `$VAR` may
    // expand to nothing or to flags, so it cannot be classified.
    if (HAS_VAR_RE.test(raw) && words[j].quoted) return { inline: false, script: raw };
    return { inline: false, script: null };
  }
  return { inline: false, script: null };
}

/**
 * Statically check one hook command for a missing command, script, or unset variable.
 *
 * A string runs through a shell: variables expand, and builtins need no PATH entry. An
 * argv array (Codex `notify`) is exec'd as is: no expansion, no builtins.
 * Relative scripts resolve against `baseDir` for workspace hooks. Global hooks run in the
 * active project, so they also try `workDir`, then `extraBaseDirs` (for example the hook
 * config directory), and are broken only when no base holds the script.
 *
 * @param {string | string[]} rawCommand
 * @param {{ homeDir: string, baseDir?: string | null, workDir?: string | null, scope?: string,
 *   extraBaseDirs?: string[], ctx?: ReturnType<typeof createHookCheckContext> | null }} opts
 * @returns {{ broken: boolean, issue: string | null }}
 */
export function detectBrokenHookScript(rawCommand, { homeDir, baseDir, workDir, scope = 'Workspace', extraBaseDirs = [], ctx = null }) {
  const literalArgv = Array.isArray(rawCommand);
  const words = literalArgv
    ? rawCommand.map((t) => String(t ?? '').trim()).filter(Boolean).map((text) => ({ text, quoted: true }))
    : typeof rawCommand === 'string' && rawCommand.trim()
      ? tokenizeShellWords(rawCommand.trim())
      : [];
  if (words.length === 0) return OK;
  const check = ctx || createHookCheckContext({ homeDir, workDir });
  const expand = literalArgv ? LITERAL_EXPANSION : (raw) => expandHookToken(raw, check);
  const runDir = scope === 'Global' ? workDir || baseDir || null : baseDir || workDir || null;

  // Leading `NAME=value` assignments set the environment of the command they precede. The shell
  // expands that command's own words before they apply, so they only affect the PATH lookup.
  let idx = 0;
  const inlineVars = {};
  const leadingAssignments = literalArgv ? 0 : words.findIndex((w) => !/^[A-Za-z_][A-Za-z0-9_]*=/.test(w.text));
  const assignmentCount = leadingAssignments === -1 ? words.length : leadingAssignments;
  while (idx < assignmentCount) {
    const word = words[idx].text;
    const eq = word.indexOf('=');
    // `NAME=$(cmd args) tool`: the simple tokenizer cannot find where the substitution ends.
    if (/\$\(|`/.test(word)) return OK;
    const val = expandHookToken(word.slice(eq + 1), withHookVars(check, inlineVars));
    inlineVars[word.slice(0, eq)] = val.unset.length || val.dynamic ? null : val.value;
    idx++;
  }
  if (idx >= words.length) return OK;
  const lookupVars = { ...check.vars, ...inlineVars };

  const firstRaw = words[idx].text;
  const firstExp = expand(firstRaw);
  if (firstExp.unset.length) return unsetVarIssue(firstExp.unset[0]);
  if (firstExp.dynamic) return OK;
  const first = firstExp.value;
  const firstIsPath = isPathLike(first);
  if (!firstIsPath) {
    const cmdIssue = checkBareCommand(first, firstRaw, { ctx: check, lookupVars, runDir, literalArgv });
    if (cmdIssue) return cmdIssue;
  }

  const firstBase = path.basename(first).toLowerCase();
  let candidateScript = null;
  let invokedDirectly = false;
  let zshPathScript = false;
  if (HOOK_SCRIPT_RUNNERS.has(firstBase)) {
    if (firstIsPath && isAbsolutePathAnyPlatform(first) && !isRemoteOrWslUncPath(first) && !statSafe(first)) {
      return { broken: true, issue: `Missing hook command: ${redactHookDisplayText(restoreLiterals(firstRaw))}` };
    }
    const found = findRunnerScriptArg(words, idx + 1, getRunnerFamily(firstBase), expand, firstBase);
    if (found.inline) return OK;
    if (found.invalidOption) {
      return {
        broken: true,
        issue: `Hook command passes an invalid ${firstBase} option name: ${redactHookDisplayText(restoreLiterals(found.invalidOption))}`,
      };
    }
    candidateScript = found.script;
    zshPathScript = Boolean(found.zshPathScript);
  } else if (firstIsPath) {
    candidateScript = firstRaw;
    invokedDirectly = true;
  }
  if (!candidateScript) return OK;

  const referencesProjectDir = !literalArgv && PROJECT_DIR_VAR_RE.test(candidateScript);
  const exp = invokedDirectly ? firstExp : expand(candidateScript);
  if (exp.unset.length) return unsetVarIssue(exp.unset[0]);
  if (exp.dynamic) return OK;
  const expanded = exp.value;
  // Never probe remote SMB/UNC or WSL UNC network shares automatically during scans
  if (isRemoteOrWslUncPath(expanded)) return OK;

  const displayScript = redactHookDisplayText(restoreLiterals(candidateScript));
  // bash and sh also search PATH for a script operand without a slash (zsh only with PATH_SCRIPT,
  // which is off by default).
  const shellSearchesPath =
    !invokedDirectly &&
    getRunnerFamily(firstBase) === 'shell' &&
    (zshPathScript || !/^zsh(?:\.exe)?$/.test(firstBase)) &&
    !isPathLike(expanded);
  const missingScript = (issue) =>
    shellSearchesPath && expanded && check.fileOnPath(expanded, lookupVars, runDir) !== false ? OK : { broken: true, issue };
  let resolved;
  if (isAbsolutePathAnyPlatform(expanded)) {
    resolved = expanded;
  } else if (scope === 'Global') {
    const bases = uniqueDirs([workDir, baseDir, ...(Array.isArray(extraBaseDirs) ? extraBaseDirs : [])]);
    if (bases.length === 0) return OK;
    const candidates = bases.map((b) => path.resolve(b, expanded));
    const found = candidates.find((cand) => {
      const s = statSafe(cand);
      return Boolean(s && s.isFile());
    });
    if (!found) {
      return missingScript(`Missing hook script: ${displayScript} (relative path not found in the project or hook config directory)`);
    }
    resolved = found;
  } else {
    resolved = baseDir ? path.resolve(baseDir, expanded) : expanded;
  }

  const st = statSafe(resolved);
  if (st && st.isFile()) {
    if (invokedDirectly && !IS_WIN) {
      try {
        fs.accessSync(resolved, fs.constants.X_OK);
      } catch {
        return { broken: true, issue: `Hook script is not executable: ${displayScript}` };
      }
    }
    return OK;
  }
  if (scope === 'Global' && referencesProjectDir) return OK;
  return missingScript(`Missing hook script: ${displayScript}`);
}
