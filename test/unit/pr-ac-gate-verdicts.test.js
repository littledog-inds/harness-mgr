import assert from 'node:assert/strict';
import test from 'node:test';
import {
  AC_GATE_MARKER, PENDING_CI_NOTE_PREFIX, computeCriterionHash, extractCriteriaByHash,
  isPureCiCriterion, parseGateMetadata, readBoundedContext, reconcilePendingCiComment, reconcilePrPendingCi,
  resolveCriterionVerdict, serializeGateMetadata, summarizeCiStatus,
} from '../../scripts/pr-ac-gate-pending.mjs';
import { evaluateWithContext, summarizePrBody } from '../../scripts/lib/pr-ac-context.mjs';

const headSha = 'a'.repeat(40);
const baseSha = 'b'.repeat(40);
const checks = '`npm run lint && npm run typecheck && npm test` pass cleanly.';
const mixed = 'Add unit tests for parsing and npm test passes.';
const loc = 'Each module under `src/` is <= 1,000 LOC, enforced by a unit test.';
const table = 'Record BEFORE and AFTER timing baselines in the PR description.';
const success = { id: 10, name: 'CI Gate', status: 'completed', conclusion: 'success',
  app: { slug: 'github-actions' }, details_url: 'https://github.com/org/repo/actions/runs/10/job/20' };
const suite = { ...success, id: 11, name: 'ubuntu-latest / Node 26' };
const staticChecks = { ...success, id: 12, name: 'Static analysis (Oxlint + Typecheck)' };
const jobs = [success, suite, staticChecks];
const passed = summarizeCiStatus(jobs);
const pending = summarizeCiStatus([{ name: 'Tests', status: 'in_progress' }]);
const failed = summarizeCiStatus([{ ...success, conclusion: 'failure' }]);
const key = text => computeCriterionHash(1375, text);
const lookup = texts => extractCriteriaByHash(1375, texts.map(t => '- [ ] ' + t).join('\r\n'));

function comment(texts) {
  const criteria = texts.map(text => ({ issue: 1375, hash: key(text), verdict: 'FAIL', confidence: 0.03 }));
  return [
    AC_GATE_MARKER, '### Lifecycle checks', '### Acceptance criteria evaluation',
    ...texts.map(text => {
      const cell = text.replaceAll('`', '').replaceAll('<', '&lt;').slice(0, 160);
      return `| #1375 | ${cell} | **FAIL** | 3% | stale |`;
    }),
    '_Enforcement: shadow_',
    serializeGateMetadata({ v: 1, headSha, baseSha, runId: 33, runAttempt: 1, prNumber: 42,
      lifecyclePassed: true, evaluator: 'jev', overflowCount: 0, criteria }),
  ].join('\r\n');
}

test('#1375 only complete execution assertions inherit successful CI', () => {
  for (const text of [
    checks, 'npm run lint and npm test pass cleanly.', 'npm run lint && npm run typecheck && npm test',
    'All CI checks passed.', 'Lint, typecheck, and all tests pass.', 'CI is green.',
    'npm run lint && npm run typecheck && npm run man:check && npm run trust:check && npm test pass cleanly with 0 failures.',
    'Unit tests pass without regressions.',
  ]) {
    assert.equal(isPureCiCriterion(text), true, text);
    for (const baseVerdict of ['FAIL', 'PENDING']) {
      assert.equal(resolveCriterionVerdict({ criterionText: text, baseVerdict, ciState: 'passed' }), 'PASS');
      for (const ciState of ['failed', 'cancelled', 'unavailable', 'skipped']) {
        assert.equal(resolveCriterionVerdict({ criterionText: text, baseVerdict, ciState }), 'FAIL');
      }
    }
  }
  for (const text of [
    'npm lint passes.', 'npm run TYPECHECK passes.', 'NPM test passes.', 'npm test:coverage passes.',
    mixed, 'actionlint and zizmor report zero errors.', 'npm test passes and add docs', 'npm test passes with 100% coverage.',
    'Tests cover the new behavior and pass.', 'Document npm test.', 'npm test passes; no dependencies.',
    'Pass npm test and remove the fallback.', 'run npm test -- --update', 'CI checks pass after a migration.',
  ]) {
    assert.equal(isPureCiCriterion(text), false, text);
    assert.equal(resolveCriterionVerdict({ criterionText: text, baseVerdict: 'FAIL', ciState: 'passed' }), 'FAIL');
  }
});

test('#1375 pending -> passed or failed, with consistent table, note and checkoff metadata', () => {
  const texts = [checks, mixed, 'Document the API.'];
  const opts = { fullCriteriaByKey: lookup(texts) };
  const raw = comment(texts);
  const first = reconcilePendingCiComment(raw, pending, opts);
  assert.ok(first.body.includes(PENDING_CI_NOTE_PREFIX));
  for (const ci of [passed, failed, { ...passed, state: 'cancelled' }, { ...passed, incomplete: true },
    { ...passed, available: false }, { ...passed, counts: { ...passed.counts, pending: 1 } },
    { ...passed, counts: { ...passed.counts, failed: 1 } }]) {
    const next = reconcilePendingCiComment(first.body, ci, opts);
    assert.ok(!next.body.includes(PENDING_CI_NOTE_PREFIX));
    assert.doesNotMatch(next.body, /PENDING/);
    const rows = parseGateMetadata(next.body).criteria;
    assert.deepEqual(rows.map(r => r.verdict), [ci === passed ? 'PASS' : 'FAIL', 'FAIL', 'FAIL']);
    assert.equal(rows[0].confidence, ci === passed ? 1 : 0);
    if (ci === passed) assert.match(next.body, /\*\*PASS\*\* \| 100% \| CI completed: 3 passed, 0 failed, 0 pending/);
    assert.equal(reconcilePendingCiComment(next.body, ci, opts).changed, false);
  }
  const direct = reconcilePendingCiComment(raw, passed, opts);
  assert.equal(parseGateMetadata(direct.body).criteria[0].verdict, 'PASS');
  assert.equal(parseGateMetadata(reconcilePendingCiComment(direct.body, failed, opts).body).criteria[0].verdict, 'FAIL');
  assert.equal(reconcilePendingCiComment(raw, passed).changed, false, 'missing full text with changed hash');
  const hidden = 'npm test passes.' + ' '.repeat(160) + 'Add code.';
  assert.equal(reconcilePendingCiComment(comment([hidden]), passed).changed, false);
});

test('#1375 no success from unrelated checks or a skipped, absent or unfinished monitored workflow', () => {
  for (const runs of [[success], [success, suite], [success, staticChecks], [suite, staticChecks]]) {
    const status = summarizeCiStatus(runs, { state: 'success', statuses: [
      { context: suite.name, state: 'success' }, { context: staticChecks.name, state: 'success' },
    ] });
    assert.equal(reconcilePendingCiComment(comment([checks]), status, { fullCriteriaByKey: lookup([checks]) }).changed, false);
  }
  const wrongRun = summarizeCiStatus(jobs, null, { monitoredWorkflowRuns: [{ ...success, id: 42 }] });
  assert.equal(reconcilePendingCiComment(comment(['npm test passes.']), wrongRun).changed, false);
  for (const untrusted of [
    { ...suite, app: { slug: 'other' } },
    { ...suite, details_url: 'https://github.com/org/repo/actions/runs/101/job/20' },
  ]) {
    const ci = summarizeCiStatus([success, untrusted], null, { monitoredWorkflowRuns: [success] });
    assert.equal(reconcilePendingCiComment(comment(['npm test passes.']), ci).changed, false);
  }
  const security = { ...success, id: 13, name: 'Security lint (actionlint + zizmor + gitleaks)' };
  const conditional = comment(['actionlint and zizmor report zero errors.']);
  assert.equal(reconcilePendingCiComment(conditional, summarizeCiStatus([...jobs, security])).changed, false);
  const docsOnly = summarizeCiStatus([success, { ...suite, name: 'ubuntu-latest / Node 26', conclusion: 'skipped' }]);
  const texts = ['npm test passes.', 'CI Gate passes.'];
  const updated = reconcilePendingCiComment(comment(texts), docsOnly);
  assert.deepEqual(parseGateMetadata(updated.body).criteria.map(r => r.verdict), ['FAIL', 'PASS']);
  for (const runs of [[], [{ ...success, conclusion: 'neutral' }], [{ ...success, conclusion: 'skipped' }],
    [{ ...success, id: 1 }, { id: 2, status: 'queued' }]]) {
    assert.notEqual(summarizeCiStatus([success], null, { monitoredWorkflowRuns: runs }).state, 'passed');
  }
});

const body = '## Timing baselines\r\n| BEFORE | AFTER |\r\n| --- | --- |\r\n| 115 ms | 20 ms |\r\nprivate-value';
const files = ['src/core.js', 'test/core.test.js', 'src/old.js'].map((filename, i) => ({
  filename, sha: String(i + 1).repeat(40), status: i === 2 ? 'removed' : 'modified',
}));
function blob(sha, text) {
  return { sha, encoding: 'base64', size: Buffer.byteLength(text), content: Buffer.from(text).toString('base64') };
}

test('#1375 supplements a bounded diff with complete blob LOC and fixed PR body facts only', async () => {
  for (const eol of ['\n', '\r\n', '\r']) {
    const calls = [];
    const result = await evaluateWithContext({
      criteria: [checks, loc, table].map(text => ({ issue: 1375, text })), body, headSha, baseSha, changedFiles: 3,
      get: async path => {
        calls.push(path);
        if (path.startsWith('/compare/')) return { files };
        const sha = path.split('/').at(-1);
        return blob(sha, sha === files[0].sha ? 'a' + eol + 'b' + eol : 'a' + eol + eol + 'c');
      },
      kit: {
        buildBoundedPrDiff: (list, { maxBytes }) => {
          assert.deepEqual(list, files);
          return { diff: 'x'.repeat(maxBytes) };
        },
        evaluateCriteria: ({ criteria, diff }) => {
          assert.deepEqual(criteria.map(c => c.text), [loc, table]);
          assert.ok(Buffer.byteLength(diff) <= 64 * 1024);
          assert.match(diff, /"maxChangedFileLOC":3/);
          assert.match(diff, /"maxChangedSrcLOC":2/);
          assert.match(diff, /"before","after"/);
          assert.match(diff, /"timedRows":1/);
          assert.doesNotMatch(diff, /private-value/);
          return { results: criteria };
        },
      },
    });
    assert.equal(result.length, 2);
    assert.deepEqual(calls, [`/compare/${baseSha}...${headSha}`, ...files.slice(0, 2).map(f => '/git/blobs/' + f.sha)]);
  }
  assert.deepEqual(summarizePrBody('## Localization decisions\n### Aftermath'), []);
  assert.deepEqual(summarizePrBody('## Baselines and Timings for CI shards')[0].labels, ['baseline', 'timing', 'ci', 'shard']);
  assert.equal(summarizePrBody('## Timing\n'.repeat(200)).length, 10);
  assert.deepEqual(summarizePrBody('```\n## Timing\n```'), []);
});

test('#1375 timing units in table headers apply only to that column and table', () => {
  const lines = [
    '## Slowest tests (Linux, macOS, Windows, WSL)',
    '| Test File | BEFORE (ms) | AFTER (ms) |', '| --- | --- | --- |',
    ...Array(20).fill('| `file.js` | `117,651` | `50,156.5` |'),
    '| 123 | missing | missing |', '', '| File | LOC |', '| --- | --- |', '| file.js | 300 |',
    '<!-- hm-ac-evidence -->', '### Timing baselines', '- [x] Record CI timings.', '<!-- /hm-ac-evidence -->',
  ];
  for (const eol of ['\n', '\r\n']) {
    assert.deepEqual(summarizePrBody(lines.join(eol)), [{
      labels: ['slowest', 'linux', 'windows', 'macos', 'wsl', 'before', 'after'], tableRows: 24, timedRows: 20,
    }]);
  }
});

test('#1375 incomplete inventory or blobs cannot supply a misleading LOC maximum', async () => {
  const opts = { criteria: [{ issue: 1375, text: loc }], body, baseSha, headSha, changedFiles: 3 };
  for (const value of [null, { files: [] }, { files: [{ ...files[0], sha: '../file' }, ...files.slice(1)] }, { files }]) {
    const get = async path => {
      if (path.startsWith('/compare/')) return value;
      assert.match(path, /^\/git\/blobs\/[a-f0-9]{40}$/);
      return blob(path.split('/').at(-1), 'binary\0');
    };
    assert.deepEqual(await evaluateWithContext({ ...opts, get }), []);
  }
});

test('#1375 refresh checks live CI, head and PR body before updating the shared gate comment', async () => {
  const texts = [checks, mixed, loc, 'CI is green and the PR description includes timing baselines.',
    'npm run test:e2e:lifecycle must pass and the PR body must include timings.',
    'Windows tests exit 0 and the PR body includes timings.'];
  const bot = { id: 99, user: { login: 'github-actions[bot]' }, body: comment(texts) };
  for (const scenario of ['success', 'changed', 'status-truncated', 'failure', 'late-failure', 'evaluator-error']) {
    const patches = [];
    let reads = 0;
    const result = await reconcilePrPendingCi({
      token: 'fixture', repo: 'org/repo', prNumber: 42, expectedHeadSha: headSha, selfRunId: 33,
      evaluate: async ({ criteria }) => {
        assert.deepEqual(criteria.map(c => c.text), [loc]);
        if (scenario === 'evaluator-error') throw new Error('offline');
        return texts.map(text => ({ issue: 1375, hash: key(text), verdict: 'PASS', confidence: 0.91 }));
      },
      fetchImpl: async (url, init) => {
        const path = new URL(url).pathname;
        if (init.method === 'PATCH') {
          patches.push(JSON.parse(init.body).body);
          return Response.json({});
        }
        if (path.endsWith('/pulls/42')) {
          reads++;
          return Response.json({ state: 'open', head: { sha: headSha }, base: { sha: baseSha },
            body: reads > 1 && scenario === 'changed' ? 'edited' : body, changed_files: 3 });
        }
        if (path.endsWith('/issues/42/comments')) return Response.json([bot]);
        if (path.endsWith('/issues/comments/99')) return Response.json(bot);
        if (path.endsWith('/issues/1375')) return Response.json({ body: texts.map(t => '- [ ] ' + t).join('\n') });
        if (path.endsWith('/check-runs')) return Response.json({ total_count: jobs.length, check_runs: jobs });
        if (path.endsWith('/status')) return Response.json({ state: 'pending', statuses: [], total_count: scenario === 'status-truncated' ? 1 : 0 });
        if (path.endsWith('/runs')) return Response.json({ workflow_runs: [
          scenario === 'failure' || (reads > 1 && scenario === 'late-failure') ? { ...success, conclusion: 'failure' } : success,
        ] });
        assert.fail(path);
      },
    });
    if (['changed', 'late-failure', 'failure', 'status-truncated'].includes(scenario)) {
      assert.equal(result.updated, false);
      assert.deepEqual(patches, []);
    } else {
      assert.equal(patches.length, 1);
      assert.deepEqual(parseGateMetadata(patches[0]).criteria.map(c => c.verdict),
        ['PASS', 'FAIL', scenario === 'evaluator-error' ? 'FAIL' : 'PASS', 'FAIL', 'FAIL', 'FAIL']);
    }
  }
});

test('#1375 stop the evidence download at the byte limit before JSON parsing', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) { controller.enqueue(new Uint8Array(16)); },
    cancel() { cancelled = true; },
  });
  await assert.rejects(readBoundedContext(new Response(stream), 32), /exceeds byte limit/);
  assert.ok(cancelled);
  assert.equal(await readBoundedContext(new Response('é'), 2), 'é');
});
