import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { renderFrame } from '../src/tui/render.js';
import { createInitialTuiState, getTopActiveModal } from '../src/tui/state.js';
import { buildAboutInfo } from '../src/tui/about.js';
import { createSettingsModalState } from '../src/tui/settings.js';
import { aboutProbeSkipReason, removeStaleAboutCaptures, closeHelpAndAbout } from '../scripts/smoke-remote.mjs';
import { analyzeScreenGeometry } from '../src/remote/geometry.js';
import {
  compositeCenteredOverlay,
  getIconMode,
  setIconMode,
  setColorEnabled,
  isColorEnabled,
  stripAnsi,
  visibleLength,
} from '../src/ansi.js';

const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const MODALS = {
  help: (s) => (s.showHelp = true),
  about: (s) => (s.aboutModal = { info: buildAboutInfo(), scroll: 0, checking: false }),
  theme: (s) => (s.themeModal = { selected: 0, originalThemeId: 'default' }),
  settings: (s) => (s.settingsModal = createSettingsModalState()),
  palette: (s) => (s.paletteModal = { query: '', selected: 0 }),
  bugReport: (s) => (s.bugReportModal = { title: 'Bug', description: '', scroll: 0 }),
  actionMenu: (s) => (s.actionMenu = { title: 'Actions', actions: [{ label: 'Update' }, { label: 'Remove' }], selected: 0 }),
  detailPopup: (s) => (s.detailPopup = { scroll: 0 }),
  backup: (s) => (s.backupModal = { snapshots: [], selected: 0, view: 'snapshots' }),
  confirm: (s) => (s.confirm = { title: 'Confirm', message: 'Proceed?', onConfirm() {} }),
};

const SLIVER = /╭╭|╮╮|╰╰|╯╯|┃┃|││|│┃|┃│/;

function frame(id, cols, rows) {
  const state = createInitialTuiState({});
  MODALS[id](state);
  assert.equal(getTopActiveModal(state), id);
  return stripAnsi(renderFrame(state, cols, rows));
}

for (const [cols, rows] of [[60, 18], [110, 32], [140, 40]]) {
  for (const id of Object.keys(MODALS)) {
    test(`#506: ${id} modal fills exactly ${cols}x${rows}`, () => {
      setColorEnabled(true);
      setIconMode('unicode');
      const text = frame(id, cols, rows);
      const geo = analyzeScreenGeometry(text, { cols, rows });
      assert.equal(geo.lineCount, rows);
      assert.equal(visibleLength(text.split('\n').at(-1)), cols);
      assert.deepEqual(geo.overflowLines, []);
    });
  }
}

for (const color of [true, false]) {
  for (const id of Object.keys(MODALS)) {
    test(`#506: ${id} modal has no double-border sliver at 60x18 (color=${color})`, () => {
      setColorEnabled(color);
      setIconMode('unicode');
      const bad = frame(id, 60, 18).split('\n').filter((l) => SLIVER.test(l));
      assert.deepEqual(bad, []);
    });
  }
}

test('#506: compositor blanks only the column next to the modal in tight margins', () => {
  setColorEnabled(true);
  setIconMode('unicode');
  const bg = Array(5).fill('#'.repeat(20));
  const rowFor = (modalW) => stripAnsi(compositeCenteredOverlay(bg, Array(3).fill('M'.repeat(modalW)), 20, 5)[2]);
  assert.equal(rowFor(18), ` ${'M'.repeat(18)} `);
  assert.equal(rowFor(17), ` ${'M'.repeat(17)} #`);
  assert.equal(rowFor(19), `${'M'.repeat(19)} `);
  assert.equal(rowFor(16), `##${'M'.repeat(16)}##`);
});

for (const color of [true, false]) {
  test(`#506: 61x32 keeps the backdrop's outer right border (color=${color})`, () => {
    setColorEnabled(color);
    setIconMode('unicode');
    const lines = frame('about', 61, 32).split('\n');
    const modalRows = lines.filter((l) => l.startsWith(' │'));
    assert.ok(modalRows.length > 0);
    for (const l of modalRows) assert.match(l, /[│┃] [│┃╮╯ ]$/);
    assert.ok(modalRows.some((l) => /[│┃] [│┃]$/.test(l)), 'outer backdrop border must survive');
  });
}

test('#506: smoke skips the About probe on shared --url sessions and when system info is opted out', () => {
  assert.equal(aboutProbeSkipReason({ mode: 'sandbox', systemInfoOptedOut: false }), null);
  assert.equal(aboutProbeSkipReason({ mode: 'live', systemInfoOptedOut: false }), null);
  assert.match(aboutProbeSkipReason({ mode: 'url', systemInfoOptedOut: false }), /shared/);
  assert.match(aboutProbeSkipReason({ mode: 'sandbox', systemInfoOptedOut: true }), /opted out/);
});

test('#506: smoke removes About captures left in a reused output directory', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-506-frames-'));
  try {
    for (const f of ['modal-about-60x18.txt', 'modal-about-110x32.ansi', 'modal-about-110x32.svg', 'modal-help-60x18.txt', 'modal-about-notes.txt']) {
      fs.writeFileSync(path.join(dir, f), 'x');
    }
    removeStaleAboutCaptures(dir);
    assert.deepEqual(fs.readdirSync(dir).sort(), ['modal-about-notes.txt', 'modal-help-60x18.txt']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('#506: closeHelpAndAbout dismisses a stuck modal and only reports success once it is gone', async () => {
  const run = async (states, aboutProbed = true) => {
    let escapes = 0;
    const ok = await closeHelpAndAbout({
      aboutProbed,
      readState: async () => states.shift(),
      sendEscape: async () => void escapes++,
    });
    return { ok, escapes };
  };
  const st = (activeModal) => ({ ok: true, data: { activeModal } });
  assert.deepEqual(await run([st(null)]), { ok: true, escapes: 0 });
  assert.deepEqual(await run([st('about'), st(null)]), { ok: true, escapes: 1 });
  assert.deepEqual(await run([st('help'), st(null)]), { ok: true, escapes: 1 });
  assert.deepEqual(await run([st('about'), st('about')]), { ok: false, escapes: 1 });
  assert.deepEqual(await run([{ ok: false, data: null }]), { ok: false, escapes: 0 });
  assert.deepEqual(await run([{ ok: true, data: {} }]), { ok: false, escapes: 0 });
  // An About the suite never opened belongs to the shared user: leave it and stop.
  assert.deepEqual(await run([st('about')], false), { ok: false, escapes: 0 });
  assert.deepEqual(await run([st('help'), st(null)], false), { ok: true, escapes: 1 });
});
