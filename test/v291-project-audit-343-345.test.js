import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  buildGitCheckArgs,
  buildSafeDirectoryArgs,
  checkGitignoreLeaksAsync,
  checkGitignoreLeaksSync,
  formatProjectAuditGithub,
  formatProjectAuditJson,
  formatProjectAuditText,
  isIgnoredByGitignoreRules,
  parseGitignoreRules,
  runProjectDoctorAudit,
} from '../src/project-audit.js';
import { stripAnsi } from '../src/ansi.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

function makeTempSandbox(prefix = 'hm-v291-audit-') {
  const rawRoot = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  const root = fs.realpathSync.native(rawRoot);
  const homeDir = path.join(root, 'home');
  const configDir = path.join(root, 'hm-config');
  const repoDir = path.join(root, 'repo');
  fs.mkdirSync(homeDir, { recursive: true });
  fs.mkdirSync(configDir, { recursive: true });
  fs.mkdirSync(repoDir, { recursive: true });
  return { root, homeDir, configDir, repoDir };
}

function writeEnsure(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function runGit(args, cwd) {
  const env = { ...process.env };
  for (const k of [
    'GIT_DIR',
    'GIT_WORK_TREE',
    'GIT_INDEX_FILE',
    'GIT_COMMON_DIR',
    'GIT_OBJECT_DIRECTORY',
    'GIT_ALTERNATE_OBJECT_DIRECTORIES',
    'GIT_CONFIG_PARAMETERS',
    'GIT_CONFIG_COUNT',
    'GIT_PREFIX',
  ]) {
    delete env[k];
  }
  env.GIT_TERMINAL_PROMPT = '0';
  env.GCM_INTERACTIVE = 'never';
  env.GIT_CONFIG_NOSYSTEM = '1';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  return spawnSync('git', args, {
    cwd,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 10_000,
  });
}

function initGitRepo(cwd) {
  const initRes = runGit(['init', '-q'], cwd);
  if (initRes.error || initRes.status !== 0) return false;
  runGit(['config', 'user.email', 'test@example.com'], cwd);
  runGit(['config', 'user.name', 'Test User'], cwd);
  return true;
}

function runHm(args, sb, extraEnv = {}, cwdOverride = null) {
  const env = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    APPDATA: path.join(sb.homeDir, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(sb.homeDir, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    XDG_DATA_HOME: path.join(sb.homeDir, '.local', 'share'),
    XDG_CACHE_HOME: path.join(sb.homeDir, '.cache'),
    HM_CONFIG_DIR: sb.configDir,
    NO_COLOR: '1',
    TERM: 'xterm-256color',
    ...extraEnv,
  };
  delete env.FORCE_COLOR;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: cwdOverride || sb.repoDir,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

// ═════════════════════════════════════════════════════════════════════════════
// #343: safe.directory, git fallback surfacing, import-walk bounds & skipped imports
// ═════════════════════════════════════════════════════════════════════════════

test('#343: git subprocess args include safe.directory for resolved git root and work on paths with spaces', async (t) => {
  const sb = makeTempSandbox('hm-343-safedir-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  const spacedRepo = path.join(sb.root, 'shared checkout repo');
  fs.mkdirSync(spacedRepo, { recursive: true });
  const expectedPosix = path.resolve(spacedRepo).replace(/\\/g, '/');

  const safeArgs = buildSafeDirectoryArgs(spacedRepo);
  assert.ok(safeArgs.includes('-c'));
  assert.ok(
    safeArgs.includes(`safe.directory=${expectedPosix}`),
    `Expected safe.directory=${expectedPosix}, got: ${JSON.stringify(safeArgs)}`
  );

  const repoOnlyArgs = buildGitCheckArgs(spacedRepo, {
    repoOnly: true,
    lsSpecs: ['CLAUDE.local.md'],
    ignoreSpecs: ['CLAUDE.local.md'],
  });
  assert.ok(repoOnlyArgs.lsArgs.includes(`safe.directory=${expectedPosix}`));
  assert.ok(repoOnlyArgs.ignoreArgs.includes(`safe.directory=${expectedPosix}`));
  assert.ok(repoOnlyArgs.ignoreArgs.includes('core.excludesFile='), 'repoOnly mode must disable core.excludesFile');

  const localArgs = buildGitCheckArgs(spacedRepo, {
    repoOnly: false,
    lsSpecs: ['CLAUDE.local.md'],
    ignoreSpecs: ['CLAUDE.local.md'],
  });
  assert.ok(localArgs.lsArgs.includes(`safe.directory=${expectedPosix}`));
  assert.ok(localArgs.ignoreArgs.includes(`safe.directory=${expectedPosix}`));
  assert.equal(
    localArgs.ignoreArgs.includes('core.excludesFile='),
    false,
    'local mode must NOT disable core.excludesFile'
  );

  if (!initGitRepo(spacedRepo)) {
    t.skip('git executable unavailable on this host');
    return;
  }

  writeEnsure(path.join(spacedRepo, '.gitignore'), 'CLAUDE.local.md\n');
  writeEnsure(path.join(spacedRepo, 'CLAUDE.local.md'), '# Tracked despite gitignore\n');
  const addRes = runGit(['add', '-f', 'CLAUDE.local.md'], spacedRepo);
  assert.equal(addRes.status, 0, addRes.stderr);

  const res = await checkGitignoreLeaksAsync(spacedRepo);
  assert.equal(res.usedFallback, false, `Expected git to succeed, got fallback: ${res.fallbackReason}`);
  assert.ok(
    res.findings.some((f) => f.relPath === 'CLAUDE.local.md' && f.tracked === true && f.severity === 'error'),
    'Tracked CLAUDE.local.md matching .gitignore must be detected as a tracked error'
  );
});

test('#343: falling back from git to pure-JS matcher is surfaced in text, JSON, GitHub annotations, and strict CI', async (t) => {
  const sb = makeTempSandbox('hm-343-fallback-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  // Create a minimal .git directory (even without calling real git) and an ignored CLAUDE.local.md
  fs.mkdirSync(path.join(sb.repoDir, '.git'), { recursive: true });
  writeEnsure(path.join(sb.repoDir, '.gitignore'), 'CLAUDE.local.md\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.local.md'), '# Local notes\n');

  // Case A: git binary unavailable
  const missingGitAudit = await runProjectDoctorAudit({
    cwd: sb.repoDir,
    ci: true,
    failOn: 'warn',
    gitBin: 'hm-nonexistent-git-binary-xyz',
  });
  assert.equal(missingGitAudit.gitignore.usedFallback, true);
  assert.equal(missingGitAudit.gitignore.fallbackReason, 'git binary unavailable');
  assert.equal(missingGitAudit.exitCode, 1, 'Strict CI must fail when git check falls back to pure-JS matcher');
  assert.ok(
    missingGitAudit.items.some((it) => it.key.startsWith('gitignore-leak:fallback:') && it.severity === 'warn'),
    'Must emit a warn item surfacing git fallback'
  );

  const textOut = stripAnsi(formatProjectAuditText(missingGitAudit, { cols: 100 }));
  assert.equal(textOut.includes('All clean!'), false, 'Text output must NOT claim All clean! when git fell back');
  assert.match(textOut, /fell back to (?:the pure-)?JS \.gitignore matcher/i);

  const jsonOut = JSON.parse(formatProjectAuditJson(missingGitAudit));
  assert.equal(jsonOut.gitignore.usedFallback, true);
  assert.equal(jsonOut.gitignore.fallbackReason, 'git binary unavailable');
  assert.ok(jsonOut.items.some((it) => it.key.startsWith('gitignore-leak:fallback:')));

  const ghOut = formatProjectAuditGithub(missingGitAudit.items, { cwd: sb.repoDir });
  assert.match(ghOut, /^::warning title=Git check unavailable; fell back to JS \.gitignore matcher::/m);
  assert.equal(ghOut.includes('file='), false, 'Fallback notice has no file path and must omit file=');

  // Case B: git process exits non-zero (simulate using node executable which rejects git flags)
  const failingGitAudit = await runProjectDoctorAudit({
    cwd: sb.repoDir,
    ci: true,
    failOn: 'warn',
    gitBin: process.execPath,
  });
  assert.equal(failingGitAudit.gitignore.usedFallback, true);
  assert.match(failingGitAudit.gitignore.fallbackReason || '', /git exited with code \d+/);
  assert.equal(failingGitAudit.exitCode, 1);
  assert.ok(failingGitAudit.items.some((it) => it.key.startsWith('gitignore-leak:fallback:')));
});

test('#343: shared @import subtrees are memoized across roots and exceeding visit cap emits truncation warning', async (t) => {
  const sb = makeTempSandbox('hm-343-imports-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  // 1) Shared subtree of 60 files imported by 5 roots (60 * 5 = 300 > 256 if unmemoized across roots!)
  const sharedRepo = path.join(sb.root, 'shared-imports');
  fs.mkdirSync(sharedRepo, { recursive: true });
  const sharedLines = ['# Shared hub\n', '@../AGENTS.md\n'];
  for (let i = 0; i < 60; i++) {
    const fileRel = `docs/part-${i}.md`;
    const body =
      i === 59
        ? 'Canary secret: sk-ant-SharedSubtreeSecret9988776655\n'
        : `# Part ${i}\nStandard rule ${i}.\n`;
    writeEnsure(path.join(sharedRepo, fileRel), body);
    sharedLines.push(`@./part-${i}.md\n`);
  }
  writeEnsure(path.join(sharedRepo, 'AGENTS.md'), '# Root Agents\nUse strict tests.\n');
  writeEnsure(path.join(sharedRepo, 'docs', 'shared.md'), sharedLines.join(''));
  writeEnsure(path.join(sharedRepo, 'CLAUDE.md'), '@./docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, 'CLAUDE.local.md'), '@./docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, 'GEMINI.md'), '@./docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, '.claude', 'rules', 'a.md'), '@../../docs/shared.md\n');
  writeEnsure(path.join(sharedRepo, '.claude', 'rules', 'b.md'), '@../../docs/shared.md\n');

  const sharedAudit = await runProjectDoctorAudit({ cwd: sharedRepo, ci: true });
  assert.equal(
    sharedAudit.items.some((it) => it.key === 'instruction-hygiene:import-truncated'),
    false,
    `Shared subtree across 5 roots must not exhaust 256 visit cap: ${JSON.stringify(sharedAudit.items)}`
  );
  assert.ok(
    sharedAudit.items.some((it) => it.kind === 'config-secret' && it.relPath === 'docs/part-59.md'),
    '60th shared imported file must still be secret-scanned'
  );
  assert.equal(
    sharedAudit.items.some((it) => it.kind === 'instruction-shadowing'),
    false,
    'Transitive @../AGENTS.md through memoized docs/shared.md must satisfy sibling drift check for both CLAUDE.md and GEMINI.md'
  );

  // 2) Truly exceeding 256 unique imported files emits an explicit truncation warning
  const capRepo = path.join(sb.root, 'cap-imports');
  fs.mkdirSync(capRepo, { recursive: true });
  const manyLines = ['# Many Imports\n'];
  for (let i = 0; i < 260; i++) {
    writeEnsure(path.join(capRepo, 'docs', `f-${i}.md`), `# F${i}\n`);
    manyLines.push(`@./docs/f-${i}.md\n`);
  }
  writeEnsure(path.join(capRepo, 'CLAUDE.md'), manyLines.join(''));

  const capAudit = await runProjectDoctorAudit({ cwd: capRepo, ci: true, failOn: 'warn' });
  const truncItem = capAudit.items.find((it) => it.key === 'instruction-hygiene:import-truncated');
  assert.ok(truncItem, 'Exceeding 256 unique import visits must emit a truncation item');
  assert.equal(truncItem.severity, 'warn');
  assert.match(truncItem.title, /@import validation truncated after 256 visits/i);
  assert.equal(capAudit.exitCode, 1, 'Strict CI must fail when @import validation is truncated');
});

test('#343: oversized, directory, and unreadable @imports emit warnings instead of silent skips', async (t) => {
  const sb = makeTempSandbox('hm-343-unscanned-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  // Oversized imported file (> 512 KiB)
  writeEnsure(path.join(sb.repoDir, 'docs', 'huge.md'), 'x'.repeat(520 * 1024));
  // Directory target imported as @./docs/subdir
  fs.mkdirSync(path.join(sb.repoDir, 'docs', 'subdir'), { recursive: true });
  // Optional unreadable file on POSIX non-root
  const canTestChmod = process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0;
  const unreadablePath = path.join(sb.repoDir, 'docs', 'secret-unreadable.md');
  const claudeLines = ['# Root\n', '@./docs/huge.md\n', '@./docs/subdir\n'];
  if (canTestChmod) {
    writeEnsure(unreadablePath, '# Unreadable\n');
    fs.chmodSync(unreadablePath, 0o000);
    t.after(() => {
      try {
        fs.chmodSync(unreadablePath, 0o600);
      } catch {}
    });
    claudeLines.push('@./docs/secret-unreadable.md\n');
  }
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.md'), claudeLines.join(''));

  const audit = await runProjectDoctorAudit({ cwd: sb.repoDir, ci: true, failOn: 'warn' });
  assert.equal(audit.exitCode, 1);

  const oversizedItem = audit.items.find(
    (it) => it.key.startsWith('instruction-size:import-oversized:') && it.relPath === 'docs/huge.md'
  );
  assert.ok(oversizedItem, `Oversized import must emit warning, got: ${JSON.stringify(audit.items)}`);
  assert.equal(oversizedItem.severity, 'warn');
  assert.match(oversizedItem.title, /oversized.*not scanned/i);

  const dirItem = audit.items.find((it) => it.key.startsWith('instruction-hygiene:import-not-file:'));
  assert.ok(dirItem, `Directory import must emit warning, got: ${JSON.stringify(audit.items)}`);
  assert.equal(dirItem.severity, 'warn');
  assert.match(dirItem.title, /directory.*not scanned/i);

  if (canTestChmod) {
    const unreadableItem = audit.items.find(
      (it) => it.key.startsWith('instruction-hygiene:import-unreadable:') && it.relPath === 'docs/secret-unreadable.md'
    );
    assert.ok(unreadableItem, `Unreadable import must emit warning, got: ${JSON.stringify(audit.items)}`);
    assert.equal(unreadableItem.severity, 'warn');
    assert.match(unreadableItem.title, /unreadable.*not scanned/i);
  }
});

// ═════════════════════════════════════════════════════════════════════════════
// #344: global excludes in local path vs repo-only CI + scoped JS .gitignore fallback
// ═════════════════════════════════════════════════════════════════════════════

test('#344: local checkGitignoreLeaksSync honours global excludes while repo-only checkGitignoreLeaksAsync isolates them', async (t) => {
  const sb = makeTempSandbox('hm-344-global-excludes-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  if (!initGitRepo(sb.repoDir)) {
    t.skip('git executable unavailable on this host');
    return;
  }

  // Create a custom global gitconfig with core.excludesFile ignoring .claude/settings.local.json and CLAUDE.local.md
  const globalIgnoreFile = path.join(sb.homeDir, '.gitignore_global');
  const globalGitConfig = path.join(sb.homeDir, '.gitconfig');
  writeEnsure(globalIgnoreFile, '.claude/settings.local.json\nCLAUDE.local.md\n');
  writeEnsure(
    globalGitConfig,
    `[core]\n\texcludesFile = ${globalIgnoreFile.replace(/\\/g, '/')}\n`
  );

  // Untracked local files with NO repository .gitignore
  writeEnsure(path.join(sb.repoDir, '.claude', 'settings.local.json'), '{"local":true}\n');
  writeEnsure(path.join(sb.repoDir, 'CLAUDE.local.md'), '# Personal notes\n');

  const testEnv = {
    ...process.env,
    HOME: sb.homeDir,
    USERPROFILE: sb.homeDir,
    XDG_CONFIG_HOME: path.join(sb.homeDir, '.config'),
    GIT_CONFIG_GLOBAL: globalGitConfig,
  };

  // Local path (sync, default repoOnly: false) honours global excludes -> clean!
  const localRes = checkGitignoreLeaksSync(sb.repoDir, { env: testEnv });
  assert.equal(localRes.usedFallback, false);
  assert.equal(
    localRes.findings.length,
    0,
    `Local checkGitignoreLeaksSync should honour global excludes, got: ${JSON.stringify(localRes.findings)}`
  );

  // Project / CI path (async, default repoOnly: true) keeps strict repo-only isolation!
  const ciRes = await checkGitignoreLeaksAsync(sb.repoDir, { env: testEnv });
  assert.equal(ciRes.usedFallback, false);
  assert.equal(ciRes.findings.length, 2, 'Repo-only CI check must ignore global excludes');
  assert.ok(
    ciRes.items.every((it) => /not ignored by the repository \.gitignore/i.test(it.title)),
    `Repo-only findings should specify "repository .gitignore": ${JSON.stringify(ciRes.items)}`
  );
});

test('#344: JS .gitignore fallback scopes each .gitignore to its own directory and loads intermediate files + .git/info/exclude', async (t) => {
  const sb = makeTempSandbox('hm-344-fallback-monorepo-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  const pkgApp = path.join(sb.repoDir, 'packages', 'app');
  fs.mkdirSync(path.join(sb.repoDir, '.git', 'info'), { recursive: true });
  fs.mkdirSync(pkgApp, { recursive: true });

  // 1) .git/info/exclude ignores packages/app/GEMINI.local.md
  writeEnsure(path.join(sb.repoDir, '.git', 'info', 'exclude'), 'packages/app/GEMINI.local.md\n');
  // 2) Root .gitignore has anchored /root-only.local.md (must NOT match packages/app/root-only.local.md!)
  writeEnsure(path.join(sb.repoDir, '.gitignore'), '/root-only.local.md\n');
  // 3) Intermediate packages/.gitignore ignores app/CLAUDE.local.md (slash-containing pattern relative to packages/)
  writeEnsure(path.join(sb.repoDir, 'packages', '.gitignore'), 'app/CLAUDE.local.md\n');
  // 4) Subdir packages/app/.gitignore uses anchored /.env, slash-containing .claude/settings.local.json, and anchored /memory-bank/
  writeEnsure(
    path.join(pkgApp, '.gitignore'),
    '/.env\n.claude/settings.local.json\n/memory-bank/\n'
  );
  // 5) Nested dir packages/app/.codex/.gitignore ignores /auth.json
  writeEnsure(path.join(pkgApp, '.codex', '.gitignore'), '/auth.json\n');

  // Create candidates inside packages/app
  writeEnsure(path.join(pkgApp, '.env'), 'OPENAI_API_KEY=sk-proj-TestFallbackCanary9988776655\n');
  writeEnsure(path.join(pkgApp, '.claude', 'settings.local.json'), '{"local":true}\n');
  writeEnsure(path.join(pkgApp, 'CLAUDE.local.md'), '# Ignored by intermediate packages/.gitignore\n');
  writeEnsure(path.join(pkgApp, 'GEMINI.local.md'), '# Ignored by .git/info/exclude\n');
  writeEnsure(path.join(pkgApp, 'memory-bank', 'notes.md'), '# Ignored by packages/app/.gitignore\n');
  writeEnsure(path.join(pkgApp, '.codex', 'auth.json'), '{"token":"canary"}\n');
  writeEnsure(path.join(pkgApp, 'root-only.local.md'), '# NOT ignored because root rule is anchored to repo root\n');

  const res = await checkGitignoreLeaksAsync(pkgApp, { gitBin: 'hm-nonexistent-git-binary-xyz' });
  assert.equal(res.usedFallback, true);

  // .env and .codex/auth.json are secret-class: ignored by fallback, so they must ONLY be warn (trackingUnverified), NEVER unignored error!
  const envFinding = res.findings.find((f) => f.relPath === '.env');
  assert.ok(envFinding && envFinding.ignored === true && envFinding.trackingUnverified === true && envFinding.severity === 'warn',
    `Expected packages/app/.env to match anchored /.env in packages/app/.gitignore, got: ${JSON.stringify(envFinding)}`
  );
  const authFinding = res.findings.find((f) => f.relPath === '.codex/auth.json');
  assert.ok(authFinding && authFinding.ignored === true && authFinding.trackingUnverified === true && authFinding.severity === 'warn',
    `Expected packages/app/.codex/auth.json to match nested .codex/.gitignore, got: ${JSON.stringify(authFinding)}`
  );

  // Non-secret ignored files must have ZERO findings
  assert.equal(res.findings.some((f) => f.relPath === '.claude/settings.local.json'), false);
  assert.equal(res.findings.some((f) => f.relPath === 'CLAUDE.local.md'), false);
  assert.equal(res.findings.some((f) => f.relPath === 'GEMINI.local.md'), false);
  assert.equal(res.findings.some((f) => f.relPath === 'memory-bank'), false);

  // Root-anchored /root-only.local.md must NOT hide packages/app/root-only.local.md
  assert.ok(
    res.findings.some((f) => f.relPath === 'root-only.local.md' && f.ignored === false),
    'Root-anchored /root-only.local.md must not match inside packages/app/'
  );

  // Unit check: negation in subdirectory overrides root rule, and ignored parent dir ignores children
  const scopedRules = [
    ...parseGitignoreRules('*.local.md\nsecrets/\n', ''),
    ...parseGitignoreRules('!keep.local.md\n/.env\n', 'packages/app'),
  ];
  assert.equal(isIgnoredByGitignoreRules('packages/app/other.local.md', false, scopedRules), true);
  assert.equal(isIgnoredByGitignoreRules('packages/app/keep.local.md', false, scopedRules), false);
  assert.equal(isIgnoredByGitignoreRules('packages/app/.env', false, scopedRules), true);
  assert.equal(isIgnoredByGitignoreRules('packages/other/.env', false, scopedRules), false);
  assert.equal(isIgnoredByGitignoreRules('packages/app/secrets/token.json', false, scopedRules), true);
});

// ═════════════════════════════════════════════════════════════════════════════
// #345: --format github emits git-root-relative file= and omits out-of-repo paths
// ═════════════════════════════════════════════════════════════════════════════

test('#345: formatProjectAuditGithub emits git-root-relative paths for --cwd subdirs and omits file= for paths outside repo', async (t) => {
  const sb = makeTempSandbox('hm-345-github-paths-');
  t.after(() => fs.rmSync(sb.root, { recursive: true, force: true }));

  initGitRepo(sb.repoDir);
  const pkgFoo = path.join(sb.repoDir, 'packages', 'foo');
  fs.mkdirSync(pkgFoo, { recursive: true });

  // 1) Direct unit tests covering repo-subdir, repo-root ancestor, home-dir outside repo, and relPath-only items
  const outsideHomePath = path.join(sb.homeDir, '.claude', 'settings.json');
  const pkgAgentsPath = path.join(pkgFoo, 'AGENTS.md');
  const rootAgentsPath = path.join(sb.repoDir, 'AGENTS.md');

  const out = formatProjectAuditGithub(
    [
      {
        severity: 'warn',
        path: pkgAgentsPath,
        relPath: 'AGENTS.md',
        line: 3,
        title: 'Subdir AGENTS warning',
        detail: 'Issue in packages/foo/AGENTS.md',
      },
      {
        severity: 'warn',
        path: rootAgentsPath,
        relPath: 'AGENTS.md',
        line: 1,
        title: 'Root AGENTS warning',
        detail: 'Issue in root AGENTS.md',
      },
      {
        severity: 'error',
        path: outsideHomePath,
        line: 12,
        title: 'Home settings syntax error',
        detail: 'Invalid JSON in home settings',
      },
      {
        severity: 'error',
        path: outsideHomePath,
        relPath: 'settings.json',
        line: 5,
        title: 'Home settings with stale relPath',
        detail: 'Must still omit annotation file property when path is outside repo',
      },
      {
        severity: 'warn',
        relPath: 'CLAUDE.md',
        line: 2,
        title: 'RelPath-only subdir item',
        detail: 'Should resolve against cwd then relativize to gitRoot',
      },
      {
        severity: 'warn',
        relPath: '../../../outside.md',
        line: 1,
        title: 'Escaping relPath item',
        detail: 'Must omit annotation file property for escaping relPath',
      },
    ],
    { cwd: pkgFoo }
  );

  const lines = out.split('\n');
  assert.equal(lines.length, 6);
  assert.match(lines[0], /^::warning file=packages\/foo\/AGENTS\.md,line=3,title=Subdir AGENTS warning::/);
  assert.match(lines[1], /^::warning file=AGENTS\.md,line=1,title=Root AGENTS warning::/);
  assert.match(lines[2], /^::error title=Home settings syntax error::/);
  assert.equal(lines[2].includes('file='), false, 'Home path outside repo must omit file=');
  assert.equal(lines[2].includes('line='), false, 'Omitted file= must also omit dangling line=');
  assert.match(lines[3], /^::error title=Home settings with stale relPath::/);
  assert.equal(lines[3].includes('file='), false, 'Outside item.path must NOT fall back to item.relPath');
  assert.match(lines[4], /^::warning file=packages\/foo\/CLAUDE\.md,line=2,title=RelPath-only subdir item::/);
  assert.match(lines[5], /^::warning title=Escaping relPath item::/);
  assert.equal(lines[5].includes('file='), false, 'Escaping relPath must omit file=');

  // 2) End-to-end CLI: hm doctor --project --cwd packages/foo --format github
  writeEnsure(path.join(pkgFoo, 'AGENTS.md'), '# Foo\n');
  writeEnsure(path.join(pkgFoo, 'CLAUDE.md'), '# Diverged Foo Claude\n');
  writeEnsure(path.join(pkgFoo, '.mcp.json'), '{ invalid json');
  writeEnsure(path.join(pkgFoo, 'CLAUDE.local.md'), '# Unignored local file\n');

  const cliRes = runHm(['doctor', '--project', '--ci', '--cwd', pkgFoo, '--format', 'github'], sb);
  assert.equal(cliRes.status, 1, `Expected exit 1:\n${cliRes.stdout}\n${cliRes.stderr}`);
  assert.match(cliRes.stdout, /^::error file=packages\/foo\/\.mcp\.json,/m);
  assert.match(cliRes.stdout, /^::warning file=packages\/foo\/CLAUDE\.md,/m);
  assert.match(cliRes.stdout, /^::warning file=packages\/foo\/CLAUDE\.local\.md,/m);
  assert.equal(
    /^::(?:error|warning) file=(?:\.mcp\.json|CLAUDE\.md|CLAUDE\.local\.md),/m.test(cliRes.stdout),
    false,
    `Annotations must NOT emit cwd-relative paths without packages/foo/ prefix:\n${cliRes.stdout}`
  );
});
