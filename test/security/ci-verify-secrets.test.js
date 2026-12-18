import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const workflow = readFileSync(new URL('../../.github/workflows/verify-secrets.yml', import.meta.url), 'utf8')
  .replaceAll('\r\n', '\n');
const script = workflow.split('        run: &verify |\n')[1].split('\n  qa-history:')[0].trimEnd().replace(/^          /gm, '');
const tap = 'littledog-inds/homebrew-tap';
const qa = 'littledog-inds/hm-qa';
const winget = 'WINGET_GITHUB_TOKEN';

test('#763: manual dispatch isolates each secret on a permissionless runner', () => {
  assert.match(workflow.match(/^on:\n(?:[ \t]+.*\n)+/m)?.[0], /^on:\n {2}workflow_dispatch:\n {4}inputs:\n {6}scope:\n(?: {8}.*\n)+$/);
  assert.match(workflow, /^permissions: \{\}$/m);
  const jobs = workflow.split(/^  [\w-]+:\n    name: Check /m).slice(1);
  assert.equal(jobs.length, 3);
  for (const [index, [name, repo]] of [['HOMEBREW_TAP_TOKEN', tap], ['QA_HISTORY_TOKEN', qa], [winget, "''"]].entries()) {
    const job = jobs[index];
    assert.match(job, /^    permissions: \{\}$/m);
    assert.deepEqual([...job.matchAll(/secrets\.(\w+)/g)].map((m) => m[1]), [name]);
    assert.ok(job.includes(`GH_TOKEN: \${{ secrets.${name} }}`));
    assert.ok(job.includes(`TOKEN_NAME: ${name}\n`));
    assert.ok(job.includes(`TARGET_REPO: ${repo}\n`));
    assert.ok(job.includes(index === 0 ? 'run: &verify |' : 'run: *verify'));
    const [environment, scope] = index === 1 ? ['qa-ledger', 'qa-ledger'] : ['release', 'release'];
    assert.match(job, new RegExp(`^    environment: ${environment}$`, 'm'));
    assert.match(job, new RegExp(`^    if: inputs\\.scope == '${scope}'$`, 'm'));
  }
  assert.match(workflow, /GIT_TERMINAL_PROMPT: '0'/);
  assert.match(workflow, /shell: node \{0\}/);
  assert.doesNotMatch(script, /\$\{\{/);
});

// Run the workflow's Node step in a child. Replace only GitHub and the gh/git
// commands. Check stdout and stderr for both forms of the credential.
function installFakes() {
  const calls = [];
  const scenario = JSON.parse(process.env.SCENARIO);
  const token = process.env.GH_TOKEN;
  const basic = Buffer.from(`x-access-token:${token}`).toString('base64');
  process.on('exit', () => console.log(JSON.stringify(calls)));
  globalThis.fetch = async (url, options) => {
    const api = url.startsWith('https://api.github.com/');
    calls.push([options.method ?? 'GET', url, options.redirect,
      options.headers.Authorization === (api ? `Bearer ${token}` : `Basic ${basic}`)]);
    if (scenario.networkError) throw Error(token);
    if (!api && scenario.serviceError) throw Error(basic);
    if (!api) return new Response(null, {
      status: scenario.serviceStatus ?? 200,
      headers: { 'content-type': scenario.serviceType ?? 'application/x-git-receive-pack-advertisement' },
    });
    return new Response(scenario.body ?? JSON.stringify({ permissions: { push: true }, login: token }), {
      status: scenario.status ?? 200,
    });
  };
  require('node:child_process').execFileSync = (command, args, options) => {
    calls.push([command, args, options.stdio, options.shell, ...(options.input ? [options.input] : [])]);
    if (args[0] === scenario.failCommand) throw Error(token);
    if (args[0] === 'credential') {
      return scenario.credential ?? `username=x-access-token\r\npassword=${token}\r\n`;
    }
  };
}

function run(name, repo, scenario = {}) {
  const marker = randomUUID();
  const env = { GH_TOKEN: scenario.missing ? '' : marker, TOKEN_NAME: name, TARGET_REPO: repo,
    SCENARIO: JSON.stringify(scenario) };
  if (process.env.SystemRoot) env.SystemRoot = process.env.SystemRoot;
  const child = spawnSync(process.execPath, ['--input-type=commonjs', '-'], {
    input: `(${installFakes.toString()})();\n${script}`,
    env, encoding: 'utf8', shell: false, timeout: 10000,
  });
  assert.ifError(child.error);
  const log = child.stdout + child.stderr;
  assert.ok(!log.includes(marker));
  assert.ok(!log.includes(Buffer.from(`x-access-token:${marker}`).toString('base64')));
  const calls = JSON.parse(child.stdout.trimEnd().split('\n').at(-1));
  return { calls, status: child.status, log };
}

for (const [name, repo] of [['HOMEBREW_TAP_TOKEN', tap], ['QA_HISTORY_TOKEN', qa]]) {
  test(`#763: ${name} checks both GitHub endpoints and the release Git commands`, () => {
    const remote = `https://github.com/${repo}.git`;
    const result = run(name, repo);
    assert.equal(result.status, 0, result.log);
    assert.deepEqual(result.calls, [
      ['GET', `https://api.github.com/repos/${repo}`, 'error', true],
      ['gh', ['auth', 'setup-git', '--hostname', 'github.com', '--force'], 'ignore', false],
      ['git', ['credential', 'fill'], ['pipe', 'pipe', 'ignore'], false, `url=${remote}\n\n`],
      ['GET', `${remote}/info/refs?service=git-receive-pack`, 'error', true],
      ['git', ['ls-remote', remote], 'ignore', false],
    ]);
    const missing = run(name, repo, { missing: true });
    assert.equal(missing.status, 1);
    assert.match(missing.log, /Required secret is missing/);
    assert.deepEqual(missing.calls, []);
  });
}

test('#763: each failure stops before the next request and reports the failing check', () => {
  for (const [scenario, count, message] of [
    [{ status: 401 }, 1, /HTTP 401/],
    [{ status: 403 }, 1, /HTTP 403/],
    [{ status: 404 }, 1, /HTTP 404/],
    [{ status: 201 }, 1, /HTTP 201/],
    [{ networkError: true }, 1, /GET .* failed/],
    [{ body: '{' }, 1, /GET .* failed/],
    ...['{}', '{"permissions":{"push":false}}', '{"permissions":{"push":"true"}}'].map(
      (body) => [{ body }, 1, /push permission/]),
    [{ serviceError: true }, 4, /push service.*failed/],
    [{ serviceStatus: 403 }, 4, /HTTP 403.*organization approval/],
    [{ serviceType: 'text/html' }, 4, /push service.*failed/],
    [{ failCommand: 'auth' }, 2, /gh auth setup-git failed/],
    [{ failCommand: 'credential' }, 3, /git credential fill failed/],
    [{ credential: 'username=x-access-token\npassword=other\n' }, 3, /did not return the configured token/],
    [{ credential: '' }, 3, /did not return the configured token/],
    [{ failCommand: 'ls-remote' }, 5, /git ls-remote .* failed/],
  ]) {
    const result = run('QA_HISTORY_TOKEN', qa, scenario);
    assert.equal(result.status, 1, JSON.stringify(scenario));
    assert.match(result.log, /::error::QA_HISTORY_TOKEN:/);
    assert.match(result.log, message);
    assert.equal(result.calls.length, count);
  }
});

test('#763: WinGet skips an unset token and checks only GET /user for a configured token', () => {
  const missing = run(winget, '', { missing: true });
  assert.equal(missing.status, 0);
  assert.match(missing.log, /Skipping optional WINGET_GITHUB_TOKEN/);
  assert.deepEqual(missing.calls, []);
  for (const status of [200, 201, 401, 403]) {
    const result = run(winget, '', { status });
    assert.equal(result.status, status === 200 ? 0 : 1);
    assert.deepEqual(result.calls, [['GET', 'https://api.github.com/user', 'error', true]]);
    if (status !== 200) assert.ok(result.log.includes(`HTTP ${status}`));
  }
});
