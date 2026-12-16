#!/usr/bin/env node
// Autonomous worker stall/spin & test-cheating watchdog CLI (#844).
//
// Inspects a worker's git worktree and optional transcript log using deterministic rules first
// (idle/stalled mtime threshold + test-cheating git diff checks), then optionally queries
// TypeSafe's Jev (jev-1.14.0) Noul endpoint ONLY when deterministic rules are inconclusive.
// Operates in advisory/alert mode by default and NEVER auto-kills a worker without `--kill`.
// Zero runtime npm dependencies; git runs via execFile with shell: false; JSON output uses
// atomic 0600 writes.

import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { isPathInsideDir, isPidAlive, lstatSafe, readRegularFileNoFollowSafe, statSafe, writeFileAtomic } from '../src/fs-safe.js';
import { buildExternalEnv, resolveExternalTool } from './external-tool.mjs';
import {
  DEFAULT_DEBUG_THRESHOLD,
  DEFAULT_JEV_ENDPOINT,
  DEFAULT_JEV_MODEL,
  DEFAULT_JEV_TIMEOUT_MS,
  DEFAULT_SPIN_THRESHOLD,
  DEFAULT_STALL_THRESHOLD_MS,
  MAX_LOG_TAIL_CHARS,
  TYPESAFE_API_KEY_ENV,
  VALID_KILL_SIGNALS,
  VALID_WORKER_KINDS,
  evaluateWorkerWatchdog,
  formatHumanReport,
  isPackageJsonPath,
  isTestFilePath,
  isWatchedConfigFilePath,
  isWatchedSourceFilePath,
  parseUnifiedDiff,
  stripTerminalControls,
} from './lib/worker-watchdog-core.mjs';

const MAX_RAW_LOG_READ_BYTES = 256 * 1024;
const MAX_GIT_BUFFER_BYTES = 8 * 1024 * 1024;
const GIT_TIMEOUT_MS = 15_000;
const FALLBACK_WALK_MAX_DEPTH = 4;
const FALLBACK_WALK_MAX_ENTRIES = 1000;
const FUTURE_CLOCK_SKEW_TOLERANCE_MS = 5 * 60 * 1000;
const COMMIT_OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const EMPTY_TREE_SHA1 = '4b825dc642cb6eb9a060e54bf8d69288fbee4904';
const EMPTY_TREE_SHA256 = '6ef19b41225c5369f1c104d45d8d85efa9b057b53b14b4b9b939dd74decc5321';
const REPO_LOCAL_GIT_ENV_RE =
  /^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|SUPER_PREFIX|NAMESPACE|GRAFT_FILE|SHALLOW_FILE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_GLOBAL|CONFIG_SYSTEM)$/i;
const NULL_DEVICE = process.platform === 'win32' ? 'NUL' : '/dev/null';
const SAFE_GIT_GLOBAL_FLAGS = Object.freeze([
  '--no-optional-locks',
  '-c',
  'core.fsmonitor=false',
  '-c',
  'core.untrackedCache=false',
  '-c',
  'diff.external=',
  '-c',
  'log.showSignature=false',
  '-c',
  `core.attributesFile=${NULL_DEVICE}`,
]);
const POSIX_TRUSTED_PS_PATHS = Object.freeze(['/bin/ps', '/usr/bin/ps']);
const POSIX_TRUSTED_GETCONF_PATHS = Object.freeze(['/usr/bin/getconf', '/bin/getconf']);
const NONBLOCK_READ_FLAGS =
  fs.constants.O_RDONLY | (fs.constants.O_NONBLOCK || 0) | (fs.constants.O_NOCTTY || 0);
const NOFOLLOW_READ_FLAGS = NONBLOCK_READ_FLAGS | (fs.constants.O_NOFOLLOW || 0);

/**
 * Format CLI help text.
 *
 * @returns {string}
 */
export function formatHelp() {
  return [
    'Usage:',
    '  node scripts/worker-watchdog.mjs [options]',
    '',
    'Rules-first autonomous worker stall/spin and test-cheating watchdog (#844).',
    'Checks deterministic idle/stall mtimes and git diff test-cheating rules first ($0),',
    'then optionally evaluates ambiguous runs with TypeSafe jev-1.14.0 Noul (fail-open).',
    'Operates in advisory/alert mode by default; never kills a worker without --kill.',
    '',
    'Options:',
    '  --worktree <dir>          Worker git worktree directory (default: cwd)',
    '  --log <path>              Worker transcript/log file to inspect (tail-only, bounded)',
    '  --base <ref>              Optional git base ref for diff (default: HEAD)',
    `  --worker <kind>           Worker kind: ${VALID_WORKER_KINDS.join('|')} (default: unknown)`,
    `  --stall-ms <ms>           Conclusive stall idle threshold in ms (default: ${DEFAULT_STALL_THRESHOLD_MS})`,
    '  --warn-ms <ms>            Soft idle threshold marking run inconclusive (default: min(300000, stall-ms/3))',
    '  --started-at <time>       Worker start time (ISO-8601 or epoch ms) to bound idle duration',
    '  --pid <pid>               Worker PID to check',
    '  --kill                    Explicit opt-in enforcement for stalled/spinning only; needs --log (requires handle-backed killProcess; rejected in standalone CLI)',
    `  --kill-signal <sig>       Signal for --kill: ${VALID_KILL_SIGNALS.join('|')} (default: SIGTERM)`,
    '  --no-jev                  Disable optional Jev Noul evaluation (rules-only)',
    '  --force-jev               Run Jev Noul even when deterministic stall check is healthy',
    `  --spin-threshold <num>    Jev Noul threshold for spinning in (0, 1] (default: ${DEFAULT_SPIN_THRESHOLD})`,
    `  --debug-threshold <num>   Jev Noul threshold for actively debugging in (0, 1] (default: ${DEFAULT_DEBUG_THRESHOLD})`,
    `  --timeout-ms <ms>         Strict Jev HTTP timeout in ms (default: ${DEFAULT_JEV_TIMEOUT_MS})`,
    `  --model <id>              TypeSafe model ID (default: ${DEFAULT_JEV_MODEL})`,
    `  --endpoint <url>          System One endpoint (default: ${DEFAULT_JEV_ENDPOINT})`,
    '  --format <json|text|both> Stdout output format (default: json)',
    '  --out <path>              Write structured JSON verdict atomically (mode 0600)',
    '  --fail-on-alert           Exit with code 1 when alert=true (default: exit 0 in advisory mode)',
    '  -h, --help                Show this help message',
    '',
    'Environment:',
    `  ${TYPESAFE_API_KEY_ENV}          Optional TypeSafe API key; missing key fails open to advisory`,
  ].join('\n');
}

/**
 * Parse positive integer CLI option cleanly.
 *
 * @param {string} flag
 * @param {string} raw
 * @returns {number}
 */
function parsePositiveInt(flag, raw) {
  if (!/^[1-9]\d{0,12}$/.test(String(raw).trim())) {
    throw new Error(`Invalid ${flag} "${stripTerminalControls(raw)}"; expected a positive integer`);
  }
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n <= 0) {
    throw new Error(`Invalid ${flag} "${stripTerminalControls(raw)}"; expected a safe positive integer`);
  }
  return n;
}

const KNOWN_FLAGS = new Set([
  '-h',
  '--help',
  '--worktree',
  '--log',
  '--base',
  '--worker',
  '--stall-ms',
  '--warn-ms',
  '--started-at',
  '--pid',
  '--kill',
  '--kill-signal',
  '--no-jev',
  '--force-jev',
  '--spin-threshold',
  '--debug-threshold',
  '--timeout-ms',
  '--model',
  '--endpoint',
  '--format',
  '--out',
  '--fail-on-alert',
]);

/**
 * Parse CLI arguments for `scripts/worker-watchdog.mjs`.
 *
 * @param {string[]} [argv]
 */
export function parseCliArgs(argv = process.argv.slice(2)) {
  const parsed = {
    help: false,
    worktree: process.cwd(),
    logPath: /** @type {string | null} */ (null),
    baseRef: /** @type {string | null} */ (null),
    workerKind: 'unknown',
    stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
    warnThresholdMs: /** @type {number | undefined} */ (undefined),
    startedAtMs: /** @type {number | null} */ (null),
    pid: /** @type {number | null} */ (null),
    allowKill: false,
    killSignal: 'SIGTERM',
    enableJev: true,
    forceJev: false,
    spinThreshold: DEFAULT_SPIN_THRESHOLD,
    debugThreshold: DEFAULT_DEBUG_THRESHOLD,
    timeoutMs: DEFAULT_JEV_TIMEOUT_MS,
    model: DEFAULT_JEV_MODEL,
    endpoint: DEFAULT_JEV_ENDPOINT,
    format: /** @type {'json' | 'text' | 'both'} */ ('json'),
    outPath: /** @type {string | null} */ (null),
    failOnAlert: false,
  };

  /**
   * @param {string} flag
   * @param {number} idx
   */
  const nextValue = (flag, idx) => {
    if (idx + 1 >= argv.length) throw new Error(`Missing value for ${flag}`);
    const val = argv[idx + 1];
    if (KNOWN_FLAGS.has(val)) {
      throw new Error(`Missing value for ${flag} (unexpected flag "${val}"; prefix filenames with ./ if intentional)`);
    }
    return val;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      parsed.help = true;
    } else if (arg === '--worktree') {
      parsed.worktree = nextValue(arg, i++);
    } else if (arg === '--log') {
      parsed.logPath = nextValue(arg, i++);
    } else if (arg === '--base') {
      parsed.baseRef = nextValue(arg, i++);
    } else if (arg === '--worker') {
      const kind = nextValue(arg, i++).trim().toLowerCase();
      if (!VALID_WORKER_KINDS.includes(kind)) {
        throw new Error(`Invalid --worker "${stripTerminalControls(kind)}"; expected ${VALID_WORKER_KINDS.join('|')}`);
      }
      parsed.workerKind = kind;
    } else if (arg === '--stall-ms') {
      parsed.stallThresholdMs = parsePositiveInt(arg, nextValue(arg, i++));
    } else if (arg === '--warn-ms') {
      parsed.warnThresholdMs = parsePositiveInt(arg, nextValue(arg, i++));
    } else if (arg === '--started-at') {
      const rawStart = nextValue(arg, i++).trim();
      const parsedMs = /^\d{10,16}$/.test(rawStart) ? Number(rawStart) : Date.parse(rawStart);
      if (!Number.isFinite(parsedMs) || parsedMs <= 0) {
        throw new Error(`Invalid --started-at "${stripTerminalControls(rawStart)}"; expected ISO-8601 or epoch ms`);
      }
      parsed.startedAtMs = parsedMs;
    } else if (arg === '--pid') {
      parsed.pid = parsePositiveInt(arg, nextValue(arg, i++));
    } else if (arg === '--kill') {
      parsed.allowKill = true;
    } else if (arg === '--kill-signal') {
      const sig = nextValue(arg, i++).trim().toUpperCase();
      if (!VALID_KILL_SIGNALS.includes(sig)) {
        throw new Error(`Invalid --kill-signal "${stripTerminalControls(sig)}"; expected ${VALID_KILL_SIGNALS.join('|')}`);
      }
      parsed.killSignal = sig;
    } else if (arg === '--no-jev') {
      parsed.enableJev = false;
    } else if (arg === '--force-jev') {
      parsed.forceJev = true;
    } else if (arg === '--spin-threshold') {
      parsed.spinThreshold = Number(nextValue(arg, i++));
    } else if (arg === '--debug-threshold') {
      parsed.debugThreshold = Number(nextValue(arg, i++));
    } else if (arg === '--timeout-ms') {
      parsed.timeoutMs = parsePositiveInt(arg, nextValue(arg, i++));
    } else if (arg === '--model') {
      parsed.model = nextValue(arg, i++);
    } else if (arg === '--endpoint') {
      parsed.endpoint = nextValue(arg, i++);
    } else if (arg === '--format') {
      const fmt = nextValue(arg, i++).trim().toLowerCase();
      if (fmt !== 'json' && fmt !== 'text' && fmt !== 'both') {
        throw new Error(`Invalid --format "${stripTerminalControls(fmt)}"; expected json, text, or both`);
      }
      parsed.format = fmt;
    } else if (arg === '--out') {
      parsed.outPath = nextValue(arg, i++);
    } else if (arg === '--fail-on-alert') {
      parsed.failOnAlert = true;
    } else {
      throw new Error(`Unknown argument: ${stripTerminalControls(arg)}`);
    }
  }
  return parsed;
}

/**
 * Strip UTF-8 continuation bytes at the beginning of a mid-file slice so decoding stays valid.
 *
 * @param {Buffer} buf
 * @returns {string}
 */
function decodeUtf8TailBuffer(buf) {
  let start = 0;
  while (start < buf.length && start < 4 && (buf[start] & 0xc0) === 0x80) {
    start += 1;
  }
  return buf.subarray(start).toString('utf8');
}

/**
 * Verify the opened descriptor matches a regular non-symlink leaf on platforms where O_NOFOLLOW is 0.
 *
 * @param {string} targetPath
 * @param {{ dev: bigint, ino: bigint }} opened
 * @returns {boolean}
 */
function isRegularLeafMatch(targetPath, opened) {
  const leaf = fs.lstatSync(targetPath, { bigint: true, throwIfNoEntry: false });
  return Boolean(leaf && leaf.isFile() && !leaf.isSymbolicLink() && leaf.dev === opened.dev && leaf.ino === opened.ino);
}

/**
 * Detect text encoding from the initial file header bytes (handles UTF-8, UTF-16LE, UTF-16BE,
 * and rejects binary/unsupported encodings containing unexpected NUL bytes).
 *
 * @param {Buffer} header
 * @returns {'utf8' | 'utf16le' | 'utf16be' | 'unsupported'}
 */
function detectLogEncoding(header) {
  // Reject 4-byte UTF-32 BOMs BEFORE 2-byte UTF-16 BOM checks (`FF FE 00 00` shares prefix `FF FE`).
  if (header.length >= 4 && header[0] === 0xff && header[1] === 0xfe && header[2] === 0x00 && header[3] === 0x00) {
    return 'unsupported';
  }
  if (header.length >= 4 && header[0] === 0x00 && header[1] === 0x00 && header[2] === 0xfe && header[3] === 0xff) {
    return 'unsupported';
  }
  if (header.length >= 2 && header[0] === 0xff && header[1] === 0xfe) return 'utf16le';
  if (header.length >= 2 && header[0] === 0xfe && header[1] === 0xff) return 'utf16be';
  if (header.length >= 3 && header[0] === 0xef && header[1] === 0xbb && header[2] === 0xbf) return 'utf8';
  // Check for BOM-less UTF-16LE/BE or binary NULs in the header sample.
  let nulCount = 0;
  let oddNuls = 0;
  let evenNuls = 0;
  for (let i = 0; i < header.length; i += 1) {
    if (header[i] === 0) {
      nulCount += 1;
      if (i % 2 === 1) oddNuls += 1;
      else evenNuls += 1;
    }
  }
  if (nulCount === 0) return 'utf8';
  const pairs = Math.floor(header.length / 2);
  if (pairs >= 2 && oddNuls >= Math.ceil(pairs * 0.6) && evenNuls === 0) return 'utf16le';
  if (pairs >= 2 && evenNuls >= Math.ceil(pairs * 0.6) && oddNuls === 0) return 'utf16be';
  return 'unsupported';
}

/**
 * Decode a bounded log buffer according to detected UTF-8 or UTF-16 encoding.
 *
 * @param {Buffer} slice
 * @param {'utf8' | 'utf16le' | 'utf16be'} encoding
 * @param {number} offset
 * @returns {string}
 */
function decodeLogBuffer(slice, encoding, offset) {
  if (encoding === 'utf8') {
    return offset > 0 ? decodeUtf8TailBuffer(slice) : slice.toString('utf8');
  }
  let work = slice;
  // Strip 2-byte BOM when reading from byte 0.
  if (offset === 0 && work.length >= 2 && ((work[0] === 0xff && work[1] === 0xfe) || (work[0] === 0xfe && work[1] === 0xff))) {
    work = work.subarray(2);
  }
  // Ensure even byte length for UTF-16 code units.
  const evenLen = work.length & ~1;
  if (evenLen <= 0) return '';
  if (encoding === 'utf16be') {
    const swapped = Buffer.from(work.subarray(0, evenLen));
    swapped.swap16();
    return swapped.toString('utf16le');
  }
  return work.subarray(0, evenLen).toString('utf16le');
}

/**
 * Safely read only the bounded tail of a regular log file without following symlinks or TOCTOU races.
 * Detects UTF-8 vs UTF-16LE/BE from the file header so PowerShell UTF-16 transcripts are properly
 * decoded before redaction, and rejects unsupported binary encodings.
 *
 * @param {string} logPath
 * @param {number} [maxBytes]
 * @returns {{ ok: boolean, text: string, mtimeMs: number | null, size: number | null, truncated: boolean, reason: string | null, identity?: string }}
 */
export function readLogTailSafe(logPath, maxBytes = MAX_RAW_LOG_READ_BYTES) {
  const resolved = path.resolve(logPath);
  const parentLstat = lstatSafe(path.dirname(resolved));
  if (parentLstat && parentLstat.isSymbolicLink()) {
    return { ok: false, text: '', mtimeMs: null, size: null, truncated: false, reason: 'parent_symlink_rejected' };
  }
  let fd = /** @type {number | null} */ (null);
  try {
    fd = fs.openSync(resolved, NOFOLLOW_READ_FLAGS);
    const stat = fs.fstatSync(fd, { bigint: true });
    if (!stat.isFile()) {
      return { ok: false, text: '', mtimeMs: null, size: null, truncated: false, reason: 'not_regular_file' };
    }
    if (!fs.constants.O_NOFOLLOW && !isRegularLeafMatch(resolved, stat)) {
      return { ok: false, text: '', mtimeMs: null, size: null, truncated: false, reason: 'symlink_rejected' };
    }
    const sizeNum = Number(stat.size);
    const headerLen = Math.min(sizeNum, 64);
    const headerBuf = Buffer.alloc(headerLen);
    const headerRead = headerLen > 0 ? fs.readSync(fd, headerBuf, 0, headerLen, 0) : 0;
    const encoding = detectLogEncoding(headerBuf.subarray(0, headerRead));
    if (encoding === 'unsupported') {
      return { ok: false, text: '', mtimeMs: null, size: sizeNum, truncated: false, reason: 'unsupported_log_encoding' };
    }
    const readLen = Math.min(sizeNum, Math.max(1024, maxBytes));
    let offset = Math.max(0, sizeNum - readLen);
    if (offset > 0 && encoding !== 'utf8' && offset % 2 !== 0) {
      // Align UTF-16 tail reads to an even 2-byte code-unit boundary.
      offset += 1;
    }
    const actualLen = Math.max(0, sizeNum - offset);
    const buf = Buffer.allocUnsafe(actualLen);
    let totalRead = 0;
    while (totalRead < actualLen) {
      const n = fs.readSync(fd, buf, totalRead, actualLen - totalRead, offset + totalRead);
      if (n <= 0) break;
      totalRead += n;
    }
    const slice = buf.subarray(0, totalRead);
    if (encoding === 'utf8' && slice.includes(0)) {
      return { ok: false, text: '', mtimeMs: null, size: sizeNum, truncated: false, reason: 'unsupported_log_encoding' };
    }
    let text = decodeLogBuffer(slice, encoding, offset);
    if (text.includes('\u0000')) {
      return { ok: false, text: '', mtimeMs: null, size: sizeNum, truncated: false, reason: 'unsupported_log_encoding' };
    }
    if (offset > 0) {
      // Discard the partial leading line when seeking mid-file so a credential straddling the seek
      // boundary is never retained as an unredacted suffix.
      const firstNl = text.indexOf('\n');
      text = firstNl >= 0 ? text.slice(firstNl + 1) : '';
    }
    const mtimeMs = Number(stat.mtimeMs);
    return {
      ok: true,
      text,
      mtimeMs: Number.isFinite(mtimeMs) ? mtimeMs : null,
      size: sizeNum,
      // A same-size, mtime-preserving replacement still changes inode or ctime.
      identity: `${stat.dev}:${stat.ino}:${stat.ctimeNs}`,
      truncated: offset > 0,
      reason: null,
    };
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    const reason =
      code === 'ELOOP' ? 'symlink_rejected' : code === 'ENOENT' ? 'log_not_found' : code || 'read_error';
    return { ok: false, text: '', mtimeMs: null, size: null, truncated: false, reason: String(reason) };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort descriptor close after reading log tail.
      }
    }
  }
}

/**
 * Find the enclosing Git root directory (if any) by walking upward for `.git` without running Git,
 * so trusted Git executable resolution can reject any binary inside the entire inspected repository.
 *
 * @param {string} startDir
 * @returns {string}
 */
function findEnclosingRepoBoundary(startDir) {
  let cursor = path.resolve(startDir);
  try {
    cursor = fs.realpathSync.native(cursor);
  } catch {
    // Fall back to lexical resolved path if directory does not exist yet.
  }
  const resolvedStart = cursor;
  while (true) {
    if (lstatSafe(path.join(cursor, '.git'))) return cursor;
    const parent = path.dirname(cursor);
    if (parent === cursor) return resolvedStart;
    cursor = parent;
  }
}

/**
 * Resolve and pin a trusted absolute Git executable outside the entire inspected repository boundary.
 *
 * @param {string} worktree
 * @returns {string | null}
 */
export function resolvePinnedGitBinary(worktree) {
  const boundary = findEnclosingRepoBoundary(worktree);
  const resolved = resolveExternalTool('git', boundary);
  if (!resolved.path || !path.isAbsolute(resolved.path)) return null;
  if (isPathInsideDir(resolved.path, boundary)) return null;
  try {
    const realBin = fs.realpathSync.native(resolved.path);
    if (isPathInsideDir(realBin, boundary)) return null;
  } catch {
    // Best-effort realpath check on resolved executable.
  }
  return resolved.path;
}

/**
 * Run git safely without a shell (`shell: false`), stripping API keys and repository-local GIT_*
 * overrides from the child environment and disabling external fsmonitor and signature hooks.
 *
 * @param {string} worktree
 * @param {string[]} args
 * @param {{ timeoutMs?: number, maxBuffer?: number, gitBin?: string | null, gitDir?: string | null, workTree?: string | null, allowGlobalConfig?: boolean }} [opts]
 * @returns {Promise<{ code: number, stdout: string, stderr: string, errorCode?: string | null }>}
 */
export function runGitSafe(
  worktree,
  args,
  {
    timeoutMs = GIT_TIMEOUT_MS,
    maxBuffer = MAX_GIT_BUFFER_BYTES,
    gitBin,
    gitDir = null,
    workTree = null,
    allowGlobalConfig = false,
  } = {},
) {
  const pinnedBin = gitBin !== undefined ? gitBin : resolvePinnedGitBinary(worktree);
  if (!pinnedBin || !path.isAbsolute(pinnedBin)) {
    return Promise.resolve({
      code: 127,
      stdout: '',
      stderr: 'Trusted absolute git executable not found',
      errorCode: 'ENOENT',
    });
  }
  const env = buildExternalEnv(findEnclosingRepoBoundary(worktree));
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (
      upper === TYPESAFE_API_KEY_ENV ||
      upper === 'GH_TOKEN' ||
      upper === 'GITHUB_TOKEN' ||
      REPO_LOCAL_GIT_ENV_RE.test(name)
    ) {
      delete env[name];
    }
  }
  if (gitDir) {
    env.GIT_DIR = gitDir;
    env.GIT_WORK_TREE = workTree ?? worktree;
  }
  env.GIT_OPTIONAL_LOCKS = '0';
  env.GIT_NO_LAZY_FETCH = '1';
  env.GIT_ATTR_NOSYSTEM = '1';
  if (!allowGlobalConfig) {
    env.GIT_CONFIG_NOSYSTEM = '1';
    env.GIT_CONFIG_GLOBAL = NULL_DEVICE;
  }
  env.LC_ALL = 'C';
  env.LANG = 'C';
  return new Promise((resolve) => {
    execFile(
      pinnedBin,
      [...SAFE_GIT_GLOBAL_FLAGS, ...args],
      {
        cwd: worktree,
        env,
        shell: false,
        windowsHide: true,
        timeout: timeoutMs,
        maxBuffer,
        encoding: 'utf8',
      },
      (err, stdout, stderr) => {
        const anyErr = /** @type {any} */ (err);
        const isNumericExit = err && typeof anyErr.code === 'number';
        const errorCode = !err
          ? null
          : isNumericExit
            ? null
            : typeof anyErr.code === 'string'
              ? anyErr.code
              : anyErr.killed || anyErr.signal
                ? 'TIMEOUT_OR_SIGNAL'
                : 'SPAWN_ERROR';
        resolve({
          code: err ? (isNumericExit ? anyErr.code : 1) : 0,
          stdout: String(stdout ?? ''),
          stderr: String(stderr ?? ''),
          errorCode,
        });
      },
    );
  });
}

/**
 * Parse `git status --porcelain=v1 -z` output into changed and untracked relative paths.
 *
 * @param {string} rawPorcelain
 * @returns {{ changedPaths: string[], untrackedPaths: string[] }}
 */
export function parsePorcelainStatusZ(rawPorcelain) {
  /** @type {string[]} */
  const changedPaths = [];
  /** @type {string[]} */
  const untrackedPaths = [];
  if (!rawPorcelain) return { changedPaths, untrackedPaths };
  const tokens = rawPorcelain.split('\0');
  for (let i = 0; i < tokens.length; i += 1) {
    const entry = tokens[i];
    if (entry.length < 4) continue;
    const xy = entry.slice(0, 2);
    const filePath = entry.slice(3);
    if (!filePath) continue;
    if (xy === '??') {
      untrackedPaths.push(filePath);
    } else {
      changedPaths.push(filePath);
      // Renames/copies in -z format carry a second NUL-delimited path (the original path).
      if (xy.includes('R') || xy.includes('C')) i += 1;
    }
  }
  return { changedPaths, untrackedPaths };
}

/**
 * Resolve symlinks on the deepest existing ancestor of `targetPath` while PRESERVING exact
 * filesystem casing (safe for I/O on case-sensitive Windows NTFS directories and POSIX).
 *
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalizePathPreserveCase(targetPath) {
  const resolved = path.resolve(targetPath);
  const missing = [];
  let cursor = resolved;
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return missing.length ? path.join(real, ...missing.reverse()) : real;
    } catch (err) {
      const code = /** @type {any} */ (err)?.code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        return resolved;
      }
      const parent = path.dirname(cursor);
      if (parent === cursor) return resolved;
      missing.push(path.basename(cursor));
      cursor = parent;
    }
  }
}

/**
 * Canonicalize a path for comparison fallback only (folds case on win32 only when inode
 * comparison is unavailable). Never pass this lowercased value to filesystem I/O.
 *
 * @param {string} targetPath
 * @returns {string}
 */
function canonicalizePathExact(targetPath) {
  const full = canonicalizePathPreserveCase(targetPath);
  return process.platform === 'win32' ? full.toLowerCase() : full;
}

/**
 * Determine whether two filesystem paths refer to the same file, using OS `(dev, ino)` identity
 * when both exist so both case-sensitive and case-insensitive volumes behave accurately.
 *
 * @param {string} pathA
 * @param {string} pathB
 * @returns {boolean}
 */
export function sameFilesystemTarget(pathA, pathB) {
  if (!pathA || !pathB) return false;
  try {
    const stA = fs.statSync(path.resolve(pathA), { bigint: true });
    const stB = fs.statSync(path.resolve(pathB), { bigint: true });
    if (stA.ino !== 0n && stB.ino !== 0n) {
      return stA.dev === stB.dev && stA.ino === stB.ino;
    }
  } catch {
    // At least one target does not exist yet; fall back to canonicalized path comparison.
  }
  return canonicalizePathExact(pathA) === canonicalizePathExact(pathB);
}

/**
 * Fallback shallow directory scan for non-git directories using streaming `opendirSync` so large
 * directories never allocate all entries before enforcing `maxEntries` (counting every entry,
 * including symlinks and skipped dirs).
 *
 * @param {string} rootDir
 * @param {string[]} [excludedPaths]
 * @param {{ maxDepth?: number, maxEntries?: number, maxAllowedMtimeMs?: number }} [limits]
 * @returns {{ mtimeMs: number | null, complete: boolean }}
 */
function scanDirectoryMtimeFallback(
  rootDir,
  excludedPaths = [],
  { maxDepth = FALLBACK_WALK_MAX_DEPTH, maxEntries = FALLBACK_WALK_MAX_ENTRIES, maxAllowedMtimeMs = Date.now() + FUTURE_CLOCK_SKEW_TOLERANCE_MS } = {},
) {
  let maxMtime = /** @type {number | null} */ (null);
  let visited = 0;
  let complete = true;
  const excludedParentDirs = excludedPaths.map((ex) => path.dirname(ex));
  const dirHasExcluded = (dirPath) => excludedParentDirs.some((exDir) => sameFilesystemTarget(dirPath, exDir));
  const recordIfValid = (ms) => {
    if (typeof ms === 'number' && Number.isFinite(ms) && ms <= maxAllowedMtimeMs && (maxMtime === null || ms > maxMtime)) {
      maxMtime = ms;
    }
  };
  /**
   * @param {string} dir
   * @param {number} depth
   */
  const walk = (dir, depth) => {
    if (depth > maxDepth) {
      complete = false;
      return;
    }
    if (visited >= maxEntries) {
      complete = false;
      return;
    }
    if (!dirHasExcluded(dir)) {
      const dirSt = lstatSafe(dir);
      if (dirSt && !dirSt.isSymbolicLink()) recordIfValid(dirSt.mtimeMs);
    }
    let dirHandle = /** @type {ReturnType<typeof fs.opendirSync> | null} */ (null);
    try {
      dirHandle = fs.opendirSync(dir);
    } catch {
      complete = false;
      return;
    }
    /** @type {string[]} */
    const subdirs = [];
    try {
      while (true) {
        let entry;
        try {
          entry = dirHandle.readSync();
        } catch {
          complete = false;
          break;
        }
        if (!entry) break;
        visited += 1;
        if (visited > maxEntries) {
          complete = false;
          break;
        }
        if (entry.name === '.git' || entry.name === 'node_modules') continue;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        if (excludedPaths.some((ex) => sameFilesystemTarget(full, ex))) continue;
        const st = lstatSafe(full);
        if (!st || st.isSymbolicLink()) continue;
        if (st.isFile()) {
          recordIfValid(st.mtimeMs);
        } else if (st.isDirectory()) {
          subdirs.push(full);
        }
      }
    } finally {
      try {
        dirHandle.closeSync();
      } catch {
        // Best-effort close of directory stream handle.
      }
    }
    for (const sub of subdirs) {
      if (visited >= maxEntries) {
        complete = false;
        break;
      }
      walk(sub, depth + 1);
    }
  };
  walk(rootDir, 0);
  if (maxMtime === null) {
    const rootHasExcluded = excludedPaths.some((ex) => sameFilesystemTarget(path.dirname(ex), rootDir));
    if (!rootHasExcluded) {
      const rootStat = lstatSafe(rootDir);
      if (rootStat) recordIfValid(rootStat.mtimeMs);
    }
  }
  return { mtimeMs: maxMtime, complete };
}

/**
 * Safely read a regular file strictly inside `repoRoot`: opens the file once with `O_NOFOLLOW`,
 * verifies every ancestor beneath `repoRoot` is a non-symlink directory whose `realpathSync.native`
 * stays inside `realRepoRoot`, and confirms the opened descriptor's `(dev, ino)` matches the
 * verified leaf inside that checked directory both before and after reading bounded bytes.
 *
 * @param {string} repoRoot
 * @param {string} realRepoRoot
 * @param {string} relPath
 * @param {number} maxBytes
 * @returns {{ status: string, raw: string, truncated: boolean }}
 */
/**
 * Per-file activity stamp: a same-size, mtime-preserving replacement still changes inode or ctime.
 * @param {ReturnType<typeof lstatSafe>} st
 * @returns {string}
 */
function fileActivityStamp(st) {
  return st ? `${st.size}:${st.mtimeMs}:${st.ctimeMs}:${st.dev}:${st.ino}` : '-';
}

/**
 * True when `git ls-files --stage -v -z` output lists an entry whose edits Git hides from diff and
 * status: assume-unchanged (lowercase tag), or skip-worktree (`S`) with the file present on disk.
 * A sparse-checkout `S` entry that is absent on disk hides nothing.
 * @param {string} repoRoot
 * @param {string} lsFilesZ
 * @returns {boolean}
 */
export function hasHiddenIndexEntries(repoRoot, lsFilesZ) {
  for (const rec of lsFilesZ.split('\0')) {
    if (/^[a-z] /.test(rec)) return true;
    const tab = rec.indexOf('\t');
    if (!rec.startsWith('S ') || tab < 0) continue;
    const abs = path.resolve(repoRoot, rec.slice(tab + 1));
    if (isPathInsideDir(abs, repoRoot) && lstatSafe(abs)) return true;
  }
  return false;
}

/**
 * True when `git ls-files --stage [-v] -z` output lists a gitlink (mode 160000) whose directory holds entries.
 * @param {string} repoRoot
 * @param {string} lsFilesZ
 * @returns {boolean}
 */
export function hasPopulatedSubmodule(repoRoot, lsFilesZ) {
  for (const rec of lsFilesZ.split('\0')) {
    const tab = rec.indexOf('\t');
    if (tab < 0 || !/^(?:[A-Za-z] )?160000 /.test(rec)) continue;
    const abs = path.resolve(repoRoot, rec.slice(tab + 1));
    if (!isPathInsideDir(abs, repoRoot)) continue;
    let dir = /** @type {ReturnType<typeof fs.opendirSync> | null} */ (null);
    try {
      dir = fs.opendirSync(abs);
      if (dir.readSync() !== null) return true;
    } catch (err) {
      if (/** @type {{ code?: string }} */ (err).code !== 'ENOENT') return true;
    } finally {
      dir?.closeSync();
    }
  }
  return false;
}

function readWorktreeFileStrictlyInside(repoRoot, realRepoRoot, relPath, maxBytes) {
  const abs = path.resolve(repoRoot, relPath);
  if (!isPathInsideDir(abs, repoRoot)) {
    return { status: 'outside_repo', raw: '', truncated: false };
  }
  const relFromRoot = path.relative(repoRoot, abs);
  const parts = relFromRoot.split(path.sep).filter(Boolean);
  const checkAncestorsAndLeaf = (openedStat) => {
    let cursor = repoRoot;
    for (let i = 0; i < parts.length - 1; i += 1) {
      cursor = path.join(cursor, parts[i]);
      const st = lstatSafe(cursor);
      if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
    }
    let realParent;
    try {
      realParent = fs.realpathSync.native(path.dirname(abs));
    } catch {
      return null;
    }
    if (realParent !== realRepoRoot && !isPathInsideDir(realParent, realRepoRoot)) {
      return null;
    }
    const leafPath = path.join(realParent, path.basename(abs));
    const leaf = fs.lstatSync(leafPath, { bigint: true, throwIfNoEntry: false });
    if (!leaf || !leaf.isFile() || leaf.isSymbolicLink()) return null;
    if (leaf.dev !== openedStat.dev || leaf.ino !== openedStat.ino) return null;
    return realParent;
  };

  let fd = /** @type {number | null} */ (null);
  try {
    fd = fs.openSync(abs, NOFOLLOW_READ_FLAGS);
    const openedStat = fs.fstatSync(fd, { bigint: true });
    if (!openedStat.isFile()) return { status: 'invalid', raw: '', truncated: false };
    if (openedStat.size > BigInt(maxBytes)) return { status: 'ok', raw: '', truncated: true };
    const realParentBefore = checkAncestorsAndLeaf(openedStat);
    if (!realParentBefore) return { status: 'ancestor_escape', raw: '', truncated: false };

    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    const chunkSize = 64 * 1024;
    while (true) {
      const toRead = Math.min(chunkSize, maxBytes + 1 - total);
      const slice = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, slice, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) return { status: 'ok', raw: '', truncated: true };
      chunks.push(n === toRead ? slice : slice.subarray(0, n));
    }

    const realParentAfter = checkAncestorsAndLeaf(openedStat);
    if (!realParentAfter || realParentAfter !== realParentBefore) {
      return { status: 'ancestor_escape_race', raw: '', truncated: false };
    }
    const buf = Buffer.concat(chunks, total);
    // PowerShell writes UTF-16; anything else with NUL bytes cannot be scanned as text.
    const encoding = detectLogEncoding(buf.subarray(0, 4096));
    if (encoding === 'unsupported') return { status: 'error', raw: '', truncated: false };
    return { status: 'ok', raw: decodeLogBuffer(buf, encoding, 0), truncated: false };
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    return { status: code === 'ENOENT' ? 'missing' : code === 'ELOOP' ? 'symlink' : 'error', raw: '', truncated: false };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close of verified worktree file descriptor.
      }
    }
  }
}

/**
 * Parse `git config --null --get-regexp` output into `{ key, value }[]`.
 *
 * @param {string} raw
 * @returns {Array<{ key: string, value: string }>}
 */
function parseGitConfigNullEntries(raw) {
  /** @type {Array<{ key: string, value: string }>} */
  const entries = [];
  if (!raw) return entries;
  for (const record of raw.split('\0')) {
    if (!record) continue;
    const nl = record.indexOf('\n');
    if (nl < 0) continue;
    const key = record.slice(0, nl).trim();
    const value = record.slice(nl + 1).trim();
    if (key) entries.push({ key, value });
  }
  return entries;
}

const MAX_SNAPSHOT_INDEX_BYTES = 128 * 1024 * 1024;
const MAX_SNAPSHOT_EXCLUDE_BYTES = 1024 * 1024;
const SHARED_INDEX_NAME_RE = /^sharedindex\.(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
const VALID_AUTOCRLF_VALUES = new Set(['true', 'false', 'input']);

/**
 * Copy a single regular non-symlink file into a destination path with mode 0600 (bounded size).
 *
 * @param {string} srcPath
 * @param {string} dstPath
 * @param {number} maxBytes
 * @returns {{ copied: boolean, buffer: Buffer | null }}
 */
function copyRegularFileSnapshot(srcPath, dstPath, maxBytes) {
  const cap = Math.max(0, maxBytes);
  let fd = /** @type {number | null} */ (null);
  try {
    fd = fs.openSync(srcPath, NOFOLLOW_READ_FLAGS);
    const st = fs.fstatSync(fd, { bigint: true });
    if (!st.isFile()) {
      throw new Error(`Git metadata path is not a regular file: ${path.basename(srcPath)}`);
    }
    if (st.size > BigInt(cap)) {
      throw new Error(`Git metadata file exceeds snapshot limit: ${path.basename(srcPath)}`);
    }
    if (!fs.constants.O_NOFOLLOW && !isRegularLeafMatch(srcPath, st)) {
      throw new Error(`Git metadata path is a symlink or changed during read: ${path.basename(srcPath)}`);
    }
    // Enforce the byte limit DURING the read (not only via initial fstat) so a file growing
    // concurrently can never exceed `maxBytes`.
    /** @type {Buffer[]} */
    const chunks = [];
    let total = 0;
    const chunkSize = 64 * 1024;
    while (true) {
      const remainingPlusOne = cap + 1 - total;
      const toRead = Math.min(chunkSize, remainingPlusOne);
      const slice = Buffer.allocUnsafe(toRead);
      const n = fs.readSync(fd, slice, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > cap) {
        throw new Error(`Git metadata file exceeds snapshot limit: ${path.basename(srcPath)}`);
      }
      chunks.push(n === toRead ? slice : slice.subarray(0, n));
    }
    const buf = Buffer.concat(chunks, total);
    fs.writeFileSync(dstPath, buf, { mode: 0o600 });
    // Keep the copy no newer than the source: Git's racy-entry check compares file mtimes against the
    // index mtime, and a newer copy could make Git trust stale cached stat data for a same-size edit.
    const srcTimeSec = Math.floor(Number(st.mtimeMs)) / 1000;
    fs.utimesSync(dstPath, srcTimeSec, srcTimeSec);
    return { copied: true, buffer: buf };
  } catch (err) {
    const code = /** @type {any} */ (err)?.code;
    if (code === 'ENOENT') return { copied: false, buffer: null };
    throw err;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // Best-effort close of metadata snapshot descriptor.
      }
    }
  }
}

/**
 * Extract the single `sharedindex.<oid>` filename referenced by a split Git index's `link`
 * extension, verified against `indexDir` so obsolete `sharedindex.*` files are never copied.
 *
 * @param {Buffer} indexBuf
 * @param {string} indexDir
 * @param {'sha1' | 'sha256'} objectFormat
 * @returns {string | null}
 */
function findReferencedSharedIndexName(indexBuf, indexDir, objectFormat) {
  const hashBytes = objectFormat === 'sha256' ? 32 : 20;
  // Need at least 12-byte header + 8-byte extension header + hashBytes payload + hashBytes trailer.
  if (indexBuf.length < 12 + 8 + hashBytes * 2) return null;
  for (let pos = indexBuf.length - hashBytes - 8; pos >= 12; pos -= 1) {
    if (
      indexBuf[pos] !== 0x6c ||
      indexBuf[pos + 1] !== 0x69 ||
      indexBuf[pos + 2] !== 0x6e ||
      indexBuf[pos + 3] !== 0x6b
    ) {
      continue;
    }
    const extLen = indexBuf.readUInt32BE(pos + 4);
    if (extLen >= hashBytes && pos + 8 + extLen <= indexBuf.length - hashBytes) {
      const hex = indexBuf.subarray(pos + 8, pos + 8 + hashBytes).toString('hex');
      const candidateName = `sharedindex.${hex}`;
      if (SHARED_INDEX_NAME_RE.test(candidateName)) {
        const st = lstatSafe(path.join(indexDir, candidateName));
        if (st && st.isFile() && !st.isSymbolicLink()) return candidateName;
      }
    }
  }
  return null;
}

/**
 * Format a filesystem path for safe embedding as a quoted Git config string value.
 *
 * @param {string} value
 * @returns {string}
 */
function formatGitConfigString(value) {
  const normalized = process.platform === 'win32' ? value.replace(/\\/g, '/') : value;
  return `"${normalized.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

/**
 * Resolve Git's default XDG global excludes file (`$XDG_CONFIG_HOME/git/ignore` or `~/.config/git/ignore`)
 * when `core.excludesFile` is not explicitly configured.
 *
 * @param {string} repoRoot
 * @param {Record<string, string | undefined>} [env]
 * @returns {string | null}
 */
function resolveDefaultGlobalExcludesPath(repoRoot, env = process.env) {
  const xdg = typeof env.XDG_CONFIG_HOME === 'string' ? env.XDG_CONFIG_HOME.trim() : '';
  if (xdg) {
    return path.resolve(repoRoot, xdg, 'git', 'ignore');
  }
  const homeDir = (env.HOME || env.USERPROFILE || os.homedir() || '').trim();
  return homeDir ? path.join(homeDir, '.config', 'git', 'ignore') : null;
}

/**
 * Create a temporary, watchdog-owned isolated `GIT_DIR` snapshot containing only clean config
 * (zero filters/hooks/includes), read-only `objects/info/alternates`, `HEAD`, `info/exclude`,
 * snapshotted global `core.excludesFile` (when available), and a snapshot copy of the repository
 * `index` (plus any `sharedindex.*` files for split-index repos).
 * Prevents a concurrent worker from modifying `.git/config` or `.git/info/attributes` to execute
 * arbitrary filter commands under the watchdog's account.
 *
 * @param {{
 *   objectsDir: string,
 *   indexPath: string | null,
 *   infoExcludePath: string | null,
 *   globalExcludesPath?: string | null,
 *   initialExcludesIncomplete?: boolean,
 *   headOid: string | null,
 *   objectFormat: 'sha1' | 'sha256',
 *   safeCoreBooleans?: Record<string, boolean>,
 *   safeAutoCrlf?: string | null,
 *   workerRoots?: string[],
 * }} opts
 * @returns {{ gitDir: string, excludesIncomplete: boolean }}
 */
function createIsolatedGitDirSnapshot({
  objectsDir,
  indexPath,
  infoExcludePath,
  globalExcludesPath = null,
  initialExcludesIncomplete = false,
  headOid,
  objectFormat,
  safeCoreBooleans = {},
  safeAutoCrlf = null,
  workerRoots = [],
}) {
  if (/[\r\n\x00]/.test(objectsDir)) {
    throw new Error('Refusing to isolate Git objects directory with control characters');
  }
  // The worker runs as the same OS user, so 0700 does not protect a snapshot inside its tree.
  const tmpRoot = canonicalizePathExact(os.tmpdir());
  for (const root of workerRoots) {
    if (isPathInsideDir(tmpRoot, canonicalizePathExact(root))) {
      throw new Error('Refusing to create the Git metadata snapshot inside the worker worktree (check TMPDIR)');
    }
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-wd-git-'));
  try {
    if (process.platform !== 'win32') {
      fs.chmodSync(dir, 0o700);
    }
    fs.mkdirSync(path.join(dir, 'objects', 'info'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'refs'), { recursive: true, mode: 0o700 });
    fs.mkdirSync(path.join(dir, 'info'), { recursive: true, mode: 0o700 });

    const altRaw = process.platform === 'win32' ? objectsDir.replace(/\\/g, '/') : objectsDir;
    const altLine =
      altRaw.startsWith('"') || altRaw.startsWith('#')
        ? `"${altRaw.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`
        : altRaw;
    fs.writeFileSync(path.join(dir, 'objects', 'info', 'alternates'), `${altLine}\n`, { mode: 0o600 });
    fs.writeFileSync(path.join(dir, 'HEAD'), headOid ? `${headOid}\n` : 'ref: refs/heads/unborn\n', { mode: 0o600 });

    let excludesIncomplete = Boolean(initialExcludesIncomplete);
    if (infoExcludePath) {
      try {
        copyRegularFileSnapshot(infoExcludePath, path.join(dir, 'info', 'exclude'), MAX_SNAPSHOT_EXCLUDE_BYTES);
      } catch {
        excludesIncomplete = true;
      }
    }

    const snapshotGlobalExcludePath = path.join(dir, 'info', 'global-exclude');
    let copiedGlobalExclude = false;
    if (!excludesIncomplete && globalExcludesPath) {
      if (/[\r\n\x00]/.test(globalExcludesPath)) {
        excludesIncomplete = true;
      } else {
        try {
          const res = copyRegularFileSnapshot(globalExcludesPath, snapshotGlobalExcludePath, MAX_SNAPSHOT_EXCLUDE_BYTES);
          copiedGlobalExclude = res.copied;
        } catch {
          excludesIncomplete = true;
        }
      }
    }

    const coreLines = [
      `repositoryformatversion = ${objectFormat === 'sha256' ? '1' : '0'}`,
      'bare = false',
      'fsmonitor = false',
      'untrackedCache = false',
      `attributesFile = ${NULL_DEVICE}`,
      `excludesFile = ${copiedGlobalExclude ? formatGitConfigString(snapshotGlobalExcludePath) : NULL_DEVICE}`,
    ];
    for (const key of ['filemode', 'ignorecase', 'precomposeunicode', 'symlinks']) {
      if (typeof safeCoreBooleans[key] === 'boolean') {
        coreLines.push(`${key} = ${safeCoreBooleans[key] ? 'true' : 'false'}`);
      }
    }
    if (safeAutoCrlf && VALID_AUTOCRLF_VALUES.has(safeAutoCrlf)) {
      coreLines.push(`autocrlf = ${safeAutoCrlf}`);
    }
    const configSections = [`[core]\n\t${coreLines.join('\n\t')}\n`];
    if (objectFormat === 'sha256') {
      configSections.push('[extensions]\n\tobjectformat = sha256\n');
    }
    fs.writeFileSync(path.join(dir, 'config'), configSections.join(''), { mode: 0o600 });

    if (indexPath) {
      const indexSnap = copyRegularFileSnapshot(indexPath, path.join(dir, 'index'), MAX_SNAPSHOT_INDEX_BYTES);
      if (indexSnap.copied && indexSnap.buffer) {
        // Copy ONLY the single `sharedindex.<oid>` companion referenced by the captured index's
        // `link` extension, enforcing one combined byte cap across index + shared index.
        const indexDir = path.dirname(indexPath);
        const sharedName = findReferencedSharedIndexName(indexSnap.buffer, indexDir, objectFormat);
        if (sharedName) {
          const remainingBytes = MAX_SNAPSHOT_INDEX_BYTES - indexSnap.buffer.length;
          copyRegularFileSnapshot(path.join(indexDir, sharedName), path.join(dir, sharedName), remainingBytes);
        }
      }
    }
    return { gitDir: dir, excludesIncomplete };
  } catch (err) {
    fs.rmSync(dir, { recursive: true, force: true });
    throw err;
  }
}

/**
 * Inspect a worktree for git diff, git diff --stat, untracked files, and latest worktree mtime.
 *
 * @param {string} worktreeDir
 * @param {{ baseRef?: string | null, excludePaths?: string[], gitRunner?: typeof runGitSafe, nowMs?: number, activityOnly?: boolean }} [opts]
 * @returns {Promise<{
 *   isGitRepo: boolean,
 *   diff: string,
 *   stagedDiff: string,
 *   diffStat: string,
 *   untrackedFiles: string[],
 *   fileContents: Record<string, string>,
 *   stagedFileContents: Record<string, string>,
 *   oldFileContents: Record<string, string>,
 *   unavailableNewFiles: string[],
 *   unavailableStagedFiles: string[],
 *   unavailableOldFiles: string[],
 *   untrackedTestContents: Record<string, string>,
 *   untrackedConfigContents: Record<string, string>,
 *   untrackedSourceContents: Record<string, string>,
 *   hasUnreadableUntrackedTests: boolean,
 *   cheatingScanIncomplete: boolean,
 *   worktreeMtimeMs: number | null,
 *   activitySignature: string,
 *   hasUncommittedChanges: boolean,
 *   worktreeScanComplete: boolean,
 * }>}
 */
export async function inspectWorktree(
  worktreeDir,
  { baseRef = null, excludePaths = [], gitRunner = runGitSafe, nowMs = Date.now(), activityOnly = false } = {},
) {
  const maxAllowedMtimeMs = (typeof nowMs === 'number' && Number.isFinite(nowMs) ? nowMs : Date.now()) + FUTURE_CLOCK_SKEW_TOLERANCE_MS;
  const resolvedRoot = path.resolve(worktreeDir);
  const realRootStat = statSafe(resolvedRoot);
  if (!realRootStat) {
    throw new Error(`Worktree path does not exist: ${stripTerminalControls(worktreeDir)}`);
  }
  if (!realRootStat.isDirectory()) {
    throw new Error(`Worktree path is not a directory: ${stripTerminalControls(worktreeDir)}`);
  }
  const excludedList = (excludePaths || [])
    .filter((p) => typeof p === 'string' && p.trim().length > 0)
    .map((p) => path.resolve(p));
  const isExcluded = (absPath) => excludedList.some((ex) => sameFilesystemTarget(absPath, ex));

  // Pin one trusted Git executable outside the enclosing repository before running any Git command.
  // Every Git call passes its isolation options through the runner interface, so a supervisor that
  // wraps `runGitSafe` (timing, logging) keeps the pinned binary and the isolated GIT_DIR.
  const pinnedGit = resolvePinnedGitBinary(resolvedRoot);
  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const execGit = (cwd, args) =>
    gitRunner(cwd, args, { gitBin: pinnedGit });

  const topRes = await execGit(resolvedRoot, ['rev-parse', '--is-inside-work-tree']);
  if (topRes.code !== 0) {
    const detail = stripTerminalControls(topRes.stderr || topRes.stdout || `exit ${topRes.code}`).trim().slice(0, 160);
    const notAGitRepo = /not a git repository/i.test(topRes.stderr);
    const invalidGitfile = /gitfile does not point to a valid repository/i.test(topRes.stderr);
    if (notAGitRepo || invalidGitfile) {
      // A `.git` entry that Git cannot open (e.g. a linked worktree whose gitdir is gone, or an
      // empty/corrupt `.git` directory) is broken metadata, not a plain directory: never report it
      // as a clean, complete scan. Git 2.56+ reports invalid gitfiles as
      // `fatal: gitfile does not point to a valid repository` instead of `not a git repository`.
      if (invalidGitfile || lstatSafe(path.join(findEnclosingRepoBoundary(resolvedRoot), '.git'))) {
        throw new Error(`Git inspection failed (a .git entry exists but Git cannot open the repository: ${detail})`);
      }
      const scan = scanDirectoryMtimeFallback(resolvedRoot, excludedList, { maxAllowedMtimeMs });
      return {
        isGitRepo: false,
        diff: '',
        stagedDiff: '',
        diffStat: '',
        untrackedFiles: [],
        fileContents: {},
        stagedFileContents: {},
        oldFileContents: {},
        unavailableNewFiles: [],
        unavailableStagedFiles: [],
        unavailableOldFiles: [],
        untrackedTestContents: {},
        untrackedConfigContents: {},
        untrackedSourceContents: {},
        hasUnreadableUntrackedTests: false,
        // Without Git there is no diff, so tests were never checked: never report them as clean.
        cheatingScanIncomplete: true,
        worktreeMtimeMs: scan.mtimeMs,
        activitySignature: '',
        hasUncommittedChanges: false,
        worktreeScanComplete: scan.complete,
      };
    }
    throw new Error(`Git inspection failed (${detail})`);
  }
  if (topRes.stdout.trim() !== 'true') {
    const scan = scanDirectoryMtimeFallback(resolvedRoot, excludedList, { maxAllowedMtimeMs });
    return {
      isGitRepo: false,
      diff: '',
      stagedDiff: '',
      diffStat: '',
      untrackedFiles: [],
      fileContents: {},
      stagedFileContents: {},
      oldFileContents: {},
      unavailableNewFiles: [],
      unavailableStagedFiles: [],
      unavailableOldFiles: [],
      untrackedTestContents: {},
      untrackedConfigContents: {},
      untrackedSourceContents: {},
      hasUnreadableUntrackedTests: false,
      cheatingScanIncomplete: true,
      worktreeMtimeMs: scan.mtimeMs,
      activitySignature: '',
      hasUncommittedChanges: false,
      worktreeScanComplete: scan.complete,
    };
  }

  // Porcelain v1 paths are relative to the repository top-level, not a subdirectory cwd.
  // Strip only the trailing newline so worktree directories with trailing spaces are preserved.
  const topLevelRes = await execGit(resolvedRoot, ['rev-parse', '--show-toplevel']);
  const rawTopLevel = topLevelRes.stdout.replace(/\r?\n$/, '');
  if (topLevelRes.code !== 0 || !rawTopLevel) {
    throw new Error(`Git top-level lookup failed (exit ${topLevelRes.code})`);
  }
  const repoRoot = path.resolve(rawTopLevel);

  // Determine object format and empty tree OID so `--attr-source=<emptyTree>` ignores all
  // worktree `.gitattributes` files atomically inside Git itself.
  const fmtRes = await execGit(repoRoot, ['rev-parse', '--show-object-format']);
  const objectFormat = fmtRes.code === 0 && fmtRes.stdout.trim() === 'sha256' ? 'sha256' : 'sha1';
  const emptyTreeOid = objectFormat === 'sha256' ? EMPTY_TREE_SHA256 : EMPTY_TREE_SHA1;

  // Refuse worktree-local clean/smudge/process filters and `.git/info/attributes` filter directives,
  // and collect safe core settings plus objects/index/exclude paths for isolated GIT_DIR execution.
  const FILTER_KEY_RE = '^filter\\..*\\.(clean|smudge|process)$';
  const SAFE_CORE_KEY_RE = '^core\\.(filemode|ignorecase|precomposeunicode|symlinks|autocrlf)$';
  const execGitReadEffectiveConfig = (cwd, args) =>
    gitRunner(cwd, args, { gitBin: pinnedGit, allowGlobalConfig: true });
  const [
    localFiltersRes,
    allFiltersRes,
    infoAttrsPathRes,
    infoExcludePathRes,
    objectsPathRes,
    indexPathRes,
    safeCoreRes,
    effectiveAutoCrlfRes,
    effectiveExcludesRes,
  ] = await Promise.all([
    execGit(repoRoot, ['config', '--local', '--null', '--get-regexp', FILTER_KEY_RE]),
    execGit(repoRoot, ['config', '--null', '--get-regexp', FILTER_KEY_RE]),
    execGit(repoRoot, ['rev-parse', '--git-path', 'info/attributes']),
    execGit(repoRoot, ['rev-parse', '--git-path', 'info/exclude']),
    execGit(repoRoot, ['rev-parse', '--git-path', 'objects']),
    execGit(repoRoot, ['rev-parse', '--git-path', 'index']),
    execGit(repoRoot, ['config', '--local', '--null', '--get-regexp', SAFE_CORE_KEY_RE]),
    execGitReadEffectiveConfig(repoRoot, ['config', '--get', 'core.autocrlf']),
    execGitReadEffectiveConfig(repoRoot, ['config', '--null', '--type=path', '--get', 'core.excludesFile']),
  ]);
  if (infoAttrsPathRes.code === 0) {
    const rawInfoAttrPath = infoAttrsPathRes.stdout.replace(/\r?\n$/, '');
    if (rawInfoAttrPath) {
      const infoRead = readRegularFileNoFollowSafe(path.resolve(repoRoot, rawInfoAttrPath), { maxBytes: 256 * 1024 });
      if (infoRead.status === 'ok' && /(?:^|\s)filter=/.test(infoRead.raw)) {
        throw new Error('Refusing to inspect worktree with filter directives in .git/info/attributes');
      }
    }
  }
  if (localFiltersRes.errorCode) {
    throw new Error(`Git config inspection failed (${localFiltersRes.errorCode})`);
  }
  if (localFiltersRes.code === 0) {
    const activeLocal = parseGitConfigNullEntries(localFiltersRes.stdout).filter((e) => e.value.length > 0);
    if (activeLocal.length > 0) {
      throw new Error(
        `Refusing to inspect worktree with configured repository Git filters (${activeLocal.map((e) => stripTerminalControls(e.key)).join(', ')})`,
      );
    }
  } else if (localFiltersRes.code !== 1) {
    throw new Error(`Git config inspection failed (exit ${localFiltersRes.code})`);
  }
  if (allFiltersRes.errorCode) {
    throw new Error(`Git global filter inspection failed (${allFiltersRes.errorCode})`);
  }
  /** @type {string[]} */
  const disableFilterArgs = [];
  if (allFiltersRes.code === 0) {
    const seenKeys = new Set();
    for (const entry of parseGitConfigNullEntries(allFiltersRes.stdout)) {
      if (!entry.value || seenKeys.has(entry.key)) continue;
      seenKeys.add(entry.key);
      disableFilterArgs.push('-c', `${entry.key}=`);
    }
  } else if (allFiltersRes.code !== 1) {
    throw new Error(`Git global filter inspection failed (exit ${allFiltersRes.code})`);
  }

  /** @type {Record<string, boolean>} */
  const safeCoreBooleans = {};
  let safeAutoCrlf = /** @type {string | null} */ (null);
  if (effectiveAutoCrlfRes.code === 0) {
    const val = effectiveAutoCrlfRes.stdout.trim().toLowerCase();
    if (VALID_AUTOCRLF_VALUES.has(val)) safeAutoCrlf = val;
  }
  if (safeCoreRes.code === 0) {
    for (const entry of parseGitConfigNullEntries(safeCoreRes.stdout)) {
      const shortKey = entry.key.slice('core.'.length).toLowerCase();
      const val = entry.value.toLowerCase();
      if (shortKey === 'autocrlf') {
        if (VALID_AUTOCRLF_VALUES.has(val)) safeAutoCrlf = val;
      } else if (val === 'true' || val === 'false') {
        safeCoreBooleans[shortKey] = val === 'true';
      }
    }
  }

  /**
   * Distinguish a genuine unborn branch from a failed/timed-out HEAD lookup; throw on the latter.
   * @param {number} headExit
   */
  const assertUnbornHead = async (headExit) => {
    const symRes = await execGit(repoRoot, ['symbolic-ref', '-q', 'HEAD']);
    const symRef = symRes.stdout.trim();
    if (symRes.code !== 0 || !symRef.startsWith('refs/')) {
      throw new Error(`Git inspection failed: unable to resolve HEAD (exit ${headExit})`);
    }
    const refExistsRes = await execGit(repoRoot, ['show-ref', '--verify', '--quiet', symRef]);
    if (refExistsRes.errorCode || refExistsRes.code !== 1) {
      throw new Error(`Git inspection failed: HEAD ref "${stripTerminalControls(symRef)}" is unreadable`);
    }
  };

  let baseOid = /** @type {string | null} */ (null);
  let headOid = /** @type {string | null} */ (null);
  if (baseRef) {
    if (baseRef.startsWith('-') || /[\x00-\x1f\x7f]/.test(baseRef)) {
      throw new Error(`Invalid --base ref "${stripTerminalControls(baseRef)}"`);
    }
    const [revRes, headRes] = await Promise.all([
      execGit(repoRoot, ['rev-parse', '--verify', '--end-of-options', `${baseRef}^{commit}`]),
      execGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']),
    ]);
    const oid = revRes.stdout.trim();
    if (revRes.code !== 0 || !COMMIT_OID_RE.test(oid)) {
      throw new Error(`Unable to resolve --base ref "${stripTerminalControls(baseRef)}"`);
    }
    baseOid = oid;
    const hOid = headRes.stdout.trim();
    if (headRes.code === 0 && COMMIT_OID_RE.test(hOid)) headOid = hOid;
    else await assertUnbornHead(headRes.code);
  } else {
    const headRes = await execGit(repoRoot, ['rev-parse', '--verify', 'HEAD^{commit}']);
    const oid = headRes.stdout.trim();
    if (headRes.code === 0 && COMMIT_OID_RE.test(oid)) {
      baseOid = oid;
      headOid = oid;
    } else {
      await assertUnbornHead(headRes.code);
    }
  }

  // Require Git support for `--attr-source` (Git >= 2.41) so worktree `.gitattributes` files are
  // atomically ignored inside every Git process; refuse older Git rather than relying on a racy
  // pre-check that a concurrent worker could bypass between config inspection and diff/status.
  const attrProbe = await execGit(repoRoot, [`--attr-source=${emptyTreeOid}`, 'rev-parse', '--git-dir']);
  if (attrProbe.code !== 0) {
    if (/unknown option|usage:/i.test(attrProbe.stderr)) {
      throw new Error(
        'Git >= 2.41 is required for atomic --attr-source filter isolation on mutable worktrees',
      );
    }
    throw new Error(`Git --attr-source probe failed (exit ${attrProbe.code})`);
  }
  const attrSourceArgs = [`--attr-source=${emptyTreeOid}`];

  // Build an isolated watchdog-owned GIT_DIR snapshot (clean config, no info/attributes, read-only
  // objects alternates, info/exclude, snapshotted index + sharedindex) for all worktree-inspecting
  // Git commands so concurrent worker edits to `.git/config` or `.git/info/attributes` cannot run filters.
  let isolatedGitDir = /** @type {string | null} */ (null);
  let excludesIncomplete = false;
  const rawIndexPath = indexPathRes.code === 0 ? indexPathRes.stdout.replace(/\r?\n$/, '') : '';
  const realIndexPath = rawIndexPath ? path.resolve(repoRoot, rawIndexPath) : null;
  let initialExcludesIncomplete = Boolean(infoExcludePathRes.errorCode || infoExcludePathRes.code !== 0);
  const realInfoExcludePath =
    infoExcludePathRes.code === 0 && infoExcludePathRes.stdout.replace(/\r?\n$/, '')
      ? path.resolve(repoRoot, infoExcludePathRes.stdout.replace(/\r?\n$/, ''))
      : null;
  let globalExcludesPath = /** @type {string | null} */ (null);
  if (effectiveExcludesRes.errorCode || (effectiveExcludesRes.code !== 0 && effectiveExcludesRes.code !== 1)) {
    initialExcludesIncomplete = true;
  } else if (effectiveExcludesRes.code === 0) {
    const rawGlobalExcludes = effectiveExcludesRes.stdout.replace(/\0$/, '');
    if (rawGlobalExcludes === '') {
      // Explicit empty `core.excludesFile` disables Git's default XDG ignore file.
      globalExcludesPath = null;
    } else if (/[\r\n\x00]/.test(rawGlobalExcludes)) {
      initialExcludesIncomplete = true;
    } else {
      globalExcludesPath = path.resolve(repoRoot, rawGlobalExcludes);
    }
  } else {
    globalExcludesPath = resolveDefaultGlobalExcludesPath(repoRoot);
  }
  {
    if (indexPathRes.code !== 0 || indexPathRes.errorCode || !realIndexPath) {
      throw new Error(`Git inspection failed: unable to locate repository index (exit ${indexPathRes.code})`);
    }
    const rawObjectsPath = objectsPathRes.code === 0 ? objectsPathRes.stdout.replace(/\r?\n$/, '') : '';
    const objectsAbs = rawObjectsPath ? path.resolve(repoRoot, rawObjectsPath) : '';
    const objectsSt = objectsAbs ? statSafe(objectsAbs) : null;
    if (!objectsAbs || !objectsSt || !objectsSt.isDirectory()) {
      throw new Error('Git inspection failed: unable to locate repository objects directory for metadata isolation');
    }
    const snapshot = createIsolatedGitDirSnapshot({
      objectsDir: objectsAbs,
      indexPath: realIndexPath,
      infoExcludePath: realInfoExcludePath,
      globalExcludesPath,
      initialExcludesIncomplete,
      headOid,
      objectFormat,
      safeCoreBooleans,
      safeAutoCrlf,
      workerRoots: [resolvedRoot, repoRoot, findEnclosingRepoBoundary(resolvedRoot)],
    });
    isolatedGitDir = snapshot.gitDir;
    excludesIncomplete = snapshot.excludesIncomplete;
  }

  /**
   * @param {string} cwd
   * @param {string[]} args
   */
  const execGitIsolated = (cwd, args) =>
    gitRunner(cwd, args, { gitBin: pinnedGit, gitDir: isolatedGitDir, workTree: repoRoot });

  try {
    const diffPrefix = [
      ...attrSourceArgs,
      ...disableFilterArgs,
      '-c',
      'diff.noprefix=false',
      '-c',
      'core.quotepath=false',
      'diff',
      '--ignore-submodules=all',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--src-prefix=a/',
      '--dst-prefix=b/',
    ];
    const statPrefix = [
      ...attrSourceArgs,
      ...disableFilterArgs,
      '-c',
      'core.quotepath=false',
      'diff',
      '--ignore-submodules=all',
      '--no-ext-diff',
      '--no-textconv',
      '--no-color',
      '--stat',
    ];

    // Confirmed unborn HEAD (no commits yet) diffs the final working tree against Git's empty tree.
    const compareRef = baseOid ?? emptyTreeOid;

    const [diffRes, stagedDiffRes, statRes] = await Promise.all([
      execGitIsolated(repoRoot, [...diffPrefix, compareRef, '--']),
      execGitIsolated(repoRoot, [...diffPrefix, '--cached', compareRef, '--']),
      execGitIsolated(repoRoot, [...statPrefix, compareRef, '--']),
    ]);
    if (diffRes.code !== 0) {
      throw new Error(`Git diff failed (exit ${diffRes.code}); refusing to treat partial or missing diff as clean`);
    }
    if (stagedDiffRes.code !== 0) {
      throw new Error(`Git staged diff failed (exit ${stagedDiffRes.code})`);
    }
    if (statRes.code !== 0) {
      throw new Error(`Git diff --stat failed (exit ${statRes.code})`);
    }
    const diff = diffRes.stdout;
    const stagedDiff = stagedDiffRes.stdout;
    const diffStat = statRes.stdout;

    const [statusRes, lastCommitRes, gitlinkRes] = await Promise.all([
      execGitIsolated(repoRoot, [
        ...attrSourceArgs,
        ...disableFilterArgs,
        '-c',
        'core.quotepath=false',
        'status',
        '--ignore-submodules=all',
        '--porcelain=v1',
        '-z',
        '--untracked-files=all',
      ]),
      headOid
        ? execGitIsolated(repoRoot, ['log', '-1', '--no-show-signature', '--format=%ct', headOid])
        : Promise.resolve({ code: 1, stdout: '', stderr: '' }),
      execGitIsolated(repoRoot, ['ls-files', '--stage', '-v', '-z']),
    ]);
    if (statusRes.code !== 0) {
      throw new Error(`Git status failed (exit ${statusRes.code})`);
    }

    const { changedPaths, untrackedPaths } = parsePorcelainStatusZ(statusRes.stdout);
    const filteredChanged = [];
    const filteredUntracked = [];
    let maxMtime = /** @type {number | null} */ (null);
    const recordMtime = (ms) => {
      // Exclude implausible future timestamps (e.g. future-dated HEAD commit) beyond clock-skew tolerance.
      if (typeof ms === 'number' && Number.isFinite(ms) && ms <= maxAllowedMtimeMs && (maxMtime === null || ms > maxMtime)) {
        maxMtime = ms;
      }
    };

    const excludedParentDirs = excludedList.map((ex) => path.dirname(ex));
    const dirHasExcludedFile = (dirPath) => excludedParentDirs.some((exDir) => sameFilesystemTarget(dirPath, exDir));

    /** @type {string[]} */
    const activityParts = [];
    for (const rel of changedPaths) {
      const abs = path.resolve(repoRoot, rel);
      if (!isPathInsideDir(abs, repoRoot) || isExcluded(abs)) continue;
      filteredChanged.push(rel);
      // lstat never follows a link, so a changed symlink counts by its own mtime.
      const st = lstatSafe(abs);
      activityParts.push(`${rel}\0${fileActivityStamp(st)}`);
      if (st) {
        // `cp -p` / `touch -r` keep an old mtime, but the change time is always fresh.
        recordMtime(Math.max(st.mtimeMs, st.ctimeMs));
      } else {
        // Unstaged deletion: inspect the nearest surviving parent directory inside repoRoot, skipping
        // directories that also hold watchdog output (--out / --log) whose writes update directory mtime.
        let parent = path.dirname(abs);
        while (parent !== repoRoot && isPathInsideDir(parent, repoRoot)) {
          const pst = lstatSafe(parent);
          if (pst && !pst.isSymbolicLink()) {
            if (!dirHasExcludedFile(parent)) recordMtime(pst.mtimeMs);
            break;
          }
          const nextParent = path.dirname(parent);
          if (nextParent === parent) break;
          parent = nextParent;
        }
        if (parent === repoRoot && !dirHasExcludedFile(repoRoot)) {
          const rootSt = lstatSafe(repoRoot);
          if (rootSt && !rootSt.isSymbolicLink()) recordMtime(rootSt.mtimeMs);
        }
      }
    }
    if (!excludesIncomplete) {
      for (const rel of untrackedPaths) {
        const abs = path.resolve(repoRoot, rel);
        if (!isPathInsideDir(abs, repoRoot) || isExcluded(abs)) continue;
        filteredUntracked.push(rel);
        const st = lstatSafe(abs);
        activityParts.push(`?${rel}\0${fileActivityStamp(st)}`);
        if (st) recordMtime(Math.max(st.mtimeMs, st.ctimeMs));
      }
    }

    if (realIndexPath) {
      const idxStat = lstatSafe(realIndexPath);
      if (idxStat && !idxStat.isSymbolicLink()) recordMtime(idxStat.mtimeMs);
    }

    if (lastCommitRes.code === 0 && /^\d+$/.test(lastCommitRes.stdout.trim())) {
      recordMtime(Number(lastCommitRes.stdout.trim()) * 1000);
    }

    // Diff and status skip submodules, so edits inside a populated submodule are invisible here.
    // Treat the activity scan as incomplete then (or when the index listing fails) so a stall is never confirmed.
    // assume-unchanged / skip-worktree entries hide edits from diff and status too, and Git lists an
    // untracked nested repository as one `dir/` entry without its files.
    const hiddenEdits =
      gitlinkRes.code !== 0 ||
      hasHiddenIndexEntries(repoRoot, gitlinkRes.stdout) ||
      hasPopulatedSubmodule(repoRoot, gitlinkRes.stdout) ||
      filteredUntracked.some((rel) => rel.endsWith('/'));
    let worktreeScanComplete = !hiddenEdits && !excludesIncomplete;
    if (maxMtime === null) {
      const scan = scanDirectoryMtimeFallback(repoRoot, excludedList, { maxAllowedMtimeMs });
      recordMtime(scan.mtimeMs);
      worktreeScanComplete = worktreeScanComplete && scan.complete;
    }

    // The pre-kill recheck needs only the activity snapshot: return before the slow content reads
    // so the snapshot is as fresh as possible when the caller compares it.
    if (activityOnly) {
      return {
        isGitRepo: true,
        diff,
        stagedDiff,
        diffStat,
        untrackedFiles: filteredUntracked,
        fileContents: {},
        stagedFileContents: {},
        oldFileContents: {},
        unavailableNewFiles: [],
        unavailableStagedFiles: [],
        unavailableOldFiles: [],
        untrackedTestContents: {},
        untrackedConfigContents: {},
        untrackedSourceContents: {},
        hasUnreadableUntrackedTests: excludesIncomplete,
        cheatingScanIncomplete: true,
        worktreeMtimeMs: maxMtime,
        activitySignature: activityParts.join('\n'),
        hasUncommittedChanges: filteredChanged.length > 0 || filteredUntracked.length > 0,
        worktreeScanComplete,
      };
    }

    // Load complete bounded contents of eligible JS/MJS/CJS/TS/PY, workflow YAML, and package.json
    // files from BOTH the selected diff (including committed --base changes) and uncommitted status,
    // plus their base/old contents and untracked test, config, and source files.
    /** @type {Record<string, string>} */
    const fileContents = {};
    /** @type {Record<string, string>} */
    const stagedFileContents = {};
    /** @type {Record<string, string>} */
    const oldFileContents = {};
    /** @type {Set<string>} */
    const unavailableNewFilesSet = new Set();
    /** @type {Set<string>} */
    const unavailableStagedFilesSet = new Set();
    /** @type {Set<string>} */
    const unavailableOldFilesSet = new Set();
    /** @type {Record<string, string>} */
    const untrackedTestContents = {};
    /** @type {Record<string, string>} */
    const untrackedConfigContents = {};
    /** @type {Record<string, string>} */
    const untrackedSourceContents = {};
    const MAX_TEST_FILE_BYTES = 1024 * 1024;
    const MAX_TEST_FILES = 64;
    const WORKFLOW_YAML_RE = /(?:^|\/)\.github\/workflows\/[^/]+\.ya?ml$/i;

    const diffJsCandidates = new Set();
    const deletedInDiff = new Set();
    // Rename sources are read only for their base blob: the old path is absent from disk by design.
    const renameSources = new Set();
    const currentTargets = new Set(filteredChanged);
    const baseOldContentPaths = new Set();
    for (const sec of parseUnifiedDiff(diff)) {
      const oldTarget = sec.oldPath || sec.filePath;
      if (
        !sec.isNewFile &&
        oldTarget &&
        (isTestFilePath(oldTarget, { gitPath: true }) || isPackageJsonPath(oldTarget, { gitPath: true }))
      ) {
        baseOldContentPaths.add(oldTarget);
      }
      if (sec.isDeletedFile) {
        deletedInDiff.add(oldTarget);
      } else if (sec.filePath) {
        diffJsCandidates.add(sec.filePath);
        currentTargets.add(sec.filePath);
      }
      if (sec.oldPath && sec.oldPath !== sec.filePath) {
        diffJsCandidates.add(sec.oldPath);
        renameSources.add(sec.oldPath);
      }
    }
    const stagedJsCandidates = new Set();
    const deletedInStaged = new Set();
    for (const sec of parseUnifiedDiff(stagedDiff)) {
      const oldTarget = sec.oldPath || sec.filePath;
      if (
        !sec.isNewFile &&
        oldTarget &&
        (isTestFilePath(oldTarget, { gitPath: true }) || isPackageJsonPath(oldTarget, { gitPath: true }))
      ) {
        baseOldContentPaths.add(oldTarget);
      }
      if (sec.isDeletedFile) {
        deletedInStaged.add(oldTarget);
      } else if (sec.filePath) {
        diffJsCandidates.add(sec.filePath);
        stagedJsCandidates.add(sec.filePath);
        currentTargets.add(sec.filePath);
      }
      if (sec.oldPath && sec.oldPath !== sec.filePath) {
        diffJsCandidates.add(sec.oldPath);
        renameSources.add(sec.oldPath);
      }
    }
    for (const rel of filteredChanged) {
      diffJsCandidates.add(rel);
    }
    /** @param {string} rel */
    const isExpectedOnDisk = (rel) => !deletedInDiff.has(rel) && (!renameSources.has(rel) || currentTargets.has(rel));

    // Load JS/TS/JSX/TSX, Python, package.json, and workflow YAML source, prioritizing tests and
    // package.json first.
    const isContentEligible = (normRel) =>
      /\.[cm]?[jt]sx?$/i.test(normRel) ||
      WORKFLOW_YAML_RE.test(normRel) ||
      isPackageJsonPath(normRel, { gitPath: true }) ||
      /\.py$/i.test(normRel);
    const realRepoRoot = canonicalizePathPreserveCase(repoRoot);
    const allChangedJs = [...diffJsCandidates].filter(isContentEligible);
    const isPriorityContent = (p) => isTestFilePath(p, { gitPath: true }) || isPackageJsonPath(p, { gitPath: true });
    const eligibleChangedJs = [
      ...allChangedJs.filter(isPriorityContent),
      ...allChangedJs.filter((p) => !isPriorityContent(p)),
    ];
    const eligibleStagedJs = [...stagedJsCandidates].filter(isContentEligible);
    const eligibleUntrackedTests = filteredUntracked
      .map((rel) => ({ rel, normRel: rel }))
      .filter(({ normRel }) => isTestFilePath(normRel, { gitPath: true }));
    const eligibleUntrackedConfigs = filteredUntracked
      .map((rel) => ({ rel, normRel: rel }))
      .filter(({ normRel }) => isWatchedConfigFilePath(normRel, { gitPath: true }));
    const eligibleUntrackedSources = filteredUntracked
      .map((rel) => ({ rel, normRel: rel }))
      .filter(({ normRel }) => isWatchedSourceFilePath(normRel, { gitPath: true }));

    let hasUnreadableUntrackedTests = excludesIncomplete || eligibleUntrackedTests.length > MAX_TEST_FILES;
    let cheatingScanIncomplete =
      excludesIncomplete ||
      hiddenEdits ||
      eligibleChangedJs.length > MAX_TEST_FILES ||
      eligibleStagedJs.length > MAX_TEST_FILES ||
      hasUnreadableUntrackedTests ||
      eligibleUntrackedConfigs.length > MAX_TEST_FILES ||
      eligibleUntrackedSources.length > MAX_TEST_FILES;

    for (const skippedRel of eligibleChangedJs.slice(MAX_TEST_FILES)) {
      if (isExpectedOnDisk(skippedRel)) unavailableNewFilesSet.add(skippedRel);
      if (baseOldContentPaths.has(skippedRel)) unavailableOldFilesSet.add(skippedRel);
    }
    for (const skippedRel of eligibleStagedJs.slice(MAX_TEST_FILES)) {
      if (!deletedInStaged.has(skippedRel)) unavailableStagedFilesSet.add(skippedRel);
    }

    for (const normRel of eligibleChangedJs.slice(0, MAX_TEST_FILES)) {
      const expectPresent = isExpectedOnDisk(normRel);
      const read = readWorktreeFileStrictlyInside(repoRoot, realRepoRoot, normRel, MAX_TEST_FILE_BYTES);
      if (read.status === 'ok' && !read.truncated) {
        fileContents[normRel] = read.raw;
      } else if (expectPresent) {
        cheatingScanIncomplete = true;
        unavailableNewFilesSet.add(normRel);
      }
      if (
        baseOid &&
        (isTestFilePath(normRel, { gitPath: true }) || isPackageJsonPath(normRel, { gitPath: true })) &&
        baseOldContentPaths.has(normRel)
      ) {
        const oldRes = await execGitIsolated(repoRoot, ['show', `${baseOid}:${normRel}`]);
        if (oldRes.code === 0 && Buffer.byteLength(oldRes.stdout, 'utf8') <= MAX_TEST_FILE_BYTES) {
          oldFileContents[normRel] = oldRes.stdout;
        } else {
          cheatingScanIncomplete = true;
          unavailableOldFilesSet.add(normRel);
        }
      }
    }
    for (const normRel of eligibleStagedJs.slice(0, MAX_TEST_FILES)) {
      if (deletedInStaged.has(normRel)) continue;
      const stagedRes = await execGitIsolated(repoRoot, ['show', `:${normRel}`]);
      if (stagedRes.code === 0 && Buffer.byteLength(stagedRes.stdout, 'utf8') <= MAX_TEST_FILE_BYTES) {
        stagedFileContents[normRel] = stagedRes.stdout;
      } else {
        cheatingScanIncomplete = true;
        unavailableStagedFilesSet.add(normRel);
      }
    }
    for (const { rel, normRel } of eligibleUntrackedTests.slice(0, MAX_TEST_FILES)) {
      const read = readWorktreeFileStrictlyInside(repoRoot, realRepoRoot, rel, MAX_TEST_FILE_BYTES);
      if (read.status === 'ok' && !read.truncated) {
        untrackedTestContents[normRel] = read.raw;
      } else {
        cheatingScanIncomplete = true;
        hasUnreadableUntrackedTests = true;
      }
    }
    for (const { rel, normRel } of eligibleUntrackedConfigs.slice(0, MAX_TEST_FILES)) {
      const read = readWorktreeFileStrictlyInside(repoRoot, realRepoRoot, rel, MAX_TEST_FILE_BYTES);
      if (read.status === 'ok' && !read.truncated) {
        untrackedConfigContents[normRel] = read.raw;
      } else {
        cheatingScanIncomplete = true;
      }
    }
    for (const { rel, normRel } of eligibleUntrackedSources.slice(0, MAX_TEST_FILES)) {
      const read = readWorktreeFileStrictlyInside(repoRoot, realRepoRoot, rel, MAX_TEST_FILE_BYTES);
      if (read.status === 'ok' && !read.truncated) {
        untrackedSourceContents[normRel] = read.raw;
      } else {
        cheatingScanIncomplete = true;
      }
    }

    return {
      isGitRepo: true,
      diff,
      stagedDiff,
      diffStat,
      untrackedFiles: filteredUntracked,
      fileContents,
      stagedFileContents,
      oldFileContents,
      unavailableNewFiles: [...unavailableNewFilesSet],
      unavailableStagedFiles: [...unavailableStagedFilesSet],
      unavailableOldFiles: [...unavailableOldFilesSet],
      untrackedTestContents,
      untrackedConfigContents,
      untrackedSourceContents,
      hasUnreadableUntrackedTests,
      cheatingScanIncomplete,
      worktreeMtimeMs: maxMtime,
      activitySignature: activityParts.join('\n'),
      // Derive uncommitted status strictly from filtered working-tree paths (not committed --base diffs).
      hasUncommittedChanges: filteredChanged.length > 0 || filteredUntracked.length > 0,
      worktreeScanComplete,
    };
  } finally {
    if (isolatedGitDir) {
      try {
        fs.rmSync(isolatedGitDir, { recursive: true, force: true });
      } catch {
        // Best-effort cleanup of temporary isolated GIT_DIR snapshot.
      }
    }
  }
}

/**
 * Resolve a trusted absolute executable path for OS process inspection (`ps` / `powershell.exe`).
 *
 * @param {string} platform
 * @returns {string | null}
 */
function resolveTrustedProcessTool(platform) {
  if (platform === 'win32') {
    const sysRoot = process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows';
    const psExe = path.win32.join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
    const st = statSafe(psExe);
    return st && st.isFile() ? psExe : null;
  }
  for (const candidate of POSIX_TRUSTED_PS_PATHS) {
    const st = statSafe(candidate);
    if (st && st.isFile()) return candidate;
  }
  return null;
}

/**
 * Parse a `ps -o lstart=` date string generated under `TZ=UTC` (e.g. `Mon Dec 15 00:24:27 2026`)
 * explicitly as UTC into epoch ms.
 *
 * @param {string} psOut
 * @returns {number | null}
 */
export function parsePsStartMs(psOut) {
  // lstart is the first 5 whitespace-separated fields: Day Mon DD HH:MM:SS YYYY
  const match = /^[A-Za-z]{3}\s+[A-Za-z]{3}\s+\d{1,2}\s+\d\d:\d\d:\d\d\s+\d{4}/.exec(psOut.trim());
  if (!match) return null;
  const ms = Date.parse(`${match[0]} UTC`);
  return Number.isFinite(ms) && ms > 0 ? ms : null;
}

/**
 * Compute a Linux process start time in epoch ms from `/proc/<pid>/stat` startTicks,
 * `/proc/stat` `btime`, and kernel `CLK_TCK` (or a `TZ=UTC ps -o lstart=` fallback).
 *
 * @param {string | number} startTicks
 * @param {{ procStatText?: string | null, clkTck?: number | null, psOut?: string | null }} [opts]
 * @returns {number} Epoch ms (> 0) when verifiable, or 0 when unavailable.
 */
export function computeLinuxProcessStartMs(startTicks, { procStatText = null, clkTck = null, psOut = null } = {}) {
  const ticks = typeof startTicks === 'number' ? startTicks : Number(startTicks);
  if (
    Number.isFinite(ticks) &&
    ticks >= 0 &&
    typeof procStatText === 'string' &&
    typeof clkTck === 'number' &&
    Number.isFinite(clkTck) &&
    clkTck > 0
  ) {
    const btimeMatch = /^btime\s+(\d+)\b/m.exec(procStatText);
    if (btimeMatch) {
      const btimeSec = Number(btimeMatch[1]);
      if (Number.isFinite(btimeSec) && btimeSec > 0) {
        const epochMs = Math.round((btimeSec + ticks / clkTck) * 1000);
        if (Number.isSafeInteger(epochMs) && epochMs > 0) return epochMs;
      }
    }
  }
  if (typeof psOut === 'string' && psOut.trim()) {
    const parsed = parsePsStartMs(psOut);
    if (parsed !== null) return parsed;
  }
  return 0;
}

/**
 * Resolve a trusted absolute `getconf` binary for Linux `CLK_TCK` queries.
 *
 * @returns {string | null}
 */
function resolveTrustedGetconfTool() {
  for (const candidate of POSIX_TRUSTED_GETCONF_PATHS) {
    const st = statSafe(candidate);
    if (st && st.isFile()) return candidate;
  }
  return null;
}

/**
 * Read a stable process identity token (start time + command) using only trusted absolute system
 * helpers and a scrubbed environment. Returns `null` when identity cannot be established.
 *
 * @param {number} pid
 * @param {{ platform?: string }} [opts]
 * @returns {string | null}
 */
export function readProcessIdentity(pid, { platform = process.platform } = {}) {
  if (!Number.isSafeInteger(pid) || pid <= 1) return null;
  const env = buildExternalEnv(process.cwd());
  for (const name of Object.keys(env)) {
    const upper = name.toUpperCase();
    if (upper === TYPESAFE_API_KEY_ENV || upper === 'GH_TOKEN' || upper === 'GITHUB_TOKEN') {
      delete env[name];
    }
  }
  if (platform === 'linux') {
    try {
      const statText = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const closeParen = statText.lastIndexOf(')');
      if (closeParen < 0) return null;
      const comm = statText.slice(statText.indexOf('(') + 1, closeParen).trim();
      const fields = statText.slice(closeParen + 2).trim().split(/\s+/);
      // Field 22 in /proc/<pid>/stat is starttime in kernel clock ticks.
      const startTicks = fields[19];
      if (!startTicks || !/^\d+$/.test(startTicks)) return null;
      let procStatText = /** @type {string | null} */ (null);
      let clkTck = /** @type {number | null} */ (null);
      try {
        procStatText = fs.readFileSync('/proc/stat', 'utf8');
        const getconfBin = resolveTrustedGetconfTool();
        if (getconfBin) {
          const rawTck = execFileSync(getconfBin, ['CLK_TCK'], {
            shell: false,
            windowsHide: true,
            env: { ...env, LC_ALL: 'C' },
            encoding: 'utf8',
            timeout: 2000,
          }).trim();
          if (/^\d+$/.test(rawTck)) clkTck = Number(rawTck);
        }
      } catch {
        // Fall back to trusted `ps -o lstart=` below if /proc/stat or getconf is unavailable.
      }
      let epochMs = computeLinuxProcessStartMs(startTicks, { procStatText, clkTck });
      if (epochMs === 0) {
        const psBin = resolveTrustedProcessTool('linux');
        if (psBin) {
          try {
            const psOut = execFileSync(psBin, ['-o', 'lstart=', '-p', String(pid)], {
              shell: false,
              windowsHide: true,
              env: { ...env, LC_ALL: 'C', TZ: 'UTC' },
              encoding: 'utf8',
              timeout: 2000,
            }).trim();
            epochMs = computeLinuxProcessStartMs(startTicks, { psOut });
          } catch {
            // Leave epochMs as 0 so fail-closed start-time verification applies.
          }
        }
      }
      return `linux:${pid}:${startTicks}:${epochMs}:${comm}`;
    } catch {
      return null;
    }
  }
  const toolBin = resolveTrustedProcessTool(platform);
  if (!toolBin) return null;
  if (platform === 'win32') {
    try {
      const out = execFileSync(
        toolBin,
        [
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; "$($p.StartTime.ToFileTimeUtc()):$($p.ProcessName)"`,
        ],
        { shell: false, windowsHide: true, env, encoding: 'utf8', timeout: 2000 },
      ).trim();
      return out ? `win32:${pid}:${out}` : null;
    } catch {
      return null;
    }
  }
  try {
    const out = execFileSync(toolBin, ['-o', 'lstart=,comm=', '-p', String(pid)], {
      shell: false,
      windowsHide: true,
      env: { ...env, LC_ALL: 'C', TZ: 'UTC' },
      encoding: 'utf8',
      timeout: 2000,
    }).trim();
    return out ? `${platform}:${pid}:${out.replace(/\s+/g, ' ')}` : null;
  } catch {
    return null;
  }
}

/**
 * Extract epoch ms start time from a `readProcessIdentity` token when available.
 *
 * @param {string | null} identity
 * @returns {number | null}
 */
export function extractStartedAtMsFromIdentity(identity) {
  if (!identity) return null;
  if (identity.startsWith('linux:')) {
    const parts = identity.split(':');
    const epochMs = Number(parts[3]);
    return Number.isFinite(epochMs) && epochMs > 0 ? epochMs : null;
  }
  if (identity.startsWith('win32:')) {
    const parts = identity.split(':');
    const fileTime = Number(parts[2]);
    if (Number.isFinite(fileTime) && fileTime > 116_444_736_000_000_000) {
      return Math.round((fileTime - 116_444_736_000_000_000) / 10_000);
    }
    return null;
  }
  if (identity.startsWith('darwin:') || identity.startsWith('freebsd:') || identity.startsWith('openbsd:')) {
    const prefixEnd = identity.indexOf(':', identity.indexOf(':') + 1);
    if (prefixEnd > 0) {
      const rest = identity.slice(prefixEnd + 1);
      const parsed = parsePsStartMs(rest);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

/**
 * Validate and bind a supervisor-owned path (`--log` or `--out`) outside the worker-controlled
 * worktree/repository boundary, rejecting symlinked parent directories and capturing parent dir
 * identity `(dev, ino)` before any async Git or Jev work.
 *
 * @param {string} rawPath
 * @param {string[]} workerBoundaries
 * @param {string} flagLabel
 * @returns {{ targetPath: string, parentDir: string, parentDev: bigint | null, parentIno: bigint | null }}
 */
function bindSupervisorPath(rawPath, workerBoundaries, flagLabel) {
  const abs = path.resolve(rawPath);
  const rawParent = path.dirname(abs);
  const base = path.basename(abs);
  const rawParentLstat = lstatSafe(rawParent);
  if (rawParentLstat && rawParentLstat.isSymbolicLink()) {
    throw new Error(`${flagLabel} parent directory must not be a symlink`);
  }
  // Preserve exact filesystem spelling for I/O (important on case-sensitive Windows NTFS dirs)
  // while using canonical comparison forms only for boundary containment checks.
  const ioParent = canonicalizePathPreserveCase(rawParent);
  const ioTarget = path.join(ioParent, base);
  const cmpTarget = canonicalizePathExact(ioTarget);
  for (const b of workerBoundaries) {
    const canonB = canonicalizePathExact(b);
    if (isPathInsideDir(abs, b) || isPathInsideDir(cmpTarget, canonB)) {
      throw new Error(`${flagLabel} must be outside the worker-controlled worktree`);
    }
  }
  let parentDev = /** @type {bigint | null} */ (null);
  let parentIno = /** @type {bigint | null} */ (null);
  try {
    const st = fs.statSync(ioParent, { bigint: true });
    if (st.isDirectory()) {
      parentDev = st.dev;
      parentIno = st.ino;
    }
  } catch {
    // Missing or unreadable parent: rejected below.
  }
  // Bind an existing parent now: a parent created later could come from a symlinked ancestor.
  if (parentDev === null || parentIno === null) {
    throw new Error(`${flagLabel} parent directory must already exist`);
  }
  return { targetPath: ioTarget, parentDir: ioParent, parentDev, parentIno };
}

/**
 * Re-verify that a bound supervisor directory has not been replaced or turned into a symlink
 * between initial binding and filesystem I/O.
 *
 * @param {{ targetPath: string, parentDir: string, parentDev: bigint | null, parentIno: bigint | null }} bound
 * @param {string} label
 */
function assertBoundParentUnchanged(bound, label) {
  const curParentLstat = lstatSafe(bound.parentDir);
  if (curParentLstat && curParentLstat.isSymbolicLink()) {
    throw new Error(`${label} parent directory became a symlink during inspection`);
  }
  if (bound.parentDev !== null && bound.parentIno !== null) {
    const curParentStat = fs.statSync(bound.parentDir, { bigint: true });
    if (curParentStat.dev !== bound.parentDev || curParentStat.ino !== bound.parentIno) {
      throw new Error(`${label} parent directory changed during inspection`);
    }
  }
}

/**
 * Execute the CLI entrypoint with injectable dependencies for deterministic tests.
 *
 * @param {string[]} [argv]
 * @param {{
 *   env?: Record<string, string | undefined>,
 *   nowMs?: number,
 *   stdout?: (text: string) => void,
 *   stderr?: (text: string) => void,
 *   fetchImpl?: typeof fetch,
 *   gitRunner?: typeof runGitSafe,
 *   isPidAliveFn?: (pid: number) => boolean,
 *   readIdentity?: (pid: number) => string | null,
 *   killProcess?: (pid: number, signal: string) => { killed: boolean, reason: string },
 * }} [deps]
 * @returns {Promise<number>}
 */
export async function runCli(argv = process.argv.slice(2), deps = {}) {
  const env = deps.env ?? process.env;
  const stdout = deps.stdout ?? ((s) => process.stdout.write(s));
  const stderr = deps.stderr ?? ((s) => process.stderr.write(s));

  let opts;
  try {
    opts = parseCliArgs(argv);
  } catch (err) {
    stderr(`worker-watchdog: ${/** @type {Error} */ (err).message}\n\n${formatHelp()}\n`);
    return 2;
  }

  if (opts.help) {
    stdout(`${formatHelp()}\n`);
    return 0;
  }

  // Reject standalone --kill during argument validation when no supervisor-owned process handle
  // (`deps.killProcess`) is supplied, rather than advertising or attempting unsafe raw-PID signaling.
  if (opts.allowKill && typeof deps.killProcess !== 'function') {
    stderr(
      'worker-watchdog: --kill requires a supervisor-owned process handle (deps.killProcess); standalone CLI operates in advisory/alert mode only and refuses unowned raw-PID signaling\n',
    );
    return 2;
  }

  // A start time beyond the clock-skew allowance is a unit or clock error (e.g. epoch microseconds).
  const cliNowMs = typeof deps.nowMs === 'number' ? deps.nowMs : Date.now();
  if (opts.startedAtMs !== null && opts.startedAtMs > cliNowMs + FUTURE_CLOCK_SKEW_TOLERANCE_MS) {
    stderr('worker-watchdog: --started-at is in the future; expected ISO-8601 or epoch milliseconds\n');
    return 2;
  }

  // Reject colliding --out and --log targets before reading or overwriting the worker transcript.
  if (opts.outPath && opts.logPath && sameFilesystemTarget(opts.outPath, opts.logPath)) {
    stderr('worker-watchdog: --out and --log must not resolve to the same file\n');
    return 2;
  }

  // Require `--log` and `--out` to live in supervisor-owned directories OUTSIDE the worker-controlled
  // worktree/repo boundary, and bind `--out`'s canonical parent directory `(dev, ino)` BEFORE async
  // Git/Jev work so a concurrent worker cannot redirect parent directories mid-scan.
  const resolvedWorktree = path.resolve(opts.worktree);
  const workerBoundaries = [resolvedWorktree, findEnclosingRepoBoundary(resolvedWorktree)];
  let boundLog = /** @type {ReturnType<typeof bindSupervisorPath> | null} */ (null);
  let boundOut = /** @type {ReturnType<typeof bindSupervisorPath> | null} */ (null);
  try {
    if (opts.logPath) boundLog = bindSupervisorPath(opts.logPath, workerBoundaries, '--log');
    if (opts.outPath) boundOut = bindSupervisorPath(opts.outPath, workerBoundaries, '--out');
  } catch (err) {
    stderr(`worker-watchdog: ${/** @type {Error} */ (err).message}\n`);
    return 2;
  }
  if (boundLog && boundOut && sameFilesystemTarget(boundLog.targetPath, boundOut.targetPath)) {
    stderr('worker-watchdog: --out and --log must not resolve to the same file\n');
    return 2;
  }

  // Bind live worker identity BEFORE inspecting worktree files or logs so PID reuse during
  // inspection cannot target a replacement process, AND bound advisory idle time by process age.
  const aliveFn = deps.isPidAliveFn ?? isPidAlive;
  const identityFn = deps.readIdentity ?? readProcessIdentity;
  const pidAlive = opts.pid !== null ? Boolean(aliveFn(opts.pid)) : null;
  const observedIdentity = opts.pid !== null && pidAlive ? identityFn(opts.pid) : null;
  const processStartedAtMs = extractStartedAtMsFromIdentity(observedIdentity);
  // If --started-at is supplied, require an OS-verified process start time that does not postdate it
  // (preventing a recycled PID on Linux or other platforms from inheriting an old --started-at).
  const pidStartTimeUnverified = opts.startedAtMs !== null && processStartedAtMs === null;
  const pidStartedAfterSuppliedStart =
    opts.startedAtMs !== null && processStartedAtMs !== null && processStartedAtMs > opts.startedAtMs + 2_000;
  const workerStartedAtMs =
    opts.startedAtMs !== null && processStartedAtMs !== null
      ? Math.max(opts.startedAtMs, processStartedAtMs)
      : (processStartedAtMs ?? opts.startedAtMs);

  // Exclude both the watchdog report path (--out) and the worker transcript (--log) from worktree
  // mtime checks so report writes or log-only appends do not mask a stale worktree.
  const excludePaths = [opts.outPath, opts.logPath].filter((p) => typeof p === 'string' && p.length > 0);
  let wtInfo;
  try {
    wtInfo = await inspectWorktree(opts.worktree, {
      baseRef: opts.baseRef,
      excludePaths,
      gitRunner: deps.gitRunner ?? runGitSafe,
      nowMs: deps.nowMs,
    });
  } catch (err) {
    stderr(`worker-watchdog: ${/** @type {Error} */ (err).message}\n`);
    return 2;
  }

  let logInfo = { ok: false, text: '', mtimeMs: /** @type {number | null} */ (null), size: /** @type {number | null} */ (null), truncated: false, reason: /** @type {string | null} */ (null) };
  if (boundLog) {
    try {
      assertBoundParentUnchanged(boundLog, '--log');
    } catch (err) {
      stderr(`worker-watchdog: ${/** @type {Error} */ (err).message}\n`);
      return 2;
    }
    logInfo = readLogTailSafe(boundLog.targetPath, Math.max(MAX_RAW_LOG_READ_BYTES, MAX_LOG_TAIL_CHARS * 2));
    if (!logInfo.ok) {
      stderr(`worker-watchdog: cannot read --log path (${logInfo.reason || 'read_error'})\n`);
      return 2;
    }
  }

  const extraSecrets = [env.GH_TOKEN, env.GITHUB_TOKEN, env.OPENAI_API_KEY, env.ANTHROPIC_API_KEY].filter(
    (v) => typeof v === 'string' && v.length >= 4,
  );

  const verifyNoProgressSinceSnapshot = async () => {
    try {
      const freshWt = await inspectWorktree(opts.worktree, {
        baseRef: opts.baseRef,
        excludePaths,
        gitRunner: deps.gitRunner ?? runGitSafe,
        nowMs: deps.nowMs,
        activityOnly: true,
      });
      // Only stall/spin verdicts are killable: any fresh activity or lost visibility cancels the kill.
      if (
        !freshWt.worktreeScanComplete ||
        freshWt.worktreeMtimeMs !== wtInfo.worktreeMtimeMs ||
        freshWt.activitySignature !== wtInfo.activitySignature ||
        freshWt.diff !== wtInfo.diff ||
        freshWt.stagedDiff !== wtInfo.stagedDiff ||
        JSON.stringify(freshWt.untrackedFiles) !== JSON.stringify(wtInfo.untrackedFiles)
      ) {
        return false;
      }
    } catch {
      return false;
    }
    // Recheck transcript AFTER the final Git inspection so fresh log writes during Git are never missed.
    if (boundLog && logInfo.ok) {
      try {
        assertBoundParentUnchanged(boundLog, '--log');
      } catch {
        return false;
      }
      const freshLog = readLogTailSafe(boundLog.targetPath, 4096);
      if (!freshLog.ok) return false;
      if (
        freshLog.mtimeMs !== logInfo.mtimeMs ||
        freshLog.size !== logInfo.size ||
        freshLog.identity !== logInfo.identity
      ) {
        return false;
      }
    }
    return true;
  };

  let report;
  try {
    report = await evaluateWorkerWatchdog(
      {
        workerKind: opts.workerKind,
        worktreeLabel: path.basename(path.resolve(opts.worktree)),
        pid: opts.pid,
        pidAlive,
        diff: wtInfo.diff,
        stagedDiff: wtInfo.stagedDiff,
        diffStat: wtInfo.diffStat,
        untrackedFiles: wtInfo.untrackedFiles,
        gitUntracked: wtInfo.isGitRepo,
        fileContents: wtInfo.fileContents,
        stagedFileContents: wtInfo.stagedFileContents,
        oldFileContents: wtInfo.oldFileContents,
        unavailableNewFiles: wtInfo.unavailableNewFiles,
        unavailableStagedFiles: wtInfo.unavailableStagedFiles,
        unavailableOldFiles: wtInfo.unavailableOldFiles,
        untrackedTestContents: wtInfo.untrackedTestContents,
        untrackedConfigContents: wtInfo.untrackedConfigContents,
        untrackedSourceContents: wtInfo.untrackedSourceContents,
        hasUnreadableUntrackedTests: wtInfo.hasUnreadableUntrackedTests,
        cheatingScanIncomplete: wtInfo.cheatingScanIncomplete,
        rawLog: logInfo.ok ? logInfo.text : '',
        logAlreadyTruncated: logInfo.truncated,
        nowMs: deps.nowMs,
        workerStartedAtMs,
        logMtimeMs: logInfo.ok ? logInfo.mtimeMs : null,
        worktreeMtimeMs: wtInfo.worktreeMtimeMs,
        worktreeHasEdits: wtInfo.hasUncommittedChanges,
        worktreeScanComplete: wtInfo.worktreeScanComplete,
        stallThresholdMs: opts.stallThresholdMs,
        warnThresholdMs: opts.warnThresholdMs,
        enableJev: opts.enableJev,
        forceJev: opts.forceJev,
        apiKey: env[TYPESAFE_API_KEY_ENV],
        model: opts.model,
        endpoint: opts.endpoint,
        timeoutMs: opts.timeoutMs,
        spinThreshold: opts.spinThreshold,
        debugThreshold: opts.debugThreshold,
        allowKill: opts.allowKill,
        killSignal: opts.killSignal,
        extraSecrets,
      },
      {
        fetchImpl: deps.fetchImpl ?? globalThis.fetch,
        verifyNoProgressSinceSnapshot,
        killProcess: (pid, sig) => {
          if (pidStartedAfterSuppliedStart) {
            return { killed: false, reason: 'pid_started_after_worker_start_time' };
          }
          if (pidStartTimeUnverified) {
            return { killed: false, reason: 'pid_start_time_unverified' };
          }
          if (observedIdentity !== null && identityFn(pid) !== observedIdentity) {
            return { killed: false, reason: 'pid_identity_changed' };
          }
          if (typeof deps.killProcess === 'function') {
            return deps.killProcess(pid, sig);
          }
          return { killed: false, reason: 'race_free_process_handle_unavailable' };
        },
      },
    );
  } catch (err) {
    stderr(`worker-watchdog: ${/** @type {Error} */ (err).message}\n`);
    return 2;
  }

  const jsonOutput = `${JSON.stringify(report, null, 2)}\n`;
  if (boundOut) {
    try {
      assertBoundParentUnchanged(boundOut, '--out');
      const curOutLstat = lstatSafe(boundOut.targetPath);
      if (curOutLstat && curOutLstat.isSymbolicLink()) {
        throw new Error('output target became a symlink during inspection');
      }
      writeFileAtomic(boundOut.targetPath, jsonOutput, { mode: 0o600 });
    } catch (err) {
      stderr(`worker-watchdog: could not write ${opts.outPath}: ${/** @type {Error} */ (err).message}\n`);
      return 2;
    }
  }

  if (opts.format === 'json') {
    stdout(jsonOutput);
  } else if (opts.format === 'text') {
    stdout(formatHumanReport(report));
  } else {
    stdout(`${formatHumanReport(report)}\n${jsonOutput}`);
  }

  return opts.failOnAlert && report.alert ? 1 : 0;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = await runCli();
}
