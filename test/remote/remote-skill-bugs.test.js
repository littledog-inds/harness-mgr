// Regression tests for #364 (remote screen border alignment after redaction), #365 (duplicate
// compact skill scope labels), and #366 (transient ECONNREFUSED after `hm remote spawn --http`).

import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import net from 'node:net';
import { EventEmitter, once } from 'node:events';
import { PassThrough } from 'node:stream';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { withoutV8Coverage, disableV8CoverageForChildren } from '../../scripts/lib/v8-coverage-env.mjs';
import { prepareRemoteSessionDir, retryWindowsIdentityTimeout } from '../helpers/windows-identity.js';
import { rmTemp } from '../helpers/rm-temp.js';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..', '..');
const BIN_PATH = path.join(REPO_ROOT, 'bin', 'hm.js');

const ISOLATED_ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-bugs-364-366-')));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_CONFIG = path.join(ISOLATED_ROOT, 'config');
const ISOLATED_CACHE = path.join(ISOLATED_ROOT, 'cache');
for (const d of [ISOLATED_HOME, ISOLATED_CONFIG, ISOLATED_CACHE]) {
  fs.mkdirSync(d, { recursive: true });
}

const ISOLATED_ENV = {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  LOCALAPPDATA: ISOLATED_ROOT,
  XDG_CONFIG_HOME: ISOLATED_ROOT,
  XDG_CACHE_HOME: ISOLATED_CACHE,
  HM_CONFIG_DIR: ISOLATED_CONFIG,
  HM_CACHE_DIR: ISOLATED_CACHE,
};
const SAVED_ENV = {};
for (const k of [...Object.keys(ISOLATED_ENV), 'HM_REMOTE_CONTROL', 'HM_REMOTE_URL', 'HM_REMOTE_TOKEN']) {
  SAVED_ENV[k] = process.env[k];
  if (k in ISOLATED_ENV) process.env[k] = ISOLATED_ENV[k];
  else delete process.env[k];
}

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  try {
    rmTemp(ISOLATED_ROOT);
  } catch {}
});

const [serverMod, clientMod, headlessMod, ansiMod, skillsMod, ecoTuiMod, bugReportMod, configMod, tuiMod] =
  await Promise.all([
    import('../../src/remote/server.js'),
    import('../../src/remote/client.js'),
    import('../../src/remote/headless.js'),
    import('../../src/ansi.js'),
    import('../../src/ecosystem/skills.js'),
    import('../../src/tui/ecosystem.js'),
    import('../../src/tui/bug-report.js'),
    import('../../src/config.js'),
    import('../../src/tui.js'),
  ]);

const { realignRedactedRows, scrubPlainScreenFrame, startRemoteControlServer } = serverMod;
const { getSessionDescriptorPath, readSessionDescriptor } = await import('../../src/remote/protocol.js');
const { callRemote } = clientMod;
const { probeHttpListener, spawnHeadlessRemoteProcess, resolveHeadlessReadyTimeoutMs } = headlessMod;
// #1241: Windows can spend up to 45s on the PowerShell ownership check before the probe.
const HEADLESS_READY_MS = Math.max(20_000, resolveHeadlessReadyTimeoutMs());
const { visibleLength } = ansiMod;
const { scanSkills } = skillsMod;
const { formatCompactScopes, getEcosystemItems } = ecoTuiMod;
const { buildBugReportDraft } = bugReportMod;
const { DEFAULT_CONFIG } = configMod;
const { runTui } = tuiMod;

const HOME = os.homedir();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Build one `cols`-wide two-box row the way the TUI does: content padded BEFORE redaction. */
function boxedRow(leftText, rightText, leftW, rightW, v = '│') {
  const pad = (t, w) => t + ' '.repeat(Math.max(0, w - visibleLength(t)));
  return `${v} ${pad(leftText, leftW)} ${v} ${v} ${pad(rightText, rightW)} ${v}`;
}

function assertAligned(text, cols, label) {
  const lines = text.split('\n');
  for (const [i, line] of lines.entries()) {
    assert.equal(visibleLength(line), cols, `${label}: row ${i} must be exactly ${cols} columns: ${JSON.stringify(line)}`);
  }
  return lines;
}

function borderColumns(line) {
  const cols = [];
  let col = 0;
  for (const ch of line) {
    if ('│┃|'.includes(ch)) cols.push(col);
    col += visibleLength(ch);
  }
  return cols;
}

// ---------------------------------------------------------------------------------------------
// #364
// ---------------------------------------------------------------------------------------------

test('#364 realignRedactedRows keeps every box border on its original column', () => {
  const leftW = visibleLength(HOME) + 24;
  const rightW = visibleLength(HOME) + 30;
  const cols = leftW + rightW + 9;
  const rows = [
    boxedRow('Claude Code', `Path      ${path.join(HOME, '.local', 'bin', 'claude')}`, leftW, rightW),
    boxedRow(`File ${path.join(HOME, '.agents')}`, 'no path here', leftW, rightW),
    boxedRow(`Link #1 ${path.join(HOME, '.claude')}`, `Config    ${path.join(HOME, '.claude.json')}`, leftW, rightW, '┃'),
    boxedRow('plain row', 'nothing sensitive', leftW, rightW),
    boxedRow('ascii', `Path ${path.join(HOME, 'x')}`, leftW, rightW, '|'),
  ];
  const frame = rows.join('\n');
  assertAligned(frame, cols, 'fixture');

  const out = scrubPlainScreenFrame(frame);
  assert.ok(!out.includes(HOME), 'home path must stay redacted');
  assert.ok(out.includes(`~${path.sep}.local`), 'home path must be shortened to ~');
  const outLines = assertAligned(out, cols, 'redacted frame');
  for (const [i, line] of outLines.entries()) {
    assert.deepEqual(borderColumns(line), borderColumns(rows[i]), `row ${i}: every border keeps its column`);
  }
  assert.equal(outLines[3], rows[3], 'rows without redaction are untouched');
});

test('#364 realignRedactedRows: widened redactions, unboxed rows, and row-count changes', () => {
  // A redaction that is WIDER than the original value consumes the trailing padding of its cell.
  const orig = '│ token abc        │ next │';
  const wider = '│ token [REDACTED] │ next │'.replace('[REDACTED] ', '[REDACTED]      ');
  const fixed = realignRedactedRows(orig, wider);
  assert.equal(visibleLength(fixed), visibleLength(orig));
  assert.deepEqual(borderColumns(fixed), borderColumns(orig));
  assert.ok(fixed.includes('[REDACTED]'));

  // No room at all: the redacted text is truncated, never the border.
  const tight = realignRedactedRows('│ab│cd│', '│[REDACTED]│cd│');
  assert.equal(visibleLength(tight), 7);
  assert.deepEqual(borderColumns(tight), [0, 3, 6]);

  // Unboxed row padded to cols keeps its width.
  assert.equal(realignRedactedRows('/home/u/x   ', '~/x   '), '~/x         ');

  // A border swallowed by the redaction: the final border still lands on the last column.
  const swallowed = realignRedactedRows('│ a │ secret │ b │', '│ a [X] b │');
  assert.equal(visibleLength(swallowed), visibleLength('│ a │ secret │ b │'));
  assert.ok(swallowed.endsWith('│'));

  // Row count changed (multiline redaction): return the redacted text unchanged, never the original.
  assert.equal(realignRedactedRows('a\nb\nc', 'a\n[REDACTED]'), 'a\n[REDACTED]');
  // Identical input is a no-op.
  assert.equal(realignRedactedRows('│ same │', '│ same │'), '│ same │');
});

test('#364 `screen` RPC (plain and ansi) returns cols-aligned rows for Inspector and Modal home paths', async () => {
  const leftW = 34;
  const rightW = visibleLength(HOME) + 60;
  const cols = leftW + rightW + 9;
  const cfgPath = path.join(HOME, '.config', 'harness-mgr', 'config.json');
  const rows = [
    `┌${'─'.repeat(leftW + 2)}┐ ┌${'─'.repeat(rightW + 2)}┐`,
    boxedRow('▸ Claude Code', `Path      ${path.join(HOME, '.local', 'bin', 'claude')}`, leftW, rightW),
    boxedRow('  Codex CLI', `Config    ${path.join(HOME, '.claude.json')}`, leftW, rightW, '┃'),
    boxedRow('', `Instant save · ${cfgPath}`, leftW, rightW),
    `└${'─'.repeat(leftW + 2)}┘ └${'─'.repeat(rightW + 2)}┘`,
  ];
  const plainFrame = rows.join('\n');
  const ansiFrame = rows.map((r) => `\x1b[36m${r}\x1b[0m`).join('\r\n');
  let frame = plainFrame;
  const bridge = {
    state: { tab: 0, config: { ...DEFAULT_CONFIG }, harnesses: [], noticeHistory: [] },
    getDims: () => ({ cols, rows: rows.length }),
    getLastFrame: () => frame,
    getLastHitMap: () => [],
  };
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-364-')));
  const srv = await startRemoteControlServer(bridge, { ipc: false, http: true, listen: '127.0.0.1:0', sessionDir });
  try {
    const target = { transport: 'http', url: srv.httpUrl, token: srv.token };
    for (const [label, f, ansi] of [
      ['plain', plainFrame, false],
      ['ansi', ansiFrame, true],
      ['plain-from-ansi-frame', ansiFrame, false],
    ]) {
      frame = f;
      const screen = await callRemote(target, 'screen', { ansi });
      assert.equal(screen.cols, cols);
      assert.ok(!screen.text.includes(HOME), `${label}: home path must not leak`);
      assert.ok(screen.text.includes(`~${path.sep}.config`), `${label}: home path is shortened`);
      const lines = assertAligned(screen.text, cols, label);
      assert.equal(lines.length, rows.length);
      for (const [i, line] of lines.entries()) {
        assert.deepEqual(borderColumns(line), borderColumns(rows[i]), `${label}: row ${i} borders`);
      }
    }
  } finally {
    srv.close();
  }
});

test('#364 a widened redaction shortens its marker before it cuts visible text after it', () => {
  const orig = '│ --token x READY │ next │';
  const fixed = realignRedactedRows(orig, '│ --token [REDACTED] READY │ next │');
  assert.equal(visibleLength(fixed), visibleLength(orig));
  assert.deepEqual(borderColumns(fixed), borderColumns(orig));
  assert.ok(fixed.includes('READY'), `text after the redaction must survive: ${JSON.stringify(fixed)}`);
  assert.ok(fixed.includes('│ next │'));
  assert.ok(!/--token x\b/.test(fixed), 'the secret stays redacted');
  assert.match(fixed, /--token \*+ READY/, 'a marker with no room for brackets degrades to asterisks');

  // Room for a short bracketed marker.
  const roomy = realignRedactedRows('│ key abcdef OK │', '│ key [REDACTED] OK │');
  assert.equal(roomy, '│ key [REDAC] OK│');

  // Two markers: the last one shrinks first, and every marker keeps at least one column.
  const two = realignRedactedRows('│ a=1 b=2 END │', '│ a=[REDACTED] b=[REDACTED] END │');
  assert.equal(visibleLength(two), visibleLength('│ a=1 b=2 END │'));
  assert.ok(two.includes('END') && two.endsWith('│'));

  // Through the real redactor: a secret CLI flag value followed by visible text in a boxed row.
  const row = '│ --token x READY │';
  const out = scrubPlainScreenFrame(row);
  assert.equal(visibleLength(out), visibleLength(row));
  assert.match(out, /^│ --token \*+ READY ?│$/, JSON.stringify(out));
});

test('#364 plain `screen` removes complete OSC sequences before raw control bytes (no terminal-title leak)', async () => {
  const title = 'hm-secret-window-title';
  const row = '│ visible row │';
  for (const osc of [`\x1b]0;${title}\x07`, `\x1b]2;${title}\x1b\\`, `\x1b]9;4;1;${title}\x07`]) {
    const out = scrubPlainScreenFrame(`${osc}\x1b[36m${row}\x1b[0m\x1b[2K\x07`);
    assert.equal(out, row, `OSC payload must not survive as text: ${JSON.stringify(out)}`);
  }
  // An OSC 8 hyperlink keeps its label and drops its URL.
  assert.equal(scrubPlainScreenFrame('\x1b]8;;https://example.invalid/x\x07label\x1b]8;;\x07'), 'label');
  // No stray ESC or C0 byte is left in plain output.
  assert.ok(!/[\x00-\x09\x0b-\x1f\x7f]/.test(scrubPlainScreenFrame(`a\x1bZb\x1b\x07c\x1b]0;${title}\x07`)));

  // End to end: the `screen` RPC, plain and ansi, from a frame that sets the terminal title.
  const frame = `\x1b]0;${title}\x07\x1b[1m${row}\x1b[0m`;
  const bridge = {
    state: { tab: 0, config: { ...DEFAULT_CONFIG }, harnesses: [], noticeHistory: [] },
    getDims: () => ({ cols: visibleLength(row), rows: 1 }),
    getLastFrame: () => frame,
    getLastHitMap: () => [],
  };
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-364-osc-')));
  const srv = await startRemoteControlServer(bridge, { ipc: false, http: true, listen: '127.0.0.1:0', sessionDir });
  try {
    const target = { transport: 'http', url: srv.httpUrl, token: srv.token };
    const plain = await callRemote(target, 'screen', { ansi: false });
    assert.equal(plain.text, row);
    const ansi = await callRemote(target, 'screen', { ansi: true });
    assert.ok(!ansi.text.includes(title) && !ansi.text.includes('\x1b]'), 'ansi screen drops the OSC title too');
  } finally {
    srv.close();
  }
});

function createMockTty({ cols, rows }) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.write = () => true;
  const signalTarget = new EventEmitter();
  return { stdin, stdout, signalTarget, exitFn: () => {} };
}

test('#364 live TUI: Installed inspector row with a home path stays cols-aligned over `hm remote screen`', async () => {
  // The inspector is narrow, so the home directory must be short enough to render in full (as a real
  // `/home/<user>` does). Redaction reads HOME/USERPROFILE at call time; nothing is written there.
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-364-tui-')));
  const shortHome = path.resolve(path.sep, 'Users', 'qa364');
  const savedHome = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = shortHome;
  process.env.USERPROFILE = shortHome;
  const cols = 120;
  const tty = createMockTty({ cols, rows: 34 });
  const activePath = path.join(shortHome, 'bin', 'claude');
  let ctl = null;
  try {
    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      env: { ...process.env, TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      skipInitialRefresh: true,
      // The `│$` border assertion below needs Unicode box drawing whatever the host terminal detects.
      iconOverride: 'unicode',
      initialState: {
        config: { ...DEFAULT_CONFIG, viewMode: 'full' },
        harnesses: [
          { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', source: 'npm', health: 'ok', activePath },
        ],
      },
      services: { configFileExists: () => true, loadConfig: () => ({ ...DEFAULT_CONFIG, viewMode: 'full' }) },
      remoteControl: { enabled: true, ipc: false, http: true, listen: '127.0.0.1:0', sessionDir },
    });
    const srv = ctl.remoteServer;
    const target = { transport: 'http', url: srv.httpUrl, token: srv.token };
    for (const ansi of [false, true]) {
      const screen = await callRemote(target, 'screen', { ansi });
      assert.equal(screen.cols, cols);
      assert.ok(!screen.text.includes(shortHome), 'home path must not leak');
      const lines = assertAligned(screen.text, cols, `live TUI screen (ansi=${ansi})`);
      const pathRow = lines.find((l) => l.includes(`~${path.sep}bin${path.sep}claude`));
      assert.ok(pathRow, 'precondition: a rendered row has a redacted home path, so the re-pad runs');
      assert.match(pathRow, /│$/, 'the Path row ends with its right border on the last column');
    }
  } finally {
    try {
      ctl?.remoteServer?.close();
    } catch {}
    try {
      ctl?.exit?.(0);
    } catch {}
    for (const [k, v] of Object.entries(savedHome)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
});

// ---------------------------------------------------------------------------------------------
// #365
// ---------------------------------------------------------------------------------------------

test('#365 formatCompactScopes deduplicates shortened labels and preserves first-seen order', () => {
  assert.equal(formatCompactScopes(['Workspace (.agents)', 'Workspace (.claude)']), 'Workspace');
  assert.equal(
    formatCompactScopes(['Universal (~/.agents)', 'Workspace (.agents)', 'Claude (~/.claude)', 'Workspace (.claude)']),
    'Universal, Workspace, Claude'
  );
  assert.equal(formatCompactScopes(['Hermes', 'Antigravity', 'Hermes']), 'Hermes, Antigravity');
  assert.equal(formatCompactScopes(['workspace', 'Workspace (.claude)']), 'workspace', 'case-insensitive');
  assert.equal(formatCompactScopes([]), 'Universal');
  assert.equal(formatCompactScopes(undefined), 'Universal');
  assert.equal(formatCompactScopes([], '—'), '—');
});

test('#365 a skill in both .agents/skills and .claude/skills shows one "Workspace" in rows and bug reports', () => {
  const home = fs.mkdtempSync(path.join(ISOLATED_ROOT, 'h365-'));
  const work = fs.mkdtempSync(path.join(ISOLATED_ROOT, 'w365-'));
  const writeSkill = (root, name, body = 'same body') => {
    const dir = path.join(root, 'skills', name);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: ${name}\ndescription: test skill\n---\n${body}\n`);
  };
  writeSkill(path.join(work, '.agents'), 'find-skills');
  writeSkill(path.join(work, '.claude'), 'find-skills');
  writeSkill(path.join(home, '.agents'), 'avoid-ai-writing');
  writeSkill(path.join(work, '.agents'), 'avoid-ai-writing');
  writeSkill(path.join(work, '.claude'), 'avoid-ai-writing');

  const skills = scanSkills({ home, hermesHome: path.join(home, '.hermes'), cwd: work });
  const found = skills.find((s) => s.name === 'find-skills');
  assert.deepEqual(found.scopes, ['Workspace (.agents)', 'Workspace (.claude)'], 'full scopes stay distinct');

  const items = getEcosystemItems({ ecosystem: { skills }, harnesses: [] }).filter((r) => r.kind === 'skill');
  const row = items.find((r) => r.name === 'find-skills');
  assert.equal(row.source, 'Workspace');
  assert.ok(!row.subtitle.includes('Workspace, Workspace'));
  const mixed = items.find((r) => r.name === 'avoid-ai-writing');
  assert.equal(mixed.source, 'Universal, Workspace');
  for (const r of items) {
    assert.ok(!/(\b[\w ]+\b), \1(,|$)/.test(r.source), `no repeated label in ${JSON.stringify(r.source)}`);
  }

  const draft = buildBugReportDraft({ contextKind: 'item', item: row, state: { config: { ...DEFAULT_CONFIG } } });
  const text = `${draft.title}\n${draft.body}`;
  assert.ok(!text.includes('Workspace, Workspace'), 'bug report must not repeat the source label');
  assert.match(text, /source: Workspace\)/);
  assert.match(text, /\*\*Source:\*\* Workspace\s*$/m);
});

// ---------------------------------------------------------------------------------------------
// #366
// ---------------------------------------------------------------------------------------------

function reservePort() {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen(0, '127.0.0.1', () => {
      const { port } = s.address();
      s.close(() => resolve(port));
    });
  });
}

function startRpcStub(port, handler) {
  const hits = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      hits.push(JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'));
      const { status = 200, json } = handler(hits.length);
      res.writeHead(status, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify(json));
    });
  });
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => resolve({ server, hits }));
  });
}

const closeServer = (server) =>
  new Promise((r) => {
    server.closeAllConnections?.();
    server.close(() => r());
  });

test('#366 callRemote retries a transient ECONNREFUSED and delivers the request exactly once', async () => {
  const port = await reservePort();
  const target = { transport: 'http', url: `http://127.0.0.1:${port}`, token: 'x'.repeat(32) };
  // Baseline: nothing is listening yet, so the first connect is refused.
  assert.equal(await probeHttpListener('127.0.0.1', port, 200), false);

  let stub = null;
  const late = sleep(250).then(async () => {
    stub = await startRpcStub(port, () => ({ json: { ok: true, result: { pong: true } } }));
  });
  const startedAt = Date.now();
  try {
    const res = await callRemote(target, 'key', { key: 'j' }, { timeoutMs: 5000 });
    assert.deepEqual(res, { pong: true });
    assert.ok(Date.now() - startedAt >= 200, 'the call must have waited for the listener');
    await late;
    assert.equal(stub.hits.length, 1, 'a retried connect must not duplicate the RPC');
    assert.deepEqual(stub.hits[0], { method: 'key', params: { key: 'j' } });
  } finally {
    await late;
    if (stub) await closeServer(stub.server);
  }
});

for (const { timeoutMs, lag, delays, attempts, jump = 0, expireAt = timeoutMs } of [
  { timeoutMs: 10_000, lag: 0, delays: [100, 200, 300, 400], attempts: [0, 100, 300, 600, 1000] },
  { timeoutMs: 300, lag: 0, delays: [100], attempts: [0, 100] },
  { timeoutMs: 250, lag: 0, delays: [100], attempts: [0, 100] },
  // Node's millisecond timer can fire just before the high-resolution deadline.
  { timeoutMs: 200, lag: 99.75, expireAt: 199.75, delays: [100], attempts: [0] },
  // A late timer must not permit a retry past the monotonic deadline either.
  { timeoutMs: 250, lag: 150, expireAt: 251, delays: [100], attempts: [0] },
  { timeoutMs: 250, lag: 229, delays: [100], attempts: [0] },
  { timeoutMs: 250, lag: 0, jump: 1000, delays: [100], attempts: [0, 100] },
  { timeoutMs: 300, lag: 0, jump: -1000, delays: [100], attempts: [0, 100] },
]) {
  test(`#366 ECONNREFUSED retry budget of ${timeoutMs}ms with ${lag}ms timer lag and ${jump}ms clock step`, async (t) => {
    // A loaded runner can resume a 100ms timer at 329ms. Check what the client schedules
    // and when it sends each request, not how soon the OS lets the test finish.
    const target = { transport: 'http', url: 'http://127.0.0.1:12345', token: 'x'.repeat(32) };
    const timers = [];
    const sent = [];
    let now = 0;
    let expire;
    t.mock.method(performance, 'now', () => now);
    // Step the wall clock on the first refusal, before the backoff budget check (#1334).
    t.mock.method(Date, 'now', () => 50_000 + now + (sent.length ? jump : 0));
    t.mock.method(globalThis, 'setTimeout', (fn, ms) => {
      timers.push(ms);
      if (timers.length === 1) {
        expire = fn;
        return;
      }
      queueMicrotask(() => {
        now += ms + lag;
        if (now >= expireAt) expire();
        fn();
      });
    });
    t.mock.method(http, 'request', () => {
      sent.push(now);
      const req = new EventEmitter();
      req.write = () => {};
      req.end = () => req.emit('error', Object.assign(new Error('ECONNREFUSED'), { code: 'ECONNREFUSED' }));
      return req;
    });

    await assert.rejects(
      callRemote(target, 'info', {}, { timeoutMs }),
      /Could not reach remote hm endpoint \(127\.0\.0\.1:12345\): ECONNREFUSED/
    );
    assert.deepEqual(timers, [timeoutMs, ...delays]);
    assert.deepEqual(sent, attempts);
  });
}

test('#366 AbortSignal cancels the backoff and an in-flight request', async () => {
  const port = await reservePort();
  const target = { transport: 'http', url: `http://127.0.0.1:${port}`, token: 'x'.repeat(32) };
  const isAbort = (err) => err.name === 'AbortError' && err.code === 'ABORT_ERR' && err.exitCode === 130;

  // Already aborted: no attempt at all.
  await assert.rejects(callRemote(target, 'info', {}, { signal: AbortSignal.abort() }), isAbort);

  // Aborted during the backoff sleep.
  const ac = new AbortController();
  setTimeout(() => ac.abort(), 150);
  let t0 = Date.now();
  await assert.rejects(callRemote(target, 'info', {}, { timeoutMs: 10_000, signal: ac.signal }), isAbort);
  assert.ok(Date.now() - t0 < 700, 'abort must end the retry loop promptly');

  // Aborted while a request is in flight against a server that never answers.
  const hung = http.createServer(() => {});
  await new Promise((r) => hung.listen(0, '127.0.0.1', r));
  try {
    const ac2 = new AbortController();
    setTimeout(() => ac2.abort(), 100);
    t0 = Date.now();
    await assert.rejects(
      callRemote(
        { transport: 'http', url: `http://127.0.0.1:${hung.address().port}`, token: 'x'.repeat(32) },
        'info',
        {},
        { timeoutMs: 10_000, signal: ac2.signal }
      ),
      isAbort
    );
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    await closeServer(hung);
  }
});

test('#366 only ECONNREFUSED is retried: HTTP errors and timeouts fail on the first attempt', async () => {
  const port = await reservePort();
  const stub = await startRpcStub(port, () => ({ status: 401, json: { ok: false, error: 'Unauthorized', code: 'UNAUTHORIZED' } }));
  try {
    const target = { transport: 'http', url: `http://127.0.0.1:${port}`, token: 'x'.repeat(32) };
    await assert.rejects(callRemote(target, 'info', {}, { timeoutMs: 3000 }), (err) => err.statusCode === 401);
    assert.equal(stub.hits.length, 1);
  } finally {
    await closeServer(stub.server);
  }

  const hung = http.createServer(() => {});
  await new Promise((r) => hung.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    await assert.rejects(
      callRemote({ transport: 'http', url: `http://127.0.0.1:${hung.address().port}`, token: 'x'.repeat(32) }, 'info', {}, { timeoutMs: 300 }),
      /timed out after 300ms/
    );
    assert.ok(Date.now() - t0 < 1500);
  } finally {
    await closeServer(hung);
  }
});

test('#366 timeoutMs is one overall deadline: a response that keeps trickling bytes still times out', async () => {
  // An idle (socket) timeout never fires here, because a chunk arrives every 40ms.
  let ticker = null;
  const drip = http.createServer((req, res) => {
    req.resume();
    res.writeHead(200, { 'Content-Type': 'application/json' });
    ticker = setInterval(() => res.write(' '), 40);
    res.on('close', () => clearInterval(ticker));
  });
  await new Promise((r) => drip.listen(0, '127.0.0.1', r));
  try {
    const t0 = Date.now();
    await assert.rejects(
      callRemote({ transport: 'http', url: `http://127.0.0.1:${drip.address().port}`, token: 'x'.repeat(32) }, 'info', {}, { timeoutMs: 300 }),
      /timed out after 300ms/
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed >= 250 && elapsed < 1500, `deadline must end the response read, got ${elapsed}ms`);
  } finally {
    clearInterval(ticker);
    await closeServer(drip);
  }
});

test('#366 probeHttpListener reports whether the listener accepts a loopback connect', async () => {
  const port = await reservePort();
  assert.equal(await probeHttpListener('127.0.0.1', port, 200), false);
  assert.equal(await probeHttpListener('', port, 200), false);
  assert.equal(await probeHttpListener('127.0.0.1', null, 200), false);
  assert.equal(await probeHttpListener('127.0.0.1', 70_000, 200), false);
  const s = net.createServer((sock) => sock.destroy());
  await new Promise((r) => s.listen(port, '127.0.0.1', r));
  try {
    assert.equal(await probeHttpListener('127.0.0.1', port, 500), true);
  } finally {
    await new Promise((r) => s.close(r));
  }
});

test('#366 probeHttpListener takes a scoped IPv6 host that `new URL()` rejects', async (t) => {
  const port = await reservePort();
  const scoped = `fe80::1%${process.platform === 'darwin' ? 'lo0' : 'lo'}`;
  assert.throws(() => new URL(`http://[${scoped}]:${port}`), 'precondition: the scoped host is not a valid URL host');
  // Nothing listens: the probe must settle to false, not throw or hang.
  assert.equal(await probeHttpListener(scoped, port, 300), false);
  assert.equal(await probeHttpListener(`[${scoped}]`, port, 300), false, 'brackets are tolerated');

  // Where the loopback interface has that link-local address (macOS), a real listener must probe true.
  const s = net.createServer((sock) => sock.destroy());
  const bound = await new Promise((resolve) => {
    s.once('error', () => resolve(false));
    s.listen(port, scoped, () => resolve(true));
  });
  if (!bound) {
    t.diagnostic(`no ${scoped} address here: the live scoped-listener probe did not run`);
    return;
  }
  try {
    assert.equal(await probeHttpListener(scoped, port, 1000), true);
  } finally {
    await new Promise((r) => s.close(r));
  }
});

test('#366 remote server descriptor carries the probe host and the bound port', async () => {
  const bridge = {
    state: { tab: 0, config: { ...DEFAULT_CONFIG }, harnesses: [], noticeHistory: [] },
    getDims: () => ({ cols: 80, rows: 24 }),
    getLastFrame: () => '',
    getLastHitMap: () => [],
  };
  const sessionDir = await prepareRemoteSessionDir(fs.mkdtempSync(path.join(ISOLATED_CACHE, 'sess-366-desc-')));
  const srv = await startRemoteControlServer(bridge, { ipc: false, http: true, listen: '127.0.0.1:0', sessionDir });
  try {
    const desc = JSON.parse(fs.readFileSync(srv.sessionFile, 'utf8'));
    assert.equal(desc.httpHost, '127.0.0.1');
    assert.ok(Number.isInteger(desc.httpPort) && desc.httpPort > 0, 'bound port, not the requested 0');
    assert.equal(desc.httpUrl, `http://127.0.0.1:${desc.httpPort}`);
    assert.equal(await probeHttpListener(desc.httpHost, desc.httpPort, 1000), true);
  } finally {
    srv.close();
  }
});

const pidAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

function startHeadlessHttp(opts = {}, platform = process.platform, start = spawnHeadlessRemoteProcess) {
  // Run 50921882499: the child exited on a PowerShell owner timeout before the first probe.
  // Each new process must pass its own identity check. Keep RPCs and shutdown outside the retry.
  return retryWindowsIdentityTimeout(
    () => start({ http: true, skipInitialRefresh: true, timeoutMs: HEADLESS_READY_MS, ...opts }),
    platform
  );
}

test('#1488 retry a Windows identity timeout once without masking an abort or access denial', async () => {
  const timeout = new Error(
    'Headless hm remote session exited prematurely (code 1): Error: Windows identity check failed: ' +
    'spawnSync powershell.exe ETIMEDOUT\r\nCode: REMOTE_ERROR'
  );
  const denied = new Error('Windows identity check failed: access denied');
  const aborted = new DOMException('Operation cancelled', 'AbortError');
  for (const [platform, first, expected, count] of [
    ['win32', timeout, aborted, 2],
    ['win32', denied, denied, 1],
    ['darwin', timeout, timeout, 1],
    ['linux', timeout, timeout, 1], // includes WSL
  ]) {
    let attempts = 0;
    const start = async () => {
      attempts++;
      throw attempts === 1 ? first : aborted;
    };
    await assert.rejects(startHeadlessHttp({}, platform, start), (err) => err === expected);
    assert.equal(attempts, count);
  }
});

test('#1488 detached child stderr triggers one Windows setup retry and preserves a second timeout', async () => {
  const entry = path.join(ISOLATED_ROOT, 'owner-timeout.cjs');
  fs.writeFileSync(entry, [
    "console.error('Error: Windows identity check failed: spawnSync powershell.exe ETIMEDOUT');",
    'process.exitCode = 1;',
  ].join('\n'), { flag: 'wx', mode: 0o600 });
  const children = [];
  await assert.rejects(
    startHeadlessHttp({ entry, onChild: (child) => children.push(child) }, 'win32'),
    /exited prematurely \(code 1\): Error: Windows identity check failed: .*ETIMEDOUT/
  );
  assert.deepEqual(children.map((child) => child.exitCode), [1, 1]);
});

test('#1488 headless startup drains late stderr after exit but bounds an inherited open pipe', async (t) => {
  const entry = path.join(ISOLATED_ROOT, 'exit-before-stderr.cjs');
  fs.writeFileSync(entry, 'process.exitCode = 1;', { flag: 'wx', mode: 0o600 });
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: Date.now() });
  for (const close of [true, false]) {
    const pipe = new PassThrough();
    let child;
    const session = spawnHeadlessRemoteProcess({
      entry,
      onChild(proc) {
        child = proc;
        // Hold back the last chunk independently of the real OS exit event.
        proc.stderr.resume();
        proc.stderr = pipe;
      },
    });
    const result = assert.rejects(session, /exited prematurely \(code 1\): late diagnostic/);
    await once(child, 'exit');
    t.mock.timers.tick(40);
    await Promise.resolve();
    pipe.write('late diagnostic');
    if (close) pipe.end();
    await new Promise((resolve) => setImmediate(resolve));
    t.mock.timers.tick(close ? 40 : 1100);
    await result;
    assert.ok(pipe.destroyed);
  }
});

test('#366 spawnHeadlessRemoteProcess: an abort during the readiness probe rejects and stops the child', async () => {
  const ac = new AbortController();
  const probing = Promise.withResolvers();
  const ready = Promise.withResolvers();
  let child;
  // #431: this child is aborted during startup and then force-killed; it must not write V8 coverage JSON
  const restoreV8Coverage = disableV8CoverageForChildren();
  try {
    const session = startHeadlessHttp({
      signal: ac.signal,
      onChild: (proc) => { child = proc; },
      probeListener: (host, port) => {
        probing.resolve({ host, port });
        return ready.promise;
      },
    });
    // Surface startup errors instead of waiting forever for a probe that never ran.
    const probed = await Promise.race([probing.promise, session]);
    assert.equal(probed.host, '127.0.0.1');
    assert.ok(Number.isInteger(probed.port) && probed.port > 0);
    assert.ok(pidAlive(child.pid), 'the child must be alive while the probe is pending');
    const file = getSessionDescriptorPath(path.join(ISOLATED_CACHE, 'remote'), child.pid);
    assert.equal(readSessionDescriptor(file)?.httpPort, probed.port);
    const stopped = once(child, 'exit', { signal: AbortSignal.timeout(5000) });
    ac.abort();
    await stopped;
    ready.resolve(true);
    await assert.rejects(session, { name: 'AbortError', code: 'ABORT_ERR', exitCode: 130 });
  } finally {
    ready.resolve(false);
    restoreV8Coverage();
    if (child && child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  }
});

test('#366 spawnHeadlessRemoteProcess --http returns only once the listener accepts connections', async () => {
  const desc = await startHeadlessHttp();
  const target = { transport: 'http', url: desc.httpUrl, token: desc.token };
  try {
    assert.ok(desc.httpUrl, 'descriptor carries the HTTP URL');
    // Raw connect with NO client retry: the listener must already accept.
    assert.equal(await probeHttpListener(desc.httpHost, desc.httpPort, 1000), true);
    const info = await callRemote(target, 'info', {}, { timeoutMs: 5000 });
    assert.equal(info.pid, desc.pid);
  } finally {
    // If the HTTP quit fails (the very bug under test), still stop the detached child by PID.
    const quitOk = await callRemote(target, 'quit', {}, { timeoutMs: 5000 }).then(
      () => true,
      () => false
    );
    if (quitOk) {
      for (let i = 0; i < 40 && pidAlive(desc.pid); i += 1) await sleep(50);
    }
    if (pidAlive(desc.pid)) {
      try {
        process.kill(desc.pid, 'SIGTERM');
      } catch {}
    }
  }
});

test('#366 CLI: `hm remote info --url` succeeds when the endpoint starts listening after the first connect', async () => {
  const port = await reservePort();
  const token = 'y'.repeat(32);
  // The CLI runs synchronously here, so the late listener lives in a helper process.
  const helper = `
    const http = require('node:http');
    setTimeout(() => {
      http.createServer((req, res) => {
        req.resume();
        req.on('end', () => {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ ok: true, result: { pong: true, pid: 4242, protocolVersion: 1 } }));
        });
      }).listen(${port}, '127.0.0.1');
    }, 350);
    setTimeout(() => process.exit(0), 15000);
  `;
  // #431: disposable helper stopped by `child.kill()`; keep it out of V8 coverage
  const child = spawn(process.execPath, ['-e', helper], { env: withoutV8Coverage(), shell: false, stdio: 'ignore', windowsHide: true });
  try {
    const res = spawnSync(process.execPath, [BIN_PATH, 'remote', '--url', `http://127.0.0.1:${port}`, 'ping', '--json'], {
      cwd: ISOLATED_ROOT,
      env: { ...process.env, HM_REMOTE_TOKEN: token, HM_NO_WELCOME: '1', NO_COLOR: '1' },
      encoding: 'utf8',
      timeout: 20_000,
      shell: false,
      windowsHide: true,
    });
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(JSON.parse(res.stdout).pong, true);
  } finally {
    child.kill();
  }
});
