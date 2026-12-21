#!/usr/bin/env node
// Exhaustive CLI option, flag, and documentation conformance test matrix (Issue #373).
// Zero external dependencies; sandbox-isolated by default so host configs/backups are never touched.

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { StringDecoder } from 'node:string_decoder';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { createTroubleshootSession, drainTroubleshootOutbox } from '../src/troubleshoot-session.js';
import { writeFileAtomic } from '../src/fs-safe.js';
import { findIdentityLeaks, hostFingerprint } from './lib/qa-privacy.mjs';
import { tokenizeJs } from './lib/js-tokenize.mjs';
import { getEffectiveCatalog } from '../src/catalog.js';
import { HM_GITHUB_REPO } from '../src/cli/shared.js';
import { encodeSetupBundle } from '../src/clone/bundle.js';
import { validateCliJsonPayload } from '../src/json-contracts.js';
import { DEFAULT_KNOWLEDGE_URL } from '../src/knowledge-url.js';
import { resolveAuthoritativeWindowsSystemRoot } from '../src/platform.js';
import { redactSensitiveOutput } from '../src/redaction.js';
import { loadBundledRegistry, writeCachedRemoteRegistry } from '../src/registry.js';
import { resolveSafeGhExecutable } from '../src/tui/bug-report.js';
import { writeVersionCache } from '../src/versions.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
export const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const LOOPBACK_REGISTRY_URL = 'https://127.0.0.1:1/catalog/registry.json';
const DEFAULT_CONCURRENCY = 6;
const DEFAULT_TIMEOUT_MS = 20_000;
// Per-case cap on captured stdout + stderr. A child that writes more is killed and reported.
export const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
export const DEFAULT_PIPE_DRAIN_MS = 2000;
const GH_ISSUES_PER_PAGE = 100;
const GH_MAX_ISSUE_PAGES = 100;

const ANSI_OSC_RE = /\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)/g;
const ANSI_CSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]/g;
const ANSI_ESC_RE = /\x1b[@-Z\\-_]/g;
const STACK_FRAME_RE = /^\s+at\s+(?:async\s+)?(?:\S+\s+\()?(?:file:\/\/|[A-Za-z]:\\|\/|node:)/m;
const UNHANDLED_ERR_RE =
  /(?:UnhandledPromiseRejection|Fatal error:|^(?:TypeError|ReferenceError|RangeError|SyntaxError|URIError|EvalError):)/m;

// Only these host variables reach a sandboxed child. Everything else (tokens, harness homes, proxies,
// HM_* / WSL_* overrides) is dropped, then the sandbox sets its own HOME / CODEX_HOME / HM_* values.
const SANDBOX_ENV_ALLOWLIST = new Set([
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  'PATHEXT',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'PROGRAMDATA',
  'COMMONPROGRAMFILES',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  'OS',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
]);

/** Usage error raised before any sandbox or subprocess exists; `main()` maps it to exit code 2. */
export class MatrixUsageError extends Error {
  constructor(message) {
    super(message);
    this.name = 'MatrixUsageError';
    this.exitCode = 2;
  }
}

function shellQuote(arg) {
  const str = String(arg);
  return /^[A-Za-z0-9_@%+=:,./-]+$/.test(str) ? str : `'${str.replace(/'/g, `'\\''`)}'`;
}


function escapeRegExp(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function formatMatrixHelp() {
  return [
    'Usage:',
    '  node scripts/cli-matrix.mjs [options]',
    '',
    'Options:',
    '  -h, --help                 Show this help message',
    '  --json                     Emit structured JSON report to stdout',
    '  --only <parity|execution|all>  Run only parity checks, execution matrix, or both (default: all)',
    '  --command <name>           Limit execution matrix to a single subcommand (or "root")',
    '  --case <id>                Limit execution matrix to one case id (as printed in the report)',
    '  --concurrency <N>          Parallel subprocess workers 1..16 (default: 6)',
    '  --timeout-ms <N>           Per-subprocess timeout in ms (default: 20000)',
    '  --file-bugs                Plan/file deduplicated GitHub issues for genuine failures',
    '  --dry-run, -n              Preview --file-bugs actions without calling gh issue create',
    '  --repo-root <dir>          Repository root to inspect (default: current repo)',
    '  --allow-real-wsl           On Windows, let `hm wsl` cases query the real WSL distros (default: skipped)',
    '',
    'Examples:',
    '  npm run test:cli:matrix',
    '  node scripts/cli-matrix.mjs --json',
    '  node scripts/cli-matrix.mjs --only parity --json',
    '  node scripts/cli-matrix.mjs --file-bugs --dry-run',
  ].join('\n');
}

/**
 * Parse CLI arguments for `scripts/cli-matrix.mjs`.
 *
 * @param {string[]} [argv]
 */
export function parseMatrixArgs(argv = process.argv.slice(2)) {
  let help = false;
  let json = false;
  let only = 'all';
  let command = null;
  let caseId = null;
  let concurrency = DEFAULT_CONCURRENCY;
  let timeoutMs = DEFAULT_TIMEOUT_MS;
  let fileBugs = false;
  let dryRun = false;
  let repoRoot = DEFAULT_REPO_ROOT;
  let allowRealWsl = false;

  const fail = (error) => ({
    help: false,
    json,
    only,
    command,
    caseId,
    concurrency,
    timeoutMs,
    fileBugs,
    dryRun,
    repoRoot,
    allowRealWsl,
    error,
  });

  const readVal = (idx, flagName) => {
    const cur = argv[idx];
    const eq = cur.indexOf('=');
    if (eq !== -1) {
      const v = cur.slice(eq + 1).trim();
      return v ? { value: v, nextIdx: idx } : { error: `Option "${flagName}" requires a non-empty value.` };
    }
    const next = argv[idx + 1];
    if (!next || next.startsWith('-')) {
      return { error: `Option "${flagName}" requires a value.` };
    }
    return { value: next, nextIdx: idx + 1 };
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      help = true;
      continue;
    }
    if (arg === '--json') {
      json = true;
      continue;
    }
    if (arg === '--file-bugs') {
      fileBugs = true;
      continue;
    }
    if (arg === '--allow-real-wsl') {
      allowRealWsl = true;
      continue;
    }
    if (arg === '--dry-run' || arg === '-n') {
      dryRun = true;
      continue;
    }
    if (arg === '--only' || arg.startsWith('--only=')) {
      const r = readVal(i, '--only');
      if (r.error) return fail(r.error);
      const v = r.value.toLowerCase();
      if (v !== 'all' && v !== 'parity' && v !== 'execution') {
        return fail(`Invalid --only value "${r.value}". Expected parity, execution, or all.`);
      }
      only = v;
      i = r.nextIdx;
      continue;
    }
    if (arg === '--command' || arg.startsWith('--command=')) {
      const r = readVal(i, '--command');
      if (r.error) return fail(r.error);
      command = r.value.toLowerCase();
      i = r.nextIdx;
      continue;
    }
    if (arg === '--case' || arg.startsWith('--case=')) {
      const r = readVal(i, '--case');
      if (r.error) return fail(r.error);
      caseId = r.value;
      i = r.nextIdx;
      continue;
    }
    if (arg === '--concurrency' || arg.startsWith('--concurrency=')) {
      const r = readVal(i, '--concurrency');
      if (r.error) return fail(r.error);
      const n = /^\d+$/.test(r.value) ? Number.parseInt(r.value, 10) : Number.NaN;
      if (!Number.isInteger(n) || n < 1 || n > 16) {
        return fail(`Invalid --concurrency value "${r.value}". Expected integer 1..16.`);
      }
      concurrency = n;
      i = r.nextIdx;
      continue;
    }
    if (arg === '--timeout-ms' || arg.startsWith('--timeout-ms=')) {
      const r = readVal(i, '--timeout-ms');
      if (r.error) return fail(r.error);
      const n = /^\d+$/.test(r.value) ? Number.parseInt(r.value, 10) : Number.NaN;
      if (!Number.isInteger(n) || n < 1000 || n > 120_000) {
        return fail(`Invalid --timeout-ms value "${r.value}". Expected integer 1000..120000.`);
      }
      timeoutMs = n;
      i = r.nextIdx;
      continue;
    }
    if (arg === '--repo-root' || arg.startsWith('--repo-root=')) {
      const r = readVal(i, '--repo-root');
      if (r.error) return fail(r.error);
      repoRoot = path.resolve(r.value);
      i = r.nextIdx;
      continue;
    }
    return fail(`Unknown option "${arg}". Run "node scripts/cli-matrix.mjs --help" for usage.`);
  }

  return {
    help,
    json,
    only,
    command,
    caseId,
    concurrency,
    timeoutMs,
    fileBugs,
    dryRun,
    repoRoot,
    allowRealWsl,
    error: null,
  };
}

// ============================================================================
// Output Contract Evaluators, Redaction & Fingerprinting
// ============================================================================

/**
 * Redact secrets, home paths, sandbox paths, and repo root from an excerpt.
 *
 * @param {string} text
 * @param {{ sandboxRoot?: string, repoRoot?: string, homeDir?: string, maxChars?: number }} [opts]
 */
export function redactExcerpt(text, opts = {}) {
  const maxChars = typeof opts.maxChars === 'number' && opts.maxChars > 0 ? opts.maxChars : 400;
  let out = redactSensitiveOutput(String(text ?? ''), { homeDir: opts.homeDir });

  const pathReplacements = [];
  if (opts.sandboxRoot) pathReplacements.push([opts.sandboxRoot, '<SANDBOX>']);
  if (opts.repoRoot) pathReplacements.push([opts.repoRoot, '<REPO>']);
  for (const [rawPath, label] of pathReplacements) {
    const clean = String(rawPath).replace(/[\\/]+$/, '');
    if (clean.length < 2) continue;
    const variants = [...new Set([clean, clean.replace(/\\/g, '/'), clean.replace(/\//g, '\\')])];
    variants.sort((a, b) => b.length - a.length);
    for (const v of variants) {
      out = out.replace(new RegExp(escapeRegExp(v), 'gi'), label);
    }
  }

  // Generic OS user-home directory scrubber for any other usernames
  out = out
    .replace(/[A-Za-z]:\\Users\\[^\\\s"'`)\],;]+/gi, '<HOME>')
    .replace(/[A-Za-z]:\/Users\/[^/\s"'`)\],;]+/gi, '<HOME>')
    .replace(/(^|[\s"'`([:=])\/(?:Users|home)\/[^/\s"'`)\],;]+/g, '$1<HOME>');

  out = out.trim();
  if (out.length > maxChars) {
    out = `${out.slice(0, maxChars)}... [truncated]`;
  }
  return out;
}

/**
 * Compute a deterministic fingerprint for deduplicating findings and GitHub issues.
 *
 * @param {{ category?: string, command?: string, option?: string, rule?: string }} parts
 */
export function computeFindingFingerprint({ category = '', command = '', option = '', rule = '' } = {}) {
  const canonical = [
    String(category ?? '').trim().toLowerCase(),
    String(command ?? '').trim().toLowerCase(),
    String(option ?? '').trim(),
    String(rule ?? '').trim().toLowerCase(),
  ].join('|');
  const hex = crypto.createHash('sha256').update(canonical, 'utf8').digest('hex').slice(0, 12);
  return `cli-matrix:${hex}`;
}

/**
 * Detect ANSI CSI, OSC, or raw ESC sequences in output text.
 *
 * @param {string} text
 */
export function detectAnsiEscapes(text) {
  const str = String(text ?? '');
  const matches = [];
  for (const re of [ANSI_OSC_RE, ANSI_CSI_RE, ANSI_ESC_RE]) {
    re.lastIndex = 0;
    let m;
    while ((m = re.exec(str)) !== null) {
      matches.push(m[0]);
      if (matches.length >= 20) break;
    }
  }
  const hasRawEsc = str.includes('\x1b');
  return {
    hasAnsi: hasRawEsc || matches.length > 0,
    count: matches.length || (hasRawEsc ? 1 : 0),
    samples: matches.slice(0, 5).map((s) => JSON.stringify(s)),
  };
}

/**
 * Detect any character outside printable ASCII (0x20-0x7E) and standard whitespace (\t, \r, \n).
 *
 * @param {string} text
 */
export function detectNonAscii(text) {
  const str = String(text ?? '');
  /** @type {Map<string, { char: string, codePoint: string, count: number }>} */
  const counts = new Map();
  let offendingCount = 0;
  let firstLine = '';

  const lines = str.split(/\r?\n/);
  for (const line of lines) {
    let lineHasOffender = false;
    for (const ch of line) {
      const cp = ch.codePointAt(0);
      if (cp === undefined) continue;
      const isAllowed = (cp >= 0x20 && cp <= 0x7e) || cp === 0x09;
      if (!isAllowed) {
        offendingCount++;
        lineHasOffender = true;
        const cpHex = `U+${cp.toString(16).toUpperCase().padStart(4, '0')}`;
        const existing = counts.get(cpHex);
        if (existing) {
          existing.count++;
        } else {
          counts.set(cpHex, { char: ch, codePoint: cpHex, count: 1 });
        }
      }
    }
    if (lineHasOffender && !firstLine) {
      firstLine = line;
    }
  }

  return {
    ok: offendingCount === 0,
    offendingCount,
    uniqueChars: [...counts.values()].sort((a, b) => a.codePoint.localeCompare(b.codePoint)),
    firstLine,
  };
}

// Code point ranges that hold icons, table borders, spinners and other decoration. `--ascii` must not print
// these. Letters and prose punctuation (accented names in user paths, em dashes, curly quotes) are user text
// and stay allowed, which matches docs/cli-reference.md: `--ascii` selects the icon set and the table borders.
const ASCII_MODE_DISALLOWED_RANGES = [
  [0x00, 0x08], [0x0b, 0x0c], [0x0e, 0x1f], [0x7f, 0x9f], // control characters
  [0x2022, 0x2023], // bullets
  [0x2190, 0x21ff], // arrows
  [0x2200, 0x22ff], // mathematical operators (U+2298 cancel icon)
  [0x2300, 0x23ff], // miscellaneous technical
  [0x2460, 0x24ff], // enclosed alphanumerics
  [0x2500, 0x257f], // box drawing
  [0x2580, 0x259f], // block elements
  [0x25a0, 0x25ff], // geometric shapes
  [0x2600, 0x26ff], // miscellaneous symbols
  [0x2700, 0x27bf], // dingbats
  [0x27f0, 0x27ff], [0x2900, 0x297f], [0x2b00, 0x2bff], // more arrows and symbols
  [0x2800, 0x28ff], // braille (spinner frames)
  [0xe000, 0xf8ff], // private use area (Nerd Font icons)
  [0xfe00, 0xfe0f], // variation selectors
  [0x1f000, 0x1faff], // emoji and pictographs
  [0xf0000, 0x10ffff], // supplementary private use
];

/**
 * Detect icon, box-drawing, spinner or control characters that `--ascii` output must not contain.
 * Unlike `detectNonAscii`, user text outside ASCII (accented letters, em dashes) passes.
 *
 * @param {string} text
 */
export function detectAsciiModeViolations(text) {
  const all = detectNonAscii(text);
  const isDecoration = (ch) => {
    const cp = ch.codePointAt(0);
    return ASCII_MODE_DISALLOWED_RANGES.some(([lo, hi]) => cp >= lo && cp <= hi);
  };
  const uniqueChars = all.uniqueChars.filter((c) => isDecoration(c.char));
  let firstLine = '';
  if (uniqueChars.length > 0) {
    firstLine = String(text ?? '').split(/\r?\n/).find((line) => [...line].some(isDecoration)) || '';
  }
  return {
    ok: uniqueChars.length === 0,
    offendingCount: uniqueChars.reduce((n, c) => n + c.count, 0),
    uniqueChars,
    firstLine,
  };
}

/**
 * Detect unhandled JS stack traces or fatal error banners in CLI output.
 *
 * @param {string} text
 */
export function detectStackTrace(text) {
  const str = String(text ?? '');
  const errMatch = UNHANDLED_ERR_RE.exec(str);
  if (errMatch) {
    return { hasStackTrace: true, match: errMatch[0] };
  }
  const frameMatch = STACK_FRAME_RE.exec(str);
  if (frameMatch) {
    return { hasStackTrace: true, match: frameMatch[0].trim() };
  }
  return { hasStackTrace: false, match: null };
}

/**
 * Evaluate the `--json` output contract for a CLI invocation.
 *
 * @param {string} stdout
 * @param {string} stderr
 * @param {number | null} exitCode
 * @param {number[]} [allowedExitCodes]
 */
export function evaluateJsonOutput(stdout, stderr, exitCode, allowedExitCodes = [0]) {
  if (!allowedExitCodes.includes(exitCode)) {
    return {
      ok: false,
      parsed: null,
      reason: `Expected exit code in [${allowedExitCodes.join(', ')}], got ${exitCode}`,
    };
  }
  const ansi = detectAnsiEscapes(stdout);
  if (ansi.hasAnsi) {
    return {
      ok: false,
      parsed: null,
      reason: `ANSI escape sequence leaked into --json stdout (${ansi.samples.join(', ')})`,
    };
  }
  const trimmed = String(stdout ?? '').trim();
  if (!trimmed) {
    return {
      ok: false,
      parsed: null,
      reason: 'Empty stdout for --json invocation',
    };
  }
  try {
    const parsed = JSON.parse(trimmed);
    return { ok: true, parsed, reason: null };
  } catch (err) {
    return {
      ok: false,
      parsed: null,
      reason: `Invalid JSON on stdout: ${err?.message || 'parse error'}`,
    };
  }
}

// ============================================================================
// Pillar 1: Automatic Parity Extractor (Implementation vs Docs)
// ============================================================================

function findMatchingDelimiter(src, openIdx, openChar, closeChar) {
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;

  for (let i = openIdx; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];

    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') {
        i++;
        continue;
      }
      if (ch === '`') inTemplate = false;
      continue;
    }

    if (ch === '/' && next === '/') {
      inLineComment = true;
      i++;
      continue;
    }
    if (ch === '/' && next === '*') {
      inBlockComment = true;
      i++;
      continue;
    }
    if (ch === "'") {
      inSingle = true;
      continue;
    }
    if (ch === '"') {
      inDouble = true;
      continue;
    }
    if (ch === '`') {
      inTemplate = true;
      continue;
    }
    if (ch === openChar) depth++;
    else if (ch === closeChar) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function extractStringLiterals(snippet) {
  const out = [];
  let i = 0;
  while (i < snippet.length) {
    const ch = snippet[i];
    if (ch === '/' && snippet[i + 1] === '/') {
      while (i < snippet.length && snippet[i] !== '\n') i++;
      continue;
    }
    if (ch === '/' && snippet[i + 1] === '*') {
      i += 2;
      while (i < snippet.length && !(snippet[i] === '*' && snippet[i + 1] === '/')) i++;
      i += 2;
      continue;
    }
    if (ch === "'" || ch === '"') {
      const quote = ch;
      i++;
      let val = '';
      while (i < snippet.length && snippet[i] !== quote) {
        if (snippet[i] === '\\' && i + 1 < snippet.length) {
          val += snippet[i + 1];
          i += 2;
          continue;
        }
        val += snippet[i];
        i++;
      }
      i++;
      out.push(val);
      continue;
    }
    i++;
  }
  return out;
}

function extractExportedBlock(src, declRegex, openChar, closeChar) {
  const m = declRegex.exec(src);
  if (!m) return null;
  const openIdx = src.indexOf(openChar, m.index + m[0].length - 1);
  if (openIdx === -1) return null;
  const closeIdx = findMatchingDelimiter(src, openIdx, openChar, closeChar);
  if (closeIdx === -1) return null;
  return src.slice(openIdx, closeIdx + 1);
}

function extractCommandSpecsFromSource(sharedSrc) {
  const block = extractExportedBlock(
    sharedSrc,
    /export\s+const\s+(?:COMMAND_SPECS|COMMAND_HELP)\s*=\s*\[/,
    '[',
    ']'
  );
  if (!block) return [];

  const specs = [];
  let idx = 1;
  while (idx < block.length - 1) {
    const objStart = block.indexOf('{', idx);
    if (objStart === -1) break;
    const objEnd = findMatchingDelimiter(block, objStart, '{', '}');
    if (objEnd === -1) break;
    const objText = block.slice(objStart, objEnd + 1);
    idx = objEnd + 1;

    const nameMatch = /\bname\s*:\s*(['"])([^'"]+)\1/.exec(objText);
    if (!nameMatch) continue;
    const name = nameMatch[2];

    const summaryMatch = /\bsummary\s*:\s*(['"])((?:\\.|[^'"\\])*)\1/.exec(objText);
    const usageMatch = /\busage\s*:\s*(['"])((?:\\.|[^'"\\])*)\1/.exec(objText);

    const readArrayProp = (propName) => {
      const propRe = new RegExp(`\\b${propName}\\s*:\\s*\\[`);
      const pm = propRe.exec(objText);
      if (!pm) return [];
      const aOpen = objText.indexOf('[', pm.index + pm[0].length - 1);
      const aClose = findMatchingDelimiter(objText, aOpen, '[', ']');
      if (aClose === -1) return [];
      return extractStringLiterals(objText.slice(aOpen + 1, aClose));
    };

    specs.push({
      name,
      aliases: readArrayProp('aliases'),
      summary: summaryMatch ? summaryMatch[2] : '',
      usage: usageMatch ? usageMatch[2] : '',
      allowedFlags: readArrayProp('allowedFlags'),
      subactions: readArrayProp('subactions'),
      examples: readArrayProp('examples'),
    });
  }
  return specs;
}

function extractFlagDescriptionKeys(sharedSrc) {
  const block = extractExportedBlock(sharedSrc, /export\s+const\s+FLAG_DESCRIPTIONS\s*=\s*\{/, '{', '}');
  if (!block) return new Set();
  const keys = new Set();
  for (const m of block.matchAll(/(['"])(--?[A-Za-z0-9][A-Za-z0-9-]*)\1\s*:/g)) {
    keys.add(m[2]);
  }
  return keys;
}

function extractValueFlagsFromParser(sharedSrc, specSrc) {
  const valueFlags = new Set();
  const parsedFlags = new Set();

  const valueFlagsBlock = extractExportedBlock(specSrc, /export\s+const\s+VALUE_FLAGS\s*=\s*Object\.freeze\(\[/, '[', ']');
  if (valueFlagsBlock) {
    for (const m of valueFlagsBlock.matchAll(/\bflag\s*:\s*['"](--?[A-Za-z0-9-]+)['"]/g)) {
      valueFlags.add(m[1]);
      parsedFlags.add(m[1]);
    }
  }

  const fnMatch = /export\s+function\s+parseCliArgs\s*\(/.exec(sharedSrc);
  if (!fnMatch) return { valueFlags, parsedFlags };
  const braceOpen = sharedSrc.indexOf('{', fnMatch.index);
  const braceClose = braceOpen !== -1 ? findMatchingDelimiter(sharedSrc, braceOpen, '{', '}') : -1;
  if (braceClose === -1) return { valueFlags, parsedFlags };

  const body = sharedSrc.slice(braceOpen, braceClose + 1);

  for (const m of body.matchAll(/a\.startsWith\(\s*['"](--?[A-Za-z0-9-]+)=['"]\s*\)/g)) {
    valueFlags.add(m[1]);
    parsedFlags.add(m[1]);
  }
  for (const m of body.matchAll(/\/\^--\(\?:([a-z0-9|-]+)\)=\//g)) {
    for (const seg of m[1].split('|')) {
      if (seg) {
        valueFlags.add(`--${seg}`);
        parsedFlags.add(`--${seg}`);
      }
    }
  }
  for (const m of body.matchAll(/flags\.has\(\s*['"](--?[A-Za-z0-9-]+)['"]\s*\)/g)) {
    parsedFlags.add(m[1]);
  }
  return { valueFlags, parsedFlags };
}

function extractFlagsFromUsageString(usageStr) {
  const flags = new Set();
  const str = String(usageStr ?? '');
  for (const m of str.matchAll(/(?:^|[\s[|(])(--[a-z][a-z0-9-]*|-[a-zA-Z])(?=$|[\s\]|),=<>])/g)) {
    flags.add(m[1]);
  }
  return flags;
}

function extractFlagsHasCalls(jsSrc) {
  const found = new Set();
  for (const m of jsSrc.matchAll(/\bflags\.has\(\s*['"](--?[A-Za-z0-9-]+)['"]\s*\)/g)) {
    found.add(m[1]);
  }
  return found;
}

function extractDispatchedCommands(binSrc) {
  const dispatched = new Set();
  // Match switch (spec.name) or switch (cmd) cases
  for (const m of binSrc.matchAll(/\bcase\s+['"]([a-z0-9-]+)['"]\s*:/g)) {
    dispatched.add(m[1]);
  }
  // Match direct comparisons like cmd === 'help' or cmd === 'version'
  for (const m of binSrc.matchAll(/\bcmd\s*===\s*['"]([a-z0-9-]+)['"]/g)) {
    dispatched.add(m[1]);
  }
  return dispatched;
}

function extractCompletionValueSkipFlags({ pwsh, bash }) {
  const pwshFlags = new Set();
  for (const line of pwsh.split(/\r?\n/)) {
    // Count only token comparisons that select a required or optional value.
    if (!/^\s*if \(\$tok -eq .*\) \{ \$(?:skipNext|optionalValue) = \$true; continue \}$/.test(line)) continue;
    for (const match of line.matchAll(/\$tok -eq '(--?[\w-]+)'/g)) pwshFlags.add(match[1]);
  }

  // The first arm of the COMP_WORDS[i] switch consumes flag values.
  const bashCase = /^\s*case "\$\{COMP_WORDS\[i\]\}" in\r?\n[ \t]+([-\w|]+)\)/m.exec(bash);
  return { pwshFlags, bashFlags: new Set(bashCase ? bashCase[1].split('|') : []) };
}

/**
 * Parse a roff man(1) file (such as `man/hm.1`) to extract global options and per-command docs.
 *
 * @param {string} manText
 */
export function extractManMetadata(manText) {
  const unescaped = String(manText ?? '')
    .replace(/\r\n?/g, '\n')
    .replace(/\\-/g, '-')
    .replace(/\\&/g, '')
    .replace(/\\f[A-Z]/g, '');

  const lines = unescaped.split('\n');
  let section = '';
  const globalFlags = new Set();
  /** @type {Map<string, { usageLine: string, flags: Set<string>, aliases: string[] }>} */
  const commands = new Map();
  const allMentionedFlags = new Set();
  let currentCmd = null;

  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (line.startsWith('.SH ')) {
      section = line.slice(4).trim().toUpperCase();
      currentCmd = null;
      continue;
    }

    for (const m of line.matchAll(/(?:^|[\s[|(,;])(--[a-z][a-z0-9-]*|-[a-zA-Z])(?=$|[\s\]|),;=<>.:])/g)) {
      allMentionedFlags.add(m[1]);
    }

    if (section === 'GLOBAL OPTIONS') {
      const m = /^\.B\s+(--?[A-Za-z0-9-]+)$/.exec(line);
      if (m) globalFlags.add(m[1]);
    } else if (section === 'COMMANDS') {
      const cmdHeader = /^\.B\s+hm\s+([a-z][a-z0-9-]*)(.*)$/.exec(line);
      if (cmdHeader) {
        currentCmd = cmdHeader[1];
        const flags = extractFlagsFromUsageString(cmdHeader[2]);
        commands.set(currentCmd, { usageLine: line.slice(3).trim(), flags, aliases: [] });
        continue;
      }
      if (currentCmd && commands.has(currentCmd)) {
        const entry = commands.get(currentCmd);
        if (line.startsWith('Aliases:')) {
          entry.aliases = line
            .slice('Aliases:'.length)
            .split(',')
            .map((a) => a.trim())
            .filter(Boolean);
        } else if (line.startsWith('Options:')) {
          const optText = line.slice('Options:'.length);
          for (const m of optText.matchAll(/(?:^|[;,\s])(--[a-z][a-z0-9-]*|-[a-zA-Z])(?=\s*\(|$|[;,\s])/g)) {
            entry.flags.add(m[1]);
          }
        }
      }
    }
  }

  return { globalFlags, commands, allMentionedFlags };
}

/**
 * Parse live `hm --help` or `hm <cmd> --help` stdout to extract documented commands and flags.
 *
 * @param {string} helpText
 * @param {{ isRoot?: boolean }} [opts]
 */
export function extractHelpOutputMetadata(helpText, { isRoot = false } = {}) {
  const clean = String(helpText ?? '')
    .replace(ANSI_OSC_RE, '')
    .replace(ANSI_CSI_RE, '')
    .replace(ANSI_ESC_RE, '')
    .replace(/\r\n?/g, '\n');

  const lines = clean.split('\n');
  let section = '';
  const commands = new Set();
  const globalFlags = new Set();
  const optionFlags = new Set();
  const truncatedOptionFlags = new Set();
  const usageFlags = new Set();
  const allFlags = new Set();
  /** @type {Map<string, Set<string>>} */
  const perCommandUsageFlags = new Map();

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    if (/^(?:Usage|Commands|Aliases|Options|Global Options|Root Options|Environment|Examples|Docs & Issues):$/i.test(trimmed)) {
      section = trimmed.slice(0, -1).toLowerCase();
      continue;
    }

    // Root help lists subcommands under `Usage:` (flat layout) or under `Commands:` in indented workflow
    // groups (`  Core:`, `    hm status ...`); a group heading is not a section and matches nothing here.
    if (isRoot && (section === 'usage' || section === 'commands')) {
      const m = /^\s{2,}hm\s+([a-z][a-z0-9-]*)(?:\s|$)/.exec(rawLine);
      if (m) {
        const cmdName = m[1];
        commands.add(cmdName);
        const descSplit = rawLine.trim().split(/\s{2,}/);
        const usageChunk = descSplit[0] || '';
        const fSet = perCommandUsageFlags.get(cmdName) || new Set();
        for (const fl of extractFlagsFromUsageString(usageChunk)) {
          fSet.add(fl);
          allFlags.add(fl);
        }
        perCommandUsageFlags.set(cmdName, fSet);
      } else if (/^\s{2,}hm\s+--/.test(rawLine)) {
        const descSplit = rawLine.trim().split(/\s{2,}/);
        for (const fl of extractFlagsFromUsageString(descSplit[0] || '')) {
          globalFlags.add(fl);
          allFlags.add(fl);
        }
      }
      continue;
    }

    if (section === 'global options' || (isRoot && section === 'root options')) {
      const colMatch = /^\s{2}(.+?)\s{2,}/.exec(rawLine);
      const left = colMatch ? colMatch[1] : trimmed;
      for (const fl of extractFlagsFromUsageString(left)) {
        globalFlags.add(fl);
        allFlags.add(fl);
      }
      continue;
    }

    if (!isRoot && section === 'options') {
      const trunc = /^\s{2}(--[a-z][a-z0-9-]*(?:…|\.{3}))(?:\s|$)/.exec(rawLine);
      if (trunc) {
        truncatedOptionFlags.add(trunc[1]);
        continue;
      }
      const m = /^\s{2}(--[a-z][a-z0-9-]*|-[a-zA-Z])(?:\s|$)/.exec(rawLine);
      if (m) {
        optionFlags.add(m[1]);
        allFlags.add(m[1]);
      }
      continue;
    }

    if (!isRoot && section === 'usage') {
      for (const fl of extractFlagsFromUsageString(trimmed)) {
        usageFlags.add(fl);
        allFlags.add(fl);
      }
    }
  }

  return { commands, globalFlags, optionFlags, truncatedOptionFlags, usageFlags, allFlags, perCommandUsageFlags };
}

function tokenizeShellSegment(segment) {
  const tokens = [];
  let cur = '';
  let quote = null;
  for (let i = 0; i < segment.length; i++) {
    const ch = segment[i];
    if (quote) {
      if (ch === '\\' && quote === '"' && i + 1 < segment.length) {
        cur += segment[++i];
        continue;
      }
      if (ch === quote) {
        quote = null;
        continue;
      }
      cur += ch;
      continue;
    }
    if (ch === '#') break;
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (/\s/.test(ch)) {
      if (cur) {
        tokens.push(cur);
        cur = '';
      }
      continue;
    }
    cur += ch;
  }
  if (cur) tokens.push(cur);
  return tokens;
}

/**
 * Split a command line into shell segments on `&&`, `||`, `;`, and pipeline `|`.
 * A pipe is a pipeline only when it is unquoted, unescaped, outside brackets, and next to whitespace.
 * An escaped pipe (`\\|`, as Markdown tables need) and a tight alternation (`--a|--b`) stay literal.
 *
 * @param {string} text
 */
export function splitShellSegments(text) {
  const src = String(text ?? '');
  const segments = [];
  let cur = '';
  let quote = null;
  let depth = 0;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    if (ch === '\\' && src[i + 1] === '|' && quote !== "'") {
      cur += '|';
      i++;
      continue;
    }
    if (quote) {
      if (ch === quote) quote = null;
      cur += ch;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      cur += ch;
      continue;
    }
    if (ch === '[' || ch === '(' || ch === '<') depth++;
    else if ((ch === ']' || ch === ')' || ch === '>') && depth > 0) depth--;
    if (depth === 0) {
      const two = src.slice(i, i + 2);
      if (two === '&&' || two === '||') {
        segments.push(cur);
        cur = '';
        i++;
        continue;
      }
      if (ch === ';') {
        segments.push(cur);
        cur = '';
        continue;
      }
      if (ch === '|') {
        const prev = i === 0 ? ' ' : src[i - 1];
        const next = i + 1 >= src.length ? ' ' : src[i + 1];
        if (/\s/.test(prev) || /\s/.test(next)) {
          segments.push(cur);
          cur = '';
          continue;
        }
      }
    }
    cur += ch;
  }
  segments.push(cur);
  return segments.map((seg) => seg.trim()).filter(Boolean);
}

function parseHmInvocationTokens(tokens, { sourceFile, line, raw }) {
  // Strip leading env assignments (KEY=VAL)
  let start = 0;
  while (start < tokens.length && /^[A-Z_][A-Z0-9_]*=/.test(tokens[start])) {
    start++;
  }
  const slice = tokens.slice(start);
  if (slice.length === 0) return null;

  let cmdIdx = -1;
  if (slice[0] === 'hm' || slice[0] === 'harness-mgr') {
    cmdIdx = 1;
  } else if (slice[0] === 'npx' && slice[1] === 'harness-mgr') {
    cmdIdx = 2;
  } else {
    return null;
  }

  const rest = slice.slice(cmdIdx);
  if (rest.length === 0) {
    return { sourceFile, line, raw, command: null, flags: [], tokens: rest };
  }

  // Ignore non-command prose like "hm v2.9.1" or "hm 1" or "hm`s"
  if (/^v\d+\.\d+/.test(rest[0]) || /^\d+$/.test(rest[0])) {
    return null;
  }

  // Extract flags and first non-flag subcommand token (skipping values of known value flags)
  const VALUE_FLAGS = new Set([
    '--theme', '--limit', '--timeout', '--diff', '--category', '--feed', '--note', '--action', '--cwd', '--format', '--scope',
    '--title', '--description', '--save', '--output', '-o', '--url', '--token-env', '--token-file', '--ca', '--pid', '--session', '--session-file',
    '--cols', '--rows', '--out', '--actions', '--thresholds', '--scenario', '--remote-listen', '--remote-tls-cert', '--remote-tls-key', '--remote-ttl', '--tab', '--modal', '--text',
'--source', '--targets', '--on-drift', '--strategy', '--days', '--repo', '--show', '--preset', '--segments', '--globs', '--paths',
  ]);

  let command = null;
  const flags = [];
  let skipNext = false;

  for (let i = 0; i < rest.length; i++) {
    const tok = rest[i];
    if (skipNext) {
      skipNext = false;
      continue;
    }
    if (tok === '--') break;
    // Strip wrapping brackets like [--json] or [-n|--dry-run] or (--open|--gh)
    const stripped = tok.replace(/^[([`]+|[)\]`.,;:]+$/g, '');
    if (!stripped) continue;

    // Handle alternation tokens like [--dry-run|-n] or --desktop|--no-desktop
    if (stripped.includes('|') && stripped.includes('-')) {
      for (const alt of stripped.split('|')) {
        const cleanAlt = alt.replace(/^[([<`]+|[)\]>`.,;:]+$/g, '');
        if (/^--[a-z][a-z0-9-]*$/.test(cleanAlt) || /^-[a-zA-Z]$/.test(cleanAlt)) {
          flags.push(cleanAlt);
        }
      }
      continue;
    }

    if (stripped.startsWith('--')) {
      const eq = stripped.indexOf('=');
      const flagName = eq !== -1 ? stripped.slice(0, eq) : stripped;
      if (/^--[a-z][a-z0-9-]*$/.test(flagName)) {
        flags.push(flagName);
        if (eq === -1 && VALUE_FLAGS.has(flagName)) {
          skipNext = true;
        }
      }
      continue;
    }
    if (/^-[a-zA-Z]$/.test(stripped)) {
      flags.push(stripped);
      if (VALUE_FLAGS.has(stripped)) {
        skipNext = true;
      }
      continue;
    }
    if (!command) {
      // Ignore placeholders like <cmd>, [subcommand], <command>
      if (/^[<[].*[>\]]$/.test(stripped) || stripped.startsWith('$') || stripped.includes('/')) {
        return null;
      }
      if (/^[a-z][a-z0-9-]*$/.test(stripped)) {
        command = stripped;
      } else {
        return null;
      }
    }
  }

  return { sourceFile, line, raw, command, flags, tokens: rest };
}

/**
 * Extract `hm ...` and `npx harness-mgr ...` CLI invocations from Markdown documentation.
 *
 * @param {string} mdText
 * @param {string} [sourceFile]
 */
export function extractReadmeInvocations(mdText, sourceFile = 'README.md') {
  const lines = String(mdText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const invocations = [];
  let inFence = false;
  let fenceLang = '';
  const SHELL_FENCE_LANGS = new Set(['', 'bash', 'sh', 'zsh', 'shell', 'powershell', 'pwsh', 'console']);

  for (let idx = 0; idx < lines.length; idx++) {
    const lineNum = idx + 1;
    const rawLine = lines[idx];
    const trimmed = rawLine.trim();

    const fenceMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
    if (fenceMatch) {
      if (!inFence) {
        inFence = true;
        fenceLang = fenceMatch[2].trim().toLowerCase().split(/\s+/)[0] || '';
      } else {
        inFence = false;
        fenceLang = '';
      }
      continue;
    }

    if (inFence) {
      if (!SHELL_FENCE_LANGS.has(fenceLang)) continue;
      if (!trimmed || trimmed.startsWith('#')) continue;
      // Split on shell command separators (outside simple cases)
      const segments = splitShellSegments(trimmed);
      for (const seg of segments) {
        const cleanSeg = seg.replace(/^\$\s+/, '').trim();
        if (!cleanSeg) continue;
        const tokens = tokenizeShellSegment(cleanSeg);
        const parsed = parseHmInvocationTokens(tokens, { sourceFile, line: lineNum, raw: cleanSeg });
        if (parsed) invocations.push(parsed);
      }
      continue;
    }

    // Outside code fences: inspect inline backtick spans `hm ...`
    for (const m of rawLine.matchAll(/`([^`\n]+)`/g)) {
      const span = m[1].trim();
      if (!/(?:^|\s)(?:hm|npx\s+harness-mgr)(?:\s|$)/.test(span)) continue;
      // Skip man page references (`man hm`), PowerShell commands (`Get-Command hm`), `which -a hm`, paths
      if (/^(?:man|which|Get-Command|npm|brew|git|cat|rm)\b/i.test(span)) continue;
      const segments = splitShellSegments(span);
      for (const seg of segments) {
        const tokens = tokenizeShellSegment(seg.trim());
        const parsed = parseHmInvocationTokens(tokens, { sourceFile, line: lineNum, raw: span });
        if (parsed) invocations.push(parsed);
      }
    }
  }

  return invocations;
}

/**
 * Statically extract CLI metadata from repository source files (usable on real repo or synthetic fixtures).
 *
 * @param {string} [repoRoot]
 */
export function extractCliMetadataFromSource(repoRoot = DEFAULT_REPO_ROOT) {
  /** @type {Array<{ input: string, reason: string }>} */
  const inputErrors = [];
  const readOpt = (rel) => {
    const abs = path.join(repoRoot, rel);
    try {
      return fs.readFileSync(abs, 'utf8');
    } catch {
      return null;
    }
  };
  const readRequired = (rel) => {
    try {
      return fs.readFileSync(path.join(repoRoot, rel), 'utf8');
    } catch (err) {
      inputErrors.push({ input: rel, reason: `Required input "${rel}" is missing or unreadable (${err?.code || 'read error'})` });
      return '';
    }
  };

  let rootIsDir = false;
  try {
    rootIsDir = fs.statSync(repoRoot).isDirectory();
  } catch {
    rootIsDir = false;
  }
  if (!rootIsDir) {
    inputErrors.push({ input: '--repo-root', reason: 'Repository root is missing, unreadable, or not a directory' });
  }

  const errorsBeforeShared = inputErrors.length;
  const sharedFacadeSrc = rootIsDir ? readRequired('src/cli/shared.js') : '';
  const sharedSubDir = path.join(repoRoot, 'src', 'cli', 'shared');
  const sharedSubFiles =
    rootIsDir && fs.existsSync(sharedSubDir)
      ? fs
          .readdirSync(sharedSubDir, { withFileTypes: true })
          .filter((entry) => entry.isFile() && entry.name.endsWith('.js'))
          .map((entry) => entry.name)
          .sort((a, b) => a.localeCompare(b))
      : [];
  const sharedParts = [sharedFacadeSrc, ...sharedSubFiles.map((name) => readOpt(`src/cli/shared/${name}`) || '')];
  const sharedSrc = sharedParts.join('\n');
  // Older checkouts keep both the parser and command specs in shared.js.
  const tokens = tokenizeJs(sharedFacadeSrc);
  const hasSeparateSpecs = tokens.some((token, index) =>
    token.type === 'string' && token.value === './command-specs.js' &&
    tokens[index - 1]?.type === 'ident' && tokens[index - 1].value === 'from'
  );
  const specFile = hasSeparateSpecs ? 'src/cli/command-specs.js' : 'src/cli/shared.js';
  const specSrc = specFile === 'src/cli/shared.js' ? sharedSrc : readRequired(specFile);
  const sharedReadOk = rootIsDir && inputErrors.length === errorsBeforeShared;
  const binSrc = rootIsDir ? readRequired('bin/hm.js') : '';
  const manSrc = readOpt('man/hm.1') || '';
  const readmeSrc = readOpt('README.md') || '';
  const cliRefSrc = readOpt('docs/cli-reference.md');

  const globalFlagsBlock = extractExportedBlock(specSrc, /export\s+const\s+GLOBAL_FLAGS\s*=\s*\[/, '[', ']');
  const globalFlags = globalFlagsBlock ? extractStringLiterals(globalFlagsBlock) : [];

  const rootAllowedBlock = extractExportedBlock(
    sharedSrc,
    /export\s+const\s+ROOT_ALLOWED_FLAGS\s*=\s*new\s+Set\(\[/,
    '[',
    ']'
  );
  const rootExtraFlags = rootAllowedBlock ? extractStringLiterals(rootAllowedBlock) : [];
  const rootAllowedFlags = [...new Set([...globalFlags, ...rootExtraFlags])];

  const commandSpecs = extractCommandSpecsFromSource(specSrc);
  // Checked after every successful read: an empty (0-byte) file is a successful read with zero specs.
  if (sharedReadOk && commandSpecs.length === 0) {
    inputErrors.push({
      input: specFile,
      reason: `No command specs found in "${specFile}" (COMMAND_SPECS / COMMAND_HELP yielded zero entries)`,
    });
  }
  const flagDescriptions = extractFlagDescriptionKeys(specSrc);
  const { valueFlags, parsedFlags } = extractValueFlagsFromParser(sharedSrc, specSrc);
  const dispatchedCommands = extractDispatchedCommands(`${binSrc}\n${readOpt('src/cli/dispatch.js') ?? ''}`);

  /** @type {Map<string, Set<string>>} */
  const implementedFlagsByFile = new Map();
  if (binSrc) {
    implementedFlagsByFile.set('bin/hm.js', extractFlagsHasCalls(binSrc));
  }
  const cliDir = path.join(repoRoot, 'src', 'cli');
  if (fs.existsSync(cliDir)) {
    for (const entry of fs.readdirSync(cliDir, { withFileTypes: true })) {
      if (!entry.isFile() || !entry.name.endsWith('.js')) continue;
      const rel = `src/cli/${entry.name}`;
      const src = readOpt(rel) || '';
      implementedFlagsByFile.set(rel, extractFlagsHasCalls(src));
    }
  }
  for (const name of sharedSubFiles) {
    const rel = `src/cli/shared/${name}`;
    const src = readOpt(rel) || '';
    implementedFlagsByFile.set(rel, extractFlagsHasCalls(src));
  }

  const man = extractManMetadata(manSrc);
  const readmeInvocations = extractReadmeInvocations(readmeSrc, 'README.md');
  const cliRefInvocations = cliRefSrc ? extractReadmeInvocations(cliRefSrc, 'docs/cli-reference.md') : [];

  return {
    repoRoot,
    inputErrors,
    globalFlags,
    rootAllowedFlags,
    commandSpecs,
    flagDescriptions,
    valueFlags,
    parsedFlags,
    dispatchedCommands,
    implementedFlagsByFile,
    man,
    readmeInvocations,
    cliRefInvocations,
    hasMan: Boolean(manSrc),
    hasReadme: Boolean(readmeSrc),
  };
}

/**
 * Evaluate all implementation-vs-docs parity checks and return structured checks & findings.
 *
 * @param {{
 *   repoRoot?: string,
 *   liveRootHelp?: string | null,
 *   liveHelpByCmd?: Map<string, string> | Record<string, string> | null,
 *   liveCompletions?: { pwsh?: string, bash?: string, zsh?: string, fish?: string } | null,
 * }} [options]
 */
/**
 * Parse the top-level subcommand candidates that a generated completion script offers.
 * Returns null when the shell is unknown or the script has no candidate list.
 *
 * @param {string} shell
 * @param {string} scriptText
 * @returns {Set<string> | null}
 */
export function extractCompletionTopLevelCommands(shell, scriptText) {
  const lines = String(scriptText ?? '').replace(/\r\n?/g, '\n').split('\n');
  const collectBlock = (openRe, closeRe, entryRe) => {
    const start = lines.findIndex((l) => openRe.test(l));
    if (start === -1) return null;
    const names = new Set();
    for (let i = start + 1; i < lines.length; i++) {
      if (closeRe.test(lines[i])) return names;
      const m = entryRe.exec(lines[i]);
      if (m) names.add(m[1]);
    }
    return null; // unterminated list
  };
  if (shell === 'pwsh' || shell === 'powershell') {
    return collectBlock(/^\s*\$subcommands\s*=\s*(?:\[ordered\])?@\{\s*$/, /^\s*\}\s*$/, /^\s*'([^']+)'\s*=/);
  }
  if (shell === 'zsh') {
    return collectBlock(/^\s*commands=\(\s*$/, /^\s*\)\s*$/, /^\s*'([^':]+):/);
  }
  if (shell === 'bash') {
    for (const line of lines) {
      const m = /^\s*(?:local\s+)?commands=(["'])([^"']*)\1\s*$/.exec(line);
      if (m) return new Set(m[2].split(/\s+/).filter(Boolean));
    }
    return null;
  }
  if (shell === 'fish') {
    const names = new Set();
    for (const line of lines) {
      if (!/^\s*complete\b/.test(line) || !/__fish_use_subcommand|__hm_no_command/.test(line)) continue;
      const m = /\s-a\s+(?:(["'])([^"']*)\1|(\S+))/.exec(line);
      if (m) for (const n of (m[2] ?? m[3]).split(/\s+/).filter(Boolean)) names.add(n);
    }
    return names.size > 0 ? names : null;
  }
  return null;
}

export function runParityChecks(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const meta = extractCliMetadataFromSource(repoRoot);
  const checks = [];
  const findings = [];

  const record = ({ id, category = 'parity', command = 'global', option = '', rule, status, message, excerpt = '' }) => {
    const fingerprint = computeFindingFingerprint({ category, command, option, rule });
    const entry = {
      id,
      category,
      command,
      option,
      rule,
      status,
      message,
      excerpt: excerpt ? redactExcerpt(excerpt, { repoRoot }) : '',
      fingerprint,
    };
    checks.push(entry);
    if (status === 'fail') {
      findings.push(entry);
    }
  };

  // 0. Required inputs: a missing repo root, source file, or empty spec list is a failure, never "0 checks, all passed"
  for (const ie of meta.inputErrors) {
    record({
      id: `parity:required-input:${ie.input}`,
      command: 'inputs',
      option: ie.input,
      rule: 'required-input',
      status: 'fail',
      message: ie.reason,
    });
  }

  const specByName = new Map();
  const specByAlias = new Map();
  for (const spec of meta.commandSpecs) {
    specByName.set(spec.name, spec);
    specByAlias.set(spec.name, spec);
    for (const al of spec.aliases) {
      specByAlias.set(al, spec);
    }
  }

  const globalFlagSet = new Set(meta.globalFlags);
  const rootAllowedSet = new Set(meta.rootAllowedFlags);
  const allRegisteredFlags = new Set([...globalFlagSet, ...rootAllowedSet]);
  for (const spec of meta.commandSpecs) {
    for (const f of spec.allowedFlags) allRegisteredFlags.add(f);
  }

  // 1a. Every subcommand in COMMAND_SPECS is dispatched by the CLI (and vice versa)
  for (const spec of meta.commandSpecs) {
    const isDispatched = meta.dispatchedCommands.has(spec.name);
    record({
      id: `parity:dispatch:${spec.name}`,
      command: spec.name,
      rule: 'command-dispatched-by-bin',
      status: isDispatched ? 'pass' : 'fail',
      message: isDispatched
        ? `Subcommand "${spec.name}" is dispatched by src/cli/dispatch.js`
        : `Subcommand "${spec.name}" is in COMMAND_SPECS but NOT dispatched by src/cli/dispatch.js`,
    });
  }
  for (const dispatched of meta.dispatchedCommands) {
    if (!specByName.has(dispatched)) {
      record({
        id: `parity:dispatch-orphan:${dispatched}`,
        command: dispatched,
        rule: 'dispatched-command-in-specs',
        status: 'fail',
        message: `Subcommand "${dispatched}" is dispatched by src/cli/dispatch.js but missing from COMMAND_SPECS`,
      });
    }
  }

  // 1a (cont): Subcommands in man/hm.1
  if (meta.hasMan) {
    for (const spec of meta.commandSpecs) {
      const inMan = meta.man.commands.has(spec.name);
      record({
        id: `parity:man-command:${spec.name}`,
        command: spec.name,
        rule: 'command-in-manpage',
        status: inMan ? 'pass' : 'fail',
        message: inMan
          ? `Subcommand "${spec.name}" is documented in man/hm.1`
          : `Subcommand "${spec.name}" is missing from man/hm.1 COMMANDS section`,
      });
    }
  }

  // 1a (cont): Subcommands in live completions (pwsh, bash, zsh)
  if (options.liveCompletions) {
    for (const [shell, scriptText] of Object.entries(options.liveCompletions)) {
      if (typeof scriptText !== 'string' || !scriptText) continue;
      // Only the shell's own top-level candidate list counts; a name elsewhere in the script does not.
      const candidates = extractCompletionTopLevelCommands(shell, scriptText);
      record({
        id: `parity:completion-command-list:${shell}`,
        command: 'completion',
        option: shell,
        rule: 'completion-command-list-parsed',
        status: candidates ? 'pass' : 'fail',
        message: candidates
          ? `Parsed ${candidates.size} top-level subcommand candidate(s) from ${shell} completion`
          : `Could not find the top-level subcommand candidate list in ${shell} completion output`,
      });
      if (!candidates) continue;
      for (const spec of meta.commandSpecs) {
        const present = candidates.has(spec.name);
        record({
          id: `parity:completion-command:${shell}:${spec.name}`,
          command: spec.name,
          option: shell,
          rule: 'command-in-shell-completion',
          status: present ? 'pass' : 'fail',
          message: present
            ? `Subcommand "${spec.name}" is a top-level candidate in ${shell} completion`
            : `Subcommand "${spec.name}" is missing from the ${shell} completion top-level candidate list`,
        });
      }
    }
  }

  // 1a (cont): Live root `hm --help` contains every canonical subcommand
  const liveRootParsed = options.liveRootHelp
    ? extractHelpOutputMetadata(options.liveRootHelp, { isRoot: true })
    : null;
  if (liveRootParsed) {
    for (const spec of meta.commandSpecs) {
      const inRootHelp = liveRootParsed.commands.has(spec.name);
      record({
        id: `parity:root-help-command:${spec.name}`,
        command: spec.name,
        rule: 'command-in-root-help',
        status: inRootHelp ? 'pass' : 'fail',
        message: inRootHelp
          ? `Subcommand "${spec.name}" appears in hm --help`
          : `Subcommand "${spec.name}" is in COMMAND_SPECS but missing from hm --help Usage`,
      });
    }

    // Check every flag documented in root `hm --help` is recognized
    for (const flag of liveRootParsed.globalFlags) {
      // Root help may only document root flags; a subcommand-only flag here is drift.
      const recognized = rootAllowedSet.has(flag);
      record({
        id: `parity:root-help-flag:${flag}`,
        command: 'root',
        option: flag,
        rule: 'root-help-flag-recognized',
        status: recognized ? 'pass' : 'fail',
        message: recognized
          ? `Root --help global flag "${flag}" is recognized`
          : `Root --help documents flag "${flag}" which is NOT in GLOBAL_FLAGS/ROOT_ALLOWED_FLAGS`,
      });
    }
    for (const [cmdName, flagSet] of liveRootParsed.perCommandUsageFlags.entries()) {
      const spec = specByAlias.get(cmdName);
      if (!spec) continue;
      const allowedForCmd = new Set([...globalFlagSet, ...spec.allowedFlags]);
      for (const fl of flagSet) {
        const recognized = allowedForCmd.has(fl);
        record({
          id: `parity:root-help-cmd-flag:${cmdName}:${fl}`,
          command: cmdName,
          option: fl,
          rule: 'root-help-cmd-flag-recognized',
          status: recognized ? 'pass' : 'fail',
          message: recognized
            ? `Root --help flag "${fl}" for "${cmdName}" is accepted`
            : `Root --help documents "${fl}" on "hm ${cmdName}" but "${fl}" is NOT in allowedFlags/GLOBAL_FLAGS`,
        });
      }
    }

    // Check every GLOBAL_FLAGS entry is documented in root `hm --help`
    for (const gf of meta.globalFlags) {
      const inRootHelp = liveRootParsed.globalFlags.has(gf);
      record({
        id: `parity:global-flag-in-root-help:${gf}`,
        command: 'root',
        option: gf,
        rule: 'global-flag-documented-in-root-help',
        status: inRootHelp ? 'pass' : 'fail',
        message: inRootHelp
          ? `Global flag "${gf}" is documented in hm --help`
          : `Global flag "${gf}" is in GLOBAL_FLAGS but missing from hm --help`,
      });
    }
  }

  // 1b. Every flag in `hm <cmd> --help` is recognized, and every spec.allowedFlags matches usage & man
  const liveHelpMap =
    options.liveHelpByCmd instanceof Map
      ? options.liveHelpByCmd
      : options.liveHelpByCmd && typeof options.liveHelpByCmd === 'object'
        ? new Map(Object.entries(options.liveHelpByCmd))
        : new Map();

  for (const spec of meta.commandSpecs) {
    const allowedSet = new Set([...globalFlagSet, ...spec.allowedFlags]);
    const usageFlags = extractFlagsFromUsageString(spec.usage);

    // Check usage string flags are in allowedFlags/GLOBAL_FLAGS
    for (const uf of usageFlags) {
      const ok = allowedSet.has(uf);
      record({
        id: `parity:usage-flag-allowed:${spec.name}:${uf}`,
        command: spec.name,
        option: uf,
        rule: 'spec-usage-flag-in-allowed',
        status: ok ? 'pass' : 'fail',
        message: ok
          ? `Usage flag "${uf}" for "${spec.name}" is in allowedFlags`
          : `COMMAND_SPECS["${spec.name}"].usage documents "${uf}" which is NOT in allowedFlags/GLOBAL_FLAGS`,
      });
    }

    // Check allowedFlags appear in man/hm.1 for that command
    if (meta.hasMan && meta.man.commands.has(spec.name)) {
      const manCmd = meta.man.commands.get(spec.name);
      for (const af of spec.allowedFlags) {
        const inMan = manCmd.flags.has(af) || meta.man.globalFlags.has(af);
        record({
          id: `parity:man-cmd-flag:${spec.name}:${af}`,
          command: spec.name,
          option: af,
          rule: 'allowed-flag-in-manpage',
          status: inMan ? 'pass' : 'fail',
          message: inMan
            ? `Flag "${af}" for "${spec.name}" is documented in man/hm.1`
            : `Flag "${af}" in COMMAND_SPECS["${spec.name}"].allowedFlags is missing from man/hm.1`,
        });
      }
    }

    // Live `hm <cmd> --help` cross-check
    const liveText = liveHelpMap.get(spec.name);
    if (typeof liveText === 'string' && liveText.trim()) {
      const firstNonEmpty = liveText
        .replace(ANSI_OSC_RE, '')
        .replace(ANSI_CSI_RE, '')
        .replace(ANSI_ESC_RE, '')
        .split(/\r?\n/)
        .map((l) => l.trim())
        .find(Boolean) || '';

      if (!firstNonEmpty.startsWith(`hm ${spec.name}`)) {
        record({
          id: `parity:cmd-help-scoped:${spec.name}`,
          command: spec.name,
          option: '--help',
          rule: 'cmd-help-scoped',
          status: 'fail',
          message: `"hm ${spec.name} --help" printed root/general help instead of scoped help for "hm ${spec.name}"`,
          excerpt: firstNonEmpty,
        });
      } else {
        const parsedHelp = extractHelpOutputMetadata(liveText, { isRoot: false });
        for (const tf of parsedHelp.truncatedOptionFlags) {
          record({
            id: `parity:cmd-help-flag-truncated:${spec.name}:${tf}`,
            command: spec.name,
            option: tf,
            rule: 'cmd-help-flag-truncated',
            status: 'fail',
            message: `Option flag "${tf}" is truncated in "hm ${spec.name} --help" output (column width too narrow)`,
          });
        }
        for (const hf of [...parsedHelp.usageFlags, ...parsedHelp.optionFlags, ...parsedHelp.globalFlags]) {
          const recognized = allowedSet.has(hf);
          record({
            id: `parity:cmd-help-flag-recognized:${spec.name}:${hf}`,
            command: spec.name,
            option: hf,
            rule: 'cmd-help-flag-recognized',
            status: recognized ? 'pass' : 'fail',
            message: recognized
              ? `Flag "${hf}" in "hm ${spec.name} --help" is accepted`
              : `Flag "${hf}" is documented in "hm ${spec.name} --help" but rejected by validateFlagsForSpec`,
          });
        }
      }
    }
  }

  // Check the Global Options section of EVERY captured `hm <cmd> --help`, in command-name order
  for (const [cmdName, cmdText] of [...liveHelpMap.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    if (typeof cmdText !== 'string' || !cmdText.trim()) continue;
    const parsedCmdHelp = extractHelpOutputMetadata(cmdText, { isRoot: false });
    for (const gf of meta.globalFlags) {
      const inCmdHelp = parsedCmdHelp.globalFlags.has(gf);
      record({
        id: `parity:global-flag-in-cmd-help:${cmdName}:${gf}`,
        command: cmdName,
        option: gf,
        rule: 'global-flag-documented-in-cmd-help',
        status: inCmdHelp ? 'pass' : 'fail',
        message: inCmdHelp
          ? `Global flag "${gf}" is listed in "hm ${cmdName} --help" Global Options`
          : `Global flag "${gf}" is in GLOBAL_FLAGS but omitted from "hm ${cmdName} --help" Global Options`,
      });
    }
  }

  // Check FLAG_DESCRIPTIONS coverage
  for (const fl of allRegisteredFlags) {
    const hasDesc = meta.flagDescriptions.has(fl);
    record({
      id: `parity:flag-description:${fl}`,
      command: 'global',
      option: fl,
      rule: 'registered-flag-has-description',
      status: hasDesc ? 'pass' : 'fail',
      message: hasDesc
        ? `Flag "${fl}" has a FLAG_DESCRIPTIONS entry`
        : `Flag "${fl}" is registered in GLOBAL_FLAGS/ROOT_ALLOWED_FLAGS/allowedFlags but missing from FLAG_DESCRIPTIONS`,
    });
  }

  // Check man/hm.1 GLOBAL OPTIONS covers GLOBAL_FLAGS
  if (meta.hasMan) {
    for (const gf of meta.globalFlags) {
      const inManGlobal = meta.man.globalFlags.has(gf);
      record({
        id: `parity:man-global-flag:${gf}`,
        command: 'global',
        option: gf,
        rule: 'global-flag-in-manpage',
        status: inManGlobal ? 'pass' : 'fail',
        message: inManGlobal
          ? `Global flag "${gf}" is in man/hm.1 GLOBAL OPTIONS`
          : `Global flag "${gf}" is missing from man/hm.1 GLOBAL OPTIONS`,
      });
    }
    // Check root-only flags (e.g. --remote-control, --remote-http...) in man/hm.1
    for (const rf of meta.rootAllowedFlags) {
      if (globalFlagSet.has(rf)) continue;
      const inMan = meta.man.allMentionedFlags.has(rf);
      record({
        id: `parity:man-root-flag:${rf}`,
        command: 'root',
        option: rf,
        rule: 'root-flag-in-manpage',
        status: inMan ? 'pass' : 'fail',
        message: inMan
          ? `Root flag "${rf}" is documented in man/hm.1`
          : `Root flag "${rf}" in ROOT_ALLOWED_FLAGS is NOT documented in man/hm.1`,
      });
    }
  }

  // 1c. Every implemented flag in bin/hm.js and src/cli/*.js is registered & documented
  /** @type {Map<string, string[]>} */
  const implFlagFiles = new Map();
  for (const [relFile, fSet] of meta.implementedFlagsByFile.entries()) {
    for (const fl of fSet) {
      const arr = implFlagFiles.get(fl) || [];
      arr.push(relFile);
      implFlagFiles.set(fl, arr);
    }
  }
  for (const [fl, files] of [...implFlagFiles.entries()].sort((a, b) => a[0].localeCompare(b[0]))) {
    const isRegistered = allRegisteredFlags.has(fl);
    const inMan = !meta.hasMan || meta.man.allMentionedFlags.has(fl);
    const ok = isRegistered && inMan;
    record({
      id: `parity:implemented-flag:${fl}`,
      command: 'implementation',
      option: fl,
      rule: 'implemented-flag-documented',
      status: ok ? 'pass' : 'fail',
      message: ok
        ? `Implemented flag "${fl}" (${files.join(', ')}) is registered and documented`
        : !isRegistered
          ? `Implemented flag "${fl}" referenced in ${files.join(', ')} is NOT registered in GLOBAL_FLAGS/ROOT_ALLOWED_FLAGS/COMMAND_SPECS (undocumented/unaccepted flag)`
          : `Implemented flag "${fl}" referenced in ${files.join(', ')} is NOT documented in man/hm.1`,
      excerpt: `Referenced in: ${files.join(', ')}`,
    });
  }

  // Completion value-flag parity (pwsh & bash skip-next lists vs parseCliArgs)
  if (options.liveCompletions?.pwsh && options.liveCompletions?.bash) {
    const { pwshFlags, bashFlags } = extractCompletionValueSkipFlags(options.liveCompletions);
    for (const vf of [...meta.valueFlags].sort()) {
      const inPwsh = pwshFlags.has(vf);
      const inBash = bashFlags.has(vf);
      record({
        id: `parity:completion-value-flag:${vf}`,
        command: 'completion',
        option: vf,
        rule: 'value-flag-in-completion-skip-list',
        status: inPwsh && inBash ? 'pass' : 'fail',
        message:
          inPwsh && inBash
            ? `Value-taking flag "${vf}" is tracked in pwsh and bash completion skip lists`
            : `Value-taking flag "${vf}" from parseCliArgs() is missing from ${[!inPwsh ? 'pwsh' : '', !inBash ? 'bash' : ''].filter(Boolean).join(' & ')} completion skip list`,
      });
    }
  }

  // 1d. README.md (and docs/cli-reference.md) hm invocation parity
  const docInvocations = [...meta.readmeInvocations, ...meta.cliRefInvocations];
  for (let i = 0; i < docInvocations.length; i++) {
    const inv = docInvocations[i];
    if (inv.command === null) {
      // Bare `hm [flags]` invocation
      for (const fl of inv.flags) {
        const ok = rootAllowedSet.has(fl);
        record({
          id: `parity:doc-root-flag:${inv.sourceFile}:${inv.line}:${fl}`,
          command: 'root',
          option: fl,
          rule: 'doc-example-flag-valid',
          status: ok ? 'pass' : 'fail',
          message: ok
            ? `${inv.sourceFile}:${inv.line} root flag "${fl}" is valid`
            : `${inv.sourceFile}:${inv.line} documents bare "hm ${fl}" but "${fl}" is not in ROOT_ALLOWED_FLAGS`,
          excerpt: `${inv.sourceFile}:${inv.line}: ${inv.raw}`,
        });
      }
      continue;
    }

    const spec = specByAlias.get(inv.command);
    if (!spec) {
      record({
        id: `parity:doc-cmd:${inv.sourceFile}:${inv.line}:${inv.command}`,
        command: inv.command,
        rule: 'doc-example-command-valid',
        status: 'fail',
        message: `${inv.sourceFile}:${inv.line} references unknown subcommand "hm ${inv.command}"`,
        excerpt: `${inv.sourceFile}:${inv.line}: ${inv.raw}`,
      });
      continue;
    }

    record({
      id: `parity:doc-cmd:${inv.sourceFile}:${inv.line}:${inv.command}:${i}`,
      command: spec.name,
      rule: 'doc-example-command-valid',
      status: 'pass',
      message: `${inv.sourceFile}:${inv.line} references valid subcommand "${inv.command}"`,
    });

    const allowedForCmd = new Set([...globalFlagSet, ...spec.allowedFlags]);
    for (const fl of inv.flags) {
      const ok = allowedForCmd.has(fl);
      record({
        id: `parity:doc-flag:${inv.sourceFile}:${inv.line}:${spec.name}:${fl}`,
        command: spec.name,
        option: fl,
        rule: 'doc-example-flag-valid',
        status: ok ? 'pass' : 'fail',
        message: ok
          ? `${inv.sourceFile}:${inv.line} flag "${fl}" is valid for "hm ${spec.name}"`
          : `${inv.sourceFile}:${inv.line} documents unsupported flag "${fl}" for "hm ${spec.name}"`,
        excerpt: `${inv.sourceFile}:${inv.line}: ${inv.raw}`,
      });
    }
  }

  return {
    meta: {
      commandCount: meta.commandSpecs.length,
      globalFlagCount: meta.globalFlags.length,
      implementedFlagCount: implFlagFiles.size,
      docInvocationCount: docInvocations.length,
    },
    checks,
    findings,
  };
}

// ============================================================================
// Pillar 2: Sandbox-Isolated Execution Matrix
// ============================================================================

// `sysRoot` is the authoritative Windows system root, never the inherited `SystemRoot`.
function buildMinimalPath(binDir, platform = process.platform, sysRoot = '') {
  const dirs = [binDir];
  if (platform === 'win32') {
    if (sysRoot) dirs.push(path.win32.join(sysRoot, 'System32'));
  } else {
    dirs.push('/usr/bin', '/bin');
  }
  return [...new Set(dirs.filter(Boolean))].join(platform === 'win32' ? path.win32.delimiter : path.delimiter);
}

// `node` is the only executable in the sandbox bin dir, so the directory that holds the real node binary
// (where host harnesses such as `claude` / `codex` are often installed) never reaches the child's PATH.
function writeNodeShim(binDir) {
  fs.mkdirSync(binDir, { recursive: true });
  try {
    if (process.platform === 'win32') {
      fs.writeFileSync(path.join(binDir, 'node.cmd'), `@"${process.execPath}" %*\r\n`, 'utf8');
    } else {
      fs.symlinkSync(process.execPath, path.join(binDir, 'node'));
    }
  } catch {
    // The matrix spawns node by absolute path; the shim only serves children that look `node` up on PATH.
  }
}

const ACTIVE_CHILDREN = new Set();
const ACTIVE_SANDBOXES = new Set();

/**
 * List every live descendant of `rootPid` from one `ps` snapshot. A descendant that left the child's
 * process group (a detached grandchild) is still found here while its parent chain is alive.
 *
 * @param {number} rootPid
 * @param {{ platform?: string, psOutput?: string, psExe?: string | null, spawnSyncFn?: Function }} [deps]
 * @returns {Array<{ pid: number, pgid: number, start?: string }>}
 */
const TRUSTED_PS_PATHS = ['/bin/ps', '/usr/bin/ps'];

/**
 * Absolute path of the system `ps`, never a PATH lookup (an npm-local `ps` must not decide what is killed).
 *
 * @param {{ isFile?: (p: string) => boolean }} [deps]
 */
export function resolveTrustedPsExe(deps = {}) {
  const isFile =
    deps.isFile ||
    ((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
  return TRUSTED_PS_PATHS.find((p) => isFile(p)) || null;
}

/**
 * Read and parse the process table. `lstart` (the start time) identifies a process across pid reuse.
 *
 * @param {{ platform?: string, psOutput?: string, psExe?: string | null, spawnSyncFn?: Function }} [deps]
 * @returns {Array<{ pid: number, ppid: number, pgid: number, start?: string }>}
 */
function readProcessTable(deps = {}) {
  const platform = deps.platform || process.platform;
  let table = deps.psOutput;
  if (table === undefined) {
    if (platform === 'win32' || platform !== process.platform) return [];
    const psExe = deps.psExe === undefined ? resolveTrustedPsExe() : deps.psExe;
    const res = psExe
      ? (deps.spawnSyncFn || spawnSync)(psExe, ['-A', '-o', 'pid=,ppid=,pgid=,lstart='], {
          encoding: 'utf8',
          shell: false,
          timeout: 5000,
          maxBuffer: 16 * 1024 * 1024,
        })
      : null;
    table = res && res.status === 0 ? String(res.stdout || '') : '';
  }
  const rows = [];
  for (const line of table.split('\n')) {
    const m = /^\s*(\d+)\s+(\d+)\s+(\d+)(?:\s+(\S.*?))?\s*$/.exec(line);
    if (!m) continue;
    const row = { pid: Number(m[1]), ppid: Number(m[2]), pgid: Number(m[3]) };
    if (m[4]) row.start = m[4];
    rows.push(row);
  }
  return rows;
}

/**
 * Keep only the recorded processes that are still the same process: same pid, same group and same start
 * time in a fresh process table. A recycled pid, or a row with no recorded start time, is dropped, so a
 * late signal never reaches an unrelated process.
 *
 * @param {Array<{ pid: number, pgid: number, start?: string }>} recorded
 * @param {{ platform?: string, psOutput?: string, psExe?: string | null, spawnSyncFn?: Function }} [deps]
 */
export function filterSameLiveProcesses(recorded, deps = {}) {
  if (!recorded || recorded.length === 0) return [];
  const byPid = new Map(readProcessTable(deps).map((r) => [r.pid, r]));
  return recorded.filter((d) => {
    const cur = byPid.get(d.pid);
    return Boolean(cur && d.start && cur.start === d.start && cur.pgid === d.pgid);
  });
}

export function listDescendantPids(rootPid, deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform === 'win32' || !rootPid) return [];
  /** @type {Map<number, Array<{ pid: number, pgid: number, start?: string }>>} */
  const byParent = new Map();
  for (const { ppid, ...row } of readProcessTable(deps)) {
    if (!byParent.has(ppid)) byParent.set(ppid, []);
    byParent.get(ppid).push(row);
  }
  const out = [];
  const seen = new Set([rootPid]);
  const queue = [rootPid];
  while (queue.length > 0) {
    for (const row of byParent.get(queue.shift()) || []) {
      if (seen.has(row.pid)) continue;
      seen.add(row.pid);
      out.push(row);
      queue.push(row.pid);
    }
  }
  return out;
}

/**
 * Stop a child and every process it started. POSIX children run in their own process group
 * (`detached: true`), so the signal goes to the group, then to every listed descendant that left the
 * group (and to the group that descendant leads). Windows uses the trusted System32 `taskkill /T /F`
 * (never a PATH lookup) with a bounded timeout.
 *
 * @param {{ pid?: number, kill?: Function } | null | undefined} child
 * @param {NodeJS.Signals} [signal]
 * @param {{
 *   platform?: string,
 *   killFn?: Function,
 *   taskkill?: Function,
 *   resolveTaskkillExe?: () => string | null,
 *   spawnSyncFn?: Function,
 *   listDescendants?: (pid: number) => Array<{ pid: number, pgid: number }>,
 *   skipGroup?: boolean,
 * }} [deps]
 */
const TASKKILL_TIMEOUT_MS = 5000;

export function killProcessTree(child, signal = 'SIGKILL', deps = {}) {
  const pid = child?.pid;
  if (!pid) return false;
  const platform = deps.platform || process.platform;
  if (platform === 'win32') {
    const taskkill =
      deps.taskkill ||
      ((args) => {
        const exe = (deps.resolveTaskkillExe || resolveTrustedTaskkillExe)();
        if (!exe) return { status: null };
        return (deps.spawnSyncFn || spawnSync)(exe, args, {
          windowsHide: true,
          stdio: 'ignore',
          shell: false,
          timeout: TASKKILL_TIMEOUT_MS,
        });
      });
    const res = taskkill(['/pid', String(pid), '/T', '/F']);
    if (res && res.status === 0) return true;
  } else {
    const killFn = deps.killFn || process.kill;
    // Snapshot before the first signal: once the child dies, a detached grandchild is reparented and lost.
    const descendants = (deps.listDescendants || ((p) => listDescendantPids(p, { platform })))(pid) || [];
    let groupKilled = false;
    try {
      // `skipGroup`: the leader is already reaped, so its group id may belong to someone else by now.
      if (!deps.skipGroup) {
        killFn(-pid, signal);
        groupKilled = true;
      }
    } catch {
      // Group already gone, or the child is not a group leader; fall back to the child itself.
    }
    for (const d of descendants) {
      if (d.pid === pid || d.pid === process.pid) continue;
      // The group signal above already reached this one. With `skipGroup` there was none.
      if (!deps.skipGroup && d.pgid === pid) continue;
      try {
        // A descendant that leads its own group takes that group with it.
        killFn(d.pgid === d.pid ? -d.pid : d.pid, signal);
      } catch {
        // Already gone
      }
    }
    if (groupKilled) return true;
  }
  try {
    return Boolean(child.kill(signal));
  } catch {
    return false;
  }
}

/**
 * Kill every tracked child tree, then remove every live sandbox (used on SIGINT / SIGTERM).
 * A child leaves the tracked set when it exits, so a reaped pid is never signalled here.
 *
 * @param {Parameters<typeof killProcessTree>[2]} [deps]
 */
export function stopActiveMatrixProcesses(deps = {}) {
  for (const child of ACTIVE_CHILDREN) {
    killProcessTree(child, 'SIGKILL', deps);
    ACTIVE_CHILDREN.delete(child);
  }
  for (const sandbox of ACTIVE_SANDBOXES) {
    try {
      sandbox.cleanup();
    } catch {
      // Best effort during interruption
    }
  }
}

function seedOfflineSandboxCaches(cacheDir, pkgVersion, registryUrl = LOOPBACK_REGISTRY_URL) {
  const now = Math.trunc(Date.now());
  fs.mkdirSync(cacheDir, { recursive: true });

  const versionCache = { schemaVersion: 2, installedById: {} };
  for (const item of getEffectiveCatalog()) {
    const src = item?.latestSource;
    if (src && src.type !== 'none') {
      if (src.type === 'npm' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`npm:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'pypi' && typeof src.pkg === 'string' && src.pkg.trim()) {
        versionCache[`pypi:${src.pkg.trim()}`] = { version: '1.0.0', ts: now };
      } else if (src.type === 'github' && typeof src.repo === 'string' && src.repo.trim()) {
        versionCache[`github:${src.repo.trim()}`] = { version: '1.0.0', ts: now };
      }
    }
    if (typeof item?.githubRepo === 'string' && item.githubRepo.trim()) {
      versionCache[`stars:${item.githubRepo.trim()}`] = { stars: 1000, ts: now };
    }
  }

  writeVersionCache(versionCache, { cacheDir });
  writeCachedRemoteRegistry(loadBundledRegistry(), registryUrl, now, cacheDir);

  fs.writeFileSync(
    path.join(cacheDir, 'self-update-cache.json'),
    JSON.stringify(
      {
        latestVersion: pkgVersion,
        checkedAt: now,
        releaseUrl: `https://github.com/${HM_GITHUB_REPO}/releases`,
        publishedAt: null,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );
}

function writeOfflineFetchStub(dir, pkgVersion) {
  const stubPath = path.join(dir, 'fetch-stub.mjs');
  const bundled = loadBundledRegistry();
  const registryPayload = JSON.stringify({ ...bundled, updatedAt: '2026-12-08' });
  // The bundled pack can target a newer release than the CLI under test.
  const knowledge = JSON.parse(fs.readFileSync(path.join(DEFAULT_REPO_ROOT, 'catalog', 'knowledge.json'), 'utf8'));
  const knowledgePayload = JSON.stringify({ ...knowledge, minHmVersion: null, maxHmVersion: null });
  const src = `
import net from 'node:net';

const REGISTRY_JSON = ${JSON.stringify(registryPayload)};
const HM_TAG = ${JSON.stringify(`v${pkgVersion}`)};

function jsonResp(body, status = 200) {
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

globalThis.fetch = async (input) => {
  const url = typeof input === 'string' ? input : input?.url || String(input);
  if (url === ${JSON.stringify(DEFAULT_KNOWLEDGE_URL)}) {
    return jsonResp(${JSON.stringify(knowledgePayload)});
  }
  if (url.includes('/catalog/registry.json')) {
    return jsonResp(REGISTRY_JSON, 200);
  }
  if (url.includes('api.github.com/repos/littledog-inds/harness-mgr/releases/latest')) {
    return jsonResp({
      tag_name: HM_TAG,
      html_url: 'https://github.com/littledog-inds/harness-mgr/releases/tag/' + HM_TAG,
      published_at: '2026-12-08T00:00:00Z',
    });
  }
  if (url.includes('registry.npmjs.org')) {
    return jsonResp({ version: '1.0.0' });
  }
  if (url.includes('pypi.org')) {
    return jsonResp({ info: { version: '1.0.0' } });
  }
  if (url.includes('api.github.com/repos/') && url.includes('/releases')) {
    return jsonResp({
      tag_name: 'v1.0.0',
      name: 'v1.0.0',
      body: 'Synthetic offline changelog notes for matrix testing.',
      html_url: 'https://github.com/example/repo/releases/tag/v1.0.0',
      published_at: '2026-12-08T00:00:00Z',
    });
  }
  if (url.includes('api.github.com/repos/')) {
    return jsonResp({ tag_name: 'v1.0.0', stargazers_count: 1000 });
  }
  if (url.includes('raw.githubusercontent.com')) {
    return new Response('# Changelog\\n\\n## 1.0.0\\n- Initial release.\\n', {
      status: 200,
      headers: { 'content-type': 'text/plain' },
    });
  }
  return jsonResp({ ok: true }, 200);
};

// Defense in depth: code that bypasses fetch (node:http / node:https / node:tls) cannot leave loopback.
const LOOPBACK_RE = /^(?:localhost|127(?:\\.\\d{1,3}){3}|::1|\\[::1\\]|::ffff:127(?:\\.\\d{1,3}){3})$/i;
const origConnect = net.Socket.prototype.connect;
net.Socket.prototype.connect = function (...args) {
  const first = Array.isArray(args[0]) ? args[0][0] : args[0];
  let host = null;
  if (first && typeof first === 'object') {
    host = first.path ? null : String(first.host || 'localhost');
  } else if (typeof first === 'number') {
    host = typeof args[1] === 'string' ? args[1] : 'localhost';
  }
  if (host !== null && !LOOPBACK_RE.test(host)) {
    const err = Object.assign(new Error('CLI matrix sandbox blocks non-loopback network access'), {
      code: 'ECONNREFUSED',
    });
    process.nextTick(() => this.destroy(err));
    return this;
  }
  return origConnect.apply(this, args);
};
`;
  fs.writeFileSync(stubPath, src, 'utf8');
  return pathToFileURL(stubPath).href;
}

/**
 * Create a fully isolated temporary sandbox environment so matrix runs NEVER touch host user files.
 *
 * @param {{
 *   repoRoot?: string,
 *   seedCaches?: boolean,
 *   configPatch?: Record<string, unknown>,
 *   platform?: string,
 *   resolveSystemRoot?: () => string | null,
 * }} [options]
 */
export function createIsolatedSandbox(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const seedCaches = options.seedCaches !== false;
  const platform = options.platform || process.platform;
  // Windows: the child's `SystemRoot` / `WINDIR` / `PATH` come from the OS, never from the inherited
  // environment. Leaving them unset is not enough (libuv copies a missing `SystemRoot` from the parent),
  // so with no trusted root the sandbox is refused here, before any directory or child exists.
  let sysRoot = '';
  if (platform === 'win32') {
    sysRoot = String((options.resolveSystemRoot || resolveAuthoritativeWindowsSystemRoot)() || '').trim();
    if (!sysRoot || !path.win32.isAbsolute(sysRoot)) {
      throw new Error('cli-matrix: the trusted Windows system root is not available; no sandboxed child is started');
    }
  }
  let pkgVersion = '0.0.0';
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
    if (typeof pkg?.version === 'string') pkgVersion = pkg.version;
  } catch {
    // Ignore missing package.json in synthetic fixtures
  }

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cli-matrix-373-'));
  const home = path.join(tmp, 'home');
  const xdgConfig = path.join(tmp, 'xdg-config');
  const xdgCache = path.join(tmp, 'xdg-cache');
  const xdgData = path.join(tmp, 'xdg-data');
  const appdata = path.join(tmp, 'appdata');
  const localappdata = path.join(tmp, 'localappdata');
  const backupDir = path.join(tmp, 'backups');
  const remoteSessionDir = path.join(tmp, 'remote-sessions');
  const work = path.join(tmp, 'work');
  const outDir = path.join(tmp, 'out');
  const binDir = path.join(tmp, 'bin');
  const tmpDir = path.join(tmp, 'tmp');
  const codexHome = path.join(home, '.codex');

  for (const dir of [
    tmpDir,
    codexHome,
    home,
    xdgConfig,
    xdgCache,
    xdgData,
    appdata,
    localappdata,
    backupDir,
    remoteSessionDir,
    work,
    outDir,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  // Seed a minimal sample project inside `work` for --project / --cwd / --budget tests
  fs.writeFileSync(
    path.join(work, 'AGENTS.md'),
    '# Matrix Sandbox Project\n\nKeep instructions concise and deterministic.\n',
    'utf8'
  );
  // Clone must run independently of the setup export dry-run, which writes no file.
  const bundle = encodeSetupBundle({
    schemaVersion: 2, profile: 'gold', redacted: true, source: { platform }, files: [], inventory: {},
  }, { mode: 'redacted' });
  fs.writeFileSync(path.join(work, 'matrix.hmbundle'), JSON.stringify(bundle), { mode: 0o600 });
  // Seed a sample config file in isolated HOME so `hm backup create` has content to snapshot
  const claudeDir = path.join(home, '.claude');
  fs.mkdirSync(claudeDir, { recursive: true });
  fs.writeFileSync(path.join(claudeDir, 'settings.json'), JSON.stringify({ theme: 'dark' }, null, 2), 'utf8');

  const configDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgConfig, 'harness-mgr');
  const cacheDir =
    process.platform === 'win32'
      ? path.join(localappdata, 'harness-mgr')
      : path.join(xdgCache, 'harness-mgr');

  fs.mkdirSync(configDir, { recursive: true });
  fs.writeFileSync(
    path.join(configDir, 'config.json'),
    JSON.stringify(
      {
        detectDesktopApps: false,
        registryUrl: LOOPBACK_REGISTRY_URL,
        ...options.configPatch,
      },
      null,
      2
    ),
    { encoding: 'utf8', mode: 0o600 }
  );

  if (seedCaches) {
    // Seed both the active cache and the config fallback.
    for (const dir of new Set([cacheDir, configDir])) {
      seedOfflineSandboxCaches(dir, pkgVersion, LOOPBACK_REGISTRY_URL);
    }
  }

  // Stand-in bearer token for the `hm remote --token-file` cases; it never reaches a real endpoint.
  fs.writeFileSync(path.join(outDir, REMOTE_TOKEN_FILE_NAME), 'matrix-placeholder-token\n', { encoding: 'utf8', mode: 0o600 });

  const fetchStubUrl = writeOfflineFetchStub(tmp, pkgVersion);
  writeNodeShim(binDir);

  // Clean allowlist: nothing from the host reaches the child unless it is named in SANDBOX_ENV_ALLOWLIST.
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (SANDBOX_ENV_ALLOWLIST.has(key.toUpperCase())) env[key] = value;
  }
  if (platform === 'win32') {
    // The child (`hm wsl`) must resolve the same `wsl.exe` as the probe (`resolveTrustedWslExe`).
    for (const key of Object.keys(env)) {
      if (/^(?:systemroot|windir|path)$/i.test(key)) delete env[key];
    }
    env.SystemRoot = sysRoot;
    env.WINDIR = sysRoot;
  }

  env.PATH = buildMinimalPath(binDir, platform, sysRoot);
  env.HOME = home;
  env.USERPROFILE = home;
  env.APPDATA = appdata;
  env.LOCALAPPDATA = localappdata;
  env.XDG_CONFIG_HOME = xdgConfig;
  env.XDG_CACHE_HOME = xdgCache;
  env.XDG_DATA_HOME = xdgData;
  env.TMPDIR = tmpDir;
  env.TEMP = tmpDir;
  env.TMP = tmpDir;
  env.CODEX_HOME = codexHome;
  env.HM_CONFIG_DIR = configDir;
  env.HM_CACHE_DIR = cacheDir;
  env.HM_BACKUP_DIR = backupDir;
  env.HM_REMOTE_SESSION_DIR = remoteSessionDir;
  env.HM_DISABLE_HOST_DISCOVERY = '1';
  env.HM_NO_WELCOME = '1';
  env.NO_COLOR = '1';
  env.CI = '1';

  const session = createTroubleshootSession({ baseDir: path.join(tmp, 'sessions'), homeDir: home, triggerScope: 'host' });
  writeFileAtomic(path.join(work, '.hm-workspace.json'), JSON.stringify({
    version: 1, default: 'matrix', layouts: { matrix: { panes: [{ position: 'main', command: 'hm' }] } },
  }), { mode: 0o600 });
  const sandbox = {
    session,
    tmp,
    home,
    xdgConfig,
    xdgCache,
    xdgData,
    appdata,
    localappdata,
    configDir,
    cacheDir,
    backupDir,
    remoteSessionDir,
    work,
    outDir,
    binDir,
    codexHome,
    fetchStubUrl,
    pkgVersion,
    env,
    cleanup() {
      ACTIVE_SANDBOXES.delete(sandbox);
      // Retries cover a just-killed child that is still releasing files
      fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
    },
  };
  ACTIVE_SANDBOXES.add(sandbox);
  return sandbox;
}

/**
 * Run one matrix case. A case with `isolatedCache` gets its own seeded `HM_CACHE_DIR` inside the sandbox,
 * removed with the sandbox. Concurrent cache writers that share a directory can exit 1: a run that finds a
 * newer registry entry on disk, or cannot take the cache lock in time, reports its write as not persisted.
 *
 * @param {{ args: string[], envPatch?: Record<string, string | undefined>, isolatedCache?: boolean }} tc
 * @param {ReturnType<typeof createIsolatedSandbox>} sandbox
 * @param {Parameters<typeof runHmSubprocess>[2]} [opts]
 */
export function runMatrixCase(tc, sandbox, opts = {}) {
  let envPatch = tc.envPatch;
  if (tc.isolatedCache) {
    const cacheDir = fs.mkdtempSync(path.join(sandbox.tmp, 'case-cache-'));
    seedOfflineSandboxCaches(cacheDir, sandbox.pkgVersion);
    envPatch = { ...envPatch, HM_CACHE_DIR: cacheDir };
  }
  return runHmSubprocess(tc.args, sandbox, { ...opts, envPatch });
}

/**
 * Run `bin/hm.js` inside the isolated sandbox with UTF-8 stream decoding and `shell: false`.
 * The offline fetch stub loads by default (`useFetchStub: false` opts out), and the child runs in its
 * own process group so a timeout or interruption stops the whole tree.
 *
 * @param {string[]} args
 * @param {ReturnType<typeof createIsolatedSandbox>} sandbox
 * @param {{
 *   hmBin?: string,
 *   timeoutMs?: number,
 *   useFetchStub?: boolean,
 *   envPatch?: Record<string, string | undefined>,
 *   cwd?: string,
 *   maxOutputBytes?: number,
 *   pipeDrainMs?: number,
 *   spawnFn?: Function,
 *   killFn?: Function,
 *   psOutputFn?: () => string,
 * }} [opts]
 */
export function runHmSubprocess(args, sandbox, opts = {}) {
  const hmBin = opts.hmBin || path.join(DEFAULT_REPO_ROOT, 'bin', 'hm.js');
  const timeoutMs = opts.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const maxOutputBytes = opts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
  const pipeDrainMs = opts.pipeDrainMs ?? DEFAULT_PIPE_DRAIN_MS;
  const nodeArgs = opts.useFetchStub === false ? [] : ['--import', sandbox.fetchStubUrl];
  const env = { ...sandbox.env };
  if (opts.envPatch) {
    for (const [k, v] of Object.entries(opts.envPatch)) {
      if (v === undefined) delete env[k];
      else env[k] = v;
    }
  }

  const startedAt = Date.now();
  return new Promise((resolve) => {
    const child = (opts.spawnFn || spawn)(process.execPath, [...nodeArgs, hmBin, ...args], {
      cwd: opts.cwd || sandbox.work,
      env,
      shell: false,
      windowsHide: true,
      detached: process.platform !== 'win32',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    ACTIVE_CHILDREN.add(child);

    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let outputLimitExceeded = false;
    let capturedBytes = 0;
    let settled = false;
    let killTimer = null;
    let drainTimer = null;
    let pipeDrainTimedOut = false;
    /** @type {Array<{ pid: number, pgid: number, start?: string }>} */
    const doomed = [];
    let exited = false;
    // Test seams: a fixed process table and a recording `kill`.
    const psDeps = () => (opts.psOutputFn ? { psOutput: opts.psOutputFn() } : {});
    const killDeps = opts.killFn ? { killFn: opts.killFn } : {};
    // Read a fresh process table and keep only the recorded descendants whose pid, group and start time
    // still match. A recycled or unverifiable pid is never signalled.
    const verifiedDoomed = () => filterSameLiveProcesses(doomed, psDeps());

    // Remember every descendant seen at kill time, so a later SIGKILL still reaches a detached grandchild
    // after the direct child is gone.
    const stopTree = (signal) => {
      // Never signal by pid once the direct child is reaped: its pid and group id can be reused.
      if (exited) return;
      if (process.platform !== 'win32') {
        for (const d of listDescendantPids(child.pid, psDeps())) {
          if (!doomed.some((x) => x.pid === d.pid)) doomed.push(d);
        }
      }
      // Identity is checked again right before every signal: the 500 ms SIGKILL escalation must not reach
      // a pid that was recycled since the SIGTERM pass recorded it.
      killProcessTree(child, signal, { ...killDeps, listDescendants: verifiedDoomed });
    };

    const timer = setTimeout(() => {
      timedOut = true;
      stopTree('SIGTERM');
      killTimer = setTimeout(() => stopTree('SIGKILL'), 500);
      if (typeof killTimer.unref === 'function') killTimer.unref();
    }, timeoutMs);
    if (typeof timer.unref === 'function') timer.unref();

    const capture = (decoder, append) => (chunk) => {
      if (outputLimitExceeded) return;
      capturedBytes += chunk.length;
      if (capturedBytes > maxOutputBytes) {
        // Stop reading and stop the child: truncated output must never reach the JSON / contract checks.
        outputLimitExceeded = true;
        stopTree('SIGKILL');
        return;
      }
      append(decoder.write(chunk));
    };
    child.stdout.on('data', capture(outDecoder, (text) => { stdout += text; }));
    child.stderr.on('data', capture(errDecoder, (text) => { stderr += text; }));

    const finish = (status, signal, error) => {
      if (settled) return;
      settled = true;
      ACTIVE_CHILDREN.delete(child);
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (drainTimer) clearTimeout(drainTimer);
      stdout += outDecoder.end();
      stderr += errDecoder.end();
      resolve({
        status,
        signal,
        error,
        timedOut,
        outputLimitExceeded,
        pipeDrainTimedOut,
        maxOutputBytes,
        durationMs: Date.now() - startedAt,
        stdout,
        stderr,
      });
    };

    child.on('error', (err) => finish(null, null, err));
    // Once the direct child exits, stop the descendants recorded at kill time so they do not outlive cleanup.
    child.on('exit', (code, signal) => {
      exited = true;
      // An interruption while the pipes drain must not signal this pid: it can be reused from now on.
      ACTIVE_CHILDREN.delete(child);
      // The execution timers signal by pid; they stop here, the last moment the ids are known to be ours.
      clearTimeout(timer);
      if (killTimer) clearTimeout(killTimer);
      if (process.platform !== 'win32') {
        // The child is reaped: its pid and group id can already belong to another process, so the group is
        // never signalled here (`skipGroup`). Only descendants recorded before exit are signalled, and only
        // when pid, group and start time still match.
        killProcessTree({ pid: child.pid, kill: () => false }, 'SIGKILL', {
          ...killDeps,
          skipGroup: true,
          listDescendants: verifiedDoomed,
        });
      }
      // Hard deadline: a detached descendant that holds the pipes open must not delay `close` forever.
      // No signal is sent this late; the streams are closed and the case is reported as a failure.
      drainTimer = setTimeout(() => {
        if (settled) return;
        pipeDrainTimedOut = true;
        child.stdout?.destroy();
        child.stderr?.destroy();
        finish(code, signal, undefined);
      }, pipeDrainMs);
      if (typeof drainTimer.unref === 'function') drainTimer.unref();
    });
    child.on('close', (code, signal) => finish(code, signal, undefined));
  });
}

async function runBatch(items, concurrency, fn) {
  if (items.length === 0) return [];
  const results = Array.from({ length: items.length });
  let nextIdx = 0;
  const workerCount = Math.max(1, Math.min(concurrency, items.length));
  const workers = Array.from({ length: workerCount }, async () => {
    while (true) {
      const idx = nextIdx++;
      if (idx >= items.length) return;
      results[idx] = await fn(items[idx], idx);
    }
  });
  await Promise.all(workers);
  return results;
}

const SETUP_BACKUP_CASE_ID = 'setup:backup:create';
const SETUP_BACKUP_ARGS = ['backup', 'create', '--note', 'matrix-seed', '--json'];
const REMOTE_TOKEN_FILE_NAME = 'remote-token.txt';
const SEED_BACKUP_PLACEHOLDER = '<seed-backup-id>';
// Subaction to put before a value flag so the command line is otherwise well formed.
const VALUE_FLAG_HOST_SUBACTION = { backup: ['create'], remote: ['info'], fleet: ['add'], mcp: ['sync'], rules: ['sync'], setup: ['export'] };
// Commands that accept the flag as a boolean, so they cannot host its missing-value case.
const VALUE_FLAG_BOOLEAN_HOSTS = {};

function resolveValueFlagHost(meta, flag) {
  if (meta.globalFlags.includes(flag)) return { command: 'status', prefix: ['status'] };
  const booleanHosts = VALUE_FLAG_BOOLEAN_HOSTS[flag] || [];
  const spec = meta.commandSpecs.find((s) => s.allowedFlags.includes(flag) && !booleanHosts.includes(s.name));
  if (!spec) return null;
  return { command: spec.name, prefix: [spec.name, ...(VALUE_FLAG_HOST_SUBACTION[spec.name] || [])] };
}

// The two read-only queries that `hm wsl --shutdown --dry-run` runs (src/cli/status.js). Both must succeed
// for exit 0, so the probe runs both.
export const WSL_DRY_RUN_PROBE_QUERIES = [
  ['--list', '--verbose'],
  ['--list', '--running', '--quiet'],
];

/**
 * Resolve the trusted `wsl.exe` the way production does: `System32`, then `Sysnative` (a 32-bit process
 * on 64-bit Windows sees the real System32 only under that name).
 *
 * The system root comes from the OS (`resolveAuthoritativeWindowsSystemRoot`), never from the inherited
 * `SystemRoot` / `WINDIR` environment, which can point at a writable directory or a network share.
 *
 * @param {{ resolveSystemRoot?: () => string | null, isFile?: (p: string) => boolean }} [deps]
 * @returns {string | null}
 */
export function resolveTrustedWslExe(deps = {}) {
  return resolveTrustedSystem32Exe('wsl.exe', deps);
}

/**
 * Resolve the trusted `taskkill.exe` for tree cleanup. Same rule as `resolveTrustedWslExe`: the system
 * root comes from the OS, never from the inherited `SystemRoot` / `WINDIR`. No trusted root: `null`, and
 * the caller spawns nothing.
 *
 * @param {{ resolveSystemRoot?: () => string | null, isFile?: (p: string) => boolean }} [deps]
 * @returns {string | null}
 */
export function resolveTrustedTaskkillExe(deps = {}) {
  return resolveTrustedSystem32Exe('taskkill.exe', deps);
}

function resolveTrustedSystem32Exe(exeName, deps = {}) {
  const isFile =
    deps.isFile ||
    ((p) => {
      try {
        return fs.statSync(p).isFile();
      } catch {
        return false;
      }
    });
  const sysRoot = String((deps.resolveSystemRoot || resolveAuthoritativeWindowsSystemRoot)() || '').trim();
  if (!sysRoot || !path.win32.isAbsolute(sysRoot)) return null;
  for (const dir of ['System32', 'Sysnative']) {
    const cand = path.win32.join(sysRoot, dir, exeName);
    if (isFile(cand)) return cand;
  }
  return null;
}

/**
 * Exit code that `hm wsl --shutdown --dry-run` returns on this host: 1 off Windows, when no trusted
 * `wsl.exe` exists, or when either production query fails; 0 when both queries succeed.
 *
 * @param {{
 *   platform?: string,
 *   resolveSystemRoot?: () => string | null,
 *   isFile?: (p: string) => boolean,
 *   run?: (exe: string, args: string[]) => number | null,
 *   probe?: () => { present: boolean, statuses: Array<number | null> },
 * }} [deps]
 */
// Same deadline as the production `wsl.exe` list queries in `cmdWsl`.
export const WSL_PROBE_TIMEOUT_MS = 4000;

export function expectedWslShutdownDryRunExit(deps = {}) {
  const platform = deps.platform || process.platform;
  if (platform !== 'win32') return [1];
  const probe =
    deps.probe ||
    (() => {
      const exe = resolveTrustedWslExe(deps);
      if (!exe) return { present: false, statuses: [] };
      const run =
        deps.run ||
        ((file, args) =>
          spawnSync(file, args, { windowsHide: true, shell: false, stdio: 'ignore', timeout: WSL_PROBE_TIMEOUT_MS }).status);
      return { present: true, statuses: WSL_DRY_RUN_PROBE_QUERIES.map((args) => run(exe, args)) };
    });
  const { present, statuses } = probe();
  if (!present) return [1];
  return statuses.length > 0 && statuses.every((st) => st === 0) ? [0] : [1];
}

// `--plain` prints one record per line with TAB between fields; any other control character breaks `cut`/`awk`.
// ESC is left to the `no-ansi` rule, so a color leak keeps its usual rule and fingerprint.
const PLAIN_CONTROL_CHAR_RE = /[\x00-\x08\x0a-\x1a\x1c-\x1f\x7f-\x9f]/;

// Source text of the target checkout never authorizes a mutating command: only a caller that provides
// OS-level host isolation (container, VM, throwaway account) may opt in with `hostIsolation: true`.
export const HOST_ISOLATION_SKIP_REASON =
  'Mutating repair --all skipped by default unless OS-level host isolation is provided';
const REAL_WSL_SKIP_REASON =
  'the case would query the real WSL distributions on this Windows host; pass --allow-real-wsl to run it';

// Registered flags that the matrix deliberately does not execute. Every other registered flag needs at
// least one execution case; `evaluateFlagCoverage` fails a flag that has neither.
const SKIP_REMOTE_SPAWN = '`hm remote spawn` starts a detached TUI process with a remote-control server';
// `hm remote soak` (the owner of --actions/--thresholds) spawns that process too.
const SKIP_ROOT_REMOTE = 'the flag starts the interactive TUI with a debug remote-control server';
export const FLAG_COVERAGE_SKIPS = Object.freeze({
  '--actions': SKIP_REMOTE_SPAWN,
  '--thresholds': SKIP_REMOTE_SPAWN,
  '--cols': SKIP_REMOTE_SPAWN,
  '--rows': SKIP_REMOTE_SPAWN,
  '--http': SKIP_REMOTE_SPAWN,
  '--lan': SKIP_REMOTE_SPAWN,
  '--readonly': SKIP_REMOTE_SPAWN,
  '--stdio': '`hm remote serve --stdio` runs an interactive JSON-RPC stdio server',
  '--allow-insecure-lan': SKIP_REMOTE_SPAWN,
  '--foreground': SKIP_REMOTE_SPAWN,
  '--skip-refresh': SKIP_REMOTE_SPAWN,
  // Their rejection paths run as invalid cases; test/remote/remote-scenarios.test.js runs real sessions.
  '--sandbox': SKIP_REMOTE_SPAWN,
  '--scenario': SKIP_REMOTE_SPAWN,
  '--show-token': SKIP_REMOTE_SPAWN,
  '--allow-insecure-http': 'only changes behaviour when sending a token to a non-loopback http:// host',
  '--remote-control': SKIP_ROOT_REMOTE,
  '--remote-http': SKIP_ROOT_REMOTE,
  '--remote-lan': SKIP_ROOT_REMOTE,
  '--remote-listen': SKIP_ROOT_REMOTE,
  '--remote-readonly': SKIP_ROOT_REMOTE,
  '--remote-allow-mutations': SKIP_ROOT_REMOTE,
  '--remote-allow-insecure-lan': SKIP_ROOT_REMOTE,
  '--remote-tls-cert': SKIP_ROOT_REMOTE,
  '--remote-tls-key': SKIP_ROOT_REMOTE,
  '--remote-ttl': SKIP_ROOT_REMOTE,
  '--apply': '`hm update --apply` replaces the installed hm',
  '--open': 'the flag opens the default browser on the host',
  '--gh': 'the flag files a real GitHub issue through the host `gh` login',
  '--json-stdin': 'reads a JSON payload from stdin inside an active hm troubleshooting session (covered by test/cli/cli-troubleshoot-report.test.js)',
  '--online': 'opts into live upstream network requests; matrix runs strictly offline',
  '--dir': 'creates a persistent repro sandbox directory; tested in test/cli/sbom-repro.test.js',
  '--simulate-host': 'wires cross-OS HM_REPRO_OVERLAY inside a repro sandbox; tested in test/cli/sbom-repro.test.js',
  '--exec': 'spawns nested child hm inside a repro sandbox; tested in test/cli/sbom-repro.test.js',
  '--shell': 'launches an interactive shell session inside a repro sandbox',
  '--keep': 'keeps a temporary repro sandbox directory after exit; tested in test/cli/sbom-repro.test.js',
  '--provision': 'generates or applies provisioning scripts from a repro bundle; tested in test/tui/repro-provision-tui.test.js',
  '--emit-script': 'writes a generated provisioning script file; tested in test/tui/repro-provision-tui.test.js',
  '--i-understand-this-modifies-host': 'explicit host-modification acknowledgement for `hm repro apply --provision --apply`; tested in test/tui/repro-provision-tui.test.js',
  '--include-configs': 'includes bundle-relative config copy/restore in `hm repro apply --provision`; tested in test/tui/repro-provision-tui.test.js',
  '--repro-bundle': 'attaches a validated `--single-file` repro bundle summary to `hm bug-report`; tested in test/tui/repro-provision-tui.test.js',
  '--tui': 'opens the interactive TUI compare modal directly from `hm remote compare`; tested in test/remote/remote-compare-tui.test.js',
  '--allow-redacted': 'allows --rebase restore from redacted --plaintext snapshots; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--from-snapshot': 'installs harnesses recorded in a Manifest v2 backup snapshot; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--gc': 'triggers offsite remote mark-and-sweep GC during backup push; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--grace-days': 'configures offsite remote GC orphan grace window; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--key-file': 'selects an external 0600 backup encryption keyfile; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--machine': 'filters backup pull/list to a specific offsite machineId; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--passphrase-file': 'reads an encryption passphrase from a local file; tested in test/sync/backup-manifest-v2-offsite.test.js and test/sync/setup-clone.test.js',
  '--plaintext': 'configures opt-in redacted plaintext Git backup remote; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--rclone-path': 'sets a validated absolute rclone executable path for opt-in rclone remotes; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--recovery-key-file': 'reads a recovery kit keyfile when connecting an encrypted offsite remote; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--shared-lock': 'enables coordinated POSIX locking on single-host dir offsite remotes; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--snapshot': 'pushes a single backup snapshot ID to an offsite remote; tested in test/sync/backup-manifest-v2-offsite.test.js',
  '--interactive': 'launches the interactive TTY checklist for hm clone; tested in test/sync/setup-clone.test.js',
  '--from-host': 'selects source host alias from a Git setup remote; tested in test/sync/setup-clone.test.js',
});

/**
 * Report every registered CLI flag: pass when an execution case runs it, skip when it has a documented
 * skip reason, fail when it has neither. Cases in the `invalid` category do not count as execution.
 *
 * @param {ReturnType<typeof extractCliMetadataFromSource>} meta
 * @param {Array<{ category: string, args: string[], skipReason?: string | null }>} cases The unfiltered execution matrix
 * @param {Record<string, string>} [skips]
 */
export function evaluateFlagCoverage(meta, cases, skips = FLAG_COVERAGE_SKIPS) {
  const registered = new Set([...meta.globalFlags, ...meta.rootAllowedFlags]);
  for (const spec of meta.commandSpecs) {
    for (const f of spec.allowedFlags) registered.add(f);
  }
  const executed = new Set();
  /** @type {Map<string, string>} Flags seen only in skipped cases, with the first skip reason */
  const skippedOnly = new Map();
  for (const tc of cases) {
    if (tc.category === 'invalid') continue;
    for (const arg of tc.args) {
      if (typeof arg !== 'string' || !arg.startsWith('-')) continue;
      const flag = arg.split('=')[0];
      if (tc.skipReason) {
        if (!skippedOnly.has(flag)) skippedOnly.set(flag, tc.skipReason);
      } else {
        executed.add(flag);
      }
    }
  }
  return [...registered].sort().map((flag) => {
    // A skipped case executes nothing: a flag whose cases were all skipped is reported as skipped.
    const skipReason = Object.hasOwn(skips, flag) ? skips[flag] : skippedOnly.get(flag) || null;
    const status = executed.has(flag) ? 'pass' : skipReason ? 'skip' : 'fail';
    return {
      id: `coverage:flag:${flag}`,
      category: 'coverage',
      command: 'matrix',
      option: flag,
      rule: status === 'skip' ? 'skipped' : 'flag-execution-coverage',
      status,
      message:
        status === 'pass'
          ? `Flag "${flag}" has an execution case`
          : status === 'skip'
            ? `Skipped: ${skipReason}`
            : `Registered flag "${flag}" has no execution case and no documented skip reason in FLAG_COVERAGE_SKIPS`,
      excerpt: '',
      fingerprint: computeFindingFingerprint({ category: 'coverage', command: 'matrix', option: flag, rule: 'flag-execution-coverage' }),
    };
  });
}

/**
 * Build the exhaustive execution test cases from extracted CLI metadata and sandbox paths.
 *
 * @param {ReturnType<typeof extractCliMetadataFromSource>} meta
 * @param {ReturnType<typeof createIsolatedSandbox>} sandbox
 * @param {{
 *   filterCommand?: string | null,
 *   caseId?: string | null,
 *   seedBackupId?: string | null,
 *   seedBackupSkipReason?: string | null,
 *   wslDryRunExit?: number[],
 *   hostIsolation?: boolean,
 *   allowRealWsl?: boolean,
 *   platform?: string,
 * }} [opts]
 */
export function buildExecutionMatrix(meta, sandbox, opts = {}) {
  const filterCommand = opts.filterCommand || null;
  const caseId = opts.caseId || null;
  // When the `backup create` setup check fails, the cases that need its snapshot id stay in the matrix as skips.
  const seedBackupSkipReason = opts.seedBackupId ? null : opts.seedBackupSkipReason || null;
  const seedBackupId = opts.seedBackupId || (seedBackupSkipReason ? SEED_BACKUP_PLACEHOLDER : null);
  const platform = opts.platform || process.platform;
  // P1: a mutating command runs only on an explicit opt-in; the default is always an explicit skip.
  const hostIsolation = opts.hostIsolation === true;
  // P1: on Windows, `hm wsl` cases never reach real distros unless the caller opts in. The probe that
  // predicts the dry-run exit code also talks to real WSL, so it runs only after the opt-in.
  const realWslBlocked = platform === 'win32' && !opts.allowRealWsl;
  const wslDryRunExit =
    opts.wslDryRunExit || (realWslBlocked ? [0, 1] : expectedWslShutdownDryRunExit({ platform }));
  const cases = [];

  const add = (c) => {
    if (filterCommand && c.command !== filterCommand) return;
    if (caseId && c.id !== caseId) return;
    if (!c.skipReason && c.mutatesHost && !hostIsolation) c.skipReason = HOST_ISOLATION_SKIP_REASON;
    // `bug-report` (and `doctor --bug-report`) with diagnostics reach `collectDiagnosticBundle({ scan: true })`,
    // which calls `listWslDistros()`. `--no-diagnostics` returns before WSL discovery, so it still runs.
    const args = Array.isArray(c.args) ? c.args : [];
    const collectsDiagnostics =
      (c.command === 'bug-report' || args.includes('--bug-report')) && !args.includes('--no-diagnostics');
    const queriesRealWsl = c.command === 'wsl' || collectsDiagnostics || (Array.isArray(c.args) && c.args.includes('--wsl'));
    if (!c.skipReason && realWslBlocked && queriesRealWsl && c.category !== 'help' && c.category !== 'invalid') {
      c.skipReason = REAL_WSL_SKIP_REASON;
    }
    // #569: isolate cache writers and keep data status independent of concurrent syncs.
    const writesRegistryCache =
      (c.command === 'registry' && args.includes('update')) ||
      (c.command === 'discover' && (args.includes('--update') || args.includes('--fresh'))) ||
      (c.command === 'install' && !args.includes('--dry-run') && !args.includes('-n'));
    if ((c.command === 'refresh' || c.command === 'data' || writesRegistryCache) && c.category !== 'help' && c.category !== 'invalid') {
      c.isolatedCache = true;
      // Windows uses one OS profile for lockfiles even with separate HM_CACHE_DIR values.
      // A sibling's lock creation/removal invalidates the directory fingerprint mid-probe.
      if (platform === 'win32') c.sharedCoordDir = true;
    }
    cases.push(c);
  };

  // --- Phase A: Help & Meta ---
  add({ id: 'help:root:--help', category: 'help', command: 'root', option: '--help', args: ['--help'], expectExit: [0], expectNonEmptyStdout: true, expectNoAnsi: true, captureRootHelp: true });
  add({ id: 'help:root:-h', category: 'help', command: 'root', option: '-h', args: ['-h'], expectExit: [0], expectNonEmptyStdout: true, expectNoAnsi: true });
  add({ id: 'meta:root:--version', category: 'meta', command: 'root', option: '--version', args: ['--version'], expectExit: [0], expectNonEmptyStdout: true, expectNoAnsi: true });
  add({ id: 'meta:root:-V', category: 'meta', command: 'root', option: '-V', args: ['-V'], expectExit: [0], expectNonEmptyStdout: true, expectNoAnsi: true });
  add({ id: 'meta:version', category: 'meta', command: 'version', option: '', args: ['version'], expectExit: [0], expectNonEmptyStdout: true, expectNoAnsi: true });
  add({ id: 'help:help', category: 'help', command: 'help', option: '', args: ['help'], expectExit: [0], expectNonEmptyStdout: true, expectNoAnsi: true });

  for (const spec of meta.commandSpecs) {
    add({
      id: `help:${spec.name}:--help`,
      category: 'help',
      command: spec.name,
      option: '--help',
      args: [spec.name, '--help'],
      expectExit: [0],
      expectNonEmptyStdout: true,
      expectNoAnsi: true,
      captureCmdHelp: spec.name,
    });
    add({
      id: `help:${spec.name}:-h`,
      category: 'help',
      command: spec.name,
      option: '-h',
      args: [spec.name, '-h'],
      expectExit: [0],
      expectNonEmptyStdout: true,
      expectNoAnsi: true,
    });
    add({
      id: `help:topic:${spec.name}`,
      category: 'help',
      command: spec.name,
      option: `help ${spec.name}`,
      args: ['help', spec.name],
      expectExit: [0],
      expectNonEmptyStdout: true,
      expectNoAnsi: true,
    });
    for (const alias of spec.aliases) {
      add({
        id: `help:alias:${alias}:--help`,
        category: 'help',
        command: spec.name,
        option: `${alias} --help`,
        args: [alias, '--help'],
        expectExit: [0],
        expectNonEmptyStdout: true,
        expectNoAnsi: true,
      });
    }
  }

  // Capture live completions for parity check
  for (const sh of ['pwsh', 'bash', 'zsh', 'fish']) {
    add({
      id: `completion:${sh}`,
      category: 'options',
      command: 'completion',
      option: sh,
      args: ['completion', sh],
      expectExit: [0],
      expectNonEmptyStdout: true,
      expectNoAnsi: true,
      captureCompletion: sh,
    });
  }

  // --- Phase B: --json Contract across EVERY command that supports --json ---
  const jsonCases = [
    { command: 'root', option: '--json', args: ['--json', '--no-desktop'], expectExit: [0] },
    { command: 'status', option: '--json', args: ['status', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'status', option: '--fresh --json', args: ['status', '--fresh', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'check', option: '--json', args: ['check', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'refresh', option: '--json', args: ['refresh', '--json'], expectExit: [0] },
    // #266: tiered refresh scopes. `--local` opens no socket; an <id> may fail its one version check offline.
    { command: 'refresh', option: '--local --json', args: ['refresh', '--local', '--json'], expectExit: [0] },
    { command: 'refresh', option: '--versions --json', args: ['refresh', '--versions', '--json'], expectExit: [0] },
    { command: 'refresh', option: '--all --json', args: ['refresh', '--all', '--json'], expectExit: [0] },
    { command: 'refresh', option: '--fresh --json', args: ['refresh', '--fresh', '--json'], expectExit: [0] },
    { command: 'refresh', option: '--all --wsl --json', args: ['refresh', '--all', '--wsl', '--json'], expectExit: [0] },
    { command: 'refresh', option: '<id> --json', args: ['refresh', 'claude', '--json'], expectExit: [0, 1] },
    { command: 'refresh', option: '<id> --local --json', args: ['refresh', 'claude', '--local', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--json', args: ['doctor', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--project --json', args: ['doctor', '--project', '--json', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'doctor', option: '--project --format json', args: ['doctor', '--project', '--format', 'json', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'doctor', option: '--fix --dry-run --json', args: ['doctor', '--fix', '--dry-run', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--fix --safe-only --dry-run --json', args: ['doctor', '--fix', '--safe-only', '--dry-run', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--fix --batch --group tier1 --dry-run --json', args: ['doctor', '--fix', '--batch', '--group', 'tier1', '--dry-run', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--all --json', args: ['doctor', '--all', '--json'], expectExit: [0] },
    { command: 'doctor', option: 'export -o - --json', args: ['doctor', 'export', '-o', '-', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--fix --safe-only --report-failures --json', args: ['doctor', '--fix', '--safe-only', '--report-failures', '--json'], expectExit: [0, 1], mutatesHost: true },
    { command: 'doctor', option: '--fix-path --dry-run --json', args: ['doctor', '--fix-path', '--dry-run', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--audit-fixes --json', args: ['doctor', '--audit-fixes', '--json'], expectExit: [0] },
    { command: 'doctor', option: '--live --json', args: ['doctor', '--live', '--json'], expectExit: [0] },
    // `mutatesHost` turns the case into an explicit skip unless the caller passes `hostIsolation: true`.
    { command: 'repair', option: '--all --json', args: ['repair', '--all', '--json'], expectExit: [0], mutatesHost: true },
    { command: 'discover', option: '--json', args: ['discover', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'skills --category workflow --limit 3 --json', args: ['discover', 'skills', '--category', 'workflow', '--limit', '3', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: '--feed essential --limit 3 --json', args: ['discover', '--feed', 'essential', '--limit', '3', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'feeds list --json', args: ['discover', 'feeds', 'list', '--json'], expectExit: [0] },
    { command: 'discover', option: '--new --trending --json', args: ['discover', '--new', '--trending', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: '--update --json', args: ['discover', '--update', '--json', '--no-desktop'], expectExit: [0] },
    { command: 'desktop', option: '--json', args: ['desktop', '--json'], expectExit: [0] },
    { command: 'ps', option: '--json', args: ['ps', '--json'], expectExit: [0] },
    { command: 'ecosystem', option: '--json', args: ['ecosystem', '--json'], expectExit: [0] },
    { command: 'mcp', option: '--json', args: ['mcp', '--json'], expectExit: [0] },
    { command: 'mcp', option: '--grouped --json', args: ['mcp', '--grouped', '--json'], expectExit: [0] },
    { command: 'skills', option: '--json', args: ['skills', '--json'], expectExit: [0] },
    { command: 'skills', option: 'sync --all --json --dry-run', args: ['skills', 'sync', '--all', '--json', '--dry-run'], expectExit: [0], noPlain: true },
      { command: 'lsp', option: '--json', args: ['lsp', '--json'], expectExit: [0] },
    { command: 'rules', option: '--json', args: ['rules', '--json'], expectExit: [0] },
    { command: 'rules', option: '--budget --cwd --json', args: ['rules', '--budget', '--cwd', sandbox.work, '--json'], expectExit: [0] },
    { command: 'rules', option: '--effective --cwd --json', args: ['rules', '--effective', '--cwd', sandbox.work, '--json'], expectExit: [0] },
    { command: 'hooks', option: '--json', args: ['hooks', '--json'], expectExit: [0] },
    { command: 'statusline', option: '--json', args: ['statusline', '--json'], expectExit: [0] },
    { command: 'statusline', option: 'sync --dry-run --json', args: ['statusline', 'sync', '--dry-run', '--json'], expectExit: [0, 1], noPlain: true },
    { command: 'sessions', option: '--json', args: ['sessions', '--json'], expectExit: [0] },
    { command: 'usage', option: '--json', args: ['usage', '--json'], expectExit: [0] },
    // #668: shell profile viewer is read-only; the sandbox home holds no profiles, so `--show` exits 1 (no such profile).
    { command: 'shell', option: '--json', args: ['shell', '--json'], expectExit: [0] },
    { command: 'shell', option: '--diff --json', args: ['shell', '--diff', '--json'], expectExit: [0] },
    { command: 'shell', option: '--show --json', args: ['shell', '--show', 'zshrc', '--json'], expectExit: [1] },
    { command: 'dedupe', option: '--dry-run --json', args: ['dedupe', '--dry-run', '--json'], expectExit: [0] },
    { command: 'clean', option: '--dry-run --json', args: ['clean', '--dry-run', '--json'], expectExit: [0] },
    { command: 'log', option: '--json', args: ['log', '--json'], expectExit: [0] },
    { command: 'changelog', option: 'claude --json', args: ['changelog', 'claude', '--json'], expectExit: [0, 1] },
    { command: 'config', option: '--json', args: ['config', '--json'], expectExit: [0] },
    { command: 'config', option: 'show --json', args: ['config', 'show', '--json'], expectExit: [0] },
    { command: 'backup', option: 'list --json', args: ['backup', 'list', '--json'], expectExit: [0] },
    { command: 'backup', option: 'log --json', args: ['backup', 'log', '--harness', 'claude', '--trigger', 'manual', '--json'], expectExit: [0] },
    { command: 'backup', option: 'prune --json', args: ['backup', 'prune', '--json'], expectExit: [0] },
    { command: 'backup', option: 'prune --include-manual', args: ['backup', 'prune', '--include-manual', '--json'], expectExit: [0] },
    { command: 'backup', option: 'verify --json', args: ['backup', 'verify', '--json'], expectExit: [0] },
    { command: 'backup', option: 'verify --repair', args: ['backup', 'verify', '--repair', '--json'], expectExit: [0] },
    { command: 'registry', option: 'status --json', args: ['registry', 'status', '--json'], expectExit: [0] },
    { command: 'registry', option: 'update --json', args: ['registry', 'update', '--json'], expectExit: [0] },
    { command: 'update', option: '--check --json', args: ['update', '--check', '--json'], expectExit: [0, 1] },
    { command: 'wsl', option: '--json', args: ['wsl', '--json'], expectExit: [0] },
    { command: 'wsl', option: '--shutdown --dry-run --json', args: ['wsl', '--shutdown', '--dry-run', '--json'], expectExit: wslDryRunExit },
    { command: 'bug-report', option: '--scope focused --json', args: ['bug-report', '--scope', 'focused', '--json'], expectExit: [0], expectJson: true },
    { command: 'bug-report', option: '--no-diagnostics --json', args: ['bug-report', '--no-diagnostics', '--json'], expectExit: [0] },
    { command: 'bug-report', option: '--title --description --no-diagnostics --json', args: ['bug-report', '--no-diagnostics', '--title', 'Matrix test', '--description', 'Sample', '--json'], expectExit: [0] },
    { command: 'remote', option: 'sessions --json', args: ['remote', 'sessions', '--json'], expectExit: [0] },
    { command: 'sbom', option: '--cached --no-desktop --no-mcp --no-skills --json', args: ['sbom', '--cached', '--no-desktop', '--no-mcp', '--no-skills', '--json'], expectExit: [0, 1] },
    { command: 'repro', option: 'capture --single-file --no-configs --no-doctor --failed-only --json', args: ['repro', 'capture', '--single-file', '--no-configs', '--no-doctor', '--failed-only', '--out', path.join(sandbox.work, 'matrix.hm-repro.json'), '--json'], expectExit: [0] },
    { command: 'fleet', option: 'list --json', args: ['fleet', 'list', '--json'], expectExit: [0] },
    { command: 'setup', option: 'export --redacted --dry-run --json', args: ['setup', 'export', path.join(sandbox.work, 'gold.hmbundle'), '--profile', 'gold', '--host', 'sandbox-host', '--only', 'settings,configs', '--exclude', 'shell-profiles', '--redacted', '--dry-run', '--json'], expectExit: [0] },
  ];
  if (seedBackupId) {
    jsonCases.push(
      { command: 'backup', option: 'show --json', args: ['backup', 'show', seedBackupId, '--json'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'show --changed --json', args: ['backup', 'show', seedBackupId, '--changed', '--json'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'diff --json', args: ['backup', 'diff', seedBackupId, '--json'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'diff --stat --json', args: ['backup', 'diff', seedBackupId, '--stat', '--json'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'restore --dry-run --json', args: ['backup', 'restore', seedBackupId, '--dry-run', '--json'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'restore --exact --dry-run --json', args: ['backup', 'restore', seedBackupId, '--exact', '--dry-run', '--json'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'restore --rebase --dry-run --json', args: ['backup', 'restore', seedBackupId, '--rebase', '--dry-run', '--json'], expectExit: [0], needsSeedBackup: true },
      // #643: a redacted export writes only inside the sandbox work directory.
      { command: 'backup', option: 'export --redact --json', args: ['backup', 'export', seedBackupId, path.join(sandbox.work, 'hm-export-redacted'), '--redact', '--json'], expectExit: [0], needsSeedBackup: true }
    );
  }
  for (const jc of jsonCases) {
    add({
      id: `json:${jc.command}:${jc.option}`,
      category: 'json',
      command: jc.command,
      option: jc.option,
      args: jc.args,
      expectExit: jc.expectExit,
      expectJson: true,
      expectNoAnsi: true,
      mutatesHost: Boolean(jc.mutatesHost),
      skipReason: jc.needsSeedBackup ? seedBackupSkipReason : null,
    });
  }

  // These commands accept text and JSON. A plain request must fail as a usage error.
  const session = sandbox.session;
  const report = ['recheck', '--session', session?.sessionDir || path.join(sandbox.work, 'session')];
  const contracts = [
    ['clone', ['matrix.hmbundle', '--dry-run', '--only', 'settings'], /Clone Preview .*profile "gold"/, (j) =>
      j?.ok === true && j.dryRun === true && j.profile === 'gold' && validateCliJsonPayload('clone', j).ok],
    ...['status', 'sync'].map((action) => {
      const source = action === 'sync' ? 'remote-cache' : 'bundled';
      return ['data', [action], new RegExp(`^Knowledge pack .+ \\(schema 1, ${source}\\)`, 'm'), (j) =>
        j?.ok === true && j.action === action && j.source === source && j.offline === false &&
        validateCliJsonPayload('data', j).ok];
    }),
    ['workspace', ['list'], /Workspace layouts[\s\S]*matrix/, (j) =>
      j?.ok && j.default === 'matrix' && Array.isArray(j.layouts) && j.layouts.some((l) => l?.name === 'matrix' && l.origin === 'repo')],
    ['telemetry', ['status'], /Effective status:\s+OFF/, (j) =>
      j?.subcommand === 'status' && j.enabled === false && j.networkTransmission === false],
    ['troubleshoot-report', report, /^Queued Doctor recheck /, (j) =>
      j?.ok === true && j.queued === true && j.type === 'recheck' && session && j.sessionId === session.sessionId &&
      drainTroubleshootOutbox(session.sessionDir, { autoAck: false }).events?.some((e) => e.type === j.type && e.eventId === j.eventId)],
  ];
  for (const [command, args, textPattern, checkJson] of contracts) {
    for (const format of ['json', 'text', 'plain']) {
      const flags = format === 'text' ? ['--format', 'text'] : ['--' + format];
      const invalid = format === 'plain';
      add({
        id: `${format}:${command}:${args[0]}`, category: invalid ? 'invalid' : format,
        command, option: [args[0], ...flags].join(' '), args: [command, ...args, ...flags],
        expectExit: [invalid ? 2 : 0], expectJson: format === 'json', expectNoAnsi: true,
        expectNonEmptyStderr: invalid, sharedCoordDir: command === 'troubleshoot-report',
        validate(res) {
          const output = res.stdout + res.stderr;
          const leaks = findIdentityLeaks(output, { expectedDirs: [sandbox.tmp], secret: session?.token });
          if (leaks.length) return [{ rule: 'privacy', detail: leaks.join(', '), excerptOverride: '[private]' }];
          if (invalid) return res.stderr.includes('--plain') ? [] : [{ rule: 'plain-rejection', detail: 'Missing --plain diagnostic' }];
          const ok = format === 'json' ? checkJson(evaluateJsonOutput(res.stdout, res.stderr, res.status, [0]).parsed) : textPattern.test(res.stdout);
          return ok ? [] : [{ rule: 'output-contract', detail: `Unexpected ${command} ${format} output` }];
        },
      });
    }
  }

  // --- Phase B2: --plain Tab-Separated Record Contract on EVERY command that accepts --plain ---
  // Each `--json` case above becomes a `--plain` case when the command registers `--plain`, so a command
  // that gains `--plain` gets a case without an edit here. FORCE_COLOR=1 proves `--plain` wins over color.
  const plainCommands = new Set(meta.commandSpecs.filter((sp) => sp.allowedFlags.includes('--plain')).map((sp) => sp.name));
  if (meta.rootAllowedFlags.includes('--plain')) plainCommands.add('root');
  for (const jc of jsonCases) {
    // `noPlain`: the subcommand rejects `--plain` (exit 2, like `hm rules sync`), so it has no plain twin.
    if (!plainCommands.has(jc.command) || !jc.args.includes('--json') || jc.noPlain) continue;
    const option = jc.option.replace('--json', '--plain');
    add({
      id: `plain:${jc.command}:${option}`,
      category: 'plain',
      command: jc.command,
      option,
      args: jc.args.map((a) => (a === '--json' ? '--plain' : a)),
      envPatch: { NO_COLOR: undefined, FORCE_COLOR: '1' },
      expectExit: jc.expectExit,
      expectPlain: true,
      expectNoAnsi: true,
      mutatesHost: Boolean(jc.mutatesHost),
      skipReason: jc.needsSeedBackup ? seedBackupSkipReason : null,
    });
  }

  // --- Phase B3: -q / --quiet Contract: no informational stdout, machine and query output preserved ---
  for (const quietFlag of ['-q', '--quiet']) {
    const quietCases = [
      { command: 'refresh', option: quietFlag, args: ['refresh', quietFlag], expectEmptyStdout: true },
      { command: 'doctor', option: quietFlag, args: ['doctor', quietFlag], expectEmptyStdout: true },
      { command: 'doctor', option: `--fix --dry-run ${quietFlag}`, args: ['doctor', '--fix', '--dry-run', quietFlag], expectEmptyStdout: true },
      { command: 'status', option: `--json ${quietFlag}`, args: ['status', '--json', '--no-desktop', quietFlag], expectJson: true },
      // The sandbox has no installed harness, so `status --plain` prints zero records with or without -q:
      // this case checks the exit code and the record format only.
      { command: 'status', option: `--plain ${quietFlag}`, args: ['status', '--plain', '--no-desktop', quietFlag], expectPlain: true },
      { command: 'config', option: quietFlag, args: ['config', quietFlag], expectNonEmptyStdout: true },
    ];
    for (const qc of quietCases) {
      add({
        id: `quiet:${qc.command}:${qc.option}`,
        category: 'quiet',
        command: qc.command,
        option: qc.option,
        args: qc.args,
        expectExit: [0],
        expectEmptyStdout: Boolean(qc.expectEmptyStdout),
        expectNonEmptyStdout: Boolean(qc.expectNonEmptyStdout),
        expectJson: Boolean(qc.expectJson),
        expectPlain: Boolean(qc.expectPlain),
        expectNoAnsi: true,
      });
    }
  }

  // --- Phase C: --ascii Strict Printable ASCII Contract ---
  const asciiCases = [
    { command: 'root', option: '--help --ascii', args: ['--help', '--ascii'] },
    { command: 'root', option: '--version --ascii', args: ['--version', '--ascii'] },
    { command: 'root', option: '--no-input --ascii', args: ['--no-input', '--ascii', '--no-desktop'] },
    { command: 'status', option: '--ascii', args: ['status', '--ascii', '--no-desktop'] },
    { command: 'check', option: '--ascii', args: ['check', '--ascii', '--no-desktop'] },
    { command: 'refresh', option: '--ascii', args: ['refresh', '--ascii'] },
    { command: 'doctor', option: '--ascii', args: ['doctor', '--ascii'] },
    { command: 'doctor', option: '--project --ascii', args: ['doctor', '--project', '--cwd', sandbox.work, '--ascii'], expectExit: [0, 1] },
    { command: 'doctor', option: '--report --ascii', args: ['doctor', '--report', '--ascii'] },
    { command: 'doctor', option: '--fix --dry-run --ascii', args: ['doctor', '--fix', '--dry-run', '--ascii'] },
    { command: 'repair', option: '--all --ascii', args: ['repair', '--all', '--ascii'], mutatesHost: true },
    { command: 'dedupe', option: '--dry-run --ascii', args: ['dedupe', '--dry-run', '--ascii'] },
    { command: 'clean', option: '--dry-run --ascii', args: ['clean', '--dry-run', '--ascii'] },
    { command: 'discover', option: '--ascii', args: ['discover', '--limit', '3', '--no-desktop', '--ascii'] },
    { command: 'discover', option: 'skills --ascii', args: ['discover', 'skills', '--category', 'workflow', '--limit', '3', '--no-desktop', '--ascii'] },
    { command: 'desktop', option: '--ascii', args: ['desktop', '--ascii'] },
    { command: 'ps', option: '--ascii', args: ['ps', '--ascii'] },
    { command: 'ecosystem', option: '--ascii', args: ['ecosystem', '--ascii'] },
    { command: 'mcp', option: '--ascii', args: ['mcp', '--ascii'] },
    { command: 'mcp', option: '--grouped --ascii', args: ['mcp', '--grouped', '--ascii'] },
    { command: 'skills', option: '--ascii', args: ['skills', '--ascii'] },
    { command: 'lsp', option: '--ascii', args: ['lsp', '--ascii'] },
    { command: 'rules', option: '--ascii', args: ['rules', '--ascii'] },
    { command: 'rules', option: '--budget --ascii', args: ['rules', '--budget', '--cwd', sandbox.work, '--ascii'] },
    { command: 'rules', option: '--effective --ascii', args: ['rules', '--effective', '--cwd', sandbox.work, '--ascii'] },
    { command: 'hooks', option: '--ascii', args: ['hooks', '--ascii'] },
    { command: 'statusline', option: '--ascii', args: ['statusline', '--ascii'] },
    { command: 'sessions', option: '--ascii', args: ['sessions', '--ascii'] },
    { command: 'log', option: '--ascii', args: ['log', '--ascii'] },
    { command: 'changelog', option: 'claude --ascii', args: ['changelog', 'claude', '--ascii'], expectExit: [0, 1] },
    { command: 'config', option: '--ascii', args: ['config', '--ascii'] },
    { command: 'backup', option: 'list --ascii', args: ['backup', 'list', '--ascii'] },
    { command: 'registry', option: 'status --ascii', args: ['registry', 'status', '--ascii'] },
    { command: 'update', option: '--check --ascii', args: ['update', '--check', '--ascii'], expectExit: [0, 1] },
    { command: 'wsl', option: '--ascii', args: ['wsl', '--ascii'] },
    { command: 'bug-report', option: '--no-diagnostics --ascii', args: ['bug-report', '--no-diagnostics', '--ascii'] },
    { command: 'remote', option: 'sessions --ascii', args: ['remote', 'sessions', '--ascii'] },
    { command: 'completion', option: 'pwsh --ascii', args: ['completion', 'pwsh', '--ascii'] },
    { command: 'completion', option: 'bash --ascii', args: ['completion', 'bash', '--ascii'] },
    { command: 'completion', option: 'zsh --ascii', args: ['completion', 'zsh', '--ascii'] },
    { command: 'completion', option: 'fish --ascii', args: ['completion', 'fish', '--ascii'] },
    { command: 'completion', option: 'powershell --ascii', args: ['completion', 'powershell', '--ascii'] },
    { command: 'help', option: 'doctor --ascii', args: ['help', 'doctor', '--ascii'] },
    { command: 'version', option: '--ascii', args: ['version', '--ascii'] },
  ];
  for (const ac of asciiCases) {
    add({
      id: `ascii:${ac.command}:${ac.option}`,
      category: 'ascii',
      command: ac.command,
      option: ac.option,
      args: ac.args,
      expectExit: ac.expectExit || [0],
      expectAscii: true,
      expectNoAnsi: true,
      mutatesHost: Boolean(ac.mutatesHost),
    });
  }

  // --- Phase D: --no-color & NO_COLOR=1 Zero-ANSI Contract ---
  const noColorTargets = [
    ['root', ['--help']],
    ['status', ['status', '--no-desktop']],
    ['doctor', ['doctor']],
    ['discover', ['discover', '--limit', '2', '--no-desktop']],
    ['ecosystem', ['ecosystem']],
    ['config', ['config']],
    ['backup', ['backup', 'list']],
    ['bug-report', ['bug-report', '--no-diagnostics']],
    ['remote', ['remote', 'sessions']],
    ['wsl', ['wsl']],
  ];
  for (const [cmdName, baseArgs] of noColorTargets) {
    // --no-color MUST override FORCE_COLOR=1
    add({
      id: `no-color:flag:${cmdName}`,
      category: 'no-color',
      command: cmdName,
      option: '--no-color (FORCE_COLOR=1)',
      args: [...baseArgs, '--no-color'],
      envPatch: { NO_COLOR: undefined, FORCE_COLOR: '1' },
      expectExit: [0],
      expectNoAnsi: true,
    });
    // NO_COLOR=1 MUST override --color and FORCE_COLOR=1
    add({
      id: `no-color:env:${cmdName}`,
      category: 'no-color',
      command: cmdName,
      option: 'NO_COLOR=1 (--color)',
      args: [...baseArgs, '--color'],
      envPatch: { NO_COLOR: '1', FORCE_COLOR: '1' },
      expectExit: [0],
      expectNoAnsi: true,
    });
  }

  // --- Phase E: Documented Options Sweep ---
  const saveBugReportFile = path.join(sandbox.outDir, 'bug-report-matrix.md');
  const saveDoctorBugReportFile = path.join(sandbox.outDir, 'doctor-bug-report-matrix.md');
  const exportDir = path.join(sandbox.outDir, 'backup-export');
  const remoteTokenFile = path.join(sandbox.outDir, REMOTE_TOKEN_FILE_NAME);
  const missingSessionFile = path.join(sandbox.outDir, 'no-such-remote-session.json');

  const optionSweepCases = [
    // Global flags accepted on commands
    { command: 'status', option: '--debug', args: ['status', '--no-desktop', '--debug'], expectExit: [0], expectStderrContains: '[hm:debug' },
    { command: 'status', option: '-d', args: ['status', '--no-desktop', '-d'], expectExit: [0], expectStderrContains: '[hm:debug' },
    { command: 'status', option: '--debug --json', args: ['status', '--no-desktop', '--debug', '--json'], expectExit: [0], expectJson: true, expectStderrContains: '[hm:debug' },
    { command: 'status', option: '--ci', args: ['status', '--no-desktop', '--ci', '--json'], expectExit: [0], expectJson: true },
    { command: 'status', option: '--no-pager', args: ['status', '--no-desktop', '--no-pager'], expectExit: [0] },
    { command: 'status', option: '--no-input', args: ['status', '--no-desktop', '--no-input'], expectExit: [0] },
    { command: 'status', option: '--timeout 5s', args: ['status', '--no-desktop', '--timeout', '5s'], expectExit: [0] },
    { command: 'status', option: '--timeout=5000ms', args: ['status', '--no-desktop', '--timeout=5000ms'], expectExit: [0] },
    { command: 'status', option: '--offline', args: ['status', '--no-desktop', '--offline'], expectExit: [0] },
    { command: 'status', option: '--trace-net', args: ['status', '--no-desktop', '--offline', '--trace-net'], expectExit: [0] },
    { command: 'status', option: '--theme dracula', args: ['status', '--no-desktop', '--theme', 'dracula'], expectExit: [0] },
    { command: 'status', option: '--theme=dracula', args: ['status', '--no-desktop', '--theme=dracula'], expectExit: [0] },
    { command: 'status', option: '--nerd', args: ['status', '--no-desktop', '--nerd'], expectExit: [0] },
    { command: 'status', option: '--no-nerd', args: ['status', '--no-desktop', '--no-nerd'], expectExit: [0] },
    { command: 'status', option: '--unicode', args: ['status', '--no-desktop', '--unicode'], expectExit: [0] },
    { command: 'status', option: '--simple', args: ['status', '--no-desktop', '--simple'], expectExit: [0] },
    { command: 'status', option: '--full', args: ['status', '--no-desktop', '--full'], expectExit: [0] },
    { command: 'status', option: '--mouse', args: ['status', '--no-desktop', '--mouse'], expectExit: [0] },
    { command: 'status', option: '--no-mouse', args: ['status', '--no-desktop', '--no-mouse'], expectExit: [0] },
    { command: 'status', option: '--desktop', args: ['status', '--desktop'], expectExit: [0] },
    // Command-specific flags
    { command: 'rules', option: '--effective --cwd', args: ['rules', '--effective', '--cwd', sandbox.work], expectExit: [0] },
    { command: 'rules', option: 'sync --dry-run --source --targets --on-drift', args: ['rules', 'sync', '--dry-run', '--source', 'AGENTS.md', '--targets', 'claude,gemini', '--on-drift', 'keep-local', '--cwd', sandbox.work], expectExit: [0] },
    { command: 'rules', option: 'sync --dry-run --all --prune', args: ['rules', 'sync', '--dry-run', '--all', '--prune', '--cwd', sandbox.work], expectExit: [0] },
    { command: 'rules', option: 'lazy-load --all --globs --dry-run', args: ['rules', 'lazy-load', '--all', '--globs', '**/*.ts', '--dry-run', '--cwd', sandbox.work], expectExit: [0] },
    { command: 'skills', option: 'lazy-load --disable-model-invocation --dry-run', args: ['skills', 'lazy-load', 'missing-skill', '--disable-model-invocation', '--dry-run', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'skills', option: 'lazy-load --paths --dry-run', args: ['skills', 'lazy-load', 'missing-skill', '--paths', 'src/**', '--dry-run', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'mcp', option: 'sync --dry-run --targets --on-drift', args: ['mcp', 'sync', '--dry-run', '--targets', 'gemini,codex', '--on-drift', 'keep-local', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'statusline', option: 'sync --dry-run --preset --targets --on-drift', args: ['statusline', 'sync', '--dry-run', '--preset', 'full', '--targets', 'claude,codex', '--on-drift', 'keep-local'], expectExit: [0, 1] },
    { command: 'statusline', option: 'sync --dry-run --segments --source', args: ['statusline', 'sync', '--dry-run', '--segments', 'model,cwd', '--source', 'statusline.json'], expectExit: [0, 1] },
    { command: 'statusline', option: 'render --segments', args: ['statusline', 'render', '--segments', 'model,cwd'], expectExit: [0] },
    { command: 'statusline', option: '--cwd', args: ['statusline', '--cwd', sandbox.work], expectExit: [0] },
    // #299: the usage summary reads only local session logs under the sandbox home.
    { command: 'usage', option: '--days --json', args: ['usage', '--days', '7', '--json'], expectExit: [0] },
    { command: 'usage', option: '--plain', args: ['usage', '--plain'], expectExit: [0] },
    { command: 'sessions', option: '--usage', args: ['sessions', '--usage'], expectExit: [0] },
    { command: 'sessions', option: '--usage --plain', args: ['sessions', '--usage', '--plain'], expectExit: [0] },
    { command: 'sessions', option: '--usage --days --json', args: ['sessions', '--usage', '--days', '14', '--json'], expectExit: [0] },
    // #290: `hm dotfiles status` is read-only. The `--wsl` row is skipped on Windows unless real WSL is allowed.
    { command: 'dotfiles', option: 'status --repo --json', args: ['dotfiles', 'status', '--repo', sandbox.work, '--json'], expectExit: [0, 1] },
    { command: 'dotfiles', option: 'status --source --wsl --json', args: ['dotfiles', 'status', '--source', sandbox.work, '--wsl', '--json'], expectExit: [0, 1] },
    // #643: `--fail-on-secrets` exits 1 only when the source holds secrets; `protect --dry-run` writes nothing
    // (`--hook` exits 1 when the sandbox work directory is not a git repository).
    { command: 'dotfiles', option: 'status --source --fail-on-secrets --json', args: ['dotfiles', 'status', '--source', sandbox.work, '--fail-on-secrets', '--json'], expectExit: [0, 1] },
    { command: 'dotfiles', option: 'protect --source --hook --dry-run --json', args: ['dotfiles', 'protect', '--source', sandbox.work, '--hook', '--dry-run', '--json'], expectExit: [0, 1] },
    // The sandbox installs no harness, so `hm launch` parses its mode flags and then stops at the
    // missing-binary check (exit 1) before it plans any multiplexer command.
    { command: 'status', option: '-v (verbose)', args: ['status', '--no-desktop', '-v'], expectExit: [0], expectStderrContains: '[hm:debug' },
    { command: 'status', option: '--verbose', args: ['status', '--no-desktop', '--verbose'], expectExit: [0], expectStderrContains: '[hm:debug' },
    { command: 'status', option: '--format json', args: ['status', '--no-desktop', '--format', 'json'], expectExit: [0], expectJson: true },
    { command: 'status', option: '--format plain', args: ['status', '--no-desktop', '--format', 'plain'], expectExit: [0] },
    { command: 'status', option: '--format text', args: ['status', '--no-desktop', '--format', 'text'], expectExit: [0] },
    { command: 'launch', option: '--dry-run --split', args: ['launch', 'claude', '--dry-run', '--split', '--cwd', sandbox.work], expectExit: [1], expectStderrContains: 'is not installed' },
    { command: 'launch', option: '--dry-run --window', args: ['launch', 'claude', '--dry-run', '--window', '--cwd', sandbox.work], expectExit: [1], expectStderrContains: 'is not installed' },
    { command: 'launch', option: '--dry-run --new-session', args: ['launch', 'claude', '--dry-run', '--new-session', '--cwd', sandbox.work], expectExit: [1], expectStderrContains: 'is not installed' },
    { command: 'check', option: '--fresh', args: ['check', '--fresh', '--no-desktop'], expectExit: [0] },
    { command: 'doctor', option: '--project --ci --format github', args: ['doctor', '--project', '--ci', '--format', 'github', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'doctor', option: '--project --ci --strict', args: ['doctor', '--project', '--ci', '--strict', '--cwd', sandbox.work], expectExit: [0, 1] },
    { command: 'doctor', option: 'fix -n', args: ['doctor', 'fix', '-n'], expectExit: [0] },
    { command: 'doctor', option: 'fix --safe-only --dry-run', args: ['doctor', 'fix', '--safe-only', '--dry-run'], expectExit: [0] },
    { command: 'doctor', option: '--fix -n', args: ['doctor', '--fix', '-n'], expectExit: [0] },
    { command: 'doctor', option: '--fix --safe-only --dry-run', args: ['doctor', '--fix', '--safe-only', '--dry-run'], expectExit: [0] },
    { command: 'doctor', option: '--bug-report --save', args: ['doctor', '--bug-report', '--title', 'Doc test', '--description', 'Desc', '--save', saveDoctorBugReportFile], expectExit: [0] },
    { command: 'mcp-server', option: '--allow-write', args: ['mcp-server', '--allow-write'], expectExit: [0] },
    { command: 'mcp-server', option: '--allow-network --offline', args: ['mcp-server', '--allow-network', '--offline'], expectExit: [0] },
    { command: 'doctor', option: '--live --allow-workspace-mcp --json', args: ['doctor', '--live', '--allow-workspace-mcp', '--json'], expectExit: [0], expectJson: true },
    { command: 'dedupe', option: '-n', args: ['dedupe', '-n'], expectExit: [0] },
    { command: 'clean', option: '-n', args: ['clean', '-n'], expectExit: [0] },
    { command: 'clean', option: '--all --dry-run', args: ['clean', '--all', '--dry-run'], expectExit: [0] },
    { command: 'clean', option: '--purge --dry-run', args: ['clean', '--purge', '--dry-run'], expectExit: [0] },
    { command: 'discover', option: 'all --limit all', args: ['discover', 'all', '--limit', 'all', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'new', args: ['discover', 'new', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'cli', args: ['discover', 'cli', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'apps', args: ['discover', 'apps', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'utils', args: ['discover', 'utils', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'mcp', args: ['discover', 'mcp', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: 'lsp', args: ['discover', 'lsp', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'discover', option: '--fresh', args: ['discover', 'cli', '--fresh', '--limit', '3', '--no-desktop'], expectExit: [0] },
    { command: 'skills', option: '--diff', args: ['skills', '--diff', 'nonexistent-skill-xyz'], expectExit: [0, 1] },
    // #583: skill drift sync previews. The applying run (`--yes`) is a host-mutating JSON case.
    { command: 'skills', option: 'sync --dry-run --all', args: ['skills', 'sync', '--dry-run', '--all'], expectExit: [0] },
    { command: 'skills', option: 'sync <name> --dry-run', args: ['skills', 'sync', 'nonexistent-skill-xyz', '--dry-run'], expectExit: [0, 1] },
    { command: 'skills', option: 'sync --strategy copy -n --all', args: ['skills', 'sync', '--strategy', 'copy', '-n', '--all'], expectExit: [0] },
    { command: 'skills', option: 'sync --source --dry-run --all', args: ['skills', 'sync', '--source', 'claude', '--dry-run', '--all'], expectExit: [0, 1] },
    { command: 'install', option: '--no-desktop (nonexistent)', args: ['install', 'nonexistent-item-xyz', '--no-desktop'], expectExit: [1] },
    // #613: MCP harness selection; dry runs never touch the sandbox harness configs.
    { command: 'install', option: '--dry-run --all-harnesses --json', args: ['install', 'mcp-github', '--dry-run', '--all-harnesses', '--json'], expectExit: [0], expectJson: true },
    { command: 'install', option: '-n --harnesses --json', args: ['install', 'mcp-github', '-n', '--harnesses', 'claude', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'install', option: '--dry-run --no-configure --force', args: ['install', 'mcp-github', '--dry-run', '--no-configure', '--force'], expectExit: [0] },
    { command: 'install', option: '--dry-run --no-configure -f', args: ['install', 'mcp-github', '--dry-run', '--no-configure', '-f'], expectExit: [0] },
    // #617: skill harness links; dry runs never touch the sandbox skill roots.
    { command: 'install', option: 'skill --dry-run --all-harnesses --json', args: ['install', 'skill-humanizer', '--dry-run', '--all-harnesses', '--json'], expectExit: [0], expectJson: true },
    { command: 'install', option: 'skill --dry-run --strategy copy --json', args: ['install', 'skill-humanizer', '--dry-run', '--strategy', 'copy', '--json'], expectExit: [0], expectJson: true },
    { command: 'install', option: 'skill --dry-run --no-link', args: ['install', 'skill-humanizer', '--dry-run', '--no-link'], expectExit: [0] },
    // #614: uninstall previews. The sandbox has none of these installed, so they exit 1 (NOT_INSTALLED) without a change.
    { command: 'uninstall', option: '--dry-run --json', args: ['uninstall', 'mcp-github', '--dry-run', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'uninstall', option: '-n --harnesses --keep-package', args: ['uninstall', 'mcp-github', '-n', '--harnesses', 'claude', '--keep-package'], expectExit: [0, 1] },
    { command: 'uninstall', option: '--dry-run --yes --force', args: ['uninstall', 'util-tokenade', '--dry-run', '--yes', '--force'], expectExit: [0, 1] },
    { command: 'uninstall', option: 'remove alias -n -y -f', args: ['remove', 'skill-superpowers', '-n', '-y', '-f'], expectExit: [0, 1] },
    { command: 'uninstall', option: 'harness refused', args: ['uninstall', 'claude', '--dry-run'], expectExit: [1] },
    { command: 'update', option: '(nonexistent)', args: ['update', 'nonexistent-harness-xyz'], expectExit: [1] },
    { command: 'config', option: 'theme list', args: ['config', 'theme', 'list'], expectExit: [0] },
    // #645: hm undo / hm backup rollback filter flags (--harness, --path, --action)
    { command: 'undo', option: '--dry-run --harness --path --json', args: ['undo', '--dry-run', '--harness', 'claude', '--path', 'settings.json', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'backup', option: 'rollback --dry-run --action --json', args: ['backup', 'rollback', '--dry-run', '--action', 'config', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'setup', option: '--json', args: ['setup', '--json'], expectExit: [0], expectJson: true },
    { command: 'setup', option: '--scope harnesses --json', args: ['setup', '--scope', 'harnesses', '--json'], expectExit: [0], expectJson: true },
    { command: 'setup', option: '--scope hm --json', args: ['setup', '--scope', 'hm', '--json'], expectExit: [0], expectJson: true },
    { command: 'setup', option: '--apply-recommended --dry-run --json', args: ['setup', '--apply-recommended', '--dry-run', '--json'], expectExit: [0], expectJson: true },
    { command: 'setup', option: '--reset --dry-run --json', args: ['setup', '--reset', '--dry-run', '--json'], expectExit: [0], expectJson: true },
    { command: 'log', option: '--action --limit', args: ['log', '--action', 'update', '--limit', '5'], expectExit: [0] },
    { command: 'log', option: 'clear --yes', args: ['log', 'clear', '--yes'], expectExit: [0] },
    { command: 'log', option: '--clear --yes', args: ['log', '--clear', '--yes'], expectExit: [0] },
    // Earlier cases can populate the shared journal. Keep uploads in dry-run mode.
    { command: 'errors', option: '--json', args: ['errors', '--json'], expectExit: [0], expectJson: true },
    { command: 'errors', option: 'list --all --refresh', args: ['errors', 'list', '--all', '--refresh'], expectExit: [0] },
    { command: 'errors', option: 'upload --dry-run --dismiss-offline --json --yes -y', args: ['errors', 'upload', '--dry-run', '--dismiss-offline', '--json', '--yes', '-y'], expectExit: [0], expectJson: true },
    { command: 'errors', option: 'upload -n --select', args: ['errors', 'upload', '-n', '--select'], expectExit: [0] },
    { command: 'errors', option: 'import (missing bundle) --upload --merge --dry-run', args: ['errors', 'import', '--upload', '--merge', '--dry-run'], expectExit: [2] },
    { command: 'errors', option: 'dismiss (missing id)', args: ['errors', 'dismiss'], expectExit: [2] },
    { command: 'errors', option: 'clear --yes', args: ['errors', 'clear', '--yes'], expectExit: [0] },
    // #517: bare `hm update` is the self-update command; `--check` / `--dry-run` keep these read-only.
    { command: 'update', option: '--check --force', args: ['update', '--check', '--force'], expectExit: [0, 1] },
    { command: 'update', option: '--check -f', args: ['update', '--check', '-f'], expectExit: [0, 1] },
    { command: 'update', option: 'self --check --yes -y', args: ['update', 'self', '--check', '--yes', '-y'], expectExit: [0, 1] },
    // #935: read-only update preview modes (--dry-run/-n and --check on targets, --all, and self-update).
    { command: 'update', option: '--dry-run --json', args: ['update', '--dry-run', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'update', option: '--all --dry-run --json', args: ['update', '--all', '--dry-run', '--json'], expectExit: [0], expectJson: true },
    { command: 'update', option: '--all --check --json', args: ['update', '--all', '--check', '--json'], expectExit: [0], expectJson: true },
    { command: 'update', option: 'target --check (not installed)', args: ['update', 'claude', '--check'], expectExit: [1] },
    { command: 'update', option: 'target -n (not installed)', args: ['update', 'claude', '-n'], expectExit: [1] },
    // #1060: read-only `hm update-node` preview modes (--dry-run/-n, --check, --relaunch, --json).
    { command: 'update-node', option: '--dry-run --relaunch --json', args: ['update-node', '--dry-run', '--relaunch', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'update-node', option: '--check --json', args: ['update-node', '--check', '--json'], expectExit: [0, 1], expectJson: true },
    // #254: root `hm --update` / `-U` dispatch to `hm update`.
    { command: 'update', option: 'root --update --check', args: ['--update', '--check'], expectExit: [0, 1] },
    { command: 'update', option: 'root -U --check', args: ['-U', '--check'], expectExit: [0, 1] },
    { command: 'wsl', option: '--shutdown -n', args: ['wsl', '--shutdown', '-n'], expectExit: wslDryRunExit },
    { command: 'bug-report', option: '--no-diagnostics --save', args: ['bug-report', '--no-diagnostics', '--save', saveBugReportFile], expectExit: [0] },
    { command: 'bug-report', option: '--no-diagnostics --output -', args: ['bug-report', '--no-diagnostics', '--output', '-'], expectExit: [0] },
    { command: 'bug-report', option: '--no-diagnostics -o -', args: ['bug-report', '--no-diagnostics', '-o', '-'], expectExit: [0] },
    { command: 'bug-report', option: '--diagnostics --cwd', args: ['bug-report', '--diagnostics', '--cwd', sandbox.work, '--json'], expectExit: [0], expectJson: true },
    // Flag coverage: confirmation flags on dry runs, and remote client flags against targets that do not exist
    { command: 'dedupe', option: '--dry-run --yes', args: ['dedupe', '--dry-run', '--yes'], expectExit: [0] },
    { command: 'clean', option: '-n -y', args: ['clean', '-n', '-y'], expectExit: [0] },
    { command: 'remote', option: 'info --pid --json', args: ['remote', 'info', '--pid', '999999', '--json'], expectExit: [1], expectJson: true },
    { command: 'remote', option: 'info --session --json', args: ['remote', 'info', '--session', missingSessionFile, '--json'], expectExit: [1], expectJson: true },
    { command: 'remote', option: 'info --session-file --json', args: ['remote', 'info', '--session-file', missingSessionFile, '--json'], expectExit: [1], expectJson: true },
    { command: 'remote', option: 'info --url --token-file --ca --json', args: ['remote', 'info', '--url', 'http://127.0.0.1:1', '--token-file', remoteTokenFile, '--ca', remoteTokenFile, '--json'], expectExit: [1], expectJson: true },
    { command: 'remote', option: 'screen --ansi --hitmap --pid', args: ['remote', 'screen', '--ansi', '--hitmap', '--pid', '999999'], expectExit: [1] },
    { command: 'remote', option: 'wait --idle --tab --modal --text --pid', args: ['remote', 'wait', '--idle', '--tab', 'discover', '--modal', 'none', '--text', 'matrix', '--pid', '999999'], expectExit: [1] },
    { command: 'remote', option: 'screen --geometry --pid', args: ['remote', 'screen', '--geometry', '--pid', '999999'], expectExit: [1] },
    { command: 'remote', option: 'resize 100 30 --pid', args: ['remote', 'resize', '100', '30', '--pid', '999999'], expectExit: [1] },
    { command: 'remote', option: 'screenshot --out --pid', args: ['remote', 'screenshot', '--out', path.join(sandbox.outDir, 'matrix.svg'), '--pid', '999999'], expectExit: [1] },
    { command: 'remote', option: 'record --out --pid', args: ['remote', 'record', '--out', path.join(sandbox.outDir, 'matrix-tape.json'), '--pid', '999999'], expectExit: [1] },
    { command: 'fleet', option: 'add url --token-env --json', args: ['fleet', 'add', 'url:https://127.0.0.1:45821', '--token-env', 'HM_REMOTE_MATRIX_TOKEN', '--force', '--json'], expectExit: [0], expectJson: true },
    { command: 'fleet', option: 'list --plain', args: ['fleet', 'list', '--plain'], expectExit: [0] },
    { command: 'fleet', option: 'remove missing --json', args: ['fleet', 'remove', 'no-such-matrix-host', '--json'], expectExit: [1], expectJson: true },
    { command: 'wsl', option: '--scan --json', args: ['wsl', '--scan', '--json'], expectExit: [0], expectJson: true },
    { command: 'wsl', option: 'stop Ubuntu --dry-run --json', args: ['wsl', 'stop', 'Ubuntu', '--dry-run', '--json'], expectExit: [0, 1], expectJson: true },
    { command: 'wsl', option: 'shutdown -n', args: ['wsl', 'shutdown', '-n'], expectExit: wslDryRunExit },
    { command: 'wsl', option: '--stop --dry-run --json', args: ['wsl', '--stop', '--dry-run', '--json'], expectExit: wslDryRunExit, expectJson: true },
  ];
  if (seedBackupId) {
    optionSweepCases.push(
      { command: 'backup', option: 'restore -n', args: ['backup', 'restore', seedBackupId, '-n'], expectExit: [0], needsSeedBackup: true },
      { command: 'backup', option: 'export', args: ['backup', 'export', seedBackupId, exportDir], expectExit: [0], needsSeedBackup: true }
    );
  }
  for (const oc of optionSweepCases) {
    add({
      id: `opt:${oc.command}:${oc.option}`,
      category: 'options',
      command: oc.command,
      option: oc.option,
      args: oc.args,
      expectExit: oc.expectExit,
      expectJson: Boolean(oc.expectJson),
      expectNoAnsi: true,
      expectStderrContains: oc.expectStderrContains || null,
      skipReason: oc.needsSeedBackup ? seedBackupSkipReason : null,
    });
  }

  // --- Phase F: Negative / Invalid Option & Error Handling (MUST exit 2, clear stderr, zero stack traces) ---
  const negativeCases = [
    { command: 'root', option: 'unknown-subcommand', args: ['not-a-real-subcommand-xyz'] },
    { command: 'root', option: '--unknown-flag', args: ['--definitely-unknown-flag-xyz'] },
    { command: 'status', option: '--grouped (wrong cmd)', args: ['status', '--grouped'] },
    { command: 'skills', option: 'sync (no name or --all)', args: ['skills', 'sync'] },
    { command: 'skills', option: 'sync --strategy bogus', args: ['skills', 'sync', '--all', '--strategy', 'bogus'] },
    { command: 'skills', option: '--all (sync only)', args: ['skills', '--all'] },
    { command: 'skills', option: 'sync --plain', args: ['skills', 'sync', '--all', '--plain'] },
    { command: 'lsp', option: '--budget (wrong cmd)', args: ['lsp', '--budget'] },
    { command: 'completion', option: '--json (wrong cmd)', args: ['completion', 'pwsh', '--json'] },
    { command: 'completion', option: 'unsupported shell', args: ['completion', 'tcsh'] },
    { command: 'status', option: 'stray positional', args: ['status', 'bogus-positional', '--plain'] },
    { command: 'desktop', option: 'stray positional', args: ['desktop', 'foo'] },
    { command: 'ecosystem', option: 'stray positional', args: ['ecosystem', 'foo'] },
    { command: 'version', option: 'stray positional', args: ['version', 'foo'] },
    { command: 'completion', option: 'missing arg', args: ['completion'] },
    { command: 'install', option: 'missing arg', args: ['install'] },
    { command: 'install', option: '--harnesses unknown id', args: ['install', 'mcp-github', '--harnesses', 'not-a-harness', '--dry-run'] },
    { command: 'install', option: '--all-harnesses on a non-MCP item', args: ['install', 'gemini', '--all-harnesses', '--dry-run'] },
    { command: 'install', option: '--harnesses with --no-configure', args: ['install', 'mcp-github', '--harnesses', 'claude', '--no-configure', '--dry-run'] },
    { command: 'install', option: '--strategy on a non-skill item', args: ['install', 'mcp-github', '--strategy', 'copy', '--dry-run'] },
    { command: 'install', option: '--no-link on a non-skill item', args: ['install', 'mcp-github', '--no-link', '--dry-run'] },
    { command: 'install', option: '--strategy bad value', args: ['install', 'skill-humanizer', '--strategy', 'move', '--dry-run'] },
    { command: 'uninstall', option: 'missing arg', args: ['uninstall'] },
    { command: 'uninstall', option: '--harnesses unknown id', args: ['uninstall', 'mcp-github', '--harnesses', 'not-a-harness', '--dry-run'] },
    { command: 'uninstall', option: '--keep-package on a non-MCP item', args: ['uninstall', 'util-tokenade', '--keep-package', '--dry-run'] },
    { command: 'uninstall', option: '--all-harnesses (install only)', args: ['uninstall', 'mcp-github', '--all-harnesses', '--dry-run'] },
    { command: 'update', option: '--apply on a harness', args: ['update', 'claude', '--apply'] },
    { command: 'update', option: '--apply --dry-run (conflict)', args: ['update', '--apply', '--dry-run'] },
    { command: 'update', option: '--apply --check (conflict)', args: ['update', '--apply', '--check'] },
    { command: 'changelog', option: 'missing arg', args: ['changelog'] },
    { command: 'registry', option: 'missing arg', args: ['registry'] },
    { command: 'backup', option: 'missing arg', args: ['backup'] },
    { command: 'remote', option: 'missing arg', args: ['remote'] },
    { command: 'remote', option: 'unknown subaction', args: ['remote', 'not-a-subaction'] },
    { command: 'remote', option: 'spawn --cols 10', args: ['remote', 'spawn', '--cols', '10'] },
    { command: 'remote', option: 'spawn --rows 5', args: ['remote', 'spawn', '--rows', '5'] },
    { command: 'remote', option: 'spawn --scenario without --sandbox', args: ['remote', 'spawn', '--scenario', 'offline'] },
    { command: 'remote', option: 'spawn --sandbox --scenario unknown', args: ['remote', 'spawn', '--sandbox', '--scenario', 'nope'] },
    { command: 'remote', option: 'resize 10 10', args: ['remote', 'resize', '10', '10'] },
    { command: 'remote', option: 'resize non-integer', args: ['remote', 'resize', '80.5', '30'] },
    { command: 'remote', option: 'screenshot without --out', args: ['remote', 'screenshot'] },
    { command: 'remote', option: 'record without --out', args: ['remote', 'record'] },
    { command: 'remote', option: 'replay without tape', args: ['remote', 'replay'] },
    { command: 'remote', option: 'animate without tape', args: ['remote', 'animate'] },
    { command: 'remote', option: 'soak --actions 0', args: ['remote', 'soak', '--actions', '0'] },
    { command: 'remote', option: 'soak --thresholds missing file', args: ['remote', 'soak', '--thresholds', 'hm-absent-thresholds.json'] },
    // `--plain --json` fails before either output mode is chosen: stderr diagnostic only, no JSON payload.
    { command: 'status', option: '--plain --json (conflict)', args: ['status', '--plain', '--json', '--no-desktop'], expectJsonError: false },
    { command: 'root', option: '--simple --full (conflict)', args: ['--simple', '--full'] },
    { command: 'root', option: '--mouse --no-mouse (conflict)', args: ['--mouse', '--no-mouse'] },
    { command: 'root', option: '--ascii --nerd (conflict)', args: ['--ascii', '--nerd'] },
    { command: 'root', option: '--ascii --unicode (conflict)', args: ['--ascii', '--unicode'] },
    { command: 'root', option: '--color --no-color (conflict)', args: ['status', '--color', '--no-color'] },
    { command: 'status', option: '--desktop --no-desktop (conflict)', args: ['status', '--desktop', '--no-desktop'] },
    { command: 'bug-report', option: '--diagnostics --no-diagnostics (conflict)', args: ['bug-report', '--diagnostics', '--no-diagnostics'] },
    { command: 'status', option: '-v -q (conflict)', args: ['status', '-v', '-q'] },
    { command: 'status', option: '--verbose --quiet (conflict)', args: ['status', '--verbose', '--quiet'] },
    { command: 'status', option: '--format json --plain (conflict)', args: ['status', '--format', 'json', '--plain'], expectJsonError: false },
    { command: 'status', option: '--format plain --json (conflict)', args: ['status', '--format', 'plain', '--json'], expectJsonError: false },
    { command: 'remote', option: '--url --pid (conflict)', args: ['remote', '--url', 'http://127.0.0.1:1', '--pid', '99999', 'info'] },
    { command: 'remote', option: '--session --session-file (conflict)', args: ['remote', '--session', missingSessionFile, '--session-file', missingSessionFile, 'info'] },
    { command: 'remote', option: 'compare --wsl --url (conflict)', args: ['remote', 'compare', '--wsl', '--url', 'http://127.0.0.1:1'] },
    { command: 'root', option: 'fix (retired alias)', args: ['fix'] },
    { command: 'root', option: 'sync (retired alias)', args: ['sync'] },
    { command: 'root', option: 'upgrade (retired alias)', args: ['upgrade'] },
    { command: 'root', option: 'diagnostics (retired alias)', args: ['diagnostics'] },
    { command: 'discover', option: '--limit 0 (retired)', args: ['discover', '--limit', '0'] },
    { command: 'log', option: '--limit 0 (retired)', args: ['log', '--limit', '0'] },
    { command: 'repair', option: 'bare repair (missing target)', args: ['repair'] },
    { command: 'repair', option: 'bare repair --dry-run (missing target)', args: ['repair', '--dry-run'] },
    { command: 'launch', option: '--session (renamed)', args: ['launch', 'claude', '--session'] },
    { command: 'doctor', option: '--json --format github (conflict)', args: ['doctor', '--json', '--format', 'github'] },
    { command: 'refresh', option: '--local --versions (conflict)', args: ['refresh', '--local', '--versions'] },
    { command: 'refresh', option: '--wsl without --all (conflict)', args: ['refresh', '--wsl'] },
    { command: 'doctor', option: '--format xml (invalid)', args: ['doctor', '--format', 'xml'] },
    { command: 'discover', option: '--limit nope (invalid)', args: ['discover', '--limit', 'nope'] },
    { command: 'discover', option: '--category nope (invalid)', args: ['discover', 'skills', '--category', 'nonexistent-cat'] },
    { command: 'discover', option: '--feed nope (invalid)', args: ['discover', '--feed', 'nonexistent-feed'] },
    { command: 'root', option: '--timeout bogus (invalid)', args: ['status', '--timeout', 'bogus'] },
    { command: 'root', option: '--timeout -5s (invalid)', args: ['status', '--timeout', '-5s'] },
    { command: 'root', option: '--theme nonexistent (invalid)', args: ['status', '--theme', 'nonexistent-theme-xyz'] },
    { command: 'bug-report', option: '--scope bogus (invalid)', args: ['bug-report', '--scope', 'bogus'] },
    { command: 'bug-report', option: '--open --gh (conflict)', args: ['bug-report', '--no-diagnostics', '--open', '--gh'] },
    { command: 'bug-report', option: '--gh --no-input (guard)', args: ['bug-report', '--no-diagnostics', '--gh', '--no-input'] },
    { command: 'config', option: 'reset --no-input (guard)', args: ['config', 'reset', '--no-input'] },
    { command: 'config', option: 'purge --no-input (guard)', args: ['config', 'purge', '--no-input'] },
    { command: 'config', option: 'view badval (invalid)', args: ['config', 'view', 'badval'] },
  ];

  // Test unknown flag rejected with exit 2 on EVERY subcommand
  for (const spec of meta.commandSpecs) {
    negativeCases.push({
      command: spec.name,
      option: '--unknown-flag-xyz',
      args: [spec.name, '--unknown-flag-xyz'],
    });
  }

  // Test missing value for EVERY value-taking flag in both `--flag` and `--flag=` forms, on a command that
  // accepts the flag, and require the missing-value diagnostic (not an "unknown option" rejection).
  for (const vf of [...meta.valueFlags].sort()) {
    const host = resolveValueFlagHost(meta, vf);
    const expectErrorMatches = new RegExp(`Option \`${escapeRegExp(vf)}\` requires`);
    const skipReason = host ? null : `no command spec accepts value flag ${vf}`;
    const command = host ? host.command : 'root';
    const prefix = host ? host.prefix : [];
    negativeCases.push(
      { command, option: `${vf} (missing value)`, args: [...prefix, vf], expectErrorMatches, skipReason },
      { command, option: `${vf}= (empty value)`, args: [...prefix, `${vf}=`], expectErrorMatches, skipReason }
    );
  }

  for (const nc of negativeCases) {
    add({
      id: `invalid:${nc.command}:${nc.option}`,
      category: 'invalid',
      command: nc.command,
      option: nc.option,
      args: nc.args,
      expectExit: [2],
      expectNonEmptyStderr: true,
      expectNoAnsi: true,
      expectErrorMatches: nc.expectErrorMatches || null,
      // A `--json` usage error must put a structured error payload on stdout.
      expectJsonError: nc.expectJsonError ?? nc.args.includes('--json'),
      skipReason: nc.skipReason || null,
    });
  }

  return cases;
}

/**
 * Reject a `--command` / `--case` filter that selects zero cases. Runs before any sandbox exists.
 *
 * @param {ReturnType<typeof extractCliMetadataFromSource>} meta
 * @param {{ filterCommand?: string | null, caseId?: string | null }} [filters]
 */
export function validateMatrixFilters(meta, filters = {}) {
  const filterCommand = filters.filterCommand || null;
  const caseId = filters.caseId || null;
  if (!filterCommand && !caseId) return;
  const placeholder = { work: '<work>', outDir: '<out>' };
  const all = [
    { id: SETUP_BACKUP_CASE_ID, command: 'backup' },
    ...buildExecutionMatrix(meta, placeholder, { seedBackupId: SEED_BACKUP_PLACEHOLDER, wslDryRunExit: [0, 1], hostIsolation: true }),
  ];
  if (filterCommand && !all.some((c) => c.command === filterCommand)) {
    const available = [...new Set(all.map((c) => c.command))].sort().join(', ');
    throw new MatrixUsageError(`Invalid --command value "${filterCommand}". Available commands: ${available}.`);
  }
  if (caseId && !all.some((c) => c.id === caseId && (!filterCommand || c.command === filterCommand))) {
    throw new MatrixUsageError(
      `Invalid --case value "${caseId}". It selects 0 execution cases${filterCommand ? ` for --command ${filterCommand}` : ''}.`
    );
  }
}

/**
 * Cases that mutate or pin shared sandbox stores (`backups/`, `activity.jsonl`, error journal)
 * run serially after parallel cases finish so concurrent `withCliActivity` writers cannot race
 * with `log --clear`'s pre-mutation backup fingerprint check (#644).
 *
 * @param {{ command?: string, category?: string, args?: string[], sharedCoordDir?: boolean }} tc
 * @returns {boolean}
 */
export function isSerialMatrixCase(tc) {
  if (!tc || tc.category === 'help' || tc.category === 'invalid') return false;
  if (tc.sharedCoordDir) return true;
  const args = Array.isArray(tc.args) ? tc.args : [];
  if (tc.command === 'backup') return true;
  if (tc.command === 'log' && (args.includes('--clear') || args.includes('clear'))) return true;
  if (tc.command === 'errors' && args.includes('clear')) return true;
  return false;
}

/**
 * Use both phases for the full matrix and repeated cases. Windows cache writers
 * share a profile lock directory even when each has its own HM_CACHE_DIR.
 * @template T, R
 * @param {T[]} cases
 * @param {number} concurrency
 * @param {(tc: T) => Promise<R>} evaluateCase
 * @returns {Promise<R[]>}
 */
export async function runScheduledMatrixCases(cases, concurrency, evaluateCase) {
  const parallel = cases.filter((tc) => !isSerialMatrixCase(tc));
  const serial = cases.filter(isSerialMatrixCase);
  const results = await runBatch(parallel, concurrency, evaluateCase);
  for (const tc of serial) results.push(await evaluateCase(tc));
  return results;
}

// The text report prints only the first line of an excerpt. Keep the refresh checks visible
// without copying paths, URLs or error text from the child's pretty-printed JSON.
export function refreshCheckExcerpt(stdout) {
  let result;
  try {
    result = JSON.parse(stdout);
  } catch {
    return '';
  }
  const fields = [
    ['harnesses', 'cachePersisted'], ['registry', 'ok'], ['registry', 'persisted'],
    ['selfUpdate', 'verified'], ['selfUpdate', 'persisted'],
  ];
  return fields
    .filter(([group, key]) => typeof result?.[group]?.[key] === 'boolean')
    .map(([group, key]) => `${group}.${key}=${result[group][key]}`)
    .join(' ');
}

/**
 * Execute the sandbox-isolated CLI matrix and evaluate every contract.
 *
 * @param {{
 *   repoRoot?: string,
 *   filterCommand?: string | null,
 *   caseId?: string | null,
 *   meta?: ReturnType<typeof extractCliMetadataFromSource>,
 *   concurrency?: number,
 *   timeoutMs?: number,
 *   maxOutputBytes?: number,
 *   allowRealWsl?: boolean,
 *   hostIsolation?: boolean,
 *   platform?: string,
 * }} [options]
 */
export async function runExecutionMatrix(options = {}) {
  const repoRoot = options.repoRoot || DEFAULT_REPO_ROOT;
  const hmBin = path.join(repoRoot, 'bin', 'hm.js');
  const concurrency = options.concurrency ?? DEFAULT_CONCURRENCY;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const filterCommand = options.filterCommand || null;
  const caseId = options.caseId || null;
  const meta = options.meta || extractCliMetadataFromSource(repoRoot);

  // Validate filters BEFORE any sandbox or subprocess exists (throws MatrixUsageError -> exit 2)
  validateMatrixFilters(meta, { filterCommand, caseId });

  const before = hostFingerprint();
  const sandbox = createIsolatedSandbox({ repoRoot });
  const liveHelpByCmd = new Map();
  let liveRootHelp = null;
  const liveCompletions = {};
  const redact = (text, maxChars = 400) => redactExcerpt(text, { sandboxRoot: sandbox.tmp, repoRoot, maxChars });

  try {
    const evaluateCase = async (tc) => {
      const base = {
        id: tc.id,
        category: tc.category,
        command: tc.command,
        option: tc.option,
        args: tc.args.map((a) => redact(a, 120)),
      };
      if (tc.skipReason) {
        return {
          ...base,
          status: 'skip',
          exitCode: null,
          durationMs: 0,
          rule: 'skipped',
          message: `Skipped: ${tc.skipReason}`,
          failures: [],
          excerpt: '',
          fingerprint: computeFindingFingerprint({ category: tc.category, command: tc.command, option: tc.option, rule: 'skipped' }),
        };
      }

      const res = await runMatrixCase(tc, sandbox, {
        hmBin,
        timeoutMs,
        maxOutputBytes: options.maxOutputBytes,
      });

      if (tc.captureRootHelp && res.status === 0) {
        liveRootHelp = res.stdout;
      }
      if (tc.captureCmdHelp && res.status === 0) {
        liveHelpByCmd.set(tc.captureCmdHelp, res.stdout);
      }
      if (tc.captureCompletion && res.status === 0) {
        liveCompletions[tc.captureCompletion] = res.stdout;
      }

      const failures = [];
      if (res.error) {
        failures.push({ rule: 'spawn-error', detail: `Spawn error: ${res.error.message}` });
      }
      if (res.timedOut) {
        failures.push({ rule: 'timeout', detail: `Subprocess timed out after ${timeoutMs}ms` });
      }
      if (res.pipeDrainTimedOut) {
        failures.push({
          rule: 'pipe-drain',
          detail: 'A descendant process kept stdout/stderr open after the command exited; the pipes were closed at the drain deadline',
        });
      }
      if (res.outputLimitExceeded) {
        failures.push({
          rule: 'output-limit',
          detail: `Output exceeded the per-case limit of ${res.maxOutputBytes} bytes; the child was killed and its truncated output was not evaluated`,
        });
      }
      if (res.signal && !res.timedOut && !res.outputLimitExceeded) {
        failures.push({ rule: 'signal', detail: `Terminated by signal ${res.signal}` });
      }

      // Truncated output proves nothing about exit code, JSON or text contracts: report the limit only.
      const evaluateContent = !res.outputLimitExceeded;
      if (evaluateContent && Array.isArray(tc.expectExit) && !tc.expectExit.includes(res.status)) {
        failures.push({
          rule: 'exit-code',
          detail: `Expected exit code in [${tc.expectExit.join(', ')}], got ${res.status}`,
          excerptOverride: tc.command === 'refresh' && tc.expectJson && !res.stderr
            ? refreshCheckExcerpt(res.stdout) : '',
        });
      }

      const combined = `${res.stdout}\n${res.stderr}`;
      const stack = detectStackTrace(combined);
      if (evaluateContent && stack.hasStackTrace) {
        failures.push({ rule: 'no-stack-trace', detail: `Unhandled JS stack trace detected: ${stack.match}` });
      }

      if (evaluateContent && tc.expectNonEmptyStdout && !res.stdout.trim()) {
        failures.push({ rule: 'non-empty-stdout', detail: 'Expected non-empty stdout' });
      }
      if (evaluateContent && tc.expectEmptyStdout && res.stdout.trim()) {
        failures.push({ rule: 'quiet-empty-stdout', detail: 'Expected empty stdout under -q/--quiet', excerptOverride: res.stdout });
      }
      if (evaluateContent && tc.expectPlain) {
        const badLine = res.stdout.split('\n').find((line) => PLAIN_CONTROL_CHAR_RE.test(line));
        if (badLine !== undefined) {
          failures.push({
            rule: 'plain-records',
            detail: 'Control character other than TAB in a --plain record (records must be one sanitized line each)',
            excerptOverride: badLine,
          });
        }
      }
      // A case that expects a JSON error ALWAYS needs the structured payload on stdout, with or without stderr text.
      const expectJsonError = tc.expectJsonError ?? (tc.category === 'invalid' && tc.args.includes('--json'));
      if (evaluateContent && expectJsonError) {
        const jsonErr = evaluateJsonOutput(res.stdout, res.stderr, res.status, tc.expectExit || [2]);
        const payload = jsonErr.parsed;
        if (!jsonErr.ok || payload?.ok !== false || typeof payload?.error !== 'string' || !payload.error.trim()) {
          failures.push({
            rule: 'json-error-payload',
            detail: jsonErr.ok
              ? 'Expected structured JSON error `{ ok: false, error: "..." }` on stdout for --json error'
              : jsonErr.reason,
          });
        }
      } else if (evaluateContent && tc.expectNonEmptyStderr && !res.stderr.trim()) {
        failures.push({ rule: 'non-empty-stderr', detail: 'Expected clear error message on stderr' });
      }
      if (evaluateContent && tc.expectStderrContains && !res.stderr.includes(tc.expectStderrContains)) {
        failures.push({
          rule: 'stderr-contains',
          detail: `Expected stderr to contain "${tc.expectStderrContains}"`,
        });
      }

      if (evaluateContent && tc.expectErrorMatches && !tc.expectErrorMatches.test(`${res.stderr}\n${res.stdout}`)) {
        failures.push({
          rule: 'missing-value-diagnostic',
          detail: `Expected diagnostic matching ${tc.expectErrorMatches} (the option was rejected for another reason)`,
        });
      }
      if (evaluateContent && typeof tc.validate === 'function') {
        failures.push(...tc.validate(res));
      }

      if (evaluateContent && tc.expectNoAnsi) {
        const outAnsi = detectAnsiEscapes(res.stdout);
        const errAnsi = detectAnsiEscapes(res.stderr);
        if (outAnsi.hasAnsi || errAnsi.hasAnsi) {
          const where = [outAnsi.hasAnsi ? 'stdout' : '', errAnsi.hasAnsi ? 'stderr' : ''].filter(Boolean).join('+');
          failures.push({
            rule: 'no-ansi',
            detail: `ANSI escape sequence leaked in ${where} (${[...outAnsi.samples, ...errAnsi.samples].slice(0, 3).join(', ')})`,
          });
        }
      }

      if (evaluateContent && tc.expectJson) {
        const jsonEval = evaluateJsonOutput(res.stdout, res.stderr, res.status, tc.expectExit || [0]);
        if (!jsonEval.ok) {
          failures.push({ rule: 'valid-json', detail: jsonEval.reason });
        }
      }

      if (evaluateContent && tc.expectAscii) {
        const asciiCheck = detectAsciiModeViolations(combined);
        if (!asciiCheck.ok) {
          const sampleChars = asciiCheck.uniqueChars
            .slice(0, 6)
            .map((c) => `${c.codePoint} (${JSON.stringify(c.char)} x${c.count})`)
            .join(', ');
          failures.push({
            rule: 'ascii-only',
            detail: `Unicode icon / box-drawing character(s) leaked under --ascii: ${sampleChars}`,
            excerptOverride: asciiCheck.firstLine,
          });
        }
      }

      // Details can quote child output (JSON parse errors, escape samples), so they get the same redaction as excerpts.
      if (failures.some((f) => f.rule === 'privacy')) {
        failures.splice(0, failures.length, { rule: 'privacy', detail: 'Private output suppressed', excerptOverride: '[private]' });
      }
      const cleanFailures = failures.map((f) => ({ rule: f.rule, detail: redact(f.detail) }));
      const primaryRule = cleanFailures[0]?.rule || 'pass';
      const excerptSrc = failures[0]?.excerptOverride || res.stderr || res.stdout;

      return {
        ...base,
        status: cleanFailures.length === 0 ? 'pass' : 'fail',
        exitCode: res.status,
        durationMs: res.durationMs,
        rule: primaryRule,
        message: cleanFailures.length === 0 ? 'OK' : cleanFailures.map((f) => f.detail).join('; '),
        failures: cleanFailures,
        excerpt: !res.outputLimitExceeded && cleanFailures.length > 0 ? redact(excerptSrc) : '',
        fingerprint: computeFindingFingerprint({
          category: tc.category,
          command: tc.command,
          option: tc.option,
          rule: primaryRule,
        }),
      };
    };

    // Setup: seed one backup snapshot so show/diff/restore/export run against a real id. The setup is an
    // explicit check; when it fails, the cases that need the id are reported as skipped, never dropped.
    const setupResults = [];
    let seedBackupId = null;
    let seedBackupSkipReason = null;
    const backupSelected = !filterCommand || filterCommand === 'backup';
    const caseNeedsSeed =
      !caseId || caseId === SETUP_BACKUP_CASE_ID || /^(?:json|opt):backup:(?:show|diff|restore|export)\b/.test(caseId);
    if (backupSelected && caseNeedsSeed) {
      const setupResult = await evaluateCase({
        id: SETUP_BACKUP_CASE_ID,
        category: 'setup',
        command: 'backup',
        option: 'create --note --json',
        args: SETUP_BACKUP_ARGS,
        expectExit: [0],
        expectJson: true,
        expectNoAnsi: true,
        validate: (res) => {
          try {
            seedBackupId = JSON.parse(res.stdout.trim())?.snapshot?.id || null;
          } catch {
            seedBackupId = null;
          }
          return seedBackupId ? [] : [{ rule: 'setup-backup-id', detail: 'backup create did not report snapshot.id' }];
        },
      });
      setupResults.push(setupResult);
      if (setupResult.status !== 'pass') {
        seedBackupId = null;
        seedBackupSkipReason = `setup check ${SETUP_BACKUP_CASE_ID} failed (${setupResult.rule})`;
      }
    }

    const cases = buildExecutionMatrix(meta, sandbox, {
      filterCommand,
      caseId,
      seedBackupId,
      seedBackupSkipReason,
      allowRealWsl: options.allowRealWsl,
      hostIsolation: options.hostIsolation,
      platform: options.platform,
    });

    const caseResults = await runScheduledMatrixCases(cases, concurrency, evaluateCase);
    // Flag coverage is a property of the whole matrix, so it is reported only for an unfiltered run.
    const coverageResults = filterCommand || caseId ? [] : evaluateFlagCoverage(meta, [{ category: 'setup', args: SETUP_BACKUP_ARGS }, ...cases]);
    const rawResults = [...setupResults, ...caseResults, ...coverageResults];

    if (JSON.stringify(before) !== JSON.stringify(hostFingerprint())) throw new Error('CLI matrix: host files changed');
    const findings = rawResults.filter((r) => r.status === 'fail');
    return {
      checks: rawResults,
      findings,
      liveRootHelp,
      liveHelpByCmd,
      liveCompletions,
    };
  } finally {
    sandbox.cleanup();
  }
}

// ============================================================================
// Pillar 3: Reporting & Deduplicated Bug-Filing Planner
// ============================================================================

// Case is preserved: `-V` and `-v` are different flags, so their issue titles must not collide.
function normalizeIssueTitle(title) {
  return String(title ?? '')
    .replace(/\s+/g, ' ')
    .trim();
}

// An issue from the paginated lookup carries only its fingerprint markers; a full issue carries a body.
function storedFingerprints(issue) {
  if (Array.isArray(issue?.fingerprints)) return new Set(issue.fingerprints.map(String));
  return new Set(String(issue?.body ?? '').match(/cli-matrix:[0-9a-f]{12}/g) || []);
}

/**
 * Build redacted, deduplicated GitHub issue plans for every genuine failure / doc drift.
 *
 * @param {Array<{ id?: string, category: string, command: string, option?: string, rule: string, message: string, excerpt?: string, fingerprint: string, args?: string[] }>} findings
 * @param {{ openIssues?: Array<{ number: number, title: string, body?: string, fingerprints?: string[] }>, repoSlug?: string }} [opts]
 */
export function buildBugReportPlans(findings, opts = {}) {
  const openIssues = Array.isArray(opts.openIssues) ? opts.openIssues : [];
  const repoSlug = opts.repoSlug || HM_GITHUB_REPO;

  // Deduplicate findings by deterministic fingerprint
  /** @type {Map<string, typeof findings[number]>} */
  const uniqueByFp = new Map();
  for (const f of findings) {
    if (!uniqueByFp.has(f.fingerprint)) {
      uniqueByFp.set(f.fingerprint, f);
    }
  }

  const plans = [];
  for (const f of uniqueByFp.values()) {
    const scopeLabel = f.option ? `${f.command} (${f.option})` : f.command;
    const prefix = f.category === 'parity' ? 'docs(cli)' : 'bug(cli)';
    const title = `${prefix}: ${scopeLabel} fails ${f.rule} check`;
    const normTitle = normalizeIssueTitle(title);

    // A stored fingerprint is authoritative. The title only decides for an issue that stores no fingerprint.
    const duplicate =
      openIssues.find((iss) => storedFingerprints(iss).has(f.fingerprint)) ||
      openIssues.find(
        (iss) => storedFingerprints(iss).size === 0 && normalizeIssueTitle(iss?.title) === normTitle
      ) ||
      null;

    // Reproduce through the matrix so the command runs inside the isolated sandbox, never against the host.
    const matrixCmd = 'node scripts/cli-matrix.mjs';
    let reproCmd;
    if (f.category === 'parity') {
      reproCmd = `${matrixCmd} --only parity --json`;
    } else if (f.category === 'coverage') {
      // Flag coverage is a whole-matrix property with no runnable case id.
      reproCmd = `${matrixCmd} --only execution --json`;
    } else if (f.id) {
      reproCmd = `${matrixCmd} --only execution --case ${shellQuote(f.id)} --json`;
    } else {
      reproCmd = `${matrixCmd} --only execution${f.command ? ` --command ${shellQuote(f.command)}` : ''} --json`;
    }
    const sandboxedInvocation =
      f.category !== 'parity' && Array.isArray(f.args) && f.args.length > 0
        ? [`# Sandboxed invocation under test (do not run it against a real host): hm ${f.args.map(shellQuote).join(' ')}`]
        : [];

    const bodyLines = [
      `<!-- cli-matrix-fingerprint: ${f.fingerprint} -->`,
      '### Summary',
      redactExcerpt(f.message, { maxChars: 600 }),
      '',
      '### Details',
      `- **Category:** \`${f.category}\``,
      `- **Command:** \`${f.command}\``,
      ...(f.option ? [`- **Option:** \`${f.option}\``] : []),
      `- **Contract / Rule:** \`${f.rule}\``,
      `- **Fingerprint:** \`${f.fingerprint}\``,
      '',
      '### Reproduction',
      '```bash',
      ...sandboxedInvocation,
      reproCmd,
      '```',
    ];
    if (f.excerpt) {
      bodyLines.push('', '### Redacted Output Excerpt', '```text', redactExcerpt(f.excerpt, { maxChars: 600 }), '```');
    }

    plans.push({
      action: duplicate ? 'skip-duplicate' : 'create',
      existingIssue: duplicate ? duplicate.number : null,
      repo: repoSlug,
      fingerprint: f.fingerprint,
      title,
      labels: ['type: bug', 'area: cli'],
      body: bodyLines.join('\n'),
    });
  }

  return plans;
}

/**
 * Execute or dry-run bug filing via `gh` CLI (with `shell: false`).
 *
 * @param {Array<any>} findings
 * @param {{ dryRun?: boolean, repoSlug?: string, ghRunner?: Function, resolveGhExe?: () => string | null, spawnSyncFn?: Function }} [opts]
 */
export const GH_CALL_TIMEOUT_MS = 30_000;

export function executeBugFiling(findings, opts = {}) {
  const dryRun = Boolean(opts.dryRun);
  const repoSlug = opts.repoSlug || HM_GITHUB_REPO;
  const ghRunner =
    typeof opts.ghRunner === 'function'
      ? opts.ghRunner
      : (args) => {
          // Never a PATH lookup from the checkout: `npm run` puts node_modules/.bin first.
          const ghExe = (opts.resolveGhExe || resolveSafeGhExecutable)();
          if (!ghExe) return { status: null, stdout: '', stderr: '', error: new Error('No trusted gh executable found outside the checkout') };
          const res = (opts.spawnSyncFn || spawnSync)(ghExe, args, {
            encoding: 'utf8',
            shell: false,
            windowsHide: true,
            timeout: GH_CALL_TIMEOUT_MS,
            maxBuffer: 4 * 1024 * 1024,
          });
          if (res?.error?.code === 'ETIMEDOUT') {
            return { ...res, error: new Error(`gh ${args[0]} timed out after ${GH_CALL_TIMEOUT_MS}ms`) };
          }
          return res;
        };

  // The open-issue lookup is read-only, so it also runs under --dry-run; only issue creation is suppressed.
  // One `gh api` call per page; jq drops the issue bodies and keeps number, title, labels and the
  // fingerprint markers, so no call buffers more than one small page.
  const jqFilter =
    '{count: length, issues: [.[] | select(.pull_request == null) | {number, title, labels: [.labels[]?.name], fingerprints: [(.body // "") | scan("cli-matrix:[0-9a-f]{12}")]}]}';
  const openIssues = [];
  let ghLookupError = null;
  for (let page = 1; ; page++) {
    if (page > GH_MAX_ISSUE_PAGES) {
      ghLookupError = `Open-issue lookup stopped after ${GH_MAX_ISSUE_PAGES} pages; the duplicate check is incomplete`;
      break;
    }
    const pageRes = ghRunner([
      'api',
      `repos/${repoSlug}/issues?state=open&per_page=${GH_ISSUES_PER_PAGE}&page=${page}`,
      '--jq',
      jqFilter,
    ]);
    if (!pageRes || pageRes.error || pageRes.status !== 0) {
      ghLookupError = pageRes?.error?.message || String(pageRes?.stderr || '').trim() || `gh exit ${pageRes?.status}`;
      break;
    }
    let parsed;
    try {
      parsed = JSON.parse(String(pageRes.stdout || '').trim());
      if (!Number.isInteger(parsed?.count) || !Array.isArray(parsed?.issues)) throw new Error('unexpected page shape');
    } catch (err) {
      ghLookupError = `Failed to parse gh open-issue page ${page}: ${err.message}`;
      break;
    }
    for (const iss of parsed.issues) {
      openIssues.push({
        number: iss.number,
        title: String(iss.title ?? ''),
        labels: Array.isArray(iss.labels) ? iss.labels.map(String) : [],
        fingerprints: Array.isArray(iss.fingerprints) ? iss.fingerprints.map(String) : [],
      });
    }
    // `count` is the raw page size (pull requests included), so a short page is the last page.
    if (parsed.count < GH_ISSUES_PER_PAGE) break;
  }

  const plans = buildBugReportPlans(findings, { openIssues, repoSlug });
  const results = [];

  for (const plan of plans) {
    if (plan.action === 'skip-duplicate') {
      results.push({ ...plan, status: 'skipped-duplicate' });
      continue;
    }
    if (dryRun) {
      results.push({ ...plan, status: 'dry-run-planned' });
      continue;
    }
    if (ghLookupError) {
      results.push({ ...plan, status: 'blocked', error: ghLookupError });
      continue;
    }
    const createArgs = [
      'issue',
      'create',
      '--repo',
      repoSlug,
      '--title',
      plan.title,
      '--body',
      plan.body,
      ...plan.labels.flatMap((l) => ['--label', l]),
    ];
    const createRes = ghRunner(createArgs);
    if (!createRes.error && createRes.status === 0) {
      results.push({ ...plan, status: 'created', url: String(createRes.stdout || '').trim() });
    } else {
      results.push({
        ...plan,
        status: 'error',
        error: createRes.error?.message || String(createRes.stderr || '').trim() || `gh exit ${createRes.status}`,
      });
    }
  }

  return { dryRun, ghLookupError, plans: results };
}

/**
 * Format a concise human-readable report table + findings list.
 *
 * @param {any} report
 */
export function formatHumanReport(report) {
  const lines = [];
  const s = report.summary;
  lines.push(
    `CLI Conformance Matrix (${report.only}): ${s.passed} passed, ${s.failed} failed, ${s.skipped} skipped (${s.total} total) in ${s.durationMs}ms`
  );
  lines.push('');

  // Group counts by category
  /** @type {Map<string, { pass: number, fail: number, skip: number }>} */
  const byCat = new Map();
  for (const c of report.checks) {
    const cur = byCat.get(c.category) || { pass: 0, fail: 0, skip: 0 };
    if (c.status === 'pass') cur.pass++;
    else if (c.status === 'fail') cur.fail++;
    else cur.skip++;
    byCat.set(c.category, cur);
  }

  lines.push('Category       Pass   Fail   Skip');
  lines.push('---------------------------------');
  for (const [cat, counts] of byCat.entries()) {
    lines.push(
      `${cat.padEnd(14)} ${String(counts.pass).padStart(4)}   ${String(counts.fail).padStart(4)}   ${String(counts.skip).padStart(4)}`
    );
  }

  if (report.findings.length > 0) {
    lines.push('');
    lines.push(`Findings (${report.findings.length}):`);
    for (const f of report.findings) {
      const optPart = f.option ? ` [${f.option}]` : '';
      lines.push(`  FAIL [${f.category}] ${f.command}${optPart} (${f.rule}) [${f.fingerprint}]`);
      lines.push(`       ${f.message}`);
      if (f.excerpt) {
        lines.push(`       excerpt: ${f.excerpt.split('\n')[0]}`);
      }
    }
  } else if (s.total === 0) {
    lines.push('');
    lines.push('No checks ran.');
  } else {
    lines.push('');
    lines.push('All CLI option and documentation conformance checks passed.');
  }

  const skippedChecks = report.checks.filter((c) => c.status === 'skip');
  if (skippedChecks.length > 0) {
    lines.push('');
    lines.push(`Skipped (${skippedChecks.length}):`);
    for (const c of skippedChecks) {
      lines.push(`  SKIP [${c.category}] ${c.command}${c.option ? ` [${c.option}]` : ''}: ${c.message}`);
    }
  }

  if (report.bugFiling) {
    lines.push('');
    lines.push(
      `Bug-Filing Planner (${report.bugFiling.dryRun ? 'dry-run' : 'live'}): ${report.bugFiling.plans.length} item(s)`
    );
    if (report.bugFiling.ghLookupError) {
      lines.push(`  Open-issue lookup failed (duplicates not checked): ${report.bugFiling.ghLookupError}`);
    }
    for (const p of report.bugFiling.plans) {
      const extra = p.existingIssue ? ` (duplicate of #${p.existingIssue})` : p.url ? ` (${p.url})` : '';
      lines.push(`  [${p.status}] ${p.title} [${p.fingerprint}]${extra}`);
    }
  }

  return lines.join('\n');
}

/**
 * Run the full CLI matrix (parity + execution + optional bug-filing plan).
 *
 * @param {ReturnType<typeof parseMatrixArgs>} opts
 */
export async function runCliMatrix(opts) {
  const startedAt = Date.now();
  const checks = [];
  const findings = [];
  let parityMeta = null;
  let execRes = null;

  try {
    if (!fs.statSync(opts.repoRoot).isDirectory()) throw new Error('not a directory');
  } catch {
    throw new MatrixUsageError(`Invalid --repo-root "${opts.repoRoot}": directory is missing or unreadable.`);
  }
  const meta = extractCliMetadataFromSource(opts.repoRoot);
  // Missing/unreadable required inputs or zero command specs: report them as failures and run nothing else.
  const inputsOk = meta.inputErrors.length === 0;
  if (inputsOk) {
    validateMatrixFilters(meta, { filterCommand: opts.command, caseId: opts.caseId });
  }

  if (inputsOk && (opts.only === 'all' || opts.only === 'execution')) {
    execRes = await runExecutionMatrix({
      repoRoot: opts.repoRoot,
      meta,
      filterCommand: opts.command,
      caseId: opts.caseId,
      concurrency: opts.concurrency,
      timeoutMs: opts.timeoutMs,
      allowRealWsl: opts.allowRealWsl,
    });
    checks.push(...execRes.checks);
    findings.push(...execRes.findings);
  }

  if (!inputsOk || opts.only === 'all' || opts.only === 'parity') {
    let liveRootHelp = execRes?.liveRootHelp ?? null;
    const liveHelpByCmd = execRes?.liveHelpByCmd ?? new Map();
    const liveCompletions = { ...execRes?.liveCompletions };

    // Parity needs root help, every completion script and every command help. Parity-only mode has none
    // of them, and a `--command` / `--case` filter limits what the execution matrix captured, so the
    // missing inputs are captured here. Every capture must succeed with non-empty stdout; a failed
    // capture is a reported finding, never a silently skipped comparison.
    const filtered = Boolean(opts.command || opts.caseId);
    const missingShells = ['pwsh', 'bash', 'zsh', 'fish'].filter((sh) => !liveCompletions[sh]);
    const missingHelpSpecs = meta.commandSpecs.filter((spec) => !liveHelpByCmd.has(spec.name));
    const needsCapture =
      inputsOk && (!execRes || filtered) && (!liveRootHelp || missingShells.length > 0 || missingHelpSpecs.length > 0);
    if (needsCapture) {
      const sandbox = createIsolatedSandbox({ repoRoot: opts.repoRoot, seedCaches: false });
      try {
        const hmBin = path.join(opts.repoRoot, 'bin', 'hm.js');
        const capture = async (label, command, args) => {
          const res = await (opts.runSubprocess || runHmSubprocess)(args, sandbox, { hmBin, timeoutMs: opts.timeoutMs });
          if (res.status === 0 && !res.timedOut && !res.outputLimitExceeded && !res.pipeDrainTimedOut && !res.error && res.stdout.trim()) {
            return res.stdout;
          }
          const why = res.error
            ? `spawn error ${res.error.code || res.error.message}`
            : res.timedOut
              ? `timed out after ${opts.timeoutMs}ms`
              : res.outputLimitExceeded
                ? `output exceeded ${res.maxOutputBytes} bytes`
                : res.pipeDrainTimedOut
                  ? 'a descendant process kept stdout/stderr open after exit'
                : res.status !== 0
                  ? `exit code ${res.status}`
                  : 'empty stdout';
          const entry = {
            id: `parity:live-capture:${label}`,
            category: 'parity',
            command,
            option: args.join(' '),
            rule: 'live-capture',
            status: 'fail',
            message: `Live capture of "hm ${args.join(' ')}" failed (${why}); its parity comparisons did not run`,
            excerpt: redactExcerpt(res.stderr || res.stdout, { sandboxRoot: sandbox.tmp, repoRoot: opts.repoRoot }),
            fingerprint: computeFindingFingerprint({ category: 'parity', command, option: args.join(' '), rule: 'live-capture' }),
          };
          checks.push(entry);
          findings.push(entry);
          return null;
        };
        // Through runBatch, so `--concurrency 1` never runs two captures at once.
        const metaJobs = [
          ...(liveRootHelp ? [] : [{ shell: null, label: 'root-help', command: 'root', args: ['--help'] }]),
          ...missingShells.map((sh) => ({ shell: sh, label: `completion-${sh}`, command: 'completion', args: ['completion', sh] })),
        ];
        const metaOut = await runBatch(metaJobs, opts.concurrency, (job) => capture(job.label, job.command, job.args));
        metaJobs.forEach((job, idx) => {
          if (!metaOut[idx]) return;
          if (job.shell) liveCompletions[job.shell] = metaOut[idx];
          else liveRootHelp = metaOut[idx];
        });
        const cmdHelps = await runBatch(missingHelpSpecs, opts.concurrency, async (spec) => ({
          name: spec.name,
          stdout: await capture(`help-${spec.name}`, spec.name, [spec.name, '--help']),
        }));
        for (const ch of cmdHelps) {
          if (ch.stdout) liveHelpByCmd.set(ch.name, ch.stdout);
        }
      } finally {
        sandbox.cleanup();
      }
    }

    const parityRes = runParityChecks({
      repoRoot: opts.repoRoot,
      liveRootHelp,
      liveHelpByCmd,
      liveCompletions,
    });
    parityMeta = parityRes.meta;
    checks.push(...parityRes.checks);
    findings.push(...parityRes.findings);
  }

  let bugFiling = null;
  if (opts.fileBugs) {
    bugFiling = executeBugFiling(findings, { dryRun: opts.dryRun, ghRunner: opts.ghRunner });
  }

  // A run that evaluated nothing is a failure, never "all passed".
  if (checks.length === 0) {
    const entry = {
      id: 'matrix:no-checks',
      category: 'matrix',
      command: 'matrix',
      option: '',
      rule: 'no-checks',
      status: 'fail',
      message: 'The run evaluated 0 checks',
      excerpt: '',
      fingerprint: computeFindingFingerprint({ category: 'matrix', command: 'matrix', rule: 'no-checks' }),
    };
    checks.push(entry);
    findings.push(entry);
  }

  const passed = checks.filter((c) => c.status === 'pass').length;
  const failed = checks.filter((c) => c.status === 'fail').length;
  const skipped = checks.filter((c) => c.status === 'skip').length;

  return {
    ok: failed === 0,
    only: opts.only,
    commandFilter: opts.command,
    caseFilter: opts.caseId ?? null,
    parityMeta,
    summary: {
      total: checks.length,
      passed,
      failed,
      skipped,
      durationMs: Date.now() - startedAt,
    },
    checks,
    findings,
    ...(bugFiling ? { bugFiling } : {}),
  };
}

async function main() {
  const cli = parseMatrixArgs(process.argv.slice(2));
  if (cli.error) {
    process.stderr.write(`Error: ${cli.error}\n`);
    process.exitCode = 2;
    return;
  }
  if (cli.help) {
    process.stdout.write(`${formatMatrixHelp()}\n`);
    process.exitCode = 0;
    return;
  }

  for (const [sig, code] of [['SIGINT', 130], ['SIGTERM', 143]]) {
    process.once(sig, () => {
      stopActiveMatrixProcesses();
      process.exit(code);
    });
  }

  let report;
  try {
    report = await runCliMatrix(cli);
  } catch (err) {
    if (err instanceof MatrixUsageError) {
      process.stderr.write(`Error: ${err.message}\n`);
      process.exitCode = 2;
      return;
    }
    throw err;
  }
  if (cli.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    process.stdout.write(`${formatHumanReport(report)}\n`);
  }
  process.exitCode = report.ok ? 0 : 1;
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
  main().catch((err) => {
    stopActiveMatrixProcesses();
    process.stderr.write(`Fatal error: ${err?.message || String(err)}\n`);
    process.exitCode = 1;
  });
}
