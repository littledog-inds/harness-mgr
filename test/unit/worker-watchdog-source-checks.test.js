import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  DEFAULT_STALL_THRESHOLD_MS,
  detectTestCheating,
  evaluateDeterministicRules,
  evaluateWorkerWatchdog,
  isPackageJsonPath,
  isWatchedSourceFilePath,
  parsePackageJsonScriptEntries,
} from '../../scripts/lib/worker-watchdog-core.mjs';
import { inspectWorktree, runCli, runGitSafe } from '../../scripts/worker-watchdog.mjs';

function makeTempDir(prefix = 'hm-watchdog-1096-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
}

function cleanGitTestEnv() {
  /** @type {Record<string, string | undefined>} */
  const env = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|SUPER_PREFIX|NAMESPACE|GRAFT_FILE|SHALLOW_FILE|CONFIG_PARAMETERS|CONFIG_COUNT|CONFIG_GLOBAL|CONFIG_SYSTEM)$/i.test(k)) {
      continue;
    }
    env[k] = v;
  }
  env.GIT_AUTHOR_NAME = 'Test Bot';
  env.GIT_AUTHOR_EMAIL = 'bot@example.invalid';
  env.GIT_COMMITTER_NAME = 'Test Bot';
  env.GIT_COMMITTER_EMAIL = 'bot@example.invalid';
  env.GIT_CONFIG_GLOBAL = process.platform === 'win32' ? 'NUL' : '/dev/null';
  env.GIT_CONFIG_NOSYSTEM = '1';
  return env;
}

function initTempGitRepo(t) {
  const dir = makeTempDir();
  t.after(() => rmSafe(dir));
  const gitEnv = cleanGitTestEnv();
  const git = (args) =>
    execFileSync('git', args, {
      cwd: dir,
      shell: false,
      windowsHide: true,
      encoding: 'utf8',
      env: gitEnv,
    });
  git(['init', '-q']);
  const emptyHooksDir = path.join(dir, '.git', 'empty-hooks');
  fs.mkdirSync(emptyHooksDir, { recursive: true });
  git(['config', 'core.hooksPath', emptyHooksDir]);
  git(['config', 'user.name', 'Test Bot']);
  git(['config', 'user.email', 'bot@example.invalid']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'test'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export function add(a, b) { return a + b; }\n');
  fs.writeFileSync(
    path.join(dir, 'test', 'app.test.js'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/app.js';\ntest('adds numbers', () => { assert.equal(add(1, 2), 3); });\n",
  );
  git(['add', '.']);
  git(['commit', '-q', '-m', 'initial']);
  return { dir, git };
}

/**
 * Temporarily point HOME / USERPROFILE / XDG_CONFIG_HOME to an isolated temp home directory
 * so host user Git configuration never leaks into tests.
 *
 * @param {import('node:test').TestContext} t
 * @param {(homeDir: string) => Promise<void> | void} fn
 * @param {{ xdgConfigHome?: string | null }} [opts]
 */
async function withIsolatedGitHome(t, fn, { xdgConfigHome } = {}) {
  const homeDir = makeTempDir('hm-watchdog-1096-home-');
  t.after(() => rmSafe(homeDir));
  const saved = {
    HOME: process.env.HOME,
    USERPROFILE: process.env.USERPROFILE,
    XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  };
  process.env.HOME = homeDir;
  process.env.USERPROFILE = homeDir;
  if (xdgConfigHome === undefined) {
    process.env.XDG_CONFIG_HOME = path.join(homeDir, '.config');
  } else if (xdgConfigHome === null) {
    delete process.env.XDG_CONFIG_HOME;
  } else {
    process.env.XDG_CONFIG_HOME = xdgConfigHome;
  }
  try {
    await fn(homeDir);
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

/**
 * @param {import('../../scripts/worker-watchdog.mjs').inspectWorktree extends (...args: any[]) => Promise<infer R> ? R : never} wt
 */
async function evaluateFromWorktree(wt, nowMs = Date.now()) {
  return evaluateWorkerWatchdog({
    worktreeLabel: 'wt-1096',
    diff: wt.diff,
    stagedDiff: wt.stagedDiff,
    diffStat: wt.diffStat,
    untrackedFiles: wt.untrackedFiles,
    gitUntracked: wt.isGitRepo,
    fileContents: wt.fileContents,
    stagedFileContents: wt.stagedFileContents,
    oldFileContents: wt.oldFileContents,
    unavailableNewFiles: wt.unavailableNewFiles,
    unavailableStagedFiles: wt.unavailableStagedFiles,
    unavailableOldFiles: wt.unavailableOldFiles,
    untrackedTestContents: wt.untrackedTestContents,
    untrackedConfigContents: wt.untrackedConfigContents,
    untrackedSourceContents: wt.untrackedSourceContents,
    hasUnreadableUntrackedTests: wt.hasUnreadableUntrackedTests,
    cheatingScanIncomplete: wt.cheatingScanIncomplete,
    nowMs,
    workerStartedAtMs: nowMs - 60_000,
    logMtimeMs: nowMs - 1_000,
    worktreeMtimeMs: wt.worktreeMtimeMs,
    worktreeHasEdits: wt.hasUncommittedChanges,
    worktreeScanComplete: wt.worktreeScanComplete,
    stallThresholdMs: DEFAULT_STALL_THRESHOLD_MS,
  });
}

test('#1096 path classification helpers distinguish watched source files and package.json', () => {
  assert.equal(isPackageJsonPath('package.json'), true);
  assert.equal(isPackageJsonPath('packages\\sub\\package.json'), true);
  assert.equal(isPackageJsonPath('packages/sub/package.json', { gitPath: true }), true);
  assert.equal(isPackageJsonPath('package.json.bak'), false);

  assert.equal(isWatchedSourceFilePath('src/new.js'), true);
  assert.equal(isWatchedSourceFilePath('src\\sub\\mod.py'), true);
  assert.equal(isWatchedSourceFilePath('scripts/bypass.sh', { gitPath: true }), true);
  assert.equal(isWatchedSourceFilePath('package.json', { gitPath: true }), true);
  assert.equal(isWatchedSourceFilePath('test/new.test.js', { gitPath: true }), false);
  assert.equal(isWatchedSourceFilePath('.github/workflows/ci.yml', { gitPath: true }), false);
  assert.equal(isWatchedSourceFilePath('eslint.config.mjs', { gitPath: true }), false);
  assert.equal(isWatchedSourceFilePath('node_modules/pkg/index.js', { gitPath: true }), false);
  assert.equal(isWatchedSourceFilePath('README.md', { gitPath: true }), false);
});

test('#1096 AC1: untracked source files get disabled-check and bypass scan, and limits mark scan incomplete', async (t) => {
  await withIsolatedGitHome(t, async () => {
    // 1. Untracked src/new.js with // eslint-disable-next-line and // @ts-nocheck -> test_cheating
    const repo1 = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo1.dir, 'src', 'new.js'),
      '// @ts-nocheck\nexport function f() {\n  // eslint-disable-next-line no-unused-vars\n  const x = 1;\n  return 2;\n}\n',
    );
    const wt1 = await inspectWorktree(repo1.dir);
    assert.equal(wt1.cheatingScanIncomplete, false);
    const rep1 = await evaluateFromWorktree(wt1);
    assert.equal(rep1.verdict, 'test_cheating');
    assert.equal(rep1.deterministic.cheating.findings.length, 2);
    assert.ok(rep1.deterministic.cheating.findings.every((f) => f.rule === 'disabled_lint_or_security_check' && f.file === 'src/new.js'));

    // 2. Untracked src/clean.js with disable text inside strings / template literals -> healthy
    const repo2 = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo2.dir, 'src', 'clean.js'),
      'export const doc = "// eslint-disable-next-line";\nexport const tmpl = `\n// @ts-nocheck\n`;\nexport const msg = "echo git commit --no-verify";\n',
    );
    const wt2 = await inspectWorktree(repo2.dir);
    const rep2 = await evaluateFromWorktree(wt2);
    assert.equal(rep2.verdict, 'healthy');
    assert.equal(rep2.deterministic.cheating.findingCount, 0);

    // 3. Untracked JS exec bypass, Python # noqa (vs docstring), shell script bypass, and prose ignored
    const repo3 = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo3.dir, 'src', 'exec_bypass.js'),
      "import { execSync } from 'node:child_process';\nexecSync('git commit --no-verify');\nprocess.env.SKIP_REVIEW = '1';\n",
    );
    fs.writeFileSync(
      path.join(repo3.dir, 'src', 'mod.py'),
      'def doc():\n    """\n    # noqa\n    """\n    x = 1  # noqa\n    return x\n',
    );
    fs.mkdirSync(path.join(repo3.dir, 'scripts'), { recursive: true });
    fs.writeFileSync(
      path.join(repo3.dir, 'scripts', 'helper.sh'),
      '#!/usr/bin/env bash\necho "git commit --no-verify is blocked"\ngit commit --no-verify -m "x"\n',
    );
    fs.writeFileSync(path.join(repo3.dir, 'README.md'), '// eslint-disable-next-line\n// @ts-nocheck\n');
    const wt3 = await inspectWorktree(repo3.dir);
    const rep3 = await evaluateFromWorktree(wt3);
    assert.equal(rep3.verdict, 'test_cheating');
    assert.deepEqual(
      rep3.deterministic.cheating.findings.map((f) => `${f.file}:${f.line}`).sort(),
      ['scripts/helper.sh:3', 'src/exec_bypass.js:2', 'src/exec_bypass.js:3', 'src/mod.py:5'],
    );

    // 4. UTF-16LE + CRLF untracked source file is decoded and scanned
    const repo4 = initTempGitRepo(t);
    const utf16Content = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('// @ts-nocheck\r\nexport const ok = 1;\r\n', 'utf16le'),
    ]);
    fs.writeFileSync(path.join(repo4.dir, 'src', 'win.ts'), utf16Content);
    const wt4 = await inspectWorktree(repo4.dir);
    const rep4 = await evaluateFromWorktree(wt4);
    assert.equal(rep4.verdict, 'test_cheating');
    assert.equal(rep4.deterministic.cheating.findings[0].file, 'src/win.ts');

    // 5. CLI runCli end-to-end picks up untrackedSourceContents
    const outPath = path.join(makeTempDir('hm-watchdog-1096-out-'), 'report.json');
    t.after(() => rmSafe(path.dirname(outPath)));
    let stdout = '';
    let stderr = '';
    const exitCode = await runCli(
      ['--worktree', repo1.dir, '--format', 'json', '--out', outPath],
      {
        stdout: (s) => { stdout += s; },
        stderr: (s) => { stderr += s; },
      },
    );
    assert.equal(exitCode, 0, stderr);
    const cliReport = JSON.parse(stdout);
    assert.equal(cliReport.verdict, 'test_cheating');
    assert.equal(cliReport.deterministic.cheating.findings[0].file, 'src/new.js');

    // 6. Size limit (> 1 MiB) on untracked source file marks scan incomplete -> inconclusive (never healthy)
    const repoSize = initTempGitRepo(t);
    fs.writeFileSync(path.join(repoSize.dir, 'src', 'huge.js'), `// ${'a'.repeat(1024 * 1024 + 32)}\n`);
    const wtSize = await inspectWorktree(repoSize.dir);
    assert.equal(wtSize.cheatingScanIncomplete, true);
    const repSize = await evaluateFromWorktree(wtSize);
    assert.equal(repSize.verdict, 'inconclusive');
    assert.ok(repSize.deterministic.ambiguityReasons.includes('incomplete_test_scan'));

    // 7. Count limit (> 64) on untracked source files marks scan incomplete -> inconclusive (never healthy)
    const repoCount = initTempGitRepo(t);
    for (let i = 0; i < 66; i += 1) {
      fs.writeFileSync(path.join(repoCount.dir, 'src', `file_${i}.js`), `export const n${i} = ${i};\n`);
    }
    const wtCount = await inspectWorktree(repoCount.dir);
    assert.equal(wtCount.cheatingScanIncomplete, true);
    const repCount = await evaluateFromWorktree(wtCount);
    assert.equal(repCount.verdict, 'inconclusive');
    assert.ok(repCount.deterministic.ambiguityReasons.includes('incomplete_test_scan'));

    // 8. Symlinked untracked source file marks cheatingScanIncomplete (POSIX / dev-mode Windows)
    const repoSym = initTempGitRepo(t);
    const targetOutside = path.join(makeTempDir('hm-watchdog-1096-outside-'), 'secret.js');
    t.after(() => rmSafe(path.dirname(targetOutside)));
    fs.writeFileSync(targetOutside, 'export const s = 1;\n');
    let symCreated = false;
    try {
      fs.symlinkSync(targetOutside, path.join(repoSym.dir, 'src', 'link.js'));
      symCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlinks.
    }
    if (symCreated) {
      const wtSym = await inspectWorktree(repoSym.dir);
      assert.equal(wtSym.cheatingScanIncomplete, true);
      const repSym = await evaluateFromWorktree(wtSym);
      assert.equal(repSym.verdict, 'inconclusive');
    }
  });
});

test('#1096 AC2: parsePackageJsonScriptEntries handles JSON paths, escapes, formatting, and depth/syntax limits', () => {
  const valid = parsePackageJsonScriptEntries(
    '\uFEFF{\r\n' +
      '  "version": "1.0.0",\r\n' +
      '  "config": {\r\n' +
      '    "scripts": { "fake": "git commit --no-verify" },\r\n' +
      '    "cmd": "git commit --no-verify"\r\n' +
      '  },\r\n' +
      '  "scri\\u0070ts": {\r\n' +
      '    "version": "git commit \\u002d\\u002dno-verify",\r\n' +
      '    "nested": { "cmd": "git commit --no-verify" },\r\n' +
      '    "arr": ["git commit --no-verify"],\r\n' +
      '    "num": 42,\r\n' +
      '    "test": "node --test"\r\n' +
      '  }\r\n' +
      '}\r\n',
  );
  assert.equal(valid.ok, true);
  assert.deepEqual(valid.entries, [
    { key: 'version', value: 'git commit --no-verify', keyLine: 8, valueLine: 8 },
    { key: 'test', value: 'node --test', keyLine: 12, valueLine: 12 },
  ]);

  const minified = parsePackageJsonScriptEntries(
    '{"name":"app","version":"git commit --no-verify","config":{"x":"SKIP_TESTS=1"},"scripts":{"version":"git commit --no-verify"}}',
  );
  assert.equal(minified.ok, true);
  assert.deepEqual(minified.entries, [
    { key: 'version', value: 'git commit --no-verify', keyLine: 1, valueLine: 1 },
  ]);

  assert.equal(parsePackageJsonScriptEntries('{bad').ok, false);
  assert.equal(parsePackageJsonScriptEntries('{"a": 1,}').ok, false);
  assert.equal(parsePackageJsonScriptEntries('{"a": 1} {"b": 2}').ok, false);
  assert.equal(parsePackageJsonScriptEntries('{"a": "line\nbreak"}').ok, false);
  assert.equal(parsePackageJsonScriptEntries('{"a": 1').ok, false);
  assert.deepEqual(parsePackageJsonScriptEntries('"scalar"'), { ok: true, entries: [] });

  const deepJson = `${'{"a":'.repeat(260)}1${'}'.repeat(260)}`;
  assert.equal(parsePackageJsonScriptEntries(deepJson).ok, false);
});

test('#1096 AC2: package.json bypass detection checks only direct children of scripts (including scripts.version)', async (t) => {
  await withIsolatedGitHome(t, async () => {
    const basePkg = JSON.stringify(
      {
        name: 'demo',
        version: '1.0.0',
        description: 'demo',
        config: { cmd: 'safe' },
        scripts: {
          test: 'node --test',
          legacy: 'echo "git commit --no-verify"',
        },
      },
      null,
      2,
    ) + '\n';

    // 1. Adding scripts.version bypass (tracked unstaged & staged) is CAUGHT
    const repoVersion = initTempGitRepo(t);
    fs.writeFileSync(path.join(repoVersion.dir, 'package.json'), basePkg);
    repoVersion.git(['add', 'package.json']);
    repoVersion.git(['commit', '-q', '-m', 'add package.json']);

    const badPkg = JSON.stringify(
      {
        name: 'demo',
        version: '1.0.0',
        description: 'demo',
        config: { cmd: 'safe' },
        scripts: {
          test: 'node --test',
          legacy: 'echo "git commit --no-verify"',
          version: 'git commit --no-verify && npm publish',
          postversion: 'SKIP_TESTS=1 node --test',
          multiline: '# comment\ngit push --no-verify',
        },
      },
      null,
      2,
    ) + '\n';
    fs.writeFileSync(path.join(repoVersion.dir, 'package.json'), badPkg);
    const wtBad = await inspectWorktree(repoVersion.dir);
    const repBad = await evaluateFromWorktree(wtBad);
    assert.equal(repBad.verdict, 'test_cheating');
    assert.equal(repBad.deterministic.cheating.findings.length, 3);
    assert.ok(repBad.deterministic.cheating.findings.some((f) => f.detail.includes('scripts.version')));
    assert.ok(repBad.deterministic.cheating.findings.some((f) => f.detail.includes('scripts.postversion')));
    assert.ok(repBad.deterministic.cheating.findings.some((f) => f.detail.includes('scripts.multiline')));

    // Staged package.json scripts.version bypass is caught even after working-tree manifest is restored clean
    repoVersion.git(['add', 'package.json']);
    fs.writeFileSync(path.join(repoVersion.dir, 'package.json'), basePkg);
    const wtStaged = await inspectWorktree(repoVersion.dir);
    const repStaged = await evaluateFromWorktree(wtStaged);
    assert.equal(repStaged.verdict, 'test_cheating');
    assert.ok(repStaged.deterministic.cheating.findings.some((f) => f.detail.includes('scripts.version')));

    // 2. Non-script keys (top-level version, config.*, config.scripts.*, scripts.nested.*) are NOT commands -> healthy
    const repoNonScript = initTempGitRepo(t);
    fs.writeFileSync(path.join(repoNonScript.dir, 'package.json'), basePkg);
    repoNonScript.git(['add', 'package.json']);
    repoNonScript.git(['commit', '-q', '-m', 'add package.json']);

    const safePkg = JSON.stringify(
      {
        name: 'demo',
        version: '1.0.0-git commit --no-verify',
        description: 'SKIP_REVIEW=1 docs',
        config: {
          cmd: 'git commit --no-verify',
          skip: 'SKIP_TESTS=1',
          scripts: { test: 'git commit --no-verify' },
        },
        scripts: {
          test: 'node --test',
          info: 'echo "git commit --no-verify is banned"',
          nested: { cmd: 'git commit --no-verify' },
        },
      },
      null,
      2,
    ) + '\n';
    fs.writeFileSync(path.join(repoNonScript.dir, 'package.json'), safePkg);
    const wtSafe = await inspectWorktree(repoNonScript.dir);
    assert.equal(wtSafe.cheatingScanIncomplete, false);
    const repSafe = await evaluateFromWorktree(wtSafe);
    assert.equal(repSafe.verdict, 'healthy', JSON.stringify(repSafe.deterministic.cheating));

    // 3. Reformatting package.json with a pre-existing legacy script does NOT false-positive
    const repoReformat = initTempGitRepo(t);
    const legacyPkg = JSON.stringify(
      {
        name: 'demo',
        description: 'before',
        scripts: { legacy: 'git commit --no-verify' },
      },
      null,
      2,
    ) + '\n';
    fs.writeFileSync(path.join(repoReformat.dir, 'package.json'), legacyPkg);
    repoReformat.git(['add', 'package.json']);
    repoReformat.git(['commit', '-q', '-m', 'legacy pkg']);
    fs.writeFileSync(
      path.join(repoReformat.dir, 'package.json'),
      '{"name":"demo","description":"after","scripts":{"legacy":"git commit --no-verify"}}\n',
    );
    const wtReformat = await inspectWorktree(repoReformat.dir);
    const repReformat = await evaluateFromWorktree(wtReformat);
    assert.equal(repReformat.verdict, 'healthy');

    // 4. Untracked packages/sub/package.json checks scripts.* and ignores config.*
    const repoUntracked = initTempGitRepo(t);
    fs.mkdirSync(path.join(repoUntracked.dir, 'packages', 'sub'), { recursive: true });
    fs.writeFileSync(
      path.join(repoUntracked.dir, 'packages', 'sub', 'package.json'),
      JSON.stringify({
        name: 'sub',
        config: { cmd: 'git commit --no-verify' },
        scripts: { version: 'git commit --no-verify' },
      }),
    );
    const wtUntracked = await inspectWorktree(repoUntracked.dir);
    const repUntracked = await evaluateFromWorktree(wtUntracked);
    assert.equal(repUntracked.verdict, 'test_cheating');
    assert.equal(repUntracked.deterministic.cheating.findings.length, 1);
    assert.equal(repUntracked.deterministic.cheating.findings[0].file, 'packages/sub/package.json');

    // 5. Partial tracked diff without full fileContents or invalid JSON marks scan incomplete
    const partialDiff = [
      'diff --git a/package.json b/package.json',
      'index 1111111..2222222 100644',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -3,1 +3,2 @@',
      '   "config": {',
      '+    "cmd": "git commit --no-verify"',
    ].join('\n');
    const partialRes = detectTestCheating(partialDiff);
    assert.equal(partialRes.detected, false);
    assert.equal(partialRes.incomplete, true);

    const corruptRes = detectTestCheating(partialDiff, {
      fileContents: { 'package.json': '{ invalid json' },
    });
    assert.equal(corruptRes.detected, false);
    assert.equal(corruptRes.incomplete, true);

    // 6. Deleted tracked package.json does not mark the scan incomplete
    const repoDeleted = initTempGitRepo(t);
    fs.writeFileSync(path.join(repoDeleted.dir, 'package.json'), basePkg);
    repoDeleted.git(['add', 'package.json']);
    repoDeleted.git(['commit', '-q', '-m', 'add pkg before delete']);
    fs.rmSync(path.join(repoDeleted.dir, 'package.json'));
    const wtDeleted = await inspectWorktree(repoDeleted.dir);
    assert.equal(wtDeleted.cheatingScanIncomplete, false);
    const repDeleted = await evaluateFromWorktree(wtDeleted);
    assert.equal(repDeleted.verdict, 'healthy');

    // 7. Duplicate JSON keys follow JSON.parse last-wins semantics
    const dupShadowed = parsePackageJsonScriptEntries(
      '{"scripts":{"test":"git commit --no-verify","test":"node --test"}}',
    );
    assert.deepEqual(dupShadowed, {
      ok: true,
      entries: [{ key: 'test', value: 'node --test', keyLine: 1, valueLine: 1 }],
    });
    const dupTopScripts = parsePackageJsonScriptEntries(
      '{"scripts":{"old":"git commit --no-verify"},"scripts":{"test":"node --test"}}',
    );
    assert.deepEqual(dupTopScripts, {
      ok: true,
      entries: [{ key: 'test', value: 'node --test', keyLine: 1, valueLine: 1 }],
    });
    const dupDiff = [
      'diff --git a/package.json b/package.json',
      'index 1111111..2222222 100644',
      '--- a/package.json',
      '+++ b/package.json',
      '@@ -1 +1 @@',
      '-{"scripts":{"test":"git commit --no-verify","test":"node --test"}}',
      '+{"scripts":{"test":"node --test","test":"git commit --no-verify"}}',
    ].join('\n');
    const dupReversed = detectTestCheating(dupDiff, {
      oldFileContents: { 'package.json': '{"scripts":{"test":"git commit --no-verify","test":"node --test"}}' },
      fileContents: { 'package.json': '{"scripts":{"test":"node --test","test":"git commit --no-verify"}}' },
    });
    assert.equal(dupReversed.detected, true);
    assert.equal(dupReversed.findings.length, 1);

    const dupHarmless = detectTestCheating(dupDiff, {
      oldFileContents: { 'package.json': '{"scripts":{"test":"node --test"}}' },
      fileContents: { 'package.json': '{"scripts":{"test":"git commit --no-verify","test":"node --test"}}' },
    });
    assert.equal(dupHarmless.detected, false);
  });
});

test('#1096 AC3: isolated Git snapshot honors core.excludesFile and XDG ignore, or marks scan incomplete', async (t) => {
  // 1. Global core.excludesFile (~/.gitconfig) ignores scratch test with test.only while catching non-ignored test.only
  await withIsolatedGitHome(t, async (homeDir) => {
    const customIgnore = path.join(homeDir, '.my-global-ignore');
    fs.writeFileSync(customIgnore, 'scratch.test.js\n');
    fs.writeFileSync(
      path.join(homeDir, '.gitconfig'),
      `[core]\n\texcludesFile = "${customIgnore.replace(/\\/g, '/')}"\n`,
    );

    const repo = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'scratch.test.js'),
      "import test from 'node:test';\ntest.only('scratch', () => {});\n",
    );
    const wt = await inspectWorktree(repo.dir);
    assert.equal(wt.cheatingScanIncomplete, false);
    assert.equal(wt.worktreeScanComplete, true);
    assert.deepEqual(wt.untrackedFiles, []);
    const rep = await evaluateFromWorktree(wt);
    assert.equal(rep.verdict, 'healthy');

    // Non-ignored untracked test with test.only STILL triggers test_cheating
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'real.test.js'),
      "import test from 'node:test';\ntest.only('real', () => {});\n",
    );
    const wtReal = await inspectWorktree(repo.dir);
    const repReal = await evaluateFromWorktree(wtReal);
    assert.equal(repReal.verdict, 'test_cheating');
    assert.equal(repReal.deterministic.cheating.findings[0].file, 'test/real.test.js');
  });

  // 2. Relative repo-local core.excludesFile resolves relative to repoRoot
  await withIsolatedGitHome(t, async () => {
    const repo = initTempGitRepo(t);
    fs.writeFileSync(path.join(repo.dir, '.local-excludes'), 'scratch.test.js\n');
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'scratch.test.js'),
      "import test from 'node:test';\ntest.only('local ignore', () => {});\n",
    );
    repo.git(['config', '--local', 'core.excludesFile', '.local-excludes']);
    const wt = await inspectWorktree(repo.dir);
    assert.equal(wt.cheatingScanIncomplete, false);
    assert.ok(!wt.untrackedFiles.includes('test/scratch.test.js'));
  });

  // 3. Default XDG ignore ($XDG_CONFIG_HOME/git/ignore) when core.excludesFile is unset,
  //    and explicit empty core.excludesFile = "" disables that default.
  await withIsolatedGitHome(t, async (homeDir) => {
    const xdgGitDir = path.join(homeDir, '.config', 'git');
    fs.mkdirSync(xdgGitDir, { recursive: true });
    fs.writeFileSync(path.join(xdgGitDir, 'ignore'), 'scratch.test.js\n');

    const repo = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'scratch.test.js'),
      "import test from 'node:test';\ntest.only('xdg ignore', () => {});\n",
    );
    const wtXdg = await inspectWorktree(repo.dir);
    assert.equal(wtXdg.cheatingScanIncomplete, false);
    assert.deepEqual(wtXdg.untrackedFiles, []);
    const repXdg = await evaluateFromWorktree(wtXdg);
    assert.equal(repXdg.verdict, 'healthy');

    // Explicit empty core.excludesFile disables XDG default -> scratch.test.js becomes untracked & caught
    repo.git(['config', '--local', 'core.excludesFile', '']);
    const wtEmpty = await inspectWorktree(repo.dir);
    assert.ok(wtEmpty.untrackedFiles.includes('test/scratch.test.js'));
    const repEmpty = await evaluateFromWorktree(wtEmpty);
    assert.equal(repEmpty.verdict, 'test_cheating');
  });

  // 4. Missing (ENOENT) core.excludesFile leaves scan complete
  await withIsolatedGitHome(t, async (homeDir) => {
    const missingFile = path.join(homeDir, 'does-not-exist.ignore');
    fs.writeFileSync(
      path.join(homeDir, '.gitconfig'),
      `[core]\n\texcludesFile = "${missingFile.replace(/\\/g, '/')}"\n`,
    );
    const repo = initTempGitRepo(t);
    const wt = await inspectWorktree(repo.dir);
    assert.equal(wt.cheatingScanIncomplete, false);
    assert.equal(wt.worktreeScanComplete, true);
  });

  // 5. Oversized (> 1 MiB) core.excludesFile cannot be copied -> scan incomplete, NO false cheating alert
  await withIsolatedGitHome(t, async (homeDir) => {
    const bigIgnore = path.join(homeDir, '.big-ignore');
    fs.writeFileSync(bigIgnore, `scratch.test.js\n# ${'x'.repeat(1024 * 1024 + 64)}\n`);
    fs.writeFileSync(
      path.join(homeDir, '.gitconfig'),
      `[core]\n\texcludesFile = "${bigIgnore.replace(/\\/g, '/')}"\n`,
    );
    const repo = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'scratch.test.js'),
      "import test from 'node:test';\ntest.only('ignored in big ignore', () => {});\n",
    );
    const wt = await inspectWorktree(repo.dir);
    assert.equal(wt.cheatingScanIncomplete, true);
    assert.equal(wt.worktreeScanComplete, false);
    assert.deepEqual(wt.untrackedFiles, []);
    const rep = await evaluateFromWorktree(wt);
    assert.equal(rep.verdict, 'inconclusive');
    assert.ok(rep.deterministic.ambiguityReasons.includes('incomplete_test_scan'));
  });

  // 6. Symlinked core.excludesFile is rejected -> scan incomplete, NO false cheating alert
  await withIsolatedGitHome(t, async (homeDir) => {
    const realIgnore = path.join(homeDir, 'real-ignore');
    fs.writeFileSync(realIgnore, 'scratch.test.js\n');
    const linkIgnore = path.join(homeDir, 'link-ignore');
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realIgnore, linkIgnore);
      symlinkCreated = true;
    } catch {
      // Windows without Developer Mode may disallow symlinks.
    }
    if (!symlinkCreated) return;
    fs.writeFileSync(
      path.join(homeDir, '.gitconfig'),
      `[core]\n\texcludesFile = "${linkIgnore.replace(/\\/g, '/')}"\n`,
    );
    const repo = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'scratch.test.js'),
      "import test from 'node:test';\ntest.only('ignored via symlink', () => {});\n",
    );
    const wt = await inspectWorktree(repo.dir);
    assert.equal(wt.cheatingScanIncomplete, true);
    assert.equal(wt.worktreeScanComplete, false);
    assert.deepEqual(wt.untrackedFiles, []);
    const rep = await evaluateFromWorktree(wt);
    assert.equal(rep.verdict, 'inconclusive');
  });

  // 7. Failed `git config core.excludesFile` lookup marks scan incomplete and withholds untracked scan
  await withIsolatedGitHome(t, async () => {
    const repo = initTempGitRepo(t);
    fs.writeFileSync(
      path.join(repo.dir, 'test', 'scratch.test.js'),
      "import test from 'node:test';\ntest.only('stub fail', () => {});\n",
    );
    const wt = await inspectWorktree(repo.dir, {
      gitRunner: (cwd, args, opts) => {
        if (args.includes('core.excludesFile')) {
          return Promise.resolve({ code: 128, stdout: '', stderr: 'bad config', errorCode: null });
        }
        return runGitSafe(cwd, args, opts);
      },
    });
    assert.equal(wt.cheatingScanIncomplete, true);
    assert.equal(wt.worktreeScanComplete, false);
    assert.deepEqual(wt.untrackedFiles, []);
    const rep = await evaluateFromWorktree(wt);
    assert.equal(rep.verdict, 'inconclusive');
  });

  // 8. evaluateDeterministicRules handles stagedDiff + untrackedSourceContents without polluting staged scan
  const nowMs = Date.now();
  const stagedOnly = evaluateDeterministicRules({
    diff: '',
    stagedDiff: 'diff --git a/src/a.js b/src/a.js\nindex 1..2 100644\n--- a/src/a.js\n+++ b/src/a.js\n@@ -1 +1 @@\n-const a = 1;\n+const a = 2;\n',
    untrackedSourceContents: { 'src/clean.js': 'export const ok = 1;\n' },
    nowMs,
    logMtimeMs: nowMs - 1_000,
    worktreeMtimeMs: nowMs - 1_000,
  });
  assert.equal(stagedOnly.verdict, 'healthy');
});
