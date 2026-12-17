// #690: v2.13.0 pre-release TUI audit fixes.
import test, { after } from 'node:test';
import assert from 'node:assert/strict';

const SAVED_ENV = { COLORTERM: process.env.COLORTERM, NO_COLOR: process.env.NO_COLOR, HM_NO_COLOR: process.env.HM_NO_COLOR };
process.env.COLORTERM = 'truecolor';
delete process.env.NO_COLOR;
delete process.env.HM_NO_COLOR;

const {
  buildAsciiFrame,
  compositeCenteredOverlay,
  getIconMode,
  getTheme,
  isColorEnabled,
  renderBox,
  setColorEnabled,
  setIconMode,
  setTheme,
  stripAnsi,
  visibleLength,
} = await import('../../src/ansi.js');
const { cleanSkillNoticeText } = await import('../../src/skill-update-drift.js');
const { createSkillUpdateWatcher } = await import('../../src/tui/skill-update-drift.js');
const { buildConfirmModal, buildConfirmToggleLines } = await import('../../src/tui/modals.js');
const { buildSkillDriftModal } = await import('../../src/tui/skill-drift.js');
const { createPreviewActions } = await import('../../src/tui/actions/preview.js');
const { canOfferUninstall } = await import('../../src/tui/actions/uninstall.js');
const { createActionMenuController } = await import('../../src/tui/action-menu.js');
const { createInitialTuiState } = await import('../../src/tui/state.js');
const { buildHelpOverlay } = await import('../../src/tui/render.js');

after(() => {
  for (const [k, v] of Object.entries(SAVED_ENV)) {
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

/** Run `fn` with color, icon mode and theme set, then restore them. */
function withUi({ color = true, icons = 'unicode', theme = null } = {}, fn) {
  const prev = [isColorEnabled(), getIconMode(), getTheme().id];
  try {
    setColorEnabled(color);
    setIconMode(icons);
    if (theme) setTheme(theme);
    return fn();
  } finally {
    setColorEnabled(prev[0]);
    setIconMode(prev[1]);
    setTheme(prev[2]);
  }
}

const hasLoneSurrogate = (s) => /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/.test(s);

// 1. Watcher render ------------------------------------------------------------------------------

function mkSkill(name, copies) {
  return {
    name,
    duplicateStatus: 'override',
    copyHashes: copies.map(({ dir, scope, version, hash }) => ({
      path: `/h/${dir}/skills/${name}/SKILL.md`,
      scope,
      version,
      hash,
      commit: null,
      updatedAt: null,
      isSymlink: false,
    })),
  };
}
const BEFORE = mkSkill('pdf', [
  { dir: '.agents', scope: 'Universal (~/.agents)', version: '1.0.0', hash: 'a1' },
  { dir: '.claude', scope: 'Claude (~/.claude)', version: '1.0.0', hash: 'a1' },
]);
const AFTER = mkSkill('pdf', [
  { dir: '.agents', scope: 'Universal (~/.agents)', version: '1.2.0', hash: 'b2' },
  { dir: '.claude', scope: 'Claude (~/.claude)', version: '1.0.0', hash: 'a1' },
]);

test('#690: the skill update watcher repaints after it raises a drift notice', async () => {
  const events = [];
  const w = createSkillUpdateWatcher({
    state: { config: { autoSyncSkills: false } },
    setNotice: (level) => events.push(`notice:${level}`),
    render: () => events.push('render'),
  });
  w.onEcosystemRefreshed({ skills: [BEFORE] });
  await w.onEcosystemRefreshed({ skills: [AFTER] });
  assert.deepEqual(events, ['notice:warn', 'render']);
});

test('#690: the watcher also repaints when the drift check fails', async () => {
  const events = [];
  const w = createSkillUpdateWatcher({
    state: { config: { autoSyncSkills: true } },
    deps: { plan: () => { throw new Error('boom'); } },
    setNotice: (level, text) => events.push(`notice:${level}:${text}`),
    render: () => events.push('render'),
  });
  w.onEcosystemRefreshed({ skills: [BEFORE] });
  await w.onEcosystemRefreshed({ skills: [AFTER] });
  assert.equal(events.at(-1), 'render');
  assert.ok(events.some((e) => e.startsWith('notice:')));
});

// 2. Notice sanitization -------------------------------------------------------------------------

test('#690: cleanSkillNoticeText never splits a surrogate pair or emoji cluster', () => {
  for (const text of ['😀'.repeat(50), `a${'😀'.repeat(50)}`, '👩‍💻'.repeat(40)]) {
    const out = cleanSkillNoticeText(text);
    assert.equal(hasLoneSurrogate(out), false, JSON.stringify(out));
    assert.ok(out.endsWith('…'));
    assert.ok(visibleLength(out) <= 64);
  }
  assert.equal(cleanSkillNoticeText('short'), 'short');
});

test('#690: cleanSkillNoticeText drops whole escape sequences, payload included', () => {
  const out = cleanSkillNoticeText('pdf\x1b]8;;https://evil.example/x\x07link\x1b]8;;\x07 \x1b[31mred\x1b[0m\u009b ', 160);
  assert.equal(out, 'pdflink red');
  assert.doesNotMatch(out, /evil|\[31m|\x1b/);
});

// 3/4. Confirm modal ----------------------------------------------------------------------------

test('#690: a long confirm title keeps the scroll position, corner, and a scroll cue at 60x18', () => {
  withUi({ color: false }, () => {
    const cf = { title: `Install ${'very-long-server-name-'.repeat(4)}`, lines: Array.from({ length: 30 }, (_, i) => `Line ${i}`) };
    const lines = buildConfirmModal(cf, 60, 11);
    const top = lines[0];
    assert.match(top, /1-\d+\/30 \(↑↓\) ─╮$/);
    assert.ok(lines.every((l) => visibleLength(l) === visibleLength(top)));
    const btnRow = lines.find((l) => l.includes('Confirm & Run'));
    assert.match(btnRow, /↑↓/, 'mid-width button row keeps the scroll cue');
  });
  withUi({ color: false, icons: 'ascii' }, () => {
    const lines = buildConfirmModal({ title: 'x'.repeat(80), lines: Array.from({ length: 30 }, () => 'y') }, 60, 11);
    assert.match(lines[0], /\(\^v\) -\+$/);
    assert.match(lines.find((l) => l.includes('Confirm & Run')), /\^v/);
  });
});

test('#690: a short confirm without scrolling keeps the old button row', () => {
  withUi({ color: false }, () => {
    const lines = buildConfirmModal({ title: 'Remove', lines: ['One line'] }, 60, 18);
    assert.doesNotMatch(lines.join('\n'), /↑↓/);
  });
});

test('#690: wrapped confirm toggle rows keep the styled prefix and hang under the label', () => {
  withUi({ color: true }, () => {
    const cf = {
      toggles: [
        { label: `Claude Code ${'harness-config-path-'.repeat(4)}`, note: 'already registered here', checked: true },
        { label: 'Codex', checked: false },
      ],
    };
    const lines = buildConfirmToggleLines(cf, 40);
    const plain = lines.map(stripAnsi);
    const first = plain.findIndex((l) => l.startsWith('[x]'));
    assert.ok(first > 0);
    assert.ok(lines[first].includes('\x1b['), 'first row keeps its ANSI styling');
    const labelCol = plain[first].indexOf('Claude Code');
    assert.ok(labelCol > 0);
    assert.equal(plain[first + 1].slice(0, labelCol).trim(), '', 'continuation hangs under the label');
    assert.notEqual(plain[first + 1][labelCol], ' ');
    for (const l of lines) assert.ok(visibleLength(l) <= 40, `${visibleLength(l)}: ${stripAnsi(l)}`);
    const noteLine = lines.find((l) => stripAnsi(l).includes('registered'));
    assert.ok(noteLine.includes('\x1b['), 'wrapped note stays muted');
    assert.ok(plain.at(-1).includes('Codex'));
    // The modal itself shows the styled prefix rather than flattening it.
    const modal = buildConfirmModal({ title: 'Pick', lines: ['Body'], ...cf }, 60, 30);
    const row = modal.find((l) => stripAnsi(l).includes('[x]'));
    assert.ok(row && /\x1b\[[0-9;]*m\[x\]/.test(row), 'checkbox keeps its color in the modal');
  });
  assert.deepEqual(buildConfirmToggleLines({}, 40), []);
});

// 5/6. Resolve Skill Drift ------------------------------------------------------------------------

function driftItem(name, n = 12) {
  const copyHashes = Array.from({ length: n }, (_, i) => ({
    path: `/opt/skills/s${i}/${name}/SKILL.md`,
    realPath: `/opt/skills/s${i}/${name}/SKILL.md`,
    scope: `Scope ${i}`,
    hash: i === 0 ? 'aaa' : `h${i}`,
    version: i === 0 ? '2.0.0' : '1.0.0',
    isSymlink: false,
    isDanglingSymlink: false,
  }));
  const skill = { name, scopes: copyHashes.map((c) => c.scope), paths: copyHashes.map((c) => c.path), copyHashes };
  return { kind: 'skill-override', title: name, skill, path: skill.paths[0] };
}

test('#690: Resolve Skill Drift keeps PgUp/PgDn and the border corner at 60x18', () => {
  for (const icons of ['unicode', 'ascii']) {
    withUi({ color: false, icons }, () => {
      const meta = { maxScroll: 0 };
      const { lines } = buildSkillDriftModal({ item: driftItem(`a-really-long-skill-name-${'x'.repeat(40)}`), selected: 0 }, 60, 14, meta);
      assert.ok(meta.maxScroll > 0);
      const corner = icons === 'ascii' ? '+' : '╮';
      const top = stripAnsi(lines[0]);
      assert.ok(top.endsWith(`PgUp/PgDn ${icons === 'ascii' ? '-' : '─'}${corner}`), top);
      assert.equal(visibleLength(lines[0]), 60);
    });
  }
});

test('#690: Resolve Skill Drift prints non-ASCII names and paths verbatim under --ascii', () => {
  withUi({ color: false, icons: 'ascii' }, () => {
    const name = 'démo★';
    const out = buildAsciiFrame(() => buildSkillDriftModal({ item: driftItem(name, 2), selected: 0 }, 100, 30).lines.join('\n'));
    assert.ok(out.includes(`Resolve Skill Drift | ${name}`), out);
    assert.ok(out.includes(`/opt/skills/s1/${name}`), out);
    assert.doesNotMatch(out, /d\?mo/);
    const chrome = out.split(name).join('');
    assert.equal(chrome.match(/[^\x00-\x7f]/g), null, 'chrome stays 7-bit');
  });
});

test('#690: jumping from the Diff Viewer to Doctor closes Resolve Skill Drift', () => {
  const skill = driftItem('demo', 2).skill;
  const state = createInitialTuiState({ loading: false });
  state.doctorDiagnostics = { items: [{ key: 'skill-override:demo', kind: 'skill-override', severity: 'info', title: 'Skill demo', skill, path: skill.paths[0], bucket: 'ecosystem' }] };
  state.skillDriftModal = { item: driftItem('demo', 2), selected: 0 };
  state.diffModal = { title: 'diff' };
  const actions = createPreviewActions({
    state,
    runtime: {},
    services: {},
    core: { setNotice: () => {}, render: () => {}, resetTabSelection: () => {}, getActiveSelectionIdx: () => 0 },
    actions: {},
  });
  actions.openSkillInDoctor({ kind: 'skill-override', skill, name: 'demo' });
  assert.equal(state.diffModal, null);
  assert.equal(state.skillDriftModal, null, 'the drift modal must not stay on top of Doctor');
});

// 8. System theme shadow --------------------------------------------------------------------------

test('#690: the System (ANSI-16) theme draws no 24-bit shadow or backdrop', () => {
  const bgLines = Array.from({ length: 18 }, (_, i) => `row ${i} ${'.'.repeat(50)}`);
  const box = () => renderBox({ title: 'Backups', width: 30, height: 8, content: [' a'], focused: true });
  withUi({ color: true, theme: 'system' }, () => {
    const modal = box();
    const comp = compositeCenteredOverlay(bgLines, modal, 60, 18, { withMeta: true });
    for (const row of comp.lines) assert.doesNotMatch(row, /\x1b\[(?:38|48);2;/, JSON.stringify(row));
    assert.ok(comp.lines[comp.topPad + comp.modalH].includes('\x1b[90m'), 'ANSI-16 shadow');
  });
  withUi({ color: true, theme: 'catppuccin-mocha' }, () => {
    const modal = box();
    const comp = compositeCenteredOverlay(bgLines, modal, 60, 18, { withMeta: true });
    assert.ok(comp.lines.some((row) => /\x1b\[48;2;/.test(row)), 'palette themes keep the truecolor shadow');
  });
});

// 9. Uninstall in action menus and help ------------------------------------------------------------

test('#690: canOfferUninstall matches the X key eligibility', () => {
  for (const kind of ['skill', 'mcp', 'utility', 'lsp']) {
    assert.equal(canOfferUninstall({ discoverKind: kind, alreadyInstalled: true }), true, kind);
    assert.equal(canOfferUninstall({ discoverKind: kind, partialMatch: true }), true, kind);
    assert.equal(canOfferUninstall({ discoverKind: kind }), false, `${kind} not installed`);
    assert.equal(canOfferUninstall({ itemKind: kind }), true, `installed ${kind}`);
  }
  for (const kind of ['skill', 'mcp', 'mcp-group', 'lsp']) assert.equal(canOfferUninstall({ kind }), true, `ecosystem ${kind}`);
  assert.equal(canOfferUninstall({ discoverKind: 'harness', alreadyInstalled: true }), false);
  // #637: desktop apps and harnesses (Installed `cli`/`tui` rows) get the entry too.
  assert.equal(canOfferUninstall({ itemKind: 'app' }), true);
  assert.equal(canOfferUninstall({ itemKind: 'cli' }), true);
  assert.equal(canOfferUninstall({ itemKind: 'wsl-harness' }), false);
  assert.equal(canOfferUninstall({ kind: 'distro' }), false);
  assert.equal(canOfferUninstall(null), false);
});

test('#690: the Installed Enter menu offers Uninstall and runs the X confirm', async () => {
  const util = { id: 'util-bat', name: 'bat', installed: true, inPath: true, version: '0.24.0', source: 'PATH', activePath: '/usr/local/bin/bat', activeDir: '/usr/local/bin' };
  const state = createInitialTuiState({
    tab: 0,
    tabFilter: { installed: 'utility', discover: 'all', doctor: 'all', ecosystem: 'all' },
    harnesses: [],
    utilities: [util],
  });
  const asked = [];
  const controller = createActionMenuController({
    state,
    services: { loadConfig: () => state.config },
    core: { setNotice: () => {}, render: () => {}, getActiveSelectionIdx: () => 0 },
    actions: { confirmUninstallItem: async (row) => asked.push(row) },
  });
  controller.openActionMenu();
  const entry = state.actionMenu.actions.find((a) => a.id === 'uninstall');
  assert.ok(entry, JSON.stringify(state.actionMenu.actions.map((a) => a.label)));
  assert.match(entry.hint, /\[X\]/);
  await entry.run();
  assert.equal(asked.length, 1);
  assert.equal(asked[0].id, 'util-bat');
});

test('#690: the help overlay documents X uninstall and Ecosystem f', () => {
  withUi({ color: false }, () => {
    const meta = {};
    buildHelpOverlay(120, { viewMode: 'full' }, 40, meta);
    const text = [0, meta.maxScroll].map((helpScroll) => buildHelpOverlay(120, { viewMode: 'full', helpScroll }, 40).join('\n')).join('\n');
    assert.match(text, /\[B\] \[X\]\s+Update \/ Update ALL \/ Batch select \/ Outdated \/ Uninstall\b/);
    assert.match(text, /\[b\] \[f\]\s+Group MCP \/ Hide uncfg \/ Tool pivot \/ Skill drift \(Ecosystem\)/);
  });
});
