// Persistent, bounded, secret-redacted activity log (#255).
// Stores JSON Lines in `<configDir>/activity.jsonl` (0600) so `hm log` and the TUI `N` modal
// can review past mutations across sessions. Every string field is redacted BEFORE it reaches disk.
import fs from 'node:fs';
import path from 'node:path';
import { getConfigPath, loadConfigReadOnly } from './config.js';
import { writeFileAtomic } from './fs-safe.js';
import { createdFileId } from './backup-created-file.js';
import { acquireWriterLock, retryWinTransient } from './file-lock.js';
import { IS_WIN } from './platform.js';
import { isPathOrSubtreeWindowsMountInWsl } from './checked-removal.js';
import { redactSensitiveOutput } from './redaction.js';

export const ACTIVITY_LOG_FILENAME = 'activity.jsonl';
export const ACTIVITY_LOG_MAX_ENTRIES = 500;
export const ACTIVITY_LOG_MAX_BYTES = 512 * 1024;

export const ACTIVITY_ACTIONS = Object.freeze([
  'install',
  'uninstall',
  'update',
  'self-update',
  'repair',
  'clean',
  'dedupe',
  'backup',
  'restore',
  'config',
  'wsl',
  'remote',
  'skills-sync',
  'dotfiles',
  'notice',
]);
const ACTIVITY_OUTCOMES = Object.freeze(['ok', 'warn', 'info', 'failed', 'cancelled', 'dry-run']);
const VERIFICATION_STATUSES = Object.freeze(['verified-live', 'verified-static', 'verification-failed']);

const MAX_RAW_FIELD_CHARS = 8192;
const MAX_SUMMARY_CHARS = 300;
const MAX_ERROR_CHARS = 300;
const MAX_COMMAND_CHARS = 300;
const MAX_TARGET_CHARS = 120;
const MAX_TARGET_PATH_CHARS = 512;
const MAX_RULE_ID_CHARS = 80;
const MAX_FIX_ACTION_CHARS = 80;
const MAX_VERSION_CHARS = 32;
const SHA256_HEX_RE = /^[0-9a-f]{64}$/i;
const MAX_TARGETS = 20;
const MAX_DURATION_MS = 7 * 24 * 60 * 60 * 1000;
// A log far beyond the byte cap was not written by this module; only its tail is ever parsed.
const MAX_READ_BYTES = ACTIVITY_LOG_MAX_BYTES * 2;
const ISO_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,3})?Z$/;
const BACKUP_ID_RE = /^[0-9]{8}T[0-9]{6}Z-[0-9a-f]{6,12}$/;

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

function normalizeSha256(raw) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  return SHA256_HEX_RE.test(trimmed) ? trimmed.toLowerCase() : '';
}

/**
 * Sanitize a Doctor fix `targetPath` without collapsing legitimate repeated spaces or truncating
 * silently into an ambiguous path. Overlong paths become `[PATH_TOO_LONG]` so audits treat them as
 * unverifiable rather than opening a mangled path.
 *
 * @param {unknown} raw
 * @returns {string}
 */
function sanitizeActivityTargetPath(raw, homeDir = undefined) {
  if (typeof raw !== 'string') return '';
  const trimmed = raw.trim();
  if (!trimmed) return '';
  if (/[\x00-\x1f\x7f-\x9f\u2028\u2029]/.test(trimmed)) return '[REDACTED_PATH]';
  const redacted = redactSensitiveOutput(trimmed, homeDir ? { homeDir, homeBoundaryOnly: true } : { homeBoundaryOnly: true })
    .replace(ENV_ASSIGN_RE, '$1$2=[REDACTED]')
    .replace(AUTH_PATH_RE, '[REDACTED_PATH]')
    .replace(/(\[REDACTED(?:_PATH)?\])\]+/g, '$1')
    .trim();
  if (!redacted) return '';
  if (redacted.length > MAX_TARGET_PATH_CHARS) return '[PATH_TOO_LONG]';
  return redacted;
}

// Never project the raw before/after PATH or removed entries.
export function rollbackMetadata(result) {
  return {
    ...(result?.manualRollbackOnly === true ? { manualRollbackOnly: true } : {}),
    ...(result?.restoreScope === 'receipt-only' ? { restoreScope: 'receipt-only' } : {}),
    ...(['String', 'ExpandString'].includes(result?.valueKind) ? { valueKind: result.valueKind } : {}),
  };
}

/**
 * Normalize an arbitrary record into the strict activity-log schema (unknown keys are dropped).
 *
 * @param {unknown} raw
 * @param {{ now?: number, homeDir?: string }} [opts]
 * @returns {import('./types.js').ActivityEntry | null}
 * @feature secret-redaction
 * @boundary Allow-lists the activity-log schema and redacts summary, targets, error, command, and Doctor fix ledger fields (ruleId, ruleVersion, fixAction, targetPath, backupId, manualRollbackOnly, restoreScope, valueKind, beforeSha256, afterSha256, hmVersion, verificationStatus, verificationDetail) so no unvetted key or raw secret is written to or rendered from activity.jsonl.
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
  const ruleId = redactActivityText(src.ruleId, MAX_RULE_ID_CHARS);
  const ruleVersion = redactActivityText(src.ruleVersion, MAX_VERSION_CHARS);
  const fixAction = redactActivityText(src.fixAction, MAX_FIX_ACTION_CHARS);
  const targetPath = sanitizeActivityTargetPath(src.targetPath, opts.homeDir);
  const rawBackupId = typeof src.backupId === 'string' ? src.backupId.trim() : '';
  const backupId = BACKUP_ID_RE.test(rawBackupId) ? rawBackupId : '';
  const beforeSha256 = normalizeSha256(src.beforeSha256);
  const afterSha256 = normalizeSha256(src.afterSha256);
  const hmVersion = redactActivityText(src.hmVersion, MAX_VERSION_CHARS);
  const rawVerStatus = typeof src.verificationStatus === 'string' ? src.verificationStatus.trim().toLowerCase() : '';
  const verificationStatus = VERIFICATION_STATUSES.includes(rawVerStatus) ? rawVerStatus : '';
  const verificationDetail = redactActivityText(src.verificationDetail, MAX_SUMMARY_CHARS);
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
    ...(ruleId ? { ruleId } : {}),
    ...(ruleVersion ? { ruleVersion } : {}),
    ...(fixAction ? { fixAction } : {}),
    ...(targetPath ? { targetPath } : {}),
    ...(backupId ? { backupId } : {}),
    ...rollbackMetadata(src),
    ...(beforeSha256 ? { beforeSha256 } : {}),
    ...(afterSha256 ? { afterSha256 } : {}),
    ...(hmVersion ? { hmVersion } : {}),
    ...(verificationStatus ? { verificationStatus } : {}),
    ...(verificationDetail ? { verificationDetail } : {}),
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
 * @param {{ write?: boolean, isWsl?: boolean, mountsText?: string | null }} [opts]
 * @returns {{ fd: number, size: number }}
 * @feature config-writes
 * @boundary Opens activity.jsonl with O_NOFOLLOW on a single descriptor and fstat-validates it (regular file, single link, owned by the current user, mode 0600) so symlinks, FIFOs, and hard links are refused without a check-then-use race.
 */
function openActivityFd(filePath, { write = false, isWsl = undefined, mountsText = undefined } = {}) {
  if (write && isPathOrSubtreeWindowsMountInWsl(filePath, { isWsl, mountsText, checkSubtree: false })) {
    throw unsafeTargetError('activity log path resides on a Windows-backed WSL mount');
  }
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
    } catch {
      // Best-effort fd close
    }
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
    } catch {
      // Skip malformed JSONL activity entry.
    }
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

/**
 * Append one redacted record. Never throws: a failed append must not fail the command that produced it.
 *
 * @param {unknown} rawEntry
 * @param {{ configDir?: string, homeDir?: string, enabled?: boolean, config?: Record<string, unknown> | null, now?: number, lockWaitMs?: number, platform?: string, isWsl?: boolean, mountsText?: string | null }} [opts]
 * @returns {{ ok: boolean, written: boolean, reason?: string, code?: string | null, entry?: import('./types.js').ActivityEntry, path?: string }}
 * @feature config-writes
 * @boundary Appends one redacted JSON line to <configDir>/activity.jsonl through a single O_APPEND|O_NOFOLLOW descriptor (0600), and while holding an O_EXCL writer lock atomically rewrites the file when it would exceed 500 entries or 512 KiB; writes nothing when activityLogEnabled is false.
 */
export function appendActivity(rawEntry, opts = {}) {
  let fd = null;
  let releaseLock = null;
  let releaseWrite = null;
  try {
    const entry = sanitizeActivityEntry(rawEntry, { now: opts.now, homeDir: opts.homeDir });
    if (!entry) return { ok: false, written: false, reason: 'invalid-entry' };
    if (isUnisolatedTestRunner(opts)) return { ok: true, written: false, reason: 'test-runner', entry };
    if (!isActivityLogEnabled(opts)) return { ok: true, written: false, reason: 'disabled', entry };

    const filePath = getActivityLogPath(opts);
    const wslMountOpts = { isWsl: opts.isWsl, mountsText: opts.mountsText, checkSubtree: false };
    if (isPathOrSubtreeWindowsMountInWsl(filePath, wslMountOpts) || isPathOrSubtreeWindowsMountInWsl(path.dirname(filePath), wslMountOpts)) {
      return { ok: false, written: false, reason: 'unsafe-target', code: 'EUNSAFE' };
    }
    fs.mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
    const isWin = opts.platform ? opts.platform === 'win32' : IS_WIN;
    releaseLock = acquireWriterLock(`${filePath}.lock`, { waitMs: opts.lockWaitMs, isWin });
    // The rotation lock is optional for a plain append. Both paths must still serialize
    // their file I/O: a rename after a fallback append could otherwise discard that record.
    releaseWrite = acquireWriterLock(`${filePath}.write.lock`, { waitMs: opts.lockWaitMs, isWin, requireDeadOwner: true });
    if (!releaseWrite) return { ok: false, written: false, reason: 'write-failed', code: 'EBUSY' };
    const opened = retryWinTransient(() => openActivityFd(filePath, { write: true, isWsl: opts.isWsl, mountsText: opts.mountsText }), isWin);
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

    // A writer without the rotation lock leaves rotation to the next writer.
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
      } catch {
        // Best-effort fd close
      }
    }
    if (releaseWrite) releaseWrite();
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
      } catch {
        // Best-effort fd close
      }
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
 * Identity of activity.jsonl from `lstat` (never followed): kind, device, inode, size and times.
 * An append grows the size and a rotation replaces the inode, so a changed value means new records.
 * `hm log --clear` compares it before its backup and again under the writer locks (#644). Kind
 * `file` is only a log that `openActivityFd` would read (one link, owned by this user); a regular
 * file owned by another user is `foreign`, a hard link `unsafe`, a symlink `link`, anything else `other`.
 *
 * @param {{ configDir?: string }} [opts]
 * @returns {string | null} null when the log does not exist
 */
export function activityLogFingerprint(opts = {}) {
  const st = fs.lstatSync(getActivityLogPath(opts), { throwIfNoEntry: false });
  if (!st) return null;
  const foreign = !IS_WIN && typeof process.getuid === 'function' && st.uid !== process.getuid();
  const kind = st.isSymbolicLink() ? 'link' : !st.isFile() ? 'other' : foreign ? 'foreign' : st.nlink > 1 ? 'unsafe' : 'file';
  return `${kind}:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}`;
}

/**
 * The `createdFileId` of the log for a pinned backup, read from the descriptor `openActivityFd`
 * validates (no link, one link, owned by this user). Null when the log is no longer the file that
 * `fingerprint` describes, so the backup can never take some other file's bytes (#644).
 *
 * @param {string} fingerprint from `activityLogFingerprint`
 * @param {{ configDir?: string }} [opts]
 * @returns {string | null}
 */
export function pinActivityLog(fingerprint, opts = {}) {
  let opened;
  try {
    opened = openActivityFd(getActivityLogPath(opts));
  } catch {
    return null;
  }
  try {
    const st = fs.fstatSync(opened.fd);
    return `file:${st.dev}:${st.ino}:${st.size}:${st.mtimeMs}:${st.ctimeMs}` === fingerprint ? createdFileId(st) : null;
  } finally {
    fs.closeSync(opened.fd);
  }
}

/**
 * Delete the persisted log. `unlink` removes a symlink itself and never its target.
 *
 * `expectedFingerprint` (from `activityLogFingerprint`) refuses the clear when the log changed since
 * it was backed up, so no record the backup lacks is deleted.
 *
 * @param {{ configDir?: string, lockWaitMs?: number, regularFileOnly?: boolean, expectedFingerprint?: string | null }} [opts]
 * @returns {{ ok: boolean, removed: boolean, path: string, error?: string, code?: string | null }}
 * @feature config-writes
 * @boundary Deletes <configDir>/activity.jsonl with unlink (never following a symlink to its target) for the explicit hm log --clear command, under the writer lock so an in-flight rotation cannot restore the deleted records.
 */
export function clearActivityLog(opts = {}) {
  const filePath = getActivityLogPath(opts);
  let releaseLock = null;
  let releaseWrite = null;
  try {
    releaseLock = acquireWriterLock(`${filePath}.lock`, { waitMs: opts.lockWaitMs, throwOnError: true });
    if (releaseLock) {
      releaseWrite = acquireWriterLock(`${filePath}.write.lock`, { waitMs: opts.lockWaitMs, requireDeadOwner: true });
    }
    if (!releaseWrite) {
      return {
        ok: false,
        removed: false,
        path: filePath,
        error: 'another hm process is writing the activity log; try again',
        code: 'EBUSY',
      };
    }
    if (opts.expectedFingerprint !== undefined && activityLogFingerprint(opts) !== opts.expectedFingerprint) {
      const error = 'the activity log changed while it was backed up; nothing was deleted, run the command again';
      return { ok: false, removed: false, path: filePath, error, code: 'ECHANGED' };
    }
    // Config purge preserves links and non-regular entries. Explicit log --clear unlinks a link itself.
    if (opts.regularFileOnly && !fs.lstatSync(filePath).isFile()) return { ok: true, removed: false, path: filePath };
    fs.unlinkSync(filePath);
    return { ok: true, removed: true, path: filePath };
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') {
      return { ok: true, removed: false, path: filePath };
    }
    return { ok: false, removed: false, path: filePath, error: err?.message || String(err), code: err?.code || null };
  } finally {
    if (releaseWrite) releaseWrite();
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
    get(key) {
      return fields[key];
    },
    finish(defaults = {}) {
      if (finished) return { ok: true, written: false, reason: 'already-finished' };
      finished = true;
      if (skipped) return { ok: true, written: false, reason: 'skipped' };
      return appendActivity({ ...defaults, ...fields, durationMs: Date.now() - startedAt }, opts);
    },
  };
}
