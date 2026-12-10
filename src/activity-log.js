// Persistent, bounded, secret-redacted activity log (#255).
// Stores JSON Lines in `<configDir>/activity.jsonl` (0600) so `hm log` and the TUI `N` modal
// can review past mutations across sessions. Every string field is redacted BEFORE it reaches disk.
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath, loadConfigReadOnly } from './config.js';
import { writeFileAtomic } from './fs-safe.js';
import { IS_WIN } from './platform.js';
import { redactSensitiveOutput } from './redaction.js';

export const ACTIVITY_LOG_FILENAME = 'activity.jsonl';
export const ACTIVITY_LOG_MAX_ENTRIES = 500;
export const ACTIVITY_LOG_MAX_BYTES = 512 * 1024;

export const ACTIVITY_SOURCES = Object.freeze(['cli', 'tui']);
export const ACTIVITY_ACTIONS = Object.freeze([
  'install',
  'update',
  'self-update',
  'repair',
  'clean',
  'dedupe',
  'backup',
  'restore',
  'config',
  'wsl',
]);
export const ACTIVITY_OUTCOMES = Object.freeze(['ok', 'failed', 'cancelled', 'dry-run']);

const MAX_RAW_FIELD_CHARS = 8192;
const MAX_SUMMARY_CHARS = 300;
const MAX_ERROR_CHARS = 300;
const MAX_COMMAND_CHARS = 300;
const MAX_TARGET_CHARS = 120;
const MAX_TARGETS = 20;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
// A log far beyond the byte cap was not written by this module; only its tail is ever parsed.
const MAX_READ_BYTES = ACTIVITY_LOG_MAX_BYTES * 2;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;

const PATH_TOKEN = '[^\\s"\'`<>|;,()\\\\/]';
// Paths that point at credential stores (auth.json, .netrc, SSH/GPG/AWS dirs, private keys, .env files, …).
const AUTH_PATH_RE = new RegExp(
  `(?:~|\\.{1,2}|[A-Za-z]:)?(?:[\\\\/]${PATH_TOKEN}+)*[\\\\/](?:` +
    `\\.(?:ssh|gnupg|aws|kube|docker)(?:[\\\\/]${PATH_TOKEN}*)*` +
    `|auth(?:[-_.][\\w-]+)?\\.json` +
    `|\\.?credentials(?:\\.[\\w-]+)?` +
    `|\\.netrc|\\.npmrc|\\.pypirc|\\.git-credentials` +
    `|id_(?:rsa|dsa|ecdsa|ed25519)(?:\\.pub)?` +
    `|${PATH_TOKEN}+\\.(?:pem|key|p12|pfx|keystore)` +
    `|\\.env(?:\\.[\\w-]+)?` +
    `|(?:oauth|tokens?|secrets?|access[-_]tokens?)[\\w.-]*\\.(?:json|ya?ml|toml|db|txt)` +
    `)(?![\\w.-])`,
  'gi'
);
// Environment assignments (`NAME=value`, optionally `export NAME=value`) never keep their value.
const ENV_ASSIGN_RE = /(^|[\s;&|"'`(])((?:export\s+)?[A-Z_][A-Z0-9_]{1,63})=("[^"]*"|'[^']*'|[^\s;&|]+)/g;

/**
 * Redact one free-text field for the activity log and flatten it to a single bounded line.
 *
 * @param {unknown} text
 * @param {number} [maxLen]
 * @returns {string}
 * @feature secret-redaction
 * @boundary Redacts secrets, bearer tokens, API keys, URL credentials, environment assignments, and credential-file paths from every activity-log field before it is persisted or displayed.
 */
export function redactActivityText(text, maxLen = MAX_SUMMARY_CHARS) {
  if (text === null || text === undefined) return '';
  let raw = typeof text === 'string' ? text : String(text);
  if (!raw.trim()) return '';
  // Cut on a token boundary: a credential split mid-token could otherwise slip past the redaction patterns.
  if (raw.length > MAX_RAW_FIELD_CHARS) raw = raw.slice(0, MAX_RAW_FIELD_CHARS).replace(/\S*$/, '');
  const flat = redactSensitiveOutput(raw)
    .replace(ENV_ASSIGN_RE, '$1$2=[REDACTED]')
    .replace(AUTH_PATH_RE, '[REDACTED_PATH]')
    .replace(/(\[REDACTED(?:_PATH)?\])\]+/g, '$1')
    .replace(/[\s\x00-\x1f\x7f-\x9f\u2028\u2029]+/g, ' ')
    .trim();
  const cap = Math.max(8, Math.floor(Number(maxLen) || MAX_SUMMARY_CHARS));
  return flat.length > cap ? `${flat.slice(0, cap - 1)}…` : flat;
}

function normalizeTargets(rawTargets, rawTarget) {
  const list = [];
  if (Array.isArray(rawTargets)) list.push(...rawTargets);
  else if (rawTargets !== null && rawTargets !== undefined) list.push(rawTargets);
  if (rawTarget !== null && rawTarget !== undefined) list.push(rawTarget);
  const out = [];
  const seen = new Set();
  for (const item of list) {
    if (typeof item !== 'string' && typeof item !== 'number') continue;
    const clean = redactActivityText(String(item), MAX_TARGET_CHARS);
    if (!clean || seen.has(clean)) continue;
    seen.add(clean);
    out.push(clean);
    if (out.length >= MAX_TARGETS) break;
  }
  return out;
}

/**
 * Normalize an arbitrary record into the strict activity-log schema (unknown keys are dropped).
 *
 * @param {unknown} raw
 * @param {{ now?: number }} [opts]
 * @returns {import('./types.js').ActivityEntry | null}
 * @feature secret-redaction
 * @boundary Allow-lists the activity-log schema and redacts summary, targets, error, and command fields so no unvetted key or raw value is written to or rendered from activity.jsonl.
 */
export function sanitizeActivityEntry(raw, opts = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const src = /** @type {Record<string, unknown>} */ (raw);
  const action = typeof src.action === 'string' ? src.action.trim().toLowerCase() : '';
  if (!ACTIVITY_ACTIONS.includes(action)) return null;
  const source = typeof src.source === 'string' && src.source.trim().toLowerCase() === 'tui' ? 'tui' : 'cli';
  const rawOutcome = typeof src.outcome === 'string' ? src.outcome.trim().toLowerCase() : '';
  const rawTs = typeof src.timestamp === 'string' ? src.timestamp.trim() : '';
  const timestamp =
    ISO_TIMESTAMP_RE.test(rawTs) && Number.isFinite(Date.parse(rawTs))
      ? rawTs
      : new Date(Number.isFinite(opts.now) ? Number(opts.now) : Date.now()).toISOString();
  const rawDuration = Number(src.durationMs);
  const durationMs = Number.isFinite(rawDuration) ? Math.min(MAX_DURATION_MS, Math.max(0, Math.round(rawDuration))) : 0;
  const targets = normalizeTargets(src.targets, src.target);
  const summary = redactActivityText(src.summary, MAX_SUMMARY_CHARS);
  const error = redactActivityText(src.error, MAX_ERROR_CHARS);
  const command = redactActivityText(src.command, MAX_COMMAND_CHARS);
  // An unrecognized outcome, or a missing one alongside an error, is never recorded as success.
  const outcome = ACTIVITY_OUTCOMES.includes(rawOutcome) ? rawOutcome : rawOutcome || error ? 'failed' : 'ok';
  return /** @type {import('./types.js').ActivityEntry} */ ({
    timestamp,
    source,
    action,
    targets,
    outcome,
    durationMs,
    summary: summary || `${action} ${outcome}`,
    ...(error ? { error } : {}),
    ...(command ? { command } : {}),
  });
}

/**
 * @param {{ configDir?: string }} [opts]
 * @returns {string}
 */
export function getActivityLogPath(opts = {}) {
  return path.join(path.dirname(getConfigPath(opts)), ACTIVITY_LOG_FILENAME);
}

/**
 * @param {{ enabled?: boolean, config?: Record<string, unknown> | null, configDir?: string }} [opts]
 * @returns {boolean}
 */
export function isActivityLogEnabled(opts = {}) {
  if (typeof opts.enabled === 'boolean') return opts.enabled;
  if (opts.config && typeof opts.config === 'object') return opts.config.activityLogEnabled !== false;
  try {
    const cfg = /** @type {Record<string, unknown>} */ (
      /** @type {unknown} */ (loadConfigReadOnly(opts.configDir ? { configDir: opts.configDir } : {}))
    );
    return cfg.activityLogEnabled !== false;
  } catch {
    return true;
  }
}

/**
 * True inside a `node --test` process that has not pointed hm at an isolated config directory.
 * Unit tests drive mutating commands in-process with mocked dependencies; they must never append
 * to the developer's real activity log.
 *
 * @param {{ configDir?: string }} opts
 * @returns {boolean}
 */
function isUnisolatedTestRunner(opts) {
  if (!process.env.NODE_TEST_CONTEXT) return false;
  if (typeof opts.configDir === 'string' && opts.configDir.trim()) return false;
  return !(process.env.HM_CONFIG_DIR && process.env.HM_CONFIG_DIR.trim());
}

function unsafeTargetError(message) {
  const err = /** @type {Error & { code?: string }} */ (new Error(message));
  err.code = 'EUNSAFE';
  return err;
}

/**
 * Open activity.jsonl on ONE descriptor and validate that descriptor (never the path) before any read or write.
 *
 * @param {string} filePath
 * @param {{ write?: boolean }} [opts]
 * @returns {{ fd: number, size: number }}
 * @feature config-writes
 * @boundary Opens activity.jsonl with O_NOFOLLOW on a single descriptor and fstat-validates it (regular file, single link, owned by the current user, mode 0600) so symlinks, FIFOs, and hard links are refused without a check-then-use race.
 */
function openActivityFd(filePath, { write = false } = {}) {
  const C = fs.constants;
  const noFollow = typeof C.O_NOFOLLOW === 'number' ? C.O_NOFOLLOW : 0;
  const nonBlock = typeof C.O_NONBLOCK === 'number' ? C.O_NONBLOCK : 0;
  const flags = (write ? C.O_RDWR | C.O_APPEND | C.O_CREAT : C.O_RDONLY) | noFollow | nonBlock;
  let fd;
  try {
    fd = fs.openSync(filePath, flags, 0o600);
  } catch (err) {
    if (err?.code === 'ELOOP' || err?.code === 'EMLINK') {
      throw unsafeTargetError('activity log path is a symbolic link');
    }
    throw err;
  }
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile()) throw unsafeTargetError('activity log path is not a regular file');
    if (st.nlink > 1) throw unsafeTargetError('activity log path has multiple hard links');
    if (!IS_WIN && typeof process.getuid === 'function' && st.uid !== process.getuid()) {
      throw unsafeTargetError('activity log is owned by another user');
    }
    if (!noFollow) {
      // Platforms without O_NOFOLLOW: confirm the opened descriptor is the path itself, not a link target.
      const linkStat = fs.lstatSync(filePath);
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
        throw unsafeTargetError('activity log path is a symbolic link');
      }
    }
    if (write && !IS_WIN && (st.mode & 0o777) !== 0o600) {
      fs.fchmodSync(fd, 0o600);
    }
    return { fd, size: st.size };
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {}
    throw err;
  }
}

function readFdText(fd, size) {
  if (size <= 0) return '';
  if (size <= MAX_READ_BYTES) return fs.readFileSync(fd, 'utf8');
  const buf = Buffer.alloc(MAX_READ_BYTES);
  const read = fs.readSync(fd, buf, 0, MAX_READ_BYTES, size - MAX_READ_BYTES);
  const tail = buf.subarray(0, read).toString('utf8');
  const firstNl = tail.indexOf('\n');
  return firstNl === -1 ? '' : tail.slice(firstNl + 1);
}

function parseActivityText(text) {
  const entries = [];
  for (const line of String(text || '').split('\n')) {
    const trimmed = line.trim();
    if (!trimmed || trimmed[0] !== '{') continue;
    try {
      const entry = sanitizeActivityEntry(JSON.parse(trimmed));
      if (entry) entries.push(entry);
    } catch {}
  }
  return entries;
}

// A rotation trims to 90% of both caps, so a full log is rewritten about once per 50 appends, not on every one.
const ROTATE_KEEP_ENTRIES = Math.floor(ACTIVITY_LOG_MAX_ENTRIES * 0.9);
const ROTATE_KEEP_BYTES = Math.floor(ACTIVITY_LOG_MAX_BYTES * 0.9);

function serializeBounded(entries) {
  const lines = entries.slice(-ROTATE_KEEP_ENTRIES).map((e) => `${JSON.stringify(e)}\n`);
  let total = 0;
  let start = lines.length;
  while (start > 0) {
    const bytes = Buffer.byteLength(lines[start - 1], 'utf8');
    if (total + bytes > ROTATE_KEEP_BYTES) break;
    total += bytes;
    start--;
  }
  return lines.slice(start).join('');
}

const LOCK_STALE_MS = 10_000;
const LOCK_WAIT_MS = 3_000;
// Backoff stays short: a waiter that sleeps long keeps losing the lock to a writer in a tight loop.
const LOCK_MAX_DELAY_MS = 32;
// Windows reports these for a file that is being deleted, renamed over, or briefly held by a scanner.
const WIN_TRANSIENT_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const WIN_IO_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 160];

function sleepSyncMs(ms) {
  try {
    Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
  } catch {}
}

// Run one filesystem step, retrying transient Windows contention errors. Other platforms run it once.
function retryWinTransient(step, isWin) {
  for (let attempt = 0; ; attempt++) {
    try {
      return step();
    } catch (err) {
      if (!isWin || !WIN_TRANSIENT_CODES.has(err?.code) || attempt >= WIN_IO_RETRY_DELAYS_MS.length) throw err;
      sleepSyncMs(WIN_IO_RETRY_DELAYS_MS[attempt]);
    }
  }
}

// A lock is stale when the process that wrote its token is gone, or (pid unknown or reused) when it is old.
// Age, identity, and token are read from ONE descriptor, so they always describe the same lock file.
// Returns `{ token, ino }` for a stale lock, or `null` while the lock is live.
function readStaleLock(lockPath) {
  const C = fs.constants;
  const fd = fs.openSync(lockPath, C.O_RDONLY | (typeof C.O_NOFOLLOW === 'number' ? C.O_NOFOLLOW : 0));
  try {
    const st = fs.fstatSync(fd);
    const token = fs.readFileSync(fd, 'utf8');
    const stale = { token, ino: st.ino };
    if (Date.now() - st.mtimeMs > LOCK_STALE_MS) return stale;
    const ownerPid = Number.parseInt(token, 10);
    if (!Number.isInteger(ownerPid) || ownerPid <= 0 || ownerPid === process.pid) return null;
    try {
      process.kill(ownerPid, 0);
      return null;
    } catch (err) {
      // The owner may have released and exited after the token was read; the path then holds no lock, or
      // another writer's. A dead owner cannot release any more, so an unchanged file is truly abandoned.
      if (err?.code !== 'ESRCH') return null;
      // lstat never follows or opens the path; a missing path throws and the caller keeps waiting.
      // BigInt ids: 64-bit file ids rounded to a Number can collide.
      const held = fs.fstatSync(fd, { bigint: true });
      const current = fs.lstatSync(lockPath, { bigint: true });
      return current.ino === held.ino && current.dev === held.dev ? stale : null;
    }
  } finally {
    fs.closeSync(fd);
  }
}

// Move a stale lock aside and delete it. If another taker replaced it first, the file moved aside is that
// taker's LIVE lock: link it back and report failure so the caller keeps waiting. Takeover after a crash is
// best effort: in the few syscalls between the move and the link-back a third writer can still slip in.
function removeStaleLock(lockPath, stale, ownToken) {
  const aside = `${lockPath}.${ownToken}.stale`;
  fs.renameSync(lockPath, aside);
  let isSameLock = false;
  try {
    // One descriptor for identity and token: no check-then-read window on the moved file.
    const C = fs.constants;
    const fd = fs.openSync(aside, C.O_RDONLY | (C.O_NOFOLLOW ?? 0) | (C.O_NONBLOCK ?? 0));
    try {
      isSameLock = fs.fstatSync(fd).ino === stale.ino && fs.readFileSync(fd, 'utf8') === stale.token;
    } finally {
      fs.closeSync(fd);
    }
  } catch {}
  if (!isSameLock) {
    try {
      fs.linkSync(aside, lockPath);
    } catch {
      // Could not restore it (a newer lock exists): keep the moved file rather than delete a live lock.
      return false;
    }
  }
  try {
    fs.unlinkSync(aside);
  } catch {}
  return isSameLock;
}

/**
 * Take the cross-process writer lock (`activity.jsonl.lock`, created with O_CREAT|O_EXCL so a planted
 * symlink is never followed). Writers hold it across read → append/rotate, so a rotation cannot discard
 * a record that another hm process (for example a TUI beside a CLI command) appends meanwhile.
 * The lock file carries an owner token: a holder only ever removes its own lock, and a stale lock left
 * by a crashed process is moved aside and verified before deletion, so a taker that loses the race
 * restores the winner's live lock instead of deleting it.
 * Returns a release function, or `null` when a live process keeps the lock busy for the whole wait budget
 * (3 s by default): the caller then does a best-effort plain append without rotating, rather than block or
 * fail the command.
 *
 * @param {string} lockPath
 * @param {{ waitMs?: number, isWin?: boolean }} [opts]
 * @returns {(() => void) | null}
 */
function acquireWriterLock(lockPath, { waitMs = LOCK_WAIT_MS, isWin = IS_WIN } = {}) {
  const C = fs.constants;
  const token = `${process.pid}.${crypto.randomBytes(8).toString('hex')}`;
  // Monotonic clock and a finite budget: a clock change or a NaN must not make the wait unbounded.
  const deadline = performance.now() + (Number.isFinite(waitMs) ? waitMs : LOCK_WAIT_MS);
  for (let attempt = 0; ; attempt++) {
    let fd = null;
    try {
      fd = fs.openSync(lockPath, C.O_CREAT | C.O_EXCL | C.O_WRONLY, 0o600);
      fs.writeSync(fd, token);
      fs.closeSync(fd);
      fd = null;
      return () => {
        try {
          retryWinTransient(() => {
            if (fs.readFileSync(lockPath, 'utf8') === token) fs.unlinkSync(lockPath);
          }, isWin);
        } catch {}
      };
    } catch (err) {
      if (fd !== null) {
        try {
          fs.closeSync(fd);
        } catch {}
      }
      if (err?.code !== 'EEXIST' && !(isWin && WIN_TRANSIENT_CODES.has(err?.code))) return null;
      try {
        const stale = readStaleLock(lockPath);
        if (stale && removeStaleLock(lockPath, stale, token)) continue;
      } catch {}
      const remaining = deadline - performance.now();
      if (remaining <= 0) return null;
      // Jitter keeps several waiters from retrying in step.
      const delay = Math.min(LOCK_MAX_DELAY_MS, 2 ** attempt);
      sleepSyncMs(Math.min(remaining, Math.ceil(delay * (0.5 + Math.random()))));
    }
  }
}

/**
 * Append one redacted record. Never throws: a failed append must not fail the command that produced it.
 *
 * @param {unknown} rawEntry
 * @param {{ configDir?: string, enabled?: boolean, config?: Record<string, unknown> | null, now?: number, lockWaitMs?: number, platform?: string }} [opts]
 * @returns {{ ok: boolean, written: boolean, reason?: string, code?: string | null, entry?: import('./types.js').ActivityEntry, path?: string }}
 * @feature config-writes
 * @boundary Appends one redacted JSON line to <configDir>/activity.jsonl through a single O_APPEND|O_NOFOLLOW descriptor (0600), and while holding an O_EXCL writer lock atomically rewrites the file when it would exceed 500 entries or 512 KiB; writes nothing when activityLogEnabled is false.
 */
export function appendActivity(rawEntry, opts = {}) {
  let fd = null;
  let releaseLock = null;
  try {
    const entry = sanitizeActivityEntry(rawEntry, { now: opts.now });
    if (!entry) return { ok: false, written: false, reason: 'invalid-entry' };
    if (isUnisolatedTestRunner(opts)) return { ok: true, written: false, reason: 'test-runner', entry };
    if (!isActivityLogEnabled(opts)) return { ok: true, written: false, reason: 'disabled', entry };

    const filePath = getActivityLogPath(opts);
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
    releaseLock = acquireWriterLock(`${filePath}.lock`, { waitMs: opts.lockWaitMs, isWin });
    const opened = retryWinTransient(() => openActivityFd(filePath, { write: true }), isWin);
    fd = opened.fd;

    const existingText = readFdText(fd, opened.size);
    const line = `${JSON.stringify(entry)}\n`;
    // Counting lines is enough to decide; records are only parsed (and re-sanitized) when a rewrite is needed.
    const existingCount = existingText.split('\n').filter((l) => l.trim()).length;
    const needsSeparator = existingText.length > 0 && !existingText.endsWith('\n');
    const nextBytes = opened.size + Buffer.byteLength(line, 'utf8') + (needsSeparator ? 1 : 0);
    const overflow =
      opened.size > MAX_READ_BYTES ||
      existingCount + 1 > ACTIVITY_LOG_MAX_ENTRIES ||
      nextBytes > ACTIVITY_LOG_MAX_BYTES;

    // Rotate only while holding the writer lock; an unlocked writer appends and leaves rotation to the next one.
    if (overflow && releaseLock) {
      fs.closeSync(fd);
      fd = null;
      const rotated = serializeBounded([...parseActivityText(existingText), entry]);
      // A reader or scanner holding the log open can block the rename for longer than one atomic write retries.
      retryWinTransient(
        () => writeFileAtomic(filePath, rotated, { mode: 0o600, mkdir: false, tmpPrefix: '.activity' }),
        isWin
      );
    } else {
      fs.writeSync(fd, needsSeparator ? `\n${line}` : line);
    }
    return { ok: true, written: true, entry, path: filePath };
  } catch (err) {
    return {
      ok: false,
      written: false,
      reason: err?.code === 'EUNSAFE' ? 'unsafe-target' : 'write-failed',
      code: err?.code || null,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
    if (releaseLock) releaseLock();
  }
}

/**
 * Read persisted records, oldest first. Records are re-sanitized on read, so a tampered file cannot
 * inject control sequences or unvetted keys into the terminal.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {{ ok: boolean, entries: import('./types.js').ActivityEntry[], path: string, exists: boolean, reason?: string, code?: string | null }}
 * @feature config-writes
 * @boundary Reads activity.jsonl through a single O_NOFOLLOW descriptor, refuses symlinks and non-regular files, and re-sanitizes every record before it is returned.
 */
export function readActivityLog(opts = {}) {
  const filePath = getActivityLogPath(opts);
  let fd = null;
  try {
    const opened = openActivityFd(filePath, { write: false });
    fd = opened.fd;
    const entries = parseActivityText(readFdText(fd, opened.size)).slice(-ACTIVITY_LOG_MAX_ENTRIES);
    return { ok: true, entries, path: filePath, exists: true };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, entries: [], path: filePath, exists: false };
    }
    return {
      ok: false,
      entries: [],
      path: filePath,
      exists: true,
      reason: err?.code === 'EUNSAFE' ? 'unsafe-target' : 'read-failed',
      code: err?.code || null,
    };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {}
    }
  }
}

/**
 * Select records for display: newest first, optionally one action type, optionally capped.
 *
 * @param {import('./types.js').ActivityEntry[]} entries Oldest-first records.
 * @param {{ limit?: number | null, action?: string | null }} [opts] `limit` of 0, null, or Infinity means all.
 * @returns {import('./types.js').ActivityEntry[]}
 */
export function selectActivityEntries(entries, { limit = null, action = null } = {}) {
  let list = Array.isArray(entries) ? [...entries].reverse() : [];
  const wantAction = typeof action === 'string' ? action.trim().toLowerCase() : '';
  if (wantAction) list = list.filter((e) => e.action === wantAction);
  const cap = Number(limit);
  if (Number.isFinite(cap) && cap > 0) list = list.slice(0, Math.floor(cap));
  return list;
}

/**
 * Delete the persisted log. `unlink` removes a symlink itself and never its target.
 *
 * @param {{ configDir?: string, lockWaitMs?: number }} [opts]
 * @returns {{ ok: boolean, removed: boolean, path: string, error?: string, code?: string | null }}
 * @feature config-writes
 * @boundary Deletes <configDir>/activity.jsonl with unlink (never following a symlink to its target) for the explicit hm log --clear command, under the writer lock so an in-flight rotation cannot restore the deleted records.
 */
export function clearActivityLog(opts = {}) {
  const filePath = getActivityLogPath(opts);
  let releaseLock = null;
  try {
    if (fs.existsSync(path.dirname(filePath))) {
      releaseLock = acquireWriterLock(`${filePath}.lock`, { waitMs: opts.lockWaitMs });
      if (!releaseLock && fs.existsSync(`${filePath}.lock`)) {
        return {
          ok: false,
          removed: false,
          path: filePath,
          error: 'another hm process is writing the activity log; try again',
          code: 'EBUSY',
        };
      }
    }
    fs.unlinkSync(filePath);
    return { ok: true, removed: true, path: filePath };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, removed: false, path: filePath };
    }
    return { ok: false, removed: false, path: filePath, error: err?.message || String(err), code: err?.code || null };
  } finally {
    if (releaseLock) releaseLock();
  }
}

/**
 * Track one mutating action from start to finish and append exactly one record.
 * `finish()` records `ok` unless an outcome or an error was set (or passed as a default), so a caller
 * that can throw must `set({ outcome: 'failed', error })` first, as `withCliActivity` does.
 *
 * @param {Record<string, unknown>} [base] Initial fields (`source`, `action`, `targets`, `summary`, …).
 * @param {{ configDir?: string, enabled?: boolean, config?: Record<string, unknown> | null }} [opts]
 * @returns {import('./types.js').ActivityTracker}
 */
export function createActivityTracker(base = {}, opts = {}) {
  const startedAt = Date.now();
  /** @type {Record<string, unknown>} */
  const fields = { ...base };
  let finished = false;
  let skipped = false;
  return {
    set(patch) {
      if (patch && typeof patch === 'object') Object.assign(fields, patch);
      return this;
    },
    skip() {
      skipped = true;
      return this;
    },
    get outcome() {
      return typeof fields.outcome === 'string' ? fields.outcome : null;
    },
    finish(defaults = {}) {
      if (finished) return { ok: true, written: false, reason: 'already-finished' };
      finished = true;
      if (skipped) return { ok: true, written: false, reason: 'skipped' };
      return appendActivity({ ...defaults, ...fields, durationMs: Date.now() - startedAt }, opts);
    },
  };
}
