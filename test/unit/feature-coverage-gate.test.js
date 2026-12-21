import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkFeatureCoverage, registeredFeatures } from '../../scripts/check-feature-coverage.mjs';
import { manifest } from '../../scripts/feature-coverage-manifest.mjs';
import { matrixCases, scenarioIndex } from '../../scripts/lib/feature-scenarios.mjs';

const features = registeredFeatures();
const scenarios = scenarioIndex();
const check = (data, index = scenarios) => checkFeatureCoverage(features, index, data);

test('live gate runs outside the checkout and returns a single JSON report', () => {
  const file = fileURLToPath(new URL('../../scripts/check-feature-coverage.mjs', import.meta.url));
  const child = spawnSync(process.execPath, [file, '--json'], {
    cwd: tmpdir(), encoding: 'utf8', shell: false,
  });
  assert.equal(child.status, 0, child.stderr || child.stdout);
  assert.equal(child.stderr, '');
  const report = JSON.parse(child.stdout);
  assert.equal(report.ok, true);
  assert.equal(report.total, features.length);
  assert.equal(report.covered + report.allowlisted, report.total);
  assert.equal(report.pending.length, report.allowlisted);
  assert.deepEqual(report.errors, []);
});

test('inventory includes subactions, aliases, session and write tools, advanced settings and shortcuts', () => {
  for (const feature of [
    'cli:workspace up', 'cli:remove', 'cli:config ui.showRamChip', 'modal:settings', 'modal:pathShadow',
    'mcp:hm_session_context', 'mcp:hm_backup_create', 'mcp:hm_status', 'setting:autoSbom', 'setting:global.help',
  ]) assert.ok(features.includes(feature), feature);
});

for (const feature of ['cli:status', 'cli:backup restore', 'modal:about', 'mcp:hm_hooks', 'setting:viewMode']) {
  test('missing coverage fails for ' + feature, () => {
    const coverage = manifest.coverage.filter(([key]) => key !== feature);
    const report = check({ ...manifest, coverage });
    assert.equal(report.ok, false);
    assert.deepEqual(report.errors, ['+ missing coverage: ' + feature]);
  });
}

test('new registrations need a mapping even when a scenario already exists', () => {
  const report = checkFeatureCoverage([...features, 'cli:new'], new Map([...scenarios, ['cli:new', new Set(['case'])]]), manifest);
  assert.deepEqual(report.errors, ['+ missing coverage: cli:new']);
});

test('every reference must match its feature, even if another reference still works', () => {
  const data = structuredClone(manifest);
  data.coverage.find(([key]) => key === 'modal:settings').push('smoke-remote:modal-theme', 'pty-suite:removed');
  assert.deepEqual(check(data).errors, [
    '- stale or mismatched scenario: modal:settings -> smoke-remote:modal-theme',
    '- stale or mismatched scenario: modal:settings -> pty-suite:removed',
  ]);
});

const pending = {
  version: 1, coverage: [],
  allowlist: [{ issue: '#1405', reason: 'Needs a sandbox fixture', features: ['setting:example'] }],
};

test('allowlist rejects stale entries for removed or newly covered features', () => {
  const index = scenarioIndex([], suite => suite === 'smoke-remote'
    ? "recordCheck(checks, 'setting:example', result.ok);" : '');
  assert.deepEqual(checkFeatureCoverage([], new Map(), pending).errors,
    ['- obsolete allowlist entry: setting:example']);
  assert.deepEqual(checkFeatureCoverage(['setting:example'], index, pending).errors,
    ['- obsolete allowlist entry: setting:example now has smoke-remote:setting:example']);
  assert.equal(checkFeatureCoverage(['setting:example'], new Map(), pending).ok, true);
});

test('allowlist requires a precise feature, a positive issue number and justification', () => {
  for (const entry of [
    { issue: '#0' }, { issue: '123' }, { issue: '#1 extra' }, { reason: '  ' },
    { features: [] }, { features: ['cli:*'] }, { features: ['cli:status'] },
  ]) {
    const data = structuredClone(pending);
    Object.assign(data.allowlist[0], entry);
    assert.equal(checkFeatureCoverage(['setting:example'], new Map(), data).ok, false);
  }
});

test('invalid schema, empty references, obsolete and duplicate mappings fail closed', () => {
  for (const change of [
    { version: 2 }, { allowlist: null }, { coverage: [...manifest.coverage, ['cli:foo']] },
    { coverage: [...manifest.coverage, ['cli:obsolete', 'cli-matrix:obsolete']] },
    { coverage: [...manifest.coverage, manifest.coverage[0]] },
  ]) assert.equal(check({ ...manifest, ...change }).ok, false);
});

test('matrix rejects help, invalid, skipped and retargeted cases even when the ID survives', () => {
  const cases = matrixCases();
  const id = 'json:status:--json';
  for (const change of [{ category: 'help' }, { category: 'invalid' }, { skipReason: 'blocked' }, { args: ['check'] }]) {
    const index = scenarioIndex(cases.map(c => c.id === id ? { ...c, ...change } : c));
    assert.deepEqual(check(manifest, index).errors, ['- stale or mismatched scenario: cli:status -> cli-matrix:' + id]);
  }
});

test('CRLF, comments, template labels and strings cannot create phantom scenarios', () => {
  const index = scenarioIndex([], suite => ({
    'e2e-mcp-smoke': "// server.call('hm_hidden')\r\nconst names = ['hm_hidden'];\r\nserver.call('hm_real');",
    'e2e-lifecycle-smoke': "/* runHm(sandbox, ['ghost']) */\r\nrunHm(sandbox, ['backup', 'restore']);",
    'smoke-remote': "probeModal({checkName: `help:${vp.spec}`, frameLabel:'open',\r\nexpectedModal:'help'});",
    'pty-suite': 'const example = "results.push({name: \'posix:utf8-paste-sgr-mouse\'})";',
  })[suite]);
  assert.deepEqual([...index.keys()].sort(), ['cli:backup', 'cli:backup restore', 'mcp:hm_real', 'modal:help']);
});

test('removing real suite IDs breaks their mappings, including loop-dispatched MCP tools', () => {
  const index = scenarioIndex(matrixCases(), suite => {
    const source = readFileSync(new URL(`../../scripts/${suite}.mjs`, import.meta.url), 'utf8');
    return source.replaceAll("'hm_hooks'", "'other'").replaceAll("'modal-preferences'", "'other'")
      .replaceAll("'posix:utf8-paste-sgr-mouse'", "'other'").replaceAll("'restore'", "'other'");
  });
  const errors = check(manifest, index).errors;
  for (const ref of ['e2e-mcp-smoke:hm_hooks', 'smoke-remote:modal-preferences',
    'pty-suite:posix:utf8-paste-sgr-mouse', 'e2e-lifecycle-smoke:backup restore']) {
    assert.ok(errors.some(error => error.endsWith(' -> ' + ref)), ref);
  }
});

test('exit-2 usage checks and help after positional arguments cannot cover a command', () => {
  const index = scenarioIndex([
    { category: 'options', id: 'missing', args: ['errors', 'import'], expectExit: [2] },
  ], suite => suite === 'e2e-lifecycle-smoke'
    ? "runHm(sandbox, ['backup', 'restore', id, '--help']); runHm(sandbox, ['install', item.id, '-h']);" : '');
  assert.equal(index.size, 0);
});

test('remote sandbox commands and the direct bug-report CLI call count independently of RPC', () => {
  const index = scenarioIndex([], suite => suite === 'smoke-remote' ? `
    remoteCliJson(['bug-report', '--title', 'Preview']);
    remoteJson(['state']);
    runSandboxCli(['config', 'density', 'compact']);
    runSandboxCli(['config', 'reset', '--yes']);
  ` : '');
  assert.deepEqual([...index.keys()].sort(), ['cli:config', 'cli:config density', 'cli:config reset', 'cli:remote', 'cli:remote bug-report']);
});

test('labels do not survive missing Preferences steps, retargeted spawn or disconnected MCP helpers', () => {
  const index = scenarioIndex([], suite => {
    const source = readFileSync(new URL(`../../scripts/${suite}.mjs`, import.meta.url), 'utf8');
    return source.replace('await runListMatrix(server, sandbox);', '')
      .replaceAll("contains: 'Preferences'", "contains: 'Other'")
      .replaceAll("'spawn'", "'info'");
  });
  for (const feature of ['mcp:hm_hooks', 'mcp:hm_lsp_list', 'cli:remote spawn']) {
    assert.equal(index.has(feature), false, feature);
  }
  assert.deepEqual(index.get('modal:settings'), new Set([
    'smoke-remote:modal-preferences', 'smoke-remote:sandbox:shortcut-rebind', 'smoke-remote:sandbox:shortcut-reset',
  ]));
  assert.ok(index.has('mcp:hm_status'));
});

test('a CLI fallback for unrelated commands does not cover an RPC bug report', () => {
  const index = scenarioIndex([], suite => suite === 'smoke-remote' ? `
    const remoteJson = subArgs => {
      if (subArgs[0] === 'bug-report') return remoteRpc('bug-report');
      return remoteCliJson(subArgs, true);
    };
    remoteJson(['bug-report']);
  ` : '');
  assert.equal(index.has('cli:remote bug-report'), false);
});

test('only reachable async arrow helpers contribute MCP calls', () => {
  const index = scenarioIndex([], suite => suite === 'e2e-mcp-smoke' ? `
    const unused = async () => { await server.call('hm_status'); };
    const unusedShort = async server => server.call('hm_doctor');
    const list = async server => server.call('hm_hooks');
    const session = async (server) => {
      const disconnected = async () => { await server.call('hm_skills'); };
      await list(server);
      await server.call('hm_ps');
    };
    await session(server);
  ` : '');
  assert.deepEqual([...index.keys()].sort(), ['mcp:hm_hooks', 'mcp:hm_ps']);
});

test('MCP dispatch respects helper scope, returned promises and nested callback boundaries', () => {
  const index = scenarioIndex([], suite => suite === 'e2e-mcp-smoke' ? `
    const list = async server => server.call('hm_hooks');
    const session = async server => list(server);
    async function run(server) { return session(server); }
    async function unused() {
      const list = async server => server.call('hm_doctor');
      return list(server);
    }
    const ignored = async () => items.map(x => { log(x); return server.call('hm_status'); });
    await run(server);
  ` : '');
  assert.deepEqual([...index.keys()], ['mcp:hm_hooks']);
});

test('method declarations and parameter callbacks do not invoke same-named MCP helpers', () => {
  const index = scenarioIndex([], suite => suite === 'e2e-mcp-smoke' ? `
    async function list() { await server.call('hm_hooks'); }
    async function status() { await server.call('hm_status'); }
    const handlers = { list() {} };
    async function run(status) { return status(); }
    await run(noop);
  ` : '');
  assert.equal(index.size, 0);
});

test('sandbox coverage follows the remote launcher, dispatched journeys and checked controls', () => {
  const changed = (before, after) => scenarioIndex([], suite =>
    readFileSync(new URL(`../../scripts/${suite}.mjs`, import.meta.url), 'utf8').replace(before, after));
  for (const [key, label] of [
    ['modal:advisor', 'advisor'], ['modal:diff', 'skill-diff'], ['setting:density', 'settings-density'],
    ['setting:mouse', 'settings-mouse'], ['setting:doctor.askAgent', 'shortcut-reset'],
  ]) assert.ok(scenarios.get(key)?.has('smoke-remote:sandbox:' + label), key);
  assert.equal(changed('await runSandboxJourneys(', 'await other(').has('modal:advisor'), false);
  assert.equal(changed('smoke-journeys.mjs', 'other.mjs').has('modal:advisor'), false);
  assert.equal(changed('[overlays, diagnostics,', '[overlays,').has('modal:diff'), false);
  assert.equal(changed("capture('skill-diff', 'diff'", "capture('skill-diff', 'text'")
    .get('modal:diff')?.has('smoke-remote:sandbox:skill-diff'), false);
  assert.equal(changed("['mouse', false]", "['other', false]").has('setting:mouse'), false);
  assert.equal(changed("!config().keybindings?.['doctor.askAgent']", 'true').has('setting:doctor.askAgent'), false);
});
