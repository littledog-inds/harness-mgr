import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { emitKeypressEvents } from 'node:readline';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { checkShortcutUniqueness } from '../../scripts/lib/ux-shortcuts.mjs';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createDoctorBatchActions } from '../../src/tui/actions/doctor-batch.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { buildCommandPaletteItems } from '../../src/tui/palette.js';
import { buildEcosystemActionMenu, getEcosystemItems } from '../../src/tui/ecosystem.js';
import { buildHelpOverlay } from '../../src/tui/render.js';
import { stripAnsi } from '../../src/ansi.js';

test('#1279: no duplicate shortcut within global + tab or a focused modal', () => {
  assert.deepEqual(checkShortcutUniqueness(), []);
});

test('#1279: ux check rejects shadowed global, tab, helper and modal bindings in actual controllers', () => {
  const read = (file) => readFileSync(new URL('../../src/tui/' + file, import.meta.url), 'utf8').replaceAll('\r\n', '\n');
  // Plain c is available inside Help even though the lifecycle controller owns Ctrl+C.
  for (const guard of ['!(key.ctrl)', '!!!(key.ctrl)', '!!(!key.ctrl)', '!(key?.ctrl === true)', 'key.ctrl === false', '!key.ctrl']) {
    const violations = checkShortcutUniqueness((file) => {
      const src = read(file);
      if (file !== 'keypress/simple-modals.js') return src;
      return src.replace("if (str === 'a')", `if (${guard} && key.name === 'c') return true;\n  if (str === 'a')`);
    });
    assert.deepEqual(violations, [], guard);
  }
  for (const [file, handler, condition, scope, key] of [
    ['doctor-tab', 'handleDoctorTabKeypress', "str === 'q'", 'doctor', 'q'],
    ['doctor-tab', 'handleDoctorTabKeypress', "_key?.ctrl && _key.name === 'k'", 'doctor', 'Ctrl+K'],
    ['doctor-tab', 'handleDoctorTabKeypress', "key?.ctrl && key.name === 'a'", 'doctor', 'Ctrl+A'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "str === 'd' && item?.kind === 'skill'", 'ecosystem', 'd'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "str === 'H'", 'ecosystem', 'H'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "!_key?.ctrl && _key?.name === 'h'", 'ecosystem', 'h'],
    ['simple-modals', 'handleHelpModalKeypress', "str === 'a'", 'help', 'a'],
    ['simple-modals', 'handleHelpModalKeypress', "key?.ctrl && key.name === 'c'", 'help', 'Ctrl+C'],
    ['simple-modals', 'handleHelpModalKeypress', "(key.name === 'c' || key.name === 'x') && key.ctrl", 'help', 'Ctrl+C'],
    ['simple-modals', 'handleHelpModalKeypress', "key.ctrl && (key.name === 'x' || key.name === 'c')", 'help', 'Ctrl+C'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "(_key.ctrl && _key.name === 'y') || (!_key.ctrl && _key.name === 'h')", 'ecosystem', 'h'],
    ...[
      "(key.ctrl) && key.name === 'c'",
      "!!(key.ctrl) && key.name === 'c'",
      "key.name === 'c' && ! !key.ctrl",
      "!!key.ctrl !== false && key.name === 'c'",
      "key.name === 'c' && (key?.ctrl === true)",
      "(key.ctrl || key.ctrl && key.shift) && key.name === 'c'",
      "key.name === 'c' && (\n    key.ctrl\n  )",
      "((key.ctrl !== false)) && key.name === 'c'",
    ].map((condition) => ['simple-modals', 'handleHelpModalKeypress', condition, 'help', 'Ctrl+C']),
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "!(_key.ctrl) && _key.name === 'h'", 'ecosystem', 'h'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "(_key.ctrl || _key.shift) && _key.name === 'h'", 'ecosystem', 'h'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "!(!_key.ctrl && _key.shift) && _key.name === 'h'", 'ecosystem', 'h'],
    ['ecosystem-tab', 'handleEcosystemTabKeypress', "[false, true].includes(_key.ctrl) && _key.name === 'h'", 'ecosystem', 'h'],
    ['global', 'handleFilterInputKeypress', "key.name === 'c' && key.ctrl", 'filter', 'Ctrl+C'],
    ...['c', 'u', 'o', 'w'].map((key) => ['simple-modals', 'handleAboutModalKeypress', `str === '${key}'`, 'about', key]),
    ['list-modals', 'handleConfirmModalKeypress', "key?.name === 'tab'", 'confirm', 'tab'],
    ['skill-drift-modal', 'handleSkillDriftModalKeypress', "str === 'k'", 'skillDrift', 'k'],
    ['backup-modal', 'handleFilesPaneKey', "str === 'u'", 'backup/files', 'u'],
    ['settings/keys', 'handleCategoryRailKey', "str === 'q'", 'settings/categories', 'q'],
    ['settings/keys', 'handleMainRowNavKey', "str === '/'", 'settings/values', '/'],
    ['settings/keys', 'handleRowValueKey', "str === 'j'", 'settings/values', 'j'],
    ['settings/keys', 'handleRowTriggerKey', "isEnterKey(key, str)", 'settings/triggers', 'enter'],
    ['settings/keys-submodals', 'handlePinPickerKey', "str === 'q'", 'settings/pins', 'q'],
  ]) {
    const target = file.includes('/') ? file + '.js' : 'keypress/' + file + '.js';
    const violations = checkShortcutUniqueness((path) => {
      const src = read(path);
      if (path !== target) return src;
      const pos = src.indexOf('\n', src.indexOf('function ' + handler + '('));
      return src.slice(0, pos) + '\n  if (' + condition + ') return true;' + src.slice(pos);
    });
    assert.ok(violations.some((v) => v.message.includes(scope + ': duplicate shortcut [' + key + ']')), JSON.stringify(violations));
  }
});

// Decode the actual bytes emitted by terminals via the same Node API as the TUI.
function decode(bytes) {
  const input = new PassThrough();
  emitKeypressEvents(input);
  const events = [];
  input.on('keypress', (str, key) => events.push([str, key]));
  input.end(bytes);
  assert.equal(events.length, 1);
  return events[0];
}

const findings = [
  { key: 'hook', title: 'Hook', kind: 'hook-crlf', fixTier: 'safe-auto', path: 'hook.sh' },
  { key: 'lsp', title: 'LSP', kind: 'lsp-broken', fixTier: 'confirm-with-diff' },
  { key: 'manual', title: 'Manual', kind: 'config-secret', fixTier: 'manual-guided' },
];

function harness(tab, items = findings) {
  const state = createInitialTuiState({ tab: 2, tempRevealedTab: tab, loading: false, doctorDiagnostics: { items } });
  if (items[0]?.kind === 'skill') state.ecosystem.skills = [{ name: 'demo', ...items[0].skill }];
  if (items[0]?.kind === 'shell') state.shellProfiles = [{ id: 'profile', exists: true, ...items[0].shell }];
  const calls = [];
  const ctx = {
    state, services: {}, runtime: { lastHitMap: {} }, actionMenu: {},
    core: {
      isSmallTerminal: () => false, render() {}, resetTabSelection() {},
      getActiveItem: () => items[state.selected[2]], setNotice: (_, text) => calls.push(text),
      refreshSelected: () => calls.push('refresh'),
    },
    actions: {
      askAgentForDoctorItem: (item) => calls.push(item.key),
      openDoctorFixAuditModal: () => calls.push('audit'),
      shellProfileDiff: () => calls.push('diff'), shellProfileHistory: () => calls.push('history'),
      shellProfileRestore: () => calls.push('restore'), confirmRemoveSkillCopy: () => calls.push('remove'),
      confirmUninstallItem: () => calls.push('uninstall'),
    },
  };
  Object.assign(ctx.actions, createDoctorBatchActions(ctx));
  const dispatch = createKeypressHandler(ctx);
  const press = (key) => dispatch(...decode(key));
  const palette = buildCommandPaletteItems(state, { pressKey: press });
  return { state, calls, dispatch, press, palette };
}

test('#1279: Doctor a asks on each tier before and during a batch, A still audits', async () => {
  const { state, calls, press } = harness('doctor');
  for (const selected of [[], ['doctor:hook']]) {
    state.batchSelected = new Set(selected);
    for (const [i, item] of findings.entries()) {
      state.selected[2] = i;
      await press('a');
      assert.deepEqual(calls.splice(0), [item.key]);
      assert.deepEqual([...state.batchSelected], selected);
    }
  }
  await press('A');
  assert.deepEqual(calls, ['audit']);
});

test('#1279: S and Ctrl+A toggle visible fixable items even on a manual row and preserve unrelated selections', async () => {
  const { state, calls, press, dispatch } = harness('doctor');
  state.selected[2] = 2;
  state.batchSelected = new Set(['installed:other', 'doctor:hook']);
  for (const key of ['S', '\x01']) {
    await press(key);
    assert.deepEqual([...state.batchSelected].sort(), ['doctor:hook', 'doctor:lsp', 'installed:other']);
    await press(key);
    assert.deepEqual([...state.batchSelected], ['installed:other']);
  }
  await dispatch('a', { name: 'a', ctrl: true });
  state.filter = 'Hook';
  await press('S');
  assert.deepEqual([...state.batchSelected].sort(), ['doctor:lsp', 'installed:other']);
  assert.ok(calls.every((s) => /^(Selected all|Cleared fixable)/.test(s)), JSON.stringify(calls));
});

test('#1279: empty or manual-only lists never fall back to Ask Agent for either batch key', async () => {
  for (const items of [[], [findings[2]]]) {
    const { state, calls, press } = harness('doctor', items);
    await press('S');
    await press('\x01');
    assert.deepEqual(calls, Array(2).fill('No fixable Doctor items available to select'));
    state.filtering = true;
    await press('a');
    await press('S');
    await press('\x01');
    assert.equal(state.filter, 'aS');
    assert.equal(calls.length, 2);
    assert.equal(state.batchSelected.size, 0);
  }
});

test('#1279: H always filters, d only diffs, h only opens history, and r always refreshes', async () => {
  for (const kind of ['shell', 'skill', 'lsp', 'mcp', 'mcp-group', 'config', 'rule', 'hook', 'statusline', null]) {
    const items = kind ? [{ kind, shell: { drift: { snapshotId: 'backup' } }, skill: { paths: ['one', 'two'] } }] : [];
    const { state, calls, press } = harness('ecosystem', items);
    state.ecosystemHideUnconfigured = false;
    await press('H');
    assert.equal(state.ecosystemHideUnconfigured, true, kind);
    await press('d');
    await press('h');
    await press('u');
    await press('r');
    assert.equal(state.ecosystemHideUnconfigured, true, kind);
    assert.deepEqual(calls, kind === 'shell' ? ['diff', 'history', 'restore', 'refresh'] : ['refresh'], kind);
    await press('H');
    assert.equal(state.ecosystemHideUnconfigured, false);
    if (kind === 'skill') {
      await press('X');
      assert.deepEqual(calls, ['refresh', 'uninstall']);
    }
  }
});

test('#1279: skill removal remains an explicit action on the chosen copy', () => {
  const item = { kind: 'skill', name: 'demo', skill: { paths: ['demo/SKILL.md'] } };
  const calls = [];
  const menu = buildEcosystemActionMenu(item, { onRemoveSkillCopy: (...args) => calls.push(args) });
  const remove = menu.actions.find((a) => a.id.startsWith('remove-skill:'));
  assert.equal(remove.destructive, true);
  assert.doesNotMatch(remove.hint, /\[d\]/);
  remove.run();
  assert.deepEqual(calls, [['demo/SKILL.md', item]]);
});

test('#1279: help and palette expose the same keys, including temporarily revealed tabs', async () => {
  const { state, palette, calls } = harness('doctor');
  const help = stripAnsi(buildHelpOverlay(120, { ...state, helpScroll: 999 }, 40).join('\n'));
  for (const label of ['Ask Agent', 'Ctrl+A', 'Shell profiles', 'History', 'skill removal']) assert.ok(help.includes(label), label);
  assert.equal(palette.find((i) => i.id === 'view:inspect-details').hint, 'I');
  const ask = palette.find((i) => i.hint === 'a');
  const select = palette.find((i) => i.hint === 'S / Ctrl+A');
  assert.match(ask.label, /Ask Agent/);
  await ask.run();
  await select.run();
  assert.equal(calls[0], 'hook');
  assert.equal(state.batchSelected.size, 2);
  const skill = harness('ecosystem', [{ kind: 'skill' }]);
  assert.equal(getEcosystemItems(skill.state)[skill.state.selected[3]]?.kind, 'skill');
  assert.ok(!skill.palette.some((i) => ['d', 'h', 'u'].includes(i.hint)));
  const noBackup = harness('ecosystem', [{ kind: 'shell', shell: {} }]);
  assert.ok(noBackup.palette.some((i) => i.hint === 'h'));
  assert.ok(!noBackup.palette.some((i) => i.hint === 'u'));
  const eco = harness('ecosystem', [{ kind: 'shell', shell: { drift: { snapshotId: 'backup' } } }]);
  for (const key of ['H', 'd', 'h', 'u']) await eco.palette.find((i) => i.hint === key).run();
  assert.deepEqual(eco.calls, ['diff', 'history', 'restore']);
});
