import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  SKILL_MD_BODY_MAX_LINES,
  checkInstructionAndRulesHygiene,
  runDoctorDiagnostics,
} from '../../src/doctor.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { rmTemp } from '../helpers/rm-temp.js';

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
