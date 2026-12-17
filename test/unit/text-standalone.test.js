// Issue #483: text.js loaded without ansi.js. Separate file, so nothing else configures the UI layer.

import test from 'node:test';
import assert from 'node:assert/strict';
import { truncateVisible } from '../../src/text.js';

test('standalone truncateVisible closes a style whose reset it cut off', () => {
  assert.equal(truncateVisible('\x1b[31mabcdef\x1b[0m', 3), '\x1b[31mab…\x1b[0m');
});

test('standalone truncateVisible adds no escape codes to plain text', () => {
  assert.equal(truncateVisible('abcdef', 3), 'ab…');
});

test('standalone truncateVisible adds no reset when the cut removes every style code', () => {
  assert.equal(truncateVisible('abcdef\x1b[31mred\x1b[0m', 3), 'ab…');
});
