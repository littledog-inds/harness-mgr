import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { ISSUE_MARKER, runMonitor } from '../scripts/security-alerts-monitor.mjs';
import { GENERIC_SECRET_SCANNING_TYPES, GENERIC_SECRET_SCANNING_TYPES_QUERY } from '../scripts/lib/secret-scanning-types.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const API = 'https://api.github.test';
const REPO = 'octo/repo';

const codeAlert = (level, severity = 'warning') => ({ rule: { security_severity_level: level, severity, id: 'js/secret-rule' } });
const depAlert = (severity) => ({ security_advisory: { severity } });
const secretAlert = (number = 1, extra = {}) => ({
  number,
  secret: 'hunter2-raw-value',
  secret_type_display_name: 'Example Token',
  ...extra,
});
const botIssue = (number, body, extra = {}) => ({
  number,
  node_id: `I_${number}`,
  body,
  user: { login: 'github-actions[bot]' },
  ...extra,
});

function json(body, { status = 200, headers = {} } = {}) {
  return new Response(JSON.stringify(body), { status, headers });
}

/**
 * Fake GitHub API. Each alert source is an array (one page) or a Response factory.
 */
function fakeGitHub({ code = [], dependabot = [], secrets = [], genericSecrets = [], issues = [], pinFails = false } = {}) {
  const calls = [];
  const sources = {
    'code-scanning/alerts': code,
    'dependabot/alerts': dependabot,
    'secret-scanning/alerts': secrets,
  };
  async function fetchImpl(input, init = {}) {
    const url = new URL(input);
    const method = init.method || 'GET';
    const body = init.body ? JSON.parse(init.body) : undefined;
    calls.push({ method, url, body, auth: init.headers?.authorization });
    if (url.pathname === '/graphql') {
      return pinFails ? json({ errors: [{ message: 'no' }] }) : json({ data: {} });
    }
    const tail = url.pathname.replace(`/repos/${REPO}/`, '');
    if (method === 'GET' && tail in sources) {
      const source = sources[tail];
      if (typeof source === 'function') return source(url);
      if (tail === 'secret-scanning/alerts' && url.searchParams.has('secret_type')) {
        return json(genericSecrets);
      }
      return json(source);
    }
    if (method === 'GET' && tail === 'issues') return json(issues);
    if (method === 'POST' && tail === 'issues') return json({ number: 900, node_id: 'I_900' }, { status: 201 });
    return json({});
  }
  const writes = () => calls.filter((c) => c.method !== 'GET' && c.url.pathname !== '/graphql');
  return { fetchImpl, calls, writes };
}

const run = (gh, env = {}) =>
  runMonitor({
    env: { GITHUB_TOKEN: 'job-token', GITHUB_REPOSITORY: REPO, GITHUB_API_URL: API, ...env },
    fetchImpl: gh.fetchImpl,
    log: () => {},
  });

test('#493: no alerts and no tracking issue writes nothing', async () => {
  const gh = fakeGitHub();
  const result = await run(gh);
  assert.equal(result.action, 'none');
  assert.deepEqual(gh.writes(), []);
});

test('#493: queries open alerts, with code scanning scoped to main and secrets hidden', async () => {
  const gh = fakeGitHub();
  await run(gh);
  const get = (tail) => gh.calls.find((c) => c.url.pathname.endsWith(tail)).url.searchParams;
  assert.equal(get('code-scanning/alerts').get('ref'), 'refs/heads/main');
  for (const tail of ['code-scanning/alerts', 'dependabot/alerts', 'secret-scanning/alerts']) {
    assert.equal(get(tail).get('state'), 'open', tail);
  }
  assert.equal(get('secret-scanning/alerts').get('hide_secret'), 'true');
  // GitHub filters on the affected package's severity, which can differ from the advisory's.
  assert.equal(get('dependabot/alerts').get('severity'), 'medium,high,critical');
});

test('#493: medium+ alerts create one labeled, assigned issue with counts only', async () => {
  const gh = fakeGitHub({
    code: [codeAlert('high'), codeAlert('low'), codeAlert(null, 'error'), codeAlert(null, 'note')],
    dependabot: [depAlert('medium')],
    secrets: [secretAlert()],
  });
  const result = await run(gh);
  assert.equal(result.action, 'created');
  const [create, ...rest] = gh.writes();
  assert.deepEqual(rest, []);
  assert.equal(create.url.pathname, `/repos/${REPO}/issues`);
  assert.deepEqual(create.body.labels, ['type: chore', 'priority: P1', 'area: cli']);
  assert.deepEqual(create.body.assignees, ['ookla-ariel-ride']);
  assert.ok(create.body.body.startsWith(ISSUE_MARKER));
  assert.match(create.body.body, /\| Code scanning[^|]*\| 2 \|/);
  assert.match(create.body.body, /\| Dependabot[^|]*\| 1 \|/);
  assert.match(create.body.body, /\| Secret scanning[^|]*\| 1 \|/);
  // The repository is public: no alert detail may reach the issue.
  assert.doesNotMatch(create.body.body, /hunter2|Example Token|js\/secret-rule/);
  assert.ok(gh.calls.some((c) => c.url.pathname === '/graphql' && c.body.query.includes('pinIssue')));
});

test('#493: only low or note severity alerts do not open an issue', async () => {
  const gh = fakeGitHub({ code: [codeAlert('low'), codeAlert(null, 'note')] });
  assert.equal((await run(gh)).action, 'none');
});

test('#493: a failed pin does not fail the run', async () => {
  const gh = fakeGitHub({ secrets: [secretAlert()], pinFails: true });
  assert.equal((await run(gh)).action, 'created');
});

test('#493: an existing bot-authored tracking issue is updated, not duplicated', async () => {
  const gh = fakeGitHub({
    dependabot: [depAlert('critical')],
    issues: [botIssue(12, 'unrelated'), botIssue(41, `${ISSUE_MARKER}\nold`), botIssue(30, `${ISSUE_MARKER}\nold`)],
  });
  const result = await run(gh);
  assert.equal(result.action, 'updated');
  assert.deepEqual(gh.writes().map((c) => [c.method, c.url.pathname]), [['PATCH', `/repos/${REPO}/issues/30`]]);
});

test('#493: the marker in a user-authored issue or a pull request is ignored', async () => {
  const gh = fakeGitHub({
    secrets: [secretAlert()],
    issues: [
      botIssue(5, ISSUE_MARKER, { user: { login: 'someone-else' } }),
      botIssue(6, ISSUE_MARKER, { pull_request: {} }),
    ],
  });
  assert.equal((await run(gh)).action, 'created');
});

test('#493: zero alerts closes the tracking issue with a summary comment', async () => {
  const gh = fakeGitHub({ issues: [botIssue(30, `${ISSUE_MARKER}\nold`)] });
  assert.equal((await run(gh)).action, 'closed');
  const [comment, close] = gh.writes();
  assert.equal(comment.url.pathname, `/repos/${REPO}/issues/30/comments`);
  assert.match(comment.body.body, /no open/i);
  assert.deepEqual([close.method, close.body], ['PATCH', { state: 'closed', state_reason: 'completed' }]);
});

test('#493: secret scanning uses the optional token; other calls use the job token', async () => {
  const gh = fakeGitHub({ secrets: [secretAlert()] });
  await run(gh, { SECURITY_ALERTS_TOKEN: 'pat-token' });
  for (const call of gh.calls) {
    const expected = call.url.pathname.endsWith('secret-scanning/alerts') ? 'Bearer pat-token' : 'Bearer job-token';
    assert.equal(call.auth, expected, call.url.pathname);
  }
});

test('#493: an endpoint the token cannot read is reported as not checked', async () => {
  const gh = fakeGitHub({ dependabot: [depAlert('high')], secrets: () => json({}, { status: 403 }) });
  const result = await run(gh);
  assert.equal(result.action, 'created');
  assert.match(gh.writes()[0].body.body, /\| Secret scanning[^|]*\| not checked \(HTTP 403\) \|/);
});

test('#493: an unreadable source with no recorded alerts does not block auto-close', async () => {
  const first = fakeGitHub({ dependabot: [depAlert('high')], secrets: () => json({}, { status: 404 }) });
  await run(first);
  const body = first.writes()[0].body.body;

  const second = fakeGitHub({ secrets: () => json({}, { status: 404 }), issues: [botIssue(30, body)] });
  assert.equal((await run(second)).action, 'closed');
  assert.match(second.writes()[0].body.body, /not checked: Secret scanning/i);
});

test('#493: the issue stays open while a source that had alerts cannot be read', async () => {
  const first = fakeGitHub({ secrets: [secretAlert()] });
  await run(first);
  let body = first.writes()[0].body.body;

  // Two runs in a row: the recorded count must carry forward.
  for (let i = 0; i < 2; i++) {
    const gh = fakeGitHub({ secrets: () => json({}, { status: 403 }), issues: [botIssue(30, body)] });
    assert.equal((await run(gh)).action, 'updated', `run ${i + 1}`);
    body = gh.writes()[0].body.body;
    // A saved count is not a current one: do not claim the alert is still open.
    assert.match(body, /cannot check whether all alerts are closed/);
    assert.match(body, /1 at last check/);
  }
});

test('#493: every Dependabot alert the filtered query returns is counted', async () => {
  const gh = fakeGitHub({ dependabot: [{ security_advisory: { severity: 'low' }, security_vulnerability: { severity: 'medium' } }] });
  assert.equal((await run(gh)).counts.dependabot, 1);
});

test('#493: an unreadable source with no saved count keeps the issue open', async () => {
  const saved = (value) => `${ISSUE_MARKER}\n<!-- security-alerts-state: {"secretScanning":${value}} -->`;
  for (const damaged of [ISSUE_MARKER, saved('}'), saved(-1), saved(1.5), saved('"0"'), saved(1e300)]) {
    let body = damaged;
    // Two runs: "unknown" must not turn into a saved zero.
    for (let i = 0; i < 2; i++) {
      const gh = fakeGitHub({ secrets: () => json({}, { status: 403 }), issues: [botIssue(30, body)] });
      assert.equal((await run(gh)).action, 'updated', `run ${i + 1}`);
      body = gh.writes()[0].body.body;
      assert.match(body, /last count unknown/);
      assert.match(body, /cannot check whether all alerts are closed/);
      assert.doesNotMatch(body, /Security alerts are open/);
    }
  }
});

test('#493: a damaged saved count cannot cancel out a real alert', async () => {
  const body = `${ISSUE_MARKER}\n<!-- security-alerts-state: {"secretScanning":-1} -->`;
  const gh = fakeGitHub({ dependabot: [depAlert('high')], secrets: () => json({}, { status: 403 }), issues: [botIssue(30, body)] });
  assert.equal((await run(gh)).action, 'updated');
  assert.match(gh.writes()[0].body.body, /Security alerts are open/);
});

test('#493: server errors, bad credentials, and rate limits fail the run without writes', async () => {
  for (const response of [
    () => json({}, { status: 500 }),
    () => json({}, { status: 401 }),
    () => json({}, { status: 403, headers: { 'x-ratelimit-remaining': '0' } }),
    () => json({}, { status: 403, headers: { 'retry-after': '60' } }),
    () => json({}, { status: 429 }),
    // Secondary rate limit: no retry-after header, quota remaining.
    () => json({ message: 'You have exceeded a secondary rate limit.' }, { status: 403, headers: { 'x-ratelimit-remaining': '4000' } }),
    () => json({ message: 'You have triggered an abuse detection mechanism.' }, { status: 403 }),
  ]) {
    const gh = fakeGitHub({ code: response, issues: [botIssue(30, ISSUE_MARKER)] });
    await assert.rejects(run(gh), /HTTP \d{3}/);
    assert.deepEqual(gh.writes(), []);
  }
});

test('#493: the run fails when no alert source can be read', async () => {
  const denied = () => json({}, { status: 403 });
  const gh = fakeGitHub({ code: denied, dependabot: denied, secrets: denied, issues: [botIssue(30, ISSUE_MARKER)] });
  await assert.rejects(run(gh), /no alert source/i);
  assert.deepEqual(gh.writes(), []);
});

test('#493: follows Link pagination and refuses to send the token to another origin', async () => {
  const gh = fakeGitHub({
    dependabot: (url) =>
      url.searchParams.get('after')
        ? json([depAlert('high')])
        : json([depAlert('high')], { headers: { link: `<${API}/repos/${REPO}/dependabot/alerts?after=abc>; rel="next"` } }),
  });
  assert.equal((await run(gh)).counts.dependabot, 2);

  const evil = fakeGitHub({
    dependabot: () => json([], { headers: { link: '<https://evil.test/next>; rel="next"' } }),
  });
  await assert.rejects(run(evil), /origin/);
  assert.ok(evil.calls.every((c) => c.url.origin === API));
});

test('#493: requires a token and a repository', async () => {
  await assert.rejects(runMonitor({ env: {}, fetchImpl: fakeGitHub().fetchImpl }), /GITHUB_TOKEN/);
});

test('#493: the workflow runs weekly and on demand with minimal permissions', () => {
  const yml = fs
    .readFileSync(path.join(REPO_ROOT, '.github', 'workflows', 'security-alerts-monitor.yml'), 'utf8')
    .replace(/\r\n/g, '\n');
  assert.match(yml, /\n {2}schedule:\n {4}- cron: '\d+ \d+ \* \* [0-6]'\n/);
  assert.match(yml, /\n {2}workflow_dispatch:\n/);
  assert.match(yml, /\npermissions: \{\}\n\n/);
  assert.match(
    yml,
    /\n {4}permissions:\n {6}contents: read\n {6}issues: write\n {6}security-events: read\n {6}vulnerability-alerts: read\n/
  );
  assert.match(yml, /\nconcurrency:\n/);
  // The optional PAT is an environment secret, so other branches cannot read it.
  assert.match(yml, /\n {4}environment: security-monitor\n/);
  assert.ok(yml.includes('persist-credentials: false'));
  assert.ok(yml.includes('SECURITY_ALERTS_TOKEN: ${{ secrets.SECURITY_ALERTS_TOKEN }}'));
  assert.ok(yml.includes('run: node scripts/security-alerts-monitor.mjs'));
});

test('#1006: queries both default provider and generic/non-provider secret-scanning alerts and deduplicates by number', async () => {
  const gh = fakeGitHub({
    secrets: [],
    genericSecrets: [
      secretAlert(1, { secret_type: 'http_bearer_authentication_header', secret_type_display_name: 'HTTP Bearer Auth' }),
    ],
  });
  const result = await run(gh);
  assert.equal(result.action, 'created');
  assert.equal(result.counts.secretScanning, 1);

  const secretCalls = gh.calls.filter((c) => c.url.pathname.endsWith('secret-scanning/alerts'));
  assert.equal(secretCalls.length, 2);
  assert.equal(secretCalls[0].url.searchParams.get('state'), 'open');
  assert.equal(secretCalls[0].url.searchParams.get('hide_secret'), 'true');
  assert.equal(secretCalls[0].url.searchParams.get('secret_type'), null);

  assert.equal(secretCalls[1].url.searchParams.get('state'), 'open');
  assert.equal(secretCalls[1].url.searchParams.get('hide_secret'), 'true');
  const queriedTypes = (secretCalls[1].url.searchParams.get('secret_type') || '').split(',');
  assert.deepEqual(queriedTypes, [...GENERIC_SECRET_SCANNING_TYPES]);

  const body = gh.writes()[0].body.body;
  assert.match(body, /\| Secret scanning[^|]*\| 1 \|/);
  assert.doesNotMatch(body, /hunter2|HTTP Bearer Auth|http_bearer_authentication_header/);
});

test('#1006: deduplicates overlapping provider and generic secret alerts by alert number', async () => {
  const gh = fakeGitHub({
    secrets: [secretAlert(1), secretAlert(2)],
    genericSecrets: [secretAlert(2), secretAlert(3, { secret_type: 'rsa_private_key' })],
  });
  const result = await run(gh);
  assert.equal(result.action, 'created');
  assert.equal(result.counts.secretScanning, 3);
  assert.match(gh.writes()[0].body.body, /\| Secret scanning[^|]*\| 3 \|/);
});

test('#1006: follows Link pagination on generic secret-scanning query and fails closed on generic query errors', async () => {
  const paginated = fakeGitHub({
    secrets: (url) => {
      if (!url.searchParams.has('secret_type')) return json([]);
      if (url.searchParams.get('after') === 'p2') {
        return json([secretAlert(5, { secret_type: 'password' }), secretAlert(6, { secret_type: 'generic_private_key' })]);
      }
      return json([secretAlert(5, { secret_type: 'password' })], {
        headers: {
          link: `<${API}/repos/${REPO}/secret-scanning/alerts?state=open&hide_secret=true&secret_type=${GENERIC_SECRET_SCANNING_TYPES_QUERY}&after=p2>; rel="next"`,
        },
      });
    },
  });
  const res = await run(paginated);
  assert.equal(res.counts.secretScanning, 2);

  // Provider returns 200 [], generic returns 403 -> must report not checked and keep existing issue open.
  const priorBody = `${ISSUE_MARKER}\n<!-- security-alerts-state: {"codeScanning":0,"dependabot":0,"secretScanning":1} -->`;
  const deniedGeneric = fakeGitHub({
    secrets: (url) => (url.searchParams.has('secret_type') ? json({}, { status: 403 }) : json([])),
    issues: [botIssue(30, priorBody)],
  });
  const deniedRes = await run(deniedGeneric);
  assert.equal(deniedRes.action, 'updated');
  assert.equal(deniedRes.counts.secretScanning, null);
  assert.match(deniedGeneric.writes()[0].body.body, /not checked \(HTTP 403\), 1 at last check/);

  // Provider returns 2 alerts, generic returns 403 -> keep issue open and mark count as partial lower bound.
  const partialGeneric = fakeGitHub({
    secrets: (url) =>
      url.searchParams.has('secret_type')
        ? json({}, { status: 403 })
        : json([secretAlert(1), secretAlert(2)]),
  });
  const partialRes = await run(partialGeneric);
  assert.equal(partialRes.action, 'created');
  assert.equal(partialRes.counts.secretScanning, 2);
  assert.match(partialGeneric.writes()[0].body.body, /\| Secret scanning[^|]*\| at least 2 \(partial, HTTP 403\) \|/);

  // Provider returns 200 [], generic returns 500 -> must fail run without writes.
  const serverErr = fakeGitHub({
    secrets: (url) => (url.searchParams.has('secret_type') ? json({}, { status: 500 }) : json([])),
    issues: [botIssue(30, priorBody)],
  });
  await assert.rejects(run(serverErr), /HTTP 500/);
  assert.deepEqual(serverErr.writes(), []);
});
