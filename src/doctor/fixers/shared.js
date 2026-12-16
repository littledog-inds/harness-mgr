// Doctor fixers: shared constants, lazy module loading, safe single-FD reads, symlink checks, redacted diffs, and the strict pre-mutation backup.
// Split from src/doctor-fixers.js (#485). Zero runtime dependencies; shell: false everywhere.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { HARNESS_CATALOG } from '../../catalog.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../../fs-safe.js';
import { computeRedactedLineDiff, renderUnifiedDiff } from '../../diff.js';
import { asciiVerbatim, stripAnsi } from '../../text.js';
import { normalizeFsPath } from '../../platform.js';

export const BACKUP_MOD_URL = new URL('../../backup.js', import.meta.url);
export const AUTO_BACKUP_MOD_URL = new URL('../../auto-backup.js', import.meta.url);
export const DOCTOR_MOD_URL = new URL('../../doctor.js', import.meta.url);
export const UPDATER_MOD_URL = new URL('../../updater.js', import.meta.url);
export const SESSIONS_MOD_URL = new URL('../../sessions.js', import.meta.url);
export const REGISTRY_MOD_URL = new URL('../../registry.js', import.meta.url);
export const UTILITIES_MOD_URL = new URL('../../utilities.js', import.meta.url);
export const CLI_DOCTOR_MOD_URL = new URL('../../cli/doctor.js', import.meta.url);
export const NET_MOD_URL = new URL('../../net.js', import.meta.url);

/** @type {Record<string, any>} */
const lazyModCache = {};

export async function loadLazyMod(key, url) {
  if (!lazyModCache[key]) {
    lazyModCache[key] = await import(url.href);
  }
  return lazyModCache[key];
}

export function formatBytes(bytes) {
  const n = Number(bytes || 0);
  if (!Number.isFinite(n) || n <= 0) return '0 B';
  if (n < 1024) return `${Math.round(n)} B`;
  if (n < 1024 * 1024) return `${(n / 1024).toFixed(1)} KB`;
  if (n < 1024 * 1024 * 1024) return `${(n / (1024 * 1024)).toFixed(1)} MB`;
  return `${(n / (1024 * 1024 * 1024)).toFixed(1)} GB`;
}

export function isBinaryBufferLocal(buf) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) return false;
  const sampleLen = Math.min(buf.length, 8192);
  for (let i = 0; i < sampleLen; i++) {
    if (buf[i] === 0) return true;
  }
  return false;
}

export function isRemoteOrWslUncPathLocal(p) {
  if (typeof p !== 'string') return false;
  const t = p.trim();
  return t.startsWith('\\\\') || t.startsWith('//');
}

const PS_SMART_SINGLE_QUOTE_SPLIT_RE = /([\u2018\u2019\u201A\u201B])/;

export function quotePosixSingle(str) {
  return `'${String(str ?? '').replace(/'/g, `'\\''`)}'`;
}

export function quotePowerShellLiteral(str) {
  const s = String(str ?? '');
  if (PS_SMART_SINGLE_QUOTE_SPLIT_RE.test(s)) {
    const parts = s
      .split(PS_SMART_SINGLE_QUOTE_SPLIT_RE)
      .filter(Boolean)
      .map((part) => {
        if (part === '\u2018') return '[char]0x2018';
        if (part === '\u2019') return '[char]0x2019';
        if (part === '\u201A') return '[char]0x201A';
        if (part === '\u201B') return '[char]0x201B';
        return `'${part.replace(/'/g, "''")}'`;
      });
    if (parts.length > 0 && parts[0].startsWith('[char]')) {
      parts.unshift("''");
    }
    return `(${parts.join(' + ')})`;
  }
  return `'${s.replace(/'/g, "''")}'`;
}

export const MAX_BACKUP_FILE_BYTES = 2 * 1024 * 1024; // 2 MiB
export const MAX_FIX_TEXT_BYTES = 1024 * 1024; // 1 MiB
export const MAX_LOCK_BYTES = 2 * 1024 * 1024;
export const MAX_STATE_PRUNE_ENTRIES = 10000;
export const MAX_STATE_PRUNE_DEPTH = 6;
export const DEFAULT_STATE_RETENTION_DAYS = 30;
export const DEFAULT_DEBUG_RETENTION_DAYS = 14;
export const DEFAULT_STATE_MIN_KEEP = 5;
export const GIT_UPDATE_REF_BATCH_SIZE = 200;

const WSL_UNC_RE = /^(?:\\\\|\/\/)(?:wsl\$|wsl\.localhost)(?:[\\/]|$)/i;
export const LOCKFILE_NAME_RE = /\.(?:lock|pid)$/i;
export const SAFE_CODEX_TURN_DIFF_REF_RE = /^refs\/codex\/turn-diffs\/[A-Za-z0-9._/-]+$/;
export const DIRECT_GIT_OID_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
export const WIN_CMD_META_RE = /[&|<>^%!\r\n"]/;
export const POSIX_SHARED_TMP_ROOT_RE = /^\/(?:private\/)?(?:tmp|var\/tmp|dev\/shm)(?:\/|$)/;
export const PRUNABLE_STATE_BLOAT_IDS = new Set(['file-history', 'debug', 'tmp', 'turn-diffs']);
export const BUILTIN_HARNESS_IDS = new Set(HARNESS_CATALOG.map((h) => h.id));

export const GIT_ENV_OVERRIDES_UPPER = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_COMMON_DIR',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_PREFIX',
]);

export const BENIGN_MANIFEST_ONLY_REASONS = new Set(['binary', 'exceeds-size-cap', 'ephemeral-cache', 'excluded-dir', 'store-cap']);

export const PROTECTED_AUTH_BASENAMES = new Set([
  '.credentials.json',
  'oauth_creds.json',
  'auth.json',
  'credentials.json',
]);

/**
 * Canonical 3-tier Doctor fixability classification.
 * @typedef {'safe-auto' | 'confirm-with-diff' | 'manual-guided'} FixTier
 */

export const FIX_TIERS = Object.freeze({
  SAFE_AUTO: /** @type {'safe-auto'} */ ('safe-auto'),
  CONFIRM_WITH_DIFF: /** @type {'confirm-with-diff'} */ ('confirm-with-diff'),
  MANUAL_GUIDED: /** @type {'manual-guided'} */ ('manual-guided'),
});

export function isWslUncPathLocal(p) {
  return typeof p === 'string' && WSL_UNC_RE.test(p.trim());
}

/**
 * Single-FD bounded read (CodeQL-safe: never lstat + readFileSync).
 * Refuses symlinks via O_NOFOLLOW on POSIX AND lstat+opened-FD identity check when O_NOFOLLOW is unavailable (Windows).
 *
 * @param {string} targetPath
 * @param {number} [maxBytes]
 * @param {any} [fsOps]
 */
export function readFileSingleFd(targetPath, maxBytes = MAX_FIX_TEXT_BYTES, fsOps = fs) {
  if (typeof targetPath !== 'string' || !targetPath.trim() || targetPath.includes('\0')) {
    return { ok: false, error: 'Invalid file path' };
  }
  if (isRemoteOrWslUncPathLocal(targetPath) || isWslUncPathLocal(targetPath)) {
    return { ok: false, error: 'Refusing to modify remote/UNC/WSL path' };
  }
  const resolved = path.resolve(targetPath.trim());
  const noFollow = typeof fsOps.constants?.O_NOFOLLOW === 'number' ? fsOps.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fsOps.constants?.O_NONBLOCK === 'number' ? fsOps.constants.O_NONBLOCK : 0;
  const flags = (fsOps.constants?.O_RDONLY ?? 0) | noFollow | nonBlock;

  // On platforms without O_NOFOLLOW (Windows), pre-check leaf symlink via lstatSync and verify identity against fstatSync
  let preLstat = null;
  if (noFollow === 0 && typeof fsOps.lstatSync === 'function') {
    try {
      preLstat = fsOps.lstatSync(resolved);
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
    if (preLstat.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    if (!preLstat.isFile()) {
      return { ok: false, error: 'Target is not a regular file' };
    }
  }

  let fd;
  try {
    fd = fsOps.openSync(resolved, flags);
    const st = fsOps.fstatSync(fd);
    if (typeof st.isSymbolicLink === 'function' && st.isSymbolicLink()) {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    if (!st.isFile()) {
      return { ok: false, error: 'Target is not a regular file' };
    }
    if (preLstat) {
      const sameIdentity =
        (preLstat.ino === 0 || (st.ino === preLstat.ino && st.dev === preLstat.dev)) &&
        st.size === preLstat.size;
      if (!sameIdentity) {
        return { ok: false, error: 'Target changed concurrently while opening file' };
      }
    }
    if (st.size > maxBytes) {
      return { ok: false, error: `File exceeds ${formatBytes(maxBytes)} safety limit` };
    }
    const chunks = [];
    let total = 0;
    const chunkBuf = Buffer.allocUnsafe(16384);
    while (true) {
      const n = fsOps.readSync(fd, chunkBuf, 0, chunkBuf.length, null);
      if (n <= 0) break;
      total += n;
      if (total > maxBytes) {
        return { ok: false, error: `File exceeds ${formatBytes(maxBytes)} safety limit` };
      }
      chunks.push(Buffer.from(chunkBuf.subarray(0, n)));
    }
    const buf = chunks.length === 1 ? chunks[0] : Buffer.concat(chunks, total);
    return {
      ok: true,
      path: resolved,
      buf,
      mode: st.mode,
      stat: st,
      sha256: crypto.createHash('sha256').update(buf).digest('hex'),
    };
  } catch (err) {
    if (err?.code === 'ELOOP') {
      return { ok: false, error: 'Refusing to modify symlink target' };
    }
    return { ok: false, error: err?.message || String(err) };
  } finally {
    if (fd !== undefined) {
      try {
        fsOps.closeSync(fd);
      } catch {
        // Best-effort close; the read result is already decided.
      }
    }
  }
}

/**
 * Strict allowlist of built-in harness self-repair commands eligible for Tier 1 `safe-auto`.
 * Any other repair action (including external package managers such as `volta`, `npm`, `brew`,
 * `winget`, `uv`, etc.) requires explicit confirmation (`confirm-with-diff`).
 *
 * @param {{ cmd?: string, args?: string[] } | null | undefined} repairAction
 * @returns {boolean}
 */
export function isBuiltinSafeAutoRepairAction(repairAction) {
  if (!repairAction || typeof repairAction !== 'object') return false;
  const cmd = typeof repairAction.cmd === 'string' ? repairAction.cmd.trim() : '';
  if (!cmd) return false;
  const base = path.basename(cmd.replace(/\\/g, '/')).toLowerCase();
  const args = Array.isArray(repairAction.args) ? repairAction.args.map((a) => String(a)) : [];
  return (base === 'hermes' || base === 'hermes.exe') && args.length === 2 && args[0] === 'pm' && args[1] === 'repair';
}

function sameDirIdentity(a, b) {
  if (a === b) return true;
  try {
    const sa = fs.lstatSync(a, { bigint: true });
    const sb = fs.lstatSync(b, { bigint: true });
    return sa.isDirectory() && sb.isDirectory() && sa.dev === sb.dev && sa.ino === sb.ino;
  } catch {
    return false;
  }
}

function ancestorAtDepth(targetPath, depth) {
  let cur = targetPath;
  for (let i = 0; i < depth; i++) {
    cur = path.dirname(cur);
  }
  return cur;
}

/**
 * Verify that neither `targetPath` nor any ancestor between `anchorDir` and `targetPath` is a symlink/junction,
 * and that the canonical realpath stays inside `anchorDir`.
 *
 * @param {string} anchorDir
 * @param {string} targetPath
 * @param {string} [label]
 * @param {string} [platform]
 * @feature config-writes
 * @boundary Verifies that a mutation target and all ancestors inside a trusted root contain no symlinks or junctions and stay within the root realpath.
 */
export function verifyNoSymlinkedAncestors(anchorDir, targetPath, label = 'target', platform = process.platform) {
  if (!anchorDir || !targetPath) {
    return { ok: false, error: `Invalid ${label} path` };
  }
  const fsPlatform = process.platform === 'win32' ? 'win32' : platform;
  const absAnchor = path.resolve(anchorDir);
  const absTarget = path.resolve(targetPath);
  if (!isPathInsideDir(absTarget, absAnchor, fsPlatform)) {
    return { ok: false, error: `Refusing ${label} outside trusted root (${absAnchor})` };
  }
  const rel = path.relative(absAnchor, absTarget);
  const segs = rel ? rel.split(path.sep).filter(Boolean) : [];
  const targetAnchor = ancestorAtDepth(absTarget, segs.length);
  if (!sameDirIdentity(absAnchor, targetAnchor)) {
    return { ok: false, error: `Refusing ${label} outside trusted root (${absAnchor})` };
  }
  let cur = targetAnchor;
  for (const seg of segs) {
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst) {
      return { ok: false, error: `${label} path not found on disk (${cur})` };
    }
    if (lst.isSymbolicLink()) {
      return { ok: false, error: `Refusing symlinked ${label} or ancestor (${cur})` };
    }
  }
  const realAnchor = realpathSafe(absAnchor);
  const realTarget = realpathSafe(absTarget);
  if (!realAnchor || !realTarget || !isPathInsideDir(realTarget, realAnchor, fsPlatform)) {
    return { ok: false, error: `${label} realpath escapes trusted root` };
  }
  const realRel = path.relative(realAnchor, realTarget);
  const realSegs = realRel ? realRel.split(path.sep).filter(Boolean) : [];
  if (!sameDirIdentity(realAnchor, ancestorAtDepth(realTarget, realSegs.length))) {
    return { ok: false, error: `${label} realpath escapes trusted root` };
  }
  return { ok: true, realDir: realTarget, resolvedPath: absTarget };
}

/**
 * Build a redacted unified diff preview between `beforeText` and `afterText`.
 * Structurally masks sensitive config values AND redacts secrets BEFORE computing line diffs.
 *
 * @param {string} beforeText
 * @param {string} afterText
 * @param {{ filePath?: string, maxLines?: number, isToml?: boolean }} [opts]
 */
export function buildRedactedUnifiedDiff(beforeText, afterText, opts = {}) {
  const diff = computeRedactedLineDiff(beforeText, afterText, { filePath: opts.filePath, isToml: opts.isToml });
  const maxLines = Number.isFinite(opts.maxLines) && opts.maxLines > 0 ? opts.maxLines : 80;
  const rendered = renderUnifiedDiff(diff, {
    changesOnly: true,
    contextLines: 2,
    leftLabel: opts.filePath ? `a/${path.basename(opts.filePath)}` : 'before',
    rightLabel: opts.filePath ? `b/${path.basename(opts.filePath)}` : 'after',
  });
  // `stripAnsi()` removes the verbatim markers that `renderUnifiedDiff()` set, so mark the plain
  // lines again: `--ascii` previews must show `a—b`, never `a--b` (#331).
  const plainLines = (Array.isArray(rendered) ? rendered : []).map((l) => asciiVerbatim(stripAnsi(String(l))));
  const truncated = plainLines.length > maxLines || Boolean(diff?.truncated);
  const diffLines = plainLines.slice(0, maxLines);
  if (plainLines.length > maxLines) {
    diffLines.push(`... (${plainLines.length - maxLines} more diff line(s) truncated)`);
  }
  return {
    diffLines,
    diffText: diffLines.join('\n'),
    truncated,
    stats: diff?.stats || { added: 0, removed: 0, unchanged: 0 },
  };
}

export function isWorkspaceScopedItem(item) {
  if (!item || typeof item !== 'object') return false;
  const scopes = [item.scope, item.hook?.scope, item.configResult?.scope];
  return scopes.some((s) => typeof s === 'string' && /^(?:workspace|project)$/i.test(s.trim()));
}

export function mergeExtraAllowedRoots(existing, ...anchors) {
  const out = [];
  const seen = new Set();
  for (const r of [...(Array.isArray(existing) ? existing : []), ...anchors]) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const abs = path.resolve(r.trim());
    const key = normalizeFsPath(abs);
    if (!seen.has(key)) {
      seen.add(key);
      out.push(abs);
    }
  }
  return out;
}

export function collectBatchKeepSnapshotIds(opts = {}) {
  const ids = new Set();
  if (Array.isArray(opts.keepSnapshotIds)) {
    for (const id of opts.keepSnapshotIds) if (typeof id === 'string' && id) ids.add(id);
  }
  const batchIds = opts.batches?.keepSnapshotIds;
  if (batchIds instanceof Set || Array.isArray(batchIds)) {
    for (const id of batchIds) if (typeof id === 'string' && id) ids.add(id);
  }
  return [...ids];
}

/**
 * Execute pre-mutation backup and strictly verify completeness before destructive changes.
 * Aborts if backup fails, lacks a snapshot ID, skips any unexpected target asset, or omits requested files.
 *
 * @param {string} actionName
 * @param {string[]} targetPaths
 * @param {any} [opts]
 */
export async function invokeBackupStrict(actionName, targetPaths, opts = {}) {
  const shared = opts.batches?.sharedBatchBackup;
  if (
    shared?.ok &&
    shared.backupId &&
    !opts.expectedCreation &&
    Array.isArray(targetPaths) &&
    targetPaths.length > 0 &&
    shared.capturedPaths instanceof Set
  ) {
    const captured = shared.capturedPaths;
    if (!(shared.touchedPaths instanceof Set)) shared.touchedPaths = new Set();
    const touched = shared.touchedPaths;
    const requestedNorms = [];
    const allCovered = targetPaths.every((tp) => {
      const abs = path.resolve(tp);
      const norm = normalizeFsPath(abs);
      requestedNorms.push(norm);
      if (touched.has(norm)) return false;
      const lst = lstatSafe(abs);
      if (lst?.isDirectory()) {
        for (const t of touched) {
          if (t === norm || t.startsWith(norm + path.sep)) return false;
        }
        for (const cp of captured) {
          if (cp === norm || cp.startsWith(norm + path.sep)) return true;
        }
        return false;
      }
      return captured.has(norm);
    });
    if (allCovered) {
      for (const n of requestedNorms) touched.add(n);
      return {
        ok: true,
        backupId: shared.backupId,
        snapshot: shared.snapshot || null,
        reusedBatchBackup: true,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: null,
      };
    }
  }
  const usingCustomMock = typeof opts.createBackup === 'function';
  let fn = opts.createBackup;
  if (!usingCustomMock) {
    const backupMod = await loadLazyMod('backup', BACKUP_MOD_URL);
    // Async: waiting on the store lock must not block the TUI's own background backup.
    fn = backupMod.createPreMutationBackupAsync;
  }
  const stopAtStoreCap = opts.stopAtStoreCap === true;
  const extraAllowedRoots = mergeExtraAllowedRoots(opts.extraAllowedRoots);
  const keepSnapshotIds = collectBatchKeepSnapshotIds(opts);
  const backupCallOpts = {
    note: opts.note || `Before ${actionName}`,
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(extraAllowedRoots.length > 0 ? { extraAllowedRoots } : {}),
    ...(Number.isFinite(Number(opts.maxStoreBytes)) && Number(opts.maxStoreBytes) > 0
      ? { maxStoreBytes: Math.floor(Number(opts.maxStoreBytes)) }
      : {}),
    ...(Number.isFinite(Number(opts.maxSnapshotCompressedBytes)) && Number(opts.maxSnapshotCompressedBytes) > 0
      ? { maxSnapshotCompressedBytes: Math.floor(Number(opts.maxSnapshotCompressedBytes)) }
      : {}),
    ...(stopAtStoreCap ? { stopAtStoreCap: true } : {}),
    ...(opts.fileTargets ? { fileTargets: opts.fileTargets, requireComplete: opts.requireComplete === true } : {}),
    ...(opts.expectedCreation ? { expectedCreation: opts.expectedCreation } : {}),
    ...(opts.expectedFileIds ? { expectedFileIds: opts.expectedFileIds } : {}),
    ...(keepSnapshotIds.length > 0 ? { keepSnapshotIds } : {}),
  };
  try {
    const res = await Promise.resolve(fn(actionName, targetPaths, backupCallOpts));
    if (!res?.ok) {
      return {
        ok: false,
        backupId: null,
        snapshot: null,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: res?.error || 'Pre-mutation backup failed to create a snapshot',
      };
    }

    if (stopAtStoreCap && !res.snapshot && res.storeCapExhausted) {
      const skippedAll = Array.isArray(res.skipped) ? res.skipped : [];
      const unexpectedSkipped = skippedAll.filter((s) => s?.reason !== 'store-cap');
      if (unexpectedSkipped.length > 0) {
        return {
          ok: false,
          backupId: null,
          snapshot: null,
          storeCapExhausted: true,
          storeCapSkipped: [],
          error: `Pre-mutation backup skipped ${unexpectedSkipped.length} asset(s) (incomplete backup)`,
        };
      }
      return {
        ok: true,
        backupId: null,
        snapshot: null,
        storeCapExhausted: true,
        storeCapSkipped: skippedAll,
        error: null,
      };
    }

    const backupId = res.snapshot?.id ? String(res.snapshot.id) : null;
    if (backupId && opts.batches?.keepSnapshotIds instanceof Set) {
      opts.batches.keepSnapshotIds.add(backupId);
    }
    if (!backupId) {
      return {
        ok: false,
        backupId: null,
        snapshot: null,
        storeCapExhausted: false,
        storeCapSkipped: [],
        error: res?.error || 'Pre-mutation backup failed to create a snapshot',
      };
    }
    const skipped = Array.isArray(res.snapshot?.skipped) ? res.snapshot.skipped : [];
    const storeCapSkipped = stopAtStoreCap ? skipped.filter((s) => s?.reason === 'store-cap') : [];
    const unexpectedSkipped = stopAtStoreCap ? skipped.filter((s) => s?.reason !== 'store-cap') : skipped;
    if (unexpectedSkipped.length > 0) {
      return {
        ok: false,
        backupId,
        snapshot: res.snapshot || null,
        storeCapExhausted: Boolean(res.storeCapExhausted),
        storeCapSkipped,
        error: `Pre-mutation backup skipped ${unexpectedSkipped.length} asset(s) (incomplete backup)`,
      };
    }
    // For real backup store runs, verify every requested file/dir target is actually represented in entries (or store-cap skipped when stopAtStoreCap)
    if (!usingCustomMock && Array.isArray(res.snapshot?.entries)) {
      const capturedPaths = new Set(
        res.snapshot.entries
          .filter((e) => typeof e?.path === 'string')
          .map((e) => normalizeFsPath(path.resolve(e.path)))
      );
      const storeCapKeys = new Set(
        storeCapSkipped
          .filter((s) => typeof s?.path === 'string')
          .map((s) => normalizeFsPath(path.resolve(s.path)))
      );
      for (const tp of targetPaths) {
        const abs = path.resolve(tp);
        const norm = normalizeFsPath(abs);
        if (storeCapKeys.has(norm)) continue;
        const lst = lstatSafe(abs);
        if (lst?.isDirectory()) {
          const hasAnyUnder = [...capturedPaths].some((cp) => cp === norm || cp.startsWith(norm + path.sep));
          if (!hasAnyUnder) {
            return { ok: false, backupId, error: `Backup snapshot did not capture directory ${abs}` };
          }
        } else if (!capturedPaths.has(norm)) {
          return { ok: false, backupId, error: `Backup snapshot did not capture file ${abs}` };
        }
      }
    }
    return {
      ok: true,
      backupId,
      snapshot: res.snapshot || null,
      storeCapExhausted: Boolean(res.storeCapExhausted || storeCapSkipped.length > 0),
      storeCapSkipped,
      error: null,
    };
  } catch (err) {
    return {
      ok: false,
      backupId: null,
      snapshot: null,
      storeCapExhausted: false,
      storeCapSkipped: [],
      error: err?.message || String(err),
    };
  }
}
