// Doctor: bounded, symlink-safe readers and collectors for instruction, rule, and skill files.

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { isWslWindowsHomeBoundary } from '../wsl-workspace.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../fs-safe.js';
import { isProtectedAuthFile, advanceTomlMultilineState, parseTomlStringArray, resolveLocalPathSafe } from '../ecosystem/shared.js';
import {
  CLAUDE_MD_MAX_BYTES,
  DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES,
  MAX_CONFIG_VALIDATION_BYTES,
} from './constants.js';
import { isRemoteOrWslUncPathLocal, verifyNoSymlinkSegments, readConfigTextNoFollowSafe } from './helpers.js';
import { isWithinAnyRoot } from './instruction-imports.js';
import { stripTomlLineComment, splitTomlAssignment, parseTomlKeySegments, findUnquotedChar } from './toml.js';

const COLLAPSED_MD_MIN_BYTES = 300;
const MAX_INSTRUCTION_READ_BYTES = 512 * 1024; // 512 KiB bounded text inspection cap
const MAX_ANCESTOR_WALK_DEPTH = 16;
const MAX_SUBDIR_WALK_DEPTH = 4;
const MAX_SUBDIR_WALK_ENTRIES = 500;
const MAX_RULES_WALK_DEPTH = 4;
export const MAX_RULES_WALK_ENTRIES = 300;

// ═════════════════════════════════════════════════════════════════════════════
// Instruction Precedence, Length/Truncation Caps, @import & File Integrity (#152)
// ═════════════════════════════════════════════════════════════════════════════

const SUBDIR_SKIP_NAMES = new Set([
  '.git',
  'node_modules',
  'dist',
  'build',
  '.next',
  '.nuxt',
  'target',
  'vendor',
  '.venv',
  'venv',
  '__pycache__',
  '.cache',
  '.turbo',
  'coverage',
]);
const CLAUDE_AGENTS_SETTING_KEYS = new Set([
  'instructionsmode',
  'instructionmode',
  'claudemdmode',
  'projectinstructions',
  'respectagentsmd',
  'readagentsmd',
  'includeagentsmd',
  'additionalinstructionfiles',
  'instructionfiles',
  'claude-md-and-agents-md',
]);

export function countTextLines(text) {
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
 * Single-FD O_NOFOLLOW bounded instruction file reader.
 * Checks `fstatSync(fd).size` BEFORE reading so files exceeding `hardMaxBytes` (e.g. 4 MiB)
 * are never read into RAM. Detects NUL (0x00) bytes on raw buffers prior to UTF-8 decoding.
 */
export function readInstructionFileNoFollowSafe(
  filePath,
  {
    readMaxBytes = MAX_INSTRUCTION_READ_BYTES,
    hardMaxBytes = CLAUDE_MD_MAX_BYTES,
    countExactLines = false,
    computeHash = false,
    allowedRoots = null,
  } = {}
) {
  const emptySkip = {
    status: 'skip',
    text: '',
    sizeBytes: 0,
    readBytes: 0,
    lineCount: 0,
    lineCountCapped: false,
    hasNul: false,
    truncatedRead: false,
    contentHash: null,
  };
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return emptySkip;
  }
  if (isRemoteOrWslUncPathLocal(filePath) || isProtectedAuthFile(filePath)) {
    return emptySkip;
  }
  const parentRes = resolveLocalPathSafe(path.dirname(filePath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory) {
    return emptySkip;
  }
  const parentPreStat = lstatSafe(parentRes.path);
  if (!parentPreStat || parentPreStat.isSymbolicLink() || !parentPreStat.isDirectory()) {
    return emptySkip;
  }
  if (!verifyNoSymlinkSegments(parentRes.path)) {
    return emptySkip;
  }
  const leafName = path.basename(filePath);
  const leafPath = path.join(parentRes.path, leafName);
  if (isProtectedAuthFile(leafPath) || isRemoteOrWslUncPathLocal(leafPath)) {
    return emptySkip;
  }
  if (Array.isArray(allowedRoots) && allowedRoots.length > 0) {
    if (!isWithinAnyRoot(parentRes.path, allowedRoots) || !isWithinAnyRoot(leafPath, allowedRoots)) {
      return emptySkip;
    }
  }
  const leafPreStat = lstatSafe(leafPath);
  if (!leafPreStat || leafPreStat.isSymbolicLink() || !leafPreStat.isFile()) {
    return emptySkip;
  }
  if (IS_WIN && /~[0-9]/.test(leafName)) {
    try {
      const nativePath = fs.realpathSync.native(leafPath);
      if (!nativePath || isProtectedAuthFile(nativePath) || isRemoteOrWslUncPathLocal(nativePath)) {
        return emptySkip;
      }
      if (Array.isArray(allowedRoots) && allowedRoots.length > 0 && !isWithinAnyRoot(nativePath, allowedRoots)) {
        return emptySkip;
      }
    } catch {
      return emptySkip;
    }
  }

  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(leafPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return emptySkip;
    }
    if (leafPreStat.ino && st.ino && (leafPreStat.ino !== st.ino || leafPreStat.dev !== st.dev)) {
      return emptySkip;
    }
    const parentPostStat = lstatSafe(parentRes.path);
    if (!parentPostStat || parentPostStat.isSymbolicLink() || !parentPostStat.isDirectory()) {
      return emptySkip;
    }
    if (
      parentPreStat.ino &&
      parentPostStat.ino &&
      (parentPreStat.ino !== parentPostStat.ino || parentPreStat.dev !== parentPostStat.dev)
    ) {
      return emptySkip;
    }
    if (!verifyNoSymlinkSegments(parentRes.path)) {
      return emptySkip;
    }
    const leafPostStat = lstatSafe(leafPath);
    if (!leafPostStat || leafPostStat.isSymbolicLink() || !leafPostStat.isFile()) {
      return emptySkip;
    }
    if (leafPostStat.ino && st.ino && (leafPostStat.ino !== st.ino || leafPostStat.dev !== st.dev)) {
      return emptySkip;
    }

    const fileSize = Number(st.size);
    if (typeof hardMaxBytes === 'number' && Number.isFinite(hardMaxBytes) && fileSize > hardMaxBytes) {
      return {
        status: 'exceeds-hard-limit',
        text: '',
        sizeBytes: fileSize,
        readBytes: 0,
        lineCount: 0,
        lineCountCapped: true,
        hasNul: false,
        truncatedRead: true,
        contentHash: null,
      };
    }

    const cap =
      typeof readMaxBytes === 'number' && Number.isFinite(readMaxBytes) && readMaxBytes >= 0
        ? Math.floor(readMaxBytes)
        : MAX_INSTRUCTION_READ_BYTES;
    const chunks = [];
    let offset = 0;
    let hasNul = false;
    let newlineCount = 0;
    let lastByte = -1;
    let totalStreamed = 0;
    const hasher = computeHash ? crypto.createHash('sha256') : null;
    const chunkSize = Math.min(Math.max(Math.min(fileSize, cap) + 1, 4096), 65536);
    while (offset < cap) {
      const toRead = Math.min(chunkSize, cap - offset);
      if (toRead <= 0) break;
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (n <= 0) break;
      const slice = n === toRead ? buf : buf.subarray(0, n);
      if (!hasNul && slice.includes(0)) hasNul = true;
      if (countExactLines) {
        for (let i = 0; i < slice.length; i++) {
          if (slice[i] === 0x0a) newlineCount++;
        }
        lastByte = slice[slice.length - 1];
      }
      if (hasher) hasher.update(slice);
      chunks.push(slice);
      offset += n;
      totalStreamed += n;
    }

    const truncatedRead = fileSize > offset;
    let streamedComplete = !truncatedRead;
    if (truncatedRead && (countExactLines || computeHash)) {
      const streamMax =
        typeof hardMaxBytes === 'number' && Number.isFinite(hardMaxBytes)
          ? hardMaxBytes
          : CLAUDE_MD_MAX_BYTES;
      const scratch = Buffer.allocUnsafe(65536);
      let pos = offset;
      while (pos < streamMax) {
        const toRead = Math.min(scratch.length, streamMax - pos);
        const n = fs.readSync(fd, scratch, 0, toRead, pos);
        if (n <= 0) break;
        const slice = n === scratch.length ? scratch : scratch.subarray(0, n);
        if (!hasNul && slice.includes(0)) hasNul = true;
        if (countExactLines) {
          for (let i = 0; i < slice.length; i++) {
            if (slice[i] === 0x0a) newlineCount++;
          }
          lastByte = slice[slice.length - 1];
        }
        if (hasher) hasher.update(slice);
        pos += n;
        totalStreamed += n;
      }
      streamedComplete = totalStreamed >= fileSize;
    }

    const text =
      chunks.length === 0
        ? ''
        : chunks.length === 1
          ? chunks[0].toString('utf8')
          : Buffer.concat(chunks, offset).toString('utf8');
    let lineCount;
    if (countExactLines && truncatedRead) {
      if (totalStreamed === 0) {
        lineCount = 0;
      } else {
        lineCount = lastByte === 0x0a ? newlineCount : newlineCount + 1;
      }
    } else {
      lineCount = countTextLines(text);
    }
    const lineCountCapped = Boolean(truncatedRead && (!countExactLines || !streamedComplete));
    return {
      status: 'ok',
      text,
      sizeBytes: Math.max(fileSize, totalStreamed),
      readBytes: offset,
      lineCount,
      lineCountCapped,
      hasNul,
      truncatedRead,
      contentHash: hasher && streamedComplete ? hasher.digest('hex') : null,
    };
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR') {
      return emptySkip;
    }
    return {
      status: 'unreadable',
      text: '',
      sizeBytes: 0,
      readBytes: 0,
      lineCount: 0,
      lineCountCapped: false,
      hasNul: false,
      truncatedRead: false,
      contentHash: null,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch { /* Best-effort fd close */ }
    }
  }
}

export function collectSafeAncestors(cwd, homeDir, opts = {}) {
  const ancestors = [];
  if (!cwd) return ancestors;
  const resolvedCwd = path.resolve(cwd);
  const resolvedHome = homeDir ? path.resolve(homeDir) : null;
  const normHome = resolvedHome ? normalizeFsPath(resolvedHome) : null;

  const resolvedTmp = path.resolve(os.tmpdir());
  const normTmp = normalizeFsPath(resolvedTmp);
  const realTmp = realpathSafe(resolvedTmp);
  const normRealTmp = realTmp ? normalizeFsPath(realTmp) : null;

  const isIsolatedHome = Boolean(opts.homeDir !== undefined && !opts._isDefaultHomeDir);
  const shouldProtectLiveHome = !resolvedHome || isIsolatedHome;
  const resolvedLiveHome = path.resolve(os.homedir());
  const normLiveHome = normalizeFsPath(resolvedLiveHome);
  const realLiveHome = realpathSafe(resolvedLiveHome);
  const normRealLiveHome = realLiveHome ? normalizeFsPath(realLiveHome) : null;

  const cwdInsideTmp =
    isPathInsideDir(resolvedCwd, resolvedTmp) || (realTmp ? isPathInsideDir(resolvedCwd, realTmp) : false);
  const cwdInsideHome = Boolean(resolvedHome && isPathInsideDir(resolvedCwd, resolvedHome));

  let cur = resolvedCwd;
  for (let depth = 0; depth < MAX_ANCESTOR_WALK_DEPTH; depth++) {
    const parent = path.dirname(cur);
    if (!parent || parent === cur || isWslWindowsHomeBoundary(parent, opts)) break;
    const normParent = normalizeFsPath(parent);
    if (cwdInsideTmp && (normParent === normTmp || (normRealTmp && normParent === normRealTmp))) {
      break;
    }
    if (
      shouldProtectLiveHome &&
      normParent !== normHome &&
      (normParent === normLiveHome || (normRealLiveHome && normParent === normRealLiveHome))
    ) {
      break;
    }
    const lst = lstatSafe(parent);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) break;
    ancestors.push(parent);
    if (cwdInsideHome && normHome && normParent === normHome) break;
    cur = parent;
  }
  return ancestors;
}

export function findGitRootSafe(cwd, ancestors) {
  if (!cwd) return null;
  const candidates = [path.resolve(cwd), ...ancestors];
  for (const dir of candidates) {
    const gitLst = lstatSafe(path.join(dir, '.git'));
    if (gitLst && !gitLst.isSymbolicLink() && (gitLst.isDirectory() || gitLst.isFile())) {
      return dir;
    }
  }
  return null;
}

function isCanonicalAgentsMdValue(raw) {
  if (typeof raw !== 'string') return false;
  const norm = raw.trim().replace(/\\/g, '/').toLowerCase();
  return norm === 'claude-md-and-agents-md' || norm === 'agents.md' || norm === './agents.md';
}

function checkClaudeInstructionSettingValue(val) {
  if (val === true) return true;
  if (typeof val === 'string') {
    return isCanonicalAgentsMdValue(val);
  }
  if (Array.isArray(val)) {
    return val.some((entry) => isCanonicalAgentsMdValue(entry));
  }
  return false;
}

export function claudeSettingsEnableAgentsMd(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  // Inspect only explicit Claude instruction-mode keys at top level or under `memory`.
  const scopes = [obj];
  if (obj.memory && typeof obj.memory === 'object' && !Array.isArray(obj.memory)) {
    scopes.push(obj.memory);
  }
  for (const scope of scopes) {
    for (const [k, v] of Object.entries(scope)) {
      const keyLower = k.trim().toLowerCase();
      if (!CLAUDE_AGENTS_SETTING_KEYS.has(keyLower)) continue;
      if (checkClaudeInstructionSettingValue(v)) return true;
    }
  }
  return false;
}

export function readCodexProjectDocConfig(codexHomeDir) {
  const defaults = { maxBytes: DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES, fallbackFilenames: [] };
  if (!codexHomeDir || isRemoteOrWslUncPathLocal(codexHomeDir)) return defaults;
  const tomlPath = path.join(codexHomeDir, 'config.toml');
  const raw = readConfigTextNoFollowSafe(tomlPath, MAX_CONFIG_VALIDATION_BYTES);
  if (raw === null) return defaults;

  let maxBytes = DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES;
  const fallbackFilenames = [];
  const seenFallback = new Set();
  const addFallbackNames = (arr) => {
    for (const item of arr) {
      if (typeof item !== 'string') continue;
      const name = item.trim();
      if (!name || name === '.' || name === '..' || name.includes('/') || name.includes('\\') || name.includes('\0')) {
        continue;
      }
      const key = IS_WIN ? name.toLowerCase() : name;
      if (seenFallback.has(key) || fallbackFilenames.length >= 16) continue;
      seenFallback.add(key);
      fallbackFilenames.push(name);
    }
  };

  const lines = raw.split(/\r?\n/);
  let multilineDelim = null;

  for (let idx = 0; idx < lines.length; idx++) {
    const rawLine = lines[idx];
    if (multilineDelim) {
      multilineDelim = advanceTomlMultilineState(rawLine, multilineDelim);
      continue;
    }
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (trimmed.startsWith('[')) break; // top-level Codex settings only
    const nextDelim = advanceTomlMultilineState(trimmed, null);
    if (nextDelim) {
      multilineDelim = nextDelim;
      continue;
    }
    const stripped = stripTomlLineComment(trimmed);
    if (!stripped.ok) continue;
    const assign = splitTomlAssignment(stripped.text.trim());
    if (!assign) continue;
    const keySegs = parseTomlKeySegments(assign.keyPart);
    if (!keySegs || keySegs.length !== 1) continue;

    if (keySegs[0] === 'project_doc_max_bytes') {
      const numStr = assign.valPart.trim().replace(/_/g, '');
      if (/^\d+$/.test(numStr)) {
        const parsed = Number.parseInt(numStr, 10);
        if (Number.isSafeInteger(parsed) && parsed >= 0) maxBytes = parsed;
      }
    } else if (keySegs[0] === 'project_doc_fallback_filenames') {
      const eqCol = findUnquotedChar(rawLine, '=');
      const openRel = eqCol >= 0 ? findUnquotedChar(rawLine.slice(eqCol + 1), '[') : -1;
      if (openRel >= 0) {
        const parsedArr = parseTomlStringArray(lines, idx, eqCol + 1 + openRel + 1);
        if (parsedArr?.ok && Array.isArray(parsedArr.items)) {
          addFallbackNames(parsedArr.items);
        }
        if (typeof parsedArr?.endLineIdx === 'number' && parsedArr.endLineIdx > idx) {
          idx = parsedArr.endLineIdx;
        }
      }
    }
  }
  return { maxBytes, fallbackFilenames };
}

export function isCollapsedSingleLineMarkdown(text, sizeBytes) {
  if (typeof text !== 'string' || !text) return false;
  if (countTextLines(text) !== 1) return false;
  const byteLen = typeof sizeBytes === 'number' && sizeBytes > 0 ? sizeBytes : Buffer.byteLength(text, 'utf8');
  if (byteLen <= COLLAPSED_MD_MIN_BYTES) return false;
  return /(?:^|\s)#{1,6}\s+\S/.test(text) || /(?:^|\s)-\s+\S/.test(text);
}

/**
 * Inspect SKILL.md YAML frontmatter structure without ever storing or returning raw field values.
 */
export function inspectSkillFrontmatter(text, { truncatedRead = false, totalFileLines = null } = {}) {
  if (typeof text !== 'string') {
    return {
      hasBomBeforeFrontmatter: false,
      missingFrontmatter: true,
      missingClosing: false,
      truncatedFrontmatter: false,
      missingKeys: ['name', 'description'],
      bodyLines: 0,
    };
  }
  const hasBomBeforeFrontmatter = /^\uFEFF---[ \t]*(?:\r?\n|$)/.test(text);
  const clean = text.startsWith('\uFEFF') ? text.slice(1) : text;
  const lines = clean.split(/\r?\n/);
  const hasOpening = lines.length > 0 && /^---[ \t]*$/.test(lines[0]);
  if (!hasOpening) {
    const bodyLines =
      truncatedRead && typeof totalFileLines === 'number' && totalFileLines > 0
        ? totalFileLines
        : countTextLines(clean);
    return {
      hasBomBeforeFrontmatter,
      missingFrontmatter: true,
      missingClosing: false,
      truncatedFrontmatter: false,
      missingKeys: ['name', 'description'],
      bodyLines,
    };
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
      hasBomBeforeFrontmatter,
      missingFrontmatter: false,
      missingClosing: !truncatedRead,
      truncatedFrontmatter: Boolean(truncatedRead),
      missingKeys: [],
      bodyLines: 0,
    };
  }

  const fmLines = lines.slice(1, closeIdx);
  let hasName = false;
  let hasDescription = false;

  for (let i = 0; i < fmLines.length; i++) {
    const m = fmLines[i].match(/^(?:"(name|description)"|'(name|description)'|(name|description))[ \t]*:(.*)$/);
    if (!m) continue;
    const key = m[1] || m[2] || m[3];
    const rest = m[4].trim();
    let hasValue = false;
    if (rest.startsWith('#')) {
      // Comment-only value (e.g. `description: # TODO`) is empty/null in YAML
      hasValue = false;
    } else if (rest && !/^[|>][+-]?\d*(?:\s+#.*)?$/.test(rest)) {
      let val = rest;
      if (val.startsWith('"')) {
        const endQ = val.indexOf('"', 1);
        val = endQ > 0 ? val.slice(1, endQ).trim() : val.slice(1).trim();
      } else if (val.startsWith("'")) {
        const endQ = val.indexOf("'", 1);
        val = endQ > 0 ? val.slice(1, endQ).trim() : val.slice(1).trim();
      } else {
        val = val.replace(/(?:^|\s)#.*$/, '').trim();
      }
      if (val && val !== 'null' && val !== '~') {
        hasValue = true;
      }
    } else {
      for (let j = i + 1; j < fmLines.length; j++) {
        const sub = fmLines[j];
        if (!sub.trim()) continue;
        if (!/^[ \t]+/.test(sub)) break;
        if (sub.trim().startsWith('#')) continue;
        hasValue = true;
        break;
      }
    }
    if (key === 'name' && hasValue) hasName = true;
    if (key === 'description' && hasValue) hasDescription = true;
  }

  const missingKeys = [];
  if (!hasName) missingKeys.push('name');
  if (!hasDescription) missingKeys.push('description');
  const headerLinesCount = closeIdx + 1;
  const bodyLines =
    truncatedRead && typeof totalFileLines === 'number' && totalFileLines > 0
      ? Math.max(0, totalFileLines - headerLinesCount)
      : countTextLines(lines.slice(closeIdx + 1).join('\n'));
  return {
    hasBomBeforeFrontmatter,
    missingFrontmatter: false,
    missingClosing: false,
    truncatedFrontmatter: false,
    missingKeys,
    bodyLines,
  };
}

export function collectBoundedMarkdownAndDanglingSymlinks(
  rootDir,
  { maxDepth = MAX_RULES_WALK_DEPTH, maxEntries = MAX_RULES_WALK_ENTRIES, fileMatcher = null, skipDir = null } = {}
) {
  const files = [];
  const danglingSymlinks = [];
  if (typeof rootDir !== 'string' || !rootDir.trim() || isRemoteOrWslUncPathLocal(rootDir)) {
    return { files, danglingSymlinks };
  }
  // Validate every ancestor segment component-by-component BEFORE any lstat/opendir (blocks UNC junctions)
  const dirLocalRes = resolveLocalPathSafe(rootDir, { rejectProtectedAuth: false });
  if (!dirLocalRes.ok || !dirLocalRes.isDirectory || !dirLocalRes.path) {
    return { files, danglingSymlinks };
  }
  const resolvedRoot = path.resolve(rootDir);
  if (!verifyNoSymlinkSegments(resolvedRoot)) {
    return { files, danglingSymlinks };
  }
  const rootLst = lstatSafe(resolvedRoot);
  if (!rootLst || rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
    return { files, danglingSymlinks };
  }

  const stack = [{ dir: resolvedRoot, depth: 0 }];
  let visited = 0;

  while (stack.length > 0 && visited < maxEntries) {
    const { dir, depth } = stack.pop();
    let dh;
    try {
      dh = fs.opendirSync(dir);
    } catch {
      continue;
    }
    try {
      while (visited < maxEntries) {
        const entry = dh.readSync();
        if (entry === null) break;
        visited++;
        const full = path.join(dir, entry.name);
        const lst = lstatSafe(full);
        if (!lst) continue;
        if (lst.isSymbolicLink()) {
          // Never call statSync/realpathSync directly on unchecked symlinks (avoids SMB/WSL network wakeups).
          // Use component-wise resolveLocalPathSafe which inspects readlinkSync targets before any local probe.
          const linkRes = resolveLocalPathSafe(full, { rejectProtectedAuth: false });
          if (
            !linkRes.ok &&
            (linkRes.reason === 'broken-symlink' || linkRes.reason === 'not-found' || linkRes.reason === 'loop')
          ) {
            danglingSymlinks.push({ filePath: full, name: entry.name, reason: linkRes.reason });
          }
          continue;
        }
        if (lst.isDirectory()) {
          if (depth < maxDepth && !SUBDIR_SKIP_NAMES.has(entry.name) && (!skipDir || !skipDir(entry.name, full, depth))) {
            stack.push({ dir: full, depth: depth + 1 });
          }
          continue;
        }
        if (lst.isFile() && (!fileMatcher || fileMatcher(entry.name, full))) {
          files.push(full);
        }
      }
    } catch {
      // Ignore transient enumeration errors
    } finally {
      try {
        dh.closeSync();
      } catch { /* Best-effort dir handle close */ }
    }
  }

  return { files, danglingSymlinks };
}

export function collectSubdirClaudeFiles(cwd) {
  const results = [];
  if (!cwd) return results;
  const resolvedCwd = path.resolve(cwd);
  const rootLst = lstatSafe(resolvedCwd);
  if (!rootLst || rootLst.isSymbolicLink() || !rootLst.isDirectory()) return results;
  if (!verifyNoSymlinkSegments(resolvedCwd)) return results;

  const stack = [{ dir: resolvedCwd, depth: 0 }];
  let visited = 0;

  while (stack.length > 0 && visited < MAX_SUBDIR_WALK_ENTRIES) {
    const { dir, depth } = stack.pop();
    let dh;
    try {
      dh = fs.opendirSync(dir);
    } catch {
      continue;
    }
    try {
      while (visited < MAX_SUBDIR_WALK_ENTRIES) {
        const entry = dh.readSync();
        if (entry === null) break;
        visited++;
        const full = path.join(dir, entry.name);
        const lst = lstatSafe(full);
        if (!lst || lst.isSymbolicLink()) continue;
        if (lst.isDirectory()) {
          if (entry.name === '.claude') {
            if (depth > 0) {
              const nestedClaudeMd = path.join(full, 'CLAUDE.md');
              const nestedLst = lstatSafe(nestedClaudeMd);
              if (nestedLst && !nestedLst.isSymbolicLink() && nestedLst.isFile()) {
                results.push(nestedClaudeMd);
              }
            }
            continue;
          }
          if (depth < MAX_SUBDIR_WALK_DEPTH && !SUBDIR_SKIP_NAMES.has(entry.name)) {
            stack.push({ dir: full, depth: depth + 1 });
          }
          continue;
        }
        if (depth > 0 && lst.isFile() && (entry.name === 'CLAUDE.md' || entry.name === 'CLAUDE.local.md')) {
          results.push(full);
        }
      }
    } catch {
      // Ignore transient enumeration errors
    } finally {
      try {
        dh.closeSync();
      } catch { /* Best-effort dir handle close */ }
    }
  }

  return results;
}
