import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../.github/workflows/pr-operational-labels.yml', import.meta.url), 'utf8').replaceAll(
  '\r\n',
  '\n',
);

test('#983: pr-operational-labels.yml uses lean storm-free triggers without CodeQL - Code Quality or auto_merge_*', () => {
  const onSection = workflow.slice(workflow.indexOf('\non:\n'), workflow.indexOf('\npermissions:'));
  assert.match(
    onSection,
    /pull_request:\n {4}branches: \[main\]\n {4}types: \[opened, synchronize, reopened, ready_for_review, converted_to_draft\]/,
  );
  assert.match(
    onSection,
    /pull_request_target:[^\n]*\n {4}branches: \[main\]\n {4}types: \[opened, synchronize, reopened, ready_for_review, converted_to_draft\]/,
  );
  assert.match(onSection, /workflows: \[CI, CodeQL, Dependency Review\]/);
  assert.doesNotMatch(onSection, /CodeQL - Code Quality/, 'must omit CodeQL - Code Quality to prevent trigger storms');
  assert.doesNotMatch(onSection, /auto_merge_enabled|auto_merge_disabled/, 'must omit auto_merge_* triggers');
  assert.match(onSection, /^ {2}push:\n {4}branches: \[main\]$/m);
  assert.match(onSection, /^ {2}schedule:\n {4}- cron: '23 \*\/6 \* \* \*'$/m);
  assert.match(onSection, /^ {2}workflow_dispatch:$/m);
});

test('#1241: label sync queues PR events and workflow completions together before calling the reusable job', () => {
  const concurrency = workflow.split('\n  sync:\n')[1].split('\n    concurrency:\n')[1].split('\n    permissions:')[0];
  assert.ok(concurrency.includes("github.event_name == 'pull_request' && format('pr-{0}', github.event.pull_request.number)"));
  assert.ok(concurrency.includes("github.event.workflow_run.pull_requests[0].number && format('pr-{0}', github.event.workflow_run.pull_requests[0].number)"));
  assert.ok(concurrency.includes("format('head-{0}-{1}', github.event.pull_request.head.repo.id || github.event.workflow_run.head_repository.id"));
  assert.ok(concurrency.includes('github.event.pull_request.head.ref || github.event.workflow_run.head_branch'));
  assert.doesNotMatch(concurrency, /pull_request_target|head_sha/, 'fork PRs and completions without PR metadata must share the head group');
  assert.match(concurrency, /^      cancel-in-progress: false$/m);
});

test('#983: pr-operational-labels.yml delegates via SHA-pinned org reusable with minimal permissions and fork-safe guards', () => {
  assert.match(workflow, /^permissions: \{\}$/m);
  for (const perm of ['contents: read', 'checks: read', 'statuses: read', 'security-events: read', 'pull-requests: write']) {
    assert.match(workflow, new RegExp(`^ {6}${perm}$`, 'm'), `missing permission ${perm}`);
  }
  assert.match(workflow, /workflow_run\.event == 'dynamic'/, 'default CodeQL uses dynamic workflow_run events');
  assert.doesNotMatch(workflow, /actions\/checkout|secrets:\s*inherit/);

  const pinMatch = workflow.match(
    /uses: littledog-inds\/\.github\/\.github\/workflows\/pr-operational-labels-reusable\.yml@([0-9a-f]{40}) # v\d+\.\d+\.\d+$/m,
  );
  assert.ok(pinMatch, 'must pin pr-operational-labels-reusable.yml to a 40-char commit SHA');
  assert.ok(workflow.includes(`helper_ref: '${pinMatch[1]}'`), 'helper_ref must match uses SHA');
  assert.match(workflow, /^ {6}pr_number:/m);
  assert.match(workflow, /^ {6}head_sha:/m);
  assert.match(workflow, /^ {6}mode:/m);
  assert.match(workflow, /^ {6}base_branch: 'main'$/m);
});
