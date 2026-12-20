import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES,
  CLAUDE_MD_WARN_LINES,
  CLAUDE_MD_MAX_BYTES,
  CLAUDE_SUB_RULE_MAX_CHARS,
  CLAUDE_MEMORY_MAX_LINES,
  CLAUDE_MEMORY_MAX_BYTES,
  SKILL_MD_BODY_MAX_LINES,
  CLAUDE_IMPORT_MAX_HOPS,
  checkInstructionAndRulesHygiene,
  runDoctorDiagnostics,
  buildDoctorReport,
  checkEcosystemHealth,
} from '../../src/doctor.js';
import {
  DOCTOR_FILTERS,
  filterDoctorItemsByCategory,
  buildDoctorMasterPanel,
  buildDoctorInspectorPanel,
} from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/ansi.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import {
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
  applyDoctorFix,
  applySkillDriftResolutions,
  buildRedactedUnifiedDiff,
  planSkillDriftResolution,
} from '../../src/doctor-fixers.js';
import { shouldNormalizeSkillFileLineEndings, fingerprintSkillTree } from '../../src/doctor/skill-tree.js';
import { hasGitMetadata } from '../../src/skill-drift-git.js';
import { readSkillTree } from '../../src/skill-drift.js';
import { redactSecretsText, redactSensitiveOutput, redactUrlMatch } from '../../src/redaction.js';
import { checkInstructionAndRulesHygiene as checkInstructionAndRulesHygiene__2 } from '../../src/doctor/instructions.js';
import { buildClaudeSyncedCacheRoots, isClaudeSyncedSkillCachePath } from '../../src/doctor/instruction-skills.js';
import { SKILL_MD_BODY_MAX_LINES as SKILL_MD_BODY_MAX_LINES__2 } from '../../src/doctor/constants.js';
import { MAX_RULES_WALK_ENTRIES } from '../../src/doctor/instruction-files.js';
import { classifySkillPluginCacheCopies, isReadOnlyPluginCachePath, isReadOnlyPluginCacheSkill } from '../../src/skill-roots.js';
import {
  SPEC_MAX_DESCRIPTION_CHARS,
  computeSkillContextBudget,
  lintSkillDisclosure,
  skillCopiesFromScan,
  summarizeSkillLint,
} from '../../src/ecosystem/skill-budget.js';
import { attachSkillDisclosure } from '../../src/ecosystem/skill-tiers.js';
import { skillDisclosureFixTier } from '../../src/doctor/fix-skill-disclosure.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { computeInMemoryDoctorDiagnostics } from '../../src/doctor-worker.js';

describe('doctor-rules-hygiene-152', () => {
const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

// #271: src/doctor.js is a thin barrel; source contracts cover the barrel plus every src/doctor/* submodule.
function readDoctorSources() {
  const doctorDir = path.join(REPO_ROOT, 'src', 'doctor');
  const files = fs
    .readdirSync(doctorDir)
    .filter((name) => name.endsWith('.js'))
    .sort()
    .map((name) => path.join(doctorDir, name));
  return [path.join(REPO_ROOT, 'src', 'doctor.js'), ...files].map((file) => fs.readFileSync(file, 'utf8')).join('\n');
}

function makeTempSandbox(prefix = 'hm-doc-152-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function tryCreateSymlink(target, linkPath, type = 'file') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, type);
    return true;
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') return false;
    throw err;
  }
}

// ═════════════════════════════════════════════════════════════════════════════
// 1. Cross-harness instruction shadowing (CLAUDE.md vs AGENTS.md & siblings)
// ═════════════════════════════════════════════════════════════════════════════

test('#152: detects workspace CLAUDE.md, .claude/CLAUDE.md, CLAUDE.local.md shadowing AGENTS.md with both remediations', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-shadow-ws-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\nFollow repo conventions.\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Claude Instructions\nRun tests first.\n');

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd, harnesses: [] });
  const shadows = res.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(shadows.length, 1);
  assert.equal(shadows[0].severity, 'warn');
  assert.match(shadows[0].detail, /Claude Code/i);
  assert.match(shadows[0].detail, /AGENTS\.md/);
  assert.match(shadows[0].detail, /@AGENTS\.md/);
  assert.match(shadows[0].detail, /claude-md-and-agents-md/);
  assert.match(shadows[0].detail, /Codex|OpenCode|Cursor/i);

  // Also test .claude/CLAUDE.md and CLAUDE.local.md
  fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  writeFileEnsure(path.join(cwd, '.claude', 'CLAUDE.md'), '# Dot-claude instructions\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.local.md'), '# Local claude instructions\n');

  const res2 = checkInstructionAndRulesHygiene({ homeDir, cwd, harnesses: [] });
  const shadows2 = res2.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(shadows2.length, 2, 'Both .claude/CLAUDE.md and CLAUDE.local.md should flag shadowing');
});

test('#152: suppresses CLAUDE.md shadowing when @AGENTS.md/@./AGENTS.md imported, symlinked, or enabled in settings', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-shadow-exempt-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Shared Rules\nAlways test.\n');

  // 1) @AGENTS.md inside a fenced code block does NOT count as a real import
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Rules\n```md\n@AGENTS.md\n```\n');
  const fenced = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(fenced.items.filter((it) => it.kind === 'instruction-shadowing').length, 1);

  // 2) Real @AGENTS.md import suppresses shadowing
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Rules\n@AGENTS.md\n');
  const imported = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(imported.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // 3) Real @./AGENTS.md import suppresses shadowing
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Rules\n@./AGENTS.md\n');
  const importedRel = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(importedRel.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // 4) Settings enabling claude-md-and-agents-md suppresses shadowing
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Separate Claude Rules\n');
  writeFileEnsure(
    path.join(homeDir, '.claude', 'settings.json'),
    JSON.stringify({ instructionsMode: 'claude-md-and-agents-md' })
  );
  const viaGlobalSettings = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(viaGlobalSettings.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // Also works via workspace .claude/settings.json
  fs.rmSync(path.join(homeDir, '.claude', 'settings.json'));
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ projectInstructions: 'claude-md-and-agents-md' })
  );
  const viaWsSettings = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(viaWsSettings.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);
  fs.rmSync(path.join(cwd, '.claude', 'settings.json'));

  // 5) Symlink CLAUDE.md -> AGENTS.md suppresses shadowing
  fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  if (tryCreateSymlink(path.join(cwd, 'AGENTS.md'), path.join(cwd, 'CLAUDE.md'), 'file')) {
    const viaSym = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(viaSym.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);
  }
});

test('#152: distinguishes ancestor CLAUDE.md shadowing child repo vs global ~/.claude/CLAUDE.md stacking', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-152-ancestor-');
  t.after(() => rmTemp(root));

  const repoCwd = path.join(homeDir, 'projects', 'child-repo');
  writeFileEnsure(path.join(repoCwd, 'AGENTS.md'), '# Child Repo Rules\n');
  // Global ~/.claude/CLAUDE.md stacks — must NOT flag shadowing
  writeFileEnsure(path.join(homeDir, '.claude', 'CLAUDE.md'), '# User Global Preferences\n');

  const stacked = checkInstructionAndRulesHygiene({ homeDir, cwd: repoCwd });
  assert.equal(
    stacked.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    '~/.claude/CLAUDE.md stacks with workspace AGENTS.md and must not emit shadowing warning'
  );

  // Ancestor projects/CLAUDE.md shadows child-repo/AGENTS.md — MUST flag shadowing
  writeFileEnsure(path.join(homeDir, 'projects', 'CLAUDE.md'), '# Parent Monorepo Claude Rules\n');
  const shadowed = checkInstructionAndRulesHygiene({ homeDir, cwd: repoCwd });
  const ancItems = shadowed.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(ancItems.length, 1);
  assert.match(ancItems[0].title, /ancestor/i);
  assert.match(ancItems[0].detail, /ancestor/i);
  assert.equal(ancItems[0].path, path.join(homeDir, 'projects', 'CLAUDE.md'));
});

test('#152: detects diverged sibling instruction files when multiple corresponding harnesses are installed', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-diverged-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Agents Rules\nUse tabs.\n');
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), '# Gemini Rules\nUse 2 spaces.\n');

  // Only one corresponding harness installed -> no diverged-sibling warning
  const singleHarness = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'codex', name: 'Codex CLI', installed: true }],
  });
  assert.equal(singleHarness.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // Both Codex and Gemini installed -> diverged sibling warning
  const multiHarness = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  const diverged = multiHarness.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(diverged.length, 1);
  assert.match(diverged[0].title, /diverged/i);
  assert.match(diverged[0].detail, /AGENTS\.md/);
  assert.match(diverged[0].detail, /GEMINI\.md/);

  // If GEMINI.md @-imports AGENTS.md -> no diverged-sibling warning
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), '@AGENTS.md\n');
  const linked = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  assert.equal(linked.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);
});

// ═════════════════════════════════════════════════════════════════════════════
// 2. Harness-ignored override filenames
// ═════════════════════════════════════════════════════════════════════════════

test('#152: flags AGENTS.local.md and AGENTS.override.md when Claude Code is installed', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-overrides-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.local.md'), '# Local override\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.override.md'), '# Codex override\n');

  // Without Claude Code installed -> not flagged
  const noClaude = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'codex', name: 'Codex CLI', installed: true }],
  });
  assert.equal(noClaude.items.filter((it) => it.kind === 'instruction-shadowing').length, 0);

  // With Claude Code installed -> both flagged
  const withClaude = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
    ],
  });
  const flagged = withClaude.items.filter((it) => it.kind === 'instruction-shadowing');
  assert.equal(flagged.length, 2);
  const overrideItem = flagged.find((it) => it.path.endsWith('AGENTS.override.md'));
  const localItem = flagged.find((it) => it.path.endsWith('AGENTS.local.md'));
  assert.ok(overrideItem);
  assert.ok(localItem);
  assert.match(overrideItem.detail, /Codex/i);
  assert.match(overrideItem.detail, /Claude Code/i);
  assert.match(localItem.detail, /Claude Code/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// 3. Documented file-length & silent-truncation limits
// ═════════════════════════════════════════════════════════════════════════════

test('#152: detects Codex AGENTS.md cumulative 32 KiB cap and respects project_doc_max_bytes in ~/.codex/config.toml', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-152-codex-cap-');
  t.after(() => rmTemp(root));

  assert.equal(DEFAULT_CODEX_PROJECT_DOC_MAX_BYTES, 32768);

  const repoRoot = path.join(root, 'repo');
  const subCwd = path.join(repoRoot, 'packages', 'app');
  fs.mkdirSync(path.join(repoRoot, '.git'), { recursive: true });
  fs.mkdirSync(subCwd, { recursive: true });

  // Global 12 KiB + repo root 12 KiB + subCwd override 12 KiB = 36 KiB > 32 KiB
  const lineBlock = `${'Rule line for codex testing.\n'.repeat(420)}`; // ~12,180 bytes
  writeFileEnsure(path.join(homeDir, '.codex', 'AGENTS.md'), lineBlock);
  writeFileEnsure(path.join(repoRoot, 'AGENTS.md'), lineBlock);
  writeFileEnsure(path.join(subCwd, 'AGENTS.override.md'), lineBlock);

  const defaultCapRes = checkInstructionAndRulesHygiene({ homeDir, cwd: subCwd });
  const codexCapItem = defaultCapRes.items.find(
    (it) => it.kind === 'instruction-size' && it.harness === 'codex'
  );
  assert.ok(codexCapItem, 'Expected Codex cumulative AGENTS.md cap warning');
  assert.equal(codexCapItem.severity, 'warn');
  assert.ok(codexCapItem.sizeBytes > 32768);
  assert.match(codexCapItem.detail, /32768|32\s*KB|32\s*KiB/i);
  assert.match(codexCapItem.detail, /truncat/i);

  // Raise project_doc_max_bytes in ~/.codex/config.toml to 65_536 -> warning clears
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 65_536\n');
  const raisedCapRes = checkInstructionAndRulesHygiene({ homeDir, cwd: subCwd });
  assert.equal(
    raisedCapRes.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
    false,
    'Custom higher project_doc_max_bytes should clear warning'
  );

  // Lower project_doc_max_bytes to 10000 -> triggers warning again
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 10000\n');
  const loweredCapRes = checkInstructionAndRulesHygiene({ homeDir, cwd: subCwd });
  assert.ok(
    loweredCapRes.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
    'Custom lower project_doc_max_bytes should trigger warning'
  );
});

test('#152: detects Claude Code CLAUDE.md >200 lines (warn) and >4 MiB (error via fstatSync before read)', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-claude-limits-');
  t.after(() => rmTemp(root));

  assert.equal(CLAUDE_MD_WARN_LINES, 200);
  assert.equal(CLAUDE_MD_MAX_BYTES, 4 * 1024 * 1024);

  // Exact 200 lines -> clean
  const lines200 = Array.from({ length: 200 }, (_, i) => `Rule ${i + 1}`).join('\n') + '\n';
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), lines200);
  const ok200 = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(ok200.items.filter((it) => it.kind === 'instruction-size').length, 0);

  // 201 lines -> warn
  const lines201 = Array.from({ length: 201 }, (_, i) => `Rule ${i + 1}`).join('\n') + '\n';
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), lines201);
  const warn201 = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const lineWarn = warn201.items.find((it) => it.kind === 'instruction-size');
  assert.ok(lineWarn);
  assert.equal(lineWarn.severity, 'warn');
  assert.match(lineWarn.detail, /200/);

  // > 4 MiB sparse file -> error (detected via fstatSync before reading)
  const hugePath = path.join(cwd, 'CLAUDE.md');
  fs.writeFileSync(hugePath, '# huge\n');
  fs.truncateSync(hugePath, CLAUDE_MD_MAX_BYTES + 1024);

  const errHuge = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const sizeErr = errHuge.items.find((it) => it.kind === 'instruction-size' && it.severity === 'error');
  assert.ok(sizeErr, 'Expected error for CLAUDE.md > 4 MiB');
  assert.ok(sizeErr.sizeBytes > CLAUDE_MD_MAX_BYTES);
  assert.match(sizeErr.detail, /4\s*M/i);
  assert.match(sizeErr.detail, /skip/i);
});

test('#152: detects subdir CLAUDE.md, .claude/rules/*.md, and @imported files > 40,000 chars', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-40k-');
  t.after(() => rmTemp(root));

  assert.equal(CLAUDE_SUB_RULE_MAX_CHARS, 40000);
  const bigMd = `${'# Big Rule\n'}${'This rule explains an important codebase standard in detail.\n'.repeat(700)}`; // >41,000 chars

  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Root\n@./docs/imported-big.md\n');
  writeFileEnsure(path.join(cwd, 'docs', 'imported-big.md'), bigMd);
  writeFileEnsure(path.join(cwd, 'packages', 'api', 'CLAUDE.md'), bigMd);
  writeFileEnsure(path.join(cwd, '.claude', 'rules', 'style.md'), bigMd);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const charWarns = res.items.filter(
    (it) => it.kind === 'instruction-size' && it.severity === 'warn' && /40,000|40000/.test(it.detail)
  );
  assert.equal(charWarns.length, 3, `Expected 3 >40,000 char warnings, got ${charWarns.length}`);
  for (const it of charWarns) {
    assert.match(it.detail, /200K/i);
    assert.match(it.detail, /1M/i);
  }
});

test('#152: detects Claude auto-memory MEMORY.md > 200 lines or > 25 KB', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-memory-');
  t.after(() => rmTemp(root));

  assert.equal(CLAUDE_MEMORY_MAX_LINES, 200);
  assert.equal(CLAUDE_MEMORY_MAX_BYTES, 25 * 1024);

  // Project A: > 200 lines (small bytes)
  const memA = path.join(homeDir, '.claude', 'projects', 'proj-lines', 'memory', 'MEMORY.md');
  writeFileEnsure(memA, Array.from({ length: 205 }, (_, i) => `- item ${i + 1}`).join('\n') + '\n');

  // Project B: <= 200 lines but > 25 KB
  const memB = path.join(homeDir, '.claude', 'projects', 'proj-bytes', 'memory', 'MEMORY.md');
  const longLines = Array.from({ length: 50 }, (_, i) => `- entry ${i}: ${'x'.repeat(550)}`).join('\n') + '\n';
  writeFileEnsure(memB, longLines);

  // Project C: under both limits -> clean
  const memC = path.join(homeDir, '.claude', 'projects', 'proj-ok', 'memory', 'MEMORY.md');
  writeFileEnsure(memC, '# Memory\n- Short note\n');

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const memWarns = res.items.filter(
    (it) => it.kind === 'instruction-size' && String(it.path || '').endsWith('MEMORY.md')
  );
  assert.equal(memWarns.length, 2);
  const paths = new Set(memWarns.map((it) => it.path));
  assert.ok(paths.has(memA));
  assert.ok(paths.has(memB));
  assert.equal(paths.has(memC), false);
  for (const w of memWarns) {
    assert.equal(w.severity, 'warn');
    assert.match(w.detail, /200/);
    assert.match(w.detail, /25\s*KB/i);
  }
});

test('#152: detects SKILL.md body > 500 lines after YAML frontmatter', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-skill-lines-');
  t.after(() => rmTemp(root));

  assert.equal(SKILL_MD_BODY_MAX_LINES, 500);

  const frontmatter = '---\nname: test-skill\ndescription: A valid skill\n---\n';
  // Exactly 500 body lines (even though total file is 504 lines) -> clean
  const okBody = Array.from({ length: 500 }, (_, i) => `Step ${i + 1}`).join('\n') + '\n';
  writeFileEnsure(path.join(homeDir, '.agents', 'skills', 'ok-skill', 'SKILL.md'), frontmatter + okBody);

  // 501 body lines -> warn
  const longBody = Array.from({ length: 501 }, (_, i) => `Step ${i + 1}`).join('\n') + '\n';
  const longPath = path.join(homeDir, '.agents', 'skills', 'long-skill', 'SKILL.md');
  writeFileEnsure(longPath, frontmatter + longBody);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const skillSizeItems = res.items.filter(
    (it) => it.kind === 'instruction-size' && String(it.path || '').endsWith('SKILL.md')
  );
  assert.equal(skillSizeItems.length, 1);
  assert.equal(skillSizeItems[0].path, longPath);
  assert.equal(skillSizeItems[0].severity, 'warn');
  assert.match(skillSizeItems[0].detail, /500/);
});

// ═════════════════════════════════════════════════════════════════════════════
// 4. Broken @imports & dangling skill/rule symlinks
// ═════════════════════════════════════════════════════════════════════════════

test('#152: validates @imports (missing targets, cycles, 5-hop limit, escapes) while ignoring fences, emails, and npm scopes', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-imports-');
  t.after(() => rmTemp(root));

  assert.equal(CLAUDE_IMPORT_MAX_HOPS, 5);

  const outsideSecret = path.join(root, 'outside-secret.md');
  writeFileEnsure(outsideSecret, 'TOP_SECRET_OUTSIDE_TOKEN_999\n');

  // Valid target
  writeFileEnsure(path.join(cwd, 'docs', 'valid.md'), '# Valid doc\n');

  // Cycle: cyc-a.md -> cyc-b.md -> cyc-a.md
  writeFileEnsure(path.join(cwd, 'docs', 'cyc-a.md'), '@./cyc-b.md\n');
  writeFileEnsure(path.join(cwd, 'docs', 'cyc-b.md'), '@./cyc-a.md\n');

  // 6-hop chain: root(0) -> h1(1) -> h2(2) -> h3(3) -> h4(4) -> h5(5) -> h6(6: exceeds 5-hop limit)
  writeFileEnsure(path.join(cwd, 'hops', 'h1.md'), '@./h2.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h2.md'), '@./h3.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h3.md'), '@./h4.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h4.md'), '@./h5.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h5.md'), '@./h6.md\n');
  writeFileEnsure(path.join(cwd, 'hops', 'h6.md'), '# Too deep\n');

  // Symlink escape inside cwd pointing outside allowed roots
  const symEscaped = tryCreateSymlink(outsideSecret, path.join(cwd, 'docs', 'escape-link.md'), 'file');

  const claudeMd = [
    '# Project Rules',
    'Contact admin@example.com or dev.team+ops@corp.example.org for access.',
    'Install @types/node and @anthropic-ai/claude-code and @scope/pkg via npm.',
    'Mention @alice or inline `@./not-an-import.md`.',
    '```markdown',
    '@./inside-code-fence-missing.md',
    '```',
    '~~~',
    '@./inside-tilde-fence-missing.md',
    '~~~',
    '@./docs/valid.md',
    '@./docs/does-not-exist.md',
    '@../outside-secret.md',
    '@./docs/cyc-a.md',
    '@./hops/h1.md',
    ...(symEscaped ? ['@./docs/escape-link.md'] : []),
  ].join('\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), claudeMd);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const importItems = res.items.filter((it) => it.kind === 'instruction-hygiene');

  // Must NOT flag emails, npm scopes, handles, inline code, fenced imports, or valid.md
  const joinedDetails = importItems.map((it) => `${it.title} ${it.detail}`).join('\n');
  assert.doesNotMatch(joinedDetails, /admin@example\.com/);
  assert.equal(joinedDetails.includes('@types/node'), false);
  assert.equal(joinedDetails.includes('@scope/pkg'), false);
  assert.equal(joinedDetails.includes('not-an-import.md'), false);
  assert.equal(joinedDetails.includes('inside-code-fence-missing.md'), false);
  assert.equal(joinedDetails.includes('inside-tilde-fence-missing.md'), false);
  assert.equal(joinedDetails.includes('valid.md'), false);
  assert.equal(JSON.stringify(res).includes('TOP_SECRET_OUTSIDE_TOKEN_999'), false);

  // Must flag missing target, escape, cycle, and 5-hop depth exceeded
  assert.ok(
    importItems.some((it) => /does-not-exist\.md/.test(it.detail) && /missing|not found|broken/i.test(it.title + it.detail)),
    'Expected missing @import warning'
  );
  assert.ok(
    importItems.some((it) => /outside-secret\.md/.test(it.detail) && /outside|escape/i.test(it.title + it.detail)),
    'Expected path escape @import warning'
  );
  assert.ok(
    importItems.some((it) => /cycle|circular/i.test(it.title + it.detail)),
    'Expected circular @import cycle warning'
  );
  assert.ok(
    importItems.some((it) => /5-hop|5 hop|depth/i.test(it.title + it.detail)),
    'Expected 5-hop depth limit warning'
  );
  if (symEscaped) {
    assert.ok(
      importItems.some((it) => /escape-link\.md/.test(it.detail) && /symlink|outside|escape/i.test(it.title + it.detail)),
      'Expected symlink escape @import warning'
    );
  }
});

test('#152: detects dangling symlinks in rule and skill directories without following symlinks into external trees', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-dangling-');
  t.after(() => rmTemp(root));

  const missingTarget = path.join(root, 'gone-target');
  const dirsToTest = [
    path.join(cwd, '.claude', 'rules'),
    path.join(homeDir, '.claude', 'rules'),
    path.join(homeDir, '.agents', 'skills'),
    path.join(homeDir, '.claude', 'skills'),
    path.join(homeDir, '.codex', 'skills'),
    path.join(homeDir, '.gemini', 'skills'),
    path.join(homeDir, '.config', 'opencode', 'skills'),
  ];

  let created = 0;
  for (let i = 0; i < dirsToTest.length; i++) {
    const linkPath = path.join(dirsToTest[i], `broken-link-${i}.md`);
    if (tryCreateSymlink(missingTarget, linkPath, 'file')) {
      created++;
    }
  }

  // Also add a valid symlink to an external tree containing a huge SKILL.md -> must NOT follow external tree
  const extDir = path.join(root, 'external-skill-tree');
  writeFileEnsure(
    path.join(extDir, 'SKILL.md'),
    '---\nname: ext\ndescription: ext\n---\n' + 'line\n'.repeat(600)
  );
  tryCreateSymlink(
    extDir,
    path.join(homeDir, '.agents', 'skills', 'ext-linked'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  if (created === 0) {
    t.skip('Symlink creation requires privileges on this host');
    return;
  }

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const dangling = res.items.filter(
    (it) => it.kind === 'instruction-hygiene' && /dangling|broken symlink/i.test(it.title + it.subtitle)
  );
  assert.equal(dangling.length, created, `Expected ${created} dangling symlink warnings, got ${dangling.length}`);
  assert.equal(
    res.items.some((it) => String(it.path || '').includes('external-skill-tree')),
    false,
    'Must never follow symlinks into external skill trees'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// 5. Markdown & SKILL.md file integrity hygiene
// ═════════════════════════════════════════════════════════════════════════════

test('#152: detects collapsed single-line Markdown, broken SKILL.md frontmatter (zero-leak), and NUL-byte corruption', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-integrity-');
  t.after(() => rmTemp(root));

  // 1) Collapsed single-line Markdown (>300 bytes on 1 line with ## / - markers)
  const collapsed =
    '# Guidelines ## Build Commands - Run npm test before pushing - Run npm run lint before pushing ## Style - Keep functions small and readable - Avoid unnecessary dependencies - Write deterministic unit tests with isolated temp directories and clean teardown hooks for every test case and verify coverage thresholds';
  assert.ok(Buffer.byteLength(collapsed, 'utf8') > 300);
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), collapsed);

  // Normal multi-line Markdown > 300 bytes -> clean
  const normalMd = `# Guidelines\n\n## Build\n- Run tests\n${'- Normal rule line for testing.\n'.repeat(15)}`;
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), normalMd);

  // 2) Broken SKILL.md frontmatter cases (with secret canary values that must NEVER leak!)
  const canarySecret = 'SUPER_SECRET_FRONTMATTER_CANARY_8842';
  // a) Missing closing ---
  const unclosedPath = path.join(homeDir, '.agents', 'skills', 'unclosed-skill', 'SKILL.md');
  writeFileEnsure(unclosedPath, `---\nname: unclosed\ndescription: ${canarySecret}\n# Body without closing delimiter\n`);

  // b) UTF-8 BOM preceding ---
  const bomPath = path.join(homeDir, '.claude', 'skills', 'bom-skill', 'SKILL.md');
  writeFileEnsure(bomPath, `\uFEFF---\nname: bom-skill\ndescription: ${canarySecret}\n---\n# Body\n`);

  // c) Missing required description key
  const missingDescPath = path.join(homeDir, '.codex', 'skills', 'no-desc', 'SKILL.md');
  writeFileEnsure(missingDescPath, `---\nname: ${canarySecret}\n---\n# Body\n`);

  // d) Missing required name key
  const missingNamePath = path.join(homeDir, '.gemini', 'skills', 'no-name', 'SKILL.md');
  writeFileEnsure(missingNamePath, `---\ndescription: ${canarySecret}\n---\n# Body\n`);

  // 3) Corrupt file with NUL bytes (0x00)
  const corruptRulePath = path.join(cwd, '.claude', 'rules', 'corrupt.md');
  fs.mkdirSync(path.dirname(corruptRulePath), { recursive: true });
  fs.writeFileSync(corruptRulePath, Buffer.from('# Rule\n\x00\x00binary garbage\n', 'utf8'));

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });

  // Verify zero secret leakage
  assert.equal(
    JSON.stringify(res).includes(canarySecret),
    false,
    'Must NEVER echo raw SKILL.md frontmatter values'
  );

  // Verify collapsed markdown flagged on AGENTS.md only (not multi-line GEMINI.md)
  const collapsedItems = res.items.filter(
    (it) => it.kind === 'instruction-hygiene' && /collapsed|single-line/i.test(it.title + it.detail)
  );
  assert.equal(collapsedItems.length, 1);
  assert.equal(collapsedItems[0].path, path.join(cwd, 'AGENTS.md'));
  assert.equal(collapsedItems[0].severity, 'warn');

  // Verify broken frontmatter findings
  assert.ok(
    res.items.some((it) => it.path === unclosedPath && it.kind === 'instruction-hygiene' && /closing|unclosed|---/i.test(it.title + it.detail)),
    'Expected missing closing --- warning'
  );
  assert.ok(
    res.items.some((it) => it.path === bomPath && it.kind === 'instruction-hygiene' && /BOM/i.test(it.title + it.detail)),
    'Expected UTF-8 BOM frontmatter warning'
  );
  assert.ok(
    res.items.some((it) => it.path === missingDescPath && it.kind === 'instruction-hygiene' && /description/i.test(it.title + it.detail)),
    'Expected missing description key warning'
  );
  assert.ok(
    res.items.some((it) => it.path === missingNamePath && it.kind === 'instruction-hygiene' && /name/i.test(it.title + it.detail)),
    'Expected missing name key warning'
  );

  // Verify NUL byte corruption is severity: 'error'
  const nulItem = res.items.find((it) => it.path === corruptRulePath);
  assert.ok(nulItem, 'Expected corrupt NUL-byte finding');
  assert.equal(nulItem.kind, 'instruction-hygiene');
  assert.equal(nulItem.severity, 'error');
  assert.match(nulItem.title + nulItem.detail, /NUL|0x00|corrupt/i);
});

// ═════════════════════════════════════════════════════════════════════════════
// 6. Security isolation, runDoctorDiagnostics, TUI, Report & CLI integration
// ═════════════════════════════════════════════════════════════════════════════

test('#152: honors cwd: null opt-out and performs zero live home reads when homeDir omitted', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-isolation-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Shadow\n');

  // Omitted homeDir and cwd -> zero live reads, zero findings
  const empty = checkInstructionAndRulesHygiene({});
  assert.equal(empty.items.length, 0);

  // Explicit cwd: null in runDoctorDiagnostics skips workspace shadowing
  const diagNullCwd = runDoctorDiagnostics({
    harnesses: [],
    homeDir,
    cwd: null,
    pathEnv: '',
    env: {},
  });
  assert.equal(
    diagNullCwd.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'cwd: null must opt out of workspace instruction checks'
  );
});

test('#152: integrates with runDoctorDiagnostics, buildDoctorReport, TUI filters/panels, and CLI text/--json/--report', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-e2e-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Rules\nUse strict mode.\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Claude Rules\n@./missing-rule.md\n');
  writeFileEnsure(path.join(cwd, '.claude', 'rules', 'corrupt.md'), 'abc\x00def');

  const diag = runDoctorDiagnostics({
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    homeDir,
    cwd,
    pathEnv: '',
    env: {},
  });

  const kinds = new Set(diag.items.map((it) => it.kind));
  assert.ok(kinds.has('instruction-shadowing'));
  assert.ok(kinds.has('instruction-hygiene'));
  assert.ok(diag.summary.errors >= 1);
  assert.ok(diag.summary.warnings >= 2);

  // Redacted Markdown report
  const report = buildDoctorReport({
    appVersion: '2.6.1',
    homeDir,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
    diagnostics: diag,
  });
  assert.ok(report.includes('instruction-shadowing'));
  assert.ok(report.includes('instruction-hygiene'));
  assert.equal(report.includes(homeDir), false, 'Report must redact homeDir');

  // TUI: keep exact 6 DOCTOR_FILTERS & map new kinds to ecosystem (+ errors for error severity)
  assert.equal(DOCTOR_FILTERS.length, 6);
  const ecoFiltered = filterDoctorItemsByCategory(diag.items, 'ecosystem');
  assert.ok(ecoFiltered.some((it) => it.kind === 'instruction-shadowing'));
  assert.ok(ecoFiltered.some((it) => it.kind === 'instruction-hygiene'));

  const errFiltered = filterDoctorItemsByCategory(diag.items, 'errors');
  assert.ok(errFiltered.some((it) => it.kind === 'instruction-hygiene' && it.severity === 'error'));

  const tuiState = {
    doctorDiagnostics: diag,
    tabFilter: { doctor: 'ecosystem' },
    tabSort: { doctor: 'severity' },
    selected: 0,
  };
  const masterLines = buildDoctorMasterPanel(tuiState, 84, 18);
  const masterPlain = stripAnsi(masterLines.join('\n'));
  assert.match(masterPlain, /rules|shadow/i);

  const shadowItem = diag.items.find((it) => it.kind === 'instruction-shadowing');
  const inspLines = buildDoctorInspectorPanel(tuiState, shadowItem, 60, 18);
  const inspPlain = stripAnsi(inspLines.join('\n'));
  assert.match(inspPlain, /CLAUDE\.md/);
  assert.match(inspPlain, /AGENTS\.md/);

  // CLI subprocess test (`hm doctor --json`, `hm doctor --report`, `hm doctor`)
  const xdgConfig = path.join(homeDir, '.config');
  const xdgData = path.join(homeDir, '.local', 'share');
  const xdgCache = path.join(homeDir, '.cache');
  const cliEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    XDG_CONFIG_HOME: xdgConfig,
    XDG_DATA_HOME: xdgData,
    XDG_CACHE_HOME: xdgCache,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    PATH: '',
    Path: '',
    NO_COLOR: '1',
  };
  const hmBin = path.join(REPO_ROOT, 'bin', 'hm.js');

  const jsonOut = execFileSync(process.execPath, [hmBin, 'doctor', '--json'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  const parsedJson = JSON.parse(jsonOut);
  assert.ok(parsedJson.items.some((it) => it.kind === 'instruction-shadowing'));
  assert.ok(parsedJson.items.some((it) => it.kind === 'instruction-hygiene'));

  const textOut = execFileSync(process.execPath, [hmBin, 'doctor'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.match(stripAnsi(textOut), /\[RULES\]/);
  assert.equal(stripAnsi(textOut).includes('All clean!'), false);

  const reportOut = execFileSync(process.execPath, [hmBin, 'doctor', '--report'], {
    cwd,
    env: cliEnv,
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.ok(reportOut.includes('instruction-shadowing'));
  assert.ok(reportOut.includes('instruction-hygiene'));
});

test('#152: accepts valid multiline YAML SKILL.md frontmatter, exact 5-hop @import chains, home @~/ imports, and renders size/hygiene TUI inspectors', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-edge-');
  t.after(() => rmTemp(root));

  // Valid SKILL.md with multiline block-scalar description and quoted name -> zero warnings
  writeFileEnsure(
    path.join(homeDir, '.agents', 'skills', 'multi-skill', 'SKILL.md'),
    [
      '---',
      'name: "multi-skill"',
      'description: |',
      '  First line of description.',
      '  Second line of description.',
      '---',
      '# Multi Skill',
      '- Works cleanly.',
    ].join('\n')
  );

  // Valid home-relative @~/import + escape @~/../outside.md
  writeFileEnsure(path.join(homeDir, 'shared-rules.md'), '# Shared Home Rules\n');
  writeFileEnsure(path.join(root, 'outside.md'), 'outside\n');

  // Exact 5-hop chain: root(0) -> a1(1) -> a2(2) -> a3(3) -> a4(4) -> a5(5) -> NO depth error!
  writeFileEnsure(path.join(cwd, 'chain', 'a1.md'), '@./a2.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a2.md'), '@./a3.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a3.md'), '@./a4.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a4.md'), '@./a5.md\n');
  writeFileEnsure(path.join(cwd, 'chain', 'a5.md'), '# Leaf at hop 5\n');

  writeFileEnsure(
    path.join(cwd, 'AGENTS.md'),
    ['# Repo', '@~/shared-rules.md', '@./chain/a1.md', '@~/../outside.md'].join('\n')
  );

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  // Only @~/../outside.md escape should trigger; multi-skill, shared-rules, and 5-hop chain are all clean
  assert.equal(res.items.length, 1, `Expected only 1 escape finding, got: ${JSON.stringify(res.items)}`);
  assert.equal(res.items[0].kind, 'instruction-hygiene');
  assert.match(res.items[0].detail, /outside/);

  // Verify TUI inspector rendering for instruction-size (error) and instruction-hygiene (error)
  const sizeErrItem = {
    key: 'instruction-size:test',
    kind: 'instruction-size',
    severity: 'error',
    title: 'CLAUDE.md exceeds 4 MiB limit',
    subtitle: '4.1 MB > 4 MiB',
    detail: 'Skipped by Claude Code.',
    harness: 'claude',
    path: path.join(cwd, 'CLAUDE.md'),
    sizeBytes: CLAUDE_MD_MAX_BYTES + 100,
    actions: ['open-config'],
  };
  const hygieneErrItem = {
    key: 'instruction-hygiene:test',
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Corrupt instruction file (NUL bytes): CLAUDE.md',
    subtitle: 'NUL bytes (0x00)',
    detail: 'Contains NUL bytes.',
    harness: 'claude',
    path: path.join(cwd, 'CLAUDE.md'),
    sizeBytes: 64,
    actions: ['open-config'],
  };
  const tuiState = {
    doctorDiagnostics: { items: [sizeErrItem, hygieneErrItem] },
    tabFilter: { doctor: 'all' },
    tabSort: { doctor: 'severity' },
    selected: 0,
  };
  const masterOut = stripAnsi(buildDoctorMasterPanel(tuiState, 84, 16).join('\n'));
  assert.match(masterOut, /size/);
  assert.match(masterOut, /rules/);

  const sizeInsp = stripAnsi(buildDoctorInspectorPanel(tuiState, sizeErrItem, 78, 18).join('\n'));
  assert.match(sizeInsp, /instruction size cap/);
  // #280: file-backed Tier 3 items expose the redacted handoff preview (never the raw file)
  assert.match(sizeInsp, /(?:\[v\]|v)\s+preview\s+(?:\[o\]|o)\s+open\s+(?:\[a\]|a)\s+ask agent/);

  const hygInsp = stripAnsi(buildDoctorInspectorPanel(tuiState, hygieneErrItem, 78, 18).join('\n'));
  assert.match(hygInsp, /rules hygiene/);
  assert.match(hygInsp, /(?:\[v\]|v)\s+preview\s+(?:\[o\]|o)\s+open\s+(?:\[a\]|a)\s+ask agent/);
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 1 Adversarial Review Regression Tests (Findings 1–15)
// ═════════════════════════════════════════════════════════════════════════════

test('#152 R1 (findings 1, 2, 12): rejects UNC/remote @imports before FS probe, blocks parent-dir symlink escapes, and scopes 5-hop warnings to Claude roots', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-sec-');
  t.after(() => rmTemp(root));

  const outsideDir = path.join(root, 'outside-dir');
  writeFileEnsure(path.join(outsideDir, 'secret.md'), 'OUTSIDE_DIR_SECRET_TOKEN_777\n');

  // Create a symlinked parent directory inside cwd pointing outside allowed roots
  const linkedParentCreated = tryCreateSymlink(
    outsideDir,
    path.join(cwd, 'linked-docs'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );

  // Finding 1: UNC / WSL remote imports must be rejected as remote/escape without touching network
  // Finding 2: Parent-dir symlink pointing outside allowed roots must be caught as symlink escape
  writeFileEnsure(
    path.join(cwd, 'CLAUDE.md'),
    [
      '# Claude',
      '@//nonexistent-smb-host.invalid/share/rules.md',
      '@\\\\nonexistent-smb-host.invalid\\share\\rules.md',
      '@//wsl$/Ubuntu/etc/passwd',
      ...(linkedParentCreated ? ['@./linked-docs/secret.md'] : []),
    ].join('\n')
  );

  // Finding 12: 6-hop chain from AGENTS.md (non-Claude) must NOT emit Claude 5-hop warning
  writeFileEnsure(path.join(cwd, 'ahops', 'h1.md'), '@./h2.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h2.md'), '@./h3.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h3.md'), '@./h4.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h4.md'), '@./h5.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h5.md'), '@./h6.md\n');
  writeFileEnsure(path.join(cwd, 'ahops', 'h6.md'), '# Leaf\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Agents\n@./ahops/h1.md\n');

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const serialized = JSON.stringify(res);
  assert.equal(serialized.includes('OUTSIDE_DIR_SECRET_TOKEN_777'), false, 'Must never read through parent symlink escape');

  const remoteItems = res.items.filter(
    (it) => it.kind === 'instruction-hygiene' && /remote\/UNC/i.test(it.title + it.detail)
  );
  assert.equal(remoteItems.length, 3, 'All 3 UNC/WSL remote @imports must be rejected immediately');

  if (linkedParentCreated) {
    assert.ok(
      res.items.some(
        (it) => it.kind === 'instruction-hygiene' && /linked-docs\/secret\.md/.test(it.detail) && /symlink|escape/i.test(it.title + it.detail)
      ),
      'Parent directory symlink/junction escape must be caught'
    );
  }

  assert.equal(
    res.items.some((it) => it.kind === 'instruction-hygiene' && /5-hop/i.test(it.title + it.detail)),
    false,
    'Claude 5-hop warning must NOT be emitted for non-Claude AGENTS.md chains'
  );
});

test('#152 R1 (findings 4, 5, 6, 14): repo-wide Claude @import reachability, imported overrides, relative import hints, and strict settings keys', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-reach-');
  t.after(() => rmTemp(root));

  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.override.md'), '# Repo Override\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.local.md'), '# Repo Local\n');

  // Finding 14: 'claude-md-and-agents-md' inside env must NOT suppress shadowing!
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ env: { FOO: 'claude-md-and-agents-md' } })
  );
  // Finding 6: .claude/CLAUDE.md shadowing hint must recommend @../AGENTS.md (relative to .claude/)
  writeFileEnsure(path.join(cwd, '.claude', 'CLAUDE.md'), '# Dot-claude rules\n');

  const resStrict = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
  });
  const dotShadow = resStrict.items.find(
    (it) => it.kind === 'instruction-shadowing' && it.path === path.join(cwd, '.claude', 'CLAUDE.md')
  );
  assert.ok(dotShadow, 'env value must NOT suppress shadowing');
  assert.match(dotShadow.detail, /@\.\.\/AGENTS\.md/, 'Hint for .claude/CLAUDE.md must use relative @../AGENTS.md');

  // Valid nested memory.projectInstructions setting DOES suppress shadowing
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ memory: { projectInstructions: 'claude-md-and-agents-md' } })
  );
  const resMemSetting = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resMemSetting.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Explicit memory.projectInstructions setting must suppress shadowing'
  );
  fs.rmSync(path.join(cwd, '.claude', 'settings.json'));

  // Finding 4 & 5: CLAUDE.md transitively imports AGENTS.md (via bridge.md), and CLAUDE.local.md imports overrides
  writeFileEnsure(path.join(cwd, 'docs', 'bridge.md'), '@../AGENTS.md\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Root Claude\n@./docs/bridge.md\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.local.md'), '@./AGENTS.override.md\n@./AGENTS.local.md\n');

  const resReached = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [{ id: 'claude', name: 'Claude Code', installed: true }],
  });
  assert.equal(
    resReached.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Transitive Claude @import of AGENTS.md and explicit imports of override files must suppress shadowing & ignored-override warnings'
  );
});

test('#152 R1 (findings 7, 8): honors CODEX_HOME and project_doc_fallback_filenames (one doc per dir)', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-codex-');
  t.after(() => rmTemp(root));

  const customCodexHome = path.join(root, 'custom-codex');
  writeFileEnsure(
    path.join(customCodexHome, 'config.toml'),
    [
      'project_doc_max_bytes = 2000',
      'project_doc_fallback_filenames = [',
      '  "TEAM_GUIDE.md",',
      '  ".agents.md",',
      ']',
    ].join('\n')
  );
  // Global fallback in CODEX_HOME (1200 bytes) + workspace fallback TEAM_GUIDE.md (1200 bytes) = 2400 > 2000
  // Also put a second fallback .agents.md (5000 bytes) in cwd — only TEAM_GUIDE.md should be selected for cwd!
  const chunk1200 = 'Rule line.\n'.repeat(110); // 1210 bytes
  writeFileEnsure(path.join(customCodexHome, 'AGENTS.md'), chunk1200);
  writeFileEnsure(path.join(cwd, 'TEAM_GUIDE.md'), chunk1200);
  writeFileEnsure(path.join(cwd, '.agents.md'), 'X\n'.repeat(3000));

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    env: { CODEX_HOME: customCodexHome },
  });
  const codexSize = res.items.find((it) => it.kind === 'instruction-size' && it.harness === 'codex');
  assert.ok(codexSize, 'Expected Codex cap warning via CODEX_HOME + project_doc_fallback_filenames');
  assert.equal(
    codexSize.sizeBytes,
    Buffer.byteLength(chunk1200, 'utf8') * 2,
    'Must count only the first matched filename per directory (not both TEAM_GUIDE.md and .agents.md)'
  );
});

test('#152 R1 (findings 9, 10, 11, 15): exact line counts on >512 KiB CLAUDE.md, large sibling hash divergence, >4 MiB SKILL.md prefix checks, and YAML comment/quoted keys', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r1-large-');
  t.after(() => rmTemp(root));

  // Finding 9: 600 KiB CLAUDE.md with only 50 long lines must NOT warn >200 lines!
  const longLine = 'a'.repeat(12500);
  const fiftyLongLines = Array.from({ length: 50 }, (_, i) => `L${i}: ${longLine}`).join('\n') + '\n';
  assert.ok(Buffer.byteLength(fiftyLongLines, 'utf8') > 512 * 1024);
  assert.ok(Buffer.byteLength(fiftyLongLines, 'utf8') < CLAUDE_MD_MAX_BYTES);
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), fiftyLongLines);

  const res50 = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    res50.items.some((it) => it.kind === 'instruction-size' && /200 lines/i.test(it.title + it.detail)),
    false,
    '50-line >512 KiB CLAUDE.md must NOT falsely trigger >200 lines warning'
  );

  // Finding 10: Two >512 KiB siblings identical in first 512 KiB but differing at the end MUST flag divergence!
  const sharedPrefix = 'x'.repeat(530 * 1024) + '\n';
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), `${sharedPrefix}END_AGENTS\n`);
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), `${sharedPrefix}END_GEMINI\n`);
  fs.rmSync(path.join(cwd, 'CLAUDE.md'));

  const resDiv = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  assert.ok(
    resDiv.items.some((it) => it.kind === 'instruction-shadowing' && /diverged/i.test(it.title)),
    'Large siblings differing past 512 KiB prefix must be detected as diverged'
  );

  // Finding 11: >4 MiB SKILL.md must NOT be silently skipped — broken frontmatter & >500 body lines still checked!
  const hugeSkillPath = path.join(homeDir, '.agents', 'skills', 'huge-skill', 'SKILL.md');
  const hugeSkillHeader = '---\nname: huge-skill\n---\n' + Array.from({ length: 505 }, (_, i) => `Line ${i}`).join('\n') + '\n';
  writeFileEnsure(hugeSkillPath, hugeSkillHeader);
  // Pad to >4 MiB cleanly with ASCII spaces (no NUL bytes)
  const padSize = CLAUDE_MD_MAX_BYTES + 4096 - Buffer.byteLength(hugeSkillHeader, 'utf8');
  fs.appendFileSync(hugeSkillPath, Buffer.alloc(padSize, 0x20));

  // Finding 15: comment-only value (`description: # TODO`) must fail, while quoted keys (`"name":`, `'description':`) must pass
  const commentOnlySkill = path.join(homeDir, '.agents', 'skills', 'comment-desc', 'SKILL.md');
  writeFileEnsure(commentOnlySkill, '---\nname: comment-desc\ndescription: # TODO fill later\n---\n# Body\n');

  const quotedKeysSkill = path.join(homeDir, '.agents', 'skills', 'quoted-keys', 'SKILL.md');
  writeFileEnsure(quotedKeysSkill, '---\n"name": "quoted-keys"\n\'description\': \'Valid quoted keys\'\n---\n# Body\n');

  const resSkills = checkInstructionAndRulesHygiene({ homeDir, cwd: null });
  assert.ok(
    resSkills.items.some((it) => it.path === hugeSkillPath && it.kind === 'instruction-hygiene' && /description/i.test(it.title)),
    '>4 MiB SKILL.md missing description must still be flagged'
  );
  assert.ok(
    resSkills.items.some((it) => it.path === hugeSkillPath && it.kind === 'instruction-size' && /500/i.test(it.title)),
    '>4 MiB SKILL.md >500 body lines must still be flagged'
  );
  assert.ok(
    resSkills.items.some((it) => it.path === commentOnlySkill && it.kind === 'instruction-hygiene' && /description/i.test(it.title)),
    'Comment-only description (`description: # TODO`) must be flagged as missing'
  );
  assert.equal(
    resSkills.items.some((it) => it.path === quotedKeysSkill),
    false,
    'Quoted YAML keys (`"name":`, `\'description\':`) must be accepted cleanly'
  );
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 2 Adversarial Review Regression Tests (Findings 1–12)
// ═════════════════════════════════════════════════════════════════════════════

test('#152 R2 (findings 1, 2, 3): remote symlink targets rejected before probe, external symlinked CLAUDE.md root not read, and import probe budget returns uncertain', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r2-high-');
  t.after(() => rmTemp(root));

  // Finding 1: Symlink pointing to UNC/WSL share inside .claude/rules/ must NOT trigger SMB probe or dangling warning
  const remoteLinkPath = path.join(cwd, '.claude', 'rules', 'remote-unc.md');
  const remoteLinkCreated = tryCreateSymlink('\\\\nonexistent-smb.invalid\\share\\rule.md', remoteLinkPath, 'file');
  if (remoteLinkCreated) {
    const resRemote = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      resRemote.items.some((it) => it.path === remoteLinkPath),
      false,
      'Remote UNC symlink target must be rejected before probing and not reported as dangling'
    );
    fs.rmSync(remoteLinkPath);
  }

  // Finding 2: Symlinked workspace CLAUDE.md pointing OUTSIDE allowed roots must NOT be read to claim reachability
  const outsideClaude = path.join(root, 'outside-claude.md');
  writeFileEnsure(outsideClaude, `EXTERNAL_SECRET_8899\n@./workspace/AGENTS.md\n`);
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
  const symClaudeCreated = tryCreateSymlink(outsideClaude, path.join(cwd, 'CLAUDE.md'), 'file');
  if (symClaudeCreated) {
    const resExtClaude = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      JSON.stringify(resExtClaude).includes('EXTERNAL_SECRET_8899'),
      false,
      'External symlinked CLAUDE.md root must never be read'
    );
    assert.ok(
      resExtClaude.items.some((it) => it.kind === 'instruction-shadowing' && it.path === path.join(cwd, 'CLAUDE.md')),
      'External symlinked CLAUDE.md must not bypass shadowing detection via unread external imports'
    );
    fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  }

  // Finding 3: Exhausting MAX_IMPORT_PROBES (100) treats reachability as uncertain (no false shadowing warning)
  const manyImports = Array.from({ length: 115 }, (_, i) => `@./missing-probe-${i}.md`);
  manyImports.push('@./AGENTS.md');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), `# Heavy imports\n${manyImports.join('\n')}\n`);

  const resBudget = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resBudget.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'Exhausted import probe budget must treat reachability as uncertain rather than falsely claiming shadowing'
  );
});

test('#152 R2 (findings 4, 5): Codex symlink precedence (no silent fallthrough) and project_doc_max_bytes = 0 disables check', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r2-codex-');
  t.after(() => rmTemp(root));

  // Finding 5: project_doc_max_bytes = 0 disables Codex project-doc loading -> no truncation warning
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 0\n');
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), 'Rule line.\n'.repeat(4000)); // >40 KiB
  const resZero = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resZero.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
    false,
    'project_doc_max_bytes = 0 must disable Codex cumulative cap check'
  );

  // Finding 4: Symlinked AGENTS.override.md inside allowed roots is counted (and does NOT fall through to AGENTS.md)
  writeFileEnsure(path.join(homeDir, '.codex', 'config.toml'), 'project_doc_max_bytes = 1000\n');
  const smallTarget = path.join(cwd, 'small-override.md');
  writeFileEnsure(smallTarget, '# Small override\n'); // 17 bytes < 1000
  const symOverride = path.join(cwd, 'AGENTS.override.md');
  if (tryCreateSymlink(smallTarget, symOverride, 'file')) {
    const resSymSelected = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      resSymSelected.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
      false,
      'Small symlinked AGENTS.override.md must be selected instead of falling through to large AGENTS.md'
    );
    fs.rmSync(symOverride);

    // Unsafe external symlink as AGENTS.override.md must also stop selection (not fall through to large AGENTS.md)
    const outsideTarget = path.join(root, 'outside-override.md');
    writeFileEnsure(outsideTarget, '# Outside\n');
    if (tryCreateSymlink(outsideTarget, symOverride, 'file')) {
      const resUnsafeSym = checkInstructionAndRulesHygiene({ homeDir, cwd });
      assert.equal(
        resUnsafeSym.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
        false,
        'Uncontained symlinked AGENTS.override.md must not silently fall through to lower-precedence AGENTS.md'
      );
    }
  }
});

test('#152 R2 (findings 6, 7, 8, 11): transitive sibling imports, incomparable >4 MiB siblings, ancestor/nested @imports, and strict instructionFiles matching', (t) => {
  const { root, homeDir } = makeTempSandbox('hm-152-r2-sib-');
  t.after(() => rmTemp(root));

  const parentDir = path.join(root, 'monorepo');
  const cwd = path.join(parentDir, 'app');

  // Finding 6: Transitive CLAUDE.md -> bridge.md -> AGENTS.md must suppress BOTH shadowing AND sibling divergence
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Agents\nUse strict mode.\n');
  writeFileEnsure(path.join(cwd, 'docs', 'bridge.md'), '@../AGENTS.md\n');
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Claude\n@./docs/bridge.md\n');
  writeFileEnsure(path.join(cwd, 'GEMINI.md'), '# Gemini\n@./docs/bridge.md\n');

  const resTrans = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
      { id: 'gemini', name: 'Gemini CLI', installed: true },
    ],
  });
  assert.equal(
    resTrans.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Transitive @import chains must satisfy both shadowing and diverged-sibling checks'
  );

  // Finding 8: Broken @imports inside ancestor CLAUDE.md and nested subdir CLAUDE.md must be validated
  writeFileEnsure(path.join(parentDir, 'CLAUDE.md'), '# Ancestor\n@./missing-ancestor-import.md\n');
  writeFileEnsure(path.join(cwd, 'packages', 'api', 'CLAUDE.md'), '# Nested\n@./missing-nested-import.md\n');
  const resNestedImp = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.ok(
    resNestedImp.items.some((it) => it.kind === 'instruction-hygiene' && /missing-ancestor-import\.md/.test(it.detail)),
    'Ancestor CLAUDE.md broken @import must be detected'
  );
  assert.ok(
    resNestedImp.items.some((it) => it.kind === 'instruction-hygiene' && /missing-nested-import\.md/.test(it.detail)),
    'Nested subdirectory CLAUDE.md broken @import must be detected'
  );

  // Finding 7: >4 MiB sibling (exceeds-hard-limit -> incomparable) must NOT emit diverged-sibling false positive
  fs.rmSync(path.join(parentDir, 'CLAUDE.md'));
  fs.rmSync(path.join(cwd, 'GEMINI.md'));
  const hugeClaude = path.join(cwd, 'CLAUDE.md');
  fs.writeFileSync(hugeClaude, '# huge\n');
  fs.truncateSync(hugeClaude, CLAUDE_MD_MAX_BYTES + 2048);
  const resIncomp = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    harnesses: [
      { id: 'claude', name: 'Claude Code', installed: true },
      { id: 'codex', name: 'Codex CLI', installed: true },
    ],
  });
  assert.equal(
    resIncomp.items.some((it) => it.kind === 'instruction-shadowing' && /diverged/i.test(it.title)),
    false,
    'Incomparable >4 MiB sibling must not be falsely flagged as diverged'
  );

  // Finding 11: archived-AGENTS.md.bak must NOT match instructionFiles; ./AGENTS.md MUST match
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Plain Claude\n');
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ instructionFiles: ['archived-AGENTS.md.bak'] })
  );
  const resBak = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.ok(
    resBak.items.some((it) => it.kind === 'instruction-shadowing'),
    'archived-AGENTS.md.bak must NOT suppress shadowing'
  );
  writeFileEnsure(
    path.join(cwd, '.claude', 'settings.json'),
    JSON.stringify({ instructionFiles: ['./AGENTS.md'] })
  );
  const resCanon = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resCanon.items.filter((it) => it.kind === 'instruction-shadowing').length,
    0,
    'Canonical ./AGENTS.md in instructionFiles must suppress shadowing'
  );
});

test('#152 R2 (findings 9, 10, 12): SKILL.md streaming body lines past 512 KiB, truncated frontmatter info, workspace-only home isolation, and EACCES vs ENOENT', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r2-skill-');
  t.after(() => rmTemp(root));

  // Finding 9a: SKILL.md with valid frontmatter + 540 KiB single-line intro + 510 trailing lines past 512 KiB
  const streamSkillPath = path.join(homeDir, '.agents', 'skills', 'stream-lines', 'SKILL.md');
  const streamSkillContent =
    '---\nname: stream-lines\ndescription: Streams past 512 KiB\n---\n' +
    'p'.repeat(540 * 1024) +
    '\n' +
    Array.from({ length: 510 }, (_, i) => `Trailing line ${i}`).join('\n') +
    '\n';
  writeFileEnsure(streamSkillPath, streamSkillContent);

  // Finding 9b: SKILL.md whose YAML frontmatter is >512 KiB (truncated before closing ---) -> info 'scan capped', NOT warn 'missing closing ---'
  const cappedFmPath = path.join(homeDir, '.agents', 'skills', 'capped-fm', 'SKILL.md');
  const cappedFmContent =
    '---\nname: capped-fm\ndescription: |\n  ' + 'd'.repeat(540 * 1024) + '\n---\n# Body\n';
  writeFileEnsure(cappedFmPath, cappedFmContent);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd: null });
  const streamSizeItem = res.items.find(
    (it) => it.path === streamSkillPath && it.kind === 'instruction-size'
  );
  assert.ok(streamSizeItem, 'SKILL.md with >500 body lines past 512 KiB must be detected via streaming count');
  assert.match(streamSizeItem.subtitle, /511 body lines/);

  const cappedFmItem = res.items.find(
    (it) => it.path === cappedFmPath && it.kind === 'instruction-hygiene'
  );
  assert.ok(cappedFmItem, 'Truncated >512 KiB frontmatter must emit info scan-capped notice');
  assert.equal(cappedFmItem.severity, 'info');
  assert.equal(/missing closing/i.test(cappedFmItem.title), false, 'Must not falsely claim missing closing --- on truncated scan');

  // Finding 10: Workspace-only checkInstructionAndRulesHygiene({ cwd }) protects live os.homedir()
  const doctorSrc = readDoctorSources();
  assert.ok(doctorSrc.includes('const shouldProtectLiveHome = !resolvedHome || isIsolatedHome;'));

  // Finding 12: resolveContainedImportTarget maps non-ENOENT error to 'inaccessible' (skipped, not 'missing')
  assert.ok(doctorSrc.includes("if (contained.status === 'inaccessible')"));
  if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
    const lockedDir = path.join(cwd, 'locked-dir');
    writeFileEnsure(path.join(lockedDir, 'secret.md'), '# locked\n');
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Test\n@./locked-dir/secret.md\n');
    fs.chmodSync(lockedDir, 0o000);
    try {
      const resLocked = checkInstructionAndRulesHygiene({ homeDir, cwd });
      assert.equal(
        resLocked.items.some((it) => /target not found/i.test(it.title)),
        false,
        'EACCES directory must not be reported as target not found (ENOENT)'
      );
    } finally {
      fs.chmodSync(lockedDir, 0o755);
    }
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// Round 3 Adversarial Review Regression Tests (Findings 1–10)
// ═════════════════════════════════════════════════════════════════════════════

test('#152 R3 (findings 1, 2, 7, 9): blocks external .claude symlink, validates contained symlinked CLAUDE.md imports, and preserves symlink/.. resolution order', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r3-sym-');
  t.after(() => rmTemp(root));

  // Finding 1 & 2: Workspace .claude symlink pointing OUTSIDE workspace/home must NEVER be read
  const outsideClaudeDir = path.join(root, 'outside-dot-claude');
  writeFileEnsure(path.join(outsideClaudeDir, 'CLAUDE.md'), 'OUTSIDE_DOT_CLAUDE_SECRET_5544\n@./missing.md\n');
  const dotClaudeSym = tryCreateSymlink(
    outsideClaudeDir,
    path.join(cwd, '.claude'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  if (dotClaudeSym) {
    writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
    const resExtDot = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(
      JSON.stringify(resExtDot).includes('OUTSIDE_DOT_CLAUDE_SECRET_5544'),
      false,
      'External .claude symlink target must never be read'
    );
    assert.equal(
      resExtDot.items.some((it) => it.path === path.join(cwd, '.claude', 'CLAUDE.md')),
      false,
      'External .claude symlink must not be treated as a workspace instruction file'
    );
    fs.rmSync(path.join(cwd, '.claude'));
  }

  // Finding 7: Contained symlinked CLAUDE.md -> docs/real-claude.md MUST still have its broken @imports validated
  writeFileEnsure(path.join(cwd, 'docs', 'real-claude.md'), '# Linked Claude\n@./broken-linked-import.md\n');
  const linkedClaude = tryCreateSymlink(path.join(cwd, 'docs', 'real-claude.md'), path.join(cwd, 'CLAUDE.md'), 'file');
  if (linkedClaude) {
    const resLinked = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.ok(
      resLinked.items.some((it) => it.kind === 'instruction-hygiene' && /broken-linked-import\.md/.test(it.detail)),
      'Contained symlinked CLAUDE.md must have its @imports validated'
    );
    fs.rmSync(path.join(cwd, 'CLAUDE.md'));
  }

  // Finding 9: Preserve `..` across directory symlinks (`link-sub/../outside-target.md` escapes via link-sub -> outside/sub)
  const outsideParent = path.join(root, 'outside-parent');
  const outsideSub = path.join(outsideParent, 'sub');
  writeFileEnsure(path.join(outsideParent, 'escape-target.md'), 'ESCAPED_VIA_DOTDOT_9911\n');
  fs.mkdirSync(outsideSub, { recursive: true });
  const linkSubCreated = tryCreateSymlink(
    outsideSub,
    path.join(cwd, 'link-sub'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  if (linkSubCreated) {
    // Also place a decoy file at cwd/escape-target.md so lexical path.resolve(cwd, 'link-sub/../escape-target.md') would falsely hit cwd!
    writeFileEnsure(path.join(cwd, 'escape-target.md'), '# Decoy inside cwd\n');
    writeFileEnsure(path.join(cwd, 'CLAUDE.md'), '# Root\n@./link-sub/../escape-target.md\n');
    const resDotDot = checkInstructionAndRulesHygiene({ homeDir, cwd });
    assert.equal(JSON.stringify(resDotDot).includes('ESCAPED_VIA_DOTDOT_9911'), false);
    assert.ok(
      resDotDot.items.some(
        (it) =>
          it.kind === 'instruction-hygiene' &&
          /link-sub\/\.\.\/escape-target\.md/.test(it.detail) &&
          /symlink|escape/i.test(it.title + it.detail)
      ),
      'Preserving `..` across intermediate directory symlinks must catch symlink/.. escape'
    );
  }
});

test('#152 R3 (findings 3, 5, 6, 8, 10): linear punct stripping, workspace-only CODEX_HOME isolation, truncated reachability uncertain, capped SKILL.md lines, and multi-backtick code spans', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-152-r3-misc-');
  t.after(() => rmTemp(root));

  // Finding 10 & 3: Multi-backtick inline code spans ``@AGENTS.md`` & ```` ```@missing.md``` ```` must be ignored,
  // and pathological trailing punctuation must finish in linear time without backtracking
  writeFileEnsure(path.join(cwd, 'AGENTS.md'), '# Repo Agents\n');
  const longPunct = 'a'.repeat(500) + '.'.repeat(5000);
  writeFileEnsure(
    path.join(cwd, 'CLAUDE.md'),
    [
      '# Docs',
      'Example: ``@AGENTS.md`` and `` `@./AGENTS.md` `` and ```@./not-real.md```.',
      `Noise: @${longPunct}`,
    ].join('\n')
  );
  const resBacktick = checkInstructionAndRulesHygiene({ homeDir, cwd });
  // ``@AGENTS.md`` inside double backticks MUST NOT suppress shadowing!
  assert.ok(
    resBacktick.items.some((it) => it.kind === 'instruction-shadowing' && it.path === path.join(cwd, 'CLAUDE.md')),
    'Multi-backtick code span ``@AGENTS.md`` must NOT suppress shadowing'
  );
  assert.equal(
    resBacktick.items.some((it) => /not-real\.md/.test(it.detail)),
    false,
    'Triple-backtick inline code span must NOT trigger broken @import'
  );

  // Finding 6: Truncated >512 KiB CLAUDE.md with @AGENTS.md past byte 512 KiB must treat reachability as uncertain (no false shadowing warning!)
  const pad550k = `${'Rule note.\n'.repeat(52000)}@AGENTS.md\n`; // >550 KiB
  assert.ok(Buffer.byteLength(pad550k, 'utf8') > 512 * 1024);
  writeFileEnsure(path.join(cwd, 'CLAUDE.md'), pad550k);
  const resTrunc = checkInstructionAndRulesHygiene({ homeDir, cwd });
  assert.equal(
    resTrunc.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'Truncated CLAUDE.md must treat reachability as uncertain rather than emitting false shadowing warning'
  );

  // Finding 5: Workspace-only checkInstructionAndRulesHygiene({ cwd }) must ignore ambient process.env.CODEX_HOME
  const ambientCodex = path.join(root, 'ambient-codex');
  writeFileEnsure(path.join(ambientCodex, 'config.toml'), 'project_doc_max_bytes = 10\n');
  writeFileEnsure(path.join(ambientCodex, 'AGENTS.md'), 'Exceeds 10 bytes easily.\n');
  const prevCodexHome = process.env.CODEX_HOME;
  process.env.CODEX_HOME = ambientCodex;
  try {
    const resWsOnly = checkInstructionAndRulesHygiene({ cwd });
    assert.equal(
      resWsOnly.items.some((it) => it.kind === 'instruction-size' && it.harness === 'codex'),
      false,
      'Workspace-only scan without homeDir/env must not fall back to ambient process.env.CODEX_HOME'
    );
  } finally {
    if (prevCodexHome === undefined) delete process.env.CODEX_HOME;
    else process.env.CODEX_HOME = prevCodexHome;
  }

  // Finding 8: >4 MiB SKILL.md with <=500 lines in first 4 MiB surfaces capped scan notice cleanly (and >500 lines surfaces N+ body lines)
  const cappedLowLinesSkill = path.join(homeDir, '.agents', 'skills', 'capped-low-lines', 'SKILL.md');
  const hdr = '---\nname: capped-low-lines\ndescription: Huge single-paragraph body\n---\n';
  writeFileEnsure(cappedLowLinesSkill, hdr);
  fs.appendFileSync(cappedLowLinesSkill, Buffer.alloc(CLAUDE_MD_MAX_BYTES + 8192, 0x61));
  const resCapSkill = checkInstructionAndRulesHygiene({ homeDir, cwd: null });
  const cappedItem = resCapSkill.items.find(
    (it) => it.path === cappedLowLinesSkill && it.kind === 'instruction-size'
  );
  assert.ok(cappedItem, '>4 MiB SKILL.md must surface capped line-count notice');
  assert.equal(cappedItem.severity, 'info');
  assert.match(cappedItem.subtitle, /scan capped/i);
});
});

describe('doctor-skill-dup-crlf-919', () => {
const IS_WIN = process.platform === 'win32';

function makeTempDir(prefix = 'hm-919-skill-dup-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // Best-effort temp cleanup.
  }
}

function writeFileEnsure(filePath, content, opts) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, opts);
}

test('#919: CRLF vs LF across SKILL.md and companion markdown/text files aligns detector and fixer end-to-end', async (t) => {
  const tmp = makeTempDir('hm-919-crlf-');
  t.after(() => rmTemp(tmp));

  const homeDir = path.join(tmp, 'home');
  const configDir = path.join(tmp, 'cfg');
  fs.mkdirSync(configDir, { recursive: true });

  const agentsDir = path.join(homeDir, '.agents', 'skills', 'crafting-effective-readmes');
  const claudeDir = path.join(homeDir, '.claude', 'skills', 'crafting-effective-readmes');

  const skillLf = '---\nname: crafting-effective-readmes\ndescription: Write clear READMEs.\n---\n# Guide\nUse short sections.\n';
  const skillCrlf = skillLf.replace(/\n/g, '\r\n');
  const readmeLf = '# Crafting Effective READMEs\n\nKeep the intro crisp.\n';
  const readmeCrlf = readmeLf.replace(/\n/g, '\r\n');
  const refLf = '## Templates\n\n- CLI tool\n- Library\n';
  const refCrlf = refLf.replace(/\n/g, '\r\n');
  const jsonLf = '{\n  "style": "concise"\n}\n';
  const jsonCr = jsonLf.replace(/\n/g, '\r');
  const licenseLf = 'MIT License\nLine 2\n';
  const licenseCrlf = licenseLf.replace(/\n/g, '\r\n');
  const iconBytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01, 0x02]);

  // ~/.agents copy uses CRLF/CR; ~/.claude copy uses LF; binary asset is byte-identical.
  writeFileEnsure(path.join(agentsDir, 'SKILL.md'), skillCrlf, 'utf8');
  writeFileEnsure(path.join(agentsDir, 'README.md'), readmeCrlf, 'utf8');
  writeFileEnsure(path.join(agentsDir, 'references', 'templates.md'), refCrlf, 'utf8');
  writeFileEnsure(path.join(agentsDir, 'references', 'meta.json'), jsonCr, 'utf8');
  writeFileEnsure(path.join(agentsDir, 'LICENSE'), licenseCrlf, 'utf8');
  writeFileEnsure(path.join(agentsDir, 'assets', 'icon.png'), iconBytes);

  writeFileEnsure(path.join(claudeDir, 'SKILL.md'), skillLf, 'utf8');
  writeFileEnsure(path.join(claudeDir, 'README.md'), readmeLf, 'utf8');
  writeFileEnsure(path.join(claudeDir, 'references', 'templates.md'), refLf, 'utf8');
  writeFileEnsure(path.join(claudeDir, 'references', 'meta.json'), jsonLf, 'utf8');
  writeFileEnsure(path.join(claudeDir, 'LICENSE'), licenseLf, 'utf8');
  writeFileEnsure(path.join(claudeDir, 'assets', 'icon.png'), iconBytes);

  const fpAgents = fingerprintSkillTree(agentsDir);
  const fpClaude = fingerprintSkillTree(claudeDir);
  assert.equal(fpAgents.ok, true);
  assert.equal(fpClaude.ok, true);
  assert.equal(fpAgents.treeHash, fpClaude.treeHash, 'normalized treeHash must match across CRLF/CR/LF text files');
  assert.notEqual(fpAgents.rawTreeHash, fpClaude.rawTreeHash, 'rawTreeHash must still reflect raw byte difference');

  const skills = scanSkills({ homeDir, cwd: homeDir });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir,
    cwd: homeDir,
  });

  const dupItem = diag.items.find((it) => it.key === 'skill-dup:crafting-effective-readmes');
  assert.ok(dupItem, 'Doctor must emit skill-duplicate when CRLF/LF copies are semantically identical');
  assert.equal(dupItem.kind, 'skill-duplicate');
  assert.equal(dupItem.severity, 'warn');
  assert.equal(dupItem.fixTier, 'confirm-with-diff');
  assert.equal(isItemAutoFixable(dupItem), true);

  const batch = await planDoctorFixes(diag, { homeDir, configDir });
  const planned = batch.tier2.find((p) => p.key === 'skill-dup:crafting-effective-readmes');
  assert.ok(planned, 'planDoctorFixes must plan the skill-duplicate fix instead of skipping it');
  assert.equal(planned.status, 'planned');
  assert.equal(planned.canonicalDir, agentsDir);
  assert.deepEqual(planned.duplicateDirs, [claudeDir]);

  const applied = await applyDoctorFix(planned, { homeDir, configDir });
  assert.equal(applied.ok, true, applied.error || '');
  assert.equal(applied.status, 'applied');
  assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), true, 'duplicate directory must be converted to a link');
  assert.equal(fs.realpathSync.native(claudeDir), fs.realpathSync.native(agentsDir));

  // Re-running diagnostics must now report zero skill-duplicate warnings.
  const skillsAfter = scanSkills({ homeDir, cwd: homeDir });
  const healthAfter = checkEcosystemHealth({ skills: skillsAfter }, { homeDir });
  assert.equal(
    healthAfter.items.some((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override'),
    false,
    'Deduplicated skill must no longer warn'
  );
});

test('#919: divergent companion files classify as skill-override instead of unfixable [warn] confirm-with-diff', async (t) => {
  const tmp = makeTempDir('hm-919-comp-diff-');
  t.after(() => rmTemp(tmp));

  const homeDir = path.join(tmp, 'home');
  const agentsDir = path.join(homeDir, '.agents', 'skills', 'diff-comp');
  const claudeDir = path.join(homeDir, '.claude', 'skills', 'diff-comp');
  const extraAgentsDir = path.join(homeDir, '.agents', 'skills', 'extra-comp');
  const extraClaudeDir = path.join(homeDir, '.claude', 'skills', 'extra-comp');

  // Case 1: identical SKILL.md (CRLF vs LF), different companion .md body.
  writeFileEnsure(path.join(agentsDir, 'SKILL.md'), '---\nname: diff-comp\n---\n# Same\r\n', 'utf8');
  writeFileEnsure(path.join(claudeDir, 'SKILL.md'), '---\nname: diff-comp\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(agentsDir, 'references', 'guide.md'), '# Guide A\r\n', 'utf8');
  writeFileEnsure(path.join(claudeDir, 'references', 'guide.md'), '# Guide B\n', 'utf8');

  // Case 2: identical SKILL.md, extra companion file in one copy.
  writeFileEnsure(path.join(extraAgentsDir, 'SKILL.md'), '---\nname: extra-comp\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(extraClaudeDir, 'SKILL.md'), '---\nname: extra-comp\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(extraAgentsDir, 'README.md'), '# Extra file\n', 'utf8');

  const skills = scanSkills({ homeDir, cwd: homeDir });
  const health = checkEcosystemHealth({ skills }, { homeDir });

  for (const name of ['diff-comp', 'extra-comp']) {
    assert.equal(
      health.items.some((it) => it.kind === 'skill-duplicate' && it.skill?.name === name),
      false,
      `${name} must NOT emit [warn] skill-duplicate when companion files differ`
    );
    const ov = health.items.find((it) => it.key === `skill-override:${name}`);
    assert.ok(ov, `${name} must be classified as skill-override`);
    assert.equal(ov.kind, 'skill-override');
    assert.equal(ov.severity, 'info');
    assert.equal(ov.companionDiffers, true);
    assert.match(ov.title, /companion files differ/i);
    assert.match(ov.detail, /companion files differ/i);
  }

  // Calling planDoctorFix directly with a synthetic skill-duplicate item still safely skips.
  const directPlan = await planDoctorFix(
    {
      key: 'skill-dup:diff-comp',
      kind: 'skill-duplicate',
      path: path.join(agentsDir, 'SKILL.md'),
      skill: { name: 'diff-comp', paths: [path.join(agentsDir, 'SKILL.md'), path.join(claudeDir, 'SKILL.md')] },
    },
    { homeDir }
  );
  assert.equal(directPlan.status, 'skipped');
  assert.match(directPlan.reason || '', /Companion files differ/i);
});

test('#919: shell scripts, shebang files, binaries, and invalid UTF-8 never normalize CRLF and stay aligned', async (t) => {
  const tmp = makeTempDir('hm-919-strict-');
  t.after(() => rmTemp(tmp));

  // Direct unit checks on shouldNormalizeSkillFileLineEndings
  assert.equal(shouldNormalizeSkillFileLineEndings('SKILL.md', Buffer.from('# hi\r\n'), '0'), true);
  assert.equal(shouldNormalizeSkillFileLineEndings('references/guide.MD', Buffer.from('a\r\nb'), '0'), true);
  assert.equal(shouldNormalizeSkillFileLineEndings('scripts/run.sh', Buffer.from('#!/bin/sh\r\necho hi\r\n'), '0'), false);
  assert.equal(shouldNormalizeSkillFileLineEndings('notes.txt', Buffer.from('#!/usr/bin/env bash\r\n'), '0'), false);
  assert.equal(shouldNormalizeSkillFileLineEndings('README.md', Buffer.from('text\r\n'), '1'), false);
  assert.equal(shouldNormalizeSkillFileLineEndings('assets/icon.png', Buffer.from([0x89, 0x50, 0x0d, 0x0a, 0x00]), '0'), false);

  const homeDir = path.join(tmp, 'home');

  // 1. Shell script differing only by CRLF vs LF -> must NOT be auto-deduped as identical.
  const shA = path.join(homeDir, '.agents', 'skills', 'sh-crlf');
  const shB = path.join(homeDir, '.claude', 'skills', 'sh-crlf');
  writeFileEnsure(path.join(shA, 'SKILL.md'), '---\nname: sh-crlf\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(shB, 'SKILL.md'), '---\nname: sh-crlf\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(shA, 'scripts', 'helper.sh'), '#!/bin/sh\r\necho hi\r\n', 'utf8');
  writeFileEnsure(path.join(shB, 'scripts', 'helper.sh'), '#!/bin/sh\necho hi\n', 'utf8');

  // 2. Binary file differing in 0x0d 0x0a vs 0x0a -> must NOT be normalized.
  const binA = path.join(homeDir, '.agents', 'skills', 'bin-diff');
  const binB = path.join(homeDir, '.claude', 'skills', 'bin-diff');
  writeFileEnsure(path.join(binA, 'SKILL.md'), '---\nname: bin-diff\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(binB, 'SKILL.md'), '---\nname: bin-diff\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(binA, 'assets', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x00]));
  writeFileEnsure(path.join(binB, 'assets', 'icon.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0a, 0x00]));

  // 3. Invalid UTF-8 bytes in a .md file -> must fall back to raw SHA-256 without U+FFFD collisions.
  const badA = path.join(homeDir, '.agents', 'skills', 'bad-utf8');
  const badB = path.join(homeDir, '.claude', 'skills', 'bad-utf8');
  writeFileEnsure(path.join(badA, 'SKILL.md'), '---\nname: bad-utf8\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(badB, 'SKILL.md'), '---\nname: bad-utf8\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(badA, 'notes.md'), Buffer.from([0xff, 0xfe, 0x0d, 0x0a]));
  writeFileEnsure(path.join(badB, 'notes.md'), Buffer.from([0xff, 0xfe, 0x0a]));

  const skills = scanSkills({ homeDir, cwd: homeDir });
  const health = checkEcosystemHealth({ skills }, { homeDir });

  for (const name of ['sh-crlf', 'bin-diff', 'bad-utf8']) {
    assert.equal(
      health.items.some((it) => it.kind === 'skill-duplicate' && it.skill?.name === name),
      false,
      `${name} must NOT emit confirm-with-diff skill-duplicate`
    );
    assert.ok(
      health.items.some((it) => it.key === `skill-override:${name}` && it.companionDiffers === true),
      `${name} must classify as companion-diff skill-override`
    );
  }
});

test('#919: internal symlink or untrusted workspace copy downgrades skill-duplicate to manual-guided with redacted detail', async (t) => {
  const tmp = makeTempDir('hm-919-manual-');
  t.after(() => rmTemp(tmp));

  const homeDir = path.join(tmp, 'secret-user-home');
  const workspaceDir = path.join(tmp, 'workspace-repo');

  // 1. 1 trusted global copy + 1 untrusted workspace copy (identical SKILL.md + README.md).
  const globalSkill = path.join(homeDir, '.agents', 'skills', 'ws-dup');
  const wsSkill = path.join(workspaceDir, '.agents', 'skills', 'ws-dup');
  writeFileEnsure(path.join(globalSkill, 'SKILL.md'), '---\nname: ws-dup\n---\n# Same\r\n', 'utf8');
  writeFileEnsure(path.join(wsSkill, 'SKILL.md'), '---\nname: ws-dup\n---\n# Same\n', 'utf8');

  // 2. Internal symlink inside one trusted copy.
  const symA = path.join(homeDir, '.agents', 'skills', 'internal-link');
  const symB = path.join(homeDir, '.claude', 'skills', 'internal-link');
  const extTarget = path.join(tmp, 'outside.md');
  writeFileEnsure(extTarget, '# External\n', 'utf8');
  writeFileEnsure(path.join(symA, 'SKILL.md'), '---\nname: internal-link\n---\n# Same\n', 'utf8');
  writeFileEnsure(path.join(symB, 'SKILL.md'), '---\nname: internal-link\n---\n# Same\n', 'utf8');
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(extTarget, path.join(symB, 'linked.md'));
    createdFileSymlink = true;
  } catch {
    // Windows without Developer Mode may forbid file symlinks; workspace case still runs unconditionally.
  }

  const skills = scanSkills({ homeDir, cwd: workspaceDir });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir,
    cwd: workspaceDir,
  });

  const wsItem = diag.items.find((it) => it.key === 'skill-dup:ws-dup');
  assert.ok(wsItem, 'workspace duplicate must still surface in Doctor');
  assert.equal(wsItem.fixTier, 'manual-guided');
  assert.equal(getItemFixTier(wsItem), 'manual-guided');
  assert.equal(isItemAutoFixable(wsItem), false);
  assert.doesNotMatch(wsItem.title, /identical duplicate/i);
  assert.equal(wsItem.detail.includes('secret-user-home'), false, 'detail must redact homeDir');

  if (createdFileSymlink) {
    const symItem = diag.items.find((it) => it.key === 'skill-dup:internal-link');
    assert.ok(symItem, 'internal-symlink duplicate must surface as manual-guided');
    assert.equal(symItem.fixTier, 'manual-guided');
    assert.equal(getItemFixTier(symItem), 'manual-guided');
    assert.equal(isItemAutoFixable(symItem), false);
    assert.equal(symItem.detail.includes('secret-user-home'), false, 'detail must redact homeDir');
  }

  const batch = await planDoctorFixes(diag, { homeDir });
  assert.equal(
    batch.tier2.some((p) => p.key === 'skill-dup:ws-dup' || p.key === 'skill-dup:internal-link'),
    false,
    'manual-guided skill-duplicate items must never enter Tier 2 plans'
  );
});

test('#919: 3-copy mixed group, Windows Hermes LocalAppData root, POSIX exec bit, and TOCTOU rawTreeHash check', async (t) => {
  const tmp = makeTempDir('hm-919-edge-');
  t.after(() => rmTemp(tmp));

  const homeDir = path.join(tmp, 'home');
  const localAppDataDir = path.join(homeDir, 'AppData', 'Local');

  // 1. 3-copy group: ~/.agents (CRLF) + ~/.claude (LF, matches) + ~/.codex (divergent README.md)
  const aDir = path.join(homeDir, '.agents', 'skills', 'tri-crlf');
  const cDir = path.join(homeDir, '.claude', 'skills', 'tri-crlf');
  const xDir = path.join(homeDir, '.codex', 'skills', 'tri-crlf');
  writeFileEnsure(path.join(aDir, 'SKILL.md'), '---\nname: tri-crlf\n---\n# Tri\r\n', 'utf8');
  writeFileEnsure(path.join(aDir, 'README.md'), '# Shared\r\n', 'utf8');
  writeFileEnsure(path.join(cDir, 'SKILL.md'), '---\nname: tri-crlf\n---\n# Tri\n', 'utf8');
  writeFileEnsure(path.join(cDir, 'README.md'), '# Shared\n', 'utf8');
  writeFileEnsure(path.join(xDir, 'SKILL.md'), '---\nname: tri-crlf\n---\n# Tri\n', 'utf8');
  writeFileEnsure(path.join(xDir, 'README.md'), '# Different\n', 'utf8');

  const skills = scanSkills({ homeDir, cwd: homeDir });
  const health = checkEcosystemHealth({ skills }, { homeDir });
  const triItem = health.items.find((it) => it.key === 'skill-dup:tri-crlf');
  assert.ok(triItem, '3-copy group with one matching duplicate must emit skill-duplicate');
  assert.equal(getItemFixTier(triItem), 'confirm-with-diff');

  const triPlan = await planDoctorFix(triItem, { homeDir });
  assert.equal(triPlan.status, 'planned');
  assert.equal(triPlan.canonicalDir, aDir);
  assert.deepEqual(triPlan.duplicateDirs, [cDir]);
  assert.ok(Array.isArray(triPlan.skippedReasons) && triPlan.skippedReasons.some((r) => /Companion files differ/i.test(r)));

  // 2. TOCTOU: flipping canonical README.md from CRLF to LF between plan & apply triggers rawTreeHash abort.
  fs.writeFileSync(path.join(aDir, 'README.md'), '# Shared\n', 'utf8');
  const aborted = await applyDoctorFix(triPlan, {
    homeDir,
    createBackup: () => ({ ok: true, snapshot: { id: 'snap-toctou', entries: [] } }),
  });
  assert.equal(aborted.ok, false);
  assert.match(aborted.error || '', /canonical skill directory changed since preview/i);

  // 3. Simulated Windows platform with %LOCALAPPDATA%\hermes\skills aligns detector and fixer.
  const winAgents = path.join(homeDir, '.agents', 'skills', 'win-hermes');
  const winHermes = path.join(localAppDataDir, 'hermes', 'skills', 'win-hermes');
  writeFileEnsure(path.join(winAgents, 'SKILL.md'), '---\nname: win-hermes\n---\n# Win\r\n', 'utf8');
  writeFileEnsure(path.join(winAgents, 'references', 'doc.md'), 'Line 1\r\nLine 2\r\n', 'utf8');
  writeFileEnsure(path.join(winHermes, 'SKILL.md'), '---\nname: win-hermes\n---\n# Win\n', 'utf8');
  writeFileEnsure(path.join(winHermes, 'references', 'doc.md'), 'Line 1\nLine 2\n', 'utf8');

  const winSk = {
    name: 'win-hermes',
    scopes: ['Universal (~/.agents)', 'Hermes'],
    paths: [path.join(winAgents, 'SKILL.md'), path.join(winHermes, 'SKILL.md')],
    duplicateStatus: 'identical',
  };
  const winHealth = checkEcosystemHealth({ skills: [winSk] }, { platform: 'win32', homeDir, localAppDataDir });
  const winItem = winHealth.items.find((it) => it.key === 'skill-dup:win-hermes');
  assert.ok(winItem, 'Windows Hermes skill duplicate must be detected as fixable skill-duplicate');
  assert.equal(getItemFixTier(winItem), 'confirm-with-diff');

  const winPlan = await planDoctorFix(winItem, { platform: 'win32', homeDir, localAppDataDir });
  assert.equal(winPlan.status, 'planned');
  assert.equal(winPlan.canonicalDir, winAgents);
  assert.deepEqual(winPlan.duplicateDirs, [winHermes]);

  // 4. POSIX exec-bit difference is detected on POSIX and ignored on simulated Windows.
  if (!IS_WIN) {
    const execA = path.join(homeDir, '.agents', 'skills', 'exec-diff');
    const execB = path.join(homeDir, '.claude', 'skills', 'exec-diff');
    writeFileEnsure(path.join(execA, 'SKILL.md'), '---\nname: exec-diff\n---\n# Exec\n', 'utf8');
    writeFileEnsure(path.join(execB, 'SKILL.md'), '---\nname: exec-diff\n---\n# Exec\n', 'utf8');
    writeFileEnsure(path.join(execA, 'run.sh'), '#!/bin/sh\necho ok\n', { encoding: 'utf8', mode: 0o755 });
    writeFileEnsure(path.join(execB, 'run.sh'), '#!/bin/sh\necho ok\n', { encoding: 'utf8', mode: 0o644 });
    fs.chmodSync(path.join(execA, 'run.sh'), 0o755);
    fs.chmodSync(path.join(execB, 'run.sh'), 0o644);

    assert.notEqual(
      fingerprintSkillTree(execA, { platform: 'linux' }).treeHash,
      fingerprintSkillTree(execB, { platform: 'linux' }).treeHash,
      'POSIX must distinguish executable bit differences'
    );
    assert.equal(
      fingerprintSkillTree(execA, { platform: 'win32' }).treeHash,
      fingerprintSkillTree(execB, { platform: 'win32' }).treeHash,
      'Windows platform comparison ignores POSIX exec bits'
    );
  }
});
});

describe('doctor-skill-override-git-redaction-739', () => {
// Issue #739: Doctor skill-override `.git` repository protection and Markdown URL anchor preservation.

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'HM_CONFIG_DIR',
  'HM_BACKUP_DIR',
  'NO_COLOR',
];
const FAKE_GH_TOKEN = 'ghp_' + 'A1b2C3d4E5'.repeat(3) + 'F6g7H8';
const FAKE_ANT_TOKEN = 'sk-ant-' + 'Z9y8X7w6V5'.repeat(2) + 'U4t3';

const SCOPE_DIRS = {
  agents: ['.agents', 'skills'],
  claude: ['.claude', 'skills'],
  antigravity: ['.gemini', 'antigravity', 'skills'],
};

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-739-')));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  const localAppData = path.join(home, 'AppData', 'Local');
  for (const d of [home, configDir, localAppData]) fs.mkdirSync(d, { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const envPatch = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    HM_CONFIG_DIR: configDir,
    NO_COLOR: '1',
  };
  Object.assign(process.env, envPatch);
  delete process.env.HM_BACKUP_DIR;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTemp(root);
  });
  return { root, home, configDir, envPatch, opts: { homeDir: home, configDir } };
}

function writeSkill(home, scope, name, { version = null, body = 'body', files = {} } = {}) {
  const dir = path.join(home, ...SCOPE_DIRS[scope], name);
  fs.mkdirSync(dir, { recursive: true });
  const fm = ['---', `name: ${name}`, 'description: test skill', ...(version ? [`version: ${version}`] : []), '---'];
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `${fm.join('\n')}\n${body}\n`);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function scanOne(home, name) {
  const sk = scanSkills({ home, cwd: home }).find((s) => s.name === name);
  assert.ok(sk, `scanSkills should find ${name}`);
  return sk;
}

function itemFor(sk) {
  return {
    key: `skill-override:${sk.name}`,
    kind: 'skill-override',
    severity: 'info',
    title: `Skill ${sk.name} (customized override)`,
    skill: sk,
    path: sk.path,
  };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. `.git` repository protection in `skill-override`
// ─────────────────────────────────────────────────────────────────────────────

test('#739 git: refuses at plan time to replace a git-cloned skill copy (link & copy, win32 & linux)', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'avoid-ai-writing', { version: '2.0.0', body: 'canonical agents copy' });
  const claudeDir = writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '1.0.0',
    body: 'git-cloned claude copy',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
      '.git/refs/heads/main': '0123456789abcdef0123456789abcdef01234567\n',
    },
  });

  const item = itemFor(scanOne(sb.home, 'avoid-ai-writing'));
  // Real sandbox paths use the host separator; `path.posix` cannot parse Windows `D:\...` paths,
  // so Windows runs validate native `win32` while POSIX hosts exercise both POSIX and `win32`.
  const platforms = process.platform === 'win32' ? ['win32'] : [process.platform, 'win32'];
  for (const platform of platforms) {
    for (const strategy of ['link', 'copy']) {
      const plan = await planDoctorFix(item, { ...sb.opts, platform, strategy });
      assert.equal(plan.ok, true);
      assert.equal(plan.status, 'skipped', `${platform}/${strategy} must skip git repo`);
      assert.equal(plan.gitProtected, true);
      assert.match(plan.reason, /\.git repository/i);
      assert.match(plan.reason, /hm skills sync avoid-ai-writing --source claude/);
      assert.ok(!plan.reason.includes(sb.home), 'reason must not leak absolute home path');
      assert.equal(plan.diffText || '', '', 'must not emit destructive .git removal diff');
      assert.equal(Array.isArray(plan.protectedGitCopies) && plan.protectedGitCopies.length, 1);
      assert.equal(plan.protectedGitCopies[0].scopeId, 'claude');
      assert.ok(Array.isArray(plan.warnings) && plan.warnings.some((w) => /\.git repository/i.test(w)));
      assert.equal(plan.copies.find((c) => c.scopeId === 'claude')?.hasGit, true);
      assert.equal(plan.copies.find((c) => c.scopeId === 'agents')?.hasGit, undefined);

      const applied = await applyDoctorFix(plan, { ...sb.opts, platform });
      assert.equal(applied.status, 'skipped');
      assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), false);
      assert.equal(fs.readFileSync(path.join(claudeDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    }
  }
});

test('#739 git: protects .git worktree/submodule file, empty .git directory, and nested .git markers', (t) => {
  const sb = sandbox(t);

  // Case A: `.git` is a regular file (git worktree / submodule pointer)
  writeSkill(sb.home, 'agents', 'wt-skill', { version: '2.0.0', body: 'new' });
  const wtDir = writeSkill(sb.home, 'claude', 'wt-skill', {
    version: '1.0.0',
    body: 'worktree',
    files: { '.git': 'gitdir: /repo/.git/worktrees/wt-skill\n' },
  });
  const wtPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'wt-skill')), sb.opts);
  assert.equal(wtPlan.status, 'skipped');
  assert.equal(wtPlan.gitProtected, true);
  assert.ok(fs.existsSync(path.join(wtDir, '.git')));

  // Case B: empty `.git/` directory
  writeSkill(sb.home, 'agents', 'empty-git-skill', { version: '2.0.0', body: 'new' });
  const emptyGitDir = writeSkill(sb.home, 'claude', 'empty-git-skill', { version: '1.0.0', body: 'empty git' });
  fs.mkdirSync(path.join(emptyGitDir, '.git'));
  const emptyPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'empty-git-skill')), sb.opts);
  assert.equal(emptyPlan.status, 'skipped');
  assert.equal(emptyPlan.gitProtected, true);

  // Case C: nested `.git` marker inside a subdirectory + case-insensitive `.GIT`
  assert.equal(hasGitMetadata(null, { entries: [{ rel: 'vendor/sub/.git/HEAD' }] }), true);
  assert.equal(hasGitMetadata(null, { entries: [{ rel: '.GIT/config' }] }), true);
  assert.equal(hasGitMetadata(null, { entries: [{ rel: 'references/patterns.md' }, { rel: '.gitignore' }] }), false);
});

test('#739 git: with 3 copies, protects the .git copy while still syncing the non-git stale copy', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'tri-skill', { version: '2.0.0', body: 'canonical v2' });
  const claudeGit = writeSkill(sb.home, 'claude', 'tri-skill', {
    version: '1.0.0',
    body: 'git clone',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const antiDir = writeSkill(sb.home, 'antigravity', 'tri-skill', { version: '1.0.0', body: 'stale copy' });

  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'tri-skill')), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.deepEqual(plan.targets.map((x) => x.scopeId), ['antigravity']);
  assert.equal(plan.protectedGitCopies?.length, 1);
  assert.equal(plan.protectedGitCopies[0].scopeId, 'claude');
  assert.ok(!plan.diffText.includes('.git/HEAD'), 'diff must not plan .git removals');
  assert.ok((plan.warnings || []).some((w) => w.includes('claude') && /\.git repository/i.test(w)));

  const res = await applySkillDriftResolutions([plan], {
    ...sb.opts,
    createBackup: async () => ({ ok: true, snapshot: { id: '20261213T000000Z-739test0', skipped: [] } }),
  });
  assert.equal(res.results[0].status, 'applied', res.results[0].error);
  assert.equal(fs.lstatSync(antiDir).isSymbolicLink(), true, 'non-git stale copy is linked');
  assert.equal(fs.lstatSync(claudeGit).isSymbolicLink(), false, 'git copy stays untouched');
  assert.equal(fs.readFileSync(path.join(claudeGit, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
});

test('#739 git: --source <git-scope> keeps git copy as canonical; --source <non-git> still protects git copy', async (t) => {
  const sb = sandbox(t);
  const agentsDir = writeSkill(sb.home, 'agents', 'avoid-ai-writing', { version: '2.0.0', body: 'agents body' });
  const claudeDir = writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '1.0.0',
    body: 'claude git body',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const sk = scanOne(sb.home, 'avoid-ai-writing');

  // Explicit --source agents must still refuse to overwrite git-backed claude
  const refused = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'agents' });
  assert.equal(refused.status, 'skipped');
  assert.equal(refused.gitProtected, true);

  // Explicit --source claude keeps the git repo and replaces non-git agents with a link to claude
  const keepGit = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'claude', strategy: 'link' });
  assert.equal(keepGit.status, 'planned');
  assert.equal(keepGit.canonical.scopeId, 'claude');
  assert.deepEqual(keepGit.targets.map((x) => x.scopeId), ['agents']);
  const res = await applySkillDriftResolutions([keepGit], {
    ...sb.opts,
    createBackup: async () => ({ ok: true, snapshot: { id: '20261213T000000Z-739keep0', skipped: [] } }),
  });
  assert.equal(res.results[0].status, 'applied', res.results[0].error);
  assert.equal(fs.lstatSync(agentsDir).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(claudeDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
});

test('#739 git: applySkillDriftResolutions defense-in-depth refuses even an empty .git dir if passed a synthetic plan', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'synth', { version: '2.0.0', body: 'new' });
  const targetDir = writeSkill(sb.home, 'claude', 'synth', { version: '1.0.0', body: 'old' });
  const basePlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'synth')), sb.opts);
  assert.equal(basePlan.status, 'planned');

  // Add an empty `.git/` directory and forge matching target treeHash so only the apply-time
  // `.git` guard can catch it (exercising the defense-in-depth branch directly).
  fs.mkdirSync(path.join(targetDir, '.git'));
  const targetTree = readSkillTree(targetDir, {
    maxTreeFiles: 2000,
    maxTreeBytes: 25 * 1024 * 1024,
    maxFileBytes: 5 * 1024 * 1024,
    readFileSingleFd: (p) => {
      const buf = fs.readFileSync(p);
      return { ok: true, buf, sha256: '0'.repeat(64), mode: fs.lstatSync(p).mode };
    },
  });
  // First verify stale-preview catch when hash was NOT updated
  let backupCalls = 0;
  const mockBackup = async () => {
    backupCalls++;
    return { ok: true, snapshot: { id: 'never', skipped: [] } };
  };
  const staleRes = await applySkillDriftResolutions([basePlan], { ...sb.opts, createBackup: mockBackup });
  assert.equal(staleRes.results[0].status, 'failed');
  assert.equal(backupCalls, 0);

  // Now match the exact treeHash using crypto sha256 so the apply-time `hasGitMetadata` check fires
  const cryptoMod = await import('node:crypto');
  const exactTree = readSkillTree(targetDir, {
    maxTreeFiles: 2000,
    maxTreeBytes: 25 * 1024 * 1024,
    maxFileBytes: 5 * 1024 * 1024,
    readFileSingleFd: (p) => {
      const buf = fs.readFileSync(p);
      return { ok: true, buf, sha256: cryptoMod.createHash('sha256').update(buf).digest('hex'), mode: fs.lstatSync(p).mode };
    },
  });
  assert.equal(targetTree.ok, true);
  assert.equal(exactTree.ok, true);
  const forgedPlan = {
    ...basePlan,
    targets: basePlan.targets.map((x) => ({ ...x, treeHash: exactTree.treeHash })),
  };
  const gitRes = await applySkillDriftResolutions([forgedPlan], { ...sb.opts, createBackup: mockBackup });
  assert.equal(gitRes.results[0].status, 'failed');
  assert.match(gitRes.results[0].error, /\.git repository/i);
  assert.ok(!gitRes.results[0].error.includes(sb.home), 'error must be home-redacted');
  assert.equal(backupCalls, 0);
  assert.equal(fs.lstatSync(targetDir).isSymbolicLink(), false);
  assert.ok(fs.existsSync(path.join(targetDir, '.git')));
});

test('#739 CLI: hm doctor --fix --dry-run and hm skills sync --dry-run report .git protection without planning deletion', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'avoid-ai-writing', {
    version: '2.0.0',
    body: 'See [Structure mode](https://example.com/references/patterns.md#structure-mode).',
  });
  writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '1.0.0',
    body: 'See [Context profiles](https://example.com/references/patterns.md#context-profiles).',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
    },
  });

  const env = { ...process.env, ...sb.envPatch };
  delete env.HM_BACKUP_DIR;

  const docJson = spawnSync(process.execPath, [HM_BIN, 'doctor', '--fix', 'skill-override', '--dry-run', '--json'], {
    cwd: sb.home,
    env,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(docJson.status, 0, docJson.stderr);
  const parsed = JSON.parse(docJson.stdout);
  assert.equal(parsed.planned.length, 0, 'git-backed skill-override must not be planned for replacement');
  const skipped = parsed.skipped.find((s) => s.key === 'skill-override:avoid-ai-writing');
  assert.ok(skipped, JSON.stringify(parsed));
  assert.match(skipped.reason, /\.git repository/i);

  const docText = spawnSync(process.execPath, [HM_BIN, 'doctor', '--fix', 'skill-override', '--dry-run'], {
    cwd: sb.home,
    env,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(docText.status, 0, docText.stderr);
  assert.match(docText.stdout, /\[skip\] skill-override/i);
  assert.match(docText.stdout, /\.git repository/i);
  assert.doesNotMatch(docText.stdout, /Files removed:\s*\.git/);

  const syncDry = spawnSync(process.execPath, [HM_BIN, 'skills', 'sync', 'avoid-ai-writing', '--dry-run'], {
    cwd: sb.home,
    env,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(syncDry.status, 0, syncDry.stderr);
  assert.match(syncDry.stdout, /\[skipped\]\s+avoid-ai-writing/);
  assert.match(syncDry.stdout, /\.git repository/i);
  assert.doesNotMatch(syncDry.stdout, /Files removed:\s*\.git/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Harmless Markdown/doc URL anchors preserved & sensitive fragments redacted
// ─────────────────────────────────────────────────────────────────────────────

test('#739 redaction: preserves harmless Markdown/doc URL anchors and code line anchors', () => {
  const safeUrls = [
    'https://github.com/org/repo/blob/main/references/patterns.md#structure-mode',
    'https://github.com/org/repo/blob/main/references/patterns.md#context-profiles',
    'https://github.com/org/repo/blob/main/references/patterns.md#1-structure-mode',
    'https://github.com/org/repo/blob/main/references/patterns.md#tone--style',
    'https://docs.example.com/guide/intro.html#getting-started',
    'https://docs.example.com/spec/api.rst#os.path',
    'https://example.com/docs/patterns.md?v=2#structure-mode',
    'https://github.com/org/repo/blob/main/src/app.js#L10-L25',
  ];
  for (const u of safeUrls) {
    assert.equal(redactUrlMatch(u), u, `redactUrlMatch must preserve ${u}`);
    assert.equal(redactSecretsText(`See [docs](${u}).`), `See [docs](${u}).`);
    assert.equal(redactSecretsText(`Run \`${u}\` now`), `Run \`${u}\` now`);
  }

  // File URL with home prefix: home path redacted to `~`, doc anchor preserved
  const fileLine = 'See [Patterns](file:///Users/demo/.claude/skills/avoid-ai-writing/references/patterns.md#structure-mode)';
  const redFile = redactSensitiveOutput(fileLine, { homeDir: '/Users/demo' });
  assert.ok(!redFile.includes('/Users/demo'), 'home dir must be redacted');
  assert.ok(redFile.includes('patterns.md#structure-mode)'), `anchor must survive: ${redFile}`);
});

test('#1289 capability paths need a slash and a nonempty suffix to redact', () => {
  const prefix = 'https://discord.com/api/v10/webhooks';
  assert.equal(redactUrlMatch(prefix), prefix);
  assert.equal(redactUrlMatch(prefix + '/'), prefix + '/');
  assert.equal(redactUrlMatch(prefix + '-docs/example'), prefix + '-docs/example');
  assert.equal(redactUrlMatch(prefix + '/a'), prefix + '/[REDACTED]');
  assert.equal(redactUrlMatch(prefix + '/a/b'), prefix + '/[REDACTED]');
});

test('#739 redaction: still redacts sensitive, capability, OAuth, high-entropy, and non-doc URL fragments fail-closed', () => {
  const fakeOAuthFrag = ['access', '_token=', 'demoFragVal99'].join('');
  const mustRedact = [
    ['https://alice:SuperSecretPass@api.example.com/v1?token=demoQueryTok99&v=2#fragSecret123', 'fragSecret123'],
    ['https://alice:supersecret@127.0.0.1:1/custom/registry.json?api_key=tok123#frag', '#frag'],
    [`https://example.com/references/patterns.md#${fakeOAuthFrag}`, 'demoFragVal99'],
    ['https://example.com/references/patterns.md#fragSecret123', 'fragSecret123'],
    ['https://example.com/references/patterns.md#my-secret-value', 'my-secret-value'],
    ['https://example.com/references/patterns.md#0123456789abcdef0123456789abcdef', '0123456789abcdef'],
    [`https://example.com/references/patterns.md#${FAKE_GH_TOKEN}`, FAKE_GH_TOKEN],
    ['https://user:pass@example.com/references/patterns.md#structure-mode', 'structure-mode'],
    ['https://example.com/references/patterns.md?api_key=xyz#structure-mode', 'structure-mode'],
    ['https://hooks.slack.com/services/T000/B000/secretCap/doc.md#structure-mode', 'structure-mode'],
    ['https://paste.example.com/share/123#structure-mode', 'structure-mode'],
    ['postgres://db.example.com/app.md#structure-mode', 'structure-mode'],
    ['https://example.com/references/patterns.md#abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrstuvwx'],
  ];
  for (const [url, forbidden] of mustRedact) {
    const out = redactSecretsText(url);
    assert.equal(out.includes(forbidden), false, `must redact "${forbidden}" in ${url} -> ${out}`);
    assert.ok(out.includes('[REDACTED]'), `expected redaction marker for ${url} -> ${out}`);
  }
});

test('#739 diff preview: SKILL.md diff preserves Markdown URL anchors and benign prose while redacting real secrets', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'writing-guide', {
    version: '2.0.0',
    body: [
      'Use [Structure Mode](https://example.com/references/patterns.md#structure-mode).',
      'Use `https://example.com/references/patterns.md#context-profiles` for voice.',
      'Example config: {"mode": "structure", "profile": "technical"}',
      `Leaked key: ${FAKE_ANT_TOKEN}`,
    ].join('\n'),
  });
  writeSkill(sb.home, 'claude', 'writing-guide', {
    version: '1.0.0',
    body: [
      'Use [Old](https://example.com/references/patterns.md#legacy-mode).',
      `Old token: ${FAKE_GH_TOKEN}`,
    ].join('\n'),
  });

  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'writing-guide')), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.ok(plan.diffText.includes('references/patterns.md#structure-mode)'), plan.diffText);
  assert.ok(plan.diffText.includes('`https://example.com/references/patterns.md#context-profiles`'), plan.diffText);
  assert.ok(plan.diffText.includes('references/patterns.md#legacy-mode)'), plan.diffText);
  assert.ok(plan.diffText.includes('{"mode": "structure", "profile": "technical"}'), plan.diffText);
  assert.equal(plan.diffText.includes('#[REDACTED]'), false, plan.diffText);
  assert.equal(plan.diffText.includes(FAKE_GH_TOKEN), false, 'GitHub token must be redacted');
  assert.equal(plan.diffText.includes(FAKE_ANT_TOKEN), false, 'Anthropic token must be redacted');

  // Structured JSON config diffs still structurally mask opaque env/header secrets
  const cfgDiff = buildRedactedUnifiedDiff(
    '{"env":{"CUSTOM_KEY":"opaque-old-val"}}',
    '{"env":{"CUSTOM_KEY":"opaque-new-val"}}',
    { filePath: '/tmp/settings.json' }
  );
  assert.equal(cfgDiff.diffText.includes('opaque-old-val'), false);
  assert.equal(cfgDiff.diffText.includes('opaque-new-val'), false);
});
});

describe('doctor-skills-realpath-dedup-920', () => {
function makeSandbox(t, prefix = 'hm-920-skills-dedup-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content);
  return filePath;
}

function tryCreateDirLink(targetDir, linkPath, relativePosixTarget = null) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    if (process.platform === 'win32') {
      fs.symlinkSync(path.resolve(targetDir), linkPath, 'junction');
    } else {
      fs.symlinkSync(relativePosixTarget || targetDir, linkPath, 'dir');
    }
    return true;
  } catch {
    return false;
  }
}

function tryCreateFileLink(targetFile, linkPath) {
  try {
    fs.mkdirSync(path.dirname(linkPath), { recursive: true });
    fs.symlinkSync(targetFile, linkPath, 'file');
    return true;
  } catch {
    return false;
  }
}

function makeLongSkillContent(name = 'refactor', bodyLines = 640) {
  const fm = `---\nname: ${name}\ndescription: Shared skill exceeding body limit\n---\n`;
  const body = Array.from({ length: bodyLines }, (_, i) => `Instruction line ${i + 1}`).join('\n') + '\n';
  return fm + body;
}

test('#920: deduplicates instruction-size:skill-body-lines by realpath across symlinked harness skill roots', (t) => {
  const { homeDir, cwd } = makeSandbox(t);
  const canonicalDir = path.join(homeDir, '.agents', 'skills', 'refactor');
  const canonicalSkill = writeFileEnsure(path.join(canonicalDir, 'SKILL.md'), makeLongSkillContent('refactor', 640));

  const claudeDir = path.join(homeDir, '.claude', 'skills', 'refactor');
  const hermesDir = path.join(homeDir, '.hermes', 'skills', 'refactor');
  if (
    !tryCreateDirLink(canonicalDir, claudeDir, '../../.agents/skills/refactor') ||
    !tryCreateDirLink(canonicalDir, hermesDir, '../../.agents/skills/refactor')
  ) {
    t.skip('Directory symlink/junction creation requires privileges on this host');
    return;
  }

  const claudeSkill = path.join(claudeDir, 'SKILL.md');
  const hermesSkill = path.join(hermesDir, 'SKILL.md');

  // 1) Direct checkInstructionAndRulesHygiene with synthetic ecosystem paths across all 3 roots
  const hygiene = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: {
      skills: [
        {
          name: 'refactor',
          path: canonicalSkill,
          paths: [canonicalSkill, claudeSkill, hermesSkill],
        },
      ],
    },
  });

  const bodyItems = hygiene.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyItems.length, 1, `Expected 1 deduplicated finding, got ${bodyItems.length}`);
  assert.equal(bodyItems[0].path, canonicalSkill);
  assert.equal(bodyItems[0].severity, 'warn');
  assert.match(bodyItems[0].subtitle, /640 body lines/);
  assert.match(bodyItems[0].detail, /Also linked from:/);
  assert.match(bodyItems[0].detail, /\.claude[\\/]skills[\\/]refactor/);
  assert.match(bodyItems[0].detail, /\.hermes[\\/]skills[\\/]refactor/);

  // 2) Full scanSkills -> runDoctorDiagnostics integration (reproducing live `hm doctor`)
  const scannedSkills = scanSkills({
    homeDir,
    cwd,
    hermesHome: path.join(homeDir, '.hermes'),
  });
  const doctorRes = runDoctorDiagnostics({
    homeDir,
    cwd,
    harnesses: [],
    ecosystem: {
      skills: scannedSkills,
      mcpServers: [],
      mcpGroups: [],
      lsps: [],
      rules: [],
      hooks: [],
      configs: [],
    },
    skipDiskFootprints: true,
  });

  const doctorBodyItems = doctorRes.items.filter(
    (it) => typeof it.key === 'string' && it.key.startsWith('instruction-size:skill-body-lines:')
  );
  assert.equal(doctorBodyItems.length, 0, 'Bloated scanned skill must not emit a duplicate instruction-size finding');
  const doctorLargeItems = doctorRes.items.filter(
    (it) => it.kind === 'skill-size' || it.kind === 'skill-overlap'
  );
  assert.equal(doctorLargeItems.length, 1, `Live doctor path must emit 1 finding, got ${doctorLargeItems.length}`);
  assert.equal(doctorLargeItems[0].path, canonicalSkill);
  assert.match(doctorLargeItems[0].detail, /Also linked from:/);
  assert.match(doctorLargeItems[0].detail, /\.claude[\\/]skills[\\/]refactor/);
  assert.match(doctorLargeItems[0].detail, /\.hermes[\\/]skills[\\/]refactor/);
});

test('#920: resolves canonical path even when symlinked copies appear first or canonical dir is outside default skill roots', (t) => {
  const { homeDir, cwd } = makeSandbox(t);
  const canonicalDir = path.join(homeDir, '.shared-skill-store', 'refactor');
  const canonicalSkill = writeFileEnsure(
    path.join(canonicalDir, 'SKILL.md'),
    makeLongSkillContent('refactor', SKILL_MD_BODY_MAX_LINES + 25)
  );

  const claudeDir = path.join(homeDir, '.claude', 'skills', 'refactor-alias');
  const codexDir = path.join(homeDir, '.codex', 'skills', 'refactor');
  if (
    !tryCreateDirLink(canonicalDir, claudeDir, '../../.shared-skill-store/refactor') ||
    !tryCreateDirLink(canonicalDir, codexDir, '../../.shared-skill-store/refactor')
  ) {
    t.skip('Directory symlink/junction creation requires privileges on this host');
    return;
  }

  const claudeSkill = path.join(claudeDir, 'SKILL.md');
  const codexSkill = path.join(codexDir, 'SKILL.md');

  // Pass ONLY symlinked paths (and repeat one to confirm alias deduplication too)
  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: {
      skills: [
        {
          name: 'refactor',
          paths: [claudeSkill, codexSkill, claudeSkill],
        },
      ],
    },
  });

  const bodyItems = res.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyItems.length, 1);
  assert.equal(bodyItems[0].path, canonicalSkill, 'Finding path must always point to canonical realpath');
  assert.match(bodyItems[0].title, /\(refactor\)/, 'Title should use canonical skill directory name');
  assert.match(bodyItems[0].detail, /\.claude[\\/]skills[\\/]refactor-alias/);
  assert.match(bodyItems[0].detail, /\.codex[\\/]skills[\\/]refactor/);
  assert.equal(
    (bodyItems[0].detail.match(/refactor-alias/g) || []).length,
    1,
    'Duplicate linked aliases must be listed once'
  );
});

test('#920: deduplicates all sibling SKILL.md hygiene checks (BOM, unclosed FM, missing keys, truncated FM, scan cap, NUL, collapsed)', (t) => {
  const { homeDir, cwd } = makeSandbox(t);

  const cases = [
    {
      name: 'bom-skill',
      content: '\uFEFF---\nname: bom-skill\ndescription: has bom\n---\n# Body\n',
      keyPrefix: 'instruction-hygiene:skill-bom:',
      expectLinkedNote: true,
    },
    {
      name: 'unclosed-skill',
      content: '---\nname: unclosed\ndescription: missing delimiter\n# Body without closing ---\n',
      keyPrefix: 'instruction-hygiene:skill-unclosed-fm:',
      expectLinkedNote: true,
    },
    {
      name: 'missing-desc',
      content: '---\nname: missing-desc\n---\n# Body\n',
      keyPrefix: 'instruction-hygiene:skill-missing-keys:',
      expectLinkedNote: true,
    },
    {
      name: 'truncated-fm',
      content: '---\nname: truncated-fm\n' + 'x'.repeat(530 * 1024) + '\n',
      keyPrefix: 'instruction-hygiene:skill-truncated-fm:',
      expectLinkedNote: true,
    },
    {
      name: 'capped-lines',
      content: '---\nname: capped-lines\ndescription: huge low-line file\n---\n' + 'a'.repeat(4 * 1024 * 1024 + 8192) + '\n',
      keyPrefix: 'instruction-size:skill-scan-capped:',
      expectLinkedNote: true,
    },
    {
      name: 'nul-skill',
      content: Buffer.from('---\nname: nul\ndescription: corrupt\n---\n\x00\x00binary\n', 'utf8'),
      keyPrefix: 'instruction-hygiene:nul:',
      expectLinkedNote: false,
    },
    {
      name: 'collapsed-skill',
      content:
        '# Skill ## Usage - Step one run checks - Step two verify output - Step three confirm formatting ## Notes - Keep markdown newlines intact across every harness copy so frontmatter and list parsing remain healthy in production builds and local development environments without collapsing headings or bullet lists onto a single long line',
      keyPrefix: 'instruction-hygiene:collapsed:',
      expectLinkedNote: false,
    },
  ];

  const ecoSkills = [];
  for (const tc of cases) {
    const canonicalDir = path.join(homeDir, '.agents', 'skills', tc.name);
    const canonicalSkill = writeFileEnsure(path.join(canonicalDir, 'SKILL.md'), tc.content);
    const claudeDir = path.join(homeDir, '.claude', 'skills', tc.name);
    const hermesDir = path.join(homeDir, '.hermes', 'skills', tc.name);
    if (
      !tryCreateDirLink(canonicalDir, claudeDir, `../../.agents/skills/${tc.name}`) ||
      !tryCreateDirLink(canonicalDir, hermesDir, `../../.agents/skills/${tc.name}`)
    ) {
      t.skip('Directory symlink/junction creation requires privileges on this host');
      return;
    }
    ecoSkills.push({
      name: tc.name,
      paths: [path.join(claudeDir, 'SKILL.md'), path.join(hermesDir, 'SKILL.md'), canonicalSkill],
    });
  }

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: { skills: ecoSkills },
  });

  for (const tc of cases) {
    const expectedPath = path.join(homeDir, '.agents', 'skills', tc.name, 'SKILL.md');
    const matched = res.items.filter((it) => it.key.startsWith(tc.keyPrefix) && String(it.path || '').includes(tc.name));
    assert.equal(matched.length, 1, `Expected exactly 1 ${tc.keyPrefix} finding for ${tc.name}, got ${matched.length}`);
    assert.equal(matched[0].path, expectedPath, `${tc.name} must point to canonical path`);
    if (tc.expectLinkedNote) {
      assert.match(matched[0].detail, /Also linked from:/, `${tc.name} should list linked scopes in detail`);
    }
  }
});

test('#920: deduplicates direct SKILL.md file symlinks and symlinked skill root directories', (t) => {
  const { homeDir, cwd } = makeSandbox(t);
  const canonicalDir = path.join(homeDir, '.agents', 'skills', 'shared-skill');
  const canonicalSkill = writeFileEnsure(path.join(canonicalDir, 'SKILL.md'), makeLongSkillContent('shared-skill', 520));

  // Symlink entire ~/.codex/skills -> ../.agents/skills
  const codexRoot = path.join(homeDir, '.codex', 'skills');
  const rootLinked = tryCreateDirLink(path.join(homeDir, '.agents', 'skills'), codexRoot, '../.agents/skills');
  if (!rootLinked) {
    t.skip('Directory symlink/junction creation requires privileges on this host');
    return;
  }

  const paths = [path.join(codexRoot, 'shared-skill', 'SKILL.md'), canonicalSkill];

  // Also test a direct file symlink ~/.claude/skills/file-linked/SKILL.md -> canonicalSkill (when OS allows)
  const fileLinkSkill = path.join(homeDir, '.claude', 'skills', 'file-linked', 'SKILL.md');
  const fileLinked = tryCreateFileLink(canonicalSkill, fileLinkSkill);
  if (fileLinked) {
    paths.unshift(fileLinkSkill);
  }

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: { skills: [{ name: 'shared-skill', paths }] },
  });

  const bodyItems = res.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyItems.length, 1);
  assert.equal(bodyItems[0].path, canonicalSkill);
  assert.match(bodyItems[0].detail, /\.codex[\\/]skills[\\/]shared-skill/);
  if (fileLinked) {
    assert.match(bodyItems[0].detail, /\.claude[\\/]skills[\\/]file-linked/);
  }
});

test('#920: keeps distinct physical SKILL.md copies separate and rejects external symlink escapes', (t) => {
  const { root, homeDir, cwd } = makeSandbox(t);
  const content = makeLongSkillContent('copied-skill', 530);

  // Two distinct physical copies (NOT symlinked) -> must emit 2 separate findings without linked-scope notes
  const agentsCopy = writeFileEnsure(path.join(homeDir, '.agents', 'skills', 'copied-skill', 'SKILL.md'), content);
  const claudeCopy = writeFileEnsure(path.join(homeDir, '.claude', 'skills', 'copied-skill', 'SKILL.md'), content);

  // External symlink escape outside homeDir/cwd -> must NEVER be read or reported even when listed in ecosystem.skills
  const externalDir = path.join(root, 'outside-skill-tree', 'escape-skill');
  writeFileEnsure(path.join(externalDir, 'SKILL.md'), makeLongSkillContent('escape-skill', 700));
  const escapedLinkDir = path.join(homeDir, '.claude', 'skills', 'escape-skill');
  const linkedExternal = tryCreateDirLink(externalDir, escapedLinkDir);

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: {
      skills: [
        { name: 'copied-skill', paths: [agentsCopy, claudeCopy] },
        ...(linkedExternal ? [{ name: 'escape-skill', paths: [path.join(escapedLinkDir, 'SKILL.md')] }] : []),
      ],
    },
  });

  const bodyItems = res.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyItems.length, 2, 'Two physical copies with distinct realpaths must both be reported');
  assert.deepEqual(
    bodyItems.map((it) => it.path).sort(),
    [agentsCopy, claudeCopy].sort()
  );
  for (const item of bodyItems) {
    assert.equal(item.detail.includes('Also linked from:'), false, 'Non-symlinked copy must not include linked note');
  }
  assert.equal(
    res.items.some((it) => String(it.path || '').includes('outside-skill-tree') || String(it.title || '').includes('escape-skill')),
    false,
    'External symlink targets outside allowed roots must never be reported'
  );
});

test('#920: caps linked-scope listing in detail when more than 6 symlinked copies point to one canonical skill', (t) => {
  const { homeDir, cwd } = makeSandbox(t);
  const canonicalDir = path.join(homeDir, '.agents', 'skills', 'wide-skill');
  const canonicalSkill = writeFileEnsure(path.join(canonicalDir, 'SKILL.md'), makeLongSkillContent('wide-skill', 510));

  const linkPaths = [];
  for (let i = 1; i <= 8; i++) {
    const aliasDir = path.join(homeDir, `.harness-${i}`, 'skills', 'wide-skill');
    if (!tryCreateDirLink(canonicalDir, aliasDir, '../../.agents/skills/wide-skill')) {
      t.skip('Directory symlink/junction creation requires privileges on this host');
      return;
    }
    linkPaths.push(path.join(aliasDir, 'SKILL.md'));
  }

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: { skills: [{ name: 'wide-skill', paths: [canonicalSkill, ...linkPaths] }] },
  });

  const bodyItems = res.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyItems.length, 1);
  assert.equal(bodyItems[0].path, canonicalSkill);
  assert.match(bodyItems[0].detail, /Also linked from:/);
  assert.match(bodyItems[0].detail, /\+2 more\./);
});

test('#920: supports XDG_CONFIG_HOME skills and workspace skill symlinks without cross-root false skips', (t) => {
  const { root, homeDir, cwd } = makeSandbox(t);
  const xdgConfigHome = path.join(root, 'xdg-config');
  fs.mkdirSync(xdgConfigHome, { recursive: true });

  // Regular skill living directly under custom XDG_CONFIG_HOME outside homeDir
  const xdgOnlySkill = writeFileEnsure(
    path.join(xdgConfigHome, 'opencode', 'skills', 'xdg-only', 'SKILL.md'),
    makeLongSkillContent('xdg-only', 515)
  );

  // Workspace canonical skill symlinked across workspace .agents and .claude roots
  const wsCanonicalDir = path.join(cwd, '.agents', 'skills', 'ws-shared');
  const wsCanonicalSkill = writeFileEnsure(path.join(wsCanonicalDir, 'SKILL.md'), makeLongSkillContent('ws-shared', 525));
  const wsClaudeDir = path.join(cwd, '.claude', 'skills', 'ws-shared');
  if (!tryCreateDirLink(wsCanonicalDir, wsClaudeDir, '../../.agents/skills/ws-shared')) {
    t.skip('Directory symlink/junction creation requires privileges on this host');
    return;
  }

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    xdgConfigHome,
    ecosystem: {
      skills: [
        { name: 'ws-shared', paths: [path.join(wsClaudeDir, 'SKILL.md'), wsCanonicalSkill] },
      ],
    },
  });

  const xdgItems = res.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:') && it.path === xdgOnlySkill);
  assert.equal(xdgItems.length, 1, 'Regular skill under custom XDG_CONFIG_HOME must still be inspected');

  const wsItems = res.items.filter(
    (it) => it.key.startsWith('instruction-size:skill-body-lines:') && String(it.path || '').includes('ws-shared')
  );
  assert.equal(wsItems.length, 1, 'Workspace symlinked skill must deduplicate to 1 finding');
  assert.equal(wsItems[0].path, wsCanonicalSkill);
  assert.match(wsItems[0].detail, /Also linked from:/);
  assert.match(wsItems[0].detail, /\.claude[\\/]skills[\\/]ws-shared/);
});

test('#920: aliased root prefixes do not produce false linked-scope notes, and synced cache copies are excluded', (t) => {
  const { root, homeDir } = makeSandbox(t);
  const realXdg = path.join(root, 'real-xdg');
  const aliasXdg = path.join(root, 'alias-xdg');
  const realCwd = path.join(root, 'real-workspace');
  const aliasCwd = path.join(root, 'alias-workspace');
  fs.mkdirSync(realXdg, { recursive: true });
  fs.mkdirSync(realCwd, { recursive: true });

  if (!tryCreateDirLink(realXdg, aliasXdg) || !tryCreateDirLink(realCwd, aliasCwd)) {
    t.skip('Directory symlink/junction creation requires privileges on this host');
    return;
  }

  // Regular (non-symlinked) skill accessed via aliased XDG_CONFIG_HOME (analogous to Windows 8.3 root)
  const xdgRealSkill = writeFileEnsure(
    path.join(realXdg, 'opencode', 'skills', 'plain-xdg', 'SKILL.md'),
    makeLongSkillContent('plain-xdg', 520)
  );
  const xdgAliasedSkill = path.join(aliasXdg, 'opencode', 'skills', 'plain-xdg', 'SKILL.md');
  // Real symlinked skill inside aliased workspace root
  const wsRealDir = path.join(realCwd, '.agents', 'skills', 'ws-alias-skill');
  const wsRealSkill = writeFileEnsure(path.join(wsRealDir, 'SKILL.md'), makeLongSkillContent('ws-alias-skill', 530));
  const wsLinkDir = path.join(realCwd, '.claude', 'skills', 'ws-alias-skill');
  if (!tryCreateDirLink(wsRealDir, wsLinkDir, '../../.agents/skills/ws-alias-skill')) {
    t.skip('Directory symlink/junction creation requires privileges on this host');
    return;
  }
  // #915 interaction: symlink inside ~/.claude/skills/synced/ pointing to a user skill must NOT show up as a linked alias,
  // and a symlink pointing INTO ~/.claude/skills/synced/ must still be excluded.
  const userDir = path.join(homeDir, '.agents', 'skills', 'user-skill');
  const userSkill = writeFileEnsure(path.join(userDir, 'SKILL.md'), makeLongSkillContent('user-skill', 525));
  const syncedLinkDir = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    '11111111-1111-4111-8111-111111111111',
    'user-skill'
  );
  const syncedTargetDir = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    '22222222-2222-4222-8222-222222222222',
    'cache-only'
  );
  writeFileEnsure(path.join(syncedTargetDir, 'SKILL.md'), makeLongSkillContent('cache-only', 540));
  const linkToSyncedDir = path.join(homeDir, '.codex', 'skills', 'cache-only');
  const syncedLinkCreated = tryCreateDirLink(userDir, syncedLinkDir);
  const linkToSyncedCreated = tryCreateDirLink(syncedTargetDir, linkToSyncedDir);

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd: aliasCwd,
    xdgConfigHome: aliasXdg,
    ecosystem: {
      skills: [
        { name: 'plain-xdg', paths: [xdgAliasedSkill] },
        {
          name: 'ws-alias-skill',
          paths: [
            path.join(aliasCwd, '.agents', 'skills', 'ws-alias-skill', 'SKILL.md'),
            path.join(aliasCwd, '.claude', 'skills', 'ws-alias-skill', 'SKILL.md'),
          ],
        },
        {
          name: 'user-skill',
          paths: syncedLinkCreated ? [userSkill, path.join(syncedLinkDir, 'SKILL.md')] : [userSkill],
        },
        ...(linkToSyncedCreated
          ? [{ name: 'cache-only', paths: [path.join(linkToSyncedDir, 'SKILL.md')] }]
          : []),
      ],
    },
  });

  const bodyItems = res.items.filter((it) => it.key.startsWith('instruction-size:skill-body-lines:'));
  const xdgItem = bodyItems.find((it) => it.path === xdgRealSkill);
  assert.ok(xdgItem, 'Skill under aliased XDG_CONFIG_HOME must report canonical path');
  assert.equal(
    xdgItem.detail.includes('Also linked from:'),
    false,
    'Aliased root prefix alone must not produce a false linked-scope note'
  );

  const wsItem = bodyItems.find((it) => it.path === wsRealSkill);
  assert.ok(wsItem, 'Symlinked skill inside aliased workspace root must deduplicate to canonical path');
  assert.match(wsItem.detail, /Also linked from:/);
  assert.match(wsItem.detail, /\.claude[\\/]skills[\\/]ws-alias-skill/);

  const userItem = bodyItems.find((it) => it.path === userSkill);
  assert.ok(userItem, 'User skill must still be reported');
  assert.equal(
    userItem.detail.includes('Also linked from:'),
    false,
    'Claude synced cache copy must not be listed in linked-scope notes'
  );
  assert.equal(
    bodyItems.some((it) => String(it.path || '').includes('cache-only')),
    false,
    'Symlink pointing into Claude synced cache must be excluded'
  );
});
});

describe('doctor-skills-synced-cache-915', () => {
const checkInstructionAndRulesHygiene = checkInstructionAndRulesHygiene__2;
const SKILL_MD_BODY_MAX_LINES = SKILL_MD_BODY_MAX_LINES__2;

function makeTempSandbox(prefix) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function makeLongSkill(name, bodyLineCount = SKILL_MD_BODY_MAX_LINES + 13) {
  const fm = `---\nname: ${name}\ndescription: Test skill ${name}\n---\n`;
  const body = Array.from({ length: bodyLineCount }, (_, i) => `Step ${i + 1}`).join('\n') + '\n';
  return fm + body;
}

function tryCreateDirSymlink(target, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  }
}

test('#915: excludes Claude Code ~/.claude/skills/synced/<uuid>/ cache copies from instruction-size warnings', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-915-synced-cache-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const longSkill = makeLongSkill('skill-creator', 513);
  const uuidCopy1 = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    '11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222',
    'skill-creator',
    'SKILL.md'
  );
  const uuidCopy2 = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    '33333333-3333-4333-8333-333333333333_44444444-4444-4444-8444-444444444444',
    'skill-creator',
    'SKILL.md'
  );
  const wslSingleUuidCopy = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    '55555555-5555-4555-8555-555555555555',
    'skill-creator',
    'SKILL.md'
  );

  writeFileEnsure(uuidCopy1, longSkill);
  writeFileEnsure(uuidCopy2, longSkill);
  writeFileEnsure(wslSingleUuidCopy, longSkill);

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const skillItems = res.items.filter(
    (it) =>
      (it.kind === 'instruction-size' || it.kind === 'instruction-hygiene') &&
      String(it.path || '').includes('skill-creator')
  );
  assert.equal(skillItems.length, 0, 'Expected zero warnings for ~/.claude/skills/synced/<uuid>/ cache copies');
});

test('#915: keeps skill-body-lines warnings active for user-managed and workspace skill roots', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-915-user-skills-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Synced cache copy must be ignored
  writeFileEnsure(
    path.join(
      homeDir,
      '.claude',
      'skills',
      'synced',
      'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa_bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
      'skill-creator',
      'SKILL.md'
    ),
    makeLongSkill('skill-creator', 513)
  );

  // User-managed skills across global & workspace roots must still warn
  const expectedWarnPaths = [
    path.join(homeDir, '.agents', 'skills', 'user-agents-skill', 'SKILL.md'),
    path.join(homeDir, '.claude', 'skills', 'user-claude-skill', 'SKILL.md'),
    path.join(homeDir, '.claude', 'skills', 'synced-custom', 'SKILL.md'),
    path.join(cwd, '.agents', 'skills', 'ws-agents-skill', 'SKILL.md'),
    path.join(cwd, '.claude', 'skills', 'ws-claude-skill', 'SKILL.md'),
    path.join(cwd, '.claude', 'skills', 'synced', 'SKILL.md'),
  ];
  for (const p of expectedWarnPaths) {
    writeFileEnsure(p, makeLongSkill(path.basename(path.dirname(p)), 510));
  }

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const bodyLineWarns = res.items.filter((it) => String(it.key || '').startsWith('instruction-size:skill-body-lines:'));
  const warnedPaths = new Set(bodyLineWarns.map((it) => it.path));

  assert.equal(bodyLineWarns.length, expectedWarnPaths.length);
  for (const p of expectedWarnPaths) {
    assert.ok(warnedPaths.has(p), `Expected skill-body-lines warning for ${p}`);
  }
  for (const w of bodyLineWarns) {
    assert.equal(w.kind, 'instruction-size');
    assert.equal(w.severity, 'warn');
  }
});

test('#915: skipping ~/.claude/skills/synced/ preserves walk budget for user skills in ~/.claude/skills/', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-915-walk-budget-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  // Fill synced cache with more entries than MAX_RULES_WALK_ENTRIES
  const syncedBatchDir = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    'skill-creator'
  );
  writeFileEnsure(path.join(syncedBatchDir, 'SKILL.md'), makeLongSkill('skill-creator', 520));
  for (let i = 0; i < MAX_RULES_WALK_ENTRIES + 50; i++) {
    writeFileEnsure(path.join(syncedBatchDir, `ref-${String(i).padStart(4, '0')}.md`), '# ref\n');
  }

  const userSkillPath = path.join(homeDir, '.claude', 'skills', 'zzz-user-skill', 'SKILL.md');
  writeFileEnsure(userSkillPath, makeLongSkill('zzz-user-skill', 505));

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const bodyLineWarns = res.items.filter((it) => String(it.key || '').startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyLineWarns.length, 1);
  assert.equal(bodyLineWarns[0].path, userSkillPath);
});

test('#915: excludes ~/.claude/skills/synced/ even when injected via opts.ecosystem.skills', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-915-eco-injected-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const syncedSkill = path.join(
    homeDir,
    '.claude',
    'skills',
    'synced',
    'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
    'skill-creator',
    'SKILL.md'
  );
  writeFileEnsure(syncedSkill, makeLongSkill('skill-creator', 513));

  const res = checkInstructionAndRulesHygiene({
    homeDir,
    cwd,
    ecosystem: {
      skills: [{ name: 'skill-creator', path: syncedSkill, paths: [syncedSkill] }],
    },
  });
  const bodyLineWarns = res.items.filter((it) => String(it.key || '').startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyLineWarns.length, 0);
});

test('#915: excludes synced cache when ~/.claude/skills is symlinked to ~/.agents/skills', (t) => {
  const { root, homeDir, cwd } = makeTempSandbox('hm-915-aliased-root-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const agentsSkillsDir = path.join(homeDir, '.agents', 'skills');
  fs.mkdirSync(agentsSkillsDir, { recursive: true });
  const claudeSkillsLink = path.join(homeDir, '.claude', 'skills');
  if (!tryCreateDirSymlink(agentsSkillsDir, claudeSkillsLink)) {
    t.skip('Symlink/junction creation not permitted in this environment');
    return;
  }

  writeFileEnsure(
    path.join(agentsSkillsDir, 'synced', 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', 'skill-creator', 'SKILL.md'),
    makeLongSkill('skill-creator', 513)
  );
  const userSkillPath = path.join(agentsSkillsDir, 'my-skill', 'SKILL.md');
  writeFileEnsure(userSkillPath, makeLongSkill('my-skill', 505));

  const res = checkInstructionAndRulesHygiene({ homeDir, cwd });
  const bodyLineWarns = res.items.filter((it) => String(it.key || '').startsWith('instruction-size:skill-body-lines:'));
  assert.equal(bodyLineWarns.length, 1);
  assert.equal(bodyLineWarns[0].path, userSkillPath);
});

test('#915: buildClaudeSyncedCacheRoots preserves lexical alias when homeDir differs from its canonical path', (t) => {
  const { root } = makeTempSandbox('hm-915-aliased-home-');
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));

  const realHome = path.join(root, 'real-home');
  const agentsSkillsDir = path.join(realHome, '.agents', 'skills');
  fs.mkdirSync(agentsSkillsDir, { recursive: true });
  const claudeSkillsLink = path.join(realHome, '.claude', 'skills');
  const aliasHome = path.join(root, 'alias-home');
  if (!tryCreateDirSymlink(agentsSkillsDir, claudeSkillsLink) || !tryCreateDirSymlink(realHome, aliasHome)) {
    t.skip('Symlink/junction creation not permitted in this environment');
    return;
  }

  const syncedRoots = buildClaudeSyncedCacheRoots(aliasHome);
  const aliasedAgentsSyncedSkill = path.join(
    aliasHome,
    '.agents',
    'skills',
    'synced',
    'ffffffff-ffff-4fff-8fff-ffffffffffff',
    'skill-creator',
    'SKILL.md'
  );
  const canonicalAgentsSyncedSkill = path.join(
    realHome,
    '.agents',
    'skills',
    'synced',
    'ffffffff-ffff-4fff-8fff-ffffffffffff',
    'skill-creator',
    'SKILL.md'
  );
  assert.equal(isClaudeSyncedSkillCachePath(aliasedAgentsSyncedSkill, syncedRoots), true);
  assert.equal(isClaudeSyncedSkillCachePath(canonicalAgentsSyncedSkill, syncedRoots), true);
});

test('#915: isClaudeSyncedSkillCachePath handles Windows and POSIX/WSL paths, casing, siblings, and traversal', () => {
  const winRoots = ['C:\\Users\\demo\\.claude\\skills\\synced'];
  assert.equal(
    isClaudeSyncedSkillCachePath(
      'C:\\Users\\demo\\.claude\\skills\\synced\\11111111-1111-4111-8111-111111111111_22222222-2222-4222-8222-222222222222\\skill-creator\\SKILL.md',
      winRoots,
      'win32'
    ),
    true
  );
  assert.equal(
    isClaudeSyncedSkillCachePath(
      'c:\\users\\demo\\.claude\\skills\\SYNCED\\uuid\\skill-creator\\SKILL.md',
      winRoots,
      'win32'
    ),
    true
  );
  assert.equal(
    isClaudeSyncedSkillCachePath('C:\\Users\\demo\\.claude\\skills\\synced-custom\\SKILL.md', winRoots, 'win32'),
    false
  );
  assert.equal(
    isClaudeSyncedSkillCachePath('C:\\Users\\demo\\.claude\\skills\\my-skill\\SKILL.md', winRoots, 'win32'),
    false
  );
  assert.equal(
    isClaudeSyncedSkillCachePath('C:\\Users\\demo\\.claude\\skills\\synced\\..\\my-skill\\SKILL.md', winRoots, 'win32'),
    false
  );

  const posixRoots = ['/home/demo/.claude/skills/synced'];
  assert.equal(
    isClaudeSyncedSkillCachePath(
      '/home/demo/.claude/skills/synced/55555555-5555-4555-8555-555555555555/skill-creator/SKILL.md',
      posixRoots,
      'linux'
    ),
    true
  );
  assert.equal(
    isClaudeSyncedSkillCachePath('/home/demo/.claude/skills/synced-custom/SKILL.md', posixRoots, 'linux'),
    false
  );
  assert.equal(
    isClaudeSyncedSkillCachePath('/home/demo/.claude/skills/synced/../my-skill/SKILL.md', posixRoots, 'linux'),
    false
  );
  assert.equal(isClaudeSyncedSkillCachePath('', posixRoots, 'linux'), false);
  assert.equal(isClaudeSyncedSkillCachePath('/home/demo/.claude/skills/synced/x/SKILL.md', [], 'linux'), false);
  assert.deepEqual(buildClaudeSyncedCacheRoots(''), []);
  assert.deepEqual(buildClaudeSyncedCacheRoots(null), []);
});
});

describe('doctor-readonly-plugin-cache-skills-1073', () => {
// #1073: Doctor & skill-budget handling of read-only Claude plugin cache skills
// (`~/.claude/plugins/cache/...` / `Claude (plugin)`).


function makeSandbox(prefix = 'hm-1073-') {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function registerClaudePlugin(homeDir, pluginId, installPath, version = '1.0.0') {
  const pluginsFile = path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json');
  let data = { plugins: {} };
  if (fs.existsSync(pluginsFile)) {
    data = JSON.parse(fs.readFileSync(pluginsFile, 'utf8'));
  }
  data.plugins[pluginId] = [{ installPath, version }];
  writeFile(pluginsFile, JSON.stringify(data, null, 2));
}

function makeSkillMd(name, { description = `Helper skill ${name}.`, bodyLines = 10, extraBody = '' } = {}) {
  const body = Array.from({ length: bodyLines }, (_, i) => `Step ${i + 1}: concise guidance for ${name}.`).join('\n');
  return `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n${body}\n${extraBody}`;
}

test('#1073: cross-platform read-only Claude plugin cache path & copy classification', () => {
  assert.equal(isReadOnlyPluginCachePath('/home/dev/.claude/plugins/cache/mkt/pkg/1.0.0/skills/a/SKILL.md'), true);
  assert.equal(isReadOnlyPluginCachePath('/Users/dev/.claude/plugins/cache/mkt/pkg/1.0.0/skills/a'), true);
  assert.equal(isReadOnlyPluginCachePath('C:\\Users\\dev\\.claude\\plugins\\cache\\mkt\\pkg\\1.0.0\\skills\\a\\SKILL.md'), true);
  assert.equal(isReadOnlyPluginCachePath('~/.claude/plugins/cache/mkt/pkg/1.0.0/skills/a/SKILL.md'), true);
  assert.equal(isReadOnlyPluginCachePath('/home/dev/.claude/skills/a/SKILL.md'), false);
  assert.equal(isReadOnlyPluginCachePath('/home/dev/.agents/skills/a/SKILL.md'), false);
  assert.equal(isReadOnlyPluginCachePath(''), false);
  assert.equal(isReadOnlyPluginCachePath(null), false);

  assert.equal(isReadOnlyPluginCacheSkill('Claude (plugin)', null), true);
  assert.equal(isReadOnlyPluginCacheSkill('claude (plugin)', '/tmp/other'), true);
  assert.equal(isReadOnlyPluginCacheSkill('Universal (~/.agents)', '/home/dev/.agents/skills/a/SKILL.md'), false);
  assert.equal(
    isReadOnlyPluginCacheSkill('Custom', 'C:\\Users\\dev\\.claude\\plugins\\cache\\m\\p\\1.0\\skills\\a\\SKILL.md'),
    true
  );

  // 1 editable + 1 plugin cache -> read-only conflict only
  const oneAndPlugin = classifySkillPluginCacheCopies({
    copyHashes: [
      { scope: 'Universal (~/.agents)', path: '/home/dev/.agents/skills/a/SKILL.md', hash: 'h1' },
      { scope: 'Claude (plugin)', path: '/home/dev/.claude/plugins/cache/m/p/1.0/skills/a/SKILL.md', hash: 'h2' },
    ],
  });
  assert.equal(oneAndPlugin.hasPluginCacheCopy, true);
  assert.equal(oneAndPlugin.editableCount, 1);
  assert.equal(oneAndPlugin.pluginCacheCount, 1);
  assert.equal(oneAndPlugin.onlyPluginCacheConflict, true);

  // 2 identical editable + 1 differing plugin cache -> only plugin cache differs
  const twoSameAndPlugin = classifySkillPluginCacheCopies({
    copyHashes: [
      { scope: 'Universal (~/.agents)', path: '/home/dev/.agents/skills/a/SKILL.md', hash: 'h1' },
      { scope: 'Claude (~/.claude)', path: '/home/dev/.claude/skills/a/SKILL.md', hash: 'h1' },
      { scope: 'Claude (plugin)', path: '/home/dev/.claude/plugins/cache/m/p/1.0/skills/a/SKILL.md', hash: 'h2' },
    ],
  });
  assert.equal(twoSameAndPlugin.onlyPluginCacheConflict, true);

  // 2 differing editable + 1 plugin cache -> editable copies still syncable
  const twoDiffAndPlugin = classifySkillPluginCacheCopies({
    copyHashes: [
      { scope: 'Universal (~/.agents)', path: '/home/dev/.agents/skills/a/SKILL.md', hash: 'h1' },
      { scope: 'Claude (~/.claude)', path: '/home/dev/.claude/skills/a/SKILL.md', hash: 'h3' },
      { scope: 'Claude (plugin)', path: '/home/dev/.claude/plugins/cache/m/p/1.0/skills/a/SKILL.md', hash: 'h2' },
    ],
  });
  assert.equal(twoDiffAndPlugin.onlyPluginCacheConflict, false);

  // Synthetic fixture with scopes + paths only (no copyHashes)
  const synthetic = classifySkillPluginCacheCopies({
    scopes: ['Universal (~/.agents)', 'Claude (plugin)'],
    paths: ['/home/dev/.agents/skills/a/SKILL.md', '/home/dev/.claude/plugins/cache/m/p/1.0/skills/a/SKILL.md'],
  });
  assert.equal(synthetic.onlyPluginCacheConflict, true);
});

test('#1073: multiple identical plugin-cache duplicates group into one [INFO] notice with zero leaked refusal errors', async (t) => {
  const sb = makeSandbox('hm-1073-group-dup-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'mkt-demo', 'pack-demo', '2.0.0');
  const names = ['alpha-skill', 'beta-skill', 'gamma-skill', 'delta-skill', 'epsilon-skill', 'zeta-skill'];
  for (const name of names) {
    const content = makeSkillMd(name, { bodyLines: 12 });
    writeFile(path.join(sb.homeDir, '.agents', 'skills', name, 'SKILL.md'), content);
    writeFile(path.join(pluginRoot, 'skills', name, 'SKILL.md'), content);
  }
  registerClaudePlugin(sb.homeDir, 'pack-demo@mkt-demo', pluginRoot, '2.0.0');

  const skills = scanSkills({ homeDir: sb.homeDir, cwd: sb.homeDir });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });

  const dupItems = diag.items.filter((it) => it.kind === 'skill-duplicate');
  assert.equal(dupItems.length, 1, 'multiple plugin-cache duplicates must collapse into one grouped summary');
  const grouped = dupItems[0];
  assert.equal(grouped.key, 'skill-dup-group:claude-plugin-cache');
  assert.equal(grouped.severity, 'info');
  assert.equal(grouped.fixTier, 'manual-guided');
  assert.equal(grouped.readOnlyPluginCache, true);
  assert.equal(getItemFixTier(grouped), 'manual-guided');
  assert.equal(isItemAutoFixable(grouped), false);
  assert.deepEqual(grouped.skillNames, [...names].sort());
  assert.match(grouped.title, /6 skills also in read-only Claude plugin cache/i);
  assert.match(grouped.detail, /\(\+1 more\)/);
  assert.match(grouped.detail, /keep one copy|disable the duplicate plugin/i);
  assert.doesNotMatch(grouped.detail, /Refusing skill directory outside known skill roots/i);
  assert.doesNotMatch(grouped.detail, /hm skills sync|\[f\]/i);

  // Full Markdown report must also never leak the internal refusal string.
  const report = buildDoctorReport({ harnesses: [], diagnostics: diag, homeDir: sb.homeDir });
  assert.doesNotMatch(report, /Refusing skill directory outside known skill roots/i);
  assert.match(report, /\*\*\[INFO\]\*\* `skill-duplicate`/);

  // Tier 2 batch planner must never enqueue the grouped manual-guided item.
  const batch = await planDoctorFixes(diag, { homeDir: sb.homeDir });
  assert.equal(batch.tier2.some((p) => p.kind === 'skill-duplicate'), false);

  // Direct fixer call on the grouped item skips cleanly without throwing or leaking refusals.
  const direct = await planDoctorFix(grouped, { homeDir: sb.homeDir });
  assert.equal(direct.status, 'skipped');
  assert.doesNotMatch(direct.reason || '', /Refusing skill directory/i);

  // Tier 3 remediation steps never suggest hm skills sync or [f].
  const steps = buildTier3RemediationSteps(grouped, { homeDir: sb.homeDir });
  assert.ok(steps.length >= 2);
  assert.doesNotMatch(steps.join(' '), /hm skills sync|\[f\]|Refusing skill directory/i);
});

test('#1073: single plugin-cache duplicate downgrades to [INFO] manual-guided, while 3-copy editable+plugin stays fixable without refusal leaks', async (t) => {
  const sb = makeSandbox('hm-1073-single-tri-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'mkt-demo', 'pack-demo', '1.0.0');
  const soloMd = makeSkillMd('solo-plugin-dup', { bodyLines: 8 });
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'solo-plugin-dup', 'SKILL.md'), soloMd);
  writeFile(path.join(pluginRoot, 'skills', 'solo-plugin-dup', 'SKILL.md'), soloMd);

  const triMd = makeSkillMd('tri-editable-plus-plugin', { bodyLines: 8 });
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'tri-editable-plus-plugin', 'SKILL.md'), triMd);
  writeFile(path.join(sb.homeDir, '.claude', 'skills', 'tri-editable-plus-plugin', 'SKILL.md'), triMd);
  writeFile(path.join(pluginRoot, 'skills', 'tri-editable-plus-plugin', 'SKILL.md'), triMd);
  registerClaudePlugin(sb.homeDir, 'pack-demo@mkt-demo', pluginRoot, '1.0.0');

  const skills = scanSkills({ homeDir: sb.homeDir, cwd: sb.homeDir });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });

  const solo = diag.items.find((it) => it.key === 'skill-dup:solo-plugin-dup');
  assert.ok(solo, 'single plugin-cache duplicate must emit an info finding');
  assert.equal(solo.severity, 'info');
  assert.equal(solo.fixTier, 'manual-guided');
  assert.equal(solo.readOnlyPluginCache, true);
  assert.equal(isItemAutoFixable(solo), false);
  assert.doesNotMatch(solo.detail, /Refusing skill directory outside known skill roots/i);
  assert.equal(solo.actions.includes('symlink-skill-dup'), false);
  assert.equal(solo.actions.includes('remove-skill-dup'), false);

  const soloPlan = await planDoctorFix(solo, { homeDir: sb.homeDir });
  assert.equal(soloPlan.status, 'skipped');
  assert.doesNotMatch(soloPlan.reason || '', /Refusing skill directory/i);

  // 3-copy group: ~/.agents + ~/.claude are still editable and fixable; plugin cache is skipped cleanly.
  const tri = diag.items.find((it) => it.key === 'skill-dup:tri-editable-plus-plugin');
  assert.ok(tri, '3-copy group with 2 editable copies must remain fixable skill-duplicate');
  assert.equal(tri.severity, 'warn');
  assert.equal(getItemFixTier(tri), 'confirm-with-diff');
  assert.equal(isItemAutoFixable(tri), true);

  const triPlan = await planDoctorFix(tri, { homeDir: sb.homeDir });
  assert.equal(triPlan.status, 'planned');
  assert.deepEqual(triPlan.duplicateDirs, [path.join(sb.homeDir, '.claude', 'skills', 'tri-editable-plus-plugin')]);
  const skippedText = (triPlan.skippedReasons || []).join(' ');
  assert.match(skippedText, /read-only Claude plugin cache/i);
  assert.doesNotMatch(skippedText, /Refusing skill directory/i);
});

test('#1073: read-only skill-override (modified SKILL.md and companion-diff) never recommends hm skills sync or [f]', async (t) => {
  const sb = makeSandbox('hm-1073-override-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'mkt-demo', 'pack-demo', '3.0.0');

  // Case 1: modified SKILL.md between ~/.agents and Claude (plugin)
  writeFile(
    path.join(sb.homeDir, '.agents', 'skills', 'verification-before-completion', 'SKILL.md'),
    makeSkillMd('verification-before-completion', { extraBody: 'Local custom edit.\n' })
  );
  writeFile(
    path.join(pluginRoot, 'skills', 'verification-before-completion', 'SKILL.md'),
    makeSkillMd('verification-before-completion', { extraBody: 'Upstream plugin text.\n' })
  );

  // Case 2: identical SKILL.md, companion file differs between ~/.agents and Claude (plugin)
  const compMd = makeSkillMd('companion-plugin-skill', { bodyLines: 6 });
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'companion-plugin-skill', 'SKILL.md'), compMd);
  writeFile(path.join(sb.homeDir, '.agents', 'skills', 'companion-plugin-skill', 'README.md'), 'Local notes\n');
  writeFile(path.join(pluginRoot, 'skills', 'companion-plugin-skill', 'SKILL.md'), compMd);
  writeFile(path.join(pluginRoot, 'skills', 'companion-plugin-skill', 'README.md'), 'Plugin notes\n');

  // Case 3: 2 differing editable copies + 1 plugin cache copy -> still Tier 2 fixable for editable copies
  writeFile(
    path.join(sb.homeDir, '.agents', 'skills', 'three-way-override', 'SKILL.md'),
    makeSkillMd('three-way-override', { extraBody: 'Agents version.\n' })
  );
  writeFile(
    path.join(sb.homeDir, '.claude', 'skills', 'three-way-override', 'SKILL.md'),
    makeSkillMd('three-way-override', { extraBody: 'Claude editable version.\n' })
  );
  writeFile(
    path.join(pluginRoot, 'skills', 'three-way-override', 'SKILL.md'),
    makeSkillMd('three-way-override', { extraBody: 'Plugin cache version.\n' })
  );

  registerClaudePlugin(sb.homeDir, 'pack-demo@mkt-demo', pluginRoot, '3.0.0');

  const skills = scanSkills({ homeDir: sb.homeDir, cwd: sb.homeDir });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });

  for (const name of ['verification-before-completion', 'companion-plugin-skill']) {
    const item = diag.items.find((it) => it.key === `skill-override:${name}`);
    assert.ok(item, `expected skill-override for ${name}`);
    assert.equal(item.severity, 'info');
    assert.equal(item.fixTier, 'manual-guided');
    assert.equal(item.readOnlyPluginCache, true);
    assert.equal(getItemFixTier(item), 'manual-guided');
    assert.equal(isItemAutoFixable(item), false);
    assert.doesNotMatch(item.detail, /hm skills sync/i, `${name} must never suggest hm skills sync`);
    assert.doesNotMatch(item.detail, /press \[f\]/i, `${name} must never suggest [f]`);
    assert.match(item.detail, /keep one copy|disable the duplicate plugin/i);
    assert.match(item.detail, new RegExp(`hm skills --diff ${name}`));

    // Tier 3 guidance steps must also avoid hm skills sync / [f]
    const steps = buildTier3RemediationSteps(item, { homeDir: sb.homeDir });
    assert.doesNotMatch(steps.join(' '), /hm skills sync|press \[f\]/i);
    assert.match(steps.join(' '), /keep one copy|disable the duplicate Claude plugin/i);

    // Fixer plan must skip cleanly without leaking Refusing skill directory
    const plan = await planDoctorFix(item, { homeDir: sb.homeDir });
    assert.equal(plan.status, 'skipped');
    assert.doesNotMatch(plan.reason || '', /Refusing skill directory/i);
    assert.doesNotMatch((plan.warnings || []).join(' '), /Refusing skill directory/i);

    // TUI inspector must not advertise [f] resolve
    const inspector = buildDoctorInspectorPanel({ doctorDiagnostics: diag }, item, 90, 24).join('\n');
    assert.doesNotMatch(inspector, /\[f\].*resolve/i);
  }

  // Case 3: 2 differing editable copies stay confirm-with-diff and skip plugin cache without leaking refusal
  const threeWay = diag.items.find((it) => it.key === 'skill-override:three-way-override');
  assert.ok(threeWay);
  assert.equal(getItemFixTier(threeWay), 'confirm-with-diff');
  assert.equal(isItemAutoFixable(threeWay), true);
  assert.match(threeWay.detail, /hm skills sync three-way-override/);
  const threePlan = await planDoctorFix(threeWay, { homeDir: sb.homeDir, confirmAmbiguous: true });
  assert.equal(threePlan.status, 'planned');
  assert.doesNotMatch((threePlan.warnings || []).join(' '), /Refusing skill directory/i);
});

test('#1073: skill-budget deduplicates identical SKILL.md across user roots and plugin caches and downgrades immutable plugin findings to info', async (t) => {
  const sb = makeSandbox('hm-1073-budget-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'mkt-demo', 'pack-demo', '4.0.0');

  // 1. Identical monolithic SKILL.md in BOTH ~/.agents/skills and Claude plugin cache
  const sharedMonoMd = makeSkillMd('brainstorming', { bodyLines: 320 });
  const sharedAgentsPath = path.join(sb.homeDir, '.agents', 'skills', 'brainstorming', 'SKILL.md');
  const sharedPluginPath = path.join(pluginRoot, 'skills', 'brainstorming', 'SKILL.md');
  writeFile(sharedAgentsPath, sharedMonoMd);
  writeFile(sharedPluginPath, sharedMonoMd);

  // 2. Oversized description (>1024 chars) ONLY in read-only plugin cache
  const overDescMd = makeSkillMd('resupply', { description: 'd'.repeat(SPEC_MAX_DESCRIPTION_CHARS + 120), bodyLines: 10 });
  const overDescPluginPath = path.join(pluginRoot, 'skills', 'resupply', 'SKILL.md');
  writeFile(overDescPluginPath, overDescMd);

  // 3. Monolithic body ONLY in read-only plugin cache
  const pluginMonoMd = makeSkillMd('model-gateway', { bodyLines: 330 });
  const pluginMonoPath = path.join(pluginRoot, 'skills', 'model-gateway', 'SKILL.md');
  writeFile(pluginMonoPath, pluginMonoMd);

  // 4. Diverged monolithic skill: different content in ~/.agents vs plugin cache -> editable warn + plugin info
  const divAgentsMd = makeSkillMd('diverged-mono', { bodyLines: 315, extraBody: 'Local custom section.\n' });
  const divPluginMd = makeSkillMd('diverged-mono', { bodyLines: 325, extraBody: 'Upstream plugin section.\n' });
  const divAgentsPath = path.join(sb.homeDir, '.agents', 'skills', 'diverged-mono', 'SKILL.md');
  const divPluginPath = path.join(pluginRoot, 'skills', 'diverged-mono', 'SKILL.md');
  writeFile(divAgentsPath, divAgentsMd);
  writeFile(divPluginPath, divPluginMd);

  registerClaudePlugin(sb.homeDir, 'pack-demo@mkt-demo', pluginRoot, '4.0.0');

  const skills = scanSkills({ homeDir: sb.homeDir, cwd: sb.homeDir, measureDisclosure: true });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });

  // 1. brainstorming: deduplicated to ONE finding on the editable ~/.agents copy (not duplicated in plugin cache)
  const brainFindings = diag.items.filter(
    (it) => it.kind === 'skill-budget' && it.title.includes('brainstorming')
  );
  assert.equal(brainFindings.length, 1, 'identical SKILL.md across user root and plugin cache must emit only 1 finding');
  assert.equal(brainFindings[0].path, sharedAgentsPath);
  assert.equal(brainFindings[0].severity, 'warn');
  assert.equal(brainFindings[0].readOnlyPluginCache, undefined);

  // Verify dedup STILL keeps the editable user copy even when plugin copy comes FIRST in input array
  const copies = skillCopiesFromScan(attachSkillDisclosure(skills));
  const reversed = [...copies].reverse();
  const lintReversed = lintSkillDisclosure({ skills: reversed });
  const brainReversed = lintReversed.filter((it) => it.kind === 'skill-budget' && it.title.includes('brainstorming'));
  assert.equal(brainReversed.length, 1);
  assert.equal(brainReversed[0].path, sharedAgentsPath, 'editable user copy must win over plugin cache regardless of input order');
  assert.equal(brainReversed[0].severity, 'warn');

  // 2. resupply (plugin-only >1024 char description): downgraded from error -> info with upstream guidance
  const resupply = diag.items.find((it) => it.kind === 'skill-budget' && it.title.includes('resupply'));
  assert.ok(resupply, 'plugin-only oversized description should still surface as info');
  assert.equal(resupply.severity, 'info');
  assert.equal(resupply.fixTier, 'manual-guided');
  assert.equal(resupply.readOnlyPluginCache, true);
  assert.equal(getItemFixTier(resupply), 'manual-guided');
  assert.equal(isItemAutoFixable(resupply), false);
  assert.equal(skillDisclosureFixTier(resupply), null);
  assert.match(resupply.detail, /read-only Claude plugin cache/i);
  assert.match(resupply.detail, /report upstream|disable the plugin/i);
  assert.doesNotMatch(resupply.detail, /move detail into the SKILL\.md body/i);

  // Lint summary must not fail with errors for read-only plugin cache findings
  const pluginOnlyLint = lintSkillDisclosure({
    skills: copies.filter((c) => c.name === 'resupply' || c.name === 'model-gateway'),
  });
  const summary = summarizeSkillLint(pluginOnlyLint);
  assert.equal(summary.errors, 0);
  assert.equal(summary.warnings, 0);
  assert.equal(summary.info, 2);
  assert.equal(summary.exitCode, 0);

  // 3. model-gateway (plugin-only monolithic body): downgraded from warn -> info, NOT Tier 2 auto-splittable
  const gateway = diag.items.find((it) => it.kind === 'skill-budget' && it.title.includes('model-gateway'));
  assert.ok(gateway);
  assert.equal(gateway.severity, 'info');
  assert.equal(gateway.fixTier, 'manual-guided');
  assert.equal(gateway.readOnlyPluginCache, true);
  assert.equal(skillDisclosureFixTier(gateway), null);
  assert.equal(isItemAutoFixable(gateway), false);
  assert.match(gateway.detail, /read-only Claude plugin cache/i);
  assert.doesNotMatch(gateway.detail, /Move deep material into references\/\*\.md/i);
  const splitPlan = await planDoctorFix(gateway, { homeDir: sb.homeDir });
  assert.equal(splitPlan.status, 'skipped');

  // 4. diverged-mono: different contents -> 1 warn (editable) + 1 info (plugin cache)
  const divFindings = diag.items.filter(
    (it) => it.kind === 'skill-budget' && it.title.includes('diverged-mono')
  );
  assert.equal(divFindings.length, 2);
  const divEditable = divFindings.find((it) => it.path === divAgentsPath);
  const divPlugin = divFindings.find((it) => it.path === divPluginPath);
  assert.equal(divEditable?.severity, 'warn');
  assert.equal(divPlugin?.severity, 'info');
  assert.equal(divPlugin?.readOnlyPluginCache, true);

  // 5. discovery-tokens:claude must not promote a read-only plugin cache candidate to Tier 2
  const pluginOnlyCopies = copies.filter((c) => c.name === 'resupply');
  const pluginBudget = computeSkillContextBudget({ skills: pluginOnlyCopies });
  const discFindings = lintSkillDisclosure({
    skills: pluginOnlyCopies,
    budget: pluginBudget,
    limits: { maxDiscoveryTokens: 10 },
  });
  const discClaude = discFindings.find((it) => it.key === 'skill-budget:discovery-tokens:claude');
  assert.ok(discClaude);
  assert.equal(skillDisclosureFixTier(discClaude), null, 'must not offer Tier 2 edit on plugin-cache candidateSkillPath');
});

test('#1073: in-memory Doctor worker parity and simulated Windows paths', () => {
  const winAgents = 'C:\\Users\\dev\\.agents\\skills\\s1\\SKILL.md';
  const winPlugin = 'C:\\Users\\dev\\.claude\\plugins\\cache\\mkt\\pack\\1.0\\skills\\s1\\SKILL.md';
  const winAgents2 = 'C:\\Users\\dev\\.agents\\skills\\s2\\SKILL.md';
  const winPlugin2 = 'C:\\Users\\dev\\.claude\\plugins\\cache\\mkt\\pack\\1.0\\skills\\s2\\SKILL.md';
  const winOvAgents = 'C:\\Users\\dev\\.agents\\skills\\ov1\\SKILL.md';
  const winOvPlugin = 'C:\\Users\\dev\\.claude\\plugins\\cache\\mkt\\pack\\1.0\\skills\\ov1\\SKILL.md';

  const ecosystem = {
    skills: [
      {
        name: 's1',
        scopes: ['Universal (~/.agents)', 'Claude (plugin)'],
        paths: [winAgents, winPlugin],
        physicalCopyCount: 2,
        duplicateStatus: 'identical',
      },
      {
        name: 's2',
        scopes: ['Universal (~/.agents)', 'Claude (plugin)'],
        paths: [winAgents2, winPlugin2],
        physicalCopyCount: 2,
        duplicateStatus: 'identical',
      },
      {
        name: 'ov1',
        scopes: ['Universal (~/.agents)', 'Claude (plugin)'],
        paths: [winOvAgents, winOvPlugin],
        physicalCopyCount: 2,
        duplicateStatus: 'override',
      },
    ],
  };

  const mem = computeInMemoryDoctorDiagnostics({ harnesses: [], ecosystem, pinnedSkillOverrides: {} });
  const dups = mem.items.filter((it) => it.kind === 'skill-duplicate');
  assert.equal(dups.length, 1);
  assert.equal(dups[0].severity, 'info');
  assert.equal(dups[0].fixTier, 'manual-guided');
  assert.equal(dups[0].readOnlyPluginCache, true);

  const ov = mem.items.find((it) => it.key === 'skill-override:ov1');
  assert.ok(ov);
  assert.equal(ov.severity, 'info');
  assert.equal(ov.fixTier, 'manual-guided');
  assert.equal(ov.readOnlyPluginCache, true);
  assert.doesNotMatch(ov.detail, /hm skills sync|press \[f\]/i);

  // checkEcosystemHealth synthetic Windows paths also stay clean without disk access
  const health = checkEcosystemHealth(ecosystem, { platform: 'win32' });
  const hDups = health.items.filter((it) => it.kind === 'skill-duplicate');
  assert.equal(hDups.length, 1);
  assert.equal(hDups[0].key, 'skill-dup-group:claude-plugin-cache');
  assert.equal(hDups[0].severity, 'info');
  assert.equal(hDups[0].readOnlyPluginCache, true);

  // In-memory worker keeps 2 identical editable copies + 1 identical plugin copy actionable (Tier 2 warn)
  const triMem = computeInMemoryDoctorDiagnostics({
    harnesses: [],
    ecosystem: {
      skills: [{
        name: 'tri-mem',
        scopes: ['Universal (~/.agents)', 'Claude (~/.claude)', 'Claude (plugin)'],
        paths: [winAgents, 'C:\\Users\\dev\\.claude\\skills\\s1\\SKILL.md', winPlugin],
        copyHashes: [
          { scope: 'Universal (~/.agents)', path: winAgents, hash: 'same' },
          { scope: 'Claude (~/.claude)', path: 'C:\\Users\\dev\\.claude\\skills\\s1\\SKILL.md', hash: 'same' },
          { scope: 'Claude (plugin)', path: winPlugin, hash: 'same' },
        ],
        physicalCopyCount: 3,
        duplicateStatus: 'identical',
      }],
    },
    pinnedSkillOverrides: {},
  });
  const triMemDup = triMem.items.find((it) => it.key === 'skill-dup:tri-mem');
  assert.ok(triMemDup, '2 identical editable + 1 plugin copy must stay actionable in worker');
  assert.equal(triMemDup.severity, 'warn');
  assert.equal(triMemDup.fixTier, 'confirm-with-diff');
});
});
