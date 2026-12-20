import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { PassThrough } from 'node:stream';
import zlib from 'node:zlib';

const __envIso = isolateProcessEnv(after, { prefix: "hm-remote-qa-", extraEnv: {}, deleteKeys: ["HM_REMOTE_CONTROL", "HM_REMOTE_URL", "HM_REMOTE_TOKEN"] });

const { renderTapeToAnimatedSvg } = await import('../../src/remote/animate.js');
const { createFlightRecorder, parseTape, MAX_TAPE_BYTES, replayTape, redactRecordedPayload } = await import('../../src/remote/recorder.js');
const {
  DEFAULT_SOAK_THRESHOLDS,
  parseSoakThresholds,
  percentile,
  evaluateSoak,
  formatSoakMarkdown,
  runSoak,
} = await import('../../src/remote/soak.js');
const { watchSoakParent } = await import('../../src/remote/soak-session.js');
const { runHeadlessRemoteTui, buildSpawnArgs } = await import('../../src/remote/headless.js');
const { resolveRemoteTarget, callRemote } = await import('../../src/remote/client.js');
const {
  GUARDED_SERVICES,
  createMutationGate,
  getInputSource,
  guardMutationServices,
  runWithInputSource,
} = await import('../../src/remote/capability.js');
const { runTui } = await import('../../src/tui.js');
const { DEFAULT_CONFIG } = await import('../../src/config.js');
const { readActivityLog } = await import('../../src/activity-log.js');
const { scrubPlainScreenFrame } = await import('../../src/remote/server.js');
const { renderFrame } = await import('../../src/tui/render.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { stripAnsi, visibleLength, setIconMode } = await import('../../src/ansi.js');
const {
  ansiToHtml,
  renderAnsiToSvg,
  renderAnsiToPng,
  findLocalBrowser,
  redactHomePaths,
  cropPngHeight,
} = await import('../../src/remote/ansi-render.js');
const { analyzeScreenGeometry } = await import('../../src/remote/geometry.js');
const { getRemoteSessionDir, getSessionDescriptorPath, parseViewportSize } = await import('../../src/remote/protocol.js');

describe('remote-animate-soak-446', () => {
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

const ROOT = __envIso.root;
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
  const sessionDir = getRemoteSessionDir();
  const ctl = await runHeadlessRemoteTui({ cols: 100, rows: 30, skipInitialRefresh: true, sessionDir, exitFn: () => {}, signalTarget: new EventEmitter() });
  try {
    const target = resolveRemoteTarget({ sessionFile: getSessionDescriptorPath(sessionDir) });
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
});

describe('remote-capability-496', () => {
// Remote input source tagging and the remote mutation gate (#496)



const configDir = __envIso.configDir;
test('input source defaults to local and follows async continuations', async () => {
  assert.equal(getInputSource(), 'local');
  await runWithInputSource('remote', async () => {
    await new Promise((r) => setTimeout(r, 1));
    assert.equal(getInputSource(), 'remote');
  });
  assert.equal(getInputSource(), 'local');
});

test('every guarded service is blocked from remote input, allowed locally and with the opt-in', async () => {
  for (const name of Object.keys(GUARDED_SERVICES)) {
    for (const allowMutations of [false, true]) {
      let calls = 0;
      const denied = [];
      const allowed = [];
      const gate = createMutationGate({
        allowMutations,
        onDenied: (d) => denied.push(d),
        onAllowed: (op) => allowed.push(op),
      });
      const services = guardMutationServices({ [name]: () => ((calls += 1), 'ran') }, gate);

      assert.equal(services[name](), 'ran', `${name} must run for local input`);
      assert.equal(allowed.length, 0, `${name}: local input is not audited`);

      const res = await runWithInputSource('remote', () => services[name]());
      if (allowMutations) {
        assert.equal(res, 'ran', `${name} must run with --remote-allow-mutations`);
        assert.equal(calls, 2);
        assert.equal(allowed.length, 1, `${name} must be audited`);
      } else {
        assert.equal(calls, 1, `${name} must not run for remote input`);
        assert.equal(denied.length, 1);
        assert.equal(denied[0].code, 'MUTATION_FORBIDDEN');
      }
    }
  }
});

test('guarded services cover every privileged operation in the issue', () => {
  for (const name of [
    'saveConfig', 'saveConfigSafe', 'replaceConfigSafe', 'updateHostHarness', 'updateWslHarness',
    'installDiscoverHarness', 'repairHostHarness', 'removeInstallAction', 'runStreamingCommand', 'runSelfUpdate',
    'fixHarnessArch', 'addDirToUserPath', 'cleanLeftoverArtifacts', 'approveAndRebuildNpmScripts',
    'restoreBackupSnapshot', 'createBackupSnapshot', 'setBackupSnapshotPinned', 'startInteractiveHandoff',
    'openSplitHandoff', 'launchInMux', 'openSessionInTerminal', 'launchDesktopApp', 'openExternalTarget',
    'submitBugReportViaGh',
  ]) {
    assert.ok(GUARDED_SERVICES[name], `${name} must be guarded`);
  }
});

test('headless spawn forwards --remote-allow-mutations only when asked', () => {
  assert.ok(buildSpawnArgs({ allowMutations: true }).includes('--remote-allow-mutations'));
  assert.equal(buildSpawnArgs({}).includes('--remote-allow-mutations'), false);
});

function mockTty() {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;
  const stdout = new EventEmitter();
  stdout.isTTY = true;
  stdout.columns = 120;
  stdout.rows = 34;
  stdout.write = () => true;
  return { stdin, stdout, signalTarget: new EventEmitter() };
}

const tick = () => new Promise((r) => setTimeout(r, 60));

async function withSession({ allowMutations = false } = {}, fn) {
  const sessionDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-cap-s-'));
  const tty = mockTty();
  const writes = [];
  const opened = [];
  let config = { ...DEFAULT_CONFIG, viewMode: 'full', environmentId: '00000000-0000-4000-8000-000000000496' };
  const save = (patch) => {
    writes.push(patch);
    config = { ...config, ...patch };
    return { ok: true, config, path: '' };
  };
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: tty.signalTarget,
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
    skipInitialRefresh: true,
    initialState: {
      config,
      harnesses: [{ id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.2.3', source: 'npm', health: 'ok' }],
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => config,
      saveConfig: save,
      saveConfigSafe: save,
      replaceConfigSafe: save,
      openExternalTarget: (target) => (opened.push(target), true),
    },
    remoteControl: { enabled: true, ipc: true, sessionDir, allowMutations },
  });
  const target = resolveRemoteTarget({ sessionDir, pid: process.pid });
  const rpc = (method, params) => callRemote(target, method, params);
  const sources = [];
  /** A confirm dialog whose callback performs a privileged write. */
  const armConfirm = () => {
    ctl.state.confirm = {
      title: 'Change registry',
      message: 'Write config?',
      onConfirm: (ctx) => {
        sources.push(ctx?.source);
        ctl.persistConfig({ registryUrl: 'https://registry.example.test' });
      },
    };
    ctl.render();
  };
  try {
    await fn({ ctl, tty, rpc, writes, opened, sources, armConfirm });
  } finally {
    ctl.exit(0);
    fs.rmSync(sessionDir, { recursive: true, force: true });
  }
}

const REMOTE_CONFIRMS = {
  key: (rpc) => rpc('key', { key: 'y' }),
  keys: (rpc) => rpc('keys', { keys: ['y'] }),
  type: (rpc) => rpc('type', { text: 'y' }),
};

for (const [method, send] of Object.entries(REMOTE_CONFIRMS)) {
  test(`remote "${method}" cannot confirm a config write by default`, async () => {
    await withSession({}, async ({ ctl, rpc, writes, sources, armConfirm }) => {
      armConfirm();
      await send(rpc);
      await tick();
      assert.deepEqual(writes, []);
      assert.deepEqual(sources, ['remote']);
      assert.match(ctl.state.notice?.text || '', /Read-only remote session: cannot write config\.json/);
      assert.equal((ctl.state.notice?.text || '').includes('MUTATION_FORBIDDEN'), false);
      assert.equal(ctl.state.toast, null);
      assert.match(ctl.state.noticeHistory?.[0]?.text || '', /MUTATION_FORBIDDEN/);
    });
  });

  test(`remote "${method}" confirms a config write with allowMutations, and audits it`, async () => {
    await withSession({ allowMutations: true }, async ({ rpc, writes, sources, armConfirm }) => {
      armConfirm();
      await send(rpc);
      await tick();
      assert.equal(writes.length, 1);
      assert.deepEqual(sources, ['remote']);
      const entries = readActivityLog().entries.filter((e) => e.action === 'remote');
      assert.ok(entries.some((e) => e.targets.includes('write config.json')), JSON.stringify(entries));
    });
  });
}

test('the RPC response reports MUTATION_FORBIDDEN', async () => {
  await withSession({}, async ({ rpc, armConfirm }) => {
    armConfirm();
    const res = await rpc('key', { key: 'y' });
    assert.equal(res.blocked?.code, 'MUTATION_FORBIDDEN');
    assert.equal(res.blocked?.operation, 'write config.json');
  });
});

test('remote mouse click on the confirm button is gated at execution time', async () => {
  for (const allowMutations of [false, true]) {
    await withSession({ allowMutations }, async ({ ctl, rpc, writes, sources, armConfirm }) => {
      armConfirm();
      const hit = ctl.getLastHitMap().confirmBtns;
      assert.ok(hit);
      await rpc('mouse', { action: 'click', col: hit.yesStart, row: hit.row });
      await tick();
      assert.deepEqual(sources, ['remote']);
      assert.equal(writes.length, allowMutations ? 1 : 0);
    });
  }
});

test('physical keyboard input still writes config while a remote server is running', async () => {
  await withSession({}, async ({ tty, writes, sources, armConfirm }) => {
    armConfirm();
    tty.stdin.write('y');
    await tick();
    assert.equal(writes.length, 1);
    assert.deepEqual(sources, ['local']);
  });
});

test('a repaint from remote-started background work does not lock a dialog opened locally', async () => {
  await withSession({}, async ({ ctl, tty, writes, armConfirm }) => {
    armConfirm();
    runWithInputSource('remote', () => ctl.render());
    tty.stdin.write('y');
    await tick();
    assert.equal(writes.length, 1, String(ctl.state.notice?.text));
  });
});

test('a dialog touched by remote input cannot be confirmed into a write by a local key', async () => {
  await withSession({}, async ({ tty, rpc, writes, armConfirm }) => {
    armConfirm();
    await rpc('key', { key: 'down' });
    tty.stdin.write('y');
    await tick();
    assert.deepEqual(writes, []);
  });
});

test('remote paste then Enter in the registry URL editor does not write config', async () => {
  for (const allowMutations of [false, true]) {
    await withSession({ allowMutations }, async ({ ctl, rpc, writes }) => {
      await rpc('action', { action: 'open-modal', value: 'settings' });
      await tick();
      const sm = ctl.state.settingsModal;
      sm.mode = 'edit-url';
      sm.inputBuffer = '';
      await rpc('paste', { text: 'https://registry.example.test/r.json' });
      await rpc('key', { key: 'enter' });
      await tick();
      assert.equal(writes.some((w) => 'registryUrl' in w), allowMutations, JSON.stringify(writes));
    });
  }
});

test('remote navigation still works without allowMutations', async () => {
  await withSession({}, async ({ ctl, rpc, writes }) => {
    await rpc('action', { action: 'tab', value: 'doctor' });
    await rpc('key', { key: '?' });
    await tick();
    assert.equal(ctl.state.showHelp, true);
    await rpc('key', { key: 'escape' });
    assert.deepEqual(writes, []);
  });
});

test('remote server start and stop are audit-logged, and info reports the capability', async () => {
  fs.rmSync(path.join(configDir, 'activity.jsonl'), { force: true });
  await withSession({}, async ({ rpc }) => {
    assert.equal((await rpc('info')).allowMutations, false);
  });
  const summaries = readActivityLog().entries.filter((e) => e.action === 'remote').map((e) => e.summary);
  assert.ok(summaries.some((s) => /started/i.test(s)), String(summaries));
  assert.ok(summaries.some((s) => /stopped/i.test(s)), String(summaries));
});

test('remote view switching applies for the session without writing config.json', async () => {
  await withSession({}, async ({ ctl, rpc, writes }) => {
    await rpc('key', { key: 'V' });
    await tick();
    assert.equal(ctl.state.config.viewMode, 'simple', String(ctl.state.notice?.text));
    await rpc('key', { key: 'V' });
    await tick();
    assert.equal(ctl.state.config.viewMode, 'full');
    assert.deepEqual(writes, []);
  });
});

test('a dialog opened by a remote "action" cannot be committed by a local key', async () => {
  for (const allowMutations of [false, true]) {
    await withSession({ allowMutations }, async ({ ctl, tty, rpc, writes }) => {
      await rpc('action', { action: 'open-modal', value: 'settings' });
      await tick();
      ctl.state.settingsModal.mode = 'edit-url';
      ctl.state.settingsModal.inputBuffer = 'https://registry.example.test/r.json';
      tty.stdin.write('\r');
      await tick();
      assert.equal(writes.some((w) => 'registryUrl' in w), allowMutations, JSON.stringify(writes));
    });
  }
});
});

describe('remote-screen-clipped-home-588', () => {
// Regression tests for #588: a modal covering part of a home path left the rest of the username in
// `screen` output, because redaction only ran on the composited frame.


// Synthetic usernames whose letter pairs never occur in UI text.
const USER = 'zzqjxvkw';
const HOMES = [`/Users/${USER}`, `/home/${USER}`, `C:\\Users\\${USER}`];

function withHome(home, fn) {
  const saved = { HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE };
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  try {
    return fn();
  } finally {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  }
}

const borderColumns = (line) => {
  const cols = [];
  let col = 0;
  for (const ch of line) {
    if ('│┃║|'.includes(ch)) cols.push(col);
    col += visibleLength(ch);
  }
  return cols;
};

function assertSameLayout(out, row) {
  assert.equal(visibleLength(out), visibleLength(row), JSON.stringify(out));
  assert.deepEqual(borderColumns(out), borderColumns(row), JSON.stringify(out));
}

for (const iconMode of ['unicode', 'ascii']) test(`#588 a modal never exposes part of a backdrop home path, at any offset (${iconMode})`, (t) => {
  setIconMode(iconMode);
  t.after(() => setIconMode('unicode'));
  for (const home of HOMES) {
    withHome(home, () => {
      for (let indent = 0; indent < 70; indent += 1) {
        const name = `${' '.repeat(indent % 7)}${`${home}/s `.repeat(8)}`.slice(indent % 7);
        const state = createInitialTuiState({
          tab: 0,
          showHelp: true,
          harnesses: [{ id: 'x', name, description: name, installed: true }],
        });
        const cols = 80 + indent;
        const frame = stripAnsi(renderFrame(state, cols, 30, {}));
        const screen = scrubPlainScreenFrame(frame);
        assert.doesNotMatch(screen, /zz|zq|qj|jx|xv|vk|kw/, `${home} cols=${cols}\n${screen}`);
      }
    });
  }
});

test('#588 `screen` scrubber redacts a home path already clipped on the left', () => {
  for (const home of HOMES) {
    withHome(home, () => {
      // Every cut that still leaves at least three username characters.
      for (let cut = 1; cut <= home.length - 3; cut += 1) {
        for (const gap of ['', ' ']) {
          const row = `│ modal │${gap}${home.slice(cut)}/.agents/skills   │ ok │`;
          const out = scrubPlainScreenFrame(row);
          assert.ok(!out.includes(home.slice(Math.max(cut, home.length - USER.length))), `cut=${cut} ${out}`);
          assertSameLayout(out, row);
        }
      }
    });
  }
});

test('#588 `screen` scrubber redacts a home path truncated inside the username', () => {
  for (const home of HOMES) {
    withHome(home, () => {
      for (let n = 1; n <= USER.length; n += 1) {
        const clipped = home.slice(0, home.length - USER.length + n);
        for (const end of ['…', '...', '│', ' │']) {
          const row = `│ Path ${clipped}${end} next   │`;
          const out = scrubPlainScreenFrame(row);
          assert.ok(!out.includes(clipped), `n=${n} end=${end} ${out}`);
          assertSameLayout(out, row);
        }
      }
    });
  }
});

test('#588 ASCII icon mode clip edges (`.`, `+`, `#`) do not expose the username', () => {
  withHome(`/Users/${USER}`, () => {
    for (const row of [
      `| mcp /Users/zzqjxvk. claude |`,
      `| mcp /Users/zz. claude |`,
      `| x /Users/zzq+- Bug Report -+`,
      `+- Bug Report -+qjxvkw.     |`,
      `| mcp /Users/zzqjxv#`,
      `| modal |   qjxvkw/file |`,
      `| …qjxvkw/.config |`,
      `| ...qjxvkw/.config |`,
    ]) {
      const out = scrubPlainScreenFrame(row);
      assert.doesNotMatch(out, /zz|zq|qj|jx|xv|vk|kw/, `${row} -> ${out}`);
      assert.equal(visibleLength(out), visibleLength(row), out);
    }
  });
});

test('#588 clipped-path redaction leaves ordinary text alone', () => {
  for (const home of HOMES) {
    withHome(home, () => {
      for (const row of [
        '│users can list items │sers │ome │',
        '│src/redaction.js   │docs/users/guide.md │',
        '│ cd /Users/… │ /home/otherperson/x │',
        '│Users/otherperson/x │ kw/ │',
      ]) {
        assert.equal(scrubPlainScreenFrame(row), row);
      }
    });
  }
});

test('#588 a username that is an ordinary word, or a prefix of another name, is not over-redacted', () => {
  for (const [home, rows] of [
    ['/home/dev', ['│ dev dependencies │', '│ dev  panel │']],
    ['/root', ['| oot |', '│ root cause │']],
    ['/home/admin', ['│ min version 2 │', '│ admin  panel │', '│ /home/admin.old/x │']],
    ['/Users/james', ['│ /Users/j.doe/x │', '│james.smith@x │']],
  ]) {
    withHome(home, () => {
      for (const row of rows) assert.equal(scrubPlainScreenFrame(row), row);
    });
  }
});
});

describe('remote-visual-qa-447', () => {
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

const ROOT = __envIso.root;
const SESSION_DIR = getRemoteSessionDir();
/** Async so the in-process TUI server can answer while the CLI child runs. */
function hm(args, env = {}) {
  return new Promise((resolve) => {
    execFile(
      process.execPath,
      [BIN_PATH, ...args],
      { env: { ...process.env, NO_COLOR: '1', ...env }, encoding: 'utf8', timeout: 60_000 },
      (err, stdout, stderr) => resolve({ status: err ? err.code : 0, stdout, stderr })
    );
  });
}

// ---------------------------------------------------------------- viewport bounds

test('parseViewportSize accepts the bounds and rejects everything else', () => {
  assert.deepEqual(parseViewportSize('40', '12'), { ok: true, cols: 40, rows: 12 });
  assert.deepEqual(parseViewportSize(300, 120), { ok: true, cols: 300, rows: 120 });
  for (const [c, r] of [[39, 30], [301, 30], [100, 11], [100, 121], ['80.5', 30], ['80x', 30], ['', 30], [undefined, undefined], ['1e2', 30], [-80, 30]]) {
    assert.equal(parseViewportSize(c, r).ok, false, `${c}x${r}`);
  }
});

// ---------------------------------------------------------------- ANSI renderer

test('ansiToHtml handles 16, 256, truecolor, attributes and strips OSC-8', () => {
  const html = ansiToHtml(
    '\x1b[31mred\x1b[0m \x1b[38;5;196mx256\x1b[0m \x1b[38;2;1;2;3mtc\x1b[0m \x1b[1;2;4mattr\x1b[0m \x1b]8;;https://e.example/\x1b\\link\x1b]8;;\x1b\\'
  );
  assert.match(html, /color:#e06c75[^>]*>red</);
  assert.match(html, /color:#ff0000[^>]*>x256</);
  assert.match(html, /color:#010203[^>]*>tc</);
  assert.match(html, /font-weight:700;opacity:0\.72;text-decoration:underline[^>]*>attr</);
  assert.match(html, /link/);
  assert.doesNotMatch(html, /e\.example|\x1b/);
});

test('ansiToHtml swaps colors for inverse video', () => {
  assert.match(ansiToHtml('\x1b[31;44;7minv\x1b[0m'), /color:#61afef;background:#e06c75/);
});

test('renderAnsiToSvg escapes XML, uses the Nerd Font stack and is cell accurate', () => {
  const svg = renderAnsiToSvg('<a&"b\'>\x00\x07\n\x1b[48;5;21mbg\x1b[0m', { cols: 40, rows: 12 });
  assert.match(svg, /^<svg xmlns="http:\/\/www\.w3\.org\/2000\/svg" width="\d+" height="\d+"/);
  assert.match(svg, /&lt;a&amp;&quot;b&apos;&gt;/);
  assert.match(svg, /JetBrainsMono Nerd Font.*CascadiaMono Nerd Font.*MesloLGS NF.*ui-monospace, monospace/);
  assert.match(svg, /fill="#0000ff"/);
  assert.doesNotMatch(svg, /[\x00-\x08\x1b]/);
});

test('renderAnsiToSvg keeps spaces from collapsing so columns stay aligned', () => {
  assert.match(renderAnsiToSvg('a    b'), /textLength="50\.4"[^>]*>a\u00a0{4}b</);
});

test('home paths are redacted before rendering and row width is preserved', () => {
  const input = [
    '│ C:\\Users\\alice\\bin\\x.exe │',
    '│ /Users/bob/.claude        │',
    '│ /home/carol/src           │',
    '│ C:\\Users\\Mary Jane\\x     │',
  ].join('\n');
  const out = redactHomePaths(input);
  assert.doesNotMatch(out, /alice|bob|carol|Mary|Jane/);
  assert.match(out, /~\\bin\\x\.exe/);
  out.split('\n').forEach((line, i) => assert.equal(line.length, input.split('\n')[i].length));
  for (const render of [ansiToHtml, renderAnsiToSvg]) {
    assert.doesNotMatch(render('\x1b[32m/Users/\x1b[1mbob\x1b[0m/x'), /bob/);
  }
});

test('renderAnsiToPng fails with an actionable hint when no browser exists', async () => {
  const out = path.join(ROOT, 'no-browser.png');
  await assert.rejects(renderAnsiToPng('hi', out, { browserPath: null }), (err) => {
    assert.equal(err.code, 'NO_BROWSER');
    assert.match(err.hint, /\.svg/);
    return true;
  });
  assert.equal(fs.existsSync(out), false);
  assert.equal(findLocalBrowser({ env: { HM_BROWSER_PATH: path.join(ROOT, 'missing') } }), null);
});

test('renderAnsiToPng writes the browser output atomically', { skip: process.platform === 'win32' }, async () => {
  const fake = path.join(ROOT, 'fake-browser.sh');
  fs.writeFileSync(
    fake,
    '#!/bin/sh\nfor a in "$@"; do case "$a" in --screenshot=*) printf "\\211PNG\\r\\n\\032\\nfake" > "${a#--screenshot=}";; esac; done\n',
    { mode: 0o700 }
  );
  const out = path.join(ROOT, 'shot.png');
  await renderAnsiToPng('hi', out, { browserPath: fake });
  assert.equal(fs.readFileSync(out).subarray(1, 4).toString(), 'PNG');
  assert.equal(fs.statSync(out).mode & 0o777, 0o600);
});

test('renderAnsiToPng refuses a symlinked screenshot', { skip: process.platform === 'win32' }, async () => {
  const target = path.join(ROOT, 'symlink-target.png');
  fs.writeFileSync(target, '\x89PNG\r\n\x1a\nfake', 'latin1');
  const fake = path.join(ROOT, 'symlink-browser.sh');
  fs.writeFileSync(
    fake,
    `#!/bin/sh\nfor a in "$@"; do case "$a" in --screenshot=*) ln -s '${target}' "\${a#--screenshot=}";; esac; done\n`,
    { mode: 0o700 }
  );
  const out = path.join(ROOT, 'symlink-shot.png');
  await assert.rejects(renderAnsiToPng('hi', out, { browserPath: fake }), { code: 'PNG_RENDER_FAILED' });
  assert.equal(fs.existsSync(out), false);
});

test('cropPngHeight keeps the top rows and leaves unknown input alone', () => {
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length);
    return Buffer.concat([len, Buffer.from(type), data, Buffer.alloc(4)]);
  };
  const ihdr = Buffer.from([0, 0, 0, 2, 0, 0, 0, 3, 8, 2, 0, 0, 0]);
  const rows = Buffer.from([0, 1, 1, 1, 1, 1, 1, 0, 2, 2, 2, 2, 2, 2, 0, 3, 3, 3, 3, 3, 3]);
  const sig = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const png = Buffer.concat([sig, chunk('IHDR', ihdr), chunk('IDAT', zlib.deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]);
  const out = cropPngHeight(png, 2);
  assert.equal(out.readUInt32BE(20), 2);
  const idatAt = out.indexOf('IDAT');
  assert.deepEqual(zlib.inflateSync(out.subarray(idatAt + 4, idatAt + 4 + out.readUInt32BE(idatAt - 4))), rows.subarray(0, 14));
  const junk = Buffer.from('not a png');
  assert.equal(cropPngHeight(junk, 2), junk);
});

// ---------------------------------------------------------------- geometry

const CLEAN = ['╭─ A ──╮ ╭──╮', '│ x    │ │  │', '╰──────╯ ╰──╯'].join('\n');

test('geometry reports closed boxes on a clean frame', () => {
  const g = analyzeScreenGeometry(CLEAN, { cols: 40, rows: 12 });
  assert.equal(g.ok, true);
  assert.equal(g.lineCount, 3);
  assert.equal(g.maxLineWidth, 13);
  assert.deepEqual(g.boxes[0], { x: 1, y: 1, w: 8, h: 3, style: 'rounded', closed: true, tornEdges: [] });
  assert.equal(g.boxes.length, 2);
});

test('geometry detects torn right and bottom borders', () => {
  const torn = analyzeScreenGeometry(['┌────┐', '│ ab  │', '└────┘'].join('\n'), { cols: 40, rows: 12 });
  assert.equal(torn.ok, false);
  assert.deepEqual(torn.boxes[0].tornEdges, ['right']);
  assert.equal(torn.boxes[0].closed, false);
  const clipped = analyzeScreenGeometry(['┌────┐', '│    │'].join('\n'), { cols: 40, rows: 12 });
  assert.deepEqual(clipped.boxes[0].tornEdges, ['bottom']);
});

test('geometry accepts a scrollbar thumb, ASCII boxes and an overlaid modal', () => {
  assert.equal(analyzeScreenGeometry('╭──╮\n│  ┃\n╰──╯', { cols: 40, rows: 12 }).ok, true);
  const ascii = analyzeScreenGeometry('+- T --+\n|      #\n|      |\n+------+', { cols: 40, rows: 12 });
  assert.equal(ascii.ok, true);
  assert.equal(ascii.boxes[0].style, 'ascii');
  const overlay = [
    '╭──────────────╮',
    '│   ╭──────╮   │',
    '│   │ hi   │   │',
    '╰───│      │───╯',
    '    ╰──────╯',
  ].join('\n');
  assert.equal(analyzeScreenGeometry(overlay, { cols: 40, rows: 12 }).ok, true);
});

test('geometry reports overflow, truncation, escape leaks, JS artifacts and home paths', () => {
  const g = analyzeScreenGeometry(
    ['x'.repeat(41), 'name…', 'bad \x1b[0m', 'v=undefined [object Object]', '/Users/bob/x', '/Users/[REDACTED]/x ~/ok'].join('\n'),
    { cols: 40, rows: 12 }
  );
  assert.equal(g.ok, false);
  assert.deepEqual(g.overflowLines, [{ row: 1, width: 41 }]);
  assert.deepEqual(g.truncations, [{ row: 2, col: 5, line: 'name…' }]);
  assert.equal(g.rawEscLeaks.length, 1);
  assert.equal(g.jsArtifacts.length, 2);
  assert.deepEqual(g.unredactedHomePaths, [{ row: 5, col: 1 }]);
});

test('geometry fails when the frame has more rows than the terminal', () => {
  assert.equal(analyzeScreenGeometry(Array(13).fill('a').join('\n'), { cols: 40, rows: 12 }).ok, false);
});

// ---------------------------------------------------------------- recorder

const SECRET = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz0123456789';

test('recorder never stores typed or pasted text', () => {
  for (const type of ['type', 'paste']) {
    const p = redactRecordedPayload(type, { text: `hunter2 ${SECRET}` });
    assert.deepEqual(p, { length: 8 + SECRET.length, redacted: true });
  }
});

test('recorder masks keys typed in text entry and secret-shaped key runs', () => {
  assert.deepEqual(redactRecordedPayload('key', { key: 'p' }, { textEntry: [true] }), { key: '*', redacted: true });
  assert.deepEqual(redactRecordedPayload('key', { key: 'down' }, { textEntry: [true] }), { key: 'down' });
  assert.deepEqual(redactRecordedPayload('keys', { keys: ['2', 'down'] }), { keys: ['2', 'down'] });
  const run = redactRecordedPayload('keys', { keys: [...SECRET] });
  assert.equal(run.redacted, true);
  assert.doesNotMatch(run.keys.join(''), /abcdef/);
});

test('recorder redacts secrets and home paths in action values', () => {
  for (const value of [SECRET, 'Bearer abcdefghijklmnop1234567890', '/Users/bob/project', 'q8Zr2Lm9Xw4Tb7Nc1Vd6Ks3P']) {
    const p = redactRecordedPayload('action', { action: 'search', value, args: [value] });
    assert.equal(p.redacted, true, value);
    assert.doesNotMatch(JSON.stringify(p), /abcdefghij|\/Users\/bob|q8Zr2Lm9/);
  }
  assert.deepEqual(redactRecordedPayload('action', { action: 'tab', value: 'doctor', args: ['doctor'] }), {
    action: 'tab',
    value: 'doctor',
    args: ['doctor'],
  });
});

test('recorder is a bounded ring that keeps the evicted state as its baseline', () => {
  const rec = createFlightRecorder({ cols: 100, rows: 30 });
  for (let i = 0; i < 45; i++) rec.record({ type: 'key', payload: { key: 'down' }, cols: 100 + i, rows: 30, stateHash: `h${i}` });
  const snap = rec.snapshot();
  assert.equal(snap.events.length, 40);
  assert.equal(snap.events[0].seq, 6);
  assert.deepEqual(snap.baseline, { cols: 104, rows: 30 });
});

test('parseTape rejects invalid tapes', () => {
  for (const bad of ['nope', '{}', '{"schemaVersion":2,"events":[]}', '{"schemaVersion":1,"events":{}}', '{"schemaVersion":1,"events":[null]}', '{"schemaVersion":1,"events":[{"type":"key","payload":[]}]}']) {
    assert.throws(() => parseTape(bad), { code: 'INVALID_TAPE' }, bad);
  }
});

test('replayTape skips redacted steps and reports divergence', async () => {
  const event = (seq, type, payload, stateHash) => ({ seq, type, payload, cols: 100, rows: 30, stateHash, geometry: { ok: true, boxCount: 2 } });
  const tape = {
    schemaVersion: 1,
    baseline: { cols: 100, rows: 30 },
    events: [event(1, 'key', { key: 'down' }, 'a'), event(2, 'type', { length: 3, redacted: true }, 'b'), event(3, 'key', { key: 'up' }, 'c')],
  };
  const sent = [];
  const hashes = ['a', 'DIFFERENT'];
  const call = async (method, params) => {
    if (method === 'record') return { events: [{ cols: 100, rows: 30, stateHash: hashes.shift(), geometry: { ok: true, boxCount: 2 } }] };
    sent.push([method, params]);
    return {};
  };
  const res = await replayTape(tape, { call });
  assert.equal(res.ok, false);
  assert.deepEqual(res.steps.map((s) => s.status), ['match', 'skipped', 'diverged']);
  assert.deepEqual(res.steps[2].differences, ['stateHash']);
  assert.deepEqual(sent.map((s) => s[0]), ['resize', 'key', 'key']);
});

test('replayTape fails loudly when the target rejects the baseline size', async () => {
  const tape = { schemaVersion: 1, baseline: { cols: 20, rows: 8 }, events: [] };
  const call = async () => {
    throw new Error('resize requires integer cols (40..300)');
  };
  await assert.rejects(replayTape(tape, { call }), /baseline size 20x8.*40\.\.300/);
});

// ---------------------------------------------------------------- live session

test('live session: resize, screenshot, geometry, record and replay', async (t) => {
  const ctl = await runHeadlessRemoteTui({
    cols: 120,
    rows: 34,
    sessionDir: SESSION_DIR,
    skipInitialRefresh: true,
    viewModeOverride: 'full',
    exitFn: () => {},
    signalTarget: new EventEmitter(),
  });
  t.after(() => ctl.exit?.(0));
  const sessionFile = getSessionDescriptorPath(SESSION_DIR);
  const target = resolveRemoteTarget({ sessionFile });
  const cli = (...args) => hm(['remote', '--session', sessionFile, ...args]);
  const geometry = async () => {
    const s = await callRemote(target, 'screen', {});
    return analyzeScreenGeometry(s.text, s);
  };

  await t.test('resize reflows the frame and returns renderMs', async () => {
    for (const [cols, rows] of [[80, 24], [160, 45], [40, 12], [300, 120], [100, 30]]) {
      const res = await callRemote(target, 'resize', { cols, rows });
      assert.equal(res.ok, true);
      assert.deepEqual([res.cols, res.rows], [cols, rows]);
      assert.equal(typeof res.renderMs, 'number');
      const g = await geometry();
      assert.deepEqual([g.cols, g.rows], [cols, rows]);
      assert.ok(g.maxLineWidth <= cols, `width ${g.maxLineWidth} > ${cols}`);
      assert.ok(g.lineCount <= rows);
    }
    await assert.rejects(callRemote(target, 'resize', { cols: 10, rows: 10 }), /40\.\.300/);
  });

  await t.test('real TUI frames pass the geometry audit', async () => {
    for (const [cols, rows] of [[80, 24], [120, 34], [160, 45]]) {
      await callRemote(target, 'resize', { cols, rows });
      for (const tab of ['installed', 'discover', 'doctor']) {
        await callRemote(target, 'action', { action: 'tab', value: tab });
        const g = await geometry();
        assert.equal(g.ok, true, `${tab} ${cols}x${rows}: ${JSON.stringify({ ...g, truncations: [] })}`);
        assert.ok(g.boxes.length > 0);
      }
      for (const modal of ['help', 'settings', 'palette', 'theme']) {
        await callRemote(target, 'action', { action: 'open-modal', value: modal });
        await callRemote(target, 'wait', { idle: true, modal: modal === 'help' ? 'help' : undefined });
        const g = await geometry();
        assert.equal(g.ok, true, `${modal} ${cols}x${rows}: ${JSON.stringify({ ...g, truncations: [] })}`);
        await callRemote(target, 'action', { action: 'dismiss' });
      }
    }
  });

  await t.test('CLI resize / screen --geometry / screenshot', async () => {
    const r = await cli('resize', '110', '32', '--json');
    assert.equal(r.status, 0, r.stderr);
    assert.equal(JSON.parse(r.stdout).cols, 110);

    const g = await cli('screen', '--geometry', '--json');
    assert.equal(g.status, 0, g.stderr);
    assert.equal(JSON.parse(g.stdout).cols, 110);
    const human = await cli('screen', '--geometry');
    assert.match(human.stdout, /Geometry 110x32: (ok|PROBLEMS)/);

    const svg = path.join(ROOT, 'out.svg');
    const shot = await cli('screenshot', '--out', svg);
    assert.equal(shot.status, 0, shot.stderr);
    assert.match(fs.readFileSync(svg, 'utf8'), /^<svg /);
    if (process.platform !== 'win32') assert.equal(fs.statSync(svg).mode & 0o777, 0o600);

    const png = await hm(['remote', '--session', sessionFile, 'screenshot', `--out=${path.join(ROOT, 'x.png')}`], {
      HM_BROWSER_PATH: path.join(ROOT, 'missing-browser'),
    });
    assert.equal(png.status, 1);
    assert.match(png.stderr, /\.svg/);
  });

  await t.test('escape is applied before the key RPC returns, even when timers run late', async () => {
    await callRemote(target, 'key', { key: '?' });
    // Stall the loop so every pending timer is overdue at once, as on a loaded Windows runner.
    const stall = setInterval(() => {
      const until = Date.now() + 200;
      while (Date.now() < until);
    }, 5);
    try {
      const res = await callRemote(target, 'key', { key: 'escape' });
      assert.equal(res.activeModal, null);
    } finally {
      clearInterval(stall);
    }
  });

  await t.test('record writes a redacted tape and replay matches it', async () => {
    await callRemote(target, 'resize', { cols: 100, rows: 30 });
    await callRemote(target, 'action', { action: 'tab', value: 'installed' });
    await callRemote(target, 'key', { key: '/' });
    await callRemote(target, 'type', { text: SECRET });
    await callRemote(target, 'key', { key: 'escape' });
    const tapePath = path.join(ROOT, 'tape.json');
    const rec = await cli('record', '--out', tapePath);
    assert.equal(rec.status, 0, rec.stderr);
    const raw = fs.readFileSync(tapePath, 'utf8');
    assert.doesNotMatch(raw, /abcdefghijklmnop/);
    if (process.platform !== 'win32') assert.equal(fs.statSync(tapePath).mode & 0o777, 0o600);
    const tape = parseTape(raw);
    assert.equal(tape.schemaVersion, 1);
    assert.ok(tape.events.length <= 40);
    assert.equal(typeof tape.frame.ansi, 'string');
    for (const key of ['seq', 'ts', 'type', 'payload', 'cols', 'rows', 'renderMs', 'stateHash', 'screenDigest']) {
      assert.ok(key in tape.events.at(-1), key);
    }

    // A short deterministic tape replays cleanly; a tampered hash diverges.
    const steps = [];
    for (const [method, params] of [
      ['resize', { cols: 100, rows: 30 }],
      ['action', { action: 'tab', value: 'doctor' }],
      ['action', { action: 'tab', value: 'installed' }],
      ['key', { key: '?' }],
      ['key', { key: 'escape' }],
    ]) {
      await callRemote(target, method, params);
      steps.push((await callRemote(target, 'record', { tail: 1, frame: false })).events[0]);
    }
    const clean = { schemaVersion: 1, baseline: { cols: 100, rows: 30 }, events: steps };
    fs.writeFileSync(tapePath, JSON.stringify(clean));
    const ok = await cli('replay', tapePath, '--yes');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);

    clean.events[2] = { ...clean.events[2], stateHash: 'tampered' };
    fs.writeFileSync(tapePath, JSON.stringify(clean));
    const bad = await cli('replay', tapePath, '--yes', '--json');
    assert.equal(bad.status, 1, bad.stderr);
    assert.equal(JSON.parse(bad.stdout).ok, false);
  });
});

// ---------------------------------------------------------------- CLI usage errors

test('CLI usage errors exit 2 before contacting any session', async () => {
  const cases = [
    ['resize'],
    ['resize', '80'],
    ['resize', '39', '30'],
    ['resize', '80', '121'],
    ['resize', '80.5', '30'],
    ['resize', '80', '30', '1'],
    ['screenshot'],
    ['screenshot', '--out', path.join(ROOT, 'a.gif')],
    ['screenshot', '--out', '\\\\server\\share\\a.svg'],
    ['record'],
    ['replay'],
    ['replay', path.join(ROOT, 'absent.json')],
  ];
  for (const args of cases) {
    const r = await hm(['remote', ...args]);
    assert.equal(r.status, 2, `${args.join(' ')}: ${r.stderr}`);
  }
});
});
