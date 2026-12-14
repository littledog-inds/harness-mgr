// Doctor: skill directory and SKILL.md checks.

import { fixableInstructionLink } from './dangling-links.js';
import { inferSkillHarnessFromScopeOrPath } from './dangling-preview.js';
import fs from 'node:fs';
import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { realpathSafe } from '../fs-safe.js';
import { formatSymlinkTargetDisplay } from '../ecosystem/shared.js';
import { formatBytes } from '../updater.js';
import { SKILL_MD_BODY_MAX_LINES } from './constants.js';
import { isWithinAnyRoot } from './instruction-imports.js';
import {
  collectBoundedMarkdownAndDanglingSymlinks,
  MAX_RULES_WALK_ENTRIES,
  inspectSkillFrontmatter,
} from './instruction-files.js';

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

  const discoveredSkillFiles = [];
  const seenSkillRoot = new Set();
  for (const sRoot of skillRoots) {
    const normRoot = normalizeFsPath(path.resolve(sRoot));
    if (!normRoot || seenSkillRoot.has(normRoot)) continue;
    seenSkillRoot.add(normRoot);

    const { files: skillMds, danglingSymlinks } = collectBoundedMarkdownAndDanglingSymlinks(sRoot, {
      maxDepth: 3,
      maxEntries: MAX_RULES_WALK_ENTRIES,
      fileMatcher: (name) => name === 'SKILL.md',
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
