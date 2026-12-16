// Post-snapshot added-file detection for `diffBackupSnapshot` / `diffBackupSnapshotAsync` (#645).
// Keeps sync and async diff strictly in sync while enforcing path exclusions, single-fd reads, and secret redaction.

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { sanitizeText } from './text.js';
import { computeLineDiff, renderUnifiedDiff } from './diff.js';
import { decodeBackupTextBuffer, isBinaryBufferForBackup } from './backup-catalog-helpers.js';

const LIVE_DISCOVERY_ERROR_REASONS = new Set([
  'read-error',
  'readdir-error',
  'stat-error',
  'permission-denied',
  'walk-limit',
  'max-depth',
]);

/**
 * Diff one live path that did not exist in the snapshot (`status: 'added'`).
 *
 * @param {string} livePath
 * @param {{
 *   id: string,
 *   opts: Record<string, any>,
 *   refusedDiffEntry: (p: string, kind: string) => any,
 *   readFileSingleFd: (p: string, limit: number) => any,
 *   maxFileBytes: number,
 *   isBinaryBuffer: (buf: Buffer) => boolean,
 *   redactForBackupDiff: (text: string, p: string, category?: string | null) => string,
 *   isCapturableLink?: (linkPath: string, rawTarget: string) => boolean,
 * }} ctx
 * @param {string | null} [category]
 * @returns {Record<string, any> | null}
 */
function buildAddedDiffEntry(livePath, ctx, category = null) {
  const safePath = sanitizeText(String(livePath || '')).replace(/[\r\n]+/g, ' ');
  let lst;
  try {
    lst = fs.lstatSync(livePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    return {
      path: livePath,
      kind: 'file',
      status: 'error',
      identical: false,
      error: err?.code || err?.message || 'lstat error',
      unifiedLines: [],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    };
  }

  if (lst.isSymbolicLink()) {
    const refusedLink = ctx.refusedDiffEntry(livePath, 'symlink');
    if (refusedLink) return isScopeRefusal(refusedLink) ? refusedLink : null;
    let rawTarget = '';
    try {
      rawTarget = fs.readlinkSync(livePath);
    } catch (err) {
      return {
        path: livePath,
        kind: 'symlink',
        status: 'error',
        identical: false,
        error: err?.code || err?.message || 'readlink error',
        unifiedLines: [],
        stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
      };
    }
    if (typeof ctx.isCapturableLink === 'function' && !ctx.isCapturableLink(livePath, rawTarget)) return null;
    const targetText = sanitizeText(rawTarget).replace(/[\r\n]+/g, ' ');
    return {
      path: livePath,
      kind: 'symlink',
      status: 'added',
      identical: false,
      unifiedLines: [
        `--- backup:${ctx.id} (absent: ${safePath})`,
        `+++ live (${safePath})`,
        `+symlink -> ${targetText}`,
      ],
      stats: { added: 1, removed: 0, modified: 0, unchanged: 0 },
    };
  }

  if (!lst.isFile()) return null;
  const refusedBefore = ctx.refusedDiffEntry(livePath, 'file');
  if (refusedBefore) return isScopeRefusal(refusedBefore) ? refusedBefore : null;
  const liveRead = ctx.readFileSingleFd(livePath, ctx.maxFileBytes);
  const refusedAfter = ctx.refusedDiffEntry(livePath, 'file');
  if (refusedAfter) return isScopeRefusal(refusedAfter) ? refusedAfter : null;
  if (liveRead.status !== 'file') {
    const reason = liveRead.reason || 'read-error';
    if (reason === 'not-found' || reason === 'too-large' || reason === 'exceeds-size-cap' || reason === 'not-regular-file' || reason === 'symlink') return null;
    return {
      path: livePath,
      kind: 'file',
      status: 'error',
      identical: false,
      error: reason,
      unifiedLines: [],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    };
  }
  if (isBinaryBufferForBackup(liveRead.buffer, ctx.isBinaryBuffer, livePath, category)) return null;

  const liveText = ctx.redactForBackupDiff(decodeBackupTextBuffer(liveRead.buffer, livePath, category).text, livePath, category);
  const diff = computeLineDiff('', liveText, { contextLines: ctx.opts.contextLines ?? 3 });
  const unifiedLines = renderUnifiedDiff(diff, {
    leftLabel: `backup:${ctx.id} (absent: ${safePath})`,
    rightLabel: `live (${safePath})`,
    changesOnly: ctx.opts.changesOnly ?? true,
    width: ctx.opts.width,
  });
  return {
    path: livePath,
    kind: 'file',
    status: 'added',
    identical: false,
    differsOnlyInRedacted: false,
    diff,
    unifiedLines,
    stats: diff.stats,
  };
}

function isScopeRefusal(entry) {
  return Boolean(entry && typeof entry.error === 'string' && entry.error.includes('(outside-root)'));
}

function normalizePrefixKey(key) {
  const raw = String(key || '');
  // On POSIX, backslashes are literal filename characters; only normalize separators on Windows.
  return (IS_WIN ? raw.replace(/\\/g, '/') : raw).replace(/\/+$/, '');
}

function buildNormalizedSkippedPrefixes(skippedPrefixes) {
  if (!Array.isArray(skippedPrefixes) || skippedPrefixes.length === 0) return [];
  return skippedPrefixes.map(normalizePrefixKey).filter(Boolean);
}

function isUnderSkippedPrefix(key, normalizedPrefixes) {
  if (normalizedPrefixes.length === 0) return false;
  const norm = normalizePrefixKey(key);
  for (const prefix of normalizedPrefixes) {
    if (norm === prefix || norm.startsWith(`${prefix}/`)) return true;
  }
  return false;
}

/**
 * Restrict added-file discovery to the capture scope recorded on `snapshot`, preventing host config
 * or switched env profiles (e.g. `CODEX_HOME`) from appearing as post-snapshot added files.
 *
 * @param {Record<string, any>} snapshot
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function buildDiffDiscoveryOpts(snapshot, opts = {}) {
  const scope = snapshot?.discoveryScope;
  if (scope && typeof scope === 'object') {
    return {
      ...opts,
      ...(scope.homeDir === null ? { homeDir: null } : typeof scope.homeDir === 'string' && scope.homeDir ? { homeDir: scope.homeDir } : {}),
      ...(scope.configDir === null ? { configDir: null } : typeof scope.configDir === 'string' && scope.configDir ? { configDir: scope.configDir } : {}),
      ...(scope.appData === null ? { appData: null } : typeof scope.appData === 'string' && scope.appData ? { appData: scope.appData } : {}),
      ...(scope.localAppData === null ? { localAppData: null } : typeof scope.localAppData === 'string' && scope.localAppData ? { localAppData: scope.localAppData } : {}),
      ...(scope.xdgConfigHome === null ? { xdgConfigHome: null } : typeof scope.xdgConfigHome === 'string' && scope.xdgConfigHome ? { xdgConfigHome: scope.xdgConfigHome } : {}),
      codexHome: scope.codexHome === null ? null : typeof scope.codexHome === 'string' ? scope.codexHome : '',
      ...(scope.documentsDir === null ? { documentsDir: null } : typeof scope.documentsDir === 'string' && scope.documentsDir ? { documentsDir: scope.documentsDir } : {}),
      ...(scope.oneDriveDir === null ? { oneDriveDir: null } : typeof scope.oneDriveDir === 'string' && scope.oneDriveDir ? { oneDriveDir: scope.oneDriveDir } : {}),
      ...(typeof scope.skipSkills === 'boolean' ? { skipSkills: scope.skipSkills } : {}),
      // Preserve the snapshot's shell-profile policy (snapshots predating shell-profile discovery default to false).
      includeShellProfiles: typeof scope.includeShellProfiles === 'boolean' ? scope.includeShellProfiles : false,
      ...(Number.isFinite(Number(scope.maxWalkDepth)) ? { maxWalkDepth: Number(scope.maxWalkDepth) } : {}),
      ...(Number.isFinite(Number(scope.maxWalkEntries)) ? { maxWalkEntries: Number(scope.maxWalkEntries) } : {}),
    };
  }
  if (typeof opts?.homeDir === 'string' && opts.homeDir.trim() && !(typeof opts?.configDir === 'string' && opts.configDir.trim())) {
    return {
      ...opts,
      configDir: path.join(path.resolve(opts.homeDir.trim()), '.config', 'harness-mgr'),
    };
  }
  return opts;
}

/**
 * Collect directory/path prefixes whose capture was incomplete (walk limits, dir caps, or I/O
 * skips), so rediscovery during diff treats files inside them as unknown rather than `added`.
 *
 * @param {Record<string, any>} snapshot
 * @param {(p: string) => string} exactFsKey
 * @returns {{ skippedPrefixes: string[], captureTruncated: boolean }}
 */
export function collectIncompleteCapturePrefixes(snapshot, exactFsKey) {
  const prefixes = new Set();
  for (const sk of snapshot?.skipped || []) {
    if (typeof sk?.path === 'string' && sk.path) prefixes.add(exactFsKey(sk.path));
  }
  for (const root of snapshot?.discoveryScope?.incompleteRoots || []) {
    if (typeof root === 'string' && root) prefixes.add(exactFsKey(root));
  }
  for (const root of snapshot?.incompleteRoots || []) {
    if (typeof root === 'string' && root) prefixes.add(exactFsKey(root));
  }
  const captureTruncated = Boolean(snapshot?.discoveryScope?.captureTruncated || snapshot?.captureTruncated);
  return { skippedPrefixes: [...prefixes], captureTruncated };
}

/**
 * Convert live discovery I/O or truncation errors (e.g. unreadable directory at diff time) into
 * `status: 'error'` diff entries while continuing to ignore intentional exclusions.
 *
 * @param {Array<{ path?: string, reason?: string, isScopeError?: boolean }>} discoveredSkipped
 * @param {Set<string>} knownKeys
 * @param {string[]} skippedPrefixes
 * @param {(p: string) => string} exactFsKey
 * @returns {Array<Record<string, any>>}
 */
export function buildLiveDiscoveryErrorEntries(discoveredSkipped, knownKeys, skippedPrefixes, exactFsKey) {
  const errors = [];
  const seen = new Set(knownKeys);
  const normPrefixes = buildNormalizedSkippedPrefixes(skippedPrefixes);
  for (const sk of discoveredSkipped || []) {
    if (!sk || typeof sk.path !== 'string' || !sk.path) continue;
    if (!sk.isScopeError && !LIVE_DISCOVERY_ERROR_REASONS.has(String(sk.reason || ''))) continue;
    const key = exactFsKey(sk.path);
    if (seen.has(key) || isUnderSkippedPrefix(key, normPrefixes)) continue;
    seen.add(key);
    errors.push({
      path: sk.path,
      kind: 'file',
      status: 'error',
      identical: false,
      error: String(sk.reason),
      unifiedLines: [],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    });
  }
  return errors;
}

/**
 * Compute post-snapshot added diff entries from a discovered live target list.
 * Only runs for full-discovery snapshots (`snapshot.targeted !== true`) when no narrower targetPath was requested.
 * Paths under directories skipped during snapshot discovery are treated as unknown rather than added.
 *
 * @param {Array<{ path: string, category?: string, shellProfile?: boolean }>} discoveredTargets
 * @param {Set<string>} knownKeys
 * @param {(p: string) => string} exactFsKey
 * @param {Parameters<typeof buildAddedDiffEntry>[1] & { skippedPrefixes?: string[] }} ctx
 * @returns {Array<Record<string, any>>}
 */
export function buildAddedDiffEntriesFromTargets(discoveredTargets, knownKeys, exactFsKey, ctx) {
  const added = [];
  const seen = new Set(knownKeys);
  const skippedPrefixes = buildNormalizedSkippedPrefixes(ctx.skippedPrefixes);
  for (const t of discoveredTargets || []) {
    const p = t?.path;
    if (typeof p !== 'string' || !p) continue;
    const key = exactFsKey(p);
    if (seen.has(key) || isUnderSkippedPrefix(key, skippedPrefixes)) continue;
    seen.add(key);
    const entry = buildAddedDiffEntry(p, ctx, t?.shellProfile ? 'shell-profile' : t?.category || null);
    if (entry) added.push(entry);
  }
  return added;
}

async function buildAddedDiffEntryAsync(livePath, ctx, category = null) {
  if (ctx.signal?.aborted) return null;
  const safePath = sanitizeText(String(livePath || '')).replace(/[\r\n]+/g, ' ');
  let lst;
  try {
    lst = await fs.promises.lstat(livePath);
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ENOTDIR') return null;
    return {
      path: livePath,
      kind: 'file',
      status: 'error',
      identical: false,
      error: err?.code || err?.message || 'lstat error',
      unifiedLines: [],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    };
  }
  if (ctx.signal?.aborted) return null;

  if (lst.isSymbolicLink()) {
    const refusedLink = ctx.refusedDiffEntry(livePath, 'symlink');
    if (refusedLink) return isScopeRefusal(refusedLink) ? refusedLink : null;
    let rawTarget = '';
    try {
      rawTarget = await fs.promises.readlink(livePath);
    } catch (err) {
      return {
        path: livePath,
        kind: 'symlink',
        status: 'error',
        identical: false,
        error: err?.code || err?.message || 'readlink error',
        unifiedLines: [],
        stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
      };
    }
    if (typeof ctx.isCapturableLink === 'function' && !ctx.isCapturableLink(livePath, rawTarget)) return null;
    const targetText = sanitizeText(rawTarget).replace(/[\r\n]+/g, ' ');
    return {
      path: livePath,
      kind: 'symlink',
      status: 'added',
      identical: false,
      unifiedLines: [
        `--- backup:${ctx.id} (absent: ${safePath})`,
        `+++ live (${safePath})`,
        `+symlink -> ${targetText}`,
      ],
      stats: { added: 1, removed: 0, modified: 0, unchanged: 0 },
    };
  }

  if (!lst.isFile()) return null;
  const refusedBefore = ctx.refusedDiffEntry(livePath, 'file');
  if (refusedBefore) return isScopeRefusal(refusedBefore) ? refusedBefore : null;
  const liveRead = await ctx.readFileSingleFdAsync(livePath, ctx.maxFileBytes);
  if (ctx.signal?.aborted) return null;
  const refusedAfter = ctx.refusedDiffEntry(livePath, 'file');
  if (refusedAfter) return isScopeRefusal(refusedAfter) ? refusedAfter : null;
  if (liveRead.status !== 'file') {
    const reason = liveRead.reason || 'read-error';
    if (reason === 'not-found' || reason === 'too-large' || reason === 'exceeds-size-cap' || reason === 'not-regular-file' || reason === 'symlink') return null;
    return {
      path: livePath,
      kind: 'file',
      status: 'error',
      identical: false,
      error: reason,
      unifiedLines: [],
      stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
    };
  }
  if (isBinaryBufferForBackup(liveRead.buffer, ctx.isBinaryBuffer, livePath, category)) return null;

  const liveText = ctx.redactForBackupDiff(decodeBackupTextBuffer(liveRead.buffer, livePath, category).text, livePath, category);
  const diff = computeLineDiff('', liveText, { contextLines: ctx.opts.contextLines ?? 3 });
  const unifiedLines = renderUnifiedDiff(diff, {
    leftLabel: `backup:${ctx.id} (absent: ${safePath})`,
    rightLabel: `live (${safePath})`,
    changesOnly: ctx.opts.changesOnly ?? true,
    width: ctx.opts.width,
  });
  return {
    path: livePath,
    kind: 'file',
    status: 'added',
    identical: false,
    differsOnlyInRedacted: false,
    diff,
    unifiedLines,
    stats: diff.stats,
  };
}

/**
 * Async variant that uses async file reads and yields between entries so TUI diffs never block the event loop.
 *
 * @param {Array<{ path: string, category?: string, shellProfile?: boolean }>} discoveredTargets
 * @param {Set<string>} knownKeys
 * @param {(p: string) => string} exactFsKey
 * @param {{
 *   id: string,
 *   opts: Record<string, any>,
 *   refusedDiffEntry: (p: string, kind: string) => any,
 *   readFileSingleFdAsync: (p: string, limit: number) => Promise<any>,
 *   maxFileBytes: number,
 *   isBinaryBuffer: (buf: Buffer) => boolean,
 *   redactForBackupDiff: (text: string, p: string, category?: string | null) => string,
 *   isCapturableLink?: (linkPath: string, rawTarget: string) => boolean,
 *   skippedPrefixes?: string[],
 *   signal?: AbortSignal | null,
 *   yieldTick?: (signal?: AbortSignal | null) => Promise<void>,
 * }} ctx
 * @returns {Promise<{ aborted?: boolean, entries: Array<Record<string, any>> }>}
 */
export async function buildAddedDiffEntriesFromTargetsAsync(discoveredTargets, knownKeys, exactFsKey, ctx) {
  const added = [];
  const seen = new Set(knownKeys);
  const skippedPrefixes = buildNormalizedSkippedPrefixes(ctx.skippedPrefixes);
  for (const t of discoveredTargets || []) {
    if (ctx.yieldTick) await ctx.yieldTick(ctx.signal || null);
    if (ctx.signal?.aborted) return { aborted: true, entries: added };
    const p = t?.path;
    if (typeof p !== 'string' || !p) continue;
    const key = exactFsKey(p);
    if (seen.has(key) || isUnderSkippedPrefix(key, skippedPrefixes)) continue;
    seen.add(key);
    const entry = await buildAddedDiffEntryAsync(p, ctx, t?.shellProfile ? 'shell-profile' : t?.category || null);
    if (ctx.signal?.aborted) return { aborted: true, entries: added };
    if (entry) added.push(entry);
  }
  return { aborted: false, entries: added };
}

export function discoverCaptureRootsSync(captureRoots, walkDirectoryBounded, classifyRootExclusion = null) {
  const targets = [];
  const skipped = [];
  for (const rawRoot of captureRoots || []) {
    if (typeof rawRoot !== 'string' || !rawRoot) continue;
    const absRoot = path.resolve(rawRoot);
    if (typeof classifyRootExclusion === 'function') {
      const excl = classifyRootExclusion(absRoot);
      if (excl !== null) {
        skipped.push({ path: absRoot, reason: `Refused live diff for excluded target (${excl})`, isScopeError: true });
        continue;
      }
    }
    let lst;
    try {
      lst = fs.lstatSync(absRoot);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        skipped.push({ path: absRoot, reason: err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission-denied' : 'stat-error' });
      }
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const walked = walkDirectoryBounded(absRoot);
    for (const sk of walked.skipped) skipped.push(sk);
    for (const f of walked.files) targets.push({ path: f });
  }
  return { targets, skipped };
}

export async function discoverCaptureRootsAsync(captureRoots, walkDirectoryBoundedAsync, signal = null, classifyRootExclusion = null) {
  const targets = [];
  const skipped = [];
  for (const rawRoot of captureRoots || []) {
    if (signal?.aborted) break;
    if (typeof rawRoot !== 'string' || !rawRoot) continue;
    const absRoot = path.resolve(rawRoot);
    if (typeof classifyRootExclusion === 'function') {
      const excl = classifyRootExclusion(absRoot);
      if (excl !== null) {
        skipped.push({ path: absRoot, reason: `Refused live diff for excluded target (${excl})`, isScopeError: true });
        continue;
      }
    }
    let lst;
    try {
      lst = await fs.promises.lstat(absRoot);
    } catch (err) {
      if (err?.code !== 'ENOENT' && err?.code !== 'ENOTDIR') {
        skipped.push({ path: absRoot, reason: err?.code === 'EACCES' || err?.code === 'EPERM' ? 'permission-denied' : 'stat-error' });
      }
      continue;
    }
    if (lst.isSymbolicLink() || !lst.isDirectory()) continue;
    const walked = await walkDirectoryBoundedAsync(absRoot, { signal });
    if (signal?.aborted) break;
    for (const sk of walked.skipped) skipped.push(sk);
    for (const f of walked.files) targets.push({ path: f });
  }
  return { targets, skipped };
}

export function reconcileDiffDiscoveryScope(snapshot, opts, isRootAllowed) {
  const discoverOpts = buildDiffDiscoveryOpts(snapshot, opts);
  const scope = snapshot?.discoveryScope;
  const refusedRoots = [];
  if (!scope || typeof scope !== 'object' || typeof isRootAllowed !== 'function') {
    return { discoverOpts, refusedRoots, allRootsRefused: false };
  }
  const out = { ...discoverOpts };
  const isWin = process.platform === 'win32';
  const rootFields = isWin
    ? ['homeDir', 'configDir', 'appData', 'localAppData', 'xdgConfigHome', 'codexHome', 'documentsDir', 'oneDriveDir']
    : ['homeDir', 'configDir', 'xdgConfigHome', 'codexHome', 'documentsDir', 'oneDriveDir'];
  if (!isWin) {
    out.appData = null;
    out.localAppData = null;
  }
  let checkedCount = 0;
  let refusedCount = 0;
  const seen = new Set();
  for (const field of rootFields) {
    const val = typeof scope[field] === 'string' && scope[field].trim() ? path.resolve(scope[field].trim()) : '';
    if (!val) continue;
    checkedCount += 1;
    if (!isRootAllowed(val)) {
      refusedCount += 1;
      if (!seen.has(val)) {
        seen.add(val);
        refusedRoots.push({ path: val, reason: 'Refused live diff for excluded target (outside-root)', isScopeError: true });
      }
      // Disable disallowed scope root (`null`) so discovery neither walks it nor falls back to an unrelated host/env default.
      out[field] = null;
    }
  }
  return {
    discoverOpts: out,
    refusedRoots,
    allRootsRefused: checkedCount > 0 && refusedCount === checkedCount,
  };
}

export function resolveAddedFilesScopeMeta(snapshot, exactFsKey) {
  const { skippedPrefixes, captureTruncated } = collectIncompleteCapturePrefixes(snapshot, exactFsKey);
  const hasExplicitCaptureRootsField = Array.isArray(snapshot.captureRoots);
  const hasCaptureRoots = hasExplicitCaptureRootsField && snapshot.captureRoots.length > 0;
  const hasKnownScope = snapshot.discovered === true || hasCaptureRoots;
  const isLegacyUntrackedTargeted = snapshot.targeted === true && !hasExplicitCaptureRootsField;
  const hasIncompleteRoots =
    (Array.isArray(snapshot?.discoveryScope?.incompleteRoots) && snapshot.discoveryScope.incompleteRoots.length > 0) ||
    (Array.isArray(snapshot?.incompleteRoots) && snapshot.incompleteRoots.length > 0);
  if (captureTruncated) {
    return {
      canDiscover: false,
      skippedPrefixes,
      addedFilesScope: 'incomplete',
      scopeWarning: 'Snapshot capture was truncated by store limits; post-snapshot added files were not checked.',
    };
  }
  if ((!hasKnownScope && snapshot.targeted !== true) || isLegacyUntrackedTargeted) {
    return {
      canDiscover: false,
      skippedPrefixes,
      addedFilesScope: 'unknown',
      scopeWarning: 'Snapshot predates discovery-scope tracking; post-snapshot added files were not checked.',
    };
  }
  if (hasKnownScope && hasIncompleteRoots) {
    return {
      canDiscover: true,
      skippedPrefixes,
      addedFilesScope: 'partial',
      scopeWarning: 'Some captured directories hit walk or size limits during snapshot creation; post-snapshot additions inside those roots were not checked.',
    };
  }
  return {
    canDiscover: hasKnownScope,
    skippedPrefixes,
    addedFilesScope: hasKnownScope ? 'known' : 'targeted-files',
    scopeWarning: null,
  };
}

export function isExactSingleSnapshotFileMatch(matchRes, targetPath, isAbsolutePathAnyPlatform, exactFsKey) {
  if (!matchRes.ok || matchRes.entries.length !== 1 || typeof targetPath !== 'string' || !targetPath) return false;
  if (!isAbsolutePathAnyPlatform(targetPath)) return false;
  return exactFsKey(path.resolve(targetPath)) === exactFsKey(matchRes.entries[0].path);
}

export function filterLiveDiscoveryForTargetPath(
  snapshotEntries,
  discovered,
  snapshotEntryKeys,
  skippedKeys,
  targetPath,
  snapId,
  opts,
  allowLegacyRemap,
  matchSnapshotEntries,
  exactFsKey
) {
  if (targetPath === undefined || targetPath === null) {
    return { ok: true, matchedSnapshotEntries: snapshotEntries, targets: discovered.targets, skipped: discovered.skipped };
  }
  const excludedKeys = new Set([...snapshotEntryKeys, ...skippedKeys]);
  const normSkippedPrefixes = buildNormalizedSkippedPrefixes(skippedKeys);
  const seenLiveKeys = new Set();
  const liveCandidates = [];
  for (const t of discovered.targets || []) {
    if (typeof t?.path !== 'string' || !t.path) continue;
    const key = exactFsKey(t.path);
    if (seenLiveKeys.has(key) || excludedKeys.has(key) || isUnderSkippedPrefix(key, normSkippedPrefixes)) continue;
    seenLiveKeys.add(key);
    liveCandidates.push({ ...t, _diffSource: 'live' });
  }
  const taggedSnap = (snapshotEntries || []).map((e) => ({ ...e, _diffSource: 'snapshot' }));
  const skipCandidates = (discovered.skipped || []).filter((s) => {
    if (typeof s?.path !== 'string' || !s.path) return false;
    if (!s.isScopeError && !LIVE_DISCOVERY_ERROR_REASONS.has(String(s.reason || ''))) return false;
    const key = exactFsKey(s.path);
    return !excludedKeys.has(key) && !isUnderSkippedPrefix(key, normSkippedPrefixes);
  });
  const skipKeys = new Set(skipCandidates.map((s) => exactFsKey(s.path)));
  const skipMatch = skipCandidates.length > 0 ? matchSnapshotEntries(skipCandidates, targetPath, snapId, opts, skipKeys, false) : { ok: false, entries: [] };

  const combined = [...taggedSnap, ...liveCandidates];
  const combinedKeys = new Set([...snapshotEntryKeys, ...liveCandidates.map((t) => exactFsKey(t.path))]);
  const combinedMatch = matchSnapshotEntries(combined, targetPath, snapId, opts, combinedKeys, allowLegacyRemap);
  if (!combinedMatch.ok) {
    if (combinedMatch.code === 'ENOENT' && skipMatch.ok && skipMatch.entries.length > 0) {
      return { ok: true, matchedSnapshotEntries: [], targets: [], skipped: skipMatch.entries };
    }
    return combinedMatch;
  }

  const matchedSnapshotEntries = combinedMatch.entries
    .filter((e) => e._diffSource === 'snapshot')
    .map(({ _diffSource: _s, ...rest }) => rest);
  const targets = combinedMatch.entries
    .filter((e) => e._diffSource === 'live')
    .map(({ _diffSource: _s, ...rest }) => rest);
  return {
    ok: true,
    matchedSnapshotEntries,
    targets,
    skipped: skipMatch.ok ? skipMatch.entries : [],
  };
}
