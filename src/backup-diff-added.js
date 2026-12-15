// Post-snapshot added-file detection for `diffBackupSnapshot` / `diffBackupSnapshotAsync` (#645).
// Keeps sync and async diff strictly in sync while enforcing path exclusions, single-fd reads, and secret redaction.

import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN } from './platform.js';
import { sanitizeText } from './text.js';
import { computeLineDiff, renderUnifiedDiff } from './diff.js';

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
 *   redactForBackupDiff: (text: string, p: string) => string,
 *   isCapturableLink?: (linkPath: string, rawTarget: string) => boolean,
 * }} ctx
 * @returns {Record<string, any> | null}
 */
function buildAddedDiffEntry(livePath, ctx) {
  const safePath = sanitizeText(String(livePath || '')).replace(/[\r\n]+/g, ' ');
  let lst;
  try {
    lst = fs.lstatSync(livePath);
  } catch {
    return null;
  }

  if (lst.isSymbolicLink()) {
    if (ctx.refusedDiffEntry(livePath, 'symlink')) return null;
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
  if (ctx.refusedDiffEntry(livePath, 'file')) return null;
  const liveRead = ctx.readFileSingleFd(livePath, ctx.maxFileBytes);
  if (ctx.refusedDiffEntry(livePath, 'file')) return null;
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
  if (ctx.isBinaryBuffer(liveRead.buffer)) return null;

  const liveText = ctx.redactForBackupDiff(liveRead.buffer.toString('utf8'), livePath);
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
      ...(typeof scope.homeDir === 'string' && scope.homeDir ? { homeDir: scope.homeDir } : {}),
      ...(typeof scope.configDir === 'string' && scope.configDir ? { configDir: scope.configDir } : {}),
      ...(typeof scope.appData === 'string' && scope.appData ? { appData: scope.appData } : {}),
      ...(typeof scope.localAppData === 'string' && scope.localAppData ? { localAppData: scope.localAppData } : {}),
      ...(typeof scope.xdgConfigHome === 'string' && scope.xdgConfigHome ? { xdgConfigHome: scope.xdgConfigHome } : {}),
      codexHome: typeof scope.codexHome === 'string' ? scope.codexHome : '',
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
 * Convert live discovery I/O or truncation errors (e.g. unreadable directory at diff time) into
 * `status: 'error'` diff entries while continuing to ignore intentional exclusions.
 *
 * @param {Array<{ path?: string, reason?: string }>} discoveredSkipped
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
    if (!LIVE_DISCOVERY_ERROR_REASONS.has(String(sk.reason || ''))) continue;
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
 * @param {Array<{ path: string }>} discoveredTargets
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
    const entry = buildAddedDiffEntry(p, ctx);
    if (entry) added.push(entry);
  }
  return added;
}

async function buildAddedDiffEntryAsync(livePath, ctx) {
  if (ctx.signal?.aborted) return null;
  const safePath = sanitizeText(String(livePath || '')).replace(/[\r\n]+/g, ' ');
  let lst;
  try {
    lst = await fs.promises.lstat(livePath);
  } catch {
    return null;
  }
  if (ctx.signal?.aborted) return null;

  if (lst.isSymbolicLink()) {
    if (ctx.refusedDiffEntry(livePath, 'symlink')) return null;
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
  if (ctx.refusedDiffEntry(livePath, 'file')) return null;
  const liveRead = await ctx.readFileSingleFdAsync(livePath, ctx.maxFileBytes);
  if (ctx.signal?.aborted) return null;
  if (ctx.refusedDiffEntry(livePath, 'file')) return null;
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
  if (ctx.isBinaryBuffer(liveRead.buffer)) return null;

  const liveText = ctx.redactForBackupDiff(liveRead.buffer.toString('utf8'), livePath);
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
 * @param {Array<{ path: string }>} discoveredTargets
 * @param {Set<string>} knownKeys
 * @param {(p: string) => string} exactFsKey
 * @param {{
 *   id: string,
 *   opts: Record<string, any>,
 *   refusedDiffEntry: (p: string, kind: string) => any,
 *   readFileSingleFdAsync: (p: string, limit: number) => Promise<any>,
 *   maxFileBytes: number,
 *   isBinaryBuffer: (buf: Buffer) => boolean,
 *   redactForBackupDiff: (text: string, p: string) => string,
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
    const entry = await buildAddedDiffEntryAsync(p, ctx);
    if (ctx.signal?.aborted) return { aborted: true, entries: added };
    if (entry) added.push(entry);
  }
  return { aborted: false, entries: added };
}
