// Seeded TUI chaos fuzzer (#444)
import test, { describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  generateActions,
  checkFrame,
  shrinkActions,
  buildFuzzTape,
  redactSnapshot,
  findLeaks,
  checkPaint,
} from '../../scripts/lib/fuzz-remote-core.mjs';
import { parseFuzzArgs, runActions, fuzz, loadReplayTape } from '../../scripts/fuzz-remote.mjs';
import { parseTape, replayTape } from '../../src/remote/recorder.js';
import { parseViewportSize, encodeKeySpec } from '../../src/remote/protocol.js';
import { withoutV8Coverage } from '../../scripts/lib/v8-coverage-env.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

const SCRIPT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', 'scripts', 'fuzz-remote.mjs');

const box = (cols) => [`╭${'─'.repeat(cols - 2)}╮`, `│${' '.repeat(cols - 2)}│`, `╰${'─'.repeat(cols - 2)}╯`].join('\n');
const cleanState = { activeModal: null, filtering: false, selections: [{ name: 'list', index: 0, length: 3 }] };
const ids = (frame) => checkFrame({ cols: 60, rows: 18, state: cleanState, ...frame }).map((v) => v.id);

test('generateActions: same seed gives the same sequence, another seed differs', () => {
  const a = generateActions({ seed: 7, steps: 200 });
  assert.equal(a.length, 200);
  assert.deepEqual(a, generateActions({ seed: 7, steps: 200 }));
  assert.notDeepEqual(a, generateActions({ seed: 8, steps: 200 }));
  assert.deepEqual(a.slice(0, 50), generateActions({ seed: 7, steps: 50 }));
});

test('generateActions: covers bursts, resize storms, mouse, filter edits and Esc; never sends a quit key', () => {
  const actions = generateActions({ seed: 1, steps: 400 });
  const types = new Set(actions.map((a) => a.type));
  assert.deepEqual([...types].sort(), ['keys', 'mouse', 'resize', 'unwind']);
  const keys = actions.flatMap((a) => a.keys || []);
  for (const key of keys) assert.ok(encodeKeySpec(key), `unknown key ${key}`);
  assert.ok(keys.includes('/') && keys.includes('escape') && keys.includes('backspace'));
  assert.ok(!keys.includes('q') && !keys.includes('ctrl+c'));
  for (const a of actions.filter((x) => x.type === 'resize')) assert.ok(parseViewportSize(a.cols, a.rows).ok);
});

test('checkFrame: a clean frame has no violations', () => {
  assert.deepEqual(ids({ text: box(60) }), []);
});

test('checkFrame: flags overflow, torn borders, ANSI residue and JS artifacts', () => {
  assert.ok(ids({ text: 'x'.repeat(61) }).includes('line-overflow'));
  assert.ok(ids({ text: Array(19).fill('x').join('\n') }).includes('row-overflow'));
  assert.ok(ids({ text: box(20).replace(/│$/m, ' ') }).includes('torn-border'));
  assert.ok(ids({ text: 'a [38;5;12m b' }).includes('ansi-leak'));
  for (const bad of ['v undefined', 'NaN ms', '[object Object]']) assert.ok(ids({ text: bad }).includes('js-artifact'), bad);
});

test('checkFrame: flags personal paths and secrets without echoing them', () => {
  const secret = ['canary', 'value', '123'].join('-');
  const found = checkFrame({ text: `key ${secret}`, cols: 60, rows: 18, state: cleanState, forbidden: [secret] });
  assert.deepEqual(found.map((v) => v.id), ['secret-leak']);
  assert.ok(!JSON.stringify(found).includes(secret));
  assert.ok(ids({ text: ['', 'Users', 'someone', 'x'].join('/') }).includes('path-leak'));
});

test('checkFrame: flags a selection index out of bounds', () => {
  const bad = (index, length) => ids({ text: '', state: { selections: [{ name: 'list', index, length }] } });
  assert.deepEqual(bad(3, 3), ['selection-bounds']);
  assert.deepEqual(bad(-1, 3), ['selection-bounds']);
  assert.deepEqual(bad(0, 0), []);
  assert.deepEqual(bad(4, 0), ['selection-bounds']);
});

test('shrinkActions: reduces to the minimal failing subsequence', async () => {
  const actions = Array.from({ length: 60 }, (_, i) => i);
  const min = await shrinkActions(actions, async (s) => s.includes(13) && s.includes(41));
  assert.deepEqual(min, [13, 41]);
});

test('shrinkActions: respects the trial budget and still returns a failing sequence', async () => {
  let trials = 0;
  const min = await shrinkActions(Array.from({ length: 100 }, (_, i) => i), async (s) => (trials++, s.includes(99)), {
    maxTrials: 5,
  });
  assert.ok(trials <= 5);
  assert.ok(min.includes(99));
});

const inputs = [
  { method: 'key', params: { key: '/' } },
  { method: 'key', params: { key: 'a' } },
];
const violation = { id: 'torn-border', detail: 'row 2' };

test('buildFuzzTape: keeps the recorder events and baseline, with masked keys restored', () => {
  const recorded = {
    baseline: { cols: 80, rows: 24 },
    events: inputs.map((_, i) => ({ seq: i + 1, type: 'key', payload: { key: '*', redacted: true }, stateHash: `h${i}`, cols: 80, rows: 24 })),
  };
  const tape = parseTape(JSON.stringify(buildFuzzTape({ seed: 3, actions: [], violation, inputs, recorded })));
  assert.deepEqual(tape.baseline, recorded.baseline);
  assert.deepEqual(tape.events.map((e) => [e.payload.key, e.stateHash]), [['/', 'h0'], ['a', 'h1']]);
  assert.equal(tape.fuzz.violation.id, 'torn-border');
});

test('buildFuzzTape: without a recorder (crash) uses the inputs that were sent', () => {
  const tape = parseTape(JSON.stringify(buildFuzzTape({ seed: 3, actions: [], violation, inputs })));
  assert.deepEqual(tape.events.map((e) => e.payload), inputs.map((i) => i.params));
});

test('buildFuzzTape: keeps the recorded payload of an input that timed out client-side', () => {
  const recorded = { baseline: { cols: 80, rows: 24 }, events: [1, 2, 3].map((seq) => ({ seq, type: 'key', payload: { key: 'z' } })) };
  const tape = buildFuzzTape({ seed: 3, actions: [], violation, inputs, recorded });
  assert.deepEqual(tape.events.map((e) => e.payload.key), ['/', 'a', 'z']);
});

test('loadReplayTape: rejects malformed actions', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-test-'));
  t.after(() => rmTemp(dir));
  const file = path.join(dir, 'tape.json');
  const load = (action) => {
    fs.writeFileSync(file, JSON.stringify(buildFuzzTape({ seed: 1, actions: [action], violation, inputs })));
    return loadReplayTape(file);
  };
  for (const good of generateActions({ seed: 2, steps: 60 })) load(good);
  for (const bad of [{ type: 'nope' }, { type: 'keys', keys: [] }, { type: 'keys', keys: ['notakey'] }, { type: 'resize', cols: 1, rows: 1 }, { type: 'mouse', action: 'drag', col: 1, row: 1 }, null]) {
    assert.throws(() => load(bad), /invalid action/, JSON.stringify(bad));
  }
});

test('findLeaks: real home and canary count; the sandbox own paths do not', () => {
  const realHome = ['C:', 'Users', 'someone'].join('\\');
  const sandboxRoot = `${realHome}\\Temp\\hm-fuzz-abc`;
  const found = (plain) => findLeaks(plain, { canary: 'CANARY', realHome, sandboxRoot }).map((l) => l.id);
  assert.deepEqual(found(`${sandboxRoot}\\config │`), []);
  assert.deepEqual(found(`${realHome}\\Temp\\hm-f… │`), []);
  assert.deepEqual(found(`${realHome}\\secrets.txt`), ['path-leak']);
  assert.deepEqual(found('API_KEY=CANARY'), ['secret-leak']);
  assert.deepEqual(found(`${realHome.toLowerCase()}\\project`), ['path-leak']);
  assert.deepEqual(found(`${realHome.replaceAll('\\', '/')}/project`), ['path-leak']);
});

test('checkPaint: only colour codes may reach the terminal', () => {
  const found = (frame) => checkPaint(frame, { cols: 60, rows: 18, canary: 'CANARY', realHome: '', sandboxRoot: '' }).map((v) => v.id);
  assert.deepEqual(found('\x1b[38;5;12mtitle\x1b[0m'), []);
  assert.deepEqual(found('title\x1b[2J'), ['ansi-leak']);
  assert.deepEqual(found('bell\x07'), ['ansi-leak']);
  assert.deepEqual(found('csi\x9b2J'), ['ansi-leak']);
  assert.deepEqual(found(['', 'home', 'other', 'private'].join('/')), ['path-leak']);
  const sandboxRoot = ['', 'x', 'Users', 'someone', 'hm-fuzz-1'].join('/');
  const inSandbox = (text) => checkPaint(text, { cols: 60, rows: 18, sandboxRoot, realHome: '' });
  assert.deepEqual(inSandbox(`${sandboxRoot}/home/.codex ${sandboxRoot.slice(0, 18)}…`), []);
  assert.deepEqual(inSandbox(`${sandboxRoot}/a ${['', 'home', 'other', 'x'].join('/')}`).map((v) => v.id), ['path-leak']);
  const wide = checkPaint('/tmp/日本/x', { cols: 10, rows: 18, sandboxRoot: '/tmp/日本', realHome: '' });
  assert.deepEqual(wide.map((v) => v.id), ['line-overflow']);
  assert.deepEqual(found('API_KEY=CANARY'), ['secret-leak']);
  assert.deepEqual(found('x'.repeat(61)), ['line-overflow']);
});

test('runActions: the input that crashes the TUI is kept for the repro', async () => {
  const base = await fakeSessions().startSession();
  const res = await runActions([{ type: 'keys', keys: ['a'] }], {
    startSession: async () => ({
      ...base,
      async call(method, params) {
        if (method === 'key') throw new Error('socket closed');
        return base.call(method, params);
      },
      exited: async () => ({ code: 1, stderr: 'boom' }),
    }),
  });
  assert.deepEqual(res.inputs, [{ method: 'key', params: { key: 'a' } }]);
});

test('fuzz: keeps the original repro when a shrink trial cannot start', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-test-'));
  t.after(() => rmTemp(outDir));
  const { startSession } = fakeSessions();
  let starts = 0;
  const actions = [{ type: 'resize', cols: 80, rows: 24 }, { type: 'keys', keys: ['x'] }];
  const report = await fuzz({ seed: 1, actions, outDir, startSession: async () => (starts++ ? Promise.reject(new Error('no sandbox')) : startSession()) });
  assert.equal(report.ok, false);
  assert.deepEqual(loadReplayTape(report.files.tape).actions, actions);
});

test('loadReplayTape: rejects an oversized file', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-test-'));
  t.after(() => rmTemp(dir));
  const file = path.join(dir, 'big.json');
  fs.writeFileSync(file, ' '.repeat(5 * 1024 * 1024));
  assert.throws(() => loadReplayTape(file), /size limit/);
});

test('loadReplayTape: rejects a seed that could escape the output directory', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-test-'));
  t.after(() => rmTemp(dir));
  const file = path.join(dir, 'tape.json');
  const write = (seed) => fs.writeFileSync(file, JSON.stringify(buildFuzzTape({ seed, actions: [], violation, inputs })));
  write(9);
  assert.equal(loadReplayTape(file).seed, 9);
  for (const seed of ['../../x', -1, 1.5, 2 ** 32]) {
    write(seed);
    assert.throws(() => loadReplayTape(file), /invalid seed/, String(seed));
  }
});

test('redactSnapshot: removes forbidden strings and home paths', () => {
  const secret = ['canary', 'value', '456'].join('-');
  const home = ['', 'home', 'someone', 'proj'].join('/');
  const out = redactSnapshot(`a ${secret} b ${home}`, [secret]);
  assert.ok(!out.includes(secret) && !out.includes('someone'));
  assert.equal(redactSnapshot('cd /ro\x1b[1mot/x', ['/root']), 'cd [REDACTED]/x');
  assert.ok(!redactSnapshot('/ho\x1b[1mme/someone/x').includes('someone'));
  assert.equal(redactSnapshot(`a ${secret.slice(0, 4)}\x1b[38:5:1m${secret.slice(4)}`, [secret]), 'a [REDACTED]');
  assert.equal(redactSnapshot('\x1b[31mred\x1b[0m'), '\x1b[31mred\x1b[0m');
  assert.equal(redactSnapshot('c:/data/alice/x', ['C:\\Data\\Alice']), '[REDACTED]/x');
});

test('parseFuzzArgs: defaults, values and rejections', () => {
  const d = parseFuzzArgs([]);
  assert.equal(d.steps, 200);
  assert.ok(Number.isInteger(d.seed));
  assert.deepEqual(
    (({ seed, steps }) => ({ seed, steps }))(parseFuzzArgs(['--sandbox', '--seed', '5', '--steps=20'])),
    { seed: 5, steps: 20 }
  );
  for (const bad of [['--steps', '20001'], ['--steps', '0'], ['--seed', 'x'], ['--live'], ['--out']]) assert.ok(parseFuzzArgs(bad).error, bad.join(' '));
});

/** A fake session whose screen breaks once `x` was pressed after a resize. */
function fakeSessions() {
  const log = { started: 0, stopped: 0 };
  const startSession = async () => {
    log.started++;
    let resized = false;
    let broken = false;
    return {
      async call(method, params) {
        if (method === 'resize') resized = true;
        if (method === 'key' && resized && params.key === 'x') broken = true;
        if (method === 'key' && params.key === 'y') broken = false;
        if (method === 'screen') return { text: broken ? 'NaN' : 'ok', cols: 110, rows: 32 };
        if (method === 'state') return { ...cleanState };
        return { matched: true };
      },
      exited: () => false,
      async stop() {
        log.stopped++;
        return { orphans: [] };
      },
    };
  };
  return { startSession, log };
}

test('runActions: stops at the first violating step and always stops the session', async () => {
  const { startSession, log } = fakeSessions();
  const actions = [{ type: 'keys', keys: ['a'] }, { type: 'resize', cols: 80, rows: 24 }, { type: 'keys', keys: ['x'] }];
  const res = await runActions(actions, { startSession });
  assert.equal(res.violation.id, 'js-artifact');
  assert.equal(res.step, 3);
  assert.equal(log.stopped, log.started);
});

test('runActions: checks every frame inside a key burst', async () => {
  const { startSession } = fakeSessions();
  const res = await runActions([{ type: 'resize', cols: 80, rows: 24 }, { type: 'keys', keys: ['x', 'y'] }], { startSession });
  assert.equal(res.violation?.id, 'js-artifact');
});

test('runActions: any exit of the TUI is a failure, during input or at teardown', async () => {
  const base = await fakeSessions().startSession();
  let dead = false;
  const during = await runActions([{ type: 'keys', keys: ['a'] }], {
    startSession: async () => ({
      ...base,
      async call(method, params) {
        if (method === 'key') dead = true;
        if (dead) throw new Error('socket closed');
        return base.call(method, params);
      },
      exited: async () => (dead ? { code: 0, stderr: '' } : null),
    }),
  });
  assert.equal(during.violation?.id, 'crash');
  const after = await runActions([], { startSession: async () => ({ ...base, stop: async () => ({ orphans: [], crash: 'code 1' }) }) });
  assert.equal(after.violation?.id, 'crash');
});

test('runActions: the final state hash reflects the last key of a burst', async () => {
  const hashAfter = async (keys) => {
    const base = await fakeSessions().startSession();
    let index = 0;
    const startSession = async () => ({
      ...base,
      async call(method, params) {
        if (method === 'key') index++;
        if (method === 'state') return { ...cleanState, selectedIndex: index };
        return base.call(method, params);
      },
    });
    return (await runActions([{ type: 'keys', keys }], { startSession })).finalStateHash;
  };
  assert.notEqual(await hashAfter(['a']), await hashAfter(['a', 'b']));
});

test('runActions: the snapshot is the paint that failed, not the screen that replaced it', async () => {
  const base = await fakeSessions().startSession();
  const frame = { cols: 60, rows: 18, ansi: 'bad paint' };
  const res = await runActions([], {
    startSession: async () => ({ ...base, badPaint: async () => ({ violation: { id: 'torn-border', detail: 'x' }, frame }) }),
  });
  assert.deepEqual(res.frame, frame);
});

test('runActions: reports orphan processes left after exit', async () => {
  const { startSession } = fakeSessions();
  const res = await runActions([], {
    startSession: async () => ({ ...(await startSession()), stop: async () => ({ orphans: ['pid 1'] }) }),
  });
  assert.equal(res.violation.id, 'orphan-process');
});

test('fuzz: on failure shrinks and writes a replay tape plus redacted ANSI and SVG snapshots', async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-test-'));
  t.after(() => rmTemp(outDir));
  const { startSession } = fakeSessions();
  const actions = [
    { type: 'keys', keys: ['a'] },
    { type: 'resize', cols: 80, rows: 24 },
    { type: 'keys', keys: ['b'] },
    { type: 'keys', keys: ['x'] },
  ];
  const report = await fuzz({ seed: 1, actions, outDir, startSession });
  assert.equal(report.ok, false);
  assert.equal(report.minimalSteps, 2);
  const tape = parseTape(fs.readFileSync(report.files.tape, 'utf8'));
  assert.deepEqual(tape.fuzz.actions, [actions[1], actions[3]]);
  assert.match(fs.readFileSync(report.files.svg, 'utf8'), /<svg/);
  assert.ok(fs.existsSync(report.files.ansi));
  if (process.platform !== 'win32') {
    for (const file of Object.values(report.files)) assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
});

const runCliAsync = (args, env = {}) =>
  new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [SCRIPT, '--sandbox', '--json', ...args], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: { ...withoutV8Coverage(process.env), HM_NO_AUTO_BACKUP: '1', ...env },
    });
    let stdout = '';
    let stderr = '';
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr += chunk;
    });
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`fuzz-remote CLI timed out: ${args.join(' ')}`));
    }, 240_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.on('close', (status, signal) => {
      clearTimeout(timer);
      resolve({ status, signal, stdout, stderr });
    });
  });

describe('fuzz-remote CLI sandbox suite', { concurrency: true }, () => {
  test('CLI: clean when the temp directory is under a user profile (Windows layout)', { timeout: 180_000 }, async (t) => {
    const base = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fz-'));
    t.after(() => rmTemp(base));
    const tmp = path.join(base, 'Users', 'someone', 'tmp');
    fs.mkdirSync(tmp, { recursive: true });
    const res = await runCliAsync(['--steps', '60'], { TMPDIR: tmp, TEMP: tmp, TMP: tmp });
    assert.equal(res.status, 0, res.stderr || res.stdout);
  });

  test('CLI: the 200-step default seed has 0 failures on this platform', { timeout: 250_000 }, async () => {
    const res = await runCliAsync([]);
    assert.equal(res.status, 0, res.stderr || res.stdout);
    assert.equal(JSON.parse(res.stdout).stepsRun, 200);
  });

  test('CLI: a real sandbox run is deterministic', { timeout: 180_000 }, async () => {
    const [first, second] = await Promise.all([
      runCliAsync(['--seed', '444', '--steps', '40']),
      runCliAsync(['--seed', '444', '--steps', '40']),
    ]);
    assert.equal(first.status, 0, first.stderr || first.stdout);
    assert.equal(second.status, 0, second.stderr || second.stdout);
    const a = JSON.parse(first.stdout);
    assert.equal(a.ok, true);
    assert.equal(a.stepsRun, 40);
    const b = JSON.parse(second.stdout);
    assert.equal(b.sequenceDigest, a.sequenceDigest);
    assert.equal(b.finalStateHash, a.finalStateHash);
  });
});

test('geometry: a toast drawn over a panel bottom-left corner is not a torn border', () => {
  const frame = [
    '╭──────╮ ╭────────╮',
    '│      │ │        │',
    '│    ╭───────────╮│',
    '│    │ toast     ││',
    '╰────╰───────────╯╯',
    ' footer',
  ].join('\n');
  assert.deepEqual(ids({ text: frame }), []);
});

test('geometry: an overlay ending well before the right edge leaves the panel intact', () => {
  const frame = ['╭──────╮ ╭────────╮', '│      │ │        │', '│    ╭───────╮    │', '│    │ toast │    │', '╰────╰───────╯────╯', ' footer'].join('\n');
  assert.deepEqual(ids({ text: frame }), []);
});

test('geometry: a missing corner beside a touching panel is still torn', () => {
  assert.ok(ids({ text: ['╭──╮╭──╮', '│  ││  │', '╰──╯ ──╯'].join('\n') }).includes('torn-border'));
});

const overlaid = (below) => ['  ╭──────╮', '╭────────╮', '│ toast  │', '╰────────╯', ...below].join('\n');

test('geometry: an overlay corner does not close a panel that continues below it', () => {
  assert.ok(ids({ text: overlaid(['         │', '  ╰──────╯']) }).includes('torn-border'));
});

test('geometry: an overlay covering the whole panel bottom is not a tear', () => {
  assert.deepEqual(ids({ text: overlaid([' footer']) }), []);
});

test('geometry: a visible bottom-right corner closes the panel above a footer separator', () => {
  const frame = ['╭──────╮ ╭────────╮', '│      │ │        │', '│    ╭───────╮    │', '│    │ toast │    │', '╰────╰───────╯────╯', '                  │'].join('\n');
  assert.deepEqual(ids({ text: frame }), []);
});

test('redactSnapshot: a credential split from its keyword by a control character is removed', () => {
  const token = ['dummy', 'value', '0123456789'].join('');
  for (const gap of ['\t', '\x07', '\x9b']) assert.ok(!redactSnapshot(`Bearer${gap}${token}`).includes(token), JSON.stringify(gap));
});

test('checkPaint: the sandbox mask stops at path boundaries and keeps columns', () => {
  const found = (text, sandboxRoot) => checkPaint(text, { cols: 80, rows: 18, sandboxRoot, realHome: '' });
  const other = ['', 'home', 'other', 'x'].join('/');
  assert.deepEqual(found(`/tmp/fuzz/bin:${other}`, '/tmp/fuzz').map((v) => v.id), ['path-leak']);
  assert.deepEqual(found(`/tmp/fuzz-old${other}`, '/tmp/fuzz').map((v) => v.id), ['path-leak']);
  assert.deepEqual(found('/tmp/undefined/hm-fuzz-1/config', '/tmp/undefined/hm-fuzz-1'), []);
  assert.match(found(`/tmp/hm-fuzz-a/config ${other}`, '/tmp/hm-fuzz-a')[0].detail, /col 23/);
});

test('geometry: an ASCII divider is not mistaken for a panel bottom under an overlay', () => {
  const frame = ['    +------+', '    |      |', '+--------+ |', '|        | |', '+--------+-+', '           |', '             ', '    +------+'].join('\n');
  assert.ok(ids({ text: frame }).includes('torn-border'));
});

test('redactSnapshot: text with unexpected controls is withheld entirely', () => {
  const token = ['synthetic', '0123456789'].join('');
  for (const gap of ['\x1b[2J', '\x1b]0;t\x07', '\x9b2J', '\x1bM', '\x07']) {
    for (const text of [`Bearer ${gap}${token}`, `Bea${gap}rer ${token}`]) {
      assert.match(redactSnapshot(text), /withheld/, JSON.stringify(text));
    }
  }
});

test('checkPaint: quotes and commas end a sandbox path; borders and escapes are checked unmasked', () => {
  const found = (text, sandboxRoot) => checkPaint(text, { cols: 80, rows: 18, sandboxRoot, realHome: '' }).map((v) => v.id);
  const other = ['', 'home', 'other', 'x'].join('/');
  assert.deepEqual(found(`["/tmp/fuzz/bin","${other}"]`, '/tmp/fuzz'), ['path-leak']);
  const root = ['', 'x', 'Users', 'someone', 'hm-fuzz-1'].join('/');
  assert.deepEqual(found(`${root}, next`, root), []);
  assert.deepEqual(found(['╔═════════════╗', '║/tmp/fuzz/bin║', '╚═════════════╝'].join('\n'), '/tmp/fuzz'), []);
  assert.deepEqual(found('/tmp/fuzz/bin[0m', '/tmp/fuzz'), ['ansi-leak']);
  assert.deepEqual(found('/tmp/fuzz/bin/undefined', '/tmp/fuzz'), ['js-artifact']);
});

test('CLI: runs when invoked through a symlinked path', { skip: process.platform === 'win32' }, async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-fuzz-test-'));
  t.after(() => rmTemp(dir));
  const link = path.join(dir, 'repo');
  fs.symlinkSync(path.resolve(path.dirname(SCRIPT), '..'), link);
  const res = await new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [path.join(link, 'scripts', 'fuzz-remote.mjs'), '--help'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      shell: false,
      windowsHide: true,
      env: { ...withoutV8Coverage(process.env), HM_NO_AUTO_BACKUP: '1' },
    });
    let stdout = '';
    child.stdout.setEncoding('utf8').on('data', (c) => {
      stdout += c;
    });
    child.on('error', reject);
    child.on('close', (status) => resolve({ status, stdout }));
  });
  assert.equal(res.status, 0);
  assert.match(res.stdout, /Usage:/);
});

test('replayTape: events without recorded state (a crash tape) are not reported as diverged', async () => {
  const tape = buildFuzzTape({ seed: 1, actions: [], violation: { id: 'crash', detail: '' }, inputs: [{ method: 'key', params: { key: 'a' } }] });
  const call = async (method) => (method === 'record' ? { events: [{ stateHash: 'abc', cols: 80, rows: 24 }] } : {});
  assert.equal((await replayTape(tape, { call })).ok, true);
});
