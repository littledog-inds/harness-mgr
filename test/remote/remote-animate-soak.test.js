import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-446-')));
Object.assign(process.env, {
  HOME: path.join(ROOT, 'home'),
  USERPROFILE: path.join(ROOT, 'home'),
  LOCALAPPDATA: ROOT,
  XDG_CONFIG_HOME: ROOT,
  XDG_CACHE_HOME: path.join(ROOT, 'cache'),
  HM_CONFIG_DIR: path.join(ROOT, 'config'),
  HM_CACHE_DIR: path.join(ROOT, 'cache'),
});
for (const k of ['HM_REMOTE_CONTROL', 'HM_REMOTE_URL', 'HM_REMOTE_TOKEN']) delete process.env[k];
for (const d of ['home', 'config', 'cache']) fs.mkdirSync(path.join(ROOT, d), { recursive: true });
after(() => fs.rmSync(ROOT, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }));

const { renderTapeToAnimatedSvg } = await import('../../src/remote/animate.js');
const { createFlightRecorder, parseTape, MAX_TAPE_BYTES } = await import('../../src/remote/recorder.js');
const { DEFAULT_SOAK_THRESHOLDS, parseSoakThresholds, percentile, evaluateSoak, formatSoakMarkdown, runSoak } =
  await import('../../src/remote/soak.js');
const { watchSoakParent } = await import('../../src/remote/soak-session.js');
const { runHeadlessRemoteTui } = await import('../../src/remote/headless.js');
const { resolveRemoteTarget, callRemote } = await import('../../src/remote/client.js');

function hm(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN_PATH, ...args],
      { env: { ...process.env, NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 90_000 },
      (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr })
    );
  });
}

const event = (seq, text, atMs) => ({
  seq,
  ts: new Date(Date.UTC(2026, 0, 1) + atMs).toISOString(),
  type: 'key',
  payload: { key: 'down' },
  cols: 40,
  rows: 12,
  ...(text === null ? {} : { frame: text }),
});
const tapeOf = (events, extra = {}) => ({ schemaVersion: 1, events, ...extra });

// ---------------------------------------------------------------- animated SVG

test('renderTapeToAnimatedSvg stitches frames into one self-contained CSS animation', () => {
  const { svg, frames, durationMs } = renderTapeToAnimatedSvg(
    tapeOf([event(1, '\x1b[31malpha\x1b[0m', 0), event(2, 'beta', 1000), event(3, null, 1500)], {
      frame: { cols: 40, rows: 12, ansi: 'gamma', textEntry: false },
    })
  );
  assert.equal(frames, 3);
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg"/);
  for (const text of ['alpha', 'beta', 'gamma']) assert.ok(svg.includes(`>${text}</text>`), text);
  assert.equal(svg.match(/@keyframes hm-f\d+/g).length, 3);
  assert.match(svg, /prefers-reduced-motion/);
  assert.ok(durationMs > 0);
  assert.doesNotMatch(svg, /<script|\x1b|href=/);
});

test('renderTapeToAnimatedSvg merges identical consecutive frames and clamps long pauses', () => {
  const { frames, durationMs } = renderTapeToAnimatedSvg(tapeOf([event(1, 'a', 0), event(2, 'a', 10), event(3, 'b', 3_600_000)]));
  assert.equal(frames, 2);
  assert.ok(durationMs <= 10_000, String(durationMs));
});

test('renderTapeToAnimatedSvg redacts home paths and escapes markup from an untrusted tape', () => {
  const { svg } = renderTapeToAnimatedSvg(tapeOf([event(1, '/Users/alice/x <script>', 0)], { frame: { cols: 1e9, rows: 1e9, ansi: 'z', textEntry: false } }));
  assert.doesNotMatch(svg, /alice|<script/);
  assert.ok(Number(/width="(\d+)"/.exec(svg)[1]) < 10_000);
});

test('renderTapeToAnimatedSvg skips a final frame that shows typed text, and keeps a resize with unchanged text', () => {
  const typed = renderTapeToAnimatedSvg(tapeOf([event(1, 'safe', 0)], { frame: { cols: 40, rows: 12, ansi: 'private-term', textEntry: true } }));
  assert.equal(typed.frames, 1);
  assert.doesNotMatch(typed.svg, /private-term/);
  assert.equal(renderTapeToAnimatedSvg(tapeOf([event(1, 'a', 0), { ...event(2, 'a', 500), cols: 80 }])).frames, 2);
});

test('event payloads and the final frame count against the tape size limit', () => {
  const rec = createFlightRecorder();
  for (let i = 0; i < 40; i++) rec.record({ type: 'action', payload: { value: 'p'.repeat(36_000) }, frame: 'f'.repeat(80_000) });
  const final = 'z'.repeat(500_000);
  const snap = rec.snapshot({ frames: true, reservedBytes: final.length });
  assert.ok(Buffer.byteLength(JSON.stringify({ ...snap, frame: final }, null, 2)) < MAX_TAPE_BYTES);
});

test('a final frame without the safety marker (older tapes) is never exported', () => {
  const legacy = tapeOf([event(1, null, 0)], { frame: { cols: 40, rows: 12, ansi: 'old-private-search' } });
  assert.throws(() => renderTapeToAnimatedSvg(legacy), { code: 'NO_FRAMES' });
});

test('renderTapeToAnimatedSvg drops frames larger than any real terminal', () => {
  const { svg, frames } = renderTapeToAnimatedSvg(
    tapeOf([event(1, 'ok', 0), event(2, 'w'.repeat(1000), 500), event(3, '\n'.repeat(5000), 900), event(4, '\x1b[0m'.repeat(200_000), 1300)])
  );
  assert.equal(frames, 1);
  assert.throws(() => renderTapeToAnimatedSvg(tapeOf([event(1, 'x\r'.repeat(301), 0)])), { code: 'NO_FRAMES' });
  assert.equal(renderTapeToAnimatedSvg(tapeOf([event(1, 'x\r\n'.repeat(200), 0)])).frames, 1);
  assert.ok(Number(/width="(\d+)"/.exec(svg)[1]) < 1000);
});

test('an IPC request is cancelled as soon as its signal aborts', async () => {
  const endpoint = process.platform === 'win32' ? `\\\\.\\pipe\\hm-remote-${process.pid}-446` : path.join(ROOT, 's.sock');
  const sockets = [];
  const server = net.createServer((socket) => sockets.push(socket));
  await new Promise((r) => server.listen(endpoint, r));
  try {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 50);
    const t0 = Date.now();
    await assert.rejects(
      // The Windows pipe-identity probe (#526) is not under test here and would delay the abort.
      callRemote({ transport: 'ipc', ipcEndpoint: endpoint, token: 'x' }, 'ping', {}, { timeoutMs: 20_000, signal: controller.signal, verifyPipeServer: () => {} }),
      { code: 'ABORT_ERR' }
    );
    await assert.rejects(callRemote({ transport: 'ipc', ipcEndpoint: endpoint, token: 'x' }, 'ping', {}, { signal: controller.signal }), { code: 'ABORT_ERR' });
    assert.ok(Date.now() - t0 < 5000);
  } finally {
    for (const socket of sockets) socket.destroy();
    server.close();
  }
});

test('renderTapeToAnimatedSvg rejects a tape with no frames', () => {
  assert.throws(() => renderTapeToAnimatedSvg(tapeOf([event(1, null, 0)])), { code: 'NO_FRAMES' });
});

test('the flight recorder returns event frames only when asked, within a byte budget', () => {
  const rec = createFlightRecorder();
  for (let i = 0; i < 40; i++) rec.record({ type: 'key', payload: {}, frame: `${i}:${'\x1b'.repeat(40_000)}` });
  assert.ok(rec.snapshot().events.every((e) => !('frame' in e)));
  const withFrames = rec.snapshot({ frames: true });
  assert.ok(Buffer.byteLength(JSON.stringify(withFrames, null, 2)) < MAX_TAPE_BYTES);
  assert.equal(withFrames.events.length, 40);
  assert.ok(withFrames.events.at(-1).frame.startsWith('39:'), 'newest frames win');
  assert.ok(!('frame' in withFrames.events[0]), 'oldest frames are dropped first');
});

test('a live recording exports to animated SVG, and typed text never gets a per-event frame', async () => {
  const sessionDir = path.join(ROOT, 'cache', 'remote');
  const ctl = await runHeadlessRemoteTui({ cols: 100, rows: 30, skipInitialRefresh: true, sessionDir, exitFn: () => {}, signalTarget: new EventEmitter() });
  try {
    const target = resolveRemoteTarget({ sessionFile: path.join(sessionDir, `session-${process.pid}.json`) });
    await callRemote(target, 'key', { key: 'down' });
    await callRemote(target, 'key', { key: '2' });
    await callRemote(target, 'key', { key: '/' });
    await callRemote(target, 'key', { key: 'escape' });
    await callRemote(target, 'key', { key: '1' });
    assert.equal(typeof (await callRemote(target, 'record')).events.at(-1).frame, 'string', 'an empty, cancelled filter does not end capture');
    await callRemote(target, 'key', { key: 'M' });
    assert.equal((await callRemote(target, 'state')).activeModal, 'processes');
    await callRemote(target, 'key', { key: 'q' });
    assert.equal(typeof (await callRemote(target, 'record')).events.at(-1).frame, 'string', 'a read-only modal does not end capture');
    await callRemote(target, 'key', { key: '2' });
    await callRemote(target, 'key', { key: '/' });
    await callRemote(target, 'type', { text: 'zzqx' });
    const tape = parseTape(JSON.stringify(await callRemote(target, 'record')));
    assert.equal(typeof tape.events[0].frame, 'string');
    assert.ok(!('frame' in tape.events.at(-1)), 'text entry frame is not stored');
    assert.equal(tape.frame.textEntry, true);
    assert.equal(tape.frame.ansi, '', 'the tape itself does not keep a screen that may show typed text');
    assert.doesNotMatch(JSON.stringify(tape), /zzqx/);
    assert.doesNotMatch(renderTapeToAnimatedSvg(tape).svg, /zzqx/);
    const slim = await callRemote(target, 'record', { frame: false });
    assert.ok(slim.events.every((e) => !('frame' in e)));

    // A submitted Preferences search stays on screen after search mode ends.
    await callRemote(target, 'key', { key: 'escape' });
    await callRemote(target, 'key', { key: 'escape' });
    await callRemote(target, 'action', { action: 'open-modal', value: 'settings' });
    await callRemote(target, 'key', { key: '/' });
    await callRemote(target, 'type', { text: 'qqvw' });
    await callRemote(target, 'key', { key: 'enter' });
    await callRemote(target, 'key', { key: 'down' });
    assert.match((await callRemote(target, 'screen')).text, /qqvw/, 'precondition: the query is still visible');
    const after = await callRemote(target, 'record');
    assert.doesNotMatch(JSON.stringify(after), /qqvw/);
    assert.ok(!('frame' in after.events.at(-1)));
    assert.doesNotMatch(renderTapeToAnimatedSvg(after).svg, /qqvw/);

    await callRemote(target, 'key', { key: 'escape' });
    await callRemote(target, 'key', { key: 'escape' });
    // Saved text (e.g. a registry URL) can stay on screen anywhere, so capture stays off for the session.
    const later = await callRemote(target, 'record');
    assert.ok(!('frame' in later.events.at(-1)));
    assert.equal(later.frame.textEntry, true);

    await callRemote(target, 'key', { key: 'up' });
    assert.equal((await callRemote(target, 'key', { key: 'up' })).paintMs, null, 'an unchanged screen is not a paint');

    const ping = await callRemote(target, 'ping');
    assert.ok(ping.firstPaintMs > 0);
    const resized = await callRemote(target, 'resize', { cols: 90, rows: 28 });
    assert.equal(typeof resized.paintMs, 'number');

    const tapePath = path.join(ROOT, 'tape.json');
    const out = path.join(ROOT, 'replay.svg');
    fs.writeFileSync(tapePath, JSON.stringify(tape));
    const res = await hm(['remote', 'animate', tapePath, '--out', out, '--json']);
    assert.equal(res.status, 0, res.stderr);
    assert.ok(JSON.parse(res.stdout).frames >= 2);
    assert.match(fs.readFileSync(out, 'utf8'), /@keyframes hm-f0/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(out).mode & 0o777, 0o600);
  } finally {
    await ctl.exit?.(0);
  }
});

test('hm remote animate validates arguments', async () => {
  const tapePath = path.join(ROOT, 'empty.json');
  fs.writeFileSync(tapePath, JSON.stringify(tapeOf([])));
  for (const args of [
    ['animate'],
    ['animate', tapePath],
    ['animate', tapePath, '--out', path.join(ROOT, 'x.gif')],
    ['animate', tapePath, '--out', path.join(ROOT, 'x.svg')],
  ]) {
    const res = await hm(['remote', ...args]);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
  }
});

// ---------------------------------------------------------------- soak profiler

const metrics = (over = {}) => ({
  ttffMs: 100,
  keyLatencyMs: { count: 10, p50: 5, p95: 9, max: 12 },
  resizeLatencyMs: { count: 2, p50: 8, p95: 11, max: 11 },
  rssMb: { start: 80, end: 90, delta: 10 },
  ...over,
});

test('percentile uses nearest rank', () => {
  const values = Array.from({ length: 20 }, (_, i) => 20 - i);
  assert.equal(percentile(values, 50), 10);
  assert.equal(percentile(values, 95), 19);
  assert.equal(percentile([7], 95), 7);
  assert.equal(percentile([], 95), null);
});

test('thresholds override defaults and reject unknown keys or bad values', () => {
  assert.deepEqual(parseSoakThresholds('{}'), DEFAULT_SOAK_THRESHOLDS);
  assert.equal(parseSoakThresholds('{"keyP95Ms": 42}').keyP95Ms, 42);
  for (const bad of ['[]', 'nope', 'null', '{"keyP99Ms": 1}', '{"ttffMs": "1"}', '{"ttffMs": -1}', '{"__proto__": 1}']) {
    assert.throws(() => parseSoakThresholds(bad), { code: 'INVALID_THRESHOLDS' }, bad);
  }
});

test('evaluateSoak reports every breached threshold, and a missing measurement is a breach', () => {
  assert.deepEqual(evaluateSoak(metrics(), DEFAULT_SOAK_THRESHOLDS), []);
  const breaches = evaluateSoak(metrics(), { ttffMs: 99, keyP50Ms: 4, keyP95Ms: 8, resizeP95Ms: 10, rssDeltaMb: 9 });
  assert.deepEqual(breaches.map((b) => b.threshold), ['ttffMs', 'keyP50Ms', 'keyP95Ms', 'resizeP95Ms', 'rssDeltaMb']);
  const missing = evaluateSoak(metrics({ resizeLatencyMs: { count: 0, p50: null, p95: null, max: null } }), DEFAULT_SOAK_THRESHOLDS);
  assert.deepEqual(missing.map((b) => b.threshold), ['resizeP95Ms']);
});

test('formatSoakMarkdown lists every metric and the verdict', () => {
  const md = formatSoakMarkdown({
    ok: false,
    actions: 12,
    cols: 100,
    rows: 30,
    metrics: metrics(),
    thresholds: DEFAULT_SOAK_THRESHOLDS,
    breaches: [{ threshold: 'ttffMs', limit: 1, actual: 100 }],
  });
  for (const label of ['Time to first frame', 'Keystroke-to-paint p50', 'Keystroke-to-paint p95', 'Resize repaint p95', 'RSS delta', 'FAIL']) {
    assert.ok(md.includes(label), label);
  }
});

test('runSoak counts keys and resizes and always stops the session', async () => {
  let stopped = 0;
  const sizes = new Set();
  let rss = 100 * 1024 * 1024;
  const calls = [];
  const start = async () => ({
    ttffMs: 50,
    call: async (method, params) => {
      calls.push(method);
      if (method === 'ping') return { rssBytes: (rss += 1024 * 1024) };
      if (method === 'resize') sizes.add(`${params.cols}x${params.rows}`);
      // One key in the run repaints nothing and must not count as a latency sample.
      if (calls.length === 2) return { paintMs: null };
      return { paintMs: method === 'resize' ? 20 : 4 };
    },
    stop: async () => stopped++,
  });
  const report = await runSoak({ actions: 60, cols: 60, rows: 18, start });
  assert.equal(sizes.size, 2, 'resizes alternate between two distinct sizes at the minimum viewport');
  assert.equal(report.metrics.unpaintedActions, 1);
  assert.equal(report.metrics.keyLatencyMs.count + report.metrics.resizeLatencyMs.count, 59);
  assert.equal(report.metrics.keyLatencyMs.p95, 4);
  assert.equal(report.metrics.resizeLatencyMs.p95, 20);
  assert.equal(report.metrics.rssMb.delta, 1);
  assert.equal(report.ok, true);
  assert.equal(calls.filter((m) => m === 'resize').length, report.metrics.resizeLatencyMs.count);

  await assert.rejects(
    runSoak({ actions: 5, start: async () => ({ ttffMs: 1, call: async () => { throw new Error('boom'); }, stop: async () => stopped++ }) }),
    /boom/
  );
  assert.equal(stopped, 2);
});

test('RSS growth too small to survive rounding still breaches a zero limit', async () => {
  let rss = 100 * 1024 * 1024;
  const start = async () => ({
    ttffMs: 1,
    call: async (method) => (method === 'ping' ? { rssBytes: (rss += 4096) } : { paintMs: 1 }),
    stop: async () => {},
  });
  const report = await runSoak({ actions: 5, start, thresholds: { rssDeltaMb: 0 } });
  assert.equal(report.ok, false);
});

test('hm remote soak profiles a real isolated session and gates on thresholds', async () => {
  const out = path.join(ROOT, 'soak.md');
  const loose = path.join(ROOT, 'loose.json');
  fs.writeFileSync(loose, JSON.stringify({ ttffMs: 60_000, keyP50Ms: 60_000, keyP95Ms: 60_000, resizeP95Ms: 60_000, rssDeltaMb: 4096 }));
  // An ambient token or welcome setting must not leak into the isolated session.
  const ok = await hm(['remote', 'soak', '--actions', '30', '--thresholds', loose, '--out', out, '--json'], {
    HM_REMOTE_TOKEN: 'short',
    HM_NO_WELCOME: '0',
  });
  assert.equal(ok.status, 0, ok.stderr + ok.stdout);
  const report = JSON.parse(ok.stdout);
  assert.equal(report.ok, true);
  assert.ok(report.metrics.ttffMs > 0);
  assert.ok(report.metrics.keyLatencyMs.p95 >= report.metrics.keyLatencyMs.p50);
  assert.ok(report.metrics.resizeLatencyMs.count >= 1);
  assert.equal(typeof report.metrics.rssMb.delta, 'number');
  assert.match(fs.readFileSync(out, 'utf8'), /Keystroke-to-paint p95/);

  const five = await hm(['remote', 'soak', '--actions', '5', '--thresholds', loose]);
  assert.equal(five.status, 0, five.stdout);

  const strict = path.join(ROOT, 'strict.json');
  const jsonOut = path.join(ROOT, 'soak.json');
  fs.writeFileSync(strict, JSON.stringify({ ttffMs: 0 }));
  const bad = await hm(['remote', 'soak', '--actions=5', `--thresholds=${strict}`, '--out', jsonOut]);
  assert.equal(bad.status, 1, bad.stderr);
  assert.match(bad.stdout, /# hm remote soak report/);
  assert.equal(JSON.parse(fs.readFileSync(jsonOut, 'utf8')).breaches[0].threshold, 'ttffMs');
});

/** Run the orphan watchdog against a dead parent; returns once it asks the session to exit. */
async function runWatchdog(env) {
  const dead = await new Promise((resolve) => {
    const child = execFile(process.execPath, ['-e', ''], () => resolve(child.pid));
  });
  const onExit = [];
  await new Promise((resolve, reject) => {
    const giveUp = setTimeout(() => reject(new Error('watchdog never fired')), 5000);
    watchSoakParent(
      { exit: () => { clearTimeout(giveUp); resolve(); } },
      { env: { HM_SOAK_PARENT_PID: String(dead), ...env }, intervalMs: 10, onExit: (fn) => onExit.push(fn) }
    );
  });
  for (const fn of onExit) fn();
}

test('a soak session stops itself and removes only a temp root it can prove it owns', async () => {
  const makeRoot = (parent, marker) => {
    const root = fs.mkdtempSync(path.join(parent, 'hm-soak-'));
    if (marker) fs.writeFileSync(path.join(root, '.hm-soak-owner'), marker);
    return root;
  };
  const env = (root) => ({ HM_CONFIG_DIR: path.join(root, 'config'), HM_SOAK_OWNER: 'run-1' });

  const owned = makeRoot(os.tmpdir(), 'run-1');
  await runWatchdog(env(owned));
  assert.ok(!fs.existsSync(owned));

  for (const root of [makeRoot(os.tmpdir(), null), makeRoot(os.tmpdir(), 'another-run'), makeRoot(ROOT, 'run-1')]) {
    await runWatchdog(env(root));
    assert.ok(fs.existsSync(root), root);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('animate and soak report runtime failures as JSON errors', { skip: process.platform === 'win32' || process.getuid?.() === 0 }, async () => {
  const locked = path.join(ROOT, 'locked');
  fs.mkdirSync(locked, { mode: 0o500 });
  const tapePath = path.join(ROOT, 'one-frame.json');
  fs.writeFileSync(tapePath, JSON.stringify(tapeOf([event(1, 'a', 0)])));
  for (const args of [['animate', tapePath, '--out', path.join(locked, 'r.svg')], ['soak', '--actions', '5', '--out', path.join(locked, 'r.json')]]) {
    const res = await hm(['remote', ...args, '--json']);
    assert.equal(res.status, 1, res.stderr);
    assert.equal(JSON.parse(res.stdout).ok, false, res.stdout);
  }
});

test('the final frame is timed from the capture timestamp', () => {
  const tape = tapeOf([event(1, 'a', 0)], { createdAt: new Date(Date.UTC(2026, 0, 1) + 2500).toISOString(), frame: { cols: 40, rows: 12, ansi: 'b', textEntry: false } });
  assert.equal(renderTapeToAnimatedSvg(tape).durationMs, 2500 + 2000);
});

test('hm remote soak validates arguments before spawning anything', async () => {
  const big = path.join(ROOT, 'big.json');
  fs.writeFileSync(big, `{}${' '.repeat(70_000)}`);
  for (const args of [
    ['--actions', '0'],
    ['--actions', 'many'],
    ['--actions', '100000'],
    ['--thresholds', path.join(ROOT, 'absent.json')],
    ['--thresholds', ROOT],
    ['--thresholds', big],
    ['--out', path.join(ROOT, 'r.txt')],
    ['--cols', '10'],
    ['extra'],
  ]) {
    const res = await hm(['remote', 'soak', ...args]);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
  }
});
