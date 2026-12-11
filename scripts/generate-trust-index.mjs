#!/usr/bin/env node
// Deterministic JSDoc security-boundary trust & feature index generator for hm (harness-mgr).
// Scans bin/ and src/ for structured @feature and @boundary JSDoc annotations and emits docs/trust-index.md.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

export const DEFAULT_TRUST_INDEX_PATH = path.join(REPO_ROOT, 'docs', 'trust-index.md');
export const DEFAULT_SCAN_DIRS = Object.freeze(['bin', 'src']);

/**
 * Canonical security-boundary domains supported in `@feature <domain>` JSDoc annotations.
 * Includes `telemetry` (reserved for opt-in telemetry) so schema validation stays forward-compatible.
 */
export const TRUST_DOMAINS = Object.freeze([
  Object.freeze({
    id: 'network',
    title: 'Network',
    description: 'Outbound HTTP(S) requests, proxy/NO_PROXY routing, remote registry fetches, and API metadata probes.',
  }),
  Object.freeze({
    id: 'subprocess',
    title: 'Subprocess Execution',
    description: 'Shell-free child process spawning, process-tree teardown, live streaming commands, and browser/CLI launchers.',
  }),
  Object.freeze({
    id: 'secret-redaction',
    title: 'Secret Redaction',
    description: 'Single-pass scrubbing of credentials, PEM private keys, JWTs, URLs, auth headers, and config diff secrets.',
  }),
  Object.freeze({
    id: 'backup-store',
    title: 'Backup Store',
    description: 'Content-addressable config snapshots, auth-file exclusions, atomic restores, deletion, and local exports.',
  }),
  Object.freeze({
    id: 'config-writes',
    title: 'Config & File Writes',
    description: 'Atomic file persistence, config.json mutations, symlink-safe remediation writes, and controlled cleanup.',
  }),
  Object.freeze({
    id: 'wsl-probe',
    title: 'WSL Probing',
    description: 'Read-only WSL distro enumeration, batched Linux inventory probes, and explicit distro termination/shutdown.',
  }),
  Object.freeze({
    id: 'self-update',
    title: 'Self-Update',
    description: 'Install-mode classification, release version checks, and verified in-place upgrades for git, release, and npm installs.',
  }),
  Object.freeze({
    id: 'remote-control',
    title: 'Remote Control',
    description: 'Opt-in local IPC and HTTP(S) TUI debug server, constant-time bearer auth, headless spawning, and client RPC.',
  }),
  Object.freeze({
    id: 'telemetry',
    title: 'Telemetry',
    description: 'Reserved domain for future opt-in telemetry boundaries (zero runtime entrypoints in the current codebase).',
  }),
]);

export const REQUIRED_ACTIVE_DOMAINS = Object.freeze([
  'network',
  'subprocess',
  'secret-redaction',
  'backup-store',
  'config-writes',
  'wsl-probe',
  'self-update',
  'remote-control',
]);

export const ALLOWED_TRUST_DOMAINS = Object.freeze(new Set(TRUST_DOMAINS.map((d) => d.id)));

const REGEX_PREV_KEYWORDS = new Set([
  'return',
  'case',
  'throw',
  'in',
  'of',
  'typeof',
  'void',
  'delete',
  'new',
  'yield',
  'await',
  'else',
  'do',
]);

const REGEX_PREV_PUNCT = new Set([
  '(',
  '[',
  '{',
  ',',
  ';',
  ':',
  '?',
  '!',
  '~',
  '=',
  '+',
  '-',
  '*',
  '%',
  '&',
  '|',
  '^',
  '<',
  '>',
  '=>',
  '/',
]);

/**
 * Deterministic code-point string comparator (locale-independent across OSes).
 *
 * @param {string} a
 * @param {string} b
 * @returns {number}
 */
function compareCodePoint(a, b) {
  return a < b ? -1 : a > b ? 1 : 0;
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isIdentStart(ch) {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

/**
 * @param {string} ch
 * @returns {boolean}
 */
function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

/**
 * @param {{ type: string, value: string } | null} prevToken
 * @returns {boolean}
 */
function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PREV_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'punct') return REGEX_PREV_PUNCT.has(prevToken.value);
  return false;
}

/**
 * Normalize raw source line endings to LF (`\n`).
 *
 * @param {string} text
 * @returns {string}
 */
function normalizeLf(text) {
  return String(text ?? '').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

/**
 * Parse `@feature` and `@boundary` tags from the inner text of a single `/** ... *\/` JSDoc block.
 *
 * @param {string} rawBody
 * @param {number} startLine
 * @param {string} filePath
 * @returns {{
 *   hasTrustTags: boolean,
 *   features: Array<{ domain: string, line: number }>,
 *   boundaries: Array<{ text: string, line: number }>,
 *   errors: string[],
 * }}
 */
function parseTrustJSDocBlock(rawBody, startLine, filePath) {
  const lines = rawBody.split('\n');
  /** @type {Array<{ domain: string, line: number }>} */
  const features = [];
  /** @type {Array<{ text: string, line: number }>} */
  const boundaries = [];
  /** @type {string[]} */
  const errors = [];
  const seenDomains = new Set();
  const allowedList = [...ALLOWED_TRUST_DOMAINS].join(', ');

  let sawAnyTrustTag = false;
  /** @type {{ text: string, line: number } | null} */
  let activeBoundary = null;

  const flushBoundary = () => {
    if (!activeBoundary) return;
    const text = activeBoundary.text.replace(/\s+/g, ' ').trim();
    if (!text) {
      errors.push(`${filePath}:${activeBoundary.line}: malformed @boundary tag (description is empty)`);
    } else {
      boundaries.push({ text, line: activeBoundary.line });
    }
    activeBoundary = null;
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const tagLine = startLine + idx;
    const cleaned = lines[idx].replace(/^[ \t]*\*?[ \t]?/, '').trimEnd();
    const trimmed = cleaned.trim();

    if (/^@feature(?![A-Za-z0-9_-])/.test(trimmed)) {
      flushBoundary();
      sawAnyTrustTag = true;
      const rest = trimmed.slice('@feature'.length);
      if (rest.length > 0 && !/^[ \t]/.test(rest)) {
        errors.push(`${filePath}:${tagLine}: malformed @feature tag "${trimmed}" (expected "@feature <domain>")`);
        continue;
      }
      const value = rest.trim();
      if (!value) {
        errors.push(`${filePath}:${tagLine}: malformed @feature tag (missing domain; allowed: ${allowedList})`);
        continue;
      }
      if (/\s/.test(value)) {
        errors.push(
          `${filePath}:${tagLine}: malformed @feature tag "${value}" (expected a single domain token; allowed: ${allowedList})`
        );
        continue;
      }
      if (!ALLOWED_TRUST_DOMAINS.has(value)) {
        errors.push(`${filePath}:${tagLine}: unknown @feature domain "${value}" (allowed: ${allowedList})`);
        continue;
      }
      if (seenDomains.has(value)) {
        errors.push(`${filePath}:${tagLine}: duplicate @feature domain "${value}" in the same JSDoc block`);
        continue;
      }
      seenDomains.add(value);
      features.push({ domain: value, line: tagLine });
      continue;
    }

    if (/^@boundary(?![A-Za-z0-9_-])/.test(trimmed)) {
      flushBoundary();
      sawAnyTrustTag = true;
      const rest = trimmed.slice('@boundary'.length);
      if (rest.length > 0 && !/^[ \t]/.test(rest)) {
        errors.push(`${filePath}:${tagLine}: malformed @boundary tag "${trimmed}" (expected "@boundary <description>")`);
        continue;
      }
      activeBoundary = { text: rest.trim(), line: tagLine };
      continue;
    }

    if (trimmed.startsWith('@')) {
      flushBoundary();
      continue;
    }

    if (activeBoundary) {
      if (!trimmed) {
        flushBoundary();
      } else {
        activeBoundary.text = activeBoundary.text ? `${activeBoundary.text} ${trimmed}` : trimmed;
      }
    }
  }

  flushBoundary();

  if (sawAnyTrustTag && errors.length === 0) {
    if (features.length > 0 && boundaries.length === 0) {
      errors.push(`${filePath}:${features[0].line}: orphaned @feature "${features[0].domain}" without matching @boundary`);
    } else if (boundaries.length > 0 && features.length === 0) {
      errors.push(`${filePath}:${boundaries[0].line}: orphaned @boundary without matching @feature`);
    }
  }

  return {
    hasTrustTags: sawAnyTrustTag,
    features,
    boundaries,
    errors,
  };
}

/**
 * Scan forward from right after a JSDoc block's closing `*\/` to identify the declaration
 * (`function`, `class`, `const`, `let`, `var`, with optional `export` / `default` / `async`)
 * and return its symbol name and exact 1-based line number.
 *
 * @param {string} src
 * @param {number} startIdx
 * @param {number} startLine
 * @returns {{ ok: true, symbol: string, kind: string, exported: boolean, line: number } | { ok: false, reason: string }}
 */
function parseFollowingDeclaration(src, startIdx, startLine) {
  const len = src.length;
  let i = startIdx;
  let line = startLine;

  const skipTrivia = () => {
    while (i < len) {
      const ch = src[i];
      if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
        i++;
        continue;
      }
      if (ch === '\n') {
        line++;
        i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '/') {
        i += 2;
        while (i < len && src[i] !== '\n') i++;
        continue;
      }
      if (ch === '/' && src[i + 1] === '*') {
        // Another JSDoc block interrupts attachment to a declaration
        if (src[i + 2] === '*' && src[i + 3] !== '/' && src[i + 3] !== '*') {
          return 'jsdoc';
        }
        i += 2;
        while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
          if (src[i] === '\n') line++;
          i++;
        }
        if (i < len) i += 2;
        continue;
      }
      break;
    }
    return null;
  };

  const readIdent = () => {
    if (i >= len || !isIdentStart(src[i])) return null;
    const start = i;
    i++;
    while (i < len && isIdentPart(src[i])) i++;
    return src.slice(start, i);
  };

  const triviaStop = skipTrivia();
  if (triviaStop === 'jsdoc') {
    return { ok: false, reason: 'followed by another JSDoc block instead of a declaration' };
  }
  if (i >= len) {
    return { ok: false, reason: 'reached end of file without a following declaration' };
  }

  const declLine = line;
  let exported = false;
  let isDefault = false;
  let tok = readIdent();
  if (!tok) {
    return { ok: false, reason: `unexpected token "${src[i]}" after JSDoc block` };
  }

  if (tok === 'export') {
    exported = true;
    if (skipTrivia() === 'jsdoc') {
      return { ok: false, reason: 'interrupted by JSDoc block after export' };
    }
    tok = readIdent();
    if (!tok) {
      return { ok: false, reason: 'expected declaration after export' };
    }
    if (tok === 'default') {
      isDefault = true;
      if (skipTrivia() === 'jsdoc') {
        return { ok: false, reason: 'interrupted by JSDoc block after export default' };
      }
      tok = readIdent();
      if (!tok) {
        return { ok: true, symbol: 'default', kind: 'default', exported: true, line: declLine };
      }
    }
  }

  if (tok === 'async') {
    if (skipTrivia() === 'jsdoc') {
      return { ok: false, reason: 'interrupted by JSDoc block after async' };
    }
    const nextTok = readIdent();
    if (nextTok !== 'function') {
      return { ok: false, reason: `expected "function" after "async", got "${nextTok || src[i] || 'EOF'}"` };
    }
    tok = nextTok;
  }

  if (tok === 'function') {
    skipTrivia();
    if (src[i] === '*') {
      i++;
      skipTrivia();
    }
    const name = readIdent();
    if (name) {
      return { ok: true, symbol: name, kind: 'function', exported, line: declLine };
    }
    if (isDefault) {
      return { ok: true, symbol: 'default', kind: 'function', exported: true, line: declLine };
    }
    return { ok: false, reason: 'anonymous function declaration cannot be indexed' };
  }

  if (tok === 'class') {
    skipTrivia();
    const name = readIdent();
    if (name && name !== 'extends') {
      return { ok: true, symbol: name, kind: 'class', exported, line: declLine };
    }
    if (isDefault) {
      return { ok: true, symbol: 'default', kind: 'class', exported: true, line: declLine };
    }
    return { ok: false, reason: 'anonymous class declaration cannot be indexed' };
  }

  if (tok === 'const' || tok === 'let' || tok === 'var') {
    skipTrivia();
    const name = readIdent();
    if (!name) {
      return { ok: false, reason: `expected identifier after "${tok}"` };
    }
    return { ok: true, symbol: name, kind: tok, exported, line: declLine };
  }

  if (isDefault) {
    return { ok: true, symbol: tok, kind: 'default', exported: true, line: declLine };
  }

  return { ok: false, reason: `expected function, class, const, let, or var declaration (found "${tok}")` };
}

/**
 * Extract all trust-boundary JSDoc entries and validation errors from a single JS/MJS source string.
 * Skips string literals, template literals (including nested `${...}`), regex literals, and line comments
 * so `@feature` / `@boundary` examples inside strings are never misparsed as JSDoc blocks.
 *
 * @param {string} rawSource
 * @param {string} filePath - POSIX relative path (e.g. `src/net.js`)
 * @returns {{
 *   entries: Array<{
 *     domain: string,
 *     boundary: string,
 *     symbol: string,
 *     kind: string,
 *     exported: boolean,
 *     file: string,
 *     line: number,
 *   }>,
 *   errors: string[],
 * }}
 */
export function parseTrustAnnotationsFromSource(rawSource, filePath) {
  const src = normalizeLf(rawSource);
  const len = src.length;
  /** @type {Array<{ domain: string, boundary: string, symbol: string, kind: string, exported: boolean, file: string, line: number }>} */
  const entries = [];
  /** @type {string[]} */
  const errors = [];

  let i = 0;
  let line = 1;
  /** @type {{ type: string, value: string } | null} */
  let prevToken = null;
  /** @type {number[]} */
  const templateBraceDepths = [];

  // Skip leading shebang
  if (src.startsWith('#!')) {
    while (i < len && src[i] !== '\n') i++;
  }

  /**
   * @param {number} startLine
   * @returns {number}
   */
  function scanTemplateChunk(startLine) {
    let chunkLine = startLine;
    while (i < len) {
      const ch = src[i];
      if (ch === '\\') {
        if (src[i + 1] === '\n') chunkLine++;
        i += 2;
        continue;
      }
      if (ch === '`') {
        i++;
        prevToken = { type: 'template', value: '`' };
        return chunkLine;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        prevToken = { type: 'punct', value: '${' };
        templateBraceDepths.push(0);
        return chunkLine;
      }
      if (ch === '\n') chunkLine++;
      i++;
    }
    return chunkLine;
  }

  while (i < len) {
    const ch = src[i];

    // Whitespace
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\f' || ch === '\v') {
      i++;
      continue;
    }
    if (ch === '\n') {
      line++;
      i++;
      continue;
    }

    // Line comments
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }

    // Block / JSDoc comments
    if (ch === '/' && src[i + 1] === '*') {
      const commentStartLine = line;
      const isJsDoc = src[i + 2] === '*' && src[i + 3] !== '/' && src[i + 3] !== '*';
      const bodyStart = isJsDoc ? i + 3 : i + 2;
      i += 2;
      let closed = false;
      while (i < len) {
        if (src[i] === '*' && src[i + 1] === '/') {
          const bodyEnd = i;
          i += 2;
          closed = true;
          if (isJsDoc) {
            const rawBody = src.slice(bodyStart, bodyEnd);
            const parsed = parseTrustJSDocBlock(rawBody, commentStartLine, filePath);
            if (parsed.errors.length > 0) {
              errors.push(...parsed.errors);
            } else if (parsed.hasTrustTags) {
              const decl = parseFollowingDeclaration(src, i, line);
              if (!decl.ok) {
                errors.push(
                  `${filePath}:${commentStartLine}: trust JSDoc block could not attach to a declaration (${decl.reason})`
                );
              } else {
                const boundaryText = parsed.boundaries.map((b) => b.text).join('; ');
                for (const feat of parsed.features) {
                  entries.push({
                    domain: feat.domain,
                    boundary: boundaryText,
                    symbol: decl.symbol,
                    kind: decl.kind,
                    exported: decl.exported,
                    file: filePath,
                    line: decl.line,
                  });
                }
              }
            }
          }
          break;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      if (!closed && isJsDoc) {
        errors.push(`${filePath}:${commentStartLine}: unterminated JSDoc block`);
      }
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      i++;
      while (i < len && src[i] !== quote) {
        if (src[i] === '\\') {
          if (src[i + 1] === '\n') line++;
          i += 2;
          continue;
        }
        if (src[i] === '\n') line++;
        i++;
      }
      if (i < len && src[i] === quote) i++;
      prevToken = { type: 'string', value: quote };
      continue;
    }

    // Template literals
    if (ch === '`') {
      i++;
      line = scanTemplateChunk(line);
      continue;
    }

    // Template interpolation braces
    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
      prevToken = { type: 'punct', value: '{' };
      i++;
      continue;
    }
    if (ch === '}' && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        prevToken = { type: 'punct', value: '}' };
        i++;
        line = scanTemplateChunk(line);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1]--;
      prevToken = { type: 'punct', value: '}' };
      i++;
      continue;
    }

    // Regex literal vs division
    if (ch === '/') {
      if (canStartRegex(prevToken)) {
        i++;
        let inClass = false;
        while (i < len) {
          const rc = src[i];
          if (rc === '\\') {
            i += 2;
            continue;
          }
          if (rc === '[') {
            inClass = true;
            i++;
            continue;
          }
          if (rc === ']') {
            inClass = false;
            i++;
            continue;
          }
          if (rc === '/' && !inClass) {
            i++;
            while (i < len && isIdentPart(src[i])) i++;
            break;
          }
          if (rc === '\n') {
            line++;
            i++;
            break;
          }
          i++;
        }
        prevToken = { type: 'regex', value: '//' };
        continue;
      }
      prevToken = { type: 'punct', value: '/' };
      i++;
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(src[i])) i++;
      prevToken = { type: 'ident', value: src.slice(start, i) };
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      i++;
      while (i < len && (isIdentPart(src[i]) || src[i] === '.')) i++;
      prevToken = { type: 'number', value: '0' };
      continue;
    }

    // Multi-char punctuators relevant to regex heuristic
    const two = src.slice(i, i + 2);
    if (two === '=>' || two === '++' || two === '--') {
      prevToken = { type: 'punct', value: two };
      i += 2;
      continue;
    }

    prevToken = { type: 'punct', value: ch };
    i++;
  }

  return { entries, errors };
}

/**
 * Recursively collect `.js` and `.mjs` files under `scanDirs` inside `repoRoot`,
 * returning deterministic code-point-sorted `{ absPath, relPath }` records with POSIX paths.
 *
 * @param {string} [repoRoot]
 * @param {readonly string[]} [scanDirs]
 * @returns {Array<{ absPath: string, relPath: string }>}
 */
export function collectTrustSourceFiles(repoRoot = REPO_ROOT, scanDirs = DEFAULT_SCAN_DIRS) {
  const absRoot = path.resolve(repoRoot);
  /** @type {Array<{ absPath: string, relPath: string }>} */
  const files = [];

  /** @param {string} dir */
  function walk(dir) {
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    dirEntries.sort((a, b) => compareCodePoint(a.name, b.name));
    for (const entry of dirEntries) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        const relPath = path.relative(absRoot, full).split(path.sep).join('/');
        files.push({ absPath: full, relPath });
      }
    }
  }

  for (const dirName of scanDirs) {
    const absDir = path.join(absRoot, dirName);
    let stat;
    try {
      stat = fs.statSync(absDir);
    } catch {
      continue;
    }
    if (stat.isDirectory()) {
      walk(absDir);
    }
  }

  files.sort((a, b) => compareCodePoint(a.relPath, b.relPath));
  return files;
}

/**
 * Coverage allowlist: repo-relative `src/` paths that may spawn processes or write to disk without
 * any `@feature` annotation. Reserved for pure helper wrappers, each with a reason. Empty today:
 * `src/fs-safe.js` and `src/subprocess.js` carry their own annotations.
 *
 * @type {Readonly<Record<string, string>>}
 */
export const TRUST_COVERAGE_ALLOWLIST = Object.freeze({});

const CHILD_PROCESS_RE = /(?:\bfrom\s*|\bimport\s*\(?\s*|\brequire\s*\(\s*)['"](?:node:)?child_process['"]/;
const SPAWN_CALL_RE = /\b(?:spawn|spawnSync|execFile|execFileSync|execSync)\s*\(/;
const SYNC_WRITE_RE =
  /\b(?:writeFileAtomic|(?:writeFile|appendFile|unlink|rm|rmdir|rename|symlink|link|mkdir|copyFile|cp|chmod|truncate)Sync|createWriteStream)\s*\(/;
// Async forms need an fs receiver so prose such as "symlink(s)" or an unrelated `.rm()` does not match.
const ASYNC_WRITE_RE =
  /\b(?:fs|fsp|fsPromises|fs\.promises)\.(?:writeFile|appendFile|unlink|rm|rmdir|rename|symlink|link|mkdir|copyFile|cp|chmod|truncate)\s*\(/;

/**
 * Report which guarded primitives a source file uses. Comment lines are ignored.
 *
 * @param {string} source
 * @returns {string[]}
 */
function detectGuardedPrimitives(source) {
  const code = normalizeLf(source)
    .split('\n')
    .filter((line) => !/^\s*(?:\/\/|\/\*|\*)/.test(line))
    .join('\n');
  const found = [];
  if (CHILD_PROCESS_RE.test(code) || SPAWN_CALL_RE.test(code)) found.push('subprocess execution');
  if (SYNC_WRITE_RE.test(code) || ASYNC_WRITE_RE.test(code)) found.push('disk writes/deletes');
  return found;
}

/**
 * Scan `bin/` and `src/` in `repoRoot` for trust-boundary JSDoc annotations.
 *
 * @param {string} [repoRoot]
 * @param {{ scanDirs?: readonly string[] }} [opts]
 */
export function scanTrustIndex(repoRoot = REPO_ROOT, opts = {}) {
  const absRoot = path.resolve(repoRoot);
  const scanDirs = Array.isArray(opts.scanDirs) ? opts.scanDirs : DEFAULT_SCAN_DIRS;
  const files = collectTrustSourceFiles(absRoot, scanDirs);
  /** @type {Array<{ domain: string, boundary: string, symbol: string, kind: string, exported: boolean, file: string, line: number }>} */
  const entries = [];
  /** @type {string[]} */
  const errors = [];
  /** @type {string[]} */
  const coverageErrors = [];

  for (const { absPath, relPath } of files) {
    let source = '';
    try {
      source = fs.readFileSync(absPath, 'utf8');
    } catch (err) {
      errors.push(`${relPath}: failed to read file (${err instanceof Error ? err.message : String(err)})`);
      continue;
    }
    const parsed = parseTrustAnnotationsFromSource(source, relPath);
    errors.push(...parsed.errors);
    entries.push(...parsed.entries);
    if (relPath.startsWith('src/') && parsed.entries.length === 0 && !Object.hasOwn(TRUST_COVERAGE_ALLOWLIST, relPath)) {
      const found = detectGuardedPrimitives(source);
      if (found.length > 0) {
        coverageErrors.push(`${relPath}: uses ${found.join(' and ')} but has no @feature/@boundary annotation`);
      }
    }
  }

  entries.sort(
    (a, b) =>
      compareCodePoint(a.domain, b.domain) ||
      compareCodePoint(a.file, b.file) ||
      a.line - b.line ||
      compareCodePoint(a.symbol, b.symbol) ||
      compareCodePoint(a.boundary, b.boundary)
  );

  return {
    ok: errors.length === 0,
    filesScanned: files.length,
    entries,
    errors,
    coverageErrors,
  };
}

/**
 * Escape text safely for inclusion in a single-line GitHub Flavored Markdown table cell.
 *
 * @param {string} text
 * @returns {string}
 */
function escapeMarkdownCell(text) {
  return String(text ?? '')
    .replace(/\r?\n/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/\\/g, '\\\\')
    .replace(/\|/g, '\\|');
}

/**
 * Compute a deterministic POSIX relative link from the output markdown file's directory
 * to a repo-relative POSIX source file path.
 *
 * @param {string} outputPath
 * @param {string} repoRoot
 * @param {string} relFilePosix
 * @returns {string}
 */
function toRelativeMarkdownHref(outputPath, repoRoot, relFilePosix) {
  const absOutDir = path.dirname(path.resolve(outputPath));
  const absTarget = path.resolve(repoRoot, ...relFilePosix.split('/'));
  const rel = path.relative(absOutDir, absTarget).split(path.sep).join('/');
  return rel.startsWith('.') ? rel : `./${rel}`;
}

/**
 * Render deterministic LF-only Markdown for `docs/trust-index.md`.
 *
 * @param {Array<{ domain: string, boundary: string, symbol: string, kind: string, exported: boolean, file: string, line: number }>} entries
 * @param {{ repoRoot?: string, outputPath?: string }} [opts]
 * @returns {string}
 */
export function renderTrustIndexMarkdown(entries, opts = {}) {
  const repoRoot = path.resolve(opts.repoRoot || REPO_ROOT);
  const outputPath = path.resolve(opts.outputPath || path.join(repoRoot, 'docs', 'trust-index.md'));

  /** @type {Map<string, Array<{ domain: string, boundary: string, symbol: string, kind: string, exported: boolean, file: string, line: number }>>} */
  const byDomain = new Map();
  for (const domain of TRUST_DOMAINS) {
    byDomain.set(domain.id, []);
  }

  for (const entry of entries) {
    const bucket = byDomain.get(entry.domain);
    if (bucket) {
      bucket.push(entry);
    }
  }

  for (const list of byDomain.values()) {
    list.sort(
      (a, b) =>
        compareCodePoint(a.file, b.file) ||
        a.line - b.line ||
        compareCodePoint(a.symbol, b.symbol) ||
        compareCodePoint(a.boundary, b.boundary)
    );
  }

  const uniqueFiles = new Set(entries.map((e) => e.file));
  const activeDomainCount = TRUST_DOMAINS.filter((d) => (byDomain.get(d.id)?.length || 0) > 0).length;

  const lines = [];
  lines.push('<!-- Generated deterministically by scripts/generate-trust-index.mjs — do not edit manually. -->');
  lines.push('<!-- Regenerate: npm run trust:generate | Verify: npm run trust:check -->');
  lines.push('');
  lines.push('# Trust & Security-Boundary Code Index');
  lines.push('');
  lines.push('[README](../README.md) › Trust index');
  lines.push('');
  lines.push(
    'This index maps every JSDoc-annotated security-boundary entrypoint across `bin/` and `src/` to its exact file and line number. ' +
      'CI verifies that this file stays synchronized with the codebase via `npm run trust:check`.'
  );
  lines.push('');
  lines.push('## Summary');
  lines.push('');
  lines.push(
    `- **Annotated entrypoints:** ${entries.length} across ${uniqueFiles.size} source file${uniqueFiles.size === 1 ? '' : 's'} and ${activeDomainCount} active domain${activeDomainCount === 1 ? '' : 's'}`
  );
  lines.push(`- **Schema domains:** ${TRUST_DOMAINS.length} (${TRUST_DOMAINS.map((d) => `\`${d.id}\``).join(', ')})`);
  lines.push('- **Verification command:** `npm run trust:check` (regenerate after boundary edits with `npm run trust:generate`)');
  lines.push('');
  lines.push('| Domain | Entrypoints | Files | Scope |');
  lines.push('| --- | ---: | ---: | --- |');

  for (const domain of TRUST_DOMAINS) {
    const domainEntries = byDomain.get(domain.id) || [];
    const domainFiles = new Set(domainEntries.map((e) => e.file));
    const anchor = `#${domain.id}`;
    const label = domainEntries.length > 0 ? `[\`${domain.id}\`](${anchor})` : `\`${domain.id}\``;
    lines.push(
      `| ${label} | ${domainEntries.length} | ${domainFiles.size} | ${escapeMarkdownCell(domain.description)} |`
    );
  }

  lines.push('');
  lines.push('## How to Audit');
  lines.push('');
  lines.push('1. Run `npm run trust:check` to confirm every symbol and line number below matches the current source tree.');
  lines.push('2. Follow the relative links (`../src/...#L<line>`) to inspect each security-boundary entrypoint directly.');
  lines.push(
    '3. When adding or modifying code that touches outbound networking, subprocesses, secret redaction, backups, config/file writes, WSL probing, self-update, remote control, or telemetry, annotate the entrypoint with JSDoc `@feature <domain>` and `@boundary <what it reads, writes, executes, or sends>` tags and run `npm run trust:generate`.'
  );

  for (const domain of TRUST_DOMAINS) {
    const domainEntries = byDomain.get(domain.id) || [];
    if (domainEntries.length === 0) continue;

    lines.push('');
    lines.push(`<a id="${domain.id}"></a>`);
    lines.push(`## \`${domain.id}\` — ${domain.title} (${domainEntries.length})`);
    lines.push('');
    lines.push(domain.description);
    lines.push('');
    lines.push('| Symbol | Location | Boundary |');
    lines.push('| --- | --- | --- |');

    for (const entry of domainEntries) {
      const href = toRelativeMarkdownHref(outputPath, repoRoot, entry.file);
      const locLabel = `${entry.file}#L${entry.line}`;
      lines.push(
        `| \`${escapeMarkdownCell(entry.symbol)}\` | [${locLabel}](${href}#L${entry.line}) | ${escapeMarkdownCell(entry.boundary)} |`
      );
    }
  }

  const emptyDomains = TRUST_DOMAINS.filter((d) => (byDomain.get(d.id)?.length || 0) === 0);
  if (emptyDomains.length > 0) {
    lines.push('');
    lines.push('## Reserved / Zero-Entrypoint Domains');
    lines.push('');
    for (const domain of emptyDomains) {
      lines.push(`- \`${domain.id}\`: 0 annotated entrypoints. ${domain.description}`);
    }
  }

  return `${lines.join('\n')}\n`;
}

/**
 * Scan the repository and generate the rendered `docs/trust-index.md` string.
 *
 * @param {{
 *   repoRoot?: string,
 *   outputPath?: string,
 *   scanDirs?: readonly string[],
 * }} [options]
 */
export function generateTrustIndex(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const outputPath = path.resolve(options.outputPath || path.join(repoRoot, 'docs', 'trust-index.md'));
  const scan = scanTrustIndex(repoRoot, { scanDirs: options.scanDirs });
  if (!scan.ok) {
    return {
      ok: false,
      markdown: null,
      entries: scan.entries,
      filesScanned: scan.filesScanned,
      errors: scan.errors,
      coverageErrors: scan.coverageErrors,
    };
  }
  const markdown = renderTrustIndexMarkdown(scan.entries, { repoRoot, outputPath });
  return {
    ok: true,
    markdown,
    entries: scan.entries,
    filesScanned: scan.filesScanned,
    errors: [],
    coverageErrors: scan.coverageErrors,
  };
}

/**
 * Verify that `docs/trust-index.md` exists and byte-matches deterministic generation.
 *
 * @param {{
 *   repoRoot?: string,
 *   outputPath?: string,
 *   scanDirs?: readonly string[],
 * }} [options]
 */
export function checkTrustIndex(options = {}) {
  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const outputPath = path.resolve(options.outputPath || path.join(repoRoot, 'docs', 'trust-index.md'));
  const relPath = path.relative(repoRoot, outputPath).split(path.sep).join('/') || 'docs/trust-index.md';

  const generated = generateTrustIndex({ repoRoot, outputPath, scanDirs: options.scanDirs });
  if (!generated.ok || generated.coverageErrors.length > 0) {
    return {
      ok: false,
      upToDate: false,
      missing: false,
      crlfOnly: false,
      relPath,
      entryCount: generated.entries.length,
      fileCount: generated.filesScanned,
      domainCount: new Set(generated.entries.map((e) => e.domain)).size,
      errors: [...generated.errors, ...generated.coverageErrors],
    };
  }

  const domainCount = new Set(generated.entries.map((e) => e.domain)).size;

  if (!fs.existsSync(outputPath)) {
    return {
      ok: false,
      upToDate: false,
      missing: true,
      crlfOnly: false,
      relPath,
      entryCount: generated.entries.length,
      fileCount: generated.filesScanned,
      domainCount,
      errors: [`${relPath} is missing. Run npm run trust:generate`],
    };
  }

  const existing = fs.readFileSync(outputPath, 'utf8');
  if (existing !== generated.markdown) {
    const crlfOnly = existing.replace(/\r\n/g, '\n') === generated.markdown;
    const reason = crlfOnly
      ? 'has CRLF line endings instead of LF'
      : 'is out of date with JSDoc @feature/@boundary annotations';
    return {
      ok: false,
      upToDate: false,
      missing: false,
      crlfOnly,
      relPath,
      entryCount: generated.entries.length,
      fileCount: generated.filesScanned,
      domainCount,
      errors: [`${relPath} ${reason}. Run npm run trust:generate`],
    };
  }

  return {
    ok: true,
    upToDate: true,
    missing: false,
    crlfOnly: false,
    relPath,
    entryCount: generated.entries.length,
    fileCount: generated.filesScanned,
    domainCount,
    errors: [],
  };
}

function formatHelp() {
  return [
    'Usage:',
    '  node scripts/generate-trust-index.mjs [--check]',
    '',
    'Options:',
    '  --check      Verify docs/trust-index.md matches generated output without writing, and that every src/ file that spawns processes or writes to disk is annotated (exits 1 otherwise)',
    '  -h, --help   Show this help message',
  ].join('\n');
}

/**
 * CLI runner for `scripts/generate-trust-index.mjs`.
 *
 * @param {string[]} [argv]
 * @param {{ repoRoot?: string, outputPath?: string, scanDirs?: readonly string[] }} [options]
 * @returns {{ exitCode: number, stdout: string, stderr: string }}
 */
export function runGenerateTrustIndexCli(argv = process.argv.slice(2), options = {}) {
  let checkOnly = false;
  for (const arg of argv) {
    if (arg === '-h' || arg === '--help') {
      return { exitCode: 0, stdout: `${formatHelp()}\n`, stderr: '' };
    }
    if (arg === '--check') {
      checkOnly = true;
      continue;
    }
    return {
      exitCode: 2,
      stdout: '',
      stderr: `Unknown option "${arg}". Run: node scripts/generate-trust-index.mjs --help\n`,
    };
  }

  const repoRoot = path.resolve(options.repoRoot || REPO_ROOT);
  const outputPath = path.resolve(options.outputPath || path.join(repoRoot, 'docs', 'trust-index.md'));
  const relPath = path.relative(repoRoot, outputPath).split(path.sep).join('/') || 'docs/trust-index.md';

  if (checkOnly) {
    const res = checkTrustIndex({ repoRoot, outputPath, scanDirs: options.scanDirs });
    if (!res.ok) {
      return {
        exitCode: 1,
        stdout: '',
        stderr: `${res.errors.join('\n')}\n`,
      };
    }
    return {
      exitCode: 0,
      stdout: `${relPath} is up to date (${res.entryCount} entrypoints across ${res.domainCount} domain(s)).\n`,
      stderr: '',
    };
  }

  const generated = generateTrustIndex({ repoRoot, outputPath, scanDirs: options.scanDirs });
  if (!generated.ok) {
    return {
      exitCode: 1,
      stdout: '',
      stderr: `${generated.errors.join('\n')}\n`,
    };
  }

  fs.mkdirSync(path.dirname(outputPath), { recursive: true });
  fs.writeFileSync(outputPath, generated.markdown, { encoding: 'utf8' });
  const domainCount = new Set(generated.entries.map((e) => e.domain)).size;
  return {
    exitCode: 0,
    stdout: `Generated ${relPath} (${generated.entries.length} entrypoints across ${domainCount} domain(s), ${Buffer.byteLength(generated.markdown, 'utf8')} bytes).\n`,
    stderr: '',
  };
}

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  const res = runGenerateTrustIndexCli(process.argv.slice(2));
  if (res.stdout) process.stdout.write(res.stdout);
  if (res.stderr) process.stderr.write(res.stderr);
  process.exit(res.exitCode);
}
