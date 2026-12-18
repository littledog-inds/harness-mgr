// Offline regression coverage for both global registration and project sync.
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { matchesHarnessEntryPath } from '../../src/backup-refs.js';
import { checkEcosystemHealth } from '../../src/doctor/ecosystem-health.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { createBackupSnapshot } from '../../src/backup.js';
import { PORTABLE_FILE_SPECS } from '../../src/backup-portable-specs.js';
import { collectRepoMcpServers } from '../../src/project-audit.js';
import { collectManifestMcpCandidates } from '../../src/project-manifest.js';
import { applyMcpWindowsFix, planMcpWindowsFix, rewriteBareWinMcpInJsonText } from '../../src/doctor/fixers/mcp-windows.js';
import { planUninstall } from '../../src/uninstall.js';
import { collectWindowsMcpIssues } from '../../src/doctor/mcp.js';
import { scanConfigSecrets } from '../../src/doctor/secrets.js';
import { validateConfigSyntax } from '../../src/doctor/syntax.js';
import { resolveOpenCodeMcpConfig } from '../../src/ecosystem/mcp-paths.js';
import { parseJsoncSafe } from '../../src/jsonc.js';
import {
  applyMcpInstallPlan, applyMcpUninstallPlan, detectMcpInstallHarnesses, parseMcpHarnessList,
  planMcpInstall, planMcpUninstall, publicPlan,
} from '../../src/mcp-install.js';
import { probeMcpServersLive } from '../../src/probes/index.js';
import { collectLiveMcpTargets } from '../../src/probes/mcp-targets.js';
import { isAllowedCompareApplyPath } from '../../src/remote/compare-bridge.js';
import { getBaselineEntry, loadSyncBaselines } from '../../src/sync/drift-store.js';
import { missingMcpSyncSpec, readProjectMcpSource, syncMcpConfigs } from '../../src/sync/mcp-sync.js';
import { rmTemp } from '../helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const entry = JSON.parse(fs.readFileSync(new URL('../../catalog/registry.json', import.meta.url))).mcps.find((m) => m.id === 'mcp-github');
const read = (file) => fs.readFileSync(file, 'utf8');
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

function sandbox(t) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm 1257-')));
  t.after(() => rmTemp(homeDir));
  const configDir = path.join(homeDir, 'hm');
  const xdg = path.join(homeDir, 'custom xdg');
  const env = {
    HOME: homeDir, USERPROFILE: homeDir, HM_CONFIG_DIR: configDir, HM_OFFLINE: '1',
    APPDATA: path.join(homeDir, 'roaming'), LOCALAPPDATA: path.join(homeDir, 'local'),
    XDG_CONFIG_HOME: xdg, CODEX_HOME: path.join(homeDir, '.codex'),
  };
  const opts = { homeDir, env, configDir, cwd: null, platform: 'linux' };
  const inventory = () => {
    const res = spawnSync(process.execPath, [bin, 'mcp', '--json'], {
      env: { ...process.env, ...env }, cwd: homeDir, encoding: 'utf8', shell: false,
    });
    assert.equal(res.status, 0, res.stderr);
    return { rows: JSON.parse(res.stdout), warning: res.stderr };
  };
  return { homeDir, opts, inventory, json: path.join(xdg, 'opencode', 'opencode.json') };
}

test('#1257 both agy paths reach inventory, probes, doctor, secret audit, snapshots and WSL specs', (t) => {
  const { homeDir, opts, inventory } = sandbox(t);
  const marker = ['sk', 'proj', 'fixture'.repeat(4)].join('-');
  const paths = ['config', 'antigravity'].map((dir) => {
    const rel = `.gemini/${dir}/mcp_config.json`;
    const file = path.join(homeDir, rel);
    put(file, JSON.stringify({ mcpServers: { [dir]: { command: 'cmd.exe', args: ['C:/'] } }, apiKey: marker }));
    assert.ok(isAllowedCompareApplyPath('configs', '~/' + rel));
    assert.equal(PORTABLE_FILE_SPECS.find((spec) => spec.wslRel === rel)?.resolveHostPath(opts), file);
    return file;
  });
  const { rows } = inventory();
  assert.deepEqual(rows.filter((r) => r.harnessId === 'agy').map((r) => r.name).sort(), ['antigravity', 'config']);
  assert.ok(!JSON.stringify(rows).includes(marker));
  const probes = collectLiveMcpTargets(opts);
  const win = collectWindowsMcpIssues({}, { ...opts, platform: 'win32' });
  const secrets = scanConfigSecrets(opts);
  assert.ok(!JSON.stringify(secrets).includes(marker));
  const snap = createBackupSnapshot({ ...opts, trigger: 'manual' });
  assert.equal(snap.ok, true, snap.error);
  for (const file of paths) {
    assert.ok(probes.some((r) => r.harnessId === 'agy' && r.configPath === file));
    assert.ok(win.issues.some((r) => r.configPath === file && r.issueKind === 'msys-pathconv'));
    assert.ok(secrets.configSecrets.some((r) => r.filePath === file && r.harness === 'agy'));
    assert.ok(snap.snapshot.entries.some((r) => r.path === file));
    put(file, '{');
  }
  for (const platform of ['win32', 'darwin', 'linux']) {
    const syntax = validateConfigSyntax({ ...opts, platform });
    for (const file of paths) assert.ok(syntax.some((r) => r.filePath === file && !r.valid && r.harness === 'agy'));
  }
});

test('#1257 agy targets the CLI file only, including with a legacy installation', async (t) => {
  const { homeDir, opts, inventory } = sandbox(t);
  const settings = path.join(homeDir, '.gemini', 'settings.json');
  const legacy = path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json');
  const current = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  put(settings, '{}');
  const detected = () => detectMcpInstallHarnesses(opts).find((h) => h.id === 'agy');
  assert.equal(detected().detected, false);
  put(legacy, '{}');
  assert.equal(detected().detected, true);
  assert.deepEqual(parseMcpHarnessList('agy,Antigravity'), { ids: ['agy'], unknown: [] });
  const plan = planMcpInstall(entry, { ...opts, harnessIds: ['agy'] });
  assert.equal(plan.targets[0].path, '~/.gemini/config/mcp_config.json');
  const result = await applyMcpInstallPlan(plan, { ...opts, snapshot: async () => null });
  assert.equal(result.targets[0].status, 'added');
  assert.ok(JSON.parse(read(current)).mcpServers.github);
  assert.ok(inventory().rows.some((r) => r.harnessId === 'agy' && r.name === 'github'));
  assert.equal(read(settings), '{}');
  assert.equal(read(legacy), '{}');
  if (process.platform !== 'win32') assert.equal(fs.statSync(current).mode & 0o777, 0o600);
});

for (const version of [1, 2]) {
  for (const ext of ['json', 'jsonc']) {
    test(`#1257 OpenCode v${version} .${ext} edits the active XDG file and preserves comments`, async (t) => {
      const { json, opts, inventory } = sandbox(t);
      const file = ext === 'jsonc' ? json + 'c' : json;
      const servers = '{ /* keep , */ "other":{"type":"local","command":["node"],"timeout":2e+3}, }';
      const mcp = version === 2 ? '{"servers":' + servers + ',"options":{}}' : servers;
      put(file, '\uFEFF{\r\n // settings\r\n "number":9007199254740993, "mcp":' + mcp + ',\r\n}');
      const config = { ...opts, harnessIds: ['opencode'] };
      const snapshot = async (paths) => { assert.deepEqual(paths, [file]); return 'backup'; };
      const plan = planMcpInstall(entry, config);
      assert.equal(plan.targets[0].path, '$XDG_CONFIG_HOME/opencode/opencode.' + ext);
      assert.ok(!JSON.stringify(publicPlan(plan)).includes(opts.homeDir));
      assert.equal((await applyMcpInstallPlan(plan, { ...opts, snapshot })).targets[0].status, 'added');
      const map = () => version === 2 ? parseJsoncSafe(read(file)).mcp.servers : parseJsoncSafe(read(file)).mcp;
      const server = map().github;
      assert.equal(server.type, 'local');
      assert.ok(Array.isArray(server.command));
      assert.equal(server.enabled, version === 1 ? true : undefined);
      assert.equal(server.disabled, version === 2 ? false : undefined);
      assert.equal(planMcpInstall(entry, config).targets[0].status, 'unchanged');
      assert.deepEqual(inventory().rows.map((r) => r.name).sort(), ['github', 'other']);
      assert.deepEqual(collectLiveMcpTargets(opts).map((r) => r.name).sort(), ['github', 'other']);
      const removal = planMcpUninstall(entry, config);
      assert.equal((await applyMcpUninstallPlan(removal, { ...opts, snapshot })).targets[0].status, 'removed');
      assert.deepEqual(Object.keys(map()), ['other']);
      assert.ok(read(file).startsWith('\uFEFF{\r\n // settings\r\n "number":9007199254740993'));
      assert.ok(read(file).includes('/* keep , */ "other":{"type":"local","command":["node"],"timeout":2e+3},'));
      if (ext === 'jsonc') assert.equal(fs.existsSync(json), false);
    });
  }
}

test('#1257 dual files warn and target JSONC, and a new sibling invalidates a pending write', async (t) => {
  const { json, opts, inventory } = sandbox(t);
  const config = { ...opts, harnessIds: ['opencode'] };
  const original = '{"mcp":{"servers":{"command":["v1"]}}}';
  put(json, original);
  const stale = planMcpInstall(entry, config);
  const result = await applyMcpInstallPlan(stale, { ...opts, snapshot: async () => {
    put(json + 'c', '{"mcp":{"servers":{}}}');
    return 'backup';
  } });
  assert.equal(result.ok, false);
  const plan = planMcpInstall(entry, config);
  assert.match(plan.targets[0].reason, /Both opencode.json and opencode.jsonc/);
  assert.equal(plan.targets[0].absPath, json + 'c');
  assert.equal((await applyMcpInstallPlan(plan, { ...opts, snapshot: async () => 'backup' })).ok, true);
  const { rows, warning } = inventory();
  assert.match(warning, /Both opencode.json and opencode.jsonc/);
  assert.deepEqual(rows.map((r) => r.name).sort(), ['github', 'servers']);
  assert.equal(read(json), original);
});

test('#1257 duplicate keys and malformed v2 maps fail closed without a sibling write', (t) => {
  const { json, opts } = sandbox(t);
  for (const text of ['{"mcp":{"servers":[]}}', '{"mcp":null}', '{"mcp":{"servers":{},"servers":{}}}', '{"mcp":{', '{"mcp":{"servers":null}}']) {
    put(json + 'c', text);
    const plan = planMcpInstall(entry, { ...opts, harnessIds: ['opencode'], force: true });
    assert.equal(plan.targets[0].status, 'error', text);
    assert.equal(fs.existsSync(json), false);
  }
});

test('#1257 project sync and doctor insert into v2 JSONC, preserve options, pull edits and remove stale servers', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const projectRoot = path.join(homeDir, 'project');
  const file = path.join(projectRoot, 'opencode.jsonc');
  const source = path.join(projectRoot, 'hm.mcp.json');
  const servers = { one: { command: 'node', args: ['run'], cwd: 'work', env: { MODE: '${MODE}' } }, two: { command: 'node', disabled: true } };
  put(source, JSON.stringify({ servers }));
  put(file, '// project\n{"mcp":{"settings":{}, "servers":{/* map */}}}');
  const spec = missingMcpSyncSpec(projectRoot, { name: 'one', harnesses: ['opencode'], scope: 'project' }, readProjectMcpSource(projectRoot));
  assert.equal(spec.path, file);
  const transformed = spec.transform(read(file));
  const preview = parseJsoncSafe(spec.previewText(transformed)).mcp.servers.one;
  assert.equal(preview.cwd, 'work');
  assert.equal(preview.disabled, false);
  assert.deepEqual(preview.command, parseJsoncSafe(transformed).mcp.servers.one.command);
  put(file, '// project\n{"mcp":{"settings":{}, "servers":{/* map */"one":{"command":["old",/* arg */"arg","stale"],"protocol":"auto","pool":2,"timeout":2e3,},}}}');
  const sync = (extra) => syncMcpConfigs({ projectRoot, configDir: opts.configDir, targets: ['opencode'], ...extra });
  const first = await sync({ onDrift: 'overwrite' });
  assert.equal(first.ok, true, first.error);
  assert.equal(first.operations[0].relPath, 'opencode.jsonc');
  assert.equal(fs.existsSync(path.join(projectRoot, 'opencode.json')), false);
  const parsed = parseJsoncSafe(read(file));
  assert.deepEqual(parsed.mcp.settings, {});
  assert.deepEqual(parsed.mcp.servers.one, {
    type: 'local', command: ['node', 'run'], disabled: false, protocol: 'auto', pool: 2, timeout: 2000,
    cwd: 'work', environment: { MODE: '{env:MODE}' },
  });
  assert.equal(parsed.mcp.servers.two.disabled, true);
  assert.ok(read(file).includes('/* arg */'));
  assert.ok(read(file).includes('"timeout":2e3'));
  put(file, read(file).replace('"work"', '"moved"'));
  const pull = await sync({ onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.equal(JSON.parse(read(source)).servers.one.cwd, 'moved');
  put(source, '{"servers":{}}');
  const removed = await sync();
  assert.equal(removed.ok, true, removed.error);
  assert.deepEqual(parseJsoncSafe(read(file)).mcp.servers, {});
  assert.ok(read(file).includes('/* map */'));
  assert.ok(read(file).startsWith('// project'));
});

test('#1257 OpenCode v2 as a canonical source preserves JSONC through a pull', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const file = path.join(homeDir, 'opencode.jsonc');
  const target = path.join(homeDir, '.cursor', 'mcp.json');
  put(file, '{"mcp":{/* settings */ "servers":{"foo":{"type":"local","command":["node"],"cwd":"old"}}}}');
  const sync = (extra) => syncMcpConfigs({
    projectRoot: homeDir, sourcePath: 'opencode.jsonc', configDir: opts.configDir, targets: ['cursor'], ...extra,
  });
  const first = await sync();
  assert.equal(first.ok, true, first.error);
  put(target, read(target).replace('"old"', '"new"'));
  const pull = await sync({ onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.equal(parseJsoncSafe(read(file)).mcp.servers.foo.cwd, 'new');
  assert.ok(read(file).includes('/* settings */'));
});

test('#1257 sync warns about both files and redacts nested environment values in a dry run', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const marker = 'private-fixture-value';
  put(path.join(homeDir, 'hm.mcp.json'), '{"servers":{"foo":{"command":"node"}}}');
  put(path.join(homeDir, 'opencode.json'), '{}');
  put(path.join(homeDir, 'opencode.jsonc'), JSON.stringify({
    mcp: { servers: { foo: { command: ['node'], environment: { PASSWORD: marker } } } },
  }));
  const plan = await syncMcpConfigs({ projectRoot: homeDir, configDir: opts.configDir, targets: ['opencode'], dryRun: true });
  assert.ok(plan.warnings.some((message) => message.includes('Both opencode.json and opencode.jsonc')));
  assert.equal(plan.operations[0].relPath, 'opencode.jsonc');
  assert.ok(!JSON.stringify(plan).includes(marker));
  assert.ok(JSON.stringify(plan.operations[0].diff).includes('REDACTED'));
});

test('#1257 Windows doctor targets nested servers and skips disabled entries', (t) => {
  const { json, opts } = sandbox(t);
  const text = '{"mcp":{"servers":{"on":{"command":["npx", /* arg */ "tool"]},"off":{"command":["npx"],"disabled":true}}}}';
  put(json + 'c', text);
  const win = collectWindowsMcpIssues({}, { ...opts, platform: 'win32', pathEnv: opts.homeDir });
  assert.deepEqual(win.issues.map((issue) => issue.name), ['on']);
  const fix = rewriteBareWinMcpInJsonText(text, { platform: 'win32', pathEnv: opts.homeDir });
  assert.deepEqual(fix.updatedServers, ['on']);
  assert.ok(fix.text.includes('/* arg */'));
});

test('#1257 retain packages still registered in legacy agy or a second OpenCode file', async (t) => {
  const { homeDir } = sandbox(t);
  const github = { ...entry, discoverKind: 'mcp' };
  put(path.join(homeDir, '.gemini', 'antigravity', 'mcp_config.json'), '{"mcpServers":{"github":{"command":"node"}}}');
  const legacy = await planUninstall(github, { homeDir });
  assert.equal(legacy.package.status, 'kept');
  assert.match(legacy.package.reason, /agy/);
  const file = path.join(homeDir, '.config', 'opencode', 'opencode.json');
  put(file, '{"mcp":{"github":{"command":["node"]}}}');
  put(file + 'c', '{"mcp":{"servers":{"github":{"command":["node"]}}}}');
  const plan = await planUninstall(github, { homeDir });
  assert.equal(plan.package.status, 'kept');
  assert.equal(plan.mcp.targets.find((t) => t.id === 'opencode').status, 'error');
  assert.match(plan.package.reason, /opencode/);
});

test('#1257 an escaping symlink or junction cannot redirect writes to either new path', (t) => {
  const { homeDir, opts, json } = sandbox(t);
  const outside = sandbox(t).homeDir;
  for (const dir of [path.join(homeDir, '.gemini', 'config'), path.dirname(json)]) {
    fs.mkdirSync(path.dirname(dir), { recursive: true });
    fs.symlinkSync(outside, dir, process.platform === 'win32' ? 'junction' : 'dir');
  }
  put(path.join(outside, 'opencode.jsonc'), '{}');
  const plan = planMcpInstall(entry, { ...opts, harnessIds: ['agy', 'opencode'] });
  assert.deepEqual(plan.targets.map((row) => row.status), ['error', 'error']);
  assert.ok(!JSON.stringify(publicPlan(plan)).includes(outside));
});

test('#1257 live probes honor JSONC overrides and Windows doctor never edits the shadowed file', (t) => {
  const { json, opts, inventory } = sandbox(t);
  put(json, '{"mcp":{"servers":{"both":{"command":["npx","old"]},"extra":{"command":["node"]}}}}');
  put(json + 'c', '{"mcp":{"servers":{"both":{"disabled":true}}}}');
  const ecosystem = { mcpServers: inventory().rows };
  assert.equal(ecosystem.mcpServers.length, 3);
  for (const hints of [undefined, ecosystem]) {
    const rows = collectLiveMcpTargets({ ...opts, ecosystem: hints });
    assert.deepEqual(rows.filter((r) => r.name === 'both').map((r) => r.disabled), [true]);
    assert.ok(rows.some((r) => r.name === 'extra' && r.enabled));
    const win = collectWindowsMcpIssues(hints, { ...opts, platform: 'win32', pathEnv: opts.homeDir });
    assert.deepEqual(win.issues, []);
  }
  put(json + 'c', '{');
  assert.ok(!collectLiveMcpTargets(opts).some((r) => r.enabled && r.configPath === json));
});

test('#1257 default-home probes use ambient XDG while an explicit home remains isolated', (t) => {
  const { homeDir, json, opts } = sandbox(t);
  put(json + 'c', '{"mcp":{"servers":{"ambient":{"command":["node"],"disabled":true}}}}');
  put(path.join(homeDir, '.config', 'opencode', 'opencode.json'), '{"mcp":{"ambient":{"command":["node"]}}}');
  const script = `import { collectLiveMcpTargets } from ${JSON.stringify(new URL('../../src/probes/mcp-targets.js', import.meta.url).href)};
    const names = opts => collectLiveMcpTargets({ cwd: null, ...opts }).map(r => r.disabled);
    import { probeMcpServersLive } from ${JSON.stringify(new URL('../../src/probes/index.js', import.meta.url).href)};
    const stale = { harnessId: 'opencode', name: 'ambient', configPath: process.env.HOME + '/.config/opencode/opencode.json' };
    let started = false;
    const live = await probeMcpServersLive({ cwd: null, ecosystem: { mcpServers: [stale] },
      spawnFn() { started = true; throw new Error('unexpected spawn'); } });
    console.log(JSON.stringify([names({}), names({ homeDir: process.env.HOME }), live.servers.map(s => s.skippedReason), started]));`;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
    cwd: homeDir, env: { ...process.env, ...opts.env }, shell: false, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
  assert.deepEqual(JSON.parse(result.stdout), [[true], [false], ['disabled'], false]);
});

test('#1257 reject duplicate source keys before sync can remove any managed servers', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const file = path.join(homeDir, 'opencode.jsonc');
  const target = path.join(homeDir, '.cursor', 'mcp.json');
  const sync = () => syncMcpConfigs({
    projectRoot: homeDir, sourcePath: 'opencode.jsonc', configDir: opts.configDir, targets: ['cursor'],
  });
  put(file, '{"mcp":{"servers":{"demo":{"command":["node"]}}}}');
  assert.equal((await sync()).ok, true);
  const before = read(target);
  for (const text of [
    '{"mcp":{"servers":{"demo":{"command":["node"]}},"servers":{}}}',
    '{"mcp":{"servers":{"demo":{"command":["npx"]},"demo":{"command":["npx"]}}}}',
    '{"mcp":{"servers":{"demo":{"command":["npx"]}}},"mcp":{}}',
  ]) {
    put(file, text);
    assert.equal((await sync()).code, 'INVALID_SOURCE');
    assert.equal(read(target), before);
    const fix = rewriteBareWinMcpInJsonText(text, { serverName: 'demo', runner: 'npx' });
    assert.equal(fix.changed, false);
    assert.match(fix.error, /duplicate/i);
  }
});

test('#1257 keep a state-only v1 entry named servers and replace the first field at the same offset', (t) => {
  const { json, opts } = sandbox(t);
  put(json + 'c', '{"mcp":{"servers":{"enabled":false},"github":{"url":"https://example.invalid",/* keep */"type":"remote"}}}');
  const plan = planMcpInstall(entry, { ...opts, harnessIds: ['opencode'], force: true });
  assert.equal(plan.targets[0].status, 'replace');
  const text = plan.targets[0].content;
  assert.ok(text.includes('/* keep */'));
  const { mcp } = parseJsoncSafe(text);
  assert.deepEqual(mcp.servers, { enabled: false });
  assert.equal(mcp.github.type, 'local');
  assert.ok(Array.isArray(mcp.github.command));
  assert.equal(mcp.github.url, undefined);
});

test('#1257 never probe leaves under an OpenCode directory linked to a WSL share', (t) => {
  const { json } = sandbox(t);
  const dir = path.dirname(json);
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const lstat = fs.lstatSync;
  const leaves = [];
  t.mock.method(fs, 'lstatSync', (file, options) => {
    if (file === dir) return { isSymbolicLink: () => true };
    if (file === json || file === json + 'c') leaves.push(file);
    return lstat(file, options);
  });
  const readlink = fs.readlinkSync;
  t.mock.method(fs, 'readlinkSync', (file, options) => file === dir ? '//wsl.localhost/example/config' : readlink(file, options));
  assert.deepEqual(resolveOpenCodeMcpConfig(dir).files, []);
  assert.deepEqual(leaves, []);
});

test('#1257 install checks lower registrations and aliases, uninstall cannot expose a disabled override', async (t) => {
  const { json, opts } = sandbox(t);
  const config = { ...opts, harnessIds: ['opencode'] };
  const jsonc = json + 'c';
  put(json, '{"mcp":{"servers":{"github":{"command":["old"],"disabled":true}}}}');
  put(jsonc, '{"mcp":{"servers":{}}}');
  assert.equal(planMcpInstall(entry, config).targets[0].status, 'conflict');
  assert.equal(planMcpInstall({ ...entry, mcpNames: ['github'], mcpConfig: { ...entry.mcpConfig, serverName: 'other' } }, config).targets[0].status, 'present');
  const forced = planMcpInstall(entry, { ...config, force: true });
  assert.equal(forced.targets[0].status, 'replace');
  const res = await applyMcpInstallPlan(forced, { ...opts, snapshot: async () => {
    put(json, '{"mcp":{"servers":{"github":{"command":["new"]}}}}');
    return 'backup';
  } });
  assert.equal(res.ok, false);
  assert.equal(read(jsonc), '{"mcp":{"servers":{}}}');
  const disabled = '{"mcp":{"servers":{"github":{"disabled":true}}}}';
  put(jsonc, disabled);
  const removal = planMcpUninstall(entry, config);
  assert.equal(removal.targets[0].status, 'error');
  assert.match(removal.targets[0].reason, /opencode.json/);
  assert.equal(read(jsonc), disabled);
  assert.deepEqual(collectLiveMcpTargets(opts).map((r) => r.disabled), [true]);
});

for (const prior of ['json', 'jsonc']) {
  test(`#1257 project sync refuses to leave or reactivate a registration managed in .${prior}`, async (t) => {
    const { homeDir, opts } = sandbox(t);
    const source = path.join(homeDir, 'hm.mcp.json');
    const json = path.join(homeDir, 'opencode.json');
    const sync = () => syncMcpConfigs({ projectRoot: homeDir, configDir: opts.configDir, targets: ['opencode'], onDrift: 'overwrite' });
    if (prior === 'jsonc') put(json + 'c', '{"mcp":{"servers":{}}}');
    put(source, JSON.stringify({ servers: { one: { command: 'node', disabled: prior === 'jsonc' } } }));
    const first = await sync();
    assert.equal(first.ok, true, first.error);
    if (prior === 'json') put(json + 'c', '{"mcp":{"servers":{}}}');
    else put(json, '{"mcp":{"one":{"command":["node"]}}}');
    const before = [read(json), read(json + 'c')];
    put(source, '{"servers":{}}');
    const result = await sync();
    assert.equal(result.code, 'AMBIGUOUS_OPENCODE');
    assert.equal(result.ok, false);
    assert.deepEqual([read(json), read(json + 'c')], before);
  });
}

test('#1257 inventory-only probes consult a disabled JSONC override without starting sibling commands', async (t) => {
  const { json } = sandbox(t);
  put(json, '{"mcp":{"servers":{"one":{"command":["node"]}}}}');
  put(json + 'c', '{"mcp":{"servers":{"one":{"disabled":true},"unrequested":{"command":["node"]}}}}');
  const calls = [];
  const live = await probeMcpServersLive({
    homeDir: null, cwd: null, env: {}, offline: false,
    ecosystem: { mcpServers: [{ name: 'one', harnessId: 'opencode', configPath: json }] },
    spawnFn(cmd) { calls.push(cmd); throw new Error('unexpected spawn'); },
  });
  assert.deepEqual(calls, []);
  assert.equal(live.servers.length, 0);
});

for (const ext of ['json', 'jsonc']) {
  test(`#1257 a rename from .${ext} preserves managed removals without taking ownership of local servers`, async (t) => {
    const { homeDir, opts } = sandbox(t);
    const original = path.join(homeDir, 'opencode.' + ext);
    const renamed = path.join(homeDir, ext === 'json' ? 'opencode.jsonc' : 'opencode.json');
    const source = path.join(homeDir, 'hm.mcp.json');
    const sync = (extra) => syncMcpConfigs({ projectRoot: homeDir, configDir: opts.configDir, targets: ['opencode'], ...extra });
    put(original, '{"mcp":{"servers":{"local":{"type":"local","command":["keep"]}}}}');
    put(source, '{"servers":{"one":{"command":"node"}}}');
    assert.equal((await sync({ onDrift: 'overwrite' })).ok, true);
    const managed = read(original);
    fs.renameSync(original, renamed);
    put(source, '{"servers":{}}');
    put(renamed, managed + '\n');
    assert.equal((await sync()).code, 'AMBIGUOUS_OPENCODE');
    assert.equal(read(renamed), managed + '\n');
    put(renamed, managed);
    const res = await sync();
    assert.equal(res.ok, true, res.error);
    assert.deepEqual(Object.keys(parseJsoncSafe(read(renamed)).mcp.servers), ['local']);
    assert.equal(fs.existsSync(original), false);
  });
}

test('#1257 Codex pull cannot reveal an enabled JSON registration under a disabled JSONC source', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const source = path.join(homeDir, 'opencode.jsonc');
  const lower = path.join(homeDir, 'opencode.json');
  const target = path.join(homeDir, '.codex', 'config.toml');
  const sync = (extra) => syncMcpConfigs({
    projectRoot: homeDir, configDir: opts.configDir, sourcePath: 'opencode.jsonc', targets: ['codex'], ...extra,
  });
  const original = '{"mcp":{"servers":{"one":{"type":"local","command":["node"],"disabled":true}}}}';
  const enabled = '{"mcp":{"servers":{"one":{"type":"local","command":["node"]}}}}';
  put(source, original);
  put(lower, enabled);
  const first = await sync({ targets: ['codex', 'opencode'] });
  assert.equal(first.ok, true, first.error);
  assert.ok(read(target).includes('enabled = false'));
  put(target, '# removed\n');
  for (const dryRun of [true, false]) {
    const blocked = await sync({ onDrift: 'pull', dryRun });
    assert.equal(blocked.code, 'AMBIGUOUS_OPENCODE', blocked.error);
    assert.equal(read(source), original);
  }
  put(lower, '{}');
  const race = await sync({ resolveDrift() {
    put(lower, enabled);
    return 'pull';
  } });
  assert.equal(race.code, 'CONCURRENT_MODIFICATION', race.error);
  assert.equal(read(source), original);
  assert.equal(read(target), '# removed\n');
});

test('#1257 duplicate OpenCode keys cannot authorize a launch from either file', async (t) => {
  const { json, opts } = sandbox(t);
  const calls = [];
  for (const file of [json, json + 'c']) {
    put(json, '{"mcp":{"servers":{"one":{"command":["node"]}}}}');
    put(file, '{"mcp":{"servers":{"one":{"disabled":true}},"servers":{"two":{"command":["node"]}}}}');
    assert.ok(!collectLiveMcpTargets(opts).some((s) => s.enabled && s.harnessId === 'opencode'));
    for (const hint of [{ harnessId: 'opencode' }, {}, { harnessId: 'unknown' }]) {
      await probeMcpServersLive({
        ...opts, offline: false, ecosystem: { mcpServers: [{ name: 'one', configPath: json, ...hint }] },
        spawnFn(cmd) { calls.push(cmd); throw new Error('unexpected spawn'); },
      });
      assert.deepEqual(calls, []);
    }
  }
});

for (const ext of ['json', 'jsonc']) {
  test(`#1257 unchanged sync persists a rename from .${ext} for a later pull`, async (t) => {
    const { homeDir, opts } = sandbox(t);
    const original = path.join(homeDir, 'opencode.' + ext);
    const renamed = path.join(homeDir, ext === 'json' ? 'opencode.jsonc' : 'opencode.json');
    const source = path.join(homeDir, 'hm.mcp.json');
    const sync = (onDrift) => syncMcpConfigs({ projectRoot: homeDir, configDir: opts.configDir, targets: ['opencode'], onDrift });
    put(original, '{"mcp":{"servers":{}}}');
    put(source, '{"servers":{"one":{"command":"node"},"two":{"command":"other"}}}');
    assert.equal((await sync('overwrite')).ok, true);
    fs.renameSync(original, renamed);
    assert.equal((await sync()).ok, true);
    const store = loadSyncBaselines(opts);
    assert.ok(getBaselineEntry(store, renamed));
    assert.equal(getBaselineEntry(store, original), null);
    const local = parseJsoncSafe(read(renamed));
    assert.ok(local.mcp.servers.one);
    delete local.mcp.servers.one;
    put(renamed, JSON.stringify(local));
    const pull = await sync('pull');
    assert.equal(pull.ok, true, pull.error);
    assert.deepEqual(Object.keys(JSON.parse(read(source)).servers), ['two']);
    assert.deepEqual(Object.keys(parseJsoncSafe(read(renamed)).mcp.servers), ['two']);
  });
}

test('#1257 manifest checks respect disabled overrides and keep lower-only names', (t) => {
  const { homeDir, json, inventory } = sandbox(t);
  for (const file of [json, path.join(homeDir, 'a', 'opencode.json'), path.join(homeDir, 'b', '.opencode', 'opencode.json')]) {
    put(file, '{"mcp":{"servers":{"both":{"command":["node"]},"extra":{"command":["node"]}}}}');
    put(file + 'c', '{"mcp":{"servers":{"both":{"disabled":true}}}}');
  }
  const ecosystemMcpServers = inventory().rows.reverse();
  assert.deepEqual(collectManifestMcpCandidates({ ecosystemMcpServers }).map((s) => s.name), ['extra']);
  for (const dir of ['a', 'b']) {
    const repoMcpServers = collectRepoMcpServers(path.join(homeDir, dir));
    assert.deepEqual(collectManifestMcpCandidates({ repoMcpServers }).map((s) => s.name), ['extra']);
  }
});

test('#1257 lower-only Windows command issues remain visible and read-only', async (t) => {
  const { json, opts, inventory } = sandbox(t);
  const options = { ...opts, platform: 'win32', pathEnv: opts.homeDir };
  const text = '{"mcp":{"servers":{"shim":{"command":["npx","tool"]},"broken":{"command":["cmd.exe","C:/"]}}}}';
  put(json, text);
  const item = collectWindowsMcpIssues({}, options).items.find((i) => i.kind === 'mcp-windows');
  const plan = await planMcpWindowsFix(item, options);
  assert.equal(plan.status, 'planned', plan.error || plan.reason);
  put(json + 'c', '{"mcp":{"servers":{}}}');
  for (const hints of [{}, { mcpServers: inventory().rows }]) {
    const win = collectWindowsMcpIssues(hints, options);
    assert.deepEqual(win.issues.map((i) => i.name).sort(), ['broken', 'shim']);
    assert.ok(win.items.every((i) => !i.actions.includes('fix-mcp-windows') && i.kind === 'mcp-broken'));
  }
  assert.equal((await planMcpWindowsFix(item, options)).status, 'skipped');
  assert.match((await applyMcpWindowsFix(plan, options)).error, /takes precedence/);
  assert.equal(read(json), text);
});

test('#1257 inventory and probes read local config links but install refuses writes', { skip: process.platform === 'win32' }, (t) => {
  const { homeDir, json, opts, inventory } = sandbox(t);
  for (const file of [json + 'c', path.join(homeDir, '.gemini', 'config', 'mcp_config.json')]) {
    put(file + '.local', file === json + 'c' ? '{"mcp":{"servers":{"oc":{"command":["node"]}}}}'
      : '{"mcpServers":{"ag":{"command":"node"}}}');
    fs.symlinkSync(file + '.local', file);
  }
  for (const rows of [inventory().rows, collectLiveMcpTargets(opts)]) {
    assert.deepEqual(rows.map((r) => r.name).sort(), ['ag', 'oc']);
  }
  const plan = planMcpInstall(entry, { ...opts, harnessIds: ['agy', 'opencode'] });
  assert.deepEqual(plan.targets.map((row) => row.status), ['error', 'error']);
});

test('#1257 a stale baseline cannot reactivate a locally disabled server after a rename', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const original = path.join(homeDir, 'opencode.json');
  const renamed = original + 'c';
  const source = path.join(homeDir, 'hm.mcp.json');
  const sync = (extra) => syncMcpConfigs({ projectRoot: homeDir, configDir: opts.configDir, targets: ['opencode'], ...extra });
  put(original, '{"mcp":{"servers":{}}}');
  put(source, '{"servers":{"one":{"command":"node","disabled":true}}}');
  assert.equal((await sync({ onDrift: 'overwrite' })).ok, true);
  const disabled = read(original);
  fs.renameSync(original, renamed);
  put(source, '{"servers":{"one":{"command":"node"}}}');
  assert.equal((await sync({ dryRun: true })).ok, true);
  assert.ok(getBaselineEntry(loadSyncBaselines(opts), original));
  assert.equal((await sync()).ok, true);
  assert.equal(parseJsoncSafe(read(renamed)).mcp.servers.one.disabled, false);
  assert.equal(getBaselineEntry(loadSyncBaselines(opts), original), null);
  put(renamed, disabled);
  const pull = await sync({ onDrift: 'pull' });
  assert.equal(pull.ok, true, pull.error);
  assert.equal(JSON.parse(read(source)).servers.one.disabled, true);
  assert.equal(parseJsoncSafe(read(renamed)).mcp.servers.one.disabled, true);
});

test('#1257 an auth-related project name does not hide the active JSONC file', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const projectRoot = path.join(homeDir, 'auth-service');
  const file = path.join(projectRoot, 'opencode.jsonc');
  put(file, '{"mcp":{"servers":{"one":{"type":"local","command":["node"]}}}}');
  put(path.join(projectRoot, 'hm.mcp.json'), '{"servers":{"one":{"command":"node","disabled":true}}}');
  assert.equal(resolveOpenCodeMcpConfig(projectRoot).file, file);
  const sync = await syncMcpConfigs({ projectRoot, configDir: opts.configDir, targets: ['opencode'], onDrift: 'overwrite' });
  assert.equal(sync.ok, true, sync.error);
  assert.equal(parseJsoncSafe(read(file)).mcp.servers.one.disabled, true);
  assert.equal(fs.existsSync(path.join(projectRoot, 'opencode.json')), false);
});

test('#1257 refuse a pull when a rename also removed a managed server', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const original = path.join(homeDir, 'opencode.json');
  const source = path.join(homeDir, 'hm.mcp.json');
  const sync = (extra) => syncMcpConfigs({ projectRoot: homeDir, configDir: opts.configDir, targets: ['opencode'], ...extra });
  put(source, '{"servers":{"one":{"command":"node"}}}');
  assert.equal((await sync()).ok, true);
  fs.renameSync(original, original + 'c');
  put(original + 'c', '{"mcp":{}}');
  for (const dryRun of [true, false]) {
    const result = await sync({ dryRun, onDrift: 'pull' });
    assert.equal(result.code, 'AMBIGUOUS_OPENCODE');
    assert.equal(read(original + 'c'), '{"mcp":{}}');
    assert.ok(getBaselineEntry(loadSyncBaselines(opts), original));
  }
});

test('#1257 a mixed-case OpenCode hint cannot bypass a disabled or ambiguous override', async (t) => {
  const { homeDir } = sandbox(t);
  const file = path.join(homeDir, 'OpenCode.json');
  put(file, '{"mcp":{"servers":{"one":{"command":["node"]}}}}');
  const opts = { homeDir: null, cwd: null, env: {}, ecosystem: { mcpServers: [{ configPath: file, name: 'one' }] } };
  assert.ok(collectLiveMcpTargets(opts).some((r) => r.enabled && r.name === 'one'));
  const calls = [];
  for (const extra of ['', ',"servers":{}']) {
    put(path.join(homeDir, 'opencode.jsonc'), '{"mcp":{"servers":{"one":{"disabled":true}}' + extra + '}}');
    await probeMcpServersLive({
      ...opts, offline: false, spawnFn(cmd) { calls.push(cmd); throw new Error('unexpected spawn'); },
    });
    assert.deepEqual(calls, []);
    assert.ok(!collectLiveMcpTargets(opts).some((r) => r.enabled));
  }
});

test('#1257 Windows baseline recovery accepts different case in the canonical source path', (t) => {
  const { homeDir, opts } = sandbox(t);
  put(path.join(homeDir, 'opencode.jsonc'), '{}');
  const code = `
    Object.defineProperty(process, 'platform', { value: 'win32' });
    const { recoverOpenCodeBaseline } = await import(${JSON.stringify(new URL('../../src/sync/opencode-layer.js', import.meta.url).href)});
    const { getBaselineEntry, setBaselineEntry, sha256Hex } = await import(${JSON.stringify(new URL('../../src/sync/drift-store.js', import.meta.url).href)});
    const root = process.cwd();
    const store = { entries: {} };
    setBaselineEntry(store, 'opencode.json', { sourcePath: 'HM.MCP.JSON', sha256: sha256Hex('{}'), managedServers: ['one'] });
    const error = recoverOpenCodeBaseline(root, [{ id: 'opencode', relPath: 'opencode.jsonc' }], store, root + '/hm.mcp.json');
    if (error || !getBaselineEntry(store, 'opencode.jsonc')?.recoveredFrom) throw new Error(error || 'baseline not recovered');
  `;
  const result = spawnSync(process.execPath, ['--input-type=module', '-e', code], {
    cwd: homeDir, env: { ...process.env, ...opts.env }, shell: false, encoding: 'utf8',
  });
  assert.equal(result.status, 0, result.stderr);
});

test('#1257 undo assigns only the exact new config and legacy path to Antigravity', (t) => {
  const { homeDir, opts } = sandbox(t);
  for (const rel of ['config/mcp_config.json', 'antigravity/mcp_config.json', 'config/settings.json', 'settings.json', 'config/mcp_config.json.bak']) {
    const expected = rel.endsWith('/mcp_config.json');
    const file = path.join(homeDir, '.gemini', rel);
    assert.equal(matchesHarnessEntryPath(file, 'agy', opts), expected);
    assert.equal(matchesHarnessEntryPath(file, 'gemini', opts), !expected);
    assert.equal(matchesHarnessEntryPath(file.toUpperCase(), 'antigravity', { ...opts, caseInsensitive: true }), expected);
  }
});

test('#1257 Antigravity replacement clears stale state without removing unrelated settings', async (t) => {
  const { homeDir, opts } = sandbox(t);
  const file = path.join(homeDir, '.gemini', 'config', 'mcp_config.json');
  const options = { ...opts, harnessIds: ['agy'] };
  put(file, '{"mcpServers":{"github":{"command":"old","disabled":true,"enabled":false,"timeout":5}}}');
  assert.equal(planMcpInstall(entry, options).targets[0].status, 'conflict');
  const plan = planMcpInstall(entry, { ...options, force: true });
  assert.equal(plan.targets[0].status, 'replace');
  const result = await applyMcpInstallPlan(plan, { ...opts, snapshot: async () => null });
  assert.equal(result.ok, true);
  const server = JSON.parse(read(file)).mcpServers.github;
  assert.equal(server.timeout, 5);
  assert.ok(!Object.hasOwn(server, 'enabled') && !Object.hasOwn(server, 'disabled'));
  assert.equal(planMcpInstall(entry, options).targets[0].status, 'unchanged');
  assert.ok(collectLiveMcpTargets(opts).some((r) => r.harnessId === 'agy' && r.name === 'github' && r.enabled));
});

test('#1257 Doctor and grouped status ignore a broken command disabled by JSONC', (t) => {
  const { json, opts } = sandbox(t);
  put(json, '{"mcp":{"one":{"command":["hm-nonexistent-test-command-1257"]}}}');
  put(json + 'c', '{"mcp":{"servers":{"one":{"disabled":true}}}}');
  const scan = scanHarnessConfigsAndMcps(opts);
  assert.equal(scan.mcpServers.length, 2);
  assert.ok(scan.mcpServers.some((s) => s.status === 'broken'));
  assert.equal(scan.mcpGroups[0].status, 'disabled');
  assert.deepEqual(checkEcosystemHealth(scan, opts).brokenMcps, []);
});

test('#1257 Antigravity detection and inventory skip remote junctions before stat', (t) => {
  const { homeDir, opts } = sandbox(t);
  const dirs = ['config', 'antigravity'].map((name) => path.join(homeDir, '.gemini', name));
  fs.mkdirSync(path.dirname(dirs[0]), { recursive: true });
  const calls = [];
  for (const method of ['lstatSync', 'statSync', 'readlinkSync']) {
    const original = fs[method];
    t.mock.method(fs, method, (file, ...args) => {
      if (dirs.includes(file) && method === 'lstatSync') return { isSymbolicLink: () => true };
      if (dirs.includes(file) && method === 'readlinkSync') return '//wsl.localhost/example/config';
      if (dirs.some((dir) => file === dir || file === path.join(dir, 'mcp_config.json'))) calls.push(method);
      return original(file, ...args);
    });
  }
  assert.equal(detectMcpInstallHarnesses(opts).find((h) => h.id === 'agy').detected, false);
  assert.deepEqual(scanHarnessConfigsAndMcps(opts).mcpServers, []);
  assert.deepEqual(calls, []);
});
