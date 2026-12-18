// #1196: Warn on Tier 2 skill-budget splits that mirror read-only Claude plugin cache copies,
// and clarify read-only plugin-cache skill-duplicate guidance for non-Claude harnesses.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { scanSkills } from '../../src/ecosystem/skills.js';
import { lintSkillDisclosure, skillCopiesFromScan } from '../../src/ecosystem/skill-budget.js';
import { attachSkillDisclosure } from '../../src/ecosystem/skill-tiers.js';
import { checkEcosystemHealth, runDoctorDiagnostics } from '../../src/doctor.js';
import {
  FIX_TIERS,
  getItemFixTier,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { buildTier3RemediationSteps } from '../../src/doctor-tier3.js';
import { computeInMemoryDoctorDiagnostics } from '../../src/doctor-worker.js';
import { createDoctorFixActions } from '../../src/tui/actions/doctor-fixes.js';
import { buildConfirmModal } from '../../src/tui/modals.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeSandbox(prefix = 'hm-1196-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(rawRoot) : fs.realpathSync(rawRoot);
  const homeDir = path.join(root, 'Users', 'test-profile-owner');
  const cwd = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  return { root, homeDir, cwd };
}

function writeFile(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
  return filePath;
}

function registerClaudePlugin(homeDir, pluginId, installPath, version = '7.0.2') {
  const pluginsFile = path.join(homeDir, '.claude', 'plugins', 'installed_plugins.json');
  let data = { plugins: {} };
  if (fs.existsSync(pluginsFile)) {
    data = JSON.parse(fs.readFileSync(pluginsFile, 'utf8'));
  }
  data.plugins[pluginId] = [{ installPath, version }];
  writeFile(pluginsFile, JSON.stringify(data, null, 2));
}

function makeMonolithicSkillMd(name, { eol = '\n', extraBody = '' } = {}) {
  const refLines = Array.from({ length: 170 }, (_, i) => `- Reference item ${i + 1}: concise explanation for ${name}.`);
  const exLines = Array.from({ length: 160 }, (_, i) => `- Example step ${i + 1}: concrete workflow detail for ${name}.`);
  return [
    '---',
    `name: ${name}`,
    `description: Workflow helper for ${name}.`,
    '---',
    `# ${name}`,
    '',
    '## Overview',
    '',
    `Use ${name} consistently.`,
    '',
    '## Reference Guide',
    '',
    ...refLines,
    '',
    '## Examples',
    '',
    ...exLines,
    ...(extraBody ? ['', extraBody] : []),
    '',
  ].join(eol);
}

test('#1196: mirrored monolithic ~/.agents/skills copy emits divergence preview warning without mutating cache', async (t) => {
  const sb = makeSandbox('hm-1196-mirror-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(
    sb.homeDir,
    '.claude',
    'plugins',
    'cache',
    'claude-plugins-official',
    'superpowers',
    '7.0.2'
  );
  const brainstormingMd = makeMonolithicSkillMd('brainstorming');
  const executingMd = makeMonolithicSkillMd('executing-plans');
  const localOnlyMd = makeMonolithicSkillMd('local-only-mono');
  const divergedLocalMd = makeMonolithicSkillMd('diverged-mono', { extraBody: 'Local custom notes.' });
  const divergedPluginMd = makeMonolithicSkillMd('diverged-mono', { extraBody: 'Upstream plugin notes.' });
  const pluginOnlyMd = makeMonolithicSkillMd('plugin-only-mono');

  const brainAgentsPath = writeFile(path.join(sb.homeDir, '.agents', 'skills', 'brainstorming', 'SKILL.md'), brainstormingMd);
  writeFile(path.join(pluginRoot, 'skills', 'brainstorming', 'SKILL.md'), brainstormingMd);
  const execAgentsPath = writeFile(path.join(sb.homeDir, '.agents', 'skills', 'executing-plans', 'SKILL.md'), executingMd);
  writeFile(path.join(pluginRoot, 'skills', 'executing-plans', 'SKILL.md'), executingMd);

  const localOnlyPath = writeFile(path.join(sb.homeDir, '.agents', 'skills', 'local-only-mono', 'SKILL.md'), localOnlyMd);
  const divergedAgentsPath = writeFile(path.join(sb.homeDir, '.agents', 'skills', 'diverged-mono', 'SKILL.md'), divergedLocalMd);
  writeFile(path.join(pluginRoot, 'skills', 'diverged-mono', 'SKILL.md'), divergedPluginMd);
  const pluginOnlyPath = writeFile(path.join(pluginRoot, 'skills', 'plugin-only-mono', 'SKILL.md'), pluginOnlyMd);

  registerClaudePlugin(sb.homeDir, 'superpowers@claude-plugins-official', pluginRoot, '7.0.2');

  const skills = scanSkills({ homeDir: sb.homeDir, cwd: sb.homeDir, measureDisclosure: true });
  const diag = runDoctorDiagnostics({
    harnesses: [
      { id: 'claude', installed: true },
      { id: 'agy', installed: true },
      { id: 'codex', installed: true },
    ],
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });

  for (const [name, expectedPath] of [
    ['brainstorming', brainAgentsPath],
    ['executing-plans', execAgentsPath],
  ]) {
    const item = diag.items.find((it) => it.kind === 'skill-budget' && it.title.includes(`(${name})`));
    assert.ok(item, `expected skill-budget finding for ${name}`);
    assert.equal(item.path, expectedPath);
    assert.equal(item.severity, 'warn');
    assert.equal(item.readOnlyPluginCache, undefined);
    assert.equal(item.mirroredInPluginCache, true);
    assert.ok(typeof item.mirroredPluginCachePath === 'string' && item.mirroredPluginCachePath.includes('plugins'));
    assert.match(item.subtitle, /\d+ body lines/);
    assert.match(item.subtitle, /mirrored in plugin cache/i);
    assert.match(item.detail, /read-only Claude plugin cache/i);
    assert.match(item.detail, /diverge.*skill-override|skill-override/i);
    assert.match(item.detail, /disable the duplicate Claude plugin/i);
    assert.equal(getItemFixTier(item), FIX_TIERS.CONFIRM_WITH_DIFF);

    const plan = await planDoctorFix(item, { homeDir: sb.homeDir, cwd: sb.cwd });
    assert.equal(plan.status, 'planned');
    assert.equal(plan.fixTier, FIX_TIERS.CONFIRM_WITH_DIFF);
    assert.equal(plan.mirroredInPluginCache, true);
    assert.ok(Array.isArray(plan.warnings) && plan.warnings.length >= 1);
    assert.match(plan.warnings.join(' '), /read-only Claude plugin cache/i);
    assert.match(plan.warnings.join(' '), /skill-override/i);
    assert.match(plan.warnings.join(' '), /disable the duplicate Claude plugin/i);
    assert.ok(plan.previewLines.some((l) => /^Warning:.*read-only Claude plugin cache/i.test(l)));
    for (const leaked of [sb.homeDir, 'test-profile-owner']) {
      assert.equal(plan.warnings.join('\n').includes(leaked), false, 'warnings must redact home/username');
      assert.equal(plan.previewLines.join('\n').includes(leaked), false, 'previewLines must redact home/username');
      assert.equal((plan.diffText || '').includes(leaked), false, 'diffText must redact home/username');
      assert.equal((plan.mirroredPluginCachePath || '').includes(leaked), false, 'mirroredPluginCachePath must redact home/username');
    }

    // TUI confirmation modal also includes the divergence warning alongside diffText.
    const tuiState = createInitialTuiState({ loading: false });
    const fixActions = createDoctorFixActions({
      state: tuiState,
      core: { setNotice: () => {}, render: () => {}, isBusy: () => false },
      services: {
        planDoctorFix: async (it) => planDoctorFix(it, { homeDir: sb.homeDir, cwd: sb.cwd }),
        applyDoctorFix: async () => ({ ok: true, status: 'applied' }),
        getItemFixTier,
      },
    });
    await fixActions.confirmApplyDoctorItemFix(item);
    assert.ok(tuiState.confirm, 'TUI confirm modal should open');
    assert.match(tuiState.confirm.lines.join('\n'), /Warning:.*skill-override/i);
    const firstPage = buildConfirmModal(tuiState.confirm, 80, 18).join('\n');
    assert.match(firstPage, /skill-override/i, 'show the warning before the user scrolls through the diff');
  }

  // Input-order independence: plugin cache copy first in lintSkillDisclosure still reports editable copy with mirror metadata.
  const copies = skillCopiesFromScan(attachSkillDisclosure(skills));
  const reversedLint = lintSkillDisclosure({ skills: [...copies].reverse() });
  const brainRev = reversedLint.filter((it) => it.kind === 'skill-budget' && it.title.includes('(brainstorming)'));
  assert.equal(brainRev.length, 1);
  assert.equal(brainRev[0].path, brainAgentsPath);
  assert.equal(brainRev[0].mirroredInPluginCache, true);

  // A capped read can leave identical metadata for two files with different tails.
  const unverified = copies.filter((c) => c.name === 'brainstorming').map((c) => ({
    ...c, contentHash: null, disclosure: { ...c.disclosure, contentHash: null, truncated: true },
  }));
  const uncertain = lintSkillDisclosure({ skills: unverified }).filter((it) => it.key.startsWith('skill-budget:monolithic-body:'));
  assert.equal(uncertain.length, 2, 'do not deduplicate files without content hashes');
  assert.ok(uncertain.every((it) => !it.mirroredInPluginCache));

  // Negative cases: local-only & diverged editable skills have NO mirror warning; plugin-only stays info/skipped.
  const localOnlyItem = diag.items.find((it) => it.kind === 'skill-budget' && it.path === localOnlyPath);
  assert.ok(localOnlyItem);
  assert.equal(localOnlyItem.mirroredInPluginCache, undefined);
  const localOnlyPlan = await planDoctorFix(localOnlyItem, { homeDir: sb.homeDir, cwd: sb.cwd });
  assert.equal(localOnlyPlan.status, 'planned');
  assert.equal(localOnlyPlan.mirroredInPluginCache, undefined);
  assert.equal(localOnlyPlan.warnings, undefined);

  const divergedItem = diag.items.find((it) => it.kind === 'skill-budget' && it.path === divergedAgentsPath);
  assert.ok(divergedItem);
  assert.equal(divergedItem.mirroredInPluginCache, undefined);
  const divergedPlan = await planDoctorFix(divergedItem, { homeDir: sb.homeDir, cwd: sb.cwd });
  assert.equal(divergedPlan.status, 'planned');
  assert.equal(divergedPlan.mirroredInPluginCache, undefined);

  const pluginOnlyItem = diag.items.find((it) => it.kind === 'skill-budget' && it.path === pluginOnlyPath);
  assert.ok(pluginOnlyItem);
  assert.equal(pluginOnlyItem.severity, 'info');
  assert.equal(pluginOnlyItem.readOnlyPluginCache, true);
  assert.equal((await planDoctorFix(pluginOnlyItem, { homeDir: sb.homeDir, cwd: sb.cwd })).status, 'skipped');
});

test('#1196: direct planDoctorFix fallback probe detects plugin cache mirror even with CRLF vs LF line endings', async (t) => {
  const sb = makeSandbox('hm-1196-crlf-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'mkt', 'superpowers', '7.0.2');
  const localPath = writeFile(
    path.join(sb.homeDir, '.agents', 'skills', 'crlf-skill', 'SKILL.md'),
    makeMonolithicSkillMd('crlf-skill', { eol: '\r\n' })
  );
  writeFile(
    path.join(pluginRoot, 'skills', 'crlf-skill', 'SKILL.md'),
    makeMonolithicSkillMd('crlf-skill', { eol: '\n' })
  );
  registerClaudePlugin(sb.homeDir, 'superpowers@mkt', pluginRoot, '7.0.2');

  // Construct minimal synthetic item WITHOUT mirroredInPluginCache metadata to exercise disk probe.
  const syntheticItem = {
    key: 'skill-budget:monolithic-body:synthetic123',
    kind: 'skill-budget',
    severity: 'warn',
    title: 'Monolithic SKILL.md body: 340 lines and no references/ (crlf-skill)',
    path: localPath,
  };
  const plan = await planDoctorFix(syntheticItem, { homeDir: sb.homeDir, cwd: sb.cwd });
  assert.equal(plan.status, 'planned');
  assert.equal(plan.mirroredInPluginCache, true);
  assert.ok(Array.isArray(plan.warnings) && plan.warnings.length === 1);
  assert.match(plan.warnings[0], /skill-override/i);
  assert.ok(plan.previewLines.some((l) => l.startsWith('Warning:')));
  assert.equal((plan.mirroredPluginCachePath || '').includes('test-profile-owner'), false);
});

test('#1196: skill-duplicate plugin-cache remediation warns about non-Claude harnesses and never advises blindly deleting ~/.agents/skills/', async (t) => {
  const sb = makeSandbox('hm-1196-dup-msg-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'claude-plugins-official', 'superpowers', '7.0.2');
  const names = ['brainstorming', 'executing-plans', 'test-driven-development'];
  for (const name of names) {
    const md = makeMonolithicSkillMd(name);
    writeFile(path.join(sb.homeDir, '.agents', 'skills', name, 'SKILL.md'), md);
    writeFile(path.join(pluginRoot, 'skills', name, 'SKILL.md'), md);
  }
  registerClaudePlugin(sb.homeDir, 'superpowers@claude-plugins-official', pluginRoot, '7.0.2');

  const skills = scanSkills({ homeDir: sb.homeDir, cwd: sb.homeDir });
  const nonClaudeHarnesses = [
    { id: 'claude', installed: true },
    { id: 'agy', installed: true },
    { id: 'codex', installed: true },
    { id: 'gemini', installed: true },
    { id: 'opencode', installed: true },
  ];

  // 1. Grouped plugin-cache skill-duplicate with non-Claude harnesses installed
  const diag = runDoctorDiagnostics({
    harnesses: nonClaudeHarnesses,
    artifacts: [],
    ecosystem: { skills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });
  const grouped = diag.items.find((it) => it.kind === 'skill-duplicate');
  assert.ok(grouped, 'expected grouped skill-duplicate item');
  assert.equal(grouped.severity, 'info');
  assert.equal(grouped.readOnlyPluginCache, true);
  assert.deepEqual(grouped.nonClaudeHarnesses, ['agy', 'codex', 'gemini', 'opencode']);
  assert.match(grouped.detail, /agy, codex, gemini, opencode/i);
  assert.match(grouped.detail, /do not read ~\/\.claude\/plugins\/cache\//i);
  assert.match(grouped.detail, /keep ~\/\.agents\/skills\/ and disable the duplicate plugin instead of deleting local copies/i);
  assert.doesNotMatch(grouped.detail, /remove the redundant local\/universal skill copy/i);

  const groupedSteps = buildTier3RemediationSteps(grouped, { homeDir: sb.homeDir });
  const groupedStepsText = groupedSteps.join(' ');
  assert.match(groupedStepsText, /agy, codex, gemini, opencode/i);
  assert.match(groupedStepsText, /do not read.*plugins\/cache/i);
  assert.match(groupedStepsText, /disable the duplicate Claude plugin instead/i);
  assert.doesNotMatch(groupedStepsText, /remove the redundant local\/universal skill copy/i);

  // 2. Single plugin-cache skill-duplicate and zero-harness fallback still avoid blind deletion advice
  const singleSkills = skills.slice(0, 1);
  const diagSingle = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: { skills: singleSkills },
    configFiles: [],
    homeDir: sb.homeDir,
    cwd: sb.homeDir,
  });
  const single = diagSingle.items.find((it) => it.kind === 'skill-duplicate');
  assert.ok(single);
  assert.match(single.detail, /disable the duplicate plugin instead of deleting a local copy/i);
  assert.match(single.detail, /non-Claude harnesses do not read ~\/\.claude\/plugins\/cache\//i);
  assert.doesNotMatch(single.detail, /remove the local copy/i);
  const singleStepsText = buildTier3RemediationSteps(single, { homeDir: sb.homeDir }).join(' ');
  assert.match(singleStepsText, /Disable the duplicate Claude plugin/i);
  assert.match(singleStepsText, /do not read.*plugins\/cache/i);
  assert.doesNotMatch(singleStepsText, /remove the redundant local\/universal skill copy/i);

  // 3. Cross-platform Windows synthetic parity in worker + checkEcosystemHealth
  const winAgents1 = 'C:\\Users\\dev\\.agents\\skills\\brainstorming\\SKILL.md';
  const winPlugin1 = 'C:\\Users\\dev\\.claude\\plugins\\cache\\claude-plugins-official\\superpowers\\7.0.2\\skills\\brainstorming\\SKILL.md';
  const winAgents2 = 'C:\\Users\\dev\\.agents\\skills\\executing-plans\\SKILL.md';
  const winPlugin2 = 'C:\\Users\\dev\\.claude\\plugins\\cache\\claude-plugins-official\\superpowers\\7.0.2\\skills\\executing-plans\\SKILL.md';
  const winEcosystem = {
    skills: [
      {
        name: 'brainstorming',
        scopes: ['Universal (~/.agents)', 'Claude (plugin)'],
        paths: [winAgents1, winPlugin1],
        physicalCopyCount: 2,
        duplicateStatus: 'identical',
      },
      {
        name: 'executing-plans',
        scopes: ['Universal (~/.agents)', 'Claude (plugin)'],
        paths: [winAgents2, winPlugin2],
        physicalCopyCount: 2,
        duplicateStatus: 'identical',
      },
    ],
  };

  const mem = computeInMemoryDoctorDiagnostics({ harnesses: nonClaudeHarnesses, ecosystem: winEcosystem, pinnedSkillOverrides: {} });
  const memDup = mem.items.find((it) => it.kind === 'skill-duplicate');
  assert.ok(memDup);
  assert.deepEqual(memDup.nonClaudeHarnesses, ['agy', 'codex', 'gemini', 'opencode']);
  assert.match(memDup.detail, /do not read ~\/\.claude\/plugins\/cache\//i);

  const winHealth = checkEcosystemHealth(winEcosystem, {
    platform: 'win32',
    installedHarnessIds: ['claude', 'agy', 'codex', 'gemini', 'opencode'],
  });
  const winHealthDup = winHealth.items.find((it) => it.kind === 'skill-duplicate');
  assert.ok(winHealthDup);
  assert.deepEqual(winHealthDup.nonClaudeHarnesses, ['agy', 'codex', 'gemini', 'opencode']);
  assert.match(winHealthDup.detail, /disable the duplicate plugin instead/i);

  // 4. Plan bundle skips plugin-cache skill-duplicate cleanly with updated reason
  const batch = await planDoctorFixes(diag, { homeDir: sb.homeDir });
  assert.equal(batch.tier2.some((p) => p.kind === 'skill-duplicate'), false);
  const groupedPlan = await planDoctorFix(grouped, { homeDir: sb.homeDir });
  assert.equal(groupedPlan.status, 'skipped');
  assert.match(groupedPlan.reason, /non-Claude harnesses do not read/i);
  const dupPlan = await planDoctorFix(single, { homeDir: sb.homeDir });
  assert.equal(dupPlan.status, 'skipped');
  assert.match(dupPlan.reason, /read-only Claude plugin cache/i);
});

test('#1196 CLI integration: hm doctor --fix skill-budget --dry-run surfaces mirror divergence warning in JSON and text', (t) => {
  const sb = makeSandbox('hm-1196-cli-');
  t.after(() => rmTemp(sb.root));

  const pluginRoot = path.join(sb.homeDir, '.claude', 'plugins', 'cache', 'claude-plugins-official', 'superpowers', '7.0.2');
  const md = makeMonolithicSkillMd('brainstorming');
  const localPath = writeFile(path.join(sb.homeDir, '.agents', 'skills', 'brainstorming', 'SKILL.md'), md);
  writeFile(path.join(pluginRoot, 'skills', 'brainstorming', 'SKILL.md'), md);
  registerClaudePlugin(sb.homeDir, 'superpowers@claude-plugins-official', pluginRoot, '7.0.2');

  const cliEnv = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    HM_CONFIG_DIR: path.join(sb.root, 'hm-config'),
    XDG_CONFIG_HOME: path.join(sb.root, 'xdg-config'),
    XDG_CACHE_HOME: path.join(sb.root, 'xdg-cache'),
    APPDATA: path.join(sb.root, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(sb.root, 'AppData', 'Local'),
    NO_COLOR: '1',
    HM_NO_WELCOME: '1',
    HM_DISABLE_HOST_DISCOVERY: '1',
    HM_OFFLINE: '1',
  };

  const jsonRun = spawnSync(process.execPath, [BIN_PATH, 'doctor', '--fix', 'skill-budget', '--dry-run', '--json'], {
    cwd: sb.cwd,
    env: cliEnv,
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(jsonRun.status, 0, jsonRun.stderr);
  assert.equal(fs.readFileSync(localPath, 'utf8'), md, 'dry-run must not modify SKILL.md');
  const payload = JSON.parse(jsonRun.stdout);
  assert.equal(payload.ok, true);
  assert.equal(payload.dryRun, true);
  const splitPlan = payload.planned.find((p) => p.kind === 'skill-budget' && p.targetPath === localPath);
  assert.ok(splitPlan, 'expected planned Tier 2 skill-budget split in dry-run JSON');
  assert.ok(Array.isArray(splitPlan.warnings) && splitPlan.warnings.length >= 1);
  assert.match(splitPlan.warnings.join(' '), /read-only Claude plugin cache/i);
  assert.match(splitPlan.warnings.join(' '), /skill-override/i);
  assert.ok(splitPlan.previewLines.some((l) => /^Warning:.*skill-override/i.test(l)));

  const textRun = spawnSync(process.execPath, [BIN_PATH, 'doctor', '--fix', 'skill-budget', '--dry-run'], {
    cwd: sb.cwd,
    env: cliEnv,
    encoding: 'utf8',
    shell: false,
    timeout: 60_000,
  });
  assert.equal(textRun.status, 0, textRun.stderr);
  assert.match(textRun.stdout, /Warning:.*read-only Claude plugin cache/i);
  assert.match(textRun.stdout, /skill-override/i);
});
