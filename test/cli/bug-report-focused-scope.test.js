import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-focused-460-'));
const HOME = path.join(ROOT, 'home');
fs.mkdirSync(HOME, { recursive: true });
const ENV = {
  HOME,
  USERPROFILE: HOME,
  LOCALAPPDATA: path.join(HOME, 'AppData', 'Local'),
  XDG_CONFIG_HOME: path.join(HOME, '.config'),
  XDG_CACHE_HOME: path.join(HOME, '.cache'),
  HM_CONFIG_DIR: path.join(HOME, '.config', 'harness-mgr'),
};
Object.assign(process.env, ENV);
after(() => fs.rmSync(ROOT, { recursive: true, force: true }));

const { buildBugReportDraft, rebuildBugReportDraftWithDiagnostics, rebuildBugReportDraftWithDescription } =
  await import('../../src/tui/bug-report.js');
const { buildDiagnosticBundleFromState, formatDiagnosticBundleMarkdown, nextDiagnosticScope } = await import(
  '../../src/diagnostics.js'
);
const { renderBugReportModal } = await import('../../src/tui/modals.js');
const { stripAnsi } = await import('../../src/ansi.js');

const harnesses = [
  { id: 'claude', name: 'Claude Code', installed: true, installedVersion: '1.0.0', activePath: '/opt/bin/claude' },
  { id: 'codex', name: 'Codex CLI', installed: true, installedVersion: '2.0.0', activePath: '/opt/bin/codex' },
];
const claudeRepair = { key: 'repair:claude', kind: 'repair', severity: 'error', title: 'Claude needs repair', harness: harnesses[0], path: '/opt/bin/claude' };
const codexConfig = { key: 'config-syntax:codex:/h/.codex/config.toml', kind: 'config-syntax', severity: 'error', title: 'Codex config broken', harness: 'codex', path: '/h/.codex/config.toml' };
const ghBroken = { key: 'path:util-gh', kind: 'path', severity: 'warn', title: 'gh is off PATH', harness: null, path: '/opt/bin/gh' };
const mcpBroken = { key: 'mcp-broken:claude:github', kind: 'mcp-broken', severity: 'error', title: 'MCP github (claude)', harness: 'claude', path: '/h/.claude.json', mcp: { name: 'github' } };
const doctorDiagnostics = {
  summary: { total: 4, errors: 3, warnings: 1, info: 0 },
  items: [claudeRepair, codexConfig, ghBroken, mcpBroken],
};
const state = { harnesses, doctorDiagnostics, ecosystem: { mcpServers: [{}, {}], skills: [{}] } };

const draftFor = (extra) => buildBugReportDraft({ state, includeDiagnostics: true, ...extra });

function assertNoDump(body) {
  for (const marker of ['#### Installed Harnesses', '**Installed Harnesses:**', '**Ecosystem Counts:**', '#### Doctor Summary']) {
    assert.equal(body.includes(marker), false, `focused body must omit ${marker}`);
  }
}

test('#460 Discover app report (#456/#457) is focused and leaks nothing unrelated', () => {
  const d = draftFor({
    contextKind: 'item',
    tabId: 'discover',
    item: { id: 'app-chatgpt-desktop', name: 'ChatGPT Desktop', discoverKind: 'app', source: 'winget' },
  });
  assert.equal(d.diagnosticScope, 'focused');
  assert.equal(d.includeDiagnostics, true);
  assert.match(d.body, /Diagnostic Snapshot/);
  assert.match(d.body, /\*\*Config:\*\*/);
  assertNoDump(d.body);
  for (const leak of ['Claude', 'claude', 'Codex', 'codex', 'gh is off PATH']) {
    assert.equal(d.body.includes(leak), false, `leaked ${leak}`);
  }
});

test('#460 installed harness report includes only that harness and its findings', () => {
  const d = draftFor({ contextKind: 'item', tabId: 'installed', item: harnesses[1] });
  assertNoDump(d.body);
  assert.match(d.body, /#### Matching Harness\n- `codex`: v2\.0\.0/);
  assert.match(d.body, /Codex config broken/);
  for (const leak of ['claude', 'Claude', 'gh is off PATH']) assert.equal(d.body.includes(leak), false, `leaked ${leak}`);
});

test('#460 utility report matches findings by id and includes no harness', () => {
  const d = draftFor({
    contextKind: 'item',
    tabId: 'installed',
    item: { id: 'util-gh', key: 'util:util-gh', name: 'GitHub CLI', itemKind: 'utility' },
  });
  assertNoDump(d.body);
  assert.match(d.body, /gh is off PATH/);
  assert.equal(d.body.includes('Matching Harness'), false);
  assert.equal(d.body.includes('Codex'), false);
});

test('#460 MCP item includes its owner harness and its own finding, not sibling findings', () => {
  const d = draftFor({
    contextKind: 'item',
    tabId: 'ecosystem',
    item: { key: 'mcp:claude:github', name: 'github', itemKind: 'mcp', mcp: { name: 'github', harnessId: 'claude' } },
  });
  assertNoDump(d.body);
  assert.match(d.body, /- `claude`: v1\.0\.0/);
  assert.match(d.body, /MCP github \(claude\)/);
  assert.equal(d.body.includes('Claude needs repair'), false);
  assert.equal(d.body.includes('Codex'), false);
});

test('#460 findings match by normalized path', () => {
  const d = draftFor({
    contextKind: 'item',
    item: { name: 'config.toml', itemKind: 'config', path: '\\h\\.codex\\config.toml' },
  });
  assert.match(d.body, /Codex config broken/);
  assert.equal(d.body.includes('Claude needs repair'), false);
});

test('#460 WSL rows never pull in the host harness of the same id', () => {
  const d = draftFor({
    contextKind: 'item',
    item: { key: 'wsl:Ubuntu:codex', kind: 'wsl-harness', itemKind: 'wsl-harness', harness: { id: 'codex', name: 'Codex CLI' } },
  });
  assert.equal(d.body.includes('Matching Harness'), false);
  assert.equal(d.body.includes('Codex config broken'), false);
});

test('#460 matching findings are capped', () => {
  const items = Array.from({ length: 12 }, (_, i) => ({ ...codexConfig, key: `k${i}`, title: `Finding ${i}` }));
  const d = draftFor({ contextKind: 'item', item: harnesses[1], state: { harnesses, doctorDiagnostics: { items } } });
  assert.equal((d.body.match(/- \[ERROR\]/g) || []).length, 5);
  assert.match(d.body, /additional matching findings omitted/);
});

test('#460 single Doctor finding defaults to focused and drops the Doctor-wide summary', () => {
  const d = draftFor({ contextKind: 'doctor', item: codexConfig });
  assert.equal(d.diagnosticScope, 'focused');
  assertNoDump(d.body);
  assert.equal(d.body.includes('**Summary:**'), false);
  assert.match(d.body, /#### Matching Doctor Findings[\s\S]*Codex config broken/);
  assert.match(d.body, /- `codex`: v2\.0\.0/);
  for (const leak of ['Claude', 'gh is off PATH', 'MCP github']) assert.equal(d.body.includes(leak), false, `leaked ${leak}`);
});

test('#460 general and whole-Doctor reports keep the full bundle', () => {
  for (const contextKind of ['general', 'doctor']) {
    const d = draftFor({ contextKind });
    assert.equal(d.diagnosticScope, 'full');
    assert.match(d.body, /#### Installed Harnesses/);
    assert.match(d.body, /\*\*Ecosystem Counts:\*\* /);
    assert.match(d.body, /#### Doctor Summary \(4 total/);
  }
});

test('#460 log, notice, and preview default to focused', () => {
  for (const contextKind of ['log', 'notice', 'preview']) {
    const d = draftFor({ contextKind });
    assert.equal(d.diagnosticScope, 'focused', contextKind);
    assertNoDump(d.body);
  }
});

test('#460 boolean includeDiagnostics stays compatible and explicit scope wins', () => {
  const off = buildBugReportDraft({ state, contextKind: 'item', item: harnesses[0], includeDiagnostics: false });
  assert.equal(off.diagnosticScope, 'off');
  assert.equal(off.body.includes('Diagnostic Snapshot'), false);
  const full = draftFor({ contextKind: 'item', item: harnesses[0], diagnosticScope: 'full' });
  assert.match(full.body, /#### Installed Harnesses/);
});

test('#460 a prebuilt full bundle is re-scoped for a focused draft, keeping its environment', () => {
  const bundle = buildDiagnosticBundleFromState({ state, osRelease: '99.9.9' });
  const d = draftFor({ contextKind: 'item', item: harnesses[1], diagnosticsBundle: bundle });
  assertNoDump(d.body);
  assert.match(d.body, /99\.9\.9/);
});

test('#460 focused bundle object carries nothing unrelated (JSON output)', () => {
  const bundle = buildDiagnosticBundleFromState({
    state: { ...state, noticeHistory: [{ level: 'error', text: 'unrelated notice' }] },
    diagnosticScope: 'focused',
    contextKind: 'item',
    item: harnesses[1],
  });
  assert.equal(bundle.scope, 'focused');
  assert.deepEqual(bundle.harnesses.items.map((h) => h.id), ['codex']);
  assert.equal(bundle.ecosystem, null);
  assert.deepEqual(bundle.recentNotices, []);
  assert.equal(JSON.stringify(bundle).includes('Claude'), false);
  assertNoDump(formatDiagnosticBundleMarkdown(bundle));
});

test('#460 TUI [d] cycles focused -> full -> off -> focused and survives a description edit', () => {
  assert.equal(nextDiagnosticScope('focused'), 'full');
  assert.equal(nextDiagnosticScope('full'), 'off');
  assert.equal(nextDiagnosticScope('off'), 'focused');

  const opts = { state, contextKind: 'item', item: harnesses[1], includeDiagnostics: true };
  let d = { ...buildBugReportDraft(opts), _draftOpts: opts };
  const labels = {
    focused: 'Diagnostics: focused (selected item)',
    full: 'Diagnostics: full (all harnesses & doctor)',
    off: 'Diagnostics: off',
  };
  for (const scope of ['focused', 'full', 'off', 'focused']) {
    if (d.diagnosticScope !== scope) d = { ...rebuildBugReportDraftWithDiagnostics(d, scope), _draftOpts: opts };
    assert.equal(d.diagnosticScope, scope);
    assert.equal(d.body.includes('Diagnostic Snapshot'), scope !== 'off');
    assert.equal(d.body.includes('#### Installed Harnesses'), scope === 'full');
    const screen = stripAnsi(renderBugReportModal({ ...d, bugReportEnabled: true, ghStatus: 'ready' }, 110, 28).join('\n'));
    assert.ok(screen.includes(labels[scope]), `modal shows ${labels[scope]}`);
  }
  const full = { ...rebuildBugReportDraftWithDiagnostics(d, 'full'), _draftOpts: opts };
  const edited = rebuildBugReportDraftWithDescription(full, 'hello');
  assert.equal(edited.diagnosticScope, 'full');
  assert.match(edited.body, /#### Installed Harnesses/);
});

const BIN = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const hm = (...args) =>
  spawnSync(process.execPath, [BIN, ...args], { encoding: 'utf8', env: { ...process.env, ...ENV }, cwd: ROOT, timeout: 60000 });

test('#460 CLI --scope: general defaults to full, focused omits the dump', () => {
  const def = hm('bug-report', '--json');
  assert.equal(def.status, 0, def.stderr);
  assert.equal(JSON.parse(def.stdout).diagnosticScope, 'full');
  for (const args of [['--scope', 'focused'], ['--scope=focused']]) {
    const res = hm('bug-report', ...args, '--json');
    assert.equal(res.status, 0, res.stderr);
    const out = JSON.parse(res.stdout);
    assert.equal(out.diagnosticScope, 'focused');
    assert.equal(out.diagnostics.ecosystem, null);
    assertNoDump(out.body);
  }
});

test('#460 CLI --scope: invalid, missing, or conflicting values exit 2', () => {
  for (const args of [['--scope', 'off'], ['--scope=everything'], ['--scope'], ['--scope='], ['--scope', 'full', '--no-diagnostics']]) {
    const res = hm('bug-report', ...args);
    assert.equal(res.status, 2, `${args.join(' ')}: ${res.stderr}`);
    assert.match(res.stderr, /--scope/);
  }
});

test('#460 Ecosystem and grouped MCP rows match only their own server entries', () => {
  const entry = (name, harnessId) => ({ name, harnessId, configPath: '/h/mcp.json' });
  const finding = (e) => ({ key: `mcp-broken:${e.harnessId}:${e.name}`, kind: 'mcp-broken', severity: 'error', title: `MCP ${e.name} (${e.harnessId})`, harness: e.harnessId, path: e.configPath, mcp: e });
  const alpha = entry('alpha', 'claude');
  const items = [finding(alpha), finding(entry('beta', 'claude')), finding(entry('alpha', 'codex'))];
  const local = { ...state, doctorDiagnostics: { items } };
  const row = draftFor({ state: local, contextKind: 'item', item: { kind: 'mcp', name: 'alpha', harnessId: 'claude', path: '/h/mcp.json', mcp: alpha } });
  assert.match(row.body, /MCP alpha \(claude\)/);
  assert.doesNotMatch(row.body, /MCP beta|MCP alpha \(codex\)/);
  const group = { canonicalName: 'alpha', harnesses: ['claude', 'codex'], entries: [alpha, entry('alpha', 'codex')] };
  const grouped = draftFor({ state: local, contextKind: 'item', item: { itemKind: 'mcp', id: 'alpha', name: 'alpha', mcpGroup: group } });
  assert.match(grouped.body, /MCP alpha \(codex\)/);
  assert.match(grouped.body, /- `claude`: v1\.0\.0/);
  assert.match(grouped.body, /- `codex`: v2\.0\.0/);
  assert.doesNotMatch(grouped.body, /MCP beta/);
});

test('#460 a Doctor finding omits sibling findings, and a config row omits the harness repair', () => {
  const single = draftFor({ contextKind: 'doctor', item: mcpBroken });
  assert.match(single.body, /MCP github \(claude\)/);
  assert.doesNotMatch(single.body, /Claude needs repair/);
  const config = { id: 'claude', harness: 'claude', filePath: '/h/.claude/settings.json' };
  const row = draftFor({ contextKind: 'item', item: { kind: 'config', id: 'claude', path: config.filePath, config } });
  assert.doesNotMatch(row.body, /Claude needs repair/);
});
