import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { rmTemp } from '../helpers/rm-temp.js';

// Isolate home/config/cache BEFORE importing app modules so interactive TUI tests never read/mutate real user files.
const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-270-coalesce-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_HOME, 'AppData', 'Local');
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {
  HOME: process.env.HOME,
  USERPROFILE: process.env.USERPROFILE,
  LOCALAPPDATA: process.env.LOCALAPPDATA,
  XDG_CONFIG_HOME: process.env.XDG_CONFIG_HOME,
  XDG_CACHE_HOME: process.env.XDG_CACHE_HOME,
  HM_CONFIG_DIR: process.env.HM_CONFIG_DIR,
};

process.env.HOME = ISOLATED_HOME;
process.env.USERPROFILE = ISOLATED_HOME;
process.env.LOCALAPPDATA = ISOLATED_LOCAL;
process.env.XDG_CONFIG_HOME = ISOLATED_LOCAL;
process.env.XDG_CACHE_HOME = ISOLATED_LOCAL;
process.env.HM_CONFIG_DIR = path.join(ISOLATED_LOCAL, 'harness-mgr');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  { stripAnsi },
  { createStreamLineParser, MAX_STREAM_LINE_CHARS },
  { createRenderCoalescer, STREAM_RENDER_INTERVAL_MS },
  { withDerivedFrame, memoDerived, deriveFilterVariant, invalidateDerived, getDerivedStats, resetDerivedStats },
  { clearNavigationStatus, setNavigationStatus },
  { getListForTab, getInstalledUnifiedList },
  { getSettingsRows, getVisibleSettingsRows, createSettingsModalState },
  { runTui },
] = await Promise.all([
  import('../../src/ansi.js'),
  import('../../src/updater.js'),
  import('../../src/tui/coalesce.js'),
  import('../../src/tui/derived.js'),
  import('../../src/tui/navigation-status.js'),
  import('../../src/tui/lists.js'),
  import('../../src/tui/settings.js'),
  import('../../src/tui.js'),
]);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function createFakeClock() {
  let nowMs = 1000;
  let nextId = 1;
  const timers = new Map();
  return {
    now: () => nowMs,
    setTimer: (fn, ms) => {
      const id = nextId++;
      timers.set(id, { fn, at: nowMs + ms });
      return id;
    },
    clearTimer: (id) => timers.delete(id),
    pending: () => timers.size,
    advance(ms) {
      nowMs += ms;
      for (const [id, t] of timers) {
        if (t.at <= nowMs && timers.delete(id)) t.fn();
      }
    },
  };
}

test('#270: createRenderCoalescer paints a burst at most twice per interval and flushes on demand', () => {
  assert.ok(STREAM_RENDER_INTERVAL_MS >= 16 && STREAM_RENDER_INTERVAL_MS <= 33, 'interval must stay within 16-33ms');
  const clock = createFakeClock();
  let paints = 0;
  const co = createRenderCoalescer({
    render: () => paints++,
    now: clock.now,
    setTimer: clock.setTimer,
    clearTimer: clock.clearTimer,
  });

  for (let i = 0; i < 100; i++) co.request();
  assert.equal(paints, 1, 'leading request paints at once; the other 99 coalesce');
  assert.equal(clock.pending(), 1, 'exactly one trailing timer is armed');
  assert.equal(co.isPending(), true);

  clock.advance(STREAM_RENDER_INTERVAL_MS);
  assert.equal(paints, 2, 'trailing timer paints the coalesced burst once');
  assert.equal(co.isPending(), false);

  // flush(): a pending repaint paints now (close / finish / cancel) and the timer is gone.
  co.request();
  assert.equal(paints, 2);
  assert.equal(co.flush(), true);
  assert.equal(paints, 3);
  assert.equal(clock.pending(), 0);
  assert.equal(co.flush(), false, 'flush without a pending repaint is a no-op');
  assert.equal(paints, 3);

  // notePainted(): a direct render by someone else satisfies the pending request.
  co.request();
  assert.equal(co.isPending(), true);
  co.notePainted();
  assert.equal(co.isPending(), false);
  clock.advance(1000);
  assert.equal(paints, 3, 'cancelled timer never fires');

  // cancel(): no paint after teardown.
  co.request();
  co.request();
  co.cancel();
  clock.advance(1000);
  assert.equal(paints, 4, 'only the leading paint ran');
});

test('#270: createStreamLineParser caps retained chars per unterminated line and keeps \\r overwrite', () => {
  assert.ok(MAX_STREAM_LINE_CHARS >= 4096);
  const events = [];
  const parse = createStreamLineParser((line, isErr, meta) => events.push({ line, isErr, ...meta }), { maxLineChars: 64 });

  // 50 KB with no terminator, delivered in 1 KB chunks.
  for (let i = 0; i < 50; i++) parse('a'.repeat(1024), false);
  assert.ok(events.length > 0, 'live previews still stream while the line is open');
  for (const ev of events) {
    assert.ok(ev.line.length <= 64 + 32, `retained line must stay capped, got ${ev.line.length}`);
    assert.equal(ev.final, false);
  }
  assert.ok(events.at(-1).line.startsWith('a'.repeat(64)));
  assert.ok(events.at(-1).line.includes('[line truncated]'), 'an overflowed line carries a visible marker');

  // The terminator finalizes the capped line; the next line is intact and unmarked.
  events.length = 0;
  parse('\nnext line\n', false);
  assert.equal(events[0].final, true);
  assert.equal(events[0].replace, true);
  assert.ok(events[0].line.includes('[line truncated]'));
  assert.deepEqual(
    { line: events[1].line, final: events[1].final, replace: events[1].replace },
    { line: 'next line', final: true, replace: false }
  );

  // `\r` progress overwrite is unchanged: each step replaces the live line, the last one is final.
  events.length = 0;
  parse('dl 10%\rdl 50%\rdl 100%\n', false);
  assert.deepEqual(
    events.map((e) => [e.line, e.replace, e.final]),
    [
      ['dl 10%', false, false],
      ['dl 50%', true, false],
      ['dl 100%', true, true],
    ]
  );

  // A cut that lands inside an ANSI sequence or a surrogate pair leaves no partial sequence behind.
  for (const [input, forbidden] of [
    ['abc\x1b[38;5;1', '\x1b'],
    ['abcdef\u{1F600}', '\ud83d'],
  ]) {
    const cut = [];
    const parseCut = createStreamLineParser((line, _e, meta) => meta.final && cut.push(line), { maxLineChars: 7 });
    parseCut(`${input}${'z'.repeat(40)}\n`, false);
    assert.equal(cut.length, 1);
    assert.ok(cut[0].endsWith('[line truncated]'));
    const body = cut[0].slice(0, cut[0].indexOf(' … [line truncated]'));
    assert.ok(!body.endsWith(forbidden) && !/\x1b\[[0-9;]*$/.test(body), `partial sequence leaked: ${JSON.stringify(cut[0])}`);
  }

  // A capped line that keeps growing does not re-emit the same preview on every chunk.
  const repeats = [];
  const parseRepeat = createStreamLineParser((line) => repeats.push(line), { maxLineChars: 8 });
  for (let i = 0; i < 20; i++) parseRepeat('y'.repeat(16), false);
  assert.ok(repeats.length <= 2, `capped preview re-emitted ${repeats.length} times`);
  parseRepeat('\n', false);
  assert.ok(repeats.at(-1).includes('[line truncated]'));

  // Default cap: a 1 MB unterminated line retains at most the cap.
  const big = [];
  const parseDefault = createStreamLineParser((line) => big.push(line.length));
  parseDefault('x'.repeat(1024 * 1024), false);
  assert.ok(Math.max(...big) <= MAX_STREAM_LINE_CHARS + 32);
});

test('#270: memoDerived caches only inside a frame; reuse frames keep the cache until the revision changes', () => {
  const state = { harnesses: [{ id: 'a' }], filter: '', selected: [0], spinIdx: 0 };
  let builds = 0;
  const get = (part = '', st = state) => memoDerived('unit', st, [part], () => ({ n: ++builds }));

  assert.notEqual(get(), get(), 'no caching outside a frame');
  assert.equal(builds, 2);

  builds = 0;
  let first;
  withDerivedFrame(state, {}, () => {
    first = get();
    assert.equal(get(), first, 'same key shares one build per frame');
    assert.notEqual(get('other'), first, 'a different key part builds its own value');
  });
  assert.equal(builds, 2);

  // Reuse frame + volatile-only changes (selection, spinner): zero builds.
  state.selected[0] = 3;
  state.spinIdx = 5;
  withDerivedFrame(state, { reuse: true }, () => assert.equal(get(), first));
  assert.equal(builds, 2);

  // Footer feedback is not a list input, even when navigation first adds it (#1214).
  setNavigationStatus(state, 'Filter cleared');
  withDerivedFrame(state, { reuse: true }, () => assert.equal(get(), first));
  clearNavigationStatus(state);
  withDerivedFrame(state, { reuse: true }, () => assert.equal(get(), first));

  // Normal frame: always starts empty.
  withDerivedFrame(state, {}, () => assert.notEqual(get(), first));
  assert.equal(builds, 3);

  // Reuse frame after a list input changed: scalar, identity, and in-place size changes all rebuild.
  for (const mutate of [
    () => (state.filter = 'q'),
    () => (state.harnesses = [...state.harnesses]),
    () => state.harnesses.push({ id: 'b' }),
  ]) {
    const before = builds;
    mutate();
    withDerivedFrame(state, { reuse: true }, () => get());
    assert.equal(builds, before + 1, `revision change must rebuild: ${mutate}`);
    withDerivedFrame(state, { reuse: true }, () => get());
    assert.equal(builds, before + 1, 'unchanged revision reuses again');
  }

  // A nested non-reuse frame drops the outer cache; invalidateDerived drops the retained one.
  withDerivedFrame(state, { reuse: true }, () => {
    const outer = get();
    withDerivedFrame(state, {}, () => assert.notEqual(get(), outer));
  });
  const beforeInvalidate = builds;
  invalidateDerived(state);
  withDerivedFrame(state, { reuse: true }, () => get());
  assert.equal(builds, beforeInvalidate + 1);

  // Not quiescent (a scan or version check may be writing harness fields in place): the frame
  // still dedupes its own calls, but it never reuses an older cache and is never reused itself.
  state.harnesses[0].latestVersion = '2.0.0'; // in-place write that no shallow signature can see
  let before = builds;
  withDerivedFrame(state, { reuse: true, quiescent: false }, () => assert.equal(get(), get()));
  assert.equal(builds, before + 1, 'non-quiescent frame must rebuild once');
  withDerivedFrame(state, { reuse: true, quiescent: false }, () => get());
  assert.equal(builds, before + 2, 'non-quiescent frames never reuse each other');
  withDerivedFrame(state, { reuse: true }, () => get());
  assert.equal(builds, before + 3, 'first quiescent frame after async work must rebuild');
  withDerivedFrame(state, { reuse: true }, () => get());
  assert.equal(builds, before + 3, 'quiescent frames reuse again');

  // Only the frame's state, or a registered filter variant of it, reads the cache.
  before = builds;
  withDerivedFrame(state, {}, () => {
    const own = get();
    assert.equal(get('', deriveFilterVariant(state, { doctor: 'all' })), own, 'registered variant shares the frame');
    assert.notEqual(get('', { ...state }), own, 'ad-hoc spread copy builds fresh');
    assert.notEqual(get('', { harnesses: [] }), own, 'unrelated state builds fresh');
  });
  assert.equal(builds, before + 3);
});

test('#270: one frame builds each derived tab list once across selection, chips, panel, and inspector', () => {
  const state = {
    tab: 0,
    filter: '',
    tabFilter: {},
    tabSort: {},
    selected: [0, 0, 0, 0],
    selectedKey: [null, null, null, null],
    harnesses: Array.from({ length: 300 }, (_, i) => ({
      id: `h${i}`,
      name: `Harness ${String(i).padStart(3, '0')}`,
      installed: true,
      category: 'Agent',
      updateStatus: 'up-to-date',
    })),
  };

  resetDerivedStats();
  let a;
  withDerivedFrame(state, {}, () => {
    a = getListForTab(state, 'installed');
    for (let i = 0; i < 7; i++) assert.equal(getListForTab(state, 'installed'), a);
    const variant = deriveFilterVariant(state, { installed: 'cli' });
    assert.equal(getInstalledUnifiedList(variant), getInstalledUnifiedList(state), 'variant shares the unified inventory');
    assert.notEqual(getListForTab(variant, 'installed'), a, 'a different tab filter is its own key');
  });
  const stats = getDerivedStats();
  assert.equal(a.length, 300);
  assert.equal(stats.byName.installedUnified, 1, 'unified inventory is built once per frame');
  assert.equal(stats.byName.listForTab, 2, 'one build per distinct filter');
  assert.ok(stats.hits >= 8);

  // Outside a frame the getters stay uncached, so handlers that mutate state read fresh lists.
  assert.notEqual(getListForTab(state, 'installed'), getListForTab(state, 'installed'));
});

test('#270: getVisibleSettingsRows uses prebuilt rows instead of a second full build', () => {
  const sm = createSettingsModalState({ theme: 'default', viewMode: 'full' }, []);
  const all = getSettingsRows(sm, 'default');
  const viaPrebuilt = getVisibleSettingsRows(sm, 'default', all);
  assert.deepEqual(viaPrebuilt, getVisibleSettingsRows(sm, 'default'));
  assert.ok(viaPrebuilt.length > 0);
  for (const row of viaPrebuilt) assert.ok(all.includes(row), 'visible rows are the prebuilt row objects');
});

function makeHarness(i) {
  return {
    id: `agent-${i}`,
    name: `Agent ${String(i).padStart(2, '0')}`,
    vendor: 'Test',
    category: 'Agent',
    installed: true,
    installedVersion: '1.0.0',
    latestVersion: i === 0 ? '1.1.0' : '1.0.0',
    updateStatus: i === 0 ? 'outdated' : 'up-to-date',
    health: 'ok',
    source: 'npm',
    activePath: `/usr/local/bin/agent-${i}`,
    inPath: true,
    updateAction: { cmd: `agent-${i}`, args: ['update'], label: `agent-${i} update` },
  };
}

async function startTui(updateHostHarness, overrides = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = 110;
  stdout.rows = 30;
  const writes = [];
  stdout.on('data', (chunk) => writes.push(chunk.toString('utf8')));
  const harnesses = () => Array.from({ length: 12 }, (_, i) => makeHarness(i));
  const ctl = await runTui({
    stdin,
    stdout,
    signalTarget: new EventEmitter(),
    env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
    exitFn: () => {},
    escapeCodeTimeout: 5,
    services: {
      configFileExists: () => true,
      loadConfig: () => ({
        theme: 'default',
        viewMode: 'full',
        noColor: true,
        reducedMotion: true,
        welcomeCompleted: true,
        lastSeenVersion: '9.9.9',
      }),
      saveConfig: () => {},
      saveConfigSafe: () => ({ ok: true }),
      replaceConfigSafe: () => ({ ok: true }),
      loadWslCache: () => new Map(),
      resolveIconMode: () => 'unicode',
      attachDiskFootprints: async () => {},
      scanHostHarnessesFast: async () => ({ harnesses: harnesses(), artifacts: [] }),
      scanHostHarnesses: async () => ({ harnesses: harnesses(), artifacts: [] }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      scanWslDistro: async () => ({ harnesses: [], lsps: [] }),
      scanDesktopApps: async () => ({ apps: [] }),
      scanRunningProcesses: async () => ({
        totalAiRamBytes: 0,
        wslVm: { running: false, ramBytes: 0 },
        activeProcesses: [],
        byHarness: new Map(),
        byApp: new Map(),
      }),
      scanInstalledUtilitiesAsync: async () => [],
      scanEcosystem: async () => ({ mcpServers: [], skills: [], hooks: [], configs: [], lsps: [] }),
      checkLatestVersions: async () => {},
      checkUtilityLatestVersions: async () => {},
      checkSelfUpdate: async () => ({ updateAvailable: false, currentVersion: '2.8.1' }),
      refreshRemoteRegistry: async () => ({ ok: true, cached: true, registry: null }),
      updateHostHarness,
      ...overrides,
    },
  });
  await ctl.waitForBackgroundHydration?.();
  await sleep(40);
  const stop = () => {
    ctl.exitAltScreen({ skipTty: true });
    stdin.destroy();
    stdout.destroy();
  };
  return { ctl, stdin, stdout, writes, stop };
}

test('#270: runTui coalesces a 400-line burst into a few repaints, drops no line, keeps \\r progress and [x] cancel', async () => {
  const BURST = 400;
  let release;
  const gate = new Promise((r) => (release = r));
  let burstDone = false;
  let markBurstDone;
  const burstSeen = new Promise((r) => (markBurstDone = r));
  let abortSeenAtMs = null;

  const tui = await startTui(async (_harness, onLine, opts) => {
    const signal = opts?.signal;
    onLine('$ agent-0 update', false, { replace: false, stream: 'meta', final: true, isCommandEcho: true });
    const parse = createStreamLineParser(onLine);
    // One stdout chunk with 400 lines, as a noisy installer delivers it.
    parse(Array.from({ length: BURST }, (_, i) => `burst-line-${i}`).join('\n') + '\n', false);
    parse('fetch 10%\rfetch 55%\rfetch 100%\n', false);
    burstDone = true;
    markBurstDone();
    const cancelled = await new Promise((resolve) => {
      signal?.addEventListener('abort', () => {
        abortSeenAtMs = Date.now();
        onLine('\n⊘ Cancelling process tree…', true, { replace: false, stream: 'meta', final: true });
        resolve(true);
      }, { once: true });
      gate.then(() => resolve(false));
    });
    if (cancelled) {
      onLine('⊘ Command cancelled by user.', true, { replace: false, stream: 'meta', final: true });
      return { ok: false, cancelled: true, code: null };
    }
    return { ok: true, code: 0, cancelled: false };
  });
  const { ctl, stdin, writes } = tui;

  try {
    const paintsBefore = writes.length;
    resetDerivedStats();
    stdin.write('u');
    await Promise.race([burstSeen, sleep(1000)]);
    assert.equal(burstDone, true, 'update command must start streaming');
    const modal = ctl.state.modal;
    assert.ok(modal?.running, 'log modal is open and running');

    // State is mutated at once in onLine: every line is retained before any timer fires.
    const plain = modal.lines.map((l) => stripAnsi(l));
    for (let i = 0; i < BURST; i++) {
      assert.ok(plain.some((l) => l.includes(`burst-line-${i}`) && l.endsWith(`burst-line-${i}`)), `line ${i} was dropped`);
    }
    assert.ok(plain.some((l) => l.includes('fetch 100%')), '\\r progress keeps the final value');
    assert.ok(!plain.some((l) => l.includes('fetch 10%') || l.includes('fetch 55%')), '\\r progress overwrites earlier steps');

    // The trailing coalesced repaint shows the newest output without any further input.
    await sleep(STREAM_RENDER_INTERVAL_MS * 3);
    const burstPaints = writes.length - paintsBefore;
    assert.ok(burstPaints >= 1, 'burst must repaint');
    assert.ok(burstPaints <= 12, `400 lines must coalesce into a few repaints, got ${burstPaints} writes`);
    assert.ok(stripAnsi(writes.slice(paintsBefore).join('')).includes('fetch 100%'), 'trailing repaint shows the last line');
    const streamStats = getDerivedStats();
    assert.ok(
      (streamStats.byName.installedUnified || 0) <= 3,
      `stream repaints must reuse derived lists, got ${JSON.stringify(streamStats.byName)}`
    );

    // [x] cancel stays responsive: abort reaches the command and the cancel notice paints without waiting.
    const cancelPaintsBefore = writes.length;
    const pressedAt = Date.now();
    stdin.write('x');
    for (let i = 0; i < 100 && !ctl.state.modal?.done; i++) await sleep(5);
    assert.ok(abortSeenAtMs !== null && abortSeenAtMs - pressedAt < 500, 'abort signal must reach the running command promptly');
    assert.equal(ctl.state.modal.done, true);
    assert.equal(ctl.state.modal.cancelled, true);
    assert.equal(ctl.state.modal.ok, false);
    const afterCancel = stripAnsi(writes.slice(cancelPaintsBefore).join(''));
    assert.ok(afterCancel.includes('cancelled') || afterCancel.includes('Cancelled'), 'cancel outcome is painted at finish');
    assert.ok(ctl.state.modal.lines.some((l) => stripAnsi(l).includes('Command cancelled by user.')));
  } finally {
    release();
    tui.stop();
  }
});

test('#270: runTui finish flushes the pending coalesced repaint so the final frame holds the last streamed line', async () => {
  const tui = await startTui(async (_harness, onLine) => {
    onLine('$ agent-0 update', false, { replace: false, stream: 'meta', final: true, isCommandEcho: true });
    const parse = createStreamLineParser(onLine);
    parse('first\n', false);
    // These lines land inside the coalescing window and the command finishes before the timer fires.
    parse('second\nlast-line-before-exit\n', false);
    return { ok: true, code: 0, cancelled: false };
  });
  try {
    const before = tui.writes.length;
    tui.stdin.write('u');
    // Shorter than the coalescing interval: only the finish-time render can paint the last line.
    for (let i = 0; i < 100 && !tui.ctl.state.modal?.done; i++) await new Promise((r) => setImmediate(r));
    assert.equal(tui.ctl.state.modal?.done, true);
    const painted = stripAnsi(tui.writes.slice(before).join(''));
    assert.ok(painted.includes('last-line-before-exit'), 'finish must paint every buffered line at once');
    assert.deepEqual(
      tui.ctl.state.modal.lines.map((l) => stripAnsi(l).trim()).filter((l) => /first|second|last-line/.test(l)),
      ['first', 'second', 'last-line-before-exit']
    );
  } finally {
    tui.stop();
  }
});

test('#270: runTui spinner-tick repaints and keypress navigation do zero derived list rebuilds', async () => {
  const tui = await startTui(async () => ({ ok: true, code: 0, cancelled: false }));
  const { ctl, stdin } = tui;
  try {
    // A normal frame builds each derived view at most once, however many consumers read it.
    resetDerivedStats();
    ctl.render();
    const frame = getDerivedStats();
    assert.equal(frame.byName.installedUnified, 1, `one unified build per frame: ${JSON.stringify(frame.byName)}`);
    assert.equal(frame.byName.ecosystemBaseRows, 1, `one ecosystem base build per frame: ${JSON.stringify(frame.byName)}`);
    assert.ok(frame.hits > 0, 'consumers share the frame-local views');

    // Spinner tick: state.spinIdx changes, then the same repaint the 120ms timer issues.
    resetDerivedStats();
    for (let i = 0; i < 5; i++) {
      ctl.state.spinIdx = (ctl.state.spinIdx + 1) % 4;
      ctl.render({ reuseDerived: true });
    }
    assert.equal(getDerivedStats().builds, 0, `spinner ticks must not rebuild: ${JSON.stringify(getDerivedStats().byName)}`);
    assert.ok(getDerivedStats().hits > 0);

    // Keypress navigation: j / k / PageDown / Home / End move the selection with zero rebuilds.
    resetDerivedStats();
    const slot = 0;
    assert.equal(ctl.state.selected[slot], 0);
    stdin.write('j');
    await sleep(20);
    assert.equal(ctl.state.selected[slot], 1, 'j moves the selection down');
    stdin.write('j');
    await sleep(20);
    stdin.write('k');
    await sleep(20);
    assert.equal(ctl.state.selected[slot], 1);
    stdin.write('\x1b[6~'); // PageDown
    await sleep(30);
    assert.equal(ctl.state.selected[slot], 9);
    stdin.write('\x1b[F'); // End
    await sleep(30);
    assert.equal(ctl.state.selected[slot], 11, 'End selects the last row');
    stdin.write('\x1b[H'); // Home
    await sleep(30);
    assert.equal(ctl.state.selected[slot], 0);
    assert.equal(getDerivedStats().builds, 0, `navigation must not rebuild: ${JSON.stringify(getDerivedStats().byName)}`);

    // A real state change still rebuilds: the filter narrows the list on the next frame.
    resetDerivedStats();
    stdin.write('/');
    await sleep(20);
    stdin.write('Agent 07');
    await sleep(40);
    assert.equal(ctl.state.filter, 'Agent 07');
    assert.ok(getDerivedStats().builds > 0, 'a changed filter must rebuild');
    const filtered = getListForTab(ctl.state, ctl.state.tab);
    assert.deepEqual(filtered.map((h) => h.name), ['Agent 07']);

    // In-flight async data work (busy/loading) disables reuse: in-place writes must show up.
    stdin.write('\x1b');
    // A bare ESC is held for the escape-sequence disambiguation timeout; poll, do not race it.
    for (let i = 0; i < 400 && ctl.state.filter !== ''; i++) await sleep(5);
    assert.equal(ctl.state.filter, '');
    ctl.render();
    ctl.state.busy = true;
    ctl.state.harnesses[3].name = 'Renamed In Place';
    resetDerivedStats();
    ctl.render({ reuseDerived: true });
    assert.ok(getDerivedStats().builds > 0, 'a busy frame must rebuild even when reuse is requested');
    stdin.write('j');
    await sleep(20);
    assert.ok(getDerivedStats().byName.installedUnified >= 2, 'navigation while busy rebuilds too');
    ctl.state.busy = false;
    resetDerivedStats();
    ctl.render({ reuseDerived: true });
    assert.ok(getDerivedStats().builds > 0, 'the first quiescent frame after async work rebuilds');
    assert.ok(getListForTab(ctl.state, 'installed').some((h) => h.name === 'Renamed In Place'));
    resetDerivedStats();
    ctl.render({ reuseDerived: true });
    assert.equal(getDerivedStats().builds, 0, 'then quiescent frames reuse again');

    // Reuse frames notice replaced data: a new harness array rebuilds once, then is reused.
    resetDerivedStats();
    ctl.state.harnesses = ctl.state.harnesses.filter((h) => h.id !== 'agent-7');
    ctl.render({ reuseDerived: true });
    assert.ok(getDerivedStats().builds > 0, 'replaced harness array must rebuild even in a reuse frame');
    resetDerivedStats();
    ctl.render({ reuseDerived: true });
    assert.equal(getDerivedStats().builds, 0);
  } finally {
    tui.stop();
  }
});

test('#486 closing one TUI during a scan leaves the next session and its input handlers independent', async (t) => {
  let releaseScan;
  let scanStarted;
  const started = new Promise((resolve) => { scanStarted = resolve; });
  const pending = new Promise((resolve) => { releaseScan = resolve; });
  let holdScan = false;
  const first = await startTui(undefined, {
    scanHostHarnesses: async () => {
      if (!holdScan) return { harnesses: [makeHarness(0)], artifacts: [] };
      scanStarted();
      return pending;
    },
  });
  t.after(() => { releaseScan({ harnesses: [], artifacts: [] }); first.stop(); });
  holdScan = true;
  const refreshing = first.ctl.refreshAll();
  await started;
  first.ctl.exit(0);
  assert.equal(await first.ctl.waitForExit(), 0);
  const writesAtExit = first.writes.length;

  const second = await startTui();
  t.after(second.stop);
  releaseScan({ harnesses: [makeHarness(99)], artifacts: [] });
  await refreshing;
  assert.equal(first.writes.length, writesAtExit);
  assert.deepEqual(first.ctl.state.harnesses.map((row) => row.id), [makeHarness(0).id]);
  assert.equal(second.ctl.state.harnesses.length, 12);
  const writesBeforeResize = second.writes.length;
  first.stdout.columns = 78;
  first.stdout.emit('resize');
  assert.equal(first.stdout.listenerCount('resize'), 0);
  assert.equal(first.writes.length, writesAtExit);
  assert.equal(second.writes.length, writesBeforeResize);
  second.stdout.columns = 78;
  second.stdout.emit('resize');
  assert.ok(second.writes.length > writesBeforeResize);
  assert.equal(first.writes.length, writesAtExit);
});
