// Read-only MCP backup explorer tool handlers (#646): `hm_backup_log` and `against` on `hm_backup_diff`.

import { buildBackupLogAsync, diffSnapshotsAsync, resolvePathSelector } from './backup-catalog.js';
import { getBackupSnapshotAsync } from './backup.js';

const DEFAULT_LOG_LIMIT = 50;
const MAX_LOG_LIMIT = 500;
const MAX_LOG_FILES_PER_ENTRY = 50;
const SAFE_REF_RE = /^(?:prev|previous|head|latest|(?:head)?~\d+|[0-9A-Za-z][0-9A-Za-z_-]{3,127})$/i;

/**
 * Validate a snapshot ref / id for MCP arguments (rejects traversal, whitespace, or control chars).
 *
 * @param {string} raw
 * @param {any} backupMod
 * @param {boolean} allowNamedRefs
 * @returns {boolean}
 */
function isSafeMcpSnapshotRef(raw, backupMod, allowNamedRefs) {
  if (!raw || raw.includes('..') || raw.includes('/') || raw.includes('\\') || raw.includes('\0')) return false;
  if (typeof backupMod?.isValidSnapshotId === 'function' && backupMod.isValidSnapshotId(raw)) return true;
  if (allowNamedRefs && SAFE_REF_RE.test(raw)) return true;
  return false;
}

/**
 * Resolve read-only backup directory option matching `hm_backups_list` / `hm_backup_diff`.
 *
 * @param {any} ctx
 * @param {any} backupMod
 * @returns {Promise<{ legacyDir: string | null, storeOpts: Record<string, any> }>}
 */
async function resolveMcpBackupStoreOpts(ctx, backupMod) {
  const legacyDir = await ctx.resolveReadOnlyBackupDir(backupMod);
  if (legacyDir) return { legacyDir, storeOpts: { backupDir: legacyDir } };
  if (typeof backupMod?.getBackupStoreDir === 'function') {
    const dir = backupMod.getBackupStoreDir();
    if (typeof dir === 'string' && dir.trim()) return { legacyDir: null, storeOpts: { backupDir: dir } };
  }
  return { legacyDir: null, storeOpts: {} };
}

/**
 * Handler for `hm_backup_diff` with optional `against` parameter (`"live"`, `"prev"`, or snapshot id/ref).
 *
 * @param {any} ctx
 * @param {Record<string, any>} args
 * @param {{ signal?: AbortSignal | null }} callCtx
 * @param {{ projectBackupDiff: Function, defaultMaxLines: number, maxDiffLines: number }} helpers
 */
export async function handleMcpBackupDiff(ctx, args, { signal } = {}, { projectBackupDiff, defaultMaxLines, maxDiffLines }) {
  const backupMod = await ctx.loadSiblingModule('backup');
  const id = typeof args.id === 'string' ? args.id.trim() : '';
  const hasAgainst = typeof args.against === 'string';
  const againstRaw = hasAgainst ? args.against.trim() : '';
  if (hasAgainst && !againstRaw) {
    throw new Error('Option "against" must not be blank.');
  }
  const isLive = !hasAgainst || againstRaw.toLowerCase() === 'live';

  if (!id || !isSafeMcpSnapshotRef(id, backupMod, !isLive)) {
    throw new Error('Option "id" must be a snapshot id from hm_backups_list.');
  }
  const targetPath = typeof args.path === 'string' ? args.path : null;
  if (targetPath !== null && !targetPath.trim()) {
    throw new Error('Option "path" must not be blank.');
  }

  const maxLines = Math.min(typeof args.maxLines === 'number' ? args.maxLines : defaultMaxLines, maxDiffLines);
  const { legacyDir, storeOpts } = await resolveMcpBackupStoreOpts(ctx, backupMod);

  if (isLive) {
    let liveTargetPath = targetPath;
    if (liveTargetPath && (/^\$profile$/i.test(liveTargetPath.trim()) || liveTargetPath.trim().startsWith('~/') || liveTargetPath.trim().startsWith('~\\'))) {
      const snapRes = await getBackupSnapshotAsync(id, storeOpts);
      if (snapRes?.ok && snapRes.snapshot) {
        const matched = resolvePathSelector(liveTargetPath, snapRes.snapshot.entries || []);
        if (matched.ok && matched.entries.length === 1) liveTargetPath = matched.entries[0].path;
      }
    }
    const res = await backupMod.diffBackupSnapshotAsync(id, liveTargetPath, {
      signal,
      lockless: true,
      ...(legacyDir ? { backupDir: legacyDir } : {}),
    });
    if (!res?.ok) throw new Error(res?.error || 'Failed to diff the backup snapshot.');
    return { ...projectBackupDiff(res, maxLines), mode: 'snapshot-to-live', against: 'live', legacyStore: Boolean(legacyDir) };
  }

  if (!isSafeMcpSnapshotRef(againstRaw, backupMod, true)) {
    throw new Error('Option "against" must be a snapshot id, "prev", or "live".');
  }

  const res = await diffSnapshotsAsync(againstRaw, id, {
    ...storeOpts,
    ...(targetPath ? { path: targetPath } : {}),
    signal,
  });
  if (!res?.ok) throw new Error(res?.error || 'Failed to diff the backup snapshots.');
  return {
    ...projectBackupDiff(res, maxLines),
    mode: 'snapshot-to-snapshot',
    against: res.fromSnapshotId ?? 'empty',
    fromSnapshotId: res.fromSnapshotId ?? null,
    toSnapshotId: res.toSnapshotId ?? id,
    summary: res.summary,
    legacyStore: Boolean(legacyDir),
  };
}

/**
 * Handler for strictly read-only `hm_backup_log`.
 *
 * @param {any} ctx
 * @param {Record<string, any>} args
 * @param {{ signal?: AbortSignal | null }} callCtx
 */
export async function handleMcpBackupLog(ctx, args, { signal } = {}) {
  const backupMod = await ctx.loadSiblingModule('backup');
  const targetPath = typeof args.path === 'string' ? args.path : null;
  if (targetPath !== null && !targetPath.trim()) throw new Error('Option "path" must not be blank.');
  const harness = typeof args.harness === 'string' ? args.harness.trim() : null;
  if (typeof args.harness === 'string' && !harness) throw new Error('Option "harness" must not be blank.');
  const trigger = typeof args.trigger === 'string' ? args.trigger.trim() : null;
  if (typeof args.trigger === 'string' && !trigger) throw new Error('Option "trigger" must not be blank.');
  const limit =
    typeof args.limit === 'number' && Number.isInteger(args.limit) && args.limit > 0
      ? Math.min(args.limit, MAX_LOG_LIMIT)
      : DEFAULT_LOG_LIMIT;

  const { legacyDir, storeOpts } = await resolveMcpBackupStoreOpts(ctx, backupMod);
  const res = await buildBackupLogAsync({
    ...storeOpts,
    ...(targetPath ? { path: targetPath.trim() } : {}),
    ...(harness ? { harness } : {}),
    ...(trigger ? { trigger } : {}),
    limit,
    signal,
  });
  if (!res?.ok) throw new Error(res?.error || 'Failed to read backup log.');

  if (res.mode === 'path') {
    const revisions = (Array.isArray(res.revisions) ? res.revisions : []).map((r) => ({
      snapshotId: r.snapshotId,
      createdAt: r.createdAt ?? null,
      trigger: r.trigger ?? null,
      note: r.note ?? '',
      pinned: Boolean(r.pinned),
      path: r.path,
      kind: r.kind,
      status: r.status,
      sha256Prefix: typeof r.sha256 === 'string' ? r.sha256.slice(0, 12) : null,
      sizeBytes: r.sizeBytes ?? 0,
      sizeDelta: r.sizeDelta ?? 0,
      category: r.category,
      harness: r.harness,
      previousSnapshotId: r.previousSnapshotId ?? null,
    }));
    return {
      ok: true,
      mode: 'path',
      query: res.query,
      path: res.path,
      totalRevisions: res.totalRevisions ?? revisions.length,
      returnedCount: revisions.length,
      truncated: Boolean(res.truncated),
      revisions,
      ...(res.incomplete ? { incomplete: true, unreadableSnapshots: res.unreadableSnapshots || [] } : {}),
      legacyStore: Boolean(legacyDir),
    };
  }

  const entries = (Array.isArray(res.entries) ? res.entries : []).map((e) => {
    const changed = Array.isArray(e.changedFiles) ? e.changedFiles : [];
    return {
      id: e.id,
      createdAt: e.createdAt ?? null,
      trigger: e.trigger ?? null,
      note: e.note ?? '',
      pinned: Boolean(e.pinned),
      entryCount: e.entryCount ?? 0,
      totalSizeBytes: e.totalSizeBytes ?? 0,
      previousSnapshotId: e.previousSnapshotId ?? null,
      delta: e.delta,
      categories: Array.isArray(e.categories) ? e.categories : [],
      hasShellProfile: Boolean(e.hasShellProfile),
      hasShellProfileChanges: Boolean(e.hasShellProfileChanges),
      changedFileCount: changed.length,
      changedFilesTruncated: changed.length > MAX_LOG_FILES_PER_ENTRY,
      changedFiles: changed.slice(0, MAX_LOG_FILES_PER_ENTRY),
    };
  });
  return {
    ok: true,
    mode: 'timeline',
    totalSnapshots: res.totalSnapshots ?? entries.length,
    returnedSnapshots: entries.length,
    truncated: Boolean(res.truncated),
    entries,
    ...(res.incomplete ? { incomplete: true, unreadableSnapshots: res.unreadableSnapshots || [] } : {}),
    legacyStore: Boolean(legacyDir),
  };
}
