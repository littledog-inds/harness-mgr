// Project instruction file hygiene, startup budget, duplicate paragraphs, and sibling drift checks.

import path from 'node:path';
import { normalizeFsPath } from '../platform.js';
import { isPathInsideDir, lstatSafe } from '../fs-safe.js';
import {
  auditRulesBudget,
  collectBoundedRuleDirFiles,
  countRuleLines,
  extractMarkdownAtImports,
  parseMdcFrontmatter,
} from '../ecosystem/rules.js';
import { buildDuplicateParagraphFinding } from '../doctor/duplicate-paragraph.js';
import { startupBudgetFindings } from '../doctor/skill-budget.js';
import { collectWorkspaceSkills } from '../ecosystem/skill-tiers.js';
import { computeSkillContextBudget } from '../ecosystem/skill-budget.js';
import {
  CLAUDE_MD_MAX_BYTES,
  hashKeyToken,
  readRepoFileSafe,
  toPosixRelPath,
} from './shared.js';
import { scanTextForHardcodedSecrets } from './secrets.js';
import { repoClaudeSettingsReadAgents } from './claude-settings.js';
import { checkImportsRecursive, createImportTraversalState } from './imports.js';

const SIBLING_KEEP_SET = new Set(['AGENTS.md', 'CLAUDE.md', 'GEMINI.md']);

/**
 * Detect collapsed single-line Markdown (>300 bytes on 1 line with headings/bullets).
 *
 * @param {string} text
 * @param {number} sizeBytes
 * @returns {boolean}
 */
function isCollapsedSingleLineMd(text, sizeBytes) {
  if (!text || sizeBytes <= 300) return false;
  if (countRuleLines(text) !== 1) return false;
  return /(?:^|\s)#{1,6}\s+\S/.test(text) && /\s-\s+\S/.test(text);
}

/**
 * Collect the bounded repo-confined instruction file inventory for a project audit.
 *
 * @param {string} absCwd
 * @param {string} absContainmentRoot
 * @param {string[]} containmentRoots
 * @param {ReturnType<typeof auditRulesBudget>} budget
 * @returns {Array<{ absPath: string, relPath: string, harness: string, format: string, checkImports?: boolean }>}
 */
function collectInstructionTargets(absCwd, absContainmentRoot, containmentRoots, budget) {
  /** @type {Array<{ absPath: string, relPath: string, harness: string, format: string, checkImports?: boolean }>} */
  const instructionTargets = [
    { absPath: path.join(absCwd, 'AGENTS.md'), relPath: 'AGENTS.md', harness: 'codex', format: 'agents-md' },
    { absPath: path.join(absCwd, 'AGENTS.override.md'), relPath: 'AGENTS.override.md', harness: 'codex', format: 'agents-md' },
    { absPath: path.join(absCwd, 'CLAUDE.md'), relPath: 'CLAUDE.md', harness: 'claude', format: 'claude-md', checkImports: true },
    { absPath: path.join(absCwd, '.claude', 'CLAUDE.md'), relPath: '.claude/CLAUDE.md', harness: 'claude', format: 'claude-md', checkImports: true },
    { absPath: path.join(absCwd, 'CLAUDE.local.md'), relPath: 'CLAUDE.local.md', harness: 'claude', format: 'local-md', checkImports: true },
    { absPath: path.join(absCwd, 'AGENTS.local.md'), relPath: 'AGENTS.local.md', harness: 'codex', format: 'local-md' },
    { absPath: path.join(absCwd, 'GEMINI.md'), relPath: 'GEMINI.md', harness: 'gemini', format: 'gemini-md', checkImports: true },
    { absPath: path.join(absCwd, 'GEMINI.local.md'), relPath: 'GEMINI.local.md', harness: 'gemini', format: 'local-md', checkImports: true },
    { absPath: path.join(absCwd, '.cursorrules'), relPath: '.cursorrules', harness: 'cursor', format: 'cursorrules' },
    { absPath: path.join(absCwd, '.github', 'copilot-instructions.md'), relPath: '.github/copilot-instructions.md', harness: 'copilot', format: 'copilot-instructions' },
    { absPath: path.join(absCwd, '.windsurfrules'), relPath: '.windsurfrules', harness: 'windsurf', format: 'windsurfrules' },
  ];

  for (const item of collectBoundedRuleDirFiles(path.join(absCwd, '.cursor', 'rules'), /\.mdc$/i, { allowedRoots: containmentRoots })) {
    instructionTargets.push({
      absPath: item.absPath,
      relPath: `.cursor/rules/${item.relPosix}`,
      harness: 'cursor',
      format: 'cursor-mdc',
    });
  }
  for (const item of collectBoundedRuleDirFiles(path.join(absCwd, '.claude', 'rules'), /\.md$/i, { allowedRoots: containmentRoots })) {
    instructionTargets.push({
      absPath: item.absPath,
      relPath: `.claude/rules/${item.relPosix}`,
      harness: 'claude',
      format: 'claude-rule',
      checkImports: true,
    });
  }

  const clineAbs = path.join(absCwd, '.clinerules');
  const clineSt = lstatSafe(clineAbs);
  if (clineSt && clineSt.isFile()) {
    instructionTargets.push({ absPath: clineAbs, relPath: '.clinerules', harness: 'cline', format: 'clinerules' });
  } else if (clineSt && !clineSt.isSymbolicLink() && clineSt.isDirectory()) {
    for (const item of collectBoundedRuleDirFiles(clineAbs, /\.md$/i, { allowedRoots: containmentRoots })) {
      instructionTargets.push({
        absPath: item.absPath,
        relPath: `.clinerules/${item.relPosix}`,
        harness: 'cline',
        format: 'clinerules-dir',
      });
    }
  }

  // Also include any repo-contained ancestor startup files discovered by `auditRulesBudget` (e.g. parent AGENTS.md for `--cwd packages/app`)
  const targetPathSet = new Set(instructionTargets.map((t) => normalizeFsPath(t.absPath)));
  for (const h of budget.harnesses) {
    for (const bf of h.files) {
      if (bf.scope !== 'ancestor') continue;
      const normBf = normalizeFsPath(bf.path);
      if (!normBf || targetPathSet.has(normBf)) continue;
      if (!containmentRoots.some((r) => isPathInsideDir(bf.path, r))) continue;
      targetPathSet.add(normBf);
      instructionTargets.push({
        absPath: bf.path,
        relPath: toPosixRelPath(bf.path, absContainmentRoot),
        harness: h.harnessId,
        format: bf.format || 'agents-md',
        checkImports: h.harnessId === 'claude' || h.harnessId === 'gemini',
      });
    }
  }

  return instructionTargets;
}

/**
 * Audit a single instruction file for escape/unreadable/oversized/NUL/collapsed/frontmatter/secrets/@imports.
 *
 * @param {{ absPath: string, relPath: string, harness: string, format: string, checkImports?: boolean }} target
 * @param {{
 *   absCwd: string,
 *   containmentRoots: string[],
 *   siblingInstructionMap: Map<string, ReturnType<typeof readRepoFileSafe>>,
 *   claudeReachableCanon: Set<string>,
 *   geminiReachableCanon: Set<string>,
 *   pushItem: (item: any) => void,
 * }} ctx
 * @param {ReturnType<typeof createImportTraversalState>} importState
 * @returns {boolean} True if the file existed (counted toward `filesChecked`).
 */
function checkSingleInstructionFile(target, ctx, importState) {
  const { absCwd, containmentRoots, siblingInstructionMap, claudeReachableCanon, geminiReachableCanon, pushItem } = ctx;
  const res = readRepoFileSafe(target.absPath, containmentRoots, CLAUDE_MD_MAX_BYTES);
  if (res.status === 'absent') return false;
  if (SIBLING_KEEP_SET.has(target.relPath)) {
    siblingInstructionMap.set(target.relPath, res);
  }

  if (res.status === 'escape') {
    pushItem({
      key: `instruction-hygiene:escape:${hashKeyToken(normalizeFsPath(target.absPath))}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `Instruction file resolves outside repository: ${target.relPath}`,
      subtitle: 'symlink escape',
      detail: `${target.relPath} resolves outside the repository boundary or targets a protected path and was not read.`,
      harness: target.harness,
      path: target.absPath,
      relPath: target.relPath,
      line: 1,
      sizeBytes: 0,
    });
    return true;
  }

  if (res.status === 'unreadable') {
    pushItem({
      key: `instruction-hygiene:unreadable:${hashKeyToken(normalizeFsPath(target.absPath))}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Unable to read instruction file: ${target.relPath}`,
      subtitle: 'unreadable',
      detail: `${target.relPath} exists but could not be opened for reading; check file permissions.`,
      harness: target.harness,
      path: target.absPath,
      relPath: target.relPath,
      line: 1,
      sizeBytes: 0,
    });
    return true;
  }

  if (res.status === 'oversized') {
    pushItem({
      key: `instruction-size:oversized:${hashKeyToken(normalizeFsPath(target.absPath))}`,
      kind: 'instruction-size',
      severity: 'error',
      title: `Oversized instruction file (>4 MiB): ${target.relPath}`,
      subtitle: `${res.sizeBytes} bytes`,
      detail: `${target.relPath} exceeds 4 MiB (${res.sizeBytes} bytes) and will be skipped or truncated by coding harnesses.`,
      harness: target.harness,
      path: target.absPath,
      relPath: target.relPath,
      line: 1,
      sizeBytes: res.sizeBytes,
    });
    return true;
  }

  if (res.hasNul) {
    pushItem({
      key: `instruction-hygiene:nul:${hashKeyToken(normalizeFsPath(target.absPath))}`,
      kind: 'instruction-hygiene',
      severity: 'error',
      title: `Corrupt instruction file (NUL bytes): ${target.relPath}`,
      subtitle: 'NUL bytes (0x00)',
      detail: `${target.relPath} contains NUL (0x00) bytes and may be binary or corrupted.`,
      harness: target.harness,
      path: target.absPath,
      relPath: target.relPath,
      line: 1,
      sizeBytes: res.sizeBytes,
    });
    return true;
  }

  if (isCollapsedSingleLineMd(res.text, res.sizeBytes)) {
    pushItem({
      key: `instruction-hygiene:collapsed:${hashKeyToken(normalizeFsPath(target.absPath))}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Collapsed single-line Markdown: ${target.relPath}`,
      subtitle: '1 line',
      detail: `${target.relPath} is ${res.sizeBytes} bytes on a single line with Markdown markers; restore line breaks so harnesses parse headings and rules cleanly.`,
      harness: target.harness,
      path: target.absPath,
      relPath: target.relPath,
      line: 1,
      sizeBytes: res.sizeBytes,
    });
  }

  if (target.format === 'cursor-mdc') {
    const fm = parseMdcFrontmatter(res.text);
    if (fm.unclosed) {
      pushItem({
        key: `instruction-hygiene:mdc-frontmatter:${hashKeyToken(normalizeFsPath(target.absPath))}`,
        kind: 'instruction-hygiene',
        severity: 'warn',
        title: `Unclosed YAML frontmatter in ${target.relPath}`,
        subtitle: 'missing closing ---',
        detail: `${target.relPath} starts with "---" but lacks a closing "---" frontmatter delimiter.`,
        harness: 'cursor',
        path: target.absPath,
        relPath: target.relPath,
        line: 1,
        sizeBytes: res.sizeBytes,
      });
    }
  }

  // Secret scan on project instruction file
  for (const secretItem of scanTextForHardcodedSecrets(res.text, target.absPath, target.relPath, target.harness)) {
    pushItem(secretItem);
  }

  // Validate @imports strictly inside repo containment boundary (zero home reads, bounded traversal work!)
  if (target.checkImports) {
    const targetReachableSet =
      target.relPath === 'CLAUDE.md'
        ? claudeReachableCanon
        : target.relPath === 'GEMINI.md'
          ? geminiReachableCanon
          : null;
    const startCanon = normalizeFsPath(res.realPath || target.absPath);
    const startStack = new Set([startCanon]);
    checkImportsRecursive(
      target.absPath,
      target.relPath,
      startCanon,
      res.text,
      0,
      startStack,
      { harness: target.harness, absCwd, containmentRoots, targetReachableSet, pushItem },
      importState
    );
  }

  return true;
}

/**
 * Detect sibling instruction drift (`CLAUDE.md` / `GEMINI.md` shadowing or diverging from `AGENTS.md`).
 *
 * @param {string} absCwd
 * @param {string[]} containmentRoots
 * @param {Map<string, ReturnType<typeof readRepoFileSafe>>} siblingInstructionMap
 * @param {Set<string>} claudeReachableCanon
 * @param {Set<string>} geminiReachableCanon
 * @param {(item: any) => void} pushItem
 */
function checkSiblingInstructionDrift(absCwd, containmentRoots, siblingInstructionMap, claudeReachableCanon, geminiReachableCanon, pushItem) {
  const agentsRead = siblingInstructionMap.get('AGENTS.md');
  const claudeRead = siblingInstructionMap.get('CLAUDE.md');
  const geminiRead = siblingInstructionMap.get('GEMINI.md');
  const agentsCanon = agentsRead?.realPath ? normalizeFsPath(agentsRead.realPath) : null;

  if (agentsRead?.status === 'ok' && claudeRead?.status === 'ok') {
    const sameFile = Boolean(agentsCanon && claudeRead.realPath && normalizeFsPath(claudeRead.realPath) === agentsCanon);
    const importsAgents =
      Boolean(agentsCanon && claudeReachableCanon.has(agentsCanon)) ||
      extractMarkdownAtImports(claudeRead.text).some((imp) => /^(?:\.\/)?AGENTS\.md$/i.test(imp.spec));
    const claudeOptInAgents = repoClaudeSettingsReadAgents(absCwd, containmentRoots);
    if (!sameFile && !importsAgents && !claudeOptInAgents) {
      pushItem({
        key: `instruction-shadowing:claude-agents:${hashKeyToken(normalizeFsPath(path.join(absCwd, 'CLAUDE.md')))}`,
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: 'CLAUDE.md shadows AGENTS.md without @AGENTS.md import',
        missingAgentsImport: lstatSafe(path.join(absCwd, 'CLAUDE.md'))?.isFile() === true ? 'repo' : false,
        subtitle: 'sibling drift',
        detail: 'Both CLAUDE.md and AGENTS.md exist in the repository root, but CLAUDE.md does not @-import AGENTS.md. Add `@AGENTS.md` to CLAUDE.md to prevent instruction drift.',
        harness: 'claude',
        path: path.join(absCwd, 'CLAUDE.md'),
        relPath: 'CLAUDE.md',
        line: 1,
        sizeBytes: claudeRead.sizeBytes,
      });
    }
  }

  if (agentsRead?.status === 'ok' && geminiRead?.status === 'ok') {
    const sameFile = Boolean(agentsCanon && geminiRead.realPath && normalizeFsPath(geminiRead.realPath) === agentsCanon);
    const importsAgents =
      Boolean(agentsCanon && geminiReachableCanon.has(agentsCanon)) ||
      extractMarkdownAtImports(geminiRead.text).some((imp) => /^(?:\.\/)?AGENTS\.md$/i.test(imp.spec));
    const sameContent =
      agentsRead.text.replace(/\r\n/g, '\n').trim() === geminiRead.text.replace(/\r\n/g, '\n').trim();
    if (!sameFile && !importsAgents && !sameContent) {
      pushItem({
        key: `instruction-shadowing:gemini-agents:${hashKeyToken(normalizeFsPath(path.join(absCwd, 'GEMINI.md')))}`,
        kind: 'instruction-shadowing',
        severity: 'warn',
        title: 'Diverged sibling instructions: AGENTS.md and GEMINI.md',
        subtitle: 'sibling drift',
        detail: 'AGENTS.md and GEMINI.md exist with different contents and GEMINI.md does not @-import AGENTS.md.',
        harness: 'gemini',
        path: path.join(absCwd, 'GEMINI.md'),
        relPath: 'GEMINI.md',
        line: 1,
        sizeBytes: geminiRead.sizeBytes,
      });
    }
  }
}

/**
 * Audit all repo-only project instruction files, startup budgets, duplicates, `@imports`, and sibling drift.
 *
 * @param {{
 *   absCwd: string,
 *   absContainmentRoot: string,
 *   containmentRoots: string[],
 *   pushItem: (item: any) => void,
 * }} opts
 */
export function auditProjectInstructions({ absCwd, absContainmentRoot, containmentRoots, pushItem }) {
  const budget = auditRulesBudget({
    homeDir: null,
    cwd: absCwd,
    includeGlobal: false,
  });

  // 1a. Legacy .cursorrules deprecation
  for (const dep of budget.deprecatedRules) {
    const rel = toPosixRelPath(dep.path, absCwd);
    pushItem({
      key: `instruction-hygiene:deprecated-cursorrules:${hashKeyToken(normalizeFsPath(dep.path))}`,
      kind: 'instruction-hygiene',
      severity: 'warn',
      title: `Deprecated legacy ${dep.fileName}`,
      subtitle: 'deprecated',
      detail: `${rel} uses the deprecated legacy .cursorrules format. Migrate rules to .cursor/rules/*.mdc with YAML frontmatter (description, globs, alwaysApply).`,
      harness: 'cursor',
      path: dep.path,
      relPath: rel,
      line: 1,
      sizeBytes: 0,
    });
  }

  // 1b. Startup token budget thresholds: rules chain + auto-invocable repo skill descriptions (#742)
  const workspaceSkills = collectWorkspaceSkills({ cwd: absCwd, containmentRoots });
  const skillBudget = computeSkillContextBudget({ rulesBudget: budget, skills: workspaceSkills.skills });
  for (const finding of startupBudgetFindings(budget, skillBudget)) {
    pushItem({ ...finding, line: 1 });
  }

  // 1c. Duplicate paragraphs across project instruction files
  for (const dup of budget.duplicateParagraphs.slice(0, 10)) {
    const relFiles = dup.files.map((f) => toPosixRelPath(f, absCwd));
    pushItem({
      ...buildDuplicateParagraphFinding(dup, (f) => toPosixRelPath(f, absCwd)),
      key: `instruction-hygiene:duplicate-paragraph:${dup.hash}`,
      kind: 'instruction-hygiene',
      subtitle: `${dup.classification} · ${relFiles.slice(0, 2).join(' & ')}`,
      harness: null,
      path: dup.files[0] || null,
      relPath: relFiles[0] || null,
      line: dup.occurrences[0]?.lineStart || 1,
      sizeBytes: dup.charLength,
    });
  }

  const instructionTargets = collectInstructionTargets(absCwd, absContainmentRoot, containmentRoots, budget);
  /** @type {Map<string, ReturnType<typeof readRepoFileSafe>>} */
  const siblingInstructionMap = new Map();
  const claudeReachableCanon = new Set();
  const geminiReachableCanon = new Set();
  const importState = createImportTraversalState();

  let filesChecked = 0;
  for (const target of instructionTargets) {
    if (
      checkSingleInstructionFile(
        target,
        { absCwd, containmentRoots, siblingInstructionMap, claudeReachableCanon, geminiReachableCanon, pushItem },
        importState
      )
    ) {
      filesChecked++;
    }
  }

  // 1d. Sibling drift (CLAUDE.md / GEMINI.md vs AGENTS.md)
  checkSiblingInstructionDrift(absCwd, containmentRoots, siblingInstructionMap, claudeReachableCanon, geminiReachableCanon, pushItem);

  return { budget, workspaceSkills, skillBudget, filesChecked };
}
