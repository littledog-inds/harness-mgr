// Unit & integration tests for #1137: test tier classification, hostile-env tooling exclusion,
// TAP & NDJSON timing parsers, ranked timing reports, and per-file duration budget ratchets.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { rmTemp } from '../helpers/rm-temp.js';
import {
  HOSTILE_ENV_TIERS,
  RUNTIME_SCRIPTS,
  TEST_TIERS,
  TEST_UTILITY_SCRIPTS,
  batchFileArgs,
  classifyTestSource,
  classifyTestSuite,
  discoverTestFiles,
  extractRelativeImports,
  getTierFiles,
  normalizeRepoRelPath,
} from '../../scripts/lib/test-tiers.mjs';
import { parseTierRunnerArgs, runTierCli } from '../../scripts/run-test-tier.mjs';
import {
  buildTimingReport,
  formatDurationMs,
  formatTimingTable,
  normalizeTestFilePath,
  parseReporterJsonl,
  parseTapTimingOutput,
} from '../../scripts/lib/test-timing-core.mjs';
import {
  BUDGET_SCHEMA,
  DEFAULT_BUDGET_FILENAME,
  DEFAULT_TIER_BUDGETS,
  buildDurationBaseline,
  evaluateDurationBudget,
  getTierDefaultCapMs,
  loadDurationBaseline,
  lowerDurationBaseline,
  serializeDurationBaseline,
  writeDurationBaselineAtomic,
} from '../../scripts/lib/test-budget.mjs';
import { parseTimingAuditArgs, runTimingAuditCli } from '../../scripts/test-timing-audit.mjs';
import { SUITES, buildSuiteArgs } from '../../scripts/hostile-env-run.mjs';
import { NON_HOSTILE_SCRIPTS, classifyChangedFiles } from '../../scripts/ci-changes.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function withTempDir(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1137-'));
  try {
    return fn(dir);
  } finally {
    rmTemp(dir);
  }
}

async function withTempDirAsync(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1137-'));
  try {
    return await fn(dir);
  } finally {
    rmTemp(dir);
  }
}

function captureStream() {
  const chunks = [];
  const stream = new PassThrough();
  stream.on('data', (d) => chunks.push(String(d)));
  return {
    stream,
    text: () => chunks.join(''),
  };
}

test('#1137: 100% of test/**/*.test.{js,mjs} files belong to exactly one tier with zero orphans', () => {
  const discovered = discoverTestFiles(REPO_ROOT);
  const res = classifyTestSuite(REPO_ROOT);

  assert.ok(discovered.length >= 318, `expected >= 318 test files, got ${discovered.length}`);
  assert.deepEqual(res.orphans, [], 'zero orphaned test files allowed');
  assert.equal(res.files.length, discovered.length);

  const union = new Set([...res.byTier.unit, ...res.byTier.integration, ...res.byTier.scripts]);
  assert.deepEqual([...union].sort(), discovered, 'tiers must cover every discovered file');
  assert.equal(
    res.byTier.unit.length + res.byTier.integration.length + res.byTier.scripts.length,
    res.files.length
  );
  assert.ok(res.byTier.unit.length >= 50, 'unit tier should contain pure in-process tests');
  assert.ok(res.byTier.integration.length >= 100, 'integration tier should contain CLI/TUI/subprocess tests');
  assert.ok(res.byTier.scripts.length >= 40, 'scripts tier should contain scripts/tooling tests');
  assert.ok(HOSTILE_ENV_TIERS.includes(res.fileToTier.get('test/unit/test-tiers-timing.test.js')));
});

test('#1137: classifier handles nested subdirs, Windows paths, utility helpers, and hostile runtime scripts', () => {
  assert.deepEqual(TEST_TIERS, ['unit', 'integration', 'scripts']);
  assert.deepEqual(HOSTILE_ENV_TIERS, ['unit', 'integration']);
  assert.ok(TEST_UTILITY_SCRIPTS.has('scripts/lib/v8-coverage-env.mjs'));
  assert.ok(RUNTIME_SCRIPTS.has('scripts/hostile-env-run.mjs'));

  assert.equal(normalizeRepoRelPath('.\\test\\unit\\foo.test.js'), 'test/unit/foo.test.js');

  const unitSample = classifyTestSource(
    'test/cli/nested-sample.test.js',
    "import test from 'node:test';\nimport { parseArgs } from '../../src/cli/shared.js';\n"
  );
  assert.equal(unitSample.tier, 'unit');

  const childProcSample = classifyTestSource(
    'test/cli/spawner.test.js',
    "import { spawnSync } from 'node:child_process';\nimport { x } from '../../src/config.js';\n"
  );
  assert.equal(childProcSample.tier, 'integration');

  const binHmSample = classifyTestSource(
    'test/cli/runs-bin.test.js',
    "import path from 'node:path';\nconst BIN = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');\n"
  );
  assert.equal(binHmSample.tier, 'integration');

  const coverageHelperUnit = classifyTestSource(
    'test/uses-v8-helper.test.js',
    "import { x } from '../src/desktop.js';\nimport { y } from '../scripts/lib/v8-coverage-env.mjs';\n"
  );
  assert.equal(coverageHelperUnit.tier, 'unit');

  const scriptToolingSample = classifyTestSource(
    'test/lint-rule.test.js',
    "import { checkCodeqlPatterns } from '../scripts/lib/codeql-patterns.mjs';\n"
  );
  assert.equal(scriptToolingSample.tier, 'scripts');

  const mixed = classifyTestSource(
    'test/mixed.test.js',
    "import '../src/utilities.js';\nimport '../scripts/a.mjs';\nimport '../scripts/b.mjs';\n"
  );
  assert.equal(mixed.tier, 'unit');

  const hostileRuntimeSample = classifyTestSource(
    'test/hostile-check.test.js',
    "import { createHostileHome } from '../scripts/lib/hostile-env.mjs';\n"
  );
  assert.ok(HOSTILE_ENV_TIERS.includes(hostileRuntimeSample.tier));
  assert.notEqual(hostileRuntimeSample.tier, 'scripts');

  const specs = extractRelativeImports(
    "import a from '../src/a.js';\nconst b = await import('../scripts/b.mjs');\nobj.import('ignored');\n",
    'test/sample.test.js'
  );
  assert.deepEqual(specs, ['src/a.js', 'scripts/b.mjs']);
});

test('#1137: discoverTestFiles skips fixtures, __snapshots__, and symlinks across nested dirs', () => {
  withTempDir((dir) => {
    fs.mkdirSync(path.join(dir, 'test', 'domain'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test', 'fixtures'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'test', '__snapshots__'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'test', 'a.test.js'), "import '../src/a.js';\n");
    fs.writeFileSync(path.join(dir, 'test', 'domain', 'b.test.mjs'), "import '../../src/b.js';\n");
    fs.writeFileSync(path.join(dir, 'test', 'fixtures', 'ignored.test.js'), '');
    fs.writeFileSync(path.join(dir, 'test', '__snapshots__', 'ignored.test.js'), '');
    fs.writeFileSync(path.join(dir, 'test', 'helper.js'), '');
    if (process.platform !== 'win32') {
      fs.symlinkSync(path.join(dir, 'test', 'a.test.js'), path.join(dir, 'test', 'link.test.js'));
    }

    const found = discoverTestFiles(dir);
    assert.deepEqual(found, ['test/a.test.js', 'test/domain/b.test.mjs']);
  });
});

test('#1137: hostile-env-run skips scripts-only tooling tests while keeping all hm runtime/CLI/TUI/installer tests', () => {
  const runtimeTier = getTierFiles(REPO_ROOT, 'runtime');
  const scriptsTier = getTierFiles(REPO_ROOT, 'scripts');
  assert.equal(SUITES.unit.args[0], '--test');
  assert.deepEqual(SUITES.unit.args.slice(1), runtimeTier.files);
  assert.deepEqual(buildSuiteArgs('unit', 'linux', {}), SUITES.unit.args);
  assert.deepEqual(buildSuiteArgs('unit', 'win32', {}), SUITES.unit.args);
  assert.equal(runtimeTier.skipped.length, scriptsTier.files.length);
  assert.ok(runtimeTier.skipped.length >= 40);

  // Critical runtime, CLI, TUI, fs, mixed-runtime, launcher, lifecycle, and installer tests stay in hostile-env runtime tier.
  for (const required of [
    'test/unit/hm.test.js',
    'test/integration/smoke.test.js',
    'test/integration/integration.test.js',
    'test/integration/hostile-env.test.js',
    'test/cli/installers.test.js',
    'test/doctor/doctor-windows.test.js',
    'test/security/empty-catch.test.js',
    'test/remote/smoke-remote.test.js',
    'test/platform/winget.test.js',
    'test/integration/fuzz-monkey-lifecycle-qa.test.js',
    'test/integration/upstream-harness-acceptance.test.js',
    'test/integration/verify-distribution.test.js',
    'test/unit/fetch-published-tarball.test.js',
    'test/ecosystem/util-rustup-actionable.test.js',
    'test/integration/fuzz-monkey-downlevel-dropped-pm.test.js',
    'test/tui/tui-style-guide.test.js',
    'test/tui/ux-qa.test.js',
  ]) {
    assert.ok(runtimeTier.files.includes(required), `${required} must remain in hostile-env runtime tier`);
  }

  // Scripts-only tooling/workflow/docs tests are skipped in hostile-env runtime tier.
  for (const toolingOnly of [
    'test/unit/size-ratchet.test.js',
    'test/unit/ci-workflows-hardening.test.js',
    'test/unit/docs-structure.test.js',
    'test/unit/adversarial-review-policy.test.js',
  ]) {
    assert.ok(runtimeTier.skipped.includes(toolingOnly), `${toolingOnly} should be skipped in hostile-env runtime tier`);
    assert.ok(!runtimeTier.files.includes(toolingOnly));
  }
});

test('#1137: package.json declares tier/profile/budget scripts with zero runtime deps and ci-changes tracks tier files', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  assert.deepEqual(pkg.dependencies, {});
  assert.equal(pkg.scripts.test, 'node ./scripts/run-tests.mjs');
  assert.equal(pkg.scripts['test:unit'], 'node ./scripts/run-test-tier.mjs unit');
  assert.equal(pkg.scripts['test:integration'], 'node ./scripts/run-test-tier.mjs integration');
  assert.equal(pkg.scripts['test:scripts'], 'node ./scripts/run-test-tier.mjs scripts');
  assert.equal(pkg.scripts['test:profile'], 'node ./scripts/test-timing-audit.mjs');
  assert.equal(pkg.scripts['test:budget'], 'node ./scripts/test-timing-audit.mjs --budget');

  assert.ok(NON_HOSTILE_SCRIPTS.has('scripts/test-timing-audit.mjs'));
  assert.ok(NON_HOSTILE_SCRIPTS.has('scripts/lib/test-budget.mjs'));
  assert.ok(!NON_HOSTILE_SCRIPTS.has('scripts/run-test-tier.mjs'));
  assert.ok(!NON_HOSTILE_SCRIPTS.has('scripts/lib/test-tiers.mjs'));
  assert.equal(classifyChangedFiles(['scripts/test-timing-audit.mjs']).hostile_env_relevant, false);
  assert.equal(classifyChangedFiles(['scripts/lib/test-tiers.mjs']).hostile_env_relevant, true);
});

test('#1137: batchFileArgs bounds Windows command lines and runTierCli handles --list, --json, and bad args', async () => {
  const batches = batchFileArgs(['test/aaaa.test.js', 'test/bbbb.test.js', 'test/cccc.test.js'], 36);
  assert.deepEqual(batches, [
    ['test/aaaa.test.js', 'test/bbbb.test.js'],
    ['test/cccc.test.js'],
  ]);

  assert.equal(parseTierRunnerArgs([]).tier, null);
  assert.match(parseTierRunnerArgs([]).error, /Missing tier/);
  assert.match(parseTierRunnerArgs(['bogus']).error, /Unknown tier/);
  assert.deepEqual(parseTierRunnerArgs(['unit', '--', '--test-concurrency=2']).extraArgs, ['--test-concurrency=2']);

  const out = captureStream();
  const err = captureStream();
  const code = await runTierCli(['unit', '--list', '--json'], { rootDir: REPO_ROOT, stdout: out.stream, stderr: err.stream });
  assert.equal(code, 0);
  const parsed = JSON.parse(out.text());
  assert.equal(parsed.tier, 'unit');
  assert.equal(parsed.count, parsed.counts.unit);
  assert.ok(parsed.files.length > 0);

  const badErr = captureStream();
  assert.equal(await runTierCli(['nope'], { stdout: captureStream().stream, stderr: badErr.stream }), 2);
});

test('#1137: parseTapTimingOutput parses nested multi-file TAP, flat TAP, CRLF, escapes, SKIP, TODO, and failures', () => {
  const nestedTap = [
    'TAP version 13',
    '# Subtest: test/alpha.test.js',
    '    # Subtest: suite one',
    '        # Subtest: passes fast',
    '        ok 1 - passes fast',
    '          ---',
    '          duration_ms: 12.5',
    "          type: 'test'",
    '          ...',
    '        # Subtest: skipped test',
    '        ok 2 - skipped test # SKIP not on mac',
    '          ---',
    '          duration_ms: 0.2',
    "          type: 'test'",
    '          ...',
    '        1..2',
    '    ok 1 - suite one',
    '      ---',
    '      duration_ms: 14.0',
    "      type: 'suite'",
    '      ...',
    '    1..1',
    'ok 1 - test/alpha.test.js',
    '  ---',
    '  duration_ms: 210.75',
    '  ...',
    '# Subtest: test/beta.test.js',
    '    # Subtest: literal \\# hash fail',
    '    not ok 1 - literal \\# hash fail',
    '      ---',
    '      duration_ms: 500.25',
    "      type: 'test'",
    '      ...',
    '    1..1',
    'not ok 2 - test/beta.test.js',
    '  ---',
    '  duration_ms: 520.0',
    '  ...',
    '1..2',
    '# tests 3',
    '# pass 1',
    '# fail 1',
    '# skipped 1',
    '# duration_ms 750.5',
  ].join('\r\n');

  const parsed = parseTapTimingOutput(nestedTap, REPO_ROOT);
  assert.equal(parsed.files.length, 2);
  assert.equal(parsed.files[0].file, 'test/alpha.test.js');
  assert.equal(parsed.files[0].durationMs, 210.75);
  assert.equal(parsed.files[0].passed, 1);
  assert.equal(parsed.files[0].skipped, 1);
  assert.equal(parsed.files[1].file, 'test/beta.test.js');
  assert.equal(parsed.files[1].failed, 1);
  assert.equal(parsed.tests.length, 3);
  assert.equal(parsed.tests[2].name, 'literal # hash fail');
  assert.equal(parsed.tests[2].status, 'fail');
  assert.equal(parsed.totalDurationMs, 750.5);

  const flatTap = [
    'TAP version 13',
    '# Subtest: smoke case',
    'ok 1 - smoke case',
    '  ---',
    '  duration_ms: 42.5',
    "  type: 'test'",
    '  ...',
    '# Subtest: todo case',
    'ok 2 - todo case # TODO later',
    '  ---',
    '  duration_ms: 1.5',
    "  type: 'test'",
    '  ...',
    '1..2',
    '# tests 2',
    '# pass 1',
    '# fail 0',
    '# skipped 0',
    '# todo 1',
    '# duration_ms 80.0',
  ].join('\n');

  const flatParsed = parseTapTimingOutput(flatTap, REPO_ROOT, { defaultFile: 'test/integration/smoke.test.js' });
  assert.equal(flatParsed.files.length, 1);
  assert.equal(flatParsed.files[0].file, 'test/integration/smoke.test.js');
  assert.equal(flatParsed.files[0].durationMs, 44);
  assert.equal(flatParsed.tests[1].status, 'todo');
});

test('#1137: parseReporterJsonl handles Node 22+ per-file summaries and Node 20 fallback aggregation', () => {
  const winStyleUrl = pathToFileURL(path.join(REPO_ROOT, 'test', 'alpha.test.js')).href;
  const jsonl = [
    'not-json-noise',
    JSON.stringify({ type: 'test:pass', name: 'suite', file: winStyleUrl, nesting: 0, detailsType: 'suite', durationMs: 25 }),
    JSON.stringify({ type: 'test:pass', name: 'fast leaf', file: winStyleUrl, nesting: 1, detailsType: 'test', durationMs: 12 }),
    JSON.stringify({ type: 'test:summary', file: winStyleUrl, durationMs: 150, counts: { tests: 1, passed: 1, failed: 0, skipped: 0 } }),
    // Node 20 style: no per-file test:summary; only test:pass events
    JSON.stringify({ type: 'test:pass', name: 'n20 leaf a', file: 'test/beta.test.js', nesting: 0, detailsType: 'test', durationMs: 30 }),
    JSON.stringify({ type: 'test:fail', name: 'n20 leaf b', file: 'test/beta.test.js', nesting: 0, detailsType: 'test', durationMs: 70 }),
    JSON.stringify({ type: 'test:summary', file: null, durationMs: 260, counts: { tests: 3, passed: 2, failed: 1, skipped: 0, todo: 0 } }),
  ].join('\n');

  const parsed = parseReporterJsonl(jsonl, REPO_ROOT);
  assert.equal(parsed.files.length, 2);
  const alpha = parsed.files.find((f) => f.file === 'test/alpha.test.js');
  const beta = parsed.files.find((f) => f.file === 'test/beta.test.js');
  assert.equal(alpha.durationMs, 150);
  assert.equal(alpha.testCount, 1);
  assert.equal(beta.durationMs, 100);
  assert.equal(beta.failed, 1);
  assert.equal(parsed.tests.length, 3);
  // Node 20/22/26 multi-batch reporter streams accumulate global summary counts instead of overwriting.
  const multiBatch = [
    JSON.stringify({ type: 'test:pass', name: 'b1', file: 'test/a.test.js', nesting: 0, detailsType: 'test', durationMs: 10 }),
    JSON.stringify({ type: 'test:summary', file: null, durationMs: 10, counts: { tests: 2, passed: 2, failed: 0, skipped: 0, todo: 0 } }),
    JSON.stringify({ type: 'test:fail', name: 'b2', file: 'test/b.test.js', nesting: 0, detailsType: 'test', durationMs: 20 }),
    JSON.stringify({ type: 'test:summary', file: null, durationMs: 20, counts: { tests: 3, passed: 2, failed: 1, skipped: 0, todo: 0 } }),
  ].join('\n');
  const multiParsed = parseReporterJsonl(multiBatch, REPO_ROOT);
  assert.deepEqual(multiParsed.counts, { tests: 5, passed: 4, failed: 1, skipped: 0, todo: 0 });
  assert.equal(multiParsed.totalDurationMs, 30);
  assert.equal(normalizeTestFilePath(path.join(REPO_ROOT, 'test', 'x.test.js'), REPO_ROOT), 'test/x.test.js');
});

test('#1137: buildTimingReport and formatTimingTable emit deterministic rankings and tier breakdowns', () => {
  const fileToTier = new Map([
    ['test/a.test.js', 'unit'],
    ['test/b.test.js', 'integration'],
    ['test/c.test.js', 'scripts'],
  ]);
  const report = buildTimingReport({
    files: [
      { file: 'test/a.test.js', durationMs: 250, testCount: 4, passed: 4, failed: 0, skipped: 0 },
      { file: 'test/b.test.js', durationMs: 4250, testCount: 2, passed: 2, failed: 0, skipped: 0 },
      { file: 'test/c.test.js', durationMs: 500, testCount: 3, passed: 3, failed: 0, skipped: 0 },
    ],
    tests: [
      { file: 'test/a.test.js', name: 't1', durationMs: 200, status: 'pass', nesting: 0 },
      { file: 'test/b.test.js', name: 't2', durationMs: 4000, status: 'pass', nesting: 0 },
      { file: 'test/c.test.js', name: 't3', durationMs: 450, status: 'pass', nesting: 0 },
    ],
    wallMs: 2500,
    fileToTier,
    top: 2,
  });

  assert.equal(report.slowestFiles.length, 2);
  assert.equal(report.slowestFiles[0].file, 'test/b.test.js');
  assert.equal(report.slowestTests[0].name, 't2');
  assert.equal(report.summary.sumFileMs, 5000);
  assert.equal(report.summary.parallelismRatio, 2);
  assert.equal(report.tiers.integration.pctOfFileTime, 85);
  assert.equal(report.tiers.unit.pctOfFileTime, 5);
  assert.equal(report.tiers.scripts.pctOfFileTime, 10);

  const table = formatTimingTable(report);
  assert.match(table, /== Test Timing Profile ==/);
  assert.match(table, /Tier Breakdown:/);
  assert.match(table, /Top 2 Slowest Files:/);
  assert.match(table, /Top 2 Slowest Tests:/);
  assert.equal(formatDurationMs(1500), '1.50s');
  assert.equal(formatDurationMs(42), '42ms');
});

test('#1137: duration budget enforces defaults, ratchets downward-only, and flags regressions/warnings', () => {
  const report = {
    files: [
      { file: 'test/fast-unit.test.js', tier: 'unit', durationMs: 400 },
      { file: 'test/new-slow-unit.test.js', tier: 'unit', durationMs: 3500 },
      { file: 'test/baselined-int.test.js', tier: 'integration', durationMs: 22000 },
      { file: 'test/improved-int.test.js', tier: 'integration', durationMs: 8000 },
    ],
  };

  const baseline = buildDurationBaseline({
    files: [
      { file: 'test/baselined-int.test.js', tier: 'integration', durationMs: 20000 },
      { file: 'test/improved-int.test.js', tier: 'integration', durationMs: 24000 },
      { file: 'test/removed.test.js', tier: 'scripts', durationMs: 20000 },
    ],
  });
  assert.equal(baseline.schema, BUDGET_SCHEMA);
  assert.equal(baseline.files['test/baselined-int.test.js'], 30000);
  assert.equal(baseline.files['test/improved-int.test.js'], 36000);
  assert.equal(getTierDefaultCapMs('unit'), DEFAULT_TIER_BUDGETS.unitMs);

  const check = evaluateDurationBudget(report, baseline);
  assert.equal(check.ok, false);
  assert.equal(check.violations.length, 1);
  assert.equal(check.violations[0].file, 'test/new-slow-unit.test.js');
  assert.equal(check.violations[0].source, 'tier-default');
  assert.ok(check.warnings.some((w) => w.file === 'test/improved-int.test.js' && w.kind === 'shrink-candidate'));
  assert.ok(check.warnings.some((w) => w.file === 'test/removed.test.js' && w.kind === 'stale-baseline'));

  // Tolerance allows bounded slow runner headroom.
  const tolerant = evaluateDurationBudget(report, baseline, { tolerance: 1.5 });
  assert.equal(tolerant.ok, true);

  // Downward-only ratchet lowers improved entry, removes resolved/missing entries, and never raises/adds.
  const lowered = lowerDurationBaseline(
    {
      files: [
        { file: 'test/baselined-int.test.js', tier: 'integration', durationMs: 28000 }, // 28k * 1.5 = 42k > 30k: keep 30k
        { file: 'test/improved-int.test.js', tier: 'integration', durationMs: 8000 }, // <= 15k default: remove
        { file: 'test/brand-new.test.js', tier: 'unit', durationMs: 9000 }, // never added
      ],
    },
    baseline
  );
  assert.equal(lowered.files['test/baselined-int.test.js'], 30000);
  assert.equal(lowered.files['test/improved-int.test.js'], undefined);
  assert.equal(lowered.files['test/removed.test.js'], undefined);
  assert.equal(lowered.files['test/brand-new.test.js'], undefined);

  // Partial update preserves unmeasured baseline ceilings instead of wiping them.
  const partialLowered = lowerDurationBaseline(
    { files: [{ file: 'test/improved-int.test.js', tier: 'integration', durationMs: 8000 }] },
    baseline,
    { partial: true }
  );
  assert.equal(partialLowered.files['test/baselined-int.test.js'], 30000);
  assert.equal(partialLowered.files['test/removed.test.js'], 30000);
  assert.equal(partialLowered.files['test/improved-int.test.js'], undefined);

  withTempDir((dir) => {
    const filePath = path.join(dir, 'budget.json');
    assert.deepEqual(loadDurationBaseline(filePath), { baseline: null, error: null });
    writeDurationBaselineAtomic(filePath, lowered);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(filePath).mode & 0o777, 0o600);
    }
    const loaded = loadDurationBaseline(filePath);
    assert.equal(loaded.error, null);
    assert.deepEqual(loaded.baseline, JSON.parse(serializeDurationBaseline(lowered)));

    fs.writeFileSync(filePath, '{"schema":"wrong"}');
    assert.match(loadDurationBaseline(filePath).error, /must match schema/);
  });
});

test('#1137: committed duration budget baseline exists and is valid', () => {
  const baselinePath = path.join(REPO_ROOT, DEFAULT_BUDGET_FILENAME);
  const { baseline, error } = loadDurationBaseline(baselinePath);
  assert.equal(error, null, error ?? undefined);
  assert.ok(baseline, 'committed test-duration-budget.json must exist');
  assert.equal(baseline.schema, BUDGET_SCHEMA);
});

test('#1137: test-timing-audit CLI rejects invalid tolerances/reports, propagates imported failures, and guards Node 20/22 recursion', async () => {
  assert.match(parseTimingAuditArgs(['--top', 'abc']).error, /positive integer/);
  assert.match(parseTimingAuditArgs(['--top', '0']).error, /must be >= 1/);
  assert.match(parseTimingAuditArgs(['--tier', 'nope']).error, /Unknown tier/);
  assert.match(parseTimingAuditArgs(['--from-tap', 'a', '--from-json', 'b']).error, /cannot be used together/);
  assert.match(parseTimingAuditArgs(['--tolerance', '150%']).error, /positive number/);
  assert.match(parseTimingAuditArgs([], { HM_TEST_BUDGET_TOLERANCE: '1.5x' }).error, /positive number/);

  await withTempDirAsync(async (dir) => {
    const tapPath = path.join(dir, 'sample.tap');
    fs.writeFileSync(
      tapPath,
      [
        'TAP version 13',
        '# Subtest: test/unit/size-ratchet.test.js',
        '    # Subtest: ok',
        '    ok 1 - ok',
        '      ---',
        '      duration_ms: 50',
        "      type: 'test'",
        '      ...',
        '    1..1',
        'ok 1 - test/unit/size-ratchet.test.js',
        '  ---',
        '  duration_ms: 120',
        '  ...',
        '1..1',
      ].join('\n')
    );

    const out = captureStream();
    const err = captureStream();
    const code = await runTimingAuditCli(['--from-tap', tapPath, '--json', '--top', '5'], {
      rootDir: REPO_ROOT,
      stdout: out.stream,
      stderr: err.stream,
    });
    assert.equal(code, 0, err.text());
    const report = JSON.parse(out.text());
    assert.equal(report.slowestFiles[0].file, 'test/unit/size-ratchet.test.js');
    assert.equal(report.slowestFiles[0].tier, 'scripts');

    // Imported failed TAP report propagates exit 1 and refuses baseline update.
    const failTapPath = path.join(dir, 'fail.tap');
    fs.writeFileSync(
      failTapPath,
      [
        'TAP version 13',
        '# Subtest: test/unit/size-ratchet.test.js',
        '    # Subtest: boom',
        '    not ok 1 - boom',
        '      ---',
        '      duration_ms: 10',
        "      type: 'test'",
        '      ...',
        '    1..1',
        'not ok 1 - test/unit/size-ratchet.test.js',
        '  ---',
        '  duration_ms: 20',
        '  ...',
        '1..1',
      ].join('\n')
    );
    assert.equal(
      await runTimingAuditCli(['--from-tap', failTapPath, '--json'], {
        rootDir: REPO_ROOT,
        stdout: captureStream().stream,
        stderr: captureStream().stream,
      }),
      1
    );

    // Unattributed flat TAP refuses --budget.
    const flatTapPath = path.join(dir, 'flat.tap');
    fs.writeFileSync(flatTapPath, 'TAP version 13\nok 1 - test one\n  ---\n  duration_ms: 10\n  ...\n1..1\n');
    const unattrErr = captureStream();
    assert.equal(
      await runTimingAuditCli(['--from-tap', flatTapPath, '--budget'], {
        rootDir: REPO_ROOT,
        stdout: captureStream().stream,
        stderr: unattrErr.stream,
      }),
      1
    );
    assert.match(unattrErr.text(), /attribution|unattributed/i);

    // Empty / malformed JSON report is rejected; valid JSON preserves sumTestMs and propagates failures.
    const emptyJsonPath = path.join(dir, 'empty.json');
    fs.writeFileSync(emptyJsonPath, '{}');
    assert.equal(
      await runTimingAuditCli(['--from-json', emptyJsonPath, '--budget'], {
        rootDir: REPO_ROOT,
        stdout: captureStream().stream,
        stderr: captureStream().stream,
      }),
      1
    );

    const validJsonPath = path.join(dir, 'valid.json');
    fs.writeFileSync(
      validJsonPath,
      JSON.stringify({
        schema: 'hm-test-timing-report/1',
        summary: { testCount: 2, passed: 2, failed: 0, skipped: 0, wallMs: 50, sumTestMs: 10 },
        files: [{ file: 'test/unit/size-ratchet.test.js', durationMs: 40, testCount: 2, passed: 2, failed: 0, skipped: 0 }],
        slowestTests: [{ file: 'test/unit/size-ratchet.test.js', name: 't1', durationMs: 7, status: 'pass', nesting: 0 }],
      })
    );
    const jsonOut = captureStream();
    assert.equal(
      await runTimingAuditCli(['--from-json', validJsonPath, '--json'], {
        rootDir: REPO_ROOT,
        stdout: jsonOut.stream,
        stderr: captureStream().stream,
      }),
      0
    );
    assert.equal(JSON.parse(jsonOut.text()).summary.sumTestMs, 10);
  });

  // Live reporter execution on a single fast test file verifies end-to-end node --test instrumentation.
  const liveOut = captureStream();
  const liveErr = captureStream();
  const liveCode = await runTimingAuditCli(
    ['--files', 'test/unit/docs-commands-extractor.test.js', '--json', '--top', '3'],
    {
      rootDir: REPO_ROOT,
      stdout: liveOut.stream,
      stderr: liveErr.stream,
    }
  );
  assert.equal(liveCode, 0, liveErr.text());
  const liveReport = JSON.parse(liveOut.text());
  assert.equal(liveReport.summary.fileCount, 1);
  assert.equal(liveReport.slowestFiles[0].file, 'test/unit/docs-commands-extractor.test.js');
  assert.ok(liveReport.slowestFiles[0].durationMs > 0);
});

test('#1137: node --test discovery on scripts/test-timing-audit.mjs does not recurse even without test flags in execArgv', async () => {
  const { spawnSync } = await import('node:child_process');
  const res = spawnSync(process.execPath, ['--test', 'scripts/test-timing-audit.mjs'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    timeout: 10_000,
    env: { ...process.env, NODE_TEST_CONTEXT: undefined },
  });
  assert.equal(res.status, 0, res.stderr);
  assert.doesNotMatch(res.stdout, /== Test Timing Profile ==/);

  // Simulate Node 20/22 worker environment (NODE_TEST_CONTEXT set, empty execArgv).
  const sim = spawnSync(process.execPath, ['scripts/test-timing-audit.mjs', '--help'], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    shell: false,
    timeout: 10_000,
    env: { ...process.env, NODE_TEST_CONTEXT: 'child-v8' },
  });
  assert.equal(sim.status, 0);
  assert.equal(sim.stdout.trim(), '');
});
