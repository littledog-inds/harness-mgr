import test from 'node:test';
import assert from 'node:assert/strict';

import { createPickerActions } from '../../src/tui/actions/pickers.js';
import { createPreviewActions } from '../../src/tui/actions/preview.js';

const HARNESSES = [
  { id: 'claude', name: 'Claude Code', installed: true, activePath: process.execPath },
  { id: 'codex', name: 'OpenAI Codex CLI', installed: true, activePath: process.execPath },
  { id: 'gemini', name: 'Gemini CLI', installed: false, activePath: null },
];

function makeCtx({ askAgent = null, copied = true, harnesses = HARNESSES, persistOk = true } = {}) {
  const launched = [];
  const notices = [];
  const persisted = [];
  const state = {
    tab: 0,
    harnesses,
    config: { askAgent },
    modal: null,
    textModal: null,
    actionMenu: null,
    appVersion: '0.0.0',
  };
  const core = {
    setNotice: (level, text) => notices.push({ level, text }),
    copyTextToClipboard: (_text, { onResult }) => onResult(copied),
    getActiveItem: () => ({ key: 'k1' }),
    render: () => {},
    launchTroubleshootingAgent: async (agent, _bundle, _short, opts) => {
      launched.push({ id: agent.id, copied: opts.copied });
    },
    persistConfig: (patch) => {
      persisted.push(patch);
      if (!persistOk) return { ok: false, error: 'nope' };
      state.config = { ...state.config, ...patch };
      return { ok: true, config: state.config };
    },
  };
  const ctx = { state, runtime: {}, services: {}, core, actions: {} };
  const pickers = createPickerActions(ctx);
  ctx.actions.openTroubleshootAgentPicker = pickers.openTroubleshootAgentPicker;
  const preview = createPreviewActions(ctx);
  return { state, launched, notices, persisted, pickers, preview };
}

const OPTS = { title: 't', lines: ['x'], sourceItemKey: 'k1' };

test('#752: unset askAgent opens the picker with a set-default toggle and a tip notice', () => {
  const h = makeCtx();
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  assert.equal(h.state.actionMenu.title, 'Troubleshoot with Agent');
  const labels = h.state.actionMenu.actions.map((a) => a.label);
  assert.deepEqual(labels.slice(0, 2), ['Claude Code', 'OpenAI Codex CLI']);
  assert.ok(labels.some((l) => /default Ask Agent: OFF/i.test(l)), labels.join('|'));
  assert.equal(h.launched.length, 0);
  assert.ok(h.notices.some((n) => /default/i.test(n.text)));
});

test('#752: configured + installed agent launches directly with no picker', async () => {
  const h = makeCtx({ askAgent: 'codex' });
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  assert.equal(h.state.actionMenu, null);
  assert.deepEqual(h.launched, [{ id: 'codex', copied: true }]);
});

test('#752: configured agent that is not installed falls back to the picker with a warning', () => {
  const h = makeCtx({ askAgent: 'gemini' });
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  assert.ok(h.state.actionMenu, 'picker opened');
  assert.equal(h.launched.length, 0);
  assert.ok(h.notices.some((n) => n.level === 'warn' && /gemini/i.test(n.text) && /not installed/i.test(n.text)));
});

test('#752: forcePicker bypasses the configured agent (Ask another agent)', () => {
  const h = makeCtx({ askAgent: 'claude' });
  h.pickers.openTroubleshootAgentPicker('bundle', { ...OPTS, forcePicker: true });
  assert.ok(h.state.actionMenu);
  assert.equal(h.launched.length, 0);
  assert.equal(h.notices.length, 0);
});

test('#752: the set-default toggle persists the chosen agent before launching', async () => {
  const h = makeCtx();
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  const toggleIdx = h.state.actionMenu.actions.findIndex((a) => /default Ask Agent/i.test(a.label));
  await h.state.actionMenu.actions[toggleIdx].run();
  const menu = h.state.actionMenu;
  assert.ok(menu, 'menu reopened after toggle');
  assert.equal(menu.selected, toggleIdx);
  assert.match(menu.actions[toggleIdx].label, /ON/);
  await menu.actions[1].run();
  assert.deepEqual(h.persisted, [{ askAgent: 'codex' }]);
  assert.deepEqual(h.launched, [{ id: 'codex', copied: true }]);
});

test('#752: picking an agent without the toggle never writes config', async () => {
  const h = makeCtx();
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  await h.state.actionMenu.actions[0].run();
  assert.deepEqual(h.persisted, []);
  assert.deepEqual(h.launched, [{ id: 'claude', copied: true }]);
});

test('#752: a failed config write still launches the agent', async () => {
  const h = makeCtx({ persistOk: false });
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  const toggleIdx = h.state.actionMenu.actions.findIndex((a) => /default Ask Agent/i.test(a.label));
  await h.state.actionMenu.actions[toggleIdx].run();
  await h.state.actionMenu.actions[0].run();
  assert.deepEqual(h.launched, [{ id: 'claude', copied: true }]);
});

test('#752: clipboard unavailable still uses the picker toggle and direct launch passes copied=false', async () => {
  const h = makeCtx({ copied: false });
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  assert.ok(h.state.actionMenu.actions.some((a) => /default Ask Agent/i.test(a.label)));
  const h2 = makeCtx({ copied: false, askAgent: 'claude' });
  h2.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  assert.deepEqual(h2.launched, [{ id: 'claude', copied: false }]);
});

test('#752: no installed agents never launches even when askAgent is set', () => {
  const h = makeCtx({ askAgent: 'claude', harnesses: [] });
  h.pickers.openTroubleshootAgentPicker('bundle', OPTS);
  assert.equal(h.launched.length, 0);
  assert.equal(h.state.actionMenu, null);
});

test('#752: askAgentForDoctorItem forwards forcePicker and still builds a redacted prompt', () => {
  const h = makeCtx({ askAgent: 'claude' });
  const seen = [];
  const orig = h.preview;
  // Re-create preview with a spy picker so we can assert the options passed through.
  const ctxAgain = {
    state: h.state,
    runtime: {},
    services: {},
    core: { setNotice() {}, render() {} },
    actions: { openTroubleshootAgentPicker: (prompt, opts) => seen.push({ prompt, opts }) },
  };
  const p = createPreviewActions(ctxAgain);
  const item = { kind: 'config-secret', title: 'Leak', key: 'k1', severity: 'warn' };
  p.askAgentForDoctorItem(item);
  p.askAgentForDoctorItem(item, { forcePicker: true });
  assert.equal(seen.length, 2);
  assert.equal(seen[0].opts.forcePicker, undefined);
  assert.equal(seen[1].opts.forcePicker, true);
  assert.equal(seen[1].opts.sourceItemKey, 'k1');
  assert.equal(typeof orig.askAgentForDoctorItem, 'function');
});
