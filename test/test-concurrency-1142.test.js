import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  MAX_TEST_CONCURRENCY,
  appendTestConcurrencyArg,
  parseTestConcurrency,
  supportsTestConcurrencyFlag,
} from '../scripts/lib/test-concurrency.mjs';
import { buildTestRunnerArgs } from '../scripts/run-tests.mjs';
import { SUITES, buildSuiteArgs } from '../scripts/hostile-env-run.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(HERE, '..');

test('#1142 parseTestConcurrency accepts 1..64 integers and ignores invalid or empty values', () => {
  assert.equal(parseTestConcurrency({}), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '   ' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '0' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '-2' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: String(MAX_TEST_CONCURRENCY + 1) }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '4.5' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '04' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '4;rm -rf /' }), null);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: '1' }), 1);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: ' 4 ' }), 4);
  assert.equal(parseTestConcurrency({ HM_TEST_CONCURRENCY: String(MAX_TEST_CONCURRENCY) }), MAX_TEST_CONCURRENCY);
});

test('#1142 appendTestConcurrencyArg inserts after --test, skips non-test commands, and honors explicit CLI override', () => {
  assert.deepEqual(
    appendTestConcurrencyArg(['scripts/lint.mjs'], { HM_TEST_CONCURRENCY: '4' }, '20.10.0'),
    ['scripts/lint.mjs'],
  );
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', 'test/foo.test.js'], {}, '20.10.0'),
    ['--test', 'test/foo.test.js'],
  );
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', 'test/foo.test.js'], { HM_TEST_CONCURRENCY: '4' }, '20.10.0'),
    ['--test', '--test-concurrency=4', 'test/foo.test.js'],
  );
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', '--test-concurrency=8', 'test/foo.test.js'], { HM_TEST_CONCURRENCY: '4' }, '20.10.0'),
    ['--test', '--test-concurrency=8', 'test/foo.test.js'],
  );
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', '--test-concurrency', '8', 'test/foo.test.js'], { HM_TEST_CONCURRENCY: '4' }, '20.10.0'),
    ['--test', '--test-concurrency', '8', 'test/foo.test.js'],
  );
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', '--', '--test-concurrency=8'], { HM_TEST_CONCURRENCY: '4' }, '20.10.0'),
    ['--test', '--test-concurrency=4', '--', '--test-concurrency=8'],
  );
});

test('#1142 supportsTestConcurrencyFlag gates injection on Node >=20.10.0', () => {
  assert.equal(supportsTestConcurrencyFlag('20.0.0'), false);
  assert.equal(supportsTestConcurrencyFlag('20.9.9'), false);
  assert.equal(supportsTestConcurrencyFlag('20.10.0'), true);
  assert.equal(supportsTestConcurrencyFlag('21.0.0'), true);
  assert.equal(supportsTestConcurrencyFlag('26.15.0'), true);
  assert.equal(supportsTestConcurrencyFlag('invalid'), false);
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', 'test/foo.test.js'], { HM_TEST_CONCURRENCY: '4' }, '20.9.0'),
    ['--test', 'test/foo.test.js'],
  );
  assert.deepEqual(
    appendTestConcurrencyArg(['--test', 'test/foo.test.js'], { HM_TEST_CONCURRENCY: '4' }, '20.10.0'),
    ['--test', '--test-concurrency=4', 'test/foo.test.js'],
  );
});

test('#1142 buildTestRunnerArgs and hostile-env buildSuiteArgs wire HM_TEST_CONCURRENCY cleanly', () => {
  const supported = supportsTestConcurrencyFlag();
  assert.deepEqual(
    buildTestRunnerArgs(['test/milestone-rebalance.test.js'], { HM_TEST_CONCURRENCY: '4' }),
    supported ? ['--test', '--test-concurrency=4', 'test/milestone-rebalance.test.js'] : ['--test', 'test/milestone-rebalance.test.js'],
  );
  assert.deepEqual(
    buildSuiteArgs('unit', 'linux', { HM_TEST_CONCURRENCY: '4' }),
    supported ? ['--test', '--test-concurrency=4', ...SUITES.unit.args.slice(1)] : [...SUITES.unit.args],
  );
  assert.deepEqual(
    buildSuiteArgs('unit', 'linux', {}),
    [...SUITES.unit.args],
  );
  assert.deepEqual(
    buildSuiteArgs('matrix', 'linux', { HM_TEST_CONCURRENCY: '4' }),
    ['scripts/cli-matrix.mjs'],
  );
});

test('#1142 scripts/run-tests.mjs executes a targeted test file cleanly with HM_TEST_CONCURRENCY=2', () => {
  const childEnv = { ...process.env, HM_TEST_CONCURRENCY: '2' };
  delete childEnv.NODE_TEST_CONTEXT;
  const res = spawnSync(
    process.execPath,
    [path.join(REPO_ROOT, 'scripts', 'run-tests.mjs'), 'test/milestone-rebalance.test.js'],
    {
      cwd: REPO_ROOT,
      env: childEnv,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
    },
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.match(res.stdout, /pass 2/);
});
