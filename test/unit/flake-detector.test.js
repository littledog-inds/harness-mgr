import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';

import flakeReporter from '../../scripts/lib/flake-reporter.mjs';
import { collectFailures } from '../../scripts/lib/flake-core.mjs';

const event = (type, data) => ({ type: `test:${type}`, data });

test('#1337: reporter emits compact outcomes, redacts errors and diagnostics, and ignores test output', async () => {
  const file = path.resolve('test', 'one.test.js');
  const key = 'ghp_' + 'a'.repeat(36);
  const error = new Error(`bad input\n${key}`);
  const events = [
    event('stdout', { message: 'not ok 1 - fake' }),
    event('stderr', { message: '{"type":"fail"}' }),
    event('start', { file, name: 'outer', nesting: 0 }),
    event('pass', { file, name: 'works', nesting: 1, details: { duration_ms: 0 } }),
    event('fail', { file, name: 'fails', nesting: 1, details: { duration_ms: 2.5, error } }),
    event('diagnostic', { file, nesting: 1, message: `context ${key} ${'x'.repeat(2000)}` }),
    event('fail', { file, name: 'outer', details: { error: { failureType: 'subtestsFailed' } } }),
    event('fail', { file, name: 'todo', todo: 'later' }),
    event('pass', { file, name: 'skip', skip: true }),
  ];
  const lines = await Array.fromAsync(flakeReporter(events));
  const records = lines.map((line) => JSON.parse(line));
  assert.deepEqual(records.map((r) => r.type), ['pass', 'fail', 'diagnostic', 'fail', 'todo', 'skip']);
  assert.equal(records[0].duration_ms, 0);
  assert.deepEqual(records[1], {
    type: 'fail', file: 'test/one.test.js', name: 'fails', nesting: 1, parents: ['outer'],
    duration_ms: 2.5, error: 'bad input [REDACTED]', aggregate: false,
  });
  assert.match(records[2].message, /^context \[REDACTED\]/);
  assert.ok(records[2].message.length <= 513);
  assert.ok(!lines.join('').includes(key));
  assert.deepEqual(await collectFailures(Readable.from(lines)), {
    failures: ['test/one.test.js > outer > fails'], invalid: false,
  });
});

test('#1337: preserve nested paths and equal basenames, ignore directives only on structured flags', async () => {
  const events = [];
  for (const dir of ['a', 'b']) {
    const file = path.resolve('test', dir, 'same.test.js');
    for (const name of ['first', 'second']) {
      events.push(event('start', { file, name }), event('start', { file, nesting: 1, name: 'inner' }),
        event('fail', { file, nesting: 2, name: 'same # TODO' }));
    }
  }
  events.push(event('fail', { file: 'test/a/same.test.js', name: 'first > inner > same # TODO' }));
  events.push(event('fail', { name: '' }), event('fail', {}));
  const result = await collectFailures(Readable.from(flakeReporter(events)));
  assert.deepEqual(result, { invalid: false, failures: [
    'test/a/same.test.js > first > inner > same # TODO',
    'test/a/same.test.js > second > inner > same # TODO',
    'test/b/same.test.js > first > inner > same # TODO',
    'test/b/same.test.js > second > inner > same # TODO',
    'test/a/same.test.js > "first > inner > same # TODO"',
    '(unnamed test)',
  ] });
});

test('#1337: empty directive strings count and long names retain distinct, stable labels', async () => {
  const prefix = 'x'.repeat(600);
  const events = [
    event('fail', { name: 'pending', todo: '' }),
    event('pass', { name: 'skipped', skip: '' }),
    ...['a', 'b', 'a'].map((suffix) => event('fail', { name: prefix + suffix, todo: false })),
  ];
  const lines = await Array.fromAsync(flakeReporter(events));
  assert.deepEqual(lines.map((line) => JSON.parse(line).type), ['todo', 'skip', 'fail', 'fail', 'fail']);
  const { failures } = await collectFailures(Readable.from(lines));
  assert.equal(failures.length, 2);
  assert.ok(failures.every((name) => name.length < prefix.length));
  const huge = ['a', 'b'].map((suffix) => event('fail', { name: 'x'.repeat(65536) + suffix }));
  const distinct = await collectFailures(Readable.from(flakeReporter(huge)));
  assert.equal(distinct.failures.length, 2, 'hash differences beyond the redaction input limit');
  const spaces = [' ab', 'ab'].map((tail) => event('fail', { name: 'x'.repeat(65535) + tail }));
  assert.equal((await collectFailures(Readable.from(flakeReporter(spaces)))).failures.length, 2);
  const paths = ['one', 'two'].map((dir) => event('fail', { name: 'x'.repeat(65530) + ' /tmp/' + dir }));
  assert.equal((await collectFailures(Readable.from(flakeReporter(paths)))).failures.length, 1);
  const auth = ['a', 'b'].map((c) => event('fail', {
    name: 'x'.repeat(32767) + ' Bearer ' + c.repeat(24) + ' ' + 'y'.repeat(34000),
  }));
  assert.equal((await collectFailures(Readable.from(flakeReporter(auth)))).failures.length, 1);
  const mixed = ['a', 'b'].map((c) => event('fail', {
    name: 'x'.repeat(30750) + ' /tmp/' + c.repeat(2000) + '\tBearer ' + c.repeat(24) + ' ' + 'y'.repeat(34000),
  }));
  assert.equal((await collectFailures(Readable.from(flakeReporter(mixed)))).failures.length, 1);
  const repeated = ['one', 'two'].map((dir) => event('fail', { name: `${prefix} /tmp/${dir}` }));
  const normalized = await collectFailures(Readable.from(flakeReporter(repeated)));
  assert.equal(normalized.failures.length, 1, 'redacted temporary paths must not change the suffix');
});

test('#1337: hide external Windows, Unix and WSL paths even for a file-level failure', async () => {
  const events = ['C:\\work\\project\\win.js', '/opt/project/unix.js', '/mnt/c/work/wsl.js']
    .map((file) => event('fail', { file, name: file }));
  const result = await collectFailures(Readable.from(flakeReporter(events)));
  assert.deepEqual(result.failures, ['win.js', 'unix.js', 'wsl.js']);
});

test('#1337: consume split UTF-8, CRLF, malformed records and a final line without newline', async () => {
  const record = (name) => JSON.stringify({ type: 'fail', name, file: 'x.js', parents: [] });
  const bytes = Buffer.from(`${record('café')}\r\n{broken\nnull\n{"type":"fail"}\n${record('final')}`);
  const result = await collectFailures(Readable.from(Array.from(bytes, (b) => Buffer.from([b]))));
  assert.deepEqual(result, { failures: ['x.js > café', 'x.js > final'], invalid: true });
});

function fixture(t, source) {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm flake-'));
  t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
  fs.writeFileSync(path.join(cwd, 'example.test.mjs'), source);
  const summary = path.join(cwd, 'summary.md');
  const env = { ...process.env, GITHUB_STEP_SUMMARY: summary };
  delete env.NODE_TEST_CONTEXT;
  const detector = new URL('../../scripts/flake-detector.mjs', import.meta.url).href;
  const code = `import { main } from ${JSON.stringify(detector)};
    process.exitCode = await main(['--runs', '2', '--out', 'report.md'], process.cwd());`;
  const result = spawnSync(process.execPath, ['--input-type=module', '--eval', code], {
    cwd, env, encoding: 'utf8', shell: false, windowsHide: true, timeout: 30000,
  });
  assert.ifError(result.error);
  const report = path.join(cwd, 'report.md');
  assert.equal(fs.readFileSync(report, 'utf8'), result.stdout);
  assert.equal(fs.readFileSync(summary, 'utf8'), result.stdout);
  if (process.platform !== 'win32') assert.equal(fs.statSync(report).mode & 0o777, 0o600);
  return result;
}

test('#1337: two real runs ignore TAP-like text, diagnostics and expected failures', (t) => {
  const result = fixture(t, `
    import test from 'node:test';
    test('ok', (t) => {
      console.log('not ok 1 - fake');
      console.error('not ok 2 - fake');
      t.diagnostic('not ok 3 - fake');
    });
    test.todo('expected', () => { throw new Error('later'); });
    test('empty todo', { todo: '' }, () => { throw new Error('later'); });
    test.skip('skip', () => {});
  `);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, '## Flake detector (2 runs)\n\nNo failures across 2 runs.\n\n');
});

test('#1337: two real runs classify a nested intermittent failure and a consistent failure', (t) => {
  const result = fixture(t, `
    import test from 'node:test';
    import fs from 'node:fs';
    test('outer', async (t) => {
      await t.test('inner', () => {
        if (!fs.existsSync('ran')) {
          fs.writeFileSync('ran', '');
          throw new Error('first run');
        }
      });
    });
    test('always', () => { throw new Error('every run'); });
  `);
  assert.equal(result.status, 1, result.stderr);
  assert.match(result.stderr, /run 1\/2: exit 1, 2 failing test/);
  assert.match(result.stderr, /run 2\/2: exit 1, 1 failing test/);
  assert.equal(result.stdout, [
    '## Flake detector (2 runs)', '', 'Flaky (failed in some runs):',
    '- example.test.mjs > outer > inner (1/2)', '', 'Failing in every run:',
    '- example.test.mjs > always', '', '',
  ].join('\n'));
});
