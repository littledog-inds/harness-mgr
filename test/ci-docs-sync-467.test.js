import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');
const doc = read('docs', 'ci.md');

test('#467: docs/ci.md documents every workflow file', () => {
  const workflows = fs.readdirSync(path.join(REPO_ROOT, '.github', 'workflows')).filter((f) => /\.ya?ml$/.test(f));
  assert.ok(workflows.length > 0);
  const missing = workflows.filter((f) => !doc.includes(`[\`${f}\`](../.github/workflows/${f})`));
  assert.deepEqual(missing, [], 'add a row to the workflow table in docs/ci.md');
});

test('#467: every npm run command in docs/ci.md exists in package.json', () => {
  const { scripts } = JSON.parse(read('package.json'));
  const referenced = [...doc.matchAll(/npm run ([a-z0-9][a-z0-9:_-]*)/gi)].map((m) => m[1]);
  assert.ok(referenced.length > 0);
  assert.deepEqual(referenced.filter((name) => !Object.hasOwn(scripts, name)), []);
});

test('#467: README.md and CONTRIBUTING.md link docs/ci.md', () => {
  for (const file of ['README.md', 'CONTRIBUTING.md']) {
    assert.ok(read(file).includes('(./docs/ci.md)'), `${file} must link docs/ci.md`);
  }
});

test('#502, #777: docs/ci.md names every CI Gate dependency and documents the Node 26 + nightly/release compat matrix', () => {
  assert.ok(doc.includes('`security-lint`'));
  assert.ok(doc.includes('`node-compat`'));
  assert.ok(doc.includes('`full-e2e`'));
  assert.match(doc, /Node 26 Active LTS/);
  assert.match(doc, /20, 22, 24 \(`node-compat`\)/);
  const yml = read('.github', 'workflows', 'ci.yml');
  const gateBlock = yml.slice(yml.indexOf('\n  ci-gate:\n'));
  const needs = gateBlock.match(/needs: \[([^\]]+)\]/)[1].split(', ');
  const missing = needs.filter((job) => !doc.includes(`\`${job}\``));
  assert.deepEqual(missing, [], 'name every CI Gate dependency in docs/ci.md');
});

test('#840: docs and package.json use Fuzz Monkey naming and credit Netflix Chaos Monkey', () => {
  const readme = read('README.md');
  for (const [name, text] of [['docs/ci.md', doc], ['README.md', readme]]) {
    assert.ok(text.includes('Fuzz Monkey'), `${name} must mention Fuzz Monkey`);
    const credit = text.match(/Netflix's \[Chaos Monkey\]\(([^)\s]+)\)/);
    assert.equal(credit?.[1], 'https://netflix.github.io/chaosmonkey/', `${name} must credit Netflix Chaos Monkey`);
    assert.doesNotMatch(text, /QAos Monkey/i, `${name} must not keep stale QAos Monkey branding`);
  }
  const { scripts } = JSON.parse(read('package.json'));
  assert.equal(scripts['test:fuzz-monkey:lifecycle'], 'node ./scripts/fuzz-monkey-lifecycle-qa.mjs');
  assert.equal(scripts['test:fuzz-monkey:downlevel'], 'node ./scripts/fuzz-monkey-downlevel-qa.mjs');
  for (const rel of [
    'scripts/fuzz-monkey-lifecycle-qa.mjs',
    'scripts/fuzz-monkey-downlevel-qa.mjs',
    'scripts/lib/fuzz-monkey-oracle.mjs',
    'scripts/lib/fuzz-monkey-plan.mjs',
    'scripts/lib/fuzz-monkey-sandbox.mjs',
    'scripts/lib/fuzz-monkey-shim-runtime.mjs',
  ]) {
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `${rel} must exist`);
  }
});

function extractPrMilestoneScript() {
  const yml = read('.github', 'workflows', 'pr-milestone-sync.yml');
  const match = yml.match(/node --input-type=module <<'NODE'\r?\n([\s\S]*?)\r?\n[ \t]*NODE\b/);
  assert.ok(match, 'pr-milestone-sync.yml must embed the Node module heredoc');
  return match[1].replace(/^ {10}/gm, '');
}

test('#515: pr-milestone-sync.yml enforces pull_request_target security invariants', () => {
  const yml = read('.github', 'workflows', 'pr-milestone-sync.yml');
  assert.match(yml, /pull_request_target:/);
  assert.match(yml, /types:\s*\[opened,\s*edited,\s*reopened\]/);
  assert.match(yml, /issues:\s*read/);
  assert.match(yml, /pull-requests:\s*write/);
  assert.equal(yml.includes('actions/checkout'), false, 'must never check out PR code');
  assert.match(yml, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  const runBlock = yml.slice(yml.indexOf('run: |'));
  assert.equal(runBlock.includes('${{'), false, 'must never interpolate GitHub expressions in run script');
});

test('#515/#979: pr-milestone-sync copies same-repo Closes #N milestone and category labels while respecting manual overrides and security invariants', async () => {
  const script = extractPrMilestoneScript();
  const repo = 'example/harness-mgr';
  const patches = [];
  const labelPosts = [];
  const state = {
    livePrMilestone: null,
    livePrLabels: [],
    issues: {
      515: {
        number: 515,
        milestone: { number: 12, title: 'v2.12.0' },
        labels: [
          { name: 'type: bug' },
          { name: 'priority: P2' },
          { name: 'area: cli' },
          { name: 'triage: needed' },
          { name: 'status: blocked' },
          { name: 'effort: M' },
          { name: 'outcome: shipped' },
          { name: 'owner request' },
          { name: 'github-actions' },
        ],
      },
      516: {
        number: 516,
        milestone: { number: 13, title: 'v2.13.0' },
        labels: [
          { name: 'type: bug' },
          { name: 'priority: P0' },
          { name: 'area: tui' },
          { name: 'accessibility' },
          { name: 'pr: hold' },
        ],
      },
      77: { number: 77, milestone: { number: 99, title: 'wrong-fenced' }, labels: [{ name: 'type: chore' }] },
      88: { number: 88, milestone: { number: 98, title: 'wrong-inline' }, labels: [{ name: 'type: docs' }] },
      601: { number: 601, pull_request: {}, milestone: { number: 77, title: 'wrong-pr' }, labels: [{ name: 'type: perf' }] },
    },
  };

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const url = new URL(req.url, 'http://127.0.0.1');
      const labelMatch = url.pathname.match(/^\/repos\/example\/harness-mgr\/issues\/(\d+)\/labels$/);
      if (labelMatch && req.method === 'POST' && Number(labelMatch[1]) === 600) {
        labelPosts.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify([]));
        return;
      }
      const m = url.pathname.match(/^\/repos\/example\/harness-mgr\/issues\/(\d+)$/);
      if (!m) {
        res.writeHead(404);
        res.end();
        return;
      }
      const num = Number(m[1]);
      if (req.method === 'PATCH' && num === 600) {
        patches.push(JSON.parse(Buffer.concat(chunks).toString('utf8')));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 600, milestone: { number: 12 } }));
        return;
      }
      if (req.method === 'GET' && num === 600) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ number: 600, milestone: state.livePrMilestone, labels: state.livePrLabels }));
        return;
      }
      const issue = state.issues[num];
      if (!issue) {
        res.writeHead(404);
        res.end(JSON.stringify({ message: 'Not Found' }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(issue));
    });
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-pr-ms-515-'));
  const eventPath = path.join(tempRoot, 'event.json');

  const runEvent = (prPayload) =>
    new Promise((resolve, reject) => {
      fs.writeFileSync(eventPath, JSON.stringify({ pull_request: prPayload }), 'utf8');
      const child = spawn(process.execPath, ['--input-type=module'], {
        shell: false,
        windowsHide: true,
        stdio: ['pipe', 'pipe', 'pipe'],
        env: {
          ...process.env,
          GH_TOKEN: 'test-token',
          GITHUB_REPOSITORY: repo,
          GITHUB_EVENT_PATH: eventPath,
          GITHUB_API_URL: `http://127.0.0.1:${port}`,
        },
      });
      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (c) => {
        stdout += c.toString('utf8');
      });
      child.stderr.on('data', (c) => {
        stderr += c.toString('utf8');
      });
      child.on('error', reject);
      child.on('close', (status) => resolve({ status, stdout, stderr }));
      child.stdin.end(script, 'utf8');
    });

  try {
    // 1. Copies milestone from first valid Fixes #515 and merges category labels across #515 + #516 (highest priority P0 wins, lifecycle labels excluded)
    const okRes = await runEvent({
      number: 600,
      milestone: null,
      head: { repo: { full_name: repo } },
      body: [
        '```md',
        'Closes #77',
        '```',
        'Example `Closes #88` and Closes other/repo#515 and Closes #9999 and Resolves #601.',
        'Fixes #515',
        'Closes #516',
      ].join('\n'),
    });
    assert.equal(okRes.status, 0, okRes.stderr);
    assert.deepEqual(patches, [{ milestone: 12 }]);
    assert.deepEqual(labelPosts, [{ labels: ['type: bug', 'priority: P0', 'area: cli', 'area: tui', 'accessibility'] }]);

    // 2. Never overwrites manual live milestone, type:*, or priority:* — still adds missing area:* / accessibility labels
    patches.length = 0;
    labelPosts.length = 0;
    state.livePrMilestone = { number: 15, title: 'v3.0.0' };
    state.livePrLabels = [{ name: 'type: feature' }, { name: 'priority: P1' }, { name: 'area: cli' }];
    const manualRes = await runEvent({
      number: 600,
      milestone: { number: 15, title: 'v3.0.0' },
      head: { repo: { full_name: repo } },
      body: 'Closes #515\nCloses #516',
    });
    assert.equal(manualRes.status, 0, manualRes.stderr);
    assert.deepEqual(patches, []);
    assert.deepEqual(labelPosts, [{ labels: ['area: tui', 'accessibility'] }]);

    // 3. No-op when milestone and all eligible labels are already present
    patches.length = 0;
    labelPosts.length = 0;
    state.livePrLabels = [
      { name: 'type: feature' },
      { name: 'priority: P1' },
      { name: 'area: cli' },
      { name: 'area: tui' },
      { name: 'accessibility' },
    ];
    const noopRes = await runEvent({
      number: 600,
      milestone: { number: 15, title: 'v3.0.0' },
      head: { repo: { full_name: repo } },
      body: 'Closes #515\nCloses #516',
    });
    assert.equal(noopRes.status, 0, noopRes.stderr);
    assert.deepEqual(patches, []);
    assert.deepEqual(labelPosts, []);

    // 4. Skips fork PRs completely
    state.livePrMilestone = null;
    state.livePrLabels = [];
    const forkRes = await runEvent({
      number: 600,
      milestone: null,
      head: { repo: { full_name: 'fork-user/harness-mgr' } },
      body: 'Closes #515',
    });
    assert.equal(forkRes.status, 0, forkRes.stderr);
    assert.deepEqual(patches, []);
    assert.deepEqual(labelPosts, []);
  } finally {
    server.close();
    rmTemp(tempRoot);
  }
});
