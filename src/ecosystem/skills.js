import { installedPluginSkillRoots } from '../skill-roots.js';
import { additionalLargeCopies, annotateSkillOverlap, leanCatalog } from '../skill-overlap.js';
import { countTextLines, inspectSkillFrontmatter, readInstructionFileNoFollowSafe } from '../doctor/instruction-files.js';
import { SKILL_MD_BODY_MAX_LINES } from '../doctor/constants.js';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
import { readFileBoundedSingleFd } from '../diff.js';
import {
  HOME,
  LOCAL_APPDATA,
  MAX_ECO_READ_BYTES,
  buildSymlinkReferencedRealKeySet,
  classifyDuplicateStatus,
  deduplicatePhysicalCopies,
  formatSymlinkTargetDisplay,
  getRemovableSkillDuplicateCopies,
  hashTextNormalized,
  isLspInsideOrEqualDir,
  isPhysicalSkillCopyReferencedBySymlink,
  isRemoteOrWslUncPath,
  isRemoteUncPath,
  lstatSafe,
  orderSkillPhysicalLocations,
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
      } else if (key === 'skillcategory' || key === 'skill-category') {
        result.skillCategory = stripYamlScalar(rawVal);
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
      } else if ((key === 'skillcategory' || key === 'skill-category') && !result.skillCategory) {
        result.skillCategory = stripYamlScalar(rawVal);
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

const SKILL_LOCK_FILES = ['.skill-lock.json', '.skills-lock.json', 'skills-lock.json'];
const SKILL_LOCK_HEX_RE = /^[0-9a-f]{7,64}$/i;
// `Date.parse` alone accepts free text such as "foo 1".
const SKILL_LOCK_TIMESTAMP_RE = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:?\d{2})$/;
const SKILL_LOCK_PROVENANCE_KEYS = ['commit', 'skillFolderHash', 'sourceType', 'updatedAt'];

function sanitizeLockHex(raw) {
  const val = typeof raw === 'string' ? raw.trim() : '';
  return SKILL_LOCK_HEX_RE.test(val) ? val.toLowerCase() : null;
}

/** Provenance recorded by `skills.sh` lockfile entries; absent or malformed fields are omitted. */
function readLockProvenance(val) {
  const sourceType = sanitizeSkillFallbackVersion(val.sourceType);
  const updatedAt = sanitizeSkillFallbackVersion(val.updatedAt);
  const fields = {
    commit: sanitizeLockHex(val.commit),
    skillFolderHash: sanitizeLockHex(val.skillFolderHash),
    sourceType,
    updatedAt:
      updatedAt && SKILL_LOCK_TIMESTAMP_RE.test(updatedAt) && !Number.isNaN(Date.parse(updatedAt)) ? updatedAt : null,
  };
  return Object.fromEntries(Object.entries(fields).filter(([, v]) => v));
}

function pickLockProvenance(record) {
  return Object.fromEntries(SKILL_LOCK_PROVENANCE_KEYS.filter((k) => record?.[k]).map((k) => [k, record[k]]));
}

/**
 * A named revision (version or commit) beats everything and ties keep search order.
 * Below that, a folder hash beats a source repo, which beats bare metadata.
 */
function rankLockRecord(rec) {
  if (rec.lockVersion || rec.provenance.commit) return 4;
  return (rec.provenance.skillFolderHash ? 2 : 0) + (rec.lockSource ? 1 : 0);
}

function readSkillsLockMap(candidateDirs) {
  const lockMap = new Map();
  const seenFiles = new Set();
  for (const dir of candidateDirs) {
    if (!dir) continue;
    for (const fileName of SKILL_LOCK_FILES) {
      const lockPath = path.join(dir, fileName);
      const norm = normalizeFsPath(lockPath);
      if (seenFiles.has(norm)) continue;
      seenFiles.add(norm);

      const parsed = readJsonBoundedSafe(lockPath);
      if (!parsed || typeof parsed !== 'object') continue;

      const ingestEntry = (name, val) => {
        if (typeof name !== 'string' || !name.trim() || !val || typeof val !== 'object') return;
        const key = name.trim().toLowerCase();
        const lockVersion =
          typeof val.version === 'string' && val.version.trim()
            ? val.version.trim()
            : typeof val.installedVersion === 'string' && val.installedVersion.trim()
              ? val.installedVersion.trim()
              : null;
        const provenance = readLockProvenance(val);
        const rawSource =
          typeof val.source === 'string' && val.source.trim()
            ? val.source.trim()
            : typeof val.repo === 'string' && val.repo.trim()
              ? val.repo.trim()
              : typeof val.sourceUrl === 'string' && val.sourceUrl.trim()
                ? val.sourceUrl.trim()
                : null;
        const lockSource = rawSource ? sanitizeDisplayUrl(rawSource) : null;
        if (!lockVersion && !lockSource && Object.keys(provenance).length === 0) return;
        const next = { lockVersion, lockSource, provenance };
        const prev = lockMap.get(key);
        // The most specific record is taken whole, so source and revision never come from two installs.
        if (!prev || rankLockRecord(next) > rankLockRecord(prev)) lockMap.set(key, next);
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
  // An explicit lockfile version wins; otherwise the locked commit is the revision.
  for (const info of lockMap.values()) {
    const { commit } = info.provenance;
    info.installedVersion = info.lockVersion || (commit ? `@${commit.slice(0, 7)}` : null);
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

const MAX_SKILL_PLUGIN_PARENT_WALK = 4;

/** Claude records a bare commit SHA for unversioned plugins; show it as a revision, not a number. */
function formatPluginVersion(raw) {
  const ver = sanitizeSkillFallbackVersion(raw);
  if (!ver || ver === 'unknown') return null;
  return SKILL_LOCK_HEX_RE.test(ver) && /[a-f]/i.test(ver) ? `@${ver.slice(0, 7).toLowerCase()}` : ver;
}

/**
 * Version of the Claude plugin that owns a skill inside `~/.claude/plugins`:
 * the `installed_plugins.json` record first, then the nearest parent `plugin.json`.
 */
function readParentPluginVersion(realSkillDir, plugins) {
  const pluginsDir = plugins?.dir;
  if (!realSkillDir || !pluginsDir || isRemoteOrWslUncPath(realSkillDir)) return null;
  const root = resolveSymlinkTargetSafe(pluginsDir, { rejectProtectedAuth: false }) || pluginsDir;
  if (!isLspInsideOrEqualDir(realSkillDir, root)) return null;

  if (plugins.installed === undefined) {
    plugins.installed = readJsonBoundedSafe(path.join(root, 'installed_plugins.json'));
  }
  const { installed } = plugins;
  for (const records of Object.values(installed?.plugins || {})) {
    for (const rec of Array.isArray(records) ? records : [records]) {
      if (typeof rec?.installPath !== 'string' || !path.isAbsolute(rec.installPath)) continue;
      if (isRemoteOrWslUncPath(rec.installPath)) continue;
      const installPath =
        resolveSymlinkTargetSafe(rec.installPath, { rejectProtectedAuth: false }) || rec.installPath;
      // A record that points at or above the plugins root would claim every plugin skill.
      if (isLspInsideOrEqualDir(root, installPath)) continue;
      if (!isLspInsideOrEqualDir(realSkillDir, installPath)) continue;
      const ver = formatPluginVersion(rec.version);
      if (ver) return ver;
    }
  }

  let cur = path.dirname(realSkillDir);
  for (let depth = 0; depth < MAX_SKILL_PLUGIN_PARENT_WALK; depth++) {
    if (!isLspInsideOrEqualDir(cur, root) || normalizeFsPath(cur) === normalizeFsPath(root)) break;
    for (const rel of ['plugin.json', path.join('.claude-plugin', 'plugin.json')]) {
      const ver = formatPluginVersion(readJsonBoundedSafe(path.join(cur, rel), 64 * 1024)?.version);
      if (ver) return ver;
    }
    cur = path.dirname(cur);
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

function resolveSkillFallbackVersion(
  skillDir,
  resolvedRealPath = null,
  gitCache = null,
  disallowedContainers = null,
  plugins = null
) {
  const realSkillDir = resolvedRealPath
    ? path.dirname(resolvedRealPath)
    : resolveSymlinkTargetSafe(skillDir, { rejectProtectedAuth: false }) || skillDir;
  const manifestVer = readSkillManifestVersion(skillDir, realSkillDir);
  if (manifestVer) return manifestVer;
  const pluginVer = readParentPluginVersion(realSkillDir, plugins);
  if (pluginVer) return pluginVer;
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

function readDanglingSymlinkTargetSafe(linkPath, homeDir, physicalParentDir = null) {
  let rawTarget = null;
  try {
    rawTarget = fs.readlinkSync(linkPath);
  } catch {
    return null;
  }
  return formatSymlinkTargetDisplay(rawTarget, homeDir, physicalParentDir || path.dirname(linkPath));
}

/**
 * Returns true if any path segment strictly below `anchorDir` up to and including `targetPath`
 * is a symlink/junction (e.g. `~/.claude -> ~/.agents` or `~/.claude/skills -> ~/.agents/skills`),
 * walking top-down from `anchorDir` so ancestor junctions are checked before descendants,
 * without triggering on OS-level ancestor symlinks above `anchorDir` (such as macOS `/var -> /private/var`).
 */
function hasSymlinkBelowAnchor(anchorDir, targetPath) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  const resolvedTarget = path.resolve(targetPath);
  const hasAnchor = typeof anchorDir === 'string' && anchorDir.trim().length > 0;
  const resolvedAnchor = hasAnchor ? path.resolve(anchorDir) : null;
  const insideAnchor = resolvedAnchor ? isLspInsideOrEqualDir(resolvedTarget, resolvedAnchor) : false;
  if (!insideAnchor) {
    return Boolean(lstatSafe(resolvedTarget)?.isSymbolicLink());
  }
  const rel = path.relative(resolvedAnchor, resolvedTarget);
  if (!rel || rel === '.') return false;
  const parts = rel.split(/[\\/]+/).filter(Boolean);
  let cur = resolvedAnchor;
  for (const seg of parts) {
    cur = path.join(cur, seg);
    if (lstatSafe(cur)?.isSymbolicLink()) return true;
  }
  return false;
}

/** Additive status payload (CLI `--json` and API) skill entry: identity plus lockfile provenance when recorded. */
export function toSkillStatusRecord(sk) {
  const { name, installedVersion, source, commit, sourceType, updatedAt } = sk;
  return {
    name,
    installedVersion: installedVersion || sk.version || null,
    // The lockfile repo is the one `commit` belongs to; frontmatter may name an upstream.
    source: sk.lockSource || source || null,
    ...(commit ? { commit } : {}),
    ...(sourceType ? { sourceType } : {}),
    ...(updatedAt ? { updatedAt } : {}),
  };
}

export function scanSkills(params = {}) {
  const home = params.home || params.homeDir || HOME;
  const localAppData =
    params.localAppData ||
    params.localAppDataDir ||
    (params.home || params.homeDir ? path.join(home, 'AppData', 'Local') : LOCAL_APPDATA);
  const hermesHome =
    params.hermesHome || (IS_WIN ? path.join(localAppData, 'hermes') : path.join(home, '.hermes'));
  const cwd = params.cwd;
  // 3. Skills Inventory across global (~/.agents, ~/.claude, ~/.gemini/antigravity, hermes, codex, cursor, opencode)
  // and workspace (.agents/skills, .claude/skills) roots.
  // Merge by skill name and compute normalized SHA-256 hashes per copy (#81) + version/lock provenance (#82)
  // + accurate symlink/junction & dangling-symlink metadata (#257).
  const workDir = cwd !== undefined ? cwd : process.cwd();
  const hermesAnchor = isLspInsideOrEqualDir(hermesHome, home) ? home : path.dirname(path.resolve(hermesHome));
  const rawSkillRoots = [
    { scope: 'Universal (~/.agents)', dir: path.join(home, '.agents', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Claude (~/.claude)', dir: path.join(home, '.claude', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Antigravity', dir: path.join(home, '.gemini', 'antigravity', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Hermes', dir: path.join(hermesHome, 'skills'), anchor: hermesAnchor, isWorkspace: false },
    // #617: `hm install skill-*` links skills into these harness roots too, so `hm skills` must see them.
    { scope: 'Codex (~/.codex)', dir: path.join(home, '.codex', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'Gemini (~/.gemini)', dir: path.join(home, '.gemini', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'OpenCode (~/.config/opencode/skill)', dir: path.join(home, '.config', 'opencode', 'skill'), anchor: home, isWorkspace: false },
    { scope: 'Cursor (~/.cursor)', dir: path.join(home, '.cursor', 'skills'), anchor: home, isWorkspace: false },
    { scope: 'OpenCode (~/.config/opencode)', dir: path.join(home, '.config', 'opencode', 'skills'), anchor: home, isWorkspace: false },
  ];
  if (typeof workDir === 'string' && workDir.trim() && normalizeFsPath(workDir) !== normalizeFsPath(home)) {
    rawSkillRoots.push(
      { scope: 'Workspace (.agents)', dir: path.join(workDir, '.agents', 'skills'), anchor: workDir, isWorkspace: true },
      { scope: 'Workspace (.claude)', dir: path.join(workDir, '.claude', 'skills'), anchor: workDir, isWorkspace: true }
    );
  }
  for (const dir of installedPluginSkillRoots(home)) {
    rawSkillRoots.push({ scope: 'Claude (plugin)', dir, anchor: home, isWorkspace: false });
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
  const copyMetaByRecord = new WeakMap();
  const skillGitCache = new Map();
  const globalDisallowedSkillGitContainers = buildDisallowedSkillGitContainers(home, skillRoots);
  const workspaceDisallowedSkillGitContainers = buildDisallowedSkillGitContainers(home, []);
  // `installed` is filled on first use so one scan reads installed_plugins.json at most once.
  const claudePlugins = { dir: path.join(home, '.claude', 'plugins'), installed: undefined };
  // `skills.sh` locks its canonical copies in ~/.agents; other agent roots reach them through symlinks.
  const agentsSkillsDir = path.join(home, '.agents', 'skills');
  const physicalHome = resolveSymlinkTargetSafe(home, { rejectProtectedAuth: false }) || home;
  const agentsSkillsReal =
    resolveSymlinkTargetSafe(agentsSkillsDir, { rejectProtectedAuth: false }) || agentsSkillsDir;
  const agentsLockMap = readSkillsLockMap([agentsSkillsDir, path.dirname(agentsSkillsDir)]);

  const ingestSkillRecord = ({
    key,
    entryName,
    meta,
    lockInfo,
    fallbackVersion,
    copyVersion,
    copyHash,
    skillFile,
    skillDir,
    scope,
    copyRecord,
    isAliasedEntry = false,
  }) => {
    copyMetaByRecord.set(copyRecord, { meta, lockInfo, fallbackVersion, copyVersion, isAliasedEntry });
    const normSkillFile = normalizeFsPath(skillFile);
    const normDanglingCanonical = copyRecord.isDanglingSymlink ? normalizeFsPath(copyRecord.realPath) : null;
    if (skillByKey.has(key)) {
      const existing = skillByKey.get(key);
      const alreadyHasPath = existing.paths.some((p) => normalizeFsPath(p) === normSkillFile);
      const existingDanglingIdx = normDanglingCanonical
        ? existing.copyHashes.findIndex(
            (c) => Boolean(c.isDanglingSymlink) && normalizeFsPath(c.realPath) === normDanglingCanonical
          )
        : -1;
      if (!existing.scopes.includes(scope)) existing.scopes.push(scope);
      if (existingDanglingIdx >= 0) {
        // Deduplicate a single broken link reached through an aliased skill root or dir symlink.
        // Prefer the direct (non-aliased) path when both aliased and direct paths reach the same broken entry.
        const prevRec = existing.copyHashes[existingDanglingIdx];
        const prevMeta = copyMetaByRecord.get(prevRec);
        if (prevMeta?.isAliasedEntry && !isAliasedEntry) {
          const prevNorm = normalizeFsPath(prevRec.path);
          existing.copyHashes[existingDanglingIdx] = copyRecord;
          const pIdx = existing.paths.findIndex((p) => normalizeFsPath(p) === prevNorm);
          if (pIdx >= 0) existing.paths[pIdx] = skillFile;
        }
        return;
      }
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
      if (!existing.contentHash && copyHash) {
        existing.contentHash = copyHash;
      }
      return;
    }

    skillByKey.set(key, {
      id: entryName,
      name: meta.name,
      description: meta.description,
      version: meta.version || fallbackVersion || null,
      installedVersion: copyVersion,
      lockSource: lockInfo?.lockSource || null,
      author: meta.author || null,
      source: meta.source || lockInfo?.lockSource || null,
      path: skillFile,
      paths: [skillFile],
      dir: skillDir,
      scopes: [scope],
      contentHash: copyHash,
      copyHashes: [copyRecord],
    });
  };

  for (const root of skillRoots) {
    // Validate root component-by-component BEFORE any descendant lstat/readdir (blocks remote UNC/WSL junctions).
    const rootRes = resolveLocalPathSafe(root.dir, { rejectProtectedAuth: false });
    if (!rootRes.ok || !rootRes.isDirectory || !rootRes.path) continue;
    const rootHasSymlink = hasSymlinkBelowAnchor(root.anchor, root.dir);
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
      const dirIsSymlink = Boolean(entry.isSymbolicLink() || lstatSafe(skillDir)?.isSymbolicLink());
      // Validate skillDir before probing SKILL.md so a directory symlink to a remote SMB/WSL share is never traversed.
      const skillDirRes = resolveLocalPathSafe(skillDir, { rejectProtectedAuth: false });
      if (
        dirIsSymlink &&
        !skillDirRes.ok &&
        (skillDirRes.reason === 'broken-symlink' || skillDirRes.reason === 'loop')
      ) {
        // Resolve relative link targets against the validated physical parent directory (rootRes.path).
        const symlinkTarget = readDanglingSymlinkTargetSafe(skillDir, home, rootRes.path);
        const canonicalEntryPath = path.join(rootRes.path, entry.name);
        const key = entry.name.toLowerCase();
        const lockInfo = rootLockMap.get(key) || null;
        ingestSkillRecord({
          key,
          entryName: entry.name,
          meta: { name: entry.name, description: '', version: null, author: null, source: null },
          lockInfo,
          fallbackVersion: null,
          copyVersion: null,
          copyHash: null,
          skillFile: skillDir,
          skillDir,
          scope: root.scope,
          isAliasedEntry: rootHasSymlink,
          copyRecord: {
            path: skillDir,
            realPath: canonicalEntryPath,
            scope: root.scope,
            hash: null,
            version: null,
            isSymlink: true,
            symlinkTarget,
            isDanglingSymlink: true,
            danglingReason: skillDirRes.reason,
            ...(lockInfo?.installedVersion ? { installedVersion: lockInfo.installedVersion } : {}),
            ...(lockInfo?.lockSource ? { lockSource: lockInfo.lockSource } : {}),
            ...lockInfo?.provenance,
          },
        });
        continue;
      }
      if (!skillDirRes.ok || !skillDirRes.isDirectory) continue;

      const skillFile = path.join(skillDir, 'SKILL.md');
      const physicalSkillFile = path.join(skillDirRes.path, 'SKILL.md');
      const fileIsSymlink = Boolean(lstatSafe(physicalSkillFile)?.isSymbolicLink());
      const resolvedRes = resolveLocalPathSafe(physicalSkillFile, { rejectProtectedAuth: true });
      if (!resolvedRes.ok && resolvedRes.reason !== 'broken-symlink' && resolvedRes.reason !== 'loop') {
        continue;
      }
      const isDanglingSymlink = !resolvedRes.ok && (resolvedRes.reason === 'broken-symlink' || resolvedRes.reason === 'loop');
      const isSymlink = dirIsSymlink || fileIsSymlink || rootHasSymlink || isDanglingSymlink;
      const symlinkTarget = !isSymlink
        ? null
        : isDanglingSymlink
          ? readDanglingSymlinkTargetSafe(physicalSkillFile, home, skillDirRes.path)
          : fileIsSymlink
            ? formatSymlinkTargetDisplay(resolvedRes.path, home)
            : formatSymlinkTargetDisplay(skillDirRes.path, home);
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
      const key = (meta.name || entry.name).toLowerCase();
      let lockInfo = rootLockMap.get(key) || rootLockMap.get(entry.name.toLowerCase()) || null;
      if (!lockInfo && isSymlink && resolvedRealPath && isLspInsideOrEqualDir(resolvedRealPath, agentsSkillsReal)) {
        const targetName = path.basename(path.dirname(resolvedRealPath)).toLowerCase();
        lockInfo = agentsLockMap.get(key) || agentsLockMap.get(targetName) || null;
      }
      const primaryCopyVersion = meta.version || lockInfo?.installedVersion || null;
      const fallbackVersion =
        primaryCopyVersion || isDanglingSymlink
          ? null
          : resolveSkillFallbackVersion(
              skillDir,
              resolvedRealPath,
              skillGitCache,
              rootDisallowedGitContainers,
              claudePlugins
            ) ||
            // Last resort: the locked folder hash identifies the revision when nothing names one.
            (lockInfo?.provenance.skillFolderHash
              ? `#${lockInfo.provenance.skillFolderHash.slice(0, 7)}`
              : null);
      const copyVersion = primaryCopyVersion || fallbackVersion || null;
      let footprint = null;
      if (readRes.ok) {
        const counted = readRes.truncated ? readInstructionFileNoFollowSafe(resolvedRealPath, { countExactLines: true }) : null;
        const lines = counted?.lineCount || countTextLines(readRes.text);
        const fm = inspectSkillFrontmatter(counted?.text || readRes.text, {
          truncatedRead: Boolean(counted?.truncatedRead || readRes.truncated), totalFileLines: lines,
        });
        const realDir = path.dirname(resolvedRealPath);
        const plugin = ['.claude', '.codex'].some((agent) =>
          isLspInsideOrEqualDir(realDir, path.join(physicalHome, agent, 'plugins')));
        const receipt = readJsonBoundedSafe(path.join(realDir, '.hm-catalog.json'), 1024);
        const installedPin = receipt && Object.hasOwn(leanCatalog(), receipt.id) ? leanCatalog()[receipt.id] : null;
        const fromCatalog = installedPin?.name === path.basename(realDir) && installedPin.revision === receipt?.revision;
        const provenance = plugin || /^(plugin|marketplace)$/i.test(lockInfo?.provenance.sourceType || '')
          ? 'marketplace/plugin' : lockInfo ? 'skills.sh'
            : fromCatalog || /^(?:github:|git@|https?:\/\/(?:github|gitlab)\.|[\w.-]+\/[\w.-]+$)/i.test(meta.source || '') || readSkillGitHeadVersion(realDir, skillGitCache, rootDisallowedGitContainers)
              ? 'git repo' : 'user-authored';
        const bytes = readRes.sizeBytes;
        footprint = { lines, bytes, tokens: Math.ceil(bytes / 4), provenance,
          capped: Boolean(counted?.lineCountCapped || (readRes.truncated && counted?.status !== 'ok')),
          bloated: !fm.missingClosing && !fm.truncatedFrontmatter && fm.bodyLines > SKILL_MD_BODY_MAX_LINES };
      }
      const copyRecord = {
        footprint,
        path: skillFile,
        realPath: resolvedRealPath || (isDanglingSymlink ? physicalSkillFile : skillFile),
        scope: root.scope,
        hash: copyHash,
        version: copyVersion,
        isSymlink,
        symlinkTarget,
        isDanglingSymlink,
        ...(isDanglingSymlink ? { danglingReason: resolvedRes.reason } : {}),
        ...(readRes.truncated ? { truncated: true } : {}),
        ...(lockInfo?.installedVersion ? { installedVersion: lockInfo.installedVersion } : {}),
        ...(lockInfo?.lockSource ? { lockSource: lockInfo.lockSource } : {}),
        ...lockInfo?.provenance,
      };

      ingestSkillRecord({
        key,
        entryName: entry.name,
        meta,
        lockInfo,
        fallbackVersion,
        copyVersion,
        copyHash,
        skillFile,
        skillDir,
        scope: root.scope,
        isAliasedEntry: rootHasSymlink || dirIsSymlink,
        copyRecord,
      });
    }
  }

  // Collect referenced canonical targets across ALL skills (including cross-name aliases)
  // so no physical copy referenced by ANY active symlink is offered for duplicate deletion.
  const allValidSymlinks = [];
  for (const sk of skillByKey.values()) {
    for (const c of sk.copyHashes) {
      if (c && c.isSymlink && !c.isDanglingSymlink) {
        allValidSymlinks.push(c);
      }
    }
  }
  const allSymlinkReferencedKeys = buildSymlinkReferencedRealKeySet(allValidSymlinks);

  const skills = [...skillByKey.values()]
    .map((sk) => {
      const validLocations = sk.copyHashes.filter((c) => !c.isDanglingSymlink);
      const danglingLocations = sk.copyHashes.filter((c) => Boolean(c.isDanglingSymlink));
      const rawPhysicalLocations = validLocations.filter((c) => !c.isSymlink);
      const symlinkLocations = validLocations.filter((c) => Boolean(c.isSymlink));
      for (const phys of rawPhysicalLocations) {
        if (isPhysicalSkillCopyReferencedBySymlink(phys, allSymlinkReferencedKeys)) {
          phys.referencedBySymlink = true;
        }
      }
      const physicalLocations = orderSkillPhysicalLocations(rawPhysicalLocations, symlinkLocations);
      const provisionalValid = [...physicalLocations, ...symlinkLocations];
      const removableDupCopies = getRemovableSkillDuplicateCopies({
        copyHashes: provisionalValid,
        paths: provisionalValid.map((c) => c.path),
        scopes: sk.scopes,
      });
      // When no physical copy is safely removable (e.g. all physical copies are referenced by symlinks)
      // and a valid symlink exists, place a symlink at index 1 so TUI `[d]` (`paths[1]`) is refused safely
      // instead of targeting a symlink-referenced physical copy.
      const orderedValidLocations =
        removableDupCopies.length === 0 && physicalLocations.length > 1 && symlinkLocations.length > 0
          ? [physicalLocations[0], ...symlinkLocations, ...physicalLocations.slice(1)]
          : provisionalValid;
      const orderedCopyHashes = [...orderedValidLocations, ...danglingLocations];
      const orderedPaths = orderedCopyHashes.map((c) => c.path);
      const physicalCopies = deduplicatePhysicalCopies(orderedValidLocations);
      const symlinkShared = symlinkLocations.length > 0 && orderedValidLocations.length > physicalCopies.length;
      const duplicateStatus = classifyDuplicateStatus(orderedValidLocations);
      const anyTruncated = orderedValidLocations.some((c) => Boolean(c.truncated));
      const distinctVersions = [];
      const seenVersionKeys = new Set();
      for (const c of physicalCopies) {
        const rawV = typeof c?.version === 'string' && c.version.trim() ? c.version.trim() : null;
        if (!rawV) continue;
        // `@sha` (lockfile) and `git:sha` (checkout) name the same revision.
        const normV = rawV.replace(/^v(?=\d)/i, '').replace(/^git:/i, '@').toLowerCase();
        if (!seenVersionKeys.has(normV)) {
          seenVersionKeys.add(normV);
          distinctVersions.push(rawV);
        }
      }
      const versionMismatch = physicalCopies.length > 1 && distinctVersions.length > 1;
      const copyVersions = versionMismatch ? distinctVersions : [];
      const primaryCopy = orderedValidLocations[0] || orderedCopyHashes[0];
      const primaryEntryMeta = primaryCopy ? copyMetaByRecord.get(primaryCopy) : null;
      const primaryPath = primaryCopy?.path || sk.path;
      const primaryDir = primaryCopy
        ? path.basename(primaryCopy.path) === 'SKILL.md'
          ? path.dirname(primaryCopy.path)
          : primaryCopy.path
        : sk.dir;
      // Never substitute another copy's hash or version/provenance when absent on the selected primary copy.
      const primaryHash = primaryCopy ? (primaryCopy.hash ?? null) : null;
      const primaryDescription = primaryEntryMeta ? primaryEntryMeta.meta?.description || '' : sk.description;
      const primaryVersion = primaryEntryMeta
        ? primaryEntryMeta.meta?.version ||
          (!primaryCopy?.installedVersion ? primaryEntryMeta.fallbackVersion : null) ||
          null
        : sk.version;
      const primaryInstalledVersion = primaryCopy
        ? primaryEntryMeta?.meta?.version ||
          primaryCopy.installedVersion ||
          primaryEntryMeta?.fallbackVersion ||
          primaryCopy.version ||
          null
        : sk.installedVersion;
      const primaryAuthor = primaryEntryMeta ? primaryEntryMeta.meta?.author || null : sk.author;
      const primaryLockSource = primaryCopy ? primaryCopy.lockSource || null : sk.lockSource;
      const primarySource = primaryEntryMeta
        ? primaryEntryMeta.meta?.source || primaryCopy?.lockSource || null
        : sk.source;
      return {
        ...sk,
        footprint: primaryCopy?.footprint || null,
        ...additionalLargeCopies(orderedValidLocations, copyMetaByRecord),
        id: path.basename(primaryDir),
        skillCategory: primaryEntryMeta?.meta?.skillCategory || null,
        description: primaryDescription,
        version: primaryVersion,
        installedVersion: primaryInstalledVersion,
        lockSource: primaryLockSource,
        ...pickLockProvenance(primaryCopy),
        author: primaryAuthor,
        source: primarySource,
        path: primaryPath,
        paths: orderedPaths,
        dir: primaryDir,
        contentHash: primaryHash,
        copyHashes: orderedCopyHashes,
        duplicateStatus,
        duplicate: duplicateStatus === 'identical',
        isIdenticalDuplicate: duplicateStatus === 'identical',
        isOverride: duplicateStatus === 'override',
        symlinkShared,
        physicalLocations,
        symlinkLocations,
        danglingLocations,
        physicalCopyCount: physicalCopies.length,
        symlinkCount: symlinkLocations.length,
        danglingCount: danglingLocations.length,
        hasDanglingSymlink: danglingLocations.length > 0,
        versionMismatch,
        copyVersions,
        ...(anyTruncated ? { truncated: true } : {}),
      };
    })
    .sort((a, b) => a.name.localeCompare(b.name));

  return annotateSkillOverlap(skills, home);
}
