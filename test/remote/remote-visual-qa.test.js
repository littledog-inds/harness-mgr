import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { EventEmitter } from 'node:events';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const BIN_PATH = path.resolve(__dirname, '..', '..', 'bin', 'hm.js');

const ROOT = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-447-')));
const SESSION_DIR = path.join(ROOT, 'cache', 'remote');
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

const { ansiToHtml, renderAnsiToSvg, renderAnsiToPng, findLocalBrowser, redactHomePaths, cropPngHeight } =
  await import('../../src/remote/ansi-render.js');
const { analyzeScreenGeometry } = await import('../../src/remote/geometry.js');
const { createFlightRecorder, parseTape, replayTape, redactRecordedPayload } = await import('../../src/remote/recorder.js');
const { parseViewportSize } = await import('../../src/remote/protocol.js');
const { resolveRemoteTarget, callRemote } = await import('../../src/remote/client.js');
const { runHeadlessRemoteTui } = await import('../../src/remote/headless.js');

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
  const sessionFile = path.join(SESSION_DIR, `session-${process.pid}.json`);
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
