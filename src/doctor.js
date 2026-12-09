// Pure diagnostic data engine + redacted Markdown support report generator (zero runtime dependencies)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN, normalizeFsPath } from './platform.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from './fs-safe.js';
import { isProtectedAuthFile } from './ecosystem.js';
import {
  advanceTomlMultilineState,
  formatSymlinkTargetDisplay,
  parseTomlStringArray,
  resolveLocalPathSafe,
} from './ecosystem/shared.js';
import { auditRulesBudget } from './ecosystem/rules.js';
import { checkGitignoreLeaksSync, collectRepoMcpServersInChain } from './project-audit.js';
import { discoverProjectManifest, evaluateProjectManifest } from './project-manifest.js';
import { redactSensitiveOutput } from './redaction.js';
import { formatBytes, resolveWindowsPowerShellExe } from './updater.js';
import {
  getItemFixTier,
  summarizeFixTiers,
  readWindowsUserPath,
  windowsUserPathEntries,
} from './doctor-fixers.js';
import { recordDoctorScanPath } from './doctor-tier3.js';
import { KIND_RANK } from './doctor-kinds.js';
import {
  CLAUDE_MD_MAX_BYTES,
  DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES,
  MAX_CONFIG_VALIDATION_BYTES,
  CLAUDE_MD_WARN_LINES,
  CLAUDE_SUB_RULE_MAX_CHARS,
  CLAUDE_MEMORY_MAX_LINES,
  CLAUDE_MEMORY_MAX_BYTES,
  MAX_IMPORT_VISITS_PER_ROOT,
  MAX_IMPORT_PROBES,
  CLAUDE_IMPORT_MAX_HOPS,
  SKILL_MD_BODY_MAX_LINES,
  DEFAULT_CACHE_BLOAT_BYTES,
} from './doctor/constants.js';
import {
  isRemoteOrWslUncPathLocal,
  verifyNoSymlinkSegments,
  readConfigTextNoFollowSafe,
  resolveEnvOverrideDir,
  readJsonNoFollowSafe,
  formatLimitBytes,
  readTextFileBoundedSafe,
} from './doctor/helpers.js';
import {
  isWithinAnyRoot,
  probeSafeLocalLeaf,
  claudeInstructionChainReachesTarget,
  formatRelativeImportHint,
  filesShareCanonicalTarget,
  extractAtImportsFromMarkdown,
  resolveImportCandidatePath,
  resolveContainedImportTarget,
} from './doctor/instruction-imports.js';
import { stripTomlLineComment, splitTomlAssignment, parseTomlKeySegments, findUnquotedChar } from './doctor/toml.js';
import { checkNpmAllowScriptsHygiene } from './doctor/npm-scripts.js';
import { validateConfigSyntax } from './doctor/syntax.js';
import { checkConfigSecurity } from './doctor/security.js';
import { checkEcosystemHealth } from './doctor/ecosystem-health.js';
import { checkCacheAndLocks } from './doctor/locks-cache.js';
import { checkPathAndToolchains } from './doctor/toolchains.js';
import { checkHmInstallHygiene } from './doctor/installs.js';
import { checkAuthPresence } from './doctor/auth.js';
import { formatCleanupCommandText } from './doctor/install-cleanup.js';

export { stripJsoncComments } from './ecosystem.js';
export {
  FIX_TIER_BY_KIND,
  getFixTierBadge,
  getFixTierForKind,
  getItemFixTier,
  summarizeFixTiers,
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
} from './doctor-fixers.js';
export {
  DOCTOR_KIND_META,
  KIND_RANK,
  getDoctorKindRank,
  getDoctorKindCategory,
} from './doctor-kinds.js';
export {
  MAX_CONFIG_VALIDATION_BYTES,
  DEFAULT_CACHE_BLOAT_BYTES,
  DEFAULT_STATE_BLOAT_WARN_BYTES,
  DEFAULT_STATE_BLOAT_ERROR_BYTES,
  DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT,
  DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES,
  CLAUDE_MD_WARN_LINES,
  CLAUDE_MD_MAX_BYTES,
  CLAUDE_SUB_RULE_MAX_CHARS,
  CLAUDE_MEMORY_MAX_LINES,
  CLAUDE_MEMORY_MAX_BYTES,
  SKILL_MD_BODY_MAX_LINES,
  CLAUDE_IMPORT_MAX_HOPS,
  CORE_TOOLCHAINS,
  STANDARD_AUTH_ENV_VARS,
  PROVIDER_OVERRIDE_ENV_VARS,
} from './doctor/constants.js';
export {
  isTrustedStaleLockPath,
  checkCacheAndLocks,
} from './doctor/locks-cache.js';
export {
  checkAuthPresence,
} from './doctor/auth.js';
export {
  isMacCryptexPath,
  checkPathAndToolchains,
} from './doctor/toolchains.js';
export {
  isWslUncPath,
} from './doctor/helpers.js';
export {
  validateConfigSyntax,
} from './doctor/syntax.js';
export {
  validateTomlSyntax,
} from './doctor/toml.js';
export {
  validateYamlSyntax,
} from './doctor/yaml.js';
export {
  checkConfigSecurity,
} from './doctor/security.js';
export {
  checkEcosystemHealth,
} from './doctor/ecosystem-health.js';
export {
  isOwnedWindowsShimFile,
  isOwnedPosixWrapperContent,
  hasVerifiedReleaseMarkerNonblocking,
  detectInstallModeNonblocking,
  deriveNpmGlobalPackageAndPrefix,
  deriveVerifiedBrewBinary,
  isReleaseDirSafeForRecursiveCleanup,
} from './doctor/install-inspect.js';
export {
  detectCloudSyncProvider,
  checkHmInstallHygiene,
} from './doctor/installs.js';
export {
  buildCleanupCommandsForInstall,
} from './doctor/install-cleanup.js';
export {
  checkNpmAllowScriptsHygiene,
} from './doctor/npm-scripts.js';

const COLLAPSED_MD_MIN_BYTES = 300;
const MAX_INSTRUCTION_READ_BYTES = 512 * 1024; // 512 KiB bounded text inspection cap
const MAX_READ_CACHE_BYTES = 4 * 1024 * 1024; // 4 MiB total cached decoded text cap
const MAX_ANCESTOR_WALK_DEPTH = 16;
const MAX_SUBDIR_WALK_DEPTH = 4;
const MAX_SUBDIR_WALK_ENTRIES = 500;
const MAX_RULES_WALK_DEPTH = 4;
const MAX_RULES_WALK_ENTRIES = 300;
const MAX_CLAUDE_PROJECTS_ENTRIES = 200;

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };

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

const AGENTS_HARNESS_IDS = new Set([
  'codex',
  'opencode',
  'cursor',
  'goose',
  'copilot',
  'aider',
  'kilocode',
  'windsurf',
  'pi',
  'amp',
]);
const GEMINI_HARNESS_IDS = new Set(['gemini', 'agy']);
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

function countTextLines(text) {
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
function readInstructionFileNoFollowSafe(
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
      } catch {}
    }
  }
}

function collectSafeAncestors(cwd, homeDir, opts = {}) {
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
    if (!parent || parent === cur) break;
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

function findGitRootSafe(cwd, ancestors) {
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

function claudeSettingsEnableAgentsMd(obj) {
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

function readCodexProjectDocConfig(codexHomeDir) {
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

function isCollapsedSingleLineMarkdown(text, sizeBytes) {
  if (typeof text !== 'string' || !text) return false;
  if (countTextLines(text) !== 1) return false;
  const byteLen = typeof sizeBytes === 'number' && sizeBytes > 0 ? sizeBytes : Buffer.byteLength(text, 'utf8');
  if (byteLen <= COLLAPSED_MD_MIN_BYTES) return false;
  return /(?:^|\s)#{1,6}\s+\S/.test(text) || /(?:^|\s)-\s+\S/.test(text);
}

/**
 * Inspect SKILL.md YAML frontmatter structure without ever storing or returning raw field values.
 */
function inspectSkillFrontmatter(text, { truncatedRead = false, totalFileLines = null } = {}) {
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

function collectBoundedMarkdownAndDanglingSymlinks(
  rootDir,
  { maxDepth = MAX_RULES_WALK_DEPTH, maxEntries = MAX_RULES_WALK_ENTRIES, fileMatcher = null } = {}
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
          if (depth < maxDepth && !SUBDIR_SKIP_NAMES.has(entry.name)) {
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
      } catch {}
    }
  }

  return { files, danglingSymlinks };
}

function collectSubdirClaudeFiles(cwd) {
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
      } catch {}
    }
  }

  return results;
}

/**
 * Cross-harness instruction precedence, documented file-length/truncation caps,
 * broken @imports & dangling symlinks, and Markdown/SKILL.md integrity hygiene (#152).
 * Uses bounded single-FD O_NOFOLLOW reads, opendirSync enumeration, and never echoes raw file contents.
 */
export function checkInstructionAndRulesHygiene(opts = {}) {
  const items = [];
  const seenKeys = new Set();
  const pushItem = (item) => {
    if (!item?.key || seenKeys.has(item.key)) return;
    seenKeys.add(item.key);
    items.push(item);
  };

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  if (!homeDir && !cwd) return { items };

  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    homeDir ? path.join(homeDir, '.config') : null
  );
  const installedIds = new Set(
    (Array.isArray(opts.harnesses) ? opts.harnesses : [])
      .filter((h) => h && h.installed && typeof h.id === 'string')
      .map((h) => h.id.toLowerCase())
  );

  // Bounded read cache (capped at 4 MiB total decoded text); one-shot scans pass cache: false
  const readCache = new Map();
  let readCacheBytes = 0;
  const readFileCached = (
    filePath,
    hardMaxBytes = CLAUDE_MD_MAX_BYTES,
    { cache = true, countExactLines = false, computeHash = false, allowedRoots: fileAllowedRoots = null } = {}
  ) => {
    const norm = normalizeFsPath(filePath);
    if (!norm) {
      return {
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
    }
    const rootsTag =
      Array.isArray(fileAllowedRoots) && fileAllowedRoots.length > 0
        ? fileAllowedRoots.map((r) => normalizeFsPath(r)).join('|')
        : 'any';
    const cacheKey = `${norm}:${hardMaxBytes ?? 'none'}:${countExactLines ? 1 : 0}:${computeHash ? 1 : 0}:${rootsTag}`;
    if (cache && readCache.has(cacheKey)) {
      return readCache.get(cacheKey);
    }
    const res = readInstructionFileNoFollowSafe(filePath, {
      hardMaxBytes,
      countExactLines,
      computeHash,
      allowedRoots: fileAllowedRoots,
    });
    if (cache) {
      const entryCost = res.text ? res.text.length * 2 : 64;
      if (readCacheBytes + entryCost <= MAX_READ_CACHE_BYTES) {
        readCache.set(cacheKey, res);
        readCacheBytes += entryCost;
      }
    }
    return res;
  };

  const nulFlagged = new Set();
  const collapsedFlagged = new Set();

  const checkCorruptNul = (filePath, readRes, harness = null) => {
    if (!readRes || readRes.status !== 'ok' || !readRes.hasNul) return false;
    const norm = normalizeFsPath(filePath);
    if (nulFlagged.has(norm)) return true;
    nulFlagged.add(norm);
    const baseName = path.basename(filePath);
    pushItem({
      key: `instruction-hygiene:nul:${norm}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `Corrupt instruction file (NUL bytes): ${baseName}`,
      subtitle: 'NUL bytes (0x00)',
      detail: `${filePath} contains NUL (0x00) bytes and may be binary or corrupted. Harnesses may fail to read or silently truncate this file.`,
      harness,
      path: filePath,
      sizeBytes: readRes.sizeBytes || 0,
      actions: ['open-config'],
    });
    return true;
  };

  const checkCollapsedMarkdown = (filePath, readRes, harness = null) => {
    if (!readRes || readRes.status !== 'ok' || readRes.hasNul || readRes.truncatedRead) return;
    const norm = normalizeFsPath(filePath);
    if (collapsedFlagged.has(norm)) return;
    if (!isCollapsedSingleLineMarkdown(readRes.text, readRes.sizeBytes)) return;
    collapsedFlagged.add(norm);
    const baseName = path.basename(filePath);
    pushItem({
      key: `instruction-hygiene:collapsed:${norm}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Collapsed single-line Markdown: ${baseName}`,
      subtitle: `1 line · ${formatBytes(readRes.sizeBytes)}`,
      detail: `${filePath} is ${readRes.sizeBytes} bytes on a single line containing Markdown heading or bullet markers. Stripped line breaks break headings, lists, and YAML frontmatter parsing.`,
      harness,
      path: filePath,
      sizeBytes: readRes.sizeBytes || 0,
      actions: ['preview', 'open-config'],
    });
  };

  const ancestors = cwd ? collectSafeAncestors(cwd, homeDir, opts) : [];
  const gitRoot = cwd ? findGitRootSafe(cwd, ancestors) : null;
  const allowedRoots = [];
  for (const r of [gitRoot || cwd, homeDir]) {
    if (!r) continue;
    allowedRoots.push(path.resolve(r));
    const rr = realpathSafe(r);
    if (rr && normalizeFsPath(rr) !== normalizeFsPath(r)) allowedRoots.push(rr);
  }
  const homeOnlyRoots = [];
  if (homeDir) {
    homeOnlyRoots.push(path.resolve(homeDir));
    const rh = realpathSafe(homeDir);
    if (rh && normalizeFsPath(rh) !== normalizeFsPath(homeDir)) homeOnlyRoots.push(rh);
  }

  // Detect whether Claude Code settings enable reading both CLAUDE.md and AGENTS.md
  const claudeSettingsPaths = [
    ...(homeDir ? [path.join(homeDir, '.claude', 'settings.json')] : []),
    ...(cwd ? [path.join(cwd, '.claude', 'settings.json'), path.join(cwd, '.claude', 'settings.local.json')] : []),
  ];
  let claudeSettingsReadAgents = false;
  for (const sp of claudeSettingsPaths) {
    const parsed = readJsonNoFollowSafe(sp, false);
    if (parsed && claudeSettingsEnableAgentsMd(parsed)) {
      claudeSettingsReadAgents = true;
      break;
    }
  }

  // ── 1. Cross-harness instruction shadowing & diverged siblings ─────────────
  const normHome = homeDir ? normalizeFsPath(path.resolve(homeDir)) : null;
  const wsAgentsPath = cwd ? path.join(cwd, 'AGENTS.md') : null;
  const wsAgentsLst = wsAgentsPath ? lstatSafe(wsAgentsPath) : null;
  const wsAgentsLocalRes =
    wsAgentsLst && wsAgentsLst.isSymbolicLink()
      ? resolveLocalPathSafe(wsAgentsPath, { rejectProtectedAuth: true })
      : null;
  const hasWsAgents = Boolean(
    wsAgentsLst && (wsAgentsLst.isFile() || (wsAgentsLst.isSymbolicLink() && wsAgentsLocalRes?.ok && wsAgentsLocalRes.isFile))
  );
  const wsAgentsRead = hasWsAgents && wsAgentsLst && !wsAgentsLst.isSymbolicLink()
    ? readFileCached(wsAgentsPath, CLAUDE_MD_MAX_BYTES, { computeHash: true })
    : null;
  if (wsAgentsRead && wsAgentsRead.status === 'ok') {
    if (!checkCorruptNul(wsAgentsPath, wsAgentsRead, 'codex')) {
      checkCollapsedMarkdown(wsAgentsPath, wsAgentsRead, 'codex');
    }
  }

  // Collect all Claude instruction candidates (workspace + ancestors + global) for reachability checks
  const wsClaudeCandidates = cwd
    ? [
        { filePath: path.join(cwd, 'CLAUDE.md'), label: 'CLAUDE.md', isAncestor: false },
        { filePath: path.join(cwd, '.claude', 'CLAUDE.md'), label: '.claude/CLAUDE.md', isAncestor: false },
        { filePath: path.join(cwd, 'CLAUDE.local.md'), label: 'CLAUDE.local.md', isAncestor: false },
      ]
    : [];
  const ancClaudeCandidates = [];
  for (const ancDir of ancestors) {
    const isHomeAnc = Boolean(normHome && normalizeFsPath(ancDir) === normHome);
    ancClaudeCandidates.push({ filePath: path.join(ancDir, 'CLAUDE.md'), label: 'CLAUDE.md', isAncestor: true, ancDir });
    // ~/.claude/CLAUDE.md is Claude Code's user-level global memory (stacks with workspace AGENTS.md, does NOT shadow)
    if (!isHomeAnc) {
      ancClaudeCandidates.push({
        filePath: path.join(ancDir, '.claude', 'CLAUDE.md'),
        label: '.claude/CLAUDE.md',
        isAncestor: true,
        ancDir,
      });
    }
    ancClaudeCandidates.push({
      filePath: path.join(ancDir, 'CLAUDE.local.md'),
      label: 'CLAUDE.local.md',
      isAncestor: true,
      ancDir,
    });
  }
  const withResolvedRoot = (baseRoots, extraRoot) => {
    if (!extraRoot) return baseRoots;
    const out = [...baseRoots, path.resolve(extraRoot)];
    const realExtra = realpathSafe(extraRoot);
    if (realExtra && normalizeFsPath(realExtra) !== normalizeFsPath(extraRoot)) {
      out.push(realExtra);
    }
    return out;
  };
  const existingShadowClaudeCandidates = [];
  for (const cand of [...wsClaudeCandidates, ...ancClaudeCandidates]) {
    const candRoots = cand.isAncestor && cand.ancDir ? withResolvedRoot(allowedRoots, cand.ancDir) : allowedRoots;
    const probed = probeSafeLocalLeaf(cand.filePath);
    if (!probed) continue;
    // Ensure non-symlink nested dirs (e.g. .claude/CLAUDE.md) stay within allowed roots
    if (!isWithinAnyRoot(probed.parentPath, candRoots)) continue;
    const { lst } = probed;
    if (lst.isSymbolicLink()) {
      const linkRes = resolveLocalPathSafe(probed.leafPath, { rejectProtectedAuth: false });
      if (!linkRes.ok || !linkRes.isFile) continue;
    } else if (!lst.isFile()) {
      continue;
    }
    existingShadowClaudeCandidates.push({ ...cand, isSymlink: lst.isSymbolicLink() });
  }
  const loadedClaudeFiles = [
    ...existingShadowClaudeCandidates.map((c) => ({
      filePath: c.filePath,
      allowedRoots: c.isAncestor && c.ancDir ? withResolvedRoot(allowedRoots, c.ancDir) : allowedRoots,
    })),
    ...(homeDir ? [{ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), allowedRoots }] : []),
  ].filter((entry) => {
    const probed = probeSafeLocalLeaf(entry.filePath);
    if (!probed || !isWithinAnyRoot(probed.parentPath, entry.allowedRoots)) return false;
    if (probed.lst.isFile()) return true;
    if (probed.lst.isSymbolicLink()) {
      const lr = resolveLocalPathSafe(probed.leafPath, { rejectProtectedAuth: false });
      return Boolean(lr.ok && lr.isFile);
    }
    return false;
  });
  const claudeChainReadFile = (p, roots = allowedRoots) =>
    readFileCached(p, CLAUDE_MD_MAX_BYTES, { allowedRoots: roots });

  let flaggedWsClaudeAgentsShadow = false;
  if (cwd && hasWsAgents && !claudeSettingsReadAgents && existingShadowClaudeCandidates.length > 0) {
    const reachRes = claudeInstructionChainReachesTarget(loadedClaudeFiles, wsAgentsPath, {
      homeDir,
      allowedRoots,
      homeOnlyRoots,
      readFile: claudeChainReadFile,
    });

    if (!reachRes.reached && !reachRes.uncertain) {
      for (const cand of existingShadowClaudeCandidates) {
        const readRes = cand.isSymlink ? null : readFileCached(cand.filePath);
        const normCand = normalizeFsPath(cand.filePath);
        if (!cand.isAncestor && cand.label === 'CLAUDE.md') flaggedWsClaudeAgentsShadow = true;
        const importHint = cand.isAncestor
          ? '`@AGENTS.md` (or `@./AGENTS.md`)'
          : formatRelativeImportHint(cand.filePath, wsAgentsPath);
        pushItem({
          key: `instruction-shadowing:${cand.isAncestor ? 'ancestor' : 'workspace'}:${normCand}`,
          kind: 'instruction-shadowing',
          severity: 'warn',
          title: cand.isAncestor
            ? `Ancestor ${cand.label} shadows workspace AGENTS.md`
            : `${cand.label} shadows workspace AGENTS.md`,
          subtitle: cand.isAncestor ? 'ancestor shadows repo' : 'Claude skips AGENTS.md',
          detail: cand.isAncestor
            ? `Ancestor ${cand.filePath} shadows child repo ${wsAgentsPath}. Claude Code loads ancestor CLAUDE.md and silently skips AGENTS.md, while Codex, OpenCode, and Cursor read AGENTS.md. Fix: add ${importHint} in a repo CLAUDE.md, or enable \`claude-md-and-agents-md\` / project instructions in ~/.claude/settings.json or .claude/settings.json.`
            : `${cand.filePath} exists alongside ${wsAgentsPath} without importing it. Claude Code silently skips AGENTS.md when CLAUDE.md is present, while Codex, OpenCode, and Cursor read AGENTS.md. Fix: add ${importHint} inside ${cand.label} (or symlink them), or enable \`claude-md-and-agents-md\` / project instructions in ~/.claude/settings.json or .claude/settings.json.`,
          harness: 'claude',
          path: cand.filePath,
          sizeBytes: readRes?.sizeBytes || 0,
          actions: ['preview', 'open-config'],
        });
      }
    }
  }

  // Diverged sibling instruction files (CLAUDE.md, AGENTS.md, GEMINI.md) in cwd
  if (cwd) {
    const siblingSpecs = [
      {
        name: 'CLAUDE.md',
        filePath: path.join(cwd, 'CLAUDE.md'),
        installed: installedIds.has('claude'),
      },
      {
        name: 'AGENTS.md',
        filePath: path.join(cwd, 'AGENTS.md'),
        installed: [...installedIds].some((id) => AGENTS_HARNESS_IDS.has(id)),
      },
      {
        name: 'GEMINI.md',
        filePath: path.join(cwd, 'GEMINI.md'),
        installed: [...installedIds].some((id) => GEMINI_HARNESS_IDS.has(id)),
      },
    ];

    // Check GEMINI.md integrity even when solo
    const wsGeminiPath = path.join(cwd, 'GEMINI.md');
    const wsGeminiRead = readFileCached(wsGeminiPath, CLAUDE_MD_MAX_BYTES, { computeHash: true });
    if (wsGeminiRead.status === 'ok') {
      if (!checkCorruptNul(wsGeminiPath, wsGeminiRead, 'gemini')) {
        checkCollapsedMarkdown(wsGeminiPath, wsGeminiRead, 'gemini');
      }
    }

    const activeSiblings = [];
    for (const s of siblingSpecs) {
      if (!s.installed) continue;
      const lst = lstatSafe(s.filePath);
      if (!lst) continue;
      let readTargetPath = s.filePath;
      if (lst.isSymbolicLink()) {
        const lr = resolveLocalPathSafe(s.filePath, { rejectProtectedAuth: true });
        if (!lr.ok || !lr.isFile) continue;
        readTargetPath = isWithinAnyRoot(lr.path, allowedRoots) ? lr.path : null;
      } else if (!lst.isFile()) {
        continue;
      }
      const readRes = readTargetPath
        ? readFileCached(readTargetPath, CLAUDE_MD_MAX_BYTES, { computeHash: true })
        : null;
      const isOk = Boolean(readRes && readRes.status === 'ok' && !readRes.hasNul);
      const normText = isOk && !readRes.truncatedRead ? readRes.text.replace(/\r\n/g, '\n').trim() : null;
      const comparable = isOk && (!readRes.truncatedRead || readRes.contentHash !== null);
      activeSiblings.push({
        ...s,
        isSymlink: lst.isSymbolicLink(),
        comparable,
        normText,
        truncatedRead: Boolean(readRes?.truncatedRead),
        sizeBytes: readRes?.sizeBytes ?? 0,
        contentHash: readRes?.contentHash || null,
      });
    }

    if (activeSiblings.length >= 2) {
      // Track connected components of linked siblings (e.g. CLAUDE.md -> AGENTS.md <- GEMINI.md are unified)
      const parentIdx = activeSiblings.map((_, idx) => idx);
      const findComp = (x) => {
        let cur = x;
        while (parentIdx[cur] !== cur) cur = parentIdx[cur];
        return cur;
      };
      const unionComp = (x, y) => {
        const rx = findComp(x);
        const ry = findComp(y);
        if (rx !== ry) parentIdx[rx] = ry;
      };

      for (let i = 0; i < activeSiblings.length; i++) {
        for (let j = i + 1; j < activeSiblings.length; j++) {
          const a = activeSiblings[i];
          const b = activeSiblings[j];
          if (filesShareCanonicalTarget(a.filePath, b.filePath)) {
            unionComp(i, j);
            continue;
          }
          const aReachesB = claudeInstructionChainReachesTarget([a.filePath], b.filePath, {
            homeDir,
            allowedRoots,
            homeOnlyRoots,
            readFile: claudeChainReadFile,
          });
          if (aReachesB.reached) {
            unionComp(i, j);
            continue;
          }
          const bReachesA = claudeInstructionChainReachesTarget([b.filePath], a.filePath, {
            homeDir,
            allowedRoots,
            homeOnlyRoots,
            readFile: claudeChainReadFile,
          });
          if (bReachesA.reached) {
            unionComp(i, j);
          }
        }
      }

      const divergedNames = new Set();
      for (let i = 0; i < activeSiblings.length; i++) {
        for (let j = i + 1; j < activeSiblings.length; j++) {
          if (findComp(i) === findComp(j)) continue;
          const a = activeSiblings[i];
          const b = activeSiblings[j];
          // Require comparable evidence before declaring sibling files diverged
          if (!a.comparable || !b.comparable) continue;
          if (!a.truncatedRead && !b.truncatedRead && a.normText !== null && b.normText !== null && a.normText === b.normText) {
            continue;
          }
          if (
            (a.truncatedRead || b.truncatedRead) &&
            a.sizeBytes === b.sizeBytes &&
            a.contentHash !== null &&
            b.contentHash !== null &&
            a.contentHash === b.contentHash
          ) {
            continue;
          }
          divergedNames.add(a.name);
          divergedNames.add(b.name);
        }
      }
      const divergedList = [...divergedNames];
      const onlyClaudeAndAgentsAlreadyFlagged =
        flaggedWsClaudeAgentsShadow &&
        divergedList.length === 2 &&
        divergedNames.has('CLAUDE.md') &&
        divergedNames.has('AGENTS.md');
      if (divergedList.length >= 2 && !onlyClaudeAndAgentsAlreadyFlagged) {
        const normCwd = normalizeFsPath(path.resolve(cwd));
        pushItem({
          key: `instruction-shadowing:diverged:${normCwd}`,
          kind: 'instruction-shadowing',
          severity: 'warn',
          title: `Diverged sibling instruction files (${divergedList.join(', ')})`,
          subtitle: `${divergedList.length} files diverged`,
          detail: `Workspace contains unlinked, diverged instruction files (${divergedList.join(', ')}) for multiple installed harnesses. Because they are neither symlinked nor @-importing each other, harnesses will follow conflicting rules. Unify on one canonical file (e.g. AGENTS.md) using symlinks or @AGENTS.md imports.`,
          harness: null,
          path: path.join(cwd, divergedList[0]),
          sizeBytes: 0,
          actions: ['preview', 'open-config'],
        });
      }
    }
  }

  // ── 2. Harness-ignored override filenames ──────────────────────────────────
  if (cwd && installedIds.has('claude')) {
    for (const overrideName of ['AGENTS.local.md', 'AGENTS.override.md']) {
      const filePath = path.join(cwd, overrideName);
      const lst = lstatSafe(filePath);
      if (!lst) continue;
      if (lst.isSymbolicLink()) {
        const lr = resolveLocalPathSafe(filePath, { rejectProtectedAuth: false });
        if (!lr.ok || !lr.isFile) continue;
      } else if (!lst.isFile()) {
        continue;
      }

      if (!lst.isSymbolicLink()) {
        const rr = readFileCached(filePath);
        if (rr.status === 'ok') checkCorruptNul(filePath, rr, 'codex');
      }

      const overrideReach = claudeInstructionChainReachesTarget(loadedClaudeFiles, filePath, {
        homeDir,
        allowedRoots,
        homeOnlyRoots,
        readFile: claudeChainReadFile,
      });
      if (overrideReach.reached || overrideReach.uncertain) {
        continue;
      }

      const norm = normalizeFsPath(filePath);
      const codexNote =
        overrideName === 'AGENTS.override.md'
          ? 'Codex CLI reads AGENTS.override.md, while Claude Code silently ignores it.'
          : 'Codex CLI uses AGENTS.override.md and Claude Code uses CLAUDE.local.md — Claude Code silently ignores AGENTS.local.md.';
      pushItem({
        key: `instruction-shadowing:ignored-override:${norm}`,
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: `Claude Code ignores ${overrideName}`,
        subtitle: 'ignored override file',
        detail: `${filePath} is present while Claude Code is installed. ${codexNote} Move Claude-relevant overrides to CLAUDE.local.md or @-import them from CLAUDE.md.`,
        harness: 'claude',
        path: filePath,
        sizeBytes: lst.isFile() ? lst.size : 0,
        actions: ['preview', 'open-config'],
      });
    }
  }

  // ── 3a. Codex AGENTS.md cumulative cap (default 32 KiB / project_doc_max_bytes + CODEX_HOME + fallbacks) ──
  {
    // In workspace-only mode (no homeDir and not default home), never fall back to ambient process.env.CODEX_HOME
    const codexEnvOpts = !homeDir && !opts._isDefaultHomeDir ? { ...opts, homeDir: null } : opts;
    const rawCodexHome = resolveEnvOverrideDir(
      opts.codexHome,
      'CODEX_HOME',
      codexEnvOpts,
      homeDir ? path.join(homeDir, '.codex') : null
    );
    const codexHomeDir = rawCodexHome && !isRemoteOrWslUncPathLocal(rawCodexHome) ? rawCodexHome : null;
    const { maxBytes, fallbackFilenames } = readCodexProjectDocConfig(codexHomeDir);
    // project_doc_max_bytes = 0 disables Codex project-doc loading; skip truncation check
    if (maxBytes > 0) {
      const codexCandidateNames = ['AGENTS.override.md', 'AGENTS.md'];
      const seenCandName = new Set(codexCandidateNames.map((n) => (IS_WIN ? n.toLowerCase() : n)));
      for (const fb of fallbackFilenames) {
        const k = IS_WIN ? fb.toLowerCase() : fb;
        if (!seenCandName.has(k)) {
          seenCandName.add(k);
          codexCandidateNames.push(fb);
        }
      }

      const codexAllowedRoots = [...allowedRoots];
      if (codexHomeDir) {
        codexAllowedRoots.push(path.resolve(codexHomeDir));
        const realCodex = realpathSafe(codexHomeDir);
        if (realCodex && normalizeFsPath(realCodex) !== normalizeFsPath(codexHomeDir)) {
          codexAllowedRoots.push(realCodex);
        }
      }

      const chainDirs = [];
      const seenChainDir = new Set();
      const pushChainDir = (d) => {
        if (!d) return;
        const norm = normalizeFsPath(path.resolve(d));
        if (!norm || seenChainDir.has(norm)) return;
        seenChainDir.add(norm);
        chainDirs.push(path.resolve(d));
      };

      if (codexHomeDir) {
        pushChainDir(codexHomeDir);
      }
      if (cwd) {
        if (gitRoot) {
          // Walk from gitRoot down to cwd in root-to-CWD order
          const relParts = path.relative(gitRoot, path.resolve(cwd)).split(path.sep).filter(Boolean);
          let cur = path.resolve(gitRoot);
          pushChainDir(cur);
          for (const seg of relParts) {
            cur = path.join(cur, seg);
            pushChainDir(cur);
          }
        } else {
          pushChainDir(cwd);
        }
      }

      let totalBytes = 0;
      const chainFiles = [];
      for (const dir of chainDirs) {
        let chosen = null;
        for (const name of codexCandidateNames) {
          const candidate = path.join(dir, name);
          const lst = lstatSafe(candidate);
          if (!lst) continue;
          if (lst.isSymbolicLink()) {
            const linkRes = resolveLocalPathSafe(candidate, { rejectProtectedAuth: true });
            if (linkRes.ok && linkRes.isFile && isWithinAnyRoot(linkRes.path, codexAllowedRoots)) {
              const readRes = readFileCached(linkRes.path, null, { cache: false });
              if (readRes.status === 'ok') {
                if (!checkCorruptNul(candidate, readRes, 'codex')) {
                  checkCollapsedMarkdown(candidate, readRes, 'codex');
                }
                chosen = { filePath: candidate, sizeBytes: readRes.sizeBytes };
              }
            }
            // Do not silently fall through to a lower-precedence filename when a higher-precedence symlink exists
            break;
          }
          if (!lst.isFile()) continue;
          const readRes = readFileCached(candidate, null, { cache: false });
          if (readRes.status === 'ok') {
            if (!checkCorruptNul(candidate, readRes, 'codex')) {
              checkCollapsedMarkdown(candidate, readRes, 'codex');
            }
            chosen = { filePath: candidate, sizeBytes: readRes.sizeBytes };
          }
          break;
        }
        if (chosen) {
          totalBytes += chosen.sizeBytes;
          chainFiles.push(chosen);
        }
      }

      if (chainFiles.length > 0 && totalBytes > maxBytes) {
        const primaryPath = chainFiles[chainFiles.length - 1].filePath;
        const limitStr = `${formatLimitBytes(maxBytes)} (${maxBytes} B)`;
        pushItem({
          key: `instruction-size:codex-chain:${normalizeFsPath(primaryPath)}`,
          kind: 'instruction-size',
          severity: 'warn',
          title: `Codex AGENTS.md chain exceeds ${formatLimitBytes(maxBytes)} cap`,
          subtitle: `${formatBytes(totalBytes)} / ${formatLimitBytes(maxBytes)}`,
          detail: `Cumulative Codex instruction chain (${chainFiles.length} file${chainFiles.length === 1 ? '' : 's'}) totals ${formatBytes(totalBytes)} (${totalBytes} bytes), exceeding project_doc_max_bytes (${limitStr}). Codex silently truncates trailing rules and files once the cap is reached. Trim instructions or increase project_doc_max_bytes in ~/.codex/config.toml.`,
          harness: 'codex',
          path: primaryPath,
          sizeBytes: totalBytes,
          actions: ['preview', 'open-config'],
        });
      }
    }
  }

  // ── 3b. Claude Code CLAUDE.md (>200 lines warn, >4 MiB error), subdirs, rules & @imports ──
  const rootClaudeTargets = [
    ...(homeDir ? [{ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), label: '~/.claude/CLAUDE.md' }] : []),
    ...(cwd
      ? [
          { filePath: path.join(cwd, 'CLAUDE.md'), label: 'CLAUDE.md' },
          { filePath: path.join(cwd, '.claude', 'CLAUDE.md'), label: '.claude/CLAUDE.md' },
          { filePath: path.join(cwd, 'CLAUDE.local.md'), label: 'CLAUDE.local.md' },
        ]
      : []),
  ];

  const seenRootClaude = new Set();
  for (const target of rootClaudeTargets) {
    const norm = normalizeFsPath(target.filePath);
    if (!norm || seenRootClaude.has(norm)) continue;
    seenRootClaude.add(norm);

    const readRes = readFileCached(target.filePath, CLAUDE_MD_MAX_BYTES, {
      countExactLines: true,
      allowedRoots,
    });
    if (readRes.status === 'exceeds-hard-limit') {
      pushItem({
        key: `instruction-size:claude-4mb:${norm}`,
        kind: 'instruction-size',
        severity: 'error',
        title: `${target.label} exceeds 4 MiB limit (skipped by Claude Code)`,
        subtitle: `${formatBytes(readRes.sizeBytes)} > 4 MiB`,
        detail: `${target.filePath} is ${formatBytes(readRes.sizeBytes)} (${readRes.sizeBytes} bytes), exceeding Claude Code's 4 MiB hard limit. Claude Code skips files over 4 MiB entirely. Split large documentation out into separate reference files.`,
        harness: 'claude',
        path: target.filePath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    if (readRes.status !== 'ok') continue;
    if (checkCorruptNul(target.filePath, readRes, 'claude')) continue;
    checkCollapsedMarkdown(target.filePath, readRes, 'claude');

    const lineCount = readRes.lineCount;
    if (lineCount > CLAUDE_MD_WARN_LINES) {
      const countLabel = `${lineCount} lines`;
      pushItem({
        key: `instruction-size:claude-lines:${norm}`,
        kind: 'instruction-size',
        severity: 'warn',
        title: `${target.label} exceeds ${CLAUDE_MD_WARN_LINES} lines`,
        subtitle: countLabel,
        detail: `${target.filePath} has ${countLabel} (recommended <= ${CLAUDE_MD_WARN_LINES} lines). Longer CLAUDE.md files suffer documented instruction adherence drops in Claude Code. Move detailed reference material into @imported docs or .claude/rules/*.md files.`,
        harness: 'claude',
        path: target.filePath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    }
  }

  // Helper to flag > 40,000 chars on subdir CLAUDE.md, .claude/rules/*.md, and @imported files
  const checkFortyKCharLimit = (filePath, readRes, kindLabel) => {
    if (!readRes) return;
    const norm = normalizeFsPath(filePath);
    if (readRes.status === 'exceeds-hard-limit') {
      pushItem({
        key: `instruction-size:claude-4mb:${norm}`,
        kind: 'instruction-size',
        severity: 'error',
        title: `${path.basename(filePath)} exceeds 4 MiB limit (skipped by Claude Code)`,
        subtitle: `${formatBytes(readRes.sizeBytes)} > 4 MiB`,
        detail: `${filePath} is ${formatBytes(readRes.sizeBytes)}, exceeding Claude Code's 4 MiB hard limit. Claude Code skips files over 4 MiB entirely.`,
        harness: 'claude',
        path: filePath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
      return;
    }
    if (readRes.status !== 'ok') return;
    if (checkCorruptNul(filePath, readRes, 'claude')) return;
    const charLen = readRes.text.length;
    const exceeds40k = charLen > CLAUDE_SUB_RULE_MAX_CHARS || (readRes.truncatedRead && readRes.sizeBytes > CLAUDE_SUB_RULE_MAX_CHARS * 4);
    if (!exceeds40k) return;
    const charDisplay = readRes.truncatedRead ? `${charLen.toLocaleString('en-US')}+` : charLen.toLocaleString('en-US');
    pushItem({
      key: `instruction-size:claude-40k:${norm}`,
      kind: 'instruction-size',
      severity: 'warn',
      title: `${kindLabel} exceeds 40,000 chars (${path.basename(filePath)})`,
      subtitle: `${charDisplay} chars`,
      detail: `${filePath} is ${charDisplay} characters (over Claude Code's 40,000-char limit for subdirectory CLAUDE.md, .claude/rules/*.md, and @imported files). Content past 40,000 chars is truncated on 200K-context models (1M-context models allow ~150K–200K chars). Split into smaller focused files.`,
      harness: 'claude',
      path: filePath,
      sizeBytes: readRes.sizeBytes,
      actions: ['preview', 'open-config'],
    });
  };

  // Subdirectory CLAUDE.md files under cwd (one-shot: cache: false)
  const subdirClaudeFiles = cwd ? collectSubdirClaudeFiles(cwd) : [];
  for (const subClaudePath of subdirClaudeFiles) {
    const rr = readFileCached(subClaudePath, CLAUDE_MD_MAX_BYTES, { cache: false });
    if (rr.status === 'ok' && !rr.hasNul) {
      checkCollapsedMarkdown(subClaudePath, rr, 'claude');
    }
    checkFortyKCharLimit(subClaudePath, rr, 'Subdirectory CLAUDE.md');
  }

  // .claude/rules/*.md (workspace + global) & dangling symlinks in rule dirs
  const ruleDirs = [
    ...(cwd ? [path.join(cwd, '.claude', 'rules')] : []),
    ...(homeDir ? [path.join(homeDir, '.claude', 'rules')] : []),
  ];
  const seenRuleDir = new Set();
  for (const rDir of ruleDirs) {
    const normDir = normalizeFsPath(path.resolve(rDir));
    if (!normDir || seenRuleDir.has(normDir)) continue;
    seenRuleDir.add(normDir);

    const { files: ruleFiles, danglingSymlinks } = collectBoundedMarkdownAndDanglingSymlinks(rDir, {
      fileMatcher: (name) => name.toLowerCase().endsWith('.md'),
    });
    for (const rf of ruleFiles) {
      const rr = readFileCached(rf, CLAUDE_MD_MAX_BYTES, { cache: false });
      checkFortyKCharLimit(rf, rr, 'Claude rule');
    }
    for (const ds of danglingSymlinks) {
      const realParent = realpathSafe(path.dirname(ds.filePath));
      const canonicalLinkPath = realParent ? path.join(realParent, path.basename(ds.filePath)) : ds.filePath;
      const normLink = normalizeFsPath(canonicalLinkPath);
      pushItem({
        key: `instruction-hygiene:dangling-symlink:${normLink}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Dangling rule symlink: ${ds.name}`,
        subtitle: 'broken symlink',
        detail: `${ds.filePath} is a dangling symlink whose target no longer exists. Remove or relink it.`,
        harness: 'claude',
        path: ds.filePath,
        sizeBytes: 0,
        actions: ['open-config'],
      });
    }
  }

  // ── 3c. Claude auto-memory ~/.claude/projects/<project>/memory/MEMORY.md (>200 lines or >25 KB) ──
  if (homeDir) {
    const projectsRoot = path.join(homeDir, '.claude', 'projects');
    const projectsLocalRes = resolveLocalPathSafe(projectsRoot, { rejectProtectedAuth: false });
    const projectsLst =
      projectsLocalRes.ok && projectsLocalRes.isDirectory && isWithinAnyRoot(projectsLocalRes.path, homeOnlyRoots)
        ? lstatSafe(projectsRoot)
        : null;
    if (
      projectsLst &&
      !projectsLst.isSymbolicLink() &&
      projectsLst.isDirectory() &&
      verifyNoSymlinkSegments(path.resolve(projectsRoot))
    ) {
      let dh;
      try {
        dh = fs.opendirSync(projectsRoot);
        let count = 0;
        while (count < MAX_CLAUDE_PROJECTS_ENTRIES) {
          const entry = dh.readSync();
          if (entry === null) break;
          count++;
          if (entry.isSymbolicLink()) continue;
          const projDir = path.join(projectsRoot, entry.name);
          const projLst = lstatSafe(projDir);
          if (!projLst || projLst.isSymbolicLink() || !projLst.isDirectory()) continue;
          const memDir = path.join(projDir, 'memory');
          const memDirLst = lstatSafe(memDir);
          if (!memDirLst || memDirLst.isSymbolicLink() || !memDirLst.isDirectory()) continue;
          const memFile = path.join(memDir, 'MEMORY.md');
          const readRes = readFileCached(memFile, CLAUDE_MD_MAX_BYTES, { cache: false });
          if (readRes.status === 'exceeds-hard-limit') {
            pushItem({
              key: `instruction-size:claude-memory:${normalizeFsPath(memFile)}`,
              kind: 'instruction-size',
              severity: 'warn',
              title: `Claude auto-memory MEMORY.md exceeds 25 KB cap (${entry.name})`,
              subtitle: `${formatBytes(readRes.sizeBytes)} > 25 KB`,
              detail: `${memFile} is ${formatBytes(readRes.sizeBytes)}, exceeding Claude Code's 200-line / 25 KB auto-memory cap. Content past the cap is silently dropped on next load. Prune old entries or split into topic files.`,
              harness: 'claude',
              path: memFile,
              sizeBytes: readRes.sizeBytes,
              actions: ['open-config'],
            });
            continue;
          }
          if (readRes.status !== 'ok') continue;
          if (checkCorruptNul(memFile, readRes, 'claude')) continue;
          const lineCount = countTextLines(readRes.text);
          if (lineCount > CLAUDE_MEMORY_MAX_LINES || readRes.sizeBytes > CLAUDE_MEMORY_MAX_BYTES) {
            const reasons = [];
            if (lineCount > CLAUDE_MEMORY_MAX_LINES) reasons.push(`${lineCount} lines (cap ${CLAUDE_MEMORY_MAX_LINES})`);
            if (readRes.sizeBytes > CLAUDE_MEMORY_MAX_BYTES) {
              reasons.push(`${formatBytes(readRes.sizeBytes)} (cap 25 KB)`);
            }
            pushItem({
              key: `instruction-size:claude-memory:${normalizeFsPath(memFile)}`,
              kind: 'instruction-size',
              severity: 'warn',
              title: `Claude auto-memory MEMORY.md exceeds cap (${entry.name})`,
              subtitle: reasons.join(' · '),
              detail: `${memFile} exceeds Claude Code's auto-memory limit (${CLAUDE_MEMORY_MAX_LINES} lines / 25 KB): ${reasons.join(', ')}. Content past the cap is silently dropped on next load. Prune stale notes or move details into linked topic files.`,
              harness: 'claude',
              path: memFile,
              sizeBytes: readRes.sizeBytes,
              actions: ['preview', 'open-config'],
            });
          }
        }
      } catch {
        // Ignore unreadable projects dir
      } finally {
        if (dh) {
          try {
            dh.closeSync();
          } catch {}
        }
      }
    }
  }

  // ── 4a. Validate @imports in CLAUDE.md (root, ancestor, nested) & AGENTS.md ──
  const importRootSpecs = [
    ...(homeDir ? [{ filePath: path.join(homeDir, '.claude', 'CLAUDE.md'), isClaude: true, extraRoot: null }] : []),
    ...(cwd
      ? [
          { filePath: path.join(cwd, 'CLAUDE.md'), isClaude: true, extraRoot: null },
          { filePath: path.join(cwd, '.claude', 'CLAUDE.md'), isClaude: true, extraRoot: null },
          { filePath: path.join(cwd, 'CLAUDE.local.md'), isClaude: true, extraRoot: null },
          { filePath: path.join(cwd, 'AGENTS.md'), isClaude: false, extraRoot: null },
          { filePath: path.join(cwd, 'AGENTS.override.md'), isClaude: false, extraRoot: null },
        ]
      : []),
    ...existingShadowClaudeCandidates
      .filter((c) => c.isAncestor && !c.isSymlink)
      .map((c) => ({ filePath: c.filePath, isClaude: true, extraRoot: c.ancDir || path.dirname(c.filePath) })),
    ...subdirClaudeFiles.map((p) => ({ filePath: p, isClaude: true, extraRoot: null })),
  ];

  const seenImportRoots = new Set();
  for (const rootSpec of importRootSpecs) {
    const rootAllowed = rootSpec.extraRoot
      ? withResolvedRoot(allowedRoots, rootSpec.extraRoot)
      : allowedRoots;
    const rootLocalRes = resolveLocalPathSafe(rootSpec.filePath, { rejectProtectedAuth: true });
    if (!rootLocalRes.ok || !rootLocalRes.isFile || !rootLocalRes.path) continue;
    if (!isWithinAnyRoot(rootLocalRes.path, rootAllowed)) continue;
    const normRoot = normalizeFsPath(rootLocalRes.path);
    if (!normRoot || seenImportRoots.has(normRoot)) continue;

    // Read resolved regular target path so contained symlinked workspace docs are validated too
    const rootRead = readFileCached(rootLocalRes.path, CLAUDE_MD_MAX_BYTES, { allowedRoots: rootAllowed });
    if (rootRead.status !== 'ok' || rootRead.hasNul) continue;
    seenImportRoots.add(normRoot);

    let visitCount = 0;
    let probeCount = 0;
    const rootProbeCache = new Map();

    const walkImports = (sourcePath, sourceText, depth, stackSet) => {
      const found = extractAtImportsFromMarkdown(sourceText);
      const sourceDirNorm = normalizeFsPath(path.dirname(sourcePath));
      for (const imp of found) {
        if (visitCount >= MAX_IMPORT_VISITS_PER_ROOT) break;
        visitCount++;

        const resolved = resolveImportCandidatePath(imp.spec, sourcePath, homeDir);
        if (resolved.reason === 'remote-unc') {
          pushItem({
            key: `instruction-hygiene:import-remote:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import escapes allowed roots (remote/UNC path): ${imp.raw}`,
            subtitle: `remote path · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which targets a remote/UNC network path outside allowed local roots.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (!resolved.ok || !resolved.rawTargetPath) {
          pushItem({
            key: `instruction-hygiene:import-unresolved:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import: ${imp.raw}`,
            subtitle: `line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) references ${imp.raw}, which cannot be resolved without a home directory.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }

        const effectiveRoots = resolved.homeScoped ? homeOnlyRoots : rootAllowed;
        const probeKey = `${sourceDirNorm}\0${imp.spec}`;
        let contained;
        if (rootProbeCache.has(probeKey)) {
          contained = rootProbeCache.get(probeKey);
        } else {
          if (probeCount >= MAX_IMPORT_PROBES) break;
          probeCount++;
          contained = resolveContainedImportTarget(
            resolved.rawTargetPath,
            effectiveRoots,
            resolved.targetPath,
            resolved.isAbsolute,
            resolved.baseDir,
            resolved.relSpec
          );
          rootProbeCache.set(probeKey, contained);
        }
        if (contained.status === 'inaccessible') {
          // EACCES/EPERM: do not falsely claim target does not exist on disk
          continue;
        }
        if (contained.status === 'remote-unc' || contained.status === 'escape') {
          pushItem({
            key: `instruction-hygiene:import-escape:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import escapes allowed roots: ${imp.raw}`,
            subtitle: `outside root · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which resolves outside allowed workspace/home roots. Keep @imports within the repository or home directory.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status === 'missing') {
          pushItem({
            key: `instruction-hygiene:import-missing:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import (target not found): ${imp.raw}`,
            subtitle: `missing · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, but the target file does not exist on disk.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status === 'dangling') {
          pushItem({
            key: `instruction-hygiene:import-dangling:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import (dangling symlink): ${imp.raw}`,
            subtitle: `dangling symlink · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which is a dangling symlink whose target does not exist.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status === 'symlink-escape') {
          pushItem({
            key: `instruction-hygiene:import-sym-escape:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `@import symlink escapes allowed roots: ${imp.raw}`,
            subtitle: `symlink escape · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, whose symlink target (or ancestor directory symlink) resolves outside allowed workspace/home roots.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }
        if (contained.status !== 'ok' || !contained.realPath) {
          pushItem({
            key: `instruction-hygiene:import-nonfile:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Broken @import (not a file): ${imp.raw}`,
            subtitle: `line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, which does not resolve to a regular file.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }

        const targetRealPath = contained.realPath;
        const canonicalTarget = normalizeFsPath(targetRealPath);
        if (stackSet.has(canonicalTarget)) {
          pushItem({
            key: `instruction-hygiene:import-cycle:${normalizeFsPath(sourcePath)}:${canonicalTarget}`,
            kind: 'instruction-hygiene',
            severity: 'warn',
            title: `Circular @import cycle detected: ${imp.raw}`,
            subtitle: `cycle · line ${imp.line}`,
            detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw}, creating a circular @import cycle. Break the cycle so harnesses load instructions deterministically.`,
            harness: rootSpec.isClaude ? 'claude' : null,
            path: sourcePath,
            sizeBytes: 0,
            actions: ['preview', 'open-config'],
          });
          continue;
        }

        const nextDepth = depth + 1;
        if (nextDepth > CLAUDE_IMPORT_MAX_HOPS) {
          // Enforce traversal safety bound on all roots, but emit Claude's 5-hop warning only on Claude roots
          if (rootSpec.isClaude) {
            pushItem({
              key: `instruction-hygiene:import-depth:${normalizeFsPath(sourcePath)}:${imp.line}:${imp.spec}`,
              kind: 'instruction-hygiene',
              severity: 'warn',
              title: `@import exceeds Claude Code 5-hop depth limit: ${imp.raw}`,
              subtitle: `hop ${nextDepth} > ${CLAUDE_IMPORT_MAX_HOPS}`,
              detail: `${sourcePath} (line ${imp.line}) imports ${imp.raw} at hop ${nextDepth}, exceeding Claude Code's maximum 5-hop @import recursion depth. Flatten the import chain so files are reachable within 5 hops.`,
              harness: 'claude',
              path: sourcePath,
              sizeBytes: 0,
              actions: ['preview', 'open-config'],
            });
          }
          continue;
        }

        const targetRead = readFileCached(targetRealPath, CLAUDE_MD_MAX_BYTES);
        if (rootSpec.isClaude) {
          checkFortyKCharLimit(targetRealPath, targetRead, '@import file');
        } else if (targetRead.status === 'ok') {
          checkCorruptNul(targetRealPath, targetRead, null);
        }

        if (targetRead.status === 'ok' && !targetRead.hasNul) {
          const nextStack = new Set(stackSet);
          nextStack.add(canonicalTarget);
          walkImports(targetRealPath, targetRead.text, nextDepth, nextStack);
        }
      }
    };

    walkImports(rootLocalRes.path, rootRead.text, 0, new Set([normRoot]));
  }

  // ── 4b & 5. Skill directories: dangling symlinks, SKILL.md >500 body lines, frontmatter & integrity ──
  const skillRoots = [];
  if (homeDir) {
    skillRoots.push(
      path.join(homeDir, '.agents', 'skills'),
      path.join(homeDir, '.claude', 'skills'),
      path.join(homeDir, '.codex', 'skills'),
      path.join(homeDir, '.gemini', 'skills'),
      ...(xdgConfigHome ? [path.join(xdgConfigHome, 'opencode', 'skills')] : []),
      path.join(homeDir, '.config', 'opencode', 'skills')
    );
  }
  if (cwd) {
    skillRoots.push(
      path.join(cwd, '.agents', 'skills'),
      path.join(cwd, '.claude', 'skills'),
      path.join(cwd, '.codex', 'skills'),
      path.join(cwd, '.gemini', 'skills'),
      path.join(cwd, '.opencode', 'skills')
    );
  }

  const discoveredSkillFiles = [];
  const seenSkillRoot = new Set();
  for (const sRoot of skillRoots) {
    const normRoot = normalizeFsPath(path.resolve(sRoot));
    if (!normRoot || seenSkillRoot.has(normRoot)) continue;
    seenSkillRoot.add(normRoot);

    const { files: skillMds, danglingSymlinks } = collectBoundedMarkdownAndDanglingSymlinks(sRoot, {
      maxDepth: 3,
      maxEntries: MAX_RULES_WALK_ENTRIES,
      fileMatcher: (name) => name === 'SKILL.md',
    });
    discoveredSkillFiles.push(...skillMds);

    for (const ds of danglingSymlinks) {
      const realParent = realpathSafe(path.dirname(ds.filePath));
      const canonicalLinkPath = realParent ? path.join(realParent, path.basename(ds.filePath)) : ds.filePath;
      const normLink = normalizeFsPath(canonicalLinkPath);
      let rawLinkTarget = null;
      try {
        rawLinkTarget = fs.readlinkSync(ds.filePath);
      } catch {
        rawLinkTarget = null;
      }
      const displayTarget = rawLinkTarget
        ? formatSymlinkTargetDisplay(rawLinkTarget, homeDir, path.dirname(ds.filePath))
        : null;
      const isLoop = ds.reason === 'loop';
      const targetNote = displayTarget
        ? isLoop
          ? ` (cycles via ${displayTarget})`
          : ` (points to missing target ${displayTarget})`
        : isLoop
          ? ''
          : ' (target does not exist)';
      const detail = isLoop
        ? `${ds.filePath} is a circular symlink loop or exceeds max symlink depth${targetNote}. Break the symlink cycle or replace it with a valid target.`
        : `${ds.filePath} is a dangling skill symlink${targetNote}. Remove the broken symlink or recreate/relink its target.`;
      pushItem({
        key: `instruction-hygiene:dangling-symlink:${normLink}`,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Dangling skill symlink: ${ds.name}`,
        subtitle: isLoop ? 'symlink loop' : 'broken symlink',
        detail,
        harness: null,
        path: ds.filePath,
        symlinkTarget: displayTarget,
        sizeBytes: 0,
        actions: ['open-config'],
      });
    }
  }

  // Also include any regular SKILL.md paths reported by ecosystem scan (if inside allowed roots)
  for (const sk of Array.isArray(opts.ecosystem?.skills) ? opts.ecosystem.skills : []) {
    const skPaths = Array.isArray(sk?.paths) ? sk.paths : sk?.path ? [sk.path] : [];
    for (const p of skPaths) {
      if (typeof p === 'string' && path.basename(p) === 'SKILL.md' && isWithinAnyRoot(p, allowedRoots)) {
        discoveredSkillFiles.push(p);
      }
    }
  }

  const seenSkillFile = new Set();
  for (const skillPath of discoveredSkillFiles) {
    const normSkill = normalizeFsPath(skillPath);
    if (!normSkill || seenSkillFile.has(normSkill)) continue;
    seenSkillFile.add(normSkill);

    // Do NOT apply Claude's 4 MiB skip cap to SKILL.md; stream exact line counts up to 4 MiB (cache: false)
    const readRes = readFileCached(skillPath, null, { cache: false, countExactLines: true });
    if (readRes.status !== 'ok') continue;
    if (checkCorruptNul(skillPath, readRes, null)) continue;
    checkCollapsedMarkdown(skillPath, readRes, null);

    const skillDirName = path.basename(path.dirname(skillPath)) || 'skill';
    const fm = inspectSkillFrontmatter(readRes.text, {
      truncatedRead: readRes.truncatedRead,
      totalFileLines: readRes.lineCount,
    });

    if (fm.hasBomBeforeFrontmatter) {
      pushItem({
        key: `instruction-hygiene:skill-bom:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `SKILL.md has UTF-8 BOM before frontmatter (${skillDirName})`,
        subtitle: 'UTF-8 BOM',
        detail: `${skillPath} starts with a UTF-8 BOM (\\uFEFF) before the opening --- YAML frontmatter delimiter. Strict frontmatter parsers fail to recognize BOM-prefixed headers. Re-save as UTF-8 without BOM.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    }

    if (fm.truncatedFrontmatter) {
      pushItem({
        key: `instruction-hygiene:skill-truncated-fm:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'info',
        title: `SKILL.md frontmatter exceeds 512 KiB inspection cap (${skillDirName})`,
        subtitle: 'scan capped',
        detail: `${skillPath} opens YAML frontmatter with ---, but no closing --- appeared within the 512 KiB bounded inspection window (file is ${formatBytes(readRes.sizeBytes)}). Verify frontmatter closes cleanly.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['open-config'],
      });
    } else if (fm.missingClosing) {
      pushItem({
        key: `instruction-hygiene:skill-unclosed-fm:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `SKILL.md frontmatter missing closing --- (${skillDirName})`,
        subtitle: 'unclosed frontmatter',
        detail: `${skillPath} opens YAML frontmatter with --- but has no closing --- delimiter. Harnesses will fail to parse skill metadata and instructions.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    } else if (fm.missingKeys.length > 0) {
      const missingList = fm.missingKeys.join(', ');
      pushItem({
        key: `instruction-hygiene:skill-missing-keys:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `SKILL.md missing required frontmatter key(s): ${missingList} (${skillDirName})`,
        subtitle: `missing ${missingList}`,
        detail: `${skillPath} ${fm.missingFrontmatter ? 'lacks YAML frontmatter and is' : 'is'} missing required agentskills.io frontmatter key(s): ${missingList}. Add valid --- frontmatter with both name and description.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    }

    if (!fm.missingClosing && !fm.truncatedFrontmatter && fm.bodyLines > SKILL_MD_BODY_MAX_LINES) {
      const lineCountStr = readRes.lineCountCapped ? `${fm.bodyLines}+ body lines` : `${fm.bodyLines} body lines`;
      const capSuffix = readRes.lineCountCapped ? ' (line count capped at 4 MiB scan limit)' : '';
      pushItem({
        key: `instruction-size:skill-body-lines:${normSkill}`,
        kind: 'instruction-size',
        severity: 'warn',
        title: `SKILL.md body exceeds ${SKILL_MD_BODY_MAX_LINES} lines (${skillDirName})`,
        subtitle: lineCountStr,
        detail: `${skillPath} has ${lineCountStr}${capSuffix} after YAML frontmatter (exceeding the agentskills.io guideline of <= ${SKILL_MD_BODY_MAX_LINES} lines). Keep SKILL.md concise and move deep reference material into supporting files.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    } else if (!fm.missingClosing && !fm.truncatedFrontmatter && readRes.lineCountCapped) {
      pushItem({
        key: `instruction-size:skill-scan-capped:${normSkill}`,
        kind: 'instruction-size',
        severity: 'info',
        title: `SKILL.md line count scan capped (${skillDirName})`,
        subtitle: `${fm.bodyLines}+ lines (scan capped)`,
        detail: `${skillPath} (${formatBytes(readRes.sizeBytes)}) exceeds the 4 MiB streaming line-count scan cap (${fm.bodyLines}+ body lines scanned). Review file length manually against the 500-line agentskills.io guideline.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['open-config'],
      });
    }
  }

  return { items };
}

/**
 * Return installed harnesses that declare a native `doctorAction` command (e.g. `claude doctor`, `goose info -v`).
 */
export function getBatchNativeDoctorTargets(harnesses = []) {
  const targets = [];
  for (const h of harnesses || []) {
    if (!h || !h.installed || !h.doctorAction?.cmd) continue;
    const args = Array.isArray(h.doctorAction.args) ? h.doctorAction.args : [];
    const doctorAction = {
      label: h.doctorAction.label || [h.doctorAction.cmd, ...args].join(' '),
      cmd: h.doctorAction.cmd,
      args,
    };
    targets.push({
      id: h.id,
      name: h.name || h.id,
      doctorAction,
      harness: h,
    });
  }
  return targets;
}

// Read literal PATH settings without executing startup files. Only marked lines
// establish that hm's fix is saved. Other literal prepends still count as duplicates.
function readShellPathSettings(home, shell) {
  const saved = { managed: [], other: [], complete: false };
  if (!home) return saved;
  const name = path.basename(shell || '');
  if (name === 'fish') {
    // fish_add_path skips entries already present, so only hm's own conf.d files matter.
    for (const conf of ['harness-mgr.fish', 'harness-manager.fish']) {
      const text = readTextFileBoundedSafe(path.join(home, '.config', 'fish', 'conf.d', conf));
      for (const line of (text || '').split(/\r?\n/)) {
        const added = /^fish_add_path '((?:[^'\\]|\\[\\'])+)'$/.exec(line);
        if (added) saved.managed.push(added[1].replace(/\\([\\'])/g, '$1'));
      }
    }
    return saved;
  }
  const profilesByShell = { bash: ['.bashrc'], zsh: ['.zshrc'], sh: ['.profile'], dash: ['.profile'] };
  const profiles = Object.hasOwn(profilesByShell, name) ? [...profilesByShell[name]] : [];
  if (!name) profiles.push('.profile', '.bashrc', '.zshrc');
  if (name === 'bash') {
    // A Bash login shell reads only the first of these; ~/.profile is active when
    // neither exists or when the one that exists sources it.
    const login = ['.bash_profile', '.bash_login'].find((file) => fs.existsSync(path.join(home, file)));
    const loginText = login ? readTextFileBoundedSafe(path.join(home, login)) || '' : null;
    const sourcesProfile = /^\s*(?:[^#\n]*[\s;&|])?(?:\.|source)\s+["']?(?:~|\$HOME|\$\{HOME\})\/\.profile\b/m;
    if (loginText === null || sourcesProfile.test(loginText)) profiles.unshift('.profile');
  }
  for (const profile of profiles) {
    const text = readTextFileBoundedSafe(path.join(home, profile));
    if (!text) continue;
    const lines = text.split(/\r?\n/);
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i].trim();
      if (!/^(?:export\s+)?PATH=/.test(line)) continue;
      const marked = /^# (?:Added by harness-mgr \(hm\)|harness-mgr)$/.test(lines[i - 1]?.trim() || '');
      const prepend = /^export PATH='((?:[^']|'\\'')+)':"\$PATH"$/.exec(line);
      const quoted = /^export PATH="(\/[^":$`\\]*):\$PATH"$/.exec(line);
      if (prepend || quoted) {
        const dir = prepend ? prepend[1].replaceAll("'\\''", "'") : quoted[1];
        (marked ? saved.managed : saved.other).push(dir);
        continue;
      }
      saved.complete = false;
      if (/\$PATH\b|\$\{PATH\}/.test(line)) continue;
      saved.managed = [];
      saved.other = [];
      const literal = /^export PATH=(?:'([^']*)'|"([^"$`\\]*)")$/.exec(line);
      if (marked && literal) {
        saved.managed = (literal[1] ?? literal[2]).split(':');
        saved.complete = true;
      }
    }
  }
  return saved;
}

function markPersistedPathFixes(items, { platform, env, homeDir, readUserPath }) {
  const findings = items.filter((it) => it.kind === 'path' || it.kind === 'lsp-off-path' ||
    (it.kind === 'path-hygiene' && ['dead', 'duplicates'].includes(it.hygieneKind)));
  if (!findings.length) return;
  const win = platform === 'win32';
  const key = (dir) => win
    ? path.win32.normalize(dir).replace(/\\$/, '').toLowerCase()
    : path.posix.normalize(dir).replace(/\/$/, '');
  let userDirs;
  let otherDirs;
  let complete;
  if (win) {
    try {
      if (!readUserPath) return;
      const record = readUserPath();
      if (typeof record?.value !== 'string') return;
      userDirs = windowsUserPathEntries(record, env);
      complete = true;
      otherDirs = windowsUserPathEntries({ value: record.machine || '', kind: 'ExpandString' }, env);
    } catch {
      return; // An unavailable registry is not evidence of an applied fix.
    }
  } else {
    const saved = readShellPathSettings(homeDir, env.SHELL);
    userDirs = saved.managed;
    otherDirs = saved.other;
    complete = saved.complete;
    if (!userDirs.length && !complete) return;
  }

  const userKeys = new Set(userDirs.map(key));
  const counts = new Map();
  for (const dir of [...userDirs, ...otherDirs]) {
    const k = key(dir);
    counts.set(k, (counts.get(k) || 0) + 1);
  }
  // New Windows processes get Machine PATH plus User PATH, so either one puts a binary on PATH.
  const allKeys = win ? new Set(counts.keys()) : userKeys;
  for (const item of findings) {
    if (item.kind === 'path-hygiene') {
      const fixed = item.dirs.every((dir) => {
        const count = counts.get(key(dir)) || 0;
        // A POSIX managed export prepends to inherited PATH (/etc/profile and other
        // startup files), so a partial parse cannot show that a finding is gone.
        if (!complete) return false;
        return item.hygieneKind === 'duplicates' ? count <= 1 : count === 0;
      });
      if (!fixed) continue;
    } else if (!item.addPathDir || !allKeys.has(key(item.addPathDir))) {
      continue;
    }
    item.kind = 'path-pending-restart';
    item.severity = 'info';
    item.subtitle = 'pending shell restart';
    item.title += ' (pending shell restart)';
    item.detail += ' Open a new terminal to load the saved PATH.';
    item.actions = [];
  }
}

/**
 * Unified Diagnostics Collector combining harness install health, config syntax,
 * ecosystem MCP/LSP health, cache bloat, stale lockfiles, PATH hygiene, toolchains, and auth presence.
 */
export function runDoctorDiagnostics({
  harnesses = [],
  artifacts = [],
  ecosystem = null,
  desktopInfo = null,
  detectDesktopApps = false,
  homeDir,
  cwd,
  appDataDir,
  localAppDataDir,
  xdgDataHome,
  xdgConfigHome,
  pathEnv,
  pathExt,
  env,
  platform,
  hmInstallDir,
  readUserPath,
  cacheThresholdBytes = DEFAULT_CACHE_BLOAT_BYTES,
  stateBloatThresholdBytes,
  stateBloatErrorBytes,
  codexTurnDiffRefThreshold,
  stateProbeMaxDepth,
  stateProbeMaxEntries,
  lstatSync,
  configFiles,
} = {}) {
  const items = [];
  const isDefaultHomeDir = homeDir === undefined;
  const effectiveHomeDir =
    homeDir === undefined
      ? Array.isArray(configFiles)
        ? null
        : os.homedir()
      : typeof homeDir === 'string' && homeDir.trim()
        ? homeDir.trim()
        : null;
  const effectiveCwd =
    cwd === undefined
      ? Array.isArray(configFiles)
        ? null
        : process.cwd()
      : typeof cwd === 'string' && cwd.trim()
        ? cwd
        : null;

  // 1. Existing harness health checks
  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.health === 'needs-repair') {
      items.push({
        key: `repair:${h.id}`,
        kind: 'repair',
        severity: 'error',
        title: `${h.name || h.id} needs repair`,
        subtitle: h.repairAction?.label || 'manual',
        detail: h.healthNote || 'Run repair command',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: ['repair', ...(h.doctorAction ? ['native-doctor'] : [])],
      });
    }
    if (h.installed && !h.inPath && h.addToPathAction) {
      const addPathDir = h.activeDir || h.addToPathAction.dir || (h.activePath ? path.dirname(h.activePath) : null);
      items.push({
        key: `path:${h.id}`,
        kind: 'path',
        severity: 'warn',
        title: `${h.name || h.id} missing from PATH`,
        subtitle: 'off PATH',
        detail: addPathDir || h.activePath || 'Binary directory is missing from PATH',
        harness: h,
        path: h.activePath || addPathDir || null,
        addPathDir,
        sizeBytes: 0,
        actions: ['add-path'],
      });
    }
    if (h.installed && Array.isArray(h.duplicates) && h.duplicates.length > 0) {
      for (const d of h.duplicates) {
        items.push({
          key: `dup:${h.id}:${d.path}`,
          kind: 'duplicate',
          severity: 'warn',
          title: `${h.name || h.id} · ${d.source}`,
          subtitle: d.sizeBytes ? formatBytes(d.sizeBytes) : d.reason || 'duplicate',
          detail: `${d.reason || 'duplicate install'} — ${d.path}${d.version ? ` (v${d.version})` : ''}`,
          harness: h,
          duplicate: d,
          path: d.path || null,
          sizeBytes: Number(d.sizeBytes || 0),
          actions: ['dedupe', 'remove-dup'],
        });
      }
    }
    if (h.installed && h.archMismatch) {
      const isIncompatible = h.archStatus === 'incompatible';
      items.push({
        key: `arch:${h.id}`,
        kind: 'arch',
        severity: isIncompatible ? 'error' : 'warn',
        title: `${h.name || h.id} · ${h.arch} on ${h.hostArch}`,
        subtitle: isIncompatible
          ? 'incompatible'
          : h.fixArchAction?.available
            ? 'fixable'
            : 'emulated',
        detail:
          h.archNote ||
          (isIncompatible
            ? `Incompatible ${h.arch} binary cannot run on ${h.hostArch} host`
            : `Running ${h.arch} binary on ${h.hostArch} host`),
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: h.fixArchAction?.cmd ? ['fix-arch'] : [],
      });
    }
    if (h.shimOnly) {
      items.push({
        key: `shim:${h.id}`,
        kind: 'shim',
        severity: 'info',
        title: `${h.name || h.id} (VS Code shim)`,
        subtitle: 'not installed',
        detail: h.activePath || 'Shim only',
        harness: h,
        path: h.activePath || null,
        sizeBytes: 0,
        actions: [],
      });
    }
  }

  if (detectDesktopApps) {
    for (const app of desktopInfo?.installed || []) {
      if (app?.archMismatch) {
        const isIncompatible = app.archStatus === 'incompatible';
        items.push({
          key: `arch-app:${app.id}`,
          kind: 'arch',
          severity: isIncompatible ? 'error' : 'warn',
          title: `${app.name} · ${app.arch} on ${app.hostArch}`,
          subtitle: isIncompatible ? 'incompatible' : 'emulated',
          detail: isIncompatible
            ? `Desktop app binary (${app.arch}) is incompatible with ${app.hostArch} host`
            : app.arm64Note || `Desktop app is ${app.arch} on ${app.hostArch} host`,
          harness: null,
          desktopApp: app,
          path: app.installPath || null,
          sizeBytes: 0,
          actions: [],
        });
      }
    }
  }

  for (const a of artifacts || []) {
    if (!a || typeof a !== 'object') continue;
    items.push({
      key: `art:${a.path}`,
      kind: 'artifact',
      severity: a.type === 'broken-dir' ? 'warn' : 'info',
      title: a.name || path.basename(a.path || 'artifact'),
      subtitle: formatBytes(a.sizeBytes || 0),
      detail: a.path || '',
      harness: null,
      artifact: a,
      path: a.path || null,
      sizeBytes: Number(a.sizeBytes || 0),
      actions: ['clean-artifact'],
    });
  }

  // 1b. Zero-spawn npm 11.20+ allowScripts stale-pin / blocked-postinstall hygiene (#363)
  const npmAllowScripts = checkNpmAllowScriptsHygiene(harnesses);
  items.push(...npmAllowScripts.items);

  // 2. Config syntax validation (global + project-scoped workspace configs)
  const configSyntax = validateConfigSyntax({
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    localAppDataDir,
    xdgConfigHome,
    env,
    platform,
    cwd: effectiveCwd,
    files: configFiles,
  });
  for (const cfg of configSyntax) {
    const baseName = path.basename(cfg.filePath);
    const scopeSuffix = cfg.scope === 'project' ? ' · project' : '';
    if (cfg.valid === true) {
      if (Array.isArray(cfg.warnings) && cfg.warnings.length > 0) {
        const firstWarn = cfg.warnings[0];
        const isWinTomlBackslash =
          cfg.format === 'toml' && /unescaped windows backslash/i.test(String(firstWarn?.message || ''));
        items.push({
          key: `config-syntax-warn:${cfg.harness}:${cfg.filePath}`,
          kind: 'config-syntax',
          severity: 'warn',
          title: `${cfg.format.toUpperCase()} warning: ${baseName} (${cfg.harness}${scopeSuffix})`,
          subtitle: firstWarn.line ? `line ${firstWarn.line}` : cfg.format.toUpperCase(),
          detail: `${firstWarn.message}${firstWarn.line ? ` (line ${firstWarn.line})` : ''}`,
          harness: cfg.harness,
          path: cfg.filePath,
          sizeBytes: 0,
          configResult: cfg,
          ...(isWinTomlBackslash ? { winTomlBackslash: true } : {}),
          actions: isWinTomlBackslash ? ['fix-mcp-windows', 'preview', 'open-config'] : ['preview', 'open-config'],
        });
      }
      continue;
    }
    if (cfg.status === 'skipped') {
      const limitLabel = formatLimitBytes(cfg.maxBytes ?? MAX_CONFIG_VALIDATION_BYTES);
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'info',
        title: `Skipped (>${limitLabel}): ${baseName} (${cfg.harness}${scopeSuffix})`,
        subtitle: `>${limitLabel}`,
        detail: cfg.errorMessage || `Skipped (>${limitLabel} validation limit)`,
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: Number(cfg.sizeBytes || 0),
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    if (cfg.status === 'unreadable') {
      items.push({
        key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
        kind: 'config-syntax',
        severity: 'warn',
        title: `Unreadable ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness}${scopeSuffix})`,
        subtitle: 'unreadable',
        detail: cfg.errorMessage || 'Unable to read config file',
        harness: cfg.harness,
        path: cfg.filePath,
        sizeBytes: 0,
        configResult: cfg,
        actions: ['preview', 'open-config'],
      });
      continue;
    }
    const isWinTomlBackslash =
      cfg.format === 'toml' && /unescaped windows backslash/i.test(String(cfg.errorMessage || ''));
    items.push({
      key: `config-syntax:${cfg.harness}:${cfg.filePath}`,
      kind: 'config-syntax',
      severity: 'error',
      title: `Invalid ${cfg.format.toUpperCase()}: ${baseName} (${cfg.harness}${scopeSuffix})`,
      subtitle: cfg.errorLine ? `line ${cfg.errorLine}` : cfg.format.toUpperCase(),
      detail: `${cfg.errorMessage || 'Syntax error'}${cfg.errorLine ? ` (line ${cfg.errorLine})` : ''}`,
      harness: cfg.harness,
      path: cfg.filePath,
      sizeBytes: 0,
      configResult: cfg,
      ...(isWinTomlBackslash ? { winTomlBackslash: true } : {}),
      actions: isWinTomlBackslash ? ['fix-mcp-windows', 'preview', 'open-config'] : ['preview', 'open-config'],
    });
  }

  // 2b. Config security: plaintext secrets, risky workspace approvals & POSIX auth file permissions (#158)
  const configSecurity = checkConfigSecurity({
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: effectiveCwd,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    env,
    platform,
    files: configFiles,
    lstatSync,
  });
  items.push(...configSecurity.items);

  // 3. Ecosystem health (MCP, Windows MCP hygiene, LSP, Hooks & Skills)
  const ecosystemHealth = checkEcosystemHealth(ecosystem || {}, {
    platform,
    homeDir: effectiveHomeDir,
    cwd: effectiveCwd,
    appDataDir,
  });
  items.push(...ecosystemHealth.items);

  // 3b. Cross-harness instruction precedence, length/truncation caps, @imports & file integrity (#152)
  const instructionHygiene = checkInstructionAndRulesHygiene({
    harnesses,
    ecosystem,
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: effectiveCwd,
    xdgConfigHome,
    env,
    platform,
  });
  const existingDanglingKeys = new Set(
    items
      .filter((it) => typeof it?.key === 'string' && it.key.startsWith('instruction-hygiene:dangling-symlink:'))
      .map((it) => it.key)
  );
  for (const it of instructionHygiene.items) {
    if (typeof it?.key === 'string' && existingDanglingKeys.has(it.key)) continue;
    items.push(it);
  }

  // 3c. Startup rules budget, deprecated .cursorrules, duplicate paragraphs & Git .gitignore leaks (#288)
  if (effectiveCwd) {
    const existingKeys = new Set(items.map((it) => it?.key).filter(Boolean));
    const rulesBudget = auditRulesBudget({
      homeDir: effectiveHomeDir,
      cwd: effectiveCwd,
      includeGlobal: Boolean(effectiveHomeDir),
    });
    for (const dep of rulesBudget.deprecatedRules) {
      const k = `instruction-hygiene:deprecated-cursorrules:${normalizeFsPath(dep.path)}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        key: k,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Deprecated legacy ${dep.fileName}`,
        subtitle: 'deprecated',
        detail: `${dep.path} uses the deprecated legacy .cursorrules format. Migrate to .cursor/rules/*.mdc with YAML frontmatter (description, globs, alwaysApply).`,
        harness: 'cursor',
        path: dep.path,
        sizeBytes: 0,
        actions: ['preview', 'open-config'],
      });
    }
    for (const h of rulesBudget.harnesses) {
      if (h.status === 'ok') continue;
      const primary = h.files[0];
      const k = `instruction-size:startup-budget:${h.harnessId}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        key: k,
        kind: 'instruction-size',
        severity: h.status === 'error' ? 'error' : 'warn',
        title: `Startup instruction budget high for ${h.harness} (~${h.estimatedTokens} tokens)`,
        subtitle: `${h.totalFiles} file(s) · ~${h.estimatedTokens} tok`,
        detail: `${h.harness} loads ${h.totalFiles} startup instruction file(s) totaling ${h.totalLines} lines (${formatBytes(h.totalBytes)}, ~${h.estimatedTokens} tokens). Run \`hm rules --budget\` to inspect.`,
        harness: h.harnessId,
        path: primary?.path || null,
        sizeBytes: h.totalBytes,
        actions: primary?.path ? ['preview', 'open-config'] : [],
      });
    }
    for (const dup of rulesBudget.duplicateParagraphs.slice(0, 5)) {
      const k = `instruction-hygiene:duplicate-paragraph:${dup.hash}`;
      if (existingKeys.has(k)) continue;
      existingKeys.add(k);
      items.push({
        key: k,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Duplicate instruction paragraph (~${dup.estimatedTokens} tokens) across ${dup.files.length} files`,
        subtitle: dup.crossScope ? 'global & project' : 'multi-file',
        detail: `Duplicated paragraph (${dup.charLength} chars, ~${dup.estimatedTokens} tokens) appears in ${dup.files.join(', ')}. Deduplicate with @imports or shared AGENTS.md.`,
        harness: null,
        path: dup.files[0] || null,
        sizeBytes: dup.charLength,
        actions: dup.files[0] ? ['preview', 'open-config'] : [],
      });
    }
    const gitignoreLeaks = checkGitignoreLeaksSync(effectiveCwd);
    for (const it of gitignoreLeaks.items) {
      if (existingKeys.has(it.key)) continue;
      existingKeys.add(it.key);
      items.push(it);
    }
  }

  // 3d. Optional project manifest (`hm.json`) validation (#298)
  let projectManifest = null;
  if (effectiveCwd) {
    const manifestDiscovery = discoverProjectManifest(effectiveCwd, { platform });
    if (manifestDiscovery.found) {
      const existingKeys = new Set(items.map((it) => it?.key).filter(Boolean));
      const repoMcps = collectRepoMcpServersInChain(effectiveCwd, {
        topDir: manifestDiscovery.gitRoot || manifestDiscovery.projectRoot,
        projectRoot: manifestDiscovery.projectRoot,
      });
      // No ecosystem inventory is NOT a completed empty scan: user-scope MCP requirements are skipped, not missing.
      const hasEcosystemInventory = Array.isArray(ecosystem?.mcpServers);
      const manifestEval = evaluateProjectManifest({
        manifestResult: manifestDiscovery,
        cwd: effectiveCwd,
        harnesses,
        repoMcpServers: repoMcps,
        ecosystemMcpServers: hasEcosystemInventory ? ecosystem.mcpServers : [],
        skipUserMcpCheck: !hasEcosystemInventory,
        platform,
      });
      for (const it of manifestEval.items) {
        if (it?.key && existingKeys.has(it.key)) continue;
        if (it?.key) existingKeys.add(it.key);
        // Manifest-derived text is untrusted repo content: redact every display field before it is returned.
        for (const field of ['title', 'subtitle', 'detail', 'remediation', 'relPath', 'harness']) {
          if (typeof it[field] === 'string') it[field] = redactSensitiveOutput(it[field], effectiveHomeDir);
        }
        // `path` stays absolute like every other Doctor finding: secrets are redacted, the home prefix is kept.
        if (typeof it.path === 'string') it.path = redactSensitiveOutput(it.path);
        items.push(it);
      }
      projectManifest = {
        found: manifestEval.found,
        valid: manifestEval.valid,
        status: manifestEval.status,
        // The manifest directory name is repo-controlled: a credential-shaped name must not reach `--json`.
        path: typeof manifestEval.path === 'string' ? redactSensitiveOutput(manifestEval.path) : null,
        relPath:
          typeof manifestEval.relPath === 'string' ? redactSensitiveOutput(manifestEval.relPath, effectiveHomeDir) : null,
        hostChecksSkipped: Boolean(manifestEval.hostChecksSkipped),
        checks: manifestEval.checks,
        errors: (manifestDiscovery.errors || []).map((e) => redactSensitiveOutput(String(e ?? ''), effectiveHomeDir)),
      };
    }
  }

  // 4. Cache bloat, multi-GB harness state bloat & stale lockfiles (#157)
  const cacheAndLocks = checkCacheAndLocks(harnesses, {
    thresholdBytes: cacheThresholdBytes,
    stateBloatThresholdBytes,
    stateBloatErrorBytes,
    codexTurnDiffRefThreshold,
    stateProbeMaxDepth,
    stateProbeMaxEntries,
    homeDir: effectiveHomeDir,
    _isDefaultHomeDir: isDefaultHomeDir,
    cwd: effectiveCwd,
    appDataDir,
    localAppDataDir,
    xdgDataHome,
    xdgConfigHome,
    env,
  });
  items.push(...cacheAndLocks.items);

  // 5. PATH hygiene & toolchain readiness
  const pathAndTools = checkPathAndToolchains({ pathEnv, pathExt, env, platform });
  items.push(...pathAndTools.items);
  markPersistedPathFixes(items, {
    platform: platform || process.platform,
    env: env || process.env,
    homeDir: effectiveHomeDir,
    readUserPath: readUserPath ?? (IS_WIN && pathEnv === undefined && env === undefined
      ? () => readWindowsUserPath(resolveWindowsPowerShellExe())
      : null),
  });

  // 5b. Harness Manager (hm) PATH shadowing & cloud-synced git checkout hygiene (#256)
  // Pass raw pathEnv + cwd directly (NOT pre-filtered validDirs) so empty POSIX PATH entries (meaning $PWD)
  // and relative PATH entries are resolved accurately to absolute paths.
  const hmInstall = checkHmInstallHygiene({
    pathEnv,
    pathExt,
    env,
    platform,
    cwd: effectiveCwd,
    homeDir: effectiveHomeDir,
    localAppDataDir,
    xdgConfigHome,
    hmInstallDir,
    allowRepoRootFallback: pathEnv === undefined && env === undefined,
  });
  items.push(...hmInstall.items);

  // 6. Zero-leak auth presence, override conflicts & provider env overrides
  const authPresence = checkAuthPresence(harnesses, ecosystem, { env, homeDir: effectiveHomeDir });
  items.push(...authPresence.items);

  // Sort deterministically by severity, kind rank, then title
  items.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of items) {
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it);
    }
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }
  const byTier = summarizeFixTiers(items);

  const nativeDoctorTargets = getBatchNativeDoctorTargets(harnesses);
  const summary = {
    total: items.length,
    errors,
    warnings,
    info,
    configsChecked: configSyntax.filter((c) => c.valid !== null).length,
    configsInvalid: configSyntax.filter((c) => c.valid === false).length,
    configsSkipped: configSyntax.filter((c) => c.status === 'skipped' || c.status === 'unreadable').length,
    toolchainsReady: pathAndTools.toolchains.filter((t) => t.available).length,
    toolchainsTotal: pathAndTools.toolchains.length,
    deadPathDirs: pathAndTools.pathHygiene.deadDirs.length,
    duplicatePathDirs: pathAndTools.pathHygiene.duplicates.length,
    unprobedPathDirs: pathAndTools.pathHygiene.unprobedDirs.length,
    shadowedHmInstalls: hmInstall.shadowed.length,
    cloudSyncedHmGit: Boolean(hmInstall.cloudSync),
    nativeDoctorTargets: nativeDoctorTargets.length,
    byKind,
    byTier,
  };

  return {
    items,
    summary,
    configSyntax,
    pathHygiene: pathAndTools.pathHygiene,
    hmInstall: {
      active: hmInstall.active,
      shadowed: hmInstall.shadowed,
      installs: hmInstall.installs,
      isShadowed: hmInstall.isShadowed,
      cleanupCommands: hmInstall.cleanupCommands,
      cloudSync: hmInstall.cloudSync,
    },
    toolchains: pathAndTools.toolchains,
    authPresence,
    nativeDoctorTargets,
    ...(projectManifest ? { projectManifest } : {}),
  };
}

/**
 * Minimally attach opt-in `--live` probe results (MCP handshakes, context-token estimates,
 * and Tier-1 auth health) onto an existing `runDoctorDiagnostics()` payload.
 * Never runs unless invoked explicitly under `hm doctor --live`.
 */
export function attachLiveProbeResults(diagnostics, liveProbes) {
  if (!diagnostics || typeof diagnostics !== 'object' || !liveProbes || !liveProbes.enabled) {
    return diagnostics;
  }

  const existingItems = Array.isArray(diagnostics.items) ? [...diagnostics.items] : [];
  const existingKeys = new Set(existingItems.map((it) => it?.key).filter(Boolean));
  const existingAuthConflicts = new Set(
    existingItems
      .filter((it) => it?.kind === 'auth-conflict')
      .map((it) => {
        const hId = typeof it.harness === 'object' && it.harness ? it.harness.id : it.harnessId || it.harness || '';
        return `${String(hId).toLowerCase()}:${String(it.envVar || '').toUpperCase()}`;
      })
  );

  for (const item of Array.isArray(liveProbes.items) ? liveProbes.items : []) {
    if (!item || typeof item !== 'object') continue;
    if (item.key && existingKeys.has(item.key)) continue;
    if (item.kind === 'live-auth-conflict') {
      const hId = typeof item.harness === 'object' && item.harness ? item.harness.id : item.harnessId || item.harness || '';
      const conflictSig = `${String(hId).toLowerCase()}:${String(item.envVar || '').toUpperCase()}`;
      if (existingAuthConflicts.has(conflictSig)) continue;
    }
    if (item.key) existingKeys.add(item.key);
    existingItems.push(item);
  }

  existingItems.sort((a, b) => {
    const sDiff = (SEVERITY_RANK[a.severity] ?? 9) - (SEVERITY_RANK[b.severity] ?? 9);
    if (sDiff !== 0) return sDiff;
    const kDiff = (KIND_RANK[a.kind] ?? 99) - (KIND_RANK[b.kind] ?? 99);
    if (kDiff !== 0) return kDiff;
    return String(a.title || '').localeCompare(String(b.title || ''));
  });

  const byKind = {};
  let errors = 0;
  let warnings = 0;
  let info = 0;
  for (const it of existingItems) {
    if (!it.fixTier) {
      it.fixTier = getItemFixTier(it);
    }
    recordDoctorScanPath(it);
    if (it.severity === 'error') errors++;
    else if (it.severity === 'warn') warnings++;
    else info++;
    byKind[it.kind] = (byKind[it.kind] || 0) + 1;
  }
  const byTier = summarizeFixTiers(existingItems);

  const mcpSum = liveProbes.summary?.mcp || {};
  const authSum = liveProbes.summary?.auth || {};
  diagnostics.items = existingItems;
  diagnostics.liveProbes = liveProbes;
  diagnostics.summary = {
    ...diagnostics.summary,
    total: existingItems.length,
    errors,
    warnings,
    info,
    byKind,
    byTier,
    liveProbesEnabled: true,
    liveMcpProbed: Number(mcpSum.probed || 0),
    liveMcpHealthy: Number(mcpSum.healthy || 0),
    liveMcpFailed: Number(mcpSum.failed || 0),
    liveMcpTimedOut: Number(mcpSum.timedOut || 0),
    liveMcpSkipped: Number(mcpSum.skipped || 0),
    liveMcpTotalTools: Number(mcpSum.totalTools || 0),
    liveMcpTotalContextTokens: Number(mcpSum.totalContextTokens || 0),
    liveAuthExpired: Number(authSum.expired || 0),
    liveAuthConflicts: Number(authSum.conflicts || 0),
  };
  return diagnostics;
}

/**
 * Redact home directory prefixes and defense-in-depth secret-like tokens, URL credentials,
 * and sensitive query parameters before sharing a report.
 */
export function redactReportText(text, homeDir = os.homedir()) {
  if (text === null || text === undefined) return '';
  let out = redactSensitiveOutput(String(text), homeDir);
  if (typeof homeDir === 'string' && homeDir.trim()) {
    const realHome = realpathSafe(homeDir);
    if (realHome && realHome !== homeDir) {
      out = redactSensitiveOutput(out, realHome);
    }
  }
  return out;
}

function escapeMdCell(str) {
  return String(str ?? '').replace(/[\\|]/g, '\\$&').replace(/\r?\n/g, ' ');
}

/**
 * Build a clean, shareable, strictly redacted Markdown diagnostic summary (`hm doctor --report`).
 */
export function buildDoctorReport({
  appVersion = 'unknown',
  platform = process.platform,
  arch = process.arch,
  nodeVersion = process.version,
  homeDir = os.homedir(),
  harnesses = [],
  diagnostics = null,
} = {}) {
  const diag = diagnostics || runDoctorDiagnostics({ harnesses, homeDir });
  const r = (val) => redactReportText(val, homeDir);
  const lines = [];

  lines.push('# Harness Manager Diagnostic Report');
  lines.push('');
  lines.push(`- **hm version:** \`${escapeMdCell(appVersion)}\``);
  lines.push(`- **Platform:** \`${escapeMdCell(platform)}\` (\`${escapeMdCell(arch)}\`)`);
  lines.push(`- **Node.js:** \`${escapeMdCell(nodeVersion)}\``);
  lines.push(`- **Generated:** \`${new Date().toISOString()}\``);
  lines.push('');

  const s = diag.summary || {
    errors: 0,
    warnings: 0,
    info: 0,
    configsChecked: 0,
    configsInvalid: 0,
    toolchainsReady: 0,
    toolchainsTotal: 0,
    deadPathDirs: 0,
    duplicatePathDirs: 0,
  };
  lines.push('## Summary');
  lines.push('');
  lines.push(
    `- **Issues:** ${s.errors} error(s), ${s.warnings} warning(s), ${s.info} info`
  );
  const skippedCfgNote = s.configsSkipped > 0 ? `, ${s.configsSkipped} skipped` : '';
  lines.push(
    `- **Configs Validated:** ${s.configsChecked} (${s.configsInvalid} invalid${skippedCfgNote})`
  );
  lines.push(
    `- **Core Toolchains:** ${s.toolchainsReady}/${s.toolchainsTotal} ready`
  );
  lines.push(
    `- **PATH Hygiene:** ${s.deadPathDirs} dead dir(s), ${s.duplicatePathDirs} duplicate(s)`
  );
  lines.push('');

  // Installed harnesses table
  lines.push('## Installed Harnesses');
  lines.push('');
  const installed = (harnesses || []).filter((h) => h && h.installed);
  if (installed.length === 0) {
    lines.push('_No harnesses detected._');
  } else {
    lines.push('| Harness | Version | Health | Source | Arch | PATH |');
    lines.push('| --- | --- | --- | --- | --- | --- |');
    for (const h of installed) {
      lines.push(
        `| ${escapeMdCell(h.name || h.id)} | ${escapeMdCell(h.installedVersion || '—')} | ${escapeMdCell(h.health || 'ok')} | ${escapeMdCell(r(h.source || '—'))} | ${escapeMdCell(h.arch || '—')} | ${h.inPath ? 'yes' : 'no'} |`
      );
    }
  }
  lines.push('');

  // Toolchain readiness table
  lines.push('## Toolchain Readiness');
  lines.push('');
  const toolchains = diag.toolchains || [];
  if (toolchains.length === 0) {
    lines.push('_Not checked._');
  } else {
    lines.push('| Tool | Status | Resolved Path |');
    lines.push('| --- | --- | --- |');
    for (const t of toolchains) {
      lines.push(
        `| \`${escapeMdCell(t.name)}\` | ${t.available ? 'ready' : 'missing'} | ${t.path ? `\`${escapeMdCell(r(t.path))}\`` : '—'} |`
      );
    }
  }
  lines.push('');

  // PATH hygiene
  lines.push('## PATH Hygiene');
  lines.push('');
  const ph = diag.pathHygiene || { totalEntries: 0, validDirs: [], deadDirs: [], duplicates: [], unprobedDirs: [] };
  lines.push(`- **Total Entries:** ${ph.totalEntries}`);
  lines.push(`- **Valid Directories:** ${ph.validDirs.length}`);
  lines.push(`- **Dead Directories:** ${ph.deadDirs.length}`);
  lines.push(`- **Duplicate Entries:** ${ph.duplicates.length}`);
  if (ph.unprobedDirs?.length > 0) {
    lines.push(`- **Unprobed WSL UNC Entries (skipped):** ${ph.unprobedDirs.length}`);
  }
  if (ph.deadDirs.length > 0) {
    lines.push('');
    lines.push('Dead PATH directories (redacted):');
    for (const d of ph.deadDirs.slice(0, 10)) {
      lines.push(`- \`${r(d)}\``);
    }
    if (ph.deadDirs.length > 10) {
      lines.push(`- _...and ${ph.deadDirs.length - 10} more_`);
    }
  }
  const hmInst = diag.hmInstall || null;
  if (hmInst && (hmInst.active || hmInst.isShadowed || hmInst.cloudSync)) {
    lines.push('');
    lines.push('### Harness Manager Install');
    lines.push('');
    if (hmInst.active) {
      const verSuffix = hmInst.active.version ? `, v${hmInst.active.version}` : '';
      const staleSuffix = hmInst.active.stale ? ', stale' : '';
      lines.push(
        `- **Active:** \`${escapeMdCell(r(hmInst.active.execPath))}\` (${escapeMdCell(hmInst.active.installType)}${escapeMdCell(verSuffix)}${staleSuffix})`
      );
    }
    if (Array.isArray(hmInst.shadowed) && hmInst.shadowed.length > 0) {
      lines.push(`- **Shadowed Installs:** ${hmInst.shadowed.length}`);
      for (const sh of hmInst.shadowed) {
        const verSuffix = sh.version ? `, v${sh.version}` : '';
        const staleSuffix = sh.stale ? ', stale' : '';
        lines.push(
          `  - \`${escapeMdCell(r(sh.execPath))}\` (${escapeMdCell(sh.installType)}${escapeMdCell(verSuffix)}${staleSuffix})`
        );
      }
      if (Array.isArray(hmInst.cleanupCommands) && hmInst.cleanupCommands.length > 0) {
        lines.push('- **Suggested Cleanup Commands (redacted):**');
        for (const cmd of hmInst.cleanupCommands) {
          const noteSuffix = cmd.note ? ` — ${r(cmd.note)}` : '';
          // Redact raw paths BEFORE shell-quoting so home dirs containing apostrophes never bypass redaction
          const redactedCmd = cmd.commandKind
            ? formatCleanupCommandText(cmd, { isWin: Boolean(cmd.isWin), transformPath: r })
            : cmd.command
              ? r(cmd.command)
              : null;
          if (redactedCmd) {
            lines.push(`  - \`${redactedCmd}\`${noteSuffix}`);
          } else if (cmd.note) {
            lines.push(`  - ${r(cmd.note)}`);
          }
        }
      }
    }
    if (hmInst.cloudSync) {
      lines.push(
        `- **Cloud-Synced Git Warning:** \`${escapeMdCell(r(hmInst.cloudSync.path))}\` is inside ${escapeMdCell(hmInst.cloudSync.provider)} (cloud sync locks \`.git/worktrees\` and \`.git/objects\`).`
      );
    }
  }
  lines.push('');

  // Config syntax status
  lines.push('## Config Syntax');
  lines.push('');
  const cfgs = diag.configSyntax || [];
  if (cfgs.length === 0) {
    lines.push('_No harness config files found._');
  } else {
    lines.push('| File | Harness | Format | Status |');
    lines.push('| --- | --- | --- | --- |');
    for (const c of cfgs) {
      let status;
      if (c.valid === true) {
        status =
          Array.isArray(c.warnings) && c.warnings.length > 0
            ? `valid (warn${c.warnings[0].line ? ` line ${c.warnings[0].line}` : ''}: ${c.warnings[0].message})`
            : 'valid';
      } else if (c.status === 'skipped') {
        status = c.errorMessage || 'Skipped (>512 KB)';
      } else if (c.status === 'unreadable') {
        status = `unreadable: ${c.errorMessage || 'unable to read config file'}`;
      } else {
        status = `invalid${c.errorLine ? ` (line ${c.errorLine})` : ''}: ${c.errorMessage || 'syntax error'}`;
      }
      lines.push(
        `| \`${escapeMdCell(r(c.filePath))}\` | ${escapeMdCell(c.harness)} | ${escapeMdCell(c.format)} | ${escapeMdCell(r(status))} |`
      );
    }
  }
  lines.push('');

  // Auth presence (strictly boolean)
  lines.push('## Auth Presence (Boolean Only)');
  lines.push('');
  const auth = diag.authPresence || { harnesses: [], envVars: [] };
  lines.push('| Target | Kind | Status |');
  lines.push('| --- | --- | --- |');
  for (const ev of auth.envVars || []) {
    lines.push(`| \`${escapeMdCell(ev.name)}\` | env | ${ev.present ? 'present' : 'missing'} |`);
  }
  for (const ah of auth.harnesses || []) {
    const srcNote = ah.sources?.length ? ` (${ah.sources.join(', ')})` : '';
    const statusText = ah.present
      ? `present${escapeMdCell(srcNote)}`
      : ah.status === 'n/a'
        ? 'n/a'
        : 'missing';
    lines.push(
      `| ${escapeMdCell(ah.name)} | harness | ${statusText} |`
    );
  }
  for (const ov of auth.overrides || []) {
    lines.push(
      `| \`${escapeMdCell(ov.name)}\` | override | ${escapeMdCell(r(ov.target || 'enabled'))} |`
    );
  }
  lines.push('');

  // Opt-in Live Probes (strictly redacted; only included when --live was run)
  if (diag.liveProbes && diag.liveProbes.enabled) {
    lines.push('## Live Probes');
    lines.push('');
    const liveMcps = Array.isArray(diag.liveProbes.mcpServers) ? diag.liveProbes.mcpServers : [];
    const liveAuth = Array.isArray(diag.liveProbes.auth) ? diag.liveProbes.auth : [];
    lines.push('### MCP Servers (Live Handshake & Context Cost)');
    lines.push('');
    if (liveMcps.length === 0) {
      lines.push('_No MCP servers discovered._');
    } else {
      lines.push('| Server | Harness | Scope | Status | Tools | Est. Tokens | Latency | Note |');
      lines.push('| --- | --- | --- | --- | --- | --- | --- | --- |');
      for (const s of liveMcps) {
        const toolsCol = s.toolCount === null || s.toolCount === undefined ? '—' : String(s.toolCount);
        const tokensCol = s.contextTokens === null || s.contextTokens === undefined ? '—' : `~${s.contextTokens}`;
        const latencyCol = s.latencyMs ? `${s.latencyMs}ms` : '—';
        const noteCol = s.error || s.note || '—';
        lines.push(
          `| ${escapeMdCell(r(s.name))} | ${escapeMdCell(s.harnessId || s.source || '—')} | ${escapeMdCell(s.scope || 'global')} | ${escapeMdCell(s.status || 'unknown')} | ${toolsCol} | ${tokensCol} | ${latencyCol} | ${escapeMdCell(r(noteCol))} |`
        );
      }
    }
    lines.push('');

    lines.push('### Tier-1 Auth Health (Read-Only)');
    lines.push('');
    if (liveAuth.length === 0) {
      lines.push('_No Tier-1 harnesses inspected._');
    } else {
      lines.push('| Harness | Token Status | Expiry | Conflicts | CLI Probe | Path |');
      lines.push('| --- | --- | --- | --- | --- | --- |');
      for (const a of liveAuth) {
        const conflictStr =
          Array.isArray(a.conflicts) && a.conflicts.length > 0
            ? a.conflicts.map((cf) => cf.envVar).join(', ')
            : 'none';
        const cliStr = a.cliStatus && a.cliStatus !== 'not-run' ? a.cliStatus : '—';
        const pathStr = a.authPath ? `\`${escapeMdCell(r(a.authPath))}\`` : '—';
        lines.push(
          `| ${escapeMdCell(a.name || a.harnessId)} | ${escapeMdCell(a.tokenStatus || 'missing')} | ${escapeMdCell(r(a.expiryAge || '—'))} | ${escapeMdCell(conflictStr)} | ${escapeMdCell(cliStr)} | ${pathStr} |`
        );
      }
    }
    lines.push('');
  }

  // Issue checklist
  lines.push('## Diagnostic Checklist');
  lines.push('');
  const items = diag.items || [];
  if (items.length === 0) {
    lines.push('- [x] All diagnostic checks passed with no issues.');
  } else {
    for (const it of items) {
      const tag = String(it.severity || 'info').toUpperCase();
      const title = r(it.title || it.kind);
      let detailText = it.detail ? r(it.detail) : '';
      if (it.kind === 'hm-shadowed' && it.activeInstall && Array.isArray(it.shadowedInstalls)) {
        const fmtInst = (inst) =>
          `${r(inst.execPath)} (${inst.installType}${inst.version ? `, v${inst.version}` : ''}${inst.stale ? ', stale' : ''})`;
        detailText = `Active: ${fmtInst(it.activeInstall)}. Shadowed: ${it.shadowedInstalls.map(fmtInst).join('; ')}.`;
      }
      const detail = detailText ? ` — ${detailText}` : '';
      lines.push(`- [ ] **[${tag}]** \`${it.kind}\` ${title}${detail}`);
    }
  }
  lines.push('');

  return lines.join('\n');
}
