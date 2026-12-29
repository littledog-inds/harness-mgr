import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  AC_GATE_MARKER,
  PENDING_CI_NOTE_PREFIX,
  computeCriterionHash,
  extractCriteriaByHash,
  isAuthenticBotGateComment,
  isCiVerificationCriterion,
  isValidRepo,
  normalizeApiBase,
  parseGateMetadata,
  reconcilePendingCiComment,
  reconcilePrPendingCi,
  redactTokens,
  resolveCriterionVerdict,
  runCli,
  serializeGateMetadata,
  summarizeCiStatus,
  waitForActivePrGateRuns,
} from '../../scripts/pr-ac-gate-pending.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const readRepo = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

const HEAD_SHA = 'c'.repeat(40);
const BASE_SHA = 'd'.repeat(40);

function buildSampleGateComment({
  prNumber = 1175,
  headSha = HEAD_SHA,
  baseSha = BASE_SHA,
  runId = 50018064066,
  ciLine = '- **CI checks observed:** 14 passed, 0 failed, 15 pending, 3 skipped',
  rows = [
    {
      issue: 1174,
      text: "Normalize e.symlinkTarget via path.resolve() in test/backup-win20-junction-1166.test.js and test/skill-size-732.test.js while asserting kind === 'symlink', exac",
      fullText: "Normalize e.symlinkTarget via path.resolve() in test/backup-win20-junction-1166.test.js and test/skill-size-732.test.js while asserting kind === 'symlink', exact path.",
      verdict: 'PASS',
      confidence: 0.72,
      evidence: 'Jev calibrated noul=0.72 (4 changed file(s), 3 test file(s), CI 14/32 passed)',
    },
    {
      issue: 1174,
      text: 'Targeted tests (backup-win20-junction-1166, skill-size-732), npm run lint, and npm run typecheck pass cleanly.',
      fullText: 'Targeted tests (backup-win20-junction-1166, skill-size-732), npm run lint, and npm run typecheck pass cleanly.',
      verdict: 'FAIL',
      confidence: 0.04,
      evidence: 'Jev calibrated noul=0.04 (4 changed file(s), 3 test file(s), CI 14/32 passed)',
    },
  ],
  metaRows = null,
} = {}) {
  const meta = {
    v: 1,
    headSha,
    baseSha,
    prNumber,
    runId,
    runAttempt: 1,
    lifecyclePassed: true,
    evaluator: 'jev',
    overflowCount: 0,
    criteria:
      metaRows ||
      rows.map((r) => ({
        issue: r.issue,
        hash: computeCriterionHash(r.issue, r.fullText ?? r.text),
        verdict: r.verdict,
        confidence: r.confidence,
      })),
  };

  const lines = [
    AC_GATE_MARKER,
    `**PR Lifecycle & AC Gate (2026-12-17 · commit \`${headSha.slice(0, 7)}\` · Jev (\`jev-1.14.0\`)):**`,
    '',
    '### Lifecycle checks',
    '- **Linked closing issues:** #1174',
    '- **#1174 triage:** PASS',
    ...(ciLine ? [ciLine] : []),
    '',
    '### Acceptance criteria evaluation',
    '| Issue | Criterion | Verdict | Confidence | Evidence |',
    '| --- | --- | --- | --- | --- |',
    ...rows.map((r) => `| #${r.issue} | ${r.text} | **${r.verdict}** | ${Math.round(r.confidence * 100)}% | ${r.evidence} |`),
    '',
    '_Enforcement: lifecycle=required, AC=shadow. Automated by GitHub Actions — author checkboxes are never trusted._',
    serializeGateMetadata(meta),
  ];
  return lines.join('\n');
}

test('#1179: pr-ac-gate.yml separates PR and CI-refresh concurrency queues, runs immediately on pull_request, and refreshes on CI completion', () => {
  const yml = readRepo('.github', 'workflows', 'pr-ac-gate.yml');
  const docs = readRepo('docs', 'ci.md');

  // Triggers: pull_request + workflow_run for CI completion.
  assert.match(yml, /pull_request:\n {4}types: \[opened, edited, reopened, synchronize, labeled, unlabeled\]/);
  assert.match(yml, /workflow_run: # zizmor: ignore\[dangerous-triggers\] \S.{10,}\n {4}workflows: \[CI\]\n {4}types: \[completed\]/);

  // Separate concurrency queues by event_name so workflow_run can never displace a queued pull_request run.
  assert.match(yml, /group: pr-ac-gate-\$\{\{ github\.event_name \}\}-/);
  assert.match(yml, /cancel-in-progress: true/);

  // Required pr-ac-gate job runs immediately on pull_request (no `needs:`, no shared comment lock).
  const prGateStart = yml.indexOf('\n  pr-ac-gate:\n');
  const reconcileStart = yml.indexOf('\n  reconcile-pending-ci:\n');
  const waitStart = yml.indexOf('\n  wait-for-active-pr-gate:\n');
  const refreshStart = yml.indexOf('\n  pr-ac-gate-refresh:\n');
  assert.ok(
    prGateStart > 0 && reconcileStart > prGateStart && waitStart > reconcileStart && refreshStart > waitStart,
    'expected pr-ac-gate, reconcile-pending-ci, wait-for-active-pr-gate, and pr-ac-gate-refresh jobs',
  );
  const prGateBlock = yml.slice(prGateStart, reconcileStart);
  const reconcileBlock = yml.slice(reconcileStart, waitStart);
  const waitBlock = yml.slice(waitStart, refreshStart);
  const refreshBlock = yml.slice(refreshStart);

  assert.doesNotMatch(prGateBlock, /^\s+needs:/m, 'pr-ac-gate must run immediately without blocking on prior jobs');
  assert.doesNotMatch(prGateBlock, /^\s+concurrency:/m, 'pr-ac-gate must not share the comment lock with refresh jobs');
  assert.match(prGateBlock, /if: github\.event_name == 'pull_request'/);
  for (const caller of [prGateBlock, refreshBlock]) {
    assert.match(
      caller,
      /uses: littledog-inds\/\.github\/\.github\/workflows\/pr-ac-gate-reusable\.yml@[0-9a-f]{40} # (?:v\d+\.\d+\.\d+|zizmor: ignore\[ref-version-mismatch\] \S)/m,
    );
    assert.match(caller, /enforce_lifecycle: true/);
    assert.match(caller, /enforce_ac: false/);
    assert.doesNotMatch(caller, /^ +(checks|statuses):/m);
  }

  // reconcile-pending-ci and pr-ac-gate-refresh serialize comment writes per PR via job-level concurrency.
  assert.match(reconcileBlock, /^ {4}needs: \[pr-ac-gate, pr-ac-gate-refresh\]$/m);
  assert.match(reconcileBlock, /github\.event_name == 'pull_request'/);
  assert.match(reconcileBlock, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  assert.match(reconcileBlock, /group: pr-ac-gate-comment-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.pull_request\.number \|\| github\.event\.workflow_run\.pull_requests\[0\]\.number \}\}/);
  assert.match(reconcileBlock, /cancel-in-progress: false/);
  assert.match(reconcileBlock, /^ {4}timeout-minutes: 2$/m);
  assert.match(reconcileBlock, /^ {6}actions: read$/m);
  assert.match(reconcileBlock, /^ {6}checks: read$/m);
  assert.match(reconcileBlock, /^ {6}statuses: read$/m);
  assert.match(reconcileBlock, /^ {10}ref: refs\/heads\/main$/m);
  assert.match(reconcileBlock, /^ {10}persist-credentials: false$/m);
  assert.match(reconcileBlock, /^ {12}scripts\/pr-ac-gate-pending\.mjs$/m);
  assert.match(reconcileBlock, /run: node scripts\/pr-ac-gate-pending\.mjs/);

  // wait-for-active-pr-gate waits for active pull_request gate runs without holding the comment lock (avoids deadlock).
  assert.match(waitBlock, /github\.event_name == 'workflow_run'/);
  assert.doesNotMatch(waitBlock, /^\s+concurrency:/m, 'wait-for-active-pr-gate must not hold pr-ac-gate-comment lock while waiting for reconcile-pending-ci');
  assert.match(waitBlock, /^ {4}timeout-minutes: 6$/m);
  assert.match(waitBlock, /MODE: wait-pr-gate/);
  assert.match(waitBlock, /should_refresh: \$\{\{ steps\.wait\.outputs\.should_refresh \}\}/);

  // pr-ac-gate-refresh runs AFTER wait-for-active-pr-gate on every same-repo CI completion (including cancelled).
  assert.match(refreshBlock, /^ {4}needs: \[wait-for-active-pr-gate\]$/m);
  assert.match(refreshBlock, /github\.event_name == 'workflow_run'/);
  assert.match(refreshBlock, /github\.event\.workflow_run\.event == 'pull_request'/);
  assert.doesNotMatch(refreshBlock, /conclusion != 'cancelled'/, 'cancelled CI must still trigger refresh to clear PENDING');
  assert.match(refreshBlock, /github\.event\.workflow_run\.head_repository\.full_name == github\.repository/);
  assert.match(refreshBlock, /github\.event\.workflow_run\.pull_requests\[0\]\.number != null/);
  assert.match(refreshBlock, /needs\.wait-for-active-pr-gate\.outputs\.should_refresh != 'false'/);
  assert.match(refreshBlock, /group: pr-ac-gate-comment-\$\{\{ github\.repository \}\}-\$\{\{ github\.event\.workflow_run\.pull_requests\[0\]\.number \}\}/);
  assert.match(refreshBlock, /cancel-in-progress: false/);

  // docs/ci.md documents the CI completion refresh and pending-CI reconciliation.
  assert.match(docs, /pr-ac-gate\.yml.*workflow_run.*CI.*PENDING.*pr-ac-gate-pending\.mjs/s);
});

test('#1179: isCiVerificationCriterion requires an execution assertion and keeps doc/test-authoring criteria visible', () => {
  for (const text of [
    'Targeted tests, npm run lint, and npm run typecheck pass cleanly.',
    'Unit tests cover the pending-CI vs completed-CI AC verdict logic and pass npm run lint / npm test.',
    'All tests pass across macOS, Linux, and Windows.',
    'Test suite passes without regressions.',
    'CI checks pass on the PR head commit.',
    'actionlint and zizmor report zero errors.',
    'node --test test/unit/pr-ac-gate-pending.test.js passes.',
    'Build passes on Node 24.',
    'CI Gate succeeds.',
    'npm run lint and npm test are green.',
  ]) {
    assert.equal(isCiVerificationCriterion(text), true, `expected CI criterion: ${text}`);
  }

  for (const text of [
    'Document npm test in README.',
    'Add unit tests for the CI gate parser.',
    'Pass --ci-gate flag to the CLI parser.',
    'Normalize e.symlinkTarget via path.resolve() in test/backup-win20-junction-1166.test.js.',
    'Add unit tests covering edge cases for pending vs completed verdicts.',
    'Pass GITHUB_TOKEN via step env instead of inline interpolation.',
    'Update docs/ci.md workflow table with the new trigger.',
    'Bypass flag is rejected by the CLI parser.',
  ]) {
    assert.equal(isCiVerificationCriterion(text), false, `expected non-CI criterion: ${text}`);
  }
});

test('#1179: summarizeCiStatus aligns pending state with monitored CI workflow and refuses pending on incomplete evidence', () => {
  const selfRunId = 9001;
  const selfChecks = [
    {
      id: 1,
      name: 'pr-ac-gate / pr-ac-gate',
      status: 'completed',
      conclusion: 'success',
      app: { slug: 'github-actions' },
      details_url: `https://github.com/littledog-inds/harness-mgr/actions/runs/${selfRunId}/job/1`,
    },
    {
      id: 2,
      name: 'Reconcile Pending CI AC Verdicts',
      status: 'in_progress',
      conclusion: null,
      app: { slug: 'github-actions' },
      details_url: `https://github.com/littledog-inds/harness-mgr/actions/runs/${selfRunId}/job/2`,
    },
  ];

  // Monitored CI workflow in_progress -> pending.
  const pending = summarizeCiStatus(
    [
      ...selfChecks,
      { id: 10, name: 'Lint & Typecheck', status: 'completed', conclusion: 'success', details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/10' },
      { id: 11, name: 'Test (ubuntu-latest)', status: 'in_progress', conclusion: null, details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/11' },
      { id: 11, name: 'Test (ubuntu-latest)', status: 'in_progress', conclusion: null, details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/11' },
    ],
    { state: 'pending', statuses: [] },
    { selfRunId, monitoredWorkflowRuns: [{ id: 500, status: 'in_progress', conclusion: null }] },
  );
  assert.equal(pending.state, 'pending');
  assert.deepEqual(pending.counts, { passed: 1, failed: 0, pending: 1, skipped: 0 });

  // Monitored CI already succeeded, while an unrelated external status is still pending -> NOT pending (no refresh would fire).
  const externalOnlyPending = summarizeCiStatus(
    [
      ...selfChecks,
      { id: 20, name: 'CI Gate', status: 'completed', conclusion: 'success', details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/20' },
    ],
    { state: 'pending', statuses: [{ context: 'external/deploy-preview', state: 'pending' }] },
    { selfRunId, monitoredWorkflowRuns: [{ id: 500, status: 'completed', conclusion: 'success' }] },
  );
  assert.equal(externalOnlyPending.state, 'unavailable');

  // Monitored CI cancelled -> cancelled (never pending!).
  const cancelled = summarizeCiStatus(
    [...selfChecks, { id: 25, name: 'Lint', status: 'completed', conclusion: 'success' }],
    { state: 'success', statuses: [] },
    { selfRunId, monitoredWorkflowRuns: [{ id: 500, status: 'completed', conclusion: 'cancelled' }] },
  );
  assert.equal(cancelled.state, 'cancelled');

  // Failed CI check alongside pending checks -> failed (never masked as pending!).
  const failedWithPending = summarizeCiStatus(
    [
      ...selfChecks,
      { id: 30, name: 'Lint', status: 'completed', conclusion: 'failure', details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/30' },
      { id: 31, name: 'Test (macos-latest)', status: 'queued', conclusion: null, details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/31' },
    ],
    { state: 'pending', statuses: [] },
    { selfRunId, monitoredWorkflowRuns: [{ id: 500, status: 'in_progress', conclusion: null }] },
  );
  assert.equal(failedWithPending.state, 'failed');

  // Unavailable commit status (statusAvailable: false) -> unavailable, never pending!
  const missingStatus = summarizeCiStatus(
    [{ id: 32, name: 'Test', status: 'queued', conclusion: null }],
    null,
    { statusAvailable: false },
  );
  assert.equal(missingStatus.state, 'unavailable');

  // Truncated check-run pagination (incomplete: true) -> unavailable, never pending!
  const truncated = summarizeCiStatus(
    [{ id: 33, name: 'Test', status: 'queued', conclusion: null }],
    { state: 'pending', statuses: [] },
    { incomplete: true },
  );
  assert.equal(truncated.state, 'unavailable');

  // Unavailable check-runs -> unavailable.
  const unavailable = summarizeCiStatus([], null, { available: false });
  assert.equal(unavailable.state, 'unavailable');
});

test('#1179: resolveCriterionVerdict transitions pending CI criteria to PENDING and promotes only completed pure checks', () => {
  const ciCrit = 'Targeted tests, npm run lint, and npm run typecheck pass cleanly.';
  const codeCrit = 'Add workflow_run trigger to .github/workflows/pr-ac-gate.yml.';

  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'FAIL', ciState: 'pending' }), 'PENDING');
  assert.equal(resolveCriterionVerdict({ criterionText: codeCrit, baseVerdict: 'FAIL', ciState: 'pending' }), 'FAIL');
  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'PASS', ciState: 'pending' }), 'PASS');
  assert.equal(resolveCriterionVerdict({ criterionText: codeCrit, baseVerdict: 'PASS', ciState: 'pending' }), 'PASS');

  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'PASS', ciState: 'passed' }), 'PASS');
  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'FAIL', ciState: 'passed' }), 'PASS');
  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'FAIL', ciState: 'failed' }), 'FAIL');
  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'FAIL', ciState: 'cancelled' }), 'FAIL');
  assert.equal(resolveCriterionVerdict({ criterionText: ciCrit, baseVerdict: 'FAIL', ciState: 'unavailable' }), 'FAIL');
});

test('#1179: reconcilePendingCiComment marks in-flight CI FAIL rows PENDING, preserves non-CI rows, and stays idempotent', () => {
  const comment = buildSampleGateComment();
  const pendingCi = summarizeCiStatus([
    { id: 1, name: 'Lint', status: 'completed', conclusion: 'success' },
    { id: 2, name: 'Test (macos-latest)', status: 'in_progress', conclusion: null },
    { id: 3, name: 'Test (windows-latest)', status: 'queued', conclusion: null },
  ]);
  assert.equal(pendingCi.state, 'pending');

  const first = reconcilePendingCiComment(comment, pendingCi);
  assert.equal(first.changed, true);
  assert.equal(first.pendingCount, 1);
  assert.equal(first.reason, 'marked-pending');

  assert.match(first.body, /\| #1174 \| Normalize e\.symlinkTarget[^|]+\| \*\*PASS\*\* \| 72% \|/);
  assert.match(first.body, /\| #1174 \| Targeted tests[^|]+\| \*\*PENDING\*\* \| — \| CI checks still running \(1 passed, 2 pending\); will re-evaluate automatically when CI completes \|/);
  assert.match(first.body, /- \*\*CI checks observed:\*\* 1 passed, 0 failed, 2 pending/);
  assert.ok(first.body.includes(PENDING_CI_NOTE_PREFIX));

  const parsedMeta = parseGateMetadata(first.body);
  assert.ok(parsedMeta, 'reconciled comment metadata must remain strictly parseable');
  assert.equal(parsedMeta.criteria[0].verdict, 'PASS');
  assert.equal(parsedMeta.criteria[0].confidence, 0.72);
  assert.equal(parsedMeta.criteria[1].verdict, 'UNVERIFIED');
  assert.equal(parsedMeta.criteria[1].confidence, 0);

  // Idempotent on second pass.
  const second = reconcilePendingCiComment(first.body, pendingCi);
  assert.equal(second.changed, false);
  assert.equal(second.pendingCount, 0);
  assert.equal(second.body.split(PENDING_CI_NOTE_PREFIX).length - 1, 1);

  // Completed or failed CI leaves comment untouched.
  const passedCi = summarizeCiStatus([{ id: 1, name: 'CI Gate', status: 'completed', conclusion: 'success' }]);
  assert.equal(reconcilePendingCiComment(comment, passedCi).changed, false);

  const failedCi = summarizeCiStatus([
    { id: 1, name: 'Lint', status: 'completed', conclusion: 'failure' },
    { id: 2, name: 'Test', status: 'in_progress', conclusion: null },
  ]);
  assert.equal(reconcilePendingCiComment(comment, failedCi).changed, false);
});

test('#1179: reconcilePendingCiComment handles pipe-vs-slash colliding table rows without mutating sibling PASS metadata', () => {
  const pipeText = 'npm run lint | npm test passes';
  const slashText = 'npm run lint / npm test passes';
  const renderedBoth = 'npm run lint / npm test passes';

  const comment = buildSampleGateComment({
    rows: [
      {
        issue: 1179,
        text: renderedBoth,
        fullText: pipeText,
        verdict: 'FAIL',
        confidence: 0.04,
        evidence: 'Jev calibrated noul=0.04 (CI 2/10 passed)',
      },
      {
        issue: 1179,
        text: renderedBoth,
        fullText: slashText,
        verdict: 'PASS',
        confidence: 0.91,
        evidence: 'Jev calibrated noul=0.91 (CI 2/10 passed)',
      },
    ],
  });

  const pendingCi = summarizeCiStatus([{ id: 1, name: 'Test', status: 'in_progress', conclusion: null }]);
  const res = reconcilePendingCiComment(comment, pendingCi);
  assert.equal(res.changed, true);
  assert.equal(res.pendingCount, 1);

  const meta = parseGateMetadata(res.body);
  assert.ok(meta);
  assert.equal(meta.criteria[0].hash, computeCriterionHash(1179, pipeText));
  assert.equal(meta.criteria[0].verdict, 'UNVERIFIED', 'row 0 FAIL metadata must become UNVERIFIED');
  assert.equal(meta.criteria[1].hash, computeCriterionHash(1179, slashText));
  assert.equal(meta.criteria[1].verdict, 'PASS', 'row 1 PASS metadata must never be clobbered');
  assert.equal(meta.criteria[1].confidence, 0.91);

  // Out-of-order ambiguous FAIL entries with identical rendered text are skipped rather than mutating wrong metadata.
  const fullCriteriaByKey = extractCriteriaByHash(1179, `- [ ] ${pipeText}\n- [ ] ${slashText}`);
  const ambiguousComment = buildSampleGateComment({
    rows: [
      { issue: 1179, text: 'Some earlier non-CI item', fullText: 'Some earlier non-CI item', verdict: 'PASS', confidence: 0.9, evidence: 'ok' },
      { issue: 1179, text: renderedBoth, fullText: pipeText, verdict: 'FAIL', confidence: 0.04, evidence: 'fail' },
    ],
    metaRows: [
      { issue: 1179, hash: computeCriterionHash(1179, pipeText), verdict: 'FAIL', confidence: 0.04 },
      { issue: 1179, hash: computeCriterionHash(1179, slashText), verdict: 'FAIL', confidence: 0.04 },
    ],
  });
  const ambigRes = reconcilePendingCiComment(ambiguousComment, pendingCi, { fullCriteriaByKey });
  assert.equal(ambigRes.changed, false);
  assert.equal(ambigRes.pendingCount, 0);
});

test('#1179: reconcilePendingCiComment resolves >160-char truncated CI criteria via full issue text and never hides non-CI FAIL rows', () => {
  const longCiFull =
    'Every single integration scenario across Linux, macOS, Windows, and WSL executes deterministically inside the isolated sandbox fixture directory with zero leftover temp handles and passes npm run lint and npm test.';
  const truncatedCi = longCiFull.slice(0, 160).trim();
  assert.equal(isCiVerificationCriterion(truncatedCi), false, 'sanity: CI keywords appear past char 160');

  const nonCiFull = 'Document npm test in README and add unit tests for the CI gate parser.';
  assert.equal(isCiVerificationCriterion(nonCiFull), false, 'sanity: doc/test-authoring criterion is non-CI');

  const comment = buildSampleGateComment({
    rows: [
      {
        issue: 1179,
        text: truncatedCi,
        fullText: longCiFull,
        verdict: 'FAIL',
        confidence: 0.05,
        evidence: 'Jev calibrated noul=0.05 (CI 2/10 passed)',
      },
      {
        issue: 1179,
        text: nonCiFull,
        fullText: nonCiFull,
        verdict: 'FAIL',
        confidence: 0.12,
        evidence: 'Jev calibrated noul=0.12 (missing README update)',
      },
    ],
  });

  const issueBody = ['## Acceptance Criteria', `- [ ] ${longCiFull}`, `- [ ] ${nonCiFull}`].join('\n');
  const fullCriteriaByKey = extractCriteriaByHash(1179, issueBody);

  const pendingCi = summarizeCiStatus([
    { id: 1, name: 'Lint', status: 'completed', conclusion: 'success' },
    { id: 2, name: 'Tests', status: 'in_progress', conclusion: null },
  ]);
  const res = reconcilePendingCiComment(comment, pendingCi, { fullCriteriaByKey });
  assert.equal(res.changed, true);
  assert.equal(res.pendingCount, 1);
  assert.match(res.body, /\| #1179 \| Every single integration scenario[^|]+\| \*\*PENDING\*\* \| — \|/);
  assert.match(res.body, /\| #1179 \| Document npm test in README[^|]+\| \*\*FAIL\*\* \| 12% \|/);
});

test('#1179: reconcilePrPendingCi patches authentic bot comment during CI and guards stale/incomplete states', async () => {
  const initialBody = buildSampleGateComment();
  const spoofedBody = buildSampleGateComment({ runId: 999 });
  const patches = [];

  const makeFetch = ({
    prState = 'open',
    headSha = HEAD_SHA,
    secondHeadSha = headSha,
    commentBody = initialBody,
    liveCommentBody = commentBody,
    checkRunsStatus = 200,
    commitStatusStatus = 200,
    commitStatusBody = { state: 'pending', statuses: [] },
    workflowRunsStatus = 200,
    workflowRuns = [{ id: 500, status: 'in_progress', conclusion: null }],
    secondWorkflowRuns = workflowRuns,
    checkRuns = [
      { id: 1, name: 'Lint', status: 'completed', conclusion: 'success', details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/1' },
      { id: 2, name: 'Test (windows)', status: 'in_progress', conclusion: null, details_url: 'https://github.com/littledog-inds/harness-mgr/actions/runs/500/job/2' },
    ],
    secondCheckRuns = checkRuns,
  } = {}) => {
    let prFetches = 0;
    let wfFetches = 0;
    let checkFetches = 0;
    return async (url, init = {}) => {
      const method = (init.method || 'GET').toUpperCase();
      const u = String(url);
      if (method === 'GET' && u.endsWith('/pulls/1175')) {
        prFetches += 1;
        const sha = prFetches === 1 ? headSha : secondHeadSha;
        return new Response(JSON.stringify({ state: prState, head: { sha } }), { status: 200 });
      }
      if (method === 'GET' && u.includes('/issues/1175/comments')) {
        return new Response(
          JSON.stringify([
            { id: 700, user: { login: 'github-actions[bot]' }, body: commentBody },
            { id: 701, user: { login: 'untrusted-user' }, body: spoofedBody },
          ]),
          { status: 200 },
        );
      }
      if (method === 'GET' && u.endsWith('/issues/comments/700')) {
        return new Response(JSON.stringify({ id: 700, user: { login: 'github-actions[bot]' }, body: liveCommentBody }), {
          status: 200,
        });
      }
      if (method === 'GET' && u.includes(`/commits/${headSha}/check-runs`)) {
        checkFetches += 1;
        const runs = checkFetches === 1 ? checkRuns : secondCheckRuns;
        return new Response(
          JSON.stringify(checkRunsStatus === 200 ? { total_count: runs.length, check_runs: runs } : { message: 'forbidden' }),
          { status: checkRunsStatus },
        );
      }
      if (method === 'GET' && u.includes(`/commits/${headSha}/status`)) {
        return new Response(JSON.stringify(commitStatusStatus === 200 ? commitStatusBody : { message: 'forbidden' }), {
          status: commitStatusStatus,
        });
      }
      if (method === 'GET' && u.includes('/actions/workflows/ci.yml/runs')) {
        wfFetches += 1;
        const runs = wfFetches === 1 ? workflowRuns : secondWorkflowRuns;
        return new Response(
          JSON.stringify(workflowRunsStatus === 200 ? { workflow_runs: runs } : { message: 'forbidden' }),
          { status: workflowRunsStatus },
        );
      }
      if (method === 'GET' && u.endsWith('/issues/1174')) {
        return new Response(JSON.stringify({ number: 1174, body: '' }), { status: 200 });
      }
      if (method === 'PATCH' && u.endsWith('/issues/comments/700')) {
        patches.push(JSON.parse(String(init.body)));
        return new Response(JSON.stringify({ id: 700 }), { status: 200 });
      }
      return new Response(JSON.stringify({ message: `unexpected ${method} ${u}` }), { status: 404 });
    };
  };

  // Happy path: monitored CI is in_progress -> patches authentic bot comment #700 (ignores spoofed #701).
  const okRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    selfRunId: 50018064066,
    fetchImpl: makeFetch(),
  });
  assert.equal(okRes.updated, true);
  assert.equal(okRes.commentId, 700);
  assert.equal(okRes.pendingCount, 1);
  assert.equal(patches.length, 1);
  assert.match(patches[0].body, /\*\*PENDING\*\*/);

  // Completed passing CI (even with an unrelated pending external status) -> never patches!
  patches.length = 0;
  const doneRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    fetchImpl: makeFetch({
      checkRuns: [{ id: 1, name: 'CI Gate', status: 'completed', conclusion: 'success' }],
      commitStatusBody: { state: 'pending', statuses: [{ context: 'external/preview', state: 'pending' }] },
      workflowRuns: [{ id: 500, status: 'completed', conclusion: 'success' }],
    }),
  });
  assert.equal(doneRes.updated, false);
  assert.equal(doneRes.reason, 'ci-unavailable');
  assert.equal(patches.length, 0);

  // 403 on commit status -> unavailable, never hides a potentially failing commit status as PENDING!
  const forbiddenStatusRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    fetchImpl: makeFetch({ commitStatusStatus: 403 }),
  });
  assert.equal(forbiddenStatusRes.updated, false);
  assert.equal(forbiddenStatusRes.reason, 'ci-unavailable');
  assert.equal(patches.length, 0);

  // 403 on check-runs -> unavailable.
  const forbiddenChecksRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    fetchImpl: makeFetch({ checkRunsStatus: 403 }),
  });
  assert.equal(forbiddenChecksRes.updated, false);
  assert.equal(forbiddenChecksRes.reason, 'ci-unavailable');
  assert.equal(patches.length, 0);

  // 403 on monitored workflow runs -> unavailable.
  const forbiddenWorkflowRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    fetchImpl: makeFetch({ workflowRunsStatus: 403 }),
  });
  assert.equal(forbiddenWorkflowRes.updated, false);
  assert.equal(forbiddenWorkflowRes.reason, 'ci-unavailable');
  assert.equal(patches.length, 0);

  // Mid-run push (head SHA moved before PATCH) -> discards stale update!
  const staleRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    fetchImpl: makeFetch({ secondHeadSha: 'a'.repeat(40) }),
  });
  assert.equal(staleRes.updated, false);
  assert.equal(staleRes.reason, 'stale-pr-state');
  assert.equal(patches.length, 0);

  // Concurrent CI refresh updated comment #700 to Run 11 PASS while Run 10 fetched issues -> aborts without overwriting!
  const refreshedRun11Body = buildSampleGateComment({
    runId: 50018064067,
    ciLine: '- **CI checks observed:** 32 passed, 0 failed, 0 pending',
    rows: [
      {
        issue: 1174,
        text: "Normalize e.symlinkTarget via path.resolve() in test/backup-win20-junction-1166.test.js and test/skill-size-732.test.js while asserting kind === 'symlink', exac",
        fullText: "Normalize e.symlinkTarget via path.resolve() in test/backup-win20-junction-1166.test.js and test/skill-size-732.test.js while asserting kind === 'symlink', exact path.",
        verdict: 'PASS',
        confidence: 0.72,
        evidence: 'Jev calibrated noul=0.72 (CI 32/32 passed)',
      },
      {
        issue: 1174,
        text: 'Targeted tests (backup-win20-junction-1166, skill-size-732), npm run lint, and npm run typecheck pass cleanly.',
        fullText: 'Targeted tests (backup-win20-junction-1166, skill-size-732), npm run lint, and npm run typecheck pass cleanly.',
        verdict: 'PASS',
        confidence: 0.94,
        evidence: 'Jev calibrated noul=0.94 (CI 32/32 passed)',
      },
    ],
  });
  const commentRaceRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    selfRunId: 50018064066,
    fetchImpl: makeFetch({ liveCommentBody: refreshedRun11Body }),
  });
  assert.equal(commentRaceRes.updated, false);
  assert.equal(commentRaceRes.reason, 'comment-changed');
  assert.equal(patches.length, 0);

  // CI finishes mid-flight before PATCH even if comment hasn't changed yet -> aborts without patching!
  const ciFinishedMidFlightRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    selfRunId: 50018064066,
    fetchImpl: makeFetch({
      secondCheckRuns: [{ id: 1, name: 'CI Gate', status: 'completed', conclusion: 'success' }],
      secondWorkflowRuns: [{ id: 500, status: 'completed', conclusion: 'success' }],
    }),
  });
  assert.equal(ciFinishedMidFlightRes.updated, false);
  assert.equal(ciFinishedMidFlightRes.reason, 'ci-passed');
  assert.equal(patches.length, 0);

  // Comment already owned by newer gate run -> aborts immediately as stale-gate-run!
  const newerRunRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    expectedHeadSha: HEAD_SHA,
    selfRunId: 50018064066,
    fetchImpl: makeFetch({ commentBody: refreshedRun11Body }),
  });
  assert.equal(newerRunRes.updated, false);
  assert.equal(newerRunRes.reason, 'stale-gate-run');
  assert.equal(patches.length, 0);

  // Closed PR -> skips without patching.
  const closedRes = await reconcilePrPendingCi({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    fetchImpl: makeFetch({ prState: 'closed' }),
  });
  assert.equal(closedRes.updated, false);
  assert.equal(closedRes.reason, 'pr-not-open');
  assert.equal(patches.length, 0);
});

test('#1179: validation helpers, authentic bot check, and runCli secret redaction', async () => {
  assert.equal(normalizeApiBase('https://api.github.com/'), 'https://api.github.com');
  assert.equal(normalizeApiBase('http://127.0.0.1:4000/'), 'http://127.0.0.1:4000');
  assert.equal(normalizeApiBase('http://example.com'), null);
  assert.equal(normalizeApiBase('https://user:pass@api.github.com'), null);

  assert.equal(isValidRepo('littledog-inds/harness-mgr'), true);
  assert.equal(isValidRepo('../evil'), false);
  assert.equal(isValidRepo('owner/..'), false);

  assert.equal(isAuthenticBotGateComment({ user: { login: 'github-actions[bot]' }, body: `${AC_GATE_MARKER}\nok` }), true);
  assert.equal(isAuthenticBotGateComment({ user: { login: 'someone' }, body: `${AC_GATE_MARKER}\nok` }), false);

  const secret = 'ghs_super_secret_token_value_999';
  assert.equal(redactTokens(`Error with ${secret} leaked`, [secret]), 'Error with [REDACTED] leaked');

  const warnings = [];
  const res = await runCli({
    env: {
      GITHUB_TOKEN: secret,
      REPO: 'littledog-inds/harness-mgr',
      PR_NUMBER: '1175',
      GITHUB_API_URL: 'https://api.github.com',
    },
    fetchImpl: async () => {
      throw new Error(`network failure using ${secret}`);
    },
    warn: (m) => warnings.push(m),
    log: () => {},
  });
  assert.equal(res.ok, false);
  assert.equal(res.reason, 'error');
  assert.equal(warnings.length, 1);
  assert.ok(!warnings[0].includes(secret), 'runCli warnings must redact tokens');
  assert.ok(warnings[0].includes('[REDACTED]'));
});

test('#1179: waitForActivePrGateRuns serializes CI refresh after in-flight pull_request gate writes and skips stale/closed PRs', async (t) => {
  // Simulate PR edit starting pull_request gate run #10 while CI completes:
  // Poll 1: run #10 is in_progress -> waitForActivePrGateRuns sleeps instead of starting refresh early.
  // Poll 2: run #10 wrote earlier FAIL and completed -> waitForActivePrGateRuns settles so refresh writes PASS last.
  const writeTimeline = [];
  let pollCount = 0;
  let now = 1000;
  const slept = [];

  const fetchRace = async (url) => {
    const u = String(url);
    if (u.endsWith('/pulls/1175')) {
      return new Response(JSON.stringify({ state: 'open', head: { sha: HEAD_SHA } }), { status: 200 });
    }
    if (u.includes('/actions/workflows/pr-ac-gate.yml/runs')) {
      pollCount += 1;
      if (pollCount === 1) {
        return new Response(JSON.stringify({ workflow_runs: [{ id: 10, status: 'in_progress' }] }), { status: 200 });
      }
      writeTimeline.push('run-10-pr-gate-completed-fail');
      return new Response(JSON.stringify({ workflow_runs: [{ id: 10, status: 'completed', conclusion: 'success' }] }), {
        status: 200,
      });
    }
    return new Response(JSON.stringify({ message: `unexpected ${u}` }), { status: 404 });
  };

  const settled = await waitForActivePrGateRuns({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    headSha: HEAD_SHA,
    maxWaitMs: 30_000,
    pollIntervalMs: 5_000,
    fetchImpl: fetchRace,
    nowImpl: () => now,
    sleepImpl: async (ms) => {
      slept.push(ms);
      now += ms;
    },
  });
  if (settled.shouldRefresh) writeTimeline.push('run-11-ci-refresh-pass');
  assert.equal(settled.shouldRefresh, true);
  assert.equal(settled.reason, 'settled');
  assert.deepEqual(slept, [5_000]);
  assert.deepEqual(writeTimeline, ['run-10-pr-gate-completed-fail', 'run-11-ci-refresh-pass']);

  // Head SHA advanced while waiting -> skip stale refresh immediately.
  const moved = await waitForActivePrGateRuns({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    headSha: HEAD_SHA,
    fetchImpl: async () => new Response(JSON.stringify({ state: 'open', head: { sha: 'b'.repeat(40) } }), { status: 200 }),
  });
  assert.equal(moved.shouldRefresh, false);
  assert.equal(moved.reason, 'head-sha-moved');

  // Closed PR -> skip refresh immediately.
  const closed = await waitForActivePrGateRuns({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    headSha: HEAD_SHA,
    fetchImpl: async () => new Response(JSON.stringify({ state: 'closed', head: { sha: HEAD_SHA } }), { status: 200 }),
  });
  assert.equal(closed.shouldRefresh, false);
  assert.equal(closed.reason, 'pr-not-open');

  // Timeout while run stays active -> fail-open shouldRefresh=true.
  let tNow = 0;
  const timedOut = await waitForActivePrGateRuns({
    token: 'ghs_test_secret_token_123456',
    repo: 'littledog-inds/harness-mgr',
    prNumber: 1175,
    headSha: HEAD_SHA,
    maxWaitMs: 1000,
    pollIntervalMs: 500,
    fetchImpl: async (url) => {
      if (String(url).endsWith('/pulls/1175')) {
        return new Response(JSON.stringify({ state: 'open', head: { sha: HEAD_SHA } }), { status: 200 });
      }
      return new Response(JSON.stringify({ workflow_runs: [{ id: 10, status: 'in_progress' }] }), { status: 200 });
    },
    nowImpl: () => tNow,
    sleepImpl: async (ms) => {
      tNow += ms;
    },
  });
  assert.equal(timedOut.shouldRefresh, true);
  assert.equal(timedOut.reason, 'wait-timeout');
  assert.deepEqual(timedOut.activeRunIds, [10]);

  // CLI MODE=wait-pr-gate writes should_refresh output cleanly.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pr-ac-gate-1179-'));
  t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const ghOut = path.join(tmpDir, 'gh-output.txt');
  fs.writeFileSync(ghOut, '', 'utf8');
  const cliWait = await runCli({
    env: {
      MODE: 'wait-pr-gate',
      GITHUB_TOKEN: 'ghs_test_secret_token_123456',
      REPO: 'littledog-inds/harness-mgr',
      PR_NUMBER: '1175',
      HEAD_SHA,
      GITHUB_OUTPUT: ghOut,
    },
    fetchImpl: async () => new Response(JSON.stringify({ state: 'closed', head: { sha: HEAD_SHA } }), { status: 200 }),
    log: () => {},
    warn: () => {},
  });
  assert.equal(cliWait.ok, true);
  assert.equal(cliWait.shouldRefresh, false);
  assert.equal(fs.readFileSync(ghOut, 'utf8'), 'should_refresh=false\n');
});
