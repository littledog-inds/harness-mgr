// #1195: tailored Tier 3 remediation steps for `cache-bloat` and `skill-broken-reference`.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  buildRedactedDoctorHandoffPrompt,
  buildTier3RemediationSteps,
  getTier3RemediationContract,
} from '../../src/doctor-tier3.js';
import { planDoctorFix, planDoctorFixes } from '../../src/doctor/fixers/index.js';
import { lintSkillDisclosure } from '../../src/ecosystem/skill-budget.js';
import { runSkillsLint } from '../../src/cli/skills-budget.js';
import { measureSkillDisclosure } from '../../src/ecosystem/skill-tiers.js';

const GENERIC_BOILERPLATE = 'Apply the recommended manual configuration change';

function makeTempDir(prefix = 'hm-1195-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
}

test('#1195 cache-bloat: data footprint with ~0 B reclaimable cache gives tailored guidance', () => {
  const item = {
    key: 'cache-bloat:antigravity',
    kind: 'cache-bloat',
    severity: 'info',
    title: 'Antigravity CLI large data footprint',
    subtitle: '842.0 MB',
    detail:
      'Data directory (842.0 MB) exceeds 500.0 MB threshold (reclaimable cache: 0 B). Inspect before removing session/config files.',
    harness: { id: 'antigravity', name: 'Antigravity CLI', dataDirs: ['/Users/alice/.gemini/antigravity-cli'] },
    path: '/Users/alice/.gemini/antigravity-cli',
    sizeBytes: 842 * 1024 * 1024,
    cacheBytes: 0,
    dataBytes: 842 * 1024 * 1024,
    thresholdBytes: 500 * 1024 * 1024,
    cacheDirs: [],
    pruneTarget: {
      harnessId: 'antigravity',
      canPrune: false,
      cacheDirs: [],
      cacheBytes: 0,
      thresholdBytes: 500 * 1024 * 1024,
    },
  };

  const steps = buildTier3RemediationSteps(item);
  const all = steps.join('\n');
  const firstTwo = steps.slice(0, 2).join('\n');

  assert.equal(steps.length, 3);
  assert.ok(!all.includes(GENERIC_BOILERPLATE), 'must not emit generic configuration change boilerplate');
  assert.ok(firstTwo.includes('~/.gemini/antigravity-cli'), 'must show home-redacted directory in first 2 steps');
  assert.ok(!all.includes('alice'), 'must redact personal username');
  assert.match(firstTwo, /data footprint/i);
  assert.match(firstTwo, /reclaimable cache.*0\s*B/i);
  assert.match(firstTwo, /old sessions|logs/i);
  assert.match(firstTwo, /before deleting/i);
});

test('#1195 cache-bloat: capped, unscanned, retention-managed, and minimal fixtures', async () => {
  // 1. Capped footprint (≥ prefix)
  const cappedSteps = buildTier3RemediationSteps({
    kind: 'cache-bloat',
    severity: 'info',
    title: 'Gemini CLI large data footprint (≥ 600.0 MB, capped)',
    path: '/home/bob/.gemini',
    sizeBytes: 600 * 1024 * 1024,
    dataBytes: 600 * 1024 * 1024,
    cacheBytes: 0,
    footprintCapped: true,
    harness: { id: 'gemini', name: 'Gemini CLI' },
    pruneTarget: { canPrune: false, footprintCapped: true, cacheBytes: 0 },
  });
  assert.ok(!cappedSteps.join('\n').includes(GENERIC_BOILERPLATE));
  assert.match(cappedSteps[0], /≥/);
  assert.ok(cappedSteps[0].includes('~/.gemini'));

  // 1b. Capped below threshold (e.g. entry cap hit with 0 B or cache == sizeBytes)
  const cappedBelowSteps = buildTier3RemediationSteps({
    kind: 'cache-bloat',
    severity: 'info',
    title: 'OpenCode footprint scan capped (≥ 120.0 MB)',
    path: '/home/bob/.cache/opencode',
    sizeBytes: 120 * 1024 * 1024,
    dataBytes: 0,
    cacheBytes: 120 * 1024 * 1024,
    thresholdBytes: 500 * 1024 * 1024,
    footprintCapped: true,
    harness: { id: 'opencode', name: 'OpenCode' },
    pruneTarget: { canPrune: false, footprintCapped: true, cacheBytes: 120 * 1024 * 1024, thresholdBytes: 500 * 1024 * 1024 },
  });
  const cappedBelowText = cappedBelowSteps.join('\n');
  assert.ok(!cappedBelowText.includes(GENERIC_BOILERPLATE));
  assert.doesNotMatch(cappedBelowText, /primarily a data footprint/i);
  assert.match(cappedBelowSteps[0], /incomplete measurements|entry cap/i);

  // 2. Unscanned footprint (entry cap reached)
  const unscannedSteps = buildTier3RemediationSteps({
    kind: 'cache-bloat',
    severity: 'info',
    title: 'Codex footprint unscanned (cap reached)',
    path: '/home/bob/.codex',
    footprintUnscanned: true,
    cacheBytes: null,
    dataBytes: null,
    harness: { id: 'codex', name: 'Codex CLI' },
    pruneTarget: { canPrune: false, footprintUnscanned: true },
  });
  assert.ok(!unscannedSteps.join('\n').includes(GENERIC_BOILERPLATE));
  assert.match(unscannedSteps[0], /entry cap/i);
  assert.match(unscannedSteps[0], /data vs reclaimable cache/i);
  assert.match(unscannedSteps[1], /old sessions|logs/i);

  // 3. Retention-managed warn item
  const retentionItem = {
    key: 'cache-bloat:claude',
    kind: 'cache-bloat',
    severity: 'warn',
    title: 'Claude Code cache bloat',
    detail:
      'Cache footprint (700.0 MB) exceeds 500.0 MB threshold. Retention-managed directories require manual review or `hm doctor --fix state-bloat`.',
    path: '/Users/alice/.claude/debug',
    sizeBytes: 700 * 1024 * 1024,
    cacheBytes: 700 * 1024 * 1024,
    dataBytes: 0,
    harness: { id: 'claude', name: 'Claude Code' },
    pruneTarget: { canPrune: false, cacheDirs: [], cacheBytes: 700 * 1024 * 1024 },
  };
  const retentionSteps = buildTier3RemediationSteps(retentionItem);
  assert.ok(!retentionSteps.join('\n').includes(GENERIC_BOILERPLATE));
  assert.match(retentionSteps[0], /retention-managed/i);
  assert.match(retentionSteps[1], /hm doctor --fix state-bloat --dry-run/);

  // 4. Minimal fixture with no path and no byte counts
  const minimalSteps = buildTier3RemediationSteps({
    kind: 'cache-bloat',
    severity: 'info',
    title: 'Test cache-bloat',
    harness: 'claude',
  });
  const minimalText = minimalSteps.join('\n');
  assert.ok(!minimalText.includes(GENERIC_BOILERPLATE));
  assert.ok(!minimalText.includes('the affected config file'));
  assert.match(minimalText, /data footprint/i);
  assert.match(minimalText, /reclaimable cache/i);

  // 5. Integration through planDoctorFix and planDoctorFixes
  const singlePlan = await planDoctorFix(retentionItem);
  assert.equal(singlePlan.status, 'skipped');
  assert.equal(singlePlan.fixTier, 'manual-guided');
  assert.ok(Array.isArray(singlePlan.remediationSteps) && singlePlan.remediationSteps.length >= 2);
  assert.ok(!singlePlan.remediationSteps.join('\n').includes(GENERIC_BOILERPLATE));

  const batchPlan = await planDoctorFixes({ items: [retentionItem] });
  assert.equal(batchPlan.skipped.length, 1);
  assert.ok(!batchPlan.skipped[0].remediationSteps.join('\n').includes(GENERIC_BOILERPLATE));
});

test('#1195 skill-broken-reference: names missing target, file/line, and all three fixes', () => {
  const withStructured = {
    key: 'skill-broken-reference:abc123:def456',
    kind: 'skill-broken-reference',
    severity: 'error',
    title: 'Broken link scripts/detect.js in skill avoid-ai-writing',
    subtitle: 'missing file',
    detail:
      '~/.agents/skills/avoid-ai-writing/SKILL.md:158 links scripts/detect.js, but that file does not exist. The agent cannot load it on demand. Add the file, fix the link, or mark an external/example path with <!-- hm-external -->.',
    harness: null,
    path: '/Users/alice/.agents/skills/avoid-ai-writing/SKILL.md',
    line: 158,
    brokenLink: 'scripts/detect.js',
    brokenReason: 'missing',
  };

  // Test both structured metadata AND fallback extraction when brokenLink is absent
  const withoutStructured = { ...withStructured };
  delete withoutStructured.brokenLink;
  delete withoutStructured.brokenReason;

  for (const [label, item] of [
    ['with brokenLink', withStructured],
    ['fallback title/detail extraction', withoutStructured],
  ]) {
    const steps = buildTier3RemediationSteps(item);
    const all = steps.join('\n');
    const firstTwo = steps.slice(0, 2).join('\n');

    assert.equal(steps.length, 3, `${label}: expected 3 steps`);
    assert.ok(!all.includes(GENERIC_BOILERPLATE), `${label}: must not emit generic configuration boilerplate`);
    assert.ok(!all.includes('alice'), `${label}: must redact personal username`);
    assert.ok(firstTwo.includes('~/.agents/skills/avoid-ai-writing/SKILL.md'), `${label}: must include redacted SKILL.md path`);
    assert.ok(firstTwo.includes('line 158'), `${label}: must include line number`);
    assert.ok(firstTwo.includes('scripts/detect.js'), `${label}: must name missing target`);
    assert.match(firstTwo, /add the missing file/i, `${label}: must mention adding the missing file`);
    assert.match(firstTwo, /fix the link/i, `${label}: must mention fixing the link`);
    assert.ok(firstTwo.includes('<!-- hm-external -->'), `${label}: must mention <!-- hm-external -->`);
  }
});

test('#1195 skill-broken-reference: outside-skill variant, minimal fixture, and lintSkillDisclosure -> planDoctorFixes', async () => {
  // 1. Traversal outside-skill variant (must NOT recommend <!-- hm-external --> as a valid fix)
  const traversalSteps = buildTier3RemediationSteps({
    kind: 'skill-broken-reference',
    severity: 'error',
    title: 'Broken link references/../../secret-notes.md in skill my-skill',
    subtitle: 'leaves the skill directory',
    detail:
      '~/.agents/skills/my-skill/SKILL.md:12 links references/../../secret-notes.md, which resolves outside the skill directory. Keep references/ and scripts/ links inside the skill.',
    path: '/home/bob/.agents/skills/my-skill/SKILL.md',
    line: 12,
    brokenLink: 'references/../../secret-notes.md',
    brokenReason: 'outside-skill',
  });
  assert.ok(!traversalSteps.join('\n').includes(GENERIC_BOILERPLATE));
  assert.ok(traversalSteps.slice(0, 2).join('\n').includes('references/../../secret-notes.md'));
  assert.match(traversalSteps.slice(0, 2).join('\n'), /outside the skill directory/i);
  assert.ok(!traversalSteps.join('\n').includes('<!-- hm-external -->'), 'traversal refs must not suggest <!-- hm-external -->');
  assert.match(traversalSteps[1], /\.\.\/?.*traversal|traversal/i);
  assert.ok(!traversalSteps[2].includes('hm skills --lint'), 'must use `hm skills lint`, not `hm skills --lint`');
  assert.ok(traversalSteps[2].includes('hm skills lint'));

  // 1b. Non-traversal outside-skill variant (e.g. symlink leaving skill dir)
  const symlinkOutsideSteps = buildTier3RemediationSteps({
    kind: 'skill-broken-reference',
    severity: 'error',
    title: 'Broken link references/external-link.md in skill my-skill',
    subtitle: 'leaves the skill directory',
    path: '/home/bob/.agents/skills/my-skill/SKILL.md',
    line: 15,
    brokenLink: 'references/external-link.md',
    brokenReason: 'outside-skill',
  });
  assert.ok(symlinkOutsideSteps[1].includes('<!-- hm-external -->'));

  // 2. Minimal fixture (no path/line/brokenLink)
  const minimalSteps = buildTier3RemediationSteps({
    kind: 'skill-broken-reference',
    severity: 'error',
    title: 'Test skill-broken-reference',
  });
  const minimalText = minimalSteps.join('\n');
  assert.ok(!minimalText.includes(GENERIC_BOILERPLATE));
  assert.ok(!minimalText.includes('the affected config file'));
  assert.ok(minimalText.includes('<!-- hm-external -->'));

  // 3. End-to-end: real SKILL.md -> measureSkillDisclosure -> lintSkillDisclosure -> planDoctorFixes
  const tmp = makeTempDir();
  try {
    const skillDir = path.join(tmp, '.agents', 'skills', 'avoid-ai-writing');
    fs.mkdirSync(skillDir, { recursive: true });
    const skillMd = path.join(skillDir, 'SKILL.md');
    const skillText = [
      '---',
      'name: avoid-ai-writing',
      'description: Keep prose clear and direct.',
      '---',
      '',
      '# Avoid AI Writing',
      '',
      'Run [detector](scripts/detect.js) before finalizing.',
      '',
    ].join('\n');
    fs.writeFileSync(skillMd, skillText, 'utf8');
    const disclosure = measureSkillDisclosure({ text: skillText, skillRealDir: fs.realpathSync(skillDir), fallbackName: 'avoid-ai-writing' });
    assert.equal(disclosure.danglingReferences.length, 1);
    const lintItems = lintSkillDisclosure({
      skills: [
        {
          name: 'avoid-ai-writing',
          scope: 'universal',
          harnessIds: ['claude'],
          path: skillMd,
          disclosure,
        },
      ],
    });
    const broken = lintItems.find((it) => it.kind === 'skill-broken-reference');
    assert.ok(broken);
    assert.equal(broken.brokenLink, 'scripts/detect.js');
    assert.equal(broken.brokenReason, 'missing');

    const bundle = await planDoctorFixes({ items: [broken] }, { homeDir: tmp });
    assert.equal(bundle.skipped.length, 1);
    const plannedSteps = bundle.skipped[0].remediationSteps.join('\n');
    assert.ok(!plannedSteps.includes(GENERIC_BOILERPLATE));
    assert.ok(plannedSteps.includes('scripts/detect.js'));
    assert.ok(plannedSteps.includes('<!-- hm-external -->'));
    assert.ok(plannedSteps.includes('line 8'));
    assert.ok(!plannedSteps.includes('hm skills --lint'));

    // 4. runSkillsLint (`hm skills lint --json`) redacts secret tokens in brokenLink as well as title/detail
    const secret = 'sk-proj-TestSecretToken1234567890abcd';
    fs.writeFileSync(
      skillMd,
      [
        '---',
        'name: avoid-ai-writing',
        'description: Keep prose clear and direct.',
        '---',
        '',
        '# Avoid AI Writing',
        '',
        `Run \`scripts/detect-${secret}.js\` before finalizing.`,
        '',
      ].join('\n'),
      'utf8'
    );
    const lintRes = await runSkillsLint({ cwd: tmp });
    const lintBroken = lintRes.items.find((it) => it.kind === 'skill-broken-reference');
    assert.ok(lintBroken, 'expected skill-broken-reference item from runSkillsLint');
    assert.ok(!JSON.stringify(lintBroken).includes(secret), 'runSkillsLint JSON must redact secrets in brokenLink');
  } finally {
    rmTemp(tmp);
  }
});

test('#1195 cross-platform home-path and secret redaction across steps, contract, and handoff prompt', () => {
  const secret = 'sk-proj-TestSecretToken1234567890abcd';
  const crossPlatformPaths = [
    { label: 'macOS', raw: '/Users/alice/.gemini/antigravity-cli', forbidden: 'alice' },
    { label: 'Linux', raw: '/home/bob/.gemini/antigravity-cli', forbidden: 'bob' },
    { label: 'Windows', raw: 'C:\\Users\\Jane Smith\\.gemini\\antigravity-cli', forbidden: 'Jane Smith' },
    { label: 'WSL UNC', raw: '\\\\wsl.localhost\\Ubuntu\\home\\carol\\.gemini\\antigravity-cli', forbidden: 'carol' },
  ];

  for (const cp of crossPlatformPaths) {
    const cacheItem = {
      kind: 'cache-bloat',
      severity: 'info',
      title: `Antigravity CLI large data footprint (${secret})`,
      path: cp.raw,
      sizeBytes: 600 * 1024 * 1024,
      dataBytes: 600 * 1024 * 1024,
      cacheBytes: 0,
      harness: { id: 'antigravity', name: 'Antigravity CLI' },
      pruneTarget: { canPrune: false, cacheBytes: 0 },
    };
    const contract = getTier3RemediationContract(cacheItem);
    const prompt = buildRedactedDoctorHandoffPrompt(cacheItem);
    const combined = `${contract.steps.join('\n')}\n${prompt}`;
    assert.ok(!combined.includes(cp.forbidden), `${cp.label}: username leaked in cache-bloat output`);
    assert.ok(!combined.includes(secret), `${cp.label}: secret leaked in cache-bloat output`);
    assert.ok(!combined.includes(GENERIC_BOILERPLATE), `${cp.label}: generic boilerplate appeared`);
    assert.ok(contract.steps[0].includes('~/.gemini/antigravity-cli'), `${cp.label}: expected ~/... redacted path`);

    const skillPath = cp.raw.replace('antigravity-cli', 'skills/avoid-ai-writing/SKILL.md');
    const skillItem = {
      kind: 'skill-broken-reference',
      severity: 'error',
      title: `Broken link ${cp.raw}/scripts/detect.js?token=${secret} in skill demo`,
      path: skillPath,
      line: 14,
      brokenLink: `${cp.raw}/scripts/detect.js?token=${secret}`,
      brokenReason: 'missing',
    };
    const skillSteps = buildTier3RemediationSteps(skillItem).join('\n');
    const skillPrompt = buildRedactedDoctorHandoffPrompt(skillItem);
    const skillCombined = `${skillSteps}\n${skillPrompt}`;
    assert.ok(!skillCombined.includes(cp.forbidden), `${cp.label}: username leaked in skill-broken-reference output`);
    assert.ok(!skillCombined.includes(secret), `${cp.label}: secret leaked in skill-broken-reference output`);
    assert.ok(!skillCombined.includes(GENERIC_BOILERPLATE), `${cp.label}: generic boilerplate appeared`);
    assert.ok(skillSteps.includes('line 14'));
    assert.ok(skillSteps.includes('<!-- hm-external -->'));
  }
});
