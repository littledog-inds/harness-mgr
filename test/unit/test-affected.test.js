import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { scanModuleImportsStrict } from '../../scripts/lib/esm-imports.mjs';
import { tokenizeJsWithDiagnostics } from '../../scripts/lib/js-tokenize.mjs';
import {
  buildImportGraph,
  collectChangedFiles,
  parseAffectedArgs,
  runAffectedCli,
  selectAffectedTests,
} from '../../scripts/test-affected.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

function writeRel(root, rel, content) {
  const abs = path.join(root, rel);
  fs.mkdirSync(path.dirname(abs), { recursive: true });
  fs.writeFileSync(abs, content, 'utf8');
}

function isolatedGitEnv(extra = {}) {
  const env = { ...process.env, ...extra };
  for (const key of Object.keys(env)) {
    if (/^GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|PREFIX|SUPER_PREFIX)$/i.test(key)) {
      delete env[key];
    }
  }
  return env;
}

function makeSampleFixture(t, extraFiles = {}) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-affected-'));
  t.after(() => rmTemp(root));
  const files = {
    'package.json': JSON.stringify({ name: 'fixture', type: 'module', dependencies: {} }),
    'src/leaf.js': 'export const LEAF = 1;\n',
    'src/mid.js': "import { LEAF } from './leaf.js';\nexport const MID = LEAF + 1;\n",
    'src/reexport.js': "export { MID } from './mid.js';\nexport * from './leaf.js';\n",
    'src/dynamic.js': "export async function loadLeaf() { return import('./leaf.js?v=1', { with: {} }); }\n",
    'src/side-effect.js': "import './leaf.js';\nexport const SIDE = true;\n",
    'src/unrelated.js': 'export const UNRELATED = 42;\n',
    'src/url-ref.js': "const u = new URL('./leaf.js', import.meta.url);\nexport function ref() { return u; }\n",
    'src/non-literal-dyn.js': [
      "const obj = { import: 1 };",
      "const x = obj.import;",
      "const s = \"import './unrelated.js'\";",
      "// import './unrelated.js'",
      "export async function load(k) { return import(k); }",
      "export const meta = import.meta.url;",
      "export { x, s };",
    ].join('\n'),
    'test/direct-leaf.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { LEAF } from '../src/leaf.js';\ntest('leaf', () => assert.equal(LEAF, 1));\n",
    'test/two-hop.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { MID } from '../src/mid.js';\ntest('mid', () => assert.equal(MID, 2));\n",
    'test/three-hop-reexport.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { MID } from '../src/reexport.js';\ntest('reexport', () => assert.equal(MID, 2));\n",
    'test/dynamic-hop.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { loadLeaf } from '../src/dynamic.js';\ntest('dyn', async () => assert.equal((await loadLeaf()).LEAF, 1));\n",
    'test/side-effect.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { SIDE } from '../src/side-effect.js';\ntest('side', () => assert.equal(SIDE, true));\n",
    'test/url-ref.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { ref } from '../src/url-ref.js';\ntest('url', () => assert.ok(ref().href));\n",
    'test/unrelated.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { UNRELATED } from '../src/unrelated.js';\ntest('unrelated', () => assert.equal(UNRELATED, 42));\n",
    'test/non-literal.test.js': "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { x } from '../src/non-literal-dyn.js';\ntest('nonlit', () => assert.equal(x, 1));\n",
    'test/unit/perf-startup.test.js': "import test from 'node:test';\ntest('perf', () => {});\n",
    'test/unit/docs-env-vars.test.js': "import test from 'node:test';\ntest('env', () => {});\n",
    'test/unit/ci-docs-sync.test.js': "import test from 'node:test';\ntest('ci-docs', () => {});\n",
    'test/unit/api-json-contracts.test.js': "import test from 'node:test';\ntest('api-json', () => {});\n",
    'test/platform/desktop-discovery.test.js': "import test from 'node:test';\ntest('catalog', () => {});\n",
    'test/unit/ci-workflows-hardening.test.js': "import test from 'node:test';\ntest('ci-matrix', () => {});\n",
    'test/cli/columns-manpage.test.js': "import test from 'node:test';\ntest('manpage', () => {});\n",
    'test/unit/docs-structure.test.js': "import test from 'node:test';\ntest('docs-struct', () => {});\n",
    'test/security/trust-index.test.js': "import test from 'node:test';\ntest('trust', () => {});\n",
    'test/ecosystem/mcp-docs-sync.test.js': "import test from 'node:test';\ntest('mcp-docs', () => {});\n",
    'test/unit/api-dts-docs.test.js': "import test from 'node:test';\ntest('api-dts', () => {});\n",
    'test/unit/ci-triage-release.test.js': "import test from 'node:test';\ntest('prepublish', () => {});\n",
    ...extraFiles,
  };
  for (const [rel, content] of Object.entries(files)) {
    writeRel(root, rel, content);
  }
  return root;
}

test('direct, 2-hop, 3-hop re-export, dynamic import(), side-effect import, and URL refs resolve transitively', (t) => {
  const root = makeSampleFixture(t);
  const graph = buildImportGraph(root);
  assert.deepEqual(graph.parseErrors, []);

  const leafSel = selectAffectedTests({ changedFiles: ['src/leaf.js'], graph });
  assert.equal(leafSel.fallbackToAll, false);
  assert.deepEqual(leafSel.selectedTests, [
    'test/direct-leaf.test.js',
    'test/dynamic-hop.test.js',
    'test/side-effect.test.js',
    'test/three-hop-reexport.test.js',
    'test/two-hop.test.js',
    'test/unit/docs-env-vars.test.js',
    'test/unit/perf-startup.test.js',
    'test/url-ref.test.js',
  ]);
  assert.ok(!leafSel.selectedTests.includes('test/unrelated.test.js'));
  assert.ok(!leafSel.selectedTests.includes('test/non-literal.test.js'));

  // Editing an unrelated module skips leaf tests and only includes its direct test + bin/src invariants.
  const unrelatedSel = selectAffectedTests({ changedFiles: ['src/unrelated.js'], graph });
  assert.equal(unrelatedSel.fallbackToAll, false);
  assert.deepEqual(unrelatedSel.selectedTests, [
    'test/unit/docs-env-vars.test.js',
    'test/unit/perf-startup.test.js',
    'test/unrelated.test.js',
  ]);

  // Editing a test file directly selects that test file without invariants or other tests.
  const testOnlySel = selectAffectedTests({ changedFiles: ['test/unrelated.test.js'], graph });
  assert.equal(testOnlySel.fallbackToAll, false);
  assert.deepEqual(testOnlySel.selectedTests, ['test/unrelated.test.js']);
});

test('circular imports terminate cleanly and non-literal dynamic import(expr) does not trigger parse errors', (t) => {
  const root = makeSampleFixture(t, {
    'src/cycle-a.js': "import { b } from './cycle-b.js';\nexport const a = () => b();\n",
    'src/cycle-b.js': "import { a } from './cycle-a.js';\nexport const b = () => a();\n",
    'test/cycle.test.js': "import test from 'node:test';\nimport { a } from '../src/cycle-a.js';\ntest('cycle', () => a);\n",
  });
  const graph = buildImportGraph(root);
  assert.deepEqual(graph.parseErrors, []);

  const cycleSel = selectAffectedTests({ changedFiles: ['src/cycle-b.js'], graph });
  assert.equal(cycleSel.fallbackToAll, false);
  assert.ok(cycleSel.selectedTests.includes('test/cycle.test.js'));

  const nonLitSel = selectAffectedTests({ changedFiles: ['src/non-literal-dyn.js'], graph });
  assert.equal(nonLitSel.fallbackToAll, false);
  assert.deepEqual(nonLitSel.selectedTests, [
    'test/non-literal.test.js',
    'test/unit/docs-env-vars.test.js',
    'test/unit/perf-startup.test.js',
  ]);
});

test('non-JS contract triggers select matching tests for catalog, workflows, manpage, and docs', (t) => {
  const root = makeSampleFixture(t, {
    'test/security/lint-codeql-workflow.test.js': "import test from 'node:test';\ntest('workflow-lint', () => {});\n",
  });
  const graph = buildImportGraph(root);

  const catalogSel = selectAffectedTests({ changedFiles: ['catalog/registry.json'], graph });
  assert.equal(catalogSel.fallbackToAll, false);
  assert.deepEqual(catalogSel.matchedRules, ['catalog-registry']);
  assert.ok(catalogSel.selectedTests.includes('test/unit/api-json-contracts.test.js'));
  assert.ok(catalogSel.selectedTests.includes('test/platform/desktop-discovery.test.js'));

  const workflowSel = selectAffectedTests({ changedFiles: ['.github/workflows/ci.yml'], graph });
  assert.equal(workflowSel.fallbackToAll, false);
  assert.deepEqual(workflowSel.matchedRules, ['github-workflows']);
  assert.ok(workflowSel.selectedTests.includes('test/unit/ci-workflows-hardening.test.js'));
  assert.ok(workflowSel.selectedTests.includes('test/unit/ci-docs-sync.test.js'));
  assert.ok(workflowSel.selectedTests.includes('test/security/lint-codeql-workflow.test.js'));

  const manSel = selectAffectedTests({ changedFiles: ['man/hm.1'], graph });
  assert.equal(manSel.fallbackToAll, false);
  assert.deepEqual(manSel.matchedRules, ['manpage']);
  assert.ok(manSel.selectedTests.includes('test/cli/columns-manpage.test.js'));
  assert.ok(manSel.selectedTests.includes('test/unit/docs-structure.test.js'));

  const trustDocSel = selectAffectedTests({ changedFiles: ['docs/trust-index.md'], graph });
  assert.equal(trustDocSel.fallbackToAll, false);
  assert.deepEqual(trustDocSel.matchedRules, ['docs']);
  assert.ok(trustDocSel.selectedTests.includes('test/security/trust-index.test.js'));
  assert.ok(trustDocSel.selectedTests.includes('test/unit/docs-env-vars.test.js'));
  assert.ok(trustDocSel.selectedTests.includes('test/unit/ci-docs-sync.test.js'));

  const mcpDocSel = selectAffectedTests({ changedFiles: ['docs/mcp-server.md'], graph });
  assert.equal(mcpDocSel.fallbackToAll, false);
  assert.ok(mcpDocSel.selectedTests.includes('test/ecosystem/mcp-docs-sync.test.js'));

  const apiDocSel = selectAffectedTests({ changedFiles: ['docs/api.md'], graph });
  assert.equal(apiDocSel.fallbackToAll, false);
  assert.ok(apiDocSel.selectedTests.includes('test/unit/api-dts-docs.test.js'));
});

test('snapshot changes select the layout guard and nested snapshot suites by filename', (t) => {
  const root = makeSampleFixture(t, {
    'test/snapshots/golden-snapshots.test.js': 'export {};',
    'test/tui/render-snapshot.test.mjs': 'export {};',
    'test/unit/test-layout.test.js': 'export {};',
    'test/snapshots/unrelated.test.js': 'export {};',
  });
  const selection = selectAffectedTests({
    changedFiles: ['test/snapshots/__snapshots__/installed.snap'],
    graph: buildImportGraph(root),
  });
  assert.equal(selection.fallbackToAll, false);
  assert.deepEqual(selection.matchedRules, ['snapshots']);
  assert.deepEqual(selection.selectedTests, [
    'test/snapshots/golden-snapshots.test.js',
    'test/tui/render-snapshot.test.mjs',
    'test/unit/test-layout.test.js',
  ]);
});

test('fail-safe full-suite fallback triggers on universal files, parse errors, missing imports, deleted sources, unmapped files, and thresholds', (t) => {
  // 1. Universal bootstrap/config/package files
  const cleanRoot = makeSampleFixture(t);
  const cleanGraph = buildImportGraph(cleanRoot);
  for (const universalFile of ['package.json', 'bin/hm.js', 'src/platform.js', 'jsconfig.typecheck.json']) {
    const sel = selectAffectedTests({ changedFiles: [universalFile], graph: cleanGraph });
    assert.equal(sel.fallbackToAll, true, `${universalFile} must fall back to full suite`);
    assert.equal(sel.selectedTests.length, cleanGraph.allTests.length);
    assert.match(sel.fallbackReason, /universal file changed/);
  }
  const pkgSel = selectAffectedTests({ changedFiles: ['package.json'], graph: cleanGraph });
  assert.ok(pkgSel.matchedRules.includes('package-manifest'));

  // 2. Deleted source file
  const deletedSel = selectAffectedTests({ changedFiles: ['src/removed.js'], graph: cleanGraph });
  assert.equal(deletedSel.fallbackToAll, true);
  assert.match(deletedSel.fallbackReason, /deleted source module/);

  // 3. Unmapped non-JS file
  const unmappedSel = selectAffectedTests({ changedFiles: ['scripts/install.sh'], graph: cleanGraph });
  assert.equal(unmappedSel.fallbackToAll, true);
  assert.match(unmappedSel.fallbackReason, /unmapped non-JS file changed/);

  // 4. Threshold exceeded
  const thresholdSel = selectAffectedTests({ changedFiles: ['src/leaf.js'], graph: cleanGraph, maxTests: 3 });
  assert.equal(thresholdSel.fallbackToAll, true);
  assert.match(thresholdSel.fallbackReason, /exceeds threshold/);

  // 5. Explicit --all
  const forceSel = selectAffectedTests({ changedFiles: ['src/unrelated.js'], graph: cleanGraph, forceAll: true });
  assert.equal(forceSel.fallbackToAll, true);
  assert.equal(forceSel.fallbackReason, 'explicit --all flag');

  // 6. Unparseable JS (unterminated string, block comment, template literal, malformed import/export)
  for (const badSrc of [
    "import { a } from './leaf.js\nexport const x = 1;\n",
    "/* unterminated comment\nexport const x = 1;\n",
    "export const s = `unterminated template\n",
    "import { broken\n",
    "import { x } './leaf.js';\n",
    "import foo './leaf.js';\n",
    "import x from ;",
    "export * ;",
    "export * from 123;",
    "export { x } './leaf.js';\n",
    "import('./missing-target.js');\n",
  ]) {
    const badRoot = makeSampleFixture(t, { 'src/broken.js': badSrc });
    const badGraph = buildImportGraph(badRoot);
    assert.ok(badGraph.parseErrors.length > 0, `expected parse error for: ${badSrc}`);
    const badSel = selectAffectedTests({ changedFiles: ['src/unrelated.js'], graph: badGraph });
    assert.equal(badSel.fallbackToAll, true);
    assert.match(badSel.fallbackReason, /import graph parse error/);
  }

  // 7. Unreached source module fails safe to full suite
  const orphanRoot = makeSampleFixture(t, { 'src/orphan.js': 'export const ORPHAN = true;\n' });
  const orphanGraph = buildImportGraph(orphanRoot);
  assert.deepEqual(orphanGraph.parseErrors, []);
  const orphanSel = selectAffectedTests({ changedFiles: ['src/orphan.js'], graph: orphanGraph });
  assert.equal(orphanSel.fallbackToAll, true);
  assert.match(orphanSel.fallbackReason, /unreached source module/);
});

test('constant templates and asset URLs add edges, and unclassified JS runs the full suite', (t) => {
  const root = makeSampleFixture(t, {
    'test/template.test.js': 'import((`../src/leaf.js`)); import(`../src/${name}.js`);',
    'src/asset.js': "export const asset = new URL('../catalog/registry.json', import.meta.url);",
    'test/asset.test.js': "import '../src/asset.js';",
    'test/regression.js': "import '../src/unrelated.js'; throw new Error('Node discovers this file');",
  });
  const graph = buildImportGraph(root);
  assert.deepEqual(graph.parseErrors, []);
  const select = (file) => selectAffectedTests({ changedFiles: [file], graph });
  assert.equal(select('src/leaf.js').fallbackToAll, false);
  assert.ok(select('src/leaf.js').selectedTests.includes('test/template.test.js'));
  assert.deepEqual([...graph.importsByFile.get('test/template.test.js')], ['src/leaf.js']);
  assert.ok(select('catalog/registry.json').selectedTests.includes('test/asset.test.js'));
  assert.deepEqual(select('test/regression.js').selectedTests, ['test/regression.js']);
  const related = select('src/unrelated.js');
  assert.equal(related.fallbackToAll, false);
  assert.ok(related.selectedTests.includes('test/regression.js'));
  assert.ok(related.selectedTests.includes('test/unrelated.test.js'));
  const incomplete = { ...graph, allTests: graph.allTests.filter(file => file !== 'test/regression.js') };
  assert.equal(selectAffectedTests({ changedFiles: ['src/unrelated.js'], graph: incomplete }).fallbackToAll, true);
  assert.equal(select('outside.test.js').fallbackToAll, true);
});

test('affected and fallback runs honor HM_TEST_CONCURRENCY unless explicitly overridden', (t) => {
  const repoRoot = makeSampleFixture(t);
  const prior = process.env.HM_TEST_CONCURRENCY;
  process.env.HM_TEST_CONCURRENCY = '2';
  t.after(() => {
    if (prior === undefined) delete process.env.HM_TEST_CONCURRENCY;
    else process.env.HM_TEST_CONCURRENCY = prior;
  });
  const calls = [];
  const deps = {
    repoRoot,
    log: () => {},
    gitImpl: () => ({ status: 0, stdout: 'test/unrelated.test.js\0', stderr: '' }),
    runTests(args) { calls.push(args); return { status: 0 }; },
  };
  for (const args of [[], ['--all'], ['--concurrency', '3']]) assert.equal(runAffectedCli(args, deps), 0);
  assert.deepEqual(calls, [
    ['--test', '--test-concurrency=2', 'test/unrelated.test.js'],
    ['--test', '--test-concurrency=2'],
    ['--test', '--test-concurrency=3', 'test/unrelated.test.js'],
  ]);
});

test('parenthesized literal dynamic imports resolve while concatenated expressions do not unwrap', (t) => {
  const root = makeSampleFixture(t, {
    'src/cast-dyn.js': "export const loadA = () => import(/** @type {string} */ ('./leaf.js'));\nexport const loadB = () => import((('./unrelated.js')), { with: {} });\nexport const loadExpr = () => import(('a') + ('b'));\n",
    'test/cast-dyn.test.js': "import test from 'node:test';\nimport { loadA } from '../src/cast-dyn.js';\ntest('cast', () => loadA);\n",
  });
  const graph = buildImportGraph(root);
  assert.deepEqual(graph.parseErrors, []);

  const leafSel = selectAffectedTests({ changedFiles: ['src/leaf.js'], graph });
  assert.equal(leafSel.fallbackToAll, false);
  assert.ok(leafSel.selectedTests.includes('test/cast-dyn.test.js'));

  const unrelatedSel = selectAffectedTests({ changedFiles: ['src/unrelated.js'], graph });
  assert.equal(unrelatedSel.fallbackToAll, false);
  assert.ok(unrelatedSel.selectedTests.includes('test/cast-dyn.test.js'));

  const exprScan = scanModuleImportsStrict("import(('a') + ('b'));");
  assert.equal(exprScan.ok, true);
  assert.deepEqual(exprScan.specifiers, []);
});

test('import and export aliases are not declarations', () => {
  const scan = scanModuleImportsStrict(`
    import { import as load } from './a.js';
    export { load as import };
    export * as import from './b.js';
    export { import as export } from './c.js';
    import('./d.js');
  `);
  assert.deepEqual(scan.errors, []);
  assert.deepEqual(scan.specifiers.map(s => s.specifier), ['./a.js', './b.js', './c.js', './d.js']);
});

test('tokenizer diagnostics allow valid template regex interpolations and report unterminated literals cleanly', () => {
  const valid = tokenizeJsWithDiagnostics('const s = `pre ${/\\s[a-z]/.test(v)} post`;');
  assert.deepEqual(valid.errors, []);

  const badBlock = tokenizeJsWithDiagnostics('/* unclosed');
  assert.equal(badBlock.errors.length, 1);

  const badStr = tokenizeJsWithDiagnostics("const a = 'unclosed\nconst b = 1;");
  assert.equal(badStr.errors.length, 1);

  const badTpl = tokenizeJsWithDiagnostics('const s = `open ${1 + 2');
  assert.ok(badTpl.errors.length >= 1);

  const nulScan = scanModuleImportsStrict('const a = 1;\0');
  assert.equal(nulScan.ok, false);
});

test('CLI arg parser validates flags, values, and rejects malformed --base or unknown options', () => {
  const ok = parseAffectedArgs(['--base=origin/main', '--dry-run', '--json', '--concurrency', '4', '--threshold=25']);
  assert.equal(ok.error, null);
  assert.equal(ok.base, 'origin/main');
  assert.equal(ok.dryRun, true);
  assert.equal(ok.json, true);
  assert.equal(ok.concurrency, 4);
  assert.equal(ok.threshold, 25);

  for (const badArgv of [
    ['--unknown'],
    ['--base', '--output=evil'],
    ['--base', ''],
    ['--concurrency', '0'],
    ['--concurrency', 'abc'],
    ['--concurrency', '65'],
    ['--threshold', '0'],
  ]) {
    const parsed = parseAffectedArgs(badArgv);
    assert.ok(parsed.error, `expected error for argv ${JSON.stringify(badArgv)}`);
  }

  const warnings = [];
  const code = runAffectedCli(['--base', '--output=evil'], { log: () => {}, warn: (m) => warnings.push(m) });
  assert.equal(code, 2);
  assert.match(warnings[0], /Invalid --base/);
});

test('real temp git repo integration: staged, unstaged, untracked, --base ref, and real node --test execution', (t) => {
  const cwd = makeSampleFixture(t);
  // Simulate a parent hook with its own index. No fixture command should use it.
  const parentIndex = process.env.GIT_INDEX_FILE;
  process.env.GIT_INDEX_FILE = path.join(cwd, '.git', 'parent-index');
  t.after(() => {
    if (parentIndex === undefined) delete process.env.GIT_INDEX_FILE;
    else process.env.GIT_INDEX_FILE = parentIndex;
  });
  const env = isolatedGitEnv();
  const fixture = {
    repoRoot: cwd,
    gitImpl: (...args) => spawnSync('git', args, { cwd, env, encoding: 'utf8', windowsHide: true }),
  };
  const git = (...args) =>
    execFileSync('git', args, { cwd, env, encoding: 'utf8', shell: false, stdio: ['ignore', 'pipe', 'pipe'] });
  const emptyHooks = path.join(cwd, 'empty-hooks');
  fs.mkdirSync(emptyHooks);
  const commitAll = (msg) => {
    git('add', '-A');
    git(
      '-c',
      `core.hooksPath=${emptyHooks}`,
      '-c',
      'commit.gpgsign=false',
      '-c',
      'user.name=Fixture',
      '-c',
      'user.email=fixture@example.invalid',
      'commit',
      '-qm',
      msg
    );
  };

  git('init', '-q');
  git('symbolic-ref', 'HEAD', 'refs/heads/main');
  git('config', 'core.autocrlf', 'false');
  commitAll('initial');

  // Clean working tree + clean main -> 0 changed files -> 0 tests without spawning node --test
  let spawnCount = 0;
  const cleanOut = [];
  const cleanCode = runAffectedCli(['--json'], {
    ...fixture,
    log: (m) => cleanOut.push(m),
    warn: () => {},
    runTests: () => {
      spawnCount++;
      return { status: 0 };
    },
  });
  assert.equal(cleanCode, 0);
  assert.equal(spawnCount, 0);
  assert.equal(JSON.parse(cleanOut[0]).selectedCount, 0);

  // Branch commit changing src/unrelated.js + fallback to main when working tree is clean
  git('checkout', '-qb', 'feat/work');
  writeRel(cwd, 'src/unrelated.js', 'export const UNRELATED = 42;\n// updated on branch\n');
  commitAll('update unrelated');

  const branchOut = [];
  const branchCode = runAffectedCli(['--dry-run', '--json'], {
    ...fixture,
    log: (m) => branchOut.push(m),
    warn: () => {},
  });
  assert.equal(branchCode, 0);
  const branchReport = JSON.parse(branchOut[0]);
  assert.equal(branchReport.mode, 'fallback-branch');
  assert.equal(branchReport.baseRef, 'main');
  assert.deepEqual(branchReport.changedFiles, ['src/unrelated.js']);
  assert.deepEqual(branchReport.selectedTests, [
    'test/unit/docs-env-vars.test.js',
    'test/unit/perf-startup.test.js',
    'test/unrelated.test.js',
  ]);

  // Staged + unstaged + untracked changes work together with --base main and execute real node --test
  writeRel(cwd, 'src/mid.js', "import { LEAF } from './leaf.js';\nexport const MID = LEAF + 1;\n// staged edit\n");
  git('add', 'src/mid.js');
  writeRel(cwd, 'src/leaf.js', 'export const LEAF = 1;\n// unstaged edit\n');
  writeRel(cwd, 'test/extra-new.test.js', "import test from 'node:test';\ntest('new', () => {});\n");

  const childEnv = { ...env };
  delete childEnv.NODE_TEST_CONTEXT;

  // Pin the child reporter so assertions do not depend on terminal glyphs or color.
  const runChild = (args, opts) => spawnSync(process.execPath, ['--test-reporter=tap', ...args], {
    ...opts,
    env: childEnv,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    shell: false,
    windowsHide: true,
  });
  const execLogs = [];
  let child;
  const runner = {
    ...fixture,
    log: (m) => execLogs.push(m),
    warn: (m) => assert.fail(m),
    runTests: (args, opts) => {
      child = runChild(args, opts);
      return child;
    },
  };
  const execCode = runAffectedCli(['--base', 'main', '--concurrency', '2'], runner);
  assert.equal(execCode, 0, child?.stderr);
  assert.match(execLogs[0], /4 changed file\(s\) \(base-diff: main\)/);
  assert.match(child.stdout, /^# tests [1-9]\d*$/m);
  assert.match(child.stdout, /^# fail 0$/m);

  // Failing affected test propagates non-zero exit code
  writeRel(
    cwd,
    'test/unrelated.test.js',
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('fail', () => assert.equal(1, 2));\n"
  );
  const failCode = runAffectedCli(['--base', 'HEAD'], runner);
  assert.equal(failCode, 1);
  assert.match(child.stdout, /^# fail 1$/m);

  // Malformed path in git diff output fails safe to full suite
  const malformedGitRes = collectChangedFiles({
    repoRoot: cwd,
    gitImpl: () => ({ status: 0, stdout: '../escape.js\0', stderr: '' }),
  });
  assert.equal(malformedGitRes.ok, true);
  const malformedSel = selectAffectedTests({
    changedFiles: malformedGitRes.files,
    graph: buildImportGraph(cwd),
  });
  assert.equal(malformedSel.fallbackToAll, true);
  assert.match(malformedSel.fallbackReason, /malformed changed path/);

  // Symlink / junction inside source tree fails safe to full suite
  fs.mkdirSync(path.join(cwd, 'src', 'real-sub'), { recursive: true });
  fs.symlinkSync(
    path.join(cwd, 'src', 'real-sub'),
    path.join(cwd, 'src', 'link-sub'),
    process.platform === 'win32' ? 'junction' : 'dir'
  );
  const symlinkGraph = buildImportGraph(cwd);
  assert.ok(symlinkGraph.parseErrors.some((e) => e.includes('unexpected symlink')));
  const symlinkSel = selectAffectedTests({ changedFiles: ['src/unrelated.js'], graph: symlinkGraph });
  assert.equal(symlinkSel.fallbackToAll, true);
  assert.match(symlinkSel.fallbackReason, /import graph parse error/);

  // Git unavailable falls back to full suite cleanly
  const badGitRes = collectChangedFiles({
    repoRoot: cwd,
    gitImpl: () => ({ status: 1, stdout: '', stderr: 'fatal', error: new Error('no git') }),
  });
  assert.equal(badGitRes.ok, false);
  assert.equal(badGitRes.fallbackReason, 'git diff unavailable');

  // Shallow clone where candidate ref resolves but three-dot diff fails must fail closed to full suite
  const shallowGitRes = collectChangedFiles({
    repoRoot: cwd,
    gitImpl: (...args) => {
      if (args.includes('rev-parse')) {
        return { status: 0, stdout: '0123456789abcdef0123456789abcdef01234567\n', stderr: '' };
      }
      if (args.includes('diff') && args.some((a) => a.includes('...'))) {
        return { status: 128, stdout: '', stderr: 'fatal: no merge base' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(shallowGitRes.ok, false);
  assert.match(shallowGitRes.fallbackReason, /branch comparison unavailable/);

  // Single-branch shallow checkout lacking both origin/main and main must fail closed to full suite
  const noBaseBranchRes = collectChangedFiles({
    repoRoot: cwd,
    gitImpl: (...args) => {
      if (args.includes('rev-parse') && args.some((a) => a.startsWith('HEAD'))) {
        return { status: 0, stdout: '0123456789abcdef0123456789abcdef01234567\n', stderr: '' };
      }
      if (args.includes('rev-parse')) {
        return { status: 128, stdout: '', stderr: 'unknown revision' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(noBaseBranchRes.ok, false);
  assert.match(noBaseBranchRes.fallbackReason, /no base branch/);

  const noHead = collectChangedFiles({
    repoRoot: cwd,
    gitImpl: (...args) => ({ status: args.includes('rev-parse') ? 1 : 0, stdout: '', stderr: '' }),
  });
  assert.equal(noHead.ok, false);
  assert.match(noHead.fallbackReason, /HEAD unavailable/);

  // Explicit --base where merge-base fails must fail closed to full suite instead of diffing tip directly
  const noMergeBaseRes = collectChangedFiles({
    repoRoot: cwd,
    base: 'origin/main',
    gitImpl: (...args) => {
      if (args.includes('rev-parse')) {
        return { status: 0, stdout: '0123456789abcdef0123456789abcdef01234567\n', stderr: '' };
      }
      if (args.includes('merge-base')) {
        return { status: 1, stdout: '', stderr: '' };
      }
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(noMergeBaseRes.ok, false);
  assert.match(noMergeBaseRes.fallbackReason, /merge-base unavailable/);
});

test('live repository graph parses cleanly with zero errors and resolves scripts/test-affected.mjs cleanly', () => {
  const graph = buildImportGraph(REPO_ROOT);
  assert.deepEqual(graph.parseErrors, []);
  assert.ok(graph.allTests.length > 100);
  assert.ok(graph.allTests.includes('test/unit/test-affected.test.js'));

  const sel = selectAffectedTests({ changedFiles: ['scripts/test-affected.mjs'], graph });
  assert.equal(sel.fallbackToAll, false);
  assert.deepEqual(sel.selectedTests, [
    'test/security/lint-codeql-workflow.test.js',
    'test/security/repo-slug-guard.test.js',
    'test/unit/ac-preflight-jev.test.js',
    'test/unit/test-affected.test.js',
    'test/unit/typecheck-coverage.test.js',
  ]);

  const script = selectAffectedTests({ changedFiles: ['scripts/ac-preflight-jev.mjs'], graph });
  assert.equal(script.fallbackToAll, false);
  assert.ok(script.selectedTests.includes('test/security/lint-codeql-workflow.test.js'));
  assert.ok(script.selectedTests.includes('test/security/repo-slug-guard.test.js'));

  // Parenthesized dynamic imports in command-loaders, subprocess scripts, and non-JS triggers resolve in live repo.
  const sbomSel = selectAffectedTests({ changedFiles: ['src/cli/sbom.js'], graph });
  assert.ok(sbomSel.selectedTests.includes('test/cli/sbom-repro.test.js'));

  // A literal script path here would count this selector test as a reader of the script.
  const scriptPath = (name) => `scripts/${name}.mjs`;
  const distroPath = scriptPath('verify-distro-pkg-manager');
  const distro = selectAffectedTests({ changedFiles: [distroPath], graph });
  assert.equal(distro.fallbackToAll, true);
  assert.equal(distro.fallbackReason, `unreached source module: ${distroPath}`);

  const bare = selectAffectedTests({ changedFiles: [scriptPath('verify-bare-distro-smoke')], graph });
  assert.equal(bare.fallbackToAll, false);
  assert.ok(bare.selectedTests.includes('test/integration/fuzz-monkey-runtime-invariants.test.js'));
  assert.ok(!bare.selectedTests.includes('test/integration/verify-distribution.test.js'));

  const flakeSel = selectAffectedTests({ changedFiles: ['scripts/flake-detector.mjs'], graph });
  assert.equal(flakeSel.fallbackToAll, false);
  assert.ok(flakeSel.selectedTests.includes('test/unit/nightly-qa.test.js'));

  // The registry also reaches src/skill-overlap.js. Check the actual closure before the threshold applies.
  const regSel = selectAffectedTests({ changedFiles: ['catalog/registry.json'], graph, maxTests: graph.allTests.length });
  assert.equal(regSel.fallbackToAll, false, regSel.fallbackReason);
  assert.ok(regSel.selectedTests.includes('test/doctor/doctor-bloat-auth-hooks.test.js'));
  assert.ok(regSel.selectedTests.includes('test/ecosystem/utility-worktrunk.test.js'));
  assert.ok(regSel.selectedTests.includes('test/ecosystem/mcp-config.test.js'));
  assert.ok(regSel.selectedTests.includes('test/ecosystem/discover-feeds.test.js'));
  assert.ok(regSel.selectedTests.includes('test/integration/e2e-lifecycle-smoke.test.js'));
  assert.ok(regSel.selectedTests.length < graph.allTests.length);

  for (const [file, readers] of [
    ['scripts/build-windows-launcher.mjs', ['platform/winget']],
    ['scripts/build-windows-zip.mjs', ['platform/winget']],
    ['scripts/e2e-mcp-smoke.mjs', ['ecosystem/mcp-wiring-e2e', 'unit/ci-triage-release']],
    ['test/fixtures/ci-triage-842/sample.json', ['unit/ci-triage-release']],
    ['man/hm.1', ['cli/cli-audits-safety', 'platform/winget']],
    ['.github/workflows/pr-ac-gate.yml', ['unit/pr-ac-gate-pending']],
    ['SECURITY.md', ['security/privacy-transparency', 'unit/ci-triage-release']],
    ['README.md', ['unit/ci-workflows-hardening']],
    ['src/api.js', ['unit/docs-freshness']],
    ['.github/workflows/weekly-mutation.yml', ['unit/weekly-mutation']],
    ['.github/workflows/ci.yml', ['platform/windows-ci-timeouts', 'unit/contract-baselines']],
    ['docs/ci.md', ['unit/pr-ac-gate-pending', 'integration/verify-distribution', 'unit/ci-triage-release', 'doctor/doctor-rule-quality']],
  ]) {
    const selection = selectAffectedTests({ changedFiles: [file], graph });
    assert.equal(selection.fallbackToAll, false);
    for (const reader of readers) {
      assert.ok(selection.selectedTests.includes(`test/${reader}.test.js`), `${file} must select ${reader}`);
    }
  }
  const docsCheck = selectAffectedTests({ changedFiles: ['scripts/docs-check.mjs'], graph });
  assert.equal(docsCheck.fallbackToAll, false);
  for (const name of ['unit/api-dts-docs', 'unit/ci-triage-release', 'security/trust-index']) {
    assert.ok(docsCheck.selectedTests.includes(`test/${name}.test.js`), name);
  }

  const ciSel = selectAffectedTests({ changedFiles: ['.github/workflows/ci.yml'], graph });
  assert.equal(ciSel.fallbackToAll, false);
  assert.ok(ciSel.selectedTests.includes('test/security/trust-index.test.js'));
  assert.ok(ciSel.selectedTests.includes('test/tui/ux-qa.test.js'));
  assert.ok(ciSel.selectedTests.includes('test/unit/tooling-typecheck.test.js'));
  assert.ok(ciSel.selectedTests.includes('test/unit/tooling-oxlint.test.js'));
  assert.ok(ciSel.selectedTests.includes('test/unit/cobertura-coverage.test.js'));

  const readmeSel = selectAffectedTests({ changedFiles: ['README.md'], graph });
  assert.equal(readmeSel.fallbackToAll, false);
  assert.ok(readmeSel.selectedTests.includes('test/security/trust-index.test.js'));

  // Subprocess CLI smoke test on live repo with --help and --dry-run --json
  const childEnv = { ...process.env };
  delete childEnv.NODE_TEST_CONTEXT;

  const helpRes = spawnSync(process.execPath, ['scripts/test-affected.mjs', '--help'], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(helpRes.status, 0);
  assert.match(helpRes.stdout, /npm run test:affected/);

  const dryRes = spawnSync(process.execPath, ['scripts/test-affected.mjs', '--dry-run', '--json'], {
    cwd: REPO_ROOT,
    env: childEnv,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  assert.equal(dryRes.status, 0);
  const dryJson = JSON.parse(dryRes.stdout);
  assert.deepEqual(dryJson.parseErrors, []);
  assert.equal(dryJson.totalTests, graph.allTests.length);
});
