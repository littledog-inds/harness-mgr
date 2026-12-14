// Doctor: skill directory and SKILL.md checks.

import { fixableInstructionLink } from './dangling-links.js';
import { inferSkillHarnessFromScopeOrPath } from './dangling-preview.js';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, realpathSafe } from '../fs-safe.js';
import { formatSymlinkTargetDisplay, resolveLocalPathSafe } from '../ecosystem/shared.js';
import { formatBytes } from '../updater.js';
import { SKILL_MD_BODY_MAX_LINES } from './constants.js';
import { isWithinAnyRoot } from './instruction-imports.js';
import {
  collectBoundedMarkdownAndDanglingSymlinks,
  MAX_RULES_WALK_ENTRIES,
  inspectSkillFrontmatter,
} from './instruction-files.js';

/**
 * Build lexical and canonical roots for Claude Code's managed skill sync cache
 * (`~/.claude/skills/synced/`). Resolves ancestor/root symlinks safely without
 * following a symlink at the `synced` leaf itself.
 *
 * @param {string | null | undefined} homeDir
 * @returns {string[]}
 */
export function buildClaudeSyncedCacheRoots(homeDir) {
  if (typeof homeDir !== 'string' || !homeDir.trim()) return [];
  /** @type {string[]} */
  const roots = [];
  const seen = new Set();
  const addRoot = (candidate) => {
    const norm = normalizeFsPath(candidate);
    if (!norm || seen.has(norm)) return;
    seen.add(norm);
    roots.push(path.resolve(candidate));
  };
  addRoot(path.join(homeDir, '.claude', 'skills', 'synced'));
  const homeRes = resolveLocalPathSafe(homeDir, { rejectProtectedAuth: false });
  if (homeRes.ok && homeRes.isDirectory && homeRes.path) {
    addRoot(path.join(homeRes.path, '.claude', 'skills', 'synced'));
  }
  const claudeSkillsRes = resolveLocalPathSafe(path.join(homeDir, '.claude', 'skills'), {
    rejectProtectedAuth: false,
  });
  if (claudeSkillsRes.ok && claudeSkillsRes.isDirectory && claudeSkillsRes.path) {
    addRoot(path.join(claudeSkillsRes.path, 'synced'));
    if (homeRes.ok && homeRes.isDirectory && homeRes.path && isPathInsideDir(claudeSkillsRes.path, homeRes.path)) {
      const relFromHome = path.relative(homeRes.path, claudeSkillsRes.path);
      if (relFromHome !== '..' && !relFromHome.startsWith(`..${path.sep}`) && !path.isAbsolute(relFromHome)) {
        addRoot(path.join(homeDir, relFromHome, 'synced'));
      }
    }
  }
  return roots;
}

/**
 * Returns true if `targetPath` lies inside Claude Code's managed `~/.claude/skills/synced/` cache.
 *
 * @param {string} targetPath
 * @param {string[]} syncedCacheRoots
 * @param {string} [platform]
 * @returns {boolean}
 */
export function isClaudeSyncedSkillCachePath(targetPath, syncedCacheRoots, platform = process.platform) {
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (!Array.isArray(syncedCacheRoots) || syncedCacheRoots.length === 0) return false;
  return syncedCacheRoots.some((root) => isPathInsideDir(targetPath, root, platform));
}

/**
 * Returns true if `targetPath` or its canonical parent path lies inside Claude Code's
 * managed `~/.claude/skills/synced/` cache (handles Windows 8.3 short paths and aliased roots).
 *
 * @param {string} targetPath
 * @param {string[]} syncedCacheRoots
 * @returns {boolean}
 */
function isSyncedSkillPathOrCanonical(targetPath, syncedCacheRoots) {
  if (isClaudeSyncedSkillCachePath(targetPath, syncedCacheRoots)) return true;
  if (typeof targetPath !== 'string' || !targetPath.trim()) return false;
  if (!Array.isArray(syncedCacheRoots) || syncedCacheRoots.length === 0) return false;
  const parentRes = resolveLocalPathSafe(path.dirname(targetPath), { rejectProtectedAuth: false });
  if (!parentRes.ok || !parentRes.isDirectory || !parentRes.path) return false;
  return isClaudeSyncedSkillCachePath(path.join(parentRes.path, path.basename(targetPath)), syncedCacheRoots);
}

/**
 * Build a per-root `skipDir` predicate that skips Claude Code's synced cache whether
 * `sRoot` is traversed under its lexical path (e.g. Windows 8.3 short path) or canonical path.
 *
 * @param {string} sRoot
 * @param {string} resolvedSRoot
 * @param {string[]} syncedCacheRoots
 * @returns {((name: string, full: string) => boolean) | null}
 */
function makeSkipClaudeSyncedDirForRoot(sRoot, resolvedSRoot, syncedCacheRoots) {
  if (!Array.isArray(syncedCacheRoots) || syncedCacheRoots.length === 0) return null;
  const sRootRes = resolveLocalPathSafe(sRoot, { rejectProtectedAuth: false });
  const canonicalSRoot = sRootRes.ok && sRootRes.isDirectory && sRootRes.path ? sRootRes.path : null;
  return (_name, full) => {
    if (isClaudeSyncedSkillCachePath(full, syncedCacheRoots)) return true;
    if (!canonicalSRoot) return false;
    const rel = path.relative(resolvedSRoot, full);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) return false;
    return isClaudeSyncedSkillCachePath(path.join(canonicalSRoot, rel), syncedCacheRoots);
  };
}

function collectSkillRoots(homeDir, cwd, xdgConfigHome) {
  const skillRoots = [];
  if (homeDir) {
    skillRoots.push(
      path.join(homeDir, '.agents', 'skills'),
      path.join(homeDir, '.claude', 'skills'),
      path.join(homeDir, '.codex', 'skills'),
      path.join(homeDir, '.gemini', 'skills'),
      ...(xdgConfigHome ? [path.join(xdgConfigHome, 'opencode', 'skills')] : []),
      path.join(homeDir, '.config', 'opencode', 'skills')
    );
  }
  if (cwd) {
    skillRoots.push(
      path.join(cwd, '.agents', 'skills'),
      path.join(cwd, '.claude', 'skills'),
      path.join(cwd, '.codex', 'skills'),
      path.join(cwd, '.gemini', 'skills'),
      path.join(cwd, '.opencode', 'skills')
    );
  }
  return skillRoots;
}

export function checkSkillDirectories(c) {
  const {
    opts,
    pushItem,
    homeDir,
    cwd,
    xdgConfigHome,
    readFileCached,
    checkCorruptNul,
    checkCollapsedMarkdown,
    allowedRoots,
  } = c;
  // ── 4b & 5. Skill directories: dangling symlinks, SKILL.md >500 body lines, frontmatter & integrity ──
  const skillRoots = collectSkillRoots(homeDir, cwd, xdgConfigHome);
  const claudeSyncedRoots = buildClaudeSyncedCacheRoots(homeDir);

  const discoveredSkillFiles = [];
  const seenSkillRoot = new Set();
  for (const sRoot of skillRoots) {
    const resolvedSRoot = path.resolve(sRoot);
    const normRoot = normalizeFsPath(resolvedSRoot);
    if (!normRoot || seenSkillRoot.has(normRoot)) continue;
    seenSkillRoot.add(normRoot);

    const skipClaudeSyncedDir = makeSkipClaudeSyncedDirForRoot(sRoot, resolvedSRoot, claudeSyncedRoots);

    const { files: skillMds, danglingSymlinks } = collectBoundedMarkdownAndDanglingSymlinks(sRoot, {
      maxDepth: 3,
      maxEntries: MAX_RULES_WALK_ENTRIES,
      fileMatcher: (name) => name === 'SKILL.md',
      skipDir: skipClaudeSyncedDir,
    });
    discoveredSkillFiles.push(...skillMds);

    for (const ds of danglingSymlinks) {
      const realParent = realpathSafe(path.dirname(ds.filePath));
      const canonicalLinkPath = realParent ? path.join(realParent, path.basename(ds.filePath)) : ds.filePath;
      const normLink = normalizeFsPath(canonicalLinkPath);
      let rawLinkTarget = null;
      try {
        rawLinkTarget = fs.readlinkSync(ds.filePath);
      } catch {
        rawLinkTarget = null;
      }
      const displayTarget = rawLinkTarget
        ? formatSymlinkTargetDisplay(rawLinkTarget, homeDir, path.dirname(ds.filePath))
        : null;
      const isLoop = ds.reason === 'loop';
      const targetNote = displayTarget
        ? isLoop
          ? ` (cycles via ${displayTarget})`
          : ` (points to missing target ${displayTarget})`
        : isLoop
          ? ''
          : ' (target does not exist)';
      const detail = isLoop
        ? `${ds.filePath} is a circular symlink loop or exceeds max symlink depth${targetNote}. Break the symlink cycle or replace it with a valid target.`
        : `${ds.filePath} is a dangling skill symlink${targetNote}. Remove the broken symlink or recreate/relink its target.`;
      pushItem({
        key: `instruction-hygiene:dangling-symlink:${normLink}`,
        kind: 'instruction-hygiene',
        severity: 'error',
        title: `Dangling skill symlink: ${ds.name}`,
        subtitle: isLoop ? 'symlink loop' : 'broken symlink',
        detail,
        harness: inferSkillHarnessFromScopeOrPath(null, ds.filePath),
        path: ds.filePath,
        symlinkTarget: displayTarget,
        danglingInstructionLink: !isLoop && fixableInstructionLink(ds.filePath, { cwd, homeDir }),
        sizeBytes: 0,
        actions: ['preview', 'open-config'],
      });
    }
  }

  // Also include any regular SKILL.md paths reported by ecosystem scan (if inside allowed roots)
  for (const sk of Array.isArray(opts.ecosystem?.skills) ? opts.ecosystem.skills : []) {
    const skPaths = Array.isArray(sk?.paths) ? sk.paths : sk?.path ? [sk.path] : [];
    for (const p of skPaths) {
      if (typeof p === 'string' && path.basename(p) === 'SKILL.md' && isWithinAnyRoot(p, allowedRoots)) {
        discoveredSkillFiles.push(p);
      }
    }
  }

  const seenSkillFile = new Set();
  for (const skillPath of discoveredSkillFiles) {
    if (isSyncedSkillPathOrCanonical(skillPath, claudeSyncedRoots)) continue;
    const normSkill = normalizeFsPath(skillPath);
    if (!normSkill || seenSkillFile.has(normSkill)) continue;
    seenSkillFile.add(normSkill);

    // Do NOT apply Claude's 4 MiB skip cap to SKILL.md; stream exact line counts up to 4 MiB (cache: false)
    const readRes = readFileCached(skillPath, null, { cache: false, countExactLines: true });
    if (readRes.status !== 'ok') continue;
    if (checkCorruptNul(skillPath, readRes, null)) continue;
    checkCollapsedMarkdown(skillPath, readRes, null);

    const skillDirName = path.basename(path.dirname(skillPath)) || 'skill';
    const fm = inspectSkillFrontmatter(readRes.text, {
      truncatedRead: readRes.truncatedRead,
      totalFileLines: readRes.lineCount,
    });

    if (fm.hasBomBeforeFrontmatter) {
      pushItem({
        key: `instruction-hygiene:skill-bom:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `SKILL.md has UTF-8 BOM before frontmatter (${skillDirName})`,
        subtitle: 'UTF-8 BOM',
        detail: `${skillPath} starts with a UTF-8 BOM (\\uFEFF) before the opening --- YAML frontmatter delimiter. Strict frontmatter parsers fail to recognize BOM-prefixed headers. Re-save as UTF-8 without BOM.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    }

    if (fm.truncatedFrontmatter) {
      pushItem({
        key: `instruction-hygiene:skill-truncated-fm:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'info',
        title: `SKILL.md frontmatter exceeds 512 KiB inspection cap (${skillDirName})`,
        subtitle: 'scan capped',
        detail: `${skillPath} opens YAML frontmatter with ---, but no closing --- appeared within the 512 KiB bounded inspection window (file is ${formatBytes(readRes.sizeBytes)}). Verify frontmatter closes cleanly.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['open-config'],
      });
    } else if (fm.missingClosing) {
      pushItem({
        key: `instruction-hygiene:skill-unclosed-fm:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `SKILL.md frontmatter missing closing --- (${skillDirName})`,
        subtitle: 'unclosed frontmatter',
        detail: `${skillPath} opens YAML frontmatter with --- but has no closing --- delimiter. Harnesses will fail to parse skill metadata and instructions.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    } else if (fm.missingKeys.length > 0) {
      const missingList = fm.missingKeys.join(', ');
      pushItem({
        key: `instruction-hygiene:skill-missing-keys:${normSkill}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `SKILL.md missing required frontmatter key(s): ${missingList} (${skillDirName})`,
        subtitle: `missing ${missingList}`,
        detail: `${skillPath} ${fm.missingFrontmatter ? 'lacks YAML frontmatter and is' : 'is'} missing required agentskills.io frontmatter key(s): ${missingList}. Add valid --- frontmatter with both name and description.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    }

    if (!fm.missingClosing && !fm.truncatedFrontmatter && fm.bodyLines > SKILL_MD_BODY_MAX_LINES) {
      const lineCountStr = readRes.lineCountCapped ? `${fm.bodyLines}+ body lines` : `${fm.bodyLines} body lines`;
      const capSuffix = readRes.lineCountCapped ? ' (line count capped at 4 MiB scan limit)' : '';
      pushItem({
        key: `instruction-size:skill-body-lines:${normSkill}`,
        kind: 'instruction-size',
        severity: 'warn',
        title: `SKILL.md body exceeds ${SKILL_MD_BODY_MAX_LINES} lines (${skillDirName})`,
        subtitle: lineCountStr,
        detail: `${skillPath} has ${lineCountStr}${capSuffix} after YAML frontmatter (exceeding the agentskills.io guideline of <= ${SKILL_MD_BODY_MAX_LINES} lines). Keep SKILL.md concise and move deep reference material into supporting files.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['preview', 'open-config'],
      });
    } else if (!fm.missingClosing && !fm.truncatedFrontmatter && readRes.lineCountCapped) {
      pushItem({
        key: `instruction-size:skill-scan-capped:${normSkill}`,
        kind: 'instruction-size',
        severity: 'info',
        title: `SKILL.md line count scan capped (${skillDirName})`,
        subtitle: `${fm.bodyLines}+ lines (scan capped)`,
        detail: `${skillPath} (${formatBytes(readRes.sizeBytes)}) exceeds the 4 MiB streaming line-count scan cap (${fm.bodyLines}+ body lines scanned). Review file length manually against the 500-line agentskills.io guideline.`,
        harness: null,
        path: skillPath,
        sizeBytes: readRes.sizeBytes,
        actions: ['open-config'],
      });
    }
  }
}
