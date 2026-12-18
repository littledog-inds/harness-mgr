// #728: Dangling skill symlink preview metadata, harness attribution, remediation steps,
// Windows slash normalization, and Windows LOCALAPPDATA skill-install isolation.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { checkEcosystemHealth } from '../../src/doctor/ecosystem-health.js';
import { checkInstructionAndRulesHygiene } from '../../src/doctor/instructions.js';
import {
  buildRedactedDoctorHandoffPrompt,
  buildRedactedDoctorPreview,
  buildTier3RemediationSteps,
  redactDoctorText,
} from '../../src/doctor-tier3.js';
import { getItemFixTier } from '../../src/doctor-fixers.js';
import {
  inferSkillHarnessFromScopeOrPath,
  isDanglingSymlinkFinding,
} from '../../src/doctor/dangling-preview.js';
import { stripExtendedLocalDrivePrefix } from '../../src/doctor/dangling-links.js';
import { detectSkillInstallHarnesses } from '../../src/skill-install.js';
import { buildDoctorInspectorPanel } from '../../src/tui/doctor.js';
import { stripAnsi } from '../../src/text.js';

function makeTmp(t, prefix = 'hm-728-') {
  const dir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  t.after(() => rmTemp(dir));
  return dir;
}

function symlinkOrSkip(t, target, linkPath, type = 'dir') {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  try {
    fs.symlinkSync(target, linkPath, process.platform === 'win32' ? type : undefined);
    return true;
  } catch (err) {
    if (process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES')) {
      t.skip('symlinks unavailable without Developer Mode or elevation on Windows');
      return false;
    }
    throw err;
  }
}

test('#728 end-to-end dangling skill symlink attributes harness, renders structured preview, and avoids generic hygiene steps', (t) => {
  const home = makeTmp(t, 'hm-728-e2e-');
  const cwd = path.join(home, 'workspace');
  fs.mkdirSync(cwd, { recursive: true });

  const hermesHome = path.join(home, '.hermes');
  const hermesLink = path.join(hermesHome, 'skills', 'demo');
  const claudeLink = path.join(home, '.claude', 'skills', 'alpha');
  const sharedLink = path.join(home, '.agents', 'skills', 'shared-gone');

  const missingHermesTarget = path.join(home, '.agents', 'skills', 'missing-demo');
  const missingClaudeTarget = path.join(home, '.agents', 'skills', 'missing-alpha');
  const externalMissing = path.join(os.tmpdir(), 'hm-728-external-nonexistent-target');

  if (!symlinkOrSkip(t, missingHermesTarget, hermesLink, 'junction')) return;
  if (!symlinkOrSkip(t, missingClaudeTarget, claudeLink, 'junction')) return;
  if (!symlinkOrSkip(t, externalMissing, sharedLink, 'junction')) return;

  const skills = scanSkills({ homeDir: home, hermesHome, cwd });
  const health = checkEcosystemHealth({ skills }, { homeDir: home, cwd });

  const hermesItem = health.items.find((it) => it.path === hermesLink);
  const claudeItem = health.items.find((it) => it.path === claudeLink);
  const sharedItem = health.items.find((it) => it.path === sharedLink);
  assert.ok(hermesItem, 'Hermes dangling skill symlink finding emitted');
  assert.ok(claudeItem, 'Claude dangling skill symlink finding emitted');
  assert.ok(sharedItem, 'Shared dangling skill symlink finding emitted');

  assert.equal(hermesItem.harness, 'hermes');
  assert.equal(claudeItem.harness, 'claude');
  assert.equal(sharedItem.harness, null);
  assert.ok(hermesItem.actions.includes('preview'));

  // Auto-fixable Hermes dangling symlink preview
  const hermesTier = getItemFixTier(hermesItem);
  assert.equal(hermesTier, 'safe-auto');
  const hermesPv = buildRedactedDoctorPreview(hermesItem, { homeDir: home, fixTier: hermesTier });
  assert.match(hermesPv.text, /^Harness:\s+hermes$/m);
  assert.equal(hermesPv.text.includes('your harness'), false);
  assert.equal(hermesPv.text.includes('Unavailable (broken-symlink)'), false);
  assert.match(hermesPv.text, /^Type:\s+Symbolic link \(dangling\)$/m);
  assert.match(hermesPv.text, /^Target:\s+~\/\.agents\/skills\/missing-demo \(missing\)$/m);
  assert.match(hermesPv.text, /^Status:\s+Broken symlink — target does not exist$/m);
  assert.match(hermesPv.text, /`?\[f\]`? in Doctor/);
  assert.equal(hermesPv.text.includes('@import'), false);
  assert.equal(hermesPv.text.includes('.cursorrules'), false);
  assert.equal(hermesPv.text.includes('NUL corruption'), false);
  assert.equal(hermesPv.text.includes('or preview it ([v])'), false);

  // Manual shared dangling symlink (external target outside home/cwd)
  const sharedTier = getItemFixTier(sharedItem);
  assert.equal(sharedTier, 'manual-guided');
  const sharedPv = buildRedactedDoctorPreview(sharedItem, { homeDir: home, fixTier: sharedTier });
  assert.match(sharedPv.text, /^Harness:\s+Universal \(~\/\.agents\)$/m);
  assert.equal(sharedPv.text.includes('your harness'), false);
  assert.match(sharedPv.text, /Remove the broken symlink/);
  assert.equal(sharedPv.text.includes('hm doctor --fix instruction-hygiene'), false);

  // Ask Agent handoff inherits harness and tailored dangling symlink steps
  const prompt = buildRedactedDoctorHandoffPrompt(hermesItem, { homeDir: home, fixTier: hermesTier });
  assert.match(prompt, /\*\*Harness:\*\* hermes/);
  assert.equal(prompt.includes('@import'), false);
  assert.equal(prompt.includes('.cursorrules'), false);

  // Doctor Inspector renders Harness, redacted Target, and [f] remove link for auto-fixable links
  const insp = stripAnsi(buildDoctorInspectorPanel({ doctorDiagnostics: { items: [hermesItem] } }, hermesItem, 96, 26).join('\n'));
  assert.match(insp, /Harness\s+hermes/);
  assert.match(insp, /Target\s+~\/\.agents\/skills\/missing-demo/);
  assert.match(insp, /remove link/);
});

test('#728 instruction-skills check sets harness on dangling skill symlinks', (t) => {
  const home = makeTmp(t, 'hm-728-inst-');
  const cwd = path.join(home, 'proj');
  fs.mkdirSync(cwd, { recursive: true });
  const link = path.join(home, '.codex', 'skills', 'gone');
  if (!symlinkOrSkip(t, path.join(home, '.agents', 'skills', 'gone'), link, 'junction')) return;

  const res = checkInstructionAndRulesHygiene({ homeDir: home, cwd });
  const item = res.items.find((it) => it.path === link);
  assert.ok(item, 'dangling codex skill symlink emitted');
  assert.equal(item.harness, 'codex');
  assert.ok(item.actions.includes('preview'));
});

test('#728 circular symlink loop shows loop metadata and manual loop remediation steps', (t) => {
  if (process.platform === 'win32') {
    t.skip('POSIX symlink loop semantics');
    return;
  }
  const home = makeTmp(t, 'hm-728-loop-');
  const skillsDir = path.join(home, '.claude', 'skills');
  fs.mkdirSync(skillsDir, { recursive: true });
  const linkA = path.join(skillsDir, 'loop-a');
  const linkB = path.join(skillsDir, 'loop-b');
  fs.symlinkSync(linkB, linkA);
  fs.symlinkSync(linkA, linkB);

  const item = {
    key: `instruction-hygiene:dangling-symlink:${linkA}`,
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Dangling skill symlink: loop-a',
    subtitle: 'symlink loop',
    detail: `${linkA} is a circular symlink loop (cycles via ${linkB}).`,
    harness: 'claude',
    path: linkA,
    symlinkTarget: linkB,
    danglingInstructionLink: false,
  };
  const pv = buildRedactedDoctorPreview(item, { homeDir: home, fixTier: 'safe-auto' });
  assert.match(pv.text, /^Kind:\s+instruction-hygiene \[manual\]$/m, 'loop findings force [manual] badge');
  assert.match(pv.text, /^Type:\s+Symbolic link \(circular loop\)$/m);
  assert.match(pv.text, /^Status:\s+Circular symlink loop — cannot resolve target$/m);
  assert.match(pv.text, /Break the cycle/);
  assert.equal(pv.text.includes('Unavailable (loop)'), false);
  assert.equal(pv.text.includes('hm doctor --fix'), false);
});

test('#728 Windows home-path redaction normalizes mixed backslashes and masks spaced/WSL/extended paths', () => {
  const rawDetail =
    'C:\\Users\\alice\\AppData\\Local\\hermes\\skills\\demo is a dangling skill symlink ' +
    '(points to missing target C:\\Users\\alice\\AppData\\Local\\Temp\\hm-617-neSfPD\\.agents\\skills\\demo).';
  const redacted = redactDoctorText(rawDetail);
  assert.equal(redacted.includes('alice'), false);
  assert.equal(redacted.includes('\\'), false, `mixed backslashes must be normalized: ${redacted}`);
  assert.ok(redacted.includes('~/AppData/Local/hermes/skills/demo'));
  assert.ok(redacted.includes('~/AppData/Local/Temp/hm-617-neSfPD/.agents/skills/demo'));

  // Preview for issue #728 exact Windows Hermes item (not present on disk -> missing status)
  const item = {
    key: 'instruction-hygiene:dangling-symlink:c:/users/alice/appdata/local/hermes/skills/demo',
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Dangling skill symlink: demo',
    subtitle: 'broken symlink',
    detail: rawDetail,
    harness: null,
    path: 'C:\\Users\\alice\\AppData\\Local\\hermes\\skills\\demo',
    symlinkTarget: '\\\\?\\C:\\Users\\alice\\AppData\\Local\\Temp\\hm-617-neSfPD\\.agents\\skills\\demo',
    danglingInstructionLink: false,
  };
  const pv = buildRedactedDoctorPreview(item, { fixTier: 'manual-guided' });
  assert.equal(pv.text.includes('alice'), false);
  assert.equal(pv.text.includes('\\\\?\\'), false);
  assert.equal(pv.text.includes('~/AppData\\Local'), false, `no mixed slashes in preview:\n${pv.text}`);
  assert.match(pv.text, /^Harness:\s+hermes$/m);
  assert.match(pv.text, /^File:\s+~\/AppData\/Local\/hermes\/skills\/demo$/m);
  assert.match(pv.text, /^Target:\s+~\/AppData\/Local\/Temp\/hm-617-neSfPD\/\.agents\/skills\/demo \(missing\)$/m);
  assert.match(pv.text, /Status:\s+Missing — symlink no longer exists on disk/);

  // Extended local drive helper
  assert.equal(stripExtendedLocalDrivePrefix('\\\\?\\C:\\Users\\alice\\demo'), 'C:\\Users\\alice\\demo');
  assert.equal(stripExtendedLocalDrivePrefix('\\\\server\\share\\demo'), '\\\\server\\share\\demo');

  // Spaced Windows profile and WSL UNC profile
  const spaced = redactDoctorText('C:\\Users\\Jane Smith\\AppData\\Local\\hermes\\skills\\demo');
  assert.equal(spaced.includes('Jane'), false);
  assert.equal(spaced.includes('Smith'), false);
  assert.equal(spaced, '~/AppData/Local/hermes/skills/demo');

  const wsl = redactDoctorText('\\\\wsl.localhost\\Ubuntu\\home\\janedoe\\.hermes\\skills\\demo');
  assert.equal(wsl.includes('janedoe'), false);
  assert.equal(wsl, '~/.hermes/skills/demo');
});

test('#728 security: dangling symlink preview redacts secrets, protected auth paths, UNC targets, and ANSI escapes', (t) => {
  const home = makeTmp(t, 'hm-728-sec-');
  const canary = 'sk-ant-api03-SecretCanaryToken9876543210';

  const secretItem = {
    key: 'instruction-hygiene:dangling-symlink:/tmp/demo',
    kind: 'instruction-hygiene',
    severity: 'error',
    title: 'Dangling skill symlink: demo',
    subtitle: 'broken symlink',
    detail: `Dangling link points to ${home}/${canary}/demo`,
    harness: 'hermes',
    path: path.join(home, '.hermes', 'skills', 'demo'),
    symlinkTarget: path.join(home, `${canary}\x1b[31m`, 'demo'),
  };
  const secretPv = buildRedactedDoctorPreview(secretItem, { homeDir: home });
  assert.equal(secretPv.text.includes(canary), false, 'secret token must never appear in preview');
  assert.equal(secretPv.text.includes('\x1b'), false, 'ANSI escape must be stripped from target');

  const authItem = {
    ...secretItem,
    detail: 'Dangling link to auth file',
    symlinkTarget: path.join(home, '.ssh', 'id_rsa'),
  };
  const authPv = buildRedactedDoctorPreview(authItem, { homeDir: home });
  assert.match(authPv.text, /Target:\s+\[protected path\]/);
  assert.equal(authPv.text.includes('id_rsa'), false);
  const authInsp = stripAnsi(buildDoctorInspectorPanel({ doctorDiagnostics: { items: [authItem] } }, authItem, 96, 24).join('\n'));
  assert.match(authInsp, /Target\s+\[protected path\]/);
  assert.equal(authInsp.includes('id_rsa'), false);

  const uncItem = {
    ...secretItem,
    detail: 'Dangling link to remote share',
    symlinkTarget: '\\\\fileserver\\private\\skills\\demo',
  };
  const uncPv = buildRedactedDoctorPreview(uncItem, { homeDir: home });
  assert.match(uncPv.text, /Target:\s+\[remote path withheld\]/);
  assert.equal(uncPv.text.includes('fileserver'), false);
  const uncInsp = stripAnsi(buildDoctorInspectorPanel({ doctorDiagnostics: { items: [uncItem] } }, uncItem, 96, 24).join('\n'));
  assert.match(uncInsp, /Target\s+\[remote path withheld\]/);
  assert.equal(uncInsp.includes('fileserver'), false);
});

test('#728 non-dangling instruction-hygiene items keep standard instruction-hygiene remediation steps', () => {
  const importDangling = {
    key: 'instruction-hygiene:import-dangling:/repo/CLAUDE.md:4:./missing.md',
    kind: 'instruction-hygiene',
    severity: 'warn',
    title: 'Broken @import (dangling symlink): @./missing.md',
    subtitle: 'dangling symlink · line 4',
    harness: 'claude',
    path: '/repo/CLAUDE.md',
  };
  assert.equal(isDanglingSymlinkFinding(importDangling), false);
  const steps = buildTier3RemediationSteps(importDangling).join('\n');
  assert.match(steps, /@import/);

  assert.equal(inferSkillHarnessFromScopeOrPath('Hermes', null), 'hermes');
  assert.equal(inferSkillHarnessFromScopeOrPath(null, 'C:\\Users\\alice\\AppData\\Local\\hermes\\skills\\demo'), 'hermes');
  assert.equal(inferSkillHarnessFromScopeOrPath(null, '/home/alice/.gemini/antigravity/skills/demo'), 'antigravity');
  assert.equal(inferSkillHarnessFromScopeOrPath('Universal (~/.agents)', '/home/alice/.agents/skills/demo'), null);
});

test('#728 detectSkillInstallHarnesses isolates win32 Hermes root to supplied homeDir instead of host LOCALAPPDATA', (t) => {
  const isolatedHome = makeTmp(t, 'hm-728-winhome-');
  const hostLocalAppData = makeTmp(t, 'hm-728-hostlocal-');
  fs.mkdirSync(path.join(hostLocalAppData, 'hermes', 'skills'), { recursive: true });

  const prevLocal = process.env.LOCALAPPDATA;
  process.env.LOCALAPPDATA = hostLocalAppData;
  try {
    const found = detectSkillInstallHarnesses({ homeDir: isolatedHome, platform: 'win32', installedHarnessIds: [] });
    const hermes = found.find((h) => h.id === 'hermes');
    assert.ok(hermes);
    assert.equal(hermes.detected, false, 'host LOCALAPPDATA\\hermes must not leak into isolated homeDir');
    assert.equal(hermes.path, '~/AppData/Local/hermes/skills');

    // When homeDir matches os.homedir(), redirected LOCALAPPDATA is still honoured
    const realHomeFound = detectSkillInstallHarnesses({ homeDir: os.homedir(), platform: 'win32', installedHarnessIds: [] });
    const realHermes = realHomeFound.find((h) => h.id === 'hermes');
    assert.ok(realHermes);
    assert.equal(realHermes.detected, true, 'real homeDir continues to honour redirected LOCALAPPDATA');
  } finally {
    if (prevLocal === undefined) delete process.env.LOCALAPPDATA;
    else process.env.LOCALAPPDATA = prevLocal;
  }
});
