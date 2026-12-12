import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (relative) => readFileSync(new URL(relative, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const workflow = read('../.github/workflows/ai-triage.yml');
const codeowners = read('../.github/CODEOWNERS');

test('AI triage listens for opened issues, new comments, and a required numeric dispatch input', () => {
  const triggers = workflow.split('\non:\n')[1].split('\npermissions:')[0].replace(/ +#.*$/gm, '');
  assert.match(triggers, /^ {2}issues:\n {4}types: \[opened\]$/m);
  assert.match(triggers, /^ {2}issue_comment:\n {4}types: \[created\]$/m);
  assert.match(triggers, /^ {2}workflow_dispatch:\n {4}inputs:\n {6}issue_number:\n {8}description: [^\n]+\n {8}type: number\n {8}required: true$/m);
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
  const dispatch = "(github.event_name == 'workflow_dispatch' && inputs.issue_number >= 1 && !contains(inputs.issue_number, '.'))";
  const condition = workflow.split('\n    if: >-\n')[1].split('\n    uses:')[0].trim().replace(/\s+/g, ' ');
  assert.equal(condition, `${dispatch} || (github.event.issue.pull_request == null && (${opened} || ${comment}))`);
});

test('AI triage sends dispatch and webhook events to the same per-issue group and pinned helper', () => {
  const target = 'github.event.issue.number || inputs.issue_number';
  assert.ok(workflow.includes('  group: ai-triage-${{ github.repository }}-${{ ' + target + ' }}\n'));
  const [call, inputs] = workflow.split('\n    with:\n');
  const pin = call.match(/uses: littledog-inds\/\.github\/\.github\/workflows\/ai-triage-reusable\.yml@([0-9a-f]{40}) /)[1];
  assert.ok(inputs.includes(`      helper_ref: '${pin}'\n`));
  assert.ok(inputs.includes("      issue_number: ${{ format('{0}', " + target + ") }}\n"));
  assert.ok(inputs.includes("      trigger_mode: ${{ github.event_name == 'issues' && 'opened' || 'command' }}\n"));
  assert.ok(inputs.includes("      comment_id: ${{ format('{0}', github.event.comment.id || '') }}\n"));
});
