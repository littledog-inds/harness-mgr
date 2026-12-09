import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { IS_WIN } from './platform.js';
import { sanitizeText } from './ansi.js';
import { registerForceExitHook } from './cli/shared.js';

const activeStreamingChildren = new Set();

function isPosixGroupAlive(pid) {
  if (IS_WIN || !pid) return false;
  try {
    process.kill(-pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Synchronously force-kill every active `runStreamingCommand` child process / detached process group.
 * Called on force-exit so live detached children trapping SIGTERM cannot survive and continue mutating state,
 * without ever signaling an already-reaped PID/PGID after leader exit.
 */
export function forceKillActiveStreamingProcesses() {
  let killed = 0;
  for (const entry of Array.from(activeStreamingChildren)) {
    const { child, detached } = entry;
    if (entry.killEscalationTimer) {
      clearTimeout(entry.killEscalationTimer);
      entry.killEscalationTimer = null;
    }
    activeStreamingChildren.delete(entry);
    if (!child || !child.pid) continue;
    const leaderExited =
      Boolean(entry.leaderExited) ||
      typeof child.exitCode === 'number' ||
      typeof child.signalCode === 'string';
    if (leaderExited) {
      try { child.stdout?.destroy(); } catch {}
      try { child.stderr?.destroy(); } catch {}
      continue;
    }
    killed += 1;
    try {
      if (IS_WIN) {
        const taskkillExe = resolveWindowsTaskkillExe();
        if (taskkillExe) {
          const res = spawnSync(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
            windowsHide: true,
            stdio: 'ignore',
            timeout: 2000,
          });
          if (res.error || res.status !== 0) {
            try { child.kill('SIGKILL'); } catch {}
          }
        } else {
          try { child.kill('SIGKILL'); } catch {}
        }
      } else if (detached) {
        try {
          process.kill(-child.pid, 'SIGKILL');
        } catch (err) {
          if (err?.code !== 'ESRCH') {
            try { process.kill(child.pid, 'SIGKILL'); } catch {
              try { child.kill('SIGKILL'); } catch {}
            }
          }
        }
      } else {
        try { child.kill('SIGKILL'); } catch {}
      }
    } catch {
      try { child.kill('SIGKILL'); } catch {}
    }
    try { child.stdout?.destroy(); } catch {}
    try { child.stderr?.destroy(); } catch {}
  }
  return killed;
}

registerForceExitHook(forceKillActiveStreamingProcesses);

/**
 * Kill a child process and its entire process tree cleanly (Windows taskkill /T /F, Linux/macOS process group -pid).
 *
 * @feature subprocess
 * @boundary Terminates active streaming child processes and their process trees cleanly via taskkill /T /F on Windows or process-group signals on POSIX.
 */
export function killProcessTree(child) {
  if (!child || !child.pid) return;
  const isLeaderAlive = () =>
    typeof child.exitCode !== 'number' && typeof child.signalCode !== 'string';
  try {
    if (IS_WIN) {
      const taskkillExe = resolveWindowsTaskkillExe();
      if (!taskkillExe) {
        try { child.kill(); } catch {}
        return;
      }
      const tk = spawn(taskkillExe, ['/PID', String(child.pid), '/T', '/F'], {
        windowsHide: true,
        stdio: 'ignore',
      });
      tk.on('error', () => {
        try { child.kill(); } catch {}
      });
      tk.on('close', (code) => {
        if (code !== 0) {
          try { child.kill(); } catch {}
        }
      });
    } else {
      if (!isLeaderAlive()) return;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        child.kill('SIGTERM');
      }
      let timer = null;
      const clearEsc = () => {
        if (timer) {
          clearTimeout(timer);
          timer = null;
        }
      };
      child.once?.('exit', clearEsc);
      timer = setTimeout(() => {
        timer = null;
        child.off?.('exit', clearEsc);
        if (!isLeaderAlive() || !isPosixGroupAlive(child.pid)) return;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }, 1500);
      timer.unref?.();
    }
  } catch {
    try { child.kill(); } catch {}
  }
}

const SHIM_REL_SCRIPT_PATTERN = '([\\\\/]?[^"\\r\\n%<>|&^]+\\.(?:cjs|mjs|js))';
// Standard modern npm/yarn/pnpm cmd-shim (complete file, no arbitrary env mutations or branching)
const MODERN_CMD_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO\\s+off\\n)?' +
    '(?:@?GOTO\\s+start\\n:find_dp0\\nSET\\s+"?dp0=%~dp0"?\\nEXIT\\s+/b\\n:start\\n)?' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:CALL\\s+:find_dp0\\n|SET\\s+"?dp0=%~dp0"?\\n)?' +
    'IF\\s+EXIST\\s+"%dp0%[\\\\/]node\\.exe"\\s*\\(\\n' +
    'SET\\s+"?_prog=%dp0%[\\\\/]node\\.exe"?\\n' +
    '\\)\\s*ELSE\\s*\\(\\n' +
    'SET\\s+"?_prog=node"?\\n' +
    '(?:@?SET\\s+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    '\\)\\n' +
    '(?:endLocal\\s*&\\s*goto\\s+#_undefined_#\\s+2>NUL\\s*\\|\\|\\s*title\\s+%COMSPEC%\\s*&\\s*)?' +
    '"%_prog%"\\s+"%(~dp0|dp0%)' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*$',
  'i'
);
// Classic npm/yarn v1 cmd-shim (both branches must invoke the exact same script)
const CLASSIC_CMD_SHIM_RE = new RegExp(
  '^' +
    '(?:@?ECHO\\s+off\\n)?' +
    '@?IF\\s+EXIST\\s+"%~dp0[\\\\/]node\\.exe"\\s*\\(\\n' +
    '"%~dp0[\\\\/]node\\.exe"\\s+"%~dp0' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*\\n' +
    '\\)\\s*ELSE\\s*\\(\\n' +
    '(?:@?SETLOCAL\\n)?' +
    '(?:@?SET\\s+"?PATHEXT=%PATHEXT:;\\.JS;=;%"?\\n)?' +
    'node(?:\\.exe)?\\s+"%~dp0' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*\\n' +
    '\\)$',
  'i'
);
// Minimal direct 1-3 line Node shim (`@ECHO off` + `node "%~dp0\...\cli.js" %*`)
const DIRECT_NODE_SHIM_RE = new RegExp(
  '^(?:@?ECHO\\s+off\\n)?(?:@?SETLOCAL\\n)?(?:node(?:\\.exe)?|"%~dp0[\\\\/]node\\.exe")\\s+"%~dp0' +
    SHIM_REL_SCRIPT_PATTERN +
    '"\\s+%\\*$',
  'i'
);
const CMD_BATCH_UNSAFE_CONTROL_RE = /[\0\r\n]/;

function extractStandardNodeShimRelativeScript(content) {
  if (typeof content !== 'string') return null;
  const lines = content
    .replace(/^\uFEFF/, '')
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (lines.length === 0 || lines.length > 24) return null;
  const normalized = lines.join('\n');

  const modernMatch = normalized.match(MODERN_CMD_SHIM_RE);
  if (modernMatch) {
    const dp0Token = modernMatch[1].toLowerCase();
    // Require `SET dp0=%~dp0` whenever `%dp0%` is referenced in the final invocation
    if (dp0Token === 'dp0%' && !/^SET\s+"?dp0=%~dp0"?$/im.test(normalized)) {
      return null;
    }
    return modernMatch[2];
  }

  const classicMatch = normalized.match(CLASSIC_CMD_SHIM_RE);
  if (classicMatch) {
    if (classicMatch[1].toLowerCase() !== classicMatch[2].toLowerCase()) return null;
    return classicMatch[1];
  }

  const directMatch = normalized.match(DIRECT_NODE_SHIM_RE);
  if (directMatch) {
    return directMatch[1];
  }

  return null;
}

/**
 * Inspect a Windows `.cmd`/`.bat` shim to see if the entire file matches a standard known
 * npm/pnpm/yarn Node shim template pointing at a `.js`/`.mjs`/`.cjs` script via `%~dp0`/`%dp0%`
 * (with no custom `SET` env mutations, branching, or extra commands). Returns the verified
 * script path on disk, or `null` for any unrecognized/customized wrapper.
 * Uses a single open file descriptor (`openSync` + `fstatSync` + `readSync`) to avoid TOCTOU races.
 */
export function resolveWindowsNpmNodeShim(batchPath, fsOps = fs, opts = {}) {
  if (!batchPath || typeof batchPath !== 'string') return null;
  let fd = null;
  try {
    let content;
    if (
      typeof fsOps.openSync === 'function' &&
      typeof fsOps.fstatSync === 'function' &&
      typeof fsOps.readSync === 'function' &&
      typeof fsOps.closeSync === 'function'
    ) {
      fd = fsOps.openSync(batchPath, 'r');
      const st = fsOps.fstatSync(fd);
      if (!st.isFile() || st.size > 16384) return null;
      const buf = Buffer.alloc(16385);
      const n = fsOps.readSync(fd, buf, 0, buf.length, 0);
      if (n > 16384) return null;
      content = buf.toString('utf8', 0, n);
    } else {
      content = fsOps.readFileSync(batchPath, 'utf8');
      if (typeof content !== 'string' || Buffer.byteLength(content, 'utf8') > 16384) return null;
    }
    const rawRel = extractStandardNodeShimRelativeScript(content);
    if (!rawRel || rawRel.includes('\0') || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
      return null;
    }
    const pathMod = /^[A-Za-z]:[\\/]/.test(batchPath) || batchPath.includes('\\') ? path.win32 : path;
    const baseDir =
      typeof opts?.baseDir === 'string' && opts.baseDir.trim()
        ? opts.baseDir.trim()
        : pathMod.dirname(batchPath);
    const normalizedRel = rawRel.replace(/^[\\/]+/, '').replace(/[\\/]+/g, pathMod.sep);
    const scriptPath = pathMod.resolve(baseDir, normalizedRel);
    if (fsOps.statSync(scriptPath).isFile()) {
      return scriptPath;
    }
    return null;
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try { fsOps.closeSync(fd); } catch {}
    }
  }
}

const TRUSTED_DRIVE_LETTERS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
const WINDOWS_SYSTEM_ROOT_RE = /^([A-Za-z]):[\\/]Windows$/i;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ABS_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

function getEnvCaseInsensitive(env, key) {
  if (!env || typeof env !== 'object') return '';
  if (env[key] !== undefined) return env[key];
  const upper = key.toUpperCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toUpperCase() === upper && v !== undefined) return v;
  }
  return '';
}

function normalizeWinDirForCompare(dir) {
  if (!dir) return '';
  const raw = String(dir).trim();
  if (!raw) return '';
  return path.win32.resolve(raw).replace(/[\\/]+$/, '').toLowerCase();
}

function tryRealpathNative(targetPath, fsOps = fs) {
  try {
    const fn =
      typeof fsOps.realpathSync?.native === 'function'
        ? fsOps.realpathSync.native
        : typeof fsOps.realpathSync === 'function'
          ? fsOps.realpathSync
          : null;
    return fn ? fn(targetPath) : null;
  } catch {
    return null;
  }
}

function collectNormalizedWinDirSet(dirs, fsOps = fs) {
  const set = new Set();
  for (const d of dirs) {
    if (!d) continue;
    const norm = normalizeWinDirForCompare(d);
    if (norm) set.add(norm);
    const real = tryRealpathNative(d, fsOps);
    if (real) {
      const normReal = normalizeWinDirForCompare(real);
      if (normReal) set.add(normReal);
    }
  }
  return set;
}

function isDirInExcludedSet(dir, excludedSet, fsOps = fs) {
  if (!dir || excludedSet.size === 0) return false;
  const norm = normalizeWinDirForCompare(dir);
  if (norm && excludedSet.has(norm)) return true;
  const real = tryRealpathNative(dir, fsOps);
  if (real) {
    const normReal = normalizeWinDirForCompare(real);
    if (normReal && excludedSet.has(normReal)) return true;
  }
  return false;
}

function isAbsolutePathDir(dir) {
  return WIN_DRIVE_ABS_RE.test(dir) || WIN_UNC_ABS_RE.test(dir);
}

function joinWinDir(dir, file) {
  return path.win32.join(dir, file);
}

/**
 * Resolve a trusted absolute path to Windows `cmd.exe`, never returning bare `'cmd.exe'`
 * and never reading untrusted `ComSpec`. Inspects the active Windows installation's
 * `SystemRoot` / `windir` FIRST (strictly validated `<Drive>:\Windows` reconstructed from
 * a fixed drive-letter allowlist), and ONLY falls back to static `C:\Windows\System32\cmd.exe`
 * when BOTH `SystemRoot` and `windir` are unset/empty. Verified as a regular file outside CWD.
 */
function resolveTrustedWindowsSystemExecutable(relSubpath, opts = {}) {
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const excludeCwd = opts.excludeCwd !== false;
  const excludedDirs = excludeCwd ? collectNormalizedWinDirSet([opts.processCwd ?? process.cwd(), opts.cwd], fsOps) : new Set();

  const isTrustedSystemFile = (candidate) => {
    try {
      if (excludeCwd) {
        const parentDir = path.win32.dirname(candidate);
        if (isDirInExcludedSet(parentDir, excludedDirs, fsOps)) return false;
      }
      return fsOps.statSync(candidate).isFile();
    } catch {
      return false;
    }
  };

  const rawSystemRoot = String(getEnvCaseInsensitive(env, 'SystemRoot') || '').trim();
  const rawWinDir = String(getEnvCaseInsensitive(env, 'windir') || '').trim();

  if (rawSystemRoot || rawWinDir) {
    for (const rawRoot of [rawSystemRoot, rawWinDir]) {
      if (!rawRoot) continue;
      const trimmed = rawRoot.replace(/[\\/]+$/, '');
      const m = trimmed.match(WINDOWS_SYSTEM_ROOT_RE);
      if (!m) continue;
      const idx = TRUSTED_DRIVE_LETTERS.indexOf(m[1].toUpperCase());
      if (idx === -1) continue;
      const drive = TRUSTED_DRIVE_LETTERS[idx];
      const candidate = `${drive}:\\Windows\\${relSubpath}`;
      if (isTrustedSystemFile(candidate)) {
        return candidate;
      }
    }
    return null;
  }

  const defaultCandidate = `C:\\Windows\\${relSubpath}`;
  if (isTrustedSystemFile(defaultCandidate)) {
    return defaultCandidate;
  }

  return null;
}

export function resolveWindowsCmdExe(opts = {}) {
  return resolveTrustedWindowsSystemExecutable('System32\\cmd.exe', opts);
}

/**
 * Resolve a trusted absolute path to Windows PowerShell 5.1 (`System32\WindowsPowerShell\v1.0\powershell.exe`),
 * using the same validated `<Drive>:\Windows` root and CWD exclusion checks as `resolveWindowsCmdExe`.
 */
export function resolveWindowsPowerShellExe(opts = {}) {
  return resolveTrustedWindowsSystemExecutable('System32\\WindowsPowerShell\\v1.0\\powershell.exe', opts);
}

/**
 * Resolve a trusted absolute path to Windows `taskkill.exe` (`System32\taskkill.exe`),
 * using the same validated `<Drive>:\Windows` root and CWD exclusion checks as `resolveWindowsCmdExe`.
 */
export function resolveWindowsTaskkillExe(opts = {}) {
  return resolveTrustedWindowsSystemExecutable('System32\\taskkill.exe', { excludeCwd: false, ...opts });
}

/**
 * Resolve a command on Windows PATH to its exact matched absolute executable (.exe/.com)
 * or batch shim (.cmd/.bat), explicitly excluding CWD (including forward-slash and NTFS
 * junction/realpath aliases) so CreateProcess cannot pick a malicious executable in CWD.
 */
export function resolveWindowsCommand(cmd, opts = {}) {
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  if (!isWin || !cmd) return { path: cmd, isBatch: false };
  const fsOps = opts.fs || fs;
  const env = opts.env || process.env;
  const cwdDirs = [opts.processCwd ?? process.cwd(), opts.cwd].filter(Boolean);
  const excludedDirs = collectNormalizedWinDirSet(cwdDirs, fsOps);
  const lower = cmd.toLowerCase();

  // Explicit path with directory separator
  if (cmd.includes('\\') || cmd.includes('/')) {
    if (lower.endsWith('.cmd') || lower.endsWith('.bat')) return { path: cmd, isBatch: true };
    if (lower.endsWith('.exe') || lower.endsWith('.com')) return { path: cmd, isBatch: false };
    try {
      if (fsOps.statSync(cmd).isFile()) return { path: cmd, isBatch: false };
    } catch {}
    for (const ext of ['.exe', '.com', '.cmd', '.bat']) {
      const cand = cmd + ext;
      try {
        if (fsOps.statSync(cand).isFile()) {
          return { path: cand, isBatch: ext === '.cmd' || ext === '.bat' };
        }
      } catch {}
    }
    return { path: cmd, isBatch: false };
  }

  // Bare command name: walk absolute PATH directories excluding CWD and return the exact matched path.
  const hasExplicitExt =
    lower.endsWith('.exe') || lower.endsWith('.com') || lower.endsWith('.cmd') || lower.endsWith('.bat');
  const exts = hasExplicitExt ? [''] : ['.exe', '.com', '.cmd', '.bat'];
  const pathEnv = String(getEnvCaseInsensitive(env, 'PATH') || '');
  const dirs = pathEnv.split(';').filter(Boolean);

  for (const rawDir of dirs) {
    const dir = rawDir.trim().replace(/^"|"$/g, '');
    if (!dir || !isAbsolutePathDir(dir)) continue;
    if (isDirInExcludedSet(dir, excludedDirs, fsOps)) continue;
    for (const ext of exts) {
      const cand = joinWinDir(dir, cmd + ext);
      try {
        if (fsOps.statSync(cand).isFile()) {
          const isBatch = hasExplicitExt
            ? lower.endsWith('.cmd') || lower.endsWith('.bat')
            : ext === '.cmd' || ext === '.bat';
          return { path: cand, isBatch };
        }
      } catch {}
    }
  }

  // Never fall back to a bare command name if a same-named binary exists in CWD.
  for (const cwdDir of cwdDirs) {
    for (const ext of exts) {
      const shadowed = joinWinDir(cwdDir, cmd + ext);
      try {
        if (fsOps.statSync(shadowed).isFile()) {
          return { path: null, isBatch: false, blockedCwdShadow: true };
        }
      } catch {}
    }
  }

  return {
    path: cmd,
    isBatch: lower.endsWith('.cmd') || lower.endsWith('.bat'),
  };
}

/**
 * Safely quote a Windows cmd.exe batch invocation so metacharacters (&, |, %, ^, spaces)
 * cannot split commands. Used ONLY when spawning an actual .cmd/.bat shim.
 */
export function buildSafeCmdBatchArgs(batchPath, args = []) {
  const quoteArg = (a) => {
    const s = String(a);
    if (CMD_BATCH_UNSAFE_CONTROL_RE.test(s)) {
      throw new Error('Refused to pass NUL or newline characters to a Windows batch invocation');
    }
    // Double-quote every argument and escape embedded double quotes and % expansion
    const safe = s.replace(/"/g, '""').replace(/%/g, '%%');
    return `"${safe}"`;
  };
  const cmdLine = [quoteArg(batchPath), ...args.map(quoteArg)].join(' ');
  return ['/d', '/s', '/c', `"${cmdLine}"`];
}

const PIPEFAIL_PREFIX_RE = /^\s*set\s+(?:-[a-zA-Z]*o\s+pipefail|-o\s+pipefail)\b/;

/**
 * Prefix a Bash script with `set -o pipefail;` (idempotent) so failing upstream commands
 * in pipelines like `curl -fsSL ... | bash` never report exit 0 on empty stdin.
 */
export function wrapBashPipefail(script) {
  if (typeof script !== 'string' || !script.trim()) return script;
  if (PIPEFAIL_PREFIX_RE.test(script)) return script;
  return `set -o pipefail; ${script}`;
}

/**
 * Parse only Bash's leading option flags starting at `startIdx`, stopping at `--`, `-`,
 * or the first non-option operand (script file or `-c` command string).
 * Returns the index of the `-c` command string if `-c` was seen in leading options, else -1.
 */
function findBashCommandStringIndex(args, startIdx = 0) {
  let sawC = false;
  let i = startIdx;
  while (i < args.length) {
    const tok = String(args[i]);
    if (tok === '--' || tok === '-') {
      i++;
      return sawC && i < args.length ? i : -1;
    }
    if (tok.startsWith('--')) {
      if (tok === '--rcfile' || tok === '--init-file') {
        i += 2;
      } else {
        i += 1;
      }
      continue;
    }
    if (/^[-+][a-zA-Z]+$/.test(tok)) {
      const flags = tok.slice(1);
      if (tok[0] === '-' && flags.includes('c')) {
        sawC = true;
      }
      const takesArgCount = (flags.match(/[oO]/g) || []).length;
      i += 1 + takesArgCount;
      continue;
    }
    // First non-option operand: if `-c` was seen, this is the command string;
    // otherwise it's a script file path (stop parsing options here).
    return sawC ? i : -1;
  }
  return -1;
}

/**
 * Enforce `set -o pipefail;` on outer Bash `-c`/`-lc` invocations (both direct `bash`
 * commands and `wsl.exe ... -- bash -lc ...` commands).
 */
export function enforceBashPipefail(cmd, args = []) {
  if (!cmd || !Array.isArray(args) || args.length === 0) {
    return { cmd, args };
  }
  const base = path.basename(String(cmd)).toLowerCase();
  const nextArgs = [...args];

  if (base === 'bash' || base === 'bash.exe') {
    const scriptIdx = findBashCommandStringIndex(nextArgs, 0);
    if (scriptIdx !== -1) {
      nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
    }
    return { cmd, args: nextArgs };
  }

  if (base === 'wsl' || base === 'wsl.exe') {
    const optsWithValue = new Set(['-d', '--distribution', '-u', '--user', '--cd', '--shell-type']);
    let cmdIdx = -1;
    for (let i = 0; i < nextArgs.length; i++) {
      const tok = String(nextArgs[i]);
      if (tok === '--') {
        cmdIdx = i + 1;
        break;
      }
      if (optsWithValue.has(tok)) {
        i++;
        continue;
      }
      if (tok === '-e' || tok === '--exec') {
        cmdIdx = i + 1;
        break;
      }
      if (tok.startsWith('-')) continue;
      cmdIdx = i;
      break;
    }
    if (cmdIdx !== -1 && cmdIdx < nextArgs.length - 1) {
      const innerBase = path.basename(String(nextArgs[cmdIdx])).toLowerCase();
      if (innerBase === 'bash') {
        const scriptIdx = findBashCommandStringIndex(nextArgs, cmdIdx + 1);
        if (scriptIdx !== -1) {
          nextArgs[scriptIdx] = wrapBashPipefail(nextArgs[scriptIdx]);
        }
      }
    }
    return { cmd, args: nextArgs };
  }

  return { cmd, args };
}

const SENSITIVE_ARG_FLAG_RE =
  /^--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)$/;
const SENSITIVE_ARG_KV_RE =
  /^(--?(?:api[-_]?key|access[-_]?token|refresh[-_]?token|auth[-_]?token|id[-_]?token|session[-_]?token|security[-_]?token|secret[-_]?key|client[-_]?secret|private[-_]?key|token|secret|password|passwd|pwd|bearer|auth|credential|proxy-user|cookie|user|u|U|b)=).+$/;
const SENSITIVE_ATTACHED_USER_ARG_RE = /^(?:(-[uU])[^=\s].*:.*|(-b)[^=\s].*=.*)$/;
const SENSITIVE_HEADER_ARG_RE =
  /^((?:(?:proxy-)?authorization|(?:set-)?cookie|[a-z0-9_.-]*(?:api[_-]?key|token|secret|auth|password))\s*:\s*).+$/i;

export function formatRedactedCommandForLog(cmd, args = []) {
  const safeArgs = [];
  let redactNext = false;
  let headerNext = false;
  for (const raw of Array.isArray(args) ? args : []) {
    const arg = String(raw ?? '');
    if (redactNext) {
      safeArgs.push('[REDACTED]');
      redactNext = false;
      continue;
    }
    if (headerNext) {
      headerNext = false;
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(arg) ? arg.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]') : arg
      );
      continue;
    }
    if (SENSITIVE_ARG_FLAG_RE.test(arg)) {
      safeArgs.push(arg);
      redactNext = true;
      continue;
    }
    if (arg === '-H' || arg === '--header') {
      safeArgs.push(arg);
      headerNext = true;
      continue;
    }
    if (/^--header=/i.test(arg)) {
      const val = arg.slice(9);
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(val)
          ? `--header=${val.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]')}`
          : arg
      );
      continue;
    }
    if (arg.startsWith('-H') && arg.length > 2) {
      const val = arg.slice(2);
      safeArgs.push(
        SENSITIVE_HEADER_ARG_RE.test(val)
          ? `-H${val.replace(SENSITIVE_HEADER_ARG_RE, '$1[REDACTED]')}`
          : arg
      );
      continue;
    }
    if (SENSITIVE_ARG_KV_RE.test(arg)) {
      safeArgs.push(arg.replace(SENSITIVE_ARG_KV_RE, '$1[REDACTED]'));
      continue;
    }
    if (SENSITIVE_ATTACHED_USER_ARG_RE.test(arg)) {
      safeArgs.push(arg.replace(SENSITIVE_ATTACHED_USER_ARG_RE, (_, f1, f2) => `${f1 || f2}[REDACTED]`));
      continue;
    }
    safeArgs.push(arg);
  }
  return safeArgs.length > 0 ? `$ ${cmd} ${safeArgs.join(' ')}` : `$ ${cmd}`;
}

const INCOMPLETE_ANSI_TAIL_RE = /\x1b(?:\[[0-9;?]*[ -/]*|\][^\x07\x1b]*)?$/;

function stripIncompleteAnsiTail(str) {
  return str.replace(INCOMPLETE_ANSI_TAIL_RE, '');
}

function hasVisibleStreamText(str) {
  return sanitizeText(str).trim().length > 0;
}

/** Max chars retained per unterminated stream line (#270). */
export const MAX_STREAM_LINE_CHARS = 64 * 1024;
const STREAM_LINE_TRUNCATED_SUFFIX = ' … [line truncated]';

/**
 * Create a per-stream (`stdout` / `stderr`) chunk parser for streaming child process output.
 * Handles `\r` progress overwrites and split CRLF across chunks while ignoring empty/whitespace
 * or ANSI-clear-only `replace: true` overwrites so visible text is never erased.
 */
export function createStreamLineParser(onLine, parserOpts = {}) {
  const emit = typeof onLine === 'function' ? onLine : () => {};
  const maxLineChars =
    Number.isFinite(parserOpts?.maxLineChars) && parserOpts.maxLineChars > 0
      ? Math.floor(parserOpts.maxLineChars)
      : MAX_STREAM_LINE_CHARS;
  // Retained text per unterminated line is capped (#270): `pending` never grows past the cap, and a
  // line that overflowed is emitted with a marker so the cut is visible instead of silent.
  const marked = (st, text) => {
    if (!st.truncated) return text;
    // The cap counts raw chars, so the cut can land inside an ANSI sequence or a surrogate pair.
    let cut = stripIncompleteAnsiTail(text);
    const last = cut.charCodeAt(cut.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut = cut.slice(0, -1);
    return cut + STREAM_LINE_TRUNCATED_SUFFIX;
  };
  const streamState = {
    stdout: { pending: '', hasLive: false, liveHasVisible: false, endedWithCr: false, liveText: '', truncated: false },
    stderr: { pending: '', hasLive: false, liveHasVisible: false, endedWithCr: false, liveText: '', truncated: false },
  };

  return function handleChunk(buf, isErr = false) {
    const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf ?? '');
    if (!text) return;
    const stream = isErr ? 'stderr' : 'stdout';
    const st = streamState[stream];
    let i = 0;

    if (st.endedWithCr) {
      st.endedWithCr = false;
      if (text[0] === '\n') {
        i = 1;
        if (st.hasLive) {
          // The `\r` of this CRLF ended the previous chunk, so the line went out only as a live preview:
          // send it once more as final, or a consumer that keeps final lines only loses the whole line.
          emit(st.liveText, isErr, { replace: true, stream, final: true });
          st.hasLive = false;
          st.liveHasVisible = false;
        } else {
          emit('', isErr, { replace: false, stream, final: true });
        }
      }
    }

    for (; i < text.length; i++) {
      const ch = text[i];
      if (ch === '\n' || (ch === '\r' && text[i + 1] === '\n')) {
        if (ch === '\r') i++;
        const visible = hasVisibleStreamText(st.pending);
        if (st.hasLive) {
          if (visible || !st.liveHasVisible) {
            emit(marked(st, st.pending), isErr, { replace: true, stream, final: true });
          }
          st.hasLive = false;
          st.liveHasVisible = false;
        } else {
          emit(marked(st, st.pending), isErr, { replace: false, stream, final: true });
        }
        st.pending = '';
        st.truncated = false;
      } else if (ch === '\r') {
        if (st.pending.length > 0 && hasVisibleStreamText(st.pending)) {
          emit(marked(st, st.pending), isErr, { replace: st.hasLive, stream, final: false });
          st.hasLive = true;
          st.liveHasVisible = true;
          st.liveText = marked(st, st.pending);
        }
        st.pending = '';
        st.truncated = false;
        if (i === text.length - 1) {
          st.endedWithCr = true;
        }
      } else {
        if (st.pending.length < maxLineChars) st.pending += ch;
        else st.truncated = true;
      }
    }

    // Emit partial mid-line output immediately when it contains visible characters;
    // hold any incomplete trailing ANSI escape sequence until the next chunk so split
    // sequences like `\x1b[` + `2K\n` never appear as visible `[` or overwrite real text.
    if (st.pending.length > 0) {
      const preview = stripIncompleteAnsiTail(st.pending);
      const live = marked(st, preview);
      // A capped line that keeps growing would re-emit the same preview on every chunk.
      const unchangedCapped = st.truncated && st.hasLive && st.liveText === live;
      if (!unchangedCapped && preview.length > 0 && hasVisibleStreamText(preview)) {
        emit(live, isErr, { replace: st.hasLive, stream, final: false });
        st.hasLive = true;
        st.liveHasVisible = true;
        st.liveText = live;
      }
    }
  };
}

/**
 * Spawn a command and stream stdout/stderr in real time to onLine(text, isError, meta).
 * Sets PYTHONUNBUFFERED=1 for immediate Python/Hermes output, handles \r progress updates,
 * and supports cancellation via opts.signal (AbortSignal).
 *
 * @feature subprocess
 * @boundary Executes package-manager, repair, or update commands with shell: false, Windows CWD-shadow protection, bash pipefail enforcement, and live streaming output.
 */
export function runStreamingCommand(cmd, args = [], opts = {}) {
  const onLine = opts.onLine || (() => {});
  const signal = opts.signal || null;

  return new Promise((resolve) => {
    if (signal?.aborted) {
      onLine('Cancelled before start.', true);
      resolve({ ok: false, cancelled: true, code: -1 });
      return;
    }

    const hardened = enforceBashPipefail(cmd, args);
    const effectiveCmd = hardened.cmd;
    const effectiveArgs = hardened.args;
    const resolved = IS_WIN
      ? resolveWindowsCommand(effectiveCmd, { cwd: opts.cwd, env: opts.env })
      : { path: effectiveCmd, isBatch: false };

    if (resolved.blockedCwdShadow || !resolved.path) {
      const errMsg = `Refused to launch ${effectiveCmd} from current working directory`;
      onLine(`Error starting command: ${errMsg}`, true, { replace: false });
      resolve({ ok: false, cancelled: false, code: -1, error: errMsg });
      return;
    }

    let spawnCmd = resolved.path;
    let spawnArgs = effectiveArgs;
    let useCmdBatch = false;

    if (resolved.isBatch) {
      const nodeShimScript = resolveWindowsNpmNodeShim(resolved.path);
      if (nodeShimScript) {
        // Bypass cmd.exe completely for standard npm Node shims.
        spawnCmd = process.execPath;
        spawnArgs = [nodeShimScript, ...effectiveArgs];
      } else {
        const cmdExePath = resolveWindowsCmdExe({ cwd: opts.cwd, env: opts.env });
        if (!cmdExePath) {
          const errMsg = 'Could not locate a trusted Windows cmd.exe interpreter';
          onLine(`Error starting command: ${errMsg}`, true, { replace: false });
          resolve({ ok: false, cancelled: false, code: -1, error: errMsg });
          return;
        }
        try {
          spawnCmd = cmdExePath;
          spawnArgs = buildSafeCmdBatchArgs(resolved.path, effectiveArgs);
          useCmdBatch = true;
        } catch (err) {
          onLine(`Error starting command: ${err.message}`, true, { replace: false });
          resolve({ ok: false, cancelled: false, code: -1, error: err.message });
          return;
        }
      }
    }

    onLine(formatRedactedCommandForLog(effectiveCmd, effectiveArgs), false, {
      replace: false,
      stream: 'meta',
      final: true,
      isCommandEcho: true,
    });

    const env = {
      ...(opts.env || process.env),
      PYTHONUNBUFFERED: '1',
      PYTHONIOENCODING: 'utf-8',
      PIP_PROGRESS_BAR: 'off',
    };

    const nonInterruptible = Boolean(opts.nonInterruptible);
    const useDetachedGroup = !IS_WIN && Boolean(signal) && !nonInterruptible;
    const child = spawn(spawnCmd, spawnArgs, {
      cwd: opts.cwd,
      env,
      shell: false,
      detached: useDetachedGroup,
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      windowsVerbatimArguments: useCmdBatch,
    });
    const activeEntry =
      !nonInterruptible && Boolean(signal)
        ? {
            child,
            detached: useDetachedGroup,
            leaderExited: false,
            aborted: false,
            killEscalationTimer: null,
          }
        : null;
    if (activeEntry) {
      activeStreamingChildren.add(activeEntry);
    }

    let settled = false;
    let cancelled = false;

    const clearEscalationTimer = () => {
      if (activeEntry?.killEscalationTimer) {
        clearTimeout(activeEntry.killEscalationTimer);
        activeEntry.killEscalationTimer = null;
      }
    };

    const finish = (result) => {
      if (settled) return;
      settled = true;
      clearEscalationTimer();
      if (activeEntry) {
        activeStreamingChildren.delete(activeEntry);
      }
      signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };

    child.once('exit', () => {
      if (activeEntry) {
        activeEntry.leaderExited = true;
        clearEscalationTimer();
        // Immediately sweep surviving detached POSIX descendants on leader exit after abort,
        // before returning control so PID/PGID reuse cannot occur later.
        if (!IS_WIN && useDetachedGroup && activeEntry.aborted && child.pid) {
          if (isPosixGroupAlive(child.pid)) {
            try { process.kill(-child.pid, 'SIGKILL'); } catch {}
          }
        }
      }
    });

    const onAbort = () => {
      if (settled) return;
      cancelled = true;
      if (activeEntry) {
        activeEntry.aborted = true;
      }
      onLine('\n⊘ Cancelling process tree…', true, { replace: false, stream: 'meta', final: true });
      if (IS_WIN || !useDetachedGroup) {
        killProcessTree(child);
        return;
      }
      if (!child.pid || activeEntry?.leaderExited) return;
      try {
        process.kill(-child.pid, 'SIGTERM');
      } catch {
        try { child.kill('SIGTERM'); } catch {}
      }
      clearEscalationTimer();
      const timer = setTimeout(() => {
        if (activeEntry) activeEntry.killEscalationTimer = null;
        if (settled || activeEntry?.leaderExited || !child.pid) return;
        if (!isPosixGroupAlive(child.pid)) return;
        try { process.kill(-child.pid, 'SIGKILL'); } catch {}
      }, 1500);
      timer.unref?.();
      if (activeEntry) activeEntry.killEscalationTimer = timer;
    };
    signal?.addEventListener('abort', onAbort, { once: true });

    const handleChunk = createStreamLineParser(onLine);

    child.stdout?.on('data', (d) => handleChunk(d, false));
    child.stderr?.on('data', (d) => handleChunk(d, true));

    child.on('error', (err) => {
      onLine(`Error starting command: ${err.message}`, true, { replace: false, stream: 'meta', final: true });
      finish({ ok: false, cancelled, code: -1, error: err.message });
    });

    child.on('close', (code, exitSignal) => {
      if (cancelled) {
        onLine('⊘ Command cancelled by user.', true, { replace: false, stream: 'meta', final: true });
        finish({ ok: false, cancelled: true, code: typeof code === 'number' ? code : null, signal: exitSignal || null });
      } else {
        finish({
          ok: code === 0 && !exitSignal,
          cancelled: false,
          code: typeof code === 'number' ? code : null,
          signal: exitSignal || null,
        });
      }
    });
  });
}

/**
 * Update or repair an installed host harness.
 *
 * @feature subprocess
 * @boundary Executes a harness's configured host update command via runStreamingCommand.
 */
export async function updateHostHarness(harness, onLine, opts = {}) {
  const action = harness.updateAction;
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] ${action?.label || 'No automated update command available.'}`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });
}

/**
 * Install a popular harness from the Discover catalog.
 *
 * @feature subprocess
 * @boundary Executes an allowlisted Discover catalog install command via runStreamingCommand.
 */
export async function installDiscoverHarness(harness, onLine, opts = {}) {
  const inst = harness.defaultInstall;
  if (!inst || !inst.cmd) {
    onLine(`[${harness.name}] ${inst?.label || 'No automated install command available.'}`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(inst.cmd, inst.args, {
    cwd: opts.cwd ?? inst.cwd,
    env: opts.env,
    onLine,
    signal: opts.signal,
  });
}

/**
 * Update a harness inside a specific WSL distribution.
 *
 * @feature subprocess
 * @feature wsl-probe
 * @boundary Executes a harness update inside a specified WSL distribution via wsl.exe with bash pipefail wrapping.
 */
export async function updateWslHarness(wslHarness, onLine, opts = {}) {
  const cmdStr = wslHarness.updateLabel;
  if (!cmdStr) {
    onLine(`[WSL:${wslHarness.distro}] No update command configured for ${wslHarness.name}.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand('wsl.exe', ['-d', wslHarness.distro, '--', 'bash', '-lc', wrapBashPipefail(cmdStr)], {
    onLine,
    signal: opts.signal,
  });
}

/**
 * Run a harness's repair command (e.g., `hermes pm repair`), optionally running native doctor after.
 *
 * @param {import('./types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function repairHostHarness(harness, onLine = () => {}, opts = {}) {
  const action = harness.repairAction || (harness.updateAction?.isRepair ? harness.updateAction : null);
  if (!action || !action.cmd) {
    onLine(`[${harness.name}] No automated repair command configured.`, true);
    return { ok: false, skipped: true };
  }

  onLine(`=== Repairing ${harness.name} ===`, false);
  const res = await runStreamingCommand(action.cmd, action.args, {
    cwd: action.cwd,
    onLine,
    signal: opts.signal,
  });

  if (res.ok && !res.cancelled && opts.runDoctorAfter && harness.doctorAction?.cmd) {
    onLine(`\n=== Verifying with ${harness.doctorAction.label} ===`, false);
    const docRes = await runStreamingCommand(harness.doctorAction.cmd, harness.doctorAction.args, {
      onLine,
      signal: opts.signal,
    });
    return { ok: res.ok && docRes.ok, cancelled: docRes.cancelled, code: docRes.code };
  }

  return res;
}

/**
 * Run a harness's native doctor / diagnostic command (e.g., `hermes doctor`, `claude doctor`).
 *
 * @param {import('./types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function runNativeDoctor(harness, onLine = () => {}, opts = {}) {
  const doc = harness.doctorAction;
  if (!doc || !doc.cmd) {
    onLine(`[${harness.name}] No native doctor command configured.`, false);
    return { ok: false, skipped: true };
  }
  return runStreamingCommand(doc.cmd, doc.args, { onLine, signal: opts.signal });
}

/**
 * Reinstall a harness for the native host architecture (or check upstream update if native build isn't out yet).
 *
 * @param {import('./types.js').HarnessItem} harness
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function fixHarnessArch(harness, onLine = () => {}, opts = {}) {
  const act = harness?.fixArchAction;
  if (!act || !act.cmd) {
    onLine(`[${harness?.name || 'harness'}] ${act?.note || act?.label || 'No automated architecture fix available.'}`, false);
    return { ok: false, skipped: true };
  }
  onLine(`=== ${act.isCheckOnly ? 'Checking upstream update' : `Reinstalling native ${harness.hostArch}`} for ${harness.name} ===`, false);
  return runStreamingCommand(act.cmd, act.args || [], {
    cwd: act.cwd,
    onLine,
    signal: opts.signal,
  });
}

const USER_PATH_CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

/**
 * Validate a single directory path entry before mutating User PATH / shell profiles so
 * a single argument can never inject multiple PATH entries or control/newline characters.
 */
export function validateUserPathDir(dir, delimiter = path.delimiter) {
  if (typeof dir !== 'string') {
    return { ok: false, error: 'No directory specified for User PATH.' };
  }
  if (USER_PATH_CONTROL_CHAR_RE.test(dir)) {
    return {
      ok: false,
      error: 'Refused to modify User PATH: directory contains NUL, newline, or control characters.',
    };
  }
  if (!dir.trim()) {
    return { ok: false, error: 'No directory specified for User PATH.' };
  }
  if (dir.includes(delimiter)) {
    return {
      ok: false,
      error: `Refused to modify User PATH: directory must not contain PATH delimiter (${delimiter}).`,
    };
  }
  // Preserve leading/trailing spaces verbatim on POSIX (valid filename characters);
  // trim only on Windows where Win32 paths strip trailing whitespace.
  return { ok: true, dir: delimiter === ';' ? dir.trim() : dir };
}

const WIN_REMOVE_USER_PATH_PS_SCRIPT = [
  `$rawTarget = $env:HM_REMOVE_PATH_DIR`,
  `if (-not $rawTarget) { Write-Error 'Missing HM_REMOVE_PATH_DIR'; exit 1 }`,
  `if ($rawTarget -match '[;\\x00-\\x1f\\x7f]') { Write-Error 'Invalid HM_REMOVE_PATH_DIR'; exit 1 }`,
  `$target = $rawTarget.Trim().TrimEnd('\\').ToLower()`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `if ($cur) {`,
  `  $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim().TrimEnd('\\').ToLower() -ne $target }`,
  `  [Environment]::SetEnvironmentVariable('Path', ($parts -join ';'), 'User')`,
  `  Write-Output 'Updated User PATH cleanly (open a new terminal to refresh PATH).'`,
  `}`,
].join('\n');

const WIN_ADD_USER_PATH_PS_SCRIPT = [
  `$rawDir = $env:HM_ADD_PATH_DIR`,
  `if (-not $rawDir) { Write-Error 'Missing HM_ADD_PATH_DIR'; exit 1 }`,
  `if ($rawDir -match '[;\\x00-\\x1f\\x7f]') { Write-Error 'Invalid HM_ADD_PATH_DIR'; exit 1 }`,
  `$dir = $rawDir.Trim().TrimEnd('\\')`,
  `$cur = [Environment]::GetEnvironmentVariable('Path', 'User')`,
  `$parts = @()`,
  `if ($cur) { $parts = $cur -split ';' | Where-Object { $_ -and $_.Trim() } }`,
  `$exists = $parts | Where-Object { $_.Trim().TrimEnd('\\').ToLower() -eq $dir.ToLower() }`,
  `if ($exists) { Write-Output 'Directory is already present in User PATH.' }`,
  `else { [Environment]::SetEnvironmentVariable('Path', (($parts + $dir) -join ';'), 'User'); Write-Output ('Added ' + $dir + ' to User PATH (open a new terminal to apply).') }`,
].join('\n');

/**
 * Remove a duplicate or replaced harness installation cleanly.
 * Supports global npm uninstall, local npm wrapper directory + User PATH cleanup, or standalone shim deletion.
 *
 * @param {import('./types.js').RemoveAction | null} removeAction
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 * @feature subprocess
 * @boundary Uninstalls duplicate npm or standalone harness installations and cleans associated user PATH entries.
 */
export async function removeInstallAction(removeAction, onLine = () => {}, opts = {}) {
  if (!removeAction) {
    onLine('No automated removal action available for this installation.', true);
    return { ok: false, skipped: true };
  }

  if (removeAction.type === 'npm-global') {
    const npmArgs = ['uninstall', '-g'];
    if (removeAction.prefix) npmArgs.push('--prefix', removeAction.prefix);
    npmArgs.push(removeAction.pkg);
    return runStreamingCommand('npm', npmArgs, { onLine, signal: opts.signal });
  }

  if (removeAction.type === 'npm-local') {
    if (!removeAction.pkg || !removeAction.dir) {
      onLine('Cannot safely uninstall local npm copy: missing package name or directory.', true);
      return { ok: false, code: 1 };
    }
    return runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
      cwd: removeAction.dir,
      onLine,
      signal: opts.signal,
    });
  }

  if (removeAction.type === 'local-npm-dir') {
    // Safety guard: never recursively delete a user project or git repository!
    const hasGit = fs.existsSync(path.join(removeAction.dir, '.git'));
    if (!removeAction.verifiedWrapper || hasGit) {
      if (removeAction.pkg) {
        onLine(`Detected project directory (${removeAction.dir}) — running safe \`npm uninstall ${removeAction.pkg}\` instead of deleting directory.`, false);
        const uninstallRes = await runStreamingCommand('npm', ['uninstall', removeAction.pkg], {
          cwd: removeAction.dir,
          onLine,
          signal: opts.signal,
        });
        return { ...uninstallRes, deletedDir: false };
      }
      onLine(`Refusing to recursively delete non-wrapper directory: ${removeAction.dir}`, true);
      return { ok: false, code: 1, deletedDir: false };
    }
    let ok = true;
    let deletedDir = false;
    let cancelled = false;
    onLine(`Removing wrapper directory: ${removeAction.dir}`, false);
    try {
      fs.rmSync(removeAction.dir, { recursive: true, force: true });
      deletedDir = true;
      onLine(`Removed ${removeAction.dir}`, false);
    } catch (err) {
      onLine(`Failed to remove directory: ${err.message}`, true);
      ok = false;
    }

    if (removeAction.binDir && process.platform === 'win32') {
      const checkedBinDir = validateUserPathDir(String(removeAction.binDir), ';');
      const resolvedBinDir = checkedBinDir.ok ? path.resolve(checkedBinDir.dir) : '';
      const checkedResolved = checkedBinDir.ok ? validateUserPathDir(resolvedBinDir, ';') : checkedBinDir;
      if (!checkedResolved.ok) {
        onLine(checkedResolved.error, true);
        ok = false;
      } else {
        onLine(`Removing ${resolvedBinDir} from Windows User PATH…`, false);
        const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_REMOVE_USER_PATH_PS_SCRIPT], {
          onLine,
          signal: opts.signal,
          env: { ...process.env, HM_REMOVE_PATH_DIR: resolvedBinDir },
        });
        if (res.cancelled || opts.signal?.aborted) {
          cancelled = true;
          ok = false;
        } else if (!res.ok) {
          ok = false;
        }
      }
    }
    return {
      ok,
      code: ok ? 0 : cancelled ? -1 : 1,
      ...(cancelled ? { cancelled: true } : {}),
      deletedDir,
    };
  }

  if (removeAction.type === 'file') {
    try {
      fs.rmSync(removeAction.filePath, { force: true });
      onLine(`Deleted ${removeAction.filePath}`, false);
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to delete ${removeAction.filePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    }
  }

  onLine(`Unsupported removal action type: ${/** @type {{ type?: string }} */ (removeAction).type}`, true);
  return { ok: false, code: 1 };
}

function normalizePathEntryForCompare(rawDir, isWin) {
  if (typeof rawDir !== 'string' || !rawDir) return '';
  if (isWin) {
    let trimmed = rawDir.trim();
    if (trimmed.length >= 2 && trimmed.startsWith('"') && trimmed.endsWith('"')) {
      trimmed = trimmed.slice(1, -1).trim();
    }
    if (!trimmed) return '';
    let cleaned = trimmed.replace(/\//g, '\\');
    if (cleaned.length > 3 || !/^[A-Za-z]:\\?$/.test(cleaned)) {
      cleaned = cleaned.replace(/\\+$/, '');
    }
    return cleaned.toLowerCase();
  }
  return rawDir.length > 1 ? rawDir.replace(/\/+$/, '') : rawDir;
}

/**
 * Remove a directory entry from an environment's `PATH` (and Windows `Path` alias)
 * using the platform's `path.delimiter` and case-sensitivity semantics.
 *
 * @param {string} binDir
 * @param {Record<string, string | undefined>} [env]
 * @param {{ isWin?: boolean, delimiter?: string }} [opts]
 * @returns {{ changed: boolean, path: string }}
 */
export function removeDirFromEnvPath(binDir, env = process.env, opts = {}) {
  if (!env || typeof env !== 'object') return { changed: false, path: '' };
  const isWin = typeof opts.isWin === 'boolean' ? opts.isWin : IS_WIN;
  const delimiter =
    typeof opts.delimiter === 'string' && opts.delimiter.length > 0
      ? opts.delimiter
      : typeof opts.isWin === 'boolean'
        ? isWin
          ? ';'
          : ':'
        : path.delimiter;
  const targetNorm = normalizePathEntryForCompare(binDir, isWin);
  const rawPath = String(isWin ? (env.PATH ?? env.Path ?? '') : (env.PATH ?? ''));
  if (!targetNorm || !rawPath) {
    return { changed: false, path: rawPath };
  }
  const parts = rawPath.split(delimiter);
  const filtered = [];
  let changed = false;
  for (const part of parts) {
    if (isWin && !part) continue;
    if (part && normalizePathEntryForCompare(part, isWin) === targetNorm) {
      changed = true;
      continue;
    }
    filtered.push(part);
  }
  const nextPath = filtered.join(delimiter);
  if (changed) {
    env.PATH = nextPath;
    if (isWin && Object.hasOwn(env, 'Path')) {
      env.Path = nextPath;
    }
  }
  return { changed, path: nextPath };
}

/**
 * Execute a deduplication removal plan sequentially, honoring cancellation signals
 * and applying `path.delimiter`-safe `PATH` cleanup after successful `local-npm-dir` removals.
 *
 * @param {Array<{ source?: string, index?: number, removeAction?: import('./types.js').RemoveAction | null }>} [items]
 * @param {{
 *   onLine?: (line: string, isErr?: boolean) => void,
 *   onItemStart?: ((item: any, idx: number) => void) | null,
 *   showHeaders?: boolean,
 *   signal?: AbortSignal | null,
 *   removeAction?: typeof removeInstallAction,
 *   env?: Record<string, string | undefined>,
 *   isWin?: boolean,
 *   delimiter?: string,
 * }} [opts]
 */
export async function runDedupeRemovalPlan(items = [], opts = {}) {
  const list = Array.isArray(items) ? items : [];
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : () => {};
  const onItemStart = typeof opts.onItemStart === 'function' ? opts.onItemStart : null;
  const signal = opts.signal || null;
  const removeFn = typeof opts.removeAction === 'function' ? opts.removeAction : removeInstallAction;
  const env = opts.env || process.env;
  const pathOpts = {
    ...(typeof opts.isWin === 'boolean' ? { isWin: opts.isWin } : {}),
    ...(typeof opts.delimiter === 'string' ? { delimiter: opts.delimiter } : {}),
  };

  let allOk = true;
  const results = [];
  for (let i = 0; i < list.length; i++) {
    const item = list[i];
    if (signal?.aborted) {
      return { ok: false, cancelled: true, results };
    }
    if (onItemStart) {
      onItemStart(item, i);
    } else if (opts.showHeaders !== false && item?.source) {
      onLine(`\n=== Removing ${item.source} ===`, false);
    }
    const action = item?.removeAction ?? null;
    const res = await removeFn(action, onLine, { signal });
    results.push({ item, res });
    if (
      action?.type === 'local-npm-dir' &&
      action.binDir &&
      (res?.deletedDir === true || (res?.ok && res.deletedDir !== false))
    ) {
      removeDirFromEnvPath(action.binDir, env, pathOpts);
    }
    if (res?.cancelled || signal?.aborted) {
      return {
        ok: false,
        cancelled: true,
        ...(list.length === 1 && results.length === 1
          ? {
              ...(res?.code !== undefined ? { code: res.code } : {}),
              ...(res?.signal !== undefined ? { signal: res.signal } : {}),
            }
          : {}),
        results,
      };
    }
    if (!res?.ok) {
      allOk = false;
      continue;
    }
  }
  const singleRes = list.length === 1 && results.length === 1 ? results[0]?.res : null;
  return {
    ok: allOk,
    cancelled: false,
    ...(singleRes && typeof singleRes === 'object'
      ? {
          ...(singleRes.code !== undefined ? { code: singleRes.code } : {}),
          ...(singleRes.signal !== undefined ? { signal: singleRes.signal } : {}),
          ...(singleRes.error !== undefined ? { error: singleRes.error } : {}),
          ...(singleRes.skipped !== undefined ? { skipped: singleRes.skipped } : {}),
        }
      : {}),
    results,
  };
}

/**
 * Append a directory to Windows User PATH (idempotent) so an off-PATH harness works in terminals.
 *
 * @param {string} dir
 * @param {(line: string, isErr?: boolean) => void} [onLine]
 * @param {Record<string, any>} [opts]
 */
export async function addDirToUserPath(dir, onLine = () => {}, opts = {}) {
  const checked = validateUserPathDir(dir, IS_WIN ? ';' : ':');
  if (!checked.ok) {
    onLine(checked.error, true);
    return { ok: false, code: 1, error: checked.error };
  }
  const safeDir = checked.dir;

  if (!IS_WIN) {
    const home = os.homedir();
    const shellName = path.basename(process.env.SHELL || 'bash').toLowerCase();
    const posixSingleQuote = (s) => `'${String(s).replace(/'/g, `'\\''`)}'`;
    const fishSingleQuote = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
    let profilePath;
    let legacyFishPath = null;
    let exportLine;
    if (shellName === 'fish') {
      profilePath = path.join(home, '.config', 'fish', 'conf.d', 'harness-mgr.fish');
      legacyFishPath = path.join(home, '.config', 'fish', 'conf.d', 'harness-manager.fish');
      exportLine = `fish_add_path ${fishSingleQuote(safeDir)}`;
    } else if (shellName === 'zsh') {
      profilePath = path.join(home, '.zshrc');
      exportLine = `export PATH=${posixSingleQuote(safeDir)}:"$PATH"`;
    } else {
      profilePath = path.join(home, '.bashrc');
      exportLine = `export PATH=${posixSingleQuote(safeDir)}:"$PATH"`;
    }
    if (legacyFishPath) {
      let legFd = null;
      try {
        const noFollow = typeof fs.constants?.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
        const nonBlock = typeof fs.constants?.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
        legFd = fs.openSync(legacyFishPath, (fs.constants?.O_RDONLY ?? 0) | noFollow | nonBlock);
        const legSt = fs.fstatSync(legFd);
        if (legSt.isFile() && legSt.size > 0 && legSt.size <= 1024 * 1024) {
          const legText = fs.readFileSync(legFd, 'utf8');
          if (legText.includes(safeDir)) {
            onLine(`Directory is already referenced in ${legacyFishPath}.`, false);
            const curEnv = process.env.PATH || '';
            if (!curEnv.split(':').includes(safeDir)) {
              process.env.PATH = `${safeDir}:${curEnv}`;
            }
            return { ok: true, code: 0 };
          }
        }
      } catch {
        // Legacy fish conf absent or unreadable — proceed to canonical harness-mgr.fish
      } finally {
        if (legFd !== null) {
          try { fs.closeSync(legFd); } catch {}
        }
      }
    }
    let fd = null;
    try {
      fs.mkdirSync(path.dirname(profilePath), { recursive: true });
      // Open once with 'a+' so read and append operate on the same file descriptor (no TOCTOU race).
      fd = fs.openSync(profilePath, 'a+');
      const st = fs.fstatSync(fd);
      let existing = '';
      if (st.size > 0) {
        const buf = Buffer.alloc(st.size);
        let offset = 0;
        while (offset < st.size) {
          const n = fs.readSync(fd, buf, offset, st.size - offset, offset);
          if (n <= 0) break;
          offset += n;
        }
        existing = buf.toString('utf8', 0, offset);
      }
      if (existing.includes(safeDir)) {
        onLine(`Directory is already referenced in ${profilePath}.`, false);
      } else {
        const prefix = existing && !existing.endsWith('\n') ? '\n' : '';
        fs.writeSync(fd, `${prefix}\n# Added by harness-mgr (hm)\n${exportLine}\n`, null, 'utf8');
        onLine(`Added ${safeDir} to ${profilePath} (run \`source ${profilePath}\` or open a new shell).`, false);
      }
      const curEnv = process.env.PATH || '';
      if (!curEnv.split(':').includes(safeDir)) {
        process.env.PATH = `${safeDir}:${curEnv}`;
      }
      return { ok: true, code: 0 };
    } catch (err) {
      onLine(`Failed to update ${profilePath}: ${err.message}`, true);
      return { ok: false, code: 1 };
    } finally {
      if (fd !== null) {
        try { fs.closeSync(fd); } catch {}
      }
    }
  }

  const resolvedDir = path.resolve(safeDir);
  const checkedResolved = validateUserPathDir(resolvedDir, ';');
  if (!checkedResolved.ok) {
    onLine(checkedResolved.error, true);
    return { ok: false, code: 1, error: checkedResolved.error };
  }
  onLine(`Adding ${resolvedDir} to Windows User PATH…`, false);
  const res = await runStreamingCommand('pwsh', ['-NoProfile', '-Command', WIN_ADD_USER_PATH_PS_SCRIPT], {
    onLine,
    signal: opts.signal,
    env: { ...process.env, HM_ADD_PATH_DIR: resolvedDir },
  });
  if (res.ok) {
    // Also update current process PATH so immediate re-scan sees it right away
    const curEnv = process.env.PATH || process.env.Path || '';
    const normTarget = resolvedDir.replace(/[\\/]+$/, '').toLowerCase();
    const hasEntry = curEnv
      .split(';')
      .some((p) => p.trim().replace(/^"|"$/g, '').replace(/[\\/]+$/, '').toLowerCase() === normTarget);
    if (!hasEntry) {
      process.env.PATH = `${resolvedDir};${curEnv}`;
    }
  }
  return res;
}

function getOldBinaryBaseKey(artifact) {
  const rawName = artifact?.name || path.basename(artifact?.path || '');
  const norm = (s) => (IS_WIN ? s.toLowerCase() : s);
  const base = norm(rawName.replace(/(?:\.\d+)?\.old(?:\.[0-9.]+)?$/i, '').replace(/\.exe\.old\..*$/i, '.exe'));
  const dir = norm(path.dirname(artifact?.path || ''));
  return `${dir}::${base}`;
}

/**
 * Plan which leftover backup artifacts will be deleted, kept for rollback, or skipped as directories.
 * Shared by both `hm clean --dry-run` and `cleanLeftoverArtifacts` so previews and deletions cannot disagree.
 */
export function planBackupCleanup(artifacts, opts = {}) {
  const list = Array.isArray(artifacts) ? artifacts : [];
  const includeDirs = Boolean(opts.includeDirs);
  const keepLatestOld = Boolean(opts.keepLatestOld) && !includeDirs;

  const keepSet = new Set();
  if (keepLatestOld) {
    const groups = new Map();
    for (const item of list) {
      if (item.isDirectory || item.type !== 'old-binary') continue;
      const key = getOldBinaryBaseKey(item);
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

  const toRemove = [];
  const kept = [];
  const skippedDirs = [];
  let bytesToFree = 0;

  for (const item of list) {
    if (item.isDirectory && !includeDirs) {
      skippedDirs.push(item);
      continue;
    }
    if (keepSet.has(item.path)) {
      kept.push(item);
      continue;
    }
    toRemove.push(item);
    bytesToFree += item.sizeBytes || 0;
  }

  return { toRemove, kept, skippedDirs, bytesToFree };
}

/**
 * Safely delete leftover .old / .old.* backup binaries (skips directories unless includeDirs=true).
 * When keepLatestOld is true (default when not purging), retains the 1 newest .old binary per executable
 * for quick rollback while cleaning older backups.
 *
 * @feature config-writes
 * @boundary Deletes approved leftover .old/.broken backup binaries while retaining the newest rollback copy unless purged.
 */
export function cleanLeftoverArtifacts(artifacts, opts = {}) {
  const plan = planBackupCleanup(artifacts, opts);
  let removedCount = 0;
  let freedBytes = 0;
  const errors = [];

  for (const item of plan.toRemove) {
    try {
      fs.rmSync(item.path, { recursive: item.isDirectory, force: true });
      removedCount++;
      freedBytes += item.sizeBytes || 0;
    } catch (err) {
      errors.push({ path: item.path, error: err.message, code: err.code, type: item.type });
    }
  }

  return { removedCount, keptCount: plan.kept.length, freedBytes, errors };
}

export function formatBytes(bytes) {
  if (!bytes || bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  let idx = 0;
  let val = bytes;
  while (val >= 1024 && idx < units.length - 1) {
    val /= 1024;
    idx++;
  }
  return `${val.toFixed(idx === 0 ? 0 : 1)} ${units[idx]}`;
}
