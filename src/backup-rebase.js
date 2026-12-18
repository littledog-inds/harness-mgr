// @ts-check
// Cold-machine `--rebase` disaster recovery, OS-incompatibility detection, and auth re-login checklist (#648).
// Remaps Manifest v2 logical path tokens (with v1 discoveryScope fallback) safely onto the target host.

import crypto from 'node:crypto';
import fs from 'node:fs';
import { PATH_HYGIENE_TRIGGER, refusePathFileRestore } from './backup-path-hygiene.js';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { classifyDirentSync } from './dirent-kind.js';
import {
  MAX_FILE_BYTES,
  classifyPathExclusion,
  createBackupSnapshotUnlocked,
  createBackupSnapshotUnlockedAsync,
  getAllowedBackupRoots,
  getBackupStoreDir,
  hasExplicitBackupStoreOverride,
  loadAllSnapshotsDetailed,
  localCodexHome,
  pruneBackupStoreUnlocked,
  pruneBackupStoreUnlockedAsync,
  readSnapshotManifestFile,
  resolveBackupConfigDir,
  withBackupStoreLock,
  withBackupStoreLockAsync,
} from './backup.js';
import { inferEntryHarness } from './backup-catalog-helpers.js';
import { validateAncestorsNoSymlinkEscape } from './backup-export-helpers.js';
import { isValidMachineId, buildLogicalRootsMap, tokenizeLogicalPath, validateLogicalPathToken } from './backup-manifest-v2.js';
import { isProtectedBackupAuthPath } from './backup-path-rules.js';
import { resolveRefInStore } from './backup-ops.js';
import { loadRemotesRegistry } from './backup-remote.js';
import { isPathInsideDir, readRegularFileNoFollowSafe, writeFileAtomic } from './fs-safe.js';
import { isCaseInsensitiveDir } from './physical-dir.js';
import { IS_WIN } from './platform.js';

const AUTH_RELOGIN_COMMANDS = Object.freeze({
  claude: { command: 'claude /login', note: 'Re-authenticate Claude Code OAuth session or set ANTHROPIC_API_KEY' },
  codex: { command: 'codex login', note: 'Re-authenticate OpenAI Codex CLI or set OPENAI_API_KEY' },
  gemini: { command: 'gemini', note: 'Complete Gemini CLI Google OAuth login or set GEMINI_API_KEY' },
  opencode: { command: 'opencode auth login', note: 'Configure provider credentials in OpenCode' },
  cursor: { command: 'cursor-agent login', note: 'Sign back into Cursor Agent CLI' },
  copilot: { command: 'gh auth login', note: 'Re-authenticate GitHub CLI / Copilot credentials' },
  hermes: { command: 'hermes auth', note: 'Re-authenticate Hermes Agent provider keys' },
  aider: { command: 'export OPENAI_API_KEY / ANTHROPIC_API_KEY', note: 'Reconfigure API keys in your shell environment' },
  goose: { command: 'goose configure', note: 'Re-authenticate Goose provider credentials' },
  amp: { command: 'amp login', note: 'Sign back into Amp CLI' },
  pi: { command: 'pi', note: 'Reconfigure Pi coding agent provider API key' },
  grok: { command: 'export XAI_API_KEY', note: 'Reconfigure xAI API key for Grok CLI' },
});

const POSIX_SHELL_RE = /^(?:\.zshrc|\.bashrc|\.bash_profile|\.zprofile|\.zshenv|\.profile|\.config\/fish\/config\.fish)$/i;
const WIN_INVALID_CHAR_RE = /[<>:"\\|?*\x00-\x1f]/;
const WIN_RESERVED_NAME_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;

/** @param {string} relPath */
function hasWindowsIncompatibleSegment(relPath) {
  for (const seg of String(relPath || '').split('/')) {
    if (!seg) continue;
    if (WIN_INVALID_CHAR_RE.test(seg) || /[. ]$/.test(seg) || WIN_RESERVED_NAME_RE.test(seg)) {
      return true;
    }
  }
  return false;
}

/**
 * Parse `[<remote>:]<machineId>/<ref>` or local `<ref>` strictly without path traversal.
 *
 * @param {unknown} rawRef
 * @returns {{ ok: true, remoteName: string | null, machineId: string | null, ref: string } | { ok: false, code: string, error: string }}
 */
export function parseMachineSnapshotRef(rawRef) {
  if (typeof rawRef !== 'string' || !rawRef.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Snapshot reference is required' };
  }
  const trimmed = rawRef.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed) || trimmed.includes('\\')) {
    return { ok: false, code: 'EINVAL', error: `Invalid snapshot reference "${trimmed}"` };
  }
  let remoteName = null;
  let rest = trimmed;
  const colonIdx = trimmed.indexOf(':');
  const slashIdx = trimmed.indexOf('/');
  const isTimeSelector = trimmed.toLowerCase().startsWith('before:') && slashIdx === -1;
  if (!isTimeSelector && colonIdx >= 0 && (slashIdx === -1 || colonIdx < slashIdx)) {
    remoteName = trimmed.slice(0, colonIdx);
    rest = trimmed.slice(colonIdx + 1);
    if (!/^[a-z0-9][a-z0-9._-]{0,31}$/i.test(remoteName) || remoteName === '.' || remoteName === '..' || remoteName.includes('..') || !rest) {
      return { ok: false, code: 'EINVAL', error: `Invalid remote name "${remoteName}" in snapshot reference` };
    }
  }
  if (!rest.includes('/')) {
    return { ok: true, remoteName, machineId: null, ref: rest };
  }
  const parts = rest.split('/');
  if (parts.length !== 2 || !parts[0] || !parts[1]) {
    return { ok: false, code: 'EINVAL', error: `Invalid remote snapshot reference "${trimmed}" (expected <machineId>/<ref>)` };
  }
  if (!isValidMachineId(parts[0])) {
    return { ok: false, code: 'EINVAL', error: `Invalid machine ID "${parts[0]}" in snapshot reference` };
  }
  return { ok: true, remoteName, machineId: parts[0], ref: parts[1] };
}

/** @returns {Record<string, any>} */
function resolveSnapshotInDir(snapshotsDir, ref, opts) {
  const exists = Boolean(fs.lstatSync(snapshotsDir, { throwIfNoEntry: false }));
  const res = /** @type {any} */ (resolveRefInStore({ exists, snapshotsDir }, ref, loadAllSnapshotsDetailed, opts));
  if (!res.ok) return res;
  const loaded = /** @type {any} */ (readSnapshotManifestFile(snapshotsDir, res.id));
  if (!loaded.ok) return loaded;
  return { ok: true, snapshot: loaded.snapshot };
}

/**
 * @param {string} pulledBase
 * @param {string | null} remoteFilter
 * @param {Record<string, any>} opts
 * @returns {{ ok: true, roots: Array<{ remoteName: string, rootDir: string }> } | { ok: false, code: string, error: string }}
 */
function listPulledRemoteNamespaces(pulledBase, remoteFilter, opts) {
  const regRes = /** @type {any} */ (loadRemotesRegistry(opts));
  if (!regRes.ok) {
    return { ok: false, code: regRes.code || 'EACCES', error: regRes.error || 'Failed to read offsite remotes registry' };
  }
  const entries = [];
  let rawEntries = [];
  try {
    rawEntries = fs.readdirSync(pulledBase, { withFileTypes: true });
  } catch {
    return { ok: true, roots: [] };
  }
  for (const d of rawEntries) {
    if (d.name === 'machines' || d.name === 'blobs') continue;
    const kind = classifyDirentSync(d, path.join(pulledBase, d.name));
    if (kind.error) {
      return {
        ok: false,
        code: kind.error?.code || 'EACCES',
        error: kind.error?.message || `Failed to inspect pulled remote cache "${d.name}"`,
      };
    }
    if (kind.isDirectory) entries.push(d);
  }
  const regRemotes = regRes.registry.remotes || {};
  const roots = [];
  for (const ent of entries) {
    if (ent.name === 'machines' || ent.name === 'blobs') continue;
    const rootDir = path.join(pulledBase, ent.name);
    const metaRead = readRegularFileNoFollowSafe(path.join(rootDir, '.hm-remote-meta.json'), { maxBytes: 16384 });
    let meta = null;
    if (metaRead.status === 'ok') {
      try { meta = JSON.parse(metaRead.raw); } catch { meta = null; }
    }
    const rName = typeof meta?.remoteName === 'string' && meta.remoteName ? meta.remoteName : ent.name;
    if (remoteFilter && rName !== remoteFilter) continue;
    // When named remote is currently registered, require cache target identity and active metadata fingerprint to match.
    const configured = regRemotes[rName];
    if (configured) {
      if (!meta || meta.target !== configured.target) continue;
      if (!configured.metaFingerprint || !meta.metaFingerprint || meta.metaFingerprint !== configured.metaFingerprint) continue;
    }
    roots.push({ remoteName: rName, rootDir });
  }
  return { ok: true, roots };
}

/**
 * Resolve a local snapshot `<ref>` or pulled remote snapshot `[<remote>:]<machineId>/<ref>` plus candidate blob directories.
 *
 * @param {string} rawRef
 * @param {Record<string, any>} [opts]
 * @returns {Record<string, any>}
 */
export function resolveBackupOrRemoteSnapshot(rawRef, opts = {}) {
  const parsed = parseMachineSnapshotRef(rawRef);
  if (!parsed.ok) return parsed;
  const storeDir = getBackupStoreDir(opts);
  const localSnapshotsDir = path.join(storeDir, 'snapshots');
  const localBlobsDir = path.join(storeDir, 'blobs');
  const pulledBase = path.join(storeDir, 'remote-cache', 'pulled');
  const remoteFilter = parsed.remoteName || (typeof opts.remoteName === 'string' && opts.remoteName.trim() ? opts.remoteName.trim() : null);

  if (parsed.machineId) {
    const nsRes = listPulledRemoteNamespaces(pulledBase, remoteFilter, opts);
    if (!nsRes.ok) return nsRes;
    const matches = [];
    for (const ns of nsRes.roots) {
      const snapsDir = path.join(ns.rootDir, 'machines', parsed.machineId, 'snapshots');
      const cand = resolveSnapshotInDir(snapsDir, parsed.ref, opts);
      if (cand.ok) {
        matches.push({ remoteName: ns.remoteName, rootDir: ns.rootDir, snapshot: cand.snapshot });
      } else if (cand.code !== 'ENOENT') {
        return cand;
      }
    }
    if (matches.length === 1) {
      return {
        ok: true,
        snapshot: matches[0].snapshot,
        machineId: parsed.machineId,
        remoteName: matches[0].remoteName,
        source: /** @type {const} */ ('remote-cache'),
        blobsDirs: [path.join(matches[0].rootDir, 'blobs'), localBlobsDir],
      };
    }
    if (matches.length > 1) {
      return {
        ok: false,
        code: 'EAMBIGUOUS',
        error: `Snapshot "${rawRef}" exists in multiple pulled remotes (${matches.map((m) => m.remoteName).join(', ')}); prefix with <remote>:`,
      };
    }
    return { ok: false, code: 'ENOENT', error: `No pulled snapshots found for "${rawRef}".` };
  }

  if (!remoteFilter) {
    const localRes = resolveSnapshotInDir(localSnapshotsDir, parsed.ref, opts);
    if (localRes.ok) {
      return {
        ok: true,
        snapshot: localRes.snapshot,
        machineId: localRes.snapshot.machineId || null,
        source: /** @type {const} */ ('local'),
        blobsDirs: [localBlobsDir],
      };
    }
    if (localRes.code !== 'ENOENT') {
      return localRes;
    }
  }

  // Fall back to pulled remote machine caches across remote namespaces when unambiguous.
  const nsRes = listPulledRemoteNamespaces(pulledBase, remoteFilter, opts);
  if (!nsRes.ok) return nsRes;
  const matches = [];
  for (const ns of nsRes.roots) {
    const machinesDir = path.join(ns.rootDir, 'machines');
    let rawMachineEntries = [];
    try {
      rawMachineEntries = fs.readdirSync(machinesDir, { withFileTypes: true });
    } catch {
      continue;
    }
    const machineEntries = [];
    for (const d of rawMachineEntries) {
      if (!isValidMachineId(d.name)) continue;
      const kind = classifyDirentSync(d, path.join(machinesDir, d.name));
      if (kind.error) {
        return {
          ok: false,
          code: kind.error?.code || 'EACCES',
          error: kind.error?.message || `Failed to inspect machine directory "${d.name}"`,
        };
      }
      if (kind.isDirectory) machineEntries.push(d);
    }
    for (const ent of machineEntries) {
      const cand = resolveSnapshotInDir(path.join(machinesDir, ent.name, 'snapshots'), parsed.ref, opts);
      if (cand.ok) {
        matches.push({ remoteName: ns.remoteName, rootDir: ns.rootDir, machineId: ent.name, snapshot: cand.snapshot });
      } else if (cand.code !== 'ENOENT') {
        return cand;
      }
    }
  }
  if (matches.length === 1) {
    return {
      ok: true,
      snapshot: matches[0].snapshot,
      machineId: matches[0].machineId,
      remoteName: matches[0].remoteName,
      source: /** @type {const} */ ('remote-cache'),
      blobsDirs: [path.join(matches[0].rootDir, 'blobs'), localBlobsDir],
    };
  }
  if (matches.length > 1) {
    return {
      ok: false,
      code: 'EAMBIGUOUS',
      error: `Snapshot "${parsed.ref}" exists in multiple pulled locations (${matches.map((m) => `${m.remoteName}:${m.machineId}`).join(', ')}); pass [<remote>:]<machineId>/<ref>`,
    };
  }
  return { ok: false, code: 'ENOENT', error: `No backup snapshots found (cannot resolve "${rawRef}").` };
}

/**
 * Classify whether an entry is incompatible with the target machine's OS.
 *
 * @param {any} entry
 * @param {{ root: string, rel: string } | null} logicalPath
 * @param {string} targetPlatform
 * @param {{ hasExplicitAppData: boolean, hasExplicitLocalAppData: boolean }} flags
 * @returns {{ incompatible: boolean, reason?: string }}
 */
export function classifyOsIncompatibility(entry, logicalPath, targetPlatform, flags) {
  const isTargetWin = targetPlatform === 'win32';
  const isTargetMac = targetPlatform === 'darwin';
  if (logicalPath) {
    if (isTargetWin && hasWindowsIncompatibleSegment(logicalPath.rel)) {
      return { incompatible: true, reason: 'windows-incompatible-filename' };
    }
    if (logicalPath.root === 'appData' && !isTargetWin && !flags.hasExplicitAppData) {
      return { incompatible: true, reason: 'windows-appdata-on-non-windows' };
    }
    if (logicalPath.root === 'localAppData' && !isTargetWin && !flags.hasExplicitLocalAppData) {
      return { incompatible: true, reason: 'windows-localappdata-on-non-windows' };
    }
    if (logicalPath.root === 'xdgConfig' && isTargetWin && /^fish\/config\.fish$/i.test(logicalPath.rel)) {
      return { incompatible: true, reason: 'posix-shell-profile-on-windows' };
    }
    if (logicalPath.root === 'home') {
      const lowerRel = logicalPath.rel.toLowerCase();
      if (!isTargetMac && (lowerRel.startsWith('library/application support/') || lowerRel.startsWith('library/preferences/'))) {
        return { incompatible: true, reason: 'macos-library-on-non-darwin' };
      }
      if (!isTargetWin && (lowerRel.startsWith('documents/powershell/') || lowerRel.startsWith('documents/windowspowershell/') || lowerRel.endsWith('.ps1'))) {
        return { incompatible: true, reason: 'windows-powershell-profile-on-non-windows' };
      }
      if (isTargetWin && POSIX_SHELL_RE.test(lowerRel)) {
        return { incompatible: true, reason: 'posix-shell-profile-on-windows' };
      }
    }
    return { incompatible: false };
  }

  const rawPath = String(entry?.path || '');
  if (!isTargetWin && /^[A-Za-z]:[\\/]/.test(rawPath)) {
    return { incompatible: true, reason: 'windows-drive-path-on-posix' };
  }
  if (isTargetWin && rawPath.startsWith('/')) {
    return { incompatible: true, reason: 'posix-path-on-windows' };
  }
  return { incompatible: false };
}

function buildTargetRebaseEnv(opts = {}) {
  const targetPlatform = typeof opts.targetPlatform === 'string' && opts.targetPlatform ? opts.targetPlatform : process.platform;
  const isWin = targetPlatform === 'win32';
  const configDir = opts.configDir === null ? '' : resolveBackupConfigDir(opts);
  const projectRoot =
    typeof opts.projectRoot === 'string' && opts.projectRoot.trim()
      ? path.resolve(opts.projectRoot.trim())
      : '';
  const roots = buildLogicalRootsMap(
    { ...opts, platform: targetPlatform, projectRoot },
    { configDir, codexHome: localCodexHome(opts) || undefined, projectRoot }
  );
  return {
    targetPlatform,
    isWin,
    configDir,
    storeDir: getBackupStoreDir(opts),
    allowedRoots: getAllowedBackupRoots({ ...opts, ...(projectRoot ? { extraAllowedRoots: [projectRoot] } : {}) }),
    roots,
    hasExplicitAppData: typeof opts.appData === 'string' && Boolean(opts.appData.trim()),
    hasExplicitLocalAppData: typeof opts.localAppData === 'string' && Boolean(opts.localAppData.trim()),
  };
}

/**
 * Compute the rebased destination path for a single snapshot entry, or classify it as incompatible/skipped.
 *
 * @param {any} entry
 * @param {any} snapshot
 * @param {ReturnType<typeof buildTargetRebaseEnv>} envInfo
 */
export function rebaseEntryPath(entry, snapshot, envInfo) {
  let token = validateLogicalPathToken(entry.logicalPath) ? entry.logicalPath : null;
  if (!token && snapshot?.discoveryScope && typeof snapshot.discoveryScope === 'object') {
    const scope = snapshot.discoveryScope;
    const probe = String(scope.homeDir || entry.path || '');
    const srcIsWin =
      snapshot.platform === 'win32' ||
      scope.platform === 'win32' ||
      /^[A-Za-z]:[\\/]/.test(probe) ||
      probe.startsWith('\\\\');
    const srcRoots = buildLogicalRootsMap(
      {
        platform: srcIsWin ? 'win32' : 'posix',
        pathSemantics: srcIsWin ? 'win32' : 'posix',
        homeDir: scope.homeDir || '',
        configDir: scope.configDir || '',
        appData: scope.appData || '',
        localAppData: scope.localAppData || '',
        xdgConfigHome: scope.xdgConfigHome || '',
        codexHome: scope.codexHome || '',
        projectRoot: snapshot.projectRoot || '',
      },
      { projectRoot: snapshot.projectRoot || '' }
    );
    token = tokenizeLogicalPath(entry.path, srcRoots, srcIsWin);
  }

  const osCheck = classifyOsIncompatibility(entry, token, envInfo.targetPlatform, envInfo);
  if (osCheck.incompatible) {
    return { status: /** @type {const} */ ('incompatible'), reason: osCheck.reason, sourcePath: entry.path, logicalPath: token };
  }
  if (!token) {
    return { status: /** @type {const} */ ('skipped'), reason: 'unmapped-v1-path', sourcePath: entry.path };
  }
  if (token.root === 'project' && !envInfo.roots.project) {
    return { status: /** @type {const} */ ('skipped'), reason: 'missing-project-root', sourcePath: entry.path, logicalPath: token };
  }
  const targetRoot = envInfo.roots[token.root];
  if (!targetRoot) {
    return { status: /** @type {const} */ ('skipped'), reason: `missing-root:${token.root}`, sourcePath: entry.path, logicalPath: token };
  }
  const destPath = path.resolve(targetRoot, ...token.rel.split('/'));
  if (!isPathInsideDir(destPath, targetRoot)) {
    return { status: /** @type {const} */ ('skipped'), reason: 'outside-target-root', sourcePath: entry.path, logicalPath: token };
  }
  if (isProtectedBackupAuthPath(destPath)) {
    return { status: /** @type {const} */ ('skipped'), reason: 'protected-auth', sourcePath: entry.path, logicalPath: token };
  }
  const ancCheck = validateExistingDestAncestors(destPath, targetRoot);
  if (!ancCheck.ok) {
    return { status: /** @type {const} */ ('blocked'), code: 'EACCES', error: ancCheck.error, destPath, sourcePath: entry.path, logicalPath: token };
  }
  const excl = classifyPathExclusion(destPath, {
    allowedRoots: envInfo.allowedRoots,
    storeDir: envInfo.storeDir,
    configDir: envInfo.configDir,
  });
  if (excl) {
    return { status: /** @type {const} */ ('skipped'), reason: excl, sourcePath: entry.path, logicalPath: token };
  }
  return { status: /** @type {const} */ ('restore'), destPath, sourcePath: entry.path, logicalPath: token };
}

/**
 * Build a deterministic post-restore auth re-login checklist for restored & recorded harnesses.
 *
 * @param {any} snapshot
 * @param {Array<{ harness?: string, path?: string, category?: string }>} restoredEntries
 * @returns {Array<{ harness: string, command: string, note: string }>}
 */
export function buildAuthReloginChecklist(snapshot, restoredEntries) {
  const harnesses = new Set();
  for (const item of Array.isArray(snapshot?.installedHarnesses) ? snapshot.installedHarnesses : []) {
    if (typeof item?.id === 'string' && item.id) harnesses.add(item.id.toLowerCase());
  }
  for (const entry of restoredEntries) {
    const h = entry.harness || inferEntryHarness(entry.path || '', entry.category || null);
    if (h && h !== 'other' && h !== 'universal' && h !== 'hm' && h !== 'shell') {
      harnesses.add(h);
    }
  }
  return [...harnesses]
    .sort()
    .map((harness) => {
      const info = AUTH_RELOGIN_COMMANDS[harness] || {
        command: `${harness} auth`,
        note: `Re-authenticate ${harness} credentials on this machine (auth secrets are intentionally excluded from backups)`,
      };
      return { harness, command: info.command, note: info.note };
    });
}

/** @param {string[]} blobsDirs @param {any} entry @param {boolean} allowRedacted @param {{ keepBuffer?: boolean }} [readOpts] @returns {Record<string, any>} */
function readAndVerifyRebaseBlob(blobsDirs, entry, allowRedacted, readOpts = {}) {
  const keepBuffer = readOpts.keepBuffer !== false;
  const sha = allowRedacted && entry.remoteBlobSha256 ? entry.remoteBlobSha256 : entry.sha256;
  for (const dir of blobsDirs) {
    const gzPath = path.join(dir, `${sha}.gz`);
    const read = /** @type {any} */ (readRegularFileNoFollowSafe(gzPath, { maxBytes: MAX_FILE_BYTES + 65536 }));
    if (read.status === 'missing') continue;
    if (read.status !== 'ok' || read.truncated) {
      return { ok: false, code: 'ECORRUPT', error: `Unreadable blob "${sha}" for "${entry.path}"` };
    }
    try {
      const plain = zlib.gunzipSync(read.bytes, { maxOutputLength: MAX_FILE_BYTES + 1 });
      if (plain.length > MAX_FILE_BYTES) {
        return { ok: false, code: 'ECORRUPT', error: `Blob "${sha}" exceeds max file size` };
      }
      const actual = crypto.createHash('sha256').update(plain).digest('hex');
      if (actual !== sha) {
        return { ok: false, code: 'ECORRUPT', error: `Blob SHA-256 mismatch for "${entry.path}"` };
      }
      return keepBuffer ? { ok: true, buffer: plain, sizeBytes: plain.length, sha256: actual } : { ok: true, sizeBytes: plain.length, sha256: actual };
    } catch {
      return { ok: false, code: 'ECORRUPT', error: `Corrupt gzip blob "${sha}" for "${entry.path}"` };
    }
  }
  return { ok: false, code: 'ENOENT', error: `Missing blob "${sha}" for "${entry.path}"` };
}

/** @param {string} destPath @param {string} rootDir */
function validateExistingDestAncestors(destPath, rootDir) {
  const resolvedRoot = path.resolve(rootDir);
  if (!fs.lstatSync(resolvedRoot, { throwIfNoEntry: false })) return { ok: true };
  let realRoot;
  try {
    const rootLst = fs.lstatSync(resolvedRoot);
    if (rootLst.isSymbolicLink() || !rootLst.isDirectory()) {
      return { ok: false, error: `Refused non-directory or symlinked root "${resolvedRoot}"` };
    }
    realRoot = fs.realpathSync(resolvedRoot);
  } catch (err) {
    return { ok: false, error: `Cannot validate root "${resolvedRoot}": ${err?.message || String(err)}` };
  }
  let cur = path.dirname(path.resolve(destPath));
  while (cur && isPathInsideDir(cur, resolvedRoot) && !fs.lstatSync(cur, { throwIfNoEntry: false })) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (!isPathInsideDir(cur, resolvedRoot) && cur !== resolvedRoot) return { ok: true };
  const rel = path.relative(resolvedRoot, cur);
  const checkTarget = rel ? path.join(realRoot, rel) : realRoot;
  return validateAncestorsNoSymlinkEscape(checkTarget, realRoot);
}

/** @param {string} targetPath */
function detectDestCaseInsensitive(targetPath, cache) {
  let cur = path.dirname(path.resolve(targetPath));
  while (cur && !fs.lstatSync(cur, { throwIfNoEntry: false })) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  if (cache.has(cur)) return cache.get(cur);
  const res = IS_WIN || isCaseInsensitiveDir(cur);
  cache.set(cur, res);
  return res;
}

/** @param {string} destPath */
function captureLiveTargetHash(destPath) {
  const lst = fs.lstatSync(destPath, { throwIfNoEntry: false });
  if (!lst) return { ok: true, existed: false, expectedHash: null };
  if (lst.isSymbolicLink() || !lst.isFile()) {
    return { ok: false, code: 'ECONFLICT', error: `Refused to overwrite non-regular path "${destPath}"` };
  }
  const read = /** @type {any} */ (readRegularFileNoFollowSafe(destPath, { maxBytes: MAX_FILE_BYTES }));
  if (read.status !== 'ok' || read.truncated) {
    return { ok: false, code: 'EIO', error: `Cannot fingerprint live target "${destPath}" before restore` };
  }
  return { ok: true, existed: true, expectedHash: crypto.createHash('sha256').update(read.bytes).digest('hex') };
}

const yieldRebaseTick = () => new Promise((resolve) => setImmediate(resolve));

/**
 * Create initial state for rebased restore planning (shared by sync and async planners).
 */
function createRebasePlanState() {
  return {
    plan: /** @type {any[]} */ ([]),
    incompatible: /** @type {any[]} */ ([]),
    skipped: /** @type {any[]} */ ([]),
    seenDest: new Set(),
    seenDestDisplay: new Map(),
    seenAncestorDirs: new Set(),
    caseCache: new Map(),
    preState: /** @type {Map<string, { existed: boolean, expectedHash: string | null }>} */ (new Map()),
    existingTargets: /** @type {string[]} */ ([]),
  };
}

/**
 * Plan a single entry for rebased restore, detecting duplicate destinations and file-vs-directory ancestor collisions.
 *
 * @param {any} entry
 * @param {any} snapshot
 * @param {string[]} blobsDirs
 * @param {ReturnType<typeof buildTargetRebaseEnv>} envInfo
 * @param {boolean} allowRedacted
 * @param {ReturnType<typeof createRebasePlanState>} state
 */
function planRebasedRestoreEntry(entry, snapshot, blobsDirs, envInfo, allowRedacted, state) {
  const { plan, incompatible, skipped, seenDest, seenDestDisplay, seenAncestorDirs, caseCache, preState, existingTargets } = state;
  if (entry.kind !== 'file') {
    skipped.push({ path: entry.path, reason: entry.kind === 'symlink' ? 'symlink-not-restored' : 'unsupported-kind' });
    return null;
  }
  const mapped = rebaseEntryPath(entry, snapshot, envInfo);
  if (mapped.status === 'incompatible') {
    incompatible.push({ path: entry.path, reason: mapped.reason, logicalPath: mapped.logicalPath });
    return null;
  }
  if (mapped.status === 'blocked') {
    return { ok: false, code: mapped.code, error: mapped.error, failedPath: mapped.destPath, restored: [], incompatible, skipped, preRestoreSnapshotId: null };
  }
  if (mapped.status === 'skipped') {
    skipped.push({ path: entry.path, reason: mapped.reason });
    return null;
  }
  const caseInsensitive = detectDestCaseInsensitive(mapped.destPath, caseCache);
  const destKey = caseInsensitive ? mapped.destPath.toLowerCase() : mapped.destPath;
  if (seenDest.has(destKey)) {
    return { ok: false, code: 'ECONFLICT', error: `Rebase collision: multiple entries map to "${mapped.destPath}"` };
  }
  if (seenAncestorDirs.has(destKey)) {
    return { ok: false, code: 'ECONFLICT', error: `Rebase collision: "${mapped.destPath}" conflicts with parent directory of another restored entry` };
  }

  const rootDir = path.resolve(envInfo.roots[mapped.logicalPath.root] || envInfo.roots.home || os.homedir());
  let cur = path.dirname(path.resolve(mapped.destPath));
  while (cur) {
    const parent = path.dirname(cur);
    if (parent === cur) break;
    const ancCase = detectDestCaseInsensitive(cur, caseCache);
    const ancKey = ancCase ? cur.toLowerCase() : cur;
    if (seenDest.has(ancKey)) {
      return {
        ok: false,
        code: 'ECONFLICT',
        error: `Rebase collision: parent directory "${cur}" of "${mapped.destPath}" conflicts with "${seenDestDisplay.get(ancKey)}"`,
      };
    }
    if (isPathInsideDir(cur, rootDir)) {
      const ancStat = fs.lstatSync(cur, { throwIfNoEntry: false });
      if (ancStat && !ancStat.isDirectory() && !ancStat.isSymbolicLink()) {
        return {
          ok: false,
          code: 'ECONFLICT',
          error: `Refused to overwrite non-directory ancestor "${cur}" for "${mapped.destPath}"`,
        };
      }
    }
    seenAncestorDirs.add(ancKey);
    cur = parent;
  }

  seenDest.add(destKey);
  seenDestDisplay.set(destKey, mapped.destPath);

  const cap = captureLiveTargetHash(mapped.destPath);
  if (!cap.ok) {
    return { ok: false, code: cap.code, error: cap.error, failedPath: mapped.destPath, restored: [], incompatible, skipped, preRestoreSnapshotId: null };
  }
  preState.set(mapped.destPath, { existed: Boolean(cap.existed), expectedHash: cap.expectedHash ?? null });
  if (cap.existed) existingTargets.push(mapped.destPath);

  const blob = readAndVerifyRebaseBlob(blobsDirs, entry, allowRedacted, { keepBuffer: false });
  if (!blob.ok) return blob;
  plan.push({ entry, destPath: mapped.destPath, logicalPath: mapped.logicalPath, sizeBytes: blob.sizeBytes, sha256: blob.sha256 });
  return null;
}

/** @param {any} resolved @param {ReturnType<typeof buildTargetRebaseEnv>} envInfo @param {boolean} allowRedacted */
function planRebasedRestore(resolved, envInfo, allowRedacted) {
  const { snapshot, blobsDirs } = resolved;
  const state = createRebasePlanState();
  for (const entry of snapshot.entries || []) {
    const err = planRebasedRestoreEntry(entry, snapshot, blobsDirs, envInfo, allowRedacted, state);
    if (err) return err;
  }
  return { ok: true, ...state };
}

/** @param {any} resolved @param {ReturnType<typeof buildTargetRebaseEnv>} envInfo @param {boolean} allowRedacted @param {AbortSignal | null} signal */
async function planRebasedRestoreAsync(resolved, envInfo, allowRedacted, signal) {
  const { snapshot, blobsDirs } = resolved;
  const state = createRebasePlanState();
  let idx = 0;
  for (const entry of snapshot.entries || []) {
    if (idx > 0 && idx % 16 === 0) await yieldRebaseTick();
    idx += 1;
    if (signal?.aborted) {
      return { ok: false, code: 'EABORTED', error: 'Rebase restore cancelled', restored: [], incompatible: state.incompatible, skipped: state.skipped, preRestoreSnapshotId: null };
    }
    const err = planRebasedRestoreEntry(entry, snapshot, blobsDirs, envInfo, allowRedacted, state);
    if (err) return err;
  }
  return { ok: true, ...state };
}

/** @param {any} plan @param {Map<string, any>} preState @param {any} snapshot @param {any} machineId @param {any[]} incompatible @param {any[]} skipped */
function buildRebaseDryRunResult(plan, preState, snapshot, machineId, incompatible, skipped) {
  const reloginChecklist = buildAuthReloginChecklist(
    snapshot,
    plan.map((p) => ({ path: p.destPath, harness: p.entry.harness, category: p.entry.category }))
  );
  const restored = plan.map((p) => ({
    path: p.destPath,
    sourcePath: p.entry.path,
    logicalPath: p.logicalPath,
    sizeBytes: p.sizeBytes,
    action: preState.get(p.destPath)?.existed ? 'overwrite' : 'create',
  }));
  return {
    ok: true,
    dryRun: true,
    rebased: true,
    snapshotId: snapshot.id,
    machineId,
    preRestoreSnapshotId: null,
    restored,
    incompatible,
    skipped,
    reloginChecklist,
  };
}

/** @param {any} item @param {Map<string, any>} preState @param {any} snapshot @param {string[]} blobsDirs @param {any} envInfo @param {boolean} allowRedacted */
function writeSingleRebasedEntry(item, preState, snapshot, blobsDirs, envInfo, allowRedacted) {
  const stateInfo = preState.get(item.destPath) || { existed: false, expectedHash: null };
  const blob = readAndVerifyRebaseBlob(blobsDirs, item.entry, allowRedacted, { keepBuffer: true });
  if (!blob.ok) return { ok: false, code: blob.code, error: blob.error };
  try {
    const parentDir = path.dirname(item.destPath);
    const rootDir = envInfo.roots[item.logicalPath.root] || envInfo.roots.home || os.homedir();
    const preAnc = validateExistingDestAncestors(item.destPath, rootDir);
    if (!preAnc.ok) return { ok: false, code: 'EACCES', error: preAnc.error };
    fs.mkdirSync(parentDir, { recursive: true, mode: 0o700 });
    const realRoot = fs.realpathSync(rootDir);
    const relParent = path.relative(path.resolve(rootDir), path.resolve(parentDir));
    const anc = validateAncestorsNoSymlinkEscape(path.join(realRoot, relParent), realRoot);
    if (!anc.ok) return { ok: false, code: 'EACCES', error: anc.error };
    const isWindowsSource =
      snapshot.platform === 'win32' ||
      snapshot.discoveryScope?.platform === 'win32' ||
      /^[A-Za-z]:[\\/]/.test(String(item.entry.path || ''));
    const rawMode = (Number(item.entry.mode) & 0o777) || 0o600;
    const mode = !IS_WIN && isWindowsSource ? (rawMode & 0o700) || 0o600 : rawMode;
    writeFileAtomic(item.destPath, blob.buffer, { mode, mkdir: false, tmpPrefix: '.hm-rebase', expectedHash: stateInfo.expectedHash });
    return {
      ok: true,
      record: {
        path: item.destPath,
        sourcePath: item.entry.path,
        logicalPath: item.logicalPath,
        sizeBytes: blob.buffer.length,
        sha256: blob.sha256,
        action: stateInfo.existed ? 'overwrite' : 'create',
      },
    };
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

/** @param {any} dirs @param {any} resolved @param {Record<string, any>} opts */
function executeRebasedRestoreUnlocked(dirs, resolved, opts) {
  const { snapshot, blobsDirs, machineId } = resolved;
  if (snapshot.trigger === PATH_HYGIENE_TRIGGER) return refusePathFileRestore();
  const allowRedacted = Boolean(opts.allowRedacted);
  const dryRun = Boolean(opts.dryRun);
  const envInfo = buildTargetRebaseEnv(opts);
  const planned = planRebasedRestore(resolved, envInfo, allowRedacted);
  if (!planned.ok) return planned;
  const { plan, incompatible, skipped, preState, existingTargets } = planned;
  if (dryRun) return buildRebaseDryRunResult(plan, preState, snapshot, machineId, incompatible, skipped);

  let preRestoreSnapshotId = null;
  if (existingTargets.length > 0) {
    const preRes = createBackupSnapshotUnlocked(dirs, {
      ...opts,
      trigger: 'pre-restore',
      note: `Pre-rebase safety snapshot before restoring ${snapshot.id}`,
      targets: existingTargets,
      fileTargets: existingTargets,
      requiredPaths: existingTargets,
      skipPrune: true,
    });
    if (!preRes.ok) {
      return { ok: false, code: 'EPREBACKUP', error: `Rebase restore aborted: failed to create pre-restore safety snapshot: ${preRes.error}` };
    }
    preRestoreSnapshotId = preRes.snapshot.id;
  }

  const restored = [];
  for (const item of plan) {
    const wRes = writeSingleRebasedEntry(item, preState, snapshot, blobsDirs, envInfo, allowRedacted);
    if (!wRes.ok) {
      return { ok: false, code: wRes.code, error: wRes.error, failedPath: item.destPath, restored, incompatible, skipped, preRestoreSnapshotId };
    }
    restored.push(wRes.record);
  }

  let retentionWarning = null;
  if (preRestoreSnapshotId && !opts.skipPrune) {
    const pruneRes = pruneBackupStoreUnlocked(dirs, {
      ...opts,
      keepSnapshotIds: [...new Set([snapshot.id, preRestoreSnapshotId, ...(Array.isArray(opts.keepSnapshotIds) ? opts.keepSnapshotIds : [])])],
    });
    retentionWarning = pruneRes?.ok === false ? pruneRes.error || 'Retention prune could not complete cleanly' : /** @type {any} */ (pruneRes)?.warning || null;
  }

  const reloginChecklist = buildAuthReloginChecklist(
    snapshot,
    plan.map((p) => ({ path: p.destPath, harness: p.entry.harness, category: p.entry.category }))
  );
  return {
    ok: true,
    dryRun: false,
    rebased: true,
    snapshotId: snapshot.id,
    machineId,
    preRestoreSnapshotId,
    restored,
    incompatible,
    skipped,
    reloginChecklist,
    ...(retentionWarning ? { retentionWarning } : {}),
  };
}

/** @param {any} dirs @param {any} resolved @param {Record<string, any>} opts */
async function executeRebasedRestoreUnlockedAsync(dirs, resolved, opts) {
  const { snapshot, blobsDirs, machineId } = resolved;
  if (snapshot.trigger === PATH_HYGIENE_TRIGGER) return refusePathFileRestore();
  const allowRedacted = Boolean(opts.allowRedacted);
  const dryRun = Boolean(opts.dryRun);
  const signal = opts.signal || null;
  const envInfo = buildTargetRebaseEnv(opts);
  const planned = await planRebasedRestoreAsync(resolved, envInfo, allowRedacted, signal);
  if (!planned.ok) return planned;
  const { plan, incompatible, skipped, preState, existingTargets } = planned;
  if (dryRun) return buildRebaseDryRunResult(plan, preState, snapshot, machineId, incompatible, skipped);

  let preRestoreSnapshotId = null;
  if (existingTargets.length > 0) {
    const preRes = await createBackupSnapshotUnlockedAsync(dirs, {
      ...opts,
      honorAbort: true,
      trigger: 'pre-restore',
      note: `Pre-rebase safety snapshot before restoring ${snapshot.id}`,
      targets: existingTargets,
      fileTargets: existingTargets,
      requiredPaths: existingTargets,
      skipPrune: true,
    });
    if (!preRes.ok) {
      return {
        ok: false,
        code: preRes.code === 'EABORTED' ? 'EABORTED' : 'EPREBACKUP',
        error: preRes.code === 'EABORTED' ? preRes.error : `Rebase restore aborted: failed to create pre-restore safety snapshot: ${preRes.error}`,
        restored: [],
        incompatible,
        skipped,
        preRestoreSnapshotId: null,
      };
    }
    preRestoreSnapshotId = preRes.snapshot.id;
  }

  const restored = [];
  for (const item of plan) {
    await yieldRebaseTick();
    if (signal?.aborted) {
      return {
        ok: false,
        code: 'EABORTED',
        error: 'Rebase restore cancelled',
        failedPath: item.destPath,
        restored,
        incompatible,
        skipped,
        preRestoreSnapshotId,
      };
    }
    const wRes = writeSingleRebasedEntry(item, preState, snapshot, blobsDirs, envInfo, allowRedacted);
    if (!wRes.ok) {
      return { ok: false, code: wRes.code, error: wRes.error, failedPath: item.destPath, restored, incompatible, skipped, preRestoreSnapshotId };
    }
    restored.push(wRes.record);
  }

  let retentionWarning = null;
  if (preRestoreSnapshotId && !opts.skipPrune) {
    await yieldRebaseTick();
    const pruneRes = await pruneBackupStoreUnlockedAsync(dirs, {
      ...opts,
      keepSnapshotIds: [...new Set([snapshot.id, preRestoreSnapshotId, ...(Array.isArray(opts.keepSnapshotIds) ? opts.keepSnapshotIds : [])])],
    });
    retentionWarning = pruneRes?.ok === false ? pruneRes.error || 'Retention prune could not complete cleanly' : /** @type {any} */ (pruneRes)?.warning || null;
  }

  const reloginChecklist = buildAuthReloginChecklist(
    snapshot,
    plan.map((p) => ({ path: p.destPath, harness: p.entry.harness, category: p.entry.category }))
  );
  return {
    ok: true,
    dryRun: false,
    rebased: true,
    snapshotId: snapshot.id,
    machineId,
    preRestoreSnapshotId,
    restored,
    incompatible,
    skipped,
    reloginChecklist,
    ...(retentionWarning ? { retentionWarning } : {}),
  };
}

/**
 * Cold-machine `--rebase` restore onto the current host's home/config/project directories.
 * Supports `--dry-run`, flags OS-incompatible entries, holds the backup store lock across safety capture,
 * streaming atomic file writes, and deferred retention, and emits a post-restore auth re-login checklist.
 *
 * @param {string} rawRef
 * @param {Record<string, any>} [opts]
 * @feature backup-store
 * @feature config-writes
 * @boundary Re-maps Manifest v2 logical paths to target host roots, checks OS compatibility and path boundaries, and writes restored files atomically.
 */
export function restoreRebasedSnapshot(rawRef, opts = {}) {
  const resolved = opts.resolvedSnapshot?.ok ? opts.resolvedSnapshot : resolveBackupOrRemoteSnapshot(rawRef, opts);
  if (!resolved.ok) return resolved;
  if (resolved.snapshot.redactedPlaintext === true && !opts.allowRedacted) {
    return {
      ok: false,
      code: 'EREDACTED',
      error: 'Refused to restore a redacted plaintext snapshot without explicit confirmation (secrets are replaced with [REDACTED]).',
    };
  }
  const dryRun = Boolean(opts.dryRun);
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLock(
    storeDir,
    (dirs) => executeRebasedRestoreUnlocked(dirs, resolved, opts),
    {
      create: !dryRun,
      lockless: dryRun,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
    }
  );
}

/**
 * Async cancellation-aware cold-machine `--rebase` restore onto the current host.
 *
 * @param {string} rawRef
 * @param {Record<string, any>} [opts]
 */
export async function restoreRebasedSnapshotAsync(rawRef, opts = {}) {
  if (opts.signal?.aborted) {
    return { ok: false, code: 'EABORTED', error: 'Rebase restore cancelled', restored: [], incompatible: [], skipped: [], preRestoreSnapshotId: null };
  }
  const resolved = opts.resolvedSnapshot?.ok ? opts.resolvedSnapshot : resolveBackupOrRemoteSnapshot(rawRef, opts);
  if (!resolved.ok) return resolved;
  if (resolved.snapshot.redactedPlaintext === true && !opts.allowRedacted) {
    return {
      ok: false,
      code: 'EREDACTED',
      error: 'Refused to restore a redacted plaintext snapshot without explicit confirmation (secrets are replaced with [REDACTED]).',
    };
  }
  const dryRun = Boolean(opts.dryRun);
  const storeDir = getBackupStoreDir(opts);
  return withBackupStoreLockAsync(
    storeDir,
    async (dirs) => executeRebasedRestoreUnlockedAsync(dirs, resolved, opts),
    {
      create: !dryRun,
      lockless: dryRun,
      hasExplicitStoreOverride: hasExplicitBackupStoreOverride(opts),
      lockTimeoutMs: opts.lockTimeoutMs,
      staleLockMs: opts.staleLockMs,
      signal: opts.signal || null,
    }
  );
}
