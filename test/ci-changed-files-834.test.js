import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  classifyChangedFiles,
  evaluateCiChanges,
  formatGithubOutputs,
  isHostileLongPathRelevantPath,
  isValidCommitSha,
  main as runCiChangesCli,
  normalizeChangedPath,
  parseNullDelimitedPaths,
  resolveChangedFilesFromGit,
} from '../scripts/ci-changes.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const ciDocs = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ci.md'), 'utf8').replace(/\r\n/g, '\n');
const windows = process.platform === 'win32';
const bash = windows ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe') : '/bin/bash';

function jobBlock(id, yml = ciYml) {
  const start = yml.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `workflow must define job ${id}`);
  const next = yml.slice(start + 1).search(/\n {2}[a-z0-9-]+:/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

function gitIn(cwd, args) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 'CI Test',
      GIT_AUTHOR_EMAIL: 'ci-test@example.invalid',
      GIT_COMMITTER_NAME: 'CI Test',
      GIT_COMMITTER_EMAIL: 'ci-test@example.invalid',
    },
  }).trim();
}

function initTempRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ci-changes-834-'));
  const noHooksDir = path.join(dir, '.git-no-hooks');
  fs.mkdirSync(noHooksDir, { recursive: true });
  gitIn(dir, ['init', '-b', 'main']);
  gitIn(dir, ['config', 'core.hooksPath', noHooksDir]);
  gitIn(dir, ['config', 'commit.gpgsign', 'false']);
  gitIn(dir, ['config', 'core.autocrlf', 'false']);
  fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'docs', 'images'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'man'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'README.md'), '# base\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'src', 'app.js'), 'export const v = 1;\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'docs', 'ci.md'), '# ci\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'man', 'hm.1'), '.TH HM 1\n', 'utf8');
  gitIn(dir, ['add', '.']);
  gitIn(dir, ['commit', '-m', 'base']);
  const baseSha = gitIn(dir, ['rev-parse', 'HEAD']);
  return { dir, baseSha };
}

test('#834: classifies pure docs, markdown, image, and man/hm.1 diffs as docs_only', () => {
  const cases = [
    ['README.md'],
    ['CHANGELOG.md', 'ROADMAP.md', 'SECURITY.md', 'CONTRIBUTING.md', 'PRIVACY.md'],
    ['docs/ci.md', 'docs/api.md', 'docs/trust-index.md'],
    ['docs/images/screenshot-discover.png', 'docs/images/diagram.svg', 'docs/images/demo.webp'],
    ['man/hm.1'],
    ['README.md', 'docs/ci.md', 'docs/images/shot.png', 'man/hm.1'],
    // Cross-platform Windows path separators normalize cleanly.
    ['docs\\ci.md', 'docs\\images\\screenshot-themes.png', 'man\\hm.1'],
  ];

  for (const files of cases) {
    const res = classifyChangedFiles(files);
    assert.equal(res.docs_only, true, `expected docs_only for ${JSON.stringify(files)}`);
    assert.equal(res.code_or_scripts, false);
    assert.equal(res.hostile_env_relevant, false);
    assert.equal(res.hostile_long_path_relevant, false);
    assert.equal(res.workflows, false);
    assert.equal(res.fail_closed, false);
  }
});

test('#834: mixed docs+code, package.json, workflows, runtime, packaging, and tests require full checks', () => {
  const fullChecksCases = [
    { files: ['README.md', 'src/api.js'], workflows: false },
    { files: ['docs/ci.md', 'bin/hm.js'], workflows: false },
    { files: ['man/hm.1', 'test/hm.test.js'], workflows: false },
    { files: ['package.json'], workflows: false },
    { files: ['package-lock.json'], workflows: false },
    { files: ['catalog/registry.json'], workflows: false },
    { files: ['packaging/winget/README.md'], workflows: false },
    { files: ['packaging/homebrew/harness-mgr.rb'], workflows: false },
    { files: ['packaging/winget/manifests/LittleDogInds.HarnessManager.installer.yaml'], workflows: false },
    { files: ['scripts/install.sh'], workflows: false },
    { files: ['scripts/install.ps1'], workflows: false },
    { files: ['scripts/hostile-env-run.mjs'], workflows: false },
    { files: ['scripts/lib/hostile-env.mjs'], workflows: false },
    { files: ['scripts/cli-matrix.mjs'], workflows: false },
    { files: ['scripts/e2e-mcp-smoke.mjs'], workflows: false },
    { files: ['scripts/prepublish-e2e.mjs'], workflows: false },
    { files: ['scripts/new-unlisted-script.mjs'], workflows: false },
    { files: ['.github/workflows/ci.yml'], workflows: true },
    { files: ['docs/ci.md', '.github/workflows/hostile-env.yml'], workflows: true },
    { files: ['.github\\workflows\\ci.yml'], workflows: true },
  ];

  for (const { files, workflows } of fullChecksCases) {
    const res = classifyChangedFiles(files);
    assert.equal(res.docs_only, false, `must not be docs_only: ${JSON.stringify(files)}`);
    assert.equal(res.code_or_scripts, true, `must be code_or_scripts: ${JSON.stringify(files)}`);
    assert.equal(res.hostile_env_relevant, true, `must be hostile_env_relevant: ${JSON.stringify(files)}`);
    assert.equal(res.workflows, workflows, `workflows mismatch: ${JSON.stringify(files)}`);
  }
});

test('#834: allowlisted static configs, types, and non-runtime scripts run runtime suites without hostile-env', () => {
  const cases = [
    ['scripts/lint.mjs'],
    ['scripts/typecheck.mjs', 'jsconfig.typecheck.json'],
    ['scripts/ci-changes.mjs', 'docs/ci.md'],
    ['scripts/ci-yield-draft-runs.mjs', 'docs/ci.md'],
    ['types/api.d.ts', 'docs/api.md'],
    ['.oxlintrc.json', '.size-ratchet.json'],
    ['.github/CODEOWNERS', '.github/PULL_REQUEST_TEMPLATE.md'],
    ['.github/ISSUE_TEMPLATE/bug_report.yml'],
  ];

  for (const files of cases) {
    const res = classifyChangedFiles(files);
    assert.equal(res.docs_only, false, `must run runtime suites: ${JSON.stringify(files)}`);
    assert.equal(res.code_or_scripts, true);
    assert.equal(res.hostile_env_relevant, false, `may skip hostile-env: ${JSON.stringify(files)}`);
    assert.equal(res.hostile_long_path_relevant, false, `may skip long-path hostile-env: ${JSON.stringify(files)}`);
    assert.equal(res.workflows, false);
    assert.equal(res.fail_closed, false);
  }

  // .github/actionlint.yaml sets workflows=true (so actionlint/zizmor run in security-lint) without hostile-env.
  const actionlintCfg = classifyChangedFiles(['.github/actionlint.yaml']);
  assert.equal(actionlintCfg.docs_only, false);
  assert.equal(actionlintCfg.code_or_scripts, true);
  assert.equal(actionlintCfg.hostile_env_relevant, false);
  assert.equal(actionlintCfg.hostile_long_path_relevant, false);
  assert.equal(actionlintCfg.workflows, true);
  assert.equal(actionlintCfg.fail_closed, false);
});

test('#1087: hostile_long_path_relevant scopes Windows long-path leg to path, FS, backup, symlink, Windows-path, and hostile-env changes', () => {
  const longPathCases = [
    ['src/fs-safe.js'],
    ['src/backup.js'],
    ['src/backup-restore-path.js'],
    ['src/auto-backup.js'],
    ['src/atomic-stage.js'],
    ['src/cache-prune.js'],
    ['src/discover.js'],
    ['src/file-lock.js'],
    ['src/physical-dir.js'],
    ['src/platform.js'],
    ['src/self-update.js'],
    ['src/self-update/apply-npm.js'],
    ['src/dotfiles.js'],
    ['src/skill-roots.js'],
    ['src/doctor/dangling-links.js'],
    ['src/ecosystem/skill-link-context.js'],
    ['src/node-win-paths.js'],
    ['src/windows-file-operation.js'],
    ['src/win-system-exe.js'],
    ['src/doctor/fixers/mcp-windows-toml.js'],
    ['src/tui/path-resolve.js'],
    ['scripts/hostile-env-run.mjs'],
    ['scripts/lib/hostile-env.mjs'],
    ['scripts/install.ps1'],
    ['packaging/winget/manifests/LittleDogInds.HarnessManager.installer.yaml'],
    ['.github/workflows/hostile-env.yml'],
    ['.github/workflows/ci.yml'],
    ['test/hostile-env-652.test.js'],
    ['test/backup-restore.test.js'],
    ['test/fs-safe.test.js'],
  ];

  for (const files of longPathCases) {
    const res = classifyChangedFiles(files);
    assert.equal(res.hostile_env_relevant, true, `expected hostile_env_relevant for ${JSON.stringify(files)}`);
    assert.equal(res.hostile_long_path_relevant, true, `expected hostile_long_path_relevant for ${JSON.stringify(files)}`);
    assert.equal(isHostileLongPathRelevantPath(files[0]), true, files[0]);
  }

  const nonLongPathCases = [
    ['src/tui/render.js'],
    ['src/themes.js'],
    ['src/ansi.js'],
    ['src/text.js'],
    ['src/cli/plain.js'],
    ['src/diff-window.js'],
    ['src/advisor.js'],
    ['catalog/registry.json'],
    ['.github/workflows/refresh-registry.yml'],
    ['test/tui-render.test.js'],
  ];

  for (const files of nonLongPathCases) {
    const res = classifyChangedFiles(files);
    assert.equal(res.hostile_env_relevant, true, `expected hostile_env_relevant for ${JSON.stringify(files)}`);
    assert.equal(res.hostile_long_path_relevant, false, `must not trigger long-path for ${JSON.stringify(files)}`);
    assert.equal(isHostileLongPathRelevantPath(files[0]), false, files[0]);
  }
});

test('#834: fails closed on empty lists, unrecognized files, code inside docs/man, and malformed paths', () => {
  const failClosedCases = [
    [],
    ['LICENSE'],
    ['Dockerfile'],
    ['random/unrecognized.txt'],
    ['.githooks/pre-commit'],
    ['.github/tools/static-analysis/package.json'],
    ['docs/helper.mjs'],
    ['man/evil.sh'],
    ['../README.md'],
    ['/etc/passwd'],
    ['docs//ci.md'],
    ['docs/'],
    ['README.md\ninjected'],
    [''],
  ];

  for (const files of failClosedCases) {
    const res = classifyChangedFiles(files);
    assert.equal(res.docs_only, false, `must fail closed: ${JSON.stringify(files)}`);
    assert.equal(res.code_or_scripts, true);
    assert.equal(res.hostile_env_relevant, true);
    assert.equal(res.hostile_long_path_relevant, true);
    assert.equal(res.fail_closed, true, `expected fail_closed=true for ${JSON.stringify(files)}`);
  }
});

test('#834: validates commit SHAs, path normalization, null-delimited diff parsing, and safe GITHUB_OUTPUT formatting', () => {
  assert.equal(isValidCommitSha('a'.repeat(40)), true);
  assert.equal(isValidCommitSha('0123456789abcdef'.repeat(4)), true);
  assert.equal(isValidCommitSha('0'.repeat(40)), false);
  assert.equal(isValidCommitSha('short'), false);
  assert.equal(isValidCommitSha('--output=/tmp/x'), false);

  assert.equal(normalizeChangedPath('./docs\\ci.md'), 'docs/ci.md');
  assert.equal(normalizeChangedPath('docs/../src/api.js'), null);
  assert.equal(normalizeChangedPath('docs/file\0.md'), null);

  assert.deepEqual(parseNullDelimitedPaths(''), { ok: true, files: [] });
  assert.deepEqual(parseNullDelimitedPaths('docs/b.md\0README.md\0docs/b.md\0'), {
    ok: true,
    files: ['README.md', 'docs/b.md'],
  });
  assert.equal(parseNullDelimitedPaths('README.md\0\0docs/ci.md\0').ok, false);

  const formatted = formatGithubOutputs({
    docs_only: true,
    code_or_scripts: false,
    hostile_env_relevant: false,
    hostile_long_path_relevant: false,
    workflows: false,
    fail_closed: false,
    reason: 'docs-only\ndocs_only=false\r\ninjected',
    file_count: 1,
    unrecognized: [],
  });
  const lines = formatted.trimEnd().split('\n');
  assert.equal(lines.length, 7);
  assert.equal(lines[0], 'docs_only=true');
  assert.equal(lines[3], 'hostile_long_path_relevant=false');
  assert.equal(lines[6], 'reason=docs-only docs_only=false injected');
});

test('#834: git integration handles PR merge commits, renames (--no-renames), Unicode paths, and merge_group diffs', () => {
  const { dir, baseSha } = initTempRepo();
  try {
    // 1. Docs-only PR merge commit (including spaces & Unicode filename)
    gitIn(dir, ['checkout', '-b', 'pr-docs']);
    fs.writeFileSync(path.join(dir, 'docs', 'café guide.md'), '# hello\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'man', 'hm.1'), '.TH HM 1 "updated"\n', 'utf8');
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-m', 'docs update']);
    gitIn(dir, ['checkout', 'main']);
    gitIn(dir, ['merge', '--no-ff', 'pr-docs', '-m', 'merge pr-docs']);

    const prDocs = evaluateCiChanges({ eventName: 'pull_request', cwd: dir, prBaseSha: baseSha });
    assert.equal(prDocs.docs_only, true);
    assert.equal(prDocs.code_or_scripts, false);
    assert.equal(prDocs.hostile_env_relevant, false);
    assert.equal(prDocs.file_count, 2);

    // 2. Rename from src/app.js -> docs/app.md MUST NOT bypass runtime checks (--no-renames)
    gitIn(dir, ['checkout', '-B', 'main', baseSha]);
    gitIn(dir, ['checkout', '-b', 'pr-rename']);
    gitIn(dir, ['mv', 'src/app.js', 'docs/app.md']);
    gitIn(dir, ['commit', '-m', 'rename code to docs']);
    gitIn(dir, ['checkout', 'main']);
    gitIn(dir, ['merge', '--no-ff', 'pr-rename', '-m', 'merge pr-rename']);

    const prRename = evaluateCiChanges({ eventName: 'pull_request', cwd: dir, prBaseSha: baseSha });
    assert.equal(prRename.docs_only, false, 'renaming src/app.js into docs/ must still trigger full checks');
    assert.equal(prRename.code_or_scripts, true);
    assert.equal(prRename.hostile_env_relevant, true);

    // 3. merge_group with valid ancestor base_sha on docs-only commit
    gitIn(dir, ['checkout', '-B', 'mg-docs', baseSha]);
    fs.writeFileSync(path.join(dir, 'README.md'), '# updated readme\n', 'utf8');
    gitIn(dir, ['add', 'README.md']);
    gitIn(dir, ['commit', '-m', 'mg docs']);
    const mgDocs = evaluateCiChanges({ eventName: 'merge_group', cwd: dir, mgBaseSha: baseSha });
    assert.equal(mgDocs.docs_only, true);
    assert.equal(mgDocs.hostile_env_relevant, false);

    // 4. merge_group fail-closed when base_sha is missing, nonexistent, or not an ancestor of HEAD
    for (const badBase of ['', '0'.repeat(40), 'f'.repeat(40)]) {
      const res = evaluateCiChanges({ eventName: 'merge_group', cwd: dir, mgBaseSha: badBase });
      assert.equal(res.docs_only, false);
      assert.equal(res.code_or_scripts, true);
      assert.equal(res.hostile_env_relevant, true);
      assert.equal(res.fail_closed, true);
    }

    // Create an unrelated commit that is NOT an ancestor of current HEAD
    gitIn(dir, ['checkout', '-b', 'diverged', baseSha]);
    fs.writeFileSync(path.join(dir, 'docs', 'other.md'), 'other\n', 'utf8');
    gitIn(dir, ['add', '.']);
    gitIn(dir, ['commit', '-m', 'diverged']);
    const divergedSha = gitIn(dir, ['rev-parse', 'HEAD']);
    gitIn(dir, ['checkout', 'mg-docs']);

    const nonAncestor = evaluateCiChanges({ eventName: 'merge_group', cwd: dir, mgBaseSha: divergedSha });
    assert.equal(nonAncestor.fail_closed, true);
    assert.equal(nonAncestor.docs_only, false);
    assert.equal(nonAncestor.hostile_env_relevant, true);
    assert.match(nonAncestor.reason, /not an ancestor/);

    // 5. push and workflow_dispatch NEVER fast-path
    for (const eventName of ['push', 'workflow_dispatch']) {
      const res = evaluateCiChanges({ eventName, cwd: dir, prBaseSha: baseSha, mgBaseSha: baseSha });
      assert.equal(res.docs_only, false);
      assert.equal(res.code_or_scripts, true);
      assert.equal(res.hostile_env_relevant, true);
      assert.equal(res.hostile_long_path_relevant, true);
      assert.equal(res.fail_closed, false);
    }

    // 6. Unknown event fails closed
    const unknown = evaluateCiChanges({ eventName: 'schedule', cwd: dir });
    assert.equal(unknown.fail_closed, true);
    assert.equal(unknown.docs_only, false);
    assert.equal(unknown.hostile_env_relevant, true);
    assert.equal(unknown.hostile_long_path_relevant, true);

    // 7. CLI writes GITHUB_OUTPUT cleanly
    const ghOut = path.join(dir, 'github_output.txt');
    fs.writeFileSync(ghOut, '', 'utf8');
    const code = runCiChangesCli(['--cwd', dir], {
      EVENT_NAME: 'merge_group',
      MG_BASE_SHA: baseSha,
      GITHUB_OUTPUT: ghOut,
    });
    assert.equal(code, 0);
    const written = fs.readFileSync(ghOut, 'utf8');
    assert.ok(written.includes('docs_only=true\n'));
    assert.ok(written.includes('code_or_scripts=false\n'));
    assert.ok(written.includes('hostile_env_relevant=false\n'));
    assert.ok(written.includes('hostile_long_path_relevant=false\n'));
    assert.ok(written.includes('workflows=false\n'));
  } finally {
    rmTemp(dir);
  }
});

test('#834: resolveChangedFilesFromGit fails closed when git runner returns an error', () => {
  const failingGit = () => ({ ok: false, stdout: '', error: 'git failed' });
  const res = resolveChangedFilesFromGit({
    eventName: 'merge_group',
    mgBaseSha: 'a'.repeat(40),
    gitRunner: failingGit,
  });
  assert.equal(res.ok, false);
  assert.deepEqual(res.files, []);
});

test('#834: ci.yml has no top-level paths filter, defines internal changes job, and runs docs/man/trust checks in static-analysis', () => {
  const onBlock = ciYml.slice(ciYml.indexOf('\non:\n'), ciYml.indexOf('\npermissions:\n'));
  assert.doesNotMatch(onBlock, /\bpaths(?:-ignore)?:/, 'ci.yml must never use top-level paths filters');

  const changes = jobBlock('changes');
  assert.ok(changes.includes('persist-credentials: false'));
  for (const key of ['docs_only', 'code_or_scripts', 'hostile_env_relevant', 'hostile_long_path_relevant', 'workflows']) {
    assert.ok(changes.includes(`${key}: \${{ steps.classify.outputs.${key} }}`), `changes must expose ${key}`);
  }
  assert.ok(changes.includes('run: node scripts/ci-changes.mjs'));

  const staticAnalysis = jobBlock('static-analysis');
  assert.doesNotMatch(staticAnalysis, /\n {4}if:/, 'static-analysis must always run');
  assert.ok(staticAnalysis.includes('run: npm run lint'));
  assert.ok(staticAnalysis.includes('run: npm run typecheck'));
  assert.ok(staticAnalysis.includes('run: npm run docs:check'));

  const docsCheckSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'docs-check.mjs'), 'utf8');
  for (const required of [
    'scripts/generate-api-types.mjs',
    'scripts/generate-api-docs.mjs',
    'scripts/generate-trust-index.mjs',
    'scripts/generate-man.mjs',
    'scripts/capture-screenshot.mjs',
    'checkConfigSurfaceParity',
    'checkNarrativeDocFreshness',
    'test/docs-structure.test.js',
    'test/docs-commands-validation.test.js',
    'test/ci-docs-sync-467.test.js',
    'test/mcp-docs-sync.test.js',
    'test/docs-env-vars-835.test.js',
    'test/docs-freshness-835.test.js',
    'test/docs-tui-keybindings-835.test.js',
    'test/docs-parity-1188.test.js',
  ]) {
    assert.ok(docsCheckSrc.includes(required), `scripts/docs-check.mjs must include ${required}`);
  }
});

test('#1289: changes reuses Node >=22 and keeps a cold-install fallback before classification', (t) => {
  const changes = jobBlock('changes');
  assert.match(changes, /^    timeout-minutes: 15$/m);
  const probe = changes.match(/id: runner-node\n        shell: bash\n        run: \|\n((?:          .*\n)+)/);
  assert.ok(probe);
  const setup = changes.slice(probe.index + probe[0].length, changes.indexOf('id: classify'));
  assert.match(setup, /if: steps\.runner-node\.outputs\.usable != 'true'\n        uses: actions\/setup-node@/);
  assert.match(setup, /node-version: '26'/);

  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ci-node-'));
  t.after(() => rmTemp(cwd));
  const output = path.join(cwd, 'output');
  for (const [version, expected] of [['v22.0.0', 'usable=true'], ['v21.7.3', ''], ['v20.19.0', ''], ['', '']]) {
    fs.writeFileSync(output, '');
    const run = spawnSync(bash, ['--noprofile', '--norc', '-eo', 'pipefail'], {
      cwd,
      input: `node() { [[ "$1" == --version && -n "$VERSION" ]] || return 127; echo "$VERSION"; }\n${probe[1]}`,
      env: { ...process.env, VERSION: version, GITHUB_OUTPUT: 'output' },
      encoding: 'utf8', timeout: windows ? 30_000 : 5_000,
    });
    assert.equal(run.status, 0, run.stderr);
    assert.equal(fs.readFileSync(output, 'utf8').trim(), expected, version || 'missing node');
  }
});

test('#1288: main pushes use standard runners and shallow checkouts without losing PR or merge group history', () => {
  for (const [id, depth] of [['changes', 0], ['static-analysis', 2]]) {
    const job = jobBlock(id);
    assert.ok(job.split('\n').includes("    runs-on: ${{ github.event_name == 'push' && 'ubuntu-latest' || 'ubuntu-slim' }}"), id);
    const checkout = job.split('\n      - name: ').find(step => step.includes('uses: actions/checkout@'));
    assert.ok(checkout, id);
    assert.ok(checkout.split('\n').includes(`          fetch-depth: \${{ github.event_name == 'push' && 1 || ${depth} }}`), id);
    assert.doesNotMatch(checkout, /continue-on-error|^ {8}if:/m);
    assert.doesNotMatch(job, /^ {4}(?:continue-on-error|if):/m);
  }
  const installer = jobBlock('static-analysis').split('\n      - name: ').find(step => step.includes('id: installer'));
  assert.ok(installer?.includes("        if: github.event_name == 'pull_request'\n"));
  assert.ok(installer.includes('git diff --quiet HEAD^1 HEAD'));
});

test('#834, #1288: CI Gate enforces fast-path, hostile-env, fail-closed, and output-validation policies in bash', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');

  const block = jobBlock('ci-gate');
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const baseEnv = windows ? { SystemRoot: process.env.SystemRoot } : {};
  const knownResultKeys = new Set();
  for (const [, key] of block.matchAll(/^ {10}(RESULT_[A-Z0-9_]+):/gm)) {
    baseEnv[key] = 'success';
    knownResultKeys.add(key);
  }
  assert.ok(knownResultKeys.size > 0, 'ci-gate must define RESULT_* env vars');
  assert.ok(knownResultKeys.has('RESULT_FUZZ_MONKEY_LIFECYCLE'), 'ci-gate must define RESULT_FUZZ_MONKEY_LIFECYCLE');

  const runGate = (overrides = {}) => {
    for (const key of Object.keys(overrides)) {
      if (key.startsWith('RESULT_') && !knownResultKeys.has(key)) {
        throw new Error(`Unknown RESULT_* override key: ${key}`);
      }
    }
    const run = spawnSync(bash, ['--noprofile', '--norc'], {
      input: script,
      encoding: 'utf8',
      shell: false,
      // A cold Git Bash start can exceed five seconds on a loaded Windows shard.
      timeout: windows ? 30_000 : 5_000,
      env: {
        ...baseEnv,
        INSTALLER_CHANGED: 'true',
        DOCS_ONLY: 'false',
        HOSTILE_ENV_RELEVANT: 'true',
        HOSTILE_LONG_PATH_RELEVANT: 'true',
        ...overrides,
      },
    });
    assert.ifError(run.error);
    return run;
  };

  // 0. Guard: unknown RESULT_* override keys must throw so future renames cannot silently become no-ops (#990)
  assert.throws(
    () => runGate({ EVENT_NAME: 'pull_request', RESULT_CHAOS_LIFECYCLE: 'skipped' }),
    /Unknown RESULT_\* override key: RESULT_CHAOS_LIFECYCLE/
  );
  assert.throws(
    () => runGate({ EVENT_NAME: 'pull_request', RESULT_NONEXISTENT_JOB: 'skipped' }),
    /Unknown RESULT_\* override key: RESULT_NONEXISTENT_JOB/
  );

  // 1. Docs-only PR: heavy suites + fuzz-monkey-lifecycle + hostile-env skipped -> PASS
  for (const event of ['pull_request', 'merge_group']) {
    const pass = runGate({
      EVENT_NAME: event,
      DOCS_ONLY: 'true',
      HOSTILE_ENV_RELEVANT: 'false',
      HOSTILE_LONG_PATH_RELEVANT: 'false',
      RESULT_TEST: 'skipped',
      RESULT_TEST_MACOS: 'skipped',
      RESULT_TEST_WINDOWS: 'skipped',
      RESULT_FUZZ_MONKEY_LIFECYCLE: 'skipped',
      RESULT_HOSTILE_ENV: 'skipped',
    });
    assert.equal(pass.status, 0, `${event} docs-only should pass: ${pass.stdout}${pass.stderr}`);
    assert.ok(
      pass.stdout.includes(`fuzz-monkey-lifecycle: skipped (permitted on ${event})`),
      `${event} docs-only must exercise skipping fuzz-monkey-lifecycle: ${pass.stdout}`
    );

    // changes, static-analysis, or security-lint skipped/failed MUST fail even on docs-only
    for (const mustPassKey of ['RESULT_CHANGES', 'RESULT_STATIC_ANALYSIS', 'RESULT_SECURITY_LINT']) {
      for (const bad of ['skipped', 'failure', 'cancelled']) {
        const fail = runGate({
          EVENT_NAME: event,
          DOCS_ONLY: 'true',
          HOSTILE_ENV_RELEVANT: 'false',
          HOSTILE_LONG_PATH_RELEVANT: 'false',
          RESULT_TEST: 'skipped',
          RESULT_TEST_MACOS: 'skipped',
          RESULT_TEST_WINDOWS: 'skipped',
          RESULT_FUZZ_MONKEY_LIFECYCLE: 'skipped',
          RESULT_HOSTILE_ENV: 'skipped',
          [mustPassKey]: bad,
        });
        assert.equal(fail.status, 1, `${event} ${mustPassKey}=${bad} must fail`);
      }
    }

    // fuzz-monkey-lifecycle failure/cancelled MUST fail even on docs-only
    for (const bad of ['failure', 'cancelled']) {
      const fuzzBad = runGate({
        EVENT_NAME: event,
        DOCS_ONLY: 'true',
        HOSTILE_ENV_RELEVANT: 'false',
        HOSTILE_LONG_PATH_RELEVANT: 'false',
        RESULT_FUZZ_MONKEY_LIFECYCLE: bad,
      });
      assert.equal(fuzzBad.status, 1, `${event} docs-only RESULT_FUZZ_MONKEY_LIFECYCLE=${bad} must fail`);
    }
  }

  // 2. Non-hostile tooling PR: hostile-env skipped -> PASS; skipping test or fuzz-monkey-lifecycle -> FAIL
  const nonHostilePass = runGate({
    EVENT_NAME: 'pull_request',
    DOCS_ONLY: 'false',
    HOSTILE_ENV_RELEVANT: 'false',
    HOSTILE_LONG_PATH_RELEVANT: 'false',
    RESULT_HOSTILE_ENV: 'skipped',
  });
  assert.equal(nonHostilePass.status, 0, nonHostilePass.stdout);

  const nonHostileSkipTest = runGate({
    EVENT_NAME: 'pull_request',
    DOCS_ONLY: 'false',
    HOSTILE_ENV_RELEVANT: 'false',
    HOSTILE_LONG_PATH_RELEVANT: 'false',
    RESULT_TEST: 'skipped',
    RESULT_HOSTILE_ENV: 'skipped',
  });
  assert.equal(nonHostileSkipTest.status, 1);

  const nonHostileSkipFuzz = runGate({
    EVENT_NAME: 'pull_request',
    DOCS_ONLY: 'false',
    HOSTILE_ENV_RELEVANT: 'false',
    HOSTILE_LONG_PATH_RELEVANT: 'false',
    RESULT_FUZZ_MONKEY_LIFECYCLE: 'skipped',
    RESULT_HOSTILE_ENV: 'skipped',
  });
  assert.equal(nonHostileSkipFuzz.status, 1);
  assert.ok(nonHostileSkipFuzz.stdout.includes('::error::fuzz-monkey-lifecycle: skipped'));

  // 3. Code/hostile-relevant PR: skipping hostile-env MUST FAIL
  const hostileSkippedOnCode = runGate({
    EVENT_NAME: 'pull_request',
    DOCS_ONLY: 'false',
    HOSTILE_ENV_RELEVANT: 'true',
    HOSTILE_LONG_PATH_RELEVANT: 'false',
    RESULT_HOSTILE_ENV: 'skipped',
  });
  assert.equal(hostileSkippedOnCode.status, 1);

  // 4. push / workflow_dispatch MUST reject fast-path skips and inconsistent outputs
  for (const event of ['push', 'workflow_dispatch']) {
    assert.equal(runGate({ EVENT_NAME: event, DOCS_ONLY: 'true', HOSTILE_ENV_RELEVANT: 'false', HOSTILE_LONG_PATH_RELEVANT: 'false' }).status, 1);
    assert.equal(runGate({ EVENT_NAME: event, DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'false', HOSTILE_LONG_PATH_RELEVANT: 'false' }).status, 1);
    assert.equal(runGate({ EVENT_NAME: event, DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'true', HOSTILE_LONG_PATH_RELEVANT: 'false' }).status, 1);
    assert.equal(runGate({ EVENT_NAME: event, DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'true', HOSTILE_LONG_PATH_RELEVANT: 'true' }).status, 0);
  }

  // Run 50377429156 lost both checkouts. Neither job may fail silently on a push.
  const push = { EVENT_NAME: 'push', RESULT_TEST_MACOS: 'skipped', RESULT_HOSTILE_ENV: 'skipped' };
  const failed = runGate({
    ...push, RESULT_CHANGES: 'failure', RESULT_STATIC_ANALYSIS: 'failure',
    DOCS_ONLY: '', HOSTILE_ENV_RELEVANT: '', HOSTILE_LONG_PATH_RELEVANT: '',
    RESULT_SECURITY_LINT: 'skipped', RESULT_TEST: 'skipped', RESULT_TEST_WINDOWS: 'skipped',
    RESULT_FUZZ_MONKEY_LIFECYCLE: 'skipped', RESULT_UX_INVARIANTS: 'skipped', RESULT_INSTALLER: 'skipped',
  });
  assert.equal(failed.status, 1);
  assert.match(failed.stdout, /::error::changes: failure/);
  assert.match(failed.stdout, /::error::static-analysis: failure/);

  // A depth-one push has no local parent. Feed actual classifier outputs into the gate.
  const result = evaluateCiChanges({ eventName: 'push', gitRunner: () => assert.fail('push must not need git history') });
  const outputs = Object.fromEntries(['docs_only', 'hostile_env_relevant', 'hostile_long_path_relevant']
    .map(key => [key.toUpperCase(), String(result[key])]));
  assert.equal(result.fail_closed, false);
  const recovered = runGate({ ...push, ...outputs });
  assert.equal(recovered.status, 0, recovered.stdout + recovered.stderr);
  for (const key of ['RESULT_CHANGES', 'RESULT_STATIC_ANALYSIS']) {
    assert.equal(runGate({ ...push, ...outputs, [key]: 'failure' }).status, 1, key);
  }

  // 5. Invalid or inconsistent classifier outputs MUST FAIL
  assert.equal(runGate({ EVENT_NAME: 'pull_request', DOCS_ONLY: '', HOSTILE_ENV_RELEVANT: 'false', HOSTILE_LONG_PATH_RELEVANT: 'false' }).status, 1);
  assert.equal(runGate({ EVENT_NAME: 'pull_request', DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: '', HOSTILE_LONG_PATH_RELEVANT: 'false' }).status, 1);
  assert.equal(runGate({ EVENT_NAME: 'pull_request', DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'true', HOSTILE_LONG_PATH_RELEVANT: '' }).status, 1);
  assert.equal(runGate({ EVENT_NAME: 'pull_request', DOCS_ONLY: 'true', HOSTILE_ENV_RELEVANT: 'true', HOSTILE_LONG_PATH_RELEVANT: 'false' }).status, 1);
  assert.equal(runGate({ EVENT_NAME: 'pull_request', DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'false', HOSTILE_LONG_PATH_RELEVANT: 'true' }).status, 1);
});

test('#834: docs/ci.md documents the changed-files fast-path, buckets, fail-closed policy, and hostile-env policy', () => {
  assert.match(ciDocs, /^## Changed-files fast-path$/m);
  for (const token of [
    '`changes`',
    '`scripts/ci-changes.mjs`',
    '`docs_only`',
    '`code_or_scripts`',
    '`hostile_env_relevant`',
    '`hostile_long_path_relevant`',
    '`workflows`',
    '`man/hm.1`',
    'fail-closed',
  ]) {
    assert.ok(ciDocs.toLowerCase().includes(token.toLowerCase()), `docs/ci.md must document ${token}`);
  }
});
