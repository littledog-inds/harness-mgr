import { knowledgeLimit } from './knowledge.js';
// Doctor: skill directory and SKILL.md checks.

import { fixableInstructionLink } from './dangling-links.js';
import { inferSkillHarnessFromScopeOrPath } from './dangling-preview.js';
import { largeInstallations } from '../skill-overlap.js';
import fs from 'node:fs';
import path from 'node:path';
import { IS_WIN, normalizeFsPath } from '../platform.js';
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

const MAX_LINKED_SCOPES_DETAIL = 6;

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

/**
 * @param {string | null | undefined} homeDir
 * @param {string | null | undefined} cwd
 * @param {string | null | undefined} xdgConfigHome
 * @returns {string[]}
 */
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

/**
 * @param {string[]} allowedRoots
 * @param {string | null | undefined} xdgConfigHome
 * @returns {string[]}
 */
function buildSkillAllowedRoots(allowedRoots, xdgConfigHome) {
  const roots = Array.isArray(allowedRoots) ? [...allowedRoots] : [];
  if (xdgConfigHome) {
    const resolvedXdg = path.resolve(xdgConfigHome);
    roots.push(resolvedXdg);
    const realXdg = realpathSafe(xdgConfigHome);
    if (realXdg && normalizeFsPath(realXdg) !== normalizeFsPath(resolvedXdg)) {
      roots.push(realXdg);
    }
  }
  return roots;
}

/**
 * Collect lexical -> canonical pairs for roots whose lexical path differs from
 * their native realpath (e.g. Windows 8.3 short paths like `RUNNER~1` or macOS
 * `/var` -> `/private/var`), so non-symlinked skills inside those roots are not
 * misclassified as symlink aliases.
 *
 * @param {Array<string | null | undefined>} roots
 * @returns {Array<{ lexical: string, canonical: string }>}
 */
function buildRootAliasPairs(roots) {
  /** @type {Array<{ lexical: string, canonical: string }>} */
  const pairs = [];
  const seen = new Set();
  for (const r of roots) {
    if (typeof r !== 'string' || !r.trim()) continue;
    const lexical = path.resolve(r);
    const normLexical = normalizeFsPath(lexical);
    if (!normLexical || seen.has(normLexical)) continue;
    seen.add(normLexical);
    const canonical = realpathSafe(lexical);
    const normCanonical = canonical ? normalizeFsPath(canonical) : null;
    if (canonical && normCanonical && normCanonical !== normLexical) {
      pairs.push({ lexical, canonical });
    }
  }
  return pairs;
}

/**
 * Returns true if `skillPath` points to the exact same relative path under a
 * lexical root alias (such as a Windows 8.3 short path or symlinked temp/home
 * root) without traversing any symlink inside that root.
 *
 * @param {string} skillPath
 * @param {string} normCanonical
 * @param {Array<{ lexical: string, canonical: string }>} rootAliasPairs
 * @returns {boolean}
 */
function isSameSkillPathViaRootAlias(skillPath, normCanonical, rootAliasPairs) {
  if (rootAliasPairs.length === 0) return false;
  const resolvedSkill = path.resolve(skillPath);
  for (const { lexical, canonical } of rootAliasPairs) {
    if (!isPathInsideDir(resolvedSkill, lexical)) continue;
    const rel = path.relative(lexical, resolvedSkill);
    if (rel === '..' || rel.startsWith(`..${path.sep}`) || path.isAbsolute(rel)) continue;
    if (normalizeFsPath(path.join(canonical, rel)) === normCanonical) {
      return true;
    }
  }
  return false;
}

/**
 * Safely resolve a SKILL.md path to its canonical on-disk realpath within `allowedRoots`.
 *
 * @param {string} skillPath
 * @param {string[]} allowedRoots
 * @returns {{ canonicalPath: string, normCanonical: string } | null}
 */
function resolveCanonicalSkillFile(skillPath, allowedRoots) {
  if (typeof skillPath !== 'string' || !skillPath.trim()) return null;
  const res = resolveLocalPathSafe(skillPath, { rejectProtectedAuth: true });
  if (!res.ok || !res.isFile || !res.path) return null;
  let canonicalPath = res.path;
  const nativeReal = realpathSafe(canonicalPath);
  if (nativeReal && nativeReal !== canonicalPath) {
    const nativeRes = resolveLocalPathSafe(nativeReal, { rejectProtectedAuth: true });
    if (nativeRes.ok && nativeRes.isFile && nativeRes.path) {
      canonicalPath = nativeRes.path;
    }
  }
  if (allowedRoots.length > 0 && !isWithinAnyRoot(canonicalPath, allowedRoots)) {
    return null;
  }
  const normCanonical = normalizeFsPath(canonicalPath);
  if (!normCanonical) return null;
  return { canonicalPath, normCanonical };
}

/**
 * Deduplicate discovered SKILL.md paths by canonical realpath while tracking
 * distinct linked skill directories pointing to the same canonical file.
 *
 * @param {string[]} discoveredSkillFiles
 * @param {string[]} allowedRoots
 * @param {string | null} homeDir
 * @param {string[]} claudeSyncedRoots
 * @param {Array<{ lexical: string, canonical: string }>} rootAliasPairs
 * @returns {Array<{ canonicalPath: string, normCanonical: string, linkedAliases: string[] }>}
 */
function deduplicateSkillFilesByRealpath(
  discoveredSkillFiles,
  allowedRoots,
  homeDir,
  claudeSyncedRoots,
  rootAliasPairs
) {
  /** @type {Map<string, { canonicalPath: string, normCanonical: string, canonicalDirKey: string, linkedAliases: string[], seenAliases: Set<string> }>} */
  const byCanonical = new Map();
  const normAlias = (display) => (IS_WIN ? display.replace(/\\/g, '/').toLowerCase() : display);

  for (const skillPath of discoveredSkillFiles) {
    if (isSyncedSkillPathOrCanonical(skillPath, claudeSyncedRoots)) continue;
    const resolved = resolveCanonicalSkillFile(skillPath, allowedRoots);
    if (!resolved) continue;
    const { canonicalPath, normCanonical } = resolved;
    if (isClaudeSyncedSkillCachePath(canonicalPath, claudeSyncedRoots)) continue;
    let entry = byCanonical.get(normCanonical);
    if (!entry) {
      const canonicalDirDisplay = formatSymlinkTargetDisplay(path.dirname(canonicalPath), homeDir);
      entry = {
        canonicalPath,
        normCanonical,
        canonicalDirKey: canonicalDirDisplay ? normAlias(canonicalDirDisplay) : '',
        linkedAliases: [],
        seenAliases: new Set(),
      };
      byCanonical.set(normCanonical, entry);
    }
    const normRaw = normalizeFsPath(skillPath);
    if (normRaw && normRaw !== normCanonical && !isSameSkillPathViaRootAlias(skillPath, normCanonical, rootAliasPairs)) {
      const aliasDisplay = formatSymlinkTargetDisplay(path.dirname(skillPath), homeDir);
      const aliasKey = aliasDisplay ? normAlias(aliasDisplay) : '';
      if (aliasDisplay && aliasKey && aliasKey !== entry.canonicalDirKey && !entry.seenAliases.has(aliasKey)) {
        entry.seenAliases.add(aliasKey);
        entry.linkedAliases.push(aliasDisplay);
      }
    }
  }

  return [...byCanonical.values()].map(({ canonicalPath, normCanonical, linkedAliases }) => ({
    canonicalPath,
    normCanonical,
    linkedAliases,
  }));
}

/**
 * @param {string[]} linkedAliases
 * @returns {string}
 */
function formatLinkedScopesSuffix(linkedAliases) {
  if (!Array.isArray(linkedAliases) || linkedAliases.length === 0) return '';
  const shown = linkedAliases.slice(0, MAX_LINKED_SCOPES_DETAIL);
  const extra = linkedAliases.length - shown.length;
  const tail = extra > 0 ? `, +${extra} more` : '';
  return ` Also linked from: ${shown.join(', ')}${tail}.`;
}

function inspectCanonicalSkillFile(entry, c, skillAllowedRoots, reported) {
  const { pushItem, readFileCached, checkCorruptNul, checkCollapsedMarkdown } = c;
  const { canonicalPath, normCanonical, linkedAliases } = entry;

  // Do NOT apply Claude's 4 MiB skip cap to SKILL.md; stream exact line counts up to 4 MiB (cache: false)
  const readRes = readFileCached(canonicalPath, null, {
    cache: false,
    countExactLines: true,
    allowedRoots: skillAllowedRoots,
  });
  if (readRes.status !== 'ok') return;
  if (checkCorruptNul(canonicalPath, readRes, null)) return;
  checkCollapsedMarkdown(canonicalPath, readRes, null);

  const warnLines = knowledgeLimit('skillBodyLines', inferSkillHarnessFromScopeOrPath(null, canonicalPath), SKILL_MD_BODY_MAX_LINES);
  const guide = warnLines === SKILL_MD_BODY_MAX_LINES ? 'agentskills.io guideline' : 'configured guideline';
  const skillDirName = path.basename(path.dirname(canonicalPath)) || 'skill';
  const linkedSuffix = formatLinkedScopesSuffix(linkedAliases);
  const fm = inspectSkillFrontmatter(readRes.text, {
    truncatedRead: readRes.truncatedRead,
    totalFileLines: readRes.lineCount,
  });

  if (fm.hasBomBeforeFrontmatter) {
    pushItem({
      key: `instruction-hygiene:skill-bom:${normCanonical}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `SKILL.md has UTF-8 BOM before frontmatter (${skillDirName})`,
      subtitle: 'UTF-8 BOM',
      detail: `${canonicalPath} starts with a UTF-8 BOM (\\uFEFF) before the opening --- YAML frontmatter delimiter. Strict frontmatter parsers fail to recognize BOM-prefixed headers. Re-save as UTF-8 without BOM.${linkedSuffix}`,
      harness: null,
      path: canonicalPath,
      sizeBytes: readRes.sizeBytes,
      actions: ['preview', 'open-config'],
    });
  }

  if (fm.truncatedFrontmatter) {
    pushItem({
      key: `instruction-hygiene:skill-truncated-fm:${normCanonical}`,
      kind: 'instruction-hygiene',
      severity: 'info',
      title: `SKILL.md frontmatter exceeds 512 KiB inspection cap (${skillDirName})`,
      subtitle: 'scan capped',
      detail: `${canonicalPath} opens YAML frontmatter with ---, but no closing --- appeared within the 512 KiB bounded inspection window (file is ${formatBytes(readRes.sizeBytes)}). Verify frontmatter closes cleanly.${linkedSuffix}`,
      harness: null,
      path: canonicalPath,
      sizeBytes: readRes.sizeBytes,
      actions: ['open-config'],
    });
  } else if (fm.missingClosing) {
    pushItem({
      key: `instruction-hygiene:skill-unclosed-fm:${normCanonical}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `SKILL.md frontmatter missing closing --- (${skillDirName})`,
      subtitle: 'unclosed frontmatter',
      detail: `${canonicalPath} opens YAML frontmatter with --- but has no closing --- delimiter. Harnesses will fail to parse skill metadata and instructions.${linkedSuffix}`,
      harness: null,
      path: canonicalPath,
      sizeBytes: readRes.sizeBytes,
      actions: ['preview', 'open-config'],
    });
  } else if (fm.missingKeys.length > 0) {
    const missingList = fm.missingKeys.join(', ');
    pushItem({
      key: `instruction-hygiene:skill-missing-keys:${normCanonical}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `SKILL.md missing required frontmatter key(s): ${missingList} (${skillDirName})`,
      subtitle: `missing ${missingList}`,
      detail: `${canonicalPath} ${fm.missingFrontmatter ? 'lacks YAML frontmatter and is' : 'is'} missing required agentskills.io frontmatter key(s): ${missingList}. Add valid --- frontmatter with both name and description.${linkedSuffix}`,
      harness: null,
      path: canonicalPath,
      sizeBytes: readRes.sizeBytes,
      actions: ['preview', 'open-config'],
    });
  }

  if (!fm.missingClosing && !fm.truncatedFrontmatter && fm.bodyLines > warnLines) {
    if (reported?.has(normCanonical)) return;
    const lineCountStr = readRes.lineCountCapped ? `${fm.bodyLines}+ body lines` : `${fm.bodyLines} body lines`;
    const capSuffix = readRes.lineCountCapped ? ' (line count capped at 4 MiB scan limit)' : '';
    pushItem({
      key: `instruction-size:skill-body-lines:${normCanonical}`,
      kind: 'instruction-size',
      severity: 'warn',
      title: `SKILL.md body exceeds ${warnLines} lines (${skillDirName})`,
      subtitle: lineCountStr,
      detail: `${canonicalPath} has ${lineCountStr}${capSuffix} after YAML frontmatter (exceeding the ${guide} of <= ${warnLines} lines). Keep SKILL.md concise and move deep reference material into supporting files.${linkedSuffix}`,
      harness: null,
      path: canonicalPath,
      sizeBytes: readRes.sizeBytes,
      actions: ['preview', 'open-config'],
    });
  } else if (!fm.missingClosing && !fm.truncatedFrontmatter && readRes.lineCountCapped) {
    pushItem({
      key: `instruction-size:skill-scan-capped:${normCanonical}`,
      kind: 'instruction-size',
      severity: 'info',
      title: `SKILL.md line count scan capped (${skillDirName})`,
      subtitle: `${fm.bodyLines}+ lines (scan capped)`,
      detail: `${canonicalPath} (${formatBytes(readRes.sizeBytes)}) exceeds the 4 MiB streaming line-count scan cap (${fm.bodyLines}+ body lines scanned). Review file length manually against the ${warnLines}-line ${guide}.${linkedSuffix}`,
      harness: null,
      path: canonicalPath,
      sizeBytes: readRes.sizeBytes,
      actions: ['open-config'],
    });
  }
}

export function checkSkillDirectories(c) {
  const {
    opts,
    pushItem,
    homeDir,
    cwd,
    xdgConfigHome,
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

  const skillAllowedRoots = buildSkillAllowedRoots(allowedRoots, xdgConfigHome);
  const reported = collectScannedSkillPaths(opts.ecosystem?.skills, skillAllowedRoots, discoveredSkillFiles);

  const rootAliasPairs = buildRootAliasPairs([homeDir, cwd, xdgConfigHome]);
  const canonicalSkillEntries = deduplicateSkillFilesByRealpath(
    discoveredSkillFiles,
    skillAllowedRoots,
    homeDir,
    claudeSyncedRoots,
    rootAliasPairs
  );
  for (const entry of canonicalSkillEntries) {
    inspectCanonicalSkillFile(entry, c, skillAllowedRoots, reported);
  }
}

function collectScannedSkillPaths(skills, allowedRoots, discoveredSkillFiles) {
  // Also include any regular SKILL.md paths reported by ecosystem scan (if inside allowed roots)
  const reported = new Set();
  for (const sk of Array.isArray(skills) ? skills : []) {
    for (const copy of largeInstallations(sk)) reported.add(normalizeFsPath(copy.copyHashes[0].realPath));
    const skPaths = Array.isArray(sk?.paths) ? sk.paths : sk?.path ? [sk.path] : [];
    for (const p of skPaths) {
      if (typeof p === 'string' && path.basename(p) === 'SKILL.md' && isWithinAnyRoot(p, allowedRoots)) {
        discoveredSkillFiles.push(p);
      }
    }
  }
  return reported;
}
