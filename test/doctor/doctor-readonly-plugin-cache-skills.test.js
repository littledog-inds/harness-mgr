// #1073: Doctor & skill-budget handling of read-only Claude plugin cache skills
// (`~/.claude/plugins/cache/...` / `Claude (plugin)`).
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  classifySkillPluginCacheCopies,
  isReadOnlyPluginCachePath,
  isReadOnlyPluginCacheSkill,
} from '../../src/skill-roots.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import {
  SPEC_MAX_DESCRIPTION_CHARS,
  computeSkillContextBudget,
  lintSkillDisclosure,
  skillCopiesFromScan,
  summarizeSkillLint,
} from '../../src/ecosystem/skill-budget.js';
import { attachSkillDisclosure } from '../../src/ecosystem/skill-tiers.js';
import {
  buildDoctorReport,
  checkEcosystemHealth,
  runDoctorDiagnostics,
} from '../../src/doctor.js';
import {
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { skillDisclosureFixTier } from '../../src/doctor/fix-skill-disclosure.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { computeInMemoryDoctorDiagnostics } from '../../src/doctor-worker.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { rmTemp } from '../helpers/rm-temp.js';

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
