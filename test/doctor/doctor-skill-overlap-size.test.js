import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  FIX_TIERS,
  FIX_TIER_BY_KIND,
  FIXABLE_DOCTOR_KINDS,
  KNOWN_DOCTOR_KINDS,
  buildTier3RemediationSteps,
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
} from '../../src/doctor-fixers.js';
import { runDoctorDiagnostics } from '../../src/doctor.js';
import { printDryRunOtherSkipped, printPostApplySkippedFindings } from '../../src/doctor/cli-fix-skipped.js';
import {
  buildLargeSkillRemediationSteps,
  extractInstalledOverlapReplacement,
  isSafeSkillSelector,
  reconcileSkillOverlapAndBudgetItems,
} from '../../src/doctor/skill-size-guidance.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { actOnLargeSkill } from '../../src/skill-size-actions.js';
import { rmTemp } from '../helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));

function write(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function makeSkill(dir, name, bodyLines, description = 'Review and refactor modules') {
  const file = path.join(dir, name, 'SKILL.md');
  const half = Math.max(10, Math.ceil(bodyLines / 2));
  const refBody = Array.from({ length: half }, (_, i) => `- Reference item ${i + 1}`).join('\n');
  const exBody = Array.from({ length: half }, (_, i) => `- Example step ${i + 1}`).join('\n');
  write(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n# ${name}\n\n## Overview\n\nSummary.\n\n## Reference\n\n${refBody}\n\n## Examples\n\n${exBody}\n`
  );
  return path.dirname(file);
}

function makeFlatSkill(dir, name, bodyLines, description = 'Review and refactor modules') {
  const file = path.join(dir, name, 'SKILL.md');
  write(
    file,
    `---\nname: ${name}\ndescription: ${description}\n---\n` + 'Check module boundaries.\n'.repeat(bodyLines)
  );
  return path.dirname(file);
}

function makeSandbox(t) {
  const homeDir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1192-')));
  t.after(() => rmTemp(homeDir));
  const root = path.join(homeDir, '.agents', 'skills');
  const cwd = path.join(homeDir, 'project');
  fs.mkdirSync(cwd, { recursive: true });
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const backupDir = path.join(homeDir, 'backups');
  const configDir = path.join(homeDir, 'config');
  const opts = { homeDir, localAppData, cwd, backupDir, configDir };
  const cli = (...argv) => {
    const res = spawnSync(process.execPath, [bin, ...argv], {
      cwd,
      encoding: 'utf8',
      shell: false,
      timeout: 60_000,
      env: {
        ...process.env,
        HOME: homeDir,
        USERPROFILE: homeDir,
        LOCALAPPDATA: localAppData,
        APPDATA: path.join(homeDir, 'roaming'),
        XDG_CONFIG_HOME: path.join(homeDir, '.config'),
        HM_CONFIG_DIR: configDir,
        HM_BACKUP_DIR: backupDir,
        HM_OFFLINE: '1',
        HM_DISABLE_HOST_DISCOVERY: '1',
        COLUMNS: '220',
        NO_COLOR: '1',
      },
    });
    return {
      ...res,
      json: () => {
        assert.equal(res.status, 0, res.stderr || res.stdout);
        return JSON.parse(res.stdout);
      },
    };
  };
  return { ...opts, root, cli };
}

test('#1192 FIX_TIER_BY_KIND parity with planDoctorFix() and Tier 3 classification for skill-overlap / skill-size', async (t) => {
  assert.equal(FIX_TIER_BY_KIND['skill-overlap'], FIX_TIERS.MANUAL_GUIDED);
  assert.equal(FIX_TIER_BY_KIND['skill-size'], FIX_TIERS.MANUAL_GUIDED);
  assert.ok(KNOWN_DOCTOR_KINDS.has('skill-overlap'));
  assert.ok(KNOWN_DOCTOR_KINDS.has('skill-size'));
  assert.equal(FIXABLE_DOCTOR_KINDS.includes('skill-overlap'), false);
  assert.equal(FIXABLE_DOCTOR_KINDS.includes('skill-size'), false);

  const tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1192-parity-')));
  t.after(() => rmTemp(tmp));

  // Every non-manual-guided kind in FIX_TIER_BY_KIND must have a real handler in planDoctorFix()
  // and must NOT fall through to the generic default `'Manual-guided diagnostic (no automated fixer)'`.
  const nonManualKinds = Object.entries(FIX_TIER_BY_KIND)
    .filter(([, tier]) => tier !== FIX_TIERS.MANUAL_GUIDED)
    .map(([kind]) => kind);

  const dummyFile = path.join(tmp, 'sample.json');
  write(dummyFile, '{}\n');

  for (const kind of nonManualKinds) {
    const plan = await planDoctorFix(
      { key: `${kind}:test`, kind, title: `Test ${kind}`, path: dummyFile },
      {
        cwd: tmp,
        homeDir: tmp,
        platform: 'linux',
        readUserPath: () => '',
      }
    );
    assert.notEqual(
      plan.reason,
      'Manual-guided diagnostic (no automated fixer)',
      `${kind} is ${FIX_TIER_BY_KIND[kind]} in FIX_TIER_BY_KIND but fell through to planDoctorFix() default`
    );
  }

  // Verify skill-overlap and skill-size report manual-guided and produce tailored Tier 3 steps.
  const overlapItem = {
    key: `skill-overlap:${path.join(tmp, 'refactor', 'SKILL.md')}`,
    kind: 'skill-overlap',
    severity: 'warn',
    title: 'Large SKILL.md (refactor)',
    path: path.join(tmp, 'refactor', 'SKILL.md'),
    largeSkill: true,
    skill: {
      id: 'refactor',
      dir: path.join(tmp, 'refactor'),
      alternatives: [{ kind: 'installed', id: 'safe-refactor', name: 'safe-refactor', lines: 16, bytes: 320 }],
    },
  };
  assert.equal(getItemFixTier(overlapItem), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(overlapItem), false);
  const overlapPlan = await planDoctorFix(overlapItem, { homeDir: tmp, cwd: tmp });
  assert.equal(overlapPlan.status, 'skipped');
  assert.equal(overlapPlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.ok(overlapPlan.remediationSteps.some((s) => s.includes('hm skills replace refactor safe-refactor --dry-run')));
  assert.ok(overlapPlan.remediationSteps.some((s) => s.includes('hm skills remove refactor --dry-run')));
  assert.ok(overlapPlan.remediationSteps.some((s) => s.includes('hm skills keep refactor')));

  const sizeItem = {
    key: `skill-size:${path.join(tmp, 'custom-big', 'SKILL.md')}`,
    kind: 'skill-size',
    severity: 'warn',
    title: 'Large SKILL.md (custom-big)',
    path: path.join(tmp, 'custom-big', 'SKILL.md'),
    largeSkill: true,
    skill: {
      id: 'custom-big',
      selector: 'custom-big@0123456789abcdef',
      dir: path.join(tmp, 'custom-big'),
      alternatives: [],
    },
  };
  assert.equal(getItemFixTier(sizeItem), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(sizeItem), false);
  const sizePlan = await planDoctorFix(sizeItem, { homeDir: tmp, cwd: tmp });
  assert.equal(sizePlan.status, 'skipped');
  assert.equal(sizePlan.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.ok(sizePlan.remediationSteps.some((s) => s.includes('hm skills remove custom-big@0123456789abcdef --dry-run')));
  assert.ok(sizePlan.remediationSteps.some((s) => s.includes('hm skills keep custom-big@0123456789abcdef')));

  // Unsafe skill names must NEVER be interpolated into suggested shell commands.
  assert.equal(isSafeSkillSelector('bad;rm -rf /'), false);
  assert.equal(isSafeSkillSelector('../escape'), false);
  assert.equal(isSafeSkillSelector('safe-skill@0123456789abcdef'), true);
  const unsafeOverlap = {
    kind: 'skill-overlap',
    path: path.join(tmp, 'bad;name', 'SKILL.md'),
    skill: {
      id: 'bad;name',
      selector: 'bad;name',
      alternatives: [{ kind: 'installed', id: 'alt$(whoami)', name: 'alt', lines: 10, bytes: 100 }],
    },
  };
  assert.equal(extractInstalledOverlapReplacement(unsafeOverlap), null);
  const unsafeSteps = buildLargeSkillRemediationSteps(unsafeOverlap, '~/bad/SKILL.md');
  assert.equal(unsafeSteps.some((s) => s.includes('bad;name') || s.includes('whoami')), false);

  // Override copy with @hex selector must not recommend invalid `hm skills split <id>@<hex>`.
  const overrideBudgetSteps = buildLargeSkillRemediationSteps(
    {
      kind: 'skill-budget',
      key: 'skill-budget:monolithic-body:override',
      overlapReplacement: {
        selector: 'refactor@0123456789abcdef',
        replacementId: 'safe-refactor',
        replacementName: 'safe-refactor',
        replacementLines: 16,
        skillId: 'refactor',
      },
    },
    '~/.claude/skills/refactor/SKILL.md'
  );
  assert.equal(overrideBudgetSteps.some((s) => s.includes('hm skills split refactor@0123456789abcdef')), false);
  assert.ok(overrideBudgetSteps.some((s) => s.includes('hm doctor --fix skill-budget')));

  // Read-only plugin cache skill-size must not advise editing references/*.md locally.
  const pluginSizeSteps = buildLargeSkillRemediationSteps(
    {
      kind: 'skill-size',
      path: path.join(tmp, '.claude', 'plugins', 'cache', 'market', 'plug', 'skills', 'big', 'SKILL.md'),
      skill: { id: 'big', alternatives: [] },
    },
    '~/.claude/plugins/cache/market/plug/skills/big/SKILL.md'
  );
  assert.equal(pluginSizeSteps.some((s) => s.includes('references/*.md')), false);
  assert.ok(pluginSizeSteps.some((s) => s.includes('read-only plugin cache')));
});

test('#1192 overlap + skill-budget monolithic-body reconciliation prioritizes replacement over splitting', async (t) => {
  const sb = makeSandbox(t);
  const bigDir = makeSkill(sb.root, 'refactor', 520, 'Review and refactor modules');
  makeFlatSkill(sb.root, 'safe-refactor', 16, 'Review and refactor modules');
  // Also test a pure skill-size monolithic skill (no overlap) to verify Tier 2 split still works when non-overlapping.
  const soloDir = makeSkill(sb.root, 'solo-mono', 520, 'Bake sourdough bread recipes');

  const skills = scanSkills({ homeDir: sb.homeDir, localAppData: sb.localAppData, cwd: sb.cwd });
  const diag = runDoctorDiagnostics({
    harnesses: [],
    ecosystem: { skills, mcpServers: [], lsps: [], hooks: [], rules: [], configs: [], statuslines: [] },
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    pathEnv: '',
    env: {},
  });

  const overlapItem = diag.items.find((it) => it.kind === 'skill-overlap');
  const refactorBudgetItem = diag.items.find(
    (it) => it.kind === 'skill-budget' && it.key?.startsWith('skill-budget:monolithic-body:') && it.path === path.join(bigDir, 'SKILL.md')
  );
  const soloBudgetItem = diag.items.find(
    (it) => it.kind === 'skill-budget' && it.key?.startsWith('skill-budget:monolithic-body:') && it.path === path.join(soloDir, 'SKILL.md')
  );

  assert.ok(overlapItem, 'expected skill-overlap finding for refactor');
  assert.ok(refactorBudgetItem, 'expected skill-budget:monolithic-body finding for refactor');
  assert.ok(soloBudgetItem, 'expected skill-budget:monolithic-body finding for solo-mono');

  assert.ok(refactorBudgetItem.overlapReplacement, 'monolithic-body should record installed overlapReplacement');
  assert.equal(refactorBudgetItem.overlapReplacement.replacementId, 'safe-refactor');
  assert.equal(refactorBudgetItem.fixTier, FIX_TIERS.MANUAL_GUIDED);
  assert.equal(getItemFixTier(refactorBudgetItem), FIX_TIERS.MANUAL_GUIDED);
  assert.equal(isItemAutoFixable(refactorBudgetItem), false);
  assert.match(refactorBudgetItem.detail, /Overlaps with installed leaner skill safe-refactor/);

  // Non-overlapping monolithic skill remains Tier 2 confirm-with-diff.
  assert.equal(soloBudgetItem.overlapReplacement, undefined);
  assert.equal(getItemFixTier(soloBudgetItem), FIX_TIERS.CONFIRM_WITH_DIFF);
  assert.equal(isItemAutoFixable(soloBudgetItem), true);

  // planDoctorFixes() must NOT propose a Tier 2 split for `refactor`, while `solo-mono` remains planned in tier2.
  const bundle = await planDoctorFixes(diag, { cwd: sb.cwd, homeDir: sb.homeDir });
  // Windows may expand an 8.3 temp path when the split planner resolves the file.
  const splits = bundle.tier2.filter((plan) => plan.operation === 'skill-split');
  assert.deepEqual(splits.map((plan) => plan.key), [soloBudgetItem.key]);
  assert.equal(splits[0].targetPath, fs.realpathSync.native(soloBudgetItem.path));
  const deferredBudget = bundle.skipped.find(
    (s) => s.kind === 'skill-budget' && s.key === refactorBudgetItem.key
  );
  assert.ok(deferredBudget, 'deferred refactor monolithic-body should appear in skipped with guidance');
  assert.match(deferredBudget.reason, /safe-refactor/);
  assert.ok(deferredBudget.remediationSteps.some((s) => s.includes('hm skills replace refactor safe-refactor --dry-run')));
  assert.ok(deferredBudget.remediationSteps.some((s) => s.includes('hm skills keep refactor')));

  // Synthetic diagnostics (without runDoctorDiagnostics) passed directly to planDoctorFixes() also reconcile via symlink/real paths.
  const linkDir = path.join(sb.homeDir, '.claude', 'skills', 'refactor-link');
  fs.mkdirSync(path.dirname(linkDir), { recursive: true });
  fs.symlinkSync(bigDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
  const syntheticBundle = await planDoctorFixes(
    {
      items: [
        { ...overlapItem, skill: { ...overlapItem.skill } },
        {
          key: 'skill-budget:monolithic-body:synthetic',
          kind: 'skill-budget',
          severity: 'warn',
          title: 'Monolithic SKILL.md body: 520 lines and no references/ (refactor)',
          path: path.join(linkDir, 'SKILL.md'),
        },
      ],
    },
    { cwd: sb.cwd, homeDir: sb.homeDir }
  );
  assert.equal(syntheticBundle.tier2.length, 0);
  assert.equal(syntheticBundle.skipped.length, 2);

  // Once user runs `hm skills keep refactor`, skill-overlap clears and skill-budget resumes Tier 2 split eligibility.
  const keepRes = await actOnLargeSkill('keep', 'refactor', null, { ...sb, dryRun: false });
  assert.equal(keepRes.ok, true);
  const skillsAfterKeep = scanSkills({ homeDir: sb.homeDir, localAppData: sb.localAppData, cwd: sb.cwd });
  const diagAfterKeep = runDoctorDiagnostics({
    harnesses: [],
    ecosystem: { skills: skillsAfterKeep, mcpServers: [], lsps: [], hooks: [], rules: [], configs: [], statuslines: [] },
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    pathEnv: '',
    env: {},
  });
  assert.equal(diagAfterKeep.items.some((it) => it.kind === 'skill-overlap'), false);
  const refactorBudgetAfterKeep = diagAfterKeep.items.find(
    (it) => it.kind === 'skill-budget' && it.path === path.join(bigDir, 'SKILL.md')
  );
  assert.ok(refactorBudgetAfterKeep);
  assert.equal(refactorBudgetAfterKeep.overlapReplacement, undefined);
  assert.equal(getItemFixTier(refactorBudgetAfterKeep), FIX_TIERS.CONFIRM_WITH_DIFF);

  // Catalog-only overlap (no installed replacement) does NOT suppress Tier 2 skill-budget split.
  const catalogOnlyItems = [
    {
      kind: 'skill-overlap',
      path: path.join(soloDir, 'SKILL.md'),
      skill: {
        id: 'solo-mono',
        alternatives: [{ kind: 'catalog', id: 'skill-mattpocock', name: 'tdd', lines: 40, bytes: 900 }],
      },
    },
    {
      kind: 'skill-budget',
      key: 'skill-budget:monolithic-body:solo',
      path: path.join(soloDir, 'SKILL.md'),
    },
  ];
  reconcileSkillOverlapAndBudgetItems(catalogOnlyItems);
  assert.equal(catalogOnlyItems[1].overlapReplacement, undefined);
});

test('#1192 CLI integration: hm doctor --json and --fix (--dry-run & apply) for skill-overlap and skill-size', (t) => {
  // 1. skill-overlap + monolithic skill-budget scenario
  const sb1 = makeSandbox(t);
  makeSkill(sb1.root, 'refactor', 520, 'Review and refactor modules');
  makeFlatSkill(sb1.root, 'safe-refactor', 16, 'Review and refactor modules');

  const docJson1 = sb1.cli('doctor', '--json').json();
  const skillConfirmItems = docJson1.items.filter(
    (it) =>
      ['skill-overlap', 'skill-size', 'skill-budget'].includes(it.kind) &&
      it.fixTier === 'confirm-with-diff'
  );
  assert.equal(skillConfirmItems.length, 0, 'neither skill-overlap nor deferred skill-budget should be confirm-with-diff');
  const overlapJson1 = docJson1.items.find((it) => it.kind === 'skill-overlap');
  assert.equal(overlapJson1.fixTier, 'manual-guided');

  const norm = (s) => String(s || '').replace(/\s+/g, ' ');

  const dry1 = sb1.cli('doctor', '--fix', '--dry-run');
  assert.equal(dry1.status, 0, dry1.stderr);
  assert.equal(dry1.stdout.includes('item(s) skipped (no automated fix available)'), false);
  assert.match(norm(dry1.stdout), /skill-overlap/);
  assert.match(norm(dry1.stdout), /hm skills replace refactor safe-refactor --dry-run/);
  assert.match(norm(dry1.stdout), /hm skills remove refactor --dry-run/);
  assert.match(norm(dry1.stdout), /hm skills keep refactor/);
  assert.equal(dry1.stdout.includes('Tier 2'), false, 'must not emit contradictory Tier 2 split for overlapping refactor');

  const dryOverlap = sb1.cli('doctor', '--fix', 'skill-overlap', '--dry-run');
  assert.equal(dryOverlap.status, 0, dryOverlap.stderr);
  assert.match(norm(dryOverlap.stdout), /skill-overlap/);
  assert.match(norm(dryOverlap.stdout), /hm skills replace refactor safe-refactor --dry-run/);

  const apply1 = sb1.cli('doctor', '--fix', 'skill-overlap', '--yes');
  assert.equal(apply1.status, 0, apply1.stderr);
  assert.equal(apply1.stdout.includes('item(s) skipped (no automated fix available)'), false);
  assert.match(norm(apply1.stdout), /skill-overlap/);
  assert.match(norm(apply1.stdout), /hm skills replace refactor safe-refactor/);

  // 2. skill-size only scenario (no installed/catalog alternatives; flat body > 500 lines + references/ so only skill-size fires)
  const sb2 = makeSandbox(t);
  const customDir = makeFlatSkill(sb2.root, 'custom-guide', 510, 'Unique bespoke zymurgy checklist');
  write(path.join(customDir, 'references', 'notes.md'), '# Notes\n');

  const docJson2 = sb2.cli('doctor', '--json').json();
  const sizeConfirmItems = docJson2.items.filter(
    (it) =>
      ['skill-overlap', 'skill-size', 'skill-budget'].includes(it.kind) &&
      it.fixTier === 'confirm-with-diff'
  );
  assert.equal(sizeConfirmItems.length, 0);
  const sizeJson2 = docJson2.items.find((it) => it.kind === 'skill-size');
  assert.ok(sizeJson2);
  assert.equal(sizeJson2.fixTier, 'manual-guided');

  const dry2 = sb2.cli('doctor', '--fix', '--dry-run');
  assert.equal(dry2.status, 0, dry2.stderr);
  assert.equal(dry2.stdout.includes('item(s) skipped (no automated fix available)'), false);
  assert.match(norm(dry2.stdout), /skill-size/);
  assert.match(norm(dry2.stdout), /hm skills remove custom-guide --dry-run/);
  assert.match(norm(dry2.stdout), /hm skills keep custom-guide/);

  const apply2 = sb2.cli('doctor', '--fix', 'skill-size', '--yes');
  assert.equal(apply2.status, 0, apply2.stderr);
  assert.match(norm(apply2.stdout), /skill-size/);
  assert.match(norm(apply2.stdout), /hm skills remove custom-guide --dry-run/);
});

test('#1192 printDryRunOtherSkipped & printPostApplySkippedFindings never drop named items and redact secrets/homes', () => {
  const lines = [];
  const printWrapped = (text, opts = {}) => lines.push(`${opts.prefix || ''}${text}`);
  const secretToken = 'sk-ant-api03-secretvalue1234567890';
  const homePath = '/Users/alice/workspace/SKILL.md';
  const cleanRedacted = (v) =>
    String(v ?? '')
      .replace(secretToken, '[REDACTED]')
      .replace('/Users/alice', '~')
      .replace(/\s+/g, ' ')
      .trim();
  const c = { gray: (s) => s, yellow: (s) => s };

  printDryRunOtherSkipped(
    [
      {
        kind: 'skill-overlap',
        title: `Large SKILL.md (refactor) ${secretToken} ${homePath}`,
        fixTier: 'confirm-with-diff',
        reason: 'Needs explicit choice',
        remediationSteps: [`Run hm skills replace refactor safe-refactor --dry-run for ${homePath}`],
      },
      {
        kind: 'mcp-windows',
        title: 'Custom skipped item',
        fixTier: 'confirm-with-diff',
        reason: 'Skipped because config is read-only',
      },
    ],
    {
      safeOnly: false,
      dash: '—',
      printWrapped,
      cleanRedacted,
      c,
      buildTier3RemediationSteps,
    }
  );

  const joined = lines.join('\n');
  assert.equal(joined.includes('item(s) skipped (no automated fix available)'), false);
  assert.equal(joined.includes(secretToken), false);
  assert.equal(joined.includes('/Users/alice'), false);
  assert.match(joined, /\[skip\] skill-overlap — Large SKILL\.md \(refactor\) \[REDACTED\] ~\/workspace\/SKILL\.md \(Needs explicit choice\)/);
  assert.match(joined, /hm skills replace refactor safe-refactor --dry-run/);
  assert.match(joined, /\[skip\] mcp-windows — Custom skipped item \(Skipped because config is read-only\)/);

  const postLines = [];
  printPostApplySkippedFindings(
    [
      {
        kind: 'skill-size',
        title: 'Large SKILL.md (custom)',
        fixTier: 'manual-guided',
        reason: 'Manual-guided diagnostic',
        remediationSteps: ['Run hm skills remove custom --dry-run'],
      },
    ],
    {
      dash: '—',
      printWrapped: (text, opts = {}) => postLines.push(`${opts.prefix || ''}${text}`),
      cleanRedacted,
      c,
      getFixTierBadge: () => '[manual]',
      buildTier3RemediationSteps,
    }
  );
  const postJoined = postLines.join('\n');
  assert.match(postJoined, /\[manual\] skill-size — Large SKILL\.md \(custom\)/);
  assert.match(postJoined, /hm skills remove custom --dry-run/);
});
