import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { collectDiff, evaluate, preflight, uncheckedCriteria } from '../scripts/ac-preflight-jev.mjs';
import { rmTemp } from './helpers/rm-temp.js';

const body = [
  '## Notes', '- [ ] unrelated', '## Acceptance Criteria', '- [ ] Show the result',
  '  on two lines.', '- [x] Previously checked', '### Edge cases',
  '~~~~md', '- [ ] fake example', '~~~', '- [ ] still fenced', '~~~~',
  '- [ ] Handle an empty result.', '## Later', '- [ ] unrelated',
].join('\r\n');
const diff = 'diff --git a/view.js b/view.js\n@@ -1 +1 @@\n-return null;\n+return [];';
const sample = { issue: '42', tests: ['unit tests passed'], key: 'fixture-only', diff, body };
const reply = (a, b) => ({ answers: { ac1: { type: 'noul', noul: a }, ac2: { type: 'noul', noul: b } },
  usage: { input_tokens: 120, output_tokens: 8 } });

test('extract unchecked criteria in order, including subheadings and wrapped lines', () => {
  assert.deepEqual(uncheckedCriteria(body), ['Show the result on two lines.', 'Handle an empty result.']);
  assert.deepEqual(uncheckedCriteria('Example\n- [ ] outside the criteria'), []);
});

for (const [score, expected] of [[1, 'pass'], [0.8, 'pass'], [0.5, 'pass'], [0.2, 'pass'], [0.19999, 'missing'], [0, 'missing']]) {
  test('one shared request, threshold ' + score, async () => {
    let calls = 0;
    const result = await evaluate({ ...sample, fetchImpl: async (url, init) => {
      calls++;
      assert.equal(url, 'https://api.typesafe.ai/v1/systemone');
      assert.equal(init.method, 'POST');
      assert.equal(init.redirect, 'error');
      assert.equal(init.headers.Authorization, 'Bearer ' + sample.key);
      assert.ok(init.signal instanceof AbortSignal);
      const payload = JSON.parse(init.body);
      assert.equal(payload.model, 'jev-1.14.0');
      assert.deepEqual(payload.state, { diff, tests: sample.tests });
      assert.deepEqual(Object.keys(payload.questions), ['ac1', 'ac2']);
      assert.match(payload.questions.ac2.instructions, /Handle an empty result/);
      return Response.json(reply(0.9, score));
    } });
    assert.equal(calls, 1);
    assert.equal(result.verdict, expected);
    assert.equal(result.tokens, 128);
    assert.ok(result.elapsedMs >= 0);
    assert.deepEqual(result.criteria[1], { ac: 'ac2', noul: score });
  });
}

test('redact credentials, profile paths and local hostname in diff, questions and metrics', async () => {
  const name = 'fixture-person';
  const detail = [sample.key, '/home/' + name + '/x', '/Users/' + name + '/x',
    'C:\\Users\\' + name + '\\x', '/mnt/c/Users/' + name + '/x', os.hostname()].join('\n');
  let sent;
  const result = await evaluate({ ...sample, body: '## Acceptance Criteria\n- [ ] Handle ' + sample.key,
    diff: detail, fetchImpl: async (_, init) => { sent = init.body; const data = reply(0.3, 0.4); delete data.answers.ac2; return Response.json(data); } });
  assert.equal(result.verdict, 'pass');
  for (const value of [sample.key, name, os.hostname()]) {
    assert.ok(!sent.includes(value));
    assert.ok(!JSON.stringify(result).includes(value));
  }
});

test('unavailable or malformed evidence cannot reject a change', async () => {
  const bad = [() => { throw new Error(sample.key); }, () => new Response(null, { status: 429 }),
    () => new Response('invalid'), () => Response.json(reply(0, -1)), () => Response.json(reply(0, '0.1')),
    () => Response.json(reply(0, 1.01)), () => Response.json({ answers: { ac1: { type: 'noul', noul: 0 } } }),
    () => new Response('x'.repeat(65537))];
  for (const fetchImpl of bad) {
    const result = await evaluate({ ...sample, fetchImpl });
    assert.equal(result.verdict, 'skip');
    assert.ok(!JSON.stringify(result).includes(sample.key));
  }
  let calls = 0;
  for (const opts of [{ key: '' }, { diff: '' }, { diff: 'x'.repeat(50_000) }, { body: '## Acceptance Criteria\n- [x] done' }]) {
    assert.equal((await evaluate({ ...sample, ...opts, fetchImpl: () => { calls++; } })).verdict, 'skip');
  }
  assert.equal(calls, 0);
});

test('the request deadline covers a stalled response body', async () => {
  const keepAlive = setTimeout(() => {}, 2000);
  try {
    const result = await evaluate({ ...sample, timeoutMs: 10, fetchImpl: async (_, { signal }) =>
      new Response(new ReadableStream({ start(controller) {
        signal.addEventListener('abort', () => controller.error(signal.reason), { once: true });
      } })) });
    assert.equal(result.verdict, 'skip');
  } finally {
    clearTimeout(keepAlive);
  }
});

test('staged and branch modes use only the requested Git changes', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-'));
  t.after(() => rmTemp(cwd));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  const write = (text) => fs.writeFileSync(path.join(cwd, 'file.txt'), text + '\n');
  const emptyHooks = path.join(cwd, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  const commit = () => git('-c', 'core.hooksPath=' + emptyHooks, '-c', 'commit.gpgsign=false',
    '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', 'fixture');
  write('base'); git('add', 'file.txt'); commit();
  const base = git('rev-parse', 'HEAD').trim();
  write('committed'); git('add', 'file.txt'); commit();
  write('staged'); git('add', 'file.txt'); write('unstaged');
  const staged = collectDiff(undefined, git);
  assert.match(staged, /\+staged/);
  assert.doesNotMatch(staged, /unstaged/);
  const branch = collectDiff(base, git);
  assert.match(branch, /\+committed/);
  assert.doesNotMatch(branch, /staged/);
  assert.throws(() => collectDiff('--output=unexpected', git));
});

test('deterministic failures and missing criteria stop before commit; uncertain and offline results reach the hook', async () => {
  for (const mode of ['error', 'missing', 'pass', 'skip']) {
    const events = [];
    const warnings = [];
    const status = await preflight({ issue: '42', commit: true }, {
      check(args) { events.push(args.join(' ')); return mode === 'error' ? 1 : 0; },
      assessChange(issue, base, tests) {
        events.push('jev');
        assert.equal(issue, '42');
        assert.equal(base, undefined);
        assert.equal(tests.length, 7);
        return { verdict: mode, criteria: [{ ac: 'ac1', noul: mode === 'missing' ? 0 : 0.5 }] };
      },
      log: () => {}, warn: (message) => warnings.push(message),
      commitStaged() { events.push('commit'); return 0; },
    });
    if (mode === 'error') assert.deepEqual(events, ['scripts/lint.mjs']);
    else {
      assert.deepEqual(events.slice(0, 8), ['scripts/lint.mjs', 'scripts/typecheck.mjs --require-tsc',
        'scripts/generate-man.mjs --check', 'scripts/generate-api-types.mjs --check',
        'scripts/generate-api-docs.mjs --check', 'scripts/generate-trust-index.mjs --check', '--test', 'jev']);
    }
    const blocked = mode === 'missing' || mode === 'error';
    assert.equal(events.includes('commit'), !blocked);
    assert.equal(status, blocked ? 1 : 0);
    assert.equal(warnings.length, blocked ? 1 : 0);
  }
});

test('skip satisfied deterministic-only ACs and preserve original unchecked ordinals for mixed ACs', async () => {
  const body = '## Acceptance Criteria\n- [ ] Run `npm run lint` and `npm test`.\n- [ ] Test the empty result and run npm test.';
  let ids;
  const result = await evaluate({ ...sample, body, fetchImpl: async (_, init) => {
    ids = Object.keys(JSON.parse(init.body).questions);
    const data = reply(0.1, 0.2);
    delete data.answers.ac1;
    return Response.json(data);
  } });
  assert.deepEqual(ids, ['ac2']);
  assert.equal(result.verdict, 'pass');
});

test('criteria heading variants, tab-separated tasks and empty tasks', () => {
  for (const heading of ['## Acceptance Criteria:', '### acceptance criteria ##', '# ACCEPTANCE CRITERIA']) {
    assert.deepEqual(uncheckedCriteria(heading + '\n- [ ]\tFirst\n- [ ]   \n- [ ] Second'), ['First', 'Second']);
  }
  assert.deepEqual(uncheckedCriteria('## Acceptance Criteria for later\n- [ ] not a criteria section'), []);
});

test('long hostile issue text is processed in linear time', async () => {
  const filler = ' '.repeat(60_000);
  const hostile = ['## Acceptance Criteria' + filler + 'x', '- [ ] ' + filler + ' ',
    '- [ ] npm test' + '.'.repeat(30_000) + 'x', '- [ ] run' + filler + 'pas'].join('\n');
  const start = performance.now();
  uncheckedCriteria(hostile);
  await evaluate({ ...sample, body: '## Acceptance Criteria\n' + hostile.split('\n').slice(1).join('\n'),
    fetchImpl: async () => Response.json({}) });
  // Quadratic backtracking on this input takes many seconds; linear parsing takes milliseconds.
  assert.ok(performance.now() - start < 5000);
});

test('check-only detection accepts serial-comma lists and rejects empty or mixed items', async () => {
  const body = ['## Acceptance Criteria', '- [ ] `npm run lint`, and `npm test` pass.',
    '- [ ] Run npm run typecheck && npm run man:check;', '- [ ] ,', '- [ ] Run npm test on Windows.'].join('\n');
  let ids;
  await evaluate({ ...sample, body, fetchImpl: async (_, init) => {
    ids = Object.keys(JSON.parse(init.body).questions);
    return Response.json({});
  } });
  assert.deepEqual(ids, ['ac3', 'ac4']);
});

test('invalid arguments return usage status 2 before any check runs', async () => {
  for (const args of [{ issue: '0' }, { issue: '42abc' }, { issue: '-1' }, { issue: '42', base: 'main', commit: true }, {}]) {
    const warnings = [];
    const status = await preflight(/** @type {any} */ (args), {
      check() { throw new Error('should not run'); }, assessChange() { throw new Error('should not run'); },
      log() {}, warn: (message) => warnings.push(message),
    });
    assert.equal(status, 2);
    assert.match(warnings[0], /^Usage:/);
  }
});
