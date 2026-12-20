import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import {
  VERDICT_REASK_PROMPT,
  applyRecoveredVerdict,
  buildClaudeArgs,
  buildCodexResumeArgs,
  didReviewPass,
  diffUsage,
  extractPreCommitAssessment,
  finalizeReviewResult,
  formatUsageLogLine,
  needsVerdictRecovery,
  normalizeClaudeUsage,
  normalizeCodexUsage,
  parseClaudeJsonResult,
  parseCodexSessionMeta,
  parseCodexTokensUsed,
  readCodexRolloutUsage,
  recoverMissingVerdict,
  resolveStagedSnapshotOid,
  shouldCountBlockedRound,
} from '../../scripts/adversarial-review.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

describe('review-verdict-recovery-857', () => {
// #857: recover a missing pre-commit VERDICT line without a full re-review, stay fail-closed, and log
// reviewer token usage.


const REVIEW_SCRIPT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'adversarial-review.mjs');
const SID = '01a2706d-232c-7f40-9009-344478c5eac6';
const SUB_SID = '01a2706d-248a-7852-abe0-29eacccfc550';
const CLEAN_PROSE = 'The staged change replaces a constant. No defect is apparent.\n';

const ok = (stdout, extra = {}) => ({ notFound: false, spawnError: null, code: 0, signal: null, stdout, stderr: '', sessionId: SID, ...extra });
const quiet = { log: () => {} };

/** Run finalizeReviewResult with console output silenced; returns the exit code. */
function finalizeQuietly(result, reviewer, env = {}) {
  const saved = [console.log, console.error, console.warn];
  console.log = console.error = console.warn = () => {};
  try {
    return finalizeReviewResult(result, { reviewer, isPreCommit: true, env });
  } finally {
    [console.log, console.error, console.warn] = saved;
  }
}

// ---------------------------------------------------------------------------
// Structured severity markers
// ---------------------------------------------------------------------------

test('#857: structured CRITICAL/HIGH severity markers block a verdict-less review without a re-ask', () => {
  for (const reviewer of ['claude', 'codex']) {
    for (const line of [
      '- Severity: HIGH',
      '- **Severity:** CRITICAL',
      '- **Severity:** **HIGH**',
      '- __Severity__: _critical_',
      '* Severity: `high`',
      '1. Severity = [HIGH]',
      '### Severity: CRITICAL',
      '### [HIGH] Unescaped path in spawn',
      '2. **(critical)** race on the claim file',
      '## HIGH: stale index after rebase',
    ]) {
      const a = extractPreCommitAssessment(`Findings:\n\n${line}\n- Location: src/x.js:3\n`, reviewer);
      assert.equal(a.isBlock, true, `${reviewer}: ${line}`);
      assert.equal(a.isSeverityBlock, true, `${reviewer}: ${line}`);
      assert.equal(a.hasVerdict, false);
      assert.equal(needsVerdictRecovery(ok(`Findings:\n${line}\n`), reviewer), false, 'a severity block never re-asks');
    }
  }
  const blocked = ok('- Severity: HIGH\n- Location: a.js\n');
  assert.equal(shouldCountBlockedRound(blocked, 'claude'), true);
  assert.equal(didReviewPass(blocked, 'claude'), false);
  assert.equal(finalizeQuietly(blocked, 'claude'), 1);
});

test('#857: MEDIUM/LOW markers, the prompt template, and quoted/fenced/diff markers never decide the verdict', () => {
  const advisory = extractPreCommitAssessment('- Severity: MEDIUM\n- Location: a.js\n\n- Severity: LOW\n', 'claude');
  assert.equal(advisory.isBlock, false);
  assert.equal(advisory.isPass, false, 'MEDIUM/LOW alone never infers PASS');
  assert.deepEqual(advisory.severityCounts, { blocking: 0, advisory: 2 });

  for (const text of [
    'The prompt asks for:\n- Severity: [CRITICAL | HIGH | MEDIUM | LOW]\n',
    '- Severity: HIGH/MEDIUM (pick one)\n',
    '```\n- Severity: HIGH\n```\nLooks fine.\n',
    '> - Severity: HIGH\n\nQuoted from an old review; not current.\n',
    '@@ -1,2 +1,2 @@\n- Severity: HIGH\n+ Severity: LOW\n\nThe diff only edits a fixture.\n',
    'The word HIGH appears in prose: no CRITICAL or HIGH issues found.\n',
  ]) {
    const a = extractPreCommitAssessment(text, 'claude');
    assert.equal(a.isSeverityBlock, false, text);
    assert.equal(a.isBlock, false, text);
  }

  // Codex: a HIGH marker in an earlier assistant section still blocks a verdict-less final section.
  const prior = extractPreCommitAssessment('codex\n- Severity: HIGH\n- Location: a.js\ncodex\nDone.\n', 'codex');
  assert.equal(prior.isSeverityBlock, true);
  assert.equal(prior.severityCounts.blocking, 1);
  assert.equal(needsVerdictRecovery(ok('codex\n- Severity: HIGH\ncodex\nDone.\n'), 'codex'), false);

  // Long whitespace runs in a malformed severity field parse in linear time.
  const started = process.hrtime.bigint();
  for (const filler of [' ', '\t', '* ']) {
    extractPreCommitAssessment(`- Severity:${filler.repeat(40000)}x\n### ${filler.repeat(40000)}\n`, 'claude');
  }
  assert.ok(Number(process.hrtime.bigint() - started) / 1e6 < 2000, 'severity parsing must not backtrack quadratically');

  // An explicit terminal PASS keeps its existing meaning.
  const withPass = extractPreCommitAssessment('- Severity: HIGH (withdrawn after checking callers)\n\nVERDICT: PASS\n', 'claude');
  assert.equal(withPass.isPass, true);
  assert.equal(withPass.isSeverityBlock, false);
});

// ---------------------------------------------------------------------------
// When to re-ask, and how a re-ask answer is merged
// ---------------------------------------------------------------------------

test('#857: needsVerdictRecovery only fires for a clean, complete, verdict-less review with a known session', () => {
  assert.equal(needsVerdictRecovery(ok(CLEAN_PROSE), 'claude'), true);
  assert.equal(needsVerdictRecovery(ok(CLEAN_PROSE), 'codex'), true);
  assert.equal(needsVerdictRecovery(ok('- Severity: MEDIUM\n- Location: a.js\n'), 'claude'), true);

  const cases = {
    'no session id': ok(CLEAN_PROSE, { sessionId: null }),
    'unsafe session id': ok(CLEAN_PROSE, { sessionId: '--resume' }),
    'non-zero exit': ok(CLEAN_PROSE, { code: 1 }),
    'signal': ok(CLEAN_PROSE, { code: null, signal: 'SIGTERM' }),
    'truncated capture': ok(CLEAN_PROSE, { stdoutTruncated: true }),
    'truncated stderr': ok(CLEAN_PROSE, { stderrTruncated: true }),
    'reviewer error result': ok(CLEAN_PROSE, { reviewerError: 'max_tokens' }),
    'spawn error': ok(CLEAN_PROSE, { spawnError: new Error('EACCES') }),
    'preflight error': ok(CLEAN_PROSE, { preflightError: new Error('DIFF_TOO_LARGE') }),
    'empty output': ok('  \n'),
    'already PASS': ok(`${CLEAN_PROSE}VERDICT: PASS\n`),
    'already BLOCK': ok('Bad.\nVERDICT: BLOCK\n'),
    'ambiguous': ok('VERDICT: PASS or VERDICT: BLOCK\n'),
    'unclosed fence (appended PASS could not parse)': ok('Looks fine.\n```js\nconst x = 1;\n'),
  };
  for (const [name, result] of Object.entries(cases)) {
    assert.equal(needsVerdictRecovery(result, 'claude'), false, name);
  }
  assert.equal(needsVerdictRecovery(null, 'claude'), false);
  // A reviewer that says it did not look at the change is never asked for a verdict.
  for (const text of [
    'I did not review the staged changes.',
    'Unable to access the staged diff.',
    'I could not access the diff. No review was performed.\n',
    'I was unable to read the staged files.\n',
    "I can't open app.js in this sandbox, so this is not a review.\n",
    'The reviewer failed to complete the review.\n',
    "I haven't reviewed the staged diff.\n",
    'I did not read the staged diff.\n',
    'I have not read the staged diff.\n',
    'I could not open the staged diff outside the diff viewer. The viewer was unavailable too.',
  ]) {
    assert.equal(needsVerdictRecovery(ok(text), 'claude'), false, text);
  }
  // Ordinary code-review prose describing application behavior or unrelated files must not be mistaken for a non-review.
  for (const text of [
    'The application failed to open the optional cache and correctly rebuilt it. No issues found.',
    'I reviewed all staged files. I did not inspect unrelated files. No defects found.',
    'I reviewed every staged file. I did not inspect the files outside the requested scope. No defects found.',
    'I did not complete a reviewer survey. I checked every staged change and found no defects.',
    'The helper cannot read missing config files and falls back safely. No defect is apparent.\n',
    'I did not find any defects in the staged diff.\n',
  ]) {
    assert.equal(needsVerdictRecovery(ok(text), 'claude'), true, text);
  }
  // Codex quota/limit output falls back to Claude instead of re-asking a dead session.
  assert.equal(needsVerdictRecovery(ok('', { stderr: "ERROR: You've hit your usage limit. Try again at 4:00 PM." }), 'codex'), false);
  assert.equal(needsVerdictRecovery(ok('Partial.\n', { stderr: 'ERROR: rate limit exceeded' }), 'codex'), false);
});

test('#857: applyRecoveredVerdict accepts only a clean standalone verdict and keeps genuine BLOCKs hard', () => {
  const original = ok(CLEAN_PROSE);

  const passed = applyRecoveredVerdict(original, ok('VERDICT: PASS\n'), 'claude');
  assert.equal(passed.recovered, 'VERDICT: PASS');
  assert.equal(passed.result.verdictRecovered, 'VERDICT: PASS');
  assert.ok(passed.result.stdout.startsWith(CLEAN_PROSE.trimEnd()), 'original review text is kept');
  assert.equal(didReviewPass(passed.result, 'claude'), true);
  assert.equal(finalizeQuietly(passed.result, 'claude'), 0);

  assert.equal(applyRecoveredVerdict(original, ok('**VERDICT: PASS**\n\n'), 'claude').recovered, 'VERDICT: PASS');
  assert.equal(applyRecoveredVerdict(original, ok('VERDICT: PASS\n'), 'codex').recovered, 'VERDICT: PASS');
  assert.equal(applyRecoveredVerdict(original, ok('codex\nVERDICT: PASS\n'), 'codex').recovered, null, 'the whole reply is one line');

  const blocked = applyRecoveredVerdict(original, ok('VERDICT: BLOCK\n'), 'codex');
  assert.equal(blocked.recovered, 'VERDICT: BLOCK');
  assert.equal(shouldCountBlockedRound(blocked.result, 'codex'), true);
  assert.equal(finalizeQuietly(blocked.result, 'codex'), 1);

  // A recovered PASS can never override a BLOCK directive in the original review.
  const conflicted = applyRecoveredVerdict(ok('Something.\nVERDICT: BLOCK is what I would say.\n'), ok('VERDICT: PASS\n'), 'claude');
  assert.equal(extractPreCommitAssessment(conflicted.result.stdout, 'claude').isPass, false);

  // Completed follow-ups that return an invalid/non-verdict reply are recorded as failed recovery
  // so finalizeReviewResult refuses to fail open under CODEX_REVIEW_FAIL_OPEN=1.
  for (const [name, reask] of Object.entries({
    'no verdict': ok('I already answered above.\n'),
    'non-review reply': ok('I did not review the changes.\n'),
    'inline prose PASS': ok('My answer is VERDICT: PASS\n'),
    'indented PASS': ok('  VERDICT: PASS\n'),
    'disclaimer before PASS': ok('I could not access the original review.\nVERDICT: PASS\n'),
    'PASS from another session': ok('VERDICT: PASS\n', { sessionId: SUB_SID }),
    'PASS with no session id': ok('VERDICT: PASS\n', { sessionId: null }),
    'PASS with a trailing note': ok('VERDICT: PASS\nNo further comments.\n'),
    'two PASS lines': ok('VERDICT: PASS\nVERDICT: PASS\n'),
  })) {
    const merged = applyRecoveredVerdict(original, reask, 'claude');
    assert.equal(merged.recovered, null, name);
    assert.equal(merged.result.verdictRecoveryFailed, true, name);
    assert.equal(finalizeQuietly(merged.result, 'claude'), 1, `${name} must fail closed`);
    assert.equal(
      finalizeQuietly(merged.result, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }),
      1,
      `${name} must block even with CODEX_REVIEW_FAIL_OPEN=1`
    );
  }
  for (const [name, reask] of Object.entries({
    'non-zero exit': ok('VERDICT: PASS\n', { code: 2 }),
    'signal': ok('VERDICT: PASS\n', { code: null, signal: 'SIGKILL' }),
    'error result': ok('VERDICT: PASS\n', { reviewerError: 'error_during_execution', code: 1 }),
    'spawn error': ok('', { spawnError: new Error('ENOENT') }),
    'not found': ok('', { notFound: true, code: null }),
    'preflight error': ok('', { preflightError: new Error('DIFF_TOO_LARGE'), code: null }),
    'non-string stdout': ok(null),
    'null reask': null,
    'undefined reask': undefined,
  })) {
    for (const reviewer of ['claude', 'codex']) {
      const merged = applyRecoveredVerdict(original, reask, reviewer);
      assert.equal(merged.recovered, null, `${reviewer}: ${name}`);
      assert.equal(merged.result.verdictRecoveryFailed, true, `${reviewer}: ${name}`);
      assert.equal(merged.result.stdout, original.stdout, `${reviewer}: ${name}`);
      assert.equal(didReviewPass(merged.result, reviewer), false, `${reviewer}: ${name}`);
      assert.equal(finalizeQuietly(merged.result, reviewer), 1, `${reviewer}: ${name} must fail closed`);
      assert.equal(
        finalizeQuietly(merged.result, reviewer, { CODEX_REVIEW_FAIL_OPEN: '1' }),
        1,
        `${reviewer}: ${name} must block even with CODEX_REVIEW_FAIL_OPEN=1`
      );
    }
  }
  assert.deepEqual(applyRecoveredVerdict(null, null, 'claude'), { result: null, recovered: null });
  // Truncation in the verdict follow-up (stdout or stderr, including when stopped by a signal)
  // propagates as a hard block so CODEX_REVIEW_FAIL_OPEN=1 cannot allow it.
  for (const [name, reask] of Object.entries({
    'stdout truncated on PASS': ok('VERDICT: PASS\n', { stdoutTruncated: true }),
    'stdout truncated on non-zero exit': ok('', { code: 1, stdoutTruncated: true }),
    'stdout truncated on signal': ok('', { code: null, signal: 'SIGTERM', stdoutTruncated: true }),
    'stderr truncated on signal': ok('', { code: null, signal: 'SIGTERM', stderrTruncated: true }),
    'stderr truncated on PASS': ok('VERDICT: PASS\n', { stderrTruncated: true }),
  })) {
    const merged = applyRecoveredVerdict(original, reask, 'claude');
    assert.equal(merged.recovered, null, name);
    assert.equal(merged.result.stdoutTruncated, true, name);
    assert.equal(merged.result.verdictRecoveryFailed, true, name);
    assert.equal(didReviewPass(merged.result, 'claude'), false, name);
    assert.equal(finalizeQuietly(merged.result, 'claude'), 1, `${name} must fail closed`);
    assert.equal(
      finalizeQuietly(merged.result, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }),
      1,
      `${name} must block even with CODEX_REVIEW_FAIL_OPEN=1`
    );
  }

  // Blocking evidence in the follow-up is a hard block, even with extra text, another session, or a bad exit.
  for (const [name, reask] of Object.entries({
    'finding then BLOCK': ok('- Location: app.js:1 leaks the token.\nVERDICT: BLOCK\n'),
    'conflicting verdicts': ok('VERDICT: PASS\nVERDICT: BLOCK\n'),
    'HIGH marker, no verdict': ok('- Severity: HIGH\n- Location: app.js:1\n'),
    'BLOCK with non-zero exit': ok('VERDICT: BLOCK\n', { code: 1 }),
    'BLOCK from another session': ok('VERDICT: BLOCK\n', { sessionId: SUB_SID }),
    'Codex HIGH in an earlier section, then PASS': ok('codex\n- Severity: HIGH\ncodex\nVERDICT: PASS\n'),
    'BLOCK on stderr from a killed follow-up': ok('', { code: null, signal: 'SIGTERM', stderr: 'VERDICT: BLOCK\n' }),
  })) {
    const merged = applyRecoveredVerdict(original, reask, name.startsWith('Codex') ? 'codex' : 'claude');
    assert.equal(merged.recovered, 'VERDICT: BLOCK', name);
    assert.equal(finalizeQuietly(merged.result, 'claude'), 1, name);
    assert.equal(finalizeQuietly(merged.result, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }), 1, `${name} blocks even with CODEX_REVIEW_FAIL_OPEN=1`);
  }
});

test('#857: recoverMissingVerdict re-asks the same session once, only on an unchanged staged snapshot', async () => {
  const calls = [];
  const runReask = async (sessionId) => {
    calls.push(sessionId);
    return ok('VERDICT: PASS\n');
  };

  const recovered = await recoverMissingVerdict(ok(CLEAN_PROSE), {
    reviewer: 'codex',
    snapshotBefore: 'a'.repeat(40),
    readSnapshot: () => 'a'.repeat(40),
    runReask,
    ...quiet,
  });
  assert.deepEqual(calls, [SID], 'the re-ask resumes the reviewed session id');
  assert.equal(recovered.verdictRecovered, 'VERDICT: PASS');

  for (const [name, snapshots] of Object.entries({
    'snapshot changed': ['a'.repeat(40), 'b'.repeat(40)],
    'snapshot unreadable now': ['a'.repeat(40), null],
    'snapshot unknown before': [null, 'a'.repeat(40)],
  })) {
    calls.length = 0;
    const logs = [];
    const original = ok(CLEAN_PROSE);
    const out = await recoverMissingVerdict(original, {
      reviewer: 'claude',
      snapshotBefore: snapshots[0],
      readSnapshot: () => snapshots[1],
      runReask,
      log: (m) => logs.push(m),
    });
    assert.equal(calls.length, 0, name);
    assert.equal(out.verdictRecoveryFailed, true, `${name} marks verdictRecoveryFailed`);
    assert.equal(out.stdout, original.stdout, name);
    assert.match(logs.join('\n'), /snapshot changed or could not be checked/, name);
    assert.equal(finalizeQuietly(out, 'claude'), 1, `${name} must fail closed`);
    assert.equal(finalizeQuietly(out, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }), 1, `${name} must fail closed even with CODEX_REVIEW_FAIL_OPEN=1`);
  }

  // The tree changes while the session answers: its PASS is discarded.
  const snaps = ['a'.repeat(40), 'b'.repeat(40)];
  const logs = [];
  const raced = ok(CLEAN_PROSE);
  const racedOut = await recoverMissingVerdict(raced, {
    reviewer: 'claude',
    snapshotBefore: 'a'.repeat(40),
    readSnapshot: () => snaps.shift(),
    runReask,
    log: (m) => logs.push(m),
  });
  assert.equal(racedOut.verdictRecoveryFailed, true);
  assert.equal(racedOut.stdout, raced.stdout);
  assert.match(logs.join('\n'), /changed during the verdict re-ask; discarding its PASS/);
  assert.equal(finalizeQuietly(racedOut, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }), 1);

  calls.length = 0;
  const notNeeded = ok(`${CLEAN_PROSE}VERDICT: PASS\n`);
  assert.equal(
    await recoverMissingVerdict(notNeeded, { reviewer: 'claude', snapshotBefore: 'x', readSnapshot: () => 'x', runReask, ...quiet }),
    notNeeded
  );
  assert.equal(calls.length, 0, 'a review with a verdict is never re-asked');

  const original = ok(CLEAN_PROSE);
  const thrown = await recoverMissingVerdict(original, {
    reviewer: 'claude',
    snapshotBefore: 'x',
    readSnapshot: () => 'x',
    runReask: async () => {
      throw new Error('spawn failed');
    },
    ...quiet,
  });
  assert.equal(thrown.verdictRecoveryFailed, true);
  assert.equal(thrown.stdout, original.stdout);
  assert.equal(finalizeQuietly(thrown, 'claude'), 1);
  assert.equal(finalizeQuietly(thrown, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }), 1);
});

// ---------------------------------------------------------------------------
// Argument builders
// ---------------------------------------------------------------------------

test('#857: Claude and Codex resume args stay read-only and reject unsafe session ids', () => {
  const first = buildClaudeArgs({ sessionId: SID, effort: 'high' });
  assert.deepEqual(first.slice(first.indexOf('--session-id'), first.indexOf('--session-id') + 2), ['--session-id', SID]);
  assert.equal(first.includes('--no-session-persistence'), false);
  assert.deepEqual(first.slice(-4), ['--output-format', 'json', '--effort', 'high']);

  const resumed = buildClaudeArgs({ sessionId: SID, resume: true, effort: 'low' });
  assert.ok(resumed.includes('--resume') && resumed.includes(SID));
  assert.equal(resumed.includes('--session-id'), false);
  for (const flag of ['--restricted', '--safe-mode', '--strict-mcp-config', '--disable-slash-commands']) {
    assert.ok(resumed.includes(flag), flag);
  }
  assert.equal(resumed[resumed.indexOf('--tools') + 1], 'Read,Grep,Glob');
  assert.equal(resumed[resumed.indexOf('--permission-mode') + 1], 'plan');

  assert.ok(buildClaudeArgs({}).includes('--no-session-persistence'), 'manual reviews do not persist sessions');
  assert.throws(() => buildClaudeArgs({ sessionId: '--dangerously-skip-permissions' }), /Invalid Claude session id/);

  assert.deepEqual(buildCodexResumeArgs({ sessionId: SID }), [
    'exec',
    'resume',
    '-c',
    'sandbox_mode="read-only"',
    '-c',
    'approval_policy="never"',
    '-c',
    'model_reasoning_effort="low"',
    SID,
    '-',
  ]);
  assert.ok(buildCodexResumeArgs({ sessionId: SID, model: 'gpt-5.4' }).includes('model="gpt-5.4"'));
  for (const bad of ['--last', '', 'not-a-uuid', `${SID}\n--yolo`]) {
    assert.throws(() => buildCodexResumeArgs({ sessionId: bad }), /Invalid Codex session id/);
  }
  assert.match(VERDICT_REASK_PROMPT, /Do not re-review/);
  assert.match(VERDICT_REASK_PROMPT, /VERDICT: BLOCK/);
});

// ---------------------------------------------------------------------------
// Output parsing and usage
// ---------------------------------------------------------------------------

const claudeJson = (over = {}) =>
  JSON.stringify({
    type: 'result',
    subtype: 'success',
    is_error: false,
    result: 'Looks fine.\nVERDICT: PASS',
    session_id: SID,
    stop_reason: 'end_turn',
    total_cost_usd: 0.0123,
    usage: { input_tokens: 4, cache_creation_input_tokens: 3741, cache_read_input_tokens: 10167, output_tokens: 189 },
    ...over,
  });

test('#857: parseClaudeJsonResult extracts review text, usage, and session; errors and truncation fail closed', () => {
  const parsed = parseClaudeJsonResult(ok(claudeJson(), { sessionId: undefined }), SID);
  assert.equal(parsed.stdout, 'Looks fine.\nVERDICT: PASS');
  assert.equal(parsed.sessionId, SID);
  assert.equal(parsed.outputFormat, 'json');
  assert.deepEqual(parsed.usage, {
    input_tokens: 4,
    cache_write_tokens: 3741,
    cache_read_tokens: 10167,
    output_tokens: 189,
    total_tokens: 14101,
    cost_usd: 0.0123,
  });
  assert.equal(didReviewPass(parsed, 'claude'), true);

  assert.equal(parseClaudeJsonResult(ok(claudeJson({ session_id: SUB_SID }), { sessionId: undefined }), SID).sessionId, undefined);
  assert.equal(parseClaudeJsonResult(ok(claudeJson(), { sessionId: undefined }), null).sessionId, undefined);

  for (const [over, detail] of [
    [{ is_error: true, subtype: 'error_during_execution' }, 'error_during_execution'],
    [{ subtype: 'error_max_turns' }, 'error_max_turns'],
    [{ stop_reason: 'max_tokens' }, 'max_tokens'],
    [{ is_error: true, subtype: 'bad detail; rm -rf /' }, 'error'],
  ]) {
    const errored = parseClaudeJsonResult(ok(claudeJson(over)), SID);
    assert.equal(errored.reviewerError, detail);
    assert.equal(errored.code, 1);
    assert.equal(didReviewPass(errored, 'claude'), false);
    assert.equal(needsVerdictRecovery(errored, 'claude'), false);
    assert.equal(finalizeQuietly(errored, 'claude'), 1);
    if (detail === 'max_tokens') {
      assert.equal(errored.stdoutTruncated, true);
      assert.equal(finalizeQuietly(errored, 'claude', { CODEX_REVIEW_FAIL_OPEN: '1' }), 1);
    }
  }

  // Not a JSON result object: left as text, so the strict text parser decides (fail-closed).
  for (const stdout of ['Plain text review.\nVERDICT: PASS\n', '{"type":"result",', '[1,2]', '{"type":"assistant"}']) {
    assert.equal(parseClaudeJsonResult(ok(stdout), SID).stdout, stdout);
  }
  // Oversized truncated Claude JSON fails closed in both pre-commit and manual reviews without printing mangled JSON.
  const truncatedJson = parseClaudeJsonResult(ok('...truncated json tail"}', { stdoutTruncated: true }), SID);
  assert.equal(truncatedJson.stdout, '');
  assert.equal(truncatedJson.reviewerError, 'stdout_truncated');
  assert.equal(truncatedJson.code, 1);
  assert.equal(finalizeReviewResult(truncatedJson, { reviewer: 'claude', isPreCommit: false }), 1);
  assert.equal(normalizeClaudeUsage({}), null);
  assert.equal(normalizeClaudeUsage({ usage: { input_tokens: -1, output_tokens: 1.5 } }).input_tokens, null);
});

test('#857: Codex header, tokens-used footer, and usage normalization parse strictly', () => {
  const stderr = [
    'OpenAI Codex v0.177.3',
    '--------',
    'workdir: /tmp/x',
    'model: gpt-6.2-astra',
    `session id: ${SID.toUpperCase()}`,
    '--------',
    'user',
    `session id: ${SUB_SID}`,
  ].join('\n');
  assert.deepEqual(parseCodexSessionMeta(stderr), { sessionId: SID, model: 'gpt-6.2-astra' });
  assert.deepEqual(parseCodexSessionMeta('user\nsession id: ' + SID), { sessionId: null, model: null }, 'transcript text is ignored');
  assert.deepEqual(parseCodexSessionMeta('session id: ' + SID + '\n'), { sessionId: null, model: null }, 'bare session id without Codex header delimiters is rejected');
  assert.deepEqual(parseCodexSessionMeta('--------\nsession id: ' + SID + '\n'), { sessionId: null, model: null }, 'unclosed Codex header is rejected');
  assert.equal(parseCodexSessionMeta(`session id: ${SUB_SID}\n${stderr}`).sessionId, null, 'wrapper session id before header makes session ambiguous');
  assert.equal(
    parseCodexSessionMeta(`--------\nsession id: ${SUB_SID}\nsession id: ${SID}\n--------\n`).sessionId,
    null,
    'conflicting session ids inside header are rejected'
  );
  assert.deepEqual(parseCodexSessionMeta('session id: ../../etc\r\nmodel: bad model;'), { sessionId: null, model: null });
  assert.deepEqual(parseCodexSessionMeta(undefined), { sessionId: null, model: null });

  assert.equal(parseCodexTokensUsed('codex\nVERDICT: PASS\ntokens used\n24,444\n'), 24444);
  assert.equal(parseCodexTokensUsed('tokens used\r\n1,000\r\n'), 1000);
  assert.equal(parseCodexTokensUsed('tokens used\r\n1,000\r\nmore\ntokens used\n12\n'), 12);
  assert.equal(parseCodexTokensUsed('no footer'), null);

  assert.deepEqual(normalizeCodexUsage({ input_tokens: 38237, cached_input_tokens: 23936, cache_write_input_tokens: 0, output_tokens: 105, total_tokens: 38342 }), {
    input_tokens: 14301,
    cache_write_tokens: 0,
    cache_read_tokens: 23936,
    output_tokens: 105,
    total_tokens: 38342,
    cost_usd: null,
  });
  assert.equal(normalizeCodexUsage(null), null);
  const after = { input_tokens: 10, cache_write_tokens: 0, cache_read_tokens: 5, output_tokens: 3, total_tokens: 18, cost_usd: null };
  const before = { input_tokens: 4, cache_write_tokens: 0, cache_read_tokens: 5, output_tokens: 1, total_tokens: 10, cost_usd: null };
  assert.deepEqual(diffUsage(after, before), { input_tokens: 6, cache_write_tokens: 0, cache_read_tokens: 0, output_tokens: 2, total_tokens: 8, cost_usd: null });
  assert.equal(diffUsage(after, null), after);
});

test('#857: readCodexRolloutUsage sums the session and its review subagent from bounded rollout reads', () => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-857-codex-'));
  try {
    const now = Date.now();
    const d = new Date(now);
    const pad = (n) => String(n).padStart(2, '0');
    const dayDir = path.join(home, 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
    fs.mkdirSync(dayDir, { recursive: true });
    const meta = (payload) => JSON.stringify({ type: 'session_meta', payload });
    const tokenCount = (u) => JSON.stringify({ type: 'event_msg', payload: { type: 'token_count', info: { total_token_usage: u } } });
    const write = (name, lines) => fs.writeFileSync(path.join(dayDir, name), `${lines.join('\n')}\n`);

    // The parent reports cache writes but the subagent does not: the combined field is unknown, not partial.
    write(`rollout-a-${SID}.jsonl`, [meta({ id: SID, session_id: SID }), tokenCount({ input_tokens: 100, cached_input_tokens: 0, cache_write_input_tokens: 7, output_tokens: 8, total_tokens: 108 })]);
    write(`rollout-a-${SUB_SID}.jsonl`, [
      meta({ id: SUB_SID, session_id: SID, parent_thread_id: SID, source: { subagent: 'review' } }),
      tokenCount({ input_tokens: 50, cached_input_tokens: 40, output_tokens: 2, total_tokens: 52 }),
      '{"partial":',
      tokenCount({ input_tokens: 300, cached_input_tokens: 200, output_tokens: 20, total_tokens: 320 }),
    ]);
    // A matched review subagent with no readable usage marks the aggregate partial.
    const PARTIAL_SID = '22222222-3333-4444-8555-666666666666';
    write('rollout-f-partial-parent.jsonl', [meta({ id: PARTIAL_SID }), tokenCount({ input_tokens: 10, cached_input_tokens: 0, output_tokens: 1, total_tokens: 11 })]);
    write('rollout-f-partial-sub.jsonl', [meta({ id: SUB_SID.replace('0', '9'), parent_thread_id: PARTIAL_SID })]);
    write('rollout-b-unrelated.jsonl', [meta({ id: '11111111-2222-4333-8444-555555555555' }), tokenCount({ input_tokens: 9999, output_tokens: 9999, total_tokens: 19998 })]);
    write('rollout-c-garbage.jsonl', ['not json']);
    write('notes.txt', [meta({ id: SID }), tokenCount({ input_tokens: 9999, total_tokens: 9999 })]);
    const old = path.join(dayDir, 'rollout-d-old.jsonl');
    fs.writeFileSync(old, `${meta({ id: SID })}\n${tokenCount({ input_tokens: 7777, total_tokens: 7777 })}\n`);
    fs.utimesSync(old, new Date(now - 3_600_000), new Date(now - 3_600_000));
    if (process.platform !== 'win32') {
      const outside = path.join(home, 'outside.jsonl');
      fs.writeFileSync(outside, `${meta({ id: SID })}\n${tokenCount({ input_tokens: 5555, total_tokens: 5555 })}\n`);
      fs.symlinkSync(outside, path.join(dayDir, 'rollout-e-link.jsonl'));
    }

    const usage = readCodexRolloutUsage(SID, { env: { CODEX_HOME: home }, sinceMs: now - 60_000, nowMs: now });
    assert.deepEqual(usage, {
      input_tokens: 100 + 100,
      cache_write_tokens: null,
      cache_read_tokens: 0 + 200,
      output_tokens: 28,
      total_tokens: 428,
      cost_usd: null,
    });

    const partial = readCodexRolloutUsage(PARTIAL_SID, { env: { CODEX_HOME: home }, sinceMs: now - 60_000, nowMs: now });
    assert.equal(partial.partial, true);
    assert.equal(partial.total_tokens, 11);
    assert.equal(JSON.parse(formatUsageLogLine({ reviewer: 'codex', phase: 'review', usage: partial }).slice(21)).partial, true);
    assert.equal(usage.partial, undefined);

    // More than 64 recent rollout files drop unchecked candidates -> returned total is marked partial.
    const capHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-857-codex-cap-'));
    try {
      const capDayDir = path.join(capHome, 'sessions', String(d.getFullYear()), pad(d.getMonth() + 1), pad(d.getDate()));
      fs.mkdirSync(capDayDir, { recursive: true });
      for (let i = 0; i < 65; i++) {
        const p = path.join(capDayDir, `rollout-other-${String(i).padStart(3, '0')}.jsonl`);
        fs.writeFileSync(p, `${meta({ id: '11111111-2222-4333-8444-555555555555' })}\n`);
        fs.utimesSync(p, new Date(now - 5_000 - i * 10), new Date(now - 5_000 - i * 10));
      }
      const matched = path.join(capDayDir, `rollout-match-${SID}.jsonl`);
      fs.writeFileSync(
        matched,
        `${meta({ id: SID })}\n${tokenCount({ input_tokens: 40, cached_input_tokens: 10, output_tokens: 5, total_tokens: 45 })}\n`
      );
      fs.utimesSync(matched, new Date(now), new Date(now));
      const capped = readCodexRolloutUsage(SID, { env: { CODEX_HOME: capHome }, sinceMs: now - 60_000, nowMs: now });
      assert.equal(capped.total_tokens, 45);
      assert.equal(capped.partial, true, 'dropped rollout candidates above the 64-file cap must mark partial: true');
    } finally {
      rmTemp(capHome);
    }

    assert.equal(readCodexRolloutUsage('not-a-uuid', { env: { CODEX_HOME: home } }), null);
    assert.equal(readCodexRolloutUsage(SID, { env: { CODEX_HOME: 'relative/dir' }, homeDir: path.join(home, 'nope') }), null);
  } finally {
    rmTemp(home);
  }
});

test('#857: usage log lines are one structured JSON record with no paths or identities', () => {
  const line = formatUsageLogLine({
    reviewer: 'claude',
    phase: 'review',
    model: 'claude-opus-5-5',
    usage: { input_tokens: 1, cache_write_tokens: 2, cache_read_tokens: 3, output_tokens: 4, total_tokens: 10, cost_usd: 0.5 },
  });
  const prefix = '[codex-review] usage ';
  assert.ok(line.startsWith(prefix));
  assert.deepEqual(JSON.parse(line.slice(prefix.length)), {
    schema: 'hm-review-usage-v1',
    reviewer: 'claude',
    phase: 'review',
    model: 'claude-opus-5-5',
    available: true,
    input_tokens: 1,
    cache_write_tokens: 2,
    cache_read_tokens: 3,
    output_tokens: 4,
    total_tokens: 10,
    cost_usd: 0.5,
  });
  const missing = JSON.parse(formatUsageLogLine({ reviewer: 'codex', phase: 'verdict-reask', model: 'bad model;' }).slice(prefix.length));
  assert.equal(missing.available, false);
  assert.equal(missing.model, null);
  assert.equal('input_tokens' in missing, false);
});

function buildIsolatedGitEnv(gitCfg) {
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
    if (
      /^(?:GIT_(?:DIR|WORK_TREE|INDEX_FILE|COMMON_DIR|OBJECT_DIRECTORY|ALTERNATE_OBJECT_DIRECTORIES|EXTERNAL_DIFF|CONFIG_PARAMETERS|CONFIG_COUNT|TEMPLATE_DIR)|HM_REVIEW_GIT_DIR|HM_REVIEW_HEAD_OID)$/i.test(
        k
      )
    ) {
      delete env[k];
    }
  }
  return env;
}

test('#857: the recovery snapshot covers HEAD, the index tree, unborn HEAD, and live pre-commit HEAD', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-857-snap-'));
  try {
    const dir = path.join(tempRoot, 'real-repo');
    const reviewRepo = path.join(tempRoot, 'review-repo');
    fs.mkdirSync(dir, { recursive: true });
    fs.mkdirSync(reviewRepo, { recursive: true });
    const gitCfg = path.join(tempRoot, 'empty.gitconfig');
    fs.writeFileSync(gitCfg, '');
    const env = buildIsolatedGitEnv(gitCfg);
    const gitIn = (cwd, ...args) => {
      const r = spawnSync(GIT_BIN, args, { cwd, env, encoding: 'utf8', shell: false });
      assert.equal(r.status, 0, `git ${args.join(' ')} failed: ${r.stderr}`);
      return r;
    };
    const git = (...args) => gitIn(dir, ...args);

    git('init', '-q');
    fs.writeFileSync(path.join(dir, 'a.txt'), 'a\n');
    git('add', 'a.txt');
    const unborn = resolveStagedSnapshotOid(GIT_BIN, dir, { env });
    assert.match(unborn, /^UNBORN:[0-9a-f]{40,64}$/);
    git('-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'one');
    const first = resolveStagedSnapshotOid(GIT_BIN, dir, { env });
    assert.match(first, /^[0-9a-f]{40,64}:[0-9a-f]{40,64}$/);
    assert.equal(first.split(':')[1], unborn.split(':')[1]);
    git('-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'two');
    const second = resolveStagedSnapshotOid(GIT_BIN, dir, { env });
    assert.notEqual(second, first, 'a moved HEAD with the same index tree is a different snapshot');
    const secondHead = git('rev-parse', 'HEAD').stdout.trim();

    // Simulate .githooks/pre-commit running in an isolated temp review repo while real HEAD moves via git reset --soft.
    gitIn(reviewRepo, 'init', '-q');
    fs.writeFileSync(path.join(reviewRepo, 'a.txt'), 'a\n');
    gitIn(reviewRepo, 'add', 'a.txt');
    gitIn(reviewRepo, '-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'base');
    const realGitDir = path.join(dir, '.git');
    const hookEnv = { ...env, HM_REVIEW_GIT_DIR: realGitDir, HM_REVIEW_HEAD_OID: secondHead };
    const beforeReset = resolveStagedSnapshotOid(GIT_BIN, reviewRepo, { env: hookEnv });
    assert.ok(beforeReset && beforeReset.startsWith(`${secondHead.toLowerCase()}:`));

    git('reset', '-q', '--soft', 'HEAD~1');
    assert.equal(resolveStagedSnapshotOid(GIT_BIN, dir, { env }), first);
    assert.equal(
      resolveStagedSnapshotOid(GIT_BIN, reviewRepo, { env: hookEnv }),
      null,
      'concurrent git reset --soft in the real repo must invalidate recovery even when temp review repo is unchanged'
    );
    assert.equal(
      resolveStagedSnapshotOid(GIT_BIN, reviewRepo, { env: { ...env, HM_REVIEW_GIT_DIR: 'relative/.git', HM_REVIEW_HEAD_OID: secondHead } }),
      null
    );
    assert.equal(
      resolveStagedSnapshotOid(GIT_BIN, reviewRepo, { env: { ...env, HM_REVIEW_GIT_DIR: realGitDir, HM_REVIEW_HEAD_OID: 'not-an-oid' } }),
      null
    );
    assert.equal(resolveStagedSnapshotOid(GIT_BIN, path.join(dir, 'missing-subdir'), { env }), null);
  } finally {
    rmTemp(tempRoot);
  }
});

// ---------------------------------------------------------------------------
// Subprocess: the real driver with mock reviewers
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

/** Expose git on the child PATH, but never a host codex/claude that lives next to it. */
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

/**
 * A mock reviewer that appends each call to a JSONL record and answers from `responses`, chosen by the
 * first matching argv token (`--resume`, `resume`) or `default`. `stageExtra` stages a new file mid-review.
 */
function mockScript({ recordFile, responses, stageExtra = false, softResetRepo = null }) {
  return `
const fs = require('node:fs');
const { spawnSync } = require('node:child_process');
const responses = ${JSON.stringify(responses)};
const softResetRepo = ${JSON.stringify(softResetRepo)};
const chunks = [];
process.stdin.on('data', (c) => chunks.push(c));
process.stdin.on('end', () => {
  const argv = process.argv.slice(2);
  fs.appendFileSync(${JSON.stringify(recordFile)}, JSON.stringify({ argv, stdin: Buffer.concat(chunks).toString('utf8') }) + '\\n');
  const key = Object.keys(responses).find((k) => k !== 'default' && argv.includes(k)) || 'default';
  const r = responses[key];
  if (${stageExtra} && key === 'default') {
    fs.writeFileSync('extra.js', 'export const y = 1;\\n');
    spawnSync('git', ['add', 'extra.js'], { stdio: 'ignore' });
  }
  if (softResetRepo && key === 'default') {
    spawnSync('git', ['-C', softResetRepo, 'reset', '-q', '--soft', 'HEAD~1'], { stdio: 'ignore' });
  }
  let stdout = r.stdout || '';
  if (r.claudeJson) {
    const sid = argv[argv.indexOf(argv.includes('--resume') ? '--resume' : '--session-id') + 1];
    stdout = JSON.stringify({ type: 'result', subtype: 'success', is_error: false, session_id: sid, result: r.claudeJson, usage: r.usage });
  }
  process.stdout.write(stdout);
  process.stderr.write(r.stderr || '');
  if (r.signal) {
    process.kill(process.pid, r.signal);
    return;
  }
  process.exit(r.code || 0);
});
process.stdin.resume();
`;
}

function setupRepo(tempRoot) {
  const repo = path.join(tempRoot, 'repo');
  fs.mkdirSync(repo, { recursive: true });
  const gitCfg = path.join(tempRoot, 'empty.gitconfig');
  fs.writeFileSync(gitCfg, '');
  const env = buildIsolatedGitEnv(gitCfg);
  const git = (args) => assert.equal(spawnSync(GIT_BIN, args, { cwd: repo, env, encoding: 'utf8', shell: false }).status, 0, args.join(' '));
  git(['init', '-q']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 1;\n');
  git(['add', 'app.js']);
  git(['-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'init']);
  fs.writeFileSync(path.join(repo, 'app.js'), 'export const x = 2;\n');
  git(['add', 'app.js']);
  return { repo, gitCfg };
}

function runDriver(tempRoot, { args, mockDir, gitCfg, repo, extraEnv = {} }) {
  const env = {};
  for (const [k, v] of Object.entries(withoutV8Coverage())) {
    if (/^(PATH|GIT_.*|HM_REVIEW.*|HM_REVIEWER|SKIP_CODEX_REVIEW|CODEX_REVIEW_FAIL_OPEN|CLAUDE_CODE_SAFE_MODE|CODEX_HOME|TYPESAFE_API_KEY)$/i.test(k)) continue;
    env[k] = v;
  }
  Object.assign(env, {
    PATH: [mockDir, gitOnlyDir(tempRoot)].join(path.delimiter),
    GIT_CONFIG_GLOBAL: gitCfg,
    GIT_CONFIG_NOSYSTEM: '1',
    XDG_CACHE_HOME: path.join(tempRoot, 'cache'),
    LOCALAPPDATA: path.join(tempRoot, 'cache'),
    CODEX_HOME: path.join(tempRoot, 'codex-home'),
    ...extraEnv,
  });
  return spawnSync(process.execPath, [REVIEW_SCRIPT, '--pre-commit', ...args], { cwd: repo, env, encoding: 'utf8', shell: false, windowsHide: true });
}

const readCalls = (file) => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8').trim().split('\n').map((l) => JSON.parse(l)) : []);
const usageRecords = (stderr) =>
  stderr
    .split(/\r?\n/)
    .filter((l) => l.startsWith('[codex-review] usage '))
    .map((l) => JSON.parse(l.slice('[codex-review] usage '.length)));

test('#857 subprocess: Claude verdict-less review resumes the same session and passes with usage logged', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-857-claude-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');
    const rec = path.join(tempRoot, 'claude.jsonl');
    const usage = { input_tokens: 3, cache_creation_input_tokens: 100, cache_read_input_tokens: 2000, output_tokens: 50 };
    createMockCli(mockDir, 'claude', mockScript({
      recordFile: rec,
      responses: {
        default: { claudeJson: 'The change is a constant bump. No issues found.', usage },
        '--resume': { claudeJson: 'VERDICT: PASS', usage: { ...usage, output_tokens: 6 } },
      },
    }));

    const res = runDriver(tempRoot, { args: ['--reviewer', 'claude'], mockDir, gitCfg, repo });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /PASSED adversarial pre-commit review/);
    assert.match(res.stdout, /No issues found\./, 'review text is printed, not raw JSON');
    assert.doesNotMatch(res.stdout, /"session_id"/);
    assert.match(res.stderr, /Recovered the missing verdict from the same session: VERDICT: PASS/);

    const calls = readCalls(rec);
    assert.equal(calls.length, 2, 'one review plus one verdict-only re-ask, never a second full review');
    const sid = calls[0].argv[calls[0].argv.indexOf('--session-id') + 1];
    assert.equal(calls[1].argv[calls[1].argv.indexOf('--resume') + 1], sid);
    assert.equal(calls[1].stdin, VERDICT_REASK_PROMPT);
    assert.doesNotMatch(calls[1].stdin, /SCOPED GIT DIFF/, 'the re-ask does not resend the diff');
    assert.equal(calls[1].argv[calls[1].argv.indexOf('--effort') + 1], 'low');
    assert.ok(calls[1].argv.includes('--restricted') && calls[1].argv.includes('--safe-mode'));

    const records = usageRecords(res.stderr);
    assert.deepEqual(records.map((r) => r.phase), ['review', 'verdict-reask']);
    assert.equal(records[0].cache_read_tokens, 2000);
    assert.equal(records[0].total_tokens, 2153);
    assert.equal(records[1].output_tokens, 6);
  } finally {
    rmTemp(tempRoot);
  }
});

test('#857 subprocess: unclear re-ask answers and HIGH severity markers stay hard blocks', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-857-claude-block-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');

    // 1. The re-ask answers in prose: fail closed.
    const rec1 = path.join(tempRoot, 'c1.jsonl');
    createMockCli(mockDir, 'claude', mockScript({
      recordFile: rec1,
      responses: { default: { claudeJson: 'Nothing obviously wrong.' }, '--resume': { claudeJson: 'I think it is probably fine.' } },
    }));
    const unclear = runDriver(tempRoot, { args: ['--reviewer', 'claude'], mockDir, gitCfg, repo });
    assert.equal(unclear.status, 1);
    assert.match(unclear.stderr, /Verdict re-ask did not return a clean VERDICT line; failing closed/);
    assert.match(unclear.stderr, /did not emit a terminal `VERDICT: PASS` or `VERDICT: BLOCK` line/);
    assert.equal(readCalls(rec1).length, 2);

    // 2. A structured HIGH marker blocks at once, with no re-ask.
    const rec2 = path.join(tempRoot, 'c2.jsonl');
    createMockCli(mockDir, 'claude', mockScript({
      recordFile: rec2,
      responses: { default: { claudeJson: '- Severity: HIGH\n- Location: app.js:1\n- Failure scenario: x' } },
    }));
    const high = runDriver(tempRoot, { args: ['--reviewer', 'claude'], mockDir, gitCfg, repo });
    assert.equal(high.status, 1);
    assert.match(high.stderr, /structured severity markers report CRITICAL or HIGH/);
    assert.equal(readCalls(rec2).length, 1);

    // 3. The re-ask returns BLOCK: a hard block that consumes a round.
    const rec3 = path.join(tempRoot, 'c3.jsonl');
    createMockCli(mockDir, 'claude', mockScript({
      recordFile: rec3,
      responses: { default: { claudeJson: 'One concern about the constant.' }, '--resume': { claudeJson: 'VERDICT: BLOCK' } },
    }));
    const blocked = runDriver(tempRoot, { args: ['--reviewer', 'claude'], mockDir, gitCfg, repo });
    assert.equal(blocked.status, 1);
    assert.match(blocked.stderr, /BLOCKED: CRITICAL or HIGH severity findings/);
    assert.match(blocked.stdout, /Round 3\/3/, 'rounds 1 and 2 above were counted as blocked');
  } finally {
    rmTemp(tempRoot);
  }
});

test('#857 subprocess: Codex verdict-less review resumes via `codex exec resume`; a changed snapshot is never re-asked', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-857-codex-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');
    const header = `OpenAI Codex v0.177.3\n--------\nmodel: gpt-6.2-astra\nsession id: ${SID}\n--------\nuser\nReview ONLY the staged changes\n`;

    const rec = path.join(tempRoot, 'codex.jsonl');
    createMockCli(mockDir, 'codex', mockScript({
      recordFile: rec,
      responses: {
        default: { stdout: 'The staged change bumps a constant. No defect is apparent.\n', stderr: header },
        resume: { stdout: 'VERDICT: PASS\n', stderr: `${header}codex\nVERDICT: PASS\ntokens used\n24,444\n` },
      },
    }));
    const res = runDriver(tempRoot, { args: ['--reviewer', 'codex'], mockDir, gitCfg, repo });
    assert.equal(res.status, 0, res.stderr);
    assert.match(res.stdout, /PASSED adversarial pre-commit review/);
    const calls = readCalls(rec);
    assert.equal(calls.length, 2);
    assert.equal(calls[0].argv[0], 'review');
    assert.deepEqual(calls[1].argv.slice(0, 2), ['exec', 'resume']);
    assert.equal(calls[1].argv.at(-2), SID);
    assert.ok(calls[1].argv.includes('sandbox_mode="read-only"'));
    assert.equal(calls[1].stdin, VERDICT_REASK_PROMPT);
    const records = usageRecords(res.stderr);
    assert.deepEqual(records.map((r) => [r.reviewer, r.phase]), [['codex', 'review'], ['codex', 'verdict-reask']]);
    assert.equal(records[0].model, 'gpt-6.2-astra');
    assert.equal(records[1].total_tokens, 24444);
    assert.equal(records[1].model, 'gpt-6.2-astra');

    // A header-less stderr whose transcript mentions another session id never selects a session.
    const rec3 = path.join(tempRoot, 'codex3.jsonl');
    createMockCli(mockDir, 'codex', mockScript({
      recordFile: rec3,
      responses: {
        default: { stdout: 'No defect is apparent.\n', stderr: `${'x'.repeat(20000)}\nsession id: ${SUB_SID}\n` },
        resume: { stdout: 'VERDICT: PASS\n' },
      },
    }));
    const foreign = runDriver(tempRoot, { args: ['--reviewer', 'codex'], mockDir, gitCfg, repo });
    assert.equal(foreign.status, 1);
    assert.equal(readCalls(rec3).length, 1, 'no resume of a session id found outside the stderr header');

    // The staged snapshot changes during the review: no re-ask, fail closed.
    const rec2 = path.join(tempRoot, 'codex2.jsonl');
    createMockCli(mockDir, 'codex', mockScript({
      recordFile: rec2,
      stageExtra: true,
      responses: {
        default: { stdout: 'No defect is apparent.\n', stderr: header },
        resume: { stdout: 'VERDICT: PASS\n' },
      },
    }));
    const changed = runDriver(tempRoot, { args: ['--reviewer', 'codex'], mockDir, gitCfg, repo });
    assert.equal(changed.status, 1);
    assert.match(changed.stderr, /staged snapshot changed or could not be checked; not re-asking/);
    assert.equal(readCalls(rec2).length, 1, 'no resume call on a changed snapshot');

    // Simulate .githooks/pre-commit temp review repo: a concurrent git reset --soft in the real repo
    // leaves the temp review repo untouched, yet must prevent verdict recovery.
    const realRepo = path.join(tempRoot, 'real-worktree');
    fs.mkdirSync(realRepo, { recursive: true });
    const isoEnv = buildIsolatedGitEnv(gitCfg);
    const gitReal = (...args) => {
      const r = spawnSync(GIT_BIN, args, { cwd: realRepo, env: isoEnv, encoding: 'utf8', shell: false });
      assert.equal(r.status, 0, `git ${args.join(' ')}: ${r.stderr}`);
      return r;
    };
    gitReal('init', '-q');
    fs.writeFileSync(path.join(realRepo, 'a.js'), 'export const a = 1;\n');
    gitReal('add', 'a.js');
    gitReal('-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '-m', 'one');
    gitReal('-c', 'commit.gpgsign=false', 'commit', '-q', '--no-verify', '--allow-empty', '-m', 'two');
    const realHead = gitReal('rev-parse', 'HEAD').stdout.trim();
    const rec4 = path.join(tempRoot, 'codex4.jsonl');
    createMockCli(mockDir, 'codex', mockScript({
      recordFile: rec4,
      softResetRepo: realRepo,
      responses: {
        default: { stdout: 'No defect is apparent.\n', stderr: header },
        resume: { stdout: 'VERDICT: PASS\n' },
      },
    }));
    const softReset = runDriver(tempRoot, {
      args: ['--reviewer', 'codex'],
      mockDir,
      gitCfg,
      repo,
      extraEnv: { HM_REVIEW_GIT_DIR: path.join(realRepo, '.git'), HM_REVIEW_HEAD_OID: realHead },
    });
    assert.equal(softReset.status, 1);
    assert.match(softReset.stderr, /staged snapshot changed or could not be checked; not re-asking/);
    assert.equal(readCalls(rec4).length, 1, 'no resume call after concurrent git reset --soft in the real worktree');
  } finally {
    rmTemp(tempRoot);
  }
});

test('#892 subprocess: failed verdict recovery follow-up stays blocked even with CODEX_REVIEW_FAIL_OPEN=1', () => {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-892-failopen-'));
  try {
    const { repo, gitCfg } = setupRepo(tempRoot);
    const mockDir = path.join(tempRoot, 'mock');
    const header = `OpenAI Codex v0.177.3\n--------\nmodel: gpt-6.2-astra\nsession id: ${SID}\n--------\nuser\nReview ONLY the staged changes\n`;

    // 1. Codex recovery follow-up exits nonzero under CODEX_REVIEW_FAIL_OPEN=1 -> must still block.
    const recCodexExit = path.join(tempRoot, 'codex-exit.jsonl');
    createMockCli(mockDir, 'codex', mockScript({
      recordFile: recCodexExit,
      responses: {
        default: { stdout: 'The staged change bumps a constant. No defect is apparent.\n', stderr: header },
        resume: { stdout: '', stderr: 'network timeout\n', code: 1 },
      },
    }));
    const codexExit = runDriver(tempRoot, {
      args: ['--reviewer', 'codex'],
      mockDir,
      gitCfg,
      repo,
      extraEnv: { CODEX_REVIEW_FAIL_OPEN: '1' },
    });
    assert.equal(codexExit.status, 1, 'nonzero Codex recovery must block under CODEX_REVIEW_FAIL_OPEN=1');
    assert.match(codexExit.stderr, /verdict recovery failed; refusing to fail open/);
    assert.equal(readCalls(recCodexExit).length, 2);

    // 2. Claude recovery follow-up exits nonzero under CODEX_REVIEW_FAIL_OPEN=1 -> must still block.
    const recClaudeExit = path.join(tempRoot, 'claude-exit.jsonl');
    createMockCli(mockDir, 'claude', mockScript({
      recordFile: recClaudeExit,
      responses: {
        default: { claudeJson: 'The staged change bumps a constant. No defect is apparent.' },
        '--resume': { stdout: '', stderr: 'upstream error\n', code: 2 },
      },
    }));
    const claudeExit = runDriver(tempRoot, {
      args: ['--reviewer', 'claude'],
      mockDir,
      gitCfg,
      repo,
      extraEnv: { CODEX_REVIEW_FAIL_OPEN: '1' },
    });
    assert.equal(claudeExit.status, 1, 'nonzero Claude recovery must block under CODEX_REVIEW_FAIL_OPEN=1');
    assert.match(claudeExit.stderr, /verdict recovery failed; refusing to fail open/);
    assert.equal(readCalls(recClaudeExit).length, 2);

    // 3. On POSIX, recovery follow-up terminated by signal under CODEX_REVIEW_FAIL_OPEN=1 -> must still block.
    if (process.platform !== 'win32') {
      const recCodexSig = path.join(tempRoot, 'codex-sig.jsonl');
      createMockCli(mockDir, 'codex', mockScript({
        recordFile: recCodexSig,
        responses: {
          default: { stdout: 'The staged change bumps a constant. No defect is apparent.\n', stderr: header },
          resume: { stdout: '', stderr: header, signal: 'SIGTERM' },
        },
      }));
      const codexSig = runDriver(tempRoot, {
        args: ['--reviewer', 'codex'],
        mockDir,
        gitCfg,
        repo,
        extraEnv: { CODEX_REVIEW_FAIL_OPEN: '1' },
      });
      assert.equal(codexSig.status, 1, 'signal-killed Codex recovery must block under CODEX_REVIEW_FAIL_OPEN=1');
      assert.match(codexSig.stderr, /verdict recovery failed; refusing to fail open/);
      assert.equal(readCalls(recCodexSig).length, 2);
    }
  } finally {
    rmTemp(tempRoot);
  }
});
});

describe('review-verdict-recovery-indented-code-893', () => {
// #893: exclude severity markers inside Markdown indented code blocks during verdict recovery
// while continuing to recognize nested list severity fields and fail-closed edge cases.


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
});
