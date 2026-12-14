// Pure-JS `.gitignore` parser, linear non-backtracking glob matcher, and repo-contained rule loader.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { MAX_PROJECT_FILE_BYTES } from './shared.js';

const MAX_FALLBACK_GITIGNORE_RULES = 2000;
const MAX_FALLBACK_PATTERN_LEN = 256;

/**
 * Non-backtracking iterative glob matcher supporting single-segment `*`, `?`,
 * recursive double-star path prefixes, and double-star wildcards. Guaranteed O(|pattern| * |str|).
 *
 * @param {string} pattern
 * @param {string} text
 * @returns {boolean}
 */
function matchGitignoreGlobLinear(pattern, text) {
  if (!pattern || pattern.length > MAX_FALLBACK_PATTERN_LEN) return false;
  const pLen = pattern.length;
  const tLen = text.length;
  // dp[j] = whether pattern[0..i] matches text[0..j]
  let dp = new Uint8Array(tLen + 1);
  dp[0] = 1;

  let i = 0;
  while (i < pLen) {
    const next = new Uint8Array(tLen + 1);
    const ch = pattern[i];

    if (ch === '*' && pattern[i + 1] === '*') {
      const hasSlash = pattern[i + 2] === '/';
      if (hasSlash) {
        // `**/` matches empty string OR any prefix ending at `/`
        for (let j = 0; j <= tLen; j++) {
          if (!dp[j]) continue;
          next[j] = 1;
          for (let k = j; k < tLen; k++) {
            if (text[k] === '/') next[k + 1] = 1;
          }
        }
        i += 3;
      } else {
        // `**` matches zero or more of any char
        let seen = 0;
        for (let j = 0; j <= tLen; j++) {
          if (dp[j]) seen = 1;
          if (seen) next[j] = 1;
        }
        i += 2;
      }
      dp = next;
      continue;
    }

    if (ch === '*') {
      // `*` matches zero or more non-`/` chars
      let active = 0;
      for (let j = 0; j <= tLen; j++) {
        if (dp[j]) active = 1;
        if (active) next[j] = 1;
        if (j < tLen && text[j] === '/') active = 0;
      }
      i += 1;
      dp = next;
      continue;
    }

    if (ch === '?') {
      for (let j = 0; j < tLen; j++) {
        if (dp[j] && text[j] !== '/') next[j + 1] = 1;
      }
      i += 1;
      dp = next;
      continue;
    }

    for (let j = 0; j < tLen; j++) {
      if (dp[j] && text[j] === ch) next[j + 1] = 1;
    }
    i += 1;
    dp = next;
  }

  return dp[tLen] === 1;
}

/**
 * Parse `.gitignore` content into ordered match rules for pure-JS fallback when `git` is unavailable.
 *
 * @param {string} text
 * @param {string} [baseDir] POSIX relative directory of this `.gitignore` inside the git root (`''` for root)
 * @returns {Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir: string }>}
 */
export function parseGitignoreRules(text, baseDir = '') {
  if (typeof text !== 'string' || !text) return [];
  const cleanBase = String(baseDir || '').replace(/\\/g, '/').replace(/^\/+|\/+$/g, '');
  /** @type {Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir: string }>} */
  const rules = [];
  for (const rawLine of text.split(/\r?\n/)) {
    if (rules.length >= MAX_FALLBACK_GITIGNORE_RULES) break;
    let line = rawLine.replace(/[ \t]+$/, '');
    if (!line || line.startsWith('#')) continue;
    let negated = false;
    if (line.startsWith('!')) {
      negated = true;
      line = line.slice(1);
    }
    if (!line) continue;
    let dirOnly = false;
    if (line.endsWith('/')) {
      dirOnly = true;
      line = line.replace(/\/+$/, '');
    }
    if (!line) continue;
    const leadingSlash = line.startsWith('/');
    if (leadingSlash) {
      line = line.slice(1);
    }
    if (!line || line.length > MAX_FALLBACK_PATTERN_LEN) continue;
    const anchored = leadingSlash || line.includes('/');
    rules.push({ negated, dirOnly, anchored, pattern: line, baseDir: cleanBase });
  }
  return rules;
}

/**
 * Evaluate a single normalized POSIX relative path against an ordered list of scoped rules.
 *
 * @param {string} cleanRel
 * @param {boolean} isDir
 * @param {Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir?: string }>} rules
 * @returns {boolean}
 */
function matchSinglePathAgainstGitignoreRules(cleanRel, isDir, rules) {
  let ignored = false;
  for (const rule of rules) {
    const baseDir = rule.baseDir ? String(rule.baseDir).replace(/^\/+|\/+$/g, '') : '';
    let localRel = cleanRel;
    if (baseDir) {
      if (!cleanRel.startsWith(`${baseDir}/`)) continue;
      localRel = cleanRel.slice(baseDir.length + 1);
      if (!localRel) continue;
    }
    if (rule.dirOnly && !isDir) continue;
    const slashIdx = localRel.lastIndexOf('/');
    const baseName = slashIdx === -1 ? localRel : localRel.slice(slashIdx + 1);
    const matched = rule.anchored
      ? matchGitignoreGlobLinear(rule.pattern, localRel)
      : matchGitignoreGlobLinear(rule.pattern, baseName) || matchGitignoreGlobLinear(rule.pattern, localRel);
    if (matched) {
      ignored = !rule.negated;
    }
  }
  return ignored;
}

/**
 * Evaluate whether a POSIX relative path (e.g. `CLAUDE.local.md`, `memory-bank`, or `packages/app/.env`)
 * is ignored by parsed `.gitignore` rules using the non-backtracking linear glob matcher.
 * Evaluates ancestor directories first (matching Git's behavior of not descending into ignored directories)
 * and applies each rule relative to its own `baseDir`.
 *
 * @param {string} relPosix
 * @param {boolean} isDir
 * @param {Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir?: string }>} rules
 * @returns {boolean}
 */
export function isIgnoredByGitignoreRules(relPosix, isDir, rules) {
  const cleanRel = String(relPosix || '').replace(/^\/+|\/+$/g, '');
  if (!cleanRel || !Array.isArray(rules) || rules.length === 0) return false;
  const segments = cleanRel.split('/');
  let prefix = '';
  for (let i = 0; i < segments.length - 1; i++) {
    prefix = prefix ? `${prefix}/${segments[i]}` : segments[i];
    if (matchSinglePathAgainstGitignoreRules(prefix, true, rules)) {
      return true;
    }
  }
  return matchSinglePathAgainstGitignoreRules(cleanRel, isDir, rules);
}

/**
 * Create a cached loader for pure-JS fallback ignore rules strictly inside `gitRoot`.
 * Loads `.git/info/exclude` (lowest precedence) followed by every `.gitignore` from the git root
 * down through intermediate directories to the candidate's own parent directory, scoping each
 * file's rules to its own `baseDir`. Skips symlinked ignore files and binds identity via single-FD reads.
 *
 * @param {string} gitRoot
 * @returns {(candRelToGit: string) => Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir: string }>}
 */
export function createFallbackGitignoreRuleLoader(gitRoot) {
  const absGit = path.resolve(gitRoot);
  const realGit = realpathSafe(absGit) || absGit;
  const repoRoots = [absGit, ...(normalizeFsPath(realGit) !== normalizeFsPath(absGit) ? [realGit] : [])];
  /** @type {Map<string, Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir: string }>>} */
  const fileRuleCache = new Map();

  /**
   * @param {string} absFilePath
   * @param {string} baseDir
   */
  const readIgnoreFile = (absFilePath, baseDir) => {
    const cacheKey = `${normalizeFsPath(absFilePath)}|${baseDir}`;
    const cached = fileRuleCache.get(cacheKey);
    if (cached) return cached;

    /** @type {Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir: string }>} */
    let parsed = [];
    const lst = lstatSafe(absFilePath);
    if (lst && !lst.isSymbolicLink() && lst.isFile()) {
      const resolved = resolveLocalPathSafe(absFilePath, { rejectProtectedAuth: true });
      if (resolved.ok && resolved.path && resolved.isFile && repoRoots.some((r) => isPathInsideDir(resolved.path, r))) {
        const fdRead = readFileBoundedSingleFd(
          resolved.path,
          MAX_PROJECT_FILE_BYTES,
          resolved.identity ? { expectedIdentity: resolved.identity } : null
        );
        if (fdRead.ok && !fdRead.truncated) {
          parsed = parseGitignoreRules(fdRead.text, baseDir);
        }
      }
    }
    fileRuleCache.set(cacheKey, parsed);
    return parsed;
  };

  const gitDirLst = lstatSafe(path.join(absGit, '.git'));
  const hasLocalGitDir = Boolean(gitDirLst && !gitDirLst.isSymbolicLink() && gitDirLst.isDirectory());

  return (candRelToGit) => {
    const cleanRel = String(candRelToGit || '').replace(/^\/+|\/+$/g, '');
    const segments = cleanRel ? cleanRel.split('/') : [];
    /** @type {Array<{ negated: boolean, dirOnly: boolean, anchored: boolean, pattern: string, baseDir: string }>} */
    const rules = [];

    if (hasLocalGitDir) {
      rules.push(...readIgnoreFile(path.join(absGit, '.git', 'info', 'exclude'), ''));
    }
    rules.push(...readIgnoreFile(path.join(absGit, '.gitignore'), ''));

    for (let i = 0; i < segments.length - 1; i++) {
      const dirSegs = segments.slice(0, i + 1);
      const baseDir = dirSegs.join('/');
      rules.push(...readIgnoreFile(path.join(absGit, ...dirSegs, '.gitignore'), baseDir));
    }

    return rules;
  };
}
