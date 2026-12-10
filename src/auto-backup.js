// Automatic change-detected & pre-mutation backups (Issue #259). Restore is never automatic.

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  createPreMutationBackup,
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
  tryWithBackupStoreLock,
} from './backup.js';
import { getConfigPath, loadConfigStrict } from './config.js';
import { writeFileAtomic } from './fs-safe.js';
import { isRemoteOrWslUncPath } from './ecosystem/shared.js';

const STATE_FILE = 'auto-state.json';
const MAX_STATE_BYTES = 4 * 1024 * 1024;
const MAX_SCOPES = 8;
/** Profiles past `MAX_SCOPES` keep only their cooldown metadata, which is tiny. */
const MAX_COOLDOWNS = 256;
/** Skips that mean content was missed, as opposed to files excluded by design. */
const CAPTURE_FAILURES = new Set(['read-error', 'store-cap', 'walk-limit', 'max-depth', 'exceeds-dir-cap', 'exceeds-size-cap', 'not-found']);
const HOUR_MS = 3_600_000;
/** Raw bytes one scan may hash; text compresses well, so this is above the compressed store cap. */
const MAX_SCAN_BYTES = 4 * MAX_STORE_BYTES;

/** Profiles can share one store (`HM_BACKUP_DIR`), so state is keyed by what each one watches. */
export function stateScope(opts = {}) {
  const roots = [
    path.resolve(opts.homeDir || os.homedir()),
    path.dirname(getConfigPath(configOpts(opts))),
    opts.xdgConfigHome || (opts.homeDir ? '' : process.env.XDG_CONFIG_HOME || ''),
    opts.appData || (opts.homeDir ? '' : process.env.APPDATA || ''),
    opts.localAppData || (opts.homeDir ? '' : process.env.LOCALAPPDATA || ''),
    effectiveCodexHome(opts) || '',
  ];
  return crypto.createHash('sha256').update(roots.join('\0')).digest('hex').slice(0, 16);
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
  } catch {}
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
async function hashFile(p, chunk, isLink) {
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
      if (length === 0 && isBinaryBuffer(chunk.subarray(0, bytesRead))) return 'skip:binary';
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
  const maxScanBytes = opts.maxScanBytes ?? MAX_SCAN_BYTES;
  const groupBytes = new Map();
  let scannedBytes = 0;
  let captured = 0;
  const treeParts = [];
  // Discovery order, because capture applies its limits in that order.
  for (const { path: file, groupDir } of targets) {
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
    if (captured >= MAX_AUTO_SNAPSHOT_ENTRIES || (groupDir && readable && used + size > MAX_SKILL_DIR_BYTES)) {
      hash = 'skip:cap'; // capture omits it too
    } else if (readable && scannedBytes + size > maxScanBytes) {
      hash = `stat:${sig[1]}:${sig[2]}:${sig[3]}`; // not read, but a change is still noticed
    } else {
      const reusable = prev && sameStat([file, ...prev], sig) && !/^(skip:cap$|stat:)/.test(prev[3]);
      hash = reusable ? prev[3] : await hashFile(file, chunk, stat?.isSymbolicLink() === true);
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
  return { signature: [...watched.values()], hashes, treeHash: tree.digest('hex'), unreadable, skipped };
}

function isInCooldown(state, nowMs, intervalHours) {
  const last = Number(state?.lastSnapshotAt) || 0;
  return last > 0 && nowMs >= last && nowMs - last < intervalHours * HOUR_MS;
}

/**
 * Periodic snapshot: cooldown, then a stat-only signature check, then a content-hash comparison,
 * and only then a deduplicated snapshot. Never waits for the store lock and never throws.
 *
 * @param {Record<string, any>} [opts] `homeDir`, `configDir`, `signal`, `nowMs`; `createSnapshot` for tests.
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
    const nowMs = Number.isFinite(opts.nowMs) ? opts.nowMs : Date.now();
    const storeDir = getBackupStoreDir(opts);
    const started = performance.now();
    const scope = stateScope(opts);
    const state = readScopes(storeDir)[scope] || null;
    if (isInCooldown(state, nowMs, config.autoBackupIntervalHours)) return { status: 'cooldown' };
    if (state?.signature && snapshotStillStored(storeDir, state) && (await signatureUnchanged(state.signature, opts.signal))) {
      return { status: 'unchanged', signatureMs: performance.now() - started };
    }

    const res = await tryWithBackupStoreLock(opts, async ({ createSnapshot }) => {
      // Re-read under the lock: another process may have just finished the same work.
      const current = readScopes(storeDir)[scope] || null;
      if (isInCooldown(current, nowMs, config.autoBackupIntervalHours)) return { status: 'cooldown' };
      const scanned = await scanWatched(opts, current);
      if (!scanned) return { status: 'aborted' };
      const { unreadable, skipped: undiscovered, ...scan } = scanned;
      const unread = Object.keys(scan.hashes).filter((p) => String(scan.hashes[p][3]).startsWith('error:'));
      markPending(scan, new Set([...unread, ...unreadable.map((s) => s.path)]));
      const stored = snapshotStillStored(storeDir, current);
      const save = (lastSnapshotAt, snapshotId = current?.snapshotId) => {
        const next = { ...scan, lastSnapshotAt, snapshotId };
        if (JSON.stringify(next) !== JSON.stringify(current)) writeState(storeDir, scope, next);
      };
      if (stored && current?.treeHash === scan.treeHash) {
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
      const missed = new Set((skipped || []).filter((s) => s.reason === 'read-error' || s.reason === 'not-found').map((s) => s.path));
      if (missed.size > 0) {
        markPending(scan, missed);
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
      save(nowMs, snap.snapshot.id);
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
      const st = fs.lstatSync(p);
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
function resolveLinkTarget(p, visited = []) {
  const separator = process.platform === 'win32' ? /[\\/]+/ : /\/+/;
  // Empty and `.` parts are kept: like `..`, they require what precedes them to be a directory.
  const split = (value) => value.split(separator);
  try {
    if (!fs.lstatSync(p).isSymbolicLink()) return null;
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
 * A symlink entry stores only the link, so also back up the regular file it points at.
 * Returns the paths to capture and the links whose bytes are refused.
 */
function withLinkTargets(paths) {
  const refused = [];
  const expanded = paths.flatMap((p) => {
    const link = resolveLinkTarget(p);
    if (link?.refused) refused.push({ path: p, reason: 'protected-auth' });
    return link?.target ? [p, link.target] : [p];
  });
  return { paths: expanded, refused };
}

function toMutationResult(res) {
  if (!res?.ok) return { ok: false, backupId: null, error: res?.error || 'Pre-mutation backup failed' };
  const backupId = res.snapshot?.id || null;
  const skipped = (res.snapshot ? res.snapshot.skipped : res.skipped) || [];
  if (skipped.length === 0 && backupId) return { ok: true, backupId };
  const first = skipped[0] ? `: ${skipped[0].path} (${skipped[0].reason})` : '';
  return { ok: false, backupId, error: `backup skipped ${skipped.length} file(s)${first}` };
}

function mutationBackupOptions(opts, paths = []) {
  return {
    // Every target here is a file (see `hmConfigTargets`): never walk one that became a directory.
    fileTargets: paths,
    ...(opts.homeDir ? { homeDir: opts.homeDir } : {}),
    ...(opts.configDir ? { configDir: opts.configDir } : {}),
    ...(opts.backupDir ? { backupDir: opts.backupDir } : {}),
    ...(opts.extraAllowedRoots ? { extraAllowedRoots: opts.extraAllowedRoots } : {}),
    stopAtStoreCap: true,
  };
}

/**
 * Snapshot whatever exists among `targets` before changing it. Nothing to back up is success.
 * Does not wait on a held lock.
 * @returns {{ ok: boolean, backupId: string | null, error?: string }}
 */
export function snapshotBeforeMutationSync(action, targets, opts = {}) {
  const present = existingPaths(targets);
  if (present.length === 0) return { ok: true, backupId: null };
  const { paths, refused } = withLinkTargets(present);
  const res = toMutationResult(
    createPreMutationBackup(action, paths, { ...mutationBackupOptions(opts, paths), lockTimeoutMs: 0 })
  );
  if (!res.ok || refused.length === 0) return res;
  const error = `backup could not cover ${refused.length} item(s): ${refused[0].path} (${refused[0].reason})`;
  return { ok: false, backupId: res.backupId, error };
}

/**
 * One pre-session snapshot of hm's config per session object (e.g. one open Preferences modal),
 * however many options are toggled in it.
 */
export function createSessionSnapshot(opts = {}) {
  const seen = new WeakSet();
  return (session) => {
    if (!session || seen.has(session)) return null;
    seen.add(session);
    return snapshotBeforeMutationSync('config', hmConfigTargets(opts), opts);
  };
}
