// Pure diagnostic data engine + redacted Markdown support report generator (zero runtime dependencies)

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import crypto from 'node:crypto';
import { IS_WIN, IS_MAC, getConfigDir, isHomebrewCellarPath, normalizeFsPath } from './platform.js';
import {
  getWinPathExts,
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
  statSafe,
} from './fs-safe.js';
import {
  getRepoRoot,
} from './self-update.js';
import { HARNESS_CATALOG } from './catalog.js';
import { isProtectedAuthFile, stripJsoncComments } from './ecosystem.js';
import { isRemoteTransport, normalizeTransport } from './ecosystem/mcp.js';
import {
  canonicalizeForFingerprint,
  classifySkillLocations,
  expandHomePath,
  formatSkillLocationBreakdown,
  advanceTomlMultilineState,
  formatSymlinkTargetDisplay,
  parseTomlStringArray,
  parseTomlStringValue,
  resolveLocalPathSafe,
} from './ecosystem/shared.js';
import { readFileBoundedSingleFd } from './diff.js';
import { auditRulesBudget } from './ecosystem/rules.js';
import { checkGitignoreLeaksSync, collectRepoMcpServersInChain } from './project-audit.js';
import { discoverProjectManifest, evaluateProjectManifest } from './project-manifest.js';
import { redactSensitiveOutput } from './redaction.js';
import {
  formatBytes,
  resolveWindowsPowerShellExe,
  isSafeNpmPackageName,
  isSafeNpmPackageSpec,
  isPinnableNpmTarballUrl,
  buildNpmAllowScriptsRemediation,
  deriveNpmPackageNameFromLockfilePath,
  evaluateNpmAllowScriptsPolicy,
} from './updater.js';
import {
  FIX_TIER_BY_KIND,
  getFixTierBadge,
  getFixTierForKind,
  getItemFixTier,
  parseNpmShimEntry,
  summarizeFixTiers,
  TIER3_STANDARDIZED_KINDS,
  TIER3_FILE_BACKED_PREVIEW_KINDS,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
  buildRedactedDoctorPreview,
  buildRedactedDoctorHandoffPrompt,
  readWindowsUserPath,
  windowsUserPathEntries,
} from './doctor-fixers.js';
import { formatSecretEnvAdvice, isShellSafeSkillName, recordDoctorScanPath } from './doctor-tier3.js';
import {
  DOCTOR_KIND_META,
  KIND_RANK,
  getDoctorKindRank,
  getDoctorKindCategory,
} from './doctor-kinds.js';

export {
  stripJsoncComments,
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
  DOCTOR_KIND_META,
  KIND_RANK,
  getDoctorKindRank,
  getDoctorKindCategory,
};

export const MAX_CONFIG_VALIDATION_BYTES = 512 * 1024; // 512 KiB safety cap
export const DEFAULT_CACHE_BLOAT_BYTES = 250 * 1024 * 1024; // 250 MB
export const DEFAULT_STATE_BLOAT_WARN_BYTES = 500 * 1024 * 1024; // 500 MB
export const DEFAULT_STATE_BLOAT_ERROR_BYTES = 2 * 1024 * 1024 * 1024; // 2 GB
export const DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT = 200;
export const DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES = 32 * 1024; // 32 KiB
export const CLAUDE_MD_WARN_LINES = 200;
export const CLAUDE_MD_MAX_BYTES = 4 * 1024 * 1024; // 4 MiB
export const CLAUDE_SUB_RULE_MAX_CHARS = 40000;
export const CLAUDE_MEMORY_MAX_LINES = 200;
export const CLAUDE_MEMORY_MAX_BYTES = 25 * 1024; // 25 KB
export const SKILL_MD_BODY_MAX_LINES = 500;
export const CLAUDE_IMPORT_MAX_HOPS = 5;
const COLLAPSED_MD_MIN_BYTES = 300;
const MAX_INSTRUCTION_READ_BYTES = 512 * 1024; // 512 KiB bounded text inspection cap
const MAX_READ_CACHE_BYTES = 4 * 1024 * 1024; // 4 MiB total cached decoded text cap
const MAX_ANCESTOR_WALK_DEPTH = 16;
const MAX_SUBDIR_WALK_DEPTH = 4;
const MAX_SUBDIR_WALK_ENTRIES = 500;
const MAX_RULES_WALK_DEPTH = 4;
const MAX_RULES_WALK_ENTRIES = 300;
const MAX_IMPORT_VISITS_PER_ROOT = 64;
const MAX_IMPORT_PROBES = 100;
const MAX_CLAUDE_PROJECTS_ENTRIES = 200;
const MAX_STATE_PROBE_DEPTH = 6;
const MAX_STATE_PROBE_ENTRIES = 5000;
const MAX_SECRET_FINDINGS_PER_FILE = 20;
const MAX_HOOK_SHEBANG_READ_BYTES = 4096;
const MSYS_MANGLED_DRIVE_ARG_RE = /^[A-Za-z]:[\\/]?$/;
const SYNC_LIFECYCLE_HOOK_EVENTS = new Set([
  'pretooluse',
  'posttooluse',
  'posttoolusefailure',
  'userpromptsubmit',
  'sessionstart',
  'permissionrequest',
  'stop',
  'subagentstop',
  'precompact',
  'beforetool',
  'aftertool',
  'beforeagent',
  'afteragent',
  'beforemodel',
  'aftermodel',
  'beforetoolselection',
  'sessionend',
  'precompress',
]);
const FALSY_ENV_FLAGS = new Set(['0', 'false', 'no', 'off']);

export const CORE_TOOLCHAINS = ['node', 'npm', 'npx', 'git', 'uv', 'uvx', 'cargo', 'go'];
const ESSENTIAL_TOOLCHAINS = new Set(['node', 'npm', 'git']);

const BUILTIN_HARNESS_IDS = new Set(HARNESS_CATALOG.map((h) => h.id));
const HARNESS_OWNED_DIR_ALIASES = new Map([
  ['claude', ['claude', 'claude-code']],
  ['agy', ['agy', 'antigravity']],
  ['opencode', ['opencode', 'open-code']],
  ['pi', ['pi', 'pi-coding-agent']],
  ['kilocode', ['kilocode', 'kilo-code']],
]);
const LOCKFILE_NAME_RE = /^(?:\.?lock|.+[._-]lock)$/i;
const WSL_UNC_PATH_RE = /^(?:(?:\\\\|\/\/)(?:\?|\.)[\\/]UNC[\\/]|\\\\|\/\/)wsl(?:\.localhost|\$)(?:[\\/]|$)/i;
const MAC_CRYPTEX_PATH_RE =
  /^(?:\/private)?\/var\/run\/com\.apple\.security\.cryptexd(?:\/|$)|^\/System\/Cryptexes(?:\/|$)/;

export const STANDARD_AUTH_ENV_VARS = [
  { name: 'ANTHROPIC_API_KEY', harnessId: 'claude', label: 'Anthropic / Claude' },
  { name: 'OPENAI_API_KEY', harnessId: 'codex', label: 'OpenAI / Codex' },
  { name: 'GEMINI_API_KEY', harnessId: 'gemini', label: 'Google / Gemini' },
  { name: 'XAI_API_KEY', harnessId: 'grok', label: 'xAI / Grok' },
];

export const PROVIDER_OVERRIDE_ENV_VARS = [
  {
    name: 'ANTHROPIC_BASE_URL',
    kind: 'base-url',
    harnessIds: ['claude', 'opencode', 'hermes'],
    label: 'Anthropic base URL',
    severity: 'warn',
  },
  {
    name: 'OPENAI_BASE_URL',
    kind: 'base-url',
    harnessIds: ['codex', 'opencode', 'hermes'],
    label: 'OpenAI base URL',
    severity: 'warn',
  },
  {
    name: 'CLAUDE_CODE_USE_BEDROCK',
    kind: 'cloud-backend',
    harnessIds: ['claude'],
    label: 'AWS Bedrock',
    severity: 'info',
  },
  {
    name: 'CLAUDE_CODE_USE_VERTEX',
    kind: 'cloud-backend',
    harnessIds: ['claude'],
    label: 'Google Vertex AI',
    severity: 'info',
  },
  {
    name: 'GOOGLE_GENAI_USE_VERTEXAI',
    kind: 'cloud-backend',
    harnessIds: ['gemini', 'agy'],
    label: 'Google Vertex AI',
    severity: 'info',
  },
];

const HARNESS_ENV_VAR_MAP = new Map([
  ['claude', ['ANTHROPIC_API_KEY']],
  ['codex', ['OPENAI_API_KEY']],
  ['gemini', ['GEMINI_API_KEY', 'GOOGLE_API_KEY']],
  ['agy', ['GEMINI_API_KEY']],
  ['grok', ['XAI_API_KEY']],
  ['opencode', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']],
  ['hermes', ['ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'GEMINI_API_KEY']],
]);

const SEVERITY_RANK = { error: 0, warn: 1, info: 2 };

function formatLimitBytes(bytes) {
  return formatBytes(bytes).replace(/\.0(?=\s)/, '');
}

export function isWslUncPath(dirPath) {
  return typeof dirPath === 'string' && WSL_UNC_PATH_RE.test(dirPath.trim());
}

/**
 * Returns true if `dirPath` is a default macOS Cryptex bootstrap PATH entry injected by `path_helper`.
 * Uses `path.posix.normalize` so traversal segments cannot spoof a Cryptex prefix.
 */
export function isMacCryptexPath(dirPath) {
  if (typeof dirPath !== 'string') return false;
  const trimmed = dirPath.trim();
  if (!trimmed || !trimmed.startsWith('/')) return false;
  const normalized = path.posix.normalize(trimmed);
  return MAC_CRYPTEX_PATH_RE.test(normalized);
}

function isExecutableFilePure(candidate, isWin) {
  try {
    const st = fs.statSync(candidate);
    if (!st.isFile()) return false;
    if (!isWin) {
      fs.accessSync(candidate, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findToolInDirsPure(cmdName, dirs, isWin, winExts) {
  if (!cmdName || !Array.isArray(dirs) || dirs.length === 0) return null;
  const exts = isWin ? [...winExts, ''] : [''];
  for (const dir of dirs) {
    if (!dir) continue;
    for (const ext of exts) {
      const candidate = path.join(dir, cmdName + ext);
      if (isExecutableFilePure(candidate, isWin)) {
        return candidate;
      }
    }
  }
  return null;
}

function lineNumberAtOffset(text, offset) {
  if (!Number.isFinite(offset) || offset < 0) return null;
  const limit = Math.min(text.length, offset);
  let line = 1;
  for (let i = 0; i < limit; i++) {
    if (text.charCodeAt(i) === 10) line++;
  }
  return line;
}

// `stripJsoncComments` is shared from `./ecosystem.js` and re-exported above.

/**
 * Sanitize a JSON.parse error message so no raw config snippets or secrets ever leak.
 */
function sanitizeJsonError(err, text) {
  const raw = String(err?.message || 'Invalid JSON syntax');
  let errorLine = null;

  const lineM = raw.match(/\bline\s+(\d+)\b/i);
  if (lineM) {
    errorLine = Number(lineM[1]);
  } else {
    const posM = raw.match(/\bposition\s+(\d+)\b/i);
    if (posM) {
      errorLine = lineNumberAtOffset(text, Number(posM[1]));
    }
  }

  let msg = 'Invalid JSON syntax';
  if (/Unexpected end of JSON/i.test(raw)) {
    msg = 'Unexpected end of JSON input';
    if (!errorLine) errorLine = text.split(/\r?\n/).length;
  } else if (/Expected property name/i.test(raw)) {
    msg = 'Expected property name or closing brace';
  } else if (/Expected double-quoted property name/i.test(raw)) {
    msg = 'Expected double-quoted property name';
  } else if (/Expected ['"]?,['"]? or ['"]?\}['"]?/i.test(raw)) {
    msg = "Expected ',' or '}' in object";
  } else if (/Expected ['"]?,['"]? or ['"]?\][\s'"]*/i.test(raw)) {
    msg = "Expected ',' or ']' in array";
  } else if (/Expected ['"]?:['"]?/i.test(raw)) {
    msg = "Expected ':' after property name";
  } else if (/Unterminated string/i.test(raw)) {
    msg = 'Unterminated string literal';
  } else if (/Bad control character/i.test(raw)) {
    msg = 'Invalid control character in string literal';
  } else if (/Bad escaped character/i.test(raw) || /Bad Unicode escape/i.test(raw)) {
    msg = 'Invalid escape sequence in string literal';
  } else if (/Unexpected non-whitespace character/i.test(raw)) {
    msg = 'Unexpected trailing characters after JSON value';
  } else if (/Unexpected token/i.test(raw)) {
    msg = 'Unexpected token in JSON';
  } else if (/No number after minus sign/i.test(raw)) {
    msg = 'Invalid number literal';
  }

  return { errorLine, errorMessage: msg };
}

function validateJsonOrJsonc(text, isJsonc) {
  const cleaned = String(text ?? '').replace(/^\uFEFF/, '');
  let parseTarget = cleaned;
  if (isJsonc) {
    const stripped = stripJsoncComments(cleaned);
    if (!stripped.ok) {
      return { valid: false, errorLine: stripped.errorLine, errorMessage: stripped.errorMessage };
    }
    parseTarget = stripped.text;
  }
  try {
    JSON.parse(parseTarget);
    return { valid: true, errorLine: null, errorMessage: null };
  } catch (err) {
    const { errorLine, errorMessage } = sanitizeJsonError(err, parseTarget);
    return { valid: false, errorLine, errorMessage };
  }
}

const TOML_WIN_PATH_HINT =
  "Use forward slashes (C:/...) or a TOML literal single-quoted string ('C:\\...').";
const TOML_WIN_DRIVE_PREFIX_RE = /[A-Za-z]:\\/;
const TOML_UNESCAPED_WIN_DRIVE_RE = /^[A-Za-z]:\\(?!\\)/;

/**
 * Validate escape sequences inside a TOML double-quoted basic string without ever exposing raw content.
 * Emits an actionable Windows-path hint when unescaped backslashes appear in Windows drive paths.
 */
function inspectTomlBasicStringEscapes(content, isMultiline = false, endsAtNewline = false) {
  const looksLikeWinPath = TOML_WIN_DRIVE_PREFIX_RE.test(content);
  let hasUnescapedWinPathEscape = false;

  let k = 0;
  while (k < content.length) {
    if (content[k] !== '\\') {
      k++;
      continue;
    }
    if (k + 1 >= content.length) {
      if (isMultiline && endsAtNewline) {
        k++;
        continue;
      }
      return {
        ok: false,
        errorMessage: looksLikeWinPath
          ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
          : 'Invalid trailing backslash escape in double-quoted TOML string',
      };
    }
    const next = content[k + 1];
    if (next === '\\') {
      k += 2;
      continue;
    }
    if (next === 'b' || next === 't' || next === 'n' || next === 'f' || next === 'r' || next === '"') {
      if (TOML_UNESCAPED_WIN_DRIVE_RE.test(content)) {
        hasUnescapedWinPathEscape = true;
      }
      k += 2;
      continue;
    }
    if (next === 'u') {
      const hex = content.slice(k + 2, k + 6);
      if (hex.length === 4 && /^[0-9A-Fa-f]{4}$/.test(hex)) {
        k += 6;
        continue;
      }
      return {
        ok: false,
        errorMessage: looksLikeWinPath
          ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
          : 'Invalid Unicode escape (\\uXXXX) in double-quoted TOML string',
      };
    }
    if (next === 'U') {
      const hex = content.slice(k + 2, k + 10);
      if (hex.length === 8 && /^[0-9A-Fa-f]{8}$/.test(hex)) {
        k += 10;
        continue;
      }
      return {
        ok: false,
        errorMessage: looksLikeWinPath
          ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
          : 'Invalid Unicode escape (\\UXXXXXXXX) in double-quoted TOML string',
      };
    }
    if (isMultiline && endsAtNewline && (next === ' ' || next === '\t')) {
      let m = k + 1;
      while (m < content.length && (content[m] === ' ' || content[m] === '\t')) m++;
      if (m >= content.length) {
        k = m;
        continue;
      }
    }
    return {
      ok: false,
      errorMessage: looksLikeWinPath
        ? `Invalid escape sequence in double-quoted TOML string (unescaped Windows backslash). ${TOML_WIN_PATH_HINT}`
        : `Invalid escape sequence in double-quoted TOML string (escape backslashes as \\\\ or use a single-quoted literal string)`,
    };
  }

  return {
    ok: true,
    winPathWarning: hasUnescapedWinPathEscape
      ? `Unescaped Windows backslash in double-quoted TOML string (interpreted as an escape sequence). ${TOML_WIN_PATH_HINT}`
      : null,
  };
}

function validateTomlKeyPath(keyStr) {
  const trimmed = keyStr.trim();
  if (!trimmed) return { ok: false, errorMessage: null, winPathWarning: null };

  let i = 0;
  let expectSegment = true;
  let winPathWarning = null;
  while (i < trimmed.length) {
    while (i < trimmed.length && (trimmed[i] === ' ' || trimmed[i] === '\t')) i++;
    if (i >= trimmed.length) return { ok: !expectSegment, errorMessage: null, winPathWarning };

    if (!expectSegment) {
      if (trimmed[i] !== '.') return { ok: false, errorMessage: null, winPathWarning: null };
      i++;
      expectSegment = true;
      continue;
    }

    const ch = trimmed[i];
    if (ch === '"' || ch === "'") {
      const quote = ch;
      const contentStart = i + 1;
      i++;
      let closed = false;
      let contentEnd = i;
      while (i < trimmed.length) {
        if (quote === '"' && trimmed[i] === '\\' && i + 1 < trimmed.length) {
          i += 2;
          continue;
        }
        if (trimmed[i] === quote) {
          contentEnd = i;
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) return { ok: false, errorMessage: null, winPathWarning: null };
      if (quote === '"') {
        const esc = inspectTomlBasicStringEscapes(trimmed.slice(contentStart, contentEnd), false);
        if (!esc.ok) {
          return { ok: false, errorMessage: esc.errorMessage, winPathWarning: null };
        }
        if (esc.winPathWarning && !winPathWarning) {
          winPathWarning = esc.winPathWarning;
        }
      }
      expectSegment = false;
    } else {
      const start = i;
      while (i < trimmed.length && /[A-Za-z0-9_-]/.test(trimmed[i])) i++;
      if (i === start) return { ok: false, errorMessage: null, winPathWarning: null };
      expectSegment = false;
    }
  }
  return { ok: !expectSegment, errorMessage: null, winPathWarning };
}

/**
 * Lightweight zero-dep TOML syntax validator.
 * Checks balanced quotes/brackets, valid `[section]` / `[[array]]` headers, escape sequences,
 * and valid `key = value` assignments without ever embedding raw values in error messages.
 */
export function validateTomlSyntax(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  let multilineQuote = null; // '"""' or "'''"
  let multilineStartLine = null;
  const bracketStack = []; // { ch: '[' | '{', line: number, expect: string }
  const warnings = [];
  const warnedLines = new Set();
  const pushWarning = (line, message) => {
    if (!message || warnedLines.has(line) || warnings.length >= 20) return;
    warnedLines.add(line);
    warnings.push({ line, message });
  };

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx];

    if (multilineQuote) {
      let i = 0;
      let closedAt = -1;
      while (i < raw.length) {
        if (multilineQuote === '"""' && raw[i] === '\\' && i + 1 < raw.length) {
          i += 2;
          continue;
        }
        if (raw.startsWith(multilineQuote, i)) {
          closedAt = i;
          break;
        }
        i++;
      }
      if (multilineQuote === '"""') {
        const seg = closedAt === -1 ? raw : raw.slice(0, closedAt);
        const endsAtNewline = closedAt === -1 && idx + 1 < lines.length;
        const esc = inspectTomlBasicStringEscapes(seg, true, endsAtNewline);
        if (!esc.ok) {
          return { valid: false, errorLine: lineNum, errorMessage: esc.errorMessage };
        }
        if (esc.winPathWarning) pushWarning(lineNum, esc.winPathWarning);
      }
      if (closedAt !== -1) {
        multilineQuote = null;
        multilineStartLine = null;
        const topFrame = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
        if (topFrame && (topFrame.ch === '{' || topFrame.ch === '[')) {
          topFrame.expect = 'comma';
        }
        // Scan remainder of closing line for brackets/comments
        const rest = raw.slice(closedAt + 3);
        const restScan = scanTomlValueFragment(rest, lineNum, bracketStack, {
          alreadyHasTopValue: bracketStack.length === 0,
          onWarning: pushWarning,
        });
        if (!restScan.ok) return restScan;
        if (restScan.openedMultiline) {
          multilineQuote = restScan.openedMultiline;
          multilineStartLine = lineNum;
        }
      }
      continue;
    }

    const trimmed = raw.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;

    if (bracketStack.length > 0) {
      const scan = scanTomlValueFragment(trimmed, lineNum, bracketStack, { onWarning: pushWarning });
      if (!scan.ok) return scan;
      if (scan.openedMultiline) {
        multilineQuote = scan.openedMultiline;
        multilineStartLine = lineNum;
      }
      continue;
    }

    // Section header: [section] or [[section]]
    if (trimmed.startsWith('[')) {
      const stripped = stripTomlLineComment(trimmed);
      if (!stripped.ok) {
        return { valid: false, errorLine: lineNum, errorMessage: stripped.errorMessage };
      }
      const header = stripped.text.trim();
      const isArrayTable = header.startsWith('[[');
      if (isArrayTable) {
        if (!header.endsWith(']]') || header.length < 5) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Malformed [[array-of-tables]] header' };
        }
        const inner = header.slice(2, -2).trim();
        const keyCheck = validateTomlKeyPath(inner);
        if (!keyCheck.ok) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: keyCheck.errorMessage || 'Invalid key path in [[array-of-tables]] header',
          };
        }
        if (keyCheck.winPathWarning) pushWarning(lineNum, keyCheck.winPathWarning);
      } else {
        if (!header.endsWith(']') || header.length < 3 || header.endsWith(']]')) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Malformed [section] header' };
        }
        const inner = header.slice(1, -1).trim();
        const keyCheck = validateTomlKeyPath(inner);
        if (!keyCheck.ok) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: keyCheck.errorMessage || 'Invalid key path in [section] header',
          };
        }
        if (keyCheck.winPathWarning) pushWarning(lineNum, keyCheck.winPathWarning);
      }
      continue;
    }

    // Key = value assignment
    const eqIdx = findUnquotedChar(trimmed, '=');
    if (eqIdx === -2) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key' };
    }
    if (eqIdx === -1) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Expected key = value assignment' };
    }

    const lhs = trimmed.slice(0, eqIdx).trim();
    const lhsCheck = validateTomlKeyPath(lhs);
    if (!lhsCheck.ok) {
      return { valid: false, errorLine: lineNum, errorMessage: lhsCheck.errorMessage || 'Invalid TOML key name' };
    }
    if (lhsCheck.winPathWarning) pushWarning(lineNum, lhsCheck.winPathWarning);

    const rhs = trimmed.slice(eqIdx + 1).trim();
    if (!rhs || rhs.startsWith('#')) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Missing value after =' };
    }

    const valScan = scanTomlValueFragment(rhs, lineNum, bracketStack, { onWarning: pushWarning });
    if (!valScan.ok) return valScan;
    if (valScan.openedMultiline) {
      multilineQuote = valScan.openedMultiline;
      multilineStartLine = lineNum;
    }
  }

  if (multilineQuote) {
    return { valid: false, errorLine: multilineStartLine, errorMessage: 'Unterminated multiline string' };
  }
  if (bracketStack.length > 0) {
    const top = bracketStack[bracketStack.length - 1];
    return {
      valid: false,
      errorLine: top.line,
      errorMessage: top.ch === '[' ? 'Unclosed array bracket' : 'Unclosed inline table brace',
    };
  }
  return warnings.length > 0
    ? { valid: true, errorLine: null, errorMessage: null, warnings }
    : { valid: true, errorLine: null, errorMessage: null };
}

function findUnquotedChar(str, target) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') return -1;
    if (ch === target) return i;
  }
  return quote ? -2 : -1;
}

function stripTomlLineComment(line) {
  let quote = null;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < line.length) {
        i++;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '#') {
      return { ok: true, text: line.slice(0, i) };
    }
  }
  if (quote) {
    return { ok: false, errorMessage: 'Unterminated string literal' };
  }
  return { ok: true, text: line };
}

const TOML_BARE_SCALAR_PATTERNS = [
  /^(?:true|false)$/,
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)$/,
  /^0x[0-9a-fA-F](?:_?[0-9a-fA-F])*$/,
  /^0o[0-7](?:_?[0-7])*$/,
  /^0b[01](?:_?[01])*$/,
  /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*(?:[eE][+-]?[0-9](?:_?[0-9])*)?|[eE][+-]?[0-9](?:_?[0-9])*)$/,
  /^[+-]?(?:inf|nan)$/,
  /^(?:\d{4}-\d{2}-\d{2}(?:[Tt ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:[Zz]|[+-]\d{2}:\d{2})?)?|\d{2}:\d{2}:\d{2}(?:\.\d+)?)$/,
];

function isValidTomlBareScalar(token) {
  const s = String(token ?? '').trim();
  if (!s) return false;
  return TOML_BARE_SCALAR_PATTERNS.some((re) => re.test(s));
}

function scanTomlValueFragment(str, lineNum, bracketStack, opts = {}) {
  let i = 0;
  let sawTopLevelValue = Boolean(opts.alreadyHasTopValue);

  while (i < str.length) {
    while (i < str.length && (str[i] === ' ' || str[i] === '\t')) i++;
    if (i >= str.length) break;

    const ch = str[i];
    if (ch === '#') break; // rest of line is a comment

    const top = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;

    // Inside an inline table expecting a key (or closing })
    if (top && top.ch === '{' && top.expect === 'key') {
      if (ch === '}') {
        bracketStack.pop();
        const parent = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
        if (parent && (parent.ch === '{' || parent.ch === '[')) parent.expect = 'comma';
        else if (!parent) sawTopLevelValue = true;
        i++;
        continue;
      }
      const restSlice = str.slice(i);
      const eqRel = findUnquotedChar(restSlice, '=');
      if (eqRel === -2) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key in inline table' };
      }
      if (eqRel === -1) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Expected key = value in inline table' };
      }
      const keyPart = restSlice.slice(0, eqRel).trim();
      const keyCheck = validateTomlKeyPath(keyPart);
      if (!keyCheck.ok) {
        return {
          ok: false,
          valid: false,
          errorLine: lineNum,
          errorMessage: keyCheck.errorMessage || 'Invalid key in TOML inline table',
        };
      }
      if (keyCheck.winPathWarning && opts.onWarning) opts.onWarning(lineNum, keyCheck.winPathWarning);
      i += eqRel + 1;
      top.expect = 'val';
      continue;
    }

    if (ch === ',') {
      if (!top) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected comma in TOML value' };
      }
      if (top.ch === '{') {
        if (top.expect === 'val') {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Missing value in TOML inline table' };
        }
        top.expect = 'key';
      } else if (top.ch === '[') {
        if (top.expect !== 'comma') {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected comma in TOML array' };
        }
        top.expect = 'val';
      }
      i++;
      continue;
    }

    if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (!top || top.ch !== expected) {
        return {
          ok: false,
          valid: false,
          errorLine: lineNum,
          errorMessage: ch === ']' ? 'Unexpected closing bracket ]' : 'Unexpected closing brace }',
        };
      }
      if (ch === '}' && top.expect === 'val') {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Missing value in TOML inline table' };
      }
      bracketStack.pop();
      const parent = bracketStack.length > 0 ? bracketStack[bracketStack.length - 1] : null;
      if (parent && (parent.ch === '{' || parent.ch === '[')) parent.expect = 'comma';
      else if (!parent) sawTopLevelValue = true;
      i++;
      continue;
    }

    // If at top level and a complete value was already parsed, no further tokens are allowed
    if (!top && sawTopLevelValue) {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unexpected trailing characters in TOML value' };
    }
    if (top && top.ch === '{' && top.expect === 'comma') {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: "Expected ',' or '}' in TOML inline table" };
    }
    if (top && top.ch === '[' && top.expect === 'comma') {
      return { ok: false, valid: false, errorLine: lineNum, errorMessage: "Expected ',' or ']' in TOML array" };
    }

    // Multiline strings """ or '''
    if ((ch === '"' && str.startsWith('"""', i)) || (ch === "'" && str.startsWith("'''", i))) {
      const delim = ch === '"' ? '"""' : "'''";
      if (!top) sawTopLevelValue = true;
      const contentStart = i + 3;
      i += 3;
      let closed = false;
      let contentEnd = str.length;
      while (i < str.length) {
        if (delim === '"""' && str[i] === '\\' && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str.startsWith(delim, i)) {
          contentEnd = i;
          closed = true;
          i += 3;
          break;
        }
        i++;
      }
      if (delim === '"""') {
        const endsAtNewline = !closed;
        const esc = inspectTomlBasicStringEscapes(str.slice(contentStart, contentEnd), true, endsAtNewline);
        if (!esc.ok) {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: esc.errorMessage };
        }
        if (esc.winPathWarning && opts.onWarning) opts.onWarning(lineNum, esc.winPathWarning);
      }
      if (!closed) {
        return { ok: true, openedMultiline: delim };
      }
      if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
      continue;
    }

    // Single-line string
    if (ch === '"' || ch === "'") {
      const quote = ch;
      if (!top) sawTopLevelValue = true;
      const contentStart = i + 1;
      i++;
      let closed = false;
      let contentEnd = i;
      while (i < str.length) {
        if (quote === '"' && str[i] === '\\' && i + 1 < str.length) {
          i += 2;
          continue;
        }
        if (str[i] === quote) {
          contentEnd = i;
          closed = true;
          i++;
          break;
        }
        i++;
      }
      if (!closed) {
        return { ok: false, valid: false, errorLine: lineNum, errorMessage: 'Unterminated string literal' };
      }
      if (quote === '"') {
        const esc = inspectTomlBasicStringEscapes(str.slice(contentStart, contentEnd), false);
        if (!esc.ok) {
          return { ok: false, valid: false, errorLine: lineNum, errorMessage: esc.errorMessage };
        }
        if (esc.winPathWarning && opts.onWarning) opts.onWarning(lineNum, esc.winPathWarning);
      }
      if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
      continue;
    }

    if (ch === '[' || ch === '{') {
      if (!top) sawTopLevelValue = true;
      bracketStack.push(
        ch === '{'
          ? { ch: '{', line: lineNum, expect: 'key' }
          : { ch: '[', line: lineNum, expect: 'first' }
      );
      i++;
      continue;
    }

    // Bare scalar value (boolean, number/float/inf/nan, or RFC 3339 date/time)
    const start = i;
    while (
      i < str.length &&
      str[i] !== ',' &&
      str[i] !== ']' &&
      str[i] !== '}' &&
      str[i] !== '#' &&
      str[i] !== '[' &&
      str[i] !== '{' &&
      str[i] !== '"' &&
      str[i] !== "'"
    ) {
      i++;
    }
    const bareToken = str.slice(start, i).trim();
    if (!isValidTomlBareScalar(bareToken)) {
      return {
        ok: false,
        valid: false,
        errorLine: lineNum,
        errorMessage: 'Invalid TOML value (strings must be quoted)',
      };
    }
    if (!top) sawTopLevelValue = true;
    if (top && (top.ch === '{' || top.ch === '[')) top.expect = 'comma';
  }
  return { ok: true, openedMultiline: null };
}

function scanYamlQuotedUntilClose(str, quote, startIdx = 0) {
  let i = startIdx;
  while (i < str.length) {
    if (quote === '"' && str[i] === '\\') {
      i += i + 1 < str.length ? 2 : 1;
      continue;
    }
    if (quote === "'" && str[i] === "'" && str[i + 1] === "'") {
      i += 2;
      continue;
    }
    if (str[i] === quote) {
      return { closed: true, endIdx: i + 1 };
    }
    i++;
  }
  return { closed: false, endIdx: str.length };
}

function checkYamlQuotedScalar(fragment, lineNum) {
  const s = fragment.trim();
  if (!s) return { ok: true, openedQuote: null };
  if (s[0] !== '"' && s[0] !== "'") return { ok: true, openedQuote: null };

  const quote = s[0];
  const scan = scanYamlQuotedUntilClose(s, quote, 1);
  if (scan.closed) {
    const rest = s.slice(scan.endIdx).trim();
    if (!rest || rest.startsWith('#')) return { ok: true, openedQuote: null };
    return { ok: false, errorLine: lineNum, errorMessage: 'Unexpected characters after closing quote' };
  }
  return { ok: true, openedQuote: quote };
}

function scanYamlFlow(fragment, lineNum, flowStack) {
  let i = 0;
  let quote = null;
  while (i < fragment.length) {
    const ch = fragment[i];
    if (quote) {
      if (quote === '"' && ch === '\\') {
        i += i + 1 < fragment.length ? 2 : 1;
        continue;
      }
      if (quote === "'" && ch === "'" && fragment[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      i++;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(fragment[i - 1]))) {
      break;
    }
    if ((ch === '"' || ch === "'") && (i === 0 || /[\s[{,:]/.test(fragment[i - 1]))) {
      quote = ch;
      i++;
      continue;
    }
    if (ch === '[' || ch === '{') {
      flowStack.push({ ch, line: lineNum });
    } else if (ch === ']' || ch === '}') {
      const expected = ch === ']' ? '[' : '{';
      if (flowStack.length === 0 || flowStack[flowStack.length - 1].ch !== expected) {
        return {
          ok: false,
          errorLine: lineNum,
          errorMessage: ch === ']' ? 'Unexpected closing bracket ]' : 'Unexpected closing brace }',
        };
      }
      flowStack.pop();
    }
    i++;
  }
  if (quote) {
    if (flowStack.length > 0) {
      return { ok: true, openedQuote: quote };
    }
    return { ok: false, errorLine: lineNum, errorMessage: 'Unterminated quoted string' };
  }
  return { ok: true, openedQuote: null };
}

function findYamlMappingColon(str) {
  let quote = null;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (quote) {
      if (quote === '"' && ch === '\\' && i + 1 < str.length) {
        i++;
        continue;
      }
      if (quote === "'" && ch === "'" && str[i + 1] === "'") {
        i += 2;
        continue;
      }
      if (ch === quote) quote = null;
      continue;
    }
    if ((ch === '"' || ch === "'") && i === 0) {
      quote = ch;
      continue;
    }
    if (ch === '#' && (i === 0 || /\s/.test(str[i - 1]))) return -1;
    if (ch === ':' && (i + 1 === str.length || /\s/.test(str[i + 1]))) {
      return i;
    }
  }
  return quote ? -2 : -1;
}

const YAML_BLOCK_SCALAR_RE = /^[|>](?:[+-]\d?|\d[+-]?)?(?:\s+#.*)?$/;
const YAML_NODE_PROP_ONLY_RE = /^(?:&[^\s,[\]{}]+|![^\s,[\]{}]*)(?:\s+(?:&[^\s,[\]{}]+|![^\s,[\]{}]*))?(?:\s+#.*)?$/;

/**
 * Lightweight zero-dep YAML syntax validator.
 * Rejects tab indentation, unbalanced quotes, unbalanced/mismatched flow brackets,
 * invalid nesting under inline scalar values, and malformed mapping/list lines without printing raw values.
 */
export function validateYamlSyntax(text) {
  const lines = String(text ?? '').replace(/^\uFEFF/, '').split(/\r?\n/);
  const flowStack = [];
  let blockScalarIndent = null;
  let openQuote = null; // { quote: '"' | "'", startLine: number, minIndent: number, inFlow: boolean }
  const parentStack = []; // { indent: number, kind: 'mapping' | 'sequence' | 'flow', hasValue: boolean, canContinuePlain: boolean }

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const raw = lines[idx];
    const trimmed = raw.trim();

    if (!trimmed) continue;

    // Leading whitespace check
    const indentMatch = raw.match(/^([ \t]*)/);
    const leadingWs = indentMatch ? indentMatch[1] : '';

    if (blockScalarIndent !== null) {
      const spaceCount = leadingWs.replace(/\t/g, '  ').length;
      if (spaceCount > blockScalarIndent) {
        continue;
      }
      blockScalarIndent = null;
    }

    if (leadingWs.includes('\t')) {
      return {
        valid: false,
        errorLine: lineNum,
        errorMessage: 'Tab character used for indentation (YAML requires spaces)',
      };
    }

    const indent = leadingWs.length;

    // Continue an active multiline quoted scalar across indented continuation lines
    if (openQuote !== null) {
      if (!openQuote.inFlow && indent <= openQuote.minIndent) {
        return {
          valid: false,
          errorLine: openQuote.startLine,
          errorMessage: 'Unterminated quoted string',
        };
      }
      const scan = scanYamlQuotedUntilClose(trimmed, openQuote.quote, 0);
      if (!scan.closed) {
        continue;
      }
      const wasInFlow = openQuote.inFlow;
      openQuote = null;
      const rest = trimmed.slice(scan.endIdx).trim();
      if (wasInFlow) {
        if (rest) {
          const flowRes = scanYamlFlow(rest, lineNum, flowStack);
          if (!flowRes.ok) {
            return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
          }
          if (flowRes.openedQuote) {
            openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
          }
        }
      } else {
        if (rest && !rest.startsWith('#')) {
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected characters after closing quote',
          };
        }
      }
      continue;
    }

    if (trimmed.startsWith('#')) {
      if (parentStack.length > 0) {
        parentStack[parentStack.length - 1].canContinuePlain = false;
      }
      continue;
    }
    if (trimmed === '---' || trimmed === '...') {
      parentStack.length = 0;
      continue;
    }

    if (flowStack.length > 0) {
      const flowRes = scanYamlFlow(trimmed, lineNum, flowStack);
      if (!flowRes.ok) {
        return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
      }
      if (flowRes.openedQuote) {
        openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
      }
      continue;
    }

    // Sequence item: `-` or `- ...`
    if (trimmed === '-' || /^-\s+/.test(trimmed)) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent > indent) {
        parentStack.pop();
      }
      while (
        parentStack.length > 0 &&
        parentStack[parentStack.length - 1].indent === indent &&
        parentStack[parentStack.length - 1].kind === 'sequence'
      ) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        // In YAML block context, a more-indented line starting with `-` / `- ` after a plain scalar
        // is a folded plain-scalar continuation (e.g. `description: first\n  - second`),
        // unless it contains a mapping `: ` indicator.
        if (parent.canContinuePlain && indent > parent.indent) {
          const contColonIdx = findYamlMappingColon(trimmed);
          if (contColonIdx === -1) {
            continue;
          }
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected indented mapping under scalar value',
          };
        }
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected sequence item under scalar value',
        };
      }

      let curIndent = indent;
      let rest = raw.slice(indent);
      while (rest === '-' || /^-\s+/.test(rest)) {
        const dashMatch = rest.match(/^(-\s+)/);
        if (!dashMatch) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          break;
        }
        const after = rest.slice(dashMatch[1].length);
        const afterTrimmed = after.trim();
        if (!afterTrimmed || afterTrimmed.startsWith('#') || YAML_NODE_PROP_ONLY_RE.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          break;
        }
        if (afterTrimmed === '-' || /^-\s+/.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          curIndent += dashMatch[1].length;
          rest = after;
          continue;
        }
        const itemIndent = curIndent + dashMatch[1].length;
        if (YAML_BLOCK_SCALAR_RE.test(afterTrimmed)) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: true, canContinuePlain: false });
          blockScalarIndent = curIndent;
          break;
        }
        if (afterTrimmed.startsWith('[') || afterTrimmed.startsWith('{')) {
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: true, canContinuePlain: false });
          const flowRes = scanYamlFlow(afterTrimmed, lineNum, flowStack);
          if (!flowRes.ok) return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
          if (flowRes.openedQuote) {
            openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
          }
          break;
        }
        const colonIdx = findYamlMappingColon(afterTrimmed);
        if (colonIdx === 0) {
          return { valid: false, errorLine: lineNum, errorMessage: 'Empty mapping key before :' };
        }
        if (colonIdx > 0) {
          const val = afterTrimmed.slice(colonIdx + 1).trim();
          const valCheck = validateYamlValuePart(val, lineNum, itemIndent, flowStack);
          if (!valCheck.ok) return valCheck;
          parentStack.push({ indent: curIndent, kind: 'sequence', hasValue: false, canContinuePlain: false });
          parentStack.push({
            indent: itemIndent,
            kind: 'mapping',
            hasValue: valCheck.hasInlineValue,
            canContinuePlain: valCheck.isPlainScalar,
          });
          if (valCheck.startsBlockScalar) blockScalarIndent = itemIndent;
          if (valCheck.openedQuote) {
            openQuote = {
              quote: valCheck.openedQuote,
              startLine: lineNum,
              minIndent: valCheck.inFlow ? -1 : itemIndent,
              inFlow: Boolean(valCheck.inFlow),
            };
          }
          break;
        }
        const qCheck = checkYamlQuotedScalar(afterTrimmed, lineNum);
        if (!qCheck.ok) return { valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
        const isQuoted = afterTrimmed[0] === '"' || afterTrimmed[0] === "'";
        parentStack.push({
          indent: curIndent,
          kind: 'sequence',
          hasValue: true,
          canContinuePlain: !isQuoted,
        });
        if (qCheck.openedQuote) {
          openQuote = { quote: qCheck.openedQuote, startLine: lineNum, minIndent: curIndent, inFlow: false };
        }
        break;
      }
      continue;
    }

    // Flow collection (`[...]` or `{...}`)
    if (trimmed.startsWith('[') || trimmed.startsWith('{')) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent > indent) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        if (parent.canContinuePlain && indent > parent.indent) {
          if (findYamlMappingColon(trimmed) === -1) {
            continue;
          }
          return {
            valid: false,
            errorLine: lineNum,
            errorMessage: 'Unexpected indented mapping under scalar value',
          };
        }
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected flow collection under scalar value',
        };
      }
      parentStack.push({ indent, kind: 'flow', hasValue: true, canContinuePlain: false });
      const flowRes = scanYamlFlow(trimmed, lineNum, flowStack);
      if (!flowRes.ok) return { valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
      if (flowRes.openedQuote) {
        openQuote = { quote: flowRes.openedQuote, startLine: lineNum, minIndent: -1, inFlow: true };
      }
      continue;
    }

    // Mapping entry: `key: value` or `key:`
    const colonIdx = findYamlMappingColon(trimmed);
    if (colonIdx === -2) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Unterminated quoted key' };
    }
    if (colonIdx === 0) {
      return { valid: false, errorLine: lineNum, errorMessage: 'Empty mapping key before :' };
    }
    if (colonIdx > 0) {
      while (parentStack.length > 0 && parentStack[parentStack.length - 1].indent >= indent) {
        parentStack.pop();
      }
      const parent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
      if (parent && parent.hasValue) {
        return {
          valid: false,
          errorLine: lineNum,
          errorMessage: 'Unexpected indented mapping under scalar value',
        };
      }
      const val = trimmed.slice(colonIdx + 1).trim();
      const valCheck = validateYamlValuePart(val, lineNum, indent, flowStack);
      if (!valCheck.ok) return valCheck;
      parentStack.push({
        indent,
        kind: 'mapping',
        hasValue: valCheck.hasInlineValue,
        canContinuePlain: valCheck.isPlainScalar,
      });
      if (valCheck.startsBlockScalar) blockScalarIndent = indent;
      if (valCheck.openedQuote) {
        openQuote = {
          quote: valCheck.openedQuote,
          startLine: lineNum,
          minIndent: valCheck.inFlow ? -1 : indent,
          inFlow: Boolean(valCheck.inFlow),
        };
      }
      continue;
    }

    // Allow indented plain-scalar continuation line only when immediately following an inline plain scalar at smaller indent
    const topParent = parentStack.length > 0 ? parentStack[parentStack.length - 1] : null;
    if (topParent && topParent.canContinuePlain && indent > topParent.indent) {
      const qCheck = checkYamlQuotedScalar(trimmed, lineNum);
      if (!qCheck.ok) return { valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
      if (qCheck.openedQuote) {
        openQuote = { quote: qCheck.openedQuote, startLine: lineNum, minIndent: topParent.indent, inFlow: false };
      }
      continue;
    }

    return {
      valid: false,
      errorLine: lineNum,
      errorMessage: 'Expected YAML key: value mapping or - list item',
    };
  }

  if (openQuote) {
    return {
      valid: false,
      errorLine: openQuote.startLine,
      errorMessage: 'Unterminated quoted string',
    };
  }

  if (flowStack.length > 0) {
    const top = flowStack[flowStack.length - 1];
    return {
      valid: false,
      errorLine: top.line,
      errorMessage: top.ch === '[' ? 'Unclosed flow sequence [' : 'Unclosed flow mapping {',
    };
  }

  return { valid: true, errorLine: null, errorMessage: null };
}

function validateYamlValuePart(val, lineNum, indent, flowStack) {
  if (!val || val.startsWith('#') || YAML_NODE_PROP_ONLY_RE.test(val)) {
    return {
      ok: true,
      hasInlineValue: false,
      isPlainScalar: false,
      startsBlockScalar: false,
      openedQuote: null,
      inFlow: false,
    };
  }
  if (YAML_BLOCK_SCALAR_RE.test(val)) {
    return {
      ok: true,
      hasInlineValue: true,
      isPlainScalar: false,
      startsBlockScalar: true,
      openedQuote: null,
      inFlow: false,
    };
  }
  if (val.startsWith('[') || val.startsWith('{')) {
    const flowRes = scanYamlFlow(val, lineNum, flowStack);
    if (!flowRes.ok) {
      return { ok: false, valid: false, errorLine: flowRes.errorLine, errorMessage: flowRes.errorMessage };
    }
    return {
      ok: true,
      hasInlineValue: true,
      isPlainScalar: false,
      startsBlockScalar: false,
      openedQuote: flowRes.openedQuote || null,
      inFlow: Boolean(flowRes.openedQuote),
    };
  }
  const qCheck = checkYamlQuotedScalar(val, lineNum);
  if (!qCheck.ok) {
    return { ok: false, valid: false, errorLine: qCheck.errorLine, errorMessage: qCheck.errorMessage };
  }
  const isQuoted = val[0] === '"' || val[0] === "'";
  return {
    ok: true,
    hasInlineValue: true,
    isPlainScalar: !isQuoted,
    startsBlockScalar: false,
    openedQuote: qCheck.openedQuote || null,
    inFlow: false,
  };
}

function quotePosixSingle(str) {
  return `'${String(str ?? '').replace(/'/g, "'\\''")}'`;
}

function resolveEnvOverrideDir(explicitDir, envKey, opts, fallbackDir) {
  if (typeof explicitDir === 'string' && explicitDir.trim()) return explicitDir.trim();
  const callerEnv = opts?.env && typeof opts.env === 'object' ? opts.env : null;
  if (callerEnv && typeof callerEnv[envKey] === 'string' && callerEnv[envKey].trim()) {
    return callerEnv[envKey].trim();
  }
  const isIsolatedHome = Boolean(opts && opts.homeDir !== undefined && !opts._isDefaultHomeDir);
  if (!isIsolatedHome && !callerEnv && typeof process.env[envKey] === 'string' && process.env[envKey].trim()) {
    return process.env[envKey].trim();
  }
  return fallbackDir;
}

function verifyNoSymlinkSegments(targetPath) {
  if (typeof targetPath !== 'string' || !targetPath) return false;
  const resolved = path.resolve(targetPath);
  const root = path.parse(resolved).root;
  if (!root) return false;
  const rel = resolved.slice(root.length);
  if (!rel) return true;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = root;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst || lst.isSymbolicLink() || !lst.isDirectory()) return false;
  }
  return true;
}

/**
 * Open and read a local non-symlink regular file through a single file descriptor with O_NOFOLLOW
 * (and ancestor resolution + parent/leaf identity re-verification) to prevent TOCTOU symlink swaps.
 */
function openAndReadNoFollowSingleFd(filePath, maxBytes = MAX_CONFIG_VALIDATION_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  if (isRemoteOrWslUncPathLocal(filePath) || isProtectedAuthFile(filePath)) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  const parentRes = resolveLocalPathSafe(path.dirname(filePath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  const parentPreStat = lstatSafe(parentRes.path);
  if (!parentPreStat || parentPreStat.isSymbolicLink() || !parentPreStat.isDirectory()) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  if (!verifyNoSymlinkSegments(parentRes.path)) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  const leafName = path.basename(filePath);
  const leafPath = path.join(parentRes.path, leafName);
  if (isProtectedAuthFile(leafPath) || isRemoteOrWslUncPathLocal(leafPath)) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }

  // Capture leaf lstat identity prior to openSync(..., O_NOFOLLOW) on all platforms.
  const leafPreStat = lstatSafe(leafPath);
  if (!leafPreStat || leafPreStat.isSymbolicLink() || !leafPreStat.isFile()) {
    return { status: 'skip', text: '', sizeBytes: 0 };
  }
  if (IS_WIN && /~[0-9]/.test(leafName)) {
    try {
      const nativePath = fs.realpathSync.native(leafPath);
      if (!nativePath || isProtectedAuthFile(nativePath) || isRemoteOrWslUncPathLocal(nativePath)) {
        return { status: 'skip', text: '', sizeBytes: 0 };
      }
    } catch {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
  }

  const cap =
    typeof maxBytes === 'number' && Number.isFinite(maxBytes) && maxBytes >= 0
      ? Math.floor(maxBytes)
      : MAX_CONFIG_VALIDATION_BYTES;
  const openFlags = fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0);
  let fd = null;
  try {
    fd = fs.openSync(leafPath, openFlags);
    const st = fs.fstatSync(fd);
    if (!st.isFile()) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (leafPreStat.ino && st.ino && (leafPreStat.ino !== st.ino || leafPreStat.dev !== st.dev)) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    // Re-verify parent directory identity & symlink-free segment walk after opening fd
    const parentPostStat = lstatSafe(parentRes.path);
    if (!parentPostStat || parentPostStat.isSymbolicLink() || !parentPostStat.isDirectory()) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (
      parentPreStat.ino &&
      parentPostStat.ino &&
      (parentPreStat.ino !== parentPostStat.ino || parentPreStat.dev !== parentPostStat.dev)
    ) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (!verifyNoSymlinkSegments(parentRes.path)) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    const leafPostStat = lstatSafe(leafPath);
    if (!leafPostStat || leafPostStat.isSymbolicLink() || !leafPostStat.isFile()) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    if (leafPostStat.ino && st.ino && (leafPostStat.ino !== st.ino || leafPostStat.dev !== st.dev)) {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    const fileSize = Number(st.size);
    if (fileSize > cap) {
      return { status: 'oversized', text: '', sizeBytes: fileSize };
    }
    const chunks = [];
    let offset = 0;
    const chunkSize = Math.min(Math.max(fileSize + 1, 4096), Math.min(cap + 1, 65536));
    while (offset <= cap) {
      const toRead = Math.min(chunkSize, cap + 1 - offset);
      const buf = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, buf, 0, toRead, offset);
      if (n <= 0) break;
      chunks.push(n === toRead ? buf : buf.subarray(0, n));
      offset += n;
    }
    if (offset > cap) {
      return { status: 'oversized', text: '', sizeBytes: Math.max(fileSize, offset) };
    }
    const text =
      chunks.length === 0
        ? ''
        : chunks.length === 1
          ? chunks[0].toString('utf8')
          : Buffer.concat(chunks, offset).toString('utf8');
    return { status: 'ok', text, sizeBytes: offset };
  } catch (err) {
    const code = err?.code;
    if (code === 'ENOENT' || code === 'ENOTDIR' || code === 'ELOOP' || code === 'EMLINK' || code === 'EISDIR') {
      return { status: 'skip', text: '', sizeBytes: 0 };
    }
    return { status: 'unreadable', text: '', sizeBytes: 0 };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

function buildGlobalConfigTargets(home, localAppData, effectivePlatform = process.platform, xdgConfigHome = null) {
  if (!home) return [];
  const ocConfigDir = xdgConfigHome || path.join(home, '.config');
  const targets = [
    { filePath: path.join(home, '.claude.json'), harness: 'claude', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.claude', 'settings.json'), harness: 'claude', format: 'json', scope: 'global' },
    { filePath: path.join(ocConfigDir, 'opencode', 'opencode.json'), harness: 'opencode', format: 'jsonc', scope: 'global' },
    { filePath: path.join(ocConfigDir, 'opencode', 'opencode.jsonc'), harness: 'opencode', format: 'jsonc', scope: 'global' },
    { filePath: path.join(home, '.cursor', 'mcp.json'), harness: 'cursor', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.gemini', 'settings.json'), harness: 'gemini', format: 'json', scope: 'global' },
    { filePath: path.join(home, '.codex', 'config.toml'), harness: 'codex', format: 'toml', scope: 'global' },
    { filePath: path.join(home, '.hermes', 'config.yaml'), harness: 'hermes', format: 'yaml', scope: 'global' },
  ];
  if (effectivePlatform === 'win32' && localAppData) {
    const winHermesYaml = path.join(localAppData, 'hermes', 'config.yaml');
    if (normalizeFsPath(winHermesYaml) !== normalizeFsPath(path.join(home, '.hermes', 'config.yaml'))) {
      targets.push({ filePath: winHermesYaml, harness: 'hermes', format: 'yaml', scope: 'global' });
    }
  }
  return targets;
}

function buildProjectConfigTargets(cwd) {
  if (!cwd) return [];
  return [
    { filePath: path.join(cwd, '.mcp.json'), harness: 'claude', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, '.claude', 'settings.json'), harness: 'claude', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, '.claude', 'settings.local.json'), harness: 'claude', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, '.gemini', 'settings.json'), harness: 'gemini', format: 'json', scope: 'project' },
    { filePath: path.join(cwd, 'opencode.json'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, 'opencode.jsonc'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, '.opencode', 'opencode.json'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, '.opencode', 'opencode.jsonc'), harness: 'opencode', format: 'jsonc', scope: 'project' },
    { filePath: path.join(cwd, '.codex', 'config.toml'), harness: 'codex', format: 'toml', scope: 'project' },
  ];
}

/**
 * Validate syntax of existing global and project-scoped harness config files (JSON, JSONC, TOML, YAML).
 * Read-only, single-FD O_NOFOLLOW bounded at 512 KiB, rejects leaf symlinks, skips protected auth files, and never exposes secret values.
 */
export function validateConfigSyntax(opts = {}) {
  const effectivePlatform = opts.platform || process.platform;
  const home =
    opts.homeDir === undefined
      ? os.homedir()
      : typeof opts.homeDir === 'string' && opts.homeDir.trim()
        ? opts.homeDir.trim()
        : null;
  const localAppData = resolveEnvOverrideDir(
    opts.localAppDataDir,
    'LOCALAPPDATA',
    opts,
    home ? path.join(home, 'AppData', 'Local') : null
  );
  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    home ? path.join(home, '.config') : null
  );
  const cwd =
    opts.cwd !== undefined
      ? typeof opts.cwd === 'string' && opts.cwd.trim()
        ? opts.cwd
        : null
      : opts.homeDir !== undefined
        ? null
        : process.cwd();
  const maxBytes =
    typeof opts.maxBytes === 'number' && Number.isFinite(opts.maxBytes) && opts.maxBytes >= 0
      ? Math.floor(opts.maxBytes)
      : MAX_CONFIG_VALIDATION_BYTES;

  const defaultTargets = [
    ...buildGlobalConfigTargets(home, localAppData, effectivePlatform, xdgConfigHome),
    ...buildProjectConfigTargets(cwd),
  ];

  const targets = Array.isArray(opts.files) ? opts.files : defaultTargets;
  const results = [];
  const seen = new Set();

  for (const target of targets) {
    if (!target?.filePath) continue;
    const norm = normalizeFsPath(target.filePath);
    if (seen.has(norm)) continue;
    seen.add(norm);

    const readRes = openAndReadNoFollowSingleFd(target.filePath, maxBytes);
    if (readRes.status === 'skip') continue;

    const fmt = String(target.format || 'json').toLowerCase();
    const scope = target.scope || 'global';

    if (readRes.status === 'oversized') {
      const limitLabel = formatLimitBytes(maxBytes);
      results.push({
        filePath: target.filePath,
        harness: target.harness || 'unknown',
        format: fmt,
        scope,
        status: 'skipped',
        valid: null,
        sizeBytes: readRes.sizeBytes,
        maxBytes,
        errorLine: null,
        errorMessage: `Skipped (>${limitLabel} validation limit)`,
      });
      continue;
    }

    if (readRes.status === 'unreadable') {
      results.push({
        filePath: target.filePath,
        harness: target.harness || 'unknown',
        format: fmt,
        scope,
        status: 'unreadable',
        valid: null,
        errorLine: null,
        errorMessage: 'Unable to read config file',
      });
      continue;
    }

    const raw = readRes.text;
    let res;
    if (fmt === 'json') {
      res = validateJsonOrJsonc(raw, false);
    } else if (fmt === 'jsonc') {
      res = validateJsonOrJsonc(raw, true);
    } else if (fmt === 'toml') {
      res = validateTomlSyntax(raw);
    } else if (fmt === 'yaml' || fmt === 'yml') {
      res = validateYamlSyntax(raw);
    } else {
      res = { valid: true, errorLine: null, errorMessage: null };
    }

    results.push({
      filePath: target.filePath,
      harness: target.harness || 'unknown',
      format: fmt,
      scope,
      status: res.valid ? 'valid' : 'invalid',
      valid: Boolean(res.valid),
      errorLine: res.errorLine ?? null,
      errorMessage: res.errorMessage ?? null,
      ...(Array.isArray(res.warnings) && res.warnings.length > 0 ? { warnings: res.warnings } : {}),
    });
  }

  return results;
}

const SHELL_INTERPRETER_NAMES = new Set(['sh', 'bash', 'bash.exe', 'dash', 'zsh', 'ksh']);
const HOOK_RUNNER_NAMES = new Set([
  'bash',
  'bash.exe',
  'sh',
  'dash',
  'zsh',
  'ksh',
  'node',
  'node.exe',
  'python',
  'python.exe',
  'python3',
  'python3.exe',
  'ruby',
  'perl',
  'bun',
  'bun.exe',
  'deno',
  'deno.exe',
  'tsx',
  'pwsh',
  'pwsh.exe',
  'powershell',
  'powershell.exe',
]);
const HOOK_SCRIPT_EXT_RE = /\.(?:sh|bash|zsh|py|js|mjs|cjs|ts|mts|cts|rb|pl|ps1|bat|cmd)$/i;
const NPX_VALUE_FLAGS = new Set(['-p', '--package', '-c', '--call', '--userconfig', '--cache', '--prefix']);
const UVX_VALUE_FLAGS = new Set([
  '--from',
  '--with',
  '--with-editable',
  '--with-requirements',
  '--python',
  '-p',
  '--index',
  '--default-index',
  '--index-url',
  '--extra-index-url',
  '--cache-dir',
  '--directory',
  '--project',
  '--config-file',
]);

function isHookInlineCodeFlag(runnerBase, arg) {
  if (typeof arg !== 'string' || !arg.startsWith('-')) return false;
  const lower = arg.toLowerCase();
  const flagName = lower.includes('=') ? lower.slice(0, lower.indexOf('=')) : lower;

  if (SHELL_INTERPRETER_NAMES.has(runnerBase)) {
    if (arg.startsWith('--')) return false;
    // Shell `-e` means errexit, NOT inline code; only `-c` (or short cluster containing `c` like `-lc`) is inline code
    return flagName === '-c' || (/^-[a-z]+$/i.test(arg) && arg.slice(1).includes('c'));
  }
  if (runnerBase.startsWith('python')) {
    return flagName === '-c' || flagName === '-m' || (/^-[a-z]+$/i.test(arg) && /[cm]/.test(arg.slice(1)));
  }
  if (runnerBase.startsWith('pwsh') || runnerBase.startsWith('powershell')) {
    return (
      flagName === '-c' ||
      flagName === '-command' ||
      flagName === '--command' ||
      flagName === '-encodedcommand' ||
      flagName === '-enc' ||
      flagName === '-ec'
    );
  }
  if (runnerBase === 'perl') {
    return flagName === '-e' || arg === '-E' || (/^-[a-zA-Z]+$/.test(arg) && /[eE]/.test(arg.slice(1)));
  }
  if (runnerBase === 'ruby') {
    return flagName === '-e' || (/^-[a-z]+$/i.test(arg) && arg.slice(1).includes('e'));
  }
  // node / bun / deno / tsx
  return (
    flagName === '-e' ||
    flagName === '--eval' ||
    flagName === '-p' ||
    flagName === '--print' ||
    (/^-[a-z]+$/i.test(arg) && /[ep]/.test(arg.slice(1)))
  );
}

function isRemoteOrWslUncPathLocal(p) {
  if (typeof p !== 'string') return false;
  const trimmed = p.trimStart();
  if (!trimmed) return false;
  if (/^[\\/]{2}\?[\\/][A-Za-z]:[\\/]/.test(trimmed)) return false;
  return /^[\\/]{2}/.test(trimmed) || isWslUncPath(trimmed);
}

function readTextFileBoundedSafe(filePath, maxBytes = MAX_CONFIG_VALIDATION_BYTES) {
  if (typeof filePath !== 'string' || !filePath.trim()) return null;
  if (isRemoteOrWslUncPathLocal(filePath) || isProtectedAuthFile(filePath)) return null;
  const resolved = resolveLocalPathSafe(filePath, { rejectProtectedAuth: true });
  if (!resolved.ok || !resolved.isFile) return null;
  const res = readFileBoundedSingleFd(
    resolved.path,
    maxBytes,
    resolved.identity ? { expectedIdentity: resolved.identity } : null
  );
  if (!res.ok || res.truncated) return null;
  return res.text;
}

function readJsonFileBoundedSafe(filePath, isJsonc = false) {
  const raw = readTextFileBoundedSafe(filePath, MAX_CONFIG_VALIDATION_BYTES);
  if (raw === null) return null;
  let text = raw.replace(/^\uFEFF/, '');
  if (isJsonc) {
    const stripped = stripJsoncComments(text);
    if (!stripped.ok) return null;
    text = stripped.text;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function tokenizeHookCommand(cmd) {
  const tokens = [];
  if (typeof cmd !== 'string') return tokens;
  let i = 0;
  const len = cmd.length;
  while (i < len) {
    while (i < len && /\s/.test(cmd[i])) i++;
    if (i >= len) break;
    let tok = '';
    while (i < len && !/\s/.test(cmd[i])) {
      const ch = cmd[i];
      if (ch === '"' || ch === "'") {
        const quote = ch;
        i++;
        while (i < len && cmd[i] !== quote) {
          if (cmd[i] === '\\' && quote === '"' && i + 1 < len && (cmd[i + 1] === '"' || cmd[i + 1] === '\\')) {
            tok += cmd[i + 1];
            i += 2;
            continue;
          }
          tok += cmd[i++];
        }
        if (i < len && cmd[i] === quote) i++;
      } else {
        tok += cmd[i++];
      }
    }
    if (tok) tokens.push(tok);
  }
  return tokens;
}

function detectSlowUncachedRunner(rawCommand) {
  const tokens = tokenizeHookCommand(rawCommand);
  if (tokens.length === 0) return null;
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  if (idx >= tokens.length) return null;

  let curTokens = tokens.slice(idx);
  const firstBase = path.win32.basename(curTokens[0]).toLowerCase();
  if ((firstBase === 'cmd' || firstBase === 'cmd.exe') && curTokens.length >= 3 && /^\/c$/i.test(curTokens[1])) {
    curTokens = curTokens.slice(2);
  } else if (
    (firstBase === 'bash' || firstBase === 'sh' || firstBase === 'zsh') &&
    curTokens.length >= 3 &&
    /^-[a-z]*c$/i.test(curTokens[1])
  ) {
    curTokens = tokenizeHookCommand(curTokens[2]);
    let innerIdx = 0;
    while (innerIdx < curTokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(curTokens[innerIdx])) innerIdx++;
    curTokens = curTokens.slice(innerIdx);
  }
  if (curTokens.length === 0) return null;

  const execBase = path.win32.basename(curTokens[0]).toLowerCase();
  let runner = null;
  let flagStartIdx = 1;
  let valueFlags = null;

  if (execBase === 'npx' || execBase === 'npx.cmd') {
    runner = 'npx';
    flagStartIdx = 1;
    valueFlags = NPX_VALUE_FLAGS;
  } else if (execBase === 'uvx' || execBase === 'uvx.exe') {
    runner = 'uvx';
    flagStartIdx = 1;
    valueFlags = UVX_VALUE_FLAGS;
  } else if ((execBase === 'npm' || execBase === 'npm.cmd') && curTokens[1]?.toLowerCase() === 'exec') {
    runner = 'npx';
    flagStartIdx = 2;
    valueFlags = NPX_VALUE_FLAGS;
  } else if (
    (execBase === 'uv' || execBase === 'uv.exe') &&
    curTokens[1]?.toLowerCase() === 'tool' &&
    curTokens[2]?.toLowerCase() === 'run'
  ) {
    runner = 'uvx';
    flagStartIdx = 3;
    valueFlags = UVX_VALUE_FLAGS;
  }
  if (!runner) return null;

  // Scan ONLY runner flags before the first positional package/command argument (or `--`)
  for (let k = flagStartIdx; k < curTokens.length; k++) {
    const tok = curTokens[k];
    if (!tok) continue;
    if (tok === '--' || !tok.startsWith('-')) break;
    const lower = tok.toLowerCase();
    if (lower === '--offline' || lower === '--no-install' || lower === '--no') {
      return null;
    }
    if (!lower.includes('=') && valueFlags && valueFlags.has(lower)) {
      k++;
    }
  }
  return runner;
}

function extractHookLocalScriptPath(rawCommand, { homeDir, baseDir, workDir, scope = 'Workspace' }) {
  const tokens = tokenizeHookCommand(rawCommand);
  if (tokens.length === 0) return null;
  let idx = 0;
  while (idx < tokens.length && /^[A-Za-z_][A-Za-z0-9_]*=/.test(tokens[idx])) idx++;
  if (idx >= tokens.length) return null;

  const first = tokens[idx];
  const firstBase = path.win32.basename(first).toLowerCase();
  let candidate = null;
  let invokedDirectly = false;
  let interpreterIsShell = false;

  if (HOOK_RUNNER_NAMES.has(firstBase)) {
    interpreterIsShell = SHELL_INTERPRETER_NAMES.has(firstBase);
    for (let j = idx + 1; j < tokens.length; j++) {
      const arg = tokens[j];
      if (!arg) continue;
      const lower = arg.toLowerCase();
      if (isHookInlineCodeFlag(firstBase, arg)) {
        return null;
      }
      if (arg === '--') {
        if (j + 1 < tokens.length) candidate = tokens[j + 1];
        break;
      }
      if ((firstBase.startsWith('pwsh') || firstBase.startsWith('powershell')) && (lower === '-file' || lower === '-f')) {
        if (j + 1 < tokens.length) candidate = tokens[j + 1];
        break;
      }
      if (arg.startsWith('-')) continue;
      if (
        /^[A-Za-z]:[\\/]/.test(arg) ||
        arg.startsWith('/') ||
        /^~[\\/]/.test(arg) ||
        arg.includes('/') ||
        arg.includes('\\') ||
        HOOK_SCRIPT_EXT_RE.test(arg)
      ) {
        candidate = arg;
      }
      break;
    }
  } else if (
    /^[A-Za-z]:[\\/]/.test(first) ||
    first.startsWith('/') ||
    /^~[\\/]/.test(first) ||
    /^\.\.?[\\/]/.test(first) ||
    first.includes('/') ||
    first.includes('\\')
  ) {
    candidate = first;
    invokedDirectly = true;
  }

  if (!candidate) return null;
  let expanded = candidate.trim();
  if (/^~[\\/]/.test(expanded) && homeDir) {
    expanded = path.join(homeDir, expanded.slice(2));
  }
  if (workDir) {
    expanded = expanded.replace(/\$\{CLAUDE_PROJECT_DIR\}|\$CLAUDE_PROJECT_DIR\b/g, workDir);
  }
  if (homeDir) {
    expanded = expanded.replace(/\$\{HOME\}|\$HOME\b/g, homeDir);
  }
  if (/\$\{?[A-Za-z_][A-Za-z0-9_]*\}?|%[A-Za-z_][A-Za-z0-9_]*%|\$\(/.test(expanded)) return null;
  if (isRemoteOrWslUncPathLocal(expanded)) return null;

  const isAbs = path.isAbsolute(expanded) || /^[A-Za-z]:[\\/]/.test(expanded);
  let resolved = null;
  if (isAbs) {
    resolved = expanded;
  } else if (scope === 'Global') {
    const candidates = [];
    if (workDir) candidates.push(path.resolve(workDir, expanded));
    if (baseDir && (!workDir || normalizeFsPath(baseDir) !== normalizeFsPath(workDir))) {
      candidates.push(path.resolve(baseDir, expanded));
    }
    resolved =
      candidates.find((cand) => {
        if (isRemoteOrWslUncPathLocal(cand) || isProtectedAuthFile(cand)) return false;
        const parentRes = resolveLocalPathSafe(path.dirname(cand), { rejectProtectedAuth: false });
        if (!parentRes.ok || !parentRes.isDirectory) return false;
        const leafPath = path.join(parentRes.path, path.basename(cand));
        if (isProtectedAuthFile(leafPath)) return false;
        const lst = lstatSafe(leafPath);
        return Boolean(lst && !lst.isSymbolicLink() && lst.isFile());
      }) || null;
  } else {
    resolved = baseDir ? path.resolve(baseDir, expanded) : null;
  }
  if (!resolved || isRemoteOrWslUncPathLocal(resolved) || isProtectedAuthFile(resolved)) return null;
  return { scriptPath: resolved, invokedDirectly, interpreterIsShell };
}

function hasCrlfShebangOnDisk(scriptPath) {
  if (!scriptPath || isProtectedAuthFile(scriptPath) || isRemoteOrWslUncPathLocal(scriptPath)) return false;
  // Walk ancestors component-by-component BEFORE touching leaf so parent symlinks/junctions to remote shares are rejected
  const parentRes = resolveLocalPathSafe(path.dirname(scriptPath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory) return false;
  const leafPath = path.join(parentRes.path, path.basename(scriptPath));
  if (isProtectedAuthFile(leafPath) || isRemoteOrWslUncPathLocal(leafPath)) return false;

  // Reject leaf symlinks strictly before opening
  const lst = lstatSafe(leafPath);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  // Verify canonical leaf identity & Windows 8.3 names, then single-FD bounded read (4 KiB max)
  const leafRes = resolveLocalPathSafe(leafPath, { rejectProtectedAuth: true });
  if (!leafRes.ok || !leafRes.isFile) return false;

  const readRes = readFileBoundedSingleFd(
    leafRes.path,
    MAX_HOOK_SHEBANG_READ_BYTES,
    leafRes.identity ? { expectedIdentity: leafRes.identity } : null
  );
  if (!readRes.ok || !readRes.text) return false;
  const firstNl = readRes.text.indexOf('\n');
  if (firstNl === -1) return false;
  const firstLine = readRes.text.slice(0, firstNl);
  return /^(?:\uFEFF)?#!/.test(firstLine) && firstLine.endsWith('\r');
}

function hasExplicitHookTimeout(entry, parentEntry = null) {
  for (const obj of [entry, parentEntry]) {
    if (!obj || typeof obj !== 'object') continue;
    for (const key of ['timeout', 'timeoutMs', 'timeoutSeconds', 'timeout_ms']) {
      if (typeof obj[key] === 'number' && Number.isFinite(obj[key]) && obj[key] > 0) {
        return true;
      }
    }
  }
  return false;
}

function normalizeMcpCommandAndArgs(rawCommand, rawArgs) {
  if (Array.isArray(rawCommand)) {
    const cmd0 = typeof rawCommand[0] === 'string' ? rawCommand[0].trim() : null;
    const inlineArgs = rawCommand.slice(1).map((a) => (typeof a === 'string' ? a : String(a ?? '')));
    const args =
      inlineArgs.length > 0
        ? inlineArgs
        : Array.isArray(rawArgs)
          ? rawArgs
          : null;
    return { command: cmd0, args };
  }
  const cmdStr = typeof rawCommand === 'string' ? rawCommand.trim() : null;
  const args = Array.isArray(rawArgs) ? rawArgs : null;
  return { command: cmdStr, args };
}

function computeLocalMcpFingerprint(name, cfg, transport, enabled, projectPath = null) {
  const rawCmd = Array.isArray(cfg?.command)
    ? cfg.command
    : typeof cfg?.command === 'string'
      ? cfg.command.trim()
      : null;
  let effectiveCmd = rawCmd;
  if (typeof rawCmd === 'string' && projectPath && /^\.\.?[\\/]/.test(rawCmd)) {
    effectiveCmd = path.resolve(projectPath, rawCmd);
  } else if (Array.isArray(rawCmd) && typeof rawCmd[0] === 'string' && projectPath && /^\.\.?[\\/]/.test(rawCmd[0].trim())) {
    effectiveCmd = [path.resolve(projectPath, rawCmd[0].trim()), ...rawCmd.slice(1)];
  }
  const rawUrl = cfg?.url || cfg?.httpUrl || cfg?.serverUrl || cfg?.endpoint || cfg?.baseUrl || null;
  const envObj =
    cfg?.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)
      ? cfg.env
      : cfg?.environment && typeof cfg.environment === 'object' && !Array.isArray(cfg.environment)
        ? cfg.environment
        : null;
  const headersObj =
    cfg?.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers) ? cfg.headers : null;
  const payload = {
    name: String(name || '').trim().toLowerCase(),
    transport: normalizeTransport(transport),
    command: effectiveCmd,
    args: Array.isArray(cfg?.args) ? cfg.args : null,
    cwd: typeof cfg?.cwd === 'string' ? cfg.cwd.trim() : null,
    url: typeof rawUrl === 'string' ? rawUrl.trim() : null,
    env: canonicalizeForFingerprint(envObj),
    headers: canonicalizeForFingerprint(headersObj),
    enabled: Boolean(enabled),
  };
  return crypto.createHash('sha256').update(JSON.stringify(payload), 'utf8').digest('hex');
}

function extractMcpRecordsFromJsonObj(obj, { source, harnessId, configPath, homeDir = null }) {
  const records = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return records;

  const buildList = (mapObj, entrySource, projectPath = null, disabledNames = null) => {
    const out = [];
    if (!mapObj || typeof mapObj !== 'object' || Array.isArray(mapObj)) return out;
    for (const [name, cfg] of Object.entries(mapObj)) {
      if (typeof name !== 'string' || !name.trim()) continue;
      if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
      const trimmedName = name.trim();
      const disabled =
        cfg.disabled === true ||
        cfg.enabled === false ||
        Boolean(disabledNames && disabledNames.has(trimmedName.toLowerCase()));
      const rawUrl = cfg.url || cfg.httpUrl || cfg.serverUrl || cfg.endpoint || cfg.baseUrl || null;
      const rawTransport = typeof cfg.type === 'string' ? cfg.type : typeof cfg.transport === 'string' ? cfg.transport : null;
      const transport = normalizeTransport(rawTransport || (rawUrl ? 'http' : 'stdio'));
      const { command, args } = normalizeMcpCommandAndArgs(cfg.command, cfg.args);
      const record = {
        name: trimmedName,
        source: entrySource,
        harnessId,
        configPath,
        projectPath,
        transport,
        command,
        args,
        enabled: !disabled,
        disabled,
      };
      const fingerprint = computeLocalMcpFingerprint(trimmedName, cfg, transport, !disabled, projectPath);
      out.push({ record, fingerprint });
    }
    return out;
  };

  const globalList = buildList(obj.mcpServers || obj.mcp_servers || obj.mcp || null, source);
  const globalFingerprints = new Set(globalList.map((r) => r.fingerprint));
  for (const r of globalList) records.push(r.record);

  if (obj.projects && typeof obj.projects === 'object' && !Array.isArray(obj.projects)) {
    const seenProjects = new Set();
    for (const [rawProjDir, projCfg] of Object.entries(obj.projects)) {
      if (typeof rawProjDir !== 'string' || !rawProjDir.trim()) continue;
      if (!projCfg || typeof projCfg !== 'object' || Array.isArray(projCfg)) continue;
      const projRoot = projCfg.mcpServers || projCfg.mcp_servers || null;
      if (!projRoot || typeof projRoot !== 'object' || Array.isArray(projRoot)) continue;

      const exactProjPath = homeDir ? expandHomePath(rawProjDir, homeDir) : rawProjDir;
      const isRemoteProj = isRemoteOrWslUncPathLocal(rawProjDir) || isRemoteOrWslUncPathLocal(exactProjPath);
      if (!isRemoteProj) {
        const projRes = resolveLocalPathSafe(exactProjPath, { rejectProtectedAuth: false });
        if (projRes.ok) {
          if (!projRes.isDirectory) continue;
        } else if (projRes.reason === 'not-found' || projRes.reason === 'broken-symlink') {
          continue;
        }
      }

      const isWinDriveRoot = IS_WIN && /^[A-Za-z]:[\\/]+$/.test(exactProjPath);
      const effectiveProjPath = isWinDriveRoot
        ? `${exactProjPath.slice(0, 2)}\\`
        : IS_WIN
          ? exactProjPath.replace(/[\\/]+$/, '') || exactProjPath
          : exactProjPath.replace(/\/+$/, '') || exactProjPath;
      const projDedupKey = IS_WIN ? effectiveProjPath.toLowerCase() : effectiveProjPath;
      if (seenProjects.has(projDedupKey)) continue;
      seenProjects.add(projDedupKey);

      const projBase = path.basename(effectiveProjPath) || effectiveProjPath;
      const disabledNames = new Set(
        Array.isArray(projCfg.disabledMcpjsonServers)
          ? projCfg.disabledMcpjsonServers.filter((n) => typeof n === 'string').map((n) => n.trim().toLowerCase())
          : []
      );
      const projList = buildList(projRoot, `${source} (project: ${projBase})`, effectiveProjPath, disabledNames);
      for (const item of projList) {
        if (globalFingerprints.has(item.fingerprint)) continue;
        records.push(item.record);
      }
    }
  }
  return records;
}

function extractCodexTomlMcpRecords(text, configPath) {
  const records = [];
  if (typeof text !== 'string' || !text) return records;
  const lines = text.split(/\r?\n/);
  let current = null;

  const flush = () => {
    if (!current) return;
    const transport = normalizeTransport(current.transport || (current.url ? 'http' : 'stdio'));
    records.push({
      name: current.name,
      source: 'Codex CLI',
      harnessId: 'codex',
      configPath,
      projectPath: null,
      transport,
      command: current.command,
      args: current.args,
      enabled: current.enabled,
      disabled: current.disabled,
    });
    current = null;
  };

  for (let lineIdx = 0; lineIdx < lines.length; lineIdx++) {
    const rawLine = lines[lineIdx];
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const sec = line.match(/^\[mcp_servers\.([^\].\s"]+)\]$/i) || line.match(/^\[mcp_servers\."([^"]+)"\]$/i);
    if (sec) {
      flush();
      current = {
        name: sec[1],
        command: null,
        args: null,
        url: null,
        transport: null,
        enabled: true,
        disabled: false,
      };
      continue;
    }
    if (line.startsWith('[')) {
      flush();
      continue;
    }
    if (!current) continue;

    const cmdM = line.match(/^command\s*=\s*(.+)$/);
    if (cmdM) {
      const val = parseTomlStringValue(cmdM[1]);
      if (val !== null) current.command = val.trim() || null;
      continue;
    }
    const argsM = line.match(/^args\s*=\s*(.*)$/);
    if (argsM) {
      const rhs = argsM[1].trimStart();
      if (rhs.startsWith('[')) {
        const openCol = rawLine.indexOf('[');
        const arrRes = parseTomlStringArray(lines, lineIdx, openCol + 1);
        lineIdx = arrRes.endLineIdx;
        if (arrRes.ok) {
          current.args = arrRes.items.filter((s) => typeof s === 'string');
        }
      }
      continue;
    }
    const urlM = line.match(/^url\s*=\s*(.+)$/);
    if (urlM) {
      const val = parseTomlStringValue(urlM[1]);
      if (val !== null) {
        current.url = val.trim() || null;
        if (current.url && !current.transport) current.transport = 'http';
      }
      continue;
    }
    const typeM = line.match(/^(?:type|transport)\s*=\s*(.+)$/);
    if (typeM) {
      const val = parseTomlStringValue(typeM[1]);
      if (val !== null && val.trim()) current.transport = val.trim();
      continue;
    }
    const enabledM = line.match(/^enabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (enabledM) {
      current.enabled = enabledM[1].toLowerCase() === 'true';
      current.disabled = !current.enabled;
      continue;
    }
    const disabledM = line.match(/^disabled\s*=\s*(true|false)(?:\s*(?:#.*)?$)/i);
    if (disabledM) {
      current.disabled = disabledM[1].toLowerCase() === 'true';
      current.enabled = !current.disabled;
    }
  }
  flush();
  return records;
}

function resolveOptionalCwd(opts) {
  if (opts && Object.hasOwn(opts, 'cwd') && opts.cwd !== undefined) {
    return typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  }
  return process.cwd();
}

function collectWindowsMcpIssues(ecosystem, opts = {}) {
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const items = [];
  const issues = [];
  if (!isWin) return { items, issues };

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveOptionalCwd(opts);
  const appDataDir =
    typeof opts.appDataDir === 'string' && opts.appDataDir.trim()
      ? opts.appDataDir.trim()
      : homeDir
        ? path.join(homeDir, 'AppData', 'Roaming')
        : null;

  const byKey = new Map();
  const makeRecKey = (rec) => {
    const h = String(rec.harnessId || rec.source || 'unknown').toLowerCase();
    const cfg = rec.configPath ? normalizeFsPath(rec.configPath) : '';
    const proj = rec.projectPath ? normalizeFsPath(rec.projectPath) : '';
    const n = String(rec.name || '').trim().toLowerCase();
    return `${h}\0${cfg}\0${proj}\0${n}`;
  };

  // 1. Seed from ecosystem.mcpServers
  const configFilesToInspect = new Map();
  const tomlFilesToInspect = new Map();
  for (const s of ecosystem?.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    const disabled = s.enabled === false || s.disabled === true || s.status === 'disabled';
    const { command, args } = normalizeMcpCommandAndArgs(s.command, s.args);
    const rec = {
      name: s.name,
      source: s.source || s.harnessId || 'unknown',
      harnessId: s.harnessId || 'unknown',
      configPath: s.configPath || null,
      projectPath: s.projectPath || null,
      transport: normalizeTransport(s.transport || (s.url ? 'http' : 'stdio')),
      command,
      args,
      enabled: !disabled,
      disabled,
    };
    byKey.set(makeRecKey(rec), rec);
    if (typeof s.configPath === 'string' && /\.(?:json|jsonc)$/i.test(s.configPath)) {
      const normCfg = normalizeFsPath(s.configPath);
      if (!configFilesToInspect.has(normCfg)) {
        configFilesToInspect.set(normCfg, {
          filePath: s.configPath,
          source: s.source || s.harnessId || 'MCP',
          harnessId: s.harnessId || 'unknown',
          isJsonc: s.configPath.toLowerCase().endsWith('.jsonc'),
        });
      }
    } else if (typeof s.configPath === 'string' && /\.toml$/i.test(s.configPath)) {
      const normCfg = normalizeFsPath(s.configPath);
      if (!tomlFilesToInspect.has(normCfg)) {
        tomlFilesToInspect.set(normCfg, s.configPath);
      }
    }
  }

  // 2. Add standard JSON/JSONC & Codex TOML MCP configs under homeDir / cwd when provided
  const addCfgTarget = (filePath, source, harnessId, isJsonc = false) => {
    if (!filePath) return;
    const normCfg = normalizeFsPath(filePath);
    if (!configFilesToInspect.has(normCfg)) {
      configFilesToInspect.set(normCfg, { filePath, source, harnessId, isJsonc });
    }
  };
  if (homeDir) {
    addCfgTarget(path.join(homeDir, '.claude.json'), 'Claude Code', 'claude');
    addCfgTarget(path.join(homeDir, '.cursor', 'mcp.json'), 'Cursor', 'cursor');
    addCfgTarget(path.join(homeDir, '.gemini', 'settings.json'), 'Gemini CLI', 'gemini');
    addCfgTarget(path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), 'Antigravity', 'agy');
    addCfgTarget(path.join(homeDir, '.config', 'opencode', 'opencode.json'), 'OpenCode', 'opencode', true);
    addCfgTarget(path.join(homeDir, '.config', 'opencode', 'opencode.jsonc'), 'OpenCode', 'opencode', true);
    if (appDataDir) {
      addCfgTarget(path.join(appDataDir, 'Claude', 'claude_desktop_config.json'), 'Claude Desktop', 'claude-desktop');
    }
    const codexToml = path.join(homeDir, '.codex', 'config.toml');
    const normCodex = normalizeFsPath(codexToml);
    if (!tomlFilesToInspect.has(normCodex)) {
      tomlFilesToInspect.set(normCodex, codexToml);
    }
  }
  if (cwd) {
    addCfgTarget(path.join(cwd, '.mcp.json'), 'Workspace (.mcp.json)', 'claude');
    addCfgTarget(path.join(cwd, 'opencode.json'), 'OpenCode', 'opencode', true);
    addCfgTarget(path.join(cwd, 'opencode.jsonc'), 'OpenCode', 'opencode', true);
  }

  const mergeRecords = (extracted) => {
    for (const rec of extracted) {
      const key = makeRecKey(rec);
      const existing = byKey.get(key);
      if (existing) {
        if ((!existing.args || existing.args.length === 0) && Array.isArray(rec.args) && rec.args.length > 0) {
          existing.args = rec.args;
        }
        if (!existing.command && rec.command) {
          existing.command = rec.command;
        }
      } else {
        byKey.set(key, rec);
      }
    }
  };

  for (const target of configFilesToInspect.values()) {
    const obj = readJsonFileBoundedSafe(target.filePath, target.isJsonc);
    if (!obj) continue;
    mergeRecords(
      extractMcpRecordsFromJsonObj(obj, {
        source: target.source,
        harnessId: target.harnessId,
        configPath: target.filePath,
        homeDir,
      })
    );
  }

  for (const tomlPath of tomlFilesToInspect.values()) {
    const rawToml = readTextFileBoundedSafe(tomlPath, MAX_CONFIG_VALIDATION_BYTES);
    if (!rawToml) continue;
    mergeRecords(extractCodexTomlMcpRecords(rawToml, tomlPath));
  }

  for (const rec of byKey.values()) {
    if (!rec.enabled || rec.disabled) continue;
    if (isRemoteTransport(rec.transport)) {
      continue;
    }

    const rawCmd = rec.command;
    let cmdStr = null;
    let arg0 = null;
    if (Array.isArray(rawCmd)) {
      cmdStr = typeof rawCmd[0] === 'string' ? rawCmd[0].trim() : null;
      arg0 = typeof rawCmd[1] === 'string' ? rawCmd[1].trim() : Array.isArray(rec.args) && typeof rec.args[0] === 'string' ? rec.args[0].trim() : null;
    } else if (typeof rawCmd === 'string') {
      cmdStr = rawCmd.trim();
      arg0 = Array.isArray(rec.args) && typeof rec.args[0] === 'string' ? rec.args[0].trim() : null;
    }
    if (!cmdStr) continue;

    const cleanCmd = cmdStr.replace(/^["']|["']$/g, '');
    const cmdBase = path.win32.basename(cleanCmd).toLowerCase();
    const projSuffix = rec.projectPath ? `${rec.projectPath}:` : '';
    const sourceLabel = rec.source || rec.harnessId || 'unknown';

    const safeMcpMeta = {
      name: rec.name,
      source: sourceLabel,
      harnessId: rec.harnessId,
      configPath: rec.configPath,
      projectPath: rec.projectPath,
      transport: rec.transport,
      enabled: rec.enabled,
      disabled: rec.disabled,
    };

    // Check 1: Mangled MSYS2 / Git Bash `/c` -> `C:/` argument
    if ((cmdBase === 'cmd' || cmdBase === 'cmd.exe') && typeof arg0 === 'string' && MSYS_MANGLED_DRIVE_ARG_RE.test(arg0)) {
      const record = {
        name: rec.name,
        harnessId: rec.harnessId,
        source: sourceLabel,
        configPath: rec.configPath,
        issueKind: 'msys-pathconv',
        mangledArg: arg0,
      };
      issues.push(record);
      items.push({
        key: `mcp-win-mangled:${rec.harnessId || sourceLabel}:${projSuffix}${rec.name}`,
        kind: 'mcp-broken',
        severity: 'error',
        title: `MCP ${rec.name} (${sourceLabel}) — mangled Git Bash /c arg`,
        subtitle: `mangled ${arg0}`,
        detail: `MCP server "${rec.name}" invokes "${cmdBase}" with args[0] = "${arg0}" instead of "/c". Git Bash / MSYS2 path conversion turns "/c" into "${arg0}". Fix: replace "${arg0}" with "/c" in the config, or prefix CLI commands with MSYS_NO_PATHCONV=1.`,
        harness: rec.harnessId || sourceLabel,
        path: rec.configPath || null,
        sizeBytes: 0,
        mcp: { ...safeMcpMeta, target: `${cmdBase} ${arg0}` },
        winMcpIssue: 'msys-pathconv',
        actions: rec.configPath ? ['open-config', 'preview'] : [],
      });
      continue;
    }

    // Check 2: Bare `npx` or `uvx` stdio MCP command on Windows
    if (/^(?:npx|uvx)$/i.test(cleanCmd)) {
      const runner = cleanCmd.toLowerCase();
      const record = {
        name: rec.name,
        harnessId: rec.harnessId,
        source: sourceLabel,
        configPath: rec.configPath,
        issueKind: 'bare-runner',
        runner,
      };
      issues.push(record);
      const detail =
        runner === 'npx'
          ? `MCP server "${rec.name}" uses bare "npx" on Windows. Many harnesses cannot spawn .cmd shims directly without shell wrapping — prefer a direct binary/node entry or wrap with "cmd" + ["/c", "npx", ...] (note: "cmd /c npx" has shell-wrapper signal/quoting caveats, and Git Bash requires MSYS_NO_PATHCONV=1 so "/c" is not mangled to "C:/").`
          : `MCP server "${rec.name}" uses bare "uvx" on Windows. Prefer a direct installed executable path (or "cmd" + ["/c", "uvx", ...] where a harness requires shell wrapping, noting "cmd /c" signal/quoting caveats and Git Bash MSYS_NO_PATHCONV=1).`;
      items.push({
        key: `mcp-win-runner:${rec.harnessId || sourceLabel}:${projSuffix}${rec.name}`,
        kind: 'mcp-windows',
        severity: 'warn',
        title: `MCP ${rec.name} (${sourceLabel}) — bare ${runner} on Windows`,
        subtitle: `bare ${runner}`,
        detail,
        harness: rec.harnessId || sourceLabel,
        path: rec.configPath || null,
        sizeBytes: 0,
        mcp: { ...safeMcpMeta, target: runner },
        winMcpIssue: 'bare-runner',
        runner,
        actions: rec.configPath ? ['fix-mcp-windows', 'open-config', 'preview'] : [],
      });
    }
  }

  return { items, issues };
}

function extractSettingsHookRecords(obj, { harness, settingsPath, scope, disableAllHooks }) {
  const records = [];
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return records;
  if (disableAllHooks || !obj.hooks || typeof obj.hooks !== 'object' || Array.isArray(obj.hooks)) return records;

  const normSettingsPath = normalizeFsPath(settingsPath || '');
  for (const [event, rawEntries] of Object.entries(obj.hooks)) {
    const list = Array.isArray(rawEntries) ? rawEntries : [rawEntries];
    let idx = 0;
    for (const entry of list) {
      if (!entry) continue;
      if (typeof entry === 'string') {
        records.push({
          id: `hook:${harness}:${scope}:${normSettingsPath}:${event}:${++idx}`,
          harness,
          event,
          name: event,
          scope,
          path: settingsPath,
          command: entry,
          hasTimeout: false,
          timeoutKnown: true,
          isAsync: false,
          enabled: true,
        });
        continue;
      }
      if (typeof entry !== 'object') continue;
      const matcher = typeof entry.matcher === 'string' && entry.matcher.trim() ? entry.matcher.trim() : null;
      const nested = Array.isArray(entry.hooks) ? entry.hooks : [entry];
      for (const h of nested) {
        if (!h) continue;
        const enabled =
          entry.enabled !== false &&
          entry.disabled !== true &&
          (typeof h !== 'object' || (h.enabled !== false && h.disabled !== true));
        if (!enabled) continue;

        const explicitType =
          typeof h === 'object' && typeof h.type === 'string' && h.type.trim() ? h.type.trim().toLowerCase() : null;
        if (explicitType === 'prompt' || explicitType === 'agent' || explicitType === 'http') continue;
        if (typeof h === 'object' && !h.command && (h.prompt || h.url)) continue;

        const rawCmd = typeof h === 'string' ? h : typeof h.command === 'string' ? h.command.trim() : null;
        if (!rawCmd) continue;

        const isAsync = Boolean(
          (typeof h === 'object' && (h.async === true || h.background === true)) ||
            entry.async === true ||
            entry.background === true
        );
        records.push({
          id: `hook:${harness}:${scope}:${normSettingsPath}:${event}:${matcher || 'any'}:${++idx}`,
          harness,
          event,
          name: matcher ? `${event} (${matcher})` : event,
          scope,
          path: settingsPath,
          command: rawCmd,
          hasTimeout: hasExplicitHookTimeout(h, entry),
          timeoutKnown: true,
          isAsync,
          enabled: true,
        });
      }
    }
  }
  return records;
}

function collectHookHygieneIssues(ecosystem, opts = {}) {
  const items = [];
  const issues = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveOptionalCwd(opts);
  const hasDistinctWorkspace = Boolean(cwd && (!homeDir || normalizeFsPath(cwd) !== normalizeFsPath(homeDir)));

  const parsedSettingsPaths = new Set();
  const hookRecords = [];

  // 1. Read Claude Code settings layers on disk (respecting disableAllHooks precedence)
  if (homeDir || cwd) {
    const claudeLayers = [
      ...(homeDir
        ? [
            { path: path.join(homeDir, '.claude', 'settings.json'), scope: 'Global' },
            { path: path.join(homeDir, '.claude', 'settings.local.json'), scope: 'Global' },
          ]
        : []),
      ...(hasDistinctWorkspace
        ? [
            { path: path.join(cwd, '.claude', 'settings.json'), scope: 'Workspace' },
            { path: path.join(cwd, '.claude', 'settings.local.json'), scope: 'Workspace' },
          ]
        : []),
    ].map((layer) => ({ ...layer, obj: readJsonFileBoundedSafe(layer.path, false) }));

    let claudeDisableAll = false;
    for (const layer of claudeLayers) {
      if (layer.obj) {
        parsedSettingsPaths.add(normalizeFsPath(layer.path));
        if (typeof layer.obj.disableAllHooks === 'boolean') {
          claudeDisableAll = layer.obj.disableAllHooks;
        }
      }
    }
    for (const layer of claudeLayers) {
      if (!layer.obj) continue;
      hookRecords.push(
        ...extractSettingsHookRecords(layer.obj, {
          harness: 'claude',
          settingsPath: layer.path,
          scope: layer.scope,
          disableAllHooks: claudeDisableAll,
        })
      );
    }

    // 2. Read Gemini CLI settings on disk
    const geminiLayers = [
      ...(homeDir ? [{ path: path.join(homeDir, '.gemini', 'settings.json'), scope: 'Global' }] : []),
      ...(hasDistinctWorkspace ? [{ path: path.join(cwd, '.gemini', 'settings.json'), scope: 'Workspace' }] : []),
    ].map((layer) => ({ ...layer, obj: readJsonFileBoundedSafe(layer.path, false) }));

    let geminiDisableAll = false;
    for (const layer of geminiLayers) {
      if (layer.obj) {
        parsedSettingsPaths.add(normalizeFsPath(layer.path));
        if (typeof layer.obj.disableAllHooks === 'boolean') {
          geminiDisableAll = layer.obj.disableAllHooks;
        }
      }
    }
    for (const layer of geminiLayers) {
      if (!layer.obj) continue;
      hookRecords.push(
        ...extractSettingsHookRecords(layer.obj, {
          harness: 'gemini',
          settingsPath: layer.path,
          scope: layer.scope,
          disableAllHooks: geminiDisableAll,
        })
      );
    }
  }

  // 3. Also inspect enabled hooks provided directly in ecosystem.hooks (skipping any already parsed from settings on disk)
  for (const h of ecosystem?.hooks || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.kind && h.kind !== 'hook') continue;
    if (h.enabled === false || h.disabled === true || h.status === 'disabled') continue;
    if (h.broken || h.status === 'broken') continue;
    if (typeof h.command !== 'string' || !h.command.trim()) continue;
    if (typeof h.path === 'string' && h.path && parsedSettingsPaths.has(normalizeFsPath(h.path))) continue;

    const harness = h.harness || h.harnessId || 'unknown';
    const hasTimeoutMetadata =
      Object.hasOwn(h, 'timeout') ||
      Object.hasOwn(h, 'timeoutMs') ||
      Object.hasOwn(h, 'timeoutSeconds') ||
      Object.hasOwn(h, 'timeout_ms');
    hookRecords.push({
      id: h.id || `hook:${harness}:${h.scope || 'Global'}:${normalizeFsPath(h.path || '')}:${h.event || h.name || 'hook'}`,
      harness,
      event: h.event || h.name || '',
      name: h.name || h.event || 'unnamed',
      scope: h.scope || 'Global',
      path: h.path || null,
      command: h.command.trim(),
      hasTimeout: hasExplicitHookTimeout(h),
      timeoutKnown: hasTimeoutMetadata,
      isAsync: Boolean(h.async === true || h.background === true),
      enabled: true,
    });
  }

  const seenCrlfKeys = new Set();
  const seenTimeoutKeys = new Set();
  const seenRunnerKeys = new Set();

  for (const h of hookRecords) {
    const baseDir =
      h.scope === 'Workspace' && cwd
        ? cwd
        : h.path
          ? (() => {
              const parent = path.dirname(h.path);
              const parentName = path.basename(parent).toLowerCase();
              return parentName === '.claude' || parentName === '.gemini' ? path.dirname(parent) : parent;
            })()
          : cwd || homeDir;

    // Never attach raw unredacted hook command strings to diagnostic item metadata
    const safeHookMeta = {
      id: h.id,
      harness: h.harness,
      event: h.event,
      name: h.name,
      scope: h.scope,
      path: h.path,
      hasTimeout: h.hasTimeout,
      isAsync: h.isAsync,
      enabled: h.enabled,
    };

    // A. Local script CRLF shebang detection (direct execution OR shell interpreters only; python/node accept CRLF natively)
    const scriptInfo = extractHookLocalScriptPath(h.command, {
      homeDir,
      baseDir,
      workDir: cwd || baseDir,
      scope: h.scope || 'Workspace',
    });
    if (scriptInfo && (scriptInfo.invokedDirectly || scriptInfo.interpreterIsShell) && hasCrlfShebangOnDisk(scriptInfo.scriptPath)) {
      const { scriptPath, invokedDirectly } = scriptInfo;
      const crlfKey = `hook-crlf:${h.harness}:${h.event}:${normalizeFsPath(scriptPath)}`;
      if (!seenCrlfKeys.has(crlfKey)) {
        seenCrlfKeys.add(crlfKey);
        issues.push({ kind: 'hook-crlf', harness: h.harness, event: h.event, scriptPath, invokedDirectly });
        const detail = invokedDirectly
          ? `Hook script (${scriptPath}) is invoked directly and has CRLF (\\r\\n) line endings on its #! shebang line, causing "bad interpreter: No such file or directory" failures on Linux/macOS/WSL. Fix: convert the file to LF line endings (e.g. dos2unix or .gitattributes "*.sh text eol=lf").`
          : `Hook script (${scriptPath}) has CRLF (\\r\\n) line endings on its #! shebang line. On Linux/macOS/WSL, CRLF breaks shell scripts with "$'\\r': command not found" / syntax errors and causes "bad interpreter" if executed directly. Fix: convert the file to LF line endings (e.g. dos2unix or .gitattributes "*.sh text eol=lf").`;
        items.push({
          key: crlfKey,
          kind: 'hook-crlf',
          severity: 'warn',
          title: `Hook ${h.name || h.event || 'unnamed'} (${h.harness}) — CRLF shebang`,
          subtitle: 'CRLF shebang',
          detail,
          harness: h.harness,
          path: scriptPath,
          configPath: h.path || null,
          sizeBytes: 0,
          hook: safeHookMeta,
          actions: h.path ? ['fix-hook-crlf', 'open-config', 'preview'] : ['fix-hook-crlf', 'preview'],
        });
      }
    }

    // B. Synchronous lifecycle hook timeout & slow uncached runner checks
    const eventLower = String(h.event || '').trim().toLowerCase();
    const isSyncLifecycle = !h.isAsync && SYNC_LIFECYCLE_HOOK_EVENTS.has(eventLower);
    if (!isSyncLifecycle) continue;

    if (h.timeoutKnown && !h.hasTimeout) {
      const timeoutKey = `hook-timeout:${h.id}`;
      if (!seenTimeoutKeys.has(timeoutKey)) {
        seenTimeoutKeys.add(timeoutKey);
        issues.push({ kind: 'hook-hygiene', hygieneKind: 'missing-timeout', harness: h.harness, event: h.event });
        items.push({
          key: timeoutKey,
          kind: 'hook-hygiene',
          hygieneKind: 'missing-timeout',
          severity: 'warn',
          title: `Hook ${h.name || h.event || 'unnamed'} (${h.harness}) — no timeout`,
          subtitle: 'no timeout',
          detail: `Synchronous ${h.event} hook omits an explicit "timeout" field and falls back to the harness's default command-hook timeout, which can stall turns if the command hangs. Fix: set a shorter explicit "timeout" value on this hook entry.`,
          harness: h.harness,
          path: h.path || null,
          sizeBytes: 0,
          hook: safeHookMeta,
          actions: h.path ? ['open-config', 'preview'] : [],
        });
      }
    }

    const slowRunner = detectSlowUncachedRunner(h.command);
    if (slowRunner) {
      const runnerKey = `hook-runner:${h.id}`;
      if (!seenRunnerKeys.has(runnerKey)) {
        seenRunnerKeys.add(runnerKey);
        issues.push({ kind: 'hook-hygiene', hygieneKind: 'slow-runner', harness: h.harness, event: h.event, runner: slowRunner });
        items.push({
          key: runnerKey,
          kind: 'hook-hygiene',
          hygieneKind: 'slow-runner',
          runner: slowRunner,
          severity: 'warn',
          title: `Hook ${h.name || h.event || 'unnamed'} (${h.harness}) — slow ${slowRunner} on hot path`,
          subtitle: `slow ${slowRunner}`,
          detail: `Synchronous ${h.event} hook invokes uncached "${slowRunner}" on a hot lifecycle path, adding startup/network latency and timeout risk on every trigger. Fix: invoke a pre-installed local binary/script directly or pass --offline with an explicit timeout.`,
          harness: h.harness,
          path: h.path || null,
          sizeBytes: 0,
          hook: safeHookMeta,
          actions: h.path ? ['open-config', 'preview'] : [],
        });
      }
    }
  }

  return { items, issues };
}

/**
 * Inspect ecosystem scan results for broken MCP servers, Windows MCP hygiene,
 * broken/off-PATH LSP binaries, broken/duplicate/hygiene hooks, and duplicate skills.
 */
export function checkEcosystemHealth(ecosystem, opts = {}) {
  const items = [];
  const brokenMcps = [];
  const brokenLsps = [];
  const offPathLsps = [];
  const brokenHooks = [];
  const duplicateSkills = [];
  const windowsMcpIssues = [];
  const hookHygieneIssues = [];

  if (!ecosystem || typeof ecosystem !== 'object') {
    return { items, brokenMcps, brokenLsps, offPathLsps, brokenHooks, duplicateSkills, windowsMcpIssues, hookHygieneIssues };
  }

  for (const s of ecosystem.mcpServers || []) {
    if (!s || typeof s !== 'object') continue;
    if (s.enabled === false || s.disabled === true || s.status === 'disabled') continue;
    const isBroken = Boolean(s.broken || s.commandMissing || s.urlMissing || s.status === 'broken');
    if (!isBroken) continue;
    brokenMcps.push(s);

    const sourceLabel = s.source || s.harnessId || 'unknown';
    const reason = s.urlMissing
      ? `MCP server "${s.name}" is configured with a remote transport (${s.transport || 'http'}) but has no endpoint URL.`
      : s.malformedCommand
        ? `MCP server "${s.name}" has a malformed command entry in ${sourceLabel} config.`
        : `MCP server "${s.name}" command (${s.command || 'missing'}) was not found on PATH.`;

    items.push({
      key: `mcp-broken:${s.harnessId || sourceLabel}:${s.projectPath ? `${s.projectPath}:` : ''}${s.name}`,
      kind: 'mcp-broken',
      severity: 'error',
      title: `MCP ${s.name} (${sourceLabel})`,
      subtitle: s.urlMissing ? 'missing URL' : 'missing bin',
      detail: reason,
      harness: s.harnessId || sourceLabel,
      path: s.configPath || null,
      sizeBytes: 0,
      mcp: s,
      discoverQuery: s.name,
      actions: ['open-config', 'preview', 'discover'],
    });
  }

  for (const l of ecosystem.lsps || []) {
    if (!l || typeof l !== 'object') continue;
    const isBroken = Boolean(l.broken || l.status === 'broken');
    if (isBroken) {
      brokenLsps.push(l);
      const discoverQuery =
        l.command && l.command !== '(unparsed command)' ? l.command : l.name;
      items.push({
        key: `lsp-broken:${l.id || l.name}`,
        kind: 'lsp-broken',
        severity: 'error',
        title: `LSP ${l.name}`,
        subtitle: 'missing bin',
        detail: `Configured LSP binary (${l.command || l.name}) is missing or not executable (${l.source || 'config'}).`,
        harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
        path: l.configPath || l.path || null,
        sizeBytes: 0,
        lsp: l,
        discoverQuery,
        actions: ['install-lsp', 'discover', 'open-config', 'preview'],
      });
    } else if (!l.inPath && !l.workspaceRelative && l.path) {
      offPathLsps.push(l);
      const addPathDir = opts.platform === 'win32' ? path.win32.dirname(l.path) : path.dirname(l.path);
      const discoverQuery = l.command || l.name;
      items.push({
        key: `lsp-off-path:${l.id || l.name}`,
        kind: 'lsp-off-path',
        severity: 'warn',
        title: `LSP ${l.name} off PATH`,
        subtitle: 'off PATH',
        detail: `Installed at ${l.path}, but ${addPathDir} is not in PATH.`,
        harness: Array.isArray(l.configuredIn) && l.configuredIn[0] ? l.configuredIn[0] : null,
        path: l.path,
        sizeBytes: 0,
        lsp: l,
        addPathDir,
        discoverQuery,
        actions: ['add-path', 'discover'],
      });
    }
  }

  const duplicateHookGroups = new Map();
  for (const h of ecosystem.hooks || []) {
    if (!h || typeof h !== 'object') continue;
    if (h.enabled === false || h.disabled === true || h.status === 'disabled') continue;
    const isBroken = Boolean(h.broken || h.status === 'broken');
    if (isBroken) {
      brokenHooks.push(h);
      const harnessLabel = h.harness || h.harnessId || 'unknown';
      const issueText = h.issue || 'Hook script is missing, invalid, or not executable.';
      items.push({
        key: `hook-broken:${h.id || `${harnessLabel}:${h.name}`}`,
        kind: 'hook-broken',
        severity: 'error',
        title: `Hook ${h.name || h.event || 'unnamed'} (${harnessLabel})`,
        subtitle: /not executable/i.test(issueText)
          ? 'not executable'
          : /invalid|parse|json|toml/i.test(issueText)
            ? 'invalid config'
            : 'broken hook',
        detail: `${issueText}${h.command ? ` — ${h.command}` : ''}`,
        harness: harnessLabel,
        path: h.path || null,
        sizeBytes: 0,
        hook: h,
        actions: h.path ? ['open-config', 'preview'] : [],
      });
    } else if (h.duplicateStatus === 'identical' && Array.isArray(h.paths) && h.paths.length > 1) {
      const harnessLabel = h.harness || h.harnessId || 'unknown';
      const locMap = new Map();
      for (const rawP of [...h.paths, ...(h.path ? [h.path] : [])]) {
        if (typeof rawP !== 'string' || !rawP) continue;
        const norm = normalizeFsPath(rawP);
        if (!norm || locMap.has(norm)) continue;
        locMap.set(norm, rawP);
      }
      if (locMap.size <= 1) continue;

      const hashes = Array.isArray(h.copyHashes)
        ? [...new Set(h.copyHashes.map((c) => c?.hash).filter((x) => typeof x === 'string' && x.length > 0))].sort()
        : [];
      const contentSig =
        hashes.length > 0
          ? `hash:${hashes.join(',')}`
          : typeof h.command === 'string' && h.command
            ? `cmd:${h.command}`
            : '';
      const sortedNormPaths = [...locMap.keys()].sort().join('\0');
      const groupKey = `${harnessLabel}\0${h.kind || 'hook'}\0${h.event || ''}\0${String(h.name || '').toLowerCase()}\0${contentSig}\0${sortedNormPaths}`;

      let group = duplicateHookGroups.get(groupKey);
      if (!group) {
        group = { representative: h, harnessLabel, locations: new Map() };
        duplicateHookGroups.set(groupKey, group);
      }
      for (const [norm, rawP] of locMap.entries()) {
        if (!group.locations.has(norm)) group.locations.set(norm, rawP);
      }
    }
  }

  const usedHookDupKeys = new Set();
  for (const group of duplicateHookGroups.values()) {
    const h = group.representative;
    const locations = [...group.locations.values()];
    if (locations.length <= 1) continue;
    const primaryPath = h.path || locations[0] || null;
    const baseKey = `hook-dup:${h.id || `${group.harnessLabel}:${h.name}`}`;
    let key = baseKey;
    let suffix = 2;
    while (usedHookDupKeys.has(key)) {
      key = `${baseKey}:${suffix++}`;
    }
    usedHookDupKeys.add(key);
    items.push({
      key,
      kind: 'hook-duplicate',
      severity: 'warn',
      title: `Hook ${h.name || h.event || 'unnamed'} (identical duplicate)`,
      subtitle: 'identical',
      detail: `Identical hook defined in ${locations.length} locations (${locations.join(', ')}).`,
      harness: group.harnessLabel,
      path: primaryPath,
      paths: locations,
      sizeBytes: 0,
      hook: { ...h, paths: locations },
      actions: primaryPath ? ['open-config', 'preview'] : [],
    });
  }

  const seenDanglingSkillKeys = new Set();
  for (const sk of ecosystem.skills || []) {
    if (!sk || typeof sk !== 'object') continue;
    const paths = Array.isArray(sk.paths) ? sk.paths : [];
    const scopes = Array.isArray(sk.scopes) ? sk.scopes : [];
    const locInfo = classifySkillLocations(sk);

    // Emit explicit error diagnostics for any dangling/broken skill symlinks (#257)
    for (const dl of locInfo.danglingLocations) {
      const linkPath = typeof dl?.path === 'string' && dl.path.trim() ? dl.path : null;
      if (!linkPath) continue;
      // Key by canonical physical entry (resolved parent + unresolved link basename) to deduplicate aliased roots/dirs.
      const canonicalLinkPath = typeof dl?.realPath === 'string' && dl.realPath.trim() ? dl.realPath : linkPath;
      const normLink = normalizeFsPath(canonicalLinkPath);
      const danglingKey = `instruction-hygiene:dangling-symlink:${normLink}`;
      if (seenDanglingSkillKeys.has(danglingKey)) continue;
      seenDanglingSkillKeys.add(danglingKey);
      const isLoop = dl.danglingReason === 'loop';
      const targetNote = dl.symlinkTarget
        ? isLoop
          ? ` (cycles via ${dl.symlinkTarget})`
          : ` (points to missing target ${dl.symlinkTarget})`
        : isLoop
          ? ''
          : ' (target does not exist)';
      const detail = isLoop
        ? `${linkPath} is a circular symlink loop or exceeds max symlink depth${targetNote}. Break the symlink cycle or replace it with a valid target.`
        : `${linkPath} is a dangling skill symlink${targetNote}. Remove the broken symlink or recreate/relink its target.`;
      items.push({
        key: danglingKey,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Dangling skill symlink: ${sk.name || path.basename(linkPath)}`,
        subtitle: isLoop ? 'symlink loop' : 'broken symlink',
        detail,
        harness: null,
        path: linkPath,
        symlinkTarget: dl.symlinkTarget || null,
        sizeBytes: 0,
        skill: sk,
        actions: ['open-config'],
      });
    }

    if (paths.length < 2 && scopes.length < 2 && locInfo.validLocations.length < 2) continue;

    // Distinguish symlink-shared skills resolving to the same canonical realpath from redundant physical copies.
    const distinctPhysical = new Set();
    if (locInfo.validLocations.length > 0) {
      for (const rec of locInfo.validLocations) {
        const candidate = rec?.realPath || (rec?.path ? realpathSafe(rec.path) || rec.path : null);
        if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
      }
    } else if (!Array.isArray(sk.copyHashes) || sk.copyHashes.length === 0) {
      for (const p of paths) {
        const candidate = realpathSafe(p) || p;
        if (candidate) distinctPhysical.add(normalizeFsPath(candidate));
      }
    }
    const physicalCount =
      typeof sk.physicalCopyCount === 'number'
        ? sk.physicalCopyCount
        : distinctPhysical.size > 0
          ? distinctPhysical.size
          : locInfo.danglingCount > 0
            ? 0
            : Math.max(paths.length, scopes.length);
    if (physicalCount < 2) continue;

    const breakdown = formatSkillLocationBreakdown(sk);
    const locationSummary =
      breakdown.text || `${physicalCount} copies: ${scopes.join(', ')}`;
    const primaryPath = breakdown.countedCopies[0]?.path || paths[0] || null;
    const status = sk.duplicateStatus || (sk.isDuplicate ? 'identical' : null);
    if (status === 'identical') {
      duplicateSkills.push(sk);
      const symlinkNote = breakdown.sharedSymlinkCount > 0 ? ' (valid symlinks are preserved)' : '';
      items.push({
        key: `skill-dup:${sk.name}`,
        kind: 'skill-duplicate',
        severity: 'warn',
        title: `Skill ${sk.name} (identical duplicate)`,
        subtitle: 'identical',
        detail: `Matching SKILL.md across ${locationSummary} — check companion files before deduplicating${symlinkNote}.`,
        harness: null,
        path: primaryPath,
        sizeBytes: 0,
        skill: sk,
        actions: primaryPath ? ['symlink-skill-dup', 'remove-skill-dup', 'preview'] : [],
      });
    } else if (status === 'override') {
      duplicateSkills.push(sk);
      items.push({
        key: `skill-override:${sk.name}`,
        kind: 'skill-override',
        severity: 'info',
        title: `Skill ${sk.name} (customized override)`,
        subtitle: 'override (modified)',
        detail: isShellSafeSkillName(sk.name)
          ? `Customized local override across ${locationSummary} — press [v] in Ecosystem or run \`hm skills --diff ${sk.name}\`.`
          : `Customized local override across ${locationSummary} — press [v] in Ecosystem to compare the copies.`,
        harness: null,
        path: primaryPath,
        sizeBytes: 0,
        skill: sk,
        actions: primaryPath ? ['preview', 'open-config'] : [],
      });
    }
  }

  const winMcp = collectWindowsMcpIssues(ecosystem, opts);
  windowsMcpIssues.push(...winMcp.issues);
  items.push(...winMcp.items);

  const hookHygiene = collectHookHygieneIssues(ecosystem, opts);
  hookHygieneIssues.push(...hookHygiene.issues);
  items.push(...hookHygiene.items);

  return {
    items,
    brokenMcps,
    brokenLsps,
    offPathLsps,
    brokenHooks,
    duplicateSkills,
    windowsMcpIssues,
    hookHygieneIssues,
  };
}

function hasNoSymlinkUpToRoot(leafDir, trustedRoot) {
  const normRoot = normalizeFsPath(trustedRoot);
  let cur = path.resolve(leafDir);
  let guard = 0;
  while (guard++ < 64) {
    const st = lstatSafe(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (normalizeFsPath(cur) === normRoot) return true;
    const next = path.dirname(cur);
    if (next === cur) return false;
    cur = next;
  }
  return false;
}

function getTrustedHarnessOwnedDirs(harnessId, opts = {}) {
  const home = opts.homeDir || os.homedir();
  const localAppData = resolveEnvOverrideDir(
    opts.localAppDataDir,
    'LOCALAPPDATA',
    opts,
    path.join(home, 'AppData', 'Local')
  );
  const appData = resolveEnvOverrideDir(opts.appDataDir, 'APPDATA', opts, path.join(home, 'AppData', 'Roaming'));
  const xdgDataHome = resolveEnvOverrideDir(
    opts.xdgDataHome,
    'XDG_DATA_HOME',
    opts,
    path.join(home, '.local', 'share')
  );
  const xdgCacheHome = resolveEnvOverrideDir(opts.xdgCacheHome, 'XDG_CACHE_HOME', opts, path.join(home, '.cache'));
  const xdgConfigHome = resolveEnvOverrideDir(opts.xdgConfigHome, 'XDG_CONFIG_HOME', opts, path.join(home, '.config'));

  const names = HARNESS_OWNED_DIR_ALIASES.get(harnessId) || [harnessId];
  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d) return;
    const norm = normalizeFsPath(d);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    dirs.push(path.resolve(d));
  };

  // Under homeDir: only dot-prefixed harness-owned directories (e.g. ~/.hermes, ~/.claude)
  for (const name of names) {
    addDir(path.join(home, `.${name}`));
  }

  // Under platform app/XDG roots: harness-named or dot-prefixed subdirectories
  const containerRoots = [
    localAppData,
    appData,
    xdgDataHome,
    xdgCacheHome,
    xdgConfigHome,
    path.join(home, 'Library', 'Caches'),
    path.join(home, 'Library', 'Application Support'),
  ];
  for (const root of containerRoots) {
    if (!root) continue;
    for (const name of names) {
      addDir(path.join(root, name));
      addDir(path.join(root, `.${name}`));
    }
  }

  return dirs;
}

/**
 * Verify that `lockPath` is a trusted stale lockfile owned by a built-in (non-custom) harness:
 * - Built-in cataloged harness (`!harness.custom` and `BUILTIN_HARNESS_IDS.has(harness.id)`)
 * - Filename ends in `.lock` or `lock` and is not a protected auth file
 * - Regular non-symlink file with non-symlink parent directory (and no symlink ancestors up to the owned root)
 * - Located inside a known harness-owned directory under homeDir / LOCALAPPDATA / XDG_DATA_HOME / XDG_CACHE_HOME / XDG_CONFIG_HOME
 */
export function isTrustedStaleLockPath(harness, lockPath, opts = {}) {
  if (!harness || typeof harness !== 'object' || harness.custom) return false;
  const harnessId = typeof harness.id === 'string' ? harness.id.trim() : '';
  if (!harnessId || !BUILTIN_HARNESS_IDS.has(harnessId)) return false;

  if (typeof lockPath !== 'string') return false;
  const trimmed = lockPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;

  const resolved = path.resolve(trimmed);
  if (isProtectedAuthFile(resolved)) return false;

  const baseName = path.basename(resolved);
  if (!LOCKFILE_NAME_RE.test(baseName)) return false;

  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  const parentDir = path.dirname(resolved);
  const parentLst = lstatSafe(parentDir);
  if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) return false;

  const realParent = realpathSafe(parentDir);
  if (!realParent) return false;

  const ownedRoots = getTrustedHarnessOwnedDirs(harnessId, opts);
  for (const root of ownedRoots) {
    if (!isPathInsideDir(parentDir, root)) continue;
    if (!hasNoSymlinkUpToRoot(parentDir, root)) continue;
    const realRoot = realpathSafe(root);
    if (!realRoot || !isPathInsideDir(realParent, realRoot)) continue;
    return true;
  }

  return false;
}

function resolveSafeDescendantPath(baseRoot, relSegments) {
  if (typeof baseRoot !== 'string' || !baseRoot.trim() || isRemoteOrWslUncPathLocal(baseRoot)) return null;
  const rootRes = resolveLocalPathSafe(baseRoot, { rejectProtectedAuth: false });
  if (!rootRes.ok || !rootRes.isDirectory) return null;

  let cur = rootRes.path;
  let lastStat = null;
  for (let i = 0; i < relSegments.length; i++) {
    const seg = relSegments[i];
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst || lst.isSymbolicLink()) return null;
    if (i < relSegments.length - 1 && !lst.isDirectory()) return null;
    lastStat = lst;
  }

  if (!lastStat) return null;
  if (!isPathInsideDir(cur, rootRes.path)) return null;
  return { path: cur, stat: lastStat, rootPath: rootRes.path };
}

const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;

function measureDirBytesBoundedSafe(
  rootDir,
  {
    maxDepth = MAX_STATE_PROBE_DEPTH,
    maxEntries = MAX_STATE_PROBE_ENTRIES,
    opendirSync = fs.opendirSync,
    lstatSync = fs.lstatSync,
    collectRefNames = null,
    refPrefix = '',
  } = {}
) {
  const stack = [{ dir: rootDir, depth: 0, relPrefix: '' }];
  let totalBytes = 0;
  let fileCount = 0;
  let entriesVisited = 0;
  let truncated = false;
  let readErrors = 0;

  while (stack.length > 0) {
    const { dir, depth, relPrefix } = stack.pop();
    let dirHandle;
    try {
      dirHandle = opendirSync(dir);
    } catch {
      readErrors++;
      continue;
    }
    try {
      while (true) {
        const entry = dirHandle.readSync();
        if (entry === null) break;
        if (entriesVisited >= maxEntries) {
          truncated = true;
          return { totalBytes, fileCount, entriesVisited, truncated, readErrors, incomplete: true };
        }
        entriesVisited++;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        let lst;
        try {
          lst = lstatSync(full);
        } catch (err) {
          if (err?.code !== 'ENOENT') readErrors++;
          continue;
        }
        if (!lst || lst.isSymbolicLink()) continue;
        const relName = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (lst.isFile()) {
          totalBytes += lst.size;
          fileCount++;
          if (collectRefNames) collectRefNames.add(`${refPrefix}${relName}`);
        } else if (lst.isDirectory()) {
          if (depth < maxDepth) {
            stack.push({ dir: full, depth: depth + 1, relPrefix: relName });
          } else {
            truncated = true;
          }
        }
      }
    } catch {
      readErrors++;
    } finally {
      try {
        dirHandle.closeSync();
      } catch {}
    }
  }

  return { totalBytes, fileCount, entriesVisited, truncated, readErrors, incomplete: truncated || readErrors > 0 };
}

function measureSqliteDbBundleSafe(baseRoot, dirSegments, dbFileName) {
  const dirInfo = resolveSafeDescendantPath(baseRoot, dirSegments);
  if (!dirInfo || !dirInfo.stat.isDirectory()) return null;

  const dbPath = path.join(dirInfo.path, dbFileName);
  const walPath = path.join(dirInfo.path, `${dbFileName}-wal`);
  const shmPath = path.join(dirInfo.path, `${dbFileName}-shm`);

  const dbStat = lstatSafe(dbPath);
  const walStat = lstatSafe(walPath);
  const shmStat = lstatSafe(shmPath);

  const hasRegularDb = Boolean(dbStat && !dbStat.isSymbolicLink() && dbStat.isFile());
  const dbIsSymlink = Boolean(dbStat && dbStat.isSymbolicLink());
  const dbBytes = hasRegularDb ? dbStat.size : 0;
  const walBytes = walStat && !walStat.isSymbolicLink() && walStat.isFile() ? walStat.size : 0;
  const shmBytes = shmStat && !shmStat.isSymbolicLink() && shmStat.isFile() ? shmStat.size : 0;
  const totalBytes = dbBytes + walBytes + shmBytes;

  if (totalBytes <= 0) return null;
  return {
    path: dbPath,
    dirPath: dirInfo.path,
    totalBytes,
    dbBytes,
    walBytes,
    shmBytes,
    hasRegularDb,
    dbIsSymlink,
  };
}

function probeHarnessStateBloat(opts = {}) {
  const items = [];
  const stateBloat = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  if (!homeDir && !cwd) return { items, stateBloat };

  const hasCustomWarn = Number.isFinite(opts.stateBloatThresholdBytes) && opts.stateBloatThresholdBytes > 0;
  const warnLimit = hasCustomWarn ? opts.stateBloatThresholdBytes : DEFAULT_STATE_BLOAT_WARN_BYTES;
  const errorLimit =
    Number.isFinite(opts.stateBloatErrorBytes) && opts.stateBloatErrorBytes > 0
      ? Math.max(opts.stateBloatErrorBytes, warnLimit)
      : hasCustomWarn
        ? Math.max(warnLimit * 4, warnLimit + 1)
        : DEFAULT_STATE_BLOAT_ERROR_BYTES;
  const refWarnLimit =
    Number.isFinite(opts.codexTurnDiffRefThreshold) && opts.codexTurnDiffRefThreshold > 0
      ? Math.floor(opts.codexTurnDiffRefThreshold)
      : DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT;
  const maxProbeDepth =
    Number.isFinite(opts.stateProbeMaxDepth) && opts.stateProbeMaxDepth >= 0
      ? Math.floor(opts.stateProbeMaxDepth)
      : MAX_STATE_PROBE_DEPTH;
  const maxProbeEntries =
    Number.isFinite(opts.stateProbeMaxEntries) && opts.stateProbeMaxEntries > 0
      ? Math.floor(opts.stateProbeMaxEntries)
      : MAX_STATE_PROBE_ENTRIES;

  const xdgDataHome = resolveEnvOverrideDir(
    opts.xdgDataHome,
    'XDG_DATA_HOME',
    opts,
    homeDir ? path.join(homeDir, '.local', 'share') : null
  );

  if (homeDir) {
    const dirSpecs = [
      {
        id: 'file-history',
        harnessId: 'claude',
        label: 'Claude Code file-history',
        segments: ['.claude', 'file-history'],
        remediation:
          'Review and prune old file-history snapshots you no longer need. Never auto-delete active session transcripts or memory without backing up first.',
      },
      {
        id: 'projects',
        harnessId: 'claude',
        label: 'Claude Code projects',
        segments: ['.claude', 'projects'],
        remediation:
          'Archive or remove stale project transcript folders inside ~/.claude/projects that you no longer need. Never auto-delete active transcripts or memory.',
      },
      {
        id: 'debug',
        harnessId: 'claude',
        label: 'Claude Code debug logs',
        segments: ['.claude', 'debug'],
        remediation:
          'Clear old diagnostic log files in ~/.claude/debug (for example logs older than 14 days).',
      },
      {
        id: 'sessions',
        harnessId: 'codex',
        label: 'Codex CLI sessions',
        segments: ['.codex', 'sessions'],
        remediation:
          'Archive or prune old session transcripts in ~/.codex/sessions that you no longer need. Never auto-delete transcripts without reviewing first.',
      },
      {
        id: 'tmp',
        harnessId: 'gemini',
        label: 'Gemini CLI / Antigravity tmp',
        segments: ['.gemini', 'tmp'],
        remediation:
          'Review and prune stale temporary artifacts in ~/.gemini/tmp when Gemini CLI / Antigravity is not running.',
      },
    ];

    const probeOpendir = typeof opts.stateProbeOpendirSync === 'function' ? opts.stateProbeOpendirSync : fs.opendirSync;
    const probeLstat = typeof opts.stateProbeLstatSync === 'function' ? opts.stateProbeLstatSync : fs.lstatSync;

    for (const spec of dirSpecs) {
      const resolved = resolveSafeDescendantPath(homeDir, spec.segments);
      if (!resolved || !resolved.stat.isDirectory()) continue;
      const probe = measureDirBytesBoundedSafe(resolved.path, {
        maxDepth: maxProbeDepth,
        maxEntries: maxProbeEntries,
        opendirSync: probeOpendir,
        lstatSync: probeLstat,
      });
      const exceededThreshold = probe.totalBytes >= warnLimit;
      const isIncomplete = Boolean(probe.truncated || probe.readErrors > 0);
      if (!exceededThreshold && !isIncomplete) continue;

      const displayPath = path.join(homeDir, ...spec.segments);
      const sizeStr = `${formatBytes(probe.totalBytes)}${isIncomplete ? '+' : ''}`;
      const severity = exceededThreshold ? (probe.totalBytes >= errorLimit ? 'error' : 'warn') : 'info';
      const onlyReadErrors = !probe.truncated && probe.readErrors > 0;
      const record = {
        id: spec.id,
        harnessId: spec.harnessId,
        label: spec.label,
        path: displayPath,
        sizeBytes: probe.totalBytes,
        thresholdBytes: warnLimit,
        errorThresholdBytes: errorLimit,
        truncated: probe.truncated,
        readErrors: probe.readErrors,
        incomplete: isIncomplete,
        exceededThreshold,
        entriesVisited: probe.entriesVisited,
        maxEntries: maxProbeEntries,
      };
      stateBloat.push(record);
      const errorNote = probe.readErrors > 0 ? `; ${probe.readErrors} unreadable directory/entry error(s)` : '';
      items.push({
        key: `state-bloat:${spec.harnessId}:${spec.id}`,
        kind: 'state-bloat',
        severity,
        title: exceededThreshold
          ? `${spec.label} bloat (${sizeStr})`
          : onlyReadErrors
            ? `${spec.label} scan incomplete (${sizeStr})`
            : `${spec.label} scan capped (${sizeStr})`,
        subtitle: exceededThreshold ? sizeStr : onlyReadErrors ? `${sizeStr} (incomplete)` : `${sizeStr} (capped)`,
        detail: exceededThreshold
          ? `${spec.label} uses ${sizeStr}${probe.truncated ? ` (bounded scan cap of ${maxProbeEntries} entries / depth ${maxProbeDepth} reached${errorNote})` : probe.readErrors > 0 ? ` (${probe.readErrors} unreadable directory/entry error(s))` : ''}, exceeding the ${formatLimitBytes(warnLimit)} threshold. ${spec.remediation}`
          : onlyReadErrors
            ? `${spec.label} encountered ${probe.readErrors} unreadable directory/entry error(s) with at least ${sizeStr} measured so far (threshold: ${formatLimitBytes(warnLimit)}). Inspect permissions or check this directory directly to confirm total disk usage. ${spec.remediation}`
            : `${spec.label} reached the bounded scan cap (${maxProbeEntries} entries / depth ${maxProbeDepth}${errorNote}) with at least ${sizeStr} measured so far (threshold: ${formatLimitBytes(warnLimit)}). Inspect this directory directly to confirm total disk usage. ${spec.remediation}`,
        harness: spec.harnessId,
        path: displayPath,
        sizeBytes: probe.totalBytes,
        stateBloat: record,
        actions:
          spec.id === 'file-history' || spec.id === 'debug' || spec.id === 'tmp'
            ? ['prune-state', 'open-path']
            : ['open-path'],
      });
    }

    // OpenCode SQLite DB (+ -wal / -shm combined)
    const opencodeCandidates = [];
    const seenOc = new Set();
    const pushOcCandidate = (base, segs, displayDir) => {
      const norm = normalizeFsPath(displayDir);
      if (!norm || seenOc.has(norm)) return;
      seenOc.add(norm);
      opencodeCandidates.push({ base, segs, displayDir, displayPath: path.join(displayDir, 'opencode.db') });
    };
    if (xdgDataHome) {
      pushOcCandidate(xdgDataHome, ['opencode'], path.join(xdgDataHome, 'opencode'));
    }
    pushOcCandidate(homeDir, ['.local', 'share', 'opencode'], path.join(homeDir, '.local', 'share', 'opencode'));

    for (const cand of opencodeCandidates) {
      const dbProbe = measureSqliteDbBundleSafe(cand.base, cand.segs, 'opencode.db');
      if (!dbProbe || dbProbe.totalBytes < warnLimit) continue;
      const severity = dbProbe.totalBytes >= errorLimit ? 'error' : 'warn';
      const sizeStr = formatBytes(dbProbe.totalBytes);
      const walNote = dbProbe.walBytes > 0 ? ` (includes ${formatBytes(dbProbe.walBytes)} WAL)` : '';
      const isOrphanSidecar = !dbProbe.hasRegularDb;
      const targetDisplayPath = isOrphanSidecar ? cand.displayDir : cand.displayPath;
      const record = {
        id: 'db',
        harnessId: 'opencode',
        label: isOrphanSidecar ? 'OpenCode SQLite sidecars' : 'OpenCode SQLite database',
        path: targetDisplayPath,
        sizeBytes: dbProbe.totalBytes,
        dbBytes: dbProbe.dbBytes,
        walBytes: dbProbe.walBytes,
        shmBytes: dbProbe.shmBytes,
        hasRegularDb: dbProbe.hasRegularDb,
        dbIsSymlink: dbProbe.dbIsSymlink,
        thresholdBytes: warnLimit,
        errorThresholdBytes: errorLimit,
        truncated: false,
        exceededThreshold: true,
      };
      stateBloat.push(record);
      const detail = isOrphanSidecar
        ? `OpenCode SQLite sidecar files (opencode.db-wal / -shm) in ${cand.displayDir} use ${sizeStr}${walNote}, exceeding the ${formatLimitBytes(warnLimit)} threshold, while opencode.db is ${dbProbe.dbIsSymlink ? 'a symlink' : 'missing'}. Inspect the directory and remove orphaned sidecars only after confirming OpenCode is closed and no active database depends on them.`
        : `OpenCode SQLite database (${cand.displayPath}) uses ${sizeStr}${walNote}, exceeding the ${formatLimitBytes(warnLimit)} threshold. Close OpenCode, create a WAL-safe backup with \`sqlite3 <path-to-opencode.db> ".backup <backup-path>"\` (or run \`PRAGMA wal_checkpoint(TRUNCATE);\` before copying so uncheckpointed -wal transactions are included), and compact it with \`sqlite3 <path-to-opencode.db> "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;"\` to reclaim space without deleting transcripts.`;
      items.push({
        key: 'state-bloat:opencode:db',
        kind: 'state-bloat',
        severity,
        title: `${record.label} bloat (${sizeStr})`,
        subtitle: sizeStr,
        detail,
        harness: 'opencode',
        path: targetDisplayPath,
        sizeBytes: dbProbe.totalBytes,
        stateBloat: record,
        actions: ['open-path'],
      });
      break;
    }
  }

  // Optional safe workspace Codex turn-diffs ref count check (loose .git/refs/codex/turn-diffs + .git/packed-refs)
  if (cwd) {
    const probeOpendir = typeof opts.stateProbeOpendirSync === 'function' ? opts.stateProbeOpendirSync : fs.opendirSync;
    const probeLstat = typeof opts.stateProbeLstatSync === 'function' ? opts.stateProbeLstatSync : fs.lstatSync;
    const refNames = new Set();
    let totalBytes = 0;
    let truncated = false;
    let readErrors = 0;
    let looseRefCount = 0;
    let packedRefCount = 0;

    const turnDiffsDir = resolveSafeDescendantPath(cwd, ['.git', 'refs', 'codex', 'turn-diffs']);
    const hasLooseDir = Boolean(turnDiffsDir && turnDiffsDir.stat.isDirectory());
    if (hasLooseDir) {
      const refProbe = measureDirBytesBoundedSafe(turnDiffsDir.path, {
        maxDepth: Math.min(4, maxProbeDepth),
        maxEntries: maxProbeEntries,
        opendirSync: probeOpendir,
        lstatSync: probeLstat,
        collectRefNames: refNames,
        refPrefix: 'refs/codex/turn-diffs/',
      });
      looseRefCount = refNames.size;
      totalBytes += refProbe.totalBytes;
      if (refProbe.truncated) truncated = true;
      readErrors += refProbe.readErrors;
    }

    const gitDir = resolveSafeDescendantPath(cwd, ['.git']);
    const hasGitDir = Boolean(gitDir && gitDir.stat.isDirectory());
    let hasPackedRefs = false;
    if (hasGitDir) {
      const packedRefsPath = path.join(gitDir.path, 'packed-refs');
      const packedRead = openAndReadNoFollowSingleFd(packedRefsPath, MAX_PACKED_REFS_BYTES);
      if (packedRead.status === 'oversized') {
        hasPackedRefs = true;
        truncated = true;
      } else if (packedRead.status === 'unreadable') {
        hasPackedRefs = true;
        readErrors++;
      } else if (packedRead.status === 'ok') {
        hasPackedRefs = true;
        const packedLines = packedRead.text.split(/\r?\n/);
        for (const rawLine of packedLines) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
          const m = trimmed.match(/^[0-9a-f]{40,64}\s+(.+)$/i);
          if (!m) continue;
          const refName = m[1].trim();
          if (!refName.startsWith('refs/codex/turn-diffs/')) continue;
          if (refNames.has(refName)) continue;
          if (refNames.size >= maxProbeEntries) {
            truncated = true;
            break;
          }
          refNames.add(refName);
          packedRefCount++;
        }
      }
    }

    const totalRefCount = refNames.size;
    const isIncomplete = truncated || readErrors > 0;
    const exceededRefLimit = totalRefCount >= refWarnLimit;
    if (exceededRefLimit || (isIncomplete && (hasLooseDir || hasPackedRefs))) {
      const displayPath = hasLooseDir
        ? path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs')
        : path.join(cwd, '.git', 'packed-refs');
      const severity = exceededRefLimit ? (totalRefCount >= refWarnLimit * 5 ? 'error' : 'warn') : 'info';
      const onlyReadErrors = !truncated && readErrors > 0;
      const refLabel = `${totalRefCount}${isIncomplete ? '+' : ''} refs`;
      const sourceLabel =
        packedRefCount > 0 && looseRefCount > 0
          ? '.git/refs/codex/turn-diffs and .git/packed-refs'
          : packedRefCount > 0 || !hasLooseDir
            ? '.git/packed-refs (refs/codex/turn-diffs/*)'
            : '.git/refs/codex/turn-diffs';
      const record = {
        id: 'turn-diffs',
        harnessId: 'codex',
        label: 'Codex workspace turn-diff refs',
        path: displayPath,
        sizeBytes: totalBytes,
        refCount: totalRefCount,
        looseRefCount,
        packedRefCount,
        refThreshold: refWarnLimit,
        truncated,
        readErrors,
        incomplete: isIncomplete,
        exceededThreshold: exceededRefLimit,
      };
      stateBloat.push(record);
      items.push({
        key: 'state-bloat:codex:turn-diffs',
        kind: 'state-bloat',
        severity,
        title: exceededRefLimit
          ? `Codex workspace turn-diff refs bloat (${refLabel})`
          : onlyReadErrors
            ? `Codex workspace turn-diff refs scan incomplete (${refLabel})`
            : `Codex workspace turn-diff refs scan capped (${refLabel})`,
        subtitle: exceededRefLimit ? refLabel : onlyReadErrors ? `${refLabel} (incomplete)` : `${refLabel} (capped)`,
        detail: exceededRefLimit
          ? `Workspace ${sourceLabel} contains ${refLabel} (threshold: ${refWarnLimit}), which can slow git operations. Inspect unused refs, remove reviewed turn-diff refs with \`git update-ref -d <ref>\`, and optionally run ordinary \`git gc\` (preserving Git's default prune grace period).`
          : onlyReadErrors
            ? `Workspace ${sourceLabel} encountered ${readErrors} unreadable directory/entry error(s) with at least ${refLabel} measured so far (threshold: ${refWarnLimit}). Inspect permissions directly and remove reviewed unused refs with \`git update-ref -d <ref>\` followed by ordinary \`git gc\`.`
            : `Workspace ${sourceLabel} reached the bounded scan cap with at least ${refLabel} measured so far (threshold: ${refWarnLimit}). Inspect directly and remove reviewed unused refs with \`git update-ref -d <ref>\` followed by ordinary \`git gc\`.`,
        harness: 'codex',
        path: displayPath,
        sizeBytes: totalBytes,
        refCount: totalRefCount,
        stateBloat: record,
        actions: ['prune-state', 'open-path'],
      });
    }
  }

  return { items, stateBloat };
}

/**
 * Flag harnesses exceeding the cache/disk bloat threshold, harnesses with lingering stale lockfiles,
 * and known high-growth harness state directories/files exceeding configured bloat thresholds (#157).
 * Stale lockfiles are verified via `isTrustedStaleLockPath` to be owned by a built-in harness and non-symlink regular files.
 */
export function checkCacheAndLocks(harnesses, opts = {}) {
  const { thresholdBytes = DEFAULT_CACHE_BLOAT_BYTES } = opts || {};
  const items = [];
  const cacheBloat = [];
  const staleLocks = [];
  const limit = Number.isFinite(thresholdBytes) && thresholdBytes > 0 ? thresholdBytes : DEFAULT_CACHE_BLOAT_BYTES;

  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    const footprintCapped = Boolean(h.diskFootprintCapped);
    const footprintUnscanned = Boolean(
      h.diskFootprintUnscanned || (footprintCapped && h.dataBytes === null && h.cacheBytes === null)
    );
    const cacheBytes = Number(h.cacheBytes || 0);
    const dataBytes = Number(h.dataBytes || 0);
    const diskBytes = Number(h.diskBytes || 0);
    const reclaimableCacheBytes = Math.max(cacheBytes, diskBytes);
    const isReclaimableCacheBloat = reclaimableCacheBytes > limit;
    const isDataFootprintBloat = !isReclaimableCacheBloat && dataBytes > limit;
    const isCappedBelowLimit =
      !isReclaimableCacheBloat && !isDataFootprintBloat && (footprintCapped || footprintUnscanned);
    const bloatBytes = isReclaimableCacheBloat
      ? reclaimableCacheBytes
      : isDataFootprintBloat
        ? dataBytes
        : Math.max(reclaimableCacheBytes, dataBytes);

    if (isReclaimableCacheBloat || isDataFootprintBloat || isCappedBelowLimit) {
      const rawCacheDirs = Array.isArray(h.cacheDirs) ? [...h.cacheDirs] : [];
      const cacheDirs =
        (isReclaimableCacheBloat || footprintCapped || footprintUnscanned) && rawCacheDirs.length > 0
          ? rawCacheDirs
          : [];
      const canPrune = cacheDirs.length > 0;
      const sizeLabel = footprintUnscanned
        ? 'unscanned (cap reached)'
        : footprintCapped
          ? `≥ ${formatBytes(bloatBytes)}`
          : formatBytes(bloatBytes);
      const record = {
        harnessId: h.id,
        harnessName: h.name || h.id,
        sizeBytes: bloatBytes,
        cacheBytes: footprintUnscanned ? null : cacheBytes,
        dataBytes: footprintUnscanned ? null : dataBytes,
        thresholdBytes: limit,
        cacheDirs,
        canPrune,
        footprintCapped,
        footprintUnscanned,
      };
      cacheBloat.push(record);
      const title = isReclaimableCacheBloat
        ? footprintCapped
          ? `${h.name || h.id} cache bloat (${sizeLabel}, capped)`
          : `${h.name || h.id} cache bloat`
        : isDataFootprintBloat
          ? footprintCapped
            ? `${h.name || h.id} large data footprint (${sizeLabel}, capped)`
            : `${h.name || h.id} large data footprint`
          : footprintUnscanned
            ? `${h.name || h.id} footprint unscanned (cap reached)`
            : `${h.name || h.id} footprint scan capped (${sizeLabel})`;
      const detail = isReclaimableCacheBloat
        ? `Cache footprint (${sizeLabel}${footprintCapped ? ', entry cap reached' : ''}) exceeds ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned.` : ''}`
        : isDataFootprintBloat
          ? (() => {
              const isMultiDataDir = Array.isArray(h.dataDirs) && h.dataDirs.length > 1;
              const cacheDesc = footprintCapped ? `≥ ${formatBytes(cacheBytes)}` : formatBytes(cacheBytes);
              const capSuffix = footprintCapped ? ', entry cap reached' : '';
              const pruneSuffix = canPrune
                ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned; inspect before removing session/config files.`
                : ' Inspect before removing session/config files.';
              return `${isMultiDataDir ? 'Combined data directories' : 'Data directory'} (${sizeLabel}${capSuffix}) ${isMultiDataDir ? 'exceed' : 'exceeds'} ${formatBytes(limit)} threshold (reclaimable cache: ${cacheDesc}).${pruneSuffix}`;
            })()
          : footprintUnscanned
            ? `Disk footprint scan reached the entry cap before measuring ${h.name || h.id}; actual size may exceed the ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} detected and can be safely pruned.` : ' Inspect data directories directly.'}`
            : `Disk footprint scan reached the entry cap after measuring ${sizeLabel} (reclaimable cache: ≥ ${formatBytes(cacheBytes)}); actual size may exceed the ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned.` : ' Inspect data directories directly.'}`;
      items.push({
        key: `cache-bloat:${h.id}`,
        kind: 'cache-bloat',
        severity: 'warn',
        title,
        subtitle: sizeLabel,
        detail,
        harness: h,
        path:
          canPrune
            ? (cacheDirs[0] || null)
            : (Array.isArray(h.dataDirs) && h.dataDirs[0]) || rawCacheDirs[0] || null,
        sizeBytes: bloatBytes,
        cacheDirs,
        footprintCapped,
        footprintUnscanned,
        pruneTarget: {
          harnessId: h.id,
          harness: h,
          cacheDirs,
          canPrune,
        },
        actions: canPrune ? ['prune-cache'] : ['open-path'],
      });
    }

    if (!h.custom && typeof h.staleLockPath === 'string' && h.staleLockPath.trim()) {
      const lockPath = h.staleLockPath.trim();
      if (isTrustedStaleLockPath(h, lockPath, opts)) {
        const lst = lstatSafe(lockPath);
        if (lst && !lst.isSymbolicLink() && lst.isFile()) {
          const record = {
            harnessId: h.id,
            harnessName: h.name || h.id,
            path: lockPath,
            sizeBytes: lst.size,
          };
          staleLocks.push(record);
          items.push({
            key: `stale-lock:${h.id}:${lockPath}`,
            kind: 'stale-lock',
            severity: 'warn',
            title: `${h.name || h.id} stale lockfile`,
            subtitle: formatBytes(lst.size),
            detail: `Lingering lockfile (${path.basename(lockPath)}) detected on disk. Safe to remove if ${h.name || h.id} is not running.`,
            harness: h,
            path: lockPath,
            sizeBytes: lst.size,
            removeLockTarget: {
              harnessId: h.id,
              path: lockPath,
              isRegularFile: true,
              isSymlink: false,
            },
            actions: ['remove-lock'],
          });
        }
      }
    }
  }

  const stateProbe = probeHarnessStateBloat(opts);
  items.push(...stateProbe.items);

  return { items, cacheBloat, staleLocks, stateBloat: stateProbe.stateBloat };
}

/**
 * Inspect PATH entries for dead directories & duplicate entries, and verify core toolchain availability
 * using pure filesystem lookup (zero subprocess spawns).
 * On Windows, skips WSL UNC paths (e.g. \\wsl.localhost\... or \\wsl$\...) before any fs.statSync call
 * so stopped WSL2 distributions are never woken.
 */
export function checkPathAndToolchains(opts = {}) {
  const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
  const isMac = opts.platform ? opts.platform === 'darwin' : IS_MAC;
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const env = opts.env || process.env;
  const rawPath =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(env.PATH || env.Path || '');

  const rawEntries = rawPath
    .split(delimiter)
    .map((p) => p.trim().replace(/^"|"$/g, ''))
    .filter(Boolean);

  const seen = new Set();
  const validDirs = [];
  const deadDirs = [];
  const duplicates = [];
  const unprobedDirs = [];

  for (const dir of rawEntries) {
    if (isWin && isWslUncPath(dir)) {
      const normWsl = dir.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
      if (seen.has(normWsl)) {
        duplicates.push(dir);
        continue;
      }
      seen.add(normWsl);
      unprobedDirs.push(dir);
      continue;
    }

    let norm;
    try {
      norm = path.resolve(dir);
    } catch {
      norm = dir;
    }
    norm = norm.length > 1 ? norm.replace(/[\\/]+$/, '') : norm;
    if (isWin) norm = norm.toLowerCase();

    if (seen.has(norm)) {
      duplicates.push(dir);
      continue;
    }
    seen.add(norm);

    const st = statSafe(dir);
    if (st && st.isDirectory()) {
      validDirs.push(dir);
    } else if (isMac && isMacCryptexPath(dir)) {
      // Default macOS Cryptex bootstrap PATH entries injected by path_helper are expected to be absent
      // on many macOS 13+ installs; ignore them rather than flagging as dead user PATH entries.
      continue;
    } else {
      deadDirs.push(dir);
    }
  }

  const winExts = isWin ? getWinPathExts(opts.pathExt ?? env.PATHEXT) : [''];
  const toolNames = Array.isArray(opts.toolchains) ? opts.toolchains : CORE_TOOLCHAINS;
  const toolchains = toolNames.map((name) => {
    const resolvedPath = findToolInDirsPure(name, validDirs, isWin, winExts);
    return {
      name,
      available: Boolean(resolvedPath),
      path: resolvedPath,
      essential: ESSENTIAL_TOOLCHAINS.has(name),
    };
  });

  const items = [];
  if (deadDirs.length > 0) {
    items.push({
      key: 'path-hygiene:dead',
      kind: 'path-hygiene',
      severity: 'warn',
      title: `PATH has ${deadDirs.length} dead director${deadDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${deadDirs.length} dead`,
      detail: `${deadDirs.length} PATH entr${deadDirs.length === 1 ? 'y does' : 'ies do'} not exist on disk (e.g. ${deadDirs[0]}).`,
      harness: null,
      path: deadDirs[0],
      sizeBytes: 0,
      dirs: deadDirs,
      hygieneKind: 'dead',
      actions: ['fix-path-hygiene'],
    });
  }

  if (duplicates.length > 0) {
    items.push({
      key: 'path-hygiene:duplicates',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${duplicates.length} duplicate entr${duplicates.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${duplicates.length} dupes`,
      detail: `${duplicates.length} duplicate director${duplicates.length === 1 ? 'y appears' : 'ies appear'} multiple times in PATH (e.g. ${duplicates[0]}).`,
      harness: null,
      path: duplicates[0],
      sizeBytes: 0,
      dirs: duplicates,
      hygieneKind: 'duplicates',
      actions: ['fix-path-hygiene'],
    });
  }

  if (unprobedDirs.length > 0) {
    items.push({
      key: 'path-hygiene:wsl-skipped',
      kind: 'path-hygiene',
      severity: 'info',
      title: `PATH has ${unprobedDirs.length} unprobed WSL UNC entr${unprobedDirs.length === 1 ? 'y' : 'ies'}`,
      subtitle: `${unprobedDirs.length} skipped`,
      detail: `Skipped ${unprobedDirs.length} WSL UNC PATH entr${unprobedDirs.length === 1 ? 'y' : 'ies'} to avoid waking stopped WSL2 distributions.`,
      harness: null,
      path: unprobedDirs[0],
      sizeBytes: 0,
      dirs: unprobedDirs,
      hygieneKind: 'skipped-wsl',
      actions: [],
    });
  }

  for (const t of toolchains) {
    if (!t.available) {
      items.push({
        key: `toolchain:${t.name}`,
        kind: 'toolchain',
        severity: t.essential ? 'warn' : 'info',
        title: `Toolchain missing: ${t.name}`,
        subtitle: t.essential ? 'core' : 'optional',
        detail: `${t.name} executable was not found on PATH.`,
        harness: null,
        path: null,
        sizeBytes: 0,
        toolchain: t,
        discoverQuery: t.name === 'uvx' ? 'uv' : t.name,
        actions: ['install-toolchain', 'discover'],
      });
    }
  }

  return {
    pathHygiene: {
      totalEntries: rawEntries.length,
      validDirs,
      deadDirs,
      duplicates,
      unprobedDirs,
    },
    toolchains,
    items,
  };
}

const MAX_HM_SHIM_INSPECT_BYTES = 16 * 1024;
const MAX_HM_SHIM_JSON_BYTES = 8 * 1024;
const HM_PATH_COMMANDS = Object.freeze(['hm', 'harness-mgr']);
const HM_SHIM_OWNERS = new Set(['harness-mgr-shim', 'harness-manager-shim']);
const HM_RELEASE_MARKER_OWNERS = new Set(['harness-mgr-installer', 'harness-manager-installer']);
const HM_PKG_NAMES = new Set(['harness-mgr', 'harness-manager']);
const HM_LOCAL_PROJECT_MARKERS = Object.freeze([
  'package.json',
  'package-lock.json',
  'npm-shrinkwrap.json',
  'yarn.lock',
  'pnpm-lock.yaml',
  'bun.lock',
  'bun.lockb',
  '.git',
]);
const HM_POSIX_WRAPPER_MARKERS = Object.freeze([
  '# harness-mgr-shim',
  '# harness-manager-shim',
  '# harness-manager-wrapper',
]);
const HM_CELLAR_KEG_RE = /^(.*?\/Cellar\/harness-mgr\/[^/]+)(?:\/|$)/i;
const HM_CELLAR_BIN_OR_LIBEXEC_RE = /\/Cellar\/harness-mgr\/[^/]+\/(?:bin|libexec)(?:\/|$)/i;
const HM_SEMVER_CLEAN_RE = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]{1,64})?$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f-\x9f]/;
const PS_SINGLE_QUOTE_RE = /['\u2018\u2019\u201a\u201b]/g;
const TRUSTED_HOMEBREW_PREFIXES = new Set(['/opt/homebrew', '/usr/local', '/home/linuxbrew/.linuxbrew']);

function normalizePathKey(rawPath, isWin) {
  if (typeof rawPath !== 'string' || !rawPath) return '';
  let resolved;
  try {
    resolved = path.resolve(rawPath);
  } catch {
    resolved = rawPath;
  }
  const trimmed = resolved.length > 3 ? resolved.replace(/[\\/]+$/, '') : resolved;
  return isWin || IS_WIN ? trimmed.toLowerCase() : trimmed;
}

function quoteShellPathForCleanup(filePath, isWin) {
  if (typeof filePath !== 'string' || !filePath || CONTROL_CHAR_RE.test(filePath)) return null;
  if (isWin) {
    return `'${filePath.replace(PS_SINGLE_QUOTE_RE, '$&$&')}'`;
  }
  return `'${filePath.replace(/'/g, "'\\''")}'`;
}

function normalizeWslUncKey(rawPath) {
  const slash = String(rawPath || '').replace(/\//g, '\\').replace(/\\+$/, '');
  // Normalize UNC host and distro name case-insensitively, but preserve case in the Linux path inside the distro.
  const m = /^(\\\\(?:[?.]\\UNC\\)?wsl(?:\.localhost|\$))\\([^\\]+)(.*)$/i.exec(slash);
  if (m) {
    return `wsl:${m[1].toLowerCase()}\\${m[2].toLowerCase()}${m[3]}`;
  }
  return `wsl:${slash}`;
}

function resolveWindowsShimPath(baseDir, rawTarget) {
  const trimmed = String(rawTarget || '').trim();
  if (!trimmed) return null;
  // Preserve Windows drive/UNC roots as-is; normalize relative backslashes so Windows shims resolve on Linux/macOS too.
  if (/^[A-Za-z]:[\\/]/.test(trimmed) || isWslUncPath(trimmed) || trimmed.startsWith('\\\\')) {
    return path.resolve(trimmed);
  }
  const normalizedRel = trimmed.replace(/\\/g, '/');
  return path.resolve(baseDir, normalizedRel);
}

function readBoundedTextShimSafe(filePath, { followSymlink = false, maxBytes = MAX_HM_SHIM_INSPECT_BYTES } = {}) {
  const target = followSymlink ? realpathSafe(filePath) || filePath : filePath;
  const res = readFileBoundedSingleFd(target, maxBytes);
  if (!res.ok || typeof res.text !== 'string') return null;
  if (res.text.includes('\0')) return null; // binary executable
  return res.text;
}

function readHmShimJsonSafe(binDir, isWin) {
  const shimJsonPath = path.join(binDir, 'hm-shim.json');
  const raw = readBoundedTextShimSafe(shimJsonPath, { followSymlink: false, maxBytes: MAX_HM_SHIM_JSON_BYTES });
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    const managedBy = typeof parsed.managedBy === 'string' ? parsed.managedBy.trim() : '';
    const rawEntry = typeof parsed.entry === 'string' ? parsed.entry.trim() : '';
    if (!rawEntry || CONTROL_CHAR_RE.test(rawEntry)) return null;
    if (isWin && isWslUncPath(rawEntry)) {
      return {
        shimJsonPath,
        managedBy,
        isOwned: HM_SHIM_OWNERS.has(managedBy),
        entry: rawEntry,
        isWslUnc: true,
      };
    }
    return {
      shimJsonPath,
      managedBy,
      isOwned: HM_SHIM_OWNERS.has(managedBy),
      entry: resolveWindowsShimPath(binDir, rawEntry),
      isWslUnc: false,
    };
  } catch {
    return null;
  }
}

export function isOwnedWindowsShimFile(fileName, filePath) {
  const raw = readBoundedTextShimSafe(filePath, { followSymlink: false, maxBytes: MAX_HM_SHIM_INSPECT_BYTES });
  if (!raw) return false;
  const lower = fileName.toLowerCase();
  if (lower === 'hm.cmd') {
    if (/^\s*::\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw)) return true;
    // Strict allowlist matching scripts/install.ps1 Test-OwnedShimFile so customized hm.cmd files are never deleted
    const lines = raw
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);
    if (lines.length < 2 || lines.length > 10 || lines[0].toLowerCase() !== '@echo off') {
      return false;
    }
    let hasLegacyInvocation = false;
    for (const line of lines) {
      if (
        /^@echo off$/i.test(line) ||
        /^setlocal(?:\s+DisableDelayedExpansion)?$/i.test(line) ||
        /^if\s+exist\s+"[^"]+"\s+goto\s+:hm_direct$/i.test(line) ||
        /^:hm_direct$/i.test(line) ||
        /^exit\s+\/b\s+%ERRORLEVEL%$/i.test(line)
      ) {
        continue;
      }
      if (
        /^(?:"[^"]+"|node(?:\.exe)?)\s+"%~dp0hm-shim\.mjs"\s+%\*$/i.test(line) ||
        /^"%SystemRoot%\\System32\\WindowsPowerShell\\v1\.0\\powershell\.exe"\s+-NoProfile\s+-NonInteractive\s+-ExecutionPolicy\s+Bypass\s+-File\s+"%~dp0(?:hm-shim|hm)\.ps1"\s+%\*$/i.test(line) ||
        /^(?:"[^"]*node(?:\.exe)?"|node(?:\.exe)?)\s+"[^"]*harness-(?:mgr|manager)(?:[\\/]app)?[\\/]bin[\\/]hm\.js"\s+%\*$/i.test(line)
      ) {
        hasLegacyInvocation = true;
        continue;
      }
      return false;
    }
    return hasLegacyInvocation;
  }
  if (lower === 'hm-shim.json') {
    try {
      const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
      return Boolean(
        parsed &&
          typeof parsed === 'object' &&
          !Array.isArray(parsed) &&
          typeof parsed.managedBy === 'string' &&
          HM_SHIM_OWNERS.has(parsed.managedBy.trim())
      );
    } catch {
      return false;
    }
  }
  if (lower === 'hm-shim.mjs') {
    return (
      /^\s*\/\/\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw) ||
      (raw.includes("new URL('./hm-shim.json', import.meta.url)") &&
        raw.includes('hm-shim: missing entry path in hm-shim.json'))
    );
  }
  if (lower === 'hm-shim.ps1') {
    return (
      /^\s*#\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw) ||
      (raw.includes("Join-Path $PSScriptRoot 'hm-shim.json'") &&
        raw.includes('hm-shim: invalid'))
    );
  }
  if (lower === 'hm.ps1') {
    return /^\s*#\s*harness-(?:mgr|manager)-shim\s*$/im.test(raw);
  }
  return false;
}

function collectOwnedWindowsShimFiles(binDir, launcherExecPath) {
  // Never suggest deleting hm-shim.* helper files if the launcher itself (or any sibling hm.cmd/hm.ps1
  // that is unowned, symlinked, unreadable, or oversized) may depend on them.
  if (launcherExecPath) {
    const launcherBase = path.basename(launcherExecPath);
    if (!isOwnedWindowsShimFile(launcherBase, launcherExecPath)) {
      return [];
    }
  }
  for (const launcherName of ['hm.cmd', 'hm.ps1']) {
    const launcherPath = path.join(binDir, launcherName);
    const lst = lstatSafe(launcherPath);
    if (!lst) continue;
    // Fail closed if an existing sibling launcher is a symlink/reparse point, directory, or unreadable/oversized
    if (lst.isSymbolicLink() || !lst.isFile()) return [];
    const raw = readBoundedTextShimSafe(launcherPath, { followSymlink: false, maxBytes: MAX_HM_SHIM_INSPECT_BYTES });
    if (raw === null) return [];
    if (/hm-shim\.(?:json|mjs|ps1)/i.test(raw) && !isOwnedWindowsShimFile(launcherName, launcherPath)) {
      return [];
    }
  }
  const owned = [];
  for (const name of ['hm.cmd', 'hm-shim.json', 'hm-shim.mjs', 'hm-shim.ps1', 'hm.ps1']) {
    const candidate = path.join(binDir, name);
    if (isOwnedWindowsShimFile(name, candidate)) {
      owned.push(candidate);
    }
  }
  return owned;
}

export function isOwnedPosixWrapperContent(rawText) {
  if (typeof rawText !== 'string' || !rawText) return false;
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter(Boolean);
  if (lines.length < 3 || lines.length > 6) return false;
  if (lines[0] !== '#!/usr/bin/env sh' && lines[0] !== '#!/bin/sh') return false;
  let hasMarker = false;
  let execCount = 0;
  for (let i = 1; i < lines.length; i++) {
    const line = lines[i];
    if (HM_POSIX_WRAPPER_MARKERS.includes(line)) {
      hasMarker = true;
      continue;
    }
    if (line === 'set -eu' || line === 'set -e') continue;
    if (/^exec\s+node\s+.+\s+"\$@"$/.test(line)) {
      execCount++;
      continue;
    }
    return false;
  }
  return hasMarker && execCount === 1;
}

function parseFirstShellToken(text, startIdx) {
  let i = startIdx;
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  if (i >= text.length) return null;
  let out = '';
  let inSingle = false;
  let inDouble = false;
  while (i < text.length) {
    const ch = text[i];
    if (inSingle) {
      if (ch === "'") {
        inSingle = false;
      } else {
        out += ch;
      }
      i++;
      continue;
    }
    if (inDouble) {
      if (ch === '\\' && i + 1 < text.length) {
        out += text[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"') {
        inDouble = false;
      } else {
        out += ch;
      }
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      i++;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      i++;
      continue;
    }
    if (ch === ' ' || ch === '\t' || ch === '\r' || ch === '\n') {
      break;
    }
    if (ch === '\\' && i + 1 < text.length) {
      out += text[i + 1];
      i += 2;
      continue;
    }
    out += ch;
    i++;
  }
  if (inSingle || inDouble || !out) return null;
  return { value: out, nextIdx: i };
}

function parsePosixWrapperEntry(rawText) {
  const lines = rawText.split(/\r?\n/);
  const hasOwnedMarker = lines.some((l) => HM_POSIX_WRAPPER_MARKERS.includes(l.trim()));
  let entryPath = null;
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const execMatch = /^(?:[A-Za-z_][A-Za-z0-9_]*=\S+\s+)*exec\s+/i.exec(line);
    if (!execMatch) continue;
    const first = parseFirstShellToken(line, execMatch[0].length);
    if (!first) continue;
    const firstBase = path.basename(first.value).toLowerCase();
    if (firstBase === 'node' || firstBase === 'node.exe') {
      const second = parseFirstShellToken(line, first.nextIdx);
      if (second && second.value && !CONTROL_CHAR_RE.test(second.value)) {
        entryPath = second.value;
        break;
      }
    } else if (
      /\/Cellar\/harness-mgr\//i.test(first.value) ||
      /\/opt\/harness-mgr\//i.test(first.value) ||
      /bin[\\/]hm(?:\.m?js)?$/i.test(first.value)
    ) {
      if (!CONTROL_CHAR_RE.test(first.value)) {
        entryPath = first.value;
        break;
      }
    }
  }
  return { hasOwnedMarker, entryPath };
}

function inferInstallDirFromEntry(entryPath) {
  if (!entryPath || typeof entryPath !== 'string') return null;
  const resolved = path.resolve(entryPath);
  const base = path.basename(resolved).toLowerCase();
  const parent = path.dirname(resolved);
  const parentBase = path.basename(parent).toLowerCase();
  if ((base === 'hm.js' || base === 'hm.mjs' || base === 'hm.cjs' || base === 'hm' || base === 'harness-mgr') && parentBase === 'bin') {
    return path.dirname(parent);
  }
  return null;
}

function readHmPackageInfoSafe(installDir) {
  if (!installDir) return null;
  const raw = readBoundedTextShimSafe(path.join(installDir, 'package.json'), {
    followSymlink: false,
    maxBytes: 65536,
  });
  if (!raw) return null;
  try {
    const pkg = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return null;
    const name = typeof pkg.name === 'string' ? pkg.name.trim() : '';
    if (!HM_PKG_NAMES.has(name)) return null;
    const rawVer = typeof pkg.version === 'string' ? pkg.version.trim() : '';
    const version = HM_SEMVER_CLEAN_RE.test(rawVer) ? rawVer : null;
    return { name, version };
  } catch {
    return null;
  }
}

export function hasVerifiedReleaseMarkerNonblocking(installDir) {
  if (!installDir) return false;
  const raw = readBoundedTextShimSafe(path.join(installDir, '.hm-installer-release.json'), {
    followSymlink: false,
    maxBytes: MAX_HM_SHIM_JSON_BYTES,
  });
  if (!raw) return false;
  try {
    const data = JSON.parse(raw.replace(/^\uFEFF/, ''));
    if (!data || typeof data !== 'object' || Array.isArray(data)) return false;
    if (typeof data.managedBy !== 'string' || !HM_RELEASE_MARKER_OWNERS.has(data.managedBy.trim())) {
      return false;
    }
    const modeVal = typeof data.mode === 'string' ? data.mode.trim() : '';
    if (modeVal && modeVal !== 'release') return false;
    return true;
  } catch {
    return false;
  }
}

function isGlobalNpmInstallDirNonblocking(installDir, isWin) {
  const resolved = path.resolve(installDir);
  const pkgBase = path.basename(resolved);
  const nodeModulesDir = path.dirname(resolved);
  const parentBase = path.basename(nodeModulesDir);
  const eq = (a, b) => (isWin || IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!eq(pkgBase, 'harness-mgr') || !eq(parentBase, 'node_modules')) {
    return false;
  }
  const segments = resolved.split(/[\\/]+/).filter(Boolean);
  for (const seg of segments) {
    const lower = seg.toLowerCase();
    if (lower === '_npx' || lower === '.npx') return false;
  }
  const nodeModulesParent = path.dirname(nodeModulesDir);
  for (const marker of HM_LOCAL_PROJECT_MARKERS) {
    if (lstatSafe(path.join(nodeModulesParent, marker))) {
      return false;
    }
  }
  return true;
}

/**
 * Nonblocking, O_NOFOLLOW + O_NONBLOCK install-mode classification safe for untrusted PATH targets
 * (never blocks on a FIFO `package.json` or `.hm-installer-release.json`).
 */
export function detectInstallModeNonblocking(installDir, isWin) {
  const dir = path.resolve(installDir);
  if (lstatSafe(path.join(dir, '.git'))) {
    return { mode: 'git', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo: readHmPackageInfoSafe(dir) };
  }
  const realDir = realpathSafe(dir) || dir;
  if (isHarnessMgrCellarPath(dir, isWin) || isHarnessMgrCellarPath(realDir, isWin)) {
    return { mode: 'homebrew', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo: readHmPackageInfoSafe(dir) };
  }
  const pkgInfo = readHmPackageInfoSafe(dir);
  if (pkgInfo) {
    if (hasVerifiedReleaseMarkerNonblocking(dir)) {
      return { mode: 'release', installDir: dir, hasVerifiedReleaseMarker: true, pkgInfo };
    }
    if (isGlobalNpmInstallDirNonblocking(dir, isWin)) {
      return { mode: 'npm', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo };
    }
  }
  return { mode: 'manual', installDir: dir, hasVerifiedReleaseMarker: false, pkgInfo };
}

function isHarnessMgrCellarPath(rawPath, isWin) {
  if (isWin || typeof rawPath !== 'string' || !rawPath) return false;
  const slash = rawPath.replace(/\\/g, '/');
  if (isHomebrewCellarPath(rawPath, false) && HM_CELLAR_BIN_OR_LIBEXEC_RE.test(slash)) {
    return true;
  }
  return /\/Cellar\/harness-mgr\/[^/]+\/bin(?:\/|$)/i.test(slash);
}

function extractCellarKegRoot(rawPath) {
  if (typeof rawPath !== 'string' || !rawPath) return null;
  const m = HM_CELLAR_KEG_RE.exec(rawPath.replace(/\\/g, '/'));
  return m ? m[1] : null;
}

export function deriveNpmGlobalPackageAndPrefix(installDir, isWin, pkgInfo) {
  if (!installDir || typeof installDir !== 'string') return null;
  if (!pkgInfo || !HM_PKG_NAMES.has(pkgInfo.name)) return null;
  const resolved = path.resolve(installDir);
  const pkgBase = path.basename(resolved);
  const nodeModulesDir = path.dirname(resolved);
  const parentBase = path.basename(nodeModulesDir);
  const eq = (a, b) => (isWin || IS_WIN ? a.toLowerCase() === b.toLowerCase() : a === b);
  if (!eq(parentBase, 'node_modules') || !eq(pkgBase, pkgInfo.name)) {
    return null;
  }
  if (!isGlobalNpmInstallDirNonblocking(resolved, isWin)) {
    return null;
  }
  const nmParent = path.dirname(nodeModulesDir);
  if (!nmParent || nmParent === nodeModulesDir) return null;
  if (!isWin) {
    // On POSIX, `npm uninstall -g --prefix P` exclusively targets `P/lib/node_modules/<pkg>`.
    if (path.basename(nmParent) !== 'lib') return null;
    const prefix = path.dirname(nmParent);
    if (!prefix || prefix === nmParent) return null;
    return { prefix, packageName: pkgInfo.name };
  }
  return { prefix: nmParent, packageName: pkgInfo.name };
}

export function deriveVerifiedBrewBinary(entry, isWin) {
  if (isWin) return null;
  const kegRoot =
    extractCellarKegRoot(entry.installDir || '') ||
    extractCellarKegRoot(entry.entryPath || '') ||
    extractCellarKegRoot(entry.execPath || '');
  if (!kegRoot) return null;
  const cellarIdx = kegRoot.toLowerCase().lastIndexOf('/cellar/harness-mgr/');
  if (cellarIdx <= 0) return null;
  const brewPrefix = kegRoot.slice(0, cellarIdx).replace(/\/+$/, '');
  // Only emit an executable brew path for standard trusted Homebrew prefixes (never arbitrary user-writable dirs).
  if (!TRUSTED_HOMEBREW_PREFIXES.has(brewPrefix)) return null;
  const brewBin = path.posix.join(brewPrefix, 'bin', 'brew');
  if (isExecutableFilePure(brewBin, false)) {
    return brewBin;
  }
  return null;
}

function resolveNearestExistingRealpath(absPath) {
  let cur = path.resolve(absPath);
  const tail = [];
  for (let i = 0; i < 64; i++) {
    const real = realpathSafe(cur);
    if (real) {
      return tail.length > 0 ? path.join(real, ...tail.reverse()) : real;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    tail.push(path.basename(cur));
    cur = parent;
  }
  return null;
}

function getEffectiveConfigDirsForSafety({ env, platform, homeDir, localAppDataDir, xdgConfigHome }) {
  const dirs = [];
  const isWin = platform === 'win32';
  const pushDir = (d) => {
    if (typeof d !== 'string' || !d.trim()) return;
    const abs = path.resolve(d.trim());
    dirs.push(abs);
    const real = realpathSafe(abs) || resolveNearestExistingRealpath(abs);
    if (real && real !== abs) dirs.push(real);
  };
  if (env && typeof env.HM_CONFIG_DIR === 'string' && env.HM_CONFIG_DIR.trim()) {
    pushDir(env.HM_CONFIG_DIR);
  }
  if (typeof process.env.HM_CONFIG_DIR === 'string' && process.env.HM_CONFIG_DIR.trim()) {
    pushDir(process.env.HM_CONFIG_DIR);
  }
  if (isWin) {
    const base =
      (typeof localAppDataDir === 'string' && localAppDataDir.trim()) ||
      (env && typeof env.LOCALAPPDATA === 'string' && env.LOCALAPPDATA.trim()) ||
      (homeDir ? path.join(homeDir, 'AppData', 'Local') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  } else {
    const base =
      (typeof xdgConfigHome === 'string' && xdgConfigHome.trim()) ||
      (env && typeof env.XDG_CONFIG_HOME === 'string' && env.XDG_CONFIG_HOME.trim()) ||
      (homeDir ? path.join(homeDir, '.config') : null);
    if (base) {
      pushDir(path.join(base, 'harness-mgr'));
      pushDir(path.join(base, 'harness-manager'));
    }
  }
  pushDir(getConfigDir());
  return dirs;
}

export function isReleaseDirSafeForRecursiveCleanup(installDir, safetyCtx) {
  if (!installDir || typeof installDir !== 'string') return false;
  // Paths here come from host `path.resolve` / `realpathSafe`, so match using host path semantics.
  const hostPlatform = process.platform;
  const checkPaths = [path.resolve(installDir)];
  const realDir = realpathSafe(installDir);
  if (realDir && realDir !== checkPaths[0]) checkPaths.push(realDir);

  // Refuse recursive deletion if config.json lives directly inside the app directory
  for (const p of checkPaths) {
    if (lstatSafe(path.join(p, 'config.json'))) return false;
  }

  // Refuse recursive deletion if any effective config directory overlaps installDir
  // (e.g., HM_CONFIG_DIR points inside or equals installDir, or installDir contains configDir)
  const cfgDirs = getEffectiveConfigDirsForSafety(safetyCtx);
  for (const cfgDir of cfgDirs) {
    for (const p of checkPaths) {
      if (isPathInsideDir(cfgDir, p, hostPlatform)) {
        return false;
      }
    }
  }

  // Refuse recursive deletion if any other detected hm install (target, entry, binDir, or shim) lives inside installDir
  const otherInstalls = Array.isArray(safetyCtx.otherInstalls) ? safetyCtx.otherInstalls : [];
  for (const other of otherInstalls) {
    if (!other) continue;
    const protectedPaths = [
      other.execPath,
      other.binDir,
      other.entryPath,
      other.installDir,
      ...(Array.isArray(other.shims) ? other.shims : []),
    ].filter((x) => typeof x === 'string' && x);
    for (const rawOther of protectedPaths) {
      if (isWslUncPath(rawOther)) continue;
      const variants = [path.resolve(rawOther)];
      const realOther = realpathSafe(rawOther);
      if (realOther && realOther !== variants[0]) variants.push(realOther);
      for (const otherP of variants) {
        for (const p of checkPaths) {
          if (isPathInsideDir(otherP, p, hostPlatform)) {
            return false;
          }
        }
      }
    }
  }
  return true;
}

function inspectHmExecutableOnPath(execPath, binDir, cmdName, isWin) {
  const lst = lstatSafe(execPath);
  const isSymlink = Boolean(lst?.isSymbolicLink?.());
  const realExec = realpathSafe(execPath);
  const resolvedExec = realExec || path.resolve(execPath);
  const ext = path.extname(execPath).toLowerCase();
  const baseLower = path.basename(execPath).toLowerCase();
  const rawText = readBoundedTextShimSafe(execPath, { followSymlink: true });

  let shimKind = isSymlink ? 'symlink' : 'unknown';
  let entryPath = null;
  let installDir = null;
  let ownedShimFiles = [];
  let entryIsWslUnc = false;

  // 1. Windows install.ps1 shim (`hm.cmd` or owned legacy `hm.ps1` backed by `hm-shim.json`)
  const mentionsHmShim =
    typeof rawText === 'string' &&
    (/(?:^|\n)\s*(?:::|#)\s*harness-(?:mgr|manager)-shim\s*(?:\r?$|\n)/i.test(rawText) ||
      /%~dp0hm-shim\.(?:mjs|ps1)/i.test(rawText) ||
      /Join-Path\s+\$PSScriptRoot\s+'hm-shim\.json'/i.test(rawText));
  if (mentionsHmShim && (baseLower === 'hm.cmd' || baseLower === 'hm.ps1')) {
    const shimMeta = readHmShimJsonSafe(binDir, isWin);
    if (shimMeta && (shimMeta.isOwned || /%~dp0hm-shim\.(?:mjs|ps1)/i.test(rawText))) {
      shimKind = 'hm-installer-shim';
      entryPath = shimMeta.entry;
      entryIsWslUnc = Boolean(shimMeta.isWslUnc);
      if (!entryIsWslUnc) {
        installDir = inferInstallDirFromEntry(entryPath);
      }
      ownedShimFiles = collectOwnedWindowsShimFiles(binDir, execPath);
    }
  }

  // 2. npm / pnpm / yarn generated shims (.cmd, .ps1, or extensionless sh)
  if (!entryPath && typeof rawText === 'string') {
    const npmEntry = parseNpmShimEntry(rawText, binDir);
    if (npmEntry) {
      shimKind = 'npm';
      entryPath = npmEntry;
      installDir = inferInstallDirFromEntry(npmEntry);
    }
  }

  // 3. POSIX install.sh wrapper or Homebrew exec wrapper script (preserve literal backslashes in POSIX paths)
  if (!entryPath && typeof rawText === 'string' && (ext === '' || ext === '.sh')) {
    const parsed = parsePosixWrapperEntry(rawText);
    if (parsed.hasOwnedMarker) {
      shimKind = 'hm-installer-wrapper';
      if (parsed.entryPath) {
        if (isWin && isWslUncPath(parsed.entryPath)) {
          entryPath = parsed.entryPath;
          entryIsWslUnc = true;
        } else if (path.isAbsolute(parsed.entryPath) || /^[A-Za-z]:[\\/]/.test(parsed.entryPath)) {
          entryPath = path.resolve(parsed.entryPath);
          installDir = inferInstallDirFromEntry(entryPath);
        }
      }
      // Require exact whole-wrapper ownership signature before suggesting `rm -f`
      if (!isSymlink && isOwnedPosixWrapperContent(rawText)) {
        ownedShimFiles = [execPath];
      }
    } else if (parsed.entryPath) {
      if (isWin && isWslUncPath(parsed.entryPath)) {
        entryPath = parsed.entryPath;
        entryIsWslUnc = true;
      } else if (path.isAbsolute(parsed.entryPath) || /^[A-Za-z]:[\\/]/.test(parsed.entryPath)) {
        // Only infer targets from absolute paths in unowned wrappers (relative paths depend on caller cwd)
        entryPath = path.resolve(parsed.entryPath);
        const realEntry = realpathSafe(entryPath) || entryPath;
        installDir = inferInstallDirFromEntry(realEntry);
        if (isHarnessMgrCellarPath(realEntry, isWin) || isHarnessMgrCellarPath(resolvedExec, isWin)) {
          shimKind = 'homebrew';
        } else {
          shimKind = 'wrapper';
        }
      }
    }
  }

  // 4. Direct symlink or direct script in `<repo>/bin/hm.js` or Homebrew Cellar
  if (!entryPath) {
    const inferredFromReal = inferInstallDirFromEntry(resolvedExec);
    if (inferredFromReal) {
      const pkg = readHmPackageInfoSafe(inferredFromReal);
      if (pkg || isHarnessMgrCellarPath(resolvedExec, isWin)) {
        entryPath = resolvedExec;
        installDir = inferredFromReal;
        if (isHarnessMgrCellarPath(resolvedExec, isWin)) {
          shimKind = 'homebrew';
        } else if (!isSymlink) {
          shimKind = 'direct';
        }
      }
    }
  }

  // Never probe WSL UNC paths resolved from shim metadata (avoids waking stopped WSL2 distros)
  if (entryIsWslUnc || (isWin && entryPath && isWslUncPath(entryPath))) {
    return {
      execPath,
      binDir,
      cmdName,
      ext,
      isSymlink,
      entryPath,
      installDir: null,
      installType: shimKind === 'hm-installer-shim' ? 'release' : 'manual',
      shimKind,
      pkgInfo: null,
      version: null,
      stale: false,
      hasVerifiedReleaseMarker: false,
      ownedShimFiles,
      targetKey: normalizeWslUncKey(entryPath),
    };
  }

  // Canonicalize entry & installDir through symlinks (handles npm link -> git checkout, Homebrew opt -> Cellar)
  let canonicalEntry = entryPath ? realpathSafe(entryPath) || path.resolve(entryPath) : null;
  let canonicalInstallDir = installDir ? realpathSafe(installDir) || path.resolve(installDir) : null;
  if (canonicalEntry && !canonicalInstallDir) {
    canonicalInstallDir = inferInstallDirFromEntry(canonicalEntry);
  } else if (canonicalEntry && canonicalInstallDir) {
    const inferredReal = inferInstallDirFromEntry(canonicalEntry);
    if (inferredReal) canonicalInstallDir = realpathSafe(inferredReal) || inferredReal;
  }

  const stale = Boolean(entryPath && !statSafe(entryPath));

  // Classify install type via nonblocking regular-file probes: 'release' | 'npm' | 'homebrew' | 'git' | 'manual'
  let installType = 'manual';
  let hasVerifiedReleaseMarker = false;
  let pkgInfo = null;
  if (canonicalInstallDir) {
    const modeInfo = detectInstallModeNonblocking(canonicalInstallDir, isWin);
    installType = modeInfo.mode;
    hasVerifiedReleaseMarker = modeInfo.hasVerifiedReleaseMarker;
    pkgInfo = modeInfo.pkgInfo;
    if (modeInfo.mode === 'manual') {
      if (
        isHarnessMgrCellarPath(canonicalInstallDir, isWin) ||
        isHarnessMgrCellarPath(canonicalEntry || '', isWin) ||
        isHarnessMgrCellarPath(resolvedExec, isWin)
      ) {
        installType = 'homebrew';
      } else if (stale && (shimKind === 'hm-installer-shim' || shimKind === 'hm-installer-wrapper')) {
        installType = 'release';
      } else if (stale && shimKind === 'npm') {
        installType = 'npm';
      }
    }
  } else if (isHarnessMgrCellarPath(resolvedExec, isWin)) {
    installType = 'homebrew';
    canonicalInstallDir = extractCellarKegRoot(resolvedExec) || path.dirname(resolvedExec);
  }

  // Build canonical deduplication target key:
  // - Homebrew Cellar kegs deduplicate by Cellar/harness-mgr/<ver> keg root
  // - Known hm installs deduplicate by canonical installDir
  // - Unknown binaries/scripts deduplicate by canonical executable path
  let targetKey;
  if (installType === 'homebrew') {
    const kegRoot =
      extractCellarKegRoot(canonicalInstallDir || '') ||
      extractCellarKegRoot(canonicalEntry || '') ||
      extractCellarKegRoot(resolvedExec);
    targetKey = kegRoot ? `homebrew:${normalizePathKey(kegRoot, isWin)}` : `dir:${normalizePathKey(canonicalInstallDir || resolvedExec, isWin)}`;
  } else if (canonicalInstallDir) {
    targetKey = `dir:${normalizePathKey(canonicalInstallDir, isWin)}`;
  } else {
    targetKey = `bin:${normalizePathKey(resolvedExec, isWin)}`;
  }

  return {
    execPath,
    binDir,
    cmdName,
    ext,
    isSymlink,
    entryPath: canonicalEntry || entryPath,
    installDir: canonicalInstallDir,
    installType,
    shimKind,
    pkgInfo,
    version: pkgInfo?.version || null,
    stale,
    hasVerifiedReleaseMarker,
    ownedShimFiles,
    targetKey,
  };
}

function formatCleanupCommandText(cmdSpec, { isWin, transformPath = (p) => p }) {
  const quote = (rawPath) => quoteShellPathForCleanup(transformPath(rawPath), isWin);
  switch (cmdSpec.commandKind) {
    case 'remove-files': {
      const quoted = (cmdSpec.rawPaths || []).map(quote).filter(Boolean);
      if (quoted.length === 0) return null;
      return isWin
        ? `Remove-Item -Force -LiteralPath ${quoted.join(', ')}`
        : `rm -f ${quoted.join(' ')}`;
    }
    case 'remove-dir': {
      const qDir = cmdSpec.rawPaths?.[0] ? quote(cmdSpec.rawPaths[0]) : null;
      if (!qDir) return null;
      return isWin
        ? `Remove-Item -Recurse -Force -LiteralPath ${qDir}`
        : `rm -rf ${qDir}`;
    }
    case 'remove-symlink': {
      const qLink = cmdSpec.rawPaths?.[0] ? quote(cmdSpec.rawPaths[0]) : null;
      if (!qLink) return null;
      return isWin ? `Remove-Item -LiteralPath ${qLink}` : `rm -f ${qLink}`;
    }
    case 'npm-uninstall': {
      const prefix = cmdSpec.rawPaths?.[0];
      const pkgName = cmdSpec.packageName && HM_PKG_NAMES.has(cmdSpec.packageName) ? cmdSpec.packageName : null;
      if (!prefix || !pkgName) return null;
      const qPrefix = quote(prefix);
      if (!qPrefix) return null;
      return `npm uninstall -g --prefix ${qPrefix} ${pkgName}`;
    }
    case 'brew-uninstall': {
      const brewBin = cmdSpec.rawPaths?.[0];
      if (!brewBin) return null;
      const qBrew = quote(brewBin);
      if (!qBrew) return null;
      return `${qBrew} uninstall harness-mgr`;
    }
    case 'posix-path-prepend': {
      const qBin = cmdSpec.rawPaths?.[0] ? quote(cmdSpec.rawPaths[0]) : null;
      if (!qBin) return null;
      return `export PATH=${qBin}:"$PATH"`;
    }
    default:
      return null;
  }
}

export function buildCleanupCommandsForInstall(entry, role, { isWin, desiredBinDir, safetyCtx } = {}) {
  const cmds = [];
  const effectiveWin = isWin ?? IS_WIN;
  const effectiveSafetyCtx = safetyCtx || { env: process.env, platform: effectiveWin ? 'win32' : process.platform };
  const configPathHint = effectiveWin
    ? '%LOCALAPPDATA%\\harness-mgr\\config.json'
    : '~/.config/harness-mgr/config.json';

  const rawOwnedFiles = Array.isArray(entry.ownedShimFiles) ? entry.ownedShimFiles : [];
  const seenOwned = new Set();
  const existingOwnedFiles = [];
  for (const f of rawOwnedFiles) {
    if (typeof f !== 'string' || !f.trim()) continue;
    const key = normalizePathKey(f, effectiveWin);
    if (seenOwned.has(key)) continue;
    if (lstatSafe(f)) {
      seenOwned.add(key);
      existingOwnedFiles.push(f);
    }
  }
  const isInstallerShimKind =
    entry.shimKind === 'hm-installer-shim' ||
    entry.shimKind === 'hm-installer-wrapper' ||
    rawOwnedFiles.length > 0;
  let ownedFiles = existingOwnedFiles;
  if (
    ownedFiles.length === 0 &&
    isInstallerShimKind &&
    typeof entry.execPath === 'string' &&
    entry.execPath.trim() &&
    Boolean(lstatSafe(entry.execPath))
  ) {
    const execBase = path.basename(entry.execPath);
    const verifiedExec = effectiveWin
      ? isOwnedWindowsShimFile(execBase, entry.execPath)
      : isOwnedPosixWrapperContent(
          readBoundedTextShimSafe(entry.execPath, { followSymlink: false, maxBytes: MAX_HM_SHIM_INSPECT_BYTES })
        );
    if (verifiedExec) {
      ownedFiles = [entry.execPath];
    }
  }
  const hasInstallerShim = isInstallerShimKind && ownedFiles.length > 0;

  if (hasInstallerShim) {
    const spec = {
      commandKind: 'remove-files',
      rawPaths: [...ownedFiles],
    };
    const command = formatCleanupCommandText(spec, { isWin: effectiveWin });
    if (command) {
      const binDirs = [...new Set(ownedFiles.map((f) => path.dirname(f)))];
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command,
        commandKind: spec.commandKind,
        rawPaths: spec.rawPaths,
        isWin: effectiveWin,
        note: `Removes legacy hm-shim files in ${binDirs.join(', ')} (preserves ${configPathHint}).`,
      });
    }
    if (
      entry.installType === 'release' &&
      entry.hasVerifiedReleaseMarker &&
      !entry.hasUnownedLauncher &&
      entry.installDir &&
      !entry.stale &&
      isReleaseDirSafeForRecursiveCleanup(entry.installDir, effectiveSafetyCtx)
    ) {
      const dirSpec = {
        commandKind: 'remove-dir',
        rawPaths: [entry.installDir],
      };
      const dirCmd = formatCleanupCommandText(dirSpec, { isWin: effectiveWin });
      if (dirCmd) {
        cmds.push({
          role,
          installType: entry.installType,
          path: entry.installDir,
          command: dirCmd,
          commandKind: dirSpec.commandKind,
          rawPaths: dirSpec.rawPaths,
          isWin: effectiveWin,
          note: `Optional: removes legacy release app directory while preserving ${configPathHint}.`,
        });
      }
    }
    return cmds;
  }

  if (entry.installType === 'npm') {
    const npmMeta = !entry.stale ? deriveNpmGlobalPackageAndPrefix(entry.installDir, effectiveWin, entry.pkgInfo) : null;
    const spec = {
      commandKind: 'npm-uninstall',
      rawPaths: npmMeta ? [npmMeta.prefix] : [],
      packageName: npmMeta ? npmMeta.packageName : null,
    };
    const command = formatCleanupCommandText(spec, { isWin: effectiveWin });
    cmds.push({
      role,
      installType: 'npm',
      path: entry.execPath,
      command,
      commandKind: spec.commandKind,
      rawPaths: spec.rawPaths,
      packageName: spec.packageName,
      isWin: effectiveWin,
      note: command
        ? 'Removes the global npm harness-mgr package from its verified npm prefix.'
        : 'Uninstall the global npm harness-mgr package from the Node/npm installation owning this path.',
    });
    return cmds;
  }

  if (entry.installType === 'homebrew') {
    const brewBin = deriveVerifiedBrewBinary(entry, effectiveWin);
    const spec = {
      commandKind: 'brew-uninstall',
      rawPaths: brewBin ? [brewBin] : [],
    };
    const command = formatCleanupCommandText(spec, { isWin: false });
    cmds.push({
      role,
      installType: 'homebrew',
      path: entry.execPath,
      command,
      commandKind: spec.commandKind,
      rawPaths: spec.rawPaths,
      isWin: false,
      note: command
        ? 'Removes the Homebrew harness-mgr formula using the verified owning brew binary.'
        : 'Uninstall harness-mgr using the Homebrew installation that owns this Cellar keg.',
    });
    return cmds;
  }

  // Never suggest deleting user git checkouts or external/manual binaries.
  if (entry.isSymlink) {
    const linkSpec = {
      commandKind: 'remove-symlink',
      rawPaths: [entry.execPath],
    };
    const linkCmd = formatCleanupCommandText(linkSpec, { isWin: effectiveWin });
    if (linkCmd) {
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command: linkCmd,
        commandKind: linkSpec.commandKind,
        rawPaths: linkSpec.rawPaths,
        isWin: effectiveWin,
        note:
          entry.installType === 'git'
            ? 'Removes only the PATH symlink (leaves your git checkout untouched).'
            : 'Removes only the PATH symlink (leaves the target binary untouched).',
      });
      return cmds;
    }
  }

  if (desiredBinDir) {
    if (effectiveWin) {
      // Never put prose ("Move ...") in the executable command field (`Move` is a PowerShell alias for Move-Item).
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command: null,
        commandKind: 'manual-path-reorder',
        rawPaths: [desiredBinDir],
        isWin: effectiveWin,
        note:
          entry.installType === 'git'
            ? `Reorder User PATH to place ${desiredBinDir} earlier instead of deleting your git checkout.`
            : `Reorder User PATH to place ${desiredBinDir} earlier instead of deleting an unmanaged external binary.`,
      });
    } else {
      const prepSpec = {
        commandKind: 'posix-path-prepend',
        rawPaths: [desiredBinDir],
      };
      const prepCmd = formatCleanupCommandText(prepSpec, { isWin: false });
      cmds.push({
        role,
        installType: entry.installType,
        path: entry.execPath,
        command: prepCmd,
        commandKind: prepSpec.commandKind,
        rawPaths: prepSpec.rawPaths,
        isWin: false,
        note:
          entry.installType === 'git'
            ? 'Reorder PATH instead of deleting your git checkout.'
            : 'Reorder PATH instead of deleting an unmanaged external binary.',
      });
    }
  }
  return cmds;
}

/**
 * Detect whether `targetPath` lies inside a known cloud-synced directory
 * (OneDrive, Dropbox, iCloud Drive / Mobile Documents/com~apple~CloudDocs, Google Drive).
 *
 * @param {string | null | undefined} targetPath
 * @param {{ platform?: string, env?: Record<string, string | undefined> }} [opts]
 * @returns {{ provider: string, matchedSegment: string, path: string } | null}
 */
export function detectCloudSyncProvider(targetPath, opts = {}) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return null;
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const env = opts.env && typeof opts.env === 'object' ? opts.env : null;

  const candidates = [targetPath.trim()];
  const real = realpathSafe(targetPath.trim());
  if (real && real !== candidates[0]) {
    candidates.push(real);
  }

  for (const candidate of candidates) {
    if (env) {
      for (const envKey of ['OneDrive', 'OneDriveCommercial', 'OneDriveConsumer']) {
        const envVal = env[envKey];
        if (typeof envVal === 'string' && envVal.trim()) {
          const pathMod = isWin ? path.win32 : path.posix;
          if (pathMod.isAbsolute(envVal.trim()) && isPathInsideDir(candidate, envVal.trim(), platform)) {
            return { provider: 'OneDrive', matchedSegment: envVal.trim(), path: candidate };
          }
        }
      }
    }

    const slashNorm = candidate.replace(/\\/g, '/');
    if (/(?:^|\/)Mobile Documents\/com~apple~CloudDocs(?:\/|$)/i.test(slashNorm)) {
      return {
        provider: 'iCloud Drive',
        matchedSegment: 'Mobile Documents/com~apple~CloudDocs',
        path: candidate,
      };
    }

    const segments = slashNorm.split('/').filter(Boolean);
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i];
      const lower = seg.toLowerCase();
      const prevLower = i > 0 ? segments[i - 1].toLowerCase() : '';

      if (
        lower === 'onedrive' ||
        lower.startsWith('onedrive - ') ||
        (prevLower === 'cloudstorage' && lower.startsWith('onedrive-'))
      ) {
        return { provider: 'OneDrive', matchedSegment: seg, path: candidate };
      }
      if (lower === 'dropbox' || lower.startsWith('dropbox (')) {
        return { provider: 'Dropbox', matchedSegment: seg, path: candidate };
      }
      if (lower === 'icloud drive' || lower === 'iclouddrive') {
        return { provider: 'iCloud Drive', matchedSegment: seg, path: candidate };
      }
      if (
        lower === 'google drive' ||
        lower === 'googledrive' ||
        (prevLower === 'cloudstorage' && lower.startsWith('googledrive-'))
      ) {
        return { provider: 'Google Drive', matchedSegment: seg, path: candidate };
      }
    }
  }

  return null;
}

/**
 * Scan PATH for all `hm` / `harness-mgr` executables, deduplicate same-target shims,
 * detect shadowed installs with copy-pasteable cleanup commands, and flag cloud-synced
 * git checkouts of the active `hm` install.
 *
 * Pure filesystem inspection — zero subprocess spawns and never mutates or deletes files.
 */
export function checkHmInstallHygiene(opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  const delimiter = opts.delimiter || (isWin ? ';' : ':');
  const env = opts.env || process.env;
  const rawPath =
    opts.pathEnv !== undefined
      ? String(opts.pathEnv || '')
      : String(env.PATH || env.Path || '');

  // Not trimmed: on POSIX `repo` and `repo ` are different directories.
  const scanCwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : process.cwd();

  let validDirs;
  if (Array.isArray(opts.validDirs)) {
    validDirs = opts.validDirs
      .filter((d) => typeof d === 'string' && d.length > 0)
      .map((d) => (isWin && isWslUncPath(d) ? d : path.resolve(scanCwd, d)));
  } else {
    const rawParts = rawPath ? rawPath.split(delimiter) : [];
    const seenDirs = new Set();
    validDirs = [];
    for (const part of rawParts) {
      // Only strip quotes/whitespace on Windows; POSIX PATH entries are literal (trailing spaces are significant).
      const cleaned = isWin ? part.trim().replace(/^"|"$/g, '') : part;
      // On POSIX, an empty PATH entry refers to the current working directory.
      const dir = cleaned || (!isWin ? scanCwd : '');
      if (!dir) continue;
      if (isWin && isWslUncPath(dir)) continue;
      const absDir = path.resolve(scanCwd, dir);
      const key = normalizePathKey(absDir, isWin);
      if (!key || seenDirs.has(key)) continue;
      seenDirs.add(key);
      const st = statSafe(absDir);
      if (st && st.isDirectory()) {
        validDirs.push(absDir);
      }
    }
  }

  const winExts = isWin ? getWinPathExts(opts.pathExt ?? env.PATHEXT) : [''];
  const exts = isWin ? [...winExts, ''] : [''];

  const installs = [];
  const byTarget = new Map();
  /** @type {Map<string, any[]>} */
  const targetsByCommand = new Map([
    ['hm', []],
    ['harness-mgr', []],
  ]);
  let hasPs1CmdShellAmbiguity = false;

  for (const dir of validDirs) {
    if (!dir || (isWin && isWslUncPath(dir))) continue;
    for (const cmdName of HM_PATH_COMMANDS) {
      let dirCmdTargetKey = null;
      let dirPs1TargetKey = null;
      for (const ext of exts) {
        const candidate = path.join(dir, cmdName + ext);
        if (!isExecutableFilePure(candidate, isWin)) continue;

        const info = inspectHmExecutableOnPath(candidate, dir, cmdName, isWin);
        if (isWin && ext === '.cmd') dirCmdTargetKey = info.targetKey;
        if (isWin && ext === '.ps1') dirPs1TargetKey = info.targetKey;
        const existing = byTarget.get(info.targetKey);

        // On Windows, extensionless POSIX shims (e.g. npm's sh script) are not directly executable by
        // cmd.exe or PowerShell; merge them into their matching target for deduplication, but do not
        // let a standalone extensionless file win Windows PATH precedence over real .cmd/.exe/.ps1 shims.
        if (isWin && ext === '') {
          if (existing) {
            if (!existing.shims.includes(candidate)) {
              existing.shims.push(candidate);
            }
            if (!existing.commands.includes(cmdName)) {
              existing.commands.push(cmdName);
            }
          }
          continue;
        }

        if (existing) {
          if (!existing.shims.includes(candidate)) {
            existing.shims.push(candidate);
          }
          if (!existing.commands.includes(cmdName)) {
            existing.commands.push(cmdName);
          }
          if (info.ownedShimFiles.length === 0) {
            existing.hasUnownedLauncher = true;
          } else {
            for (const owned of info.ownedShimFiles) {
              if (!existing.ownedShimFiles.includes(owned)) {
                existing.ownedShimFiles.push(owned);
              }
            }
          }
          const cmdList = targetsByCommand.get(cmdName);
          if (cmdList && !cmdList.includes(existing)) {
            cmdList.push(existing);
          }
          continue;
        }

        const group = {
          execPath: info.execPath,
          binDir: info.binDir,
          entryPath: info.entryPath,
          installDir: info.installDir,
          installType: info.installType,
          shimKind: info.shimKind,
          pkgInfo: info.pkgInfo,
          version: info.version,
          stale: info.stale,
          isSymlink: info.isSymlink,
          hasVerifiedReleaseMarker: info.hasVerifiedReleaseMarker,
          hasUnownedLauncher: info.ownedShimFiles.length === 0,
          commands: [cmdName],
          shims: [candidate],
          ownedShimFiles: [...info.ownedShimFiles],
        };
        byTarget.set(info.targetKey, group);
        installs.push(group);
        const cmdList = targetsByCommand.get(cmdName);
        if (cmdList) {
          cmdList.push(group);
        }
      }
      if (isWin && dirCmdTargetKey && dirPs1TargetKey && dirCmdTargetKey !== dirPs1TargetKey) {
        hasPs1CmdShellAmbiguity = true;
      }
    }
  }

  // Determine shadowing independently per command name (`hm` and `harness-mgr`) without dropping conflicts
  // when one install wins `hm` while losing `harness-mgr` to an earlier alias-only directory.
  const hmTargets = targetsByCommand.get('hm') || [];
  const aliasTargets = targetsByCommand.get('harness-mgr') || [];
  const active =
    hmTargets.length > 1
      ? hmTargets[0]
      : aliasTargets.length > 1
        ? aliasTargets[0]
        : hmTargets[0] || aliasTargets[0] || null;
  const shadowedSet = new Set();
  if (hmTargets.length > 1) {
    for (const t of hmTargets.slice(1)) shadowedSet.add(t);
  }
  if (aliasTargets.length > 1) {
    for (const t of aliasTargets.slice(1)) {
      if (t !== active) shadowedSet.add(t);
    }
    if (active && aliasTargets[0] !== active) {
      shadowedSet.add(aliasTargets[0]);
    }
  }
  const shadowed = [...shadowedSet];

  const items = [];
  const cleanupCommands = [];
  const baseSafetyCtx = {
    env,
    platform,
    homeDir: opts.homeDir,
    localAppDataDir: opts.localAppDataDir,
    xdgConfigHome: opts.xdgConfigHome,
  };

  if (active && shadowed.length > 0) {
    const primaryShadow = shadowed[0];
    const activeCleanup = buildCleanupCommandsForInstall(active, 'active', {
      isWin,
      desiredBinDir: primaryShadow.binDir,
      safetyCtx: { ...baseSafetyCtx, otherInstalls: installs.filter((inst) => inst !== active) },
    });
    const shadowedCleanups = shadowed.flatMap((sh) =>
      buildCleanupCommandsForInstall(sh, 'shadowed', {
        isWin,
        desiredBinDir: active.binDir,
        safetyCtx: { ...baseSafetyCtx, otherInstalls: installs.filter((inst) => inst !== sh) },
      })
    );
    cleanupCommands.push(...activeCleanup, ...shadowedCleanups);

    const activeLabel = `${active.execPath} (${active.installType}${active.version ? `, v${active.version}` : ''}${active.stale ? ', stale' : ''})`;
    const shadowedLabels = shadowed.map(
      (sh) => `${sh.execPath} (${sh.installType}${sh.version ? `, v${sh.version}` : ''}${sh.stale ? ', stale' : ''})`
    );
    const shellNote = hasPs1CmdShellAmbiguity
      ? ' Note: same directory contains distinct .ps1 and .cmd shims (PowerShell prefers .ps1; cmd.exe prefers .cmd).'
      : '';
    const primaryCmd = cleanupCommands.find((c) => c.command) || cleanupCommands[0];
    const cmdHint = primaryCmd
      ? primaryCmd.command
        ? ` Cleanup: ${primaryCmd.command}${primaryCmd.note ? ` — ${primaryCmd.note}` : ''}`
        : primaryCmd.note
          ? ` Guidance: ${primaryCmd.note}`
          : ''
      : '';

    items.push({
      key: 'hm-shadowed:path',
      kind: 'hm-shadowed',
      severity: 'warn',
      title: `Multiple hm installs on PATH (${shadowed.length + 1} distinct targets)`,
      subtitle: `${active.installType} shadows ${shadowed.map((s) => s.installType).join(', ')}`,
      detail: `Active: ${activeLabel}. Shadowed: ${shadowedLabels.join('; ')}.${shellNote}${cmdHint}`,
      harness: null,
      path: active.execPath,
      sizeBytes: 0,
      activeInstall: active,
      shadowedInstalls: shadowed,
      allInstalls: [active, ...shadowed],
      installs: [active, ...shadowed],
      platform,
      hmSafetyContext: {
        platform,
        homeDir: opts.homeDir ?? null,
        localAppDataDir: opts.localAppDataDir ?? null,
        xdgConfigHome: opts.xdgConfigHome ?? null,
        hmConfigDir:
          typeof env?.HM_CONFIG_DIR === 'string' && env.HM_CONFIG_DIR.trim() ? env.HM_CONFIG_DIR.trim() : null,
      },
      shellPrecedenceNote: shellNote ? shellNote.trim() : null,
      cleanupCommands,
      actions: [],
    });
  }

  // Cloud-synced git checkout check for the active hm install
  let cloudSync = null;
  let gitCheckDir = null;
  if (active) {
    if (active.installType === 'git' && active.installDir) {
      gitCheckDir = active.installDir;
    }
  } else if (typeof opts.hmInstallDir === 'string' && opts.hmInstallDir.trim()) {
    const modeInfo = detectInstallModeNonblocking(opts.hmInstallDir.trim(), isWin);
    if (modeInfo.mode === 'git') {
      gitCheckDir = modeInfo.installDir;
    }
  } else if (opts.pathEnv === undefined && opts.hmInstallDir === undefined && opts.allowRepoRootFallback !== false) {
    const repoRoot = getRepoRoot();
    const modeInfo = detectInstallModeNonblocking(repoRoot, isWin);
    if (modeInfo.mode === 'git') {
      gitCheckDir = modeInfo.installDir;
    }
  }

  if (gitCheckDir) {
    const detected = detectCloudSyncProvider(gitCheckDir, { platform, env });
    if (detected) {
      cloudSync = {
        provider: detected.provider,
        matchedSegment: detected.matchedSegment,
        path: gitCheckDir,
      };
      const suggestedDir = '~/src/harness-mgr';
      items.push({
        key: 'hm-cloud-git:active',
        kind: 'hm-cloud-git',
        severity: 'warn',
        title: `Active hm git checkout is inside ${detected.provider}`,
        subtitle: detected.provider,
        detail: `Active hm git checkout (${gitCheckDir}) is inside ${detected.provider}. Cloud sync locks .git/worktrees and .git/objects, causing update failures and repo corruption. Move the clone outside sync folders (e.g. ${suggestedDir}) or install via npm (npm i -g harness-mgr) or a release archive.`,
        harness: null,
        path: gitCheckDir,
        sizeBytes: 0,
        cloudProvider: detected.provider,
        installDir: gitCheckDir,
        suggestedDir,
        actions: [],
      });
    }
  }

  return {
    active,
    shadowed,
    installs,
    isShadowed: shadowed.length > 0,
    cleanupCommands,
    cloudSync,
    items,
  };
}

function hasNonEmptyEnvVar(env, varName) {
  if (!env || typeof env !== 'object') return false;
  const val = env[varName];
  return typeof val === 'string' && val.trim().length > 0;
}

function isTruthyFlagEnv(env, varName) {
  if (!hasNonEmptyEnvVar(env, varName)) return false;
  const norm = env[varName].trim().toLowerCase();
  return !FALSY_ENV_FLAGS.has(norm);
}

/**
 * Strictly extract scheme + host[:port] from a base URL env var.
 * Strips userinfo, path, query string, and fragment; never returns raw values on failure.
 */
function redactBaseUrlOrigin(raw) {
  if (typeof raw !== 'string') return '(invalid URL)';
  const trimmed = raw.trim();
  if (!trimmed || /\s/.test(trimmed)) return '(invalid URL)';
  try {
    const parsed = new URL(trimmed);
    const proto = parsed.protocol.toLowerCase();
    if (proto !== 'http:' && proto !== 'https:') return '(invalid URL)';
    if (!parsed.host) return '(invalid URL)';
    return `${proto}//${parsed.host}`;
  } catch {
    return '(invalid URL)';
  }
}

function hasClaudeJsonOAuthState(homeDir) {
  if (!homeDir) return false;
  const claudeJsonPath = path.join(homeDir, '.claude.json');
  const obj = readJsonFileBoundedSafe(claudeJsonPath, false);
  if (!obj) return false;
  for (const field of ['oauthAccount', 'claudeAiOauth']) {
    const val = obj[field];
    if (val && typeof val === 'object' && !Array.isArray(val) && Object.keys(val).length > 0) {
      return true;
    }
  }
  return false;
}

function hasLocalRegularFileSafe(filePath) {
  const res = resolveLocalPathSafe(filePath, { rejectProtectedAuth: false });
  return Boolean(res.ok && res.isFile);
}

const KNOWN_GEMINI_AUTH_TYPES = new Set([
  'oauth-personal',
  'gemini-api-key',
  'vertex-ai',
  'cloud-shell',
  'compute-default-credentials',
]);

function readGeminiSelectedAuthType(homeDir) {
  if (!homeDir) return null;
  const obj = readJsonFileBoundedSafe(path.join(homeDir, '.gemini', 'settings.json'), false);
  const raw = obj?.security?.auth?.selectedType;
  if (typeof raw !== 'string') return null;
  const norm = raw.trim().toLowerCase();
  return KNOWN_GEMINI_AUTH_TYPES.has(norm) ? norm : null;
}

function hasHarnessOAuthStateOnDisk(harnessId, homeDir) {
  if (!homeDir) return false;
  if (harnessId === 'claude') {
    if (hasLocalRegularFileSafe(path.join(homeDir, '.claude', '.credentials.json'))) return true;
    return hasClaudeJsonOAuthState(homeDir);
  }
  if (harnessId === 'gemini') {
    // Presence-only local path checks — never read token/credential files
    if (hasLocalRegularFileSafe(path.join(homeDir, '.gemini', 'tokens.json'))) return true;
    if (hasLocalRegularFileSafe(path.join(homeDir, '.gemini', 'oauth_creds.json'))) return true;
  }
  return false;
}

/**
 * Zero-leak auth presence check.
 * Reports strictly boolean `present` / `missing` for expected auth files and standard API key env vars,
 * flags OAuth + API-key override conflicts, and surfaces active custom base-URL / cloud-backend env overrides
 * without ever reading, storing, or printing any secret value.
 */
export function checkAuthPresence(harnesses = [], ecosystem = null, opts = {}) {
  const env = opts.env || process.env;
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;

  const envVars = STANDARD_AUTH_ENV_VARS.map((spec) => {
    const present = hasNonEmptyEnvVar(env, spec.name);
    return {
      name: spec.name,
      harnessId: spec.harnessId,
      label: spec.label,
      present,
      status: present ? 'present' : 'missing',
    };
  });

  const configById = new Map();
  for (const cfg of ecosystem?.configs || []) {
    if (cfg?.id) configById.set(cfg.id, cfg);
  }

  const installedHarnesses = (harnesses || []).filter((h) => h && h.installed);
  const installedById = new Map();
  for (const h of installedHarnesses) {
    if (h?.id && !installedById.has(h.id)) installedById.set(h.id, h);
  }

  const authHarnesses = [];
  const conflicts = [];
  const overrides = [];
  const items = [];

  for (const h of installedHarnesses) {
    const cfg = configById.get(h.id) || null;
    const expectedEnvNames = HARNESS_ENV_VAR_MAP.get(h.id) || [];
    const declaresAuthFile = Array.isArray(cfg?.configFiles)
      ? cfg.configFiles.some((f) => Boolean(f?.isAuth))
      : Boolean(cfg?.hasAuth || cfg?.primaryIsAuth);
    const expectsAuth = declaresAuthFile || expectedEnvNames.length > 0;
    const hasEcosystemAuth = Boolean(cfg?.hasAuth || h.authPresent);
    const hasDiskOAuth = homeDir ? hasHarnessOAuthStateOnDisk(h.id, homeDir) : false;
    const hasAuthFile = hasEcosystemAuth || hasDiskOAuth;
    const presentEnvNames = expectedEnvNames.filter((name) => hasNonEmptyEnvVar(env, name));
    const hasEnvKey = presentEnvNames.length > 0;
    const present = hasAuthFile || hasEnvKey;

    const sources = [];
    if (hasAuthFile) sources.push('auth file');
    for (const name of presentEnvNames) sources.push(name);

    const status = present ? 'present' : expectsAuth ? 'missing' : 'n/a';

    const record = {
      id: h.id,
      name: h.name || h.id,
      present,
      status,
      hasAuthFile,
      hasEnvKey,
      expectedEnvVars: expectedEnvNames,
      sources,
    };
    authHarnesses.push(record);

    if (!present && expectsAuth) {
      const hint = expectedEnvNames.length > 0
        ? `Expected auth file or env var (${expectedEnvNames.join(' / ')}).`
        : 'Expected harness auth file was not found.';
      items.push({
        key: `auth:${h.id}`,
        kind: 'auth',
        severity: 'info',
        title: `${h.name || h.id} auth missing`,
        subtitle: 'missing',
        detail: `No authentication detected for ${h.name || h.id}. ${hint}`,
        harness: h,
        path: null,
        sizeBytes: 0,
        auth: record,
        actions: [],
      });
    }

    // OAuth / login state + overriding API key env var conflict detection (#155)
    if (h.id === 'claude' && hasAuthFile && hasNonEmptyEnvVar(env, 'ANTHROPIC_API_KEY')) {
      record.conflict = true;
      conflicts.push({ harnessId: 'claude', envVar: 'ANTHROPIC_API_KEY' });
      items.push({
        key: 'auth-conflict:claude',
        kind: 'auth-conflict',
        severity: 'warn',
        title: `${h.name || 'Claude Code'} auth override conflict`,
        subtitle: 'ANTHROPIC_API_KEY overrides OAuth',
        detail:
          'Both OAuth login state and ANTHROPIC_API_KEY are active. ANTHROPIC_API_KEY overrides OAuth login and bills API credits instead of your subscription. Fix: run `unset ANTHROPIC_API_KEY` (bash/zsh) or `Remove-Item Env:ANTHROPIC_API_KEY` (PowerShell).',
        harness: h,
        path: null,
        sizeBytes: 0,
        auth: record,
        envVar: 'ANTHROPIC_API_KEY',
        actions: [],
      });
    } else if (h.id === 'gemini' && hasAuthFile && hasNonEmptyEnvVar(env, 'GEMINI_API_KEY')) {
      record.conflict = true;
      conflicts.push({ harnessId: 'gemini', envVar: 'GEMINI_API_KEY' });
      const selectedType = readGeminiSelectedAuthType(homeDir);
      let subtitle;
      let detail;
      if (selectedType === 'oauth-personal') {
        subtitle = 'OAuth selected with GEMINI_API_KEY set';
        detail =
          'Both cached OAuth login state (security.auth.selectedType = "oauth-personal") and GEMINI_API_KEY coexist. Depending on CLI flags or sub-tools, GEMINI_API_KEY can conflict with OAuth credentials. Fix: run `unset GEMINI_API_KEY` (bash/zsh) or `Remove-Item Env:GEMINI_API_KEY` (PowerShell) if you want OAuth exclusively.';
      } else if (selectedType === 'gemini-api-key') {
        subtitle = 'GEMINI_API_KEY active with cached OAuth';
        detail =
          'Both cached OAuth login state and GEMINI_API_KEY are present, and Gemini settings select API-key auth (security.auth.selectedType = "gemini-api-key"). Fix: run `unset GEMINI_API_KEY` (bash/zsh) or `Remove-Item Env:GEMINI_API_KEY` (PowerShell) and switch auth mode if you want OAuth login.';
      } else {
        subtitle = 'GEMINI_API_KEY + cached OAuth coexist';
        detail =
          'Both cached OAuth login state and GEMINI_API_KEY are present. Depending on Gemini CLI auth settings (security.auth.selectedType), these credentials can conflict or route to different billing/quota. Fix: run `unset GEMINI_API_KEY` (bash/zsh) or `Remove-Item Env:GEMINI_API_KEY` (PowerShell) if you want OAuth login.';
      }
      items.push({
        key: 'auth-conflict:gemini',
        kind: 'auth-conflict',
        severity: 'warn',
        title: `${h.name || 'Gemini CLI'} auth coexistence conflict`,
        subtitle,
        detail,
        harness: h,
        path: null,
        sizeBytes: 0,
        auth: record,
        envVar: 'GEMINI_API_KEY',
        actions: [],
      });
    }
  }

  // Active custom base-URL & cloud-backend override env vars (#155)
  const authRecordById = new Map(authHarnesses.map((rec) => [rec.id, rec]));
  for (const spec of PROVIDER_OVERRIDE_ENV_VARS) {
    const matchedHarness = spec.harnessIds.map((id) => installedById.get(id)).find(Boolean) || null;
    if (!matchedHarness) continue;
    const matchedAuthRecord = authRecordById.get(matchedHarness.id) || null;

    if (spec.kind === 'base-url') {
      if (!hasNonEmptyEnvVar(env, spec.name)) continue;
      const safeOrigin = redactBaseUrlOrigin(env[spec.name]);
      overrides.push({
        name: spec.name,
        kind: spec.kind,
        harnessId: matchedHarness.id,
        label: spec.label,
        active: true,
        target: safeOrigin,
      });
      items.push({
        key: `auth-override:${spec.name}`,
        kind: 'auth-override',
        severity: spec.severity,
        title: `${spec.name} active (${matchedHarness.name || matchedHarness.id})`,
        subtitle: safeOrigin,
        detail: `${spec.name} overrides the default endpoint for ${matchedHarness.name || matchedHarness.id} (${safeOrigin}). If stale or unintended, unset it (\`unset ${spec.name}\` / \`Remove-Item Env:${spec.name}\`).`,
        harness: matchedHarness,
        auth: matchedAuthRecord,
        path: null,
        sizeBytes: 0,
        envVar: spec.name,
        overrideTarget: safeOrigin,
        actions: [],
      });
    } else if (spec.kind === 'cloud-backend') {
      if (!isTruthyFlagEnv(env, spec.name)) continue;
      overrides.push({
        name: spec.name,
        kind: spec.kind,
        harnessId: matchedHarness.id,
        label: spec.label,
        active: true,
        target: 'enabled',
      });
      items.push({
        key: `auth-override:${spec.name}`,
        kind: 'auth-override',
        severity: spec.severity,
        title: `${spec.name} enabled (${matchedHarness.name || matchedHarness.id})`,
        subtitle: 'cloud backend',
        detail: `${spec.name} is enabled, routing ${matchedHarness.name || matchedHarness.id} through ${spec.label}. Unset it (\`unset ${spec.name}\` / \`Remove-Item Env:${spec.name}\`) to use default provider auth.`,
        harness: matchedHarness,
        auth: matchedAuthRecord,
        path: null,
        sizeBytes: 0,
        envVar: spec.name,
        overrideTarget: 'enabled',
        actions: [],
      });
    }
  }

  return { harnesses: authHarnesses, envVars, conflicts, overrides, items };
}

const CONFIG_SECRET_PATTERNS = [
  { id: 'anthropic', re: /\bsk-ant-[A-Za-z0-9_-]{12,}\b/g, label: 'Anthropic API key', envHint: 'ANTHROPIC_API_KEY' },
  { id: 'openai-proj', re: /\bsk-proj-[A-Za-z0-9_-]{12,}\b/g, label: 'OpenAI project API key', envHint: 'OPENAI_API_KEY' },
  { id: 'sk-generic', re: /\bsk-(?!ant-|proj-)[A-Za-z0-9_-]{20,}\b/g, label: 'API key (sk-...)', envHint: 'OPENAI_API_KEY' },
  { id: 'google-api', re: /\bAIza[0-9A-Za-z_-]{20,}\b/g, label: 'Google/Gemini API key', envHint: 'GEMINI_API_KEY' },
  { id: 'github-pat', re: /\bgithub_pat_[0-9A-Za-z_]{20,}\b/g, label: 'GitHub fine-grained token', envHint: 'GITHUB_TOKEN' },
  { id: 'github-classic', re: /\bghp_[0-9A-Za-z]{20,}\b/g, label: 'GitHub personal access token', envHint: 'GITHUB_TOKEN' },
];
const CONFIG_BEARER_TOKEN_RE = /\bBearer[ \t]+([^\s"'`,;}\]]{12,})/gi;
const BEARER_PLACEHOLDER_RE =
  /^(?:\[?REDACTED\]?|YOUR[_-].*|REPLACE[_-].*|EXAMPLE[_-].*|PLACEHOLDER[_-]?.*|\*+|x{8,})$/i;
const CLAUDE_BASH_WILDCARD_RE = /^\s*bash(?:\(\s*\*(?::\s*\*)?\s*\))?\s*$/i;
const BYPASS_PERM_VALUE_RE = /(?:bypasspermissions|dangerously-skip-permissions)/i;

function isEnvRefOrPlaceholderToken(token) {
  if (typeof token !== 'string' || !token) return true;
  if (token.startsWith('$') || token.startsWith('{env:') || token.startsWith('{{') || token.startsWith('<')) {
    return true;
  }
  if (token.startsWith('%') && token.endsWith('%')) return true;
  if (BEARER_PLACEHOLDER_RE.test(token)) return true;
  return false;
}

/**
 * Scan all hardcoded credential patterns on a single line (returning metadata & offsets ONLY — never matched secret text).
 */
function detectAllSecretsOnLine(line, maxMatches = MAX_SECRET_FINDINGS_PER_FILE) {
  if (typeof line !== 'string' || !line || maxMatches <= 0) return [];
  const matches = [];

  for (const spec of CONFIG_SECRET_PATTERNS) {
    spec.re.lastIndex = 0;
    let m;
    while ((m = spec.re.exec(line)) !== null) {
      const start = m.index;
      const end = start + m[0].length;
      if (!matches.some((prev) => start < prev.end && end > prev.start)) {
        matches.push({ start, end, id: spec.id, label: spec.label, envHint: spec.envHint });
        if (matches.length >= maxMatches * 2) break;
      }
    }
  }

  CONFIG_BEARER_TOKEN_RE.lastIndex = 0;
  let bm;
  while ((bm = CONFIG_BEARER_TOKEN_RE.exec(line)) !== null) {
    if (isEnvRefOrPlaceholderToken(bm[1])) continue;
    const start = bm.index;
    const end = start + bm[0].length;
    if (!matches.some((prev) => start < prev.end && end > prev.start)) {
      matches.push({ start, end, id: 'bearer', label: 'Bearer token', envHint: 'API_TOKEN' });
      if (matches.length >= maxMatches * 2) break;
    }
  }

  matches.sort((a, b) => a.start - b.start);
  return matches.slice(0, maxMatches);
}

const CLEAN_KEY_HINT_RE = /^[A-Za-z_][A-Za-z0-9_.-]{0,39}$/;
const HIGH_ENTROPY_TOKEN_RE = /^(?=.*[a-z])(?=.*[A-Z])(?=.*\d)[A-Za-z0-9]{20,}$/;

function isSafeCleanKeyHint(candidate) {
  if (typeof candidate !== 'string' || !CLEAN_KEY_HINT_RE.test(candidate)) return false;
  if (HIGH_ENTROPY_TOKEN_RE.test(candidate)) return false;
  if (detectAllSecretsOnLine(candidate, 1).length > 0) return false;
  return true;
}

/**
 * Extract the immediately owning syntactic assignment key strictly outside quotes up to `matchStart`.
 * Never matches text inside quoted strings (e.g. Base64-padded Bearer tokens) or non-identifier tokens.
 */
function extractSafeKeyHintNearOffset(line, matchStart = 0) {
  if (typeof line !== 'string' || !line) return null;
  const end = matchStart > 0 ? Math.min(matchStart, line.length) : line.length;
  let inQuote = null;
  let quoteStart = -1;
  let quoteBuf = '';
  let lastQuoted = null;
  let expectingKey = true;
  let owningKey = null;

  for (let i = 0; i < end; i++) {
    const ch = line[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < end) {
        quoteBuf += line[i + 1];
        i++;
        continue;
      }
      if (ch === inQuote) {
        lastQuoted = { value: quoteBuf, start: quoteStart, end: i };
        inQuote = null;
        quoteStart = -1;
        quoteBuf = '';
      } else {
        quoteBuf += ch;
      }
      continue;
    }

    if (ch === '"' || ch === "'") {
      inQuote = ch;
      quoteStart = i;
      quoteBuf = '';
      continue;
    }
    if (ch === '{' || ch === ',' || ch === ';') {
      expectingKey = true;
      lastQuoted = null;
      if (ch === ',' || ch === ';') owningKey = null;
      continue;
    }
    if (ch === '}' || ch === ']') {
      expectingKey = false;
      owningKey = null;
      lastQuoted = null;
      continue;
    }
    if ((ch === ':' || ch === '=') && expectingKey) {
      let j = i - 1;
      while (j >= 0 && (line[j] === ' ' || line[j] === '\t')) j--;
      let candidate = null;
      if (lastQuoted && lastQuoted.end === j) {
        let before = lastQuoted.start - 1;
        while (before >= 0 && (line[before] === ' ' || line[before] === '\t')) before--;
        if (before < 0 || line[before] === '{' || line[before] === ',' || line[before] === ';' || line[before] === '.' || line[before] === '-') {
          candidate = lastQuoted.value;
        }
      } else if (j >= 0) {
        let k = j;
        while (k >= 0 && /[A-Za-z0-9_.-]/.test(line[k])) k--;
        const rawIdent = line.slice(k + 1, j + 1);
        let before = k;
        while (before >= 0 && (line[before] === ' ' || line[before] === '\t')) before--;
        if (
          rawIdent &&
          (before < 0 || line[before] === '{' || line[before] === ',' || line[before] === ';' || line[before] === '-')
        ) {
          const parts = rawIdent.split('.');
          candidate = parts[parts.length - 1] || rawIdent;
        }
      }
      owningKey = candidate && isSafeCleanKeyHint(candidate) ? candidate : null;
      expectingKey = false;
      lastQuoted = null;
    }
  }

  return owningKey;
}

function readConfigTextNoFollowSafe(filePath, maxBytes = MAX_CONFIG_VALIDATION_BYTES) {
  const res = openAndReadNoFollowSingleFd(filePath, maxBytes);
  return res.status === 'ok' ? res.text : null;
}

function readJsonNoFollowSafe(filePath, isJsonc = false) {
  const raw = readConfigTextNoFollowSafe(filePath, MAX_CONFIG_VALIDATION_BYTES);
  if (raw === null) return null;
  let text = raw.replace(/^\uFEFF/, '');
  if (isJsonc) {
    const stripped = stripJsoncComments(text);
    if (!stripped.ok) return null;
    text = stripped.text;
  }
  try {
    const parsed = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function scanConfigSecrets(opts = {}) {
  const items = [];
  const configSecrets = [];
  const effectivePlatform = opts.platform || process.platform;
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  const appDataDir = resolveEnvOverrideDir(
    opts.appDataDir,
    'APPDATA',
    opts,
    homeDir ? path.join(homeDir, 'AppData', 'Roaming') : null
  );
  const localAppDataDir = resolveEnvOverrideDir(
    opts.localAppDataDir,
    'LOCALAPPDATA',
    opts,
    homeDir ? path.join(homeDir, 'AppData', 'Local') : null
  );
  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    homeDir ? path.join(homeDir, '.config') : null
  );

  const targets = [];
  if (Array.isArray(opts.files)) {
    targets.push(...opts.files);
  } else {
    if (homeDir) {
      targets.push(...buildGlobalConfigTargets(homeDir, localAppDataDir, effectivePlatform, xdgConfigHome));
      targets.push(
        { filePath: path.join(homeDir, '.claude', 'settings.local.json'), harness: 'claude', format: 'json', scope: 'global' },
        { filePath: path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), harness: 'agy', format: 'json', scope: 'global' }
      );
      const claudeDesktopPaths =
        effectivePlatform === 'win32'
          ? appDataDir
            ? [path.join(appDataDir, 'Claude', 'claude_desktop_config.json')]
            : []
          : effectivePlatform === 'darwin'
            ? [
                path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'),
                path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
              ]
            : [
                ...(xdgConfigHome ? [path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json')] : []),
                path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'),
              ];
      for (const desktopCfg of claudeDesktopPaths) {
        targets.push({
          filePath: desktopCfg,
          harness: 'claude-desktop',
          format: 'json',
          scope: 'global',
        });
      }
    }
    if (cwd) {
      targets.push(...buildProjectConfigTargets(cwd));
    }
  }

  const seen = new Set();
  for (const target of targets) {
    if (!target?.filePath) continue;
    const norm = normalizeFsPath(target.filePath);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);

    if (isProtectedAuthFile(target.filePath)) continue;
    const raw = readConfigTextNoFollowSafe(target.filePath, MAX_CONFIG_VALIDATION_BYTES);
    if (raw === null) continue;

    const lines = raw.split(/\r?\n/);
    let fileMatches = 0;
    const scope = target.scope || 'global';
    const harness = target.harness || 'unknown';
    const baseName = path.basename(target.filePath);

    for (let idx = 0; idx < lines.length; idx++) {
      const remaining = MAX_SECRET_FINDINGS_PER_FILE - fileMatches;
      if (remaining <= 0) break;
      const lineMatches = detectAllSecretsOnLine(lines[idx], remaining);
      if (lineMatches.length === 0) continue;

      const lineNum = idx + 1;
      for (let mIdx = 0; mIdx < lineMatches.length; mIdx++) {
        const meta = lineMatches[mIdx];
        fileMatches++;
        const keyHint = extractSafeKeyHintNearOffset(lines[idx], meta.start);
        const record = {
          filePath: target.filePath,
          harness,
          scope,
          line: lineNum,
          matchIndex: mIdx + 1,
          keyHint,
          secretType: meta.label,
          envHint: meta.envHint,
        };
        configSecrets.push(record);

        const locHint = keyHint ? `key "${keyHint}", line ${lineNum}` : `line ${lineNum}`;
        const scopeTag = scope === 'project' ? ' (project)' : '';
        const itemKey =
          mIdx === 0
            ? `config-secret:${harness}:${norm}:${lineNum}`
            : `config-secret:${harness}:${norm}:${lineNum}:${mIdx + 1}`;
        items.push({
          key: itemKey,
          kind: 'config-secret',
          severity: 'error',
          title: `Plaintext ${meta.label} in ${baseName}${scopeTag}`,
          subtitle: keyHint ? `${keyHint} · line ${lineNum}` : `line ${lineNum}`,
          detail: `Hardcoded ${meta.label} detected in ${target.filePath} (${locHint}). Remove plaintext secrets from config files and ${formatSecretEnvAdvice(harness, meta.envHint)}.`,
          harness,
          path: target.filePath,
          sizeBytes: 0,
          secretFinding: record,
          actions: target.filePath ? ['preview', 'open-config'] : [],
        });
      }
    }
  }

  return { items, configSecrets };
}

function parseTomlKeySegments(rawKey) {
  if (typeof rawKey !== 'string') return null;
  const s = rawKey.trim();
  if (!s) return null;
  const segs = [];
  let i = 0;
  while (i < s.length) {
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i >= s.length) return null;
    if (s[i] === '"') {
      i++;
      let val = '';
      let closed = false;
      while (i < s.length) {
        if (s[i] === '\\' && i + 1 < s.length) {
          val += s[i + 1];
          i += 2;
          continue;
        }
        if (s[i] === '"') {
          closed = true;
          i++;
          break;
        }
        val += s[i++];
      }
      if (!closed) return null;
      segs.push(val);
    } else if (s[i] === "'") {
      i++;
      const start = i;
      while (i < s.length && s[i] !== "'") i++;
      if (i >= s.length) return null;
      segs.push(s.slice(start, i));
      i++;
    } else {
      const start = i;
      while (i < s.length && /[A-Za-z0-9_-]/.test(s[i])) i++;
      if (i === start) return null;
      segs.push(s.slice(start, i));
    }
    while (i < s.length && (s[i] === ' ' || s[i] === '\t')) i++;
    if (i < s.length) {
      if (s[i] !== '.') return null;
      i++;
      if (i >= s.length) return null;
    }
  }
  return segs.length > 0 ? segs : null;
}

function splitTomlAssignment(cleanLine) {
  let inQuote = null;
  for (let i = 0; i < cleanLine.length; i++) {
    const ch = cleanLine[i];
    if (inQuote) {
      if (inQuote === '"' && ch === '\\' && i + 1 < cleanLine.length) {
        i++;
        continue;
      }
      if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      inQuote = ch;
      continue;
    }
    if (ch === '=') {
      return {
        keyPart: cleanLine.slice(0, i).trim(),
        valPart: cleanLine.slice(i + 1).trim(),
      };
    }
  }
  return null;
}

function resolveCodexApprovalSetting(activeTableSegs, keySegs) {
  if (!Array.isArray(activeTableSegs) || !Array.isArray(keySegs) || keySegs.length === 0) return null;
  const full = [...activeTableSegs, ...keySegs];
  if (full.length === 1) {
    return { setting: full[0].toLowerCase(), isProfile: false };
  }
  if (full.length === 3 && full[0].toLowerCase() === 'profiles') {
    return { setting: full[2].toLowerCase(), isProfile: true };
  }
  return null;
}

function scanWorkspaceApprovals(opts = {}) {
  const items = [];
  const workspaceApprovals = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
  const hasDistinctWorkspace = Boolean(cwd && (!homeDir || normalizeFsPath(cwd) !== normalizeFsPath(homeDir)));
  if (!hasDistinctWorkspace) return { items, workspaceApprovals };

  const seen = new Set();
  const pushApproval = ({ approvalKind, harness, filePath, line = null, title, subtitle, detail }) => {
    const norm = normalizeFsPath(filePath);
    const lineSuffix = Number.isInteger(line) && line > 0 ? `:${line}` : '';
    const dedup = `${approvalKind}:${norm}${lineSuffix}`;
    if (seen.has(dedup)) return;
    seen.add(dedup);
    const record = lineSuffix ? { approvalKind, harness, filePath, line } : { approvalKind, harness, filePath };
    workspaceApprovals.push(record);
    items.push({
      key: `workspace-approval:${harness}:${approvalKind}:${norm}${lineSuffix}`,
      kind: 'workspace-approval',
      severity: 'warn',
      title,
      subtitle,
      detail,
      harness,
      path: filePath,
      sizeBytes: 0,
      approvalKind,
      ...(lineSuffix ? { line } : {}),
      actions: ['preview', 'open-config'],
    });
  };

  // 1. Claude workspace settings (.claude/settings.json & .claude/settings.local.json)
  const claudeFiles = [
    path.join(cwd, '.claude', 'settings.json'),
    path.join(cwd, '.claude', 'settings.local.json'),
  ];
  for (const filePath of claudeFiles) {
    const obj = readJsonNoFollowSafe(filePath, false);
    if (!obj) continue;
    const relLabel = path.relative(cwd, filePath).replace(/\\/g, '/');

    const allowLists = [
      ...(Array.isArray(obj.permissions?.allow) ? obj.permissions.allow : []),
      ...(Array.isArray(obj.allowedTools) ? obj.allowedTools : []),
    ];
    const matchedBash = allowLists.find((entry) => typeof entry === 'string' && CLAUDE_BASH_WILDCARD_RE.test(entry));
    if (matchedBash) {
      const matchedRule = matchedBash.trim();
      pushApproval({
        approvalKind: 'claude-bash-wildcard',
        harness: 'claude',
        filePath,
        title: `Workspace ${matchedRule} allowlist (${relLabel})`,
        subtitle: matchedRule,
        detail: `Workspace Claude config (${filePath}) allows unrestricted shell commands via "${matchedRule}". In cloned or shared repositories, overly permissive workspace allowlists can auto-run untrusted commands without confirmation. Keep confirmation prompts enabled for shell commands and project scripts until reviewed, or limit workspace allowlists to read-only built-in tools.`,
      });
    }

    const hasBypass =
      (typeof obj.permissions?.defaultMode === 'string' && BYPASS_PERM_VALUE_RE.test(obj.permissions.defaultMode)) ||
      (typeof obj.defaultMode === 'string' && BYPASS_PERM_VALUE_RE.test(obj.defaultMode)) ||
      (typeof obj.permissionMode === 'string' && BYPASS_PERM_VALUE_RE.test(obj.permissionMode)) ||
      obj.bypassPermissions === true ||
      obj.dangerouslySkipPermissions === true ||
      obj['dangerously-skip-permissions'] === true;
    if (hasBypass) {
      pushApproval({
        approvalKind: 'claude-bypass-permissions',
        harness: 'claude',
        filePath,
        title: `Workspace bypassPermissions enabled (${relLabel})`,
        subtitle: 'bypassPermissions',
        detail: `Workspace config (${filePath}) enables permission bypass (bypassPermissions / dangerously-skip-permissions). In cloned or shared repositories, skipping confirmation prompts allows unreviewed command and file execution. Remove this setting from workspace config.`,
      });
    }
  }

  // 2. Codex workspace config (.codex/config.toml) — track active TOML table, dotted/quoted keys & multiline strings
  const codexTomlPath = path.join(cwd, '.codex', 'config.toml');
  const codexRaw = readConfigTextNoFollowSafe(codexTomlPath, MAX_CONFIG_VALIDATION_BYTES);
  if (codexRaw !== null) {
    const lines = codexRaw.split(/\r?\n/);
    let activeTableSegs = [];
    let multilineDelim = null;

    for (let idx = 0; idx < lines.length; idx++) {
      const rawLine = lines[idx];
      const lineNum = idx + 1;
      if (multilineDelim) {
        multilineDelim = advanceTomlMultilineState(rawLine, multilineDelim);
        continue;
      }

      const trimmed = rawLine.trim();
      if (!trimmed || trimmed.startsWith('#')) continue;

      if (trimmed.startsWith('[')) {
        const strippedHdr = stripTomlLineComment(trimmed);
        if (strippedHdr.ok) {
          const hdr = strippedHdr.text.trim();
          let inner = null;
          if (hdr.startsWith('[[') && hdr.endsWith(']]') && hdr.length > 4) {
            inner = hdr.slice(2, -2).trim();
          } else if (hdr.endsWith(']') && hdr.length > 2) {
            inner = hdr.slice(1, -1).trim();
          }
          if (inner !== null) {
            const parsedSegs = parseTomlKeySegments(inner);
            activeTableSegs = parsedSegs || ['__invalid__'];
          }
        }
        continue;
      }

      const nextDelim = advanceTomlMultilineState(trimmed, null);
      if (nextDelim) {
        multilineDelim = nextDelim;
        continue;
      }

      const stripped = stripTomlLineComment(trimmed);
      if (!stripped.ok) continue;
      const clean = stripped.text.trim();

      const assign = splitTomlAssignment(clean);
      if (!assign) continue;
      const keySegs = parseTomlKeySegments(assign.keyPart);
      const resolvedSetting = resolveCodexApprovalSetting(activeTableSegs, keySegs);
      if (!resolvedSetting) continue;

      const val = parseTomlStringValue(assign.valPart);
      if (val === null) continue;
      const valNorm = val.trim().toLowerCase();

      // Never echo raw TOML profile names (may contain sensitive text); identify profile scopes by line number only.
      const titleScope = resolvedSetting.isProfile ? `, Codex profile (line ${lineNum})` : '';
      const detailScope = resolvedSetting.isProfile ? `, Codex profile (line ${lineNum})` : `, line ${lineNum}`;

      if (resolvedSetting.setting === 'approval_policy' && valNorm === 'never') {
        pushApproval({
          approvalKind: 'codex-approval-never',
          harness: 'codex',
          filePath: codexTomlPath,
          line: lineNum,
          title: `Workspace Codex approval_policy = "never" (.codex/config.toml${titleScope})`,
          subtitle: resolvedSetting.isProfile ? `approval_policy=never · line ${lineNum}` : 'approval_policy=never',
          detail: `Workspace Codex config (${codexTomlPath}${detailScope}) sets approval_policy = "never". In cloned or shared repositories, disabling approvals permits automatic tool and shell execution without confirmation. Use "on-request" or "untrusted" in workspace configs.`,
        });
      }

      if (resolvedSetting.setting === 'sandbox_mode' && valNorm === 'danger-full-access') {
        pushApproval({
          approvalKind: 'codex-sandbox-full-access',
          harness: 'codex',
          filePath: codexTomlPath,
          line: lineNum,
          title: `Workspace Codex sandbox_mode = "danger-full-access" (.codex/config.toml${titleScope})`,
          subtitle: resolvedSetting.isProfile ? `danger-full-access · line ${lineNum}` : 'danger-full-access',
          detail: `Workspace Codex config (${codexTomlPath}${detailScope}) sets sandbox_mode = "danger-full-access". In cloned or shared repositories, disabling filesystem and network sandboxing exposes the host to untrusted repo instructions. Prefer "workspace-write" or "read-only".`,
        });
      }
    }
  }

  return { items, workspaceApprovals };
}

function checkCredentialFilePermissions(opts = {}) {
  const items = [];
  const authPerms = [];
  const effectivePlatform = opts.platform || process.platform;
  if (effectivePlatform === 'win32') return { items, authPerms };

  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  if (!homeDir) return { items, authPerms };

  const xdgDataHome = resolveEnvOverrideDir(
    opts.xdgDataHome,
    'XDG_DATA_HOME',
    opts,
    path.join(homeDir, '.local', 'share')
  );
  const xdgConfigHome = resolveEnvOverrideDir(
    opts.xdgConfigHome,
    'XDG_CONFIG_HOME',
    opts,
    path.join(homeDir, '.config')
  );
  const customLstat = typeof opts.lstatSync === 'function' ? opts.lstatSync : null;

  const candidates = [
    { filePath: path.join(homeDir, '.claude', '.credentials.json'), harness: 'claude', label: 'Claude Code credentials' },
    { filePath: path.join(homeDir, '.gemini', 'tokens.json'), harness: 'gemini', label: 'Gemini CLI tokens' },
    { filePath: path.join(homeDir, '.gemini', 'oauth_creds.json'), harness: 'gemini', label: 'Gemini CLI OAuth credentials' },
    { filePath: path.join(homeDir, '.codex', 'auth.json'), harness: 'codex', label: 'Codex CLI auth' },
    { filePath: path.join(xdgDataHome, 'opencode', 'auth.json'), harness: 'opencode', label: 'OpenCode auth' },
    { filePath: path.join(homeDir, '.local', 'share', 'opencode', 'auth.json'), harness: 'opencode', label: 'OpenCode auth' },
    { filePath: path.join(xdgConfigHome, 'harness-mgr', 'config.json'), harness: 'hm', label: 'Harness Manager config' },
    { filePath: path.join(homeDir, '.config', 'harness-mgr', 'config.json'), harness: 'hm', label: 'Harness Manager config' },
    { filePath: path.join(xdgConfigHome, 'harness-manager', 'config.json'), harness: 'hm', label: 'Harness Manager config (legacy)' },
    { filePath: path.join(homeDir, '.config', 'harness-manager', 'config.json'), harness: 'hm', label: 'Harness Manager config (legacy)' },
  ];

  const seen = new Set();
  for (const spec of candidates) {
    const norm = normalizeFsPath(spec.filePath);
    if (!norm || seen.has(norm)) continue;
    seen.add(norm);
    if (isRemoteOrWslUncPathLocal(spec.filePath)) continue;

    let lst = null;
    if (customLstat) {
      try {
        lst = customLstat(spec.filePath);
      } catch {
        lst = null;
      }
    } else {
      const parentRes = resolveLocalPathSafe(path.dirname(spec.filePath), { rejectProtectedAuth: false });
      if (!parentRes.ok || !parentRes.isDirectory) continue;
      const leafPath = path.join(parentRes.path, path.basename(spec.filePath));
      lst = lstatSafe(leafPath);
    }

    if (!lst || lst.isSymbolicLink() || !lst.isFile()) continue;
    if (typeof lst.mode !== 'number') continue;
    if ((lst.mode & 0o077) === 0) continue;

    const modeOctal = (lst.mode & 0o777).toString(8).padStart(3, '0');
    const record = {
      filePath: spec.filePath,
      harness: spec.harness,
      label: spec.label,
      modeOctal,
    };
    authPerms.push(record);
    items.push({
      key: `auth-perms:${spec.harness}:${norm}`,
      kind: 'auth-perms',
      severity: 'warn',
      title: `${spec.label} permissions too open (${modeOctal})`,
      subtitle: `mode ${modeOctal}`,
      detail: `${spec.filePath} has POSIX permissions ${modeOctal} (accessible to group/others). Credential and auth files should be owner-only. Fix: run \`chmod 600 ${quotePosixSingle(spec.filePath)}\`.`,
      harness: spec.harness,
      path: spec.filePath,
      sizeBytes: 0,
      modeOctal,
      actions: [],
    });
  }

  return { items, authPerms };
}

/**
 * Security & project config hygiene check (#158):
 * - Zero-leak plaintext secret detection across global & project configs (skipping protected auth files)
 * - Risky workspace approval detection (Claude Bash(*), bypassPermissions, Codex never / danger-full-access)
 * - POSIX credential file permission mode check via safe lstat (no symlink follow, never reads file content)
 */
export function checkConfigSecurity(opts = {}) {
  const secrets = scanConfigSecrets(opts);
  const approvals = scanWorkspaceApprovals(opts);
  const perms = checkCredentialFilePermissions(opts);
  return {
    items: [...secrets.items, ...approvals.items, ...perms.items],
    configSecrets: secrets.configSecrets,
    workspaceApprovals: approvals.workspaceApprovals,
    authPerms: perms.authPerms,
  };
}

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

const TRAILING_IMPORT_PUNCT = new Set(['.', ',', ':', ';', '!', '?']);

function stripTrailingImportPunct(rawToken) {
  let end = rawToken.length;
  while (end > 0 && TRAILING_IMPORT_PUNCT.has(rawToken[end - 1])) {
    end--;
  }
  return rawToken.slice(0, end);
}

/**
 * Strip CommonMark inline code spans of any backtick-run length (`...`, ``...``, ```...```)
 * in linear time so documentation examples inside code spans are never parsed as @imports.
 */
function stripInlineCodeSpans(line) {
  if (typeof line !== 'string' || !line.includes('`')) return line;
  let out = '';
  let i = 0;
  const len = line.length;
  while (i < len) {
    if (line[i] !== '`') {
      out += line[i++];
      continue;
    }
    const openStart = i;
    while (i < len && line[i] === '`') i++;
    const tickLen = i - openStart;
    let closeStart = -1;
    let j = i;
    while (j < len) {
      if (line[j] !== '`') {
        j++;
        continue;
      }
      const runStart = j;
      while (j < len && line[j] === '`') j++;
      if (j - runStart === tickLen) {
        closeStart = runStart;
        break;
      }
    }
    if (closeStart !== -1) {
      const closeEnd = closeStart + tickLen;
      out += ' '.repeat(closeEnd - openStart);
      i = closeEnd;
    } else {
      out += line.slice(openStart, i);
    }
  }
  return out;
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
  // Bare relative file with extension (e.g. @AGENTS.md, @docs/guide.md)
  if (/\.[A-Za-z0-9]{1,10}$/.test(spec)) return true;
  // Multi-segment relative path with >= 2 slashes (e.g. @path/to/file), excluding 1-slash @scope/pkg npm scopes
  if (spec.split('/').length >= 3) return true;
  return false;
}

function extractAtImportsFromMarkdown(text) {
  if (typeof text !== 'string' || !text) return [];
  const lines = text.split(/\r?\n/);
  const imports = [];
  let fenceChar = null;
  let fenceLen = 0;

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    if (fenceChar) {
      const closeRe = fenceChar === '`' ? /^[ \t]{0,3}(`{3,})[ \t]*$/ : /^[ \t]{0,3}(~{3,})[ \t]*$/;
      const cm = rawLine.match(closeRe);
      if (cm && cm[1].length >= fenceLen) {
        fenceChar = null;
        fenceLen = 0;
      }
      continue;
    }
    const openM = rawLine.match(/^[ \t]{0,3}(`{3,}|~{3,})/);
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
 * Join a base directory and relative spec WITHOUT collapsing `..` lexically,
 * so component-wise symlink resolution evaluates `symlink/..` in true OS order.
 */
function joinPreservingDotDot(baseDir, rawRel) {
  const cleanBase = baseDir.replace(/[\\/]+$/, '');
  const segs = rawRel.split(/[\\/]+/).filter(Boolean);
  if (segs.length === 0) return baseDir;
  return `${cleanBase}${path.sep}${segs.join(path.sep)}`;
}

function resolveImportCandidatePath(spec, sourcePath, homeDir) {
  if (isRemoteOrWslUncPathLocal(spec)) {
    return {
      ok: false,
      reason: 'remote-unc',
      targetPath: null,
      rawTargetPath: null,
      baseDir: null,
      relSpec: null,
      homeScoped: false,
      isAbsolute: false,
    };
  }
  if (spec.startsWith('~/')) {
    if (!homeDir) {
      return {
        ok: false,
        reason: 'no-home',
        targetPath: null,
        rawTargetPath: null,
        baseDir: null,
        relSpec: null,
        homeScoped: true,
        isAbsolute: false,
      };
    }
    const baseDir = path.resolve(homeDir);
    const rel = spec.slice(2);
    const rawTargetPath = joinPreservingDotDot(baseDir, rel);
    const targetPath = path.resolve(baseDir, rel);
    if (isRemoteOrWslUncPathLocal(rawTargetPath) || isRemoteOrWslUncPathLocal(targetPath)) {
      return {
        ok: false,
        reason: 'remote-unc',
        targetPath: null,
        rawTargetPath: null,
        baseDir: null,
        relSpec: null,
        homeScoped: true,
        isAbsolute: false,
      };
    }
    return { ok: true, targetPath, rawTargetPath, baseDir, relSpec: rel, homeScoped: true, isAbsolute: false };
  }
  if (path.isAbsolute(spec) || /^[A-Za-z]:[\\/]/.test(spec)) {
    const targetPath = path.resolve(spec);
    if (isRemoteOrWslUncPathLocal(spec) || isRemoteOrWslUncPathLocal(targetPath)) {
      return {
        ok: false,
        reason: 'remote-unc',
        targetPath: null,
        rawTargetPath: null,
        baseDir: null,
        relSpec: null,
        homeScoped: false,
        isAbsolute: true,
      };
    }
    return { ok: true, targetPath, rawTargetPath: spec, baseDir: null, relSpec: null, homeScoped: false, isAbsolute: true };
  }
  const sourceDir = path.dirname(path.resolve(sourcePath));
  const rawTargetPath = joinPreservingDotDot(sourceDir, spec);
  const targetPath = path.resolve(sourceDir, spec);
  if (isRemoteOrWslUncPathLocal(rawTargetPath) || isRemoteOrWslUncPathLocal(targetPath)) {
    return {
      ok: false,
      reason: 'remote-unc',
      targetPath: null,
      rawTargetPath: null,
      baseDir: null,
      relSpec: null,
      homeScoped: false,
      isAbsolute: false,
    };
  }
  return { ok: true, targetPath, rawTargetPath, baseDir: sourceDir, relSpec: spec, homeScoped: false, isAbsolute: false };
}

function isWithinAnyRoot(targetPath, roots) {
  if (!targetPath || !Array.isArray(roots) || roots.length === 0) return false;
  if (isRemoteOrWslUncPathLocal(targetPath)) return false;
  const normTarget = normalizeFsPath(path.resolve(targetPath));
  if (!normTarget) return false;
  for (const r of roots) {
    if (!r) continue;
    const normRoot = normalizeFsPath(path.resolve(r));
    if (normTarget === normRoot || isPathInsideDir(targetPath, r)) return true;
  }
  return false;
}

function probeSafeLocalLeaf(filePath) {
  if (typeof filePath !== 'string' || !filePath.trim() || isRemoteOrWslUncPathLocal(filePath)) return null;
  const parentRes = resolveLocalPathSafe(path.dirname(filePath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory || !parentRes.path) return null;
  const leafPath = path.join(parentRes.path, path.basename(filePath));
  const lst = lstatSafe(leafPath);
  if (!lst) return null;
  return { parentPath: parentRes.path, leafPath, lst };
}

function mapResolveFailureToImportStatus(reason, lexicalInside) {
  if (reason === 'remote-unc') return { status: 'remote-unc', realPath: null };
  if (reason === 'protected-auth') return { status: 'symlink-escape', realPath: null };
  if (reason === 'broken-symlink' || reason === 'loop') return { status: 'dangling', realPath: null };
  if (reason === 'not-found') return { status: lexicalInside ? 'missing' : 'escape', realPath: null };
  return { status: 'inaccessible', realPath: null };
}

function resolveContainedImportTarget(
  rawTargetPath,
  effectiveRoots,
  lexicalTargetPath = null,
  isAbsolute = false,
  baseDir = null,
  relSpec = null
) {
  if (!rawTargetPath || isRemoteOrWslUncPathLocal(rawTargetPath)) {
    return { status: 'remote-unc', realPath: null };
  }
  const lexical = lexicalTargetPath || path.resolve(rawTargetPath);
  const lexicalInside = isWithinAnyRoot(lexical, effectiveRoots);
  // Reject absolute paths outside allowed roots immediately with zero FS probes
  if (isAbsolute && !lexicalInside) {
    return { status: 'escape', realPath: null };
  }

  let leafRes;
  if (!isAbsolute && baseDir && typeof relSpec === 'string') {
    // Walk relative segments one-by-one so `symlink/..` expands symlinks BEFORE applying `..` on all platforms
    const baseRes = resolveLocalPathSafe(baseDir, { rejectProtectedAuth: false });
    if (!baseRes.ok || !baseRes.isDirectory || !baseRes.path) {
      return mapResolveFailureToImportStatus(baseRes.reason, lexicalInside);
    }
    const segs = relSpec.split(/[\\/]+/).filter((s) => s && s !== '.');
    let cur = baseRes.path;
    let lastRes = baseRes;
    for (let i = 0; i < segs.length; i++) {
      const seg = segs[i];
      const isLast = i === segs.length - 1;
      if (seg === '..') {
        cur = path.dirname(cur);
        lastRes = resolveLocalPathSafe(cur, { rejectProtectedAuth: false });
        if (!lastRes.ok || !lastRes.path) {
          return mapResolveFailureToImportStatus(lastRes.reason, lexicalInside);
        }
        cur = lastRes.path;
        continue;
      }
      lastRes = resolveLocalPathSafe(path.join(cur, seg), { rejectProtectedAuth: isLast });
      if (!lastRes.ok || !lastRes.path) {
        return mapResolveFailureToImportStatus(lastRes.reason, lexicalInside);
      }
      if (!isLast && !lastRes.isDirectory) {
        return { status: lexicalInside ? 'missing' : 'escape', realPath: null };
      }
      cur = lastRes.path;
    }
    leafRes = lastRes;
  } else {
    leafRes = resolveLocalPathSafe(rawTargetPath, { rejectProtectedAuth: true });
    if (!leafRes.ok) {
      return mapResolveFailureToImportStatus(leafRes.reason, lexicalInside);
    }
  }

  if (!isWithinAnyRoot(leafRes.path, effectiveRoots)) {
    return { status: lexicalInside ? 'symlink-escape' : 'escape', realPath: null };
  }
  if (!leafRes.isFile) {
    return { status: 'nonfile', realPath: leafRes.path };
  }
  return { status: 'ok', realPath: leafRes.path };
}

function filesShareCanonicalTarget(fileA, fileB) {
  if (isRemoteOrWslUncPathLocal(fileA) || isRemoteOrWslUncPathLocal(fileB)) return false;
  const resA = resolveLocalPathSafe(fileA, { rejectProtectedAuth: false });
  if (!resA.ok || !resA.path) return false;
  const resB = resolveLocalPathSafe(fileB, { rejectProtectedAuth: false });
  if (!resB.ok || !resB.path) return false;
  return normalizeFsPath(resA.path) === normalizeFsPath(resB.path);
}

function formatRelativeImportHint(fromFilePath, targetFilePath) {
  const rel = path.relative(path.dirname(fromFilePath), targetFilePath).split(path.sep).join('/');
  if (!rel || rel === 'AGENTS.md') {
    return '`@AGENTS.md` (or `@./AGENTS.md`)';
  }
  return `\`@${rel}\``;
}

function claudeInstructionChainReachesTarget(
  startFiles,
  targetPath,
  { homeDir, allowedRoots, homeOnlyRoots, readFile }
) {
  if (!Array.isArray(startFiles) || startFiles.length === 0 || !targetPath) {
    return { reached: false, uncertain: false };
  }
  const targetRes = resolveLocalPathSafe(targetPath, { rejectProtectedAuth: false });
  if (!targetRes.ok || !targetRes.path) {
    return { reached: false, uncertain: false };
  }
  const normTarget = normalizeFsPath(path.resolve(targetPath));
  const normRealTarget = normalizeFsPath(targetRes.path);
  const matchesTarget = (p) => {
    const normP = normalizeFsPath(path.resolve(p));
    return normP === normTarget || normP === normRealTarget;
  };

  let visits = 0;
  let probes = 0;
  let sawTruncated = false;
  const probeCache = new Map();
  const queue = [];
  const seen = new Set();

  for (const rawStart of startFiles) {
    const sf = typeof rawStart === 'string' ? rawStart : rawStart?.filePath;
    const itemRoots =
      typeof rawStart === 'object' && Array.isArray(rawStart?.allowedRoots) && rawStart.allowedRoots.length > 0
        ? rawStart.allowedRoots
        : allowedRoots;
    if (!sf || isRemoteOrWslUncPathLocal(sf)) continue;
    const sfRes = resolveLocalPathSafe(sf, { rejectProtectedAuth: true });
    if (!sfRes.ok || !sfRes.isFile || !sfRes.path) continue;
    if (matchesTarget(sfRes.path)) return { reached: true, uncertain: false };
    // Enforce containment on resolved root target before queueing/reading (blocks symlink escape roots)
    if (!isWithinAnyRoot(sfRes.path, itemRoots)) continue;
    const key = normalizeFsPath(sfRes.path);
    if (!seen.has(key)) {
      seen.add(key);
      queue.push({ filePath: sfRes.path, depth: 0, itemRoots });
    }
  }

  while (queue.length > 0) {
    if (visits >= MAX_IMPORT_VISITS_PER_ROOT) {
      return { reached: false, uncertain: true };
    }
    const { filePath, depth, itemRoots } = queue.shift();
    if (depth >= CLAUDE_IMPORT_MAX_HOPS) continue;
    visits++;
    const rr = readFile(filePath, itemRoots);
    if (!rr) continue;
    if (rr.status === 'exceeds-hard-limit') {
      sawTruncated = true;
      continue;
    }
    if (rr.status !== 'ok' || rr.hasNul) continue;
    if (rr.truncatedRead) sawTruncated = true;
    const sourceDirNorm = normalizeFsPath(path.dirname(filePath));
    for (const imp of extractAtImportsFromMarkdown(rr.text)) {
      const resolved = resolveImportCandidatePath(imp.spec, filePath, homeDir);
      if (!resolved.ok || !resolved.rawTargetPath || isRemoteOrWslUncPathLocal(resolved.rawTargetPath)) continue;
      const effectiveRoots = resolved.homeScoped ? homeOnlyRoots : itemRoots;
      const cacheKey = `${sourceDirNorm}\0${imp.spec}`;
      let contained;
      if (probeCache.has(cacheKey)) {
        contained = probeCache.get(cacheKey);
      } else {
        if (probes >= MAX_IMPORT_PROBES) {
          return { reached: false, uncertain: true };
        }
        probes++;
        contained = resolveContainedImportTarget(
          resolved.rawTargetPath,
          effectiveRoots,
          resolved.targetPath,
          resolved.isAbsolute,
          resolved.baseDir,
          resolved.relSpec
        );
        probeCache.set(cacheKey, contained);
      }
      if (contained.status !== 'ok' || !contained.realPath) continue;
      if (matchesTarget(contained.realPath)) return { reached: true, uncertain: false };
      const nextKey = normalizeFsPath(contained.realPath);
      if (!seen.has(nextKey) && depth + 1 < CLAUDE_IMPORT_MAX_HOPS) {
        seen.add(nextKey);
        queue.push({ filePath: contained.realPath, depth: depth + 1, itemRoots });
      }
    }
  }
  return { reached: false, uncertain: sawTruncated };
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

const NPM_INSTALL_LIFECYCLE_EVENTS = Object.freeze(['preinstall', 'install', 'postinstall']);
const MAX_NPM_MANIFEST_BYTES = 256 * 1024;
const MAX_NPM_LOCKFILE_BYTES = 8 * 1024 * 1024;
const MAX_NPM_LOCKFILE_PACKAGES = 500;

function readJsonManifestZeroSpawn(filePath, fsOps = null, maxBytes = MAX_NPM_MANIFEST_BYTES) {
  if (!filePath || typeof filePath !== 'string' || filePath.includes('\0')) return null;
  if (isWslUncPath(filePath) || filePath.startsWith('\\\\') || filePath.startsWith('//')) return null;
  try {
    let raw = null;
    if (fsOps && typeof fsOps.readFileSync === 'function') {
      const txt = fsOps.readFileSync(filePath, 'utf8');
      if (typeof txt !== 'string' || Buffer.byteLength(txt, 'utf8') > maxBytes) return null;
      raw = txt;
    } else {
      const res = readFileBoundedSingleFd(filePath, maxBytes);
      if (!res?.ok || typeof res.text !== 'string') return null;
      raw = res.text;
    }
    const parsed = JSON.parse(raw.replace(/^\uFEFF/, ''));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isSafeLockfileRelPathZeroSpawn(relKey) {
  if (typeof relKey !== 'string' || !relKey.startsWith('node_modules/')) return false;
  if (relKey.includes('\\') || CONTROL_CHAR_RE.test(relKey)) return false;
  const parts = relKey.split('/');
  return parts.length >= 2 && parts.every((seg) => seg.length > 0 && seg !== '.' && seg !== '..');
}

function hasImplicitNativeBindingGyp(depPkg, depDir, fsOps = null) {
  if (!depDir || depPkg?.gypfile === false) return false;
  const gypPath = path.join(depDir, 'binding.gyp');
  try {
    if (fsOps && typeof fsOps.statSync === 'function') {
      return Boolean(fsOps.statSync(gypPath)?.isFile());
    }
    if (fsOps && typeof fsOps.existsSync === 'function') {
      return Boolean(fsOps.existsSync(gypPath));
    }
    return Boolean(statSafe(gypPath)?.isFile());
  } catch {
    return false;
  }
}

function extractInstallLifecycleScripts(depPkg, depDir = null, fsOps = null) {
  const scripts = [];
  const scriptsObj = depPkg?.scripts;
  if (scriptsObj && typeof scriptsObj === 'object' && !Array.isArray(scriptsObj)) {
    for (const ev of NPM_INSTALL_LIFECYCLE_EVENTS) {
      if (Object.prototype.hasOwnProperty.call(scriptsObj, ev)) {
        const val = scriptsObj[ev];
        if (typeof val === 'string' && val.trim()) {
          scripts.push({ event: ev, command: val.trim() });
        }
      }
    }
  }
  // npm runs implicit `install: node-gyp rebuild` whenever binding.gyp is present and neither preinstall nor install is defined
  const hasExplicitPreOrInstall = scripts.some((s) => s.event === 'preinstall' || s.event === 'install');
  if (!hasExplicitPreOrInstall && hasImplicitNativeBindingGyp(depPkg, depDir, fsOps)) {
    scripts.push({ event: 'install', command: 'node-gyp rebuild (implicit binding.gyp)' });
  }
  return scripts;
}

function isPinnableLockfileEntryZeroSpawn(lockEntry, expectedName, expectedVersion, relPath) {
  if (!lockEntry || typeof lockEntry !== 'object' || Array.isArray(lockEntry)) return false;
  if (lockEntry.link === true || lockEntry.inBundle === true) return false;
  const canonicalName =
    typeof lockEntry.name === 'string' && lockEntry.name.trim()
      ? lockEntry.name.trim()
      : deriveNpmPackageNameFromLockfilePath(relPath);
  if (canonicalName !== expectedName) return false;
  if (typeof lockEntry.version !== 'string' || lockEntry.version.trim() !== expectedVersion) return false;
  return isPinnableNpmTarballUrl(lockEntry.resolved, expectedName, expectedVersion);
}

function isLocalNpmWrapperCandidate(entry, dir, fsOps = null) {
  if (!dir || typeof dir !== 'string' || !dir.trim()) return false;
  const trimmed = dir.trim();
  if (isWslUncPath(trimmed) || trimmed.startsWith('\\\\') || trimmed.startsWith('//')) return false;

  // Require positive local npm provenance for THIS specific prefix (reject pnpm/Yarn/Bun/global npm)
  const src = String(entry?.source || '').trim().toLowerCase();
  const pm = String(entry?.localPackageManager || '').trim().toLowerCase();
  if (pm && pm !== 'npm') return false;
  if (src && /^(?:pnpm|yarn|bun|brew|winget|scoop|uv|cargo|go|native|release)\b/.test(src)) return false;
  // Scanner records for global npm packages use `npm (<name>)` or `global npm`; only `local npm...` is a local wrapper
  if (src && (/^npm(?:\s*\(|\s*$)/.test(src) || /\bglobal\s+npm\b|\bnpm\s+\(global\)/.test(src))) return false;

  const act = entry?.updateAction;
  const hasLocalNpmUpdate =
    act?.cmd === 'npm' &&
    Array.isArray(act.args) &&
    !act.args.some((a) => a === '-g' || a === '--global') &&
    typeof act.cwd === 'string' &&
    normalizeFsPath(path.resolve(act.cwd.trim())) === normalizeFsPath(path.resolve(trimmed));

  const hasLocalNpmMeta = pm === 'npm' || src.startsWith('local npm');
  if (!hasLocalNpmMeta && !hasLocalNpmUpdate) {
    // Fallback provenance check on disk: refuse non-npm lockfiles and require package-lock.json
    const absDir = path.resolve(trimmed);
    const exists = (p) => {
      try {
        if (fsOps && typeof fsOps.existsSync === 'function') return Boolean(fsOps.existsSync(p));
        return fs.existsSync(p);
      } catch {
        return false;
      }
    };
    if (
      exists(path.join(absDir, 'pnpm-lock.yaml')) ||
      exists(path.join(absDir, 'yarn.lock')) ||
      exists(path.join(absDir, 'bun.lock')) ||
      exists(path.join(absDir, 'bun.lockb'))
    ) {
      return false;
    }
    if (!exists(path.join(absDir, 'package-lock.json'))) {
      return false;
    }
    if (act?.cmd && act.cmd !== 'npm') return false;
    if (act?.cmd === 'npm' && Array.isArray(act.args) && act.args.some((a) => a === '-g' || a === '--global')) {
      return false;
    }
  }
  return true;
}

/**
 * Zero-spawn check for npm 11.20+ `allowScripts` policy mismatches in local-prefix npm installs.
 * Reads wrapper `package.json`, optional bounded `npm-shrinkwrap.json`/`package-lock.json`
 * (including transitive `hasInstallScript` packages capped at 500 entries), and installed
 * `node_modules/.../package.json` via single-FD synchronous reads (zero subprocesses).
 *
 * Resolves `npm:` aliased dependencies to their real trusted lockfile package identity
 * (or withholds auto-fix with manual guidance when no trusted lockfile identity exists).
 *
 * Detects packages that have lifecycle install scripts (`preinstall`/`install`/`postinstall`)
 * under a prefix where `allowScripts` is active, when neither `<pkg>@<installedVersion>` nor `<pkg>`
 * is approved (`true`) and neither is explicitly denied (`false`).
 *
 * @param {Array<any>} [harnesses]
 * @param {{ fs?: any }} [opts]
 */
export function checkNpmAllowScriptsHygiene(harnesses = [], opts = {}) {
  const fsOps = opts.fs || null;
  const items = [];
  const findings = [];
  const checkedPrefixes = new Set();

  const inspectPrefix = (prefixDir, harness, provenanceEntry = harness) => {
    if (!isLocalNpmWrapperCandidate(provenanceEntry, prefixDir, fsOps)) return;
    const absPrefix = path.resolve(String(prefixDir).trim());
    const normKey = normalizeFsPath(absPrefix);
    if (!normKey || checkedPrefixes.has(normKey)) return;
    checkedPrefixes.add(normKey);

    const packageJsonPath = path.join(absPrefix, 'package.json');
    const rootPkg = readJsonManifestZeroSpawn(packageJsonPath, fsOps);
    if (!rootPkg) return;

    const allowScripts = rootPkg.allowScripts;
    if (!allowScripts || typeof allowScripts !== 'object' || Array.isArray(allowScripts)) {
      return;
    }

    // npm prefers npm-shrinkwrap.json whenever it exists: never fall back from an existing but
    // unreadable/oversized shrinkwrap to package-lock.json (only when the shrinkwrap is absent).
    const shrinkwrapPath = path.join(absPrefix, 'npm-shrinkwrap.json');
    let shrinkwrapExists = false;
    try {
      shrinkwrapExists =
        fsOps && typeof fsOps.existsSync === 'function'
          ? Boolean(fsOps.existsSync(shrinkwrapPath))
          : Boolean(lstatSafe(shrinkwrapPath));
    } catch {
      shrinkwrapExists = true;
    }
    const lockfile = shrinkwrapExists
      ? readJsonManifestZeroSpawn(shrinkwrapPath, fsOps, MAX_NPM_LOCKFILE_BYTES)
      : readJsonManifestZeroSpawn(path.join(absPrefix, 'package-lock.json'), fsOps, MAX_NPM_LOCKFILE_BYTES);
    const lockPackages =
      lockfile?.packages && typeof lockfile.packages === 'object' && !Array.isArray(lockfile.packages)
        ? lockfile.packages
        : null;

    const allowKeys = Object.keys(allowScripts);
    const harnessLabel = harness?.name || harness?.id || path.basename(absPrefix);
    const inspectedRelPaths = new Set();
    const emittedSpecs = new Set();

    const recordCandidate = ({
      pkgName,
      installedVersion,
      scripts,
      aliasName = null,
      transitive = false,
      canAutoFix = true,
      withheldReason = null,
    }) => {
      if (!isSafeNpmPackageName(pkgName) || !installedVersion) return;
      const spec = `${pkgName}@${installedVersion}`;
      if (!isSafeNpmPackageSpec(spec)) return;
      if (emittedSpecs.has(spec)) return;

      const policyDecision = evaluateNpmAllowScriptsPolicy(allowScripts, pkgName, installedVersion);
      // Explicitly denied: nothing to approve
      if (policyDecision === 'denied') return;
      if (policyDecision === 'allowed') {
        // Name-only (`pkg`) and wildcard (`pkg@*`) approvals do not depend on a version identity.
        const allowedByNameOnly =
          allowScripts[pkgName] === true ||
          Object.entries(allowScripts).some(
            ([k, v]) =>
              v === true &&
              k.startsWith(`${pkgName}@`) &&
              k
                .slice(pkgName.length + 1)
                .split('||')
                .some((part) => part.trim() === '*')
          );
        // An exact version pin only counts as an active approval when the installed copy has a trusted
        // lockfile identity (pinnable registry `resolved`); otherwise keep the item with manual guidance.
        if (allowedByNameOnly || canAutoFix) return;
        canAutoFix = false;
        withheldReason = `allowScripts pins ${spec}, but that pin cannot be verified against a trusted lockfile identity, so it is not treated as an active approval. ${withheldReason || 'Review and approve manually with `npm install-scripts`.'}`;
      }

      emittedSpecs.add(spec);
      const stalePrefix = `${pkgName}@`;
      const stalePins = allowKeys.filter(
        (k) => k.startsWith(stalePrefix) && k !== spec && allowScripts[k] === true
      );
      const scriptsSummary = scripts.map((s) => `${s.event}: ${s.command}`).join(', ');
      // `detail` goes into shareable Doctor reports: it names lifecycle events only. Command bodies can
      // carry secrets (a license key argument), so they stay in the local approval preview (`scriptsSummary`).
      const scriptEvents = [...new Set(scripts.map((s) => s.event))].join(', ');
      const remediation = canAutoFix
        ? buildNpmAllowScriptsRemediation([{ pkgName, version: installedVersion, spec }], absPrefix, {
            rootPkg,
            lockfile: lockPackages
              ? { ok: true, packages: lockPackages }
              : { ok: false, reason: 'missing-lockfile' },
          })
        : null;

      const finding = {
        prefixDir: absPrefix,
        packageJsonPath,
        pkgName,
        installedVersion,
        spec,
        ...(aliasName ? { aliasName } : {}),
        ...(transitive ? { transitive: true } : {}),
        canAutoFix,
        ...(withheldReason ? { withheldReason } : {}),
        stalePins,
        scripts,
        scriptsSummary,
        commands: remediation?.commands || [],
      };
      findings.push(finding);

      const staleVersionLabel = stalePins.length > 0 ? stalePins[0].slice(stalePrefix.length) : null;
      const aliasTag = aliasName ? ` (aliased as ${aliasName})` : '';
      const guidance = withheldReason
        ? withheldReason
        : 'Approve allowScripts policy (run `npm rebuild` separately if a native/postinstall artifact needs rebuilding).';
      items.push({
        key: `npm-allow-scripts:${normKey}:${spec}`,
        kind: 'npm-allow-scripts',
        severity: 'warn',
        title:
          stalePins.length > 0
            ? `${harnessLabel}: stale allowScripts pin (${spec})`
            : `${harnessLabel}: blocked install scripts (${spec})`,
        subtitle: staleVersionLabel ? `${staleVersionLabel} -> ${installedVersion}` : scripts.map((s) => s.event).join(', '),
        detail:
          stalePins.length > 0
            ? `Installed ${spec}${aliasTag} in ${absPrefix} defines install scripts (${scriptEvents}) not covered by allowScripts (stale pin: ${stalePins.join(', ')}). ${guidance}`
            : `Installed ${spec}${aliasTag} in ${absPrefix} defines install scripts (${scriptEvents}) not covered by allowScripts. ${guidance}`,
        harness: harness || null,
        harnessId: harness?.id || null,
        path: packageJsonPath,
        sizeBytes: 0,
        npmAllowScripts: finding,
        actions: canAutoFix ? ['approve-npm-scripts', 'open-config'] : ['open-config'],
      });
    };

    // 1. Direct dependencies from wrapper package.json (resolving npm: aliases to real package identity)
    const directDeps = [];
    const seenDirect = new Set();
    for (const section of [rootPkg.dependencies, rootPkg.optionalDependencies, rootPkg.devDependencies]) {
      if (!section || typeof section !== 'object' || Array.isArray(section)) continue;
      for (const [depKey, rawSpec] of Object.entries(section)) {
        if (!isSafeNpmPackageName(depKey) || seenDirect.has(depKey)) continue;
        seenDirect.add(depKey);
        directDeps.push({ depKey, rawSpec: typeof rawSpec === 'string' ? rawSpec.trim() : '' });
      }
    }

    for (const { depKey, rawSpec } of directDeps) {
      const relPath = `node_modules/${depKey}`;
      inspectedRelPaths.add(relPath);
      const lockEntry =
        lockPackages &&
        Object.prototype.hasOwnProperty.call(lockPackages, relPath) &&
        lockPackages[relPath] &&
        typeof lockPackages[relPath] === 'object'
          ? lockPackages[relPath]
          : null;
      if (lockEntry?.inBundle === true) continue;

      const depDir = path.join(absPrefix, 'node_modules', ...depKey.split('/'));
      const depPkgPath = path.join(depDir, 'package.json');
      const depPkg = readJsonManifestZeroSpawn(depPkgPath, fsOps);
      if (!depPkg) continue;

      const installedVersion = typeof depPkg.version === 'string' ? depPkg.version.trim() : '';
      if (!installedVersion) continue;
      const scripts = extractInstallLifecycleScripts(depPkg, depDir, fsOps);
      if (scripts.length === 0) continue;

      const installedName = typeof depPkg.name === 'string' ? depPkg.name.trim() : '';
      const lockName =
        lockEntry && typeof lockEntry.name === 'string' && lockEntry.name.trim()
          ? lockEntry.name.trim()
          : null;

      const isAlias =
        rawSpec.startsWith('npm:') ||
        (Boolean(installedName) && installedName !== depKey) ||
        (Boolean(lockName) && lockName !== depKey);

      if (isAlias) {
        const trustedAliasMatch =
          Boolean(lockName) &&
          lockName === installedName &&
          isSafeNpmPackageName(installedName) &&
          isPinnableLockfileEntryZeroSpawn(lockEntry, installedName, installedVersion, relPath);
        if (trustedAliasMatch) {
          recordCandidate({
            pkgName: installedName,
            installedVersion,
            scripts,
            aliasName: depKey,
            canAutoFix: true,
          });
        } else {
          const displayPkgName = isSafeNpmPackageName(installedName) ? installedName : depKey;
          recordCandidate({
            pkgName: displayPkgName,
            installedVersion,
            scripts,
            aliasName: depKey,
            canAutoFix: false,
            withheldReason: `Aliased dependency "${depKey}" (${rawSpec || installedName || 'alias'}) lacks a matching pinnable lockfile package identity; automatic approval is withheld. Review and approve manually with \`npm install-scripts\`.`,
          });
        }
        continue;
      }

      const pinnableDirect = isPinnableLockfileEntryZeroSpawn(lockEntry, depKey, installedVersion, relPath);
      recordCandidate({
        pkgName: depKey,
        installedVersion,
        scripts,
        canAutoFix: pinnableDirect,
        ...(pinnableDirect
          ? {}
          : {
              withheldReason: !lockPackages
                ? `Missing package-lock.json or npm-shrinkwrap.json in ${absPrefix}; automatic version-pinned approval is withheld. Review and approve manually with \`npm install-scripts\`.`
                : `Lockfile entry for ${depKey}@${installedVersion} is missing or lacks a pinnable registry resolved URL; automatic approval is withheld. Review and approve manually with \`npm install-scripts\`.`,
            }),
      });
    }

    // 2. Bounded transitive walk via package-lock.json / npm-shrinkwrap.json (zero-spawn, capped at 500 entries)
    if (lockPackages) {
      let scannedEntries = 0;
      for (const [relKey, entry] of Object.entries(lockPackages)) {
        if (scannedEntries >= MAX_NPM_LOCKFILE_PACKAGES) break;
        if (!relKey || inspectedRelPaths.has(relKey)) continue;
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) continue;
        scannedEntries++;
        if (entry.link === true || entry.inBundle === true || entry.hasInstallScript !== true) continue;
        if (!isSafeLockfileRelPathZeroSpawn(relKey)) continue;

        const canonicalName =
          typeof entry.name === 'string' && entry.name.trim()
            ? entry.name.trim()
            : deriveNpmPackageNameFromLockfilePath(relKey);
        if (!isSafeNpmPackageName(canonicalName)) continue;

        const lockVersion = typeof entry.version === 'string' ? entry.version.trim() : '';
        if (!lockVersion) continue;

        const depDir = path.join(absPrefix, ...relKey.split('/'));
        const depPkgPath = path.join(depDir, 'package.json');
        const depPkg = readJsonManifestZeroSpawn(depPkgPath, fsOps);
        if (!depPkg) continue;

        const installedName = typeof depPkg.name === 'string' ? depPkg.name.trim() : '';
        const installedVersion = typeof depPkg.version === 'string' ? depPkg.version.trim() : '';
        if (installedName !== canonicalName || installedVersion !== lockVersion) continue;

        const scripts = extractInstallLifecycleScripts(depPkg, depDir, fsOps);
        if (scripts.length === 0) continue;

        const pathPkgName = deriveNpmPackageNameFromLockfilePath(relKey);
        const aliasName = pathPkgName && pathPkgName !== canonicalName ? pathPkgName : null;
        const pinnableTransitive = isPinnableLockfileEntryZeroSpawn(entry, canonicalName, installedVersion, relKey);

        recordCandidate({
          pkgName: canonicalName,
          installedVersion,
          scripts,
          aliasName,
          transitive: true,
          canAutoFix: pinnableTransitive,
          ...(pinnableTransitive
            ? {}
            : {
                withheldReason: `Lockfile entry for ${canonicalName}@${installedVersion} lacks a pinnable registry resolved URL; automatic approval is withheld. Review and approve manually with \`npm install-scripts\`.`,
              }),
        });
      }
    }
  };

  for (const h of Array.isArray(harnesses) ? harnesses : []) {
    if (!h || typeof h !== 'object') continue;
    if (typeof h.packageDir === 'string' && h.packageDir.trim()) {
      inspectPrefix(h.packageDir, h);
    }
    if (
      h.updateAction?.cmd === 'npm' &&
      typeof h.updateAction?.cwd === 'string' &&
      h.updateAction.cwd.trim() &&
      !(Array.isArray(h.updateAction.args) && h.updateAction.args.some((a) => a === '-g' || a === '--global'))
    ) {
      inspectPrefix(h.updateAction.cwd, h);
    }
    if (Array.isArray(h.duplicates)) {
      for (const d of h.duplicates) {
        if (typeof d?.packageDir === 'string' && d.packageDir.trim()) {
          inspectPrefix(d.packageDir, h, d);
        }
      }
    }
  }

  return { items, findings };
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
