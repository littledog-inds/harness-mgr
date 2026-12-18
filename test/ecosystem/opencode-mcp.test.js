import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { resolveOpenCodeConfigPath } from '../../src/advisor-harness-paths.js';
import { collectWindowsMcpIssues } from '../../src/doctor/mcp.js';
import { scanHarnessConfigsAndMcps } from '../../src/ecosystem/mcp.js';
import { resolveHarnessMcpPaths } from '../../src/ecosystem/mcp-paths.js';
import { parseJsoncSafe } from '../../src/jsonc.js';
import { effectiveMcpRecords } from '../../src/opencode-mcp.js';
import { collectLiveMcpTargets, runDoctorLiveProbes } from '../../src/live-probes.js';
import {
  applyMcpInstallPlan, applyMcpUninstallPlan, detectMcpInstallHarnesses,
  mcpHarnessesStillRegistered, planMcpInstall, planMcpUninstall, verifyMcpInstall,
} from '../../src/mcp-install.js';
import { getBaselineEntry, loadSyncBaselines, saveSyncBaselines } from '../../src/sync/drift-store.js';
import { resolveMcpSyncTargets, syncMcpConfigs } from '../../src/sync/mcp-sync.js';
import { rmTemp } from '../helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const entry = { mcpNames: ['demo'], mcpConfig: { serverName: 'demo', transport: 'stdio', command: 'demo-server' } };
const active = '\uFEFF{\r\n // keep\r\n "mcp": { "primary": { "type": "local", "command": ["demo-server"], "enabled": false, }, },\r\n}';
const stale = '{"mcp":{"stale":{"type":"local","command":["other"],"enabled":false}}}';

function sandbox(t, xdg = true) {
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-1206-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const projectRoot = path.join(root, 'project');
  const configDir = path.join(root, 'config');
  const base = xdg ? path.join(root, 'custom config') : path.join(homeDir, '.config');
  const dir = path.join(base, 'opencode');
  for (const d of [dir, homeDir, projectRoot, configDir]) fs.mkdirSync(d, { recursive: true });
  fs.writeFileSync(path.join(root, 'demo-server.exe'), '');
  const env = { PATH: root, ...(xdg ? { XDG_CONFIG_HOME: base } : {}) };
  return {
    root, homeDir, projectRoot, configDir, env,
    json: path.join(dir, 'opencode.json'), jsonc: path.join(dir, 'opencode.jsonc'),
    opts: { homeDir, env, harnessIds: ['opencode'] },
    sync: { projectRoot, configDir, backupDir: path.join(root, 'backups'), targets: 'opencode', onDrift: 'overwrite' },
  };
}

function inventory(rows) {
  return rows.filter((r) => r.harnessId === 'opencode').map((r) => [r.name, r.configPath]);
}

for (const xdg of [false, true]) {
  test(`#1206 JSONC only: hm mcp, hm ecosystem, hm doctor --live, advisor and install agree (XDG=${xdg})`, async (t) => {
    const { homeDir, env, jsonc, json, opts, projectRoot, configDir } = sandbox(t, xdg);
    fs.writeFileSync(jsonc, active);
    if (xdg) {
      const decoy = path.join(homeDir, '.config', 'opencode');
      fs.mkdirSync(decoy, { recursive: true });
      fs.writeFileSync(path.join(decoy, 'opencode.jsonc'), stale);
    }
    const expected = [['primary', jsonc]];
    const scan = scanHarnessConfigsAndMcps(opts);
    assert.deepEqual(inventory(scan.mcpServers), expected);
    const config = scan.configs.find((c) => c.id === 'opencode');
    assert.equal(config.primaryPath, jsonc);
    assert.equal(config.configFiles[0].label, 'Config (opencode.jsonc)');
    assert.equal(resolveOpenCodeConfigPath(opts), jsonc);
    const target = detectMcpInstallHarnesses(opts).find((h) => h.id === 'opencode');
    assert.equal(target.detected, true);
    assert.equal(target.path, (xdg ? '$XDG_CONFIG_HOME' : '~/.config') + '/opencode/opencode.jsonc');
    for (const command of ['mcp', 'ecosystem']) {
      const child = spawnSync(process.execPath, [bin, command, '--json'], {
        cwd: projectRoot, shell: false, encoding: 'utf8', timeout: 30000, windowsHide: true,
        env: {
          ...env, HOME: homeDir, USERPROFILE: homeDir, HM_CONFIG_DIR: configDir, HM_OFFLINE: '1',
          HM_DISABLE_HOST_DISCOVERY: '1', ...(process.platform === 'win32' ? { SystemRoot: process.env.SystemRoot } : {}),
        },
      });
      assert.equal(child.status, 0, child.stderr);
      const output = JSON.parse(child.stdout);
      assert.deepEqual(inventory(command === 'mcp' ? output : output.mcpServers), expected);
    }
    assert.deepEqual(inventory(collectLiveMcpTargets({ homeDir, env, cwd: null })), expected);
    const live = await runDoctorLiveProbes({ homeDir, env, cwd: null, ecosystem: scan, runCliAuthProbes: false, offline: true });
    assert.deepEqual(live.mcpServers.map((s) => [s.name, s.status]), [['primary', 'skipped']]);
    const plan = planMcpInstall(entry, opts);
    assert.equal(plan.targets[0].status, 'add');
    assert.equal(plan.targets[0].absPath, jsonc);
    assert.ok(plan.targets[0].content.includes('// keep'));
    assert.deepEqual(parseJsoncSafe(plan.targets[0].content).mcp.demo.command, ['demo-server']);
    assert.equal(fs.readFileSync(jsonc, 'utf8'), active);
    assert.equal(fs.existsSync(json), false);
  });
}

test('#1206 JSONC wins over JSON and stale live hints, including a tilde XDG override', (t) => {
  const { homeDir, jsonc, json, opts } = sandbox(t, false);
  opts.env.XDG_CONFIG_HOME = '~/.config';
  fs.writeFileSync(json, '{"mcp":{"primary":{"command":["old"]},"inherited":{"command":["keep"]}}}');
  const ecosystem = scanHarnessConfigsAndMcps(opts);
  assert.deepEqual(inventory(ecosystem.mcpServers), [['primary', json], ['inherited', json]]);
  fs.writeFileSync(jsonc, active);
  assert.equal(resolveOpenCodeConfigPath(opts), jsonc);
  const expected = [['primary', jsonc], ['inherited', json]];
  const rows = scanHarnessConfigsAndMcps(opts).mcpServers;
  assert.deepEqual(inventory(rows), [['primary', jsonc], ['primary', json], ['inherited', json]]);
  assert.deepEqual(inventory(effectiveMcpRecords(rows)), expected);
  const live = collectLiveMcpTargets({ ...opts, ecosystem, cwd: null });
  assert.deepEqual(inventory(live), expected);
  assert.equal(live[0].disabled, true);
  fs.writeFileSync(jsonc, '{"model":"custom"}');
  assert.deepEqual(inventory(collectLiveMcpTargets({ ...opts, cwd: null })), inventory(ecosystem.mcpServers));
  fs.writeFileSync(jsonc, '{');
  assert.deepEqual(inventory(collectLiveMcpTargets({ ...opts, cwd: null })), []);
  for (const xdg of ['relative', '//wsl.localhost/distro/config', '\\\\wsl$\\distro\\config']) {
    assert.equal(resolveHarnessMcpPaths({ homeDir, env: { XDG_CONFIG_HOME: xdg } }).opencodeConfig, jsonc);
  }
});

test('#1206 install, rescan and remove use the same private XDG JSONC file', async (t) => {
  const { opts, jsonc, json, root } = sandbox(t);
  fs.writeFileSync(jsonc, '{"theme":"dark", "mcp":{},}');
  const snapshot = async (paths) => {
    assert.deepEqual(paths, [jsonc]);
    return 'backup';
  };
  const plan = planMcpInstall(entry, opts);
  assert.equal(plan.targets[0].absPath, jsonc);
  const result = await applyMcpInstallPlan(plan, { ...opts, snapshot });
  assert.equal(result.targets[0].status, 'added');
  assert.equal(JSON.stringify(result).includes(root), false);
  assert.deepEqual(parseJsoncSafe(fs.readFileSync(jsonc, 'utf8')).mcp.demo.command, ['demo-server']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(jsonc).mode & 0o777, 0o600);
  assert.deepEqual(await verifyMcpInstall(new Set(['demo']), ['opencode'], opts), ['opencode']);
  assert.equal(planMcpInstall(entry, opts).targets[0].status, 'unchanged');
  const removed = await applyMcpUninstallPlan(planMcpUninstall(entry, opts), { ...opts, snapshot });
  assert.equal(removed.targets[0].status, 'removed');
  assert.equal(parseJsoncSafe(fs.readFileSync(jsonc, 'utf8')).theme, 'dark');
  assert.equal(fs.existsSync(json), false);
});

test('#1206 a new JSONC file invalidates a pending JSON install', async (t) => {
  const { opts, json, jsonc } = sandbox(t);
  const plan = planMcpInstall(entry, opts);
  assert.equal(plan.targets[0].absPath, json);
  const result = await applyMcpInstallPlan(plan, { snapshot: async () => {
    fs.writeFileSync(jsonc, active);
    return null;
  } });
  assert.equal(result.ok, false);
  assert.match(result.targets[0].reason, /changed/);
  assert.equal(fs.existsSync(json), false);
  assert.equal(fs.readFileSync(jsonc, 'utf8'), active);
});

test('#1206 project sync targets JSONC for preview, writes, baselines, live discovery and Doctor insertion', async (t) => {
  const { projectRoot, sync, opts } = sandbox(t);
  const file = path.join(projectRoot, 'opencode.jsonc');
  const json = path.join(projectRoot, 'opencode.json');
  const source = path.join(projectRoot, 'hm.mcp.json');
  fs.writeFileSync(source, '{"servers":{"demo":{"command":"demo-server"}}}');
  fs.writeFileSync(file, '{"theme":"light",}');
  for (const targets of [undefined, 'all', 'opencode']) {
    assert.equal(resolveMcpSyncTargets(targets, projectRoot).targets.find((r) => r.id === 'opencode').relPath, 'opencode.jsonc');
  }
  const spec = await syncMcpConfigs({ projectRoot, missingRequirement: { name: 'demo', scope: 'project', harnesses: ['opencode'] } });
  assert.equal(spec.path, file);
  const preview = await syncMcpConfigs({ ...sync, dryRun: true });
  assert.equal(preview.operations[0].relPath, 'opencode.jsonc');
  assert.equal(fs.readFileSync(file, 'utf8'), '{"theme":"light",}');
  const result = await syncMcpConfigs(sync);
  assert.equal(result.ok, true, result.error);
  assert.ok(!fs.readdirSync(projectRoot).includes('opencode.json'));
  const doc = parseJsoncSafe(fs.readFileSync(file, 'utf8'));
  assert.equal(doc.theme, 'light');
  assert.deepEqual(doc.mcp.demo.command, ['demo-server']);
  if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  fs.writeFileSync(json, stale);
  const live = collectLiveMcpTargets({ ...opts, cwd: projectRoot });
  assert.deepEqual(inventory(live), [['demo', file], ['stale', json]]);
  assert.equal(live[0].workspaceScoped, true);
  fs.writeFileSync(source, '{"servers":{}}');
  const prune = await syncMcpConfigs(sync);
  assert.equal(prune.ok, true, prune.error);
  assert.equal(parseJsoncSafe(fs.readFileSync(file, 'utf8')).mcp?.demo, undefined);
  assert.equal(fs.readFileSync(json, 'utf8'), stale);
});

test('#1206 sync preserves comments and refuses malformed JSONC and symlinks without fallback', async (t) => {
  const { projectRoot, sync, opts, jsonc, json } = sandbox(t);
  const file = path.join(projectRoot, 'opencode.jsonc');
  fs.writeFileSync(path.join(projectRoot, 'hm.mcp.json'), '{"servers":{"demo":{"command":"demo-server"}}}');
  fs.writeFileSync(file, '{/* keep */ "theme":"dark"}');
  assert.equal((await syncMcpConfigs(sync)).ok, true);
  const edited = fs.readFileSync(file, 'utf8');
  assert.ok(edited.includes('/* keep */'));
  assert.deepEqual(parseJsoncSafe(edited).mcp.demo.command, ['demo-server']);
  for (const text of ['{"mcp":', '{"mcp":[]}', '{"mcp":{},"mcp":{}}']) {
    fs.writeFileSync(file, text);
    const result = await syncMcpConfigs(sync);
    assert.equal(result.ok, false);
    assert.match(result.error, /opencode\.jsonc/);
    assert.equal(fs.readFileSync(file, 'utf8'), text);
    fs.writeFileSync(jsonc, text);
    assert.equal(planMcpInstall(entry, opts).targets[0].status, 'error');
  }
  if (process.platform !== 'win32') {
    for (const link of [file, jsonc]) {
      fs.unlinkSync(link);
      fs.symlinkSync(path.join(projectRoot, 'missing'), link);
    }
    assert.equal(planMcpInstall(entry, opts).targets[0].status, 'error');
    assert.equal((await syncMcpConfigs(sync)).ok, false);
  }
  assert.equal(fs.existsSync(path.join(projectRoot, 'opencode.json')), false);
  assert.equal(fs.existsSync(json), false);
});

test('#1206 Windows runner checks use only the active XDG config, including stale hints', (t) => {
  const { opts, jsonc, json } = sandbox(t);
  fs.writeFileSync(json, '{"mcp":{"current":{"command":["npx","old"]}}}');
  const ecosystem = scanHarnessConfigsAndMcps(opts);
  fs.writeFileSync(jsonc, '{/* runner */"mcp":{"current":{"command":["npx","current"]}}}');
  const result = collectWindowsMcpIssues(ecosystem, { ...opts, platform: 'win32', cwd: null, pathEnv: '' });
  assert.deepEqual(result.items.map((item) => [item.mcp.name, item.path]), [['current', jsonc]]);
});

test('#1206 sync stops if JSONC appears while the user decides how to handle drift', async (t) => {
  const { projectRoot, sync } = sandbox(t);
  const json = path.join(projectRoot, 'opencode.json');
  const jsonc = path.join(projectRoot, 'opencode.jsonc');
  fs.writeFileSync(path.join(projectRoot, 'hm.mcp.json'), '{"servers":{"demo":{"command":"demo-server"}}}');
  fs.writeFileSync(json, '{"theme":"dark"}');
  const result = await syncMcpConfigs({
    ...sync, onDrift: null,
    resolveDrift() {
      fs.writeFileSync(jsonc, active);
      return 'overwrite';
    },
  });
  assert.equal(result.code, 'CONCURRENT_MODIFICATION');
  assert.equal(fs.readFileSync(json, 'utf8'), '{"theme":"dark"}');
  assert.equal(fs.readFileSync(jsonc, 'utf8'), active);
});

test('#1206 inherited registrations prevent duplicate installs and unsafe package removal', async (t) => {
  const { opts, json, jsonc } = sandbox(t);
  const original = '{"mcp":{"demo":{"type":"local","command":["demo-server"]}}}';
  fs.writeFileSync(json, original);
  fs.writeFileSync(jsonc, active);
  assert.equal(planMcpInstall(entry, opts).targets[0].status, 'unchanged');
  for (const upper of [active, original]) {
    fs.writeFileSync(jsonc, upper);
    const plan = planMcpUninstall(entry, opts);
    assert.equal(plan.targets[0].status, 'error');
    assert.match(plan.targets[0].reason, /opencode\.json by hand/);
    assert.deepEqual(mcpHarnessesStillRegistered(plan.names, opts), ['opencode']);
    const result = await applyMcpUninstallPlan(plan, { snapshot: async () => assert.fail('must not write') });
    assert.equal(result.ok, false);
    assert.equal(fs.readFileSync(jsonc, 'utf8'), upper);
    assert.equal(fs.readFileSync(json, 'utf8'), original);
  }
  fs.writeFileSync(json, '{"mcp":{"demo":{"type":"local","command":["other"]}}}');
  fs.writeFileSync(jsonc, '{}');
  assert.equal(planMcpInstall(entry, opts).targets[0].status, 'conflict');
  for (const unsafe of ['{', '{"mcpServers":{}, "mcp":{"demo":{"command":["demo-server"]}}}']) {
    fs.writeFileSync(json, unsafe);
    assert.equal(planMcpUninstall(entry, opts).targets[0].status, 'error');
    assert.equal(planMcpInstall(entry, opts).targets[0].status, 'error');
  }
});

test('#1206 sync refuses to abandon managed JSON registrations after a switch to JSONC', async (t) => {
  const { projectRoot, sync } = sandbox(t);
  const source = path.join(projectRoot, 'hm.mcp.json');
  const json = path.join(projectRoot, 'opencode.json');
  const jsonc = path.join(projectRoot, 'opencode.jsonc');
  fs.writeFileSync(source, '{"servers":{"demo":{"command":"demo-server"}}}');
  assert.equal((await syncMcpConfigs(sync)).ok, true);
  const initial = fs.readFileSync(json, 'utf8');
  fs.writeFileSync(jsonc, '{}');
  fs.writeFileSync(source, '{"servers":{}}');
  for (const dryRun of [true, false]) {
    if (!dryRun) {
      const store = loadSyncBaselines(sync);
      const baseline = getBaselineEntry(store, json);
      assert.deepEqual(baseline.servers, ['demo']);
      assert.deepEqual(baseline.managedServers, ['demo']);
      delete baseline.managedServers; // Older baselines record only the full list.
      assert.equal(saveSyncBaselines(store).ok, true);
    }
    const result = await syncMcpConfigs({ ...sync, dryRun });
    assert.equal(result.code, 'AMBIGUOUS_OPENCODE');
    assert.match(result.error, /registration also exists in opencode\.json/);
    assert.equal(fs.readFileSync(json, 'utf8'), initial);
    assert.equal(fs.readFileSync(jsonc, 'utf8'), '{}');
  }
  fs.writeFileSync(json, stale);
  assert.equal((await syncMcpConfigs(sync)).ok, true);
  assert.equal(fs.readFileSync(json, 'utf8'), stale);
});
