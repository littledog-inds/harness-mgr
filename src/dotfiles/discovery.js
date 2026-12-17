import path from 'node:path';
import {
  isPathInsideDir,
  lstatSafe,
  realpathSafe,
} from '../fs-safe.js';
import { isRemoteOrWslUncPath } from '../ecosystem/shared.js';
import {
  AUTH_DIR_SEGMENTS,
  EXCLUDED_DIR_SEGMENTS,
  PORTABLE_DIR_SPECS,
  PORTABLE_FILE_SPECS,
  SKILL_NAMESPACE_NAMES,
  STATE_OR_HISTORY_DIR_SEGMENTS,
  classifyWalkedDirExclusion,
} from '../backup-policy.js';
import {
  MAX_DIR_DEPTH,
  MAX_DIR_ENTRIES,
} from './constants.js';
import {
  classifyDotfilePathExclusion,
  exactPathKey,
  isPortablePathComponent,
  isSafeRelativePath,
  isWithinHostRoots,
  toPosixRel,
} from './paths.js';
import {
  getApprovedReferentRoots,
  loadDotfilesState,
  resolveApprovedReferent,
  resolveDotfilesEnv,
} from './state.js';
import { detectPlaintextSecrets } from './redact.js';
import {
  inspectAndHashDirectory,
  readHostDotfile,
  readSafeTextFile,
  walkSafeDirectory,
} from './fs-inspect.js';

/** @typedef {import('./constants.js').DotfileCategory} DotfileCategory */
/** @typedef {import('./constants.js').DotfileEntryKind} DotfileEntryKind */
/** @typedef {import('./constants.js').DotfileEnv} DotfileEnv */

/**
 * Resolve a source-repo relative path (supporting both canonical portable layout and
 * allowlisted dot-prefixed mirror layout) to its canonical repo key and host target path.
 *
 * @param {string} rawRel
 * @param {DotfileEnv} env
 * @returns {{
 *   repoKey: string,
 *   category: DotfileCategory,
 *   kind: DotfileEntryKind,
 *   hostPath: string,
 *   redactTemplate: boolean,
 *   wslRel: string | null,
 * } | null}
 */
export function resolveAllowlistedSourceRelPath(rawRel, env) {
  // Reject nonportable components on the RAW path, before any separator conversion.
  if (typeof rawRel !== 'string' || !rawRel || rawRel.includes('\0')) return null;
  if (!env.isWin && rawRel.includes('\\')) return null;
  if (rawRel.split(/[\\/]+/).some((seg) => seg === '..')) return null;
  const rel = toPosixRel(rawRel);
  if (!isSafeRelativePath(rel)) return null;

  // 1. Exact file allowlist match (portable or mirror)
  for (const spec of PORTABLE_FILE_SPECS) {
    if (rel === spec.repoRel || (spec.mirrorRel && rel === spec.mirrorRel)) {
      return {
        repoKey: spec.repoRel,
        category: spec.category,
        kind: 'file',
        hostPath: spec.resolveHostPath(env),
        redactTemplate: spec.redactTemplate,
        wslRel: spec.wslRel,
      };
    }
  }

  // 2. Directory-based allowlist match
  for (const spec of PORTABLE_DIR_SPECS) {
    const prefixes = [spec.repoRel];
    if (spec.mirrorRel) prefixes.push(spec.mirrorRel);
    for (const prefix of prefixes) {
      if (rel.startsWith(`${prefix}/`)) {
        const sub = rel.slice(prefix.length + 1);
        if (!isSafeRelativePath(sub)) return null;
        const baseDir = spec.resolveHostDir(env);
        const assembled = path.join(baseDir, ...sub.split('/'));
        if (!isPathInsideDir(assembled, baseDir, env.platform)) return null;
        if (spec.entryKind === 'dir') {
          // Only immediate child skill directory names map to dir entries
          if (sub.includes('/')) return null;
          return {
            repoKey: `${spec.repoRel}/${sub}`,
            category: spec.category,
            kind: 'dir',
            hostPath: assembled,
            redactTemplate: spec.redactTemplate,
            wslRel: spec.wslRel ? `${spec.wslRel}/${sub}` : null,
          };
        }
        return {
          repoKey: `${spec.repoRel}/${sub}`,
          category: spec.category,
          kind: 'file',
          hostPath: assembled,
          redactTemplate: spec.redactTemplate,
          wslRel: spec.wslRel ? `${spec.wslRel}/${sub}` : null,
        };
      }
    }
  }

  // 3. Flat skills/<skillName> shorthand -> ~/.agents/skills/<skillName>
  if (rel.startsWith('skills/')) {
    const sub = rel.slice('skills/'.length);
    if (isSafeRelativePath(sub) && !sub.includes('/') && !SKILL_NAMESPACE_NAMES.has(sub.toLowerCase())) {
      return {
        repoKey: `skills/agents/${sub}`,
        category: 'skills',
        kind: 'dir',
        hostPath: path.join(env.homeDir, '.agents', 'skills', sub),
        redactTemplate: false,
        wslRel: `.agents/skills/${sub}`,
      };
    }
  }

  return null;
}

/**
 * Scan well-known harness root dirs for excluded secret/state files so audit output reports them cleanly.
 *
 * @param {DotfileEnv} env
 * @param {(p: string, reason: string) => void} recordExcluded
 */
function scanHostAuditExclusions(env, recordExcluded) {
  const auditDirs = [
    path.join(env.homeDir, '.claude'),
    path.join(env.homeDir, '.codex'),
    ...(env.codexHome ? [env.codexHome] : []),
    path.join(env.homeDir, '.gemini'),
    path.join(env.homeDir, '.cursor'),
    path.join(env.homeDir, '.hermes'),
    path.join(env.homeDir, '.agents'),
    path.join(env.xdgConfigHome, 'opencode'),
    env.configDir,
  ];
  for (const dir of auditDirs) {
    const lst = lstatSafe(dir, env.fsOps);
    if (!lst || !lst.isDirectory() || lst.isSymbolicLink()) continue;
    let names;
    try {
      names = env.fsOps.readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const full = path.join(dir, name);
      const reason = classifyDotfilePathExclusion(full);
      if (reason && reason !== 'excluded-dir') {
        recordExcluded(full, reason);
      }
    }
  }
}

/**
 * Collect entries and exclusions for one allowlisted host directory spec (`PORTABLE_DIR_SPECS`).
 *
 * @param {typeof PORTABLE_DIR_SPECS[number]} spec
 * @param {{
 *   env: DotfileEnv,
 *   approvedRoots: string[],
 *   trackedLinkTargets: Set<string>,
 *   entries: any[],
 *   seenKeys: Set<string>,
 *   recordExcluded: (p: string, reason: string) => void,
 * }} ctx
 */
function discoverHostDirSpecEntries(spec, ctx) {
  const { env, approvedRoots, trackedLinkTargets, entries, seenKeys, recordExcluded } = ctx;
  const hostDir = spec.resolveHostDir(env);
  if (!isWithinHostRoots(hostDir, env)) return;
  const dirStat = lstatSafe(hostDir, env.fsOps);
  if (!dirStat || !dirStat.isDirectory() || dirStat.isSymbolicLink()) return;

  if (spec.entryKind === 'dir') {
    let children;
    try {
      children = env.fsOps.readdirSync(hostDir);
    } catch {
      return;
    }
    children.sort((a, b) => a.localeCompare(b));
    for (const child of children) {
      if (!isSafeRelativePath(child)) continue;
      const childPath = path.join(hostDir, child);
      const childDirExcl = classifyWalkedDirExclusion(child, { parentDir: hostDir });
      if (childDirExcl) {
        recordExcluded(childPath, childDirExcl);
        continue;
      }
      const pathExcl = classifyDotfilePathExclusion(childPath);
      if (pathExcl) {
        recordExcluded(childPath, pathExcl);
        continue;
      }
      const childLst = lstatSafe(childPath, env.fsOps);
      if (!childLst) continue;
      let isDir = childLst.isDirectory();
      if (childLst.isSymbolicLink()) {
        try {
          isDir = env.fsOps.statSync(childPath).isDirectory();
        } catch {
          isDir = false;
        }
      }
      if (!isDir) continue;
      const childReferent = resolveApprovedReferent(childPath, env, approvedRoots);
      if (childReferent.ok === false) {
        recordExcluded(childPath, childReferent.reason);
        continue;
      }
      const inspected = inspectAndHashDirectory(childReferent.realPath, {
        fsOps: env.fsOps,
        platform: env.platform,
        checkSecrets: false, // Export redacts text files; check path/binary safety here
      });
      if (inspected.ok === false) {
        recordExcluded(inspected.offendingPath || childPath, inspected.reason);
        continue;
      }
      if (inspected.fileCount === 0) continue;
      const repoKey = `${spec.repoRel}/${child}`;
      if (!seenKeys.has(repoKey)) {
        seenKeys.add(repoKey);
        entries.push({
          repoKey,
          category: spec.category,
          kind: 'dir',
          hostPath: childPath,
          redactTemplate: spec.redactTemplate,
          wslRel: spec.wslRel ? `${spec.wslRel}/${child}` : null,
          sha256: inspected.sha256,
          fileCount: inspected.fileCount,
        });
      }
    }
    return;
  }

  const walked = walkSafeDirectory(hostDir, { fsOps: env.fsOps, platform: env.platform });
  /** @type {Array<{ absPath: string, relPath: string }>} */
  const managedLinks = [];
  for (const ex of walked.excluded) {
    // An hm-managed file symlink (tracked in state) is exported through its physical referent,
    // which `readHostDotfile` below checks against the approved roots and every exclusion.
    if (
      (ex.reason === 'symlink' || ex.reason === 'symlink-escape') &&
      trackedLinkTargets.has(exactPathKey(ex.path, env)) &&
      !classifyDotfilePathExclusion(ex.path)
    ) {
      const relPath = toPosixRel(path.relative(hostDir, ex.path));
      if (isSafeRelativePath(relPath)) {
        managedLinks.push({ absPath: ex.path, relPath });
        continue;
      }
    }
    recordExcluded(ex.path, ex.reason);
  }
  for (const f of [...walked.files, ...managedLinks]) {
    const repoKey = `${spec.repoRel}/${f.relPath}`;
    const read = readHostDotfile(f.absPath, env, approvedRoots);
    if (read.ok === false) {
      recordExcluded(f.absPath, read.reason);
      continue;
    }
    if (!seenKeys.has(repoKey)) {
      seenKeys.add(repoKey);
      entries.push({
        repoKey,
        category: spec.category,
        kind: 'file',
        hostPath: f.absPath,
        redactTemplate: spec.redactTemplate,
        wslRel: spec.wslRel ? `${spec.wslRel}/${f.relPath}` : null,
        sha256: read.sha256,
        fileCount: 1,
      });
    }
  }
}

/**
 * Discover all allowlisted, secret-safe dotfiles currently present on the local host.
 * Also reports excluded files (e.g. protected auth/credentials/SQLite/history) found in harness dirs.
 *
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   entries: Array<{
 *     repoKey: string,
 *     category: DotfileCategory,
 *     kind: DotfileEntryKind,
 *     hostPath: string,
 *     redactTemplate: boolean,
 *     wslRel: string | null,
 *     sha256: string,
 *     fileCount: number,
 *   }>,
 *   excluded: Array<{ path: string, reason: string }>,
 * }}
 */
export function discoverHostDotfiles(opts = {}) {
  const env = resolveDotfilesEnv(opts);
  const approvedRoots = getApprovedReferentRoots(env, opts);
  const trackedLinkTargets = new Set(
    Object.values(loadDotfilesState(opts).entries)
      .filter((rec) => rec && typeof rec.targetPath === 'string' && rec.method !== 'copy')
      .map((rec) => exactPathKey(rec.targetPath, env))
  );
  const entries = [];
  const excluded = [];
  const seenKeys = new Set();
  const seenExcluded = new Set();
  /** @param {string} p @param {string} reason */
  const recordExcluded = (p, reason) => {
    const key = `${exactPathKey(p, env)}|${reason}`;
    if (seenExcluded.has(key)) return;
    seenExcluded.add(key);
    excluded.push({ path: p, reason });
  };

  // 1. Scan well-known harness root dirs for excluded secret/state files so audit output reports them cleanly
  scanHostAuditExclusions(env, recordExcluded);

  // 2. Allowlisted single files
  for (const spec of PORTABLE_FILE_SPECS) {
    const hostPath = spec.resolveHostPath(env);
    if (!isWithinHostRoots(hostPath, env)) continue;
    const pathExcl = classifyDotfilePathExclusion(hostPath);
    if (pathExcl) {
      recordExcluded(hostPath, pathExcl);
      continue;
    }
    const lst = lstatSafe(hostPath, env.fsOps);
    if (!lst) continue;
    const read = readHostDotfile(hostPath, env, approvedRoots);
    if (read.ok === false) {
      if (read.reason !== 'not-found') recordExcluded(hostPath, read.reason);
      continue;
    }
    if (!seenKeys.has(spec.repoRel)) {
      seenKeys.add(spec.repoRel);
      entries.push({
        repoKey: spec.repoRel,
        category: spec.category,
        kind: 'file',
        hostPath,
        redactTemplate: spec.redactTemplate,
        wslRel: spec.wslRel,
        sha256: read.sha256,
        fileCount: 1,
      });
    }
  }

  // 3. Allowlisted directories (skills, themes, hooks)
  const ctx = { env, approvedRoots, trackedLinkTargets, entries, seenKeys, recordExcluded };
  for (const spec of PORTABLE_DIR_SPECS) {
    discoverHostDirSpecEntries(spec, ctx);
  }

  entries.sort((a, b) => a.repoKey.localeCompare(b.repoKey));
  excluded.sort((a, b) => a.path.localeCompare(b.path));
  return { entries, excluded };
}

/**
 * Inspect one directory candidate inside a dotfiles `--source` repository.
 *
 * @param {string} full
 * @param {string} rel
 * @param {string} lower
 * @param {number} depth
 * @param {{
 *   env: DotfileEnv,
 *   entries: any[],
 *   seenRepoKeys: Set<string>,
 *   stack: Array<{ dir: string, depth: number, rel: string }>,
 *   addExcluded: (absPath: string, relPath: string, reason: string) => void,
 * }} ctx
 */
function inspectSourceDirCandidate(full, rel, lower, depth, ctx) {
  const { env, entries, seenRepoKeys, stack, addExcluded } = ctx;
  if (AUTH_DIR_SEGMENTS.has(lower)) {
    addExcluded(full, rel, 'protected-auth');
    return;
  }
  if (STATE_OR_HISTORY_DIR_SEGMENTS.has(lower)) {
    addExcluded(full, rel, 'sqlite-or-history');
    return;
  }
  if (EXCLUDED_DIR_SEGMENTS.has(lower)) {
    addExcluded(full, rel, 'excluded-dir');
    return;
  }

  // Check if this directory itself is an allowlisted directory unit (e.g. skills/agents/<name>)
  const dirMatch = resolveAllowlistedSourceRelPath(rel, env);
  if (dirMatch && dirMatch.kind === 'dir') {
    if (!isWithinHostRoots(dirMatch.hostPath, env)) {
      addExcluded(full, rel, 'outside-root');
      return;
    }
    const inspected = inspectAndHashDirectory(full, {
      fsOps: env.fsOps,
      platform: env.platform,
      checkSecrets: true,
      requireComplete: true,
    });
    if (inspected.ok === false) {
      addExcluded(inspected.offendingPath || full, rel, inspected.reason);
      return;
    }
    if (inspected.fileCount === 0) {
      addExcluded(full, rel, 'empty-dir');
      return;
    }
    if (!seenRepoKeys.has(dirMatch.repoKey)) {
      seenRepoKeys.add(dirMatch.repoKey);
      entries.push({
        repoKey: dirMatch.repoKey,
        sourceRel: rel,
        sourcePath: full,
        targetPath: dirMatch.hostPath,
        category: dirMatch.category,
        kind: 'dir',
        redactTemplate: dirMatch.redactTemplate,
        wslRel: dirMatch.wslRel,
        sha256: inspected.sha256,
        fileCount: inspected.fileCount,
      });
    }
    return;
  }

  if (depth < MAX_DIR_DEPTH) {
    stack.push({ dir: full, depth: depth + 1, rel });
  } else {
    addExcluded(full, rel, 'max-depth');
  }
}

/**
 * Inspect one file candidate inside a dotfiles `--source` repository.
 *
 * @param {string} full
 * @param {string} rel
 * @param {{
 *   env: DotfileEnv,
 *   entries: any[],
 *   seenRepoKeys: Set<string>,
 *   addExcluded: (absPath: string, relPath: string, reason: string) => void,
 * }} ctx
 */
function inspectSourceFileCandidate(full, rel, ctx) {
  const { env, entries, seenRepoKeys, addExcluded } = ctx;
  // Classify the path below the source root, never the ancestors of the source directory.
  const pathExcl = classifyDotfilePathExclusion('/' + rel);
  if (pathExcl) {
    addExcluded(full, rel, pathExcl);
    return;
  }
  const match = resolveAllowlistedSourceRelPath(rel, env);
  if (!match || match.kind !== 'file') {
    addExcluded(full, rel, 'not-allowlisted');
    return;
  }
  if (!isWithinHostRoots(match.hostPath, env)) {
    addExcluded(full, rel, 'outside-root');
    return;
  }
  const read = readSafeTextFile(full, { fsOps: env.fsOps, allowSymlink: false });
  if (read.ok === false) {
    addExcluded(full, rel, read.reason);
    return;
  }
  if (detectPlaintextSecrets(read.text, rel)) {
    addExcluded(full, rel, 'secret-content');
    return;
  }
  if (!seenRepoKeys.has(match.repoKey)) {
    seenRepoKeys.add(match.repoKey);
    entries.push({
      repoKey: match.repoKey,
      sourceRel: rel,
      sourcePath: full,
      targetPath: match.hostPath,
      category: match.category,
      kind: 'file',
      redactTemplate: match.redactTemplate,
      wslRel: match.wslRel,
      sha256: read.sha256,
      fileCount: 1,
    });
  }
}

/**
 * Discover all allowlisted, secret-safe dotfile entries inside a portable dotfiles `--source` directory.
 * Strictly rejects path traversal, symlink escapes, non-allowlisted files, protected auth/secret/SQLite
 * files, binary files, and files containing unredacted plaintext secrets.
 *
 * @param {string} sourceDir
 * @param {Record<string, any>} [opts]
 * @returns {{
 *   ok: boolean,
 *   error?: string,
 *   code?: string,
 *   sourceDir: string,
 *   entries: Array<{
 *     repoKey: string,
 *     sourceRel: string,
 *     sourcePath: string,
 *     targetPath: string,
 *     category: DotfileCategory,
 *     kind: DotfileEntryKind,
 *     redactTemplate: boolean,
 *     wslRel: string | null,
 *     sha256: string,
 *     fileCount: number,
 *   }>,
 *   excluded: Array<{ path: string, relPath: string, reason: string }>,
 * }}
 */
export function discoverSourceDotfiles(sourceDir, opts = {}) {
  const env = resolveDotfilesEnv(opts);
  if (typeof sourceDir !== 'string' || !sourceDir.trim()) {
    return { ok: false, code: 'EINVAL', error: 'Dotfiles source directory is required.', sourceDir: '', entries: [], excluded: [] };
  }
  if (isRemoteOrWslUncPath(sourceDir)) {
    return {
      ok: false,
      code: 'EACCES',
      error: 'Refused remote SMB or WSL UNC path as dotfiles source directory.',
      sourceDir,
      entries: [],
      excluded: [],
    };
  }

  const absSource = path.resolve(sourceDir.trim());
  const rootStat = lstatSafe(absSource, env.fsOps);
  if (!rootStat) {
    return {
      ok: false,
      code: 'ENOENT',
      error: `Dotfiles source directory does not exist: ${absSource}`,
      sourceDir: absSource,
      entries: [],
      excluded: [],
    };
  }
  if (!rootStat.isDirectory()) {
    return {
      ok: false,
      code: 'ENOTDIR',
      error: `Dotfiles source path is not a directory: ${absSource}`,
      sourceDir: absSource,
      entries: [],
      excluded: [],
    };
  }

  const realSource = realpathSafe(absSource, env.fsOps) || absSource;
  const entries = [];
  const excluded = [];
  const seenRepoKeys = new Set();

  /** @param {string} absPath @param {string} relPath @param {string} reason */
  const addExcluded = (absPath, relPath, reason) => {
    excluded.push({ path: absPath, relPath, reason });
  };

  /** @type {Array<{ dir: string, depth: number, rel: string }>} */
  const stack = [{ dir: absSource, depth: 0, rel: '' }];
  const ctx = { env, entries, seenRepoKeys, stack, addExcluded };
  let visited = 0;

  while (stack.length > 0) {
    const { dir, depth, rel: dirRel } = stack.pop();
    if (depth > MAX_DIR_DEPTH) continue;

    let names;
    try {
      names = env.fsOps.readdirSync(dir);
    } catch (err) {
      if (dir === absSource) {
        // The root itself cannot be listed: an error, never an empty (and then recorded) source.
        return {
          ok: false,
          code: err?.code === 'ENOENT' ? 'ENOENT' : 'EACCES',
          error: `Dotfiles source directory cannot be read: ${absSource}`,
          sourceDir: absSource,
          entries: [],
          excluded: [],
        };
      }
      addExcluded(dir, dirRel, 'read-error');
      continue;
    }
    names.sort((a, b) => a.localeCompare(b));

    for (const name of names) {
      const full = path.join(dir, name);
      if (visited >= MAX_DIR_ENTRIES) {
        addExcluded(full, dirRel, 'walk-limit');
        break;
      }
      visited += 1;

      // Validate the raw component BEFORE it becomes part of a POSIX relative path (no `\`, `..`, NUL).
      if (!isPortablePathComponent(name) || !isPathInsideDir(full, absSource, env.platform)) {
        addExcluded(full, dirRel, 'nonportable-path');
        continue;
      }
      const rel = dirRel ? `${dirRel}/${name}` : name;
      const lower = name.toLowerCase();

      if (lower === '.git' || lower === 'node_modules') continue;
      // Repository metadata is skipped at the repository root only; `hooks/claude/README.md` is a dotfile.
      const relLower = rel.toLowerCase();
      if (rel === 'hm-dotfiles.json' || relLower === 'readme.md' || relLower === '.gitignore' || relLower === 'license') {
        continue;
      }

      const lst = lstatSafe(full, env.fsOps);
      if (!lst) {
        addExcluded(full, rel, 'read-error');
        continue;
      }

      if (lst.isSymbolicLink()) {
        const realChild = realpathSafe(full, env.fsOps);
        if (!realChild || !isPathInsideDir(realChild, realSource, env.platform)) {
          addExcluded(full, rel, 'symlink-escape');
          continue;
        }
        addExcluded(full, rel, 'symlink-in-source');
        continue;
      }

      if (lst.isDirectory()) {
        inspectSourceDirCandidate(full, rel, lower, depth, ctx);
      } else if (lst.isFile()) {
        inspectSourceFileCandidate(full, rel, ctx);
      }
    }
  }

  entries.sort((a, b) => a.repoKey.localeCompare(b.repoKey));
  excluded.sort((a, b) => a.relPath.localeCompare(b.relPath));

  return {
    ok: true,
    sourceDir: absSource,
    entries,
    excluded,
  };
}
