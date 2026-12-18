import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createInitialTuiState, getTopActiveModal, dismissActiveModal } from '../../src/tui/state.js';
import { createKeypressHandler } from '../../src/tui/keypress.js';
import { createMouseHandler } from '../../src/tui/mouse.js';
import { createTuiActions } from '../../src/tui/actions.js';
import { createSkillDriftActions } from '../../src/tui/actions/skill-drift.js';
import { createActionMenuController } from '../../src/tui/action-menu.js';
import { handleDoctorTabKeypress } from '../../src/tui/keypress/doctor-tab.js';
import { handleEcosystemTabKeypress } from '../../src/tui/keypress/ecosystem-tab.js';
import { buildEcosystemActionMenu } from '../../src/tui/ecosystem.js';
import { buildSkillDriftModal, SKILL_DRIFT_OPTIONS, describeSkillDriftCopies } from '../../src/tui/skill-drift.js';
import { renderFrame } from '../../src/tui/render.js';
import { buildAsciiFrame, getIconMode, setIconMode, stripAnsi, visibleLength } from '../../src/ansi.js';
import { scanSkills } from '../../src/ecosystem/skills.js';
import { planDoctorFix, applyDoctorFix } from '../../src/doctor-fixers.js';
import { rmTemp } from '../helpers/rm-temp.js';

const IS_WIN = process.platform === 'win32';

// Pins, backups and activity logs must never touch the real config directory.
const sandbox = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-583-tui-')));
const prevConfigDir = process.env.HM_CONFIG_DIR;
process.env.HM_CONFIG_DIR = path.join(sandbox, 'config');
after(() => {
  if (prevConfigDir === undefined) delete process.env.HM_CONFIG_DIR;
  else process.env.HM_CONFIG_DIR = prevConfigDir;
  rmTemp(sandbox);
});

function fakeSkill(name = 'demo') {
  const agents = `/home/user/.agents/skills/${name}/SKILL.md`;
  const claude = `/home/user/.claude/skills/${name}/SKILL.md`;
  return {
    name,
    scopes: ['Universal (~/.agents)', 'Claude (~/.claude)'],
    paths: [agents, claude],
    copyHashes: [
      { path: claude, realPath: claude, scope: 'Claude (~/.claude)', hash: 'bbb', version: '1.0.0', isSymlink: false, isDanglingSymlink: false },
      { path: agents, realPath: agents, scope: 'Universal (~/.agents)', hash: 'aaa', version: '2.0.0', isSymlink: false, isDanglingSymlink: false, lockSource: 'github:org/demo' },
    ],
  };
}

function fakeItem(sk = fakeSkill()) {
  return { key: `skill-override:${sk.name}`, kind: 'skill-override', severity: 'info', title: `Skill ${sk.name} (customized override)`, skill: sk, path: sk.paths[0] };
}

/** Skill-drift controller wired to spies for the flows it delegates to. */
function harness({ cols = 100, rows = 30 } = {}) {
  const state = createInitialTuiState({ loading: false });
  state.config = { ...state.config, pinnedSkillOverrides: { other: { scopes: ['claude'], canonicalVersion: '1.0.0' } } };
  const calls = { confirm: [], preview: [], notices: [], persisted: [], authorized: [], refreshed: 0 };
  const runtime = { lastCols: cols, lastRows: rows, lastHitMap: {}, exited: false };
  const core = {
    stdout: { columns: cols, rows },
    render: () => {},
    setNotice: (level, text) => calls.notices.push({ level, text }),
    persistConfig: (patch) => {
      calls.persisted.push(patch);
      return { ok: true, config: { ...state.config, ...patch } };
    },
    refreshAfterMutation: async () => {
      calls.refreshed++;
    },
    isSmallTerminal: () => false,
    clearToastTimer: () => {},
    resetTabSelection: () => {},
  };
  const services = {
    loadConfig: () => state.config,
    authorizeMutation: (what) => {
      calls.authorized.push(what);
      return true;
    },
  };
  /** @type {Record<string, any>} */
  const actions = {};
  const ctx = { state, runtime, services, core, actions, actionMenu: {} };
  Object.assign(actions, createSkillDriftActions(ctx), {
    confirmApplyDoctorItemFix: async (item, opts) => calls.confirm.push({ item, opts }),
    previewDoctorItem: (item) => {
      calls.preview.push(item);
      state.textModal = { title: 'Preview', lines: ['x'], scrollOffset: 0 };
    },
  });
  const press = createKeypressHandler(ctx);
  const mouse = createMouseHandler(ctx);
  return { state, runtime, core, services, actions, calls, ctx, mouse, key: (str, name = str) => press(str, { name }) };
}

function frame(state, cols = 100, rows = 30) {
  const hitMap = { modalItems: [], tabs: [], rows: [], topChips: [], filterPills: [], filterPillArrows: [], settingsCategories: [] };
  const out = renderFrame(state, cols, rows, hitMap);
  return { text: stripAnsi(out), lines: out.split('\n'), hitMap };
}

test('#583: f on a Doctor skill-override opens the Resolve Skill Drift modal', async () => {
  const h = harness();
  const item = fakeItem();
  h.core.getActiveItem = () => item;
  assert.equal(await handleDoctorTabKeypress(h.ctx, 'f', { name: 'f' }), true);
  assert.equal(getTopActiveModal(h.state), 'skillDrift');
  assert.equal(h.state.skillDriftModal.item, item);
  assert.equal(h.calls.confirm.length, 0, 'f opens the chooser, not the fix');
});

test('#583: modal shows each copy with scope, version, lock, link type and canonical marker; fits 60x18 to 110x32', () => {
  const h = harness();
  h.actions.openSkillDriftModal(fakeItem());
  for (const [cols, rows] of [[100, 30], [60, 18], [110, 32]]) {
    const { text, lines, hitMap } = frame(h.state, cols, rows);
    assert.match(text, /Resolve Skill Drift . demo/);
    assert.match(text, /agents\s+2\.0\.0\s+lock\s+dir\s+canonical/);
    assert.match(text, /claude\s+1\.0\.0\s+\S+\s+dir/);
    assert.match(text, /~\/\.agents\/skills\/demo/);
    assert.doesNotMatch(text, /\/home\/user/);
    assert.equal(hitMap.modalItems.length, SKILL_DRIFT_OPTIONS.length);
    for (const opt of ['Link to canonical', 'Copy canonical', 'View diff', 'Keep separate (pin override)', 'Cancel']) {
      assert.ok(text.includes(opt), `${opt} at ${cols}x${rows}`);
    }
    assert.ok(lines.every((l) => visibleLength(l) <= cols), `frame fits ${cols}`);
    const built = buildSkillDriftModal(h.state.skillDriftModal, cols, rows - 4);
    const boxW = Math.min(cols, 78);
    assert.ok(built.lines.every((l) => visibleLength(l) <= boxW), `box lines fit ${boxW}`);
  }
});

test('#583: canonical row comes first; symlink, junction and dangling copies are labelled', () => {
  const sk = fakeSkill();
  sk.copyHashes.push(
    { path: '/home/user/.codex/skills/demo/SKILL.md', scope: 'Codex', hash: 'aaa', isSymlink: true },
    { path: '/home/user/.cursor/skills/demo/SKILL.md', scope: 'Cursor', hash: null, isSymlink: true, isDanglingSymlink: true }
  );
  const rows = describeSkillDriftCopies(sk, { platform: 'linux' });
  assert.deepEqual(rows.map((r) => [r.scopeId, r.linkType, r.canonical]), [
    ['agents', 'dir', true],
    ['claude', 'dir', false],
    ['codex', 'symlink', false],
    ['cursor', 'dangling', false],
  ]);
  assert.equal(describeSkillDriftCopies(sk, { platform: 'win32' })[2].linkType, 'junction');
  assert.equal(rows[1].version, '1.0.0');
  assert.equal(describeSkillDriftCopies({ copyHashes: [{ path: '/x/SKILL.md', scope: 'X' }] })[0].version, null);
});

test('#583: pinned re-alert line and ASCII mode stay ASCII-only (user names stay verbatim, #690)', () => {
  const prev = getIconMode();
  try {
    setIconMode('ascii');
    const sk = fakeSkill('démo★');
    const item = { ...fakeItem(sk), pinnedOverride: { pinnedVersion: '1.0.0', canonicalVersion: '2.0.0' } };
    for (const [w, hgt] of [[60, 14], [110, 28]]) {
      const plain = stripAnsi(buildAsciiFrame(() => buildSkillDriftModal({ item, selected: 0, scroll: 0 }, w, hgt).lines.join('\n')));
      assert.ok(plain.includes('démo★'), `name kept verbatim at ${w}x${hgt}`);
      const chrome = plain.split('démo★').join('');
      assert.equal(chrome.match(/[^\x00-\x7f]/g), null, `non-ASCII at ${w}x${hgt}: ${plain}`);
      assert.match(plain, /Pin re-opened: canonical moved 1\.0\.0 -> 2\.0\.0/);
      assert.match(plain, /\* agents/);
    }
  } finally {
    setIconMode(prev);
  }
});

test('#583: l and c (exact lowercase) hand off to the Tier 2 confirm with the strategy and confirmAmbiguous', async () => {
  for (const [str, strategy] of [['l', 'link'], ['c', 'copy']]) {
    const h = harness();
    const item = fakeItem();
    h.actions.openSkillDriftModal(item);
    await h.key(str.toUpperCase());
    assert.ok(h.state.skillDriftModal, `uppercase ${str.toUpperCase()} must not trigger lowercase [${str}]`);
    assert.equal(h.calls.confirm.length, 0);
    await h.key(str);
    assert.equal(h.state.skillDriftModal, null, `${str} closes the modal`);
    assert.equal(h.calls.confirm.length, 1);
    assert.equal(h.calls.confirm[0].item, item);
    assert.deepEqual(h.calls.confirm[0].opts, { skillStrategy: strategy, confirmAmbiguous: true });
  }
});

test('#583: D opens the redacted diff above the modal; Esc on it returns to the modal', async () => {
  const h = harness();
  const item = fakeItem();
  h.actions.openSkillDriftModal(item);
  await h.key('d');
  assert.deepEqual(h.calls.preview, [item]);
  assert.equal(getTopActiveModal(h.state), 'text');
  dismissActiveModal(h.state);
  assert.equal(getTopActiveModal(h.state), 'skillDrift');
});

test('#583: k pins the override with scopes and canonical version, keeps other pins, and refreshes Doctor', async () => {
  const h = harness();
  const item = fakeItem();
  h.state.doctorDiagnostics = { items: [item, { key: 'x', kind: 'arch', severity: 'warn', title: 'Arch' }] };
  h.actions.openSkillDriftModal(item);
  await h.key('k');
  assert.equal(h.state.skillDriftModal, null);
  assert.deepEqual(h.calls.authorized, ['pin a skill override']);
  assert.equal(h.calls.persisted.length, 1);
  const pins = h.calls.persisted[0].pinnedSkillOverrides;
  assert.deepEqual(Object.keys(pins).sort(), ['demo', 'other']);
  assert.deepEqual(pins.demo.scopes, ['claude']);
  assert.equal(pins.demo.canonicalVersion, '2.0.0');
  assert.equal(h.state.config.pinnedSkillOverrides.demo.canonicalVersion, '2.0.0');
  assert.deepEqual(h.state.doctorDiagnostics.items.map((i) => i.kind), ['arch'], 'the pinned finding is hidden at once');
  assert.ok(h.calls.notices.some((n) => n.level === 'ok' && /Pinned demo: Doctor stays quiet until the canonical major version changes/.test(n.text)));
  assert.equal(h.calls.refreshed, 1);

  const denied = harness();
  denied.services.authorizeMutation = () => false;
  denied.actions.openSkillDriftModal(item);
  await denied.key('k');
  assert.equal(denied.calls.persisted.length, 0, 'a denied mutation writes nothing');
});

test('#583: Esc and q cancel; arrows + Enter and mouse clicks run options', async () => {
  for (const [str, name] of [['\x1b', 'escape'], ['q', 'q']]) {
    const h = harness();
    h.actions.openSkillDriftModal(fakeItem());
    await h.key(str, name);
    assert.equal(getTopActiveModal(h.state), null);
    assert.equal(h.calls.confirm.length + h.calls.persisted.length, 0);
  }
  const nav = harness();
  nav.actions.openSkillDriftModal(fakeItem());
  await nav.key('', 'down');
  await nav.key('\r', 'return');
  assert.equal(nav.calls.confirm[0].opts.skillStrategy, 'copy');

  const clicked = harness();
  clicked.state.mouseEnabled = true;
  clicked.actions.openSkillDriftModal(fakeItem());
  const { hitMap } = frame(clicked.state);
  clicked.runtime.lastHitMap = hitMap;
  const linkRow = hitMap.modalItems[0];
  await clicked.mouse({ btn: 0, col: linkRow.startCol, row: linkRow.rowStart });
  assert.equal(clicked.calls.confirm[0].opts.skillStrategy, 'link');
});

test('#583: Ecosystem f and action menus open the modal for override skills only', async () => {
  const h = harness();
  const sk = fakeSkill();
  const row = { kind: 'skill', name: sk.name, skill: sk, path: sk.paths[0] };
  h.core.getActiveItem = () => row;
  assert.equal(await handleEcosystemTabKeypress(h.ctx, 'f', { name: 'f' }), true);
  assert.equal(getTopActiveModal(h.state), 'skillDrift');
  assert.equal(h.state.skillDriftModal.item.kind, 'skill-override');
  assert.equal(h.state.skillDriftModal.item.key, 'skill-override:demo');
  assert.equal(h.state.skillDriftModal.item.skill, sk);

  const same = { ...fakeSkill(), copyHashes: fakeSkill().copyHashes.map((c) => ({ ...c, hash: 'aaa' })) };
  h.state.skillDriftModal = null;
  h.core.getActiveItem = () => ({ kind: 'skill', name: 'demo', skill: same });
  assert.equal(await handleEcosystemTabKeypress(h.ctx, 'f', { name: 'f' }), false, 'identical copies are not drift');

  let opened = null;
  const menu = buildEcosystemActionMenu(row, { onResolveSkillDrift: (it) => (opened = it) });
  const entry = menu.actions.find((a) => a.id === 'resolve-drift');
  assert.ok(entry, 'ecosystem menu offers Resolve skill drift');
  entry.run();
  assert.equal(opened, row);
  assert.equal(
    buildEcosystemActionMenu({ kind: 'skill', name: 'demo', skill: same, path: same.paths[0] }, { onResolveSkillDrift: () => {} }).actions.some((a) => a.id === 'resolve-drift'),
    false
  );
});

test('#583: Doctor Enter menu lists Resolve skill drift for skill-override items', async () => {
  const h = harness();
  const item = fakeItem();
  h.state.doctorDiagnostics = { items: [item] };
  h.state.tab = 'doctor';
  h.state.tabFilter = { ...h.state.tabFilter, doctor: 'all' };
  h.core.getActiveSelectionIdx = () => 0;
  const controller = createActionMenuController({ state: h.state, services: h.services, core: h.core, actions: h.actions });
  controller.openActionMenu();
  const entry = h.state.actionMenu?.actions.find((a) => /Resolve skill drift/.test(a.label));
  assert.ok(entry, `menu: ${h.state.actionMenu?.actions.map((a) => a.label).join(' | ')}`);
  h.state.actionMenu = null;
  entry.run();
  assert.equal(getTopActiveModal(h.state), 'skillDrift');
});

function canSymlinkDirs() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-583-tui-probe-'));
  try {
    fs.mkdirSync(path.join(dir, 't'));
    fs.symlinkSync(path.join(dir, 't'), path.join(dir, 'l'), IS_WIN ? 'junction' : 'dir');
    return true;
  } catch {
    return false;
  } finally {
    rmTemp(dir);
  }
}

function writeSkill(dir, version, body) {
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'SKILL.md'), `---\nname: x\ndescription: Drift fixture\nversion: ${version}\n---\n${body}\n`);
}

function withHome(home, fn) {
  const keys = ['HOME', 'USERPROFILE', 'LOCALAPPDATA', 'XDG_CONFIG_HOME', 'XDG_DATA_HOME', 'XDG_CACHE_HOME'];
  const prev = Object.fromEntries(keys.map((k) => [k, process.env[k]]));
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.LOCALAPPDATA = path.join(home, 'AppData', 'Local');
  process.env.XDG_CONFIG_HOME = path.join(home, '.config');
  process.env.XDG_DATA_HOME = path.join(home, '.local', 'share');
  process.env.XDG_CACHE_HOME = path.join(home, '.cache');
  const restore = () => {
    for (const k of keys) {
      if (prev[k] === undefined) delete process.env[k];
      else process.env[k] = prev[k];
    }
  };
  return Promise.resolve().then(fn).finally(restore);
}

function makeDriftHome(t, label) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), `hm-583-tui-${label}-`)));
  t.after(() => rmTemp(root));
  const home = path.join(root, 'home');
  writeSkill(path.join(home, '.agents', 'skills', 'x'), '2.0.0', 'New body');
  writeSkill(path.join(home, '.claude', 'skills', 'x'), '1.0.0', 'Old body');
  const sk = scanSkills({ home, cwd: home }).find((s) => s.name === 'x');
  assert.ok(sk, 'fixture skill scanned');
  return { home, item: fakeItem(sk) };
}

test('#583: link plan + apply turns the stale claude copy into a link to ~/.agents', { skip: !canSymlinkDirs() && 'symlinks unavailable' }, async (t) => {
  const { home, item } = makeDriftHome(t, 'apply');
  await withHome(home, async () => {
    const plan = await planDoctorFix(item, { skillStrategy: 'link', confirmAmbiguous: true });
    assert.equal(plan.status, 'planned', plan.reason || plan.error);
    assert.ok(plan.diffText, 'the plan carries a diff for the confirm dialog');
    const res = await applyDoctorFix(plan, { skillStrategy: 'link', confirmAmbiguous: true });
    assert.equal(res.ok, true, res.error);
  });
  const claudeCopy = path.join(home, '.claude', 'skills', 'x');
  assert.equal(fs.lstatSync(claudeCopy).isSymbolicLink(), true);
  assert.equal(fs.realpathSync.native(claudeCopy), fs.realpathSync.native(path.join(home, '.agents', 'skills', 'x')));
});

test('#583: real TUI l flow shows the Tier 2 diff confirm, authorizes, applies and refreshes', { skip: !canSymlinkDirs() && 'symlinks unavailable' }, async (t) => {
  const { home, item } = makeDriftHome(t, 'tui');
  const state = createInitialTuiState({ loading: false });
  const calls = { authorized: [], refreshed: 0, notices: [] };
  const core = {
    render: () => {},
    isSmallTerminal: () => false,
    clearToastTimer: () => {},
    setNotice: (level, text) => calls.notices.push({ level, text }),
    refreshAll: async () => {},
    refreshAfterMutation: async () => {
      calls.refreshed++;
    },
    runInModal: async () => assert.fail('skill drift applies without a streaming modal'),
  };
  const services = {
    authorizeMutation: (what) => {
      calls.authorized.push(what);
      return true;
    },
  };
  const runtime = { lastHitMap: {}, exited: false };
  const actions = { ...createTuiActions({ state, runtime, services, core }) };
  const press = createKeypressHandler({ state, runtime, services, core, actions, actionMenu: {} });
  await withHome(home, async () => {
    actions.openSkillDriftModal(item);
    await press('l', { name: 'l' });
    assert.equal(getTopActiveModal(state), 'confirm');
    assert.match(state.confirm.title, /Confirm Fix \(Tier 2\) . skill-override/);
    const shown = stripAnsi(state.confirm.lines.join('\n'));
    assert.match(shown, /-Old body/);
    assert.match(shown, /\+New body/);
    assert.equal(state.confirm.selected, 1, 'Cancel is preselected');
    await state.confirm.onConfirm();
  });
  assert.deepEqual(calls.authorized, ['apply a Doctor fix']);
  assert.equal(calls.refreshed, 1);
  assert.ok(calls.notices.some((n) => n.level === 'ok'), JSON.stringify(calls.notices));
  assert.equal(fs.lstatSync(path.join(home, '.claude', 'skills', 'x')).isSymbolicLink(), true);
});

test('#583: a noop plan (no readable copies) shows a notice, not a confirm', async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-583-tui-skip-'));
  t.after(() => rmTemp(root));
  const state = createInitialTuiState({ loading: false });
  const notices = [];
  const core = { render: () => {}, setNotice: (level, text) => notices.push({ level, text }), refreshAll: async () => {} };
  const actions = { ...createTuiActions({ state, runtime: { lastHitMap: {} }, services: {}, core }) };
  await withHome(root, async () => {
    actions.openSkillDriftModal(fakeItem());
    await actions.runSkillDriftOption('link');
  });
  assert.equal(state.confirm, null);
  assert.equal(state.skillDriftModal, null);
  assert.equal(notices.length, 1);
  assert.equal(notices[0].level, 'info');
  assert.match(notices[0].text, /nothing to resolve/);
});
