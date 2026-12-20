#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import {
  VALID_DISCOVER_TIERS,
  VALID_PLATFORMS,
  VALID_SKILL_CATEGORIES,
  VALID_SUB_CATEGORIES,
  validateRegistryPayload,
} from '../src/registry.js';
import { validateMcpCatalogConfig } from '../src/mcp-catalog-config.js';
import {
  BUILTIN_FEED_IDS,
  MAX_FEED_BYTES,
  scanTextForSecretsOrInjection,
  validateFeedPayload,
} from '../src/feed-schema.js';
import { readRegularFileNoFollowSafe } from '../src/fs-safe.js';
import {
  buildExternalEnv,
  extractWindowsNpmNodeShimScript,
  isInsideDir,
  resolveExternalNodeTool,
  resolveExternalTool,
  unwrapWindowsNpmCmdShim as unwrapWindowsNpmCmdShimWithRoot,
} from './external-tool.mjs';
import { checkTuiStyle } from './lib/tui-style.mjs';
import { tokenizeJs } from './lib/js-tokenize.mjs';
import { CODEQL_PATTERN_RULES, checkCodeqlPatterns } from './lib/codeql-patterns.mjs';
import { checkWorkflowLint, formatWorkflowToolStatus } from './lib/workflow-lint.mjs';
import { checkEmptyCatches } from './lib/empty-catch.mjs';
import { checkSizeRatchet } from './lib/size-ratchet.mjs';

export { buildExternalEnv, extractWindowsNpmNodeShimScript, resolveExternalNodeTool };

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

const SOURCE_DIRS = ['bin', 'src', 'scripts', 'test'];
const GITLEAKS_DIRS = ['bin', 'src', 'scripts', 'test', 'catalog', 'skills', 'feeds', '.github', '.githooks'];
const EXPECTED_PKG_FILES = ['bin', 'src', 'catalog', 'skills/hm/SKILL.md', 'README.md', 'LICENSE', 'CHANGELOG.md'];
const REGISTRY_CATEGORIES = ['apps', 'utilities', 'mcps', 'skills', 'lsps', 'harnesses'];
const WORKS_WITH_REQUIRED_CATEGORIES = new Set(['utilities', 'mcps', 'skills', 'lsps']);
const MAX_REGISTRY_BYTES = 512 * 1024;
const OXLINT_INSTALL_HINT = "install with 'npm i -g oxlint' or 'brew install oxlint'";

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

export function unwrapWindowsNpmCmdShim(batchPath, repoRoot = REPO_ROOT, options = {}) {
  return unwrapWindowsNpmCmdShimWithRoot(batchPath, repoRoot, options);
}

export function resolveOxlintCommand(repoRoot = REPO_ROOT, options = {}) {
  return resolveExternalNodeTool('oxlint', repoRoot, options);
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

export function extractModuleSpecifiers(src) {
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
          // In `import from from './file.js'`, the first "from" is a binding.
          const specTok = tokens[j + 1];
          if (specTok && specTok.type === 'string') {
            specifiers.push({ specifier: specTok.value, line: specTok.line });
            break;
          }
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
      if (rawItem.installMac && !valItem.installMac) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "installMac" action`);
      }
      if (rawItem.installUnix && !valItem.installUnix) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "installUnix" action`);
      }
      if (rawItem.installLinux && !valItem.installLinux) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "installLinux" action`);
      }
      if (rawItem.linuxPackages && !valItem.linuxPackages) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "linuxPackages" map`);
      }
      if (rawItem.platforms === undefined) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" is missing required "platforms" metadata`);
      } else if (!valItem.platforms) {
        errors.push(
          `catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "platforms" field (allowed: ${VALID_PLATFORMS.join(', ')})`
        );
      } else if (
        !Array.isArray(rawItem.platforms) ||
        rawItem.platforms.length !== valItem.platforms.length ||
        rawItem.platforms.some((p, i) => p !== valItem.platforms[i])
      ) {
        errors.push(
          `catalog/registry.json: "${cat}" entry "${valItem.id}" must use canonical deduplicated lowercase tokens in "platforms"`
        );
      } else {
        if (cat === 'apps' && valItem.platforms.includes('wsl')) {
          errors.push(`catalog/registry.json: "apps" entry "${valItem.id}" must not include "wsl"`);
        }
        if (rawItem.docsUrl !== undefined && !valItem.docsUrl) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "docsUrl"`);
        }
        if (rawItem.serverInstall !== undefined) {
          const rawSrv = rawItem.serverInstall;
          const valSrv = valItem.serverInstall;
          if (!rawSrv || typeof rawSrv !== 'object' || Array.isArray(rawSrv) || !valSrv) {
            errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "serverInstall"`);
          } else {
            for (const key of Object.keys(rawSrv)) {
              if (key === 'win32') {
                const rawWin = rawSrv.win32;
                const valWin = valSrv.win32;
                if (!rawWin || typeof rawWin !== 'object' || Array.isArray(rawWin) || !valWin) {
                  errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "serverInstall.win32"`);
                } else {
                  for (const wk of Object.keys(rawWin)) {
                    if (wk === 'channels') {
                      if (!Array.isArray(rawWin.channels) || !Array.isArray(valWin.channels) || rawWin.channels.length !== valWin.channels.length) {
                        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has invalid "serverInstall.win32.channels"`);
                      }
                    } else if (valWin[wk] === undefined) {
                      errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "serverInstall.win32.${wk}"`);
                    }
                  }
                }
              } else if (valSrv[key] === undefined) {
                errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "serverInstall.${key}"`);
              }
            }
          }
        }
        if (valItem.installWin && !valItem.platforms.includes('win32')) {
          errors.push(
            `catalog/registry.json: "${cat}" entry "${valItem.id}" declares "installWin" but omits "win32" from "platforms"`
          );
        }
        if (valItem.installMac && !valItem.platforms.includes('darwin')) {
          errors.push(
            `catalog/registry.json: "${cat}" entry "${valItem.id}" declares "installMac" but omits "darwin" from "platforms"`
          );
        }
        if (valItem.installLinux && !valItem.platforms.includes('linux') && !valItem.platforms.includes('wsl')) {
          errors.push(
            `catalog/registry.json: "${cat}" entry "${valItem.id}" declares "installLinux" but omits "linux"/"wsl" from "platforms"`
          );
        }
        if (
          valItem.installUnix &&
          !valItem.platforms.includes('darwin') &&
          !valItem.platforms.includes('linux') &&
          !valItem.platforms.includes('wsl')
        ) {
          errors.push(
            `catalog/registry.json: "${cat}" entry "${valItem.id}" declares "installUnix" but omits POSIX targets from "platforms"`
          );
        }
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
      if (rawItem.pairsWith !== undefined) {
        if (!valItem.pairsWith) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "pairsWith" field`);
        } else if (Array.isArray(rawItem.pairsWith) && rawItem.pairsWith.length !== valItem.pairsWith.length) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has duplicate tokens in "pairsWith"`);
        }
      }
      const allowedSubCats = VALID_SUB_CATEGORIES[cat];
      if (rawItem.subCategory === undefined) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" is missing required "subCategory" metadata`);
      } else if (!valItem.subCategory || rawItem.subCategory !== valItem.subCategory || !allowedSubCats?.has(valItem.subCategory)) {
        errors.push(
          `catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "subCategory" (${JSON.stringify(rawItem.subCategory)}) (allowed: ${[...(allowedSubCats || [])].join(', ')})`
        );
      }
      if (cat === 'skills') {
        if (rawItem.skillCategory === undefined) {
          errors.push(`catalog/registry.json: "skills" entry "${valItem.id}" is missing required "skillCategory" metadata`);
        } else if (!valItem.skillCategory || rawItem.skillCategory !== valItem.skillCategory || !VALID_SKILL_CATEGORIES.has(valItem.skillCategory)) {
          errors.push(
            `catalog/registry.json: "skills" entry "${valItem.id}" has an invalid "skillCategory" (${JSON.stringify(rawItem.skillCategory)})`
          );
        } else if (valItem.subCategory && valItem.skillCategory !== valItem.subCategory) {
          errors.push(
            `catalog/registry.json: "skills" entry "${valItem.id}" has mismatched "skillCategory" (${JSON.stringify(valItem.skillCategory)}) and "subCategory" (${JSON.stringify(valItem.subCategory)})`
          );
        }
        if (rawItem.skillRepo !== undefined && !valItem.skillRepo) {
          errors.push(`catalog/registry.json: "skills" entry "${valItem.id}" has an invalid "skillRepo"`);
        }
      }
      if (rawItem.hmCore !== undefined) {
        if (cat !== 'utilities' || typeof rawItem.hmCore !== 'boolean') {
          errors.push(
            `catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "hmCore" field (boolean allowed only on utilities)`
          );
        }
      }
      if (cat === 'mcps') {
        // #613: every catalog MCP needs a valid mcpConfig whose serverName is one of its mcpNames, so
        // `hm install <mcp-id>` can register it and Discover sees it as installed afterwards.
        const checked = validateMcpCatalogConfig(rawItem.mcpConfig);
        if (rawItem.mcpConfig === undefined) {
          errors.push(`catalog/registry.json: "mcps" entry "${valItem.id}" is missing required "mcpConfig" metadata`);
        } else if (!checked.ok) {
          errors.push(`catalog/registry.json: "mcps" entry "${valItem.id}" has an invalid "mcpConfig": ${checked.errors.join('; ')}`);
        } else if (!(valItem.mcpNames || []).includes(checked.value.serverName)) {
          errors.push(
            `catalog/registry.json: "mcps" entry "${valItem.id}" has mcpConfig.serverName ${JSON.stringify(checked.value.serverName)} that is not listed in "mcpNames"`
          );
        }
      } else if (rawItem.mcpConfig !== undefined) {
        errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has "mcpConfig", which is allowed only on mcps`);
      }
      if (cat === 'harnesses') {
        if (rawItem.tier !== undefined && rawItem.tier !== 1 && rawItem.tier !== 2) {
          errors.push(
            `catalog/registry.json: "harnesses" entry "${valItem.id}" has an invalid "tier" (${JSON.stringify(rawItem.tier)}); expected 1 or 2`
          );
        }
        if (rawItem.discoverTier !== undefined && (!valItem.discoverTier || rawItem.discoverTier !== valItem.discoverTier)) {
          errors.push(
            `catalog/registry.json: "harnesses" entry "${valItem.id}" has an invalid "discoverTier" (${JSON.stringify(rawItem.discoverTier)}); allowed: ${VALID_DISCOVER_TIERS.join(', ')}`
          );
        }
      } else if (rawItem.tier !== undefined) {
        if (!valItem.tier || rawItem.tier !== valItem.tier) {
          errors.push(
            `catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "tier" (${JSON.stringify(rawItem.tier)}); allowed: ${VALID_DISCOVER_TIERS.join(', ')}`
          );
        }
      }
      if (rawItem.pairsWith !== undefined) {
        if (!valItem.pairsWith) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "pairsWith" field`);
        } else if (
          !Array.isArray(rawItem.pairsWith) ||
          rawItem.pairsWith.length !== valItem.pairsWith.length ||
          rawItem.pairsWith.some((t, i) => t !== valItem.pairsWith[i])
        ) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" must use canonical deduplicated lowercase IDs in "pairsWith"`);
        }
      }
      if (rawItem.repoSignals !== undefined) {
        if (!valItem.repoSignals) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" has an invalid "repoSignals" field`);
        } else if (
          !Array.isArray(rawItem.repoSignals) ||
          rawItem.repoSignals.length !== valItem.repoSignals.length ||
          rawItem.repoSignals.some((s, i) => s !== valItem.repoSignals[i])
        ) {
          errors.push(`catalog/registry.json: "${cat}" entry "${valItem.id}" must use canonical deduplicated entries in "repoSignals"`);
        }
      }
    }
  }

  if (totalEntries === 0) {
    errors.push('catalog/registry.json: contains zero validated entries');
  }

  return { ok: errors.length === 0, count: totalEntries, errors };
}

function checkDiscoveryFeeds() {
  const errors = [];
  const feedsDir = path.join(REPO_ROOT, 'feeds');
  let validCount = 0;

  let entries;
  try {
    entries = fs.readdirSync(feedsDir, { withFileTypes: true });
  } catch (err) {
    return { ok: false, count: 0, errors: [`feeds/: cannot read directory (${err.message})`] };
  }

  const expectedFiles = new Set(BUILTIN_FEED_IDS.map((id) => `${id}.json`));
  for (const entry of entries) {
    if (!entry.name.endsWith('.json')) continue;
    if (!expectedFiles.has(entry.name)) {
      errors.push(`feeds/${entry.name}: unexpected feed snapshot file (not in BUILTIN_FEED_IDS)`);
    }
  }

  for (const feedId of BUILTIN_FEED_IDS) {
    const relPath = `feeds/${feedId}.json`;
    const absPath = path.join(feedsDir, `${feedId}.json`);
    const read = readRegularFileNoFollowSafe(absPath, { maxBytes: MAX_FEED_BYTES });
    if (read.status !== 'ok' || typeof read.raw !== 'string') {
      errors.push(`${relPath}: failed bounded no-follow read (${read.status})`);
      continue;
    }
    if (read.truncated) {
      errors.push(`${relPath}: exceeds ${MAX_FEED_BYTES} byte limit`);
      continue;
    }
    const scanHits = scanTextForSecretsOrInjection(read.raw);
    if (scanHits.length > 0) {
      errors.push(`${relPath}: failed secret/injection scan (${scanHits.join(', ')})`);
      continue;
    }
    let parsed;
    try {
      parsed = JSON.parse(read.raw);
    } catch (err) {
      errors.push(`${relPath}: invalid JSON (${err.message})`);
      continue;
    }
    const check = validateFeedPayload(parsed, { requireBuiltinFeedId: true, maxBytes: MAX_FEED_BYTES });
    if (!check.ok || !check.value) {
      for (const e of check.errors) errors.push(`${relPath}: ${e}`);
      continue;
    }
    if (check.value.feedId !== feedId) {
      errors.push(`${relPath}: feedId "${check.value.feedId}" does not match filename "${feedId}"`);
      continue;
    }
    validCount++;
  }

  return { ok: errors.length === 0, count: validCount, errors };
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

function formatOxlintFailure(res) {
  const combined = [res.stdout, res.stderr]
    .filter((chunk) => typeof chunk === 'string' && chunk.trim())
    .map((chunk) => chunk.trim())
    .join('\n');
  if (res.error) {
    const code = res.error.code ? `[${res.error.code}] ` : '';
    return combined ? `${code}${res.error.message}: ${combined}` : `${code}${res.error.message}`;
  }
  if (res.signal) {
    return combined ? `terminated by signal ${res.signal}: ${combined}` : `terminated by signal ${res.signal}`;
  }
  return combined || `exit ${res.status}`;
}

export function checkOxlint(options = {}) {
  const repoRoot = options.repoRoot ?? REPO_ROOT;
  const env = options.env ?? process.env;
  const requireOxlint = Boolean(options.requireOxlint);
  const skipOxlint = Boolean(options.skipOxlint);

  if (skipOxlint) {
    return {
      ok: true,
      skipped: true,
      skipReason: 'disabled',
      version: null,
      errors: [],
    };
  }

  const oxlintTool = resolveOxlintCommand(repoRoot, { env });
  if (!oxlintTool.found) {
    if (requireOxlint) {
      return {
        ok: false,
        skipped: false,
        skipReason: null,
        version: null,
        errors: [
          `oxlint not found on PATH (required by --require-oxlint / HM_REQUIRE_OXLINT=1; ${OXLINT_INSTALL_HINT})`,
        ],
      };
    }
    return {
      ok: true,
      skipped: true,
      skipReason: 'not-found',
      version: null,
      errors: [],
    };
  }

  const safeEnv = buildExternalEnv(repoRoot, env);
  const ver = spawnSync(oxlintTool.command, [...oxlintTool.prefixArgs, '--version'], {
    cwd: os.tmpdir(),
    env: safeEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });

  if (ver.error?.code === 'ENOENT') {
    if (requireOxlint) {
      return {
        ok: false,
        skipped: false,
        skipReason: null,
        version: null,
        errors: [
          `oxlint executable disappeared from PATH (${oxlintTool.displayPath}; ${OXLINT_INSTALL_HINT})`,
        ],
      };
    }
    return {
      ok: true,
      skipped: true,
      skipReason: 'not-found',
      version: null,
      errors: [],
    };
  }

  if (ver.error || ver.signal || ver.status !== 0) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version: 'version probe failed',
      errors: [`oxlint --version (${oxlintTool.displayPath}): ${formatSpawnFailure(ver)}`],
    };
  }

  const rawVersion = (ver.stdout || ver.stderr || '').trim().split(/\r?\n/)[0] || 'installed';
  const version = rawVersion.replace(/^Version:\s*/i, 'v');

  const cfgPath = path.join(repoRoot, '.oxlintrc.json');
  let cfgStat;
  try {
    cfgStat = fs.statSync(cfgPath);
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version,
      errors: [`oxlint config (.oxlintrc.json): failed to stat file (${err.message})`],
    };
  }
  if (!cfgStat.isFile()) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version,
      errors: ['oxlint config (.oxlintrc.json): path exists but is not a regular file'],
    };
  }

  const res = spawnSync(
    oxlintTool.command,
    [...oxlintTool.prefixArgs, '-c', '.oxlintrc.json', '--deny-warnings', ...SOURCE_DIRS],
    {
      cwd: repoRoot,
      env: safeEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    }
  );

  if (res.error || res.signal || res.status !== 0) {
    return {
      ok: false,
      skipped: false,
      skipReason: null,
      version,
      errors: [`oxlint: ${formatOxlintFailure(res)}`],
    };
  }

  return {
    ok: true,
    skipped: false,
    skipReason: null,
    version,
    errors: [],
  };
}

export function formatLintHelp() {
  return [
    'Usage:',
    '  node scripts/lint.mjs [options]',
    '',
    'Options:',
    '  -h, --help                Show this help message',
    '  --require-oxlint          Fail if oxlint is not installed on PATH',
    '  --skip-oxlint             Skip Oxlint static analysis',
    '  --require-workflow-lint   Fail if actionlint or zizmor is not installed on PATH',
    '  --skip-workflow-lint      Skip actionlint and zizmor --offline on .github/workflows/',
    '',
    'Environment:',
    '  HM_REQUIRE_OXLINT=1           Equivalent to --require-oxlint',
    '  SKIP_OXLINT=1                 Equivalent to --skip-oxlint',
    '  HM_REQUIRE_WORKFLOW_LINT=1    Equivalent to --require-workflow-lint',
    '  SKIP_WORKFLOW_LINT=1          Equivalent to --skip-workflow-lint',
    '',
    'Flags override environment variables. A require/skip pair for the same tool is an error.',
    '',
    'Static checks always run: syntax, relative imports, package.json, catalog registry, and',
    'CodeQL patterns (file-system-race, incomplete-escaping, unanchored-alternation,',
    'nested-quantifier) over bin/, src/, scripts/, test/. Suppress a deliberate hit with a',
    'comment on the same line or the line above: // hm-lint-ignore[<rule-id>] <reason>',
    '',
    'Examples:',
    '  npm run lint',
    '  HM_REQUIRE_OXLINT=1 npm run lint',
    '  node scripts/lint.mjs --require-oxlint --require-workflow-lint',
  ].join('\n');
}

const LINT_TOGGLES = [
  { key: 'Oxlint', flag: 'oxlint', requireEnv: 'HM_REQUIRE_OXLINT', skipEnv: 'SKIP_OXLINT' },
  { key: 'WorkflowLint', flag: 'workflow-lint', requireEnv: 'HM_REQUIRE_WORKFLOW_LINT', skipEnv: 'SKIP_WORKFLOW_LINT' },
];

/**
 * @param {string[]} [argv]
 * @param {Record<string, string | undefined>} [env]
 * @returns {{ help: boolean, requireOxlint: boolean, skipOxlint: boolean, requireWorkflowLint: boolean, skipWorkflowLint: boolean, error: string | null }}
 */
export function parseLintArgs(argv = process.argv.slice(2), env = process.env) {
  const empty = { help: false, requireOxlint: false, skipOxlint: false, requireWorkflowLint: false, skipWorkflowLint: false };
  const usage = ' Run "node scripts/lint.mjs --help" for usage.';
  let help = false;
  let stopFlags = false;
  const flags = new Set();
  const known = new Set(LINT_TOGGLES.flatMap((t) => [`--require-${t.flag}`, `--skip-${t.flag}`]));

  for (const arg of argv) {
    if (!stopFlags && arg === '--') {
      stopFlags = true;
      continue;
    }
    if (!stopFlags && (arg === '-h' || arg === '--help')) {
      help = true;
      continue;
    }
    if (!stopFlags && known.has(arg)) {
      flags.add(arg);
      continue;
    }
    return { ...empty, error: `Unknown argument "${arg}".${usage}` };
  }

  if (help) return { ...empty, help: true, error: null };

  const result = { ...empty, error: null };
  for (const t of LINT_TOGGLES) {
    const requireFlag = flags.has(`--require-${t.flag}`);
    const skipFlag = flags.has(`--skip-${t.flag}`);
    if (requireFlag && skipFlag) {
      return {
        ...empty,
        error: `Conflicting flags: --require-${t.flag} and --skip-${t.flag} cannot be used together.${usage}`,
      };
    }
    const envRequire = env?.[t.requireEnv] === '1';
    const envSkip = env?.[t.skipEnv] === '1';
    if (!requireFlag && !skipFlag && envRequire && envSkip) {
      return {
        ...empty,
        error: `Conflicting environment variables: ${t.requireEnv}=1 and ${t.skipEnv}=1 cannot both be set.`,
      };
    }
    result[`require${t.key}`] = requireFlag ? true : skipFlag ? false : envRequire;
    result[`skip${t.key}`] = skipFlag ? true : requireFlag ? false : envSkip;
  }
  return result;
}

function main() {
  const cli = parseLintArgs(process.argv.slice(2), process.env);
  if (cli.error) {
    console.error(`[lint] Error: ${cli.error}`);
    process.exit(2);
  }
  if (cli.help) {
    console.log(formatLintHelp());
    process.exit(0);
  }

  const files = collectJsFiles(SOURCE_DIRS);
  const syntaxRes = checkSyntax(files);
  const importRes = checkRelativeImports(files);
  const tuiErrors = files.filter((file) => toRepoRel(file).startsWith('src/tui/'))
    .flatMap((file) => checkTuiStyle(toRepoRel(file), fs.readFileSync(file, 'utf8')));
  const catchRes = checkEmptyCatches({ repoRoot: REPO_ROOT, files });
  const oxlintRes = checkOxlint({
    requireOxlint: cli.requireOxlint,
    skipOxlint: cli.skipOxlint,
  });
  const pkgRes = checkPackageJson();
  const regRes = checkRegistryCatalog();
  const feedsRes = checkDiscoveryFeeds();
  const gitleaksRes = checkGitleaks();
  const codeqlRes = checkCodeqlPatterns(files, REPO_ROOT);
  const workflowRes = checkWorkflowLint({
    repoRoot: REPO_ROOT,
    requireWorkflowLint: cli.requireWorkflowLint,
    skipWorkflowLint: cli.skipWorkflowLint,
  });
  const sizeRes = checkSizeRatchet({ root: REPO_ROOT });

  const allErrors = [
    ...syntaxRes.errors,
    ...importRes.errors,
    ...tuiErrors,
    ...catchRes.errors,
    ...oxlintRes.errors,
    ...pkgRes.errors,
    ...regRes.errors,
    ...feedsRes.errors,
    ...gitleaksRes.errors,
    ...codeqlRes.errors,
    ...workflowRes.errors,
    ...sizeRes.errors,
  ];

  console.log(`[lint] syntax:   ${syntaxRes.ok ? 'OK' : 'FAIL'} (${syntaxRes.count} JS/MJS files)`);
  console.log(`[lint] imports:  ${importRes.ok ? 'OK' : 'FAIL'} (${importRes.count} relative ESM specifiers)`);
  console.log(
    `[lint] catches:  ${catchRes.ok ? 'OK' : 'FAIL'} (${catchRes.count} bin/src files; ${catchRes.unexplained} baselined unexplained empty catch blocks)`
  );
  if (oxlintRes.skipped) {
    if (oxlintRes.skipReason === 'disabled') {
      console.log('[lint] oxlint:   SKIP (disabled via --skip-oxlint / SKIP_OXLINT=1)');
    } else {
      console.log(`[lint] oxlint:   SKIP (oxlint not found on PATH; ${OXLINT_INSTALL_HINT})`);
    }
  } else {
    const detail = oxlintRes.version
      ? `${oxlintRes.version}; ${SOURCE_DIRS.join(', ')}`
      : SOURCE_DIRS.join(', ');
    console.log(`[lint] oxlint:   ${oxlintRes.ok ? 'OK' : 'FAIL'} (${detail})`);
  }
  console.log(`[lint] package:  ${pkgRes.ok ? 'OK' : 'FAIL'} (package.json)`);
  console.log(`[lint] registry: ${regRes.ok ? 'OK' : 'FAIL'} (${regRes.count} validated catalog entries)`);
  console.log(`[lint] feeds:    ${feedsRes.ok ? 'OK' : 'FAIL'} (${feedsRes.count} validated discovery feed snapshots)`);
  console.log(`[lint] size:     ${sizeRes.ok ? 'OK' : 'FAIL'} (${sizeRes.count} files in bin/ + src/; ${sizeRes.tracked ?? 0} baselined)`);
  for (const w of sizeRes.warnings) console.warn(`[lint] warning: ${w}`);
  if (gitleaksRes.skipped) {
    console.log('[lint] gitleaks: SKIPPED (gitleaks not found on PATH)');
  } else {
    const scope = gitleaksRes.scannedStaged
      ? `${gitleaksRes.scannedDirs} source dirs + staged diff`
      : `${gitleaksRes.scannedDirs} source dirs`;
    console.log(`[lint] gitleaks: ${gitleaksRes.ok ? 'OK' : 'FAIL'} (${gitleaksRes.version}; ${scope})`);
  }
  console.log(
    `[lint] codeql:   ${codeqlRes.ok ? 'OK' : 'FAIL'} (${codeqlRes.count} files; ${CODEQL_PATTERN_RULES.join(', ')})`
  );
  for (const tool of workflowRes.tools) {
    console.log(formatWorkflowToolStatus(tool));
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

function isDirectExecution() {
  if (!process.argv[1]) return false;
  try {
    return fs.realpathSync.native(process.argv[1]) === fs.realpathSync.native(__filename);
  } catch {
    return path.resolve(process.argv[1]) === path.resolve(__filename);
  }
}

if (isDirectExecution()) {
  main();
}
