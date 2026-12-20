import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { isPathInsideDir, realpathSafe, writeFileAtomic } from '../../src/fs-safe.js';

import {
  HM_TROUBLESHOOT_SESSION_ACTIVE_ENV,
  HM_TROUBLESHOOT_SESSION_DIR_ENV,
  HM_TROUBLESHOOT_SESSION_TOKEN_ENV,
  TROUBLESHOOT_CONTEXT_SCHEMA,
  TROUBLESHOOT_MAX_MODAL_LINES,
  TROUBLESHOOT_MCP_SERVER_NAME,
  TROUBLESHOOT_META_SCHEMA,
  TROUBLESHOOT_OUTBOX_MAX_PENDING,
  TROUBLESHOOT_SESSION_TTL_MS,
  ackTroubleshootOutboxFile,
  appendFieldFixRecord,
  collectSiblingDoctorFindings,
  createTroubleshootSession,
  detectTroubleshootSessionGuard,
  discoverTroubleshootSession,
  drainTroubleshootOutbox,
  enqueueTroubleshootOutboxEvent,
  inferDoctorTriggerScope,
  pruneExpiredTroubleshootSessions,
  readFieldFixRecords,
  readRegularFileFdSafe,
  readTroubleshootSessionContext,
  verifyTroubleshootSession,
} from '../../src/troubleshoot-session.js';

function makeTempDir(prefix = 'hm-ts-session-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('#1026: createTroubleshootSession creates 0700/0600 isolated workspace with AGENTS.md/CLAUDE.md <= 70 lines, redacted context + siblings, and mcp-config.json', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const cacheDir = path.join(root, 'cache');
  const fakeHome = path.join(root, 'home', 'alice');
  const secret = ['sk', 'ant', 'api03', 'a'.repeat(28)].join('-');

  const primaryItem = {
    key: 'config-syntax:claude:1',
    kind: 'config-syntax',
    ruleId: 'config-syntax',
    severity: 'error',
    fixTier: 'manual-guided',
    harness: { id: 'claude', name: 'Claude Code' },
    title: `Invalid JSON near ${secret}`,
    subtitle: `${fakeHome}/.claude/settings.json`,
    detail: `Bearer ${secret}`,
    path: `${fakeHome}/.claude/settings.json`,
    line: 12,
    column: 4,
  };
  const allItems = [
    primaryItem,
    {
      key: 'config-syntax:codex:2',
      kind: 'config-syntax',
      ruleId: 'config-syntax',
      severity: 'warn',
      harness: { id: 'codex', name: 'Codex' },
      title: 'Sibling rule finding',
      path: `${fakeHome}/.codex/config.toml`,
    },
    {
      key: 'mcp-quoting:claude:3',
      kind: 'mcp-quoting',
      ruleId: 'mcp-quoting',
      severity: 'warn',
      harness: { id: 'claude', name: 'Claude Code' },
      title: 'Sibling harness finding',
    },
    {
      key: 'unrelated:gemini:4',
      kind: 'unrelated-kind',
      ruleId: 'unrelated-kind',
      severity: 'info',
      harness: { id: 'gemini', name: 'Gemini CLI' },
      title: 'Unrelated finding',
    },
  ];

  const siblings = collectSiblingDoctorFindings(primaryItem, allItems);
  assert.equal(siblings.length, 2, 'Should include same-ruleId and same-harness siblings only');

  const session = createTroubleshootSession({
    cacheDir,
    homeDir: fakeHome,
    trigger: 'doctor-item',
    triggerScope: 'workspace',
    originCwd: path.join(root, 'secret-repo-name'),
    allowWrite: true,
    item: primaryItem,
    allDoctorItems: allItems,
    appVersion: '2.16.0',
  });

  assert.match(session.sessionId, /^[0-9a-f]{24}$/);
  assert.ok(session.sessionDir.includes('troubleshoot-sessions'));

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(session.sessionDir).mode & 0o777, 0o700);
    assert.equal(fs.statSync(session.outboxDir).mode & 0o777, 0o700);
    for (const f of ['AGENTS.md', 'CLAUDE.md', 'context.json', 'context.md', 'mcp-config.json', 'session.meta.json']) {
      assert.equal(fs.statSync(path.join(session.sessionDir, f)).mode & 0o777, 0o600, `${f} must be 0600`);
    }
  }

  const agentsMd = fs.readFileSync(path.join(session.sessionDir, 'AGENTS.md'), 'utf8');
  const claudeMd = fs.readFileSync(path.join(session.sessionDir, 'CLAUDE.md'), 'utf8');
  assert.equal(agentsMd, claudeMd);
  assert.ok(agentsMd.split('\n').length <= 70, `AGENTS.md must be <= 70 lines, got ${agentsMd.split('\n').length}`);
  assert.match(agentsMd, /hm_session_draft_bug/);
  assert.match(agentsMd, /hm troubleshoot-report/);

  const ctxJsonRaw = fs.readFileSync(session.contextPath, 'utf8');
  const ctxMd = fs.readFileSync(session.contextMdPath, 'utf8');
  assert.ok(!ctxJsonRaw.includes(secret), 'context.json must redact raw secrets');
  assert.ok(!ctxMd.includes(secret), 'context.md must redact raw secrets');
  assert.ok(!ctxJsonRaw.includes(session.token), 'context.json must never contain session token');
  assert.ok(!ctxMd.includes('secret-repo-name'), 'context.md must never contain originCwd');
  assert.ok(!ctxJsonRaw.includes('secret-repo-name'), 'context.json must never contain originCwd');

  const ctxObj = JSON.parse(ctxJsonRaw);
  assert.equal(ctxObj.schema, TROUBLESHOOT_CONTEXT_SCHEMA);
  assert.equal(ctxObj.siblings.length, 2);
  assert.match(ctxMd, /Sibling Findings \(2\)/);

  const mcpCfg = JSON.parse(fs.readFileSync(session.mcpConfigPath, 'utf8'));
  const srv = mcpCfg.mcpServers[TROUBLESHOOT_MCP_SERVER_NAME];
  assert.ok(srv, 'mcp-config.json must register hm_troubleshoot');
  assert.ok(srv.args.includes('--session') && srv.args.includes(session.sessionDir));
  assert.ok(srv.args.includes('--allow-write'));

  const meta = JSON.parse(fs.readFileSync(session.metaPath, 'utf8'));
  assert.equal(meta.schema, TROUBLESHOOT_META_SCHEMA);
  assert.equal(meta.originCwd, path.resolve(path.join(root, 'secret-repo-name')));
  assert.equal(meta.token, session.token);

  const readCtx = readTroubleshootSessionContext(session.sessionDir, { token: session.token });
  assert.equal(readCtx.ok, true);
  assert.equal(readCtx.context.siblings.length, 2);
});

test('#1026: createTroubleshootSession falls back to tmpdir when primary cache root is unwritable and caps modal output to 400 lines', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const blockingFile = path.join(root, 'blocked-cache');
  fs.writeFileSync(blockingFile, 'not a dir', 'utf8');
  const fallbackTmp = path.join(root, 'fallback-tmp');
  fs.mkdirSync(fallbackTmp, { recursive: true });

  const fakePat = `${'ghp'}_${'a'.repeat(36)}`;
  const manyLines = Array.from({ length: 520 }, (_, i) => `line-${i + 1}: token=${fakePat}`);
  const session = createTroubleshootSession({
    cacheDir: blockingFile,
    tmpDir: fallbackTmp,
    trigger: 'run-modal',
    title: 'Update failed',
    lines: manyLines,
    allowWrite: false,
  });

  assert.ok(isPathInsideDir(session.sessionDir, realpathSafe(fallbackTmp) || fallbackTmp));
  if (process.platform !== 'win32' && typeof process.getuid === 'function') {
    assert.ok(session.sessionDir.includes(`hm-troubleshoot-${process.getuid()}`), 'POSIX tmpdir fallback must be per-user');
  }
  const ctx = JSON.parse(fs.readFileSync(session.contextPath, 'utf8'));
  assert.equal(ctx.primary.lines.length, TROUBLESHOOT_MAX_MODAL_LINES);
  assert.ok(ctx.primary.lines[0].startsWith('line-121:'));
  assert.ok(!JSON.stringify(ctx).includes(fakePat));
  const mcpCfg = JSON.parse(fs.readFileSync(session.mcpConfigPath, 'utf8'));
  assert.ok(!mcpCfg.mcpServers[TROUBLESHOOT_MCP_SERVER_NAME].args.includes('--allow-write'));
});

test('#1026: session verification rejects traversal, symlinks, expired TTL, wrong token, and prunes expired dirs safely', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const baseDir = path.join(root, 'sessions');
  const now = 1_700_000_000_000;

  const fresh = createTroubleshootSession({ baseDir, now, trigger: 'text-modal', lines: ['ok'] });
  const expired = createTroubleshootSession({
    baseDir,
    now: now - TROUBLESHOOT_SESSION_TTL_MS - 5000,
    trigger: 'text-modal',
    lines: ['old'],
  });

  assert.equal(verifyTroubleshootSession(`${fresh.sessionDir}/../${fresh.sessionId}`, { now }).ok, false);
  assert.equal(verifyTroubleshootSession(fresh.sessionDir, { now, token: '0'.repeat(48) }).code, 'TOKEN_MISMATCH');
  assert.equal(verifyTroubleshootSession(expired.sessionDir, { now }).code, 'SESSION_EXPIRED');

  // Discovery from cwd works inside trusted hm session root (mux split) and rejects untrusted repo dirs & wrong token
  const byCwd = discoverTroubleshootSession({ cwd: fresh.sessionDir, env: {}, allowedRoots: [baseDir], now });
  assert.equal(byCwd.active, true);
  assert.equal(byCwd.source, 'cwd');
  const untrustedCwd = discoverTroubleshootSession({ cwd: fresh.sessionDir, env: {}, now });
  assert.equal(untrustedCwd.active, false, 'Untrusted directory outside hm session roots must be rejected');
  assert.equal(untrustedCwd.code, 'UNTRUSTED_SESSION_ROOT');
  const badEnv = discoverTroubleshootSession({
    cwd: fresh.sessionDir,
    env: { [HM_TROUBLESHOOT_SESSION_DIR_ENV]: fresh.sessionDir, [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: 'f'.repeat(48) },
    allowedRoots: [baseDir],
    now,
  });
  assert.equal(badEnv.active, false);
  assert.equal(badEnv.code, 'TOKEN_MISMATCH');

  if (process.platform !== 'win32') {
    const linkDir = path.join(baseDir, 'abcdef0123456789abcdef01');
    fs.symlinkSync(fresh.sessionDir, linkDir);
    assert.equal(verifyTroubleshootSession(linkDir, { now }).code, 'SYMLINK_REJECTED');

    const pruned = pruneExpiredTroubleshootSessions({ baseDir, now });
    assert.equal(pruned.pruned, 1);
    assert.equal(fs.existsSync(expired.sessionDir), false);
    assert.equal(fs.existsSync(fresh.sessionDir), true);
    assert.equal(fs.lstatSync(linkDir).isSymbolicLink(), true, 'Symlink must never be followed or deleted as real target');
  } else {
    const pruned = pruneExpiredTroubleshootSessions({ baseDir, now });
    assert.equal(pruned.pruned, 1);
    assert.equal(fs.existsSync(expired.sessionDir), false);
  }
});

test('#1026: outbox enqueue/drain handles atomic 0600 delivery, redaction, malformed JSON, symlinks, and pending cap', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({ baseDir: path.join(root, 'sessions'), trigger: 'doctor-item', lines: ['x'] });

  const secret = ['sk', 'proj', 'b'.repeat(28)].join('-');
  const q1 = enqueueTroubleshootOutboxEvent(session.sessionDir, 'bug-draft', {
    title: `Doctor crash with ${secret}`,
    summary: `Failed on token ${secret}`,
    reproSteps: ['Run hm doctor'],
  });
  assert.equal(q1.ok, true);
  assert.ok(!q1.event.title.includes(secret));
  assert.ok(!q1.event.summary.includes(secret));

  // Inject malformed JSON and a symlink into outbox
  writeFileAtomic(path.join(session.outboxDir, '999-bad.json'), '{broken json', { mode: 0o600, mkdir: false });
  if (process.platform !== 'win32') {
    const outside = path.join(root, 'outside.json');
    fs.writeFileSync(outside, '{"schema":"hm-troubleshoot-outbox-v1","type":"recheck"}', 'utf8');
    fs.symlinkSync(outside, path.join(session.outboxDir, '998-link.json'));
  }

  const drained = drainTroubleshootOutbox(session.sessionDir);
  assert.equal(drained.ok, true);
  assert.equal(drained.events.length, 1);
  assert.equal(drained.events[0].type, 'bug-draft');
  assert.ok(drained.rejected.length >= 1, 'Malformed/symlink entries should be reported in rejected');

  // Second drain should return 0 valid events
  const drained2 = drainTroubleshootOutbox(session.sessionDir);
  assert.equal(drained2.ok, true);
  assert.equal(drained2.events.length, 0);

  // Pending cap enforcement
  const cleanSession = createTroubleshootSession({ baseDir: path.join(root, 'cap'), trigger: 'text-modal', lines: ['a'] });
  for (let i = 0; i < TROUBLESHOOT_OUTBOX_MAX_PENDING; i++) {
    const r = enqueueTroubleshootOutboxEvent(cleanSession.sessionDir, 'recheck', { kind: `k${i}` });
    assert.equal(r.ok, true);
  }
  const over = enqueueTroubleshootOutboxEvent(cleanSession.sessionDir, 'recheck', { kind: 'overflow' });
  assert.equal(over.ok, false);
  assert.equal(over.code, 'OUTBOX_FULL');
});

test('#1026: field-fixes.jsonl redacts secrets, enforces entry/byte caps, and rejects symlinks', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const configDir = path.join(root, 'cfg');

  for (let i = 0; i < 6; i++) {
    const res = appendFieldFixRecord(
      {
        sessionId: '0123456789abcdef01234567',
        ruleId: 'config-syntax',
        harness: 'claude',
        summary: `Fixed issue #${i} with Bearer secret_token_${i}_abcdefghijklmno`,
        verifiedStatus: 'resolved',
        remainingCount: 0,
      },
      { configDir, maxEntries: 4 }
    );
    assert.equal(res.ok, true);
  }

  const records = readFieldFixRecords({ configDir });
  assert.equal(records.length, 4, 'Should cap field-fixes.jsonl to maxEntries');
  assert.ok(records[0].summary.includes('#2'));
  assert.ok(!JSON.stringify(records).includes('secret_token_'));

  if (process.platform !== 'win32') {
    const symCfg = path.join(root, 'sym-cfg');
    fs.mkdirSync(symCfg, { recursive: true });
    const target = path.join(root, 'target.jsonl');
    fs.writeFileSync(target, '', 'utf8');
    fs.symlinkSync(target, path.join(symCfg, 'field-fixes.jsonl'));
    const blocked = appendFieldFixRecord({ summary: 'Fix attempt' }, { configDir: symCfg });
    assert.equal(blocked.ok, false);
  }
});

test('#1026 R2: strips unsafe skill names & statusline commands, rejects symlinks under noFollow=0, discovers from subdirs, and preserves oversized field-fixes.jsonl', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));

  // 1. Unsafe skill name + statusline-broken command details omitted in BOTH context.json and context.md
  const session = createTroubleshootSession({
    baseDir: path.join(root, 'sessions'),
    trigger: 'doctor-item',
    item: {
      key: 'statusline-broken:claude',
      kind: 'statusline-broken',
      severity: 'error',
      harness: { id: 'claude' },
      title: 'Statusline broken (claude)',
      detail: 'Missing binary — /usr/local/bin/sl --opaque-pos-cred my_positional_secret_xyz',
    },
    siblingItems: [
      {
        key: 'skill-override:evil$(whoami);rm',
        kind: 'skill-override',
        severity: 'warn',
        harness: { id: 'claude' },
        skill: { name: 'evil$(whoami);rm' },
        title: 'Skill override evil$(whoami);rm',
        detail: 'Run hm skills sync evil$(whoami);rm',
      },
      {
        key: 'statusline-broken:codex',
        kind: 'statusline-broken',
        severity: 'error',
        harness: { id: 'codex' },
        title: 'Statusline broken (codex)',
        detail: 'Not executable — /opt/bin/statusline positional_secret_abc',
      },
    ],
  });
  const ctxJsonRaw = fs.readFileSync(session.contextPath, 'utf8');
  const ctxMd = fs.readFileSync(session.contextMdPath, 'utf8');
  assert.ok(!ctxJsonRaw.includes('my_positional_secret_xyz'));
  assert.ok(!ctxMd.includes('my_positional_secret_xyz'));
  assert.ok(!ctxJsonRaw.includes('positional_secret_abc'));
  assert.ok(!ctxMd.includes('positional_secret_abc'));
  assert.ok(!ctxJsonRaw.includes('evil$(whoami)'));
  assert.ok(!ctxMd.includes('evil$(whoami)'));

  // 2. Subdirectory inside session still discovers session via cwd ancestor walk within trusted root
  const subDir = path.join(session.sessionDir, 'nested', 'sub');
  fs.mkdirSync(subDir, { recursive: true });
  const fromSub = discoverTroubleshootSession({ cwd: subDir, env: {}, allowedRoots: [path.join(root, 'sessions')] });
  assert.equal(fromSub.active, true);
  assert.equal(fromSub.sessionDir, session.sessionDir);

  // 3. noFollow: 0 (Windows fallback path) still rejects file symlinks
  if (process.platform !== 'win32') {
    const realFile = path.join(root, 'real.txt');
    const linkFile = path.join(root, 'link.txt');
    fs.writeFileSync(realFile, 'secret', 'utf8');
    fs.symlinkSync(realFile, linkFile);
    const readRes = readRegularFileFdSafe(linkFile, { noFollow: 0 });
    assert.equal(readRes.ok, false);
    assert.equal(readRes.code, 'SYMLINK_REJECTED');
  }

  // 4. Oversized existing field-fixes.jsonl is preserved (returns error instead of overwriting history)
  const bigCfg = path.join(root, 'big-cfg');
  fs.mkdirSync(bigCfg, { recursive: true });
  const logFile = path.join(bigCfg, 'field-fixes.jsonl');
  const existingContent = `${'{"summary":"history"}\n'.repeat(200)}`;
  fs.writeFileSync(logFile, existingContent, 'utf8');
  const appendRes = appendFieldFixRecord({ summary: 'New fix' }, { configDir: bigCfg, maxBytes: 512 });
  assert.equal(appendRes.ok, false);
  assert.equal(appendRes.code, 'FILE_TOO_LARGE');
  assert.equal(fs.readFileSync(logFile, 'utf8'), existingContent);
});

test('#1026 R3: ackTroubleshootOutboxFile binds unlink to the verified file identity and refuses swapped files or symlinked outbox', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));
  const session = createTroubleshootSession({ baseDir: path.join(root, 'sessions'), trigger: 'doctor-item', lines: ['x'] });
  enqueueTroubleshootOutboxEvent(session.sessionDir, 'recheck', { kind: 'path' });

  const drained = drainTroubleshootOutbox(session.sessionDir, { autoAck: false });
  assert.equal(drained.ok, true);
  assert.equal(drained.entries.length, 1);
  const entry = drained.entries[0];

  // Replace file with a different file before ack -> must refuse unlink
  fs.unlinkSync(entry.filePath);
  fs.writeFileSync(entry.filePath, '{"replacement":true,"extra":"padding-to-change-size"}\n', 'utf8');
  const refusedSwap = ackTroubleshootOutboxFile(entry.filePath, {
    sessionDir: entry.sessionDir,
    fileName: entry.fileName,
    expectedStat: entry.stat,
    expectedEventId: entry.eventId,
  });
  assert.equal(refusedSwap, false, 'ack must refuse to unlink a replaced outbox file');
  assert.equal(fs.existsSync(entry.filePath), true);

  // Swap outbox directory for a symlink pointing outside session -> must refuse unlink
  if (process.platform !== 'win32') {
    const outsideDir = path.join(root, 'outside-dir');
    fs.mkdirSync(outsideDir, { recursive: true });
    const victimFile = path.join(outsideDir, entry.fileName);
    fs.writeFileSync(victimFile, 'victim', 'utf8');
    fs.rmSync(session.outboxDir, { recursive: true, force: true });
    fs.symlinkSync(outsideDir, session.outboxDir);
    const refusedSymlink = ackTroubleshootOutboxFile(entry.filePath, {
      sessionDir: entry.sessionDir,
      fileName: entry.fileName,
      expectedStat: entry.stat,
      expectedEventId: entry.eventId,
    });
    assert.equal(refusedSymlink, false, 'ack must refuse to unlink through a swapped symlink outbox');
    assert.equal(fs.existsSync(victimFile), true, 'victim file outside session must remain untouched');
  }

  // Fail-closed guard helper detects stale env, bad token, and expired/corrupted session dirs
  const guardNormal = detectTroubleshootSessionGuard({ cwd: root, env: {} });
  assert.equal(guardNormal.blocked, false);
  assert.equal(detectTroubleshootSessionGuard({ cwd: root, env: { [HM_TROUBLESHOOT_SESSION_DIR_ENV]: '/nonexistent' } }).blocked, true);
  assert.equal(detectTroubleshootSessionGuard({ cwd: root, env: { [HM_TROUBLESHOOT_SESSION_TOKEN_ENV]: 'tampered' } }).blocked, true);
  assert.equal(detectTroubleshootSessionGuard({ cwd: root, env: { [HM_TROUBLESHOOT_SESSION_ACTIVE_ENV]: '1' } }).blocked, true);

  // Deeply nested (20 levels) subdirectory inside scratch workspace still trips the guard without env vars
  const deepParts = Array.from({ length: 20 }, (_, i) => `d${i}`);
  const deepDir = path.join(session.sessionDir, ...deepParts);
  fs.mkdirSync(deepDir, { recursive: true });
  assert.equal(detectTroubleshootSessionGuard({ cwd: deepDir, env: {} }).blocked, true);

  // Conflicting sessionId in manual outbox entry is rejected and never copied unredacted
  const badSess = createTroubleshootSession({ baseDir: path.join(root, 'bad-id'), trigger: 'text-modal', lines: ['a'] });
  writeFileAtomic(
    path.join(badSess.outboxDir, '001-spoof.json'),
    JSON.stringify({ schema: 'hm-troubleshoot-outbox-v1', eventId: '1234567890abcdef', sessionId: 'secret-spoofed-id', type: 'recheck' }),
    { mode: 0o600, mkdir: false }
  );
  const drainedSpoof = drainTroubleshootOutbox(badSess.sessionDir);
  assert.equal(drainedSpoof.events.length, 0);
  assert.equal(drainedSpoof.rejected.length, 1);

  // Wide multi-byte UTF-8 and heavily JSON-escaped quote lines stay <= 512 KiB so readTroubleshootSessionContext succeeds
  const wideLine = '\u4e2d'.repeat(200_000);
  const bigSess = createTroubleshootSession({ baseDir: path.join(root, 'wide'), trigger: 'run-modal', lines: [wideLine] });
  const readBig = readTroubleshootSessionContext(bigSess.sessionDir, { token: bigSess.token });
  assert.equal(readBig.ok, true);
  assert.equal(readBig.context.truncated, true);

  const quoteLine = `a${'"'.repeat(262_140)}b`;
  const quoteSess = createTroubleshootSession({ baseDir: path.join(root, 'wide-quotes'), trigger: 'run-modal', lines: [quoteLine] });
  assert.ok(fs.statSync(quoteSess.contextPath).size <= 512 * 1024, 'context.json must stay <= 512 KiB after JSON escaping');
  const readQuote = readTroubleshootSessionContext(quoteSess.sessionDir, { token: quoteSess.token });
  assert.equal(readQuote.ok, true);
  assert.equal(readQuote.context.truncated, true);

  // Origin workspace path is masked in BOTH context.json and context.md even when findings sit inside originCwd,
  // and trailing whitespace in originCwd is preserved in session.meta.json
  const wsDir = path.join(root, 'client-project ');
  fs.mkdirSync(wsDir, { recursive: true });
  const wsSess = createTroubleshootSession({
    baseDir: path.join(root, 'ws-mask'),
    trigger: 'doctor-item',
    triggerScope: 'workspace',
    originCwd: wsDir,
    item: {
      key: `config-syntax:${wsDir}/CLAUDE.md`,
      kind: 'config-syntax',
      severity: 'error',
      title: `Broken config in ${wsDir}/CLAUDE.md`,
      path: `${wsDir}/CLAUDE.md`,
    },
  });
  const wsMeta = JSON.parse(fs.readFileSync(wsSess.metaPath, 'utf8'));
  assert.equal(wsMeta.originCwd, path.resolve(wsDir), 'Significant trailing whitespace in originCwd must be preserved');
  assert.ok(!fs.readFileSync(wsSess.contextPath, 'utf8').includes('client-project'), 'context.json must mask originCwd');
  assert.ok(!fs.readFileSync(wsSess.contextMdPath, 'utf8').includes('client-project'), 'context.md must mask originCwd');

  // Same-millisecond outbox events drain in exact insertion order via monotonic sequence number
  const seqSess = createTroubleshootSession({ baseDir: path.join(root, 'seq'), trigger: 'text-modal', lines: ['a'] });
  const sameTs = 1_700_000_001_000;
  enqueueTroubleshootOutboxEvent(seqSess.sessionDir, 'bug-draft', { title: 'First same-ms draft', summary: 'Body 1' }, { now: sameTs });
  enqueueTroubleshootOutboxEvent(seqSess.sessionDir, 'bug-draft', { title: 'Second same-ms draft', summary: 'Body 2' }, { now: sameTs });
  const drainedSeq = drainTroubleshootOutbox(seqSess.sessionDir, { now: sameTs });
  assert.deepEqual(drainedSeq.events.map((e) => e.title), ['First same-ms draft', 'Second same-ms draft']);
});

test('#1026 review fixes: home-nested originCwd masking, workspace scope kinds, bounded modal redaction/markdown, and outbox origin masking', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));

  // 1. Origin workspace nested inside homeDir (mirrors Windows runner temp under C:\Users\...) is masked in BOTH JSON & MD
  const fakeHome = path.join(root, 'fake-home');
  const homeNestedWs = path.join(fakeHome, 'client-secret-repo');
  fs.mkdirSync(homeNestedWs, { recursive: true });
  const homeSess = createTroubleshootSession({
    baseDir: path.join(root, 'home-ws-sess'),
    homeDir: fakeHome,
    trigger: 'doctor-item',
    triggerScope: 'workspace',
    originCwd: homeNestedWs,
    item: {
      key: `config-syntax:${homeNestedWs}/CLAUDE.md`,
      kind: 'config-syntax',
      severity: 'error',
      title: `Broken config in ${homeNestedWs}/CLAUDE.md`,
      path: `${homeNestedWs}/CLAUDE.md`,
    },
  });
  assert.ok(!fs.readFileSync(homeSess.contextPath, 'utf8').includes('client-secret-repo'), 'context.json must mask home-nested originCwd');
  assert.ok(!fs.readFileSync(homeSess.contextMdPath, 'utf8').includes('client-secret-repo'), 'context.md must mask home-nested originCwd');

  // 2. Outbox enqueue AND drain revalidation mask originCwd (including non-home origins like /srv/client-private)
  const outboxEvt = enqueueTroubleshootOutboxEvent(homeSess.sessionDir, 'fix-report', {
    summary: `Fixed config inside ${homeNestedWs}/CLAUDE.md`,
    rootCause: `Bad syntax at ${homeNestedWs}`,
    stepsTaken: [`Edited ${homeNestedWs}/CLAUDE.md`],
  }, { homeDir: fakeHome });
  assert.equal(outboxEvt.ok, true);
  assert.ok(!JSON.stringify(outboxEvt.event).includes('client-secret-repo'), 'enqueued outbox event must mask originCwd');
  const drainedHome = drainTroubleshootOutbox(homeSess.sessionDir, { homeDir: fakeHome });
  assert.equal(drainedHome.events.length, 1);
  assert.ok(!JSON.stringify(drainedHome.events[0]).includes('client-secret-repo'), 'drained outbox event must mask originCwd');

  // 3. inferDoctorTriggerScope recognizes always-workspace kinds even with ancestor path or no path,
  //    while preserving host scope for global startup-budget / duplicate-paragraph findings outside originCwd
  assert.equal(inferDoctorTriggerScope({ kind: 'instruction-shadowing', path: '/some/ancestor/CLAUDE.md' }, homeNestedWs), 'workspace');
  assert.equal(inferDoctorTriggerScope({ kind: 'gitignore-leak', key: 'gitignore-leak:fallback' }, homeNestedWs), 'workspace');
  assert.equal(inferDoctorTriggerScope({ kind: 'project-mcp-missing' }, homeNestedWs), 'workspace');
  assert.equal(
    inferDoctorTriggerScope({ kind: 'instruction-size', key: 'instruction-size:startup-budget:claude', path: path.join(fakeHome, '.claude', 'CLAUDE.md') }, homeNestedWs),
    'host'
  );
  assert.equal(
    inferDoctorTriggerScope({ kind: 'instruction-size', key: 'instruction-size:startup-budget:claude', path: path.join(homeNestedWs, 'CLAUDE.md') }, homeNestedWs),
    'workspace'
  );
  assert.equal(
    inferDoctorTriggerScope({ kind: 'instruction-hygiene', key: 'instruction-hygiene:duplicate-paragraph:abc', path: path.join(fakeHome, '.claude', 'CLAUDE.md') }, homeNestedWs),
    'host'
  );

  // 4. Multiline JSON secret array straddling the 400-line cutoff must still be redacted in BOTH context.json and context.md,
  //    and embedded newlines inside a single lines[] entry must count as physical lines
  const secretVal = 'super_secret_multiline_array_value_987654';
  const multilineJsonLines = [
    '{',
    '  "password": [',
    ...Array.from({ length: 15 }, (_, i) => `    "early-${i}",`),
    `    "${secretVal}"`,
    '  ]',
    '}',
    ...Array.from({ length: 398 }, (_, i) => `tail-line-${i}`),
  ];
  const sessMultiSecret = createTroubleshootSession({ baseDir: path.join(root, 'smulti'), trigger: 'run-modal', lines: multilineJsonLines });
  assert.ok(!fs.readFileSync(sessMultiSecret.contextPath, 'utf8').includes(secretVal), 'context.json must redact multiline JSON secret across 400-line cutoff');
  assert.ok(!fs.readFileSync(sessMultiSecret.contextMdPath, 'utf8').includes(secretVal), 'context.md must redact multiline JSON secret across 400-line cutoff');

  const embeddedNewlineEntry = Array.from({ length: 410 }, (_, i) => `phys-${i + 1}`).join('\n');
  const sessPhys = createTroubleshootSession({ baseDir: path.join(root, 'sphys'), trigger: 'run-modal', lines: [embeddedNewlineEntry] });
  const ctxPhys = JSON.parse(fs.readFileSync(sessPhys.contextPath, 'utf8'));
  assert.equal(ctxPhys.primary.lines.length, 400, 'embedded newlines must be capped at 400 physical lines');
  assert.equal(ctxPhys.primary.totalLines, 410);
  assert.equal(ctxPhys.primary.lines[0], 'phys-11');

  // 5. 400 x 1,000-char ASCII lines keep all 400 lines (not chopped by 256 Ki cap); oversized single line records truncation;
  //    200,000-char CJK line keeps BOTH context.json AND context.md <= 512 KiB
  const lines400 = Array.from({ length: 400 }, (_, i) => `L${String(i + 1).padStart(3, '0')}-${'x'.repeat(990)}`);
  const sess400 = createTroubleshootSession({ baseDir: path.join(root, 's400'), trigger: 'run-modal', lines: lines400 });
  const ctx400 = JSON.parse(fs.readFileSync(sess400.contextPath, 'utf8'));
  assert.equal(ctx400.primary.lines.length, 400, '400 x 1000-char lines fit within 512 KiB and must not lose lines');
  assert.ok(ctx400.primary.lines[0].startsWith('L001-'));

  const hugeSingle = 'a'.repeat(600_000);
  const sessHuge = createTroubleshootSession({ baseDir: path.join(root, 'shuge'), trigger: 'run-modal', lines: [hugeSingle] });
  const ctxHuge = JSON.parse(fs.readFileSync(sessHuge.contextPath, 'utf8'));
  assert.equal(ctxHuge.truncated, true, 'oversized single line must record truncated=true');
  assert.equal(ctxHuge.primary.truncatedHead, true);
  assert.ok(fs.statSync(sessHuge.contextMdPath).size <= 512 * 1024, 'context.md must stay <= 512 KiB');

  const cjkWide = '\u4e2d'.repeat(200_000);
  const sessCjk = createTroubleshootSession({ baseDir: path.join(root, 'scjk'), trigger: 'run-modal', lines: [cjkWide] });
  assert.ok(fs.statSync(sessCjk.contextPath).size <= 512 * 1024, 'CJK context.json must stay <= 512 KiB');
  assert.ok(fs.statSync(sessCjk.contextMdPath).size <= 512 * 1024, 'CJK context.md must stay <= 512 KiB');
});

test('#1026 PR #1032 review fixes: fail-closed >512Ki redaction, skill-budget workspace recheck, full siblings, ancestor scope, host redactCwd, and eventId dedupe', (t) => {
  const root = makeTempDir();
  t.after(() => rmTemp(root));

  // 1. > 512 Ki-char output with opening `"password": [` before cutoff must omit oversized input fail-closed
  const tailSecret = 'opaque_unindented_array_secret_xyz987654';
  const oversizedJsonLines = [
    '{',
    '"password": [',
    `"${'p'.repeat(530 * 1024)}",`,
    `"${tailSecret}"`,
    ']',
    '}',
  ];
  const overSess = createTroubleshootSession({ baseDir: path.join(root, 'sover'), trigger: 'run-modal', lines: oversizedJsonLines });
  assert.ok(!fs.readFileSync(overSess.contextPath, 'utf8').includes(tailSecret), 'context.json must never leak unindented tail secret past 512 KiB');
  assert.ok(!fs.readFileSync(overSess.contextMdPath, 'utf8').includes(tailSecret), 'context.md must never leak unindented tail secret past 512 KiB');
  const overCtx = JSON.parse(fs.readFileSync(overSess.contextPath, 'utf8'));
  assert.equal(overCtx.truncated, true);
  assert.equal(overCtx.primary.truncatedHead, true);

  // 2. collectSiblingDoctorFindings does not silently cut off at 30 when findings fit the byte budget
  const primary = { key: 'k:0', kind: 'config-syntax', ruleId: 'config-syntax', harness: { id: 'claude' }, title: 'Primary' };
  const allItems = [
    primary,
    ...Array.from({ length: 45 }, (_, i) => ({
      key: `k:${i + 1}`,
      kind: 'config-syntax',
      ruleId: 'config-syntax',
      harness: { id: 'claude' },
      title: `Sibling ${i + 1}`,
    })),
  ];
  assert.equal(collectSiblingDoctorFindings(primary, allItems).length, 45, 'Must keep all 45 matching siblings without silent 30 cutoff');
  const sibSess = createTroubleshootSession({ baseDir: path.join(root, 'ssib'), trigger: 'doctor-item', item: primary, allDoctorItems: allItems });
  const sibCtx = JSON.parse(fs.readFileSync(sibSess.contextPath, 'utf8'));
  assert.equal(sibCtx.siblings.length, 45);

  // 3. Ancestor-chain instruction finding (repo/AGENTS.md when cwd is repo/packages/app) is classified as workspace-scoped
  const fakeHome = path.join(root, 'home');
  const repoRoot = path.join(fakeHome, 'work', 'repo');
  const nestedApp = path.join(repoRoot, 'packages', 'app');
  fs.mkdirSync(nestedApp, { recursive: true });
  assert.equal(
    inferDoctorTriggerScope({ kind: 'instruction-size', key: 'instruction-size:codex-chain:x', path: path.join(repoRoot, 'AGENTS.md') }, nestedApp, { homeDir: fakeHome }),
    'workspace'
  );
  assert.equal(
    inferDoctorTriggerScope({ kind: 'instruction-size', key: 'instruction-size:claude-lines:x', path: path.join(fakeHome, '.claude', 'CLAUDE.md') }, nestedApp, { homeDir: fakeHome }),
    'host'
  );
  const nestedGlobalSkill = path.join(fakeHome, '.claude', 'skills', 'my-skill');
  fs.mkdirSync(nestedGlobalSkill, { recursive: true });
  assert.equal(
    inferDoctorTriggerScope({ kind: 'instruction-size', key: 'instruction-size:claude-lines:y', path: path.join(fakeHome, '.claude', 'CLAUDE.md') }, nestedGlobalSkill, { homeDir: fakeHome }),
    'host',
    '~/.claude/CLAUDE.md must stay host-scoped even when cwd is inside ~/.claude/skills/my-skill'
  );

  // 4. Host-scoped Run/Text and host Doctor sessions retain redactCwd privately and mask private workspace paths everywhere
  const privateDir = path.join(root, 'srv-client-private');
  fs.mkdirSync(privateDir, { recursive: true });
  const runHostSess = createTroubleshootSession({
    baseDir: path.join(root, 'shost-run'),
    trigger: 'run-modal',
    originCwd: privateDir,
    lines: [`Error at ${path.join(privateDir, 'file.js')}:42`],
  });
  const runHostMeta = JSON.parse(fs.readFileSync(runHostSess.metaPath, 'utf8'));
  assert.equal(runHostMeta.triggerScope, 'host');
  assert.equal(runHostMeta.originCwd, null, 'Host session must keep originCwd null for Doctor scans');
  assert.equal(runHostMeta.redactCwd, path.resolve(privateDir), 'Host session must retain private redactCwd for masking');
  assert.ok(!fs.readFileSync(runHostSess.contextPath, 'utf8').includes('srv-client-private'));
  assert.ok(!fs.readFileSync(runHostSess.contextMdPath, 'utf8').includes('srv-client-private'));
  const hostOut = enqueueTroubleshootOutboxEvent(runHostSess.sessionDir, 'bug-draft', {
    title: 'Failed command',
    summary: `Seen in ${path.join(privateDir, 'secret-file.js')}`,
  });
  assert.equal(hostOut.ok, true);
  assert.ok(!JSON.stringify(hostOut.event).includes('srv-client-private'));

  // 5. appendFieldFixRecord retains eventId and deduplicates retries under the writer lock
  const fixCfg = path.join(root, 'dedupe-cfg');
  const first = appendFieldFixRecord(
    { eventId: 'a1b2c3d4e5f60708', sessionId: runHostSess.sessionId, summary: 'Fixed once' },
    { configDir: fixCfg }
  );
  const retry = appendFieldFixRecord(
    { eventId: 'a1b2c3d4e5f60708', sessionId: runHostSess.sessionId, summary: 'Fixed once' },
    { configDir: fixCfg }
  );
  assert.equal(first.ok, true);
  assert.equal(retry.ok, true);
  assert.equal(retry.deduplicated, true);
  assert.equal(readFieldFixRecords({ configDir: fixCfg }).length, 1);
  assert.equal(readFieldFixRecords({ configDir: fixCfg })[0].eventId, 'a1b2c3d4e5f60708');
});
