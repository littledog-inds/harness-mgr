import fs from 'node:fs';
import path from 'node:path';
import { isPathInsideDir, lstatSafe, statSafe } from '../../fs-safe.js';
import { readFileBoundedSingleFd } from '../../diff.js';
import {
  isProtectedAuthFile,
  isRemoteOrWslUncPath,
  resolveLocalPathSafe,
} from '../shared.js';
export { hasPathScopedClaudeFrontmatter, parseMdcFrontmatter } from '../../parsers/frontmatter.js';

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
