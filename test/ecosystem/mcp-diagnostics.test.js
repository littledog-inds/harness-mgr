import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createMcpServer, formatJsonRpcFrame, redactPayloadDeep } from '../../src/mcp-server.js';
import { DOCTOR_RULE_GUIDANCE, DOCTOR_SUBRULE_GUIDANCE } from '../../src/doctor-guidance.js';
import { fixtureDeps, measurePayloads } from '../../scripts/mcp-payload-sizes.mjs';
import { rmTemp } from '../helpers/rm-temp.js';

function fixture(t, overrides = {}) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'hm-diag-'));
  t.after(() => rmTemp(home));
  const server = createMcpServer({ session: null, homeDir: home, handlerDeps: fixtureDeps(home, overrides) });
  const request = (name, args = {}, meta = {}) => server.handleMessage({
    jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args, ...meta },
  });
  const call = async (name, args) => {
    const res = await request(name, args);
    assert.equal(res.result?.isError, false, res.error?.message || res.result?.content[0].text.slice(0, 180));
    assert.deepEqual(JSON.parse(res.result.content[0].text), res.result.structuredContent);
    return res.result.structuredContent;
  };
  return { home, request, call };
}

test('#1260: compact hm_status < 2 KiB, all nine wire budgets hold on deterministic fixture homes', async () => {
  const sizes = await measurePayloads();
  assert.equal(Object.keys(sizes).length, 9);
  assert.ok(sizes.hm_status < 2048);
  assert.deepEqual(await measurePayloads(), sizes);
  console.log('Fixture wire bytes', sizes);
});

test('#1260: compact filters skip scans, honor explicit flags and use cached versions before projection', async t => {
  const scans = [];
  const { request, call } = fixture(t, {
    scanner: { scanHostHarnesses: async opts => {
      scans.push(opts.onlyIds);
      return { harnesses: [{ id: 'claude', installed: true, cachedCheckedAt: 42, apiKey: 'hidden' }] };
    } },
    versions: { hydrateHarnessesFromVersionCache: rows => { scans.push('versions'); rows[0].updateStatus = 'outdated'; } },
    ecosystem: { scanEcosystemAsync: async () => { scans.push('eco'); return { skills: [{}] }; } },
  });
  const args = { harness: 'claude', fields: ['id'] };
  for (const fields of [[], ['apiKey'], ['__proto__'], ['updateAction'], [1], 'id']) {
    assert.equal((await request('hm_status', { fields })).error.code, -32602);
  }
  assert.equal((await call('hm_status', args)).cache.oldestCheckedAt, 42);
  assert.deepEqual(scans, [['claude']]);
  const res = await call('hm_status', { ...args, outdatedOnly: true, includeEcosystemSummary: true });
  assert.deepEqual(res.harnesses, [{ id: 'claude' }]);
  assert.equal(res.ecosystemSummary.skills, 1);
  assert.deepEqual(scans, [['claude'], ['claude'], 'eco', 'versions']);
});

test('#1260: status, catalog and Doctor filter before limits and count before projection', async t => {
  const { call, request } = fixture(t);
  const status = await call('hm_status', { installedOnly: true, outdatedOnly: true, fields: ['id'] });
  assert.deepEqual(status.harnesses.map(h => h.id), ['claude', 'cli-2', 'cli-4']);
  assert.equal(status.totalCount, 10);
  assert.equal(status.matchedCount, 3);
  const catalog = await call('hm_discover', { query: 'FIXTURE', notInstalledOnly: true, fields: ['name'], limit: 1 });
  assert.deepEqual(catalog.items, [{ name: 'Fixture 6' }]);
  assert.equal(catalog.matchedCount, 4);
  assert.equal(catalog.truncated, true);
  assert.equal((await request('hm_discover', { fields: ['install'] })).error.code, -32602);
  const options = { kind: 'hook-crlf', harness: 'claude', minSeverity: 'warn', fixTier: 'safe-auto', limit: 1 };
  assert.equal((await call('hm_doctor', options)).returnedCount, 1);
  for (const change of [{ kind: 'other' }, { harness: 'codex' }, { fixTier: 'manual-guided' }, { minSeverity: 'error' }]) {
    assert.equal((await call('hm_doctor', { ...options, ...change })).matchedCount, 0);
  }
  const summary = await call('hm_doctor', { summaryOnly: true });
  assert.equal(summary.matchedCount, 1);
  assert.deepEqual(summary.items, []);
  assert.ok(!('authPresence' in summary));
});

test('#1260: skills, registration names, broken and missing harnesses, and shared ecosystem limits', async t => {
  const entries = [{ name: 'Docs', harnessId: 'claude', broken: true }, { name: 'Docs', harnessId: 'cursor' }];
  const eco = {
    mcpServers: entries,
    mcpGroups: [{ canonicalName: 'docs', entries, harnesses: ['claude', 'cursor'], missingHarnesses: ['codex'], brokenCount: 1 }],
    skills: [{ id: 'd', scopes: ['Claude (~/.claude)'], duplicateStatus: 'identical' }, { id: 'o', scopes: ['cursor'], isOverride: true }],
  };
  const { call } = fixture(t, { ecosystem: { scanEcosystemAsync: async () => eco } });
  assert.equal((await call('hm_skills', { duplicatesOnly: true })).skills[0].id, 'd');
  assert.equal((await call('hm_skills', { overridesOnly: true })).skills[0].id, 'o');
  assert.equal((await call('hm_skills', { scope: 'cursor', duplicatesOnly: true })).matchedCount, 0);
  for (const grouped of [true, false]) {
    const opts = { name: 'DOC', grouped, brokenOnly: true };
    assert.equal((await call('hm_mcp_list', { ...opts, harness: 'cursor' })).matchedCount, 0);
    assert.equal((await call('hm_mcp_list', { ...opts, harness: 'claude' })).matchedCount, 1);
    assert.equal((await call('hm_mcp_list', { ...opts, missingOnly: true, harness: 'codex' })).matchedCount, 1);
    assert.equal((await call('hm_mcp_list', { ...opts, name: 'absent' })).matchedCount, 0);
  }
  const res = await call('hm_ecosystem', { limit: 1, harness: 'claude' });
  assert.deepEqual([res.totalCount, res.matchedCount, res.returnedCount, res.truncated], [5, 3, 1, true]);
  assert.deepEqual(res.mcpGroups, []);
  const summary = await call('hm_ecosystem', { summaryOnly: true, section: 'skills' });
  assert.equal(summary.summary.skills, 2);
  assert.ok(!('skills' in summary));
});

test('#1260: deterministic 256 KiB cap includes UTF-8, JSON quoting, both copies and v2 overhead', async t => {
  const skills = Array.from({ length: 150 }, (_, id) => ({ id, description: '中"'.repeat(300) }));
  const { request } = fixture(t, { ecosystem: { scanEcosystemAsync: async () => ({ skills }) } });
  const meta = { _meta: { 'io.modelcontextprotocol/protocolVersion': '2026-07-28', 'io.modelcontextprotocol/clientCapabilities': {} } };
  const read = () => request('hm_ecosystem', {}, meta);
  const first = await read();
  assert.deepEqual(first, await read());
  const data = first.result.structuredContent;
  assert.ok(Buffer.byteLength(formatJsonRpcFrame(first, 'content-length')) <= 256 * 1024);
  assert.equal(data.truncated, true);
  assert.equal(data.matchedCount, 150);
  assert.ok(data.returnedCount > 0 && data.returnedCount < 150);
  assert.deepEqual(data.skills, skills.slice(0, data.returnedCount));
  assert.deepEqual(JSON.parse(first.result.content[0].text), data);
});

test('#1260: plan cannot apply fixes and exposes only safe changes, even with an injected fix provider', async t => {
  let writes = 0;
  const { call, request } = fixture(t, { doctorFixers: {
    planDoctorFixes(_, opts) {
      assert.equal(opts.safeOnly, true);
      assert.equal(opts.dryRun, true);
      return { tier1: [{ kind: 'hook-crlf', status: 'planned', fixTier: 'safe-auto', crlfCount: 3, raw: 'private' }] };
    },
    applyDoctorFix() { writes++; },
  } });
  const preview = await call('hm_doctor_plan');
  assert.equal(preview.mode, 'dry-run');
  assert.match(preview.planned[0].diffText, /CRLF/);
  assert.ok(!JSON.stringify(preview).includes('private'));
  assert.equal(preview.backupId, null);
  assert.equal((await request('hm_doctor_plan', { dryRun: false })).error.code, -32602);
  assert.equal((await request('hm_doctor_fix')).error.code, -32010);
  assert.equal(writes, 0);
});

test('#1260: explain uses canonical guidance and refuses mismatched or inherited rules', async t => {
  const { request, call } = fixture(t);
  for (const [kind, guidance] of Object.entries(DOCTOR_RULE_GUIDANCE)) {
    const result = await call('hm_doctor_explain', { kind });
    assert.deepEqual(result.guidance, guidance);
    assert.ok(result.remediationSteps.length && result.verificationSteps.length && result.fixTier && result.severity);
  }
  const result = await call('hm_doctor_explain', { kind: 'config-syntax', subrule: 'jsonc' });
  assert.deepEqual(result.guidance, redactPayloadDeep(DOCTOR_SUBRULE_GUIDANCE['config-syntax:jsonc']));
  for (const kind of ['constructor', 'no-such-kind', 'auth-perms']) {
    assert.equal((await request('hm_doctor_explain', { kind, subrule: 'config-syntax:json' })).result.isError, true);
  }
});

test('#1260: static health reads JSON, JSONC, Codex TOML, disabled duplicates and stale Node/script paths', async t => {
  const { home, call } = fixture(t);
  fs.mkdirSync(path.join(home, '.cursor'));
  function put(file, body) {
    const dest = path.join(home, file);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, body, { mode: 0o600, flag: 'wx' });
  }
  const marker = 'fixture-private';
  const first = { command: 'missing-fixture-command', disabled: true, env: { FIELD: marker } };
  put('.claude.json', JSON.stringify({ mcpServers: { docs: first, other: { url: 'https://example.invalid/' + marker } } }));
  put('.claude/settings.json', JSON.stringify({ mcpServers: { docs: first } }));
  put('.codex/config.toml', '[mcp_servers.hm]\ncommand = ' + JSON.stringify(process.execPath) +
    '\nargs = [\n' + JSON.stringify(path.join(home, 'missing', 'hm.js')) + ', "mcp-server"]\n');
  put('.config/opencode/opencode.jsonc', '// local\n' + JSON.stringify({ mcp: { servers: {
    win: { command: ['C:\\missing-fixture\\node.exe', marker] },
    wsl: { command: ['\\\\wsl$\\fixture\\node.exe'] },
  } } }));
  const res = await call('hm_mcp_health');
  assert.ok(!JSON.stringify(res).includes(marker));
  assert.equal(res.registrations.filter(r => r.duplicate && r.disabled).length, 2);
  const find = name => res.registrations.find(r => r.name === name);
  assert.ok(find('hm').staleHm && find('hm').commandResolved);
  assert.ok(find('hm').missingHarnesses.includes('claude'));
  assert.ok(find('hm').missingHarnesses.includes('cursor'));
  assert.equal(find('hm').dialect, 'toml');
  assert.equal(find('win').dialect, 'jsonc');
  assert.equal(find('win').staleNode, true);
  assert.equal(find('wsl').status, 'unprobed');
});

test('#1260: project Doctor applies the same filters and bounds while keeping the full summary', async () => {
  const items = ['info', 'warn', 'error'].map(severity => ({ severity, kind: 'config-syntax', harness: 'codex' }));
  const server = createMcpServer({ session: null, handlerDeps: {
    ...fixtureDeps(process.cwd()), runProjectDoctorAudit: async () => ({ items, exitCode: 1, summary: { total: 3 } }),
  } });
  const args = { project: true, minSeverity: 'warn', harness: 'codex', fixTier: 'manual-guided', limit: 1 };
  const res = await server.handleMessage({ jsonrpc: '2.0', id: 1, method: 'tools/call',
    params: { name: 'hm_doctor', arguments: args } });
  const data = res.result.structuredContent;
  assert.equal(data.summary.total, 3);
  assert.equal(data.matchedCount, 2);
  assert.deepEqual(data.items, [items[1]]);
  assert.equal(data.truncated, true);
});

test('#1260: compact responses retain required schema keys when auxiliary records alone exceed the cap', async t => {
  const large = Array.from({ length: 1000 }, () => ({ name: 'a'.repeat(200) }));
  const { call } = fixture(t, { utilities: { getInstalledUtilitiesAsync: async () => large, checkUtilityLatestVersions() {} } });
  const status = await call('hm_status');
  assert.equal(status.byteLimitReached, true);
  assert.deepEqual(status.utilities, []);
  assert.equal(status.returnedCount, 10);
  assert.ok(Buffer.byteLength(JSON.stringify(status)) < 128 * 1024);
});

test('#1260: skill drift plan shows a redacted diff and never applies the proposed link', async t => {
  let applied = false;
  const item = { kind: 'skill-override', key: 'skill-override:sample' };
  const { home, call } = fixture(t, {
    doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items: [item] }) },
    doctorFixers: {
      planDoctorFix: () => ({ ...item, status: 'planned', targets: [{ olderVersion: true }],
        diffText: '- ' + home + '/old\n+ ' + home + '/new' }),
      applyDoctorFix() { applied = true; },
    },
  });
  const plan = await call('hm_doctor_plan', { kind: item.kind });
  assert.equal(plan.summary.planned, 1);
  assert.ok(!plan.planned[0].diffText.includes(home));
  assert.match(plan.planned[0].diffText, /old/);
  assert.equal(applied, false);
});

test('#1260: multi-harness budget findings survive host projection', async t => {
  const items = [{ kind: 'skill-budget', harness: null, harnessIds: ['codex', 'claude'] }];
  const { call } = fixture(t, { doctorWorker: { runDoctorDiagnosticsAsync: async () => ({ items }) } });
  for (const harness of ['claude', 'codex', 'cursor']) {
    assert.equal((await call('hm_doctor', { harness })).matchedCount, harness === 'cursor' ? 0 : 1);
  }
});

test('#1260: size, syntax and containment guidance reflect the subrule and scope', async t => {
  const { call } = fixture(t);
  const rule = subrule => call('hm_doctor_explain', { kind: 'config-syntax', subrule });
  const skipped = await rule('skipped');
  assert.match(skipped.remediationSteps.join(' '), /size limit/);
  assert.equal(skipped.severity, 'varies');
  assert.equal((await call('hm_doctor_explain', { kind: 'mcp-broken' })).severity, 'varies');
  assert.match((await rule('escape')).remediationSteps[0], /Do not open/);
  assert.match((await rule('unreadable')).remediationSteps[0], /permissions/);
  assert.match((await rule('toml-win-backslash')).remediationSteps[1], /backslashes/);
});

test('#1260: oversized RPC IDs fail before any scan', async () => {
  let ran = false;
  const server = createMcpServer({ session: null, toolHandlers: { hm_status: async () => { ran = true; } } });
  const result = await server.handleMessage({ jsonrpc: '2.0', id: '中'.repeat(99000), method: 'tools/call', params: { name: 'hm_status' } });
  assert.equal(result.id, null);
  assert.equal(result.error.code, -32600);
  assert.equal(ran, false);
});

test('#1260: health checks Claude project settings and Hermes inline and block argument lists', async t => {
  const { home, call } = fixture(t);
  const hermes = process.platform === 'win32' ? path.join(home, 'AppData', 'Local', 'hermes') : path.join(home, '.hermes');
  fs.mkdirSync(hermes, { recursive: true });
  const node = JSON.stringify(process.execPath);
  const file = JSON.stringify(path.join(home, 'missing', 'hm.js'));
  const yaml = ['mcp_servers:', '  inline:', '    command: ' + node, '    args: [' + file + ', mcp-server]',
    '  block:', '    command: ' + node, '    args:', '      - ' + file, '      - mcp-server'];
  fs.writeFileSync(path.join(hermes, 'config.yaml'), yaml.join('\n'), { mode: 0o600, flag: 'wx' });
  const project = { mcpServers: { active: { command: 'missing-fixture' }, off: { command: 'not-called' } },
    disabledMcpjsonServers: ['off'] };
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [home]: project } }), { mode: 0o600, flag: 'wx' });
  const { registrations } = await call('hm_mcp_health');
  assert.equal(registrations.filter(r => r.staleHm && r.dialect === 'yaml').length, 2);
  assert.equal(registrations.find(r => r.name === 'active').status, 'broken');
  assert.equal(registrations.find(r => r.name === 'off').disabled, true);
  assert.ok(!JSON.stringify(registrations).includes(home));
});

test('#1260: inherited and registration PATH entries never probe UNC or WSL shares', async t => {
  const { auditMcpRegistrations } = await import('../../src/mcp-registration-health.js');
  const { home } = fixture(t);
  const remote = ['//example.invalid/share', '\\\\wsl$\\fixture\\bin'].join(path.delimiter);
  const servers = { inherited: { command: 'node' }, custom: { command: 'node', env: { PATH: remote } } };
  fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ mcpServers: servers }), { mode: 0o600, flag: 'wx' });
  const probes = [];
  for (const method of ['lstatSync', 'statSync', 'accessSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (name, ...args) => {
      if (String(name).includes('example.invalid') || String(name).includes('wsl$')) {
        probes.push(name);
        throw new Error('Unexpected share access');
      }
      return original(name, ...args);
    });
  }
  const res = auditMcpRegistrations({ home, env: { PATH: remote + path.delimiter + path.dirname(process.execPath) } });
  assert.deepEqual(probes, []);
  assert.equal(res.registrations[0].commandResolved, true);
  assert.equal(res.registrations[1].commandResolved, false);
});

test('#1260: WSL normalization and explicit or project paths cannot probe a linked share', async t => {
  const { localResolver } = await import('../../src/mcp-registration-health.js');
  const { home } = fixture(t);
  const remote = ['"//example.invalid/share"', '\\\\wsl$\\fixture\\bin'].join(path.delimiter);
  const link = path.join(home, 'fixture-link');
  const probes = [];
  const lstat = fs.lstatSync;
  const readlink = fs.readlinkSync;
  // Windows resolves the project directory with realpathSync.native, which can
  // change case or expand a short name before the relative command is joined.
  const physical = path.join(fs.realpathSync.native(home), 'fixture-link');
  const isLink = file => file === link || file === physical;
  let linkReads = 0;
  t.mock.method(fs, 'lstatSync', (file, ...args) => {
    if (isLink(file)) return { isSymbolicLink: () => true };
    if (String(file).includes('example.invalid') || String(file).includes('wsl$')) probes.push(file);
    return lstat(file, ...args);
  });
  t.mock.method(fs, 'readlinkSync', (file, ...args) => {
    if (!isLink(file)) return readlink(file, ...args);
    linkReads++;
    return '//example.invalid/share';
  });
  t.mock.method(fs, 'statSync', file => { probes.push(file); throw new Error('Unexpected stat'); });
  const resolve = localResolver(remote, home, undefined, true);
  assert.equal(resolve('node', null), false);
  assert.equal(resolve(path.join(link, 'node'), null), null);
  assert.equal(linkReads, 1);
  assert.equal(resolve('./fixture-link/node', home), null);
  assert.equal(linkReads, 2);
  assert.deepEqual(probes, []);
});

test('#1260: POSIX checks each directory before a parent component in command and script paths',
  { skip: process.platform === 'win32' }, async t => {
    const { localResolver } = await import('../../src/mcp-registration-health.js');
    const { home, call } = fixture(t);
    const bin = path.dirname(process.execPath);
    const exe = path.basename(process.execPath);
    const resolve = localResolver(bin + '/missing-hm-1260/..', home);
    assert.equal(resolve('./missing-hm-1260/../' + exe, bin), false);
    assert.equal(resolve(exe, null), false);
    const invalid = bin + '/missing-hm-1260/..';
    assert.equal(localResolver(invalid, home, undefined, true)(exe, null), false);
    const search = [invalid, bin].join(path.delimiter);
    assert.equal(localResolver(search, home)(exe, null), true);
    assert.equal(localResolver(search, home, undefined, true)(exe, null), true);
    assert.equal(resolve('./' + exe, bin), true);
    fs.writeFileSync(path.join(home, 'hm.js'), '', { mode: 0o600, flag: 'wx' });
    const mcpServers = { hm: { command: process.execPath, args: ['./missing/../hm.js'] } };
    fs.writeFileSync(path.join(home, '.claude.json'), JSON.stringify({ projects: { [home]: { mcpServers } } }),
      { mode: 0o600, flag: 'wx' });
    assert.equal((await call('hm_mcp_health')).registrations[0].staleHm, true);
  });
