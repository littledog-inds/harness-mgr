// Local, secret-redacted error journal (#675).
// Stores one JSON record per error fingerprint in `<configDir>/errors.jsonl` (0600). Every text field
// is redacted (tokens, env values, credential paths, home paths, user name, host name) BEFORE it reaches
// disk. Repeats of the same error bump `count`/`lastSeen` instead of adding records. Each record also
// tracks the GitHub issue it was filed as, so `hm errors upload` never files the same error twice.
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getConfigPath, loadConfigReadOnly } from './config.js';
import { readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { acquireWriterLock, retryWinTransient } from './file-lock.js';
import { IS_WIN } from './platform.js';
import { isPathOrSubtreeWindowsMountInWsl } from './checked-removal.js';
import { redactActivityText } from './activity-log.js';
import { getAppVersion } from './app-version.js';

export const ERROR_JOURNAL_FILENAME = 'errors.jsonl';
export const ERROR_JOURNAL_MAX_ENTRIES = 200;
const MAX_READ_BYTES = 1024 * 1024;
const MAX_MESSAGE_CHARS = 500;
const MAX_FRAME_CHARS = 200;
const MAX_FRAMES = 5;
const FINGERPRINT_FRAMES = 3;
const MAX_LABELS = 10;
const MAX_LABEL_CHARS = 50;

export const ERROR_KINDS = Object.freeze([
  'exception',
  'rejection',
  'cli-failure',
  'tui-toast',
  'worker-crash',
  'installer',
  'remote-rpc',
]);
export const ERROR_STATES = Object.freeze(['new', 'uploaded', 'dismissed']);
const ERROR_SOURCES = Object.freeze(['cli', 'tui', 'worker', 'remote']);
const ISSUE_STATES = Object.freeze(['open', 'closed']);
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const FINGERPRINT_RE = /^[0-9a-f]{16}$/;
const CODE_RE = /^[A-Za-z][A-Za-z0-9_.-]{0,63}$/;
const SUBCOMMAND_RE = /^[a-z][a-z0-9-]{0,31}$/;
const VERSION_RE = /^v?\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.-]{1,40})?$/;
const ISSUE_URL_RE = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/issues\/\d{1,9}$/;

// Error objects already written by an inner capture point, so an outer one does not count them twice.
const recordedErrors = new WeakSet();
/** @type {Set<(entry: import('./types.js').ErrorJournalEntry) => void>} */
const newErrorListeners = new Set();

/**
 * Call `listener` whenever this process records an error fingerprint for the first time (the TUI footer badge).
 *
 * @param {(entry: import('./types.js').ErrorJournalEntry) => void} listener
 * @returns {() => void} unsubscribe
 */
export function onNewErrorRecorded(listener) {
  if (typeof listener !== 'function') return () => {};
  newErrorListeners.add(listener);
  return () => newErrorListeners.delete(listener);
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Names that identify this machine or account and must never reach the journal or an issue.
 *
 * @param {{ username?: string | null, hostname?: string | null }} [opts]
 * @returns {Array<{ value: string, token: string }>}
 */
let defaultNeedles = null;
// Generic names that would mangle ordinary message words without identifying anyone.
const GENERIC_NAME_RE = /^(?:localhost|root|user|users|admin|home|host|local|node|test|dev|build|runner|server|desktop|laptop|ubuntu|debian|docker|default)$/i;

function identityNeedles(opts = {}) {
  // The machine's own names never change while hm runs; look them up once.
  const usesDefaults = opts.hostname === undefined && opts.username === undefined;
  if (usesDefaults && defaultNeedles) return defaultNeedles;
  const needles = [];
  // `pathOnly`: a generic account name (`dev`, `node`) is replaced only inside a path (`/name/`, `\name\`) or a
  // `name@host` login, so it cannot mangle prose like `--save-dev`. A distinctive name is replaced everywhere.
  const push = (raw, token, pathOnly = false) => {
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (value.length < 3 || (!pathOnly && GENERIC_NAME_RE.test(value))) return;
    if (!needles.some((n) => n.value.toLowerCase() === value.toLowerCase())) needles.push({ value, token, pathOnly });
  };
  let host = opts.hostname;
  if (host === undefined) {
    try {
      host = os.hostname();
    } catch {
      host = null;
    }
  }
  if (typeof host === 'string' && host) {
    push(host, '[HOST]');
    push(host.split('.')[0], '[HOST]');
  }
  let user = opts.username;
  if (user === undefined) {
    try {
      user = os.userInfo().username;
    } catch {
      user = process.env.USER || process.env.USERNAME || null;
    }
  }
  push(user, '[USER]', typeof user === 'string' && GENERIC_NAME_RE.test(user.trim()));
  // Longest first, so a host name that contains the user name is replaced whole.
  needles.sort((a, b) => b.value.length - a.value.length);
  if (usesDefaults) defaultNeedles = needles;
  return needles;
}

/**
 * Redact one line of error text for the journal: secrets, env assignments, credential paths, home paths,
 * the account user name, and the machine host name. The result is one bounded line.
 *
 * @param {unknown} text
 * @param {{ maxLen?: number, homeDir?: string | null, username?: string | null, hostname?: string | null }} [opts]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts tokens, env values, credential-file paths, home paths, the OS user name, and the host name from error text before it is written to errors.jsonl or sent in a GitHub issue.
 */
export function redactErrorText(text, opts = {}) {
  if (text === null || text === undefined) return '';
  let raw = typeof text === 'string' ? text : String(text);
  if (!raw.trim()) return '';
  const homeDir = typeof opts.homeDir === 'string' ? opts.homeDir : safeHomeDir();
  if (homeDir && homeDir.length > 1) {
    const variants = new Set([homeDir, homeDir.replace(/\\/g, '/'), homeDir.replace(/\//g, '\\')]);
    for (const v of variants) {
      raw = raw.replace(new RegExp(`${escapeRegExp(v)}(?=$|[\\\\/\\s"'\`:),;])`, IS_WIN ? 'gi' : 'g'), '~');
    }
  }
  for (const { value, token, pathOnly } of identityNeedles(opts)) {
    const v = escapeRegExp(value);
    const re = pathOnly
      ? new RegExp(`(?<=[\\\\/])${v}(?=$|[\\\\/\\s"'\`:),;])|(?<![A-Za-z0-9._-])${v}(?=@)`, 'gi')
      : new RegExp(`(?<![A-Za-z0-9])${v}(?![A-Za-z0-9])`, 'gi');
    raw = raw.replace(re, token);
  }
  return redactActivityText(raw, opts.maxLen || MAX_MESSAGE_CHARS);
}

function safeAppVersion() {
  try {
    return getAppVersion();
  } catch {
    return null;
  }
}

function safeHomeDir() {
  try {
    return os.homedir();
  } catch {
    return '';
  }
}

/**
 * Reduce one stack frame to its function name and repo-relative file, without line numbers, so the
 * same bug fingerprints the same across machines, install paths, and patch releases.
 *
 * @param {string} frame
 * @returns {string}
 */
function normalizeFrameForFingerprint(frame) {
  return reducePathTokens(String(frame))
    .replace(/:\d+(?::\d+)?/g, '')
    .trim();
}

// The hm package root (`<root>/src/error-journal.js`), with forward slashes.
const PACKAGE_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url))).replace(/\\/g, '/');

/**
 * Make stack-frame paths safe to share: a path inside the hm package becomes repo-relative (`src/cli/x.js:1:2`);
 * any other absolute path keeps only its file name (`<path>/x.js:1:2`), so no checkout, install, project, or home
 * directory name survives. Token scan plus `startsWith`/`lastIndexOf` keeps this linear on any input.
 *
 * @param {string} text
 * @param {string} [root] package root override (tests)
 * @returns {string}
 */
export function reducePathTokens(text, root = PACKAGE_ROOT) {
  const rootNorm = String(root || '').replace(/\\/g, '/').replace(/\/+$/, '');
  const rootLower = rootNorm.toLowerCase();
  return String(text).replace(/[^\s()]+/g, (tok) => {
    const t = tok.replace(/\\/g, '/').replace(/^file:\/\/\/?/i, (m) => (m.length === 8 && !/^[A-Za-z]:/.test(tok.slice(8)) ? '/' : ''));
    if (rootNorm && t.toLowerCase().startsWith(`${rootLower}/`)) return t.slice(rootNorm.length + 1);
    if (!/^(?:\/|~\/|[A-Za-z]:\/)/.test(t)) return tok;
    return `<path>/${t.slice(t.lastIndexOf('/') + 1)}`;
  });
}

/**
 * Take the top `at ...` frames of a stack trace, redacted and with absolute paths reduced.
 *
 * @param {unknown} stack
 * @param {Parameters<typeof redactErrorText>[1]} [opts]
 * @returns {string[]}
 */
export function extractStackFrames(stack, opts = {}) {
  if (typeof stack !== 'string' || !stack) return [];
  const frames = [];
  for (const line of stack.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed.startsWith('at ')) continue;
    // Node internals say nothing about hm's own bug and vary by Node version.
    if (/\(node:|^at node:|\binternal\//.test(trimmed)) continue;
    const clean = redactErrorText(reducePathTokens(trimmed), { ...opts, maxLen: MAX_FRAME_CHARS });
    if (clean) frames.push(clean);
    if (frames.length >= MAX_FRAMES) break;
  }
  return frames;
}

/**
 * Normalize a message for fingerprinting: volatile numbers, hex ids, and quoted values collapse, so two
 * occurrences of one bug that differ only in a PID or a temp name share one fingerprint.
 *
 * @param {string} message
 * @returns {string}
 */
function normalizeMessageForFingerprint(message) {
  return String(message)
    .toLowerCase()
    .replace(/\b[0-9a-f]{8,}\b/g, '<hex>')
    .replace(/\d+/g, '#')
    .replace(/\s+/g, ' ')
    .trim();
}

/**
 * Stable dedupe fingerprint: `code + normalized message + top stack frames + subcommand`.
 *
 * @param {{ code?: string, message?: string, stack?: string[], subcommand?: string | null }} parts
 * @returns {string} 16 lowercase hex characters
 */
export function computeErrorFingerprint(parts) {
  const frames = (Array.isArray(parts?.stack) ? parts.stack : [])
    .slice(0, FINGERPRINT_FRAMES)
    .map(normalizeFrameForFingerprint);
  const material = [
    String(parts?.code || 'ERROR'),
    normalizeMessageForFingerprint(parts?.message || ''),
    frames.join('\n'),
    String(parts?.subcommand || ''),
  ].join('\n--\n');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 16);
}

function pickCode(src) {
  const candidates = [src?.code, src?.name];
  for (const c of candidates) {
    if (typeof c === 'string' && CODE_RE.test(c) && c !== 'Error') return c;
  }
  return 'ERROR';
}

function pickEnum(value, allowed, fallback) {
  const v = typeof value === 'string' ? value.trim().toLowerCase() : '';
  return allowed.includes(v) ? v : fallback;
}

function pickTimestamp(value, fallback) {
  const v = typeof value === 'string' ? value.trim() : '';
  return ISO_TIMESTAMP_RE.test(v) && Number.isFinite(Date.parse(v)) ? v : fallback;
}

function pickIssueNumber(value) {
  const n = Number(value);
  return Number.isInteger(n) && n > 0 && n < 1e9 ? n : null;
}

/**
 * Normalize a persisted or caller-built record into the strict journal schema (unknown keys dropped,
 * every text field re-redacted), so a tampered file cannot inject control sequences or raw values.
 *
 * @param {unknown} raw
 * @param {{ now?: number }} [opts]
 * @returns {import('./types.js').ErrorJournalEntry | null}
 * @feature secret-redaction
 * @boundary Allow-lists the error-journal schema and re-redacts every text field on read and write so no unvetted key or raw value is stored in or rendered from errors.jsonl.
 */
export function sanitizeErrorEntry(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = /** @type {Record<string, any>} */ (raw);
  const message = redactErrorText(src.message, { maxLen: MAX_MESSAGE_CHARS });
  if (!message) return null;
  const nowIso = new Date(Number.isFinite(opts.now) ? Number(opts.now) : Date.now()).toISOString();
  const code = pickCode(src);
  const stack = (Array.isArray(src.stack) ? src.stack : [])
    .slice(0, MAX_FRAMES)
    .map((f) => redactErrorText(f, { maxLen: MAX_FRAME_CHARS }))
    .filter(Boolean);
  const subcommandRaw = typeof src.subcommand === 'string' ? src.subcommand.trim().toLowerCase() : '';
  const subcommand = SUBCOMMAND_RE.test(subcommandRaw) ? subcommandRaw : null;
  const computed = computeErrorFingerprint({ code, message, stack, subcommand });
  const fingerprint = typeof src.fingerprint === 'string' && FINGERPRINT_RE.test(src.fingerprint) ? src.fingerprint : computed;
  const firstSeen = pickTimestamp(src.firstSeen, nowIso);
  const lastSeen = pickTimestamp(src.lastSeen, firstSeen);
  const count = Math.max(1, Math.min(1e9, Math.floor(Number(src.count) || 1)));
  const issueNumber = pickIssueNumber(src.issueNumber);
  const issueUrl = typeof src.issueUrl === 'string' && ISSUE_URL_RE.test(src.issueUrl) ? src.issueUrl : null;
  let state = pickEnum(src.state, ERROR_STATES, 'new');
  // A linked issue always means uploaded unless the user dismissed it, so a hand edit cannot re-arm an upload.
  if (state === 'new' && (issueNumber || issueUrl)) state = 'uploaded';
  const appVersion = typeof src.appVersion === 'string' && VERSION_RE.test(src.appVersion.trim()) ? src.appVersion.trim() : null;
  const labels = (Array.isArray(src.issueLabels) ? src.issueLabels : [])
    .map((l) => redactErrorText(l, { maxLen: MAX_LABEL_CHARS }))
    .filter(Boolean)
    .slice(0, MAX_LABELS);
  const milestone = redactErrorText(src.issueMilestone, { maxLen: 60 }) || null;
  const issueStateReason = redactErrorText(src.issueStateReason, { maxLen: 30 }).toLowerCase() || null;
  return /** @type {import('./types.js').ErrorJournalEntry} */ ({
    id: fingerprint.slice(0, 8),
    fingerprint,
    kind: pickEnum(src.kind, ERROR_KINDS, 'exception'),
    source: pickEnum(src.source, ERROR_SOURCES, 'cli'),
    code,
    message,
    subcommand,
    stack,
    count,
    firstSeen,
    lastSeen,
    appVersion,
    platform: typeof src.platform === 'string' && /^[a-z0-9]{2,16}$/.test(src.platform) ? src.platform : process.platform,
    state,
    issueNumber,
    issueUrl,
    issueState: issueNumber || issueUrl ? pickEnum(src.issueState, ISSUE_STATES, 'open') : null,
    issueStateReason,
    issueLabels: labels,
    issueMilestone: milestone,
    lastCheckedAt: pickTimestamp(src.lastCheckedAt, '') || null,
  });
}

/**
 * Build one journal record from an Error (or an error-like object) and capture metadata.
 *
 * @param {unknown} err
 * @param {{ kind?: string, source?: string, subcommand?: string | null, message?: string, appVersion?: string | null, now?: number }} [meta]
 * @returns {import('./types.js').ErrorJournalEntry | null}
 */
export function buildErrorEntry(err, meta = {}) {
  const e = /** @type {any} */ (err && typeof err === 'object' ? err : { message: err });
  const message = meta.message || e.message || (typeof err === 'string' ? err : '');
  const stack = extractStackFrames(e.stack);
  const nowIso = new Date(Number.isFinite(meta.now) ? Number(meta.now) : Date.now()).toISOString();
  return sanitizeErrorEntry(
    {
      kind: meta.kind,
      source: meta.source,
      code: e.code,
      name: e.name,
      message,
      subcommand: meta.subcommand,
      stack,
      count: 1,
      firstSeen: nowIso,
      lastSeen: nowIso,
      appVersion: meta.appVersion ?? safeAppVersion(),
      platform: process.platform,
    },
    { now: meta.now }
  );
}

function getErrorJournalPath(opts = {}) {
  return path.join(path.dirname(getConfigPath(opts)), ERROR_JOURNAL_FILENAME);
}

/**
 * @param {{ enabled?: boolean, config?: Record<string, unknown> | null, configDir?: string }} [opts]
 * @returns {boolean}
 */
export function isErrorJournalEnabled(opts = {}) {
  if (typeof opts.enabled === 'boolean') return opts.enabled;
  if (opts.config && typeof opts.config === 'object') return opts.config.errorJournalEnabled !== false;
  try {
    const cfg = /** @type {Record<string, unknown>} */ (
      /** @type {unknown} */ (loadConfigReadOnly(opts.configDir ? { configDir: opts.configDir } : {}))
    );
    return cfg.errorJournalEnabled !== false;
  } catch {
    return true;
  }
}

/**
 * True inside `node --test` without an isolated config directory. Unit tests drive failing commands
 * in-process; they must never read or write the developer's real journal.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {boolean}
 */
export function isUnisolatedTestRunner(opts = {}) {
  if (!process.env.NODE_TEST_CONTEXT) return false;
  if (typeof opts.configDir === 'string' && opts.configDir.trim()) return false;
  return !(process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim());
}

function unsafe(message) {
  const err = /** @type {Error & { code?: string }} */ (new Error(message));
  err.code = 'EUNSAFE';
  return err;
}

/**
 * Read and parse the journal through one O_NOFOLLOW descriptor; refuse links, non-regular files,
 * hard links, and files owned by another user.
 *
 * @param {string} filePath
 * @returns {{ exists: boolean, entries: import('./types.js').ErrorJournalEntry[] }}
 */
function readJournalFile(filePath) {
  const noFollow = IS_WIN ? 0 : fs.constants.O_NOFOLLOW;
  const res = readRegularFileNoFollowSafe(filePath, { maxBytes: MAX_READ_BYTES, noFollow });
  if (res.status === 'missing') return { exists: false, entries: [] };
  if (res.status === 'invalid') throw unsafe('error journal path is a symbolic link or not a regular file');
  if (res.status !== 'ok') {
    const err = /** @type {Error & { code?: string }} */ (new Error('error journal read failed'));
    err.code = 'EREAD';
    throw err;
  }
  const st = /** @type {any} */ (res.st);
  if (Number(st.nlink) > 1) throw unsafe('error journal has multiple hard links');
  if (!IS_WIN && typeof process.getuid === 'function' && Number(st.uid) !== process.getuid()) {
    throw unsafe('error journal is owned by another user');
  }
  /** @type {Map<string, import('./types.js').ErrorJournalEntry>} */
  const byFp = new Map();
  for (const line of String(res.raw || '').split('\n')) {
    const t = line.trim();
    if (!t || t[0] !== '{') continue;
    try {
      const entry = sanitizeErrorEntry(JSON.parse(t));
      if (entry) byFp.set(entry.fingerprint, entry);
    } catch {} // Skip a malformed record so the rest of the journal stays readable.
  }
  return { exists: true, entries: [...byFp.values()] };
}

function serializeJournal(entries) {
  const kept = [...entries]
    .sort((a, b) => Date.parse(a.lastSeen) - Date.parse(b.lastSeen))
    .slice(-ERROR_JOURNAL_MAX_ENTRIES);
  return kept.map((e) => `${JSON.stringify(e)}\n`).join('');
}

/**
 * Read the journal, newest first. Records are re-sanitized on read.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {{ ok: boolean, entries: import('./types.js').ErrorJournalEntry[], path: string, exists: boolean, reason?: string, code?: string | null }}
 * @feature config-writes
 * @boundary Reads errors.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks, hard links, foreign-owned and non-regular files, and re-sanitizes every record before it is returned.
 */
export function readErrorJournal(opts = {}) {
  const filePath = getErrorJournalPath(opts);
  try {
    const { exists, entries } = readJournalFile(filePath);
    entries.sort((a, b) => Date.parse(b.lastSeen) - Date.parse(a.lastSeen));
    return { ok: true, entries, path: filePath, exists };
  } catch (err) {
    return {
      ok: false,
      entries: [],
      path: filePath,
      exists: true,
      reason: err?.code === 'EUNSAFE' ? 'unsafe-target' : 'read-failed',
      code: err?.code || null,
    };
  }
}

/**
 * Apply one change to the journal under its writer lock and rewrite it atomically (0600).
 *
 * @template T
 * @param {(entries: import('./types.js').ErrorJournalEntry[]) => { entries: import('./types.js').ErrorJournalEntry[], result: T, changed?: boolean }} mutate
 * @param {{ configDir?: string, lockWaitMs?: number, platform?: string, isWsl?: boolean, mountsText?: string | null }} [opts]
 * @returns {{ ok: boolean, result?: T, path: string, reason?: string, code?: string | null }}
 * @feature config-writes
 * @boundary Rewrites <configDir>/errors.jsonl atomically with mode 0600 while holding an O_EXCL writer lock, keeping at most 200 redacted records.
 */
export function updateErrorJournal(mutate, opts = {}) {
  const filePath = getErrorJournalPath(opts);
  const wslMountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false };
  if (isPathOrSubtreeWindowsMountInWsl(filePath, wslMountOpts) || isPathOrSubtreeWindowsMountInWsl(path.dirname(filePath), wslMountOpts)) {
    return { ok: false, path: filePath, reason: 'unsafe-target', code: 'EUNSAFE' };
  }
  let releaseLock = null;
  try {
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
    releaseLock = acquireWriterLock(`${filePath}.lock`, { waitMs: opts.lockWaitMs, isWin });
    if (!releaseLock) return { ok: false, path: filePath, reason: 'busy', code: 'EBUSY' };
    const { entries } = readJournalFile(filePath);
    const out = mutate(entries.map((e) => ({ ...e })));
    if (out.changed !== false) {
      const next = (out.entries || []).map((e) => sanitizeErrorEntry(e)).filter(Boolean);
      retryWinTransient(
        () => writeFileAtomic(filePath, serializeJournal(next), { mode: 0o600, mkdir: false, tmpPrefix: '.errors' }),
        isWin
      );
    }
    return { ok: true, result: out.result, path: filePath };
  } catch (err) {
    return {
      ok: false,
      path: filePath,
      reason: err?.code === 'EUNSAFE' ? 'unsafe-target' : 'write-failed',
      code: err?.code || null,
    };
  } finally {
    if (releaseLock) releaseLock();
  }
}

/**
 * Record one error. Never throws: a journal failure must not change the outcome of the failing command.
 * Errors already recorded by an inner capture point (for example `withCliActivity`) are skipped.
 *
 * @param {unknown} err
 * @param {{ kind?: string, source?: string, subcommand?: string | null, message?: string, appVersion?: string | null, now?: number, configDir?: string, enabled?: boolean, config?: Record<string, unknown> | null, lockWaitMs?: number }} [opts]
 * @returns {{ ok: boolean, written: boolean, reason?: string, entry?: import('./types.js').ErrorJournalEntry, isNew?: boolean }}
 * @feature config-writes
 * @boundary Records one redacted, fingerprinted error in errors.jsonl (0600), merging repeats into one record; writes nothing when errorJournalEnabled is false or under an unisolated test runner.
 */
export function recordError(err, opts = {}) {
  try {
    if (err && typeof err === 'object') {
      if (recordedErrors.has(err)) return { ok: true, written: false, reason: 'already-recorded' };
    }
    const entry = buildErrorEntry(err, opts);
    if (!entry) return { ok: false, written: false, reason: 'invalid-entry' };
    if (err && typeof err === 'object') recordedErrors.add(err);
    if (isUnisolatedTestRunner(opts)) return { ok: true, written: false, reason: 'test-runner', entry };
    if (!isErrorJournalEnabled(opts)) return { ok: true, written: false, reason: 'disabled', entry };
    const res = updateErrorJournal((entries) => {
      const existing = entries.find((e) => e.fingerprint === entry.fingerprint);
      if (existing) {
        existing.count += 1;
        existing.lastSeen = entry.lastSeen;
        existing.appVersion = entry.appVersion || existing.appVersion;
        return { entries, result: { entry: existing, isNew: false } };
      }
      entries.push(entry);
      return { entries, result: { entry, isNew: true } };
    }, opts);
    if (!res.ok) return { ok: false, written: false, reason: res.reason };
    if (res.result?.isNew) {
      for (const listener of newErrorListeners) {
        try {
          listener(res.result.entry);
        } catch {} // A listener failure must not stop other listeners or change the write result.
      }
    }
    return { ok: true, written: true, entry: res.result?.entry, isNew: res.result?.isNew };
  } catch {
    return { ok: false, written: false, reason: 'write-failed' };
  }
}

/**
 * True when `recordError` already stored this Error object.
 *
 * @param {unknown} err
 * @returns {boolean}
 */
export function wasErrorRecorded(err) {
  return Boolean(err && typeof err === 'object' && recordedErrors.has(err));
}

/**
 * Find records by id, id prefix (at least 4 characters), or full fingerprint.
 *
 * @param {import('./types.js').ErrorJournalEntry[]} entries
 * @param {string} ref
 * @returns {import('./types.js').ErrorJournalEntry[]}
 */
export function findErrorEntries(entries, ref) {
  const want = String(ref || '').trim().toLowerCase().replace(/^#/, '');
  if (!/^[0-9a-f]{4,16}$/.test(want)) return [];
  return (entries || []).filter((e) => e.fingerprint.startsWith(want));
}

/**
 * Patch records by fingerprint under the writer lock.
 *
 * @param {Record<string, Partial<import('./types.js').ErrorJournalEntry>>} patches keyed by fingerprint
 * @param {{ configDir?: string, lockWaitMs?: number }} [opts]
 * @returns {{ ok: boolean, updated: number, path: string, reason?: string }}
 * @feature config-writes
 * @boundary Updates the state and linked GitHub issue fields of existing errors.jsonl records through the locked atomic rewrite.
 */
export function patchErrorEntries(patches, opts = {}) {
  const res = updateErrorJournal((entries) => {
    let updated = 0;
    for (const e of entries) {
      const patch = patches[e.fingerprint];
      if (!patch) continue;
      Object.assign(e, patch, { fingerprint: e.fingerprint, id: e.id });
      updated++;
    }
    return { entries, result: updated, changed: updated > 0 };
  }, opts);
  return { ok: res.ok, updated: res.ok ? Number(res.result) || 0 : 0, path: res.path, ...(res.reason ? { reason: res.reason } : {}) };
}

/**
 * Delete the journal. `unlink` removes a symlink itself and never its target.
 *
 * @param {{ configDir?: string, lockWaitMs?: number, platform?: string, regularFileOnly?: boolean }} [opts]
 * @returns {{ ok: boolean, removed: boolean, path: string, error?: string, code?: string | null }}
 * @feature config-writes
 * @boundary Deletes <configDir>/errors.jsonl with unlink (never following a symlink) for the explicit hm errors clear command, under the writer lock.
 */
export function clearErrorJournal(opts = {}) {
  const filePath = getErrorJournalPath(opts);
  let releaseLock = null;
  try {
    if (fs.existsSync(path.dirname(filePath))) {
      const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
      releaseLock = acquireWriterLock(`${filePath}.lock`, { waitMs: opts.lockWaitMs, isWin });
      if (!releaseLock) {
        return { ok: false, removed: false, path: filePath, error: 'another hm process is writing the error journal; try again', code: 'EBUSY' };
      }
    }
    if (opts.regularFileOnly && !fs.lstatSync(filePath).isFile()) return { ok: true, removed: false, path: filePath };
    fs.unlinkSync(filePath);
    return { ok: true, removed: true, path: filePath };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return { ok: true, removed: false, path: filePath };
    return { ok: false, removed: false, path: filePath, error: err?.message || String(err), code: err?.code || null };
  } finally {
    if (releaseLock) releaseLock();
  }
}

/**
 * Human status of the GitHub issue linked to one record: `open`, `in progress`, `closed`,
 * `fixed in vX.Y.Z`, or the local state (`not uploaded`, `dismissed`) when no issue is linked.
 *
 * @param {import('./types.js').ErrorJournalEntry} entry
 * @returns {string}
 */
export function describeIssueStatus(entry) {
  if (!entry) return 'unknown';
  if (!entry.issueNumber && !entry.issueUrl) {
    if (entry.state === 'dismissed') return 'dismissed';
    return entry.state === 'uploaded' ? 'uploaded' : 'not uploaded';
  }
  if (entry.issueState === 'closed') {
    const reason = String(entry.issueStateReason || '').toLowerCase();
    if (reason === 'not_planned' || reason === 'not planned') return 'closed (not planned)';
    if (entry.issueMilestone && /^v?\d+\.\d+\.\d+/.test(entry.issueMilestone)) {
      return `fixed in ${entry.issueMilestone.startsWith('v') ? '' : 'v'}${entry.issueMilestone}`;
    }
    return 'closed';
  }
  if ((entry.issueLabels || []).some((l) => /in[ -]?progress/i.test(l))) return 'in progress';
  return 'open';
}

/**
 * Count records that are recorded locally but not yet uploaded or dismissed.
 *
 * @param {import('./types.js').ErrorJournalEntry[]} entries
 * @returns {number}
 */
export function countUnfiledErrors(entries) {
  return (entries || []).filter((e) => e.state === 'new').length;
}
