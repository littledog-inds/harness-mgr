#!/usr/bin/env node
// Advisory Fuzz Monkey replay-tape deduplication (#843).
//
// Standalone, zero-dependency script: scans Fuzz Monkey / chaos replay tapes, counts baseline
// opportunity using exact grouping (violationId, failingAction, normalizedError), and asks
// TypeSafe's pinned `jev-1.14.0` (`Noul`, plain fetch, 5s timeout, finite [0,1] bounds check)
// only on remaining cross-group pairs whether one worker should investigate both failures
// together. Also supports local blind-labeled pair evaluation (`--eval`) before any CI wiring.
//
// Advisory only: missing TYPESAFE_API_KEY, network error, timeout, or invalid response fails open
// and leaves tapes separate. Never alters CI verdicts or drops any replay tape (runtime errors
// exit 0; only invalid CLI arguments exit 2). Reports write atomically with mode 0600.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { readRegularFileNoFollowSafe, writeFileAtomic } from '../src/fs-safe.js';
import { redactForIssue } from './lib/bug-filer.mjs';
import {
  DEFAULT_MAX_PAIRS,
  DEFAULT_MERGE_THRESHOLD,
  JEV_MODEL,
  JEV_TIMEOUT_MS,
  dedupeTapes,
  evaluateBlindPairs,
  formatDedupeSummary,
  formatEvalSummary,
  normalizeTape,
} from './lib/fuzz-monkey-dedupe-core.mjs';

export const MAX_TAPE_FILE_BYTES = 2 * 1024 * 1024;
const MAX_WALK_DEPTH = 6;
const MAX_TAPE_FILES = 2000;
const MAX_EVAL_TOTAL_BYTES = 64 * 1024 * 1024;
const MAX_PAIRS_LIMIT = 2000;
const MIN_TIMEOUT_MS = 100;
const MAX_TIMEOUT_MS = 60_000;

export const USAGE = `Usage: node scripts/fuzz-monkey-dedupe.mjs [options] [paths...]

Group Fuzz Monkey / chaos replay tapes by exact signature first, then ask TypeSafe
${JEV_MODEL} (single Noul, ${JEV_TIMEOUT_MS / 1000}s timeout) on remaining pairs only. Advisory only:
never alters CI verdicts or drops any replay tape.

Options:
  --input <path>        Replay tape file or artifact directory (repeatable)
  --baseline            Count exact-grouping baseline opportunity only (skip Jev)
  --exact-only          Alias for --baseline
  --eval <file>         Evaluate locally against a blind-labeled tape-pair manifest JSON
  --threshold <0..1>    Noul merge threshold (default: ${DEFAULT_MERGE_THRESHOLD})
  --max-pairs <n>       Max residual pairs to evaluate with Jev (0-${MAX_PAIRS_LIMIT}, default: ${DEFAULT_MAX_PAIRS})
  --timeout-ms <ms>     Per-call Jev timeout in ms (${MIN_TIMEOUT_MS}-${MAX_TIMEOUT_MS}, default: ${JEV_TIMEOUT_MS})
  --out <file>          Write JSON report atomically (mode 0600)
  --summary <file>      Append Markdown summary to file
  --json                Print JSON report to stdout
  -h, --help            Show this help

Environment: TYPESAFE_API_KEY enables Jev Noul calls on residual pairs; without it,
every residual pair fails open and stays separate.
`;

/**
 * Whether `candidate` resolves inside `baseDir` (cross-platform path containment check).
 * Rejects `..` as a whole path component without rejecting names starting with `..` like `..archive`.
 * @param {string} candidate
 * @param {string} baseDir
 * @returns {boolean}
 */
function isInsideDir(candidate, baseDir) {
  const rel = path.relative(baseDir, candidate);
  return rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
}

/**
 * Verify that `candidate` stays inside `baseDir` both lexically and canonically, and that no
 * intermediate directory component between `baseDir` and `candidate` is a symlink or junction.
 *
 * @param {string} candidate
 * @param {string} baseDir
 * @param {string} realBaseDir
 * @returns {boolean}
 */
function assertContainedWithoutLinkedDirs(candidate, baseDir, realBaseDir) {
  if (!isInsideDir(candidate, baseDir)) return false;
  const rel = path.relative(baseDir, candidate);
  const parts = rel.split(path.sep).filter(Boolean);
  let cur = baseDir;
  for (let i = 0; i < parts.length - 1; i += 1) {
    cur = path.join(cur, parts[i]);
    let st;
    try {
      st = fs.lstatSync(cur);
    } catch {
      return false;
    }
    if (st.isSymbolicLink() || !st.isDirectory()) return false;
  }
  try {
    const realParent = fs.realpathSync.native(path.dirname(candidate));
    if (realParent !== realBaseDir && !isInsideDir(realParent, realBaseDir)) return false;
  } catch {
    return false;
  }
  return true;
}

const MAC_SYSTEM_SYMLINKS = new Set(['/tmp', '/var', '/etc']);

/**
 * Return true if any intermediate directory component of `absTarget` is a symlink/junction.
 * Skips well-known OS root symlinks on macOS (`/var`, `/tmp`, `/etc`) and starts from `cwd` or
 * `os.tmpdir()` when `absTarget` lies beneath them.
 *
 * @param {string} absTarget
 * @returns {boolean}
 */
function hasLinkedAncestorDir(absTarget) {
  const parent = path.dirname(absTarget);
  const anchors = [process.cwd(), os.tmpdir()];
  for (const base of [process.cwd(), os.tmpdir()]) {
    try {
      const real = fs.realpathSync.native(base);
      if (!anchors.includes(real)) anchors.push(real);
    } catch {
      // Ignore if anchor cannot be canonicalized.
    }
  }
  for (const anchor of anchors) {
    if (isInsideDir(absTarget, anchor)) {
      const rel = path.relative(anchor, parent);
      if (!rel || rel === '.') return false;
      const parts = rel.split(path.sep).filter(Boolean);
      let cur = anchor;
      for (const part of parts) {
        cur = path.join(cur, part);
        try {
          if (fs.lstatSync(cur).isSymbolicLink()) return true;
        } catch {
          return false;
        }
      }
      return false;
    }
  }
  const parsed = path.parse(parent);
  const rest = parent.slice(parsed.root.length).split(path.sep).filter(Boolean);
  let cur = parsed.root;
  for (const part of rest) {
    cur = path.join(cur, part);
    if (process.platform === 'darwin' && MAC_SYSTEM_SYMLINKS.has(cur)) continue;
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

/**
 * Canonical path key for aliasing checks (even when the target file does not exist yet).
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalAliasKey(targetPath) {
  const abs = path.resolve(targetPath);
  let canonical = abs;
  try {
    canonical = fs.realpathSync.native(abs);
  } catch {
    try {
      canonical = path.join(fs.realpathSync.native(path.dirname(abs)), path.basename(abs));
    } catch {
      canonical = abs;
    }
  }
  return process.platform === 'win32' || process.platform === 'darwin' ? canonical.toLowerCase() : canonical;
}

/**
 * Stable device+inode key for an existing file (detects hard links across different paths).
 * @param {string} targetPath
 * @returns {string | null}
 */
function fileInodeKey(targetPath) {
  try {
    const st = fs.lstatSync(path.resolve(targetPath), { bigint: true });
    if (!st.isFile() || st.isSymbolicLink()) return null;
    if (st.ino === 0n && st.dev === 0n) return null;
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/**
 * Append Markdown summary without following symlinks and verifying the opened file descriptor does
 * not refer to any protected input file (catches hard links and TOCTOU symlink swaps).
 *
 * @param {string} summaryPath
 * @param {string} text
 * @param {Set<string>} protectedInodes
 */
function appendSummarySafely(summaryPath, text, protectedInodes) {
  const absSummary = path.resolve(summaryPath);
  if (hasLinkedAncestorDir(absSummary)) {
    throw new Error('summary path traverses a symlinked directory');
  }
  const noFollow = fs.constants.O_NOFOLLOW || 0;
  const nonBlock = fs.constants.O_NONBLOCK || 0;
  const flags = fs.constants.O_WRONLY | fs.constants.O_CREAT | fs.constants.O_APPEND | noFollow | nonBlock;
  let fd = null;
  try {
    fd = fs.openSync(absSummary, flags, 0o600);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) throw new Error('summary destination is not a regular file');
    if (!noFollow && fs.lstatSync(absSummary).isSymbolicLink()) {
      throw new Error('summary destination is a symlink');
    }
    if (st.nlink > 1n) {
      throw new Error('summary destination has multiple hard links');
    }
    if ((st.ino !== 0n || st.dev !== 0n) && protectedInodes.has(`${st.dev}:${st.ino}`)) {
      throw new Error('summary destination aliases a protected input file');
    }
    fs.writeSync(fd, text, null, 'utf8');
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close errors after write/abort.
      }
    }
  }
}

/**
 * @param {string} name
 * @returns {boolean}
 */
function isTapeFilename(name) {
  const lower = name.toLowerCase();
  return lower === 'tape.json' || lower.endsWith('-tape.json') || lower.endsWith('.tape.json');
}

/**
 * Normalize a relative display path to forward slashes so tape IDs are deterministic across OSes.
 * @param {string} root
 * @param {string} target
 * @returns {string}
 */
function toStableTapeId(root, target) {
  const rel = path.relative(root, target);
  const inside = rel !== '' && rel !== '..' && !rel.startsWith(`..${path.sep}`) && !path.isAbsolute(rel);
  const chosen = inside ? rel : path.basename(target);
  return chosen.split(path.sep).join('/');
}

/**
 * Collect and normalize replay tapes from one or more files or directories without following symlinks.
 *
 * @param {string[]} inputPaths
 * @param {{ secrets?: string[], identity?: { home?: string, user?: string, host?: string }, maxFiles?: number, maxDepth?: number }} [opts]
 * @returns {{
 *   tapes: import('./lib/fuzz-monkey-dedupe-core.mjs').NormalizedTape[],
 *   skippedFiles: Array<{ path: string, reason: string }>,
 *   scanLimits: { truncated: boolean, maxFilesHit: boolean, maxDepthHit: boolean },
 *   sourcePaths: string[],
 * }}
 */
export function loadTapesFromPaths(
  inputPaths,
  { secrets = [], identity = {}, maxFiles = MAX_TAPE_FILES, maxDepth = MAX_WALK_DEPTH } = {}
) {
  /** @type {import('./lib/fuzz-monkey-dedupe-core.mjs').NormalizedTape[]} */
  const tapes = [];
  /** @type {Array<{ path: string, reason: string }>} */
  const skippedFiles = [];
  /** @type {string[]} */
  const sourcePaths = [];
  const scanLimits = { truncated: false, maxFilesHit: false, maxDepthHit: false };
  /** @type {Set<string>} */
  const seenFiles = new Set();
  /** @type {Set<string>} */
  const seenIds = new Set();
  const multiInput = inputPaths.length > 1;
  const redactOpts = { secrets, ...identity, max: 260 };

  /**
   * Redact a path label before recording it in `skippedFiles`.
   * @param {string} rawLabel
   * @param {string} reason
   */
  const recordSkipped = (rawLabel, reason) => {
    const clean = redactForIssue(rawLabel, redactOpts).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
    skippedFiles.push({ path: clean || '<redacted>', reason });
  };

  /**
   * Ensure unique tape IDs AFTER redaction and truncation.
   * @param {string} redactedId
   * @returns {string}
   */
  const claimUniqueTapeId = (redactedId) => {
    const base = redactedId || 'tape';
    if (!seenIds.has(base)) {
      seenIds.add(base);
      return base;
    }
    let n = 2;
    while (seenIds.has(`${base}#${n}`)) n += 1;
    const unique = `${base}#${n}`;
    seenIds.add(unique);
    return unique;
  };

  /**
   * @param {string} absFile
   * @param {string} rootDir
   */
  const ingestFile = (absFile, rootDir) => {
    const baseId = toStableTapeId(rootDir, absFile);
    const rawDisplayId = multiInput && path.basename(rootDir) ? `${path.basename(rootDir)}/${baseId}` : baseId;
    let fileStat;
    try {
      fileStat = fs.lstatSync(absFile, { bigint: true });
    } catch {
      recordSkipped(rawDisplayId, 'missing');
      return;
    }
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) {
      recordSkipped(rawDisplayId, 'symlink_or_non_file');
      return;
    }
    const fileIdentity =
      fileStat.ino !== 0n || fileStat.dev !== 0n
        ? `ino:${fileStat.dev}:${fileStat.ino}`
        : `path:${canonicalAliasKey(absFile)}`;
    if (seenFiles.has(fileIdentity)) return;
    if (seenFiles.size >= maxFiles) {
      if (!scanLimits.maxFilesHit) {
        scanLimits.maxFilesHit = true;
        scanLimits.truncated = true;
        recordSkipped(baseId, 'max_files_exceeded');
      }
      return;
    }
    seenFiles.add(fileIdentity);
    sourcePaths.push(absFile);
    const readRes = readRegularFileNoFollowSafe(absFile, {
      maxBytes: MAX_TAPE_FILE_BYTES,
      skipTruncated: true,
    });
    if (readRes.status !== 'ok') {
      recordSkipped(rawDisplayId, readRes.status === 'invalid' ? 'symlink_or_non_file' : readRes.status);
      return;
    }
    if (readRes.truncated) {
      recordSkipped(rawDisplayId, 'file_too_large');
      return;
    }
    let parsed;
    try {
      parsed = JSON.parse(readRes.raw);
    } catch {
      recordSkipped(rawDisplayId, 'invalid_json');
      return;
    }
    let normalized;
    try {
      normalized = normalizeTape(parsed, {
        tapeId: rawDisplayId,
        filePath: absFile,
        secrets,
        identity,
      });
    } catch {
      recordSkipped(rawDisplayId, 'invalid_tape');
      return;
    }
    if (!normalized) {
      recordSkipped(rawDisplayId, 'not_a_replay_tape');
      return;
    }
    tapes.push({ ...normalized, tapeId: claimUniqueTapeId(normalized.tapeId) });
  };

  /**
   * @param {string} dir
   * @param {string} rootDir
   * @param {number} depth
   */
  const walkDir = (dir, rootDir, depth) => {
    if (depth > maxDepth) {
      scanLimits.maxDepthHit = true;
      scanLimits.truncated = true;
      recordSkipped(toStableTapeId(rootDir, dir), 'max_depth_exceeded');
      return;
    }
    let entries;
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      recordSkipped(toStableTapeId(rootDir, dir), 'unreadable_dir');
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of entries) {
      if (ent.isSymbolicLink()) {
        if (isTapeFilename(ent.name)) {
          recordSkipped(toStableTapeId(rootDir, path.join(dir, ent.name)), 'symlink_skipped');
        }
        continue;
      }
      const full = path.join(dir, ent.name);
      if (ent.isDirectory()) {
        if (seenFiles.size >= maxFiles) {
          if (!scanLimits.maxFilesHit) {
            scanLimits.maxFilesHit = true;
            scanLimits.truncated = true;
            recordSkipped(toStableTapeId(rootDir, full), 'max_files_exceeded');
          }
          break;
        }
        walkDir(full, rootDir, depth + 1);
      } else if (ent.isFile() && isTapeFilename(ent.name)) {
        ingestFile(full, rootDir);
        if (scanLimits.maxFilesHit) break;
      }
    }
  };

  for (const rawInput of inputPaths) {
    const abs = path.resolve(rawInput);
    const label = path.basename(abs) || rawInput;
    if (hasLinkedAncestorDir(abs)) {
      recordSkipped(label, 'symlink_skipped');
      continue;
    }
    let st;
    try {
      st = fs.lstatSync(abs);
    } catch {
      recordSkipped(label, 'missing');
      continue;
    }
    if (st.isSymbolicLink()) {
      recordSkipped(label, 'symlink_skipped');
      continue;
    }
    if (st.isDirectory()) {
      walkDir(abs, abs, 0);
    } else if (st.isFile()) {
      ingestFile(abs, path.dirname(abs));
    } else {
      recordSkipped(label, 'unsupported_entry');
    }
  }

  return { tapes, skippedFiles, scanLimits, sourcePaths };
}

/**
 * Load a blind-labeled tape-pair manifest JSON for local evaluation (`--eval`).
 * Tape references may be inline objects or relative paths contained inside the manifest directory.
 *
 * @param {string} manifestPath
 * @param {{ secrets?: string[], identity?: { home?: string, user?: string, host?: string } }} [opts]
 */
export function loadBlindEvalManifest(manifestPath, { secrets = [], identity = {} } = {}) {
  const absManifest = path.resolve(manifestPath);
  if (hasLinkedAncestorDir(absManifest)) {
    throw new Error('eval manifest path traverses a symlinked directory');
  }
  const baseDir = path.dirname(absManifest);
  /** @type {Set<string>} */
  const referencedFiles = new Set([absManifest]);
  const readRes = readRegularFileNoFollowSafe(absManifest, {
    maxBytes: MAX_TAPE_FILE_BYTES,
    skipTruncated: true,
  });
  if (readRes.status !== 'ok') {
    throw new Error(`cannot read eval manifest (${readRes.status})`);
  }
  if (readRes.truncated) {
    throw new Error('cannot read eval manifest (too large)');
  }
  const realBaseDir = fs.realpathSync.native(baseDir);
  const raw = JSON.parse(readRes.raw);
  if (!raw || typeof raw !== 'object' || !Array.isArray(raw.pairs)) {
    throw new Error('eval manifest must be a JSON object with a "pairs" array');
  }

  /** @type {Map<string, import('./lib/fuzz-monkey-dedupe-core.mjs').NormalizedTape>} */
  const tapeCache = new Map();
  /** @type {Set<string>} */
  const usedTapeIds = new Set();
  let totalReadBytes = 0;
  const redactOpts = { secrets, ...identity, max: 120 };
  const claimEvalTapeId = (candidateId) => {
    const base = candidateId || 'tape';
    let unique = base;
    if (usedTapeIds.has(unique)) {
      let n = 2;
      while (usedTapeIds.has(`${base}#${n}`)) n += 1;
      unique = `${base}#${n}`;
    }
    usedTapeIds.add(unique);
    return unique;
  };

  /**
   * @param {unknown} spec
   * @param {string} fallbackId
   */
  const resolveTape = (spec, fallbackId) => {
    if (typeof spec === 'string') {
      const candidate = path.resolve(baseDir, spec);
      if (!assertContainedWithoutLinkedDirs(candidate, baseDir, realBaseDir)) {
        throw new Error(`eval tape path escapes manifest directory or traverses a symlink: ${spec}`);
      }
      // Verify the leaf entry itself before consulting the cache (catches symlinks pointing to an
      // already-cached regular tape) and key by device+inode or case-preserving realpath.
      let leafStat;
      try {
        leafStat = fs.lstatSync(candidate, { bigint: true });
      } catch {
        throw new Error(`cannot read eval tape ${spec} (missing)`);
      }
      if (leafStat.isSymbolicLink() || !leafStat.isFile()) {
        throw new Error(`cannot read eval tape ${spec} (invalid)`);
      }
      const cacheKey =
        leafStat.ino !== 0n || leafStat.dev !== 0n
          ? `ino:${leafStat.dev}:${leafStat.ino}`
          : `path:${fs.realpathSync.native(candidate)}`;
      const cached = tapeCache.get(cacheKey);
      if (cached) return cached;
      if (tapeCache.size >= MAX_TAPE_FILES) {
        throw new Error(`eval manifest exceeds maximum unique tape limit (${MAX_TAPE_FILES})`);
      }
      const fileRes = readRegularFileNoFollowSafe(candidate, {
        maxBytes: MAX_TAPE_FILE_BYTES,
        skipTruncated: true,
      });
      if (fileRes.status !== 'ok') {
        throw new Error(`cannot read eval tape ${spec} (${fileRes.status})`);
      }
      if (fileRes.truncated) {
        throw new Error(`cannot read eval tape ${spec} (too large)`);
      }
      totalReadBytes += fileRes.bytes.length;
      if (totalReadBytes > MAX_EVAL_TOTAL_BYTES) {
        throw new Error(`eval manifest exceeds maximum total tape size (${MAX_EVAL_TOTAL_BYTES} bytes)`);
      }
      referencedFiles.add(candidate);
      const parsed = JSON.parse(fileRes.raw);
      const tape = normalizeTape(parsed, {
        tapeId: toStableTapeId(baseDir, candidate),
        filePath: candidate,
        secrets,
        identity,
      });
      if (!tape) throw new Error(`eval tape is not a valid Fuzz Monkey tape: ${spec}`);
      const uniqueTape = { ...tape, tapeId: claimEvalTapeId(tape.tapeId) };
      tapeCache.set(cacheKey, uniqueTape);
      return uniqueTape;
    }
    if (spec && typeof spec === 'object') {
      const tape = normalizeTape(spec, {
        tapeId: fallbackId,
        filePath: fallbackId,
        secrets,
        identity,
      });
      if (!tape) throw new Error(`inline eval tape ${fallbackId} is not a valid Fuzz Monkey tape`);
      return { ...tape, tapeId: claimEvalTapeId(tape.tapeId) };
    }
    throw new Error(`invalid tape specification for ${fallbackId}`);
  };

  /** @type {Array<{ id: string, tapeA: import('./lib/fuzz-monkey-dedupe-core.mjs').NormalizedTape, tapeB: import('./lib/fuzz-monkey-dedupe-core.mjs').NormalizedTape, sameDefect: boolean, triageMinutes?: number }>} */
  const pairs = [];
  for (let i = 0; i < raw.pairs.length; i += 1) {
    const entry = raw.pairs[i];
    if (!entry || typeof entry !== 'object') {
      throw new Error(`eval pair at index ${i} must be an object`);
    }
    const rawId = typeof entry.id === 'string' && entry.id.trim() ? entry.id.trim() : `pair-${i + 1}`;
    const id = redactForIssue(rawId, redactOpts).replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim() || `pair-${i + 1}`;
    const sameDefect =
      typeof entry.same_defect === 'boolean'
        ? entry.same_defect
        : typeof entry.sameDefect === 'boolean'
          ? entry.sameDefect
          : null;
    if (sameDefect === null) {
      throw new Error(`eval pair "${id}" must set boolean "same_defect"`);
    }
    const tapeA = resolveTape(entry.tape_a ?? entry.tapeA, `${id}:a`);
    const tapeB = resolveTape(entry.tape_b ?? entry.tapeB, `${id}:b`);
    const triageMinutes =
      typeof entry.triage_minutes === 'number'
        ? entry.triage_minutes
        : typeof entry.triageMinutes === 'number'
          ? entry.triageMinutes
          : undefined;
    pairs.push({ id, tapeA, tapeB, sameDefect, ...(triageMinutes !== undefined ? { triageMinutes } : {}) });
  }
  return Object.assign(pairs, { sourcePaths: [...referencedFiles] });
}

/**
 * Parse CLI arguments strictly; throws on invalid flags or values.
 *
 * @param {string[]} argv
 */
export function parseDedupeArgs(argv) {
  const { values, positionals } = parseArgs({
    args: argv,
    strict: true,
    allowPositionals: true,
    options: {
      input: { type: 'string', multiple: true },
      baseline: { type: 'boolean' },
      'exact-only': { type: 'boolean' },
      eval: { type: 'string' },
      threshold: { type: 'string' },
      'max-pairs': { type: 'string' },
      'timeout-ms': { type: 'string' },
      out: { type: 'string' },
      summary: { type: 'string' },
      json: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
    },
  });

  if (values.help) {
    return {
      help: true,
      inputs: [],
      exactOnly: false,
      evalFile: null,
      threshold: DEFAULT_MERGE_THRESHOLD,
      maxPairs: DEFAULT_MAX_PAIRS,
      timeoutMs: JEV_TIMEOUT_MS,
      out: null,
      summary: null,
      json: false,
    };
  }

  let threshold = DEFAULT_MERGE_THRESHOLD;
  if (values.threshold !== undefined) {
    const raw = String(values.threshold).trim();
    const n = raw ? Number(raw) : NaN;
    if (!Number.isFinite(n) || n < 0 || n > 1) {
      throw new Error('--threshold must be a finite number in [0, 1]');
    }
    threshold = n;
  }

  let maxPairs = DEFAULT_MAX_PAIRS;
  if (values['max-pairs'] !== undefined) {
    const raw = String(values['max-pairs']).trim();
    const n = raw ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < 0 || n > MAX_PAIRS_LIMIT) {
      throw new Error(`--max-pairs must be an integer from 0 to ${MAX_PAIRS_LIMIT}`);
    }
    maxPairs = n;
  }

  let timeoutMs = JEV_TIMEOUT_MS;
  if (values['timeout-ms'] !== undefined) {
    const raw = String(values['timeout-ms']).trim();
    const n = raw ? Number(raw) : NaN;
    if (!Number.isInteger(n) || n < MIN_TIMEOUT_MS || n > MAX_TIMEOUT_MS) {
      throw new Error(`--timeout-ms must be an integer from ${MIN_TIMEOUT_MS} to ${MAX_TIMEOUT_MS}`);
    }
    timeoutMs = n;
  }

  const inputs = [...(values.input || []), ...positionals];
  if (inputs.some((p) => !String(p).trim())) {
    throw new Error('input paths must be non-empty');
  }
  const evalFile = values.eval !== undefined ? String(values.eval) : null;
  if (evalFile !== null && !evalFile.trim()) {
    throw new Error('--eval path must be non-empty');
  }
  if (values.out !== undefined && !String(values.out).trim()) {
    throw new Error('--out path must be non-empty');
  }
  if (values.summary !== undefined && !String(values.summary).trim()) {
    throw new Error('--summary path must be non-empty');
  }
  if (evalFile && inputs.length > 0) {
    throw new Error('--eval cannot be combined with --input or positional tape paths');
  }
  if (!evalFile && inputs.length === 0) {
    throw new Error('provide at least one --input <path>, positional tape/dir path, or --eval <manifest.json>');
  }

  return {
    help: false,
    inputs,
    exactOnly: Boolean(values.baseline || values['exact-only']),
    evalFile,
    threshold,
    maxPairs,
    timeoutMs,
    out: values.out ? String(values.out) : null,
    summary: values.summary ? String(values.summary) : null,
    json: Boolean(values.json),
  };
}

/**
 * CLI entrypoint. Advisory-only: runtime/API/I/O failures exit 0; invalid CLI usage exits 2.
 *
 * @param {string[]} argv
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   fetchImpl?: typeof fetch,
 *   stdout?: (s: string) => void,
 *   stderr?: (s: string) => void,
 *   identity?: { home?: string, user?: string, host?: string },
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function main(
  argv,
  {
    env = process.env,
    fetchImpl = globalThis.fetch,
    stdout = (s) => process.stdout.write(s),
    stderr = (s) => process.stderr.write(s),
    identity = {},
  } = {}
) {
  let opts;
  try {
    opts = parseDedupeArgs(argv);
  } catch (err) {
    stderr(`fuzz-monkey-dedupe: ${/** @type {Error} */ (err).message}\n${USAGE}`);
    return 2;
  }
  if (opts.help) {
    stdout(USAGE);
    return 0;
  }

  const secrets = [env.TYPESAFE_API_KEY, env.GH_TOKEN, env.GITHUB_TOKEN].filter(
    (s) => typeof s === 'string' && s.length >= 4
  );

  // Reject --out / --summary aliasing each other or explicit input/manifest paths before any work.
  if (opts.out && opts.summary && canonicalAliasKey(opts.out) === canonicalAliasKey(opts.summary)) {
    stderr('fuzz-monkey-dedupe: --out and --summary must not point to the same file\n');
    return 2;
  }

  /** @type {Set<string>} */
  const protectedKeys = new Set();
  /** @type {Set<string>} */
  const protectedInodes = new Set();
  /** @type {string[]} */
  const protectedDirs = [];
  const registerProtectedPath = (p) => {
    protectedKeys.add(canonicalAliasKey(p));
    const ino = fileInodeKey(p);
    if (ino) protectedInodes.add(ino);
    try {
      const abs = path.resolve(p);
      if (fs.lstatSync(abs).isDirectory()) {
        protectedDirs.push(fs.realpathSync.native(abs));
      }
    } catch {
      // Non-existent or unreadable input path; handled by loader.
    }
  };
  for (const p of [...(opts.evalFile ? [opts.evalFile] : []), ...opts.inputs]) {
    registerProtectedPath(p);
  }
  const evalBaseDir = opts.evalFile ? path.dirname(path.resolve(opts.evalFile)) : null;

  const isTargetProtected = (targetPath) => {
    const key = canonicalAliasKey(targetPath);
    if (protectedKeys.has(key)) return true;
    const ino = fileInodeKey(targetPath);
    if (ino && protectedInodes.has(ino)) return true;
    // Reject tape-named outputs inside any input directory (even beyond depth/file scan limits).
    if (isTapeFilename(path.basename(targetPath))) {
      const absTarget = path.resolve(targetPath);
      let resolvedTarget = absTarget;
      try {
        resolvedTarget = path.join(fs.realpathSync.native(path.dirname(absTarget)), path.basename(absTarget));
      } catch {
        resolvedTarget = absTarget;
      }
      for (const dir of protectedDirs) {
        if (isInsideDir(resolvedTarget, dir)) return true;
      }
      if (evalBaseDir) {
        let realEvalDir = evalBaseDir;
        try {
          realEvalDir = fs.realpathSync.native(evalBaseDir);
        } catch {
          realEvalDir = evalBaseDir;
        }
        if (isInsideDir(resolvedTarget, realEvalDir)) return true;
      }
    }
    return false;
  };

  const checkOutputTargets = (extraSources = []) => {
    for (const src of extraSources) registerProtectedPath(src);
    if (opts.out && isTargetProtected(opts.out)) {
      return '--out must not overwrite an input replay tape or eval manifest';
    }
    if (opts.summary && isTargetProtected(opts.summary)) {
      return '--summary must not modify an input replay tape or eval manifest';
    }
    if (opts.summary) {
      try {
        if (fs.lstatSync(path.resolve(opts.summary)).isSymbolicLink()) {
          return '--summary must not point to a symlink';
        }
      } catch {
        // Summary file does not exist yet; allowed.
      }
    }
    return null;
  };

  const preCheckErr = checkOutputTargets();
  if (preCheckErr) {
    stderr(`fuzz-monkey-dedupe: ${preCheckErr}\n`);
    return 2;
  }

  /** @type {any} */
  let report;
  let summaryText = '';
  /** @type {string[]} */
  let discoveredSources = [];
  let skipFileOutputs = false;

  try {
    if (opts.evalFile) {
      const labeledPairs = loadBlindEvalManifest(opts.evalFile, { secrets, identity });
      discoveredSources = Array.isArray(labeledPairs.sourcePaths) ? labeledPairs.sourcePaths : [];
      const aliasErr = checkOutputTargets(discoveredSources);
      if (aliasErr) {
        stderr(`fuzz-monkey-dedupe: ${aliasErr}\n`);
        return 2;
      }
      report = await evaluateBlindPairs(labeledPairs, {
        apiKey: env.TYPESAFE_API_KEY || '',
        fetchImpl,
        timeoutMs: opts.timeoutMs,
        threshold: opts.threshold,
        maxPairs: opts.maxPairs,
        exactOnly: opts.exactOnly,
        secrets,
        identity,
      });
      summaryText = formatEvalSummary(report);
    } else {
      const { tapes, skippedFiles, scanLimits, sourcePaths } = loadTapesFromPaths(opts.inputs, { secrets, identity });
      discoveredSources = sourcePaths;
      const aliasErr = checkOutputTargets(discoveredSources);
      if (aliasErr) {
        stderr(`fuzz-monkey-dedupe: ${aliasErr}\n`);
        return 2;
      }
      const result = await dedupeTapes(tapes, {
        apiKey: env.TYPESAFE_API_KEY || '',
        fetchImpl,
        timeoutMs: opts.timeoutMs,
        threshold: opts.threshold,
        maxPairs: opts.maxPairs,
        exactOnly: opts.exactOnly,
        secrets,
        identity,
      });
      report = {
        ...result,
        scan_incomplete: scanLimits.truncated,
        scan_limits: scanLimits,
        skipped_files: skippedFiles,
      };
      summaryText = formatDedupeSummary(report);
    }
  } catch (err) {
    const reason = redactForIssue(String(/** @type {Error} */ (err)?.message || err), {
      secrets,
      ...identity,
      max: 200,
    })
      .replace(/[\r\n]+/g, ' ')
      .trim();
    // Never write output files when manifest/input loading failed before sourcePaths were collected.
    if (opts.evalFile) skipFileOutputs = true;
    report = {
      schema: 1,
      mode: opts.evalFile ? 'blind-eval' : opts.exactOnly ? 'baseline-exact' : 'advisory',
      generated_at: new Date().toISOString(),
      model: JEV_MODEL,
      error: reason,
      baseline: {
        total_tapes: 0,
        exact_groups: 0,
        exact_collapsed_tapes: 0,
        exact_reduction_pct: 0,
        residual_groups: 0,
        residual_pairs: 0,
        cross_os_exact_groups: 0,
      },
      tapes: [],
      exact_groups: [],
      pair_evaluations: [],
      advisory_groups: [],
      skipped_files: [],
      totals: {
        total_tapes: 0,
        exact_groups: 0,
        advisory_groups: 0,
        jev_groups_collapsed: 0,
        pairs_evaluated: 0,
        pairs_capped: 0,
        jev_suggested_merges: 0,
        jev_errors: 0,
        jev_skipped: 0,
        jev_input_tokens: 0,
        jev_output_tokens: 0,
        jev_est_usd: 0,
        jev_latency_ms: 0,
        latency_ms: 0,
      },
    };
    summaryText = `## Fuzz Monkey replay-tape deduplication (advisory)\n\nAdvisory error (fail-open, exit 0): ${reason.replace(/[\r\n|`<>]/g, ' ')}\n`;
    stderr(`fuzz-monkey-dedupe: ${reason} (fail-open, exit 0)\n`);
  }

  if (opts.out && !skipFileOutputs) {
    try {
      const absOut = path.resolve(opts.out);
      try {
        const outSt = fs.lstatSync(absOut, { bigint: true });
        if (outSt.nlink > 1n) {
          throw new Error('output destination has multiple hard links');
        }
      } catch (statErr) {
        if (/** @type {any} */ (statErr)?.code !== 'ENOENT') throw statErr;
      }
      const outIno = fileInodeKey(opts.out);
      if (outIno && protectedInodes.has(outIno)) {
        throw new Error('output destination hard-links a protected input file');
      }
      writeFileAtomic(absOut, `${JSON.stringify(report, null, 2)}\n`, { mode: 0o600 });
    } catch (err) {
      const msg = redactForIssue(String(/** @type {Error} */ (err)?.message || err), { secrets, ...identity, max: 200 });
      stderr(`fuzz-monkey-dedupe: could not write output: ${msg}\n`);
    }
  }

  if (opts.summary && !skipFileOutputs) {
    try {
      appendSummarySafely(opts.summary, summaryText, protectedInodes);
    } catch (err) {
      const msg = redactForIssue(String(/** @type {Error} */ (err)?.message || err), { secrets, ...identity, max: 200 });
      stderr(`fuzz-monkey-dedupe: could not append summary: ${msg}\n`);
    }
  }

  if (opts.json) {
    stdout(`${JSON.stringify(report, null, 2)}\n`);
  } else if (!opts.summary) {
    stdout(summaryText);
  }

  return 0;
}

if (
  process.argv[1] &&
  fs.realpathSync(path.resolve(process.argv[1])) === fs.realpathSync(fileURLToPath(import.meta.url))
) {
  process.exitCode = await main(process.argv.slice(2));
}
