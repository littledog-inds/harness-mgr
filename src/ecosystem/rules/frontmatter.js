import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir, lstatSafe, statSafe } from '../../fs-safe.js';
import { readFileBoundedSingleFd } from '../../diff.js';
import {
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  resolveLocalPathSafe,
  stripYamlScalar,
} from '../shared.js';

export const DEFAULT_STARTUP_TOKEN_WARN = 4000;
export const DEFAULT_STARTUP_TOKEN_ERROR = 12000;
const MAX_RULE_DIR_DEPTH = 2;
const MAX_RULE_DIR_ENTRIES = 128;
export const MAX_BUDGET_IMPORT_HOPS = 5;
export const MAX_BUDGET_IMPORT_VISITS = 128;
export const MAX_BUDGET_FILE_BYTES = 512 * 1024;
export const MAX_BUDGET_TOTAL_TEXT_BYTES = 4 * 1024 * 1024;
export const MAX_BUDGET_ANCESTOR_HOPS = 12;
export const MIN_DUP_PARAGRAPH_CHARS = 40;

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
      if (scalar && /^true$/i.test(scalar)) alwaysApply = true;
      else if (scalar && /^false$/i.test(scalar)) alwaysApply = false;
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
        for (const item of parseYamlFlowArray(rawVal)) globs.push(item);
      } else {
        for (const item of splitGlobScalar(rawVal)) globs.push(item);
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

function stripTrailingImportPunct(raw) {
  let s = raw;
  while (s.length > 0 && /[.,;:!?)'"\]]$/.test(s)) {
    s = s.slice(0, -1);
  }
  return s;
}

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
 * Check if `targetPath` is inside any of `roots`.
 *
 * @param {string} targetPath
 * @param {string[]} roots
 * @returns {boolean}
 */
export function isInsideAnyAllowedRoot(targetPath, roots) {
  for (const r of roots) {
    if (!r) continue;
    if (isPathInsideDir(targetPath, r)) return true;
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
export function readLocalRuleFileBounded(filePath, maxBytes = MAX_BUDGET_FILE_BYTES, opts = {}) {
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
      // Ignore unreadable rule directories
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
export function inferLocalMdHarness(fileName) {
  const low = String(fileName || '').toLowerCase();
  if (low.startsWith('claude.')) return { harness: 'Claude Code', harnessId: 'claude' };
  if (low.startsWith('gemini.')) return { harness: 'Gemini / Antigravity', harnessId: 'gemini' };
  if (low.startsWith('codex.')) return { harness: 'Codex', harnessId: 'codex' };
  if (low.startsWith('cursor.')) return { harness: 'Cursor', harnessId: 'cursor' };
  return { harness: 'Shared Agents', harnessId: 'agents' };
}
