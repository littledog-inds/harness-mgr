// Validate the account profile before using it as a parent for predictable lock and epoch names.
import { AsyncLocalStorage } from 'node:async_hooks';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import {
  runTrustedPowerShell,
  runTrustedPowerShellAsync,
  TRUSTED_WINDOWS_OWNER_SIDS,
} from './remote/win-security.js';
import { getDefaultWindowsCoordVerifier } from './windows-coord-helper.js';

/** Bounded TTL for cached validated Windows coordination parent entries (milliseconds). */
export const WINDOWS_COORD_PARENT_CACHE_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 16;
const MAX_ANCESTRY_DEPTH = 128;
// Different cache keys still share one directory. Give concurrent writers time to finish
// creating/removing their lockfiles. Sync callers (including config purge) use the same
// bounded probe count without timer waits between live checks.
const ASYNC_RETRY_DELAYS_MS = [5, 10, 20, 40, 80, 80, 80, 80, 80];
const MAX_VERIFY_ATTEMPTS = ASYNC_RETRY_DELAYS_MS.length + 1;

// Ancestors may allow users to add siblings (the drive root commonly does). They must not
// allow replacement of an existing child, a reparse point, or a change of owner or DACL.
// The storage parent must also protect new names and the permissions its children inherit.
const checkProfile = `$ErrorActionPreference = 'Stop'
$ProgressPreference = 'SilentlyContinue'
trap { [Console]::Error.WriteLine($_.Exception.Message); exit 1 }
$trusted = @([Security.Principal.WindowsIdentity]::GetCurrent().User.Value, ${TRUSTED_WINDOWS_OWNER_SIDS.map(sid => `'${sid}'`).join(', ')})
$dir = [IO.DirectoryInfo]::new($env:HM_COORD_DEEPEST)
$privateDirs = [int]$env:HM_COORD_PRIVATE_DIRS
$sections = [Security.AccessControl.AccessControlSections]6 # Access (2) and Owner (4)
while ($null -ne $dir) {
  $leaf = $privateDirs -gt 0
  $privateDirs--
  $attrs = [int][IO.File]::GetAttributes($dir.FullName)
  # Directory is 0x10 and ReparsePoint is 0x400.
  if (($attrs -band 0x10) -eq 0 -or ($attrs -band 0x400) -ne 0) { throw "Unsafe directory: $dir" }
  $sd = $dir.GetAccessControl($sections)
  if ($trusted -notcontains $sd.GetOwner([Security.Principal.SecurityIdentifier]).Value) { throw "Untrusted owner: $dir" }
  $raw = [Security.AccessControl.RawSecurityDescriptor]::new($sd.GetSecurityDescriptorBinaryForm(), 0)
  if ($null -eq $raw.DiscretionaryAcl) { throw "Missing DACL: $dir" }
  foreach ($ace in $raw.DiscretionaryAcl) {
    if ($ace -isnot [Security.AccessControl.QualifiedAce]) { throw "Unknown access rule: $dir" }
    $qualifier = [int]$ace.AceQualifier # AccessAllowed is 0 and AccessDenied is 1.
    if ($qualifier -eq 1) { continue }
    if ($qualifier -ne 0) { throw "Unknown access rule: $dir" }
    if ($trusted -contains $ace.SecurityIdentifier.Value) { continue }
    $inheritOnly = ([int]$ace.AceFlags -band 8) -ne 0
    if ($inheritOnly -and (-not $leaf -or $ace.SecurityIdentifier.Value -eq 'S-1-3-0')) { continue }
    # Delete, DeleteSubdirectoriesAndFiles, ChangePermissions, TakeOwnership, WriteAttributes, WriteExtendedAttributes.
    $rights = 0xD0150
    # CreateFiles and CreateDirectories.
    if ($leaf) { $rights = $rights -bor 0x6 }
    # GENERIC_WRITE and GENERIC_ALL also grant writes.
    if (([int]$ace.AccessMask -band ($rights -bor 0x50000000)) -ne 0) { throw "Untrusted write access: $dir ($($ace.SecurityIdentifier))" }
  }
  $dir = $dir.Parent
}
[Console]::WriteLine("self=$($trusted[0])")
[Console]::WriteLine('trusted=yes')`;

/**
 * @typedef {{
 *   dir: string,
 *   dev: bigint | number,
 *   ino: bigint | number,
 *   mode: bigint | number,
 *   uid: bigint | number,
 *   gid: bigint | number,
 *   birthtimeNs: bigint,
 *   mtimeNs: bigint,
 *   ctimeNs: bigint,
 * }} DirFingerprint
 */

/**
 * @typedef {{
 *   profile: string,
 *   coordName: string,
 *   parent: string,
 *   entryPath: string,
 *   entryExisted: boolean,
 *   entryRealpath: string | null,
 *   chain: DirFingerprint[],
 *   validatedAt: number,
 * }} ValidatedCoordParentEntry
 */

/** @type {Array<{ profile: string, parent: string, chain: DirFingerprint[], epoch: number }>} */
const activeWindowsCoordParents = [];

/** @type {Map<string, ValidatedCoordParentEntry>} */
const validatedCoordParentCache = new Map();

/** @type {Map<string, { promise: Promise<string | null>, runPsAsync: Function }>} */
const inFlightAsyncVerifications = new Map();

/** Monotonic generation bumped on cache clears so in-flight async checks cannot repopulate stale state. */
let cacheEpoch = 0;

const syncPowerShellPolicy = new AsyncLocalStorage();

/**
 * Return `true` when the current execution context forbids synchronous PowerShell/verifier waits
 * (e.g., interactive TUI keypress, tab-switch, mouse, and status-update paths).
 */
export function isWindowsCoordParentSyncBlocked() {
  return syncPowerShellPolicy.getStore() === 'forbid-sync';
}

/**
 * Run `fn` (synchronous or async) in a non-blocking coordination-parent context where
 * `windowsCoordParent` reuses a strictly stat-verified cache entry in O(depth) `lstatSync` calls
 * but NEVER blocks the event loop on synchronous verification or `spawnSync('powershell')`.
 * On a cache miss, it fails closed synchronously (`null`) and schedules background async warmup.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function runWithoutSyncWindowsCoordParent(fn) {
  return syncPowerShellPolicy.run('forbid-sync', fn);
}

/**
 * Run `fn` with default synchronous Windows coordination-parent verification permitted.
 *
 * @template T
 * @param {() => T} fn
 * @returns {T}
 */
export function runAllowingSyncWindowsCoordParent(fn) {
  return syncPowerShellPolicy.run('allow-sync', fn);
}

/**
 * Evict all cached Windows coordination parent validations so subsequent calls re-run full
 * trusted verification.
 */
export function clearWindowsCoordParentCache() {
  cacheEpoch += 1;
  validatedCoordParentCache.clear();
  inFlightAsyncVerifications.clear();
}

/**
 * Reuse an already-validated Windows coordination parent for the synchronous duration of `fn`
 * (used by `withCacheWipeLock` and synchronous lock callbacks so nested marker reads/writes do
 * not re-verify while holding the exclusive lock). Strictly synchronous: timers and post-await
 * continuations never inherit this scope.
 *
 * @template T
 * @param {string} profile Raw OS profile path from `os.userInfo().homedir`.
 * @param {string} parent Canonical realpath of `profile`.
 * @param {() => T} fn
 * @param {string} coordDir Canonical coordination directory bound to this lock.
 * @returns {T}
 */
export function runWithActiveWindowsCoordParent(profile, parent, fn, coordDir) {
  if (!profile || !parent || !coordDir) return fn();
  // Use the OS spelling for ancestry (including 8.3 names), but bind it to the locked directory.
  const entryPath = path.join(profile, path.basename(coordDir));
  const chain = captureAncestryChain(entryPath);
  const locked = captureDirFingerprint(coordDir);
  if (!chain || !locked || !isSameDirInode(locked, chain[0])) return fn();
  activeWindowsCoordParents.push({ profile, parent, chain, epoch: cacheEpoch });
  try {
    return fn();
  } finally {
    activeWindowsCoordParents.pop();
  }
}

/**
 * Validate ownership and discretionary ACLs for `dirPath` and every ancestor above it on Windows,
 * rejecting any directory that allows untrusted replacement or competing sibling creation.
 * Returns the validated current-user SID.
 *
 * @param {string} dirPath
 * @param {Record<string, any>} [winOps]
 * @returns {string}
 */
export function assertWindowsTrustedParentDir(dirPath, winOps) {
  const resolved = path.resolve(dirPath);
  if (/[\r\n]/.test(resolved)) {
    throw Object.assign(new Error('Refusing a staging parent path containing a line break.'), { code: 'EACCES' });
  }
  const result = runTrustedPowerShell(checkProfile, {
    ...winOps,
    env: { HM_COORD_DEEPEST: resolved, HM_COORD_PRIVATE_DIRS: '1' },
  });
  const selfSid = result.get('self') || '';
  if (result.get('trusted') !== 'yes' || !/^S-\d-\d+(?:-\d+)+$/.test(selfSid)) {
    throw Object.assign(
      new Error(`Export destination parent directory failed Windows ACL trust verification: ${resolved}`),
      { code: 'EACCES' }
    );
  }
  return selfSid;
}

/**
 * @param {string} coordName
 * @returns {boolean}
 */
function isValidCoordName(coordName) {
  if (typeof coordName !== 'string' || !coordName || coordName.includes('\0')) return false;
  if (coordName === '.' || coordName === '..') return false;
  if (coordName.includes('/') || coordName.includes('\\')) return false;
  return path.basename(coordName) === coordName;
}

/**
 * @param {any} nsVal
 * @param {any} msVal
 * @returns {bigint}
 */
function toBigIntNs(nsVal, msVal) {
  if (typeof nsVal === 'bigint') return nsVal;
  const num = Number(msVal);
  return Number.isFinite(num) ? BigInt(Math.trunc(num * 1e6)) : 0n;
}

/**
 * Capture a non-following stat fingerprint for a single directory. Returns `null` if the path
 * is missing, a symlink/junction, or not a directory.
 *
 * @param {string} dirPath
 * @returns {DirFingerprint | null}
 */
function captureDirFingerprint(dirPath) {
  let st;
  try {
    st = fs.lstatSync(dirPath, { bigint: true, throwIfNoEntry: false });
  } catch {
    return null;
  }
  if (!st || st.isSymbolicLink() || !st.isDirectory()) return null;
  return {
    dir: dirPath,
    dev: st.dev,
    ino: st.ino,
    mode: st.mode,
    uid: st.uid,
    gid: st.gid,
    birthtimeNs: toBigIntNs(st.birthtimeNs, st.birthtimeMs),
    mtimeNs: toBigIntNs(st.mtimeNs, st.mtimeMs),
    ctimeNs: toBigIntNs(st.ctimeNs, st.ctimeMs),
  };
}

/**
 * Walk `deepestPath` up to its filesystem root, capturing a non-following stat fingerprint for
 * every directory in the chain. Fails closed (`null`) if any component is missing, a symlink/junction,
 * not a directory, or deeper than `MAX_ANCESTRY_DEPTH`.
 *
 * @param {string} deepestPath
 * @returns {DirFingerprint[] | null}
 */
function captureAncestryChain(deepestPath) {
  /** @type {DirFingerprint[]} */
  const chain = [];
  let cur = deepestPath;
  for (let i = 0; i < MAX_ANCESTRY_DEPTH; i++) {
    const fp = captureDirFingerprint(cur);
    if (!fp) return null;
    chain.push(fp);
    const parent = path.dirname(cur);
    if (parent === cur) return chain;
    cur = parent;
  }
  return null;
}

/**
 * Compare filesystem identity without raw path spelling so an NTFS 8.3 short profile path matches
 * its canonical realpath after the full OS-spelling ancestry has already been inspected.
 *
 * @param {DirFingerprint} a
 * @param {DirFingerprint} b
 * @returns {boolean}
 */
function isSameDirInode(a, b) {
  return (
    a.dev === b.dev &&
    a.ino === b.ino &&
    a.mode === b.mode &&
    a.uid === b.uid &&
    a.gid === b.gid &&
    a.birthtimeNs === b.birthtimeNs
  );
}

/**
 * @param {DirFingerprint} a
 * @param {DirFingerprint} b
 * @returns {boolean}
 */
function isSameDirIdentity(a, b) {
  return a.dir === b.dir && isSameDirInode(a, b);
}

/**
 * A missing entry may appear between probes. Every existing ancestor must keep its identity.
 * @param {DirFingerprint[]} before
 * @param {DirFingerprint[]} after
 */
function sameRetryAncestry(before, after) {
  const offset = after.length - before.length;
  return offset >= 0 && before.every((fp, i) => isSameDirIdentity(fp, after[i + offset]));
}

/**
 * Strict equality across identity AND timestamps so ANY metadata/ACL/reparse/content change
 * (including a DACL change followed by child-file creation) invalidates the cache fail-closed.
 *
 * @param {DirFingerprint} a
 * @param {DirFingerprint} b
 * @returns {boolean}
 */
function isExactDirFingerprintMatch(a, b) {
  return isSameDirIdentity(a, b) && a.mtimeNs === b.mtimeNs && a.ctimeNs === b.ctimeNs;
}

/**
 * Verify that `curChain` matches a previously validated `cached` entry with zero identity,
 * reparse-point, ACL/metadata, timestamp, realpath, or TTL drift.
 *
 * @param {ValidatedCoordParentEntry} cached
 * @param {DirFingerprint[]} curChain
 * @param {boolean} entryExisted
 * @param {number} nowMs
 * @param {number} ttlMs
 * @returns {boolean}
 */
function matchesValidatedCache(cached, curChain, entryExisted, nowMs, ttlMs) {
  if (!Number.isFinite(ttlMs) || ttlMs <= 0) return false;
  const age = nowMs - cached.validatedAt;
  if (!Number.isFinite(age) || age < 0 || age >= ttlMs) return false;
  if (cached.entryExisted !== entryExisted) return false;
  if (cached.chain.length !== curChain.length) return false;

  for (let i = 0; i < curChain.length; i++) {
    if (!isExactDirFingerprintMatch(cached.chain[i], curChain[i])) return false;
  }

  try {
    if (fs.realpathSync.native(cached.profile) !== cached.parent) return false;
    if (entryExisted && fs.realpathSync.native(cached.entryPath) !== cached.entryRealpath) return false;
  } catch {
    return false;
  }

  return true;
}

/**
 * Store a validated entry in the bounded process cache.
 *
 * @param {string} cacheKey
 * @param {ValidatedCoordParentEntry} entry
 */
function storeValidatedEntry(cacheKey, entry) {
  validatedCoordParentCache.delete(cacheKey);
  while (validatedCoordParentCache.size >= MAX_CACHE_ENTRIES) {
    const oldest = validatedCoordParentCache.keys().next().value;
    if (oldest === undefined) break;
    validatedCoordParentCache.delete(oldest);
  }
  validatedCoordParentCache.set(cacheKey, entry);
}

/**
 * Resolve the current OS profile and fast-check `profile`, `entry`, and every ancestor via
 * non-following `lstatSync`. Returns `null` if any fast check fails closed.
 *
 * @param {string} coordName
 * @param {boolean} create
 */
function inspectProfileAndAncestry(coordName, create) {
  if (!isValidCoordName(coordName)) return null;
  const profile = os.userInfo().homedir;
  if (!profile || !path.isAbsolute(profile) || profile === path.parse(profile).root) return null;
  const profileSt = fs.lstatSync(profile, { bigint: true, throwIfNoEntry: false });
  if (!profileSt || profileSt.isSymbolicLink() || !profileSt.isDirectory()) return null;
  const entryPath = path.join(profile, coordName);
  const entrySt = fs.lstatSync(entryPath, { bigint: true, throwIfNoEntry: false });
  if (entrySt ? entrySt.isSymbolicLink() || !entrySt.isDirectory() : !create) return null;
  const entryExisted = Boolean(entrySt);
  const deepest = entryExisted ? entryPath : profile;
  const chain = captureAncestryChain(deepest);
  if (!chain) return null;
  return {
    profile,
    entryPath,
    entryExisted,
    deepest,
    chain,
    cacheKey: `${profile}\0${coordName}`,
  };
}

/**
 * Finalize a `trusted=yes` verification by re-checking the ancestry chain strictly.
 * Returns `{ status: 'ok', parent }` when untouched, `{ status: 'retry' }` when only directory
 * timestamps changed with identical identity (e.g. concurrent lockfile churn — caller may retry
 * full verification on a fresh snapshot), or `{ status: 'unsafe' }` on any identity/symlink swap.
 *
 * @param {{
 *   profile: string,
 *   entryPath: string,
 *   entryExisted: boolean,
 *   deepest: string,
 *   chain: DirFingerprint[],
 *   cacheKey: string,
 * }} snapshot
 * @param {string} coordName
 * @param {number} startEpoch
 * @param {number} nowMs
 * @param {number} ttlMs
 * @param {boolean} shouldCache
 * @returns {{ status: 'ok', parent: string } | { status: 'retry' } | { status: 'unsafe' }}
 */
function finalizeTrustedVerification(snapshot, coordName, startEpoch, nowMs, ttlMs, shouldCache) {
  if (cacheEpoch !== startEpoch) return { status: 'unsafe' };
  const postEntrySt = fs.lstatSync(snapshot.entryPath, { bigint: true, throwIfNoEntry: false });
  if (postEntrySt && (postEntrySt.isSymbolicLink() || !postEntrySt.isDirectory())) {
    return { status: 'unsafe' };
  }
  const postEntryExists = Boolean(postEntrySt);
  if (!snapshot.entryExisted && postEntryExists) {
    // Another process created a real coordination directory during verification; retry to check its ACL.
    return { status: 'retry' };
  }
  if (postEntryExists !== snapshot.entryExisted) return { status: 'unsafe' };

  const postChain = captureAncestryChain(snapshot.deepest);
  if (!postChain || postChain.length !== snapshot.chain.length) return { status: 'unsafe' };

  let exact = true;
  for (let i = 0; i < postChain.length; i++) {
    if (!isSameDirIdentity(snapshot.chain[i], postChain[i])) return { status: 'unsafe' };
    if (!isExactDirFingerprintMatch(snapshot.chain[i], postChain[i])) exact = false;
  }
  if (!exact) return { status: 'retry' };

  const canonicalParent = fs.realpathSync.native(snapshot.profile);
  const entryRealpath = snapshot.entryExisted ? fs.realpathSync.native(snapshot.entryPath) : null;

  if (shouldCache && Number.isFinite(ttlMs) && ttlMs > 0) {
    storeValidatedEntry(snapshot.cacheKey, {
      profile: snapshot.profile,
      coordName,
      parent: canonicalParent,
      entryPath: snapshot.entryPath,
      entryExisted: snapshot.entryExisted,
      entryRealpath,
      chain: postChain,
      validatedAt: nowMs,
    });
  }
  return { status: 'ok', parent: canonicalParent };
}

/**
 * Default synchronous verifier: reuses the persistent worker-hosted PowerShell helper (zero
 * per-call PowerShell startup overhead while performing live ACL/owner/reparse checks), falling
 * back to `runTrustedPowerShell` only if `SharedArrayBuffer` is unavailable.
 *
 * @param {string} deepest
 * @param {'1' | '2'} privateDirs
 * @returns {Map<string, string>}
 */
function verifyCoordChainSyncDefault(deepest, privateDirs) {
  if (typeof SharedArrayBuffer === 'function') {
    try {
      return getDefaultWindowsCoordVerifier().verifySync(deepest, privateDirs);
    } catch (err) {
      if (err?.code !== 'HM_COORD_WORKER_UNAVAILABLE') throw err;
    }
  }
  return runTrustedPowerShell(checkProfile, {
    env: { HM_COORD_DEEPEST: deepest, HM_COORD_PRIVATE_DIRS: privateDirs },
  });
}

/**
 * Default asynchronous verifier: reuses the same persistent worker-hosted PowerShell helper
 * without blocking the event loop, falling back to `runTrustedPowerShellAsync` only if worker
 * creation itself is unavailable (never retrying ACL denials or cancellations).
 *
 * @param {string} deepest
 * @param {'1' | '2'} privateDirs
 * @param {{ signal?: AbortSignal | null, unref?: boolean }} opts
 * @returns {Promise<Map<string, string>>}
 */
async function verifyCoordChainAsyncDefault(deepest, privateDirs, opts) {
  try {
    return await getDefaultWindowsCoordVerifier().verifyAsync(deepest, privateDirs, opts);
  } catch (err) {
    if (err?.code !== 'HM_COORD_WORKER_UNAVAILABLE') throw err;
    return runTrustedPowerShellAsync(checkProfile, {
      env: { HM_COORD_DEEPEST: deepest, HM_COORD_PRIVATE_DIRS: privateDirs },
      signal: opts.signal ?? null,
      unref: Boolean(opts.unref),
    });
  }
}

/**
 * Fast synchronous check for whether the current OS profile + `coordName` already has a valid,
 * non-expired, strictly stat-verified cache entry (never spawns PowerShell).
 *
 * @param {string} coordName
 * @param {boolean} create
 * @param {{ now?: () => number, ttlMs?: number }} [opts]
 * @returns {boolean}
 */
export function hasFreshWindowsCoordParentCache(coordName, create, opts = {}) {
  try {
    const snapshot = inspectProfileAndAncestry(coordName, create);
    if (!snapshot) return false;
    const cached = validatedCoordParentCache.get(snapshot.cacheKey);
    if (!cached) return false;
    const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
    const ttlMs = typeof opts.ttlMs === 'number' ? opts.ttlMs : WINDOWS_COORD_PARENT_CACHE_TTL_MS;
    return matchesValidatedCache(cached, snapshot.chain, snapshot.entryExisted, nowFn(), ttlMs);
  } catch {
    return false;
  }
}

/**
 * Return `true` when `<profile>\<coordName>` exists (or cannot be confirmed absent) so a
 * fail-closed marker reader knows a wipe marker might exist even when synchronous verification
 * is blocked or failed.
 *
 * @param {string} coordName
 * @returns {boolean}
 */
export function hasPotentialWindowsCoordEntry(coordName) {
  try {
    if (!isValidCoordName(coordName)) return true;
    const profile = os.userInfo().homedir;
    if (!profile || !path.isAbsolute(profile)) return true;
    const entrySt = fs.lstatSync(path.join(profile, coordName), { throwIfNoEntry: false });
    return Boolean(entrySt);
  } catch {
    return true;
  }
}

/**
 * Asynchronously verify and cache the Windows coordination parent without blocking the event loop.
 * Deduplicates concurrent verifications for the same `(profile, coordName, entryExisted, unref)`
 * tuple. Retries full verification with bounded backoff on transient same-identity timestamp
 * churn (e.g. concurrent lockfile release), and fails closed (`null`) on any ACL/identity/TOCTOU error.
 *
 * @param {string} coordName
 * @param {boolean} create
 * @param {{
 *   runPowerShellAsync?: typeof runTrustedPowerShellAsync,
 *   now?: () => number,
 *   ttlMs?: number,
 *   signal?: AbortSignal | null,
 *   unref?: boolean,
 *   bypassCache?: boolean,
 * }} [opts]
 * @returns {Promise<string | null>}
 */
export async function warmWindowsCoordParentAsync(coordName, create, opts = {}) {
  if (opts.signal?.aborted) return null;
  let initialSnapshot;
  try {
    initialSnapshot = inspectProfileAndAncestry(coordName, create);
  } catch {
    return null;
  }
  if (!initialSnapshot) return null;

  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const ttlMs = typeof opts.ttlMs === 'number' ? opts.ttlMs : WINDOWS_COORD_PARENT_CACHE_TTL_MS;
  const bypassCache = Boolean(opts.bypassCache);
  const unref = Boolean(opts.unref);

  if (bypassCache) {
    // A forced check supersedes active and in-flight trust as well as stored entries.
    clearWindowsCoordParentCache();
  } else {
    const cached = validatedCoordParentCache.get(initialSnapshot.cacheKey);
    if (cached && matchesValidatedCache(cached, initialSnapshot.chain, initialSnapshot.entryExisted, nowFn(), ttlMs)) {
      return cached.parent;
    }
    validatedCoordParentCache.delete(initialSnapshot.cacheKey);
  }

  const injectedAsync = typeof opts.runPowerShellAsync === 'function' ? opts.runPowerShellAsync : null;
  const runnerIdentity = injectedAsync || verifyCoordChainAsyncDefault;
  const flightKey = `${initialSnapshot.cacheKey}\0${initialSnapshot.entryExisted ? '2' : '1'}\0${unref ? 'u' : 'r'}`;
  const canShareInFlight = !bypassCache && !opts.signal;
  if (canShareInFlight) {
    const existing = inFlightAsyncVerifications.get(flightKey);
    if (existing && existing.runPsAsync === runnerIdentity) return existing.promise;
  }

  const startEpoch = cacheEpoch;
  const work = Promise.resolve()
    .then(async () => {
      let snapshot = initialSnapshot;
      for (let attempt = 0; ; attempt++) {
        if (opts.signal?.aborted) return null;
        const privateDirs = snapshot.entryExisted ? '2' : '1';
        const result = injectedAsync
          ? await injectedAsync(checkProfile, {
              env: { HM_COORD_DEEPEST: snapshot.deepest, HM_COORD_PRIVATE_DIRS: privateDirs },
              signal: opts.signal ?? null,
              unref,
            })
          : await verifyCoordChainAsyncDefault(snapshot.deepest, privateDirs, {
              signal: opts.signal ?? null,
              unref,
            });
        if (opts.signal?.aborted || result?.get?.('trusted') !== 'yes') return null;
        const fin = finalizeTrustedVerification(snapshot, coordName, startEpoch, nowFn(), ttlMs, !bypassCache);
        if (fin.status === 'ok') return fin.parent;
        if (fin.status === 'unsafe' || attempt >= ASYNC_RETRY_DELAYS_MS.length) return null;
        await delay(ASYNC_RETRY_DELAYS_MS[attempt], undefined, { signal: opts.signal ?? undefined, ref: !unref });
        if (startEpoch !== cacheEpoch || opts.signal?.aborted) return null;
        const nextSnap = inspectProfileAndAncestry(coordName, create);
        if (!nextSnap || !sameRetryAncestry(snapshot.chain, nextSnap.chain)) return null;
        snapshot = nextSnap;
      }
    })
    .catch(() => null);

  if (canShareInFlight) {
    inFlightAsyncVerifications.set(flightKey, { promise: work, runPsAsync: runnerIdentity });
    work.finally(() => {
      if (inFlightAsyncVerifications.get(flightKey)?.promise === work) {
        inFlightAsyncVerifications.delete(flightKey);
      }
    });
  }
  return work;
}

/**
 * Validate the Windows OS account profile (and existing coordination directory, if present)
 * before using it as a parent for predictable lock and epoch names.
 *
 * Caching & fail-closed guarantees:
 * - Reuses a bounded-TTL cached validation ONLY after strict equality verification of
 *   `(dir, dev, ino, mode, uid, gid, birthtimeNs, mtimeNs, ctimeNs)` + `realpathSync.native` on
 *   every directory in the chain.
 * - Any stat/timestamp/identity/reparse-point change, TTL expiration, or explicit invalidation
 *   evicts the cache entry and re-runs live trusted ACL verification through the persistent
 *   worker-hosted PowerShell verifier (avoiding per-call PowerShell process spawns).
 * - Inside `runWithoutSyncWindowsCoordParent`, cache misses NEVER block on synchronous verification:
 *   they fail closed (`null`) and trigger an asynchronous background verification instead.
 *
 * @param {string} coordName Name of the directory that holds lock and epoch files.
 * @param {boolean} create Whether an absent coordination directory can be created.
 * @param {{
 *   runPowerShell?: typeof runTrustedPowerShell,
 *   runPowerShellAsync?: typeof runTrustedPowerShellAsync,
 *   now?: () => number,
 *   ttlMs?: number,
 *   allowSyncPowerShell?: boolean,
 *   scheduleBackgroundWarmup?: boolean,
 *   bypassCache?: boolean,
 * }} [opts]
 * @returns {string | null}
 */
export function windowsCoordParent(coordName, create, opts = {}) {
  let snapshot = inspectProfileAndAncestry(coordName, create);
  if (!snapshot) return null;

  const active = activeWindowsCoordParents[activeWindowsCoordParents.length - 1];
  if (
    !opts.bypassCache && active && active.epoch === cacheEpoch && active.profile === snapshot.profile &&
    snapshot.entryExisted && active.chain.length === snapshot.chain.length &&
    active.chain.every((fp, i) => isExactDirFingerprintMatch(fp, snapshot.chain[i]))
  ) return active.parent;

  const nowFn = typeof opts.now === 'function' ? opts.now : Date.now;
  const ttlMs = typeof opts.ttlMs === 'number' ? opts.ttlMs : WINDOWS_COORD_PARENT_CACHE_TTL_MS;
  const bypassCache = Boolean(opts.bypassCache);

  if (bypassCache) {
    // A forced check supersedes active and in-flight trust as well as stored entries.
    clearWindowsCoordParentCache();
  } else {
    const cached = validatedCoordParentCache.get(snapshot.cacheKey);
    if (cached && matchesValidatedCache(cached, snapshot.chain, snapshot.entryExisted, nowFn(), ttlMs)) {
      return cached.parent;
    }
    validatedCoordParentCache.delete(snapshot.cacheKey);
  }

  const syncBlocked =
    opts.allowSyncPowerShell === false ||
    (opts.allowSyncPowerShell !== true && isWindowsCoordParentSyncBlocked());
  if (syncBlocked) {
    if (
      opts.scheduleBackgroundWarmup !== false &&
      (process.platform === 'win32' || typeof opts.runPowerShellAsync === 'function')
    ) {
      warmWindowsCoordParentAsync(coordName, create, {
        unref: true,
        bypassCache,
        ...(opts.runPowerShellAsync ? { runPowerShellAsync: opts.runPowerShellAsync } : {}),
        ...(opts.now ? { now: opts.now } : {}),
        ...(opts.ttlMs !== undefined ? { ttlMs: opts.ttlMs } : {}),
      }).catch(() => {
        /* Background warmup is best-effort and never throws into interactive handlers. */
      });
    }
    return null;
  }

  const injectedSync = typeof opts.runPowerShell === 'function' ? opts.runPowerShell : null;
  const startEpoch = cacheEpoch;
  for (let attempt = 0; ; attempt++) {
    const privateDirs = snapshot.entryExisted ? '2' : '1';
    const result = injectedSync
      ? injectedSync(checkProfile, {
          env: { HM_COORD_DEEPEST: snapshot.deepest, HM_COORD_PRIVATE_DIRS: privateDirs },
        })
      : verifyCoordChainSyncDefault(snapshot.deepest, privateDirs);
    if (result?.get?.('trusted') !== 'yes') return null;
    const fin = finalizeTrustedVerification(snapshot, coordName, startEpoch, nowFn(), ttlMs, !bypassCache);
    if (fin.status === 'ok') return fin.parent;
    if (fin.status === 'unsafe' || attempt + 1 === MAX_VERIFY_ATTEMPTS) return null;
    const nextSnap = inspectProfileAndAncestry(coordName, create);
    if (!nextSnap || !sameRetryAncestry(snapshot.chain, nextSnap.chain)) return null;
    snapshot = nextSnap;
  }
}
