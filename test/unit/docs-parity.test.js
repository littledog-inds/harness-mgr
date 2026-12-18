// #1188: unit and contract tests for unified docs:check / docs:generate,
// bidirectional CLI flag parity, man/hm.1 env & exit-code parity,
// Doctor --fix tier parity, and docs_only CI coverage.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  CLI_FLAG_DOC_ALLOWLIST,
  checkCliFlagParity,
  checkDoctorFixTierParity,
  checkManParity,
  extractCliDocExitCodes,
  extractConfigDocEnvVars,
  extractDocumentedCliFlags,
  extractDocumentedDoctorFixKinds,
  extractDocumentedGlobalFlags,
  runAllDocsParityChecks,
} from '../../scripts/lib/docs-parity.mjs';
import {
  DOCS_CHECK_SCRIPT_STEPS,
  DOCS_CONTRACT_TEST_FILES,
  runDocsCheck,
  runDocsCheckCli,
} from '../../scripts/docs-check.mjs';
import {
  DOCS_GENERATE_STEPS,
  runDocsGenerateCli,
} from '../../scripts/docs-generate.mjs';
import { ENVIRONMENT_SPECS, EXIT_STATUS_SPECS } from '../../scripts/generate-man.mjs';
import { classifyChangedFiles, NON_HOSTILE_SCRIPTS } from '../../scripts/ci-changes.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const read = (...parts) => fs.readFileSync(path.join(REPO_ROOT, ...parts), 'utf8');

function extractJobBlock(yml, jobName) {
  const normalized = yml.replace(/\r\n/g, '\n');
  const start = normalized.indexOf(`\n  ${jobName}:\n`);
  assert.ok(start >= 0, `expected job "${jobName}" in workflow`);
  const rest = normalized.slice(start + 1);
  const nextJob = rest.slice(1).search(/\n  [a-z][a-z0-9-]*:\n/i);
  return nextJob >= 0 ? rest.slice(0, nextJob + 1) : rest;
}

// ---------------------------------------------------------------------------
// 1. Live repository parity checks
// ---------------------------------------------------------------------------

test('#1188: live repository passes all CLI flag, man env/exit, and Doctor fixer-tier parity checks', () => {
  const res = runAllDocsParityChecks({ repoRoot: REPO_ROOT });
  assert.equal(res.ok, true, res.errors.join('\n'));
  assert.ok(res.cliFlags.globalCount >= 20, `expected >= 20 global flags, got ${res.cliFlags.globalCount}`);
  assert.ok(res.cliFlags.subcommandFlagCount >= 100, `expected >= 100 command flags, got ${res.cliFlags.subcommandFlagCount}`);
  assert.ok(res.man.envCount >= 35, `expected >= 35 man env vars, got ${res.man.envCount}`);
  assert.ok(res.man.exitCodeCount >= 6, `expected >= 6 man exit codes, got ${res.man.exitCodeCount}`);
  assert.ok(res.doctorFixTiers.tier1Count >= 9, `expected >= 9 Tier 1 kinds, got ${res.doctorFixTiers.tier1Count}`);
  assert.ok(res.doctorFixTiers.tier2Count >= 10, `expected >= 10 Tier 2 kinds, got ${res.doctorFixTiers.tier2Count}`);
  assert.deepEqual(Object.keys(CLI_FLAG_DOC_ALLOWLIST), []);
});

// ---------------------------------------------------------------------------
// 2. Bidirectional CLI flag parity unit tests (injected drift)
// ---------------------------------------------------------------------------

test('#1188: checkCliFlagParity catches missing global, root, and subcommand flags, stale doc flags, and allowlist misuse', () => {
  const sampleDoc = [
    '# CLI Reference',
    '',
    '## Global options',
    '| Flag | Description |',
    '|---|---|',
    '| `-h`, `--help` | Show help |',
    '| `--json` | JSON output |',
    '',
    '## Commands',
    '| Command | Description |',
    '|---|---|',
    '| `hm` | Root with `--root-opt` |',
    '| `hm status [--fresh]` | Status |',
    '| `hm doctor [--fix]` | Doctor |',
    'External tool flags like `brew install --cask foo` and `fnm install --lts` are ignored.',
    '```sh',
    'hm status --only-in-fence',
    '```',
  ].join('\r\n');

  const baseInput = {
    cliRefText: sampleDoc,
    globalFlags: ['-h', '--help'],
    rootAllowedFlags: ['-h', '--help', '--json', '--root-opt'],
    commandSpecs: [
      { name: 'status', allowedFlags: ['--fresh', '--json'] },
      { name: 'doctor', allowedFlags: ['--fix', '--deprecated-flag'] },
    ],
    flagDescriptions: {
      '--deprecated-flag': 'Deprecated: use --fix instead',
    },
    allowlist: {},
  };

  assert.deepEqual([...extractDocumentedGlobalFlags(sampleDoc)].sort(), ['--help', '--json', '-h']);
  const extracted = extractDocumentedCliFlags(sampleDoc);
  assert.equal(extracted.allFlags.has('--only-in-fence'), false);
  assert.equal(extracted.longFlags.has('--cask'), false);
  assert.equal(extracted.longFlags.has('--lts'), false);

  const okRes = checkCliFlagParity(baseInput);
  assert.equal(okRes.ok, true, okRes.errors.join('\n'));

  // Missing global flag
  const missingGlobal = checkCliFlagParity({
    ...baseInput,
    globalFlags: ['-h', '--help', '--trace-net'],
  });
  assert.equal(missingGlobal.ok, false);
  assert.match(missingGlobal.errors.join('\n'), /global flag "--trace-net" is missing/);

  // Missing subcommand flag
  const missingSub = checkCliFlagParity({
    ...baseInput,
    commandSpecs: [
      { name: 'status', allowedFlags: ['--fresh', '--json', '--missing-sub'] },
      { name: 'doctor', allowedFlags: ['--fix'] },
    ],
  });
  assert.equal(missingSub.ok, false);
  assert.match(missingSub.errors.join('\n'), /CLI flag "--missing-sub" \(used by status\) is missing/);

  // Missing root flag
  const missingRoot = checkCliFlagParity({
    ...baseInput,
    rootAllowedFlags: ['-h', '--help', '--json', '--root-opt', '--root-secret'],
  });
  assert.equal(missingRoot.ok, false);
  assert.match(missingRoot.errors.join('\n'), /CLI flag "--root-secret" \(used by \(root\)\) is missing/);

  // Stale flag documented in docs/cli-reference.md but removed from CLI specs
  const staleDoc = checkCliFlagParity({
    ...baseInput,
    cliRefText: `${sampleDoc}\nAlso supports \`--ghost-flag\`.\n`,
  });
  assert.equal(staleDoc.ok, false);
  assert.match(staleDoc.errors.join('\n'), /documented flag "--ghost-flag".*not in GLOBAL_FLAGS/);

  // Valid allowlist entry suppresses missing-flag error
  const allowlisted = checkCliFlagParity({
    ...baseInput,
    commandSpecs: [
      { name: 'status', allowedFlags: ['--fresh', '--json', '--internal-flag'] },
      { name: 'doctor', allowedFlags: ['--fix'] },
    ],
    allowlist: { '--internal-flag': 'Internal test-only hook flag' },
  });
  assert.equal(allowlisted.ok, true, allowlisted.errors.join('\n'));

  // Stale, overlapping, and reason-less allowlist entries fail
  const badAllowlist = checkCliFlagParity({
    ...baseInput,
    allowlist: {
      '--stale-allow': 'Removed flag',
      '--fresh': 'Already documented',
      '--help': 'no',
    },
  });
  assert.equal(badAllowlist.ok, false);
  const badText = badAllowlist.errors.join('\n');
  assert.match(badText, /stale allowlist entry "--stale-allow"/);
  assert.match(badText, /allowlist entry "--fresh" is already documented/);
  assert.match(badText, /allowlist entry "--help" requires a descriptive reason/);
});

// ---------------------------------------------------------------------------
// 3. Man page env var & exit code parity unit tests (injected drift)
// ---------------------------------------------------------------------------

test('#1188: checkManParity catches missing, stale, duplicate, and undocumented env vars and exit codes', () => {
  const sampleConfigDoc = [
    '# Configuration',
    '## Environment variables and precedence',
    '| Variable | Effect |',
    '|---|---|',
    '| `NO_COLOR`, `HM_NO_COLOR` | Disable color |',
    '| `TERM=dumb` | Fallback |',
    '| `HM_OSC_PROGRESS=0\\|1` | Progress |',
    '## Next section',
    '| `HM_IGNORED_VAR` | Outside env table |',
  ].join('\r\n');

  const sampleCliDoc = [
    '# CLI Reference',
    '## Exit codes',
    '| Code | Meaning |',
    '|---|---|',
    '| `0` | Success |',
    '| `1` | Failure |',
    '| `2` | Usage |',
    '| `129` | SIGHUP |',
    '## Global options',
  ].join('\r\n');

  assert.deepEqual([...extractConfigDocEnvVars(sampleConfigDoc)].sort(), [
    'HM_NO_COLOR',
    'HM_OSC_PROGRESS',
    'NO_COLOR',
    'TERM',
  ]);
  assert.deepEqual([...extractCliDocExitCodes(sampleCliDoc)].sort((a, b) => Number(a) - Number(b)), [
    '0',
    '1',
    '2',
    '129',
  ]);

  const validEnvSpecs = [
    { name: 'NO_COLOR', description: 'Disable color.' },
    { name: 'HM_NO_COLOR', description: 'Disable color alias.' },
    { name: 'TERM', description: 'Terminal type.' },
    { name: 'HM_OSC_PROGRESS', description: 'OSC progress.' },
  ];
  const validExitSpecs = [
    { code: '0', description: 'Success.' },
    { code: '1', description: 'Failure.' },
    { code: '2', description: 'Usage error.' },
    { code: '129', description: 'SIGHUP.' },
  ];

  const passRes = checkManParity({
    configDocText: sampleConfigDoc,
    cliRefText: sampleCliDoc,
    environmentSpecs: validEnvSpecs,
    exitStatusSpecs: validExitSpecs,
  });
  assert.equal(passRes.ok, true, passRes.errors.join('\n'));

  // Inject missing env var, stale env var, missing exit code, stale exit code, duplicates, empty desc
  const driftRes = checkManParity({
    configDocText: sampleConfigDoc,
    cliRefText: sampleCliDoc,
    environmentSpecs: [
      { name: 'NO_COLOR', description: 'Disable color.' },
      { name: 'NO_COLOR', description: '' },
      { name: 'TERM', description: 'Terminal type.' },
      { name: 'HM_STALE_MAN_VAR', description: 'No longer in docs.' },
    ],
    exitStatusSpecs: [
      { code: '0', description: 'Success.' },
      { code: '1', description: 'Failure.' },
      { code: '2', description: 'Usage error.' },
      { code: '99', description: 'Removed exit code.' },
    ],
  });
  assert.equal(driftRes.ok, false);
  const driftText = driftRes.errors.join('\n');
  assert.match(driftText, /env var "HM_NO_COLOR" in docs\/configuration\.md is missing from ENVIRONMENT_SPECS/);
  assert.match(driftText, /env var "HM_OSC_PROGRESS" in docs\/configuration\.md is missing from ENVIRONMENT_SPECS/);
  assert.match(driftText, /env var "HM_STALE_MAN_VAR" in ENVIRONMENT_SPECS is not documented/);
  assert.match(driftText, /duplicate ENVIRONMENT_SPECS entry "NO_COLOR"/);
  assert.match(driftText, /ENVIRONMENT_SPECS entry "NO_COLOR" is missing a description/);
  assert.match(driftText, /exit code "129" in docs\/cli-reference\.md is missing from EXIT_STATUS_SPECS/);
  assert.match(driftText, /exit code "99" in EXIT_STATUS_SPECS is not documented/);

  // Verify live generated man/hm.1 includes SIGHUP 129 and every ENVIRONMENT_SPECS variable
  const manText = read('man', 'hm.1');
  assert.ok(manText.includes('.B 129\n'), 'man/hm.1 must include exit status 129');
  for (const spec of ENVIRONMENT_SPECS) {
    assert.ok(manText.includes(`.B ${spec.name}\n`), `man/hm.1 must include env var ${spec.name}`);
  }
  for (const spec of EXIT_STATUS_SPECS) {
    assert.ok(manText.includes(`.B ${spec.code}\n`), `man/hm.1 must include exit code ${spec.code}`);
  }
});

// ---------------------------------------------------------------------------
// 4. Doctor --fix tier parity unit tests (injected drift)
// ---------------------------------------------------------------------------

test('#1188: checkDoctorFixTierParity catches missing, stale, and mis-tiered Tier 1 and Tier 2 fixer kinds', () => {
  const sampleCliDoc = [
    '| `hm doctor` | | `--fix` runs Tier 1 safe-auto fixes (`auth-perms`, `path`) and more. Confirmed Tier 2 fixes include `mcp-windows`, `skill-overlap`, and `node-eol`, with redacted previews. |',
  ].join('\n');

  const extracted = extractDocumentedDoctorFixKinds(sampleCliDoc);
  assert.equal(extracted.foundTier1, true);
  assert.equal(extracted.foundTier2, true);
  assert.deepEqual([...extracted.tier1].sort(), ['auth-perms', 'path']);
  assert.deepEqual([...extracted.tier2].sort(), ['mcp-windows', 'node-eol', 'skill-overlap']);

  const validTiers = {
    'auth-perms': 'safe-auto',
    path: 'safe-auto',
    'mcp-windows': 'confirm-with-diff',
    'skill-overlap': 'confirm-with-diff',
    'node-eol': 'confirm-with-diff',
    'config-syntax': 'manual-guided',
  };
  assert.equal(checkDoctorFixTierParity({ cliRefText: sampleCliDoc, fixTierByKind: validTiers }).ok, true);

  // Inject missing Tier 1 kind, missing Tier 2 kind, and stale/mis-tiered documented kinds
  const driftedDoc =
    '| `hm doctor` | | `--fix` runs Tier 1 safe-auto fixes (`auth-perms`, `ghost-tier1`) and more. Confirmed Tier 2 fixes include `mcp-windows`, `stale-tier2`, and `config-syntax`, with redacted previews. |';
  const driftRes = checkDoctorFixTierParity({
    cliRefText: driftedDoc,
    fixTierByKind: validTiers,
  });
  assert.equal(driftRes.ok, false);
  const driftText = driftRes.errors.join('\n');
  assert.match(driftText, /Tier 1 \(safe-auto\) kind "path".*missing/);
  assert.match(driftText, /documented Tier 1 kind "ghost-tier1".*not a safe-auto kind/);
  assert.match(driftText, /Tier 2 \(confirm-with-diff\) kind "skill-overlap".*missing/);
  assert.match(driftText, /Tier 2 \(confirm-with-diff\) kind "node-eol".*missing/);
  assert.match(driftText, /documented Tier 2 kind "stale-tier2".*not a confirm-with-diff kind/);
  assert.match(driftText, /documented Tier 2 kind "config-syntax".*not a confirm-with-diff kind/);

  // Missing prose sections fail cleanly
  const missingSections = checkDoctorFixTierParity({ cliRefText: '# Empty', fixTierByKind: validTiers });
  assert.equal(missingSections.ok, false);
  assert.match(missingSections.errors.join('\n'), /could not locate "Tier 1 safe-auto fixes/);
  assert.match(missingSections.errors.join('\n'), /could not locate "Confirmed Tier 2 fixes include/);
});

// ---------------------------------------------------------------------------
// 5. Unified docs:generate / docs:check runner & CI wiring contracts
// ---------------------------------------------------------------------------

test('#1188: docs:generate and docs:check CLIs handle --help, invalid args, step ordering, and failures', () => {
  const pkg = JSON.parse(read('package.json'));
  assert.deepEqual(pkg.dependencies, {}, 'package.json must keep zero runtime dependencies');
  assert.equal(pkg.scripts['docs:check'], 'node ./scripts/docs-check.mjs');
  assert.equal(pkg.scripts['docs:generate'], 'node ./scripts/docs-generate.mjs');

  assert.equal(runDocsGenerateCli(['--help']).exitCode, 0);
  assert.equal(runDocsGenerateCli(['--bogus']).exitCode, 2);
  assert.equal(runDocsCheckCli(['--help']).exitCode, 0);
  assert.equal(runDocsCheckCli(['--bogus']).exitCode, 2);

  // Mock runner verifies docs:generate runs all 4 generators in order
  const genCalls = [];
  const genOk = runDocsGenerateCli([], {
    repoRoot: REPO_ROOT,
    runner: (_cmd, args) => {
      genCalls.push(path.relative(REPO_ROOT, args[0]).split(path.sep).join('/'));
      return { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(genOk.exitCode, 0);
  assert.deepEqual(genCalls, DOCS_GENERATE_STEPS.map((s) => s.script));

  // docs:generate stops on failure and returns exit 1
  const genFail = runDocsGenerateCli([], {
    repoRoot: REPO_ROOT,
    runner: (_cmd, args) => {
      const rel = path.relative(REPO_ROOT, args[0]).split(path.sep).join('/');
      return rel.includes('generate-api-docs')
        ? { status: 1, stdout: '', stderr: 'simulated failure\n' }
        : { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(genFail.exitCode, 1);
  assert.match(genFail.stderr, /api:docs: FAIL/);

  // Mock runner verifies docs:check runs every script check, parity check, and doc contract test suite
  const checkCalls = [];
  const checkOk = runDocsCheck({
    repoRoot: REPO_ROOT,
    runner: (_cmd, args) => {
      checkCalls.push(args.map((a) => (path.isAbsolute(a) ? path.relative(REPO_ROOT, a).split(path.sep).join('/') : a)));
      return { status: 0, stdout: 'OK', stderr: '' };
    },
  });
  assert.equal(checkOk.ok, true, JSON.stringify(checkOk.steps, null, 2));
  assert.deepEqual(
    checkOk.steps.map((s) => s.name),
    [...DOCS_CHECK_SCRIPT_STEPS.map((s) => s.name), 'config-parity', 'narrative-docs', 'docs-parity', 'doc-tests']
  );
  const testCall = checkCalls.at(-1);
  assert.ok(testCall.includes('--test'));
  for (const testFile of DOCS_CONTRACT_TEST_FILES) {
    assert.ok(testCall.includes(testFile), `docs:check must run ${testFile}`);
    assert.ok(fs.existsSync(path.join(REPO_ROOT, testFile)), `${testFile} must exist`);
  }

  // docs:check returns exit 1 when any sub-check fails
  const checkFail = runDocsCheckCli([], {
    repoRoot: REPO_ROOT,
    skipTests: true,
    runner: (_cmd, args) => {
      const rel = path.relative(REPO_ROOT, args[0]).split(path.sep).join('/');
      return rel.includes('capture-screenshot')
        ? { status: 1, stdout: '', stderr: 'screenshot drift\n' }
        : { status: 0, stdout: '', stderr: '' };
    },
  });
  assert.equal(checkFail.exitCode, 1);
  assert.match(checkFail.stderr, /screenshots FAILED/);
});

test('#1188: ci.yml (including docs_only PRs), release.yml, and docs wire and document docs:check and docs:generate', () => {
  const ciYml = read('.github', 'workflows', 'ci.yml');
  const staticAnalysis = extractJobBlock(ciYml, 'static-analysis');
  assert.doesNotMatch(staticAnalysis, /\n {4}if:/, 'static-analysis must always run (including docs_only PRs, push, merge_group)');
  assert.match(staticAnalysis, /HM_REQUIRE_TSC:\s*['"]?1['"]?\s*\n\s*run:\s*npm run docs:check/);

  // Verify docs_only PRs still run static-analysis while skipping heavy runtime test job
  const docsOnlyCls = classifyChangedFiles(['docs/configuration.md', 'docs/cli-reference.md', 'man/hm.1']);
  assert.equal(docsOnlyCls.docs_only, true);
  assert.ok(NON_HOSTILE_SCRIPTS.has('scripts/docs-check.mjs'));
  assert.ok(NON_HOSTILE_SCRIPTS.has('scripts/docs-generate.mjs'));
  assert.ok(NON_HOSTILE_SCRIPTS.has('scripts/lib/docs-parity.mjs'));

  // All 8 doc contract suites (including previously omitted env-vars, freshness, tui-keybindings) are in DOCS_CONTRACT_TEST_FILES
  for (const suite of [
    'test/unit/docs-structure.test.js',
    'test/unit/docs-commands-validation.test.js',
    'test/unit/ci-docs-sync.test.js',
    'test/ecosystem/mcp-docs-sync.test.js',
    'test/unit/docs-env-vars.test.js',
    'test/unit/docs-freshness.test.js',
    'test/tui/docs-tui-keybindings.test.js',
    'test/unit/docs-parity.test.js',
  ]) {
    assert.ok(DOCS_CONTRACT_TEST_FILES.includes(suite), `DOCS_CONTRACT_TEST_FILES must include ${suite}`);
  }

  // release.yml validate job runs npm run docs:check with HM_REQUIRE_TSC: '1'
  const releaseYml = read('.github', 'workflows', 'release.yml');
  const validateJob = extractJobBlock(releaseYml, 'validate');
  assert.match(validateJob, /HM_REQUIRE_TSC:\s*['"]?1['"]?\s*\n\s*run:\s*npm run docs:check/);

  // docs/ci.md, CONTRIBUTING.md, and README.md document both docs:check and docs:generate
  for (const docFile of ['docs/ci.md', 'CONTRIBUTING.md', 'README.md']) {
    const text = read(docFile);
    assert.ok(text.includes('npm run docs:check'), `${docFile} must document npm run docs:check`);
    assert.ok(text.includes('npm run docs:generate'), `${docFile} must document npm run docs:generate`);
  }
});
