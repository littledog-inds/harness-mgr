import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

import { runTui } from '../src/tui.js';
import { DEFAULT_CONFIG } from '../src/config.js';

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
  while (Date.now() < deadline) {
    if (pred()) return;
    await new Promise((r) => setTimeout(r, 15));
  }
  throw new Error(`timed out waiting for ${label}`);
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
  const cfg = { ...DEFAULT_CONFIG, askAgent, welcomeSeenVersion: '9.9.9', viewMode: 'full' };
  const ctl = await runTui({
    stdin: tty.stdin,
    stdout: tty.stdout,
    signalTarget: new EventEmitter(),
    exitFn: () => {},
    env: { TERM: 'xterm-256color', HM_NO_WELCOME: '1' },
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
      copyToClipboardAsync: async () => true,
      startInteractiveHandoff: (agent, args) => {
        handoffs.push({ id: agent.id, args });
        return { promise: Promise.resolve({ error: null, status: 0, signal: null }), terminate() {}, isActive: () => false, getPid: () => 1 };
      },
    },
  });
  return { ctl, tty, handoffs };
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

test('#752: action menu labels the configured agent and offers Ask another agent…', async () => {
  const { ctl, tty, handoffs } = await start({ askAgent: 'claude' });
  tty.stdin.write('\r');
  await waitUntil(() => Boolean(ctl.state.actionMenu), 'doctor menu');
  const labels = ctl.state.actionMenu.actions.map((a) => a.label);
  assert.ok(labels.some((l) => l.startsWith('Ask Claude Code')), labels.join('|'));
  const other = ctl.state.actionMenu.actions.find((a) => a.label === 'Ask another agent…');
  assert.ok(other, labels.join('|'));
  await other.run();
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
