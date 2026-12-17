import test from 'node:test';
import assert from 'node:assert/strict';
import { stripAnsi, visibleLength } from '../../src/ansi.js';
import {
  buildModalFooter, computeScrollWindow, doctorRow, ecosystemRow, isEscapeKey, isSpaceKey, kvRow, ruleLine,
} from '../../src/tui/primitives.js';
import { kvRow as panelRow } from '../../src/tui/render-panels.js';

test('#486 inspector rows preserve each tab’s label width and ANSI-aware cell budget', () => {
  assert.equal(panelRow, kvRow);
  const value = '\x1b[32mOK\x1b[0m';
  const label = '1234567890界';
  assert.equal(stripAnsi(kvRow(label, value, 24)), ' ' + label + ' OK');
  assert.equal(visibleLength(doctorRow(label, value, 24)), 13);
  assert.equal(stripAnsi(ecosystemRow('Name', value, 20)), ' Name  OK');
  assert.equal(stripAnsi(ecosystemRow('Name', value, 80)), ' Name      OK');
});

test('#486 scroll windows clamp stale selections and keep visible rows still', () => {
  for (const [args, expected] of [
    [[5, 0, 3, 2], [0, 0, 0]],
    [[5, 12, 0, 2], [0, 0, 0]],
    [[-3, 2, 10, 80], [0, 0, 2]],
    [[6, 12, 3, 4], [6, 4, 3]],
    [[7, 12, 3, 4], [7, 5, 3]],
    [[2, 12, 3, 4], [2, 2, 3]],
    [[20, 12, 3, 4], [11, 9, 3]],
  ]) {
    const { selected, scrollStart, visibleCount } = computeScrollWindow(...args);
    assert.deepEqual([selected, scrollStart, visibleCount], expected);
  }
});

test('#486 modal footers fit visible cells and keys accept raw or decoded input', () => {
  const detailed = '\x1b[1mEsc\x1b[0m Close';
  assert.equal(buildModalFooter([detailed, 'Esc'], 9), detailed);
  assert.equal(buildModalFooter([detailed, 'Esc'], 8), 'Esc');
  assert.equal(visibleLength(buildModalFooter([detailed, 'Esc'], 2)), 2);
  assert.equal(buildModalFooter([], 0), '');
  assert.equal(visibleLength(ruleLine(1)), 2);
  assert.equal(visibleLength(ruleLine(24)), 23);
  for (const [check, name, raw] of [[isEscapeKey, 'escape', '\x1b'], [isSpaceKey, 'space', ' ']]) {
    assert.equal(check({ name }, ''), true);
    assert.equal(check(undefined, raw), true);
    assert.equal(check({ name: 'enter' }, '\r'), false);
  }
});
