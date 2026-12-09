// Effective instruction & config precedence resolver across Tier-1 harnesses (Issue #298)
// Strictly read-only, zero runtime dependencies, home-redacted display paths, bounded & containment-checked I/O.

import os from 'node:os';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from './fs-safe.js';
import { readFileBoundedSingleFd } from './diff.js';
import { redactSensitiveOutput } from './redaction.js';
import {
  advanceTomlMultilineState,
  isRemoteOrWslUncPath,
  parseTomlKeySegments,
  parseTomlStringArray,
  resolveLocalPathSafe,
  stripYamlScalar,
} from './ecosystem/shared.js';
import {
  MAX_BUDGET_IMPORT_HOPS,
  MAX_BUDGET_IMPORT_VISITS,
  collectBoundedRuleDirFiles,
  countRuleLines,
  extractMarkdownAtImports,
  hasPathScopedClaudeFrontmatter,
  parseMdcFrontmatter,
  resolveBudgetImportTarget,
} from './ecosystem/rules.js';

export const EFFECTIVE_HARNESS_DEFS = Object.freeze([
  Object.freeze({ id: 'claude', name: 'Claude Code' }),
  Object.freeze({ id: 'codex', name: 'OpenAI Codex CLI' }),
  Object.freeze({ id: 'gemini', name: 'Gemini CLI' }),
  Object.freeze({ id: 'opencode', name: 'OpenCode' }),
  Object.freeze({ id: 'cursor', name: 'Cursor' }),
  Object.freeze({ id: 'copilot', name: 'GitHub Copilot' }),
]);

const MAX_EFFECTIVE_FILE_BYTES = 512 * 1024; // 512 KiB bounded read
const MAX_CODEX_CONFIG_BYTES = 256 * 1024; // 256 KiB bounded TOML config read
const DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024; // 32 KiB Codex default
const MAX_ANCESTOR_HOPS = 16;
const MAX_FALLBACK_FILENAMES = 16;
// Harnesses that expand `@path` imports inside instruction files (same set as `auditRulesBudget`).
const IMPORT_HARNESS_IDS = new Set(['claude', 'gemini']);

/**
 * @typedef {'winning' | 'additive' | 'conditional' | 'shadowed'} EffectiveRuleStatus
 */

/**
 * @typedef {{
 *   rank: number,
 *   status: EffectiveRuleStatus,
 *   scope: 'cwd' | 'ancestor' | 'repo-root' | 'global',
 *   fileName: string,
 *   displayPath: string,
 *   relPath: string | null,
 *   chars: number,
 *   lines: number,
 *   bytes: number,
 *   truncated: boolean,
 *   reason: string,
 *   shadowedBy: string | null,
 *   loadedBytes?: number,
 *   budget?: 'full' | 'partial' | 'excluded',
 *   rejected?: boolean,
 *   importedFrom?: string,
 * }} EffectiveRuleFile
 */

/**
 * @typedef {{
 *   harnessId: string,
 *   harness: string,
 *   hasFiles: boolean,
 *   winning: EffectiveRuleFile[],
 *   additive: EffectiveRuleFile[],
 *   conditional: EffectiveRuleFile[],
 *   shadowed: EffectiveRuleFile[],
 *   files: EffectiveRuleFile[],
 *   projectDocMaxBytes?: number,
 *   fallbackFilenames?: string[],
 * }} EffectiveHarnessPrecedence
 */

/**
 * @typedef {{
 *   cwd: string,
 *   gitRoot: string | null,
 *   includeGlobal: boolean,
 *   harnesses: EffectiveHarnessPrecedence[],
 *   summary: {
 *     harnessesChecked: number,
 *     harnessesWithFiles: number,
 *     totalFiles: number,
 *     winningFiles: number,
 *     additiveFiles: number,
 *     conditionalFiles: number,
 *     shadowedFiles: number,
 *   },
 * }} EffectiveRulesResult
 */

/**
 * Bounded read-only enclosing Git root finder (zero subprocesses, never crosses tmpdir or user HOME).
 *
 * @param {string} startDir
 * @param {string | null} [homeDir]
 * @returns {{ isGitRepo: boolean, gitRoot: string | null }}
 */
function findEnclosingGitRoot(startDir, homeDir = null) {
  if (typeof startDir !== 'string' || !startDir.trim()) {
    return { isGitRepo: false, gitRoot: null };
  }
  const absStart = path.resolve(startDir);
  const normStart = normalizeFsPath(absStart);
  const normTmp = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmp = realpathSafe(os.tmpdir());
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;
  const resolvedHome = typeof homeDir === 'string' && homeDir.trim() ? path.resolve(homeDir) : null;
  const normHome = resolvedHome ? normalizeFsPath(resolvedHome) : null;

  let cur = absStart;
  for (let hop = 0; hop <= MAX_ANCESTOR_HOPS; hop++) {
    if (isRemoteOrWslUncPath(cur)) return { isGitRepo: false, gitRoot: null };
    const normCur = normalizeFsPath(cur);
    if (hop > 0) {
      if (
        normCur === normTmp ||
        (normRealTmp && normCur === normRealTmp) ||
        (normHome && normCur === normHome && normStart !== normHome)
      ) {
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
 * Redact text using `redactSensitiveOutput` across both logical and canonical `homeDir` prefixes.
 *
 * @param {string} text
 * @param {string | null} homeDir
 * @param {string | null} [realHomeDir]
 * @returns {string}
 */
function redactRuleText(text, homeDir, realHomeDir = null) {
  if (typeof text !== 'string' || !text) return '';
  let out = redactSensitiveOutput(text, homeDir ? { homeDir } : {});
  if (realHomeDir && realHomeDir !== homeDir) {
    out = redactSensitiveOutput(out, { homeDir: realHomeDir });
  }
  return out;
}

/**
 * Format an absolute path with user home prefix replaced by `~` and secret-redacted.
 *
 * @param {string | null | undefined} absPath
 * @param {string | null} homeDir
 * @param {string | null} [realHomeDir]
 * @returns {string}
 */
export function formatHomeRedactedPath(absPath, homeDir, realHomeDir = null) {
  if (typeof absPath !== 'string' || !absPath.trim()) return '';
  let out = path.resolve(absPath);
  const candidates = [];
  for (const h of [homeDir, realHomeDir]) {
    if (typeof h === 'string' && h.trim().length > 1) {
      const clean = path.resolve(h).replace(/[\\/]+$/, '');
      if (clean.length > 1 && !candidates.includes(clean)) {
        candidates.push(clean);
      }
    }
  }
  candidates.sort((a, b) => b.length - a.length);
  for (const h of candidates) {
    const cmpOut = IS_WIN ? out.toLowerCase() : out;
    const cmpHome = IS_WIN ? h.toLowerCase() : h;
    if (cmpOut === cmpHome) {
      out = '~';
      break;
    }
    if (cmpOut.startsWith(cmpHome + path.sep) || cmpOut.startsWith(cmpHome + '/')) {
      const rest = out.slice(h.length).replace(/\\/g, '/');
      out = `~${rest.startsWith('/') ? rest : `/${rest}`}`;
      break;
    }
  }
  return redactRuleText(out, homeDir, realHomeDir);
}

/**
 * Compute POSIX relative path under `baseDir`, or `null` if outside `baseDir`.
 *
 * @param {string} absPath
 * @param {string | null} baseDir
 * @returns {string | null}
 */
function toOptionalRelPosix(absPath, baseDir) {
  if (!absPath || !baseDir) return null;
  const rel = path.relative(path.resolve(baseDir), path.resolve(absPath));
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return null;
  }
  return rel.split(path.sep).join('/');
}

/**
 * Canonical path of a local directory, resolved component by component so a junction or symlink that points
 * at a remote/UNC/WSL share is rejected and never probed.
 *
 * @param {string | null | undefined} dir
 * @returns {string | null}
 */
function localRealpathSafe(dir) {
  if (typeof dir !== 'string' || !dir.trim() || isRemoteOrWslUncPath(dir)) return null;
  const resolved = resolveLocalPathSafe(path.resolve(dir), { rejectProtectedAuth: false });
  if (!resolved.ok || !resolved.path || isRemoteOrWslUncPath(resolved.path)) return null;
  return resolved.path;
}

/**
 * Build canonical containment roots (`[dir, realpath(dir)]`) for symlink-escape checks.
 * Remote/UNC/WSL directories and the filesystem root are never containment roots.
 *
 * @param {Array<string | null | undefined>} dirs
 * @returns {string[]}
 */
function buildCanonicalRoots(dirs) {
  /** @type {string[]} */
  const roots = [];
  const seen = new Set();
  for (const d of dirs) {
    if (typeof d !== 'string' || !d.trim() || isRemoteOrWslUncPath(d)) continue;
    const abs = path.resolve(d);
    if (isRemoteOrWslUncPath(abs) || path.dirname(abs) === abs) continue;
    const normAbs = normalizeFsPath(abs);
    if (!seen.has(normAbs)) {
      seen.add(normAbs);
      roots.push(abs);
    }
    const real = localRealpathSafe(abs);
    if (real && path.dirname(real) !== real) {
      const normReal = normalizeFsPath(real);
      if (!seen.has(normReal)) {
        seen.add(normReal);
        roots.push(real);
      }
    }
  }
  return roots;
}

/**
 * Collect ordered directory walk chain from `absCwd` upward to `gitRoot` (or bounded ancestor root).
 * In repo-only mode (`includeGlobal: false`) without a `.git` root, stops strictly at `absCwd` so it
 * can NEVER walk up into user HOME directories (Fix #6).
 *
 * @param {string} absCwd
 * @param {{ gitRoot: string | null, homeDir: string | null, includeGlobal: boolean, maxHops?: number }} opts
 * @returns {Array<{ dir: string, depth: number, scope: 'cwd' | 'ancestor' | 'repo-root', isGitRoot: boolean }>}
 */
function collectDirectoryChain(absCwd, { gitRoot, homeDir, includeGlobal, maxHops = MAX_ANCESTOR_HOPS }) {
  if (!includeGlobal && !gitRoot) {
    return [{ dir: absCwd, depth: 0, scope: 'cwd', isGitRoot: false }];
  }

  /** @type {Array<{ dir: string, depth: number, scope: 'cwd' | 'ancestor' | 'repo-root', isGitRoot: boolean }>} */
  const chain = [];
  const normStart = normalizeFsPath(absCwd);
  const normGit = gitRoot ? normalizeFsPath(gitRoot) : null;
  const normTmp = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmp = realpathSafe(os.tmpdir());
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;
  const resolvedHome = homeDir ? path.resolve(homeDir) : null;
  const normHome = resolvedHome ? normalizeFsPath(resolvedHome) : null;
  const realHome = localRealpathSafe(resolvedHome);
  const normRealHome = realHome ? normalizeFsPath(realHome) : null;

  let cur = absCwd;
  for (let hop = 0; hop <= maxHops; hop++) {
    if (isRemoteOrWslUncPath(cur)) break;
    const normCur = normalizeFsPath(cur);
    if (hop > 0) {
      if (
        normCur === normTmp ||
        (normRealTmp && normCur === normRealTmp) ||
        (normHome && normCur === normHome && normStart !== normHome) ||
        (normRealHome && normCur === normRealHome && normStart !== normRealHome)
      ) {
        break;
      }
    }
    const isGitRoot = Boolean(normGit && normCur === normGit);
    /** @type {'cwd' | 'ancestor' | 'repo-root'} */
    const scope = hop === 0 ? 'cwd' : isGitRoot ? 'repo-root' : 'ancestor';
    chain.push({ dir: cur, depth: hop, scope, isGitRoot });
    if (isGitRoot) break;
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return chain;
}

/**
 * Parse Copilot `.github/instructions/*.instructions.md` YAML frontmatter `applyTo` scalar.
 *
 * @param {string} rawText
 * @returns {string | null}
 */
function parseCopilotApplyTo(rawText) {
  if (typeof rawText !== 'string' || !rawText) return null;
  const clean = rawText.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] || '')) return null;
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return null;
  for (let i = 1; i < closeIdx; i++) {
    const m = /^applyTo[ \t]*:[ \t]*(.*)$/i.exec(lines[i]);
    if (!m) continue;
    const val = stripYamlScalar(m[1].trim());
    if (val) return val;
  }
  return null;
}

/**
 * Read optional Codex global config (`$CODEX_HOME/config.toml`) when `includeGlobal: true` to honor
 * `project_doc_fallback_filenames` and `project_doc_max_bytes` (Fix #10).
 * Strictly read-only, bounded, and confined to `codexRoots`.
 *
 * @param {string} codexHomeDir
 * @param {string[]} codexRoots
 * @param {string} [platform]
 * @returns {{ fallbackFilenames: string[], projectDocMaxBytes: number }}
 */
function readCodexGlobalDocSettings(codexHomeDir, codexRoots, platform = process.platform) {
  const defaults = { fallbackFilenames: /** @type {string[]} */ ([]), projectDocMaxBytes: DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES };
  if (!codexHomeDir || isRemoteOrWslUncPath(codexHomeDir)) return defaults;
  const cfgPath = path.join(codexHomeDir, 'config.toml');
  const resolved = resolveLocalPathSafe(cfgPath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.path || !resolved.isFile) return defaults;
  if (!codexRoots.some((r) => isPathInsideDir(resolved.path, r))) return defaults;
  const fdRead = readFileBoundedSingleFd(
    resolved.path,
    MAX_CODEX_CONFIG_BYTES,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!fdRead.ok || fdRead.truncated || !fdRead.text) return defaults;

  /** @type {string[]} */
  const fallbackFilenames = [];
  // Filenames are case-insensitive only on win32/darwin; Linux keeps `Team.md` and `team.md` distinct.
  const foldName = (name) => (platform === 'win32' || platform === 'darwin' ? name.toLowerCase() : name);
  const seen = new Set([foldName('AGENTS.override.md'), foldName('AGENTS.md')]);
  let projectDocMaxBytes = DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES;
  const lines = fdRead.text.split(/\r?\n/);
  /** @type {string | null} */
  let multilineDelim = null;
  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    // Lines inside a TOML multiline string (""" / ''') are string content, never settings.
    if (multilineDelim) {
      multilineDelim = advanceTomlMultilineState(rawLine, multilineDelim);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    // Stop at first TOML [table] header; Codex project_doc_* keys are top-level settings
    if (trimmed.startsWith('[')) break;

    // Bare, basic-quoted, and literal-quoted keys are all valid TOML: decode the key with the shared key parser.
    const assign = /^[ \t]*("(?:[^"\\]|\\.)*"|'[^']*'|[A-Za-z0-9_-]+)[ \t]*=/.exec(rawLine);
    const keySegs = assign ? parseTomlKeySegments(assign[1]) : null;
    const key = keySegs && keySegs.length === 1 ? keySegs[0] : null;
    const rhs = assign ? rawLine.slice(assign[0].length) : '';

    if (key === 'project_doc_fallback_filenames' && /^[ \t]*\[/.test(rhs)) {
      const openIdx = rawLine.indexOf('[', assign[0].length);
      const parsed = parseTomlStringArray(lines, i, openIdx + 1);
      if (parsed && Array.isArray(parsed.items)) {
        for (const item of parsed.items) {
          if (fallbackFilenames.length >= MAX_FALLBACK_FILENAMES) break;
          if (typeof item !== 'string') continue;
          const cleanName = item.trim();
          if (!cleanName || cleanName.length > 128) continue;
          if (/[\\/\x00-\x1f\x7f]/.test(cleanName) || cleanName === '.' || cleanName === '..') continue;
          const nameKey = foldName(cleanName);
          if (seen.has(nameKey)) continue;
          seen.add(nameKey);
          fallbackFilenames.push(cleanName);
        }
      }
      if (parsed && Number.isInteger(parsed.endLineIdx) && parsed.endLineIdx > i) {
        i = parsed.endLineIdx;
      }
      continue;
    }

    const maxBytesMatch = key === 'project_doc_max_bytes' ? /^[ \t]*(\d[\d_]*)[ \t]*(?:#.*)?$/.exec(rhs) : null;
    if (maxBytesMatch) {
      const parsedNum = Number(maxBytesMatch[1].replace(/_/g, ''));
      // 0 is a valid setting: it disables Codex project documents entirely.
      if (Number.isSafeInteger(parsedNum) && parsedNum >= 0 && parsedNum <= 64 * 1024 * 1024) {
        projectDocMaxBytes = parsedNum;
      }
      continue;
    }

    multilineDelim = advanceTomlMultilineState(rawLine, null);
  }

  return { fallbackFilenames, projectDocMaxBytes };
}

/**
 * Safely inspect a single candidate instruction file with bounded single-FD I/O AND strict
 * canonical root containment check BEFORE reading (Fix #5).
 *
 * @param {string} filePath
 * @param {{
 *   homeDir: string | null,
 *   realHomeDir: string | null,
 *   relBase: string | null,
 *   isGlobal: boolean,
 *   allowedRoots: string[],
 *   reportRejected?: boolean,
 *   metaCache?: Map<string, { chars: number, lines: number, bytes: number, truncated: boolean }> | null,
 * }} opts
 * @returns {{
 *   rejected?: boolean,
 *   absPath: string,
 *   realPath: string,
 *   canon: string,
 *   displayPath: string,
 *   relPath: string | null,
 *   text: string,
 *   chars: number,
 *   lines: number,
 *   bytes: number,
 *   truncated: boolean,
 * } | null}
 */
function inspectRuleFile(filePath, { homeDir, realHomeDir, relBase, isGlobal, allowedRoots, reportRejected = false, metaCache = null }) {
  if (typeof filePath !== 'string' || !filePath.trim() || isRemoteOrWslUncPath(filePath)) return null;
  if (!Array.isArray(allowedRoots) || allowedRoots.length === 0) return null;
  const resolved = resolveLocalPathSafe(filePath, { rejectProtectedAuth: true });
  // Enforce canonical containment BEFORE opening the file descriptor (blocks symlink escapes)
  const contained = Boolean(
    resolved.ok && resolved.path && resolved.isFile && allowedRoots.some((r) => isPathInsideDir(resolved.path, r))
  );
  if (!contained) {
    if (!reportRejected) return null;
    // Absent, dangling, or non-file targets are not loaded by the harness either: treat them as absent.
    if (resolved.ok ? !resolved.isFile : resolved.reason === 'not-found' || resolved.reason === 'broken-symlink') {
      return null;
    }
    // Probe the leaf only through a parent that resolves locally: a parent that is a link to a network share
    // (for example a `CODEX_HOME` junction to a UNC path) must never be contacted through `lstat`.
    const parentRes = resolveLocalPathSafe(path.dirname(path.resolve(filePath)), { rejectProtectedAuth: false });
    if (!parentRes.ok || !parentRes.path || isRemoteOrWslUncPath(parentRes.path)) return null;
    const linkStat = lstatSafe(filePath);
    if (!linkStat || !linkStat.isSymbolicLink()) return null;
    // A symlink that hm refuses to follow still occupies its slot for the harness: report it, never read its target.
    const rejectedRel = isGlobal ? null : toOptionalRelPosix(filePath, relBase);
    const absLink = path.resolve(filePath);
    return {
      rejected: true,
      absPath: absLink,
      realPath: absLink,
      canon: normalizeFsPath(absLink),
      displayPath: formatHomeRedactedPath(filePath, homeDir, realHomeDir),
      relPath: rejectedRel ? redactRuleText(rejectedRel, homeDir, realHomeDir) : null,
      text: '',
      chars: 0,
      lines: 0,
      bytes: 0,
      truncated: false,
    };
  }

  // One read per file identity: a second logical path to the same file reuses the metadata (text is not kept).
  const identityKey = resolved.identity
    ? `${resolved.identity.dev}:${resolved.identity.ino}`
    : normalizeFsPath(resolved.path);
  let meta = metaCache ? metaCache.get(identityKey) || null : null;
  let text = '';
  if (!meta) {
    const fdRead = readFileBoundedSingleFd(
      resolved.path,
      MAX_EFFECTIVE_FILE_BYTES,
      resolved.identity ? { expectedIdentity: resolved.identity } : null
    );
    if (!fdRead.ok) return null;
    text = fdRead.text || '';
    meta = { chars: text.length, lines: countRuleLines(text), bytes: fdRead.sizeBytes, truncated: Boolean(fdRead.truncated) };
    if (metaCache) metaCache.set(identityKey, meta);
  }
  const rawRel = isGlobal ? null : toOptionalRelPosix(filePath, relBase);
  return {
    absPath: path.resolve(filePath),
    realPath: resolved.path,
    canon: normalizeFsPath(resolved.path),
    displayPath: formatHomeRedactedPath(filePath, homeDir, realHomeDir),
    relPath: rawRel ? redactRuleText(rawRel, homeDir, realHomeDir) : null,
    text,
    ...meta,
  };
}

/**
 * @typedef {{
 *   scope: 'cwd' | 'ancestor' | 'repo-root' | 'global',
 *   dir: string,
 *   depth: number,
 *   tierLabel: string,
 *   slotKey: string | null,
 *   allowedRoots: string[],
 *   ruleKind?: 'claude-rule' | 'cursor-mdc' | 'copilot-scoped' | 'cursorrules' | 'fallback',
 *   deprecated?: boolean,
 *   fallback?: boolean,
 *   reportRejected?: boolean,
 *   files: Array<{ fileName: string, absPath: string }>,
 * }} CandidateTier
 */

/**
 * Build candidate tiers for a single harness in strict precedence order (highest precedence first).
 *
 * @param {string} harnessId
 * @param {Array<{ dir: string, depth: number, scope: 'cwd' | 'ancestor' | 'repo-root', isGitRoot: boolean }>} dirChain
 * @param {{
 *   includeGlobal: boolean,
 *   homeDir: string | null,
 *   xdgConfigHome: string | null,
 *   codexHomeDir: string | null,
 *   codexFallbackFilenames: string[],
 *   projectRootsFor: (dir: string) => string[],
 *   globalAllowedRoots: string[],
 *   codexAllowedRoots: string[],
 * }} opts
 * @returns {CandidateTier[]}
 */
function buildHarnessCandidateTiers(
  harnessId,
  dirChain,
  {
    includeGlobal,
    homeDir,
    xdgConfigHome,
    codexHomeDir,
    codexFallbackFilenames,
    projectRootsFor,
    globalAllowedRoots,
    codexAllowedRoots,
  }
) {
  /** @type {CandidateTier[]} */
  const tiers = [];

  const pushSingle = (node, fileName, tierLabel, extra = {}) => {
    tiers.push({
      scope: node.scope,
      dir: node.dir,
      depth: node.depth,
      tierLabel,
      slotKey: null,
      allowedRoots: node.scope === 'global' ? globalAllowedRoots : projectRootsFor(node.dir),
      ...extra,
      files: [{ fileName, absPath: path.join(node.dir, ...fileName.split('/')) }],
    });
  };

  const pushDirGlob = (node, relDir, extRe, tierLabel, extra = {}) => {
    const dirAbs = path.join(node.dir, ...relDir.split('/'));
    const allowedRoots = extra.allowedRoots || (node.scope === 'global' ? globalAllowedRoots : projectRootsFor(node.dir));
    if (allowedRoots.length === 0) return;
    const collected = collectBoundedRuleDirFiles(dirAbs, extRe, { allowedRoots });
    if (collected.length > 0) {
      tiers.push({
        scope: node.scope,
        dir: node.dir,
        depth: node.depth,
        tierLabel,
        slotKey: null,
        allowedRoots,
        ...extra,
        files: collected.map((c) => ({
          fileName: `${relDir}/${c.relPosix}`,
          absPath: c.absPath,
        })),
      });
    }
  };

  if (harnessId === 'claude') {
    // Claude loads CLAUDE.local.md, CLAUDE.md, .claude/CLAUDE.md, unconditional .claude/rules/*.md,
    // ancestor files, and user-global files additively (path-scoped .claude/rules/*.md are conditional).
    for (const node of dirChain) {
      pushSingle(node, 'CLAUDE.local.md', 'local override');
      pushSingle(node, 'CLAUDE.md', 'project instructions');
      pushSingle(node, '.claude/CLAUDE.md', 'dotdir instructions');
      pushDirGlob(node, '.claude/rules', /\.md$/i, 'modular .claude/rules', { ruleKind: 'claude-rule' });
    }
    if (includeGlobal && homeDir) {
      const gNode = { dir: homeDir, depth: 999, scope: /** @type {'global'} */ ('global') };
      pushSingle(gNode, '.claude/CLAUDE.md', 'user-global instructions');
      pushDirGlob(gNode, '.claude/rules', /\.md$/i, 'user-global rules', { ruleKind: 'claude-rule' });
    }
  } else if (harnessId === 'codex') {
    // Codex selects ONE file per directory (AGENTS.override.md > AGENTS.md > fallback filenames)
    // and loads selected files across directories + $CODEX_HOME additively.
    for (const node of dirChain) {
      const slotKey = `codex:dir:${normalizeFsPath(node.dir)}`;
      pushSingle(node, 'AGENTS.override.md', 'directory override', { slotKey, reportRejected: true });
      pushSingle(node, 'AGENTS.md', 'project instructions', { slotKey });
      for (const fb of codexFallbackFilenames) {
        pushSingle(node, fb, `Codex fallback (${fb})`, { slotKey, fallback: true, ruleKind: 'fallback' });
      }
    }
    if (includeGlobal && codexHomeDir) {
      const gNode = { dir: codexHomeDir, depth: 999, scope: /** @type {'global'} */ ('global') };
      const gSlot = 'codex:global';
      pushSingle(gNode, 'AGENTS.override.md', 'user-global override', {
        slotKey: gSlot,
        allowedRoots: codexAllowedRoots,
        reportRejected: true,
      });
      pushSingle(gNode, 'AGENTS.md', 'user-global instructions', { slotKey: gSlot, allowedRoots: codexAllowedRoots });
      for (const fb of codexFallbackFilenames) {
        pushSingle(gNode, fb, `user-global Codex fallback (${fb})`, {
          slotKey: gSlot,
          fallback: true,
          ruleKind: 'fallback',
          allowedRoots: codexAllowedRoots,
        });
      }
    }
  } else if (harnessId === 'gemini') {
    // Gemini loads GEMINI.local.md, GEMINI.md, .gemini/GEMINI.md, ancestors, and ~/.gemini/GEMINI.md additively.
    for (const node of dirChain) {
      pushSingle(node, 'GEMINI.local.md', 'local override');
      pushSingle(node, 'GEMINI.md', 'project instructions');
      pushSingle(node, '.gemini/GEMINI.md', 'dotdir instructions');
    }
    if (includeGlobal && homeDir) {
      const gNode = { dir: homeDir, depth: 999, scope: /** @type {'global'} */ ('global') };
      pushSingle(gNode, '.gemini/GEMINI.md', 'user-global instructions');
    }
  } else if (harnessId === 'opencode') {
    // OpenCode: same-dir AGENTS.md shadows CLAUDE.md fallback; global opencode/AGENTS.md shadows ~/.agents/AGENTS.md.
    // Distinct directory levels (cwd, repo-root, global) are loaded additively.
    for (const node of dirChain) {
      const slotKey = `opencode:dir:${normalizeFsPath(node.dir)}`;
      pushSingle(node, 'AGENTS.md', 'project instructions', { slotKey });
      pushSingle(node, 'CLAUDE.md', 'CLAUDE.md fallback', { slotKey, fallback: true, ruleKind: 'fallback' });
    }
    if (includeGlobal && homeDir) {
      const cfgBase = xdgConfigHome || path.join(homeDir, '.config');
      const gSlot = 'opencode:global';
      tiers.push({
        scope: 'global',
        dir: cfgBase,
        depth: 999,
        tierLabel: 'user-global instructions',
        slotKey: gSlot,
        allowedRoots: globalAllowedRoots,
        files: [{ fileName: 'opencode/AGENTS.md', absPath: path.join(cfgBase, 'opencode', 'AGENTS.md') }],
      });
      tiers.push({
        scope: 'global',
        dir: homeDir,
        depth: 999,
        tierLabel: 'shared user-global AGENTS.md',
        slotKey: gSlot,
        fallback: true,
        ruleKind: 'fallback',
        allowedRoots: globalAllowedRoots,
        files: [{ fileName: '.agents/AGENTS.md', absPath: path.join(homeDir, '.agents', 'AGENTS.md') }],
      });
    }
  } else if (harnessId === 'cursor') {
    // Cursor: .cursor/rules/*.mdc (alwaysApply: true => active; otherwise conditional).
    // Legacy .cursorrules in the same dir is genuinely shadowed when .cursor/rules/*.mdc exists in that dir.
    for (const node of dirChain) {
      const legacySlot = `cursor:rules-vs-legacy:${normalizeFsPath(node.dir)}`;
      pushDirGlob(node, '.cursor/rules', /\.mdc$/i, 'modern .cursor/rules/*.mdc', {
        slotKey: legacySlot,
        ruleKind: 'cursor-mdc',
      });
      pushSingle(node, 'AGENTS.md', 'shared AGENTS.md');
      pushSingle(node, '.cursorrules', 'deprecated legacy .cursorrules', {
        slotKey: legacySlot,
        deprecated: true,
        ruleKind: 'cursorrules',
      });
    }
    if (includeGlobal && homeDir) {
      const gNode = { dir: homeDir, depth: 999, scope: /** @type {'global'} */ ('global') };
      pushDirGlob(gNode, '.cursor/rules', /\.mdc$/i, 'user-global .cursor/rules', { ruleKind: 'cursor-mdc' });
    }
  } else if (harnessId === 'copilot') {
    // Copilot: .github/copilot-instructions.md, .github/instructions/*.instructions.md (conditional when applyTo scoped),
    // AGENTS.md, and user-global ~/.copilot/copilot-instructions.md.
    for (const node of dirChain) {
      pushSingle(node, '.github/copilot-instructions.md', 'Copilot repository instructions');
      pushDirGlob(node, '.github/instructions', /\.instructions\.md$/i, 'Copilot scoped instructions', {
        ruleKind: 'copilot-scoped',
      });
      pushSingle(node, 'AGENTS.md', 'shared AGENTS.md');
    }
    if (includeGlobal && homeDir) {
      const gNode = { dir: homeDir, depth: 999, scope: /** @type {'global'} */ ('global') };
      pushSingle(gNode, '.copilot/copilot-instructions.md', 'user-global Copilot instructions');
    }
  }

  return tiers;
}

/**
 * Inspect whether a discovered rule file is conditionally loaded (glob/path/frontmatter scoped)
 * rather than unconditionally active at startup (Fix #11).
 *
 * @param {CandidateTier} tier
 * @param {string} text
 * @returns {{ isConditional: boolean, conditionalReason: string | null }}
 */
function classifyConditionalRule(tier, text) {
  if (tier.ruleKind === 'cursor-mdc') {
    const fm = parseMdcFrontmatter(text);
    if (fm.alwaysApply) {
      return { isConditional: false, conditionalReason: null };
    }
    if (fm.globs.length > 0) {
      return {
        isConditional: true,
        conditionalReason: `Conditionally loaded for globs: ${fm.globs.slice(0, 4).join(', ')}${fm.globs.length > 4 ? ', ...' : ''}`,
      };
    }
    return {
      isConditional: true,
      conditionalReason: 'Conditionally loaded (Cursor rule without alwaysApply: true)',
    };
  }
  if (tier.ruleKind === 'claude-rule') {
    if (hasPathScopedClaudeFrontmatter(text)) {
      return {
        isConditional: true,
        conditionalReason: 'Conditionally loaded (path-scoped Claude rule with paths/globs frontmatter)',
      };
    }
    return { isConditional: false, conditionalReason: null };
  }
  if (tier.ruleKind === 'copilot-scoped') {
    const applyTo = parseCopilotApplyTo(text);
    if (applyTo && applyTo !== '*' && applyTo !== '**' && applyTo !== '**/*') {
      return {
        isConditional: true,
        conditionalReason: `Conditionally loaded for Copilot applyTo: ${applyTo}`,
      };
    }
    return { isConditional: false, conditionalReason: null };
  }
  return { isConditional: false, conditionalReason: null };
}

/**
 * Explain why a winning entry wins.
 *
 * @param {CandidateTier} tier
 * @param {boolean} hasOtherActive
 * @param {boolean} hasShadowed
 * @returns {string}
 */
function buildWinReason(tier, hasOtherActive, hasShadowed) {
  if (tier.scope === 'global') {
    return `Wins from user-global (${tier.tierLabel}; no project-level file loaded)`;
  }
  const scopeLabel = tier.scope === 'cwd' ? 'cwd' : tier.scope === 'repo-root' ? 'repo-root' : 'ancestor directory';
  if (hasShadowed) {
    return `Wins in ${scopeLabel} (${tier.tierLabel}; replaces same-slot lower-precedence override)`;
  }
  if (hasOtherActive) {
    return `Highest-precedence instruction file in ${scopeLabel} (${tier.tierLabel}; additional files loaded additively)`;
  }
  return `Wins in ${scopeLabel} (${tier.tierLabel})`;
}

/**
 * Explain why an active file is loaded additively alongside a higher-precedence winner.
 *
 * @param {CandidateTier} tier
 * @param {{ scope: string, displayPath: string }} winner
 * @returns {string}
 */
function buildAdditiveReason(tier, winner) {
  const scopeLabel =
    tier.scope === 'global'
      ? 'user-global'
      : tier.scope === 'cwd'
        ? 'cwd'
        : tier.scope === 'repo-root'
          ? 'repo-root'
          : 'ancestor directory';
  return `Loaded additively from ${scopeLabel} (${tier.tierLabel}; lower conflict precedence than ${winner.displayPath})`;
}

/**
 * Explain why a same-slot entry is genuinely shadowed/replaced.
 *
 * @param {CandidateTier} tier
 * @param {{ fileName: string, displayPath: string, tierLabel: string }} slotWinner
 * @returns {string}
 */
function buildShadowReason(tier, slotWinner) {
  if (tier.deprecated) {
    return `Shadowed by ${slotWinner.fileName} in same directory (legacy .cursorrules replaced by modern rules)`;
  }
  if (tier.fallback) {
    return `Shadowed by ${slotWinner.fileName} in same directory (${tier.tierLabel} unused while primary exists)`;
  }
  return `Shadowed by ${slotWinner.fileName} in same directory (${slotWinner.tierLabel} replaces this slot)`;
}

/**
 * Resolve effective instruction/config file precedence for all Tier-1 harnesses
 * (`claude`, `codex`, `gemini`, `opencode`, `cursor`, `copilot`) from `cwd` walking up to git/ancestor root
 * plus optional user-global config directories.
 *
 * @param {{
 *   cwd?: string,
 *   gitRoot?: string | null,
 *   homeDir?: string | null,
 *   includeGlobal?: boolean,
 *   xdgConfigHome?: string | null,
 *   codexHome?: string | null,
 *   env?: Record<string, string | undefined>,
 *   platform?: string,
 * }} [opts]
 * @returns {EffectiveRulesResult}
 */
export function resolveEffectiveRules({
  cwd = process.cwd(),
  gitRoot = undefined,
  homeDir = undefined,
  includeGlobal = true,
  xdgConfigHome = undefined,
  codexHome = undefined,
  env = process.env,
  platform = process.platform,
} = {}) {
  const absCwd = path.resolve(cwd || process.cwd());
  // Remote/UNC/WSL config roots are rejected BEFORE any realpath or stat: a network home disables global discovery.
  const rawHome =
    Boolean(includeGlobal) && homeDir !== null
      ? typeof homeDir === 'string' && homeDir.trim()
        ? homeDir.trim()
        : os.homedir()
      : null;
  const effectiveHome = rawHome && !isRemoteOrWslUncPath(rawHome) ? path.resolve(rawHome) : null;
  const effectiveIncludeGlobal = Boolean(includeGlobal) && homeDir !== null && Boolean(effectiveHome);
  const realHome = localRealpathSafe(effectiveHome);
  let effectiveXdg = null;
  if (effectiveIncludeGlobal && effectiveHome) {
    const rawXdg =
      typeof xdgConfigHome === 'string' && xdgConfigHome.trim()
        ? xdgConfigHome.trim()
        : homeDir === undefined && typeof env?.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()
          ? env.XDG_CONFIG_HOME.trim()
          : null;
    effectiveXdg = rawXdg && !isRemoteOrWslUncPath(rawXdg) ? path.resolve(rawXdg) : path.join(effectiveHome, '.config');
  }

  // Honor CODEX_HOME only when `includeGlobal: true` (never in repo-only mode!)
  let effectiveCodexHome = null;
  if (effectiveIncludeGlobal && effectiveHome) {
    const rawCodexEnv =
      typeof codexHome === 'string' && codexHome.trim()
        ? codexHome.trim()
        : homeDir === undefined && typeof env?.CODEX_HOME === 'string' && env.CODEX_HOME.trim()
          ? env.CODEX_HOME.trim()
          : null;
    if (rawCodexEnv && !isRemoteOrWslUncPath(rawCodexEnv)) {
      effectiveCodexHome = path.resolve(rawCodexEnv);
    } else {
      effectiveCodexHome = path.join(effectiveHome, '.codex');
    }
  }

  const resolvedGitRoot =
    gitRoot !== undefined
      ? gitRoot
        ? path.resolve(gitRoot)
        : null
      : findEnclosingGitRoot(absCwd, effectiveHome).gitRoot;

  const dirChain = collectDirectoryChain(absCwd, {
    gitRoot: resolvedGitRoot,
    homeDir: effectiveHome,
    includeGlobal: effectiveIncludeGlobal,
  });
  // Codex project-document discovery is independent of global discovery: outside a Git repository
  // Codex checks ONLY cwd for project instructions, even when user-global files are included.
  const codexDirChain = resolvedGitRoot ? dirChain : dirChain.slice(0, 1);
  const relBase = resolvedGitRoot || absCwd;
  // Each project rule file is contained by its OWN scope root: the Git root for directories inside the repository,
  // else the directory that holds it. The filesystem root and non-Git ancestors above cwd are never shared roots,
  // so a project symlink cannot read an unrelated local file.
  const gitAllowedRoots = resolvedGitRoot ? buildCanonicalRoots([resolvedGitRoot]) : [];
  /** @type {Map<string, string[]>} */
  const projectRootsByDir = new Map();
  /** @param {string} dir */
  const projectRootsFor = (dir) => {
    const dirKey = normalizeFsPath(dir);
    let roots = projectRootsByDir.get(dirKey);
    if (!roots) {
      roots =
        gitAllowedRoots.some((r) => isPathInsideDir(dir, r))
          ? gitAllowedRoots
          : buildCanonicalRoots([dir]);
      projectRootsByDir.set(dirKey, roots);
    }
    return roots;
  };
  const globalAllowedRoots = effectiveIncludeGlobal
    ? buildCanonicalRoots([effectiveHome, effectiveXdg])
    : [];
  const codexAllowedRoots = effectiveIncludeGlobal
    ? buildCanonicalRoots([effectiveCodexHome, effectiveHome])
    : [];

  // Read Codex config (`project_doc_fallback_filenames`, `project_doc_max_bytes`) ONLY when includeGlobal: true
  const codexSettings =
    effectiveIncludeGlobal && effectiveCodexHome
      ? readCodexGlobalDocSettings(effectiveCodexHome, codexAllowedRoots, platform)
      : { fallbackFilenames: [], projectDocMaxBytes: DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES };

  const redactStr = (val) => redactRuleText(val, effectiveHome, realHome);

  /** @type {EffectiveHarnessPrecedence[]} */
  const harnesses = [];
  let harnessesWithFiles = 0;
  let totalFiles = 0;
  let winningFiles = 0;
  let additiveFiles = 0;
  let conditionalFiles = 0;
  let shadowedFiles = 0;

  for (const def of EFFECTIVE_HARNESS_DEFS) {
    const candidateTiers = buildHarnessCandidateTiers(def.id, def.id === 'codex' ? codexDirChain : dirChain, {
      includeGlobal: effectiveIncludeGlobal,
      homeDir: effectiveHome,
      xdgConfigHome: effectiveXdg,
      codexHomeDir: effectiveCodexHome,
      codexFallbackFilenames: codexSettings.fallbackFilenames,
      projectRootsFor,
      globalAllowedRoots,
      codexAllowedRoots,
    });

    const seenCanon = new Set();
    /** Dedup key -> its `discovered` entry, so a later unconditional load can promote a conditional one. */
    const entryByKey = new Map();
    /** @type {Array<{
     *   tier: CandidateTier,
     *   inspected: Omit<NonNullable<ReturnType<typeof inspectRuleFile>>, 'text'>,
     *   fileName: string,
     *   isConditional: boolean,
     *   conditionalReason: string | null,
     *   importedFrom?: string,
     * }>} */
    const discovered = [];
    const isCodex = def.id === 'codex';
    // Codex: read each file once by identity, but keep every logical directory slot. A root and a child that
    // point at the same file both load it, and the root slot is charged first against `project_doc_max_bytes`.
    const metaCache = isCodex ? new Map() : null;
    const followImports = IMPORT_HARNESS_IDS.has(def.id);
    let importVisits = 0;

    /**
     * Follow bounded, containment-checked `@path` imports of one loaded file (same resolver as `auditRulesBudget`).
     *
     * @param {string} sourceText
     * @param {string} sourceRealPath
     * @param {string} sourceFileName
     * @param {CandidateTier} tier
     * @param {boolean} parentConditional
     * @param {number} hop
     */
    const expandImports = (sourceText, sourceRealPath, sourceFileName, tier, parentConditional, hop) => {
      if (hop >= MAX_BUDGET_IMPORT_HOPS || !sourceText) return;
      for (const imp of extractMarkdownAtImports(sourceText)) {
        if (importVisits >= MAX_BUDGET_IMPORT_VISITS) return;
        importVisits++;
        const targetReal = resolveBudgetImportTarget(imp.spec, sourceRealPath, effectiveHome, tier.allowedRoots);
        if (!targetReal) continue;
        const impInfo = inspectRuleFile(targetReal, {
          homeDir: effectiveHome,
          realHomeDir: realHome,
          relBase,
          isGlobal: tier.scope === 'global',
          allowedRoots: tier.allowedRoots,
        });
        if (!impInfo) continue;
        if (seenCanon.has(impInfo.canon)) {
          // An unconditional import reaches a file that was found conditionally: the file always loads now,
          // and so do its own imports. The flip happens once per entry, so import cycles still end.
          const prior = entryByKey.get(impInfo.canon);
          if (prior && prior.isConditional && !parentConditional) {
            prior.isConditional = false;
            prior.conditionalReason = null;
            prior.importedFrom = sourceFileName;
            if (!impInfo.truncated) expandImports(impInfo.text, impInfo.realPath, prior.fileName, prior.tier, false, hop + 1);
          }
          continue;
        }
        seenCanon.add(impInfo.canon);
        const { text: impText, ...impMeta } = impInfo;
        const impFileName =
          toOptionalRelPosix(targetReal, tier.dir) ||
          toOptionalRelPosix(targetReal, localRealpathSafe(tier.dir)) ||
          path.basename(targetReal);
        /** @type {CandidateTier} */
        const impTier = {
          scope: tier.scope,
          dir: tier.dir,
          depth: tier.depth,
          tierLabel: `@import from ${sourceFileName}`,
          slotKey: null,
          allowedRoots: tier.allowedRoots,
          files: [],
        };
        const impEntry = {
          tier: impTier,
          inspected: impMeta,
          fileName: impFileName,
          isConditional: parentConditional,
          conditionalReason: parentConditional ? `Conditionally loaded via @import from ${sourceFileName}` : null,
          importedFrom: sourceFileName,
        };
        entryByKey.set(impInfo.canon, impEntry);
        discovered.push(impEntry);
        if (!impInfo.truncated) expandImports(impText, impInfo.realPath, impFileName, impTier, parentConditional, hop + 1);
      }
    };

    for (const tier of candidateTiers) {
      for (const f of tier.files) {
        const info = inspectRuleFile(f.absPath, {
          homeDir: effectiveHome,
          realHomeDir: realHome,
          relBase,
          isGlobal: tier.scope === 'global',
          allowedRoots: tier.allowedRoots,
          reportRejected: Boolean(tier.reportRejected),
          metaCache,
        });
        if (!info) continue;
        const dedupKey = isCodex ? `${tier.slotKey || ''}|${info.canon}` : info.canon;
        // Classify, then drop the raw text at once: `discovered` keeps lightweight metadata only.
        const { text, ...meta } = info;
        const cond = classifyConditionalRule(tier, text);
        if (seenCanon.has(dedupKey)) {
          // An unconditional rule file that was first found conditionally (for example through an `@import`
          // of a path-scoped rule) always loads: it moves to its own tier, at this tier's precedence.
          const prior = entryByKey.get(dedupKey);
          if (!prior || !prior.isConditional || cond.isConditional) continue;
          discovered.splice(discovered.indexOf(prior), 1);
        }
        seenCanon.add(dedupKey);
        const entry = {
          tier,
          inspected: meta,
          fileName: f.fileName,
          isConditional: cond.isConditional,
          conditionalReason: cond.conditionalReason,
        };
        entryByKey.set(dedupKey, entry);
        discovered.push(entry);
        if (followImports && !info.rejected && !info.truncated) {
          expandImports(text, info.realPath, f.fileName, tier, cond.isConditional, 0);
        }
      }
    }

    /** @type {EffectiveRuleFile[]} */
    const winning = [];
    /** @type {EffectiveRuleFile[]} */
    const additive = [];
    /** @type {EffectiveRuleFile[]} */
    const conditional = [];
    /** @type {EffectiveRuleFile[]} */
    const shadowed = [];
    /** @type {EffectiveRuleFile[]} */
    const files = [];

    if (discovered.length > 0) {
      // Pass 1: determine same-slot winners (so mutually exclusive slots shadow lower entries in that slot)
      /** @type {Map<string, { tier: CandidateTier, fileName: string, displayPath: string, tierLabel: string }>} */
      const slotWinnerByKey = new Map();
      for (const item of discovered) {
        const sk = item.tier.slotKey;
        if (!sk) continue;
        // For Cursor `.cursor/rules/*.mdc` vs legacy `.cursorrules`, ANY `.mdc` rule replaces legacy `.cursorrules`.
        // For non-Cursor slots, conditional rules cannot shadow unconditional files.
        if (item.isConditional && item.tier.ruleKind !== 'cursor-mdc') continue;
        if (!slotWinnerByKey.has(sk)) {
          slotWinnerByKey.set(sk, {
            tier: item.tier,
            fileName: item.fileName,
            displayPath: item.inspected.displayPath,
            tierLabel: item.tier.tierLabel,
          });
        }
      }

      // Codex budget: project documents load from the project root DOWN to cwd, and each one takes what is
      // left of `project_doc_max_bytes`. Decide what loads fully, partially, or not at all BEFORE precedence,
      // so a file that contributes 0 bytes can never be reported as winning or additive.
      /** @type {Map<object, { loadedBytes: number, budget: 'full' | 'partial' | 'excluded' }>} */
      const codexBudget = new Map();
      if (def.id === 'codex') {
        let remaining = codexSettings.projectDocMaxBytes;
        const projectDocs = discovered
          .filter((d) => {
            if (d.tier.scope === 'global' || d.inspected.rejected) return false;
            const sw = d.tier.slotKey ? slotWinnerByKey.get(d.tier.slotKey) : null;
            return !sw || sw.tier === d.tier;
          })
          .sort((a, b) => b.tier.depth - a.tier.depth);
        for (const d of projectDocs) {
          const size = d.inspected.bytes;
          // Codex skips an empty project document: it loads nothing and cannot win or shadow.
          if (size === 0) {
            codexBudget.set(d, { loadedBytes: 0, budget: 'full' });
            continue;
          }
          if (remaining <= 0) {
            codexBudget.set(d, { loadedBytes: 0, budget: 'excluded' });
            continue;
          }
          const loadedBytes = Math.min(size, remaining);
          remaining -= loadedBytes;
          codexBudget.set(d, { loadedBytes, budget: loadedBytes < size ? 'partial' : 'full' });
        }
      }
      const isBudgetExcluded = (d) => {
        const b = codexBudget.get(d);
        return Boolean(b && (b.budget === 'excluded' || b.loadedBytes === 0));
      };

      // Pass 2: determine highest-precedence unconditional active tier across the harness
      let winningTierRef = null;
      let primaryWinner = null;
      for (const item of discovered) {
        if (item.isConditional || isBudgetExcluded(item)) continue;
        const sk = item.tier.slotKey;
        const slotWin = sk ? slotWinnerByKey.get(sk) : null;
        if (slotWin && slotWin.tier !== item.tier) continue; // shadowed in its own slot
        winningTierRef = item.tier;
        primaryWinner = {
          scope: item.tier.scope,
          displayPath: item.inspected.displayPath,
        };
        break;
      }

      const hasShadowedInAnySlot = discovered.some((d) => {
        const sk = d.tier.slotKey;
        if (!sk) return false;
        const sw = slotWinnerByKey.get(sk);
        return Boolean(sw && sw.tier !== d.tier);
      });
      const hasOtherUnconditional = discovered.some((d) => {
        if (d.isConditional || d.tier === winningTierRef || isBudgetExcluded(d)) return false;
        const sk = d.tier.slotKey;
        const sw = sk ? slotWinnerByKey.get(sk) : null;
        return !sw || sw.tier === d.tier;
      });

      for (let i = 0; i < discovered.length; i++) {
        const item = discovered[i];
        const sk = item.tier.slotKey;
        const slotWin = sk ? slotWinnerByKey.get(sk) : null;
        const isShadowed = Boolean(slotWin && slotWin.tier !== item.tier);

        /** @type {EffectiveRuleStatus} */
        let status;
        let reason;
        let shadowedBy = null;

        const budgetInfo = codexBudget.get(item) || null;

        if (isShadowed && slotWin) {
          status = 'shadowed';
          shadowedBy = slotWin.displayPath;
          reason = buildShadowReason(item.tier, slotWin);
        } else if (budgetInfo && budgetInfo.budget === 'excluded') {
          status = 'shadowed';
          reason =
            codexSettings.projectDocMaxBytes === 0
              ? 'Not loaded: Codex project documents are disabled (project_doc_max_bytes = 0)'
              : `Not loaded: contributes 0 bytes because files nearer the project root used the whole Codex project_doc_max_bytes=${codexSettings.projectDocMaxBytes} budget`;
        } else if (budgetInfo && budgetInfo.loadedBytes === 0) {
          status = 'shadowed';
          reason = 'Not loaded: the file is empty, so Codex skips it and it contributes 0 bytes';
        } else if (item.isConditional) {
          status = 'conditional';
          reason = item.conditionalReason || 'Conditionally loaded';
        } else if (item.tier === winningTierRef) {
          status = 'winning';
          reason = buildWinReason(item.tier, hasOtherUnconditional, hasShadowedInAnySlot);
        } else {
          status = 'additive';
          reason = primaryWinner
            ? buildAdditiveReason(item.tier, primaryWinner)
            : `Loaded additively (${item.tier.tierLabel})`;
        }

        if (budgetInfo && budgetInfo.budget === 'partial') {
          reason += ` [partially loaded: first ${budgetInfo.loadedBytes} of ${item.inspected.bytes} bytes fit Codex project_doc_max_bytes=${codexSettings.projectDocMaxBytes}]`;
        }
        if (item.inspected.rejected) {
          reason += ' [not inspected: symlink target is outside the allowed roots or unsafe, so hm did not read it; the harness may still load it]';
        }

        /** @type {EffectiveRuleFile} */
        const entry = {
          rank: i + 1,
          status,
          scope: item.tier.scope,
          fileName: redactStr(item.fileName),
          displayPath: redactStr(item.inspected.displayPath),
          relPath: item.inspected.relPath ? redactStr(item.inspected.relPath) : null,
          chars: item.inspected.chars,
          lines: item.inspected.lines,
          bytes: item.inspected.bytes,
          truncated: item.inspected.truncated,
          reason: redactStr(reason),
          shadowedBy: shadowedBy ? redactStr(shadowedBy) : null,
          ...(budgetInfo ? { loadedBytes: budgetInfo.loadedBytes, budget: budgetInfo.budget } : {}),
          ...(item.inspected.rejected ? { rejected: true } : {}),
          ...(item.importedFrom ? { importedFrom: redactStr(item.importedFrom) } : {}),
        };
        files.push(entry);
        if (status === 'winning') {
          winning.push(entry);
          winningFiles++;
        } else if (status === 'additive') {
          additive.push(entry);
          additiveFiles++;
        } else if (status === 'conditional') {
          conditional.push(entry);
          conditionalFiles++;
        } else {
          shadowed.push(entry);
          shadowedFiles++;
        }
      }
      harnessesWithFiles++;
      totalFiles += files.length;
    }

    /** @type {EffectiveHarnessPrecedence} */
    const harnessEntry = {
      harnessId: def.id,
      harness: def.name,
      hasFiles: files.length > 0,
      winning,
      additive,
      conditional,
      shadowed,
      files,
      ...(def.id === 'codex' && effectiveIncludeGlobal
        ? {
            projectDocMaxBytes: codexSettings.projectDocMaxBytes,
            ...(codexSettings.fallbackFilenames.length > 0
              ? { fallbackFilenames: codexSettings.fallbackFilenames.map((name) => redactStr(name)) }
              : {}),
          }
        : {}),
    };
    harnesses.push(harnessEntry);
  }

  return {
    cwd: formatHomeRedactedPath(absCwd, effectiveHome, realHome),
    gitRoot: resolvedGitRoot ? formatHomeRedactedPath(resolvedGitRoot, effectiveHome, realHome) : null,
    includeGlobal: effectiveIncludeGlobal,
    harnesses,
    summary: {
      harnessesChecked: EFFECTIVE_HARNESS_DEFS.length,
      harnessesWithFiles,
      totalFiles,
      winningFiles,
      additiveFiles,
      conditionalFiles,
      shadowedFiles,
    },
  };
}
