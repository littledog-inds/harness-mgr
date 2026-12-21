import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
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

test('#502, #777: docs/ci.md names every CI Gate dependency and documents the Node 26 test jobs', () => {
  assert.ok(doc.includes('`security-lint`'));
  assert.ok(doc.includes('`node-compat`'));
  assert.ok(doc.includes('`full-e2e`'));
  assert.match(doc, /Node 26 Active LTS/);
  for (const workflow of ['nightly-qa.yml', 'release.yml']) {
    const row = doc.split('\n').find(line => line.startsWith(`| \`${workflow}\` |`));
    assert.ok(row?.includes('| 26 ('), workflow);
    assert.equal(row.includes('node-compat'), workflow === 'nightly-qa.yml');
    assert.ok(row.includes(workflow === 'nightly-qa.yml' ? 'Ubuntu and macOS coverage, 4 Windows shards' : 'Ubuntu coverage, 3-OS `live-e2e`'));
  }
  assert.ok(doc.includes('`node --test --test-shard=1/4 --test-concurrency=2`'));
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

test('#515/#983: pr-milestone-sync.yml delegates via SHA-pinned org reusable and enforces pull_request_target security invariants', () => {
  const yml = read('.github', 'workflows', 'pr-milestone-sync.yml').replace(/\r\n/g, '\n');
  assert.match(yml, /pull_request_target:/);
  assert.match(yml, /types:\s*\[opened,\s*edited,\s*reopened\]/);
  assert.match(yml, /^permissions: \{\}$/m);
  assert.match(yml, /^ {6}issues:\s*read$/m);
  assert.match(yml, /^ {6}pull-requests:\s*write$/m);
  assert.equal(yml.includes('actions/checkout'), false, 'must never check out PR code');
  assert.equal(/secrets:\s*inherit/.test(yml), false, 'must never use secrets: inherit');
  assert.match(yml, /github\.event\.pull_request\.head\.repo\.full_name == github\.repository/);
  const pinMatch = yml.match(
    /uses: littledog-inds\/\.github\/\.github\/workflows\/pr-milestone-sync-reusable\.yml@([0-9a-f]{40}) # v\d+\.\d+\.\d+$/m,
  );
  assert.ok(pinMatch, 'must pin pr-milestone-sync-reusable.yml to a 40-char commit SHA');
  assert.ok(yml.includes(`helper_ref: '${pinMatch[1]}'`), 'helper_ref must match uses SHA');
  assert.ok(yml.includes("pr_number: ${{ format('{0}', github.event.pull_request.number) }}"));
});
