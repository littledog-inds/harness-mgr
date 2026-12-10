// #371: narrow (60x18) viewports keep the active tab visible, keep the list full-height, and never let a
//       toast cover list rows or stacked Inspector content.
// #372: Simple View Doctor chip brackets its quick-jump key, and the Installed footer explains why its
//       `update all` count differs from the header update badge.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { rmTemp } from './helpers/rm-temp.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const ISOLATED_ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-ux-371-372-'));
const ISOLATED_HOME = path.join(ISOLATED_ROOT, 'home');
const ISOLATED_LOCAL = path.join(ISOLATED_ROOT, 'local');
fs.mkdirSync(ISOLATED_HOME, { recursive: true });
fs.mkdirSync(ISOLATED_LOCAL, { recursive: true });

const SAVED_ENV = {};
const ISOLATED_ENV = {
  HOME: ISOLATED_HOME,
  USERPROFILE: ISOLATED_HOME,
  LOCALAPPDATA: ISOLATED_LOCAL,
  XDG_CONFIG_HOME: ISOLATED_LOCAL,
  XDG_CACHE_HOME: ISOLATED_LOCAL,
  HM_CONFIG_DIR: path.join(ISOLATED_LOCAL, 'harness-mgr'),
};
for (const [k, v] of Object.entries(ISOLATED_ENV)) {
  SAVED_ENV[k] = process.env[k];
  process.env[k] = v;
}

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
  rmTemp(ISOLATED_ROOT);
});

const [
  { createInitialTuiState, renderFrame },
  { buildTabStrip, resolveInspectorPopup },
  { compositeToastPill },
  { buildFooter },
  { TABS },
  { DEFAULT_CONFIG, resolveEffectiveUi },
  { getTheme, setTheme, getIconMode, setIconMode, isColorEnabled, setColorEnabled, stripAnsi, sliceVisible, visibleLength },
] = await Promise.all([
  import('../src/tui.js'),
  import('../src/tui/render.js'),
  import('../src/tui/modals.js'),
  import('../src/tui/render-panels.js'),
  import('../src/tui/state.js'),
  import('../src/config.js'),
  import('../src/ansi.js'),
]);

const ANSI_COLOR_RE = /\x1b\[(?:3[0-9]|4[0-9]|9[0-7]|10[0-7]|38;|48;)/;
const TAB_INDEX = { installed: 0, discover: 1, doctor: 2, ecosystem: 3 };
const MODES = [
  { label: 'unicode', icon: 'unicode', color: true },
  { label: 'nerd', icon: 'nerd', color: true },
  { label: 'ascii', icon: 'ascii', color: true },
  { label: 'unicode NO_COLOR', icon: 'unicode', color: false },
  { label: 'ascii NO_COLOR', icon: 'ascii', color: false },
];

/** Run `fn` with deterministic theme/icon/color globals and restore them afterwards. */
function withRenderMode(fn) {
  const prev = { theme: getTheme(), icon: getIconMode(), color: isColorEnabled() };
  try {
    setIconMode('unicode');
    setColorEnabled(true);
    return fn();
  } finally {
    setTheme(prev.theme);
    setIconMode(prev.icon);
    setColorEnabled(prev.color);
  }
}

function makeHarness(id, name, overrides = {}) {
  return {
    id,
    name,
    vendor: 'TestVendor',
    category: 'CLI Agent',
    installed: true,
    inPath: true,
    installedVersion: '1.0.0',
    latestVersion: '1.0.0',
    updateStatus: 'up-to-date',
    health: 'ok',
    source: 'npm',
    activePath: `/usr/local/bin/${id}`,
    duplicates: [],
    updateAction: { cmd: 'npm', args: ['install', '-g', `${id}@latest`], label: `npm i -g ${id}@latest` },
    ...overrides,
  };
}

function makeDoctorDiagnostics(count, severity = 'warn') {
  const items = Array.from({ length: count }, (_, i) => ({
    id: `fixture-${severity}-${i + 1}`,
    kind: 'arch',
    severity,
    title: `Finding ${String(i + 1).padStart(2, '0')}`,
    detail: 'Deterministic test fixture',
  }));
  return {
    items,
    summary: {
      errors: severity === 'error' ? count : 0,
      warnings: severity === 'warn' ? count : 0,
      info: 0,
      total: count,
    },
  };
}

function makeEcosystem(skillCount) {
  return {
    mcpServers: [],
    mcpGroups: [],
    skills: Array.from({ length: skillCount }, (_, i) => {
      const name = `skill-${String(i + 1).padStart(2, '0')}`;
      return {
        id: name,
        name,
        harness: 'Claude Code',
        harnessId: 'claude',
        scope: 'user',
        path: `/home/user/.agents/skills/${name}/SKILL.md`,
        paths: [`/home/user/.agents/skills/${name}/SKILL.md`],
        duplicateStatus: 'unique',
      };
    }),
    lsps: [],
    configs: [],
    hooks: [],
  };
}

function makeState({ viewMode = 'full', tab = 'installed', ui = {}, ...overrides } = {}) {
  const cfg = { ...DEFAULT_CONFIG, viewMode, reducedMotion: true, ui: { ...DEFAULT_CONFIG.ui, ...ui } };
  return createInitialTuiState({
    config: cfg,
    effectiveUi: resolveEffectiveUi(cfg, {}),
    loading: false,
    statusMessage: '',
    appVersion: '2.9.1',
    harnesses: [
      makeHarness('claude', 'Claude Code', { latestVersion: '2.0.0', updateStatus: 'outdated' }),
      makeHarness('codex', 'Codex CLI'),
    ],
    doctorDiagnostics: makeDoctorDiagnostics(15),
    ecosystem: makeEcosystem(13),
    wslInfo: { available: false, distros: [] },
    tab: TAB_INDEX[tab],
    ...overrides,
  });
}

/** Render a frame and assert the invariants every frame must hold. */
function renderChecked(state, cols, rows, label) {
  const hitMap = {};
  const raw = renderFrame(state, cols, rows, hitMap);
  const rawLines = raw.split('\n');
  assert.equal(rawLines.length, rows, `${label}: exact row count`);
  for (const [i, l] of rawLines.entries()) {
    assert.ok(visibleLength(l) <= cols, `${label}: row ${i + 1} overflows ${cols} cols: ${stripAnsi(l)}`);
  }
  if (!isColorEnabled()) {
    assert.doesNotMatch(raw, ANSI_COLOR_RE, `${label}: NO_COLOR must emit zero ANSI color codes`);
  }
  return { raw, rawLines, lines: rawLines.map((l) => stripAnsi(l)), hitMap };
}

function countRows(lines, re) {
  return lines.filter((l) => re.test(l)).length;
}

// ─────────────────────────────────────────────────────────────────────────────
// #371 — tab strip
// ─────────────────────────────────────────────────────────────────────────────

test('#371: buildTabStrip compacts progressively and always keeps the active tab within budget', () => {
  withRenderMode(() => {
    const tabs = TABS.map((t, i) => ({ ...t, num: String(i + 1) }));
    const counts = [19, 59, 15, 13];

    // Roomy budget: full labels with counts.
    const full = buildTabStrip(tabs, counts, 3, 120, { showIcons: false, isAscii: false });
    const fullPlain = stripAnsi(full.text);
    for (const want of ['1 Installed 19', '2 Discover 59', '3 Doctor 15', '4 Ecosystem 13']) {
      assert.ok(fullPlain.includes(want), `full strip must contain "${want}": ${fullPlain}`);
    }
    assert.equal(full.hits.length, 4);

    // Counts drop before labels are shortened; short labels are the last non-scrolling form.
    const noCounts = stripAnsi(buildTabStrip(tabs, counts, 3, 59, { isAscii: false }).text);
    assert.ok(noCounts.includes('4 Ecosystem') && !noCounts.includes('Ecosystem 13'), noCounts);
    const short = stripAnsi(buildTabStrip(tabs, counts, 3, 50, { isAscii: false }).text);
    for (const want of ['1 Inst', '2 Disc', '3 Doc', '4 Eco']) {
      assert.ok(short.includes(want), `short strip must contain "${want}": ${short}`);
    }
    assert.ok(!short.includes('…'), `short strip must not be ellipsized: ${short}`);

    // Every budget x active tab: never wider than the budget, active tab rendered, hits match the text.
    for (const isAscii of [false, true]) {
      for (let budget = 10; budget <= 90; budget++) {
        for (let active = 0; active < tabs.length; active++) {
          const strip = buildTabStrip(tabs, counts, active, budget, { isAscii });
          const plain = stripAnsi(strip.text);
          const where = `budget=${budget} active=${active} ascii=${isAscii}: "${plain}"`;
          assert.ok(visibleLength(strip.text) <= budget, `strip overflows ${where}`);
          const activeHit = strip.hits.find((h) => h.tabIdx === active);
          assert.ok(activeHit, `active tab must be rendered ${where}`);
          for (const h of strip.hits) {
            assert.ok(h.startCol >= 1 && h.endCol <= budget && h.startCol <= h.endCol, `hit out of range ${where}`);
            const cell = sliceVisible(plain, h.startCol - 1, h.endCol);
            assert.ok(cell.trim().startsWith(tabs[h.tabIdx].num), `hit "${cell}" must cover tab ${h.tabIdx + 1} ${where}`);
          }
          if (isAscii) assert.ok(!/[^\x20-\x7e]/.test(plain.replaceAll('│', '')), `ascii markers only ${where}`);
        }
      }
    }

    // Scrolling window: hidden neighbours are signalled with overflow markers on the correct side.
    const first = stripAnsi(buildTabStrip(tabs, counts, 0, 20, { isAscii: false }).text);
    assert.ok(first.includes('1 Inst') && first.trimEnd().endsWith('›') && !first.includes('‹'), first);
    const last = stripAnsi(buildTabStrip(tabs, counts, 3, 20, { isAscii: false }).text);
    assert.ok(last.includes('4 Eco') && last.trimStart().startsWith('‹') && !last.includes('›'), last);
    const mid = stripAnsi(buildTabStrip(tabs, counts, 2, 12, { isAscii: true }).text);
    assert.ok(mid.includes('3 Doc') && mid.includes('<') && mid.includes('>'), mid);

    // Temp tabs keep their marker, unknown ids fall back to a 4-char label, and empty input is safe.
    const temp = [...tabs.slice(0, 2), { id: 'sessions', label: 'Sessions', num: '3', temp: true }];
    const tempStrip = stripAnsi(buildTabStrip(temp, [1, 2, 3], 2, 30, { isAscii: false }).text);
    assert.ok(tempStrip.includes('3 Sess·'), tempStrip);
    const empty = buildTabStrip([], [], 0, 40);
    assert.equal(empty.text.trim(), '');
    assert.deepEqual(empty.hits, []);
  });
});

test('#371: 60x18 and 110x32 Full View keep every tab, including the active one, readable', () => {
  withRenderMode(() => {
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const [cols, rows] of [[60, 18], [110, 32]]) {
        for (const tab of ['installed', 'discover', 'doctor', 'ecosystem']) {
          const label = `${mode.label} ${cols}x${rows} ${tab}`;
          const { lines, rawLines, hitMap } = renderChecked(makeState({ tab }), cols, rows, label);
          const row2 = lines[1];
          assert.ok(!row2.includes('…'), `${label}: tab strip must not be clipped: ${row2}`);
          const names = cols === 60 ? ['Inst', 'Disc', 'Doc', 'Eco'] : ['Installed', 'Discover', 'Doctor', 'Ecosystem'];
          names.forEach((name, i) => {
            assert.match(row2, new RegExp(`${i + 1} \\S* ?${name}`), `${label}: tab ${i + 1} ${name} missing: ${row2}`);
          });
          assert.ok(row2.trimEnd().endsWith('help'), `${label}: help hint must stay right-aligned: ${row2}`);

          assert.deepEqual(hitMap.tabs.map((t) => t.tabId), ['installed', 'discover', 'doctor', 'ecosystem'], label);
          for (const t of hitMap.tabs) {
            assert.equal(t.row, 2);
            const cell = sliceVisible(row2, t.startCol - 1, t.endCol);
            assert.ok(cell.trim().startsWith(String(t.tabIdx + 1)), `${label}: tab hitbox "${cell}" misaligned`);
          }
          // The active tab carries the active style (bold) in the raw row.
          const activeHit = hitMap.tabs[TAB_INDEX[tab]];
          const before = sliceVisible(rawLines[1], 0, activeHit.endCol);
          assert.ok(before.lastIndexOf('\x1b[1m') >= 0, `${label}: active tab must be emphasized`);
        }
      }
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #371 — list row budget / Inspector layout
// ─────────────────────────────────────────────────────────────────────────────

test('#371: Inspector Layout Auto falls back to the popup only for a stacked layout on short terminals', () => {
  const split = { inspectorMode: 'split' };
  const popup = { inspectorMode: 'popup' };
  const auto = (ui = {}) => ({ config: { ui } });

  // Auto (null / missing / garbage preference) on a short + narrow body -> popup.
  assert.equal(resolveInspectorPopup(auto({ inspectorMode: null }), split, 60, 15), true);
  assert.equal(resolveInspectorPopup(auto(), split, 103, 18), true);
  assert.equal(resolveInspectorPopup({}, split, 60, 15), true);
  assert.equal(resolveInspectorPopup(null, split, 60, 15), true);
  // 22+ rows (bodyH >= 19) keeps the stacked split; wide terminals keep the side-by-side split.
  assert.equal(resolveInspectorPopup(auto(), split, 60, 19), false);
  assert.equal(resolveInspectorPopup(auto(), split, 104, 15), false);
  // An explicit preference always wins.
  assert.equal(resolveInspectorPopup(auto({ inspectorMode: 'split' }), split, 60, 15), false);
  assert.equal(resolveInspectorPopup(auto({ inspectorMode: 'popup' }), popup, 140, 40), true);
  // Simple View resolves to popup everywhere.
  assert.equal(resolveInspectorPopup(auto(), popup, 140, 40), true);
});

test('#371: 60x18 Full View Doctor and Ecosystem keep a full-height list instead of 2-3 rows', () => {
  withRenderMode(() => {
    const cases = [
      { tab: 'doctor', rowRe: /Finding \d\d/ },
      { tab: 'ecosystem', rowRe: /skill-\d\d/ },
    ];
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const { tab, rowRe } of cases) {
        const label = `${mode.label} 60x18 ${tab}`;

        // Auto: no stacked Inspector, the list owns the whole body.
        const autoFrame = renderChecked(makeState({ tab }), 60, 18, `${label} auto`);
        const autoRows = countRows(autoFrame.lines, rowRe);
        assert.ok(!autoFrame.lines.some((l) => l.includes('Inspector')), `${label}: Auto must not stack an Inspector`);
        assert.ok(autoRows >= 8, `${label}: expected >= 8 list rows, got ${autoRows}\n${autoFrame.lines.join('\n')}`);
        assert.equal(autoFrame.hitMap.inspectorBounds, null, `${label}: no Inspector hitbox in popup fallback`);

        // [Space] still reaches the Inspector content through the detail popup.
        const popupState = makeState({ tab });
        popupState.detailPopup = { scroll: 0 };
        const popupFrame = renderChecked(popupState, 60, 18, `${label} popup`);
        assert.ok(popupFrame.hitMap.detailPopupBounds, `${label}: detail popup must render`);
        assert.notDeepEqual(popupFrame.lines, autoFrame.lines);

        // Explicit split is honoured: the user asked for the stacked Inspector, so it stays.
        const splitFrame = renderChecked(makeState({ tab, ui: { inspectorMode: 'split' } }), 60, 18, `${label} split`);
        const splitRows = countRows(splitFrame.lines, rowRe);
        assert.ok(splitFrame.lines.some((l) => l.includes('Inspector')), `${label}: explicit split keeps the Inspector`);
        assert.ok(splitFrame.hitMap.inspectorBounds, `${label}: explicit split keeps the Inspector hitbox`);
        assert.equal(splitFrame.hitMap.inspectorBounds.endRow, 17, `${label}: Inspector ends above the footer`);
        assert.ok(autoRows > splitRows, `${label}: popup fallback must show more rows than the stacked split`);

        // Taller / wider terminals are unchanged: stacked at 60x24, side-by-side at 110x18.
        for (const [cols, rows] of [[60, 24], [110, 18], [110, 32]]) {
          const f = renderChecked(makeState({ tab }), cols, rows, `${label} auto ${cols}x${rows}`);
          assert.ok(f.lines.some((l) => l.includes('Inspector')), `${label}: Auto keeps the Inspector at ${cols}x${rows}`);
          assert.ok(f.hitMap.inspectorBounds, `${label}: Inspector hitbox at ${cols}x${rows}`);
        }
      }

      // Installed follows the same rule.
      const installed = renderChecked(makeState({ tab: 'installed' }), 60, 18, `${mode.label} installed`);
      assert.ok(!installed.lines.some((l) => l.includes('Inspector')));
      assert.ok(installed.lines.some((l) => l.includes('Claude Code')));
    }

    // Simple View (popup by default) is unaffected by the fallback at any size.
    for (const [cols, rows] of [[60, 18], [110, 32]]) {
      const simple = renderChecked(makeState({ viewMode: 'simple' }), cols, rows, `simple ${cols}x${rows}`);
      assert.ok(!simple.lines.some((l) => l.includes('Inspector')));
    }
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #371 — toast
// ─────────────────────────────────────────────────────────────────────────────

test('#371: compact toast is a one-row banner that preserves every other row and the frame width', () => {
  withRenderMode(() => {
    const W = 60;
    const H = 15;
    const body = Array.from({ length: H }, (_, i) => `row-${String(i).padStart(2, '0')}`.padEnd(W, i === H - 1 ? '-' : '.'));
    const longText = 'Switched to Full View (all tabs, chips, and split Inspector are now visible everywhere)';

    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const level of ['info', 'ok', 'warn', 'error']) {
        for (const text of ['Copied', longText]) {
          const label = `${mode.label} ${level} "${text.slice(0, 12)}"`;
          const out = compositeToastPill(body, { level, text }, W, H, { compact: true });
          assert.equal(out.length, H, label);
          for (const [i, row] of out.entries()) {
            assert.equal(visibleLength(row), W, `${label}: row ${i} width`);
            if (!mode.color) assert.doesNotMatch(row, /\x1b\[/, `${label}: row ${i} must be plain under NO_COLOR`);
            if (i < H - 1) assert.equal(stripAnsi(row), body[i], `${label}: row ${i} must be untouched`);
          }
          const banner = stripAnsi(out[H - 1]);
          assert.ok(banner.includes(text.slice(0, 6)), `${label}: banner text missing: ${banner}`);
          assert.ok(banner.startsWith('row-'), `${label}: banner is right-aligned, left edge kept: ${banner}`);
          assert.ok(banner.endsWith('--'), `${label}: right corner cells kept: ${banner}`);
          if (mode.icon === 'ascii') assert.ok(!/[^\x20-\x7e]/.test(banner), `${label}: pure ASCII banner: ${banner}`);
        }
      }
    }

    // Newlines collapse, empty text is a no-op, and the size guard still applies.
    setIconMode('unicode');
    setColorEnabled(true);
    const multi = stripAnsi(compositeToastPill(body, { text: 'line one\nline two' }, W, H, { compact: true })[H - 1]);
    assert.ok(multi.includes('line one line two'), multi);
    assert.equal(compositeToastPill(body, { text: '   ' }, W, H, { compact: true }), body);
    assert.equal(compositeToastPill(body, { text: 'Hi' }, 50, H, { compact: true }), body);
    assert.equal(compositeToastPill(body, { text: 'Hi' }, W, 6, { compact: true }), body);

    // Default (non-compact) behaviour is unchanged: a 3-row framed pill.
    const pill = compositeToastPill(body, { level: 'ok', text: 'Copied' }, W, H);
    const changed = pill.map((row, i) => stripAnsi(row) !== body[i]);
    assert.deepEqual(changed.map((c, i) => (c ? i : -1)).filter((i) => i >= 0), [H - 3, H - 2, H - 1]);
  });
});

test('#371: an active toast never covers list rows or Inspector lines on narrow or short viewports', () => {
  withRenderMode(() => {
    const toast = { level: 'ok', text: 'Switched to Full View (all tabs, chips, and split Inspector)' };
    const viewports = [
      { cols: 60, rows: 18, why: 'narrow + short' },
      { cols: 79, rows: 32, why: 'narrow' },
      { cols: 110, rows: 21, why: 'short' },
    ];
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const tab of ['doctor', 'ecosystem', 'installed']) {
        for (const ui of [{}, { inspectorMode: 'split' }]) {
          for (const { cols, rows, why } of viewports) {
            const label = `${mode.label} ${cols}x${rows} (${why}) ${tab} ${ui.inspectorMode || 'auto'}`;
            const base = renderChecked(makeState({ tab, ui }), cols, rows, `${label} base`);
            const toasted = renderChecked(makeState({ tab, ui, toast }), cols, rows, `${label} toast`);

            const diff = base.lines.map((l, i) => (l === toasted.lines[i] ? -1 : i)).filter((i) => i >= 0);
            assert.deepEqual(diff, [rows - 2], `${label}: only the bottom border row may change`);
            const bannerRow = toasted.lines[rows - 2];
            assert.ok(bannerRow.includes('Switched to Full View'), `${label}: toast text missing: ${bannerRow}`);
            assert.equal(visibleLength(bannerRow), cols, `${label}: banner row keeps the frame width`);
            // The row it replaces is pure box border, so no content is lost.
            const replaced = base.lines[rows - 2];
            assert.match(replaced, /^[\s╰╯─━┗┛┃│+\-`'|]+$/, `${label}: toast row must be a border row: ${replaced}`);
            assert.equal(toasted.lines[rows - 1], base.lines[rows - 1], `${label}: footer hints untouched`);
          }
        }
      }
    }

    // Roomy viewports keep the 3-row floating pill.
    setIconMode('unicode');
    setColorEnabled(true);
    const base = renderChecked(makeState({ tab: 'doctor' }), 110, 32, 'roomy base');
    const toasted = renderChecked(makeState({ tab: 'doctor', toast }), 110, 32, 'roomy toast');
    const diff = base.lines.map((l, i) => (l === toasted.lines[i] ? -1 : i)).filter((i) => i >= 0);
    assert.deepEqual(diff, [28, 29, 30]);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #372 — Simple View Doctor chip
// ─────────────────────────────────────────────────────────────────────────────

test('#372: Simple View Doctor chip brackets the quick-jump key so it never reads as a repeated count', () => {
  withRenderMode(() => {
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const [cols, rows] of [[60, 18], [110, 32], [140, 40]]) {
        for (const [severity, count] of [['warn', 3], ['error', 1], ['warn', 12]]) {
          const label = `${mode.label} ${cols}x${rows} ${count} ${severity}`;
          const state = makeState({ viewMode: 'simple', doctorDiagnostics: makeDoctorDiagnostics(count, severity) });
          const { lines, hitMap } = renderChecked(state, cols, rows, label);
          const row1 = lines[0];
          assert.ok(row1.includes(`${count} doctor [3]`), `${label}: expected "${count} doctor [3]": ${row1}`);
          assert.doesNotMatch(row1, /doctor\s*[·|]\s*\d/, `${label}: bare key suffix must be gone: ${row1}`);
          if (mode.icon === 'ascii') assert.ok(!/[^\x20-\x7e]/.test(row1), `${label}: row 1 must be pure ASCII: ${row1}`);

          const chip = hitMap.topChips.find((ch) => ch.id === 'doctor');
          assert.ok(chip && chip.resetFilter === true, `${label}: doctor chip hitbox`);
          const cell = sliceVisible(row1, chip.startCol - 1, chip.endCol);
          assert.ok(cell.includes(`${count} doctor [3]`), `${label}: hitbox "${cell}" must cover count and key`);
        }
      }
    }

    setIconMode('unicode');
    setColorEnabled(true);
    // No key hint when the Doctor tab cannot be quick-jumped (tab opted out).
    const noJump = makeState({ viewMode: 'simple', ui: { tabs: { ...DEFAULT_CONFIG.ui.tabs, doctor: false } }, doctorDiagnostics: makeDoctorDiagnostics(3) });
    const noJumpRow = renderChecked(noJump, 110, 32, 'no quick-jump').lines[0];
    assert.ok(noJumpRow.includes('3 doctor') && !/\[\d\]/.test(noJumpRow), noJumpRow);
    // Clean Simple View shows no Doctor chip at all.
    const clean = makeState({ viewMode: 'simple', doctorDiagnostics: makeDoctorDiagnostics(0) });
    assert.ok(!renderChecked(clean, 110, 32, 'clean').lines[0].includes('doctor'));
    // Full View has a real Doctor tab, so its chip carries no key hint.
    const fullRow = renderChecked(makeState({ doctorDiagnostics: makeDoctorDiagnostics(3) }), 120, 34, 'full').lines[0];
    assert.ok(fullRow.includes('3 doctor') && !/doctor\s*\[\d\]/.test(fullRow) && !/doctor\s*[·|]\s*\d/.test(fullRow), fullRow);
  });
});

// ─────────────────────────────────────────────────────────────────────────────
// #372 — header update badge vs footer `update all`
// ─────────────────────────────────────────────────────────────────────────────

function makeInventory(auto, manual, extra = []) {
  return [
    ...Array.from({ length: auto }, (_, i) =>
      makeHarness(`auto-${i + 1}`, `Auto Tool ${i + 1}`, { latestVersion: '2.0.0', updateStatus: 'outdated' })
    ),
    ...Array.from({ length: manual }, (_, i) =>
      makeHarness(`manual-${i + 1}`, `Manual Tool ${i + 1}`, { latestVersion: '2.0.0', updateStatus: 'outdated', updateAction: null })
    ),
    makeHarness('current', 'Current Tool'),
    ...extra,
  ];
}

test('#372: Installed footer shows update all (auto/total) only when some outdated items need a manual update', () => {
  withRenderMode(() => {
    for (const mode of MODES) {
      setIconMode(mode.icon);
      setColorEnabled(mode.color);
      for (const viewMode of ['full', 'simple']) {
        const label = `${mode.label} ${viewMode}`;

        // Unequal: 7 auto-updatable of 11 outdated — footer ratio matches the header badge total.
        const mixed = makeState({ viewMode, harnesses: makeInventory(7, 4) });
        for (const width of [80, 120]) {
          const footer = stripAnsi(buildFooter(mixed, width));
          assert.ok(visibleLength(footer) <= width, `${label}: footer overflows ${width}`);
          assert.ok(footer.includes('update all (7/11)'), `${label} ${width}: expected update all (7/11): ${footer}`);
        }
        const frame = renderChecked(mixed, 120, 34, `${label} mixed`);
        assert.ok(frame.lines[0].includes('11 updates'), `${label}: header badge total: ${frame.lines[0]}`);
        assert.ok(frame.lines[33].includes('update all (7/11)'), `${label}: frame footer: ${frame.lines[33]}`);

        // Equal: concise form, no ratio.
        const equal = makeState({ viewMode, harnesses: makeInventory(7, 0) });
        const equalFooter = stripAnsi(buildFooter(equal, 120));
        assert.ok(equalFooter.includes('update all (7)') && !equalFooter.includes('7/'), `${label}: ${equalFooter}`);
        assert.ok(renderChecked(equal, 120, 34, `${label} equal`).lines[0].includes('7 updates'));

        // Single auto target among several outdated.
        const one = stripAnsi(buildFooter(makeState({ viewMode, harnesses: makeInventory(1, 2) }), 120));
        assert.ok(one.includes('update all (1/3)'), `${label}: ${one}`);

        // Nothing auto-updatable: no `update all` action at all (never "0/N").
        const none = stripAnsi(buildFooter(makeState({ viewMode, harnesses: makeInventory(0, 4) }), 120));
        assert.ok(!none.includes('update all'), `${label}: ${none}`);
        // Nothing outdated.
        const current = stripAnsi(buildFooter(makeState({ viewMode, harnesses: makeInventory(0, 0) }), 120));
        assert.ok(!current.includes('update all'), `${label}: ${current}`);
      }
    }

    setIconMode('unicode');
    setColorEnabled(true);
    // Pinned items are skipped by `U` but still counted by the header, so they widen the ratio;
    // ignored items are excluded from both.
    const pinnedIgnored = makeState({
      harnesses: makeInventory(2, 0, [
        makeHarness('pinned', 'Pinned Tool', { latestVersion: '2.0.0', updateStatus: 'outdated', pinnedVersion: '1.0.0' }),
        makeHarness('ignored', 'Ignored Tool', { latestVersion: '2.0.0', updateStatus: 'outdated', ignored: true }),
      ]),
    });
    assert.ok(stripAnsi(buildFooter(pinnedIgnored, 120)).includes('update all (2/3)'));
    assert.ok(renderChecked(pinnedIgnored, 120, 34, 'pinned+ignored').lines[0].includes('3 updates'));

    // A search filter scopes both sides of the ratio to the visible rows.
    const filtered = makeState({ harnesses: makeInventory(7, 4) });
    filtered.filter = 'Tool 1';
    const filteredFooter = stripAnsi(buildFooter(filtered, 120));
    assert.ok(filteredFooter.includes('update all (1/2)'), filteredFooter);
  });
});

test('#371/#372: test file follows repo conventions (fileURLToPath only, no shell)', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'test', 'tui-ux-narrow-chips-371-372.test.js'), 'utf8');
  assert.ok(src.includes('fileURLToPath(import.meta.url)'));
  assert.ok(!src.includes(['import', 'meta', 'dirname'].join('.')));
  assert.ok(!/shell:\s*true/.test(src));
});
