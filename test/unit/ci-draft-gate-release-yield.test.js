import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

test('#1012: ci.yml triggers on ready_for_review and gates heavy macOS/E2E legs on non-draft PRs', () => {
  const onBlock = ciYml.slice(ciYml.indexOf('\non:\n'), ciYml.indexOf('\npermissions:\n'));
  assert.match(onBlock, /\n {2}pull_request:\n {4}types: \[opened, synchronize, reopened, ready_for_review\]\n/);
  assert.doesNotMatch(onBlock, /\bpaths(?:-ignore)?:/);

  const macos = jobBlock('test-macos', ciYml);
  assert.match(
    macos,
    /\n {4}if: github\.event_name != 'merge_group' && github\.event_name != 'push' && needs\.changes\.outputs\.docs_only != 'true' && \(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false\)\n/
  );

  const windows = jobBlock('test-windows', ciYml);
  assert.match(
    windows,
    /\n {4}if: needs\.changes\.outputs\.docs_only != 'true' && \(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false\)\n/
  );

  const hostile = jobBlock('hostile-env', ciYml);
  assert.match(
    hostile,
    /\n {4}if: github\.event_name != 'push' && needs\.changes\.outputs\.docs_only != 'true' && needs\.changes\.outputs\.hostile_env_relevant != 'false' && \(github\.event_name != 'pull_request' \|\| github\.event\.pull_request\.draft == false\)\n/
  );

  const prepublish = jobBlock('prepublish-e2e', ciYml);
  assert.match(
    prepublish,
    /\n {4}if: github\.event_name != 'merge_group' && \(github\.event_name != 'pull_request' \|\| \(github\.event\.pull_request\.draft == false && needs\.static-analysis\.outputs\.installer_changed == 'true'\)\)\n/
  );

  // Fast Ubuntu + Fuzz Monkey feedback still runs on Draft PRs.
  for (const fastJob of ['test', 'fuzz-monkey-lifecycle']) {
    const block = jobBlock(fastJob, ciYml);
    assert.doesNotMatch(block, /pull_request\.draft/, `${fastJob} should still run on Draft PRs`);
  }
});

test('#1012: ci.yml and release.yml scope actions: write strictly to yield-draft-ci', () => {
  for (const [name, yml] of [['ci.yml', ciYml], ['release.yml', releaseYml]]) {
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
    assert.match(yieldBlock, /run: node scripts\/ci-yield-draft-runs\.mjs/);
  }

  // ci.yml yield-draft-ci runs only on non-draft same-repo release/* PRs and checks out main only.
  const ciYield = jobBlock('yield-draft-ci', ciYml);
  assert.match(ciYield, /github\.event_name == 'pull_request'/);
  assert.match(ciYield, /github\.event\.pull_request\.draft == false/);
  assert.match(ciYield, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(ciYield, /startsWith\(github\.head_ref, 'release\/'\)/);
  assert.match(ciYield, /ref: refs\/heads\/main/);
  assert.match(ciYield, /hashFiles\('scripts\/ci-yield-draft-runs\.mjs'\) != ''/);

  // yield-draft-ci stays outside CI Gate so a GitHub API blip never blocks a release PR.
  const gate = jobBlock('ci-gate', ciYml);
  assert.doesNotMatch(gate, /\byield-draft-ci\b/);
  assert.match(gate, /PR_DRAFT: \$\{\{ github\.event\.pull_request\.draft \}\}/);

  // release.yml yield-draft-ci uses exact event SHA and package-manager-cache: false.
  const relYield = jobBlock('yield-draft-ci', releaseYml);
  assert.match(relYield, /ref: \$\{\{ github\.sha \}\}/);
  assert.match(relYield, /package-manager-cache: false/);
});

test('#1012: CI Gate allows skipping macOS/hostile/prepublish only on Draft PRs and fails closed otherwise', (t) => {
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
        PR_DRAFT: 'false',
        DOCS_ONLY: 'false',
        HOSTILE_ENV_RELEVANT: 'true',
        HOSTILE_LONG_PATH_RELEVANT: 'true',
        INSTALLER_CHANGED: 'true',
        ...overrides,
      },
    });
    assert.ifError(res.error);
    return res;
  };

  // 1. Draft PR skipping heavy macOS / Windows / hostile-env / prepublish-e2e legs -> PASS
  const draftPass = runGate({
    PR_DRAFT: 'true',
    RESULT_TEST_MACOS: 'skipped',
    RESULT_TEST_WINDOWS: 'skipped',
    RESULT_HOSTILE_ENV: 'skipped',
    RESULT_INSTALLER: 'skipped',
  });
  assert.equal(draftPass.status, 0, draftPass.stdout + draftPass.stderr);

  // 2. Draft PR skipping fast required legs (test, fuzz-monkey, static-analysis, changes, security-lint) -> FAIL
  for (const key of ['RESULT_CHANGES', 'RESULT_STATIC_ANALYSIS', 'RESULT_SECURITY_LINT', 'RESULT_TEST', 'RESULT_FUZZ_MONKEY_LIFECYCLE']) {
    const res = runGate({
      PR_DRAFT: 'true',
      RESULT_TEST_MACOS: 'skipped',
      RESULT_TEST_WINDOWS: 'skipped',
      RESULT_HOSTILE_ENV: 'skipped',
      RESULT_INSTALLER: 'skipped',
      [key]: 'skipped',
    });
    assert.equal(res.status, 1, `Draft PR must not allow skipping ${key}`);
  }

  // 3. Draft PR with failure or cancellation on heavy legs -> STILL FAIL
  for (const key of ['RESULT_TEST_MACOS', 'RESULT_TEST_WINDOWS', 'RESULT_HOSTILE_ENV', 'RESULT_INSTALLER']) {
    for (const bad of ['failure', 'cancelled', '']) {
      const res = runGate({ PR_DRAFT: 'true', [key]: bad });
      assert.equal(res.status, 1, `Draft PR must reject ${key}=${bad}`);
    }
  }

  // 4. Ready PR (draft=false or missing/invalid PR_DRAFT) skipping any heavy leg -> FAIL
  for (const draftVal of ['false', '', 'yes', '1']) {
    for (const key of ['RESULT_TEST_MACOS', 'RESULT_TEST_WINDOWS', 'RESULT_HOSTILE_ENV', 'RESULT_INSTALLER']) {
      const res = runGate({ PR_DRAFT: draftVal, [key]: 'skipped' });
      assert.equal(res.status, 1, `Ready PR (PR_DRAFT=${draftVal}) must reject skipped ${key}`);
    }
  }

  // 5. Non-PR events MUST ignore PR_DRAFT=true (fail-closed)
  // workflow_dispatch never allows skipping any leg; push only skips redundant macOS/hostile-env (never test-windows or prepublish-e2e).
  for (const key of ['RESULT_TEST_MACOS', 'RESULT_TEST_WINDOWS', 'RESULT_HOSTILE_ENV', 'RESULT_INSTALLER']) {
    const res = runGate({ EVENT_NAME: 'workflow_dispatch', PR_DRAFT: 'true', [key]: 'skipped' });
    assert.equal(res.status, 1, `workflow_dispatch must never allow Draft skip for ${key}`);
  }
  for (const key of ['RESULT_TEST_WINDOWS', 'RESULT_INSTALLER']) {
    const res = runGate({ EVENT_NAME: 'push', PR_DRAFT: 'true', [key]: 'skipped' });
    assert.equal(res.status, 1, `push must never allow Draft skip for ${key}`);
  }
  assert.equal(
    runGate({ EVENT_NAME: 'push', RESULT_TEST_MACOS: 'skipped', RESULT_HOSTILE_ENV: 'skipped' }).status,
    0,
    'push: main permits skipping redundant test-macos and hostile-env'
  );
  const mqHostileSkip = runGate({
    EVENT_NAME: 'merge_group',
    PR_DRAFT: 'true',
    RESULT_TEST_MACOS: 'skipped',
    RESULT_INSTALLER: 'skipped',
    RESULT_HOSTILE_ENV: 'skipped',
  });
  assert.equal(mqHostileSkip.status, 1, 'merge_group must ignore PR_DRAFT=true for hostile-env');
  const mqWindowsSkip = runGate({
    EVENT_NAME: 'merge_group',
    PR_DRAFT: 'true',
    RESULT_TEST_MACOS: 'skipped',
    RESULT_INSTALLER: 'skipped',
    RESULT_TEST_WINDOWS: 'skipped',
  });
  assert.equal(mqWindowsSkip.status, 1, 'merge_group must ignore PR_DRAFT=true for test-windows');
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
  ];

  const runs = [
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
    'github.event.pull_request.draft == true',
    'yield-draft-ci',
    'scripts/ci-yield-draft-runs.mjs',
    'actions: write',
    'release/*',
    'Draft pull requests',
  ]) {
    assert.ok(ciDocs.includes(token), `docs/ci.md must document ${token}`);
  }
});
