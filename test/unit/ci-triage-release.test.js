import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync, execFileSync, spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { classifyNodeManager } from '../../src/node-runtime.js';
import fs, { readFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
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
} from '../../scripts/ci-changes.mjs';
import { rmTemp } from '../helpers/rm-temp.js';
import http from 'node:http';
import {
  isReleaseBranchRef,
  isValidRepo,
  isValidWorkflow,
  normalizeApiBase,
  parsePositiveInt,
  parseStatuses,
  selectDraftRunsToCancel,
  yieldDraftCiRuns,
} from '../../scripts/ci-yield-draft-runs.mjs';
import {
  CATEGORIES,
  JEV_MODEL,
  JEV_URL,
  MAX_JOBS,
  askJev,
  buildExcerpt,
  buildJevRequest,
  classifyByRules,
  computeEpisodeId,
  formatSummary,
  jevCategory,
  normalizeLog,
  parseJevResponse,
} from '../../scripts/lib/ci-triage-core.mjs';
import { fetchLog, latestMainFailures, main, parseTriageArgs, triageRun } from '../../scripts/ci-failure-triage.mjs';

describe('arm64-release-gate-725', () => {
const checker = fileURLToPath(new URL('../../scripts/lib/arm64-release-checks.mjs', import.meta.url));
const home = '/qa/home';
const tarball = home + '/.local/share/node-v26.15.0-linux-arm64/bin/node';
const classify = (file, platform = 'linux', real = file) =>
  classifyNodeManager(file, { platform, homedir: home, env: {}, realpathSync: () => real, existsSync: () => false }).id;

test('#1397 ARM64 release gate pins the Node 26 archive for Linux and WSL', () => {
  const script = readFileSync(new URL('../../scripts/arm64-release-gate.sh', import.meta.url), 'utf8');
  const dist = script.match(/^dist=(node-v(26\.\d+\.\d+)-linux-arm64)$/m);
  assert.ok(dist);
  assert.ok(script.includes(`https://nodejs.org/dist/v${dist[2]}/$dist.tar.xz`));
  assert.match(script, /'[0-9a-f]{64}  node\.tar\.xz' \| sha256sum --check --status/);
});

test('#725 Linux and WSL recognize the standalone Node tarball under the active home, including a symlink to it', () => {
  assert.equal(classify(tarball), 'tarball');
  assert.equal(classify('/qa/link', 'linux', tarball), 'tarball');
  for (const file of [
    tarball.replace('26.15.0', '26x15x0'),
    tarball.replace('/bin/node', '/wrapper/bin/node'),
    tarball + '-wrapper',
  ]) assert.equal(classify(file), 'unknown');
  assert.equal(classify(tarball, 'linux', '/qa/other-node'), 'unknown');
  assert.equal(classify(tarball, 'win32'), 'unknown');
});

function check(stage, report, pass) {
  const result = spawnSync(process.execPath, [checker, stage], {
    input: typeof report === 'string' ? report : JSON.stringify(report),
    encoding: 'utf8', shell: false, timeout: 10000,
  });
  assert.ifError(result.error);
  assert.equal(result.status, pass ? 0 : 1);
  assert.ok(!result.stderr.includes('PRIVATE-FIXTURE'));
}

test('#725 report checks reject missing, malformed or incorrect Node reports', () => {
  const runtime = { execPath: process.execPath, manager: { id: 'tarball' } };
  check('status', { harnesses: [], nodeRuntime: runtime }, true);
  check('doctor', { items: [], nodeRuntime: runtime }, true);
  check('doctor', { items: [], nodeRuntime: { ...runtime, manager: { id: 'unknown' } } }, false);
  check('doctor', { items: [], nodeRuntime: { ...runtime, manager: { id: 'official' } } }, false);
  check('status', { harnesses: [], nodeRuntime: { ...runtime, execPath: '/PRIVATE-FIXTURE' } }, false);
  check('doctor', 'PRIVATE-FIXTURE', false);
});

test('#725 install and isolation checks reject fallback routes and leaked host gh', () => {
  const apt = { ok: true, id: 'util-gh', command: 'apt-get install -y gh' };
  check('install', apt, true);
  check('install', { ...apt, command: 'go install' }, false);
  check('install', { ...apt, installedPrerequisites: ['util-go'] }, false);
  check('install', { ...apt, ok: false }, false);
  const visible = { utilities: [{ id: 'util-gh', installed: true }] };
  check('installed', visible, true);
  check('installed', { utilities: [] }, false);
  check('isolated', visible, false);
  check('isolated', { utilities: [] }, true);
});
});

describe('ci-ai-triage-744', () => {
const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workflow = read('../../.github/workflows/ai-triage.yml');
const codeowners = read('../../.github/CODEOWNERS');

test('AI triage listens for opened issues, new comments, scheduled 3h sweep, and optional dispatch input', () => {
  const triggers = workflow.split('\non:\n')[1].split('\npermissions:')[0].replace(/ +#.*$/gm, '');
  assert.match(triggers, /^ {2}issues:\n {4}types: \[opened\]$/m);
  assert.match(triggers, /^ {2}issue_comment:\n {4}types: \[created\]$/m);
  assert.match(triggers, /^ {2}schedule:\n+\s*- cron: '11 \*\/3 \* \* \*'$/m);
  assert.match(
    triggers,
    /^ {2}workflow_dispatch:\n {4}inputs:\n {6}issue_number:\n {8}description: [^\n]+\n {8}type: string\n {8}required: false\n {8}default: ''$/m
  );
});

test('AI triage gates webhooks on the triggering author and excludes PRs and unrelated comments', () => {
  const maintainer = codeowners.match(/^\* @([\w-]+)$/m)[1];
  const author = (resource) => {
    const subject = `github.event.${resource}`;
    const trusted = `(${subject}.user.login == '${maintainer}' && ${subject}.user.id == 42082417)`;
    return `(${subject}.author_association == 'OWNER' || ${subject}.author_association == 'MEMBER' || ${trusted})`;
  };
  const opened = `(github.event_name == 'issues' && ${author('issue')})`;
  const command = "(github.event.comment.body == '/triage' || startsWith(github.event.comment.body, '/triage '))";
  const comment = `(github.event_name == 'issue_comment' && ${author('comment')} && ${command})`;
  const dispatch = "(github.event_name == 'workflow_dispatch' && inputs.issue_number != '')";
  const triageJob = workflow.split('\n  triage:\n')[1].split('\n  sweep:\n')[0];
  const condition = triageJob.split('\n    if: >-\n')[1].split('\n    uses:')[0].trim().replace(/\s+/g, ' ');
  assert.equal(condition, `${dispatch} || (github.event.issue.pull_request == null && (${opened} || ${comment}))`);
});

test('AI triage sends single-issue and sweep runs to matching pinned helper with safe concurrency', () => {
  const target = "github.event.issue.number || inputs.issue_number || 'sweep'";
  assert.ok(workflow.includes('  group: ai-triage-${{ github.repository }}-${{ ' + target + ' }}\n'));

  const triageJob = workflow.split('\n  triage:\n')[1].split('\n  sweep:\n')[0];
  const [triageCall, triageInputs] = triageJob.split('\n    with:\n');
  const pin = triageCall.match(/uses: littledog-inds\/\.github\/\.github\/workflows\/ai-triage-reusable\.yml@([0-9a-f]{40}) /)[1];
  assert.ok(triageInputs.includes(`      helper_ref: '${pin}'\n`));
  assert.ok(triageInputs.includes("      issue_number: ${{ format('{0}', github.event.issue.number || inputs.issue_number) }}\n"));
  assert.ok(triageInputs.includes("      trigger_mode: ${{ github.event_name == 'issues' && 'opened' || 'command' }}\n"));
  assert.ok(triageInputs.includes("      comment_id: ${{ format('{0}', github.event.comment.id || '') }}\n"));

  const sweepJob = workflow.split('\n  sweep:\n')[1];
  const sweepCondition = sweepJob.split('    if: >-\n')[1].split('\n    uses:')[0].trim().replace(/\s+/g, ' ');
  assert.equal(
    sweepCondition,
    "github.event_name == 'schedule' || (github.event_name == 'workflow_dispatch' && inputs.issue_number == '')"
  );
  const [sweepCall, sweepInputs] = sweepJob.split('\n    with:\n');
  const sweepPin = sweepCall.match(/uses: littledog-inds\/\.github\/\.github\/workflows\/ai-triage-reusable\.yml@([0-9a-f]{40}) /)[1];
  assert.equal(sweepPin, pin);
  assert.ok(sweepInputs.includes(`      helper_ref: '${pin}'\n`));
  assert.ok(sweepInputs.includes("      trigger_mode: 'sweep'\n"));
  assert.ok(sweepInputs.includes("      max_sweep_issues: '5'\n"));
});

for (const job of ['triage', 'sweep']) {
  test(`#1443: ${job} uses Jev first and keeps GitHub Models as fallback`, () => {
    const block = workflow.split(`\n  ${job}:\n`)[1].split(/\n  [\w-]+:/)[0];
    const [call, options] = block.split('\n    with:\n');
    const [inputs, secrets] = options.split('\n    secrets:\n');
    assert.match(call, /^      models: read$/m);
    assert.match(inputs, /^      jev_mode: 'primary'$/m);
    assert.match(inputs, /^      model: 'openai\/gpt-4\.1-mini'$/m);
    assert.equal(secrets?.trimEnd(), '      typesafe_api_key: ${{ secrets.TYPESAFE_API_KEY }}');
  });
}
});

describe('ci-changed-files-834', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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
    { files: ['man/hm.1', 'test/unit/hm.test.js'], workflows: false },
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
    ['test/integration/hostile-env.test.js'],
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
    ['../../README.md'],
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
    'test/unit/docs-structure.test.js',
    'test/unit/docs-commands-validation.test.js',
    'test/unit/ci-docs-sync.test.js',
    'test/ecosystem/mcp-docs-sync.test.js',
    'test/unit/docs-env-vars.test.js',
    'test/unit/docs-freshness.test.js',
    'test/tui/docs-tui-keybindings.test.js',
    'test/unit/docs-parity.test.js',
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
        HEAVY_MACOS: 'true', INSTALLER_CHANGED: 'true',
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
});

describe('ci-draft-gate-release-yield-1012', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ciYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replace(/\r\n/g, '\n');
const releaseYml = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'release.yml'), 'utf8').replace(/\r\n/g, '\n');
const ciDocs = fs.readFileSync(path.join(REPO_ROOT, 'docs', 'ci.md'), 'utf8').replace(/\r\n/g, '\n');

const BASH = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : '/bin/bash';

function jobBlock(id, yml) {
  const start = yml.indexOf(`\n  ${id}:`);
  assert.notEqual(start, -1, `workflow must define job ${id}`);
  const next = yml.slice(start + 1).search(/\n {2}[a-z0-9-]+:/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

test('#1376: promotion reuses PR checks and merge groups request fresh checks', () => {
  const triggers = (yml) => yml.slice(yml.indexOf('\non:\n'), yml.indexOf('\npermissions:'));
  const readWorkflow = (file) => fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', file), 'utf8').replace(/\r\n/g, '\n');
  const dependency = readWorkflow('dependency-review.yml');
  const ac = readWorkflow('pr-ac-gate.yml');

  assert.match(ciYml, /^name: CI$/m);
  assert.match(triggers(ciYml), /\n  pull_request:\n    types: \[opened, synchronize, reopened\]\n/);
  assert.match(triggers(dependency), /\n  pull_request:\n  merge_group:/);
  for (const workflow of [ciYml, dependency]) {
    assert.match(triggers(workflow), /\n  merge_group:\n    types: \[checks_requested\]\n/);
    assert.doesNotMatch(triggers(workflow), /ready_for_review|\bpaths(?:-ignore)?:/);
  }
  assert.match(jobBlock('ci-gate', ciYml), /\n    name: CI Gate\n/);
  assert.match(jobBlock('dependency-review', dependency), /\n    name: Dependency Review & Zero-Dep Guard\n/);

  // The AC gate runs on the PR and refreshes on CI completion, outside the queue.
  assert.match(triggers(ac), /\n  pull_request:\n    types: \[opened, edited, reopened, synchronize, labeled, unlabeled\]/);
  assert.match(triggers(ac), /\n  workflow_run:[^\n]*\n    workflows: \[CI\]\n    types: \[completed\]/);
  assert.match(jobBlock('pr-ac-gate', ac), /if: github\.event_name == 'pull_request'/);
});

test('#1376: Draft and Ready PRs select the same CI Gate dependencies', () => {
  const gate = jobBlock('ci-gate', ciYml);
  const jobs = gate.match(/needs: \[([^\]]+)\]/)[1].split(', ');
  for (const id of [...jobs, 'ci-gate']) {
    assert.doesNotMatch(jobBlock(id, ciYml), /pull_request\.draft|PR_DRAFT|ready_for_review/, id);
  }
});

test('#1012, #1396: CI, upgrades and releases scope actions: write strictly to yield-draft-ci', () => {
  const upgrades = fs.readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'e2e-upgrades.yml'), 'utf8').replace(/\r\n/g, '\n');
  for (const [name, yml] of [['ci.yml', ciYml], ['e2e-upgrades.yml', upgrades], ['release.yml', releaseYml]]) {
    const writeMatches = [...yml.matchAll(/^\s+actions:\s*write\b/gm)];
    assert.equal(writeMatches.length, 1, `${name} must declare actions: write in exactly one job`);

    const yieldBlock = jobBlock('yield-draft-ci', yml);
    assert.match(yieldBlock, /\n {4}runs-on: ubuntu-slim\n/);
    assert.match(yieldBlock, /\n {6}actions: write\n/);
    assert.match(yieldBlock, /\n {6}pull-requests: read\n/);
    assert.match(yieldBlock, /\n {6}contents: read\n/);
    assert.doesNotMatch(
      yieldBlock,
      /(?:contents|pull-requests|id-token|attestations|issues|packages|security-events): write|secrets\./
    );
    assert.match(yieldBlock, /persist-credentials: false/);
    assert.match(yieldBlock, /sparse-checkout: scripts\/ci-yield-draft-runs\.mjs/);
    assert.match(yieldBlock, /^        run: node scripts\/ci-yield-draft-runs\.mjs$/m);
    assert.match(yieldBlock, /package-manager-cache: false/);
    if (yml !== releaseYml) {
      assert.match(yieldBlock, /^    continue-on-error: true$/m);
      assert.match(yieldBlock, /^          ref: refs\/heads\/main$/m);
      assert.match(yieldBlock, /sparse-checkout-cone-mode: false/);
      assert.match(yieldBlock, /hashFiles\('scripts\/ci-yield-draft-runs\.mjs'\) != ''/);
      assert.doesNotMatch(yieldBlock, /inputs\.|github\.sha|github\.ref\b/);
    }
  }

  // Both prefixes must stay inside the same-repo, non-draft PR guard.
  const ciYield = jobBlock('yield-draft-ci', ciYml);
  assert.equal(ciYield.split('    if: >-')[1].split('    runs-on:')[0].trim().replace(/\s+/g, ' '),
    "github.event_name == 'merge_group' || (github.event_name == 'pull_request' && " +
    "github.event.pull_request.draft == false && github.event.pull_request.head.repo.full_name == github.repository && " +
    "(startsWith(github.head_ref, 'release/') || startsWith(github.head_ref, 'chore/release-')))");
  assert.doesNotMatch(jobBlock('yield-draft-ci', upgrades), /^    if:/m);
  assert.doesNotMatch(jobBlock('e2e-upgrades', upgrades), /yield-draft-ci|actions: write|GH_TOKEN/);

  // yield-draft-ci stays outside CI Gate so a GitHub API blip never blocks a release PR.
  const gate = jobBlock('ci-gate', ciYml);
  assert.doesNotMatch(gate, /\byield-draft-ci\b/);

  // release.yml yield-draft-ci uses exact event SHA and package-manager-cache: false.
  const relYield = jobBlock('yield-draft-ci', releaseYml);
  assert.match(relYield, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(relYield, /package-manager-cache: false/);
});

test('#1376: CI Gate rejects incomplete PR checks and preserves queue, push and manual policies', (t) => {
  if (!fs.existsSync(BASH)) return t.skip('Bash is unavailable');

  const block = jobBlock('ci-gate', ciYml);
  const script = block.split('        run: |\n')[1].replace(/^ {10}/gm, '');
  const baseEnv = process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {};
  for (const [, key] of block.matchAll(/^ {10}(RESULT_[A-Z0-9_]+):/gm)) baseEnv[key] = 'success';

  const runGate = (overrides) => {
    const res = spawnSync(BASH, ['--noprofile', '--norc'], {
      input: script,
      encoding: 'utf8',
      shell: false,
      timeout: 5000,
      env: {
        ...baseEnv,
        EVENT_NAME: 'pull_request',
        DOCS_ONLY: 'false',
        HOSTILE_ENV_RELEVANT: 'true',
        HOSTILE_LONG_PATH_RELEVANT: 'true',
        HEAVY_MACOS: 'true',
        INSTALLER_CHANGED: 'true',
        ...overrides,
      },
    });
    assert.ifError(res.error);
    return res;
  };

  // The gate no longer receives draft state. Exercise the same script for both PR states.
  assert.equal(runGate({}).status, 0);
  for (const key of Object.keys(baseEnv).filter((name) => name.startsWith('RESULT_'))) {
    for (const bad of ['skipped', 'failure', 'cancelled', '']) {
      const res = runGate({ [key]: bad });
      assert.equal(res.status, 1, `PR must reject ${key}=${bad}`);
    }
  }

  const queue = {
    EVENT_NAME: 'merge_group', HEAVY_MACOS: '', INSTALLER_CHANGED: '',
    RESULT_TEST_MACOS: 'skipped', RESULT_INSTALLER_OTHER: 'skipped',
    RESULT_HOSTILE_MACOS: 'skipped', RESULT_INSTALLER: 'skipped',
  };
  assert.equal(runGate(queue).status, 0);
  for (const key of ['RESULT_STATIC_ANALYSIS', 'RESULT_TEST', 'RESULT_TEST_WINDOWS', 'RESULT_HOSTILE_ENV']) {
    assert.equal(runGate({ ...queue, [key]: 'skipped' }).status, 1, key);
  }

  // workflow_dispatch never allows skipping any leg; push only skips test-macos and non-macOS hostile-env (never test-windows or prepublish-e2e).
  for (const key of ['RESULT_TEST_MACOS', 'RESULT_TEST_WINDOWS', 'RESULT_HOSTILE_ENV', 'RESULT_HOSTILE_MACOS', 'RESULT_INSTALLER', 'RESULT_INSTALLER_OTHER']) {
    const res = runGate({ EVENT_NAME: 'workflow_dispatch', [key]: 'skipped' });
    assert.equal(res.status, 1, `workflow_dispatch must never skip ${key}`);
  }
  for (const key of ['RESULT_TEST_WINDOWS', 'RESULT_HOSTILE_MACOS', 'RESULT_INSTALLER', 'RESULT_INSTALLER_OTHER']) {
    const res = runGate({ EVENT_NAME: 'push', [key]: 'skipped' });
    assert.equal(res.status, 1, `push must never skip ${key}`);
  }
  assert.equal(
    runGate({ EVENT_NAME: 'push', RESULT_TEST_MACOS: 'skipped', RESULT_HOSTILE_ENV: 'skipped' }).status,
    0,
    'push: main permits skipping test-macos and non-macOS hostile-env'
  );
});

test('#1012: ci-yield-draft-runs validators reject unsafe URLs, slugs, workflows, and statuses', () => {
  assert.equal(normalizeApiBase('https://api.github.com/'), 'https://api.github.com');
  assert.equal(normalizeApiBase('http://127.0.0.1:4567/'), 'http://127.0.0.1:4567');
  assert.equal(normalizeApiBase('http://localhost:8080'), 'http://localhost:8080');
  assert.equal(normalizeApiBase('http://api.github.com'), null);
  assert.equal(normalizeApiBase('https://user:pass@api.github.com'), null);
  assert.equal(normalizeApiBase('javascript:alert(1)'), null);

  assert.equal(isValidRepo('littledog-inds/harness-mgr'), true);
  assert.equal(isValidRepo('owner/repo/extra'), false);
  assert.equal(isValidRepo('../evil'), false);

  assert.equal(isValidWorkflow('ci.yml'), true);
  assert.equal(isValidWorkflow('123456'), true);
  assert.equal(isValidWorkflow('../ci.yml'), false);
  assert.equal(isValidWorkflow('ci.sh'), false);

  assert.equal(parsePositiveInt('42'), 42);
  assert.equal(parsePositiveInt(42), 42);
  assert.equal(parsePositiveInt('0'), null);
  assert.equal(parsePositiveInt('-1'), null);
  assert.equal(parsePositiveInt('42;rm'), null);

  assert.deepEqual(parseStatuses('queued, waiting, queued, pending'), ['queued', 'waiting', 'pending']);
  assert.equal(parseStatuses('queued,completed'), null);
  assert.equal(parseStatuses(''), null);

  assert.equal(isReleaseBranchRef('release/v2.16.0'), true);
  assert.equal(isReleaseBranchRef('chore/release-v2.16.0'), true);
  assert.equal(isReleaseBranchRef('Chore/Release-next'), true);
  assert.equal(isReleaseBranchRef('chore/releaseNotes'), false);
  assert.equal(isReleaseBranchRef('feat/chore/release-v2.16.0'), false);
  assert.equal(isReleaseBranchRef('feat/release/v2.16.0'), false);
});

test('#1012: selectDraftRunsToCancel targets only queued open non-release Draft PR runs', () => {
  const openPulls = [
    { number: 101, draft: true, head: { ref: 'feat/a', sha: 'sha-draft-a' } },
    { number: 102, draft: true, head: { ref: 'fork-branch', sha: 'sha-fork-draft' } },
    { number: 103, draft: false, head: { ref: 'feat/ready', sha: 'sha-ready' } },
    { number: 104, draft: true, head: { ref: 'release/v2.16.0', sha: 'sha-rel-draft' } },
    { number: 105, draft: false, head: { ref: 'release/v2.16.1', sha: 'sha-rel-ready' } },
    // Shared SHA between a draft PR and a ready PR -> must NEVER cancel by SHA fallback!
    { number: 106, draft: true, head: { ref: 'feat/shared-draft', sha: 'sha-shared' } },
    { number: 107, draft: false, head: { ref: 'feat/shared-ready', sha: 'sha-shared' } },
    { number: 108, draft: true, head: { ref: 'chore/release-next' } },
  ];

  const runs = [
    { id: 1012, event: 'pull_request', status: 'queued', head_branch: 'chore/release-next', pull_requests: [{ number: 108 }] },
    // Eligible: queued same-repo Draft PR #101
    { id: 1001, event: 'pull_request', status: 'queued', head_branch: 'feat/a', head_sha: 'sha-draft-a', pull_requests: [{ number: 101, head: { ref: 'feat/a' } }] },
    // Duplicate of 1001 (e.g. seen across status queries) -> deduplicated
    { id: 1001, event: 'pull_request', status: 'waiting', head_branch: 'feat/a', head_sha: 'sha-draft-a', pull_requests: [{ number: 101, head: { ref: 'feat/a' } }] },
    // Skipped: empty pull_requests must NEVER guess PR ownership from head_sha alone
    { id: 1002, event: 'pull_request', status: 'pending', head_branch: 'fork-branch', head_sha: 'sha-fork-draft', pull_requests: [] },
    // Eligible: pending Draft PR #102 with explicit pull_requests association
    { id: 1011, event: 'pull_request', status: 'pending', head_branch: 'fork-branch', head_sha: 'sha-fork-draft', pull_requests: [{ number: 102, head: { ref: 'fork-branch' } }] },
    // Skipped: Ready PR #103
    { id: 1003, event: 'pull_request', status: 'queued', head_branch: 'feat/ready', head_sha: 'sha-ready', pull_requests: [{ number: 103 }] },
    // Skipped: release/* Draft PR #104
    { id: 1004, event: 'pull_request', status: 'queued', head_branch: 'release/v2.16.0', head_sha: 'sha-rel-draft', pull_requests: [{ number: 104, head: { ref: 'release/v2.16.0' } }] },
    // Skipped: current workflow run
    { id: 1005, event: 'pull_request', status: 'queued', head_branch: 'feat/a', head_sha: 'sha-draft-a', pull_requests: [{ number: 101 }] },
    // Skipped: in_progress status excluded by default
    { id: 1006, event: 'pull_request', status: 'in_progress', head_branch: 'feat/a', head_sha: 'sha-draft-a', pull_requests: [{ number: 101 }] },
    // Skipped: non-pull_request event
    { id: 1007, event: 'merge_group', status: 'queued', head_branch: 'gh-readonly-queue/main/pr-101', head_sha: 'sha-draft-a', pull_requests: [{ number: 101 }] },
    // Skipped: shared SHA with Ready PR #107 when pull_requests is empty
    { id: 1008, event: 'pull_request', status: 'queued', head_branch: 'feat/shared-draft', head_sha: 'sha-shared', pull_requests: [] },
    // Skipped: run linked to both Draft #106 and Ready #107
    { id: 1009, event: 'pull_request', status: 'queued', head_branch: 'feat/shared-draft', head_sha: 'sha-shared', pull_requests: [{ number: 106 }, { number: 107 }] },
    // Skipped: closed PR #999 (not in openPulls)
    { id: 1010, event: 'pull_request', status: 'queued', head_branch: 'feat/closed', head_sha: 'sha-closed', pull_requests: [{ number: 999 }] },
  ];

  const selected = selectDraftRunsToCancel({ openPulls, runs, currentRunId: 1005 });
  assert.deepEqual(selected.draftPrNumbers, [101, 102, 106]);
  assert.deepEqual(
    selected.toCancel.map((r) => ({ id: r.id, prNumbers: r.prNumbers })),
    [
      { id: 1001, prNumbers: [101] },
      { id: 1011, prNumbers: [102] },
    ]
  );
  const reasons = Object.fromEntries(selected.skipped.map((s) => [s.id, s.reason]));
  assert.equal(reasons[1002], 'missing_pr_association');
  assert.equal(reasons[1003], 'not_open_draft_pr');
  assert.equal(reasons[1004], 'release_branch');
  assert.equal(reasons[1005], 'current_run');
  assert.equal(reasons[1006], 'status_excluded');
  assert.equal(reasons[1007], 'non_pull_request');
  assert.equal(reasons[1008], 'missing_pr_association');
  assert.equal(reasons[1009], 'not_open_draft_pr');
  assert.equal(reasons[1010], 'not_open_draft_pr');
  assert.equal(reasons[1012], 'release_branch');
});

test('#1012: ci-yield-draft-runs CLI rechecks live run/PR state before cancel, respects dry-run, and fails open', async () => {
  const repo = 'example/harness-mgr';
  const requests = [];
  const state = {
    pulls: [
      { number: 201, state: 'open', draft: true, head: { ref: 'feat/draft-one', sha: 'sha-201' } },
      { number: 202, state: 'open', draft: true, head: { ref: 'feat/draft-two', sha: 'sha-202' } },
      { number: 203, state: 'open', draft: false, head: { ref: 'feat/ready', sha: 'sha-203' } },
      { number: 204, state: 'open', draft: true, head: { ref: 'release/v2.16.0', sha: 'sha-204' } },
      // Listed as draft initially, but transitions to ready before live recheck (TOCTOU guard)
      { number: 205, state: 'open', draft: true, head: { ref: 'feat/just-readied', sha: 'sha-205' } },
      // Listed as draft, but its run transitions to in_progress before live recheck (TOCTOU guard)
      { number: 206, state: 'open', draft: true, head: { ref: 'feat/just-started', sha: 'sha-206' } },
    ],
    livePulls: {
      201: { number: 201, state: 'open', draft: true, head: { ref: 'feat/draft-one', sha: 'sha-201' } },
      202: { number: 202, state: 'open', draft: true, head: { ref: 'feat/draft-two', sha: 'sha-202' } },
      205: { number: 205, state: 'open', draft: false, head: { ref: 'feat/just-readied', sha: 'sha-205' } },
      206: { number: 206, state: 'open', draft: true, head: { ref: 'feat/just-started', sha: 'sha-206' } },
    },
    runsByStatus: {
      queued: [
        { id: 5001, event: 'pull_request', status: 'queued', head_branch: 'feat/draft-one', head_sha: 'sha-201', pull_requests: [{ number: 201 }] },
        { id: 5002, event: 'pull_request', status: 'queued', head_branch: 'feat/ready', head_sha: 'sha-203', pull_requests: [{ number: 203 }] },
        { id: 5003, event: 'pull_request', status: 'queued', head_branch: 'release/v2.16.0', head_sha: 'sha-204', pull_requests: [{ number: 204 }] },
        { id: 5005, event: 'pull_request', status: 'queued', head_branch: 'feat/just-readied', head_sha: 'sha-205', pull_requests: [{ number: 205 }] },
        { id: 5006, event: 'pull_request', status: 'queued', head_branch: 'feat/just-started', head_sha: 'sha-206', pull_requests: [{ number: 206 }] },
      ],
      waiting: [
        // Returns 409 (already completed) on cancel
        { id: 5004, event: 'pull_request', status: 'waiting', head_branch: 'feat/draft-two', head_sha: 'sha-202', pull_requests: [{ number: 202 }] },
      ],
      pending: [],
    },
    liveRuns: {
      5001: { id: 5001, event: 'pull_request', status: 'queued', head_branch: 'feat/draft-one', head_sha: 'sha-201', pull_requests: [{ number: 201 }] },
      5004: { id: 5004, event: 'pull_request', status: 'waiting', head_branch: 'feat/draft-two', head_sha: 'sha-202', pull_requests: [{ number: 202 }] },
      5005: { id: 5005, event: 'pull_request', status: 'queued', head_branch: 'feat/just-readied', head_sha: 'sha-205', pull_requests: [{ number: 205 }] },
      5006: { id: 5006, event: 'pull_request', status: 'in_progress', head_branch: 'feat/just-started', head_sha: 'sha-206', pull_requests: [{ number: 206 }] },
    },
    cancelStatuses: { 5001: 202, 5004: 409 },
    failPulls: false,
  };

  const server = http.createServer((req, res) => {
    const url = new URL(req.url, 'http://127.0.0.1');
    requests.push({ method: req.method, path: url.pathname + url.search, auth: req.headers.authorization });

    if (req.method === 'GET' && url.pathname === `/repos/${repo}/pulls`) {
      if (state.failPulls) {
        res.writeHead(503, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ message: 'Service Unavailable' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(state.pulls));
      return;
    }

    const pullMatch = url.pathname.match(/^\/repos\/example\/harness-mgr\/pulls\/(\d+)$/);
    if (req.method === 'GET' && pullMatch) {
      const pr = state.livePulls[Number(pullMatch[1])];
      if (!pr) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(pr));
      return;
    }

    if (req.method === 'GET' && url.pathname === `/repos/${repo}/actions/workflows/ci.yml/runs`) {
      const status = url.searchParams.get('status') || '';
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ workflow_runs: state.runsByStatus[status] || [] }));
      return;
    }

    const runMatch = url.pathname.match(/^\/repos\/example\/harness-mgr\/actions\/runs\/(\d+)$/);
    if (req.method === 'GET' && runMatch) {
      const liveRun = state.liveRuns[Number(runMatch[1])];
      if (!liveRun) {
        res.writeHead(404);
        res.end();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(liveRun));
      return;
    }

    const cancelMatch = url.pathname.match(/^\/repos\/example\/harness-mgr\/actions\/runs\/(\d+)\/cancel$/);
    if (req.method === 'POST' && cancelMatch) {
      const id = Number(cancelMatch[1]);
      const code = state.cancelStatuses[id] ?? 202;
      res.writeHead(code, { 'Content-Type': 'application/json' });
      res.end('{}');
      return;
    }

    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const apiBase = `http://127.0.0.1:${port}`;
  const scriptPath = path.join(REPO_ROOT, 'scripts', 'ci-yield-draft-runs.mjs');
  const secretToken = 'ghs_fixture_never_echo_this_token_value';

  const runCli = (args, extraEnv = {}) =>
    new Promise((resolve, reject) => {
      const child = spawn(process.execPath, [scriptPath, ...args], {
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GH_TOKEN: secretToken,
          GITHUB_REPOSITORY: repo,
          GITHUB_API_URL: apiBase,
          GITHUB_RUN_ID: '9999',
          ...extraEnv,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => { stdout += c.toString('utf8'); });
      child.stderr.on('data', (c) => { stderr += c.toString('utf8'); });
      child.on('error', reject);
      child.on('close', (code) => resolve({ code, stdout, stderr }));
    });

  try {
    // 1. Live cancellation via CLI (--json) verifies TOCTOU recheck skips #205 (readied) and #206 (started)
    const live = await runCli(['--json']);
    assert.equal(live.code, 0, live.stderr);
    assert.equal(live.stdout.includes(secretToken), false, 'must never echo token');
    assert.equal(live.stderr.includes(secretToken), false, 'must never echo token');
    const summary = JSON.parse(live.stdout);
    assert.equal(summary.ok, true);
    assert.deepEqual(summary.cancelledRunIds, [5001]);
    assert.deepEqual(summary.cancelledPrNumbers, [201]);
    assert.ok(summary.skippedRuns.some((s) => s.id === 5004 && s.reason === 'already_finished'));
    assert.ok(summary.skippedRuns.some((s) => s.id === 5005 && s.reason === 'pr_no_longer_draft'));
    assert.ok(summary.skippedRuns.some((s) => s.id === 5006 && s.reason === 'status_changed_before_cancel'));
    const postPaths = requests.filter((r) => r.method === 'POST').map((r) => r.path);
    assert.deepEqual(postPaths, [
      `/repos/${repo}/actions/runs/5001/cancel`,
      `/repos/${repo}/actions/runs/5004/cancel`,
    ]);
    assert.ok(requests.every((r) => r.auth === `Bearer ${secretToken}`));

    // 2. Dry-run issues zero POST cancellations
    requests.length = 0;
    const dry = await runCli(['--dry-run']);
    assert.equal(dry.code, 0, dry.stderr);
    assert.match(dry.stdout, /Would yield 2 queued Draft-PR CI run\(s\)/);
    assert.equal(requests.filter((r) => r.method === 'POST').length, 0);

    // 3. Short-circuit when zero open non-release Draft PRs exist
    requests.length = 0;
    const savedPulls = state.pulls;
    state.pulls = [{ number: 203, draft: false, head: { ref: 'feat/ready', sha: 'sha-203' } }];
    const empty = await yieldDraftCiRuns({ repo, token: secretToken, apiBase });
    assert.equal(empty.ok, true);
    assert.equal(empty.scannedRuns, 0);
    assert.equal(requests.length, 1, 'should short-circuit after GET /pulls when zero Draft PRs are open');
    state.pulls = savedPulls;

    // 4. Fail-open on GitHub API 503 (exit 0 + ::warning::, never fails release)
    state.failPulls = true;
    const apiErr = await runCli([]);
    assert.equal(apiErr.code, 0, 'API error must fail open with exit 0');
    assert.match(apiErr.stdout, /::warning::failed to list open pull requests \(page 1\): HTTP 503/);
    assert.equal(apiErr.stdout.includes(secretToken), false);
    state.failPulls = false;

    // 5. Fail-open on missing token
    const noTok = await runCli([], { GH_TOKEN: '', GITHUB_TOKEN: '' });
    assert.equal(noTok.code, 0);
    assert.match(noTok.stdout, /::warning::missing GH_TOKEN\/GITHUB_TOKEN/);

    // 6. Invalid CLI flags exit 2
    const badArg = await runCli(['--bogus']);
    assert.equal(badArg.code, 2);
    const badStatus = await runCli(['--statuses', 'completed']);
    assert.equal(badStatus.code, 2);
  } finally {
    server.close();
  }
});

test('#1012: docs/ci.md documents Draft PR gating, ready_for_review, CI Gate skips, and release auto-yield', () => {
  assert.match(ciDocs, /^## Draft PR gating and release auto-yield$/m);
  for (const token of [
    'ready_for_review',
    '[opened, synchronize, reopened]',
    'yield-draft-ci',
    'scripts/ci-yield-draft-runs.mjs',
    'actions: write',
    'release/*',
    'chore/release-*',
    '| `merge_group` | Skip | Skip | Skip |',
    '| Push to `main` | Skip | Run | Run |',
    'Draft pull requests',
  ]) {
    assert.ok(ciDocs.includes(token), `docs/ci.md must document ${token}`);
  }
});
});

describe('ci-failure-triage-842', () => {
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const FIXTURES = path.join(ROOT, 'test', 'fixtures', 'ci-triage-842');
const fixture = (name) => fs.readFileSync(path.join(FIXTURES, name), 'utf8');
// Recorded runner logs come back with a BOM and CRLF line ends; the checkout stores them with LF.
const asRunnerLog = (text) => `\uFEFF${text.replace(/\n/g, '\r\n')}`;
// Fixed identity, so a host user name or hostname never changes what the tests see.
const IDENTITY = { home: '/home/tester-home', user: 'tester-user', host: 'tester-host' };
// Built at runtime so no token-shaped literal sits in the repository.
const FAKE_GH_TOKEN = `gh${'p'}_${'A1b2C3d4E5'.repeat(4)}`;
const FAKE_JEV_KEY = `ts-key-${'9f8e7d6c'.repeat(3)}`;

function jevBody({ choice = 'pr_regression', p = 0.9, noul = 0.8, tokens = 1500 } = {}) {
  const probabilities = Object.fromEntries(CATEGORIES.map((c) => [c, c === choice ? p : (1 - p) / (CATEGORIES.length - 1)]));
  return {
    model: JEV_MODEL,
    answers: { failure_kind: { type: 'choice', choice, confidence: 0.6, probabilities }, caused_by_pr: { type: 'noul', noul } },
    usage: { input_tokens: tokens, output_tokens: 10 },
  };
}

function stubFetch(handler) {
  const calls = [];
  const impl = async (url, init) => {
    calls.push({ url, init, body: JSON.parse(init.body) });
    return handler(url, init);
  };
  return { impl, calls };
}

const okResponse = (body) => ({ status: 200, json: async () => body });

/**
 * Mock fetch that hangs until `init.signal` aborts. Holds a ref'd guard timer (cleared on abort)
 * because `AbortSignal.timeout()` uses an unref'd timer on Node 20/22, which would otherwise let
 * the event loop exit while the promise is pending.
 */
function abortableHang(_url, init) {
  return new Promise((_resolve, reject) => {
    const signal = init?.signal;
    if (signal?.aborted) {
      reject(signal.reason);
      return;
    }
    const guard = setTimeout(() => reject(new Error('abort signal did not fire')), 5_000);
    signal?.addEventListener(
      'abort',
      () => {
        clearTimeout(guard);
        reject(signal.reason);
      },
      { once: true },
    );
  });
}

test('#842: normalizeLog strips the BOM, CRLF, runner timestamps, and ANSI escapes', () => {
  const lines = normalizeLog('\uFEFF2026-12-13T16:08:38.8560318Z \x1b[31mred\x1b[0m text\r\n2026-12-13T16:08:39Z \x1b]8;;https://x\x07link\x1b]8;;\x07\rplain');
  assert.deepEqual(lines, ['red text', 'link', 'plain']);
});

test('#842: the excerpt keeps the failing-tests section, drops passing lines, and redacts paths', () => {
  const { excerpt, ruleLines, truncated } = buildExcerpt(asRunnerLog(fixture('spec-regression.txt')), IDENTITY);
  assert.ok(excerpt.includes('✖ failing tests:'));
  assert.ok(excerpt.includes('AssertionError [ERR_ASSERTION]'));
  assert.ok(excerpt.includes('##[error]Process completed with exit code 1.'), 'error lines from before the section come first');
  assert.ok(!excerpt.includes('✔'), 'passing tests never reach Jev');
  assert.ok(!excerpt.includes('/home/someone'), 'home directories are redacted');
  assert.ok(excerpt.includes('~/work/harness-mgr/test/durability-crash-657.test.js'));
  assert.ok(!/\d{4}-\d\d-\d\dT/.test(excerpt) && !excerpt.includes('\r') && !excerpt.includes('\uFEFF'));
  assert.equal(truncated, true, 'the passing lines were dropped');
  assert.ok(ruleLines.every((line) => !/^\s*(?:✖ |not ok \d|# Subtest:)/.test(line)), 'rule lines carry no test titles');
});

test('#842: TAP logs keep each not-ok block with its YAML diagnostics and the totals', () => {
  const { excerpt } = buildExcerpt(fixture('tap-regression.txt'), IDENTITY);
  assert.ok(excerpt.includes('not ok 1390 - #831'));
  assert.ok(excerpt.includes("fatal: unable to access '\\\\.\\nul': Invalid argument"));
  assert.ok(excerpt.includes('# fail 1'));
  assert.ok(!excerpt.includes('ok 1389') && !excerpt.includes('ok 1391') && !excerpt.includes('319.8948'), 'passing TAP blocks are dropped');
});

test('#842: the excerpt falls back to the log tail and caps its length', () => {
  const raw = Array.from({ length: 5000 }, (_, i) => `line ${i} plain output`).join('\n');
  const { excerpt, truncated, inputChars } = buildExcerpt(raw, { ...IDENTITY, max: 2000 });
  assert.ok(excerpt.length <= 2000);
  assert.ok(excerpt.includes('line 4999 plain output'), 'the tail is kept');
  assert.ok(!excerpt.includes('line 0 plain'));
  assert.equal(truncated, true);
  assert.equal(inputChars, raw.length);
  const huge = `✖ failing tests:\n${'x'.repeat(200_000)}`;
  const capped = buildExcerpt(huge, { ...IDENTITY, max: 1000 });
  assert.equal(capped.excerpt.length, 1000);
  assert.ok(capped.excerpt.endsWith('…'));
  assert.deepEqual(buildExcerpt('', IDENTITY).excerpt, '');
  assert.deepEqual(buildExcerpt(null, IDENTITY).excerpt, '');
});

test('#842: secrets, tokens, home paths, user names, and host names are redacted on every OS shape', () => {
  const raw = [
    '✖ failing tests:',
    `  Error: request failed with token ${FAKE_GH_TOKEN}`,
    `  Error: Authorization: Bearer ${FAKE_JEV_KEY}`,
    '  Error: ENOENT /Users/someone/src/x.js',
    '  Error: ENOENT C:\\Users\\someone\\src\\x.js',
    '  Error: ENOENT /home/someone/src/x.js',
    '  Error: tester-user@tester-host failed in /home/tester-home/.config/hm',
  ].join('\n');
  const { excerpt, ruleLines } = buildExcerpt(raw, { ...IDENTITY, secrets: [FAKE_JEV_KEY] });
  for (const text of [excerpt, ruleLines.join('\n')]) {
    assert.ok(!text.includes(FAKE_GH_TOKEN), 'GitHub token');
    assert.ok(!text.includes(FAKE_JEV_KEY), 'API key');
    assert.ok(!text.includes('someone'), 'home directory user');
    assert.ok(!text.includes('tester-user') && !text.includes('tester-host') && !text.includes('/home/tester-home'));
  }
  assert.ok(excerpt.includes('[REDACTED]'));
  assert.ok(excerpt.includes('<user>@<host>'));
});

test('#842: step-name rules classify static analysis and runner setup without the log', () => {
  for (const step of ['Run lint checks (Oxlint required)', 'Run lint checks', 'Run static typecheck (tsc required)', 'Verify JSDoc trust index', 'Verify API declarations and docs/api.md']) {
    assert.equal(classifyByRules({ failedSteps: [step] })?.category, 'lint_typecheck_ratchet', step);
  }
  assert.equal(classifyByRules({ failedSteps: ['Set up job'] })?.category, 'infra_runner');
  assert.equal(classifyByRules({ failedSteps: ['Checkout repository'] })?.category, 'infra_runner');
  assert.equal(classifyByRules({ failedSteps: ['Enable Windows long paths'] })?.category, 'infra_runner');
  assert.equal(classifyByRules({ failedSteps: ['Run unit tests, CLI matrix, and MCP E2E with a hostile environment'] }), null);
  assert.equal(classifyByRules({ failedSteps: ['Run test suite with coverage'] }), null);
  assert.equal(classifyByRules({}), null);
});

test('#842: Rules++ log signatures match runner, Hostile env, Windows flakes, and lint reports, never test titles', () => {
  const rules = (name) => classifyByRules({ failedSteps: ['Run test suite'], ruleLines: buildExcerpt(fixture(name), IDENTITY).ruleLines });
  assert.deepEqual(
    { ...rules('runner-shutdown.txt'), evidence: undefined },
    { category: 'infra_runner', rule: 'runner-shutdown', evidence: undefined },
  );
  assert.equal(rules('npm-network.txt')?.rule, 'npm-network');
  const flake = rules('ebusy-flake.txt');
  assert.equal(flake?.category, 'known_flake');
  assert.equal(flake?.issue, 475);
  assert.ok(!flake.evidence.includes('someone'), 'evidence is redacted');
  assert.equal(rules('lint-ratchet.txt')?.category, 'lint_typecheck_ratchet');
  // Hostile env & Windows Rules++ signatures
  const winEperm = classifyByRules({
    ruleLines: buildExcerpt("✖ failing tests:\n  Error: EPERM: operation not permitted, rmdir 'C:\\Users\\someone\\AppData\\Local\\Temp\\hm-1'", IDENTITY).ruleLines,
  });
  assert.equal(winEperm?.category, 'known_flake');
  assert.equal(winEperm?.rule, 'win-eperm-cleanup');
  assert.equal(winEperm?.issue, 475);
  const winPwshFullPath = classifyByRules({
    ruleLines: buildExcerpt('Error: spawnSync C:\\Program Files\\PowerShell\\7\\pwsh.exe ETIMEDOUT\n##[error]Process completed with exit code 1.', IDENTITY).ruleLines,
  });
  assert.equal(winPwshFullPath?.category, 'known_flake');
  assert.equal(winPwshFullPath?.rule, 'win-powershell-etimedout');
  assert.equal(winPwshFullPath?.issue, 410);
  const winNpmPack = classifyByRules({
    ruleLines: buildExcerpt('Error: spawnSync npm.cmd ETIMEDOUT\n##[error]Process completed with exit code 1.', IDENTITY).ruleLines,
  });
  assert.equal(winNpmPack?.category, 'known_flake');
  assert.equal(winNpmPack?.rule, 'win-npm-pack-timeout');
  assert.equal(winNpmPack?.issue, 823);
  const winNpmFullPath = classifyByRules({
    ruleLines: buildExcerpt('Error: spawnSync C:\\Program Files\\nodejs\\npm.cmd ETIMEDOUT', IDENTITY).ruleLines,
  });
  assert.equal(winNpmFullPath?.rule, 'win-npm-pack-timeout');
  const jobTimeout = classifyByRules({
    ruleLines: buildExcerpt('##[error]The job running on runner GitHub Actions 12 has exceeded the maximum execution time of 45 minutes.', IDENTITY).ruleLines,
  });
  assert.equal(jobTimeout?.category, 'infra_runner');
  assert.equal(jobTimeout?.rule, 'job-timeout');
  // Ambiguous SIGKILL hangs and product-code EBUSY rename errors fall through to Jev (never mislabeled flake).
  assert.equal(
    classifyByRules({ ruleLines: buildExcerpt('2026-12-13T16:18:32Z hostile suite "unit" failed (signal SIGKILL).', IDENTITY).ruleLines }),
    null,
  );
  assert.equal(
    classifyByRules({ ruleLines: buildExcerpt("Error: EBUSY: resource busy or locked, rename 'a.tmp' -> 'a.json'", IDENTITY).ruleLines }),
    null,
  );
  // EBUSY and rmdir appear in passing test titles in this log; the real failure is an assertion.
  assert.equal(rules('spec-regression.txt'), null);
  assert.equal(rules('tap-regression.txt'), null);
  assert.equal(classifyByRules({ ruleLines: ['✖ #362 handles EBUSY rmdir (3ms)', 'not ok 4 - EBUSY rmdir'] }), null);
  const long = classifyByRules({ ruleLines: [`##[error]The runner has received a shutdown signal. ${'x'.repeat(500)}`] });
  assert.ok(long.evidence.length <= 200);
});

test('#842: the Jev request uses the pinned model, the five categories, and the caused_by_pr Noul', () => {
  const request = buildJevRequest({ workflow: 'CI', job: 'ubuntu-latest / Node 22', failedSteps: ['Run test suite'], event: 'pull_request', onDefaultBranch: false, sameJobFailedOnMain: null, excerpt: 'log' });
  assert.equal(request.model, 'jev-1.14.0');
  assert.equal(request.questions.failure_kind.type, 'choice');
  assert.deepEqual(Object.keys(request.questions.failure_kind.criteria), ['known_flake', 'pre_existing_main', 'infra_runner', 'pr_regression', 'lint_typecheck_ratchet']);
  assert.equal(request.questions.caused_by_pr.type, 'noul');
  assert.deepEqual(Object.keys(request.questions.caused_by_pr.criteria), ['true', 'false']);
  for (const q of Object.values(request.questions)) assert.ok(/`(?:job|log_excerpt)`/.test(q.instructions), 'questions name state fields by path');
  assert.deepEqual(Object.keys(request.state), ['workflow', 'job', 'failed_steps', 'event', 'run_is_on_main_branch', 'same_job_failed_on_latest_main', 'log_excerpt']);
});

test('#842: askJev sends one POST with a bearer key and a 20 s abort signal, and parses the answers', async () => {
  const { impl, calls } = stubFetch(() => okResponse(jevBody()));
  const res = await askJev({ model: JEV_MODEL, state: {}, questions: {} }, { apiKey: FAKE_JEV_KEY, fetchImpl: impl });
  assert.equal(res.status, 'ok');
  assert.equal(res.answer.choice, 'pr_regression');
  assert.equal(res.answer.causedByPr, 0.8);
  assert.equal(res.answer.inputTokens, 1500);
  assert.equal(res.answer.outputTokens, 10);
  assert.equal(typeof res.latencyMs, 'number');
  assert.ok(res.latencyMs >= 0);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, JEV_URL);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.authorization, `Bearer ${FAKE_JEV_KEY}`);
  assert.ok(calls[0].init.signal instanceof AbortSignal);
});

test('#842: askJev fails open on a missing key, timeout, network error, non-200, and malformed JSON', async () => {
  const neverCalled = stubFetch(() => assert.fail('fetch must not run without a key'));
  const stripLatency = ({ status, reason }) => ({ status, reason });
  assert.deepEqual(await askJev({}, { apiKey: '', fetchImpl: neverCalled.impl }), { status: 'skipped', reason: 'no_api_key', latencyMs: 0 });
  assert.deepEqual(await askJev({}, { apiKey: undefined, fetchImpl: neverCalled.impl }), { status: 'skipped', reason: 'no_api_key', latencyMs: 0 });

  const timedOut = await askJev({}, { apiKey: 'k', fetchImpl: abortableHang, timeoutMs: 20 });
  assert.deepEqual(stripLatency(timedOut), { status: 'error', reason: 'timeout' });
  assert.ok(typeof timedOut.latencyMs === 'number' && timedOut.latencyMs >= 0);
  assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => { throw new TypeError('fetch failed'); } })), { status: 'error', reason: 'network' });
  for (const status of [400, 401, 429, 500, 503]) {
    assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => ({ status, json: async () => jevBody() }) })), { status: 'error', reason: `http_${status}` });
  }
  assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => ({ status: 200, json: async () => JSON.parse('{not json') }) })), { status: 'error', reason: 'malformed_json' });
  const bad = [
    null,
    {},
    { answers: {} },
    { ...jevBody(), answers: { ...jevBody().answers, failure_kind: { ...jevBody().answers.failure_kind, choice: 'something_else' } } },
    { ...jevBody(), answers: { ...jevBody().answers, caused_by_pr: { type: 'noul', noul: 1.5 } } },
    { ...jevBody(), answers: { ...jevBody().answers, caused_by_pr: { type: 'noul', noul: '0.5' } } },
    { ...jevBody(), answers: { ...jevBody().answers, failure_kind: { type: 'choice', choice: 'known_flake', probabilities: { known_flake: 'high' } } } },
  ];
  for (const body of bad) assert.deepEqual(stripLatency(await askJev({}, { apiKey: 'k', fetchImpl: async () => okResponse(body) })), { status: 'error', reason: 'malformed_json' });
  assert.deepEqual(await askJev({}, { apiKey: 'k', fetchImpl: /** @type {any} */ ('nope') }), { status: 'error', reason: 'no_fetch', latencyMs: 0 });
});

test('#842: computeEpisodeId keeps PR retries in one episode and keys non-PR runs deterministically', () => {
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1001', event: 'pull_request', ref: 'refs/pull/850/merge', sha: 'abc123def456789' }), 'o/r:pr:850');
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1002', event: 'pull_request', ref: 'refs/pull/850/merge', sha: '999999999999999' }), 'o/r:pr:850');
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1001', event: 'push', ref: 'refs/heads/main', sha: 'abcdef1234567890' }), 'o/r:push:refs/heads/main:abcdef123456');
  assert.equal(computeEpisodeId({ repo: 'o/r', runId: '1001', event: 'workflow_dispatch' }), 'o/r:workflow_dispatch:1001');
});

test('#842: a Jev category counts only above p = 0.7', () => {
  assert.equal(jevCategory(parseJevResponse(jevBody({ choice: 'known_flake', p: 0.71 }))), 'known_flake');
  assert.equal(jevCategory(parseJevResponse(jevBody({ choice: 'known_flake', p: 0.7 }))), null);
  assert.equal(jevCategory(parseJevResponse(jevBody({ choice: 'infra_runner', p: 0.4 }))), null);
  const noUsage = parseJevResponse({ ...jevBody(), usage: undefined, model: 7 });
  assert.equal(noUsage.inputTokens, 0);
  assert.equal(noUsage.model, JEV_MODEL);
});

test('#842: the step summary escapes table-breaking characters in job names and evidence', () => {
  const md = formatSummary({
    episode_id: 'o/r:pr:850',
    jobs: [{ name: 'evil | `job`\n<b>x</b>', failed_steps: ['a|b'], category: 'infra_runner', source: 'rule', rule: { id: 'r', evidence: 'x | y' } }],
    skipped: [{ name: 'CI Gate', reason: 'derived' }],
    totals: { failed_jobs: 1, rule_classified: 1, jev_classified: 0, unclassified: 0, jev_input_tokens: 0, jev_est_usd: 0, latency_ms: 42 },
  });
  const row = md.split('\n').find((line) => line.startsWith('| evil'));
  assert.equal(row.split(/(?<!\\)\|/).length - 2, 5, 'still five cells');
  assert.ok(!row.includes('`job`') && !row.includes('<b>'));
  assert.ok(md.includes('Episode: o/r:pr:850'));
  assert.ok(md.includes('latency: 42ms'));
  assert.ok(md.includes('Shadow mode'));
  assert.ok(md.includes('Skipped: CI Gate (derived)'));
  assert.ok(formatSummary({ jobs: [], skipped: [], totals: { failed_jobs: 0, rule_classified: 0, jev_classified: 0, unclassified: 0, jev_input_tokens: 0, jev_est_usd: 0 } }).includes('No failed jobs'));
});

/** A recorded run: jobs with step conclusions, their logs, and the latest main run. */
function stubGh({ jobs, logs = {}, mainJobs = [], listCode = 0, logFlagUnknown = false } = {}) {
  const calls = [];
  const gh = async (args) => {
    calls.push(args);
    const route = args.find((a) => a.startsWith('repos/')) || '';
    if (logFlagUnknown && args.includes('--allow-escape-sequences')) return { code: 1, stdout: '', stderr: 'unknown flag: --allow-escape-sequences' };
    if (/\/actions\/runs\/1001\/attempts\/1\/jobs/.test(route)) return { code: listCode, stdout: jobs.map((j) => JSON.stringify(j)).join('\n'), stderr: '' };
    if (/\/actions\/workflows\/ci\.yml\/runs/.test(route)) return { code: 0, stdout: JSON.stringify({ id: 2002, run_attempt: 1 }), stderr: '' };
    if (/\/actions\/runs\/2002\/attempts\/1\/jobs/.test(route)) return { code: 0, stdout: mainJobs.map((j) => JSON.stringify(j)).join('\n'), stderr: '' };
    const m = route.match(/\/actions\/jobs\/(\d+)\/logs$/);
    if (m && logs[m[1]] !== undefined) return { code: 0, stdout: logs[m[1]], stderr: '' };
    return { code: 1, stdout: '', stderr: 'HTTP 404' };
  };
  return { gh, calls };
}

const job = (id, name, step, conclusion = 'failure') => ({ id, name, conclusion, steps: [{ name: 'Set up job', conclusion: 'success' }, { name: step, conclusion }] });

const RECORDED = {
  jobs: [
    job(1, 'Static analysis (Oxlint + Typecheck)', 'Run lint checks (Oxlint required)'),
    job(2, 'hostile-env / Hostile env (windows)', 'Run unit tests, CLI matrix, and MCP E2E with a hostile environment'),
    job(3, 'windows-latest / Node 22 (shard 2/2)', 'Run test suite shard 2/2'),
    job(4, 'ubuntu-latest / Node 22', 'Run test suite with coverage'),
    job(5, 'macos-latest / Node 22', 'Run test suite with coverage', 'success'),
    job(6, 'CI Gate', 'Check results of required jobs'),
    { id: 7, name: 'CI failure triage (shadow)', conclusion: null, steps: [] },
  ],
  logs: { 2: asRunnerLog(fixture('ebusy-flake.txt')), 3: fixture('tap-regression.txt'), 4: asRunnerLog(fixture('spec-regression.txt')) },
  mainJobs: [job(9, 'windows-latest / Node 22 (shard 2/2)', 'Run test suite shard 2/2')],
};
const ENV = { GITHUB_EVENT_NAME: 'pull_request', GITHUB_REF: 'refs/pull/9/merge', GITHUB_WORKFLOW: 'CI', GITHUB_WORKFLOW_REF: 'o/r/.github/workflows/ci.yml@refs/pull/9/merge', GITHUB_SHA: 'abc' };

test('#842: rules run first and Jev sees only the jobs that no rule classifies', async () => {
  const { gh, calls } = stubGh(RECORDED);
  const { impl, calls: jevCalls } = stubFetch((_url, init) => {
    const body = JSON.parse(init.body);
    return okResponse(body.state.job.startsWith('windows') ? jevBody({ choice: 'pre_existing_main', p: 0.92, noul: 0.1 }) : jevBody({ choice: 'pr_regression', p: 0.55 }));
  });
  const report = await triageRun({ repo: 'o/r', runId: '1001', attempt: '1', skipJobs: ['CI failure triage (shadow)'], env: { ...ENV, TYPESAFE_API_KEY: FAKE_JEV_KEY }, identity: IDENTITY }, { gh, fetchImpl: impl });
  const by = Object.fromEntries(report.jobs.map((j) => [j.id, j]));
  assert.deepEqual(report.jobs.map((j) => j.id), [1, 2, 3, 4]);
  assert.equal(by[1].source, 'rule');
  assert.equal(by[1].category, 'lint_typecheck_ratchet');
  assert.equal(by[2].category, 'known_flake');
  assert.equal(by[2].rule.issue, 475);
  assert.equal(by[3].source, 'jev');
  assert.equal(by[3].category, 'pre_existing_main');
  assert.equal(by[3].jev_state.same_job_failed_on_latest_main, true);
  assert.equal(by[4].source, 'none', 'p = 0.55 stays unclassified');
  assert.equal(by[4].category, 'unclassified');
  assert.equal(by[4].jev.choice, 'pr_regression', 'the answer is kept for the evaluation');
  assert.equal(by[4].jev_state.same_job_failed_on_latest_main, false);
  assert.equal(jevCalls.length, 2, 'Jev only for rule misses');
  assert.ok(!calls.some((a) => a.join(' ').includes('/jobs/1/logs')), 'a step-rule hit downloads no log');
  assert.equal(report.episode_id, 'o/r:pr:9');
  assert.deepEqual(report.skipped, [{ name: 'CI Gate', reason: 'derived' }]);
  assert.equal(report.totals.failed_jobs, 4);
  assert.equal(report.totals.rule_classified, 2);
  assert.equal(report.totals.jev_classified, 1);
  assert.equal(report.totals.unclassified, 1);
  assert.equal(report.totals.jev_input_tokens, 3000);
  assert.equal(report.totals.jev_output_tokens, 20);
  assert.equal(report.totals.jev_est_usd, (3000 / 1e6) * 0.042);
  assert.ok(typeof report.totals.latency_ms === 'number' && report.totals.latency_ms >= 0);
  assert.ok(typeof report.totals.jev_latency_ms === 'number' && report.totals.jev_latency_ms >= 0);
  for (const j of report.jobs) assert.ok(typeof j.latency_ms === 'number' && j.latency_ms >= 0);
  assert.ok(typeof by[3].jev.latency_ms === 'number' && by[3].jev.latency_ms >= 0);
  assert.equal(by[3].jev.output_tokens, 10);
  assert.ok(!JSON.stringify(report).includes(FAKE_JEV_KEY));
  for (const args of calls) assert.equal(args[0], 'api');
  assert.ok(!calls.some((a) => a.some((x) => /rerun|comment|label|--method|-X/.test(x))), 'gh is read-only');
});

test('#842: on main, on a missing log, and past the job cap the triage still reports', async () => {
  const many = Array.from({ length: MAX_JOBS + 3 }, (_, i) => job(100 + i, `job ${i}`, 'Run lint checks'));
  const { gh, calls } = stubGh({ jobs: [...many, job(50, 'no log', 'Run test suite'), { id: 'x', name: 'bad', conclusion: 'failure', steps: [] }] });
  const report = await triageRun({ repo: 'o/r', runId: '1001', attempt: '1', env: { ...ENV, GITHUB_REF: 'refs/heads/main' }, identity: IDENTITY }, { gh, fetchImpl: stubFetch(() => assert.fail('no key, no Jev')).impl });
  assert.equal(report.jobs.length, MAX_JOBS);
  assert.equal(report.skipped.filter((s) => s.reason === 'job_cap').length, 4);
  assert.deepEqual(report.skipped.find((s) => s.name === 'bad'), { name: 'bad', reason: 'bad_id' });
  assert.equal(report.run.on_default_branch, true);
  assert.ok(!calls.some((a) => a.join(' ').includes('/workflows/')), 'a main run does not look up main');

  const missing = stubGh({ jobs: [job(50, 'no log', 'Run test suite')] });
  const r2 = await triageRun({ repo: 'o/r', runId: '1001', attempt: '1', env: ENV, identity: IDENTITY }, { gh: missing.gh });
  assert.deepEqual(r2.jobs[0].jev, { status: 'skipped', reason: 'no_log', latency_ms: 0 });
  assert.equal(r2.jobs[0].category, 'unclassified');
});

test('#842: fetchLog retries without --allow-escape-sequences on an older gh', async () => {
  const { gh, calls } = stubGh({ jobs: [], logs: { 5: 'log text' }, logFlagUnknown: true });
  assert.equal(await fetchLog(gh, 'o/r', '5'), 'log text');
  assert.equal(calls.length, 2);
  assert.ok(!calls[1].includes('--allow-escape-sequences'));
  assert.equal(await fetchLog(stubGh({ jobs: [] }).gh, 'o/r', '6'), null);
  assert.equal(await latestMainFailures(gh, 'o/r', '../evil.yml'), null, 'workflow file names are validated');
  assert.equal(await latestMainFailures(async () => ({ code: 0, stdout: '{"id":"1; rm","run_attempt":1}', stderr: '' }), 'o/r', 'ci.yml'), null);
  assert.equal(await latestMainFailures(async () => ({ code: 0, stdout: 'not json', stderr: '' }), 'o/r', 'ci.yml'), null);
});

test('#842: main writes a 0600 triage.json and the step summary, and exits 0 on Jev and gh failures', async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-842-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const out = path.join(dir, 'triage.json');
  const summary = path.join(dir, 'summary.md');
  fs.writeFileSync(summary, '# existing\n');
  const { gh } = stubGh(RECORDED);
  const env = { ...ENV, GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '1001', GITHUB_RUN_ATTEMPT: '1', GITHUB_STEP_SUMMARY: summary, TYPESAFE_API_KEY: FAKE_JEV_KEY };
  const timeoutFetch = (url, init) => abortableHang(url, { ...init, signal: AbortSignal.timeout(10) });
  const code = await main(['--out', out], { env, gh, fetchImpl: timeoutFetch, stdout: () => {}, stderr: () => {} });
  assert.equal(code, 0);
  const report = JSON.parse(fs.readFileSync(out, 'utf8'));
  assert.equal(report.mode, 'shadow');
  assert.equal(report.episode_id, 'o/r:pr:9');
  assert.deepEqual(
    report.jobs.filter((j) => j.jev).map((j) => ({ status: j.jev.status, reason: j.jev.reason })),
    [{ status: 'error', reason: 'timeout' }, { status: 'error', reason: 'timeout' }],
  );
  for (const j of report.jobs.filter((x) => x.jev)) {
    assert.ok(typeof j.jev.latency_ms === 'number' && j.jev.latency_ms >= 0);
  }
  if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  const md = fs.readFileSync(summary, 'utf8');
  assert.ok(md.startsWith('# existing\n## CI failure triage (shadow mode)'), 'the summary is appended');
  assert.ok(md.includes('Jev error: timeout'));
  assert.ok(!fs.readdirSync(dir).some((f) => f.endsWith('.tmp')), 'no temp file is left');

  const failing = stubGh({ jobs: [], listCode: 1 });
  let err = '';
  const code2 = await main(['--out', out, '--summary', ''], { env, gh: failing.gh, stdout: () => {}, stderr: (s) => { err += s; } });
  assert.equal(code2, 0, 'a failed job listing still exits 0');
  assert.match(JSON.parse(fs.readFileSync(out, 'utf8')).error, /gh api jobs failed/);
  assert.match(err, /exit 0/);
});

test('#842: argument validation rejects bad input with exit 2 and --help exits 0', async () => {
  const io = { stdout: () => {}, stderr: () => {}, env: {} };
  assert.equal(await main(['--repo', 'o/r', '--run-id', 'abc'], io), 2);
  assert.equal(await main(['--repo', 'not a repo', '--run-id', '1'], io), 2);
  assert.equal(await main(['--repo', 'o/r', '--run-id', '1', '--attempt', '0'], io), 2);
  assert.equal(await main(['--repo', 'o/r', '--run-id', '1', '--bogus'], io), 2);
  assert.equal(await main(['--repo', 'o/r', '--run-id', '1', 'extra'], io), 2);
  let help = '';
  assert.equal(await main(['--help'], { ...io, stdout: (s) => { help += s; } }), 0);
  assert.match(help, /Usage: node scripts\/ci-failure-triage\.mjs/);
  const opts = parseTriageArgs(['--skip-job', 'a', '--skip-job', 'b'], { GITHUB_REPOSITORY: 'o/r', GITHUB_RUN_ID: '5' });
  assert.deepEqual([opts.repo, opts.runId, opts.attempt, opts.out, opts.skipJobs], ['o/r', '5', '1', 'triage.json', ['a', 'b']]);
});

test('#842: the CLI runs as a plain node process on every OS', () => {
  const script = path.join(ROOT, 'scripts', 'ci-failure-triage.mjs');
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', shell: false, windowsHide: true });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /shadow mode/);
  const bad = spawnSync(process.execPath, [script, '--repo', 'o/r', '--run-id', 'x'], { encoding: 'utf8', shell: false, windowsHide: true, env: { ...process.env, GITHUB_STEP_SUMMARY: '' } });
  assert.equal(bad.status, 2);
  const source = fs.readFileSync(script, 'utf8') + fs.readFileSync(path.join(ROOT, 'scripts', 'lib', 'ci-triage-core.mjs'), 'utf8');
  assert.ok(source.includes('shell: false') && !/shell:\s*true/.test(source));
  assert.ok(!/from ['"](?!node:|\.)/.test(source), 'Node built-ins and repo modules only');
});

test('#842, #1004: the CI triage job is shadow-only: actions+contents read, main sparse-checkout, failure(), continue-on-error, outside CI Gate', () => {
  const ci = fs.readFileSync(path.join(ROOT, '.github', 'workflows', 'ci.yml'), 'utf8').replaceAll('\r\n', '\n');
  const block = ci.split('\n  failure-triage:\n')[1];
  assert.ok(block, 'failure-triage job exists');
  assert.match(block, /^ {4}needs: \[ci-gate, coverage-upload\]$/m);
  assert.match(block, /^ {4}if: failure\(\)$/m);
  assert.match(block, /^ {4}continue-on-error: true$/m);
  assert.match(block, /^ {4}permissions:\n {6}actions: read\n {6}contents: read\n\n/m);
  assert.ok(!/: write\b/.test(block), 'no write permission');
  assert.ok(!/gh (?:run rerun|issue|pr|label)|rerun/i.test(block.replace(/never reruns/g, '')), 'no rerun, comment, or label');
  assert.match(block, /^ {10}ref: refs\/heads\/main$/m);
  assert.match(block, /^ {10}sparse-checkout-cone-mode: false$/m);
  assert.match(block, /scripts\/ci-failure-triage\.mjs/);
  assert.match(block, /node scripts\/ci-failure-triage\.mjs --out "\$\{RUNNER_TEMP\}\/triage\.json"/);
  assert.match(block, /path: \$\{\{ runner\.temp \}\}\/triage\.json/);
  assert.match(block, /TYPESAFE_API_KEY: \$\{\{ secrets\.TYPESAFE_API_KEY \}\}/);
  assert.match(block, /persist-credentials: false/);
  const gate = ci.split('\n  ci-gate:\n')[1].split('\n  failure-triage:\n')[0];
  assert.ok(!gate.includes('failure-triage'), 'CI Gate never waits on the triage');
});

test('#842: docs/ci.md documents the Stage-0 baseline, Rules++, κ >= 0.8 audit, and keep/kill table', () => {
  const doc = fs.readFileSync(path.join(ROOT, 'docs', 'ci.md'), 'utf8');
  const section = doc.split('## CI failure triage (shadow mode)')[1].split('\n## ')[0];
  for (const needle of [
    '`actions: read`',
    '`jev-1.14.0`',
    '`TYPESAFE_API_KEY`',
    '`episode_id`',
    '`62.2%`',
    '`112/296`',
    '`Hostile env`',
    '`Rules++`',
    '`κ >= 0.8`',
    '`>=85%`',
    '`>=40%`',
    '`>=90%`',
    '`0` regressions called flake',
    '`<=5%`',
    'Never adopt an action that reruns jobs automatically',
  ]) {
    assert.ok(section.includes(needle), needle);
  }
});
});

describe('prepublish-ci-831', () => {
const workflow = (name) => fs.readFileSync(new URL(`../../.github/workflows/${name}.yml`, import.meta.url), 'utf8').replace(/\r\n/g, '\n');
const ci = workflow('ci');
const release = workflow('release');
const installer = workflow('prepublish-e2e');
const bash = process.platform === 'win32'
  ? path.join(process.env.ProgramFiles || 'C:\\Program Files', 'Git', 'bin', 'bash.exe')
  : '/bin/bash';

function stepScript(yaml, step) {
  const lines = yaml.split(`      - name: ${step}\n`)[1]?.split('        run: |\n')[1];
  assert.ok(lines, `missing script for ${step}`);
  return lines.split(/\n(?= {0,9}\S)/)[0].replace(/^ {10}/gm, '');
}

function runStep(script, cwd, env) {
  const res = spawnSync(bash, ['--noprofile', '--norc'], {
    input: script, cwd, env: { ...process.env, ...env }, encoding: 'utf8', shell: false, timeout: 15000,
  });
  assert.ifError(res.error);
  return res;
}

function fixture(t) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm installer-'));
  t.after(() => rmTemp(cwd));
  return cwd;
}

test('#831: the PR path check detects nested edits, removals and workflow changes, and fails closed on Git errors', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const cwd = fixture(t);
  const config = path.join(cwd, 'empty.gitconfig');
  fs.writeFileSync(config, '');
  const gitEnv = { ...process.env, GIT_CONFIG_NOSYSTEM: '1', GIT_CONFIG_GLOBAL: config };
  const git = (...args) => execFileSync('git', ['-c', 'user.name=Test', '-c', 'user.email=test@example.invalid',
    ...args], { cwd, env: gitEnv, shell: false, stdio: 'pipe' });
  git('init', '--quiet', '--template=');
  const script = stepScript(ci, 'Check installer paths in the PR merge commit');
  const output = path.join(cwd, '.git', 'step-output');
  const check = () => {
    fs.writeFileSync(output, '');
    return runStep(script, cwd, { ...gitEnv, GITHUB_OUTPUT: output });
  };
  git('commit', '--allow-empty', '-qm', 'Base');
  assert.notEqual(check().status, 0, 'missing first parent must fail the job');
  assert.equal(fs.readFileSync(output, 'utf8'), '');

  for (const [file, changed, heavy] of [
    ['docs/package.json', false, false], ['src/app.js', false, false],
    ['scripts/nested/with spaces.mjs', true, false], ['scripts/lint.mjs', true, false],
    ['bin/hm.js', true, true], ['packaging/nested/manifest', true, true],
    ['package.json', true, true], ['package-lock.json', false, true],
    ['scripts/install.sh', true, true], ['scripts/install.ps1', true, true],
    ['scripts/hostile-env-run.mjs', true, true], ['scripts/lib/hostile-env.mjs', true, true],
    ['scripts/prepublish-e2e.mjs', true, true], ['scripts/generate-homebrew-formula.mjs', true, true],
    ['scripts/build-windows-zip.mjs', true, true], ['scripts/nested/pack tool.mjs', true, true],
    ['scripts/extract-release-notes.mjs', true, true], ['scripts/lib/js-tokenize.mjs', true, true],
    ['scripts/lib/mcp-e2e-coverage.mjs', true, true],
    ['.github/workflows/hostile-env.yml', false, true], ['.github/workflows/nightly-qa.yml', false, false],
    ['.github/workflows/ci.yml', true, true], ['.github/workflows/prepublish-e2e.yml', true, true],
    ['.github/workflows/release.yml', true, true],
  ]) {
    fs.mkdirSync(path.dirname(path.join(cwd, file)), { recursive: true });
    fs.writeFileSync(path.join(cwd, file), 'fixture\n');
    for (const operation of ['add', 'rm']) {
      git(operation, '--', file);
      git('commit', '-qm', 'Fixture change');
      const res = check();
      assert.equal(res.status, 0, res.stderr);
      assert.equal(fs.readFileSync(output, 'utf8').trim(), `changed=${changed}\nheavy_macos=${heavy}`, `${operation} ${file}`);
    }
  }
  for (const dir of ['scripts', 'docs']) fs.mkdirSync(path.join(cwd, dir), { recursive: true });
  fs.writeFileSync(path.join(cwd, 'scripts', 'install.sh'), 'rename');
  git('add', 'scripts/install.sh');
  git('commit', '-qm', 'Installer');
  git('mv', 'scripts/install.sh', 'docs/old.md');
  git('commit', '-qm', 'Move installer outside the path list');
  const renamed = check();
  assert.equal(renamed.status, 0, renamed.stderr);
  assert.match(fs.readFileSync(output, 'utf8'), /^heavy_macos=true$/m);
});

test('#831, #1379, #1396: merge groups and explicitly unrelated PRs can skip both heavy macOS jobs', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const script = stepScript(ci, 'Check results of required jobs');
  const passing = Object.fromEntries([...ci.matchAll(/^ {10}(RESULT_[A-Z0-9_]+):/gm)].map(([, key]) => [key, 'success']));
  const gate = (opts) => runStep(script, undefined, {
    ...passing, DOCS_ONLY: 'false', HOSTILE_ENV_RELEVANT: 'true', HOSTILE_LONG_PATH_RELEVANT: 'true',
    EVENT_NAME: 'pull_request', INSTALLER_CHANGED: 'false', HEAVY_MACOS: 'false', ...opts,
  });
  const skipped = { RESULT_HOSTILE_MACOS: 'skipped', RESULT_INSTALLER: 'skipped', RESULT_INSTALLER_OTHER: 'skipped' };
  for (const draft of ['true', 'false']) {
    const result = gate({ ...skipped, PR_DRAFT: draft });
    assert.equal(result.status, 0, result.stdout + result.stderr);
    assert.equal(gate({ ...skipped, PR_DRAFT: draft, HEAVY_MACOS: 'true' }).status, 1);
  }
  for (const invalid of ['', 'unknown', 'False']) {
    assert.equal(gate({ HEAVY_MACOS: invalid }).status, 1);
  }
  for (const [key, job] of [['RESULT_HOSTILE_MACOS', 'hostile-env-macos'], ['RESULT_INSTALLER', 'prepublish-e2e']]) {
    for (const event of ['pull_request', 'push', 'workflow_dispatch']) {
      const res = gate({ EVENT_NAME: event, HEAVY_MACOS: event === 'pull_request' ? 'true' : 'false', [key]: 'skipped' });
      assert.equal(res.status, 1, res.stdout + res.stderr);
      assert.ok(res.stdout.includes(`::error::${job}: skipped`), event);
    }
    const docsGroup = gate({ EVENT_NAME: 'merge_group', DOCS_ONLY: 'true', HOSTILE_ENV_RELEVANT: 'false',
      HOSTILE_LONG_PATH_RELEVANT: 'false', [key]: 'skipped' });
    assert.equal(docsGroup.status, 0, docsGroup.stdout + docsGroup.stderr);
    for (const result of ['failure', 'cancelled', '']) {
      assert.equal(gate({ [key]: result }).status, 1);
    }
  }
  for (const [event, changed, result, expected] of [
    ['pull_request', 'true', 'success', 0], ['pull_request', 'true', 'skipped', 1],
    ['pull_request', 'false', 'skipped', 0], ['pull_request', '', 'skipped', 1],
    ['pull_request', 'false', 'cancelled', 1], ['pull_request', 'false', 'failure', 1],
    ['merge_group', '', 'skipped', 0], ['merge_group', '', '', 1],
    ['push', '', 'skipped', 1], ['workflow_dispatch', '', 'skipped', 1],
  ]) {
    const res = gate({ EVENT_NAME: event, INSTALLER_CHANGED: changed, RESULT_INSTALLER_OTHER: result });
    assert.equal(res.status, expected, res.stdout + res.stderr);
  }
});

test('#831: advisory sign-off uses the main package version for dry runs and the ref version for releases', (t) => {
  if (!fs.existsSync(bash)) return t.skip('Bash is unavailable');
  const cwd = fixture(t);
  const version = '1.2.3-rc.1';
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version }));
  const script = stepScript(release, 'Require version-specific maintainer security-advisory sign-off (zero secrets)');
  const check = (dry, type, name, ack) => runStep(script, cwd, {
    DRY_RUN: String(dry), REF_TYPE: type, REF_NAME: name, ACK_VERSION: ack, GH_REPO: 'example/repo',
  }).status;
  assert.equal(check(true, 'branch', 'main', version), 0);
  assert.equal(check(false, 'tag', 'v2.0.0', '2.0.0'), 0);
  for (const args of [
    [true, 'branch', 'main', ''], [true, 'branch', 'main', '1.2.3'],
    [false, 'branch', 'main', version], [true, 'branch', 'feature', version],
    [true, 'tag', 'main', version], [true, 'tag', 'v2.0.0', '2.0.0'],
    [false, 'tag', 'v2.0.0', version], [false, 'tag', 'v02.0.0', '02.0.0'],
  ]) assert.equal(check(...args), 1, args.join('/'));
  fs.writeFileSync(path.join(cwd, 'package.json'), JSON.stringify({ version: 'invalid' }));
  assert.equal(check(true, 'branch', 'main', 'invalid'), 1);
});

test('#831: CI splits the read-only installer matrix while nightly and release keep all platforms', () => {
  for (const caller of [ci, release]) assert.match(caller, /\n  prepublish-e2e:(?: #[^\n]*)?\n(?:    [^\n]+\n)*?    uses: \.\/\.github\/workflows\/prepublish-e2e\.yml/);
  assert.match(installer, /  workflow_call:\n    inputs:\n      platforms:[\s\S]*?default: all\n  schedule:\n    - cron: '\d+ \d+ \* \* \*'/);
  assert.match(installer, /runs-on: \$\{\{ matrix\.os \}\}/);
  const matrix = installer.match(/os: >-\s+\$\{\{ fromJSON\(inputs\.platforms == 'macos' && '([^']+)'\s+\|\| inputs\.platforms == 'non-macos' && '([^']+)'\s+\|\| '([^']+)'\) \}\}/);
  assert.ok(matrix);
  assert.deepEqual(JSON.parse(matrix[1]), ['macos-latest']);
  assert.deepEqual(JSON.parse(matrix[2]), ['ubuntu-latest', 'windows-latest']);
  assert.deepEqual(JSON.parse(matrix[3]), ['ubuntu-latest', 'macos-latest', 'windows-latest']);
  assert.match(installer, /fail-fast: false/);
  assert.match(installer, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(installer, /run: npm run test:prepublish\n/);
  assert.doesNotMatch(installer, /: write|secrets\.|continue-on-error|\n\s+if:/);
  assert.match(ci, /if: github\.event_name != 'merge_group' && \(github\.event_name != 'pull_request' \|\| needs\.static-analysis\.outputs\.installer_changed == 'true'\)/);
  assert.ok(ci.includes('heavy_macos: ${{ steps.installer.outputs.heavy_macos }}'));
  assert.ok(ci.includes('HEAVY_MACOS: ${{ needs.static-analysis.outputs.heavy_macos }}'));
  for (const job of ['hostile-env-macos', 'prepublish-e2e']) {
    const block = ci.split(`\n  ${job}:`)[1].split('\n\n')[0];
    assert.ok(block.includes("    needs: static-analysis\n    if: github.event_name != 'merge_group' && (github.event_name != 'pull_request' || needs.static-analysis.outputs.heavy_macos != 'false')\n"), job);
  }
  assert.ok(ci.split('\n  prepublish-e2e:')[1].split('\n\n')[0].includes('platforms: macos'));
  assert.ok(ci.split('\n  prepublish-other:')[1].split('\n\n')[0].includes('platforms: non-macos'));
});

test('#831: dry runs use the shared release checks and cannot reach a publishing job', () => {
  assert.match(release, /workflow_dispatch:\n    inputs:\n      dry_run:\n[^\n]+\n        type: boolean\n        default: false/);
  assert.ok(release.includes("DRY_RUN: ${{ github.event_name == 'workflow_dispatch' && inputs.dry_run }}"));
  const [gates, publish] = release.split('\n  release:\n');
  assert.ok(publish);
  const [beforeYield, afterYield] = gates.split('\n  yield-draft-ci:\n');
  assert.ok(afterYield, 'release.yml must define yield-draft-ci before release');
  const nextGateIdx = afterYield.search(/\n {2}[a-z0-9-]+:\n/);
  assert.notEqual(nextGateIdx, -1, 'yield-draft-ci must precede pre-release gate jobs');
  const yieldJob = afterYield.slice(0, nextGateIdx);
  const otherGates = beforeYield + afterYield.slice(nextGateIdx);
  assert.doesNotMatch(yieldJob, /secrets\.|(?:contents|id-token|attestations|issues|packages|pull-requests|deployments|security-events): write/);
  assert.match(yieldJob, /\n {6}actions: write\n/);
  assert.doesNotMatch(otherGates, /: write|secrets\./);
  assert.match(otherGates, /security-events: read/);
  assert.match(otherGates, /run: npm run release:check -- --check-alerts/);
  assert.match(publish, /if: success\(\) && github\.ref_type == 'tag' && !inputs\.dry_run/);
  for (const downstream of publish.split(/\n  [\w-]+:\n/).slice(1)) {
    assert.match(downstream, /\n    needs: (?:release\n|\[release,)/);
    assert.doesNotMatch(downstream, /\n    if: .*always\(/);
  }
});
});

describe('release-tap-pr-778', () => {
const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

function extractJobBlock(yml, jobName) {
  const marker = `\n  ${jobName}:\n`;
  const start = yml.indexOf(marker);
  assert.notEqual(start, -1, `release.yml must define ${jobName} job`);
  const rest = yml.slice(start + 1);
  const nextJob = rest.search(/\n  [a-z][a-z0-9-]*:\n/);
  return nextJob === -1 ? yml.slice(start) : yml.slice(start, start + 1 + nextJob);
}

test('#778: release.yml homebrew-bump uses bump/harness-mgr-v* PR flow with auto-merge and safe fallback', () => {
  const releaseYml = read('.github', 'workflows', 'release.yml');
  const jobBlock = extractJobBlock(releaseYml, 'homebrew-bump');

  // Strict workflow permissions and checkout hygiene
  assert.match(jobBlock, /permissions:\n {6}contents: read\n/);
  assert.ok(jobBlock.includes('persist-credentials: false'));
  assert.ok(jobBlock.includes('package-manager-cache: false'));

  // Preserves token guard, generator, syntax check, and evaluateFormulaUpdate safety
  assert.ok(jobBlock.includes("HAS_TAP_TOKEN: ${{ secrets.HOMEBREW_TAP_TOKEN != '' }}"));
  assert.ok(jobBlock.includes('node scripts/generate-homebrew-formula.mjs'));
  assert.ok(jobBlock.includes('ruby -c "$NEW_FORMULA"'));
  assert.ok(jobBlock.includes('evaluateFormulaUpdate'));
  assert.ok(jobBlock.includes('fetch --depth 1 origin "$default_branch"'));
  assert.ok(jobBlock.includes('reset --hard "origin/${default_branch}"'));

  // PR-based bump branch flow
  assert.ok(jobBlock.includes('bump_branch="bump/harness-mgr-v${PKG_VERSION}"'));
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" checkout -B "$bump_branch"'));
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" push origin "+HEAD:refs/heads/${bump_branch}"'));
  assert.ok(
    jobBlock.includes(
      'gh pr list --repo "$TAP_REPO" --base "$default_branch" --head "$bump_branch" --state open'
    )
  );
  assert.ok(
    jobBlock.includes(
      'gh pr create --repo "$TAP_REPO" --base "$default_branch" --head "$bump_branch" --title "harness-mgr ${PKG_VERSION}"'
    )
  );
  assert.ok(
    jobBlock.includes(
      'gh pr merge --repo "$TAP_REPO" --auto --squash --delete-branch "$bump_branch" || true'
    )
  );

  // Safe transition fallback on PAT permission error (without force-pushing default_branch)
  assert.match(
    jobBlock,
    /echo "::warning::[^"]*Pull requests: Read and write[^"]*HOMEBREW_TAP_TOKEN[^"]*GitHub App token/
  );
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" push origin "HEAD:refs/heads/${default_branch}"'));
  assert.ok(jobBlock.includes('git -C "$TAP_DIR" push origin --delete "$bump_branch"'));
  assert.doesNotMatch(jobBlock, /push[^\n]*\+HEAD:refs\/heads\/\$\{default_branch\}/);
  assert.doesNotMatch(jobBlock, /git\s+.*\bpush\b[^\n]*(?:--force|-f\b)/);

  // Order invariant: PR flow precedes direct-push fallback
  const prCreateIdx = jobBlock.indexOf('gh pr create --repo "$TAP_REPO"');
  const fallbackPushIdx = jobBlock.indexOf('git -C "$TAP_DIR" push origin "HEAD:refs/heads/${default_branch}"');
  assert.ok(prCreateIdx > 0 && fallbackPushIdx > prCreateIdx, 'direct push must only occur as fallback after gh pr create');
});

test('#778 & #779: docs/ci.md and SECURITY.md document tag creation restriction and companion-repo rulesets', () => {
  const ciDoc = read('docs', 'ci.md');
  const securityDoc = read('SECURITY.md');

  for (const [name, text] of [
    ['docs/ci.md', ciDoc],
    ['SECURITY.md', securityDoc],
  ]) {
    // #779 tag creation restriction
    assert.ok(text.includes('Org: Restrict release tag creation'), `${name} must document Org: Restrict release tag creation`);
    assert.ok(text.includes('refs/tags/v*'), `${name} must document refs/tags/v* tag pattern`);
    assert.ok(text.includes('Organization Admin'), `${name} must document Organization Admin bypass`);
    assert.match(text, /immutable/i, `${name} must mention immutable releases`);
    assert.match(text, /zero-bypass/i, `${name} must mention zero-bypass tag rulesets`);

    // #778 companion-repo rulesets, PR-based tap bump, and GitHub App token evaluation
    assert.ok(text.includes('littledog-inds/.github'), `${name} must document littledog-inds/.github ruleset`);
    assert.ok(text.includes('littledog-inds/homebrew-tap'), `${name} must document littledog-inds/homebrew-tap ruleset`);
    assert.ok(text.includes('Formula validation'), `${name} must document Formula validation check`);
    assert.ok(text.includes('ruby -c'), `${name} must document ruby -c`);
    assert.ok(text.includes('brew audit --strict'), `${name} must document brew audit --strict`);
    assert.ok(text.includes('brew install'), `${name} must document brew install`);
    assert.ok(text.includes('brew test'), `${name} must document brew test`);
    assert.ok(text.includes('actionlint'), `${name} must document actionlint`);
    assert.ok(text.includes('zizmor'), `${name} must document zizmor`);
    assert.ok(text.includes('bump/harness-mgr-v<version>'), `${name} must document bump/harness-mgr-v<version> PR branch`);
    assert.ok(text.includes('actions/create-github-app-token'), `${name} must include actions/create-github-app-token evaluation note`);
  }
});
});
