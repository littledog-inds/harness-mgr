import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getCacheWipeLockPath } from '../../src/fs-safe.js';
import {
  CATEGORY_ACTIONABLE,
  CATEGORY_ALREADY_ADDRESSED_INFO,
  CATEGORY_NIT_DEFER,
  CATEGORY_QUESTION_HUMAN,
  CATEGORY_SECURITY_BLOCKING,
  CATEGORY_UNCLASSIFIED,
  DEFAULT_CONFIDENCE_THRESHOLD,
  DEFAULT_JEV_ENDPOINT,
  DEFAULT_JEV_MODEL,
  DEFAULT_TIMEOUT_MS,
  MAX_EXCERPT_BYTES,
  ROUTE_FIXPR,
  ROUTE_HUMAN,
  ROUTE_SKIP,
  appendJsonlSafe,
  buildJevRequestPayload,
  buildTelemetryRecord,
  decideWakeFromChoice,
  evaluateDeterministicFloor,
  normalizePrInput,
  parseChoiceAnswer,
  parseCliArgs,
  redactCommentExcerpt,
  redactSecrets,
  runCli,
  summarizeShadowTelemetry,
  triagePrComments,
  truncateUtf8Bytes,
  validateEndpointUrl,
} from '../../scripts/triage-pr-comments-jev.mjs';

const TEST_API_KEY = ['ts', 'test', 'key', 'placeholder', '123456'].join('_');

function makeTempDir(prefix = 'hm-triage-pr-1122-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeChoiceResponse(answerMap, usage = { input_tokens: 240, output_tokens: 18 }, model = DEFAULT_JEV_MODEL) {
  return {
    ok: true,
    status: 200,
    async text() {
      return JSON.stringify({ model, answers: answerMap, usage });
    },
  };
}

function makeChoiceAnswer(choice, confidence) {
  const remainder = Math.max(0, 1 - confidence) / 4;
  const probabilities = {
    [CATEGORY_ACTIONABLE]: remainder,
    [CATEGORY_SECURITY_BLOCKING]: remainder,
    [CATEGORY_QUESTION_HUMAN]: remainder,
    [CATEGORY_ALREADY_ADDRESSED_INFO]: remainder,
    [CATEGORY_NIT_DEFER]: remainder,
    [choice]: confidence,
  };
  return { type: 'choice', choice, probabilities };
}

test('#1122 defaults and package zero-dependency invariant', () => {
  assert.equal(DEFAULT_JEV_MODEL, 'jev-1.14.0');
  assert.equal(DEFAULT_JEV_ENDPOINT, 'https://api.typesafe.ai/v1/systemone');
  assert.equal(DEFAULT_CONFIDENCE_THRESHOLD, 0.8);
  assert.equal(DEFAULT_TIMEOUT_MS, 10_000);
  assert.equal(MAX_EXCERPT_BYTES, 2048);

  const pkg = JSON.parse(fs.readFileSync(new URL('../../package.json', import.meta.url), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
});

test('#1122 deterministic floor: CHANGES_REQUESTED review wakes without calling Jev', async () => {
  let fetchCalled = 0;
  const stubFetch = async () => {
    fetchCalled += 1;
    throw new Error('fetch should not be called');
  };

  const report = await triagePrComments(
    {
      repo: 'littledog-inds/harness-mgr',
      pr: 1122,
      reviews: [
        {
          id: 'rev-1',
          author: 'reviewer-alice',
          state: 'changes_requested',
          body: '',
        },
      ],
    },
    { apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );

  assert.equal(fetchCalled, 0);
  assert.equal(report.apiCalled, false);
  assert.equal(report.wake, true);
  assert.equal(report.recommendedWake, true);
  assert.equal(report.deterministicFloor, true);
  assert.deepEqual(report.floorRules, ['changes_requested_review']);
  assert.equal(report.comments.length, 1);
  assert.equal(report.comments[0].category, CATEGORY_SECURITY_BLOCKING);
  assert.equal(report.comments[0].wake, true);
  assert.equal(report.comments[0].confidence, 1);
  assert.equal(report.comments[0].source, 'deterministic_floor');
  assert.equal(report.comments[0].floorRule, 'changes_requested_review');

  // Standalone review with nested `comments: []` must preserve its top-level CHANGES_REQUESTED state.
  const reviewWithNestedComments = await triagePrComments(
    {
      id: 'rev-standalone',
      author: 'reviewer-bob',
      state: 'CHANGES_REQUESTED',
      body: 'Please fix the edge case.',
      comments: [],
    },
    { shadow: true, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(reviewWithNestedComments.wake, true);
  assert.equal(reviewWithNestedComments.recommendedWake, true);
  assert.equal(reviewWithNestedComments.deterministicFloor, true);
  assert.deepEqual(reviewWithNestedComments.floorRules, ['changes_requested_review']);
  assert.equal(reviewWithNestedComments.comments.length, 1);

  // Explicit security alert with nested `comments: []` must hit the deterministic security floor.
  const secAlertEnvelope = await triagePrComments(
    { kind: 'security_alert', comments: [] },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(secAlertEnvelope.wake, true);
  assert.equal(secAlertEnvelope.deterministicFloor, true);
  assert.deepEqual(secAlertEnvelope.floorRules, ['security_or_codeql_alert']);

  // PR lifecycle envelope (`state: 'OPEN'`, PR description `body`, `comments: []`) must NOT create a synthetic review.
  const prLifecycleEnvelope = await triagePrComments(
    { number: 1122, state: 'OPEN', body: 'Implements PR comment wake-filter.', comments: [] },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(prLifecycleEnvelope.wake, false);
  assert.equal(prLifecycleEnvelope.comments.length, 0);

  // Explicit comment with PR metadata (`pr`, `checks: []`) must NOT be discarded.
  let explicitCommentFetched = 0;
  const explicitCommentWithPrMeta = await triagePrComments(
    { pr: 7, kind: 'comment', body: 'Please fix the tests', checks: [] },
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        explicitCommentFetched += 1;
        return makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ACTIONABLE, 0.94),
        });
      },
    }
  );
  assert.equal(explicitCommentFetched, 1);
  assert.equal(explicitCommentWithPrMeta.wake, true);
  assert.equal(explicitCommentWithPrMeta.comments.length, 1);

  // Empty `reviewState: ''` and conflicting `{ reviewState: 'COMMENTED', state: 'CHANGES_REQUESTED' }` both preserve CHANGES_REQUESTED.
  for (const revInput of [
    { reviewState: '', state: 'CHANGES_REQUESTED', comments: [] },
    { reviewState: 'COMMENTED', state: 'CHANGES_REQUESTED', body: 'Nit: rename variable.' },
    { state: 'OPEN', reviewDecision: 'CHANGES_REQUESTED', comments: [] },
  ]) {
    const crReport = await triagePrComments(revInput, {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: stubFetch,
    });
    assert.equal(fetchCalled, 0);
    assert.equal(crReport.wake, true);
    assert.equal(crReport.deterministicFloor, true);
    assert.deepEqual(crReport.floorRules, ['changes_requested_review']);
  }

  // Standalone review with identical pathless comment in both `comments` and `reviewComments` deduplicates to 1 inline comment.
  const standaloneRevDupInline = await triagePrComments(
    {
      id: 'rev-standalone-dup',
      state: 'COMMENTED',
      body: 'Summary',
      comments: [{ id: 55, author: 'alice', body: 'Check edge case.' }],
      reviewComments: [{ id: 55, author: 'alice', body: 'Check edge case.' }],
    },
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95),
          comment_1: makeChoiceAnswer(CATEGORY_ACTIONABLE, 0.95),
        }),
    }
  );
  assert.equal(standaloneRevDupInline.comments.length, 2, '1 review + 1 deduplicated inline comment');

  // Scanner comment with nested `comments: []` preserves the security floor.
  const scannerWithNestedEmpty = await triagePrComments(
    { id: 23, author: 'codeql[bot]', body: 'Check', comments: [] },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(scannerWithNestedEmpty.wake, true);
  assert.equal(scannerWithNestedEmpty.deterministicFloor, true);
  assert.deepEqual(scannerWithNestedEmpty.floorRules, ['security_or_codeql_alert']);

  // Review inside `comments` array expands its nested inline comments too.
  const reviewInsideCommentsEnvelope = await triagePrComments(
    {
      pr: 1122,
      comments: [
        {
          id: 'r-in-c',
          kind: 'review',
          state: 'COMMENTED',
          body: 'Looks ok.',
          comments: [{ id: 'c-codeql-inside', author: 'codeql[bot]', body: 'Alert' }],
        },
      ],
    },
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({ comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95) }),
    }
  );
  assert.equal(reviewInsideCommentsEnvelope.wake, true);
  assert.equal(reviewInsideCommentsEnvelope.deterministicFloor, true);
  assert.deepEqual(reviewInsideCommentsEnvelope.floorRules, ['security_or_codeql_alert']);

  // GitHub `issue_comment` webhook preserves `issue.number` as `pr` when `issue.pull_request` exists.
  const issueCommentWebhook = await triagePrComments(
    {
      action: 'created',
      issue: { number: 123, pull_request: { url: 'https://api.github.com/repos/org/repo/pulls/123' } },
      comment: { id: 999, author: 'codeql[bot]', body: 'Security finding' },
    },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(issueCommentWebhook.pr, 123);
  assert.equal(issueCommentWebhook.wake, true);

  // Standalone security record (`ruleId`) matches the same deterministic alert floor as envelope form.
  const standaloneRuleAlert = await triagePrComments(
    { ruleId: 'js/missing-rate-limiting', title: 'Missing rate limiting' },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(standaloneRuleAlert.wake, true);
  assert.equal(standaloneRuleAlert.deterministicFloor, true);
  assert.deepEqual(standaloneRuleAlert.floorRules, ['security_or_codeql_alert']);

  // Review records containing nested inline `comments` normalize both review and nested comments (deduped by id).
  const nestedReviewInline = await triagePrComments(
    {
      reviews: [
        {
          id: 'r-commented',
          state: 'COMMENTED',
          body: '',
          comments: [{ id: 'inline-1', author: 'codeql[bot]', body: 'check issue' }],
        },
      ],
      reviewComments: [{ id: 'inline-1', author: 'codeql[bot]', body: 'check issue' }],
    },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: async () => makeChoiceResponse({ comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95) }) }
  );
  assert.equal(nestedReviewInline.wake, true);
  assert.equal(nestedReviewInline.deterministicFloor, true);
  assert.deepEqual(nestedReviewInline.floorRules, ['security_or_codeql_alert']);
  assert.equal(nestedReviewInline.comments.length, 2, 'duplicate inline-1 across review.comments and reviewComments must be deduped');

  // Standalone comment with `pr` and `checks: []` metadata (and no `kind` field) is preserved.
  let commentWithChecksFetched = 0;
  const standaloneWithChecks = await triagePrComments(
    { id: 1, pr: 37, body: 'Please fix the crash', checks: [] },
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        commentWithChecksFetched += 1;
        return makeChoiceResponse({ comment_0: makeChoiceAnswer(CATEGORY_ACTIONABLE, 0.95) });
      },
    }
  );
  assert.equal(commentWithChecksFetched, 1);
  assert.equal(standaloneWithChecks.pr, 37);
  assert.equal(standaloneWithChecks.wake, true);
  assert.equal(standaloneWithChecks.comments.length, 1);

  // Duplicate review IDs with disagreeing states conservatively preserve CHANGES_REQUESTED.
  const duplicateDisagree = await triagePrComments(
    {
      review: { id: 'dup-r1', author: 'lead', state: 'COMMENTED', body: 'Looking now.' },
      reviews: [{ id: 'dup-r1', author: 'lead', state: 'CHANGES_REQUESTED', body: 'Fix null check.' }],
    },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(duplicateDisagree.wake, true);
  assert.equal(duplicateDisagree.deterministicFloor, true);
  assert.deepEqual(duplicateDisagree.floorRules, ['changes_requested_review']);
  assert.equal(duplicateDisagree.comments.length, 1);

  // Array input containing a review with nested security alert comment preserves the nested alert.
  const arrayNestedAlert = await triagePrComments(
    [
      {
        id: 'r-arr',
        state: 'COMMENTED',
        body: 'General note.',
        comments: [{ id: 'c-sec-nested', author: 'codeql[bot]', body: 'Potential injection found.' }],
      },
    ],
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({ comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.96) }),
    }
  );
  assert.equal(arrayNestedAlert.wake, true);
  assert.equal(arrayNestedAlert.deterministicFloor, true);
  assert.deepEqual(arrayNestedAlert.floorRules, ['security_or_codeql_alert']);
  assert.equal(arrayNestedAlert.comments.length, 2);

  // Native GitHub CodeQL alert with `state: 'open'` triggers deterministic security floor (standalone and webhook `alert`).
  const nativeCodeqlAlert = await triagePrComments(
    {
      state: 'open',
      tool: { name: 'CodeQL' },
      rule: { id: 'js/path-injection', description: 'Uncontrolled data used in path expression' },
      most_recent_instance: {
        location: { path: 'src/a.js', start_line: 12 },
        message: { text: 'This path depends on a user-provided value.' },
      },
    },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(nativeCodeqlAlert.wake, true);
  assert.equal(nativeCodeqlAlert.deterministicFloor, true);
  assert.deepEqual(nativeCodeqlAlert.floorRules, ['security_or_codeql_alert']);

  const webhookAlert = await triagePrComments(
    {
      action: 'created',
      alert: { state: 'open', tool: { name: 'CodeQL' }, rule: { id: 'js/redos' } },
    },
    { shadow: false, apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(webhookAlert.wake, true);
  assert.equal(webhookAlert.deterministicFloor, true);

  // Issue comment and inline review comment sharing the same numeric ID stay distinct (separate GitHub ID spaces).
  const distinctIdSpaces = await triagePrComments(
    {
      pr: 1122,
      comments: [{ id: 10, author: 'alice', body: 'Thanks for the update.' }],
      reviewComments: [{ id: 10, author: 'bob', path: 'src/a.js', line: 5, body: 'Please guard null here.' }],
    },
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95),
          comment_1: makeChoiceAnswer(CATEGORY_ACTIONABLE, 0.94),
        }),
    }
  );
  assert.equal(distinctIdSpaces.comments.length, 2);
  assert.equal(distinctIdSpaces.comments[0].author, 'alice');
  assert.equal(distinctIdSpaces.comments[1].author, 'bob');
  assert.equal(distinctIdSpaces.comments[1].path, 'src/a.js');
  assert.equal(distinctIdSpaces.wake, true);

  // Metadata-only objects (`{ pr: 37 }`) and null array entries (`{ comments: [null] }`) produce empty events (no synthetic comment).
  const metadataOnly = await triagePrComments({ pr: 37 }, { env: {} });
  assert.equal(metadataOnly.comments.length, 0);
  assert.equal(metadataOnly.wake, false);

  const nullCommentEntry = await triagePrComments({ comments: [null, undefined] }, { env: {} });
  assert.equal(nullCommentEntry.comments.length, 0);
  assert.equal(nullCommentEntry.wake, false);

  // Array input containing a review and an issue comment with the same numeric ID keeps them distinct.
  const arrayReviewAndCommentSameId = await triagePrComments(
    [
      { id: 10, kind: 'review', state: 'COMMENTED', author: 'rev-user', body: 'Reviewed.' },
      { id: 10, kind: 'comment', author: 'comment-user', body: 'Please update the README.' },
    ],
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95),
          comment_1: makeChoiceAnswer(CATEGORY_ACTIONABLE, 0.93),
        }),
    }
  );
  assert.equal(arrayReviewAndCommentSameId.comments.length, 2);
  assert.equal(arrayReviewAndCommentSameId.comments[0].kind, 'review');
  assert.equal(arrayReviewAndCommentSameId.comments[1].kind, 'comment');
  assert.equal(arrayReviewAndCommentSameId.wake, true);
});

test('#1122 deterministic floor: GitHub webhook pull_request_review payload supported', async () => {
  let fetchCalled = 0;
  const report = await triagePrComments(
    {
      action: 'submitted',
      repository: { full_name: 'littledog-inds/harness-mgr' },
      pull_request: { number: 1122, head: { sha: 'deadbeef1234' } },
      review: {
        id: 901,
        state: 'CHANGES_REQUESTED',
        user: { login: 'maintainer', type: 'User' },
        body: 'Please fix the race condition.',
      },
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    }
  );

  assert.equal(fetchCalled, 0);
  assert.equal(report.repo, 'littledog-inds/harness-mgr');
  assert.equal(report.pr, 1122);
  assert.equal(report.headSha, 'deadbeef1234');
  assert.equal(report.wake, true);
  assert.equal(report.deterministicFloor, true);
});

test('#1122 deterministic floor: CodeQL and security scanner comments always wake before Jev', async () => {
  let fetchCalled = 0;
  const stubFetch = async () => {
    fetchCalled += 1;
    throw new Error('fetch should not be called');
  };

  const report = await triagePrComments(
    {
      pr: 1122,
      comments: [
        {
          id: 'c-codeql-bot',
          user: { login: 'github-advanced-security[bot]', type: 'Bot' },
          path: 'scripts/triage-pr-comments-jev.mjs',
          line: 42,
          body: 'Potential path injection detected.',
        },
        {
          id: 'c-codeql-rule',
          author: 'github-actions[bot]',
          body: 'CodeQL alert js/file-system-race detected in src/fs-safe.js',
        },
        {
          id: 'c-cwe-human',
          author: 'sec-reviewer',
          body: 'This looks like CWE-78 command injection when spawning git.',
        },
        {
          id: 'c-dependabot-sec',
          author: 'dependabot[bot]',
          body: 'Security advisory GHSA-1234-abcd-5678 affects transitive package.',
        },
      ],
      securityAlerts: [
        {
          id: 'alert-1',
          ruleId: 'js/incomplete-sanitization',
          title: 'Incomplete multi-character sanitization',
          path: 'src/redaction.js',
          line: 99,
        },
      ],
    },
    { apiKey: TEST_API_KEY, fetchImpl: stubFetch }
  );

  assert.equal(fetchCalled, 0);
  assert.equal(report.apiCalled, false);
  assert.equal(report.wake, true);
  assert.equal(report.deterministicFloor, true);
  assert.equal(report.summary.total, 5);
  assert.equal(report.summary.deterministicFloorCount, 5);
  for (const c of report.comments) {
    assert.equal(c.category, CATEGORY_SECURITY_BLOCKING);
    assert.equal(c.wake, true);
    assert.equal(c.confidence, 1);
    assert.equal(c.source, 'deterministic_floor');
    assert.equal(c.floorRule, 'security_or_codeql_alert');
  }
});

test('#1122 deterministic floor: failing required checks wake without calling Jev, while optional failing checks do not', async () => {
  let fetchCalled = 0;
  const failingReport = await triagePrComments(
    {
      pr: 1122,
      checks: [
        { name: 'CI Gate', conclusion: 'failure', required: true },
        { name: 'Lint', conclusion: 'success', required: true },
      ],
      comments: [
        {
          id: 'c-info',
          author: 'github-actions[bot]',
          body: 'Automated coverage summary: 92% covered.',
        },
      ],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    }
  );

  assert.equal(fetchCalled, 0);
  assert.equal(failingReport.apiCalled, false);
  assert.equal(failingReport.wake, true);
  assert.equal(failingReport.recommendedWake, true);
  assert.equal(failingReport.deterministicFloor, true);
  assert.deepEqual(failingReport.floorRules, ['failing_required_check']);
  assert.equal(failingReport.failingRequiredChecks.length, 1);
  assert.equal(failingReport.failingRequiredChecks[0].name, 'CI Gate');
  assert.equal(failingReport.comments[0].floorRule, 'failing_required_check');

  // Failing required check with zero comments still wakes FIXPR (including cancelled and stale conclusions).
  for (const conclusion of ['failure', 'cancelled', 'stale']) {
    const noCommentFailing = await triagePrComments(
      { pr: 1122, checks: [{ name: `check-${conclusion}`, conclusion, required: true }] },
      {
        apiKey: TEST_API_KEY,
        fetchImpl: async () => {
          fetchCalled += 1;
          return makeChoiceResponse({});
        },
      }
    );
    assert.equal(fetchCalled, 0);
    assert.equal(noCommentFailing.wake, true, `required check with conclusion "${conclusion}" must wake`);
    assert.equal(noCommentFailing.recommendedWake, true);
    assert.equal(noCommentFailing.deterministicFloor, true);
  }

  // PR event envelopes with top-level checkConclusion / check_conclusion preserve the failing-check floor,
  // including blank or conflicting aliases.
  for (const envPayload of [
    { pr: 1122, comments: [], checkConclusion: 'failure' },
    { pr: 1122, comments: [], check_conclusion: 'failure' },
    { pr: 1122, comments: [], checkConclusion: ' ', check_conclusion: 'failure' },
    { pr: 1122, comments: [], checkConclusion: 'success', check_conclusion: 'failure' },
  ]) {
    const envCheckFail = await triagePrComments(envPayload, {
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    });
    assert.equal(fetchCalled, 0);
    assert.equal(envCheckFail.wake, true, 'failing top-level check conclusion alias must wake');
    assert.equal(envCheckFail.recommendedWake, true);
    assert.equal(envCheckFail.deterministicFloor, true);
    assert.deepEqual(envCheckFail.floorRules, ['failing_required_check']);
  }

  // Required check with empty string conclusion falls back to `state: 'FAILURE'`.
  const emptyConclusionFail = await triagePrComments(
    { pr: 1122, checks: [{ name: 'CI Gate', conclusion: '', state: 'FAILURE', required: true }] },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(emptyConclusionFail.wake, true);
  assert.equal(emptyConclusionFail.deterministicFloor, true);

  // `gh pr checks --json` bucket values (`fail`, `cancel`), `failingChecks` with `status: 'completed'`,
  // and GitHub webhook singular `check_run` / `check_suite` events all wake deterministically.
  for (const checkInput of [
    { pr: 1122, checks: [{ name: 'CI', bucket: 'fail' }] },
    { pr: 1122, checks: [{ name: 'CI', bucket: 'cancel' }] },
    { pr: 1122, failingChecks: [{ name: 'CI', status: 'completed' }] },
    { action: 'completed', check_run: { name: 'build', conclusion: 'failure', required: true, pull_requests: [{ number: 1122 }] } },
    { action: 'completed', check_suite: { conclusion: 'failure' } },
  ]) {
    const ghCheckFail = await triagePrComments(checkInput, {
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    });
    assert.equal(fetchCalled, 0);
    assert.equal(ghCheckFail.wake, true);
    assert.equal(ghCheckFail.deterministicFloor, true);
  }

  // Standalone passing check event produces no synthetic empty comment and does not wake.
  const standalonePassingCheck = await triagePrComments(
    { checkConclusion: 'success' },
    {
      env: {},
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(standalonePassingCheck.wake, false);
  assert.equal(standalonePassingCheck.comments.length, 0);

  // Snake-case optional check flag (`check_required: false`) does not trigger the required-check floor.
  const optionalSnakeCheck = await triagePrComments(
    { check_conclusion: 'failure', check_required: false, comments: [] },
    {
      env: {},
      fetchImpl: async () => {
        fetchCalled += 1;
        return makeChoiceResponse({});
      },
    }
  );
  assert.equal(fetchCalled, 0);
  assert.equal(optionalSnakeCheck.wake, false);
  assert.equal(optionalSnakeCheck.deterministicFloor, false);

  // Many failing checks keep per-comment reason bounded while preserving full report.failingRequiredChecks.
  const manyFailing = Array.from({ length: 10 }, (_, idx) => `check-${idx}-${'x'.repeat(100)}`);
  const boundedReasonReport = await triagePrComments(
    { pr: 1122, failingChecks: manyFailing, comments: [{ id: 'c1', body: 'ok' }] },
    { env: {} }
  );
  assert.equal(boundedReasonReport.failingRequiredChecks.length, 10);
  assert.ok(boundedReasonReport.comments[0].reason.includes('(+7 more)'));
  assert.ok(boundedReasonReport.comments[0].reason.length < 360);

  // Optional failing check (required: false) does NOT trigger deterministic floor.
  let optionalFetchCalled = 0;
  const optionalReport = await triagePrComments(
    {
      pr: 1122,
      checks: [{ name: 'optional-bench', conclusion: 'failure', required: false }],
      comments: [
        {
          id: 'c-bot',
          author: 'github-actions[bot]',
          body: 'PR hygiene check complete. No action needed.',
        },
      ],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () => {
        optionalFetchCalled += 1;
        return makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95),
        });
      },
    }
  );
  assert.equal(optionalFetchCalled, 1);
  assert.equal(optionalReport.deterministicFloor, false);
  assert.equal(optionalReport.wake, false);
  assert.equal(optionalReport.comments[0].category, CATEGORY_ALREADY_ADDRESSED_INFO);
});

test('#1122 Jev classification: informational bot skip in active vs shadow mode', async () => {
  /** @type {any} */
  let capturedInit = null;
  /** @type {string | null} */
  let capturedUrl = null;

  const stubFetch = async (url, init) => {
    capturedUrl = String(url);
    capturedInit = init;
    return makeChoiceResponse({
      comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.94),
    });
  };

  const payload = {
    repo: 'littledog-inds/harness-mgr',
    pr: 1122,
    comments: [
      {
        id: 'bot-summary-1',
        user: { login: 'github-actions[bot]', type: 'Bot' },
        body: 'Automated Issue Hygiene: Auto-detected area label(s): area: cli. All checks are advisory.',
      },
    ],
  };

  // Active mode: skips wake.
  const active = await triagePrComments(payload, {
    shadow: false,
    apiKey: TEST_API_KEY,
    fetchImpl: stubFetch,
  });

  assert.equal(capturedUrl, DEFAULT_JEV_ENDPOINT);
  assert.equal(capturedInit.method, 'POST');
  assert.equal(capturedInit.redirect, 'error');
  assert.equal(capturedInit.headers.Authorization, `Bearer ${TEST_API_KEY}`);
  const reqBody = JSON.parse(capturedInit.body);
  assert.equal(reqBody.model, 'jev-1.14.0');
  assert.equal(reqBody.questions.comment_0.type, 'choice');
  assert.equal(reqBody.questions.comment_0.instructions.comment.author_type, 'bot');

  assert.equal(active.apiCalled, true);
  assert.equal(active.shadow, false);
  assert.equal(active.wake, false);
  assert.equal(active.recommendedWake, false);
  assert.equal(active.effectiveWake, false);
  assert.equal(active.shadowWouldSkip, false);
  assert.equal(active.route, ROUTE_SKIP);
  assert.equal(active.comments[0].category, CATEGORY_ALREADY_ADDRESSED_INFO);
  assert.equal(active.comments[0].wake, false);
  assert.equal(active.comments[0].confidence, 0.94);
  assert.equal(active.comments[0].route, ROUTE_SKIP);

  // Shadow mode: records wake: false on comment & recommendedWake: false, but effectiveWake/wake stay true.
  const shadow = await triagePrComments(payload, {
    shadow: true,
    apiKey: TEST_API_KEY,
    fetchImpl: stubFetch,
  });
  assert.equal(shadow.mode, 'shadow');
  assert.equal(shadow.shadow, true);
  assert.equal(shadow.recommendedWake, false);
  assert.equal(shadow.wake, true);
  assert.equal(shadow.effectiveWake, true);
  assert.equal(shadow.shadowWouldSkip, true);
  assert.equal(shadow.route, ROUTE_SKIP);
  assert.equal(shadow.effectiveRoute, ROUTE_FIXPR);
  assert.equal(shadow.comments[0].wake, false);
  assert.equal(shadow.comments[0].effectiveWake, true);
});

test('#1122 Jev classification: human design question routes to human notification', async () => {
  const report = await triagePrComments(
    {
      pr: 1122,
      comments: [
        {
          id: 'human-q-1',
          author: 'teammate-dev',
          body: 'Should we expose this flag in v2.18 or keep it internal until telemetry confirms precision?',
        },
      ],
    },
    {
      shadow: false,
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_QUESTION_HUMAN, 0.91),
        }),
    }
  );

  assert.equal(report.wake, false);
  assert.equal(report.recommendedWake, false);
  assert.equal(report.route, ROUTE_HUMAN);
  assert.equal(report.summary.humanRouteCount, 1);
  assert.equal(report.comments[0].category, CATEGORY_QUESTION_HUMAN);
  assert.equal(report.comments[0].wake, false);
  assert.equal(report.comments[0].route, ROUTE_HUMAN);
  assert.equal(report.comments[0].confidence, 0.91);
});

test('#1122 Jev classification: actionable_code_change wakes and nit_defer respects authorRequestedPolish', async () => {
  const nitDeferred = await triagePrComments(
    {
      pr: 1122,
      comments: [
        {
          id: 'nit-1',
          author: 'reviewer',
          body: 'Nit (non-blocking): could rename `x` to `count` in a follow-up.',
        },
      ],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_NIT_DEFER, 0.89),
        }),
    }
  );
  assert.equal(nitDeferred.wake, false);
  assert.equal(nitDeferred.route, ROUTE_SKIP);
  assert.equal(nitDeferred.comments[0].category, CATEGORY_NIT_DEFER);

  const nitWithPolish = await triagePrComments(
    {
      pr: 1122,
      authorRequestedPolish: true,
      comments: [
        {
          id: 'nit-1',
          author: 'reviewer',
          body: 'Nit: rename `x` to `count`.',
        },
      ],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_NIT_DEFER, 0.89),
        }),
    }
  );
  assert.equal(nitWithPolish.wake, true);
  assert.equal(nitWithPolish.route, ROUTE_FIXPR);
  assert.equal(nitWithPolish.comments[0].wake, true);

  const actionable = await triagePrComments(
    {
      pr: 1122,
      comments: [
        {
          id: 'act-1',
          author: 'reviewer',
          path: 'scripts/triage-pr-comments-jev.mjs',
          line: 120,
          body: 'Please handle empty response bodies without throwing an unhandled error.',
        },
      ],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ACTIONABLE, 0.96),
        }),
    }
  );
  assert.equal(actionable.wake, true);
  assert.equal(actionable.route, ROUTE_FIXPR);
  assert.equal(actionable.comments[0].category, CATEGORY_ACTIONABLE);
  assert.equal(actionable.comments[0].wake, true);
});

test('#1122 mixed batch: deterministic floor comment bypasses Jev while remaining comment is classified', async () => {
  /** @type {any} */
  let sentPayload = null;
  const report = await triagePrComments(
    {
      pr: 1122,
      reviews: [
        { id: 'rev-block', author: 'lead', state: 'CHANGES_REQUESTED', body: 'Fix null check.' },
      ],
      comments: [
        { id: 'bot-info', author: 'codecov[bot]', body: 'Coverage remained at 91.2%.' },
      ],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async (_url, init) => {
        sentPayload = JSON.parse(String(init.body));
        return makeChoiceResponse({
          comment_1: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.93),
        });
      },
    }
  );

  assert.deepEqual(Object.keys(sentPayload.questions), ['comment_1']);
  assert.equal(report.wake, true);
  assert.equal(report.deterministicFloor, true);
  assert.equal(report.comments[0].source, 'deterministic_floor');
  assert.equal(report.comments[0].wake, true);
  assert.equal(report.comments[1].source, 'jev');
  assert.equal(report.comments[1].wake, false);
  assert.equal(report.comments[1].category, CATEGORY_ALREADY_ADDRESSED_INFO);
});

test('#1122 redaction and <= 2 KiB UTF-8 byte cap before sending to Jev', async () => {
  const secretToken = ['ghp', 'SecretTokenValue1234567890abcdef'].join('_');
  const tsKey = ['ts', 'live', 'secret', 'token', '987654321'].join('_');
  const fakeUser = 'jdoe_personal';
  const fakeHost = 'workstation-private-99';

  const rawBody = [
    `Bearer ${tsKey}`,
    `Token ${secretToken}`,
    `TYPESAFE_API_KEY=${tsKey}`,
    'Paths: /Users/alice/dev/repo, /home/bob/work, C:\\Users\\Carol\\src, C:/Users/Carol/docs, /mnt/c/Users/Dave/app, \\\\wsl$\\Ubuntu\\home\\eve\\proj, C:\\Users\\John Doe\\dev\\x, /mnt/c/Users/Jane Doe/src',
    `User ${fakeUser} on host ${fakeHost}`,
    'Emoji padding: ' + '🚀🔥日本語'.repeat(300),
    `Trailing secret after 2KiB boundary: ${secretToken}`,
  ].join('\n');

  /** @type {string} */
  let sentBody = '';
  const report = await triagePrComments(
    {
      pr: 1122,
      comments: [{ id: 'c-secret', author: fakeUser, body: rawBody }],
    },
    {
      apiKey: tsKey,
      identity: { homeDir: '/Users/alice', user: fakeUser, host: fakeHost },
      fetchImpl: async (_url, init) => {
        sentBody = String(init.body);
        return makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.92),
        });
      },
    }
  );

  // Neither the outgoing Jev request nor the output report may leak any secret, personal path, username, or hostname.
  for (const text of [sentBody, JSON.stringify(report)]) {
    assert.ok(!text.includes(secretToken), 'ghp token must be redacted');
    assert.ok(!text.includes(tsKey), 'TYPESAFE_API_KEY must be redacted');
    assert.ok(!text.includes(fakeUser), 'personal username must be redacted');
    assert.ok(!text.includes(fakeHost), 'hostname must be redacted');
    assert.ok(!text.includes('/Users/alice'), 'macOS home path must be redacted');
    assert.ok(!text.includes('/home/bob'), 'Linux home path must be redacted');
    assert.ok(!text.includes('C:\\\\Users\\\\Carol') && !text.includes('C:\\Users\\Carol'), 'Windows backslash path must be redacted');
    assert.ok(!text.includes('C:/Users/Carol'), 'Windows slash path must be redacted');
    assert.ok(!text.includes('/mnt/c/Users/Dave'), 'WSL /mnt path must be redacted');
    assert.ok(!text.includes('home\\eve') && !text.includes('home\\\\eve'), 'WSL UNC home path must be redacted');
    assert.ok(!text.includes('John Doe') && !text.includes('Doe\\dev'), 'Windows profile name with space must be fully redacted');
    assert.ok(!text.includes('Jane Doe') && !text.includes('Doe/src'), 'WSL profile name with space must be fully redacted');
  }

  const c = report.comments[0];
  assert.equal(c.redacted, true);
  assert.equal(c.excerptTruncated, true);
  assert.ok(c.excerptBytes <= MAX_EXCERPT_BYTES, `excerptBytes ${c.excerptBytes} must be <= ${MAX_EXCERPT_BYTES}`);
  assert.equal(Buffer.byteLength(c.excerpt, 'utf8'), c.excerptBytes);
  assert.ok(!c.excerpt.includes('\uFFFD'), 'UTF-8 truncation must never split multi-byte characters');

  // Oversized single-line input (> 256 KiB) truncated by shared redactor still sets `truncated: true`.
  const hugeSingleLine = redactCommentExcerpt('a'.repeat(270_000));
  assert.equal(hugeSingleLine.truncated, true);
  assert.ok(hugeSingleLine.excerptBytes <= MAX_EXCERPT_BYTES);

  // Failing check names are redacted in both report/reasons and telemetry records.
  const leakyCheckReport = await triagePrComments(
    {
      pr: 1122,
      failingChecks: ['Build /home/alice/project with Bearer ts_secret_check_123456'],
      comments: [{ id: 'c-chk', body: 'ok' }],
    },
    { env: {} }
  );
  const leakyCheckJson = JSON.stringify({
    report: leakyCheckReport,
    telemetry: buildTelemetryRecord(leakyCheckReport),
  });
  assert.ok(!leakyCheckJson.includes('/home/alice'), 'failing check path must be redacted in report and telemetry');
  assert.ok(!leakyCheckJson.includes('ts_secret_check_123456'), 'failing check token must be redacted in report and telemetry');

  // Comment IDs containing personal paths or tokens are redacted in Jev request, report, and telemetry.
  let sentIdPayload = '';
  const leakyIdReport = await triagePrComments(
    {
      pr: 1122,
      comments: [{ id: '/home/abc/test', author: 'bot[bot]', body: 'Summary' }],
    },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async (_url, init) => {
        sentIdPayload = String(init.body);
        return makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.94),
        });
      },
    }
  );
  const leakyIdAll = [sentIdPayload, JSON.stringify(leakyIdReport), JSON.stringify(buildTelemetryRecord(leakyIdReport))].join('\n');
  assert.ok(!leakyIdAll.includes('/home/abc'), 'comment ID personal path must be redacted everywhere');
});

test('#1122 fail-safe wake: true on missing API key, timeout, HTTP error, network error, invalid JSON, and confidence < 0.8', async () => {
  const commentPayload = {
    pr: 1122,
    comments: [{ id: 'c-1', author: 'github-actions[bot]', body: 'Build summary attached.' }],
  };

  // 1. Missing TYPESAFE_API_KEY
  let fetchCalled = 0;
  const noKey = await triagePrComments(commentPayload, {
    env: {},
    fetchImpl: async () => {
      fetchCalled += 1;
      return makeChoiceResponse({});
    },
  });
  assert.equal(fetchCalled, 0);
  assert.equal(noKey.wake, true);
  assert.equal(noKey.recommendedWake, true);
  assert.equal(noKey.degraded, true);
  assert.equal(noKey.degradedReason, 'missing_api_key');
  assert.equal(noKey.comments[0].category, CATEGORY_UNCLASSIFIED);
  assert.equal(noKey.comments[0].wake, true);

  // 2. Timeout (stub ignores AbortSignal and hangs)
  const timedOut = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    timeoutMs: 35,
    fetchImpl: () => new Promise(() => {}),
  });
  assert.equal(timedOut.wake, true);
  assert.equal(timedOut.degraded, true);
  assert.equal(timedOut.degradedReason, 'api_timeout');
  assert.equal(timedOut.comments[0].wake, true);

  // 3. HTTP 503 error (even if body.cancel() never settles, must fail safe immediately without hanging)
  let bodyCanceled = false;
  const httpErr = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    timeoutMs: 100,
    fetchImpl: async () => ({
      ok: false,
      status: 503,
      body: {
        cancel() {
          bodyCanceled = true;
          return new Promise(() => {});
        },
      },
    }),
  });
  assert.equal(bodyCanceled, true);
  assert.equal(httpErr.wake, true);
  assert.equal(httpErr.degraded, true);
  assert.equal(httpErr.degradedReason, 'api_http_error');
  assert.equal(httpErr.comments[0].wake, true);

  // 4. Network error containing secret key -> redacted & wake: true
  const netErr = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    fetchImpl: async () => {
      throw new Error(`ECONNRESET while sending Bearer ${TEST_API_KEY}`);
    },
  });
  assert.equal(netErr.wake, true);
  assert.equal(netErr.degraded, true);
  assert.equal(netErr.degradedReason, 'api_error');
  assert.ok(!String(netErr.error).includes(TEST_API_KEY), 'API key must be redacted from error message');

  // 5. Malformed JSON response
  const badJson = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      async text() {
        return '{not valid json';
      },
    }),
  });
  assert.equal(badJson.wake, true);
  assert.equal(badJson.degraded, true);
  assert.equal(badJson.degradedReason, 'invalid_api_response');

  // 6. Missing/invalid answer in answers map
  const badAnswer = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    fetchImpl: async () => makeChoiceResponse({ comment_0: { type: 'choice', choice: 'bogus_cat', probabilities: {} } }),
  });
  assert.equal(badAnswer.wake, true);
  assert.equal(badAnswer.degraded, true);
  assert.equal(badAnswer.degradedReason, 'partial_invalid_answers');

  // 6b. Contradictory probability distribution (sum > 1 or non-top choice) falls back to wake: true
  const contradictory = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    fetchImpl: async () =>
      makeChoiceResponse({
        comment_0: {
          type: 'choice',
          choice: CATEGORY_NIT_DEFER,
          probabilities: {
            [CATEGORY_NIT_DEFER]: 0.95,
            [CATEGORY_ACTIONABLE]: 1,
          },
        },
      }),
  });
  assert.equal(contradictory.wake, true);
  assert.equal(contradictory.degraded, true);
  assert.equal(contradictory.degradedReason, 'partial_invalid_answers');

  // 7. Borderline confidence (< 0.8) defaults to wake: true
  const lowConf = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    fetchImpl: async () =>
      makeChoiceResponse({
        comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.79),
      }),
  });
  assert.equal(lowConf.wake, true);
  assert.equal(lowConf.recommendedWake, true);
  assert.equal(lowConf.degraded, false);
  assert.equal(lowConf.comments[0].category, CATEGORY_ALREADY_ADDRESSED_INFO);
  assert.equal(lowConf.comments[0].confidence, 0.79);
  assert.equal(lowConf.comments[0].wake, true);
  assert.equal(lowConf.comments[0].fallbackApplied, true);
  assert.equal(lowConf.comments[0].route, ROUTE_FIXPR);

  // 8. Exact threshold 0.8 allows skip
  const exactThreshold = await triagePrComments(commentPayload, {
    apiKey: TEST_API_KEY,
    fetchImpl: async () =>
      makeChoiceResponse({
        comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.8),
      }),
  });
  assert.equal(exactThreshold.wake, false);
  assert.equal(exactThreshold.comments[0].fallbackApplied, false);
});

test('#1122 batching > 25 eligible comments splits requests cleanly and aggregates usage', async () => {
  let calls = 0;
  const comments = Array.from({ length: 28 }, (_, idx) => ({
    id: `c-${idx}`,
    author: 'github-actions[bot]',
    body: `Advisory status update #${idx}`,
  }));

  const report = await triagePrComments(
    { pr: 1122, comments },
    {
      apiKey: TEST_API_KEY,
      fetchImpl: async (_url, init) => {
        calls += 1;
        const body = JSON.parse(String(init.body));
        const answers = Object.fromEntries(
          Object.keys(body.questions).map((k) => [k, makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.95)])
        );
        return makeChoiceResponse(answers, { input_tokens: 100, output_tokens: 10 });
      },
    }
  );

  assert.equal(calls, 2);
  assert.equal(report.summary.total, 28);
  assert.equal(report.summary.skipCount, 28);
  assert.deepEqual(report.usage, { input_tokens: 200, output_tokens: 20 });
  assert.equal(report.wake, false);

  // Multi-batch timeout stops dispatching after the first timeout and fails safe for all remaining comments.
  let timeoutCalls = 0;
  const manyComments = Array.from({ length: 60 }, (_, idx) => ({
    id: `t-${idx}`,
    author: 'github-actions[bot]',
    body: `Status #${idx}`,
  }));
  const multiBatchTimeout = await triagePrComments(
    { pr: 1122, comments: manyComments },
    {
      apiKey: TEST_API_KEY,
      timeoutMs: 40,
      fetchImpl: () => {
        timeoutCalls += 1;
        return new Promise(() => {});
      },
    }
  );
  assert.equal(timeoutCalls, 1, 'must stop dispatching remaining batches after timeout');
  assert.equal(multiBatchTimeout.wake, true);
  assert.equal(multiBatchTimeout.degraded, true);
  assert.equal(multiBatchTimeout.degradedReason, 'api_timeout');
  assert.equal(multiBatchTimeout.summary.wakeCount, 60);
});

test('#1122 CLI --shadow --json --telemetry-out records 50+ PR events with 0600 permissions and verifies zero missed actionable comments', async () => {
  const tmpDir = makeTempDir();
  try {
    const telemetryPath = path.join(tmpDir, 'shadow-telemetry.jsonl');
    const reportPath = path.join(tmpDir, 'last-report.json');
    const secretInBody = ['ghp', 'ShouldNeverReachTelemetry1234567890'].join('_');
    /** @type {Map<string, boolean>} */
    const independentGroundTruth = new Map();

    for (let i = 0; i < 55; i += 1) {
      let stdoutBuf = '';
      let stderrBuf = '';
      const isFloor = i % 11 === 0;
      const isHumanQ = !isFloor && i % 5 === 0;
      const isActionable = !isFloor && !isHumanQ && i % 3 === 0;
      const eventId = `evt-${i}`;
      independentGroundTruth.set(eventId, isFloor || isActionable);

      const event = {
        repo: 'littledog-inds/harness-mgr',
        pr: 1100 + i,
        eventId,
        reviews: isFloor
          ? [{ id: `r-${i}`, author: 'reviewer', state: 'CHANGES_REQUESTED', body: 'Fix issue.' }]
          : [],
        comments: isFloor
          ? []
          : [
              {
                id: `c-${i}`,
                author: isHumanQ || isActionable ? 'dev-reviewer' : 'github-actions[bot]',
                body: isHumanQ
                  ? `Design question #${i}? ${secretInBody}`
                  : isActionable
                    ? `Please update line ${i}.`
                    : `Info summary #${i}. ${secretInBody}`,
              },
            ],
      };

      const stdin = (async function* () {
        yield JSON.stringify(event);
      })();

      const argv = ['--shadow', '--json', '--telemetry-out', telemetryPath];
      if (i === 54) argv.push('--out', reportPath);

      const code = await runCli(argv, {
        env: { TYPESAFE_API_KEY: TEST_API_KEY },
        stdin,
        stdout: { write: (s) => { stdoutBuf += s; } },
        stderr: { write: (s) => { stderrBuf += s; } },
        fetchImpl: async () =>
          makeChoiceResponse({
            comment_0: makeChoiceAnswer(
              isHumanQ
                ? CATEGORY_QUESTION_HUMAN
                : isActionable
                  ? CATEGORY_ACTIONABLE
                  : CATEGORY_ALREADY_ADDRESSED_INFO,
              0.93
            ),
          }),
      });

      assert.equal(code, 0, `Event ${i} failed: ${stderrBuf}`);
      const parsed = JSON.parse(stdoutBuf);
      assert.equal(parsed.shadow, true);
      assert.equal(parsed.wake, true, 'shadow mode must never suppress actual wake');
      assert.equal(parsed.recommendedWake, independentGroundTruth.get(eventId));
    }

    const rawTelemetry = fs.readFileSync(telemetryPath, 'utf8');
    assert.ok(!rawTelemetry.includes(secretInBody), 'telemetry JSONL must never leak raw secrets');
    assert.ok(!rawTelemetry.includes('Info summary #'), 'telemetry JSONL must not store raw comment text');

    if (process.platform !== 'win32') {
      const teleMode = fs.statSync(telemetryPath).mode & 0o777;
      assert.equal(teleMode, 0o600, 'telemetry JSONL must be 0600 on POSIX');
      const reportMode = fs.statSync(reportPath).mode & 0o777;
      assert.equal(reportMode, 0o600, 'report JSON must be 0600 on POSIX');
    }

    const unlabeledSummary = summarizeShadowTelemetry(rawTelemetry);
    assert.equal(unlabeledSummary.events, 55);
    assert.equal(unlabeledSummary.shadowEvents, 55);
    assert.equal(unlabeledSummary.labeledShadowEvents, 0);
    assert.equal(unlabeledSummary.missedActionableEvents, 0);
    assert.equal(unlabeledSummary.readyForPromotion, false, 'unlabeled events must not satisfy promotion gate');
    assert.ok(unlabeledSummary.wouldSkipEvents > 0);
    assert.ok(unlabeledSummary.humanRoutedEvents > 0);
    assert.ok(unlabeledSummary.deterministicFloorEvents > 0);

    // Labeled shadow events derived from independent fixture ground truth satisfy the 50+ promotion gate.
    const labeledClean = rawTelemetry
      .trim()
      .split('\n')
      .map((line) => {
        const rec = JSON.parse(line);
        const actualActionable = independentGroundTruth.get(rec.eventId);
        assert.equal(typeof actualActionable, 'boolean');
        return JSON.stringify({ ...rec, actualActionable });
      })
      .join('\n');
    const cleanSummary = summarizeShadowTelemetry(labeledClean);
    assert.equal(cleanSummary.labeledShadowEvents, 50, '50 Jev-classified shadow events (excluding 5 floor-only events)');
    assert.equal(cleanSummary.missedActionableEvents, 0);
    assert.equal(cleanSummary.readyForPromotion, true);

    // Deterministic-only events (no Jev classification) do not satisfy promotion credit alone.
    const deterministicOnly50 = Array.from({ length: 50 }, (_, idx) =>
      JSON.stringify({
        eventId: `floor-${idx}`,
        shadow: true,
        apiCalled: false,
        degraded: false,
        deterministicFloor: true,
        failingRequiredChecks: ['CI Gate'],
        recommendedWake: true,
        actualActionable: true,
        summary: { total: 0, jevClassifiedCount: 0 },
        comments: [],
      })
    ).join('\n');
    const detOnlySummary = summarizeShadowTelemetry(deterministicOnly50);
    assert.equal(detOnlySummary.deterministicFloorEvents, 50);
    assert.equal(detOnlySummary.labeledShadowEvents, 0);
    assert.equal(detOnlySummary.readyForPromotion, false);

    // Duplicate eventId retries count once toward the 50-event promotion minimum, and preserve misses.
    const duplicatedRetryLog = Array.from({ length: 50 }, () =>
      JSON.stringify({
        eventId: 'evt-dup',
        shadow: true,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: false,
        actualActionable: false,
      })
    ).join('\n');
    const dupSummary = summarizeShadowTelemetry(duplicatedRetryLog);
    assert.equal(dupSummary.labeledShadowEvents, 1);
    assert.equal(dupSummary.readyForPromotion, false);

    const dupWithMissLog = [
      JSON.stringify({
        eventId: 'evt-dup',
        shadow: true,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: false,
        actualActionable: true,
      }),
      JSON.stringify({
        eventId: 'evt-dup',
        shadow: true,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: true,
        actualActionable: true,
      }),
    ].join('\n');
    const dupMissSummary = summarizeShadowTelemetry(dupWithMissLog, { minEvents: 1 });
    assert.equal(dupMissSummary.labeledShadowEvents, 1);
    assert.equal(dupMissSummary.missedActionableEvents, 1);
    assert.equal(dupMissSummary.readyForPromotion, false);

    // Records with `apiCalled: true` alone (and no Jev classification results) do not earn promotion credit.
    const apiCalledWithoutClassifications = Array.from({ length: 50 }, (_, idx) =>
      JSON.stringify({
        eventId: `api-only-${idx}`,
        shadow: true,
        apiCalled: true,
        recommendedWake: false,
        actualActionable: false,
      })
    ).join('\n');
    const apiOnlySummary = summarizeShadowTelemetry(apiCalledWithoutClassifications);
    assert.equal(apiOnlySummary.labeledShadowEvents, 0);
    assert.equal(apiOnlySummary.readyForPromotion, false);

    // Empty events (checks: []) must not inflate shadow wouldSkipEvents.
    const emptyReport = await triagePrComments({ checks: [] }, { shadow: true, apiKey: TEST_API_KEY });
    const emptySummary = summarizeShadowTelemetry(JSON.stringify(buildTelemetryRecord(emptyReport)));
    assert.equal(emptySummary.wouldSkipEvents, 0);

    // Labeled non-shadow events do not satisfy shadow promotion readiness.
    const labeledNonShadow = rawTelemetry
      .trim()
      .split('\n')
      .map((line) => {
        const rec = JSON.parse(line);
        return JSON.stringify({ ...rec, shadow: false, actualActionable: rec.recommendedWake === true });
      })
      .join('\n');
    const nonShadowSummary = summarizeShadowTelemetry(labeledNonShadow);
    assert.equal(nonShadowSummary.labeledEvents, 55);
    assert.equal(nonShadowSummary.labeledShadowEvents, 0);
    assert.equal(nonShadowSummary.readyForPromotion, false);

    // Verify missed actionable comment blocks promotion readiness.
    const annotatedWithMiss = labeledClean
      .trim()
      .split('\n')
      .map((line, idx) => {
        const rec = JSON.parse(line);
        if (idx === 1 && rec.recommendedWake === false) {
          return JSON.stringify({ ...rec, actualActionable: true });
        }
        return line;
      })
      .join('\n');
    const missSummary = summarizeShadowTelemetry(annotatedWithMiss);
    assert.equal(missSummary.missedActionableEvents, 1);
    assert.equal(missSummary.readyForPromotion, false);

    // Incomplete shadow records (missing boolean recommendedWake) do not count toward promotion.
    const incompleteSummary = summarizeShadowTelemetry(
      JSON.stringify({ shadow: true, actualActionable: true }),
      { minEvents: 1 }
    );
    assert.equal(incompleteSummary.labeledShadowEvents, 0);
    assert.equal(incompleteSummary.readyForPromotion, false);

    // Non-shadow misses do not poison shadow promotion counts.
    const mixedNonShadowMiss = [
      JSON.stringify({
        eventId: 'evt-ok',
        shadow: true,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: false,
        actualActionable: false,
      }),
      JSON.stringify({
        eventId: 'evt-active',
        shadow: false,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: false,
        actualActionable: true,
      }),
    ].join('\n');
    const isolatedShadowSummary = summarizeShadowTelemetry(mixedNonShadowMiss, { minEvents: 1 });
    assert.equal(isolatedShadowSummary.labeledShadowEvents, 1);
    assert.equal(isolatedShadowSummary.missedActionableEvents, 0);
    assert.equal(isolatedShadowSummary.readyForPromotion, true);

    // Unidentified records (missing eventId) do not earn promotion credit, but unidentified misses still block promotion.
    const unidentified50 = Array.from({ length: 50 }, () =>
      JSON.stringify({
        shadow: true,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: false,
        actualActionable: false,
      })
    ).join('\n');
    const unidentifiedSummary = summarizeShadowTelemetry(unidentified50);
    assert.equal(unidentifiedSummary.labeledShadowEvents, 0);
    assert.equal(unidentifiedSummary.readyForPromotion, false);

    const cleanPlusUnidentifiedMiss =
      labeledClean +
      '\n' +
      JSON.stringify({
        shadow: true,
        summary: { jevClassifiedCount: 1 },
        recommendedWake: false,
        actualActionable: true,
      });
    const unidentifiedMissSummary = summarizeShadowTelemetry(cleanPlusUnidentifiedMiss);
    assert.equal(unidentifiedMissSummary.labeledShadowEvents, 50);
    assert.equal(unidentifiedMissSummary.missedActionableEvents, 1);
    assert.equal(unidentifiedMissSummary.readyForPromotion, false);

    // Degraded fallback records (e.g. missing API key) do not earn promotion credit.
    const degraded50 = Array.from({ length: 50 }, (_, idx) =>
      JSON.stringify({
        eventId: `deg-${idx}`,
        shadow: true,
        degraded: true,
        recommendedWake: true,
        actualActionable: false,
      })
    ).join('\n');
    const degradedSummary = summarizeShadowTelemetry(degraded50);
    assert.equal(degradedSummary.degradedEvents, 50);
    assert.equal(degradedSummary.labeledShadowEvents, 0);
    assert.equal(degradedSummary.readyForPromotion, false);

    // Empty events (0 comments, 0 failing checks) do not earn promotion credit.
    const empty50 = Array.from({ length: 50 }, (_, idx) =>
      JSON.stringify({
        eventId: `empty-${idx}`,
        shadow: true,
        degraded: false,
        deterministicFloor: false,
        failingRequiredChecks: [],
        recommendedWake: false,
        actualActionable: false,
        summary: { total: 0 },
        comments: [],
      })
    ).join('\n');
    const empty50Summary = summarizeShadowTelemetry(empty50);
    assert.equal(empty50Summary.labeledShadowEvents, 0);
    assert.equal(empty50Summary.readyForPromotion, false);

    // Invalid minEvents values (0, negative, null, NaN) throw instead of allowing empty promotion.
    for (const badMin of [0, -1, null, NaN, 1.5]) {
      assert.throws(() => summarizeShadowTelemetry('', { minEvents: /** @type {any} */ (badMin) }), /positive integer/);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#1122 CLI options, text output, error handling, and symlink protection', async () => {
  const tmpDir = makeTempDir();
  try {
    // --help exits 0
    let helpOut = '';
    const helpCode = await runCli(['--help'], {
      env: {},
      stdout: { write: (s) => { helpOut += s; } },
      stderr: { write: () => {} },
    });
    assert.equal(helpCode, 0);
    assert.match(helpOut, /--shadow/);
    assert.match(helpOut, /--json/);

    // File input + --text output
    const inputPath = path.join(tmpDir, 'input.json');
    fs.writeFileSync(
      inputPath,
      JSON.stringify({
        pr: 1122,
        comments: [{ id: 'c1', author: 'bot[bot]', body: 'All docs synced.\x1b[31m' }],
      }),
      'utf8'
    );
    let textOut = '';
    const textCode = await runCli(['--input', inputPath, '--text'], {
      env: { TYPESAFE_API_KEY: TEST_API_KEY },
      stdout: { write: (s) => { textOut += s; } },
      stderr: { write: () => {} },
      fetchImpl: async () =>
        makeChoiceResponse({
          comment_0: makeChoiceAnswer(CATEGORY_ALREADY_ADDRESSED_INFO, 0.91),
        }),
    });
    assert.equal(textCode, 0);
    assert.match(textOut, /Wake: NO/);
    assert.ok(!textOut.includes('\x1b['), 'terminal control characters must be stripped');

    // Same target for --out and --telemetry-out rejected with code 2
    const sameTarget = path.join(tmpDir, 'same.json');
    let errBuf = '';
    const sameCode = await runCli(['--input', inputPath, '--out', sameTarget, '--telemetry-out', sameTarget], {
      env: {},
      stdout: { write: () => {} },
      stderr: { write: (s) => { errBuf += s; } },
    });
    assert.equal(sameCode, 2);
    assert.match(errBuf, /must not target the same file/);

    // Alias between --input and --out or --telemetry-out rejected with code 2 without modifying input
    const origInput = fs.readFileSync(inputPath, 'utf8');
    let aliasOutErr = '';
    const aliasOutCode = await runCli(['--input', inputPath, '--out', inputPath], {
      env: {},
      stdout: { write: () => {} },
      stderr: { write: (s) => { aliasOutErr += s; } },
    });
    assert.equal(aliasOutCode, 2);
    assert.match(aliasOutErr, /--out must not target the same file as --input/);
    assert.equal(fs.readFileSync(inputPath, 'utf8'), origInput);

    let aliasTeleErr = '';
    const aliasTeleCode = await runCli(['--input', inputPath, '--telemetry-out', inputPath], {
      env: {},
      stdout: { write: () => {} },
      stderr: { write: (s) => { aliasTeleErr += s; } },
    });
    assert.equal(aliasTeleCode, 2);
    assert.match(aliasTeleErr, /--telemetry-out must not target the same file as --input/);
    assert.equal(fs.readFileSync(inputPath, 'utf8'), origInput);

    // Invalid directory-only suffixes and non-directory ancestors are rejected instead of rewritten
    for (const badOut of [`${inputPath}/`, `${inputPath}/.`, `${inputPath}/../other.json`, `${inputPath}/child.json`]) {
      const invalidOutCode = await runCli(['--input', inputPath, '--out', badOut], {
        env: {},
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
      assert.equal(invalidOutCode, 2, `invalid output path "${badOut}" must exit 2`);
      assert.equal(fs.readFileSync(inputPath, 'utf8'), origInput);
    }

    // Windows-style locked atomic append preserves lines and enforces cross-process directory lock
    const lockedDir = path.join(tmpDir, 'locked-telemetry-dir');
    fs.mkdirSync(lockedDir, { recursive: true, mode: 0o700 });
    const lockedPath = path.join(lockedDir, 'locked-telemetry.jsonl');
    appendJsonlSafe(lockedPath, '{"event":1}', { forceLockedAppend: true });
    appendJsonlSafe(lockedPath, '{"event":2}', { forceLockedAppend: true });
    assert.equal(fs.readFileSync(lockedPath, 'utf8'), '{"event":1}\n{"event":2}\n');

    // Contended live-PID lock times out cleanly instead of silently dropping events
    const dirLockPath = getCacheWipeLockPath(fs.realpathSync(lockedDir), { create: true });
    assert.ok(dirLockPath, 'expected coordination lock path for lockedDir');
    fs.writeFileSync(dirLockPath, `${process.pid}:live-token\n`, { mode: 0o600 });
    try {
      assert.throws(
        () => appendJsonlSafe(lockedPath, '{"event":3}', { forceLockedAppend: true, lockTimeoutMs: 40 }),
        /Could not acquire telemetry lock/
      );
    } finally {
      fs.unlinkSync(dirLockPath);
    }

    // Stale lock owned by a dead PID older than stale threshold is reclaimed safely via withCacheWipeLock
    fs.writeFileSync(dirLockPath, '99999999:dead-token\n', { mode: 0o600 });
    const oldTime = new Date(Date.now() - 60_000);
    fs.utimesSync(dirLockPath, oldTime, oldTime);
    appendJsonlSafe(lockedPath, '{"event":3}', { forceLockedAppend: true, lockTimeoutMs: 500 });
    assert.equal(fs.readFileSync(lockedPath, 'utf8'), '{"event":1}\n{"event":2}\n{"event":3}\n');

    // Existing JSONL without a trailing newline gets a newline separator on BOTH locked and POSIX paths
    const noTrailLocked = path.join(tmpDir, 'no-trail-locked.jsonl');
    fs.writeFileSync(noTrailLocked, '{"first":true}', { mode: 0o600 });
    appendJsonlSafe(noTrailLocked, '{"second":true}', { forceLockedAppend: true });
    assert.deepEqual(
      fs.readFileSync(noTrailLocked, 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
      [{ first: true }, { second: true }]
    );

    const noTrailDirect = path.join(tmpDir, 'no-trail-direct.jsonl');
    fs.writeFileSync(noTrailDirect, '{"first":true}', { mode: 0o600 });
    appendJsonlSafe(noTrailDirect, '{"second":true}');
    assert.deepEqual(
      fs.readFileSync(noTrailDirect, 'utf8').trim().split('\n').map((l) => JSON.parse(l)),
      [{ first: true }, { second: true }]
    );

    // POSIX FIFO target rejected immediately via O_NONBLOCK without hanging,
    // existing 0644 telemetry files are tightened to 0600, and symlink+.. input/output aliases work cleanly.
    if (process.platform !== 'win32') {
      const fifoPath = path.join(tmpDir, 'telemetry.fifo');
      const mkfifo = spawnSync('mkfifo', [fifoPath], { shell: false });
      if (mkfifo.status === 0) {
        assert.throws(() => appendJsonlSafe(fifoPath, '{"ok":true}'));
      }

      const looseFile = path.join(tmpDir, 'loose-telemetry.jsonl');
      fs.writeFileSync(looseFile, '', { mode: 0o644 });
      fs.chmodSync(looseFile, 0o644);
      appendJsonlSafe(looseFile, '{"tightened":true}');
      assert.equal(fs.statSync(looseFile).mode & 0o777, 0o600, 'existing telemetry file must be tightened to 0600');

      const dataDir = path.join(tmpDir, 'data');
      const dataSub = path.join(dataDir, 'sub');
      const workDir = path.join(tmpDir, 'work');
      fs.mkdirSync(dataSub, { recursive: true });
      fs.mkdirSync(workDir, { recursive: true });
      const realInput = path.join(dataDir, 'event.json');
      const realContent = JSON.stringify({ pr: 1122, comments: [] });
      fs.writeFileSync(realInput, realContent, 'utf8');
      fs.symlinkSync(dataSub, path.join(workDir, 'link'));
      const aliasedViaSymlinkParent = `${workDir}/link/../event.json`;
      let symlinkAliasErr = '';
      const symlinkAliasCode = await runCli(['--input', aliasedViaSymlinkParent, '--out', realInput], {
        env: {},
        stdout: { write: () => {} },
        stderr: { write: (s) => { symlinkAliasErr += s; } },
      });
      assert.equal(symlinkAliasCode, 2);
      assert.match(symlinkAliasErr, /--out must not target the same file as --input/);
      assert.equal(fs.readFileSync(realInput, 'utf8'), realContent);

      // Reverse case: --input work/event.json --out work/link/../event.json writes to data/event.json, NEVER overwriting work/event.json
      const workEvent = path.join(workDir, 'event.json');
      const workEventContent = JSON.stringify({ pr: 1122, comments: [] });
      fs.writeFileSync(workEvent, workEventContent, 'utf8');
      const reverseOutCode = await runCli(['--input', workEvent, '--out', aliasedViaSymlinkParent], {
        env: {},
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
      assert.equal(reverseOutCode, 0);
      assert.equal(fs.readFileSync(workEvent, 'utf8'), workEventContent, 'work/event.json must never be overwritten');
      assert.equal(JSON.parse(fs.readFileSync(realInput, 'utf8')).schemaVersion, 1);

      // Missing parent dir through symlink+.. resolves deepest existing ancestor (`data`), creating `data/new/report.json`
      // without touching an existing `work/new/report.json`.
      const workNewDir = path.join(workDir, 'new');
      fs.mkdirSync(workNewDir, { recursive: true });
      const workNewReport = path.join(workNewDir, 'report.json');
      fs.writeFileSync(workNewReport, '{"untouched":true}', 'utf8');
      const missingParentViaSymlink = `${workDir}/link/../new/report.json`;
      const missingParentCode = await runCli(['--input', workEvent, '--out', missingParentViaSymlink], {
        env: {},
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
      assert.equal(missingParentCode, 0);
      assert.equal(fs.readFileSync(workNewReport, 'utf8'), '{"untouched":true}');
      const createdInData = path.join(dataDir, 'new', 'report.json');
      assert.equal(JSON.parse(fs.readFileSync(createdInData, 'utf8')).schemaVersion, 1);

      // Looping symlink ancestor (`ELOOP`) is rejected instead of lexically rewritten into `work/report.json`.
      const loopA = path.join(workDir, 'loopA');
      const loopB = path.join(workDir, 'loopB');
      fs.symlinkSync(loopB, loopA);
      fs.symlinkSync(loopA, loopB);
      const workReport = path.join(workDir, 'report.json');
      fs.writeFileSync(workReport, '{"safe":true}', 'utf8');
      const eloopOutCode = await runCli(['--input', workEvent, '--out', `${loopA}/../report.json`], {
        env: {},
        stdout: { write: () => {} },
        stderr: { write: () => {} },
      });
      assert.equal(eloopOutCode, 2, 'ELOOP output ancestor must fail instead of falling back to path.resolve');
      assert.equal(fs.readFileSync(workReport, 'utf8'), '{"safe":true}');
    }

    // Invalid JSON input exits 2
    const badJsonPath = path.join(tmpDir, 'bad.json');
    fs.writeFileSync(badJsonPath, '{bad', 'utf8');
    const badCode = await runCli(['--input', badJsonPath], {
      env: {},
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(badCode, 2);

    // Directory as --input exits 2
    const dirCode = await runCli(['--input', tmpDir], {
      env: {},
      stdout: { write: () => {} },
      stderr: { write: () => {} },
    });
    assert.equal(dirCode, 2);

    // Symlink target refused by appendJsonlSafe on POSIX
    if (process.platform !== 'win32') {
      const realFile = path.join(tmpDir, 'real.jsonl');
      const linkFile = path.join(tmpDir, 'link.jsonl');
      fs.writeFileSync(realFile, '', { mode: 0o600 });
      fs.symlinkSync(realFile, linkFile);
      assert.throws(() => appendJsonlSafe(linkFile, '{"ok":true}'));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('#1122 pure helpers validation: endpoint URL, parseChoiceAnswer, decideWakeFromChoice, truncateUtf8Bytes, normalizePrInput', () => {
  assert.equal(validateEndpointUrl('https://api.typesafe.ai/v1/systemone'), 'https://api.typesafe.ai/v1/systemone');
  assert.equal(validateEndpointUrl('http://127.0.0.1:8080/v1/systemone'), 'http://127.0.0.1:8080/v1/systemone');
  assert.throws(() => validateEndpointUrl('http://example.com/v1/systemone'));
  assert.throws(() => validateEndpointUrl('https://user:pass@api.typesafe.ai/v1/systemone'));
  assert.throws(() => validateEndpointUrl('not-a-url'));

  assert.equal(parseChoiceAnswer(null), null);
  assert.equal(parseChoiceAnswer({ type: 'noul', noul: 0.9 }), null);
  assert.deepEqual(parseChoiceAnswer({ type: 'choice', choice: CATEGORY_NIT_DEFER, confidence: 0.85 }), {
    choice: CATEGORY_NIT_DEFER,
    confidence: 0.85,
    probabilities: null,
  });

  const unknownDecision = decideWakeFromChoice({
    choice: 'unexpected',
    confidence: 0.99,
    threshold: 0.8,
    authorRequestedPolish: false,
  });
  assert.equal(unknownDecision.wake, true);
  assert.equal(unknownDecision.category, CATEGORY_UNCLASSIFIED);

  const trunc = truncateUtf8Bytes('😀'.repeat(100), 50);
  assert.ok(trunc.bytes <= 50);
  assert.equal(trunc.truncated, true);
  assert.ok(!trunc.text.includes('\uFFFD'));

  const fromArray = normalizePrInput([{ id: '1', author: 'alice', body: 'Hello' }]);
  assert.equal(fromArray.comments.length, 1);
  assert.equal(fromArray.comments[0].authorType, 'human');

  const fromSingle = normalizePrInput({ id: '2', author: 'dependabot[bot]', body: 'Bump minor version' });
  assert.equal(fromSingle.comments.length, 1);
  assert.equal(fromSingle.comments[0].authorType, 'bot');
  assert.equal(evaluateDeterministicFloor(fromSingle.comments[0]), null);

  assert.throws(() => normalizePrInput('not-an-object'));
  assert.throws(() => parseCliArgs(['--unknown-flag']));
  assert.throws(() => parseCliArgs(['--out', '--shadow']), /Missing value for --out/);
  assert.throws(() => parseCliArgs(['--input', '--shadow']), /Missing value for --input/);

  const payload = buildJevRequestPayload([
    {
      questionKey: 'comment_0',
      id: 'c0',
      kind: 'comment',
      authorType: 'bot',
      reviewState: null,
      path: null,
      line: null,
      resolved: false,
      outdated: false,
      excerpt: 'Summary',
    },
  ]);
  assert.equal(payload.model, 'jev-1.14.0');
  assert.equal(payload.questions.comment_0.type, 'choice');

  const scrubbedErr = redactSecrets('Failed with Bearer ts_secret_1234567890 at /Users/alice/repo', ['ts_secret_1234567890']);
  assert.ok(!scrubbedErr.includes('ts_secret_1234567890'));
  assert.ok(!scrubbedErr.includes('/Users/alice'));

  const excerptCheck = redactCommentExcerpt('Hello world', { maxBytes: 2048 });
  assert.equal(excerptCheck.excerpt, 'Hello world');
  assert.equal(excerptCheck.truncated, false);

  const telemetryRec = buildTelemetryRecord({
    schemaVersion: 1,
    mode: 'shadow',
    shadow: true,
    model: DEFAULT_JEV_MODEL,
    requestedModel: DEFAULT_JEV_MODEL,
    endpoint: DEFAULT_JEV_ENDPOINT,
    threshold: 0.8,
    timeoutMs: 10000,
    repo: 'littledog-inds/harness-mgr',
    pr: 1122,
    eventId: 'e1',
    headSha: null,
    wake: true,
    recommendedWake: false,
    effectiveWake: true,
    shadowWouldSkip: true,
    route: ROUTE_SKIP,
    effectiveRoute: ROUTE_FIXPR,
    deterministicFloor: false,
    floorRules: [],
    failingRequiredChecks: [],
    apiCalled: true,
    degraded: false,
    degradedReason: null,
    error: null,
    latencyMs: 12,
    usage: null,
    summary: {
      total: 0,
      wakeCount: 0,
      skipCount: 0,
      humanRouteCount: 0,
      deterministicFloorCount: 0,
      jevClassifiedCount: 0,
      fallbackCount: 0,
      byCategory: {},
    },
    comments: [],
  });
  assert.equal(telemetryRec.schemaVersion, 1);
  assert.equal(telemetryRec.shadowWouldSkip, true);
});
