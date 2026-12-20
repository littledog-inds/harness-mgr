import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';

import {
  MUTATION_TARGETS,
  applyMutant,
  formatMutationMarkdown,
  generateMutants,
  parseMutationArgs,
  resolveAnchorBounds,
  selectMutants,
  summarizeMutationResults,
} from '../../scripts/lib/mutation-core.mjs';
import { createSandbox, mutationTestArgs, resolveSafeSandboxTargetPath, writeMutantReplacingTarget } from '../../scripts/run-mutation.mjs';
import { DEFAULT_MODULE_FLOORS } from '../../scripts/check-coverage.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8').replace(/\r\n/g, '\n');

test('#656: weekly mutation workflow is scheduled weekly with pinned SHAs and read-only permissions', () => {
  const workflow = read('.github', 'workflows', 'weekly-mutation.yml');
  const flat = workflow.replace(/\s+/g, ' ');
  assert.match(flat, /schedule: - cron: '[^']+\s+0'/);
  assert.ok(flat.includes('workflow_dispatch:'));
  assert.ok(flat.includes('permissions: contents: read'));
  assert.doesNotMatch(workflow, /pull_request|: write|secrets\.|continue-on-error/);

  const uses = [...workflow.matchAll(/uses:\s*(\S+)/g)].map((m) => m[1]);
  assert.ok(uses.length >= 4);
  for (const ref of uses) {
    assert.match(ref, /@[0-9a-f]{40}$/, `${ref} must be SHA-pinned`);
  }
  assert.match(flat, /actions\/checkout@\S+ # v\S+ with: persist-credentials: false/);
  assert.ok(workflow.includes('npm run test:mutation'));
  assert.ok(workflow.includes('os: [ubuntu-latest, macos-latest, windows-latest]'));
});

test('#656: MUTATION_TARGETS covers fs-safe, file-lock, TOML/JSONC parsers, and backup restore with valid files and tests', () => {
  const targetFiles = new Set(MUTATION_TARGETS.map((t) => t.file));
  for (const required of [
    'src/fs-safe.js',
    'src/file-lock.js',
    'src/parsers/jsonc.js',
    'src/parsers/toml.js',
    'src/doctor/toml.js',
    'src/backup-restore-path.js',
    'src/backup-restore-io.js',
    'src/backup/restore-plan.js',
    'src/backup/restore.js',
  ]) {
    assert.ok(targetFiles.has(required), `MUTATION_TARGETS must cover ${required}`);
  }

  for (const target of MUTATION_TARGETS) {
    const absFile = path.join(REPO_ROOT, target.file);
    assert.ok(fs.existsSync(absFile), `target file must exist: ${target.file}`);
    assert.ok(target.tests.length > 0, `target ${target.id} must declare tests`);
    for (const relTest of target.tests) {
      assert.ok(fs.existsSync(path.join(REPO_ROOT, relTest)), `target test must exist: ${relTest}`);
    }
    if (target.suites) {
      const flag = mutationTestArgs(target).find((arg) => arg.startsWith('--test-name-pattern='));
      assert.ok(flag, target.id);
      const pattern = new RegExp(flag.slice('--test-name-pattern='.length));
      const selected = target.tests.flatMap((file) =>
        [...read(file).matchAll(/^describe\('([^']+)'/gm)].map((m) => m[1]).filter((name) => pattern.test(name))
      );
      assert.deepEqual(selected.sort(), [...target.suites].sort(), target.id);
    }
    const src = fs.readFileSync(absFile, 'utf8');
    const mutants = generateMutants(src, {
      startAnchor: target.startAnchor,
      endAnchor: target.endAnchor,
      maxMutants: 10,
    });
    assert.ok(mutants.length > 0, `target ${target.id} must generate at least 1 mutant`);
    if (target.id === 'toml-scan') {
      const start = src.indexOf('export function advanceTomlMultilineState(');
      const end = src.indexOf('\n}', start);
      assert.ok(start >= 0 && end > start);
      assert.ok(mutants.every((m) => m.start >= start && m.end <= end), 'only mutate the multiline scanner');
    }
  }

  const pkg = JSON.parse(read('package.json'));
  assert.equal(pkg.scripts['test:mutation'], 'node ./scripts/run-mutation.mjs');
  assert.deepEqual(pkg.dependencies ?? {}, {});
});

test('#264: the file-lock sandbox includes the coverage helper used by the atomic durability suite', (t) => {
  const target = MUTATION_TARGETS.find(({ id }) => id === 'file-lock');
  const dir = createSandbox(REPO_ROOT, target.tests);
  t.after(() => rmTemp(dir));
  const suite = path.join(dir, 'test/sync/atomic-durability.test.js');
  const helper = path.resolve(path.dirname(suite), '../../scripts/lib/v8-coverage-env.mjs');
  assert.ok(fs.existsSync(suite));
  assert.deepEqual(fs.readFileSync(helper), fs.readFileSync(path.join(REPO_ROOT, 'scripts/lib/v8-coverage-env.mjs')));
});

test('#656: generateMutants skips comments, strings, templates, and regexes while mutating code operators accurately', () => {
  const sample = [
    '// a === b && true',
    '/* x <= y || false */',
    'const s = "a === b && true";',
    'const t = `x > y ${a === 1}`;',
    'const re = /a<=b/;',
    'const obj = { true: 1 };',
    'const p = obj.true;',
    'const fn = (a, b) => a === b && a < 10 || false;',
    'const ok = a >= 0 ? true : false;',
  ].join('\n');

  const mutants = generateMutants(sample);
  // None of lines 1..7 should be mutated.
  for (const m of mutants) {
    assert.ok(m.line >= 8, `unexpected mutant inside comment/literal/property on line ${m.line}: ${m.original}`);
    const mutated = applyMutant(sample, m);
    assert.notEqual(mutated, sample);
    assert.equal(sample.slice(m.start, m.end), m.original);
  }
  const ops = new Set(mutants.map((m) => m.operator));
  assert.ok(ops.has('equality'));
  assert.ok(ops.has('logical'));
  assert.ok(ops.has('relational'));
  assert.ok(ops.has('boolean'));
  // Ternary operands (`a >= 0 ? true : false`) must mutate BOTH `true` and `false` (not skip `true` before `:`),
  // while object literal keys (`{ true: 1, false: 2 }`) are still skipped.
  const ternaryBoolMutants = mutants.filter((m) => m.line === 9 && m.operator === 'boolean');
  const line9Start = sample.lastIndexOf('\n') + 1;
  assert.deepEqual(
    ternaryBoolMutants.map((m) => ({ original: m.original, replacement: m.replacement, offsetInLine: m.start - line9Start })),
    [
      { original: 'true', replacement: 'false', offsetInLine: 'const ok = a >= 0 ? '.length },
      { original: 'false', replacement: 'true', offsetInLine: 'const ok = a >= 0 ? true : '.length },
    ]
  );
  const objKeyMutants = generateMutants('const obj = { true: 1, false: 2 };');
  assert.deepEqual(objKeyMutants, []);

  // Template literals with `}` inside interpolated strings or nested templates must be skipped whole
  // without mutating `true` in template text or losing real operators on the following line.
  const nestedTplSrc = [
    'const msg = `prefix ${flag ? "}" : `inner ${true} }`} true suffix`;',
    'const after = a === b;',
  ].join('\n');
  const nestedTplMutants = generateMutants(nestedTplSrc);
  assert.deepEqual(
    nestedTplMutants.map((m) => ({ line: m.line, operator: m.operator, original: m.original })),
    [{ line: 2, operator: 'equality', original: '===' }]
  );

  // Regex literals immediately after logical/comparison operators or control-statement conditions
  // (`if (ok) /true/.test(s)`) must be skipped, and optional member access (`data?.true`) must not mutate.
  const regexAfterLogical = 'const m = ok && /true/.test(s) || /false/.test(s);';
  const regexMutants = generateMutants(regexAfterLogical);
  assert.deepEqual(
    regexMutants.map((m) => ({ operator: m.operator, original: m.original, start: m.start, end: m.end })),
    [
      { operator: 'logical', original: '&&', start: 13, end: 15 },
      { operator: 'logical', original: '||', start: 31, end: 33 },
    ]
  );
  assert.deepEqual(generateMutants('if (ok) /true/.test(value);'), []);
  assert.deepEqual(generateMutants('while (ok) /false/.test(value);'), []);
  assert.deepEqual(generateMutants('const selected = data?.true; const other = data?.false;'), []);

  // Anchor bounds skip default parameter object literals like `opts = {}` and include the full body.
  const defaultParamSrc =
    'function a() { return 1 === 2; }\nexport async function restoreBackupSnapshotAsync(id, opts = {}) { return id === "ok"; }\n';
  const anchored = resolveAnchorBounds(defaultParamSrc, {
    startAnchor: 'export async function restoreBackupSnapshotAsync(',
    endAnchor: 'export async function restoreBackupSnapshotAsync(',
  });
  const anchoredMutants = generateMutants(defaultParamSrc, {
    startAnchor: 'export async function restoreBackupSnapshotAsync(',
    endAnchor: 'export async function restoreBackupSnapshotAsync(',
  });
  assert.ok(anchored.minOffset > 0);
  assert.equal(anchored.maxOffset, defaultParamSrc.trimEnd().length);
  assert.equal(anchoredMutants.length, 1);
  assert.equal(anchoredMutants[0].line, 2);

  // Anchor bounds must ignore braces inside strings, comments, template literals, and regexes so a
  // diagnostic string containing `}` or `{` never truncates or over-extends the mutated function range.
  const braceTrapSrc = [
    'export function targetFn(sep = ")") {',
    '  const err = "unexpected } in input";',
    '  // stray } and { in comment',
    '  const tpl = `value } ${a === 1 ? "{" : "}"}`;',
    '  const re = /}/;',
    '  return sep === ")" && a > 0;',
    '}',
    'export function unrelatedFn() { return 1 === 1; }',
  ].join('\n');
  const braceBounds = resolveAnchorBounds(braceTrapSrc, {
    startAnchor: 'export function targetFn(',
    endAnchor: 'export function targetFn(',
  });
  const targetEnd = braceTrapSrc.indexOf('\nexport function unrelatedFn');
  assert.equal(braceBounds.minOffset, 0);
  assert.equal(braceBounds.maxOffset, targetEnd);
  const braceMutants = generateMutants(braceTrapSrc, {
    startAnchor: 'export function targetFn(',
    endAnchor: 'export function targetFn(',
  });
  assert.ok(braceMutants.some((m) => m.line === 6 && m.original === '&&'), 'must reach code after literal `}` in strings/comments/regexes');
  assert.equal(braceMutants.some((m) => m.line === 8), false, 'must not spill into unrelatedFn after targetFn closes');

  // Keep both ends of the former restore region in scope after the module split.
  for (const [id, signature] of [
    ['backup-restore-plan', 'export function claimRestoreTarget('],
    ['backup-restore', 'export async function restoreBackupSnapshotAsync('],
  ]) {
    const target = MUTATION_TARGETS.find((t) => t.id === id);
    assert.ok(target, id);
    const source = read(target.file);
    const { minOffset, maxOffset } = resolveAnchorBounds(source, { startAnchor: signature, endAnchor: signature });
    assert.ok(generateMutants(source, target).some((m) => m.start >= minOffset && m.end <= maxOffset), signature);
  }

  // Missing configured anchors must throw instead of silently falling back to the whole file.
  assert.throws(() => resolveAnchorBounds(defaultParamSrc, { startAnchor: 'function missing(' }), /startAnchor not found/);
  assert.throws(() => resolveAnchorBounds(defaultParamSrc, { endAnchor: 'function missing(' }), /endAnchor not found/);

  // selectMutants samples deterministically across full array.
  assert.equal(selectMutants(mutants, 3).length, 3);
  assert.equal(selectMutants(mutants, 100).length, mutants.length);
});

test('#656: summarizeMutationResults, formatMutationMarkdown, and parseMutationArgs handle scoring and validation', () => {
  const summary = summarizeMutationResults(
    [
      {
        id: 'toml-scan',
        file: 'src/parsers/toml.js',
        baselineOk: true,
        killed: 8,
        timeout: 1,
        survived: [{ line: 30, operator: 'relational', original: '<', replacement: '<=' }],
        total: 10,
      },
    ],
    { minScore: 80 }
  );
  assert.equal(summary.ok, true);
  assert.equal(summary.scorePct, 90);
  const md = formatMutationMarkdown(summary);
  assert.match(md, /PASS/);
  assert.match(md, /src\/parsers\/toml\.js:30/);

  const failedBaseline = summarizeMutationResults(
    [{ id: 'fs-safe', file: 'src/fs-safe.js', baselineOk: false, killed: 0, timeout: 0, survived: [], total: 5 }],
    { minScore: 0 }
  );
  assert.equal(failedBaseline.ok, false);

  const failedRunner = summarizeMutationResults(
    [{ id: 'fs-safe', file: 'src/fs-safe.js', baselineOk: true, killed: 4, timeout: 0, runnerErrors: 1, survived: [], total: 5 }],
    { minScore: 60 }
  );
  assert.equal(failedRunner.ok, false);
  assert.equal(failedRunner.runnerErrors, 1);

  // Threshold check must compare the unrounded score (2/3 = 66.666...% < 66.67%).
  const roundedThreshold = summarizeMutationResults(
    [
      {
        id: 'fs-safe',
        file: 'src/fs-safe.js',
        baselineOk: true,
        killed: 2,
        timeout: 0,
        survived: [{ line: 10, operator: 'equality', original: '===', replacement: '!==' }],
        total: 3,
      },
    ],
    { minScore: 66.67 }
  );
  assert.equal(roundedThreshold.scorePct, 66.67);
  assert.equal(roundedThreshold.ok, false);

  // Zero-mutant targets must fail the gate (never report 100% or silently pass) and be named in the report.
  const emptySingle = summarizeMutationResults(
    [{ id: 'reexport-target', file: 'src/reexport.js', baselineOk: true, killed: 0, timeout: 0, survived: [], total: 0 }],
    { minScore: 0 }
  );
  assert.equal(emptySingle.ok, false);
  assert.equal(emptySingle.scorePct, 0);
  assert.deepEqual(emptySingle.emptyTargets, ['reexport-target']);
  const emptyMd = formatMutationMarkdown(emptySingle);
  assert.match(emptyMd, /FAIL/);
  assert.match(emptyMd, /NO MUTANTS/);
  assert.match(emptyMd, /reexport-target/);

  const emptyMixed = summarizeMutationResults(
    [
      { id: 'toml-scan', file: 'src/parsers/toml.js', baselineOk: true, killed: 10, timeout: 0, survived: [], total: 10 },
      { id: 'empty-target', file: 'src/empty.js', baselineOk: true, killed: 0, timeout: 0, survived: [], total: 0 },
    ],
    { minScore: 50 }
  );
  assert.equal(emptyMixed.ok, false);
  assert.deepEqual(emptyMixed.emptyTargets, ['empty-target']);

  assert.deepEqual(parseMutationArgs(['--target', 'fs-safe,file-lock', '--max-mutants=12', '--min-score', '70', '--dry-run']), {
    targets: ['fs-safe', 'file-lock'],
    maxMutants: 12,
    minScore: 70,
    concurrency: 2,
    timeoutMs: 30000,
    out: null,
    jsonOut: null,
    dryRun: true,
    help: false,
  });
  for (const bad of [['--target', 'nope'], ['--target', ','], ['--max-mutants', '0'], ['--min-score', '101'], ['--concurrency', '9'], ['--unknown']]) {
    assert.throws(() => parseMutationArgs(bad), Error, bad.join(' '));
  }
});

test('#656: run-mutation CLI dry-run and help exit 0 (including via symlinked script path) and bad args exit 2 without touching the working tree', (t) => {
  const script = path.join(REPO_ROOT, 'scripts', 'run-mutation.mjs');
  const help = spawnSync(process.execPath, [script, '--help'], { encoding: 'utf8', shell: false });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /Usage: node scripts\/run-mutation\.mjs/);

  const bad = spawnSync(process.execPath, [script, '--target', 'invalid'], { encoding: 'utf8', shell: false });
  assert.equal(bad.status, 2);

  const dry = spawnSync(process.execPath, [script, '--dry-run', '--max-mutants', '5'], { encoding: 'utf8', shell: false });
  assert.equal(dry.status, 0, dry.stderr);
  assert.match(dry.stdout, /Dry-run complete:/);

  // Executing through a symlinked path (like macOS `/var` -> `/private/var`) must still run `main()`.
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-mut-link-656-'));
  t.after(() => rmTemp(tmpDir));
  const linkDir = path.join(tmpDir, 'repo-link');
  try {
    fs.symlinkSync(REPO_ROOT, linkDir, process.platform === 'win32' ? 'junction' : 'dir');
    const viaLink = spawnSync(process.execPath, [path.join(linkDir, 'scripts', 'run-mutation.mjs'), '--dry-run', '--max-mutants', '3'], {
      encoding: 'utf8',
      shell: false,
    });
    assert.equal(viaLink.status, 0, viaLink.stderr);
    assert.match(viaLink.stdout, /Dry-run complete:/);
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }

  // resolveSafeSandboxTargetPath + writeMutantReplacingTarget must accept regular in-sandbox files,
  // refuse symlinks pointing outside, and replace hard-linked targets via fresh inode without mutating the source.
  const sbDir = path.join(tmpDir, 'sandbox');
  const outsideFile = path.join(tmpDir, 'outside.js');
  fs.mkdirSync(path.join(sbDir, 'src'), { recursive: true });
  fs.writeFileSync(outsideFile, 'export const x = 1;\n', 'utf8');
  const regularFile = path.join(sbDir, 'src', 'real.js');
  fs.writeFileSync(regularFile, 'export const y = 2;\n', 'utf8');
  assert.equal(resolveSafeSandboxTargetPath(sbDir, 'src/real.js'), fs.realpathSync.native(regularFile));
  const hardLinked = path.join(sbDir, 'src', 'hardlinked.js');
  fs.linkSync(outsideFile, hardLinked);
  writeMutantReplacingTarget(sbDir, 'src/hardlinked.js', 'export const x = 999;\n');
  assert.equal(fs.readFileSync(hardLinked, 'utf8'), 'export const x = 999;\n');
  assert.equal(fs.readFileSync(outsideFile, 'utf8'), 'export const x = 1;\n', 'hard-linked checkout file must stay untouched');
  try {
    fs.symlinkSync(outsideFile, path.join(sbDir, 'src', 'linked.js'));
    assert.throws(() => resolveSafeSandboxTargetPath(sbDir, 'src/linked.js'), /non-regular or symlinked/);
  } catch (err) {
    if (err?.code !== 'EPERM' && err?.code !== 'EACCES') throw err;
  }
});

test('#656: DEFAULT_MODULE_FLOORS covers all required core safety modules (fs-safe, file-lock, backup, self-update, net, mcp-server*, redaction, subprocess, sync/*, remote/*)', () => {
  const required = [
    'src/fs-safe.js',
    'src/file-lock.js',
    'src/backup.js',
    'src/backup-restore-path.js',
    'src/backup-restore-io.js',
    'src/self-update.js',
    'src/net.js',
    'src/mcp-server.js',
    'src/mcp-server-tools.js',
    'src/redaction.js',
    'src/structured-redaction.js',
    'src/subprocess.js',
    'src/untrusted-text.js',
    'src/win-device-names.js',
    'src/jsonc.js',
    'src/toml-scan.js',
    'src/parsers/jsonc.js',
    'src/parsers/toml.js',
    'src/sync/drift-store.js',
    'src/sync/mcp-sync.js',
    'src/sync/rules-sync.js',
    'src/remote/policy.js',
    'src/remote/protocol.js',
    'src/remote/server.js',
    'src/remote/client.js',
  ];
  for (const rel of required) {
    assert.ok(Object.hasOwn(DEFAULT_MODULE_FLOORS, rel), `DEFAULT_MODULE_FLOORS must include ${rel}`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, rel)), `floored file must exist: ${rel}`);
  }
});
