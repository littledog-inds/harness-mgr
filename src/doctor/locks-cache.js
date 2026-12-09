// Doctor submodule: locks-cache.js

import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { normalizeFsPath } from '../platform.js';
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
} from './constants.js';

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
      } catch {}
    }
  }

  return { totalBytes, fileCount, entriesVisited, truncated, readErrors, incomplete: truncated || readErrors > 0 };
}

function measureSqliteDbBundleSafe(baseRoot, dirSegments, dbFileName) {
  const dirInfo = resolveSafeDescendantPath(baseRoot, dirSegments);
  if (!dirInfo || !dirInfo.stat.isDirectory()) return null;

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
    path: dbPath,
    dirPath: dirInfo.path,
    totalBytes,
    dbBytes,
    walBytes,
    shmBytes,
    hasRegularDb,
    dbIsSymlink,
  };
}

function probeHarnessStateBloat(opts = {}) {
  const items = [];
  const stateBloat = [];
  const homeDir = typeof opts.homeDir === 'string' && opts.homeDir.trim() ? opts.homeDir.trim() : null;
  const cwd = typeof opts.cwd === 'string' && opts.cwd.trim() ? opts.cwd : null;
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

    // OpenCode SQLite DB (+ -wal / -shm combined)
    const opencodeCandidates = [];
    const seenOc = new Set();
    const pushOcCandidate = (base, segs, displayDir) => {
      const norm = normalizeFsPath(displayDir);
      if (!norm || seenOc.has(norm)) return;
      seenOc.add(norm);
      opencodeCandidates.push({ base, segs, displayDir, displayPath: path.join(displayDir, 'opencode.db') });
    };
    if (xdgDataHome) {
      pushOcCandidate(xdgDataHome, ['opencode'], path.join(xdgDataHome, 'opencode'));
    }
    pushOcCandidate(homeDir, ['.local', 'share', 'opencode'], path.join(homeDir, '.local', 'share', 'opencode'));

    for (const cand of opencodeCandidates) {
      const dbProbe = measureSqliteDbBundleSafe(cand.base, cand.segs, 'opencode.db');
      if (!dbProbe || dbProbe.totalBytes < warnLimit) continue;
      const severity = dbProbe.totalBytes >= errorLimit ? 'error' : 'warn';
      const sizeStr = formatBytes(dbProbe.totalBytes);
      const walNote = dbProbe.walBytes > 0 ? ` (includes ${formatBytes(dbProbe.walBytes)} WAL)` : '';
      const isOrphanSidecar = !dbProbe.hasRegularDb;
      const targetDisplayPath = isOrphanSidecar ? cand.displayDir : cand.displayPath;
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
      const detail = isOrphanSidecar
        ? `OpenCode SQLite sidecar files (opencode.db-wal / -shm) in ${cand.displayDir} use ${sizeStr}${walNote}, exceeding the ${formatLimitBytes(warnLimit)} threshold, while opencode.db is ${dbProbe.dbIsSymlink ? 'a symlink' : 'missing'}. Inspect the directory and remove orphaned sidecars only after confirming OpenCode is closed and no active database depends on them.`
        : `OpenCode SQLite database (${cand.displayPath}) uses ${sizeStr}${walNote}, exceeding the ${formatLimitBytes(warnLimit)} threshold. Close OpenCode, create a WAL-safe backup with \`sqlite3 <path-to-opencode.db> ".backup <backup-path>"\` (or run \`PRAGMA wal_checkpoint(TRUNCATE);\` before copying so uncheckpointed -wal transactions are included), and compact it with \`sqlite3 <path-to-opencode.db> "PRAGMA wal_checkpoint(TRUNCATE); VACUUM;"\` to reclaim space without deleting transcripts.`;
      items.push({
        key: 'state-bloat:opencode:db',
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
      break;
    }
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

/**
 * Flag harnesses exceeding the cache/disk bloat threshold, harnesses with lingering stale lockfiles,
 * and known high-growth harness state directories/files exceeding configured bloat thresholds (#157).
 * Stale lockfiles are verified via `isTrustedStaleLockPath` to be owned by a built-in harness and non-symlink regular files.
 */
export function checkCacheAndLocks(harnesses, opts = {}) {
  const { thresholdBytes = DEFAULT_CACHE_BLOAT_BYTES } = opts || {};
  const items = [];
  const cacheBloat = [];
  const staleLocks = [];
  const limit = Number.isFinite(thresholdBytes) && thresholdBytes > 0 ? thresholdBytes : DEFAULT_CACHE_BLOAT_BYTES;

  for (const h of harnesses || []) {
    if (!h || typeof h !== 'object') continue;
    const footprintCapped = Boolean(h.diskFootprintCapped);
    const footprintUnscanned = Boolean(
      h.diskFootprintUnscanned || (footprintCapped && h.dataBytes === null && h.cacheBytes === null)
    );
    const cacheBytes = Number(h.cacheBytes || 0);
    const dataBytes = Number(h.dataBytes || 0);
    const diskBytes = Number(h.diskBytes || 0);
    const reclaimableCacheBytes = Math.max(cacheBytes, diskBytes);
    const isReclaimableCacheBloat = reclaimableCacheBytes > limit;
    const isDataFootprintBloat = !isReclaimableCacheBloat && dataBytes > limit;
    const isCappedBelowLimit =
      !isReclaimableCacheBloat && !isDataFootprintBloat && (footprintCapped || footprintUnscanned);
    const bloatBytes = isReclaimableCacheBloat
      ? reclaimableCacheBytes
      : isDataFootprintBloat
        ? dataBytes
        : Math.max(reclaimableCacheBytes, dataBytes);

    if (isReclaimableCacheBloat || isDataFootprintBloat || isCappedBelowLimit) {
      const rawCacheDirs = Array.isArray(h.cacheDirs) ? [...h.cacheDirs] : [];
      const cacheDirs =
        (isReclaimableCacheBloat || footprintCapped || footprintUnscanned) && rawCacheDirs.length > 0
          ? rawCacheDirs
          : [];
      const canPrune = cacheDirs.length > 0;
      const sizeLabel = footprintUnscanned
        ? 'unscanned (cap reached)'
        : footprintCapped
          ? `≥ ${formatBytes(bloatBytes)}`
          : formatBytes(bloatBytes);
      const record = {
        harnessId: h.id,
        harnessName: h.name || h.id,
        sizeBytes: bloatBytes,
        cacheBytes: footprintUnscanned ? null : cacheBytes,
        dataBytes: footprintUnscanned ? null : dataBytes,
        thresholdBytes: limit,
        cacheDirs,
        canPrune,
        footprintCapped,
        footprintUnscanned,
      };
      cacheBloat.push(record);
      const title = isReclaimableCacheBloat
        ? footprintCapped
          ? `${h.name || h.id} cache bloat (${sizeLabel}, capped)`
          : `${h.name || h.id} cache bloat`
        : isDataFootprintBloat
          ? footprintCapped
            ? `${h.name || h.id} large data footprint (${sizeLabel}, capped)`
            : `${h.name || h.id} large data footprint`
          : footprintUnscanned
            ? `${h.name || h.id} footprint unscanned (cap reached)`
            : `${h.name || h.id} footprint scan capped (${sizeLabel})`;
      const detail = isReclaimableCacheBloat
        ? `Cache footprint (${sizeLabel}${footprintCapped ? ', entry cap reached' : ''}) exceeds ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned.` : ''}`
        : isDataFootprintBloat
          ? (() => {
              const isMultiDataDir = Array.isArray(h.dataDirs) && h.dataDirs.length > 1;
              const cacheDesc = footprintCapped ? `≥ ${formatBytes(cacheBytes)}` : formatBytes(cacheBytes);
              const capSuffix = footprintCapped ? ', entry cap reached' : '';
              const pruneSuffix = canPrune
                ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned; inspect before removing session/config files.`
                : ' Inspect before removing session/config files.';
              return `${isMultiDataDir ? 'Combined data directories' : 'Data directory'} (${sizeLabel}${capSuffix}) ${isMultiDataDir ? 'exceed' : 'exceeds'} ${formatBytes(limit)} threshold (reclaimable cache: ${cacheDesc}).${pruneSuffix}`;
            })()
          : footprintUnscanned
            ? `Disk footprint scan reached the entry cap before measuring ${h.name || h.id}; actual size may exceed the ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} detected and can be safely pruned.` : ' Inspect data directories directly.'}`
            : `Disk footprint scan reached the entry cap after measuring ${sizeLabel} (reclaimable cache: ≥ ${formatBytes(cacheBytes)}); actual size may exceed the ${formatBytes(limit)} threshold.${canPrune ? ` ${cacheDirs.length} cache director${cacheDirs.length === 1 ? 'y' : 'ies'} can be safely pruned.` : ' Inspect data directories directly.'}`;
      items.push({
        key: `cache-bloat:${h.id}`,
        kind: 'cache-bloat',
        severity: 'warn',
        title,
        subtitle: sizeLabel,
        detail,
        harness: h,
        path:
          canPrune
            ? (cacheDirs[0] || null)
            : (Array.isArray(h.dataDirs) && h.dataDirs[0]) || rawCacheDirs[0] || null,
        sizeBytes: bloatBytes,
        cacheDirs,
        footprintCapped,
        footprintUnscanned,
        pruneTarget: {
          harnessId: h.id,
          harness: h,
          cacheDirs,
          canPrune,
        },
        actions: canPrune ? ['prune-cache'] : ['open-path'],
      });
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

  return { items, cacheBloat, staleLocks, stateBloat: stateProbe.stateBloat };
}
