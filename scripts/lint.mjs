#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { VALID_SKILL_CATEGORIES, validateRegistryPayload } from '../src/registry.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SOURCE_DIRS = ['bin', 'src', 'scripts', 'test'];
const GITLEAKS_DIRS = ['bin', 'src', 'scripts', 'test', 'catalog', '.github', '.githooks'];
const EXPECTED_PKG_FILES = ['bin', 'src', 'catalog', 'README.md', 'LICENSE', 'CHANGELOG.md'];
const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
const WORKS_WITH_REQUIRED_CATEGORIES = new Set(['utilities', 'mcps', 'skills', 'lsps']);
const MAX_REGISTRY_BYTES = 512 * 1024;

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

const dirEntryCache = new Map();

function toRepoRel(absPath) {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/');
}

function getDirEntries(dirPath) {
  if (!dirEntryCache.has(dirPath)) {
    dirEntryCache.set(dirPath, new Set(fs.readdirSync(dirPath)));
  }
  return dirEntryCache.get(dirPath);
}

function isInsideDir(targetPath, dirPath) {
  const normTarget = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
  const normDir = process.platform === 'win32' ? dirPath.toLowerCase() : dirPath;
  const rel = path.relative(normDir, normTarget);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel));
}

function getPathEnvValue(env = process.env) {
  if (process.platform !== 'win32') {
    return env.PATH || '';
  }
  const key = Object.keys(env).find((k) => k.toLowerCase() === 'path');
  return key ? env[key] || '' : '';
}

function getToolCandidateNames(toolName) {
  if (process.platform === 'win32') {
    // Restrict Windows candidates to native executable formats because spawnSync runs with shell: false
    // (.cmd/.bat shims fail with EINVAL on modern Node.js and must not shadow native .exe/.com binaries).
    const allowedWinExts = new Set(['.exe', '.com']);
    const rawExt = process.env.PATHEXT || '.COM;.EXE';
    const exts = [];
    const seen = new Set();
    for (const part of rawExt.split(';')) {
      const trimmed = part.trim();
      if (!trimmed) continue;
      const ext = (trimmed.startsWith('.') ? trimmed : `.${trimmed}`).toLowerCase();
      if (allowedWinExts.has(ext) && !seen.has(ext)) {
        seen.add(ext);
        exts.push(ext);
      }
    }
    if (exts.length === 0) {
      exts.push('.exe', '.com');
    }
    const lowerTool = toolName.toLowerCase();
    if ([...allowedWinExts].some((ext) => lowerTool.endsWith(ext))) {
      return [toolName];
    }
    return exts.map((ext) => `${toolName}${ext}`);
  }

  if (toolName.toLowerCase().endsWith('.exe')) {
    return [toolName];
  }
  return [toolName, `${toolName}.exe`];
}

function resolveExternalTool(toolName, repoRoot) {
  const absRepoRoot = path.resolve(repoRoot);
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(absRepoRoot);
  } catch {
    realRepoRoot = absRepoRoot;
  }
  const isInsideRepo = (targetPath) =>
    isInsideDir(targetPath, absRepoRoot) || isInsideDir(targetPath, realRepoRoot);

  const pathEnv = getPathEnvValue(process.env);
  if (!pathEnv) {
    return { found: false, path: null };
  }

  const candidateNames = getToolCandidateNames(toolName);
  const dirs = pathEnv.split(path.delimiter);

  for (const rawDir of dirs) {
    let dir = rawDir.trim();
    if (!dir) continue;
    if (process.platform === 'win32' && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
      if (!dir) continue;
    }

    const absDir = path.resolve(dir);
    if (isInsideRepo(absDir)) continue;
    try {
      const realDir = fs.realpathSync.native(absDir);
      if (isInsideRepo(realDir)) continue;
    } catch {
      continue;
    }

    for (const name of candidateNames) {
      const candidate = path.join(absDir, name);
      if (isInsideRepo(candidate)) {
        continue;
      }

      let realCandidate;
      try {
        realCandidate = fs.realpathSync.native(candidate);
      } catch {
        continue;
      }

      if (isInsideRepo(realCandidate)) {
        continue;
      }

      let stat;
      try {
        stat = fs.statSync(realCandidate);
      } catch {
        continue;
      }
      if (!stat.isFile()) {
        continue;
      }

      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }

      // Return the approved candidate path (not realpath) so multicall symlinks preserve argv[0].
      return { found: true, path: candidate };
    }
  }

  return { found: false, path: null };
}

function buildExternalEnv(repoRoot) {
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(repoRoot);
  } catch {
    realRepoRoot = path.resolve(repoRoot);
  }

  const env = { ...process.env };
  const pathKey =
    process.platform === 'win32'
      ? Object.keys(env).find((k) => k.toLowerCase() === 'path')
      : 'PATH';
  if (!pathKey || !env[pathKey]) {
    return env;
  }

  const filtered = env[pathKey].split(path.delimiter).filter((rawDir) => {
    let dir = rawDir.trim();
    if (!dir) return false;
    if (process.platform === 'win32' && dir.length >= 2 && dir.startsWith('"') && dir.endsWith('"')) {
      dir = dir.slice(1, -1).trim();
      if (!dir) return false;
    }
    const absDir = path.resolve(dir);
    if (isInsideDir(absDir, realRepoRoot)) return false;
    try {
      const realDir = fs.realpathSync.native(absDir);
      if (isInsideDir(realDir, realRepoRoot)) return false;
    } catch {
      // Ignore unreachable PATH entries
    }
    return true;
  });

  env[pathKey] = filtered.join(path.delimiter);
  return env;
}

function formatSpawnFailure(res) {
  const output = (res.stderr || res.stdout || '').trim();
  if (res.error) {
    const code = res.error.code ? `[${res.error.code}] ` : '';
    return output ? `${code}${res.error.message}: ${output}` : `${code}${res.error.message}`;
  }
  if (res.signal) {
    return output ? `terminated by signal ${res.signal}: ${output}` : `terminated by signal ${res.signal}`;
  }
  return output || `exit ${res.status}`;
}

function checkExactCasePath(absPath) {
  let stat;
  try {
    stat = fs.statSync(absPath);
  } catch {
    return { ok: false, reason: 'path does not exist', stat: null };
  }
  const rel = path.relative(REPO_ROOT, absPath);
  if (!rel || rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) {
    return { ok: true, stat };
  }
  let cur = REPO_ROOT;
  for (const segment of rel.split(path.sep)) {
    const entries = getDirEntries(cur);
    if (!entries.has(segment)) {
      return { ok: false, reason: `exact-case mismatch at "${segment}"`, stat: null };
    }
    cur = path.join(cur, segment);
  }
  return { ok: true, stat };
}

function collectJsFiles(dirs) {
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (entry.name === 'node_modules' || entry.name === '.git') continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else if (entry.isFile() && (entry.name.endsWith('.js') || entry.name.endsWith('.mjs'))) {
        files.push(full);
      }
    }
  }
  for (const dirName of dirs) {
    const absDir = path.join(REPO_ROOT, dirName);
    let dirStat;
    try {
      dirStat = fs.statSync(absDir);
    } catch {
      continue;
    }
    if (dirStat.isDirectory()) {
      walk(absDir);
    }
  }
  files.sort((a, b) => toRepoRel(a).localeCompare(toRepoRel(b)));
  return files;
}

function isIdentStart(ch) {
  return (
    (ch >= 'a' && ch <= 'z') ||
    (ch >= 'A' && ch <= 'Z') ||
    ch === '_' ||
    ch === '$'
  );
}

function isIdentPart(ch) {
  return isIdentStart(ch) || (ch >= '0' && ch <= '9');
}

function canStartRegex(prevToken) {
  if (!prevToken) return true;
  if (prevToken.type === 'ident') return REGEX_PREV_KEYWORDS.has(prevToken.value);
  if (prevToken.type === 'punct') return REGEX_PREV_PUNCT.has(prevToken.value);
  return false;
}

/**
 * Lightweight JS tokenizer that strips comments, regexes, and template literal text
 * so static/dynamic ESM import/export specifiers can be extracted accurately.
 */
function tokenizeJs(src) {
  const tokens = [];
  const len = src.length;
  let i = 0;
  let line = 1;
  // Stack of brace depths for active template literal `${ ... }` interpolations
  const templateBraceDepths = [];

  // Skip leading shebang
  if (src.startsWith('#!')) {
    while (i < len && src[i] !== '\n') i++;
  }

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
        tokens.push({ type: 'template', value: '`', line: chunkLine });
        return chunkLine;
      }
      if (ch === '$' && src[i + 1] === '{') {
        i += 2;
        tokens.push({ type: 'punct', value: '${', line: chunkLine });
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

    // Comments
    if (ch === '/' && src[i + 1] === '/') {
      i += 2;
      while (i < len && src[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && src[i + 1] === '*') {
      i += 2;
      while (i < len && !(src[i] === '*' && src[i + 1] === '/')) {
        if (src[i] === '\n') line++;
        i++;
      }
      i += 2;
      continue;
    }

    // String literals
    if (ch === '\'' || ch === '"') {
      const quote = ch;
      const startLine = line;
      i++;
      let value = '';
      while (i < len && src[i] !== quote) {
        if (src[i] === '\\') {
          if (i + 1 < len) {
            const next = src[i + 1];
            if (next === '\n') line++;
            else value += next;
            i += 2;
            continue;
          }
        }
        if (src[i] === '\n') line++;
        value += src[i];
        i++;
      }
      if (i < len && src[i] === quote) i++;
      tokens.push({ type: 'string', value, line: startLine });
      continue;
    }

    // Template literals
    if (ch === '`') {
      const startLine = line;
      i++;
      line = scanTemplateChunk(startLine);
      continue;
    }

    // Track braces inside template interpolations
    if (ch === '{' && templateBraceDepths.length > 0) {
      templateBraceDepths[templateBraceDepths.length - 1]++;
      tokens.push({ type: 'punct', value: '{', line });
      i++;
      continue;
    }
    if (ch === '}' && templateBraceDepths.length > 0) {
      if (templateBraceDepths[templateBraceDepths.length - 1] === 0) {
        templateBraceDepths.pop();
        tokens.push({ type: 'punct', value: '}', line });
        i++;
        line = scanTemplateChunk(line);
        continue;
      }
      templateBraceDepths[templateBraceDepths.length - 1]--;
      tokens.push({ type: 'punct', value: '}', line });
      i++;
      continue;
    }

    // Regex literal vs division operator
    if (ch === '/') {
      const prev = tokens[tokens.length - 1];
      if (canStartRegex(prev)) {
        const startLine = line;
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
        tokens.push({ type: 'regex', value: '//', line: startLine });
        continue;
      }
      tokens.push({ type: 'punct', value: '/', line });
      i++;
      continue;
    }

    // Identifiers / keywords
    if (isIdentStart(ch)) {
      const start = i;
      i++;
      while (i < len && isIdentPart(src[i])) i++;
      tokens.push({ type: 'ident', value: src.slice(start, i), line });
      continue;
    }

    // Numbers
    if (ch >= '0' && ch <= '9') {
      const start = i;
      i++;
      while (i < len && (isIdentPart(src[i]) || src[i] === '.')) i++;
      tokens.push({ type: 'number', value: src.slice(start, i), line });
      continue;
    }

    // Multi-char punctuators relevant to regex heuristic
    const two = src.slice(i, i + 2);
    if (two === '=>' || two === '++' || two === '--') {
      tokens.push({ type: 'punct', value: two, line });
      i += 2;
      continue;
    }

    tokens.push({ type: 'punct', value: ch, line });
    i++;
  }

  return tokens;
}

function extractModuleSpecifiers(src) {
  const tokens = tokenizeJs(src);
  const specifiers = [];

  for (let i = 0; i < tokens.length; i++) {
    const tok = tokens[i];
    if (tok.type !== 'ident' || (tok.value !== 'import' && tok.value !== 'export')) {
      continue;
    }
    const prev = tokens[i - 1];
    const next = tokens[i + 1];
    // Ignore property accesses (`obj.import`) and object keys (`{ import: 1 }`)
    if (prev && prev.type === 'punct' && prev.value === '.') continue;
    if (!next || (next.type === 'punct' && next.value === ':')) continue;

    if (tok.value === 'import') {
      // import.meta
      if (next.type === 'punct' && next.value === '.') continue;

      // Dynamic import('...')
      if (next.type === 'punct' && next.value === '(') {
        const arg = tokens[i + 2];
        const afterArg = tokens[i + 3];
        if (
          arg &&
          arg.type === 'string' &&
          afterArg &&
          afterArg.type === 'punct' &&
          (afterArg.value === ')' || afterArg.value === ',')
        ) {
          specifiers.push({ specifier: arg.value, line: arg.line });
        }
        continue;
      }

      // Side-effect import '...'
      if (next.type === 'string') {
        specifiers.push({ specifier: next.value, line: next.line });
        continue;
      }

      // Static import ... from '...'
      let j = i + 1;
      let braceDepth = 0;
      while (j < tokens.length) {
        const cur = tokens[j];
        if (cur.type === 'punct' && cur.value === '{') {
          braceDepth++;
        } else if (cur.type === 'punct' && cur.value === '}') {
          braceDepth--;
          if (braceDepth < 0) break;
        } else if (braceDepth === 0 && cur.type === 'ident' && cur.value === 'from') {
          const specTok = tokens[j + 1];
          if (specTok && specTok.type === 'string') {
            specifiers.push({ specifier: specTok.value, line: specTok.line });
          }
          break;
        } else if (braceDepth === 0 && cur.type === 'punct' && cur.value === ';') {
          break;
        } else if (
          braceDepth === 0 &&
          cur.type === 'punct' &&
          cur.value !== '*' &&
          cur.value !== ','
        ) {
          break;
        }
        j++;
      }
      continue;
    }

    // tok.value === 'export'
    if (next.type === 'punct' && next.value === '*') {
      // export * from '...' or export * as ns from '...'
      let j = i + 2;
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'as') {
        j += 2;
      }
      if (tokens[j]?.type === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
        specifiers.push({ specifier: tokens[j + 1].value, line: tokens[j + 1].line });
      }
      continue;
    }

    if (next.type === 'punct' && next.value === '{') {
      // export { ... } from '...'
      let j = i + 2;
      while (j < tokens.length && !(tokens[j].type === 'punct' && tokens[j].value === '}')) {
        j++;
      }
      if (tokens[j]?.type === 'punct' && tokens[j].value === '}') {
        j++;
        if (tokens[j]?.type === 'ident' && tokens[j].value === 'from' && tokens[j + 1]?.type === 'string') {
          specifiers.push({ specifier: tokens[j + 1].value, line: tokens[j + 1].line });
        }
      }
    }
  }

  return specifiers;
}

function isRelativeSpecifier(spec) {
  return spec === '.' || spec === '..' || spec.startsWith('./') || spec.startsWith('../');
}

function checkSyntax(files) {
  const errors = [];
  if (files.length === 0) {
    errors.push('No .js or .mjs files found in bin/, src/, scripts/, test/.');
    return { ok: false, count: 0, errors };
  }
  for (const file of files) {
    try {
      execFileSync(process.execPath, ['--check', file], {
        stdio: ['ignore', 'pipe', 'pipe'],
        shell: false,
        windowsHide: true,
      });
    } catch (err) {
      const detail = (err.stderr ? err.stderr.toString('utf8') : err.message || 'Syntax error').trim();
      errors.push(`${toRepoRel(file)}: ${detail}`);
    }
  }
  return { ok: errors.length === 0, count: files.length, errors };
}

function resolveRelativeSpecifier(file, specifier) {
  let resolvedUrl;
  try {
    resolvedUrl = new URL(specifier, pathToFileURL(file));
  } catch (err) {
    return { ok: false, reason: `invalid module URL (${err.message})` };
  }

  if (resolvedUrl.protocol !== 'file:') {
    return { ok: false, reason: `disallowed non-file URL protocol "${resolvedUrl.protocol}"` };
  }

  // Strip query and fragment components so specifiers like ./config.js?fresh=1 resolve cleanly.
  resolvedUrl.search = '';
  resolvedUrl.hash = '';

  if (/%2f|%5c/i.test(resolvedUrl.pathname)) {
    return { ok: false, reason: 'disallowed encoded path separator (%2F or %5C) in module URL' };
  }

  let resolvedPath;
  try {
    resolvedPath = fileURLToPath(resolvedUrl);
  } catch (err) {
    return { ok: false, reason: `invalid file URL path (${err.message})` };
  }

  return { ok: true, path: resolvedPath };
}

function checkRelativeImports(files) {
  const errors = [];
  let checkedCount = 0;
  let realRepoRoot;
  try {
    realRepoRoot = fs.realpathSync.native(REPO_ROOT);
  } catch {
    realRepoRoot = REPO_ROOT;
  }

  for (const file of files) {
    const src = fs.readFileSync(file, 'utf8');
    const specs = extractModuleSpecifiers(src);
    const relFile = toRepoRel(file);

    for (const { specifier, line } of specs) {
      if (!isRelativeSpecifier(specifier)) continue;
      checkedCount++;

      const resolvedRes = resolveRelativeSpecifier(file, specifier);
      if (!resolvedRes.ok) {
        errors.push(`${relFile}:${line}: relative specifier "${specifier}" failed resolution (${resolvedRes.reason})`);
        continue;
      }

      const resolved = resolvedRes.path;
      if (!isInsideDir(resolved, REPO_ROOT)) {
        errors.push(`${relFile}:${line}: relative specifier "${specifier}" resolves outside repository root`);
        continue;
      }

      if (!/\.(?:js|mjs)$/.test(resolved)) {
        errors.push(
          `${relFile}:${line}: relative specifier "${specifier}" must end with an explicit .js or .mjs extension`
        );
        continue;
      }

      const caseCheck = checkExactCasePath(resolved);
      if (!caseCheck.ok) {
        errors.push(`${relFile}:${line}: relative specifier "${specifier}" failed resolution (${caseCheck.reason})`);
        continue;
      }
      if (!caseCheck.stat.isFile()) {
        errors.push(`${relFile}:${line}: relative specifier "${specifier}" does not point to a file`);
        continue;
      }

      let realResolved;
      try {
        realResolved = fs.realpathSync.native(resolved);
      } catch (err) {
        errors.push(`${relFile}:${line}: relative specifier "${specifier}" failed realpath resolution (${err.message})`);
        continue;
      }
      if (!isInsideDir(realResolved, realRepoRoot)) {
        errors.push(`${relFile}:${line}: relative specifier "${specifier}" resolves outside repository root`);
      }
    }
  }

  return { ok: errors.length === 0, count: checkedCount, errors };
}

function checkPackageJson() {
  const errors = [];
  const pkgPath = path.join(REPO_ROOT, 'package.json');
  let pkg;
  try {
    pkg = JSON.parse(fs.readFileSync(pkgPath, 'utf8'));
  } catch (err) {
    return { ok: false, errors: [`package.json: invalid JSON (${err.message})`] };
  }

  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) {
    return { ok: false, errors: ['package.json: root must be a JSON object'] };
  }

  if (pkg.type !== 'module') {
    errors.push(`package.json: expected "type": "module", got ${JSON.stringify(pkg.type)}`);
  }

  for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    if (pkg[depField] !== undefined) {
      const isEmptyObj =
        pkg[depField] !== null &&
        typeof pkg[depField] === 'object' &&
        !Array.isArray(pkg[depField]) &&
        Object.keys(pkg[depField]).length === 0;
      if (!isEmptyObj) {
        errors.push(`package.json: must have zero runtime dependencies ("${depField}" must be absent or empty)`);
      }
    }
  }

  for (const bundleField of ['bundleDependencies', 'bundledDependencies']) {
    if (pkg[bundleField] !== undefined) {
      const isEmptyBundle =
        pkg[bundleField] === false ||
        (Array.isArray(pkg[bundleField]) && pkg[bundleField].length === 0);
      if (!isEmptyBundle) {
        errors.push(`package.json: must not bundle dependencies ("${bundleField}" must be absent, false, or empty)`);
      }
    }
  }

  if (!pkg.bin || typeof pkg.bin !== 'object' || Array.isArray(pkg.bin) || Object.keys(pkg.bin).length === 0) {
    errors.push('package.json: "bin" must be a non-empty object');
  } else {
    for (const [binName, target] of Object.entries(pkg.bin)) {
      if (typeof target !== 'string' || !target.trim()) {
        errors.push(`package.json: bin["${binName}"] must be a non-empty string`);
        continue;
      }
      const absTarget = path.resolve(REPO_ROOT, target);
      const caseCheck = checkExactCasePath(absTarget);
      if (!caseCheck.ok || !caseCheck.stat.isFile()) {
        errors.push(`package.json: bin["${binName}"] target "${target}" does not exist (${caseCheck.reason || 'not a file'})`);
      }
    }
  }

  if (typeof pkg.main === 'string' && pkg.main.trim()) {
    const absMain = path.resolve(REPO_ROOT, pkg.main);
    const caseCheck = checkExactCasePath(absMain);
    if (!caseCheck.ok || !caseCheck.stat.isFile()) {
      errors.push(`package.json: "main" target "${pkg.main}" does not exist (${caseCheck.reason || 'not a file'})`);
    }
  }

  if (!Array.isArray(pkg.files) || pkg.files.length === 0) {
    errors.push('package.json: "files" must be a non-empty array');
  } else {
    for (const expected of EXPECTED_PKG_FILES) {
      if (!pkg.files.includes(expected)) {
        errors.push(`package.json: "files" is missing expected entry "${expected}"`);
      }
    }
    for (const entry of pkg.files) {
      if (typeof entry !== 'string' || !entry.trim()) {
        errors.push(`package.json: invalid "files" entry ${JSON.stringify(entry)}`);
        continue;
      }
      const absEntry = path.resolve(REPO_ROOT, entry);
      const caseCheck = checkExactCasePath(absEntry);
      if (!caseCheck.ok) {
        errors.push(`package.json: "files" entry "${entry}" does not exist (${caseCheck.reason})`);
      }
    }
  }

  return { ok: errors.length === 0, errors };
}

function checkRegistryCatalog() {
  const errors = [];
  const regPath = path.join(REPO_ROOT, 'catalog', 'registry.json');
  let fd = null;
  let rawBuf;
  try {
    fd = fs.openSync(regPath, 'r');
    const stat = fs.fstatSync(fd);
    if (!stat.isFile()) {
      return {
        ok: false,
        count: 0,
        errors: ['catalog/registry.json: path is not a regular file'],
      };
    }
    if (stat.size > MAX_REGISTRY_BYTES) {
      return {
        ok: false,
        count: 0,
        errors: [
          `catalog/registry.json: size ${stat.size} bytes exceeds remote registry limit of ${MAX_REGISTRY_BYTES} bytes (512 KiB)`,
        ],
      };
    }
    const chunks = [];
    let totalBytes = 0;
    const chunkSize = 16 * 1024;
    while (true) {
      const remaining = MAX_REGISTRY_BYTES + 1 - totalBytes;
      const buf = Buffer.allocUnsafe(Math.min(chunkSize, remaining));
      const bytesRead = fs.readSync(fd, buf, 0, buf.length, null);
      if (bytesRead === 0) break;
      chunks.push(bytesRead === buf.length ? buf : buf.subarray(0, bytesRead));
      totalBytes += bytesRead;
      if (totalBytes > MAX_REGISTRY_BYTES) {
        return {
          ok: false,
          count: 0,
          errors: [
            `catalog/registry.json: size exceeds remote registry limit of ${MAX_REGISTRY_BYTES} bytes (512 KiB)`,
          ],
        };
      }
    }
    rawBuf = Buffer.concat(chunks, totalBytes);
  } catch (err) {
    return { ok: false, count: 0, errors: [`catalog/registry.json: failed to read file (${err.message})`] };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close error
      }
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(rawBuf.toString('utf8'));
  } catch (err) {
    return { ok: false, count: 0, errors: [`catalog/registry.json: invalid JSON (${err.message})`] };
  }

  const validated = validateRegistryPayload(parsed);
  if (!validated) {
    return { ok: false, count: 0, errors: ['catalog/registry.json: validateRegistryPayload() rejected payload'] };
  }

  let totalEntries = 0;
  for (const cat of REGISTRY_CATEGORIES) {
    if (parsed[cat] !== undefined && !Array.isArray(parsed[cat])) {
      errors.push(`catalog/registry.json: "${cat}" must be an array`);
      continue;
    }
    const rawList = Array.isArray(parsed[cat]) ? parsed[cat] : [];
    const valList = validated[cat] || [];
    totalEntries += valList.length;

    if (rawList.length !== valList.length) {
      errors.push(
        `catalog/registry.json: "${cat}" had ${rawList.length} raw entries but only ${valList.length} passed validateRegistryPayload()`
      );
      continue;
    }

    const seenIds = new Set();
    for (let idx = 0; idx < rawList.length; idx++) {
      const rawItem = rawList[idx];
      const valItem = valList[idx];
      if (seenIds.has(valItem.id)) {
        errors.push(`catalog/registry.json: duplicate id "${valItem.id}" in "${cat}"`);
      }
      seenIds.add(valItem.id);
      if (rawItem.install && !valItem.install) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "install" action`);
      }
      if (rawItem.installWin && !valItem.installWin) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "installWin" action`);
      }
      if (rawItem.worksWith !== undefined) {
        if (!valItem.worksWith) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "worksWith" field`);
        } else if (Array.isArray(rawItem.worksWith) && rawItem.worksWith.length !== valItem.worksWith.length) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has duplicate tokens in "worksWith"`);
        }
      } else if (WORKS_WITH_REQUIRED_CATEGORIES.has(cat)) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" is missing required "worksWith" metadata`);
      }
      if (cat === 'skills') {
        if (rawItem.skillCategory === undefined) {
          errors.push(`catalog/registry.json: "skills" entry "${valItem.id}" is missing required "skillCategory" metadata`);
        } else if (!valItem.skillCategory || !VALID_SKILL_CATEGORIES.has(valItem.skillCategory)) {
          errors.push(
            `catalog/registry.json: "skills" entry "${valItem.id}" has an invalid "skillCategory" (${JSON.stringify(rawItem.skillCategory)})`
          );
        }
        if (rawItem.skillRepo !== undefined && !valItem.skillRepo) {
          errors.push(`catalog/registry.json: "skills" entry "${valItem.id}" has an invalid "skillRepo"`);
        }
      }
    }
  }

  if (totalEntries === 0) {
    errors.push('catalog/registry.json: contains zero validated entries');
  }

  return { ok: errors.length === 0, count: totalEntries, errors };
}

function checkGitleaks() {
  const gitleaksTool = resolveExternalTool('gitleaks', REPO_ROOT);
  if (!gitleaksTool.found) {
    return { ok: true, skipped: true, version: null, scannedDirs: 0, scannedStaged: false, errors: [] };
  }

  const gitleaksPath = gitleaksTool.path;
  const safeCwd = os.tmpdir();
  const safeEnv = buildExternalEnv(REPO_ROOT);

  const ver = spawnSync(gitleaksPath, ['--version'], {
    cwd: safeCwd,
    env: safeEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });

  if (ver.error?.code === 'ENOENT') {
    return { ok: true, skipped: true, version: null, scannedDirs: 0, scannedStaged: false, errors: [] };
  }

  if (ver.error || ver.signal || ver.status !== 0) {
    return {
      ok: false,
      skipped: false,
      version: 'version probe failed',
      scannedDirs: 0,
      scannedStaged: false,
      errors: [`gitleaks --version (${gitleaksPath}): ${formatSpawnFailure(ver)}`],
    };
  }

  const version = (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0] || 'installed';
  const cfgPath = path.join(REPO_ROOT, '.gitleaks.toml');
  const commonFlags = ['--redact', '--no-banner', '--ignore-gitleaks-allow'];
  let cfgStat = null;
  try {
    cfgStat = fs.statSync(cfgPath);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      return {
        ok: false,
        skipped: false,
        version,
        scannedDirs: 0,
        scannedStaged: false,
        errors: [`gitleaks config (.gitleaks.toml): failed to stat file (${err.message})`],
      };
    }
  }
  if (cfgStat) {
    if (!cfgStat.isFile()) {
      return {
        ok: false,
        skipped: false,
        version,
        scannedDirs: 0,
        scannedStaged: false,
        errors: ['gitleaks config (.gitleaks.toml): path exists but is not a regular file'],
      };
    }
    commonFlags.push('--config', cfgPath);
  }

  const errors = [];
  let scannedDirs = 0;

  for (const dirName of GITLEAKS_DIRS) {
    const absDir = path.join(REPO_ROOT, dirName);
    let dirStat;
    try {
      dirStat = fs.statSync(absDir);
    } catch {
      continue;
    }
    if (!dirStat.isDirectory()) continue;
    scannedDirs++;
    const res = spawnSync(gitleaksPath, ['dir', ...commonFlags, absDir], {
      cwd: safeCwd,
      env: safeEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    if (res.error || res.signal || res.status !== 0) {
      errors.push(`gitleaks dir ${dirName}: ${formatSpawnFailure(res)}`);
    }
  }

  let scannedStaged = false;
  const gitTool = resolveExternalTool('git', REPO_ROOT);
  if (!gitTool.found) {
    errors.push('git diff --cached --name-only: external git executable not found on PATH');
  } else {
    const stagedCheck = spawnSync(gitTool.path, ['-C', REPO_ROOT, 'diff', '--cached', '--name-only'], {
      cwd: safeCwd,
      env: safeEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
    if (stagedCheck.error || stagedCheck.signal || stagedCheck.status !== 0) {
      errors.push(`git diff --cached --name-only: ${formatSpawnFailure(stagedCheck)}`);
    } else if ((stagedCheck.stdout || '').trim().length > 0) {
      scannedStaged = true;
      const res = spawnSync(gitleaksPath, ['protect', '--staged', ...commonFlags, '--source', REPO_ROOT], {
        cwd: safeCwd,
        env: safeEnv,
        encoding: 'utf8',
        shell: false,
        windowsHide: true,
      });
      if (res.error || res.signal || res.status !== 0) {
        errors.push(`gitleaks protect --staged: ${formatSpawnFailure(res)}`);
      }
    }
  }

  return { ok: errors.length === 0, skipped: false, version, scannedDirs, scannedStaged, errors };
}

function main() {
  const files = collectJsFiles(SOURCE_DIRS);
  const syntaxRes = checkSyntax(files);
  const importRes = checkRelativeImports(files);
  const pkgRes = checkPackageJson();
  const regRes = checkRegistryCatalog();
  const gitleaksRes = checkGitleaks();

  const allErrors = [
    ...syntaxRes.errors,
    ...importRes.errors,
    ...pkgRes.errors,
    ...regRes.errors,
    ...gitleaksRes.errors,
  ];

  console.log(`[lint] syntax:   ${syntaxRes.ok ? 'OK' : 'FAIL'} (${syntaxRes.count} JS/MJS files)`);
  console.log(`[lint] imports:  ${importRes.ok ? 'OK' : 'FAIL'} (${importRes.count} relative ESM specifiers)`);
  console.log(`[lint] package:  ${pkgRes.ok ? 'OK' : 'FAIL'} (package.json)`);
  console.log(`[lint] registry: ${regRes.ok ? 'OK' : 'FAIL'} (${regRes.count} validated catalog entries)`);
  if (gitleaksRes.skipped) {
    console.log('[lint] gitleaks: SKIPPED (gitleaks not found on PATH)');
  } else {
    const scope = gitleaksRes.scannedStaged
      ? `${gitleaksRes.scannedDirs} source dirs + staged diff`
      : `${gitleaksRes.scannedDirs} source dirs`;
    console.log(`[lint] gitleaks: ${gitleaksRes.ok ? 'OK' : 'FAIL'} (${gitleaksRes.version}; ${scope})`);
  }

  if (allErrors.length > 0) {
    console.error(`\n[lint] Failed with ${allErrors.length} error(s):`);
    for (const err of allErrors) {
      console.error(`  - ${err}`);
    }
    process.exit(1);
  }

  console.log('[lint] All checks passed.');
}

main();
