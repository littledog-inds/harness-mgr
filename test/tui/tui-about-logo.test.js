// #733: littledog portrait, animation frames, and clickable links in the About modal.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  ABOUT_LOGO_CYCLE,
  ABOUT_LOGO_FRAMES,
  ABOUT_LOGO_HEIGHT,
  ABOUT_LOGO_WIDTH,
  aboutLogoFrame,
  aboutLogoFrameKey,
  renderAboutLogo,
  rgbTo256,
} from '../../src/tui/about-logo.js';
import { advanceAboutAnimation, createAboutAnimator } from '../../src/tui/about-animation.js';
import {
  ABOUT_LOGO_MIN_COLS,
  ABOUT_SIDE_BY_SIDE_MIN_COLS,
  buildAboutInfo,
  buildAboutModal,
  formatAboutClipboardText,
  getAboutLinks,
  getFocusableAboutLinkIds,
  getPackageLinks,
  toSafeHttpsUrl,
} from '../../src/tui/about.js';
import { renderFrame } from '../../src/tui/render.js';
import { createInitialTuiState, getEffectiveUi, getTopActiveModal } from '../../src/tui/state.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { buildOpenExternalInvocation } from '../../src/platform.js';
import { getIconMode, isColorEnabled, setColorEnabled, setIconMode, stripAnsi, theme, visibleLength } from '../../src/ansi.js';

const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const HALF_BLOCKS = /[▀▄█]/;
const OSC8_OPEN = /\x1b\]8;;https:\/\/[^\x07]+\x07/g;

function useMode(icons, color) {
  setIconMode(icons);
  setColorEnabled(color);
}

function fixedInfo(overrides = {}) {
  return {
    ...buildAboutInfo({
      appVersion: '9.9.9',
      installDir: '/opt/hm',
      configDir: '/opt/hm-config',
      cacheDir: '/opt/hm-cache',
      backupDir: '/opt/hm-backups',
      installMode: 'npm',
      wslInfo: null,
    }),
    ...overrides,
  };
}

function render(am, cols, rows = 40, opts = {}) {
  const meta = {};
  const lines = buildAboutModal({ scroll: 0, ...am }, null, cols, rows, meta, opts);
  return { lines, text: lines.map(stripAnsi), raw: lines.join('\n'), meta };
}

// ---------------------------------------------------------------- logo module

test('#733 logo: every mode has fixed height and exact width', () => {
  useMode('unicode', true);
  for (const mode of /** @type {const} */ (['truecolor', '256', 'ascii'])) {
    for (let tick = 0; tick < ABOUT_LOGO_CYCLE; tick++) {
      const lines = renderAboutLogo({ mode, tick });
      assert.equal(lines.length, ABOUT_LOGO_HEIGHT, `${mode} height`);
      for (const l of lines) assert.equal(visibleLength(l), ABOUT_LOGO_WIDTH, `${mode} tick ${tick}: ${JSON.stringify(stripAnsi(l))}`);
    }
  }
});

test('#733 logo: truecolor and 256-color use quadrant blocks, contour dots, and hairline on the teal field; every line resets', () => {
  const tc = renderAboutLogo({ mode: 'truecolor' });
  assert.ok(tc.some((l) => HALF_BLOCKS.test(l)));
  assert.ok(tc.some((l) => /[▖▗▘▝▚▞▙▟▛▜]/.test(l)), 'uses 2x2 Unicode quadrant blocks');
  assert.ok(tc.some((l) => l.includes('·')), 'includes subtle silhouette contour dots');
  assert.equal(stripAnsi(tc.at(-2)).trim(), '─'.repeat(ABOUT_LOGO_WIDTH - 4), 'teal hairline divider above wordmark');
  assert.match(tc.join(''), /48;2;2;56;68/, 'deep teal #023844 background');
  assert.match(tc.at(-1), /\x1b\[0;3;/, 'italic wordmark');
  assert.equal(stripAnsi(tc.at(-1)).trim(), 'littledog industries');
  const c256 = renderAboutLogo({ mode: '256' });
  assert.doesNotMatch(c256.join(''), /[34]8;2;/, 'no 24-bit codes in 256-color mode');
  assert.match(c256.join(''), /48;5;23m/, 'teal maps to xterm-256 index 23');
  for (const l of [...tc, ...c256]) assert.ok(l.endsWith('\x1b[0m'), 'line ends with a reset so color never leaks');
});

test('#733 logo: ASCII fallback is plain printable ASCII with no escapes', () => {
  for (const tick of [0, 5, 18, 26]) {
    const lines = renderAboutLogo({ mode: 'ascii', tick });
    for (const l of lines) assert.match(l, /^[\x20-\x7e]+$/);
    assert.deepEqual(lines, renderAboutLogo({ mode: 'ascii', tick: 0 }), 'ASCII art never animates');
  }
  assert.ok(renderAboutLogo({ mode: 'ascii' }).some((l) => l.includes('(o)')));
  // An unknown mode falls back to ASCII rather than emitting escapes.
  assert.doesNotMatch(renderAboutLogo({ mode: /** @type {any} */ ('bogus') }).join(''), /\x1b/);
});

test('#733 logo: 2-4 sprite frames: blink, ear perk + nose twitch, and a wordmark shimmer sweep', () => {
  assert.ok(ABOUT_LOGO_FRAMES.length >= 2 && ABOUT_LOGO_FRAMES.length <= 4);
  const seen = new Set();
  for (let t = 0; t < ABOUT_LOGO_CYCLE; t++) seen.add(aboutLogoFrame(t).sprite);
  assert.deepEqual([...seen].sort(), [...ABOUT_LOGO_FRAMES].sort());

  const base = renderAboutLogo({ mode: 'truecolor', tick: 15 });
  const blink = renderAboutLogo({ mode: 'truecolor', tick: 18 });
  const perk = renderAboutLogo({ mode: 'truecolor', tick: 26 });
  assert.equal(aboutLogoFrame(18).sprite, 'blink');
  assert.equal(aboutLogoFrame(26).sprite, 'perk');
  const diffRows = (a, b) => a.map((l, i) => (l === b[i] ? -1 : i)).filter((i) => i >= 0);
  assert.deepEqual(diffRows(base, blink), [6], 'blink only changes the eye row');
  assert.deepEqual(diffRows(base, perk), [0, 7, 8], 'perk changes the ear tip and the nose');

  // The shimmer walks left to right across the wordmark, then rests.
  const shimmerCols = [];
  for (let t = 0; t < ABOUT_LOGO_CYCLE; t++) {
    const s = aboutLogoFrame(t).shimmer;
    if (s !== null) shimmerCols.push(s);
  }
  assert.ok(shimmerCols.length >= 4);
  assert.deepEqual(shimmerCols, [...shimmerCols].sort((a, b) => a - b));
  assert.notEqual(renderAboutLogo({ mode: 'truecolor', tick: 2 }).at(-1), renderAboutLogo({ mode: 'truecolor', tick: 6 }).at(-1));
  assert.match(renderAboutLogo({ mode: 'truecolor', tick: 4 }).at(-1), /\x1b\[0;1;3;38;2;255;255;255/);
});

test('#733 logo: ticks wrap and junk ticks render the base frame', () => {
  assert.equal(aboutLogoFrameKey(ABOUT_LOGO_CYCLE + 18), aboutLogoFrameKey(18));
  assert.equal(aboutLogoFrameKey(-ABOUT_LOGO_CYCLE + 26), aboutLogoFrameKey(26));
  for (const junk of [NaN, Infinity, undefined, null, '7x']) {
    assert.deepEqual(renderAboutLogo({ mode: 'truecolor', tick: /** @type {any} */ (junk) }), renderAboutLogo({ mode: 'truecolor', tick: 0 }));
  }
});

test('#733 logo: rgbTo256 keeps hue and sends near-neutrals to the gray ramp', () => {
  assert.equal(rgbTo256([5, 57, 66]), 23);
  assert.equal(rgbTo256([0, 0, 0]), 16);
  assert.equal(rgbTo256([255, 255, 255]), 231);
  assert.equal(rgbTo256([27, 22, 20]), 234);
  assert.equal(rgbTo256([128, 128, 128]), 244);
  assert.equal(rgbTo256([300, -5, 128]), rgbTo256([255, 0, 128]));
});

// ---------------------------------------------------------------- URL safety

test('#733 links: toSafeHttpsUrl accepts only clean https URLs', () => {
  assert.equal(toSafeHttpsUrl('https://github.com/littledog-inds'), 'https://github.com/littledog-inds');
  assert.equal(toSafeHttpsUrl('https://example.test/a#readme'), 'https://example.test/a#readme');
  for (const bad of [
    'http://example.test/',
    'javascript:alert(1)',
    'file:///etc/passwd',
    'https://user:pw@example.test/',
    'https://token@example.test/',
    'https://example.test/a b',
    'https://example.test/\x1b]8;;evil\x07',
    'https://example.test/\u0085',
    '--help',
    'C:\\Windows\\system32\\calc.exe',
    `https://example.test/${'a'.repeat(2100)}`,
    '',
    null,
    42,
  ]) {
    assert.equal(toSafeHttpsUrl(bad), null, JSON.stringify(bad));
  }
});

test('#733 links: the org link is derived from a GitHub repository URL only', () => {
  assert.equal(getPackageLinks({ repository: 'git+https://github.com/acme-org/tool.git' }).org, 'https://github.com/acme-org');
  assert.equal(getPackageLinks({ repository: { url: 'https://gitlab.example/acme/tool' } }).org, '');
  assert.equal(getPackageLinks({ repository: 'https://github.com/' }).org, '');
  assert.equal(getPackageLinks({ repository: 'https://github.com/bad_owner!/x' }).org, '');
  assert.equal(getPackageLinks({}).org, '');
  const info = fixedInfo();
  assert.match(info.org, /^https:\/\/github\.com\/[A-Za-z0-9-]+$/);
  assert.ok(formatAboutClipboardText(info, null).includes(`Org: ${info.org}`));
  assert.deepEqual(getFocusableAboutLinkIds(info), ['repo', 'docs', 'issues', 'org']);
});

test('#733 links: an unsafe link renders as plain text and is never focusable or clickable', () => {
  useMode('unicode', true);
  const info = fixedInfo({ issues: 'http://insecure.test/issues', org: '' });
  assert.deepEqual(getFocusableAboutLinkIds(info), ['repo', 'docs']);
  assert.equal(getAboutLinks(info).find((l) => l.id === 'issues')?.url, null);
  const f = render({ info }, 110);
  const issuesRow = f.text.find((line) => /\bIssues\s/.test(line));
  assert.equal(issuesRow?.match(/\bIssues\s+(\S+)/)?.[1], info.issues);
  assert.ok(!f.meta.links.some((l) => l.id === 'issues' || l.id === 'org'));
  assert.ok(!f.text.some((l) => /\bOrg\b/.test(l)), 'an empty org hides its row');
  assert.doesNotMatch(f.raw, /\x1b\]8;;http:/);
});

// ---------------------------------------------------------------- layout

test('#733 layout: side by side from 68 cols, stacked from 64, wordmark only below 64', () => {
  useMode('unicode', true);
  assert.equal(ABOUT_SIDE_BY_SIDE_MIN_COLS, 68);
  assert.equal(ABOUT_LOGO_MIN_COLS, 64);
  const info = fixedInfo();
  for (const cols of [40, 50, 60, 63, 64, 66, 67, 68, 69, 80, 110, 200]) {
    const f = render({ info }, cols);
    for (const l of f.lines) assert.ok(visibleLength(l) <= cols, `${cols}: overflow ${JSON.stringify(stripAnsi(l))}`);
    const titleRow = f.text.findIndex((l) => l.includes('harness-mgr (hm) v9.9.9'));
    const wordRow = f.text.findIndex((l) => l.includes('littledog industries'));
    const hasArt = f.text.some((l) => HALF_BLOCKS.test(l));
    if (cols >= 68) {
      assert.ok(hasArt, `${cols}: portrait`);
      assert.ok(f.text[1].includes('harness-mgr (hm)') && HALF_BLOCKS.test(f.text[1]), `${cols}: portrait beside the title`);
    } else if (cols >= 64) {
      assert.ok(hasArt, `${cols}: portrait`);
      assert.ok(wordRow < titleRow, `${cols}: portrait stacked above the details`);
      assert.ok(!HALF_BLOCKS.test(f.text[titleRow]));
    } else {
      assert.ok(!hasArt, `${cols}: no portrait`);
      assert.ok(f.text.some((l) => l.includes('by littledog industries')), `${cols}: wordmark`);
      assert.equal(f.meta.animated, false);
    }
  }
});

test('#733 layout: ASCII mode and NO_COLOR use the ASCII portrait with no escapes or OSC 8', () => {
  const info = fixedInfo();
  useMode('ascii', true);
  let f = render({ info, focusedLink: 'docs' }, 110);
  for (const l of f.text) assert.match(l, /^[\x20-\x7e]*$/, `non-ASCII: ${l}`);
  assert.ok(f.text.some((l) => l.includes('(o)')));
  assert.doesNotMatch(f.raw, /\x1b\]8;/);
  assert.ok(f.text.some((l) => l.includes('>Docs')), 'ASCII focus marker');
  assert.equal(f.meta.animated, false);

  useMode('unicode', false);
  f = render({ info, focusedLink: 'docs' }, 110);
  assert.doesNotMatch(f.raw, /\x1b/, 'NO_COLOR: zero escape sequences');
  assert.ok(f.text.some((l) => l.includes('(o)')));
  assert.ok(f.text.some((l) => l.includes('▸Docs')), 'focus stays visible without color');
  assert.equal(f.meta.animated, false);
});

test('#733 layout: OSC 8 wraps each link with color on and leaves widths unchanged', () => {
  useMode('unicode', true);
  const info = fixedInfo();
  for (const cols of [60, 66, 110]) {
    const f = render({ info }, cols);
    const targets = [...f.raw.matchAll(OSC8_OPEN)].map((m) => m[0].slice(5, -1));
    for (const l of getAboutLinks(info)) assert.ok(targets.includes(l.url), `${cols}: OSC 8 for ${l.id}`);
    for (const line of f.lines) assert.ok(visibleLength(line) <= cols);
    assert.equal((f.raw.match(/\x1b\]8;;\x07/g) || []).length, targets.length, 'every OSC 8 link is closed');
  }
  // A narrow value column wraps a URL; every wrapped piece links to the same target.
  const narrow = render({ info: fixedInfo({ repo: 'https://github.com/littledog-inds/a-very-long-repository-name-that-wraps' }) }, 40);
  const repoHits = narrow.meta.links.filter((l) => l.id === 'repo');
  assert.ok(repoHits.length >= 2);
  assert.equal(new Set(repoHits.map((h) => h.row)).size, repoHits.length);
});

test('#733 layout: color depth falls back to 256 colors', () => {
  useMode('unicode', true);
  const f = render({ info: fixedInfo() }, 110, 40, { colorDepth: '256' });
  assert.match(f.raw, /48;5;23m/);
  assert.doesNotMatch(f.raw, /48;2;5;57;66/);
});

// ---------------------------------------------------------------- reduced motion

test('#733 motion: reducedMotion pins the static frame and reports no animation', () => {
  useMode('unicode', true);
  const info = fixedInfo();
  const still = render({ info, animTick: 0 }, 110, 40, { reducedMotion: true });
  assert.equal(still.meta.animated, false);
  for (let t = 0; t < ABOUT_LOGO_CYCLE; t++) {
    assert.equal(render({ info, animTick: t }, 110, 40, { reducedMotion: true }).raw, still.raw, `tick ${t}`);
  }
  const moving = render({ info, animTick: 18 }, 110, 40);
  assert.equal(moving.meta.animated, true);
  assert.notEqual(moving.raw, render({ info, animTick: 15 }, 110, 40).raw);
});

test('#733 motion: no animation once the portrait is scrolled out of view', () => {
  useMode('unicode', true);
  const info = fixedInfo();
  assert.equal(render({ info, scroll: 0 }, 66, 12).meta.animated, true);
  assert.equal(render({ info, scroll: 99 }, 66, 12).meta.animated, false);
});

// ---------------------------------------------------------------- animator

function fakeClock() {
  const timers = new Map();
  let next = 1;
  return {
    timers,
    setIntervalFn: (fn, ms) => {
      const id = next++;
      timers.set(id, { fn, ms });
      return id;
    },
    clearIntervalFn: (id) => timers.delete(id),
    fire: () => [...timers.values()].forEach((t) => t.fn()),
  };
}

test('#733 animator: starts once, repaints only on visible changes, and stops on close', () => {
  const clock = fakeClock();
  const state = { aboutModal: { animTick: 0 } };
  let repaints = 0;
  let scheduled = 0;
  const anim = createAboutAnimator({
    state,
    repaint: () => repaints++,
    setIntervalFn: clock.setIntervalFn,
    clearIntervalFn: clock.clearIntervalFn,
    schedule: (start) => {
      scheduled++;
      start();
    },
  });
  assert.equal(anim.running, false);
  anim.sync(true);
  anim.sync(true);
  assert.equal(clock.timers.size, 1, 'one timer, however often a frame paints');
  assert.equal(scheduled, 1);
  assert.equal([...clock.timers.values()][0].ms, 250, 'low FPS');

  for (let i = 0; i < ABOUT_LOGO_CYCLE; i++) clock.fire();
  assert.equal(state.aboutModal.animTick, 0, 'a full cycle wraps');
  assert.ok(repaints > 0 && repaints < ABOUT_LOGO_CYCLE, `idle ticks skip the repaint (${repaints})`);

  anim.sync(false);
  assert.equal(anim.running, false);
  assert.equal(clock.timers.size, 0, 'closing clears the timer on the next paint');
  anim.stop();

  anim.sync(true);
  state.aboutModal = null;
  clock.fire();
  assert.equal(clock.timers.size, 0, 'a tick after close stops the timer itself');
});

test('#733 animator: advanceAboutAnimation is a no-op without an open modal', () => {
  assert.equal(advanceAboutAnimation({ aboutModal: null }), false);
  const state = { aboutModal: { animTick: 17 } };
  assert.equal(advanceAboutAnimation(state), true, 'tick 18 blinks');
  assert.equal(state.aboutModal.animTick, 18);
});

// ---------------------------------------------------------------- TUI wiring

function harness({ cols = 110, rows = 32 } = {}) {
  const state = createInitialTuiState({});
  const calls = { opened: [], notices: [] };
  const runtime = { lastCols: cols, lastRows: rows, lastHitMap: {}, exited: false, pendingReleaseNotesReqId: 0 };
  const core = {
    stdout: { columns: cols, rows },
    render: () => {},
    setNotice: (level, text) => calls.notices.push({ level, text }),
    copyTextToClipboard: () => {},
    isSmallTerminal: () => false,
    triggerExit: () => {},
    clearToastTimer: () => {},
    releaseNotesTracker: { invalidate: () => {} },
  };
  const services = {
    openExternalTarget: (t) => {
      calls.opened.push(t);
      return true;
    },
    checkSelfUpdate: async () => null,
    loadConfig: () => state.config,
  };
  const actions = { ...createTuiActions({ state, runtime, services, core }) };
  const ctx = { state, runtime, services, core, actions, actionMenu: { openActionMenu: () => {}, confirmDedupeSelection: () => {} } };
  const press = createKeypressHandler(ctx);
  const frame = () => {
    const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
    const out = renderFrame(state, cols, rows, hitMap);
    runtime.lastHitMap = hitMap;
    return { lines: out.split('\n'), hitMap };
  };
  const key = async (str, name = str, extra = {}) => {
    await press(str, { name, ...extra });
    await new Promise((r) => setImmediate(r));
    frame();
  };
  const click = (col, row) => createMouseHandler(ctx)({ btn: 0, col, row });
  return { state, runtime, calls, actions, frame, key, click };
}

test('#733 TUI: render publishes link hit boxes and the animation flag', () => {
  useMode('unicode', true);
  const h = harness();
  h.actions.openAboutModal();
  let { hitMap, lines } = h.frame();
  assert.equal(hitMap.aboutAnimated, true);
  assert.deepEqual(hitMap.aboutLinkHits.map((l) => l.id), ['repo', 'docs', 'issues', 'org']);
  for (const hit of hitMap.aboutLinkHits) {
    // The hit box covers exactly the URL text on screen (1-based columns and rows).
    const plain = stripAnsi(lines[hit.row - 1]);
    const shown = [...plain].slice(hit.startCol - 1, hit.endCol).join('');
    assert.ok(hit.url.replace(/^https:\/\//, '').startsWith(shown), `${hit.id}: ${shown}`);
    assert.ok(hit.startCol >= hitMap.aboutBounds.startCol && hit.endCol <= hitMap.aboutBounds.endCol);
  }

  h.state.effectiveUi = { ...getEffectiveUi(h.state), reducedMotion: true };
  ({ hitMap } = h.frame());
  assert.equal(hitMap.aboutAnimated, false, 'reducedMotion: zero animation timer');

  h.state.aboutModal = null;
  ({ hitMap } = h.frame());
  assert.equal(hitMap.aboutAnimated, undefined, 'closed modal: zero animation timer');
});

for (const [cols, rows] of [[110, 32], [66, 40], [60, 24]]) {
  test(`#733 TUI: clicking each link at ${cols}x${rows} opens it and keeps About open`, async () => {
    useMode('unicode', true);
    const h = harness({ cols, rows });
    h.actions.openAboutModal();
    h.frame();
    h.state.mouseEnabled = true;
    const hits = h.runtime.lastHitMap.aboutLinkHits;
    assert.ok(hits.length >= 4);
    for (const hit of hits) {
      await h.click(hit.endCol, hit.row);
      assert.equal(h.calls.opened.at(-1), hit.url);
      assert.equal(h.state.aboutModal?.focusedLink, hit.id);
      h.frame();
    }
    assert.ok(h.calls.notices.every((n) => n.level === 'info'));
    // A click inside the box that misses every link neither opens nor closes.
    const before = h.calls.opened.length;
    const hit = h.runtime.lastHitMap.aboutLinkHits[0];
    await h.click(hit.startCol - 2, hit.row);
    assert.equal(h.calls.opened.length, before);
    assert.equal(getTopActiveModal(h.state), 'about');
  });
}

test('#733 TUI: Tab / Shift+Tab cycle link focus and Enter opens the focused link', async () => {
  useMode('unicode', true);
  const h = harness();
  h.actions.openAboutModal();
  h.frame();
  const ids = getFocusableAboutLinkIds(h.state.aboutModal.info);
  for (const id of [...ids, ids[0]]) {
    await h.key('\t', 'tab');
    assert.equal(h.state.aboutModal.focusedLink, id);
  }
  await h.key('\x1b[Z', 'tab', { shift: true });
  assert.equal(h.state.aboutModal.focusedLink, ids.at(-1), 'Shift+Tab wraps backwards');
  await h.key('\r', 'return');
  assert.equal(h.calls.opened.at(-1), h.state.aboutModal.info.org);
  assert.equal(getTopActiveModal(h.state), 'about', 'Enter on a link keeps About open');
  assert.ok(stripAnsi(h.frame().lines.join('\n')).includes(stripAnsi(`${theme.keyCap('Enter')} open`)));

  const fresh = harness();
  fresh.actions.openAboutModal();
  fresh.frame();
  await fresh.key('\x1b[Z', 'tab', { shift: true });
  assert.equal(fresh.state.aboutModal.focusedLink, ids.at(-1), 'Shift+Tab from nothing focuses the last link');

  const plain = harness();
  plain.actions.openAboutModal();
  await plain.key('\r', 'return');
  assert.equal(plain.state.aboutModal, null, 'Enter with no focused link still closes');
  assert.equal(plain.calls.opened.length, 0);
});

test('#733 TUI: Tab scrolls a short modal so the focused link is visible', async () => {
  useMode('unicode', true);
  const h = harness({ cols: 66, rows: 18 });
  h.actions.openAboutModal();
  h.frame();
  const ids = getFocusableAboutLinkIds(h.state.aboutModal.info);
  for (const id of ids) {
    await h.key('\t', 'tab');
    const { aboutLinkRows, aboutListH } = h.runtime.lastHitMap;
    const row = aboutLinkRows[id];
    const scroll = h.state.aboutModal.scroll;
    assert.ok(row >= scroll && row < scroll + aboutListH, `${id} row ${row} outside ${scroll}+${aboutListH}`);
    assert.ok(h.runtime.lastHitMap.aboutLinkHits.some((l) => l.id === id), `${id} clickable on screen`);
  }
  // Back to the first link scrolls up again.
  await h.key('\t', 'tab');
  assert.ok(h.state.aboutModal.scroll <= h.runtime.lastHitMap.aboutLinkRows[ids[0]]);
});

test('#733 TUI: Enter does not open a focused link that is scrolled off screen', async () => {
  useMode('unicode', true);
  const h = harness({ cols: 66, rows: 18 });
  h.actions.openAboutModal();
  h.frame();
  await h.key('\t', 'tab');
  assert.equal(h.state.aboutModal.focusedLink, 'repo');
  assert.ok(stripAnsi(h.frame().lines.join('\n')).includes(stripAnsi(`${theme.keyCap('Enter')} open`)));
  await h.key('', 'end');
  assert.ok(!h.runtime.lastHitMap.aboutLinkHits.some((l) => l.id === 'repo'), 'repo is off screen');
  assert.ok(stripAnsi(h.frame().lines.join('\n')).includes(stripAnsi(`${theme.keyCap('Tab')} links`)), 'footer offers link focus');
  await h.key('\r', 'return');
  assert.equal(h.calls.opened.length, 0);
  assert.equal(h.state.aboutModal, null, 'Enter falls back to closing');
});

test('#733 TUI: [o] and link activation refuse a non-https URL', async () => {
  const h = harness();
  h.actions.openAboutModal();
  h.state.aboutModal.info.homepage = 'file:///etc/passwd';
  await h.key('o');
  assert.equal(h.calls.opened.length, 0);
  assert.equal(h.calls.notices.at(-1).level, 'warn');
  h.actions.openAboutLink('nope');
  assert.equal(h.calls.opened.length, 0);
});

// ---------------------------------------------------------------- cross-platform opener

for (const [platform, isWsl, cmd] of [
  ['darwin', false, /^open$/],
  ['linux', false, /^xdg-open$/],
  ['linux', true, /^wslview$/],
  ['win32', false, /^C:\\Windows\\explorer\.exe$/i],
]) {
  test(`#733 opener: an About link spawns without a shell on ${platform}${isWsl ? ' (WSL)' : ''}`, () => {
    const url = toSafeHttpsUrl(fixedInfo().issues);
    assert.ok(url);
    const spec = buildOpenExternalInvocation(url, false, {
      platform,
      isWsl,
      env: { SystemRoot: 'C:\\Windows', PATH: '/usr/bin' },
      fs: { statSync: () => ({ isFile: () => true, isDirectory: () => false }), existsSync: () => true },
    });
    assert.ok(spec, 'an opener is resolved');
    assert.match(spec.cmd, cmd);
    assert.deepEqual(spec.args, [url], 'the URL is one argv entry, never part of a command string');
    assert.equal(spec.spawnOptions.shell, false);
  });
}
