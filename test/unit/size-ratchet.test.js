import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  BASELINE_FILENAME,
  buildBaseline,
  checkSizeRatchet,
  collectMetrics,
  evaluateRatchet,
  loadBaseline,
  lowerBaseline,
  measureSource,
  serializeBaseline,
} from '../../scripts/lib/size-ratchet.mjs';
import { runSizeRatchetCli } from '../../scripts/size-ratchet.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const LIMITS = { file: 10, function: 5 };

function mkRoot() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-size-559-'));
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'bin'), { recursive: true });
  return root;
}
const lines = (n, prefix = '// l') => Array.from({ length: n }, (_, i) => `${prefix}${i}`).join('\n') + '\n';
const fn = (name, n) => `function ${name}() {\n${lines(n - 2)}}\n`;
function writeBaseline(root, files = {}, functions = {}) {
  fs.writeFileSync(path.join(root, BASELINE_FILENAME), JSON.stringify({ version: 1, files, functions }));
}
const check = (root) => checkSizeRatchet({ root, limits: LIMITS });

test('measureSource counts physical lines for LF, CRLF and no trailing newline', () => {
  assert.equal(measureSource('a\nb\nc\n').lines, 3);
  assert.equal(measureSource('a\r\nb\r\nc').lines, 3);
  assert.equal(measureSource('').lines, 0);
});

test('measureSource finds declarations, methods, arrows, anonymous callbacks', () => {
  const src = [
    'function alpha(a) {',
    '  return a;',
    '}',
    'const beta = async (x) => {',
    '  return x;',
    '};',
    'const gamma = y => {',
    '  return y;',
    '};',
    'class K {',
    '  method() {',
    '    if (x) {',
    '      foo();',
    '    }',
    '  }',
    '}',
    'items.forEach((i) => {',
    '  i();',
    '});',
    'const obj = { a: 1 };',
  ].join('\n');
  const got = Object.fromEntries(measureSource(src).functions.map((f) => [f.name, f.lines]));
  assert.deepEqual(got, { alpha: 3, beta: 3, gamma: 3, method: 5, '<module>>anon': 3 });
});

test('measureSource ignores control blocks, braces in strings/regex/comments, and handles template interpolation', () => {
  const src = [
    'function f() {',
    '  const s = "}{";',
    '  const r = /}{/;',
    '  // } }',
    '  const t = `a ${ { k: 1 }.k } b ${g(() => { return 1; })}`;',
    '  for (const q of z) {',
    '    while (q) {}',
    '  }',
    '}',
    'function after() {}',
  ].join('\n');
  const fns = measureSource(src).functions;
  const byName = Object.fromEntries(fns.map((x) => [x.name, x.lines]));
  assert.equal(byName.f, 9);
  assert.equal(byName.after, 1);
  assert.equal(byName['f>anon'], 1);
});

test('measureSource disambiguates duplicate names and nested functions', () => {
  const src = 'function a() {\n function a() {\n }\n}\nfunction a() {\n}\n';
  const names = measureSource(src).functions.map((f) => f.name).sort();
  assert.deepEqual(names, ['a', 'a#2', 'a#3']);
});

test('collectMetrics scans bin/ and src/ only, skips node_modules and symlinks', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  fs.mkdirSync(path.join(root, 'src', 'node_modules'), { recursive: true });
  fs.mkdirSync(path.join(root, 'test'), { recursive: true });
  fs.writeFileSync(path.join(root, 'src', 'a.js'), lines(3));
  fs.writeFileSync(path.join(root, 'src', 'b.mjs'), lines(2));
  fs.writeFileSync(path.join(root, 'bin', 'c.js'), lines(1));
  fs.writeFileSync(path.join(root, 'src', 'node_modules', 'x.js'), lines(50));
  fs.writeFileSync(path.join(root, 'test', 't.js'), lines(50));
  fs.writeFileSync(path.join(root, 'src', 'notes.txt'), lines(50));
  try {
    fs.symlinkSync(path.join(root, 'test', 't.js'), path.join(root, 'src', 'link.js'));
  } catch { /* symlinks unavailable (Windows without privilege) */ }
  assert.deepEqual([...collectMetrics(root).keys()], ['bin/c.js', 'src/a.js', 'src/b.mjs']);
});

test('growing a baselined file fails with an actionable message', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(root, 'src', 'big.js'), lines(13));
  writeBaseline(root, { 'src/big.js': 12 });
  const res = check(root);
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /src\/big\.js: file grew to 13 lines, above its baseline of 12.*never raise the baseline/);
});

test('shrinking a baselined file passes; significant shrink warns, tiny shrink is silent', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(root, 'src', 'big.js'), lines(11));
  writeBaseline(root, { 'src/big.js': 12 });
  let res = check(root);
  assert.equal(res.ok, true);
  assert.deepEqual(res.warnings, []);

  fs.writeFileSync(path.join(root, 'src', 'big.js'), lines(100));
  writeBaseline(root, { 'src/big.js': 200 });
  res = check(root);
  assert.equal(res.ok, true);
  assert.match(res.warnings.join('\n'), /shrank from 200 to 100.*lint:size:update/);
});

test('baselined file at or under the cap warns that the entry can go; missing file warns stale', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(root, 'src', 'ok.js'), lines(4));
  writeBaseline(root, { 'src/ok.js': 12, 'src/gone.js': 30 });
  const res = check(root);
  assert.equal(res.ok, true);
  assert.match(res.warnings.join('\n'), /src\/ok\.js: file is now 4 lines, within the 10-line cap/);
  assert.match(res.warnings.join('\n'), /src\/gone\.js: baselined file no longer exists/);
});

test('a brand-new oversized file fails with a clear message; an exactly-at-cap file passes', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  writeBaseline(root);
  fs.writeFileSync(path.join(root, 'src', 'atcap.js'), lines(10));
  assert.equal(check(root).ok, true);
  fs.writeFileSync(path.join(root, 'bin', 'new.js'), lines(11));
  const res = check(root);
  assert.equal(res.ok, false);
  assert.match(res.errors.join('\n'), /bin\/new\.js: new file is 11 lines, over the 10-line cap\. Split it into smaller modules\. Do not add it to \.size-ratchet\.json/);
});

test('function ratchet: growth fails, shrink passes, new oversized function fails', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  fs.writeFileSync(path.join(root, 'src', 'f.js'), fn('grown', 9) + fn('shrunk', 7) + fn('fresh', 8));
  writeBaseline(root, { 'src/f.js': 24 }, { 'src/f.js::grown': 8, 'src/f.js::shrunk': 9 });
  const res = check(root);
  assert.equal(res.ok, false);
  const msg = res.errors.join('\n');
  assert.match(msg, /src\/f\.js::grown: function grew to 9 lines, above its baseline of 8/);
  assert.match(msg, /src\/f\.js::fresh: new function is 8 lines, over the 5-line cap/);
  assert.doesNotMatch(msg, /shrunk/);
});

test('missing or malformed baseline is an error', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  assert.match(check(root).errors[0], /\.size-ratchet\.json is missing.*lint:size:init/);
  for (const bad of ['{', '{"version":2,"files":{},"functions":{}}', '{"version":1,"files":{"a":"x"},"functions":{}}', '{"version":1,"files":{"a":0},"functions":{}}', '[]', '{"version":1,"files":{"lib/a.js":5},"functions":{}}', '{"version":1,"files":{},"functions":{"src/a.js":5}}', '{"version":1,"files":{"src/a.js::f":5},"functions":{}}']) {
    fs.writeFileSync(path.join(root, BASELINE_FILENAME), bad);
    const res = check(root);
    assert.equal(res.ok, false, bad);
    assert.match(res.errors[0], /size-ratchet: .*size-ratchet\.json/);
  }
});

test('lowerBaseline only shrinks or removes entries and never adds', () => {
  const metrics = new Map([
    ['src/a.js', { lines: 50, functions: [{ name: 'f', lines: 30 }, { name: 'g', lines: 6 }, { name: 'h', lines: 5 }] }],
    ['src/b.js', { lines: 5, functions: [] }],
    ['src/new.js', { lines: 99, functions: [] }],
  ]);
  const base = {
    version: 1,
    files: { 'src/a.js': 60, 'src/b.js': 40, 'src/gone.js': 20 },
    functions: { 'src/a.js::f': 20, 'src/a.js::g': 9, 'src/a.js::h': 7 },
  };
  const out = lowerBaseline(metrics, base, LIMITS);
  assert.deepEqual(out.files, { 'src/a.js': 50 });
  assert.deepEqual(out.functions, { 'src/a.js::f': 20, 'src/a.js::g': 6 });
});

test('buildBaseline records only entries over the caps; serialize is sorted and round-trips', () => {
  const metrics = new Map([
    ['src/z.js', { lines: 11, functions: [{ name: 'big', lines: 6 }, { name: 'ok', lines: 5 }] }],
    ['src/a.js', { lines: 10, functions: [] }],
  ]);
  const b = buildBaseline(metrics, LIMITS);
  assert.deepEqual(b, { version: 1, files: { 'src/z.js': 11 }, functions: { 'src/z.js::big': 6 } });
  assert.deepEqual(JSON.parse(serializeBaseline(b)), b);
  assert.deepEqual(evaluateRatchet(metrics, b, LIMITS).errors, []);
});

test('size-ratchet CLI: --init, refuses overwrite, --update lowers, bad args exit 2', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  const sink = { log() {}, error() {} };
  fs.writeFileSync(path.join(root, 'src', 'one.js'), lines(1001));
  assert.equal(runSizeRatchetCli([], root, sink), 2);
  assert.equal(runSizeRatchetCli(['--update'], root, sink), 1);
  assert.equal(runSizeRatchetCli(['--init'], root, sink), 0);
  assert.equal(runSizeRatchetCli(['--init'], root, sink), 1);
  const p = path.join(root, BASELINE_FILENAME);
  assert.deepEqual(loadBaseline(p).baseline.files, { 'src/one.js': 1001 });
  fs.writeFileSync(path.join(root, 'src', 'one.js'), lines(900));
  assert.equal(runSizeRatchetCli(['--update'], root, sink), 0);
  assert.deepEqual(loadBaseline(p).baseline.files, {});
  assert.equal(fs.readdirSync(root).some((n) => n.endsWith('.tmp')), false);
});

test('size-ratchet CLI: --update clears file and function warnings for LF and CRLF', (t) => {
  const root = mkRoot();
  t.after(() => rmTemp(root));
  const source = lines(610) + fn('large', 201) + fn('small', 190);
  for (const eol of ['\n', '\r\n']) {
    fs.writeFileSync(path.join(root, 'src', 'one.js'), source.replaceAll('\n', eol));
    writeBaseline(root, { 'src/one.js': 1200 }, { 'src/one.js::large': 240, 'src/one.js::small': 203 });
    assert.equal(checkSizeRatchet({ root }).warnings.length, 3);
    assert.equal(runSizeRatchetCli(['--update'], root, { log() {}, error() {} }), 0);
    const { baseline } = loadBaseline(path.join(root, BASELINE_FILENAME));
    assert.deepEqual(baseline.files, { 'src/one.js': 1001 });
    assert.deepEqual(baseline.functions, { 'src/one.js::large': 201 });
    const result = checkSizeRatchet({ root });
    assert.deepEqual(result.errors, []);
    assert.deepEqual(result.warnings, []);
  }
});

test('repository passes its own committed ratchet', () => {
  const res = checkSizeRatchet({ root: REPO_ROOT });
  assert.deepEqual(res.errors, []);
});

test('measureSource names functions with non-ASCII identifiers', () => {
  const names = measureSource('const café = () => {\n  return 1;\n};\nfunction naïve() {\n}\n').functions.map((f) => f.name).sort();
  assert.deepEqual(names, ['café', 'naïve']);
});

test('tokenizeJs stops a number literal before a non-ASCII property access', async () => {
  const { tokenizeJs } = await import('../../scripts/lib/js-tokenize.mjs');
  const values = tokenizeJs('1..π.toString()').map((t) => t.value);
  assert.deepEqual(values.slice(0, 5), ['1.', '.', 'π', '.', 'toString']);
});

test('tokenizeJs keeps property access separate from BigInt and radix literals', async () => {
  const { tokenizeJs } = await import('../../scripts/lib/js-tokenize.mjs');
  for (const [src, num] of [['1n.toString()', '1n'], ['0x10.toString()', '0x10']]) {
    const values = tokenizeJs(src).map((t) => t.value);
    assert.deepEqual(values.slice(0, 3), [num, '.', 'toString'], src);
  }
});
