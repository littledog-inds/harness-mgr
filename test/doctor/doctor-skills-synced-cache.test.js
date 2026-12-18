import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import {
  buildClaudeSyncedCacheRoots,
  isClaudeSyncedSkillCachePath,
} from '../../src/doctor/instruction-skills.js';
import { SKILL_MD_BODY_MAX_LINES } from '../../src/doctor/constants.js';
import { MAX_RULES_WALK_ENTRIES } from '../../src/doctor/instruction-files.js';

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
