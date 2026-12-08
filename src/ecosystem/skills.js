import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  MAX_ECO_READ_BYTES,
  classifyDuplicateStatus,
  deduplicatePhysicalCopies,
  hashTextNormalized,
  isLspInsideOrEqualDir,
  isRemoteOrWslUncPath,
  isRemoteUncPath,
  readJsonBoundedSafe,
  resolveLocalPathSafe,
  resolveSymlinkTargetSafe,
  sanitizeDisplayUrl,
  stripYamlScalar,
} from './shared.js';

/**
 * Parse YAML frontmatter (`name`, `description`, `version`, `author`, `source`, and nested `metadata.*`) from a SKILL.md file.
 */
export function parseSkillFrontmatter(text, fallbackName = 'unknown') {
  const result = {
    name: fallbackName,
    description: '',
    version: null,
    author: null,
    source: null,
  };
  if (typeof text !== 'string' || !text) return result;
  const lines = text.split(/\r?\n/);
  if (lines.length < 3 || lines[0].trim() !== '---') return result;

  let endIdx = -1;
  for (let i = 1; i < lines.length; i++) {
    if (lines[i].trim() === '---') {
      endIdx = i;
      break;
    }
  }
  if (endIdx === -1) return result;

  let inMetadata = false;
  let metadataIndent = 0;
  let inDescBlock = false;
  let descBlockIndent = 0;
  const descLines = [];

  for (let i = 1; i < endIdx; i++) {
    const raw = lines[i];
    const trimmed = raw.trim();
    const indent = raw.length - raw.trimStart().length;

    if (inDescBlock) {
      if (!trimmed) {
        descLines.push('');
        continue;
      }
      if (indent > descBlockIndent) {
        descLines.push(trimmed);
        continue;
      }
      inDescBlock = false;
      if (descLines.length > 0) {
        result.description = descLines.join(' ').replace(/\s+/g, ' ').trim();
      }
    }

    if (!trimmed || trimmed.startsWith('#')) continue;

    if (inMetadata && indent <= metadataIndent) {
      inMetadata = false;
    }

    const colonIdx = trimmed.indexOf(':');
    if (colonIdx <= 0) continue;
    const key = trimmed.slice(0, colonIdx).trim().toLowerCase();
    const rawVal = trimmed.slice(colonIdx + 1).trim();

    if (indent === 0) {
      if (key === 'metadata' && !rawVal) {
        inMetadata = true;
        metadataIndent = indent;
        continue;
      }
      if (key === 'name') {
        const val = stripYamlScalar(rawVal);
        if (val) result.name = val;
      } else if (key === 'description') {
        if (rawVal === '|' || rawVal === '>' || rawVal === '|-' || rawVal === '>-') {
          inDescBlock = true;
          descBlockIndent = indent;
          descLines.length = 0;
        } else {
          const val = stripYamlScalar(rawVal);
          if (val) result.description = val.replace(/\s+/g, ' ').trim();
        }
      } else if (key === 'version') {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author') {
        const val = stripYamlScalar(rawVal);
        if (val) result.author = val;
      } else if (key === 'source') {
        const val = stripYamlScalar(rawVal);
        if (val) result.source = sanitizeDisplayUrl(val);
      }
    } else if (inMetadata) {
      if (key === 'version' && !result.version) {
        const val = stripYamlScalar(rawVal);
        if (val) result.version = val;
      } else if (key === 'author' && !result.author) {
        const val = stripYamlScalar(rawVal);
        if (val) result.author = val;
      } else if (key === 'source' && !result.source) {
        const val = stripYamlScalar(rawVal);
        if (val) result.source = sanitizeDisplayUrl(val);
      }
    }
  }

  if (inDescBlock && descLines.length > 0) {
    result.description = descLines.join(' ').replace(/\s+/g, ' ').trim();
  }

  return result;
}

function readSkillsLockMap(candidateDirs) {
  const lockMap = new Map();
  const seenFiles = new Set();
  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const fileName of ['.skills-lock.json', 'skills-lock.json']) {
      const lockPath = path.join(dir, fileName);
      const norm = normalizeFsPath(lockPath);
      if (seenFiles.has(norm)) continue;
      seenFiles.add(norm);

      const parsed = readJsonBoundedSafe(lockPath);
      if (!parsed || typeof parsed !== 'object') continue;

      const ingestEntry = (name, val) => {
        if (typeof name !== 'string' || !name.trim() || !val || typeof val !== 'object') return;
        const key = name.trim().toLowerCase();
        const installedVersion =
          typeof val.version === 'string' && val.version.trim()
            ? val.version.trim()
            : typeof val.installedVersion === 'string' && val.installedVersion.trim()
              ? val.installedVersion.trim()
              : null;
        const rawSource =
          typeof val.source === 'string' && val.source.trim()
            ? val.source.trim()
            : typeof val.repo === 'string' && val.repo.trim()
              ? val.repo.trim()
              : typeof val.sourceUrl === 'string' && val.sourceUrl.trim()
                ? val.sourceUrl.trim()
                : null;
        const lockSource = rawSource ? sanitizeDisplayUrl(rawSource) : null;
        if (!lockMap.has(key)) {
          lockMap.set(key, { installedVersion, lockSource });
        } else {
          const prev = lockMap.get(key);
          if (!prev.installedVersion && installedVersion) prev.installedVersion = installedVersion;
          if (!prev.lockSource && lockSource) prev.lockSource = lockSource;
        }
      };

      const container = parsed.skills || parsed.packages || null;
      if (Array.isArray(container)) {
        for (const item of container) {
          if (item && typeof item === 'object' && typeof item.name === 'string') {
            ingestEntry(item.name, item);
          }
        }
      } else if (container && typeof container === 'object') {
        for (const [k, v] of Object.entries(container)) {
          ingestEntry(k, v);
        }
      } else if (!Array.isArray(parsed)) {
        for (const [k, v] of Object.entries(parsed)) {
          if (v && typeof v === 'object' && !Array.isArray(v)) {
            ingestEntry(k, v);
          }
        }
      }
    }
  }
  return lockMap;
}

const SKILL_FALLBACK_MANIFEST_FILES = [
  'package.json',
  'plugin.json',
  'manifest.json',
  path.join('.claude-plugin', 'plugin.json'),
];

const SKILL_FALLBACK_VERSION_MAX_LEN = 64;

const SKILL_FALLBACK_CTRL_RE = /[\x00-\x1f\x7f]/;

const GIT_COMMIT_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;

const SAFE_GIT_REF_RE = /^refs\/[A-Za-z0-9._/-]+$/;

const MAX_SKILL_GIT_PARENT_WALK = 3;

function sanitizeSkillFallbackVersion(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > SKILL_FALLBACK_VERSION_MAX_LEN || SKILL_FALLBACK_CTRL_RE.test(trimmed)) {
    return null;
  }
  return trimmed;
}

function readSkillManifestVersion(skillDir, realSkillDir = null) {
  const dirs = [];
  if (typeof skillDir === 'string' && skillDir && !isRemoteUncPath(skillDir)) {
    dirs.push(skillDir);
  }
  if (
    typeof realSkillDir === 'string' &&
    realSkillDir &&
    !isRemoteUncPath(realSkillDir) &&
    normalizeFsPath(realSkillDir) !== normalizeFsPath(skillDir)
  ) {
    dirs.push(realSkillDir);
  }
  for (const dir of dirs) {
    for (const relManifest of SKILL_FALLBACK_MANIFEST_FILES) {
      const candPath = path.join(dir, relManifest);
      const parsed = readJsonBoundedSafe(candPath, 64 * 1024);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      const ver = sanitizeSkillFallbackVersion(parsed.version);
      if (ver) return ver;
    }
  }
  return null;
}

function isSafeGitRefName(refName) {
  if (typeof refName !== 'string' || !refName || refName.length > 256) return false;
  if (!SAFE_GIT_REF_RE.test(refName)) return false;
  if (refName.includes('..') || refName.includes('//') || refName.endsWith('/') || refName.includes('\\') || refName.includes('\0')) {
    return false;
  }
  return true;
}

function resolveGitHeadVersionFromDir(gitDir, commonGitDir, headText) {
  if (typeof headText !== 'string' || !headText) return null;
  const firstLine = headText.split(/\r?\n/)[0]?.trim() || '';
  if (!firstLine) return null;
  if (GIT_COMMIT_SHA_RE.test(firstLine)) {
    return `git:${firstLine.slice(0, 7).toLowerCase()}`;
  }
  const refMatch = firstLine.match(/^ref:\s*(.+)$/);
  if (!refMatch) return null;
  const refName = refMatch[1].trim();
  if (!isSafeGitRefName(refName)) return null;

  const searchDirs = [gitDir];
  if (commonGitDir && normalizeFsPath(commonGitDir) !== normalizeFsPath(gitDir)) {
    searchDirs.push(commonGitDir);
  }

  const refParts = refName.split('/');
  for (const baseDir of searchDirs) {
    const refPath = path.join(baseDir, ...refParts);
    if (!isLspInsideOrEqualDir(refPath, baseDir)) continue;
    const refRes = readFileBoundedSingleFd(refPath, 1024);
    if (!refRes.ok) continue;
    const sha = refRes.text.split(/\r?\n/)[0]?.trim() || '';
    if (GIT_COMMIT_SHA_RE.test(sha)) {
      return `git:${sha.slice(0, 7).toLowerCase()}`;
    }
  }

  for (const baseDir of searchDirs) {
    const packedPath = path.join(baseDir, 'packed-refs');
    const packedRes = readFileBoundedSingleFd(packedPath, MAX_ECO_READ_BYTES);
    if (!packedRes.ok) continue;
    for (const rawLine of packedRes.text.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#') || line.startsWith('^')) continue;
      const spaceIdx = line.search(/\s/);
      if (spaceIdx <= 0) continue;
      const sha = line.slice(0, spaceIdx);
      const name = line.slice(spaceIdx).trim();
      if (name === refName && GIT_COMMIT_SHA_RE.test(sha)) {
        return `git:${sha.slice(0, 7).toLowerCase()}`;
      }
    }
  }

  return null;
}

function readGitMetadataAtRoot(rootDir) {
  const dotGitDir = path.join(rootDir, '.git');
  const directHead = readFileBoundedSingleFd(path.join(dotGitDir, 'HEAD'), 4096);
  if (directHead.ok) {
    return { found: true, gitDir: dotGitDir, commonGitDir: null, headText: directHead.text };
  }

  // Support git worktrees / submodules where `.git` is a regular file containing `gitdir: <path>`.
  const dotGitFile = readFileBoundedSingleFd(dotGitDir, 4096);
  if (!dotGitFile.ok) {
    return { found: false, gitDir: null, commonGitDir: null, headText: null };
  }
  const gitDirMatch = dotGitFile.text.match(/^gitdir:\s*(.+)$/m);
  if (!gitDirMatch) {
    return { found: true, gitDir: null, commonGitDir: null, headText: null };
  }
  const rawGitDir = gitDirMatch[1].trim();
  if (!rawGitDir || SKILL_FALLBACK_CTRL_RE.test(rawGitDir) || isRemoteUncPath(rawGitDir)) {
    return { found: true, gitDir: null, commonGitDir: null, headText: null };
  }
  const resolvedGitDir = path.isAbsolute(rawGitDir) ? rawGitDir : path.resolve(rootDir, rawGitDir);
  const headRes = readFileBoundedSingleFd(path.join(resolvedGitDir, 'HEAD'), 4096);
  if (!headRes.ok) {
    return { found: true, gitDir: resolvedGitDir, commonGitDir: null, headText: null };
  }
  let commonGitDir = null;
  const commonRes = readFileBoundedSingleFd(path.join(resolvedGitDir, 'commondir'), 4096);
  if (commonRes.ok) {
    const rawCommon = commonRes.text.split(/\r?\n/)[0]?.trim() || '';
    if (rawCommon && !SKILL_FALLBACK_CTRL_RE.test(rawCommon) && !isRemoteUncPath(rawCommon)) {
      commonGitDir = path.isAbsolute(rawCommon) ? rawCommon : path.resolve(resolvedGitDir, rawCommon);
    }
  }
  return { found: true, gitDir: resolvedGitDir, commonGitDir, headText: headRes.text };
}

function buildDisallowedSkillGitContainers(homeDir, globalSkillRoots = []) {
  const containers = [];
  const seen = new Set();
  const addDir = (dir) => {
    if (typeof dir !== 'string' || !dir.trim()) return;
    const abs = path.resolve(dir);
    const normAbs = normalizeFsPath(abs);
    if (!seen.has(normAbs)) {
      seen.add(normAbs);
      containers.push(abs);
    }
    const real = resolveSymlinkTargetSafe(abs, { rejectProtectedAuth: false });
    if (real) {
      const normReal = normalizeFsPath(real);
      if (!seen.has(normReal)) {
        seen.add(normReal);
        containers.push(real);
      }
    }
  };
  addDir(homeDir);
  for (const root of globalSkillRoots) {
    if (root && !root.isWorkspace && root.dir) {
      addDir(root.dir);
    }
  }
  return containers;
}

function isDisallowedSkillGitRoot(dirPath, disallowedContainers) {
  if (!Array.isArray(disallowedContainers) || disallowedContainers.length === 0) return false;
  return disallowedContainers.some((container) => isLspInsideOrEqualDir(container, dirPath));
}

function readSkillGitHeadVersion(startDir, gitCache = null, disallowedContainers = null) {
  if (typeof startDir !== 'string' || !startDir.trim() || isRemoteOrWslUncPath(startDir)) return null;
  let cur = path.resolve(startDir);
  for (let depth = 0; depth <= MAX_SKILL_GIT_PARENT_WALK; depth++) {
    if (isDisallowedSkillGitRoot(cur, disallowedContainers)) break;
    const normCur = normalizeFsPath(cur);
    if (gitCache && gitCache.has(normCur)) {
      const cached = gitCache.get(normCur);
      if (cached !== undefined) return cached;
    } else {
      const meta = readGitMetadataAtRoot(cur);
      if (meta.found) {
        const ver = meta.gitDir && meta.headText
          ? resolveGitHeadVersionFromDir(meta.gitDir, meta.commonGitDir, meta.headText)
          : null;
        if (gitCache) gitCache.set(normCur, ver);
        return ver;
      }
      if (gitCache) gitCache.set(normCur, undefined);
    }
    const parent = path.dirname(cur);
    if (parent === cur) break;
    cur = parent;
  }
  return null;
}

function resolveSkillFallbackVersion(skillDir, resolvedRealPath = null, gitCache = null, disallowedContainers = null) {
  const realSkillDir = resolvedRealPath
    ? path.dirname(resolvedRealPath)
    : resolveSymlinkTargetSafe(skillDir, { rejectProtectedAuth: false }) || skillDir;
  const manifestVer = readSkillManifestVersion(skillDir, realSkillDir);
  if (manifestVer) return manifestVer;
  const realGitVer = readSkillGitHeadVersion(realSkillDir, gitCache, disallowedContainers);
  if (realGitVer) return realGitVer;
  if (realSkillDir && normalizeFsPath(realSkillDir) !== normalizeFsPath(skillDir)) {
    return readSkillGitHeadVersion(skillDir, gitCache, disallowedContainers);
  }
  return null;
}

/**
 * Resolve a skill query deterministically:
 * - Exact case-insensitive `name` match always takes precedence over `id` matches.
 * - Falls back to exact case-insensitive `id` match when no exact `name` match exists.
 * - Multiple exact matches at the winning precedence level are rejected as ambiguous (`ambiguous: true`).
 * - Falls back to unambiguous case-insensitive substring match across `name` and `id`.
 */
export function resolveSkillByQuery(skills, query) {
  const q = String(query ?? '').trim();
  const list = Array.isArray(skills) ? skills : [];
  if (!q) {
    return { ok: false, ambiguous: false, skill: null, matches: [] };
  }
  const lowerQ = q.toLowerCase();

  const exactName = list.filter((sk) => String(sk?.name || '').trim().toLowerCase() === lowerQ);
  if (exactName.length === 1) {
    return { ok: true, ambiguous: false, skill: exactName[0], matches: exactName };
  }
  if (exactName.length > 1) {
    return { ok: false, ambiguous: true, skill: null, matches: exactName };
  }

  const exactId = list.filter((sk) => String(sk?.id || '').trim().toLowerCase() === lowerQ);
  if (exactId.length === 1) {
    return { ok: true, ambiguous: false, skill: exactId[0], matches: exactId };
  }
  if (exactId.length > 1) {
    return { ok: false, ambiguous: true, skill: null, matches: exactId };
  }

  const partial = list.filter((sk) => {
    const n = String(sk?.name || '').toLowerCase();
    const id = String(sk?.id || '').toLowerCase();
    return n.includes(lowerQ) || id.includes(lowerQ);
  });
  if (partial.length === 1) {
    return { ok: true, ambiguous: false, skill: partial[0], matches: partial };
  }
  if (partial.length > 1) {
    return { ok: false, ambiguous: true, skill: null, matches: partial };
  }
  return { ok: false, ambiguous: false, skill: null, matches: [] };
}

export function scanSkills({ home, hermesHome, cwd }) {
  // 3. Skills Inventory across global (~/.agents, ~/.claude, ~/.gemini/antigravity, hermes)
  // and workspace (.agents/skills, .claude/skills) roots.
  // Merge by skill name and compute normalized SHA-256 hashes per copy (#81) + version/lock provenance (#82).
  const workDir = cwd !== undefined ? cwd : process.cwd();
  const rawSkillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(home, '.agents', 'skills'), isWorkspace: false },
    { scope: 'Claude (~/.claude)', dir: path.join(home, '.claude', 'skills'), isWorkspace: false },
    { scope: 'Antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills'), isWorkspace: false },
    { scope: 'Hermes', dir: path.join(hermesHome, 'skills'), isWorkspace: false },
  ];
  if (typeof workDir === 'string' && workDir.trim() && normalizeFsPath(workDir) !== normalizeFsPath(home)) {
    rawSkillRoots.push(
      { scope: 'Workspace (.agents)', dir: path.join(workDir, '.agents', 'skills'), isWorkspace: true },
      { scope: 'Workspace (.claude)', dir: path.join(workDir, '.claude', 'skills'), isWorkspace: true }
    );
  }
  const seenSkillRootDirs = new Set();
  const skillRoots = [];
  for (const r of rawSkillRoots) {
    const norm = normalizeFsPath(r.dir);
    if (seenSkillRootDirs.has(norm)) continue;
    seenSkillRootDirs.add(norm);
    skillRoots.push(r);
  }

  const skillByKey = new Map();
  const skillGitCache = new Map();
  const globalDisallowedSkillGitContainers = buildDisallowedSkillGitContainers(home, skillRoots);
  const workspaceDisallowedSkillGitContainers = buildDisallowedSkillGitContainers(home, []);
  for (const root of skillRoots) {
    let dirEntries;
    try {
      dirEntries = fs.readdirSync(root.dir, { withFileTypes: true });
    } catch {
      continue;
    }
    const rootDisallowedGitContainers = root.isWorkspace
      ? workspaceDisallowedSkillGitContainers
      : globalDisallowedSkillGitContainers;
    const rootLockDirs = root.isWorkspace
      ? [root.dir, path.dirname(root.dir), workDir]
      : [root.dir, path.dirname(root.dir)];
    const rootLockMap = readSkillsLockMap(rootLockDirs);

    for (const entry of dirEntries) {
      if (!entry.isDirectory() && !entry.isSymbolicLink()) continue;
      const skillDir = path.join(root.dir, entry.name);
      // Validate skillDir before probing SKILL.md so a directory symlink to a remote SMB/WSL share is never traversed.
      const skillDirRes = resolveLocalPathSafe(skillDir, { rejectProtectedAuth: false });
      if (!skillDirRes.ok || !skillDirRes.isDirectory) continue;

      const skillFile = path.join(skillDir, 'SKILL.md');
      const physicalSkillFile = path.join(skillDirRes.path, 'SKILL.md');
      const resolvedRes = resolveLocalPathSafe(physicalSkillFile, { rejectProtectedAuth: true });
      if (!resolvedRes.ok && resolvedRes.reason !== 'broken-symlink' && resolvedRes.reason !== 'loop') {
        continue;
      }
      const resolvedRealPath = resolvedRes.ok ? resolvedRes.path : null;
      const readRes = resolvedRealPath
        ? readFileBoundedSingleFd(
            resolvedRealPath,
            MAX_ECO_READ_BYTES,
            resolvedRes.identity ? { expectedIdentity: resolvedRes.identity } : null
          )
        : { ok: false, text: '', truncated: false };
      const meta = readRes.ok
        ? parseSkillFrontmatter(readRes.text, entry.name)
        : { name: entry.name, description: '', version: null, author: null, source: null };
      const copyHash = readRes.ok && !readRes.truncated ? hashTextNormalized(readRes.text) : null;
      const normSkillFile = normalizeFsPath(skillFile);
      const key = (meta.name || entry.name).toLowerCase();
      const lockInfo = rootLockMap.get(key) || rootLockMap.get(entry.name.toLowerCase()) || null;
      const primaryCopyVersion = meta.version || lockInfo?.installedVersion || null;
      const fallbackVersion = primaryCopyVersion
        ? null
        : resolveSkillFallbackVersion(
            skillDir,
            resolvedRealPath,
            skillGitCache,
            rootDisallowedGitContainers
          );
      const copyVersion = primaryCopyVersion || fallbackVersion || null;
      const copyRecord = {
        path: skillFile,
        realPath: resolvedRealPath || skillFile,
        scope: root.scope,
        hash: copyHash,
        version: copyVersion,
        ...(readRes.truncated ? { truncated: true } : {}),
        ...(lockInfo?.installedVersion ? { installedVersion: lockInfo.installedVersion } : {}),
        ...(lockInfo?.lockSource ? { lockSource: lockInfo.lockSource } : {}),
      };

      if (skillByKey.has(key)) {
        const existing = skillByKey.get(key);
        const alreadyHasPath = existing.paths.some((p) => normalizeFsPath(p) === normSkillFile);
        if (!existing.scopes.includes(root.scope)) existing.scopes.push(root.scope);
        if (!alreadyHasPath) {
          existing.paths.push(skillFile);
          existing.copyHashes.push(copyRecord);
        }
        if (!existing.description && meta.description) existing.description = meta.description;
        if (!existing.version && meta.version) {
          existing.version = meta.version;
        } else if (!existing.version && !existing.installedVersion && fallbackVersion) {
          existing.version = fallbackVersion;
        }
        if (!existing.author && meta.author) existing.author = meta.author;
        if (!existing.source && (meta.source || lockInfo?.lockSource)) existing.source = meta.source || lockInfo.lockSource;
        if (!existing.lockSource && lockInfo?.lockSource) existing.lockSource = lockInfo.lockSource;
        if (!existing.installedVersion && copyVersion) {
          existing.installedVersion = copyVersion;
        }
        continue;
      }

      skillByKey.set(key, {
        id: entry.name,
        name: meta.name,
        description: meta.description,
        version: meta.version || fallbackVersion || null,
        installedVersion: lockInfo?.installedVersion || meta.version || fallbackVersion || null,
        lockSource: lockInfo?.lockSource || null,
        author: meta.author || null,
        source: meta.source || lockInfo?.lockSource || null,
        path: skillFile,
        paths: [skillFile],
        dir: skillDir,
        scopes: [root.scope],
        contentHash: copyHash,
        copyHashes: [copyRecord],
      });
    }
  }

  const skills = [...skillByKey.values()]
    .map((sk) => {
      const physicalCopies = deduplicatePhysicalCopies(sk.copyHashes);
      const symlinkShared = sk.copyHashes.length > physicalCopies.length;
      const duplicateStatus = classifyDuplicateStatus(sk.copyHashes);
      const anyTruncated = sk.copyHashes.some((c) => Boolean(c.truncated));
      const distinctVersions = [];
      const seenVersionKeys = new Set();
      for (const c of physicalCopies) {
        const rawV = typeof c?.version === 'string' && c.version.trim() ? c.version.trim() : null;
        if (!rawV) continue;
        const normV = rawV.replace(/^v(?=\d)/i, '').toLowerCase();
        if (!seenVersionKeys.has(normV)) {
          seenVersionKeys.add(normV);
          distinctVersions.push(rawV);
        }
      }
      const versionMismatch = physicalCopies.length > 1 && distinctVersions.length > 1;
      const copyVersions = versionMismatch ? distinctVersions : [];
      return {
        ...sk,
        duplicateStatus,
        isIdenticalDuplicate: duplicateStatus === 'identical',
        isOverride: duplicateStatus === 'override',
        symlinkShared,
        physicalCopyCount: physicalCopies.length,
        versionMismatch,
        copyVersions,
        ...(anyTruncated ? { truncated: true } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return skills;
}
