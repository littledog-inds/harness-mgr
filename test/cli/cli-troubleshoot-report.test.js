import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';

import { cmdTroubleshootReport } from '../../src/cli/troubleshoot-report.js';
import { runBugReportCli } from '../../src/cli/bug-report.js';
import {
  HM_TROUBLESHOOT_SESSION_DIR_ENV,
  HM_TROUBLESHOOT_SESSION_TOKEN_ENV,
  TROUBLESHOOT_SESSION_TTL_MS,
  createTroubleshootSession,
  drainTroubleshootOutbox,
} from '../../src/troubleshoot-session.js';

function makeTempDir(prefix = 'hm-cli-tr-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function streamFromText(text) {
  return Readable.from([text]);
}

test('#1026: hm troubleshoot-report enqueues redacted bug, fix, and recheck events using shared schema & redaction', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const cacheDir = path.join(root, 'cache');
  const cacheEnv = { HM_CACHE_DIR: cacheDir };
  const session = createTroubleshootSession({
    cacheDir,
    trigger: 'doctor-item',
    item: { key: 'k1', kind: 'mcp-quoting', ruleId: 'mcp-quoting', harness: { id: 'codex' }, severity: 'warn', title: 'Bad quoting' },
  });
  const secret = `${'ghp'}_${'e'.repeat(36)}`;
  const outputs = [];

  // 1. bug via --json-stdin and --session
  const bugRes = await cmdTroubleshootReport(
    {
      flags: new Set(['--json-stdin', '--session', '--json']),
      positional: ['bug'],
      cliSessionFile: session.sessionDir,
      jsonMode: true,
    },
    {
      stdin: streamFromText(JSON.stringify({ title: `MCP quote failure ${secret}`, summary: `Saw ${secret} in stderr` })),
      env: {},
      writeOut: (s) => outputs.push(s),
    }
  );
  assert.equal(bugRes.ok, true);
  assert.equal(bugRes.type, 'bug-draft');
  assert.equal(bugRes.reviewRequired, true);

  // 2. fix via --json-stdin discovered from cwd
  const fixRes = await cmdTroubleshootReport(
    {
      flags: new Set(['--json-stdin']),
      positional: ['fix'],
      jsonMode: false,
    },
    {
      stdin: streamFromText(JSON.stringify({ summary: 'Escaped Windows backslash in TOML', stepsTaken: ['Edited config.toml'] })),
      cwd: session.sessionDir,
      env: cacheEnv,
      writeOut: (s) => outputs.push(s),
    }
  );
  assert.equal(fixRes.ok, true);
  assert.equal(fixRes.type, 'fix-report');

  // 3. recheck without stdin
  const recheckRes = await cmdTroubleshootReport(
    {
      flags: new Set(['--session']),
      positional: ['recheck'],
      cliSessionFile: session.sessionDir,
      jsonMode: false,
    },
    { env: {}, writeOut: (s) => outputs.push(s) }
  );
  assert.equal(recheckRes.ok, true);
  assert.equal(recheckRes.type, 'recheck');

  const drained = drainTroubleshootOutbox(session.sessionDir);
  assert.equal(drained.ok, true);
  assert.deepEqual(drained.events.map((e) => e.type), ['bug-draft', 'fix-report', 'recheck']);
  assert.equal(drained.events[0].ruleId, 'mcp-quoting');
  assert.equal(drained.events[0].harness, 'codex');
  assert.ok(!JSON.stringify(drained.events).includes(secret));
});

test('#1026: hm troubleshoot-report rejects invalid actions, missing sessions, malformed JSON, and missing fields with exitCode 2', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({ baseDir: path.join(root, 'sessions'), trigger: 'text-modal', lines: ['err'] });

  await assert.rejects(
    () => cmdTroubleshootReport({ flags: new Set(), positional: ['invalid'] }, { cwd: session.sessionDir, env: {} }),
    (err) => err.exitCode === 2 && err.code === 'INVALID_ARGUMENT'
  );

  await assert.rejects(
    () => cmdTroubleshootReport({ flags: new Set(), positional: ['recheck'] }, { cwd: root, env: {} }),
    (err) => err.exitCode === 2 && err.code === 'NO_ACTIVE_TROUBLESHOOT_SESSION'
  );

  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { flags: new Set(['--json-stdin', '--session']), positional: ['bug'], cliSessionFile: session.sessionDir },
        { stdin: streamFromText('opaque_secret_not_json_xyz'), env: {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_JSON_INPUT' && !String(err.message).includes('opaque_secret_not_json_xyz')
  );

  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { flags: new Set(['--json-stdin', '--session']), positional: ['bug'], cliSessionFile: session.sessionDir },
        { stdin: streamFromText('{"title":"ok"}'), env: {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_PAYLOAD'
  );
});

test('#1026: hm bug-report / hm doctor --bug-report hard-blocks --gh and --open inside active troubleshooting sessions', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({ baseDir: path.join(root, 'sessions'), trigger: 'doctor-item', lines: ['err'] });

  for (const flag of ['--gh', '--open']) {
    await assert.rejects(
      () =>
        runBugReportCli(
          { flags: new Set([flag, '--no-diagnostics']), jsonMode: false, noInput: true, appVersion: '2.16.0' },
          { sessionCwd: session.sessionDir, env: {} }
        ),
      (err) =>
        err.exitCode === 2 &&
        err.code === 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED' &&
        /hm_session_draft_bug/.test(err.hint || '') &&
        /hm troubleshoot-report bug --json-stdin/.test(err.hint || '')
    );
  }

  // Subdirectory inside the scratch session must also block direct submission
  const subDir = path.join(session.sessionDir, 'work', 'nested');
  fs.mkdirSync(subDir, { recursive: true });
  await assert.rejects(
    () =>
      runBugReportCli(
        { flags: new Set(['--gh', '--no-diagnostics']), jsonMode: false, noInput: true, appVersion: '2.16.0' },
        { sessionCwd: subDir, env: {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED'
  );

  // JSON mode reports structured block with exitCode 2
  const savedExit = process.exitCode;
  const origLog = console.log;
  const captured = [];
  console.log = (line) => captured.push(line);
  try {
    process.exitCode = undefined;
    await runBugReportCli(
      { flags: new Set(['--gh', '--json', '--no-diagnostics']), jsonMode: true, noInput: true, appVersion: '2.16.0' },
      { env: { [HM_TROUBLESHOOT_SESSION_DIR_ENV]: session.sessionDir } }
    );
    assert.equal(process.exitCode, 2);
    const parsed = JSON.parse(captured.join('\n'));
    assert.equal(parsed.ok, false);
    assert.equal(parsed.blocked, true);
    assert.equal(parsed.code, 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED');
  } finally {
    console.log = origLog;
    process.exitCode = savedExit;
  }
});

test('#1026 R3: anti-bypass guard stays fail-closed on stale env, tampered token, or expired/corrupted sandbox', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'troubleshoot-sessions'),
    now: Date.now() - TROUBLESHOOT_SESSION_TTL_MS - 60_000,
    trigger: 'doctor-item',
    lines: ['err'],
  });

  // 1. Stale/nonexistent HM_TROUBLESHOOT_SESSION_DIR env still blocks --gh
  await assert.rejects(
    () =>
      runBugReportCli(
        { flags: new Set(['--gh', '--no-diagnostics']), jsonMode: false, noInput: true, appVersion: '2.16.0' },
        { sessionCwd: root, env: { [HM_TROUBLESHOOT_SESSION_DIR_ENV]: path.join(root, 'stale-session') } }
      ),
    (err) => err.exitCode === 2 && err.code === 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED'
  );

  // 2. Mismatched/tampered HM_TROUBLESHOOT_SESSION_TOKEN inside valid workspace still blocks --open
  await assert.rejects(
    () =>
      runBugReportCli(
        { flags: new Set(['--open', '--no-diagnostics']), jsonMode: false, noInput: true, appVersion: '2.16.0' },
        {
          sessionCwd: session.sessionDir,
          env: { [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: '0'.repeat(48) },
        }
      ),
    (err) => err.exitCode === 2 && err.code === 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED'
  );

  // 3. Expired session dir (no env vars) still blocks --gh
  await assert.rejects(
    () =>
      runBugReportCli(
        { flags: new Set(['--gh', '--no-diagnostics']), jsonMode: false, noInput: true, appVersion: '2.16.0' },
        { sessionCwd: session.sessionDir, env: {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED'
  );

  // 4. Deleted session.meta.json inside troubleshoot-sessions/<24-hex> still blocks --gh
  fs.unlinkSync(session.metaPath);
  await assert.rejects(
    () =>
      runBugReportCli(
        { flags: new Set(['--gh', '--no-diagnostics']), jsonMode: false, noInput: true, appVersion: '2.16.0' },
        { sessionCwd: session.sessionDir, env: {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'TROUBLESHOOT_SESSION_DIRECT_SUBMIT_BLOCKED'
  );
});

test('#1026 review fixes: CLI rejects unsupported cwd override and does not inherit primaryHarness for explicit kind/ruleId', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    item: { key: 'cfg:claude', kind: 'config-syntax', ruleId: 'config-syntax', severity: 'error', harness: { id: 'claude' }, title: 'Claude cfg' },
  });

  // 1. Passing "cwd" in JSON stdin must fail with INVALID_ARGUMENT rather than silently checking another dir
  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { positional: ['fix'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir, jsonMode: true },
        { stdin: Readable.from([JSON.stringify({ summary: 'Fixed elsewhere', cwd: '/tmp/other-repo' })]), writeOut: () => {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_ARGUMENT'
  );

  // 2. Explicit kind / ruleId must not inherit primaryHarness
  await cmdTroubleshootReport(
    { positional: ['recheck'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir, jsonMode: true },
    { stdin: Readable.from([JSON.stringify({ kind: 'hook-hygiene' })]), writeOut: () => {} }
  );
  await cmdTroubleshootReport(
    { positional: ['fix'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir, jsonMode: true },
    { stdin: Readable.from([JSON.stringify({ ruleId: 'hook-hygiene', summary: 'Fixed sibling hook' })]), writeOut: () => {} }
  );
  const drained = drainTroubleshootOutbox(session.sessionDir);
  assert.equal(drained.events.length, 2);
  assert.equal(drained.events[0].kind, 'hook-hygiene');
  assert.equal(drained.events[0].harness, null, 'recheck with explicit kind must not inherit primaryHarness');
  assert.equal(drained.events[1].ruleId, 'hook-hygiene');
  assert.equal(drained.events[1].harness, null, 'fix with explicit ruleId must not inherit primaryHarness');
});

test('#1026 PR #1032 review fixes: CLI honors AbortSignal on open stdin and enforces shared MCP input schema', async (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    item: { key: 'cfg:claude', kind: 'config-syntax', ruleId: 'config-syntax', severity: 'error', harness: { id: 'claude' }, title: 'Claude cfg' },
  });

  // 1. Aborting ctx.signal while stdin is still open rejects promptly with AbortError and never enqueues
  const openStdin = new Readable({ read() {} });
  const ctrl = new AbortController();
  const pending = cmdTroubleshootReport(
    { positional: ['bug'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir, signal: ctrl.signal },
    { stdin: openStdin, env: {}, writeOut: () => {} }
  );
  ctrl.abort();
  await assert.rejects(() => pending, (err) => err?.name === 'AbortError');
  openStdin.push(JSON.stringify({ title: 'Late title', summary: 'Late summary' }));
  openStdin.push(null);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(drainTroubleshootOutbox(session.sessionDir).events.length, 0, 'Aborted stdin read must never enqueue');

  // 2. Shared MCP schema validation rejects wrong types (e.g. string reproSteps), oversized arrays, and unknown keys
  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { positional: ['bug'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir },
        { stdin: streamFromText(JSON.stringify({ title: 'Valid bug', summary: 'Valid summary', reproSteps: 'not-an-array' })), env: {}, writeOut: () => {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_PAYLOAD'
  );
  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { positional: ['bug'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir },
        { stdin: streamFromText(JSON.stringify({ title: 'Valid bug', summary: 'Valid summary', unknownKey: true })), env: {}, writeOut: () => {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_PAYLOAD'
  );
  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { positional: ['fix'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir },
        { stdin: streamFromText(JSON.stringify({ summary: 'Valid fix', stepsTaken: Array.from({ length: 21 }, (_, i) => `s${i}`) })), env: {}, writeOut: () => {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_PAYLOAD'
  );

  // 3. Premature stdin close without end rejects with STDIN_CLOSED instead of enqueueing partial input,
  //    and already-ended stdin fails cleanly as empty JSON rather than hanging
  const prematureStdin = new Readable({ read() {} });
  const prematureP = cmdTroubleshootReport(
    { positional: ['bug'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir },
    { stdin: prematureStdin, env: {}, writeOut: () => {} }
  );
  prematureStdin.push(JSON.stringify({ title: 'Partial', summary: 'Should not enqueue' }));
  prematureStdin.destroy();
  await assert.rejects(() => prematureP, (err) => err.exitCode === 2 && err.code === 'STDIN_CLOSED');
  assert.equal(drainTroubleshootOutbox(session.sessionDir).events.length, 0);

  const endedStdin = Readable.from([]);
  for await (const _ of endedStdin) {
    // Drain stream so readableEnded is true before cmdTroubleshootReport attaches listeners.
  }
  await assert.rejects(
    () =>
      cmdTroubleshootReport(
        { positional: ['bug'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir },
        { stdin: endedStdin, env: {}, writeOut: () => {} }
      ),
    (err) => err.exitCode === 2 && err.code === 'INVALID_JSON_INPUT'
  );

  // 4. Explicitly paused Readable stream resumes and parses cleanly instead of hanging
  const pausedStdin = Readable.from([JSON.stringify({ title: 'Paused stream bug', summary: 'Still read cleanly' })]).pause();
  const pausedRes = await cmdTroubleshootReport(
    { positional: ['bug'], flags: new Set(['--json-stdin']), cliSessionFile: session.sessionDir, jsonMode: true },
    { stdin: pausedStdin, env: {}, writeOut: () => {} }
  );
  assert.equal(pausedRes.ok, true);
});
