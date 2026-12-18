import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  extractFrontmatterRaw,
  parseMarkdownH2Sections,
  slugifyHeading,
  buildSkillSplitPreview,
  planSkillSplit,
  applySkillSplit,
} from '../../src/ecosystem/skill-split.js';
import {
  parseGlobListInput,
  suggestCursorGlobs,
  transformCursorMdcLazyLoad,
  transformClaudeSkillLazyLoad,
  planCursorRuleLazyLoad,
  planClaudeSkillLazyLoad,
  applyFrontmatterToggle,
} from '../../src/ecosystem/lazy-load-toggles.js';
import { parseMdcFrontmatter, auditRulesBudget } from '../../src/ecosystem/rules.js';
import { parseSkillDisclosure, measureSkillFile, collectWorkspaceSkills } from '../../src/ecosystem/skill-tiers.js';
import { computeSkillContextBudget, lintSkillDisclosure } from '../../src/ecosystem/skill-budget.js';
import { restoreBackupSnapshot } from '../../src/backup.js';
import {
  FIX_TIERS,
  FIXABLE_DOCTOR_KINDS,
  getItemFixTier,
  planDoctorFix,
  planDoctorFixes,
  applyDoctorFix,
} from '../../src/doctor-fixers.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox() {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-743-'));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'repo');
  const configDir = path.join(root, 'config');
  const backupDir = path.join(root, 'backups');
  for (const d of [homeDir, cwd, configDir, backupDir, path.join(cwd, '.git')]) {
    fs.mkdirSync(d, { recursive: true });
  }
  return { root, homeDir, cwd, configDir, backupDir };
}

function rmTemp(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function writeFile(filePath, text) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, text, 'utf8');
  return filePath;
}

function buildMonolithicSkill({
  name = 'deploy-helper',
  description = 'Helps run release deployments safely.',
  extraFrontmatter = 'version: 1.4.0\nauthor: test-author\nmetadata:\n  team: platform\n  tier: internal\ncustom_flag: enabled',
  eol = '\n',
  refLines = 180,
  exampleLines = 160,
  includeFenceHeading = true,
} = {}) {
  const fm = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    ...(extraFrontmatter ? extraFrontmatter.split('\n') : []),
    '---',
  ].join(eol);

  const overview = [
    `# ${name}`,
    '',
    'Use this skill to run safe staged deployments.',
    '',
    '## Overview',
    '',
    '1. Verify release checks.',
    '2. Confirm target environment.',
    '3. Follow the references below as needed.',
  ].join(eol);

  const fenceBlock = includeFenceHeading
    ? ['```markdown', '## Not A Real Heading Inside Code Fence', 'example line', '```']
    : [];

  const apiRefBody = [
    '## API Reference',
    '',
    '### Authentication',
    'Pass a short-lived token in headers.',
    ...fenceBlock,
    '### Endpoints',
    ...Array.from({ length: refLines }, (_, i) => `- Endpoint detail line ${i + 1}: describe status and retry behavior.`),
  ].join(eol);

  const examplesBody = [
    '## Usage Examples',
    '',
    '### Staging Rollout',
    ...Array.from({ length: exampleLines }, (_, i) => `- Example walkthrough step ${i + 1}: verify rollout health.`),
  ].join(eol);

  return `${fm}${eol}${overview}${eol}${eol}${apiRefBody}${eol}${eol}${examplesBody}${eol}`;
}

function runCli(args, sb) {
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: sb.cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      HOME: sb.homeDir,
      USERPROFILE: sb.homeDir,
      XDG_CONFIG_HOME: sb.configDir,
      HM_CONFIG_DIR: sb.configDir,
      HM_BACKUP_DIR: sb.backupDir,
      HM_NO_COLOR: '1',
      NO_COLOR: '1',
    },
  });
}

// ── 1. Pure skill splitter tests ──────────────────────────────────────────

test('#743 skill-split: preserves exact frontmatter, skips fenced headings, and leaves lean router with read-when conditions', () => {
  const raw = buildMonolithicSkill({ eol: '\r\n' });
  const fmBefore = extractFrontmatterRaw(raw);
  assert.equal(fmBefore.hasFrontmatter, true);
  assert.equal(fmBefore.eol, '\r\n');

  const parsed = parseMarkdownH2Sections(fmBefore.body, fmBefore.bodyStartLine);
  assert.deepEqual(
    parsed.sections.map((s) => s.title),
    ['Overview', 'API Reference', 'Usage Examples'],
    'headings inside fenced code blocks must not be parsed as H2 sections'
  );

  const preview = buildSkillSplitPreview(raw, { fallbackName: 'deploy-helper' });
  assert.equal(preview.ok, true);
  assert.equal(preview.status, 'planned');
  assert.equal(preview.refFiles.length, 2);
  assert.deepEqual(preview.refFiles.map((r) => r.relPath), ['references/api-reference.md', 'references/usage-examples.md']);
  assert.ok(preview.afterText.includes('[API Reference](references/api-reference.md) — Read when '));
  assert.ok(preview.afterText.includes('[Usage Examples](references/usage-examples.md) — Read when '));
  assert.ok(preview.afterText.includes('## Overview'), 'core Overview section stays inline');
  assert.ok(preview.afterText.includes('custom_flag: enabled'), 'custom frontmatter preserved');
  assert.ok(preview.afterText.includes('  team: platform'), 'nested metadata preserved');
  assert.equal(preview.verification.frontmatterPreserved, true);
  assert.deepEqual(preview.verification.brokenLinks, []);
  assert.equal(preview.verification.passesMaxBodyLines, true);
  assert.ok(preview.metrics.afterBodyLines < 50, `expected lean router, got ${preview.metrics.afterBodyLines} lines`);

  // Idempotency: re-running on the split router yields noop.
  const second = buildSkillSplitPreview(preview.afterText, {
    fallbackName: 'deploy-helper',
    existingRefFiles: preview.refFiles.map((r) => `${r.slug}.md`),
  });
  assert.equal(second.status, 'noop');

  // Relative links inside moved sections are rewritten for `references/<slug>.md`, skipping fences.
  const withLinks = [
    '---', 'name: linked', 'description: test', '---',
    '# Linked', '', '## API Reference',
    'See [helper](scripts/run.sh) and [extra](references/extra.md).',
    '```md', '[fenced](scripts/fenced.sh)', '```',
    ...Array.from({ length: 20 }, (_, i) => `- line ${i}`),
    '',
  ].join('\n');
  const linkedPreview = buildSkillSplitPreview(withLinks, { fallbackName: 'linked' });
  assert.equal(linkedPreview.status, 'planned');
  assert.ok(linkedPreview.refFiles[0].content.includes('[helper](../scripts/run.sh)'));
  assert.ok(linkedPreview.refFiles[0].content.includes('[extra](extra.md)'));
  assert.ok(linkedPreview.refFiles[0].content.includes('[fenced](scripts/fenced.sh)'));
});

test('#743 slugifyHeading: handles Windows reserved names, diacritics, and collision disambiguation', () => {
  const used = new Set();
  const existing = new Set(['api-reference.md']);
  assert.equal(slugifyHeading('CON', 0, used, existing), 'con-ref');
  assert.equal(slugifyHeading('NUL', 1, used, existing), 'nul-ref');
  assert.equal(slugifyHeading('API Reference', 2, used, existing), 'api-reference-2');
  assert.equal(slugifyHeading('API Reference', 3, used, existing), 'api-reference-3');
  assert.equal(slugifyHeading('Café Guide', 4, used, existing), 'cafe-guide');
  assert.equal(slugifyHeading('!!!', 5, used, existing), 'section-6');
});

// ── 2. Disk round-trip, dry-run, backup/rollback, 0600, TOCTOU, symlinks ──

test('#743 skill-split round-trip: dry-run, 0600 atomic writes, #259 backup/rollback, and zero-error lint', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillFile = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'deploy-helper', 'SKILL.md'),
    buildMonolithicSkill()
  );
  const originalContent = fs.readFileSync(skillFile, 'utf8');
  const skillDir = path.dirname(skillFile);

  // Plan + dry-run must not mutate disk.
  const plan = planSkillSplit(skillFile);
  assert.equal(plan.status, 'planned');
  assert.ok(plan.diffText.includes('-## API Reference'));
  assert.ok(plan.diffText.includes('+## References'));

  const dryRes = await applySkillSplit(plan, { dryRun: true, backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(dryRes.ok, true);
  assert.equal(dryRes.dryRun, true);
  assert.equal(fs.existsSync(path.join(skillDir, 'references')), false);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), originalContent);

  // Apply behind #259 backup.
  const applied = await applySkillSplit(plan, { backupDir: sb.backupDir, homeDir: sb.homeDir, configDir: sb.configDir });
  assert.equal(applied.ok, true, applied.error);
  assert.equal(applied.status, 'applied');
  assert.ok(applied.backupId, 'must record #259 backup snapshot ID');
  assert.equal(applied.lintVerification.ok, true);
  assert.deepEqual(applied.lintVerification.danglingReferences, []);
  assert.equal(applied.lintVerification.errors, 0);
  assert.equal(applied.lintVerification.warnings, 0);

  for (const rel of applied.createdFiles) {
    const abs = path.join(skillDir, rel);
    assert.ok(fs.existsSync(abs), `expected created file ${rel}`);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(abs).mode & 0o777, 0o600, `${rel} must have 0600 mode`);
    }
  }
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(skillFile).mode & 0o777, 0o600, 'SKILL.md must have 0600 mode');
  }

  // Verify progressive-disclosure lint passes cleanly with zero broken references.
  const measured = measureSkillFile(skillFile, { fallbackName: 'deploy-helper', containmentRoots: [sb.cwd] });
  assert.ok(measured);
  assert.equal(measured.danglingReferences.length, 0);
  assert.equal(measured.tier3.referencesFiles, 2);
  const lintItems = lintSkillDisclosure({
    skills: [{ name: measured.name, scope: '.claude/skills', path: skillFile, harnessIds: ['claude'], disclosure: measured }],
  });
  assert.equal(lintItems.length, 0, `expected zero lint findings after split, got: ${JSON.stringify(lintItems)}`);

  // Rollback via backup snapshot restores exact original SKILL.md.
  const restored = restoreBackupSnapshot(applied.backupId, {
    backupDir: sb.backupDir,
    homeDir: sb.homeDir,
    extraAllowedRoots: [skillDir],
  });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), originalContent);
});

test('#743 skill-split safety: backup failure aborts cleanly, TOCTOU blocks stale apply, and symlinked references/ is refused', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillFile = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'guarded', 'SKILL.md'),
    buildMonolithicSkill({ name: 'guarded' })
  );
  const skillDir = path.dirname(skillFile);
  const original = fs.readFileSync(skillFile, 'utf8');

  // 1. Backup failure must abort before touching disk.
  const plan1 = planSkillSplit(skillFile);
  assert.equal(plan1.status, 'planned');
  const failedBackup = await applySkillSplit(plan1, {
    invokeBackup: async () => ({ ok: false, error: 'backup store unavailable' }),
  });
  assert.equal(failedBackup.ok, false);
  assert.match(failedBackup.error, /Pre-mutation backup failed/);
  assert.equal(fs.existsSync(path.join(skillDir, 'references')), false);
  assert.equal(fs.readFileSync(skillFile, 'utf8'), original);

  // 2. Concurrent edit between plan and apply (TOCTOU) must fail cleanly.
  fs.writeFileSync(skillFile, `${original}\n<!-- concurrent edit -->\n`, 'utf8');
  const staleRes = await applySkillSplit(plan1, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(staleRes.ok, false);
  assert.match(staleRes.error, /changed on disk since preview/i);
  assert.equal(fs.existsSync(path.join(skillDir, 'references')), false);

  // 3. Remote UNC path is rejected.
  const uncPlan = planSkillSplit('\\\\server\\share\\skill\\SKILL.md');
  assert.equal(uncPlan.ok, false);
  assert.match(uncPlan.error, /remote|UNC/i);

  // 4. Symlinked references/ directory is rejected.
  const outsideDir = path.join(sb.root, 'outside-refs');
  fs.mkdirSync(outsideDir, { recursive: true });
  let linked = false;
  try {
    fs.symlinkSync(outsideDir, path.join(skillDir, 'references'), process.platform === 'win32' ? 'junction' : 'dir');
    linked = true;
  } catch {
    // Symlinks unavailable in this environment; skip symlink assertion.
  }
  if (linked) {
    const symPlan = planSkillSplit(skillFile);
    assert.equal(symPlan.ok, false);
    assert.match(symPlan.error, /symlinked references/i);
  }
});

// ── 3. Cursor .mdc and Claude SKILL.md frontmatter lazy-load toggles ──────

test('#743 Cursor .mdc lazy-load toggle: suggested & explicit globs, metadata preservation, backup/rollback', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const mdcPath = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'typescript.mdc'),
    '---\ndescription: TypeScript coding standards\nauthor: team-core\nalwaysApply: true\n---\n\nAlways use strict types.\n'
  );
  const original = fs.readFileSync(mdcPath, 'utf8');

  assert.deepEqual(suggestCursorGlobs({ filePath: mdcPath }), ['**/*.ts', '**/*.tsx']);
  assert.deepEqual(suggestCursorGlobs({ filePath: 'build-guidelines.mdc' }), ['**/*'], 'build must not match ui');
  assert.deepEqual(suggestCursorGlobs({ filePath: 'english-prose.mdc' }), ['**/*'], 'english must not match sh');
  assert.deepEqual(suggestCursorGlobs({ filePath: 'decision-log.mdc' }), ['**/*'], 'decision must not match ci');
  assert.throws(() => parseGlobListInput('**/*.ts\ninjected: true'), /newlines|control/i);

  // Suggested globs preview + apply.
  const suggestedPlan = planCursorRuleLazyLoad(mdcPath, { cwd: sb.cwd });
  assert.equal(suggestedPlan.status, 'planned');
  assert.equal(suggestedPlan.globsSuggested, true);
  assert.deepEqual(suggestedPlan.globs, ['**/*.ts', '**/*.tsx']);
  assert.ok(suggestedPlan.diffText.includes('-alwaysApply: true'));
  assert.ok(suggestedPlan.diffText.includes('+alwaysApply: false'));
  assert.ok(suggestedPlan.diffText.includes('+globs: "**/*.ts, **/*.tsx"'));

  // Explicit user-supplied globs + backup + rollback.
  const customPlan = planCursorRuleLazyLoad(mdcPath, { globs: 'src/**/*.ts, test/**/*.ts', cwd: sb.cwd });
  assert.equal(customPlan.globsSuggested, false);
  assert.deepEqual(customPlan.globs, ['src/**/*.ts', 'test/**/*.ts']);

  const applied = await applyFrontmatterToggle(customPlan, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(applied.ok, true, applied.error);
  assert.ok(applied.backupId);
  const afterText = fs.readFileSync(mdcPath, 'utf8');
  const fm = parseMdcFrontmatter(afterText);
  assert.equal(fm.alwaysApply, false);
  assert.deepEqual(fm.globs, ['src/**/*.ts', 'test/**/*.ts']);
  assert.equal(fm.description, 'TypeScript coding standards');
  assert.ok(afterText.includes('author: team-core'), 'custom frontmatter preserved');

  // Verify lint clears Cursor eager-load finding.
  const rb = auditRulesBudget({ homeDir: null, cwd: sb.cwd, includeGlobal: false });
  const lintItems = lintSkillDisclosure({ rulesBudget: rb });
  assert.equal(lintItems.filter((i) => i.kind === 'skill-eager-load').length, 0);

  // Restore original via backup snapshot.
  const restored = restoreBackupSnapshot(applied.backupId, {
    backupDir: sb.backupDir,
    homeDir: sb.homeDir,
    extraAllowedRoots: [path.dirname(mdcPath)],
  });
  assert.equal(restored.ok, true, restored.error);
  assert.equal(fs.readFileSync(mdcPath, 'utf8'), original);

  // Direct transform edge cases: CRLF + empty globs: [] replacement + unclosed frontmatter failure.
  const crlfRes = transformCursorMdcLazyLoad('---\r\ndescription: SQL rules\r\nglobs: []\r\nalwaysApply: true\r\n---\r\nBody.\r\n', { filePath: 'sql.mdc' });
  assert.equal(crlfRes.status, 'planned');
  assert.ok(crlfRes.afterText.includes('globs: "**/*.sql"\r\n'));
  assert.ok(crlfRes.afterText.includes('alwaysApply: false\r\n'));
  assert.equal(transformCursorMdcLazyLoad('---\nalwaysApply: true\nno closing fence', { filePath: 'bad.mdc' }).ok, false);
});

test('#743 Claude Code skill lazy-load toggles: disable-model-invocation and paths scoping + budget effect', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillPath = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'release-ops', 'SKILL.md'),
    '---\nname: release-ops\ndescription: Manual release checklist for maintainers.\nversion: 2.0.0\ncustom_owner: release-eng\n---\n\n# Release Ops\n\nFollow steps.\n'
  );
  const original = fs.readFileSync(skillPath, 'utf8');

  // 1. Toggle disable-model-invocation: true.
  const planDisable = planClaudeSkillLazyLoad(skillPath, { mode: 'disable-model-invocation', cwd: sb.cwd });
  assert.equal(planDisable.status, 'planned');
  assert.ok(planDisable.diffText.includes('+disable-model-invocation: true'));

  const appliedDisable = await applyFrontmatterToggle(planDisable, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(appliedDisable.ok, true, appliedDisable.error);
  assert.ok(appliedDisable.backupId);
  const disabledText = fs.readFileSync(skillPath, 'utf8');
  assert.ok(disabledText.includes('custom_owner: release-eng'), 'custom frontmatter preserved');
  const parsedDisabled = parseSkillDisclosure(disabledText, 'release-ops');
  assert.equal(parsedDisabled.disableModelInvocation, true);
  assert.equal(parsedDisabled.name, 'release-ops');

  // Budget excludes disable-model-invocation skill from alwaysLoaded.
  const m1 = measureSkillFile(skillPath, { fallbackName: 'release-ops', containmentRoots: [sb.cwd] });
  const b1 = computeSkillContextBudget({
    skills: [{ name: 'release-ops', scope: '.claude/skills', path: skillPath, harnessIds: ['claude'], disclosure: m1 }],
  });
  assert.equal(b1.harnesses[0].alwaysLoaded.skillCount, 0);
  assert.equal(b1.harnesses[0].onDemand.disabledSkillCount, 1);

  // Restore original and test paths: scoping.
  const restored = restoreBackupSnapshot(appliedDisable.backupId, {
    backupDir: sb.backupDir,
    homeDir: sb.homeDir,
    extraAllowedRoots: [path.dirname(skillPath)],
  });
  assert.equal(restored.ok, true);
  assert.equal(fs.readFileSync(skillPath, 'utf8'), original);

  // 2. Toggle paths: scoping.
  const planPaths = planClaudeSkillLazyLoad(skillPath, { mode: 'paths', paths: ['src/release/**', 'scripts/release*.mjs'], cwd: sb.cwd });
  assert.equal(planPaths.status, 'planned');
  assert.ok(planPaths.diffText.includes('+paths:'));
  assert.ok(planPaths.diffText.includes('+  - "src/release/**"'));

  const appliedPaths = await applyFrontmatterToggle(planPaths, { backupDir: sb.backupDir, homeDir: sb.homeDir });
  assert.equal(appliedPaths.ok, true, appliedPaths.error);
  const parsedPaths = parseSkillDisclosure(fs.readFileSync(skillPath, 'utf8'), 'release-ops');
  assert.deepEqual(parsedPaths.paths, ['src/release/**', 'scripts/release*.mjs']);

  const m2 = measureSkillFile(skillPath, { fallbackName: 'release-ops', containmentRoots: [sb.cwd] });
  const b2 = computeSkillContextBudget({
    skills: [{ name: 'release-ops', scope: '.claude/skills', path: skillPath, harnessIds: ['claude'], disclosure: m2 }],
  });
  assert.equal(b2.harnesses[0].alwaysLoaded.skillCount, 0);
  assert.equal(b2.harnesses[0].onDemand.conditionalSkillCount, 1);

  // Direct transform handles SKILL.md with no frontmatter cleanly.
  const bare = transformClaudeSkillLazyLoad('# Plain Skill\n\nBody text.\n', { mode: 'disable-model-invocation', fallbackName: 'plain' });
  assert.equal(bare.status, 'planned');
  assert.equal(parseSkillDisclosure(bare.afterText, 'plain').disableModelInvocation, true);
});

// ── 4. Doctor Tier 2 integration ──────────────────────────────────────────

test('#743 Doctor Tier 2 fixes: monolithic SKILL.md split, Cursor .mdc globs, and Claude lazy-load', async (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));

  assert.ok(FIXABLE_DOCTOR_KINDS.includes('skill-budget'));
  assert.ok(FIXABLE_DOCTOR_KINDS.includes('skill-eager-load'));

  const monoSkill = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'big-skill', 'SKILL.md'),
    buildMonolithicSkill({ name: 'big-skill' })
  );
  const cursorRule = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'python.mdc'),
    '---\ndescription: Python style rules\nalwaysApply: true\n---\nUse type hints.\n'
  );
  writeFile(path.join(sb.cwd, 'hm.json'), JSON.stringify({ skills: { maxDescriptionChars: 20 } }));
  const verboseClaudeSkill = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'manual-audit', 'SKILL.md'),
    '---\nname: manual-audit\ndescription: A deliberately verbose manual skill description exceeding twenty characters.\n---\n# Manual Audit\n\nRun manually.\n'
  );

  const diag = runDoctorDiagnostics({ harnesses: [], homeDir: sb.homeDir, cwd: sb.cwd, pathEnv: '', env: {} });
  const monoItem = diag.items.find((i) => i.key?.startsWith('skill-budget:monolithic-body:'));
  const cursorItem = diag.items.find((i) => i.key?.startsWith('skill-eager-load:cursor-always-apply:'));
  const descItem = diag.items.find((i) => i.key?.startsWith('skill-budget:description-chars:') && i.path === verboseClaudeSkill);
  assert.ok(monoItem, 'monolithic body finding expected');
  assert.ok(cursorItem, 'cursor alwaysApply finding expected');
  assert.ok(descItem, 'description-chars warn finding expected');

  assert.equal(getItemFixTier(monoItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(getItemFixTier(cursorItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(getItemFixTier(descItem), FIX_TIERS.CONFIRM_WITH_DIFF);

  // --safe-only must skip Tier 2 skill disclosure fixes.
  const safeBundle = await planDoctorFixes(diag, { safeOnly: true, cwd: sb.cwd, homeDir: sb.homeDir });
  assert.equal(safeBundle.tier1.filter((p) => p.kind === 'skill-budget' || p.kind === 'skill-eager-load').length, 0);
  assert.equal(safeBundle.tier2.filter((p) => p.kind === 'skill-budget' || p.kind === 'skill-eager-load').length, 0);

  // Plan & apply monolithic split through Doctor.
  const monoPlan = await planDoctorFix(monoItem, { cwd: sb.cwd, homeDir: sb.homeDir });
  assert.equal(monoPlan.status, 'planned');
  assert.equal(monoPlan.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.ok(monoPlan.diffText.includes('+## References'));
  const monoRes = await applyDoctorFix(monoPlan, { cwd: sb.cwd, homeDir: sb.homeDir, backupDir: sb.backupDir, configDir: sb.configDir });
  assert.equal(monoRes.ok, true, monoRes.error);
  assert.equal(monoRes.status, 'applied');
  assert.ok(monoRes.backupId);
  assert.equal(monoRes.lintVerification.ok, true);
  assert.equal(fs.existsSync(path.join(path.dirname(monoSkill), 'references', 'api-reference.md')), true);

  // Plan & apply Cursor lazy-load through Doctor.
  const cursorPlan = await planDoctorFix(cursorItem, { cwd: sb.cwd, homeDir: sb.homeDir });
  assert.equal(cursorPlan.status, 'planned');
  assert.ok(cursorPlan.diffText.includes('+alwaysApply: false'));
  assert.ok(cursorPlan.diffText.includes('**/*.py'));
  const cursorRes = await applyDoctorFix(cursorPlan, { cwd: sb.cwd, homeDir: sb.homeDir, backupDir: sb.backupDir, configDir: sb.configDir });
  assert.equal(cursorRes.ok, true, cursorRes.error);
  assert.equal(cursorRes.status, 'applied');
  assert.ok(cursorRes.backupId);
  const cursorAfter = parseMdcFrontmatter(fs.readFileSync(cursorRule, 'utf8'));
  assert.equal(cursorAfter.alwaysApply, false);
  assert.deepEqual(cursorAfter.globs, ['**/*.py']);

  // Plan & apply Claude skill lazy-load through Doctor (`paths:` override).
  const claudePlan = await planDoctorFix(descItem, { cwd: sb.cwd, homeDir: sb.homeDir, paths: 'docs/**' });
  assert.equal(claudePlan.status, 'planned');
  assert.ok(claudePlan.diffText.includes('+paths:'));
  const claudeRes = await applyDoctorFix(claudePlan, { cwd: sb.cwd, homeDir: sb.homeDir, backupDir: sb.backupDir, configDir: sb.configDir });
  assert.equal(claudeRes.ok, true, claudeRes.error);
  assert.deepEqual(parseSkillDisclosure(fs.readFileSync(verboseClaudeSkill, 'utf8'), 'manual-audit').paths, ['docs/**']);
});

// ── 5. CLI integration tests ──────────────────────────────────────────────

test('#743 CLI integration: hm skills split, hm skills lazy-load, hm rules lazy-load, and lint round-trip', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));

  const monoPath = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'mono-cli', 'SKILL.md'),
    buildMonolithicSkill({ name: 'mono-cli' })
  );
  const lazySkillPath = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'manual-cli', 'SKILL.md'),
    '---\nname: manual-cli\ndescription: Run manually for incident drills.\n---\n# Manual CLI\n\nSteps.\n'
  );
  const cursorPath = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'frontend.mdc'),
    '---\ndescription: React component conventions\nalwaysApply: true\n---\nUse function components.\n'
  );

  // 1. hm skills split --dry-run --json previews diff without mutating disk.
  const splitDry = runCli(['skills', 'split', 'mono-cli', '--dry-run', '--json', '--cwd', sb.cwd], sb);
  assert.equal(splitDry.status, 0, splitDry.stderr);
  const splitDryJson = JSON.parse(splitDry.stdout);
  assert.equal(splitDryJson.ok, true);
  assert.equal(splitDryJson.dryRun, true);
  assert.equal(splitDryJson.status, 'planned');
  assert.ok(splitDryJson.diff.includes('+## References'));
  assert.equal(splitDryJson.refFiles.length, 2);
  assert.equal(fs.existsSync(path.join(path.dirname(monoPath), 'references')), false);

  // 2. Non-interactive without --yes fails fast with exit 2.
  const splitNoYes = runCli(['skills', 'split', 'mono-cli', '--no-input', '--cwd', sb.cwd], sb);
  assert.equal(splitNoYes.status, 2);

  // 3. hm skills split --yes --json applies split with backup and passes lint verification.
  const splitApply = runCli(['skills', 'split', 'mono-cli', '--yes', '--json', '--cwd', sb.cwd], sb);
  assert.equal(splitApply.status, 0, splitApply.stderr);
  const splitApplyJson = JSON.parse(splitApply.stdout);
  assert.equal(splitApplyJson.ok, true);
  assert.equal(splitApplyJson.status, 'applied');
  assert.ok(splitApplyJson.backupId);
  assert.equal(splitApplyJson.lintVerification.ok, true);
  assert.equal(splitApplyJson.lintVerification.danglingReferences.length, 0);

  // 4. hm skills lazy-load conflicting flags exit 2.
  const conflict = runCli(['skills', 'lazy-load', 'manual-cli', '--disable-model-invocation', '--paths', 'src/**', '--cwd', sb.cwd], sb);
  assert.equal(conflict.status, 2);

  // 5. hm skills lazy-load --disable-model-invocation --yes --json.
  const lazyDisable = runCli(['skills', 'lazy-load', 'manual-cli', '--disable-model-invocation', '--yes', '--json', '--cwd', sb.cwd], sb);
  assert.equal(lazyDisable.status, 0, lazyDisable.stderr);
  const lazyDisableJson = JSON.parse(lazyDisable.stdout);
  assert.equal(lazyDisableJson.ok, true);
  assert.equal(lazyDisableJson.status, 'applied');
  assert.ok(lazyDisableJson.backupId);
  assert.equal(parseSkillDisclosure(fs.readFileSync(lazySkillPath, 'utf8'), 'manual-cli').disableModelInvocation, true);

  // 6. hm rules lazy-load --all --dry-run --json, then apply with explicit --globs.
  const rulesDry = runCli(['rules', 'lazy-load', '--all', '--dry-run', '--json', '--cwd', sb.cwd], sb);
  assert.equal(rulesDry.status, 0, rulesDry.stderr);
  const rulesDryJson = JSON.parse(rulesDry.stdout);
  assert.equal(rulesDryJson.ok, true);
  assert.equal(rulesDryJson.rules.length, 1);
  assert.equal(rulesDryJson.rules[0].globsSuggested, true);
  assert.equal(parseMdcFrontmatter(fs.readFileSync(cursorPath, 'utf8')).alwaysApply, true);

  const rulesApply = runCli(
    ['rules', 'lazy-load', '.cursor/rules/frontend.mdc', '--globs', 'web/**/*.tsx,web/**/*.jsx', '--yes', '--json', '--cwd', sb.cwd],
    sb
  );
  assert.equal(rulesApply.status, 0, rulesApply.stderr);
  const rulesApplyJson = JSON.parse(rulesApply.stdout);
  assert.equal(rulesApplyJson.ok, true);
  assert.equal(rulesApplyJson.rules[0].status, 'applied');
  assert.ok(rulesApplyJson.rules[0].backupId);
  const mdcAfter = parseMdcFrontmatter(fs.readFileSync(cursorPath, 'utf8'));
  assert.equal(mdcAfter.alwaysApply, false);
  assert.deepEqual(mdcAfter.globs, ['web/**/*.tsx', 'web/**/*.jsx']);

  // 7. After splitting and lazy-loading, `hm skills lint --strict --ci` exits 0!
  const lintAfter = runCli(['skills', 'lint', '--ci', '--strict', '--json', '--cwd', sb.cwd], sb);
  assert.equal(lintAfter.status, 0, `expected clean strict lint, got stdout=${lintAfter.stdout} stderr=${lintAfter.stderr}`);
  const lintJson = JSON.parse(lintAfter.stdout);
  assert.equal(lintJson.summary.errors, 0);
  assert.equal(lintJson.summary.warnings, 0);

  // 8. hm doctor --fix skill-eager-load --dry-run --json previews Tier 2 Cursor fix without mutating disk.
  const eagerRule = writeFile(
    path.join(sb.cwd, '.cursor', 'rules', 'go.mdc'),
    '---\ndescription: Go conventions\nalwaysApply: true\n---\nRun gofmt.\n'
  );
  const docDry = runCli(['doctor', '--fix', 'skill-eager-load', '--dry-run', '--json', '--cwd', sb.cwd], sb);
  assert.equal(docDry.status, 0, docDry.stderr);
  const docDryJson = JSON.parse(docDry.stdout);
  const plannedCursor = (docDryJson.planned || []).find((p) => p.kind === 'skill-eager-load');
  assert.ok(plannedCursor, `expected planned tier2 skill-eager-load fix, got: ${docDry.stdout}`);
  assert.equal(plannedCursor.fixTier, 'confirm-with-diff');
  assert.ok(plannedCursor.diff.includes('+alwaysApply: false'));
  assert.ok(plannedCursor.diff.includes('**/*.go'));
  assert.equal(parseMdcFrontmatter(fs.readFileSync(eagerRule, 'utf8')).alwaysApply, true);
});

test('#743 containment root canonicalization: aliased/symlinked cwd still measures repo skills while rejecting outside links', (t) => {
  const sb = makeSandbox();
  t.after(() => rmTemp(sb.root));
  const skillFile = writeFile(
    path.join(sb.cwd, '.claude', 'skills', 'aliased-skill', 'SKILL.md'),
    buildMonolithicSkill({ name: 'aliased-skill' })
  );
  const outsideSkill = writeFile(
    path.join(sb.homeDir, '.claude', 'skills', 'outside-skill', 'SKILL.md'),
    buildMonolithicSkill({ name: 'outside-skill' })
  );

  const aliasCwd = path.join(sb.root, 'repo-alias');
  let aliasCreated = false;
  try {
    fs.symlinkSync(sb.cwd, aliasCwd, process.platform === 'win32' ? 'junction' : 'dir');
    aliasCreated = true;
  } catch {
    // Symlinks/junctions unavailable; fall back to verifying canonical containment directly.
  }

  if (aliasCreated) {
    try {
      fs.symlinkSync(
        path.dirname(outsideSkill),
        path.join(sb.cwd, '.claude', 'skills', 'outside-skill'),
        process.platform === 'win32' ? 'junction' : 'dir'
      );
    } catch {
      // Ignore if secondary symlink cannot be created.
    }
    const aliasedSkillFile = path.join(aliasCwd, '.claude', 'skills', 'aliased-skill', 'SKILL.md');
    const measured = measureSkillFile(aliasedSkillFile, { fallbackName: 'aliased-skill', containmentRoots: [aliasCwd] });
    assert.ok(measured, 'measureSkillFile must accept canonical target when containmentRoot is an alias of cwd');
    assert.equal(measured.name, 'aliased-skill');

    const collected = collectWorkspaceSkills({ cwd: aliasCwd, containmentRoots: [aliasCwd] });
    assert.deepEqual(collected.skills.map((s) => s.name), ['aliased-skill'], 'outside-repo symlink must remain excluded');
  } else {
    const measured = measureSkillFile(skillFile, { fallbackName: 'aliased-skill', containmentRoots: [sb.cwd] });
    assert.ok(measured);
  }
});
