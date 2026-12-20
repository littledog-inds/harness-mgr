import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { checkDeadEndActionability, checkPrimaryMenuRowBudget } from '../../scripts/lib/ux-invariants.mjs';
import { buildVariants, runGallery, UX_SURFACES } from '../../scripts/ux-gallery.mjs';
import { analyzeScreenGeometry } from '../../src/remote/geometry.js';

for (const pointer of ['>', '▸', '\uf460']) {
  test(`#1300: count the selected action but reject More options alone with ${pointer}`, () => {
    const side = pointer === '>' ? '|' : '│';
    const selected = `${side}  ${side}\x1b[7m ${pointer} [1] `;
    const more = 'More options [m]';
    const menu = `${selected}Ask Agent\x1b[27m\r\n${side}  ${side}   [2] ${more}`;
    const result = checkPrimaryMenuRowBudget(menu);
    assert.deepEqual(result.actionRows.map((r) => r.index), [1, 2]);
    assert.equal(result.realActions, 1);
    assert.equal(result.ok, true);
    assert.equal(checkPrimaryMenuRowBudget(menu, { maxPrimaryMenuRows: 1 }).ok, false);

    const wslMenu = [selected + 'Install\x1b[27m', `${side} ${side} [2] Install into WSL`, `${side} ${side} [3] ${more}`].join('\r\n');
    const wsl = checkPrimaryMenuRowBudget(wslMenu);
    assert.deepEqual(wsl.actionRows.map((r) => r.index), [1, 2, 3]);
    assert.equal(wsl.realActions, 2);

    const onlyMore = `${selected}${more}\x1b[27m`;
    const empty = checkPrimaryMenuRowBudget(onlyMore);
    assert.equal(empty.hasMoreOptionsRow, true);
    assert.equal(empty.realActions, 0);
    assert.equal(empty.ok, false);
    assert.equal(checkDeadEndActionability(onlyMore, { kind: 'action-menu' }).deadEnds, 1);
  });
}

test('#1300: unrelated private-use glyphs do not mark selectable rows', () => {
  const result = checkPrimaryMenuRowBudget('│ \uf005 [1] Ask Agent\n│   [2] More options');
  assert.equal(result.realActions, 0);
  assert.equal(result.ok, false);
});

test('#1300: an ASCII dialog hides only the covered portion of the panel sides', () => {
  const rows = [
    '+--------+ +--------+',
    '|        | |        |',
    '|        | |        |',
    '| ----+- Title -+   |',
    '|     |         |   |',
    '|     +---------+   |',
    '|        | |        |',
    '+--------+ +--------+',
  ];
  for (const [top, bottom] of [
    [rows[3], rows[5]],
    ['|     +- Title -+-- |', rows[5]],
    ['| ----+- Title -+-- |', rows[5]],
    ['| ----+- Title -+-- |', '| ----+---------+-- |'],
  ]) {
    const frame = rows.slice();
    frame[3] = top;
    frame[5] = bottom;
    const report = analyzeScreenGeometry(frame.join('\r\n'));
    assert.deepEqual(report.boxes.map((b) => [b.x, b.y, b.w, b.closed]), [
      [1, 1, 10, true], [12, 1, 10, true], [7, 4, 11, true],
    ], `${top} / ${bottom}`);
  }
  rows[2] = '|          |        |';
  const torn = analyzeScreenGeometry(rows.join('\n'));
  assert.equal(torn.ok, false);
  assert.deepEqual(torn.boxes[0].tornEdges, ['right']);
});

test('#1300: a dialog clipped at the frame boundary still needs a bottom edge', () => {
  const rows = ['----+- Title -+--', '    |         |', '    |         |'];
  const report = analyzeScreenGeometry(rows.join('\n'));
  assert.equal(report.ok, false);
  assert.deepEqual(report.boxes[0].tornEdges, ['bottom']);
});

test('#1300: a panel divider must not replace the exposed right edge', () => {
  const rows = ['+- Panel -+---+', '|         |   |', '|         |', '+---------+---+'];
  const report = analyzeScreenGeometry(rows.join('\n'));
  assert.equal(report.ok, false);
  assert.equal(report.boxes[0].w, 15);
  assert.deepEqual(report.boxes[0].tornEdges, ['right']);
});

test('#1300: a divider cannot hide a missing top-right corner even with a torn outer side', () => {
  const side = '|         |   |';
  const thumb = '|         |   #text';
  for (const [top, ...sides] of [
    ['+- Panel -+---', side, side],
    ['+- Panel -+---', side, '|         |'],
    ['+- Panel -+--', side, side],
    ['+- Panel -+---', side + 'text', side + 'text'],
    ['+- Panel -+---', side + 'text'],
    ['+- Panel -+---', thumb, thumb],
    ['+- Panel -+-----', side, side],
  ]) {
    const rows = [top, ...sides, '+---------+---+'];
    const report = analyzeScreenGeometry(rows.join('\n'));
    assert.equal(report.ok, false);
    assert.deepEqual(report.boxes[0].tornEdges, ['top']);
  }
});

test('#1300: a labelled junction without its own bottom corners is not a dialog', () => {
  const rows = ['+----+- Tab -+', '|    |       |', '|            |', '+------------+'];
  const report = analyzeScreenGeometry(rows.join('\n'));
  assert.equal(report.ok, true);
  assert.equal(report.boxes.length, 1);
  assert.equal(report.boxes[0].w, 14);
});

test('#1300: text above a background junction does not extend a dialog', () => {
  for (const [label, rule, next = '   '] of [
    ['#42', '+---------+--+--'],
    ['#42', '+---------+--+'],
    ['|42', '+---------+--+'],
    ['#42', '+---------+--+', '#43'],
    ['+12', '+---------+--+', '+13'],
    ['|42', '+---------+--+', '|43'],
  ]) {
    const rows = ['+- Title -+-----', '|         |  ' + label, '|         |  ' + next, rule];
    const report = analyzeScreenGeometry(rows.join('\n'));
    assert.equal(report.ok, true);
    assert.equal(report.boxes[0].w, 11);
  }
});

test('#1300: gallery counts Discover and Doctor actions and accepts intact ASCII dialogs', { timeout: 120_000 }, async (t) => {
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-gallery-1300-'));
  const menus = ['action-menu-discover', 'action-menu-doctor'];
  const ids = [...menus, 'theme', 'detail-popup', 'about'];
  const variants = buildVariants({ themes: ['copper-slate'], noColor: false });
  const viewports = ['60x18', '110x32', '140x40'];
  const { frames, failures } = await runGallery({
    outDir, signal: t.signal, variants, viewports, screens: UX_SURFACES.filter((s) => ids.includes(s.id)),
    png: false, nerdFont: false, identityTokens: [],
  }).finally(() => fs.rmSync(outDir, { recursive: true, force: true, maxRetries: 6 }));
  assert.deepEqual(failures, []);
  assert.equal(frames.length, ids.length * variants.length * viewports.length);
  assert.deepEqual(frames.filter((f) => !f.invariantOk).map((f) => f.id), []);
  for (const frame of frames.filter((f) => menus.includes(f.screen))) {
    // The sample has one distro. Only Windows adds Install into WSL to Discover.
    const hasWslAction = frame.screen === 'action-menu-discover' && process.platform === 'win32';
    assert.equal(frame.metrics.primaryActionRows, hasWslAction ? 3 : 2, frame.id);
    assert.equal(frame.metrics.deadEnds, 0, frame.id);
  }
});
