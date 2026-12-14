import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { IS_WIN, getCodexHome, normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe, statSafe } from '../fs-safe.js';
import { readFileBoundedSingleFd } from '../diff.js';
import { redactSecretsText } from '../redaction.js';
import { scanProseParagraphs } from './rules-paragraphs.js';
import { isWslWindowsHomeBoundary, resolveWorkspaceCwd } from '../wsl-workspace.js';
import {
  HOME,
  LOCAL_APPDATA,
  MAX_ECO_READ_BYTES,
  classifyDuplicateStatus,
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  readFileHashInfoSingleFd,
  resolveLocalPathSafe,
  resolveSymlinkTargetSafe,
  stripYamlScalar,
} from './shared.js';

export const DEFAULT_STARTUP_TOKEN_WARN = 4000;
export const DEFAULT_STARTUP_TOKEN_ERROR = 12000;
const MAX_RULE_DIR_DEPTH = 2;
const MAX_RULE_DIR_ENTRIES = 128;
export const MAX_BUDGET_IMPORT_HOPS = 5;
export const MAX_BUDGET_IMPORT_VISITS = 128;
const MAX_BUDGET_FILE_BYTES = 512 * 1024;
const MAX_BUDGET_TOTAL_TEXT_BYTES = 4 * 1024 * 1024;
const MAX_BUDGET_ANCESTOR_HOPS = 12;

const MIN_DUP_PARAGRAPH_CHARS = 40;

/**
 * Count logical text lines (matches `src/doctor.js` line-counting semantics).
 *
 * @param {string} text
 * @returns {number}
 */
export function countRuleLines(text) {
  if (typeof text !== 'string' || !text) return 0;
  const trimmedEnd = text.endsWith('\r\n')
    ? text.slice(0, -2)
    : text.endsWith('\n')
      ? text.slice(0, -1)
      : text;
  if (!trimmedEnd) return 0;
  return trimmedEnd.split(/\r?\n/).length;
}

/**
 * Estimate token count from byte length (standard ~4 bytes per token heuristic).
 *
 * @param {number} bytes
 * @returns {number}
 */
export function estimateRuleTokens(bytes) {
  if (typeof bytes !== 'number' || !Number.isFinite(bytes) || bytes <= 0) return 0;
  return Math.ceil(bytes / 4);
}

/**
 * Parse inline YAML flow array items like `["*.ts", "*.tsx"]` or `[*.ts, *.tsx]`.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function parseYamlFlowArray(raw) {
  const inner = raw.slice(1, -1).trim();
  if (!inner) return [];
  /** @type {string[]} */
  const items = [];
  let cur = '';
  let quote = '';
  for (let i = 0; i < inner.length; i++) {
    const ch = inner[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < inner.length) {
        cur += ch + inner[i + 1];
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && inner[i + 1] === "'") {
        cur += "''";
        i++;
        continue;
      }
      if (ch === quote) {
        cur += ch;
        quote = '';
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === ',') {
      const parsed = stripYamlScalar(cur);
      if (parsed) items.push(parsed);
      cur = '';
      continue;
    }
    cur += ch;
  }
  const last = stripYamlScalar(cur);
  if (last) items.push(last);
  return items;
}

/**
 * Normalize a single glob scalar into an array of trimmed glob patterns.
 *
 * @param {string} raw
 * @returns {string[]}
 */
function splitGlobScalar(raw) {
  const scalar = stripYamlScalar(raw);
  if (!scalar) return [];
  return scalar
    .split(',')
    .map((part) => part.trim())
    .filter(Boolean);
}

/**
 * Parse YAML frontmatter from a Cursor `.cursor/rules/*.mdc` rule file without external dependencies.
 * Extracts `description`, `globs` (normalized to `string[]`), and `alwaysApply` (`boolean`).
 *
 * @param {string} rawText
 * @returns {{
 *   hasFrontmatter: boolean,
 *   unclosed: boolean,
 *   description: string | null,
 *   globs: string[],
 *   alwaysApply: boolean,
 *   body: string,
 * }}
 */
export function parseMdcFrontmatter(rawText) {
  const empty = {
    hasFrontmatter: false,
    unclosed: false,
    description: null,
    globs: /** @type {string[]} */ ([]),
    alwaysApply: false,
    body: typeof rawText === 'string' ? rawText : '',
  };
  if (typeof rawText !== 'string' || !rawText) return empty;

  const clean = rawText.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] || '')) {
    return { ...empty, body: clean };
  }

  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) {
    return {
      hasFrontmatter: true,
      unclosed: true,
      description: null,
      globs: [],
      alwaysApply: false,
      body: '',
    };
  }

  const fmLines = lines.slice(1, closeIdx);
  const body = lines.slice(closeIdx + 1).join('\n');

  /** @type {string | null} */
  let description = null;
  /** @type {string[]} */
  const globs = [];
  let alwaysApply = false;

  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (!line || /^[ \t]*#/.test(line) || /^[ \t]/.test(line)) continue;
    const match = /^([A-Za-z_][A-Za-z0-9_-]*)[ \t]*:[ \t]*(.*)$/.exec(line);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const rawVal = match[2].trim();

    if (key === 'alwaysapply' || key === 'always_apply') {
      const scalar = stripYamlScalar(rawVal);
      if (scalar && /^true$/i.test(scalar)) {
        alwaysApply = true;
      } else if (scalar && /^false$/i.test(scalar)) {
        alwaysApply = false;
      }
      continue;
    }

    if (key === 'description') {
      if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
        const blockLines = [];
        let j = i + 1;
        while (j < fmLines.length) {
          const next = fmLines[j];
          if (/^[ \t]+/.test(next)) {
            blockLines.push(next.trim());
            j++;
          } else if (next.trim() === '') {
            blockLines.push('');
            j++;
          } else {
            break;
          }
        }
        i = j - 1;
        const joined = blockLines.join(rawVal.startsWith('>') ? ' ' : '\n').trim();
        description = joined || null;
      } else {
        description = stripYamlScalar(rawVal);
      }
      continue;
    }

    if (key === 'globs' || key === 'glob') {
      if (!rawVal) {
        let j = i + 1;
        while (j < fmLines.length) {
          const next = fmLines[j];
          if (/^[ \t]*#/.test(next) || !next.trim()) {
            j++;
            continue;
          }
          const listItem = /^[ \t]+-[ \t]+(.+)$/.exec(next);
          if (!listItem) break;
          const parsedItem = stripYamlScalar(listItem[1]);
          if (parsedItem) globs.push(parsedItem);
          j++;
        }
        i = j - 1;
      } else if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        for (const item of parseYamlFlowArray(rawVal)) {
          globs.push(item);
        }
      } else {
        for (const item of splitGlobScalar(rawVal)) {
          globs.push(item);
        }
      }
    }
  }

  return {
    hasFrontmatter: true,
    unclosed: false,
    description,
    globs: [...new Set(globs)],
    alwaysApply,
    body,
  };
}

/**
 * Strip inline backtick code spans from a single Markdown line while keeping plain text intact.
 *
 * @param {string} line
 * @returns {string}
 */
function stripInlineCodeSpans(line) {
  let out = '';
  let i = 0;
  while (i < line.length) {
    if (line[i] === '`') {
      let ticks = 0;
      while (i + ticks < line.length && line[i + ticks] === '`') ticks++;
      const fence = '`'.repeat(ticks);
      const closeIdx = line.indexOf(fence, i + ticks);
      if (closeIdx !== -1) {
        out += ' '.repeat(closeIdx + ticks - i);
        i = closeIdx + ticks;
        continue;
      }
      out += fence;
      i += ticks;
      continue;
    }
    out += line[i];
    i++;
  }
  return out;
}

/**
 * Strip trailing prose punctuation from an `@import` candidate spec.
 *
 * @param {string} raw
 * @returns {string}
 */
function stripTrailingImportPunct(raw) {
  let s = raw;
  while (s.length > 0 && /[.,;:!?)'"\]]$/.test(s)) {
    s = s.slice(0, -1);
  }
  return s;
}

/**
 * Return true when `spec` looks like an `@import` file path rather than an email, handle, or npm scope.
 *
 * @param {string} spec
 * @returns {boolean}
 */
function isLikelyFileImportSpec(spec) {
  if (!spec || spec === '.' || spec === '..') return false;
  if (
    spec.startsWith('./') ||
    spec.startsWith('../') ||
    spec.startsWith('~/') ||
    spec.startsWith('/') ||
    spec.startsWith('\\\\') ||
    /^[A-Za-z]:[\\/]/.test(spec)
  ) {
    return true;
  }
  if (/\.[A-Za-z0-9]{1,10}$/.test(spec)) return true;
  if (spec.split('/').length >= 3) return true;
  return false;
}

/**
 * Extract `@import` file references from Markdown content while ignoring fenced code blocks,
 * inline code spans, emails, handles, and `@scope/pkg` npm specifiers.
 *
 * @param {string} text
 * @returns {Array<{ raw: string, spec: string, line: number }>}
 */
export function extractMarkdownAtImports(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split(/\r?\n/);
  /** @type {Array<{ raw: string, spec: string, line: number }>} */
  const imports = [];
  /** @type {string | null} */
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/;
      const cm = closeRe.exec(rawLine);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openM = /^[ \t]{0,3}(`{3,}|~{3,})/.exec(rawLine);
    if (openM) {
      fenceChar = openM[1][0];
      fenceLen = openM[1].length;
      continue;
    }

    const cleaned = stripInlineCodeSpans(rawLine);
    const re = /(?:^|[\s([{"'])@([^\s)\]},;'"`<>]+)/g;
    let m;
    while ((m = re.exec(cleaned)) !== null) {
      const spec = stripTrailingImportPunct(m[1]);
      if (!isLikelyFileImportSpec(spec)) continue;
      imports.push({ raw: `@${spec}`, spec, line: i + 1 });
    }
  }
  return imports;
}

/**
 * Return true when a `.claude/rules/*.md` file declares path-scoped YAML frontmatter (`paths:` / `globs:`),
 * meaning Claude Code loads it conditionally rather than unconditionally at startup.
 *
 * @param {string} rawText
 * @returns {boolean}
 */
export function hasPathScopedClaudeFrontmatter(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const clean = rawText.replace(/^\uFEFF/, '');
  const lines = clean.split(/\r?\n/);
  if (!/^---[ \t]*$/.test(lines[0] || '')) return false;
  let closeIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (/^(?:---|\.\.\.)[ \t]*$/.test(lines[i])) {
      closeIdx = i;
      break;
    }
  }
  if (closeIdx === -1) return false;
  const fmLines = lines.slice(1, closeIdx);
  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    if (!line || /^[ \t]*#/.test(line) || /^[ \t]/.test(line)) continue;
    const match = /^(paths|globs)[ \t]*:[ \t]*(.*)$/i.exec(line);
    if (!match) continue;
    const rawVal = match[2].trim();
    if (rawVal) {
      if (rawVal === '[]') continue;
      if (rawVal.startsWith('[') && rawVal.endsWith(']')) {
        if (parseYamlFlowArray(rawVal).length > 0) return true;
        continue;
      }
      if (stripYamlScalar(rawVal)) return true;
    } else {
      for (let j = i + 1; j < fmLines.length; j++) {
        const next = fmLines[j];
        if (/^[ \t]*#/.test(next) || !next.trim()) continue;
        if (/^[ \t]+-[ \t]+\S/.test(next)) return true;
        break;
      }
    }
  }
  return false;
}

/**
 * Read a local non-auth regular file with single-FD identity-bound bounded I/O (`readFileBoundedSingleFd`).
 * Optionally confines `resolved.path` to `allowedRoots` BEFORE opening the file descriptor.
 *
 * @param {string} filePath
 * @param {number} [maxBytes]
 * @param {{ allowedRoots?: string[] | null }} [opts]
 * @returns {{
 *   ok: boolean,
 *   realPath: string | null,
 *   sizeBytes: number,
 *   mtimeMs: number,
 *   text: string,
 *   prefix: string,
 *   truncated: boolean,
 *   hasNul: boolean,
 * }}
 */
function readLocalRuleFileBounded(filePath, maxBytes = MAX_BUDGET_FILE_BYTES, opts = {}) {
  const empty = {
    ok: false,
    realPath: null,
    sizeBytes: 0,
    mtimeMs: 0,
    text: '',
    prefix: '',
    truncated: false,
    hasNul: false,
  };
  if (typeof filePath !== 'string' || !filePath.trim()) return empty;
  if (isRemoteOrWslUncPath(filePath) || isProtectedAuthFile(filePath)) return empty;
  const resolved = resolveLocalPathSafe(filePath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.path || !resolved.isFile) return empty;
  const allowedRoots = opts?.allowedRoots;
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    if (!isInsideAnyAllowedRoot(resolved.path, allowedRoots)) return empty;
  }
  const fdRead = readFileBoundedSingleFd(
    resolved.path,
    maxBytes,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!fdRead.ok) return empty;
  const st = statSafe(resolved.path);
  return {
    ok: true,
    realPath: resolved.path,
    sizeBytes: fdRead.sizeBytes,
    mtimeMs: st ? st.mtimeMs : 0,
    text: fdRead.truncated ? '' : fdRead.text,
    prefix: fdRead.truncated ? fdRead.text.slice(0, 8192) : fdRead.text,
    truncated: Boolean(fdRead.truncated),
    hasNul: !fdRead.truncated && fdRead.text.includes('\0'),
  };
}

/**
 * Bounded directory walk collecting files matching `extRe` (does not follow directory symlinks
 * and verifies canonical directory containment inside `allowedRoots` before enumerating).
 *
 * @param {string} rootDir
 * @param {RegExp} extRe
 * @param {{ maxDepth?: number, maxEntries?: number, allowedRoots?: string[] | null }} [opts]
 * @returns {Array<{ absPath: string, relPosix: string }>}
 */
export function collectBoundedRuleDirFiles(
  rootDir,
  extRe,
  { maxDepth = MAX_RULE_DIR_DEPTH, maxEntries = MAX_RULE_DIR_ENTRIES, allowedRoots = null } = {}
) {
  if (typeof rootDir !== 'string' || !rootDir.trim() || isRemoteOrWslUncPath(rootDir)) return [];
  const rootRes = resolveLocalPathSafe(rootDir, { rejectProtectedAuth: false });
  if (!rootRes.ok || !rootRes.path || !rootRes.isDirectory) return [];
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0 && !isInsideAnyAllowedRoot(rootRes.path, allowedRoots)) {
    return [];
  }
  const lst = lstatSafe(rootDir);
  if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return [];
  /** @type {Array<{ absPath: string, relPosix: string }>} */
  const out = [];

  /**
   * @param {string} dir
   * @param {string} prefix
   * @param {number} depth
   */
  const walk = (dir, prefix, depth) => {
    if (depth > maxDepth || out.length >= maxEntries) return;
    /** @type {Array<{ name: string, isDirectory(): boolean, isFile(): boolean, isSymbolicLink(): boolean }>} */
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (out.length >= maxEntries) break;
      const full = path.join(dir, entry.name);
      const relPosix = prefix ? `${prefix}/${entry.name}` : entry.name;
      if (entry.isDirectory()) {
        if (!entry.isSymbolicLink() && depth < maxDepth) {
          if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
            const subRes = resolveLocalPathSafe(full, { rejectProtectedAuth: false });
            if (!subRes.ok || !subRes.path || !subRes.isDirectory || !isInsideAnyAllowedRoot(subRes.path, allowedRoots)) {
              continue;
            }
          }
          walk(full, relPosix, depth + 1);
        }
        continue;
      }
      if (!extRe.test(entry.name)) continue;
      if (entry.isFile() || entry.isSymbolicLink()) {
        out.push({ absPath: full, relPosix });
      }
    }
  };

  walk(rootRes.path, '', 0);
  return out;
}

/**
 * Infer harness metadata for a workspace `*.local.md` file.
 *
 * @param {string} fileName
 * @returns {{ harness: string, harnessId: string }}
 */
function inferLocalMdHarness(fileName) {
  const low = String(fileName || '').toLowerCase();
  if (low.startsWith('claude.')) return { harness: 'Claude Code', harnessId: 'claude' };
  if (low.startsWith('gemini.')) return { harness: 'Gemini / Antigravity', harnessId: 'gemini' };
  if (low.startsWith('codex.')) return { harness: 'Codex', harnessId: 'codex' };
  if (low.startsWith('cursor.')) return { harness: 'Cursor', harnessId: 'cursor' };
  return { harness: 'Shared Agents', harnessId: 'agents' };
}

/**
 * Scan global and workspace-level agent rules/instructions files (read-only metadata; never reads secret/auth files).
 *
 * @param {{ homeDir?: string | null, cwd?: string | null, isWsl?: boolean, platform?: string, env?: Record<string, string | undefined> | null }} [opts]
 * @returns {Array<import('../types.js').RuleRecord & {
 *   realPath?: string,
 *   mtimeMs?: number,
 *   modifiedAt?: string,
 *   contentHash?: string | null,
 *   copyHashes?: Array<{ path: string, realPath?: string, scope: string, hash: string | null, truncated?: boolean }>,
 *   duplicateStatus?: 'unique' | 'identical' | 'override' | 'unverified',
 *   isIdenticalDuplicate?: boolean,
 *   isOverride?: boolean,
 *   truncated?: boolean,
 *   format?: string,
 *   deprecated?: boolean,
 *   hasIssue?: boolean,
 *   issueReason?: string,
 *   deprecationNote?: string,
 *   isLocal?: boolean,
 *   description?: string | null,
 *   globs?: string[],
 *   alwaysApply?: boolean,
 *   frontmatter?: { description: string | null, globs: string[], alwaysApply: boolean, unclosed?: boolean },
 *   estimatedTokens?: number,
 * }>}
 */
export function scanRulesFiles({ homeDir, cwd, isWsl, platform, env } = {}) {
  const home = homeDir === undefined ? HOME : homeDir;
  const workDir = resolveWorkspaceCwd(cwd !== undefined ? cwd : process.cwd(), { isWsl, platform, env });
  const hermesLocalAppData = homeDir === undefined && IS_WIN ? path.join(LOCAL_APPDATA, 'hermes') : null;

  /** @type {Array<Record<string, any>>} */
  const candidates = [];

  if (typeof home === 'string' && home.trim()) {
    candidates.push(
      {
        id: 'rule-global-claude',
        fileName: 'CLAUDE.md',
        path: path.join(home, '.claude', 'CLAUDE.md'),
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'global',
        format: 'claude-md',
      },
      {
        id: 'rule-global-codex',
        fileName: 'AGENTS.md',
        path: path.join(home, '.codex', 'AGENTS.md'),
        harness: 'Codex',
        harnessId: 'codex',
        scope: 'global',
        format: 'agents-md',
      },
      {
        id: 'rule-global-agents',
        fileName: 'AGENTS.md',
        path: path.join(home, '.agents', 'AGENTS.md'),
        harness: 'Shared Agents',
        harnessId: 'agents',
        scope: 'global',
        format: 'agents-md',
      },
      {
        id: 'rule-global-gemini',
        fileName: 'GEMINI.md',
        path: path.join(home, '.gemini', 'GEMINI.md'),
        harness: 'Gemini / Antigravity',
        harnessId: 'gemini',
        scope: 'global',
        format: 'gemini-md',
      },
      {
        id: 'rule-global-opencode',
        fileName: 'AGENTS.md',
        path: path.join(home, '.config', 'opencode', 'AGENTS.md'),
        harness: 'OpenCode',
        harnessId: 'opencode',
        scope: 'global',
        format: 'agents-md',
      }
    );

    const hermesRoots = [path.join(home, '.hermes')];
    if (hermesLocalAppData && normalizeFsPath(hermesLocalAppData) !== normalizeFsPath(hermesRoots[0])) {
      hermesRoots.push(hermesLocalAppData);
    }
    for (let idx = 0; idx < hermesRoots.length; idx++) {
      const hRoot = hermesRoots[idx];
      const suffix = idx === 0 ? '' : '-local';
      for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
        candidates.push({
          id: `rule-global-hermes-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
          fileName: file,
          path: path.join(hRoot, file),
          harness: 'Hermes Agent',
          harnessId: 'hermes',
          scope: 'global',
          format: 'hermes-md',
        });
      }
      const memDir = path.join(hRoot, 'memories');
      for (const file of ['SOUL.md', 'MEMORY.md', 'USER.md']) {
        candidates.push({
          id: `rule-global-hermes-memories-${file.replace(/\.md$/i, '').toLowerCase()}${suffix}`,
          fileName: file,
          path: path.join(memDir, file),
          harness: 'Hermes Agent',
          harnessId: 'hermes',
          scope: 'global',
          format: 'hermes-md',
        });
      }
    }
  }

  if (typeof workDir === 'string' && workDir.trim()) {
    candidates.push(
      {
        id: 'rule-workspace-agents',
        fileName: 'AGENTS.md',
        path: path.join(workDir, 'AGENTS.md'),
        harness: 'Shared Agents',
        harnessId: 'agents',
        scope: 'workspace',
        format: 'agents-md',
      },
      {
        id: 'rule-workspace-claude',
        fileName: 'CLAUDE.md',
        path: path.join(workDir, 'CLAUDE.md'),
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'workspace',
        format: 'claude-md',
      },
      {
        id: 'rule-workspace-claude-dot',
        fileName: '.claude/CLAUDE.md',
        path: path.join(workDir, '.claude', 'CLAUDE.md'),
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'workspace',
        format: 'claude-md',
      },
      {
        id: 'rule-workspace-gemini',
        fileName: 'GEMINI.md',
        path: path.join(workDir, 'GEMINI.md'),
        harness: 'Gemini / Antigravity',
        harnessId: 'gemini',
        scope: 'workspace',
        format: 'gemini-md',
      },
      {
        id: 'rule-workspace-cursorrules',
        fileName: '.cursorrules',
        path: path.join(workDir, '.cursorrules'),
        harness: 'Cursor',
        harnessId: 'cursor',
        scope: 'workspace',
        format: 'cursorrules',
        deprecated: true,
        hasIssue: true,
        issueReason: 'deprecated (.cursorrules)',
        deprecationNote: 'Legacy .cursorrules is deprecated; migrate to .cursor/rules/*.mdc.',
      },
      {
        id: 'rule-workspace-copilot',
        fileName: '.github/copilot-instructions.md',
        path: path.join(workDir, '.github', 'copilot-instructions.md'),
        harness: 'GitHub Copilot',
        harnessId: 'copilot',
        scope: 'workspace',
        format: 'copilot-instructions',
      },
      {
        id: 'rule-workspace-windsurf',
        fileName: '.windsurfrules',
        path: path.join(workDir, '.windsurfrules'),
        harness: 'Windsurf',
        harnessId: 'windsurf',
        scope: 'workspace',
        format: 'windsurfrules',
      }
    );

    // .cursor/rules/**/*.mdc
    const workRoots = [path.resolve(workDir)];
    const realWorkDir = realpathSafe(workDir);
    if (realWorkDir && normalizeFsPath(realWorkDir) !== normalizeFsPath(workDir)) {
      workRoots.push(realWorkDir);
    }
    const cursorRulesDir = path.join(workDir, '.cursor', 'rules');
    for (const item of collectBoundedRuleDirFiles(cursorRulesDir, /\.mdc$/i, { allowedRoots: workRoots })) {
      candidates.push({
        id: `rule-workspace-cursor-mdc-${item.relPosix.toLowerCase()}`,
        fileName: `.cursor/rules/${item.relPosix}`,
        path: item.absPath,
        harness: 'Cursor',
        harnessId: 'cursor',
        scope: 'workspace',
        format: 'cursor-mdc',
      });
    }

    // .clinerules (either single file or directory of *.md files)
    const clinePath = path.join(workDir, '.clinerules');
    const clineResolved = resolveLocalPathSafe(clinePath, { rejectProtectedAuth: true });
    if (clineResolved.ok && clineResolved.isFile) {
      candidates.push({
        id: 'rule-workspace-clinerules',
        fileName: '.clinerules',
        path: clinePath,
        harness: 'Cline',
        harnessId: 'cline',
        scope: 'workspace',
        format: 'clinerules',
      });
    } else if (clineResolved.ok && clineResolved.isDirectory) {
      for (const item of collectBoundedRuleDirFiles(clinePath, /\.md$/i, { allowedRoots: workRoots })) {
        candidates.push({
          id: `rule-workspace-clinerules-${item.relPosix.toLowerCase()}`,
          fileName: `.clinerules/${item.relPosix}`,
          path: item.absPath,
          harness: 'Cline',
          harnessId: 'cline',
          scope: 'workspace',
          format: 'clinerules-dir',
        });
      }
    }

    // Local/personal *.local.md files in workspace root
    const workDirLst = lstatSafe(workDir);
    if (workDirLst && workDirLst.isDirectory()) {
      try {
        const rootEntries = fs.readdirSync(workDir, { withFileTypes: true });
        rootEntries.sort((a, b) => a.name.localeCompare(b.name));
        for (const entry of rootEntries) {
          if (!/\.local\.md$/i.test(entry.name)) continue;
          if (!entry.isFile() && !entry.isSymbolicLink()) continue;
          const inferred = inferLocalMdHarness(entry.name);
          candidates.push({
            id: `rule-workspace-local-${entry.name.toLowerCase()}`,
            fileName: entry.name,
            path: path.join(workDir, entry.name),
            harness: inferred.harness,
            harnessId: inferred.harnessId,
            scope: 'workspace',
            format: 'local-md',
            isLocal: true,
          });
        }
      } catch {
        // Ignore unreadable workspace root
      }
    }

    // .claude/settings.local.json (metadata-only; never dumps contents)
    candidates.push({
      id: 'rule-workspace-claude-settings-local',
      fileName: '.claude/settings.local.json',
      path: path.join(workDir, '.claude', 'settings.local.json'),
      harness: 'Claude Code',
      harnessId: 'claude',
      scope: 'workspace',
      format: 'claude-settings-local',
      isLocal: true,
    });
  }

  const seenPaths = new Set();
  /** @type {Array<Record<string, any>>} */
  const rules = [];
  const truncatedRulePaths = new Set();

  for (const cand of candidates) {
    const norm = normalizeFsPath(cand.path);
    if (seenPaths.has(norm)) continue;
    const resolvedTarget = resolveSymlinkTargetSafe(cand.path);
    if (!resolvedTarget || isProtectedAuthFile(cand.path) || isProtectedAuthFile(resolvedTarget)) {
      continue;
    }
    const st = statSafe(resolvedTarget);
    if (!st || !st.isFile()) continue;
    seenPaths.add(norm);
    const readTarget = resolvedTarget;
    const hashInfo = readFileHashInfoSingleFd(readTarget);
    if (hashInfo.truncated) truncatedRulePaths.add(norm);

    /** @type {Record<string, any>} */
    const rec = {
      id: cand.id,
      fileName: cand.fileName,
      path: cand.path,
      realPath: readTarget,
      harness: cand.harness,
      harnessId: cand.harnessId,
      scope: cand.scope,
      format: cand.format,
      sizeBytes: st.size,
      estimatedTokens: estimateRuleTokens(st.size),
      mtimeMs: st.mtimeMs,
      modifiedAt: new Date(st.mtimeMs).toISOString(),
      contentHash: hashInfo.hash,
    };

    if (cand.deprecated) {
      rec.deprecated = true;
      rec.hasIssue = true;
      rec.issueReason = cand.issueReason;
      rec.deprecationNote = cand.deprecationNote;
    }
    if (cand.isLocal) {
      rec.isLocal = true;
    }

    // Parse frontmatter for .cursor/rules/*.mdc and line counts for small markdown/rule files
    if (cand.format === 'cursor-mdc') {
      const readRes = readLocalRuleFileBounded(readTarget, MAX_ECO_READ_BYTES);
      if (readRes.ok && !readRes.truncated) {
        const fm = parseMdcFrontmatter(readRes.text);
        rec.lineCount = countRuleLines(readRes.text);
        rec.description = fm.description;
        rec.globs = fm.globs;
        rec.alwaysApply = fm.alwaysApply;
        rec.frontmatter = {
          description: fm.description,
          globs: fm.globs,
          alwaysApply: fm.alwaysApply,
          ...(fm.unclosed ? { unclosed: true } : {}),
        };
      } else {
        rec.description = null;
        rec.globs = [];
        rec.alwaysApply = false;
        rec.frontmatter = { description: null, globs: [], alwaysApply: false };
      }
    }

    rules.push(rec);
  }

  // Group rules by filename to attach content-hash diff-aware duplicate/override status (#81)
  const rulesByFileName = new Map();
  for (const r of rules) {
    const key = String(r.fileName || '').toLowerCase();
    if (!rulesByFileName.has(key)) rulesByFileName.set(key, []);
    rulesByFileName.get(key).push(r);
  }
  for (const r of rules) {
    const peers = rulesByFileName.get(String(r.fileName || '').toLowerCase()) || [r];
    const orderedPeers = [r, ...peers.filter((p) => p !== r)];
    const copyHashes = orderedPeers.map((p) => ({
      path: p.path,
      realPath: p.realPath,
      scope: p.scope,
      hash: p.contentHash,
      ...(truncatedRulePaths.has(normalizeFsPath(p.path)) ? { truncated: true } : {}),
    }));
    const duplicateStatus = classifyDuplicateStatus(copyHashes);
    const anyTruncated = copyHashes.some((c) => Boolean(c.truncated));
    r.copyHashes = copyHashes;
    r.duplicateStatus = duplicateStatus;
    r.isIdenticalDuplicate = duplicateStatus === 'identical';
    r.isOverride = duplicateStatus === 'override';
    if (anyTruncated) r.truncated = true;
  }

  return /** @type {any} */ (rules);
}

/**
 * Find the enclosing Git repository root (supports worktree `.git` files and directories).
 *
 * @param {string} startDir
 * @returns {string | null}
 */
function findGitRootBounded(startDir, wslOpts = {}) {
  const absStart = path.resolve(startDir);
  const normStart = normalizeFsPath(absStart);
  const normTmp = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmp = realpathSafe(os.tmpdir());
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;
  const normHome = normalizeFsPath(path.resolve(os.homedir()));

  let cur = absStart;
  for (let hop = 0; hop <= MAX_BUDGET_ANCESTOR_HOPS; hop++) {
    if (isRemoteOrWslUncPath(cur) || isWslWindowsHomeBoundary(cur, wslOpts)) return null;
    const normCur = normalizeFsPath(cur);
    if (hop > 0) {
      if (normCur === normTmp || (normRealTmp && normCur === normRealTmp) || (normCur === normHome && normStart !== normHome)) {
        return null;
      }
    }
    const gitEntry = lstatSafe(path.join(cur, '.git'));
    if (gitEntry && (gitEntry.isDirectory() || gitEntry.isFile())) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

/**
 * Collect safe ancestor directories strictly above `cwd`, bounded by `stopAtDir` or `MAX_BUDGET_ANCESTOR_HOPS`.
 * Returned in outer-to-inner order (closest to root first, closest to `cwd` last).
 *
 * @param {string} cwd
 * @param {string | null} homeDir
 * @param {string | null} gitRoot
 * @param {boolean} includeGlobal
 * @returns {string[]}
 */
function collectSafeBudgetAncestors(cwd, homeDir, gitRoot, includeGlobal, wslOpts = {}) {
  const normCwd = normalizeFsPath(path.resolve(cwd));
  const normGit = gitRoot ? normalizeFsPath(path.resolve(gitRoot)) : null;

  // Stop at the repository root regardless of `includeGlobal` so outer directories never leak into the checkout.
  if (normGit && normCwd === normGit) {
    return [];
  }
  // In repo-only mode (`includeGlobal: false`), never walk above `cwd` when outside a Git repo.
  if (!includeGlobal && !normGit) {
    return [];
  }

  const normHome = homeDir ? normalizeFsPath(path.resolve(homeDir)) : null;
  const realHome = homeDir ? realpathSafe(homeDir) : null;
  const normRealHome = realHome ? normalizeFsPath(realHome) : null;
  const shouldProbeOsHome = Boolean(includeGlobal || homeDir);
  const normOsHome = shouldProbeOsHome ? normalizeFsPath(path.resolve(os.homedir())) : null;
  const realOsHome = shouldProbeOsHome ? realpathSafe(os.homedir()) : null;
  const normRealOsHome = realOsHome ? normalizeFsPath(realOsHome) : null;
  const normTmpDir = normalizeFsPath(path.resolve(os.tmpdir()));
  const realTmpDir = realpathSafe(os.tmpdir());
  const normRealTmpDir = realTmpDir ? normalizeFsPath(realTmpDir) : null;

  /** @type {string[]} */
  const ancestors = [];
  let cur = path.resolve(cwd);
  for (let hop = 0; hop < MAX_BUDGET_ANCESTOR_HOPS; hop++) {
    const parent = path.dirname(cur);
    if (parent === cur || path.dirname(parent) === parent) break;
    if (isRemoteOrWslUncPath(parent) || isWslWindowsHomeBoundary(parent, wslOpts)) break;
    const normParent = normalizeFsPath(parent);
    if (!includeGlobal && normGit && !isPathInsideDir(parent, gitRoot)) {
      break;
    }
    if (
      (normHome && normParent === normHome) ||
      (normRealHome && normParent === normRealHome) ||
      normParent === normOsHome ||
      (normRealOsHome && normParent === normRealOsHome) ||
      normParent === normTmpDir ||
      (normRealTmpDir && normParent === normRealTmpDir)
    ) {
      // Never walk into global home directory or OS temp root as a workspace ancestor
      break;
    }
    const lst = lstatSafe(parent);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) break;
    ancestors.push(parent);
    if (normGit && normParent === normGit) break;
    cur = parent;
  }
  ancestors.reverse();
  return ancestors;
}

/**
 * Check if `targetPath` is inside any of `roots`.
 *
 * @param {string} targetPath
 * @param {string[]} roots
 * @returns {boolean}
 */
function isInsideAnyAllowedRoot(targetPath, roots) {
  for (const r of roots) {
    if (!r) continue;
    if (isPathInsideDir(targetPath, r)) return true;
  }
  return false;
}

/**
 * Resolve an `@import` target safely within `allowedRoots` (never reading auth files or remote UNC paths).
 *
 * @param {string} spec
 * @param {string} sourcePath
 * @param {string | null} homeDir
 * @param {string[]} allowedRoots
 * @returns {string | null}
 */
export function resolveBudgetImportTarget(spec, sourcePath, homeDir, allowedRoots) {
  if (!spec || isRemoteOrWslUncPath(spec)) return null;
  let candidate;
  if (spec.startsWith('~/')) {
    if (!homeDir) return null;
    candidate = path.resolve(homeDir, spec.slice(2));
  } else if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
    candidate = path.resolve(spec);
  } else {
    candidate = path.resolve(path.dirname(path.resolve(sourcePath)), spec);
  }
  if (isRemoteOrWslUncPath(candidate) || isProtectedAuthFile(candidate)) return null;
  if (!isInsideAnyAllowedRoot(candidate, allowedRoots)) return null;
  const resolved = resolveLocalPathSafe(candidate, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.path || !resolved.isFile) return null;
  if (!isInsideAnyAllowedRoot(resolved.path, allowedRoots)) return null;
  return resolved.path;
}

/**
 * Extract normalized significant paragraphs from instruction markdown text for duplicate detection.
 * Only standalone prose counts (see `scanProseParagraphs`); tiny paragraphs (<40 chars) are ignored.
 * Every occurrence is returned, including repeats within the same file.
 *
 * @param {string} text
 */
export function extractSignificantParagraphs(text) {
  if (typeof text !== 'string' || !text.trim()) return [];
  const out = [];
  for (const block of scanProseParagraphs(text)) {
    const normalized = block.raw.replace(/\s+/g, ' ').trim();
    if (normalized.length < MIN_DUP_PARAGRAPH_CHARS) continue;
    const key = normalized.toLowerCase();
    const hash = crypto.createHash('sha256').update(key, 'utf8').digest('hex').slice(0, 16);
    const safePreview = redactSecretsText(normalized).replace(/[\r\n\t]+/g, ' ').trim();
    const preview = safePreview.length > 72 ? `${safePreview.slice(0, 69)}...` : safePreview;
    out.push({
      ...block,
      hash,
      normalized,
      charLength: normalized.length,
      estimatedTokens: estimateRuleTokens(Buffer.byteLength(normalized, 'utf8')),
      preview,
    });
  }
  return out;
}

/**
 * Audit startup instruction context budget per harness.
 * Walks global + ancestor + workspace + resolved `@import`s + `alwaysApply: true` `.mdc` rules,
 * computes lines/bytes/estimatedTokens, detects duplicate paragraphs and deprecated `.cursorrules`.
 *
 * @param {{
 *   homeDir?: string | null,
 *   cwd?: string | null,
 *   includeGlobal?: boolean,
 *   tokenWarnThreshold?: number,
 *   tokenErrorThreshold?: number,
 *   isWsl?: boolean,
 *   platform?: string,
 *   env?: Record<string, string | undefined> | null,
 * }} [opts]
 * @returns {{
 *   cwd: string | null,
 *   includeGlobal: boolean,
 *   truncated: boolean,
 *   thresholds: { warnTokens: number, errorTokens: number },
 *   harnesses: Array<{
 *     harnessId: string,
 *     harness: string,
 *     files: Array<{
 *       path: string,
 *       fileName: string,
 *       scope: 'global' | 'ancestor' | 'workspace' | 'import',
 *       format: string,
 *       bytes: number,
 *       lines: number,
 *       estimatedTokens: number,
 *       truncated: boolean,
 *       deprecated: boolean,
 *       alwaysApply?: boolean,
 *       globs?: string[],
 *       importedFrom?: string | null,
 *     }>,
 *     totalFiles: number,
 *     totalLines: number,
 *     totalBytes: number,
 *     estimatedTokens: number,
 *     status: 'ok' | 'warn' | 'error',
 *     conditionalMdcCount?: number,
 *   }>,
 *   duplicateParagraphs: Array<{
 *     hash: string,
 *     charLength: number,
 *     estimatedTokens: number,
 *     preview: string,
 *     scopes: string[],
 *     files: string[],
 *     crossScope: boolean,
 *     classification: 'double-load' | 'maintenance-duplicate',
 *     consumers: string[],
 *     sameFile: boolean,
 *     occurrences: Array<{ path: string, scope: string, lineStart: number, lineEnd: number, harnessIds: string[] }>,
 *   }>,
 *   deprecatedRules: Array<{
 *     path: string,
 *     fileName: string,
 *     harnessId: string,
 *     message: string,
 *   }>,
 *   totals: {
 *     uniqueFiles: number,
 *     totalLines: number,
 *     totalBytes: number,
 *     estimatedTokens: number,
 *     maxHarnessTokens: number,
 *     maxHarnessId: string | null,
 *     duplicateParagraphCount: number,
 *     deprecatedCount: number,
 *   },
 * }}
 */
export function auditRulesBudget({ homeDir, cwd, includeGlobal = true, tokenWarnThreshold = DEFAULT_STARTUP_TOKEN_WARN, tokenErrorThreshold = DEFAULT_STARTUP_TOKEN_ERROR, isWsl, platform, env } = {}) {
  const wslOpts = { isWsl, platform, env };
  const effectiveIncludeGlobal = Boolean(includeGlobal) && homeDir !== null;
  const effectiveHome = effectiveIncludeGlobal ? (homeDir === undefined ? HOME : homeDir) : null;
  const effectiveCwd = resolveWorkspaceCwd(cwd === undefined ? process.cwd() : cwd, wslOpts);
  const cleanCwd = effectiveCwd ? path.resolve(effectiveCwd) : null;
  const cleanHome = typeof effectiveHome === 'string' && effectiveHome.trim() ? path.resolve(effectiveHome.trim()) : null;
  const gitRoot = cleanCwd ? findGitRootBounded(cleanCwd, wslOpts) : null;
  const ancestors = cleanCwd ? collectSafeBudgetAncestors(cleanCwd, cleanHome, gitRoot, effectiveIncludeGlobal, wslOpts) : [];

  /**
   * Append a resolved local non-root directory and its canonical realpath (if distinct) to `roots`.
   *
   * @param {string[]} roots
   * @param {string | null | undefined} dir
   */
  const appendSafeRoot = (roots, dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const resolved = path.resolve(dir.trim());
    if (isRemoteOrWslUncPath(resolved) || path.dirname(resolved) === resolved) return;
    const normResolved = normalizeFsPath(resolved);
    if (!roots.some((r) => normalizeFsPath(r) === normResolved)) {
      roots.push(resolved);
    }
    const rr = realpathSafe(resolved);
    if (rr && !isRemoteOrWslUncPath(rr) && path.dirname(rr) !== rr) {
      const normRr = normalizeFsPath(rr);
      if (!roots.some((r) => normalizeFsPath(r) === normRr)) {
        roots.push(rr);
      }
    }
  };

  /** @type {string[]} */
  const allowedRoots = [];
  for (const rootCand of [gitRoot || cleanCwd, effectiveIncludeGlobal ? cleanHome : null]) {
    appendSafeRoot(allowedRoots, rootCand);
  }
  /** @type {string[]} */
  const projectOnlyRoots = [];
  appendSafeRoot(projectOnlyRoots, gitRoot || cleanCwd);

  const baseScopeRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
  /** @type {Map<string, string[]>} */
  const ancestorRootsByDir = new Map();
  for (const anc of ancestors) {
    const ancRoots = [...baseScopeRoots];
    appendSafeRoot(ancRoots, anc);
    ancestorRootsByDir.set(anc, ancRoots);
  }

  /** @type {WeakMap<string[], string>} */
  const rootSetIdMap = new WeakMap();
  let nextRootSetId = 1;
  /**
   * @param {string[]} roots
   * @returns {string}
   */
  const getRootsCacheKey = (roots) => {
    if (!Array.isArray(roots)) return 'none';
    let id = rootSetIdMap.get(roots);
    if (!id) {
      id = `r${nextRootSetId++}`;
      rootSetIdMap.set(roots, id);
    }
    return id;
  };

  /** @type {Map<string, ReturnType<typeof readLocalRuleFileBounded>>} */
  const fileReadCache = new Map();
  let fileReadCacheBytes = 0;
  /**
   * @param {string} filePath
   * @param {string[]} [roots]
   */
  const readCached = (filePath, roots = allowedRoots) => {
    const rootsKey = getRootsCacheKey(roots);
    const key = `${rootsKey}:${normalizeFsPath(filePath)}`;
    if (fileReadCache.has(key)) return fileReadCache.get(key);
    const res = readLocalRuleFileBounded(filePath, MAX_BUDGET_FILE_BYTES, { allowedRoots: roots });
    const cost = res.ok && !res.truncated ? Buffer.byteLength(res.text, 'utf8') : 0;
    if (fileReadCacheBytes + cost <= MAX_BUDGET_TOTAL_TEXT_BYTES) {
      fileReadCache.set(key, res);
      fileReadCacheBytes += cost;
    }
    return res;
  };

  /** @type {Map<string, { path: string, bytes: number, lines: number, estimatedTokens: number, scope: string, isMdc: boolean, text: string }>} */
  const uniqueFilesMap = new Map();
  /** @type {Array<{ path: string, fileName: string, harnessId: string, message: string }>} */
  const deprecatedRules = [];
  const seenDeprecated = new Set();
  /** @type {Map<string, Set<string>>} canonical file -> harness ids whose startup chain loads it */
  const harnessesByFile = new Map();
  let totalImportVisits = 0;
  let totalRetainedTextBytes = 0;
  let traversalCapped = false;

  /**
   * Build a chain entry and optionally expand `@import`s.
   *
   * @param {{
   *   harnessId: string,
   *   harness: string,
   *   entries: Array<{ path: string, fileName: string, scope: 'global' | 'ancestor' | 'workspace', format: string, deprecated?: boolean, alwaysApply?: boolean, globs?: string[], allowedRoots?: string[] }>,
   *   followImports?: boolean,
   *   conditionalMdcCount?: number,
   *   conditionalRuleCount?: number,
   * }} spec
   */
  const buildHarnessChain = ({ harnessId, harness, entries, followImports = false, conditionalMdcCount, conditionalRuleCount }) => {
    /** @type {Array<any>} */
    const chainFiles = [];
    const seenInChain = new Set();
    /** @type {Map<string, number>} */
    const expandedMinHop = new Map();

    /**
     * @param {{ path: string, fileName: string, scope: 'global' | 'ancestor' | 'workspace' | 'import', format: string, deprecated?: boolean, alwaysApply?: boolean, globs?: string[], importedFrom?: string | null, allowedRoots?: string[] }} item
     * @param {number} hop
     */
    const addFile = (item, hop) => {
      const targetRoots =
        Array.isArray(item.allowedRoots) && item.allowedRoots.length > 0
          ? item.allowedRoots
          : baseScopeRoots;
      const readRes = readCached(item.path, targetRoots);
      if (!readRes || !readRes.ok || !readRes.realPath) return;
      const canonKey = normalizeFsPath(readRes.realPath);
      let consumers = harnessesByFile.get(canonKey);
      if (!consumers) harnessesByFile.set(canonKey, (consumers = new Set()));
      consumers.add(harnessId);

      if (!seenInChain.has(canonKey)) {
        seenInChain.add(canonKey);

        const lines = readRes.truncated ? 0 : countRuleLines(readRes.text);
        const estTokens = estimateRuleTokens(readRes.sizeBytes);
        const rec = {
          path: item.path,
          fileName: item.fileName,
          scope: item.scope,
          format: item.format,
          bytes: readRes.sizeBytes,
          lines,
          estimatedTokens: estTokens,
          truncated: readRes.truncated,
          deprecated: Boolean(item.deprecated),
          ...(typeof item.alwaysApply === 'boolean' ? { alwaysApply: item.alwaysApply } : {}),
          ...(Array.isArray(item.globs) ? { globs: item.globs } : {}),
          ...(item.importedFrom ? { importedFrom: item.importedFrom } : {}),
        };
        chainFiles.push(rec);

        if (!uniqueFilesMap.has(canonKey)) {
          let retainedText = '';
          if (!readRes.truncated && readRes.text) {
            const textBytes = Buffer.byteLength(readRes.text, 'utf8');
            if (totalRetainedTextBytes + textBytes <= MAX_BUDGET_TOTAL_TEXT_BYTES) {
              retainedText = readRes.text;
              totalRetainedTextBytes += textBytes;
            } else {
              traversalCapped = true;
            }
          }
          uniqueFilesMap.set(canonKey, {
            path: item.path,
            bytes: readRes.sizeBytes,
            lines,
            estimatedTokens: estTokens,
            scope: item.scope,
            isMdc: item.format === 'cursor-mdc',
            text: retainedText,
          });
        }

        if (item.deprecated && !seenDeprecated.has(canonKey)) {
          seenDeprecated.add(canonKey);
          deprecatedRules.push({
            path: item.path,
            fileName: item.fileName,
            harnessId,
            message: 'Legacy .cursorrules is deprecated; migrate to .cursor/rules/*.mdc.',
          });
        }
      }

      if (followImports && !readRes.truncated && hop < MAX_BUDGET_IMPORT_HOPS) {
        const prevHop = expandedMinHop.get(canonKey);
        if (prevHop !== undefined && prevHop <= hop) return;
        expandedMinHop.set(canonKey, hop);

        const imports = extractMarkdownAtImports(readRes.text);
        for (const imp of imports) {
          if (totalImportVisits >= MAX_BUDGET_IMPORT_VISITS) {
            traversalCapped = true;
            return;
          }
          totalImportVisits++;
          const targetReal = resolveBudgetImportTarget(
            imp.spec,
            readRes.realPath,
            effectiveIncludeGlobal ? cleanHome : null,
            targetRoots
          );
          if (!targetReal) continue;
          addFile(
            {
              path: targetReal,
              fileName: path.basename(targetReal),
              scope: 'import',
              format: 'import',
              importedFrom: item.fileName,
              allowedRoots: targetRoots,
            },
            hop + 1
          );
        }
      }
    };

    for (const entry of entries) {
      addFile(entry, 0);
    }

    if (chainFiles.length === 0) return null;

    const totalFiles = chainFiles.length;
    const totalLines = chainFiles.reduce((s, f) => s + f.lines, 0);
    const totalBytes = chainFiles.reduce((s, f) => s + f.bytes, 0);
    const estimatedTokens = chainFiles.reduce((s, f) => s + f.estimatedTokens, 0);
    /** @type {'ok' | 'warn' | 'error'} */
    const status =
      estimatedTokens >= tokenErrorThreshold
        ? 'error'
        : estimatedTokens >= tokenWarnThreshold
          ? 'warn'
          : 'ok';

    return {
      harnessId,
      harness,
      files: chainFiles,
      totalFiles,
      totalLines,
      totalBytes,
      estimatedTokens,
      status,
      ...(typeof conditionalMdcCount === 'number' ? { conditionalMdcCount } : {}),
      ...(typeof conditionalRuleCount === 'number' ? { conditionalRuleCount } : {}),
    };
  };

  /** @type {Array<any>} */
  const harnessReports = [];

  // 1. Claude Code startup chain
  {
    /** @type {Array<any>} */
    const entries = [];
    if (cleanHome) {
      entries.push({
        path: path.join(cleanHome, '.claude', 'CLAUDE.md'),
        fileName: '~/.claude/CLAUDE.md',
        scope: 'global',
        format: 'claude-md',
      });
    }
    for (const anc of ancestors) {
      const ancRoots = ancestorRootsByDir.get(anc) || baseScopeRoots;
      entries.push(
        {
          path: path.join(anc, 'CLAUDE.md'),
          fileName: path.basename(anc) + '/CLAUDE.md',
          scope: 'ancestor',
          format: 'claude-md',
          allowedRoots: ancRoots,
        },
        {
          path: path.join(anc, '.claude', 'CLAUDE.md'),
          fileName: path.basename(anc) + '/.claude/CLAUDE.md',
          scope: 'ancestor',
          format: 'claude-md',
          allowedRoots: ancRoots,
        }
      );
    }
    let conditionalClaudeRuleCount = 0;
    if (cleanCwd) {
      entries.push(
        { path: path.join(cleanCwd, 'CLAUDE.md'), fileName: 'CLAUDE.md', scope: 'workspace', format: 'claude-md' },
        {
          path: path.join(cleanCwd, '.claude', 'CLAUDE.md'),
          fileName: '.claude/CLAUDE.md',
          scope: 'workspace',
          format: 'claude-md',
        },
        {
          path: path.join(cleanCwd, 'CLAUDE.local.md'),
          fileName: 'CLAUDE.local.md',
          scope: 'workspace',
          format: 'local-md',
        }
      );
      const claudeRulesDir = path.join(cleanCwd, '.claude', 'rules');
      const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
      for (const item of collectBoundedRuleDirFiles(claudeRulesDir, /\.md$/i, { allowedRoots: targetRoots })) {
        const readRes = readCached(item.absPath, targetRoots);
        if (!readRes || !readRes.ok) continue;
        if (hasPathScopedClaudeFrontmatter(readRes.prefix)) {
          conditionalClaudeRuleCount++;
          continue;
        }
        entries.push({
          path: item.absPath,
          fileName: `.claude/rules/${item.relPosix}`,
          scope: 'workspace',
          format: 'claude-rule',
        });
      }
    }
    const rep = buildHarnessChain({
      harnessId: 'claude',
      harness: 'Claude Code',
      entries,
      followImports: true,
      ...(conditionalClaudeRuleCount > 0 ? { conditionalRuleCount: conditionalClaudeRuleCount } : {}),
    });
    if (rep) harnessReports.push(rep);
  }

  // 2. Codex / Shared AGENTS.md startup chain
  {
    /** @type {Array<any>} */
    const entries = [];
    if (cleanHome) {
      const hasCustomCodexHome =
        homeDir === undefined && typeof process.env.CODEX_HOME === 'string' && process.env.CODEX_HOME.trim().length > 0;
      const codexHomeDir = getCodexHome(cleanHome, hasCustomCodexHome ? process.env : {});
      const codexGlobalRoots = [...allowedRoots];
      if (hasCustomCodexHome) {
        appendSafeRoot(codexGlobalRoots, codexHomeDir);
      }
      const codexGlobalOv = path.join(codexHomeDir, 'AGENTS.override.md');
      const codexGlobal = path.join(codexHomeDir, 'AGENTS.md');
      const agentsGlobal = path.join(cleanHome, '.agents', 'AGENTS.md');
      if (readCached(codexGlobalOv, codexGlobalRoots)?.ok) {
        entries.push({
          path: codexGlobalOv,
          fileName: hasCustomCodexHome ? '$CODEX_HOME/AGENTS.override.md' : '~/.codex/AGENTS.override.md',
          scope: 'global',
          format: 'agents-md',
          allowedRoots: codexGlobalRoots,
        });
      } else if (readCached(codexGlobal, codexGlobalRoots)?.ok) {
        entries.push({
          path: codexGlobal,
          fileName: hasCustomCodexHome ? '$CODEX_HOME/AGENTS.md' : '~/.codex/AGENTS.md',
          scope: 'global',
          format: 'agents-md',
          allowedRoots: codexGlobalRoots,
        });
      } else {
        entries.push({ path: agentsGlobal, fileName: '~/.agents/AGENTS.md', scope: 'global', format: 'agents-md' });
      }
    }
    for (const anc of ancestors) {
      const ancRoots = ancestorRootsByDir.get(anc) || baseScopeRoots;
      const ov = path.join(anc, 'AGENTS.override.md');
      const ag = path.join(anc, 'AGENTS.md');
      if (readCached(ov, ancRoots)?.ok) {
        entries.push({
          path: ov,
          fileName: path.basename(anc) + '/AGENTS.override.md',
          scope: 'ancestor',
          format: 'agents-md',
          allowedRoots: ancRoots,
        });
      } else {
        entries.push({
          path: ag,
          fileName: path.basename(anc) + '/AGENTS.md',
          scope: 'ancestor',
          format: 'agents-md',
          allowedRoots: ancRoots,
        });
      }
    }
    if (cleanCwd) {
      const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
      const wsOv = path.join(cleanCwd, 'AGENTS.override.md');
      const wsAg = path.join(cleanCwd, 'AGENTS.md');
      if (readCached(wsOv, targetRoots)?.ok) {
        entries.push({
          path: wsOv,
          fileName: 'AGENTS.override.md',
          scope: 'workspace',
          format: 'agents-md',
        });
      } else {
        entries.push({
          path: wsAg,
          fileName: 'AGENTS.md',
          scope: 'workspace',
          format: 'agents-md',
        });
      }
    }
    const rep = buildHarnessChain({ harnessId: 'codex', harness: 'Codex / AGENTS.md', entries, followImports: false });
    if (rep) harnessReports.push(rep);
  }

  // 3. Gemini / Antigravity startup chain
  {
    /** @type {Array<any>} */
    const entries = [];
    if (cleanHome) {
      entries.push({
        path: path.join(cleanHome, '.gemini', 'GEMINI.md'),
        fileName: '~/.gemini/GEMINI.md',
        scope: 'global',
        format: 'gemini-md',
      });
    }
    for (const anc of ancestors) {
      const ancRoots = ancestorRootsByDir.get(anc) || baseScopeRoots;
      entries.push({
        path: path.join(anc, 'GEMINI.md'),
        fileName: path.basename(anc) + '/GEMINI.md',
        scope: 'ancestor',
        format: 'gemini-md',
        allowedRoots: ancRoots,
      });
    }
    if (cleanCwd) {
      entries.push(
        { path: path.join(cleanCwd, 'GEMINI.md'), fileName: 'GEMINI.md', scope: 'workspace', format: 'gemini-md' },
        {
          path: path.join(cleanCwd, 'GEMINI.local.md'),
          fileName: 'GEMINI.local.md',
          scope: 'workspace',
          format: 'local-md',
        }
      );
    }
    const rep = buildHarnessChain({
      harnessId: 'gemini',
      harness: 'Gemini / Antigravity',
      entries,
      followImports: true,
    });
    if (rep) harnessReports.push(rep);
  }

  // 4. Cursor startup chain (alwaysApply: true .mdc rules + legacy .cursorrules)
  if (cleanCwd) {
    /** @type {Array<any>} */
    const entries = [];
    let conditionalMdcCount = 0;
    const cursorRulesDir = path.join(cleanCwd, '.cursor', 'rules');
    const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
    for (const item of collectBoundedRuleDirFiles(cursorRulesDir, /\.mdc$/i, { allowedRoots: targetRoots })) {
      const readRes = readCached(item.absPath, targetRoots);
      if (!readRes || !readRes.ok) continue;
      const fm = parseMdcFrontmatter(readRes.prefix);
      if (fm.alwaysApply) {
        entries.push({
          path: item.absPath,
          fileName: `.cursor/rules/${item.relPosix}`,
          scope: 'workspace',
          format: 'cursor-mdc',
          alwaysApply: true,
          globs: fm.globs,
        });
      } else {
        conditionalMdcCount++;
      }
    }
    entries.push({
      path: path.join(cleanCwd, '.cursorrules'),
      fileName: '.cursorrules',
      scope: 'workspace',
      format: 'cursorrules',
      deprecated: true,
    });
    const rep = buildHarnessChain({
      harnessId: 'cursor',
      harness: 'Cursor',
      entries,
      followImports: false,
      conditionalMdcCount,
    });
    if (rep) harnessReports.push(rep);
  }

  // 5–6. GitHub Copilot and Windsurf each load one workspace instruction file.
  if (cleanCwd) {
    for (const [harnessId, harness, fileName, format] of [
      ['copilot', 'GitHub Copilot', '.github/copilot-instructions.md', 'copilot-instructions'],
      ['windsurf', 'Windsurf', '.windsurfrules', 'windsurfrules'],
    ]) {
      const rep = buildHarnessChain({
        harnessId,
        harness,
        entries: [{ path: path.join(cleanCwd, fileName), fileName, scope: 'workspace', format }],
      });
      if (rep) harnessReports.push(rep);
    }
  }

  // 7. Cline (.clinerules file or .clinerules/*.md)
  if (cleanCwd) {
    /** @type {Array<any>} */
    const entries = [];
    const clinePath = path.join(cleanCwd, '.clinerules');
    const clineResolved = resolveLocalPathSafe(clinePath, { rejectProtectedAuth: true });
    if (clineResolved.ok && clineResolved.isFile) {
      entries.push({
        path: clinePath,
        fileName: '.clinerules',
        scope: 'workspace',
        format: 'clinerules',
      });
    } else if (clineResolved.ok && clineResolved.isDirectory) {
      const targetRoots = !effectiveIncludeGlobal ? projectOnlyRoots : allowedRoots;
      for (const item of collectBoundedRuleDirFiles(clinePath, /\.md$/i, { allowedRoots: targetRoots })) {
        entries.push({
          path: item.absPath,
          fileName: `.clinerules/${item.relPosix}`,
          scope: 'workspace',
          format: 'clinerules-dir',
        });
      }
    }
    const rep = buildHarnessChain({ harnessId: 'cline', harness: 'Cline', entries });
    if (rep) harnessReports.push(rep);
  }

  // 8. OpenCode (only when global opencode AGENTS.md is present)
  if (cleanHome) {
    const ocGlobal = path.join(cleanHome, '.config', 'opencode', 'AGENTS.md');
    if (readCached(ocGlobal)?.ok) {
      /** @type {Array<any>} */
      const entries = [{ path: ocGlobal, fileName: '~/.config/opencode/AGENTS.md', scope: 'global', format: 'agents-md' }];
      if (cleanCwd) {
        entries.push({ path: path.join(cleanCwd, 'AGENTS.md'), fileName: 'AGENTS.md', scope: 'workspace', format: 'agents-md' });
      }
      const rep = buildHarnessChain({ harnessId: 'opencode', harness: 'OpenCode', entries });
      if (rep) harnessReports.push(rep);
    }
  }

  // Detect duplicate paragraphs across unique files, and repeats within one file
  /** @type {Map<string, { hash: string, charLength: number, estimatedTokens: number, preview: string, scopes: Set<string>, files: string[], occurrences: any[] }>} */
  const paraIndex = new Map();
  for (const [canonKey, fileInfo] of uniqueFilesMap) {
    if (!fileInfo.text) continue;
    const harnessIds = [...(harnessesByFile.get(canonKey) || [])];
    for (const p of extractSignificantParagraphs(fileInfo.text)) {
      let bucket = paraIndex.get(p.hash);
      if (!bucket) {
        bucket = {
          hash: p.hash,
          charLength: p.charLength,
          estimatedTokens: p.estimatedTokens,
          preview: p.preview,
          scopes: new Set(),
          files: [],
          occurrences: [],
        };
        paraIndex.set(p.hash, bucket);
      }
      bucket.scopes.add(fileInfo.scope);
      if (!bucket.files.includes(fileInfo.path)) {
        bucket.files.push(fileInfo.path);
      }
      bucket.occurrences.push({
        path: fileInfo.path,
        scope: fileInfo.scope,
        lineStart: p.lineStart,
        lineEnd: p.lineEnd,
        harnessIds,
      });
    }
  }

  const duplicateParagraphs = [...paraIndex.values()]
    .filter((b) => b.occurrences.length > 1)
    .map((b) => {
      const scopes = [...b.scopes];
      const hasGlobalOrAnc = scopes.includes('global') || scopes.includes('ancestor');
      const hasProject = scopes.includes('workspace') || scopes.includes('import');
      /** @type {Map<string, number>} copies each harness loads in one session */
      const copies = new Map();
      for (const occ of b.occurrences) {
        for (const id of occ.harnessIds) copies.set(id, (copies.get(id) || 0) + 1);
      }
      return {
        hash: b.hash,
        charLength: b.charLength,
        estimatedTokens: b.estimatedTokens,
        preview: b.preview,
        scopes,
        files: b.files,
        crossScope: hasGlobalOrAnc && hasProject,
        classification: /** @type {'double-load' | 'maintenance-duplicate'} */ (
          [...copies.values()].some((n) => n > 1) ? 'double-load' : 'maintenance-duplicate'
        ),
        consumers: [...copies.keys()],
        sameFile: b.occurrences.length > b.files.length,
        occurrences: b.occurrences,
      };
    })
    .sort(
      (a, b) =>
        Number(b.classification === 'double-load') - Number(a.classification === 'double-load') ||
        Number(b.crossScope) - Number(a.crossScope) ||
        b.estimatedTokens - a.estimatedTokens
    );

  let totalLines = 0;
  let totalBytes = 0;
  let totalTokens = 0;
  for (const [, f] of uniqueFilesMap) {
    totalLines += f.lines;
    totalBytes += f.bytes;
    totalTokens += f.estimatedTokens;
  }

  let maxHarnessTokens = 0;
  /** @type {string | null} */
  let maxHarnessId = null;
  for (const h of harnessReports) {
    if (h.estimatedTokens > maxHarnessTokens) {
      maxHarnessTokens = h.estimatedTokens;
      maxHarnessId = h.harnessId;
    }
  }

  return {
    cwd: cleanCwd,
    includeGlobal: effectiveIncludeGlobal,
    truncated: traversalCapped,
    thresholds: {
      warnTokens: tokenWarnThreshold,
      errorTokens: tokenErrorThreshold,
    },
    harnesses: harnessReports,
    duplicateParagraphs,
    deprecatedRules,
    totals: {
      uniqueFiles: uniqueFilesMap.size,
      totalLines,
      totalBytes,
      estimatedTokens: totalTokens,
      maxHarnessTokens,
      maxHarnessId,
      duplicateParagraphCount: duplicateParagraphs.length,
      deprecatedCount: deprecatedRules.length,
    },
  };
}
