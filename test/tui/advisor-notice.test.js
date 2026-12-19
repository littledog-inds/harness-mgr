import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { getIconMode, setColorEnabled, setIconMode, setTruecolorOverride, stripAnsi, theme, visibleLength } from '../../src/ansi.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { createAdvisorActions } from '../../src/tui/actions/advisor.js';
import { maybeAttachAdvisorUpgradeNotice } from '../../src/tui/advisor.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { renderFrame } from '../../src/tui/render.js';
import { buildFooter } from '../../src/tui/render-panels.js';
import { createInitialTuiState, getTopActiveModal } from '../../src/tui/state.js';
import { rmTemp } from '../helpers/rm-temp.js';

const ids = ['claude', 'codex', 'gemini', 'agy', 'opencode', 'hermes'];

function fixture(t, platform = process.platform, isWsl = false) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1280-'));
  const icons = getIconMode();
  t.after(() => {
    setIconMode(icons);
    setColorEnabled(null);
    setTruecolorOverride(null);
    rmTemp(home);
  });
  const env = { HOME: home, USERPROFILE: home, platform, isWsl };
  const config = { ...DEFAULT_CONFIG, advisorLastReviewedVersion: '2.17.0' };
  const state = createInitialTuiState({ config, appVersion: '2.17.0', harnesses: ids, mouseEnabled: true });
  const notice = maybeAttachAdvisorUpgradeNotice(state, config, state.appVersion, env);
  assert.equal(notice.newlyDetectedHarnesses.length, 6);
  assert.ok(notice.count > 6, 'count recommendations separately from harnesses');
  assert.equal(notice.text, `${notice.count} new recommended settings (6 harnesses) — press W or run hm setup --new`);
  return { state, env, notice };
}

function footer(state, width, hitMap = {}, rows = 18) {
  const line = stripAnsi(renderFrame(state, width, rows, hitMap)).split('\n')[rows - 1];
  assert.equal(visibleLength(line), width);
  return line;
}

for (const [platform, isWsl, icons, color] of [
  ['win32', false, 'ascii', false],
  ['darwin', false, 'unicode', true],
  ['linux', false, 'unicode', false],
  ['linux', true, 'ascii', true],
]) {
  test(`#1280 six harnesses pin W review at 60/80/120/160 columns on ${isWsl ? 'WSL' : platform}`, (t) => {
    const { state, notice } = fixture(t, platform, isWsl);
    setColorEnabled(color);
    setTruecolorOverride(color);
    setIconMode(icons);
    const map = {};
    const review = stripAnsi(theme.keyCap('W')) + ' review';
    const log = stripAnsi(theme.keyCap('N')) + ' log';
    const dismiss = stripAnsi(theme.keyCap('Esc')) + ' dismiss';
    for (const width of [60, 80, 120, 160, 240]) {
      const line = footer(state, width, map);
      assert.ok(line.includes(`${notice.count} new`), line);
      assert.ok(line.trimEnd().endsWith([review, log, dismiss].join('  ')), line);
      assert.doesNotMatch(line, /press W|hm setup|…|\.\.\./);
      if (width >= 80) assert.ok(line.includes('(6 harnesses)'), line);
      const { row, startCol, endCol } = map.advisorReviewBtn;
      assert.equal(row, 18);
      assert.equal(line.slice(startCol - 1, endCol), review);
    }
    state.errorInboxUnfiled = 1234;
    for (let width = 60; width <= 240; width++) {
      const line = stripAnsi(buildFooter(state, width));
      assert.ok(visibleLength(line) <= width);
      assert.ok(line.includes(review) && line.endsWith(dismiss), line);
      assert.ok(line.includes(stripAnsi(theme.keyCap('!'))), line);
      assert.doesNotMatch(line, /…|\.\.\./);
    }
  });
}

test('#1280 count only matching harnesses and remove stale click targets on resize or replacement', (t) => {
  const { state, env } = fixture(t);
  setColorEnabled(false);
  state.config = { ...state.config, ignoredHarnesses: ['codex'], advisorSeenHarnesses: ['agy'] };
  state.harnesses = [...ids, 'claude'];
  const notice = maybeAttachAdvisorUpgradeNotice(state, state.config, state.appVersion, env);
  assert.match(notice.text, /\(4 harnesses\) — press W or run hm setup --new$/);
  const map = {};
  for (const width of [60, 80, 120, 160]) {
    const line = footer(state, width, map);
    assert.match(line, /\[W\] review/);
    const { startCol, endCol } = map.advisorReviewBtn;
    assert.equal(line.slice(startCol - 1, endCol), '[W] review');
  }
  renderFrame(state, 59, 18, map);
  assert.equal(map.advisorReviewBtn, null);
  assert.match(footer(state, 120, map), /\(4 harnesses\)  \[W\] review/);
  state.notice = { level: 'info', text: notice.text };
  assert.doesNotMatch(footer(state, 120, map), /\[W\] review/);
  assert.equal(map.advisorReviewBtn, null);
});

test('#1280 W opens only new settings, Esc restores the notice, and a completed review clears it', async (t) => {
  const { state, env, notice } = fixture(t);
  const runtime = { lastHitMap: {} };
  let saving;
  const core = {
    env, isSmallTerminal: () => false, render() {},
    trackAdvisorOp: (op) => { saving = op; },
    persistConfig: (patch) => ({ ok: true, config: { ...state.config, ...patch } }),
    applyConfigState: (config) => { state.config = config; },
    setNotice: (level, text) => { state.notice = { level, text }; },
  };
  const services = { loadConfig: () => state.config };
  const ctx = { state, runtime, services, core, actions: {}, actionMenu: {} };
  ctx.actions = createAdvisorActions(ctx);
  const key = createKeypressHandler(ctx);
  const mouse = createMouseHandler(ctx);
  const map = runtime.lastHitMap;
  setColorEnabled(false);
  footer(state, 160, map);
  const wide = map.advisorReviewBtn;
  footer(state, 60, map, 22);
  const { row, startCol, endCol } = map.advisorReviewBtn;
  assert.equal(row, 22);
  assert.notEqual(startCol, wide.startCol);
  await mouse({ btn: 32, row, col: startCol });
  await mouse({ btn: 0, row, col: endCol, release: true });
  await mouse({ btn: 0, row, col: startCol - 1 });
  await mouse({ btn: 0, row, col: endCol + 1 });
  assert.equal(state.advisorModal, null);
  await mouse({ btn: 0, row, col: endCol });
  assert.equal(getTopActiveModal(state), 'advisor');
  assert.equal(state.advisorModal.onlyNew, true);
  assert.doesNotMatch(footer(state, 60, map), /\[W\] review/);
  assert.equal(map.advisorReviewBtn, null);
  await key('\x1b', { name: 'escape' });
  assert.match(footer(state, 60, map), /\[W\] review/);
  state.filtering = true;
  assert.match(footer(state, 60, map), /Filter:/);
  assert.equal(map.advisorReviewBtn, null);
  await key('W', { name: 'w', shift: true });
  assert.equal(state.filter, 'W');
  await key('\x1b', { name: 'escape' });
  await key('W', { name: 'w', shift: true });
  assert.equal(getTopActiveModal(state), 'advisor');
  assert.equal(state.advisorModal.onlyNew, true);
  assert.equal(state.advisorModal.items.length, notice.count);
  for (let i = 0; i < notice.count; i++) await key('k', { name: 'k' });
  assert.equal(state.advisorModal.phase, 'summary');
  await key('\r', { name: 'return' });
  await saving;
  assert.equal(state.advisorModal, null);
  assert.equal(state.notice.level, 'ok');
  assert.deepEqual(state.config.advisorSeenHarnesses, [...ids].sort());
  assert.doesNotMatch(footer(state, 120, map), /\[W\] review/);
  assert.equal(map.advisorReviewBtn, null);
  state.notice = null;
  assert.equal(maybeAttachAdvisorUpgradeNotice(state, state.config, state.appVersion, env), null);
});
