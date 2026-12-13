import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import { labelDiff, syncLabels } from '../scripts/pr-operational-labels.mjs';

const blocked = 'status: blocked';
const rebase = 'pr: needs-rebase';
const manual = ['pr: hold', 'status: needs owner'];
const repo = { owner: 'example', repo: 'project' };
const pr = (fields = {}, names = manual) => ({
  number: 42, state: 'open', base: { ref: 'main' }, head: { sha: 'abc' }, draft: false,
  mergeable: true, mergeable_state: 'clean', labels: names.map((name) => ({ name })), ...fields,
});

test('diff adds and removes only changed operational labels', () => {
  assert.deepEqual(labelDiff(pr({ mergeable_state: 'blocked' }), false), [{ name: blocked, add: true }]);
  assert.deepEqual(labelDiff(pr({ mergeable_state: 'blocked' }, [...manual, blocked]), false), []);
  assert.deepEqual(labelDiff(pr({}, [...manual, blocked, rebase]), false), [
    { name: blocked, add: false }, { name: rebase, add: false },
  ]);
  assert.deepEqual(labelDiff(pr({ draft: true, mergeable_state: 'dirty', mergeable: null }, [blocked]), true), [
    { name: blocked, add: false }, { name: rebase, add: true },
  ]);
});

test('unknown mergeability preserves both the presence and absence of the rebase label', () => {
  for (const names of [manual, [...manual, blocked, rebase]]) {
    assert.deepEqual(labelDiff(pr({ mergeable: null, mergeable_state: 'unknown' }, names), null), []);
  }
  assert.deepEqual(labelDiff(pr({ mergeable: false, mergeable_state: 'unknown' }), false), [{ name: rebase, add: true }]);
  assert.deepEqual(labelDiff(pr({ mergeable: true, mergeable_state: 'unknown' }, [blocked, rebase]), null),
    [{ name: rebase, add: false }]);
});

const tool = { tool: 'CodeQL', alerts_threshold: 'errors_and_warnings', security_alerts_threshold: 'medium_or_higher' };
const alert = (severity, security_severity_level = null) => ({ rule: { severity, security_severity_level } });

function fixture({
  prs = [pr()], pages = [prs], alerts = [[]], tools = [tool], checks = [[]], sha = 'abc',
} = {}) {
  const calls = [];
  const writes = [];
  const warnings = [];
  const github = {
    async request(route, args) {
      calls.push({ route, args });
      return { data: prs.find((p) => p.number === args.pull_number) };
    },
    async paginate(route, args) {
      calls.push({ route, args });
      return [{ type: 'code_scanning', parameters: { code_scanning_tools: tools } }];
    },
    async graphql(query, args) {
      calls.push({ route: 'graphql', args });
      const page = Number(args.cursor);
      return { repository: { pullRequest: { headRefOid: sha, statusCheckRollup: { contexts: {
        nodes: checks[page], pageInfo: { hasNextPage: page + 1 < checks.length, endCursor: String(page + 1) },
      } } } } };
    },
    rest: { issues: {
      addLabels: async (args) => writes.push(args),
      removeLabel: async (args) => writes.push(args),
    } },
  };
  github.paginate.iterator = async function* (route, args) {
    for (const data of route.endsWith('/alerts') ? alerts : pages) {
      calls.push({ route, args });
      if (data instanceof Error) throw data;
      yield { data };
    }
  };
  const run = (eventName = 'pull_request', payload = { pull_request: { number: 42 } }) =>
    syncLabels(github, { repo, eventName, payload }, (w) => warnings.push(w));
  return { github, run, calls, writes, warnings };
}

test('#832: an open alert at the base rule threshold blocks a green PR, including on page two', async () => {
  const f = fixture({ alerts: [[alert('error', 'low'), alert('note')], [alert('warning', 'medium')]] });
  await f.run();
  assert.deepEqual(f.warnings, []);
  assert.deepEqual(f.writes, [{ ...repo, issue_number: 42, labels: [blocked] }]);
  const requests = f.calls.filter((c) => c.route.endsWith('/alerts'));
  assert.equal(requests.length, 2);
  for (const { args } of requests) {
    assert.deepEqual(args, { ...repo, pr: 42, tool_name: 'CodeQL', state: 'open', per_page: 100 });
  }
  assert.ok(f.calls.some((c) => c.route.endsWith('/rules/branches/main')));
});

test('security and other alert thresholds act independently and follow the active rules', async () => {
  for (const [config, finding, expected] of [
    [tool, alert('warning'), true], [tool, alert('note'), false], [tool, alert('error', 'low'), false],
    [{ ...tool, security_alerts_threshold: 'critical' }, alert('error', 'high'), false],
    [{ ...tool, alerts_threshold: 'errors' }, alert('warning'), false],
    [{ ...tool, alerts_threshold: 'none', security_alerts_threshold: 'all' }, alert('warning', 'low'), true],
    [{ ...tool, alerts_threshold: 'all', security_alerts_threshold: 'none' }, alert('note'), true],
    [{ ...tool, alerts_threshold: 'none', security_alerts_threshold: 'none' }, alert('error', 'critical'), false],
  ]) {
    const f = fixture({ tools: [config], alerts: [[finding]] });
    await f.run();
    assert.deepEqual(f.warnings, []);
    assert.equal(f.writes.length, Number(expected));
  }
});

test('a native ruleset block or a draft needs no access to alert details', async () => {
  for (const draft of [false, true]) {
    const f = fixture({ prs: [pr({ mergeable_state: 'blocked', draft }, draft ? [blocked] : [])] });
    await f.run('pull_request_target', { pull_request: { number: 42, draft: !draft } });
    assert.deepEqual(f.calls.map((c) => c.route), ['GET /repos/{owner}/{repo}/pulls/{pull_number}']);
    assert.deepEqual(f.writes, [{ ...repo, issue_number: 42, ...(draft ? { name: blocked } : { labels: [blocked] }) }]);
  }
});

test('required pending and failing contexts block; optional failures and accepted conclusions clear stale labels', async () => {
  const check = { isRequired: true, status: 'COMPLETED' };
  for (const [context, fails] of [
    [{ ...check, conclusion: 'FAILURE' }, true], [{ isRequired: true, state: 'PENDING' }, true],
    [{ isRequired: true, status: 'IN_PROGRESS' }, true], [{ ...check, conclusion: 'SKIPPED' }, false],
    [{ ...check, conclusion: 'NEUTRAL' }, false], [{ isRequired: false, state: 'FAILURE' }, false],
  ]) {
    const f = fixture({ prs: [pr({ mergeable_state: 'unstable' }, fails ? [] : [blocked])],
      checks: [[{ ...check, conclusion: 'SUCCESS' }], [context]] });
    await f.run();
    assert.deepEqual(f.warnings, []);
    assert.deepEqual(f.writes, [{ ...repo, issue_number: 42, ...(fails ? { labels: [blocked] } : { name: blocked }) }]);
  }
});

test('push bounds the scan; manual and scheduled sweeps visit every page and skip closed or retargeted PRs', async () => {
  const prs = [pr({ number: 1, state: 'closed' }), pr({ number: 2, base: { ref: 'release' } }),
    pr({ number: 3, mergeable_state: 'dirty', mergeable: false })];
  for (const event of ['push', 'schedule', 'workflow_dispatch']) {
    const f = fixture({ prs, pages: [prs.slice(0, 2), prs.slice(2)] });
    await f.run(event);
    assert.deepEqual(f.warnings, []);
    assert.deepEqual(f.writes, event === 'push' ? [] : [{ ...repo, issue_number: 3, labels: [rebase] }]);
    assert.deepEqual(f.calls[0].args, { ...repo, state: 'open', base: 'main', sort: 'created', direction: 'asc', per_page: 100 });
  }
});

test('completed workflows select listed PRs or resolve a fork head SHA', async () => {
  const prs = [pr({ mergeable_state: 'blocked' })];
  for (const pull_requests of [[{ number: 42 }], []]) {
    const f = fixture({ prs });
    await f.run('workflow_run', { workflow_run: { pull_requests, head_sha: 'def' } });
    assert.deepEqual(f.warnings, []);
    assert.deepEqual(f.writes, [{ ...repo, issue_number: 42, labels: [blocked] }]);
    assert.equal(f.calls.some((c) => c.route.endsWith('/commits/{commit_sha}/pulls') && c.args.commit_sha === 'def'),
      pull_requests.length === 0);
  }
});

test('partial reads preserve blocked, update known mergeability, and redact API errors', async () => {
  const f = fixture({ prs: [pr({}, [blocked, rebase])], alerts: [[], new Error('private response')] });
  await f.run();
  assert.deepEqual(f.writes, [{ ...repo, issue_number: 42, name: rebase }]);
  assert.deepEqual(f.warnings, ['PR #42: check state unavailable; deferring the blocked label.']);
  const changed = fixture({ prs: [pr({ mergeable_state: 'unstable' }, [blocked])], sha: 'new-head' });
  await changed.run();
  assert.deepEqual(changed.writes, []);
  assert.equal(changed.warnings.length, 1);
});

test('a failed write does not stop the sweep, and a list error resolves with a warning', async () => {
  const prs = [pr({ number: 1, mergeable_state: 'blocked' }), pr({ number: 2, mergeable_state: 'blocked' })];
  const f = fixture({ prs, pages: [prs, new Error('private response')] });
  const add = f.github.rest.issues.addLabels;
  f.github.rest.issues.addLabels = (args) => {
    if (args.issue_number === 1) throw new Error('private response');
    return add(args);
  };
  await f.run('schedule');
  assert.deepEqual(f.writes, [{ ...repo, issue_number: 2, labels: [blocked] }]);
  assert.deepEqual(f.warnings, ['PR #1: label sync incomplete; the next sweep will retry.',
    'PR list unavailable; the next sweep will retry.']);
});

test('workflow checks out only trusted main, without persisted credentials or PR expressions in its script', () => {
  const workflow = readFileSync(new URL('../.github/workflows/pr-operational-labels.yml', import.meta.url), 'utf8');
  assert.match(workflow, /ref: refs\/heads\/main/);
  assert.match(workflow, /persist-credentials: false/);
  assert.match(workflow, /workflow_run.event == 'dynamic'/, 'default CodeQL and Code Quality use dynamic runs');
  assert.doesNotMatch(workflow.slice(workflow.indexOf('script: |')), /\$\{\{/);
});
