// Skill-sync sidecar manifest accounting/GC and dotfiles-link backup/restore helpers (#645).

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { removeVerifiedEntry } from './remove-verified-entry.js';
import { IS_WIN } from './platform.js';
import { isDotfilesLinkCreationReceipt, checkCreatedFile, validCreationPath } from './backup-created-file.js';

const SKILL_SYNC_MANIFEST_RE = /^skill-sync-manifest-.*\.json$/;
const MAX_SKILL_SYNC_MANIFEST_BYTES = 2 * 1024 * 1024;

const INCOMPLETE_WALK_REASONS = new Set([
  'walk-limit',
  'max-depth',
  'read-error',
  'readdir-error',
  'stat-error',
  'permission-denied',
]);

export function isWalkIncompleteReason(reason) {
  return INCOMPLETE_WALK_REASONS.has(String(reason || ''));
}

export function appendWalkSkipped(skipped, walkedSkipped, rootPath, incompleteRoots) {
  for (const sk of walkedSkipped || []) {
    skipped.push(sk);
    if (isWalkIncompleteReason(sk?.reason)) incompleteRoots.add(rootPath);
  }
}

export function buildDiscoveryScope(base, opts, walkOpts, incompleteRoots) {
  return {
    ...base,
    skipSkills: Boolean(opts.skipSkills),
    maxWalkDepth: walkOpts.maxDepth,
    maxWalkEntries: walkOpts.maxEntries,
    ...(incompleteRoots.size > 0 ? { incompleteRoots: [...incompleteRoots] } : {}),
  };
}

export function resolveDiscoveryEnv(opts, deps) {
  const homeDisabled = opts?.homeDir === null;
  const hasExplicitHome = !homeDisabled && typeof opts?.homeDir === 'string' && opts.homeDir.trim().length > 0;
  const homeDir = homeDisabled ? '' : hasExplicitHome ? path.resolve(opts.homeDir.trim()) : path.resolve(os.homedir());
  const configDir = opts?.configDir === null ? '' : deps.resolveBackupConfigDir(opts);
  const storeDir = deps.getBackupStoreDir(opts);
  const allowedRoots = deps.getAllowedBackupRoots(opts);

  const appData =
    opts?.appData === null
      ? ''
      : typeof opts?.appData === 'string' && opts.appData.trim()
        ? path.resolve(opts.appData.trim())
        : homeDisabled
          ? ''
          : hasExplicitHome
            ? path.join(homeDir, 'AppData', 'Roaming')
            : process.env.APPDATA || path.join(homeDir, 'AppData', 'Roaming');

  const localAppData =
    opts?.localAppData === null
      ? ''
      : typeof opts?.localAppData === 'string' && opts.localAppData.trim()
        ? path.resolve(opts.localAppData.trim())
        : homeDisabled
          ? ''
          : hasExplicitHome
            ? path.join(homeDir, 'AppData', 'Local')
            : process.env.LOCALAPPDATA || path.join(homeDir, 'AppData', 'Local');

  const xdgConfigHome =
    opts?.xdgConfigHome === null
      ? ''
      : typeof opts?.xdgConfigHome === 'string' && opts.xdgConfigHome.trim()
        ? path.resolve(opts.xdgConfigHome.trim())
        : !hasExplicitHome && !IS_WIN && process.env.XDG_CONFIG_HOME && process.env.XDG_CONFIG_HOME.trim()
          ? path.resolve(process.env.XDG_CONFIG_HOME.trim())
          : homeDir
            ? path.join(homeDir, '.config')
            : '';

  const opencodeDirs = [];
  const seenOpenCode = new Set();
  const ocCandidates = [
    ...(xdgConfigHome ? [path.join(xdgConfigHome, 'opencode')] : []),
    ...(homeDir ? [path.join(homeDir, '.config', 'opencode')] : []),
  ];
  for (const dir of ocCandidates) {
    const k = deps.exactFsKey(dir);
    if (!seenOpenCode.has(k)) {
      seenOpenCode.add(k);
      opencodeDirs.push(dir);
    }
  }

  const walkOpts = {
    maxDepth: Number.isFinite(Number(opts.maxWalkDepth)) ? Number(opts.maxWalkDepth) : deps.defaultMaxWalkDepth,
    maxEntries: Number.isFinite(Number(opts.maxWalkEntries)) ? Number(opts.maxWalkEntries) : deps.defaultMaxWalkEntries,
  };

  const buildScope = (incompleteRoots) =>
    buildDiscoveryScope(
      {
        homeDir: homeDisabled ? null : homeDir,
        configDir: opts?.configDir === null ? null : configDir,
        ...(IS_WIN ? { appData: opts?.appData === null ? null : appData, localAppData: opts?.localAppData === null ? null : localAppData } : {}),
        xdgConfigHome: opts?.xdgConfigHome === null ? null : xdgConfigHome,
        codexHome: opts?.codexHome === null ? null : deps.localCodexHome(opts) || '',
      },
      opts,
      walkOpts,
      incompleteRoots
    );

  return {
    hasExplicitHome,
    homeDir,
    configDir,
    storeDir,
    allowedRoots,
    appData,
    localAppData,
    xdgConfigHome,
    opencodeDirs,
    walkOpts,
    buildScope,
  };
}

export function buildDiscoveryTargetGroups(env, opts, deps) {
  const { homeDir, appData, localAppData, xdgConfigHome, opencodeDirs } = env;
  const harnessConfigFiles = [
    ...(homeDir
      ? [
          path.join(homeDir, '.claude.json'),
          path.join(homeDir, '.claude', 'settings.json'),
          path.join(homeDir, '.claude', 'settings.local.json'),
          path.join(homeDir, '.claude', 'keybindings.json'),
          path.join(homeDir, '.codex', 'config.toml'),
        ]
      : []),
    ...deps.codexProfileFiles(opts, 'config.toml'),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'opencode.json'),
      path.join(d, 'opencode.jsonc'),
      path.join(d, 'tui.json'),
      path.join(d, 'cli.json'),
    ]),
    ...(homeDir
      ? [
          path.join(homeDir, '.gemini', 'settings.json'),
          path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'config.json'),
          path.join(homeDir, '.hermes', 'config.yaml'),
          path.join(homeDir, '.hermes', 'config.yml'),
          path.join(homeDir, '.pi', 'agent', 'settings.json'),
          path.join(homeDir, '.cursor', 'mcp.json'),
          path.join(homeDir, '.cursor', 'cli-config.json'),
          path.join(homeDir, '.grok', 'config.json'),
          ...deps.extraHarnessConfigFiles(homeDir, localAppData, IS_WIN),
        ]
      : IS_WIN && localAppData
        ? [path.join(localAppData, 'hermes', 'config.yaml'), path.join(localAppData, 'hermes', 'config.yml')]
        : []),
  ];
  if (IS_WIN) {
    if (appData) harnessConfigFiles.push(path.join(appData, 'Claude', 'claude_desktop_config.json'));
  } else if (process.platform === 'darwin') {
    if (homeDir) harnessConfigFiles.push(path.join(homeDir, 'Library', 'Application Support', 'Claude', 'claude_desktop_config.json'));
    if (xdgConfigHome) harnessConfigFiles.push(path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json'));
    if (homeDir) harnessConfigFiles.push(path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'));
  } else {
    if (xdgConfigHome) harnessConfigFiles.push(path.join(xdgConfigHome, 'Claude', 'claude_desktop_config.json'));
    if (homeDir) harnessConfigFiles.push(path.join(homeDir, '.config', 'Claude', 'claude_desktop_config.json'));
  }

  const ruleFiles = [
    ...(homeDir ? [path.join(homeDir, '.claude', 'CLAUDE.md'), path.join(homeDir, '.codex', 'AGENTS.md')] : []),
    ...deps.codexProfileFiles(opts, 'AGENTS.md'),
    ...(homeDir ? [path.join(homeDir, '.codex', 'AGENTS.override.md')] : []),
    ...deps.codexProfileFiles(opts, 'AGENTS.override.md'),
    ...(homeDir ? [path.join(homeDir, '.agents', 'AGENTS.md'), path.join(homeDir, '.gemini', 'GEMINI.md')] : []),
    ...opencodeDirs.map((d) => path.join(d, 'AGENTS.md')),
    ...(homeDir
      ? [
          path.join(homeDir, '.hermes', 'SOUL.md'),
          path.join(homeDir, '.hermes', 'MEMORY.md'),
          path.join(homeDir, '.hermes', 'USER.md'),
          path.join(homeDir, '.hermes', 'memories', 'SOUL.md'),
          path.join(homeDir, '.hermes', 'memories', 'MEMORY.md'),
          path.join(homeDir, '.hermes', 'memories', 'USER.md'),
        ]
      : []),
    ...deps.extraHarnessRuleFiles(localAppData, IS_WIN),
  ];

  const hookFiles = homeDir
    ? [path.join(homeDir, '.cursor', 'hooks.json'), path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks.json')]
    : [];

  const hookDirs = [
    ...(homeDir ? [path.join(homeDir, '.claude', 'hooks'), path.join(homeDir, '.claude', 'commands'), path.join(homeDir, '.claude', 'agents')] : []),
    ...opencodeDirs.flatMap((d) => [
      path.join(d, 'commands'),
      path.join(d, 'command'),
      path.join(d, 'agents'),
      path.join(d, 'agent'),
      path.join(d, 'plugins'),
      path.join(d, 'plugin'),
    ]),
    ...(homeDir
      ? [
          path.join(homeDir, '.gemini', 'commands'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'hooks'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'plugins'),
          path.join(homeDir, '.gemini', 'antigravity-cli', 'rules'),
        ]
      : []),
  ];

  const skillRoots = [
    ...(homeDir
      ? [
          path.join(homeDir, '.agents', 'skills'),
          path.join(homeDir, '.claude', 'skills'),
          path.join(homeDir, '.gemini', 'antigravity', 'skills'),
          path.join(homeDir, '.hermes', 'skills'),
          path.join(homeDir, '.codex', 'skills'),
          path.join(homeDir, '.cursor', 'skills'),
        ]
      : []),
    ...opencodeDirs.map((d) => path.join(d, 'skills')),
    ...(IS_WIN && localAppData ? [path.join(localAppData, 'hermes', 'skills')] : []),
  ];

  return { harnessConfigFiles, ruleFiles, hookFiles, hookDirs, skillRoots };
}

export function buildManagedLinkKindsMap(trigger, opts, exactFsKey) {
  const map = new Map();
  if (trigger === 'auto:dotfiles-link' && Array.isArray(opts?.managedLinkTargets)) {
    for (const m of opts.managedLinkTargets) {
      if (m && typeof m.path === 'string' && m.path) {
        map.set(exactFsKey(path.resolve(m.path)), {
          path: path.resolve(m.path),
          kind: m.kind === 'dir' ? 'dir' : 'file',
          ...(typeof m.repoKey === 'string' && m.repoKey ? { repoKey: m.repoKey } : {}),
          ...(typeof m.sourcePath === 'string' && m.sourcePath ? { sourcePath: m.sourcePath } : {}),
          ...(typeof m.method === 'string' && m.method ? { method: m.method } : {}),
          ...(typeof m.category === 'string' && m.category ? { category: m.category } : {}),
          ...(typeof m.sourceHash === 'string' && m.sourceHash ? { sourceHash: m.sourceHash } : {}),
          ...(typeof m.targetHash === 'string' && m.targetHash ? { targetHash: m.targetHash } : {}),
          ...(typeof m.sourceDir === 'string' && m.sourceDir ? { sourceDir: m.sourceDir } : {}),
        });
      }
    }
  }
  return map;
}

export function buildManagedLinkEntryMeta(absPath, managedLinkKinds, exactFsKey, windowsBackupLinkType, unmanagedTargets = null) {
  const key = exactFsKey(absPath);
  const meta = managedLinkKinds.get(key) || null;
  if (!meta || meta.method === 'copy') {
    if (Array.isArray(unmanagedTargets) && unmanagedTargets.length > 0) {
      for (const u of unmanagedTargets) {
        if (!u || typeof u.path !== 'string' || !u.path) continue;
        if (key === exactFsKey(u.path)) return { priorUnmanaged: true };
      }
    }
    return {};
  }
  const managedKind = meta.kind;
  const recoveryType = IS_WIN
    ? windowsBackupLinkType(absPath) || (managedKind === 'dir' ? 'junction' : 'file')
    : managedKind === 'dir'
      ? 'dir'
      : 'file';
  return {
    managedLink: true,
    recoveryType,
    ...(meta.repoKey && meta.sourcePath
      ? {
          managedOwner: {
            repoKey: meta.repoKey,
            sourcePath: meta.sourcePath,
            kind: managedKind,
            method: meta.method || (recoveryType === 'junction' ? 'junction' : 'symlink'),
            ...(meta.category ? { category: meta.category } : {}),
            ...(meta.sourceHash ? { sourceHash: meta.sourceHash } : {}),
            ...(meta.targetHash ? { targetHash: meta.targetHash } : {}),
            ...(meta.sourceDir ? { sourceDir: meta.sourceDir } : {}),
          },
        }
      : {}),
  };
}

export function buildManagedCopyEntryMeta(absPath, managedLinkKinds, exactFsKey, unmanagedTargets = null) {
  const key = exactFsKey(absPath);
  const meta = managedLinkKinds.get(key) || null;
  if (meta && meta.method === 'copy' && meta.repoKey && meta.sourcePath) {
    return {
      managedOwner: {
        repoKey: meta.repoKey,
        sourcePath: meta.sourcePath,
        kind: meta.kind,
        method: 'copy',
        ...(meta.category ? { category: meta.category } : {}),
        ...(meta.sourceHash ? { sourceHash: meta.sourceHash } : {}),
        ...(meta.targetHash ? { targetHash: meta.targetHash } : {}),
        ...(meta.sourceDir ? { sourceDir: meta.sourceDir } : {}),
      },
    };
  }
  for (const [mKey, m] of managedLinkKinds.entries()) {
    if (!m || m.method !== 'copy' || m.kind !== 'dir' || !m.repoKey || !m.sourcePath) continue;
    const sep = mKey.endsWith(path.sep) ? '' : path.sep;
    if (key.startsWith(`${mKey}${sep}`)) {
      return {
        managedOwner: {
          repoKey: m.repoKey,
          sourcePath: m.sourcePath,
          targetPath: m.path,
          kind: 'dir',
          method: 'copy',
          ...(m.category ? { category: m.category } : {}),
          ...(m.sourceHash ? { sourceHash: m.sourceHash } : {}),
          ...(m.targetHash ? { targetHash: m.targetHash } : {}),
          ...(m.sourceDir ? { sourceDir: m.sourceDir } : {}),
        },
      };
    }
  }
  if (Array.isArray(unmanagedTargets) && unmanagedTargets.length > 0) {
    for (const u of unmanagedTargets) {
      if (!u || typeof u.path !== 'string' || !u.path) continue;
      const uKey = exactFsKey(u.path);
      if (key === uKey) return { priorUnmanaged: true };
      const sep = uKey.endsWith(path.sep) ? '' : path.sep;
      if (u.kind === 'dir' && key.startsWith(`${uKey}${sep}`)) {
        return { priorUnmanaged: true, priorUnmanagedTarget: u.path };
      }
    }
  }
  return {};
}

export function buildManagedCopyReplacementMap(opts, exactFsKey) {
  const map = new Map();
  if (!Array.isArray(opts?.allowedManagedCopyReplacements)) return map;
  for (const item of opts.allowedManagedCopyReplacements) {
    if (!item || typeof item.path !== 'string' || !item.path) continue;
    if (typeof item.expectedSha256 !== 'string' || !/^[a-f0-9]{64}$/i.test(item.expectedSha256)) continue;
    map.set(exactFsKey(path.resolve(item.path)), item.expectedSha256.toLowerCase());
  }
  return map;
}

export function buildSnapshotScopeProps(opts, discoveryScope, captureRoots, captureIncompleteRoots, budgetExhausted) {
  const mergedIncomplete = [...captureIncompleteRoots];
  if (Array.isArray(opts.targets)) {
    return {
      targeted: true,
      captureRoots: Array.isArray(captureRoots) ? captureRoots : [],
      ...(mergedIncomplete.length > 0 ? { incompleteRoots: mergedIncomplete } : {}),
      ...(budgetExhausted ? { captureTruncated: true } : {}),
    };
  }
  const finalDiscoveryScope = discoveryScope
    ? {
        ...discoveryScope,
        ...(mergedIncomplete.length > 0 ? { incompleteRoots: mergedIncomplete } : {}),
        ...(budgetExhausted ? { captureTruncated: true } : {}),
      }
    : null;
  return {
    discovered: true,
    ...(finalDiscoveryScope ? { discoveryScope: finalDiscoveryScope } : {}),
  };
}

export function resolveRecoveryEntry(entry, trigger) {
  if (entry?.kind !== 'symlink' || !['file', 'dir', 'junction'].includes(entry.recoveryType)) return null;
  if (trigger === 'pre-restore' || (trigger === 'auto:dotfiles-link' && entry.managedLink === true)) return entry;
  return null;
}

export function planAbsentRestoreEntry(entry, absTarget, snapshot, ctx) {
  const { allowedRoots, storeDir, classifyPathExclusion, readFileSingleFd, maxFileBytes, resolveClosestPhysicalPath, exactFsKey } = ctx;
  const excl = classifyPathExclusion(absTarget, { allowedRoots, storeDir });
  if (excl !== null) {
    return { ok: false, code: 'EACCES', error: `Refused to restore excluded target "${absTarget}" (${excl})`, path: absTarget };
  }
  if (!validCreationPath(snapshot.trigger, absTarget, entry, ctx.scopeOpts) || snapshot.exactPaths !== true) {
    return { ok: false, code: 'ECORRUPT', error: 'Unrecognized creation receipt' };
  }
  const live = checkCreatedFile(entry, readFileSingleFd, maxFileBytes, resolveClosestPhysicalPath);
  if (!live.ok) return live;
  if (live.missing) return { ok: true, skipped: { path: absTarget, reason: 'already-absent' } };
  if (isDotfilesLinkCreationReceipt(entry) && live.linkIdentity) {
    return {
      ok: true,
      planItem: {
        ...entry,
        liveExists: false,
        link: {
          key: exactFsKey(absTarget),
          path: absTarget,
          ...live.linkIdentity,
          entry: {
            path: absTarget,
            kind: 'symlink',
            sha256: null,
            sizeBytes: 0,
            mode: 0,
            mtimeMs: 0,
            symlinkTarget: entry.symlinkTarget,
            recoveryType: entry.recoveryType || (entry.targetKind === 'dir' ? (IS_WIN ? 'junction' : 'dir') : 'file'),
          },
        },
      },
    };
  }
  return { ok: true, planItem: { ...entry, liveExists: true } };
}

/**
 * @feature backup-store
 * @boundary Finalizes pending dotfiles-link creation receipts under the backup store lock and atomically rewrites the snapshot manifest with 0600 permissions.
 */
export function publishDotfilesCreationsUnlocked(dirs, id, createdEntries, helpers) {
  const byPath = new Map(
    (createdEntries || [])
      .filter((c) => c && typeof c.path === 'string' && c.path)
      .map((c) => [helpers.exactFsKey(path.resolve(c.path)), c])
  );
  const got = helpers.readSnapshotManifestFile(dirs.snapshotsDir, id);
  if (!got.ok) return got;
  const { snapshot } = got;
  if (snapshot.trigger !== 'auto:dotfiles-link' || snapshot.exactPaths !== true) {
    return { ok: false, code: 'EINVAL', error: 'Snapshot is not a dotfiles-link snapshot.' };
  }
  const nextEntries = [];
  let changed = false;
  for (const entry of snapshot.entries || []) {
    if (entry?.kind === 'absent' && entry.receiptKind === 'dotfiles-link' && entry.pending === true) {
      const rec = byPath.get(helpers.exactFsKey(entry.path));
      changed = true;
      if (!rec) continue;
      if (rec.method === 'symlink' || rec.method === 'junction') {
        if (!rec.linkIdentity || typeof rec.symlinkTarget !== 'string') continue;
        nextEntries.push({
          ...entry,
          method: rec.method,
          symlinkTarget: rec.symlinkTarget,
          linkIdentity: rec.linkIdentity,
          recoveryType: rec.recoveryType || (entry.targetKind === 'dir' ? (IS_WIN ? 'junction' : 'dir') : 'file'),
          pending: false,
        });
      } else if (rec.method === 'copy' && rec.fileId && rec.createdSha256) {
        nextEntries.push({
          ...entry,
          method: 'copy',
          fileId: rec.fileId,
          createdSha256: rec.createdSha256,
          pending: false,
        });
      }
      continue;
    }
    nextEntries.push(entry);
  }
  if (!changed) return { ok: true };
  snapshot.entries = nextEntries;
  const payload = JSON.stringify(snapshot, null, 2) + '\n';
  if (Number.isFinite(Number(helpers.maxManifestBytes)) && Buffer.byteLength(payload, 'utf8') > Number(helpers.maxManifestBytes)) {
    return {
      ok: false,
      code: 'EMANIFESTSIZE',
      error: `Finalized snapshot manifest exceeds maximum size limit (${helpers.maxManifestBytes} bytes).`,
    };
  }
  try {
    helpers.writeFileAtomicSecure(got.filePath, payload, 0o600);
    return { ok: true };
  } catch (err) {
    return { ok: false, code: err?.code || 'EIO', error: err?.message || String(err) };
  }
}

function readFdBoundedSync(fd, maxBytes) {
  const chunks = [];
  let totalRead = 0;
  const cap = maxBytes + 1;
  while (totalRead < cap) {
    const chunk = Buffer.allocUnsafe(Math.min(65536, cap - totalRead));
    const n = fs.readSync(fd, chunk, 0, chunk.length, null);
    if (n <= 0) break;
    chunks.push(n === chunk.length ? chunk : chunk.subarray(0, n));
    totalRead += n;
  }
  if (totalRead > maxBytes) return { ok: false, size: totalRead };
  return { ok: true, size: totalRead, text: Buffer.concat(chunks, totalRead).toString('utf8') };
}

async function readHandleBoundedAsync(handle, maxBytes) {
  const chunks = [];
  let totalRead = 0;
  const cap = maxBytes + 1;
  while (totalRead < cap) {
    const chunk = Buffer.allocUnsafe(Math.min(65536, cap - totalRead));
    const { bytesRead } = await handle.read(chunk, 0, chunk.length, null);
    if (bytesRead <= 0) break;
    chunks.push(bytesRead === chunk.length ? chunk : chunk.subarray(0, bytesRead));
    totalRead += bytesRead;
  }
  if (totalRead > maxBytes) return { ok: false, size: totalRead };
  return { ok: true, size: totalRead, text: Buffer.concat(chunks, totalRead).toString('utf8') };
}

function readSkillSyncManifestBackupIdSync(fullPath) {
  let fd = null;
  try {
    // Windows lacks O_NOFOLLOW: reject symlinks/reparse points via lstat before opening so external targets are never opened or counted.
    if (!fs.constants.O_NOFOLLOW) {
      const pre = fs.lstatSync(fullPath);
      if (pre.isSymbolicLink() || !pre.isFile()) return null;
    }
    fd = fs.openSync(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = fs.fstatSync(fd);
    if (!st.isFile()) return null;
    const leaf = fs.lstatSync(fullPath);
    if (leaf.isSymbolicLink() || !leaf.isFile() || leaf.dev !== st.dev || leaf.ino !== st.ino) return null;
    if (st.size > MAX_SKILL_SYNC_MANIFEST_BYTES) {
      return { size: st.size, backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    const read = readFdBoundedSync(fd, MAX_SKILL_SYNC_MANIFEST_BYTES);
    if (!read.ok) {
      return { size: Math.max(st.size, read.size), backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    try {
      const parsed = JSON.parse(read.text);
      if (!parsed || typeof parsed !== 'object') {
        return { size: st.size, backupId: null, error: 'sidecar-malformed' };
      }
      return {
        size: st.size,
        dev: String(st.dev),
        ino: String(st.ino),
        backupId: typeof parsed.backupId === 'string' && parsed.backupId ? parsed.backupId : null,
        error: null,
      };
    } catch {
      return { size: st.size, backupId: null, error: 'sidecar-malformed' };
    }
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ELOOP' || err?.code === 'ENXIO') return null;
    return { size: 0, backupId: null, error: err?.code || err?.message || 'sidecar-read-error' };
  } finally {
    if (fd !== null) {
      try {
        fs.closeSync(fd);
      } catch {
        // best-effort close of read-only sidecar manifest descriptor
      }
    }
  }
}

async function readSkillSyncManifestBackupIdAsync(fullPath) {
  let handle = null;
  try {
    if (!fs.constants.O_NOFOLLOW) {
      const pre = await fs.promises.lstat(fullPath);
      if (pre.isSymbolicLink() || !pre.isFile()) return null;
    }
    handle = await fs.promises.open(fullPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0) | (fs.constants.O_NONBLOCK || 0));
    const st = await handle.stat();
    if (!st.isFile()) return null;
    const leaf = await fs.promises.lstat(fullPath);
    if (leaf.isSymbolicLink() || !leaf.isFile() || leaf.dev !== st.dev || leaf.ino !== st.ino) return null;
    if (st.size > MAX_SKILL_SYNC_MANIFEST_BYTES) {
      return { size: st.size, backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    const read = await readHandleBoundedAsync(handle, MAX_SKILL_SYNC_MANIFEST_BYTES);
    if (!read.ok) {
      return { size: Math.max(st.size, read.size), backupId: null, error: 'sidecar-exceeds-size-cap' };
    }
    try {
      const parsed = JSON.parse(read.text);
      if (!parsed || typeof parsed !== 'object') {
        return { size: st.size, backupId: null, error: 'sidecar-malformed' };
      }
      return {
        size: st.size,
        dev: String(st.dev),
        ino: String(st.ino),
        backupId: typeof parsed.backupId === 'string' && parsed.backupId ? parsed.backupId : null,
        error: null,
      };
    } catch {
      return { size: st.size, backupId: null, error: 'sidecar-malformed' };
    }
  } catch (err) {
    if (err?.code === 'ENOENT' || err?.code === 'ELOOP' || err?.code === 'ENXIO') return null;
    return { size: 0, backupId: null, error: err?.code || err?.message || 'sidecar-read-error' };
  } finally {
    if (handle) {
      try {
        await handle.close();
      } catch {
        // best-effort close of read-only sidecar manifest handle
      }
    }
  }
}

export function scanSkillSyncManifestSizes(storeDir) {
  const bySnapshotId = new Map();
  const errors = [];
  let unownedBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(storeDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = readSkillSyncManifestBackupIdSync(full);
      if (!info) continue;
      if (info.error) errors.push({ path: full, error: info.error });
      if (info.backupId) bySnapshotId.set(info.backupId, (bySnapshotId.get(info.backupId) || 0) + info.size);
      else unownedBytes += info.size;
    }
  } catch {
    // store dir missing or unreadable; handled by caller
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { bySnapshotId, unownedBytes, errors };
}

export async function scanSkillSyncManifestSizesAsync(storeDir, { signal = null } = {}) {
  const bySnapshotId = new Map();
  const errors = [];
  let unownedBytes = 0;
  let d = null;
  try {
    d = await fs.promises.opendir(storeDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = await readSkillSyncManifestBackupIdAsync(full);
      if (!info) continue;
      if (info.error) errors.push({ path: full, error: info.error });
      if (info.backupId) bySnapshotId.set(info.backupId, (bySnapshotId.get(info.backupId) || 0) + info.size);
      else unownedBytes += info.size;
    }
  } catch {
    // store dir missing or unreadable; handled by caller
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { bySnapshotId, unownedBytes, errors };
}

/**
 * @feature backup-store
 * @boundary Scans backup store skill-sync sidecars with O_NOFOLLOW|O_NONBLOCK and unlinks only regular non-symlink sidecars whose backupId is no longer retained.
 */
export function gcOrphanedSkillSyncManifests(storeDir, survivingRecords, noteGcError) {
  const errors = [];
  const survivingIds = new Set(
    (survivingRecords || []).map((rec) => (rec?.snapshot || rec)?.id).filter((id) => typeof id === 'string' && id)
  );
  let removedSidecars = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  try {
    d = fs.opendirSync(storeDir);
    let ent;
    while ((ent = d.readSync()) !== null) {
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = readSkillSyncManifestBackupIdSync(full);
      if (!info) continue;
      if (info.error) {
        noteGcError(errors, full, new Error(info.error));
        remainingBytes += info.size;
        continue;
      }
      if (info.backupId && !survivingIds.has(info.backupId)) {
        const rmRes = removeVerifiedEntry(full, (heldPath) => {
          const moved = readSkillSyncManifestBackupIdSync(heldPath);
          return Boolean(
            moved &&
            !moved.error &&
            moved.dev === info.dev &&
            moved.ino === info.ino &&
            moved.backupId &&
            !survivingIds.has(moved.backupId)
          );
        });
        if (rmRes.ok) {
          removedSidecars += 1;
          freedBytes += info.size;
        } else if (rmRes.code === 'ECONFLICT') {
          const cur = readSkillSyncManifestBackupIdSync(full);
          remainingBytes += cur ? cur.size : info.size;
        } else if (rmRes.code !== 'ENOENT') {
          noteGcError(errors, full, new Error(rmRes.error));
          remainingBytes += info.size;
        }
      } else {
        remainingBytes += info.size;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') noteGcError(errors, storeDir, err);
  } finally {
    if (d) {
      try {
        d.closeSync();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { removedSidecars, freedBytes, remainingBytes, errors };
}

/**
 * @feature backup-store
 * @boundary Asynchronously scans backup store skill-sync sidecars with O_NOFOLLOW|O_NONBLOCK and unlinks only regular non-symlink sidecars whose backupId is no longer retained.
 */
export async function gcOrphanedSkillSyncManifestsAsync(storeDir, survivingRecords, noteGcError, { signal = null } = {}) {
  const errors = [];
  const survivingIds = new Set(
    (survivingRecords || []).map((rec) => (rec?.snapshot || rec)?.id).filter((id) => typeof id === 'string' && id)
  );
  let removedSidecars = 0;
  let freedBytes = 0;
  let remainingBytes = 0;
  let d = null;
  try {
    d = await fs.promises.opendir(storeDir);
    let ent;
    while ((ent = await d.read()) !== null) {
      if (signal?.aborted) break;
      if (!SKILL_SYNC_MANIFEST_RE.test(ent.name)) continue;
      const full = path.join(storeDir, ent.name);
      const info = await readSkillSyncManifestBackupIdAsync(full);
      if (!info) continue;
      if (info.error) {
        noteGcError(errors, full, new Error(info.error));
        remainingBytes += info.size;
        continue;
      }
      if (info.backupId && !survivingIds.has(info.backupId)) {
        const rmRes = removeVerifiedEntry(full, (heldPath) => {
          const moved = readSkillSyncManifestBackupIdSync(heldPath);
          return Boolean(
            moved &&
            !moved.error &&
            moved.dev === info.dev &&
            moved.ino === info.ino &&
            moved.backupId &&
            !survivingIds.has(moved.backupId)
          );
        });
        if (rmRes.ok) {
          removedSidecars += 1;
          freedBytes += info.size;
        } else if (rmRes.code === 'ECONFLICT') {
          const cur = await readSkillSyncManifestBackupIdAsync(full);
          remainingBytes += cur ? cur.size : info.size;
        } else if (rmRes.code !== 'ENOENT') {
          noteGcError(errors, full, new Error(rmRes.error));
          remainingBytes += info.size;
        }
      } else {
        remainingBytes += info.size;
      }
    }
  } catch (err) {
    if (err?.code !== 'ENOENT') noteGcError(errors, storeDir, err);
  } finally {
    if (d) {
      try {
        await d.close();
      } catch {
        // best-effort close of store directory iterator
      }
    }
  }
  return { removedSidecars, freedBytes, remainingBytes, errors };
}
