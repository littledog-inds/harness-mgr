import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import { buildHelpOverlay, renderFrame } from '../../src/tui/render.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';
import {
  getIconMode,
  setIconMode,
  isColorEnabled,
  setColorEnabled,
  stripAnsi,
  visibleLength,
} from '../../src/ansi.js';

const prevIcons = getIconMode();
const prevColor = isColorEnabled();
after(() => {
  setIconMode(prevIcons);
  setColorEnabled(prevColor);
});

const DESC_PREFIXES = [
  'Switch visible tabs',
  'Toggle Simple / Full View',
  'Inspect selected item',
  'Open Preferences',
  'Command Palette',
  'Move selection',
  'Category filter',
  'Actions menu',
  'Theme / Notices',
  'Self-update / Bug+Diag',
  'Refresh selected item',
  'Update / Update ALL',
  'Launch / Toggle apps',
  'WSL scan / Stop VM',
  'Install / Web / Batch',
  'Fix / All / Cache prune',
  'Group MCP / Hide uncfg',
  'Doctor - Ask Agent',
  'Doctor - Select or clear',
  'Shell profiles',
];

const VIEWPORTS = [
  [60, 18],
  [80, 24],
  [110, 32],
  [140, 40],
];

for (const color of [true, false]) {
  for (const iconMode of ['unicode', 'ascii']) {
    for (const [cols, rows] of VIEWPORTS) {
      test(`#591: help overlay descriptions share one column at ${cols}x${rows} (color=${color}, icon=${iconMode})`, () => {
        setColorEnabled(color);
        setIconMode(iconMode);

        const seenCols = new Set();
        const found = new Set();
        const meta = {};
        buildHelpOverlay(cols, {}, rows - 3, meta);
        for (let scroll = 0; scroll <= meta.maxScroll + 2; scroll += 3) {
          const state = createInitialTuiState({});
          state.viewMode = 'full';
          state.showHelp = true;
          state.helpScroll = scroll;

          const text = stripAnsi(renderFrame(state, cols, rows));
          const geo = analyzeScreenGeometry(text, { cols, rows });
          assert.equal(geo.lineCount, rows);
          assert.deepEqual(geo.overflowLines, []);

          for (const line of text.split('\n')) {
            for (const prefix of DESC_PREFIXES) {
              const idx = line.indexOf(prefix);
              if (idx !== -1) {
                const startCol = visibleLength(line.slice(0, idx));
                seenCols.add(startCol);
                found.add(prefix);
              }
            }
          }
        }

        assert.equal(found.size, DESC_PREFIXES.length, 'every shortcut description must be rendered');
        assert.equal(
          seenCols.size,
          1,
          `expected all descriptions to share 1 column at ${cols}x${rows}, got [${[...seenCols].join(', ')}]`
        );
      });
    }
  }
}

test('#591: long key groups wrap consistently at 60x18 with descriptions on the shared column', () => {
  setColorEnabled(false);
  setIconMode('unicode');

  const box = buildHelpOverlay(60, { viewMode: 'full', helpScroll: 12 }, 15);
  const bodyLines = box.slice(1, -3).map((l) => stripAnsi(l));

  const descCols = new Set();
  for (const line of bodyLines) {
    for (const prefix of DESC_PREFIXES) {
      const idx = line.indexOf(prefix);
      if (idx !== -1) {
        descCols.add(visibleLength(line.slice(0, idx)));
      }
    }
  }
  assert.equal(descCols.size, 1, `expected 1 description column inside 60x18 box, got [${[...descCols].join(', ')}]`);
  const [sharedCol] = [...descCols];

  const ctrlUIdx = bodyLines.findIndex((l) => l.includes('[Ctrl+U]') && l.includes('[Ctrl+B]') && l.includes('[!]'));
  assert.notEqual(ctrlUIdx, -1, 'long key group row must be present');
  assert.ok(bodyLines[ctrlUIdx].includes('[!]/[Ctrl+B] [?] [q]'), 'keep aliases and Help / Quit together');
  const descLines = bodyLines.slice(ctrlUIdx + 1, ctrlUIdx + 3);
  assert.ok(descLines[0].includes('Self-update / Bug+Diag / Help'));
  assert.ok(descLines[1].includes('/ Quit'));
  for (const [i, prefix] of ['Self-update', '/ Quit'].entries()) {
    assert.equal(visibleLength(descLines[i].slice(0, descLines[i].indexOf(prefix))), sharedCol, 'wrapped description must align with the shared description column');
  }
});

test('#591: wide viewports (110x32 and 140x40) fit all shortcuts on single lines without truncating descriptions', () => {
  setColorEnabled(true);
  setIconMode('unicode');

  for (const [cols, rows] of [[110, 32], [140, 40]]) {
    const meta = { maxScroll: 0 };
    const box = buildHelpOverlay(cols, { viewMode: 'full' }, rows - 3, meta);
    const plain = box.map((l) => stripAnsi(l));
    assert.equal(meta.maxScroll, 0, `${cols}x${rows} should fit without scrolling`);
    assert.ok(
      plain.some((l) => l.includes('Fix / All / Cache prune / Clean .old / Doctors / Copy report')),
      `${cols}x${rows} should not truncate the longest description`
    );
    assert.ok(
      plain.some((l) => l.includes('Self-update / Bug+Diag / Help / Quit')),
      `${cols}x${rows} should show the grouped Bug+Diag description`
    );
    assert.ok(
      plain.some((l) => l.includes('Refresh selected item / Refresh everything (bypass caches)')),
      `${cols}x${rows} should not truncate the refresh description`
    );
  }
});
