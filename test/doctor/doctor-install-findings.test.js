import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { applyDoctorFix, getItemFixTier, planDoctorFix } from '../../src/doctor-fixers.js';
import { restoreBackupSnapshot } from '../../src/backup.js';
import { discoverProjectManifest, evaluateProjectManifest } from '../../src/project-manifest.js';
import { runDoctorDiagnostics } from '../../src/doctor/diagnostics.js';
import { collectRepoMcpServers } from '../../src/project-audit.js';
import { rmTemp } from '../helpers/rm-temp.js';

function sandbox(t) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'hm-finding-')));
  t.after(() => rmTemp(root));
  const homeDir = path.join(root, 'home');
  const cwd = path.join(root, 'project');
  const configDir = path.join(root, 'hm');
  const bin = path.join(homeDir, 'bin');
  for (const dir of [cwd, configDir, bin]) fs.mkdirSync(dir, { recursive: true });
  const npm = process.platform === 'win32' ? 'npm.cmd' : 'npm';
  const exe = path.join(bin, npm);
  fs.writeFileSync(exe, '', { mode: 0o700 });
  // A checkout-local package manager must never be selected.
  fs.writeFileSync(path.join(cwd, npm), '', { mode: 0o700 });
  const env = { HOME: homeDir, USERPROFILE: homeDir, PATH: [cwd, bin].join(path.delimiter), PATHEXT: '.CMD;.EXE' };
  const opts = { cwd, homeDir, configDir, env, offline: false, extraAllowedRoots: [cwd] };
  const manifest = (doc) => fs.writeFileSync(path.join(cwd, 'hm.json'), JSON.stringify({ schemaVersion: 1, ...doc }));
  const findings = (harnesses = []) => evaluateProjectManifest({
    manifestResult: discoverProjectManifest(cwd), cwd, harnesses, repoMcpServers: collectRepoMcpServers(cwd),
  }).items;
  return { opts, cwd, homeDir, exe, manifest, findings };
}

for (const kind of ['arch', 'arch-mismatch', 'project-harness-missing']) {
  test(kind + ' uses current catalog action, backs up settings, rescans and skips repeats', async (t) => {
    const { opts, homeDir, exe, manifest, findings } = sandbox(t);
    const arch = kind !== 'project-harness-missing';
    manifest({ harnesses: ['codex'] });
    const settings = path.join(homeDir, '.codex', 'config.toml');
    fs.mkdirSync(path.dirname(settings));
    fs.writeFileSync(settings, 'model = "original"\n');
    const action = { cmd: 'npm', args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'] };
    const harness = { id: 'codex', installed: arch, archMismatch: arch, hostArch: 'arm64', fixArchAction: action };
    const scanArch = () => runDoctorDiagnostics({ harnesses: [harness], configFiles: [], pathEnv: '', env: opts.env }).items.find((it) => it.kind === 'arch');
    const item = arch ? { ...scanArch(), kind, harness: { ...harness, fixArchAction: { cmd: 'npm', args: ['junk'] } } } : findings()[0];
    const current = () => ({ harnesses: [harness] });
    let calls = 0;
    const installer = async (h, _onLine, ctx) => {
      const act = h.fixArchAction || h.defaultInstall;
      assert.equal(act.cmd, exe);
      assert.deepEqual(act.args, arch ? action.args : ['install', '-g', '@openai/codex@latest']);
      assert.equal(ctx.cwd, homeDir);
      assert.ok(!(ctx.env.PATH || ctx.env.Path).split(path.delimiter).includes(opts.cwd));
      calls++;
      fs.writeFileSync(settings, 'model = "changed"\n');
      harness.installed = true;
      harness.archMismatch = false;
      return { ok: true };
    };
    Object.assign(opts, { scanHostHarnesses: current, fixHarnessArch: installer, installDiscoverHarness: installer });
    assert.equal(getItemFixTier(item), 'confirm-with-diff');
    const plan = await planDoctorFix(item, { ...opts, dryRun: true });
    assert.equal(plan.status, 'planned', JSON.stringify(plan));
    assert.match(plan.previewLines.join('\n'), /npm install/);
    assert.equal((await applyDoctorFix(plan, { ...opts, dryRun: true })).status, 'planned');
    assert.equal(calls, 0);
    const blocked = await applyDoctorFix(plan, { ...opts, snapshotBeforeMutation: () => ({ ok: false }) });
    assert.equal(blocked.status, 'failed');
    assert.equal(calls, 0);
    const result = await applyDoctorFix(plan, opts);
    assert.equal(result.status, 'applied', JSON.stringify(result));
    assert.ok(result.backupId);
    assert.equal((await applyDoctorFix(plan, opts)).status, 'noop');
    assert.equal(calls, 1);
    assert.deepEqual(findings([harness]), []);
    if (arch) assert.equal(scanArch(), undefined);
    assert.equal(restoreBackupSnapshot(result.backupId, opts).ok, true);
    assert.equal(fs.readFileSync(settings, 'utf8'), 'model = "original"\n');
  });
}

test('MCP repair adds one requested server, keeps settings and restores the original bytes', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'calendar', scope: 'project', harness: 'gemini' }] });
  const source = path.join(cwd, 'hm.mcp.json');
  const target = path.join(cwd, '.gemini', 'settings.json');
  const canonical = { mcpServers: { calendar: { command: 'calendar' }, existing: { command: 'wrong' } } };
  fs.writeFileSync(source, JSON.stringify(canonical));
  fs.mkdirSync(path.dirname(target));
  const original = '{"mcpServers":{"existing":{"command":"keep","args":["private-positional"],"env":{"OPAQUE":"private-fixture-value"}}},"theme":"dark"}\n';
  fs.writeFileSync(target, original);
  const [item] = findings();
  assert.equal(getItemFixTier(item), 'confirm-with-diff');
  const plan = await planDoctorFix(item, { ...opts, dryRun: true });
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.doesNotMatch(JSON.stringify(plan), /private-fixture-value|private-positional/);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  const blocked = await applyDoctorFix(plan, { ...opts, createBackup: () => ({ ok: false }) });
  assert.equal(blocked.status, 'failed');
  assert.equal(fs.readFileSync(target, 'utf8'), original);
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  const doc = JSON.parse(fs.readFileSync(target, 'utf8'));
  assert.deepEqual(doc.mcpServers.existing, JSON.parse(original).mcpServers.existing);
  assert.equal(doc.mcpServers.calendar.command, 'calendar');
  assert.equal(doc.theme, 'dark');
  if (process.platform !== 'win32') assert.equal(fs.statSync(target).mode & 0o777, 0o600);
  assert.deepEqual(findings(), []);
  assert.equal((await planDoctorFix(item, opts)).status, 'noop');
  assert.equal(restoreBackupSnapshot(result.backupId, opts).ok, true);
  assert.equal(fs.readFileSync(target, 'utf8'), original);
});

test('MCP creation rejects a changed source and rolls back a newly created config', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'cursor' }] });
  const source = path.join(cwd, 'hm.mcp.json');
  const setServer = (server) => fs.writeFileSync(source, JSON.stringify({ servers: { agenda: server } }));
  setServer({ command: 'agenda' });
  const plan = await planDoctorFix(findings()[0], opts);
  const target = path.join(cwd, '.cursor', 'mcp.json');
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.equal(fs.existsSync(path.dirname(target)), false);
  setServer({ command: 'changed' });
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(fs.existsSync(target), false);
  setServer({ command: 'agenda', env: { API_KEY: 'plain-fixture-value' } });
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  setServer({ command: 'agenda' });
  const result = await applyDoctorFix(await planDoctorFix(findings()[0], opts), opts);
  assert.equal(result.status, 'applied', JSON.stringify(result));
  assert.deepEqual(findings(), []);
  assert.equal(restoreBackupSnapshot(result.backupId, opts).ok, true);
  assert.equal(fs.existsSync(target), false);
});

test('manual MCP scopes, unknown harnesses and check-only architectures stay guided', async (t) => {
  const { cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  for (const scope of ['user', 'global']) {
    manifest({ mcp: [{ name: 'agenda', scope }] });
    assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  }
  manifest({ harnesses: ['unlisted'] });
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  assert.equal(getItemFixTier({ kind: 'arch', harness: { id: 'codex', fixArchAction: { cmd: 'npm', isCheckOnly: true } } }), 'manual-guided');
});

test('architecture fix refuses stale package actions and a package outside the catalog', async (t) => {
  const { opts } = sandbox(t);
  const harness = { id: 'codex', installed: true, archMismatch: true, hostArch: 'arm64', activePath: path.join(opts.homeDir, 'first'),
    fixArchAction: { cmd: 'npm', args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'] } };
  const item = { kind: 'arch', key: 'arch:codex', harness };
  opts.scanHostHarnesses = () => ({ harnesses: [harness] });
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  harness.activePath = path.join(opts.homeDir, 'second');
  let ran = false;
  opts.fixHarnessArch = () => { ran = true; };
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(ran, false);
  harness.npmPrefix = opts.cwd;
  assert.equal((await planDoctorFix(item, opts)).status, 'skipped');
  harness.npmPrefix = null;
  harness.fixArchAction.args = ['install', '-g', 'unlisted@latest'];
  assert.equal((await planDoctorFix(item, opts)).status, 'skipped');
});

test('host writers invoke a fixture package manager and Doctor finds the installed binary', {
  skip: process.platform === 'win32' && 'fixture uses a POSIX executable shim',
}, async (t) => {
  const { opts, homeDir, exe, manifest, findings } = sandbox(t);
  const bin = path.dirname(exe);
  manifest({ harnesses: ['codex'] });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const marker = path.join(bin, 'codex');
  fs.writeFileSync(exe, [
    '#!/usr/bin/env node',
    "const fs = require('node:fs');",
    "fs.writeFileSync(" + JSON.stringify(marker) + ", '#!/usr/bin/env node\\n', {mode: 0o700});",
    "fs.appendFileSync(" + JSON.stringify(path.join(homeDir, 'calls')) + ", JSON.stringify(process.argv.slice(2)) + '\\n');",
  ].join('\n') + '\n');
  opts.discoveryRoots = { pathDirs: [bin], knownBinDirs: [] };
  opts.cacheDir = path.join(homeDir, 'cache');
  const [item] = findings();
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned', JSON.stringify(plan));
  assert.equal(fs.existsSync(marker), false);
  const installed = await applyDoctorFix(plan, opts);
  assert.equal(installed.status, 'applied', JSON.stringify(installed));
  // Test the native-architecture runner against the same isolated executable.
  const action = { cmd: 'npm', args: ['install', '-g', '--cpu=arm64', '@openai/codex@latest'] };
  const current = () => ({ id: 'codex', installed: true, activePath: marker, hostArch: 'arm64', fixArchAction: action,
    archMismatch: fs.readFileSync(path.join(homeDir, 'calls'), 'utf8').trim().split('\n').length === 1 });
  const archOpts = { ...opts, scanHostHarnesses: () => ({ harnesses: [current()] }) };
  const archPlan = await planDoctorFix({ kind: 'arch', key: 'arch:codex', harness: current() }, archOpts);
  assert.equal(archPlan.status, 'planned');
  assert.equal((await applyDoctorFix(archPlan, archOpts)).status, 'applied');
  assert.deepEqual(fs.readFileSync(path.join(homeDir, 'calls'), 'utf8').trim().split('\n').map((s) => JSON.parse(s)), [
    ['install', '-g', '@openai/codex@latest'], action.args,
  ]);
});

test('minimum version check probes only the fresh harness outside the checkout', {
  skip: process.platform === 'win32' && 'fixture uses POSIX executable shims',
}, async (t) => {
  const { opts, cwd, homeDir, manifest, findings } = sandbox(t);
  manifest({ harnesses: [{ id: 'codex', minVersion: '2.0.0' }] });
  const indicator = path.join(homeDir, 'version-probed');
  const bin = path.join(homeDir, 'bin');
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  let installed = false;
  let activePath = '';
  const writeCli = (dir, ver) => {
    activePath = path.join(dir, 'codex');
    fs.writeFileSync(activePath, '#!/usr/bin/env node\n' +
      'const fs = require("node:fs");\n' +
      'if (process.argv[2] !== "--version") process.exit(1);\n' +
      'fs.writeFileSync(' + JSON.stringify(indicator) + ', process.cwd());\n' +
      'console.log(' + JSON.stringify(ver) + ');\n', { mode: 0o700 });
  };
  opts.scanHostHarnesses = () => ({ harnesses: [{ id: 'codex', installed, installedVersion: 'unknown', activePath: installed ? activePath : null }] });
  opts.installDiscoverHarness = () => { installed = true; return { ok: true }; };
  const item = findings()[0];
  for (const [dir, version, expected] of [[bin, '2.1.0', 'applied'], [bin, '1.0.0', 'failed'], [cwd, '2.1.0', 'failed']]) {
    installed = false;
    activePath = '';
    const plan = await planDoctorFix(item, opts);
    assert.equal(plan.status, 'planned');
    writeCli(dir, version);
    const result = await applyDoctorFix(plan, opts);
    assert.equal(result.status, expected, JSON.stringify(result));
    if (dir === bin) {
      assert.equal(fs.readFileSync(indicator, 'utf8'), homeDir);
      fs.unlinkSync(indicator);
    } else {
      assert.equal(fs.existsSync(indicator), false);
    }
  }
});

test('MCP repair tries another listed or unrestricted harness when the first target is disabled or unsafe', async (t) => {
  for (const reason of ['disabled', 'invalid']) {
    for (const any of [true, false]) {
      const { opts, cwd, manifest, findings } = sandbox(t);
      manifest({ mcp: [{ name: 'agenda', scope: 'project', ...(any ? {} : { harness: ['claude', 'gemini'] }) }] });
      fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
      const first = path.join(cwd, '.mcp.json');
      if (reason === 'disabled') {
        fs.mkdirSync(path.join(cwd, '.claude'));
        fs.writeFileSync(path.join(cwd, '.claude', 'settings.json'), '{"disabledMcpjsonServers":["agenda"]}');
      } else {
        fs.writeFileSync(first, '{bad');
      }
      const item = findings()[0];
      assert.equal(getItemFixTier(item), 'confirm-with-diff');
      const plan = await planDoctorFix(item, opts);
      assert.equal(plan.targetPath, path.join(cwd, '.gemini', 'settings.json'));
      assert.equal((await applyDoctorFix(plan, opts)).status, 'applied');
      assert.deepEqual(findings(), []);
      if (reason === 'invalid') assert.equal(fs.readFileSync(first, 'utf8'), '{bad');
      else assert.equal(fs.existsSync(first), false);
    }
  }
});

test('MCP repair stops when another eligible harness satisfies the requirement after preview', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: ['claude', 'gemini'] }] });
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"test-server"}}}');
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.targetPath, path.join(cwd, '.mcp.json'));
  fs.mkdirSync(path.join(cwd, '.gemini'));
  fs.writeFileSync(path.join(cwd, '.gemini', 'settings.json'), '{"mcpServers":{"agenda":{"command":"test-server"}}}');
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'failed');
  assert.equal(result.backupId, null);
  assert.equal(fs.existsSync(plan.targetPath), false);
  assert.deepEqual(findings(), []);
});

test('MCP repair selects only a target that preserves the server working directory', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda","cwd":"./calendar"}}}');
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'opencode' }] });
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: ['opencode', 'cursor'] }] });
  const plan = await planDoctorFix(findings()[0], opts);
  const target = path.join(cwd, '.cursor', 'mcp.json');
  assert.equal(plan.targetPath, target);
  assert.equal((await applyDoctorFix(plan, opts)).status, 'applied');
  assert.equal(JSON.parse(fs.readFileSync(target, 'utf8')).mcpServers.agenda.cwd, './calendar');
  assert.equal(fs.existsSync(path.join(cwd, 'opencode.json')), false);
  assert.deepEqual(findings(), []);
});

test('MCP repair declines ambiguous canonical keys before assigning a fix tier', (t) => {
  const { cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project' }] });
  for (const source of [
    '{"servers":{"agenda":{"command":"one"}},"servers":{"agenda":{"command":"two"}}}',
    '{"servers":{"agenda":{"command":"one"},"agenda":{"command":"two"}}}',
    '{"servers":{"agenda":{"command":"one","comm\\u0061nd":"two"}}}',
  ]) {
    fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), source);
    assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  }
});

test('an any-scope MCP requirement sees a new user config before writing a project config', async (t) => {
  const { opts, cwd, homeDir, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  manifest({ mcp: [{ name: 'agenda', scope: 'any', harness: ['gemini', 'claude'] }] });
  const item = findings()[0];
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  fs.mkdirSync(path.join(homeDir, '.gemini'));
  fs.writeFileSync(path.join(homeDir, '.gemini', 'settings.json'), '{"mcpServers":{"agenda":{"command":"agenda"}}}');
  assert.equal((await planDoctorFix(item, opts)).status, 'noop');
  const result = await applyDoctorFix(plan, opts);
  assert.equal(result.status, 'failed');
  assert.equal(result.backupId, null);
  assert.equal(fs.existsSync(plan.targetPath), false);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'claude' }] });
  assert.equal((await planDoctorFix(findings()[0], opts)).status, 'planned');
});

test('concurrent harness installs satisfy a requirement only when the version reaches its minimum', async (t) => {
  const { opts, manifest, findings } = sandbox(t);
  manifest({ harnesses: [{ id: 'codex', minVersion: '2.0.0' }] });
  const item = findings()[0];
  let concurrent = null;
  opts.scanHostHarnesses = () => ({ harnesses: [{ id: 'codex', installed: !!concurrent, installedVersion: concurrent }] });
  const plan = await planDoctorFix(item, opts);
  assert.equal(plan.status, 'planned');
  let calls = 0;
  opts.installDiscoverHarness = () => { calls++; };
  for (const version of ['1.9.9', 'unknown', '2.0.0']) {
    concurrent = version;
    const current = await planDoctorFix(item, opts);
    const result = await applyDoctorFix(plan, opts);
    if (version === '2.0.0') {
      assert.equal(current.status, 'noop');
      assert.equal(result.status, 'noop');
    } else {
      assert.equal(current.status, 'skipped');
      assert.equal(result.status, 'failed');
      assert.match(result.error, /minimum version 2\.0\.0/);
      assert.equal(result.backupId, null);
    }
  }
  assert.equal(calls, 0);
});

test('installer excludes exact checkout paths with trailing spaces and their physical aliases', {
  skip: process.platform === 'win32' && 'fixture uses POSIX directory names',
}, async (t) => {
  const { opts, cwd, exe } = sandbox(t);
  const checkout = cwd + ' ';
  fs.mkdirSync(checkout);
  const local = path.join(checkout, 'bin');
  fs.mkdirSync(local);
  fs.writeFileSync(path.join(local, 'npm'), '', { mode: 0o700 });
  const alias = path.join(path.dirname(cwd), 'linked-bin');
  fs.symlinkSync(local, alias);
  const { resolveStandaloneInstallerCommand } = await import('../../src/utilities.js');
  const env = { ...opts.env, PATH: [local, alias, path.dirname(exe)].join(':') };
  for (const roots of [{ cwd: checkout, processCwd: cwd }, { cwd, processCwd: checkout }]) {
    const result = resolveStandaloneInstallerCommand('npm', { ...opts, ...roots, env });
    assert.equal(result.path, exe);
    assert.deepEqual(result.env.PATH.split(':'), [path.dirname(exe)]);
  }
});

test('Doctor withholds canonical servers with unsupported restrictions or overlapping aliases', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'gemini' }] });
  const canonical = path.join(cwd, 'hm.mcp.json');
  const source = (extra) => fs.writeFileSync(canonical, JSON.stringify({ servers: {
    agenda: { command: 'agenda', ...extra }, unrelated: { command: 'other', includeTools: ['read'] },
  } }));
  source({});
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.status, 'planned');
  for (const restriction of [{ includeTools: ['read'] }, { unknownField: false }, { env: {}, environment: { ACCESS: 'read' } }]) {
    source(restriction);
    assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
    const applied = await applyDoctorFix(plan, opts);
    assert.equal(applied.status, 'failed');
    assert.equal(applied.backupId, null);
    assert.equal(fs.existsSync(plan.targetPath), false);
  }
});

test('strict MCP targets refuse JSONC but an eligible OpenCode config keeps its comments', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  for (const [id, rel] of [['claude', '.mcp.json'], ['gemini', '.gemini/settings.json'], ['cursor', '.cursor/mcp.json']]) {
    const target = path.join(cwd, rel);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: id }] });
    for (const invalid of ['{ /* note */ "setting": true }', '{"setting": true,}']) {
      fs.writeFileSync(target, invalid);
      assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
      assert.equal(fs.readFileSync(target, 'utf8'), invalid);
    }
  }
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: ['claude', 'opencode'] }] });
  const target = path.join(cwd, 'opencode.json');
  fs.writeFileSync(target, '{ /* saved */ "setting": true, }');
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.targetPath, target);
  assert.equal((await applyDoctorFix(plan, opts)).status, 'applied');
  assert.match(fs.readFileSync(target, 'utf8'), /\/\* saved \*\//);
  assert.deepEqual(findings(), []);
});

test('Claude disabled MCP names ignore surrounding whitespace and case', async (t) => {
  const { opts, cwd, manifest, findings } = sandbox(t);
  fs.writeFileSync(path.join(cwd, 'hm.mcp.json'), '{"servers":{"agenda":{"command":"agenda"}}}');
  fs.mkdirSync(path.join(cwd, '.claude'));
  manifest({ mcp: [{ name: 'agenda', scope: 'project', harness: 'claude' }] });
  const plan = await planDoctorFix(findings()[0], opts);
  assert.equal(plan.status, 'planned');
  fs.writeFileSync(path.join(cwd, '.claude/settings.local.json'), '{"disabledMcpjsonServers":[" AGENDA "]}');
  assert.equal(getItemFixTier(findings()[0]), 'manual-guided');
  assert.equal((await applyDoctorFix(plan, opts)).status, 'failed');
  assert.equal(fs.existsSync(path.join(cwd, '.mcp.json')), false);
});
