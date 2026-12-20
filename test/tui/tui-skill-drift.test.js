import test, { describe, after } from 'node:test';
import { isolateProcessEnv } from '../helpers/sandbox.js';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { rmTemp } from '../helpers/rm-temp.js';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';

const __envIso = isolateProcessEnv(after, { prefix: "hm-tui-skill-drift-", extraEnv: {"COLORTERM": "truecolor"}, deleteKeys: ["NO_COLOR", "HM_NO_COLOR", "HM_OFFLINE"] });

const { createInitialTuiState, getTopActiveModal, dismissActiveModal } = await import('../../src/tui/state.js');
const { createKeypressHandler } = await import('../../src/tui/keypress.js');
const { createMouseHandler } = await import('../../src/tui/mouse.js');
const { createTuiActions } = await import('../../src/tui/actions.js');
const { createSkillDriftActions } = await import('../../src/tui/actions/skill-drift.js');
const { createActionMenuController } = await import('../../src/tui/action-menu.js');
const { handleDoctorTabKeypress } = await import('../../src/tui/keypress/doctor-tab.js');
const { handleEcosystemTabKeypress } = await import('../../src/tui/keypress/ecosystem-tab.js');
const { buildEcosystemActionMenu } = await import('../../src/tui/ecosystem.js');
const { buildSkillDriftModal, SKILL_DRIFT_OPTIONS, describeSkillDriftCopies } = await import('../../src/tui/skill-drift.js');
const { renderFrame } = await import('../../src/tui/render.js');
const { buildAsciiFrame, getIconMode, setIconMode, stripAnsi, visibleLength, setColorEnabled } = await import('../../src/ansi.js');
const { scanSkills } = await import('../../src/ecosystem/skills.js');
const { planDoctorFix, applyDoctorFix } = await import('../../src/doctor-fixers.js');
const {
  createInitialTuiState: createInitialTuiState__2,
  formatSkillVersionTag,
  getInstalledUnifiedList,
  resolveSkillDuplicateStatus,
  resolveSkillCopyVersionInfo,
  renderFrame: renderFrame__2,
  runTui,
} = await import('../../src/tui.js');
const { renderDiffModal } = await import('../../src/tui/modals.js');
const { DEFAULT_CONFIG, resolveEffectiveUi } = await import('../../src/config.js');

describe('tui-skill-drift-583', () => {
const IS_WIN = process.platform === 'win32';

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
});

describe('w7-tui-skill-override-inspector', () => {
const createInitialTuiState = createInitialTuiState__2;
const renderFrame = renderFrame__2;

function createMockTty({ cols = 120, rows = 34 } = {}) {
  const stdin = new PassThrough();
  stdin.isTTY = true;
  stdin.setRawMode = () => stdin;

  const stdout = new PassThrough();
  stdout.isTTY = true;
  stdout.columns = cols;
  stdout.rows = rows;
  stdout.chunks = [];
  const origWrite = stdout.write.bind(stdout);
  stdout.write = (chunk, ...rest) => {
    stdout.chunks.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
    return origWrite(chunk, ...rest);
  };
  stdout.getPlain = () => stripAnsi(stdout.chunks.join(''));
  stdout.clearOutput = () => {
    stdout.chunks.length = 0;
  };

  const signalTarget = new EventEmitter();
  const exitCodes = [];
  const exitFn = (code) => {
    exitCodes.push(code);
  };
  return { stdin, stdout, signalTarget, exitCodes, exitFn };
}

function flush(ms = 25) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitFor(predicate, timeoutMs = 1500, stepMs = 12) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (predicate()) return true;
    await flush(stepMs);
  }
  return Boolean(predicate());
}

async function sendKey(stdin, seq, waitMs = 30) {
  stdin.write(seq);
  await flush(waitMs);
}

function assertExactFrameWidth(frame, cols, rows, label) {
  const lines = frame.split('\n');
  assert.equal(lines.length, rows, `${label}: expected ${rows} rows, got ${lines.length}`);
  for (let i = 0; i < lines.length; i++) {
    const w = visibleLength(lines[i]);
    if (i === lines.length - 1) {
      assert.ok(w <= cols, `${label}: footer row ${i} overflowed width (${w} > ${cols})`);
    } else {
      assert.ok(w <= cols, `${label}: row ${i} overflowed width (${w} > ${cols}): ${stripAnsi(lines[i])}`);
    }
  }
}

function makeFullUiConfig(extra = {}) {
  return {
    ...DEFAULT_CONFIG,
    viewMode: 'full',
    welcome: { ...DEFAULT_CONFIG.welcome, mode: 'never', seenVersion: '9.9.9' },
    ...extra,
  };
}

test('#114 unit: resolveSkillCopyVersionInfo consumes pre-populated fields and avoids false mismatch warnings', () => {
  // 1. Pre-populated copyHashes[i].version with distinct versions (no disk files required)
  const mismatchSkill = {
    name: 'deploy-helper',
    duplicateStatus: 'override',
    scopes: ['Claude', 'Agents'],
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/claude/deploy-helper/SKILL.md', hash: 'aaaa1111', version: '1.2.0' },
      { scope: 'Agents', path: '/nonexistent/agents/deploy-helper/SKILL.md', hash: 'bbbb2222', version: '1.0.0' },
    ],
  };
  const info1 = resolveSkillCopyVersionInfo(mismatchSkill);
  assert.equal(info1.versionMismatch, true);
  assert.deepEqual(info1.copyVersions, ['1.2.0', '1.0.0']);
  assert.equal(info1.versionsSummary, 'v1.2.0 vs v1.0.0');
  assert.equal(info1.scopedSummary, 'v1.2.0 (Claude) vs v1.0.0 (Agents)');

  // 2. Normalized equivalence: 'v1.2.0' vs '1.2.0' is NOT a mismatch
  const normalizedSame = {
    name: 'same-ver',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: 'v1.2.0' },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: '1.2.0' },
    ],
  };
  const info2 = resolveSkillCopyVersionInfo(normalizedSame);
  assert.equal(info2.versionMismatch, false);
  assert.equal(info2.versionsSummary, '');

  // 3. Only one copy has a version -> NOT a mismatch
  const singleVersionOnly = {
    name: 'one-ver',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: '1.2.0' },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: null },
    ],
  };
  assert.equal(resolveSkillCopyVersionInfo(singleVersionOnly).versionMismatch, false);

  // 4. Neither copy has a version -> NOT a mismatch
  const noVersions = {
    name: 'no-ver',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: null },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: null },
    ],
  };
  assert.equal(resolveSkillCopyVersionInfo(noVersions).versionMismatch, false);

  // 5. Explicit item.versionMismatch + item.copyVersions (sibling ecosystem.js contract)
  const preComputed = {
    name: 'precomputed',
    duplicateStatus: 'override',
    versionMismatch: true,
    copyVersions: ['2.1.0', '2.0.0'],
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: null },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: null },
    ],
  };
  const info5 = resolveSkillCopyVersionInfo(preComputed);
  assert.equal(info5.versionMismatch, true);
  assert.equal(info5.versionsSummary, 'v2.1.0 vs v2.0.0');

  // 6. Explicit versionMismatch: false (e.g. symlink-shared logical paths) MUST be honored, not flipped to true
  const explicitFalse = {
    name: 'symlink-shared-skill',
    duplicateStatus: 'unique',
    physicalCopyCount: 1,
    symlinkShared: true,
    versionMismatch: false,
    copyVersions: [],
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: '1.2.0' },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '1111', version: '2.0.0' },
    ],
  };
  const infoFalse = resolveSkillCopyVersionInfo(explicitFalse);
  assert.equal(infoFalse.versionMismatch, false, 'Explicit versionMismatch: false must never be flipped to true');
  assert.deepEqual(infoFalse.copyVersions, []);
  assert.equal(infoFalse.versionsSummary, '');
  assert.equal(infoFalse.scopedSummary, '');

  // 7. formatSkillVersionTag: prefix "v" ONLY on digit-led versions, never on git:<sha>
  assert.equal(formatSkillVersionTag('1.2.0'), 'v1.2.0');
  assert.equal(formatSkillVersionTag('v1.2.0'), 'v1.2.0');
  assert.equal(formatSkillVersionTag('0.9.1-rc.1'), 'v0.9.1-rc.1');
  assert.equal(formatSkillVersionTag('git:abcdef1'), 'git:abcdef1');
  assert.equal(formatSkillVersionTag(''), '');
  assert.equal(formatSkillVersionTag(null), '');

  const gitMismatchSkill = {
    name: 'git-skill',
    duplicateStatus: 'override',
    copyHashes: [
      { scope: 'Claude', path: '/nonexistent/a/SKILL.md', hash: '1111', version: 'git:abcdef1' },
      { scope: 'Agents', path: '/nonexistent/b/SKILL.md', hash: '2222', version: 'git:9876543' },
    ],
  };
  const gitInfo = resolveSkillCopyVersionInfo(gitMismatchSkill);
  assert.equal(gitInfo.versionMismatch, true);
  assert.equal(gitInfo.versionsSummary, 'git:abcdef1 vs git:9876543');
  assert.equal(gitInfo.scopedSummary, 'git:abcdef1 (Claude) vs git:9876543 (Agents)');
  assert.equal(gitInfo.versionsSummary.includes('vgit:'), false);

  // 8. Duplicate status resolution (including canonical multi-copy without explicit status)
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'override' }), 'override');
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'identical' }), 'identical');
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'unverified' }), 'unverified');
  assert.equal(resolveSkillDuplicateStatus({ duplicateStatus: 'unique', paths: ['/a', '/b'] }), 'unique');
  assert.equal(resolveSkillDuplicateStatus({ isOverride: true }), 'override');
  assert.equal(resolveSkillDuplicateStatus({ isDuplicate: true }), 'identical');
  assert.equal(resolveSkillDuplicateStatus({ paths: ['/a/SKILL.md', '/b/SKILL.md'] }), 'identical');
  assert.equal(resolveSkillDuplicateStatus({ scopes: ['Claude', 'Agents'] }), 'identical');
  assert.equal(resolveSkillDuplicateStatus({}), 'unique');
});

test('#145 render purity: resolveSkillCopyVersionInfo, getInstalledUnifiedList, and renderFrame perform zero fs.* I/O', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w9-render-purity-'));
  const fsMethods = ['openSync', 'readFileSync', 'lstatSync', 'statSync', 'realpathSync', 'existsSync'];
  const originals = Object.fromEntries(fsMethods.map((m) => [m, fs[m]]));
  try {
    const dirA = path.join(tmpDir, 'claude-copy');
    const dirB = path.join(tmpDir, 'agents-copy');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });

    const fileA = path.join(dirA, 'SKILL.md');
    const fileB = path.join(dirB, 'SKILL.md');
    fs.writeFileSync(fileA, '---\nname: test-skill\nversion: 1.4.0\n---\n# Body A\n', 'utf8');
    fs.writeFileSync(fileB, '---\nname: test-skill\nversion: 1.1.0\n---\n# Body B\n', 'utf8');

    const skillWithoutCopyVersions = {
      id: 'test-skill',
      name: 'test-skill',
      duplicateStatus: 'override',
      scopes: ['Claude', 'Agents'],
      path: fileA,
      paths: [fileA, fileB],
      copyHashes: [
        { scope: 'Claude', path: fileA, hash: 'aaa' },
        { scope: 'Agents', path: fileB, hash: 'bbb' },
      ],
    };

    const cfg = makeFullUiConfig();
    const state = createInitialTuiState({
      config: cfg,
      effectiveUi: resolveEffectiveUi(cfg),
      tab: 0,
      tabFilter: { installed: 'skill', discover: 'all', doctor: 'all', ecosystem: 'all' },
      ecosystem: {
        mcpServers: [],
        mcpGroups: [],
        skills: [skillWithoutCopyVersions],
        lsps: [],
        configs: [],
        hooks: [],
      },
    });

    const fsCalls = [];
    for (const m of fsMethods) {
      fs[m] = (...args) => {
        fsCalls.push(`${m}(${String(args[0])})`);
        return originals[m].apply(fs, args);
      };
    }

    const resolved = resolveSkillCopyVersionInfo(skillWithoutCopyVersions);
    const unified = getInstalledUnifiedList(state);
    const frame = renderFrame(state, 120, 34);

    assert.deepEqual(fsCalls, [], `Render/metadata resolution must perform zero fs.* I/O, got: ${fsCalls.join(', ')}`);
    assert.equal(resolved.versionMismatch, false, 'Missing pre-populated versions must not trigger disk reads');
    assert.equal(resolved.copies[0].version, null);
    assert.equal(resolved.copies[1].version, null);
    assert.equal(unified[0].versionMismatch, false);
    assertExactFrameWidth(frame, 120, 34, 'pure-render-120x34');
  } finally {
    for (const m of fsMethods) fs[m] = originals[m];
    rmTemp(tmpDir);
  }
});

test('#145 modals: renderDiffModal cleanly renders optional banner and [d] doctor footer at 60x18..120x34', () => {
  const prevIconMode = getIconMode();
  try {
    setColorEnabled(false);
    const baseDm = {
      title: 'Diff · git-skill',
      subtitle: 'skill · 2 locations · version mismatch',
      leftLabel: 'Claude (git:abcdef1 · SKILL.md)',
      rightLabel: 'Agents (git:9876543 · SKILL.md)',
      pairs: [
        { leftLabel: 'Claude (git:abcdef1 · SKILL.md)', rightLabel: 'Agents (git:9876543 · SKILL.md)' },
      ],
      pairIndex: 0,
      diffResult: {
        ok: true,
        identical: false,
        truncated: false,
        stats: { added: 1, removed: 1, modified: 0, unchanged: 1 },
        ops: [
          { type: 'equal', leftLine: 1, rightLine: 1, text: '# Skill' },
          { type: 'delete', leftLine: 2, rightLine: null, text: 'old line' },
          { type: 'insert', leftLine: null, rightLine: 2, text: 'new line' },
        ],
        hunks: [],
      },
      banner: 'Version mismatch: git:abcdef1 (Claude) vs git:9876543 (Agents)',
      showDoctorAction: true,
      changesOnly: true,
      mode: 'side-by-side',
      scrollOffset: 0,
    };

    for (const mode of ['unicode', 'ascii']) {
      setIconMode(mode);
      for (const [w, h] of [[120, 34], [80, 24], [60, 18]]) {
        const meta = {};
        const rows = renderDiffModal(baseDm, w, h, { meta });
        assert.equal(rows.length, h, `${mode} ${w}x${h}: exact modal height`);
        for (const row of rows) {
          assert.ok(visibleLength(row) <= w, `${mode} ${w}x${h}: row overflow (${visibleLength(row)} > ${w})`);
        }
        const plain = stripAnsi(rows.join('\n'));
        assert.ok(plain.includes(mode === 'ascii' ? '! Version mismatch:' : '⚠ Version mismatch:'), `${mode} ${w}x${h} banner`);
        assert.ok(plain.includes('git:abcdef1'), `${mode} ${w}x${h} git version without v prefix`);
        assert.equal(plain.includes('vgit:'), false, `${mode} ${w}x${h} must never prefix v to git:`);
        assert.ok(plain.includes('[d] doctor'), `${mode} ${w}x${h} must show [d] doctor when showDoctorAction=true`);

        const noDocRows = renderDiffModal({ ...baseDm, banner: null, showDoctorAction: false }, w, h);
        assert.equal(noDocRows.length, h, `${mode} ${w}x${h} no-banner exact height`);
        const noDocPlain = stripAnsi(noDocRows.join('\n'));
        assert.equal(noDocPlain.includes('Version mismatch'), false);
        assert.equal(noDocPlain.includes('[d] doctor'), false);
      }
    }
  } finally {
    setIconMode(prevIconMode);
  }
});

test('#114 render: Installed Inspector & Detail Popup show override/identical/unverified status, version mismatch, copy paths, and hints at 60x18..120x34', () => {
  const prevIconMode = getIconMode();
  try {
    setColorEnabled(false);
    setIconMode('unicode');

    const cfg = makeFullUiConfig();
    const effectiveUi = resolveEffectiveUi(cfg);

    const overrideMismatchSkill = {
      id: 'deploy-flow',
      name: 'deploy-flow',
      version: '1.2.0',
      author: 'team',
      description: 'Deployment workflow skill.',
      scopes: ['Claude', 'Agents'],
      path: '/tmp/skills/claude/deploy-flow/SKILL.md',
      paths: ['/tmp/skills/claude/deploy-flow/SKILL.md', '/tmp/skills/agents/deploy-flow/SKILL.md'],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/deploy-flow/SKILL.md', hash: 'aaa111', version: '1.2.0' },
        { scope: 'Agents', path: '/tmp/skills/agents/deploy-flow/SKILL.md', hash: 'bbb222', version: '1.0.0' },
      ],
    };

    const overrideNoMismatchSkill = {
      id: 'clean-override',
      name: 'clean-override',
      version: '1.0.0',
      scopes: ['Claude', 'Codex'],
      path: '/tmp/skills/claude/clean-override/SKILL.md',
      paths: ['/tmp/skills/claude/clean-override/SKILL.md', '/tmp/skills/codex/clean-override/SKILL.md'],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/clean-override/SKILL.md', hash: 'ccc111', version: '1.0.0' },
        { scope: 'Codex', path: '/tmp/skills/codex/clean-override/SKILL.md', hash: 'ddd222', version: '1.0.0' },
      ],
    };

    const identicalSkill = {
      id: 'dup-skill',
      name: 'dup-skill',
      scopes: ['Claude', 'Cursor'],
      path: '/tmp/skills/claude/dup-skill/SKILL.md',
      paths: ['/tmp/skills/claude/dup-skill/SKILL.md', '/tmp/skills/cursor/dup-skill/SKILL.md'],
      duplicateStatus: 'identical',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/dup-skill/SKILL.md', hash: 'eee111', version: null },
        { scope: 'Cursor', path: '/tmp/skills/cursor/dup-skill/SKILL.md', hash: 'eee111', version: null },
      ],
    };

    const unverifiedSkill = {
      id: 'huge-skill',
      name: 'huge-skill',
      scopes: ['Claude', 'Agents'],
      path: '/tmp/skills/claude/huge-skill/SKILL.md',
      paths: ['/tmp/skills/claude/huge-skill/SKILL.md', '/tmp/skills/agents/huge-skill/SKILL.md'],
      duplicateStatus: 'unverified',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/skills/claude/huge-skill/SKILL.md', hash: null, version: null, truncated: true },
        { scope: 'Agents', path: '/tmp/skills/agents/huge-skill/SKILL.md', hash: null, version: null, truncated: true },
      ],
    };

    const baseState = createInitialTuiState({
      config: cfg,
      effectiveUi,
      tab: 0,
      tabFilter: { installed: 'skill', discover: 'all', doctor: 'all', ecosystem: 'all' },
      ecosystem: {
        mcpServers: [],
        mcpGroups: [],
        skills: [overrideMismatchSkill, overrideNoMismatchSkill, identicalSkill, unverifiedSkill],
        lsps: [],
        configs: [],
        hooks: [],
      },
      doctorDiagnostics: {
        items: [
          { key: 'skill-override:deploy-flow', kind: 'skill-override', severity: 'info', title: 'Skill deploy-flow', skill: overrideMismatchSkill },
          { key: 'skill-override:clean-override', kind: 'skill-override', severity: 'info', title: 'Skill clean-override', skill: overrideNoMismatchSkill },
          { key: 'skill-dup:dup-skill', kind: 'skill-duplicate', severity: 'warn', title: 'Skill dup-skill', skill: identicalSkill },
        ],
        summary: { total: 3, errors: 0, warnings: 1, info: 2 },
      },
    });

    // Verify getInstalledUnifiedList preserves all metadata on skill rows
    const unified = getInstalledUnifiedList(baseState);
    assert.equal(unified.length, 4);
    assert.equal(unified[0].duplicateStatus, 'override');
    assert.equal(unified[0].copyHashes.length, 2);
    assert.equal(unified[0].paths.length, 2);
    assert.deepEqual(unified[0].scopes, ['Claude', 'Agents']);
    assert.equal(unified[0].versionMismatch, true);
    assert.deepEqual(unified[0].copyVersions, ['1.2.0', '1.0.0']);
    assert.equal(unified[1].versionMismatch, false);

    // 1. Override skill WITH version mismatch
    const frameMismatch = renderFrame(baseState, 120, 34);
    assertExactFrameWidth(frameMismatch, 120, 34, 'override-mismatch-120x34');
    const plainMismatch = stripAnsi(frameMismatch);
    assert.ok(plainMismatch.includes('override (modified)'), 'Inspector must show override (modified)');
    assert.ok(plainMismatch.includes('mismatch (v1.2.0 vs v1.0.0)'), 'Inspector must show version mismatch warning');
    assert.ok(plainMismatch.includes('Claude v1.2.0'), 'Inspector must show copy 1 scope + version');
    assert.ok(plainMismatch.includes('Agents v1.0.0'), 'Inspector must show copy 2 scope + version');
    assert.ok(plainMismatch.includes('claude/deploy-flow/SKILL.md') || plainMismatch.includes('deploy-flow/SKILL.md'));
    assert.ok(plainMismatch.includes('agents/deploy-flow/SKILL.md') || plainMismatch.includes('deploy-flow/SKILL.md'));
    assert.ok(plainMismatch.includes('[v] diff'), 'Inspector footer must show [v] diff');
    assert.ok(plainMismatch.includes('[d] doctor'), 'Inspector footer must show [d] doctor');

    // Detail popup also renders override status + version mismatch cleanly at 80x24 and 60x18
    const popupState = { ...baseState, detailPopup: { tabId: 'installed' } };
    for (const [w, h] of [[80, 24], [60, 18]]) {
      const pf = renderFrame(popupState, w, h);
      assertExactFrameWidth(pf, w, h, `popup-${w}x${h}`);
      const pPlain = stripAnsi(pf);
      assert.ok(pPlain.includes('override (modified)'), `Detail popup ${w}x${h} must show override (modified)`);
      assert.ok(pPlain.includes('mismatch'), `Detail popup ${w}x${h} must show version mismatch`);
    }

    // 2. Override skill WITHOUT version mismatch must NOT show false warning
    const stateNoMismatch = { ...baseState, selected: [1, 0, 0, 0] };
    const plainNoMismatch = stripAnsi(renderFrame(stateNoMismatch, 120, 34));
    assert.ok(plainNoMismatch.includes('override (modified)'));
    assert.ok(!plainNoMismatch.includes('mismatch'), 'Matching versions must NOT trigger mismatch warning');
    assert.ok(plainNoMismatch.includes('[v] diff'));
    assert.ok(plainNoMismatch.includes('[d] doctor'));

    // 3. Identical duplicate skill
    const stateIdentical = { ...baseState, selected: [2, 0, 0, 0] };
    const plainIdentical = stripAnsi(renderFrame(stateIdentical, 120, 34));
    assert.ok(plainIdentical.includes('duplicate (identical)'));
    assert.ok(!plainIdentical.includes('mismatch'));
    assert.ok(plainIdentical.includes('[d] doctor'));

    // 4. Unverified large skill must NOT advertise [d] doctor without a matching Doctor diagnostic
    const stateUnverified = { ...baseState, selected: [3, 0, 0, 0] };
    const plainUnverified = stripAnsi(renderFrame(stateUnverified, 120, 34));
    assert.ok(plainUnverified.includes('unverified (large file)'));
    assert.ok(!plainUnverified.includes('[d] doctor'), 'Unverified skill without Doctor diagnostic must NOT advertise [d] doctor');

    // 4b. When doctorDiagnostics is unavailable (null), override skill must NOT advertise dead [d] doctor shortcut
    const stateNoDiag = { ...baseState, doctorDiagnostics: null };
    const plainNoDiag = stripAnsi(renderFrame(stateNoDiag, 120, 34));
    assert.ok(!plainNoDiag.includes('[d] doctor'), 'Must not advertise [d] doctor when doctorDiagnostics is unavailable');

    // 5. ASCII mode renders cleanly without Unicode glyphs in mismatch warning
    setIconMode('ascii');
    const asciiFrame = renderFrame(baseState, 120, 34);
    assertExactFrameWidth(asciiFrame, 120, 34, 'ascii-120x34');
    const asciiPlain = stripAnsi(asciiFrame);
    assert.ok(asciiPlain.includes('! mismatch (v1.2.0 vs v1.0.0)'));

    // 6. Wide CJK/emoji copy paths never overflow width at 60x18..120x34
    setIconMode('unicode');
    const widePathSkill = {
      id: 'cjk-skill',
      name: 'cjk-skill',
      scopes: ['Claude', 'Agents'],
      paths: [
        '/tmp/長いディレクトリ名/プロジェクト🚀/claude/cjk-skill/SKILL.md',
        '/tmp/長いディレクトリ名/プロジェクト🚀/agents/cjk-skill/SKILL.md',
      ],
      duplicateStatus: 'override',
      copyHashes: [
        { scope: 'Claude', path: '/tmp/長いディレクトリ名/プロジェクト🚀/claude/cjk-skill/SKILL.md', hash: '1', version: '2.0.0' },
        { scope: 'Agents', path: '/tmp/長いディレクトリ名/プロジェクト🚀/agents/cjk-skill/SKILL.md', hash: '2', version: '1.0.0' },
      ],
    };
    const widePathState = createInitialTuiState({
      config: cfg,
      effectiveUi,
      tab: 0,
      tabFilter: { installed: 'skill', discover: 'all', doctor: 'all', ecosystem: 'all' },
      ecosystem: { mcpServers: [], mcpGroups: [], skills: [widePathSkill], lsps: [], configs: [], hooks: [] },
    });
    for (const [w, h] of [[120, 34], [80, 24], [60, 18]]) {
      const wf = renderFrame(widePathState, w, h);
      assertExactFrameWidth(wf, w, h, `wide-cjk-${w}x${h}`);
    }
  } finally {
    setIconMode(prevIconMode);
  }
});

test('#114 interactive: Installed [v] diff modal shows version mismatch banner + [d] doctor, and [d] jumps to Doctor from both Inspector and Diff view', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-w7-interactive-'));
  let ctl = null;
  try {
    const claudeDir = path.join(tmpDir, 'claude', 'release-skill');
    const agentsDir = path.join(tmpDir, 'agents', 'release-skill');
    const sameDirA = path.join(tmpDir, 'claude', 'same-skill');
    const sameDirB = path.join(tmpDir, 'agents', 'same-skill');
    fs.mkdirSync(claudeDir, { recursive: true });
    fs.mkdirSync(agentsDir, { recursive: true });
    fs.mkdirSync(sameDirA, { recursive: true });
    fs.mkdirSync(sameDirB, { recursive: true });

    const lintRulesDirA = path.join(tmpDir, 'claude', 'lint-rules');
    const lintRulesDirB = path.join(tmpDir, 'agents', 'lint-rules');
    const lintDirA = path.join(tmpDir, 'claude', 'lint');
    const lintDirB = path.join(tmpDir, 'agents', 'lint');
    const hugeDirA = path.join(tmpDir, 'claude', 'huge-skill');
    const hugeDirB = path.join(tmpDir, 'agents', 'huge-skill');
    fs.mkdirSync(lintRulesDirA, { recursive: true });
    fs.mkdirSync(lintRulesDirB, { recursive: true });
    fs.mkdirSync(lintDirA, { recursive: true });
    fs.mkdirSync(lintDirB, { recursive: true });
    fs.mkdirSync(hugeDirA, { recursive: true });
    fs.mkdirSync(hugeDirB, { recursive: true });

    const skillA = path.join(claudeDir, 'SKILL.md');
    const skillB = path.join(agentsDir, 'SKILL.md');
    const sameA = path.join(sameDirA, 'SKILL.md');
    const sameB = path.join(sameDirB, 'SKILL.md');
    const lintRulesA = path.join(lintRulesDirA, 'SKILL.md');
    const lintRulesB = path.join(lintRulesDirB, 'SKILL.md');
    const lintA = path.join(lintDirA, 'SKILL.md');
    const lintB = path.join(lintDirB, 'SKILL.md');
    const hugeA = path.join(hugeDirA, 'SKILL.md');
    const hugeB = path.join(hugeDirB, 'SKILL.md');

    fs.writeFileSync(skillA, '---\nname: release-skill\nversion: 1.2.0\n---\n# Release Skill\n- Use new checklist\n', 'utf8');
    fs.writeFileSync(skillB, '---\nname: release-skill\nversion: 1.0.0\n---\n# Release Skill\n- Use legacy checklist\n', 'utf8');

    // same-skill: differing body (override) but SAME version (1.0.0) -> must NOT show mismatch banner
    fs.writeFileSync(sameA, '---\nname: same-skill\nversion: 1.0.0\n---\n# Same Skill\n- Local tweak A\n', 'utf8');
    fs.writeFileSync(sameB, '---\nname: same-skill\nversion: 1.0.0\n---\n# Same Skill\n- Local tweak B\n', 'utf8');

    // lint-rules: real override diagnostic in Doctor; lint: physicalCopyCount=1 so NO Doctor diagnostic for `lint`!
    fs.writeFileSync(lintRulesA, '---\nname: lint-rules\nversion: 1.0.0\n---\n# Lint Rules A\n', 'utf8');
    fs.writeFileSync(lintRulesB, '---\nname: lint-rules\nversion: 1.0.0\n---\n# Lint Rules B\n', 'utf8');
    fs.writeFileSync(lintA, '---\nname: lint\nversion: git:abcdef1\n---\n# Lint A\n', 'utf8');
    fs.writeFileSync(lintB, '---\nname: lint\nversion: git:9876543\n---\n# Lint B\n', 'utf8');

    // huge-skill: unverified (no Doctor diagnostic)
    fs.writeFileSync(hugeA, '# Huge A\n', 'utf8');
    fs.writeFileSync(hugeB, '# Huge B\n', 'utf8');

    const releaseSkill = {
      id: 'release-skill',
      name: 'release-skill',
      version: '1.2.0',
      scopes: ['Claude', 'Agents'],
      path: skillA,
      paths: [skillA, skillB],
      duplicateStatus: 'override',
      physicalCopyCount: 2,
      versionMismatch: true,
      copyVersions: ['1.2.0', '1.0.0'],
      copyHashes: [
        { scope: 'Claude', path: skillA, hash: '1111aaaa', version: '1.2.0' },
        { scope: 'Agents', path: skillB, hash: '2222bbbb', version: '1.0.0' },
      ],
    };

    const sameVersionOverrideSkill = {
      id: 'same-skill',
      name: 'same-skill',
      version: '1.0.0',
      scopes: ['Claude', 'Agents'],
      path: sameA,
      paths: [sameA, sameB],
      duplicateStatus: 'override',
      physicalCopyCount: 2,
      versionMismatch: false,
      copyVersions: [],
      copyHashes: [
        { scope: 'Claude', path: sameA, hash: '3333cccc', version: '1.0.0' },
        { scope: 'Agents', path: sameB, hash: '4444dddd', version: '1.0.0' },
      ],
    };

    const lintRulesSkill = {
      id: 'lint-rules',
      name: 'lint-rules',
      version: '1.0.0',
      scopes: ['Claude', 'Agents'],
      path: lintRulesA,
      paths: [lintRulesA, lintRulesB],
      duplicateStatus: 'override',
      physicalCopyCount: 2,
      versionMismatch: false,
      copyVersions: [],
      copyHashes: [
        { scope: 'Claude', path: lintRulesA, hash: '7777aaaa', version: '1.0.0' },
        { scope: 'Agents', path: lintRulesB, hash: '8888bbbb', version: '1.0.0' },
      ],
    };

    const lintSkill = {
      id: 'lint',
      name: 'lint',
      version: 'git:abcdef1',
      scopes: ['Claude', 'Agents'],
      path: lintA,
      paths: [lintA, lintB],
      duplicateStatus: 'override',
      physicalCopyCount: 1,
      versionMismatch: true,
      copyVersions: ['git:abcdef1', 'git:9876543'],
      copyHashes: [
        { scope: 'Claude', path: lintA, hash: '5555eeee', version: 'git:abcdef1' },
        { scope: 'Agents', path: lintB, hash: '6666ffff', version: 'git:9876543' },
      ],
    };

    const hugeUnverifiedSkill = {
      id: 'huge-skill',
      name: 'huge-skill',
      scopes: ['Claude', 'Agents'],
      path: hugeA,
      paths: [hugeA, hugeB],
      duplicateStatus: 'unverified',
      physicalCopyCount: 2,
      copyHashes: [
        { scope: 'Claude', path: hugeA, hash: null, version: null, truncated: true },
        { scope: 'Agents', path: hugeB, hash: null, version: null, truncated: true },
      ],
    };

    const tty = createMockTty({ cols: 120, rows: 34 });
    const services = {
      configFileExists: () => true,
      loadConfig: () => makeFullUiConfig(),
      saveConfigSafe: (cfg) => ({ ok: true, config: cfg }),
      resolveIconMode: () => ({ mode: 'unicode', setting: 'unicode', detected: 'unicode' }),
      scanHostHarnesses: async () => ({ harnesses: [], artifacts: [] }),
      scanHostHarnessesFast: async () => ({ harnesses: [], artifacts: [] }),
      scanInstalledUtilitiesAsync: async () => [],
      scanDesktopApps: () => ({ all: [], installed: [] }),
      scanRunningProcesses: () => ({ byHarness: new Map(), byApp: new Map(), processes: [], wslVm: null }),
      attachDiskFootprints: () => {},
      scanEcosystem: () => ({
        mcpServers: [],
        mcpGroups: [],
        skills: [releaseSkill, sameVersionOverrideSkill, lintSkill, hugeUnverifiedSkill, lintRulesSkill],
        lsps: [],
        configs: [],
        hooks: [],
      }),
      checkLatestVersions: async () => ({}),
      checkUtilityLatestVersions: async () => ({}),
      checkSelfUpdate: async () => ({ updateAvailable: false }),
      listWslDistros: async () => ({ available: false, distros: [] }),
      loadWslCache: () => ({}),
      refreshRemoteRegistry: async () => ({ ok: false }),
    };

    ctl = await runTui({
      stdin: tty.stdin,
      stdout: tty.stdout,
      signalTarget: tty.signalTarget,
      exitFn: tty.exitFn,
      env: { HM_NO_WELCOME: '1', NO_COLOR: '1' },
      escapeCodeTimeout: 10,
      services,
    });

    // Wait for the background doctor scan too: when it lands mid-test it replaces
    // state.doctorDiagnostics and drops the synthetic items this test injects.
    await waitFor(
      () =>
        !ctl.state.loading &&
        (ctl.state.ecosystem?.skills?.length || 0) === 5 &&
        !ctl.state.doctorDiagnostics?.pendingFsScan,
      15000
    );
    ctl.state.tab = 0;
    ctl.state.tabFilter.installed = 'skill';
    ctl.state.selected[0] = 0;
    ctl.render();

    // Verify Action Palette (Enter) includes both View diff / preview and Inspect in Doctor
    await sendKey(tty.stdin, '\r');
    assert.ok(ctl.state.actionMenu, 'Enter on Installed override skill must open Action Palette');
    const actionLabels = ctl.state.actionMenu.actions.map((a) => a.label);
    assert.ok(actionLabels.includes('View diff / preview'), `Expected View diff / preview in ${actionLabels.join(', ')}`);
    assert.ok(actionLabels.includes('Inspect in Doctor'), `Expected Inspect in Doctor in ${actionLabels.join(', ')}`);
    await sendKey(tty.stdin, '\x1b');
    await waitFor(() => ctl.state.actionMenu === null);

    // 1. Press 'v' on Installed override skill -> opens Diff Viewer with version mismatch banner + [d] doctor
    tty.stdout.clearOutput();
    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, 'v on Installed override skill must open diffModal');
    assert.equal(ctl.state.diffModal.versionMismatch, true);
    assert.equal(ctl.state.diffModal.showDoctorAction, true);
    assert.equal('canOpenDoctor' in ctl.state.diffModal, false, 'diffModal must keep only canonical showDoctorAction field');
    assert.equal('versionMismatchDetail' in ctl.state.diffModal, false, 'diffModal must keep only canonical banner field');
    assert.equal('versionMismatchBanner' in ctl.state.diffModal, false, 'diffModal must keep only canonical banner field');
    assert.ok(
      String(ctl.state.diffModal.banner || '').includes('Version mismatch: v1.2.0 (Claude) vs v1.0.0 (Agents)'),
      `Unexpected banner: ${ctl.state.diffModal.banner}`
    );

    const diffFrame120 = renderFrame(ctl.state, 120, 34);
    assertExactFrameWidth(diffFrame120, 120, 34, 'diffModal-120x34');
    const diffPlain120 = stripAnsi(diffFrame120);
    assert.ok(diffPlain120.includes('Version mismatch: v1.2.0 (Claude) vs v1.0.0 (Agents)'));
    assert.ok(diffPlain120.includes('[d] doctor'), 'Diff modal must show [d] doctor hint');

    const diffFrame60 = renderFrame(ctl.state, 60, 18);
    assertExactFrameWidth(diffFrame60, 60, 18, 'diffModal-60x18');
    assert.ok(stripAnsi(diffFrame60).includes('[d] doctor'), 'Narrow 60x18 diff modal must still show [d] doctor hint');

    // 2. Press 'd' INSIDE diff modal -> closes diffModal and jumps to Doctor focused on release-skill!
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.diffModal, null, 'd inside diff modal must close diffModal');
    assert.equal(ctl.state.tab, 2, 'd inside diff modal must switch to Doctor tab');
    assert.equal(ctl.state.tabFilter.doctor, 'ecosystem');
    assert.equal(
      ctl.state.selectedKey[2],
      'skill-override:release-skill',
      'Doctor tab must focus directly on the inspected override skill'
    );

    // 3. Switch back to Installed tab ('1'), press 'd' directly in Inspector -> jumps to Doctor focused on release-skill!
    await sendKey(tty.stdin, '1');
    assert.equal(ctl.state.tab, 0);
    ctl.state.selected[0] = 0;
    ctl.render();
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.tab, 2, 'd in Installed Inspector must switch to Doctor tab');
    assert.equal(ctl.state.selectedKey[2], 'skill-override:release-skill');

    // 4. Switch to Installed tab, move down to same-skill (override WITHOUT version mismatch), press 'v'
    await sendKey(tty.stdin, '1');
    await sendKey(tty.stdin, 'j');
    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, 'v on same-version override skill must open diffModal');
    assert.equal(ctl.state.diffModal.title, 'Diff · same-skill');
    assert.equal(ctl.state.diffModal.versionMismatch, false);
    assert.equal(ctl.state.diffModal.banner, null);
    assert.equal(ctl.state.diffModal.showDoctorAction, true);
    const sameDiffPlain = stripAnsi(renderFrame(ctl.state, 120, 34));
    assert.ok(!sameDiffPlain.includes('Version mismatch'), 'No false version mismatch banner when versions match');
    assert.ok(sameDiffPlain.includes('[d] doctor'));

    // Press 'd' to jump to Doctor focused on same-skill
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.diffModal, null);
    assert.equal(ctl.state.tab, 2);
    assert.equal(ctl.state.selectedKey[2], 'skill-override:same-skill');

    // 4b. Exact Doctor matching: `lint` must NOT match `lint-rules`, must NOT advertise [d] doctor,
    // and pressing 'd' must show clear notice instead of focusing an unrelated Doctor row.
    // Also verify git:<sha> renders without `v` prefix in Action Palette & Diff modal!
    assert.ok(
      (ctl.state.doctorDiagnostics?.items || []).some((d) => d.key === 'skill-override:lint-rules'),
      'Doctor must contain unrelated skill-override:lint-rules diagnostic'
    );
    await sendKey(tty.stdin, '1');
    ctl.state.selected[0] = 2;
    ctl.state.selectedKey[0] = 'skill:lint';
    ctl.render();
    const lintFramePlain = stripAnsi(renderFrame(ctl.state, 120, 34));
    assert.equal(lintFramePlain.includes('[d] doctor'), false, 'lint without exact Doctor diagnostic must not advertise [d] doctor');
    assert.equal(lintFramePlain.includes('vgit:'), false, 'git:<sha> must never be prefixed with v');

    await sendKey(tty.stdin, '\r');
    assert.ok(ctl.state.actionMenu);
    assert.equal(ctl.state.actionMenu.subtitle.includes('vgit:'), false, `Action menu subtitle must not prefix v to git: (${ctl.state.actionMenu.subtitle})`);
    assert.ok(ctl.state.actionMenu.subtitle.includes('git:abcdef1'));
    assert.equal(
      ctl.state.actionMenu.actions.some((a) => a.label === 'Inspect in Doctor'),
      false,
      'Action menu must not advertise Inspect in Doctor when no exact diagnostic exists'
    );
    await sendKey(tty.stdin, '\x1b');
    await waitFor(() => ctl.state.actionMenu === null);
    assert.equal(ctl.state.actionMenu, null);

    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, `Expected diffModal on lint, status=${ctl.state.statusMessage}, textModal=${Boolean(ctl.state.textModal)}`);
    assert.equal(ctl.state.diffModal.showDoctorAction, false);
    assert.ok(String(ctl.state.diffModal.banner || '').includes('git:abcdef1 (Claude) vs git:9876543 (Agents)'));
    assert.equal(String(ctl.state.diffModal.banner || '').includes('vgit:'), false);
    await sendKey(tty.stdin, '\x1b');
    await waitFor(() => ctl.state.diffModal === null);

    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.tab, 0, 'd on lint without matching Doctor diagnostic must NOT switch to unrelated Doctor row');
    assert.equal(ctl.state.statusMessage, 'No Doctor diagnostic for skill "lint"');
    assert.equal(ctl.state.toast?.text, 'No Doctor diagnostic for skill "lint"');

    // 4c. Unverified skill (`huge-skill`): must not advertise [d] doctor and pressing 'd' shows clear notice
    ctl.state.selected[0] = 3;
    ctl.state.selectedKey[0] = 'skill:huge-skill';
    ctl.render();
    assert.equal(stripAnsi(renderFrame(ctl.state, 120, 34)).includes('[d] doctor'), false);
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.tab, 0);
    assert.equal(ctl.state.statusMessage, 'No Doctor diagnostic for skill "huge-skill"');

    // 4d. Live diagnostics refresh while diff modal is open: dead `skill-duplicate:` key must NOT match,
    // while real Doctor `skill-dup:<name>` key match (case-insensitive) must advertise & focus Doctor diagnostic.
    ctl.state.selected[0] = 2;
    ctl.state.selectedKey[0] = 'skill:lint';
    ctl.render();
    await sendKey(tty.stdin, 'v');
    assert.ok(ctl.state.diffModal, 'v on lint must open diffModal');
    assert.equal(stripAnsi(renderFrame(ctl.state, 120, 34)).includes('[d] doctor'), false);

    // Dead `skill-duplicate:<name>` key (never emitted by Doctor) must NOT match
    const baseDiagItems = ctl.state.doctorDiagnostics?.items || [];
    ctl.state.doctorDiagnostics = {
      ...ctl.state.doctorDiagnostics,
      items: [
        ...baseDiagItems,
        {
          key: 'skill-duplicate:LINT',
          kind: 'skill-duplicate',
          severity: 'warn',
          title: 'Dead key format',
          subtitle: 'identical',
          detail: 'Unused key format should not match',
          path: lintA,
        },
      ],
    };
    assert.equal(
      stripAnsi(renderFrame(ctl.state, 120, 34)).includes('[d] doctor'),
      false,
      'Dead skill-duplicate:<name> key must not match Doctor diagnostic'
    );

    // Real Doctor key `skill-dup:<name>` arrives asynchronously while diff modal is open -> [d] doctor appears & works immediately
    ctl.state.doctorDiagnostics = {
      ...ctl.state.doctorDiagnostics,
      items: [
        ...baseDiagItems,
        {
          key: 'skill-dup:LINT',
          kind: 'skill-duplicate',
          severity: 'warn',
          title: 'Skill LINT (duplicate)',
          subtitle: 'identical',
          detail: 'Real Doctor skill-dup key test',
          path: lintA,
        },
      ],
    };
    assert.ok(
      stripAnsi(renderFrame(ctl.state, 120, 34)).includes('[d] doctor'),
      'Open diff modal must dynamically advertise [d] doctor when matching skill-dup:<name> diagnostic arrives'
    );
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.diffModal, null, 'd inside diff modal must work immediately after diagnostics refresh');
    assert.equal(ctl.state.tab, 2, 'Exact skill-dup:<name> key match must focus Doctor diagnostic');
    assert.equal(ctl.state.selectedKey[2], 'skill-dup:LINT');

    // 5. Simple View: pressing 'd' on Installed override skill temporarily reveals Doctor tab and focuses skill
    ctl.state.config = { ...ctl.state.config, viewMode: 'simple' };
    ctl.state.effectiveUi = resolveEffectiveUi(ctl.state.config);
    ctl.state.tab = 0;
    ctl.state.tabFilter.installed = 'skill';
    ctl.state.selected[0] = 0;
    ctl.state.selectedKey[0] = 'skill:release-skill';
    ctl.render();
    await sendKey(tty.stdin, 'd');
    assert.equal(ctl.state.selectedKey[2], 'skill-override:release-skill', 'Simple View [d] must still jump to Doctor and focus skill');

    await sendKey(tty.stdin, 'q');
    assert.deepEqual(tty.exitCodes, [0]);
  } finally {
    ctl?.exitAltScreen?.();
    rmTemp(tmpDir);
  }
});
});
