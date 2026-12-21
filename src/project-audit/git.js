// Trusted Git binary resolution, scrubbed subprocess env/args, and output parsers for project audits.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { getWinPathExts, isExecutableFile, isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { isRemoteOrWslUncPath, parsePathEnvDirs } from '../ecosystem/shared.js';
import { findGitRepoRoot } from './shared.js';

export const GIT_MAX_STDOUT_BYTES = 512 * 1024;
export const GIT_TIMEOUT_MS = 2000;

const GIT_REPO_ENV_OVERRIDES_TO_CLEAR = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_PREFIX',
];

const GIT_CONFIG_ENV_OVERRIDES_TO_CLEAR = [
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
];

/**
 * Build a scrubbed, non-interactive environment for `git` subprocesses so `git` never prompts
 * and never inherits hook/caller repo-selection env vars. When `repoOnly` is `true` (default
 * for `--project`/CI mode), also disables system and global Git config so global excludes
 * cannot hide repository leaks.
 *
 * @param {{ repoOnly?: boolean, baseEnv?: Record<string, string | undefined> }} [opts]
 * @returns {Record<string, string | undefined>}
 */
export function buildGitEnv({ repoOnly = true, baseEnv = process.env } = {}) {
  /** @type {Record<string, string | undefined>} */
  const env = { ...(baseEnv || process.env) };
  for (const key of GIT_REPO_ENV_OVERRIDES_TO_CLEAR) {
    delete env[key];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  if (repoOnly) {
    for (const key of GIT_CONFIG_ENV_OVERRIDES_TO_CLEAR) {
      delete env[key];
    }
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = IS_WIN ? 'NUL' : '/dev/null';
  }
  return env;
}

/**
 * Build `-c safe.directory=<gitRoot>` arguments for the resolved repository root (and its
 * canonical realpath when different) so container/shared checkouts owned by another UID do
 * not fail with exit code 128 under isolated Git environments.
 *
 * @param {string} gitRoot
 * @returns {string[]}
 */
export function buildSafeDirectoryArgs(gitRoot) {
  if (!IS_WIN && typeof process.getuid === 'function') {
    try {
      const st = fs.lstatSync(gitRoot);
      if (typeof st.uid === 'number' && st.uid !== process.getuid()) {
        return [];
      }
    } catch {
      return [];
    }
  }
  /** @type {Set<string>} */
  const dirs = new Set();
  for (const raw of [gitRoot, realpathSafe(gitRoot)]) {
    if (typeof raw !== 'string' || !raw.trim()) continue;
    const posix = path.resolve(raw).replace(/\\/g, '/').replace(/\/+$/, '') || '/';
    dirs.add(posix);
  }
  /** @type {string[]} */
  const args = [];
  for (const dir of dirs) {
    args.push('-c', `safe.directory=${dir}`);
  }
  return args;
}

/**
 * Build argument arrays for `git ls-files` and `git check-ignore`, always including a
 * `safe.directory` allowance for `gitRoot` and isolating `core.excludesFile` only in `repoOnly` mode.
 *
 * @param {string} gitRoot
 * @param {{ repoOnly?: boolean, lsSpecs?: string[], ignoreSpecs?: string[] }} [opts]
 * @returns {{ lsArgs: string[], ignoreArgs: string[] }}
 */
export function buildGitCheckArgs(gitRoot, { repoOnly = true, lsSpecs = [], ignoreSpecs = [] } = {}) {
  const safeArgs = buildSafeDirectoryArgs(gitRoot);
  const hardenedArgs = [
    ...safeArgs,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'core.hooksPath=/dev/null',
    '--no-optional-locks',
    '-c',
    'core.quotepath=false',
  ];
  const lsArgs = [...hardenedArgs, 'ls-files', '-z', '--', ...lsSpecs];
  const ignoreArgs = [
    ...hardenedArgs,
    ...(repoOnly ? ['-c', 'core.excludesFile='] : []),
    'check-ignore',
    '--',
    ...ignoreSpecs,
  ];
  return { lsArgs, ignoreArgs };
}

/**
 * True when `dir` is a filesystem root, the user's home directory, or a parent of the home
 * directory. Such a process working directory holds the system and user tool directories.
 *
 * @param {string} dir
 * @returns {boolean}
 */
function isBroadProcessRoot(dir) {
  const resolved = path.resolve(dir);
  if (path.parse(resolved).root === resolved) return true;
  let home = '';
  try {
    home = os.homedir();
  } catch {
    // Missing HOME/USERPROFILE environment: fall back to treating non-root dirs as non-broad
  }
  if (!home) return false;
  const candidates = [resolved, realpathSafe(resolved)].filter(Boolean);
  const homes = [path.resolve(home), realpathSafe(home)].filter(Boolean);
  return candidates.some((c) => homes.some((h) => isPathInsideDir(h, c)));
}

/**
 * Resolve a trusted `git` executable outside the audited repository/working directory before spawning,
 * preventing checkout-local binary shadowing (e.g., `./git.exe` on Windows).
 *
 * @param {string} gitRoot
 * @param {string} targetDir
 * @param {string} [requestedBin]
 * @returns {string | null}
 */
export function resolveGitExecutableOutsideRepo(gitRoot, targetDir, requestedBin = 'git') {
  if (typeof requestedBin !== 'string' || !requestedBin.trim()) return null;
  const trimmed = requestedBin.trim();
  if (isRemoteOrWslUncPath(trimmed)) return null;

  // Also exclude the process working directory and its checkout: a server started in checkout A
  // that audits checkout B must not run a `git` supplied by A (e.g. `node_modules/.bin` on PATH).
  // A working directory that no longer exists makes `process.cwd()` throw: nothing to exclude then.
  let processCwd = null;
  try {
    processCwd = process.cwd();
  } catch {
    // Process cwd was deleted or is inaccessible: skip process-cwd exclusion
  }
  const processGitRoot =
    !processCwd || isRemoteOrWslUncPath(processCwd) ? null : findGitRepoRoot(processCwd).gitRoot;
  // A server started in `/`, `$HOME`, or a parent of `$HOME` is not "inside a checkout": excluding
  // that directory would reject every `git` on PATH (`/usr/bin/git`, `~/.local/bin/git`). The
  // audited repository and target directory stay excluded whatever they are.
  const processRoots = [processCwd, processGitRoot].filter((r) => r && !isBroadProcessRoot(r));
  const blockedRoots = [];
  for (const r of [gitRoot, targetDir, ...processRoots]) {
    if (!r) continue;
    blockedRoots.push(path.resolve(r));
    const rr = realpathSafe(r);
    if (rr && normalizeFsPath(rr) !== normalizeFsPath(r)) blockedRoots.push(rr);
  }
  const isInsideBlocked = (candidate) => {
    if (blockedRoots.some((r) => isPathInsideDir(candidate, r))) return true;
    const real = realpathSafe(candidate);
    if (real && blockedRoots.some((r) => isPathInsideDir(real, r))) return true;
    return false;
  };

  // Explicit path provided (e.g. test override or absolute git path)
  if (trimmed.includes('/') || trimmed.includes('\\') || path.isAbsolute(trimmed)) {
    const abs = path.resolve(trimmed);
    if (isInsideBlocked(abs)) return null;
    return isExecutableFile(abs) ? abs : null;
  }

  const pathDirs = parsePathEnvDirs(process.env.PATH || process.env.Path || '');
  const winExts = IS_WIN ? getWinPathExts() : [''];
  const hasWinExt = IS_WIN && winExts.some((ext) => trimmed.toLowerCase().endsWith(ext));
  const exts = IS_WIN ? (hasWinExt ? [''] : [...winExts, '']) : [''];

  for (const rawDir of pathDirs) {
    if (!rawDir || rawDir === '.' || !path.isAbsolute(rawDir)) continue;
    if (isRemoteOrWslUncPath(rawDir) || isInsideBlocked(rawDir)) continue;
    for (const ext of exts) {
      const candidate = path.join(rawDir, trimmed + ext);
      if (isInsideBlocked(candidate)) continue;
      if (isExecutableFile(candidate)) return candidate;
    }
  }
  return null;
}

/**
 * Summarize why `git` fell back to the pure-JS matcher using allowlisted reason tokens only
 * (never embeds raw stderr or untrusted paths).
 *
 * @param {{ ok: boolean, res?: any, truncated?: boolean }} lsState
 * @param {{ ok: boolean, res?: any, truncated?: boolean }} ignoreState
 * @returns {string}
 */
export function describeGitFallbackReason(lsState, ignoreState) {
  const failed = [];
  if (!lsState.ok) failed.push(lsState);
  if (!ignoreState.ok) failed.push(ignoreState);
  if (failed.some((s) => s.res?.timedOut)) return 'git timed out';
  if (failed.some((s) => s.truncated)) return 'git output exceeded size limit';
  const exited = failed.find((s) => typeof s.res?.code === 'number' && Number.isInteger(s.res.code) && s.res.code !== 0);
  if (exited) return `git exited with code ${exited.res.code}`;
  if (failed.some((s) => s.res?.error)) return 'git failed to spawn';
  return 'git command failed';
}

/**
 * Parse NUL-separated `git ls-files -z` stdout verbatim (never trims leading spaces or rewrites POSIX backslashes).
 *
 * @param {string} stdout
 * @returns {Set<string>}
 */
export function parseGitNullOutput(stdout) {
  const set = new Set();
  if (typeof stdout !== 'string' || !stdout) return set;
  for (const part of stdout.split('\0')) {
    if (!part) continue;
    const clean = part.replace(/\/+$/, '');
    if (clean) set.add(clean);
  }
  return set;
}

/**
 * Parse newline-separated `git check-ignore` stdout verbatim (preserves leading spaces; strips trailing `\r` and `/`).
 *
 * @param {string} stdout
 * @returns {Set<string>}
 */
export function parseGitLineOutput(stdout) {
  const set = new Set();
  if (typeof stdout !== 'string' || !stdout) return set;
  for (const rawLine of stdout.split('\n')) {
    const clean = rawLine.replace(/\r$/, '').replace(/\/+$/, '');
    if (clean) set.add(clean);
  }
  return set;
}
