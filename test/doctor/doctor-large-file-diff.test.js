// #912: confirm-with-diff & diff engine large-file hunk windowing and never printing "(no differences)" when before !== after.
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { stripAnsi, visibleLength } from '../../src/ansi.js';
import { computeLineDiff, renderUnifiedDiff, renderSideBySideDiff } from '../../src/diff.js';
import { excerptOversizedLinePair, formatUnrenderedChangeNotice } from '../../src/diff-window.js';
import { buildRedactedUnifiedDiff, planDoctorFix } from '../../src/doctor-fixers.js';

function makeTempDir(prefix = 'hm-912-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTemp(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // best-effort temp cleanup
  }
}

/** Build a realistic >512 KiB, >5,000-line pretty-printed `.claude.json` fixture with a targeted MCP block near `targetIdx`. */
function buildLargeClaudeJson({ projectCount = 1900, targetIdx = 800, secretValue = 'opaque-cred-val-912-alpha-0001' } = {}) {
  const lines = ['{', '  "numStartups": 42,', '  "projects": {'];
  for (let i = 0; i < projectCount; i++) {
    const comma = i < projectCount - 1 ? ',' : '';
    lines.push(`    "/workspace/project-${String(i).padStart(4, '0')}": {`);
    lines.push(`      "allowedTools": ["Read", "Edit", "Bash", "Grep", "Glob"],`);
    lines.push(`      "history": [`);
    lines.push(`        "review pull request ${i} and inspect diff preview formatting for large json configs",`);
    lines.push(`        "verify bounded hunk windowing keeps exact 1-based line numbers across padding block ${i}"`);
    lines.push(`      ]`);
    lines.push(`    }${comma}`);
  }
  lines.push('  },');
  const targetLine = lines.length + 1;
  lines.push('  "mcpServers": {');
  lines.push('    "demo": {');
  lines.push('      "command": "npx",');
  lines.push('      "args": ["-y", "@example/mcp-server"],');
  lines.push(`      "env": { "CUSTOM_API_TOKEN": "${secretValue}" }`);
  lines.push('    }');
  lines.push('  }');
  lines.push('}');
  const before = lines.join('\n') + '\n';
  const after = before.replace(
    '      "command": "npx",\n      "args": ["-y", "@example/mcp-server"],',
    '      "command": "cmd",\n      "args": ["/c", "npx", "-y", "@example/mcp-server"],'
  );
  return { before, after, targetLine, targetIdx };
}

test('#912 large JSON (>512 KiB / >5,000 lines) renders exact unified hunk and redacts secrets without "(no differences)"', () => {
  const secretValue = 'opaque-secret-value-912-json-xyz';
  const { before, after, targetLine } = buildLargeClaudeJson({ projectCount: 1900, secretValue });

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024, `expected >512 KiB, got ${Buffer.byteLength(before, 'utf8')}`);
  assert.ok(before.split('\n').length > 5000, `expected >5000 lines, got ${before.split('\n').length}`);
  assert.notEqual(before, after);

  const startMs = Date.now();
  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/sandbox/.claude.json' });
  const elapsedMs = Date.now() - startMs;

  assert.ok(elapsedMs < 3000, `large JSON diff preview should stay fast, took ${elapsedMs}ms`);
  assert.equal(preview.truncated, false, 'targeted edit inside large JSON should render without truncation');
  assert.doesNotMatch(preview.diffText, /\(no differences\)/);
  assert.match(preview.diffText, /^--- a\/\.claude\.json/m);
  assert.match(preview.diffText, /^\+\+\+ b\/\.claude\.json/m);
  assert.match(preview.diffText, new RegExp(`@@ -${targetLine + 1},\\d+ \\+${targetLine + 1},\\d+ @@|@@ -${targetLine},\\d+ \\+${targetLine},\\d+ @@`));
  assert.match(preview.diffText, /^-\s+"command": "npx",$/m);
  assert.match(preview.diffText, /^\+\s+"command": "cmd",$/m);
  assert.match(preview.diffText, /^\+\s+"args": \["\/c", "npx", "-y", "@example\/mcp-server"\],$/m);
  assert.equal(preview.diffText.includes(secretValue), false, 'secret in adjacent env block must remain redacted');
  assert.ok(preview.diffText.includes('[REDACTED]'), 'adjacent env secret should show [REDACTED] in context');
});

test('#912 large TOML (>512 KiB / >5,000 lines) renders exact unified hunk and redacts credentials', () => {
  const secretValue = 'opaque-toml-secret-912-beta-9999';
  const lines = ['# Large TOML configuration'];
  for (let i = 0; i < 4000; i++) {
    lines.push(`[profiles.entry_${String(i).padStart(4, '0')}]`);
    lines.push(`description = "Long configuration padding entry ${i} to exceed 512 KiB and 5000 lines cleanly"`);
    lines.push(`timeout_ms = ${30000 + i}`);
    lines.push('');
  }
  const mcpHeaderLine = lines.length + 1;
  lines.push('[mcp_servers.target]');
  lines.push('command = "npx"');
  lines.push('args = ["-y", "@example/tool"]');
  lines.push(`env = { CUSTOM_KEY = "${secretValue}" }`);
  lines.push('');
  const before = lines.join('\n');
  const after = before.replace(
    'command = "npx"\nargs = ["-y", "@example/tool"]',
    'command = "cmd"\nargs = ["/c", "npx", "-y", "@example/tool"]'
  );

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024, `expected >512 KiB, got ${Buffer.byteLength(before, 'utf8')}`);
  assert.ok(before.split('\n').length > 5000, `expected >5000 lines, got ${before.split('\n').length}`);

  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/sandbox/config.toml', isToml: true });
  assert.equal(preview.truncated, false);
  assert.doesNotMatch(preview.diffText, /\(no differences\)/);
  assert.match(preview.diffText, /@@ -\d+,\d+ \+\d+,\d+ @@/);
  const hunkMatch = preview.diffText.match(/@@ -(\d+),/);
  assert.ok(hunkMatch && Number(hunkMatch[1]) >= mcpHeaderLine - 3, `expected hunk near line ${mcpHeaderLine}, got:\n${preview.diffText}`);
  assert.match(preview.diffText, /^-command = "npx"$/m);
  assert.match(preview.diffText, /^\+command = "cmd"$/m);
  assert.equal(preview.diffText.includes(secretValue), false, 'TOML secret must stay redacted');
});

test('#912 large Markdown (>512 KiB / >5,000 lines) renders exact unified hunk without JSON fail-closed corruption', () => {
  const ghToken = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
  const lines = ['# Engineering Handbook'];
  for (let i = 0; i < 2700; i++) {
    lines.push(`## Section ${String(i).padStart(4, '0')}`);
    lines.push(`- Rule ${i}: Always verify diff previews before mutating large user configuration files on disk.`);
    lines.push(`- Details ${i}: Keep line numbers exact, redact tokens, and avoid false no-difference output.`);
  }
  const targetLine = lines.length + 1;
  lines.push('## Model Preference');
  lines.push('- Default snippet: `"model": "sonnet"`');
  lines.push(`- Example redacted token: ${ghToken}`);
  lines.push('');
  const before = lines.join('\n');
  const after = before.replace('- Default snippet: `"model": "sonnet"`', '- Default snippet: `"model": "opus"`');

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024, `expected >512 KiB, got ${Buffer.byteLength(before, 'utf8')}`);
  assert.ok(before.split('\n').length > 5000, `expected >5000 lines, got ${before.split('\n').length}`);

  const preview = buildRedactedUnifiedDiff(before, after, { filePath: '/sandbox/CLAUDE.md' });
  assert.equal(preview.truncated, false);
  assert.doesNotMatch(preview.diffText, /\(no differences\)/);
  const hunkMatch = preview.diffText.match(/@@ -(\d+),/);
  assert.ok(hunkMatch && Number(hunkMatch[1]) >= targetLine - 2, `expected hunk near line ${targetLine}, got:\n${preview.diffText}`);
  assert.match(preview.diffText, /^-- Default snippet: `"model": "sonnet"`$/m);
  assert.match(preview.diffText, /^\+- Default snippet: `"model": "opus"`$/m);
  assert.equal(preview.diffText.includes(ghToken), false, 'Markdown regex secret redaction must still scrub tokens');

  // Large (>512 KiB) Markdown where ONLY a raw token changed must collapse redacted lines and never print "(no differences)"
  const ghTokenNext = ['ghp', '_9876543210ZyXwVuTsRqPoNmLkJiHgFeDcBa'].join('');
  const tokenOnlyAfter = before.replace(ghToken, ghTokenNext);
  const tokenOnlyPreview = buildRedactedUnifiedDiff(before, tokenOnlyAfter, { filePath: '/sandbox/CLAUDE.md' });
  assert.doesNotMatch(tokenOnlyPreview.diffText, /\(no differences\)/);
  assert.equal(tokenOnlyPreview.diffText.includes(ghToken), false);
  assert.equal(tokenOnlyPreview.diffText.includes(ghTokenNext), false);
  assert.match(tokenOnlyPreview.diffText, /file changed/i);
  assert.match(tokenOnlyPreview.diffText, /redacted/i);
});

test('#912 large file with two distant targeted edits renders two separate hunks with exact line numbers', () => {
  const lines = Array.from(
    { length: 5600 },
    (_, i) => `  "entry_${String(i).padStart(4, '0')}": "padding-content-for-distant-hunk-check-${i}-abcdefghijklmnopqrstuvwxyz0123456789",`
  );
  const beforeLines = ['{', ...lines, '  "tail": true', '}'];
  const afterLines = beforeLines.slice();
  afterLines[40] = '  "entry_0039": "UPDATED_FIRST_TARGET",';
  afterLines[5450] = '  "entry_5449": "UPDATED_SECOND_TARGET",';
  const before = beforeLines.join('\n') + '\n';
  const after = afterLines.join('\n') + '\n';

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024);
  const diff = computeLineDiff(before, after);
  assert.equal(diff.identical, false);
  assert.equal(diff.truncated, false);
  assert.equal(diff.hunks.length, 2, 'distant edits must stay two distinct hunks rather than merging');
  assert.ok(diff.hunks[0].leftStart >= 35 && diff.hunks[0].leftStart <= 42);
  assert.ok(diff.hunks[1].leftStart >= 5445 && diff.hunks[1].leftStart <= 5452);

  const uni = stripAnsi(renderUnifiedDiff(diff, { changesOnly: true, contextLines: 2 }).join('\n'));
  assert.doesNotMatch(uni, /\(no differences\)/);
  assert.ok(uni.includes('UPDATED_FIRST_TARGET'));
  assert.ok(uni.includes('UPDATED_SECOND_TARGET'));
  assert.equal((uni.match(/^@@ /gm) || []).length, 2);
});

test('#912 oversized single-line minified JSON (>512 KiB) excerpts the exact changed region and preserves UTF-8', () => {
  const filler = 'x'.repeat(420 * 1024);
  const tail = 'y'.repeat(120 * 1024);
  const before = `{"blob":"${filler}","emoji":"😀keep","command":"npx","tail":"${tail}"}`;
  const after = `{"blob":"${filler}","emoji":"😀keep","command":"cmd","tail":"${tail}"}`;

  assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024);
  const diff = computeLineDiff(before, after);
  assert.equal(diff.identical, false);
  assert.equal(diff.truncated, true);
  assert.equal(diff.hunks.length, 1);

  const uni = stripAnsi(renderUnifiedDiff(diff, { changesOnly: true }).join('\n'));
  assert.doesNotMatch(uni, /\(no differences\)/);
  assert.match(uni, /@@ -1,1 \+1,1 @@/);
  assert.ok(uni.includes('"command":"npx"'), `expected old fragment in excerpt:\n${uni}`);
  assert.ok(uni.includes('"command":"cmd"'), `expected new fragment in excerpt:\n${uni}`);
  assert.equal(uni.includes('\uFFFD'), false, 'UTF-8 / surrogate pairs must never split');

  // Direct helper check on surrogate-pair boundary
  const emojiBefore = '😀'.repeat(100) + 'OLD' + '🎉'.repeat(100);
  const emojiAfter = '😀'.repeat(100) + 'NEW' + '🎉'.repeat(100);
  const ex = excerptOversizedLinePair(emojiBefore, emojiAfter, 48);
  assert.notEqual(ex.left, ex.right);
  assert.equal(ex.left.includes('\uFFFD'), false);
  assert.equal(ex.right.includes('\uFFFD'), false);
  assert.ok(ex.left.includes('OLD') && ex.right.includes('NEW'));

  // Regression: token near excerpt boundary on >256 KiB minified line is redacted BEFORE cutting (no partial prefix leak)
  const boundaryToken = ['ghp', '_AbCdEfGhIjKlMnOpQrStUvWxYz0123456789'].join('');
  const minSecBefore = `{"blob":"${filler}","note":"prefix-${boundaryToken}-end","command":"npx","tail":"${tail}"}`;
  const minSecAfter = `{"blob":"${filler}","note":"prefix-${boundaryToken}-end","command":"cmd","tail":"${tail}"}`;
  const minSecPreview = buildRedactedUnifiedDiff(minSecBefore, minSecAfter, { filePath: '.claude.json' });
  assert.doesNotMatch(minSecPreview.diffText, /\(no differences\)/);
  assert.equal(minSecPreview.diffText.includes('ghp_'), false, 'partial token prefix must never survive excerpt boundary');
  assert.ok(minSecPreview.diffText.includes('"command":"npx"') && minSecPreview.diffText.includes('"command":"cmd"'));

  // Regression: token straddling 512-byte context-line cap on >256 KiB file is redacted BEFORE capping
  const longCtxPad = 'p'.repeat(500);
  const ctxLines = [
    '# Large Doc',
    ...Array.from({ length: 3000 }, (_, i) => `item-${i}-${'a'.repeat(90)}`),
    `${longCtxPad} ${boundaryToken} tail`,
    'target-line-old',
    'after-line',
  ];
  const ctxBefore = ctxLines.join('\n') + '\n';
  const ctxAfter = ctxBefore.replace('target-line-old', 'target-line-new');
  const ctxPreview = buildRedactedUnifiedDiff(ctxBefore, ctxAfter, { filePath: 'CLAUDE.md' });
  assert.doesNotMatch(ctxPreview.diffText, /\(no differences\)/);
  assert.equal(ctxPreview.diffText.includes('ghp_'), false, 'context-capped token must never leak partial prefix');
  assert.ok(ctxPreview.diffText.includes('-target-line-old') && ctxPreview.diffText.includes('+target-line-new'));

  // Regression: hard maxScanBytes limit refuses full-file split and emits explicit change notice
  const scanCapDiff = computeLineDiff('a\n'.repeat(500), 'b\n'.repeat(500), { maxBytes: 64, maxScanBytes: 256 });
  assert.equal(scanCapDiff.truncated, true);
  assert.equal(scanCapDiff.inputsDiffer, true);
  assert.equal(scanCapDiff.hunks.length, 0);
  const scanCapUni = stripAnsi(renderUnifiedDiff(scanCapDiff, { changesOnly: true }).join('\n'));
  assert.doesNotMatch(scanCapUni, /\(no differences\)/);
  assert.match(scanCapUni, /file changed/i);
  assert.match(scanCapUni, /scan byte limit/i);
});

test('#912 cross-platform CRLF large file, EOF-only newline change, and giant context neighbor', () => {
  // 1. Large CRLF file (>512 KiB / >5,000 lines) with targeted edit
  const crlfLines = Array.from({ length: 5400 }, (_, i) => `key_${String(i).padStart(4, '0')} = "${'v'.repeat(90)}"`);
  const crlfBefore = crlfLines.join('\r\n') + '\r\n';
  crlfLines[4900] = 'key_4900 = "EDITED_WINDOWS_CRLF_VALUE"';
  const crlfAfter = crlfLines.join('\r\n') + '\r\n';
  assert.ok(Buffer.byteLength(crlfBefore, 'utf8') > 512 * 1024);
  const crlfPreview = buildRedactedUnifiedDiff(crlfBefore, crlfAfter, { filePath: 'config.toml', isToml: true });
  assert.doesNotMatch(crlfPreview.diffText, /\(no differences\)/);
  assert.ok(crlfPreview.diffText.includes('+key_4900 = "EDITED_WINDOWS_CRLF_VALUE"'));

  // 2. Large file (>512 KiB) where only trailing newline at EOF differs
  const eofBefore = Array.from({ length: 5200 }, (_, i) => `line-${String(i).padStart(4, '0')}-${'z'.repeat(95)}`).join('\n') + '\n';
  const eofAfter = eofBefore.slice(0, -1);
  assert.ok(Buffer.byteLength(eofBefore, 'utf8') > 512 * 1024);
  const eofDiff = computeLineDiff(eofBefore, eofAfter);
  assert.equal(eofDiff.identical, false);
  assert.equal(eofDiff.eofNewlineDiff, true);
  assert.equal(eofDiff.hunks.length, 1);
  const eofUni = stripAnsi(renderUnifiedDiff(eofDiff, { changesOnly: true }).join('\n'));
  assert.doesNotMatch(eofUni, /\(no differences\)/);
  assert.ok(eofUni.includes('\\ No newline at end of file'));

  // 3. Targeted edit sitting directly adjacent to a 100 KiB single-line context neighbor
  const giantNeighbor = `"giant":"${'g'.repeat(100 * 1024)}"`;
  const nearBefore = ['{', '  "before": 1,', `  ${giantNeighbor},`, '  "target": "old_val",', '  "after": 2', '}'].join('\n') + '\n';
  const nearAfter = nearBefore.replace('"target": "old_val"', '"target": "new_val"');
  const nearPreview = buildRedactedUnifiedDiff(nearBefore, nearAfter, { filePath: 'settings.json' });
  assert.doesNotMatch(nearPreview.diffText, /\(no differences\)/);
  assert.ok(nearPreview.diffText.includes('-  "target": "old_val",'));
  assert.ok(nearPreview.diffText.includes('+  "target": "new_val",'));
});

test('#912 AC2: never prints "(no differences)" when before !== after; explains unrendered changes with line/byte delta', () => {
  // 1. Redaction-only change (both sides mask to identical [REDACTED])
  const secA = 'opaque-secret-before-1111111111';
  const secB = 'opaque-secret-after-22222222222222';
  const redBefore = JSON.stringify({ env: { API_TOKEN: secA } }, null, 2) + '\n';
  const redAfter = JSON.stringify({ env: { API_TOKEN: secB } }, null, 2) + '\n';
  const redPreview = buildRedactedUnifiedDiff(redBefore, redAfter, { filePath: '/sandbox/settings.json' });
  assert.doesNotMatch(redPreview.diffText, /\(no differences\)/);
  assert.equal(redPreview.diffText.includes(secA), false);
  assert.equal(redPreview.diffText.includes(secB), false);
  assert.match(redPreview.diffText, /file changed/i);
  assert.match(redPreview.diffText, /redacted/i);
  assert.match(redPreview.diffText, /lines:\s*5 -> 5 \(\+0\)/);
  assert.match(redPreview.diffText, /bytes:\s*\[redacted\]/, 'redaction-only notice must not leak raw secret byte-length delta');

  // 2. Line-ending-only change (CRLF -> LF)
  const eolBefore = 'line-one\r\nline-two\r\n';
  const eolAfter = 'line-one\nline-two\n';
  const eolPreview = buildRedactedUnifiedDiff(eolBefore, eolAfter, { filePath: '/sandbox/hook.sh' });
  assert.doesNotMatch(eolPreview.diffText, /\(no differences\)/);
  assert.match(eolPreview.diffText, /file changed/i);
  assert.match(eolPreview.diffText, /line endings/i);
  assert.match(eolPreview.diffText, /lines:\s*2 -> 2 \(\+0\)/);
  assert.match(eolPreview.diffText, /bytes:\s*20 -> 18 \(-2\)/);

  // 3. Fallback renderer when inputsDiffer === true and hunks are empty (unified + side-by-side)
  const unrendered = {
    identical: false,
    truncated: true,
    inputsDiffer: true,
    unrenderedReason: 'input exceeded maxBytes/maxLines cap',
    leftLineCount: 6000,
    rightLineCount: 6003,
    leftByteCount: 600000,
    rightByteCount: 600150,
    ops: [],
    hunks: [],
    stats: { added: 0, removed: 0, modified: 0, unchanged: 0 },
  };
  const notice = formatUnrenderedChangeNotice(unrendered);
  assert.match(notice, /file changed/i);
  assert.match(notice, /maxBytes\/maxLines/);
  assert.match(notice, /lines: 6000 -> 6003 \(\+3\)/);
  assert.match(notice, /bytes: 600000 -> 600150 \(\+150\)/);

  for (const changesOnly of [true, false]) {
    const uni = stripAnsi(renderUnifiedDiff(unrendered, { changesOnly }).join('\n'));
    assert.doesNotMatch(uni, /\(no differences\)/);
    assert.match(uni, /file changed/i);
    assert.match(uni, /lines: 6000 -> 6003 \(\+3\)/);
  }
  for (const width of [120, 80]) {
    const sbsLines = renderSideBySideDiff(unrendered, { changesOnly: true, width });
    for (const l of sbsLines) assert.ok(visibleLength(l) <= width, `overflowed width ${width}`);
    const sbsPlain = stripAnsi(sbsLines.join('\n'));
    assert.doesNotMatch(sbsPlain, /\(no differences\)|\(files are identical\)/);
    assert.match(sbsPlain, /file changed/i);
  }

  // 4. Truly identical inputs (small and >512 KiB) still accurately report "(no differences)"
  const sameSmall = buildRedactedUnifiedDiff('{"a":1}\n', '{"a":1}\n', { filePath: 'a.json' });
  assert.match(sameSmall.diffText, /\(no differences\)/);
  const { before: bigSame } = buildLargeClaudeJson({ projectCount: 1900 });
  const sameLarge = buildRedactedUnifiedDiff(bigSame, bigSame, { filePath: '.claude.json' });
  assert.match(sameLarge.diffText, /\(no differences\)/);
});

test('#912 end-to-end planDoctorFix on >512 KiB ~/.claude.json renders real confirm-with-diff hunk', async () => {
  const tmp = makeTempDir();
  try {
    const secretValue = 'opaque-e2e-claude-secret-912-token';
    const { before } = buildLargeClaudeJson({ projectCount: 1900, secretValue });
    assert.ok(Buffer.byteLength(before, 'utf8') > 512 * 1024);
    assert.ok(before.split('\n').length > 5000);
    const claudeJsonPath = path.join(tmp, '.claude.json');
    fs.writeFileSync(claudeJsonPath, before, 'utf8');

    const plan = await planDoctorFix(
      {
        kind: 'mcp-windows',
        path: claudeJsonPath,
        mcp: { name: 'demo', runner: 'npx', configPath: claudeJsonPath },
      },
      { homeDir: tmp, platform: 'win32' }
    );

    assert.equal(plan.ok, true, plan.error || plan.reason);
    assert.equal(plan.status, 'planned', JSON.stringify(plan));
    assert.equal(plan.fixTier, 'confirm-with-diff');
    assert.ok(plan.diffText, 'planned confirm-with-diff fix must include diffText');
    assert.doesNotMatch(plan.diffText, /\(no differences\)/);
    assert.match(plan.diffText, /^--- a\/\.claude\.json/m);
    assert.match(plan.diffText, /^\+\+\+ b\/\.claude\.json/m);
    assert.match(plan.diffText, /^-\s+"command": "npx",$/m);
    assert.match(plan.diffText, /^\+\s+"command": "cmd",$/m);
    assert.match(plan.diffText, /^\+\s+"args": \["\/c", "npx", "-y", "@example\/mcp-server"\],$/m);
    assert.equal(plan.diffText.includes(secretValue), false, 'end-to-end Doctor diff must redact env secrets');
  } finally {
    rmTemp(tmp);
  }
});
