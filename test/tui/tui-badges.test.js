import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import {
  getIconMode, getTheme, icons, c, getTruecolorOverride, isColorEnabled, paintSelectedRow,
  setColorEnabled, setIconMode, setTheme, setTruecolorOverride, statusBadge, stripAnsi, theme, visibleLength,
} from '../../src/ansi.js';
import { BUILTIN_THEMES } from '../../src/themes.js';
import { STATUS_VOCAB } from '../../src/status-vocab.js';
import { DEFAULT_CONFIG } from '../../src/config.js';
import { createInitialTuiState } from '../../src/tui/state.js';
import { buildInspectorPanel, buildMasterPanel } from '../../src/tui/render-panels.js';
import { typeBadge } from '../../src/tui/type-badge.js';

const previous = [getTheme().id, getTruecolorOverride(), isColorEnabled(), getIconMode()];
after(() => {
  setTheme(previous[0]);
  setTruecolorOverride(previous[1]);
  setColorEnabled(previous[2]);
  setIconMode(previous[3]);
});

const inventoryRow = (line, width) => paintSelectedRow(line, width, { inventory: true });
const statuses = {
  'up-to-date': ['ok', 'ok', 'current'],
  installed: ['subtle', 'installed', 'installed'],
  running: ['live', 'run', 'running'],
  outdated: ['warn', 'update', 'update'],
  ahead: ['ahead', 'ahead', 'ahead'],
  'needs-repair': ['err', 'error', 'repair'],
};
const labels = { cli: 'CLI', tui: 'TUI', app: 'APP', utility: 'UTIL', mcp: 'MCP', skill: 'SKILL', lsp: 'LSP' };
const kinds = Object.keys(labels);
const modes = ['nerd', 'unicode', 'ascii'];

test('#1345 status vocabulary and type badges keep a single icon cell and one space without color', () => {
  setColorEnabled(false);
  for (const mode of modes) {
    setIconMode(mode);
    const check = (badge, label) => {
      assert.equal(badge.slice(1), ' ' + label);
      assert.equal(visibleLength(badge), label.length + 2);
      if (mode === 'nerd') assert.match(badge[0], /^[\ue000-\uf8ff]$/);
      if (mode === 'unicode') assert.doesNotMatch(badge[0], /[\ue000-\uf8ff]/);
      if (mode === 'ascii') assert.match(badge, /^[ -~]+$/);
      return badge[0];
    };
    const marks = Object.entries(statuses).map(([key, expected]) => {
      const { tone, icon, full } = STATUS_VOCAB[key];
      assert.deepEqual([tone, icon, full], expected);
      assert.equal(statusBadge(key, full.length + 1), full);
      return check(statusBadge(key, full.length + 2), full);
    });
    assert.equal(new Set(marks).size, 6);
    assert.equal(new Set(kinds.map(k => check(typeBadge(k), labels[k]))).size, 7);
    assert.equal(typeBadge('__proto__'), typeBadge('cli'));
    assert.equal(typeBadge('constructor'), typeBadge('cli'));
    const line = inventoryRow(typeBadge('skill') + ' ' + statusBadge('running'), 21);
    assert.match(line, /^\x1b\[7m[^\x1b]+\x1b\[27m$/);
    assert.equal(visibleLength(line), 21);
  }
});

function luminance(rgb) {
  const linear = rgb.map(v => v <= 10 ? v / 3294.6 : ((v / 255 + 0.055) / 1.055) ** 2.4);
  return 0.05 + linear[0] * 0.2126 + linear[1] * 0.7152 + linear[2] * 0.0722;
}

test('#1345 every theme separates status and type colors, including the ANSI-16 fallback', () => {
  setColorEnabled(true);
  setIconMode('nerd');
  for (const rgb of [true, false]) {
    setTruecolorOverride(rgb);
    for (const spec of BUILTIN_THEMES) {
      setTheme(spec.id);
      const foreground = value => {
        const match = value.match(rgb && spec.palette ? /^\x1b\[38;2;[0-9;]+m/ : /^\x1b\[[39]\dm/);
        assert.ok(match, spec.id + ' ' + value);
        return match[0];
      };
      const badges = Object.keys(statuses).map(key => statusBadge(key));
      assert.equal(new Set(badges.map(foreground)).size, 6, spec.id);
      const types = kinds.map(k => typeBadge(k));
      assert.equal(new Set([...types, theme.warn('update')].map(foreground)).size, 8, spec.id);
      for (const key of ['running', 'outdated', 'needs-repair']) assert.match(statusBadge(key), /\x1b\[1m/);
      const content = [...badges, ...types, theme.muted('source'), theme.subtle('version'), '\x1b[0m界e\u0301'].join(' ');
      const row = inventoryRow(content, 140);
      assert.equal(visibleLength(row), 140);
      assert.equal(stripAnsi(row).trimEnd(), stripAnsi(content));
      if (!rgb || spec.ansiOnly) {
        assert.ok(row.startsWith('\x1b[7m') && row.endsWith('\x1b[0m'));
        assert.doesNotMatch(row, /\x1b\[[349]\d/);
        assert.ok(row.includes(c.bold(stripAnsi(statusBadge('running')))));
        assert.ok(inventoryRow(c.underline('match'), 6).includes(c.underline('match')));
        continue;
      }
      const bg = luminance(spec.palette.selBg);
      assert.ok(row.startsWith(theme.selBg) && row.includes('\x1b[0m' + theme.selBg));
      const colors = [...row.matchAll(/\x1b\[38;2;(\d+);(\d+);(\d+)m/g)];
      assert.ok(colors.length >= 16);
      for (const match of colors) {
        const fg = luminance(match.slice(1).map(Number));
        assert.ok(Math.max(fg / bg, bg / fg) >= 4.5, spec.id + ' ' + match[0]);
      }
    }
  }
});

function stateFor(tab) {
  const items = kinds.map(kind => ({ id: kind, name: 'item-' + kind, installed: true, inPath: true }));
  return createInitialTuiState({
    config: { ...DEFAULT_CONFIG, viewMode: 'full' }, tab,
    harnesses: [items[0], { ...items[1], category: 'Agent TUI' }],
    detectDesktopApps: true, desktopInfo: { installed: [items[2]] }, utilities: [items[3]],
    ecosystem: { mcpServers: [items[4]], skills: [items[5]], lsps: [items[6]] },
    discoverCatalog: kinds.map(kind => ({ id: kind, name: 'item-' + kind, discoverKind: kind, via: 'npm' })),
  });
}

test('#1345 Installed and Discover align all seven types with NAME at compact and wide widths', () => {
  for (const mode of modes) {
    setIconMode(mode);
    setColorEnabled(mode !== 'ascii');
    for (const tab of [0, 1]) {
      const state = stateFor(tab);
      for (const width of [60, 100]) {
        const panel = buildMasterPanel(state, width, 26).map(line => stripAnsi(line));
        const header = panel.find(line => line.includes('TYPE') && line.includes('NAME'));
        assert.ok(header);
        for (const kind of kinds) {
          const row = panel.find(line => line.includes('item-' + kind));
          assert.ok(row, mode + ' ' + tab + ' ' + kind);
          assert.equal(visibleLength(row), width);
          assert.equal(row.indexOf('item-'), header.indexOf('NAME'), row);
          assert.ok(row.includes(stripAnsi(typeBadge(kind)) + ' '), row);
        }
      }
    }
  }
});

test('#1345 Inspector keeps live runtime distinct from static health for host and WSL paths', () => {
  const state = stateFor(0);
  setTruecolorOverride(true);
  for (const mode of modes) {
    setIconMode(mode);
    for (const spec of BUILTIN_THEMES) {
      setTheme(spec.id);
      setColorEnabled(mode !== 'ascii');
      for (const activePath of ['C:\\Tools\\demo.exe', '/opt/homebrew/bin/demo', '/usr/bin/demo', '/mnt/c/Tools/demo.exe']) {
        const itemOverride = {
          itemKind: 'cli', name: 'demo', installed: true, activePath, inPath: true, arch: 'arm64', archLabel: 'arm64',
          updateStatus: 'up-to-date', runtime: { running: true, ramBytes: 1024 },
        };
        const lines = buildInspectorPanel(state, 44, 24, { itemOverride });
        assert.ok(lines.find(line => line.includes('Status'))?.includes(statusBadge('up-to-date')));
        assert.ok(lines.find(line => line.includes('Runtime'))?.includes(statusBadge('running')));
        assert.ok(lines.some(line => line.includes(activePath)), activePath);
        assert.ok(lines.some(line => line.includes('on PATH')));
        assert.ok(lines.some(line => line.includes('(native)')));
        if (mode === 'ascii') assert.doesNotMatch(lines.join(''), /\x1b\[[349]\d|[\ue000-\uf8ff]/);
      }
    }
  }
});

test('#1345 WSL distros only use the live style while running', () => {
  setTheme('copper-slate');
  setColorEnabled(true);
  setTruecolorOverride(true);
  const distros = [{ name: 'A', state: 'Stopped' }, { name: 'B', state: 'Running' }];
  const state = { ...stateFor(0), renderWin: true, wslInfo: { available: true, distros }, tabFilter: { installed: 'wsl' } };
  for (const mode of modes) {
    setIconMode(mode);
    const rows = buildMasterPanel(state, 90, 20).join('\n');
    assert.ok(rows.includes(theme.live(c.bold(`${icons.run} run`))));
    for (const distro of distros) {
      const itemOverride = { kind: 'distro', distro };
      const panel = buildInspectorPanel(state, 55, 24, { itemOverride }).join('\n');
      assert.equal(panel.includes(theme.live(c.bold(`${icons.run} Running`))), distro.state === 'Running');
      assert.equal(panel.includes(`${icons.stop} Stopped`), distro.state === 'Stopped');
    }
  }
});
