// #893: exclude severity markers inside Markdown indented code blocks during verdict recovery
// while continuing to recognize nested list severity fields and fail-closed edge cases.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';

import {
  extractPreCommitAssessment,
  finalizeReviewResult,
  needsVerdictRecovery,
  shouldCountBlockedRound,
} from '../../scripts/adversarial-review.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const REVIEW_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'adversarial-review.mjs');
const SID = '01a2706d-232c-7f40-9009-344478c5eac6';
const ok = (stdout, extra = {}) => ({
  notFound: false,
  spawnError: null,
  code: 0,
  signal: null,
  stdout,
  stderr: '',
  sessionId: SID,
  ...extra,
});

function finalizeQuietly(result, reviewer, env = {}) {
  const saved = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = () => {};
  try {
    return finalizeReviewResult(result, { reviewer, isPreCommit: true, env });
  } finally {
    [console.log, console.error, console.warn] = saved;
  }
}

test('#893: severity markers inside four-space and tab indented code blocks are excluded', () => {
  const indentedExamples = [
    ['after blank line (bare field)', 'Report quotes an example:\n\n    Severity: HIGH\n    Location: src/a.js:1\n\nNo defects found.\n'],
    ['after blank line (bullet field)', 'The fixture tests:\n\n    - Severity: CRITICAL\n    - Location: src/a.js:1\n\nLooks clean.\n'],
    ['after blank line (tag and heading forms)', 'Quoted output:\n\n    - [HIGH] Example finding\n    ### [CRITICAL] Example\n    ## HIGH: Example\n    **Severity:** **HIGH**\n\nAll good.\n'],
    ['at start of report', '    - Severity: HIGH\n    - Location: src/a.js:1\n\nNo real issues.\n'],
    ['ends with indented code block', 'The parser test includes:\n\n    Severity: HIGH\n'],
    ['after ATX heading without blank line', '### Example fixture\n    - Severity: HIGH\n\nNo issues found.\n'],
    ['after thematic break without blank line', 'Checked diff.\n---\n    Severity: HIGH\n\nNo issues found.\n'],
    ['after Setext H1 without blank line', 'Example\n=======\n    Severity: HIGH\n\nNo issues found.\n'],
    ['after closing fence without blank line', '```js\nconst x = 1;\n```\n    Severity: HIGH\n\nNo issues found.\n'],
    ['after bare blockquote exit', '> Quoted line\n>\n    Severity: HIGH\n\nNo issues found.\n'],
    ['blank line inside indented code block', 'Example:\n\n    Finding 1:\n\n    Severity: HIGH\n    Location: src/a.js:1\n\nLooks fine.\n'],
    ['deeper first line then 4-space continuation', 'Example:\n\n      function demo() {\n    Severity: HIGH\n      }\n\nLooks fine.\n'],
    ['tab-indented code block', 'Example:\n\n\tSeverity: HIGH\n\t- Severity: CRITICAL\n\nLooks fine.\n'],
    ['indented code block inside bullet list (6 spaces)', '- Checked test fixture:\n\n      - Severity: HIGH\n      - Location: src/a.js:1\n\n- No concrete defects.\n'],
    ['indented code block inside ordered list (7 spaces)', '1. Checked test fixture:\n\n       Severity: CRITICAL\n\n2. No defects found.\n'],
    ['indented code block inside nested list (8 spaces)', '- Category\n  - Example:\n\n        Severity: HIGH\n\n- Clean.\n'],
    ['5+ spaces after list marker (CommonMark 5.2)', '-     Severity: HIGH\n\nLooks fine.\n'],
    ['empty list item followed by blank line then 4 spaces', '-\n\n    Severity: HIGH\n\nLooks fine.\n'],
    ['list-indented fenced code block (4 spaces)', '1. Example output:\n    ```\n    - Severity: HIGH\n    ```\n\nNo defects found.\n'],
    ['inline fenced code block on list line', '- ```\n  - Severity: HIGH\n  ```\n\nNo defects found.\n'],
    ['CRLF line endings (Windows)', 'Example:\r\n\r\n    - Severity: HIGH\r\n    - Location: src/a.js:1\r\n\r\nNo issues found.\r\n'],
  ];

  for (const reviewer of ['claude', 'codex']) {
    for (const [label, text] of indentedExamples) {
      const a = extractPreCommitAssessment(text, reviewer);
      assert.equal(a.isSeverityBlock, false, `${reviewer} (${label}): must not severity-block`);
      assert.equal(a.isBlock, false, `${reviewer} (${label}): must not block`);
      assert.deepEqual(a.severityCounts, { blocking: 0, advisory: 0 }, `${reviewer} (${label}): severity counts`);
      assert.equal(needsVerdictRecovery(ok(text), reviewer), true, `${reviewer} (${label}): should recover verdict`);
    }
  }

  // Codex prior assistant section with an indented code block also does not block recovery.
  const codexPrior = 'codex\nExample:\n\n    - Severity: HIGH\ncodex\nNo concrete defects found.\n';
  const priorAssessment = extractPreCommitAssessment(codexPrior, 'codex');
  assert.equal(priorAssessment.isSeverityBlock, false);
  assert.equal(priorAssessment.severityCounts.blocking, 0);
  assert.equal(needsVerdictRecovery(ok(codexPrior), 'codex'), true);
});

test('#893: nested list severity fields and real findings after code blocks are still recognized', () => {
  const realFindings = [
    ['2-space nested bullet under -', '- Command injection\n  - Severity: HIGH\n  - Location: src/a.js:10\n'],
    ['3-space nested bullet under 1.', '1. Command injection\n   - Severity: CRITICAL\n   - Location: src/a.js:10\n'],
    ['4-space nested bullet under 1.', '1. Command injection\n    - Severity: HIGH\n    - Location: src/a.js:10\n'],
    ['4-space nested bullet under -', '- Command injection\n    - Severity: HIGH\n    - Location: src/a.js:10\n'],
    ['3-level nested list', '- Security\n  - Command injection\n    - Severity: HIGH\n'],
    ['deeply nested list beyond 8 spaces', '- L1\n  - L2\n    - L3\n      - L4\n        - L5\n          - Severity: HIGH\n'],
    ['tab-indented nested list item', '- Command injection\n\t- Severity: HIGH\n'],
    ['loose nested list (3 spaces after blank line)', '1. Command injection\n\n   - Severity: HIGH\n'],
    ['loose nested list (4 spaces after blank line)', '1. Command injection\n\n    - Severity: CRITICAL\n'],
    ['list item continuation paragraph', '- Command injection\n  Severity: HIGH\n'],
    ['ordered list 4-space continuation paragraph', '1. Command injection\n    Severity: HIGH\n'],
    ['nested severity tag under list', '- Race condition\n    - [HIGH] Stale lock file\n'],
    ['nested parenthesized tag under ordered list', '1. Race condition\n   - **(critical)** Stale lock file\n'],
    ['heading inside wide ordered list', '10. Race condition\n    ### HIGH: stale lock file\n'],
    ['real finding immediately after indented code block', 'Example:\n\n    Severity: LOW\n\n- Severity: HIGH\n- Location: src/a.js:1\n'],
    ['real finding inside list after nested indented code block', '- Finding:\n  - Example:\n\n        Severity: LOW\n\n  - Severity: HIGH\n'],
    ['real finding after list-indented fenced code block', '1. Context:\n    ```js\n    const x = 1;\n    ```\n    - Severity: HIGH\n'],
    ['real finding after under-indented closing fence of list-nested fence', '1. Context:\n    ```js\n    const x = 1;\n  ```\n2. Real bug\n   - Severity: HIGH\n'],
    ['real finding after unclosed list-indented fence once dedented', '1. Example:\n    ```js\n    const x = 1;\n2. Real bug\n   - Severity: HIGH\n'],
    ['double-bullet nested list on one line', '- - Severity: HIGH\n'],
    ['4-space paragraph continuation without blank line stays fail-closed', 'Finding 1: Command injection in src/a.js\n    Severity: HIGH\n'],
    ['CRLF nested list finding (Windows)', '1. Command injection\r\n    - Severity: HIGH\r\n    - Location: src/a.js:10\r\n'],
  ];

  for (const reviewer of ['claude', 'codex']) {
    for (const [label, text] of realFindings) {
      const a = extractPreCommitAssessment(text, reviewer);
      assert.equal(a.isSeverityBlock, true, `${reviewer} (${label}): must severity-block`);
      assert.equal(a.isBlock, true, `${reviewer} (${label}): must block`);
      assert.equal(a.severityCounts.blocking, 1, `${reviewer} (${label}): exactly 1 blocking finding`);
      assert.equal(needsVerdictRecovery(ok(text), reviewer), false, `${reviewer} (${label}): must not re-ask`);
      assert.equal(shouldCountBlockedRound(ok(text), reviewer), true, `${reviewer} (${label}): counts blocked round`);
      assert.equal(finalizeQuietly(ok(text), reviewer), 1, `${reviewer} (${label}): exits 1`);
    }
  }

  // Indented code block inside a finding does not inflate blocking count while real markers still count.
  const mixed = [
    '- Finding 1:',
    '  - Example log:',
    '',
    '        Severity: CRITICAL',
    '',
    '  - Severity: LOW',
    '',
    '- Finding 2:',
    '  - Severity: HIGH',
  ].join('\n');
  const mixedAssessment = extractPreCommitAssessment(mixed, 'claude');
  assert.deepEqual(mixedAssessment.severityCounts, { blocking: 1, advisory: 1 });
  assert.equal(mixedAssessment.isSeverityBlock, true);
});

test('#893: fail-closed invariants and linear-time performance hold for edge cases', () => {
  for (const reviewer of ['claude', 'codex']) {
    // Unclosed list-indented fenced code block rejects verdict recovery (fail-closed).
    assert.equal(needsVerdictRecovery(ok('1. Example:\n    ```js\n    const x = 1;\n'), reviewer), false, `${reviewer}: unclosed nested fence`);

    // VERDICT: BLOCK inside an indented code block still blocks (never suppressed).
    const indentedBlock = extractPreCommitAssessment('Example:\n\n    VERDICT: BLOCK\n', reviewer);
    assert.equal(indentedBlock.isBlock, true, `${reviewer}: indented VERDICT: BLOCK stays fail-closed`);
    assert.equal(indentedBlock.hasVerdict, true);

    // VERDICT: PASS inside an indented code block still never passes.
    const indentedPass = extractPreCommitAssessment('Example:\n\n    VERDICT: PASS\n', reviewer);
    assert.equal(indentedPass.isPass, false, `${reviewer}: indented VERDICT: PASS must not pass`);
    assert.equal(indentedPass.hasVerdict, false);

    // 4-space heading continuation after a paragraph is not a valid ATX heading.
    const nonHeading = extractPreCommitAssessment('Note:\n    ### HIGH: quoted heading\n', reviewer);
    assert.equal(nonHeading.isSeverityBlock, false, `${reviewer}: 4-space heading continuation is not an ATX heading`);
  }

  // Codex: list-nested fence inside a [P3] item disqualifies native advisory auto-pass (fail-closed).
  const codexNestedFence = extractPreCommitAssessment('codex\n- [P3] Minor nit\n    ```\n    const x = 1;\n    ```\n', 'codex');
  assert.equal(codexNestedFence.hasNativeAdvisoryOnly, false);

  // Pathological whitespace / nested markers stay linear-time (no ReDoS).
  const started = process.hrtime.bigint();
  const deepMarkers = `${'- '.repeat(2000)}Severity: HIGH\n`;
  const wideIndent = `${' '.repeat(40000)}Severity: HIGH\n\n${'\t'.repeat(10000)}Severity: HIGH\n`;
  const longBreak = `${'- '.repeat(20000)}x\n`;
  extractPreCommitAssessment(`${deepMarkers}\n${wideIndent}\n${longBreak}`, 'claude');
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000, 'indented code block parsing must run in linear time');
});

// ---------------------------------------------------------------------------
// Subprocess integration test: real driver end-to-end
// ---------------------------------------------------------------------------

function findGitBin() {
  const pathKey = Object.keys(process.env).find((k) => k.toUpperCase() === 'PATH') || 'PATH';
  const name = process.platform === 'win32' ? 'git.exe' : 'git';
  for (const dir of (process.env[pathKey] || '').split(path.delimiter)) {
    const cand = path.join(dir.trim().replace(/^"|"$/g, ''), name);
    if (path.isAbsolute(cand) && fs.existsSync(cand) && fs.statSync(cand).isFile()) return cand;
  }
  throw new Error('git not found on PATH');
}
const GIT_BIN = findGitBin();

function gitOnlyDir(tempRoot) {
  const gitDir = path.dirname(GIT_BIN);
  const reviewers = process.platform === 'win32' ? ['codex.exe', 'codex.cmd', 'claude.exe', 'claude.cmd'] : ['codex', 'claude'];
  if (!reviewers.some((n) => fs.existsSync(path.join(gitDir, n)))) return gitDir;
  const dir = path.join(tempRoot, 'git-bin');
  fs.mkdirSync(dir, { recursive: true });
  if (!fs.existsSync(path.join(dir, path.basename(GIT_BIN)))) fs.symlinkSync(GIT_BIN, path.join(dir, path.basename(GIT_BIN)));
  return dir;
}

function createMockCli(binDir, name, body) {
  fs.mkdirSync(binDir, { recursive: true });
  if (process.platform === 'win32') {
    const script = path.join(binDir, `_${name}-mock.cjs`);
    fs.writeFileSync(script, body, 'utf8');
    fs.writeFileSync(path.join(binDir, `${name}.cmd`), `@ECHO off\r\nnode "%~dp0\\_${name}-mock.cjs" %*\r\n`, 'utf8');
    return;
  }
  const bin = path.join(binDir, name);
  fs.writeFileSync(bin, `#!${process.execPath}\n${body}`, { encoding: 'utf8', mode: 0o755 });
  fs.chmodSync(bin, 0o755);
}

function mockClaudeScript({ recordFile, responses }) {
  return `
const fs = require('node:fs');
const responses = ${JSON.stringify(responses)};
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv, stdin: Buffer.concat(chunks).toString('utf8') }) + '\\n');
  const key = argv.includes('--resume') ? '--resume' : 'default';
  const r = responses[key];
  const sid = argv[argv.indexOf(argv.includes('--resume') ? '--resume' : '--session-id') + 1];
  process.stdout.write(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: r.result }));
  process.exit(0);
});
process.stdin.resume();
`;
}

function setupRepo(tempRoot) {
  const repo = path.join(tempRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const gitCfg = path.join(tempRoot, 'empty.gitconfig');
  fs.writeFileSync(gitCfg, '');
  const env = {
    ...process.env,
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_AUTHOR_NAME: 'T',
    GIT_AUTHOR_EMAIL: 't@example.com',
    GIT_COMMITTER_NAME: 'T',
    GIT_COMMITTER_EMAIL: 't@example.com',
  };
  for (const k of Object.keys(env)) {
    if (/^(?:GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|EXTERNAL_DIFF|CONFIG_PARAMETERS|CONFIG_COUNT|TEMPLATE_DIR)|HM_REVIEW_GIT_DIR|HM_REVIEW_HEAD_OID)$/i.test(k)) {
      delete env[k];
    }
  }
  const git = (args) => assert.equal(spawnSync(GIT_BIN, args, { cwd: repo, env, encoding: 'utf8', shell: false }).status, 0, args.join(' '));
  git(['init', '-q']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
  git(['add', 'app.js']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 2;\n');
  git(['add', 'app.js']);
  return { repo, gitCfg };
}

function runDriver(tempRoot, { mockDir, gitCfg, repo }) {
  const env = {};
  for (const [k, v] of Object.entries(withoutV8Coverage())) {
    if (/^(PATH|GIT_.*|HM_REVIEW.*|HM_REVIEWER|SKIP_CODEX_REVIEW|CODEX_REVIEW_FAIL_OPEN|CLAUDE_CODE_SAFE_MODE|CODEX_HOME)$/i.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    PATH: [mockDir, gitOnlyDir(tempRoot)].join(path.delimiter),
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CACHE_HOME: path.join(tempRoot, 'cache'),
    LOCALAPPDATA: path.join(tempRoot, 'cache'),
    CODEX_HOME: path.join(tempRoot, 'codex-home'),
  });
  return spawnSync(process.execPath, [REVIEW_SCRIPT, '--pre-commit', '--reviewer', 'claude'], {
    cwd: repo,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
}

test('#893 subprocess: verdict-less review quoting Severity: HIGH in indented code block recovers PASS, while nested list finding blocks without re-ask', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-893-subproc-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');

    // 1. Indented code block quoting Severity: HIGH -> recovers VERDICT: PASS in 2 calls.
    const recPass = path.join(tempRoot, 'pass.jsonl');
    createMockCli(
      mockDir,
      'claude',
      mockClaudeScript({
        recordFile: recPass,
        responses: {
          default: {
            result: [
              'Reviewed the staged change. The test quotes an example report:',
              '',
              '    Severity: HIGH',
              '    Location: app.js:1',
              '',
              'No concrete defects were found.',
            ].join('\n'),
          },
          '--resume': { result: 'VERDICT: PASS' },
        },
      })
    );
    const passRes = runDriver(tempRoot, { mockDir, gitCfg, repo });
    assert.equal(passRes.status, 0, passRes.stderr);
    assert.match(passRes.stdout, /PASSED adversarial pre-commit review/);
    assert.match(passRes.stderr, /Recovered the missing verdict from the same session: VERDICT: PASS/);
    assert.equal(fs.readFileSync(recPass, 'utf8').trim().split('\n').length, 2, 'review + verdict recovery re-ask');

    // 2. Real nested list finding with 4-space indent -> blocks immediately in 1 call (no re-ask).
    const recBlock = path.join(tempRoot, 'block.jsonl');
    createMockCli(
      mockDir,
      'claude',
      mockClaudeScript({
        recordFile: recBlock,
        responses: {
          default: {
            result: ['Findings:', '', '1. Unvalidated input reaches spawn', '    - Severity: HIGH', '    - Location: app.js:1'].join('\n'),
          },
          '--resume': { result: 'VERDICT: PASS' },
        },
      })
    );
    const blockRes = runDriver(tempRoot, { mockDir, gitCfg, repo });
    assert.equal(blockRes.status, 1);
    assert.match(blockRes.stderr, /structured severity markers report CRITICAL or HIGH/);
    assert.equal(fs.readFileSync(recBlock, 'utf8').trim().split('\n').length, 1, 'real nested finding must block without re-asking');
  } finally {
    rmTemp(tempRoot);
  }
});
