// Zero-dependency terminal multiplexer detection & safe command helpers (Issue #294)
// Supports tmux, herdr, rex, and optional Windows Terminal (wt) fallback.
// All subprocess calls strictly use `shell: false`, checkout-excluding binary resolution, and short bounded timeouts.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { isExecutableFile, isPathInsideDir } from '../fs-safe.js';
import { IS_WSL } from '../platform.js';
import { isWslInteropDir } from '../inventory-cache.js';
import { captureSubprocess, normalizeExitOutcome, terminateChildProcess } from '../subprocess.js';

const DEFAULT_MUX_TIMEOUT_MS = 2000;
const DEFAULT_TAIL_CAPTURE_BYTES = 256 * 1024;
export const SPLIT_HANDOFF_BACKENDS = new Set(['herdr', 'rex', 'tmux']);
export const LIVE_PANE_BACKENDS = new Set(['herdr', 'rex', 'tmux']);

const UNSAFE_CTRL_RE = /[\0\r\n\x01-\x1f\x7f]/;
const SAFE_PANE_ID_RE = /^[A-Za-z0-9%:@._/+~-]+$/;
const SAFE_SESSION_NAME_RE = /^[A-Za-z0-9._-]+$/;

/**
 * Validate a multiplexer pane/agent/block identifier to prevent option or control-char injection.
 * Rejects empty values, leading `-`, whitespace, and control characters.
 *
 * @param {unknown} rawId
 * @returns {string}
 */
export function validatePaneId(rawId) {
  if (typeof rawId !== 'string') {
    throw new Error('Pane ID must be a non-empty string.');
  }
  const id = rawId.trim();
  if (!id || id.length > 128) {
    throw new Error('Pane ID must be between 1 and 128 characters.');
  }
  if (id.startsWith('-')) {
    throw new Error(`Invalid pane ID "${id}": must not start with '-'.`);
  }
  if (UNSAFE_CTRL_RE.test(id) || !SAFE_PANE_ID_RE.test(id)) {
    throw new Error('Invalid pane ID: contains unsafe characters.');
  }
  return id;
}

/**
 * Validate an optional window/session label to prevent option or control-char injection.
 *
 * @param {unknown} rawLabel
 * @returns {string | null}
 */
export function validateSafeLabel(rawLabel) {
  if (rawLabel === null || rawLabel === undefined) return null;
  const cleaned = String(rawLabel).trim();
  if (!cleaned) return null;
  if (cleaned.startsWith('-') || UNSAFE_CTRL_RE.test(cleaned) || cleaned.length > 64) {
    return null;
  }
  return SAFE_SESSION_NAME_RE.test(cleaned) ? cleaned : null;
}

/**
 * Validate an optional working directory string passed to a multiplexer flag (`-c` / `--cwd` / `-d`).
 *
 * @param {unknown} rawCwd
 * @returns {string | null}
 */
export function validateSafeCwd(rawCwd) {
  if (rawCwd === null || rawCwd === undefined) return null;
  if (typeof rawCwd !== 'string') {
    throw new Error('Working directory (--cwd) must be a string.');
  }
  // Trim only to detect empty input: a directory name can end in a space, and the exact path
  // must reach checkout discovery and the launch.
  if (!rawCwd.trim()) return null;
  if (UNSAFE_CTRL_RE.test(rawCwd)) {
    throw new Error('Working directory (--cwd) contains unsafe control characters.');
  }
  return rawCwd;
}

/**
 * Validate executable command and argument vector before forwarding into a multiplexer.
 *
 * @param {unknown} rawCmd
 * @param {readonly unknown[]} [rawArgs]
 * @returns {{ cmd: string, args: string[] }}
 */
export function validateCommandArgv(rawCmd, rawArgs = []) {
  if (typeof rawCmd !== 'string' || !rawCmd.trim()) {
    throw new Error('Command executable must be a non-empty string.');
  }
  const cmd = rawCmd.trim();
  if (UNSAFE_CTRL_RE.test(cmd)) {
    throw new Error('Command executable contains unsafe control characters.');
  }
  if (cmd.startsWith('-')) {
    throw new Error(`Invalid command executable "${cmd}": must not start with '-'.`);
  }
  if (!Array.isArray(rawArgs)) {
    throw new Error('Command arguments must be an array of strings.');
  }
  const args = [];
  for (const item of rawArgs) {
    const str = String(item ?? '');
    if (str.includes('\0')) {
      throw new Error('Command argument contains unsafe NUL byte.');
    }
    args.push(str);
  }
  return { cmd, args };
}

/**
 * Clamp requested scrollback/peek line count into a safe positive integer range.
 *
 * @param {unknown} rawLines
 * @param {number} [defaultLines=80]
 * @param {number} [maxLines=500]
 * @returns {number}
 */
export function validateLinesCount(rawLines, defaultLines = 80, maxLines = 500) {
  const n = Number(rawLines);
  if (!Number.isFinite(n) || n <= 0) return defaultLines;
  return Math.max(1, Math.min(Math.trunc(n), maxLines));
}

/**
 * Extract PATH environment string case-insensitively on Windows or directly on POSIX.
 *
 * @param {Record<string, string | undefined>} env
 * @param {string} platform
 * @returns {string}
 */
function getPathValue(env, platform) {
  if (!env || typeof env !== 'object') return '';
  if (platform !== 'win32') return typeof env.PATH === 'string' ? env.PATH : '';
  if (typeof env.PATH === 'string' && env.PATH) return env.PATH;
  if (typeof env.Path === 'string' && env.Path) return env.Path;
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === 'path' && typeof v === 'string' && v) return v;
  }
  return '';
}

/**
 * Safely resolve realpath (preferring native realpathSync), returning null on error.
 *
 * @param {string} targetPath
 * @param {any} fsOps
 * @returns {string | null}
 */
function tryRealpath(targetPath, fsOps) {
  try {
    if (typeof fsOps.realpathSync?.native === 'function') {
      return fsOps.realpathSync.native(targetPath);
    }
    if (typeof fsOps.realpathSync === 'function') {
      return fsOps.realpathSync(targetPath);
    }
  } catch { /* path absent or unreadable; return null */ }
  return null;
}

/**
 * Collect the home directory of the ACCOUNT (password database / Windows profile), so a
 * dotfiles repo (`~/.git`) is never treated as a recursive project checkout exclusion (which
 * would block `~/.local/bin`, `~/.herdr`, and `%APPDATA%\\npm`).
 *
 * `$HOME` / `%USERPROFILE%` get the exemption only when they name that same directory: a
 * build that points `HOME` at its workspace checkout must keep the checkout exclusion.
 * `opts.accountHome` overrides the lookup (tests). When the account home is unknown, there
 * is no exemption (fail closed).
 *
 * @param {Record<string, any>} opts
 * @param {any} fsOps
 * @param {boolean} isWin
 * @returns {Set<string>}
 */
function collectHomeDirs(opts, fsOps, isWin) {
  const pathMod = isWin ? path.win32 : path.posix;
  const set = new Set();
  let accountHome = typeof opts?.accountHome === 'string' ? opts.accountHome : null;
  if (accountHome === null) {
    try {
      accountHome = os.userInfo().homedir;
    } catch {
      accountHome = null;
    }
  }
  if (typeof accountHome !== 'string' || !accountHome.trim()) return set;
  const resolved = pathMod.resolve(accountHome);
  if (resolved === pathMod.parse(resolved).root) return set;
  set.add(isWin ? resolved.toLowerCase() : resolved);
  const real = tryRealpath(resolved, fsOps);
  if (real) set.add(isWin ? real.toLowerCase() : real);
  return set;
}

/**
 * Find EVERY enclosing git checkout root for a starting directory (a submodule or a nested
 * worktree has a parent checkout whose `node_modules/.bin` must be excluded too). The walk
 * has no depth cap: it ends only at `$HOME` / `%USERPROFILE%` or the filesystem root
 * (`parent === dir`), so a deep path never hides a checkout.
 *
 * @param {string} startDir
 * @param {any} fsOps
 * @param {boolean} isWin
 * @param {Set<string>} homeDirs
 * @returns {string[]}
 */
function findCheckoutRoots(startDir, fsOps, isWin, homeDirs) {
  const pathMod = isWin ? path.win32 : path.posix;
  const roots = [];
  let cur = pathMod.resolve(startDir);
  for (;;) {
    const root = pathMod.parse(cur).root;
    const normCur = isWin ? cur.toLowerCase() : cur;
    if (!cur || cur === root || homeDirs.has(normCur)) break;
    const gitMarker = pathMod.join(cur, '.git');
    try {
      const st = fsOps.lstatSync ? fsOps.lstatSync(gitMarker) : fsOps.statSync(gitMarker);
      if (st && (st.isDirectory() || st.isFile() || st.isSymbolicLink?.())) {
        roots.push(cur);
      }
    } catch { /* .git marker absent or inaccessible at this ancestor */ }
    const parent = pathMod.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  return roots;
}

/**
 * Collect checkout / working directories (lexical and canonical realpath) that automatic
 * PATH probes must NEVER execute binaries from (prevents untrusted `node_modules/.bin` or
 * repo-local binaries from being invoked during TUI open, `hm ps`, or `--dry-run`).
 *
 * @param {Record<string, any>} opts
 * @param {any} fsOps
 * @param {boolean} isWin
 * @returns {string[]}
 */
export function collectExcludedCheckoutDirs(opts, fsOps, isWin) {
  const pathMod = isWin ? path.win32 : path.posix;
  const homeDirs = collectHomeDirs(opts, fsOps, isWin);
  const rawSeeds = [];
  for (const candidate of [opts?.processCwd, opts?.cwd]) {
    // Exact path: a trimmed checkout name that ends in a space names a different directory
    if (typeof candidate === 'string' && candidate.trim()) {
      rawSeeds.push(candidate);
    }
  }
  if (rawSeeds.length === 0) {
    try {
      rawSeeds.push(process.cwd());
    } catch { /* deleted working directory; no cwd seed available */ }
  }

  const dirs = new Set();
  const addDir = (d) => {
    if (!d) return;
    const resolved = pathMod.resolve(d);
    const root = pathMod.parse(resolved).root;
    const norm = isWin ? resolved.toLowerCase() : resolved;
    // Never exclude filesystem root or the entire user home directory recursively
    if (!resolved || resolved === root || homeDirs.has(norm)) return;
    dirs.add(resolved);
    const real = tryRealpath(resolved, fsOps);
    if (real) {
      const normReal = isWin ? real.toLowerCase() : real;
      if (real !== pathMod.parse(real).root && !homeDirs.has(normReal)) {
        dirs.add(real);
      }
    }
  };

  for (const seed of rawSeeds) {
    addDir(seed);
    // Walk parents from the supplied directory AND its physical target: a `--cwd` that goes
    // through a symlink into a checkout subdirectory has no `.git` on its lexical parents.
    const lexicalSeed = pathMod.resolve(seed);
    const physicalSeed = tryRealpath(lexicalSeed, fsOps);
    const walkStarts = physicalSeed && physicalSeed !== lexicalSeed ? [lexicalSeed, physicalSeed] : [lexicalSeed];
    for (const start of walkStarts) {
      for (const gitRoot of findCheckoutRoots(start, fsOps, isWin, homeDirs)) addDir(gitRoot);
    }
  }
  return [...dirs];
}

/**
 * Read the `dev:ino` filesystem identity of a path, or null when it is unavailable
 * (missing path, injected fs stub without identities, or a filesystem that reports inode 0).
 *
 * @param {string} targetPath
 * @param {any} fsOps
 * @returns {string | null}
 */
function readFsIdentity(targetPath, fsOps) {
  try {
    const st = fsOps.statSync(targetPath, { bigint: true });
    if (!st || st.dev === undefined || st.dev === null || st.ino === undefined || st.ino === null) return null;
    if (typeof st.isDirectory === 'function' && !st.isDirectory()) return null;
    const dev = BigInt(st.dev);
    const ino = BigInt(st.ino);
    if (ino === 0n) return null;
    return `${dev}:${ino}`;
  } catch {
    return null;
  }
}

/** @type {WeakMap<object, Set<string>>} */
const excludedIdentityCache = new WeakMap();

/**
 * `dev:ino` identities of the excluded checkout roots (cached per `excludedDirs` array).
 *
 * @param {readonly string[]} excludedDirs
 * @param {any} fsOps
 * @returns {Set<string>}
 */
function getExcludedIdentities(excludedDirs, fsOps) {
  let ids = excludedIdentityCache.get(excludedDirs);
  if (!ids) {
    ids = new Set();
    for (const dir of excludedDirs) {
      const id = readFsIdentity(dir, fsOps);
      if (id) ids.add(id);
    }
    excludedIdentityCache.set(excludedDirs, ids);
  }
  return ids;
}

/**
 * Return true if `candidatePath` (or its canonical realpath target) resides inside
 * any excluded checkout directory. Besides the path-string comparison, every ancestor
 * directory is compared by `(dev, ino)` identity against the excluded roots, so a second
 * mount of the checkout (Linux bind mount) does not get past the exclusion.
 *
 * @param {string} candidatePath
 * @param {readonly string[]} excludedDirs
 * @param {any} fsOps
 * @param {boolean} isWin
 * @returns {boolean}
 */
export function isPathInsideExcludedCheckout(candidatePath, excludedDirs, fsOps, isWin) {
  if (!candidatePath || excludedDirs.length === 0) return false;
  const realTarget = tryRealpath(candidatePath, fsOps);
  const pathsToCheck = realTarget ? [candidatePath, realTarget] : [candidatePath];
  const platformKey = isWin ? 'win32' : 'linux';
  for (const p of pathsToCheck) {
    for (const dir of excludedDirs) {
      if (isPathInsideDir(p, dir, platformKey)) {
        return true;
      }
    }
  }
  const excludedIds = getExcludedIdentities(excludedDirs, fsOps);
  if (excludedIds.size > 0) {
    const pathMod = isWin ? path.win32 : path.posix;
    const seen = new Set();
    for (const p of pathsToCheck) {
      let cur = pathMod.resolve(p);
      for (;;) {
        if (seen.has(cur)) break;
        seen.add(cur);
        const id = readFsIdentity(cur, fsOps);
        if (id && excludedIds.has(id)) return true;
        const parent = pathMod.dirname(cur);
        if (!parent || parent === cur) break;
        cur = parent;
      }
    }
  }
  return false;
}

/**
 * Return true when a PATH lookup runs in WSL, where the inherited Windows `/mnt/<drive>` PATH
 * entries must not supply Linux-side binaries (same host filter as `src/scanner.js`).
 *
 * @param {Record<string, any>} opts
 * @param {string} platform
 * @param {Record<string, string | undefined>} env
 * @returns {boolean}
 */
function isWslLookup(opts, platform, env) {
  if (typeof opts?.isWsl === 'boolean') return opts.isWsl;
  if (platform !== 'linux') return false;
  return Boolean((IS_WSL && platform === process.platform) || env?.WSL_DISTRO_NAME || env?.WSL_INTEROP);
}


/**
 * Return true when a PATH candidate is runnable by the current user. Uses `isExecutableFile`
 * (`fs.accessSync(X_OK)`) so a file that is executable only for another class (for example
 * mode 0o070) is skipped; falls back to mode bits for injected fs stubs without `accessSync`.
 *
 * @param {string} candidate
 * @param {any} st
 * @param {any} fsOps
 * @param {boolean} isWin
 * @returns {boolean}
 */
function isRunnableCandidate(candidate, st, fsOps, isWin) {
  if (isWin) return true;
  if (typeof fsOps.accessSync === 'function') {
    return isExecutableFile(candidate, { fsOps, isWin });
  }
  return typeof st?.mode !== 'number' || (st.mode & 0o111) !== 0;
}

/**
 * Build a POSIX `PATH` value with every relative entry and every entry inside the launch
 * working directory or process checkout removed, so a multiplexer pane never resolves bare
 * command names from the checkout. Returns `null` on Windows (no POSIX multiplexer PATH).
 *
 * @param {Record<string, any>} [opts]
 * @returns {string | null}
 */
export function buildSafeMuxPath(opts = {}) {
  const platform = opts.platform || process.platform;
  if (platform === 'win32') return null;
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  const excludedDirs = collectExcludedCheckoutDirs(opts, fsOps, false);
  // WSL: the child PATH drops the Windows `/mnt/<drive>` entries that the lookup also skips
  const skipWindowsMounts = isWslLookup(opts, platform, env);
  const keep = (dir) =>
    Boolean(dir) &&
    dir.startsWith('/') &&
    !UNSAFE_CTRL_RE.test(dir) &&
    !(skipWindowsMounts && isWslInteropDir(dir, { isWsl: true })) &&
    !isPathInsideExcludedCheckout(dir, excludedDirs, fsOps, false);
  const seen = new Set();
  const filtered = [];
  for (const raw of getPathValue(env, platform).split(':')) {
    const dir = raw.trim();
    if (!keep(dir) || seen.has(dir)) continue;
    seen.add(dir);
    filtered.push(dir);
  }
  if (filtered.length > 0) return filtered.join(':');
  const fallback = ['/usr/local/bin', '/usr/bin', '/bin'].filter(keep);
  return fallback.length > 0 ? fallback.join(':') : '/usr/bin:/bin';
}

/**
 * Build the environment for a multiplexer CLI child process: the same environment with every
 * relative `PATH` entry and every entry inside the excluded checkouts removed, so a mux wrapper
 * with an `env` shebang never takes its interpreter from the checkout. Uses the same checkout
 * roots as `resolveMuxBinary` (`opts.excludeCwd ?? opts.cwd`, `opts.processCwd`).
 *
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, string | undefined>}
 */
export function buildSafeMuxEnv(opts = {}) {
  const platform = opts.platform || process.platform;
  const env = opts.env || process.env;
  const rootOpts = { ...opts, env, platform, cwd: opts.excludeCwd ?? opts.cwd };
  if (platform !== 'win32') {
    return { ...env, PATH: buildSafeMuxPath(rootOpts) || '/usr/bin:/bin' };
  }
  const fsOps = opts.fs || fs;
  const excludedDirs = collectExcludedCheckoutDirs(rootOpts, fsOps, true);
  const kept = [];
  for (const raw of getPathValue(env, platform).split(';')) {
    let dir = raw.trim();
    if (dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) dir = dir.slice(1, -1).trim();
    if (!dir || UNSAFE_CTRL_RE.test(dir) || !/^[A-Za-z]:[\\/]/.test(dir)) continue;
    if (isPathInsideExcludedCheckout(dir, excludedDirs, fsOps, true)) continue;
    kept.push(dir);
  }
  /** @type {Record<string, string | undefined>} */
  const out = {};
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() !== 'path') out[k] = v;
  }
  out.Path = kept.join(';');
  return out;
}

/**
 * Resolve a multiplexer (or harness) executable on PATH without spawning a subprocess.
 * Strictly excludes working directory / git checkout directories and symlinks pointing into them.
 * Supports dependency injection via `opts.resolveBinary`, `opts.binaries`, `opts.env`, `opts.fs`.
 *
 * @param {string} name
 * @param {Record<string, any>} [opts]
 * @returns {string | null}
 */
export function resolveMuxBinary(name, opts = {}) {
  if (typeof name !== 'string' || !name.trim() || UNSAFE_CTRL_RE.test(name) || name.startsWith('-')) {
    return null;
  }
  const binName = name.trim();
  if (typeof opts.resolveBinary === 'function') {
    const res = opts.resolveBinary(binName, opts);
    return typeof res === 'string' && res.trim() ? res.trim() : null;
  }
  if (opts.binaries && typeof opts.binaries === 'object' && Object.hasOwn(opts.binaries, binName)) {
    const val = opts.binaries[binName];
    return typeof val === 'string' && val.trim() ? val.trim() : null;
  }

  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const env = opts.env || process.env;
  const fsOps = opts.fs || fs;
  const allowBatch = Boolean(opts.allowBatch);
  const pathVal = getPathValue(env, platform);
  if (!pathVal) return null;

  const excludedDirs = collectExcludedCheckoutDirs(opts, fsOps, isWin);
  const skipWindowsMounts = isWslLookup(opts, platform, env);
  const sep = isWin ? ';' : ':';
  const pathMod = isWin ? path.win32 : path.posix;
  // Automatic probes on Windows only accept native `.exe`/`.com` executables unless `allowBatch: true`
  const exts = isWin
    ? allowBatch
      ? ['.exe', '.com', '.cmd', '.bat']
      : ['.exe', '.com']
    : [''];
  const lowerBin = binName.toLowerCase();
  const hasKnownWinExt = isWin && ['.exe', '.com', '.cmd', '.bat'].some((ext) => lowerBin.endsWith(ext));

  for (const rawDir of pathVal.split(sep)) {
    let dir = rawDir.trim();
    if (!dir) continue;
    if (isWin && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
    }
    if (!dir || dir === '.' || UNSAFE_CTRL_RE.test(dir)) continue;
    if (isWin && !/^[A-Za-z]:[\\/]/.test(dir)) continue;
    if (!isWin && !dir.startsWith('/')) continue;
    // WSL: never resolve a binary from an inherited Windows `/mnt/<drive>` PATH entry
    if (skipWindowsMounts && isWslInteropDir(dir, { isWsl: true })) continue;

    // Never probe PATH directories residing inside the active working directory or git checkout
    if (isPathInsideExcludedCheckout(dir, excludedDirs, fsOps, isWin)) {
      continue;
    }

    const candidates = hasKnownWinExt
      ? allowBatch || lowerBin.endsWith('.exe') || lowerBin.endsWith('.com')
        ? [binName]
        : []
      : exts.map((ext) => `${binName}${ext}`);

    for (const candidate of candidates) {
      const full = pathMod.join(dir, candidate);
      try {
        const st = fsOps.statSync(full);
        if (!st || !st.isFile()) continue;
        if (!isRunnableCandidate(full, st, fsOps, isWin)) continue;
        // Reject symlinks/junctions whose canonical target resolves inside the checkout
        if (isPathInsideExcludedCheckout(full, excludedDirs, fsOps, isWin)) continue;
        const realTarget = tryRealpath(full, fsOps);
        if (realTarget) {
          const realSt = fsOps.statSync(realTarget);
          if (!realSt || !realSt.isFile()) continue;
          if (!isRunnableCandidate(realTarget, realSt, fsOps, isWin)) continue;
          if (isWin && !allowBatch) {
            const lowerReal = realTarget.toLowerCase();
            if (!lowerReal.endsWith('.exe') && !lowerReal.endsWith('.com')) continue;
          }
        }
        return pathMod.resolve(full);
      } catch { /* candidate binary absent or not executable; try next */ }
    }
  }
  return null;
}

const MAX_MUX_STDOUT_BYTES = 128 * 1024;

/**
 * Remove the first line of a capture that can start in the middle of a logical line, so the
 * value half of a `KEY=value` pair never survives without the key that marks it as a secret.
 * A capture with no newline is one incomplete line and becomes empty.
 *
 * @param {string} text
 * @returns {string}
 */
function dropLeadingLogicalLine(text) {
  const str = String(text ?? '');
  const firstNl = str.indexOf('\n');
  return firstNl === -1 ? '' : str.slice(firstNl + 1);
}

/**
 * Redact a bounded pane capture whose first logical line can be cut, and leave that line out.
 *
 * Two redactions are compared: of the full capture, and of the capture without its first
 * line. Normally the second is a suffix of the first and is the result. When they differ, the
 * first line changed how later lines are redacted (a PEM header there marks the body as a
 * secret): only the text that BOTH redactions end with is kept, from a line start. So the
 * result never has the first line, and never has text that the full-context redaction removed.
 *
 * @param {string} text
 * @param {(input: string) => string} redact
 * @returns {string}
 */
export function redactThenDropLeadingLine(text, redact) {
  const normalized = String(text ?? '').replace(/\r\n?/g, '\n');
  const firstNl = normalized.indexOf('\n');
  if (firstNl === -1) return '';
  const withHead = redact(normalized);
  const withoutHead = redact(normalized.slice(firstNl + 1));
  if (withHead.endsWith(withoutHead)) return withoutHead;
  let common = 0;
  const max = Math.min(withHead.length, withoutHead.length);
  while (common < max && withHead[withHead.length - 1 - common] === withoutHead[withoutHead.length - 1 - common]) {
    common += 1;
  }
  const suffix = withoutHead.slice(withoutHead.length - common);
  const lineStart = suffix.indexOf('\n');
  return lineStart === -1 ? '' : suffix.slice(lineStart + 1);
}

/**
 * Build the failure for a multiplexer command whose stdout went over the capture limit.
 * The partial stdout is dropped: cut JSON or a cut pane list must never parse as "no panes".
 *
 * @param {any} raw
 */
function muxOutputOverflowResult(raw) {
  return {
    ok: false,
    code: typeof raw?.code === 'number' ? raw.code : -1,
    stdout: '',
    stderr: typeof raw?.stderr === 'string' ? raw.stderr : '',
    timedOut: false,
    aborted: false,
    truncated: true,
    error: `multiplexer output exceeded the ${MAX_MUX_STDOUT_BYTES / 1024} KiB capture limit`,
  };
}

/**
 * Execute a multiplexer CLI command strictly with `shell: false` and bounded timeout.
 * Returns `truncated: true` with an explicit error when stdout goes over 128 KiB.
 *
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {{
 *   timeoutMs?: number,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   signal?: AbortSignal | null,
 *   platform?: string,
 *   fs?: any,
 *   excludeCwd?: string | null,
 *   processCwd?: string,
 *   runner?: (cmd: string, args: readonly string[], runOpts: Record<string, any>) => any,
 * }} [opts]
 * @returns {Promise<{ ok: boolean, code: number, stdout: string, stderr: string, timedOut: boolean, aborted: boolean, truncated?: boolean, error: string | null }>}
 */
export async function runMuxCommand(cmd, args = [], opts = {}) {
  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_MUX_TIMEOUT_MS;
  const cwd = opts.cwd || undefined;
  // The probe itself gets a checkout-filtered PATH (not only the mux executable lookup)
  const env = buildSafeMuxEnv(opts);
  const signal = opts.signal || null;

  if (signal?.aborted) {
    return {
      ok: false,
      code: -1,
      stdout: '',
      stderr: '',
      timedOut: false,
      aborted: true,
      error: 'aborted',
    };
  }

  if (typeof opts.runner === 'function') {
    try {
      const raw = await opts.runner(cmd, [...args], {
        timeoutMs,
        cwd,
        env,
        signal,
        shell: false,
      });
      if (raw?.truncated) {
        return muxOutputOverflowResult(raw);
      }
      const ok = Boolean(raw?.ok ?? (raw?.code === 0 && !raw?.error && !raw?.timedOut && !raw?.aborted));
      return {
        ok,
        code: typeof raw?.code === 'number' ? raw.code : ok ? 0 : 1,
        stdout: typeof raw?.stdout === 'string' ? raw.stdout : '',
        stderr: typeof raw?.stderr === 'string' ? raw.stderr : '',
        timedOut: Boolean(raw?.timedOut),
        aborted: Boolean(raw?.aborted),
        error: typeof raw?.error === 'string' && raw.error ? raw.error : ok ? null : (raw?.stderr || 'command failed'),
      };
    } catch (err) {
      return {
        ok: false,
        code: -1,
        stdout: '',
        stderr: '',
        timedOut: false,
        aborted: Boolean(signal?.aborted),
        error: err?.message || String(err),
      };
    }
  }

  const res = await captureSubprocess(cmd, args, {
    timeoutMs,
    cwd,
    env,
    signal,
    platform: opts.platform,
    maxStdoutBytes: MAX_MUX_STDOUT_BYTES,
    maxStderrBytes: 16 * 1024,
  });
  if (res.truncated) {
    return muxOutputOverflowResult(res);
  }
  return {
    ok: res.ok,
    code: res.code,
    stdout: res.stdout,
    stderr: res.stderr,
    timedOut: res.timedOut,
    aborted: res.aborted,
    error: res.error,
  };
}

/**
 * Execute a multiplexer capture command retaining a bounded rolling TAIL of stdout
 * (so long-lived terminal scrollback never truncates away the latest output).
 * Sets `truncatedHead: true` whenever earlier bytes were dropped so `redactSensitiveOutput`
 * can fail closed on partial secret blocks at the truncation boundary.
 *
 * @param {string} cmd
 * @param {readonly string[]} args
 * @param {{
 *   timeoutMs?: number,
 *   cwd?: string | null,
 *   env?: Record<string, string | undefined>,
 *   signal?: AbortSignal | null,
 *   platform?: string,
 *   fs?: any,
 *   excludeCwd?: string | null,
 *   processCwd?: string,
 *   maxTailBytes?: number,
 *   spawn?: typeof spawn,
 *   runner?: (cmd: string, args: readonly string[], runOpts: Record<string, any>) => any,
 * }} [opts]
 * @returns {Promise<{ ok: boolean, code: number, stdout: string, stderr: string, truncatedHead: boolean, timedOut: boolean, aborted: boolean, error: string | null }>}
 * @feature subprocess
 * @boundary Spawns a terminal multiplexer capture command and retains a bounded tail of its stdout.
 */
export function runMuxCommandTail(cmd, args = [], opts = {}) {
  const maxTailBytes =
    Number.isFinite(opts.maxTailBytes) && opts.maxTailBytes > 0
      ? Math.trunc(opts.maxTailBytes)
      : DEFAULT_TAIL_CAPTURE_BYTES;

  if (typeof opts.runner === 'function') {
    return runMuxCommand(cmd, args, opts).then((res) => {
      const buf = Buffer.from(res.stdout || '', 'utf8');
      if (buf.length <= maxTailBytes) {
        return { ...res, truncatedHead: false };
      }
      const tail = buf.subarray(buf.length - maxTailBytes).toString('utf8');
      return { ...res, stdout: dropLeadingLogicalLine(tail), truncatedHead: true };
    });
  }

  const abortSignal = opts.signal || null;
  if (abortSignal?.aborted) {
    return Promise.resolve({
      ok: false,
      code: -1,
      stdout: '',
      stderr: '',
      truncatedHead: false,
      timedOut: false,
      aborted: true,
      error: 'aborted',
    });
  }

  const timeoutMs =
    Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? Math.trunc(opts.timeoutMs)
      : DEFAULT_MUX_TIMEOUT_MS;
  const spawnFn = typeof opts.spawn === 'function' ? opts.spawn : spawn;
  const isRealSpawn = spawnFn === spawn;
  const isWin = (opts.platform || process.platform) === 'win32';
  const maxStderrBytes = 16 * 1024;

  return new Promise((resolve) => {
    /** @type {any[]} */
    const tailChunks = [];
    let tailBytes = 0;
    let truncatedHead = false;
    /** @type {any[]} */
    const errChunks = [];
    let errLen = 0;
    let settled = false;
    let terminated = false;
    let child = null;
    let timer = null;

    const cleanup = () => {
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
      if (abortSignal) {
        try {
          abortSignal.removeEventListener?.('abort', onAbort);
        } catch { /* best-effort listener cleanup */ }
      }
    };

    const finish = (code, exitSignal = null, timedOut = false, error = null, aborted = false) => {
      if (settled) return;
      settled = true;
      cleanup();
      let outBuf = Buffer.concat(tailChunks);
      if (outBuf.length > maxTailBytes) {
        outBuf = outBuf.subarray(outBuf.length - maxTailBytes);
        truncatedHead = true;
      }
      let stdout = outBuf.toString('utf8');
      if (truncatedHead) {
        // Drop potentially partial leading line at the head-truncation boundary so split secrets cannot survive
        stdout = dropLeadingLogicalLine(stdout);
      }
      const stderr = Buffer.concat(errChunks).toString('utf8');
      const normSignal = typeof exitSignal === 'string' && exitSignal.trim() ? exitSignal.trim() : null;
      const ok = code === 0 && !normSignal && !timedOut && !aborted && !error;
      resolve({
        ok,
        code,
        stdout,
        stderr,
        truncatedHead,
        timedOut,
        aborted,
        error,
      });
    };

    const terminateOnce = () => {
      if (terminated || !child) return;
      terminated = true;
      terminateChildProcess(child, { isWin, isRealSpawn });
    };

    const onAbort = () => {
      terminateOnce();
      finish(-1, null, false, 'aborted', true);
    };

    if (abortSignal) {
      abortSignal.addEventListener?.('abort', onAbort, { once: true });
    }

    timer = setTimeout(() => {
      terminateOnce();
      finish(-1, null, true, 'timeout', false);
    }, timeoutMs);

    try {
      child = spawnFn(cmd, args, {
        windowsHide: true,
        shell: false,
        detached: !isWin,
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: opts.cwd || undefined,
        env: buildSafeMuxEnv(opts),
      });
      if (!child) {
        finish(-1, null, false, 'spawn failed', false);
        return;
      }
      child.on?.('error', (err) => {
        finish(-1, null, false, err?.message || 'spawn error', Boolean(abortSignal?.aborted));
      });
      child.stdout?.on?.('error', () => {});
      child.stderr?.on?.('error', () => {});

      child.stdout?.on?.('data', (d) => {
        if (settled || !d) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
        if (buf.length === 0) return;
        tailChunks.push(buf);
        tailBytes += buf.length;
        // Trim oldest chunks while keeping at least `maxTailBytes` of latest output
        while (tailBytes > maxTailBytes * 2 && tailChunks.length > 1) {
          const oldest = tailChunks[0];
          if (tailBytes - oldest.length < maxTailBytes) break;
          tailChunks.shift();
          tailBytes -= oldest.length;
          truncatedHead = true;
        }
        if (tailBytes > maxTailBytes && tailChunks.length === 1) {
          const single = tailChunks[0];
          tailChunks[0] = single.subarray(single.length - maxTailBytes);
          tailBytes = tailChunks[0].length;
          truncatedHead = true;
        }
      });

      child.stderr?.on?.('data', (d) => {
        if (settled || !d) return;
        const buf = Buffer.isBuffer(d) ? d : Buffer.from(String(d));
        const budget = maxStderrBytes - errLen;
        if (budget <= 0) return;
        const slice = buf.length > budget ? buf.subarray(0, budget) : buf;
        errChunks.push(slice);
        errLen += slice.length;
      });

      child.on?.('close', (code, exitSignal) => {
        if (abortSignal?.aborted) {
          finish(-1, exitSignal || null, false, 'aborted', true);
          return;
        }
        const outcome = normalizeExitOutcome(code, exitSignal);
        const error = outcome.signal
          ? `terminated by signal ${outcome.signal}`
          : code === null || code === undefined
            ? 'process exited without status code'
            : null;
        finish(outcome.code, outcome.signal, false, error, false);
      });
    } catch (err) {
      finish(-1, null, false, err?.message || String(err), Boolean(abortSignal?.aborted));
    }
  });
}

/**
 * Parse a JSON payload safely, returning `null` on failure.
 *
 * @param {string} raw
 * @returns {any}
 */
export function safeJsonParse(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    return null;
  }
}

/**
 * Detect active `tmux` session (`$TMUX` + `tmux` on PATH outside checkout).
 *
 * @param {Record<string, any>} [opts]
 */
function detectTmux(opts = {}) {
  const env = opts.env || process.env;
  const tmuxEnv = typeof env?.TMUX === 'string' ? env.TMUX.trim() : '';
  const binary = resolveMuxBinary('tmux', opts);
  const active = Boolean(tmuxEnv && binary);
  const paneId = typeof env?.TMUX_PANE === 'string' && env.TMUX_PANE.trim() ? env.TMUX_PANE.trim() : null;
  // Standard $TMUX format: "<socket_path>,<server_pid>,<session_id>"
  const parts = tmuxEnv ? tmuxEnv.split(',') : [];
  const session = parts.length >= 3 && parts[2].trim() ? parts[2].trim() : null;
  return {
    backend: /** @type {'tmux'} */ ('tmux'),
    active,
    inSessionEnv: Boolean(tmuxEnv),
    binary,
    session,
    paneId,
    supportsSplitHandoff: true,
    supportsLivePanes: true,
  };
}

/**
 * Detect active `herdr` multiplexer via env markers + `herdr pane current` / `herdr status`.
 *
 * @param {Record<string, any>} [opts]
 */
async function detectHerdr(opts = {}) {
  const env = opts.env || process.env;
  const envPane =
    (typeof env?.HERDR_PANE_ID === 'string' && env.HERDR_PANE_ID.trim()) ||
    (typeof env?.HERDR_PANE === 'string' && env.HERDR_PANE.trim()) ||
    (typeof env?.HERDR_AGENT_ID === 'string' && env.HERDR_AGENT_ID.trim()) ||
    null;
  const envSession =
    (typeof env?.HERDR_SESSION === 'string' && env.HERDR_SESSION.trim()) ||
    (typeof env?.HERDR_WORKSPACE_ID === 'string' && env.HERDR_WORKSPACE_ID.trim()) ||
    (typeof env?.HERDR_SOCKET === 'string' && env.HERDR_SOCKET.trim()) ||
    null;
  const inSessionEnv = Boolean(env?.HERDR_ENV === '1' || envPane || envSession || env?.HERDR_TAB_ID);
  const binary = resolveMuxBinary('herdr', opts);

  if (!binary) {
    return {
      backend: /** @type {'herdr'} */ ('herdr'),
      active: false,
      inSessionEnv,
      binary: null,
      session: envSession,
      paneId: envPane,
      supportsSplitHandoff: true,
      supportsLivePanes: true,
    };
  }

  let active = false;
  let paneId = envPane;
  let session = envSession;

  const currentRes = await runMuxCommand(binary, ['pane', 'current'], {
    timeoutMs: opts.timeoutMs ?? 1500,
    env,
    fs: opts.fs,
    excludeCwd: opts.cwd,
    processCwd: opts.processCwd,
    signal: opts.signal,
    platform: opts.platform,
    runner: opts.runner,
  });
  if (currentRes.ok) {
    const trimmed = currentRes.stdout.trim();
    const parsed = safeJsonParse(trimmed);
    if (parsed && typeof parsed === 'object') {
      const innerPane = parsed.result?.pane || parsed.pane || parsed.result || parsed;
      if (parsed.ok !== false) {
        active = true;
        const candidatePane = innerPane?.pane_id ?? innerPane?.paneId ?? (parsed.result ? null : parsed.id);
        if (candidatePane !== undefined && candidatePane !== null && String(candidatePane).trim()) {
          paneId = String(candidatePane).trim();
        }
        const candidateSession =
          innerPane?.workspace_id ?? innerPane?.session ?? innerPane?.session_name ?? parsed.session;
        if (typeof candidateSession === 'string' && candidateSession.trim()) {
          session = candidateSession.trim();
        }
      }
    } else if (trimmed) {
      active = true;
      if (!paneId) {
        const firstTok = trimmed.split(/\s+/)[0];
        if (firstTok && !firstTok.startsWith('-')) paneId = firstTok;
      }
    } else if (inSessionEnv) {
      active = true;
    }
  }

  if (!active && !opts.signal?.aborted) {
    const statusRes = await runMuxCommand(binary, ['status'], {
      timeoutMs: opts.timeoutMs ?? 1500,
      env,
      fs: opts.fs,
      excludeCwd: opts.cwd,
      processCwd: opts.processCwd,
      signal: opts.signal,
      platform: opts.platform,
      runner: opts.runner,
    });
    if (statusRes.ok) {
      const trimmed = statusRes.stdout.trim();
      const parsed = safeJsonParse(trimmed);
      if (parsed && typeof parsed === 'object') {
        const inner = parsed.result || parsed;
        const running = inner.running ?? inner.active ?? parsed.ok ?? true;
        if (running !== false) {
          active = true;
          session = String(inner.session ?? inner.name ?? session ?? '').trim() || session;
          paneId = String(inner.pane_id ?? inner.paneId ?? paneId ?? '').trim() || paneId;
        }
      } else if (trimmed && !/\b(?:not running|stopped|inactive|offline)\b/i.test(trimmed)) {
        active = true;
      } else if (inSessionEnv) {
        active = true;
      }
    }
  }

  return {
    backend: /** @type {'herdr'} */ ('herdr'),
    active,
    inSessionEnv,
    binary,
    session,
    paneId,
    supportsSplitHandoff: true,
    supportsLivePanes: true,
  };
}

/**
 * Detect active `rex` multiplexer via env markers + `rex --autostart=false ls --json`.
 * Never starts a missing local rex-server during detection (`--autostart=false`).
 *
 * @param {Record<string, any>} [opts]
 */
async function detectRex(opts = {}) {
  const env = opts.env || process.env;
  const envSession =
    (typeof env?.REX_SESSION === 'string' && env.REX_SESSION.trim()) ||
    (typeof env?.REX_SERVER === 'string' && env.REX_SERVER.trim()) ||
    (typeof env?.REX_SOCKET === 'string' && env.REX_SOCKET.trim()) ||
    null;
  const envPane =
    (typeof env?.REX_BLOCK === 'string' && env.REX_BLOCK.trim()) ||
    (typeof env?.REX_PANE === 'string' && env.REX_PANE.trim()) ||
    (typeof env?.REX_PANE_ID === 'string' && env.REX_PANE_ID.trim()) ||
    null;
  const inSessionEnv = Boolean(envSession || envPane);
  const binary = resolveMuxBinary('rex', opts);

  if (!binary) {
    return {
      backend: /** @type {'rex'} */ ('rex'),
      active: false,
      inSessionEnv,
      binary: null,
      session: envSession,
      paneId: envPane,
      supportsSplitHandoff: true,
      supportsLivePanes: true,
    };
  }

  let active = false;
  let session = envSession;
  let paneId = envPane;

  // Always pass `--autostart=false` so read-only detection never spawns a background rex-server
  const lsRes = await runMuxCommand(binary, ['--autostart=false', 'ls', '--json'], {
    timeoutMs: opts.timeoutMs ?? 1500,
    env,
    fs: opts.fs,
    excludeCwd: opts.cwd,
    processCwd: opts.processCwd,
    signal: opts.signal,
    platform: opts.platform,
    runner: opts.runner,
  });

  if (lsRes.ok) {
    const parsed = safeJsonParse(lsRes.stdout);
    const items = Array.isArray(parsed)
      ? parsed
      : Array.isArray(parsed?.sessions)
        ? parsed.sessions
        : Array.isArray(parsed?.blocks)
          ? parsed.blocks
          : Array.isArray(parsed?.panes)
            ? parsed.panes
            : Array.isArray(parsed?.items)
              ? parsed.items
              : null;
    if (inSessionEnv) {
      active = true;
    } else if (items && items.length > 0) {
      active = true;
    } else if (parsed && typeof parsed === 'object' && (parsed.running === true || parsed.server)) {
      active = true;
    }
    if (items && items.length > 0) {
      const focused = items.find((it) => it && (it.active || it.focused)) || items[0];
      if (!session && focused) {
        const candidateSess = focused.label ?? focused.name ?? focused.session ?? focused.session_name ?? focused.id ?? focused.session_id;
        if (typeof candidateSess === 'string' && candidateSess.trim()) {
          session = candidateSess.trim();
        }
      }
      if (!paneId && focused) {
        const candidateBlock = focused.block_id ?? focused.blockId ?? focused.pane_id ?? focused.paneId;
        if (candidateBlock !== undefined && candidateBlock !== null && String(candidateBlock).trim()) {
          paneId = String(candidateBlock).trim();
        }
      }
    }
  }

  return {
    backend: /** @type {'rex'} */ ('rex'),
    active,
    inSessionEnv,
    binary,
    session,
    paneId,
    supportsSplitHandoff: true,
    supportsLivePanes: true,
  };
}

/**
 * Detect optional fallback Windows Terminal (`$WT_SESSION` + `wt` on PATH outside checkout).
 *
 * @param {Record<string, any>} [opts]
 */
function detectWindowsTerminal(opts = {}) {
  const env = opts.env || process.env;
  const wtSession = typeof env?.WT_SESSION === 'string' ? env.WT_SESSION.trim() : '';
  const binary = wtSession ? resolveMuxBinary('wt', opts) : null;
  return {
    backend: /** @type {'wt'} */ ('wt'),
    active: Boolean(wtSession && binary),
    inSessionEnv: Boolean(wtSession),
    binary,
    session: wtSession || null,
    paneId: null,
    supportsSplitHandoff: false,
    supportsLivePanes: false,
  };
}

/**
 * Decide if Ask Agent opens a side-by-side split. A split needs evidence that the multiplexer
 * contains this `hm` (`inSessionEnv`); a server-only detection is for discovery and `hm ps`.
 * A cmd-batch agent needs the verbatim quoting that only the full-screen handoff does.
 *
 * @param {any} mux
 * @param {any} [agent]
 * @returns {boolean}
 */
export function shouldUseSplitHandoff(mux, agent = null) {
  if (!mux?.active || !mux.inSessionEnv || !mux.supportsSplitHandoff) return false;
  return !(agent?.useCmdBatch || agent?.resolution === 'cmd-batch');
}

/**
 * Detect the active terminal multiplexer for the current environment.
 * Precedence:
 *   1. Explicit inner-session mux env vars (`herdr` -> `rex` -> `tmux`)
 *   2. Active probed mux server (`herdr` -> `rex`)
 *   3. Optional fallback Windows Terminal (`wt` when `$WT_SESSION` is set and `includeFallback !== false`)
 *
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 *   fs?: any,
 *   cwd?: string,
 *   processCwd?: string,
 *   signal?: AbortSignal | null,
 *   timeoutMs?: number,
 *   runner?: (cmd: string, args: readonly string[], runOpts: Record<string, any>) => any,
 *   resolveBinary?: (name: string, opts?: Record<string, any>) => string | null,
 *   binaries?: Record<string, string | null>,
 *   includeFallback?: boolean,
 *   preferBackend?: string | null,
 * }} [opts]
 */
export async function detectActiveMux(opts = {}) {
  const includeFallback = opts.includeFallback !== false;
  const preferBackend = typeof opts.preferBackend === 'string' ? opts.preferBackend.trim().toLowerCase() : null;

  const tmuxInfo = detectTmux(opts);
  const [herdrInfo, rexInfo] = await Promise.all([
    detectHerdr(opts),
    detectRex(opts),
  ]);
  const wtInfo = includeFallback ? detectWindowsTerminal(opts) : null;

  const all = [herdrInfo, rexInfo, tmuxInfo, ...(wtInfo ? [wtInfo] : [])];
  const detected = all.filter((item) => item.active);

  /** @type {typeof tmuxInfo | typeof herdrInfo | typeof rexInfo | typeof wtInfo | null} */
  let chosen = null;

  if (preferBackend) {
    chosen = detected.find((d) => d.backend === preferBackend) || null;
  }
  if (!chosen) {
    chosen =
      detected.find((d) => d.backend === 'herdr' && d.inSessionEnv) ||
      detected.find((d) => d.backend === 'rex' && d.inSessionEnv) ||
      detected.find((d) => d.backend === 'tmux' && d.inSessionEnv) ||
      detected.find((d) => d.backend === 'herdr') ||
      detected.find((d) => d.backend === 'rex') ||
      detected.find((d) => d.backend === 'tmux') ||
      (includeFallback ? detected.find((d) => d.backend === 'wt') || null : null);
  }

  if (!chosen) {
    return {
      active: false,
      backend: /** @type {'tmux' | 'herdr' | 'rex' | 'wt' | null} */ (null),
      inSessionEnv: false,
      binary: /** @type {string | null} */ (null),
      session: /** @type {string | null} */ (null),
      paneId: /** @type {string | null} */ (null),
      supportsSplitHandoff: false,
      supportsLivePanes: false,
      reason: 'No active multiplexer detected (checked herdr, rex, tmux' + (includeFallback ? ', wt)' : ')'),
      detected: [],
    };
  }

  return {
    active: true,
    backend: chosen.backend,
    // True only when the environment of this process carries the session markers of the chosen
    // multiplexer (evidence that the multiplexer contains `hm`), not for a server-only detection.
    inSessionEnv: Boolean(chosen.inSessionEnv),
    binary: chosen.binary,
    session: chosen.session,
    paneId: chosen.paneId,
    supportsSplitHandoff: chosen.supportsSplitHandoff,
    supportsLivePanes: chosen.supportsLivePanes,
    reason: `Detected active ${chosen.backend} session`,
    detected: detected.map((d) => ({
      backend: d.backend,
      active: d.active,
      inSessionEnv: Boolean(d.inSessionEnv),
      binary: d.binary,
      session: d.session,
      paneId: d.paneId,
      supportsSplitHandoff: d.supportsSplitHandoff,
      supportsLivePanes: d.supportsLivePanes,
    })),
  };
}
