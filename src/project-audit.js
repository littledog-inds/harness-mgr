// Fast, read-only, strictly repo-only project audit engine & Git .gitignore leak detector (Issues #288, #293)
// Zero global home-directory reads, zero WSL probes, zero network requests, zero secret leaks.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { c } from './ansi.js';
import { sanitizeText } from './text.js';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { getWinPathExts, isExecutableFile, isPathInsideDir, lstatSafe, realpathSafe } from './fs-safe.js';
import { readFileBoundedSingleFd } from './diff.js';
import { redactSecretsText } from './redaction.js';
import { captureSubprocess, captureSubprocessSync } from './subprocess.js';
import {
  advanceTomlMultilineState,
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  parsePathEnvDirs,
  parseTomlKeySegments,
  parseTomlStringArray,
  parseTomlStringValue,
  resolveLocalPathSafe,
  stripJsoncComments,
} from './ecosystem/shared.js';
import {
  DEFAULT_STARTUP_TOKEN_ERROR,
  DEFAULT_STARTUP_TOKEN_WARN,
  MAX_BUDGET_IMPORT_HOPS,
  auditRulesBudget,
  collectBoundedRuleDirFiles,
  countRuleLines,
  extractMarkdownAtImports,
  parseMdcFrontmatter,
} from './ecosystem/rules.js';
import { dividerLine, wrapIndentedText } from './cli/layout.js';
import {
  collectManifestMcpCandidates,
  discoverProjectManifest,
  evaluateProjectManifest,
  isManifestMcpRequirementSatisfied,
} from './project-manifest.js';
import { resolveEffectiveRules } from './rules-effective.js';
import { JSON_SCHEMA_VERSION } from './json-contracts.js';
import { buildDuplicateParagraphFinding } from './doctor/duplicate-paragraph.js';
import { collectWorkspaceSkills } from './ecosystem/skill-tiers.js';
import { computeSkillContextBudget, lintSkillDisclosure, resolveSkillLimits } from './ecosystem/skill-budget.js';

const SCANNER_MOD_URL = new URL('./scanner.js', import.meta.url);
const MCP_MOD_URL = new URL('./ecosystem/mcp.js', import.meta.url);
const CONFIG_MOD_URL = new URL('./config.js', import.meta.url);

const GIT_MAX_STDOUT_BYTES = 512 * 1024;
const MAX_PROJECT_FILE_BYTES = 512 * 1024;
const MAX_ENV_INSPECT_BYTES = 64 * 1024;
const MAX_GIT_WALK_HOPS = 20;
const GIT_TIMEOUT_MS = 2000;
const CLAUDE_MD_MAX_BYTES = 4 * 1024 * 1024;
const MAX_SECRETS_PER_FILE = 10;
const MAX_TOTAL_IMPORT_VISITS = 256;
const MAX_TOTAL_IMPORT_DIRECTIVES = MAX_TOTAL_IMPORT_VISITS * 8;
const MAX_IMPORT_CACHE_BYTES = 2 * 1024 * 1024;
const MAX_FALLBACK_GITIGNORE_RULES = 2000;
const MAX_FALLBACK_PATTERN_LEN = 256;
const SECRET_LINE_CHUNK_SIZE = 4096;
const SECRET_LINE_CHUNK_OVERLAP = 256;

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };
const PROJECT_KIND_RANK = {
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
};

const KNOWN_AUTH_BASENAMES = ['auth.json', 'oauth_creds.json', '.credentials.json', 'credentials.json'];
const AGENT_DOTDIRS = ['.claude', '.codex', '.gemini', '.cursor', '.opencode', '.hermes', '.agents'];
const ENV_AGENT_KEY_LINE_RE =
  /^[ \t]*(?:export[ \t]+)?(?:(?:ANTHROPIC|OPENAI|GEMINI|GOOGLE|OPENROUTER|XAI|DEEPSEEK|GROQ|MISTRAL|COHERE|PERPLEXITY|CURSOR|TOGETHER|HF|HUGGINGFACE|GH|GITHUB)_[A-Za-z0-9_]*(?:KEY|TOKEN|SECRET)|[A-Za-z0-9_]*(?:API_KEY|AUTH_TOKEN|ACCESS_TOKEN|PRIVATE_KEY|CLIENT_SECRET))[ \t]*=[ \t]*(.+)$/;
const PLACEHOLDER_VALUE_RE =
  /^(?:""|''|\$\{[^}]+\}|\$[A-Za-z_][A-Za-z0-9_]*|<[^>]+>|(?:your|my|example|sample|dummy|test|fake|placeholder|changeme|replace[-_]?me|todo|redacted|none|null|xxx+)[A-Za-z0-9_.-]*)$/i;

/** @type {Array<{ re: RegExp, label: string, envHint: string }>} */
const SECRET_PATTERNS = [
  { re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/, label: 'Anthropic API key', envHint: 'ANTHROPIC_API_KEY' },
  { re: /\bsk-(?:proj-|svcacct-|or-v1-)?[A-Za-z0-9_-]{16,}\b/, label: 'API key (sk-*)', envHint: 'OPENAI_API_KEY' },
  { re: /\b(?:gh[pousr]_[A-Za-z0-9]{16,}|github_pat_[A-Za-z0-9_]{20,})\b/, label: 'GitHub token', envHint: 'GITHUB_TOKEN' },
  { re: /\bAIza[A-Za-z0-9_-]{20,}\b/, label: 'Google/Gemini API key', envHint: 'GEMINI_API_KEY' },
  { re: /\bxai-[A-Za-z0-9_-]{12,}\b/, label: 'xAI API key', envHint: 'XAI_API_KEY' },
  { re: /\bnpm_[A-Za-z0-9]{20,}\b/, label: 'npm token', envHint: 'NPM_TOKEN' },
  { re: /\bglpat-[A-Za-z0-9_-]{16,}\b/, label: 'GitLab token', envHint: 'GITLAB_TOKEN' },
  { re: /\bxox[baprs]-[A-Za-z0-9-]{12,}\b/, label: 'Slack token', envHint: 'SLACK_TOKEN' },
  { re: /\bAKIA[0-9A-Z]{16}\b/, label: 'AWS access key ID', envHint: 'AWS_ACCESS_KEY_ID' },
  { re: /-----BEGIN [A-Z0-9 ]{0,48}PRIVATE KEY(?: BLOCK)?-----/, label: 'PEM private key', envHint: 'a secret manager' },
  { re: /\bBearer[ \t]+([A-Za-z0-9._~+/=-]{20,})\b/i, label: 'Bearer token', envHint: 'an environment variable' },
];

const ASSIGNED_SECRET_RE =
  /["']?([A-Za-z0-9_.-]{0,48}(?:api[_-]?key|access[_-]?token|refresh[_-]?token|auth[_-]?token|secret[_-]?key|client[_-]?secret|private[_-]?key|password|passwd|webhook[_-]?secret))["']?[ \t]*[:=][ \t]*["']([^"'\r\n]{12,})["']/i;

const SCRIPT_RUNNERS = new Set([
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'bash',
  'bash.exe',
  'sh',
  'deno',
  'deno.exe',
  'bun',
  'bun.exe',
  'tsx',
  'ruby',
  'perl',
]);

const SCRIPT_EXT_RE = /\.(?:js|mjs|cjs|ts|mts|cts|py|sh|bash|rb|pl|ps1|cmd|bat)$/i;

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
 * Deterministic short hash for untrusted strings used inside diagnostic keys (prevents secret leaks in keys).
 *
 * @param {string} raw
 * @returns {string}
 */
function hashKeyToken(raw) {
  return crypto.createHash('sha256').update(String(raw ?? ''), 'utf8').digest('hex').slice(0, 12);
}

/**
 * Convert an absolute file path to a POSIX relative path under `baseDir` (or basename fallback).
 *
 * @param {string} absPath
 * @param {string} baseDir
 * @returns {string}
 */
function toPosixRelPath(absPath, baseDir) {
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
function findGitRepoRoot(startDir) {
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
 * Build a scrubbed, non-interactive environment for `git` subprocesses so `git` never prompts
 * and never inherits hook/caller repo-selection env vars. When `repoOnly` is `true` (default
 * for `--project`/CI mode), also disables system and global Git config so global excludes
 * cannot hide repository leaks.
 *
 * @param {{ repoOnly?: boolean, baseEnv?: Record<string, string | undefined> }} [opts]
 * @returns {Record<string, string | undefined>}
 */
function buildGitEnv({ repoOnly = true, baseEnv = process.env } = {}) {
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
  const lsArgs = [...safeArgs, '-c', 'core.quotepath=false', 'ls-files', '-z', '--', ...lsSpecs];
  const ignoreArgs = [
    ...safeArgs,
    '-c',
    'core.quotepath=false',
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
  } catch {}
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
function resolveGitExecutableOutsideRepo(gitRoot, targetDir, requestedBin = 'git') {
  if (typeof requestedBin !== 'string' || !requestedBin.trim()) return null;
  const trimmed = requestedBin.trim();
  if (isRemoteOrWslUncPath(trimmed)) return null;

  // Also exclude the process working directory and its checkout: a server started in checkout A
  // that audits checkout B must not run a `git` supplied by A (e.g. `node_modules/.bin` on PATH).
  // A working directory that no longer exists makes `process.cwd()` throw: nothing to exclude then.
  let processCwd = null;
  try {
    processCwd = process.cwd();
  } catch {}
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
 * Read a `.env` file via single-FD bounded I/O solely to check whether it contains non-placeholder
 * agent/LLM API key names. NEVER returns or logs any file contents or values.
 *
 * @param {string} absPath
 * @param {string[]} repoRoots
 * @returns {boolean}
 */
function envFileContainsAgentKeys(absPath, repoRoots) {
  if (isRemoteOrWslUncPath(absPath)) return false;
  const resolved = resolveLocalPathSafe(absPath, { rejectProtectedAuth: false });
  if (!resolved.ok || !resolved.path || !resolved.isFile) return false;
  if (!repoRoots.some((r) => isPathInsideDir(resolved.path, r))) return false;
  const fdRead = readFileBoundedSingleFd(
    resolved.path,
    MAX_ENV_INSPECT_BYTES,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!fdRead.ok) return false;
  // Fail closed when `.env` exceeds the bounded inspection cap so tracking/ignore status is still checked
  if (fdRead.truncated) return true;
  if (!fdRead.text) return false;
  for (const line of fdRead.text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const m = ENV_AGENT_KEY_LINE_RE.exec(trimmed);
    if (!m) continue;
    const val = m[1].trim().replace(/^["']|["']$/g, '').trim();
    if (!val || PLACEHOLDER_VALUE_RE.test(val)) continue;
    return true;
  }
  return false;
}

/**
 * Collect candidate personal/local agent files and plaintext auth files inside `targetDir`.
 *
 * @param {string} targetDir
 * @param {string} gitRoot
 * @returns {Array<{
 *   absPath: string,
 *   relToGit: string,
 *   relToCwd: string,
 *   isDir: boolean,
 *   category: 'local-rule' | 'local-settings' | 'private-dir' | 'plaintext-auth' | 'env-keys',
 *   suggestedPattern: string,
 *   label: string,
 * }>}
 */
function collectGitignoreLeakCandidates(targetDir, gitRoot) {
  const absCwd = path.resolve(targetDir);
  const absGit = path.resolve(gitRoot);
  const realGit = realpathSafe(absGit) || absGit;
  const repoRoots = [absGit, ...(normalizeFsPath(realGit) !== normalizeFsPath(absGit) ? [realGit] : [])];
  /** @type {Array<any>} */
  const candidates = [];
  const seen = new Set();

  /**
   * @param {string} absPath
   * @param {boolean} isDir
   * @param {'local-rule' | 'local-settings' | 'private-dir' | 'plaintext-auth' | 'env-keys'} category
   * @param {string} label
   * @param {string} [pattern] A wildcard for a family of local rule files.
   */
  const pushCand = (absPath, isDir, category, label, pattern = null) => {
    const norm = normalizeFsPath(absPath);
    if (!norm || seen.has(norm)) return;
    if (!repoRoots.some((r) => isPathInsideDir(absPath, r))) return;
    seen.add(norm);
    const relToGit = toPosixRelPath(absPath, absGit);
    const relToCwd = toPosixRelPath(absPath, absCwd);
    candidates.push({
      absPath,
      relToGit,
      relToCwd,
      isDir,
      category,
      suggestedPattern: pattern ?? (relToCwd + (isDir ? '/' : '')),
      label,
    });
  };

  // A case-insensitive filesystem can resolve the harness's lowercase spelling
  // while Git matches only the on-disk spelling (core.ignoreCase=false).
  const namesByDir = new Map();
  const actualChild = (parent, requested) => {
    if (!namesByDir.has(parent)) {
      try {
        namesByDir.set(parent, fs.readdirSync(parent));
      } catch {
        namesByDir.set(parent, []);
      }
    }
    const names = namesByDir.get(parent);
    return names.includes(requested) ? requested : names.find((n) => n.toLowerCase() === requested.toLowerCase()) ?? requested;
  };

  /**
   * Resolve a candidate parent directory component-by-component and verify canonical repo containment
   * BEFORE calling `lstatSafe` on any leaf inside it (prevents symlink/junction traversal to external/UNC shares).
   *
   * @param {string} parentDir
   * @param {string} leafName
   * @returns {{ absPath: string, st: ReturnType<typeof lstatSafe> } | null}
   */
  const probeContainedLeaf = (parentDir, leafName) => {
    const parentRes = resolveLocalPathSafe(parentDir, { rejectProtectedAuth: false });
    if (!parentRes.ok || !parentRes.path || !parentRes.isDirectory) return null;
    if (!repoRoots.some((r) => isPathInsideDir(parentRes.path, r))) return null;
    const leafPath = path.join(parentRes.path, leafName);
    const st = lstatSafe(leafPath);
    if (!st) return null;
    // The parent and leaf already passed existence and containment checks.
    // Keep the lexical name of a symlink, since Git tracks that name.
    let actual = absCwd;
    for (const part of path.relative(absCwd, path.join(parentDir, leafName)).split(path.sep)) {
      actual = path.join(actual, actualChild(actual, part));
    }
    return { absPath: actual, st };
  };

  // 1. *.local.md in targetDir root
  const cwdLst = lstatSafe(absCwd);
  if (cwdLst && !cwdLst.isSymbolicLink() && cwdLst.isDirectory()) {
    try {
      const entries = fs.readdirSync(absCwd, { withFileTypes: true });
      entries.sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const suffix = entry.name.match(/\.local\.md$/i)?.[0];
        if (!suffix) continue;
        if (!entry.isFile() && !entry.isSymbolicLink()) continue;
        const full = path.join(absCwd, entry.name);
        pushCand(full, false, 'local-rule', `Local rule file (${entry.name})`, `*${suffix}`);
      }
    } catch {
      // ignore unreadable dir
    }
  }

  // 2. .claude/settings.local.json
  const claudeLocalHit = probeContainedLeaf(path.join(absCwd, '.claude'), 'settings.local.json');
  if (claudeLocalHit && (claudeLocalHit.st.isFile() || claudeLocalHit.st.isSymbolicLink())) {
    pushCand(
      claudeLocalHit.absPath,
      false,
      'local-settings',
      'Local Claude settings (.claude/settings.local.json)'
    );
  }

  // 3. Private agentic directories: memory-bank/, .superpowers/, docs/superpowers/
  for (const dirName of ['memory-bank', '.superpowers', 'docs/superpowers']) {
    const parts = dirName.split('/');
    const leafName = parts[parts.length - 1];
    const parentDir = parts.length > 1 ? path.join(absCwd, ...parts.slice(0, -1)) : absCwd;
    const hit = probeContainedLeaf(parentDir, leafName);
    if (hit && !hit.st.isSymbolicLink() && hit.st.isDirectory()) {
      pushCand(hit.absPath, true, 'private-dir', `Private agent directory (${dirName}/)`);
    }
  }

  // 4. Plaintext harness auth files at root or inside agent dotdirs
  for (const authFile of KNOWN_AUTH_BASENAMES) {
    const hit = probeContainedLeaf(absCwd, authFile);
    if (hit && (hit.st.isFile() || hit.st.isSymbolicLink())) {
      pushCand(hit.absPath, false, 'plaintext-auth', `Plaintext auth file (${authFile})`);
    }
  }
  for (const dotDir of AGENT_DOTDIRS) {
    const dirAbs = path.join(absCwd, dotDir);
    const dirRes = resolveLocalPathSafe(dirAbs, { rejectProtectedAuth: false });
    if (!dirRes.ok || !dirRes.path || !dirRes.isDirectory) continue;
    if (!repoRoots.some((r) => isPathInsideDir(dirRes.path, r))) continue;
    for (const authFile of KNOWN_AUTH_BASENAMES) {
      const hit = probeContainedLeaf(dirAbs, authFile);
      if (hit && (hit.st.isFile() || hit.st.isSymbolicLink())) {
        const rel = `${dotDir}/${authFile}`;
        pushCand(hit.absPath, false, 'plaintext-auth', `Plaintext auth file (${rel})`);
      }
    }
  }

  // 5. .env / .env.local containing agent API key assignments (zero-leak key-name check only)
  for (const envName of ['.env', '.env.local']) {
    const hit = probeContainedLeaf(absCwd, envName);
    if (hit && hit.st.isFile() && envFileContainsAgentKeys(hit.absPath, repoRoots)) {
      pushCand(hit.absPath, false, 'env-keys', `Environment file with API keys (${envName})`);
    }
  }

  return candidates;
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
function createFallbackGitignoreRuleLoader(gitRoot) {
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

/**
 * Summarize why `git` fell back to the pure-JS matcher using allowlisted reason tokens only
 * (never embeds raw stderr or untrusted paths).
 *
 * @param {{ ok: boolean, res?: any, truncated?: boolean }} lsState
 * @param {{ ok: boolean, res?: any, truncated?: boolean }} ignoreState
 * @returns {string}
 */
function describeGitFallbackReason(lsState, ignoreState) {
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
 * Classify collected leak candidates into structured findings and Doctor diagnostic items.
 * Preserves successful `ls-files` tracking status even if `check-ignore` fell back, surfaces
 * git fallback explicitly in `items`, and refuses to mark sensitive auth/env files clean when
 * Git index tracking status could not be verified.
 *
 * @param {ReturnType<typeof collectGitignoreLeakCandidates>} candidates
 * @param {string} gitRoot
 * @param {string} targetDir
 * @param {{
 *   trackedSet: Set<string>,
 *   ignoredSet: Set<string>,
 *   lsOk: boolean,
 *   ignoreOk: boolean,
 *   repoOnly?: boolean,
 *   fallbackReason?: string | null,
 * }} gitState
 */
function buildGitignoreLeakReport(
  candidates,
  gitRoot,
  targetDir,
  { trackedSet, ignoredSet, lsOk, ignoreOk, repoOnly = true, fallbackReason = null }
) {
  const usedFallback = !lsOk || !ignoreOk;
  const loadFallbackRulesForCandidate = !ignoreOk ? createFallbackGitignoreRuleLoader(gitRoot) : null;
  /** @type {Array<any>} */
  const findings = [];
  /** @type {Array<any>} */
  const items = [];
  const suggestedSet = new Set();

  for (const cand of candidates) {
    const relNoTrail = cand.relToGit.replace(/\/+$/, '');
    const isTracked =
      lsOk &&
      (trackedSet.has(relNoTrail) ||
        (cand.isDir && [...trackedSet].some((t) => t === relNoTrail || t.startsWith(`${relNoTrail}/`))));

    let isIgnored = false;
    if (!isTracked) {
      if (ignoreOk) {
        isIgnored = ignoredSet.has(relNoTrail) || ignoredSet.has(`${relNoTrail}/`);
      } else if (loadFallbackRulesForCandidate) {
        const candRules = loadFallbackRulesForCandidate(relNoTrail);
        isIgnored = isIgnoredByGitignoreRules(relNoTrail, cand.isDir, candRules);
      }
    }

    const isSecretClass = cand.category === 'plaintext-auth' || cand.category === 'env-keys';

    if (!isTracked && isIgnored) {
      // Never silently declare sensitive auth/env files clean when Git index tracking could not be verified
      if (!lsOk && isSecretClass) {
        findings.push({
          path: cand.absPath,
          relPath: cand.relToCwd,
          gitRelPath: cand.relToGit,
          isDir: cand.isDir,
          category: cand.category,
          tracked: false,
          ignored: true,
          trackingUnverified: true,
          severity: 'warn',
          suggestedPattern: cand.suggestedPattern,
          remediation: 'Verify with `git ls-files` that this sensitive file is not tracked in the Git index.',
        });
        items.push({
          key: `gitignore-leak:unverified:${hashKeyToken(normalizeFsPath(cand.absPath))}`,
          kind: 'gitignore-leak',
          severity: 'warn',
          title: `${cand.label} tracking status could not be verified`,
          subtitle: 'git unavailable',
          detail: `${cand.relToCwd} matches .gitignore, but Git index tracking could not be checked because git was unavailable. Confirm this file is untracked.`,
          harness: null,
          path: cand.absPath,
          relPath: cand.relToCwd,
          line: null,
          sizeBytes: 0,
          suggestedPattern: cand.suggestedPattern,
          tracked: false,
          actions: [],
        });
      }
      continue;
    }

    suggestedSet.add(cand.suggestedPattern);
    /** @type {'error' | 'warn'} */
    const severity = isTracked || isSecretClass ? 'error' : 'warn';
    const stateLabel = isTracked
      ? 'tracked in Git'
      : repoOnly
        ? 'not ignored by the repository .gitignore'
        : 'not ignored by .gitignore';
    const fixHint = isTracked
      ? `Untrack it from the Git index (using \`git rm --cached\` with \`--\`) and add \`${cand.suggestedPattern}\` to .gitignore.`
      : `Add \`${cand.suggestedPattern}\` to .gitignore.`;

    findings.push({
      path: cand.absPath,
      relPath: cand.relToCwd,
      gitRelPath: cand.relToGit,
      isDir: cand.isDir,
      category: cand.category,
      tracked: isTracked,
      ignored: false,
      severity,
      suggestedPattern: cand.suggestedPattern,
      remediation: fixHint,
    });

    items.push({
      key: `gitignore-leak:${isTracked ? 'tracked' : 'unignored'}:${hashKeyToken(normalizeFsPath(cand.absPath))}`,
      kind: 'gitignore-leak',
      severity,
      title: `${cand.label} is ${stateLabel}`,
      subtitle: isTracked ? 'tracked' : 'unignored',
      ...(!isTracked && lsOk && ignoreOk ? { canAppendIgnore: true, gitRoot, repoOnly } : {}),
      detail: `${cand.relToCwd} is ${stateLabel} and could expose local/sensitive agent data. ${fixHint}`,
      harness: null,
      path: cand.absPath,
      relPath: cand.relToCwd,
      line: null,
      sizeBytes: 0,
      suggestedPattern: cand.suggestedPattern,
      tracked: isTracked,
      actions: [],
    });
  }

  if (usedFallback) {
    const failedChecks = [];
    if (!lsOk) failedChecks.push('tracked-file index check (`git ls-files`)');
    if (!ignoreOk) failedChecks.push('ignore evaluation (`git check-ignore`)');
    const reasonText = fallbackReason ? ` (${fallbackReason})` : '';
    items.push({
      key: `gitignore-leak:fallback:${hashKeyToken(normalizeFsPath(gitRoot))}`,
      kind: 'gitignore-leak',
      severity: 'warn',
      title: 'Git check unavailable; fell back to JS .gitignore matcher',
      subtitle: 'git fallback',
      detail: `Git ${failedChecks.join(' and ')} did not succeed${reasonText}; fell back to the pure-JS .gitignore matcher. Tracked-file detection may be incomplete.`,
      harness: null,
      path: null,
      relPath: null,
      line: null,
      sizeBytes: 0,
      actions: [],
    });
  }

  return {
    isGitRepo: true,
    gitRoot,
    usedFallback,
    fallbackReason: usedFallback ? fallbackReason : null,
    findings,
    items,
    suggestedPatterns: [...suggestedSet],
  };
}

/**
 * Parse NUL-separated `git ls-files -z` stdout verbatim (never trims leading spaces or rewrites POSIX backslashes).
 *
 * @param {string} stdout
 * @returns {Set<string>}
 */
function parseGitNullOutput(stdout) {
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
function parseGitLineOutput(stdout) {
  const set = new Set();
  if (typeof stdout !== 'string' || !stdout) return set;
  for (const rawLine of stdout.split('\n')) {
    const clean = rawLine.replace(/\r$/, '').replace(/\/+$/, '');
    if (clean) set.add(clean);
  }
  return set;
}

/**
 * Build pathspec arguments for `git ls-files` and `git check-ignore`.
 *
 * @param {ReturnType<typeof collectGitignoreLeakCandidates>} candidates
 */
function buildGitPathspecs(candidates) {
  const lsSpecs = candidates.map((c) => c.relToGit.replace(/\/+$/, ''));
  const ignoreSpecs = candidates.map((c) => (c.isDir ? `${c.relToGit.replace(/\/+$/, '')}/` : c.relToGit));
  return { lsSpecs, ignoreSpecs };
}

/**
 * Check for tracked or unignored personal/local agent files in a Git repository (async via `captureSubprocess`).
 * Resolves `git` strictly outside the audited repository, never mutates `.gitignore`, and falls back gracefully if `git` is unavailable.
 * Defaults to `repoOnly: true` for deterministic `--project`/CI audits.
 *
 * @param {string} cwd
 * @param {{ gitBin?: string, timeoutMs?: number, repoOnly?: boolean, env?: Record<string, string | undefined>, signal?: AbortSignal | null }} [opts]
 * @feature subprocess
 * @boundary Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files.
 */
export async function checkGitignoreLeaksAsync(cwd, opts = {}) {
  const repoOnly = opts.repoOnly !== false;
  const repo = findGitRepoRoot(cwd);
  if (!repo.isGitRepo || !repo.gitRoot) {
    return { isGitRepo: false, gitRoot: null, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }
  const candidates = collectGitignoreLeakCandidates(cwd, repo.gitRoot);
  if (candidates.length === 0) {
    return { isGitRepo: true, gitRoot: repo.gitRoot, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }

  const resolvedGit = resolveGitExecutableOutsideRepo(repo.gitRoot, cwd, opts.gitBin || 'git');
  if (!resolvedGit) {
    return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
      trackedSet: new Set(),
      ignoredSet: new Set(),
      lsOk: false,
      ignoreOk: false,
      repoOnly,
      fallbackReason: 'git binary unavailable',
    });
  }

  const timeoutMs = opts.timeoutMs || GIT_TIMEOUT_MS;
  const gitEnv = buildGitEnv({ repoOnly, baseEnv: opts.env });
  const { lsSpecs, ignoreSpecs } = buildGitPathspecs(candidates);
  const { lsArgs, ignoreArgs } = buildGitCheckArgs(repo.gitRoot, { repoOnly, lsSpecs, ignoreSpecs });

  const [lsRes, ignoreRes] = await Promise.all([
    captureSubprocess(resolvedGit, lsArgs, {
      cwd: repo.gitRoot,
      env: gitEnv,
      timeoutMs,
      maxStdoutBytes: GIT_MAX_STDOUT_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
    captureSubprocess(resolvedGit, ignoreArgs, {
      cwd: repo.gitRoot,
      env: gitEnv,
      timeoutMs,
      maxStdoutBytes: GIT_MAX_STDOUT_BYTES,
      ...(opts.signal ? { signal: opts.signal } : {}),
    }),
  ]);

  const lsTruncated = Buffer.byteLength(lsRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const ignoreTruncated = Buffer.byteLength(ignoreRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const lsOk = !lsRes.error && !lsRes.timedOut && lsRes.code === 0 && !lsTruncated;
  const ignoreOk = !ignoreRes.error && !ignoreRes.timedOut && (ignoreRes.code === 0 || ignoreRes.code === 1) && !ignoreTruncated;
  const fallbackReason =
    !lsOk || !ignoreOk
      ? describeGitFallbackReason({ ok: lsOk, res: lsRes, truncated: lsTruncated }, { ok: ignoreOk, res: ignoreRes, truncated: ignoreTruncated })
      : null;

  return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
    trackedSet: lsOk ? parseGitNullOutput(lsRes.stdout) : new Set(),
    ignoredSet: ignoreOk && ignoreRes.code === 0 ? parseGitLineOutput(ignoreRes.stdout) : new Set(),
    lsOk,
    ignoreOk,
    repoOnly,
    fallbackReason,
  });
}

/**
 * Synchronous Git `.gitignore` leak check (used by synchronous `runDoctorDiagnostics` in `src/doctor.js`).
 * Resolves `git` strictly outside the audited repository and uses `captureSubprocessSync` (`shell: false`).
 * Defaults to `repoOnly: false` so local `hm doctor` / TUI Doctor honours the user's global Git excludes.
 *
 * @param {string} cwd
 * @param {{ gitBin?: string, timeoutMs?: number, repoOnly?: boolean, env?: Record<string, string | undefined> }} [opts]
 * @feature subprocess
 * @boundary Runs git, resolved outside the audited repository, with shell: false to list tracked and ignored local agent files.
 */
export function checkGitignoreLeaksSync(cwd, opts = {}) {
  const repoOnly = opts.repoOnly === true;
  const repo = findGitRepoRoot(cwd);
  if (!repo.isGitRepo || !repo.gitRoot) {
    return { isGitRepo: false, gitRoot: null, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }
  const candidates = collectGitignoreLeakCandidates(cwd, repo.gitRoot);
  if (candidates.length === 0) {
    return { isGitRepo: true, gitRoot: repo.gitRoot, usedFallback: false, fallbackReason: null, findings: [], items: [], suggestedPatterns: [] };
  }

  const resolvedGit = resolveGitExecutableOutsideRepo(repo.gitRoot, cwd, opts.gitBin || 'git');
  if (!resolvedGit) {
    return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
      trackedSet: new Set(),
      ignoredSet: new Set(),
      lsOk: false,
      ignoreOk: false,
      repoOnly,
      fallbackReason: 'git binary unavailable',
    });
  }

  const timeoutMs = opts.timeoutMs || GIT_TIMEOUT_MS;
  const gitEnv = buildGitEnv({ repoOnly, baseEnv: opts.env });
  const { lsSpecs, ignoreSpecs } = buildGitPathspecs(candidates);
  const { lsArgs, ignoreArgs } = buildGitCheckArgs(repo.gitRoot, { repoOnly, lsSpecs, ignoreSpecs });

  const lsRes = captureSubprocessSync(resolvedGit, lsArgs, {
    cwd: repo.gitRoot,
    env: gitEnv,
    timeoutMs,
    maxBuffer: GIT_MAX_STDOUT_BYTES,
  });
  const ignoreRes = captureSubprocessSync(resolvedGit, ignoreArgs, {
    cwd: repo.gitRoot,
    env: gitEnv,
    timeoutMs,
    maxBuffer: GIT_MAX_STDOUT_BYTES,
  });

  const lsTruncated = Buffer.byteLength(lsRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const ignoreTruncated = Buffer.byteLength(ignoreRes.stdout || '', 'utf8') >= GIT_MAX_STDOUT_BYTES;
  const lsOk = !lsRes.error && !lsRes.timedOut && lsRes.code === 0 && !lsTruncated;
  const ignoreOk = !ignoreRes.error && !ignoreRes.timedOut && (ignoreRes.code === 0 || ignoreRes.code === 1) && !ignoreTruncated;
  const fallbackReason =
    !lsOk || !ignoreOk
      ? describeGitFallbackReason({ ok: lsOk, res: lsRes, truncated: lsTruncated }, { ok: ignoreOk, res: ignoreRes, truncated: ignoreTruncated })
      : null;

  return buildGitignoreLeakReport(candidates, repo.gitRoot, cwd, {
    trackedSet: lsOk ? parseGitNullOutput(lsRes.stdout) : new Set(),
    ignoredSet: ignoreOk && ignoreRes.code === 0 ? parseGitLineOutput(ignoreRes.stdout) : new Set(),
    lsOk,
    ignoreOk,
    repoOnly,
    fallbackReason,
  });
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
function readRepoFileSafe(absPath, allowedRoots, maxBytes = MAX_PROJECT_FILE_BYTES) {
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

export function repoClaudeSettingsReadAgents(absCwd, containmentRoots) {
  const settingsEnableAgentsMd = (obj) => {
    if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
    for (const [k, v] of Object.entries(obj)) {
      const lowK = k.toLowerCase();
      if (lowK === 'claude-md-and-agents-md' && v === true) return true;
      if ((lowK === 'readagentsmd' || lowK === 'respectagentsmd' || lowK === 'includeagentsmd') && v === true) return true;
      if (
        (lowK === 'instructionsmode' || lowK === 'instructionmode' || lowK === 'claudemdmode' || lowK === 'projectinstructions') &&
        typeof v === 'string' &&
        v.toLowerCase() === 'claude-md-and-agents-md'
      ) {
        return true;
      }
      if ((lowK === 'additionalinstructionfiles' || lowK === 'instructionfiles') && Array.isArray(v)) {
        if (v.some((entry) => typeof entry === 'string' && /(?:^|[\\/])agents\.md$/i.test(entry.trim()))) {
          return true;
        }
      }
    }
    return false;
  };
  return ['.claude/settings.json', '.claude/settings.local.json'].some((rel) => {
    const read = readRepoFileSafe(path.join(absCwd, rel), containmentRoots);
    return read.status === 'ok' && settingsEnableAgentsMd(validateProjectJson(read.text, false).parsed);
  });
}

/**
 * Compute 1-based line number from a character offset inside `text`.
 *
 * @param {string} text
 * @param {number} offset
 * @returns {number}
 */
function lineNumberAtOffset(text, offset) {
  const safeOff = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  for (let i = 0; i < safeOff; i++) {
    if (text[i] === '\n') line++;
  }
  return line;
}

/**
 * Map raw V8 `JSON.parse` exceptions to allowlisted generic syntax categories so no input excerpt
 * (which could contain an unquoted credential) can ever appear in diagnostics.
 *
 * @param {unknown} err
 * @param {string} text
 * @returns {{ errorLine: number, errorMessage: string }}
 */
function sanitizeJsonParseError(err, text) {
  const rawMsg = String(/** @type {any} */ (err)?.message || '');
  const lineMatch = /line\s+(\d+)/i.exec(rawMsg);
  const posMatch = /position\s+(\d+)/i.exec(rawMsg);
  const errorLine = lineMatch
    ? Number.parseInt(lineMatch[1], 10)
    : posMatch
      ? lineNumberAtOffset(text, Number.parseInt(posMatch[1], 10))
      : 1;

  let errorMessage = 'Invalid JSON syntax';
  if (/Unexpected end of JSON/i.test(rawMsg)) {
    errorMessage = 'Unexpected end of JSON input';
  } else if (/Expected property name or '\}'/i.test(rawMsg) || /trailing comma/i.test(rawMsg)) {
    errorMessage = 'Trailing comma or missing property name';
  } else if (/Expected double-quoted property name/i.test(rawMsg)) {
    errorMessage = 'Expected double-quoted property name';
  } else if (/Expected ',' or '\}'/i.test(rawMsg) || /Expected ',' or '\]'/i.test(rawMsg)) {
    errorMessage = 'Missing comma or closing delimiter';
  } else if (/Unterminated string/i.test(rawMsg)) {
    errorMessage = 'Unterminated string literal';
  } else if (/Bad control character/i.test(rawMsg)) {
    errorMessage = 'Invalid unescaped control character in string';
  } else if (/Bad escaped character/i.test(rawMsg)) {
    errorMessage = 'Invalid escape sequence in string';
  } else if (/Unexpected token/i.test(rawMsg) || /not valid JSON/i.test(rawMsg)) {
    errorMessage = 'Unexpected token in JSON';
  }
  return { errorLine, errorMessage };
}

/**
 * Validate JSON or JSONC syntax without leaking any raw input text.
 *
 * @param {string} raw
 * @param {boolean} isJsonc
 * @returns {{ valid: boolean, parsed: any, errorLine: number | null, errorMessage: string | null }}
 */
function validateProjectJson(raw, isJsonc) {
  let toParse = String(raw || '').replace(/^\uFEFF/, '');
  if (isJsonc) {
    const stripped = stripJsoncComments(toParse);
    if (!stripped.ok) {
      return {
        valid: false,
        parsed: null,
        errorLine: stripped.errorLine ?? 1,
        errorMessage: stripped.errorMessage || 'Invalid JSONC comment syntax',
      };
    }
    toParse = stripped.text;
  }
  try {
    return { valid: true, parsed: JSON.parse(toParse), errorLine: null, errorMessage: null };
  } catch (err) {
    const { errorLine, errorMessage } = sanitizeJsonParseError(err, toParse);
    return { valid: false, parsed: null, errorLine, errorMessage };
  }
}

/**
 * Strip a trailing `# comment` outside quotes from a TOML line.
 *
 * @param {string} line
 * @returns {string}
 */
function stripTomlTrailingComment(line) {
  let inStr = '';
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inStr) {
      if (inStr === '"' && ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === inStr) inStr = '';
      continue;
    }
    if (ch === '"' || ch === "'") {
      inStr = ch;
      continue;
    }
    if (ch === '#') return line.slice(0, i);
  }
  return line;
}

/**
 * Parse a TOML `[table]` or `[[array_table]]` header line into its key segments.
 *
 * @param {string} trimmedLine
 * @returns {{ isArrayTable: boolean, segments: string[] } | null}
 */
function parseTomlHeaderLine(trimmedLine) {
  const noComment = stripTomlTrailingComment(trimmedLine).trim();
  if (noComment.startsWith('[[')) {
    if (!noComment.endsWith(']]') || noComment.length < 5) return null;
    const segments = parseTomlKeySegments(noComment.slice(2, -2));
    return segments ? { isArrayTable: true, segments } : null;
  }
  if (noComment.startsWith('[')) {
    if (!noComment.endsWith(']') || noComment.length < 3) return null;
    const segments = parseTomlKeySegments(noComment.slice(1, -1));
    return segments ? { isArrayTable: false, segments } : null;
  }
  return null;
}

/**
 * Validate `.codex/config.toml` syntax cleanly: handles quoted table headers (`[projects."/work/repo"]`),
 * multiline `"""`/`'''` strings, inline tables, and multiline arrays.
 *
 * @param {string} raw
 * @returns {{ valid: boolean, errorLine: number | null, errorMessage: string | null }}
 */
function validateProjectToml(raw) {
  const lines = String(raw || '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let arrayDepth = 0;
  let arrayStartLine = 0;
  /** @type {'"""' | "'''" | null} */
  let multilineDelim = null;
  let multilineStartLine = 0;

  for (let i = 0; i < lines.length; i++) {
    const lineNum = i + 1;
    const rawLine = lines[i];

    // Inside a multiline string (`"""` or `'''`)
    if (multilineDelim) {
      let pos = 0;
      while (pos < rawLine.length) {
        if (multilineDelim === '"""' && rawLine[pos] === '\\' && pos + 1 < rawLine.length) {
          pos += 2;
          continue;
        }
        if (rawLine.startsWith(multilineDelim, pos)) {
          multilineDelim = null;
          pos += 3;
          break;
        }
        pos++;
      }
      continue;
    }

    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (arrayDepth > 0) {
      let inStr = '';
      for (let j = 0; j < trimmed.length; j++) {
        const ch = trimmed[j];
        if (inStr) {
          if (inStr === '"' && ch === '\\' && j + 1 < trimmed.length) {
            j++;
            continue;
          }
          if (ch === inStr) inStr = '';
          continue;
        }
        if (ch === '#') break;
        if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === '[') {
          arrayDepth++;
        } else if (ch === ']') {
          arrayDepth = Math.max(0, arrayDepth - 1);
        }
      }
      if (inStr) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated string inside TOML array' };
      }
      continue;
    }

    if (trimmed.startsWith('[')) {
      if (!parseTomlHeaderLine(trimmed)) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Malformed TOML table header' };
      }
      continue;
    }

    // Find first `=` outside quotes on key side
    let eqIdx = -1;
    let keyQuote = '';
    for (let j = 0; j < trimmed.length; j++) {
      const ch = trimmed[j];
      if (keyQuote) {
        if (keyQuote === '"' && ch === '\\' && j + 1 < trimmed.length) {
          j++;
          continue;
        }
        if (ch === keyQuote) keyQuote = '';
        continue;
      }
      if (ch === '"' || ch === "'") {
        keyQuote = ch;
        continue;
      }
      if (ch === '=') {
        eqIdx = j;
        break;
      }
    }
    if (eqIdx <= 0) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Expected key = value assignment in TOML' };
    }
    if (!parseTomlKeySegments(trimmed.slice(0, eqIdx))) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Malformed TOML key' };
    }
    const rhs = trimmed.slice(eqIdx + 1).trim();
    if (!rhs || rhs.startsWith('#')) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Missing value after "=" in TOML' };
    }

    if (rhs.startsWith('"""') || rhs.startsWith("'''")) {
      const delim = /** @type {'"""' | "'''"} */ (rhs.slice(0, 3));
      let pos = 3;
      let closed = false;
      while (pos < rhs.length) {
        if (delim === '"""' && rhs[pos] === '\\' && pos + 1 < rhs.length) {
          pos += 2;
          continue;
        }
        if (rhs.startsWith(delim, pos)) {
          closed = true;
          break;
        }
        pos++;
      }
      if (!closed) {
        multilineDelim = delim;
        multilineStartLine = lineNum;
      }
      continue;
    }

    if (rhs.startsWith('[')) {
      let inStr = '';
      let depth = 0;
      for (let j = 0; j < rhs.length; j++) {
        const ch = rhs[j];
        if (inStr) {
          if (inStr === '"' && ch === '\\' && j + 1 < rhs.length) {
            j++;
            continue;
          }
          if (ch === inStr) inStr = '';
          continue;
        }
        if (ch === '#') break;
        if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === '[') {
          depth++;
        } else if (ch === ']') {
          depth--;
          if (depth < 0) {
            return { valid: false, errorLine: lineNum, errorMessage: 'Unexpected "]" in TOML value' };
          }
        }
      }
      if (inStr) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated string literal in TOML' };
      }
      if (depth > 0) {
        arrayDepth = depth;
        arrayStartLine = lineNum;
      }
    } else if (rhs.startsWith('{')) {
      let inStr = '';
      let braceDepth = 0;
      for (let j = 0; j < rhs.length; j++) {
        const ch = rhs[j];
        if (inStr) {
          if (inStr === '"' && ch === '\\' && j + 1 < rhs.length) {
            j++;
            continue;
          }
          if (ch === inStr) inStr = '';
          continue;
        }
        if (ch === '#') break;
        if (ch === '"' || ch === "'") {
          inStr = ch;
        } else if (ch === '{') {
          braceDepth++;
        } else if (ch === '}') {
          braceDepth--;
          if (braceDepth < 0) {
            return { valid: false, errorLine: lineNum, errorMessage: 'Unexpected "}" in TOML inline table' };
          }
        }
      }
      if (inStr) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated string inside TOML inline table' };
      }
      if (braceDepth !== 0) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated TOML inline table' };
      }
    } else if (rhs.startsWith('"') || rhs.startsWith("'")) {
      if (parseTomlStringValue(rhs) === null) {
        return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated or malformed TOML string' };
      }
    }
  }

  if (multilineDelim) {
    return { valid: false, errorLine: multilineStartLine || lines.length, errorMessage: 'Unterminated TOML multiline string' };
  }
  if (arrayDepth > 0) {
    return { valid: false, errorLine: arrayStartLine || lines.length, errorMessage: 'Unterminated TOML array' };
  }

  return { valid: true, errorLine: null, errorMessage: null };
}

/**
 * Parse `[mcp_servers.<name>]` entries from `.codex/config.toml`.
 * Properly distinguishes direct server tables (`segments.length === 2`) from subtables such as
 * `[mcp_servers.demo.env]` (`segments.length === 3`), while preserving quoted names with dots.
 *
 * @param {string} raw
 * @returns {Array<{ name: string, command: string | null, args: string[], url: string | null, enabled: boolean, line: number }>}
 */
function parseCodexTomlMcpEntries(raw) {
  const lines = String(raw || '').split(/\r?\n/);
  /** @type {Map<string, { name: string, command: string | null, args: string[], url: string | null, enabled: boolean, line: number }>} */
  const servers = new Map();
  /** @type {string | null} */
  let current = null;
  let inSubtable = false;
  /** @type {string | null} */
  let multilineDelim = null;

  for (let i = 0; i < lines.length; i++) {
    // Lines inside a TOML multiline string (""" / ''') are string content, never headers or keys.
    if (multilineDelim) {
      multilineDelim = advanceTomlMultilineState(lines[i], multilineDelim);
      continue;
    }
    const trimmed = lines[i].trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (!trimmed.startsWith('[')) multilineDelim = advanceTomlMultilineState(lines[i], null);
    if (trimmed.startsWith('[')) {
      const hdr = parseTomlHeaderLine(trimmed);
      if (hdr && !hdr.isArrayTable && hdr.segments[0] === 'mcp_servers') {
        if (hdr.segments.length === 2) {
          const name = hdr.segments[1];
          current = name;
          inSubtable = false;
          if (!servers.has(name)) {
            servers.set(name, { name, command: null, args: [], url: null, enabled: true, line: i + 1 });
          }
          continue;
        }
        if (hdr.segments.length > 2) {
          // Subtable like [mcp_servers.demo.env] — do NOT invent a new server or overwrite parent command
          current = hdr.segments[1];
          inSubtable = true;
          continue;
        }
      }
      current = null;
      inSubtable = false;
      continue;
    }
    if (!current || inSubtable) continue;
    const srv = servers.get(current);
    if (!srv) continue;
    const eqIdx = trimmed.indexOf('=');
    if (eqIdx <= 0) continue;
    const key = trimmed.slice(0, eqIdx).trim().toLowerCase();
    const rhs = trimmed.slice(eqIdx + 1).trim();

    if (key === 'command') {
      const val = parseTomlStringValue(rhs);
      if (val !== null) srv.command = val;
    } else if (key === 'url') {
      const val = parseTomlStringValue(rhs);
      if (val !== null) srv.url = val;
    } else if (key === 'enabled') {
      if (/^false\b/i.test(rhs)) srv.enabled = false;
    } else if (key === 'args' && rhs.startsWith('[')) {
      const bracketIdx = lines[i].indexOf('[', lines[i].indexOf('='));
      const arrRes = parseTomlStringArray(lines, i, bracketIdx + 1);
      if (arrRes.ok) {
        srv.args = arrRes.items;
        i = arrRes.endLineIdx;
      }
    }
  }

  return [...servers.values()];
}

/**
 * Extract repo-local MCP server definitions from a parsed JSON/JSONC object (including Gemini `httpUrl`).
 *
 * @param {any} parsed
 * @param {string} harness
 * @returns {Array<{ name: string, command: string | null, args: string[], url: string | null, transport: string, enabled: boolean }>}
 */
function extractRepoJsonMcpServers(parsed, harness) {
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return [];
  const rawMap =
    harness === 'opencode'
      ? parsed.mcp && typeof parsed.mcp === 'object'
        ? parsed.mcp
        : null
      : parsed.mcpServers && typeof parsed.mcpServers === 'object'
        ? parsed.mcpServers
        : null;
  if (!rawMap || Array.isArray(rawMap)) return [];

  /** @type {Array<{ name: string, command: string | null, args: string[], url: string | null, transport: string, enabled: boolean }>} */
  const out = [];
  for (const [name, cfg] of Object.entries(rawMap)) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const enabled = cfg.disabled !== true && cfg.enabled !== false;
    const rawType = typeof cfg.type === 'string' ? cfg.type.toLowerCase() : typeof cfg.transport === 'string' ? cfg.transport.toLowerCase() : '';
    const url =
      typeof cfg.url === 'string'
        ? cfg.url.trim()
        : typeof cfg.httpUrl === 'string'
          ? cfg.httpUrl.trim()
          : typeof cfg.serverUrl === 'string'
            ? cfg.serverUrl.trim()
            : null;
    let command = null;
    /** @type {string[]} */
    let args = [];
    if (Array.isArray(cfg.command)) {
      command = typeof cfg.command[0] === 'string' ? cfg.command[0].trim() : null;
      args = cfg.command.slice(1).filter((a) => typeof a === 'string');
    } else if (typeof cfg.command === 'string') {
      command = cfg.command.trim();
      args = Array.isArray(cfg.args) ? cfg.args.filter((a) => typeof a === 'string') : [];
    }
    const isRemote =
      rawType === 'http' ||
      rawType === 'sse' ||
      rawType === 'remote' ||
      rawType === 'streamable-http' ||
      (!command && Boolean(url));
    const transport = isRemote ? (rawType || 'http') : 'stdio';
    out.push({ name, command, args, url, transport, enabled });
  }
  return out;
}

/**
 * Scan a single text chunk for secret patterns without capturing secret values.
 *
 * @param {string} chunk
 * @returns {{ label: string, envHint: string, keyHint: string | null } | null}
 */
function detectSecretInChunk(chunk) {
  for (const pat of SECRET_PATTERNS) {
    const m = pat.re.exec(chunk);
    if (!m) continue;
    if (pat.label === 'Bearer token' && m[1] && PLACEHOLDER_VALUE_RE.test(m[1])) {
      continue;
    }
    return { label: pat.label, envHint: pat.envHint, keyHint: null };
  }
  const assignRe = new RegExp(ASSIGNED_SECRET_RE.source, 'gi');
  let assignM;
  while ((assignM = assignRe.exec(chunk)) !== null) {
    const keyName = assignM[1];
    const val = assignM[2].trim();
    if (
      val &&
      !PLACEHOLDER_VALUE_RE.test(val) &&
      !val.startsWith('${') &&
      !val.startsWith('$') &&
      !val.includes('[REDACTED]')
    ) {
      return { label: 'hardcoded secret value', envHint: 'an environment variable', keyHint: keyName };
    }
  }
  return null;
}

/**
 * Scan a bounded text file line-by-line (chunking long lines with overlap so minified configs are
 * never skipped) for hardcoded plaintext secret patterns without ever capturing or returning values.
 *
 * @param {string} rawText
 * @param {string} absPath
 * @param {string} relPath
 * @param {string} harness
 * @returns {Array<any>}
 */
function scanTextForHardcodedSecrets(rawText, absPath, relPath, harness) {
  /** @type {Array<any>} */
  const findings = [];
  const lines = String(rawText || '').split(/\r?\n/);
  const normHash = hashKeyToken(normalizeFsPath(absPath));

  for (let i = 0; i < lines.length && findings.length < MAX_SECRETS_PER_FILE; i++) {
    const line = lines[i];
    if (!line) continue;
    const lineNum = i + 1;

    /** @type {{ label: string, envHint: string, keyHint: string | null } | null} */
    let hit = null;
    if (line.length <= SECRET_LINE_CHUNK_SIZE) {
      hit = detectSecretInChunk(line);
    } else {
      const step = SECRET_LINE_CHUNK_SIZE - SECRET_LINE_CHUNK_OVERLAP;
      for (let off = 0; off < line.length; off += step) {
        const slice = line.slice(off, off + SECRET_LINE_CHUNK_SIZE);
        hit = detectSecretInChunk(slice);
        if (hit) break;
        if (off + SECRET_LINE_CHUNK_SIZE >= line.length) break;
      }
    }

    if (!hit) continue;

    const safeKeyHint = hit.keyHint && /^[A-Za-z0-9_.-]{1,40}$/.test(hit.keyHint) ? hit.keyHint : null;
    const loc = safeKeyHint ? `key "${safeKeyHint}", line ${lineNum}` : `line ${lineNum}`;
    findings.push({
      key: `config-secret:${harness}:${normHash}:${lineNum}`,
      kind: 'config-secret',
      severity: 'error',
      title: `Plaintext ${hit.label} in ${relPath}`,
      subtitle: safeKeyHint ? `${safeKeyHint} · line ${lineNum}` : `line ${lineNum}`,
      detail: `Plaintext ${hit.label} detected in ${relPath} (${loc}). Remove plaintext credentials from repository files and inject via ${hit.envHint}.`,
      harness,
      path: absPath,
      relPath,
      line: lineNum,
      sizeBytes: 0,
      actions: [],
    });
  }
  return findings;
}

/**
 * Detect collapsed single-line Markdown (>300 bytes on 1 line with headings/bullets).
 *
 * @param {string} text
 * @param {number} sizeBytes
 * @returns {boolean}
 */
function isCollapsedSingleLineMd(text, sizeBytes) {
  if (!text || sizeBytes <= 300) return false;
  if (countRuleLines(text) !== 1) return false;
  return /(?:^|\s)#{1,6}\s+\S/.test(text) && /\s-\s+\S/.test(text);
}

/**
 * Check if a command/script path looks like an explicit filesystem path (relative `./`, `../`, `dir/file.js`, or absolute).
 *
 * @param {string} token
 * @returns {boolean}
 */
function isExplicitFilePathToken(token) {
  if (typeof token !== 'string' || !token.trim()) return false;
  const t = token.trim();
  if (t.startsWith('-') || /^[a-z][a-z0-9+.-]*:\/\//i.test(t) || t.startsWith('@')) return false;
  if (isRemoteOrWslUncPath(t)) return true;
  if (t.startsWith('./') || t.startsWith('../') || t.startsWith('.\\') || t.startsWith('..\\')) return true;
  if (path.isAbsolute(t) || /^[A-Za-z]:[\\/]/.test(t)) return true;
  if ((t.includes('/') || t.includes('\\')) && SCRIPT_EXT_RE.test(t)) return true;
  return false;
}

const REPO_MCP_CONFIG_TARGETS = Object.freeze([
  Object.freeze({ relPath: '.mcp.json', harness: 'claude', format: 'json', isMcp: true }),
  Object.freeze({ relPath: '.cursor/mcp.json', harness: 'cursor', format: 'json', isMcp: true }),
  Object.freeze({ relPath: '.codex/config.toml', harness: 'codex', format: 'toml', isMcp: true }),
  Object.freeze({ relPath: '.claude/settings.json', harness: 'claude', format: 'json', isMcp: false }),
  Object.freeze({ relPath: '.claude/settings.local.json', harness: 'claude', format: 'json', isMcp: false }),
  Object.freeze({ relPath: '.gemini/settings.json', harness: 'gemini', format: 'json', isMcp: true }),
  Object.freeze({ relPath: 'opencode.json', harness: 'opencode', format: 'jsonc', isMcp: true }),
  Object.freeze({ relPath: 'opencode.jsonc', harness: 'opencode', format: 'jsonc', isMcp: true }),
  Object.freeze({ relPath: '.opencode/opencode.json', harness: 'opencode', format: 'jsonc', isMcp: true }),
  Object.freeze({ relPath: '.opencode/opencode.jsonc', harness: 'opencode', format: 'jsonc', isMcp: true }),
]);

const CLAUDE_PROJECT_SETTINGS_FILES = Object.freeze(['.claude/settings.json', '.claude/settings.local.json']);

/**
 * Read the lowercased `.mcp.json` server names that the Claude project settings of `absDir` disable
 * (`disabledMcpjsonServers` in `.claude/settings.json` and `.claude/settings.local.json`).
 *
 * @param {string} absDir
 * @param {string[]} roots
 * @returns {Set<string>}
 */
function readDisabledMcpjsonServers(absDir, roots) {
  /** @type {Set<string>} */
  const disabled = new Set();
  for (const rel of CLAUDE_PROJECT_SETTINGS_FILES) {
    const readRes = readRepoFileSafe(path.join(absDir, rel), roots, MAX_PROJECT_FILE_BYTES);
    if (readRes.status !== 'ok') continue;
    const val = validateProjectJson(readRes.text, false);
    const list = val.valid ? /** @type {any} */ (val.parsed)?.disabledMcpjsonServers : null;
    if (!Array.isArray(list)) continue;
    for (const name of list) {
      if (typeof name === 'string' && name.trim()) disabled.add(name.trim().toLowerCase());
    }
  }
  return disabled;
}

/**
 * True when `cfg` is the Claude `.mcp.json` and the project settings disable server `name`.
 *
 * @param {{ relPath: string, harness: string }} cfg
 * @param {unknown} name
 * @param {Set<string>} disabledMcpjson
 * @returns {boolean}
 */
function isDisabledMcpjsonServer(cfg, name, disabledMcpjson) {
  return cfg.harness === 'claude' && cfg.relPath === '.mcp.json' && disabledMcpjson.has(String(name ?? '').trim().toLowerCase());
}

/**
 * Collect enabled/disabled repository-local MCP server definitions strictly inside `targetDir`
 * (and optional `containmentRoots`). Shared between `hm doctor --project` and full `hm doctor`.
 *
 * @param {string} targetDir
 * @param {{ containmentRoots?: string[] | null }} [opts]
 * @returns {Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>}
 */
export function collectRepoMcpServers(targetDir, { containmentRoots = null } = {}) {
  if (typeof targetDir !== 'string' || !targetDir.trim() || isRemoteOrWslUncPath(targetDir)) {
    return [];
  }
  const absDir = path.resolve(targetDir);
  const realDir = realpathSafe(absDir) || absDir;
  const roots =
    Array.isArray(containmentRoots) && containmentRoots.length > 0
      ? containmentRoots
      : [absDir, ...(normalizeFsPath(realDir) !== normalizeFsPath(absDir) ? [realDir] : [])];

  /** @type {Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>} */
  const collected = [];
  const disabledMcpjson = readDisabledMcpjsonServers(absDir, roots);
  for (const cfg of REPO_MCP_CONFIG_TARGETS) {
    if (!cfg.isMcp) continue;
    const absPath = path.join(absDir, cfg.relPath);
    const readRes = readRepoFileSafe(absPath, roots, MAX_PROJECT_FILE_BYTES);
    if (readRes.status !== 'ok') continue;
    let servers = [];
    if (cfg.format === 'toml') {
      const val = validateProjectToml(readRes.text);
      if (val.valid) servers = parseCodexTomlMcpEntries(readRes.text);
    } else {
      const val = validateProjectJson(readRes.text, cfg.format === 'jsonc');
      if (val.valid) servers = extractRepoJsonMcpServers(val.parsed, cfg.harness);
    }
    for (const srv of servers) {
      collected.push({
        name: srv.name,
        harnessId: cfg.harness,
        scope: 'project',
        projectPath: absDir,
        configPath: absPath,
        enabled: Boolean(srv.enabled) && !isDisabledMcpjsonServer(cfg, srv.name, disabledMcpjson),
      });
    }
  }
  return collected;
}

/**
 * Collect repository MCP servers from every directory on the bounded active chain: `cwd`, each ancestor up to
 * `topDir` (the Git root, else the manifest's project root), and `projectRoot`. The walk never leaves `topDir`;
 * when `cwd` is not under `topDir`, only `cwd` and `projectRoot` are read. Shared by project and full Doctor.
 *
 * @param {string} cwd
 * @param {{ topDir?: string | null, projectRoot?: string | null, containmentRoots?: string[] | null, skipCwd?: boolean }} [opts]
 * @returns {ReturnType<typeof collectRepoMcpServers>}
 */
export function collectRepoMcpServersInChain(cwd, { topDir = null, projectRoot = null, containmentRoots = null, skipCwd = false } = {}) {
  if (typeof cwd !== 'string' || !cwd.trim() || isRemoteOrWslUncPath(cwd)) return [];
  const absCwd = path.resolve(cwd);
  /** @type {string[]} */
  const dirs = [absCwd];
  const absTop = typeof topDir === 'string' && topDir.trim() && !isRemoteOrWslUncPath(topDir) ? path.resolve(topDir) : null;
  if (absTop && isPathInsideDir(absCwd, absTop)) {
    const normTop = normalizeFsPath(absTop);
    let cur = absCwd;
    for (let hop = 0; hop < MAX_GIT_WALK_HOPS && normalizeFsPath(cur) !== normTop; hop++) {
      const parent = path.dirname(cur);
      if (parent === cur) break;
      cur = parent;
      dirs.push(cur);
    }
  }
  if (typeof projectRoot === 'string' && projectRoot.trim()) dirs.push(path.resolve(projectRoot));

  /** @type {ReturnType<typeof collectRepoMcpServers>} */
  const collected = [];
  const seenDirs = new Set(skipCwd ? [normalizeFsPath(absCwd)] : []);
  for (const dir of dirs) {
    const normDir = normalizeFsPath(dir);
    if (seenDirs.has(normDir)) continue;
    seenDirs.add(normDir);
    collected.push(...collectRepoMcpServers(dir, { containmentRoots }));
  }
  return collected;
}

/**
 * Run a fast, strictly repo-only project doctor audit with ZERO global home reads,
 * ZERO WSL probes, and ZERO network requests.
 *
 * @param {{
 *   cwd?: string,
 *   format?: 'text' | 'json' | 'github',
 *   ci?: boolean,
 *   failOn?: 'error' | 'warn',
 *   platform?: string,
 *   gitBin?: string,
 *   harnesses?: Array<any> | null,
 *   mcpServers?: Array<any> | null,
 *   homeDir?: string | null,
 *   includeHost?: boolean,
 *   includeGlobalEffective?: boolean,
 *   signal?: AbortSignal | null,
 * }} [opts]
 */
export async function runProjectDoctorAudit({
  cwd = process.cwd(),
  format = 'text',
  ci = false,
  failOn = 'error',
  platform = process.platform,
  gitBin,
  harnesses = null,
  mcpServers = null,
  homeDir = null,
  includeHost = false,
  includeGlobalEffective = false,
  signal = null,
} = {}) {
  // Cancellation must propagate: a canceled audit is never a clean result or an empty inventory.
  const throwIfAborted = () => {
    if (!signal?.aborted) return;
    if (signal.reason instanceof Error) throw signal.reason;
    const abortErr = new Error('Project audit aborted.');
    abortErr.name = 'AbortError';
    throw abortErr;
  };
  throwIfAborted();
  if (typeof cwd !== 'string' || !cwd.trim() || isRemoteOrWslUncPath(cwd)) {
    throw new Error('Target project directory must be a local path (remote/UNC/WSL paths are disallowed).');
  }
  const cwdResolved = resolveLocalPathSafe(cwd, { rejectProtectedAuth: false });
  if (!cwdResolved.ok || !cwdResolved.path || !cwdResolved.isDirectory) {
    throw new Error(`Target project directory could not be resolved as a local directory (${cwdResolved.reason || 'invalid'}).`);
  }
  const absCwd = path.resolve(cwd);
  const realCwd = cwdResolved.path;
  const repoInfo = findGitRepoRoot(absCwd);
  const containmentRoots = projectAuditRoots(absCwd, repoInfo.gitRoot, realCwd);
  const [absContainmentRoot] = containmentRoots;
  const effectiveFailOn = failOn === 'warn' ? 'warn' : 'error';

  /** @type {Array<any>} */
  const items = [];
  const seenKeys = new Set();
  let filesChecked = 0;

  /** @param {any} item */
  const pushItem = (item) => {
    if (!item?.key) return;
    const safeKey = String(item.key);
    if (seenKeys.has(safeKey)) return;
    seenKeys.add(safeKey);
    const rawRel = item.relPath || (item.path ? toPosixRelPath(item.path, absCwd) : null);
    const safeItem = {
      ...item,
      key: safeKey,
      title: redactSecretsText(String(item.title || '')),
      detail: redactSecretsText(String(item.detail || '')),
      subtitle: item.subtitle ? redactSecretsText(String(item.subtitle)) : null,
      relPath: rawRel ? redactSecretsText(String(rawRel)) : null,
      line: Number.isInteger(item.line) && item.line > 0 ? item.line : null,
    };
    // Keep the hidden annotation path (see `redactManifestItems`): the spread above drops non-enumerable fields.
    if (typeof item.annotationPath === 'string') {
      Object.defineProperty(safeItem, 'annotationPath', { value: item.annotationPath, enumerable: false });
    }
    items.push(safeItem);
  };

  // ── 1. Project Instruction Files (repo-only) ──────────────────────────────
  const budget = auditRulesBudget({
    homeDir: null,
    cwd: absCwd,
    includeGlobal: false,
    tokenWarnThreshold: DEFAULT_STARTUP_TOKEN_WARN,
    tokenErrorThreshold: DEFAULT_STARTUP_TOKEN_ERROR,
  });

  // 1a. Legacy .cursorrules deprecation
  for (const dep of budget.deprecatedRules) {
    const rel = toPosixRelPath(dep.path, absCwd);
    pushItem({
      key: `instruction-hygiene:deprecated-cursorrules:${hashKeyToken(normalizeFsPath(dep.path))}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Deprecated legacy ${dep.fileName}`,
      subtitle: 'deprecated',
      detail: `${rel} uses the deprecated legacy .cursorrules format. Migrate rules to .cursor/rules/*.mdc with YAML frontmatter (description, globs, alwaysApply).`,
      harness: 'cursor',
      path: dep.path,
      relPath: rel,
      line: 1,
      sizeBytes: 0,
    });
  }

  // 1b. Startup token budget thresholds: rules chain + auto-invocable repo skill descriptions (#742)
  const workspaceSkills = collectWorkspaceSkills({ cwd: absCwd, containmentRoots });
  const skillCopies = workspaceSkills.skills;
  const skillBudget = computeSkillContextBudget({
    rulesBudget: budget,
    skills: skillCopies,
    tokenWarnThreshold: DEFAULT_STARTUP_TOKEN_WARN,
    tokenErrorThreshold: DEFAULT_STARTUP_TOKEN_ERROR,
  });
  const rulesByHarness = new Map(budget.harnesses.map((h) => [h.harnessId, h]));
  for (const sh of skillBudget.harnesses) {
    if (sh.status === 'ok') continue;
    const h = rulesByHarness.get(sh.harnessId) || { totalFiles: 0, totalLines: 0, totalBytes: 0, files: [] };
    const primaryFile = h.files[0];
    const rel = primaryFile ? toPosixRelPath(primaryFile.path, absCwd) : null;
    const total = sh.alwaysLoaded.totalTokens;
    const skillTok = sh.alwaysLoaded.skillDescriptionTokens;
    const skillNote = skillTok > 0 ? `, plus ${sh.alwaysLoaded.skillCount} auto-invocable skill description(s) (~${skillTok} tokens)` : '';
    pushItem({
      key: `instruction-size:startup-budget:${sh.harnessId}`,
      kind: 'instruction-size',
      severity: sh.status === 'error' ? 'error' : 'warn',
      title: `Startup instruction budget high for ${sh.harness} (~${total} tokens)`,
      subtitle: `${h.totalFiles} file(s)${skillTok > 0 ? ` + ${sh.alwaysLoaded.skillCount} skill(s)` : ''} · ~${total} tok`,
      detail: `${sh.harness} loads ${h.totalFiles} startup instruction file(s) totaling ${h.totalLines} lines (${h.totalBytes} bytes, ~${sh.alwaysLoaded.rulesTokens} tokens)${skillNote}, exceeding the ${sh.status === 'error' ? DEFAULT_STARTUP_TOKEN_ERROR : DEFAULT_STARTUP_TOKEN_WARN} token budget threshold.`,
      harness: sh.harnessId,
      path: primaryFile?.path || null,
      relPath: rel,
      line: 1,
      sizeBytes: h.totalBytes,
    });
  }

  // 1c. Duplicate paragraphs across project instruction files
  for (const dup of budget.duplicateParagraphs.slice(0, 10)) {
    const relFiles = dup.files.map((f) => toPosixRelPath(f, absCwd));
    pushItem({
      ...buildDuplicateParagraphFinding(dup, (f) => toPosixRelPath(f, absCwd)),
      key: `instruction-hygiene:duplicate-paragraph:${dup.hash}`,
      kind: 'instruction-hygiene',
      subtitle: `${dup.classification} · ${relFiles.slice(0, 2).join(' & ')}`,
      harness: null,
      path: dup.files[0] || null,
      relPath: relFiles[0] || null,
      line: dup.occurrences[0]?.lineStart || 1,
      sizeBytes: dup.charLength,
    });
  }

  // Shared repo-confined instruction inventory (covers every file discovered by budget + nested rules + overrides/locals)
  /** @type {Array<{ absPath: string, relPath: string, harness: string, format: string, checkImports?: boolean }>} */
  const instructionTargets = [
    { absPath: path.join(absCwd, 'AGENTS.md'), relPath: 'AGENTS.md', harness: 'codex', format: 'agents-md' },
    { absPath: path.join(absCwd, 'AGENTS.override.md'), relPath: 'AGENTS.override.md', harness: 'codex', format: 'agents-md' },
    { absPath: path.join(absCwd, 'CLAUDE.md'), relPath: 'CLAUDE.md', harness: 'claude', format: 'claude-md', checkImports: true },
    { absPath: path.join(absCwd, '.claude', 'CLAUDE.md'), relPath: '.claude/CLAUDE.md', harness: 'claude', format: 'claude-md', checkImports: true },
    { absPath: path.join(absCwd, 'CLAUDE.local.md'), relPath: 'CLAUDE.local.md', harness: 'claude', format: 'local-md', checkImports: true },
    { absPath: path.join(absCwd, 'AGENTS.local.md'), relPath: 'AGENTS.local.md', harness: 'codex', format: 'local-md' },
    { absPath: path.join(absCwd, 'GEMINI.md'), relPath: 'GEMINI.md', harness: 'gemini', format: 'gemini-md', checkImports: true },
    { absPath: path.join(absCwd, 'GEMINI.local.md'), relPath: 'GEMINI.local.md', harness: 'gemini', format: 'local-md', checkImports: true },
    { absPath: path.join(absCwd, '.cursorrules'), relPath: '.cursorrules', harness: 'cursor', format: 'cursorrules' },
    { absPath: path.join(absCwd, '.github', 'copilot-instructions.md'), relPath: '.github/copilot-instructions.md', harness: 'copilot', format: 'copilot-instructions' },
    { absPath: path.join(absCwd, '.windsurfrules'), relPath: '.windsurfrules', harness: 'windsurf', format: 'windsurfrules' },
  ];

  for (const item of collectBoundedRuleDirFiles(path.join(absCwd, '.cursor', 'rules'), /\.mdc$/i, { allowedRoots: containmentRoots })) {
    instructionTargets.push({
      absPath: item.absPath,
      relPath: `.cursor/rules/${item.relPosix}`,
      harness: 'cursor',
      format: 'cursor-mdc',
    });
  }
  for (const item of collectBoundedRuleDirFiles(path.join(absCwd, '.claude', 'rules'), /\.md$/i, { allowedRoots: containmentRoots })) {
    instructionTargets.push({
      absPath: item.absPath,
      relPath: `.claude/rules/${item.relPosix}`,
      harness: 'claude',
      format: 'claude-rule',
      checkImports: true,
    });
  }

  const clineAbs = path.join(absCwd, '.clinerules');
  const clineSt = lstatSafe(clineAbs);
  if (clineSt && clineSt.isFile()) {
    instructionTargets.push({ absPath: clineAbs, relPath: '.clinerules', harness: 'cline', format: 'clinerules' });
  } else if (clineSt && !clineSt.isSymbolicLink() && clineSt.isDirectory()) {
    for (const item of collectBoundedRuleDirFiles(clineAbs, /\.md$/i, { allowedRoots: containmentRoots })) {
      instructionTargets.push({
        absPath: item.absPath,
        relPath: `.clinerules/${item.relPosix}`,
        harness: 'cline',
        format: 'clinerules-dir',
      });
    }
  }

  // Also include any repo-contained ancestor startup files discovered by `auditRulesBudget` (e.g. parent AGENTS.md for `--cwd packages/app`)
  const targetPathSet = new Set(instructionTargets.map((t) => normalizeFsPath(t.absPath)));
  for (const h of budget.harnesses) {
    for (const bf of h.files) {
      if (bf.scope !== 'ancestor') continue;
      const normBf = normalizeFsPath(bf.path);
      if (!normBf || targetPathSet.has(normBf)) continue;
      if (!containmentRoots.some((r) => isPathInsideDir(bf.path, r))) continue;
      targetPathSet.add(normBf);
      instructionTargets.push({
        absPath: bf.path,
        relPath: toPosixRelPath(bf.path, absContainmentRoot),
        harness: h.harnessId,
        format: bf.format || 'agents-md',
        checkImports: h.harnessId === 'claude' || h.harnessId === 'gemini',
      });
    }
  }

  /** @type {Map<string, ReturnType<typeof readRepoFileSafe>>} */
  const siblingInstructionMap = new Map();
  const SIBLING_KEEP_SET = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);
  /** @type {Map<string, ReturnType<typeof readRepoFileSafe>>} */
  const importReadCache = new Map();
  let importCacheBytes = 0;
  const scannedImportCanonSet = new Set();
  const claudeReachableCanon = new Set();
  const geminiReachableCanon = new Set();
  /** @type {Map<string, number>} */
  const sharedValidatedMinHop = new Map();
  /** @type {Map<string, Set<string>>} */
  const importGraphChildren = new Map();
  let totalImportVisits = 0;
  let totalImportDirectives = 0;
  let importValidationTruncated = false;

  /**
   * Propagate transitive reachability from an already-validated import node into a root's
   * reachable canonical set without re-reading disk or spending visit budget.
   *
   * @param {string} startCanon
   * @param {number} startHop
   * @param {Set<string>} reachableSet
   */
  const propagateImportReachability = (startCanon, startHop, reachableSet) => {
    /** @type {Array<[string, number]>} */
    const queue = [[startCanon, startHop]];
    const seen = new Set([startCanon]);
    while (queue.length > 0) {
      const [node, nodeHop] = /** @type {[string, number]} */ (queue.shift());
      reachableSet.add(node);
      if (nodeHop >= MAX_BUDGET_IMPORT_HOPS) continue;
      const children = importGraphChildren.get(node);
      if (!children) continue;
      for (const child of children) {
        if (!seen.has(child)) {
          seen.add(child);
          queue.push([child, nodeHop + 1]);
        }
      }
    }
  };

  for (const target of instructionTargets) {
    const res = readRepoFileSafe(target.absPath, containmentRoots, CLAUDE_MD_MAX_BYTES);
    if (res.status === 'absent') continue;
    filesChecked++;
    if (SIBLING_KEEP_SET.has(target.relPath)) {
      siblingInstructionMap.set(target.relPath, res);
    }

    if (res.status === 'escape') {
      pushItem({
        key: `instruction-hygiene:escape:${hashKeyToken(normalizeFsPath(target.absPath))}`,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Instruction file resolves outside repository: ${target.relPath}`,
        subtitle: 'symlink escape',
        detail: `${target.relPath} resolves outside the repository boundary or targets a protected path and was not read.`,
        harness: target.harness,
        path: target.absPath,
        relPath: target.relPath,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    if (res.status === 'unreadable') {
      pushItem({
        key: `instruction-hygiene:unreadable:${hashKeyToken(normalizeFsPath(target.absPath))}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Unable to read instruction file: ${target.relPath}`,
        subtitle: 'unreadable',
        detail: `${target.relPath} exists but could not be opened for reading; check file permissions.`,
        harness: target.harness,
        path: target.absPath,
        relPath: target.relPath,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    if (res.status === 'oversized') {
      pushItem({
        key: `instruction-size:oversized:${hashKeyToken(normalizeFsPath(target.absPath))}`,
        kind: 'instruction-size',
        severity: 'error',
        title: `Oversized instruction file (>4 MiB): ${target.relPath}`,
        subtitle: `${res.sizeBytes} bytes`,
        detail: `${target.relPath} exceeds 4 MiB (${res.sizeBytes} bytes) and will be skipped or truncated by coding harnesses.`,
        harness: target.harness,
        path: target.absPath,
        relPath: target.relPath,
        line: 1,
        sizeBytes: res.sizeBytes,
      });
      continue;
    }

    if (res.hasNul) {
      pushItem({
        key: `instruction-hygiene:nul:${hashKeyToken(normalizeFsPath(target.absPath))}`,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Corrupt instruction file (NUL bytes): ${target.relPath}`,
        subtitle: 'NUL bytes (0x00)',
        detail: `${target.relPath} contains NUL (0x00) bytes and may be binary or corrupted.`,
        harness: target.harness,
        path: target.absPath,
        relPath: target.relPath,
        line: 1,
        sizeBytes: res.sizeBytes,
      });
      continue;
    }

    if (isCollapsedSingleLineMd(res.text, res.sizeBytes)) {
      pushItem({
        key: `instruction-hygiene:collapsed:${hashKeyToken(normalizeFsPath(target.absPath))}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Collapsed single-line Markdown: ${target.relPath}`,
        subtitle: '1 line',
        detail: `${target.relPath} is ${res.sizeBytes} bytes on a single line with Markdown markers; restore line breaks so harnesses parse headings and rules cleanly.`,
        harness: target.harness,
        path: target.absPath,
        relPath: target.relPath,
        line: 1,
        sizeBytes: res.sizeBytes,
      });
    }

    if (target.format === 'cursor-mdc') {
      const fm = parseMdcFrontmatter(res.text);
      if (fm.unclosed) {
        pushItem({
          key: `instruction-hygiene:mdc-frontmatter:${hashKeyToken(normalizeFsPath(target.absPath))}`,
          kind: 'instruction-hygiene',
          severity: 'warn',
          title: `Unclosed YAML frontmatter in ${target.relPath}`,
          subtitle: 'missing closing ---',
          detail: `${target.relPath} starts with "---" but lacks a closing "---" frontmatter delimiter.`,
          harness: 'cursor',
          path: target.absPath,
          relPath: target.relPath,
          line: 1,
          sizeBytes: res.sizeBytes,
        });
      }
    }

    // Secret scan on project instruction file
    for (const secretItem of scanTextForHardcodedSecrets(res.text, target.absPath, target.relPath, target.harness)) {
      pushItem(secretItem);
    }

    // Validate @imports strictly inside repo containment boundary (zero home reads, bounded traversal work!)
    if (target.checkImports) {
      const targetReachableSet =
        target.relPath === 'CLAUDE.md'
          ? claudeReachableCanon
          : target.relPath === 'GEMINI.md'
            ? geminiReachableCanon
            : null;
      /**
       * @param {string} srcAbs
       * @param {string} srcRel
       * @param {string} srcCanon
       * @param {string} text
       * @param {number} hop
       * @param {Set<string>} stack
       */
      const checkImportsRecursive = (srcAbs, srcRel, srcCanon, text, hop, stack) => {
        const srcHash = hashKeyToken(normalizeFsPath(srcAbs));
        const imports = extractMarkdownAtImports(text);
        const emitTruncated = (impLine, limitCount, unitLabel) => {
          if (importValidationTruncated) return;
          importValidationTruncated = true;
          pushItem({
            key: 'instruction-hygiene:import-truncated',
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import validation truncated after ${limitCount} ${unitLabel}`,
            subtitle: 'coverage truncated',
            detail: `@import traversal stopped after reaching the ${limitCount}-${unitLabel.replace(/s$/, '')} limit at ${srcRel}:${impLine}; remaining imported files were not validated or secret-scanned.`,
            harness: target.harness,
            path: srcAbs,
            relPath: srcRel,
            line: impLine,
            sizeBytes: 0,
          });
        };

        for (const imp of imports) {
          if (totalImportDirectives >= MAX_TOTAL_IMPORT_DIRECTIVES) {
            emitTruncated(imp.line, MAX_TOTAL_IMPORT_DIRECTIVES, 'directives');
            return;
          }
          totalImportDirectives++;
          const specHash = hashKeyToken(imp.spec);

          if (isRemoteOrWslUncPath(imp.spec)) {
            pushItem({
              key: `instruction-hygiene:import-remote:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'error',
              title: `Remote/UNC @import rejected in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} references remote/UNC @import "${imp.raw}", which is disallowed.`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }
          if (imp.spec.startsWith('~/')) {
            pushItem({
              key: `instruction-hygiene:import-home:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `Non-portable home-relative @import in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} references "${imp.raw}" outside the repository; repo-only CI audits cannot rely on machine-local home files.`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }
          const resolvedCand =
            path.isAbsolute(imp.spec) || /^[A-Za-z]:[\\/]/.test(imp.spec)
              ? path.resolve(imp.spec)
              : path.resolve(path.dirname(srcAbs), imp.spec);

          if (!containmentRoots.some((r) => isPathInsideDir(resolvedCand, r))) {
            pushItem({
              key: `instruction-hygiene:import-escape:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'error',
              title: `@import escapes repository root in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} references "${imp.raw}" which resolves outside the repository root.`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }

          const localRes = resolveLocalPathSafe(resolvedCand, { rejectProtectedAuth: true });
          if (!localRes.ok || !localRes.path) {
            const isEscape = localRes.reason === 'protected-auth' || localRes.reason === 'remote-unc';
            pushItem({
              key: `instruction-hygiene:import-missing:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: isEscape ? 'error' : 'warn',
              title: `Broken @import in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} references "${imp.raw}" which could not be resolved (${localRes.reason || 'not found'}).`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }

          if (!containmentRoots.some((r) => isPathInsideDir(localRes.path, r))) {
            pushItem({
              key: `instruction-hygiene:import-sym-escape:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'error',
              title: `@import symlink escapes repository root in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} references "${imp.raw}" whose target resolves outside the repository.`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }

          if (!localRes.isFile) {
            const childRel = toPosixRelPath(localRes.path, absCwd);
            const kindDesc = localRes.isDirectory ? 'a directory' : 'not a regular file';
            pushItem({
              key: `instruction-hygiene:import-not-file:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `Imported path is ${kindDesc}, not scanned: ${childRel}`,
              subtitle: localRes.isDirectory ? 'directory' : 'not a file',
              detail: `${srcRel}:${imp.line} references "${imp.raw}" (${childRel}), which is ${kindDesc} and was not validated or secret-scanned.`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }

          const canon = normalizeFsPath(localRes.path);
          if (stack.has(canon)) {
            pushItem({
              key: `instruction-hygiene:import-cycle:${srcHash}:${hashKeyToken(canon)}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `Circular @import detected in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} creates a circular @import cycle via "${imp.raw}".`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }

          if (hop + 1 > MAX_BUDGET_IMPORT_HOPS) {
            pushItem({
              key: `instruction-hygiene:import-depth:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `@import chain exceeds ${MAX_BUDGET_IMPORT_HOPS}-hop limit in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} exceeds the ${MAX_BUDGET_IMPORT_HOPS}-hop recursive @import depth limit at "${imp.raw}".`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
            continue;
          }

          let childSet = importGraphChildren.get(srcCanon);
          if (!childSet) {
            childSet = new Set();
            importGraphChildren.set(srcCanon, childSet);
          }
          childSet.add(canon);

          const prevMinHop = sharedValidatedMinHop.get(canon);
          if (prevMinHop !== undefined && prevMinHop <= hop + 1) {
            if (targetReachableSet) {
              propagateImportReachability(canon, hop + 1, targetReachableSet);
            }
            continue;
          }

          if (totalImportVisits >= MAX_TOTAL_IMPORT_VISITS) {
            emitTruncated(imp.line, MAX_TOTAL_IMPORT_VISITS, 'visits');
            return;
          }
          totalImportVisits++;
          sharedValidatedMinHop.set(canon, hop + 1);
          if (targetReachableSet) {
            targetReachableSet.add(canon);
          }

          let childRead = importReadCache.get(canon);
          if (!childRead) {
            childRead = readRepoFileSafe(localRes.path, containmentRoots, MAX_PROJECT_FILE_BYTES);
            const cost = childRead.status === 'ok' ? Buffer.byteLength(childRead.text, 'utf8') : 0;
            if (importCacheBytes + cost <= MAX_IMPORT_CACHE_BYTES) {
              importReadCache.set(canon, childRead);
              importCacheBytes += cost;
            }
          }
          const childRel = toPosixRelPath(localRes.path, absCwd);
          if (childRead.status === 'oversized') {
            pushItem({
              key: `instruction-size:import-oversized:${hashKeyToken(canon)}`,
              kind: 'instruction-size',
              severity: 'warn',
              title: `Imported file oversized (>512 KiB), not scanned: ${childRel}`,
              subtitle: `${childRead.sizeBytes} bytes`,
              detail: `${childRel} (imported from ${srcRel}:${imp.line}) exceeds the 512 KiB project audit limit (${childRead.sizeBytes} bytes) and was not validated or secret-scanned.`,
              harness: target.harness,
              path: localRes.path,
              relPath: childRel,
              line: 1,
              sizeBytes: childRead.sizeBytes,
            });
          } else if (childRead.status === 'unreadable') {
            pushItem({
              key: `instruction-hygiene:import-unreadable:${hashKeyToken(canon)}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `Imported file unreadable, not scanned: ${childRel}`,
              subtitle: 'unreadable',
              detail: `${childRel} (imported from ${srcRel}:${imp.line}) could not be opened for reading and was not validated or secret-scanned; check file permissions.`,
              harness: target.harness,
              path: localRes.path,
              relPath: childRel,
              line: 1,
              sizeBytes: 0,
            });
          } else if (childRead.status === 'escape') {
            pushItem({
              key: `instruction-hygiene:import-sym-escape:${srcHash}:${imp.line}:${specHash}`,
              kind: 'instruction-hygiene',
              severity: 'error',
              title: `@import symlink escapes repository root in ${srcRel}`,
              subtitle: `line ${imp.line}`,
              detail: `${srcRel}:${imp.line} references "${imp.raw}" whose target resolves outside the repository.`,
              harness: target.harness,
              path: srcAbs,
              relPath: srcRel,
              line: imp.line,
              sizeBytes: 0,
            });
          } else if (childRead.status === 'ok') {
            if (!scannedImportCanonSet.has(canon)) {
              scannedImportCanonSet.add(canon);
              if (childRead.hasNul) {
                pushItem({
                  key: `instruction-hygiene:nul:${hashKeyToken(canon)}`,
                  kind: 'instruction-hygiene',
                  severity: 'error',
                  title: `Corrupt imported instruction file (NUL bytes): ${childRel}`,
                  subtitle: 'NUL bytes (0x00)',
                  detail: `${childRel} contains NUL (0x00) bytes and may be binary or corrupted.`,
                  harness: target.harness,
                  path: localRes.path,
                  relPath: childRel,
                  line: 1,
                  sizeBytes: childRead.sizeBytes,
                });
              } else {
                for (const secretItem of scanTextForHardcodedSecrets(childRead.text, localRes.path, childRel, target.harness)) {
                  pushItem(secretItem);
                }
              }
            }
            const nextStack = new Set(stack);
            nextStack.add(canon);
            checkImportsRecursive(localRes.path, childRel, canon, childRead.text, hop + 1, nextStack);
          }
        }
      };

      const startCanon = normalizeFsPath(res.realPath || target.absPath);
      const startStack = new Set([startCanon]);
      checkImportsRecursive(target.absPath, target.relPath, startCanon, res.text, 0, startStack);
    }
  }

  // 1d. Sibling drift (CLAUDE.md / GEMINI.md vs AGENTS.md)
  const agentsRead = siblingInstructionMap.get('AGENTS.md');
  const claudeRead = siblingInstructionMap.get('CLAUDE.md');
  const geminiRead = siblingInstructionMap.get('GEMINI.md');

  const agentsCanon = agentsRead?.realPath ? normalizeFsPath(agentsRead.realPath) : null;

  if (agentsRead?.status === 'ok' && claudeRead?.status === 'ok') {
    const sameFile = Boolean(agentsCanon && claudeRead.realPath && normalizeFsPath(claudeRead.realPath) === agentsCanon);
    const importsAgents =
      Boolean(agentsCanon && claudeReachableCanon.has(agentsCanon)) ||
      extractMarkdownAtImports(claudeRead.text).some((imp) => /^(?:\.\/)?AGENTS\.md$/i.test(imp.spec));
    const claudeOptInAgents = repoClaudeSettingsReadAgents(absCwd, containmentRoots);
    if (!sameFile && !importsAgents && !claudeOptInAgents) {
      pushItem({
        key: `instruction-shadowing:claude-agents:${hashKeyToken(normalizeFsPath(path.join(absCwd, 'CLAUDE.md')))}`,
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: 'CLAUDE.md shadows AGENTS.md without @AGENTS.md import',
        missingAgentsImport: lstatSafe(path.join(absCwd, 'CLAUDE.md'))?.isFile() === true ? 'repo' : false,
        subtitle: 'sibling drift',
        detail: 'Both CLAUDE.md and AGENTS.md exist in the repository root, but CLAUDE.md does not @-import AGENTS.md. Add `@AGENTS.md` to CLAUDE.md to prevent instruction drift.',
        harness: 'claude',
        path: path.join(absCwd, 'CLAUDE.md'),
        relPath: 'CLAUDE.md',
        line: 1,
        sizeBytes: claudeRead.sizeBytes,
      });
    }
  }

  if (agentsRead?.status === 'ok' && geminiRead?.status === 'ok') {
    const sameFile = Boolean(agentsCanon && geminiRead.realPath && normalizeFsPath(geminiRead.realPath) === agentsCanon);
    const importsAgents =
      Boolean(agentsCanon && geminiReachableCanon.has(agentsCanon)) ||
      extractMarkdownAtImports(geminiRead.text).some((imp) => /^(?:\.\/)?AGENTS\.md$/i.test(imp.spec));
    const sameContent =
      agentsRead.text.replace(/\r\n/g, '\n').trim() === geminiRead.text.replace(/\r\n/g, '\n').trim();
    if (!sameFile && !importsAgents && !sameContent) {
      pushItem({
        key: `instruction-shadowing:gemini-agents:${hashKeyToken(normalizeFsPath(path.join(absCwd, 'GEMINI.md')))}`,
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: 'Diverged sibling instructions: AGENTS.md and GEMINI.md',
        subtitle: 'sibling drift',
        detail: 'AGENTS.md and GEMINI.md exist with different contents and GEMINI.md does not @-import AGENTS.md.',
        harness: 'gemini',
        path: path.join(absCwd, 'GEMINI.md'),
        relPath: 'GEMINI.md',
        line: 1,
        sizeBytes: geminiRead.sizeBytes,
      });
    }
  }

  // ── 2. Repo MCP & Agent Configs ───────────────────────────────────────────
  /** @type {Array<{ name: string, harnessId: string, scope: 'project', projectPath: string, configPath: string, enabled: boolean }>} */
  const repoMcpServers = [];
  const repoConfigTargets = REPO_MCP_CONFIG_TARGETS;
  const cwdDisabledMcpjson = readDisabledMcpjsonServers(absCwd, containmentRoots);

  for (const cfg of repoConfigTargets) {
    const absPath = path.join(absCwd, cfg.relPath);
    const readRes = readRepoFileSafe(absPath, containmentRoots, MAX_PROJECT_FILE_BYTES);
    if (readRes.status === 'absent') continue;
    filesChecked++;
    const cfgPathHash = hashKeyToken(normalizeFsPath(absPath));

    if (readRes.status === 'escape') {
      pushItem({
        key: `config-syntax:escape:${cfgPathHash}`,
        kind: 'config-syntax',
        severity: 'error',
        title: `Config file resolves outside repository: ${cfg.relPath}`,
        subtitle: 'symlink escape',
        detail: `${cfg.relPath} resolves outside the repository boundary or targets a protected path and was not read.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    if (readRes.status === 'unreadable') {
      pushItem({
        key: `config-syntax:unreadable:${cfgPathHash}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Unable to read config file: ${cfg.relPath}`,
        subtitle: 'unreadable',
        detail: `${cfg.relPath} exists but could not be opened for validation; check file permissions.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: 1,
        sizeBytes: 0,
      });
      continue;
    }

    if (readRes.status === 'oversized') {
      pushItem({
        key: `config-syntax:oversized:${cfgPathHash}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Oversized config file (>512 KiB): ${cfg.relPath}`,
        subtitle: `${readRes.sizeBytes} bytes`,
        detail: `${cfg.relPath} exceeds the 512 KiB project audit limit and was skipped.`,
        harness: cfg.harness,
        path: absPath,
        relPath: cfg.relPath,
        line: 1,
        sizeBytes: readRes.sizeBytes,
      });
      continue;
    }

    // Secret scan BEFORE syntax validation so broken JSON with secrets still flags secrets (zero-leak!)
    for (const secretItem of scanTextForHardcodedSecrets(readRes.text, absPath, cfg.relPath, cfg.harness)) {
      pushItem(secretItem);
    }

    // Syntax validation
    let parsedObj = null;
    if (cfg.format === 'json' || cfg.format === 'jsonc') {
      const val = validateProjectJson(readRes.text, cfg.format === 'jsonc');
      if (!val.valid) {
        pushItem({
          key: `config-syntax:${cfg.harness}:${cfgPathHash}`,
          kind: 'config-syntax',
          severity: 'error',
          title: `Invalid ${cfg.format.toUpperCase()}: ${cfg.relPath}`,
          subtitle: val.errorLine ? `line ${val.errorLine}` : cfg.format.toUpperCase(),
          detail: `${cfg.relPath} has a ${cfg.format.toUpperCase()} syntax error: ${val.errorMessage || 'parse error'}${val.errorLine ? ` (line ${val.errorLine})` : ''}.`,
          harness: cfg.harness,
          path: absPath,
          relPath: cfg.relPath,
          line: val.errorLine || 1,
          sizeBytes: readRes.sizeBytes,
        });
        continue;
      }
      parsedObj = val.parsed;
    } else if (cfg.format === 'toml') {
      const val = validateProjectToml(readRes.text);
      if (!val.valid) {
        pushItem({
          key: `config-syntax:${cfg.harness}:${cfgPathHash}`,
          kind: 'config-syntax',
          severity: 'error',
          title: `Invalid TOML: ${cfg.relPath}`,
          subtitle: val.errorLine ? `line ${val.errorLine}` : 'TOML',
          detail: `${cfg.relPath} has a TOML syntax error: ${val.errorMessage || 'parse error'}${val.errorLine ? ` (line ${val.errorLine})` : ''}.`,
          harness: cfg.harness,
          path: absPath,
          relPath: cfg.relPath,
          line: val.errorLine || 1,
          sizeBytes: readRes.sizeBytes,
        });
        continue;
      }
    }

    // MCP server validation (strictly repo-contained: zero UNC/external host probes!)
    if (cfg.isMcp) {
      const servers =
        cfg.format === 'toml'
          ? parseCodexTomlMcpEntries(readRes.text).map((s) => ({
              ...s,
              transport: !s.command && s.url ? 'http' : 'stdio',
            }))
          : extractRepoJsonMcpServers(parsedObj, cfg.harness);

      /**
       * Validate an explicit MCP local command or script path without probing remote UNC or external host paths.
       *
       * @param {string} rawToken
       * @param {string} srvName
       * @param {string} srvHash
       * @param {number} srvLine
       * @param {'command' | 'script'} role
       */
      const validateRepoMcpPath = (rawToken, srvName, srvHash, srvLine, role) => {
        if (isRemoteOrWslUncPath(rawToken)) {
          pushItem({
            key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:unc-${role}`,
            kind: 'mcp-broken',
            severity: 'error',
            title: `MCP server "${srvName}" uses disallowed remote/UNC ${role} path in ${cfg.relPath}`,
            subtitle: 'remote/UNC path',
            detail: `MCP server "${srvName}" in ${cfg.relPath} specifies a remote/UNC ${role} path, which is disallowed in repository MCP configs.`,
            harness: cfg.harness,
            path: absPath,
            relPath: cfg.relPath,
            line: srvLine,
            sizeBytes: 0,
          });
          return;
        }
        const isAbs = path.isAbsolute(rawToken) || /^[A-Za-z]:[\\/]/.test(rawToken);
        const targetAbs = isAbs ? path.resolve(rawToken) : path.resolve(absCwd, rawToken);
        if (!containmentRoots.some((r) => isPathInsideDir(targetAbs, r))) {
          // Do NOT probe host filesystem outside the repository; warn on non-portable external path
          pushItem({
            key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:ext-${role}`,
            kind: 'mcp-broken',
            severity: 'warn',
            title: `MCP server "${srvName}" references external ${role} path outside repository in ${cfg.relPath}`,
            subtitle: 'non-portable path',
            detail: `MCP server "${srvName}" in ${cfg.relPath} references a ${role} path outside the repository root; use a repo-relative path or PATH command for portable CI/team configs.`,
            harness: cfg.harness,
            path: absPath,
            relPath: cfg.relPath,
            line: srvLine,
            sizeBytes: 0,
          });
          return;
        }
        const resolved = resolveLocalPathSafe(targetAbs, { rejectProtectedAuth: true });
        if (!resolved.ok || !resolved.path) {
          pushItem({
            key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:missing-${role}`,
            kind: 'mcp-broken',
            severity: 'error',
            title: `MCP server "${srvName}" references missing ${role} in ${cfg.relPath}`,
            subtitle: `missing ${role}`,
            detail: `MCP server "${srvName}" in ${cfg.relPath} references ${role} "${rawToken}", which does not exist inside the repository.`,
            harness: cfg.harness,
            path: absPath,
            relPath: cfg.relPath,
            line: srvLine,
            sizeBytes: 0,
          });
          return;
        }
        if (!containmentRoots.some((r) => isPathInsideDir(resolved.path, r))) {
          pushItem({
            key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:sym-ext-${role}`,
            kind: 'mcp-broken',
            severity: 'error',
            title: `MCP server "${srvName}" ${role} symlink escapes repository in ${cfg.relPath}`,
            subtitle: 'symlink escape',
            detail: `MCP server "${srvName}" in ${cfg.relPath} references ${role} "${rawToken}" whose symlink target resolves outside the repository.`,
            harness: cfg.harness,
            path: absPath,
            relPath: cfg.relPath,
            line: srvLine,
            sizeBytes: 0,
          });
          return;
        }
        if (!resolved.isFile || (role === 'command' && !isExecutableFile(resolved.path, { isWin: platform === 'win32' }))) {
          pushItem({
            key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:unusable-${role}`,
            kind: 'mcp-broken',
            severity: 'error',
            title: `MCP server "${srvName}" ${role} is not ${role === 'command' ? 'an executable file' : 'a regular file'} in ${cfg.relPath}`,
            subtitle: resolved.isFile ? 'not executable' : 'not a file',
            detail: `MCP server "${srvName}" in ${cfg.relPath} references ${role} "${rawToken}", which is ${resolved.isFile ? 'not executable' : 'a directory or non-regular file'}.`,
            harness: cfg.harness,
            path: absPath,
            relPath: cfg.relPath,
            line: srvLine,
            sizeBytes: 0,
          });
        }
      };

      for (const srv of servers) {
        repoMcpServers.push({
          name: srv.name,
          harnessId: cfg.harness,
          scope: 'project',
          projectPath: absCwd,
          configPath: absPath,
          // A server that `.claude/settings*.json` disables must not satisfy an `hm.json` requirement.
          enabled: Boolean(srv.enabled) && !isDisabledMcpjsonServer(cfg, srv.name, cwdDisabledMcpjson),
        });
        if (!srv.enabled) continue;
        const srvLine = /** @type {any} */ (srv).line || 1;
        const srvHash = hashKeyToken(srv.name);

        if (srv.transport !== 'stdio') {
          let validUrl = false;
          if (srv.url) {
            try {
              const u = new URL(srv.url);
              validUrl = u.protocol === 'http:' || u.protocol === 'https:' || u.protocol === 'ws:' || u.protocol === 'wss:';
            } catch {
              validUrl = false;
            }
          }
          if (!validUrl) {
            pushItem({
              key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:url`,
              kind: 'mcp-broken',
              severity: 'error',
              title: `MCP server "${srv.name}" has missing or invalid URL in ${cfg.relPath}`,
              subtitle: srv.transport,
              detail: `MCP server "${srv.name}" in ${cfg.relPath} uses transport "${srv.transport}" without a valid http(s)/ws(s) URL.`,
              harness: cfg.harness,
              path: absPath,
              relPath: cfg.relPath,
              line: srvLine,
              sizeBytes: 0,
            });
          }
          continue;
        }

        if (!srv.command) {
          pushItem({
            key: `mcp-broken:${cfg.harness}:${cfgPathHash}:${srvHash}:cmd`,
            kind: 'mcp-broken',
            severity: 'error',
            title: `MCP server "${srv.name}" is missing a command in ${cfg.relPath}`,
            subtitle: 'stdio',
            detail: `MCP server "${srv.name}" in ${cfg.relPath} defines a stdio server without a command.`,
            harness: cfg.harness,
            path: absPath,
            relPath: cfg.relPath,
            line: srvLine,
            sizeBytes: 0,
          });
          continue;
        }

        if (isExplicitFilePathToken(srv.command)) {
          validateRepoMcpPath(srv.command, srv.name, srvHash, srvLine, 'command');
        } else {
          const cmdBase = path.basename(srv.command).toLowerCase();
          if (SCRIPT_RUNNERS.has(cmdBase) && srv.args.length > 0) {
            const firstPathArg = srv.args.find((arg) => isExplicitFilePathToken(arg));
            if (firstPathArg) {
              validateRepoMcpPath(firstPathArg, srv.name, srvHash, srvLine, 'script');
            }
          }

          if (platform === 'win32' && (cmdBase === 'npx' || cmdBase === 'npx.cmd')) {
            pushItem({
              key: `mcp-windows:${cfg.harness}:${cfgPathHash}:${srvHash}:npx`,
              kind: 'mcp-windows',
              severity: 'warn',
              title: `MCP server "${srv.name}" invokes bare npx on Windows in ${cfg.relPath}`,
              subtitle: 'Windows npx wrap',
              detail: `MCP server "${srv.name}" in ${cfg.relPath} runs "${srv.command}" directly. On Windows, wrap with \`"command": "cmd", "args": ["/c", "npx", ...]\` for reliable stdio spawning.`,
              harness: cfg.harness,
              path: absPath,
              relPath: cfg.relPath,
              line: srvLine,
              sizeBytes: 0,
            });
          }
        }
      }
    }
  }

  // ── 3. Git .gitignore Hygiene ─────────────────────────────────────────────
  throwIfAborted();
  const gitignore = await checkGitignoreLeaksAsync(absCwd, { gitBin, ...(signal ? { signal } : {}) });
  // An aborted Git subprocess resolves instead of throwing: never report its partial result.
  throwIfAborted();
  for (const item of gitignore.items) {
    pushItem(item);
  }

  // ── 4. Optional Project Manifest (`hm.json`) Validation (#298) ────────────
  // Strictly repo-only by default (zero host executable probes, zero HOME/HM_CONFIG_DIR reads).
  // Host harness & user-HOME MCP scans run ONLY with explicit caller opt-in (`includeHost: true`)
  // or when pre-scanned `harnesses` / `mcpServers` are explicitly supplied by the caller.
  const manifestDiscovery = discoverProjectManifest(absCwd, { gitRoot: repoInfo.gitRoot, platform });

  // Progressive-disclosure lint (#742): `skill-budget`, `skill-eager-load`, `skill-broken-reference`,
  // with `hm.json` `skills` limits when the manifest is valid.
  const skillLimits = resolveSkillLimits(manifestDiscovery.valid ? manifestDiscovery.manifest?.skills : null);
  for (const it of lintSkillDisclosure({
    skills: skillCopies,
    rulesBudget: budget,
    budget: skillBudget,
    limits: skillLimits,
    displayPath: (p) => toPosixRelPath(p, absCwd),
    scanTruncatedAt: workspaceSkills.truncated ? workspaceSkills.limit : null,
  })) {
    pushItem({ ...it, relPath: it.path ? toPosixRelPath(it.path, absCwd) : null, sizeBytes: 0 });
  }
  let projectManifestEval = {
    found: false,
    valid: true,
    status: 'absent',
    path: null,
    relPath: null,
    projectRoot: null,
    hostChecksSkipped: false,
    checks: {
      harnessesChecked: 0,
      harnessesMissing: 0,
      harnessesOutdated: 0,
      harnessesSkipped: 0,
      mcpsChecked: 0,
      mcpsMissing: 0,
      mcpsSkipped: 0,
      instructionsChecked: 0,
      instructionsMissing: 0,
    },
    items: /** @type {Array<any>} */ ([]),
  };

  if (manifestDiscovery.found) {
    filesChecked++;
    let resolvedHarnesses = Array.isArray(harnesses) ? harnesses : [];
    let resolvedEcoMcps = Array.isArray(mcpServers) ? mcpServers : [];
    const allowHostProbes = Boolean(includeHost);
    let skipHostHarnessCheck = harnesses === null && !allowHostProbes;
    let skipUserMcpCheck = mcpServers === null && !allowHostProbes;
    let harnessScanFailed = false;
    let userMcpScanFailed = false;

    if (manifestDiscovery.valid && manifestDiscovery.manifest) {
      const manifest = manifestDiscovery.manifest;
      // 1. Collect repo MCP configs from every directory between cwd and the Git/project root (cwd is already read).
      repoMcpServers.push(
        ...collectRepoMcpServersInChain(absCwd, {
          topDir: manifestDiscovery.gitRoot || repoInfo.gitRoot || manifestDiscovery.projectRoot,
          projectRoot: manifestDiscovery.projectRoot,
          containmentRoots,
          skipCwd: true,
        })
      );

      // 2. Host harness scanning requires explicit `includeHost: true` (never triggered automatically in repo-only CI!)
      if (allowHostProbes && harnesses === null && manifest.harnesses.length > 0) {
        skipHostHarnessCheck = false;
        throwIfAborted();
        try {
          const { scanHostHarnesses } = await import(SCANNER_MOD_URL.href);
          const { loadConfigReadOnly } = await import(CONFIG_MOD_URL.href);
          // Read-only config: the audit must never trigger legacy config/cache directory migrations.
          const scanRes = await scanHostHarnesses({
            skipCacheWrite: true,
            config: loadConfigReadOnly(),
            ...(signal ? { signal } : {}),
          });
          if (Array.isArray(scanRes?.harnesses)) resolvedHarnesses = scanRes.harnesses;
          else harnessScanFailed = true;
        } catch {
          harnessScanFailed = true;
        }
        // `scanHostHarnesses` returns an empty result on abort instead of throwing.
        throwIfAborted();
        if (harnessScanFailed) resolvedHarnesses = [];
      }

      // 3. User-HOME MCP scanning requires explicit `includeHost: true` AND only runs if repo MCPs didn't satisfy
      // Same match criteria as the evaluator (name + scope + harness), not the server name alone.
      // Project-scoped requirements count too: Claude keeps them in `~/.claude.json` under
      // `projects[<dir>].mcpServers`. The evaluator then drops host entries that belong to another project.
      const repoMcpCandidates = collectManifestMcpCandidates({ repoMcpServers });
      const needsUserMcpScan =
        allowHostProbes &&
        mcpServers === null &&
        manifest.mcp.some((req) => !isManifestMcpRequirementSatisfied(req, repoMcpCandidates));
      if (needsUserMcpScan) {
        skipUserMcpCheck = false;
        throwIfAborted();
        try {
          const { scanHarnessConfigsAndMcps } = await import(MCP_MOD_URL.href);
          const effHome = typeof homeDir === 'string' && homeDir.trim() ? homeDir : os.homedir();
          const appData =
            typeof homeDir === 'string' && homeDir.trim()
              ? path.join(effHome, 'AppData', 'Roaming')
              : process.env.APPDATA || path.join(effHome, 'AppData', 'Roaming');
          const localAppData =
            typeof homeDir === 'string' && homeDir.trim()
              ? path.join(effHome, 'AppData', 'Local')
              : process.env.LOCALAPPDATA || path.join(effHome, 'AppData', 'Local');
          const hermesHome = IS_WIN ? path.join(localAppData, 'hermes') : path.join(effHome, '.hermes');
          const ecoRes = scanHarnessConfigsAndMcps({
            home: effHome,
            appData,
            hermesHome,
            opts: { cwd: absCwd },
          });
          if (Array.isArray(ecoRes?.mcpServers)) resolvedEcoMcps = ecoRes.mcpServers;
          else userMcpScanFailed = true;
        } catch {
          userMcpScanFailed = true;
        }
        throwIfAborted();
        if (userMcpScanFailed) resolvedEcoMcps = [];
      }
    }

    projectManifestEval = evaluateProjectManifest({
      manifestResult: manifestDiscovery,
      cwd: absCwd,
      harnesses: resolvedHarnesses,
      repoMcpServers,
      ecosystemMcpServers: resolvedEcoMcps,
      skipHostHarnessCheck,
      skipUserMcpCheck,
      harnessScanFailed,
      userMcpScanFailed,
      platform,
    });
    for (const item of projectManifestEval.items) {
      pushItem(item);
    }
  }

  // ── 5. Effective Instruction Precedence Summary (#298) ────────────────────
  // Defaults to repo-only (`includeGlobal: false`) so `hm doctor --project` performs ZERO HOME reads.
  const effectiveRules = resolveEffectiveRules({
    cwd: absCwd,
    gitRoot: repoInfo.gitRoot,
    // No caller-supplied home: pass `undefined` so `resolveEffectiveRules` honors `CODEX_HOME` and `XDG_CONFIG_HOME`.
    homeDir: includeGlobalEffective ? (homeDir ?? undefined) : null,
    includeGlobal: Boolean(includeGlobalEffective),
  });

  // Deterministic sort: severity -> kind -> relPath -> line -> title
  items.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (PROJECT_KIND_RANK[a.kind] ?? 99) - (PROJECT_KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    const pDiff = String(a.relPath || '').localeCompare(String(b.relPath || ''));
    if (pDiff !== 0) return pDiff;
    const lDiff = (a.line || 0) - (b.line || 0);
    if (lDiff !== 0) return lDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  let errors = 0;
  let warnings = 0;
  let info = 0;
  /** @type {Record<string, number>} */
  const byKind = {};
  for (const it of items) {
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }

  const failed = effectiveFailOn === 'warn' ? errors > 0 || warnings > 0 : errors > 0;
  const exitCode = failed ? 1 : 0;

  throwIfAborted();
  return {
    mode: 'project',
    cwd: absCwd,
    gitRoot: repoInfo.gitRoot,
    format,
    ci: Boolean(ci),
    failOn: effectiveFailOn,
    ok: !failed,
    exitCode,
    summary: {
      total: items.length,
      errors,
      warnings,
      info,
      filesChecked,
      byKind,
    },
    items,
    budget,
    skillBudget,
    skillLimits,
    gitignore,
    projectManifest: {
      found: projectManifestEval.found,
      valid: projectManifestEval.valid,
      status: projectManifestEval.status,
      path: projectManifestEval.path,
      relPath: projectManifestEval.relPath,
      hostChecksSkipped: Boolean(projectManifestEval.hostChecksSkipped),
      checks: projectManifestEval.checks,
      errors: manifestDiscovery.errors,
    },
    effectiveRules,
  };
}

/**
 * Redact secrets while preserving `\r` characters so GitHub Actions `%0D` escaping stays exact.
 *
 * @param {string} raw
 * @returns {string}
 */
function redactPreservingCr(raw) {
  if (!raw.includes('\r')) return redactSecretsText(raw);
  let sentinel = '\uE000';
  let code = 0xe000;
  while (raw.includes(sentinel) && code < 0xe0ff) {
    code++;
    sentinel = String.fromCharCode(code);
  }
  const masked = raw.replace(/\r/g, sentinel);
  return redactSecretsText(masked).replaceAll(sentinel, '\r');
}

/**
 * Escape a GitHub Actions workflow command property value (`file`, `title`).
 * Per GitHub Actions toolkit spec: `%` -> `%25`, `\r` -> `%0D`, `\n` -> `%0A`, `:` -> `%3A`, `,` -> `%2C`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeGithubAnnotationProperty(value) {
  return redactPreservingCr(String(value ?? ''))
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A')
    .replace(/:/g, '%3A')
    .replace(/,/g, '%2C');
}

/**
 * Escape a GitHub Actions workflow command message body.
 * Per GitHub Actions toolkit spec: `%` -> `%25`, `\r` -> `%0D`, `\n` -> `%0A`.
 *
 * @param {unknown} value
 * @returns {string}
 */
export function escapeGithubAnnotationMessage(value) {
  return redactPreservingCr(String(value ?? ''))
    .replace(/%/g, '%25')
    .replace(/\r/g, '%0D')
    .replace(/\n/g, '%0A');
}

/**
 * Resolve an absolute file path strictly inside `absRoot` / `realRoot` to a POSIX relative path,
 * returning `null` if the path lies outside the root (never falls back to a bare basename).
 *
 * @param {string} absPath
 * @param {string | null} absRoot
 * @param {string | null} realRoot
 * @returns {string | null}
 */
function toStrictRepoRelPosix(absPath, absRoot, realRoot) {
  if (typeof absPath !== 'string' || !absPath.trim() || !absRoot) return null;
  const resolvedAbs = path.resolve(absPath);
  const tryRel = (target, base) => {
    const rel = path.relative(base, target);
    if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
      return null;
    }
    return rel.split(path.sep).join('/');
  };
  let rel = tryRel(resolvedAbs, absRoot);
  if (rel) return rel;
  if (realRoot) {
    rel = tryRel(resolvedAbs, realRoot);
    if (rel) return rel;
    const realParent = realpathSafe(path.dirname(resolvedAbs));
    if (realParent) {
      const viaRealParent = path.join(realParent, path.basename(resolvedAbs));
      rel = tryRel(viaRealParent, realRoot) || tryRel(viaRealParent, absRoot);
      if (rel) return rel;
    }
  }
  return null;
}

/**
 * Render diagnostic items as GitHub Actions workflow annotation lines (`::error` / `::warning`).
 * Resolves `file=` strictly relative to the enclosing Git repository root (falling back to `cwd`
 * only when not inside a Git repo) and omits `file=` whenever the path lies outside the repository.
 *
 * @param {Array<{ severity?: string, relPath?: string | null, path?: string | null, line?: number | null, title?: string, detail?: string }>} items
 * @param {{ cwd?: string, gitRoot?: string | null }} [opts]
 * @returns {string}
 */
export function formatProjectAuditGithub(items, { cwd, gitRoot } = {}) {
  const absCwd = typeof cwd === 'string' && cwd.trim() ? path.resolve(cwd) : null;
  let effectiveRoot = typeof gitRoot === 'string' && gitRoot.trim() ? path.resolve(gitRoot) : null;
  if (!effectiveRoot && absCwd) {
    const repo = findGitRepoRoot(absCwd);
    effectiveRoot = repo.isGitRepo && repo.gitRoot ? path.resolve(repo.gitRoot) : absCwd;
  }
  const realRoot = effectiveRoot ? realpathSafe(effectiveRoot) || effectiveRoot : null;

  /** @type {string[]} */
  const lines = [];
  for (const item of items || []) {
    const level = item.severity === 'error' ? 'error' : item.severity === 'warn' ? 'warning' : 'notice';
    let rel = null;
    // `hm.json` findings carry a redacted display `path` (`~/...`, `[REDACTED]`) that must never reach
    // `path.resolve`; their real location is the hidden `annotationPath`.
    const hiddenPath = /** @type {any} */ (item).annotationPath;
    if (typeof hiddenPath === 'string' && hiddenPath.trim()) {
      rel = toStrictRepoRelPosix(hiddenPath, effectiveRoot, realRoot);
      // A credential-shaped path gets no `file=`: the annotation must not print what the display path hides.
      if (rel && redactSecretsText(rel) !== rel) rel = null;
    } else if (typeof item.path === 'string' && item.path.trim()) {
      rel = toStrictRepoRelPosix(item.path, effectiveRoot, realRoot);
    } else if (typeof item.relPath === 'string' && item.relPath.trim()) {
      const rawRel = item.relPath.trim();
      if (effectiveRoot) {
        const baseForRel = absCwd || effectiveRoot;
        const resolvedRel =
          path.isAbsolute(rawRel) || /^[A-Za-z]:[\\/]/.test(rawRel)
            ? path.resolve(rawRel)
            : path.resolve(baseForRel, rawRel);
        rel = toStrictRepoRelPosix(resolvedRel, effectiveRoot, realRoot);
      } else {
        const posixRel = rawRel.replace(/\\/g, '/');
        const isAbs = posixRel.startsWith('/') || /^[A-Za-z]:\//.test(posixRel);
        const escapes =
          posixRel === '..' || posixRel.startsWith('../') || posixRel.includes('/../') || posixRel.endsWith('/..');
        if (!isAbs && !escapes) {
          rel = posixRel.replace(/^\.\//, '');
        }
      }
    }
    /** @type {string[]} */
    const props = [];
    if (rel) props.push(`file=${escapeGithubAnnotationProperty(rel)}`);
    if (rel && Number.isInteger(item.line) && item.line > 0) props.push(`line=${item.line}`);
    if (item.title) props.push(`title=${escapeGithubAnnotationProperty(item.title)}`);
    const meta = props.length > 0 ? ` ${props.join(',')}` : '';
    const msg = escapeGithubAnnotationMessage(item.detail || item.title || 'Project audit finding');
    lines.push(`::${level}${meta}::${msg}`);
  }
  return lines.join('\n');
}

/**
 * Render a project audit result as deterministic, `COLUMNS`-aware human-readable text.
 *
 * @param {Awaited<ReturnType<typeof runProjectDoctorAudit>>} audit
 * @param {{ cols?: number }} [opts]
 * @returns {string}
 */
export function formatProjectAuditText(audit, { cols = 100 } = {}) {
  /** @type {string[]} */
  const lines = [];
  const safeLine = (s) => sanitizeText(String(s ?? '')).replace(/[\r\n]+/g, ' ');
  // Directory names are repo-controlled: a credential-shaped name must not reach CI logs.
  const safePath = (s) => safeLine(redactSecretsText(String(s ?? '')));
  const header = audit.ci ? 'Harness Doctor — Project Audit (CI)' : 'Harness Doctor — Project Audit';
  lines.push('');
  lines.push(c.bold(c.cyan(header)));
  lines.push(c.gray(dividerLine(cols)));
  for (const l of wrapIndentedText(safePath(audit.cwd), cols, {
    indent: 2,
    continuationIndent: 4,
    prefix: `${c.gray('Target:')} `,
    preserveWhitespace: true,
  })) {
    lines.push(l);
  }
  if (audit.projectManifest?.found) {
    const pmStatus = audit.projectManifest.valid ? c.green('valid') : c.red('invalid');
    for (const l of wrapIndentedText(`${safePath(audit.projectManifest.relPath || 'hm.json')} (${pmStatus})`, cols, {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.gray('Manifest:')} `,
      preserveWhitespace: true,
    })) {
      lines.push(l);
    }
  }
  lines.push('');

  if (audit.items.length === 0) {
    for (const l of wrapIndentedText('No project instruction, MCP, .gitignore, or secret issues found.', cols, {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.green('All clean!')} `,
    })) {
      lines.push(l);
    }
  } else {
    const detailIndent = cols < 72 ? 4 : 11;
    const subIndent = detailIndent + 2;
    for (const item of audit.items) {
      const badge =
        item.severity === 'error'
          ? c.bold(c.red('[ERROR]'))
          : item.severity === 'warn'
            ? c.bold(c.yellow('[WARN] '))
            : c.bold(c.cyan('[INFO] '));
      const loc = item.relPath ? `${safeLine(item.relPath)}${item.line ? `:${item.line}` : ''}` : null;
      const titleLine = loc ? `${safeLine(item.title)} (${loc})` : safeLine(item.title);
      for (const l of wrapIndentedText(titleLine, cols, {
        indent: 2,
        continuationIndent: detailIndent,
        prefix: `${badge} `,
      })) {
        lines.push(l);
      }
      for (const l of wrapIndentedText(safeLine(item.detail), cols, {
        indent: subIndent,
        continuationIndent: subIndent,
        style: c.gray,
      })) {
        lines.push(l);
      }
    }
  }

  if (audit.gitignore.suggestedPatterns.length > 0) {
    lines.push('');
    for (const l of wrapIndentedText('Suggested .gitignore entries (read-only; not applied):', cols, {
      indent: 2,
      continuationIndent: 2,
      style: c.bold,
    })) {
      lines.push(l);
    }
    for (const pat of audit.gitignore.suggestedPatterns) {
      for (const l of wrapIndentedText(safeLine(pat), cols, {
        indent: 4,
        continuationIndent: 6,
        style: c.cyan,
        preserveWhitespace: true,
      })) {
        lines.push(l);
      }
    }
  }

  if (audit.effectiveRules && audit.effectiveRules.summary?.harnessesWithFiles > 0) {
    lines.push('');
    for (const l of wrapIndentedText('Effective Instruction Precedence:', cols, {
      indent: 2,
      continuationIndent: 2,
      style: c.bold,
    })) {
      lines.push(l);
    }
    for (const h of audit.effectiveRules.harnesses || []) {
      if (!h.hasFiles) continue;
      const winList = (h.winning || []).map((w) => safeLine(w.relPath || w.displayPath)).join(', ') || '(conditional only)';
      const notes = [];
      const addCount = (h.additive || []).length;
      const condCount = (h.conditional || []).length;
      const shadCount = (h.shadowed || []).length;
      if (addCount > 0) notes.push(`+${addCount} additive`);
      if (condCount > 0) notes.push(`${condCount} conditional`);
      if (shadCount > 0) notes.push(`${shadCount} shadowed`);
      const noteStr = notes.length > 0 ? ` (${notes.join(', ')})` : '';
      for (const l of wrapIndentedText(`${safeLine(h.harnessId)}: ${winList}${noteStr}`, cols, {
        indent: 4,
        continuationIndent: 6,
        style: c.gray,
      })) {
        lines.push(l);
      }
    }
  }

  lines.push('');
  const s = audit.summary;
  const statusTag = audit.ok ? c.green('PASS') : c.red('FAIL');
  for (const l of wrapIndentedText(
    `— ${s.errors} error(s), ${s.warnings} warning(s), ${s.info} info (${s.filesChecked} file(s) checked)`,
    cols,
    {
      indent: 2,
      continuationIndent: 4,
      prefix: `${c.bold('Summary:')} ${statusTag} `,
    }
  )) {
    lines.push(l);
  }
  lines.push('');
  return lines.join('\n');
}

/**
 * Serialize a project audit result as deterministic machine-readable JSON.
 *
 * @param {Awaited<ReturnType<typeof runProjectDoctorAudit>>} audit
 * @returns {string}
 */
export function formatProjectAuditJson(audit) {
  const rStr = (v) => (typeof v === 'string' ? redactSecretsText(v) : v);
  const payload = {
    schemaVersion: JSON_SCHEMA_VERSION,
    mode: audit.mode,
    cwd: rStr(audit.cwd),
    gitRoot: rStr(audit.gitRoot),
    ok: audit.ok,
    exitCode: audit.exitCode,
    failOn: audit.failOn,
    summary: audit.summary,
    items: audit.items.map((it) => ({
      key: it.key,
      kind: it.kind,
      severity: it.severity,
      title: rStr(it.title),
      subtitle: rStr(it.subtitle),
      detail: rStr(it.detail),
      harnessId: it.harness || null,
      file: rStr(it.relPath || null),
      line: it.line || null,
      ...(it.remediation ? { remediation: rStr(it.remediation) } : {}),
      ...(it.suggestedPattern ? { suggestedPattern: rStr(it.suggestedPattern) } : {}),
    })),
    projectManifest: audit.projectManifest
      ? {
          found: Boolean(audit.projectManifest.found),
          valid: Boolean(audit.projectManifest.valid),
          status: audit.projectManifest.status,
          file: rStr(audit.projectManifest.relPath || null),
          hostChecksSkipped: Boolean(audit.projectManifest.hostChecksSkipped),
          checks: audit.projectManifest.checks,
          errors: (audit.projectManifest.errors || []).map((e) => rStr(e)),
        }
      : { found: false, valid: true, status: 'absent', file: null, hostChecksSkipped: false, checks: null, errors: [] },
    effectiveRules: audit.effectiveRules || null,
    budget: {
      thresholds: audit.budget.thresholds,
      totals: audit.budget.totals,
      harnesses: (audit.budget.harnesses || []).map((h) => ({
        ...h,
        files: (h.files || []).map((f) => ({
          ...f,
          path: rStr(f.path),
          fileName: rStr(f.fileName),
          ...(f.importedFrom ? { importedFrom: rStr(f.importedFrom) } : {}),
        })),
      })),
      duplicateParagraphs: (audit.budget.duplicateParagraphs || []).map((d) => ({
        ...d,
        preview: rStr(d.preview),
        files: (d.files || []).map((f) => rStr(f)),
        occurrences: (d.occurrences || []).map((o) => ({ ...o, path: rStr(o.path) })),
      })),
      deprecatedRules: (audit.budget.deprecatedRules || []).map((d) => ({
        ...d,
        path: rStr(d.path),
        fileName: rStr(d.fileName),
        message: rStr(d.message),
      })),
    },
    ...(audit.skillBudget
      ? {
          skillBudget: {
            thresholds: audit.skillBudget.thresholds,
            totals: audit.skillBudget.totals,
            limits: audit.skillLimits || null,
            harnesses: audit.skillBudget.harnesses.map((h) => ({
              ...h,
              alwaysLoaded: {
                ...h.alwaysLoaded,
                skillImports: h.alwaysLoaded.skillImports.map((f) => ({ ...f, path: rStr(toPosixRelPath(f.path, audit.cwd)), fileName: rStr(f.fileName) })),
              },
              topOffenders: {
                alwaysLoaded: h.topOffenders.alwaysLoaded.map((o) => ({ ...o, name: rStr(o.name), path: o.path ? rStr(toPosixRelPath(o.path, audit.cwd)) : null })),
                onDemand: h.topOffenders.onDemand.map((o) => ({ ...o, name: rStr(o.name), path: o.path ? rStr(toPosixRelPath(o.path, audit.cwd)) : null })),
              },
            })),
          },
        }
      : {}),
    gitignore: {
      isGitRepo: audit.gitignore.isGitRepo,
      usedFallback: audit.gitignore.usedFallback,
      ...(audit.gitignore.fallbackReason ? { fallbackReason: rStr(audit.gitignore.fallbackReason) } : {}),
      suggestedPatterns: (audit.gitignore.suggestedPatterns || []).map((p) => rStr(p)),
      findings: (audit.gitignore.findings || []).map((f) => ({
        file: rStr(f.relPath),
        tracked: f.tracked,
        category: f.category,
        severity: f.severity,
        suggestedPattern: rStr(f.suggestedPattern),
      })),
    },
  };
  return JSON.stringify(payload, null, 2);
}
