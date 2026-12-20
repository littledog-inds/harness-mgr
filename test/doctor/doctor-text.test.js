import assert from 'node:assert/strict';
import test from 'node:test';
import { stripVTControlCharacters } from 'node:util';
import { printDoctorText } from '../../src/cli/doctor.js';
import { buildDoctorJsonPayload } from '../../src/cli/doctor-json.js';
import { KIND_RANK } from '../../src/doctor-kinds.js';
import { getBatchNativeDoctorTargets } from '../../src/doctor.js';
import { formatBytes } from '../../src/updater.js';

function render(diagnostics, sources = {}, columns = 120) {
  const lines = [];
  const log = console.log;
  const previous = process.env.COLUMNS;
  try {
    process.env.COLUMNS = String(columns);
    console.log = (line) => lines.push(stripVTControlCharacters(line));
    printDoctorText({ diagnostics, harnesses: [], artifacts: [], getBatchNativeDoctorTargets, formatBytes, ...sources });
    return lines.join('\n');
  } finally {
    console.log = log;
    if (previous === undefined) delete process.env.COLUMNS;
    else process.env.COLUMNS = previous;
  }
}

test('#1204 normal doctor text shows each JSON finding exactly once across KIND_RANK', () => {
  const items = Object.keys(KIND_RANK).map((kind, i) => ({
    key: kind, kind, severity: 'warn', title: `finding-${i}-${kind}!`, detail: 'Diagnostic detail',
  }));
  const diagnostics = { items, summary: { warnings: items.length, errors: 0, info: 0 } };
  const json = buildDoctorJsonPayload(diagnostics);
  const text = render(diagnostics);
  assert.equal(json.items.length, Object.keys(KIND_RANK).length);
  for (const { title, kind } of json.items) {
    assert.equal(text.split(title).length - 1, 1, kind);
  }
  assert.ok(text.includes(`${json.summary.warnings} warning(s)`));
});

test('#1204 skill rows show severity, JSON tier, detail and optional file:line across platforms', () => {
  const items = [
    { kind: 'skill-broken-reference', severity: 'error', title: 'Broken link', subtitle: 'missing file',
      path: 'C:\\work tree\\SKILL.md', line: 7 },
    { kind: 'skill-eager-load', key: 'skill-eager-load:cursor-always-apply:rule', severity: 'warn',
      title: 'Always loaded', detail: 'Set globs', path: '/mnt/c/work/rule.mdc', line: 1 },
    { kind: 'skill-budget', severity: 'info', title: 'Read-only', detail: 'Plugin cache',
      path: '/opt/skills/café/SKILL.md', line: 1, fixTier: 'manual-guided' },
    { kind: 'skill-override', severity: 'info', title: 'Customized override',
      subtitle: 'Modified', detail: 'Compare the copies' },
    { kind: 'skill-budget', severity: 'warn', title: 'Startup limit', subtitle: 'Six skills', path: null, line: null },
  ];
  const diagnostics = { items, summary: { errors: 1, warnings: 2, info: 2 } };
  const text = render(diagnostics);
  assert.match(text, /\[SKILLS\]/);
  assert.doesNotMatch(text, /\[OTHER\]|null|undefined/);
  for (const [i, row] of buildDoctorJsonPayload(diagnostics).items.entries()) {
    assert.ok(text.includes(`[${row.severity}] ${row.fixTierBadge} ${row.kind}`), row.title);
    assert.ok(text.includes(row.title));
    assert.ok(text.includes(row.detail || row.subtitle));
    if (row.path) assert.ok(text.includes(`${row.path}:${items[i].line}`));
  }
  assert.equal(text.match(/File:/g)?.length, 3);
});

test('#1204 fallback keeps unranked findings, even with matching keys, and redacts unsafe text', () => {
  const marker = 'ghp_' + 'x'.repeat(36);
  const items = [
    { kind: 'future-check', key: 'same', severity: 'error', title: 'First', detail: 'Missing tool' },
    { kind: 'future-check', key: 'same', severity: 'warn', title: 'Second', path: 'a.md', line: 4 },
    { kind: 'new-kind', severity: 'info', subtitle: 'Summary', detail: `Notice\n\x1b[31m${marker}` },
  ];
  const text = render({ items, summary: { errors: 1, warnings: 1, info: 1 } }, {}, 40);
  assert.match(text, /\[OTHER\]/);
  for (const value of ['First', 'Missing tool', 'Second', 'a.md:4', 'Notice', 'REDACTED']) {
    assert.ok(text.includes(value), value);
  }
  assert.ok(!text.includes(marker));
  assert.equal(text.match(/future-check/g)?.length, 2);
  assert.ok(text.indexOf('Notice') < text.indexOf('Summary:'));
});

test('#1204 skill paths redact home directories without losing the line number', () => {
  for (const base of ['/home/fixture', '/Users/fixture', 'C:\\Users\\fixture', '\\\\wsl$\\Distro\\home\\fixture']) {
    const path = base + (base.includes('\\') ? '\\demo\\SKILL.md' : '/demo/SKILL.md');
    const text = render({ items: [{ kind: 'skill-budget', title: 'Over budget', path, line: 12, severity: 'warn' }] });
    assert.ok(text.includes('~/demo/SKILL.md:12'), base);
    assert.ok(!text.includes('fixture'));
  }
});

test('#1204 only the exact records shown by specialized sections leave the fallback', () => {
  const harness = { id: 'sample', health: 'needs-repair', healthNote: 'Repair this' };
  const artifact = { type: 'old', path: 'old-binary', sizeBytes: 12 };
  const configResult = { valid: false, errorMessage: 'Bad syntax', filePath: 'sample.json' };
  const items = [
    { kind: 'repair', harness, severity: 'error', title: 'Covered repair' },
    { kind: 'artifact', artifact, severity: 'info', title: 'Covered artifact' },
    { kind: 'config-syntax', configResult, severity: 'error', title: 'Covered config' },
    { kind: 'repair', severity: 'error', title: 'Another repair' },
    { kind: 'config-syntax', severity: 'error', title: 'Another config' },
  ];
  const text = render({ items, configSyntax: [configResult] }, { harnesses: [harness], artifacts: [artifact] });
  for (const value of ['Repair this', 'old-binary', 'Bad syntax', 'Another repair', 'Another config']) {
    assert.ok(text.includes(value), value);
  }
  assert.doesNotMatch(text, /Covered/);
  assert.doesNotMatch(render({ items: [] }), /\[OTHER\]|\[SKILLS\]/);
});

test('#1204 --live prints each probe once and keeps unmatched findings in the fallback', () => {
  const mcpServers = ['error', 'timeout', 'skipped'].map((status) => ({
    status, name: `probe-${status}`, harnessId: 'demo', configPath: 'demo.json',
    skippedReason: status === 'skipped' ? 'workspace-opt-in-required' : null,
  }));
  const auth = [{
    harnessId: 'demo', installed: true, tokenStatus: 'expired', cliStatus: 'timeout',
    conflicts: [{ envVar: 'EXAMPLE', message: 'Source conflict' }],
  }];
  const items = [
    ...mcpServers.map(({ status, name }) => ({
      kind: `mcp-live-${status}`, key: `mcp-live-${status}:demo:${name}:demo.json:project`, title: name,
    })),
    { kind: 'live-auth-expired', harness: 'demo', title: 'Already shown' },
    { kind: 'live-auth-status', harness: 'demo', title: 'Already shown' },
    { kind: 'live-auth-conflict', harness: 'demo', envVar: 'EXAMPLE', title: 'Already shown' },
    { kind: 'live-auth-expired', harness: 'other', title: 'Missing auth row' },
    { kind: 'mcp-live-error', key: 'mcp-live-error:demo:other:demo.json:', title: 'Missing MCP row' },
    { kind: 'mcp-context-cost', harness: 'demo', title: 'Exceeded threshold' },
  ];
  const text = render({ items, liveProbes: { enabled: true, mcpServers, auth } });
  for (const { name } of mcpServers) assert.equal(text.split(name).length - 1, 1);
  assert.match(text, /expired.*cli:timeout/);
  assert.match(text, /Source conflict/);
  assert.doesNotMatch(text, /Already shown/);
  const fallback = text.split('[OTHER]')[1];
  for (const title of ['Missing auth row', 'Missing MCP row', 'Exceeded threshold']) assert.ok(fallback.includes(title));
});
