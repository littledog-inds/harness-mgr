import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';
import {
  collectDiff,
  collectValidatedDiff,
  compactDiff,
  DEFAULT_FALLBACK_BASE,
  evaluate,
  finalizeCompactedVerdict,
  formatPrEvidence,
  preflight,
  rangeMatchesHead,
  resolveAffectedTestArgs,
  resolveValidatedFallback,
  sameOutputTarget,
  uncheckedCriteria,
} from '../../scripts/ac-preflight-jev.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const body = [
  '## Notes', '- [ ] unrelated', '## Acceptance Criteria', '- [ ] Show the result',
  '  on two lines.', '- [x] Previously checked', '### Edge cases',
  '~~~~md', '- [ ] fake example', '~~~', '- [ ] still fenced', '~~~~',
  '- [ ] Handle an empty result.', '## Later', '- [ ] unrelated',
].join('\r\n');
const diff = 'diff --git a/view.js b/view.js\n@@ -1 +1 @@\n-return null;\n+return [];';
const allChecksPassed = [
  'lint passed',
  'typecheck passed',
  'man:check passed',
  'api:check (types) passed',
  'api:check (docs) passed',
  'trust:check passed',
  'tests (includes docs-sync) passed',
];
const sample = { issue: '42', tests: ['unit tests passed'], key: 'fixture-only', diff, body };
const reply = (a, b) => ({ answers: { ac1: { type: 'noul', noul: a }, ac2: { type: 'noul', noul: b } },
  usage: { input_tokens: 120, output_tokens: 8 } });

function isolatedGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|SUPER_PREFIX)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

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
    assert.deepEqual(result.criteria[1], {
      ac: 'ac2',
      text: 'Handle an empty result.',
      noul: score,
      method: 'jev',
    });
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

test('staged, branch, range and fallback diff modes use the requested Git changes', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-'));
  t.after(() => rmTemp(cwd));
  const env = isolatedGitEnv();
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const head = git('rev-parse', 'HEAD').trim();
  // Empty staged diff falls back to fallbackBase when provided, or stays empty without fallbackBase.
  assert.equal(collectDiff(undefined, git).trim(), '');
  const fallback = collectDiff(undefined, git, { fallbackBase: ['nonexistent-ref', base] });
  assert.match(fallback, /\+committed/);
  assert.equal(collectDiff(undefined, git, { fallbackBase: ['nonexistent-ref'] }).trim(), '');

  // Explicit two-ref range works and rejects malformed ranges or git options.
  const range = collectDiff(`${base}...${head}`, git);
  assert.match(range, /\+committed/);
  assert.throws(() => collectDiff(`${base}...${head}...${head}`, git));

  write('staged'); git('add', 'file.txt'); write('unstaged');
  const staged = collectDiff(undefined, git, { fallbackBase: [base] });
  assert.match(staged, /\+staged/);
  assert.doesNotMatch(staged, /unstaged/);
  const branch = collectDiff(base, git);
  assert.match(branch, /\+committed/);
  assert.doesNotMatch(branch, /staged/);
  assert.throws(() => collectDiff('--output=unexpected', git));
});

test('compactDiff prioritizes implementation files, summarizes all files, and stays within byte budget', () => {
  const makeSection = (filePath, lines) =>
    [
      `diff --git a/${filePath} b/${filePath}`,
      `--- a/${filePath}`,
      `+++ b/${filePath}`,
      '@@ -0,0 +1,200 @@',
      ...lines.map((l) => `+${l}`),
    ].join('\n');

  const bigGenerated = makeSection('types/types.d.ts', Array.from({ length: 400 }, (_, i) => `export type Gen${i} = string; // ${'g'.repeat(40)}`));
  const bigTest = makeSection('test/big-feature.test.js', Array.from({ length: 400 }, (_, i) => `test('case ${i}', () => { /* ${'t'.repeat(40)} */ });`));
  const impl = makeSection('src/feature.js', ['export function runFeature() {', '  return "ok — ✓";', '}']);
  const raw = [bigGenerated, bigTest, impl].join('\n');

  assert.equal(compactDiff(impl, 4096), impl);
  const budget = 4096;
  const compacted = compactDiff(raw, budget);
  assert.ok(Buffer.byteLength(compacted, 'utf8') <= budget, 'compacted diff must stay strictly within budget');
  assert.match(compacted, /^\[compacted diff: 3 files,/);
  assert.match(compacted, /- types\/types\.d\.ts \(\+400\/-0\)/);
  assert.match(compacted, /- test\/big-feature\.test\.js \(\+400\/-0\)/);
  assert.match(compacted, /- src\/feature\.js \(\+3\/-0\)/);
  assert.match(compacted, /export function runFeature\(\)/, 'implementation file must be preserved ahead of huge generated/test diffs');

  // Unused budget from a tiny test file must be redistributed to a larger implementation file.
  const largeImpl = makeSection('src/core.js', Array.from({ length: 120 }, (_, i) => `export const line${i} = "${'a'.repeat(50)}";`));
  const tinyTest = makeSection('test/core.test.js', ['// tiny']);
  const redistributed = compactDiff([largeImpl, tinyTest].join('\n'), 5000);
  assert.ok(Buffer.byteLength(redistributed, 'utf8') <= 5000);
  assert.ok(Buffer.byteLength(redistributed, 'utf8') > 4200, 'should reuse unused budget from tiny file for large implementation file');

  // Nondefault diff.noprefix headers preserve implementation priority over generated files.
  const noPrefixGenerated = [
    'diff --git types/types.d.ts types/types.d.ts',
    '--- types/types.d.ts',
    '+++ types/types.d.ts',
    '@@ -0,0 +1,200 @@',
    ...Array.from({ length: 200 }, (_, i) => `+export type Gen${i} = string; // ${'g'.repeat(40)}`),
  ].join('\n');
  const noPrefixImpl = [
    'diff --git src/real.js src/real.js',
    '--- src/real.js',
    '+++ src/real.js',
    '@@ -0,0 +1,2 @@',
    '+export const realFeature = true;',
  ].join('\n');
  const compactedNoPrefix = compactDiff([noPrefixGenerated, noPrefixImpl].join('\n'), 2048);
  assert.match(compactedNoPrefix, /- src\/real\.js \(\+1\/-0\)/);
  assert.match(compactedNoPrefix, /export const realFeature = true;/);

  // Non-git-diff blobs are left untouched so evaluate() rejects them safely.
  const blob = 'x'.repeat(5000);
  assert.equal(compactDiff(blob, 1024), blob);
});

test('deterministic failures and missing criteria stop before commit; uncertain and offline results reach the hook', async () => {
  for (const mode of ['error', 'missing', 'pass', 'skip']) {
    const events = [];
    const warnings = [];
    const status = await preflight({ issue: '42', commit: true }, {
      check(args) { events.push(args.join(' ')); return mode === 'error' ? 1 : 0; },
      assessChange(issue, base, tests, opts) {
        events.push('jev');
        assert.equal(issue, '42');
        assert.equal(base, undefined);
        assert.equal(tests.length, 7);
        assert.equal(opts.commit, true);
        assert.equal(opts.fallbackBase, null);
        return { verdict: mode, criteria: [{ ac: 'ac1', text: 'First AC', noul: mode === 'missing' ? 0 : 0.5, method: 'jev' }] };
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

test('skip satisfied deterministic-only ACs from Jev calls only when matching checks passed', async () => {
  const mixedBody = '## Acceptance Criteria\n- [ ] Run `npm run lint` and `npm test`.\n- [ ] Test the empty result and run npm test.';
  let ids;
  const result = await evaluate({ ...sample, tests: allChecksPassed, body: mixedBody, fetchImpl: async (_, init) => {
    ids = Object.keys(JSON.parse(init.body).questions);
    const data = reply(0.1, 0.92);
    delete data.answers.ac1;
    return Response.json(data);
  } });
  assert.deepEqual(ids, ['ac2']);
  assert.equal(result.verdict, 'pass');
  assert.deepEqual(result.criteria, [
    { ac: 'ac1', text: 'Run `npm run lint` and `npm test`.', noul: null, method: 'checks' },
    { ac: 'ac2', text: 'Test the empty result and run npm test.', noul: 0.92, method: 'jev' },
  ]);

  // If lint or full-suite tests did not pass, do NOT auto-certify them — keep them in Jev questions.
  let unverifiedIds;
  await evaluate({ ...sample, tests: ['unit tests passed'], body: mixedBody, fetchImpl: async (_, init) => {
    unverifiedIds = Object.keys(JSON.parse(init.body).questions);
    return Response.json(reply(0.8, 0.9));
  } });
  assert.deepEqual(unverifiedIds, ['ac1', 'ac2']);

  let partialSuiteIds;
  await evaluate({
    ...sample,
    tests: ['unit tests passed'],
    body: '## Acceptance Criteria\n- [ ] Run `npm test`.',
    fetchImpl: async (_, init) => {
      partialSuiteIds = Object.keys(JSON.parse(init.body).questions);
      const data = reply(0.9, 0.9);
      delete data.answers.ac2;
      return Response.json(data);
    },
  });
  assert.deepEqual(partialSuiteIds, ['ac1']);

  // All-check-only criteria pass deterministically without calling Jev when matching checks passed.
  let calls = 0;
  const checksOnly = await evaluate({
    ...sample,
    tests: allChecksPassed,
    body: '## Acceptance Criteria\n- [ ] Run `npm run lint` and `npm test`.',
    fetchImpl: () => { calls++; },
  });
  assert.equal(calls, 0);
  assert.equal(checksOnly.verdict, 'pass');
  assert.equal(checksOnly.tokens, 0);
  assert.deepEqual(checksOnly.criteria, [
    { ac: 'ac1', text: 'Run `npm run lint` and `npm test`.', noul: null, method: 'checks' },
  ]);
});

test('formatPrEvidence emits verifiable Markdown checklist blocks and never checks skipped/low-score items', () => {
  const md = formatPrEvidence({
    issue: '981',
    verdict: 'pass',
    criteria: [
      { ac: 'ac1', text: 'Compact large diffs cleanly', noul: 0.96, method: 'jev' },
      { ac: 'ac2', text: 'Handle uncertain item\nwith newline', noul: 0.34, method: 'jev' },
      { ac: 'ac3', text: 'Run `npm test`', noul: null, method: 'checks' },
    ],
  });
  assert.equal(md, [
    '<!-- hm-ac-evidence -->',
    '### Acceptance Criteria Verification (#981)',
    '- [x] Compact large diffs cleanly (jev: 0.96)',
    '- [ ] Handle uncertain item with newline (jev: 0.34)',
    '- [x] Run `npm test` (checks: pass)',
    '<!-- /hm-ac-evidence -->',
  ].join('\n'));

  const skipped = formatPrEvidence({ issue: '981', verdict: 'skip', reason: 'no API key' });
  assert.match(skipped, /<!-- hm-ac-evidence -->/);
  assert.match(skipped, /Verification skipped: no API key/);
  assert.doesNotMatch(skipped, /- \[x\]/i);
});

test('preflight writes clean JSONL to --json-out and PR evidence to stdout/--evidence-out', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-out-'));
  t.after(() => rmTemp(tempRoot));
  const jsonOut = path.join(tempRoot, 'telemetry', 'jev.jsonl');
  const evidenceOut = path.join(tempRoot, 'evidence.md');
  const logged = [];

  const status = await preflight({
    issue: '981',
    diffRef: 'origin/main',
    jsonOut,
    formatPrEvidence: true,
    evidenceOut,
  }, {
    check: () => 0,
    assessChange: async (issue, base) => {
      assert.equal(issue, '981');
      assert.equal(base, 'origin/main');
      return {
        verdict: 'pass',
        criteria: [{ ac: 'ac1', text: 'Compact large diffs', noul: 0.95, method: 'jev' }],
        elapsedMs: 120,
        tokens: 4000,
        diffBytes: 123340,
        compacted: true,
      };
    },
    log: (line) => logged.push(line),
    warn: () => {},
  });

  assert.equal(status, 0);
  const jsonLines = fs.readFileSync(jsonOut, 'utf8').trim().split('\n');
  assert.equal(jsonLines.length, 1);
  const parsed = JSON.parse(jsonLines[0]);
  assert.equal(parsed.issue, '981');
  assert.equal(parsed.verdict, 'pass');
  assert.equal(parsed.compacted, true);
  assert.equal(parsed.criteria[0].text, 'Compact large diffs');

  const expectedEvidence = [
    '<!-- hm-ac-evidence -->',
    '### Acceptance Criteria Verification (#981)',
    '- [x] Compact large diffs (jev: 0.95)',
    '<!-- /hm-ac-evidence -->',
  ].join('\n');
  assert.equal(logged.length, 1);
  assert.equal(logged[0], expectedEvidence);
  assert.equal(fs.readFileSync(evidenceOut, 'utf8').trim(), expectedEvidence);
});

test('runCheck routes child stdout to stderr so preflight stdout stays pure structured output', () => {
  const modUrl = pathToFileURL(path.resolve('scripts/ac-preflight-jev.mjs')).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runCheck } from ${JSON.stringify(modUrl)}; const rc = runCheck(['-e', 'console.log("NOISY_TEST_LINE")']); console.log(JSON.stringify({ ok: rc === 0 }));`,
    ],
    { encoding: 'utf8', shell: false, windowsHide: true },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), '{"ok":true}');
  assert.match(child.stderr, /NOISY_TEST_LINE/);
});

test('rangeMatchesHead rejects A...B ranges whose right endpoint does not match HEAD', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-head-'));
  t.after(() => rmTemp(cwd));
  const env = isolatedGitEnv();
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  git('config', 'core.autocrlf', 'false');
  const emptyHooks = path.join(cwd, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  const commit = (text) => {
    fs.writeFileSync(path.join(cwd, 'file.txt'), text + '\n');
    git('add', 'file.txt');
    git('-c', 'core.hooksPath=' + emptyHooks, '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', text);
    return git('rev-parse', 'HEAD').trim();
  };
  const revA = commit('a');
  const revB = commit('b');
  const revC = commit('c');
  assert.equal(rangeMatchesHead(`${revA}...${revC}`, git), true);
  assert.equal(rangeMatchesHead(`${revA}...HEAD`, git), true);
  assert.equal(rangeMatchesHead(revA, git), true);
  assert.equal(rangeMatchesHead(`${revA}...${revB}`, git), false);
});

test('collectDiff propagates diff capture failures after resolving a fallback ref', () => {
  const err = Object.assign(new Error('Output too large'), { code: 'ENOBUFS' });
  const fakeGit = (...args) => {
    if (args.includes('--cached')) return '';
    if (args[0] === 'rev-parse') return 'a'.repeat(40);
    if (args.includes('diff')) throw err;
    throw new Error('unexpected git call');
  };
  assert.throws(
    () => collectDiff(undefined, fakeGit, { fallbackBase: ['origin/main', 'main'] }),
    (thrown) => thrown === err,
  );
});

test('sameOutputTarget detects aliased non-existent files through directory symlinks/junctions', (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-alias-'));
  t.after(() => rmTemp(tempRoot));
  const realDir = path.join(tempRoot, 'reports');
  const aliasDir = path.join(tempRoot, 'out');
  fs.mkdirSync(realDir);
  try {
    fs.symlinkSync(realDir, aliasDir, process.platform === 'win32' ? 'junction' : 'dir');
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip('directory symlink/junction creation requires privileges on this host');
      return;
    }
    throw err;
  }
  assert.equal(sameOutputTarget(path.join(aliasDir, 'result.out'), path.join(realDir, 'result.out')), true);
  assert.equal(sameOutputTarget(path.join(aliasDir, 'a.jsonl'), path.join(realDir, 'b.md')), false);
});

test('compacted diffs downgrade missing verdict to incomplete so omitted hunks do not false-block commit', async () => {
  const finalized = finalizeCompactedVerdict(
    {
      issue: '981',
      verdict: 'missing',
      criteria: [
        { ac: 'ac1', text: 'First AC', noul: 0.95, method: 'jev' },
        { ac: 'ac2', text: 'Omitted hunk AC', noul: 0.05, method: 'jev' },
      ],
    },
    { diffBytes: 123_340, compacted: true },
  );
  assert.equal(finalized.verdict, 'incomplete');
  assert.equal(finalized.compacted, true);
  const md = formatPrEvidence(finalized);
  assert.match(md, /- \[x\] First AC \(jev: 0\.95\)/);
  assert.match(md, /- \[ \] Omitted hunk AC \(jev: 0\.05\)/);
  assert.match(md, /diff was compacted/);

  const warnings = [];
  let committed = false;
  const status = await preflight({ issue: '981', commit: true }, {
    check: () => 0,
    assessChange: async () => finalized,
    log: () => {},
    warn: (m) => warnings.push(m),
    commitStaged: () => { committed = true; return 0; },
  });
  assert.equal(status, 0);
  assert.equal(committed, true);
  assert.equal(warnings.length, 1);
  assert.match(warnings[0], /compacted diff/);
});

test('runCommit routes git commit stdout to stderr so structured stdout stays clean', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-commit-'));
  t.after(() => rmTemp(cwd));
  const env = isolatedGitEnv();
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  git('init', '-q');
  const emptyHooks = path.join(cwd, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  git('config', 'core.hooksPath', emptyHooks);
  git('config', 'commit.gpgsign', 'false');
  git('config', 'user.name', 'Fixture');
  git('config', 'user.email', 'fixture@example.invalid');
  fs.writeFileSync(path.join(cwd, 'file.txt'), 'hello\n');
  git('add', 'file.txt');
  const msgWriter = path.join(cwd, 'write-msg.mjs');
  fs.writeFileSync(msgWriter, "import fs from 'node:fs'; fs.writeFileSync(process.argv[2], 'fixture commit\\n');\n");
  const modUrl = pathToFileURL(path.resolve('scripts/ac-preflight-jev.mjs')).href;
  const child = spawnSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { runCommit } from ${JSON.stringify(modUrl)}; const rc = runCommit(); console.log(JSON.stringify({ rc }));`,
    ],
    {
      cwd,
      encoding: 'utf8',
      shell: false,
      windowsHide: true,
      env: isolatedGitEnv({
        HM_TEST_NODE: process.execPath,
        HM_TEST_MSG_SCRIPT: msgWriter,
        GIT_EDITOR: '"$HM_TEST_NODE" "$HM_TEST_MSG_SCRIPT"',
      }),
    },
  );
  assert.equal(child.status, 0, child.stderr);
  assert.equal(child.stdout.trim(), '{"rc":0}');
  assert.match(child.stderr, /fixture commit|1 file changed/);
});

test('preflight refuses to write --json-out through a symbolic link', async (t) => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-sym-'));
  t.after(() => rmTemp(tempRoot));
  const target = path.join(tempRoot, 'target.txt');
  const link = path.join(tempRoot, 'link.jsonl');
  fs.writeFileSync(target, 'keep\n', 'utf8');
  try {
    fs.symlinkSync(target, link);
  } catch (err) {
    if (err?.code === 'EPERM' || err?.code === 'EACCES') {
      t.skip('symlink creation requires elevated privileges on this host');
      return;
    }
    throw err;
  }
  await assert.rejects(() =>
    preflight({ issue: '981', jsonOut: link }, {
      check: () => 0,
      assessChange: async () => ({ verdict: 'skip', reason: 'no API key' }),
      log: () => {},
      warn: () => {},
    }),
  );
  assert.equal(fs.readFileSync(target, 'utf8'), 'keep\n');
});

test('criteria heading variants, tab-separated tasks and empty tasks', () => {
  for (const heading of ['## Acceptance Criteria:', '### acceptance criteria ##', '# ACCEPTANCE CRITERIA']) {
    assert.deepEqual(uncheckedCriteria(heading + '\n- [ ]\tFirst\n- [ ]   \n- [ ] Second'), ['First', 'Second']);
  }
  assert.deepEqual(uncheckedCriteria('## Acceptance Criteria for later\n- [ ] not a criteria section'), []);
});

test('long hostile issue text is processed in linear time', async () => {
  const filler = ' '.repeat(60_000);
  const hostile = ['## Acceptance Criteria' + filler + 'x', '- [ ] ' + filler + '\u2028',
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
  await evaluate({ ...sample, tests: allChecksPassed, body, fetchImpl: async (_, init) => {
    ids = Object.keys(JSON.parse(init.body).questions);
    return Response.json({});
  } });
  assert.deepEqual(ids, ['ac3', 'ac4']);
});

test('invalid arguments and colliding output paths return usage status 2 before any check runs', async () => {
  for (const args of [
    { issue: '0' },
    { issue: '42abc' },
    { issue: '-1' },
    { issue: '42', base: 'main', commit: true },
    { issue: '42', diffRef: 'main', commit: true },
    { issue: '42', fallbackBase: 'origin/main', commit: true },
    { issue: '42', base: 'main', fallbackBase: 'origin/main' },
    { issue: '42', base: 'main', diffRef: 'origin/main' },
    { issue: '42', jsonOut: 'out/same.jsonl', evidenceOut: './out/same.jsonl' },
    {},
  ]) {
    const warnings = [];
    const status = await preflight(/** @type {any} */ (args), {
      check() { throw new Error('should not run'); }, assessChange() { throw new Error('should not run'); },
      log() {}, warn: (message) => warnings.push(message),
    });
    assert.equal(status, 2);
    assert.match(warnings[0], /^Usage:/);
  }
});

test('preflight defaults bare --issue runs to origin/main then main fallback while keeping --commit staged-only', async () => {
  const seen = [];
  const runCase = (args) => preflight(args, {
    check: () => 0,
    assessChange: async (issue, base, _tests, opts) => {
      seen.push({ issue, base, ...opts });
      return { verdict: 'pass', criteria: [] };
    },
    log: () => {},
    warn: () => {},
    commitStaged: () => 0,
  });

  assert.equal(await runCase({ issue: '1064' }), 0);
  assert.equal(await runCase({ issue: '1064', commit: true }), 0);
  assert.equal(await runCase({ issue: '1064', base: 'main' }), 0);
  assert.equal(await runCase({ issue: '1064', diffRef: 'origin/main...HEAD' }), 0);
  assert.equal(await runCase({ issue: '1064', fallbackBase: 'release/v2' }), 0);

  assert.deepEqual(seen, [
    { issue: '1064', base: undefined, commit: false, fallbackBase: DEFAULT_FALLBACK_BASE },
    { issue: '1064', base: undefined, commit: true, fallbackBase: null },
    { issue: '1064', base: 'main', commit: false, fallbackBase: null },
    { issue: '1064', base: 'origin/main...HEAD', commit: false, fallbackBase: null },
    { issue: '1064', base: undefined, commit: false, fallbackBase: 'release/v2' },
  ]);
  assert.deepEqual(DEFAULT_FALLBACK_BASE, ['origin/main', 'main']);
});

test('collectValidatedDiff automatically falls back to origin/main...HEAD or main...HEAD with TOCTOU HEAD validation while --commit stays staged-only', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-fallback-'));
  t.after(() => rmTemp(cwd));
  const env = isolatedGitEnv();
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const isWorktreeClean = (diffBase) => spawnSync(
    'git',
    ['diff', '--no-ext-diff', '--no-textconv', '--quiet', ...(diffBase ? ['HEAD'] : []), '--'],
    { cwd, env, encoding: 'utf8', shell: false, windowsHide: true },
  ).status === 0;

  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('config', 'core.autocrlf', 'false');
  const emptyHooks = path.join(cwd, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  const commitFile = (name, content, message) => {
    fs.writeFileSync(path.join(cwd, name), content + '\n');
    git('add', name);
    git('-c', 'core.hooksPath=' + emptyHooks, '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', message);
    return git('rev-parse', 'HEAD').trim();
  };

  const mainOid = commitFile('base.txt', 'main-base', 'main base');
  git('checkout', '-qb', 'feature');
  const originMainOid = commitFile('origin.txt', 'origin-advance', 'origin main advance');
  git('update-ref', 'refs/remotes/origin/main', originMainOid);
  const featureOid = commitFile('feature.txt', 'feature-change', 'feature change');

  // 1. Bare mode with empty staged diff falls back to pinned origin/main...HEAD (preferring origin/main over main).
  const resolvedOrigin = resolveValidatedFallback(DEFAULT_FALLBACK_BASE, git);
  assert.deepEqual(resolvedOrigin, { status: 'ok', range: `${originMainOid}...${featureOid}` });

  const originFallback = collectValidatedDiff(undefined, { git, isWorktreeClean });
  assert.equal(originFallback.ok, true);
  assert.match(originFallback.diff, /\+feature-change/);
  assert.doesNotMatch(originFallback.diff, /\+origin-advance/);

  // 2. --commit remains strictly staged-only and never falls back to branch history (even if fallbackBase is passed).
  assert.deepEqual(
    collectValidatedDiff(undefined, { commit: true, git, isWorktreeClean }),
    { ok: false, reason: 'empty diff' },
  );
  assert.deepEqual(
    collectValidatedDiff(undefined, { commit: true, fallbackBase: 'origin/main', git, isWorktreeClean }),
    { ok: false, reason: 'empty diff' },
  );

  // 3. TOCTOU protection: once resolveValidatedFallback pins left...headOid, collectDiff uses the pinned OIDs even if HEAD moves.
  const diffArgsSeen = [];
  let headCalls = 0;
  const racingGit = (...args) => {
    if (args.includes('diff')) diffArgsSeen.push(args);
    if (args[0] === 'rev-parse' && args.at(-1) === 'HEAD^{commit}') {
      headCalls++;
      return (headCalls === 1 ? featureOid : mainOid) + '\n';
    }
    return git(...args);
  };
  const pinnedResult = collectValidatedDiff(undefined, { git: racingGit, isWorktreeClean });
  assert.equal(pinnedResult.ok, true);
  assert.match(pinnedResult.diff, /\+feature-change/);
  assert.ok(diffArgsSeen.some((args) => args.includes(`${originMainOid}...${featureOid}`)));

  // 4. Range right-endpoint mismatch against HEAD is rejected via TOCTOU check.
  assert.deepEqual(
    resolveValidatedFallback([`${mainOid}...${originMainOid}`, 'main'], git),
    { status: 'mismatch', range: null },
  );
  assert.deepEqual(
    collectValidatedDiff(undefined, { fallbackBase: `${mainOid}...${originMainOid}`, git, isWorktreeClean }),
    { ok: false, reason: 'test worktree differs from review scope' },
  );

  // 5. Dirty working tree is rejected before falling back.
  fs.writeFileSync(path.join(cwd, 'feature.txt'), 'unstaged-dirty\n');
  assert.deepEqual(
    collectValidatedDiff(undefined, { git, isWorktreeClean }),
    { ok: false, reason: 'test worktree differs from review scope' },
  );
  fs.writeFileSync(path.join(cwd, 'feature.txt'), 'feature-change\n');

  // 6. When origin/main is absent, bare mode automatically falls back to main...HEAD.
  git('update-ref', '-d', 'refs/remotes/origin/main');
  const resolvedMain = resolveValidatedFallback(DEFAULT_FALLBACK_BASE, git);
  assert.deepEqual(resolvedMain, { status: 'ok', range: `${mainOid}...${featureOid}` });

  const mainFallback = collectValidatedDiff(undefined, { git, isWorktreeClean });
  assert.equal(mainFallback.ok, true);
  assert.match(mainFallback.diff, /\+origin-advance/);
  assert.match(mainFallback.diff, /\+feature-change/);

  // 7. Non-empty staged changes take precedence over fallback; --commit still uses staged changes.
  fs.writeFileSync(path.join(cwd, 'staged.txt'), 'staged-only\n');
  git('add', 'staged.txt');
  const stagedDefault = collectValidatedDiff(undefined, { git, isWorktreeClean });
  assert.equal(stagedDefault.ok, true);
  assert.match(stagedDefault.diff, /\+staged-only/);
  assert.doesNotMatch(stagedDefault.diff, /\+feature-change/);

  const stagedCommit = collectValidatedDiff(undefined, { commit: true, git, isWorktreeClean });
  assert.equal(stagedCommit.ok, true);
  assert.match(stagedCommit.diff, /\+staged-only/);

  // 8. When neither origin/main nor main exists, default fallback degrades to staged-only (empty -> empty diff; staged -> staged diff).
  git('branch', '-D', 'main');
  const stagedNoMain = collectValidatedDiff(undefined, { git, isWorktreeClean });
  assert.equal(stagedNoMain.ok, true);
  assert.match(stagedNoMain.diff, /\+staged-only/);

  git('reset', '-q', '--', 'staged.txt');
  fs.unlinkSync(path.join(cwd, 'staged.txt'));
  assert.deepEqual(
    collectValidatedDiff(undefined, { git, isWorktreeClean }),
    { ok: false, reason: 'empty diff' },
  );

  // 9. Explicit missing single --fallback-base reports git diff failed.
  assert.deepEqual(
    collectValidatedDiff(undefined, { fallbackBase: 'nonexistent-ref', git, isWorktreeClean }),
    { ok: false, reason: 'git diff failed' },
  );
});

test('--affected runs scripts/test-affected.mjs and never satisfies full-suite npm test check-only criteria', async () => {
  const seenChecks = [];
  let recordedTests = null;
  const status = await preflight(
    { issue: '1141', affected: true, base: 'origin/main' },
    {
      captureScope: () => ({ ok: true, diff: 'tested patch' }),
      check(args) {
        seenChecks.push(args);
        return 0;
      },
      assessChange: async (_issue, _base, tests) => {
        recordedTests = tests;
        return { verdict: 'pass', criteria: [] };
      },
      log: () => {},
      warn: () => {},
    },
  );
  assert.equal(status, 0);
  assert.ok(seenChecks.some((args) => args[0] === 'scripts/test-affected.mjs' && args[1] === '--base' && args[2] === 'origin/main'));
  assert.ok(!seenChecks.some((args) => args.length === 1 && args[0] === '--test'));
  assert.ok(recordedTests.includes('affected tests passed'));
  assert.ok(!recordedTests.includes('tests (includes docs-sync) passed'));

  const commitChecks = [];
  const commitStatus = await preflight(
    { issue: '1141', affected: true, commit: true },
    {
      captureScope: () => ({ ok: true, diff: 'tested patch' }),
      check(args) {
        commitChecks.push(args);
        return 0;
      },
      assessChange: async () => ({ verdict: 'pass', criteria: [] }),
      log: () => {},
      warn: () => {},
      commitStaged: () => 0,
    },
  );
  assert.equal(commitStatus, 0);
  assert.ok(commitChecks.some((args) => args[0] === 'scripts/test-affected.mjs' && args[1] === '--base' && args[2] === 'HEAD'));

  let sentQuestions = null;
  const evalRes = await evaluate({
    ...sample,
    tests: ['lint passed', 'typecheck passed', 'man:check passed', 'api:check (types) passed', 'api:check (docs) passed', 'trust:check passed', 'affected tests passed'],
    body: '## Acceptance Criteria\n- [ ] Run `npm test`.',
    fetchImpl: async (_url, init) => {
      sentQuestions = Object.keys(JSON.parse(init.body).questions);
      return Response.json({ answers: { ac1: { type: 'noul', noul: 0.9 } }, usage: { input_tokens: 10, output_tokens: 2 } });
    },
  });
  assert.deepEqual(sentQuestions, ['ac1']);
  assert.equal(evalRes.verdict, 'incomplete');
  assert.ok(formatPrEvidence(evalRes).includes('- [ ] Run `npm test`. (unverified)'));
  const mixed = await evaluate({
    ...sample,
    tests: recordedTests,
    body: '## Acceptance Criteria\n- [ ] Add coverage and run npm run test.\n- [ ] Run npm run test:affected.',
    fetchImpl: async () => Response.json(reply(0.99, 0.99)),
  });
  const evidence = formatPrEvidence(mixed);
  assert.ok(evidence.includes('- [ ] Add coverage and run npm run test. (unverified)'));
  assert.ok(evidence.includes('- [x] Run npm run test:affected.'));
});

test('--affected rejects a changed diff before assessment, evidence output or commit', async () => {
  for (const commit of [false, true]) {
    let diff = commit ? 'original staged patch' : 'branch patch';
    const warnings = [];
    const status = await preflight({ issue: '1141', affected: true, commit, evidenceOut: 'unused' }, {
      captureScope: () => ({ ok: true, diff }),
      resolveAffectedArgs: () => ['scripts/test-affected.mjs', '--base', commit ? 'HEAD' : 'main...HEAD'],
      check(args) {
        if (args[0] === 'scripts/test-affected.mjs') diff = 'new staged patch';
        return 0;
      },
      assessChange: () => assert.fail('must not assess the new patch'),
      writeOutput: () => assert.fail('must not publish stale evidence'),
      commitStaged: () => assert.fail('must not commit untested changes'),
      warn: message => warnings.push(message),
    });
    assert.equal(status, 1);
    assert.match(warnings[0], /Review scope changed/);
  }
});

test('--affected --commit rejects unavailable snapshots and changes during assessment or output', async () => {
  for (const phase of ['initial', 'assessment', 'capture failure', 'output', 'stable']) {
    const failure = { ok: false, reason: 'test worktree differs from review scope' };
    let snapshot = phase === 'initial' ? failure : { ok: true, diff: 'staged patch' };
    const changed = { ok: true, diff: 'untested patch' };
    const events = [];
    const warnings = [];
    const status = await preflight({ issue: '1141', affected: true, commit: true, evidenceOut: 'unused' }, {
      captureScope: () => snapshot,
      check: () => 0,
      async assessChange(_issue, _base, _checks, { testedDiff }) {
        events.push('assess');
        assert.equal(testedDiff.diff, 'staged patch');
        if (phase === 'assessment') snapshot = changed;
        if (phase === 'capture failure') snapshot = failure;
        return { verdict: 'pass', criteria: [] };
      },
      writeOutput() {
        events.push('output');
        if (phase === 'output') snapshot = changed;
      },
      log() {},
      warn: message => warnings.push(message),
      commitStaged() { events.push('commit'); return 0; },
    });
    assert.equal(status, phase === 'stable' ? 0 : 1, phase);
    assert.equal(warnings.length, phase === 'stable' ? 0 : 1, phase);
    const expected = phase === 'initial' ? [] : ['assess'];
    if (phase === 'output' || phase === 'stable') expected.push('output');
    if (phase === 'stable') expected.push('commit');
    assert.deepEqual(events, expected, phase);
  }
});

test('--affected cannot certify equivalent full-suite commands or aliases', async () => {
  for (const command of [
    'node --test', 'npm t', 'npm --silent test', 'npm run --silent test', 'npm tst', 'node ./scripts/run-tests.mjs',
    'npm --silent "test"', 'npm --prefix "./my project" test', "npm --prefix './one and two' run test", 'npm.cmd --prefix="C:\\my project" test',
    '**npm test**', 'npm --prefix . test', 'npm.cmd test', 'npm.exe --prefix ./repo run test', 'node.exe --test',
    'npm run test:affected -- --all', 'node scripts/test-affected.mjs --all', '[npm test](docs/ci.md)',
  ]) {
    const result = await evaluate({
      ...sample,
      tests: ['affected tests passed'],
      body: `## Acceptance Criteria\n- [ ] Run ${command}.\n- [ ] Run npm run test:unit.`,
      fetchImpl: async () => Response.json(reply(0.99, 0.99)),
    });
    assert.equal(result.verdict, 'incomplete', command);
    const evidence = formatPrEvidence(result);
    assert.ok(evidence.includes(`- [ ] Run ${command}. (unverified)`), command);
    assert.ok(evidence.includes('- [x] Run npm run test:unit.'));
  }
});

test('--affected distinguishes full-suite prose from a regression test after a lint command', async () => {
  const result = await evaluate({
    ...sample,
    tests: ['lint passed', 'affected tests passed'],
    body: '## Acceptance Criteria\n- [ ] All tests pass.\n- [ ] Run npm run lint and add a regression test.',
    fetchImpl: async () => Response.json(reply(0.99, 0.99)),
  });
  assert.equal(result.verdict, 'incomplete');
  const evidence = formatPrEvidence(result);
  assert.ok(evidence.includes('- [ ] All tests pass. (unverified)'));
  assert.ok(evidence.includes('- [x] Run npm run lint and add a regression test.'));
});

test('--affected keeps punctuation after npm test distinct from script names and preserves blocking scores', async () => {
  const warnings = [];
  let evidence;
  const status = await preflight({ issue: '1141', commit: true, affected: true, formatPrEvidence: true }, {
    captureScope: () => ({ ok: true, diff: 'tested patch' }),
    check: () => 0,
    assessChange: (_issue, _base, tests) => evaluate({
      ...sample, tests,
      body: '## Acceptance Criteria\n- [ ] Run npm test: all tests must pass.\n- [ ] Add coverage and run npm test.',
      fetchImpl: async () => Response.json(reply(0.99, 0.01)),
    }),
    log: (text) => { evidence = text; },
    warn: (text) => warnings.push(text),
    commitStaged: () => assert.fail('missing work must block commit'),
  });
  assert.equal(status, 1);
  assert.ok(evidence.includes('- [ ] Run npm test: all tests must pass. (unverified)'));
  assert.ok(evidence.includes('- [ ] Add coverage and run npm test. (jev: 0.01)'));
  assert.deepEqual(warnings, ['Check issue #1141: ac2', 'Run full preflight for issue #1141: ac1']);
});

test('resolveAffectedTestArgs pins --fallback-base range even with unrelated untracked files and respects staged/mismatch cases', (t) => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ac-affected-scope-'));
  t.after(() => rmTemp(cwd));
  const env = isolatedGitEnv();
  const git = (...args) => execFileSync('git', args, { cwd, env, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });

  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('config', 'core.autocrlf', 'false');
  const emptyHooks = path.join(cwd, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  const commitFile = (name, content, msg) => {
    fs.writeFileSync(path.join(cwd, name), content + '\n');
    git('add', name);
    git('-c', 'core.hooksPath=' + emptyHooks, '-c', 'commit.gpgsign=false',
      '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid', 'commit', '-qm', msg);
    return git('rev-parse', 'HEAD').trim();
  };

  const baseOid = commitFile('base.txt', 'base', 'base');
  git('branch', 'release');
  const headOid = commitFile('feat.txt', 'feat', 'feat');

  // Unrelated untracked file must not suppress --fallback-base release resolution when staged index is empty.
  fs.writeFileSync(path.join(cwd, 'notes.txt'), 'untracked\n');
  assert.deepEqual(
    resolveAffectedTestArgs({ base: undefined, commit: false, fallbackBase: 'release' }, git),
    ['scripts/test-affected.mjs', '--base', `${baseOid}...${headOid}`],
  );

  // Staged diff takes precedence over fallbackBase.
  fs.writeFileSync(path.join(cwd, 'staged.txt'), 'staged\n');
  git('add', 'staged.txt');
  assert.deepEqual(
    resolveAffectedTestArgs({ base: undefined, commit: false, fallbackBase: 'release' }, git),
    ['scripts/test-affected.mjs', '--base', 'HEAD'],
  );

  // Mismatched fallback range fails safe to --all.
  git('reset', '-q', '--', 'staged.txt');
  assert.deepEqual(
    resolveAffectedTestArgs({ base: undefined, commit: false, fallbackBase: `${baseOid}...${baseOid}` }, git),
    ['scripts/test-affected.mjs', '--all'],
  );

  // Missing fallback branch (status === 'none') with empty staged index fails safe to --all.
  assert.deepEqual(
    resolveAffectedTestArgs({ base: undefined, commit: false, fallbackBase: ['missing-a', 'missing-b'] }, git),
    ['scripts/test-affected.mjs', '--all'],
  );
});
