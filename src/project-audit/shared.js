// Shared constants, path helpers, Git root discovery, and bounded repo file I/O for project audits.

import crypto from 'node:crypto';
import os from 'node:os';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  resolveLocalPathSafe,
} from '../ecosystem/shared.js';

export const MAX_PROJECT_FILE_BYTES = 512 * 1024;
export const MAX_GIT_WALK_HOPS = 20;
export const CLAUDE_MD_MAX_BYTES = 4 * 1024 * 1024;

export const SEVERITY_RANK = Object.freeze({ error: 0, warn: 1, info: 2 });
export const PROJECT_KIND_RANK = Object.freeze({
  'config-syntax': 0,
  'config-secret': 1,
  'project-manifest-invalid': 2,
  'mcp-broken': 3,
  'project-harness-missing': 4,
  'project-harness-version': 5,
  'project-mcp-missing': 6,
  'project-instruction-missing': 7,
  'gitignore-leak': 8,
  'mcp-windows': 9,
  'instruction-hygiene': 10,
  'instruction-shadowing': 11,
  'instruction-size': 12,
  'skill-broken-reference': 12,
  'skill-budget': 12,
  'skill-eager-load': 12,
  'host-check-skipped': 13,
});

export const PLACEHOLDER_VALUE_RE =
  /^(?:""|''|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^>]+>|(?:your|my|example|sample|dummy|test|fake|placeholder|changeme|replace[-_]?me|todo|redacted|none|null|xxx+)[A-Za-z0-9_.-]*)$/i;

/**
 * Deterministic short hash for untrusted strings used inside diagnostic keys (prevents secret leaks in keys).
 *
 * @param {string} raw
 * @returns {string}
 */
export function hashKeyToken(raw) {
  return crypto.createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * Convert an absolute file path to a POSIX relative path under `baseDir` (or basename fallback).
 *
 * @param {string} absPath
 * @param {string} baseDir
 * @returns {string}
 */
export function toPosixRelPath(absPath, baseDir) {
  if (!absPath || !baseDir) return String(absPath || '');
  const rel = path.relative(path.resolve(baseDir), path.resolve(absPath));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return path.basename(absPath);
  }
  return rel.split(path.sep).join('/');
}

/**
 * Find the enclosing Git repository root (supports both `.git` directories and worktree `.git` files).
 * Strictly read-only; never mutates the repo or traverses remote UNC paths.
 *
 * @param {string} startDir
 * @returns {{ isGitRepo: boolean, gitRoot: string | null }}
 */
export function findGitRepoRoot(startDir) {
  if (typeof startDir !== 'string' || !startDir.trim()) {
    return { isGitRepo: false, gitRoot: null };
  }
  const absStart = path.resolve(startDir);
  const normStart = normalizeFsPath(absStart);
  const normTmp = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmp = realpathSafe(os.tmpdir());
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;
  const normHome = normalizeFsPath(path.resolve(os.homedir()));

  let cur = absStart;
  for (let hop = 0; hop <= MAX_GIT_WALK_HOPS; hop++) {
    if (isRemoteOrWslUncPath(cur)) {
      return { isGitRepo: false, gitRoot: null };
    }
    const normCur = normalizeFsPath(cur);
    if (hop > 0) {
      // Never walk across OS temp root or adopt the user's home directory as an enclosing project Git repo
      if (normCur === normTmp || (normRealTmp && normCur === normRealTmp) || (normCur === normHome && normStart !== normHome)) {
        return { isGitRepo: false, gitRoot: null };
      }
    }
    const gitStat = lstatSafe(path.join(cur, '.git'));
    if (gitStat && (gitStat.isDirectory() || gitStat.isFile())) {
      return { isGitRepo: true, gitRoot: cur };
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return { isGitRepo: false, gitRoot: null };
}

/**
 * Safely read a repo-contained regular file via single-FD identity-bound bounded I/O (`readFileBoundedSingleFd`).
 * Distinguishes `absent` (file does not exist) from `unreadable` (permission/I/O error) and `oversized`.
 *
 * @param {string} absPath
 * @param {string[]} allowedRoots
 * @param {number} [maxBytes]
 * @returns {{
 *   status: 'ok' | 'oversized' | 'absent' | 'unreadable' | 'escape',
 *   text: string,
 *   sizeBytes: number,
 *   hasNul: boolean,
 *   realPath: string | null,
 * }}
 */
export function readRepoFileSafe(absPath, allowedRoots, maxBytes = MAX_PROJECT_FILE_BYTES) {
  const mk = (status, extra = {}) => ({
    status: /** @type {'ok' | 'oversized' | 'absent' | 'unreadable' | 'escape'} */ (status),
    text: '',
    sizeBytes: 0,
    hasNul: false,
    realPath: null,
    ...extra,
  });
  if (typeof absPath !== 'string' || !absPath.trim()) return mk('absent');
  if (isRemoteOrWslUncPath(absPath) || isProtectedAuthFile(absPath)) return mk('escape');
  const resolved = resolveLocalPathSafe(absPath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.path) {
    if (resolved.reason === 'not-found' || (resolved.reason === 'broken-symlink' && lstatSafe(absPath) === null)) {
      return mk('absent');
    }
    if (resolved.reason === 'remote-unc' || resolved.reason === 'protected-auth') return mk('escape');
    return mk('unreadable');
  }
  if (!resolved.isFile) return mk('absent');
  if (!allowedRoots.some((r) => isPathInsideDir(resolved.path, r))) return mk('escape');

  const fdRead = readFileBoundedSingleFd(
    resolved.path,
    maxBytes,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!fdRead.ok) {
    if (fdRead.error === 'ENOENT') return mk('absent');
    return mk('unreadable', { realPath: resolved.path });
  }
  if (fdRead.truncated) {
    return mk('oversized', { sizeBytes: fdRead.sizeBytes, realPath: resolved.path });
  }
  return {
    status: 'ok',
    text: fdRead.text,
    sizeBytes: fdRead.sizeBytes,
    hasNul: fdRead.text.includes('\0'),
    realPath: resolved.path,
  };
}

/**
 * Compute repo containment roots for a project audit target directory.
 *
 * @param {string} absCwd
 * @param {string | null} [gitRoot]
 * @param {string} [realCwd]
 * @returns {string[]}
 */
export function projectAuditRoots(absCwd, gitRoot = findGitRepoRoot(absCwd).gitRoot, realCwd = realpathSafe(absCwd) || absCwd) {
  const absContainmentRoot = gitRoot ? path.resolve(gitRoot) : absCwd;
  const realContainmentRoot = realpathSafe(absContainmentRoot) || absContainmentRoot;
  return [
    absContainmentRoot,
    ...(normalizeFsPath(realContainmentRoot) !== normalizeFsPath(absContainmentRoot) ? [realContainmentRoot] : []),
    ...(normalizeFsPath(absCwd) !== normalizeFsPath(absContainmentRoot) ? [absCwd] : []),
    ...(normalizeFsPath(realCwd) !== normalizeFsPath(absCwd) ? [realCwd] : []),
  ];
}
