import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { scanEcosystem } from '../src/ecosystem.js';
import { checkEcosystemHealth, runDoctorDiagnostics } from '../src/doctor.js';
import {
  getEcosystemItems,
  buildEcosystemMasterPanel,
  buildEcosystemInspectorPanel,
  buildEcosystemActionMenu,
} from '../src/tui/ecosystem.js';
import { stripAnsi } from '../src/ansi.js';
import { IS_WIN } from '../src/platform.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BIN_HM = path.resolve(__dirname, '..', 'bin', 'hm.js');

function makeSandbox(prefix) {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'workspace');
  const localAppData = path.join(homeDir, 'AppData', 'Local');
  const appData = path.join(homeDir, 'AppData', 'Roaming');
  const hermesHome = IS_WIN ? path.join(localAppData, 'hermes') : path.join(homeDir, '.hermes');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(cwd, { recursive: true });
  fs.mkdirSync(localAppData, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  return { root, homeDir, cwd, localAppData, appData, hermesHome };
}

function writeFileEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function createDirLink(targetDir, linkPath) {
  fs.mkdirSync(path.dirname(linkPath), { recursive: true });
  fs.symlinkSync(targetDir, linkPath, IS_WIN ? 'junction' : 'dir');
}

function runHmCli(args, { homeDir, cwd, root, localAppData, appData }) {
  const env = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: localAppData,
    APPDATA: appData,
    XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    XDG_CACHE_HOME: path.join(homeDir, '.cache'),
    XDG_DATA_HOME: path.join(homeDir, '.local', 'share'),
    HM_CONFIG_DIR: path.join(root, 'hm-cfg'),
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  return execFileSync(process.execPath, [BIN_HM, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
}

test('#257: 1 physical copy + 1 valid symlink/junction is healthy across ecosystem, doctor, CLI, and TUI', (t) => {
  const sb = makeSandbox('hm-257-healthy-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  const physicalDir = path.join(sb.homeDir, '.agents', 'skills', 'shared-skill');
  writeFileEnsure(
    path.join(physicalDir, 'SKILL.md'),
    '---\nname: shared-skill\nversion: 1.2.0\ndescription: Shared via symlink.\n---\n# Shared Skill\n'
  );
  const claudeLinkDir = path.join(sb.homeDir, '.claude', 'skills', 'shared-skill');
  createDirLink(physicalDir, claudeLinkDir);

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });
  const sk = eco.skills.find((s) => s.name === 'shared-skill');
  assert.ok(sk, 'shared-skill should be discovered');
  assert.equal(sk.physicalCopyCount, 1);
  assert.equal(sk.symlinkCount, 1);
  assert.equal(sk.danglingCount, 0);
  assert.equal(sk.hasDanglingSymlink, false);
  assert.equal(sk.symlinkShared, true);
  assert.equal(sk.duplicate, false);
  assert.equal(sk.duplicateStatus, 'unique');
  assert.equal(sk.isIdenticalDuplicate, false);
  assert.equal(sk.isOverride, false);
  assert.equal(sk.physicalLocations.length, 1);
  assert.equal(sk.symlinkLocations.length, 1);
  assert.equal(sk.danglingLocations.length, 0);

  const physLoc = sk.physicalLocations[0];
  assert.equal(physLoc.isSymlink, false);
  assert.equal(physLoc.symlinkTarget, null);
  assert.equal(physLoc.isDanglingSymlink, false);

  const symLoc = sk.symlinkLocations[0];
  assert.equal(symLoc.isSymlink, true);
  assert.equal(symLoc.isDanglingSymlink, false);
  assert.ok(typeof symLoc.symlinkTarget === 'string' && symLoc.symlinkTarget.includes('shared-skill'));
  assert.ok(symLoc.symlinkTarget.startsWith('~'), `symlinkTarget should redact home dir to ~: ${symLoc.symlinkTarget}`);

  // Doctor: 0 duplicate warnings, 0 override warnings, 0 dangling errors
  const health = checkEcosystemHealth(eco);
  assert.equal(
    health.items.filter((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override').length,
    0,
    '1 physical copy + 1 valid symlink must produce 0 duplicate/override diagnostics'
  );
  assert.equal(
    health.items.filter((it) => it.kind === 'instruction-hygiene').length,
    0,
    'Valid symlink must not produce dangling symlink error'
  );

  const diag = runDoctorDiagnostics({
    harnesses: [],
    artifacts: [],
    ecosystem: eco,
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    configFiles: [],
    pathEnv: '',
  });
  assert.equal(
    diag.items.some((it) => it.kind === 'skill-duplicate' || it.kind === 'skill-override'),
    false
  );
  assert.equal(
    diag.items.some((it) => it.kind === 'instruction-hygiene' && /dangling|broken symlink/i.test(it.title)),
    false
  );

  // CLI: hm skills --json exposes symlink fields per location
  const cliJson = JSON.parse(runHmCli(['skills', '--json'], sb));
  const cliSkill = cliJson.find((s) => s.name === 'shared-skill');
  assert.ok(cliSkill);
  assert.equal(cliSkill.physicalCopyCount, 1);
  assert.equal(cliSkill.symlinkCount, 1);
  assert.equal(cliSkill.danglingCount, 0);
  assert.equal(cliSkill.duplicate, false);
  assert.equal(cliSkill.copyHashes.length, 2);
  const cliPhys = cliSkill.copyHashes.find((c) => !c.isSymlink);
  const cliSym = cliSkill.copyHashes.find((c) => c.isSymlink);
  assert.ok(cliPhys && cliPhys.isSymlink === false && cliPhys.symlinkTarget === null && cliPhys.isDanglingSymlink === false);
  assert.ok(cliSym && cliSym.isSymlink === true && typeof cliSym.symlinkTarget === 'string' && cliSym.isDanglingSymlink === false);

  // CLI: hm skills human output shows 1 copy + 1 symlink and NOT identical/override
  const cliText = stripAnsi(runHmCli(['skills'], sb));
  assert.match(cliText, /1 copy \+ 1 symlink/i, `Expected '1 copy + 1 symlink' in hm skills output:\n${cliText}`);
  assert.match(cliText, /->[\s\S]*shared-skill/, `Expected symlink arrow target in hm skills output:\n${cliText}`);
  assert.equal(/\bidentical\b/i.test(cliText), false, `Healthy symlink skill must not show 'identical':\n${cliText}`);
  assert.equal(/\boverride\b/i.test(cliText), false, `Healthy symlink skill must not show 'override':\n${cliText}`);

  // TUI: healthy row, Inspector tags [symlink -> ...], Action Menu protects symlink from removal
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const row = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'shared-skill');
  assert.ok(row);
  assert.equal(row.hasIssue, false);
  assert.equal(row.duplicateStatus, 'unique');

  const inspector = stripAnsi(buildEcosystemInspectorPanel(state, row, 80, 30).join('\n'));
  assert.ok(inspector.includes('[symlink ->'), `Inspector must tag valid symlink entry:\n${inspector}`);
  assert.ok(inspector.includes('1 copy + 1 symlink'), `Inspector must show 1 copy + 1 symlink:\n${inspector}`);

  const menu = buildEcosystemActionMenu(row, {});
  assert.equal(
    menu.actions.some((a) => a.id.startsWith('remove-dup:') || a.id.startsWith('remove-skill:')),
    false,
    'Healthy symlink-shared skill must not offer duplicate removal actions'
  );
});

test('#257: 2 physical copies + 1 valid symlink separates physical duplicates from symlinks and protects symlinks from cleanup', (t) => {
  const sb = makeSandbox('hm-257-dup-and-sym-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  const identicalContent = '---\nname: dup-with-link\nversion: 2.0.0\ndescription: Two physical copies + one symlink.\n---\n# Body\n';
  const agentsDupDir = path.join(sb.homeDir, '.agents', 'skills', 'dup-with-link');
  const claudeDupDir = path.join(sb.homeDir, '.claude', 'skills', 'dup-with-link');
  const hermesDupLink = path.join(sb.hermesHome, 'skills', 'dup-with-link');
  writeFileEnsure(path.join(agentsDupDir, 'SKILL.md'), identicalContent);
  writeFileEnsure(path.join(claudeDupDir, 'SKILL.md'), identicalContent);
  createDirLink(agentsDupDir, hermesDupLink);

  // Also test customized override (2 different physical copies + 1 valid symlink to first physical copy)
  const agentsOvDir = path.join(sb.homeDir, '.agents', 'skills', 'ov-with-link');
  const claudeOvDir = path.join(sb.homeDir, '.claude', 'skills', 'ov-with-link');
  const hermesOvLink = path.join(sb.hermesHome, 'skills', 'ov-with-link');
  writeFileEnsure(
    path.join(agentsOvDir, 'SKILL.md'),
    '---\nname: ov-with-link\nversion: 1.0.0\ndescription: Override skill.\n---\n# Original\n'
  );
  writeFileEnsure(
    path.join(claudeOvDir, 'SKILL.md'),
    '---\nname: ov-with-link\nversion: 1.1.0\ndescription: Override skill.\n---\n# Customized\n'
  );
  createDirLink(agentsOvDir, hermesOvLink);

  // Also test reverse order: first-scanned root (Universal) is a symlink -> Claude (physical), plus Workspace (physical)
  const claudeRevDir = path.join(sb.homeDir, '.claude', 'skills', 'rev-order');
  const wsRevDir = path.join(sb.cwd, '.agents', 'skills', 'rev-order');
  const agentsRevLink = path.join(sb.homeDir, '.agents', 'skills', 'rev-order');
  const revContent = '---\nname: rev-order\ndescription: Reverse order symlink.\n---\n# Same\n';
  writeFileEnsure(path.join(claudeRevDir, 'SKILL.md'), revContent);
  writeFileEnsure(path.join(wsRevDir, 'SKILL.md'), revContent);
  createDirLink(claudeRevDir, agentsRevLink);

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });

  // 1. Identical duplicate + valid symlink
  const dupSk = eco.skills.find((s) => s.name === 'dup-with-link');
  assert.ok(dupSk);
  assert.equal(dupSk.physicalCopyCount, 2);
  assert.equal(dupSk.symlinkCount, 1);
  assert.equal(dupSk.danglingCount, 0);
  assert.equal(dupSk.duplicate, true);
  assert.equal(dupSk.duplicateStatus, 'identical');
  assert.equal(dupSk.physicalLocations.length, 2);
  assert.equal(dupSk.symlinkLocations.length, 1);
  assert.equal(dupSk.symlinkLocations[0].scope, 'Hermes');

  // 2. Override + valid symlink
  const ovSk = eco.skills.find((s) => s.name === 'ov-with-link');
  assert.ok(ovSk);
  assert.equal(ovSk.physicalCopyCount, 2);
  assert.equal(ovSk.symlinkCount, 1);
  assert.equal(ovSk.duplicate, false);
  assert.equal(ovSk.duplicateStatus, 'override');

  // 3. Reverse scan order: Universal symlink -> Claude physical + Workspace physical
  const revSk = eco.skills.find((s) => s.name === 'rev-order');
  assert.ok(revSk);
  assert.equal(revSk.physicalCopyCount, 2);
  assert.equal(revSk.symlinkCount, 1);
  assert.equal(revSk.physicalLocations.length, 2);
  assert.equal(revSk.symlinkLocations.length, 1);
  assert.equal(revSk.symlinkLocations[0].scope, 'Universal (~/.agents)');

  // Doctor checks: physical copies only in duplicate/override list, +1 symlink annotated separately
  const health = checkEcosystemHealth(eco);
  const dupDiag = health.items.find((it) => it.key === 'skill-dup:dup-with-link');
  assert.ok(dupDiag, 'dup-with-link must emit skill-duplicate warning');
  assert.equal(dupDiag.severity, 'warn');
  assert.match(
    dupDiag.detail,
    /2 copies: Universal \(~\/\.agents\), Claude \(~\/\.claude\); \+1 symlink: Hermes ->/,
    `Unexpected skill-duplicate detail:\n${dupDiag.detail}`
  );
  assert.equal(dupDiag.detail.includes('3 copies'), false, 'Symlink must never be counted in duplicate copy count');

  const ovDiag = health.items.find((it) => it.key === 'skill-override:ov-with-link');
  assert.ok(ovDiag, 'ov-with-link must emit skill-override info');
  assert.equal(ovDiag.severity, 'info');
  assert.match(
    ovDiag.detail,
    /2 copies: Universal \(~\/\.agents\), Claude \(~\/\.claude\); \+1 symlink: Hermes ->/,
    `Override detail must exclude valid symlink from override count:\n${ovDiag.detail}`
  );
  assert.equal(ovDiag.detail.includes('3 scopes'), false);
  assert.equal(ovDiag.detail.includes('3 copies'), false);

  // CLI hm skills human output
  const cliText = stripAnsi(runHmCli(['skills'], sb));
  assert.match(cliText, /2 copies.*?\+1 symlink/i, `Expected '2 copies' and '+1 symlink' in hm skills:\n${cliText}`);
  assert.match(cliText, /Hermes ->/, `Expected Hermes symlink target in hm skills:\n${cliText}`);

  // TUI: Inspector tags [symlink -> ...] and Action Menu ONLY offers removing the physical duplicate (Claude), NEVER Hermes symlink
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const dupRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'dup-with-link');
  assert.ok(dupRow);
  assert.equal(dupRow.hasIssue, true);

  const insp = stripAnsi(buildEcosystemInspectorPanel(state, dupRow, 90, 34).join('\n'));
  assert.ok(insp.includes('[symlink ->'), `Inspector must tag valid symlink:\n${insp}`);
  assert.ok(insp.includes('+1 symlink'), `Inspector must separate +1 symlink in duplicate summary:\n${insp}`);

  const menu = buildEcosystemActionMenu(dupRow, {});
  const removeActions = menu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(removeActions.length, 1, `Expected exactly 1 removable physical duplicate, got: ${JSON.stringify(removeActions)}`);
  assert.ok(removeActions[0].label.includes('Claude'), `Removable duplicate should be Claude physical copy: ${removeActions[0].label}`);
  assert.equal(
    menu.actions.some((a) => /hermes/i.test(a.label) && a.id.startsWith('remove-')),
    false,
    'Valid Hermes symlink must NEVER be offered for duplicate deletion'
  );
});

test('#257: dangling/broken skill symlinks are flagged as error in hm doctor (text & --json), tagged in hm skills, and redact secrets', (t) => {
  const sb = makeSandbox('hm-257-dangling-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  const fakeSecret = 'sk-proj-DanglingSecretToken9876543210';

  // 1. Standalone dangling skill directory symlink/junction (target contains fake secret to verify redaction)
  const tempTarget = path.join(sb.root, fakeSecret, 'gone-skill');
  fs.mkdirSync(tempTarget, { recursive: true });
  const danglingOnlyLink = path.join(sb.homeDir, '.claude', 'skills', 'gone-skill');
  createDirLink(tempTarget, danglingOnlyLink);
  fs.rmSync(tempTarget, { recursive: true, force: true });

  // 2. Healthy physical copy + dangling symlink for the same skill name -> NOT a duplicate, YES a dangling error
  const healthyDir = path.join(sb.homeDir, '.agents', 'skills', 'half-broken');
  writeFileEnsure(
    path.join(healthyDir, 'SKILL.md'),
    '---\nname: half-broken\ndescription: One physical copy and one broken link.\n---\n# Half Broken\n'
  );
  const goneHalfTarget = path.join(sb.root, 'deleted-half-target');
  fs.mkdirSync(goneHalfTarget, { recursive: true });
  const danglingHalfLink = path.join(sb.hermesHome, 'skills', 'half-broken');
  createDirLink(goneHalfTarget, danglingHalfLink);
  fs.rmSync(goneHalfTarget, { recursive: true, force: true });

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });

  const goneSk = eco.skills.find((s) => s.name === 'gone-skill');
  assert.ok(goneSk, 'Dangling skill symlink must be recorded in scanSkills');
  assert.equal(goneSk.physicalCopyCount, 0);
  assert.equal(goneSk.symlinkCount, 0);
  assert.equal(goneSk.danglingCount, 1);
  assert.equal(goneSk.hasDanglingSymlink, true);
  assert.equal(goneSk.duplicate, false);
  assert.equal(goneSk.duplicateStatus, 'unique');
  assert.equal(goneSk.danglingLocations.length, 1);
  assert.equal(goneSk.danglingLocations[0].isSymlink, true);
  assert.equal(goneSk.danglingLocations[0].isDanglingSymlink, true);
  assert.ok(typeof goneSk.danglingLocations[0].symlinkTarget === 'string');
  assert.equal(
    goneSk.danglingLocations[0].symlinkTarget.includes(fakeSecret),
    false,
    'symlinkTarget must never expose raw secrets'
  );
  assert.ok(
    goneSk.danglingLocations[0].symlinkTarget.includes('[REDACTED]'),
    `Secret in symlinkTarget must be redacted: ${goneSk.danglingLocations[0].symlinkTarget}`
  );

  const halfSk = eco.skills.find((s) => s.name === 'half-broken');
  assert.ok(halfSk);
  assert.equal(halfSk.physicalCopyCount, 1);
  assert.equal(halfSk.danglingCount, 1);
  assert.equal(halfSk.hasDanglingSymlink, true);
  assert.equal(halfSk.duplicate, false);
  assert.equal(halfSk.duplicateStatus, 'unique');

  // hm skills --json tags dangling symlinks and exposes required fields
  const skillsJsonRaw = runHmCli(['skills', '--json'], sb);
  assert.equal(skillsJsonRaw.includes(fakeSecret), false, 'hm skills --json must never leak secrets');
  const skillsJson = JSON.parse(skillsJsonRaw);
  const jsonGone = skillsJson.find((s) => s.name === 'gone-skill');
  assert.ok(jsonGone);
  assert.equal(jsonGone.danglingCount, 1);
  assert.equal(jsonGone.copyHashes[0].isSymlink, true);
  assert.equal(jsonGone.copyHashes[0].isDanglingSymlink, true);
  assert.ok(typeof jsonGone.copyHashes[0].symlinkTarget === 'string');

  // hm skills human output tags dangling symlinks clearly
  const skillsText = stripAnsi(runHmCli(['skills'], sb));
  assert.match(skillsText, /broken symlink/i, `hm skills text should tag broken symlink:\n${skillsText}`);
  assert.equal(skillsText.includes(fakeSecret), false, 'hm skills text must never leak secrets');

  // hm doctor --json flags BOTH dangling symlinks as severity: 'error' with exact paths and deduplication
  const doctorJsonRaw = runHmCli(['doctor', '--json'], sb);
  assert.equal(doctorJsonRaw.includes(fakeSecret), false, 'hm doctor --json must never leak secrets');
  const doctorJson = JSON.parse(doctorJsonRaw);
  const danglingErrors = doctorJson.items.filter(
    (it) => it.severity === 'error' && /dangling skill symlink/i.test(it.title || '')
  );
  assert.equal(
    danglingErrors.length,
    2,
    `Expected exactly 2 deduplicated dangling skill symlink errors (gone-skill + half-broken), got ${danglingErrors.length}:\n${JSON.stringify(danglingErrors, null, 2)}`
  );
  assert.ok(
    danglingErrors.some((it) => it.path && it.path.toLowerCase() === danglingOnlyLink.toLowerCase()),
    'Doctor error must report exact path for gone-skill dangling symlink'
  );
  assert.ok(
    danglingErrors.some((it) => it.path && it.path.toLowerCase() === danglingHalfLink.toLowerCase()),
    'Doctor error must report exact path for half-broken Hermes dangling symlink'
  );
  assert.ok(
    danglingErrors.every((it) => /remove|relink/i.test(it.detail || '')),
    'Doctor dangling symlink errors must include actionable fix guidance'
  );
  assert.equal(
    doctorJson.items.some((it) => it.kind === 'skill-duplicate' && /half-broken/i.test(it.title || '')),
    false,
    'Physical copy + dangling symlink must NOT emit skill-duplicate'
  );

  // hm doctor text output surfaces dangling skill symlinks with exact path and actionable fix guidance
  const doctorText = stripAnsi(runHmCli(['doctor'], sb));
  assert.match(doctorText, /Dangling\s+skill\s+symlink:\s*gone-skill/i, `hm doctor text should report gone-skill:\n${doctorText}`);
  assert.match(doctorText, /Dangling\s+skill\s+symlink:\s*half-broken/i, `hm doctor text should report half-broken:\n${doctorText}`);
  assert.match(doctorText, /Remove\s+the\s+broken\s+symlink/i, `hm doctor text should include actionable guidance:\n${doctorText}`);
  assert.equal(doctorText.includes(fakeSecret), false, 'hm doctor text must never leak secrets');

  // TUI: dangling skill surfaces as issue and Inspector tags [broken symlink -> ...]
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };
  const goneRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'gone-skill');
  assert.ok(goneRow);
  assert.equal(goneRow.hasIssue, true);
  assert.equal(goneRow.hasDanglingSymlink, true);

  const master = stripAnsi(buildEcosystemMasterPanel(state, 100, 18).join('\n'));
  assert.ok(master.includes('broken symlink'), `Master panel must show broken symlink badge:\n${master}`);

  const insp = stripAnsi(buildEcosystemInspectorPanel(state, goneRow, 90, 26).join('\n'));
  assert.ok(insp.includes('[broken symlink ->'), `Inspector must tag [broken symlink -> ...]:\n${insp}`);
  assert.equal(insp.includes(fakeSecret), false, 'Inspector must never leak raw secrets');
});

test('#257 Codex R1 regressions: protects symlink-referenced copies, aligns [d] & menu, excludes dangling from diff, detects ancestor links, and strips C1 controls', async (t) => {
  const { formatSymlinkTargetDisplay } = await import('../src/ecosystem/shared.js');

  // 1. C1 control character stripping in formatSymlinkTargetDisplay
  const c1Clean = formatSymlinkTargetDisplay('/tmp/foo\x9b31mbar/skill', '/home/user');
  assert.equal(c1Clean, '/tmp/foo31mbar/skill', 'C1 control chars must be stripped from symlinkTarget');

  // 2. Physical copies in Universal & Claude + Hermes symlink pointing to CLAUDE (not Universal)
  //    -> Claude must be protected at paths[0], Universal offered at paths[1] and in Action Menu.
  const sb = makeSandbox('hm-257-r1-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  const body = '---\nname: target-second\nversion: 1.0.0\ndescription: Link points to Claude copy.\n---\n# Same\n';
  const agentsDir = path.join(sb.homeDir, '.agents', 'skills', 'target-second');
  const claudeDir = path.join(sb.homeDir, '.claude', 'skills', 'target-second');
  const hermesLink = path.join(sb.hermesHome, 'skills', 'target-second');
  writeFileEnsure(path.join(agentsDir, 'SKILL.md'), body);
  writeFileEnsure(path.join(claudeDir, 'SKILL.md'), body);
  createDirLink(claudeDir, hermesLink);

  // 3. Dangling Universal link + 2 physical copies in Claude & Hermes
  //    -> paths[0]=Claude, paths[1]=Hermes (matches Action Menu) AND `hm skills --diff` succeeds!
  const deadTarget = path.join(sb.root, 'gone-diff-target');
  fs.mkdirSync(deadTarget, { recursive: true });
  const danglingUniv = path.join(sb.homeDir, '.agents', 'skills', 'diff-with-dangling');
  createDirLink(deadTarget, danglingUniv);
  fs.rmSync(deadTarget, { recursive: true, force: true });
  const claudeDiffDir = path.join(sb.homeDir, '.claude', 'skills', 'diff-with-dangling');
  const hermesDiffDir = path.join(sb.hermesHome, 'skills', 'diff-with-dangling');
  writeFileEnsure(
    path.join(claudeDiffDir, 'SKILL.md'),
    '---\nname: diff-with-dangling\nversion: 1.0.0\ndescription: Claude version.\n---\n# Alpha\n'
  );
  writeFileEnsure(
    path.join(hermesDiffDir, 'SKILL.md'),
    '---\nname: diff-with-dangling\nversion: 2.0.0\ndescription: Hermes version.\n---\n# Beta\n'
  );

  // 4. Primary metadata consistency: Universal symlink -> external v1, Claude physical -> v2
  const extV1Dir = path.join(sb.root, 'ext-v1-skill');
  writeFileEnsure(
    path.join(extV1Dir, 'SKILL.md'),
    '---\nname: meta-order\nversion: 1.0.0\ndescription: External v1 description.\n---\n# V1\n'
  );
  createDirLink(extV1Dir, path.join(sb.homeDir, '.agents', 'skills', 'meta-order'));
  writeFileEnsure(
    path.join(sb.homeDir, '.claude', 'skills', 'meta-order', 'SKILL.md'),
    '---\nname: meta-order\nversion: 2.0.0\ndescription: Physical v2 description.\n---\n# V2\n'
  );

  // 5. Two dangling links with same skill name in different scopes (count 2 broken symlinks, 0 installed for it)
  const deadDup = path.join(sb.root, 'gone-twin');
  fs.mkdirSync(deadDup, { recursive: true });
  createDirLink(deadDup, path.join(sb.homeDir, '.claude', 'skills', 'twin-broken'));
  createDirLink(deadDup, path.join(sb.hermesHome, 'skills', 'twin-broken'));
  fs.rmSync(deadDup, { recursive: true, force: true });

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };

  // Check #2: target-second protects Claude (referenced by Hermes) and aligns paths[1] with Action Menu
  const tsSk = eco.skills.find((s) => s.name === 'target-second');
  assert.ok(tsSk);
  assert.equal(tsSk.paths[0], path.join(claudeDir, 'SKILL.md'), 'Referenced Claude copy must be protected at paths[0]');
  assert.equal(tsSk.paths[1], path.join(agentsDir, 'SKILL.md'), 'Unreferenced Universal copy must be at paths[1] for [d]');
  const tsRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'target-second');
  const tsMenu = buildEcosystemActionMenu(tsRow, {});
  const tsRm = tsMenu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(tsRm.length, 1);
  assert.equal(tsRm[0].id, `remove-dup:${path.join(agentsDir, 'SKILL.md')}`, 'Menu must remove Universal and protect Claude');

  // Check #3: diff-with-dangling aligns paths[1] & menu to Hermes and succeeds in `hm skills --diff`
  const ddSk = eco.skills.find((s) => s.name === 'diff-with-dangling');
  assert.ok(ddSk);
  assert.equal(ddSk.paths[0], path.join(claudeDiffDir, 'SKILL.md'));
  assert.equal(ddSk.paths[1], path.join(hermesDiffDir, 'SKILL.md'));
  const ddRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'diff-with-dangling');
  const ddMenu = buildEcosystemActionMenu(ddRow, {});
  const ddRm = ddMenu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(ddRm.length, 1);
  assert.equal(ddRm[0].id, `remove-dup:${path.join(hermesDiffDir, 'SKILL.md')}`);
  const diffJson = JSON.parse(runHmCli(['skills', '--diff', 'diff-with-dangling', '--json'], sb));
  assert.equal(diffJson.ok, true, 'hm skills --diff must succeed ignoring known dangling location');
  assert.equal(diffJson.identical, false);

  // Check #4: primary metadata matches chosen primary physical file (v2)
  const moSk = eco.skills.find((s) => s.name === 'meta-order');
  assert.ok(moSk);
  assert.equal(moSk.path, path.join(sb.homeDir, '.claude', 'skills', 'meta-order', 'SKILL.md'));
  assert.equal(moSk.version, '2.0.0');
  assert.equal(moSk.description, 'Physical v2 description.');
  const claudeCopy = moSk.copyHashes.find((c) => c.path === moSk.path);
  assert.equal(moSk.contentHash, claudeCopy.hash);

  // Check #5: hm ecosystem sums dangling link count (3 broken symlinks: 1 from diff-with-dangling + 2 from twin-broken)
  //           and excludes dangling-only twin-broken from installed count (3 installed, not 4)
  const ecoText = stripAnsi(runHmCli(['ecosystem'], sb));
  assert.match(ecoText, /Skills\s+\(3 installed · 3 broken symlinks\)/i, `Unexpected hm ecosystem Skills summary:\n${ecoText}`);

  // Check #6: Ancestor symlink above skills dir (`~/.claude -> ~/.agents`)
  const sbAnc = makeSandbox('hm-257-ancestor-');
  t.after(() => fs.rmSync(sbAnc.root, { recursive: true, force: true }));
  const agentsRoot = path.join(sbAnc.homeDir, '.agents');
  writeFileEnsure(
    path.join(agentsRoot, 'skills', 'anc-skill', 'SKILL.md'),
    '---\nname: anc-skill\ndescription: Ancestor link test.\n---\n# Anc\n'
  );
  createDirLink(agentsRoot, path.join(sbAnc.homeDir, '.claude'));
  const ancEco = scanEcosystem({
    homeDir: sbAnc.homeDir,
    cwd: sbAnc.cwd,
    localAppDataDir: sbAnc.localAppData,
    appDataDir: sbAnc.appData,
    pathEnv: '',
  });
  const ancSk = ancEco.skills.find((s) => s.name === 'anc-skill');
  assert.ok(ancSk);
  assert.equal(ancSk.physicalCopyCount, 1);
  assert.equal(ancSk.symlinkCount, 1);
  assert.equal(ancSk.symlinkShared, true);
  assert.equal(ancSk.duplicateStatus, 'unique');

  // Check #7: Unverified oversized copies + symlink must NOT show healthy shared copy text
  const unverifiedItem = {
    kind: 'skill',
    name: 'huge-unverified',
    duplicateStatus: 'unverified',
    skill: {
      name: 'huge-unverified',
      scopes: ['Universal (~/.agents)', 'Claude (~/.claude)'],
      paths: ['/a/SKILL.md', '/b/SKILL.md'],
      duplicateStatus: 'unverified',
      physicalCopyCount: 2,
      symlinkCount: 1,
      danglingCount: 0,
      copyHashes: [
        { path: '/a/SKILL.md', realPath: '/a/SKILL.md', scope: 'Universal (~/.agents)', hash: null, version: null, isSymlink: false, symlinkTarget: null, isDanglingSymlink: false },
        { path: '/b/SKILL.md', realPath: '/ext/SKILL.md', scope: 'Claude (~/.claude)', hash: null, version: null, isSymlink: true, symlinkTarget: '/ext/SKILL.md', isDanglingSymlink: false },
      ],
    },
  };
  const unvInsp = stripAnsi(buildEcosystemInspectorPanel(state, unverifiedItem, 80, 26).join('\n'));
  assert.equal(
    unvInsp.includes('Valid symlinks share one physical copy'),
    false,
    `Unverified 2-copy skill must not claim one healthy shared copy:\n${unvInsp}`
  );
  assert.ok(unvInsp.includes('unverified'), `Unverified skill should display unverified status:\n${unvInsp}`);
});

test('#257 Codex R2 regressions: cross-skill symlink protection, aliased-root dangling dedupe, lockfile version isolation, truncated hash null, and external-linked override removal', (t) => {
  const sb = makeSandbox('hm-257-r2-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  // 1. Cross-skill alias protection:
  //    Universal/foo + Claude/foo (no frontmatter name -> dir fallback),
  //    Hermes/foo -> Claude/foo AND Workspace/alias -> Universal/foo
  const fooBody = '# Foo skill without frontmatter name\n';
  const univFoo = path.join(sb.homeDir, '.agents', 'skills', 'foo');
  const claudeFoo = path.join(sb.homeDir, '.claude', 'skills', 'foo');
  writeFileEnsure(path.join(univFoo, 'SKILL.md'), fooBody);
  writeFileEnsure(path.join(claudeFoo, 'SKILL.md'), fooBody);
  createDirLink(claudeFoo, path.join(sb.hermesHome, 'skills', 'foo'));
  createDirLink(univFoo, path.join(sb.cwd, '.agents', 'skills', 'alias'));

  // 2. External symlink + independent Claude override -> Claude override IS removable from Action Menu
  const extSkillDir = path.join(sb.root, 'external-base-skill');
  writeFileEnsure(
    path.join(extSkillDir, 'SKILL.md'),
    '---\nname: ext-ov\ndescription: External base.\n---\n# Base\n'
  );
  createDirLink(extSkillDir, path.join(sb.homeDir, '.agents', 'skills', 'ext-ov'));
  const claudeExtOv = path.join(sb.homeDir, '.claude', 'skills', 'ext-ov');
  writeFileEnsure(
    path.join(claudeExtOv, 'SKILL.md'),
    '---\nname: ext-ov\ndescription: Local override.\n---\n# Override\n'
  );

  // 3. Truncated primary copy (>256 KiB) + small second copy -> primary contentHash stays null
  const hugeBody = '---\nname: trunc-primary\ndescription: Huge.\n---\n' + 'x'.repeat(270 * 1024);
  writeFileEnsure(path.join(sb.homeDir, '.agents', 'skills', 'trunc-primary', 'SKILL.md'), hugeBody);
  writeFileEnsure(
    path.join(sb.homeDir, '.claude', 'skills', 'trunc-primary', 'SKILL.md'),
    '---\nname: trunc-primary\ndescription: Small.\n---\n# Small\n'
  );

  const eco = scanEcosystem({
    homeDir: sb.homeDir,
    cwd: sb.cwd,
    localAppDataDir: sb.localAppData,
    appDataDir: sb.appData,
    pathEnv: '',
  });
  const state = { ecosystem: eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };

  // Verify #1: both Universal/foo and Claude/foo are marked referencedBySymlink, menu offers 0 removals,
  // and paths[1] is the Hermes symlink (refused by validateSafeSkillDirRemoval)
  const fooSk = eco.skills.find((s) => s.name === 'foo');
  assert.ok(fooSk);
  assert.equal(fooSk.physicalLocations.every((c) => c.referencedBySymlink === true), true);
  assert.equal(fooSk.paths[1], path.join(sb.hermesHome, 'skills', 'foo', 'SKILL.md'));
  const fooRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'foo');
  const fooMenu = buildEcosystemActionMenu(fooRow, {});
  assert.equal(
    fooMenu.actions.some((a) => a.id.startsWith('remove-')),
    false,
    'Cross-skill referenced copies must not be offered for deletion'
  );

  // Verify #2: independent Claude override alongside external link IS offered for removal
  const extOvRow = getEcosystemItems(state).find((r) => r.kind === 'skill' && r.name === 'ext-ov');
  assert.ok(extOvRow);
  const extOvMenu = buildEcosystemActionMenu(extOvRow, {});
  const extOvRm = extOvMenu.actions.filter((a) => a.id.startsWith('remove-dup:'));
  assert.equal(extOvRm.length, 1);
  assert.equal(extOvRm[0].id, `remove-dup:${path.join(claudeExtOv, 'SKILL.md')}`);

  // Verify #3: truncated primary keeps contentHash === null
  const truncSk = eco.skills.find((s) => s.name === 'trunc-primary');
  assert.ok(truncSk);
  assert.equal(truncSk.contentHash, null, 'Truncated primary copy must not inherit secondary copy contentHash');

  // 4. Aliased skill root (~/.claude/skills -> ~/.agents/skills) with 1 broken link -> deduplicated to 1 dangling entry & 1 Doctor error
  const sbAlias = makeSandbox('hm-257-aliased-root-');
  t.after(() => fs.rmSync(sbAlias.root, { recursive: true, force: true }));
  const sharedSkillsRoot = path.join(sbAlias.homeDir, '.agents', 'skills');
  fs.mkdirSync(sharedSkillsRoot, { recursive: true });
  const missingAliasTarget = path.join(sbAlias.root, 'missing-target');
  fs.mkdirSync(missingAliasTarget, { recursive: true });
  createDirLink(missingAliasTarget, path.join(sharedSkillsRoot, 'one-broken'));
  fs.rmSync(missingAliasTarget, { recursive: true, force: true });
  createDirLink(sharedSkillsRoot, path.join(sbAlias.homeDir, '.claude', 'skills'));

  const aliasEco = scanEcosystem({
    homeDir: sbAlias.homeDir,
    cwd: sbAlias.cwd,
    localAppDataDir: sbAlias.localAppData,
    appDataDir: sbAlias.appData,
    pathEnv: '',
  });
  const oneBroken = aliasEco.skills.find((s) => s.name === 'one-broken');
  assert.ok(oneBroken);
  assert.equal(oneBroken.danglingCount, 1, 'Aliased skill roots sharing one broken link must deduplicate to danglingCount === 1');
  const aliasHealth = checkEcosystemHealth(aliasEco);
  const aliasDangling = aliasHealth.items.filter(
    (it) => it.severity === 'error' && /dangling skill symlink/i.test(it.title || '')
  );
  assert.equal(aliasDangling.length, 1, 'Doctor must emit exactly 1 error for one broken link reached via aliased roots');

  // 5. Codex R3: nested symlink target inside physical copy directory protects parent copy from deletion
  const sbR3 = makeSandbox('hm-257-r3-');
  t.after(() => fs.rmSync(sbR3.root, { recursive: true, force: true }));
  const hostSkillDir = path.join(sbR3.homeDir, '.agents', 'skills', 'nested-host');
  const nestedTargetDir = path.join(hostSkillDir, 'vendor', 'nested-host');
  writeFileEnsure(
    path.join(hostSkillDir, 'SKILL.md'),
    '---\nname: nested-host\ndescription: Outer host skill.\n---\n# Same\n'
  );
  writeFileEnsure(
    path.join(nestedTargetDir, 'SKILL.md'),
    '---\nname: nested-host\ndescription: Nested vendored skill.\n---\n# Same\n'
  );
  createDirLink(nestedTargetDir, path.join(sbR3.homeDir, '.claude', 'skills', 'nested-host'));

  // 6. Codex R3: unversioned primary copy stays version: null even if earlier-scanned symlink target has v1.0.0
  const extVerDir = path.join(sbR3.root, 'ext-ver-1');
  writeFileEnsure(
    path.join(extVerDir, 'SKILL.md'),
    '---\nname: unver-primary\nversion: 1.0.0\ndescription: Versioned external.\n---\n# V1\n'
  );
  createDirLink(extVerDir, path.join(sbR3.homeDir, '.agents', 'skills', 'unver-primary'));
  writeFileEnsure(
    path.join(sbR3.homeDir, '.claude', 'skills', 'unver-primary', 'SKILL.md'),
    '---\nname: unver-primary\ndescription: Unversioned local copy.\n---\n# Local\n'
  );

  // 7. Codex R3: circular symlink loop distinguishes loop from missing target in Doctor
  const loopA = path.join(sbR3.homeDir, '.claude', 'skills', 'loop-a');
  const loopB = path.join(sbR3.homeDir, '.claude', 'skills', 'loop-b');
  createDirLink(loopB, loopA);
  createDirLink(loopA, loopB);

  const r3Eco = scanEcosystem({
    homeDir: sbR3.homeDir,
    cwd: sbR3.cwd,
    localAppDataDir: sbR3.localAppData,
    appDataDir: sbR3.appData,
    pathEnv: '',
  });
  const r3State = { ecosystem: r3Eco, tabFilter: { ecosystem: 'all' }, tabSort: { ecosystem: 'type' } };

  // Verify nested symlink protection
  const nhSk = r3Eco.skills.find((s) => s.name === 'nested-host');
  assert.ok(nhSk);
  assert.equal(nhSk.physicalLocations[0].referencedBySymlink, true, 'Physical dir containing an active symlink target must be protected');
  const nhRow = getEcosystemItems(r3State).find((r) => r.kind === 'skill' && r.name === 'nested-host');
  const nhMenu = buildEcosystemActionMenu(nhRow, {});
  assert.equal(
    nhMenu.actions.some((a) => a.id.startsWith('remove-')),
    false,
    'Physical dir containing a linked nested skill must NEVER be offered for removal'
  );

  // Verify unversioned primary stays null
  const uvSk = r3Eco.skills.find((s) => s.name === 'unver-primary');
  assert.ok(uvSk);
  assert.equal(uvSk.version, null, 'Unversioned primary copy must keep version: null');
  assert.equal(uvSk.installedVersion, null, 'Unversioned primary copy without lockfile must keep installedVersion: null');

  // Verify unverified duplicate is NOT offered for removal in Action Menu
  const unvMenu = buildEcosystemActionMenu(
    {
      kind: 'skill',
      name: 'huge-unv',
      duplicateStatus: 'unverified',
      skill: {
        name: 'huge-unv',
        scopes: ['Universal (~/.agents)', 'Claude (~/.claude)'],
        paths: ['/a/SKILL.md', '/b/SKILL.md'],
        duplicateStatus: 'unverified',
        physicalCopyCount: 2,
        copyHashes: [
          { path: '/a/SKILL.md', realPath: '/a/SKILL.md', scope: 'Universal (~/.agents)', hash: null, version: null, isSymlink: false, symlinkTarget: null, isDanglingSymlink: false },
          { path: '/b/SKILL.md', realPath: '/b/SKILL.md', scope: 'Claude (~/.claude)', hash: null, version: null, isSymlink: false, symlinkTarget: null, isDanglingSymlink: false },
        ],
      },
    },
    {}
  );
  assert.equal(
    unvMenu.actions.some((a) => a.id.startsWith('remove-dup:')),
    false,
    'Unverified large copies must not be offered as removable duplicates'
  );

  // Verify circular symlink loop wording in Doctor
  const r3Health = checkEcosystemHealth(r3Eco);
  const loopDiag = r3Health.items.find((it) => it.severity === 'error' && /loop-a/i.test(it.title || ''));
  assert.ok(loopDiag, 'Circular symlink loop must be flagged as error in Doctor');
  assert.equal(loopDiag.subtitle, 'symlink loop');
  assert.match(loopDiag.detail, /circular symlink loop|symlink cycle/i, `Loop detail should describe cycle, not missing target:\n${loopDiag.detail}`);
});
