// Doctor submodule: locks-cache.js

import fs from 'node:fs';
import { createHash } from 'node:crypto';
import { dataParents, footprintLabel, openCodeDataDir, safeDataParents } from '../disk-footprint.js';
import path from 'node:path';
import os from 'node:os';
import { normalizeFsPath } from '../platform.js';
import { resolveWorkspaceCwd } from '../wsl-workspace.js';
import { isPathInsideDir, lstatSafe, realpathSafe } from '../fs-safe.js';
import { HARNESS_CATALOG } from '../catalog.js';
import { isProtectedAuthFile } from '../ecosystem.js';
import { resolveLocalPathSafe } from '../ecosystem/shared.js';
import { formatBytes } from '../updater.js';
import {
  resolveEnvOverrideDir,
  isRemoteOrWslUncPathLocal,
  formatLimitBytes,
  openAndReadNoFollowSingleFd,
} from './helpers.js';
import {
  DEFAULT_STATE_BLOAT_WARN_BYTES,
  DEFAULT_STATE_BLOAT_ERROR_BYTES,
  DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT,
  DEFAULT_CACHE_BLOAT_BYTES,
  DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES,
} from './constants.js';
import { measureCachePrune } from './fix-cache-bloat.js';
import { verifyNoSymlinkedAncestors } from './fixers/shared.js';

const MAX_STATE_PROBE_DEPTH = 6;
const MAX_STATE_PROBE_ENTRIES = 5000;

const BUILTIN_HARNESS_IDS = new Set(HARNESS_CATALOG.map((h) => h.id));
const HARNESS_OWNED_DIR_ALIASES = new Map([
  ['claude', ['claude', 'claude-code']],
  ['agy', ['agy', 'antigravity']],
  ['opencode', ['opencode', 'open-code']],
  ['pi', ['pi', 'pi-coding-agent']],
  ['kilocode', ['kilocode', 'kilo-code']],
]);
const LOCKFILE_NAME_RE = /^(?:\.?lock|.+[._-]lock)$/i;

function hasNoSymlinkUpToRoot(leafDir, trustedRoot) {
  const normRoot = normalizeFsPath(trustedRoot);
  let cur = path.resolve(leafDir);
  let guard = 0;
  while (guard++ < 64) {
    const st = lstatSafe(cur);
    if (!st || st.isSymbolicLink() || !st.isDirectory()) return false;
    if (normalizeFsPath(cur) === normRoot) return true;
    const next = path.dirname(cur);
    if (next === cur) return false;
    cur = next;
  }
  return false;
}

function getTrustedHarnessOwnedDirs(harnessId, opts = {}) {
  const home = opts.homeDir || os.homedir();
  const localAppData = resolveEnvOverrideDir(
    opts.localAppDataDir,
    'LOCALAPPDATA',
    opts,
    path.join(home, 'AppData', 'Local')
  );
  const appData = resolveEnvOverrideDir(opts.appDataDir, 'APPDATA', opts, path.join(home, 'AppData', 'Roaming'));
  const xdgDataHome = resolveEnvOverrideDir(
    opts.xdgDataHome,
    'XDG_DATA_HOME',
    opts,
    path.join(home, '.local', 'share')
  );
  const xdgCacheHome = resolveEnvOverrideDir(opts.xdgCacheHome, 'XDG_CACHE_HOME', opts, path.join(home, '.cache'));
  const xdgConfigHome = resolveEnvOverrideDir(opts.xdgConfigHome, 'XDG_CONFIG_HOME', opts, path.join(home, '.config'));

  const names = HARNESS_OWNED_DIR_ALIASES.get(harnessId) || [harnessId];
  const dirs = [];
  const seen = new Set();
  const addDir = (d) => {
    if (!d) return;
    const norm = normalizeFsPath(d);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    dirs.push(path.resolve(d));
  };

  // Under homeDir: only dot-prefixed harness-owned directories (e.g. ~/.hermes, ~/.claude)
  for (const name of names) {
    addDir(path.join(home, `.${name}`));
  }

  // Under platform app/XDG roots: harness-named or dot-prefixed subdirectories
  const containerRoots = [
    localAppData,
    appData,
    xdgDataHome,
    xdgCacheHome,
    xdgConfigHome,
    path.join(home, 'Library', 'Caches'),
    path.join(home, 'Library', 'Application Support'),
  ];
  for (const root of containerRoots) {
    if (!root) continue;
    for (const name of names) {
      addDir(path.join(root, name));
      addDir(path.join(root, `.${name}`));
    }
  }

  return dirs;
}

/**
 * Verify that `lockPath` is a trusted stale lockfile owned by a built-in (non-custom) harness:
 * - Built-in cataloged harness (`!harness.custom` and `BUILTIN_HARNESS_IDS.has(harness.id)`)
 * - Filename ends in `.lock` or `lock` and is not a protected auth file
 * - Regular non-symlink file with non-symlink parent directory (and no symlink ancestors up to the owned root)
 * - Located inside a known harness-owned directory under homeDir / LOCALAPPDATA / XDG_DATA_HOME / XDG_CACHE_HOME / XDG_CONFIG_HOME
 */
export function isTrustedStaleLockPath(harness, lockPath, opts = {}) {
  if (!harness || typeof harness !== 'object' || harness.custom) return false;
  const harnessId = typeof harness.id === 'string' ? harness.id.trim() : '';
  if (!harnessId || !BUILTIN_HARNESS_IDS.has(harnessId)) return false;

  if (typeof lockPath !== 'string') return false;
  const trimmed = lockPath.trim();
  if (!trimmed || trimmed.includes('\0')) return false;

  const resolved = path.resolve(trimmed);
  if (isProtectedAuthFile(resolved)) return false;

  const baseName = path.basename(resolved);
  if (!LOCKFILE_NAME_RE.test(baseName)) return false;

  const lst = lstatSafe(resolved);
  if (!lst || lst.isSymbolicLink() || !lst.isFile()) return false;

  const parentDir = path.dirname(resolved);
  const parentLst = lstatSafe(parentDir);
  if (!parentLst || parentLst.isSymbolicLink() || !parentLst.isDirectory()) return false;

  const realParent = realpathSafe(parentDir);
  if (!realParent) return false;

  const ownedRoots = getTrustedHarnessOwnedDirs(harnessId, opts);
  for (const root of ownedRoots) {
    if (!isPathInsideDir(parentDir, root)) continue;
    if (!hasNoSymlinkUpToRoot(parentDir, root)) continue;
    const realRoot = realpathSafe(root);
    if (!realRoot || !isPathInsideDir(realParent, realRoot)) continue;
    return true;
  }

  return false;
}

function resolveSafeDescendantPath(baseRoot, relSegments) {
  if (typeof baseRoot !== 'string' || !baseRoot.trim() || isRemoteOrWslUncPathLocal(baseRoot)) return null;
  const rootRes = resolveLocalPathSafe(baseRoot, { rejectProtectedAuth: false });
  if (!rootRes.ok || !rootRes.isDirectory) return null;

  let cur = rootRes.path;
  let lastStat = null;
  for (let i = 0; i < relSegments.length; i++) {
    const seg = relSegments[i];
    if (!seg || seg === '.' || seg === '..' || seg.includes('/') || seg.includes('\\') || seg.includes('\0')) {
      return null;
    }
    cur = path.join(cur, seg);
    const lst = lstatSafe(cur);
    if (!lst || lst.isSymbolicLink()) return null;
    if (i < relSegments.length - 1 && !lst.isDirectory()) return null;
    lastStat = lst;
  }

  if (!lastStat) return null;
  if (!isPathInsideDir(cur, rootRes.path)) return null;
  return { path: cur, stat: lastStat, rootPath: rootRes.path };
}

const MAX_PACKED_REFS_BYTES = 2 * 1024 * 1024;

function measureDirBytesBoundedSafe(
  rootDir,
  {
    maxDepth = MAX_STATE_PROBE_DEPTH,
    maxEntries = MAX_STATE_PROBE_ENTRIES,
    opendirSync = fs.opendirSync,
    lstatSync = fs.lstatSync,
    collectRefNames = null,
    refPrefix = '',
  } = {}
) {
  const stack = [{ dir: rootDir, depth: 0, relPrefix: '' }];
  let totalBytes = 0;
  let fileCount = 0;
  let entriesVisited = 0;
  let truncated = false;
  let readErrors = 0;

  while (stack.length > 0) {
    const { dir, depth, relPrefix } = stack.pop();
    let dirHandle;
    try {
      dirHandle = opendirSync(dir);
    } catch {
      readErrors++;
      continue;
    }
    try {
      while (true) {
        const entry = dirHandle.readSync();
        if (entry === null) break;
        if (entriesVisited >= maxEntries) {
          truncated = true;
          return { totalBytes, fileCount, entriesVisited, truncated, readErrors, incomplete: true };
        }
        entriesVisited++;
        if (entry.isSymbolicLink()) continue;
        const full = path.join(dir, entry.name);
        let lst;
        try {
          lst = lstatSync(full);
        } catch (err) {
          if (err?.code !== 'ENOENT') readErrors++;
          continue;
        }
        if (!lst || lst.isSymbolicLink()) continue;
        const relName = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (lst.isFile()) {
          totalBytes += lst.size;
          fileCount++;
          if (collectRefNames) collectRefNames.add(`${refPrefix}${relName}`);
        } else if (lst.isDirectory()) {
          if (depth < maxDepth) {
            stack.push({ dir: full, depth: depth + 1, relPrefix: relName });
          } else {
            truncated = true;
          }
        }
      }
    } catch {
      readErrors++;
    } finally {
      try {
        dirHandle.closeSync();
      } catch {
        // Best-effort dir handle close
      }
    }
  }

  return { totalBytes, fileCount, entriesVisited, truncated, readErrors, incomplete: truncated || readErrors > 0 };
}

// Always check the main DB, even when discovery hits the entry cap.
// A sidecar alone can identify an orphan bundle. Never recurse into storage.
function openCodeDbNames(dir, maxEntries, opendirSync) {
  const names = new Set(['opencode.db']);
  let handle;
  let truncated = false;
  let readErrors = 0;
  try {
    handle = opendirSync(dir);
    for (let i = 0; ; i++) {
      const entry = handle.readSync();
      if (!entry) break;
      if (i >= maxEntries) {
        truncated = true;
        break;
      }
      if (!entry.isFile() || entry.isSymbolicLink()) continue;
      const name = entry.name.replace(/-(?:wal|shm)$/, '');
      if (/^opencode-[^/\\:\x00-\x1f]+\.db$/.test(name)) names.add(name);
    }
  } catch {
    readErrors++;
  } finally {
    try {
      handle?.closeSync();
    } catch {
      // Closing the handle does not affect the measured sizes.
    }
  }
  return { names: [...names].sort(), truncated, readErrors };
}

function measureSqliteDbBundleSafe(dirInfo, dbFileName) {
  const dbPath = path.join(dirInfo.path, dbFileName);
  const walPath = path.join(dirInfo.path, `${dbFileName}-wal`);
  const shmPath = path.join(dirInfo.path, `${dbFileName}-shm`);

  const dbStat = lstatSafe(dbPath);
  const walStat = lstatSafe(walPath);
  const shmStat = lstatSafe(shmPath);

  const hasRegularDb = Boolean(dbStat && !dbStat.isSymbolicLink() && dbStat.isFile());
  const dbIsSymlink = Boolean(dbStat && dbStat.isSymbolicLink());
  const dbBytes = hasRegularDb ? dbStat.size : 0;
  const walBytes = walStat && !walStat.isSymbolicLink() && walStat.isFile() ? walStat.size : 0;
  const shmBytes = shmStat && !shmStat.isSymbolicLink() && shmStat.isFile() ? shmStat.size : 0;
  const totalBytes = dbBytes + walBytes + shmBytes;

  if (totalBytes <= 0) return null;
  return {
    totalBytes,
    dbBytes,
    walBytes,
    shmBytes,
    hasRegularDb,
    dbIsSymlink,
  };
}

function probeOpenCodeDatabases({
  homeDir, xdgDataHome, warnLimit, errorLimit, maxProbeEntries, probeOpendir, items, stateBloat,
}) {
  const displayDir = openCodeDataDir(homeDir, xdgDataHome);
  if (isRemoteOrWslUncPathLocal(displayDir) || !safeDataParents(dataParents(displayDir, homeDir), fs)) return;
  const dirInfo = resolveSafeDescendantPath(path.dirname(displayDir), ['opencode']);
  if (!dirInfo?.stat.isDirectory()) return;
  const { names, truncated, readErrors } = openCodeDbNames(dirInfo.path, maxProbeEntries, probeOpendir);
  if (truncated || readErrors) {
    const record = {
      id: 'db-scan', harnessId: 'opencode', label: 'OpenCode SQLite databases', path: displayDir,
      truncated, readErrors, incomplete: true, exceededThreshold: false, maxEntries: maxProbeEntries,
    };
    stateBloat.push(record);
    items.push({
      key: 'state-bloat:opencode:db-scan', kind: 'state-bloat', severity: 'info',
      title: 'OpenCode database scan incomplete', harness: 'opencode', path: displayDir,
      detail: truncated ? `Database discovery reached the ${maxProbeEntries} entry cap.` : 'Could not list all OpenCode databases.',
      stateBloat: record, actions: ['open-path'],
    });
  }
  for (const name of names) {
    const dbProbe = measureSqliteDbBundleSafe(dirInfo, name);
    if (!dbProbe || dbProbe.totalBytes < warnLimit) continue;
    const severity = dbProbe.totalBytes >= errorLimit ? 'error' : 'warn';
    const sizeStr = formatBytes(dbProbe.totalBytes);
    const walNote = dbProbe.walBytes > 0 ? ` (includes ${formatBytes(dbProbe.walBytes)} WAL)` : '';
    const isOrphanSidecar = !dbProbe.hasRegularDb;
    const label = footprintLabel(name);
    const targetDisplayPath = isOrphanSidecar || label !== name ? displayDir : path.join(displayDir, name);
    const record = {
      id: 'db',
      harnessId: 'opencode',
      label: isOrphanSidecar ? 'OpenCode SQLite sidecars' : 'OpenCode SQLite database',
      path: targetDisplayPath,
      sizeBytes: dbProbe.totalBytes,
      dbBytes: dbProbe.dbBytes,
      walBytes: dbProbe.walBytes,
      shmBytes: dbProbe.shmBytes,
      hasRegularDb: dbProbe.hasRegularDb,
      dbIsSymlink: dbProbe.dbIsSymlink,
      thresholdBytes: warnLimit,
      errorThresholdBytes: errorLimit,
      truncated: false,
      exceededThreshold: true,
    };
    stateBloat.push(record);
    const placeholder = name === 'opencode.db' ? '<path-to-opencode.db>' : '<path-to-database>';
    const detail = isOrphanSidecar
      ? `OpenCode SQLite sidecar files (${label}-wal / -shm) use ${sizeStr}${walNote}, exceeding the ${formatLimitBytes(warnLimit)} threshold, while ${label} is ${dbProbe.dbIsSymlink ? 'a symlink' : 'missing or not a regular file'}. Inspect the directory and remove orphaned sidecars only after confirming OpenCode is closed and no active database depends on them.`
      : `OpenCode SQLite database (${label}) uses ${sizeStr}${walNote}, exceeding the ${formatLimitBytes(warnLimit)} threshold. Close OpenCode, create a WAL-safe backup with \`sqlite3 ${placeholder} ".backup <backup-path>"\` (or run \`PRAGMA wal_checkpoint(TRUNCATE);\` before copying so uncheckpointed -wal transactions are included), and compact it with \`sqlite3 ${placeholder} "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;"\` to reclaim space without deleting transcripts.`;
    items.push({
      key: name === 'opencode.db' ? 'state-bloat:opencode:db' :
        `state-bloat:opencode:db:${createHash('sha256').update(name).digest('hex').slice(0, 16)}`,
      kind: 'state-bloat',
      severity,
      title: `${record.label} bloat (${sizeStr})`,
      subtitle: sizeStr,
      detail,
      harness: 'opencode',
      path: targetDisplayPath,
      sizeBytes: dbProbe.totalBytes,
      stateBloat: record,
      actions: ['open-path'],
    });
  }
}

function probeHarnessStateBloat(opts = {}) {
  const items = [];
  const stateBloat = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = resolveWorkspaceCwd(opts.cwd, opts);
  if (!homeDir && !cwd) return { items, stateBloat };

  const hasCustomWarn = Number.isFinite(opts.stateBloatThresholdBytes) && opts.stateBloatThresholdBytes > 0;
  const warnLimit = hasCustomWarn ? opts.stateBloatThresholdBytes : DEFAULT_STATE_BLOAT_WARN_BYTES;
  const errorLimit =
    Number.isFinite(opts.stateBloatErrorBytes) && opts.stateBloatErrorBytes > 0
      ? Math.max(opts.stateBloatErrorBytes, warnLimit)
      : hasCustomWarn
        ? Math.max(warnLimit * 4, warnLimit + 1)
        : DEFAULT_STATE_BLOAT_ERROR_BYTES;
  const refWarnLimit =
    Number.isFinite(opts.codexTurnDiffRefThreshold) && opts.codexTurnDiffRefThreshold > 0
      ? Math.floor(opts.codexTurnDiffRefThreshold)
      : DEFAULT_CODEX_TURN_DIFF_REF_WARN_COUNT;
  const maxProbeDepth =
    Number.isFinite(opts.stateProbeMaxDepth) && opts.stateProbeMaxDepth >= 0
      ? Math.floor(opts.stateProbeMaxDepth)
      : MAX_STATE_PROBE_DEPTH;
  const maxProbeEntries =
    Number.isFinite(opts.stateProbeMaxEntries) && opts.stateProbeMaxEntries > 0
      ? Math.floor(opts.stateProbeMaxEntries)
      : MAX_STATE_PROBE_ENTRIES;

  const xdgDataHome = resolveEnvOverrideDir(
    opts.xdgDataHome,
    'XDG_DATA_HOME',
    opts,
    homeDir ? path.join(homeDir, '.local', 'share') : null
  );

  if (homeDir) {
    const dirSpecs = [
      {
        id: 'file-history',
        harnessId: 'claude',
        label: 'Claude Code file-history',
        segments: ['.claude', 'file-history'],
        remediation:
          'Review and prune old file-history snapshots you no longer need. Never auto-delete active session transcripts or memory without backing up first.',
      },
      {
        id: 'projects',
        harnessId: 'claude',
        label: 'Claude Code projects',
        segments: ['.claude', 'projects'],
        remediation:
          'Archive or remove stale project transcript folders inside ~/.claude/projects that you no longer need. Never auto-delete active transcripts or memory.',
      },
      {
        id: 'debug',
        harnessId: 'claude',
        label: 'Claude Code debug logs',
        segments: ['.claude', 'debug'],
        remediation:
          'Clear old diagnostic log files in ~/.claude/debug (for example logs older than 14 days).',
      },
      {
        id: 'sessions',
        harnessId: 'codex',
        label: 'Codex CLI sessions',
        segments: ['.codex', 'sessions'],
        remediation:
          'Archive or prune old session transcripts in ~/.codex/sessions that you no longer need. Never auto-delete transcripts without reviewing first.',
      },
      {
        id: 'conversations',
        harnessId: 'agy',
        label: 'Antigravity conversations',
        segments: ['.gemini', 'antigravity-cli', 'conversations'],
        remediation: 'Review conversations in Antigravity. Back up transcripts before removing any history.',
      },
      {
        id: 'tmp',
        harnessId: 'gemini',
        label: 'Gemini CLI / Antigravity tmp',
        segments: ['.gemini', 'tmp'],
        remediation:
          'Review and prune stale temporary artifacts in ~/.gemini/tmp when Gemini CLI / Antigravity is not running.',
      },
    ];

    const probeOpendir = typeof opts.stateProbeOpendirSync === 'function' ? opts.stateProbeOpendirSync : fs.opendirSync;
    const probeLstat = typeof opts.stateProbeLstatSync === 'function' ? opts.stateProbeLstatSync : fs.lstatSync;

    for (const spec of dirSpecs) {
      const resolved = resolveSafeDescendantPath(homeDir, spec.segments);
      if (!resolved || !resolved.stat.isDirectory()) continue;
      const probe = measureDirBytesBoundedSafe(resolved.path, {
        maxDepth: maxProbeDepth,
        maxEntries: maxProbeEntries,
        opendirSync: probeOpendir,
        lstatSync: probeLstat,
      });
      const exceededThreshold = probe.totalBytes >= warnLimit;
      const isIncomplete = Boolean(probe.truncated || probe.readErrors > 0);
      if (!exceededThreshold && !isIncomplete) continue;

      const displayPath = path.join(homeDir, ...spec.segments);
      const sizeStr = `${formatBytes(probe.totalBytes)}${isIncomplete ? '+' : ''}`;
      const severity = exceededThreshold ? (probe.totalBytes >= errorLimit ? 'error' : 'warn') : 'info';
      const onlyReadErrors = !probe.truncated && probe.readErrors > 0;
      const record = {
        id: spec.id,
        harnessId: spec.harnessId,
        label: spec.label,
        path: displayPath,
        sizeBytes: probe.totalBytes,
        thresholdBytes: warnLimit,
        errorThresholdBytes: errorLimit,
        truncated: probe.truncated,
        readErrors: probe.readErrors,
        incomplete: isIncomplete,
        exceededThreshold,
        entriesVisited: probe.entriesVisited,
        maxEntries: maxProbeEntries,
      };
      stateBloat.push(record);
      const errorNote = probe.readErrors > 0 ? `; ${probe.readErrors} unreadable directory/entry error(s)` : '';
      items.push({
        key: `state-bloat:${spec.harnessId}:${spec.id}`,
        kind: 'state-bloat',
        severity,
        title: exceededThreshold
          ? `${spec.label} bloat (${sizeStr})`
          : onlyReadErrors
            ? `${spec.label} scan incomplete (${sizeStr})`
            : `${spec.label} scan capped (${sizeStr})`,
        subtitle: exceededThreshold ? sizeStr : onlyReadErrors ? `${sizeStr} (incomplete)` : `${sizeStr} (capped)`,
        detail: exceededThreshold
          ? `${spec.label} uses ${sizeStr}${probe.truncated ? ` (bounded scan cap of ${maxProbeEntries} entries / depth ${maxProbeDepth} reached${errorNote})` : probe.readErrors > 0 ? ` (${probe.readErrors} unreadable directory/entry error(s))` : ''}, exceeding the ${formatLimitBytes(warnLimit)} threshold. ${spec.remediation}`
          : onlyReadErrors
            ? `${spec.label} encountered ${probe.readErrors} unreadable directory/entry error(s) with at least ${sizeStr} measured so far (threshold: ${formatLimitBytes(warnLimit)}). Inspect permissions or check this directory directly to confirm total disk usage. ${spec.remediation}`
            : `${spec.label} reached the bounded scan cap (${maxProbeEntries} entries / depth ${maxProbeDepth}${errorNote}) with at least ${sizeStr} measured so far (threshold: ${formatLimitBytes(warnLimit)}). Inspect this directory directly to confirm total disk usage. ${spec.remediation}`,
        harness: spec.harnessId,
        path: displayPath,
        sizeBytes: probe.totalBytes,
        stateBloat: record,
        actions:
          spec.id === 'file-history' || spec.id === 'debug' || spec.id === 'tmp'
            ? ['prune-state', 'open-path']
            : ['open-path'],
      });
    }

    probeOpenCodeDatabases({
      homeDir, xdgDataHome, warnLimit, errorLimit, maxProbeEntries, probeOpendir, items, stateBloat,
    });
  }

  // Optional safe workspace Codex turn-diffs ref count check (loose .git/refs/codex/turn-diffs + .git/packed-refs)
  if (cwd) {
    const probeOpendir = typeof opts.stateProbeOpendirSync === 'function' ? opts.stateProbeOpendirSync : fs.opendirSync;
    const probeLstat = typeof opts.stateProbeLstatSync === 'function' ? opts.stateProbeLstatSync : fs.lstatSync;
    const refNames = new Set();
    let totalBytes = 0;
    let truncated = false;
    let readErrors = 0;
    let looseRefCount = 0;
    let packedRefCount = 0;

    const turnDiffsDir = resolveSafeDescendantPath(cwd, ['.git', 'refs', 'codex', 'turn-diffs']);
    const hasLooseDir = Boolean(turnDiffsDir && turnDiffsDir.stat.isDirectory());
    if (hasLooseDir) {
      const refProbe = measureDirBytesBoundedSafe(turnDiffsDir.path, {
        maxDepth: Math.min(4, maxProbeDepth),
        maxEntries: maxProbeEntries,
        opendirSync: probeOpendir,
        lstatSync: probeLstat,
        collectRefNames: refNames,
        refPrefix: 'refs/codex/turn-diffs/',
      });
      looseRefCount = refNames.size;
      totalBytes += refProbe.totalBytes;
      if (refProbe.truncated) truncated = true;
      readErrors += refProbe.readErrors;
    }

    const gitDir = resolveSafeDescendantPath(cwd, ['.git']);
    const hasGitDir = Boolean(gitDir && gitDir.stat.isDirectory());
    let hasPackedRefs = false;
    if (hasGitDir) {
      const packedRefsPath = path.join(gitDir.path, 'packed-refs');
      const packedRead = openAndReadNoFollowSingleFd(packedRefsPath, MAX_PACKED_REFS_BYTES);
      if (packedRead.status === 'oversized') {
        hasPackedRefs = true;
        truncated = true;
      } else if (packedRead.status === 'unreadable') {
        hasPackedRefs = true;
        readErrors++;
      } else if (packedRead.status === 'ok') {
        hasPackedRefs = true;
        const packedLines = packedRead.text.split(/\r?\n/);
        for (const rawLine of packedLines) {
          const trimmed = rawLine.trim();
          if (!trimmed || trimmed.startsWith('#') || trimmed.startsWith('^')) continue;
          const m = trimmed.match(/^[0-9a-f]{40,64}\s+(.+)$/i);
          if (!m) continue;
          const refName = m[1].trim();
          if (!refName.startsWith('refs/codex/turn-diffs/')) continue;
          if (refNames.has(refName)) continue;
          if (refNames.size >= maxProbeEntries) {
            truncated = true;
            break;
          }
          refNames.add(refName);
          packedRefCount++;
        }
      }
    }

    const totalRefCount = refNames.size;
    const isIncomplete = truncated || readErrors > 0;
    const exceededRefLimit = totalRefCount >= refWarnLimit;
    if (exceededRefLimit || (isIncomplete && (hasLooseDir || hasPackedRefs))) {
      const displayPath = hasLooseDir
        ? path.join(cwd, '.git', 'refs', 'codex', 'turn-diffs')
        : path.join(cwd, '.git', 'packed-refs');
      const severity = exceededRefLimit ? (totalRefCount >= refWarnLimit * 5 ? 'error' : 'warn') : 'info';
      const onlyReadErrors = !truncated && readErrors > 0;
      const refLabel = `${totalRefCount}${isIncomplete ? '+' : ''} refs`;
      const sourceLabel =
        packedRefCount > 0 && looseRefCount > 0
          ? '.git/refs/codex/turn-diffs and .git/packed-refs'
          : packedRefCount > 0 || !hasLooseDir
            ? '.git/packed-refs (refs/codex/turn-diffs/*)'
            : '.git/refs/codex/turn-diffs';
      const record = {
        id: 'turn-diffs',
        harnessId: 'codex',
        label: 'Codex workspace turn-diff refs',
        path: displayPath,
        sizeBytes: totalBytes,
        refCount: totalRefCount,
        looseRefCount,
        packedRefCount,
        refThreshold: refWarnLimit,
        truncated,
        readErrors,
        incomplete: isIncomplete,
        exceededThreshold: exceededRefLimit,
      };
      stateBloat.push(record);
      items.push({
        key: 'state-bloat:codex:turn-diffs',
        kind: 'state-bloat',
        severity,
        title: exceededRefLimit
          ? `Codex workspace turn-diff refs bloat (${refLabel})`
          : onlyReadErrors
            ? `Codex workspace turn-diff refs scan incomplete (${refLabel})`
            : `Codex workspace turn-diff refs scan capped (${refLabel})`,
        subtitle: exceededRefLimit ? refLabel : onlyReadErrors ? `${refLabel} (incomplete)` : `${refLabel} (capped)`,
        detail: exceededRefLimit
          ? `Workspace ${sourceLabel} contains ${refLabel} (threshold: ${refWarnLimit}), which can slow git operations. Inspect unused refs, remove reviewed turn-diff refs with \`git update-ref -d <ref>\`, and optionally run ordinary \`git gc\` (preserving Git's default prune grace period).`
          : onlyReadErrors
            ? `Workspace ${sourceLabel} encountered ${readErrors} unreadable directory/entry error(s) with at least ${refLabel} measured so far (threshold: ${refWarnLimit}). Inspect permissions directly and remove reviewed unused refs with \`git update-ref -d <ref>\` followed by ordinary \`git gc\`.`
            : `Workspace ${sourceLabel} reached the bounded scan cap with at least ${refLabel} measured so far (threshold: ${refWarnLimit}). Inspect directly and remove reviewed unused refs with \`git update-ref -d <ref>\` followed by ordinary \`git gc\`.`,
        harness: 'codex',
        path: displayPath,
        sizeBytes: totalBytes,
        refCount: totalRefCount,
        stateBloat: record,
        actions: ['prune-state', 'open-path'],
      });
    }
  }

  return { items, stateBloat };
}

function buildFootprintFinding(h, { limit, minReclaimableBytes, opts }) {
  const footprintCapped = Boolean(h.diskFootprintCapped);
  const footprintUnscanned = Boolean(
    h.diskFootprintUnscanned || (footprintCapped && h.dataBytes === null && h.cacheBytes === null)
  );
  const hasExplicitCacheBytes = h.cacheBytes !== undefined && h.cacheBytes !== null;
  const cacheBytes = Number(h.cacheBytes || 0);
  const dataBytes = Number(h.dataBytes || 0);
  const diskBytes = Number(h.diskBytes || 0);
  const legacyCacheBytes = !hasExplicitCacheBytes && h.dataBytes === undefined ? diskBytes : 0;
  const footprintCacheBytes = Math.max(cacheBytes, legacyCacheBytes);
  const effectiveDataBytes = Math.max(dataBytes, diskBytes);
  const isDataFootprintBloat = !footprintUnscanned && effectiveDataBytes > limit;
  if (footprintCacheBytes <= limit && footprintCacheBytes < minReclaimableBytes && !isDataFootprintBloat && !footprintCapped && !footprintUnscanned) return null;

  const rawCacheDirs = Array.isArray(h.cacheDirs)
    ? h.cacheDirs.filter((d) => typeof d === 'string' && d.trim())
    : [];
  const scan = !footprintUnscanned && (footprintCacheBytes > 0 || footprintCapped) && rawCacheDirs.length > 0
    ? measureCachePrune(rawCacheDirs, footprintCacheBytes, limit, verifyNoSymlinkedAncestors, opts)
    : null;
  const measured = scan && !('error' in scan) ? scan : null;
  // The cache-only scan can cover more entries than a capped harness footprint.
  const scannedBytes = measured ? measured.eligibleBytes + measured.recentBytes + measured.excludedBytes : 0;
  const totalCacheBytes = Math.max(footprintCacheBytes, scannedBytes);
  const reclaimableCacheBytes = measured && !measured.blockedByRetention ? measured.eligibleBytes : 0;
  const canPrune = reclaimableCacheBytes >= minReclaimableBytes;
  const isCacheBloat = canPrune || (!footprintUnscanned && totalCacheBytes > limit);
  if (!isCacheBloat && !isDataFootprintBloat && !footprintCapped && !footprintUnscanned) return null;
  const cacheDirs = canPrune ? rawCacheDirs : [];
  const severity = canPrune ? 'warn' : 'info';
  const bloatBytes = isCacheBloat ? totalCacheBytes : Math.max(totalCacheBytes, effectiveDataBytes);
  const sizeLabel = footprintUnscanned
    ? 'unscanned (cap reached)'
    : footprintCapped
      ? `≥ ${formatBytes(bloatBytes)}`
      : formatBytes(bloatBytes);
  const harnessName = h.name || h.id;

  const title = isCacheBloat
    ? footprintCapped
      ? `${harnessName} cache bloat (${sizeLabel}, capped)`
      : `${harnessName} cache bloat`
    : isDataFootprintBloat
      ? footprintCapped
        ? `${harnessName} large data footprint (${sizeLabel}, capped)`
        : `${harnessName} large data footprint`
      : footprintUnscanned
        ? `${harnessName} footprint unscanned (cap reached)`
        : `${harnessName} footprint scan capped (${sizeLabel})`;

  const capSuffix = footprintCapped ? ', entry cap reached' : '';
  const reclaimLabel = `reclaimable cache: ${formatBytes(reclaimableCacheBytes)}`;
  const cacheDesc = `total cache: ${footprintCapped ? '≥ ' : ''}${formatBytes(totalCacheBytes)}, ${reclaimLabel}`;
  let detail;
  if (isCacheBloat) {
    const prefix = totalCacheBytes > limit
      ? `Cache footprint (${sizeLabel}${capSuffix}) exceeds ${formatBytes(limit)} threshold (${reclaimLabel}).`
      : `Cache footprint (${sizeLabel}${capSuffix}, ${reclaimLabel}) meets the ${formatBytes(minReclaimableBytes)} reclaimable minimum.`;
    if (!canPrune) {
      const reason = measured?.recentCount && !measured.eligibleBytes
        ? 'Recent files are preserved.'
        : 'Inspect cache directories manually.';
      detail = `${prefix} No automatic prune. ${reason}`;
    } else {
      const count = measured.safeCacheDirs.length;
      const kind = measured.hasLogDirs ? 'log/cache' : 'cache';
      const action = measured.hasLogDirs ? 'pruned with confirmation' : 'safely pruned';
      detail = `${prefix} ${count} ${kind} director${count === 1 ? 'y' : 'ies'} can be ${action} (recent files are preserved).`;
    }
  } else if (isDataFootprintBloat) {
    const isMultiDataDir = Array.isArray(h.dataDirs) && h.dataDirs.length > 1;
    detail = `${isMultiDataDir ? 'Combined data directories' : 'Data directory'} (${sizeLabel}${capSuffix}) ${isMultiDataDir ? 'exceed' : 'exceeds'} ${formatBytes(limit)} threshold (${cacheDesc}). Inspect before removing session/config files.`;
    const top = Array.isArray(h.topDataSubdirs) ? h.topDataSubdirs.slice(0, 3) : [];
    const labels = top.filter((d) => Number.isFinite(d?.sizeBytes) && d.sizeBytes > 0)
      .map((d) => `${footprintLabel(d.name)}/ ${footprintCapped ? '≥ ' : ''}${formatBytes(d.sizeBytes)}`);
    if (labels.length) detail += ` Largest measured folders: ${labels.join(', ')}.`;
  } else if (footprintUnscanned) {
    detail = `Disk footprint scan reached the entry cap before measuring ${harnessName}; actual size may exceed the ${formatBytes(limit)} threshold. Inspect data directories directly.`;
  } else {
    detail = `Disk footprint scan reached the entry cap after measuring ${sizeLabel} (${cacheDesc}); actual size may exceed the ${formatBytes(limit)} threshold. Inspect data directories directly.`;
  }

  const sizes = {
    cacheBytes: footprintUnscanned ? null : totalCacheBytes,
    reclaimableCacheBytes: footprintUnscanned ? null : reclaimableCacheBytes,
  };
  const record = {
    harnessId: h.id,
    harnessName,
    severity,
    sizeBytes: bloatBytes,
    ...sizes,
    dataBytes: footprintUnscanned ? null : effectiveDataBytes,
    thresholdBytes: limit,
    cacheDirs,
    canPrune,
    footprintCapped,
    footprintUnscanned,
  };
  const kind = isCacheBloat ? 'cache-bloat' : 'data-footprint';
  const item = {
    key: `${kind}:${h.id}`,
    kind,
    severity,
    title,
    subtitle: sizeLabel,
    detail,
    harness: h,
    path: canPrune
      ? cacheDirs[0] || null
      : (Array.isArray(h.dataDirs) && h.dataDirs[0]) || rawCacheDirs[0] || null,
    sizeBytes: bloatBytes,
    ...sizes,
    dataBytes: footprintUnscanned ? null : effectiveDataBytes,
    thresholdBytes: limit,
    cacheDirs,
    footprintCapped,
    footprintUnscanned,
    pruneTarget: {
      harnessId: h.id,
      harness: h,
      cacheDirs,
      canPrune,
      ...sizes,
      thresholdBytes: limit,
      minReclaimableCacheBytes: minReclaimableBytes,
      footprintCapped,
      footprintUnscanned,
    },
    actions: canPrune ? ['prune-cache'] : ['open-path'],
  };
  return { record, item };
}

/**
 * Flag harnesses exceeding the cache/disk bloat threshold, harnesses with lingering stale lockfiles,
 * and known high-growth harness state directories/files exceeding configured bloat thresholds (#157).
 * Stale lockfiles are verified via `isTrustedStaleLockPath` to be owned by a built-in harness and non-symlink regular files.
 */
export function checkCacheAndLocks(harnesses, opts = {}) {
  opts ??= {};
  const { thresholdBytes } = opts;
  const items = [];
  const cacheBloat = [];
  const dataFootprints = [];
  const staleLocks = [];
  const hasCustomThreshold = Number.isFinite(thresholdBytes) && thresholdBytes > 0;
  const limit = hasCustomThreshold ? thresholdBytes : DEFAULT_CACHE_BLOAT_BYTES;
  const minReclaimableBytes =
    Number.isFinite(opts?.minReclaimableCacheBytes) && opts.minReclaimableCacheBytes > 0
      ? opts.minReclaimableCacheBytes
      : hasCustomThreshold
        ? Math.min(DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES, limit)
        : DEFAULT_MIN_RECLAIMABLE_CACHE_BYTES;
  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    const finding = buildFootprintFinding(h, { limit, minReclaimableBytes, opts });
    if (finding) {
      if (finding.item.kind === 'cache-bloat') cacheBloat.push(finding.record);
      else dataFootprints.push(finding.record);
      items.push(finding.item);
    }

    if (!h.custom && typeof h.staleLockPath === 'string' && h.staleLockPath.trim()) {
      const lockPath = h.staleLockPath.trim();
      if (isTrustedStaleLockPath(h, lockPath, opts)) {
        const lst = lstatSafe(lockPath);
        if (lst && !lst.isSymbolicLink() && lst.isFile()) {
          const record = {
            harnessId: h.id,
            harnessName: h.name || h.id,
            path: lockPath,
            sizeBytes: lst.size,
          };
          staleLocks.push(record);
          items.push({
            key: `stale-lock:${h.id}:${lockPath}`,
            kind: 'stale-lock',
            severity: 'warn',
            title: `${h.name || h.id} stale lockfile`,
            subtitle: formatBytes(lst.size),
            detail: `Lingering lockfile (${path.basename(lockPath)}) detected on disk. Safe to remove if ${h.name || h.id} is not running.`,
            harness: h,
            path: lockPath,
            sizeBytes: lst.size,
            removeLockTarget: {
              harnessId: h.id,
              path: lockPath,
              isRegularFile: true,
              isSymlink: false,
            },
            actions: ['remove-lock'],
          });
        }
      }
    }
  }

  const stateProbe = probeHarnessStateBloat(opts);
  items.push(...stateProbe.items);

  return { items, cacheBloat, dataFootprints, staleLocks, stateBloat: stateProbe.stateBloat };
}
