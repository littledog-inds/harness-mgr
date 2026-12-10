import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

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

test('#502: docs/ci.md describes the Node 24 and 26 LTS job that CI Gate needs', () => {
  assert.ok(doc.includes('`test-node-lts`'));
  assert.match(doc, /`main` adds [^\n]*Node 24 and 26/);
  const yml = read('.github', 'workflows', 'ci.yml');
  const needs = yml.match(/needs: \[(static-analysis[^\]]*)\]/)[1].split(', ');
  const missing = needs.filter((job) => !doc.includes(`\`${job}\``));
  assert.deepEqual(missing, [], 'name every CI Gate dependency in docs/ci.md');
});
