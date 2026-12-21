import test from 'node:test';
import assert from 'node:assert/strict';
import { stripAnsi } from '../../src/ansi.js';
import { IS_WSL } from '../../src/platform.js';
import { buildInspectorPanel, buildMasterPanel } from '../../src/tui/render-panels.js';
import { selectionContext } from '../../src/tui/selection-context.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { runHm } from '../helpers/run-hm.js';
import { createSandbox } from '../helpers/sandbox.js';

test('#1446 Discover Apps shows disabled detection in the list, selection and details', () => {
  const app = { id: 'example', name: 'Example', discoverKind: 'app', alreadyInstalled: false };
  const state = createInitialTuiState({
    tab: 1, tabFilter: { discover: 'app' }, detectDesktopApps: false, discoverCatalog: [app],
  });
  for (const skipFilterPills of [true, false]) {
    const list = stripAnsi(buildMasterPanel(state, 60, 20, null, { skipFilterPills }).join('\n'));
    assert.match(list, /Desktop detection OFF/);
    assert.match(list, /Example.*scan off/);
    assert.doesNotMatch(list, /available/);
  }
  assert.match(selectionContext(state, 'discover', app, 80), /desktop app detection is off/);
  assert.match(stripAnsi(buildInspectorPanel(state, 68, 25).join('\n')), /desktop detection off/);
  assert.match(selectionContext(state, 'discover', { ...app, discoverKind: 'cli' }, 80), /available to install/);
  state.detectDesktopApps = true;
  const enabled = stripAnsi(buildMasterPanel(state, 80, 20).join('\n'));
  assert.doesNotMatch(enabled, /detection OFF|scan off/);
  assert.match(enabled, /Example.*available/);
});

test('#1446 hm discover apps explains detection settings and respects command overrides', t => {
  const sb = createSandbox(t, { config: { detectDesktopApps: false, offlineMode: true } });
  const discover = (...args) => {
    const result = runHm(['discover', 'apps', '--no-pager', ...args], sb);
    assert.equal(result.status, 0, result.stderr);
    return result.stdout;
  };
  const off = discover();
  if (IS_WSL) {
    assert.match(off, /Windows host/);
    assert.doesNotMatch(off, /--desktop/);
    return;
  }
  assert.match(off, /Desktop app detection is OFF.*hm discover apps --desktop/);
  const apps = JSON.parse(discover('--json'));
  assert.ok(apps.length > 0);
  assert.ok(apps.every(app => app.detectDesktopApps === false));
  assert.doesNotMatch(discover('--desktop'), /detection is OFF/);
  const enabled = createSandbox(t, { config: { detectDesktopApps: true, offlineMode: true } });
  const explicit = runHm(['discover', 'apps', '--no-desktop', '--no-pager'], enabled);
  assert.equal(explicit.status, 0, explicit.stderr);
  assert.match(explicit.stdout, /Desktop app detection is OFF/);
});
