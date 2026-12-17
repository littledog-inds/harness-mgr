import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');
const workflow = () => read('.github', 'workflows', 'link-check.yml');
const config = () => read('.lychee.toml');

/** Return the compiled `exclude` regexes from `.lychee.toml` (TOML literal strings). */
function excludes() {
  const block = /^exclude = \[\n([\s\S]*?)^\]/m.exec(config());
  assert.ok(block, '.lychee.toml needs a multi-line exclude array');
  return [...block[1].matchAll(/^\s*'([^']+)',/gm)].map((m) => new RegExp(m[1]));
}
const excluded = (url) => excludes().some((re) => re.test(url));

test('#498: link check runs weekly and on demand, never on pull requests or pushes', () => {
  const yml = workflow();
  assert.match(yml, /^ {2}schedule:\n {4}- cron: '\d{1,2} \d{1,2} \* \* [0-6]'$/m);
  assert.match(yml, /^ {2}workflow_dispatch:/m);
  assert.doesNotMatch(yml, /^ {2}(pull_request|pull_request_target|push|merge_group):/m);
});

test('#498/#984: link check calls SHA-pinned link-check-reusable.yml with read-only permissions', () => {
  const yml = workflow();
  assert.match(
    yml,
    /uses: littledog-inds\/\.github\/\.github\/workflows\/link-check-reusable\.yml@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m,
  );
  assert.match(yml, /^permissions:\n {2}contents: read\n/m);
  assert.doesNotMatch(yml, /: write\b|secrets:\s*inherit/);
});

test('#498: link check covers the three targets, loads the config, and fails into the job summary', () => {
  const args = /^ {6}args: (.+)$/m.exec(workflow())?.[1] ?? '';
  // lychee only auto-loads `lychee.toml`, so the dotfile must be named explicitly.
  assert.match(args, /--config \.lychee\.toml /);
  for (const target of ['README.md', "'docs/**/*.md'", 'catalog/registry.json']) {
    assert.ok(args.split(/\s+/).includes(target), `args must include ${target}`);
  }
  assert.match(workflow(), /^ {6}fail: true$/m);
  assert.match(workflow(), /^ {6}job_summary: true$/m);
});

test('#498: lychee config bounds timeouts and retries and tolerates rate limiting', () => {
  const toml = config();
  for (const key of ['timeout', 'max_retries', 'retry_wait_time', 'max_concurrency']) {
    assert.match(toml, new RegExp(`^${key} = [1-9]\\d*$`, 'm'));
  }
  // Exact list: a wider range such as "200..=499" would hide every dead link.
  assert.match(toml, /^accept = \["200\.\.=299", "429"\]$/m);
});

test('#498: lychee excludes local, placeholder, and bot-blocked URLs', () => {
  for (const url of [
    'http://localhost:3000/',
    'http://127.0.0.1:8080/health',
    'http://[::1]/',
    'https://example.com/path',
    'https://docs.example.org/',
    'https://%3Chost%3E:%3Cport%3E/',
    'https://%3chost%3e/',
    'https://api.github.com/',
    'https://www.npmjs.com/package/harness-mgr',
  ]) {
    assert.ok(excluded(url), `${url} should be excluded`);
  }
});

test('#498: lychee excludes do not hide real links', () => {
  for (const url of [
    'https://github.com/littledog-inds/harness-mgr',
    'https://api.github.com/repos/lycheeverse/lychee-action',
    'https://localhost.run/docs',
    'https://example.com.attacker.test/',
    'https://notexample.com/',
    'https://nodejs.org/en/download',
  ]) {
    assert.ok(!excluded(url), `${url} should be checked`);
  }
});

test('#498: docs/ci.md documents the link check and how to run it locally', () => {
  const doc = read('docs', 'ci.md');
  assert.match(doc, /\[`link-check\.yml`\]\(\.\.\/\.github\/workflows\/link-check\.yml\)/);
  assert.match(doc, /lychee --config \.lychee\.toml/);
  assert.ok(doc.includes('HM_LIVE_UPSTREAM=1 node --test test/ecosystem/skill-context7-selector.test.js'));
  assert.ok(doc.includes('upstream-skill-selectors'));
});

/** Extract a single top-level job block from a GitHub Actions workflow file. */
function jobBlock(yml, jobId) {
  const marker = `\n  ${jobId}:\n`;
  const start = yml.indexOf(marker);
  assert.ok(start >= 0, `workflow must define job "${jobId}"`);
  const rest = yml.slice(start + marker.length);
  const nextJob = rest.search(/\n {2}[a-zA-Z0-9_-]+:\n/);
  return nextJob >= 0 ? rest.slice(0, nextJob) : rest;
}

/** Build a `data:text/javascript;base64,...` preload that stubs `globalThis.fetch` and logs requested URLs. */
function fetchStubDataUrl(status) {
  const code = [
    `const status = ${Number(status)};`,
    'globalThis.fetch = async (input) => {',
    '  const url = typeof input === "string" ? input : input instanceof URL ? input.href : String(input?.url || input);',
    '  process.stderr.write(`HM_STUB_FETCH=${url}\\n`);',
    '  return new Response(status === 200 ? "# find-docs\\n" : "Not Found", { status });',
    '};',
  ].join('\n');
  return `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
}

/** Extract a single step from a job block matching `predicate`. */
function findJobStep(job, predicate, label) {
  const stepsIdx = job.indexOf('\n    steps:\n');
  assert.ok(stepsIdx >= 0, 'job must define steps');
  const steps = job.slice(stepsIdx + '\n    steps:\n'.length).split(/\n(?= {6}- )/);
  const hit = steps.find(predicate);
  assert.ok(hit, `job must include step: ${label}`);
  return hit;
}

/** Extract `HM_LIVE_UPSTREAM` and the `run:` command from the live selector step in `job`. */
function liveSelectorStepContract(job) {
  const step = findJobStep(job, (s) => /^ {8}run:\s*.*skill-context7-selector\.test\.js/m.test(s), 'live skill-context7 selector run');
  const runCmd = /^ {8}run:\s*(.+)$/m.exec(step)?.[1]?.trim() ?? '';
  const stepEnvVal = /^ {8}env:\n(?: {10}[A-Z0-9_]+:.*\n)*? {10}HM_LIVE_UPSTREAM:\s*['"]?([^'"\s]+)['"]?$/m.exec(step)?.[1];
  const inlineEnvMatch = /^HM_LIVE_UPSTREAM=['"]?([^'"\s]+)['"]?\s+(.+)$/.exec(runCmd);
  const envVal = inlineEnvMatch ? inlineEnvMatch[1] : stepEnvVal;
  const cmd = inlineEnvMatch ? inlineEnvMatch[2].trim() : runCmd;
  return { step, envVal, cmd };
}

test('#987: link-check.yml wires the live upstream skill-context7 selector check as an enforced job', () => {
  const yml = workflow();
  const job = jobBlock(yml, 'upstream-skill-selectors');

  assert.match(job, /^ {4}runs-on: ubuntu-latest$/m);
  assert.match(job, /^ {4}timeout-minutes: [1-9]\d*$/m);
  assert.doesNotMatch(job, /^\s*continue-on-error:\s*true\b/m);
  assert.doesNotMatch(job, /^\s*if:/m);
  assert.doesNotMatch(job, /\$\{\{/);

  assert.match(job, /uses: actions\/checkout@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.match(job, /^\s+persist-credentials: false$/m);
  assert.match(job, /uses: actions\/setup-node@[0-9a-f]{40} # v\d+\.\d+\.\d+$/m);
  assert.match(job, /^\s+package-manager-cache: false$/m);

  const { envVal, cmd } = liveSelectorStepContract(job);
  assert.equal(envVal, '1', 'live selector step must set HM_LIVE_UPSTREAM=1 on the same step');
  assert.equal(cmd, 'node --test test/ecosystem/skill-context7-selector.test.js');
});

test('#987: executing the wired workflow command runs the live upstream selector check and fails on upstream 404', () => {
  const job = jobBlock(workflow(), 'upstream-skill-selectors');
  const { envVal, cmd } = liveSelectorStepContract(job);
  assert.equal(envVal, '1');
  const parts = cmd.split(/\s+/);
  assert.equal(parts[0], 'node');
  const testArgs = parts.slice(1);
  const testFile = testArgs.find((a) => a.endsWith('.test.js'));
  assert.ok(testFile, 'wired command must name a test file');
  const testSource = read(...testFile.split('/'));
  assert.match(testSource, /HM_LIVE_UPSTREAM !== '1'/);

  const expectedUrl = 'https://raw.githubusercontent.com/upstash/context7/HEAD/skills/find-docs/SKILL.md';
  const runWith = (liveVal, status, extraArgs = []) => {
    const env = { ...process.env };
    delete env.HM_LIVE_UPSTREAM;
    delete env.NODE_TEST_CONTEXT;
    if (liveVal !== undefined) env.HM_LIVE_UPSTREAM = liveVal;
    // Put Node test options before positional test file paths for Node 20 compatibility.
    return spawnSync(process.execPath, ['--import', fetchStubDataUrl(status), '--test-reporter=tap', ...extraArgs, ...testArgs], {
      cwd: REPO_ROOT,
      env,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    });
  };

  const combined = (res) => `${res.stdout}\n${res.stderr}`;

  // Without HM_LIVE_UPSTREAM=1 (unset, '0', or 'true'), the live check stays skipped with zero network calls.
  for (const val of [undefined, '0', 'true']) {
    const skipped = runWith(val, 404, ['--test-name-pattern', 'live upstream skill folder exists']);
    assert.equal(skipped.status, 0, combined(skipped));
    assert.ok(!combined(skipped).includes('HM_STUB_FETCH='), `expected no fetch when HM_LIVE_UPSTREAM=${String(val)}`);
    assert.match(skipped.stdout, /skipped 1/);
  }

  // With the exact env value wired in link-check.yml, HTTP 200 executes the live check and passes.
  const ok = runWith(envVal, 200);
  assert.equal(ok.status, 0, combined(ok));
  assert.ok(combined(ok).includes(`HM_STUB_FETCH=${expectedUrl}`), `expected fetch of ${expectedUrl}, got:\n${combined(ok)}`);
  assert.match(ok.stdout, /skipped 0/);
  assert.match(ok.stdout, /fail 0/);

  // A 404 (upstream rename/removal) fails the wired command with a non-zero exit code.
  const missing = runWith(envVal, 404, ['--test-name-pattern', 'live upstream skill folder exists']);
  assert.notEqual(missing.status, 0, '404 from upstream must fail the workflow check');
  assert.ok(combined(missing).includes(`HM_STUB_FETCH=${expectedUrl}`), `expected fetch of ${expectedUrl}, got:\n${combined(missing)}`);
  assert.match(missing.stdout, /returned 404/);
});
