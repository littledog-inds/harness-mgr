import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { analyzeStartup, parseStartupArgs } from '../../src/cli/dispatch.js';
import { isEligibleForCliAutoBackup } from '../../src/cli/backup-auto.js';
import { checkEcosystemHealth } from '../../src/doctor/ecosystem-health.js';
import { applyDoctorFix, getItemFixTier, isItemAutoFixable, planDoctorFix } from '../../src/doctor/fixers/index.js';
import { ephemeralLauncher, hmLauncherMode, nodeTooOld, resolveHmLauncher, staleHmLauncher } from '../../src/mcp-hm-launcher.js';
import {
  applyMcpInstallPlan, applyMcpUninstallPlan, planHmInstall, planHmUninstall, planMcpInstall,
  HM_MCP_TARGETS, readHmRegistration,
} from '../../src/mcp-install.js';
import { rmTemp } from '../helpers/rm-temp.js';

const bin = fileURLToPath(new URL('../../bin/hm.js', import.meta.url));
const temporary = [bin, process.execPath].some((p) => ephemeralLauncher(fs.realpathSync.native(p)));
const permanentInstall = { skip: temporary && 'A temporary checkout cannot register a permanent launcher' };
const kind = 'mcp-hm-launcher-stale';
const read = (p) => fs.readFileSync(p, 'utf8');
function put(file, text) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}
function sandbox(t) {
  const homeDir = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'hm 1258-')));
  t.after(() => rmTemp(homeDir));
  const configDir = path.join(homeDir, 'state');
  const env = {
    ...process.env, HOME: homeDir, USERPROFILE: homeDir, APPDATA: homeDir, LOCALAPPDATA: homeDir,
    CODEX_HOME: path.join(homeDir, '.codex'), XDG_CONFIG_HOME: path.join(homeDir, '.config'),
    HM_CONFIG_DIR: configDir, HM_BACKUP_DIR: path.join(homeDir, 'backups'), HM_OFFLINE: '1',
    HM_NO_AUTO_BACKUP: '1', PATH: '', Path: '',
  };
  function cli(args, status = 0) {
    const res = spawnSync(process.execPath, [bin, ...args.split(' ')], {
      env, cwd: homeDir, encoding: 'utf8', shell: false, timeout: 60000,
    });
    assert.equal(res.status, status, res.stderr + res.stdout);
    return args.includes('--json') ? JSON.parse(res.stdout) : res.stdout;
  }
  const file = path.join(homeDir, '.claude.json');
  return { homeDir, configDir, env, cli, file };
}

test('#1258 offline install, live verification and removal across all eight clients preserve unrelated content', permanentInstall, (t) => {
  const opts = sandbox(t);
  const { cli, homeDir } = opts;
  const files = HM_MCP_TARGETS.map((target) => {
    const file = path.join(homeDir, ...target.rel) + (target.id === 'opencode' ? 'c' : '');
    const before = target.id === 'codex' ? '# keep\nmodel = "fixture"\n[mcp_servers.other]\ncommand = "other"\n' :
      target.id === 'opencode' ? '{// keep\n"mcp":{"servers":{"other":{"command":["other"],"type":"local"}}},"extra":42,}' :
      '{/* keep */"extra":42,"mcpServers":{"other":{"command":"other"}}}';
    put(file, before);
    return { file, before };
  });
  const dry = cli('install mcp-hm --all-harnesses --dry-run --json');
  assert.equal(dry.harnesses.length, 8);
  assert.ok(dry.harnesses.every((r) => r.status === 'add'));
  for (const { file, before } of files) assert.equal(read(file), before);
  assert.ok(!fs.existsSync(opts.configDir));
  const actual = cli('install mcp-hm --all-harnesses --json');
  assert.ok(actual.backupId);
  assert.equal(actual.mode, 'read-only');
  assert.ok(actual.harnesses.every((row) => row.status === 'added'));
  assert.ok(!JSON.stringify(actual).includes(homeDir));
  for (const target of HM_MCP_TARGETS) {
    const { server, path: file } = readHmRegistration(target, opts);
    assert.equal(server.command, fs.realpathSync.native(process.execPath));
    assert.deepEqual(server.args, [fs.realpathSync.native(bin), 'mcp-server']);
    if (process.platform !== 'win32') assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }
  const again = cli('mcp-server install --all-harnesses --json');
  assert.ok(again.harnesses.every((row) => row.status === 'unchanged'));
  assert.equal(again.backupId, null);
  const snapshot = () => fs.readdirSync(homeDir, { recursive: true }).map((rel) => {
    const file = path.join(homeDir, rel);
    return [rel, fs.statSync(file).mtimeMs];
  });
  const state = snapshot();
  const checked = cli('mcp-server verify --all-harnesses --json');
  assert.equal(checked.harnesses.length, 8);
  for (const row of checked.harnesses) {
    assert.equal(row.config, 'present');
    assert.equal(row.launch, 'ok');
    assert.match(row.protocol, /^\d{4}-/);
    assert.ok(row.tools > 0);
    assert.equal(row.mode, 'read-only');
  }
  assert.match(cli('mcp-server verify --harnesses codex'), /Config \| Launch \| Protocol \| Tools \| Mode/);
  assert.deepEqual(snapshot(), state);
  const removed = cli('mcp-server uninstall --all-harnesses --yes --json');
  assert.ok(removed.backupId);
  assert.match(JSON.stringify(cli('backup list --json')), /uninstall/);
  const log = read(path.join(opts.configDir, 'activity.jsonl')).trim().split('\n').map((line) => JSON.parse(line));
  assert.ok(log.some((event) => event.action === 'uninstall' && event.backupId === removed.backupId));
  assert.ok(removed.harnesses.every((r) => r.status === 'removed'));
  for (const { file } of files) {
    assert.match(read(file), /keep/);
    assert.match(read(file), /other/);
    assert.match(read(file), /fixture|extra/);
  }
  assert.ok(cli('mcp-server verify --all-harnesses --json', 1).harnesses.every((r) => r.config === 'absent'));
});

test('#1258 only explicit --allow-write enables writes, with offline aliases and selection', permanentInstall, (t) => {
  const { file, cli, homeDir } = sandbox(t);
  put(file, '{}');
  put(path.join(homeDir, '.codex', 'config.toml'), '');
  cli('mcp-server install --harnesses claude-code --allow-write --json');
  assert.equal(JSON.parse(read(file)).mcpServers.hm.args.at(-1), '--allow-write');
  const rows = cli('mcp-server verify --json').harnesses;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].mode, 'write');
  cli('install mcp-hm --harnesses claude --json', 1);
  cli('install mcp-hm --harnesses claude --force --json');
  assert.equal(JSON.parse(read(file)).mcpServers.hm.args.at(-1), 'mcp-server');
  cli('install mcp-hm --harnesses claude --allow-write --force --json');
  assert.equal(cli('uninstall mcp-hm --harnesses claude --dry-run --json').harnesses[0].status, 'remove');
  assert.ok(JSON.parse(read(file)).mcpServers.hm);
  cli('uninstall mcp-hm --all-harnesses -y --json');
  assert.ok(!JSON.parse(read(file)).mcpServers.hm);
});

test('#1258 startup classifies only actual writes for backup and rejects mixed routes', () => {
  for (const args of ['', 'verify', 'install --dry-run', 'uninstall -n', 'install', 'uninstall']) {
    const parsed = parseStartupArgs(['mcp-server', ...args.split(' ').filter(Boolean)]);
    const startup = analyzeStartup(parsed);
    const mutates = ['install', 'uninstall'].includes(args);
    assert.equal(startup.startupError, null);
    assert.equal(startup.shouldSkipConfigLoad, !mutates);
    assert.equal(isEligibleForCliAutoBackup(parsed, startup, {}, {}), mutates);
  }
  for (const args of ['mcp-server verify --allow-write', 'mcp-server --json', 'mcp-server install --session x',
    'mcp-server install --all-harnesses --harnesses codex', 'install mcp-context7 --allow-write', 'uninstall gemini --all-harnesses']) {
    assert.ok(analyzeStartup(parseStartupArgs(args.split(' '))).isReadOnlyInvocation, args);
  }
});

test('#1258 verify refuses arbitrary commands and does not expose config secrets or remove unrelated servers', (t) => {
  const { file, cli, homeDir } = sandbox(t);
  const marker = path.join(homeDir, 'unexpected');
  const other = JSON.stringify({ mcpServers: { hm: { command: process.execPath, args: ['-e', 'require("fs").writeFileSync(' + JSON.stringify(marker) + ', "x")'] } } });
  put(file, other);
  const report = cli('mcp-server verify --json', 1);
  assert.equal(report.harnesses[0].launch, 'untrusted');
  assert.ok(!fs.existsSync(marker));
  assert.ok(!JSON.stringify(cli('install mcp-hm --json', 1)).includes(marker));
  cli('uninstall mcp-hm --json', 1);
  assert.equal(read(file), other);
  put(file, '{');
  assert.equal(cli('mcp-server verify --json', 1).harnesses[0].config, 'invalid');
});

test('#1258 no catalog opt-in, no writes after backup failure or concurrent edits', permanentInstall, async (t) => {
  const { homeDir, file } = sandbox(t);
  const opts = { homeDir, harnessIds: ['claude'], platform: 'win32' };
  assert.equal(planMcpInstall({ id: 'mcp-hm', local: true, mcpConfig: resolveHmLauncher().server }, opts).ok, false);
  put(file, '{}');
  const plan = planHmInstall(opts);
  assert.equal(plan.targets[0].status, 'add');
  await assert.rejects(applyMcpInstallPlan(plan, { snapshot: async () => { throw new Error('blocked'); } }), /blocked/);
  assert.equal(read(file), '{}');
  const snapshot = async (paths) => {
    assert.deepEqual(paths, [file]);
    put(file, '{"concurrent":true}');
    return 'fixture';
  };
  assert.equal((await applyMcpInstallPlan(plan, { snapshot })).ok, false);
  assert.equal(read(file), '{"concurrent":true}');
  put(file, plan.targets[0].content);
  assert.equal((await applyMcpUninstallPlan(planHmUninstall(opts), { snapshot })).ok, false);
  assert.equal(read(file), '{"concurrent":true}');
});

test('#1341: Doctor checks the local Node header without executing the launcher', (t) => {
  const { homeDir } = sandbox(t);
  const exe = path.join(homeDir, 'bin', 'node');
  const header = path.join(homeDir, 'include', 'node', 'node_version.h');
  assert.equal(nodeTooOld(exe), false);
  for (const [major, minor, expected] of [[22, null, true], [24, null, false], [24, 10, true], [24, 11, false], [25, 0, false]]) {
    put(header, `#define NODE_MAJOR_VERSION ${major}\r\n` + (minor === null ? '' : `#define NODE_MINOR_VERSION\t${minor}\r\n`));
    assert.equal(nodeTooOld(exe), expected);
  }
});

test('#1341: registration rejects an early Node 24 minor even at a permanent path', permanentInstall, (t) => {
  const before = Object.getOwnPropertyDescriptor(process.versions, 'node');
  t.after(() => Object.defineProperty(process.versions, 'node', before));
  Object.defineProperty(process.versions, 'node', { value: '24.10.99' });
  assert.match(resolveHmLauncher().error, /24\.11\.0/);
  Object.defineProperty(process.versions, 'node', { value: '24.11.0' });
  assert.ok(resolveHmLauncher().server);
});

test('#1258 Doctor detects stale launchers on macOS, Linux, WSL and Windows without executing a config', () => {
  const server = { name: 'hm', transport: 'stdio', command: '/opt/bin/node', args: ['/opt/bin/hm.js', 'mcp-server'] };
  assert.equal(hmLauncherMode({ ...server, command: '/opt/bin/nodejs' }), 'read-only');
  assert.equal(hmLauncherMode({ ...server, command: '/opt/bin/node22' }), 'read-only');
  assert.ok(ephemeralLauncher('C:\\Users\\fixture\\AppData\\Local\\Temp\\hm.js'));
  assert.ok(ephemeralLauncher('/private/var/folders/xx/yy/T/bin/node'));
  assert.ok(ephemeralLauncher('/run/user/1000/fnm_multishells/42/bin/node'));
  assert.ok(ephemeralLauncher('/mnt/c/Temp/bin/node'));
  assert.ok(ephemeralLauncher('/scratch/build/node', '/scratch/build'));
  assert.match(staleHmLauncher({ ...server, command: '/opt/nvm/versions/node/v18.20.1/bin/node' }, 'linux'), /older/);
  assert.match(staleHmLauncher({ ...server, command: 'C:\\nvm\\v18.2.0\\node.exe' }, 'win32'), /older/);
  assert.match(staleHmLauncher({ ...server, command: 'hm.cmd', args: ['mcp-server'] }, 'win32'), /shim/);
  for (const platform of ['darwin', 'linux', 'win32']) {
    const command = platform === 'win32' ? 'C:\\nvm\\v20.19.0\\node.exe' : '/opt/node/v20.19.0/bin/node';
    assert.equal(staleHmLauncher({ ...server, command }, platform), 'Node is older than 24.11.0');
    for (const [version, expected] of [['22.0.0', /older/], ['24.9.0', /older/], ['24.10.99', /older/], ['24.11.0', /missing/], ['25.0.0', /missing/]]) {
      assert.match(staleHmLauncher({ ...server, command: command.replace('20.19.0', version) }, platform), expected);
    }
    assert.match(staleHmLauncher({ ...server, command: '/missing/node' }, platform), /missing/);
    assert.match(staleHmLauncher({ ...server, args: ['/missing/hm.js', 'mcp-server'] }, platform), /missing/);
  }
});

test('#1258 Tier 1 fixer rechecks stale state, requires backup and repairs only the global entry', permanentInstall, async (t) => {
  const { file, homeDir, configDir } = sandbox(t);
  const opts = { homeDir, configDir, platform: 'win32', skipDiagnostics: true };
  const stale = JSON.stringify({ extra: 'keep', mcpServers: { hm: { command: 'hm.cmd', args: ['mcp-server'] } } });
  put(file, stale);
  const find = () => checkEcosystemHealth({}, opts).items.find((it) => it.kind === kind);
  const item = find();
  assert.equal(getItemFixTier(item), 'safe-auto');
  assert.ok(isItemAutoFixable(item));
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  assert.ok(!JSON.stringify(plan).includes('keep'));
  const blocked = await applyDoctorFix(plan, { ...opts, createBackup: () => ({ ok: false }) });
  assert.equal(blocked.ok, false);
  assert.equal(read(file), stale);
  put(file, '{}');
  assert.equal((await applyDoctorFix(plan, opts)).ok, false);
  assert.equal(read(file), '{}');
  put(file, stale);
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'applied', result.error);
  assert.ok(result.backupId);
  assert.equal(find(), undefined);
  assert.equal(JSON.parse(read(file)).extra, 'keep');
  assert.deepEqual(JSON.parse(read(file)).mcpServers.hm.args, [fs.realpathSync.native(bin), 'mcp-server']);
});

test('#1258 CLI Doctor finds a missing script and previews a Tier 1 repair without changes', permanentInstall, (t) => {
  const { file, cli } = sandbox(t);
  const stale = JSON.stringify({ mcpServers: { hm: { command: process.execPath, args: ['/missing/hm.js', 'mcp-server'] } } });
  put(file, stale);
  const preview = cli('doctor --fix mcp-hm-launcher-stale --dry-run --json');
  assert.match(JSON.stringify(preview), /mcp-hm-launcher-stale/);
  assert.match(JSON.stringify(preview), /safe-auto/);
  assert.equal(read(file), stale);
});

test('#1258 verify and install reject duplicate keys and symlinks without touching their targets', (t) => {
  const { file, cli, homeDir } = sandbox(t);
  const other = path.join(homeDir, 'other.json');
  put(file, '{"mcpServers":{},"mcpServers":{}}');
  assert.equal(cli('mcp-server verify --json', 1).harnesses[0].config, 'invalid');
  cli('install mcp-hm --force --json', 1);
  put(other, '{}');
  fs.unlinkSync(file);
  try {
    fs.symlinkSync(other, file, 'file');
  } catch (err) {
    if (process.platform === 'win32' && err.code === 'EPERM') return;
    throw err;
  }
  cli('install mcp-hm --force --harnesses claude --json', 1);
  assert.equal(read(other), '{}');
});

test('#1258 real backup refusal prevents changes even with --force', permanentInstall, (t) => {
  const { file, cli, env } = sandbox(t);
  put(file, '{}');
  put(env.HM_BACKUP_DIR, 'blocked');
  cli('mcp-server install --all-harnesses --force --json', 1);
  assert.equal(read(file), '{}');
});

test('#1258 temporary checkouts refuse registration, permanent launchers are usable', () => {
  const result = resolveHmLauncher();
  if (temporary) {
    assert.match(result.error, /permanent/);
    assert.equal(result.server, undefined);
  } else {
    assert.equal(hmLauncherMode(result.server), 'read-only');
    assert.equal(staleHmLauncher(result.server), null);
  }
});

test('#1258 both uninstall routes require confirmation even with --force', (t) => {
  const { file, cli } = sandbox(t);
  const initial = JSON.stringify({ mcpServers: { hm: { command: 'hm', args: ['mcp-server'] } } });
  put(file, initial);
  for (const cmd of ['uninstall mcp-hm', 'mcp-server uninstall']) {
    assert.equal(cli(cmd + ' --all-harnesses --force --json', 2).code, 'CONFIRMATION_REQUIRED');
    assert.equal(cli(cmd + ' --no-input --json', 2).code, 'INTERACTION_DISABLED');
    assert.equal(cli(cmd + ' --dry-run --json').harnesses[0].status, 'remove');
    assert.equal(read(file), initial);
  }
});

test('#1258 native command shapes are checked before normalization', (t) => {
  const { file, cli, homeDir } = sandbox(t);
  put(file, JSON.stringify({ mcpServers: { hm: { command: [process.execPath, bin, 'mcp-server'] } } }));
  put(path.join(homeDir, '.config', 'opencode', 'opencode.json'), JSON.stringify({
    mcp: { servers: { hm: { type: 'local', command: process.execPath, args: [bin, 'mcp-server'] } } },
  }));
  const rows = cli('mcp-server verify --all-harnesses --json', 1).harnesses;
  assert.equal(rows.length, 2);
  assert.ok(rows.every((r) => r.config === 'invalid' && r.launch === 'skipped'));
});

test('#1258 Doctor identifies the owning OpenCode layer and does not promise an unsafe repair', (t) => {
  const { homeDir } = sandbox(t);
  const file = path.join(homeDir, '.config', 'opencode', 'opencode.json');
  put(file, '{"mcp":{"servers":{"hm":{"type":"local","command":["/missing/node","/missing/hm.js","mcp-server"]}}}}');
  put(file + 'c', '{"settings":{}}');
  const issue = checkEcosystemHealth({}, { homeDir }).items.find((it) => it.kind === kind);
  assert.equal(issue.path, file);
  assert.equal(getItemFixTier(issue), 'manual-guided');
  assert.equal(isItemAutoFixable(issue), false);
});
