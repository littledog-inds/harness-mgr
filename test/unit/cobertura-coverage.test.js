import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { parseCliArgs, parseLcovReport } from '../../scripts/check-coverage.mjs';
import { formatCobertura, writeCoberturaReport } from '../../scripts/lib/cobertura.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

/** Minimal well-formedness check: every tag closes in order and attributes are quoted and escaped. */
function assertWellFormed(xml) {
  assert.ok(xml.startsWith('<?xml version="1.0" encoding="UTF-8"?>\n'));
  const body = xml.replace(/<\?xml[^>]*\?>|<!DOCTYPE[^>]*>/g, '');
  const tagRe = /<(\/?)([A-Za-z][\w-]*)((?:\s+[\w-]+="(?:[^"<>&]|&(?:amp|lt|gt|quot|apos|#\d+);)*")*)\s*(\/?)>/g;
  const stack = [];
  for (const [, closing, name, , selfClosing] of body.matchAll(tagRe)) {
    if (closing) assert.equal(stack.pop(), name, `unbalanced </${name}>`);
    else if (!selfClosing) stack.push(name);
  }
  assert.deepEqual(stack, []);
  assert.doesNotMatch(body.replace(tagRe, '').replace(/<source>|<\/source>/g, ''), /[<>]/, 'stray markup');
}

function withRepo(files, fn) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cobertura-'));
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(root, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    return fn(root);
  } finally {
    rmTemp(root);
  }
}

const LCOV = [
  'SF:src/a.js',
  'DA:1,3',
  'DA:2,0',
  'DA:3,1',
  'DA:4,1',
  'LF:4',
  'LH:3',
  'BRF:2',
  'BRH:1',
  'end_of_record',
  'SF:bin/cli.js',
  'DA:1,1',
  'LF:1',
  'LH:1',
  'end_of_record',
  'SF:test/ignored.test.js',
  'DA:1,1',
  'end_of_record',
].join('\n');

const FIXTURE = {
  'src/a.js': 'a\nb\nc\nd\n',
  'bin/cli.js': 'x\n',
  'src/sub/unloaded.js': 'one\n\nthree\n',
};

const classBlock = (xml, filename) => {
  const m = xml.match(new RegExp(`<class [^>]*filename="${filename}"[^>]*>[\\s\\S]*?</class>`));
  assert.ok(m, `class for ${filename}`);
  return m[0];
};
const lineHits = (block) => [...block.matchAll(/<line number="(\d+)" hits="(\d+)"\/>/g)].map((m) => [Number(m[1]), Number(m[2])]);

test('#493: Cobertura XML carries accurate filenames, hit counts, and line rates', () => {
  withRepo(FIXTURE, (root) => {
    const xml = formatCobertura(parseLcovReport(LCOV, root), { timestamp: 1700000000000 });
    assertWellFormed(xml);

    const a = classBlock(xml, 'src/a.js');
    assert.match(a, /name="a\.js"/);
    assert.match(a, /line-rate="0\.7500" branch-rate="0\.5000"/);
    assert.deepEqual(lineHits(a), [[1, 3], [2, 0], [3, 1], [4, 1]]);
    assert.deepEqual(lineHits(classBlock(xml, 'bin/cli.js')), [[1, 1]]);
    assert.doesNotMatch(xml, /ignored\.test\.js/);

    // 4 hit of 7 valid lines: a.js 3/4, cli.js 1/1, unloaded.js 0/2.
    assert.match(xml, /<coverage line-rate="0\.5714" branch-rate="[\d.]+" lines-covered="4" lines-valid="7"/);
    assert.match(xml, /timestamp="1700000000000"/);
    assert.match(xml, /<sources>\s*<source>\.<\/source>\s*<\/sources>/);
    for (const name of ['bin', 'src', 'src/sub']) assert.match(xml, new RegExp(`<package name="${name}" line-rate=`));
  });
});

test('#493: files never imported by the tests are listed with zero hits on non-blank lines', () => {
  withRepo(FIXTURE, (root) => {
    const xml = formatCobertura(parseLcovReport(LCOV, root));
    const block = classBlock(xml, 'src/sub/unloaded.js');
    assert.match(block, /line-rate="0\.0000"/);
    assert.deepEqual(lineHits(block), [[1, 0], [3, 0]]);
  });
});

test('#493: hits from duplicate LCOV records for one file are summed', () => {
  withRepo({ 'src/a.js': 'a\nb\n' }, (root) => {
    const lcov = 'SF:src/a.js\nDA:1,1\nDA:2,0\nend_of_record\nSF:src/a.js\nDA:1,2\nDA:2,5\nend_of_record\n';
    const xml = formatCobertura(parseLcovReport(lcov, root));
    assert.deepEqual(lineHits(classBlock(xml, 'src/a.js')), [[1, 3], [2, 5]]);
  });
});

test('#493: XML special characters in file names are escaped', () => {
  // In memory: Windows cannot create a file whose name contains a quote.
  const file = { file: 'src/a&"b\'<c>.js', lineHits: [[1, 0]], branchesFound: 0, branchesHit: 0 };
  const xml = formatCobertura({ files: [file] });
  assertWellFormed(xml);
  assert.match(xml, /filename="src\/a&amp;&quot;b&apos;&lt;c&gt;\.js"/);
});

test('#493: whitespace in file names survives XML attribute normalization', () => {
  const file = { file: 'src/a\tb\r\nc.js', lineHits: [[1, 0]], branchesFound: 0, branchesHit: 0 };
  assert.match(formatCobertura({ files: [file] }), /filename="src\/a&#9;b&#13;&#10;c\.js"/);
});

test('#493: a file name that XML 1.0 cannot represent is left out and reported', () => {
  const entry = (file) => ({ file, lineHits: [[1, 1]], branchesFound: 0, branchesHit: 0 });
  const skipped = [];
  const xml = formatCobertura(
    { files: [entry('src/ok.js'), entry('src/v\x0Btab.js'), entry('src/lone\uD800.js')] },
    { onSkip: (file) => skipped.push(file) }
  );
  assertWellFormed(xml);
  assert.deepEqual(skipped, ['src/v\x0Btab.js', 'src/lone\uD800.js']);
  assert.match(xml, /lines-covered="1" lines-valid="1"/);
  assert.equal(xml.match(/<class /g).length, 1);
});

test('#493: a report without per-line data cannot be serialized', () => {
  const report = { files: [{ file: 'src/a.js', linesFound: 1, linesHit: 1, branchesFound: 0, branchesHit: 0 }] };
  assert.throws(() => formatCobertura(report), /per-line/);
});

test('#493: writeCoberturaReport creates parent directories and writes mode 0600', () => {
  withRepo(FIXTURE, (root) => {
    const dest = path.join(root, 'coverage', 'nested', 'cobertura.xml');
    writeCoberturaReport(dest, parseLcovReport(LCOV, root));
    assertWellFormed(fs.readFileSync(dest, 'utf8'));
    if (process.platform !== 'win32') assert.equal(fs.statSync(dest).mode & 0o777, 0o600);
    assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['cobertura.xml'], 'no temp file left');
  });
});

test('#493: --cobertura parses in both forms and rejects a missing path', () => {
  assert.equal(parseCliArgs([]).cobertura, null);
  assert.equal(parseCliArgs(['--cobertura', 'coverage/cobertura.xml']).cobertura, 'coverage/cobertura.xml');
  assert.equal(parseCliArgs(['--cobertura=out.xml']).cobertura, 'out.xml');
  for (const argv of [['--cobertura'], ['--cobertura='], ['--cobertura', '--no-fail']]) {
    assert.throws(() => parseCliArgs(argv), /--cobertura requires a file path/, argv.join(' '));
  }
});

test('#493: coverage/ is git-ignored', () => {
  assert.match(read('.gitignore'), /^coverage\/$/m);
});

/** One top-level job block of ci.yml. */
function jobBlock(id) {
  const yml = read('.github', 'workflows', 'ci.yml');
  const start = yml.indexOf(`\n  ${id}:\n`);
  assert.notEqual(start, -1, `ci.yml must define job ${id}`);
  const next = yml.slice(start + 1).search(/\n {2}[a-z0-9-]+:\n/);
  return next === -1 ? yml.slice(start) : yml.slice(start, start + 1 + next);
}

const FORK_GUARD = "github.event_name != 'pull_request' || github.event.pull_request.head.repo.full_name == github.repository";

test('#493, #1087: the single ubuntu test job checks the merge commit and produces Cobertura XML without a duplicate coverage-report job', () => {
  const yml = read('.github', 'workflows', 'ci.yml');
  assert.equal(yml.includes('\n  coverage-report:\n'), false, 'redundant coverage-report job must be removed');
  const block = jobBlock('test');
  assert.doesNotMatch(block, /^\s+ref:/m, 'test job must check out the default merge/event commit');
  assert.ok(block.includes('\n    needs: changes\n'));
  assert.ok(block.includes('runs-on: ubuntu-latest'));
  assert.match(block, /NODE_VERSION: '(?:22|24|26)'/);
  assert.ok(block.includes('persist-credentials: false'));
  assert.ok(
    block.includes(`if: runner.os == 'Linux' && github.event_name != 'merge_group' && (${FORK_GUARD})\n`),
    'Cobertura generation runs on Linux only and skips merge_group and fork PRs'
  );
  assert.ok(block.includes('npm run test:coverage -- --cobertura coverage/cobertura.xml'));
  assert.ok(block.includes('run: npm run test:coverage\n'));
  // The XML is written before the threshold gate, so keep it when the gate fails (and skip when not generated).
  // continue-on-error ensures an artifact-service outage never blocks CI Gate.
  assert.match(block, /- name: Save Cobertura report\n {8}if: \$\{\{ !cancelled\(\) && steps\.coverage-cobertura\.outcome != 'skipped' \}\}\n {8}continue-on-error: true\n/);
  assert.ok(block.includes('path: coverage/cobertura.xml'));
  assert.doesNotMatch(block, /\n +code-quality:/, 'the job that runs PR code gets no write scope');
});

test('#493, #1087: coverage-upload consumes test artifact with code-quality: write and a fork guard', () => {
  const block = jobBlock('coverage-upload');
  assert.match(block, /\n {4}needs: test\n/);
  assert.ok(
    block.includes(`\n    if: \${{ !cancelled() && needs.test.result != 'skipped' && github.event_name != 'merge_group' && (${FORK_GUARD}) }}\n`),
    'job is fork-guarded and skipped when test is skipped'
  );
  assert.match(block, /\n {4}permissions:\n {6}contents: read\n {6}code-quality: write\n/);
  assert.match(block, /uses: actions\/upload-code-coverage@[0-9a-f]{40} # v1\n/);
  assert.ok(block.includes("if: steps.download.outcome == 'success'\n"), 'no upload without the report');
  for (const line of ['file: coverage/cobertura.xml', 'language: JavaScript', 'label: code-coverage/node-test']) {
    assert.ok(block.includes(line), line);
  }
  assert.match(block, /id: download\n(?: {8}.*\n)*? {8}continue-on-error: true\n/);
  assert.doesNotMatch(block, /run:/, 'no repository code runs with code-quality: write');
});

test('#520: a swallowed upload error and the Code Quality prerequisite are documented', () => {
  assert.match(jobBlock('coverage-upload'), /\n {10}fail-on-error: false\n/);
  const section = read('docs', 'ci.md').split('\n## Code coverage upload\n')[1].split('\n## ')[0];
  assert.match(section, /Settings > Code quality/);
  assert.match(section, /paid product/);
  assert.match(section, /HTTP 403/);
  assert.match(section, /green `coverage-upload` job does not prove/);
});

test('#493: coverage publishing is not part of the required CI gate', () => {
  assert.doesNotMatch(jobBlock('ci-gate'), /coverage-(upload|report)|COVERAGE_/);
});
