import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from '../platform.js';
import { isMissingPathError } from '../fs-safe.js';
import {
  getEnvCaseInsensitive,
  collectNormalizedWinDirSet,
  isDirInExcludedSet,
  resolveTrustedWindowsSystemExecutable,
  resolveWindowsTaskkillExe,
} from '../win-system-exe.js';

export { resolveWindowsTaskkillExe };

const SHIM_REL_SCRIPT_PATTERN = '([\\\\/]?[^"\\r\\n%<>|&^]+)';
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
// Ownership-only: minimal direct Node shim pinned to an explicit local node.exe
const ABSOLUTE_NODE_SHIM_RE = new RegExp('^(?:@?ECHO[ \\t]+off\\n)?(?:@?SETLOCAL\\n)?(?:"([A-Za-z]:[\\\\/][^"\\r\\n%<>|&^]+)"|([A-Za-z]:[\\\\/][^"\\s%<>|&^]+))[ \\t]+"%~dp0' + SHIM_REL_SCRIPT_PATTERN + '"[ \\t]+%\\*$', 'i');
const CMD_BATCH_UNSAFE_CONTROL_RE = /[\0\r\n]/;

function extractStandardNodeShimRelativeScript(content, forOwnership) {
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
    // Require `SET dp0=%~dp0` whenever `%dp0%` is referenced in the final invocation
    if (modernMatch[1].toLowerCase() === 'dp0%' && !/^SET\s+"?dp0=%~dp0"?$/im.test(normalized)) {
      return null;
    }
    return modernMatch[2];
  }

  const classicMatch = normalized.match(CLASSIC_CMD_SHIM_RE);
  if (classicMatch) {
    if (forOwnership && classicMatch[1] !== classicMatch[2]) return null;
    if (classicMatch[1].toLowerCase() !== classicMatch[2].toLowerCase()) return null;
    return classicMatch[1];
  }

  const directMatch = normalized.match(DIRECT_NODE_SHIM_RE);
  if (directMatch) return directMatch[1];
  const absMatch = forOwnership ? normalized.match(ABSOLUTE_NODE_SHIM_RE) : null;
  const segs = absMatch ? (absMatch[1] || absMatch[2]).slice(2).split(/[\\/]/) : null;
  return segs && segs.length >= 2 && segs[segs.length - 1].toLowerCase() === 'node.exe' && !segs.slice(1).some((s) => !s || s === '.' || s === '..') ? absMatch[3] : null;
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
    const forOwnership = opts?.forOwnership === true;
    const rawRel = extractStandardNodeShimRelativeScript(content, forOwnership);
    if (!rawRel || rawRel.includes('\0') || /^[A-Za-z]:/.test(rawRel) || /^[\\/]{2}/.test(rawRel)) {
      return null;
    }
    // Execution accepts only JavaScript filenames. Ownership inspection may also recognize
    // a standard Node shim to an extensionless bin (e.g. vscode-json-language-server).
    if (!/^.+\.(?:cjs|mjs|js)$/i.test(rawRel) &&
        !(forOwnership && !path.win32.extname(rawRel))) return null;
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
      try { fsOps.closeSync(fd); } catch { /* best-effort close; the shim result is already decided */ }
    }
  }
}

const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_ABS_RE = /^(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+/;

function isAbsolutePathDir(dir) {
  return WIN_DRIVE_ABS_RE.test(dir) || WIN_UNC_ABS_RE.test(dir);
}

function joinWinDir(dir, file) {
  return path.win32.join(dir, file);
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
    } catch {
      // Candidate probe: any stat failure means "not this candidate"; try the PATHEXT variants next.
    }
    for (const ext of ['.exe', '.com', '.cmd', '.bat']) {
      const cand = cmd + ext;
      try {
        if (fsOps.statSync(cand).isFile()) {
          return { path: cand, isBatch: ext === '.cmd' || ext === '.bat' };
        }
      } catch {
        // Candidate probe: any stat failure means "not this candidate".
      }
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
      } catch {
        // PATH candidate probe: any stat failure means "not this candidate"; keep walking PATH.
      }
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
      } catch (err) {
        // #557: only a missing file proves there is no CWD shadow. An unreadable candidate (EACCES, EIO)
        // might still be what Windows resolves, so block the bare-name fallback.
        if (!isMissingPathError(err)) return { path: null, isBatch: false, blockedCwdShadow: true };
      }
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
