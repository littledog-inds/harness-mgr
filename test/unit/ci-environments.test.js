import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';

const read = (f) => readFileSync(new URL(f, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
const release = read('../../.github/workflows/release.yml');
const verify = read('../../.github/workflows/verify-secrets.yml');
const docs = read('../../docs/ci.md');

function jobBlock(text, name) {
  const match = text.match(new RegExp(`^  ${name}:\\n((?:(?:    .*)?\\n)+)`, 'm'));
  assert.ok(match, `job ${name} exists`);
  return match[1];
}

test('#776: jobs that read publishing secrets bind environment: release', () => {
  for (const job of ['release', 'homebrew-bump', 'winget-publish']) {
    assert.match(jobBlock(release, job), /^ {4}environment: release$/m, job);
  }
});

test('#776: no other release job names an environment', () => {
  const bound = [...release.matchAll(/^ {2}([\w-]+):\n(?:(?: {4}.*)?\n)*? {4}environment: /gm)].map((m) => m[1]);
  assert.deepEqual(bound.sort(), ['homebrew-bump', 'release', 'winget-publish']);
});

test('#776: verify-secrets binds each check to its environment and scope input', () => {
  assert.match(verify, /^ {6}scope:\n(?: {8}.*\n)*? {8}options: \[qa-ledger, release\]$/m);
  for (const [job, env] of [['homebrew', 'release'], ['qa-history', 'qa-ledger'], ['winget', 'release']]) {
    const block = jobBlock(verify, job);
    assert.match(block, new RegExp(`^ {4}environment: ${env}$`, 'm'), job);
    assert.match(block, new RegExp(`^ {4}if: inputs\\.scope == '${env}'$`, 'm'), job);
  }
});

test('#776: docs/ci.md documents setup for both environments and npm Trusted Publishing', () => {
  for (const text of ['--env release', '--env qa-ledger', '`v*`', 'Trusted Publisher', 'environment name `release`']) {
    assert.ok(docs.includes(text), text);
  }
});
