// Hook and statusline command script checks, shared by the hooks scanner and statusline discovery.
// Kept free of heavy imports so `backup.js` can use it through `statusline/scan.js` without a cycle.

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { isAbsolutePathAnyPlatform, isRemoteOrWslUncPath, redactHookDisplayText, statSafe } from './shared.js';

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

const CLAUDE_PROJECT_DIR_VAR_RE = /\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/;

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

function expandKnownHookVars(rawPath, homeDir, workDir) {
  let out = String(rawPath || '').trim();
  if (/^~[\\/]/.test(out)) {
    out = path.join(homeDir, out.slice(2));
  }
  if (workDir) {
    out = out.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, workDir);
  }
  if (homeDir) {
    out = out.replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  }
  return out;
}

function hasUnexpandedShellVar(p) {
  return /\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|\$\(/.test(p);
}

export function detectBrokenHookScript(rawCommand, { homeDir, baseDir, workDir, scope = 'Workspace', label = 'Hook script' }) {
  const tokens = Array.isArray(rawCommand)
    ? rawCommand.map((t) => String(t ?? '').trim()).filter(Boolean)
    : typeof rawCommand === 'string' && rawCommand.trim()
      ? tokenizeSimpleCommand(rawCommand.trim())
      : [];
  if (tokens.length === 0) {
    return { broken: false, issue: null };
  }
  let idx = 0;
  // Skip leading ENV=VAL assignments
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) {
    idx++;
  }
  if (idx >= tokens.length) return { broken: false, issue: null };

  const first = tokens[idx];
  const firstBase = path.basename(first).toLowerCase();
  let candidateScript = null;
  let invokedDirectly = false;

  if (HOOK_SCRIPT_RUNNERS.has(firstBase)) {
    const runnerFamily = getRunnerFamily(firstBase);
    const valueFlags = runnerFamily ? RUNNER_VALUE_FLAGS[runnerFamily] : null;
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j];
      if (!arg) continue;
      const lowerArg = arg.toLowerCase();
      if (isRunnerInlineCodeFlag(runnerFamily, arg)) {
        // Inline snippet execution (e.g. `node -e "..."`, `bash -lc "..."`), not a script file path
        return { broken: false, issue: null };
      }
      if (arg === '--') {
        if (j + 1 < tokens.length) candidateScript = tokens[j + 1];
        break;
      }
      if (runnerFamily === 'pwsh' && (lowerArg === '-file' || lowerArg === '-f')) {
        if (j + 1 < tokens.length) candidateScript = tokens[j + 1];
        break;
      }
      if ((runnerFamily === 'bun' || runnerFamily === 'deno') && lowerArg === 'run') {
        continue;
      }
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
      if (
        isAbsolutePathAnyPlatform(arg) ||
        /^~[\\/]/.test(arg) ||
        arg.includes('/') ||
        arg.includes('\\') ||
        SCRIPT_FILE_EXT_RE.test(arg)
      ) {
        candidateScript = arg;
      }
      break;
    }
  } else if (
    isAbsolutePathAnyPlatform(first) ||
    /^~[\\/]/.test(first) ||
    /^\.\.?[\\/]/.test(first) ||
    first.includes('/') ||
    first.includes('\\')
  ) {
    candidateScript = first;
    invokedDirectly = true;
  }

  if (!candidateScript) return { broken: false, issue: null };
  const referencesProjectDir = CLAUDE_PROJECT_DIR_VAR_RE.test(candidateScript);
  const expanded = expandKnownHookVars(candidateScript, homeDir, workDir);
  if (hasUnexpandedShellVar(expanded)) return { broken: false, issue: null };
  // Never probe remote SMB/UNC or WSL UNC network shares automatically during scans
  if (isRemoteOrWslUncPath(expanded)) {
    return { broken: false, issue: null };
  }

  const isAbs = isAbsolutePathAnyPlatform(expanded);
  let resolved;
  if (isAbs) {
    resolved = expanded;
  } else if (scope === 'Global') {
    // Global hooks may resolve relative scripts against the active project workDir at runtime.
    // Probe workDir first (and baseDir if distinct); if still absent, treat relative global target as unverified.
    const candidates = [];
    if (workDir) candidates.push(path.resolve(workDir, expanded));
    if (baseDir && (!workDir || normalizeFsPath(baseDir) !== normalizeFsPath(workDir))) {
      candidates.push(path.resolve(baseDir, expanded));
    }
    const found = candidates.find((cand) => {
      const s = statSafe(cand);
      return Boolean(s && s.isFile());
    });
    if (!found) {
      return { broken: false, issue: null };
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
        return {
          broken: true,
          issue: `${label} is not executable: ${redactHookDisplayText(candidateScript)}`,
          scriptPath: resolved,
        };
      }
    }
    return { broken: false, issue: null, scriptPath: resolved };
  }
  if (scope === 'Global' && referencesProjectDir) {
    return { broken: false, issue: null };
  }
  return {
    broken: true,
    issue: `Missing ${label.toLowerCase()}: ${redactHookDisplayText(candidateScript)}`,
  };
}
