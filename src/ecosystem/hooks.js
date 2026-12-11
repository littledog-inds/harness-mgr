import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, getCodexHome, normalizeFsPath } from '../platform.js';
import { formatRedactedCommandForLog } from '../updater.js';
import {
  HOME,
  MAX_ECO_READ_BYTES,
  canonicalizeForFingerprint,
  classifyDuplicateStatus,
  deduplicatePhysicalCopies,
  hasConfirmedPrefixDifference,
  hashTextNormalized,
  isAbsolutePathAnyPlatform,
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  parseTomlStringArray,
  parseTomlStringValue,
  readEcosystemFileBoundedSafe,
  readFileHashInfoSingleFd,
  readJsonBoundedSafe,
  redactHookDisplayText,
  resolveSymlinkTargetSafe,
  sanitizeDisplayUrl,
  statSafe,
} from './shared.js';
import { parseSkillFrontmatter } from './skills.js';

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

function detectBrokenHookScript(rawCommand, { homeDir, baseDir, workDir, scope = 'Workspace' }) {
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
          issue: `Hook script is not executable: ${redactHookDisplayText(candidateScript)}`,
        };
      }
    }
    return { broken: false, issue: null };
  }
  if (scope === 'Global' && referencesProjectDir) {
    return { broken: false, issue: null };
  }
  return {
    broken: true,
    issue: `Missing hook script: ${redactHookDisplayText(candidateScript)}`,
  };
}

function listMarkdownOrPluginFiles(dirPath, allowedExts = null, maxDepth = 2) {
  const results = [];
  function walk(cur, depth, prefix) {
    if (depth > maxDepth) return;
    let entries;
    try {
      entries = fs.readdirSync(cur, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (!entry.name || entry.name.startsWith('.')) continue;
      const full = path.join(cur, entry.name);
      if (entry.isDirectory()) {
        if (depth < maxDepth) {
          walk(full, depth + 1, prefix ? `${prefix}/${entry.name}` : entry.name);
        }
        continue;
      }
      if (!entry.isFile() && !entry.isSymbolicLink()) continue;
      if (allowedExts) {
        const ext = path.extname(entry.name).toLowerCase();
        if (!allowedExts.has(ext)) continue;
      }
      results.push({
        fullPath: full,
        relName: prefix ? `${prefix}/${entry.name}` : entry.name,
        fileName: entry.name,
      });
    }
  }
  walk(dirPath, 1, '');
  return results;
}

function parseCodexTomlHooksAndProfiles(text, filePath, homeDir, workDir) {
  const entries = [];
  if (typeof text !== 'string' || !text) return entries;
  const lines = text.split(/\r?\n/);
  let currentSection = null;
  let pendingHookSection = null;
  let hookIdx = 0;

  const flushPendingHook = () => {
    if (!pendingHookSection || !pendingHookSection.command) {
      pendingHookSection = null;
      return;
    }
    const { event, command, enabled } = pendingHookSection;
    const isEnabled = enabled !== false;
    const check = isEnabled
      ? detectBrokenHookScript(command, { homeDir, baseDir: workDir || homeDir, workDir, scope: 'Global' })
      : { broken: false, issue: null };
    entries.push({
      id: `hook:codex:${event}:${++hookIdx}`,
      kind: 'hook',
      harness: 'codex',
      name: event,
      event,
      scope: 'Global',
      path: filePath,
      command: redactHookDisplayText(command),
      enabled: isEnabled,
      broken: check.broken,
      issue: check.issue,
      _rawSig: hashTextNormalized(`hook:${event}:${isEnabled}:${command}`),
    });
    pendingHookSection = null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;

    const secMatch = line.match(/^\[\[?\s*([^\]\r\n]+?)\s*\]\]?$/);
    if (secMatch) {
      flushPendingHook();
      const secName = secMatch[1].trim();
      currentSection = secName;
      const profMatch = secName.match(/^profiles\.["']?([^"'\]]+)["']?$/i);
      if (profMatch) {
        entries.push({
          id: `hook:codex:profile:${profMatch[1]}`,
          kind: 'plugin',
          harness: 'codex',
          name: `profile:${profMatch[1]}`,
          event: 'profile',
          scope: 'Global',
          path: filePath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
        });
      } else if (/^hooks(?:\.|$)/i.test(secName)) {
        const ev = secName.includes('.') ? secName.split('.').slice(1).join('.') : 'hook';
        pendingHookSection = { event: ev, command: null, enabled: true };
      }
      continue;
    }

    // Top-level `notify = [...]` (single-line or multiline, escape-aware) or `notify = "..."` hook command
    if (!currentSection) {
      const notifyMatch = line.match(/^notify\s*=\s*(.*)$/);
      if (notifyMatch) {
        const rhs = notifyMatch[1].trimStart();
        if (rhs.startsWith('[')) {
          const openCol = rawLine.indexOf('[');
          const arrRes = parseTomlStringArray(lines, lineIdx, openCol + 1);
          lineIdx = arrRes.endLineIdx;
          const parts = arrRes.ok ? arrRes.items.filter((s) => typeof s === 'string' && s.length > 0) : [];
          if (parts.length > 0) {
            const check = detectBrokenHookScript(parts, {
              homeDir,
              baseDir: workDir || homeDir,
              workDir,
              scope: 'Global',
            });
            const safeCmd = redactHookDisplayText(formatRedactedCommandForLog(parts[0], parts.slice(1)));
            entries.push({
              id: `hook:codex:notify:${++hookIdx}`,
              kind: 'hook',
              harness: 'codex',
              name: 'notify',
              event: 'notify',
              scope: 'Global',
              path: filePath,
              command: safeCmd,
              enabled: true,
              broken: check.broken,
              issue: check.issue,
              _rawSig: hashTextNormalized(`notify:${JSON.stringify(parts)}`),
            });
          }
          continue;
        }
        const parsedStr = parseTomlStringValue(rhs);
        if (parsedStr && parsedStr.trim()) {
          const rawCmd = parsedStr.trim();
          const check = detectBrokenHookScript(rawCmd, {
            homeDir,
            baseDir: workDir || homeDir,
            workDir,
            scope: 'Global',
          });
          entries.push({
            id: `hook:codex:notify:${++hookIdx}`,
            kind: 'hook',
            harness: 'codex',
            name: 'notify',
            event: 'notify',
            scope: 'Global',
            path: filePath,
            command: redactHookDisplayText(rawCmd),
            enabled: true,
            broken: check.broken,
            issue: check.issue,
            _rawSig: hashTextNormalized(`notify:${rawCmd}`),
          });
        }
      }
      continue;
    }

    // Structural hook sections `[hooks.<event>]` or `[[hooks]]` (only read `command`, `event`, `enabled`/`disabled`, NEVER tokens/keys!)
    if (pendingHookSection) {
      const cmdMatch = line.match(/^command\s*=\s*(.+)$/);
      if (cmdMatch) {
        const val = parseTomlStringValue(cmdMatch[1]);
        if (val && val.trim()) pendingHookSection.command = val.trim();
        continue;
      }
      const evMatch = line.match(/^event\s*=\s*(.+)$/);
      if (evMatch) {
        const val = parseTomlStringValue(evMatch[1]);
        if (val && val.trim()) pendingHookSection.event = val.trim();
        continue;
      }
      const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
      if (enabledM) {
        pendingHookSection.enabled = enabledM[1].toLowerCase() === 'true';
        continue;
      }
      const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
      if (disabledM) {
        pendingHookSection.enabled = disabledM[1].toLowerCase() !== 'true';
      }
    }
  }

  flushPendingHook();
  return entries;
}

/**
 * Read-only, secret-redacted inventory of harness hooks, plugins, custom commands,
 * custom agents, and statuslines across Claude Code, Antigravity, OpenCode, Codex, and Cursor (#83).
 */
export function scanHooksAndPlugins(opts = {}) {
  const home = opts.homeDir || HOME;
  const workDir = opts.cwd !== undefined ? opts.cwd : process.cwd();
  const hasDistinctWorkspace =
    typeof workDir === 'string' &&
    workDir.trim().length > 0 &&
    normalizeFsPath(workDir) !== normalizeFsPath(home);

  const items = [];
  const seenIds = new Set();
  const rawSigByItem = new WeakMap();
  const fileBackedItems = new WeakSet();
  const pushItem = (entry, rawSig = null) => {
    let id = entry.id;
    let suffix = 2;
    while (seenIds.has(id)) {
      id = `${entry.id}#${suffix++}`;
    }
    seenIds.add(id);
    const { _rawSig, _fileBacked, ...cleanEntry } = entry;
    const finalItem = { ...cleanEntry, id };
    const sig = rawSig || _rawSig || null;
    if (sig) rawSigByItem.set(finalItem, sig);
    if (_fileBacked) fileBackedItems.add(finalItem);
    items.push(finalItem);
  };

  const inspectClaudeSettings = (settingsPath, scope, preloadedObj, effectiveDisableAll) => {
    const obj = preloadedObj;
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
      return;
    }
    const baseDir = scope === 'Workspace' && workDir ? workDir : home;
    const disableAllHooks = Boolean(effectiveDisableAll);

    // hooks by event trigger (PreToolUse, PostToolUse, Stop, Notification, UserPromptSubmit, SessionStart, etc.)
    if (obj.hooks && typeof obj.hooks === 'object' && !Array.isArray(obj.hooks)) {
      for (const [event, rawEntries] of Object.entries(obj.hooks)) {
        const list = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
        let idx = 0;
        for (const entry of list) {
          if (!entry) continue;
          if (typeof entry === 'string') {
            const enabled = !disableAllHooks;
            const check = enabled
              ? detectBrokenHookScript(entry, { homeDir: home, baseDir, workDir, scope })
              : { broken: false, issue: null };
            pushItem({
              id: `hook:claude:${scope}:${event}:${++idx}`,
              kind: 'hook',
              type: 'command',
              harness: 'claude',
              name: event,
              event,
              matcher: null,
              scope,
              path: settingsPath,
              command: redactHookDisplayText(entry),
              enabled,
              broken: check.broken,
              issue: check.issue,
            }, hashTextNormalized(`claude:hook:${event}:${enabled}:${entry}`));
            continue;
          }
          if (typeof entry !== 'object') continue;
          const matcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim() : null;
          const nestedHooks = Array.isArray(entry.hooks) ? entry.hooks : [entry];
          for (const h of nestedHooks) {
            if (!h) continue;
            const enabled =
              !disableAllHooks &&
              entry.enabled !== false &&
              entry.disabled !== true &&
              (typeof h !== 'object' || (h.enabled !== false && h.disabled !== true));
            const explicitType =
              typeof h === 'object' && typeof h.type === 'string' && h.type.trim()
                ? h.type.trim().toLowerCase()
                : null;
            const hookType =
              explicitType ||
              (typeof h === 'object' && typeof h.prompt === 'string' && !h.command && !h.url
                ? 'prompt'
                : typeof h === 'object' && typeof h.url === 'string' && !h.command
                  ? 'http'
                  : 'command');

            if (hookType === 'prompt' || hookType === 'agent') {
              const hookFingerprint = JSON.stringify(canonicalizeForFingerprint(h));
              pushItem({
                id: `hook:claude:${scope}:${event}:${matcher || 'any'}:${++idx}`,
                kind: 'hook',
                type: hookType,
                harness: 'claude',
                name: matcher ? `${event} (${matcher})` : event,
                event,
                matcher,
                scope,
                path: settingsPath,
                command: null,
                enabled,
                broken: false,
                issue: null,
              }, hashTextNormalized(`claude:hook:${event}:${matcher || ''}:${hookType}:${enabled}:${hookFingerprint}`));
              continue;
            }

            const rawCmd =
              typeof h === 'string'
                ? h
                : typeof h.command === 'string'
                  ? h.command
                  : typeof h.url === 'string'
                    ? sanitizeDisplayUrl(h.url)
                    : null;
            const rawOriginal =
              typeof h === 'string'
                ? h
                : typeof h.command === 'string'
                  ? h.command
                  : typeof h.url === 'string'
                    ? h.url
                    : null;
            if (!rawCmd) continue;
            const isUrl = typeof h === 'object' && typeof h.url === 'string' && !h.command;
            const check =
              !enabled || isUrl
                ? { broken: false, issue: null }
                : detectBrokenHookScript(rawCmd, { homeDir: home, baseDir, workDir, scope });
            pushItem({
              id: `hook:claude:${scope}:${event}:${matcher || 'any'}:${++idx}`,
              kind: 'hook',
              type: hookType,
              harness: 'claude',
              name: matcher ? `${event} (${matcher})` : event,
              event,
              matcher,
              scope,
              path: settingsPath,
              command: redactHookDisplayText(rawCmd),
              enabled,
              broken: check.broken,
              issue: check.issue,
            }, hashTextNormalized(`claude:hook:${event}:${matcher || ''}:${hookType}:${enabled}:${rawOriginal || rawCmd}`));
          }
        }
      }
    }

    // enabledPlugins
    if (obj.enabledPlugins && typeof obj.enabledPlugins === 'object') {
      if (Array.isArray(obj.enabledPlugins)) {
        for (const plugName of obj.enabledPlugins) {
          if (typeof plugName !== 'string' || !plugName.trim()) continue;
          pushItem({
            id: `plugin:claude:${scope}:${plugName.trim()}`,
            kind: 'plugin',
            harness: 'claude',
            name: plugName.trim(),
            event: null,
            scope,
            path: settingsPath,
            command: null,
            enabled: true,
            broken: false,
            issue: null,
          });
        }
      } else {
        for (const [plugName, val] of Object.entries(obj.enabledPlugins)) {
          if (typeof plugName !== 'string' || !plugName.trim()) continue;
          pushItem({
            id: `plugin:claude:${scope}:${plugName.trim()}`,
            kind: 'plugin',
            harness: 'claude',
            name: plugName.trim(),
            event: null,
            scope,
            path: settingsPath,
            command: null,
            enabled: Boolean(val),
            broken: false,
            issue: null,
          });
        }
      }
    }

    // statusLine & subagentStatusLine
    for (const slKey of ['statusLine', 'subagentStatusLine']) {
      const cfg = obj[slKey];
      if (!cfg) continue;
      const rawCmd = typeof cfg === 'string' ? cfg : typeof cfg?.command === 'string' ? cfg.command : null;
      if (!rawCmd) continue;
      const enabled =
        !disableAllHooks && (typeof cfg === 'object' ? cfg.enabled !== false && cfg.disabled !== true : true);
      const check = enabled
        ? detectBrokenHookScript(rawCmd, { homeDir: home, baseDir, workDir, scope })
        : { broken: false, issue: null };
      pushItem({
        id: `statusline:claude:${scope}:${slKey}`,
        kind: 'statusline',
        harness: 'claude',
        name: slKey,
        event: slKey,
        scope,
        path: settingsPath,
        command: redactHookDisplayText(rawCmd),
        enabled,
        broken: check.broken,
        issue: check.issue,
      }, hashTextNormalized(`claude:statusline:${slKey}:${enabled}:${rawCmd}`));
    }
  };

  // 1. Claude Code settings, commands, and agents
  // Pre-read all applicable settings layers in precedence order so a higher-precedence
  // `disableAllHooks` (e.g. workspace settings.local.json) applies to inherited layers too.
  const claudeSettingsLayers = [
    { path: path.join(home, '.claude', 'settings.json'), scope: 'Global' },
    { path: path.join(home, '.claude', 'settings.local.json'), scope: 'Global' },
    ...(hasDistinctWorkspace
      ? [
          { path: path.join(workDir, '.claude', 'settings.json'), scope: 'Workspace' },
          { path: path.join(workDir, '.claude', 'settings.local.json'), scope: 'Workspace' },
        ]
      : []),
  ].map((layer) => ({ ...layer, obj: readJsonBoundedSafe(layer.path) }));

  let effectiveClaudeDisableAll = false;
  for (const layer of claudeSettingsLayers) {
    if (layer.obj && typeof layer.obj === 'object' && !Array.isArray(layer.obj)) {
      if (typeof layer.obj.disableAllHooks === 'boolean') {
        effectiveClaudeDisableAll = layer.obj.disableAllHooks;
      }
    }
  }
  for (const layer of claudeSettingsLayers) {
    inspectClaudeSettings(layer.path, layer.scope, layer.obj, effectiveClaudeDisableAll);
  }

  const claudeCmdAgentRoots = [
    { scope: 'Global', base: path.join(home, '.claude') },
    ...(hasDistinctWorkspace ? [{ scope: 'Workspace', base: path.join(workDir, '.claude') }] : []),
  ];
  const mdExts = new Set(['.md']);
  for (const root of claudeCmdAgentRoots) {
    for (const file of listMarkdownOrPluginFiles(path.join(root.base, 'commands'), mdExts)) {
      const cmdName = `/${file.relName.replace(/\.md$/i, '')}`;
      pushItem({
        id: `cmd:claude:${root.scope}:${cmdName}`,
        kind: 'command',
        harness: 'claude',
        name: cmdName,
        event: 'slash-command',
        scope: root.scope,
        path: file.fullPath,
        command: null,
        enabled: true,
        broken: false,
        issue: null,
        _fileBacked: true,
      });
    }
    for (const file of listMarkdownOrPluginFiles(path.join(root.base, 'agents'), mdExts)) {
      const fallback = file.relName.replace(/\.md$/i, '');
      const readRes = readEcosystemFileBoundedSafe(file.fullPath, 32 * 1024);
      const fm = readRes.ok ? parseSkillFrontmatter(readRes.text, fallback) : { name: fallback };
      pushItem({
        id: `agent:claude:${root.scope}:${fallback}`,
        kind: 'agent',
        harness: 'claude',
        name: fm.name || fallback,
        event: 'subagent',
        scope: root.scope,
        path: file.fullPath,
        command: null,
        enabled: true,
        broken: false,
        issue: null,
        _fileBacked: true,
      });
    }
  }

  // 2. Antigravity (`agy`): ~/.gemini/antigravity-cli/ hooks, plugins, rules
  const agyRoot = path.join(home, '.gemini', 'antigravity-cli');
  const agyLayers = ['settings.json', 'hooks.json'].map((cfgName) => {
    const agyCfgPath = path.join(agyRoot, cfgName);
    return { agyCfgPath, agyObj: readJsonBoundedSafe(agyCfgPath) };
  });
  let agyDisableAll = false;
  for (const layer of agyLayers) {
    if (layer.agyObj && typeof layer.agyObj === 'object' && !Array.isArray(layer.agyObj)) {
      if (typeof layer.agyObj.disableAllHooks === 'boolean') {
        agyDisableAll = layer.agyObj.disableAllHooks;
      }
    }
  }
  for (const { agyCfgPath, agyObj } of agyLayers) {
    if (!agyObj || typeof agyObj !== 'object' || Array.isArray(agyObj)) continue;
    if (agyObj.hooks && typeof agyObj.hooks === 'object') {
      for (const [ev, rawList] of Object.entries(agyObj.hooks)) {
        const list = Array.isArray(rawList) ? rawList : [rawList];
        let idx = 0;
        for (const h of list) {
          const rawCmd = typeof h === 'string' ? h : typeof h?.command === 'string' ? h.command : null;
          if (!rawCmd) continue;
          const enabled =
            !agyDisableAll && (typeof h === 'object' ? h.enabled !== false && h.disabled !== true : true);
          const check = enabled
            ? detectBrokenHookScript(rawCmd, { homeDir: home, baseDir: home, workDir, scope: 'Global' })
            : { broken: false, issue: null };
          pushItem({
            id: `hook:agy:${ev}:${++idx}`,
            kind: 'hook',
            harness: 'agy',
            name: ev,
            event: ev,
            scope: 'Global',
            path: agyCfgPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          }, hashTextNormalized(`agy:hook:${ev}:${enabled}:${rawCmd}`));
        }
      }
    }
    const agyPlugs = agyObj.plugins || agyObj.enabledPlugins;
    if (Array.isArray(agyPlugs)) {
      for (const p of agyPlugs) {
        const name = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
        if (!name) continue;
        pushItem({
          id: `plugin:agy:cfg:${name}`,
          kind: 'plugin',
          harness: 'agy',
          name,
          event: null,
          scope: 'Global',
          path: agyCfgPath,
          command: null,
          enabled: typeof p === 'object' ? p.enabled !== false : true,
          broken: false,
          issue: null,
        });
      }
    } else if (agyPlugs && typeof agyPlugs === 'object') {
      for (const [pName, val] of Object.entries(agyPlugs)) {
        pushItem({
          id: `plugin:agy:cfg:${pName}`,
          kind: 'plugin',
          harness: 'agy',
          name: pName,
          event: null,
          scope: 'Global',
          path: agyCfgPath,
          command: null,
          enabled: Boolean(val),
          broken: false,
          issue: null,
        });
      }
    }
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'hooks'))) {
    pushItem({
      id: `hook:agy:file:${file.relName}`,
      kind: 'hook',
      harness: 'agy',
      name: file.relName,
      event: 'hook',
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'plugins'))) {
    pushItem({
      id: `plugin:agy:file:${file.relName}`,
      kind: 'plugin',
      harness: 'agy',
      name: file.relName.replace(/\.(?:json|js|mjs|ts)$/i, ''),
      event: null,
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }
  for (const file of listMarkdownOrPluginFiles(path.join(agyRoot, 'rules'), new Set(['.md', '.txt', '.mdc']))) {
    pushItem({
      id: `rule:agy:file:${file.relName}`,
      kind: 'hook',
      harness: 'agy',
      name: file.relName,
      event: 'rule',
      scope: 'Global',
      path: file.fullPath,
      command: null,
      enabled: true,
      broken: false,
      issue: null,
      _fileBacked: true,
    });
  }

  // 3. OpenCode: ~/.config/opencode/ + workspace project-root opencode.json(c) & .opencode/
  const opencodeRoots = [
    {
      scope: 'Global',
      base: path.join(home, '.config', 'opencode'),
      configCandidates: [
        path.join(home, '.config', 'opencode', 'opencode.json'),
        path.join(home, '.config', 'opencode', 'opencode.jsonc'),
      ],
    },
    ...(hasDistinctWorkspace
      ? [
          {
            scope: 'Workspace',
            base: path.join(workDir, '.opencode'),
            configCandidates: [
              path.join(workDir, 'opencode.json'),
              path.join(workDir, 'opencode.jsonc'),
              path.join(workDir, '.opencode', 'opencode.json'),
              path.join(workDir, '.opencode', 'opencode.jsonc'),
            ],
          },
        ]
      : []),
  ];
  for (const ocRoot of opencodeRoots) {
    let ocPlugIdx = 0;
    for (const ocCfgPath of ocRoot.configCandidates) {
      const ocObj = readJsonBoundedSafe(ocCfgPath);
      if (ocObj && typeof ocObj === 'object' && !Array.isArray(ocObj)) {
        const plugs = ocObj.plugin ?? ocObj.plugins;
        if (Array.isArray(plugs)) {
          for (const p of plugs) {
            const rawSpec = typeof p === 'string' ? p.trim() : typeof p?.name === 'string' ? p.name.trim() : '';
            if (!rawSpec) continue;
            const displaySpec = redactHookDisplayText(
              /^[a-z][a-z0-9+.-]*:\/\//i.test(rawSpec) ? sanitizeDisplayUrl(rawSpec) : rawSpec
            );
            pushItem({
              id: `plugin:opencode:${ocRoot.scope}:${++ocPlugIdx}`,
              kind: 'plugin',
              harness: 'opencode',
              name: displaySpec,
              event: null,
              scope: ocRoot.scope,
              path: ocCfgPath,
              command: null,
              enabled: true,
              broken: false,
              issue: null,
            }, hashTextNormalized(`opencode:plugin:${rawSpec}`));
          }
        }
      }
    }
    const ocPluginExts = new Set(['.js', '.mjs', '.cjs', '.ts']);
    for (const pDir of ['plugins', 'plugin']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, pDir), ocPluginExts)) {
        pushItem({
          id: `plugin:opencode:${ocRoot.scope}:dir:${file.relName}`,
          kind: 'plugin',
          harness: 'opencode',
          name: file.relName.replace(/\.(?:js|mjs|ts|json)$/i, ''),
          event: null,
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
    for (const aDir of ['agents', 'agent']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, aDir), new Set(['.md', '.json']))) {
        pushItem({
          id: `agent:opencode:${ocRoot.scope}:${file.relName}`,
          kind: 'agent',
          harness: 'opencode',
          name: file.relName.replace(/\.(?:md|json)$/i, ''),
          event: 'subagent',
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
    for (const cDir of ['commands', 'command']) {
      for (const file of listMarkdownOrPluginFiles(path.join(ocRoot.base, cDir), mdExts)) {
        pushItem({
          id: `cmd:opencode:${ocRoot.scope}:${file.relName}`,
          kind: 'command',
          harness: 'opencode',
          name: `/${file.relName.replace(/\.md$/i, '')}`,
          event: 'slash-command',
          scope: ocRoot.scope,
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
  }

  // 4. Codex: ~/.codex/config.toml profiles & hooks (read-only structural parse; NEVER exposes tokens/keys)
  const codexTomlPath = path.join(getCodexHome(home, opts.homeDir ? opts.env || {} : opts.env || process.env), 'config.toml');
  const codexRead = readEcosystemFileBoundedSafe(codexTomlPath, MAX_ECO_READ_BYTES);
  if (codexRead.ok) {
    for (const entry of parseCodexTomlHooksAndProfiles(codexRead.text, codexTomlPath, home, workDir)) {
      pushItem(entry);
    }
  }

  // 5. Cursor: <cwd>/.cursor/hooks.json (when distinct from home) + ~/.cursor/hooks.json + <cwd>/.cursor/rules/*
  const cursorHookSources = [
    ...(hasDistinctWorkspace
      ? [{ scope: 'Workspace', base: path.join(workDir, '.cursor'), baseDir: workDir }]
      : []),
    { scope: 'Global', base: path.join(home, '.cursor'), baseDir: home },
  ];
  const seenCursorDirs = new Set();
  for (const cs of cursorHookSources) {
    const normBase = normalizeFsPath(cs.base);
    if (seenCursorDirs.has(normBase)) continue;
    seenCursorDirs.add(normBase);

    const hooksJsonPath = path.join(cs.base, 'hooks.json');
    const cObj = readJsonBoundedSafe(hooksJsonPath);
    if (cObj && typeof cObj === 'object' && !Array.isArray(cObj)) {
      const cursorDisableAll = cObj.disableAllHooks === true;
      const hookMap = cObj.hooks && typeof cObj.hooks === 'object' && !Array.isArray(cObj.hooks) ? cObj.hooks : cObj;
      for (const [ev, rawList] of Object.entries(hookMap)) {
        if (ev === 'version' || ev === 'disableAllHooks' || !rawList) continue;
        const list = Array.isArray(rawList) ? rawList : [rawList];
        let idx = 0;
        for (const h of list) {
          const rawCmd = typeof h === 'string' ? h : typeof h?.command === 'string' ? h.command : null;
          if (!rawCmd) continue;
          const enabled =
            !cursorDisableAll && (typeof h === 'object' ? h.enabled !== false && h.disabled !== true : true);
          const check = enabled
            ? detectBrokenHookScript(rawCmd, { homeDir: home, baseDir: cs.baseDir, workDir, scope: cs.scope })
            : { broken: false, issue: null };
          pushItem({
            id: `hook:cursor:${cs.scope}:${ev}:${++idx}`,
            kind: 'hook',
            harness: 'cursor',
            name: ev,
            event: ev,
            scope: cs.scope,
            path: hooksJsonPath,
            command: redactHookDisplayText(rawCmd),
            enabled,
            broken: check.broken,
            issue: check.issue,
          }, hashTextNormalized(`cursor:hook:${ev}:${enabled}:${rawCmd}`));
        }
      }
    }

    if (cs.scope === 'Workspace') {
      for (const file of listMarkdownOrPluginFiles(path.join(cs.base, 'rules'), new Set(['.mdc', '.md', '.txt']))) {
        pushItem({
          id: `rule:cursor:Workspace:${file.relName}`,
          kind: 'hook',
          harness: 'cursor',
          name: file.relName,
          event: 'rule',
          scope: 'Workspace',
          path: file.fullPath,
          command: null,
          enabled: true,
          broken: false,
          issue: null,
          _fileBacked: true,
        });
      }
    }
  }

  // Compute duplicate-hook peer metadata across Global vs Workspace scopes for identical/override hooks
  const hookGroups = new Map();
  for (const item of items) {
    const groupKey = `${item.harness}|${item.kind}|${item.event || ''}|${String(item.name || '').toLowerCase()}`;
    if (!hookGroups.has(groupKey)) hookGroups.set(groupKey, []);
    hookGroups.get(groupKey).push(item);
  }
  const dedupeCopyRecords = (list) => {
    const recs = [];
    const seen = new Set();
    for (const eh of list) {
      if (!eh.path || seen.has(eh.norm)) continue;
      seen.add(eh.norm);
      recs.push({
        path: eh.path,
        scope: eh.entry.scope || 'Global',
        hash: eh.hash,
        ...(eh.truncated ? { truncated: true } : {}),
      });
    }
    return recs;
  };
  for (const group of hookGroups.values()) {
    const entriesWithHash = group.map((entry) => {
      const p = entry.path || '';
      const norm = normalizeFsPath(p);
      const isStructuredCfg = /\.(?:json|jsonc|toml|ya?ml)$/i.test(p);
      let hash = rawSigByItem.get(entry) || null;
      let truncated = false;
      if (!hash) {
        if (fileBackedItems.has(entry)) {
          if (p) {
            const realTarget = resolveSymlinkTargetSafe(p);
            if (realTarget && !isProtectedAuthFile(p) && !isProtectedAuthFile(realTarget)) {
              const info = readFileHashInfoSingleFd(realTarget);
              hash = info.hash;
              truncated = info.truncated;
            }
          }
        } else if (entry.command) {
          hash = hashTextNormalized(`${entry.enabled !== false}:${entry.command}`);
        } else if (isStructuredCfg) {
          hash = hashTextNormalized(`${entry.kind}:${entry.name}:${entry.enabled !== false}`);
        } else if (p) {
          const realTarget = resolveSymlinkTargetSafe(p);
          if (realTarget && !isProtectedAuthFile(p) && !isProtectedAuthFile(realTarget)) {
            const info = readFileHashInfoSingleFd(realTarget);
            hash = info.hash;
            truncated = info.truncated;
          }
        }
      }
      return { entry, path: p, norm, hash, truncated };
    });
    const allCopyHashes = dedupeCopyRecords(entriesWithHash);
    if (allCopyHashes.length <= 1) continue;
    const allPaths = allCopyHashes.map((c) => c.path);

    const byHash = new Map();
    for (const eh of entriesWithHash) {
      if (!eh.hash) continue;
      if (!byHash.has(eh.hash)) byHash.set(eh.hash, []);
      byHash.get(eh.hash).push(eh);
    }
    const markedIdentical = new Set();
    for (const hashGroup of byHash.values()) {
      const copyHashes = dedupeCopyRecords(hashGroup);
      if (copyHashes.length > 1) {
        const hashPaths = copyHashes.map((c) => c.path);
        for (const eh of hashGroup) {
          eh.entry.paths = hashPaths;
          eh.entry.copyHashes = copyHashes;
          eh.entry.duplicateStatus = 'identical';
          markedIdentical.add(eh.entry);
        }
      }
    }
    const remaining = entriesWithHash.filter((eh) => !markedIdentical.has(eh.entry));
    if (remaining.length > 0 && (markedIdentical.size > 0 || remaining.length > 1)) {
      const groupStatus = classifyDuplicateStatus(allCopyHashes);
      for (const eh of remaining) {
        const entryStatus =
          markedIdentical.size > 0
            ? eh.hash
              ? 'override'
              : hasConfirmedPrefixDifference(deduplicatePhysicalCopies(allCopyHashes))
                ? 'override'
                : 'unverified'
            : groupStatus;
        eh.entry.paths = allPaths;
        eh.entry.copyHashes = allCopyHashes;
        eh.entry.duplicateStatus = entryStatus;
        if (eh.truncated || allCopyHashes.some((c) => c.truncated)) {
          eh.entry.truncated = true;
        }
      }
    }
  }

  return items;
}
