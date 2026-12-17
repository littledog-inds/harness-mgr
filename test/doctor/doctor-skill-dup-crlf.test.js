import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { checkEcosystemHealth, runDoctorDiagnostics } from '../../src/doctor.js';
import {
  getItemFixTier,
  isItemAutoFixable,
  planDoctorFix,
  planDoctorFixes,
  applyDoctorFix,
} from '../../src/doctor-fixers.js';
import {
  shouldNormalizeSkillFileLineEndings,
  fingerprintSkillTree,
} from '../../src/doctor/skill-tree.js';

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
