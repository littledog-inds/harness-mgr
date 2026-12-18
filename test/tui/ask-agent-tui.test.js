import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';

import { runTui } from '../../src/tui.js';
import { ASK_AGENT_IDS, DEFAULT_CONFIG, normalizeConfig } from '../../src/config.js';
import { getActionMenuEntries, getActionMenuRows, hasMoreOptions } from '../../src/tui/action-menu-model.js';
import { getVisibleSettingsRows } from '../../src/tui/settings.js';
import { rmTemp } from '../helpers/rm-temp.js';

// A real handoff creates a session and scans the cache for expired sessions.
const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-752-'));
test.after(() => rmTemp(cacheDir));

function makeFakeTty(columns = 110, rows = 30) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => {};
  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = columns;
  stdout.rows = rows;
  stdout.on('data', () => {});
  return { stdin, stdout };
}

async function waitUntil(pred, label, timeoutMs = 5000) {
  const deadline = Date.now() + timeoutMs;
  // Synchronous session setup can delay the timer past the deadline after a successful handoff.
  while (!pred()) {
    if (Date.now() >= deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((r) => setTimeout(r, 15));
  }
}

const claude = {
  id: 'claude', name: 'Claude Code', installed: true, inPath: true, installedVersion: '2.1.0',
  latestVersion: '2.1.0', updateStatus: 'up-to-date', source: 'native', activePath: process.execPath, duplicates: [],
};
const item = {
  key: 'config-secret:claude:mcp:1', kind: 'config-secret', fixTier: 'manual-guided', severity: 'warn',
  title: 'Plaintext key in config', subtitle: 'line 1', harness: claude, path: null, actions: ['ask-agent'],
};

async function start({ askAgent }) {
  const tty = makeFakeTty();
  const handoffs = [];
  const savedPatches = [];
  let cfg = normalizeConfig({ ...DEFAULT_CONFIG, askAgent, welcomeSeenVersion: '9.9.9', viewMode: 'full' });
  const persistMock = (patch) => {
    savedPatches.push(patch);
    cfg = normalizeConfig({ ...cfg, ...patch });
    return { ok: true, config: cfg, path: '' };
  };
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1', HM_CACHE_DIR: cacheDir },
    skipInitialRefresh: true,
    escapeCodeTimeout: 10,
    initialState: {
      welcomeModal: null,
      tab: 2,
      harnesses: [claude],
      artifacts: [],
      doctorDiagnostics: {
        items: [item],
        summary: { total: 1, errors: 0, warnings: 1, info: 0, byKind: { 'config-secret': 1 }, byTier: { 'safe-auto': 0, 'confirm-with-diff': 0, 'manual-guided': 1 } },
        pendingFsScan: false,
      },
      config: cfg,
    },
    services: {
      configFileExists: () => true,
      loadConfig: () => cfg,
      saveConfig: persistMock,
      saveConfigSafe: persistMock,
      snapshotSettingsSession: () => ({ ok: true }),
      copyToClipboardAsync: async () => true,
      startInteractiveHandoff: (agent, args) => {
        handoffs.push({ id: agent.id, args });
        return { promise: Promise.resolve({ error: null, status: 0, signal: null }), terminate() {}, isActive: () => false, getPid: () => 1 };
      },
    },
  });
  return { ctl, tty, handoffs, savedPatches, getConfig: () => cfg };
}

test('#752: Doctor [a] with a configured installed agent hands off with no picker', async () => {
  const { ctl, tty, handoffs } = await start({ askAgent: 'claude' });
  tty.stdin.write('a');
  await waitUntil(() => handoffs.length === 1, 'direct handoff');
  assert.equal(handoffs[0].id, 'claude');
  assert.notEqual(ctl.state.actionMenu?.title, 'Troubleshoot with Agent');
});

test('#752: Doctor [a] with askAgent unset opens the picker', async () => {
  const { ctl, tty, handoffs } = await start({ askAgent: null });
  tty.stdin.write('a');
  await waitUntil(() => ctl.state.actionMenu?.title === 'Troubleshoot with Agent', 'picker');
  assert.equal(handoffs.length, 0);
});

test('#752 / #988: action menu labels the configured agent in primary view and puts Ask another agent… under More options ▸', async () => {
  const { ctl, tty, handoffs } = await start({ askAgent: 'claude' });
  tty.stdin.write('\r');
  await waitUntil(() => Boolean(ctl.state.actionMenu), 'doctor menu');

  const menu = ctl.state.actionMenu;
  assert.equal(menu.view, 'primary');
  assert.equal(hasMoreOptions(menu), true);

  const primaryEntries = getActionMenuEntries(menu);
  const primaryLabels = primaryEntries.map((a) => a.label);
  assert.ok(primaryLabels.some((l) => l.startsWith('Ask Claude Code')), primaryLabels.join('|'));
  assert.ok(primaryEntries.some((a) => a.isMoreOptions), 'More options entry must be present in primary view');
  assert.ok(
    !primaryLabels.includes('Ask another agent…'),
    `Ask another agent… must not appear in primary actions: ${primaryLabels.join('|')}`
  );

  // Open More options ▸ via the 'm' shortcut and confirm Ask another agent… lives in the Item section.
  tty.stdin.write('m');
  await waitUntil(() => ctl.state.actionMenu?.view === 'more', 'more options view');

  const moreEntries = getActionMenuEntries(ctl.state.actionMenu);
  const otherIdx = moreEntries.findIndex((a) => a.label === 'Ask another agent…');
  assert.ok(otherIdx >= 0, moreEntries.map((a) => a.label).join('|'));
  assert.equal(moreEntries[otherIdx].tier, 'more');
  assert.equal(moreEntries[otherIdx].scope, 'item');

  const moreRows = getActionMenuRows(ctl.state.actionMenu);
  const itemHeaderIdx = moreRows.findIndex((r) => r.kind === 'header' && r.label === 'Item');
  const tabHeaderIdx = moreRows.findIndex((r) => r.kind === 'header' && r.label === 'Tab');
  const otherRowIdx = moreRows.findIndex((r) => r.kind === 'action' && r.action.label === 'Ask another agent…');
  assert.ok(itemHeaderIdx >= 0 && otherRowIdx > itemHeaderIdx, 'Ask another agent… should sit under Item header');
  if (tabHeaderIdx >= 0) {
    assert.ok(otherRowIdx < tabHeaderIdx, 'Ask another agent… should appear before Tab actions');
  }

  // Navigate to Ask another agent… (if not already selected) and invoke via Enter to launch the forced picker.
  for (let i = 0; i < otherIdx; i += 1) tty.stdin.write('\x1b[B');
  await waitUntil(() => ctl.state.actionMenu?.selected === otherIdx, 'select Ask another agent…');
  tty.stdin.write('\r');
  await waitUntil(() => ctl.state.actionMenu?.title === 'Troubleshoot with Agent', 'forced picker');
  assert.equal(handoffs.length, 0);
});

test('#752: action menu keeps the generic label when the configured agent is missing', async () => {
  const { ctl, tty } = await start({ askAgent: 'codex' });
  tty.stdin.write('\r');
  await waitUntil(() => Boolean(ctl.state.actionMenu), 'doctor menu');
  const labels = ctl.state.actionMenu.actions.map((a) => a.label);
  assert.ok(labels.some((l) => l.startsWith('Ask Agent')), labels.join('|'));
  assert.ok(!labels.includes('Ask another agent…'));
});

test('#988: Settings modal interactively reconfigures askAgent, persists changes, and resets back to prompt', async () => {
  const { ctl, tty, handoffs, savedPatches, getConfig } = await start({ askAgent: null });

  // Open Settings modal with ',' and filter to Ask Agent Default.
  tty.stdin.write(',');
  await waitUntil(() => Boolean(ctl.state.settingsModal), 'settings modal open');
  tty.stdin.write('/');
  await waitUntil(() => ctl.state.settingsModal?.searchMode === true, 'settings search mode');
  tty.stdin.write('ask agent');
  tty.stdin.write('\r');
  await waitUntil(
    () =>
      ctl.state.settingsModal?.searchMode === false &&
      getVisibleSettingsRows(ctl.state.settingsModal)[ctl.state.settingsModal.selected]?.key === 'askAgent',
    'askAgent row selected'
  );

  const selectedAskAgentRow = () => {
    const sm = ctl.state.settingsModal;
    return getVisibleSettingsRows(sm)[sm.selected];
  };

  assert.equal(selectedAskAgentRow().value, 'prompt');
  assert.equal(selectedAskAgentRow().modified, false);

  // Cycle forward with Enter -> first agent id ('claude') and verify persistence.
  tty.stdin.write('\r');
  await waitUntil(() => savedPatches.length === 1, 'persist first askAgent selection');
  assert.deepEqual(savedPatches[0], { askAgent: ASK_AGENT_IDS[0] });
  assert.equal(getConfig().askAgent, ASK_AGENT_IDS[0]);
  assert.equal(ctl.state.config.askAgent, ASK_AGENT_IDS[0]);
  assert.equal(selectedAskAgentRow().value, ASK_AGENT_IDS[0]);
  assert.equal(selectedAskAgentRow().modified, true);

  // Cycle forward with Right arrow -> second agent id ('codex').
  tty.stdin.write('\x1b[C');
  await waitUntil(() => savedPatches.length === 2, 'persist second askAgent selection');
  assert.deepEqual(savedPatches[1], { askAgent: ASK_AGENT_IDS[1] });
  assert.equal(getConfig().askAgent, ASK_AGENT_IDS[1]);
  assert.equal(selectedAskAgentRow().value, ASK_AGENT_IDS[1]);
  assert.equal(selectedAskAgentRow().modified, true);

  // Reset back to prompt via Backspace and verify config + modified state clear cleanly.
  tty.stdin.write('\x7f');
  await waitUntil(() => savedPatches.length === 3, 'persist Backspace reset to prompt');
  assert.deepEqual(savedPatches[2], { askAgent: null });
  assert.equal(getConfig().askAgent, null);
  assert.equal(ctl.state.config.askAgent, null);
  assert.equal(selectedAskAgentRow().value, 'prompt');
  assert.equal(selectedAskAgentRow().modified, false);

  // Re-select first agent ('claude'), then cycle backward with Left arrow back to prompt.
  tty.stdin.write('\r');
  await waitUntil(() => savedPatches.length === 4, 'persist claude again');
  assert.deepEqual(savedPatches[3], { askAgent: ASK_AGENT_IDS[0] });
  tty.stdin.write('\x1b[D');
  await waitUntil(() => savedPatches.length === 5, 'persist Left-arrow cycle back to prompt');
  assert.deepEqual(savedPatches[4], { askAgent: null });
  assert.equal(getConfig().askAgent, null);
  assert.equal(selectedAskAgentRow().value, 'prompt');
  assert.equal(selectedAskAgentRow().modified, false);

  // Set 'claude', close Settings (q), and confirm Doctor [a] now hands off directly to claude.
  tty.stdin.write('\r');
  await waitUntil(() => savedPatches.length === 6, 'persist claude before closing settings');
  assert.equal(ctl.state.config.askAgent, 'claude');
  tty.stdin.write('q');
  await waitUntil(() => !ctl.state.settingsModal, 'settings modal closed');

  tty.stdin.write('a');
  await waitUntil(() => handoffs.length === 1, 'direct handoff after Settings reconfiguration');
  assert.equal(handoffs[0].id, 'claude');
});
