import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  collectSessionUsage,
  estimateCostUsd,
  lookupModelRate,
  normalizeModelId,
  openRegularFileNoFollow,
  parseUsageDays,
  sanitizeModelId,
  DEFAULT_USAGE_DAYS,
  MAX_USAGE_DAYS,
  USAGE_LIMITS,
  USAGE_RATE_TABLE,
  USAGE_WEEKS,
} from '../src/session-usage.js';
import { COMMAND_SPECS } from '../src/cli/shared.js';

const __filename = fileURLToPath(import.meta.url);
const REPO_ROOT = path.resolve(path.dirname(__filename), '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const SECRET_PROMPT = 'TOP-SECRET-PROMPT-BODY-do-not-leak-299';
const SECRET_TOKEN = 'sk-ant-fixture-credential-299';

// Fixed local-noon "now" (a Wednesday) so day/week buckets are stable in every time zone.
const NOW = new Date(2026, 11, 9, 12, 0, 0);
const at = (daysAgo, base = NOW) =>
  new Date(base.getFullYear(), base.getMonth(), base.getDate() - daysAgo, 11, 30, 0).toISOString();
const dayKey = (daysAgo, base = NOW) => {
  const d = new Date(base.getFullYear(), base.getMonth(), base.getDate() - daysAgo);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
};

function writeFile(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

const jsonl = (records) => records.map((r) => (typeof r === 'string' ? r : JSON.stringify(r))).join('\n') + '\n';

function claudeAssistant(id, ts, model, usage, extra = {}) {
  return {
    type: 'assistant',
    timestamp: ts,
    requestId: `req_${id}`,
    message: { id, model, role: 'assistant', content: [{ type: 'text', text: SECRET_PROMPT }], usage },
    ...extra,
  };
}

/** Build a synthetic home with session logs for every supported harness. */
function makeHome(t, base = NOW) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));

  // Claude Code JSONL
  const claudeDir = path.join(home, '.claude', 'projects', '-Users-me-proj');
  writeFile(
    path.join(claudeDir, 'sess-1.jsonl'),
    jsonl([
      { type: 'user', timestamp: at(0, base), message: { role: 'user', content: `${SECRET_PROMPT} "usage" bait` } },
      // Streamed duplicate of msg_A with a lower output count: must be de-duplicated (largest wins).
      claudeAssistant('msg_A', at(0, base), 'claude-opus-5-5', { input_tokens: 100, output_tokens: 10, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 }),
      claudeAssistant('msg_A', at(0, base), 'claude-opus-5-5', { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 }),
      '{ this line is not json but mentions "usage"',
      claudeAssistant('msg_B', at(2, base), 'claude-sonnet-4-5-20250929', { input_tokens: 10, output_tokens: 20, cache_read_input_tokens: 30, cache_creation_input_tokens: 40 }),
      claudeAssistant('msg_SYN', at(0, base), '<synthetic>', { input_tokens: 999999, output_tokens: 999999 }),
      // Outside the daily window but inside the 4-week window.
      claudeAssistant('msg_C', at(10, base), 'claude-opus-5-5', { input_tokens: 1, output_tokens: 2 }),
      // Outside every window.
      claudeAssistant('msg_OLD', at(60, base), 'claude-opus-5-5', { input_tokens: 5000, output_tokens: 5000 }),
      // Untrusted model field carrying prompt text and an escape sequence: must be neutralized.
      claudeAssistant('msg_D', at(1, base), `${SECRET_PROMPT} \u001b[31m please`, { input_tokens: 7, output_tokens: 3 }),
      // Hostile counters: negative / non-numeric / absurd values count as 0.
      claudeAssistant('msg_E', at(1, base), 'claude-opus-5-5', { input_tokens: -5, output_tokens: '12', cache_read_input_tokens: 1e300 }),
      { type: 'assistant', timestamp: 'not-a-date', message: { id: 'msg_F', model: 'claude-opus-5-5', usage: { input_tokens: 77 } } },
    ])
  );
  // A resumed session replays msg_A into a second file: must not double count.
  writeFile(
    path.join(claudeDir, 'sess-2.jsonl'),
    jsonl([claudeAssistant('msg_A', at(0, base), 'claude-opus-5-5', { input_tokens: 100, output_tokens: 200, cache_read_input_tokens: 1000, cache_creation_input_tokens: 50 })])
  );
  writeFile(path.join(claudeDir, 'empty.jsonl'), '');
  // Subagent transcript (counted) and an unrelated nested .jsonl (ignored).
  writeFile(
    path.join(claudeDir, 'sess-1', 'subagents', 'agent-a1.jsonl'),
    jsonl([claudeAssistant('msg_SUB', at(0, base), 'claude-haiku-4-5', { input_tokens: 4, output_tokens: 6 })])
  );
  writeFile(
    path.join(claudeDir, 'sess-1', 'tool-results', 'dump.jsonl'),
    jsonl([claudeAssistant('msg_NESTED', at(0, base), 'claude-opus-5-5', { input_tokens: 8000000, output_tokens: 8000000 })])
  );

  // Codex CLI JSONL (cumulative totals with a repeated token_count event)
  const tokenCount = (ts, total) => ({
    timestamp: ts,
    type: 'event_msg',
    payload: { type: 'token_count', info: total ? { total_token_usage: total, last_token_usage: total } : null },
  });
  writeFile(
    path.join(home, '.codex', 'sessions', '2026', '12', '09', 'rollout-2026-12-09T10-00-00-0199aaaa-bbbb-7ccc-8ddd-eeeeeeeeeeee.jsonl'),
    jsonl([
      { timestamp: at(0, base), type: 'session_meta', payload: { id: 'x', cwd: '/tmp/proj', instructions: SECRET_PROMPT } },
      { timestamp: at(0, base), type: 'turn_context', payload: { model: 'gpt-5-codex', cwd: '/tmp/proj' } },
      { timestamp: at(0, base), type: 'response_item', payload: { type: 'message', content: [{ text: SECRET_PROMPT }] } },
      tokenCount(at(0, base), null),
      tokenCount(at(0, base), { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 }),
      tokenCount(at(0, base), { input_tokens: 1000, cached_input_tokens: 400, output_tokens: 100, reasoning_output_tokens: 20, total_tokens: 1100 }),
      tokenCount(at(0, base), { input_tokens: 3000, cached_input_tokens: 1000, output_tokens: 300, reasoning_output_tokens: 60, total_tokens: 3300 }),
      '{"type":"event_msg","payload":{"type":"token_count" broken',
    ])
  );

  // Gemini CLI JSON
  const geminiChats = path.join(home, '.gemini', 'tmp', 'abc123hash', 'chats');
  writeFile(
    path.join(geminiChats, 'session-2026-12-09T10-00-aaaa.json'),
    JSON.stringify({
      sessionId: 's1',
      messages: [
        { id: 'u1', timestamp: at(0, base), type: 'user', content: SECRET_PROMPT },
        { id: 'g1', timestamp: at(0, base), type: 'gemini', content: SECRET_PROMPT, model: 'gemini-2.5-pro', tokens: { input: 500, output: 50, cached: 200, thoughts: 25, tool: 10, total: 585 } },
        { id: 'g2', timestamp: at(3, base), type: 'gemini', content: 'x', model: 'models/gemini-2.5-flash', tokens: { input: 100, output: 10, cached: 0, thoughts: 0, tool: 0, total: 110 } },
      ],
    })
  );
  writeFile(path.join(geminiChats, 'session-malformed.json'), '{{{ not json');
  writeFile(path.join(geminiChats, 'session-unrecognized.json'), JSON.stringify({ hello: 'world' }));
  writeFile(path.join(geminiChats, 'notes.json'), JSON.stringify({ messages: [{ timestamp: at(0, base), tokens: { input: 1e6 } }] }));

  // OpenCode JSON (one message file per assistant turn)
  const ocDir = path.join(home, '.local', 'share', 'opencode', 'storage', 'message', 'ses_1');
  const ocMsg = (model, daysAgo, tokens) =>
    JSON.stringify({ id: 'm', sessionID: 'ses_1', role: 'assistant', modelID: model, providerID: 'p', time: { created: Date.parse(at(daysAgo, base)) }, tokens });
  writeFile(path.join(ocDir, 'msg_1.json'), ocMsg('mystery-model-9', 0, { input: 10, output: 20, reasoning: 5, cache: { read: 30, write: 40 } }));
  writeFile(path.join(ocDir, 'msg_2.json'), ocMsg('anthropic/claude-haiku-4-5', 0, { input: 1000, output: 2000, reasoning: 0, cache: { read: 0, write: 0 } }));
  writeFile(path.join(ocDir, 'msg_user.json'), JSON.stringify({ role: 'user', time: { created: Date.parse(at(0, base)) }, summary: SECRET_PROMPT }));
  writeFile(path.join(ocDir, 'msg_bad.json'), 'nope');

  // Stores that carry no token metadata
  fs.mkdirSync(path.join(home, '.gemini', 'antigravity-cli', 'brain', 'conv-1'), { recursive: true });
  // Hermes lives under ~/.hermes on POSIX and %LOCALAPPDATA%\\hermes on Windows: seed both.
  for (const hermesHome of [path.join(home, '.hermes'), path.join(home, 'AppData', 'Local', 'hermes')]) {
    writeFile(path.join(hermesHome, 'sessions', 'h1.json'), JSON.stringify({ text: SECRET_PROMPT }));
  }

  // Credential decoys that must never be opened
  for (const rel of ['.claude/.credentials.json', '.codex/auth.json', '.gemini/oauth_creds.json', '.local/share/opencode/auth.json']) {
    writeFile(path.join(home, ...rel.split('/')), JSON.stringify({ token: SECRET_TOKEN }));
  }
  return home;
}

const scan = (home, opts = {}) => collectSessionUsage({ home, now: NOW, env: {}, platform: 'linux', ...opts });
const harness = (bucket, id) => bucket.harnesses.find((h) => h.harnessId === id);

test('#299: aggregates per-harness/model daily totals across Claude, Codex, Gemini, and OpenCode fixtures', (t) => {
  const home = makeHome(t);
  const usage = scan(home);

  assert.equal(usage.schemaVersion, 1);
  assert.equal(usage.estimated, true);
  assert.equal(usage.currency, 'USD');
  assert.equal(usage.window.days, DEFAULT_USAGE_DAYS);
  assert.equal(usage.daily.length, 7);
  assert.equal(usage.weekly.length, USAGE_WEEKS);
  assert.deepEqual(usage.daily.map((d) => d.date), [6, 5, 4, 3, 2, 1, 0].map((n) => dayKey(n)));

  const today = usage.daily.at(-1);
  assert.equal(today.date, dayKey(0));

  // Claude: msg_A de-duplicated across the streamed duplicate and the resumed file.
  assert.deepEqual(harness(today, 'claude').tokens, { input: 104, output: 206, cacheRead: 1000, cacheWrite: 50, total: 1360 });
  assert.deepEqual(harness(today, 'claude').models.map((m) => m.model), ['claude-opus-5-5', 'claude-haiku-4-5']);

  // Codex: cumulative deltas, repeated event ignored; cached tokens split out of input.
  assert.deepEqual(harness(today, 'codex').tokens, { input: 2000, output: 300, cacheRead: 1000, cacheWrite: 0, total: 3300 });
  assert.equal(harness(today, 'codex').models[0].model, 'gpt-5-codex');

  // Gemini: cached split out of input, tool tokens count as input, thoughts as output.
  assert.deepEqual(harness(today, 'gemini').tokens, { input: 310, output: 75, cacheRead: 200, cacheWrite: 0, total: 585 });

  // OpenCode: two models, reasoning counted as output.
  assert.deepEqual(harness(today, 'opencode').tokens, { input: 1010, output: 2025, cacheRead: 30, cacheWrite: 40, total: 3105 });

  assert.equal(today.tokens.total, 1360 + 3300 + 585 + 3105);

  // Other days
  assert.deepEqual(harness(usage.daily.at(-3), 'claude').tokens, { input: 10, output: 20, cacheRead: 30, cacheWrite: 40, total: 100 });
  assert.deepEqual(harness(usage.daily.at(-4), 'gemini').tokens, { input: 100, output: 10, cacheRead: 0, cacheWrite: 0, total: 110 });
  // Yesterday: the hostile-model record (10 tokens) plus the hostile-counter record (0 valid tokens).
  const yesterday = harness(usage.daily.at(-2), 'claude');
  assert.equal(yesterday.tokens.total, 10);
  assert.ok(yesterday.models.some((m) => m.model === 'unknown' && m.cost.unpriced === true));
  assert.deepEqual(yesterday.models.map((m) => m.model), ['unknown'], 'zero-token records create no rows');

  // Window totals = sum of the daily rows; synthetic, undated, and out-of-window records excluded.
  assert.equal(usage.totals.tokens.total, usage.daily.reduce((n, d) => n + d.tokens.total, 0));
  assert.equal(harness(usage.totals, 'claude').tokens.total, 1360 + 100 + 10);
});

test('#299: weekly buckets cover the last 4 Monday-start weeks and include events outside the daily window', (t) => {
  const home = makeHome(t);
  const usage = scan(home);
  const monday = new Date(NOW.getFullYear(), NOW.getMonth(), NOW.getDate() - ((NOW.getDay() + 6) % 7));
  const expected = [3, 2, 1, 0].map((w) => dayKey(7 * w, monday));
  assert.deepEqual(usage.weekly.map((w) => w.weekStart), expected);
  for (const w of usage.weekly) {
    assert.equal(new Date(`${w.weekStart}T12:00:00`).getDay(), 1, 'weekStart is a Monday');
    assert.equal(w.cost.estimated, true);
  }
  // msg_C is 10 days old: absent from the 7 daily rows, present in a weekly row.
  const weeklyClaude = usage.weekly.reduce((n, w) => n + (harness(w, 'claude')?.tokens.total || 0), 0);
  assert.equal(weeklyClaude, 1360 + 100 + 10 + 3);
  // The 60-day-old record is in no bucket.
  // Exact 4-week total: today's rows + msg_B (100) + msg_D (10) + msg_C (3) + Gemini g2 (110); the 60-day-old 10,000 is excluded.
  assert.equal(usage.weekly.reduce((n, w) => n + w.tokens.total, 0), 1360 + 3300 + 585 + 3105 + 100 + 10 + 3 + 110);
});

test('#299: --days widens the daily window (and the scan cutoff) up to the documented maximum', (t) => {
  const home = makeHome(t);
  const wide = scan(home, { days: 90 });
  assert.equal(wide.daily.length, 90);
  assert.equal(wide.daily.find((d) => d.date === dayKey(60)).tokens.total, 10000);
  assert.equal(scan(home, { days: 1 }).daily.length, 1);

  assert.equal(parseUsageDays('14'), 14);
  assert.equal(parseUsageDays(1), 1);
  assert.equal(parseUsageDays(String(MAX_USAGE_DAYS)), MAX_USAGE_DAYS);
  for (const bad of ['0', '91', '-3', '1.5', 'abc', '', ' ', '1e2', null, undefined, '0007777']) {
    assert.equal(parseUsageDays(bad), null, `parseUsageDays(${JSON.stringify(bad)})`);
  }
});

test('#299: costs are labeled estimates from the static rate table; unknown models are unpriced', (t) => {
  const home = makeHome(t);
  const usage = scan(home);
  const today = usage.daily.at(-1);

  const opus = harness(today, 'claude').models[0];
  // (100*4 + 200*20 + 1000*0.2 + 50*5) / 1e6
  assert.deepEqual(opus.cost, { usd: 0.00485, estimated: true, unpriced: false });
  // plus the haiku-4-5 subagent turn: (4*1 + 6*5) / 1e6
  assert.deepEqual(harness(today, 'claude').cost, { usd: 0.004884, estimated: true, unpricedTokens: 0 });

  // gpt-5-codex: (2000*1.25 + 300*10 + 1000*0.125) / 1e6
  assert.equal(harness(today, 'codex').cost.usd, 0.005625);
  // gemini-2.5-pro: (310*1.25 + 75*10 + 200*0.125) / 1e6 = 0.0011625
  assert.equal(harness(today, 'gemini').cost.usd, 0.001163, 'rounded to 6 decimals');

  const oc = harness(today, 'opencode');
  const mystery = oc.models.find((m) => m.model === 'mystery-model-9');
  assert.deepEqual(mystery.cost, { usd: null, estimated: true, unpriced: true });
  assert.equal(oc.cost.unpricedTokens, 105);
  // Provider-prefixed id resolves: (1000*1 + 2000*5) / 1e6
  assert.equal(oc.cost.usd, 0.011);
  assert.equal(oc.cost.estimated, true);

  assert.equal(usage.rates.estimated, true);
  assert.equal(usage.rates.source, 'static-table');
  assert.equal(usage.rates.asOf, USAGE_RATE_TABLE.asOf);
  assert.ok(usage.rates.unpricedModels.includes('mystery-model-9'));
  assert.ok(usage.rates.unpricedModels.includes('unknown'));
  assert.ok(usage.rates.models.some((r) => r.model === 'claude-opus-5-5' && r.input === 4 && r.output === 20));
  assert.ok(usage.notes.some((n) => /estimate/i.test(n)));

  // Rate-table helpers
  assert.equal(USAGE_RATE_TABLE.estimated, true);
  assert.equal(normalizeModelId('claude-sonnet-4-5-20250929'), 'claude-sonnet-4-5');
  assert.equal(normalizeModelId('us.anthropic.claude-opus-4-6-v1:0'), 'claude-opus-4-6');
  assert.equal(normalizeModelId('claude-opus-4-5@20251101'), 'claude-opus-4-5');
  assert.equal(normalizeModelId('claude-fable-5-2[1m]'), 'claude-fable-5-2');
  assert.equal(normalizeModelId('models/gemini-2.5-flash'), 'gemini-2.5-flash');
  assert.equal(normalizeModelId('gpt-4o-2024-08-06'), 'gpt-4o');
  assert.equal(lookupModelRate('claude-opus-4-9'), null, 'no prefix guessing for unknown versions');
  assert.equal(lookupModelRate(''), null);
  assert.deepEqual(estimateCostUsd('nope', { input: 1, output: 1, cacheRead: 0, cacheWrite: 0 }), { usd: null, estimated: true, unpriced: true });
  for (const r of USAGE_RATE_TABLE.rates) {
    assert.equal(normalizeModelId(r.model), r.model, `rate key ${r.model} is already normalized`);
    assert.ok(r.input > 0 && r.output > 0 && r.cacheRead >= 0);
  }
});

test('#299: malformed, unrecognized, empty, and missing stores are handled without throwing', (t) => {
  const home = makeHome(t);
  const usage = scan(home);
  const src = Object.fromEntries(usage.sources.map((s) => [s.harnessId, s]));

  assert.deepEqual(usage.sources.map((s) => s.harnessId), ['claude', 'codex', 'gemini', 'opencode', 'agy', 'hermes']);
  for (const id of ['claude', 'codex', 'gemini', 'opencode']) assert.equal(src[id].status, 'ok');
  assert.equal(src.agy.status, 'unsupported');
  assert.equal(src.hermes.status, 'unsupported');
  assert.equal(src.hermes.filesScanned, 0, 'unsupported stores are never opened');

  assert.equal(src.claude.filesScanned, 4, 'two sessions, one empty log, one subagent transcript');
  assert.equal(src.claude.malformedLines, 1);
  assert.equal(src.codex.malformedLines, 1);
  assert.equal(src.gemini.filesScanned, 3, 'only chats/session-*.json files are considered');
  assert.equal(src.gemini.malformedFiles, 1);
  assert.equal(src.gemini.unrecognizedFiles, 1);
  assert.equal(src.opencode.malformedFiles, 1);

  // Entirely missing home
  const empty = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-empty-'));
  t.after(() => fs.rmSync(empty, { recursive: true, force: true }));
  const none = scan(empty);
  assert.ok(none.sources.every((s) => s.status === 'missing'));
  assert.equal(none.totals.tokens.total, 0);
  assert.deepEqual(none.totals.cost, { usd: 0, estimated: true, unpricedTokens: 0 });
  assert.equal(none.daily.length, 7);
  assert.doesNotThrow(() => scan(path.join(empty, 'does', 'not', 'exist')));

  // A session store path that is a file, not a directory
  writeFile(path.join(empty, '.claude', 'projects'), 'not a dir');
  assert.equal(scan(empty).sources[0].status, 'missing');

  // Windows probes both OpenCode roots; aliases of one directory are scanned once.
  const win = scan(home, { platform: 'win32', env: { LOCALAPPDATA: path.join(home, '.local', 'share') } });
  assert.equal(harness(win.totals, 'opencode').tokens.total, 3105);
  const winOnly = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-win-'));
  t.after(() => fs.rmSync(winOnly, { recursive: true, force: true }));
  fs.cpSync(path.join(home, '.local', 'share', 'opencode'), path.join(winOnly, 'AppData', 'Local', 'opencode'), { recursive: true });
  assert.equal(harness(scan(winOnly, { platform: 'win32' }).totals, 'opencode').tokens.total, 3105);

  // Harness filter
  const only = scan(home, { harnessId: 'CODEX' });
  assert.deepEqual(only.sources.map((s) => s.harnessId), ['codex']);
  assert.deepEqual(only.totals.harnesses.map((h) => h.harnessId), ['codex']);
});

test('#299: symlinked session files and directories are never followed', (t) => {
  const home = makeHome(t);
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-outside-'));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  const big = { input_tokens: 9000000, output_tokens: 9000000 };
  const target = path.join(outside, 'target.jsonl');
  writeFile(target, jsonl([claudeAssistant('msg_EVIL', at(0), 'claude-opus-5-5', big)]));
  writeFile(path.join(outside, 'dir', 'inner.jsonl'), jsonl([claudeAssistant('msg_EVIL2', at(0), 'claude-opus-5-5', big)]));

  const projects = path.join(home, '.claude', 'projects');
  const fileLink = path.join(projects, '-Users-me-proj', 'evil.jsonl');
  try {
    fs.symlinkSync(target, fileLink);
    fs.symlinkSync(path.join(outside, 'dir'), path.join(projects, 'evil-dir'), 'dir');
  } catch (err) {
    t.skip(`symlinks unavailable: ${err.code}`);
    return;
  }

  const usage = scan(home);
  assert.equal(harness(usage.totals, 'claude').tokens.total, 1360 + 100 + 10, 'symlink targets contribute nothing');
  assert.equal(usage.sources[0].symlinksSkipped, 2);

  // The single-FD open itself refuses a symlink even when handed one directly.
  assert.equal(openRegularFileNoFollow(fileLink), null);
  assert.equal(openRegularFileNoFollow(projects), null, 'directories are not regular files');
  assert.equal(openRegularFileNoFollow(path.join(outside, 'missing.jsonl')), null);
  // A FIFO swapped in for a log must be rejected without blocking the open.
  if (process.platform !== 'win32') {
    const fifo = path.join(outside, 'pipe.jsonl');
    if (spawnSync('mkfifo', [fifo]).status === 0) assert.equal(openRegularFileNoFollow(fifo), null);
  }
  const opened = openRegularFileNoFollow(target);
  assert.ok(opened && opened.fd >= 0 && opened.size > 0);
  fs.closeSync(opened.fd);
});

test('#299: reads are bounded — over-long lines are dropped without buffering and later lines still count', (t) => {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-big-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const file = path.join(home, '.claude', 'projects', 'p', 'big.jsonl');
  const huge = JSON.stringify(claudeAssistant('msg_HUGE', at(0), 'claude-opus-5-5', { input_tokens: 5, output_tokens: 5 }, { pad: 'x'.repeat(USAGE_LIMITS.maxLineBytes + 1024) }));
  writeFile(file, `${huge}\n${JSON.stringify(claudeAssistant('msg_OK', at(0), 'claude-opus-5-5', { input_tokens: 1, output_tokens: 2 }))}`);

  const usage = scan(home);
  assert.equal(usage.sources[0].oversizedLines, 1);
  assert.equal(usage.totals.tokens.total, 3, 'record after the oversized line (no trailing newline) is counted');

  assert.ok(USAGE_LIMITS.maxJsonlBytesPerFile <= 256 * 1024 * 1024);
  assert.ok(USAGE_LIMITS.maxFilesPerHarness > 0 && USAGE_LIMITS.maxBytesPerHarness > 0 && USAGE_LIMITS.maxDirEntries > 0);

  // Oversized whole-file JSON is skipped and flagged rather than loaded.
  const gem = path.join(home, '.gemini', 'tmp', 'h', 'chats', 'session-big.json');
  writeFile(gem, JSON.stringify({ messages: [{ timestamp: at(0), model: 'gemini-2.5-pro', tokens: { input: 1 } }], pad: 'x'.repeat(USAGE_LIMITS.maxJsonBytesPerFile) }));
  const g = scan(home, { harnessId: 'gemini' });
  assert.equal(g.totals.tokens.total, 0);
  assert.equal(g.sources[0].truncated, true);
});

test('#299: scan is strictly read-only, makes zero network calls, and never opens credential files', (t) => {
  const home = makeHome(t);

  const opened = [];
  const realOpen = fs.openSync;
  t.mock.method(fs, 'openSync', (p, flags, ...rest) => {
    opened.push({ path: String(p), flags });
    return realOpen.call(fs, p, flags, ...rest);
  });
  const forbidden = [];
  const deny = (name) => () => {
    forbidden.push(name);
    throw new Error(`forbidden call: ${name}`);
  };
  for (const name of ['readFileSync', 'writeFileSync', 'appendFileSync', 'mkdirSync', 'rmSync', 'unlinkSync', 'renameSync', 'writeSync', 'copyFileSync', 'symlinkSync', 'chmodSync', 'utimesSync']) {
    t.mock.method(fs, name, deny(`fs.${name}`));
  }
  t.mock.method(http, 'request', deny('http.request'));
  t.mock.method(http, 'get', deny('http.get'));
  t.mock.method(https, 'request', deny('https.request'));
  t.mock.method(https, 'get', deny('https.get'));
  t.mock.method(net, 'connect', deny('net.connect'));
  t.mock.method(net, 'createConnection', deny('net.createConnection'));
  t.mock.method(net.Socket.prototype, 'connect', deny('net.Socket.connect'));
  if (typeof globalThis.fetch === 'function') t.mock.method(globalThis, 'fetch', deny('fetch'));

  const usage = scan(home);
  t.mock.restoreAll();

  assert.deepEqual(forbidden, []);
  assert.ok(usage.totals.tokens.total > 0);
  assert.ok(opened.length > 0);

  const writeBits = fs.constants.O_WRONLY | fs.constants.O_RDWR | fs.constants.O_CREAT | fs.constants.O_TRUNC | fs.constants.O_APPEND;
  const roots = [
    path.join(home, '.claude', 'projects'),
    path.join(home, '.codex', 'sessions'),
    path.join(home, '.gemini', 'tmp'),
    path.join(home, '.local', 'share', 'opencode', 'storage', 'message'),
  ];
  for (const o of opened) {
    assert.equal(typeof o.flags, 'number');
    assert.equal(o.flags & writeBits, 0, `opened read-only: ${o.path}`);
    assert.ok(roots.some((r) => o.path.startsWith(r + path.sep)), `opened only inside a session store: ${o.path}`);
    assert.doesNotMatch(path.basename(o.path), /credential|auth|oauth|token|secret|\.env/i);
  }
  assert.ok(!opened.some((o) => o.path.includes('hermes') || o.path.includes('antigravity')));

  // Static guard: the module imports nothing capable of network or subprocess I/O.
  const src = fs.readFileSync(path.join(REPO_ROOT, 'src', 'session-usage.js'), 'utf8');
  const imports = [...src.matchAll(/^import\s.*?from\s+'([^']+)'/gm)].map((m) => m[1]).sort();
  assert.deepEqual(imports, ['node:fs', 'node:os', 'node:path']);
  assert.doesNotMatch(src, /\bfetch\s*\(|import\s*\(|require\s*\(|child_process|writeFile|appendFile/);
});

test('#299: output never contains prompt/response bodies, credentials, or raw control characters', (t) => {
  const home = makeHome(t);
  const json = JSON.stringify(scan(home, { days: 90 }));
  assert.ok(!json.includes(SECRET_PROMPT));
  assert.ok(!json.includes(SECRET_TOKEN));
  assert.ok(!json.includes('\\u001b'));
  assert.ok(!json.includes(home), 'no absolute local paths in the summary');

  assert.equal(sanitizeModelId('claude-opus-5-5'), 'claude-opus-5-5');
  assert.equal(sanitizeModelId('anthropic/claude-haiku-4-5'), 'anthropic/claude-haiku-4-5');
  assert.equal(sanitizeModelId('us.anthropic.claude-opus-4-6-v1:0'), 'us.anthropic.claude-opus-4-6-v1:0');
  assert.equal(sanitizeModelId('claude-fable-5-2[1m]'), 'claude-fable-5-2[1m]');
  for (const bad of ['has space', 'esc\u001b[31m', 'x'.repeat(81), '', '  ', null, 42, {}, 'new\nline', '-leading', '$(cmd)', '<synthetic>']) {
    assert.equal(sanitizeModelId(bad), 'unknown');
  }
});

// ── CLI ──────────────────────────────────────────────────────────────────────

function runHm(args, home, extraEnv = {}) {
  const env = {
    ...process.env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    XDG_CONFIG_HOME: path.join(home, '.config'),
    XDG_DATA_HOME: path.join(home, '.local', 'share'),
    XDG_CACHE_HOME: path.join(home, '.cache'),
    HM_CONFIG_DIR: path.join(home, '.hm-config'),
    CODEX_HOME: path.join(home, '.codex'),
    TERM: 'xterm-256color',
    COLUMNS: '100',
    ...extraEnv,
  };
  delete env.FORCE_COLOR;
  return spawnSync(process.execPath, [BIN_PATH, ...args], {
    cwd: home,
    env,
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
    timeout: 30_000,
  });
}

/** CLI fixtures are dated relative to the real clock (local noon today keeps them in today's bucket). */
function makeCliHome(t) {
  const d = new Date();
  return makeHome(t, new Date(d.getFullYear(), d.getMonth(), d.getDate(), 12, 0, 0));
}

test('#299 CLI: `hm usage --json` and `hm sessions --usage --json` emit the same estimated summary', (t) => {
  const home = makeCliHome(t);
  const a = runHm(['usage', '--json'], home);
  assert.equal(a.status, 0, a.stderr);
  const usage = JSON.parse(a.stdout);
  assert.equal(usage.estimated, true);
  assert.equal(usage.daily.length, 7);
  assert.equal(usage.weekly.length, 4);
  assert.deepEqual(usage.totals.harnesses.map((h) => h.harnessId).sort(), ['claude', 'codex', 'gemini', 'opencode']);
  assert.equal(usage.totals.harnesses.find((h) => h.harnessId === 'codex').tokens.total, 3300);
  assert.equal(usage.totals.cost.estimated, true);
  assert.ok(usage.totals.cost.unpricedTokens > 0);
  assert.ok(!a.stdout.includes(SECRET_PROMPT) && !a.stdout.includes(SECRET_TOKEN));

  const b = runHm(['sessions', '--usage', '--json'], home);
  assert.equal(b.status, 0, b.stderr);
  assert.deepEqual(JSON.parse(b.stdout).totals, usage.totals);

  const days = runHm(['usage', '--days', '2', '--json'], home);
  assert.equal(days.status, 0, days.stderr);
  assert.equal(JSON.parse(days.stdout).daily.length, 2);
  assert.equal(JSON.parse(runHm(['sessions', '--usage', '--days=3', '--json'], home).stdout).daily.length, 3);

  const filtered = JSON.parse(runHm(['usage', 'claude', '--json'], home).stdout);
  assert.deepEqual(filtered.sources.map((s) => s.harnessId), ['claude']);

  // Plain `hm sessions --json` keeps its existing array contract.
  const plain = runHm(['sessions', '--json'], home);
  assert.equal(plain.status, 0, plain.stderr);
  assert.ok(Array.isArray(JSON.parse(plain.stdout)));
});

test('#299 CLI: text output labels estimates and honors --no-color and --ascii', (t) => {
  const home = makeCliHome(t);
  const res = runHm(['usage', '--no-color', '--ascii'], home);
  assert.equal(res.status, 0, res.stderr);
  const out = res.stdout;
  assert.doesNotMatch(out, /\u001b/, 'no ANSI escapes with --no-color');
  assert.match(out, /^[\x00-\x7F]*$/, 'pure ASCII with --ascii');
  assert.match(out, /Local Usage Summary \(estimated costs/);
  assert.match(out, /Daily - last 7 days/);
  assert.match(out, /Weekly - last 4 weeks/);
  assert.match(out, /EST\. COST/);
  assert.match(out, /Claude Code\s+104\s+206\s+1\.0K\s+50\s+1\.4K\s+~\$0\.0049/);
  assert.match(out, /OpenCode .*~\$0\.01\+/, 'partial (unpriced) totals are marked');
  assert.match(out, /mystery-model-9\s+105 tokens\s+unpriced/);
  assert.match(out, /Estimated: costs use a static list-price table/);
  assert.match(out, /Unpriced models .*mystery-model-9/);
  assert.match(out, /No token metadata in local logs for: Antigravity CLI, Hermes Agent\./);
  assert.match(out, /no network requests or credential reads/);
  assert.ok(!out.includes(SECRET_PROMPT) && !out.includes(SECRET_TOKEN));
  for (const line of out.split('\n')) assert.ok(line.length <= 100, `line fits 100 columns: ${line}`);

  const noColorEnv = runHm(['sessions', '--usage'], home, { NO_COLOR: '1' });
  assert.equal(noColorEnv.status, 0, noColorEnv.stderr);
  assert.doesNotMatch(noColorEnv.stdout, /\u001b/);

  const emptyHome = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-cli-empty-'));
  t.after(() => fs.rmSync(emptyHome, { recursive: true, force: true }));
  const empty = runHm(['usage', '--no-color'], emptyHome);
  assert.equal(empty.status, 0, empty.stderr);
  assert.match(empty.stdout, /No local token usage found/);
  assert.equal(JSON.parse(runHm(['usage', '--json'], emptyHome).stdout).totals.tokens.total, 0);
});

test('#299 CLI: invalid usage arguments exit 2 with guidance', (t) => {
  const home = makeCliHome(t);
  for (const args of [
    ['usage', '--days', '0'],
    ['usage', '--days', '91'],
    ['usage', '--days', 'abc'],
    ['usage', '--days'],
    ['usage', '--days='],
    ['sessions', '--usage', '--days', '1.5'],
    ['usage', 'not-a-harness'],
    ['usage', '--bogus-flag'],
  ]) {
    const res = runHm(args, home, { NO_COLOR: '1' });
    assert.equal(res.status, 2, `${args.join(' ')} -> ${res.status}\n${res.stdout}${res.stderr}`);
    assert.ok(!res.stdout.includes(SECRET_PROMPT) && !res.stderr.includes(SECRET_PROMPT));
  }
  assert.match(runHm(['usage', '--days', '0'], home, { NO_COLOR: '1' }).stderr, /Invalid `--days` value "0"/);
});

test('#299: `usage` is registered in COMMAND_SPECS, the dispatcher, help, and the man page', (t) => {
  const usageSpec = COMMAND_SPECS.find((s) => s.name === 'usage');
  assert.ok(usageSpec);
  assert.deepEqual(usageSpec.allowedFlags, ['--days', '--json']);
  const sessionsSpec = COMMAND_SPECS.find((s) => s.name === 'sessions');
  assert.ok(sessionsSpec.allowedFlags.includes('--usage') && sessionsSpec.allowedFlags.includes('--days'));

  const dispatch = fs.readFileSync(path.join(REPO_ROOT, 'src', 'cli', 'dispatch.js'), 'utf8');
  assert.ok(dispatch.includes("case 'usage':"));
  assert.match(dispatch, /case 'usage':.*loadEcosystem\(\)\)\.cmdUsage\(ctx\)/);

  const man = fs.readFileSync(path.join(REPO_ROOT, 'man', 'hm.1'), 'utf8');
  assert.match(man, /hm usage \[id\] \[\\-\\-days <N>\] \[\\-\\-json\]/);
  assert.match(man, /hm sessions \[id\] \[\\-\\-usage/);

  const typecheck = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'jsconfig.typecheck.json'), 'utf8'));
  assert.ok(typecheck.include.includes('src/session-usage.js'));

  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-usage-299-help-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const help = runHm(['help', 'usage'], home, { NO_COLOR: '1' });
  assert.equal(help.status, 0, help.stderr);
  assert.match(help.stdout, /hm usage \[id\] \[--days <N>\] \[--json\]/);
  assert.match(runHm(['--help'], home, { NO_COLOR: '1' }).stdout, /hm usage \[id\]/);
});
