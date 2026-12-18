// Issue #739: Doctor skill-override `.git` repository protection and Markdown URL anchor preservation.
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
  applyDoctorFix,
  applySkillDriftResolutions,
  buildRedactedUnifiedDiff,
  planDoctorFix,
  planSkillDriftResolution,
} from '../../src/doctor-fixers.js';
import { hasGitMetadata } from '../../src/skill-drift-git.js';
import { readSkillTree } from '../../src/skill-drift.js';
import { redactSecretsText, redactSensitiveOutput, redactUrlMatch } from '../../src/redaction.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const HM_BIN = path.join(REPO_ROOT, 'bin', 'hm.js');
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
const FAKE_GH_TOKEN = 'ghp_' + 'A1b2C3d4E5'.repeat(3) + 'F6g7H8';
const FAKE_ANT_TOKEN = 'sk-ant-' + 'Z9y8X7w6V5'.repeat(2) + 'U4t3';

const SCOPE_DIRS = {
  agents: ['.agents', 'skills'],
  claude: ['.claude', 'skills'],
  antigravity: ['.gemini', 'antigravity', 'skills'],
};

function sandbox(t) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-739-')));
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

function writeSkill(home, scope, name, { version = null, body = 'body', files = {} } = {}) {
  const dir = path.join(home, ...SCOPE_DIRS[scope], name);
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

function scanOne(home, name) {
  const sk = scanSkills({ home, cwd: home }).find((s) => s.name === name);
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

// ─────────────────────────────────────────────────────────────────────────────
// 1. `.git` repository protection in `skill-override`
// ─────────────────────────────────────────────────────────────────────────────

test('#739 git: refuses at plan time to replace a git-cloned skill copy (link & copy, win32 & linux)', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'avoid-ai-writing', { version: '2.0.0', body: 'canonical agents copy' });
  const claudeDir = writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '1.0.0',
    body: 'git-cloned claude copy',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
      '.git/refs/heads/main': '0123456789abcdef0123456789abcdef01234567\n',
    },
  });

  const item = itemFor(scanOne(sb.home, 'avoid-ai-writing'));
  // Real sandbox paths use the host separator; `path.posix` cannot parse Windows `D:\...` paths,
  // so Windows runs validate native `win32` while POSIX hosts exercise both POSIX and `win32`.
  const platforms = process.platform === 'win32' ? ['win32'] : [process.platform, 'win32'];
  for (const platform of platforms) {
    for (const strategy of ['link', 'copy']) {
      const plan = await planDoctorFix(item, { ...sb.opts, platform, strategy });
      assert.equal(plan.ok, true);
      assert.equal(plan.status, 'skipped', `${platform}/${strategy} must skip git repo`);
      assert.equal(plan.gitProtected, true);
      assert.match(plan.reason, /\.git repository/i);
      assert.match(plan.reason, /hm skills sync avoid-ai-writing --source claude/);
      assert.ok(!plan.reason.includes(sb.home), 'reason must not leak absolute home path');
      assert.equal(plan.diffText || '', '', 'must not emit destructive .git removal diff');
      assert.equal(Array.isArray(plan.protectedGitCopies) && plan.protectedGitCopies.length, 1);
      assert.equal(plan.protectedGitCopies[0].scopeId, 'claude');
      assert.ok(Array.isArray(plan.warnings) && plan.warnings.some((w) => /\.git repository/i.test(w)));
      assert.equal(plan.copies.find((c) => c.scopeId === 'claude')?.hasGit, true);
      assert.equal(plan.copies.find((c) => c.scopeId === 'agents')?.hasGit, undefined);

      const applied = await applyDoctorFix(plan, { ...sb.opts, platform });
      assert.equal(applied.status, 'skipped');
      assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), false);
      assert.equal(fs.readFileSync(path.join(claudeDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
    }
  }
});

test('#739 git: protects .git worktree/submodule file, empty .git directory, and nested .git markers', (t) => {
  const sb = sandbox(t);

  // Case A: `.git` is a regular file (git worktree / submodule pointer)
  writeSkill(sb.home, 'agents', 'wt-skill', { version: '2.0.0', body: 'new' });
  const wtDir = writeSkill(sb.home, 'claude', 'wt-skill', {
    version: '1.0.0',
    body: 'worktree',
    files: { '.git': 'gitdir: /repo/.git/worktrees/wt-skill\n' },
  });
  const wtPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'wt-skill')), sb.opts);
  assert.equal(wtPlan.status, 'skipped');
  assert.equal(wtPlan.gitProtected, true);
  assert.ok(fs.existsSync(path.join(wtDir, '.git')));

  // Case B: empty `.git/` directory
  writeSkill(sb.home, 'agents', 'empty-git-skill', { version: '2.0.0', body: 'new' });
  const emptyGitDir = writeSkill(sb.home, 'claude', 'empty-git-skill', { version: '1.0.0', body: 'empty git' });
  fs.mkdirSync(path.join(emptyGitDir, '.git'));
  const emptyPlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'empty-git-skill')), sb.opts);
  assert.equal(emptyPlan.status, 'skipped');
  assert.equal(emptyPlan.gitProtected, true);

  // Case C: nested `.git` marker inside a subdirectory + case-insensitive `.GIT`
  assert.equal(hasGitMetadata(null, { entries: [{ rel: 'vendor/sub/.git/HEAD' }] }), true);
  assert.equal(hasGitMetadata(null, { entries: [{ rel: '.GIT/config' }] }), true);
  assert.equal(hasGitMetadata(null, { entries: [{ rel: 'references/patterns.md' }, { rel: '.gitignore' }] }), false);
});

test('#739 git: with 3 copies, protects the .git copy while still syncing the non-git stale copy', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'tri-skill', { version: '2.0.0', body: 'canonical v2' });
  const claudeGit = writeSkill(sb.home, 'claude', 'tri-skill', {
    version: '1.0.0',
    body: 'git clone',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const antiDir = writeSkill(sb.home, 'antigravity', 'tri-skill', { version: '1.0.0', body: 'stale copy' });

  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'tri-skill')), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.deepEqual(plan.targets.map((x) => x.scopeId), ['antigravity']);
  assert.equal(plan.protectedGitCopies?.length, 1);
  assert.equal(plan.protectedGitCopies[0].scopeId, 'claude');
  assert.ok(!plan.diffText.includes('.git/HEAD'), 'diff must not plan .git removals');
  assert.ok((plan.warnings || []).some((w) => w.includes('claude') && /\.git repository/i.test(w)));

  const res = await applySkillDriftResolutions([plan], {
    ...sb.opts,
    createBackup: async () => ({ ok: true, snapshot: { id: '20261213T000000Z-739test0', skipped: [] } }),
  });
  assert.equal(res.results[0].status, 'applied', res.results[0].error);
  assert.equal(fs.lstatSync(antiDir).isSymbolicLink(), true, 'non-git stale copy is linked');
  assert.equal(fs.lstatSync(claudeGit).isSymbolicLink(), false, 'git copy stays untouched');
  assert.equal(fs.readFileSync(path.join(claudeGit, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
});

test('#739 git: --source <git-scope> keeps git copy as canonical; --source <non-git> still protects git copy', async (t) => {
  const sb = sandbox(t);
  const agentsDir = writeSkill(sb.home, 'agents', 'avoid-ai-writing', { version: '2.0.0', body: 'agents body' });
  const claudeDir = writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '1.0.0',
    body: 'claude git body',
    files: { '.git/HEAD': 'ref: refs/heads/main\n' },
  });
  const sk = scanOne(sb.home, 'avoid-ai-writing');

  // Explicit --source agents must still refuse to overwrite git-backed claude
  const refused = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'agents' });
  assert.equal(refused.status, 'skipped');
  assert.equal(refused.gitProtected, true);

  // Explicit --source claude keeps the git repo and replaces non-git agents with a link to claude
  const keepGit = planSkillDriftResolution(itemFor(sk), { ...sb.opts, source: 'claude', strategy: 'link' });
  assert.equal(keepGit.status, 'planned');
  assert.equal(keepGit.canonical.scopeId, 'claude');
  assert.deepEqual(keepGit.targets.map((x) => x.scopeId), ['agents']);
  const res = await applySkillDriftResolutions([keepGit], {
    ...sb.opts,
    createBackup: async () => ({ ok: true, snapshot: { id: '20261213T000000Z-739keep0', skipped: [] } }),
  });
  assert.equal(res.results[0].status, 'applied', res.results[0].error);
  assert.equal(fs.lstatSync(agentsDir).isSymbolicLink(), true);
  assert.equal(fs.lstatSync(claudeDir).isSymbolicLink(), false);
  assert.equal(fs.readFileSync(path.join(claudeDir, '.git', 'HEAD'), 'utf8'), 'ref: refs/heads/main\n');
});

test('#739 git: applySkillDriftResolutions defense-in-depth refuses even an empty .git dir if passed a synthetic plan', async (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'synth', { version: '2.0.0', body: 'new' });
  const targetDir = writeSkill(sb.home, 'claude', 'synth', { version: '1.0.0', body: 'old' });
  const basePlan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'synth')), sb.opts);
  assert.equal(basePlan.status, 'planned');

  // Add an empty `.git/` directory and forge matching target treeHash so only the apply-time
  // `.git` guard can catch it (exercising the defense-in-depth branch directly).
  fs.mkdirSync(path.join(targetDir, '.git'));
  const targetTree = readSkillTree(targetDir, {
    maxTreeFiles: 2000,
    maxTreeBytes: 25 * 1024 * 1024,
    maxFileBytes: 5 * 1024 * 1024,
    readFileSingleFd: (p) => {
      const buf = fs.readFileSync(p);
      return { ok: true, buf, sha256: '0'.repeat(64), mode: fs.lstatSync(p).mode };
    },
  });
  // First verify stale-preview catch when hash was NOT updated
  let backupCalls = 0;
  const mockBackup = async () => {
    backupCalls++;
    return { ok: true, snapshot: { id: 'never', skipped: [] } };
  };
  const staleRes = await applySkillDriftResolutions([basePlan], { ...sb.opts, createBackup: mockBackup });
  assert.equal(staleRes.results[0].status, 'failed');
  assert.equal(backupCalls, 0);

  // Now match the exact treeHash using crypto sha256 so the apply-time `hasGitMetadata` check fires
  const cryptoMod = await import('node:crypto');
  const exactTree = readSkillTree(targetDir, {
    maxTreeFiles: 2000,
    maxTreeBytes: 25 * 1024 * 1024,
    maxFileBytes: 5 * 1024 * 1024,
    readFileSingleFd: (p) => {
      const buf = fs.readFileSync(p);
      return { ok: true, buf, sha256: cryptoMod.createHash('sha256').update(buf).digest('hex'), mode: fs.lstatSync(p).mode };
    },
  });
  assert.equal(targetTree.ok, true);
  assert.equal(exactTree.ok, true);
  const forgedPlan = {
    ...basePlan,
    targets: basePlan.targets.map((x) => ({ ...x, treeHash: exactTree.treeHash })),
  };
  const gitRes = await applySkillDriftResolutions([forgedPlan], { ...sb.opts, createBackup: mockBackup });
  assert.equal(gitRes.results[0].status, 'failed');
  assert.match(gitRes.results[0].error, /\.git repository/i);
  assert.ok(!gitRes.results[0].error.includes(sb.home), 'error must be home-redacted');
  assert.equal(backupCalls, 0);
  assert.equal(fs.lstatSync(targetDir).isSymbolicLink(), false);
  assert.ok(fs.existsSync(path.join(targetDir, '.git')));
});

test('#739 CLI: hm doctor --fix --dry-run and hm skills sync --dry-run report .git protection without planning deletion', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'avoid-ai-writing', {
    version: '2.0.0',
    body: 'See [Structure mode](https://example.com/references/patterns.md#structure-mode).',
  });
  writeSkill(sb.home, 'claude', 'avoid-ai-writing', {
    version: '1.0.0',
    body: 'See [Context profiles](https://example.com/references/patterns.md#context-profiles).',
    files: {
      '.git/HEAD': 'ref: refs/heads/main\n',
      '.git/config': '[core]\n\trepositoryformatversion = 0\n',
    },
  });

  const env = { ...process.env, ...sb.envPatch };
  delete env.HM_BACKUP_DIR;

  const docJson = spawnSync(process.execPath, [HM_BIN, 'doctor', '--fix', 'skill-override', '--dry-run', '--json'], {
    cwd: sb.home,
    env,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(docJson.status, 0, docJson.stderr);
  const parsed = JSON.parse(docJson.stdout);
  assert.equal(parsed.planned.length, 0, 'git-backed skill-override must not be planned for replacement');
  const skipped = parsed.skipped.find((s) => s.key === 'skill-override:avoid-ai-writing');
  assert.ok(skipped, JSON.stringify(parsed));
  assert.match(skipped.reason, /\.git repository/i);

  const docText = spawnSync(process.execPath, [HM_BIN, 'doctor', '--fix', 'skill-override', '--dry-run'], {
    cwd: sb.home,
    env,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(docText.status, 0, docText.stderr);
  assert.match(docText.stdout, /\[skip\] skill-override/i);
  assert.match(docText.stdout, /\.git repository/i);
  assert.doesNotMatch(docText.stdout, /Files removed:\s*\.git/);

  const syncDry = spawnSync(process.execPath, [HM_BIN, 'skills', 'sync', 'avoid-ai-writing', '--dry-run'], {
    cwd: sb.home,
    env,
    encoding: 'utf8',
    shell: false,
  });
  assert.equal(syncDry.status, 0, syncDry.stderr);
  assert.match(syncDry.stdout, /\[skipped\]\s+avoid-ai-writing/);
  assert.match(syncDry.stdout, /\.git repository/i);
  assert.doesNotMatch(syncDry.stdout, /Files removed:\s*\.git/);
});

// ─────────────────────────────────────────────────────────────────────────────
// 2. Harmless Markdown/doc URL anchors preserved & sensitive fragments redacted
// ─────────────────────────────────────────────────────────────────────────────

test('#739 redaction: preserves harmless Markdown/doc URL anchors and code line anchors', () => {
  const safeUrls = [
    'https://github.com/org/repo/blob/main/references/patterns.md#structure-mode',
    'https://github.com/org/repo/blob/main/references/patterns.md#context-profiles',
    'https://github.com/org/repo/blob/main/references/patterns.md#1-structure-mode',
    'https://github.com/org/repo/blob/main/references/patterns.md#tone--style',
    'https://docs.example.com/guide/intro.html#getting-started',
    'https://docs.example.com/spec/api.rst#os.path',
    'https://example.com/docs/patterns.md?v=2#structure-mode',
    'https://github.com/org/repo/blob/main/src/app.js#L10-L25',
  ];
  for (const u of safeUrls) {
    assert.equal(redactUrlMatch(u), u, `redactUrlMatch must preserve ${u}`);
    assert.equal(redactSecretsText(`See [docs](${u}).`), `See [docs](${u}).`);
    assert.equal(redactSecretsText(`Run \`${u}\` now`), `Run \`${u}\` now`);
  }

  // File URL with home prefix: home path redacted to `~`, doc anchor preserved
  const fileLine = 'See [Patterns](file:///Users/demo/.claude/skills/avoid-ai-writing/references/patterns.md#structure-mode)';
  const redFile = redactSensitiveOutput(fileLine, { homeDir: '/Users/demo' });
  assert.ok(!redFile.includes('/Users/demo'), 'home dir must be redacted');
  assert.ok(redFile.includes('patterns.md#structure-mode)'), `anchor must survive: ${redFile}`);
});

test('#1289 capability paths need a slash and a nonempty suffix to redact', () => {
  const prefix = 'https://discord.com/api/v10/webhooks';
  assert.equal(redactUrlMatch(prefix), prefix);
  assert.equal(redactUrlMatch(prefix + '/'), prefix + '/');
  assert.equal(redactUrlMatch(prefix + '-docs/example'), prefix + '-docs/example');
  assert.equal(redactUrlMatch(prefix + '/a'), prefix + '/[REDACTED]');
  assert.equal(redactUrlMatch(prefix + '/a/b'), prefix + '/[REDACTED]');
});

test('#739 redaction: still redacts sensitive, capability, OAuth, high-entropy, and non-doc URL fragments fail-closed', () => {
  const fakeOAuthFrag = ['access', '_token=', 'demoFragVal99'].join('');
  const mustRedact = [
    ['https://alice:SuperSecretPass@api.example.com/v1?token=demoQueryTok99&v=2#fragSecret123', 'fragSecret123'],
    ['https://alice:supersecret@127.0.0.1:1/custom/registry.json?api_key=tok123#frag', '#frag'],
    [`https://example.com/references/patterns.md#${fakeOAuthFrag}`, 'demoFragVal99'],
    ['https://example.com/references/patterns.md#fragSecret123', 'fragSecret123'],
    ['https://example.com/references/patterns.md#my-secret-value', 'my-secret-value'],
    ['https://example.com/references/patterns.md#0123456789abcdef0123456789abcdef', '0123456789abcdef'],
    [`https://example.com/references/patterns.md#${FAKE_GH_TOKEN}`, FAKE_GH_TOKEN],
    ['https://user:pass@example.com/references/patterns.md#structure-mode', 'structure-mode'],
    ['https://example.com/references/patterns.md?api_key=xyz#structure-mode', 'structure-mode'],
    ['https://hooks.slack.com/services/T000/B000/secretCap/doc.md#structure-mode', 'structure-mode'],
    ['https://paste.example.com/share/123#structure-mode', 'structure-mode'],
    ['postgres://db.example.com/app.md#structure-mode', 'structure-mode'],
    ['https://example.com/references/patterns.md#abcdefghijklmnopqrstuvwx', 'abcdefghijklmnopqrstuvwx'],
  ];
  for (const [url, forbidden] of mustRedact) {
    const out = redactSecretsText(url);
    assert.equal(out.includes(forbidden), false, `must redact "${forbidden}" in ${url} -> ${out}`);
    assert.ok(out.includes('[REDACTED]'), `expected redaction marker for ${url} -> ${out}`);
  }
});

test('#739 diff preview: SKILL.md diff preserves Markdown URL anchors and benign prose while redacting real secrets', (t) => {
  const sb = sandbox(t);
  writeSkill(sb.home, 'agents', 'writing-guide', {
    version: '2.0.0',
    body: [
      'Use [Structure Mode](https://example.com/references/patterns.md#structure-mode).',
      'Use `https://example.com/references/patterns.md#context-profiles` for voice.',
      'Example config: {"mode": "structure", "profile": "technical"}',
      `Leaked key: ${FAKE_ANT_TOKEN}`,
    ].join('\n'),
  });
  writeSkill(sb.home, 'claude', 'writing-guide', {
    version: '1.0.0',
    body: [
      'Use [Old](https://example.com/references/patterns.md#legacy-mode).',
      `Old token: ${FAKE_GH_TOKEN}`,
    ].join('\n'),
  });

  const plan = planSkillDriftResolution(itemFor(scanOne(sb.home, 'writing-guide')), sb.opts);
  assert.equal(plan.status, 'planned');
  assert.ok(plan.diffText.includes('references/patterns.md#structure-mode)'), plan.diffText);
  assert.ok(plan.diffText.includes('`https://example.com/references/patterns.md#context-profiles`'), plan.diffText);
  assert.ok(plan.diffText.includes('references/patterns.md#legacy-mode)'), plan.diffText);
  assert.ok(plan.diffText.includes('{"mode": "structure", "profile": "technical"}'), plan.diffText);
  assert.equal(plan.diffText.includes('#[REDACTED]'), false, plan.diffText);
  assert.equal(plan.diffText.includes(FAKE_GH_TOKEN), false, 'GitHub token must be redacted');
  assert.equal(plan.diffText.includes(FAKE_ANT_TOKEN), false, 'Anthropic token must be redacted');

  // Structured JSON config diffs still structurally mask opaque env/header secrets
  const cfgDiff = buildRedactedUnifiedDiff(
    '{"env":{"CUSTOM_KEY":"opaque-old-val"}}',
    '{"env":{"CUSTOM_KEY":"opaque-new-val"}}',
    { filePath: '/tmp/settings.json' }
  );
  assert.equal(cfgDiff.diffText.includes('opaque-old-val'), false);
  assert.equal(cfgDiff.diffText.includes('opaque-new-val'), false);
});
