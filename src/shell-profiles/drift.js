// Backup drift and redacted diff for shell profiles. Compares the live file with the newest backup
// snapshot that recorded it. Every text that leaves this module has passed `maskShellSecrets`.

import path from 'node:path';
import {
  listBackupSnapshots,
  getBackupSnapshot,
  readBackupEntryBytes,
} from '../backup.js';
import { decodeBackupTextBuffer } from '../backup-catalog-helpers.js';
import { computeLineDiff, renderUnifiedDiff } from '../diff.js';
import { maskShellSecrets } from './mask.js';
import { readShellProfileBytes, sha256Hex } from './scan.js';

const MAX_SNAPSHOTS_SCANNED = 30;

/** @typedef {'in-sync'|'changed'|'not-backed-up'|'missing'|'none'|'unknown'} DriftStatus */

/** Path key matching how backup records paths (case-insensitive only on Windows). */
function pathKey(p) {
  const abs = process.platform === 'win32' ? path.win32.resolve(String(p)) : path.resolve(String(p));
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

/**
 * Lazy lookup of the newest snapshot that recorded a file. Manifests are read newest-first, once.
 *
 * @param {Record<string, any>} [backupOpts] passed to the backup API (`configDir`, `backupDir`, `homeDir`)
 */
export function createSnapshotLookup(backupOpts = {}) {
  /** @type {{ id: string, createdAt: string, entries: Map<string, any>, links: Map<string, any> }[] | null} */
  let loaded = null;
  let listError = null;
  const ensure = () => {
    if (loaded) return loaded;
    loaded = [];
    const listed = listBackupSnapshots(backupOpts);
    if (!listed?.ok) {
      listError = String(listed?.error || 'backup store unreadable');
      return loaded;
    }
    const newestFirst = [...listed.snapshots]
      .sort((a, b) => String(b.createdAt).localeCompare(String(a.createdAt)))
      .slice(0, MAX_SNAPSHOTS_SCANNED);
    for (const s of newestFirst) {
      const got = getBackupSnapshot(s.id, backupOpts);
      if (!got?.ok) continue;
      const entries = new Map();
      const links = new Map();
      for (const e of got.snapshot.entries || []) {
        if (e?.kind === 'file' && typeof e.path === 'string') entries.set(pathKey(e.path), e);
        else if (e?.kind === 'symlink' && typeof e.path === 'string' && typeof e.symlinkTarget === 'string') links.set(pathKey(e.path), e);
      }
      loaded.push({ id: s.id, createdAt: s.createdAt, entries, links });
    }
    return loaded;
  };
  const resolveEntryInSnapshot = (s, startKey) => {
    let curKey = startKey;
    for (let hop = 0; hop < 8; hop += 1) {
      const entry = s.entries.get(curKey);
      if (entry) return entry;
      const link = s.links.get(curKey);
      if (!link) return null;
      // Prefer the physical target recorded in the snapshot at capture time (never follow live disk symlinks).
      if (typeof link.resolvedTarget === 'string' && link.resolvedTarget) {
        const recorded = s.entries.get(pathKey(link.resolvedTarget));
        if (recorded) return recorded;
      }
      const nextPath = path.resolve(path.dirname(link.path), link.symlinkTarget);
      const nextKey = pathKey(nextPath);
      if (nextKey === curKey) return null;
      curKey = nextKey;
    }
    return null;
  };
  return {
    /** @returns {{ error: string | null, snapshotId?: string, createdAt?: string, entry?: any }} */
    find(filePath) {
      const snaps = ensure();
      if (listError) return { error: listError };
      const key = pathKey(filePath);
      for (const s of snaps) {
        const entry = resolveEntryInSnapshot(s, key);
        if (entry) return { error: null, snapshotId: s.id, createdAt: s.createdAt, entry };
      }
      return { error: null };
    },
  };
}

/**
 * Add `drift` to each profile.
 *
 * @template {{ path: string, exists: boolean, readable: boolean }} P
 * @param {P[]} profiles
 * @param {Record<string, any>} [backupOpts]
 * @returns {(P & { drift: { status: string, snapshotId?: string | null, snapshotAt?: string | null, error?: string } })[]}
 */
export function attachShellProfileDrift(profiles, backupOpts = {}) {
  const lookup = createSnapshotLookup(backupOpts);
  return profiles.map((profile) => ({ ...profile, drift: computeDrift(profile, lookup) }));
}

function computeDrift(profile, lookup) {
  let found;
  try {
    found = lookup.find(profile.path);
  } catch (err) {
    return { status: 'unknown', snapshotId: null, snapshotAt: null, error: String(err?.code || 'backup lookup failed') };
  }
  if (found.error) return { status: 'unknown', snapshotId: null, snapshotAt: null, error: found.error };
  if (!found.entry) {
    return { status: profile.exists ? 'not-backed-up' : 'none', snapshotId: null, snapshotAt: null };
  }
  const ref = { snapshotId: found.snapshotId ?? null, snapshotAt: found.createdAt ?? null };
  if (!profile.exists) return { status: 'missing', ...ref };
  if (!profile.readable) return { status: 'unknown', ...ref, error: 'profile unreadable' };
  const live = readShellProfileBytes(profile.path);
  if (!live.ok || live.truncated) return { status: 'unknown', ...ref, error: live.ok ? 'profile too large' : live.error };
  return { status: sha256Hex(live.buffer) === found.entry.sha256 ? 'in-sync' : 'changed', ...ref };
}

/** One-word drift label for lists. */
export function driftLabel(status) {
  switch (status) {
    case 'in-sync': return 'in sync';
    case 'changed': return 'changed';
    case 'missing': return 'deleted';
    case 'not-backed-up': return 'not backed up';
    case 'none': return '—';
    default: return 'unknown';
  }
}

/**
 * Redacted unified diff of the newest backup of a profile against the live file.
 *
 * @param {{ path: string, name: string, exists: boolean }} profile
 * @param {Record<string, any>} [backupOpts]
 * @param {{ contextLines?: number, width?: number }} [renderOpts]
 * @returns {{ ok: boolean, status?: string, snapshotId?: string, snapshotAt?: string | null, identical?: boolean, lines?: string[], code?: string, error?: string }}
 */
export function diffShellProfile(profile, backupOpts = {}, renderOpts = {}) {
  const found = createSnapshotLookup(backupOpts).find(profile.path);
  if (found.error) return { ok: false, code: 'EBACKUP', error: found.error };
  if (!found.entry || !found.snapshotId) {
    return { ok: false, code: 'ENOBACKUP', error: `No backup snapshot contains ${profile.name}. Run \`hm backup create\` after adding it to your backup targets.` };
  }
  const saved = readBackupEntryBytes(found.snapshotId, found.entry.path || profile.path, backupOpts);
  if (!saved.ok) return { ok: false, code: saved.code, error: saved.error };
  let liveText = '';
  let liveHash = null;
  if (profile.exists) {
    const live = readShellProfileBytes(profile.path);
    if (!live.ok) return { ok: false, code: live.code, error: `Cannot read ${profile.name}: ${live.error}` };
    liveText = decodeBackupTextBuffer(live.buffer, profile.path, 'shell-profile', { partial: Boolean(live.truncated) }).text;
    liveHash = live.truncated ? null : sha256Hex(live.buffer);
  }
  const leftText = maskShellSecrets(decodeBackupTextBuffer(saved.buffer, found.entry.path || profile.path, 'shell-profile').text);
  const rightText = maskShellSecrets(liveText);
  const diff = computeLineDiff(leftText, rightText, { contextLines: renderOpts.contextLines ?? 3 });
  const lines = renderUnifiedDiff(diff, {
    leftLabel: `backup:${found.snapshotId} (${profile.name})`,
    rightLabel: profile.exists ? `live (${profile.name})` : `live (missing: ${profile.name})`,
    changesOnly: true,
    width: renderOpts.width,
  });
  const rawIdentical = liveHash !== null && liveHash === found.entry.sha256;
  if (diff.identical && !rawIdentical) {
    lines.push(' [modified: differences exist only in masked secret values]');
  }
  return {
    ok: true,
    status: !profile.exists ? 'missing' : rawIdentical ? 'in-sync' : 'changed',
    snapshotId: found.snapshotId,
    snapshotAt: found.createdAt ?? null,
    identical: Boolean(diff.identical) && rawIdentical,
    lines,
  };
}
