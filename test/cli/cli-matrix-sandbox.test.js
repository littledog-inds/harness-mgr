import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { fileURLToPath } from 'node:url';

import {
  DEFAULT_REPO_ROOT,
  parseMatrixArgs,
  formatMatrixHelp,
  redactExcerpt,
  computeFindingFingerprint,
  detectAnsiEscapes,
  detectNonAscii,
  detectStackTrace,
  evaluateJsonOutput,
  extractManMetadata,
  extractHelpOutputMetadata,
  extractReadmeInvocations,
  extractCliMetadataFromSource,
  runParityChecks,
  createIsolatedSandbox,
  runHmSubprocess,
  stopActiveMatrixProcesses,
  buildBugReportPlans,
  executeBugFiling,
  formatHumanReport,
  MatrixUsageError,
  splitShellSegments,
  killProcessTree,
  expectedWslShutdownDryRunExit,
  queriesRealWsl,
  buildExecutionMatrix,
  validateMatrixFilters,
  runExecutionMatrix,
  runCliMatrix,
  DEFAULT_MAX_OUTPUT_BYTES,
  detectAsciiModeViolations,
  extractCompletionTopLevelCommands,
  listDescendantPids,
  resolveTrustedWslExe,
  resolveTrustedTaskkillExe,
  WSL_DRY_RUN_PROBE_QUERIES,
  HOST_ISOLATION_SKIP_REASON,
  resolveTrustedPsExe,
  filterSameLiveProcesses,
  GH_CALL_TIMEOUT_MS,
  WSL_PROBE_TIMEOUT_MS,
  DEFAULT_PIPE_DRAIN_MS,
  FLAG_COVERAGE_SKIPS,
  evaluateFlagCoverage,
} from '../../scripts/cli-matrix.mjs';
import { scanLeftoverArtifacts } from '../../src/scanner.js';
import { disableV8CoverageForChildren } from '../../scripts/lib/v8-coverage-env.mjs';
import { getInstalledUtilities, getInstalledUtilitiesAsync, scanInstalledUtilities } from '../../src/utilities.js';
import { rmTemp } from '../helpers/rm-temp.js';
import { waitForCondition } from '../helpers/wait-for.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');

function writeFixtureFiles(rootDir, files) {
  for (const [relPath, content] of Object.entries(files)) {
    const full = path.join(rootDir, relPath);
    fs.mkdirSync(path.dirname(full), { recursive: true });
    fs.writeFileSync(full, content, 'utf8');
  }
}

test('cli-matrix-373: parseMatrixArgs validates flags, values, and help', () => {
  const defaults = parseMatrixArgs([]);
  assert.equal(defaults.error, null);
  assert.equal(defaults.help, false);
  assert.equal(defaults.json, false);
  assert.equal(defaults.only, 'all');
  assert.equal(defaults.concurrency, 6);
  assert.equal(defaults.fileBugs, false);
  assert.equal(defaults.dryRun, false);

  const custom = parseMatrixArgs([
    '--json',
    '--only=parity',
    '--command',
    'Doctor',
    '--concurrency',
    '4',
    '--timeout-ms=15000',
    '--file-bugs',
    '-n',
  ]);
  assert.equal(custom.error, null);
  assert.equal(custom.json, true);
  assert.equal(custom.only, 'parity');
  assert.equal(custom.command, 'doctor');
  assert.equal(custom.concurrency, 4);
  assert.equal(custom.timeoutMs, 15000);
  assert.equal(custom.fileBugs, true);
  assert.equal(custom.dryRun, true);

  assert.equal(parseMatrixArgs(['--help']).help, true);
  assert.ok(formatMatrixHelp().includes('--file-bugs'));

  assert.ok(parseMatrixArgs(['--only', 'bogus']).error);
  assert.ok(parseMatrixArgs(['--concurrency', '99']).error);
  assert.ok(parseMatrixArgs(['--timeout-ms', '50']).error);
  assert.ok(parseMatrixArgs(['--command']).error);
  assert.ok(parseMatrixArgs(['--unknown-opt']).error);
});

test('cli-matrix-373: contract evaluators catch ANSI, non-ASCII, stack traces, and invalid JSON', () => {
  // ANSI detection
  assert.equal(detectAnsiEscapes('plain text\nline 2').hasAnsi, false);
  const csi = detectAnsiEscapes('\x1b[31mred\x1b[0m');
  assert.equal(csi.hasAnsi, true);
  assert.ok(csi.count >= 2);
  const osc = detectAnsiEscapes('\x1b]8;;https://example.com\x07link\x1b]8;;\x07');
  assert.equal(osc.hasAnsi, true);

  // ASCII detection
  assert.equal(detectNonAscii('ASCII only! 0-9 A-Z\t\r\n').ok, true);
  const nonAscii = detectNonAscii('line 1 ok\nSummary: 1 · 2 — ok…\n');
  assert.equal(nonAscii.ok, false);
  assert.equal(nonAscii.offendingCount, 3);
  assert.deepEqual(
    nonAscii.uniqueChars.map((c) => c.codePoint),
    ['U+00B7', 'U+2014', 'U+2026']
  );
  assert.ok(nonAscii.firstLine.includes('Summary:'));

  // Stack trace detection
  assert.equal(detectStackTrace('Error: Unknown option "--bad"').hasStackTrace, false);
  assert.equal(detectStackTrace('TypeError: Cannot read properties of undefined').hasStackTrace, true);
  assert.equal(
    detectStackTrace('Error: boom\n    at main (file:///repo/bin/hm.js:12:5)').hasStackTrace,
    true
  );

  // JSON evaluator
  assert.equal(evaluateJsonOutput('{"ok": true}\n', '', 0, [0]).ok, true);
  assert.equal(evaluateJsonOutput('prefix\n{"ok": true}', '', 0, [0]).ok, false);
  assert.equal(evaluateJsonOutput('\x1b[32m{"ok":true}\x1b[0m', '', 0, [0]).ok, false);
  assert.equal(evaluateJsonOutput('', '', 0, [0]).ok, false);
  assert.equal(evaluateJsonOutput('{"ok": true}', '', 1, [0]).ok, false);
  assert.equal(evaluateJsonOutput('{"ok": true}', '', 1, [0, 1]).ok, true);
});

test('cli-matrix-373: redaction scrubs home paths, sandbox paths, and synthetic secrets; fingerprints preserve flag case', () => {
  const fakeApiKey = ['sk', 'ant', 'matrixtesttoken1234567890'].join('-');
  const fakeGhToken = ['ghp', 'a1b2c3d4e5f6g7h8i9j0'].join('_');
  const raw = [
    `Error reading C:\\Users\\alice\\secret.json and /home/bob/.config/hm`,
    `Sandbox: /tmp/hm-sandbox-xyz/config.json`,
    `Repo: /work/harness-mgr/bin/hm.js`,
    `Authorization: Bearer supersecretvalue12345`,
    `key=${fakeApiKey} gh=${fakeGhToken}`,
  ].join('\n');

  const redacted = redactExcerpt(raw, {
    sandboxRoot: '/tmp/hm-sandbox-xyz',
    repoRoot: '/work/harness-mgr',
    maxChars: 1000,
  });

  assert.equal(redacted.includes('alice'), false);
  assert.equal(redacted.includes('bob'), false);
  assert.equal(redacted.includes('hm-sandbox-xyz'), false);
  assert.equal(redacted.includes('supersecretvalue12345'), false);
  assert.equal(redacted.includes(fakeApiKey), false);
  assert.equal(redacted.includes(fakeGhToken), false);
  assert.ok(redacted.includes('<SANDBOX>'));
  assert.ok(redacted.includes('<REPO>'));
  assert.ok(redacted.includes('<HOME>'));

  // Deterministic fingerprinting & case preservation for -v vs -V
  const fp1 = computeFindingFingerprint({ category: 'parity', command: 'status', option: '-v', rule: 'global-flag' });
  const fp2 = computeFindingFingerprint({ category: 'parity', command: 'status', option: '-v', rule: 'global-flag' });
  const fpUpper = computeFindingFingerprint({ category: 'parity', command: 'status', option: '-V', rule: 'global-flag' });
  assert.equal(fp1, fp2);
  assert.match(fp1, /^cli-matrix:[0-9a-f]{12}$/);
  assert.notEqual(fp1, fpUpper);
});

test('cli-matrix-373: parity extractor detects all doc/implementation drift classes on synthetic fixture', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-parity-fixture-'));
  try {
    writeFixtureFiles(tmpDir, {
      'src/cli/shared.js': `
export const GLOBAL_FLAGS = ['-h', '--help', '--ascii'];
export const FLAG_DESCRIPTIONS = {
  '-h': 'Help',
  '--help': 'Help',
  '--ascii': 'ASCII mode',
  '--json': 'JSON output',
};
export const COMMAND_SPECS = [
  {
    name: 'alpha',
    aliases: ['a'],
    summary: 'Alpha command',
    usage: 'hm alpha [--json] [--ghost-usage-flag]',
    allowedFlags: ['--json', '--undescribed'],
    subactions: [],
    examples: ['hm alpha --json'],
  },
  {
    name: 'beta',
    aliases: [],
    summary: 'Beta command (missing dispatch & man)',
    usage: 'hm beta',
    allowedFlags: [],
    subactions: [],
    examples: [],
  },
];
export const ROOT_ALLOWED_FLAGS = new Set([...GLOBAL_FLAGS, '--root-only']);
export function parseCliArgs(argv) {
  for (const a of argv) {
    if (a.startsWith('--limit=')) {}
    else if (a.startsWith('--diff=')) {}
    else if (a.startsWith('--missed-comp=')) {}
  }
  return {};
}
`,
      'bin/hm.js': `
switch (spec.name) {
  case 'alpha': break;
  case 'orphan': break;
}
if (flags.has('--undocumented-impl')) {}
`,
      'man/hm.1': `
.SH GLOBAL OPTIONS
.TP
.B \\-h
Help
.TP
.B \\-\\-help
Help
.SH COMMANDS
.TP
.B hm alpha [\\-\\-json]
Alpha command
.br
\\fBOptions:\\fR \\-\\-json (JSON output)
`,
      'README.md': `
# Demo
Run \`hm alpha --json\` or \`hm alpha --bad-readme-flag\`.
\`\`\`bash
hm nonexistent-cmd --json
hm --bad-root-flag
\`\`\`
`,
    });

    const liveRootHelp = `
harness-mgr (hm) v1.0.0

Usage:
  hm alpha [--json]    Alpha command

Global Options:
  --help               Show help
`;
    const liveHelpByCmd = new Map([
      [
        'alpha',
        `
hm alpha — Alpha command

Usage:
  hm alpha [--json]

Options:
  --json          JSON output
  --very-long-fl… Truncated option
  --phantom-flag  Not in allowedFlags

Global Options:
  -h, --help      Show help
`,
      ],
      [
        'beta',
        `
harness-mgr (hm) v1.0.0
Usage:
  hm alpha
`,
      ],
    ]);

    const res = runParityChecks({
      repoRoot: tmpDir,
      liveRootHelp,
      liveHelpByCmd,
      liveCompletions: {
        // `beta` appears in each script, but never in the top-level candidate list (R2 P2#7)
        pwsh: "$subcommands = [ordered]@{\n  'alpha' = 'Alpha command'\n}\n$subcommandFlags = @{\n  'beta' = @('--json')\n}\nif ($tok -eq '--limit') { $skipNext = $true; continue }\nif ($tok -eq '--diff') { $optionalValue = $true; continue }",
        bash: '# beta is not offered\nlocal commands="alpha"\ncase "$cmd" in beta) ;; esac\ncase "${COMP_WORDS[i]}" in\n  --limit|--diff|--missed-comp)\n    skip=1 ;;\nesac',
        zsh: "commands=(\n  'alpha:Alpha command (not beta)'\n)\n# 'beta:Beta command'",
      },
    });

    const rules = new Set(res.findings.map((f) => `${f.rule}:${f.command}:${f.option}`));

    // 1. Dispatch gaps (missing beta, orphan case)
    assert.ok(rules.has('command-dispatched-by-bin:beta:'), 'should flag undispatched command beta');
    assert.ok(rules.has('dispatched-command-in-specs:orphan:'), 'should flag orphan dispatch in bin/hm.js');
    // 2. Missing from man/hm.1, root help, and completions
    assert.ok(rules.has('command-in-manpage:beta:'), 'should flag beta missing from man/hm.1');
    assert.ok(rules.has('command-in-root-help:beta:'), 'should flag beta missing from root --help');
    for (const sh of ['pwsh', 'bash', 'zsh']) {
      assert.ok(rules.has(`command-in-shell-completion:beta:${sh}`), `should flag beta missing from ${sh} completion`);
      assert.equal(rules.has(`command-in-shell-completion:alpha:${sh}`), false);
    }
    // 3. Help flag drift: usage vs allowed, truncated option, unrecognized option, unscoped help
    assert.ok(rules.has('spec-usage-flag-in-allowed:alpha:--ghost-usage-flag'), 'should flag usage-only ghost flag');
    assert.ok(rules.has('cmd-help-flag-truncated:alpha:--very-long-fl…'), 'should flag truncated help option');
    assert.ok(rules.has('cmd-help-flag-recognized:alpha:--phantom-flag'), 'should flag phantom help option');
    assert.ok(rules.has('cmd-help-scoped:beta:--help'), 'should flag unscoped help output');
    // 4. Undocumented implemented flag & missing FLAG_DESCRIPTIONS & missing global flag in man/help
    assert.ok(rules.has('implemented-flag-documented:implementation:--undocumented-impl'), 'should flag undocumented impl flag');
    assert.ok(rules.has('registered-flag-has-description:global:--undescribed'), 'should flag missing FLAG_DESCRIPTIONS');
    assert.ok(rules.has('global-flag-in-manpage:global:--ascii'), 'should flag global flag missing from man/hm.1');
    assert.ok(rules.has('root-flag-in-manpage:root:--root-only'), 'should flag root flag missing from man/hm.1');
    // 5. Both required and optional values count, but a Bash-only flag still fails.
    for (const flag of ['--limit', '--diff']) {
      assert.equal(res.checks.find((c) => c.id === `parity:completion-value-flag:${flag}`).status, 'pass');
    }
    assert.ok(rules.has('value-flag-in-completion-skip-list:completion:--missed-comp'), 'should flag missing completion value flag');
    // 6. README drift
    assert.ok(rules.has('doc-example-command-valid:nonexistent-cmd:'), 'should flag unknown README subcommand');
    assert.ok(rules.has('doc-example-flag-valid:alpha:--bad-readme-flag'), 'should flag unsupported README flag');
    assert.ok(rules.has('doc-example-flag-valid:root:--bad-root-flag'), 'should flag unsupported README root flag');
  } finally {
    rmTemp(tmpDir);
  }
});

test('cli-matrix-373: extractManMetadata, extractHelpOutputMetadata, and extractReadmeInvocations parse accurately', () => {
  const man = extractManMetadata(`
.SH GLOBAL OPTIONS
.TP
.B \\-\\-no\\-color
Disable colors
.SH COMMANDS
.TP
.B hm doctor [\\-\\-fix] [\\-\\-json]
Diagnose
.br
\\fBAliases:\\fR doc
.br
\\fBOptions:\\fR \\-\\-fix (Auto fix); \\-\\-json (JSON)
`);
  assert.ok(man.globalFlags.has('--no-color'));
  assert.ok(man.commands.has('doctor'));
  assert.deepEqual(man.commands.get('doctor').aliases, ['doc']);
  assert.ok(man.commands.get('doctor').flags.has('--fix'));
  assert.ok(man.commands.get('doctor').flags.has('--json'));

  const help = extractHelpOutputMetadata(`
hm status — Show status

Usage:
  hm status [--fresh] [--json]

Options:
  --fresh          Bypass caches
  --json           Output JSON

Global Options:
  -h, --help       Show help
  --no-color       Disable colors
`);
  assert.ok(help.usageFlags.has('--fresh'));
  assert.ok(help.optionFlags.has('--json'));
  assert.ok(help.globalFlags.has('--no-color'));

  const invs = extractReadmeInvocations(`
Try \`hm doctor --project --ci\` and \`npx harness-mgr status --json\`.
Ignore \`man hm\` and \`hm v2.9.1\`.
\`\`\`bash
# comment
HM_REMOTE_TOKEN=abc hm remote sessions --json | jq .
\`\`\`
`);
  assert.equal(invs.length, 3);
  assert.equal(invs[0].command, 'doctor');
  assert.deepEqual(invs[0].flags, ['--project', '--ci']);
  assert.equal(invs[1].command, 'status');
  assert.deepEqual(invs[1].flags, ['--json']);
  assert.equal(invs[2].command, 'remote');
  assert.deepEqual(invs[2].flags, ['--json']);
});

test('cli-matrix-373: bug-filing planner deduplicates against open issues and supports --dry-run', () => {
  const fpDup = computeFindingFingerprint({ category: 'ascii', command: 'status', option: '--ascii', rule: 'ascii-only' });
  const fpNew = computeFindingFingerprint({ category: 'parity', command: 'implementation', option: '--plain', rule: 'implemented-flag-documented' });

  const findings = [
    {
      category: 'ascii',
      command: 'status',
      option: '--ascii',
      rule: 'ascii-only',
      message: 'Non-ASCII char leaked',
      excerpt: 'C:\\Users\\secretuser\\file.txt',
      args: ['status', '--ascii'],
      fingerprint: fpDup,
    },
    {
      // Duplicate finding in same run should collapse to 1 plan
      category: 'ascii',
      command: 'status',
      option: '--ascii',
      rule: 'ascii-only',
      message: 'Non-ASCII char leaked',
      excerpt: 'duplicate',
      args: ['status', '--ascii'],
      fingerprint: fpDup,
    },
    {
      category: 'parity',
      command: 'implementation',
      option: '--plain',
      rule: 'implemented-flag-documented',
      message: 'Undocumented flag --plain',
      excerpt: 'Referenced in: bin/hm.js',
      fingerprint: fpNew,
    },
  ];

  const openIssues = [
    { number: 331, title: 'Old ascii bug', body: `Tracked here <!-- cli-matrix-fingerprint: ${fpDup} -->` },
  ];

  const plans = buildBugReportPlans(findings, { openIssues });
  assert.equal(plans.length, 2);
  const dupPlan = plans.find((p) => p.fingerprint === fpDup);
  const newPlan = plans.find((p) => p.fingerprint === fpNew);
  assert.equal(dupPlan.action, 'skip-duplicate');
  assert.equal(dupPlan.existingIssue, 331);
  assert.equal(dupPlan.body.includes('secretuser'), false, 'body must redact home usernames');
  assert.equal(newPlan.action, 'create');
  assert.ok(newPlan.body.includes(fpNew));

  // Dry-run via executeBugFiling must never call gh issue create
  const calls = [];
  const dryRes = executeBugFiling(findings, {
    dryRun: true,
    ghRunner: (args) => {
      calls.push(args);
      if (args[0] === 'api') {
        const issues = openIssues.map((i) => ({ number: i.number, title: i.title, labels: [], fingerprints: i.body.match(/cli-matrix:[0-9a-f]{12}/g) || [] }));
        return { status: 0, stdout: JSON.stringify({ count: issues.length, issues }), stderr: '' };
      }
      throw new Error('gh issue create must not be called in dry-run mode');
    },
  });
  assert.equal(dryRes.dryRun, true);
  assert.equal(calls.length, 1);
  assert.equal(dryRes.plans.find((p) => p.fingerprint === fpDup).status, 'skipped-duplicate');
  assert.equal(dryRes.plans.find((p) => p.fingerprint === fpNew).status, 'dry-run-planned');

  // Human report formatting includes bug-filing section
  const formatted = formatHumanReport({
    only: 'all',
    summary: { total: 2, passed: 0, failed: 2, skipped: 0, durationMs: 42 },
    checks: findings.map((f) => ({ ...f, status: 'fail' })),
    findings,
    bugFiling: dryRes,
  });
  assert.ok(formatted.includes('CLI Conformance Matrix'));
  assert.ok(formatted.includes('Bug-Filing Planner (dry-run)'));
  assert.ok(formatted.includes('duplicate of #331'));
});

test('cli-matrix-373: sandbox isolation redirects all host config/backup/remote/home env vars and cleans up', () => {
  const sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false });
  const sandboxRoot = sandbox.tmp;
  try {
    assert.ok(fs.existsSync(sandboxRoot));
    for (const key of [
      'HOME',
      'USERPROFILE',
      'APPDATA',
      'LOCALAPPDATA',
      'XDG_CONFIG_HOME',
      'XDG_CACHE_HOME',
      'HM_CONFIG_DIR',
      'HM_BACKUP_DIR',
      'HM_REMOTE_SESSION_DIR',
    ]) {
      assert.ok(
        String(sandbox.env[key] || '').startsWith(sandboxRoot),
        `sandbox.env.${key} must stay inside temp sandbox root`
      );
    }
    assert.equal(sandbox.env.GH_TOKEN, undefined);
    assert.equal(sandbox.env.GITHUB_TOKEN, undefined);
    assert.equal(sandbox.env.OPENAI_API_KEY, undefined);
  } finally {
    sandbox.cleanup();
  }
  assert.equal(fs.existsSync(sandboxRoot), false, 'sandbox.cleanup() should remove temp directory');
});

test('cli-matrix-373: real repo key CLI invariants (help, --json, --no-color, exit 2 errors, metadata extraction)', async () => {
  assert.equal(DEFAULT_REPO_ROOT, REPO_ROOT);
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  assert.ok(meta.commandSpecs.length >= 25, 'should extract all CLI command specs');
  assert.ok(meta.globalFlags.includes('--ascii'));
  assert.ok(meta.globalFlags.includes('--no-color'));
  assert.ok(meta.hasMan);
  assert.ok(meta.hasReadme);

  // Every canonical command in COMMAND_SPECS must be dispatched by bin/hm.js and present in man/hm.1
  for (const spec of meta.commandSpecs) {
    assert.ok(meta.dispatchedCommands.has(spec.name), `bin/hm.js should dispatch ${spec.name}`);
    assert.ok(meta.man.commands.has(spec.name), `man/hm.1 should document ${spec.name}`);
  }

  // Run fast real sandboxed CLI checks (help, JSON, no-color, exit-2 invalid flags)
  const sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: true });
  try {
    const [helpRes, verRes, statusJsonRes, doctorJsonRes, noColorRes, badFlagRes, missingValRes] =
      await Promise.all([
        runHmSubprocess(['--help'], sandbox),
        runHmSubprocess(['--version'], sandbox),
        runHmSubprocess(['status', '--json', '--no-desktop'], sandbox),
        runHmSubprocess(['doctor', '--project', '--json', '--cwd', sandbox.work], sandbox),
        runHmSubprocess(['status', '--no-desktop', '--no-color'], sandbox, {
          envPatch: { NO_COLOR: undefined, FORCE_COLOR: '1' },
        }),
        runHmSubprocess(['status', '--nonexistent-matrix-flag'], sandbox),
        runHmSubprocess(['status', '--timeout'], sandbox),
      ]);

    assert.equal(helpRes.status, 0);
    assert.equal(detectAnsiEscapes(helpRes.stdout).hasAnsi, false);
    assert.equal(verRes.status, 0);
    assert.match(verRes.stdout.trim(), /^hm v\d+\.\d+\.\d+/);

    assert.equal(evaluateJsonOutput(statusJsonRes.stdout, statusJsonRes.stderr, statusJsonRes.status, [0]).ok, true);
    assert.equal(evaluateJsonOutput(doctorJsonRes.stdout, doctorJsonRes.stderr, doctorJsonRes.status, [0, 1]).ok, true);

    assert.equal(noColorRes.status, 0);
    assert.equal(detectAnsiEscapes(noColorRes.stdout).hasAnsi, false);
    assert.equal(detectAnsiEscapes(noColorRes.stderr).hasAnsi, false);

    assert.equal(badFlagRes.status, 2);
    assert.ok(badFlagRes.stderr.trim().length > 0);
    assert.equal(detectStackTrace(badFlagRes.stderr).hasStackTrace, false);

    assert.equal(missingValRes.status, 2);
    assert.ok(missingValRes.stderr.trim().length > 0);
    assert.equal(detectStackTrace(missingValRes.stderr).hasStackTrace, false);
  } finally {
    sandbox.cleanup();
  }
});

// ============================================================================
// Regression tests for the Codex review findings (3 P1, 13 P2, 1 P3)
// ============================================================================

const FIXTURE_SHARED = `
export const GLOBAL_FLAGS = ['-h', '--help', '--timeout'];
export const COMMAND_SPECS = [
  { name: 'status', aliases: [], summary: 'S', usage: 'hm status [--json]', allowedFlags: ['--json'], subactions: [], examples: [] },
  { name: 'backup', aliases: [], summary: 'B', usage: 'hm backup create [--note <t>]', allowedFlags: ['--note', '--json'], subactions: ['create'], examples: [] },
];
export function parseCliArgs(argv) {
  for (const a of argv) {
    if (a.startsWith('--note=')) {}
    else if (a.startsWith('--timeout=')) {}
  }
  return {};
}
`;

function makeFixtureRepo(binSrc) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-fixture-'));
  writeFixtureFiles(dir, { 'src/cli/shared.js': FIXTURE_SHARED, 'bin/hm.js': binSrc });
  return dir;
}

test('#486 CLI metadata follows the specs module across import formatting changes', () => {
  const fixture = makeFixtureRepo('// fixture');
  try {
    const original = extractCliMetadataFromSource(fixture);
    writeFixtureFiles(fixture, {
      'src/cli/shared.js': 'export { COMMAND_SPECS } from /* specs */\n  "./command-specs.js";',
      'src/cli/command-specs.js': FIXTURE_SHARED,
    });
    const split = extractCliMetadataFromSource(fixture);
    assert.deepEqual(split.inputErrors, []);
    assert.deepEqual(split.commandSpecs.map((spec) => spec.name), ['status', 'backup']);
    assert.deepEqual(split.globalFlags, original.globalFlags);
  } finally {
    rmTemp(fixture);
  }
});

const matrixOpts = (over) => ({
  only: 'all',
  command: null,
  caseId: null,
  concurrency: 4,
  timeoutMs: 15_000,
  fileBugs: false,
  dryRun: false,
  repoRoot: REPO_ROOT,
  ...over,
});

test('cli-matrix-373 review P3#17 / P2#7: strict integers, --case, and filters that select 0 cases exit 2', async (t) => {
  for (const bad of ['1.9', '4abc', '0x4', '-1', '1e1']) {
    assert.match(parseMatrixArgs([`--concurrency=${bad}`]).error || '', /Invalid --concurrency/, bad);
  }
  for (const bad of ['1000ms', '1000.5', '5e3']) {
    assert.match(parseMatrixArgs([`--timeout-ms=${bad}`]).error || '', /Invalid --timeout-ms/, bad);
  }
  assert.equal(parseMatrixArgs(['--concurrency', '4', '--timeout-ms', '5000']).error, null);
  assert.equal(parseMatrixArgs(['--case', 'json:status:--json']).caseId, 'json:status:--json');
  assert.ok(formatMatrixHelp().includes('--case <id>'));

  const meta = extractCliMetadataFromSource(REPO_ROOT);
  assert.throws(() => validateMatrixFilters(meta, { filterCommand: 'not-a-command' }), MatrixUsageError);
  assert.throws(() => validateMatrixFilters(meta, { caseId: 'no:such:case' }), MatrixUsageError);
  assert.throws(() => validateMatrixFilters(meta, { filterCommand: 'status', caseId: 'json:doctor:--json' }), MatrixUsageError);
  assert.doesNotThrow(() => validateMatrixFilters(meta, { filterCommand: 'root' }));
  assert.doesNotThrow(() => validateMatrixFilters(meta, { caseId: 'setup:backup:create' }));

  // The usage error is raised before any sandbox exists and maps to exit 2
  const mkdtemp = t.mock.method(fs, 'mkdtempSync');
  await assert.rejects(runCliMatrix(matrixOpts({ only: 'execution', command: 'not-a-command' })), (err) => err.exitCode === 2);
  assert.equal(mkdtemp.mock.callCount(), 0);
  const cli = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'cli-matrix.mjs'), '--command', 'not-a-command'], { encoding: 'utf8' });
  assert.equal(cli.status, 2);
  assert.match(cli.stderr, /Invalid --command value/);
});

test('cli-matrix-373 review P2#10: escaped and tight pipes stay literal, real pipelines split', () => {
  assert.deepEqual(splitShellSegments('hm status --json | jq . && hm doctor; echo "a | b"'), [
    'hm status --json',
    'jq .',
    'hm doctor',
    'echo "a | b"',
  ]);
  assert.deepEqual(splitShellSegments('hm wsl [--dry-run|-n]'), ['hm wsl [--dry-run|-n]']);

  const row = '| `hm status [--fresh \\| --desktop \\| --no-desktop] [--json]` | Show status |';
  const [inv] = extractReadmeInvocations(row, 'docs/cli-reference.md');
  assert.equal(inv.command, 'status');
  assert.deepEqual(inv.flags, ['--fresh', '--desktop', '--no-desktop', '--json']);

  const tight = extractReadmeInvocations('`hm install <id> [--desktop\\|--no-desktop]`')[0];
  assert.deepEqual(tight.flags, ['--desktop', '--no-desktop']);

  const piped = extractReadmeInvocations('```bash\nhm status --json | jq --raw-output .harnesses\n```');
  assert.equal(piped.length, 1);
  assert.deepEqual(piped[0].flags, ['--json']);
});

test('cli-matrix-373 review P2#6: missing repo root, missing inputs, or zero command specs fail the run', async () => {
  const missing = runParityChecks({ repoRoot: path.join(os.tmpdir(), 'hm-matrix-does-not-exist-373') });
  assert.ok(missing.findings.some((f) => f.rule === 'required-input' && f.option === '--repo-root'));

  await assert.rejects(
    runCliMatrix(matrixOpts({ repoRoot: path.join(os.tmpdir(), 'hm-matrix-does-not-exist-373') })),
    (err) => err instanceof MatrixUsageError && err.exitCode === 2
  );

  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-empty-'));
  try {
    const noInputs = await runCliMatrix(matrixOpts({ repoRoot: empty }));
    assert.equal(noInputs.ok, false);
    assert.ok(noInputs.summary.total > 0 && noInputs.summary.failed > 0);
    assert.deepEqual(
      noInputs.findings.map((f) => f.option).sort(),
      ['bin/hm.js', 'src/cli/shared.js']
    );
    assert.equal(formatHumanReport(noInputs).includes('checks passed'), false);

    writeFixtureFiles(empty, { 'src/cli/shared.js': 'export const COMMAND_SPECS = [];\n', 'bin/hm.js': '// empty\n' });
    const zeroSpecs = await runCliMatrix(matrixOpts({ only: 'parity', repoRoot: empty }));
    assert.equal(zeroSpecs.ok, false);
    assert.ok(zeroSpecs.findings.some((f) => f.rule === 'required-input' && /zero entries/.test(f.message)));
  } finally {
    rmTemp(empty);
  }

  const zeroReport = formatHumanReport({ only: 'all', summary: { total: 0, passed: 0, failed: 0, skipped: 0, durationMs: 1 }, checks: [], findings: [] });
  assert.equal(zeroReport.includes('checks passed'), false);
});

test('cli-matrix-373 review P1#1-3: clean env allowlist, sandboxed CODEX_HOME, no host discovery, offline by default', async () => {
  const leakKeys = ['MATRIX_373_LEAK', 'ANTHROPIC_API_KEY', 'AWS_SECRET_ACCESS_KEY', 'CLAUDE_CONFIG_DIR', 'HTTPS_PROXY', 'CODEX_HOME'];
  const saved = Object.fromEntries(leakKeys.map((k) => [k, process.env[k]]));
  for (const k of leakKeys) process.env[k] = '/host/leak';
  let sandbox;
  try {
    sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: true });
  } finally {
    for (const k of leakKeys) {
      if (saved[k] === undefined) delete process.env[k];
      else process.env[k] = saved[k];
    }
  }
  try {
    for (const k of leakKeys.filter((key) => key !== 'CODEX_HOME')) {
      assert.equal(sandbox.env[k], undefined, `${k} must not reach the child`);
    }
    assert.ok(sandbox.env.CODEX_HOME.startsWith(sandbox.home), 'CODEX_HOME must sit inside the sandbox home');
    assert.ok(fs.statSync(sandbox.env.CODEX_HOME).isDirectory());
    assert.equal(sandbox.env.HM_DISABLE_HOST_DISCOVERY, '1');
    for (const k of ['TMPDIR', 'HM_CACHE_DIR']) assert.ok(sandbox.env[k].startsWith(sandbox.tmp), k);

    const pathDirs = sandbox.env.PATH.split(path.delimiter);
    assert.equal(pathDirs[0], sandbox.binDir);
    const nodeDir = path.dirname(process.execPath);
    if (!['/usr/bin', '/bin'].includes(nodeDir) && process.platform !== 'win32') {
      assert.equal(pathDirs.includes(nodeDir), false, 'the real node dir (host harnesses) must stay off PATH');
    }

    // P1#3: version-cache.json is read from HM_CONFIG_DIR, so it must be seeded there too
    assert.ok(fs.existsSync(path.join(sandbox.configDir, 'version-cache.json')));
    assert.ok(fs.existsSync(path.join(sandbox.cacheDir, 'version-cache.json')));

    // P1#1: a harness executable on the sandbox PATH is invisible. Read-only check only: no real repair runs here.
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(sandbox.binDir, 'claude'), '#!/bin/sh\necho 1.0.0\n', { mode: 0o755 });
    }
    const statusRes = await runHmSubprocess(['status', '--json', '--no-desktop'], sandbox);
    assert.equal(statusRes.status, 0, statusRes.stderr);
    assert.deepEqual(JSON.parse(statusRes.stdout).harnesses.filter((h) => h.installed), []);

    // P1#3: the offline stub loads by default; fetch is stubbed and raw sockets cannot leave loopback
    const probe = path.join(sandbox.tmp, 'net-probe.mjs');
    fs.writeFileSync(
      probe,
      `import https from 'node:https';
const body = await (await fetch('https://registry.npmjs.org/some-pkg/latest')).json();
const raw = await new Promise((resolve) => {
  https.get('https://example.com/', () => resolve('connected')).on('error', (e) => resolve(e.message));
});
console.log(JSON.stringify({ version: body.version, raw }));
`,
      'utf8'
    );
    const probeRes = await runHmSubprocess([], sandbox, { hmBin: probe });
    assert.equal(probeRes.status, 0, probeRes.stderr);
    const probed = JSON.parse(probeRes.stdout);
    assert.equal(probed.version, '1.0.0');
    assert.match(probed.raw, /blocks non-loopback network access/);
  } finally {
    sandbox.cleanup();
  }
});

test('cli-matrix-373 review P2#5: a timeout stops the whole child process tree', { skip: process.platform === 'win32' }, async (t) => {
  t.after(disableV8CoverageForChildren()); // #431: force-killed fixture tree, sandbox env has no own key
  const sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false });
  try {
    const pidFile = path.join(sandbox.tmp, 'grandchild.pid');
    const parent = path.join(sandbox.tmp, 'spawn-tree.mjs');
    fs.writeFileSync(
      parent,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'inherit' });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
setInterval(() => {}, 1000);
`,
      'utf8'
    );
    const res = await runHmSubprocess([], sandbox, { hmBin: parent, timeoutMs: 1500 });
    assert.equal(res.timedOut, true);
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const gcExited = await waitForCondition(
      () => {
        try {
          process.kill(gcPid, 0);
          return false;
        } catch {
          // errno ESRCH means process has exited
          return true;
        }
      },
      { intervalMs: 10, timeoutMs: 2000, throwOnTimeout: false }
    );
    assert.equal(gcExited, true, 'grandchild must not outlive the timed-out child');
  } finally {
    sandbox.cleanup();
  }

  // Windows path: taskkill /T /F on the child pid; POSIX path: signal the negative pid (process group)
  const calls = [];
  assert.equal(killProcessTree({ pid: 4242, kill: () => false }, 'SIGKILL', { platform: 'win32', taskkill: (a) => (calls.push(a), { status: 0 }) }), true);
  assert.deepEqual(calls, [['/pid', '4242', '/T', '/F']]);
  const sent = [];
  killProcessTree({ pid: 4242, kill: () => false }, 'SIGTERM', { platform: 'linux', listDescendants: () => [], killFn: (pid, sig) => sent.push([pid, sig]) });
  assert.deepEqual(sent, [[-4242, 'SIGTERM']]);
});

test('cli-matrix-373 review P2#4 / P2#11: wsl dry-run exit follows the platform; missing-value cases target a real host command', () => {
  assert.deepEqual(expectedWslShutdownDryRunExit({ platform: 'darwin' }), [1]);
  assert.deepEqual(expectedWslShutdownDryRunExit({ platform: 'linux' }), [1]);
  assert.deepEqual(expectedWslShutdownDryRunExit({ platform: 'win32', probe: () => ({ present: false, statuses: [] }) }), [1]);
  assert.deepEqual(expectedWslShutdownDryRunExit({ platform: 'win32', probe: () => ({ present: true, statuses: [0, 0] }) }), [0]);

  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const cases = buildExecutionMatrix(meta, { work: '/w', outDir: '/o' }, { wslDryRunExit: [1] });
  const byId = new Map(cases.map((c) => [c.id, c]));
  assert.deepEqual(byId.get('json:wsl:--shutdown --dry-run --json').expectExit, [1]);
  assert.deepEqual(byId.get('opt:wsl:--shutdown -n').expectExit, [1]);

  const note = byId.get('invalid:backup:--note (missing value)');
  assert.deepEqual(note.args, ['backup', 'create', '--note']);
  assert.ok(note.expectErrorMatches.test('Error: Option `--note` requires a non-empty note string'));
  assert.equal(note.expectErrorMatches.test('Error: Unknown option `--note` for `hm status`'), false);
  assert.deepEqual(byId.get('invalid:remote:--cols= (empty value)').args, ['remote', 'info', '--cols=']);

  const missingValueCases = cases.filter((c) => / \((?:missing|empty) value\)$/.test(c.id));
  assert.ok(byId.has('invalid:refresh:--wsl without --all (conflict)'));
  assert.deepEqual(byId.get('invalid:update:--wsl= (empty value)').args, ['update', '--wsl=']);
  for (const flag of meta.valueFlags) {
    const forms = missingValueCases.filter((c) => c.args.at(-1).replace(/=$/, '') === flag);
    assert.deepEqual(forms.map((c) => c.args.at(-1)), flag === '--wsl' ? ['--wsl='] : [flag, `${flag}=`]);
  }
  for (const c of missingValueCases) {
    const flag = c.args.at(-1).replace(/=$/, '');
    const spec = meta.commandSpecs.find((s) => s.name === c.args[0]);
    assert.ok(
      meta.globalFlags.includes(flag) || spec.allowedFlags.includes(flag),
      `${c.id} must run on a command that accepts ${flag}`
    );
    assert.ok(c.expectErrorMatches instanceof RegExp);
  }
});

test('cli-matrix-373 review P2#8 / P2#12: failed backup setup is a check with skipped dependents; details are redacted', async () => {
  // Fixture CLI: prints a home path instead of JSON, so `backup create` setup fails and JSON parse errors quote output
  const fixture = makeFixtureRepo(`process.stdout.write('/Users/secretuser/tok {"not":json}\\n');\n`);
  try {
    const res = await runExecutionMatrix({ repoRoot: fixture, filterCommand: 'backup', concurrency: 4, timeoutMs: 15_000 });
    const setup = res.checks.find((c) => c.id === 'setup:backup:create');
    assert.equal(setup.status, 'fail');
    assert.equal(setup.category, 'setup');

    const skipped = res.checks.filter((c) => c.status === 'skip');
    assert.deepEqual(
      skipped.map((c) => c.id).sort(),
      [
        'json:backup:diff --json',
        'json:backup:diff --stat --json',
        'json:backup:export --redact --json',
        'json:backup:restore --dry-run --json',
        'json:backup:restore --exact --dry-run --json',
        'json:backup:restore --rebase --dry-run --json',
        'json:backup:show --changed --json',
        'json:backup:show --json',
        'opt:backup:export',
        'opt:backup:restore -n',
      ]
    );
    for (const c of skipped) assert.match(c.message, /setup check setup:backup:create failed/);
    assert.ok(formatHumanReport({ only: 'execution', summary: { total: res.checks.length, passed: 0, failed: 1, skipped: 6, durationMs: 1 }, checks: res.checks, findings: res.findings }).includes('SKIP [json] backup [show --json]'));

    const jsonFail = res.checks.find((c) => c.id === 'json:backup:list --json');
    assert.equal(jsonFail.status, 'fail');
    assert.match(jsonFail.message, /Invalid JSON/);
    for (const text of [jsonFail.message, ...jsonFail.failures.map((f) => f.detail), setup.message]) {
      assert.equal(/\/Users\/sec/.test(text), false, `detail must be redacted: ${text}`);
    }

    // buildExecutionMatrix keeps the old contract when no setup ran at all
    const meta = extractCliMetadataFromSource(REPO_ROOT);
    const plain = buildExecutionMatrix(meta, { work: '/w', outDir: '/o' }, { wslDryRunExit: [1] });
    assert.equal(plain.some((c) => c.id === 'json:backup:show --json'), false);
  } finally {
    rmTemp(fixture);
  }
});

test('cli-matrix-373 review P2#9: parity mode reports every failed or empty help/completion capture', async () => {
  const fixture = makeFixtureRepo(`if (process.argv[2] === 'completion') process.exit(0);\nprocess.stderr.write('boom\\n');\nprocess.exit(3);\n`);
  try {
    const report = await runCliMatrix(matrixOpts({ only: 'parity', repoRoot: fixture }));
    assert.equal(report.ok, false);
    const captures = report.findings.filter((f) => f.rule === 'live-capture');
    assert.deepEqual(
      captures.map((f) => f.id).sort(),
      [
        'parity:live-capture:completion-bash',
        'parity:live-capture:completion-fish',
        'parity:live-capture:completion-pwsh',
        'parity:live-capture:completion-zsh',
        'parity:live-capture:help-backup',
        'parity:live-capture:help-status',
        'parity:live-capture:root-help',
      ]
    );
    assert.match(captures.find((f) => f.id.endsWith('root-help')).message, /exit code 3/);
    assert.match(captures.find((f) => f.id.endsWith('completion-bash')).message, /empty stdout/);
  } finally {
    rmTemp(fixture);
  }
});

test('cli-matrix-373 review P2#13-16: sandboxed repro, dry-run lookup, pagination, and fingerprint-first dedup', () => {
  const mk = (option) => ({
    id: `meta:root:${option}`,
    category: 'meta',
    command: 'root',
    option,
    rule: 'exit-code',
    message: 'Expected exit code in [0], got 1',
    args: [option],
    fingerprint: computeFindingFingerprint({ category: 'meta', command: 'root', option, rule: 'exit-code' }),
  });
  const upper = mk('-V');
  const lower = mk('-v');
  assert.notEqual(upper.fingerprint, lower.fingerprint);
  const titleOf = (f) => buildBugReportPlans([f])[0].title;

  // P2#16: `-v` issue (no fingerprint) must not swallow the `-V` finding; a foreign fingerprint beats an equal title
  assert.equal(buildBugReportPlans([upper], { openIssues: [{ number: 1, title: titleOf(lower), body: '' }] })[0].action, 'create');
  assert.equal(
    buildBugReportPlans([upper], { openIssues: [{ number: 2, title: titleOf(upper), body: `<!-- cli-matrix-fingerprint: ${lower.fingerprint} -->` }] })[0].action,
    'create'
  );
  const legacy = buildBugReportPlans([upper], { openIssues: [{ number: 3, title: `  ${titleOf(upper)} `, body: 'manual report' }] })[0];
  assert.equal(legacy.action, 'skip-duplicate');
  assert.equal(legacy.existingIssue, 3);
  const byFp = buildBugReportPlans([upper], { openIssues: [{ number: 4, title: 'Renamed', body: `fp ${upper.fingerprint}` }] })[0];
  assert.equal(byFp.existingIssue, 4);

  // P2#13: repro goes through the sandboxed matrix with a case filter, never a bare `hm repair`
  const repair = {
    id: 'json:repair:--all --json',
    category: 'json',
    command: 'repair',
    option: '--all --json',
    rule: 'valid-json',
    message: 'Invalid JSON on stdout',
    args: ['repair', '--all', '--json'],
    fingerprint: computeFindingFingerprint({ category: 'json', command: 'repair', option: '--all --json', rule: 'valid-json' }),
  };
  const body = buildBugReportPlans([repair])[0].body;
  assert.ok(body.includes("node scripts/cli-matrix.mjs --only execution --case 'json:repair:--all --json' --json"));
  assert.equal(/^hm /m.test(body), false, 'no bare hm command line in the repro block');
  assert.equal(parseMatrixArgs(['--only', 'execution', '--case', repair.id, '--json']).caseId, repair.id);

  // P2#14 + P2#15 + R2 P2#13: dry-run still does the read-only lookup, one `gh api` call per page with the
  // bodies dropped by jq; a duplicate at issue #250 (page 3) is found
  const allIssues = Array.from({ length: 250 }, (_, i) => ({
    number: i + 1,
    title: `Issue ${i + 1}`,
    labels: ['type: bug'],
    fingerprints: i === 249 ? [repair.fingerprint] : [],
  }));
  const calls = [];
  const dry = executeBugFiling([repair, upper], {
    dryRun: true,
    ghRunner: (args) => {
      calls.push(args);
      const page = Number(/[?&]page=(\d+)/.exec(args[1])[1]);
      const issues = allIssues.slice((page - 1) * 100, page * 100);
      return { status: 0, stdout: JSON.stringify({ count: issues.length, issues }), stderr: '' };
    },
  });
  assert.equal(calls.length, 3, 'dry-run must fetch pages 1..3 and never create');
  calls.forEach((args, idx) => {
    assert.equal(args[0], 'api');
    assert.equal(args.includes('--paginate'), false, 'no single buffered --paginate call');
    assert.match(args[1], new RegExp(`/issues\\?state=open&per_page=100&page=${idx + 1}$`));
    assert.equal(args[2], '--jq');
    assert.match(args[3], /fingerprints/);
    assert.equal(/\bbody\s*[,}]/.test(args[3]), false, 'jq must not keep issue bodies');
  });
  assert.equal(dry.ghLookupError, null);
  const dup = dry.plans.find((p) => p.fingerprint === repair.fingerprint);
  assert.equal(dup.status, 'skipped-duplicate');
  assert.equal(dup.existingIssue, 250);
  assert.equal(dry.plans.find((p) => p.fingerprint === upper.fingerprint).status, 'dry-run-planned');

  // A failed lookup is reported in dry-run, and blocks creation in live mode
  const failing = () => ({ status: 1, stdout: '', stderr: 'gh: not logged in' });
  const dryFail = executeBugFiling([repair], { dryRun: true, ghRunner: failing });
  assert.equal(dryFail.ghLookupError, 'gh: not logged in');
  assert.equal(dryFail.plans[0].status, 'dry-run-planned');
  assert.equal(executeBugFiling([repair], { dryRun: false, ghRunner: failing }).plans[0].status, 'blocked');
});

// ============================================================================
// R2 Codex review regressions
// ============================================================================

const PLACEHOLDER_SANDBOX = { work: '/w', outDir: '/o' };

test('cli-matrix-373 R2 P1#1 / R3 P1#1+#3: repair --all is always skipped unless the caller provides host isolation', async () => {
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const repairIds = ['json:repair:--all --json', 'ascii:repair:--all --ascii'];
  assert.match(HOST_ISOLATION_SKIP_REASON, /skipped by default unless OS-level host isolation is provided/);
  // This checkout's scanner honors HM_DISABLE_HOST_DISCOVERY, and that source text still authorizes nothing.
  assert.match(fs.readFileSync(path.join(REPO_ROOT, 'src', 'scanner', 'paths.js'), 'utf8'), /process\.env\.HM_DISABLE_HOST_DISCOVERY/);
  for (const platform of ['linux', 'win32', 'darwin']) {
    for (const hostIsolation of [undefined, false]) {
      const cases = buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { wslDryRunExit: [1], platform, hostIsolation });
      const repairSkips = cases.filter((c) => c.command === 'repair' && c.skipReason);
      assert.deepEqual(repairSkips.map((c) => c.id).sort(), [...repairIds].sort(), `${platform}: only the mutating repair cases`);
      for (const c of repairSkips) assert.equal(c.skipReason, HOST_ISOLATION_SKIP_REASON);
    }
  }
  // A fixed platform keeps the total identical on every host (Windows also skips real-WSL cases)
  const mutatingIds = [...repairIds, 'json:doctor:--fix --safe-only --report-failures --json'];
  const linux = buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { wslDryRunExit: [1], platform: 'linux' });
  assert.equal(linux.filter((c) => c.skipReason).length, mutatingIds.length);
  const optedIn = buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { wslDryRunExit: [1], platform: 'linux', hostIsolation: true });
  for (const id of mutatingIds) assert.equal(optedIn.find((c) => c.id === id).skipReason ?? null, null);

  // End to end with defaults: the skipped case never spawns hm
  const res = await runExecutionMatrix({ repoRoot: REPO_ROOT, caseId: repairIds[0] });
  assert.equal(res.checks.length, 1);
  assert.equal(res.checks[0].status, 'skip');
  assert.equal(res.checks[0].exitCode, null);
  assert.match(res.checks[0].message, /OS-level host isolation/);
});

test('#638: the Windows matrix guards both forms of the WSL distro option', () => {
  for (const flags of [['--wsl'], ['--wsl', 'Ubuntu'], ['--wsl=Ubuntu']]) {
    assert.equal(queriesRealWsl('update', ['update', 'claude', ...flags, '--dry-run']), true);
  }
  assert.equal(queriesRealWsl('update', ['update', 'claude', '--dry-run']), false);
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const cases = buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'win32' });
  const empty = cases.find((c) => c.id === 'invalid:update:--wsl= (empty value)');
  assert.equal(empty.skipReason ?? null, null);
});

test('cli-matrix-373 R2 P1#2: Windows wsl cases skip real WSL unless --allow-real-wsl is passed', () => {
  assert.equal(parseMatrixArgs([]).allowRealWsl, false);
  assert.equal(parseMatrixArgs(['--allow-real-wsl']).allowRealWsl, true);
  assert.ok(formatMatrixHelp().includes('--allow-real-wsl'));

  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const liveWsl = (cases) => cases.filter((c) => c.command === 'wsl' && c.category !== 'help' && c.category !== 'invalid');
  const blocked = liveWsl(buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'win32' }));
  assert.ok(blocked.some((c) => c.id === 'json:wsl:--json'));
  assert.ok(blocked.length >= 7);
  for (const c of blocked) assert.match(c.skipReason, /--allow-real-wsl/, `${c.id} must be skipped`);

  const allowed = liveWsl(buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'win32', allowRealWsl: true, wslDryRunExit: [0] }));
  const offWindows = liveWsl(buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'linux' }));
  for (const c of [...allowed, ...offWindows]) assert.equal(c.skipReason ?? null, null);
});

test('cli-matrix-373 R2 P2#3: a timeout also stops a detached grandchild', { skip: process.platform === 'win32' }, async (t) => {
  t.after(disableV8CoverageForChildren()); // #431: force-killed fixture tree, sandbox env has no own key
  const table = ['  10  1  10', '  20 10  10', '  30 20  30', '  31 30  30', '  40  1  40'].join('\n');
  assert.deepEqual(listDescendantPids(10, { psOutput: table }), [{ pid: 20, pgid: 10 }, { pid: 30, pgid: 30 }, { pid: 31, pgid: 30 }]);
  const sent = [];
  killProcessTree({ pid: 10, kill: () => false }, 'SIGKILL', {
    listDescendants: () => listDescendantPids(10, { psOutput: table }),
    killFn: (pid, sig) => sent.push([pid, sig]),
  });
  // Own group, then the detached group leader's group, then its member
  assert.deepEqual(sent, [[-10, 'SIGKILL'], [-30, 'SIGKILL'], [31, 'SIGKILL']]);

  const sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false });
  try {
    const pidFile = path.join(sandbox.tmp, 'detached.pid');
    const parent = path.join(sandbox.tmp, 'spawn-detached.mjs');
    fs.writeFileSync(
      parent,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const gc = spawn(process.execPath, ['-e', "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000)"], { detached: true, stdio: 'ignore' });
gc.unref();
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
setInterval(() => {}, 1000);
`,
      'utf8'
    );
    const res = await runHmSubprocess([], sandbox, { hmBin: parent, timeoutMs: 1500 });
    assert.equal(res.timedOut, true);
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8'));
    const alive = !(await waitForCondition(
      () => {
        try {
          process.kill(gcPid, 0);
          return false;
        } catch {
          // errno ESRCH means process has exited
          return true;
        }
      },
      { intervalMs: 10, timeoutMs: 2000, throwOnTimeout: false }
    ));
    if (alive) process.kill(gcPid, 'SIGKILL');
    assert.equal(alive, false, 'a detached grandchild that ignores SIGTERM must not outlive the timed-out case');
  } finally {
    sandbox.cleanup();
  }
});

test('cli-matrix-373 R2 P2#4: output over the per-case byte limit kills the child and reports output-limit', async (t) => {
  t.after(disableV8CoverageForChildren()); // #431: force-killed fixture tree, sandbox env has no own key
  assert.equal(DEFAULT_MAX_OUTPUT_BYTES, 2 * 1024 * 1024);
  // Fixture CLI: endless JSON-looking output
  const fixture = makeFixtureRepo(
    `const b = '{"a":"' + 'x'.repeat(65536);\nconst w = () => { while (process.stdout.write(b)); process.stdout.once('drain', w); };\nw();\n`
  );
  const sandbox = createIsolatedSandbox({ repoRoot: fixture, seedCaches: false });
  try {
    const res = await runHmSubprocess(['status', '--json'], sandbox, { hmBin: path.join(fixture, 'bin', 'hm.js'), maxOutputBytes: 100_000, timeoutMs: 15_000 });
    assert.equal(res.outputLimitExceeded, true);
    assert.equal(res.timedOut, false);
    assert.ok(Buffer.byteLength(res.stdout) + Buffer.byteLength(res.stderr) <= 100_000);

    const run = await runExecutionMatrix({ repoRoot: fixture, caseId: 'json:status:--json', maxOutputBytes: 100_000, timeoutMs: 15_000 });
    assert.equal(run.checks.length, 1);
    assert.equal(run.checks[0].status, 'fail');
    assert.deepEqual(run.checks[0].failures.map((f) => f.rule), ['output-limit'], 'truncated JSON is not parsed');
    assert.match(run.checks[0].message, /100000 bytes/);
    assert.equal(run.checks[0].excerpt, '', 'truncated private output must never be quoted');
  } finally {
    sandbox.cleanup();
    rmTemp(fixture);
  }
});

test('cli-matrix-373 R2 P2#5: --ascii check rejects icons and borders, not user text', async () => {
  const userText = 'Project: /home/josé/café — “notes” for Zoë\n+----+\n| ok |\n+----+\n';
  assert.equal(detectNonAscii(userText).ok, false, 'the strict detector still sees them');
  assert.equal(detectAsciiModeViolations(userText).ok, true);
  for (const ch of ['◆', '▸', '★', '●', '▲', '✗', '◇', '○', '✓', '⊘', '│', '─', '┼', '━', '╸', '⠋', '\uf489', '→', '•', '\x1b']) {
    const res = detectAsciiModeViolations(`caf\u00e9 ${ch} done`);
    assert.equal(res.ok, false, `U+${ch.codePointAt(0).toString(16)} must be rejected`);
    assert.equal(res.uniqueChars.length, 1, 'only the decoration is reported');
    assert.equal(res.firstLine, `caf\u00e9 ${ch} done`);
  }

  // End to end on an "older checkout": em-dash prose passes, a box border fails
  for (const [out, expected] of [['Rules \u2014 none for Jos\u00e9', 'pass'], ['\u250c\u2500\u2510', 'fail']]) {
    const fixture = makeFixtureRepo(`process.stdout.write(${JSON.stringify(out)} + '\\n');\n`);
    try {
      const run = await runExecutionMatrix({ repoRoot: fixture, caseId: 'ascii:status:--ascii' });
      assert.equal(run.checks[0].status, expected, out);
      if (expected === 'fail') assert.equal(run.checks[0].rule, 'ascii-only');
    } finally {
      rmTemp(fixture);
    }
  }
});

test('cli-matrix-373 R2 P2#6: --only all with --case still runs every live parity comparison', async () => {
  const report = await runCliMatrix(matrixOpts({ only: 'all', caseId: 'meta:version' }));
  const ids = new Set(report.checks.map((c) => c.id));
  assert.ok(ids.has('meta:version'));
  assert.equal(report.checks.filter((c) => c.category !== 'parity').length, 1, 'the filter limits execution cases only');
  assert.equal(report.checks.some((c) => c.rule === 'live-capture'), false, 'every missing input was captured');
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  for (const spec of meta.commandSpecs) {
    assert.ok(ids.has(`parity:root-help-command:${spec.name}`), `root help parity for ${spec.name}`);
    assert.ok(ids.has(`parity:global-flag-in-cmd-help:${spec.name}:--help`), `command help parity for ${spec.name}`);
    for (const sh of ['pwsh', 'bash', 'zsh']) assert.ok(ids.has(`parity:completion-command:${sh}:${spec.name}`));
  }

  // A capture that fails in a filtered run is a finding, not a skipped comparison
  const fixture = makeFixtureRepo(`if (process.argv[2] === 'status') { console.log('{}'); process.exit(0); }\nprocess.exit(3);\n`);
  try {
    const bad = await runCliMatrix(matrixOpts({ only: 'all', caseId: 'json:status:--json', repoRoot: fixture }));
    const captures = bad.findings.filter((f) => f.rule === 'live-capture').map((f) => f.id);
    assert.ok(captures.includes('parity:live-capture:root-help'));
    assert.ok(captures.includes('parity:live-capture:help-backup'));
    assert.ok(captures.includes('parity:live-capture:completion-zsh'));
  } finally {
    rmTemp(fixture);
  }
});

test('cli-matrix-373 R2 P2#7: completion parity reads each shell top-level candidate list', () => {
  const pwsh = "$subcommands = [ordered]@{\n  'status' = 'Show (status)'\n  'self-update' = 'Update'\n}\n$subcommandFlags = @{\n  'ghost' = @('--json')\n}\n";
  assert.deepEqual([...extractCompletionTopLevelCommands('pwsh', pwsh)], ['status', 'self-update']);
  const bash = '# ghost\n  local commands="status self-update"\n  local global_flags="--ghost"\n';
  assert.deepEqual([...extractCompletionTopLevelCommands('bash', bash)], ['status', 'self-update']);
  const zsh = "  local -a commands\n  commands=(\n    'status:Show (read-only) status'\n    'self-update:Update'\n  )\n  # 'ghost:nope'\n";
  assert.deepEqual([...extractCompletionTopLevelCommands('zsh', zsh)], ['status', 'self-update']);
  const fish = "complete -c hm -n __fish_use_subcommand -a 'status self-update'\ncomplete -c hm -n '__fish_seen_subcommand_from status' -a ghost\n";
  assert.deepEqual([...extractCompletionTopLevelCommands('fish', fish)], ['status', 'self-update']);
  assert.equal(extractCompletionTopLevelCommands('bash', 'echo status'), null);
  assert.equal(extractCompletionTopLevelCommands('tcsh', bash), null);

  // A script with no candidate list is a failure, never a pass by substring
  const fixture = makeFixtureRepo('process.exit(0);\n');
  try {
    const res = runParityChecks({ repoRoot: fixture, liveCompletions: { bash: 'echo status backup' } });
    assert.ok(res.findings.some((f) => f.id === 'parity:completion-command-list:bash'));
    assert.equal(res.checks.some((c) => c.id === 'parity:completion-command:bash:status'), false);
  } finally {
    rmTemp(fixture);
  }
});

test('cli-matrix-373 R2 P2#8 / P2#9: root help rejects subcommand-only flags; every command help is checked for global options', () => {
  const fixture = makeFixtureRepo('process.exit(0);\n');
  try {
    const liveRootHelp = '\nUsage:\n  hm status [--json]    S\n\nGlobal Options:\n  --help               Help\n  --timeout            Timeout\n  --note               Subcommand-only flag\n';
    const cmdHelp = (name, globals) => `\nhm ${name} - X\n\nUsage:\n  hm ${name}\n\nGlobal Options:\n${globals.map((g) => `  ${g}    text`).join('\n')}\n`;
    const res = runParityChecks({
      repoRoot: fixture,
      liveRootHelp,
      // `status` documents every global flag; `backup` (the second entry) omits --timeout
      liveHelpByCmd: new Map([
        ['status', cmdHelp('status', ['-h', '--help', '--timeout'])],
        ['backup', cmdHelp('backup', ['-h', '--help'])],
      ]),
    });
    const byId = new Map(res.checks.map((c) => [c.id, c]));
    assert.equal(byId.get('parity:root-help-flag:--note').status, 'fail', '--note is registered on backup only');
    assert.equal(byId.get('parity:root-help-flag:--timeout').status, 'pass');

    assert.equal(byId.get('parity:global-flag-in-cmd-help:status:--timeout').status, 'pass');
    const miss = byId.get('parity:global-flag-in-cmd-help:backup:--timeout');
    assert.equal(miss.status, 'fail');
    assert.equal(miss.command, 'backup');
    assert.match(miss.message, /hm backup --help/);
    assert.equal(res.checks.filter((c) => c.rule === 'global-flag-documented-in-cmd-help').length, 6);
    assert.equal(new Set(res.checks.map((c) => c.id)).size, res.checks.length, 'check ids are unique');
  } finally {
    rmTemp(fixture);
  }
});

test('cli-matrix-373 R2 P2#10: a --json error case always needs the JSON error payload on stdout', async () => {
  const caseId = 'invalid:doctor:--json --format github (conflict)';
  const runWith = async (binSrc) => {
    const fixture = makeFixtureRepo(binSrc);
    try {
      return (await runExecutionMatrix({ repoRoot: fixture, caseId })).checks[0];
    } finally {
      rmTemp(fixture);
    }
  };
  // stderr text alone used to pass
  const stderrOnly = await runWith(`process.stderr.write('Error: conflict\\n');\nprocess.exit(2);\n`);
  assert.equal(stderrOnly.status, 'fail');
  assert.equal(stderrOnly.rule, 'json-error-payload');
  // stderr text plus a wrong stdout payload used to pass too
  const wrongShape = await runWith(`process.stderr.write('Error: conflict\\n');\nconsole.log('{"ok":true}');\nprocess.exit(2);\n`);
  assert.equal(wrongShape.rule, 'json-error-payload');
  const good = await runWith(`process.stderr.write('Error: conflict\\n');\nconsole.log('{"ok":false,"error":"conflict"}');\nprocess.exit(2);\n`);
  assert.equal(good.status, 'pass');
});

test('cli-matrix-373 R2 P2#11: every registered flag has an execution case or a documented skip reason', () => {
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const cases = [
    { category: 'setup', args: ['backup', 'create', '--note', 'matrix-seed', '--json'] },
    ...buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { seedBackupId: 'seed', wslDryRunExit: [1], platform: 'linux', hostIsolation: true }),
  ];
  const coverage = evaluateFlagCoverage(meta, cases);
  assert.deepEqual(coverage.filter((c) => c.status === 'fail').map((c) => c.option), []);
  const skipped = coverage.filter((c) => c.status === 'skip');
  assert.deepEqual(skipped.map((c) => c.option).sort(), Object.keys(FLAG_COVERAGE_SKIPS).sort(), 'no stale or shadowed skip reason');
  for (const c of skipped) assert.ok(c.message.length > 'Skipped: '.length + 10, `${c.option} needs a real reason`);
  for (const flag of ['--yes', '-y', '--pid', '--session', '--url', '--token-file', '--ca', '--ansi', '--hitmap', '--idle', '--tab', '--modal', '--text', '--scan', '--stop', '--note']) {
    assert.equal(coverage.find((c) => c.option === flag).status, 'pass', `${flag} has an execution case`);
  }

  // A newly registered flag with no case and no skip reason fails
  const grown = { ...meta, commandSpecs: meta.commandSpecs.map((s, i) => (i === 0 ? { ...s, allowedFlags: [...s.allowedFlags, '--brand-new-flag'] } : s)) };
  const fail = evaluateFlagCoverage(grown, cases).filter((c) => c.status === 'fail');
  assert.deepEqual(fail.map((c) => c.id), ['coverage:flag:--brand-new-flag']);
  assert.equal(fail[0].rule, 'flag-execution-coverage');
  // A rejected (invalid-category) invocation is not coverage
  const invalidOnly = evaluateFlagCoverage(grown, [...cases, { category: 'invalid', args: ['status', '--brand-new-flag'] }]);
  assert.equal(invalidOnly.find((c) => c.option === '--brand-new-flag').status, 'fail');
});

test('cli-matrix-373 R2 P2#12: the WSL dry-run probe runs both production queries and falls back to Sysnative', () => {
  assert.deepEqual(WSL_DRY_RUN_PROBE_QUERIES, [['--list', '--verbose'], ['--list', '--running', '--quiet']]);
  const statusSrc = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'status.js'), 'utf8');
  for (const q of WSL_DRY_RUN_PROBE_QUERIES) {
    assert.ok(statusSrc.includes(`[${q.map((a) => `'${a}'`).join(', ')}]`), `production still runs wsl.exe ${q.join(' ')}`);
  }

  const resolveSystemRoot = () => 'C:\\Windows';
  const sysnativeOnly = (p) => p === 'C:\\Windows\\Sysnative\\wsl.exe';
  assert.equal(resolveTrustedWslExe({ resolveSystemRoot, isFile: () => true }), 'C:\\Windows\\System32\\wsl.exe');
  assert.equal(resolveTrustedWslExe({ resolveSystemRoot, isFile: sysnativeOnly }), 'C:\\Windows\\Sysnative\\wsl.exe');
  assert.equal(resolveTrustedWslExe({ resolveSystemRoot, isFile: () => false }), null);
  assert.equal(resolveTrustedWslExe({ resolveSystemRoot: () => 'relative', isFile: () => true }), null);

  const calls = [];
  const ok = expectedWslShutdownDryRunExit({ platform: 'win32', resolveSystemRoot, isFile: sysnativeOnly, run: (exe, args) => (calls.push([exe, args]), 0) });
  assert.deepEqual(ok, [0]);
  assert.deepEqual(calls, WSL_DRY_RUN_PROBE_QUERIES.map((q) => ['C:\\Windows\\Sysnative\\wsl.exe', q]));
  // The list works but the running-distro query fails: production exits 1
  const runningFails = (exe, args) => (args.includes('--running') ? 1 : 0);
  assert.deepEqual(expectedWslShutdownDryRunExit({ platform: 'win32', resolveSystemRoot, isFile: () => true, run: runningFails }), [1]);
  assert.deepEqual(expectedWslShutdownDryRunExit({ platform: 'win32', resolveSystemRoot, isFile: () => false, run: () => 0 }), [1]);
});

test('cli-matrix-373 R2 P2#13: the open-issue lookup keeps only small fields and stops on errors or the page cap', () => {
  const f = {
    id: 'meta:root:-V',
    category: 'meta',
    command: 'root',
    option: '-V',
    rule: 'exit-code',
    message: 'm',
    fingerprint: computeFindingFingerprint({ category: 'meta', command: 'root', option: '-V', rule: 'exit-code' }),
  };
  // A page full of pull requests has count 100 and no issues: the lookup must go on to page 2
  const calls = [];
  const res = executeBugFiling([f], {
    dryRun: true,
    ghRunner: (args) => {
      calls.push(args);
      if (calls.length === 1) return { status: 0, stdout: JSON.stringify({ count: 100, issues: [] }), stderr: '' };
      return { status: 0, stdout: JSON.stringify({ count: 1, issues: [{ number: 7, title: 't', labels: ['area: cli'], fingerprints: [f.fingerprint], body: 'x'.repeat(5000) }] }), stderr: '' };
    },
  });
  assert.equal(calls.length, 2);
  assert.equal(res.plans[0].status, 'skipped-duplicate');
  assert.equal(res.plans[0].existingIssue, 7);

  // A failure on page 2 is a lookup error that blocks live creation
  let n = 0;
  const midFail = executeBugFiling([f], {
    dryRun: false,
    ghRunner: () => (++n === 1 ? { status: 0, stdout: JSON.stringify({ count: 100, issues: [] }), stderr: '' } : { status: 1, stdout: '', stderr: 'HTTP 502' }),
  });
  assert.equal(midFail.ghLookupError, 'HTTP 502');
  assert.equal(midFail.plans[0].status, 'blocked');
  assert.equal(n, 2, 'no gh issue create call after a failed lookup');

  // Malformed page output and an endless listing both end in an explicit error
  assert.match(executeBugFiling([f], { dryRun: true, ghRunner: () => ({ status: 0, stdout: '[]', stderr: '' }) }).ghLookupError, /Failed to parse gh open-issue page 1/);
  let pages = 0;
  const endless = executeBugFiling([f], { dryRun: true, ghRunner: () => (pages++, { status: 0, stdout: JSON.stringify({ count: 100, issues: [] }), stderr: '' }) });
  assert.equal(pages, 100);
  assert.match(endless.ghLookupError, /stopped after 100 pages/);
});

// ============================================================================
// R3 Codex review regressions
// ============================================================================

test('cli-matrix-373 R3 P1#2: Windows tree kill uses the trusted taskkill path with a bounded timeout', () => {
  const spawned = [];
  const exe = 'C:\\Windows\\System32\\taskkill.exe';
  const ok = killProcessTree({ pid: 4242, kill: () => false }, 'SIGKILL', {
    platform: 'win32',
    resolveTaskkillExe: () => exe,
    spawnSyncFn: (file, args, opts) => (spawned.push({ file, args, opts }), { status: 0 }),
  });
  assert.equal(ok, true);
  assert.equal(spawned.length, 1);
  assert.equal(spawned[0].file, exe);
  assert.deepEqual(spawned[0].args, ['/pid', '4242', '/T', '/F']);
  assert.equal(spawned[0].opts.timeout, 5000);
  assert.equal(spawned[0].opts.shell, false);

  // No trusted taskkill: nothing is spawned by bare name; the direct child is still signalled
  let direct = 0;
  const fallback = killProcessTree({ pid: 4242, kill: () => (direct++, true) }, 'SIGKILL', {
    platform: 'win32',
    resolveTaskkillExe: () => null,
    spawnSyncFn: () => assert.fail('must not spawn without a trusted taskkill path'),
  });
  assert.equal(fallback, true);
  assert.equal(direct, 1);
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cli-matrix.mjs'), 'utf8');
  assert.doesNotMatch(src, /spawnSync\(\s*'taskkill'/);
});

test('cli-matrix-373 R3 P2#4: Windows bug-report cases that collect diagnostics need --allow-real-wsl', () => {
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const report = (cases) =>
    cases.filter((c) => (c.command === 'bug-report' || c.args.includes('--bug-report')) && c.category !== 'help' && c.category !== 'invalid');
  const live = (cases) => report(cases).filter((c) => !c.args.includes('--no-diagnostics'));
  const win = buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'win32' });
  // --no-diagnostics returns before WSL discovery, so Windows still runs those cases
  const noDiag = report(win).filter((c) => c.args.includes('--no-diagnostics'));
  assert.ok(noDiag.length >= 3);
  for (const c of noDiag) assert.equal(c.skipReason ?? null, null, `${c.id} must run on Windows`);
  const blocked = live(win);
  assert.ok(blocked.some((c) => c.args.includes('--diagnostics')), 'the --diagnostics case exists');
  assert.ok(blocked.some((c) => c.command === 'doctor'), 'doctor --bug-report is covered');
  for (const c of blocked) assert.match(c.skipReason, /--allow-real-wsl/, `${c.id} must be skipped`);
  const allowed = live(buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'win32', allowRealWsl: true, wslDryRunExit: [0] }));
  const offWindows = live(buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { platform: 'linux' }));
  for (const c of [...allowed, ...offWindows]) assert.equal(c.skipReason ?? null, null);
});

test('cli-matrix-373 R3 P2#5: a descendant that holds the pipes open cannot delay the result past the drain deadline', { skip: process.platform === 'win32' }, async (t) => {
  t.after(disableV8CoverageForChildren()); // #431: force-killed fixture tree, sandbox env has no own key
  assert.equal(DEFAULT_PIPE_DRAIN_MS, 2000);
  const sandbox = createIsolatedSandbox({ seedCaches: false });
  const pidFile = path.join(sandbox.tmp, 'holder.pid');
  let holderPid = 0;
  try {
    const parent = path.join(sandbox.tmp, 'pipe-holder.mjs');
    // The detached grandchild leaves the process group and inherits stdout/stderr, then the parent exits.
    fs.writeFileSync(
      parent,
      `import { spawn } from 'node:child_process';
import fs from 'node:fs';
const gc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 20000)'], { detached: true, stdio: ['ignore', 'inherit', 'inherit'] });
fs.writeFileSync(${JSON.stringify(pidFile)}, String(gc.pid));
gc.unref();
process.stdout.write('done\\n');
`,
      'utf8'
    );
    const t0 = Date.now();
    const res = await runHmSubprocess([], sandbox, { hmBin: parent, timeoutMs: 15_000, pipeDrainMs: 300, useFetchStub: false });
    holderPid = Number(fs.readFileSync(pidFile, 'utf8'));
    assert.ok(Date.now() - t0 < 8000, 'resolved at the drain deadline, not at the holder exit or the timeout');
    assert.equal(res.pipeDrainTimedOut, true);
    assert.equal(res.timedOut, false);
    assert.equal(res.status, 0);
    assert.equal(res.stdout, 'done\n');

    // A normal command reports no drain timeout
    const quick = path.join(sandbox.tmp, 'quick.mjs');
    fs.writeFileSync(quick, "process.stdout.write('ok\\n');\n", 'utf8');
    const plain = await runHmSubprocess([], sandbox, { hmBin: quick, timeoutMs: 15_000, pipeDrainMs: 300, useFetchStub: false });
    assert.equal(plain.pipeDrainTimedOut, false);
    assert.equal(plain.stdout, 'ok\n');
  } finally {
    if (holderPid) {
      try {
        process.kill(holderPid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    sandbox.cleanup();
  }
});

test('cli-matrix-373 R3 P2#6: a flag whose cases were all skipped is reported as skipped, never as pass', () => {
  const meta = { globalFlags: [], rootAllowedFlags: [], commandSpecs: [{ allowedFlags: ['--all', '--json', '--mixed'] }] };
  const cases = [
    { category: 'json', args: ['repair', '--all', '--json'], skipReason: 'why-skipped' },
    { category: 'json', args: ['status', '--json'] },
    { category: 'options', args: ['x', '--mixed'], skipReason: 'other' },
    { category: 'options', args: ['y', '--mixed=1'] },
  ];
  const byFlag = Object.fromEntries(evaluateFlagCoverage(meta, cases, {}).map((c) => [c.option, c]));
  assert.equal(byFlag['--all'].status, 'skip');
  assert.equal(byFlag['--all'].rule, 'skipped');
  assert.equal(byFlag['--all'].message, 'Skipped: why-skipped');
  assert.equal(byFlag['--json'].status, 'pass');
  assert.equal(byFlag['--mixed'].status, 'pass', 'one executed case is enough');

  // Real matrix with defaults: repair is the only user of --all, so --all is a skip with the isolation reason
  const real = extractCliMetadataFromSource(REPO_ROOT);
  const realCases = buildExecutionMatrix(real, PLACEHOLDER_SANDBOX, { seedBackupId: 'seed', wslDryRunExit: [1], platform: 'linux' });
  const all = evaluateFlagCoverage(real, realCases).find((c) => c.option === '--all');
  const executedElsewhere = realCases.some((c) => !c.skipReason && c.category !== 'invalid' && c.args.includes('--all'));
  assert.equal(all.status, executedElsewhere ? 'pass' : 'skip');
  if (!executedElsewhere) assert.equal(all.message, `Skipped: ${HOST_ISOLATION_SKIP_REASON}`);
});

test('cli-matrix-373 R3 P2#7: an empty src/cli/shared.js is a zero-command-specs input error', () => {
  const fixture = makeFixtureRepo('process.exit(0);\n');
  try {
    writeFixtureFiles(fixture, { 'src/cli/shared.js': '' });
    const errs = extractCliMetadataFromSource(fixture).inputErrors;
    assert.deepEqual(errs.map((e) => e.input), ['src/cli/shared.js']);
    assert.match(errs[0].reason, /No command specs found/);
    // A missing file reports the read error once, not a second zero-specs error
    fs.rmSync(path.join(fixture, 'src', 'cli', 'shared.js'));
    const missing = extractCliMetadataFromSource(fixture).inputErrors;
    assert.equal(missing.length, 1);
    assert.match(missing[0].reason, /missing or unreadable/);
  } finally {
    rmTemp(fixture);
  }
});

test('cli-matrix-373 R3 P2#8: parity captures respect --concurrency for root help and the shell completions', async () => {
  const run = async (concurrency) => {
    let inFlight = 0;
    let peak = 0;
    const seen = [];
    await runCliMatrix(
      matrixOpts({
        only: 'parity',
        concurrency,
        runSubprocess: async (args) => {
          seen.push(args.join(' '));
          peak = Math.max(peak, ++inFlight);
          await new Promise((r) => setTimeout(r, 5));
          inFlight--;
          return { status: 0, stdout: 'x\n', stderr: '', timedOut: false, outputLimitExceeded: false };
        },
      })
    );
    return { peak, seen };
  };
  const serial = await run(1);
  assert.equal(serial.peak, 1);
  for (const inv of ['--help', 'completion pwsh', 'completion bash', 'completion zsh']) assert.ok(serial.seen.includes(inv), inv);
  assert.ok((await run(4)).peak > 1, 'the stub does observe overlap when concurrency allows it');
});

test('cli-matrix-373 R3 P2#9: a coverage finding reproduces without an invalid --case id', () => {
  const meta = { globalFlags: [], rootAllowedFlags: [], commandSpecs: [{ allowedFlags: ['--brand-new-flag'] }] };
  const finding = evaluateFlagCoverage(meta, [], {})[0];
  assert.equal(finding.status, 'fail');
  assert.equal(finding.id, 'coverage:flag:--brand-new-flag');
  const body = buildBugReportPlans([finding])[0].body;
  assert.ok(body.includes('node scripts/cli-matrix.mjs --only execution --json'));
  assert.ok(!body.includes('--case'), 'coverage ids are not runnable case ids');
});

// ============================================================================
// R4 Codex review regressions
// ============================================================================

test('cli-matrix-373 R4 P1: gh and ps never resolve through PATH, and gh calls are bounded', () => {
  // ps: absolute system path only; with none available the process table is empty and no process is spawned
  assert.equal(resolveTrustedPsExe({ isFile: (p) => p === '/usr/bin/ps' }), '/usr/bin/ps');
  assert.equal(resolveTrustedPsExe({ isFile: () => false }), null);
  const psCalls = [];
  const rows = listDescendantPids(10, {
    psExe: '/bin/ps',
    spawnSyncFn: (file, args, opts) => (psCalls.push({ file, opts }), { status: 0, stdout: ' 20 10 10\n' }),
  });
  if (process.platform !== 'win32') {
    assert.deepEqual(rows, [{ pid: 20, pgid: 10 }]);
    assert.equal(psCalls[0].file, '/bin/ps');
    assert.equal(psCalls[0].opts.shell, false);
    assert.deepEqual(listDescendantPids(10, { psExe: null, spawnSyncFn: () => assert.fail('no ps without a trusted path') }), []);
  }

  // gh: resolved outside the checkout, with a timeout; no trusted gh means a blocked lookup and no spawn
  const f = { id: 'x', category: 'json', command: 'status', option: '--json', rule: 'exit-code', message: 'm', fingerprint: computeFindingFingerprint({ category: 'json', command: 'status', option: '--json', rule: 'exit-code' }) };
  const ghCalls = [];
  const ok = executeBugFiling([f], {
    dryRun: true,
    resolveGhExe: () => '/opt/trusted/gh',
    spawnSyncFn: (file, args, opts) => (ghCalls.push({ file, opts }), { status: 0, stdout: JSON.stringify({ count: 0, issues: [] }), stderr: '' }),
  });
  assert.equal(ok.ghLookupError, null);
  assert.equal(ghCalls[0].file, '/opt/trusted/gh');
  assert.equal(ghCalls[0].opts.timeout, GH_CALL_TIMEOUT_MS);
  const none = executeBugFiling([f], { dryRun: false, resolveGhExe: () => null, spawnSyncFn: () => assert.fail('must not spawn gh by bare name') });
  assert.match(none.ghLookupError, /No trusted gh executable/);
  assert.equal(none.plans[0].status, 'blocked');
  const slow = executeBugFiling([f], {
    dryRun: false,
    resolveGhExe: () => '/opt/trusted/gh',
    spawnSyncFn: () => ({ status: null, stdout: '', stderr: '', error: Object.assign(new Error('spawnSync gh ETIMEDOUT'), { code: 'ETIMEDOUT' }) }),
  });
  assert.match(slow.ghLookupError, /gh api timed out after 30000ms/);
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cli-matrix.mjs'), 'utf8');
  assert.doesNotMatch(src, /spawnSync\(\s*'(?:gh|ps)'/);
  assert.equal(WSL_PROBE_TIMEOUT_MS, 4000);
});

test('cli-matrix-373 R4 P1: HM_DISABLE_HOST_DISCOVERY also disables the direct leftover-artifact scan', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-artifacts-'));
  const prev = process.env.HM_DISABLE_HOST_DISCOVERY;
  try {
    fs.mkdirSync(path.join(dir, 'claude.old'));
    const config = { customHarnesses: [] };
    process.env.HM_DISABLE_HOST_DISCOVERY = '1';
    assert.deepEqual(scanLeftoverArtifacts({ config }), [], 'no host directory is scanned');
    // Explicit fixture directories still run under the switch, with the same result as without it
    const withSwitch = scanLeftoverArtifacts({ config, checkDirs: [dir] });
    assert.equal(withSwitch.length, 1, 'the fixture artifact is found with the switch on');
    assert.ok(JSON.stringify(withSwitch).includes('claude.old'));
    delete process.env.HM_DISABLE_HOST_DISCOVERY;
    assert.deepEqual(withSwitch, scanLeftoverArtifacts({ config, checkDirs: [dir] }));
  } finally {
    if (prev === undefined) delete process.env.HM_DISABLE_HOST_DISCOVERY;
    else process.env.HM_DISABLE_HOST_DISCOVERY = prev;
    rmTemp(dir);
  }
});

test('cli-matrix-373 R4 P2: a parity capture that exceeds the pipe-drain deadline is a live-capture failure', async () => {
  const report = await runCliMatrix(
    matrixOpts({
      only: 'parity',
      runSubprocess: async () => ({ status: 0, stdout: 'x\n', stderr: '', timedOut: false, outputLimitExceeded: false, pipeDrainTimedOut: true }),
    })
  );
  const drained = report.findings.filter((x) => x.rule === 'live-capture');
  assert.ok(drained.length >= 4);
  for (const x of drained) assert.match(x.message, /kept stdout\/stderr open/);
});

// ============================================================================
// R5 Codex review regressions
// ============================================================================

test('cli-matrix-373 R5 P1: the WSL probe path comes from the authoritative system root, never the environment', () => {
  const prev = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR };
  try {
    process.env.SystemRoot = 'Z:\\attacker';
    process.env.WINDIR = 'Z:\\attacker';
    assert.equal(resolveTrustedWslExe({ resolveSystemRoot: () => 'C:\\Windows', isFile: () => true }), 'C:\\Windows\\System32\\wsl.exe');
    assert.equal(resolveTrustedWslExe({ resolveSystemRoot: () => null, isFile: () => true }), null, 'no trusted root: no probe');
    if (process.platform !== 'win32') assert.equal(resolveTrustedWslExe({ isFile: () => true }), null);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('cli-matrix-373 R5 P1: a recorded descendant is signalled only while pid, group and start time still match', { skip: process.platform === 'win32' }, () => {
  const start = 'Wed Dec  9 07:26:00 2026';
  const table = [`  20 10  10 ${start}`, '  30  1  30 Wed Dec  9 07:30:00 2026'].join('\n');
  assert.deepEqual(listDescendantPids(10, { psOutput: table }), [{ pid: 20, pgid: 10, start }]);
  const recorded = [
    { pid: 20, pgid: 10, start },
    { pid: 30, pgid: 30, start }, // pid 30 was reused by a process with another start time
    { pid: 40, pgid: 40, start }, // gone
    { pid: 20, pgid: 10 }, // no recorded start time: identity unknown
  ];
  assert.deepEqual(filterSameLiveProcesses(recorded, { psOutput: table }), [{ pid: 20, pgid: 10, start }]);
  assert.deepEqual(filterSameLiveProcesses(recorded, { psOutput: '' }), []);

  // skipGroup: a reaped leader's group id is never signalled
  const sent = [];
  killProcessTree({ pid: 4242, kill: () => false }, 'SIGKILL', { platform: 'linux', skipGroup: true, listDescendants: () => [{ pid: 20, pgid: 10 }], killFn: (pid, sig) => sent.push([pid, sig]) });
  assert.deepEqual(sent, [[20, 'SIGKILL']]);
  // The real table carries a start time for this process
  const self = filterSameLiveProcesses([{ pid: process.pid, pgid: -1, start: 'x' }]);
  assert.deepEqual(self, []);
});

// ============================================================================
// R6 Codex review regressions
// ============================================================================

/** Minimal stand-in for a spawned child: the test decides when it writes, exits and closes. */
function fakeChild(pid) {
  const child = new EventEmitter();
  child.pid = pid;
  child.stdout = Object.assign(new EventEmitter(), { destroy() {} });
  child.stderr = Object.assign(new EventEmitter(), { destroy() {} });
  child.kill = () => false;
  return child;
}

test('cli-matrix-373 R6 HIGH#1: on Windows the sandbox SystemRoot and WINDIR are the authoritative root, never the inherited values', (t) => {
  const prev = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR, windir: process.env.windir };
  const made = [];
  const winRoots = (env) => Object.entries(env).filter(([k]) => /^(?:systemroot|windir)$/i.test(k)).sort();
  try {
    process.env.SystemRoot = 'Z:\\attacker';
    process.env.WINDIR = 'Z:\\attacker';
    const trusted = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false, platform: 'win32', resolveSystemRoot: () => 'C:\\Windows' });
    made.push(trusted);
    assert.deepEqual(winRoots(trusted.env), [['SystemRoot', 'C:\\Windows'], ['WINDIR', 'C:\\Windows']]);
    assert.deepEqual(trusted.env.PATH.split(';'), [trusted.binDir, 'C:\\Windows\\System32']);
    assert.ok(!trusted.env.PATH.includes('attacker'));
    // The child resolves the same wsl.exe as the probe
    assert.equal(
      resolveTrustedWslExe({ resolveSystemRoot: () => trusted.env.SystemRoot, isFile: () => true }),
      resolveTrustedWslExe({ resolveSystemRoot: () => 'C:\\Windows', isFile: () => true })
    );

    // No trusted root: no sandbox, so no child starts and no directory is left behind
    const mkdtemp = t.mock.method(fs, 'mkdtempSync');
    for (const bad of [null, '', 'relative']) {
      assert.throws(
        () => createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false, platform: 'win32', resolveSystemRoot: () => bad }),
        /trusted Windows system root is not available/
      );
    }
    assert.equal(mkdtemp.mock.callCount(), 0);
  } finally {
    for (const s of made) s.cleanup();
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

test('cli-matrix-373 R6 HIGH#2: after the child is reaped its group is never signalled, and a recycled descendant pid is dropped', { skip: process.platform === 'win32' }, async () => {
  const start = 'Wed Dec  9 07:26:00 2026';
  const child = fakeChild(4242);
  // 20: in the child's group. 21: detached group leader. 22: detached, pid recycled before exit.
  let table = [`  20 4242 4242 ${start}`, `  21 4242 21 ${start}`, `  22 4242 22 ${start}`].join('\n');
  const sent = [];
  const sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false });
  try {
    const done = runHmSubprocess(['status'], sandbox, {
      spawnFn: () => child,
      maxOutputBytes: 4,
      psOutputFn: () => table,
      killFn: (pid, sig) => sent.push([pid, sig]),
    });
    child.stdout.emit('data', Buffer.from('over the limit')); // records the descendants and sends SIGKILL
    assert.deepEqual(sent, [[-4242, 'SIGKILL'], [-21, 'SIGKILL'], [-22, 'SIGKILL']]);

    sent.length = 0;
    table = [`  20 4242 4242 ${start}`, `  21 1 21 ${start}`, '  22 1 22 Wed Dec  9 07:59:00 2026', `  99 4242 4242 ${start}`].join('\n');
    child.emit('exit', null, 'SIGKILL');
    // No group signal, no recycled pid 22, no pid 99 that was never recorded before exit
    assert.deepEqual(sent, [[20, 'SIGKILL'], [-21, 'SIGKILL']]);

    // An interruption while the pipes still drain: the reaped child is no longer tracked, so nothing is sent
    sent.length = 0;
    stopActiveMatrixProcesses({ killFn: (pid, sig) => sent.push([pid, sig]), listDescendants: () => [] });
    assert.deepEqual(sent, []);

    child.emit('close', null, 'SIGKILL');
    const res = await done;
    assert.equal(res.outputLimitExceeded, true);
  } finally {
    sandbox.cleanup();
  }
});

test('cli-matrix-373 R6 HIGH#3: the SIGKILL escalation checks pid, group and start time again for every recorded descendant', { skip: process.platform === 'win32' }, async () => {
  const start = 'Wed Dec  9 07:26:00 2026';
  const child = fakeChild(4242);
  let table = [`  21 4242 21 ${start}`, `  22 4242 22 ${start}`, `  23 4242 23 ${start}`, `  24 4242 24 ${start}`].join('\n');
  const sent = [];
  let onKill = () => {};
  const sandbox = createIsolatedSandbox({ repoRoot: REPO_ROOT, seedCaches: false });
  // The runner's timers are unref'd and the fake child holds no handle: this referenced timer keeps the
  // event loop alive until the escalation fires, and bounds the wait.
  let deadline;
  const expired = new Promise((_, reject) => {
    deadline = setTimeout(() => reject(new Error('the SIGKILL escalation did not fire within 5 s')), 5000);
  });
  try {
    const done = runHmSubprocess(['status'], sandbox, {
      spawnFn: () => child,
      timeoutMs: 10,
      psOutputFn: () => table,
      killFn: (pid, sig) => {
        sent.push([pid, sig]);
        onKill(pid, sig);
      },
    });
    const escalated = new Promise((resolve) => {
      onKill = (pid, sig) => {
        if (pid === -4242 && sig === 'SIGTERM') {
          // Between SIGTERM and SIGKILL: 22 gets a new start time, 23 a new group, 24 is gone.
          table = [`  21 1 21 ${start}`, '  22 1 22 Wed Dec  9 07:59:00 2026', `  23 1 77 ${start}`].join('\n');
        }
        if (pid === -4242 && sig === 'SIGKILL') setImmediate(resolve);
      };
    });
    await Promise.race([escalated, expired]);
    child.emit('exit', null, 'SIGKILL');
    child.emit('close', null, 'SIGKILL');
    const res = await done;
    assert.equal(res.timedOut, true);
    assert.deepEqual(sent.filter(([, sig]) => sig === 'SIGTERM'), [[-4242, 'SIGTERM'], [-21, 'SIGTERM'], [-22, 'SIGTERM'], [-23, 'SIGTERM'], [-24, 'SIGTERM']]);
    // Escalation (-4242, -21), then the exit pass (-21): never 22, 23 or 24, and no group signal after exit
    assert.deepEqual(sent.filter(([, sig]) => sig === 'SIGKILL'), [[-4242, 'SIGKILL'], [-21, 'SIGKILL'], [-21, 'SIGKILL']]);
  } finally {
    clearTimeout(deadline);
    sandbox.cleanup();
  }
});

test('cli-matrix-373 R7 HIGH: tree cleanup resolves taskkill.exe from the authoritative system root, never the environment', () => {
  const prev = { SystemRoot: process.env.SystemRoot, WINDIR: process.env.WINDIR };
  try {
    process.env.SystemRoot = 'Z:\\attacker';
    process.env.WINDIR = 'Z:\\attacker';
    const resolveSystemRoot = () => 'C:\\Windows';
    assert.equal(resolveTrustedTaskkillExe({ resolveSystemRoot, isFile: () => true }), 'C:\\Windows\\System32\\taskkill.exe');
    assert.equal(resolveTrustedTaskkillExe({ resolveSystemRoot, isFile: (p) => /Sysnative/.test(p) }), 'C:\\Windows\\Sysnative\\taskkill.exe');
    assert.equal(resolveTrustedTaskkillExe({ resolveSystemRoot, isFile: () => false }), null);
    assert.equal(resolveTrustedTaskkillExe({ resolveSystemRoot: () => null, isFile: () => true }), null, 'no trusted root: fail closed');
    if (process.platform !== 'win32') assert.equal(resolveTrustedTaskkillExe({ isFile: () => true }), null);
  } finally {
    for (const [k, v] of Object.entries(prev)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'cli-matrix.mjs'), 'utf8');
  assert.doesNotMatch(src, /resolveWindowsTaskkillExe/, 'the environment-based resolver is not used');
  assert.match(src, /deps\.resolveTaskkillExe \|\| resolveTrustedTaskkillExe/);
});

test('cli-matrix-373 R8 HIGH: HM_DISABLE_HOST_DISCOVERY also disables the host utility scan and its version probes', async () => {
  const prev = process.env.HM_DISABLE_HOST_DISCOVERY;
  const noSpawn = () => assert.fail('no host binary is probed under the switch');
  // A private directory, not the shared os.tmpdir(): the scan opens files under homeDir
  const homeDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-matrix-home-'));
  try {
    process.env.HM_DISABLE_HOST_DISCOVERY = '1';
    assert.deepEqual(getInstalledUtilities({ spawnSync: noSpawn, spawn: noSpawn }), []);
    assert.deepEqual(await getInstalledUtilitiesAsync({ probeVersions: true, spawnSync: noSpawn, spawn: noSpawn }), []);
    // An explicit fixture still runs under the switch, with the same result as without it
    const fixture = { homeDir, pathEnv: '', probeVersions: false };
    const withSwitch = scanInstalledUtilities(fixture);
    assert.ok(withSwitch.length > 0, 'the fixture scan lists the catalog');
    delete process.env.HM_DISABLE_HOST_DISCOVERY;
    assert.deepEqual(withSwitch, scanInstalledUtilities(fixture));
  } finally {
    if (prev === undefined) delete process.env.HM_DISABLE_HOST_DISCOVERY;
    else process.env.HM_DISABLE_HOST_DISCOVERY = prev;
    rmTemp(homeDir);
  }
});

test('cli-matrix-373 #231: extractHelpOutputMetadata reads grouped root help (Commands groups, Root Options)', () => {
  const help = extractHelpOutputMetadata(
    [
      'Usage:',
      '  hm <command> [options] [args...]     Run a CLI subcommand',
      '',
      'Commands:',
      '  Core:',
      '    hm status [--fresh] [--plain|--json]         Show installed harnesses',
      '    hm update <id|--all> [-q]                    Update a harness',
      '    hm doctor [id|--fix|--live|--project|--repo… Diagnose issues',
      '',
      '  Ecosystem:',
      '    hm mcp-server                                Start the MCP server',
      '',
      'Global Options:',
      '  -q               Quiet',
      '  --quiet          Quiet',
      '',
      'Root Options:',
      '  --plain                     Tab-separated records',
      '',
      'Environment:',
      '  HM_THEME=<id>                 Not a flag: --ignored',
    ].join('\n'),
    { isRoot: true }
  );
  for (const cmd of ['status', 'update', 'doctor', 'mcp-server']) assert.ok(help.commands.has(cmd), `missing ${cmd}`);
  assert.equal(help.commands.has('core'), false, 'a group heading is not a command');
  assert.deepEqual([...help.perCommandUsageFlags.get('status')].sort(), ['--fresh', '--json', '--plain']);
  assert.deepEqual([...help.perCommandUsageFlags.get('update')].sort(), ['--all', '-q']);
  // A flag that the usage column cut off with an ellipsis is not reported as a documented flag.
  assert.deepEqual([...help.perCommandUsageFlags.get('doctor')].sort(), ['--fix', '--live', '--project']);
  assert.deepEqual([...help.globalFlags].sort(), ['--plain', '--quiet', '-q']);
});

test('cli-matrix-373 #232: -q, --quiet and --plain have execution cases on every command that registers them', () => {
  const meta = extractCliMetadataFromSource(REPO_ROOT);
  const cases = buildExecutionMatrix(meta, PLACEHOLDER_SANDBOX, { seedBackupId: 'seed', wslDryRunExit: [1], platform: 'linux', hostIsolation: true });
  const coverage = new Map(evaluateFlagCoverage(meta, cases).map((c) => [c.option, c.status]));
  for (const flag of ['-q', '--quiet', '--plain']) assert.equal(coverage.get(flag), 'pass', `${flag} needs an execution case`);

  const plainCases = cases.filter((c) => c.category === 'plain');
  const plainSpecs = meta.commandSpecs.filter((sp) => sp.allowedFlags.includes('--plain')).map((sp) => sp.name);
  assert.ok(plainSpecs.length > 0);
  for (const name of [...plainSpecs, 'root']) {
    assert.ok(plainCases.some((c) => c.command === name), `no --plain case for ${name}`);
  }
  for (const c of plainCases) {
    assert.ok(c.args.includes('--plain') && !c.args.includes('--json'), c.id);
    assert.equal(c.expectPlain, true);
    assert.equal(c.envPatch.FORCE_COLOR, '1', '--plain must win over FORCE_COLOR');
  }
  for (const flag of ['-q', '--quiet']) {
    assert.equal(cases.find((c) => c.id === `quiet:refresh:${flag}`).expectEmptyStdout, true);
    assert.equal(cases.find((c) => c.id === `quiet:status:--json ${flag}`).expectJson, true);
  }
  // The plain-record rule leaves ESC to the no-ansi rule, so every plain case must also run that rule.
  for (const c of cases.filter((tc) => tc.expectPlain)) assert.equal(c.expectNoAnsi, true, c.id);
  const conflict = cases.find((c) => c.id === 'invalid:status:--plain --json (conflict)');
  assert.deepEqual(conflict.expectExit, [2]);
  assert.equal(conflict.expectJsonError, false, 'the conflict is reported on stderr only');
  // The text-mode `rules --effective` case is not a JSON case.
  const eff = cases.find((c) => c.id === 'opt:rules:--effective --cwd');
  assert.ok(eff, 'the text-mode rules --effective case exists');
  assert.ok(!eff.expectJson);
  assert.equal(cases.some((c) => c.id === 'json:rules:--effective --cwd'), false);
});

test('cli-matrix-373 #232: the runner fails stdout under -q and a control character in a --plain record', async () => {
  const runWith = async (binSrc, caseId) => {
    const fixture = makeFixtureRepo(binSrc);
    try {
      return (await runExecutionMatrix({ repoRoot: fixture, caseId })).checks[0];
    } finally {
      rmTemp(fixture);
    }
  };
  const noisy = await runWith(`console.log('Refreshed 3 harnesses');\n`, 'quiet:refresh:-q');
  assert.equal(noisy.status, 'fail');
  assert.equal(noisy.rule, 'quiet-empty-stdout');
  assert.equal((await runWith(`process.exit(0);\n`, 'quiet:refresh:-q')).status, 'pass');

  const broken = await runWith(`process.stdout.write('claude\\t1.0\\r\\ncodex\\t2.0\\n');\n`, 'quiet:status:--plain -q');
  assert.equal(broken.status, 'fail');
  assert.equal(broken.rule, 'plain-records');
  assert.equal((await runWith(`process.stdout.write('claude\\t1.0\\ncodex\\t2.0\\n');\n`, 'quiet:status:--plain -q')).status, 'pass');
  // A color leak keeps the no-ansi rule and its fingerprint.
  const colored = await runWith(`process.stdout.write('\\x1b[32mclaude\\x1b[0m\\t1.0\\n');\n`, 'quiet:status:--plain -q');
  assert.equal(colored.status, 'fail');
  assert.equal(colored.rule, 'no-ansi');
});
