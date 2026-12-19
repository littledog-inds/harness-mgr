import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { isTransientV8CoverageJsonFlake } from '../scripts/check-coverage.mjs';
import { withoutV8Coverage, disableV8CoverageForChildren } from '../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

const FLAKE_WARNING =
  '(node:4312) Warning: Could not report code coverage. SyntaxError: Unexpected end of JSON input';
const EMPTY_FILE_ERROR = 'Error [ERR_OPERATION_FAILED]: Operation failed: coverage file is empty:';
const EMPTY_FILE_WARNING =
  `ℹ Warning: Could not report code coverage. ${EMPTY_FILE_ERROR} C:\\Temp\\coverage-123-1000000000000-0.json`;

function summary({ tests = 1648, pass = tests, fail = 0, cancelled = 0, skipped = 0 } = {}) {
  return [
    `ℹ tests ${tests}`,
    'ℹ suites 12',
    `ℹ pass ${pass}`,
    `ℹ fail ${fail}`,
    `ℹ cancelled ${cancelled}`,
    `ℹ skipped ${skipped}`,
    'ℹ todo 0',
    'ℹ duration_ms 412345.67',
  ].join('\n');
}

/** The `lcov` run: LCOV records on stdout, spec summary and Node warnings on stderr. */
function lcovRes(overrides = {}, summaryOpts = {}, warning = FLAKE_WARNING) {
  return {
    status: 1,
    signal: null,
    error: null,
    stdout: '',
    stderr: `${summary(summaryOpts)}\n${warning}\n`,
    ...overrides,
  };
}

const WIN = { platform: 'win32' };

test('#1192 Node 26 truncated V8 JSON permits one retry only after a passing suite', () => {
  const warning = 'ℹ Warning: Could not report code coverage. Error [ERR_OPERATION_FAILED]: Operation failed: ' +
    'failed to parse coverage file /tmp/node-coverage-dqGrkt/coverage-38258-1797548463803-0.json: ' +
    'Unterminated string in JSON at position 65536 (line 1 column 65537)';
  const linux = { platform: 'linux' };
  const res = lcovRes({}, { tests: 5559, pass: 5514, skipped: 45 }, warning);
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', linux), true);
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', { platform: 'darwin' }), true);
  assert.equal(isTransientV8CoverageJsonFlake({ ...res, stdout: res.stderr, stderr: '' }, 'spec', WIN), true);
  for (const counts of [{ fail: 1 }, { cancelled: 1 }, { tests: 0 }]) {
    assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, counts, warning), 'lcov', linux), false);
  }
  for (const other of [
    warning.replace('Unterminated string', 'Unexpected token'),
    warning.replace('coverage-38258-1797548463803-0.json', 'config.json'),
    warning.replace('failed to parse coverage file', 'permission denied'),
  ]) {
    assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, {}, other), 'lcov', linux), false);
  }
});

test('#651 Ubuntu Node 26 can truncate the V8 file just after an opening brace', () => {
  const warning = 'ℹ Warning: Could not report code coverage. Error [ERR_OPERATION_FAILED]: Operation failed: ' +
    'failed to parse coverage file /tmp/node-coverage-0zxZD2/coverage-62768-1797563642133-0.json: ' +
    "Expected property name or '}' in JSON at position 114688 (line 1 column 114689)";
  const retry = (stderr) => isTransientV8CoverageJsonFlake(lcovRes({ stderr }), 'lcov', { platform: 'linux' });
  const output = warning + '\n' + summary({ tests: 5575, pass: 5525, skipped: 50 });
  assert.equal(retry(output), true);
  assert.equal(retry(output.replace('fail 0', 'fail 1')), false);
  assert.equal(retry(output.replace('cancelled 0', 'cancelled 1')), false);
  assert.equal(retry(output.replace('coverage-62768-1797563642133-0.json', 'config.json')), false);
  assert.equal(retry(output.replace("Expected property name or '}'", 'Unexpected token')), false);
  assert.equal(retry(output.replace(' (line 1 column 114689)', '')), false);
  assert.equal(retry(output.replace(warning, warning + ' extra text')), false);
  assert.equal(retry(warning), false);
});

test('#809 empty coverage files permit one retry on Windows and Linux after a passing run', () => {
  const res = lcovRes({}, {}, EMPTY_FILE_WARNING);
  for (const platform of ['win32', 'linux']) {
    assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', { platform }), true, platform);
    for (const counts of [{ fail: 1 }, { cancelled: 1 }, { tests: 0 }]) {
      const failed = lcovRes({}, counts, EMPTY_FILE_WARNING);
      assert.equal(isTransientV8CoverageJsonFlake(failed, 'lcov', { platform }), false, platform);
    }
  }
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', { platform: 'darwin' }), false);
});

test('Linux Node 26 reports the empty file before the summary on stderr', () => {
  const warning = `ℹ Warning: Could not report code coverage. ${EMPTY_FILE_ERROR} /tmp/node-coverage-zgsCPw/coverage-39006-1797549044350-0.json`;
  const stderr = `${warning}\n${summary({ tests: 5560, pass: 5515, skipped: 45 })}\n`;
  const linux = { platform: 'linux' };
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ stderr }), 'lcov', linux), true);
  for (const overrides of [{ stderr: warning }, { signal: 'SIGTERM' }, { status: 0 }, { error: new Error('spawn') }]) {
    assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ stderr, ...overrides }), 'lcov', linux), false);
  }
});

test('#1248 Ubuntu Node 26 retries an empty coverage file only after a passing suite', () => {
  const warning = `ℹ Warning: Could not report code coverage. ${EMPTY_FILE_ERROR} /tmp/node-coverage-ez6XeH/coverage-38182-1797550501995-0.json`;
  const retry = (stderr) => isTransientV8CoverageJsonFlake(lcovRes({ stderr }), 'lcov', { platform: 'linux' });
  const output = `${warning}\n${summary({ tests: 5565, pass: 5520, skipped: 45 })}\n`;
  assert.equal(retry(output), true);
  assert.equal(retry(output.replace('fail 0', 'fail 1')), false);
  assert.equal(retry(output.replace('cancelled 0', 'cancelled 1')), false);
  assert.equal(retry(output.replace('ℹ cancelled 0\n', '')), false);
  assert.equal(retry(warning), false);
  assert.equal(retry(output.replace(EMPTY_FILE_ERROR, 'Error: permission denied')), false);
  assert.equal(retry(`${warning}\n${summary({ tests: 0 })}`), false);
});

const PARSE_WARNING = 'ℹ Warning: Could not report code coverage. Error [ERR_OPERATION_FAILED]: Operation failed: ' +
  'failed to parse coverage file /tmp/node-coverage-fVIKSc/coverage-38944-1797573796688-0.json: ' +
  'Unterminated string in JSON at position 65536 (line 1 column 65537)';

test('#1270 Ubuntu Node 26 run 50236153264: retry truncated coverage only after a passing suite', () => {
  const stderr = PARSE_WARNING + '\n' + summary({ tests: 5807, pass: 5761, skipped: 46 }) + '\n';
  const res = lcovRes({ stderr });
  const linux = { platform: 'linux' }; // Includes WSL.
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', linux), true);
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', { platform: 'darwin' }), true);
  const windows = stderr.replace('/tmp/node-coverage-fVIKSc/', 'C:\\Temp Dir\\').replaceAll('\n', '\r\n');
  assert.equal(isTransientV8CoverageJsonFlake({ ...res, stderr: windows }, 'lcov', WIN), true);
  for (const overrides of [
    { stderr: PARSE_WARNING }, { stdout: stderr, stderr: '' }, { status: 0 },
    { signal: 'SIGTERM' }, { error: new Error('spawn') },
  ]) {
    assert.equal(isTransientV8CoverageJsonFlake({ ...res, ...overrides }, 'lcov', linux), false);
  }
  for (const counts of [{ fail: 1 }, { cancelled: 1 }, { tests: 0 }]) {
    assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, counts, PARSE_WARNING), 'lcov', linux), false);
  }
});

test('#1270 unrelated JSON errors and malformed coverage warnings do not trigger a retry', () => {
  for (const warning of [
    PARSE_WARNING.replace('Unterminated string', 'Unexpected token'),
    PARSE_WARNING.replace('coverage-38944-1797573796688-0.json', 'config.json'),
    PARSE_WARNING.replace('failed to parse coverage file', 'failed to read coverage file'),
    PARSE_WARNING.replace(' (line 1 column 65537)', ''),
    PARSE_WARNING + ' extra text',
    PARSE_WARNING.replace('ERR_OPERATION_FAILED', 'ERR_INVALID_ARG_VALUE'),
    PARSE_WARNING.replace('.json: ', '.json:\n'),
    'SyntaxError: Unterminated string in JSON at position 65536 (line 1 column 65537)',
  ]) {
    for (const platform of ['linux', 'win32']) {
      assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, {}, warning), 'lcov', { platform }), false, warning);
    }
  }
});

function runBrokenCoverage(t, contents, reporters) {
  const dir = fs.mkdtempSync(path.join(tmpdir(), 'hm-coverage-'));
  t.after(() => rmTemp(dir));
  const fixture = 'broken-coverage.cjs';
  fs.writeFileSync(path.join(dir, fixture), `
    const { test } = require('node:test');
    const { join } = require('node:path');
    const { writeFileSync } = require('node:fs');
    test('leave an incomplete coverage file', () => {
      const file = join(process.env.NODE_V8_COVERAGE, 'coverage-0-1000000000000-0.json');
      writeFileSync(file, ${JSON.stringify(contents)}, { flag: 'wx', mode: 0o600 });
    });
  `, { flag: 'wx', mode: 0o600 });
  const env = { ...withoutV8Coverage(), NODE_V8_COVERAGE: path.join(dir, 'coverage') };
  delete env.NODE_TEST_CONTEXT;
  return spawnSync(process.execPath, ['--test', '--experimental-test-coverage', ...reporters, fixture], {
    cwd: dir, env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30_000,
  });
}

test('#809 the retry guard recognizes the spec reporter output for a zero-byte coverage file', (t) => {
  const res = runBrokenCoverage(t, '', ['--test-reporter=spec']);
  assert.equal(isTransientV8CoverageJsonFlake(res, 'spec', WIN), true, res.error?.message || res.stdout + res.stderr);
});

test('Linux CI retries an empty file with LCOV on stdout and the passing spec summary on stderr', (t) => {
  if (Number(process.versions.node.split('.')[0]) < 24) return t.skip('Node 24+ names the empty coverage file');
  const res = runBrokenCoverage(t, '', [
    '--test-reporter=lcov', '--test-reporter-destination=stdout',
    '--test-reporter=spec', '--test-reporter-destination=stderr',
  ]);
  const linux = { platform: 'linux' };
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', linux), true, res.error?.message || res.stdout + res.stderr);
  assert.equal(isTransientV8CoverageJsonFlake({ ...res, stderr: res.stderr.replace(/fail 0/, 'fail 1') }, 'lcov', linux), false);
});

test('#1270 Node 26 reports a partial string through the CI lcov/spec reporters', {
  skip: Number(process.versions.node.split('.')[0]) < 26,
}, (t) => {
  const res = runBrokenCoverage(t, '{"result":[{"url":"file', [
    '--test-reporter=lcov', '--test-reporter-destination=stdout',
    '--test-reporter=spec', '--test-reporter-destination=stderr',
  ]);
  assert.ifError(res.error);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Unterminated string in JSON at position \d+/);
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', { platform: 'linux' }), true);
});

test('#651 Node 26 reports a partial object through the CI lcov/spec reporters', {
  skip: Number(process.versions.node.split('.')[0]) < 26,
}, (t) => {
  const res = runBrokenCoverage(t, '{"result":[{', [
    '--test-reporter=lcov', '--test-reporter-destination=stdout',
    '--test-reporter=spec', '--test-reporter-destination=stderr',
  ]);
  assert.ifError(res.error);
  assert.equal(res.status, 1);
  assert.match(res.stderr, /Expected property name or '\}' in JSON at position \d+/);
  assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', { platform: 'linux' }), true);
});

test('#431 predicate: win32 + non-zero exit + exact warning + fail 0 is the transient flake', () => {
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes(), 'lcov', WIN), true);

  // `spec` fallback (Node 20.0-20.x without the lcov reporter): summary on stdout, warning on stderr
  const specRes = { status: 1, signal: null, error: null, stdout: `${summary()}\n`, stderr: `${FLAKE_WARNING}\n` };
  assert.equal(isTransientV8CoverageJsonFlake(specRes, 'spec', WIN), true);

  // The warning can wrap after the period, and Windows output uses CRLF and ANSI colors
  const wrapped = lcovRes({
    stderr: `${summary().replace(/\n/g, '\r\n')}\r\n\x1b[33mWarning: Could not report code coverage.\r\n SyntaxError: Unexpected end of JSON input\x1b[39m\r\n`,
  });
  assert.equal(isTransientV8CoverageJsonFlake(wrapped, 'lcov', WIN), true);

  // Any non-zero exit code counts, and skipped tests do not block the match
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ status: 7 }, { skipped: 31 }), 'lcov', WIN), true);
});

test('#431 predicate: the legacy JSON warning never matches off Windows', () => {
  for (const platform of ['linux', 'darwin', 'freebsd', 'WIN32', '']) {
    assert.equal(isTransientV8CoverageJsonFlake(lcovRes(), 'lcov', { platform }), false, platform);
  }
});

test('#431 predicate: never matches a real test failure, a cancelled test, or an empty run', () => {
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, { fail: 1, pass: 1647 }), 'lcov', WIN), false, 'fail 1');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, { fail: 12, pass: 1636 }), 'lcov', WIN), false, 'fail 12');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, { cancelled: 1, pass: 1647 }), 'lcov', WIN), false, 'cancelled 1');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({}, { tests: 0, pass: 0 }), 'lcov', WIN), false, 'tests 0');

  // Both a failure and the warning in one run: the failure wins
  const both = lcovRes({}, { fail: 1, cancelled: 2, pass: 1645 });
  assert.equal(isTransientV8CoverageJsonFlake(both, 'lcov', WIN), false);
});

test('#431 predicate: never matches without a provable test summary', () => {
  // No summary at all
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ stderr: `${FLAKE_WARNING}\n` }), 'lcov', WIN), false);
  // Incomplete summary (no `fail` line): `fail === 0` is not proven
  const noFail = lcovRes({ stderr: `ℹ tests 10\nℹ pass 10\n${FLAKE_WARNING}\n` });
  assert.equal(isTransientV8CoverageJsonFlake(noFail, 'lcov', WIN), false);
  const noCancelled = lcovRes({ stderr: `${EMPTY_FILE_WARNING}\nℹ tests 10\nℹ pass 10\nℹ fail 0\n` });
  for (const platform of ['win32', 'linux']) {
    assert.equal(isTransientV8CoverageJsonFlake(noCancelled, 'lcov', { platform }), false);
  }
  // Summary on the wrong stream for the reporter is not read
  const wrongStream = { status: 1, signal: null, error: null, stdout: `${summary()}\n`, stderr: `${FLAKE_WARNING}\n` };
  assert.equal(isTransientV8CoverageJsonFlake(wrongStream, 'lcov', WIN), false);
  // Indented (nested subtest) summary lines do not count as the top-level summary
  const nested = lcovRes({ stderr: `${summary().replace(/^/gm, '    ')}\n${FLAKE_WARNING}\n` });
  assert.equal(isTransientV8CoverageJsonFlake(nested, 'lcov', WIN), false);
});

test('#431 predicate: never matches without the exact V8 coverage JSON warning', () => {
  const noWarning = lcovRes({ stderr: `${summary()}\n` });
  assert.equal(isTransientV8CoverageJsonFlake(noWarning, 'lcov', WIN), false, 'missing warning');

  for (const other of [
    'Warning: Could not report code coverage. Error: ENOENT: no such file or directory',
    'Warning: Could not report code coverage. SyntaxError: Unexpected token } in JSON at position 4',
    'Warning: Could not report code coverage. TypeError: Cannot read properties of undefined',
    'SyntaxError: Unexpected end of JSON input',
    EMPTY_FILE_ERROR,
    'Warning: Could not report code coverage. Error [ERR_OPERATION_FAILED]: Operation failed: permission denied',
    'Warning: Could not report code coverage.',
    'Error: Cannot find module lcov',
  ]) {
    const res = lcovRes({ stderr: `${summary()}\n${other}\n` });
    assert.equal(isTransientV8CoverageJsonFlake(res, 'lcov', WIN), false, other);
  }
});

test('#431 predicate: never matches a clean exit, a signal, a launch error, or a missing result', () => {
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ status: 0 }), 'lcov', WIN), false, 'status 0');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ status: null, signal: 'SIGTERM' }), 'lcov', WIN), false, 'signal, null status');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ signal: 'SIGKILL' }), 'lcov', WIN), false, 'signal');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ error: new Error('spawn ENOENT') }), 'lcov', WIN), false, 'error');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ status: null }), 'lcov', WIN), false, 'null status');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ status: undefined }), 'lcov', WIN), false, 'undefined status');
  assert.equal(isTransientV8CoverageJsonFlake(null, 'lcov', WIN), false);
  assert.equal(isTransientV8CoverageJsonFlake(undefined, 'lcov', WIN), false);
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes({ stdout: null, stderr: null }), 'lcov', WIN), false, 'no output');
});

test('#431 predicate: the platform defaults to the host platform', () => {
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes(), 'lcov'), process.platform === 'win32');
  assert.equal(isTransientV8CoverageJsonFlake(lcovRes(), 'lcov', {}), process.platform === 'win32');
});

test('#431 main(): the flake check guards exactly one retry, with no loop', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'check-coverage.mjs'), 'utf8');
  const mainSrc = src.slice(src.indexOf('\nfunction main() {'), src.indexOf('\nfunction isDirectExecution()'));
  assert.equal(mainSrc.split('isTransientV8CoverageJsonFlake(').length - 1, 1, 'one flake check in main()');
  assert.doesNotMatch(mainSrc, /\b(?:while|for|do)\s*[({]/, 'main() must not loop over coverage runs');

  const start = mainSrc.indexOf('if (isTransientV8CoverageJsonFlake(');
  const end = mainSrc.indexOf('\n  }\n', start);
  const block = mainSrc.slice(start, end);
  assert.equal(block.split('runCoverageSubprocess(').length - 1, 1, 'exactly one retry run in the flake block');
  assert.match(block, /console\.warn\(/, 'the retry is announced');
  assert.match(block, /#431/);
  // The retry result goes through the normal failure path: launch error and signal checks come first
  assert.match(block, /res\.error/);
  assert.match(block, /res\.signal/);
  assert.ok(mainSrc.indexOf('if (res.status !== 0) {', end) > end, 'the non-zero exit check runs after the retry');
});

test('#431 withoutV8Coverage: returns a copy with NODE_V8_COVERAGE set to the empty string, in any casing', () => {
  const env = { PATH: '/usr/bin', NODE_V8_COVERAGE: '/tmp/cov', node_v8_coverage: 'x', Node_V8_Coverage: 'y', NODE_OPTIONS: '--no-warnings', EMPTY: undefined };
  const snapshot = { ...env };
  const out = withoutV8Coverage(env);
  assert.deepEqual(out, { PATH: '/usr/bin', NODE_OPTIONS: '--no-warnings', EMPTY: undefined, NODE_V8_COVERAGE: '' });
  assert.notEqual(out, env);
  assert.deepEqual(env, snapshot, 'the input object is not changed');

  // Near-miss names stay
  assert.deepEqual(withoutV8Coverage({ NODE_V8_COVERAGE_DIR: 'a', XNODE_V8_COVERAGE: 'b' }), {
    NODE_V8_COVERAGE_DIR: 'a',
    XNODE_V8_COVERAGE: 'b',
    NODE_V8_COVERAGE: '',
  });
  assert.deepEqual(withoutV8Coverage({}), { NODE_V8_COVERAGE: '' });
  assert.deepEqual(withoutV8Coverage(/** @type {any} */ (null)), { NODE_V8_COVERAGE: '' });
});

test('#431 withoutV8Coverage: defaults to process.env and does not change it', (t) => {
  const had = Object.hasOwn(process.env, 'NODE_V8_COVERAGE');
  const before = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = path.join(REPO_ROOT, 'never-written-coverage-431');
  t.after(() => {
    if (had) process.env.NODE_V8_COVERAGE = before;
    else delete process.env.NODE_V8_COVERAGE;
  });

  const out = withoutV8Coverage();
  assert.deepEqual(Object.entries(out).filter(([k]) => k.toUpperCase() === 'NODE_V8_COVERAGE'), [['NODE_V8_COVERAGE', '']]);
  assert.equal(out.PATH ?? out.Path, process.env.PATH ?? process.env.Path, 'other variables pass through');
  assert.equal(process.env.NODE_V8_COVERAGE, path.join(REPO_ROOT, 'never-written-coverage-431'));
});

test('#431 disableV8CoverageForChildren: sets the variable to the empty string in place and restores the exact original state once', () => {
  const env = { PATH: '/usr/bin', NODE_V8_COVERAGE: '/tmp/cov' };
  const restore = disableV8CoverageForChildren(env);
  assert.deepEqual(env, { PATH: '/usr/bin', NODE_V8_COVERAGE: '' });
  restore();
  assert.deepEqual(env, { PATH: '/usr/bin', NODE_V8_COVERAGE: '/tmp/cov' });

  // A second call does not overwrite a later value
  env.NODE_V8_COVERAGE = '/tmp/other';
  restore();
  assert.equal(env.NODE_V8_COVERAGE, '/tmp/other');

  // Originally absent: the empty value is set, and restore removes the key again
  const bare = { PATH: '/usr/bin' };
  const restoreBare = disableV8CoverageForChildren(bare);
  assert.deepEqual(bare, { PATH: '/usr/bin', NODE_V8_COVERAGE: '' });
  restoreBare();
  assert.deepEqual(bare, { PATH: '/usr/bin' });
  assert.equal(Object.hasOwn(bare, 'NODE_V8_COVERAGE'), false);

  // Other casings are removed while disabled, and come back with their own names and values
  const mixed = { node_v8_coverage: 'x', Node_V8_Coverage: 'y', PATH: '/usr/bin' };
  const restoreMixed = disableV8CoverageForChildren(mixed);
  assert.deepEqual(mixed, { PATH: '/usr/bin', NODE_V8_COVERAGE: '' });
  restoreMixed();
  assert.deepEqual(mixed, { node_v8_coverage: 'x', Node_V8_Coverage: 'y', PATH: '/usr/bin' });

  // An originally empty value stays an own key after restore
  const empty = { NODE_V8_COVERAGE: '' };
  disableV8CoverageForChildren(empty)();
  assert.deepEqual(empty, { NODE_V8_COVERAGE: '' });
});

test('#431 a child started with the stripped env sees an empty NODE_V8_COVERAGE and writes no coverage file', (t) => {
  const covDir = fs.mkdtempSync(path.join(fs.realpathSync(process.env.RUNNER_TEMP || process.env.TMPDIR || process.env.TEMP || '/tmp'), 'hm-431-cov-'));
  t.after(() => rmTemp(covDir));
  const probe = "process.stdout.write(String(process.env.NODE_V8_COVERAGE || ''))";
  const run = (env) => spawnSync(process.execPath, ['-e', probe], { env, encoding: 'utf8', shell: false, windowsHide: true });

  const hostEnv = { ...withoutV8Coverage(), NODE_V8_COVERAGE: covDir };

  const stripped = run(withoutV8Coverage(hostEnv));
  assert.equal(stripped.status, 0, stripped.stderr);
  assert.equal(stripped.stdout, '');
  assert.deepEqual(fs.readdirSync(covDir), [], 'no coverage JSON from the stripped child');

  // The parent has the variable (as under `--experimental-test-coverage`): Node's child_process copies
  // it into an env that has no own key, so only the explicit empty value keeps it away from the child.
  const had = Object.hasOwn(process.env, 'NODE_V8_COVERAGE');
  const before = process.env.NODE_V8_COVERAGE;
  process.env.NODE_V8_COVERAGE = covDir;
  try {
    const blocked = run(withoutV8Coverage());
    assert.equal(blocked.status, 0, blocked.stderr);
    assert.equal(blocked.stdout, '');
    const restore = disableV8CoverageForChildren();
    try {
      const ambient = spawnSync(process.execPath, ['-e', probe], { encoding: 'utf8', shell: false, windowsHide: true });
      assert.equal(ambient.status, 0, ambient.stderr);
      assert.equal(ambient.stdout, '');
    } finally {
      restore();
    }
    assert.equal(process.env.NODE_V8_COVERAGE, covDir, 'restore puts the parent value back');
    assert.deepEqual(fs.readdirSync(covDir), [], 'no coverage JSON from the blocked children');
  } finally {
    if (had) process.env.NODE_V8_COVERAGE = before;
    else delete process.env.NODE_V8_COVERAGE;
  }

  // Control: the same child with the variable writes a coverage file, so the check above is real
  const inherited = run(hostEnv);
  assert.equal(inherited.status, 0, inherited.stderr);
  assert.equal(inherited.stdout, covDir);
  assert.ok(fs.readdirSync(covDir).some((f) => /^coverage-.*\.json$/.test(f)), 'control child wrote coverage JSON');
});

test('#431 force-killed fixture children in the audited tests do not inherit NODE_V8_COVERAGE', () => {
  /** @type {Array<[string, RegExp[]]>} */
  const expectations = [
    ['backup-guard-policy-parity-644.test.js', [/env: withoutV8Coverage\(\)/]],
    ['cli-matrix-373.test.js', [/async \(t\) => \{\n  t\.after\(disableV8CoverageForChildren\(\)\);/]],
    ['cli-matrix-bugs-376-379.test.js', [/env: withoutV8Coverage\(\)/]],
    ['cli-term-dumb-sigint-150.test.js', [/runStreamingCommand\(process\.execPath, \['-e', trapScript\], \{\s*env: withoutV8Coverage\(\)/, /execCapture\(process\.execPath, \['-e', 'setTimeout\(\(\) => \{\}, 15000\);'\], \{\s*env: withoutV8Coverage\(\)/]],
    ['discover-live-install-qa.test.js', [/env: withoutV8Coverage\(\)/]],
    ['doctor-live-post-fix-1027.test.js', ['AC1: probeLspServerLive reports redacted errors', 'R3:', 'R6:', 'R21:'].map(
      (title) => new RegExp(`test\\('#1027 ${title}.*\\n  t\\.after\\(disableV8CoverageForChildren\\(\\)\\);`)
    )],
    ['doctor-live-probes-292.test.js', [/env: withoutV8Coverage\(\{ HM_TEST_PID_FILE: pidFile \}\)/]],
    ['live-mutate-374.test.js', [/'setInterval\(\(\) => \{\}, 1000\)'\], \{\s*env: withoutV8Coverage\(\)/, /\{ env: withoutV8Coverage\(\), timeoutMs: 1500, signal: ac\.signal \}/]],
    ['mcp-server-285.test.js', [/'setTimeout\(\(\) => \{\}, 60000\)'\], \{ env: withoutV8Coverage\(\)/]],
    ['mux-adapter-294.test.js', [/env: withoutV8Coverage\(\)/]],
    ['remote-skill-bugs-364-366.test.js', [/\['-e', helper\], \{ env: withoutV8Coverage\(\)/, /disableV8CoverageForChildren\(\)/, /restoreV8Coverage\(\);/]],
    ['remote-windows-identity-526.test.js', [/env: withoutV8Coverage\(\)/]],
    ['smoke-remote-276.test.js', [/\[graceful\], \{ env: withoutV8Coverage\(\)/, /\[stubborn\], \{ env: withoutV8Coverage\(\)/]],
    ['w8-adversarial-review-fallback.test.js', [/const env = stripEnvVars\(withoutV8Coverage\(\), toStrip, \{ stripPath: true \}\);/]],
    ['w4-tui-columns-handoff.test.js', [/t\.after\(disableV8CoverageForChildren\(\)\);/]],
    ['w7-desktop-processes-abortsignal.test.js', [/\['-e', childScript\], \{\s*env: withoutV8Coverage\(\)/]],
    ['winget-packaging-253.test.js', [/const hostileEnv = \{\s*\.\.\.withoutV8Coverage\(\),/]],
    ['durability-crash-657.test.js', [/const env = boundary \? withoutV8Coverage\(baseEnv\) : baseEnv;/]],
    ['publish-no-replace-657.test.js', [/\{ env: withoutV8Coverage\(\), encoding: 'utf8', timeout: 30_000 \}/]],
    ['remote-hardening-495.test.js', [/t\.after\(disableV8CoverageForChildren\(\)\);/]],
    ['remote-scenarios-443.test.js', [/const env = \{ \.\.\.withoutV8Coverage\(\), HM_CACHE_DIR: cacheDir/]],
  ];
  for (const [file, patterns] of expectations) {
    const src = fs.readFileSync(path.join(REPO_ROOT, 'test', file), 'utf8');
    assert.match(src, /from '\.\.\/scripts\/lib\/v8-coverage-env\.mjs'/, `${file} imports the helper`);
    for (const re of patterns) assert.match(src, re, `${file}: ${re}`);
  }
  const d1027 = fs.readFileSync(path.join(REPO_ROOT, 'test', 'doctor-live-post-fix-1027.test.js'), 'utf8');
  assert.equal(d1027.split('t.after(disableV8CoverageForChildren());').length - 1, 4, 'four doctor-live-post-fix-1027 tests with force-killed fixture trees');
  const w4 = fs.readFileSync(path.join(REPO_ROOT, 'test', 'w4-tui-columns-handoff.test.js'), 'utf8');
  assert.equal(w4.split('t.after(disableV8CoverageForChildren());').length - 1, 4, 'four w4 tests with force-killed fixture trees');

  const m373 = fs.readFileSync(path.join(REPO_ROOT, 'test', 'cli-matrix-373.test.js'), 'utf8');
  assert.equal(m373.split('t.after(disableV8CoverageForChildren());').length - 1, 4, 'four cli-matrix-373 tests with force-killed fixture trees');

  const discoverQa = fs.readFileSync(path.join(REPO_ROOT, 'test', 'discover-live-install-qa.test.js'), 'utf8');
  assert.equal(discoverQa.split('env: withoutV8Coverage(),').length - 1, 3, 'three discover-live-install-qa force-killed subprocess trees');

  // The two sandbox runners build child env from an allowlist that leaves the variable out. Under
  // coverage Node copies the parent value into such an env, so the cli-matrix-373 tests that stop
  // their fixtures by force set the empty value in the parent (checked above).
  const matrix = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cli-matrix.mjs'), 'utf8');
  const allowlist = matrix.slice(matrix.indexOf('const SANDBOX_ENV_ALLOWLIST = new Set(['), matrix.indexOf(']);', matrix.indexOf('const SANDBOX_ENV_ALLOWLIST = new Set([')));
  assert.ok(allowlist.length > 0);
  assert.doesNotMatch(allowlist, /NODE_V8_COVERAGE/);
  const probesEnv = fs.readFileSync(path.join(REPO_ROOT, 'src', 'probes', 'env.js'), 'utf8');
  const baseline = probesEnv.slice(
    probesEnv.indexOf('const SAFE_BASELINE_ENV_KEYS = new Set(['),
    probesEnv.indexOf(']);', probesEnv.indexOf('const SAFE_BASELINE_ENV_KEYS = new Set(['))
  );
  assert.ok(baseline.length > 0);
  assert.doesNotMatch(baseline, /NODE_V8_COVERAGE/);
});
