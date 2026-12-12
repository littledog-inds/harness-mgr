/**
 * Static checks for one hook command (#635): runner script paths, bare command names on PATH,
 * relative script bases, and variables the harness environment cannot expand.
 * Pure filesystem probes only; never spawns the hook command.
 */
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, IS_WSL, normalizeFsPath } from '../platform.js';
import { getWinPathExts } from '../fs-safe.js';
import { partitionWslPathDirs } from '../inventory-cache.js';
import {
  findExecutableInDirs,
  isAbsolutePathAnyPlatform,
  isRemoteOrWslUncPath,
  parsePathEnvDirs,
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

function tokenizeSimpleCommand(cmd) {
  const tokens = [];
  if (typeof cmd !== 'string') return tokens;
  let i = 0;
  const len = cmd.length;
  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) i++;
    if (i >= len) break;
    let tok = '';
    while (i < len && !/\s/.test(cmd[i])) {
      const ch = cmd[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < len && cmd[i] !== quote) {
          if (cmd[i] === '\\' && quote === '"' && i + 1 < len && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
            tok += cmd[i + 1];
            i += 2;
            continue;
          }
          tok += cmd[i++];
        }
        if (i < len && cmd[i] === quote) i++;
      } else {
        tok += cmd[i++];
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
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

function buildPathResolver(pathEnv, pathExt) {
  const hasPath = typeof pathEnv === 'string' && pathEnv.trim().length > 0;
  const allDirs = hasPath ? parsePathEnvDirs(pathEnv) : [];
  // Remote SMB/UNC PATH entries are never probed during scans; a local miss is then "unknown".
  const dirs = allDirs.filter((d) => !isRemoteOrWslUncPath(d));
  const skippedRemote = dirs.length !== allDirs.length;
  const winExts = IS_WIN ? getWinPathExts(pathExt) : null;
  const interopDirs = hasPath && IS_WSL ? partitionWslPathDirs(pathEnv.split(':')).interop : [];
  const cache = new Map();
  /** @returns {boolean | null} null when the answer is unknown */
  return (name) => {
    if (!hasPath) return null;
    const key = IS_WIN ? name.toLowerCase() : name;
    if (cache.has(key)) return cache.get(key);
    // WSL interop dirs (/mnt/<drive>) are probed only on a miss, because 9P stats are slow.
    const hit = Boolean(
      findExecutableInDirs(name, dirs, winExts) || (interopDirs.length && findExecutableInDirs(name, interopDirs, winExts))
    );
    const result = hit ? true : skippedRemote ? null : false;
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
   * @param {Record<string, string | null>} [vars] per-hook overrides; `PATH` / `PATHEXT` here win over the environment
   * @returns {boolean | null} null when PATH is unknown
   */
  const commandExists = (name, vars = null) => {
    const pathOverride = vars ? lookupEnv(vars, 'PATH') : undefined;
    const extOverride = vars ? lookupEnv(vars, 'PATHEXT') : undefined;
    if (pathOverride === null || extOverride === null) return null;
    const pathEnv = pathOverride ?? lookupEnv(effEnv, 'PATH');
    const pathExt = extOverride ?? lookupEnv(effEnv, 'PATHEXT');
    const key = `${pathEnv ?? ''}\0${pathExt ?? ''}`;
    if (!resolvers.has(key)) resolvers.set(key, buildPathResolver(pathEnv, pathExt));
    return resolvers.get(key)(name);
  };
  const vars = { HOME: homeDir };
  if (IS_WIN) vars.USERPROFILE = homeDir;
  if (workDir) {
    vars.CLAUDE_PROJECT_DIR = workDir;
    vars.GEMINI_PROJECT_DIR = workDir;
  }
  return { homeDir, workDir, env: effEnv, vars, commandExists };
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
 *
 * @returns {{ value: string, unset: string[], dynamic: boolean }}
 */
export function expandHookToken(raw, ctx) {
  let value = String(raw ?? '').trim();
  if (DYNAMIC_SHELL_RE.test(value)) return { value, unset: [], dynamic: true };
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
  return { value, unset, dynamic };
}

function isPathLike(token) {
  return isAbsolutePathAnyPlatform(token) || /^~[\\/]/.test(token) || token.includes('/') || token.includes('\\');
}

function unsetVarIssue(name) {
  return { broken: true, issue: `Hook command uses unset variable $${name}` };
}

function checkBareCommand(name, displayToken, ctx) {
  if (!BARE_COMMAND_RE.test(name) || isShellBuiltin(name)) return null;
  if (IS_WIN && WIN_CMDLET_RE.test(name)) return null;
  if (ctx.commandExists(name, ctx.vars) !== false) return null;
  // Report the token as written: an expanded `$VAR` value may be a secret the redactor cannot recognize.
  return { broken: true, issue: `Hook command not found on PATH: ${redactHookDisplayText(displayToken)}` };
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

function findRunnerScriptArg(tokens, startIdx, runnerFamily) {
  const valueFlags = runnerFamily ? RUNNER_VALUE_FLAGS[runnerFamily] : null;
  for (let j = startIdx; j < tokens.length; j++) {
    const arg = tokens[j];
    if (!arg) continue;
    const lowerArg = arg.toLowerCase();
    if (isRunnerInlineCodeFlag(runnerFamily, arg)) {
      // Inline snippet execution (e.g. `node -e "..."`, `bash -lc "..."`), not a script file path
      return { inline: true, script: null };
    }
    if (arg === '--') return { inline: false, script: tokens[j + 1] ?? null };
    if (runnerFamily === 'pwsh' && (lowerArg === '-file' || lowerArg === '-f')) {
      return { inline: false, script: tokens[j + 1] ?? null };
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
    return { inline: false, script: isPathLike(arg) || SCRIPT_FILE_EXT_RE.test(arg) ? arg : null };
  }
  return { inline: false, script: null };
}

/**
 * Statically check one hook command for a missing command, script, or unset variable.
 *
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
  const tokens = Array.isArray(rawCommand)
    ? rawCommand.map((t) => String(t ?? '').trim()).filter(Boolean)
    : typeof rawCommand === 'string' && rawCommand.trim()
      ? tokenizeSimpleCommand(rawCommand.trim())
      : [];
  if (tokens.length === 0) return OK;
  let check = ctx || createHookCheckContext({ homeDir, workDir });

  // Leading `NAME=value` assignments apply to this command only.
  let idx = 0;
  const inlineVars = {};
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    const eq = tokens[idx].indexOf('=');
    // `NAME=$(cmd args) tool`: the simple tokenizer cannot find where the substitution ends.
    if (/\$\(|`/.test(tokens[idx])) return OK;
    // Expand against the variables so far (`PATH=/opt/bin:$PATH cmd`); anything unresolved is unknown.
    const val = expandHookToken(tokens[idx].slice(eq + 1), withHookVars(check, inlineVars));
    inlineVars[tokens[idx].slice(0, eq)] = val.unset.length || val.dynamic ? null : val.value;
    idx++;
  }
  if (idx >= tokens.length) return OK;
  check = withHookVars(check, inlineVars);

  const firstRaw = tokens[idx];
  const firstExp = expandHookToken(firstRaw, check);
  if (firstExp.unset.length) return unsetVarIssue(firstExp.unset[0]);
  if (firstExp.dynamic) return OK;
  const first = firstExp.value;
  const firstIsPath = isPathLike(first);
  if (!firstIsPath) {
    const cmdIssue = checkBareCommand(first, firstRaw, check);
    if (cmdIssue) return cmdIssue;
  }

  const firstBase = path.basename(first).toLowerCase();
  let candidateScript = null;
  let invokedDirectly = false;
  if (HOOK_SCRIPT_RUNNERS.has(firstBase)) {
    if (firstIsPath && isAbsolutePathAnyPlatform(first) && !isRemoteOrWslUncPath(first) && !statSafe(first)) {
      return { broken: true, issue: `Missing hook command: ${redactHookDisplayText(firstRaw)}` };
    }
    const found = findRunnerScriptArg(tokens, idx + 1, getRunnerFamily(firstBase));
    if (found.inline) return OK;
    candidateScript = found.script;
  } else if (firstIsPath) {
    candidateScript = firstRaw;
    invokedDirectly = true;
  }
  if (!candidateScript) return OK;

  const referencesProjectDir = PROJECT_DIR_VAR_RE.test(candidateScript);
  const exp = invokedDirectly ? firstExp : expandHookToken(candidateScript, check);
  if (exp.unset.length) return unsetVarIssue(exp.unset[0]);
  if (exp.dynamic) return OK;
  const expanded = exp.value;
  // Never probe remote SMB/UNC or WSL UNC network shares automatically during scans
  if (isRemoteOrWslUncPath(expanded)) return OK;

  const displayScript = redactHookDisplayText(candidateScript);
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
      return {
        broken: true,
        issue: `Missing hook script: ${displayScript} (relative path not found in the project or hook config directory)`,
      };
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
  return { broken: true, issue: `Missing hook script: ${displayScript}` };
}
