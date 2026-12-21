// Automatic change-detected & pre-mutation backups (Issue #259). Restore is never automatic.
import { withMutationApproval } from './mutation-approval.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  computeBackupScope,
  computeCompatibleBackupScopes,
  createPreMutationBackup,
  createPreMutationBackupAsync,
  discoverBackupTargetsDetailed,
  discoverBackupTargetsDetailedAsync,
  getBackupStoreDir,
  isBinaryBuffer,
  isCapturableLink,
  createLocalAncestryCheck,
  isProtectedBackupAuthPath,
  localCodexHome,
  MAX_AUTO_SNAPSHOT_ENTRIES,
  MAX_FILE_BYTES,
  MAX_SKILL_DIR_BYTES,
  MAX_STORE_BYTES,
  resolveBackupPolicy,
  tryWithBackupStoreLock,
} from './backup.js';
import { CAPTURE_FAILURE_REASONS as CAPTURE_FAILURES, DESIGNED_EXCLUSION_REASONS as DESIGNED_EXCLUSIONS, HARNESS_PATH_SEGMENTS } from './backup-policy.js';
import { isBinaryBufferForBackup } from './backup-catalog-helpers.js';
import { getConfigPath, loadConfigStrict } from './config.js';
import { isMissingPathError, writeFileAtomic } from './fs-safe.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';
import { removeCheckedArtifacts, treeIdentity } from './checked-removal.js';
import { createDestructiveGate } from './destructive-gate.js';
import { missingPinned } from './backup-created-file.js';

export { removeCheckedArtifacts, removeListedTree, treeIdentity } from './checked-removal.js';
export { createDestructiveGate } from './destructive-gate.js';

const STATE_FILE = 'auto-state.json';
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_SCOPES = 8;
/** Profiles past `MAX_SCOPES` keep only their cooldown metadata, which is tiny. */
const MAX_COOLDOWNS = 256;
const HOUR_MS = 3_600_000;
/** A leftover tree about to be deleted must not crowd real snapshots out of the store. */
const MAX_CLEAN_SNAPSHOT_BYTES = 5 * 1024 * 1024;
/** How long a synchronous pre-mutation backup waits for a store lock that another backup holds. */
const SYNC_LOCK_WAIT_MS = 1500;
/** Raw bytes one scan may hash; text compresses well, so this is above the compressed store cap. */
const MAX_SCAN_BYTES = 4 * MAX_STORE_BYTES;

/** Profiles can share one store (`HM_BACKUP_DIR`), so state is keyed by what each one watches. */
export function stateScope(opts = {}) {
  return computeBackupScope(opts);
}

function configOpts(opts) {
  return opts.configDir ? { configDir: opts.configDir } : {};
}

/** One descriptor for the type check, size check, and read: the path may be swapped at any time. */
function readStateText(file) {
  const fd = fs.openSync(file, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
  try {
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_STATE_BYTES) return null;
    const buf = Buffer.alloc(st.size);
    let length = 0;
    while (length < buf.length) {
      const bytesRead = fs.readSync(fd, buf, length, buf.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    return buf.subarray(0, length).toString('utf8');
  } finally {
    fs.closeSync(fd);
  }
}

function readScopes(storeDir) {
  try {
    const file = path.join(storeDir, STATE_FILE);
    // Windows has no O_NOFOLLOW.
    if (fs.lstatSync(file).isSymbolicLink()) return {};
    const scopes = JSON.parse(readStateText(file) ?? '{}')?.scopes || {};
    for (const state of Object.values(scopes)) {
      // Valid JSON can still be nonsense: a bad cache is a miss, never an error.
      // An empty signature would match forever, so it is a cache miss too.
      const ok = Array.isArray(state?.signature) && state.signature.length > 0 && state.signature.every(
        // Checked before any stat: an unreachable share would block TUI input.
        (t) => Array.isArray(t) && typeof t[0] === 'string' && path.isAbsolute(t[0]) && !isRemoteOrWslUncPath(t[0])
      );
      if (state && !ok) state.signature = null;
    }
    return scopes;
  } catch {
    return {};
  }
}

/**
 * Keep the file under the read limit, dropping the least useful data first: other profiles' caches,
 * then this one's hashes (its signature still answers "unchanged"), then the signature. A `null`
 * signature means "rescan", never "unchanged".
 */
function writeState(storeDir, scope, next) {
  const { [scope]: _previous, ...others } = readScopes(storeDir);
  const bare = (/** @type {any[]} */ [key, value]) => [key, { ...value, hashes: {}, signature: null }];
  const entries = [[scope, next], ...Object.entries(others)]
    .slice(0, MAX_COOLDOWNS)
    .map((entry, i) => (i < MAX_SCOPES ? entry : bare(entry)));
  const variants = [
    () => entries,
    () => [entries[0], ...entries.slice(1).map(bare)],
    () => [[scope, { ...next, hashes: {} }], ...entries.slice(1).map(bare)],
    () => entries.map(bare),
  ];
  let payload = '';
  for (const variant of variants) {
    payload = JSON.stringify({ scopes: Object.fromEntries(variant()) }) + '\n';
    if (Buffer.byteLength(payload) <= MAX_STATE_BYTES) break;
  }
  writeFileAtomic(path.join(storeDir, STATE_FILE), payload, { mode: 0o600, mkdir: false, tmpPrefix: '.hm-tmp' });
}

/**
 * `[path, size, mtimeMs, identity]`; a missing path is `[path, -1, 0, '']`. Directory sizes are
 * ignored. Inode and change time catch replacements that preserve size and mtime.
 */
function statSignature(p) {
  try {
    const st = fs.lstatSync(p, { throwIfNoEntry: false });
    if (st) return [p, st.isDirectory() ? 0 : st.size, st.mtimeMs, `${st.ino}:${st.ctimeMs}`];
  } catch (err) {
    // #557: an unreadable path (EACCES, EIO, ...) gets its own signature, so it never passes for
    // "missing" or "unchanged"; the backup pass it triggers records the real error.
    if (!isMissingPathError(err)) return [p, -1, 0, `error:${err?.code || 'EIO'}`];
  }
  return [p, -1, 0, ''];
}

const sameStat = (a, b) => a[1] === b[1] && a[2] === b[2] && a[3] === b[3];

/** Yields between batches so a large tree never stalls TUI input. */
async function signatureUnchanged(signature, signal) {
  const isReachable = createLocalAncestryCheck();
  for (let i = 0; i < signature.length; i++) {
    if (i > 0 && i % 500 === 0) {
      await new Promise((resolve) => setImmediate(resolve));
      if (signal?.aborted) return false;
    }
    // A parent may have become a link to a share since the last scan: rescan, which skips it.
    if (!isReachable(signature[i][0])) return false;
    if (!sameStat(statSignature(signature[i][0]), signature[i])) return false;
  }
  return true;
}

/** Retention may have removed the snapshot the cache describes; then nothing is "unchanged". */
function snapshotStillStored(storeDir, state) {
  return !state?.snapshotId || fs.existsSync(path.join(storeDir, 'snapshots', `${state.snapshotId}.json`));
}

function captureWarning(skipped, retentionWarning, codexHome = null) {
  // An active Codex profile outside the allowed roots stays excluded, but never silently.
  const dropped = (skipped || []).filter(
    (s) =>
      CAPTURE_FAILURES.has(s.reason) ||
      (s.reason === 'outside-root' && codexHome !== null && String(s.path).startsWith(codexHome))
  );
  const parts = [
    ...(dropped.length > 0
      ? [`Automatic backup is partial: ${dropped.length} item(s) not captured (${dropped[0].reason}: ${dropped[0].path})`]
      : []),
    ...(retentionWarning ? [`Backup retention: ${retentionWarning}`] : []),
  ];
  return parts.length > 0 ? { warning: parts.join('; ') } : {};
}

/** `isLink` is the scan's `lstat` verdict: a link is never opened, even if `readlink` fails on it. */
async function hashFile(p, chunk, isLink, category = null) {
  let handle;
  try {
    if (isLink) return `link:${fs.readlinkSync(p)}`;
    handle = await fs.promises.open(
      p,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0)
    );
    const st = await handle.stat();
    // Content the snapshot would skip has a constant marker: changing it is nothing to back up.
    if (!st.isFile() || st.size > MAX_FILE_BYTES) return 'skip:oversized';
    // Bounded: the file may grow after the size check.
    const hash = crypto.createHash('sha256');
    let length = 0;
    while (length <= MAX_FILE_BYTES) {
      const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
      if (bytesRead === 0) return hash.digest('hex');
      if (length === 0 && isBinaryBufferForBackup(chunk.subarray(0, bytesRead), isBinaryBuffer, p, category, { partial: true })) return 'skip:binary';
      length += bytesRead;
      hash.update(chunk.subarray(0, bytesRead));
    }
    return 'skip:oversized';
  } catch (err) {
    return `error:${err?.code || 'EIO'}`;
  } finally {
    await handle?.close().catch(() => {});
  }
}

/** Forget cached results for unread files so the next check tries them again. */
function markPending(scan, paths) {
  for (const p of paths) delete scan.hashes[p];
  const pending = [...paths].map((p) => [p, -2, 0, '']);
  scan.signature = [...scan.signature.filter((sig) => !paths.has(sig[0])), ...pending];
}

/** Discover watched files, reusing cached hashes for files whose `(size, mtimeMs)` did not move. */
async function scanWatched(opts, state) {
  // Stat each path when discovery first reaches it (before a directory is read), so anything that
  // changes mid-scan differs at the next check. Includes every directory walked, even empty ones.
  const watched = new Map();
  const watch = (p) => {
    if (!watched.has(p)) watched.set(p, statSignature(p));
    return watched.get(p);
  };
  const { targets, skipped } = await discoverBackupTargetsDetailedAsync({ ...opts, onCandidate: watch });
  const unreadable = skipped.filter((s) => s.reason === 'read-error');
  const cached = state?.hashes || {};
  const hashes = {};
  const chunk = Buffer.alloc(64 * 1024); // reused: files are hashed one at a time
  const tree = crypto.createHash('sha256');
  const homeDir = path.resolve(opts.homeDir || os.homedir());
  const policyCapBytes = resolveBackupPolicy(opts).maxStoreBytes;
  const maxScanBytes = opts.maxScanBytes ?? Math.max(MAX_SCAN_BYTES, 4 * policyCapBytes);
  const groupBytes = new Map();
  const maxEntries = Number.isFinite(Number(opts.maxSnapshotEntries)) && Number(opts.maxSnapshotEntries) >= 1 ? Math.floor(Number(opts.maxSnapshotEntries)) : MAX_AUTO_SNAPSHOT_ENTRIES;
  let scannedBytes = 0, captured = 0, entryCap = 0;
  const treeParts = [];
  for (const { path: file, groupDir, category, shellProfile } of targets) {
    if (opts.signal?.aborted) return null;
    const sig = watch(file);
    const entry = Object.hasOwn(cached, file) ? cached[file] : null;
    // A damaged cache entry is hashed again rather than trusted (or spread, which would throw).
    const prev = Array.isArray(entry) && typeof entry[3] === 'string' ? entry : null;
    const size = Math.max(sig[1], 0);
    const used = groupBytes.get(groupDir) || 0;
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    // Capture stores a link without charging its bytes.
    const readable = !stat?.isSymbolicLink() && size <= MAX_FILE_BYTES;
    let hash;
    if (captured >= maxEntries || (groupDir && readable && used + size > MAX_SKILL_DIR_BYTES)) {
      if (captured >= maxEntries) entryCap = maxEntries;
      hash = 'skip:cap'; // capture omits it too
    } else if (readable && scannedBytes + size > maxScanBytes) {
      hash = `stat:${sig[1]}:${sig[2]}:${sig[3]}`; // not read, but a change is still noticed
    } else {
      const reusable = prev && sameStat([file, ...prev], sig) && !/^(skip:cap$|stat:)/.test(prev[3]);
      hash = reusable ? prev[3] : await hashFile(file, chunk, stat?.isSymbolicLink() === true, shellProfile ? 'shell-profile' : category || null);
      const refusedLink = hash.startsWith('link:') && !isCapturableLink(file, hash.slice(5), opts);
      // Never stored, so retargeting it is nothing to back up.
      if (refusedLink) hash = 'skip:link';
      if (!/^(skip|error):/.test(hash)) {
        captured += 1;
        if (!hash.startsWith('link:')) {
          scannedBytes += size;
          if (groupDir) groupBytes.set(groupDir, used + size);
        }
      }
    }
    hashes[file] = [sig[1], sig[2], sig[3], hash];
    // Restore applies permission bits, so a mode-only change needs a snapshot too.
    const mode = stat?.mode ?? 0;
    // Skipped assets are not restorable content: they stay in the stat cache only.
    if (!String(hash).startsWith('skip:')) treeParts.push([file, `${file}\0${hash}\0${mode & 0o777}\0`]);
    // Parent directories reveal newly added files. $HOME itself churns too often to watch.
    const parent = path.dirname(file);
    if (parent !== homeDir) watch(parent);
  }
  if (opts.signal?.aborted) return null;
  for (const [, part] of treeParts.sort(([a], [b]) => (a < b ? -1 : 1))) tree.update(part);
  return { signature: [...watched.values()], hashes, treeHash: tree.digest('hex'), entryCap, unreadable, skipped };
}

function isInCooldown(state, nowMs, intervalHours) {
  const last = Number(state?.lastSnapshotAt) || 0;
  return last > 0 && nowMs >= last && nowMs - last < intervalHours * HOUR_MS;
}

const readScopeState = (storeDir, opts) => { const scopes = readScopes(storeDir); for (const k of computeCompatibleBackupScopes(opts)) if (scopes[k]) return scopes[k]; return null; };

const resolveLocalAutoStoreDir = (opts) => { const raw = typeof opts.backupDir === 'string' && opts.backupDir ? opts.backupDir : (!opts.configDir ? process.env.HM_BACKUP_DIR || '' : ''); if (raw && isRemoteOrWslUncPath(raw)) return null; const s = getBackupStoreDir(opts); return isRemoteOrWslUncPath(s) ? null : s; };

/** Fast read-only cooldown check for CLI periodic auto-backup (#647). Never locks or throws. */
export function isAutoBackupDue(opts = {}) {
  try {
    const config = opts.config && typeof opts.config === 'object' ? opts.config : loadConfigStrict(configOpts(opts));
    if (!config) return { due: false, reason: 'error' };
    if (config.autoBackupEnabled === false) return { due: false, reason: 'disabled' };
    const storeDir = resolveLocalAutoStoreDir(opts);
    if (!storeDir) return { due: false, reason: 'error' };
    return isInCooldown(readScopeState(storeDir, opts), Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now(), config.autoBackupIntervalHours) ? { due: false, reason: 'cooldown' } : { due: true, reason: 'due' };
  } catch { return { due: false, reason: 'error' }; }
}

/**
 * Periodic snapshot: cooldown, then a stat-only signature check, then a content-hash comparison,
 * and only then a deduplicated snapshot. Never waits for the store lock and never throws.
 *
 * @param {Record<string, any>} [opts] `homeDir`, `configDir`, `signal`, `nowMs`, `force`; `createSnapshot` for tests.
 * @returns {Promise<{ status: string, snapshotId?: string, newBlobCount?: number, signatureMs?: number, error?: string, warning?: string }>}
 *   `status` is `created`, `unchanged`, `cooldown`, `disabled`, `locked`, `aborted`, or `error`.
 * @feature backup-store
 * @boundary Takes change-detected background snapshots without blocking, writing nothing when watched files are unchanged.
 */
export async function runAutoBackup(opts = {}) {
  try {
    if (opts.signal?.aborted) return { status: 'aborted' };
    const config = loadConfigStrict(configOpts(opts));
    // The defaults would silently override an opt-out recorded in that file.
    if (!config) return { status: 'error', error: 'config.json cannot be read; automatic backup skipped' };
    if (config.autoBackupEnabled === false) return { status: 'disabled' };
    const force = opts.force === true;
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const storeDir = resolveLocalAutoStoreDir(opts);
    if (!storeDir) return { status: 'error', error: 'Refused remote SMB or WSL UNC backup store path' };
    const started = performance.now();
    const scope = stateScope(opts);
    const policyVersion = `2:shell=${resolveBackupPolicy({ ...opts, config }).includeShellProfiles ? 1 : 0}`;
    const maxEntries = Number.isFinite(Number(opts.maxSnapshotEntries)) && Number(opts.maxSnapshotEntries) >= 1 ? Math.floor(Number(opts.maxSnapshotEntries)) : MAX_AUTO_SNAPSHOT_ENTRIES;
    const state = readScopeState(storeDir, opts);
    if (!force && isInCooldown(state, nowMs, config.autoBackupIntervalHours)) return { status: 'cooldown' };
    if (state?.policyVersion === policyVersion && !state?.incomplete && (!state?.entryCap || state.entryCap === maxEntries) && state?.signature && snapshotStillStored(storeDir, state) && (await signatureUnchanged(state.signature, opts.signal))) {
      return { status: 'unchanged', signatureMs: performance.now() - started };
    }

    const res = await tryWithBackupStoreLock(opts, async ({ createSnapshot }) => {
      const current = readScopeState(storeDir, opts);
      if (!force && isInCooldown(current, nowMs, config.autoBackupIntervalHours)) return { status: 'cooldown' };
      const scanned = await scanWatched(opts, current?.policyVersion === policyVersion ? current : null);
      if (!scanned) return { status: 'aborted' };
      const { unreadable, skipped: undiscovered, ...scan } = scanned;
      const unread = Object.keys(scan.hashes).filter((p) => String(scan.hashes[p][3]).startsWith('error:'));
      markPending(scan, new Set([...unread, ...unreadable.map((s) => s.path)]));
      const stored = snapshotStillStored(storeDir, current);
      const save = (lastSnapshotAt, snapshotId = current?.snapshotId, incomplete = false, cap = scan.entryCap) => {
        const next = { ...scan, entryCap: cap, policyVersion, lastSnapshotAt, snapshotId, ...(incomplete ? { incomplete: true } : {}) };
        if (JSON.stringify(next) !== JSON.stringify(current)) writeState(storeDir, scope, next);
      };
      if (stored && !current?.incomplete && current?.policyVersion === policyVersion && (current?.entryCap || 0) === scan.entryCap && current?.treeHash && current.treeHash === scan.treeHash) {
        save(current.lastSnapshotAt);
        return { status: 'unchanged', ...captureWarning(undiscovered, null, effectiveCodexHome(opts)) };
      }
      const snap = await (opts.createSnapshot || createSnapshot)({
        ...opts,
        nowMs,
        scope,
        trigger: 'auto:periodic',
        note: 'Automatic periodic backup',
        stopAtStoreCap: true,
        expectedPaths: Object.entries(scan.hashes)
          .filter(([, value]) => /^([0-9a-f]{64}$|link:|stat:)/.test(value[3]))
          .map(([p, value]) => ({
            path: p,
            kind: value[3].startsWith('link:') ? 'symlink' : 'file',
            // Never read, so it may turn out to be a binary that capture skips by design.
            unread: value[3].startsWith('stat:'),
          })),
      });
      if (!snap?.ok) {
        return snap?.code === 'EABORTED'
          ? { status: 'aborted' }
          : { status: 'error', error: snap?.error || 'Backup failed' };
      }
      const skipped = snap.snapshot ? snap.snapshot.skipped : snap.skipped;
      const missed = new Set(
        (skipped || []).filter((s) => s.reason === 'read-error' || s.reason === 'not-found' || s.reason === 'store-cap').map((s) => s.path)
      );
      const isStoreCapIncomplete = Boolean(snap.storeCapExhausted || (skipped || []).some((s) => s.reason === 'store-cap'));
      if (missed.size > 0 || isStoreCapIncomplete) {
        if (missed.size > 0) markPending(scan, missed);
        scan.treeHash = null;
      }
      if (!snap.snapshot) {
        const lost = Object.keys(scan.hashes).filter((p) => /^[0-9a-f]{64}$/.test(scan.hashes[p][3]));
        if (lost.length > 0) {
          // The scan saw capturable files but nothing was stored: retry them.
          markPending(scan, new Set(lost));
          scan.treeHash = null;
        }
        // Nothing to capture yet: remember the signature without starting the cooldown.
        save(current?.lastSnapshotAt || 0, null);
        return { status: 'unchanged', ...captureWarning(skipped, null, effectiveCodexHome(opts)) };
      }
      // A file may have changed between the scan and the capture: never cache a hash we did not store.
      const stale = (snap.snapshot.entries || []).filter(
        (e) =>
          e.kind === 'file' &&
          scan.hashes[e.path] &&
          !/^(skip:cap$|stat:)/.test(scan.hashes[e.path][3]) &&
          scan.hashes[e.path][3] !== e.sha256
      );
      // Nor one that vanished from the capture without a stated reason.
      const accounted = new Set([...(snap.snapshot.entries || []), ...(skipped || [])].map((e) => e.path));
      const omitted = Object.keys(scan.hashes).filter(
        (p) => /^[0-9a-f]{64}$/.test(scan.hashes[p][3]) && !accounted.has(p)
      );
      // Nor one the capture saw as a different kind of file than the scan hashed.
      const reclassified = (skipped || []).filter(
        (s) => ['binary', 'not-regular-file', 'not-found'].includes(s.reason) && /^[0-9a-f]{64}$/.test(scan.hashes[s.path]?.[3])
      );
      if (stale.length > 0 || omitted.length > 0 || reclassified.length > 0) {
        markPending(scan, new Set([...[...stale, ...reclassified].map((e) => e.path), ...omitted]));
        scan.treeHash = null;
      }
      save(nowMs, snap.snapshot.id, isStoreCapIncomplete, (snap.entryCapReached || (skipped || []).some((s) => s.reason === 'entry-cap')) ? (scan.entryCap || maxEntries) : 0);
      return {
        status: 'created',
        snapshotId: snap.snapshot.id,
        newBlobCount: snap.newBlobCount,
        ...captureWarning(skipped, snap.retentionWarning, effectiveCodexHome(opts)),
      };
    });

    if (res.status) return res;
    if (res.code === 'ELOCKED') return { status: 'locked' };
    if (res.code === 'EABORTED') return { status: 'aborted' };
    return { status: 'error', error: res.error || 'Backup failed' };
  } catch (err) {
    return { status: 'error', error: err?.message || String(err) };
  }
}

function effectiveCodexHome(opts) {
  return localCodexHome(opts);
}

/**
 * Configs, instructions, and hooks that mutating `harnessIds` could touch. An unrecognized or empty
 * id list covers every harness, so nothing is silently left out.
 */
export function harnessBackupTargets(harnessIds = [], opts = {}) {
  return selectHarnessTargets(discoverBackupTargetsDetailed({ ...opts, skipSkills: true, includeShellProfiles: false }), harnessIds, opts);
}

/** `harnessBackupTargets` without blocking the event loop: the TUI stays responsive while it walks. */
export async function harnessBackupTargetsAsync(harnessIds = [], opts = {}) {
  const found = await discoverBackupTargetsDetailedAsync({ ...opts, skipSkills: true, includeShellProfiles: false });
  return selectHarnessTargets(found, harnessIds, opts);
}

/** True for an id `harnessBackupTargets` can narrow to; anything else falls back to every harness. */
export const isKnownBackupHarness = (id) =>
  Object.hasOwn(HARNESS_PATH_SEGMENTS, String(id || '').toLowerCase().split('-')[0]);

function selectHarnessTargets(found, harnessIds, opts) {
  const all = found.targets.filter((t) => ['harness-config', 'rules', 'hooks', 'statusline'].includes(t.category)).map((t) => t.path);
  // An existing config outside the allowed roots stays excluded, but it is a missed capture.
  const failures = found.skipped.filter((s) => CAPTURE_FAILURES.has(s.reason) || s.reason === 'outside-root');
  const ids = harnessIds.map((id) => String(id || '').toLowerCase().split('-')[0]);
  // `missed` rides along so the guard fails even when every listed file is captured.
  if (ids.length === 0 || ids.some((id) => !Object.hasOwn(HARNESS_PATH_SEGMENTS, id))) {
    return Object.assign(all, { missed: failures });
  }
  const wanted = new Set(ids.flatMap((id) => HARNESS_PATH_SEGMENTS[id]));
  const home = path.resolve(opts.homeDir || os.homedir());
  // OpenCode and Codex fall back to this shared instruction file.
  const shared = ids.includes('opencode') || ids.includes('codex') ? path.join(home, '.agents', 'AGENTS.md') : null;
  const codexHome = ids.includes('codex') ? effectiveCodexHome(opts) : null;
  const selected = (p) =>
    p === shared ||
    (codexHome !== null && p.startsWith(codexHome + path.sep)) ||
    path.relative(home, p).split(path.sep).some((seg) => wanted.has(seg.toLowerCase()));
  return Object.assign(all.filter(selected), { missed: failures.filter((s) => selected(s.path)) });
}

/**
 * hm's own config file, only when it is (or links to) a regular file: a directory would be walked
 * into the store. Links are returned as-is so every hop is checked before their bytes are read.
 */
export function hmConfigTargets(opts = {}) {
  const file = getConfigPath(configOpts(opts));
  try {
    const st = fs.lstatSync(file);
    // A link (even a refused one) is passed on so the guard can report it; it is never walked.
    return st.isFile() || (st.isSymbolicLink() && resolveLinkTarget(file)) ? [file] : [];
  } catch {
    return [];
  }
}

const MAX_PURGE_ENTRIES = 5000;

/**
 * Files that purge deletes AND that a link (at any depth) in its backup targets points at: a link is
 * backed up as a link, so these bytes must be captured separately. Every hop passes the credential
 * checks. `error` means the targets could not all be covered.
 *
 * @param {Array<{ dir: string, files: Set<string>, dirs: Set<string> }>} plans what purge removes
 * @param {string[]} roots the purge backup targets
 * @returns {{ targets: string[], error: string | null }}
 */
export function purgeLinkTargets(plans, roots) {
  const real = (p) => {
    try {
      return fs.realpathSync.native(p);
    } catch {
      return null; // not present
    }
  };
  // Where purge deletes: the real directory plus the owned name. An owned name that is itself a link
  // is only unlinked, so it is never followed here.
  const owned = (names) =>
    plans.flatMap((plan) => {
      const dir = real(plan.dir);
      return dir ? [...plan[names]].map((name) => path.join(dir, name)) : [];
    });
  // Compared by filesystem identity: on a case-insensitive volume the spellings can differ.
  const identity = (p) => {
    try {
      // NTFS file IDs can differ in bits a JavaScript Number cannot represent.
      const st = fs.lstatSync(p, { bigint: true });
      return `${st.dev}:${st.ino}`;
    } catch {
      return null; // not present
    }
  };
  const ownedFiles = new Set(owned('files').map(identity).filter(Boolean));
  const ownedDirs = new Set(owned('dirs').map(identity).filter(Boolean));
  const isPurged = (target) => {
    if (ownedFiles.has(identity(target))) return true;
    for (let dir = target; dir !== path.dirname(dir); dir = path.dirname(dir)) {
      if (ownedDirs.has(identity(dir))) return true;
    }
    return false;
  };
  const targets = [];
  const queue = [...roots];
  for (let seen = 0; queue.length > 0; seen++) {
    const entry = queue.pop();
    if (seen >= MAX_PURGE_ENTRIES) return { targets, error: `too many entries to check for links (${entry})` };
    let st;
    try {
      st = fs.lstatSync(entry);
      if (st.isDirectory()) queue.push(...fs.readdirSync(entry).map((name) => path.join(entry, name)));
    } catch (err) {
      return { targets, error: `could not check ${entry} (${err?.code || 'EIO'})` };
    }
    if (!st.isSymbolicLink()) continue;
    const hops = [];
    const link = resolveLinkTarget(entry, hops);
    if (link?.refused) return { targets, error: `${entry} links through a protected credential path` };
    // A link in the middle of the chain that purge removes needs its own record.
    const self = identity(entry);
    for (const hop of hops) {
      if (identity(hop) !== self && isPurged(hop) && !targets.includes(hop)) targets.push(hop);
    }
    const target = real(entry);
    if (!target || !isPurged(target)) continue; // broken, or its target survives the purge
    // A linked directory is not walked, so its contents would be lost.
    if (!link?.target) return { targets, error: `${entry} links to a directory that purge deletes` };
    targets.push(target);
  }
  return { targets, error: null };
}

function existingPaths(targets) {
  return (Array.isArray(targets) ? targets : []).filter((p) => {
    try {
      fs.lstatSync(p);
      return true;
    } catch (err) {
      // Inaccessible paths stay, so the snapshot reports them instead of "nothing to back up".
      return err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR';
    }
  });
}

const MAX_LINK_HOPS = 40; // every link on the way counts, including directory aliases

/**
 * The regular file a symlink resolves to; `refused` when any hop of the chain is a credential path,
 * because the final name alone may look harmless. Null for non-links and directory or broken links.
 * Walks one component at a time, so a protected directory is rejected before anything follows it.
 */
export function resolveLinkTarget(p, visited = [], { includeAncestors = false } = {}) {
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  // Empty and `.` parts are kept: like `..`, they require what precedes them to be a directory.
  const split = (value) => value.split(separator);
  try {
    if (!includeAncestors && !fs.lstatSync(p).isSymbolicLink()) return null;
    // Never `path.resolve`: it would collapse `alias/..` before `alias` is followed.
    const absolute = path.isAbsolute(p) ? p : `${process.cwd()}${path.sep}${p}`;
    let current = path.parse(absolute).root;
    const pending = split(absolute.slice(current.length));
    let hops = 0;
    while (pending.length > 0) {
      const part = pending.shift();
      if (part === '' || part === '.' || part === '..') {
        if (!fs.lstatSync(current).isDirectory()) return null;
        // `current` holds no links, so its parent is the physical parent.
        if (part === '..') current = path.dirname(current);
        continue;
      }
      const next = path.join(current, part);
      if (isProtectedBackupAuthPath(next)) return { refused: true };
      if (!fs.lstatSync(next).isSymbolicLink()) {
        // The canonical name too: a Windows 8.3 alias can hide a credential name.
        if (isProtectedBackupAuthPath(fs.realpathSync.native(next))) return { refused: true };
        current = next;
        continue;
      }
      // A chain too long to check completely is refused, never trusted.
      if (++hops > MAX_LINK_HOPS) return { refused: true };
      // A short name can hide a credential name, and a link's long name cannot be looked up safely.
      if (process.platform === 'win32' && /~[0-9]/.test(part)) return { refused: true };
      visited.push(next);
      const raw = fs.readlinkSync(next);
      // Checked before anything follows it: stat on an unreachable share would block.
      if (isRemoteOrWslUncPath(raw)) return { refused: true };
      let rest = raw;
      if (path.isAbsolute(raw)) {
        // A rooted Windows target without a drive belongs to the link's drive, not the process's.
        const driveless = process.platform === 'win32' && /^[\\/](?![\\/])/.test(raw);
        const root = driveless ? path.parse(current).root : path.parse(raw).root;
        rest = raw.slice(driveless ? 1 : root.length);
        current = root;
      }
      pending.unshift(...split(rest));
    }
    return fs.lstatSync(current).isFile() ? { target: current } : null;
  } catch {
    return null;
  }
}

/**
 * A symlink entry stores only the link, so also back up the regular file it points at. Never for
 * `clean`, which only unlinks. Returns the paths to capture and the links whose bytes are refused.
 */
function withLinkTargets(action, paths, expectedFileIds = null) {
  const refused = [];
  if (action === 'clean') return { paths, refused };
  const expanded = paths.flatMap((p) => {
    if (expectedFileIds && Object.hasOwn(expectedFileIds, path.resolve(p))) return [p]; // pinned: never expand link
    const link = resolveLinkTarget(p);
    if (link?.refused) refused.push({ path: p, reason: 'protected-auth' });
    return link?.target ? [p, link.target] : [p];
  });
  return { paths: expanded, refused };
}

function toMutationResult(res, { allowSkipped = false, harnessTree = false } = {}) {
  if (!res?.ok) return { ok: false, backupId: null, error: res?.error || 'Pre-mutation backup failed' };
  const backupId = res.snapshot?.id || null;
  const skipped = (res.snapshot ? res.snapshot.skipped : res.skipped) || [];
  // `allowSkipped` tolerates files excluded by design (including oversized leftover binaries),
  // never ones that failed to be captured.
  const missed = allowSkipped
    ? skipped.filter((s) => CAPTURE_FAILURES.has(s.reason) && s.reason !== 'exceeds-size-cap')
    : harnessTree
      ? skipped.filter((s) => !DESIGNED_EXCLUSIONS.has(s.reason))
      : skipped;
  if (missed.length === 0 && (backupId || allowSkipped)) return { ok: true, backupId };
  const first = missed[0] ? `: ${missed[0].path} (${missed[0].reason})` : '';
  return { ok: false, backupId, error: `backup skipped ${missed.length} file(s)${first}` };
}

function mutationBackupOptions(opts, paths = [], fileTargets = null) {
  // Anything that is not a directory now must not be walked if it becomes one before capture.
  fileTargets ??= paths.filter((p) => {
    try {
      return !fs.lstatSync(p).isDirectory();
    } catch {
      return true;
    }
  });
  return {
    fileTargets: opts.expectedFileIds ? [...new Set([...fileTargets, ...Object.keys(opts.expectedFileIds)])] : fileTargets,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.extraAllowedRoots ? { extraAllowedRoots: opts.extraAllowedRoots } : {}),
   ...(opts.expectedFileIds ? { expectedFileIds: opts.expectedFileIds } : {}),
    ...(opts.signal ? { signal: opts.signal } : {}),
    ...(opts.maxSnapshotCompressedBytes ? { maxSnapshotCompressedBytes: opts.maxSnapshotCompressedBytes } : {}),
    ...(Array.isArray(opts.keepSnapshotIds) && opts.keepSnapshotIds.length > 0 ? { keepSnapshotIds: opts.keepSnapshotIds } : {}),
    stopAtStoreCap: true,
  };
}

/** Lets the event loop run between chunks of synchronous checks. */
const yieldTick = () => new Promise((resolve) => setImmediate(resolve));
const YIELD_EVERY = 32;

async function existingPathsAsync(targets) {
  const present = [];
  for (const p of Array.isArray(targets) ? targets : []) {
    try {
      await fs.promises.lstat(p);
      present.push(p);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') present.push(p);
    }
  }
  return present;
}

/** `withLinkTargets` in chunks: each link chain is checked synchronously, so a long list yields. */
async function withLinkTargetsAsync(action, paths, expectedFileIds = null) {
  const out = { paths: [], refused: [] };
  for (let i = 0; i < paths.length; i += YIELD_EVERY) {
    const part = withLinkTargets(action, paths.slice(i, i + YIELD_EVERY), expectedFileIds);
    out.paths.push(...part.paths);
    out.refused.push(...part.refused);
    await yieldTick();
  }
  return out;
}

async function fileTargetsAsync(paths) {
  const files = [];
  for (let i = 0; i < paths.length; i += YIELD_EVERY) {
    const chunk = paths.slice(i, i + YIELD_EVERY);
    const isDir = await Promise.all(chunk.map((p) => fs.promises.lstat(p).then((st) => st.isDirectory(), () => false)));
    files.push(...chunk.filter((_, j) => !isDir[j]));
  }
  return files;
}

const inFlight = new Set();

export const pendingMutationBackups = () => inFlight.size;

/** Resolves once running pre-mutation backups finish, releasing the store lock. */
export async function settleMutationBackups() {
  await Promise.allSettled(inFlight);
}

/** Snapshot whatever exists among `targets` before changing it; nothing to back up is success. */
export function snapshotBeforeMutation(action, targets, opts = {}) {
  // Tracked from the first call, so an exit waits for one still checking its targets.
  const run = snapshotTargets(action, targets, opts);
  inFlight.add(run);
  const done = () => inFlight.delete(run);
  run.then(done, done);
  return run;
}

/** @returns {Promise<{ ok: boolean, backupId: string | null, error?: string }>} */
async function snapshotTargets(action, targets, opts) {
  // Every check before the snapshot is async or chunked, so the TUI keeps handling input.
  const present = await existingPathsAsync(targets);
  const gone = missingPinned(opts.expectedFileIds, present);
  if (gone || present.length === 0) return gone ?? withDiscoveryFailures({ ok: true, backupId: null }, targets);
  const { paths, refused } = await withLinkTargetsAsync(action, present, opts.expectedFileIds);
  const run = createPreMutationBackupAsync(action, paths, snapshotOptions(action, paths, opts, opts.fileTargets ?? (await fileTargetsAsync(paths))));
  return finishSnapshot(await run, targets, refused, opts);
}

/** One option set for the async and sync entry points, so the two cannot drift (#644). */
function snapshotOptions(action, paths, opts, fileTargets = null) {
  const capped = action === 'clean' ? { ...opts, maxSnapshotCompressedBytes: MAX_CLEAN_SNAPSHOT_BYTES } : opts;
  return mutationBackupOptions(capped, paths, fileTargets);
}

function finishSnapshot(res, targets, refused, opts) {
  return withDiscoveryFailures(toMutationResult(res, { ...opts, harnessTree: isHarnessTargets(targets) }), targets, refused);
}

/** Lists built by `harnessBackupTargets` carry `missed`. */
const isHarnessTargets = (targets) => Array.isArray(/** @type {any} */ (targets)?.missed);

function withDiscoveryFailures(res, targets, refused = []) {
  const missed = [...(/** @type {any} */ (targets)?.missed || []), ...refused];
  if (!res.ok || missed.length === 0) return res;
  const error = `backup could not cover ${missed.length} item(s): ${missed[0].path} (${missed[0].reason})`;
  return { ok: false, backupId: res.backupId, error };
}

/** Synchronous variant. It waits briefly for a store lock held by another process (#644). */
export function snapshotBeforeMutationSync(action, targets, opts = {}) {
  const present = existingPaths(targets);
  const gone = missingPinned(opts.expectedFileIds, present);
  if (gone || present.length === 0) return gone ?? withDiscoveryFailures({ ok: true, backupId: null }, targets);
  const { paths, refused } = withLinkTargets(action, present, opts.expectedFileIds);
  const res = createPreMutationBackup(action, paths, { lockTimeoutMs: SYNC_LOCK_WAIT_MS, ...snapshotOptions(action, paths, opts, opts.fileTargets ?? null) });
  return finishSnapshot(res, targets, refused, opts);
}

/**
 * One pre-change snapshot for a bulk update, repair or dedupe. Pass it as `mutationBatch` in the
 * mutator options: the first guarded call snapshots every listed harness and later calls reuse that
 * result, so a batch spends one retention slot instead of pushing older snapshots out.
 * @param {string[]} harnessIds
 * @returns {{ harnessIds: string[], result: Promise<any> | null }}
 */
export function createMutationBatch(harnessIds = []) {
  return { harnessIds: [...new Set(harnessIds.filter(Boolean))], result: null };
}

/**
 * The batch's one snapshot, taken by its first caller; later callers get the same result.
 * @returns {Promise<{ ok: boolean, backupId: string | null, error?: string }>}
 */
export async function snapshotForBatch(batch, action, opts = {}) {
  return (await batchSnapshot(batch, action, opts)).res;
}

async function batchSnapshot(batch, action, opts, ownTargets = null) {
  const first = !batch.result;
  batch.result ??= (async () => {
    try {
      // A harness batch covers every listed harness; any other batch (PATH edits) shares the
      // first caller's targets, which are the same file for every call.
      const targets = Array.isArray(batch.harnessIds)
        ? await harnessBackupTargetsAsync(batch.harnessIds, opts)
        : ((await ownTargets?.()) ?? []);
      return await snapshotBeforeMutation(action, targets, opts);
    } catch (err) {
      return { ok: false, backupId: null, error: err?.message || String(err) };
    }
  })();
  return { res: await batch.result, first };
}

/**
 * Wrap a non-destructive mutator (update, repair): snapshot first, warn and continue on failure
 * (or, with `requireBackup: true` in the arguments, return a failure and change nothing).
 * A `mutationBatch` in the arguments shares one snapshot across the batch and warns once.
 * @param {string} action
 * @param {(...args: any[]) => string[] | Promise<string[]>} getTargets
 * @param {(...args: any[]) => any} mutate
 * @param {Record<string, any> & { onWarn?: (message: string, ...args: any[]) => void, when?: (...args: any[]) => boolean }} [opts]
 */
export function withPreMutationSnapshot(action, getTargets, mutate, opts = {}) {
  return async (/** @type {any[]} */ ...args) => {
    const signal = args.find((a) => a?.signal)?.signal;
    if (signal?.aborted) return { ok: false, cancelled: true, code: 130, error: 'Cancelled' };
    if (opts.when && !opts.when(...args)) return mutate(...args);
    const batch = args.find((a) => a?.mutationBatch)?.mutationBatch;
    const keepSnapshotIds = args.find((a) => Array.isArray(a?.keepSnapshotIds) && a.keepSnapshotIds.length > 0)?.keepSnapshotIds;
    const snapOpts = { ...opts, signal, ...(keepSnapshotIds ? { keepSnapshotIds } : {}) };
    let res;
    let warn = true;
    try {
      const shared = batch ? await batchSnapshot(batch, action, snapOpts, () => getTargets(...args)) : null;
      res = shared ? shared.res : await snapshotBeforeMutation(action, await getTargets(...args), snapOpts);
      if (shared) warn = shared.first;
    } catch (err) {
      res = { ok: false, error: err?.message || String(err) };
    }
    if (signal?.aborted) return { ok: false, cancelled: true, code: 130, error: 'Cancelled' };
    // A caller that must not change anything unbacked (the MCP server) passes `requireBackup` (#644).
    if (!res.ok && args.some((a) => a?.requireBackup === true)) return { ok: false, code: 1, error: `Pre-${action} backup failed: ${res.error}` };
    if (!res.ok && warn) opts.onWarn?.(`Pre-${action} backup failed: ${res.error}`, ...args);
    const out = await mutate(...args);
    // An object result names its snapshot, so a Doctor or MCP fix can report it (#644).
    return res.backupId && out && typeof out === 'object' && !Array.isArray(out) ? { backupId: res.backupId, ...out } : out;
  };
}

/** What a path resolves to right now, or null. */
function executableIdentity(p) {
  try {
    const real = fs.realpathSync(p);
    const st = fs.statSync(real, { bigint: true });
    return { real, id: `${real}:${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}` };
  } catch {
    return null;
  }
}

function readBinNames(packageDir, pkg) {
  try {
    const { bin } = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8'));
    if (typeof bin === 'string') return [pkg.split('/').pop()];
    return Object.keys(bin || {});
  } catch {
    return null;
  }
}

/** What `npm uninstall <pkg>` deletes below `modulesDir`, with the command links in `binDirs`. */
function npmFootprint(modulesDir, pkg, binDirs, keptName) {
  const packageDir = path.join(modulesDir, pkg);
  if (!fs.existsSync(packageDir)) return [];
  // An unreadable manifest hides the command names, so assume the kept name is one of them.
  const names = readBinNames(packageDir, pkg) ?? [keptName.replace(/\.(cmd|ps1|exe|bat)$/i, '')];
  const links = binDirs.flatMap((dir) => names.flatMap((n) => ['', '.cmd', '.ps1'].map((ext) => path.join(dir, n + ext))));
  return [packageDir, ...links];
}

/**
 * Every path a `RemoveAction` deletes, derived from the fields `removeInstallAction` acts on.
 * @param {any} action
 * @param {string} keptName
 * @returns {string[]}
 */
function removalFootprint(action, keptName) {
  const { type, filePath, dir, prefix, pkg } = action || {};
  if (type === 'file') return filePath ? [filePath] : [];
  if (type === 'npm-global') {
    if (!prefix || !pkg) return [];
    const bins = [path.join(prefix, 'bin'), prefix];
    return [path.join(prefix, 'lib', 'node_modules'), path.join(prefix, 'node_modules')].flatMap((m) =>
      npmFootprint(m, pkg, bins, keptName)
    );
  }
  if (!dir) return [];
  // Mirrors `removeInstallAction`: only a verified wrapper without `.git` is deleted whole.
  if (type === 'local-npm-dir' && action.verifiedWrapper && !fs.existsSync(path.join(dir, '.git'))) return [dir];
  const modules = path.join(dir, 'node_modules');
  return pkg ? npmFootprint(modules, pkg, [path.join(modules, '.bin')], keptName) : [];
}

/** `dev:ino` of the entry itself (a link is not followed), so other spellings of a path match. */
function entryKey(p) {
  try {
    const st = fs.lstatSync(p, { bigint: true });
    return `${st.dev}:${st.ino}`;
  } catch {
    return null;
  }
}

/** Running the kept executable needs its path, every link on the way, and the real file. */
function removalBreaks(keptPath, real, removeAction, platform = process.platform) {
  const doomed = new Set(removalFootprint(removeAction, path.basename(keptPath)).map(entryKey).filter(Boolean));
  // `npm uninstall -g` without a prefix: the global root is unknown, so match its layout.
  const { type, prefix, pkg } = removeAction || {};
  const win = platform === 'win32';
  const root = win ? 'npm' : 'lib';
  const fold = (p) => (win ? p.toLowerCase() : p);
  const globalLayout = type === 'npm-global' && !prefix && pkg ? fold(`/${root}/node_modules/${pkg}/`) : null;
  const links = [];
  resolveLinkTarget(keptPath, links);
  return [path.resolve(keptPath), ...links, real].some((needed) => {
    if (globalLayout && fold(needed.split(path.sep).join('/')).includes(globalLayout)) return true;
    for (let p = needed; ; p = path.dirname(p)) {
      const key = entryKey(p);
      if (key && doomed.has(key)) return true;
      if (p === path.dirname(p)) return false;
    }
  });
}

async function defaultNpmGlobalPrefix(signal) {
  const { resolveNpmGlobalPrefix } = await import('./updater.js');
  return resolveNpmGlobalPrefix({ signal });
}

/**
 * Record what the kept executable is now. The returned check answers, right before a removal,
 * why it must not run: the kept path resolves elsewhere, or the removal would delete part of it.
 *
 * On Windows a prefixless `npm uninstall -g` acts on npm's configured prefix, which can be any
 * directory (`<prefix>\node_modules\<pkg>` with `<prefix>\<name>.cmd` shims), so the check asks
 * npm for that prefix and compares the real footprint. If npm cannot say, the removal is refused.
 * @param {string} keptPath
 * @param {{ platform?: string, resolveNpmPrefix?: (signal?: AbortSignal | null) => Promise<string | null> }} [opts]
 * @returns {(removeActions: any[], signal?: AbortSignal | null) => Promise<string | null>}
 */
export function watchKeptInstall(keptPath, opts = {}) {
  const platform = opts.platform || process.platform;
  const resolvePrefix = opts.resolveNpmPrefix || defaultNpmGlobalPrefix;
  const before = executableIdentity(keptPath);
  let globalPrefix;
  return async (removeActions, signal = null) => {
    let actions = removeActions;
    const prefixless = (a) => a?.type === 'npm-global' && !a.prefix && a.pkg;
    if (platform === 'win32' && actions.some(prefixless)) {
      globalPrefix ??= (await resolvePrefix(signal).catch(() => null)) || null;
      // Ctrl+C during the lookup is a cancel, not an unsafe removal.
      signal?.throwIfAborted();
      if (!globalPrefix) return `could not resolve the global npm prefix that the removal would use (${keptPath})`;
      actions = actions.map((a) => (prefixless(a) ? { ...a, prefix: globalPrefix } : a));
    }
    const now = executableIdentity(keptPath);
    if (!now || now.id !== before?.id) return `the kept install is gone or now points elsewhere (${keptPath})`;
    if (actions.some((a) => removalBreaks(keptPath, now.real, a, platform))) {
      return `removal would delete the install chosen to keep (${keptPath})`;
    }
    return null;
  };
}

const gateDedupe = createDestructiveGate();
const gateClean = createDestructiveGate();

function pathProfileTargets(updater) {
  const profile = updater.resolveUserPathProfile?.();
  return profile ? [profile.profilePath, ...(profile.legacyFishPath ? [profile.legacyFishPath] : [])] : [];
}

const MAX_PROFILE_BYTES = 1024 * 1024;

/**
 * True when the shell profile (or the legacy fish file) already names `dir` exactly. Any doubt
 * (a link, an unreadable or large file) answers false, so the snapshot is taken.
 */
function profileMentions(updater, dir) {
  const profile = updater.resolveUserPathProfile?.();
  if (!profile || typeof dir !== 'string' || !dir) return false;
  return [profile.profilePath, profile.legacyFishPath].filter(Boolean).some((p) => {
    const text = readProfileNoFollow(p);
    return text !== null && text.includes(dir);
  });
}

/**
 * Reads a small regular file through one descriptor, or answers null. Open first, check afterwards:
 * no path check precedes the open (CodeQL js/file-system-race). O_NOFOLLOW makes a link fail the
 * open; without it (Windows), a post-open lstat must name the same regular file as the descriptor.
 */
function readProfileNoFollow(p) {
  const noFollow = typeof fs.constants.O_NOFOLLOW === 'number' ? fs.constants.O_NOFOLLOW : 0;
  const nonBlock = typeof fs.constants.O_NONBLOCK === 'number' ? fs.constants.O_NONBLOCK : 0;
  let fd = null;
  try {
    fd = fs.openSync(p, fs.constants.O_RDONLY | noFollow | nonBlock);
    const st = fs.fstatSync(fd);
    if (!st.isFile() || st.size > MAX_PROFILE_BYTES) return null;
    if (!noFollow) {
      const lst = fs.lstatSync(p);
      if (!lst.isFile() || lst.dev !== st.dev || lst.ino !== st.ino) return null;
    }
    const buf = Buffer.alloc(MAX_PROFILE_BYTES + 1);
    let len = 0;
    for (let n; len < buf.length && (n = fs.readSync(fd, buf, len, buf.length - len, null)) > 0; ) len += n;
    return len > MAX_PROFILE_BYTES ? null : buf.toString('utf8', 0, len);
  } catch {
    return null;
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of a read-only handle; the result is already decided
      }
    }
  }
}

function npmPolicyTargets(params) {
  const dir = path.resolve(String(params?.prefixDir || '').trim());
  return [path.join(dir, 'package.json'), path.join(dir, 'package-lock.json')];
}

/** Pre-mutation snapshots around the updater functions the TUI calls. */
export function createGuardedMutators(updater, selfUpdate, pathStore = {}) {
  const warnToLog = (message, _target, onLine) => onLine?.(message, true);
  const harnessTargets = (h) => harnessBackupTargetsAsync([h?.id]);
  return {
    updateHostHarness: withPreMutationSnapshot('update', harnessTargets, withMutationApproval(updater.updateHostHarness), {
      onWarn: warnToLog,
      when: (h) => Boolean(h?.updateAction?.cmd) && ['harness', 'cli', 'tui'].includes(h.kind ?? h.itemKind ?? 'harness'),
    }),
    repairHostHarness: withPreMutationSnapshot('repair', harnessTargets, withMutationApproval(updater.repairHostHarness), {
      onWarn: warnToLog,
      when: (h) => Boolean(h?.repairAction?.cmd),
    }),
    // A reinstall for the host architecture can rewrite the harness config, like an update.
    fixHarnessArch: withPreMutationSnapshot('arch-fix', harnessTargets, withMutationApproval(updater.fixHarnessArch), {
      onWarn: warnToLog,
      when: (h) => Boolean(h?.fixArchAction?.cmd) && !h.fixArchAction.isCheckOnly,
    }),
    // Reinstalling a harness over an existing copy can migrate its config. A fresh install of
    // anything else writes binaries and packages, which backups exclude by design.
    installDiscoverHarness: withPreMutationSnapshot('install', harnessTargets, withMutationApproval(updater.installDiscoverHarness), {
      onWarn: warnToLog,
      when: (h, _onLine, opts) =>
        Boolean(h?.defaultInstall?.cmd) && isKnownBackupHarness(h?.id) && Boolean(h?.alreadyInstalled || h?.installed || opts?.replacesInPlace),
    }),
    addDirToUserPath: withPreMutationSnapshot('path', () => pathProfileTargets(updater), updater.addDirToUserPath, {
      ...pathStore,
      onWarn: warnToLog,
      // A comment or longer path can mention a directory absent from the complete saved PATH.
      when: (dir, _log, opts) => typeof updater.resolveUserPathProfile === 'function' && (opts?.persistMissingPath || !profileMentions(updater, dir)),
    }),
    // Approval rewrites the prefix's `package.json` policy (and may touch its lockfile).
    approveAndRebuildNpmScripts: withPreMutationSnapshot('allow-scripts', npmPolicyTargets, updater.approveAndRebuildNpmScripts, {
      onWarn: (message, params) => params?.onLine?.(message, true),
      when: (params) => typeof params?.prefixDir === 'string' && params.prefixDir.trim() !== '',
    }),
    // The update decides whether anything changes; it calls `beforeChange` only when it will.
    runSelfUpdate: (onLine, opts = {}) =>
      selfUpdate?.runSelfUpdate(onLine, {
        ...opts,
        beforeChange: async () => {
          const res = await snapshotBeforeMutation('self-update', hmConfigTargets(), { signal: opts.signal })
            .catch((err) => ({ ok: false, error: err?.message || String(err) }));
          if (opts.signal?.aborted) return false;
          if (!res.ok) onLine?.(`Pre-self-update backup failed: ${res.error}`, true);
          return true;
        },
      }),
    removeInstallAction: async (removeAction, onLine, opts) => {
      const ids = opts?.harnessId ? [opts.harnessId] : [];
      const checkKept = opts?.keptPath ? watchKeptInstall(opts.keptPath) : null;
      const signal = opts?.signal;
      // A bulk dedupe shares one snapshot (`mutationBatch`), so it spends one retention slot.
      const dedupeSnapOpts = { signal, ...(Array.isArray(opts?.keepSnapshotIds) && opts.keepSnapshotIds.length > 0 ? { keepSnapshotIds: opts.keepSnapshotIds } : {}) };
      const backup = opts?.mutationBatch
        ? (await batchSnapshot(opts.mutationBatch, 'dedupe', dedupeSnapOpts)).res
        : await snapshotBeforeMutation('dedupe', await harnessBackupTargetsAsync(ids), dedupeSnapOpts);
      // `local-npm-dir` removal never looks at the signal, so check it here.
      if (opts?.signal?.aborted) return { ok: false, cancelled: true, code: 130, error: 'Cancelled' };
      let unsafe;
      try {
        unsafe = await checkKept?.([removeAction], signal);
      } catch (err) {
        if (signal?.aborted) return { ok: false, cancelled: true, code: 130, error: 'Cancelled' };
        throw err;
      }
      if (unsafe) {
        const error = `Nothing was removed: ${unsafe}.`;
        onLine?.(error, true);
        return { ok: false, code: 1, error };
      }
      // Keyed by the whole action: labels repeat across directories with the same basename.
      const gate = gateDedupe(JSON.stringify([removeAction ?? null, opts?.keptPath, opts?.harnessId]), backup);
      if (!gate.proceed) {
        onLine?.(gate.error, true);
        return { ok: false, code: 1, error: gate.error };
      }
      return updater.removeInstallAction(removeAction, onLine, opts);
    },
    cleanLeftoverArtifacts: async (artifacts, opts) => {
      const plan = updater.planBackupCleanup(artifacts, opts);
      const doomed = plan.toRemove.map((item) => item.path);
      const before = new Map();
      const signal = opts?.signal;
      const cancelled = { removedCount: 0, freedBytes: 0, errors: [], keptCount: plan.kept.length, cancelled: true };
      for (const p of doomed) before.set(p, await treeIdentity(p));
      if (signal?.aborted) return cancelled;
      // Leftover binaries are excluded from backups by design, so skips are expected here.
      const backup = await snapshotBeforeMutation('clean', doomed, { allowSkipped: true, signal, ...(Array.isArray(opts?.keepSnapshotIds) && opts.keepSnapshotIds.length > 0 ? { keepSnapshotIds: opts.keepSnapshotIds } : {}) });
      if (signal?.aborted) return cancelled;
      // Destructive (#644): a failed backup removes nothing unless forced, or repeated where allowed.
      const gate = opts?.force === true ? { proceed: true } : opts?.repeatOverrides ? gateClean(JSON.stringify(doomed), backup) : { proceed: backup.ok };
      if (!gate.proceed) {
        const error = gate.error || `Pre-clean backup failed (${backup.error}); nothing was removed.`;
        return { removedCount: 0, freedBytes: 0, errors: [], keptCount: plan.kept.length, backupBlocked: true, backupWarning: error };
      }
      // Delete exactly the checked plan; re-planning could pick a file that was never checked.
      const { changed, ...removal } = await removeCheckedArtifacts(plan.toRemove, before, (list) =>
        updater.cleanLeftoverArtifacts(list, { includeDirs: true, keepLatestOld: false }),
        signal
      );
      const res = { ...removal, keptCount: plan.kept.length, ...(signal?.aborted ? { cancelled: true } : {}), ...(backup.backupId ? { backupId: backup.backupId } : {}) };
      const warnings = [
        ...(backup.ok ? [] : [`Pre-clean backup failed: ${backup.error}`]),
        ...(changed.length > 0 ? [`Kept ${changed.length} item(s) that changed or could not be checked: ${changed[0]}`] : []),
      ];
      return warnings.length > 0 ? { ...res, backupWarning: warnings.join('; ') } : res;
    },
  };
}

/** One pre-session snapshot of hm's config per session object (e.g. one open Preferences modal). */
export function createSessionSnapshot(opts = {}) {
  const seen = new WeakMap();
  const take = (session) => {
    if (!session || seen.has(session)) return null;
    // The session counts as backed up only once a snapshot succeeded: a failure is retried next time.
    const res = snapshotBeforeMutationSync('config', hmConfigTargets(opts), opts);
    if (res.ok) seen.set(session, res.backupId || null);
    return res;
  };
  take.getBackupId = (session) => (session ? seen.get(session) || null : null);
  return take;
}
