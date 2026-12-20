// Issue #1191: skip `.git/` in `readSkillTree()`, surface explicit `--source` read failures
// with non-zero exit status, and warn when a git-protected skill copy is older.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import {
  applySkillDriftResolutions,
  planDoctorFix,
  planSkillDriftResolution,
} from '../../src/doctor-fixers.js';
import { MAX_BACKUP_FILE_BYTES, readFileSingleFd } from '../../src/doctor/fixers/shared.js';
import { MAX_SKILL_TREE_BYTES, MAX_SKILL_TREE_FILES } from '../../src/doctor/skill-tree.js';
import { hasGitMetadata } from '../../src/skill-drift-git.js';
import { readSkillTree } from '../../src/skill-drift.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
const IS_WIN = process.platform === 'win32';
const OVERSIZED_BYTES = MAX_BACKUP_FILE_BYTES + 4096;

const TEST_IO = {
  readFileSingleFd,
  maxFileBytes: MAX_BACKUP_FILE_BYTES,
  maxTreeFiles: MAX_SKILL_TREE_FILES,
  maxTreeBytes: MAX_SKILL_TREE_BYTES,
};

const ENV_KEYS = [
  'HOME',
  'USERPROFILE',
  'LOCALAPPDATA',
  'APPDATA',
  'XDG_CONFIG_HOME',
  'XDG_DATA_HOME',
  'XDG_CACHE_HOME',
  'HM_CONFIG_DIR',
  'HM_BACKUP_DIR',
  'NO_COLOR',
];

const SCOPE_DIRS = {
  agents: ['.agents', 'skills'],
  claude: ['.claude', 'skills'],
  antigravity: ['.gemini', 'antigravity', 'skills'],
};

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1191-')));
  const home = path.join(root, 'home');
  const configDir = path.join(root, 'cfg');
  const localAppData = path.join(home, 'AppData', 'Local');
  for (const d of [home, configDir, localAppData]) fs.mkdirSync(d, { recursive: true });
  const saved = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  const envPatch = {
    HOME: home,
    USERPROFILE: home,
    LOCALAPPDATA: localAppData,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    HM_CONFIG_DIR: configDir,
    NO_COLOR: '1',
    COLUMNS: '120',
  };
  Object.assign(process.env, envPatch);
  delete process.env.HM_BACKUP_DIR;
  t.after(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmTemp(root);
  });
  return { root, home, configDir, envPatch, opts: { homeDir: home, configDir } };
}

function writeSkill(home, scope, name, { version = null, body = 'body', files = {}, base = null } = {}) {
  const dir = base ? path.join(base, name) : path.join(home, ...SCOPE_DIRS[scope], name);
  fs.mkdirSync(dir, { recursive: true });
  const fm = ['---', `name: ${name}`, 'description: test skill', ...(version ? [`version: ${version}`] : []), '---'];
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `${fm.join('\n')}\n${body}\n`);
  for (const [rel, content] of Object.entries(files)) {
    const full = path.join(dir, ...rel.split('/'));
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content);
  }
  return dir;
}

function scanOne(home, name, cwd = home) {
  const sk = scanSkills({ home, cwd }).find((s) => s.name === name);
  assert.ok(sk, `scanSkills should find ${name}`);
  return sk;
}

function itemFor(sk) {
  return {
    key: `skill-override:${sk.name}`,
    kind: 'skill-override',
    severity: 'info',
    title: `Skill ${sk.name} (customized override)`,
    skill: sk,
    path: sk.path,
  };
}

function runHm(sb, args, cwd = sb.home) {
  const env = { ...process.env, ...sb.envPatch };
  delete env.HM_BACKUP_DIR;
  delete env.CI;
  env.HM_NO_AUTO_BACKUP = '1';
  const res = spawnSync(process.execPath, [HM_BIN, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    timeout: 60_000,
  });
  return { status: res.status, stdout: res.stdout || '', stderr: res.stderr || '' };
}

// ─────────────────────────────────────────────────────────────────────────────
// 1. `.git/` exclusion in `readSkillTree()` & `hm skills sync`
// ─────────────────────────────────────────────────────────────────────────────

test('#1191 readSkillTree skips .git/ with >2 MB packfiles while preserving hasGit', (t) => {
  const sb = sandbox(t);
  const packBuf = Buffer.alloc(OVERSIZED_BYTES, 0x41);

  // Root `.git/` with HEAD, config, hooks, and >2 MB packfile
  const claudeDir = writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '3.42.0',
    body: 'git-backed skill',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
      '.git/hooks/pre-commit': '#!/bin/sh\nexit 0\n',
      '.git/objects/pack/pack-test1234.pack': packBuf,
      'references/guide.md': '# Guide\n',
    },
  });

  const tree = readSkillTree(claudeDir, TEST_IO);
  assert.equal(tree.ok, true, tree.error);
  assert.equal(tree.hasGit, true);
  assert.equal(hasGitMetadata(claudeDir, tree), true);
  const rels = tree.entries.map((e) => e.rel);
  assert.ok(rels.includes('SKILL.md'));
  assert.ok(rels.includes('references/guide.md'));
  assert.equal(rels.some((r) => r.toLowerCase().includes('.git')), false, `entries must exclude .git: ${rels.join(', ')}`);

  // Nested `.git/` directory with >2 MB packfile
  const nestedDir = writeSkill(sb.home, 'agents', 'nested-git', {
    version: '1.0.0',
    body: 'nested git',
    files: {
      'vendor/sub/.git/HEAD': 'ref: refs/heads/main\n',
      'vendor/sub/.git/objects/pack/pack-nested.pack': packBuf,
      'vendor/sub/readme.txt': 'ok\n',
    },
  });
  const nestedTree = readSkillTree(nestedDir, TEST_IO);
  assert.equal(nestedTree.ok, true, nestedTree.error);
  assert.equal(nestedTree.hasGit, true);
  assert.equal(hasGitMetadata(nestedDir, nestedTree), true);
  assert.equal(nestedTree.entries.some((e) => e.rel.toLowerCase().includes('.git')), false);
  assert.ok(nestedTree.entries.some((e) => e.rel === 'vendor/sub/readme.txt'));

  // `.git` regular file (worktree/submodule pointer) and uppercase `.GIT`
  const wtDir = writeSkill(sb.home, 'antigravity', 'wt-git', {
    version: '1.0.0',
    body: 'worktree',
    files: {
      '.git': 'gitdir: ../shared/.git/worktrees/wt-git\n',
      'sub/.GIT/config': '[core]\n',
    },
  });
  const wtTree = readSkillTree(wtDir, TEST_IO);
  assert.equal(wtTree.ok, true, wtTree.error);
  assert.equal(wtTree.hasGit, true);
  assert.equal(wtTree.entries.some((e) => e.rel.toLowerCase().includes('.git')), false);
});

test('#1191 readSkillTree still rejects an internal symlink named .git', (t) => {
  const sb = sandbox(t);
  const dir = writeSkill(sb.home, 'claude', 'symlink-git', { version: '1.0.0', body: 'test' });
  const outside = path.join(sb.root, 'outside-git');
  fs.mkdirSync(outside, { recursive: true });
  try {
    fs.symlinkSync(outside, path.join(dir, '.git'), IS_WIN ? 'junction' : 'dir');
  } catch (err) {
    if (err?.code === 'EPERM') {
      t.skip('symlink creation not permitted on this host');
      return;
    }
    throw err;
  }
  const tree = readSkillTree(dir, TEST_IO);
  assert.equal(tree.ok, false);
  assert.match(tree.error, /internal symlink \(\.git\)/);
});

test('#1191 hm skills sync --source claude handles .git/ and >2 MB packfiles cleanly (dry-run, link, copy)', (t) => {
  const sb = sandbox(t);
  const packBuf = Buffer.alloc(OVERSIZED_BYTES, 0x55);
  const agentsDir = writeSkill(sb.home, 'agents', 'avoid-ai-writing', {
    version: '3.41.0',
    body: 'agents body',
  });
  const claudeDir = writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '3.42.0',
    body: 'claude git body',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
      '.git/hooks/pre-commit': '#!/bin/sh\nexit 0\n',
      '.git/objects/pack/pack-abc123.pack': packBuf,
      'references/patterns.md': '# Patterns\n',
    },
  });

  // Dry-run with --source claude succeeds and does not mention .git files in Files added/removed/changed
  const dry = runHm(sb, ['skills', 'sync', 'avoid-ai-writing', '--source', 'claude', '--dry-run']);
  assert.equal(dry.status, 0, `${dry.stdout}\n${dry.stderr}`);
  assert.match(dry.stdout, /\[planned\]\s+avoid-ai-writing/);
  assert.doesNotMatch(dry.stdout, /\.git\/(?:HEAD|config|hooks|objects)/);
  assert.match(dry.stdout, /references\/patterns\.md/);

  // JSON dry-run confirms diffText excludes .git and reports trusted claude copy
  const dryJson = runHm(sb, ['skills', 'sync', 'avoid-ai-writing', '--source', 'claude', '--dry-run', '--json']);
  assert.equal(dryJson.status, 0, dryJson.stderr);
  const parsedDry = JSON.parse(dryJson.stdout);
  const recDry = parsedDry.skills.find((s) => s.name === 'avoid-ai-writing');
  assert.equal(recDry.status, 'planned');
  assert.equal(recDry.canonical.scopeId, 'claude');
  assert.doesNotMatch(recDry.diffText || '', /\.git\//);

  // Without --source, claude stays git-protected even when .git contains >2 MB packfiles
  const unprotectedCheck = planSkillDriftResolution(itemFor(scanOne(sb.home, 'avoid-ai-writing')), {
    ...sb.opts,
    platform: IS_WIN ? 'win32' : process.platform,
  });
  // agents is 3.41.0, claude is 3.42.0 (hasGit) -> claude wins automatically unless claude is older;
  // check explicit non-git --source agents to verify git protection of claude with packfiles:
  const keepAgents = planSkillDriftResolution(itemFor(scanOne(sb.home, 'avoid-ai-writing')), {
    ...sb.opts,
    source: 'agents',
  });
  assert.equal(keepAgents.status, 'skipped');
  assert.equal(keepAgents.gitProtected, true);
  assert.equal(unprotectedCheck.copies.find((c) => c.scopeId === 'claude')?.hasGit, true);

  // `--strategy copy --yes` copies skill files without copying `.git/`
  const copyRun = runHm(sb, ['skills', 'sync', 'avoid-ai-writing', '--source', 'claude', '--strategy', 'copy', '--yes']);
  assert.equal(copyRun.status, 0, `${copyRun.stdout}\n${copyRun.stderr}`);
  assert.match(copyRun.stdout, /\[applied\]\s+avoid-ai-writing/);
  assert.equal(fs.existsSync(path.join(agentsDir, 'references', 'patterns.md')), true);
  assert.equal(fs.existsSync(path.join(agentsDir, '.git')), false, 'copy sync must not copy .git into target');
  assert.equal(fs.existsSync(path.join(claudeDir, '.git', 'objects', 'pack', 'pack-abc123.pack')), true);

  // Modify agents again and test `--strategy link --yes`
  fs.writeFileSync(path.join(agentsDir, 'SKILL.md'), '---\nname: avoid-ai-writing\ndescription: test skill\nversion: 3.40.0\n---\ndrifted again\n');
  const linkRun = runHm(sb, ['skills', 'sync', 'avoid-ai-writing', '--source', 'claude', '--strategy', 'link', '--yes']);
  assert.equal(linkRun.status, 0, `${linkRun.stdout}\n${linkRun.stderr}`);
  assert.match(linkRun.stdout, /\[applied\]\s+avoid-ai-writing/);
  assert.equal(fs.lstatSync(agentsDir).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(claudeDir, '.git', 'HEAD')), true);
});

test('#1191 applySkillDriftResolutions defense-in-depth aborts if .git appears in target after preview', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'toctou-git', { version: '2.0.0', body: 'canonical' });
  const targetDir = writeSkill(sb.home, 'claude', 'toctou-git', { version: '1.0.0', body: 'stale' });
  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'toctou-git')), sb.opts);
  assert.equal(plan.status, 'planned');

  // Inject .git after preview; because readSkillTree skips .git, target treeHash still matches preview,
  // so only the post-preview hasGitMetadata check catches the newly created .git directory.
  fs.mkdirSync(path.join(targetDir, '.git'));
  fs.writeFileSync(path.join(targetDir, '.git', 'HEAD'), 'ref: refs/heads/main\n');
  let backups = 0;
  const res = await applySkillDriftResolutions([plan], {
    ...sb.opts,
    createBackup: async () => {
      backups++;
      return { ok: true, snapshot: { id: 'never', skipped: [] } };
    },
  });
  assert.equal(res.results[0].status, 'failed');
  assert.match(res.results[0].error, /\.git repository/i);
  assert.equal(backups, 0);
  assert.equal(fs.lstatSync(targetDir).isSymbolicLink(), false);

  // Also test swapTarget guard when `.git` appears right before swap (after initial pre-backup check)
  const targetDir2 = writeSkill(sb.home, 'antigravity', 'toctou-git-2', { version: '1.0.0', body: 'stale' });
  writeSkill(sb.home, 'agents', 'toctou-git-2', { version: '2.0.0', body: 'canonical' });
  const plan2 = planSkillDriftResolution(itemFor(scanOne(sb.home, 'toctou-git-2')), sb.opts);
  assert.equal(plan2.status, 'planned');
  const res2 = await applySkillDriftResolutions([plan2], {
    ...sb.opts,
    createBackup: async () => {
      // Simulate `.git` appearing while backup runs
      fs.mkdirSync(path.join(targetDir2, '.git'));
      fs.writeFileSync(path.join(targetDir2, '.git', 'HEAD'), 'ref: refs/heads/main\n');
      return { ok: true, snapshot: { id: '20261217T000000Z-1191toct', skipped: [] } };
    },
  });
  assert.equal(res2.results[0].status, 'failed');
  assert.match(res2.results[0].error, /\.git repository/i);
  assert.equal(fs.lstatSync(targetDir2).isSymbolicLink(), false);
  assert.equal(fs.existsSync(path.join(targetDir2, '.git', 'HEAD')), true);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Explicit `--source` read-failure exit code and error message
// ─────────────────────────────────────────────────────────────────────────────

test('#1191 explicit --source read failure surfaces specific reason and exits non-zero (unit & CLI)', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'avoid-ai-writing', { version: '3.41.0', body: 'agents body' });
  writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '3.42.0',
    body: 'claude body',
    files: {
      'assets/large.bin': Buffer.alloc(OVERSIZED_BYTES, 0x7a),
    },
  });

  const sk = scanOne(sb.home, 'avoid-ai-writing');
  const platforms = IS_WIN ? ['win32'] : [process.platform, 'win32'];
  for (const platform of platforms) {
    const failed = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'claude', platform });
    assert.equal(failed.ok, false);
    assert.equal(failed.status, 'failed');
    assert.equal(failed.code, 'SOURCE_READ_ERROR');
    assert.match(failed.error, /--source claude cannot be read/);
    assert.match(failed.error, /assets\/large\.bin/);
    assert.match(failed.error, /2\.0 MB safety limit/i);
    assert.doesNotMatch(failed.error, /Fewer than 2 copies sit in a trusted global skill root/);
    assert.equal(failed.error.includes(sb.home), false, 'error must not leak absolute home dir');

    // Without --source, trusted.length < 2 skip reason names the read failure too
    const skipped = planSkillDriftResolution(itemFor(sk), { ...sb.opts, platform });
    assert.equal(skipped.status, 'skipped');
    assert.match(skipped.reason, /Could not read a copy in a trusted global skill root/);
    assert.match(skipped.reason, /assets\/large\.bin/);
  }

  // CLI `--yes`, `--dry-run`, and `--json` must all fail non-zero (exit 1) and show specific error
  for (const extraArgs of [['--yes'], ['--dry-run'], ['--dry-run', '--json'], ['--yes', '--json']]) {
    const res = runHm(sb, ['skills', 'sync', 'avoid-ai-writing', '--source', 'claude', ...extraArgs]);
    assert.equal(res.status, 1, `expected exit 1 for ${extraArgs.join(' ')}: ${res.stdout}\n${res.stderr}`);
    const combined = `${res.stdout}\n${res.stderr}`;
    assert.match(combined, /assets\/large\.bin/);
    assert.doesNotMatch(combined, /Fewer than 2 copies sit in a trusted global skill root/);
    assert.equal(combined.includes(sb.home), false, 'CLI output must not leak home directory');
    if (extraArgs.includes('--json')) {
      const parsed = JSON.parse(res.stdout);
      assert.equal(parsed.ok, false);
      const rec = parsed.skills.find((s) => s.name === 'avoid-ai-writing');
      assert.equal(rec.status, 'failed');
      assert.equal(rec.code, 'SOURCE_READ_ERROR');
      assert.match(rec.error, /assets\/large\.bin/);
    }
  }
});

test('#1191 explicit --source outside trusted roots or nonexistent fails closed when trusted < 2', (t) => {
  const sb = sandbox(t);
  const ws = path.join(sb.root, 'ws');
  writeSkill(sb.home, 'agents', 'demo-skill', { version: '1.0.0', body: 'agents' });
  const wsCopy = writeSkill(sb.home, null, 'demo-skill', {
    version: '2.0.0',
    body: 'workspace',
    base: path.join(ws, '.claude', 'skills'),
  });

  const sk = scanOne(sb.home, 'demo-skill', ws);
  const outsidePlan = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: wsCopy });
  assert.equal(outsidePlan.ok, false);
  assert.equal(outsidePlan.status, 'failed');
  assert.equal(outsidePlan.code, 'SOURCE_NOT_FOUND');
  assert.match(outsidePlan.error, /outside the trusted skill roots/);

  const missingPlan = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'nonexistent' });
  assert.equal(missingPlan.ok, false);
  assert.equal(missingPlan.status, 'failed');
  assert.equal(missingPlan.code, 'SOURCE_NOT_FOUND');
  assert.match(missingPlan.error, /matches no copy of demo-skill/);

  const cliMissing = runHm(sb, ['skills', 'sync', 'demo-skill', '--source', 'nonexistent', '--yes'], ws);
  assert.equal(cliMissing.status, 1);
  assert.match(cliMissing.stdout + cliMissing.stderr, /matches no copy of demo-skill/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 3. Older git-protected copy warning
// ─────────────────────────────────────────────────────────────────────────────

test('#1191 doctor/sync skip warns when git-protected copy is older than another copy', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'avoid-ai-writing', { version: '3.41.0', body: 'newer agents copy' });
  writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '3.38.0',
    body: 'older claude git copy',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
    },
  });

  const sk = scanOne(sb.home, 'avoid-ai-writing');
  const plan = await planDoctorFix(
    {
      key: 'skill-override:avoid-ai-writing',
      kind: 'skill-override',
      severity: 'info',
      title: 'Skill avoid-ai-writing (customized override)',
      skill: sk,
      path: sk.path,
    },
    sb.opts
  );
  assert.equal(plan.ok, true);
  assert.equal(plan.status, 'skipped');
  assert.equal(plan.gitProtected, true);
  assert.deepEqual(plan.protectedGitCopies[0].olderThan, { scopeId: 'agents', version: '3.41.0' });
  assert.match(plan.reason, /claude \(3\.38\.0\) is older than agents \(3\.41\.0\)/);
  assert.match(plan.reason, /git pull/);
  assert.match(plan.reason, /hm skills sync avoid-ai-writing --source claude/);
  assert.ok(plan.warnings.some((w) => /3\.38\.0 is older than agents 3\.41\.0/.test(w) && /git pull/.test(w)));
  assert.ok(plan.previewLines.some((l) => /older than agents 3\.41\.0/.test(l)));
  assert.equal(plan.reason.includes(sb.home), false, 'reason must not leak home path');

  // CLI `hm doctor --fix skill-override --dry-run` (text and JSON) surfaces the version warning
  const docText = runHm(sb, ['doctor', '--fix', 'skill-override', '--dry-run']);
  assert.equal(docText.status, 0, docText.stderr);
  assert.match(docText.stdout, /\[skip\] skill-override/);
  assert.match(docText.stdout, /claude \(3\.38\.0\) is older than agents\s+\(3\.41\.0\)/);
  assert.match(docText.stdout, /git pull/);

  const docJson = runHm(sb, ['doctor', '--fix', 'skill-override', '--dry-run', '--json']);
  assert.equal(docJson.status, 0, docJson.stderr);
  const parsed = JSON.parse(docJson.stdout);
  const skipped = parsed.skipped.find((s) => s.key === 'skill-override:avoid-ai-writing');
  assert.ok(skipped);
  assert.match(skipped.reason, /claude \(3\.38\.0\) is older than agents \(3\.41\.0\)/);
  assert.match(skipped.reason, /git pull/);
});

test('#1191 git-protected skip does not emit older-copy warning when git copy is newer, equal, or unversioned', (t) => {
  const sb = sandbox(t);

  // Case 1: git copy is NEWER (explicit --source forces non-git copy canonical so git copy is protected)
  writeSkill(sb.home, 'agents', 'newer-git', { version: '3.38.0', body: 'older agents' });
  writeSkill(sb.home, 'claude', 'newer-git', {
    version: '3.41.0',
    body: 'newer git',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const newerPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'newer-git')), { ...sb.opts, source: 'agents' });
  assert.equal(newerPlan.status, 'skipped');
  assert.equal(newerPlan.gitProtected, true);
  assert.equal(newerPlan.protectedGitCopies[0].olderThan, undefined);
  assert.doesNotMatch(newerPlan.reason, /older than|git pull/i);

  // Case 2: EQUAL versions
  writeSkill(sb.home, 'agents', 'equal-git', { version: '3.41.0', body: 'agents body' });
  writeSkill(sb.home, 'claude', 'equal-git', {
    version: '3.41.0',
    body: 'claude git body',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const equalPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'equal-git')), { ...sb.opts, source: 'agents' });
  assert.equal(equalPlan.status, 'skipped');
  assert.equal(equalPlan.gitProtected, true);
  assert.equal(equalPlan.protectedGitCopies[0].olderThan, undefined);
  assert.doesNotMatch(equalPlan.reason, /older than|git pull/i);

  // Case 3: UNVERSIONED git copy
  writeSkill(sb.home, 'agents', 'unver-git', { version: '3.41.0', body: 'agents body' });
  writeSkill(sb.home, 'claude', 'unver-git', {
    version: null,
    body: 'unversioned git body',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const unverPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'unver-git')), sb.opts);
  assert.equal(unverPlan.status, 'skipped');
  assert.equal(unverPlan.protectedGitCopies[0].olderThan, undefined);
  assert.doesNotMatch(unverPlan.reason, /older than|git pull/i);

  // Case 4: Multiple git-protected copies where one is older and one is newer
  writeSkill(sb.home, 'agents', 'multi-git', { version: '3.41.0', body: 'agents v3.41' });
  writeSkill(sb.home, 'claude', 'multi-git', {
    version: '3.38.0',
    body: 'claude older git',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  writeSkill(sb.home, 'antigravity', 'multi-git', {
    version: '3.42.0',
    body: 'anti newer git',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const multiPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'multi-git')), { ...sb.opts, source: 'agents' });
  assert.equal(multiPlan.status, 'skipped');
  assert.equal(multiPlan.gitProtected, true);
  const claudeRec = multiPlan.protectedGitCopies.find((c) => c.scopeId === 'claude');
  const antiRec = multiPlan.protectedGitCopies.find((c) => c.scopeId === 'antigravity');
  assert.deepEqual(claudeRec.olderThan, { scopeId: 'antigravity', version: '3.42.0' });
  assert.equal(antiRec.olderThan, undefined);
  assert.match(multiPlan.reason, /claude \(3\.38\.0\) is older than antigravity \(3\.42\.0\)/);
  assert.match(multiPlan.reason, /git pull/);
});
