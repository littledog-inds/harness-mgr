import test from 'node:test';
import assert from 'node:assert/strict';

import { stripAnsi } from '../../src/text.js';
import { renderFrame } from '../../src/tui.js';
import { buildSampleState } from '../../scripts/lib/sample-state.mjs';

const NAMES = ['context7', 'playwright'];

// tab: index in TABS (0 = Installed, 3 = Ecosystem). Both views are narrowed to MCP rows.
function renderMcpView(tab, tabId, extra = {}) {
  const state = { ...buildSampleState({ viewMode: 'full' }), tab, ...extra };
  state.tabFilter = { ...state.tabFilter, [tabId]: 'mcp' };
  return stripAnsi(renderFrame(state, 140, 40));
}

test('sample state names its MCP groups on the Ecosystem matrix (#593)', () => {
  const frame = renderMcpView(3, 'ecosystem', { ecosystemGroupedMcp: true });
  for (const name of NAMES) {
    assert.match(frame, new RegExp(`[│|][▸> ]*\\s*${name}\\b`), `missing ${name} row\n${frame}`);
  }
  assert.doesNotMatch(frame, /\bunknown\b/, frame);
});

test('sample state names its MCP groups on the Installed tab (#593)', () => {
  const frame = renderMcpView(0, 'installed');
  for (const name of NAMES) {
    assert.match(frame, new RegExp(`MCP\\s+${name}\\b`), `missing ${name} row\n${frame}`);
  }
});
